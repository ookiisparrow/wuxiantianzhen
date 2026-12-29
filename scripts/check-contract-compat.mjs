#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseSync } from "oxc-parser";
import { SyntaxKind } from "typescript/unstable/ast";
import { API, SymbolFlags, TypeFlags } from "typescript/unstable/sync";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SELF_FILE_PATH = fileURLToPath(import.meta.url);
const CONTRACTS_REL_DIR = "packages/shared/src/contracts";
const SHARED_SRC_REL_DIR = "packages/shared/src";
const RUNTIME_REL_DIR = "packages/cloud/src/runtime";
const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const IGNORED_SHARED_SEGMENTS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);
const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_DISK_CACHE_DIR = path.join(os.tmpdir(), "wxtz-contract-compat-cache");
const SHARED_MINIMAL_COMPILER_OPTIONS = Object.freeze({
  target: "ES2023",
  lib: ["ES2023"],
  module: "ESNext",
  moduleResolution: "Bundler",
  allowImportingTsExtensions: true,
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  types: [],
});

const gitRefEvaluatedCache = new Map();
const scriptSaltByHostDir = new Map();
let cacheTmpSeq = 0;

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const argPath = path.resolve(process.argv[1]);
  const modPath = fileURLToPath(metaUrl);
  if (argPath === modPath) return true;
  try {
    return fs.realpathSync(argPath) === fs.realpathSync(modPath);
  } catch {
    return false;
  }
}

export function resolveLatestSemverTag(rootDir = ROOT) {
  let raw = "";
  try {
    raw = execFileSync("git", ["tag", "-l", "v*"], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return null;
  }
  const tags = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((tag) => {
      const m = SEMVER_TAG_RE.exec(tag);
      return m ? { tag, major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.major - a.major || b.minor - a.minor || b.patch - a.patch);
  return tags[0]?.tag ?? null;
}

function isContractSnapshotPath(relPath) {
  const slashIdx = relPath.lastIndexOf("/");
  if (slashIdx === -1) return false;
  const dir = relPath.slice(0, slashIdx);
  const base = relPath.slice(slashIdx + 1);
  if (!base.endsWith(".ts") || base.endsWith(".test.ts")) return false;
  if (dir === CONTRACTS_REL_DIR) return true;
  if (dir === RUNTIME_REL_DIR) return /^payloadValidatorSpecs.*\.ts$/.test(base);
  return false;
}

function isSharedTsSourcePath(relPath) {
  if (!relPath.startsWith(`${SHARED_SRC_REL_DIR}/`)) return false;
  if (!relPath.endsWith(".ts") || relPath.endsWith(".test.ts")) return false;
  const segments = relPath.slice(SHARED_SRC_REL_DIR.length + 1).split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (IGNORED_SHARED_SEGMENTS.has(segments[i])) return false;
  }
  return true;
}

export function parseGitCatFileBatch(buf, requestedKeys) {
  const out = new Map();
  let offset = 0;
  for (const key of requestedKeys) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl === -1) {
      throw new Error(`Truncated git cat-file --batch header at byte ${offset} for "${key}"`);
    }
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    if (header.endsWith(" missing")) {
      continue;
    }
    const parts = header.split(" ");
    const size = Number(parts[2]);
    if (parts.length < 3 || !Number.isInteger(size) || size < 0) {
      throw new Error(`Malformed git cat-file --batch header "${header}" for "${key}"`);
    }
    const bodyEnd = offset + size;
    if (bodyEnd > buf.length || buf[bodyEnd] !== 0x0a) {
      throw new Error(`Truncated git cat-file --batch payload for "${key}" (expected ${size} bytes)`);
    }
    out.set(key, buf.subarray(offset, bodyEnd));
    offset = bodyEnd + 1;
  }
  return out;
}

function resolveGitCommitSha(rootDir, ref) {
  try {
    const sha = execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return GIT_COMMIT_SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

export function readGitRefBundle(rootDir, treeIsh) {
  const contractFiles = new Map();
  const sharedBlobs = new Map();
  let rawLs;
  try {
    rawLs = execFileSync(
      "git",
      ["ls-tree", "-r", "-z", treeIsh, "--", SHARED_SRC_REL_DIR, RUNTIME_REL_DIR],
      {
        cwd: rootDir,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    return { contractFiles, sharedBlobs };
  }

  const contractEntries = [];
  const sharedEntries = [];
  const uniqueShas = [];
  const seenShas = new Set();

  for (const rec of rawLs.toString("utf8").split("\0")) {
    if (!rec) continue;
    const tabIdx = rec.indexOf("\t");
    if (tabIdx === -1) continue;
    const headerParts = rec.slice(0, tabIdx).trim().split(/\s+/);
    const objType = headerParts[1];
    const blobSha = headerParts[2];
    const relPath = rec.slice(tabIdx + 1);
    if (objType !== "blob" || !blobSha || !relPath) continue;

    const wantContract = isContractSnapshotPath(relPath);
    const wantShared = isSharedTsSourcePath(relPath);
    if (!wantContract && !wantShared) continue;

    if (wantContract) contractEntries.push({ relPath, blobSha });
    if (wantShared) sharedEntries.push({ relPath, blobSha });
    if (!seenShas.has(blobSha)) {
      seenShas.add(blobSha);
      uniqueShas.push(blobSha);
    }
  }

  if (uniqueShas.length === 0) {
    return { contractFiles, sharedBlobs };
  }

  let batchBuf;
  try {
    batchBuf = execFileSync("git", ["cat-file", "--batch"], {
      cwd: rootDir,
      input: `${uniqueShas.join("\n")}\n`,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    return { contractFiles, sharedBlobs };
  }

  const blobsBySha = parseGitCatFileBatch(batchBuf, uniqueShas);

  contractEntries.sort((a, b) => {
    const aGroup = a.relPath.startsWith(`${CONTRACTS_REL_DIR}/`) ? 0 : 1;
    const bGroup = b.relPath.startsWith(`${CONTRACTS_REL_DIR}/`) ? 0 : 1;
    return aGroup - bGroup || a.relPath.localeCompare(b.relPath);
  });
  for (const { relPath, blobSha } of contractEntries) {
    const buf = blobsBySha.get(blobSha);
    if (buf) contractFiles.set(relPath, buf.toString("utf8"));
  }

  sharedEntries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  for (const { relPath, blobSha } of sharedEntries) {
    const buf = blobsBySha.get(blobSha);
    if (buf) sharedBlobs.set(relPath, buf);
  }

  return { contractFiles, sharedBlobs };
}

function readFilesFromDir(baseDir) {
  const files = new Map();
  const readDir = (relDir, matcher) => {
    const absDir = path.join(baseDir, relDir);
    if (!fs.existsSync(absDir)) return;
    for (const name of fs.readdirSync(absDir).sort()) {
      if (!matcher(name)) continue;
      const absFile = path.join(absDir, name);
      if (!fs.statSync(absFile).isFile()) continue;
      files.set(`${relDir}/${name}`, fs.readFileSync(absFile, "utf8"));
    }
  };
  readDir(CONTRACTS_REL_DIR, (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  readDir(RUNTIME_REL_DIR, (f) => /^payloadValidatorSpecs.*\.ts$/.test(f) && !f.endsWith(".test.ts"));
  return files;
}

function unwrapExpr(node) {
  let cur = node;
  while (
    cur &&
    (cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ParenthesizedExpression" ||
      cur.type === "TSTypeAssertion")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function propKeyName(node) {
  if (!node) return null;
  if (node.type === "Identifier") return node.name;
  if (node.type === "StringLiteral") return node.value;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return null;
}

function stringLiteralValue(node) {
  const u = unwrapExpr(node);
  if (!u) return null;
  if (u.type === "StringLiteral") return u.value;
  if (u.type === "Literal" && typeof u.value === "string") return u.value;
  return null;
}

function resolveStringExpr(node, env, seen = new Set()) {
  const u = unwrapExpr(node);
  if (!u) return null;
  const direct = stringLiteralValue(u);
  if (direct !== null) return direct;
  if (u.type === "Identifier") {
    if (seen.has(u.name)) return null;
    const ref = env.get(u.name);
    if (!ref) return null;
    seen.add(u.name);
    const val = resolveStringExpr(ref, env, seen);
    seen.delete(u.name);
    return val;
  }
  if (u.type === "TemplateLiteral") {
    const quasis = u.quasis ?? [];
    const exprs = u.expressions ?? [];
    let out = "";
    for (let i = 0; i < quasis.length; i += 1) {
      const cooked = quasis[i]?.value?.cooked ?? quasis[i]?.value?.raw ?? "";
      out += cooked;
      if (i < exprs.length) {
        const sub = resolveStringExpr(exprs[i], env, seen);
        if (sub === null) return null;
        out += sub;
      }
    }
    return out;
  }
  if (u.type === "BinaryExpression" && u.operator === "+") {
    const left = resolveStringExpr(u.left, env, seen);
    const right = resolveStringExpr(u.right, env, seen);
    return left !== null && right !== null ? left + right : null;
  }
  return null;
}

function parseFieldSpecTokens(specStr) {
  const keys = [];
  for (const rawTok of String(specStr ?? "").trim().split(/\s+/)) {
    if (!rawTok) continue;
    const key = /^[#?@$]/.test(rawTok) ? rawTok.slice(1) : rawTok;
    if (key) keys.push(key);
  }
  return keys;
}

function buildSyntheticFieldsNode(fieldKeys) {
  return {
    type: "ObjectExpression",
    properties: fieldKeys.map((k) => ({
      type: "Property",
      key: { type: "Identifier", name: k },
      value: { type: "Literal", value: "string" },
    })),
  };
}

function collectStringArray(node, env) {
  const u = unwrapExpr(node);
  if (!u) return null;
  if (u.type === "Identifier") {
    const ref = env.get(u.name);
    return ref ? collectStringArray(ref, env) : null;
  }
  if (u.type === "CallExpression" && u.callee?.type === "MemberExpression") {
    const obj = u.callee.object;
    const prop = u.callee.property;
    if (obj?.type === "Identifier" && obj.name === "Object" && prop?.type === "Identifier" && prop.name === "freeze") {
      return u.arguments?.[0] ? collectStringArray(u.arguments[0], env) : null;
    }
  }
  if (u.type !== "ArrayExpression") return null;
  const out = [];
  for (const el of u.elements ?? []) {
    if (!el) continue;
    if (el.type === "SpreadElement") {
      const nested = collectStringArray(el.argument, env);
      if (nested) out.push(...nested);
      continue;
    }
    const s = resolveStringExpr(el, env);
    if (s !== null) out.push(s);
  }
  return out;
}

function collectObjectEntries(objNode, env, out = new Map(), seen = new Set()) {
  const u = unwrapExpr(objNode);
  if (!u) return out;
  if (u.type === "Identifier") {
    if (seen.has(u.name)) return out;
    const ref = env.get(u.name);
    if (!ref) return out;
    seen.add(u.name);
    collectObjectEntries(ref, env, out, seen);
    seen.delete(u.name);
    return out;
  }
  if (u.type === "CallExpression") {
    if (u.callee?.type === "Identifier" && u.callee.name === "f") {
      const specStr = resolveStringExpr(u.arguments?.[0], env);
      if (specStr !== null) {
        out.set("fields", buildSyntheticFieldsNode(parseFieldSpecTokens(specStr)));
      }
      return out;
    }
    if (u.callee?.type === "MemberExpression") {
      const obj = u.callee.object;
      const prop = u.callee.property;
      if (obj?.type === "Identifier" && obj.name === "Object" && prop?.type === "Identifier" && prop.name === "freeze") {
        if (u.arguments?.[0]) collectObjectEntries(u.arguments[0], env, out, seen);
        return out;
      }
    }
    return out;
  }
  if (u.type !== "ObjectExpression") return out;
  for (const prop of u.properties ?? []) {
    if (prop.type === "SpreadElement") {
      collectObjectEntries(prop.argument, env, out, seen);
      continue;
    }
    if (prop.type !== "Property" && prop.type !== "ObjectProperty") continue;
    const key = propKeyName(prop.key);
    if (key) out.set(key, prop.value);
  }
  return out;
}

function getObjectProp(objNode, propName, env) {
  return collectObjectEntries(objNode, env).get(propName);
}

function extractStringKeysFromType(typeNode) {
  const keys = new Set();
  if (!typeNode) return keys;
  if (typeNode.type === "TSLiteralType") {
    const s = stringLiteralValue(typeNode.literal);
    if (s !== null) keys.add(s);
  } else if (typeNode.type === "TSUnionType") {
    for (const member of typeNode.types ?? []) {
      for (const k of extractStringKeysFromType(member)) keys.add(k);
    }
  }
  return keys;
}

function resolveContractEntryReqRes(typeNode, typeMap, seen = new Set()) {
  if (!typeNode) return null;
  if (typeNode.type === "TSParenthesizedType") {
    return resolveContractEntryReqRes(typeNode.typeAnnotation, typeMap, seen);
  }
  if (typeNode.type === "TSTypeLiteral") {
    let reqNode = null;
    let resNode = null;
    for (const sub of typeNode.members ?? []) {
      if (sub.type !== "TSPropertySignature") continue;
      const k = propKeyName(sub.key);
      if (k === "req") reqNode = sub.typeAnnotation?.typeAnnotation ?? null;
      else if (k === "res") resNode = sub.typeAnnotation?.typeAnnotation ?? null;
    }
    return { reqNode, resNode };
  }
  if (typeNode.type === "TSIntersectionType") {
    let reqNode = null;
    let resNode = null;
    for (const member of typeNode.types ?? []) {
      const resolved = resolveContractEntryReqRes(member, typeMap, seen);
      if (!resolved) continue;
      if (resolved.reqNode) reqNode = reqNode ? { type: "TSIntersectionType", types: [reqNode, resolved.reqNode] } : resolved.reqNode;
      if (resolved.resNode) resNode = resNode ? { type: "TSIntersectionType", types: [resNode, resolved.resNode] } : resolved.resNode;
    }
    return reqNode || resNode ? { reqNode, resNode } : null;
  }
  if (typeNode.type === "TSTypeReference") {
    const name = typeNode.typeName?.type === "Identifier" ? typeNode.typeName.name : null;
    if (!name || seen.has(name)) return null;
    const typeArgs = typeNode.typeArguments?.params ?? typeNode.typeParameters?.params ?? [];
    if (name === "Readonly" && typeArgs.length >= 1) {
      return resolveContractEntryReqRes(typeArgs[0], typeMap, seen);
    }
    const decl = typeMap.get(name);
    if (!decl) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    if (decl.kind === "type") {
      return resolveContractEntryReqRes(decl.node.typeAnnotation, typeMap, nextSeen);
    }
    if (decl.kind === "interface") {
      let reqNode = null;
      let resNode = null;
      for (const ext of decl.node.extends ?? []) {
        const extName = ext.expression?.type === "Identifier" ? ext.expression.name : null;
        if (!extName) continue;
        const resolved = resolveContractEntryReqRes({ type: "TSTypeReference", typeName: { type: "Identifier", name: extName } }, typeMap, nextSeen);
        if (!resolved) continue;
        if (resolved.reqNode) reqNode = reqNode ? { type: "TSIntersectionType", types: [reqNode, resolved.reqNode] } : resolved.reqNode;
        if (resolved.resNode) resNode = resNode ? { type: "TSIntersectionType", types: [resNode, resolved.resNode] } : resolved.resNode;
      }
      for (const sub of decl.node.body?.body ?? []) {
        if (sub.type !== "TSPropertySignature") continue;
        const k = propKeyName(sub.key);
        if (k === "req") reqNode = sub.typeAnnotation?.typeAnnotation ?? null;
        else if (k === "res") resNode = sub.typeAnnotation?.typeAnnotation ?? null;
      }
      return reqNode || resNode ? { reqNode, resNode } : null;
    }
  }
  return null;
}

function extractContractMapMembers(typeNode, typeMap, seen = new Set()) {
  if (!typeNode) return [];
  if (typeNode.type === "TSParenthesizedType") {
    return extractContractMapMembers(typeNode.typeAnnotation, typeMap, seen);
  }
  if (typeNode.type === "TSTypeLiteral") return typeNode.members ?? [];
  if (typeNode.type === "TSIntersectionType") {
    return (typeNode.types ?? []).flatMap((m) => extractContractMapMembers(m, typeMap, seen));
  }
  if (typeNode.type === "TSTypeReference") {
    const name = typeNode.typeName?.type === "Identifier" ? typeNode.typeName.name : null;
    if (!name || seen.has(name)) return [];
    const decl = typeMap.get(name);
    if (!decl) return [];
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    if (decl.kind === "type") return extractContractMapMembers(decl.node.typeAnnotation, typeMap, nextSeen);
    if (decl.kind === "interface") return decl.node.body?.body ?? [];
  }
  return [];
}

function hasUndefinedBranchInTypeNode(typeNode) {
  if (!typeNode) return false;
  if (typeNode.type === "TSUndefinedKeyword") return true;
  if (typeNode.type === "TSParenthesizedType") return hasUndefinedBranchInTypeNode(typeNode.typeAnnotation);
  if (typeNode.type === "TSUnionType") return (typeNode.types ?? []).some(hasUndefinedBranchInTypeNode);
  return false;
}

function extractObjectFieldsFromTypeNode(typeNode, typeMap, seen = new Set()) {
  const fields = new Map();
  if (!typeNode) return fields;
  const merge = (other) => {
    for (const [k, v] of other) {
      const prev = fields.get(k);
      if (!prev) fields.set(k, v);
      else fields.set(k, { optional: prev.optional && v.optional });
    }
  };
  if (typeNode.type === "TSParenthesizedType") {
    return extractObjectFieldsFromTypeNode(typeNode.typeAnnotation, typeMap, seen);
  }
  if (typeNode.type === "TSTypeLiteral") {
    for (const m of typeNode.members ?? []) {
      if (m.type !== "TSPropertySignature") continue;
      const k = propKeyName(m.key);
      if (k) {
        const opt = Boolean(m.optional) || hasUndefinedBranchInTypeNode(m.typeAnnotation?.typeAnnotation);
        fields.set(k, { optional: opt });
      }
    }
    return fields;
  }
  if (typeNode.type === "TSIntersectionType") {
    for (const member of typeNode.types ?? []) {
      merge(extractObjectFieldsFromTypeNode(member, typeMap, seen));
    }
    return fields;
  }
  if (typeNode.type === "TSTypeReference") {
    const name = typeNode.typeName?.type === "Identifier" ? typeNode.typeName.name : null;
    if (!name) return fields;
    const typeArgs = typeNode.typeArguments?.params ?? typeNode.typeParameters?.params ?? [];
    if (name === "Readonly" && typeArgs.length >= 1) {
      return extractObjectFieldsFromTypeNode(typeArgs[0], typeMap, seen);
    }
    if (name === "Partial" && typeArgs.length >= 1) {
      const baseFields = extractObjectFieldsFromTypeNode(typeArgs[0], typeMap, seen);
      for (const k of baseFields.keys()) fields.set(k, { optional: true });
      return fields;
    }
    if (name === "Pick" && typeArgs.length >= 2) {
      const baseFields = extractObjectFieldsFromTypeNode(typeArgs[0], typeMap, seen);
      for (const k of extractStringKeysFromType(typeArgs[1])) {
        fields.set(k, baseFields.get(k) ?? { optional: false });
      }
      return fields;
    }
    if (name === "Omit" && typeArgs.length >= 2) {
      const baseFields = extractObjectFieldsFromTypeNode(typeArgs[0], typeMap, seen);
      const omitted = extractStringKeysFromType(typeArgs[1]);
      for (const [k, v] of baseFields) {
        if (!omitted.has(k)) fields.set(k, v);
      }
      return fields;
    }
    if (seen.has(name)) return fields;
    const decl = typeMap.get(name);
    if (!decl) return fields;
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    if (decl.kind === "interface") {
      for (const ext of decl.node.extends ?? []) {
        const extName = ext.expression?.type === "Identifier" ? ext.expression.name : null;
        if (extName && typeMap.has(extName)) {
          merge(extractObjectFieldsFromTypeNode({ type: "TSTypeReference", typeName: { type: "Identifier", name: extName } }, typeMap, nextSeen));
        }
      }
      for (const m of decl.node.body?.body ?? []) {
        if (m.type !== "TSPropertySignature") continue;
        const k = propKeyName(m.key);
        if (k) {
          const opt = Boolean(m.optional) || hasUndefinedBranchInTypeNode(m.typeAnnotation?.typeAnnotation);
          fields.set(k, { optional: opt });
        }
      }
    } else if (decl.kind === "type") {
      merge(extractObjectFieldsFromTypeNode(decl.node.typeAnnotation, typeMap, nextSeen));
    }
  }
  return fields;
}

function extractStatements(program) {
  const stmts = [];
  for (const stmt of program.body ?? []) {
    if (stmt.type === "ExportNamedDeclaration" && stmt.declaration) {
      stmts.push(stmt.declaration);
    } else {
      stmts.push(stmt);
    }
  }
  return stmts;
}

export function extractContractSnapshot(filesMap) {
  const sharedEnv = new Map();
  const typeMap = new Map();
  const metaActions = new Set();
  const validatorSpecs = new Map();
  const contractMaps = new Map();
  const contractFileEntries = [];
  const validatorFileEntries = [];

  for (const [relPath, source] of filesMap) {
    const parsed = parseSync(relPath, source);
    if (parsed.errors && parsed.errors.length > 0) {
      throw new Error(`oxc-parser failed on ${relPath}: ${parsed.errors[0].message ?? String(parsed.errors[0])}`);
    }
    const stmts = extractStatements(parsed.program);
    if (relPath.startsWith(`${CONTRACTS_REL_DIR}/`)) {
      contractFileEntries.push({ relPath, stmts });
      for (const s of stmts) {
        if (s.type === "VariableDeclaration") {
          for (const d of s.declarations ?? []) {
            if (d.id?.type === "Identifier" && d.init) {
              sharedEnv.set(d.id.name, d.init);
            }
          }
        } else if (s.type === "TSInterfaceDeclaration" && s.id?.name) {
          typeMap.set(s.id.name, { kind: "interface", node: s });
        } else if (s.type === "TSTypeAliasDeclaration" && s.id?.name) {
          typeMap.set(s.id.name, { kind: "type", node: s });
        }
      }
    } else if (relPath.startsWith(`${RUNTIME_REL_DIR}/payloadValidatorSpecs`)) {
      validatorFileEntries.push({ relPath, stmts });
    }
  }

  for (const key of collectObjectEntries(sharedEnv.get("CLOUD_ACTION_META"), sharedEnv).keys()) {
    metaActions.add(key);
  }

  for (const { stmts } of contractFileEntries) {
    for (const s of stmts) {
      if (!s.id?.name?.endsWith("ContractMap")) continue;
      let members = [];
      if (s.type === "TSInterfaceDeclaration") {
        members = s.body?.body ?? [];
      } else if (s.type === "TSTypeAliasDeclaration") {
        members = extractContractMapMembers(s.typeAnnotation, typeMap);
      } else {
        continue;
      }
      for (const member of members) {
        if (member.type !== "TSPropertySignature") continue;
        const action = propKeyName(member.key);
        if (!action) continue;
        const entry = resolveContractEntryReqRes(member.typeAnnotation?.typeAnnotation, typeMap);
        if (!entry) continue;
        const reqFields = extractObjectFieldsFromTypeNode(entry.reqNode, typeMap);
        const resFields = extractObjectFieldsFromTypeNode(entry.resNode, typeMap);
        contractMaps.set(action, { reqFields, resFields });
      }
    }
  }

  const validatorEnv = new Map(sharedEnv);
  for (const { stmts } of validatorFileEntries) {
    for (const s of stmts) {
      if (s.type !== "VariableDeclaration") continue;
      for (const d of s.declarations ?? []) {
        if (d.id?.type === "Identifier" && d.init) {
          validatorEnv.set(d.id.name, d.init);
        }
      }
    }
  }
  for (const specConstName of ["CLIENT_ACTION_PAYLOAD_SPECS", "ADMIN_ACTION_PAYLOAD_SPECS"]) {
    for (const [action, specNode] of collectObjectEntries(validatorEnv.get(specConstName), validatorEnv)) {
      const fields = new Set(collectObjectEntries(getObjectProp(specNode, "fields", validatorEnv), validatorEnv).keys());
      const reqArr = collectStringArray(getObjectProp(specNode, "required", validatorEnv), validatorEnv) ?? [];
      const depArr = collectStringArray(getObjectProp(specNode, "deprecatedFields", validatorEnv), validatorEnv) ?? [];
      const enumsNode = getObjectProp(specNode, "enums", validatorEnv);
      const enums = new Map();
      for (const [field, enumExpr] of collectObjectEntries(enumsNode, validatorEnv)) {
        const vals = collectStringArray(enumExpr, validatorEnv);
        if (field && vals) enums.set(field, new Set(vals));
      }
      validatorSpecs.set(action, {
        fields,
        required: new Set(reqArr),
        deprecatedFields: new Set(depArr),
        enums,
      });
    }
  }

  return { metaActions, validatorSpecs, contractMaps };
}

function isOpenIndexValueType(vt, checker) {
  if (!vt) return true;
  if (vt.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never | TypeFlags.NonPrimitive)) return true;
  if (vt.isErrorType()) return true;
  if (vt.isUnionType()) {
    return (vt.getTypes() ?? []).some((part) => isOpenIndexValueType(part, checker));
  }
  if (vt.flags & TypeFlags.Object) {
    const props = checker.getPropertiesOfType(vt);
    const idx = checker.getIndexInfosOfType(vt);
    if (props.length === 0 && idx.length === 0) return true;
  }
  return false;
}

function inspectSingleActionResponseType(resType, checker) {
  if (!resType) {
    return {
      resTypeStr: "missing",
      fields: new Map(),
      openEscapeReasons: ["missing response type"],
      hasLegacySystemConfigIndex: false,
      isLegacySystemConfigOnly: false,
      topLevelNullable: false,
      topLevelOptional: false,
    };
  }

  const resTypeStr = checker.typeToString(resType);
  if (resType.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never | TypeFlags.NonPrimitive)) {
    return {
      resTypeStr,
      fields: new Map(),
      openEscapeReasons: [resTypeStr],
      hasLegacySystemConfigIndex: false,
      isLegacySystemConfigOnly: false,
      topLevelNullable: false,
      topLevelOptional: false,
    };
  }
  if (resType.isErrorType()) {
    return {
      resTypeStr,
      fields: new Map(),
      openEscapeReasons: [`unresolved response type (${resTypeStr})`],
      hasLegacySystemConfigIndex: false,
      isLegacySystemConfigOnly: false,
      topLevelNullable: false,
      topLevelOptional: false,
    };
  }

  const rawBranches = resType.isUnionType() ? (resType.getTypes() ?? []) : [resType];
  const topLevelNullable = rawBranches.some((b) => Boolean(b.flags & TypeFlags.Null));
  const topLevelOptional = rawBranches.some((b) => Boolean(b.flags & (TypeFlags.Undefined | TypeFlags.Void)));
  const nonNullBranches = rawBranches.filter(
    (b) => !(b.flags & (TypeFlags.Null | TypeFlags.Undefined | TypeFlags.Void)),
  );

  const openEscapeReasons = [];
  let hasLegacySystemConfigIndex = false;

  if (nonNullBranches.length === 0) {
    openEscapeReasons.push(`empty/void response (${resTypeStr})`);
  }

  const unwrappedBranches = [];
  const checkLeaf = (leaf, totalBranchesCount) => {
    if (!leaf || leaf.isErrorType()) {
      openEscapeReasons.push(`unresolved branch in ${resTypeStr}`);
      return;
    }
    if (leaf.flags & (TypeFlags.Any | TypeFlags.Unknown | TypeFlags.Never | TypeFlags.NonPrimitive | TypeFlags.Void | TypeFlags.Undefined)) {
      openEscapeReasons.push(checker.typeToString(leaf));
      return;
    }
    if (checker.isArrayType(leaf) && leaf.isTypeReference()) {
      const elem = checker.getTypeArguments(leaf)[0];
      if (!elem) {
        openEscapeReasons.push(checker.typeToString(leaf));
        return;
      }
      const elemParts = elem.isUnionType() ? (elem.getTypes() ?? []) : [elem];
      for (const ep of elemParts) {
        if (ep.flags & (TypeFlags.Null | TypeFlags.Undefined)) continue;
        checkLeaf(ep, elemParts.length);
      }
      return;
    }
    if (!(leaf.flags & (TypeFlags.Object | TypeFlags.Intersection))) {
      openEscapeReasons.push(checker.typeToString(leaf));
      return;
    }
    const props = checker.getPropertiesOfType(leaf);
    const indexInfos = checker.getIndexInfosOfType(leaf);
    if (props.length === 0 && indexInfos.length === 0) {
      openEscapeReasons.push(`empty object {} in ${resTypeStr}`);
      return;
    }
    for (const idx of indexInfos) {
      if (isOpenIndexValueType(idx.valueType, checker)) {
        const symName = leaf.getSymbol()?.name ?? leaf.getAliasSymbol()?.name ?? "";
        if (totalBranchesCount === 1 && symName === "SystemConfigDoc" && props.length >= 4) {
          hasLegacySystemConfigIndex = true;
        } else {
          openEscapeReasons.push(`${checker.typeToString(leaf)} (open index signature -> ${checker.typeToString(idx.valueType)})`);
        }
      }
    }

    if (props.length === 0 && indexInfos.length === 1 && (indexInfos[0].keyType.flags & TypeFlags.String)) {
      const vt = indexInfos[0].valueType;
      if ((vt.flags & (TypeFlags.Object | TypeFlags.Intersection)) && !checker.isArrayType(vt)) {
        unwrappedBranches.push(vt);
        return;
      }
    }
    unwrappedBranches.push(leaf);
  };

  for (const b of nonNullBranches) {
    checkLeaf(b, nonNullBranches.length);
  }

  const fields = new Map();
  for (const ub of unwrappedBranches) {
    for (const prop of checker.getPropertiesOfType(ub)) {
      const pType = checker.getTypeOfSymbol(prop);
      const hasUndefined = pType?.isUnionType()
        ? (pType.getTypes() ?? []).some((x) => Boolean(x.flags & TypeFlags.Undefined))
        : Boolean(pType && (pType.flags & TypeFlags.Undefined));
      const isOpt = Boolean(prop.flags & SymbolFlags.Optional) || hasUndefined;
      const prev = fields.get(prop.name);
      if (!prev) {
        fields.set(prop.name, { optional: isOpt, count: 1 });
      } else {
        fields.set(prop.name, { optional: prev.optional || isOpt, count: prev.count + 1 });
      }
    }
  }
  for (const [k, v] of fields) {
    fields.set(k, { optional: v.optional || v.count < unwrappedBranches.length });
  }

  const isLegacySystemConfigOnly =
    hasLegacySystemConfigIndex && openEscapeReasons.length === 0 && nonNullBranches.length === 1;

  return {
    resTypeStr,
    fields,
    openEscapeReasons,
    hasLegacySystemConfigIndex,
    isLegacySystemConfigOnly,
    topLevelNullable,
    topLevelOptional,
  };
}

function makeEmptyTs7Result() {
  return { hasCloudContractMap: false, actions: new Map() };
}

function inspectLoadedTs7Project(project, projectRootDir) {
  const { program, checker } = project;
  const actions = new Map();

  const cloudContractsAbs = path.join(projectRootDir, `${CONTRACTS_REL_DIR}/cloudContracts.ts`);
  const cloudSf = program.getSourceFile(cloudContractsAbs);
  let cloudMapSym = null;
  if (cloudSf) {
    cloudSf.forEachChild((node) => {
      if (
        (node.kind === SyntaxKind.InterfaceDeclaration || node.kind === SyntaxKind.TypeAliasDeclaration) &&
        node.name?.text === "CloudContractMap"
      ) {
        cloudMapSym = checker.getSymbolAtLocation(node.name);
      }
    });
  }

  const mapSymbols = [];
  if (cloudMapSym) {
    mapSymbols.push(cloudMapSym);
  } else {
    for (const fileName of program.getSourceFileNames()) {
      const norm = fileName.replace(/\\/g, "/");
      if (!norm.includes(`/${CONTRACTS_REL_DIR}/`)) continue;
      const sf = program.getSourceFile(fileName);
      if (!sf) continue;
      sf.forEachChild((node) => {
        if (
          (node.kind === SyntaxKind.InterfaceDeclaration || node.kind === SyntaxKind.TypeAliasDeclaration) &&
          node.name?.text?.endsWith("ContractMap")
        ) {
          const sym = checker.getSymbolAtLocation(node.name);
          if (sym) mapSymbols.push(sym);
        }
      });
    }
  }

  for (const sym of mapSymbols) {
    const mapType = checker.getDeclaredTypeOfSymbol(sym);
    for (const actSym of checker.getPropertiesOfType(mapType)) {
      const entryType = checker.getTypeOfSymbol(actSym);
      const resSym = entryType ? checker.getPropertyOfType(entryType, "res") : undefined;
      const resType = resSym ? checker.getTypeOfSymbol(resSym) : undefined;
      actions.set(actSym.name, inspectSingleActionResponseType(resType, checker));
    }
  }

  return {
    hasCloudContractMap: Boolean(cloudMapSym),
    actions,
  };
}

function collectSharedFilesOnDisk(baseDir) {
  const sharedCandidate = path.join(baseDir, SHARED_SRC_REL_DIR);
  if (!fs.existsSync(sharedCandidate)) return null;
  const projectRootDir = fs.realpathSync(baseDir);
  const realSharedDir = path.join(projectRootDir, SHARED_SRC_REL_DIR);
  const files = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORED_SHARED_SEGMENTS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
      } else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".test.ts")) {
        files.push(abs);
      }
    }
  };
  walk(realSharedDir);
  if (files.length === 0) return null;
  files.sort();
  return { projectRootDir, files };
}

function materializeSharedBlobsToDir(sharedBlobs, dstRootDir) {
  if (!sharedBlobs || sharedBlobs.size === 0) return null;
  const files = [];
  for (const [relPath, buf] of sharedBlobs) {
    const dst = path.join(dstRootDir, relPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, buf);
    files.push(dst);
  }
  if (files.length === 0) return null;
  files.sort();
  return { projectRootDir: dstRootDir, files };
}

function writeExplicitFilesTsconfig(cfgPath, files) {
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      compilerOptions: SHARED_MINIMAL_COMPILER_OPTIONS,
      files,
    }),
    "utf8",
  );
}

function resolveTs7ApiHostDir(preferredDir) {
  const candidates = [preferredDir, ROOT].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "node_modules/typescript/package.json"))) {
      return dir;
    }
  }
  return ROOT;
}

function inspectTs7ProjectsSingleServer({ baseSource, headDir, apiHostDir }) {
  let baseTs7 = baseSource.kind === "cached" ? baseSource.value : makeEmptyTs7Result();
  let headTs7 = makeEmptyTs7Result();

  const headDisk = collectSharedFilesOnDisk(headDir);
  const preResolvedBaseDisk = baseSource.kind === "dir" ? collectSharedFilesOnDisk(baseSource.dir) : null;
  const needBaseBlobs = baseSource.kind === "blobs" && baseSource.blobs.size > 0;
  const needBase = Boolean(preResolvedBaseDisk) || needBaseBlobs;
  const needHead = Boolean(headDisk);

  if (!needBase && !needHead) {
    return { baseTs7, headTs7 };
  }

  const tmpWorkDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-compat-")));
  try {
    let baseSpec = null;
    if (preResolvedBaseDisk) {
      const cfgPath = path.join(tmpWorkDir, "tsconfig.base.json");
      writeExplicitFilesTsconfig(cfgPath, preResolvedBaseDisk.files);
      baseSpec = { cfgPath, projectRootDir: preResolvedBaseDisk.projectRootDir };
    } else if (needBaseBlobs) {
      const baseRootDir = path.join(tmpWorkDir, "base");
      fs.mkdirSync(baseRootDir, { recursive: true });
      const materialized = materializeSharedBlobsToDir(baseSource.blobs, baseRootDir);
      if (materialized) {
        const cfgPath = path.join(baseRootDir, "tsconfig.json");
        writeExplicitFilesTsconfig(cfgPath, materialized.files);
        baseSpec = { cfgPath, projectRootDir: materialized.projectRootDir };
      }
    }

    let headSpec = null;
    if (headDisk) {
      const cfgPath = path.join(tmpWorkDir, "tsconfig.head.json");
      writeExplicitFilesTsconfig(cfgPath, headDisk.files);
      headSpec = { cfgPath, projectRootDir: headDisk.projectRootDir };
    }

    const openProjects = [baseSpec?.cfgPath, headSpec?.cfgPath].filter(Boolean);
    if (openProjects.length === 0) {
      return { baseTs7, headTs7 };
    }

    const api = new API({ cwd: apiHostDir });
    try {
      const snap = api.updateSnapshot({ openProjects });
      if (baseSpec) {
        const baseProject = snap.getProject(baseSpec.cfgPath);
        if (!baseProject) {
          throw new Error(`TS7 failed to open baseline contract project "${baseSpec.cfgPath}"`);
        }
        baseTs7 = inspectLoadedTs7Project(baseProject, baseSpec.projectRootDir);
      }
      if (headSpec) {
        const headProject = snap.getProject(headSpec.cfgPath);
        if (!headProject) {
          throw new Error(`TS7 failed to open head contract project "${headSpec.cfgPath}"`);
        }
        headTs7 = inspectLoadedTs7Project(headProject, headSpec.projectRootDir);
      }
    } finally {
      api.close();
    }

    return { baseTs7, headTs7 };
  } finally {
    fs.rmSync(tmpWorkDir, { recursive: true, force: true });
  }
}

function getScriptCacheSalt(apiHostDir) {
  const hit = scriptSaltByHostDir.get(apiHostDir);
  if (hit) return hit;
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(SELF_FILE_PATH));
  const tsPkgPath = path.join(apiHostDir, "node_modules/typescript/package.json");
  if (fs.existsSync(tsPkgPath)) {
    hash.update("\0");
    hash.update(fs.readFileSync(tsPkgPath));
  }
  const salt = hash.digest("hex");
  scriptSaltByHostDir.set(apiHostDir, salt);
  return salt;
}

function resolveBaselineCacheDir(opts) {
  if (opts.cacheDir === null || opts.cacheDir === false) return null;
  if (typeof opts.cacheDir === "string") {
    return opts.cacheDir.length > 0 ? path.resolve(opts.cacheDir) : null;
  }
  const envDir = process.env.WXTZ_CONTRACT_COMPAT_CACHE_DIR;
  if (envDir !== undefined) {
    return envDir.length > 0 ? path.resolve(envDir) : null;
  }
  return DEFAULT_DISK_CACHE_DIR;
}

function serializeBaselineCachePayload(key, baseline, baseTs7) {
  const validatorSpecs = [];
  for (const [action, spec] of baseline.validatorSpecs) {
    const enums = [];
    for (const [field, vals] of spec.enums) {
      enums.push([field, [...vals]]);
    }
    validatorSpecs.push([
      action,
      {
        fields: [...spec.fields],
        required: [...spec.required],
        deprecatedFields: [...spec.deprecatedFields],
        enums,
      },
    ]);
  }

  const contractMaps = [];
  for (const [action, cm] of baseline.contractMaps) {
    contractMaps.push([
      action,
      {
        reqFields: [...cm.reqFields.entries()],
        resFields: [...cm.resFields.entries()],
      },
    ]);
  }

  const ts7Actions = [];
  for (const [action, info] of baseTs7.actions) {
    ts7Actions.push([
      action,
      {
        resTypeStr: info.resTypeStr,
        fields: [...info.fields.entries()],
        openEscapeReasons: info.openEscapeReasons,
        hasLegacySystemConfigIndex: info.hasLegacySystemConfigIndex,
        isLegacySystemConfigOnly: info.isLegacySystemConfigOnly,
        topLevelNullable: info.topLevelNullable,
        topLevelOptional: info.topLevelOptional,
      },
    ]);
  }

  return JSON.stringify({
    schemaVersion: CACHE_SCHEMA_VERSION,
    key,
    baseline: {
      metaActions: [...baseline.metaActions],
      validatorSpecs,
      contractMaps,
    },
    baseTs7: {
      hasCloudContractMap: Boolean(baseTs7.hasCloudContractMap),
      actions: ts7Actions,
    },
  });
}

function deserializeBaselineCachePayload(rawJson, expectedKey) {
  const parsed = JSON.parse(rawJson);
  if (
    !parsed ||
    parsed.schemaVersion !== CACHE_SCHEMA_VERSION ||
    parsed.key !== expectedKey ||
    !parsed.baseline ||
    !parsed.baseTs7 ||
    !Array.isArray(parsed.baseline.metaActions) ||
    !Array.isArray(parsed.baseline.validatorSpecs) ||
    !Array.isArray(parsed.baseline.contractMaps) ||
    !Array.isArray(parsed.baseTs7.actions)
  ) {
    return null;
  }

  const validatorSpecs = new Map();
  for (const [action, spec] of parsed.baseline.validatorSpecs) {
    const enums = new Map();
    for (const [field, vals] of spec.enums) {
      enums.set(field, new Set(vals));
    }
    validatorSpecs.set(action, {
      fields: new Set(spec.fields),
      required: new Set(spec.required),
      deprecatedFields: new Set(spec.deprecatedFields),
      enums,
    });
  }

  const contractMaps = new Map();
  for (const [action, cm] of parsed.baseline.contractMaps) {
    contractMaps.set(action, {
      reqFields: new Map(cm.reqFields),
      resFields: new Map(cm.resFields),
    });
  }

  const ts7Actions = new Map();
  for (const [action, info] of parsed.baseTs7.actions) {
    ts7Actions.set(action, {
      resTypeStr: String(info.resTypeStr),
      fields: new Map(info.fields),
      openEscapeReasons: Array.isArray(info.openEscapeReasons) ? info.openEscapeReasons : [],
      hasLegacySystemConfigIndex: Boolean(info.hasLegacySystemConfigIndex),
      isLegacySystemConfigOnly: Boolean(info.isLegacySystemConfigOnly),
      topLevelNullable: Boolean(info.topLevelNullable),
      topLevelOptional: Boolean(info.topLevelOptional),
    });
  }

  return {
    baseline: {
      metaActions: new Set(parsed.baseline.metaActions),
      validatorSpecs,
      contractMaps,
    },
    baseTs7: {
      hasCloudContractMap: Boolean(parsed.baseTs7.hasCloudContractMap),
      actions: ts7Actions,
    },
  };
}

function buildCacheCoords(cacheDir, apiHostDir, commitSha) {
  const salt = getScriptCacheSalt(apiHostDir);
  const key = `${salt}:${commitSha}`;
  const filePath = path.join(cacheDir, `baseline-v${CACHE_SCHEMA_VERSION}-${salt.slice(0, 16)}-${commitSha}.json`);
  const memKey = `${cacheDir}::${key}`;
  return { key, filePath, memKey };
}

function readBaselineCache(cacheDir, apiHostDir, commitSha) {
  const { key, filePath, memKey } = buildCacheCoords(cacheDir, apiHostDir, commitSha);
  const memHit = gitRefEvaluatedCache.get(memKey);
  if (memHit) return memHit;
  if (!fs.existsSync(filePath)) return null;
  try {
    const entry = deserializeBaselineCachePayload(fs.readFileSync(filePath, "utf8"), key);
    if (entry) {
      gitRefEvaluatedCache.set(memKey, entry);
      return entry;
    }
  } catch {
    return null;
  }
  return null;
}

function writeBaselineCache(cacheDir, apiHostDir, commitSha, entry) {
  const { key, filePath, memKey } = buildCacheCoords(cacheDir, apiHostDir, commitSha);
  gitRefEvaluatedCache.set(memKey, entry);
  let tmpFile = null;
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    tmpFile = `${filePath}.${process.pid}.${++cacheTmpSeq}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmpFile, serializeBaselineCachePayload(key, entry.baseline, entry.baseTs7), "utf8");
    fs.renameSync(tmpFile, filePath);
    tmpFile = null;
  } catch {
    if (tmpFile) {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch (cleanupErr) {
        void cleanupErr;
      }
    }
  }
}

export function diffContractSnapshots(baseline, head, ts7Pair = null) {
  const violations = [];
  const allBaseActions = new Set([...baseline.metaActions, ...baseline.validatorSpecs.keys()]);

  for (const action of [...allBaseActions].sort()) {
    const inBaseMeta = baseline.metaActions.has(action);
    const inHeadMeta = head.metaActions.has(action);
    const inBaseSpec = baseline.validatorSpecs.has(action);
    const inHeadSpec = head.validatorSpecs.has(action);
    if ((inBaseMeta && !inHeadMeta) || (inBaseSpec && !inHeadSpec)) {
      violations.push({
        kind: "action_removed",
        action,
        message: `Removed released cloud action "${action}" (meta:${inBaseMeta}->${inHeadMeta}, spec:${inBaseSpec}->${inHeadSpec})`,
      });
      continue;
    }

    const baseSpec = baseline.validatorSpecs.get(action);
    const headSpec = head.validatorSpecs.get(action);
    if (baseSpec && headSpec) {
      for (const reqField of [...headSpec.required].sort()) {
        if (!baseSpec.required.has(reqField)) {
          violations.push({
            kind: "required_field_added",
            action,
            field: reqField,
            message: `Action "${action}" added new required input field "${reqField}"`,
          });
        }
      }
      for (const field of [...(baseSpec.fields ?? [])].sort()) {
        const stillActive = Boolean(headSpec.fields?.has(field));
        const movedToDeprecated = headSpec.deprecatedFields.has(field);
        if (!stillActive && !movedToDeprecated) {
          violations.push({
            kind: "input_field_removed",
            action,
            field,
            message: `Action "${action}" removed released input field "${field}" from spec.fields without listing it in deprecatedFields`,
          });
        }
      }
      for (const [field, baseEnum] of baseSpec.enums) {
        const headEnum = headSpec.enums.get(field);
        if (!headEnum) continue;
        for (const val of [...baseEnum].sort()) {
          if (!headEnum.has(val)) {
            violations.push({
              kind: "enum_narrowed",
              action,
              field,
              value: val,
              message: `Action "${action}" enum "${field}" removed released value "${val}"`,
            });
          }
        }
      }
    }

    const baseContract = baseline.contractMaps.get(action);
    const headContract = head.contractMaps.get(action);
    if (baseContract && headContract) {
      for (const [field, headMeta] of headContract.reqFields) {
        if (headMeta.optional) continue;
        const baseMeta = baseContract.reqFields.get(field);
        if (!baseMeta || baseMeta.optional) {
          const alreadyFlagged = violations.some((v) => v.kind === "required_field_added" && v.action === action && v.field === field);
          if (!alreadyFlagged) {
            violations.push({
              kind: "required_field_added",
              action,
              field,
              message: `Action "${action}" contract req tightened "${field}" to required`,
            });
          }
        }
      }
      if (!ts7Pair && baseContract.resFields.size > 0 && headContract.resFields.size > 0) {
        for (const field of [...baseContract.resFields.keys()].sort()) {
          const baseMeta = baseContract.resFields.get(field);
          const headMeta = headContract.resFields.get(field);
          if (!headMeta) {
            violations.push({
              kind: "response_field_removed",
              action,
              field,
              message: `Action "${action}" removed released response field "${field}"`,
            });
          } else if (!baseMeta?.optional && headMeta.optional) {
            violations.push({
              kind: "response_field_made_optional",
              action,
              field,
              message: `Action "${action}" weakened required response field "${field}" to optional`,
            });
          }
        }
      }
    }
  }

  if (ts7Pair) {
    const { baseTs7, headTs7 } = ts7Pair;
    if (headTs7.hasCloudContractMap) {
      for (const action of [...head.metaActions].sort()) {
        if (!headTs7.actions.has(action)) {
          violations.push({
            kind: "response_open_record_escape",
            action,
            message: `Action "${action}" in CLOUD_ACTION_META is missing from CloudContractMap TS7 response audit`,
          });
        }
      }
    }

    for (const [action, headInfo] of [...headTs7.actions.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const baseInfo = baseTs7.actions.get(action);
      const unauthorizedSystemConfigEscape =
        headInfo.hasLegacySystemConfigIndex && !baseInfo?.isLegacySystemConfigOnly;
      if (headInfo.openEscapeReasons.length > 0 || unauthorizedSystemConfigEscape) {
        const reasonText =
          headInfo.openEscapeReasons.length > 0
            ? headInfo.openEscapeReasons.join("; ")
            : `${headInfo.resTypeStr} (open [key: string]: unknown index signature)`;
        violations.push({
          kind: "response_open_record_escape",
          action,
          message: `Action "${action}" top-level response degenerates into open/untyped shape: ${reasonText}`,
        });
      }
    }

    for (const [action, baseInfo] of [...baseTs7.actions.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (violations.some((v) => v.kind === "action_removed" && v.action === action)) continue;
      const headInfo = headTs7.actions.get(action);
      if (!headInfo) continue;

      if ((!baseInfo.topLevelNullable && headInfo.topLevelNullable) || (!baseInfo.topLevelOptional && headInfo.topLevelOptional)) {
        violations.push({
          kind: "response_field_made_optional",
          action,
          field: "<response>",
          message: `Action "${action}" weakened non-nullable response (${baseInfo.resTypeStr}) to nullable/optional (${headInfo.resTypeStr})`,
        });
      }

      if (headInfo.openEscapeReasons.length > 0) continue;

      for (const [field, baseFieldMeta] of [...baseInfo.fields.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const headFieldMeta = headInfo.fields.get(field);
        if (!headFieldMeta) {
          const already = violations.some(
            (v) => v.kind === "response_field_removed" && v.action === action && v.field === field,
          );
          if (!already) {
            violations.push({
              kind: "response_field_removed",
              action,
              field,
              message: `Action "${action}" removed released response field "${field}"`,
            });
          }
        } else if (!baseFieldMeta.optional && headFieldMeta.optional) {
          const already = violations.some(
            (v) => v.kind === "response_field_made_optional" && v.action === action && v.field === field,
          );
          if (!already) {
            violations.push({
              kind: "response_field_made_optional",
              action,
              field,
              message: `Action "${action}" weakened required response field "${field}" to optional`,
            });
          }
        }
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

function isCiEnv() {
  return Boolean(process.env.CI && process.env.CI !== "false" && process.env.CI !== "0");
}

function isShallowGitRepo(rootDir) {
  try {
    const out = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim() === "true";
  } catch {
    return false;
  }
}

export function checkContractCompat(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const startedAt = performance.now();
  const apiHostDir = resolveTs7ApiHostDir(rootDir);
  const headTargetDir = opts.headDir ?? rootDir;
  let baselineLabel;
  let baseline;
  let baseTs7;
  let headTs7;

  if (opts.baselineDir) {
    baselineLabel = opts.baselineDir;
    baseline = extractContractSnapshot(readFilesFromDir(opts.baselineDir));
    if (baseline.metaActions.size === 0) {
      return {
        ok: false,
        skipped: false,
        baseTag: baselineLabel,
        baselineActionCount: 0,
        headActionCount: 0,
        durationMs: Math.round(performance.now() - startedAt),
        violations: [{ kind: "baseline_empty", action: "*", message: `No CLOUD_ACTION_META actions found in baseline "${baselineLabel}"` }],
      };
    }
    ({ baseTs7, headTs7 } = inspectTs7ProjectsSingleServer({
      baseSource: { kind: "dir", dir: opts.baselineDir },
      headDir: headTargetDir,
      apiHostDir,
    }));
  } else {
    const tag = opts.baseTag ?? resolveLatestSemverTag(rootDir);
    if (!tag) {
      const shallow = isShallowGitRepo(rootDir);
      const strictNoTag = opts.strictNoTag ?? isCiEnv();
      if (strictNoTag) {
        return {
          ok: false,
          skipped: false,
          shallow,
          baseTag: null,
          durationMs: Math.round(performance.now() - startedAt),
          violations: [
            {
              kind: "missing_tag",
              action: "*",
              message: shallow
                ? "No SemVer release tag (vX.Y.Z) found in shallow git clone; fetch tags (git fetch --tags) or use fetch-depth: 0"
                : "No SemVer release tag (vX.Y.Z) found",
            },
          ],
        };
      }
      return {
        ok: true,
        skipped: true,
        shallow,
        warning: shallow
          ? "Shallow git clone has no SemVer release tag (vX.Y.Z); run git fetch --tags to enable contract compat checks"
          : "No SemVer release tag (vX.Y.Z) found; contract compat check skipped",
        baseTag: null,
        durationMs: Math.round(performance.now() - startedAt),
        violations: [],
      };
    }

    baselineLabel = tag;
    const cacheDir = resolveBaselineCacheDir(opts);
    const commitSha = resolveGitCommitSha(rootDir, tag);
    const cachedBase = commitSha && cacheDir ? readBaselineCache(cacheDir, apiHostDir, commitSha) : null;

    if (cachedBase && cachedBase.baseline.metaActions.size > 0) {
      baseline = cachedBase.baseline;
      ({ baseTs7, headTs7 } = inspectTs7ProjectsSingleServer({
        baseSource: { kind: "cached", value: cachedBase.baseTs7 },
        headDir: headTargetDir,
        apiHostDir,
      }));
    } else {
      const bundle = readGitRefBundle(rootDir, commitSha ?? tag);
      baseline = extractContractSnapshot(bundle.contractFiles);
      if (baseline.metaActions.size === 0) {
        return {
          ok: false,
          skipped: false,
          baseTag: baselineLabel,
          baselineActionCount: 0,
          headActionCount: 0,
          durationMs: Math.round(performance.now() - startedAt),
          violations: [{ kind: "baseline_empty", action: "*", message: `No CLOUD_ACTION_META actions found in baseline "${baselineLabel}"` }],
        };
      }
      ({ baseTs7, headTs7 } = inspectTs7ProjectsSingleServer({
        baseSource: { kind: "blobs", blobs: bundle.sharedBlobs },
        headDir: headTargetDir,
        apiHostDir,
      }));
      if (commitSha && cacheDir) {
        writeBaselineCache(cacheDir, apiHostDir, commitSha, { baseline, baseTs7 });
      }
    }
  }

  const head = extractContractSnapshot(readFilesFromDir(headTargetDir));
  const ts7Pair = baseTs7.actions.size > 0 || headTs7.actions.size > 0 ? { baseTs7, headTs7 } : null;
  const diff = diffContractSnapshots(baseline, head, ts7Pair);

  return {
    ok: diff.ok,
    skipped: false,
    baseTag: baselineLabel,
    baselineActionCount: baseline.metaActions.size,
    headActionCount: head.metaActions.size,
    ts7AuditedResponseActions: headTs7.actions.size,
    durationMs: Math.round(performance.now() - startedAt),
    violations: diff.violations,
  };
}

export const CONTRACT_COMPAT_BYPASS_PROBES = Object.freeze([
  {
    id: "action_removed_blocked",
    expectedKind: "action_removed",
    relPath: "packages/shared/src/contracts/metaContracts.ts",
    search: '  "buyer.claimPassport": { domain: "buyer", readOnly: false, authLevel: "buyer" },\n',
    replace: "",
  },
  {
    id: "required_field_added_blocked",
    expectedKind: "required_field_added",
    relPath: "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts",
    search: '"buyer.claimPassport": { fields: { bagQrCode: "string" }, required: ["bagQrCode"] },',
    replace: '"buyer.claimPassport": { fields: { bagQrCode: "string", extraRequired: "string" }, required: ["bagQrCode", "extraRequired"] },',
  },
  {
    id: "input_field_removed_blocked",
    expectedKind: "input_field_removed",
    relPath: "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts",
    search: '  "auth.login": f("phoneCode phone nickname"),',
    replace: '  "auth.login": f("phoneCode phone"),',
  },
  {
    id: "enum_narrowed_blocked",
    expectedKind: "enum_narrowed",
    relPath: "packages/shared/src/contracts/metaContracts.ts",
    search: ', "quality_defect"]',
    replace: "]",
  },
  {
    id: "response_field_removed_blocked",
    expectedKind: "response_field_removed",
    relPath: "packages/shared/src/contracts/buyerContracts.ts",
    search: "  alreadyClaimed: boolean;\n",
    replace: "",
  },
  {
    id: "response_field_made_optional_blocked",
    expectedKind: "response_field_made_optional",
    relPath: "packages/shared/src/contracts/buyerContracts.ts",
    search: "  alreadyClaimed: boolean;\n",
    replace: "  alreadyClaimed?: boolean;\n",
  },
  {
    id: "response_open_record_escape_blocked",
    expectedKind: "response_open_record_escape",
    relPath: "packages/shared/src/contracts/buyerContracts.ts",
    search: "export interface BuyerPassportClaimView {",
    replace: "export type BuyerPassportClaimView = Record<string, unknown>;\ninterface __UnusedBuyerPassportClaimView {",
  },
  {
    id: "response_union_open_record_escape_blocked",
    expectedKind: "response_open_record_escape",
    relPath: "packages/shared/src/contracts/buyerContracts.ts",
    search: "export interface BuyerPassportClaimView {",
    replace: "export type BuyerPassportClaimView = __OrigBuyerPassportClaimView | Record<string, unknown>;\ninterface __OrigBuyerPassportClaimView {",
  },
]);

function main() {
  const { values } = parseArgs({
    options: {
      "base-tag": { type: "string" },
      "baseline-dir": { type: "string" },
      "head-dir": { type: "string" },
      json: { type: "boolean", default: false },
      "strict-no-tag": { type: "boolean" },
    },
    strict: true,
  });

  const report = checkContractCompat({
    rootDir: ROOT,
    baseTag: values["base-tag"],
    baselineDir: values["baseline-dir"],
    headDir: values["head-dir"],
    strictNoTag: values["strict-no-tag"],
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.skipped) {
    console.warn(`[check:contract-compat] WARN/SKIP — ${report.warning} (${report.durationMs}ms)`);
  } else if (report.ok) {
    console.log(
      `[check:contract-compat] OK — base=${report.baseTag} (${report.baselineActionCount}->${report.headActionCount} actions, ts7Res=${report.ts7AuditedResponseActions ?? 0}, 0 breaking changes, ${report.durationMs}ms)`,
    );
  } else {
    console.error(`[check:contract-compat] FAILED — base=${report.baseTag} found ${report.violations.length} breaking change(s) (${report.durationMs}ms):`);
    for (const v of report.violations) {
      console.error(`  - [${v.kind}] ${v.message}`);
    }
  }
  process.exit(report.ok ? 0 : 1);
}

if (isMainModule(import.meta.url)) {
  main();
}

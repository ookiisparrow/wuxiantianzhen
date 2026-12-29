#!/usr/bin/env node
/**
 * Cross-version additive-only contract compatibility gate powered by `oxc-parser`.
 * Compares the latest released SemVer git tag (`vX.Y.Z`) against the current working tree
 * across `packages/shared/src/contracts/*.ts` and `packages/cloud/src/runtime/payloadValidatorSpecs*.ts`.
 *
 * Blocks 4 breaking changes within the compatibility window:
 *   1. `action_removed`          — deleting a previously released cloud action
 *   2. `required_field_added`    — adding a new required input field or tightening optional -> required
 *   3. `enum_narrowed`           — removing an existing string literal value from a validator enum
 *   4. `response_field_removed`  — deleting a previously released top-level response field
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parseSync } from "oxc-parser";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTRACTS_REL_DIR = "packages/shared/src/contracts";
const RUNTIME_REL_DIR = "packages/cloud/src/runtime";
const SEMVER_TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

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

function readFilesFromGitRef(rootDir, ref) {
  const files = new Map();
  const listDir = (relDir, matcher) => {
    let raw = "";
    try {
      raw = execFileSync("git", ["ls-tree", "--name-only", ref, `${relDir}/`], {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      return;
    }
    for (const line of raw.split(/\r?\n/)) {
      const entry = line.trim();
      if (!entry) continue;
      const base = path.posix.basename(entry);
      if (!matcher(base)) continue;
      const relPath = entry.includes("/") ? entry : `${relDir}/${entry}`;
      try {
        const content = execFileSync("git", ["show", `${ref}:${relPath}`], {
          cwd: rootDir,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
        files.set(relPath, content);
      } catch {
        // Ignore entries unreadable in ref
      }
    }
  };
  listDir(CONTRACTS_REL_DIR, (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
  listDir(RUNTIME_REL_DIR, (f) => /^payloadValidatorSpecs.*\.ts$/.test(f) && !f.endsWith(".test.ts"));
  return files;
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
    const s = stringLiteralValue(el);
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
  if (u.type === "CallExpression" && u.callee?.type === "MemberExpression") {
    const obj = u.callee.object;
    const prop = u.callee.property;
    if (obj?.type === "Identifier" && obj.name === "Object" && prop?.type === "Identifier" && prop.name === "freeze") {
      if (u.arguments?.[0]) collectObjectEntries(u.arguments[0], env, out, seen);
      return out;
    }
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
      if (k) fields.set(k, { optional: Boolean(m.optional) });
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
        if (k) fields.set(k, { optional: Boolean(m.optional) });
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
      const reqArr = collectStringArray(getObjectProp(specNode, "required", validatorEnv), validatorEnv) ?? [];
      const depArr = collectStringArray(getObjectProp(specNode, "deprecatedFields", validatorEnv), validatorEnv) ?? [];
      const enumsNode = getObjectProp(specNode, "enums", validatorEnv);
      const enums = new Map();
      for (const [field, enumExpr] of collectObjectEntries(enumsNode, validatorEnv)) {
        const vals = collectStringArray(enumExpr, validatorEnv);
        if (field && vals) enums.set(field, new Set(vals));
      }
      validatorSpecs.set(action, {
        required: new Set(reqArr),
        deprecatedFields: new Set(depArr),
        enums,
      });
    }
  }

  return { metaActions, validatorSpecs, contractMaps };
}

export function diffContractSnapshots(baseline, head) {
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
      if (baseContract.resFields.size > 0 && headContract.resFields.size > 0) {
        for (const field of [...baseContract.resFields.keys()].sort()) {
          if (!headContract.resFields.has(field)) {
            violations.push({
              kind: "response_field_removed",
              action,
              field,
              message: `Action "${action}" removed released response field "${field}"`,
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
  let baselineLabel;
  let baselineFiles;

  if (opts.baselineDir) {
    baselineLabel = opts.baselineDir;
    baselineFiles = readFilesFromDir(opts.baselineDir);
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
    baselineFiles = readFilesFromGitRef(rootDir, tag);
  }

  const headFiles = opts.headDir ? readFilesFromDir(opts.headDir) : readFilesFromDir(rootDir);
  const baseline = extractContractSnapshot(baselineFiles);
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
  const head = extractContractSnapshot(headFiles);
  const diff = diffContractSnapshots(baseline, head);
  return {
    ok: diff.ok,
    skipped: false,
    baseTag: baselineLabel,
    baselineActionCount: baseline.metaActions.size,
    headActionCount: head.metaActions.size,
    durationMs: Math.round(performance.now() - startedAt),
    violations: diff.violations,
  };
}

export const CONTRACT_COMPAT_BYPASS_PROBES = Object.freeze([
  { id: "action_removed_blocked", expectedKind: "action_removed", relPath: "packages/shared/src/contracts/metaContracts.ts", search: '  "buyer.claimPassport": { domain: "buyer", readOnly: false, authLevel: "buyer" },\n', replace: "" },
  { id: "required_field_added_blocked", expectedKind: "required_field_added", relPath: "packages/cloud/src/runtime/payloadValidatorSpecsClient.ts", search: '"buyer.claimPassport": { fields: { bagQrCode: "string" }, required: ["bagQrCode"] },', replace: '"buyer.claimPassport": { fields: { bagQrCode: "string", extraRequired: "string" }, required: ["bagQrCode", "extraRequired"] },' },
  { id: "enum_narrowed_blocked", expectedKind: "enum_narrowed", relPath: "packages/shared/src/contracts/metaContracts.ts", search: ', "quality_defect"]', replace: "]" },
  { id: "response_field_removed_blocked", expectedKind: "response_field_removed", relPath: "packages/shared/src/contracts/buyerContracts.ts", search: "  alreadyClaimed: boolean;\n", replace: "" },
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
      `[check:contract-compat] OK — base=${report.baseTag} (${report.baselineActionCount}->${report.headActionCount} actions, 0 breaking changes, ${report.durationMs}ms)`,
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

#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { builtinModules, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import {
  decodeJsStringLiteral,
  findMatchingTokenDelim as findMatchingDelim,
  scanJsTsModuleSpecifiers,
  tokenizeJsTs,
  unwrapParenTokens,
} from "./audit/js-lexer.mjs";
import { compactCloudJs } from "./cloud-minify.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "dist/cloud/wxtz-api");
const LOCAL_EXPORT_START_WORDS = new Set(["default", "const", "let", "var", "function", "async", "class"]);
const ESM_PARSE_CACHE = new Map();
let esmParseWorkerState = null;

function getEsmParseWorker() {
  if (esmParseWorkerState !== null) return esmParseWorkerState;
  try {
    const sab = new SharedArrayBuffer(4);
    const ctrl = new Int32Array(sab);
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(
      'const vm=require("node:vm"),{workerData:{ctrl,port}}=require("node:worker_threads");port.on("message",(c)=>{let r;try{const m=new vm.SourceTextModule(c);r={ok:true,staticSpecs:m.dependencySpecifiers};}catch{r={ok:false,staticSpecs:[]};}port.postMessage(r);Atomics.store(ctrl,0,1);Atomics.notify(ctrl,0);});',
      {
        eval: true,
        execArgv: ["--experimental-vm-modules", "--no-warnings"],
        workerData: { ctrl, port: port2 },
        transferList: [port2],
      },
    );
    worker.unref();
    port1.unref();
    esmParseWorkerState = { ctrl, port: port1, worker };
  } catch {
    esmParseWorkerState = false;
  }
  return esmParseWorkerState;
}

function parseV8EsmModuleFallback(code) {
  const res = spawnSync(
    process.execPath,
    [
      "--experimental-vm-modules",
      "--no-warnings",
      "-e",
      'const fs=require("node:fs"),vm=require("node:vm");const m=new vm.SourceTextModule(fs.readFileSync(0,"utf8"));process.stdout.write(JSON.stringify(m.dependencySpecifiers));',
    ],
    { input: code, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
  );
  if (res.status !== 0) return { ok: false, staticSpecs: [] };
  try {
    const parsed = JSON.parse(res.stdout || "[]");
    return { ok: true, staticSpecs: Array.isArray(parsed) ? parsed : [] };
  } catch {
    return { ok: true, staticSpecs: [] };
  }
}

function parseV8EsmModule(code) {
  const cached = ESM_PARSE_CACHE.get(code);
  if (cached !== undefined) return cached;
  const ws = getEsmParseWorker();
  let result;
  if (ws) {
    Atomics.store(ws.ctrl, 0, 0);
    ws.port.postMessage(code);
    Atomics.wait(ws.ctrl, 0, 0);
    result = receiveMessageOnPort(ws.port)?.message ?? { ok: false, staticSpecs: [] };
  } else {
    result = parseV8EsmModuleFallback(code);
  }
  if (ESM_PARSE_CACHE.size >= 512) ESM_PARSE_CACHE.clear();
  ESM_PARSE_CACHE.set(code, result);
  return result;
}

function canParseEsm(code) {
  return parseV8EsmModule(code).ok;
}

function isSameExportedVarDeclaration(declKw, declBodyBeforeComma) {
  const base = `export ${declKw} ${declBodyBeforeComma}, __wxtz_probe__ = 0;`;
  return (
    canParseEsm(base) &&
    !canParseEsm(`${base}\nconst __wxtz_probe__ = 0;`) &&
    !canParseEsm(`${base}\nexport { __wxtz_probe__ };`)
  );
}

const v8IsDivisionAt = (src, slashIdx) =>
  canParseEsm(`${src.slice(0, slashIdx)}%${src.slice(slashIdx + 1)}`);

function stripSpecifierQueryHash(spec) {
  return spec.replace(/[?#][\s\S]*$/, "");
}

function decodeModuleSpecifierToken(tok, { allowTemplate = false } = {}) {
  if (!tok) return null;
  if (tok.type !== "string" && !(allowTemplate && tok.type === "template")) return null;
  if (tok.value.length < 2) return null;
  const cookedSpec = decodeJsStringLiteral(tok.value);
  if (cookedSpec === null) return null;
  const rawInner = tok.value.slice(1, -1);
  const cleanSpec = stripSpecifierQueryHash(cookedSpec);
  return {
    cookedSpec,
    cleanSpec,
    hasQueryOrHash: cleanSpec !== cookedSpec,
    hasEscape: rawInner.includes("\\"),
    isTemplate: tok.type === "template",
  };
}

function parseBraceSpecifierList(innerTokens, { pickExported = false } = {}) {
  const names = [];
  let i = 0;
  while (i < innerTokens.length) {
    const first = innerTokens[i];
    if (first.type !== "ident" || first.hasUnicodeEscape) return null;
    const second = innerTokens[i + 1];
    if (!second) {
      names.push(first.value);
      i += 1;
      break;
    }
    if (second.type === "punct" && second.value === ",") {
      names.push(first.value);
      i += 2;
      continue;
    }
    if (second.type === "ident" && second.value === "as") {
      const third = innerTokens[i + 2];
      if (!third || third.type !== "ident" || third.hasUnicodeEscape) return null;
      names.push(pickExported ? third.value : first.value);
      const fourth = innerTokens[i + 3];
      if (!fourth) {
        i += 3;
        break;
      }
      if (fourth.type === "punct" && fourth.value === ",") {
        i += 4;
        continue;
      }
      return null;
    }
    return null;
  }
  return names;
}

function isValidNamedSpecifierListSyntax(innerTokens) {
  let i = 0;
  while (i < innerTokens.length) {
    const first = innerTokens[i];
    if (first.type !== "ident" && first.type !== "string") return false;
    const second = innerTokens[i + 1];
    if (!second) return first.type === "ident";
    if (second.type === "punct" && second.value === ",") {
      if (first.type !== "ident") return false;
      i += 2;
      continue;
    }
    if (second.type === "ident" && second.value === "as") {
      const third = innerTokens[i + 2];
      if (!third || third.type !== "ident") return false;
      const fourth = innerTokens[i + 3];
      if (!fourth) return true;
      if (fourth.type === "punct" && fourth.value === ",") {
        i += 4;
        continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

function validateImportClause(clauseTokens) {
  if (clauseTokens.length === 0) return { valid: false, namedBindings: null };
  if (clauseTokens.length === 1 && clauseTokens[0].type === "ident") {
    return { valid: true, namedBindings: null };
  }
  if (
    clauseTokens.length === 3 &&
    clauseTokens[0].type === "punct" &&
    clauseTokens[0].value === "*" &&
    clauseTokens[1].type === "ident" &&
    clauseTokens[1].value === "as" &&
    clauseTokens[2].type === "ident"
  ) {
    return { valid: true, namedBindings: null };
  }
  if (
    clauseTokens[0].type === "punct" &&
    clauseTokens[0].value === "{" &&
    clauseTokens[clauseTokens.length - 1].type === "punct" &&
    clauseTokens[clauseTokens.length - 1].value === "}"
  ) {
    const closeIdx = findMatchingDelim(clauseTokens, 0, "{", "}");
    if (closeIdx !== clauseTokens.length - 1) return { valid: false, namedBindings: null };
    const inner = clauseTokens.slice(1, -1);
    if (!isValidNamedSpecifierListSyntax(inner)) return { valid: false, namedBindings: null };
    return { valid: true, namedBindings: parseBraceSpecifierList(inner, { pickExported: false }) };
  }
  if (
    clauseTokens[0].type === "ident" &&
    clauseTokens[1]?.type === "punct" &&
    clauseTokens[1].value === ","
  ) {
    const rest = clauseTokens.slice(2);
    if (
      rest.length === 3 &&
      rest[0].type === "punct" &&
      rest[0].value === "*" &&
      rest[1].type === "ident" &&
      rest[1].value === "as" &&
      rest[2].type === "ident"
    ) {
      return { valid: true, namedBindings: null };
    }
    if (
      rest.length >= 2 &&
      rest[0].type === "punct" &&
      rest[0].value === "{" &&
      rest[rest.length - 1].type === "punct" &&
      rest[rest.length - 1].value === "}" &&
      findMatchingDelim(rest, 0, "{", "}") === rest.length - 1 &&
      isValidNamedSpecifierListSyntax(rest.slice(1, -1))
    ) {
      return { valid: true, namedBindings: null };
    }
  }
  return { valid: false, namedBindings: null };
}

function hasImportAttributesToken(tok) {
  return Boolean(
    tok &&
      tok.type === "ident" &&
      !tok.isPropertyAccess &&
      (tok.value === "with" || tok.value === "assert"),
  );
}

function isMethodDefinitionNamedImport(src, syntaxValid, tokens, importIdx, closeParenIdx, braceDepth) {
  if (braceDepth <= 0) return false;
  if (tokens[closeParenIdx + 1]?.type !== "punct" || tokens[closeParenIdx + 1].value !== "{") {
    return false;
  }
  if (!syntaxValid) return false;
  const impTok = tokens[importIdx];
  return !canParseEsm(`${src.slice(0, impTok.start)}import.meta.fn${src.slice(impTok.end)}`);
}

function scanModuleImports(src) {
  const v8Res = parseV8EsmModule(src);
  const syntaxValid = v8Res.ok;
  const { tokens, hasLexAnomaly } = tokenizeJsTs(src, {
    isDivisionAt: syntaxValid ? v8IsDivisionAt : null,
  });
  const imports = [];
  let unresolvable = !syntaxValid || hasLexAnomaly;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.type === "punct") {
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === "{") braceDepth += 1;
      else if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    if (tok.type !== "ident" || tok.isPropertyAccess) continue;

    if (tok.value === "import") {
      const next = tokens[t + 1];
      if (next?.type === "punct" && next.value === ".") {
        const prop = tokens[t + 2];
        if (!prop || prop.type !== "ident" || prop.value !== "meta") {
          unresolvable = true;
        } else if (
          tokens[t + 3]?.type === "punct" &&
          tokens[t + 3].value === "." &&
          tokens[t + 4]?.type === "ident" &&
          tokens[t + 4].value === "resolve"
        ) {
          unresolvable = true;
        }
        continue;
      }

      if (next?.type === "punct" && next.value === "(") {
        const closeIdx = findMatchingDelim(tokens, t + 1, "(", ")");
        if (closeIdx < 0) {
          unresolvable = true;
          continue;
        }
        if (isMethodDefinitionNamedImport(src, syntaxValid, tokens, t, closeIdx, braceDepth)) {
          continue;
        }
        let nestedParen = 0;
        let nestedBrace = 0;
        let nestedBracket = 0;
        let commaIdx = -1;
        for (let k = t + 2; k < closeIdx; k += 1) {
          const inner = tokens[k];
          if (inner.type !== "punct") continue;
          if (inner.value === "(") nestedParen += 1;
          else if (inner.value === ")") nestedParen -= 1;
          else if (inner.value === "{") nestedBrace += 1;
          else if (inner.value === "}") nestedBrace -= 1;
          else if (inner.value === "[") nestedBracket += 1;
          else if (inner.value === "]") nestedBracket -= 1;
          else if (inner.value === "," && nestedParen === 0 && nestedBrace === 0 && nestedBracket === 0) {
            commaIdx = k;
            break;
          }
        }
        const hasOptionsArg = commaIdx >= 0;
        const firstArgEnd = hasOptionsArg ? commaIdx : closeIdx;
        const unwrappedArg = unwrapParenTokens(tokens, t + 2, firstArgEnd);
        if (unwrappedArg.endIdx - unwrappedArg.startIdx !== 1) {
          unresolvable = true;
          continue;
        }
        const decoded = decodeModuleSpecifierToken(tokens[unwrappedArg.startIdx], { allowTemplate: true });
        if (!decoded) {
          unresolvable = true;
          continue;
        }
        if (decoded.hasEscape || hasOptionsArg || unwrappedArg.unwrapped) unresolvable = true;
        imports.push({
          kind: "dynamic",
          rawSpec: decoded.cookedSpec,
          cookedSpec: decoded.cookedSpec,
          cleanSpec: decoded.cleanSpec,
          hasQueryOrHash: decoded.hasQueryOrHash,
          hasEscape: decoded.hasEscape,
          isTemplate: decoded.isTemplate,
          hasAttributes: hasOptionsArg,
          namedBindings: null,
        });
        continue;
      }

      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
        if (next?.type === "string") {
          const decoded = decodeModuleSpecifierToken(next);
          const hasAttrs = hasImportAttributesToken(tokens[t + 2]);
          if (!decoded) {
            unresolvable = true;
          } else {
            if (decoded.hasEscape || hasAttrs) unresolvable = true;
            imports.push({
              kind: "side_effect",
              rawSpec: decoded.cookedSpec,
              cookedSpec: decoded.cookedSpec,
              cleanSpec: decoded.cleanSpec,
              hasQueryOrHash: decoded.hasQueryOrHash,
              hasEscape: decoded.hasEscape,
              isTemplate: false,
              hasAttributes: hasAttrs,
              namedBindings: null,
            });
          }
          t += 1;
          continue;
        }

        let fromIdx = -1;
        let clauseBrace = 0;
        for (let k = t + 1; k < tokens.length; k += 1) {
          const cur = tokens[k];
          if (cur.type === "punct") {
            if (cur.value === "{") clauseBrace += 1;
            else if (cur.value === "}") {
              clauseBrace -= 1;
              if (clauseBrace < 0) break;
            } else if (cur.value === ";" && clauseBrace === 0) {
              break;
            }
            continue;
          }
          if (
            clauseBrace === 0 &&
            cur.type === "ident" &&
            cur.value === "from" &&
            tokens[k + 1]?.type === "string"
          ) {
            fromIdx = k;
            break;
          }
        }

        if (fromIdx < 0 || tokens[fromIdx + 1]?.type !== "string") {
          unresolvable = true;
          continue;
        }
        const clause = validateImportClause(tokens.slice(t + 1, fromIdx));
        const decoded = decodeModuleSpecifierToken(tokens[fromIdx + 1]);
        const hasAttrs = hasImportAttributesToken(tokens[fromIdx + 2]);
        if (!decoded) {
          unresolvable = true;
        } else {
          if (!clause.valid || decoded.hasEscape || hasAttrs) unresolvable = true;
          imports.push({
            kind: "import_from",
            rawSpec: decoded.cookedSpec,
            cookedSpec: decoded.cookedSpec,
            cleanSpec: decoded.cleanSpec,
            hasQueryOrHash: decoded.hasQueryOrHash,
            hasEscape: decoded.hasEscape,
            isTemplate: false,
            hasAttributes: hasAttrs,
            namedBindings: clause.valid ? clause.namedBindings : null,
          });
        }
        t = fromIdx + 1;
      }
      continue;
    }

    if (tok.value === "export" && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      const next = tokens[t + 1];
      if (!next) {
        unresolvable = true;
        continue;
      }
      if (next.type === "punct" && next.value === "*") {
        if (
          tokens[t + 2]?.type === "ident" &&
          tokens[t + 2].value === "from" &&
          tokens[t + 3]?.type === "string"
        ) {
          const decoded = decodeModuleSpecifierToken(tokens[t + 3]);
          const hasAttrs = hasImportAttributesToken(tokens[t + 4]);
          if (!decoded) {
            unresolvable = true;
          } else {
            if (decoded.hasEscape || hasAttrs) unresolvable = true;
            imports.push({
              kind: "export_star",
              rawSpec: decoded.cookedSpec,
              cookedSpec: decoded.cookedSpec,
              cleanSpec: decoded.cleanSpec,
              hasQueryOrHash: decoded.hasQueryOrHash,
              hasEscape: decoded.hasEscape,
              isTemplate: false,
              hasAttributes: hasAttrs,
              namedBindings: null,
            });
          }
          t += 3;
          continue;
        }
        if (
          tokens[t + 2]?.type === "ident" &&
          tokens[t + 2].value === "as" &&
          (tokens[t + 3]?.type === "ident" || tokens[t + 3]?.type === "string") &&
          tokens[t + 4]?.type === "ident" &&
          tokens[t + 4].value === "from" &&
          tokens[t + 5]?.type === "string"
        ) {
          const decoded = decodeModuleSpecifierToken(tokens[t + 5]);
          const hasAttrs = hasImportAttributesToken(tokens[t + 6]);
          if (!decoded) {
            unresolvable = true;
          } else {
            if (decoded.hasEscape || hasAttrs) unresolvable = true;
            imports.push({
              kind: "export_ns",
              rawSpec: decoded.cookedSpec,
              cookedSpec: decoded.cookedSpec,
              cleanSpec: decoded.cleanSpec,
              hasQueryOrHash: decoded.hasQueryOrHash,
              hasEscape: decoded.hasEscape,
              isTemplate: false,
              hasAttributes: hasAttrs,
              namedBindings: null,
            });
          }
          t += 5;
          continue;
        }
        unresolvable = true;
        continue;
      }

      if (next.type === "punct" && next.value === "{") {
        const closeIdx = findMatchingDelim(tokens, t + 1, "{", "}");
        if (closeIdx < 0) {
          unresolvable = true;
          continue;
        }
        if (tokens[closeIdx + 1]?.type === "ident" && tokens[closeIdx + 1].value === "from") {
          const specTok = tokens[closeIdx + 2];
          const decoded = decodeModuleSpecifierToken(specTok);
          const hasAttrs = hasImportAttributesToken(tokens[closeIdx + 3]);
          if (!decoded) {
            unresolvable = true;
          } else {
            if (decoded.hasEscape || hasAttrs) unresolvable = true;
            const namedBindings = parseBraceSpecifierList(tokens.slice(t + 2, closeIdx), {
              pickExported: false,
            });
            imports.push({
              kind: "export_named_from",
              rawSpec: decoded.cookedSpec,
              cookedSpec: decoded.cookedSpec,
              cleanSpec: decoded.cleanSpec,
              hasQueryOrHash: decoded.hasQueryOrHash,
              hasEscape: decoded.hasEscape,
              isTemplate: false,
              hasAttributes: hasAttrs,
              namedBindings,
            });
          }
          t = specTok ? closeIdx + 2 : closeIdx + 1;
        } else {
          t = closeIdx;
        }
        continue;
      }

      if (!(next.type === "ident" && LOCAL_EXPORT_START_WORDS.has(next.value))) {
        unresolvable = true;
      }
    }
  }

  if (syntaxValid && v8Res.staticSpecs.length > 0) {
    const knownSpecs = new Set(imports.map((imp) => imp.cookedSpec));
    for (const v8Spec of v8Res.staticSpecs) {
      if (knownSpecs.has(v8Spec)) continue;
      const cleanSpec = stripSpecifierQueryHash(v8Spec);
      unresolvable = true;
      imports.push({
        kind: "v8_static", rawSpec: v8Spec, cookedSpec: v8Spec, cleanSpec,
        hasQueryOrHash: cleanSpec !== v8Spec, hasEscape: false, isTemplate: false, hasAttributes: false, namedBindings: null,
      });
    }
  }
  return { imports, unresolvable, syntaxValid, hasLexAnomaly };
}

function walkSourceTs(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "__tests__" || ent.name.startsWith(".")) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkSourceTs(full, out);
    else if (ent.isFile() && ent.name.endsWith(".ts") && !ent.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function isSafeSubpathSegments(rel) {
  return Boolean(rel) && !rel.includes("\\") && !rel.includes("*") && !rel.split("/").some((seg) => !seg || seg === "." || seg === "..");
}

function loadSharedSubpathMap(sharedPkgPath = path.join(ROOT, "packages/shared/package.json")) {
  const pkg = JSON.parse(fs.readFileSync(sharedPkgPath, "utf8"));
  const map = new Map();
  for (const [key, rawTarget] of Object.entries(pkg.exports ?? {})) {
    if (typeof rawTarget !== "string" || !rawTarget.startsWith("./src/") || !rawTarget.endsWith(".ts") || rawTarget.endsWith(".d.ts")) continue;
    const relTs = rawTarget.slice("./src/".length);
    if (!isSafeSubpathSegments(relTs)) continue;
    const subKey = key === "." ? "" : key.startsWith("./") ? key.slice(2) : null;
    if (subKey === null || (subKey !== "" && !isSafeSubpathSegments(subKey))) continue;
    map.set(subKey === "" ? "@wxtz/shared" : `@wxtz/shared/${subKey}`, `${relTs.slice(0, -3)}.mjs`);
  }
  return map;
}

const DEFAULT_SHARED_SUBPATH_MAP = loadSharedSubpathMap();

export function rewriteImports(jsCode, depthFromOutRoot, sharedSubpathMap = DEFAULT_SHARED_SUBPATH_MAP) {
  const sharedBase = depthFromOutRoot === 0 ? "./shared/" : `${"../".repeat(depthFromOutRoot)}shared/`;
  const cleaned = jsCode.replace(/^[ \t]+$/gm, "");
  const { specifiers } = scanJsTsModuleSpecifiers(cleaned, {
    includeRequire: false,
    includeTypeOnly: false,
    isDivisionAt: v8IsDivisionAt,
  });
  const edits = [];
  for (const s of specifiers) {
    let nextClean = null;
    const mappedShared = sharedSubpathMap.get(s.cleanSpec);
    if (mappedShared) {
      nextClean = `${sharedBase}${mappedShared}`;
    } else if ((s.cleanSpec.startsWith("./") || s.cleanSpec.startsWith("../")) && s.cleanSpec.endsWith(".ts")) {
      nextClean = `${s.cleanSpec.slice(0, -3)}.mjs`;
    }
    if (!nextClean) continue;
    const q = s.rawLiteral[0] === "'" ? "'" : s.rawLiteral[0] === "`" ? "`" : '"';
    const suffix = s.cookedSpec.slice(s.cleanSpec.length);
    edits.push({ start: s.tokenStart, end: s.tokenEnd, text: `${q}${nextClean}${suffix}${q}` });
  }
  if (edits.length === 0) return cleaned;
  edits.sort((a, b) => b.start - a.start);
  let out = cleaned;
  for (const e of edits) {
    out = out.slice(0, e.start) + e.text + out.slice(e.end);
  }
  return out;
}

function compileTree(srcDir, outDir, outSubdir, sharedSubpathMap) {
  for (const absTs of walkSourceTs(srcDir)) {
    const dest = path.join(outDir, outSubdir, path.relative(srcDir, absTs).replace(/\.ts$/, ".mjs"));
    const relFromOutRoot = path.relative(outDir, path.dirname(dest));
    const depth = relFromOutRoot === "" ? 0 : relFromOutRoot.split(path.sep).length;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const rewritten = rewriteImports(stripTypeScriptTypes(fs.readFileSync(absTs, "utf8"), { mode: "strip" }), depth, sharedSubpathMap);
    fs.writeFileSync(dest, compactCloudJs(rewritten, { isDivisionAt: v8IsDivisionAt, canParse: canParseEsm }), "utf8");
  }
}

function walkMjsFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkMjsFiles(full, out);
    else if (ent.isFile() && ent.name.endsWith(".mjs")) out.push(full);
  }
  return out;
}

function collectReachableMjs(outDir, entryFile, scanCache = new Map()) {
  const reachable = new Set();
  const queue = [path.resolve(entryFile)];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (reachable.has(cur) || !fs.existsSync(cur)) continue;
    reachable.add(cur);
    let scan = scanCache.get(cur);
    if (!scan) {
      scan = scanModuleImports(fs.readFileSync(cur, "utf8"));
      scanCache.set(cur, scan);
    }
    for (const imp of scan.imports) {
      if (!imp.cleanSpec.startsWith(".")) continue;
      const target = path.resolve(path.dirname(cur), imp.cleanSpec);
      if (fs.existsSync(target) && fs.statSync(target).isFile() && !reachable.has(target)) {
        queue.push(target);
      }
    }
  }
  return reachable;
}

function skipExpressionUntilTopLevelDelim(tokens, startIdx, endIdx, stopSet) {
  let p = 0;
  let b = 0;
  let k = 0;
  let i = startIdx;
  while (i < endIdx) {
    const tok = tokens[i];
    if (tok.type === "punct") {
      if (tok.value === "(") p += 1;
      else if (tok.value === ")") p -= 1;
      else if (tok.value === "{") b += 1;
      else if (tok.value === "}") b -= 1;
      else if (tok.value === "[") k += 1;
      else if (tok.value === "]") k -= 1;
      else if (p === 0 && b === 0 && k === 0 && stopSet.has(tok.value)) return i;
      if (p < 0 || b < 0 || k < 0) return -1;
    }
    i += 1;
  }
  return p === 0 && b === 0 && k === 0 ? endIdx : -1;
}

function collectBindingPatternNames(tokens, startIdx, names) {
  const tok = tokens[startIdx];
  if (!tok) return { ok: false, nextIdx: startIdx };
  if (tok.type === "ident" && !tok.hasUnicodeEscape) {
    names.add(tok.value);
    return { ok: true, nextIdx: startIdx + 1 };
  }
  if (tok.type === "punct" && tok.value === "[") {
    const closeIdx = findMatchingDelim(tokens, startIdx, "[", "]");
    if (closeIdx < 0) return { ok: false, nextIdx: startIdx };
    let i = startIdx + 1;
    while (i < closeIdx) {
      const cur = tokens[i];
      if (cur.type === "punct" && cur.value === ",") {
        i += 1;
        continue;
      }
      if (cur.type === "punct" && cur.value === "...") {
        const restRes = collectBindingPatternNames(tokens, i + 1, names);
        if (!restRes.ok || restRes.nextIdx !== closeIdx) return { ok: false, nextIdx: startIdx };
        return { ok: true, nextIdx: closeIdx + 1 };
      }
      const elemRes = collectBindingPatternNames(tokens, i, names);
      if (!elemRes.ok) return { ok: false, nextIdx: startIdx };
      i = elemRes.nextIdx;
      if (i < closeIdx && tokens[i].type === "punct" && tokens[i].value === "=") {
        const nextComma = skipExpressionUntilTopLevelDelim(tokens, i + 1, closeIdx, new Set([","]));
        if (nextComma < 0) return { ok: false, nextIdx: startIdx };
        i = nextComma;
      }
      if (i < closeIdx) {
        if (tokens[i].type !== "punct" || tokens[i].value !== ",") return { ok: false, nextIdx: startIdx };
        i += 1;
      }
    }
    return { ok: true, nextIdx: closeIdx + 1 };
  }
  if (tok.type === "punct" && tok.value === "{") {
    const closeIdx = findMatchingDelim(tokens, startIdx, "{", "}");
    if (closeIdx < 0) return { ok: false, nextIdx: startIdx };
    let i = startIdx + 1;
    while (i < closeIdx) {
      const cur = tokens[i];
      if (cur.type === "punct" && cur.value === "...") {
        const restRes = collectBindingPatternNames(tokens, i + 1, names);
        if (!restRes.ok || restRes.nextIdx !== closeIdx) return { ok: false, nextIdx: startIdx };
        return { ok: true, nextIdx: closeIdx + 1 };
      }
      if (cur.type === "punct" && cur.value === "[") {
        const keyClose = findMatchingDelim(tokens, i, "[", "]");
        if (keyClose < 0 || keyClose >= closeIdx) return { ok: false, nextIdx: startIdx };
        if (tokens[keyClose + 1]?.type !== "punct" || tokens[keyClose + 1].value !== ":") {
          return { ok: false, nextIdx: startIdx };
        }
        const valRes = collectBindingPatternNames(tokens, keyClose + 2, names);
        if (!valRes.ok) return { ok: false, nextIdx: startIdx };
        i = valRes.nextIdx;
      } else if (
        (cur.type === "ident" || cur.type === "string" || cur.type === "number") &&
        tokens[i + 1]?.type === "punct" &&
        tokens[i + 1].value === ":"
      ) {
        const valRes = collectBindingPatternNames(tokens, i + 2, names);
        if (!valRes.ok) return { ok: false, nextIdx: startIdx };
        i = valRes.nextIdx;
      } else if (cur.type === "ident" && !cur.hasUnicodeEscape) {
        names.add(cur.value);
        i += 1;
      } else {
        return { ok: false, nextIdx: startIdx };
      }
      if (i < closeIdx && tokens[i].type === "punct" && tokens[i].value === "=") {
        const nextComma = skipExpressionUntilTopLevelDelim(tokens, i + 1, closeIdx, new Set([","]));
        if (nextComma < 0) return { ok: false, nextIdx: startIdx };
        i = nextComma;
      }
      if (i < closeIdx) {
        if (tokens[i].type !== "punct" || tokens[i].value !== ",") return { ok: false, nextIdx: startIdx };
        i += 1;
      }
    }
    return { ok: true, nextIdx: closeIdx + 1 };
  }
  return { ok: false, nextIdx: startIdx };
}

function collectVarDeclarationExports(src, syntaxValid, tokens, kwIdx, names) {
  let bindRes = collectBindingPatternNames(tokens, kwIdx + 1, names);
  if (!bindRes.ok) return { ok: false, resumeIdx: kwIdx + 1 };
  let resumeIdx = bindRes.nextIdx - 1;
  let i = bindRes.nextIdx;
  let p = 0;
  let b = 0;
  let k = 0;
  while (i < tokens.length) {
    const cur = tokens[i];
    if (cur.type === "punct") {
      if (cur.value === "(") p += 1;
      else if (cur.value === ")") p -= 1;
      else if (cur.value === "{") b += 1;
      else if (cur.value === "}") b -= 1;
      else if (cur.value === "[") k += 1;
      else if (cur.value === "]") k -= 1;
      else if (p === 0 && b === 0 && k === 0 && cur.value === ";") {
        return { ok: true, resumeIdx };
      } else if (p === 0 && b === 0 && k === 0 && cur.value === ",") {
        if (!syntaxValid) return { ok: false, resumeIdx };
        const kwTok = tokens[kwIdx];
        const sameDecl = isSameExportedVarDeclaration(kwTok.value, src.slice(kwTok.end, cur.start));
        if (!sameDecl) return { ok: true, resumeIdx };
        bindRes = collectBindingPatternNames(tokens, i + 1, names);
        if (!bindRes.ok) return { ok: false, resumeIdx };
        resumeIdx = bindRes.nextIdx - 1;
        i = bindRes.nextIdx;
        p = 0;
        b = 0;
        k = 0;
        continue;
      }
      if (p < 0 || b < 0 || k < 0) return { ok: false, resumeIdx };
      i += 1;
      continue;
    }
    if (
      p === 0 &&
      b === 0 &&
      k === 0 &&
      cur.type === "ident" &&
      !cur.isPropertyAccess &&
      (cur.value === "export" ||
        (cur.value === "import" &&
          !(tokens[i + 1]?.type === "punct" && (tokens[i + 1].value === "." || tokens[i + 1].value === "("))))
    ) {
      return { ok: true, resumeIdx };
    }
    i += 1;
  }
  return { ok: true, resumeIdx };
}

function parseDirectModuleExports(absFile, directCache) {
  if (directCache.has(absFile)) return directCache.get(absFile);
  if (!fs.existsSync(absFile)) {
    directCache.set(absFile, null);
    return null;
  }
  const src = fs.readFileSync(absFile, "utf8");
  const syntaxValid = canParseEsm(src);
  if (!syntaxValid) {
    directCache.set(absFile, null);
    return null;
  }
  const { tokens, hasLexAnomaly } = tokenizeJsTs(src, { isDivisionAt: v8IsDivisionAt });
  if (hasLexAnomaly) {
    directCache.set(absFile, null);
    return null;
  }

  const directNames = new Set();
  const starTargets = [];
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let t = 0; t < tokens.length; t += 1) {
    const tok = tokens[t];
    if (tok.type === "punct") {
      if (tok.value === "(") parenDepth += 1;
      else if (tok.value === ")") parenDepth = Math.max(0, parenDepth - 1);
      else if (tok.value === "{") braceDepth += 1;
      else if (tok.value === "}") braceDepth = Math.max(0, braceDepth - 1);
      else if (tok.value === "[") bracketDepth += 1;
      else if (tok.value === "]") bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }
    if (
      tok.type !== "ident" ||
      tok.isPropertyAccess ||
      tok.value !== "export" ||
      parenDepth !== 0 ||
      braceDepth !== 0 ||
      bracketDepth !== 0
    ) {
      continue;
    }

    const next = tokens[t + 1];
    if (!next) {
      directCache.set(absFile, null);
      return null;
    }
    if (next.type === "ident" && next.value === "default") {
      directNames.add("default");
      continue;
    }
    if (next.type === "ident" && (next.value === "const" || next.value === "let" || next.value === "var")) {
      const varRes = collectVarDeclarationExports(src, syntaxValid, tokens, t + 1, directNames);
      if (!varRes.ok) {
        directCache.set(absFile, null);
        return null;
      }
      t = varRes.resumeIdx;
      continue;
    }
    if (next.type === "ident" && next.value === "class") {
      const nameTok = tokens[t + 2];
      if (nameTok?.type !== "ident" || nameTok.hasUnicodeEscape) {
        directCache.set(absFile, null);
        return null;
      }
      directNames.add(nameTok.value);
      continue;
    }
    if (next.type === "ident" && (next.value === "function" || (next.value === "async" && tokens[t + 2]?.value === "function"))) {
      let fnIdx = next.value === "async" ? t + 3 : t + 2;
      if (tokens[fnIdx]?.type === "punct" && tokens[fnIdx].value === "*") fnIdx += 1;
      const nameTok = tokens[fnIdx];
      if (nameTok?.type !== "ident" || nameTok.hasUnicodeEscape) {
        directCache.set(absFile, null);
        return null;
      }
      directNames.add(nameTok.value);
      continue;
    }
    if (next.type === "punct" && next.value === "{") {
      const closeIdx = findMatchingDelim(tokens, t + 1, "{", "}");
      if (closeIdx < 0) {
        directCache.set(absFile, null);
        return null;
      }
      const exported = parseBraceSpecifierList(tokens.slice(t + 2, closeIdx), { pickExported: true });
      if (!exported) {
        directCache.set(absFile, null);
        return null;
      }
      for (const sym of exported) directNames.add(sym);
      t = closeIdx;
      continue;
    }
    if (next.type === "punct" && next.value === "*") {
      if (
        tokens[t + 2]?.type === "ident" &&
        tokens[t + 2].value === "as" &&
        tokens[t + 3]?.type === "ident" &&
        !tokens[t + 3].hasUnicodeEscape &&
        tokens[t + 4]?.type === "ident" &&
        tokens[t + 4].value === "from" &&
        tokens[t + 5]?.type === "string"
      ) {
        const decodedNs = decodeModuleSpecifierToken(tokens[t + 5]);
        if (!decodedNs || decodedNs.hasEscape) {
          directCache.set(absFile, null);
          return null;
        }
        directNames.add(tokens[t + 3].value);
        t += 5;
        continue;
      }
      if (
        tokens[t + 2]?.type === "ident" &&
        tokens[t + 2].value === "from" &&
        tokens[t + 3]?.type === "string"
      ) {
        const decoded = decodeModuleSpecifierToken(tokens[t + 3]);
        if (!decoded || decoded.hasEscape || decoded.hasQueryOrHash || !decoded.cleanSpec.startsWith(".")) {
          directCache.set(absFile, null);
          return null;
        }
        starTargets.push(path.resolve(path.dirname(absFile), decoded.cleanSpec));
        t += 3;
        continue;
      }
      directCache.set(absFile, null);
      return null;
    }

    directCache.set(absFile, null);
    return null;
  }

  const parsed = { directNames, starTargets };
  directCache.set(absFile, parsed);
  return parsed;
}

function collectExportedSymbols(filePath, directCache = new Map()) {
  const names = new Set();
  const seen = new Set();
  const queue = [path.resolve(filePath)];
  while (queue.length > 0) {
    const cur = queue.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    const direct = parseDirectModuleExports(cur, directCache);
    if (direct === null) return null;
    for (const sym of direct.directNames) names.add(sym);
    for (const target of direct.starTargets) {
      if (!seen.has(target)) queue.push(target);
    }
  }
  return names;
}

export function collectBarrelNamedImports(outDir, reachableFiles, scanCache = new Map()) {
  const sharedIndexAbs = path.resolve(outDir, "shared/index.mjs");
  const cloudContractsAbs = path.resolve(outDir, "shared/contracts/cloudContracts.mjs");
  const barrelTargets = new Set([sharedIndexAbs, cloudContractsAbs]);
  const imported = new Set();

  for (const file of reachableFiles) {
    const absFile = path.resolve(file);
    let scan = scanCache.get(absFile);
    if (!scan) {
      scan = scanModuleImports(fs.readFileSync(absFile, "utf8"));
      scanCache.set(absFile, scan);
    }
    if (scan.unresolvable) return null;

    for (const imp of scan.imports) {
      if (!imp.cleanSpec.startsWith(".")) continue;
      const targetAbs = path.resolve(path.dirname(absFile), imp.cleanSpec);
      if (!barrelTargets.has(targetAbs)) continue;
      if (imp.hasQueryOrHash || imp.hasEscape || imp.hasAttributes || imp.isTemplate) return null;

      if (imp.kind === "export_star" && absFile === sharedIndexAbs && targetAbs === cloudContractsAbs) {
        continue;
      }
      if ((imp.kind === "import_from" || imp.kind === "export_named_from") && imp.namedBindings !== null) {
        for (const name of imp.namedBindings) imported.add(name);
        continue;
      }
      return null;
    }
  }
  return imported;
}

function pruneBarrelStarExports(barrelPath, neededSymbols, exportCache) {
  if (!fs.existsSync(barrelPath)) return;
  const src = fs.readFileSync(barrelPath, "utf8");
  const lines = src.split("\n");
  const kept = [];
  for (const line of lines) {
    const m = line.match(/^\s*export\s*\*\s*from\s*["'](\.\.?\/[^"']+)["']\s*;?\s*$/);
    if (!m) {
      kept.push(line);
      continue;
    }
    const target = path.resolve(path.dirname(barrelPath), m[1]);
    const syms = collectExportedSymbols(target, exportCache);
    if (syms === null) {
      kept.push(line);
      continue;
    }
    let used = false;
    for (const s of syms) {
      if (neededSymbols.has(s)) {
        used = true;
        break;
      }
    }
    if (used) kept.push(line);
  }
  const next = kept.join("\n");
  if (next !== src) fs.writeFileSync(barrelPath, next, "utf8");
}

function removeEmptyDirs(dir, rootDir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const sub = path.join(dir, ent.name);
    removeEmptyDirs(sub, rootDir);
    if (sub !== rootDir && fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
  }
}

export function pruneUnreachableCloudModules(outDir, entryFile) {
  const scanCache = new Map();
  const initialReachable = collectReachableMjs(outDir, entryFile, scanCache);
  for (const file of initialReachable) {
    if (scanCache.get(file)?.unresolvable) return [];
  }
  const sharedNamed = collectBarrelNamedImports(outDir, initialReachable, scanCache);
  if (sharedNamed !== null) {
    const exportCache = new Map();
    const sharedIdxPath = path.join(outDir, "shared/index.mjs");
    const contractsIdxPath = path.join(outDir, "shared/contracts/cloudContracts.mjs");
    pruneBarrelStarExports(sharedIdxPath, sharedNamed, exportCache);
    pruneBarrelStarExports(contractsIdxPath, sharedNamed, exportCache);
    scanCache.delete(path.resolve(sharedIdxPath));
    scanCache.delete(path.resolve(contractsIdxPath));
  }
  const finalReachable = collectReachableMjs(outDir, entryFile, scanCache);
  const prunedFiles = [];
  for (const file of walkMjsFiles(outDir)) {
    if (!finalReachable.has(path.resolve(file))) {
      fs.rmSync(file, { force: true });
      prunedFiles.push(path.relative(outDir, file).replace(/\\/g, "/"));
    }
  }
  removeEmptyDirs(outDir, outDir);
  return prunedFiles.sort();
}

function computeDirBreakdown(outDir) {
  const byDir = new Map();
  let totalBytes = 0;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        const bytes = fs.statSync(full).size;
        totalBytes += bytes;
        const relDir = path.relative(outDir, path.dirname(full)).replace(/\\/g, "/") || ".";
        byDir.set(relDir, (byDir.get(relDir) ?? 0) + bytes);
      }
    }
  };
  walk(outDir);
  const dirBreakdown = [...byDir.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([dir, bytes]) => ({ dir, bytes, kb: Number((bytes / 1024).toFixed(2)) }));
  return { totalBytes, dirBreakdown };
}

const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])));

function readExternalRuntimeDeps(pkgPaths) {
  const deps = { "@cloudbase/node-sdk": "^4.2.1", "wx-server-sdk": "~2.6.3" };
  for (const rel of pkgPaths) {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
    for (const [name, ver] of Object.entries(pkg.dependencies ?? {})) {
      if (name.startsWith("@wxtz/")) continue;
      deps[name] = String(ver);
    }
  }
  return deps;
}

function packageNameFromSpecifier(spec) {
  if (spec.startsWith("@")) {
    const parts = spec.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split("/")[0] ?? spec;
}

export function assertNoUndeclaredBareImports(outDir, declaredDeps) {
  const missing = [];
  const walkMjs = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walkMjs(full);
      else if (ent.isFile() && ent.name.endsWith(".mjs")) {
        const rel = path.relative(outDir, full);
        const scan = scanModuleImports(fs.readFileSync(full, "utf8"));
        if (!scan.syntaxValid) {
          throw new Error(`Cloud bundle contains unparseable ESM module: ${rel}`);
        }
        const seen = new Set();
        for (const imp of scan.imports) {
          const spec = imp.cleanSpec;
          if (!spec || spec.startsWith(".") || spec.startsWith("/") || NODE_BUILTINS.has(spec)) continue;
          const pkgName = packageNameFromSpecifier(spec);
          if (!Object.prototype.hasOwnProperty.call(declaredDeps, pkgName) && !seen.has(spec)) {
            seen.add(spec);
            missing.push(`${rel} -> ${spec}${imp.hasEscape ? " (escaped specifier)" : ""}`);
          }
        }
      }
    }
  };
  walkMjs(outDir);
  if (missing.length > 0) {
    throw new Error(`Cloud bundle imports undeclared bare package(s) missing from dist/cloud/wxtz-api/package.json:\n${missing.join("\n")}`);
  }
}

export function buildCloudArtifact(opts = {}) {
  const outDir = opts.outDir ? path.resolve(opts.outDir) : OUT_DIR;
  const maxColdStartMs = Number(opts.maxColdStartMs ?? 150);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const sharedSubpathMap = loadSharedSubpathMap();
  compileTree(path.join(ROOT, "packages/shared/src"), outDir, "shared", sharedSubpathMap);
  compileTree(path.join(ROOT, "packages/cloud/src"), outDir, "cloud", sharedSubpathMap);

  const entryFile = path.join(outDir, "entry.mjs");
  fs.writeFileSync(entryFile, `export { doctor, main } from "./cloud/cloudEntry.mjs";\n`, "utf8");
  fs.writeFileSync(path.join(outDir, "index.js"), `"use strict";
let entryPromise = null;
function loadEntry() {
  if (!entryPromise) entryPromise = import("./entry.mjs").catch((err) => { entryPromise = null; throw err; });
  return entryPromise;
}
exports.doctor = async function doctor() { return (await loadEntry()).doctor(); };
exports.main = async function main(event, context) { return (await loadEntry()).main(event, context); };
`, "utf8");

  const prunedFiles = pruneUnreachableCloudModules(outDir, entryFile);

  const declaredDeps = readExternalRuntimeDeps(["packages/shared/package.json", "packages/cloud/package.json"]);
  assertNoUndeclaredBareImports(outDir, declaredDeps);

  fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify({
    name: "wxtz-api", version: "0.1.0", private: true, main: "index.js", engines: { node: ">=18.0.0" },
    dependencies: declaredDeps,
  }, null, 2) + "\n", "utf8");

  const { totalBytes, dirBreakdown } = computeDirBreakdown(outDir);
  const maxBytes = Math.floor(1.5 * 1024 * 1024);
  if (totalBytes > maxBytes) throw new Error(`Cloud bundle size ${totalBytes} bytes exceeds 1.5 MB limit (${maxBytes} bytes)`);
  const headroomBytes = maxBytes - totalBytes;

  const probeEnv = { ...process.env, NODE_ENV: process.env.NODE_ENV === "production" ? "test" : (process.env.NODE_ENV ?? "test") };
  const coldProbe = execFileSync(process.execPath, [
    "-e",
    `const t0=performance.now();const fn=require(${JSON.stringify(path.join(outDir, "index.js"))});fn.main({action:"__doctor"}).then((r)=>{const coldMs=Number((performance.now()-t0).toFixed(2));if(!r.ok||!r.data.ok)process.exit(1);console.log(JSON.stringify({ok:true,coldMs,data:r.data}));}).catch((e)=>{console.error(e);process.exit(1);});`,
  ], { encoding: "utf8", env: probeEnv });
  const probeResult = JSON.parse(coldProbe.trim());
  if (probeResult.coldMs > maxColdStartMs) throw new Error(`Cloud bundle cold start ${probeResult.coldMs}ms exceeds ${maxColdStartMs}ms budget`);

  return {
    ok: true, outDir, totalBytes, totalKb: Number((totalBytes / 1024).toFixed(2)),
    maxBytes, headroomBytes, headroomKb: Number((headroomBytes / 1024).toFixed(2)),
    coldStartMs: probeResult.coldMs, collections: probeResult.data.collections,
    prunedFiles, dirBreakdown,
  };
}

if (Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  console.log(JSON.stringify(buildCloudArtifact(), null, 2));
}

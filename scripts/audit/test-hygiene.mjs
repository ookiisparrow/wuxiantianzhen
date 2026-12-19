#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractBalancedAligned, lexJsTs, splitTopLevelCommasAligned } from "./js-lexer.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const TEST_DIRS = Object.freeze([
  "packages/shared/src/__tests__",
  "packages/cloud/src/__tests__",
  "packages/admin/src/__tests__",
  "packages/workstation/src/__tests__",
  "packages/mp-weaver/src/__tests__",
  "packages/mp-buyer/src/__tests__",
  "packages/mp-weaver/__tests__",
  "packages/mp-buyer/__tests__",
  "scripts/lint/__tests__",
  "scripts/hooks/__tests__",
  "scripts/audit/__tests__",
]);

export const REPRO_DIRS = Object.freeze(TEST_DIRS.map((d) => d.replace(/\/__tests__$/, "/__repro__")));
export const CANONICAL_TEST_DIR_SET = new Set(TEST_DIRS);
export const CANONICAL_REPRO_DIR_SET = new Set(REPRO_DIRS);
export const EXACT_SYNCED_GENERATED_FILES = Object.freeze([
  "packages/admin/src/sharedDoudianRules.js",
  "packages/admin/src/sharedDoudianRules.d.ts",
  "packages/admin/src/sharedDoudianCsvParse.js",
  "packages/admin/src/sharedDoudianCsvParse.d.ts",
  "packages/workstation/src/ego/sharedRulesSnippet.ts",
  "packages/mp-weaver/utils/sharedPrimitives.ts",
  "packages/mp-buyer/utils/sharedPrimitives.ts",
]);
export const EXACT_SYNCED_GENERATED_FILE_SET = new Set(EXACT_SYNCED_GENERATED_FILES);
export const SRC_SCOPED_PACKAGES = Object.freeze(["shared", "cloud", "workstation", "admin"]);
export const SRC_SCOPED_PACKAGE_SET = new Set(SRC_SCOPED_PACKAGES);

const EXACT_SELF_TEST_FILE = "packages/cloud/src/__tests__/architecture-guards.test.ts";

const BAD_STATUS_QUO_PATTERNS = Object.freeze([
  { id: "skipped_marker", re: /\/\/\s*SKIPPED\s*:/, label: "SKIPPED comment marker" },
  { id: "characterization_only", re: /只做当前行为刻画|当前行为刻画|不断言[“"'「]?应当/, label: "characterization-only bad-state test" },
  { id: "characterization_title", re: /\b(?:test|it|describe|suite)\s*\(\s*["'`][^"'`]*characterization\s*:/i, label: "characterization test title" },
  { id: "fixture_status_quo_tag", re: /\[FIXTURE\/现状\]|\[BLOCKED_EXTERNAL\]/, label: "bad-status-quo [FIXTURE/现状] or [BLOCKED_EXTERNAL] marker" },
  { id: "unasserted_observation", re: /未断言拒绝|产品选择[，,]\s*未断言/, label: "observation test explicitly omitting refusal assertion" },
  { id: "observation_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*观察[：:]/, label: "observation-only test title" },
  { id: "partial_fix_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*局部修复验证/, label: "partial-fix-only green test title" },
  { id: "current_broken_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*(?:目前无法|当前\s*checked\s*=\s*0|不被\s*\w+\s*重试|无轨迹订阅\/主动查单)/, label: "broken-status-quo test title in __tests__/" },
  { id: "assert_current_bug", re: /assert\.[A-Za-z]+\([^;\n]*["'`][^"'`]*当前实现(?:把|直接|仍)/, label: "assertion cementing broken current implementation" },
]);

function lineNumberAt(src, index) {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i += 1) {
    if (src[i] === "\n") line += 1;
  }
  return line;
}

export function walkTestFiles(rootDir = ROOT) {
  const out = [];
  const walk = (absDir) => {
    if (!fs.existsSync(absDir)) return;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
      const full = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && /\.test\.(?:[cm]?[tj]s|[tj]sx)$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  for (const relDir of TEST_DIRS) walk(path.join(rootDir, relDir));
  return out.sort();
}

function extractNodeTestAliases(codeNoComments) {
  const leafTestFns = new Set(["test", "it"]);
  const suiteFns = new Set(["describe", "suite"]);
  const forbiddenDirectFns = new Set();
  const namespaceIds = new Set();

  for (const m of codeNoComments.matchAll(/\bimport\s+([\s\S]*?)\bfrom\s*["']node:test["']/g)) {
    const clause = (m[1] ?? "").trim();
    // Namespace import: `import * as nt from "node:test"`
    const nsM = clause.match(/^\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (nsM && nsM[1]) {
      namespaceIds.add(nsM[1]);
      continue;
    }
    // Default import: `import myTest from "node:test"`
    const defM = clause.match(/^([A-Za-z_$][\w$]*)/);
    if (defM && defM[1] && defM[1] !== "type") leafTestFns.add(defM[1]);
    // Named imports: `{ test as myTest, skip, only, todo, describe as d, suite as s }`
    const braceM = clause.match(/\{([\s\S]*?)\}/);
    if (braceM && braceM[1]) {
      for (const rawItem of braceM[1].split(",")) {
        const item = rawItem.trim();
        if (!item || item.startsWith("type ")) continue;
        const asM = item.match(/^([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
        if (!asM) continue;
        const imported = asM[1];
        const local = asM[2] ?? imported;
        if (imported === "test" || imported === "it") {
          leafTestFns.add(local);
        } else if (imported === "describe" || imported === "suite") {
          suiteFns.add(local);
        } else if (imported === "skip" || imported === "todo" || imported === "only") {
          forbiddenDirectFns.add(local);
        }
      }
    }
  }
  const testFns = new Set([...leafTestFns, ...suiteFns]);
  return { testFns, suiteFns, forbiddenDirectFns, namespaceIds };
}

function hasTruthyOptionKey(objCodeOnly, key) {
  // Matches shorthand `{ skip }` or `{ skip: <not-false-literal> }`
  const re = new RegExp(`(?:^|[,{\\s])${key}(?:\\s*:\\s*([^,}]+))?(?=\\s*(?:[,}]|$))`);
  const m = objCodeOnly.match(re);
  if (!m) return false;
  if (m[1] === undefined) return true; // shorthand `{ skip }`
  const val = m[1].trim();
  return val !== "false" && val !== "undefined" && val !== "null" && val !== "0";
}

function findTruthyOptionVars(codeOnly) {
  const badVars = new Set();
  for (const m of codeOnly.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*\{([^}]*)\}/g)) {
    const varName = m[1];
    const body = m[2] ?? "";
    if (hasTruthyOptionKey(body, "skip") || hasTruthyOptionKey(body, "todo") || hasTruthyOptionKey(body, "only")) {
      badVars.add(varName);
    }
  }
  return badVars;
}

function extractCallbackInfo(argCodeOnly, argRaw) {
  const trimmed = argCodeOnly.trim();
  if (!trimmed) return null;
  const offset = argCodeOnly.indexOf(trimmed);
  let idx = 0;
  const asyncM = trimmed.match(/^async\s+/);
  if (asyncM) idx = asyncM[0].length;
  const fnM = trimmed.slice(idx).match(/^function\s*(?:[A-Za-z_$][\w$]*)?\s*/);
  if (fnM) idx += fnM[0].length;

  // Bare unparenthesized arrow param: `tc => { ... }` or `async tc => tc.skip()`
  const bareArrowM = !fnM ? trimmed.slice(idx).match(/^([A-Za-z_$][\w$]*)\s*=>\s*/) : null;
  if (bareArrowM) {
    const bodyStart = offset + idx + bareArrowM[0].length;
    if (argCodeOnly[bodyStart] === "{") {
      const bBal = extractBalancedAligned(argCodeOnly, argRaw, bodyStart, "{", "}");
      if (bBal) {
        return {
          paramsCodeOnly: bareArrowM[1],
          bodyCodeOnly: bBal.bodyCodeOnly,
          bodyRaw: bBal.bodyRaw,
          bodyStartOffset: bodyStart + 1,
          isBlock: true,
        };
      }
    }
    return {
      paramsCodeOnly: bareArrowM[1],
      bodyCodeOnly: argCodeOnly.slice(bodyStart),
      bodyRaw: argRaw.slice(bodyStart),
      bodyStartOffset: bodyStart,
      isBlock: false,
    };
  }

  if (trimmed[idx] !== "(") return null;
  const absOpenParen = offset + idx;
  const pBal = extractBalancedAligned(argCodeOnly, argRaw, absOpenParen, "(", ")");
  if (!pBal) return null;

  const afterParams = argCodeOnly.slice(pBal.endIdx + 1);
  const arrowOrFn = afterParams.match(/^\s*(?::[^=>{]+)?(?:=>\s*)?/);
  const bodyStart = pBal.endIdx + 1 + (arrowOrFn ? arrowOrFn[0].length : 0);
  if (argCodeOnly[bodyStart] === "{") {
    const bBal = extractBalancedAligned(argCodeOnly, argRaw, bodyStart, "{", "}");
    if (bBal) {
      return {
        paramsCodeOnly: pBal.bodyCodeOnly.trim(),
        bodyCodeOnly: bBal.bodyCodeOnly,
        bodyRaw: bBal.bodyRaw,
        bodyStartOffset: bodyStart + 1,
        isBlock: true,
      };
    }
  }
  return {
    paramsCodeOnly: pBal.bodyCodeOnly.trim(),
    bodyCodeOnly: argCodeOnly.slice(bodyStart),
    bodyRaw: argRaw.slice(bodyStart),
    bodyStartOffset: bodyStart,
    isBlock: false,
  };
}

const CONTROL_PAREN_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "with", "return", "throw", "new", "typeof", "void", "delete", "await", "yield", "case", "else", "do"]);

function isIdentChar(ch) {
  return Boolean(ch && /[A-Za-z0-9_$]/.test(ch));
}

function skipReturnTypeToBrace(code, startIdx) {
  let i = startIdx;
  while (i < code.length && /\s/.test(code[i])) i += 1;
  if (code[i] === "{") return i;
  if (code[i] !== ":") return -1;
  i += 1;
  let dp = 0;
  let db = 0;
  let dk = 0;
  let da = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "(") dp += 1;
    else if (ch === ")") dp = Math.max(0, dp - 1);
    else if (ch === "[") dk += 1;
    else if (ch === "]") dk = Math.max(0, dk - 1);
    else if (ch === "<") da += 1;
    else if (ch === ">" && code[i - 1] !== "=") da = Math.max(0, da - 1);
    else if (ch === "{") {
      if (dp === 0 && dk === 0 && da === 0) return i;
      db += 1;
    } else if (ch === "}") {
      if (db === 0) return -1;
      db -= 1;
    } else if (ch === "=" && code[i + 1] === ">" && dp === 0 && db === 0 && dk === 0 && da === 0) {
      i += 1;
      continue;
    } else if ((ch === ";" || ch === "," || ch === "=") && dp === 0 && db === 0 && dk === 0 && da === 0) {
      return -1;
    }
    i += 1;
  }
  return -1;
}

function skipGenericParamsIfMethod(code, openAngleIdx, prevWord) {
  if (!prevWord || CONTROL_PAREN_KEYWORDS.has(prevWord) || code[openAngleIdx] !== "<") return -1;
  let depth = 0;
  for (let i = openAngleIdx; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === "<") depth += 1;
    else if (ch === ">" && code[i - 1] !== "=") {
      depth -= 1;
      if (depth === 0) {
        let j = i + 1;
        while (j < code.length && /\s/.test(code[j])) j += 1;
        return code[j] === "(" ? i : -1;
      }
    } else if (ch === ";" || ch === "{" || ch === "}") {
      return -1;
    }
  }
  return -1;
}

function findOwnScopeEarlyReturnOffset(bodyCodeOnly) {
  const braceStack = [];
  let funcBraceDepth = 0;
  const parenStack = [];
  let nextBraceIsFunc = false;
  let prevWord = "";
  let prevNonWs = "";
  let pendingFnParenDepth = -1;

  for (let i = 0; i < bodyCodeOnly.length; i += 1) {
    const ch = bodyCodeOnly[i];
    if (/\s/.test(ch)) continue;

    if (ch === "=" && bodyCodeOnly[i + 1] === ">") {
      let j = i + 2;
      while (j < bodyCodeOnly.length && /\s/.test(bodyCodeOnly[j])) j += 1;
      if (bodyCodeOnly[j] === "{") nextBraceIsFunc = true;
      prevWord = "";
      prevNonWs = ">";
      i += 1;
      continue;
    }

    if (ch === "<") {
      const closeAngle = skipGenericParamsIfMethod(bodyCodeOnly, i, prevWord);
      if (closeAngle >= 0) {
        i = closeAngle;
        prevNonWs = ">";
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < bodyCodeOnly.length && isIdentChar(bodyCodeOnly[i])) i += 1;
      const word = bodyCodeOnly.slice(start, i);
      i -= 1;
      if (word === "return" && prevNonWs !== "." && funcBraceDepth === 0) {
        return start;
      }
      if (word === "function" && prevNonWs !== ".") {
        pendingFnParenDepth = parenStack.length;
      }
      prevWord = word;
      prevNonWs = word[word.length - 1];
      continue;
    }

    if (ch === "(") {
      const isFnHeader = pendingFnParenDepth === parenStack.length;
      const isMethodCandidate = Boolean(prevWord) && !CONTROL_PAREN_KEYWORDS.has(prevWord);
      parenStack.push({ isFnHeader, isMethodCandidate });
      if (isFnHeader) pendingFnParenDepth = -1;
      prevWord = "";
      prevNonWs = "(";
      continue;
    }

    if (ch === ")") {
      const meta = parenStack.pop();
      if (meta && (meta.isFnHeader || meta.isMethodCandidate)) {
        const braceIdx = skipReturnTypeToBrace(bodyCodeOnly, i + 1);
        if (braceIdx >= 0) nextBraceIsFunc = true;
      }
      prevWord = "";
      prevNonWs = ")";
      continue;
    }

    if (ch === "{") {
      braceStack.push(nextBraceIsFunc);
      if (nextBraceIsFunc) funcBraceDepth += 1;
      nextBraceIsFunc = false;
      prevWord = "";
      prevNonWs = "{";
      continue;
    }

    if (ch === "}") {
      const popped = braceStack.pop();
      if (popped) funcBraceDepth = Math.max(0, funcBraceDepth - 1);
      prevWord = "";
      prevNonWs = "}";
      continue;
    }

    if (ch === ";" || ch === ",") {
      if (pendingFnParenDepth === parenStack.length) pendingFnParenDepth = -1;
      nextBraceIsFunc = false;
    }
    prevWord = "";
    prevNonWs = ch;
  }
  return -1;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractStatementOrBlockEnd(codeOnly, startIdx) {
  let i = startIdx;
  while (i < codeOnly.length && /\s/.test(codeOnly[i])) i += 1;
  if (i >= codeOnly.length) return -1;
  if (codeOnly[i] === "{") {
    const b = extractBalancedAligned(codeOnly, codeOnly, i, "{", "}");
    return b ? b.endIdx + 1 : codeOnly.length;
  }
  let dp = 0;
  let db = 0;
  let dk = 0;
  while (i < codeOnly.length) {
    const ch = codeOnly[i];
    if (ch === "(") dp += 1;
    else if (ch === ")") dp = Math.max(0, dp - 1);
    else if (ch === "{") db += 1;
    else if (ch === "}") {
      if (db === 0) return i;
      db -= 1;
    } else if (ch === "[") dk += 1;
    else if (ch === "]") dk = Math.max(0, dk - 1);
    else if ((ch === ";" || ch === "\n") && dp === 0 && db === 0 && dk === 0) {
      return i + 1;
    }
    i += 1;
  }
  return codeOnly.length;
}

function findLocalFunctionDefs(codeOnly, rawSrc) {
  const defs = new Map();
  const addDef = (name, bodyCodeOnly, bodyRaw) => {
    if (!defs.has(name)) defs.set(name, []);
    defs.get(name).push({ bodyCodeOnly, bodyRaw });
  };

  const fnDeclRe = /\bfunction\s+([A-Za-z_$][\w$]*)\s*(?:<[^>()]*>)?\s*\(/g;
  let m;
  while ((m = fnDeclRe.exec(codeOnly)) !== null) {
    const pBal = extractBalancedAligned(codeOnly, rawSrc, m.index + m[0].length - 1, "(", ")");
    if (!pBal) continue;
    const braceIdx = skipReturnTypeToBrace(codeOnly, pBal.endIdx + 1);
    if (braceIdx < 0) continue;
    const bBal = extractBalancedAligned(codeOnly, rawSrc, braceIdx, "{", "}");
    if (bBal) addDef(m[1], bBal.bodyCodeOnly, bBal.bodyRaw);
  }

  const varFnRe = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*/g;
  while ((m = varFnRe.exec(codeOnly)) !== null) {
    const startIdx = m.index + m[0].length;
    const restCode = codeOnly.slice(startIdx);
    const restRaw = rawSrc.slice(startIdx);
    const cb = extractCallbackInfo(restCode, restRaw);
    if (!cb) continue;
    if (cb.isBlock) {
      addDef(m[1], cb.bodyCodeOnly, cb.bodyRaw);
    } else {
      const stmtEnd = extractStatementOrBlockEnd(restCode, cb.bodyStartOffset);
      const end = stmtEnd > cb.bodyStartOffset ? stmtEnd : restCode.length;
      addDef(m[1], restCode.slice(cb.bodyStartOffset, end), restRaw.slice(cb.bodyStartOffset, end));
    }
  }

  return defs;
}

const HELPER_NAME_CALL_RE = /\b(assert[A-Z]\w*|expect[A-Z]\w*|verify[A-Z]\w*|check[A-Z]\w*|run[A-Z]\w*Test\w*|test[A-Z]\w*)\s*\(/g;

function unwrapBranchBlock(code) {
  const trimmed = code.trim();
  if (!trimmed.startsWith("{")) return trimmed;
  const b = extractBalancedAligned(trimmed, trimmed, 0, "{", "}");
  return b && b.endIdx === trimmed.length - 1 ? b.bodyCodeOnly : trimmed;
}

function stripNonGuaranteedIfStatements(codeOnly, localFnDefs, visited) {
  let out = "";
  let pos = 0;
  const ifRe = /(?<!\.)\bif\s*\(/g;
  while (pos < codeOnly.length) {
    ifRe.lastIndex = pos;
    const m = ifRe.exec(codeOnly);
    if (!m) {
      out += codeOnly.slice(pos);
      break;
    }
    const condBal = extractBalancedAligned(codeOnly, codeOnly, m.index + m[0].length - 1, "(", ")");
    if (!condBal) {
      out += codeOnly.slice(pos, m.index + m[0].length);
      pos = m.index + m[0].length;
      continue;
    }
    const consStart = condBal.endIdx + 1;
    const consEnd = extractStatementOrBlockEnd(codeOnly, consStart);
    if (consEnd < 0) {
      out += codeOnly.slice(pos, consStart);
      pos = consStart;
      continue;
    }
    let afterCons = consEnd;
    while (afterCons < codeOnly.length && /\s/.test(codeOnly[afterCons])) afterCons += 1;
    const elseM = codeOnly.slice(afterCons).match(/^else\b/);
    out += codeOnly.slice(pos, m.index);
    if (!elseM) {
      pos = consEnd;
      continue;
    }
    const elseStart = afterCons + elseM[0].length;
    const elseEnd = extractStatementOrBlockEnd(codeOnly, elseStart);
    if (elseEnd < 0) {
      pos = elseStart;
      continue;
    }
    const thenBody = unwrapBranchBlock(codeOnly.slice(consStart, consEnd));
    const elseBody = unwrapBranchBlock(codeOnly.slice(elseStart, elseEnd));
    const branchHasGuarantee = (branch) =>
      /\bthrow\b/.test(stripNonGuaranteedIfStatements(branch, localFnDefs, new Set(visited))) ||
      bodyHasEffectiveAssertion(branch, localFnDefs, new Set(visited));
    if (branchHasGuarantee(thenBody) && branchHasGuarantee(elseBody)) {
      out += codeOnly.slice(m.index, elseEnd);
    }
    pos = elseEnd;
  }
  return out;
}

function bodyHasEffectiveAssertion(bodyCodeOnly, localFnDefs, visited = new Set()) {
  const guaranteedBody = stripNonGuaranteedIfStatements(bodyCodeOnly, localFnDefs, visited);
  if (/\b(?:assert|expect)\s*[.(]/.test(guaranteedBody)) return true;
  HELPER_NAME_CALL_RE.lastIndex = 0;
  let m;
  while ((m = HELPER_NAME_CALL_RE.exec(guaranteedBody)) !== null) {
    const helperName = m[1];
    const localDefs = localFnDefs.get(helperName);
    if (!localDefs || localDefs.length === 0) return true;
    if (visited.has(helperName)) continue;
    visited.add(helperName);
    for (const def of localDefs) {
      if (/\bthrow\b/.test(def.bodyCodeOnly) || bodyHasEffectiveAssertion(def.bodyCodeOnly, localFnDefs, visited)) {
        return true;
      }
    }
  }
  return false;
}

function findTestRegisteringHelperNames(localFnDefs, testCallRe) {
  const registering = new Set();
  const bodyContainsCall = (body, re) => {
    re.lastIndex = 0;
    return re.test(body);
  };
  for (const [name, defs] of localFnDefs.entries()) {
    if (defs.some((d) => bodyContainsCall(d.bodyCodeOnly, testCallRe))) {
      registering.add(name);
    }
  }
  let changed = true;
  while (changed && registering.size > 0) {
    changed = false;
    const helperCallRe = new RegExp(`(?<!\\.)\\b(?:${[...registering].map(escapeRegExp).join("|")})\\s*\\(`, "g");
    for (const [name, defs] of localFnDefs.entries()) {
      if (registering.has(name)) continue;
      if (defs.some((d) => bodyContainsCall(d.bodyCodeOnly, helperCallRe))) {
        registering.add(name);
        changed = true;
      }
    }
  }
  return registering;
}

function findOwnScopeLabeledBlockBreakOffset(bodyCodeOnly) {
  const braceStack = [];
  let funcBraceDepth = 0;
  const parenStack = [];
  let nextBraceIsFunc = false;
  let nextBraceLabel = null;
  const blockLabels = new Set();
  let prevWord = "";
  let prevNonWs = "";
  let pendingFnParenDepth = -1;

  for (let i = 0; i < bodyCodeOnly.length; i += 1) {
    const ch = bodyCodeOnly[i];
    if (/\s/.test(ch)) continue;

    if (ch === "=" && bodyCodeOnly[i + 1] === ">") {
      let j = i + 2;
      while (j < bodyCodeOnly.length && /\s/.test(bodyCodeOnly[j])) j += 1;
      if (bodyCodeOnly[j] === "{") nextBraceIsFunc = true;
      prevWord = "";
      prevNonWs = ">";
      i += 1;
      continue;
    }

    if (ch === "<") {
      const closeAngle = skipGenericParamsIfMethod(bodyCodeOnly, i, prevWord);
      if (closeAngle >= 0) {
        i = closeAngle;
        prevNonWs = ">";
        continue;
      }
    }

    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < bodyCodeOnly.length && isIdentChar(bodyCodeOnly[i])) i += 1;
      const word = bodyCodeOnly.slice(start, i);
      i -= 1;
      if (word === "break" && prevNonWs !== "." && funcBraceDepth === 0) {
        let j = i + 1;
        while (j < bodyCodeOnly.length && /[ \t]/.test(bodyCodeOnly[j])) j += 1;
        const labelM = bodyCodeOnly.slice(j).match(/^([A-Za-z_$][\w$]*)/);
        if (labelM && blockLabels.has(labelM[1])) {
          return start;
        }
      }
      if (word === "function" && prevNonWs !== ".") {
        pendingFnParenDepth = parenStack.length;
      }
      if (funcBraceDepth === 0 && (prevNonWs === "" || prevNonWs === ";" || prevNonWs === "{" || prevNonWs === "}")) {
        let j = i + 1;
        while (j < bodyCodeOnly.length && /\s/.test(bodyCodeOnly[j])) j += 1;
        if (bodyCodeOnly[j] === ":") {
          let k = j + 1;
          while (k < bodyCodeOnly.length && /\s/.test(bodyCodeOnly[k])) k += 1;
          if (bodyCodeOnly[k] === "{") {
            nextBraceLabel = word;
          }
        }
      }
      prevWord = word;
      prevNonWs = word[word.length - 1];
      continue;
    }

    if (ch === "(") {
      const isFnHeader = pendingFnParenDepth === parenStack.length;
      const isMethodCandidate = Boolean(prevWord) && !CONTROL_PAREN_KEYWORDS.has(prevWord);
      parenStack.push({ isFnHeader, isMethodCandidate });
      if (isFnHeader) pendingFnParenDepth = -1;
      prevWord = "";
      prevNonWs = "(";
      continue;
    }

    if (ch === ")") {
      const meta = parenStack.pop();
      if (meta && (meta.isFnHeader || meta.isMethodCandidate)) {
        const braceIdx = skipReturnTypeToBrace(bodyCodeOnly, i + 1);
        if (braceIdx >= 0) nextBraceIsFunc = true;
      }
      prevWord = "";
      prevNonWs = ")";
      continue;
    }

    if (ch === "{") {
      const labelHere = !nextBraceIsFunc && funcBraceDepth === 0 ? nextBraceLabel : null;
      if (labelHere) blockLabels.add(labelHere);
      braceStack.push({ isFunc: nextBraceIsFunc, label: labelHere });
      if (nextBraceIsFunc) funcBraceDepth += 1;
      nextBraceIsFunc = false;
      nextBraceLabel = null;
      prevWord = "";
      prevNonWs = "{";
      continue;
    }

    if (ch === "}") {
      const popped = braceStack.pop();
      if (popped?.isFunc) funcBraceDepth = Math.max(0, funcBraceDepth - 1);
      if (popped?.label) blockLabels.delete(popped.label);
      prevWord = "";
      prevNonWs = "}";
      continue;
    }

    if (ch === ";" || ch === ",") {
      if (pendingFnParenDepth === parenStack.length) pendingFnParenDepth = -1;
      nextBraceIsFunc = false;
      nextBraceLabel = null;
    }
    prevWord = "";
    prevNonWs = ch;
  }
  return -1;
}

function findLoopTestGating(codeOnly, testCallRe, baseLine, relPath, violations) {
  const loopRe = /\b(?:for|while)\s*\(|\bdo\s*(?=\{|\S)/g;
  let m;
  while ((m = loopRe.exec(codeOnly)) !== null) {
    let bodyStart = -1;
    if (m[0].startsWith("do")) {
      bodyStart = m.index + 2;
      if (/\bdo\s*$/.test(codeOnly.slice(Math.max(0, m.index - 2), m.index + 2)) === false) continue;
    } else {
      const condBal = extractBalancedAligned(codeOnly, codeOnly, m.index + m[0].length - 1, "(", ")");
      if (!condBal) continue;
      bodyStart = condBal.endIdx + 1;
    }
    const bodyEnd = extractStatementOrBlockEnd(codeOnly, bodyStart);
    if (bodyEnd < 0) continue;
    const bodySlice = codeOnly.slice(bodyStart, bodyEnd);
    testCallRe.lastIndex = 0;
    const hit = testCallRe.exec(bodySlice);
    if (hit) {
      const line = baseLine + lineNumberAt(codeOnly, bodyStart + hit.index) - 1;
      violations.push(
        `${relPath}:${line}: forbidden loop-wrapped test registration — tests in __tests__/ must be declared unconditionally`,
      );
    }
  }
  const switchRe = /\bswitch\s*\(/g;
  while ((m = switchRe.exec(codeOnly)) !== null) {
    const condBal = extractBalancedAligned(codeOnly, codeOnly, m.index + m[0].length - 1, "(", ")");
    if (!condBal) continue;
    const bodyStart = condBal.endIdx + 1;
    const bodyEnd = extractStatementOrBlockEnd(codeOnly, bodyStart);
    if (bodyEnd < 0) continue;
    const bodySlice = codeOnly.slice(bodyStart, bodyEnd);
    testCallRe.lastIndex = 0;
    const hit = testCallRe.exec(bodySlice);
    if (hit) {
      const line = baseLine + lineNumberAt(codeOnly, bodyStart + hit.index) - 1;
      violations.push(
        `${relPath}:${line}: forbidden switch-gated test registration — tests in __tests__/ must be declared unconditionally`,
      );
    }
  }
}

function findConditionalTestGating(codeOnly, testCallRe, baseLine, relPath, violations) {
  const ifRe = /\bif\s*\(/g;
  let m;
  while ((m = ifRe.exec(codeOnly)) !== null) {
    const condBal = extractBalancedAligned(codeOnly, codeOnly, m.index + m[0].length - 1, "(", ")");
    if (!condBal) continue;
    const consStart = condBal.endIdx + 1;
    const consEnd = extractStatementOrBlockEnd(codeOnly, consStart);
    if (consEnd < 0) continue;
    const consSlice = codeOnly.slice(consStart, consEnd);
    testCallRe.lastIndex = 0;
    const hit = testCallRe.exec(consSlice);
    if (hit) {
      const line = baseLine + lineNumberAt(codeOnly, consStart + hit.index) - 1;
      violations.push(
        `${relPath}:${line}: forbidden conditional test registration inside if (...) — tests in __tests__/ must run unconditionally`,
      );
    }
    let afterCons = consEnd;
    while (afterCons < codeOnly.length && /\s/.test(codeOnly[afterCons])) afterCons += 1;
    const elseM = codeOnly.slice(afterCons).match(/^else\b(?!\s+if\b)/);
    if (elseM) {
      const elseStart = afterCons + elseM[0].length;
      const elseEnd = extractStatementOrBlockEnd(codeOnly, elseStart);
      if (elseEnd >= 0) {
        const elseSlice = codeOnly.slice(elseStart, elseEnd);
        testCallRe.lastIndex = 0;
        const elseHit = testCallRe.exec(elseSlice);
        if (elseHit) {
          const line = baseLine + lineNumberAt(codeOnly, elseStart + elseHit.index) - 1;
          violations.push(
            `${relPath}:${line}: forbidden conditional test registration inside else branch — tests in __tests__/ must run unconditionally`,
          );
        }
      }
    }
  }
}

function unwrapOuterParens(expr) {
  let s = expr.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    const bal = extractBalancedAligned(s, s, 0, "(", ")");
    if (!bal || bal.endIdx !== s.length - 1) break;
    s = bal.bodyCodeOnly.trim();
  }
  return s;
}

function parseConstantLiteral(rawExpr) {
  const s = unwrapOuterParens(rawExpr);
  if (!s) return null;
  if (s === "true") return { kind: "boolean", value: true, truthy: true };
  if (s === "false") return { kind: "boolean", value: false, truthy: false };
  if (s === "null") return { kind: "null", value: null, truthy: false };
  if (s === "undefined") return { kind: "undefined", value: undefined, truthy: false };
  if (s.startsWith("!") && !s.startsWith("!=")) {
    const inner = parseConstantLiteral(s.slice(1));
    return inner ? { kind: "boolean", value: !inner.truthy, truthy: !inner.truthy } : null;
  }
  if (/^-?(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)$/.test(s)) {
    const num = Number(s.replace(/_/g, ""));
    if (Number.isFinite(num)) return { kind: "number", value: num, truthy: num !== 0 };
  }
  if (/^"([^"\\]|\\.)*"$/.test(s)) {
    try {
      const value = JSON.parse(s);
      return { kind: "string", value, truthy: value.length > 0 };
    } catch {
      return null;
    }
  }
  if (/^'([^'\\]|\\.)*'$/.test(s)) {
    const body = s.slice(1, -1).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
    return { kind: "string", value: body, truthy: body.length > 0 };
  }
  if (/^`([^`\\$]|\\.)*`$/.test(s)) {
    const body = s.slice(1, -1).replace(/\\`/g, "`").replace(/\\\\/g, "\\");
    return { kind: "string", value: body, truthy: body.length > 0 };
  }
  if (/^\[\s*\]$/.test(s)) return { kind: "empty_array", value: "[]", truthy: true };
  if (/^\{\s*\}$/.test(s)) return { kind: "empty_object", value: "{}", truthy: true };
  return null;
}

function isTriviallyTrueAssertion(method, args) {
  const firstRaw = args[0]?.raw ?? "";
  if (!method || method === "ok") {
    const lit = parseConstantLiteral(firstRaw);
    if (lit && lit.truthy) return true;
    const cmpM = unwrapOuterParens(firstRaw).match(/^(.+?)\s*(===|!==|==|!=)\s*(.+)$/);
    if (cmpM) {
      const left = parseConstantLiteral(cmpM[1]);
      const right = parseConstantLiteral(cmpM[3]);
      if (left && right && left.kind === right.kind) {
        const same = Object.is(left.value, right.value);
        if ((cmpM[2] === "===" || cmpM[2] === "==") && same) return true;
        if ((cmpM[2] === "!==" || cmpM[2] === "!=") && !same) return true;
      }
    }
    return false;
  }
  if (args.length < 2) return false;
  const left = parseConstantLiteral(firstRaw);
  const right = parseConstantLiteral(args[1]?.raw ?? "");
  if (!left || !right || left.kind !== right.kind) return false;
  const isEmptyContainer = left.kind === "empty_array" || left.kind === "empty_object";
  const same = Object.is(left.value, right.value);
  if (method === "equal" || method === "strictEqual") return !isEmptyContainer && same;
  if (method === "deepEqual" || method === "deepStrictEqual") return same;
  if (method === "notEqual" || method === "notStrictEqual") return !isEmptyContainer && !same;
  if (method === "notDeepEqual" || method === "notDeepStrictEqual") return !same;
  return false;
}

function findTrivialAssertions(codeOnly, codeNoComments, relPath, violations) {
  const assertCallRe = /(?<!\.)\bassert(?:\s*\.\s*(ok|equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual|notDeepEqual|notDeepStrictEqual))?\s*\(/g;
  let m;
  while ((m = assertCallRe.exec(codeOnly)) !== null) {
    const openParen = m.index + m[0].length - 1;
    const bal = extractBalancedAligned(codeOnly, codeNoComments, openParen, "(", ")");
    if (!bal) continue;
    const args = splitTopLevelCommasAligned(bal.bodyCodeOnly, bal.bodyRaw);
    if (!isTriviallyTrueAssertion(m[1] ?? "", args)) continue;
    const line = lineNumberAt(codeOnly, m.index);
    const snippet = codeNoComments.slice(m.index, bal.endIdx + 1).replace(/\s+/g, " ").slice(0, 70);
    violations.push(
      `${relPath}:${line}: trivial always-true assertion (${snippet}) — assert real observable behavior instead`,
    );
  }
}

export function scanTestFileHygiene(rawSrc, relPath = "<memory>") {
  const violations = [];
  const lex = lexJsTs(rawSrc);
  const { codeOnly, codeNoComments } = lex;
  const { testFns, suiteFns, forbiddenDirectFns, namespaceIds } = extractNodeTestAliases(codeNoComments);
  const truthyOptVars = findTruthyOptionVars(codeOnly);

  // 1. Forbidden `<testFn>.skip/todo/only(...)` calls across test/it/describe/suite & aliases (and namespace imports)
  const fnNamesPattern = [...testFns].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const memberSkipRe = new RegExp(`\\b(?:${fnNamesPattern})\\s*\\.\\s*(?:skip|todo|only)\\s*\\(`, "g");
  let m;
  while ((m = memberSkipRe.exec(codeOnly)) !== null) {
    const line = lineNumberAt(codeOnly, m.index);
    violations.push(
      `${relPath}:${line}: forbidden test.skip/todo/only call (${m[0].replace(/\s+/g, " ").slice(0, 60)}) — do not skip/todo/only tests in __tests__/; move unfixed bug repros to __repro__/`,
    );
  }

  if (namespaceIds.size > 0) {
    const nsPat = [...namespaceIds].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const nsSkipRe = new RegExp(`\\b(?:${nsPat})\\s*\\.\\s*(?:skip|todo|only)\\s*\\(`, "g");
    while ((m = nsSkipRe.exec(codeOnly)) !== null) {
      const line = lineNumberAt(codeOnly, m.index);
      violations.push(
        `${relPath}:${line}: forbidden node:test namespace skip/todo/only call (${m[0].replace(/\s+/g, " ").trim()})`,
      );
    }
  }

  // 2. Forbidden direct `skip(...)`, `todo(...)`, `only(...)` imported from `node:test`
  if (forbiddenDirectFns.size > 0) {
    const directPat = [...forbiddenDirectFns].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const directRe = new RegExp(`(?<!\\.)\\b(?:${directPat})\\s*\\(`, "g");
    while ((m = directRe.exec(codeOnly)) !== null) {
      const line = lineNumberAt(codeOnly, m.index);
      violations.push(
        `${relPath}:${line}: forbidden node:test direct skip/todo/only call (${m[0].trim()}) — do not skip/todo/only tests in __tests__/`,
      );
    }
  }

  // 3. Inspect every `test(...)`, `it(...)`, `describe(...)`, `suite(...)`, `<ns>.test(...)`, and nested `<ctx>.test(...)` call:
  //    - options object / options var `{ skip/todo/only }` (allowing explicit `false`)
  //    - runtime context `param.skip()` / `param.todo()` OR destructured `({ skip }) => skip()`
  //    - per-test zero-assertion check on `test(...)` / `it(...)` / `<ctx>.test(...)` callbacks (NO RegExp `.test()` credit)
  //    - early own-scope `return` inside test/suite callback bodies
  //    - conditional `if (...) test(...)` / `else test(...)` / short-circuit test registration
  const visitedCallOffsets = new Set();
  const localFnDefs = findLocalFunctionDefs(codeOnly, codeNoComments);
  const nsAlt = namespaceIds.size > 0 ? [...namespaceIds].map(escapeRegExp).join("|") : "";
  const topCondParts = [`(?<!\\.)\\b(?:${fnNamesPattern})\\s*\\(`];
  if (nsAlt) topCondParts.push(`\\b(?:${nsAlt})\\s*\\.\\s*(?:test|it|describe|suite)\\s*\\(`);
  const rawTopCondTestCallRe = new RegExp(topCondParts.join("|"), "g");
  const testRegHelpers = findTestRegisteringHelperNames(localFnDefs, rawTopCondTestCallRe);
  const helperAlt = testRegHelpers.size > 0 ? [...testRegHelpers].map(escapeRegExp).join("|") : "";
  if (helperAlt) topCondParts.push(`(?<!\\.)\\b(?:${helperAlt})\\s*\\(`);
  const topCondTestCallRe = new RegExp(topCondParts.join("|"), "g");
  findConditionalTestGating(codeOnly, topCondTestCallRe, 1, relPath, violations);
  findLoopTestGating(codeOnly, topCondTestCallRe, 1, relPath, violations);

  const shortCircuitTargetParts = [`(?<!\\.)\\b(?:${fnNamesPattern})`];
  if (nsAlt) shortCircuitTargetParts.push(`\\b(?:${nsAlt})\\s*\\.\\s*(?:test|it|describe|suite)`);
  if (helperAlt) shortCircuitTargetParts.push(`(?<!\\.)\\b(?:${helperAlt})`);
  const shortCircuitRe = new RegExp(`(?:&&|\\|\\||\\?\\?|\\?)\\s*(?:await\\s+)?(?:${shortCircuitTargetParts.join("|")})\\s*\\(`, "g");
  while ((m = shortCircuitRe.exec(codeOnly)) !== null) {
    const line = lineNumberAt(codeOnly, m.index);
    violations.push(
      `${relPath}:${line}: forbidden short-circuit/ternary conditional test registration — tests in __tests__/ must run unconditionally`,
    );
  }

  const inspectTestCall = (callee, isSuite, args, callLine, absOpenParen, baseCodeOnly) => {
    if (visitedCallOffsets.has(absOpenParen)) return;
    visitedCallOffsets.add(absOpenParen);

    for (let ai = 0; ai < Math.min(args.length, 2); ai += 1) {
      const argC = args[ai].codeOnly.trim();
      if (argC.startsWith("{") && argC.endsWith("}")) {
        for (const key of ["skip", "todo", "only"]) {
          if (hasTruthyOptionKey(argC, key)) {
            violations.push(
              `${relPath}:${callLine}: forbidden { ${key} } test option on ${callee}() — do not skip/todo/only tests in __tests__/`,
            );
          }
        }
      } else if (truthyOptVars.has(argC)) {
        violations.push(
          `${relPath}:${callLine}: forbidden options variable '${argC}' containing skip/todo/only passed to ${callee}()`,
        );
      }
    }

    const lastArg = args[args.length - 1];
    if (!lastArg) return;
    const cb = extractCallbackInfo(lastArg.codeOnly, lastArg.raw);
    if (!cb) return;

    const cbCtxNames = [];
    const cbDirectSubtestNames = [];
    if (cb.paramsCodeOnly.startsWith("{")) {
      const destructuredBindings = [];
      for (const dm of cb.paramsCodeOnly.matchAll(/\b(?:skip|todo)(?:\s*:\s*([A-Za-z_$][\w$]*))?\b/g)) {
        destructuredBindings.push(dm[1] ?? dm[0].trim());
      }
      if (destructuredBindings.length > 0) {
        const dPat = destructuredBindings.map(escapeRegExp).join("|");
        if (new RegExp(`(?<!\\.)\\b(?:${dPat})\\s*\\(`).test(cb.bodyCodeOnly)) {
          violations.push(
            `${relPath}:${callLine}: forbidden destructured context skip()/todo() inside ${callee}()`,
          );
        }
      }
      for (const dm of cb.paramsCodeOnly.matchAll(/\btest(?:\s*:\s*([A-Za-z_$][\w$]*))?\b/g)) {
        cbDirectSubtestNames.push(dm[1] ?? dm[0].trim());
      }
    } else {
      const firstParamM = cb.paramsCodeOnly.match(/^([A-Za-z_$][\w$]*)/);
      if (firstParamM && firstParamM[1]) {
        const pRaw = firstParamM[1];
        const pName = escapeRegExp(pRaw);
        cbCtxNames.push(pRaw);
        if (new RegExp(`\\b${pName}\\s*\\.\\s*(?:skip|todo)\\s*\\(`).test(cb.bodyCodeOnly)) {
          violations.push(
            `${relPath}:${callLine}: forbidden runtime ${pRaw}.skip()/todo() inside ${callee}() — do not skip/todo tests in __tests__/`,
          );
        }
      }
    }

    const argOffsetInBase = baseCodeOnly.indexOf(lastArg.codeOnly);
    const bodyOffsetInBase = (argOffsetInBase >= 0 ? argOffsetInBase : 0) + cb.bodyStartOffset;
    const bodyStartLine = lineNumberAt(baseCodeOnly, bodyOffsetInBase);
    const absBodyOffset = baseCodeOnly === codeOnly ? bodyOffsetInBase : absOpenParen + bodyOffsetInBase;

    if (!isSuite) {
      const hasAssertionOrHelper = bodyHasEffectiveAssertion(cb.bodyCodeOnly, localFnDefs);
      if (!hasAssertionOrHelper) {
        violations.push(
          `${relPath}:${callLine}: zero-assertion ${callee}() body — every test in __tests__/ must assert observable behavior`,
        );
      }
      if (cb.isBlock) {
        const earlyRetOffset = findOwnScopeEarlyReturnOffset(cb.bodyCodeOnly);
        if (earlyRetOffset >= 0) {
          const retLine = bodyStartLine + lineNumberAt(cb.bodyCodeOnly, earlyRetOffset) - 1;
          violations.push(
            `${relPath}:${retLine}: forbidden early return inside ${callee}() body — tests in __tests__/ must not bail out before asserting`,
          );
        }
        const earlyBreakOffset = findOwnScopeLabeledBlockBreakOffset(cb.bodyCodeOnly);
        if (earlyBreakOffset >= 0) {
          const breakLine = bodyStartLine + lineNumberAt(cb.bodyCodeOnly, earlyBreakOffset) - 1;
          violations.push(
            `${relPath}:${breakLine}: forbidden labeled break bailout inside ${callee}() body — tests in __tests__/ must not bail out before asserting`,
          );
        }
      }
    }

    const subPatterns = [];
    if (cbCtxNames.length > 0) {
      const cPat = cbCtxNames.map(escapeRegExp).join("|");
      subPatterns.push(`\\b((?:${cPat})\\s*\\.\\s*(?:test|it|describe|suite))\\s*\\(`);
    }
    if (cbDirectSubtestNames.length > 0) {
      const dSubPat = cbDirectSubtestNames.map(escapeRegExp).join("|");
      subPatterns.push(`(?<!\\.)\\b(${dSubPat})\\s*\\(`);
    }
    if (subPatterns.length > 0) {
      const subCallRe = new RegExp(subPatterns.join("|"), "g");
      findConditionalTestGating(cb.bodyCodeOnly, new RegExp(subPatterns.join("|"), "g"), bodyStartLine, relPath, violations);
      findLoopTestGating(cb.bodyCodeOnly, new RegExp(subPatterns.join("|"), "g"), bodyStartLine, relPath, violations);
      let sm;
      while ((sm = subCallRe.exec(cb.bodyCodeOnly)) !== null) {
        const subCalleeRaw = (sm[1] ?? sm[2] ?? "").replace(/\s+/g, "");
        const subOpenRel = sm.index + sm[0].length - 1;
        const subBal = extractBalancedAligned(cb.bodyCodeOnly, cb.bodyRaw, subOpenRel, "(", ")");
        if (!subBal) continue;
        const subArgs = splitTopLevelCommasAligned(subBal.bodyCodeOnly, subBal.bodyRaw);
        const subLine = bodyStartLine + lineNumberAt(cb.bodyCodeOnly, sm.index) - 1;
        const subIsSuite = /\.(?:describe|suite)$/.test(subCalleeRaw);
        inspectTestCall(
          subCalleeRaw,
          subIsSuite,
          subArgs,
          subLine,
          absBodyOffset + subOpenRel,
          cb.bodyCodeOnly,
        );
      }
    }
  };

  const callRe = new RegExp(`(?<!\\.)\\b(${fnNamesPattern})\\s*\\(`, "g");
  const isSelfTestFile = relPath === EXACT_SELF_TEST_FILE;
  while ((m = callRe.exec(codeOnly)) !== null) {
    const callee = m[1];
    const openParen = m.index + m[0].length - 1;
    const callBal = extractBalancedAligned(codeOnly, codeNoComments, openParen, "(", ")");
    if (!callBal) continue;
    const args = splitTopLevelCommasAligned(callBal.bodyCodeOnly, callBal.bodyRaw);
    const callLine = lineNumberAt(codeOnly, m.index);
    inspectTestCall(callee, suiteFns.has(callee), args, callLine, openParen, codeOnly);
  }

  if (nsAlt) {
    const nsCallRe = new RegExp(`\\b((?:${nsAlt})\\s*\\.\\s*(test|it|describe|suite))\\s*\\(`, "g");
    while ((m = nsCallRe.exec(codeOnly)) !== null) {
      const callee = m[1].replace(/\s+/g, "");
      const member = m[2];
      const openParen = m.index + m[0].length - 1;
      const callBal = extractBalancedAligned(codeOnly, codeNoComments, openParen, "(", ")");
      if (!callBal) continue;
      const args = splitTopLevelCommasAligned(callBal.bodyCodeOnly, callBal.bodyRaw);
      const callLine = lineNumberAt(codeOnly, m.index);
      inspectTestCall(callee, member === "describe" || member === "suite", args, callLine, openParen, codeOnly);
    }
  }

  findTrivialAssertions(codeOnly, codeNoComments, relPath, violations);

  // 4. Bad-status-quo / characterization-as-green patterns (exempt ONLY exact cloud architecture-guards.test.ts self-tests)
  if (!isSelfTestFile) {
    for (const rule of BAD_STATUS_QUO_PATTERNS) {
      const hit = rawSrc.match(rule.re);
      if (hit && hit.index !== undefined) {
        const line = lineNumberAt(rawSrc, hit.index);
        violations.push(
          `${relPath}:${line}: ${rule.label} (${hit[0].replace(/\s+/g, " ").slice(0, 70)}) — __tests__/ must assert desired behavior, never cement broken/missing behavior as green; put unfixed repros in __repro__/`,
        );
      }
    }
  }

  return violations;
}

export function checkTestHygiene(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const violations = [];
  const files = walkTestFiles(rootDir);

  for (const abs of files) {
    const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
    const raw = fs.readFileSync(abs, "utf8");
    violations.push(...scanTestFileHygiene(raw, rel));
  }

  return { ok: violations.length === 0, scannedFiles: files.length, violations };
}

function main() {
  const res = checkTestHygiene();
  if (res.ok) {
    console.log(`[check:test-hygiene] OK — ${res.scannedFiles} test files verified (0 skips, 0 bad-state green tests).`);
    process.exit(0);
  }
  console.error(`[check:test-hygiene] FAILED (${res.violations.length} violation(s) across ${res.scannedFiles} files):`);
  for (const v of res.violations) console.error(`  - ${v}`);
  process.exit(1);
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}

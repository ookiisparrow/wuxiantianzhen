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
]);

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
      } else if (entry.isFile() && /\.test\.(?:ts|js|mjs)$/.test(entry.name)) {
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
      if (bBal) return { paramsCodeOnly: bareArrowM[1], bodyCodeOnly: bBal.bodyCodeOnly, isBlock: true };
    }
    return { paramsCodeOnly: bareArrowM[1], bodyCodeOnly: argCodeOnly.slice(bodyStart), isBlock: false };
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
    if (bBal) return { paramsCodeOnly: pBal.bodyCodeOnly.trim(), bodyCodeOnly: bBal.bodyCodeOnly, isBlock: true };
  }
  return { paramsCodeOnly: pBal.bodyCodeOnly.trim(), bodyCodeOnly: argCodeOnly.slice(bodyStart), isBlock: false };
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

  // 3. Inspect every `test(...)`, `it(...)`, `describe(...)`, `suite(...)` call:
  //    - options object / options var `{ skip/todo/only }` (allowing explicit `false`)
  //    - runtime context `param.skip()` / `param.todo()` OR destructured `({ skip }) => skip()`
  //    - per-test zero-assertion check on `test(...)` / `it(...)` callbacks
  const callRe = new RegExp(`(?<!\\.)\\b(${fnNamesPattern})\\s*\\(`, "g");
  const isSelfTestFile = relPath === EXACT_SELF_TEST_FILE;
  while ((m = callRe.exec(codeOnly)) !== null) {
    const callee = m[1];
    const openParen = m.index + m[0].length - 1;
    const callBal = extractBalancedAligned(codeOnly, codeNoComments, openParen, "(", ")");
    if (!callBal) continue;
    const args = splitTopLevelCommasAligned(callBal.bodyCodeOnly, callBal.bodyRaw);
    const callLine = lineNumberAt(codeOnly, m.index);

    // Check any argument that is an options object literal or a known truthy-skip options variable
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

    // Inspect callback argument (usually last argument)
    const lastArg = args[args.length - 1];
    if (lastArg) {
      const cb = extractCallbackInfo(lastArg.codeOnly, lastArg.raw);
      if (cb) {
        // Check destructured `({ skip, todo })` or renamed `({ skip: s })`
        if (cb.paramsCodeOnly.startsWith("{")) {
          const destructuredBindings = [];
          for (const dm of cb.paramsCodeOnly.matchAll(/\b(?:skip|todo)(?:\s*:\s*([A-Za-z_$][\w$]*))?\b/g)) {
            destructuredBindings.push(dm[1] ?? dm[0].trim());
          }
          if (destructuredBindings.length > 0) {
            const dPat = destructuredBindings.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
            if (new RegExp(`(?<!\\.)\\b(?:${dPat})\\s*\\(`).test(cb.bodyCodeOnly)) {
              violations.push(
                `${relPath}:${callLine}: forbidden destructured context skip()/todo() inside ${callee}()`,
              );
            }
          }
        } else {
          // Check ANY first parameter name `(tc) => { tc.skip(); }` or `tc => tc.skip()`
          const firstParamM = cb.paramsCodeOnly.match(/^([A-Za-z_$][\w$]*)/);
          if (firstParamM && firstParamM[1]) {
            const pName = firstParamM[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            if (new RegExp(`\\b${pName}\\s*\\.\\s*(?:skip|todo)\\s*\\(`).test(cb.bodyCodeOnly)) {
              violations.push(
                `${relPath}:${callLine}: forbidden runtime ${firstParamM[1]}.skip()/todo() inside ${callee}() — do not skip/todo tests in __tests__/`,
              );
            }
          }
        }

        // Per-test assertion check for leaf `test()`/`it()` (not `describe`/`suite` wrappers)
        const isSuite = suiteFns.has(callee);
        if (!isSuite) {
          const hasAssertionOrHelper =
            /\b(?:assert|expect)\s*[.(]/.test(cb.bodyCodeOnly)
            || /\b(?:assert[A-Z]\w*|expect[A-Z]\w*|verify[A-Z]\w*|check[A-Z]\w*|run[A-Z]\w*Test\w*|test[A-Z]\w*)\s*\(/.test(cb.bodyCodeOnly)
            || /\.\s*test\s*\(/.test(cb.bodyCodeOnly);
          if (!hasAssertionOrHelper) {
            violations.push(
              `${relPath}:${callLine}: zero-assertion ${callee}() body — every test in __tests__/ must assert observable behavior`,
            );
          }
        }
      }
    }
  }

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

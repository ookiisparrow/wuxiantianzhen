#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const TEST_DIRS = Object.freeze([
  "packages/shared/src/__tests__",
  "packages/cloud/src/__tests__",
  "packages/admin/src/__tests__",
  "packages/workstation/src/__tests__",
  "packages/mp-weaver/src/__tests__",
  "packages/mp-buyer/src/__tests__",
  "packages/mp-weaver/__tests__",
  "packages/mp-buyer/__tests__",
]);

const SKIP_TODO_ONLY_CALL_RE = /\b(?:test|it|describe)\s*\.\s*(?:skip|todo|only)\s*\(/g;
const CTX_SKIP_TODO_RE = /\b(?:t|ctx|context)\s*\.\s*(?:skip|todo)\s*\(/g;
const TEST_OPTIONS_SKIP_RE = /\b(?:test|it|describe)\s*\(\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)\s*,\s*\{[^}]*\b(?:skip|todo|only)\s*:/g;

const BAD_STATUS_QUO_PATTERNS = Object.freeze([
  { id: "skipped_marker", re: /\/\/\s*SKIPPED\s*:/, label: "SKIPPED comment marker" },
  { id: "characterization_only", re: /只做当前行为刻画|当前行为刻画|不断言[“"'「]?应当/, label: "characterization-only bad-state test" },
  { id: "unasserted_observation", re: /未断言拒绝|产品选择[，,]\s*未断言/, label: "observation test explicitly omitting refusal assertion" },
  { id: "observation_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*观察[：:]/, label: "observation-only test title" },
  { id: "partial_fix_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*局部修复验证/, label: "partial-fix-only green test title" },
  { id: "current_broken_title", re: /\b(?:test|it)\s*\(\s*["'`][^"'`]*(?:目前无法|当前\s*checked\s*=\s*0|不被\s*\w+\s*重试)/, label: "broken-status-quo test title in __tests__/" },
  { id: "assert_current_bug", re: /assert\.[A-Za-z]+\([^;\n]*["'`][^"'`]*当前实现(?:把|直接|仍)/, label: "assertion cementing broken current implementation" },
]);

function stripCommentsAndStringsPreserveLines(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = src[i];
        i += 1;
        if (c === "\\" && i < n) {
          out += src[i] === "\n" ? "\n" : "  ";
          i += 1;
          continue;
        }
        if (c === q) {
          out += q;
          break;
        }
        out += c === "\n" ? "\n" : " ";
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function lineNumberAt(src, index) {
  return src.slice(0, index).split("\n").length;
}

export function scanTestFileHygiene(rawSrc, relPath = "<memory>") {
  const violations = [];
  const codeOnly = stripCommentsAndStringsPreserveLines(rawSrc);

  for (const [label, re] of [
    ["forbidden test.skip/todo/only call", SKIP_TODO_ONLY_CALL_RE],
    ["forbidden runtime t.skip/todo call", CTX_SKIP_TODO_RE],
    ["forbidden { skip/todo/only } test option", TEST_OPTIONS_SKIP_RE],
  ]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(codeOnly)) !== null) {
      const line = lineNumberAt(codeOnly, m.index);
      violations.push(
        `${relPath}:${line}: ${label} (${m[0].replace(/\s+/g, " ").slice(0, 60)}) — do not skip/todo tests in __tests__/; move unfixed bug repros to __repro__/`,
      );
    }
  }

  // Note: BAD_STATUS_QUO_PATTERNS inspect rawSrc (including comments & titles) except when a test file is self-testing this scanner.
  if (!relPath.endsWith("architecture-guards.test.ts")) {
    for (const rule of BAD_STATUS_QUO_PATTERNS) {
      const m = rawSrc.match(rule.re);
      if (m && m.index !== undefined) {
        const line = lineNumberAt(rawSrc, m.index);
        violations.push(
          `${relPath}:${line}: ${rule.label} (${m[0].replace(/\s+/g, " ").slice(0, 70)}) — __tests__/ must assert desired behavior, never cement broken/missing behavior as green; put unfixed repros in __repro__/`,
        );
      }
    }
  }

  if (/\b(?:test|it)\s*\(/.test(codeOnly) && !/\b(?:assert|expect)\s*[.(]/.test(codeOnly)) {
    violations.push(`${relPath}:1: test file has zero assertions (no assert.*/expect() found)`);
  }

  return violations;
}

export function checkTestHygiene(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT;
  const violations = [];
  let scannedFiles = 0;

  for (const relDir of TEST_DIRS) {
    const absDir = path.join(rootDir, relDir);
    if (!fs.existsSync(absDir)) continue;
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !/\.test\.(?:ts|js|mjs)$/.test(entry.name)) continue;
      const abs = path.join(absDir, entry.name);
      const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
      const raw = fs.readFileSync(abs, "utf8");
      scannedFiles += 1;
      violations.push(...scanTestFileHygiene(raw, rel));
    }
  }

  return { ok: violations.length === 0, scannedFiles, violations };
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

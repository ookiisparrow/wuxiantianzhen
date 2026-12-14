#!/usr/bin/env node
/**
 * Read-only audit scanner for packages/workstation/src (excluding __tests__ and __repro__).
 * Counts duplicated patterns and file line-count baselines to guide refactoring and architecture guards.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SRC_DIR = path.join(ROOT, "packages/workstation/src");
const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);

function walkTsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

const files = walkTsFiles(SRC_DIR);
const lineCounts = [];

const PATTERNS = [
  {
    id: "login_url_regex",
    label: "Login / passport / sso URL regex literals",
    re: /\/[^/\n]*(?:login|passport|account\\\.jinritemai)[^/\n]*\/[gimsuy]*/g,
  },
  {
    id: "captcha_refs",
    label: "CAPTCHA / 安全验证 regex or literal tokens",
    re: /CAPTCHA(?:_REQUIRED|_ERR_RE)?|安全验证/g,
  },
  {
    id: "child_suffix_regex",
    label: "Child-order suffix regex /_\\d+$/",
    re: /\/_\\d\+\$\//g,
  },
  {
    id: "empty_catch",
    label: "Empty catch blocks (catch {} / catch { })",
    re: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g,
  },
  {
    id: "hardcoded_endpoints",
    label: "Hard-coded Douyin /api/ or /shopuser/ paths",
    re: /["'`]\/(?:api|shopuser|order\/torder|product\/tproduct)\/[A-Za-z0-9_./-]+/g,
  },
  {
    id: "default_carrier_yunda",
    label: 'Default carrier literal "韵达快递"',
    re: /"韵达快递"/g,
  },
  {
    id: "default_freight_cap_600",
    label: "Default freight cap 600 (singlePackageFreightCapFen / maxFreightFen / ?? 600)",
    re: /(?:singlePackageFreightCapFen|maxFreightFen|freightCapFen)[^\n;]{0,40}\b600\b|\?\?\s*600\b/g,
  },
];

const patternStats = new Map(PATTERNS.map((p) => [p.id, { ...p, total: 0, byFile: new Map(), samples: new Set() }]));

for (const abs of files) {
  const rel = path.relative(SRC_DIR, abs);
  const src = fs.readFileSync(abs, "utf8");
  const lines = src.split(/\r?\n/);
  lineCounts.push({ rel, lines: lines.length });

  for (const p of PATTERNS) {
    const matches = [...src.matchAll(p.re)];
    if (matches.length > 0) {
      const st = patternStats.get(p.id);
      st.total += matches.length;
      st.byFile.set(rel, matches.length);
      for (const m of matches.slice(0, 8)) st.samples.add(m[0].slice(0, 80));
    }
  }
}

lineCounts.sort((a, b) => b.lines - a.lines);
const totalLines = lineCounts.reduce((acc, f) => acc + f.lines, 0);

console.log("=== Workstation Source Duplication & Size Baseline ===");
console.log(`Scanned directory: ${path.relative(ROOT, SRC_DIR)}`);
console.log(`Production .ts files: ${files.length}, total lines: ${totalLines}`);
console.log("");

console.log("--- Line Counts per File (descending) ---");
for (const f of lineCounts) {
  const flag = f.lines >= 1000 ? "  [GOD_MODULE >=1000]" : f.lines >= 500 ? "  [LARGE >=500]" : "";
  console.log(`${String(f.lines).padStart(5)}  ${f.rel}${flag}`);
}
console.log("");

console.log("--- Duplicated / Risk Pattern Counts ---");
for (const st of patternStats.values()) {
  const fileList = [...st.byFile.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([f, c]) => `${f}:${c}`)
    .join(", ");
  console.log(`[${st.id}] ${st.label}: ${st.total} hits across ${st.byFile.size} file(s)`);
  if (fileList) console.log(`  files: ${fileList}`);
  if (st.id === "login_url_regex") {
    console.log(`  distinct variants (${st.samples.size}): ${[...st.samples].join(" | ")}`);
  }
}

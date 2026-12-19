import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PICKUP_OPEN_MINUTE_OF_DAY_CST,
  STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST,
} from "../businessClock.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const CST_CLOCK_LITERAL_RE = /["'`](?:[01]?\d|2[0-3]):[0-5]\d["'`]/g;
const CST_OFFSET_MATH_RE =
  /\b28_?800(?:_?000|e3|\s*\*\s*(?:1_?000|1e3))\b|\b28\.8e6\b|\b8\s*\*\s*(?:3_?600(?:_?000|e3|\s*\*\s*(?:1_?000|1e3))|60\s*\*\s*60\s*\*\s*(?:1_?000|1e3)|HOUR_MS)\b|\b(?:3_?600(?:_?000|e3|\s*\*\s*(?:1_?000|1e3))|60\s*\*\s*60\s*\*\s*(?:1_?000|1e3)|HOUR_MS)\s*\*\s*8\b|\b(?:1_?000|1e3)\s*\*\s*(?:60\s*\*\s*60|3_?600)\s*\*\s*8\b|\b(?:480\s*\*\s*60|60\s*\*\s*480)\s*\*\s*(?:1_?000|1e3)\b|\b(?:1_?000|1e3)\s*\*\s*(?:480\s*\*\s*60|60\s*\*\s*480)\b|\b(?:480\s*\*\s*(?:60_?000|60e3|MINUTE_MS)|(?:60_?000|60e3|MINUTE_MS)\s*\*\s*480)\b/g;
const NUMERIC_PRODUCT_RE = /\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?(?:\s*\*\s*\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)+\b/gi;
const CST_OFFSET_MS_VALUE = 28_800_000;

function foldSimpleStringConcats(src: string): string {
  let prev = src;
  const pairRe = /(["'`])([^"'`\\\r\n$]*)\1\s*\+\s*(["'`])([^"'`\\\r\n$]*)\3/g;
  for (let i = 0; i < 8; i += 1) {
    const next = prev.replace(pairRe, (_m, q1: string, a: string, _q2: string, b: string) => `${q1}${a}${b}${q1}`);
    if (next === prev) break;
    prev = next;
  }
  return prev;
}

function findCstOffsetMatches(src: string): string[] {
  const matches = [...src.matchAll(CST_OFFSET_MATH_RE)].map((m) => m[0]);
  const seen = new Set(matches);
  for (const m of src.matchAll(NUMERIC_PRODUCT_RE)) {
    const expr = m[0];
    if (seen.has(expr)) continue;
    const factors = expr.split("*").map((part) => Number(part.trim().replace(/_/g, "")));
    if (factors.every((n) => Number.isFinite(n))) {
      const product = factors.reduce((acc, n) => acc * n, 1);
      if (product === CST_OFFSET_MS_VALUE) {
        matches.push(expr);
        seen.add(expr);
      }
    }
  }
  return matches;
}

const SCAN_DIRS = [
  "packages/shared/src",
  "packages/cloud/src",
  "packages/workstation/src",
  "packages/admin/src",
  "packages/mp-weaver",
  "packages/mp-buyer",
] as const;

const EXEMPT_FILES = new Set([
  "packages/shared/src/businessClock.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/workstation/src/rules/shipDefaults.ts",
]);

// Ratchet allowlist for pre-existing CST HH:MM literals across all 6 packages outside businessClock.ts, config.ts defaults, and shipDefaults.ts.
// Exact baseline total: 17 (kuaidi100.ts: 4, autopilotEngine.ts: 3, server.ts: 2, settingsViews.js: 3, viewHelpers.js: 5).
// Decrements are welcome as call sites migrate; any increase or new unlisted file fails this guard.
const RATCHET_ALLOWLIST: Readonly<Record<string, number>> = {
  "packages/cloud/src/ports/kuaidi100.ts": 4,
  "packages/workstation/src/autopilotEngine.ts": 3,
  "packages/workstation/src/server.ts": 2,
  "packages/admin/src/views/settingsViews.js": 3,
  "packages/admin/src/views/viewHelpers.js": 5,
};
const MAX_TOTAL_RATCHET_COUNT = 17;

const OFFSET_EXEMPT_FILES = new Set([
  "packages/shared/src/clientPrimitives.ts",
  "packages/shared/src/cst.ts",
  "packages/shared/src/businessClock.ts",
  "packages/workstation/src/ego/sharedRulesSnippet.ts",
  "packages/admin/src/sharedDoudianRules.js",
  "packages/admin/src/sharedDoudianCsvParse.js",
]);

// Exact ratchet allowlist for pre-existing hardcoded +8h CST millisecond offsets across all 6 packages (burned to 0).
const OFFSET_RATCHET_ALLOWLIST: Readonly<Record<string, number>> = {};
const MAX_OFFSET_RATCHET_COUNT = 0;

const SKIP_SCAN_DIRS = new Set(["node_modules", "dist", "__tests__", "__repro__", "miniprogram_npm"]);
const SKIP_SCAN_FILES = new Set(["sharedRulesSnippet.ts", "sharedDoudianRules.js", "sharedDoudianCsvParse.js", "sharedPrimitives.ts"]);

async function loadJsLexer(): Promise<{ lexJsTs: (src: string) => { codeNoComments: string } }> {
  const url = pathToFileURL(path.join(ROOT, "scripts/audit/js-lexer.mjs")).href;
  return (await import(url)) as { lexJsTs: (src: string) => { codeNoComments: string } };
}

function walkNonTestSourceFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (SKIP_SCAN_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkNonTestSourceFiles(full));
    } else if (
      (entry.name.endsWith(".ts") || entry.name.endsWith(".js")) &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".test.js") &&
      !entry.name.endsWith(".d.ts") &&
      !SKIP_SCAN_FILES.has(entry.name)
    ) {
      out.push(full);
    }
  }
  return out;
}

let mpHooksRegistered = false;
function ensureMpTsHooks(): void {
  if (mpHooksRegistered) return;
  mpHooksRegistered = true;
  registerHooks({
    resolve(spec, ctx, next) {
      const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
        ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
        : "";
      return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
    },
  });
}

async function collectRatchetViolations(opts: {
  findMatches: (src: string) => string[];
  exemptFiles: ReadonlySet<string>;
  allowlist: Readonly<Record<string, number>>;
  maxTotal: number;
  label: string;
  remediation: string;
}): Promise<string[]> {
  const { lexJsTs } = await loadJsLexer();
  const violations: string[] = [];
  let totalCount = 0;

  for (const relDir of SCAN_DIRS) {
    for (const filePath of walkNonTestSourceFiles(path.join(ROOT, relDir))) {
      const rel = path.relative(ROOT, filePath).split(path.sep).join("/");
      if (opts.exemptFiles.has(rel)) continue;
      const src = lexJsTs(fs.readFileSync(filePath, "utf8")).codeNoComments;
      const matches = opts.findMatches(src);
      if (matches.length === 0) continue;
      totalCount += matches.length;
      const allowed = opts.allowlist[rel] ?? 0;
      if (matches.length > allowed) {
        violations.push(
          `${rel}: found ${matches.length} ${opts.label} (${matches.join(", ")}), ratchet max is ${allowed}; ${opts.remediation}`,
        );
      }
    }
  }

  if (totalCount > opts.maxTotal) {
    violations.push(`Total non-exempt ${opts.label} (${totalCount}) exceeded ratchet cap (${opts.maxTotal})`);
  }

  return violations;
}

test("Business clock guard: no new CST HH:MM literals across all 6 packages outside businessClock.ts, config.ts defaults, and shipDefaults.ts", async () => {
  const { lexJsTs } = await loadJsLexer();
  const findClockLiterals = (src: string): string[] =>
    [...foldSimpleStringConcats(src).matchAll(CST_CLOCK_LITERAL_RE)].map((m) => m[0]);

  assert.deepEqual(
    findClockLiterals(
      lexJsTs('const a = "09:00"; const b = \'9:00\'; const c = `09:00`; const d = "09" + ":00"; // "10:30"\n/* \'11:30\' */').codeNoComments,
    ),
    ['"09:00"', "'9:00'", "`09:00`", '"09:00"'],
  );

  const violations = await collectRatchetViolations({
    findMatches: findClockLiterals,
    exemptFiles: EXEMPT_FILES,
    allowlist: RATCHET_ALLOWLIST,
    maxTotal: MAX_TOTAL_RATCHET_COUNT,
    label: "CST clock literal(s)",
    remediation: "import from @wxtz/shared businessClock.ts instead",
  });
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Business clock guard: no new hardcoded +8h CST millisecond offsets across all 6 packages outside cst.ts/businessClock.ts", async () => {
  const { lexJsTs } = await loadJsLexer();

  for (const sample of [
    "const t = (n: number): number => n + 8 * 3600 * 1000;",
    "const t = (n: number): number => n + 28800000;",
    "const t = (n: number): number => n + 28_800_000;",
    "const t = (n: number): number => n + 28800e3;",
    "const t = (n: number): number => n + 8 * HOUR_MS;",
    "const t = (n: number): number => n + HOUR_MS * 8;",
    "const t = (n: number): number => n + 3600 * 1000 * 8;",
    "const t = (n: number): number => n + 1000 * 60 * 60 * 8;",
    "const t = (n: number): number => n + 1000 * 3600 * 8;",
    "const t = (n: number): number => n + 480 * 60 * 1000;",
    "const t = (n: number): number => n + 60 * 480 * 1000;",
  ]) {
    const stripped = lexJsTs(sample).codeNoComments;
    assert.ok(findCstOffsetMatches(stripped).length >= 1, `findCstOffsetMatches must match ${sample}`);
  }
  assert.deepEqual(
    findCstOffsetMatches(lexJsTs("// n + 8 * 3600 * 1000\n/* n + 28800000 */").codeNoComments),
    [],
  );

  const violations = await collectRatchetViolations({
    findMatches: findCstOffsetMatches,
    exemptFiles: OFFSET_EXEMPT_FILES,
    allowlist: OFFSET_RATCHET_ALLOWLIST,
    maxTotal: MAX_OFFSET_RATCHET_COUNT,
    label: "hardcoded +8h CST offset(s)",
    remediation: "import CST_OFFSET_MS / toCstDate from @wxtz/shared cst.ts instead",
  });
  assert.deepEqual(violations, [], violations.join("\n"));
});

test("Business clock guard: mp-weaver pickup open and standard cutoff constants stay aligned with businessClock.ts", async () => {
  ensureMpTsHooks();
  const formatUrl = pathToFileURL(path.join(ROOT, "packages/mp-weaver/utils/format.ts")).href;
  const mpFormat = (await import(formatUrl)) as {
    PICKUP_OPEN_MINUTE_OF_DAY_CST?: number;
    STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST?: number;
  };
  assert.equal(mpFormat.PICKUP_OPEN_MINUTE_OF_DAY_CST, PICKUP_OPEN_MINUTE_OF_DAY_CST);
  assert.equal(mpFormat.STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST, STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST);
});

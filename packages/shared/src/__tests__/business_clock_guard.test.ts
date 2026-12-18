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
const CST_CLOCK_LITERAL_RE = /["'`](0\d|1\d|2[0-3]):[0-5]\d["'`]/g;
const CST_OFFSET_MATH_RE =
  /\b28_?800(?:_?000|e3|\s*\*\s*(?:1_?000|1e3))\b|\b28\.8e6\b|\b8\s*\*\s*(?:3_?600(?:_?000|e3|\s*\*\s*(?:1_?000|1e3))|60\s*\*\s*60\s*\*\s*(?:1_?000|1e3)|HOUR_MS)\b|\b(?:3_?600(?:_?000|e3|\s*\*\s*(?:1_?000|1e3))|60\s*\*\s*60\s*\*\s*(?:1_?000|1e3)|HOUR_MS)\s*\*\s*8\b/g;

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
// Exact baseline total: 27 (kuaidi100.ts: 4, system.ts: 3, autopilotEngine.ts: 10, server.ts: 2, settingsViews.js: 3, viewHelpers.js: 5).
// Decrements are welcome as call sites migrate; any increase or new unlisted file fails this guard.
const RATCHET_ALLOWLIST: Readonly<Record<string, number>> = {
  "packages/cloud/src/ports/kuaidi100.ts": 4,
  "packages/cloud/src/runtime/routes/system.ts": 3,
  "packages/workstation/src/autopilotEngine.ts": 10,
  "packages/workstation/src/server.ts": 2,
  "packages/admin/src/views/settingsViews.js": 3,
  "packages/admin/src/views/viewHelpers.js": 5,
};
const MAX_TOTAL_RATCHET_COUNT = 27;

const OFFSET_EXEMPT_FILES = new Set([
  "packages/shared/src/cst.ts",
  "packages/shared/src/businessClock.ts",
  "packages/workstation/src/ego/sharedRulesSnippet.ts",
  "packages/admin/src/sharedDoudianRules.js",
]);

// Exact ratchet allowlist for pre-existing hardcoded +8h CST millisecond offsets across all 6 packages.
// Exact baseline total: 15 (measured directly from repo; Wave 4B burns to 0).
const OFFSET_RATCHET_ALLOWLIST: Readonly<Record<string, number>> = {
  "packages/shared/src/doudian/csvParsers.ts": 2,
  "packages/shared/src/doudian/extractors.ts": 1,
  "packages/shared/src/doudian/rulesCore.ts": 2,
  "packages/workstation/src/drivers/openApiDriver.ts": 1,
  "packages/workstation/src/ego/riskForensics.ts": 2,
  "packages/admin/src/douyinCsvParse.js": 2,
  "packages/admin/src/f3b3Core.js": 1,
  "packages/mp-weaver/pages/submit/index.ts": 1,
  "packages/mp-weaver/pages/workbench/index.ts": 1,
  "packages/mp-weaver/utils/format.ts": 2,
};
const MAX_OFFSET_RATCHET_COUNT = 15;

const SKIP_SCAN_DIRS = new Set(["node_modules", "dist", "__tests__", "__repro__", "miniprogram_npm"]);
const SKIP_SCAN_FILES = new Set(["sharedRulesSnippet.ts", "sharedDoudianRules.js"]);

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
  pattern: RegExp;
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
      const matches = [...src.matchAll(opts.pattern)].map((m) => m[0]);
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

  assert.deepEqual(
    [...lexJsTs('const a = "09:00"; const b = \'09:00\'; const c = `09:00`; // "10:30"\n/* \'11:30\' */').codeNoComments.matchAll(CST_CLOCK_LITERAL_RE)].map((m) => m[0]),
    ['"09:00"', "'09:00'", "`09:00`"],
  );

  const violations = await collectRatchetViolations({
    pattern: CST_CLOCK_LITERAL_RE,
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
  ]) {
    const stripped = lexJsTs(sample).codeNoComments;
    assert.ok([...stripped.matchAll(CST_OFFSET_MATH_RE)].length >= 1, `CST_OFFSET_MATH_RE must match ${sample}`);
  }
  assert.deepEqual(
    [...lexJsTs("// n + 8 * 3600 * 1000\n/* n + 28800000 */").codeNoComments.matchAll(CST_OFFSET_MATH_RE)].map((m) => m[0]),
    [],
  );

  const violations = await collectRatchetViolations({
    pattern: CST_OFFSET_MATH_RE,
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

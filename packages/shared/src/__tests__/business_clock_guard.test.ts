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
const CST_CLOCK_LITERAL_RE = /"(0\d|1\d|2[0-3]):[0-5]\d"/g;

const EXEMPT_FILES = new Set([
  "packages/shared/src/businessClock.ts",
  "packages/cloud/src/kit/config.ts",
  "packages/workstation/src/rules/shipDefaults.ts",
]);

// Ratchet allowlist for pre-existing CST HH:MM literals outside businessClock.ts, config.ts defaults, and shipDefaults.ts.
// Exact baseline total: 22 (kuaidi100.ts: 4, system.ts: 3, autopilotEngine.ts: 13, server.ts: 2).
// Decrements are welcome as call sites migrate; any increase or new unlisted file fails this guard.
const RATCHET_ALLOWLIST: Readonly<Record<string, number>> = {
  "packages/cloud/src/ports/kuaidi100.ts": 4,
  "packages/cloud/src/runtime/routes/system.ts": 3,
  "packages/workstation/src/autopilotEngine.ts": 13,
  "packages/workstation/src/server.ts": 2,
};
const MAX_TOTAL_RATCHET_COUNT = 22;

function walkNonTestTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkNonTestTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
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

test("Business clock guard: no new CST HH:MM literals in packages/{cloud,workstation}/src outside businessClock.ts, config.ts defaults, and shipDefaults.ts", () => {
  const scanDirs = [
    path.join(ROOT, "packages/cloud/src"),
    path.join(ROOT, "packages/workstation/src"),
  ];
  const violations: string[] = [];
  let totalCount = 0;

  for (const dir of scanDirs) {
    for (const filePath of walkNonTestTsFiles(dir)) {
      const rel = path.relative(ROOT, filePath).split(path.sep).join("/");
      if (EXEMPT_FILES.has(rel)) continue;
      const src = fs.readFileSync(filePath, "utf8");
      const matches = [...src.matchAll(CST_CLOCK_LITERAL_RE)].map((m) => m[0]);
      if (matches.length === 0) continue;
      totalCount += matches.length;
      const allowed = RATCHET_ALLOWLIST[rel] ?? 0;
      if (matches.length > allowed) {
        violations.push(
          `${rel}: found ${matches.length} CST clock literal(s) (${matches.join(", ")}), ratchet max is ${allowed}; import from @wxtz/shared businessClock.ts instead`,
        );
      }
    }
  }

  if (totalCount > MAX_TOTAL_RATCHET_COUNT) {
    violations.push(
      `Total non-exempt CST clock literals (${totalCount}) exceeded ratchet cap (${MAX_TOTAL_RATCHET_COUNT})`,
    );
  }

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

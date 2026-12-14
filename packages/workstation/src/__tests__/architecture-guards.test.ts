import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHARED_DOUDIAN_RULES_JS } from "../ego/sharedRulesSnippet.ts";
import { DOUDIAN_PICKED_UP_ROW_RE } from "../rules/doudianRiskRules.ts";
import { DEFAULT_PRIMARY_CARRIER } from "../rules/shipDefaults.ts";
import { TASK_POLICIES, type WorkstationTaskKind } from "../taskQueue.ts";

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDE_DIRS = new Set(["__tests__", "__repro__", "node_modules", "dist"]);

function walkProdTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkProdTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

void test("Workstation architecture guard: in-page PICKED_UP_RE stays identical to single-source DOUDIAN_PICKED_UP_ROW_RE", () => {
  const egoDriverSrc = fs.readFileSync(path.join(SRC_DIR, "egoDriver.ts"), "utf8");
  const m = egoDriverSrc.match(/const PICKED_UP_RE\s*=\s*(\/[^/\n]+\/);/);
  assert.ok(m?.[1], "Expected literal in-page PICKED_UP_RE inside egoDriver.ts");
  const inPageSource = m[1].slice(1, -1);
  assert.equal(
    inPageSource,
    DOUDIAN_PICKED_UP_ROW_RE.source,
    "In-page PICKED_UP_RE drifted from rules/doudianRiskRules.ts DOUDIAN_PICKED_UP_ROW_RE",
  );
});

void test("Workstation architecture guard: SHARED_DOUDIAN_RULES_JS embeds content-hash __version check", () => {
  assert.match(SHARED_DOUDIAN_RULES_JS, /const _rv = "[0-9a-f]{12}";/);
  assert.match(SHARED_DOUDIAN_RULES_JS, /globalThis\[_rk\]\.__version === _rv/);
  assert.match(SHARED_DOUDIAN_RULES_JS, /__version:\s*_rv/);
});

void test("Workstation architecture guard: TASK_POLICIES covers every WorkstationTaskKind and locks create_product non-retryable", () => {
  const expectedKinds: readonly WorkstationTaskKind[] = [
    "sync_orders",
    "sync_stock",
    "dispatch",
    "reconcile",
    "address_sync",
    "create_product",
  ];
  assert.deepEqual(Object.keys(TASK_POLICIES).sort(), [...expectedKinds].sort());
  assert.equal(TASK_POLICIES.create_product.retryable, false);
  assert.equal(TASK_POLICIES.create_product.defaultMaxAttempts, 1);
  assert.equal(TASK_POLICIES.create_product.onCrash, "dead_letter");
  assert.equal(TASK_POLICIES.dispatch.onCrash, "reconcile_first");
  assert.ok((TASK_POLICIES.dispatch.confirmationTtlMs ?? 0) > 0);
});

void test("Workstation architecture guard: exportCenterDriver never falls back to tasks[0]/arr[0]/list[0]/task_list[0] in status pollers or task creation", () => {
  const src = fs.readFileSync(path.join(SRC_DIR, "ego/exportCenterDriver.ts"), "utf8");
  assert.equal(/RESUME_TASK_ID\s*\?\s*null\s*:\s*(?:tasks|arr|list)\[0\]/.test(src), false);
  assert.equal(/taskId\s*\?\s*\([^)]+\|\|\s*null\)\s*:\s*\(list\[0\]/.test(src), false);
  assert.equal(/\.find\([^)]+\)\s*\|\|\s*(?:tasks|arr|list)\[0\]/.test(src), false);
  assert.equal(/task_list[^;\n]*\[0\]/.test(src), false, "exportCenterDriver must never fall back to task_list[0]");
  assert.equal(src.includes("/order/torder/exportHistory?"), false, "orders export must never fall back to /order/torder/exportHistory");
});

void test("Workstation architecture guard: default carrier literal is centralized in rules/shipDefaults.ts", () => {
  assert.equal(DEFAULT_PRIMARY_CARRIER, "韵达快递");
  const violations: string[] = [];
  for (const abs of walkProdTsFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, abs).replace(/\\/g, "/");
    if (rel === "rules/shipDefaults.ts") continue;
    const src = fs.readFileSync(abs, "utf8");
    if (src.includes(`"${DEFAULT_PRIMARY_CARRIER}"`)) {
      violations.push(`${rel}: use DEFAULT_PRIMARY_CARRIER from rules/shipDefaults.ts instead of literal "${DEFAULT_PRIMARY_CARRIER}"`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

void test("Workstation architecture guard: server.ts task executor enforces exhaustive never check on task.kind", () => {
  const serverSrc = fs.readFileSync(path.join(SRC_DIR, "server.ts"), "utf8");
  assert.match(serverSrc, /switch\s*\(\s*task\.kind\s*\)/);
  assert.match(serverSrc, /const\s+_exhaustive:\s*never\s*=\s*task\.kind/);
});

type WorkstationRatchetModule = {
  checkRatchet: (opts?: { packages?: readonly string[]; checkR6?: boolean }) => {
    ok: boolean;
    violations: string[];
  };
};

async function loadWorkstationRatchet(): Promise<WorkstationRatchetModule> {
  const rootDir = path.resolve(SRC_DIR, "../../..");
  const url = pathToFileURL(path.join(rootDir, "scripts/audit/ratchet.mjs")).href;
  return (await import(url)) as WorkstationRatchetModule;
}

void test("Workstation ratchet guard: swallowed-error count stays <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: false });
  const swallowedViolations = res.violations.filter((v) => v.startsWith("swallowedErrors."));
  assert.deepEqual(swallowedViolations, [], swallowedViolations.join("\n"));
});

void test("Workstation ratchet guard: watched file line counts and 1200-line ceiling stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: false });
  const lineViolations = res.violations.filter(
    (v) => v.startsWith("watchedFileLines[") || v.startsWith("maxFileLines[") || v.startsWith("fileLineAllowlist["),
  );
  assert.deepEqual(lineViolations, [], lineViolations.join("\n"));
});

void test("Workstation ratchet guard: R6 class bans stay <= scripts/audit/ratchet-baseline.json", async () => {
  const { checkRatchet } = await loadWorkstationRatchet();
  const res = checkRatchet({ packages: ["workstation"], checkR6: true });
  const r6Violations = res.violations.filter((v) => v.startsWith("r6ClassBans."));
  assert.deepEqual(r6Violations, [], r6Violations.join("\n"));
});

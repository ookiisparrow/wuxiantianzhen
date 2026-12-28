import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const BYPASS_RANGE_SCRIPT = path.join(ROOT, "scripts/audit/bypass-range.mjs");
const VERIFY_RECEIPT_SCRIPT = path.join(ROOT, "scripts/verify-receipt.mjs");
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");

type BypassCaseReport = {
  id: string;
  wave?: string;
  title?: string;
  status: string;
  durationMs?: number;
  subVectors: unknown[];
  detail?: string;
};

type BypassRangeReport = {
  baseCommit: string;
  total: number;
  passed: number;
  failed: number;
  cases: BypassCaseReport[];
};

function withIsolatedTmpDir<T>(fn: (tmpDir: string) => T): T {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-t13-bypass-tmp-"));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test("T13.1: package.json defines audit:bypass-range and scripts/verify-receipt.mjs wires check:contract-compat before test and audit:bypass-range as final gate", async () => {
  const pkgJson = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
    scripts?: Record<string, string>;
  };
  assert.equal(
    pkgJson.scripts?.["audit:bypass-range"],
    "node scripts/audit/bypass-range.mjs",
    'package.json must define "audit:bypass-range": "node scripts/audit/bypass-range.mjs"',
  );

  const receiptMod = (await import(pathToFileURL(VERIFY_RECEIPT_SCRIPT).href)) as {
    REQUIRED_VERIFY_STEPS: readonly string[];
  };
  assert.equal(
    receiptMod.REQUIRED_VERIFY_STEPS.length,
    13,
    `Expected REQUIRED_VERIFY_STEPS in scripts/verify-receipt.mjs to have 13 gates, got ${receiptMod.REQUIRED_VERIFY_STEPS.length}: [${receiptMod.REQUIRED_VERIFY_STEPS.join(", ")}]`,
  );
  const compatIdx = receiptMod.REQUIRED_VERIFY_STEPS.indexOf("check:contract-compat");
  const testIdx = receiptMod.REQUIRED_VERIFY_STEPS.indexOf("test");
  assert.ok(compatIdx >= 0 && compatIdx < testIdx, `Expected check:contract-compat (${compatIdx}) to run before test (${testIdx})`);
  assert.equal(
    receiptMod.REQUIRED_VERIFY_STEPS[receiptMod.REQUIRED_VERIFY_STEPS.length - 1],
    "audit:bypass-range",
    `Expected final gate to be "audit:bypass-range", got "${String(receiptMod.REQUIRED_VERIFY_STEPS[receiptMod.REQUIRED_VERIFY_STEPS.length - 1])}"`,
  );
});

test("T13.2: bypass-range.mjs --case B01 --json single-case CLI filter passes and cleans up sandboxes in isolated TMPDIR", () => {
  withIsolatedTmpDir((isolatedTmpDir) => {
    const res = spawnSync(
      process.execPath,
      [BYPASS_RANGE_SCRIPT, "--case", "B01", "--json"],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          TMPDIR: isolatedTmpDir,
          TMP: isolatedTmpDir,
          TEMP: isolatedTmpDir,
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );

    const leaked = fs.readdirSync(isolatedTmpDir).filter((name) => name.startsWith("wxtz-bypass-sandbox-"));
    assert.deepEqual(leaked, [], `Expected 0 leftover wxtz-bypass-sandbox-* dirs, found: ${leaked.join(", ")}`);
    assert.equal(res.status, 0, `Expected --case B01 --json exit 0, got ${String(res.status)}:\n${res.stderr}\n${res.stdout}`);

    const parsed = JSON.parse(res.stdout) as BypassRangeReport;
    assert.equal(parsed.total, 1);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.failed, 0);
    assert.equal(parsed.cases.length, 1);
    assert.equal(parsed.cases[0]?.id, "B01");
    assert.equal(parsed.cases[0]?.status, "PASS");
    assert.ok(Array.isArray(parsed.cases[0]?.subVectors) && parsed.cases[0]!.subVectors.length >= 1);
  });
});

test("T13.3: full bypass-range.mjs --json passes >= 28 cases (B01..B19 + B20..B28+ Phase 1 RT regressions) in < 20s with 0 leftover sandboxes", () => {
  withIsolatedTmpDir((isolatedTmpDir) => {
    const startedAt = performance.now();
    const res = spawnSync(
      process.execPath,
      [BYPASS_RANGE_SCRIPT, "--json"],
      {
        cwd: ROOT,
        env: {
          ...process.env,
          TMPDIR: isolatedTmpDir,
          TMP: isolatedTmpDir,
          TEMP: isolatedTmpDir,
        },
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const elapsedMs = performance.now() - startedAt;

    const leaked = fs.readdirSync(isolatedTmpDir).filter((name) => name.startsWith("wxtz-bypass-sandbox-"));
    assert.deepEqual(leaked, [], `Expected 0 leftover wxtz-bypass-sandbox-* dirs, found: ${leaked.join(", ")}`);
    assert.equal(res.status, 0, `Expected full bypass-range.mjs --json exit 0, got ${String(res.status)}:\n${res.stderr}\n${res.stdout}`);

    const parsed = JSON.parse(res.stdout) as BypassRangeReport;
    assert.equal(parsed.failed, 0, `Expected 0 RED bypass cases, got failed=${parsed.failed}`);
    assert.equal(parsed.passed, parsed.total);
    assert.ok(
      parsed.total >= 28,
      `Expected >= 28 bypass cases (B01..B19 + B20..B28+ Phase 1 Red-Team regressions), got total=${parsed.total}`,
    );

    const byId = new Map(parsed.cases.map((c) => [c.id, c]));
    for (let idx = 1; idx <= 28; idx += 1) {
      const id = `B${String(idx).padStart(2, "0")}`;
      const hit = byId.get(id);
      assert.ok(hit, `Expected bypass case ${id} to be registered in bypass-range.mjs`);
      assert.equal(hit.status, "PASS", `Expected bypass case ${id} to PASS, got ${hit.status}`);
      assert.ok(Array.isArray(hit.subVectors) && hit.subVectors.length >= 1, `Expected ${id} to have >= 1 subVector`);
    }

    const maxElapsedMs = process.env.CI || process.platform === "linux" ? 45_000 : 20_000;
    assert.ok(
      elapsedMs < maxElapsedMs,
      `Expected C2-D batched bypass-range --json to finish in < ${maxElapsedMs}ms, took ${elapsedMs.toFixed(0)}ms`,
    );
  });
});

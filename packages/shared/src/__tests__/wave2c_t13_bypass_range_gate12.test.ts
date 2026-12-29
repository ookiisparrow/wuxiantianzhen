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
  mode?: string;
  baseCommit: string;
  total: number;
  passed?: number;
  failed?: number;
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
    14,
    `Expected REQUIRED_VERIFY_STEPS in scripts/verify-receipt.mjs to have 14 gates, got ${receiptMod.REQUIRED_VERIFY_STEPS.length}: [${receiptMod.REQUIRED_VERIFY_STEPS.join(", ")}]`,
  );
  const compatIdx = receiptMod.REQUIRED_VERIFY_STEPS.indexOf("check:contract-compat");
  const testIdx = receiptMod.REQUIRED_VERIFY_STEPS.indexOf("test");
  const bpIdx = receiptMod.REQUIRED_VERIFY_STEPS.indexOf("test:blueprint");
  assert.ok(compatIdx >= 0 && compatIdx < testIdx, `Expected check:contract-compat (${compatIdx}) to run before test (${testIdx})`);
  assert.ok(
    bpIdx > testIdx && bpIdx < receiptMod.REQUIRED_VERIFY_STEPS.length - 1,
    `Expected test:blueprint (${bpIdx}) after test (${testIdx}) and before final audit:bypass-range`,
  );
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

test("T13.3: bypass-range.mjs --list-cases --json audits >= 28 registered cases (B01..B28+) with 0 sandboxes and targeted --case B28 passes cleanly", () => {
  withIsolatedTmpDir((isolatedTmpDir) => {
    const childEnv = {
      ...process.env,
      TMPDIR: isolatedTmpDir,
      TMP: isolatedTmpDir,
      TEMP: isolatedTmpDir,
    };
    const listStartedAt = performance.now();
    const listRes = spawnSync(
      process.execPath,
      [BYPASS_RANGE_SCRIPT, "--list-cases", "--json"],
      {
        cwd: ROOT,
        env: childEnv,
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    const listElapsedMs = performance.now() - listStartedAt;

    const leakedAfterList = fs.readdirSync(isolatedTmpDir).filter((name) => name.startsWith("wxtz-bypass-sandbox-"));
    assert.deepEqual(leakedAfterList, [], `Expected 0 wxtz-bypass-sandbox-* dirs during --list-cases, found: ${leakedAfterList.join(", ")}`);
    assert.equal(listRes.status, 0, `Expected --list-cases --json exit 0, got ${String(listRes.status)}:\n${listRes.stderr}\n${listRes.stdout}`);

    const parsed = JSON.parse(listRes.stdout) as BypassRangeReport;
    assert.equal(parsed.mode, "list-cases");
    assert.ok(
      parsed.total >= 28,
      `Expected >= 28 bypass cases (B01..B19 + B20..B28+ Phase 1 Red-Team regressions), got total=${parsed.total}`,
    );

    const byId = new Map(parsed.cases.map((c) => [c.id, c]));
    for (let idx = 1; idx <= 28; idx += 1) {
      const id = `B${String(idx).padStart(2, "0")}`;
      const hit = byId.get(id);
      assert.ok(hit, `Expected bypass case ${id} to be registered in bypass-range.mjs`);
      assert.equal(hit.status, "REGISTERED", `Expected bypass case ${id} status REGISTERED, got ${hit.status}`);
      assert.ok(Array.isArray(hit.subVectors) && hit.subVectors.length >= 1, `Expected ${id} to have >= 1 subVector`);
    }

    const maxListElapsedMs = process.env.CI || process.platform === "linux" ? 3_000 : 1_000;
    assert.ok(
      listElapsedMs < maxListElapsedMs,
      `Expected zero-sandbox bypass-range --list-cases --json to finish in < ${maxListElapsedMs}ms, took ${listElapsedMs.toFixed(0)}ms`,
    );

    const execRes = spawnSync(
      process.execPath,
      [BYPASS_RANGE_SCRIPT, "--case", "B28", "--json"],
      {
        cwd: ROOT,
        env: childEnv,
        encoding: "utf8",
        timeout: 60_000,
      },
    );
    const leakedAfterExec = fs.readdirSync(isolatedTmpDir).filter((name) => name.startsWith("wxtz-bypass-sandbox-"));
    assert.deepEqual(leakedAfterExec, [], `Expected 0 leftover wxtz-bypass-sandbox-* dirs after --case B28, found: ${leakedAfterExec.join(", ")}`);
    assert.equal(execRes.status, 0, `Expected --case B28 --json exit 0, got ${String(execRes.status)}:\n${execRes.stderr}\n${execRes.stdout}`);

    const execParsed = JSON.parse(execRes.stdout) as BypassRangeReport;
    assert.equal(execParsed.total, 1);
    assert.equal(execParsed.passed, 1);
    assert.equal(execParsed.failed, 0);
    assert.equal(execParsed.cases[0]?.id, "B28");
    assert.equal(execParsed.cases[0]?.status, "PASS");
    assert.ok(Array.isArray(execParsed.cases[0]?.subVectors) && execParsed.cases[0]!.subVectors.length >= 4);
  });
});

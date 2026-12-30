import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const CONFORMANCE_REL_PATH = "packages/workstation/src/__tests__/stateful_wal_crash_conformance.test.ts";
const CONFORMANCE_ABS_PATH = path.join(ROOT, CONFORMANCE_REL_PATH);
const PACKAGE_JSON_PATH = path.join(ROOT, "package.json");
const LEXER_PATH = path.join(ROOT, "scripts/audit/js-lexer.mjs");

type JsLexerModule = {
  lexJsTs: (src: string) => {
    codeNoComments: string;
    codeOnly: string;
  };
};

async function loadLexer(): Promise<JsLexerModule> {
  return (await import(pathToFileURL(LEXER_PATH).href)) as JsLexerModule;
}

test("T14.1: stateful_wal_crash_conformance.test.ts exists and is wired into package.json test:fuzz with default FC_NUM_RUNS=500", () => {
  assert.equal(
    fs.existsSync(CONFORMANCE_ABS_PATH),
    true,
    `Expected ${CONFORMANCE_REL_PATH} to exist`,
  );

  const pkgJson = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
    scripts?: Record<string, string>;
  };
  const fuzzScript = pkgJson.scripts?.["test:fuzz"] ?? "";
  assert.match(
    fuzzScript,
    /\bFC_NUM_RUNS=\$\{FC_NUM_RUNS:-500\}/,
    `Expected package.json test:fuzz to default FC_NUM_RUNS to 500 while honoring caller override, got: ${fuzzScript}`,
  );
  assert.ok(
    fuzzScript.includes(CONFORMANCE_REL_PATH),
    `Expected package.json test:fuzz to include ${CONFORMANCE_REL_PATH}, got: ${fuzzScript}`,
  );
});

test("T14.2: stateful_wal_crash_conformance.test.ts drives real workstation + cloud production modules via fast-check across all 5 required command families", async () => {
  assert.equal(fs.existsSync(CONFORMANCE_ABS_PATH), true, `Missing ${CONFORMANCE_REL_PATH}`);
  const { lexJsTs } = await loadLexer();
  const rawSrc = fs.readFileSync(CONFORMANCE_ABS_PATH, "utf8");
  const { codeNoComments, codeOnly } = lexJsTs(rawSrc);

  assert.match(codeNoComments, /from\s+["']fast-check["']/, "Must import fast-check");
  assert.match(codeOnly, /\bfc\s*\.\s*commands\s*\(/, "Must construct command sequences via fc.commands(...)");
  assert.match(codeOnly, /\bfc\s*\.\s*asyncModelRun\s*\(/, "Must execute stateful runs via fc.asyncModelRun(...)");
  assert.match(codeNoComments, /FC_NUM_RUNS/, "Must read FC_NUM_RUNS so npm run test:fuzz scales runs to 500");

  for (const requiredProdToken of [
    "DoudianEgoCdpDriver",
    "reconcilePendingDispatchWal",
    "executeAutoReshipTasks",
    "loadDispatchCheckpoints",
    "saveDispatchCheckpoints",
    "dispatchReship.kernel",
    "bookingOutcome",
    "InMemoryDb",
    "dispatchCloudAction",
    "assertWorldInvariants",
  ]) {
    assert.ok(
      codeNoComments.includes(requiredProdToken),
      `Expected ${CONFORMANCE_REL_PATH} to import/drive real production symbol or module "${requiredProdToken}"`,
    );
  }

  assert.match(
    codeNoComments,
    /["']submitting["']/,
    "Command family 1: must exercise mid-booking 'submitting' WAL crash state on disk",
  );
  assert.match(
    codeNoComments,
    /["']pending_waybill_upload["']/,
    "Command family 1: must exercise 'pending_waybill_upload' WAL crash state on disk",
  );
  assert.match(
    codeNoComments,
    /\bambiguous\b/,
    "Command family 2: must exercise ambiguous booking outcome / timeout WAL preservation",
  );
  assert.match(
    codeNoComments,
    /\bcircuit_open\b/,
    "Command family 3: must exercise circuit_open / risk-pause fault injection",
  );
  assert.ok(
    /CAPTCHA_REQUIRED|AUTH_EXPIRED|riskPaused/.test(codeNoComments),
    "Command family 3: must exercise risk-pause / CAPTCHA_REQUIRED / AUTH_EXPIRED fault injection",
  );
  assert.ok(
    /admin\.importDouyinLogistics|reconcileParcelsAndBills/.test(codeNoComments)
      && /admin\.commitDouyinCsv/.test(codeNoComments),
    "Command family 4: must exercise out-of-order Doudian logistics and refund CSV imports",
  );
  assert.ok(
    /cancelScheduledPickup|admin\.confirmDouyinPickupCancelled/.test(codeNoComments),
    "Command family 4: must exercise auto-cancel pickup alongside auto-reship",
  );

  for (const tlaInvariantName of ["NoSilentLiveBooking", "AtMostOneLiveBooking", "TypeOK"]) {
    assert.ok(
      rawSrc.includes(tlaInvariantName),
      `Command family 5: must validate TLA+ DispatchReship invariant/transition property ${tlaInvariantName}`,
    );
  }
  assert.ok(
    /(?:validate|assert|check|verify)\w*Transition|\bprevState\b|\bbeforeState\b|\bprevSnap\b/.test(codeNoComments),
    "Command family 5: must execute an explicit (s, s') pre/post transition-edge validator across command steps",
  );
});

test("T14.3: stateful_wal_crash_conformance.test.ts executes cleanly under FC_NUM_RUNS=3 smoke check in < 15s", () => {
  assert.equal(fs.existsSync(CONFORMANCE_ABS_PATH), true, `Missing ${CONFORMANCE_REL_PATH}`);
  const childEnv: NodeJS.ProcessEnv = { ...process.env, FC_NUM_RUNS: "3" };
  delete childEnv.NODE_TEST_CONTEXT;

  const startedAt = performance.now();
  const res = spawnSync(
    process.execPath,
    ["--test", "--test-reporter=tap", CONFORMANCE_ABS_PATH],
    {
      cwd: ROOT,
      env: childEnv,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const elapsedMs = performance.now() - startedAt;
  const output = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;

  assert.equal(
    res.status,
    0,
    `Expected ${CONFORMANCE_REL_PATH} with FC_NUM_RUNS=3 to exit 0, got ${String(res.status)}:\n${output}`,
  );
  assert.match(output, /^#\s+fail\s+0\s*$/m, `Expected 0 failing tests in TAP output:\n${output}`);
  assert.match(output, /^#\s+skipped\s+0\s*$/m, `Expected 0 skipped tests in TAP output:\n${output}`);
  assert.match(output, /^#\s+cancelled\s+0\s*$/m, `Expected 0 cancelled tests in TAP output:\n${output}`);
  const maxElapsedMs = process.env.CI ? 28_000 : 15_000;
  assert.ok(
    elapsedMs < maxElapsedMs,
    `Expected FC_NUM_RUNS=3 smoke run of ${CONFORMANCE_REL_PATH} to finish in < ${maxElapsedMs}ms, took ${elapsedMs.toFixed(0)}ms`,
  );
});

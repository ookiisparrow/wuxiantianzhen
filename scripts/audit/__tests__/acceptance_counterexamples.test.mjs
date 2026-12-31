import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildSyntheticAcceptanceFixture,
  runAllCounterexampleProbes,
} from "../../acceptance/counterexamples.ts";
import {
  MILESTONE_RECEIPTS_REL_DIR,
  computeReceiptDigest,
  evaluateAllScenarios,
  milestoneReceiptPath,
  validateReceiptIntegrity,
  verifyCommittedReceipts,
  verifyRunArtifacts,
} from "../../acceptance/receipt.ts";
import { assertZeroPiiLeaks, scanTextForPiiLeaks } from "../../acceptance/redaction.ts";
import { computeWatchedTreeState } from "../../acceptance/treeHash.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function makeMinimalValidReceipt(repoRoot, scenarioId = "P0-single-order") {
  const tree = computeWatchedTreeState(repoRoot);
  const steps = Array.from({ length: 12 }, (_, idx) => ({
    stepId: `${idx + 1}　步骤`,
    verdict: "passed",
    evidenceFiles: [`0${idx + 1}.json`],
  }));
  const unsigned = {
    schemaVersion: 1,
    scenarioId,
    receiptKind: "milestone",
    runId: "synthetic-run-01",
    runnerVersion: "v2.2-receipt",
    outcome: "passed",
    failureClass: null,
    firstBreakpoint: null,
    lastPassedStep: "12　步骤",
    recordedAtUtc: "2026-12-31T14:00:00.000Z",
    recordedAtCst: "2026-12-31 22:00:00.000",
    gitHead: tree.gitHead,
    shortCommit: tree.shortCommit,
    watchedWorktreeClean: true,
    watchedTreeHash: tree.watchedTreeHash,
    packageTreeHashes: tree.packageTreeHashes,
    validatorDigest: tree.validatorDigest,
    orderRef: {
      externalOrderId: "6926123287248621582",
      orderId: "ord_syn_01",
      packageId: "pkg_syn_01",
      settlementBatchId: "batch_20270114",
    },
    steps,
    financialSummary: {
      orderPaidFen: 5800,
      yarnAccrualFen: 400,
      freightNetFen: 350,
      craftFeeFen: 2800,
      settledPaidFen: 2800,
      returnedRetainedFen: 6000,
      ledgerTotalDebitFen: 16150,
      ledgerTotalCreditFen: 16150,
      reconcileOk: true,
    },
    policyAssumptions: ["14-day-payout-cadence:ops-schedule-not-backend-hard-lock"],
    scopeBoundaries: ["no-doudian-58yuan-platform-settlement-or-commission-reconcile"],
    evidenceDigests: {
      "db-snapshot-final.json": { sha256: "a".repeat(64), bytes: 1024 },
    },
    redactionAudit: {
      scannedFiles: 1,
      piiLeakCount: 0,
      allowedOrderIds: ["6926123287248621582"],
    },
    validatorProof: {
      mode: "redacted_artifact_replay",
      checksPassed: ["redaction_zero_pii", "double_entry_ledger_and_partial_return"],
      bankNegativeControlsRejected: 5,
      consoleProbesVerified: ["[PROBE_1]", "[PROBE_2]"],
    },
  };
  return { ...unsigned, receiptDigest: computeReceiptDigest(unsigned) };
}

test("all 49 acceptance validator counterexample probes pass on synthetic in-memory fixture", () => {
  const fixture = buildSyntheticAcceptanceFixture();
  const report = runAllCounterexampleProbes(fixture);
  assert.equal(report.ok, true);
  assert.equal(report.source, "synthetic-in-memory");
  assert.equal(report.totalProbes, 49);
  assert.equal(report.negativeRejected, 39);
  assert.equal(report.positiveAccepted, 10);
  assert.equal(report.negativeRejected + report.positiveAccepted, report.totalProbes);
  assert.equal(report.probes.balancedFreightDelta1Fen?.actual, "rejected");
  assert.equal(report.probes.swappedTwoPayeeCardsInCsv?.actual, "rejected");
  assert.equal(report.probes.wrongTargetCardSameLast4InCsv?.actual, "rejected");
  assert.equal(report.probes.sameDayOtherBatchInMemoCsv?.actual, "rejected");
  assert.equal(report.probes.missingStep10ZeroSignAuditBeforePositiveSign?.actual, "rejected");
  assert.equal(report.probes.mockedExitReviewerModal?.actual, "rejected");
});

test("receipt anti-forgery rejects tampered digest, missing P0 steps, and forged summary.json", async () => {
  const valid = makeMinimalValidReceipt(REPO_ROOT);
  const parsed = validateReceiptIntegrity(valid, "valid-receipt");
  assert.equal(parsed.receiptDigest, valid.receiptDigest);

  const tamperedDigest = { ...structuredClone(valid), runId: "forged-run-99" };
  assert.throws(() => validateReceiptIntegrity(tamperedDigest, "tampered"), /receiptDigest mismatch/);

  const missingStepUnsigned = { ...structuredClone(valid), steps: valid.steps.slice(0, 11) };
  delete missingStepUnsigned.receiptDigest;
  const missingStep = { ...missingStepUnsigned, receiptDigest: computeReceiptDigest(missingStepUnsigned) };
  assert.throws(() => validateReceiptIntegrity(missingStep, "short-steps"), /requires 12 steps/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-forged-run-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "summary.json"),
      JSON.stringify({
        ok: true,
        externalOrderId: "6926123287248621582",
        chain: { orderId: "ord_1", packageId: "pkg_1", weaverId: "usr_1", settlementBatchId: "batch_20270114" },
      }),
      "utf8",
    );
    await assert.rejects(
      () => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpDir }),
      /Missing required P0 artifact/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("zero-PII redaction audit blocks unmasked cards, phones including wx_phone_, and JWT tokens", () => {
  const allowed = ["6926123287248621582"];
  const shaWithDigits = `${"a".repeat(20)}13812001001${"b".repeat(33)}`;
  assertZeroPiiLeaks(`{"order":"6926123287248621582","card":"621483******7761","phone":"138****1001","sha":"${shaWithDigits}"}`, "clean.json", allowed);

  const cardLeaks = scanTextForPiiLeaks('{"card":"6214830099887761"}', "card.json", allowed);
  assert.ok(cardLeaks.some((l) => l.kind === "known_card"));

  const phoneLeaks = scanTextForPiiLeaks('{"phoneCode":"wx_phone_13812001001"}', "phone.json", allowed);
  assert.ok(phoneLeaks.some((l) => l.kind === "mobile_phone"));

  const jwtLeaks = scanTextForPiiLeaks('{"auth":"Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdefghij123456"}', "jwt.json", allowed);
  assert.ok(jwtLeaks.some((l) => l.kind === "secret_token"));
});

test("watched-tree staleness keeps docs verified and flips stale on core runtime or validator edits", () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-stale-"));
  const git = (args) => execFileSync("git", args, { cwd: tmpRepo, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@wxtz.local"]);
    git(["config", "user.name", "wxtz-test"]);

    const seedFiles = [
      "packages/shared/src/index.ts",
      "packages/cloud/src/index.ts",
      "packages/workstation/src/index.ts",
      "packages/admin/src/index.js",
      "packages/mp-weaver/app.ts",
      "scripts/acceptance/types.ts",
      "scripts/acceptance/redaction.ts",
      "scripts/acceptance/validators.ts",
      "scripts/acceptance/financeValidators.ts",
      "scripts/acceptance/receipt.ts",
      "docs/16-plan.md",
    ];
    for (const rel of seedFiles) {
      const abs = path.join(tmpRepo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `// seed ${rel}\nexport const v = 1;\n`, "utf8");
    }
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: seed"]);

    const receipt = makeMinimalValidReceipt(tmpRepo, "P0-single-order");
    const mPath = milestoneReceiptPath(tmpRepo, "P0-single-order");
    fs.mkdirSync(path.dirname(mPath), { recursive: true });
    fs.writeFileSync(mPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    git(["add", MILESTONE_RECEIPTS_REL_DIR]);
    git(["commit", "-q", "-m", "docs: add milestone receipt"]);

    const afterReceiptCommit = evaluateAllScenarios(tmpRepo);
    assert.equal(afterReceiptCommit.scenarios[0]?.status, "verified");

    fs.writeFileSync(path.join(tmpRepo, "docs/16-plan.md"), "# updated doc\n", "utf8");
    const afterDocEdit = evaluateAllScenarios(tmpRepo);
    assert.equal(afterDocEdit.scenarios[0]?.status, "verified");

    fs.writeFileSync(path.join(tmpRepo, "packages/cloud/src/index.ts"), "export const v = 2;\n", "utf8");
    const afterCoreEdit = evaluateAllScenarios(tmpRepo);
    assert.equal(afterCoreEdit.liveState.watchedWorktreeClean, false);
    assert.equal(afterCoreEdit.scenarios[0]?.status, "stale");
    assert.deepEqual(afterCoreEdit.scenarios[0]?.changedPackages, ["packages/cloud/src"]);

    git(["checkout", "--", "packages/cloud/src/index.ts"]);
    fs.writeFileSync(path.join(tmpRepo, "scripts/acceptance/validators.ts"), "export const v = 99;\n", "utf8");
    const afterValidatorEdit = evaluateAllScenarios(tmpRepo);
    assert.equal(afterValidatorEdit.scenarios[0]?.status, "stale");
    assert.equal(afterValidatorEdit.scenarios[0]?.validatorChanged, true);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test("committed milestone receipts under docs/review/acceptance-receipts pass integrity and zero-PII checks", () => {
  const verified = verifyCommittedReceipts(REPO_ROOT);
  assert.ok(verified.checked >= 1, "Expected at least 1 committed milestone receipt (P0-single-order.json)");
  assert.ok(
    verified.receipts.some((r) => r.scenarioId === "P0-single-order" && r.outcome === "passed"),
    "Expected committed passing milestone receipt for P0-single-order",
  );
});

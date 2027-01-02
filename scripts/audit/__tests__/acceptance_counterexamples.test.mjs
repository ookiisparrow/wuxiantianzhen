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
import * as financeValidators from "../../acceptance/financeValidators.ts";
import * as acceptanceValidators from "../../acceptance/validators.ts";
import { parseCsvText } from "../../sim/_lib/cloudSim.ts";
import { validateP1ReassignArtifacts } from "../../acceptance/p1ReassignValidators.ts";
import {
  MILESTONE_RECEIPTS_REL_DIR,
  computeReceiptDigest,
  evaluateAllScenarios,
  evaluateScenarioStatus,
  localReceiptPath,
  milestoneReceiptPath,
  recordRunFromDirectory,
  validateReceiptIntegrity,
  verifyCommittedReceipts,
  verifyRunArtifacts,
} from "../../acceptance/receipt.ts";
import {
  assertZeroPiiLeaks,
  auditDirectoryRedaction,
  canonicalJson,
  makeSolidPng,
  redactText,
  scanTextForPiiLeaks,
  sha256Hex,
} from "../../acceptance/redaction.ts";
import {
  PRIMARY_BRANCH_BY_SCENARIO,
  assertBundleCrossSnapshotProvenanceAndOwnership,
  getScenarioEvidenceContract,
} from "../../acceptance/stepContracts.ts";
import { computeWatchedTreeState } from "../../acceptance/treeHash.ts";
import { ADDITIONAL_TEST_CARDS, VALIDATOR_HASH_FILES } from "../../acceptance/types.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function makeMinimalValidReceipt(repoRoot, scenarioId = "P0-single-order", overrides = {}) {
  const tree = computeWatchedTreeState(repoRoot);
  const contract = getScenarioEvidenceContract(scenarioId);
  const stepCount = contract ? contract.stepCount : scenarioId === "P0-single-order" ? 12 : scenarioId === "P1-05-yarn-claim" ? 11 : scenarioId === "P2-stability-soak" ? 6 : 10;
  const steps = Array.from({ length: stepCount }, (_, idx) => {
    const req = contract ? contract.requiredStepEvidence[idx] ?? [] : [];
    return {
      stepId: `${idx + 1}　步骤`,
      verdict: "passed",
      evidenceFiles: [...req, `0${idx + 1}.json`],
    };
  });
  const allFiles = new Set(["db-snapshot-final.json"]);
  for (const s of steps) {
    for (const ef of s.evidenceFiles) allFiles.add(ef);
  }
  if (contract) {
    for (const bf of contract.requiredBundleFiles) allFiles.add(bf);
  }
  const evidenceDigests = Object.fromEntries(
    [...allFiles].map((f) => [f, { sha256: f === "db-snapshot-final.json" ? "a".repeat(64) : "b".repeat(64), bytes: 1024 }]),
  );
  const unsigned = {
    schemaVersion: 1,
    scenarioId,
    receiptKind: "milestone",
    runId: "synthetic-run-01",
    runnerVersion: "v2.2-receipt",
    outcome: "passed",
    failureClass: null,
    firstBreakpoint: null,
    lastPassedStep: `${stepCount}　步骤`,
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
    evidenceDigests,
    redactionAudit: {
      scannedFiles: Object.keys(evidenceDigests).length,
      piiLeakCount: 0,
      allowedOrderIds: ["6926123287248621582"],
    },
    validatorProof: {
      mode: "redacted_artifact_replay",
      checksPassed: ["redaction_zero_pii", "double_entry_ledger_and_partial_return"],
      bankNegativeControlsRejected: 5,
      consoleProbesVerified: ["[PROBE_1]", "[PROBE_2]"],
    },
    ...overrides,
  };
  return { ...unsigned, receiptDigest: computeReceiptDigest(unsigned) };
}

test("all 54 acceptance validator counterexample probes pass on synthetic in-memory fixture", () => {
  const fixture = buildSyntheticAcceptanceFixture();
  const report = runAllCounterexampleProbes(fixture);
  assert.equal(report.ok, true);
  assert.equal(report.source, "synthetic-in-memory");
  assert.equal(report.totalProbes, 54);
  assert.equal(report.negativeRejected, 43);
  assert.equal(report.positiveAccepted, 11);
  assert.equal(report.negativeRejected + report.positiveAccepted, report.totalProbes);
  assert.equal(report.probes.redactedCsvWrongPeriodLabel?.actual, "rejected");
  assert.equal(report.probes.redactedBankReceiptEmptyList?.actual, "rejected");
  assert.equal(report.probes.redactedBankReceiptPaidMutatedToReturned1Fen?.actual, "rejected");
  assert.equal(report.probes.redactedBankReceiptReturnedMutatedToSuccess?.actual, "rejected");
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

  const missingDigestUnsigned = structuredClone(valid);
  delete missingDigestUnsigned.evidenceDigests["08.json"];
  delete missingDigestUnsigned.receiptDigest;
  const missingDigest = { ...missingDigestUnsigned, receiptDigest: computeReceiptDigest(missingDigestUnsigned) };
  assert.throws(() => validateReceiptIntegrity(missingDigest, "missing-step-evidence"), /missing from evidenceDigests/);

  const p105ShortUnsigned = { ...structuredClone(makeMinimalValidReceipt(REPO_ROOT, "P1-05-yarn-claim")) };
  p105ShortUnsigned.steps = p105ShortUnsigned.steps.slice(0, 10);
  delete p105ShortUnsigned.receiptDigest;
  const p105Short = { ...p105ShortUnsigned, receiptDigest: computeReceiptDigest(p105ShortUnsigned) };
  assert.throws(() => validateReceiptIntegrity(p105Short, "p105-short-steps"), /requires 11 steps/);

  const p105StrippedStep8Unsigned = structuredClone(makeMinimalValidReceipt(REPO_ROOT, "P1-05-yarn-claim"));
  p105StrippedStep8Unsigned.steps[7].evidenceFiles = ["db-snapshot-step08-yarn-received.json"];
  delete p105StrippedStep8Unsigned.evidenceDigests["16b-step08-mp-in-transit.jpg"];
  delete p105StrippedStep8Unsigned.evidenceDigests["16c-step08-mp-received.jpg"];
  delete p105StrippedStep8Unsigned.receiptDigest;
  const p105StrippedStep8 = { ...p105StrippedStep8Unsigned, receiptDigest: computeReceiptDigest(p105StrippedStep8Unsigned) };
  assert.throws(
    () => validateReceiptIntegrity(p105StrippedStep8, "p105-stripped-step8"),
    /missing required evidence file "16b-step08-mp-in-transit\.jpg"/,
  );

  const p0StrippedStep8Unsigned = structuredClone(valid);
  p0StrippedStep8Unsigned.steps[7].evidenceFiles = ["08.json"];
  delete p0StrippedStep8Unsigned.evidenceDigests["13-step08-waybill-verified.jpg"];
  delete p0StrippedStep8Unsigned.receiptDigest;
  const p0StrippedStep8 = { ...p0StrippedStep8Unsigned, receiptDigest: computeReceiptDigest(p0StrippedStep8Unsigned) };
  assert.throws(
    () => validateReceiptIntegrity(p0StrippedStep8, "p0-stripped-step8"),
    /missing required evidence file "13-step08-waybill-verified\.jpg"/,
  );

  const swapDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-xsnap-swap-"));
  try {
    const ext1 = "6926123287248621901";
    const ext2 = "6926123287248621902";
    const ext3 = "6926123287248621903";
    const runId = "xsnap-01";
    const gitHead = "92e8e7fd";
    fs.writeFileSync(path.join(swapDir, "00-doctor.json"), JSON.stringify({ runId, gitHead, strictAuth: true, allowedOrderIds: [ext1, ext2, ext3] }), "utf8");
    const makeSnap = (swapped) => ({
      runId,
      gitHead,
      collections: {
        orders: [
          { _id: "ord_1", externalOrderId: ext1 },
          { _id: "ord_2", externalOrderId: ext2 },
          { _id: "ord_3", externalOrderId: ext3 },
        ],
        orderPackages: [
          { _id: "pkg_1", orderIds: [swapped ? "ord_2" : "ord_1"], externalOrderIds: [swapped ? ext2 : ext1], assignedWeaverId: "usr_1" },
          { _id: "pkg_2", orderIds: [swapped ? "ord_1" : "ord_2"], externalOrderIds: [swapped ? ext1 : ext2], assignedWeaverId: "usr_2" },
          { _id: "pkg_3", orderIds: ["ord_3"], externalOrderIds: [ext3], assignedWeaverId: "usr_3" },
        ],
        externalOrderIndex: [
          { _id: `douyin_online:${ext1}`, orderId: "ord_1", packageId: "pkg_1" },
          { _id: `douyin_online:${ext2}`, orderId: "ord_2", packageId: "pkg_2" },
          { _id: `douyin_online:${ext3}`, orderId: "ord_3", packageId: "pkg_3" },
        ],
      },
    });
    fs.writeFileSync(path.join(swapDir, "db-snapshot-final.json"), JSON.stringify(makeSnap(false)), "utf8");
    fs.writeFileSync(path.join(swapDir, "db-snapshot-step10-unsign-control.json"), JSON.stringify(makeSnap(true)), "utf8");
    const swapSummary = {
      runId,
      gitHead,
      externalOrderId: ext1,
      allowedOrderIds: [ext1, ext2, ext3],
      chain: { orderId: "ord_1", packageId: "pkg_1" },
      branches: {
        control: { orderId: "ord_1", packageId: "pkg_1", externalOrderId: ext1, fulfillWeaverId: "usr_1" },
        rejectBranch: { orderId: "ord_2", packageId: "pkg_2", externalOrderId: ext2, fulfillWeaverId: "usr_2" },
        timeoutBranch: { orderId: "ord_3", packageId: "pkg_3", externalOrderId: ext3, fulfillWeaverId: "usr_3" },
      },
    };
    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P1-01-reassign", runDir: swapDir, summary: swapSummary }),
      /db-snapshot-step10-unsign-control\.json:control expected 1 unique package/,
    );
  } finally {
    fs.rmSync(swapDir, { recursive: true, force: true });
  }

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
    await assert.rejects(
      () => verifyRunArtifacts({ scenarioId: "P1-05-yarn-claim", runDir: tmpDir }),
      /Missing summary\.evidenceHashes manifest for passing P1-05-yarn-claim run/,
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

  const dashedPhoneLeaks = scanTextForPiiLeaks('{"p1":"138-1900-1002","p2":"138 1900 1002"}', "phone-fmt.json", allowed);
  assert.equal(dashedPhoneLeaks.filter((l) => l.kind === "mobile_phone").length, 2);

  const dashedCardLeaks = scanTextForPiiLeaks('{"card":"6214-8300-9988-7762","other":"6222-0202-0011-9988"}', "card-fmt.json", allowed);
  assert.ok(dashedCardLeaks.some((l) => l.kind === "known_card"));
  assert.ok(dashedCardLeaks.some((l) => l.kind === "unmasked_card"));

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
      ...VALIDATOR_HASH_FILES,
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

test("recordRunFromDirectory enforces original run version binding and blocks laundering old artifacts", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-verbind-"));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-run-"));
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
      ...VALIDATOR_HASH_FILES,
      "docs/16-plan.md",
    ];
    for (const rel of seedFiles) {
      const abs = path.join(tmpRepo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `// seed ${rel}\nexport const v = 1;\n`, "utf8");
    }
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: seed c1"]);
    const c1Head = git(["rev-parse", "HEAD"]).trim().toLowerCase();
    const c1Short = c1Head.slice(0, 7);

    fs.writeFileSync(path.join(tmpRun, "cloud.log"), "ok\n", "utf8");
    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        gitHead: c1Short,
        runId: "run-c1",
        externalOrderId: "6926123287248621582",
        failureDetail: { failedStep: "1　进单", error: "simulated" },
        steps: [{ step: "1　进单", verdict: "失败", evidence: "cloud.log" }],
      }),
      "utf8",
    );

    fs.writeFileSync(path.join(tmpRepo, "docs/16-plan.md"), "# doc update c2\n", "utf8");
    git(["add", "docs/16-plan.md"]);
    git(["commit", "-q", "-m", "docs: c2"]);

    const boundRes = await recordRunFromDirectory({
      repoRoot: tmpRepo,
      scenarioId: "P0-single-order",
      runDir: tmpRun,
    });
    assert.equal(boundRes.receipt.gitHead, c1Head);
    assert.equal(boundRes.receipt.shortCommit, c1Short);
    assert.ok(boundRes.receipt.validatorProof.checksPassed.includes("artifact_version_bound"));

    fs.writeFileSync(path.join(tmpRepo, "packages/cloud/src/index.ts"), "export const v = 2;\n", "utf8");
    git(["add", "packages/cloud/src/index.ts"]);
    git(["commit", "-q", "-m", "feat: runtime change c3"]);
    const c3Head = git(["rev-parse", "HEAD"]).trim().toLowerCase();
    const c3Tree = computeWatchedTreeState(tmpRepo);

    await assert.rejects(
      () => recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun }),
      /ARTIFACT_VERSION_MISMATCH/,
    );

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        runId: "run-no-head",
        externalOrderId: "6926123287248621582",
        failureDetail: { failedStep: "1　进单", error: "simulated" },
        steps: [{ step: "1　进单", verdict: "失败", evidence: "cloud.log" }],
      }),
      "utf8",
    );
    await assert.rejects(
      () => recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun }),
      /ARTIFACT_MISSING_RUN_VERSION/,
    );

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        gitHead: c3Head,
        watchedTreeHash: c3Tree.watchedTreeHash,
        watchedWorktreeClean: false,
        runId: "run-dirty-c3",
        externalOrderId: "6926123287248621582",
        failureDetail: { failedStep: "1　进单", error: "simulated" },
        steps: [{ step: "1　进单", verdict: "失败", evidence: "cloud.log" }],
      }),
      "utf8",
    );
    await assert.rejects(
      () => recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun, commitMilestone: true }),
      /ARTIFACT_DIRTY_RUN_FOR_MILESTONE/,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("unvalidated P1-P3 scenarios reject passing artifacts and forged passing receipts", async () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p1-"));
  try {
    fs.writeFileSync(path.join(tmpRun, "cloud.log"), "ok\n", "utf8");
    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: true,
        externalOrderId: "6926123287248621582",
        steps: [{ step: "1　二售", verdict: "通过", evidence: "cloud.log" }],
      }),
      "utf8",
    );
    await assert.rejects(
      () => verifyRunArtifacts({ scenarioId: "P3-real-store-wave1", runDir: tmpRun }),
      /SCENARIO_VALIDATOR_UNIMPLEMENTED/,
    );

    const forgedP3 = makeMinimalValidReceipt(REPO_ROOT, "P3-real-store-wave1");
    assert.throws(() => validateReceiptIntegrity(forgedP3, "forged-p3"), /has no dedicated domain validator/);

    await assert.rejects(
      () => verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpRun }),
      /Missing summary\.evidenceHashes manifest for passing P2-stability-soak run/,
    );

    const p2MissingPolicyUnsigned = {
      ...structuredClone(makeMinimalValidReceipt(REPO_ROOT, "P2-stability-soak")),
      orderRef: {
        externalOrderId: "6926200087248621581",
        orderId: "ord_p2_01",
        packageId: "pkg_p2_01",
        settlementBatchId: "batch_20270116",
      },
      policyAssumptions: [],
      redactionAudit: {
        scannedFiles: 1,
        piiLeakCount: 0,
        allowedOrderIds: ["6926200087248621581", "6926200087248621582", "6926200087248621583"],
      },
    };
    delete p2MissingPolicyUnsigned.receiptDigest;
    const p2MissingPolicy = { ...p2MissingPolicyUnsigned, receiptDigest: computeReceiptDigest(p2MissingPolicyUnsigned) };
    assert.throws(
      () => validateReceiptIntegrity(p2MissingPolicy, "p2-missing-policy"),
      /cloud-bundle-lt-990KiB-headroom-ge-15KiB/,
    );

    const p105MissingPolicyUnsigned = {
      ...structuredClone(makeMinimalValidReceipt(REPO_ROOT, "P1-05-yarn-claim")),
      orderRef: {
        externalOrderId: "6926125087248621581",
        orderId: "ord_syn_01",
        packageId: "pkg_syn_01",
        settlementBatchId: "batch_20270114",
      },
      policyAssumptions: [],
      financialSummary: {
        orderPaidFen: 29000,
        yarnAccrualFen: 2000,
        freightNetFen: 1050,
        craftFeeFen: 14000,
        settledPaidFen: 14000,
        returnedRetainedFen: 6000,
        ledgerTotalDebitFen: 38580,
        ledgerTotalCreditFen: 38580,
        reconcileOk: true,
      },
      redactionAudit: {
        scannedFiles: 1,
        piiLeakCount: 0,
        allowedOrderIds: ["6926125087248621581", "6926125087248621582", "6926125087248621583"],
      },
    };
    delete p105MissingPolicyUnsigned.receiptDigest;
    const p105MissingPolicy = { ...p105MissingPolicyUnsigned, receiptDigest: computeReceiptDigest(p105MissingPolicyUnsigned) };
    assert.throws(
      () => validateReceiptIntegrity(p105MissingPolicy, "p105-missing-f4-policy"),
      /F-4:allowNegativeYarnFloorFen=0\(pending-final-decision\)/,
    );

    const p104MissingPolicyUnsigned = {
      ...structuredClone(makeMinimalValidReceipt(REPO_ROOT, "P1-04-return-resale")),
      orderRef: {
        externalOrderId: "6926124087248621581",
        orderId: "ord_syn_01",
        packageId: "pkg_syn_01",
        settlementBatchId: "batch_20270114",
      },
      policyAssumptions: [],
      financialSummary: {
        orderPaidFen: 11600,
        yarnAccrualFen: 800,
        freightNetFen: 700,
        craftFeeFen: 5600,
        settledPaidFen: 5600,
        returnedRetainedFen: 6000,
        ledgerTotalDebitFen: 18700,
        ledgerTotalCreditFen: 18700,
        reconcileOk: true,
      },
      redactionAudit: {
        scannedFiles: 1,
        piiLeakCount: 0,
        allowedOrderIds: ["6926124087248621581", "6926124087248621582", "6926124087248621583"],
      },
    };
    delete p104MissingPolicyUnsigned.receiptDigest;
    const p104MissingPolicy = { ...p104MissingPolicyUnsigned, receiptDigest: computeReceiptDigest(p104MissingPolicyUnsigned) };
    assert.throws(
      () => validateReceiptIntegrity(p104MissingPolicy, "p104-missing-f3-policy"),
      /F-3:douyinReturnAdvanceBp=5000\(pending-final-decision\)/,
    );

    const p103MissingPolicyUnsigned = {
      ...structuredClone(makeMinimalValidReceipt(REPO_ROOT, "P1-03-cancel-restock")),
      orderRef: {
        externalOrderId: "6926123487248621581",
        orderId: "ord_syn_01",
        packageId: "pkg_syn_01",
        settlementBatchId: "batch_20270114",
      },
      policyAssumptions: [],
      financialSummary: {
        orderPaidFen: 5800,
        yarnAccrualFen: 800,
        freightNetFen: 700,
        craftFeeFen: 2800,
        settledPaidFen: 2800,
        returnedRetainedFen: 6000,
        ledgerTotalDebitFen: 15100,
        ledgerTotalCreditFen: 15100,
        reconcileOk: true,
      },
      redactionAudit: {
        scannedFiles: 1,
        piiLeakCount: 0,
        allowedOrderIds: ["6926123487248621581", "6926123487248621582", "6926123487248621583"],
      },
    };
    delete p103MissingPolicyUnsigned.receiptDigest;
    const p103MissingPolicy = { ...p103MissingPolicyUnsigned, receiptDigest: computeReceiptDigest(p103MissingPolicyUnsigned) };
    assert.throws(
      () => validateReceiptIntegrity(p103MissingPolicy, "p103-missing-f4-policy"),
      /F-4:allowNegativeYarnFloorFen=0\(pending-final-decision\)/,
    );
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("P1-01-reassign dedicated validator accepts valid 3-order bundle and rejects domain mutations", async () => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-p101-"));
  try {
    const extCtrl = "6926123287248621581";
    const extRej = "6926123287248621582";
    const extTo = "6926123287248621583";
    const batchId = "batch_20270114";
    const baseMs = 1798720000000;
    const signMs = baseMs + 7_600_000;
    const reconcileMs = signMs + 360_000;
    const batchCreatedAt = baseMs + 14 * 86_400_000;
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const specs = [
      { key: "control", ext: extCtrl, ord: "ord_c", pkg: "pkg_c", w: "usr_c", no: "ZJ26501", name: "织甲", rev: "rev_c", bag: "BAG-C1", trk: "YD001", cardLast4: "7761" },
      { key: "rejectBranch", ext: extRej, ord: "ord_r", pkg: "pkg_r", w: "usr_ra", no: "ZJ26503", name: "织丙", rev: "rev_r", bag: "BAG-R1", trk: "YD002", cardLast4: "7762" },
      { key: "timeoutBranch", ext: extTo, ord: "ord_t", pkg: "pkg_t", w: "usr_tb", no: "ZJ26505", name: "织戊", rev: "rev_t", bag: "BAG-T1", trk: "YD003", cardLast4: "7763" },
    ];

    const makeBaseDb = () => {
      const ledgerEntries = [
        {
          _id: "accrue:pkg_seed",
          eventType: "craft_accrue",
          bizId: "pkg_seed",
          createdAt: baseMs,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 6000, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 6000, subAccountId: "usr_w_live_01" },
          ],
        },
        ...specs.flatMap((s) => [
          {
            _id: `accrue_yarn:${s.pkg}`,
            eventType: "yarn_accrue_ship",
            bizId: s.pkg,
            createdAt: baseMs + 1000,
            lines: [
              { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
              { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: s.w },
            ],
          },
          {
            _id: `ship_fee:${s.pkg}`,
            eventType: "ship_fee",
            bizId: s.pkg,
            createdAt: baseMs + 1100,
            lines: [
              { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
              { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
            ],
          },
          {
            _id: `accrue:${s.pkg}`,
            eventType: "craft_accrue",
            bizId: s.pkg,
            createdAt: baseMs + 8 * 86_400_000,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: s.w },
            ],
          },
          {
            _id: `payout:${batchId}:${s.w}`,
            eventType: "payout",
            bizId: batchId,
            settlementBatchId: batchId,
            payeeId: s.w,
            createdAt: batchPaidAt,
            lines: [
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: s.w },
              { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
            ],
          },
        ]),
      ];

      const offerAcceptedAt = {
        pkg_c: baseMs + 10_000,
        pkg_r: baseMs + 30_000,
        pkg_t: baseMs + 3_720_000,
      };
      return {
        collections: {
          orders: specs.map((s) => ({ _id: s.ord, externalOrderId: s.ext, totalPaidFen: 5800, status: "fulfilled" })),
          orderPackages: [
            { _id: "pkg_seed", status: "settled_ready", assignedWeaverId: "usr_w_live_01" },
            ...specs.map((s, i) => ({
              _id: s.pkg,
              externalOrderIds: [s.ext],
              status: "settled",
              assignedWeaverId: s.w,
              attemptCount: i === 0 ? 1 : 2,
              acceptedAt: offerAcceptedAt[s.pkg],
              reviewMode: "required",
              signedAt: signMs,
              settleEligibleAt: signMs + 7 * 86_400_000,
              settledBatchId: batchId,
            })),
          ],
          dispatchOffers: [
            { _id: "pkg_c_1", packageId: "pkg_c", attemptNo: 1, weaverId: "usr_c", status: "accepted", offeredAt: baseMs, expireAt: baseMs + 3_600_000, respondedAt: baseMs + 10_000 },
            { _id: "pkg_r_1", packageId: "pkg_r", attemptNo: 1, weaverId: "usr_r_orig", status: "rejected", offeredAt: baseMs, expireAt: baseMs + 3_600_000, respondedAt: baseMs + 10_000 },
            { _id: "pkg_r_2", packageId: "pkg_r", attemptNo: 2, weaverId: "usr_ra", status: "accepted", offeredAt: baseMs + 20_000, expireAt: baseMs + 3_620_000, respondedAt: baseMs + 30_000 },
            { _id: "pkg_t_1", packageId: "pkg_t", attemptNo: 1, weaverId: "usr_t_orig", status: "timeout", offeredAt: baseMs, expireAt: baseMs + 3_600_000, respondedAt: baseMs + 3_660_000 },
            { _id: "pkg_t_2", packageId: "pkg_t", attemptNo: 2, weaverId: "usr_tb", status: "accepted", offeredAt: baseMs + 3_700_000, expireAt: baseMs + 7_300_000, respondedAt: baseMs + 3_720_000 },
          ],
          photoReviews: specs.map((s) => ({
            _id: s.rev,
            scene: "shipment_qc",
            targetId: s.pkg,
            weaverId: s.w,
            status: "approved",
            duplicateFlag: false,
            verdict: "exquisite",
            finalDecisionBy: "rev_01",
            createdAt: offerAcceptedAt[s.pkg] + 60_000,
            decidedAt: offerAcceptedAt[s.pkg] + 120_000,
          })),
          reviewDecisions: specs.map((s) => ({
            _id: `rdec_${s.rev}_rev_01`,
            reviewId: s.rev,
            reviewerId: "rev_01",
            verdict: "exquisite",
            createdAt: offerAcceptedAt[s.pkg] + 120_000,
          })),
          bagStickers: specs.map((s) => ({ _id: `bs_${s.bag}`, code: s.bag, weaverId: s.w, status: "bound", boundPackageId: s.pkg })),
          shipments: specs.map((s) => ({ _id: `ship_${s.pkg}`, packageId: s.pkg, trackingNo: s.trk, status: "signed", labelVerifiedAt: baseMs + 4_000_000, shippingCostFen: 350 })),
          users: [
            { _id: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821", creditScore: 120, completedOrderCount: 0 },
            { _id: "usr_r_orig", weaverNo: "ZJ26502", realName: "织乙", creditScore: 100, completedOrderCount: 0, consecutiveTimeouts: 0 },
            { _id: "usr_t_orig", weaverNo: "ZJ26504", realName: "织丁", creditScore: 100, completedOrderCount: 0, consecutiveTimeouts: 1 },
            ...specs.map((s, i) => ({
              _id: s.w,
              weaverNo: s.no,
              realName: s.name,
              bankCardLast4: s.cardLast4,
              creditScore: i === 0 ? 100 : 120,
              completedOrderCount: 1,
            })),
          ],
          weaverAccounts: [
            { _id: "wa_seed", userId: "usr_w_live_01", payableBalanceFen: 6000, yarnPoolBalanceFen: 0 },
            { _id: "wa_ro", userId: "usr_r_orig", payableBalanceFen: 0, yarnPoolBalanceFen: 0 },
            { _id: "wa_to", userId: "usr_t_orig", payableBalanceFen: 0, yarnPoolBalanceFen: 0 },
            ...specs.map((s) => ({ _id: `wa_${s.w}`, userId: s.w, payableBalanceFen: 0, yarnPoolBalanceFen: 400 })),
          ],
          settlementBatches: [{
            _id: batchId,
            status: "paid",
            createdAt: batchCreatedAt,
            paidAt: batchPaidAt,
            totalAmountFen: 14400,
            items: [
              { weaverId: "usr_w_live_01", weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed"], status: "failed" },
              ...specs.map((s) => ({ weaverId: s.w, weaverNo: s.no, realName: s.name, amountFen: 2800, packageIds: [s.pkg], status: "paid", paidAt: batchPaidAt })),
            ],
          }],
          ledgerEntries,
          auditLog: [
            { _id: "aud_1", action: "holdPackage", targetId: "pkg_t", createdAt: baseMs + 3_670_000 },
            { _id: "aud_2", action: "reassignManualHold", targetId: "pkg_t", createdAt: baseMs + 3_680_000 },
            { _id: "aud_3", action: "importDouyinLogistics", summary: "实揽发货 0 单，签收 3 单", createdAt: reconcileMs },
          ],
        },
      };
    };

    const makeStep10Db = (finalDb) => {
      const step10 = structuredClone(finalDb);
      step10.collections.orderPackages = step10.collections.orderPackages.map((p) => {
        if (specs.some((s) => s.pkg === p._id)) {
          const next = { ...p, status: "shipped" };
          delete next.signedAt;
          delete next.settleEligibleAt;
          delete next.settledBatchId;
          return next;
        }
        return p;
      });
      step10.collections.shipments = step10.collections.shipments.map((sh) => ({ ...sh, status: "in_transit" }));
      return step10;
    };

    const writeFixture = (dbMut, step10Mut) => {
      const db = makeBaseDb();
      if (dbMut) dbMut(db);
      const step10Db = makeStep10Db(db);
      if (step10Mut) step10Mut(step10Db);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify(db), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-unsign-control.json"), JSON.stringify(step10Db), "utf8");
      const csvLines = [
        "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
        `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共1包`,
        ...specs.map((s) => `${s.name},621483******${s.cardLast4},28.00,${s.no}-202701上·无限天真委托加工费·${batchId}·共1包`),
      ].join("\n");
      fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), `\uFEFF${csvLines}\n`, "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-receipt-controls.json"), JSON.stringify({
        negativeControls: {
          missingReceiptRow: "rejected: ok",
          amountMismatch: "rejected: ok",
          wrongTargetCardSameLast4: "rejected: ok",
          wrongReturnedCardSameLast4: "rejected: ok",
          sameDayOtherBatchInMemo: "rejected: ok",
        },
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify({
        batchId,
        exportedTotalFen: 14400,
        batchCreatedAtUtcMs: batchCreatedAt,
        reconciledAtUtcMs: reconciledAt,
        receipts: [
          { weaverId: "usr_w_live_01", payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
          ...specs.map((s, idx) => ({ weaverId: s.w, payeeName: s.name, cardNoOrMask: `621483******${s.cardLast4}`, amountFen: 2800, status: "SUCCESS", bankTxnNo: `CMB202701140${idx + 1}` })),
        ],
      }), "utf8");
      fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P101_PROBE_1]\n[P101_PROBE_2]\n", "utf8");
      fs.writeFileSync(path.join(tmpRun, "08a-step05-reviewer-card.jpg"), Buffer.concat([makeSolidPng(20, 20, [10, 20, 30]), Buffer.alloc(600, 1)]));
      fs.writeFileSync(path.join(tmpRun, "08b-step05-preview-front.jpg"), Buffer.concat([makeSolidPng(22, 22, [40, 50, 60]), Buffer.alloc(600, 2)]));
      fs.writeFileSync(path.join(tmpRun, "08c-step05-preview-side.jpg"), Buffer.concat([makeSolidPng(24, 24, [70, 80, 90]), Buffer.alloc(600, 3)]));
    };

    const baseSummary = {
      ok: true,
      externalOrderId: extCtrl,
      allowedOrderIds: [extCtrl, extRej, extTo],
      chain: { settlementBatchId: batchId, returnedPayeeWeaverId: "usr_w_live_01", returnedPayeeRetainedFen: 6000 },
      branches: {
        control: { externalOrderId: extCtrl, orderId: "ord_c", packageId: "pkg_c", fulfillWeaverId: "usr_c", reviewId: "rev_c", bagCode: "BAG-C1", trackingNo: "YD001" },
        rejectBranch: { externalOrderId: extRej, orderId: "ord_r", packageId: "pkg_r", originalWeaverId: "usr_r_orig", fulfillWeaverId: "usr_ra", reviewId: "rev_r", bagCode: "BAG-R1", trackingNo: "YD002" },
        timeoutBranch: { externalOrderId: extTo, orderId: "ord_t", packageId: "pkg_t", originalWeaverId: "usr_t_orig", fulfillWeaverId: "usr_tb", reviewId: "rev_t", bagCode: "BAG-T1", trackingNo: "YD003" },
      },
      staleOfferChecks: {
        rejectWeaverLateAcceptCode: "FORBIDDEN",
        timeoutWeaverExpiredAcceptCode: "CAS_CONFLICT",
        timeoutWeaverPostReassignAcceptCode: "FORBIDDEN",
      },
      idempotencyChecks: { rejectRedispatchSecondTickDispatched: 0 },
      timeoutBoundaryChecks: { at59mTimedOutOffers: 0 },
      clockChecks: { clockSamplingDeltaMs: 120, externalSignMs: signMs, reconcileNowMs: reconcileMs },
      previewAudit: { spy: { isMocked: false, callCount: 2, successCount: 2, failCount: 0, calls: [{ current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }, { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] }] } },
      modalAudit: { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] },
      dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 4, mismatches: [] },
      consoleProbesVerified: ["[P101_PROBE_1]", "[P101_PROBE_2]"],
    };

    writeFixture();
    const okRes = validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary });
    assert.equal(okRes.financialSummary.orderPaidFen, 17400);
    assert.equal(okRes.financialSummary.craftFeeFen, 8400);
    assert.equal(okRes.financialSummary.ledgerTotalDebitFen, okRes.financialSummary.ledgerTotalCreditFen);

    writeFixture((db) => {
      const pkgT = db.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (pkgT) pkgT.reviewMode = "skip";
    });
    assert.throws(() => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }), /reviewMode=required/);

    writeFixture((db) => {
      const offR2 = db.collections.dispatchOffers.find((o) => o._id === "pkg_r_2");
      if (offR2) offR2.weaverId = "usr_r_orig";
    });
    assert.throws(() => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }));

    writeFixture((db) => {
      const accOrig = db.collections.weaverAccounts.find((a) => a.userId === "usr_r_orig");
      if (accOrig) accOrig.yarnPoolBalanceFen = 400;
    });
    assert.throws(() => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }), /yarnPoolBalanceFen must be 0/);

    writeFixture((db) => {
      delete db.collections.shipments[0].labelVerifiedAt;
    });
    assert.throws(() => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }), /labelVerifiedAt must be a positive safe-integer epoch timestamp/);

    writeFixture((db) => {
      const offT1 = db.collections.dispatchOffers.find((o) => o._id === "pkg_t_1");
      const offT2 = db.collections.dispatchOffers.find((o) => o._id === "pkg_t_2");
      const pkgT = db.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (offT1 && offT2 && pkgT) {
        offT2.offeredAt = offT1.offeredAt + 60_000;
        offT2.expireAt = offT2.offeredAt + 3_600_000;
        offT2.respondedAt = offT2.offeredAt + 1_000;
        pkgT.acceptedAt = offT2.respondedAt;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: offer2\.offeredAt must be >= offer1\.respondedAt/,
    );

    writeFixture((db) => {
      const offR1 = db.collections.dispatchOffers.find((o) => o._id === "pkg_r_1");
      const offR2 = db.collections.dispatchOffers.find((o) => o._id === "pkg_r_2");
      if (offR1 && offR2) {
        offR2.offeredAt = offR1.respondedAt - 1_000;
        offR2.expireAt = offR2.offeredAt + 3_600_000;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /rejectBranch: offer2\.offeredAt must be >= offer1\.respondedAt/,
    );

    writeFixture((db) => {
      const offR1 = db.collections.dispatchOffers.find((o) => o._id === "pkg_r_1");
      if (offR1) {
        offR1.respondedAt = offR1.expireAt + 1_000;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /rejectBranch: offer1\.respondedAt/,
    );

    writeFixture((db) => {
      const offT2 = db.collections.dispatchOffers.find((o) => o._id === "pkg_t_2");
      const pkgT = db.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (offT2 && pkgT) {
        offT2.respondedAt = offT2.expireAt + 1_000;
        pkgT.acceptedAt = offT2.respondedAt;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: offer2\.respondedAt/,
    );

    writeFixture((db) => {
      const offR2 = db.collections.dispatchOffers.find((o) => o._id === "pkg_r_2");
      const pkgR = db.collections.orderPackages.find((p) => p._id === "pkg_r");
      if (offR2 && pkgR) {
        offR2.respondedAt = offR2.expireAt + 1_000;
        pkgR.acceptedAt = offR2.respondedAt;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /rejectBranch: offer2\.respondedAt/,
    );

    for (const [label, offId, pkgId] of [
      ["timeoutBranch", "pkg_t_2", "pkg_t"],
      ["rejectBranch", "pkg_r_2", "pkg_r"],
    ]) {
      writeFixture((db) => {
        const off = db.collections.dispatchOffers.find((o) => o._id === offId);
        const pkg = db.collections.orderPackages.find((p) => p._id === pkgId);
        if (off && pkg) {
          off.respondedAt = off.offeredAt - 1_000;
          pkg.acceptedAt = off.respondedAt;
        }
      });
      assert.throws(
        () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
        new RegExp(`${label}: offer2\\.respondedAt`),
      );
    }

    writeFixture((db) => {
      const offC1 = db.collections.dispatchOffers.find((o) => o._id === "pkg_c_1");
      const pkgC = db.collections.orderPackages.find((p) => p._id === "pkg_c");
      if (offC1 && pkgC) {
        offC1.respondedAt = offC1.expireAt + 1_000;
        pkgC.acceptedAt = offC1.respondedAt;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /control: offer1\.respondedAt/,
    );

    for (const [label, pkgId] of [
      ["timeoutBranch", "pkg_t"],
      ["rejectBranch", "pkg_r"],
      ["control", "pkg_c"],
    ]) {
      writeFixture((db) => {
        const pkg = db.collections.orderPackages.find((p) => p._id === pkgId);
        if (pkg) pkg.acceptedAt = Number(pkg.acceptedAt) + 500;
      });
      assert.throws(
        () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
        new RegExp(`${label}: package\\.acceptedAt`),
      );

      writeFixture((db) => {
        const pkg = db.collections.orderPackages.find((p) => p._id === pkgId);
        if (pkg) delete pkg.acceptedAt;
      });
      assert.throws(
        () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
        new RegExp(`${label}: package\\.acceptedAt`),
      );
    }

    for (const [label, revId, wrongWeaverId] of [
      ["timeoutBranch", "rev_t", "usr_t_orig"],
      ["rejectBranch", "rev_r", "usr_r_orig"],
      ["control", "rev_c", "usr_r_orig"],
    ]) {
      writeFixture((db) => {
        const rev = db.collections.photoReviews.find((r) => r._id === revId);
        if (rev) rev.weaverId = wrongWeaverId;
      });
      assert.throws(
        () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
        new RegExp(`${label}: photoReview\\.weaverId`),
      );

      writeFixture((db) => {
        const rev = db.collections.photoReviews.find((r) => r._id === revId);
        if (rev) delete rev.weaverId;
      });
      assert.throws(
        () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
        new RegExp(`${label}: photoReview\\.weaverId`),
      );
    }

    writeFixture(undefined, (step10) => {
      const pkgT = step10.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (pkgT) delete pkgT.acceptedAt;
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /step10:timeoutBranch: package\.acceptedAt/,
    );

    writeFixture(undefined, (step10) => {
      const offT2 = step10.collections.dispatchOffers.find((o) => o._id === "pkg_t_2");
      const pkgT = step10.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (offT2 && pkgT) {
        offT2.offeredAt = baseMs + 60_000;
        offT2.expireAt = offT2.offeredAt + 3_600_000;
        offT2.respondedAt = offT2.offeredAt + 1_000;
        pkgT.acceptedAt = offT2.respondedAt;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /step10:timeoutBranch: offer2\.offeredAt must be >= offer1\.respondedAt/,
    );

    writeFixture(undefined, (step10) => {
      const revT = step10.collections.photoReviews.find((r) => r._id === "rev_t");
      if (revT) revT.weaverId = "usr_t_orig";
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /step10:timeoutBranch: photoReview\.weaverId/,
    );

    writeFixture(undefined, (step10) => {
      const pkgT = step10.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (pkgT) pkgT.assignedWeaverId = "usr_t_orig";
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /step10:timeoutBranch: package\.assignedWeaverId/,
    );

    writeFixture((db) => {
      const holdLog = db.collections.auditLog.find((e) => e.action === "holdPackage");
      if (holdLog) holdLog.createdAt = baseMs - 10_000;
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: auditLog causal order invalid/,
    );

    writeFixture((db) => {
      const reassignLog = db.collections.auditLog.find((e) => e.action === "reassignManualHold");
      if (reassignLog) reassignLog.createdAt = "not-a-timestamp";
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /reassignManualHold\[0\]\.createdAt must be a positive safe-integer epoch timestamp/,
    );

    writeFixture((db) => {
      const revT = db.collections.photoReviews.find((r) => r._id === "rev_t");
      if (revT) revT.createdAt = baseMs + 10_000;
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: photoReview\.createdAt/,
    );

    writeFixture((db) => {
      const revT = db.collections.photoReviews.find((r) => r._id === "rev_t");
      if (revT) revT.decidedAt = Number(revT.createdAt) - 1_000;
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: photoReview\.decidedAt/,
    );

    writeFixture((db) => {
      const shipT = db.collections.shipments.find((s) => s.packageId === "pkg_t");
      if (shipT) shipT.labelVerifiedAt = baseMs + 1_000;
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: shipment\.labelVerifiedAt/,
    );

    writeFixture((db) => {
      const offR2 = db.collections.dispatchOffers.find((o) => o._id === "pkg_r_2");
      const pkgR = db.collections.orderPackages.find((p) => p._id === "pkg_r");
      if (offR2 && pkgR) {
        offR2.expireAt = offR2.offeredAt + 86_400_000;
        offR2.respondedAt = offR2.offeredAt + 7_200_000;
        pkgR.acceptedAt = offR2.respondedAt;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /rejectBranch: offer2 window must be 60m/,
    );

    writeFixture((db) => {
      const offC1 = db.collections.dispatchOffers.find((o) => o._id === "pkg_c_1");
      const pkgC = db.collections.orderPackages.find((p) => p._id === "pkg_c");
      if (offC1 && pkgC) {
        offC1.offeredAt = 1.1;
        offC1.expireAt = 1.1 + 3_600_000;
        offC1.respondedAt = 1.5;
        pkgC.acceptedAt = 1.5;
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /control: offer1\.offeredAt must be a positive safe-integer epoch timestamp/,
    );

    writeFixture((db) => {
      const realPkgT = db.collections.orderPackages.find((p) => p._id === "pkg_t");
      if (realPkgT) {
        const decoy = { _id: "pkg_t", assignedWeaverId: "usr_tb", reviewMode: "required", attemptCount: 2, acceptedAt: realPkgT.acceptedAt };
        realPkgT.attemptCount = 1;
        delete realPkgT.acceptedAt;
        db.collections.orderPackages.unshift(decoy);
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: expected 1 orderPackage for pkg_t, got 2/,
    );

    writeFixture((db) => {
      const revT = db.collections.photoReviews.find((r) => r._id === "rev_t");
      if (revT) revT.scene = "funnel_portfolio";
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: photoReview\.scene must be shipment_qc/,
    );

    writeFixture((db) => {
      const revR = db.collections.photoReviews.find((r) => r._id === "rev_r");
      const decR = db.collections.reviewDecisions.find((d) => d.reviewId === "rev_r");
      if (revR && decR) {
        revR.finalDecisionBy = "usr_ra";
        decR.reviewerId = "usr_ra";
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /rejectBranch: photoReview\.finalDecisionBy/,
    );

    writeFixture((db) => {
      const revT = db.collections.photoReviews.find((r) => r._id === "rev_t");
      const decT = db.collections.reviewDecisions.find((d) => d.reviewId === "rev_t");
      if (revT && decT) {
        revT.finalDecisionBy = "usr_t_orig";
        decT.reviewerId = "usr_t_orig";
      }
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /timeoutBranch: photoReview\.finalDecisionBy/,
    );

    writeFixture((db) => {
      db.collections.reviewDecisions = db.collections.reviewDecisions.filter((d) => d.reviewId !== "rev_c");
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /control: expected 1 reviewDecision for rev_c, got 0/,
    );

    writeFixture((db) => {
      db.collections.dispatchOffers.push({
        _id: "pkg_seed_1",
        packageId: "pkg_seed",
        attemptNo: 1,
        weaverId: "usr_t_orig",
        status: "accepted",
        offeredAt: baseMs,
        expireAt: baseMs + 3_600_000,
        respondedAt: baseMs + 10_000,
      });
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /original weaver usr_t_orig must have exactly 1 dispatchOffer, got 2/,
    );

    writeFixture((db) => {
      const origUser = db.collections.users.find((u) => u._id === "usr_r_orig");
      if (origUser) origUser.completedOrderCount = 1;
    });
    assert.throws(
      () => validateP1ReassignArtifacts({ runDir: tmpRun, summary: baseSummary }),
      /original weaver usr_r_orig completedOrderCount must be 0/,
    );

    const extraCardLeak = scanTextForPiiLeaks(`{"card":"${ADDITIONAL_TEST_CARDS[0]}"}`, "extra.json", [extCtrl]);
    assert.ok(extraCardLeak.some((l) => l.kind === "known_card"));
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("canonicalJson normalizes undefined fields, redactText preserves hex digests, and auditDirectoryRedaction scans nested subdirectories", () => {
  assert.equal(canonicalJson({ b: 1, a: undefined, arr: [undefined, "ok"] }), '{"arr":[null,"ok"],"b":1}');
  assert.equal(canonicalJson(undefined), "null");

  const cardLikeSha256 = "91f0ff3b51bad610850665831916871f8faf4cd1453b99c65ce50515fb988edf";
  const phoneLikeSha256 = "a1b2c3d4e5f613812345678f8faf4cd1453b99c65ce50515fb988edfaabbccdd";
  const sample = JSON.stringify({
    hashes: [cardLikeSha256, phoneLikeSha256],
    orderId: "6926123287248621582",
    card: "6214831234567761",
    phone: "13812345678",
  });
  const redacted = redactText(sample, ["6926123287248621582"]);
  assert.ok(redacted.includes(cardLikeSha256));
  assert.ok(redacted.includes(phoneLikeSha256));
  assert.ok(redacted.includes("6926123287248621582"));
  assert.ok(redacted.includes("621483******7761"));
  assert.ok(redacted.includes("138****5678"));
  assert.equal(scanTextForPiiLeaks(redacted, "sample.json", ["6926123287248621582"]).length, 0);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-accept-redact-"));
  try {
    const nestedDir = path.join(tmpDir, "nested", "sub");
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, "leak.log"), "contact phone: 13812001001\n", "utf8");
    const res = auditDirectoryRedaction(tmpDir, ["6926123287248621582"]);
    assert.equal(res.scannedFiles, 1);
    assert.ok(res.leaks.some((l) => l.file === "nested/sub/leak.log" && l.kind === "mobile_phone"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("receipt identity binding blocks P0->P3 spoofing, swapped receiptKind, legacy dirty summaries, and historical dirty receipts (#385)", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-07-repo-"));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-07-run-"));
  const git = (args) => execFileSync("git", args, { cwd: tmpRepo, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
  const writeJson = (filePath, doc) => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  };
  try {
    git(["init", "-q"]);
    git(["config", "user.email", "test@wxtz.local"]);
    git(["config", "user.name", "wxtz-test"]);
    for (const rel of ["packages/shared/src/index.ts", "packages/cloud/src/index.ts", "packages/workstation/src/index.ts", "packages/admin/src/index.js", "packages/mp-weaver/app.ts", ...VALIDATOR_HASH_FILES]) {
      const abs = path.join(tmpRepo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "export const v = 1;\n", "utf8");
    }
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: seed"]);
    const liveClean = computeWatchedTreeState(tmpRepo);
    assert.equal(liveClean.watchedWorktreeClean, true);

    const p0Local = makeMinimalValidReceipt(tmpRepo, "P0-single-order", { receiptKind: "local" });
    const p0Milestone = makeMinimalValidReceipt(tmpRepo, "P0-single-order", { receiptKind: "milestone" });
    const p3LocalPath = localReceiptPath(tmpRepo, "P3-real-store-wave1");
    const p3MilestonePath = milestoneReceiptPath(tmpRepo, "P3-real-store-wave1");
    const p0LocalPath = localReceiptPath(tmpRepo, "P0-single-order");
    const p0MilestonePath = milestoneReceiptPath(tmpRepo, "P0-single-order");

    writeJson(p3LocalPath, p0Local);
    const p3LocalEval = evaluateScenarioStatus(tmpRepo, "P3-real-store-wave1", liveClean);
    assert.equal(p3LocalEval.status, "blocked");
    assert.equal(p3LocalEval.source, "local");
    assert.match(p3LocalEval.detail, /local_receipt_integrity_failed.*scenarioId/);
    assert.notEqual(evaluateAllScenarios(tmpRepo).scenarios.find((s) => s.scenarioId === "P3-real-store-wave1")?.status, "verified");
    fs.rmSync(p3LocalPath);

    writeJson(p3MilestonePath, p0Milestone);
    const p3MilestoneEval = evaluateScenarioStatus(tmpRepo, "P3-real-store-wave1", liveClean);
    assert.equal(p3MilestoneEval.status, "blocked");
    assert.equal(p3MilestoneEval.source, "milestone");
    assert.match(p3MilestoneEval.detail, /receipt_integrity_failed.*scenarioId/);
    assert.throws(() => verifyCommittedReceipts(tmpRepo), /must match scenarioId/);
    fs.rmSync(p3MilestonePath);

    writeJson(p0LocalPath, p0Milestone);
    const swappedLocalEval = evaluateScenarioStatus(tmpRepo, "P0-single-order", liveClean);
    assert.equal(swappedLocalEval.status, "blocked");
    assert.equal(swappedLocalEval.source, "local");
    assert.match(swappedLocalEval.detail, /receiptKind/);
    fs.rmSync(p0LocalPath);

    writeJson(p0MilestonePath, p0Local);
    const swappedMilestoneEval = evaluateScenarioStatus(tmpRepo, "P0-single-order", liveClean);
    assert.equal(swappedMilestoneEval.status, "blocked");
    assert.equal(swappedMilestoneEval.source, "milestone");
    assert.match(swappedMilestoneEval.detail, /receiptKind/);
    assert.throws(() => verifyCommittedReceipts(tmpRepo), /receiptKind="milestone"/);
    fs.rmSync(p0MilestonePath);

    fs.writeFileSync(path.join(tmpRun, "cloud.log"), "ok\n", "utf8");
    const legacyDirtySummary = {
      ok: false, verdict: "失败", gitHead: liveClean.gitHead, watchedWorktreeClean: false,
      runId: "run-legacy-dirty-no-hash", externalOrderId: "6926123287248621582",
      failureDetail: { failedStep: "1　进单", error: "simulated" },
      steps: [{ step: "1　进单", verdict: "失败", evidence: "cloud.log" }],
    };
    writeJson(path.join(tmpRun, "summary.json"), legacyDirtySummary);
    await assert.rejects(
      () => recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun, commitMilestone: true }),
      /ARTIFACT_DIRTY_RUN_FOR_MILESTONE/,
    );
    const recordedDirtyLocal = await recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun, commitMilestone: false });
    assert.equal(recordedDirtyLocal.receipt.watchedWorktreeClean, false);
    assert.equal(JSON.parse(fs.readFileSync(recordedDirtyLocal.localPath, "utf8")).watchedWorktreeClean, false);
    fs.rmSync(p0LocalPath);

    const dirtyLocalPass = makeMinimalValidReceipt(tmpRepo, "P0-single-order", { receiptKind: "local", watchedWorktreeClean: false });
    assert.equal(validateReceiptIntegrity(dirtyLocalPass, "dirty-local-pass").watchedWorktreeClean, false);
    writeJson(p0LocalPath, dirtyLocalPass);
    const dirtyLocalEval = evaluateScenarioStatus(tmpRepo, "P0-single-order", liveClean);
    assert.equal(dirtyLocalEval.status, "stale");
    assert.match(dirtyLocalEval.detail, /receipt_recorded_on_dirty_worktree/);
    fs.rmSync(p0LocalPath);

    const dirtyMilestonePass = makeMinimalValidReceipt(tmpRepo, "P0-single-order", { receiptKind: "milestone", watchedWorktreeClean: false });
    assert.throws(() => validateReceiptIntegrity(dirtyMilestonePass, "dirty-milestone-pass"), /watchedWorktreeClean/);
    writeJson(p0MilestonePath, dirtyMilestonePass);
    assert.throws(() => verifyCommittedReceipts(tmpRepo), /watchedWorktreeClean/);
    const dirtyMilestoneEval = evaluateScenarioStatus(tmpRepo, "P0-single-order", liveClean);
    assert.equal(dirtyMilestoneEval.status, "blocked");
    assert.match(dirtyMilestoneEval.detail, /receipt_integrity_failed.*watchedWorktreeClean/);
    fs.rmSync(p0MilestonePath);

    const failedMilestone = makeMinimalValidReceipt(tmpRepo, "P0-single-order", {
      receiptKind: "milestone", outcome: "failed", watchedWorktreeClean: false,
      failureClass: "product_bug", firstBreakpoint: { stepId: "1　步骤", reason: "boom", issueRef: null },
    });
    assert.throws(() => validateReceiptIntegrity(failedMilestone, "failed-milestone"), /milestone receipt must have outcome="passed"/);

    fs.symlinkSync("./missing.json", p0MilestonePath);
    writeJson(p0LocalPath, p0Local);
    const symlinkEval = evaluateScenarioStatus(tmpRepo, "P0-single-order", liveClean);
    assert.equal(symlinkEval.status, "blocked");
    assert.match(symlinkEval.detail, /regular file/);
    assert.throws(() => verifyCommittedReceipts(tmpRepo), /regular file/);
    fs.rmSync(p0MilestonePath);
    fs.rmSync(p0LocalPath);

    const upperCaseMilestonePath = path.join(path.dirname(p0MilestonePath), "P0-single-order.JSON");
    writeJson(upperCaseMilestonePath, p0Milestone);
    assert.throws(() => verifyCommittedReceipts(tmpRepo), /must match scenarioId/);
    assert.equal(evaluateScenarioStatus(tmpRepo, "P0-single-order", liveClean).status, "blocked");
    fs.rmSync(upperCaseMilestonePath);

    fs.writeFileSync(path.join(tmpRepo, "packages/cloud/src/index.ts"), "export const v = 2;\n", "utf8");
    const dirtyOnC1 = computeWatchedTreeState(tmpRepo);
    git(["add", "packages/cloud/src/index.ts"]);
    git(["commit", "-q", "-m", "feat: commit dirty edit"]);
    writeJson(path.join(tmpRun, "summary.json"), { ...legacyDirtySummary, gitHead: liveClean.gitHead, watchedTreeHash: dirtyOnC1.watchedTreeHash, watchedWorktreeClean: undefined });
    const dirtyCommitMismatch = await recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun, commitMilestone: false });
    assert.equal(dirtyCommitMismatch.receipt.watchedWorktreeClean, false);
    writeJson(path.join(tmpRun, "summary.json"), { ...legacyDirtySummary, gitHead: liveClean.gitHead, watchedTreeHash: dirtyOnC1.watchedTreeHash, watchedWorktreeClean: true });
    await assert.rejects(
      () => recordRunFromDirectory({ repoRoot: tmpRepo, scenarioId: "P0-single-order", runDir: tmpRun, commitMilestone: false }),
      /ARTIFACT_COMMIT_TREE_MISMATCH/,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("multi-branch primary order binding rejects secondary/mixed orderRef and P0 forbids injected branches (#386)", () => {
  assert.deepEqual(PRIMARY_BRANCH_BY_SCENARIO, {
    "P1-01-reassign": "control",
    "P1-02-rework": "control",
    "P1-03-cancel-restock": "control",
    "P1-04-return-resale": "control",
    "P1-05-yarn-claim": "control",
    "P2-stability-soak": "walCrashBranch",
  });
  assert.equal(Object.hasOwn(PRIMARY_BRANCH_BY_SCENARIO, "P0-single-order"), false);

  const multiCases = [
    { scenarioId: "P1-01-reassign", primaryKey: "control", keys: ["control", "rejectBranch", "timeoutBranch"] },
    { scenarioId: "P1-02-rework", primaryKey: "control", keys: ["control", "rejectReworkBranch", "duplicatePhotoBranch"] },
    { scenarioId: "P1-03-cancel-restock", primaryKey: "control", keys: ["control", "prePickupCancelBranch", "postPickupInterceptBranch"] },
    { scenarioId: "P1-04-return-resale", primaryKey: "control", keys: ["control", "returnResaleBranch"], resaleExt: "6926123287248622399" },
    { scenarioId: "P1-05-yarn-claim", primaryKey: "control", keys: ["control", "claimBatchA", "claimBatchB"] },
    { scenarioId: "P2-stability-soak", primaryKey: "walCrashBranch", keys: ["walCrashBranch", "dupCallbackBranch", "concurrentSettleBranch"] },
  ];

  const writeSnapshotBundle = (dir, runId, gitHead, tuples, doctorExtra, extraExtIdx = []) => {
    fs.writeFileSync(
      path.join(dir, "00-doctor.json"),
      JSON.stringify({ runId, gitHead, strictAuth: true, ...doctorExtra }),
      "utf8",
    );
    const snap = {
      runId,
      gitHead,
      collections: {
        orders: tuples.map((t) => ({ _id: t.orderId, externalOrderId: t.externalOrderId })),
        orderPackages: tuples.map((t) => ({
          _id: t.packageId,
          orderIds: [t.orderId],
          externalOrderIds: [t.externalOrderId],
          assignedWeaverId: t.fulfillWeaverId,
        })),
        externalOrderIndex: [
          ...tuples.map((t) => ({
            _id: `douyin_online:${t.externalOrderId}`,
            orderId: t.orderId,
            packageId: t.packageId,
            indexPurpose: "fulfillment",
          })),
          ...extraExtIdx,
        ],
      },
    };
    fs.writeFileSync(path.join(dir, "db-snapshot-final.json"), JSON.stringify(snap), "utf8");
  };

  for (const [idx, c] of multiCases.entries()) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wxtz-bp16-08-multi-${idx}-`));
    try {
      const runId = `bp16-08-${idx}`;
      const gitHead = "085215dc";
      const tuples = c.keys.map((key, kIdx) => ({
        key,
        orderId: `ord_${idx}_${kIdx}`,
        packageId: `pkg_${idx}_${kIdx}`,
        externalOrderId: `6926123287248622${idx}0${kIdx + 1}`,
        fulfillWeaverId: `usr_${idx}_${kIdx}`,
        ...(c.resaleExt && key === "returnResaleBranch" ? { resaleExternalOrderId: c.resaleExt } : {}),
      }));
      const primaryTuple = tuples[0];
      const secondaryTuple = tuples[1];
      const allowedOrderIds = [...tuples.map((t) => t.externalOrderId), ...(c.resaleExt ? [c.resaleExt] : [])];
      const extraExtIdx = c.resaleExt
        ? [{ _id: `douyin_online:${c.resaleExt}`, orderId: secondaryTuple.orderId, packageId: secondaryTuple.packageId, indexPurpose: "resale_dedup", returnStationResale: true }]
        : [];
      writeSnapshotBundle(dir, runId, gitHead, tuples, { allowedOrderIds }, extraExtIdx);
      if (c.scenarioId === "P2-stability-soak") {
        for (const artName of ["03-plan-b-30day.json", "plan-b-30day-persisted-db.json"]) {
          fs.writeFileSync(path.join(dir, artName), JSON.stringify({ runId, gitHead }), "utf8");
        }
      }

      const makeSummary = () => ({
        runId,
        gitHead,
        externalOrderId: primaryTuple.externalOrderId,
        allowedOrderIds: [...allowedOrderIds],
        chain: { orderId: primaryTuple.orderId, packageId: primaryTuple.packageId, settlementBatchId: "batch_20270116" },
        branches: Object.fromEntries(
          tuples.map((t) => {
            const { key, ...rest } = t;
            return [key, rest];
          }),
        ),
      });

      assert.doesNotThrow(() =>
        assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: makeSummary() }),
      );

      const swappedExt = { ...makeSummary(), externalOrderId: secondaryTuple.externalOrderId };
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: swappedExt }),
        /summary\.externalOrderId/,
        `${c.scenarioId}: must reject secondary externalOrderId`,
      );

      const swappedOrderId = makeSummary();
      swappedOrderId.chain.orderId = secondaryTuple.orderId;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: swappedOrderId }),
        /summary\.chain\.orderId/,
        `${c.scenarioId}: must reject secondary chain.orderId`,
      );

      const swappedPkgId = makeSummary();
      swappedPkgId.chain.packageId = secondaryTuple.packageId;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: swappedPkgId }),
        /summary\.chain\.packageId/,
        `${c.scenarioId}: must reject secondary chain.packageId`,
      );

      const mixedRef = makeSummary();
      mixedRef.externalOrderId = secondaryTuple.externalOrderId;
      mixedRef.chain.orderId = primaryTuple.orderId;
      mixedRef.chain.packageId = secondaryTuple.packageId;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: mixedRef }),
        /summary\.(externalOrderId|chain)/,
        `${c.scenarioId}: must reject mixed branch orderRef`,
      );

      const missingChain = makeSummary();
      delete missingChain.chain;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: missingChain }),
        /missing chain object/,
        `${c.scenarioId}: must reject missing chain`,
      );

      const missingPrimaryBranch = makeSummary();
      delete missingPrimaryBranch.branches[c.primaryKey];
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: missingPrimaryBranch }),
        new RegExp(`missing required primary branch "${c.primaryKey}"`),
        `${c.scenarioId}: must reject missing primary branch`,
      );

      const strippedSecondary = makeSummary();
      delete strippedSecondary.branches[secondaryTuple.key];
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: strippedSecondary }),
        /summary\.branches keys must exactly match/,
        `${c.scenarioId}: must reject stripped secondary branch`,
      );

      const aliasedSecondary = makeSummary();
      aliasedSecondary.branches[secondaryTuple.key] = { ...aliasedSecondary.branches[c.primaryKey] };
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: aliasedSecondary }),
        /duplicate orderId/,
        `${c.scenarioId}: must reject aliased duplicate branch tuple`,
      );

      const protoAlias = makeSummary();
      protoAlias.branches = JSON.parse(
        `${JSON.stringify(protoAlias.branches).slice(0, -1)},"__proto__":${JSON.stringify(protoAlias.branches[c.primaryKey])}}`,
      );
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: protoAlias }),
        /summary\.branches keys must exactly match/,
        `${c.scenarioId}: must reject smuggled JSON __proto__ branch key`,
      );

      const missingBranchesFallback = {
        runId,
        gitHead,
        externalOrderId: primaryTuple.externalOrderId,
        allowedOrderIds: [...allowedOrderIds],
        chain: { orderId: primaryTuple.orderId, packageId: primaryTuple.packageId, weaverId: primaryTuple.fulfillWeaverId },
      };
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: missingBranchesFallback }),
        /missing branches object/,
        `${c.scenarioId}: must reject omitted branches fallback`,
      );

      const wrongChainWeaver = makeSummary();
      wrongChainWeaver.chain.weaverId = secondaryTuple.fulfillWeaverId;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: wrongChainWeaver }),
        /summary\.chain\.weaverId/,
        `${c.scenarioId}: must reject mismatched optional chain.weaverId`,
      );

      const paddedOrderId = makeSummary();
      paddedOrderId.chain.orderId = ` ${primaryTuple.orderId} `;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: paddedOrderId }),
        /summary\.chain\.orderId/,
        `${c.scenarioId}: must reject whitespace-padded chain.orderId`,
      );

      const omittedAllowed = makeSummary();
      delete omittedAllowed.allowedOrderIds;
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: omittedAllowed }),
        /summary\.allowedOrderIds must be a non-empty string array/,
        `${c.scenarioId}: must reject omitted summary.allowedOrderIds`,
      );

      const smuggledCard = makeSummary();
      smuggledCard.allowedOrderIds.push("6222020200119988");
      fs.writeFileSync(
        path.join(dir, "00-doctor.json"),
        JSON.stringify({ runId, gitHead, strictAuth: true, allowedOrderIds: smuggledCard.allowedOrderIds }),
        "utf8",
      );
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: c.scenarioId, runDir: dir, summary: smuggledCard }),
        /summary\.allowedOrderIds must exactly match scenario branch externalOrderIds/,
        `${c.scenarioId}: must reject smuggled bank card in allowedOrderIds`,
      );
      fs.writeFileSync(
        path.join(dir, "00-doctor.json"),
        JSON.stringify({ runId, gitHead, strictAuth: true, allowedOrderIds }),
        "utf8",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const p0Dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-08-p0-"));
  const extSnapTargetDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-08-sym-"));
  try {
    const runId = "bp16-08-p0";
    const gitHead = "085215dc";
    const extReal = "6926123287248623001";
    const extForged = "6926123287248623999";
    const realTuple = { orderId: "ord_p0_1", packageId: "pkg_p0_1", externalOrderId: extReal, fulfillWeaverId: "usr_p0_1" };
    writeSnapshotBundle(p0Dir, runId, gitHead, [realTuple], { externalOrderId: extReal });

    const validP0 = {
      runId,
      gitHead,
      externalOrderId: extReal,
      chain: { orderId: realTuple.orderId, packageId: realTuple.packageId, weaverId: realTuple.fulfillWeaverId },
    };
    assert.doesNotThrow(() =>
      assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P0-single-order", runDir: p0Dir, summary: validP0 }),
    );

    const p0InjectedBranchesWithForgedExt = {
      ...structuredClone(validP0),
      externalOrderId: extForged,
      branches: { control: { ...realTuple } },
    };
    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P0-single-order", runDir: p0Dir, summary: p0InjectedBranchesWithForgedExt }),
      /must not declare summary\.branches/,
      "P0 must reject injected branches + forged top-level externalOrderId",
    );

    const p0InjectedBranchesMatching = {
      ...structuredClone(validP0),
      branches: { control: { ...realTuple } },
    };
    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P0-single-order", runDir: p0Dir, summary: p0InjectedBranchesMatching }),
      /must not declare summary\.branches/,
      "P0 must reject injected branches even when externalOrderId matches",
    );

    for (const badBranches of [{}, null, []]) {
      assert.throws(
        () =>
          assertBundleCrossSnapshotProvenanceAndOwnership({
            scenarioId: "P0-single-order",
            runDir: p0Dir,
            summary: { ...structuredClone(validP0), branches: badBranches },
          }),
        /must not declare summary\.branches/,
      );
    }

    assert.throws(
      () =>
        assertBundleCrossSnapshotProvenanceAndOwnership({
          scenarioId: "P0-single-order",
          runDir: p0Dir,
          summary: { ...structuredClone(validP0), allowedOrderIds: [extReal, "6222020200119988"] },
        }),
      /summary\.allowedOrderIds must exactly match/,
    );

    fs.writeFileSync(
      path.join(p0Dir, "00-doctor.json"),
      JSON.stringify({ runId, gitHead, strictAuth: true, externalOrderId: extForged }),
      "utf8",
    );
    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P0-single-order", runDir: p0Dir, summary: validP0 }),
      /00-doctor\.json externalOrderId mismatch/,
    );
    fs.writeFileSync(
      path.join(p0Dir, "00-doctor.json"),
      JSON.stringify({ runId, gitHead, strictAuth: true, externalOrderId: extReal }),
      "utf8",
    );

    assert.throws(
      () =>
        assertBundleCrossSnapshotProvenanceAndOwnership({
          scenarioId: "P0-single-order",
          runDir: p0Dir,
          summary: { ...structuredClone(validP0), externalOrderId: extForged },
        }),
      /00-doctor\.json externalOrderId mismatch|order\.externalOrderId mismatch|expected 1 unique order/,
    );

    const badTarget = path.join(extSnapTargetDir, "bogus.json");
    fs.writeFileSync(badTarget, JSON.stringify({ runId: "other", gitHead: "deadbeef", collections: {} }), "utf8");
    const symSnap = path.join(p0Dir, "db-snapshot-step01-symlink.json");
    fs.symlinkSync(badTarget, symSnap);
    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P0-single-order", runDir: p0Dir, summary: validP0 }),
      /must be a regular file/,
    );
    fs.rmSync(symSnap);

    writeSnapshotBundle(
      p0Dir,
      runId,
      gitHead,
      [realTuple],
      { externalOrderId: extReal },
      [{ _id: `douyin_online:${extForged}`, orderId: realTuple.orderId, packageId: realTuple.packageId, indexPurpose: "fulfillment" }],
    );
    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P0-single-order", runDir: p0Dir, summary: validP0 }),
      /expected 1 unique externalOrderIndex/,
    );

    assert.throws(
      () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P3-real-store-wave1", runDir: p0Dir, summary: validP0 }),
      /unsupported scenario/,
    );
  } finally {
    fs.rmSync(p0Dir, { recursive: true, force: true });
    fs.rmSync(extSnapTargetDir, { recursive: true, force: true });
  }
});

test("bank payout CSV validators enforce exact single UTF-8 BOM before parseCsvText and export shared assertLedgerPair (#391)", () => {
  const fixture = buildSyntheticAcceptanceFixture();
  const singleBomText = fixture.rawCsvBuf.toString("utf8");
  const noBomText = singleBomText.replace(/^\uFEFF/, "");
  const doubleBomText = `\uFEFF${singleBomText}`;
  const noBomBuf = Buffer.from(noBomText, "utf8");
  const doubleBomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fixture.rawCsvBuf]);

  const excelSafeBody = noBomText
    .replace(`,${fixture.seedCardNo},`, `,\t${fixture.seedCardNo},`)
    .replace(`,${fixture.targetCardNo},`, `,\t${fixture.targetCardNo},`);
  const validExcelSafe = `\uFEFF${excelSafeBody}`;
  const noBomExcelSafe = excelSafeBody;
  const doubleBomExcelSafe = `\uFEFF\uFEFF${excelSafeBody}`;

  const validExportArgs = (overrides = {}) => ({
    rawCsvBuf: fixture.rawCsvBuf,
    redownloadCsvContent: singleBomText,
    excelSafeCsvContent: validExcelSafe,
    batchDoc: structuredClone(fixture.batchExported),
    snap: fixture.snapFinal,
    targetWeaver: {
      userId: fixture.targetWeaverId,
      weaverNo: fixture.targetWeaverNo,
      realName: fixture.targetRealName,
      fullCardNo: fixture.targetCardNo,
    },
    targetPkgId: fixture.pkgId,
    expectedBatchId: fixture.batchId,
    expectedPeriodLabel: fixture.expectedPeriodLabel,
    expectedCardsByWeaverId: fixture.expectedCardsByWeaverId,
    ...(fixture.bankCryptoSecret ? { bankCryptoSecret: fixture.bankCryptoSecret } : {}),
    ...overrides,
  });

  const assertExactSingleUtf8Bom = financeValidators.assertExactSingleUtf8Bom;
  assert.equal(typeof assertExactSingleUtf8Bom, "function", "financeValidators must export assertExactSingleUtf8Bom");
  assert.equal(assertExactSingleUtf8Bom(singleBomText, "bank-str"), noBomText);
  assert.equal(assertExactSingleUtf8Bom(fixture.rawCsvBuf, "bank-buf"), noBomText);
  assert.equal(assertExactSingleUtf8Bom(new Uint8Array(fixture.rawCsvBuf), "bank-u8"), noBomText);
  assert.throws(() => assertExactSingleUtf8Bom(noBomText, "bank-no-bom-str"), /missing leading UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(noBomBuf, "bank-no-bom-buf"), /missing leading UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(doubleBomText, "bank-double-bom-str"), /double UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(doubleBomBuf, "bank-double-bom-buf"), /double UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(`\uFEFF\uFEFF\uFEFF${noBomText}`, "bank-triple-bom"), /double UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom("", "bank-empty"), /empty/);
  assert.throws(() => assertExactSingleUtf8Bom("\uFEFF", "bank-bom-only"), /empty/);
  assert.throws(() => assertExactSingleUtf8Bom(Buffer.from([0xef, 0xbb, 0xbf]), "bank-bom-only-buf"), /empty/);
  assert.throws(() => assertExactSingleUtf8Bom(Buffer.from([0xef, 0xbb, 0xbf, 0x80, 0x80]), "bank-bad-utf8"), /not valid UTF-8/);
  assert.throws(() => assertExactSingleUtf8Bom(`\uFEFF \uFEFF${noBomText}`, "bank-bom-after-space"), /extra UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(`\uFEFF\r\n\uFEFF${noBomText}`, "bank-bom-after-crlf"), /extra UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(`\uFEFF${noBomText.replace("\r\n", "\r\n\uFEFF")}`, "bank-data-row-bom"), /extra UTF-8 BOM/);
  assert.throws(() => assertExactSingleUtf8Bom(`\uFEFFa,b\r\n1,\uD800`, "bank-lone-surrogate"), /lone UTF-16 surrogate/);
  const detachedBacking = new ArrayBuffer(16);
  const detachedView = new Uint8Array(detachedBacking);
  detachedView.set([0xef, 0xbb, 0xbf, 0x61, 0x2c, 0x62]);
  detachedBacking.transfer();
  assert.throws(
    () => assertExactSingleUtf8Bom(detachedView, "bank-detached-u8"),
    (err) => err instanceof assert.AssertionError && /detached/.test(err.message),
  );

  assert.doesNotThrow(() => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs()));
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ rawCsvBuf: noBomBuf, redownloadCsvContent: noBomText })),
    /missing leading UTF-8 BOM/,
  );
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ rawCsvBuf: doubleBomBuf, redownloadCsvContent: doubleBomText })),
    /double UTF-8 BOM/,
  );
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ redownloadCsvContent: doubleBomText })),
    /double UTF-8 BOM/,
  );
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ excelSafeCsvContent: noBomExcelSafe })),
    /missing leading UTF-8 BOM/,
  );
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ excelSafeCsvContent: doubleBomExcelSafe })),
    /double UTF-8 BOM/,
  );
  const tabLeakedStd = `\uFEFF${excelSafeBody}`;
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ rawCsvBuf: Buffer.from(tabLeakedStd, "utf8"), redownloadCsvContent: tabLeakedStd })),
    /without tab prefix/,
  );
  const dirtyExcelSafeNonCard = validExcelSafe.replace("\r\n", "\r\n\t");
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ excelSafeCsvContent: dirtyExcelSafeNonCard })),
    /differs from standard CSV/,
  );
  assert.throws(
    () => financeValidators.assertExportedBankCsvAndRedownload(validExportArgs({ excelSafeCsvContent: `\uFEFF${noBomText.split("\r\n")[0]}\r\n"unclosed,${fixture.seedCardNo}` })),
    (err) => err instanceof assert.AssertionError && /未闭合/.test(err.message),
  );

  const validReceipts = [
    {
      weaverId: fixture.seedWeaverId,
      payeeName: "林织巧",
      cardNoOrMask: fixture.seedCardNo,
      amountFen: 6000,
      status: "RETURNED",
      returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
    },
    {
      weaverId: fixture.targetWeaverId,
      payeeName: fixture.targetRealName,
      cardNoOrMask: fixture.targetCardNo,
      amountFen: 2800,
      status: "SUCCESS",
      bankTxnNo: "CMB202701150001",
    },
  ];
  assert.throws(
    () =>
      financeValidators.reconcileBankReturnReceipt({
        rawCsvBuf: noBomBuf,
        batchDoc: fixture.batchExported,
        receipts: validReceipts,
        expectedCardsByWeaverId: fixture.expectedCardsByWeaverId,
        expectedBatchId: fixture.batchId,
      }),
    /missing leading UTF-8 BOM/,
  );
  assert.throws(
    () =>
      financeValidators.reconcileBankReturnReceipt({
        rawCsvBuf: doubleBomBuf,
        batchDoc: fixture.batchExported,
        receipts: validReceipts,
        expectedCardsByWeaverId: fixture.expectedCardsByWeaverId,
        expectedBatchId: fixture.batchId,
      }),
    /double UTF-8 BOM/,
  );
  assert.throws(
    () =>
      financeValidators.reconcileBankReturnReceipt({
        rawCsvBuf: Buffer.from(tabLeakedStd, "utf8"),
        batchDoc: fixture.batchExported,
        receipts: validReceipts,
        expectedCardsByWeaverId: fixture.expectedCardsByWeaverId,
        expectedBatchId: fixture.batchId,
      }),
    /BANK_RECEIPT_CSV_CARD_NOT_UNMASKED/,
  );

  const redactedNoBom = fixture.redactedCsvText.replace(/^\uFEFF/, "");
  const redactedDoubleBom = `\uFEFF${fixture.redactedCsvText}`;
  assert.throws(
    () =>
      financeValidators.assertRedactedBankCsvMatchesBatch({
        redactedCsvText: redactedNoBom,
        batchDoc: fixture.batchFinal,
        snap: fixture.snapFinal,
        expectedBatchId: fixture.batchId,
      }),
    /missing leading UTF-8 BOM/,
  );
  assert.throws(
    () =>
      financeValidators.assertRedactedBankCsvMatchesBatch({
        redactedCsvText: redactedDoubleBom,
        batchDoc: fixture.batchFinal,
        snap: fixture.snapFinal,
        expectedBatchId: fixture.batchId,
      }),
    /double UTF-8 BOM/,
  );

  const validBankReceiptDoc = {
    batchId: fixture.batchId,
    exportedTotalFen: Number(fixture.batchFinal.totalAmountFen),
    batchCreatedAtUtcMs: Number(fixture.batchFinal.createdAt),
    reconciledAtUtcMs: Number(fixture.batchFinal.createdAt) + 100,
    receipts: [
      {
        weaverId: fixture.seedWeaverId,
        payeeName: "林织巧",
        cardNoOrMask: `${fixture.seedCardNo.slice(0, 6)}******${fixture.seedCardNo.slice(-4)}`,
        amountFen: 6000,
        status: "RETURNED",
        returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET",
      },
      {
        weaverId: fixture.targetWeaverId,
        payeeName: fixture.targetRealName,
        cardNoOrMask: `${fixture.targetCardNo.slice(0, 6)}******${fixture.targetCardNo.slice(-4)}`,
        amountFen: 2800,
        status: "SUCCESS",
        bankTxnNo: "CMB202701150001",
      },
    ],
  };
  assert.throws(
    () =>
      financeValidators.assertRedactedBankReturnReceiptMatchesBatch({
        bankReceiptDoc: validBankReceiptDoc,
        redactedCsvText: redactedNoBom,
        batchDoc: fixture.batchFinal,
        snap: fixture.snapFinal,
        expectedBatchId: fixture.batchId,
      }),
    /missing leading UTF-8 BOM/,
  );
  assert.throws(
    () =>
      financeValidators.assertRedactedBankReturnReceiptMatchesBatch({
        bankReceiptDoc: validBankReceiptDoc,
        redactedCsvText: redactedDoubleBom,
        batchDoc: fixture.batchFinal,
        snap: fixture.snapFinal,
        expectedBatchId: fixture.batchId,
      }),
    /double UTF-8 BOM/,
  );
  const redactedBadHeader = `\uFEFFbad,header,cols,here\r\n${fixture.redactedCsvText.slice(1).split("\r\n").slice(1).join("\r\n")}`;
  assert.throws(
    () =>
      financeValidators.assertRedactedBankReturnReceiptMatchesBatch({
        bankReceiptDoc: validBankReceiptDoc,
        redactedCsvText: redactedBadHeader,
        batchDoc: fixture.batchFinal,
        snap: fixture.snapFinal,
        expectedBatchId: fixture.batchId,
      }),
    /Unexpected redacted CSV header/,
  );

  const assertLedgerPair = financeValidators.assertLedgerPair;
  assert.equal(typeof assertLedgerPair, "function", "financeValidators must export assertLedgerPair");
  const entries = fixture.snapFinal.collections.ledgerEntries ?? [];
  const craftEntry = assertLedgerPair(
    entries,
    `accrue:${fixture.pkgId}`,
    "EXP_CRAFT_COST",
    "LIAB_WEAVER_PAYABLE",
    2800,
    fixture.targetWeaverId,
    "cr",
    "unit",
  );
  assert.equal(craftEntry._id, `accrue:${fixture.pkgId}`);
  assert.throws(
    () =>
      assertLedgerPair(
        entries,
        `accrue:${fixture.pkgId}`,
        "EXP_CRAFT_COST",
        "LIAB_WEAVER_PAYABLE",
        2801,
        fixture.targetWeaverId,
        "cr",
        "unit",
      ),
    /ledger lines mismatch/,
  );
  assert.throws(
    () => assertLedgerPair(entries, "missing_entry", "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, undefined, undefined, "unit"),
    /expected 1 ledger entry/,
  );
  const unlinkedEntry = [{
    _id: "accrue:pkg_unlinked",
    lines: [
      { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
      { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800 },
    ],
  }];
  assert.throws(
    () => assertLedgerPair(unlinkedEntry, "accrue:pkg_unlinked", "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, "usr_w1"),
    /invalid or missing subSide/,
  );
  assert.throws(
    () => assertLedgerPair(unlinkedEntry, "accrue:pkg_unlinked", "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, "usr_w1", "CR"),
    /invalid or missing subSide/,
  );
  assert.throws(
    () => assertLedgerPair([null, ...entries], `accrue:${fixture.pkgId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, fixture.targetWeaverId, "cr"),
    (err) => err instanceof assert.AssertionError && /array of objects/.test(err.message),
  );
  assert.throws(
    () => assertLedgerPair(["junk", ...entries], `accrue:${fixture.pkgId}`, "EXP_CRAFT_COST", "LIAB_WEAVER_PAYABLE", 2800, fixture.targetWeaverId, "cr"),
    (err) => err instanceof assert.AssertionError && /array of objects/.test(err.message),
  );

  assert.deepEqual(parseCsvText("a,b\r\n1,2")[0], ["a", "b"]);
  assert.deepEqual(parseCsvText("\uFEFFa,b\r\n1,2")[0], ["a", "b"]);
});

test("validators exports shared readJsonObject and assertNoNegativeYarnFloorOverride (#387)", () => {
  assert.equal(typeof acceptanceValidators.readJsonObject, "function", "validators must export readJsonObject");
  assert.equal(
    typeof acceptanceValidators.assertNoNegativeYarnFloorOverride,
    "function",
    "validators must export assertNoNegativeYarnFloorOverride",
  );

  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-09-helper-"));
  try {
    const objFile = path.join(helperDir, "obj.json");
    const arrFile = path.join(helperDir, "arr.json");
    fs.writeFileSync(objFile, '{"ok":true}', "utf8");
    fs.writeFileSync(arrFile, "[1,2,3]", "utf8");
    assert.deepEqual(acceptanceValidators.readJsonObject(objFile), { ok: true });
    assert.throws(() => acceptanceValidators.readJsonObject(arrFile), /Expected JSON object/);

    assert.doesNotThrow(() =>
      acceptanceValidators.assertNoNegativeYarnFloorOverride([{ value: { allowNegativeYarnFloorFen: 0 } }], "unit", "config"),
    );
    assert.throws(
      () =>
        acceptanceValidators.assertNoNegativeYarnFloorOverride(
          [{ value: { allowNegativeYarnFloorFen: -400 } }],
          "unit",
          "config",
        ),
      /F-4 config override/,
    );
  } finally {
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});

test("P0 12-step verifyRunArtifacts rejects all 7 domain blind spots (#387)", async (t) => {
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-09-p0-"));
  try {
    const runId = "bp16-09-p0-run";
    const gitHead = "51033fec";
    const externalOrderId = "6926123287248629001";
    const orderId = "ord_p0_bp09";
    const pkgId = "pkg_p0_bp09";
    const weaverId = "usr_p0_w1";
    const weaverNo = "ZJ26901";
    const weaverName = "织九";
    const seedWeaverId = "usr_w_live_01";
    const reviewId = "rev_p0_bp09";
    const reviewerId = "revacc_rev_01";
    const bagCode = "BAG-P0-09";
    const trackingNo = "YD90000001";
    const batchId = "batch_20270114";

    const baseMs = Date.UTC(2027, 0, 1, 2, 0, 0);
    const offeredAt = baseMs;
    const expireAt = offeredAt + 3_600_000;
    const acceptedAt = offeredAt + 60_000;
    const reviewCreatedAt = acceptedAt + 60_000;
    const reviewDecidedAt = reviewCreatedAt + 60_000;
    const boundAt = reviewDecidedAt + 60_000;
    const labelVerifiedAt = boundAt + 60_000;
    const pickedUpAt = labelVerifiedAt + 120_000;
    const externalSignMs = pickedUpAt + 3_600_000;
    const reconcileNowMs = externalSignMs + 360_000;
    const settleEligibleAt = externalSignMs + 7 * 86_400_000;
    const craftAccruedAt = settleEligibleAt + 15_000;
    const batchCreatedAt = Date.UTC(2027, 0, 14, 2, 0, 0);
    const reconciledAt = batchCreatedAt + 60_000;
    const batchPaidAt = reconciledAt + 60_000;

    const p0Contract = getScenarioEvidenceContract("P0-single-order");
    assert(p0Contract);
    const pngBase = makeSolidPng(20, 20, [20, 40, 60]);
    const stepFiles = p0Contract.requiredStepEvidence.flat();
    const allStaticFiles = new Set([...stepFiles, ...p0Contract.requiredBundleFiles]);
    let imgSeq = 1;
    for (const fileName of allStaticFiles) {
      if (/\.(?:png|jpg|jpeg)$/i.test(fileName)) {
        fs.writeFileSync(path.join(tmpRun, fileName), Buffer.concat([pngBase, Buffer.alloc(600 + imgSeq * 7, imgSeq % 251)]));
        imgSeq++;
      } else if (fileName.endsWith(".log")) {
        fs.writeFileSync(path.join(tmpRun, fileName), "ok\n", "utf8");
      } else if (fileName === "00-doctor.json") {
        fs.writeFileSync(
          path.join(tmpRun, fileName),
          JSON.stringify({ runId, gitHead, strictAuth: true, externalOrderId }),
          "utf8",
        );
      } else if (
        fileName !== "db-snapshot-step09-core-fulfillment.json" &&
        fileName !== "db-snapshot-step10-unsign-control.json" &&
        fileName !== "db-snapshot-final.json" &&
        fileName !== "bank-payout-redacted.csv" &&
        fileName !== "bank-receipt-controls.json" &&
        fileName !== "bank-return-receipt-redacted.json" &&
        fileName !== "mp-console.log"
      ) {
        fs.writeFileSync(path.join(tmpRun, fileName), JSON.stringify({ ok: true }), "utf8");
      }
    }
    fs.writeFileSync(path.join(tmpRun, "mp-console.log"), "[P0_PROBE_1]\n[P0_PROBE_2]\n", "utf8");
    fs.writeFileSync(
      path.join(tmpRun, "bank-receipt-controls.json"),
      JSON.stringify({
        negativeControls: {
          missingReceiptRow: "rejected: ok",
          amountMismatch: "rejected: ok",
          wrongTargetCardSameLast4: "rejected: ok",
          wrongReturnedCardSameLast4: "rejected: ok",
          sameDayOtherBatchInMemo: "rejected: ok",
        },
      }),
      "utf8",
    );

    const makeSnapshotsAndDocs = () => {
      const baseSeedAccrue = [
        {
          _id: "accrue:pkg_seed_01",
          eventType: "craft_accrue",
          bizId: "pkg_seed_01",
          createdAt: offeredAt - 20_000,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 3000, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 3000, subAccountId: seedWeaverId },
          ],
        },
        {
          _id: "accrue:pkg_seed_02",
          eventType: "craft_accrue",
          bizId: "pkg_seed_02",
          createdAt: offeredAt - 10_000,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 3000, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 3000, subAccountId: seedWeaverId },
          ],
        },
      ];
      const step9Ledger = [
        ...baseSeedAccrue,
        {
          _id: `accrue_yarn:${pkgId}`,
          eventType: "yarn_accrue_ship",
          bizId: pkgId,
          createdAt: pickedUpAt,
          lines: [
            { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
            { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: weaverId },
          ],
        },
        {
          _id: `ship_fee:${pkgId}`,
          eventType: "shipping_fee_reconcile",
          bizId: pkgId,
          createdAt: pickedUpAt + 1000,
          lines: [
            { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
            { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
          ],
        },
      ];
      const finalLedger = [
        ...step9Ledger,
        {
          _id: `accrue:${pkgId}`,
          eventType: "craft_accrue",
          bizId: pkgId,
          createdAt: craftAccruedAt,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: weaverId },
          ],
        },
        {
          _id: `payout:${batchId}:${weaverId}`,
          eventType: "payout",
          bizId: batchId,
          settlementBatchId: batchId,
          payeeId: weaverId,
          createdAt: batchPaidAt,
          lines: [
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: weaverId },
            { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
          ],
        },
      ];

      const makeCommon = () => ({
        runId,
        gitHead,
        collections: {
          orders: [{ _id: orderId, externalOrderId, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: 5800, status: "paid" }],
          externalOrderIndex: [{ _id: `douyin_online:${externalOrderId}`, orderId, packageId: pkgId, indexPurpose: "fulfillment" }],
          orderPackages: [
            {
              _id: pkgId,
              orderIds: [orderId],
              externalOrderIds: [externalOrderId],
              assignedWeaverId: weaverId,
              attemptCount: 1,
              reviewMode: "required",
              bagQrCode: bagCode,
              status: "shipped",
              acceptedAt,
              shippedAt: pickedUpAt,
            },
            { _id: "pkg_seed_01", assignedWeaverId: seedWeaverId, status: "settled_ready" },
            { _id: "pkg_seed_02", assignedWeaverId: seedWeaverId, status: "settled_ready" },
          ],
          dispatchOffers: [
            {
              _id: `${pkgId}_1`,
              packageId: pkgId,
              attemptNo: 1,
              weaverId,
              status: "accepted",
              offeredAt,
              expireAt,
              respondedAt: acceptedAt,
            },
          ],
          photoReviews: [
            {
              _id: reviewId,
              scene: "shipment_qc",
              targetId: pkgId,
              weaverId,
              status: "approved",
              duplicateFlag: false,
              verdict: "exquisite",
              finalDecisionBy: reviewerId,
              imageHashes: ["hash_front_p0_01", "hash_side_p0_02"],
              createdAt: reviewCreatedAt,
              decidedAt: reviewDecidedAt,
            },
          ],
          reviewDecisions: [
            {
              _id: `rdec_${reviewId}_${reviewerId}`,
              reviewId,
              reviewerId,
              verdict: "exquisite",
              createdAt: reviewDecidedAt,
            },
          ],
          reviewers: [{ _id: reviewerId, username: "rev_01", status: "active" }],
          bagStickers: [{ _id: `bs_${bagCode}`, code: bagCode, weaverId, status: "bound", boundPackageId: pkgId, boundAt }],
          shipments: [
            {
              _id: `ship_${pkgId}`,
              packageId: pkgId,
              trackingNo,
              status: "in_transit",
              labelVerifiedAt,
              pickedUpAt,
              shippingCostFen: 350,
            },
          ],
          users: [
            { _id: weaverId, weaverNo, realName: weaverName, bankCardLast4: "7761", bankName: "招商银行嘉兴分行" },
            { _id: seedWeaverId, weaverNo: "WV-JZH-001", realName: "林织巧", bankCardLast4: "8821", bankName: "招商银行嘉兴分行" },
          ],
          weaverAccounts: [
            { _id: `wa_${weaverId}`, userId: weaverId, payableBalanceFen: 0, yarnPoolBalanceFen: 400 },
            { _id: `wa_${seedWeaverId}`, userId: seedWeaverId, payableBalanceFen: 6000, yarnPoolBalanceFen: 0 },
          ],
          settlementBatches: [],
          ledgerEntries: structuredClone(step9Ledger),
          auditLog: [
            { _id: "aud_s9_1", action: "importDouyinLogistics", summary: "回导抖店物流：待揽收单号 0 单，实揽发货 1 单，签收 0 单", createdAt: pickedUpAt + 500 },
          ],
          config: [],
        },
      });

      const snapStep9 = makeCommon();
      const snapStep10 = makeCommon();
      snapStep10.collections.auditLog.push({
        _id: "aud_s10_zero",
        action: "importDouyinLogistics",
        summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 0 单",
        createdAt: pickedUpAt + 200_000,
      });

      const snapFinal = makeCommon();
      snapFinal.collections.orders[0].status = "fulfilled";
      snapFinal.collections.orderPackages[0] = {
        ...snapFinal.collections.orderPackages[0],
        status: "settled",
        signedAt: externalSignMs,
        settleEligibleAt,
        settledBatchId: batchId,
      };
      snapFinal.collections.shipments[0].status = "signed";
      snapFinal.collections.ledgerEntries = structuredClone(finalLedger);
      snapFinal.collections.settlementBatches = [
        {
          _id: batchId,
          status: "paid",
          payeeCount: 2,
          totalAmountFen: 8800,
          createdAt: batchCreatedAt,
          paidAt: batchPaidAt,
          items: [
            { weaverId: seedWeaverId, weaverNo: "WV-JZH-001", realName: "林织巧", amountFen: 6000, packageIds: ["pkg_seed_01", "pkg_seed_02"], status: "failed", failReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
            { weaverId, weaverNo, realName: weaverName, amountFen: 2800, packageIds: [pkgId], status: "paid", paidAt: batchPaidAt },
          ],
        },
      ];
      snapFinal.collections.auditLog = [
        ...snapStep10.collections.auditLog,
        { _id: "aud_s10_pos", action: "importDouyinLogistics", summary: "回导抖店物流：待揽收单号 0 单，实揽发货 0 单，签收 1 单", createdAt: reconcileNowMs },
      ];
      snapFinal.collections.config = [
        {
          _id: "dailyReconcile",
          value: { ymd: "20270114", reconciledAt: batchPaidAt + 500, ok: true, settledReadyCount: 0, failedCount: 0, reconciledWeavers: 2, mismatchCount: 0, mismatches: [] },
        },
        { _id: "cronJob_dailySettleAndReconcile", status: "succeeded" },
      ];

      const bankCsv = `\uFEFF${[
        "收款户名,收款银行账号,金额(元),备注(附订单台账批次)",
        `林织巧,621483******8821,60.00,WV-JZH-001-202701上·无限天真委托加工费·${batchId}·共2包·招商银行嘉兴分行`,
        `${weaverName},621483******7761,28.00,${weaverNo}-202701上·无限天真委托加工费·${batchId}·共1包·招商银行嘉兴分行`,
      ].join("\r\n")}\r\n`;

      const bankReceipt = {
        batchId,
        exportedTotalFen: 8800,
        batchCreatedAtUtcMs: batchCreatedAt,
        reconciledAtUtcMs: reconciledAt,
        receipts: [
          { weaverId: seedWeaverId, payeeName: "林织巧", cardNoOrMask: "621483******8821", amountFen: 6000, status: "RETURNED", returnReason: "SIM_ACCOUNT_FROZEN_RETURN_TICKET" },
          { weaverId, payeeName: weaverName, cardNoOrMask: "621483******7761", amountFen: 2800, status: "SUCCESS", bankTxnNo: "CMB202701140001" },
        ],
      };

      const steps = p0Contract.requiredStepEvidence.map((req, idx) => ({
        step: `${idx + 1}　步骤`,
        verdict: "通过",
        evidence: req.join(", "),
      }));
      const screenshots = [...allStaticFiles].filter((f) => /\.(?:png|jpg|jpeg)$/i.test(f)).sort();

      const summary = {
        ok: true,
        runId,
        gitHead,
        externalOrderId,
        chain: {
          orderId,
          packageId: pkgId,
          weaverId,
          weaverNo,
          reviewId,
          bagCode,
          trackingNo,
          settlementBatchId: batchId,
          returnedPayeeWeaverId: seedWeaverId,
          returnedPayeeRetainedFen: 6000,
        },
        clockChecks: {
          offerRemainMin: 58,
          clockSamplingDeltaMs: 120,
          step6EtaText: "预计今天下午 5 点前上门取件",
          step8EtaText: "预计今天下午 5 点前快递员上门取件",
          externalSignMs,
          reconcileNowMs,
        },
        previewAudit: {
          spy: {
            isMocked: false,
            callCount: 2,
            successCount: 2,
            failCount: 0,
            calls: [
              { current: "http://127.0.0.1/f.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] },
              { current: "http://127.0.0.1/s.png", urls: ["http://127.0.0.1/f.png", "http://127.0.0.1/s.png"] },
            ],
          },
        },
        modalAudit: { isMocked: false, callCount: 1, confirmCount: 1, cancelCount: 0, titles: ["退出审核"] },
        freightAudit: { twinNetFreightFen: 350, shipmentShippingCostFen: 350, ledgerShipNetFen: 350 },
        dailyReconcile: { ok: true, failedCount: 0, mismatchCount: 0, settledReadyCount: 0, reconciledWeavers: 2, mismatches: [] },
        consoleProbesVerified: ["[P0_PROBE_1]", "[P0_PROBE_2]"],
        screenshots,
        steps,
        evidenceHashes: {},
      };

      return { snapStep9, snapStep10, snapFinal, bankCsv, bankReceipt, summary };
    };

    const writeMutatedBundle = (mutate) => {
      const state = makeSnapshotsAndDocs();
      if (mutate) mutate(state);
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step09-core-fulfillment.json"), JSON.stringify(state.snapStep9), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-step10-unsign-control.json"), JSON.stringify(state.snapStep10), "utf8");
      fs.writeFileSync(path.join(tmpRun, "db-snapshot-final.json"), JSON.stringify(state.snapFinal), "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-payout-redacted.csv"), state.bankCsv, "utf8");
      fs.writeFileSync(path.join(tmpRun, "bank-return-receipt-redacted.json"), JSON.stringify(state.bankReceipt), "utf8");
      const files = fs.readdirSync(tmpRun).filter((f) => f !== "summary.json").sort();
      state.summary.evidenceHashes = Object.fromEntries(files.map((f) => [f, sha256Hex(fs.readFileSync(path.join(tmpRun, f)))]));
      fs.writeFileSync(path.join(tmpRun, "summary.json"), JSON.stringify(state.summary), "utf8");
    };

    await t.test("control: valid complete 12-step P0 bundle passes", async () => {
      writeMutatedBundle();
      const okRes = await verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun });
      assert.equal(okRes.outcome, "passed");
      assert.equal(okRes.financialSummary?.orderPaidFen, 5800);
      assert.equal(okRes.financialSummary?.returnedRetainedFen, 6000);
    });

    await t.test("blindspot 1: order totalPaidFen mutated to 1 across all 3 snapshots is rejected", async () => {
      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) s.collections.orders[0].totalPaidFen = 1;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /totalPaidFen/);
    });

    await t.test("blindspot 2: deleted or duplicated dispatchOffers are rejected", async () => {
      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) s.collections.dispatchOffers = [];
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /dispatchOffer/);

      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) {
          s.collections.dispatchOffers.push({ ...structuredClone(s.collections.dispatchOffers[0]), _id: `${pkgId}_2`, attemptNo: 2 });
        }
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /dispatchOffer/);
    });

    await t.test("blindspot 3: deleted photoReviews, archived_skip, and self-review are rejected", async () => {
      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) s.collections.photoReviews = [];
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /photoReview/);

      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) {
          s.collections.photoReviews[0].status = "archived_skip";
          s.collections.photoReviews[0].finalDecisionBy = "system_skip_archive";
        }
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /archived_skip|approved/);

      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) {
          s.collections.photoReviews[0].finalDecisionBy = weaverId;
          s.collections.reviewDecisions[0].reviewerId = weaverId;
        }
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /self-review|finalDecisionBy/);

      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) {
          s.collections.reviewers[0].boundUserId = weaverId;
        }
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /self-review|boundUserId/);
    });

    await t.test("blindspot 4: missing labelVerifiedAt or duplicate shipment for same package is rejected", async () => {
      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) delete s.collections.shipments[0].labelVerifiedAt;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /labelVerifiedAt/);

      writeMutatedBundle(({ snapFinal }) => {
        snapFinal.collections.shipments.push({ ...structuredClone(snapFinal.collections.shipments[0]), _id: `ship_${pkgId}_dup`, trackingNo: "YD90000002" });
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /shipment/);
    });

    await t.test("blindspot 5: Step 9 package/shipment rolled back to ready_to_ship/pickup_scheduled is rejected", async () => {
      writeMutatedBundle(({ snapStep9 }) => {
        snapStep9.collections.orderPackages[0].status = "ready_to_ship";
        snapStep9.collections.shipments[0].status = "pickup_scheduled";
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /step09.*shipped|in_transit/);
    });

    await t.test("blindspot 6: early D+1 craft accrual before D+7 settleEligibleAt is rejected", async () => {
      writeMutatedBundle(({ snapFinal }) => {
        const accrue = snapFinal.collections.ledgerEntries.find((e) => e._id === `accrue:${pkgId}`);
        if (accrue) accrue.createdAt = externalSignMs + 86_400_000;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /D\+7|settleEligibleAt/);
    });

    await t.test("blindspot 7: missing returnedPayeeWeaverId or non-6000 retained fen when failed item exists is rejected", async () => {
      writeMutatedBundle(({ summary }) => {
        delete summary.chain.returnedPayeeWeaverId;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /returnedPayeeWeaverId/);

      writeMutatedBundle(({ summary }) => {
        summary.chain.returnedPayeeRetainedFen = 0;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /returnedPayeeRetainedFen|returnedRetainedFen/);
    });

    await t.test("adversarial: blind QC decoy reviewer, empty reviewers, and bound claimedBy are rejected", async () => {
      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) {
          s.collections.reviewers = [
            { _id: "revacc_decoy", username: reviewerId, status: "disabled" },
            { _id: reviewerId, username: "rev_01", status: "active", boundUserId: weaverId },
          ];
        }
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /self-review.*boundUserId/);

      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) s.collections.reviewers = [];
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /active reviewer account/);

      writeMutatedBundle(({ snapStep9, snapStep10, snapFinal }) => {
        for (const s of [snapStep9, snapStep10, snapFinal]) {
          s.collections.reviewers.push({ _id: "revacc_self_claimer", username: "self_claimer", status: "active", boundUserId: weaverId });
          s.collections.photoReviews[0].claimedBy = "revacc_self_claimer";
        }
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /claimedBy reviewer/);
    });

    await t.test("adversarial: Step 9/10 pkg_accrue smuggling, premature state, and string balance coercion are rejected", async () => {
      writeMutatedBundle(({ snapStep9 }) => {
        snapStep9.collections.ledgerEntries.push({
          _id: `pkg_accrue_early:${pkgId}`,
          eventType: "pkg_accrue",
          bizId: pkgId,
          createdAt: pickedUpAt + 2000,
          lines: [
            { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: weaverId },
          ],
        });
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /step09: expected 0 craft accrual/);

      writeMutatedBundle(({ snapStep9 }) => {
        snapStep9.collections.orders[0].status = "fulfilled";
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /step09: expected order\.status=paid/);

      writeMutatedBundle(({ snapStep9 }) => {
        snapStep9.collections.weaverAccounts[0].yarnPoolBalanceFen = "400";
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /step09: weaverAccount\.yarnPoolBalanceFen/);

      writeMutatedBundle(({ snapStep10 }) => {
        snapStep10.collections.weaverAccounts[0].payableBalanceFen = 2800;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /step10: weaverAccount\.payableBalanceFen/);
    });

    await t.test("adversarial: batch exported before D+7 accrual, extra paid payee, or second batch is rejected", async () => {
      writeMutatedBundle((state) => {
        const earlyBatchId = "batch_20270102";
        const earlyCreatedAt = Date.UTC(2027, 0, 2, 2, 0, 0);
        state.snapFinal.collections.settlementBatches[0]._id = earlyBatchId;
        state.snapFinal.collections.settlementBatches[0].createdAt = earlyCreatedAt;
        state.snapFinal.collections.orderPackages[0].settledBatchId = earlyBatchId;
        const pay = state.snapFinal.collections.ledgerEntries.find((e) => e.eventType === "payout");
        if (pay) {
          pay._id = `payout:${earlyBatchId}:${weaverId}`;
          pay.bizId = earlyBatchId;
          pay.settlementBatchId = earlyBatchId;
        }
        state.bankReceipt.batchId = earlyBatchId;
        state.bankReceipt.batchCreatedAtUtcMs = earlyCreatedAt;
        state.bankReceipt.reconciledAtUtcMs = earlyCreatedAt + 60_000;
        state.bankCsv = state.bankCsv.replaceAll(batchId, earlyBatchId);
        state.summary.chain.settlementBatchId = earlyBatchId;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /settlementBatch\.createdAt/);

      writeMutatedBundle(({ snapFinal }) => {
        snapFinal.collections.settlementBatches.push({
          _id: `${batchId}_rogue`,
          status: "paid",
          payeeCount: 1,
          totalAmountFen: 1234,
          createdAt: batchCreatedAt,
          paidAt: batchPaidAt,
          items: [{ weaverId: "usr_rogue", weaverNo: "ZJ999", realName: "越权", amountFen: 1234, packageIds: ["pkg_rogue"], status: "failed" }],
        });
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /expected exactly 1 settlementBatch/);

      writeMutatedBundle((state) => {
        state.snapFinal.collections.settlementBatches[0].items[0].status = "paid";
        state.snapFinal.collections.settlementBatches[0].items[0].paidAt = batchPaidAt;
        state.snapFinal.collections.weaverAccounts[1].payableBalanceFen = 0;
        state.snapFinal.collections.ledgerEntries.push({
          _id: `payout:${batchId}:${seedWeaverId}`,
          eventType: "payout",
          bizId: batchId,
          settlementBatchId: batchId,
          payeeId: seedWeaverId,
          createdAt: batchPaidAt,
          lines: [
            { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 6000, creditFen: 0, subAccountId: seedWeaverId },
            { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 6000 },
          ],
        });
        state.bankReceipt.receipts[0] = {
          weaverId: seedWeaverId,
          payeeName: "林织巧",
          cardNoOrMask: "621483******8821",
          amountFen: 6000,
          status: "SUCCESS",
          bankTxnNo: "CMB202701140002",
        };
        delete state.summary.chain.returnedPayeeWeaverId;
        delete state.summary.chain.returnedPayeeRetainedFen;
      });
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P0-single-order", runDir: tmpRun }), /expected exactly 1 paid settlement batch item/);
    });
  } finally {
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

test("failed runs allow empty externalOrderId and filtered allowedOrderIds while passed receipts strictly require 16-19 digit order IDs (#383)", async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fail-no-oid-repo-"));
  const tmpRun = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-fail-no-oid-run-"));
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
      ...VALIDATOR_HASH_FILES,
    ];
    for (const rel of seedFiles) {
      const abs = path.join(tmpRepo, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, `export const v = 1;\n`, "utf8");
    }
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: seed"]);
    const liveTree = computeWatchedTreeState(tmpRepo);

    const logContent = "TAP version 13\nnot ok 1 - fuzz failed\n";
    fs.writeFileSync(path.join(tmpRun, "01-fuzz-500.tap.log"), logContent, "utf8");
    const logHash = sha256Hex(Buffer.from(logContent, "utf8"));

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        gitHead: liveTree.gitHead,
        shortCommit: liveTree.shortCommit,
        watchedTreeHash: liveTree.watchedTreeHash,
        watchedWorktreeClean: true,
        packageTreeHashes: liveTree.packageTreeHashes,
        runId: "p2-stage1-no-oid",
        externalOrderId: "",
        allowedOrderIds: [],
        failedStep: "1　模糊测试500轮",
        failureClass: "product_bug",
        lastPassedStep: null,
        errorMessage: "fuzz suite exited 1",
        failureDetail: { failedStep: "1　模糊测试500轮", lastPassedStep: null, error: "fuzz suite exited 1" },
        evidenceHashes: { "01-fuzz-500.tap.log": logHash },
        steps: [{ step: "1　模糊测试500轮", verdict: "失败", evidence: "01-fuzz-500.tap.log" }],
      }),
      "utf8",
    );

    const verified = await verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpRun });
    assert.equal(verified.outcome, "failed");
    assert.deepEqual(verified.allowedOrderIds, []);

    const rec = await recordRunFromDirectory({
      repoRoot: tmpRepo,
      scenarioId: "P2-stability-soak",
      runDir: tmpRun,
      commitMilestone: false,
    });
    assert.equal(rec.receipt.outcome, "failed");
    assert.equal(rec.receipt.receiptKind, "local");
    assert.equal(rec.receipt.orderRef.externalOrderId, "");
    assert.deepEqual(rec.receipt.redactionAudit.allowedOrderIds, []);
    assert.equal(rec.receipt.failureClass, "product_bug");
    assert.equal(rec.receipt.firstBreakpoint?.stepId, "1　模糊测试500轮");
    assert.equal(rec.receipt.lastPassedStep, null);
    assert.equal(validateReceiptIntegrity(rec.receipt, "p2-stage1-local-fail").outcome, "failed");

    const evalRes = evaluateScenarioStatus(tmpRepo, "P2-stability-soak", liveTree);
    assert.equal(evalRes.status, "blocked");
    assert.equal(evalRes.source, "local");
    assert.equal(evalRes.firstBreakpoint?.stepId, "1　模糊测试500轮");

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        gitHead: liveTree.gitHead,
        watchedTreeHash: liveTree.watchedTreeHash,
        watchedWorktreeClean: true,
        packageTreeHashes: liveTree.packageTreeHashes,
        runId: "p2-mixed-allowed",
        externalOrderId: "",
        allowedOrderIds: ["", "invalid-token", "6926200087248621581"],
        failedStep: "1　模糊测试500轮",
        failureClass: "harness_bug",
        lastPassedStep: null,
        errorMessage: "HARNESS_BUG_timeout",
        evidenceHashes: { "01-fuzz-500.tap.log": logHash },
        steps: [{ step: "1　模糊测试500轮", verdict: "失败", evidence: "01-fuzz-500.tap.log" }],
      }),
      "utf8",
    );
    const mixedVerified = await verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpRun });
    assert.deepEqual(mixedVerified.allowedOrderIds, ["6926200087248621581"]);

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        gitHead: liveTree.gitHead,
        runId: "p2-bad-nonempty-oid",
        externalOrderId: "not-a-valid-order",
        failedStep: "1　模糊测试500轮",
        failureClass: "product_bug",
        lastPassedStep: null,
        errorMessage: "failed",
        steps: [{ step: "1　模糊测试500轮", verdict: "失败", evidence: "01-fuzz-500.tap.log" }],
      }),
      "utf8",
    );
    await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpRun }), /Invalid externalOrderId/);

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: true,
        gitHead: liveTree.gitHead,
        runId: "p2-pass-empty-oid",
        externalOrderId: "",
        steps: [{ step: "1　模糊测试500轮", verdict: "通过", evidence: "01-fuzz-500.tap.log" }],
      }),
      "utf8",
    );
    await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpRun }), /Invalid externalOrderId/);

    const forgedPassedEmptyOid = makeMinimalValidReceipt(REPO_ROOT, "P0-single-order", {
      orderRef: { externalOrderId: "", orderId: "ord_syn_01", packageId: "pkg_syn_01", settlementBatchId: "batch_20270114" },
    });
    assert.throws(() => validateReceiptIntegrity(forgedPassedEmptyOid, "passed-empty-oid"), /externalOrderId/);

    const forgedFailedBadOid = makeMinimalValidReceipt(REPO_ROOT, "P2-stability-soak", {
      receiptKind: "local",
      outcome: "failed",
      failureClass: "product_bug",
      firstBreakpoint: { stepId: "1　模糊测试500轮", reason: "boom", issueRef: null },
      lastPassedStep: null,
      financialSummary: null,
      orderRef: { externalOrderId: "not-16-digits", orderId: null, packageId: null, settlementBatchId: null },
      redactionAudit: { scannedFiles: 1, piiLeakCount: 0, allowedOrderIds: [] },
    });
    assert.throws(() => validateReceiptIntegrity(forgedFailedBadOid, "failed-bad-oid"), /externalOrderId/);

    for (const [label, extVal] of [
      ["empty_array", []],
      ["single_elem_array", ["6926200087248621581"]],
      ["whitespace_only", "   "],
    ]) {
      fs.writeFileSync(
        path.join(tmpRun, "summary.json"),
        JSON.stringify({
          ok: false,
          verdict: "失败",
          gitHead: liveTree.gitHead,
          runId: `p2-bad-ext-${label}`,
          externalOrderId: extVal,
          allowedOrderIds: [],
          failedStep: "1　模糊测试500轮",
          failureClass: "product_bug",
          errorMessage: "boom",
          evidenceHashes: { "01-fuzz-500.tap.log": logHash },
          steps: [{ step: "1　模糊测试500轮", verdict: "失败", evidence: "01-fuzz-500.tap.log" }],
        }),
        "utf8",
      );
      await assert.rejects(() => verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpRun }), /Invalid externalOrderId/, `expected rejection for ${label}`);
    }

    fs.writeFileSync(
      path.join(tmpRun, "summary.json"),
      JSON.stringify({
        ok: false,
        verdict: "失败",
        gitHead: liveTree.gitHead,
        watchedTreeHash: liveTree.watchedTreeHash,
        watchedWorktreeClean: true,
        packageTreeHashes: liveTree.packageTreeHashes,
        runId: "p2-empty-detail-err",
        externalOrderId: "",
        allowedOrderIds: [],
        failedStep: "1　模糊测试500轮",
        errorMessage: "ENV_BLOCKED_port_busy",
        failureDetail: { failedStep: "1　模糊测试500轮", error: "" },
        evidenceHashes: { "01-fuzz-500.tap.log": logHash },
        steps: [{ step: "1　模糊测试500轮", verdict: "失败", evidence: "01-fuzz-500.tap.log" }],
      }),
      "utf8",
    );
    const envBlockedRec = await recordRunFromDirectory({
      repoRoot: tmpRepo,
      scenarioId: "P2-stability-soak",
      runDir: tmpRun,
      commitMilestone: false,
    });
    assert.equal(envBlockedRec.receipt.failureClass, "env_blocked");
    assert.equal(envBlockedRec.receipt.firstBreakpoint?.reason, "ENV_BLOCKED_port_busy");

    for (const [label, overrides, pattern] of [
      ["passed_non_array_allowedOrderIds", { redactionAudit: { scannedFiles: 1, piiLeakCount: 0, allowedOrderIds: "not-an-array" } }, /allowedOrderIds must be an array/],
      ["passed_nested_array_allowedOrderIds", { redactionAudit: { scannedFiles: 1, piiLeakCount: 0, allowedOrderIds: [["6926123287248621582"]] } }, /invalid allowedOrderId/],
      ["failed_invalid_failureClass", { receiptKind: "local", outcome: "failed", failureClass: "forged_class", firstBreakpoint: { stepId: "1", reason: "r", issueRef: null }, lastPassedStep: null, financialSummary: null, orderRef: { externalOrderId: "", orderId: null, packageId: null, settlementBatchId: null }, redactionAudit: { scannedFiles: 1, piiLeakCount: 0, allowedOrderIds: [] } }, /valid failureClass/],
      ["failed_empty_breakpoint", { receiptKind: "local", outcome: "failed", failureClass: "product_bug", firstBreakpoint: {}, lastPassedStep: null, financialSummary: null, orderRef: { externalOrderId: "", orderId: null, packageId: null, settlementBatchId: null }, redactionAudit: { scannedFiles: 1, piiLeakCount: 0, allowedOrderIds: [] } }, /valid firstBreakpoint/],
      ["failed_numeric_lastPassedStep", { receiptKind: "local", outcome: "failed", failureClass: "product_bug", firstBreakpoint: { stepId: "1", reason: "r", issueRef: null }, lastPassedStep: 123, financialSummary: null, orderRef: { externalOrderId: "", orderId: null, packageId: null, settlementBatchId: null }, redactionAudit: { scannedFiles: 1, piiLeakCount: 0, allowedOrderIds: [] } }, /invalid lastPassedStep/],
    ]) {
      const forged = makeMinimalValidReceipt(REPO_ROOT, "P0-single-order", overrides);
      assert.throws(() => validateReceiptIntegrity(forged, label), pattern, `expected rejection for ${label}`);
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpRun, { recursive: true, force: true });
  }
});

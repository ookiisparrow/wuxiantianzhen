import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runP2StabilitySoakAcceptance } from "../../acceptance/p2StabilitySoakRunner.ts";
import {
  P2_FORMAL_MODELS,
  P2_FUZZ_SUITES,
  P2_SOAK_INVARIANTS,
  validateP2StabilitySoakArtifacts,
} from "../../acceptance/p2StabilitySoakValidators.ts";
import { computeReceiptDigest, evaluateScenarioStatus, localReceiptPath, validateReceiptIntegrity, verifyRunArtifacts } from "../../acceptance/receipt.ts";
import { sha256Hex } from "../../acceptance/redaction.ts";
import { getScenarioEvidenceContract } from "../../acceptance/stepContracts.ts";
import { computeWatchedTreeState } from "../../acceptance/treeHash.ts";
import { VALIDATOR_HASH_FILES } from "../../acceptance/types.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");

function buildSyntheticP2Bundle(runDir) {
  const runId = "p2-syn-01";
  const gitHead = "ee19d9ef";
  const ext1 = "6926200087248621581";
  const ext2 = "6926200087248621582";
  const ext3 = "6926200087248621583";
  const batchId = "batch_20270116";
  const nowMs = Date.UTC(2027, 0, 2, 0, 0, 0);

  const mkLedgerSnap = (extra = {}) => ({
    runId,
    gitHead,
    collections: {
      config: [{ _id: "finance", value: { allowNegativeYarnFloorFen: 0 } }],
      orders: [
        { _id: "ord_1", channel: "douyin_online", externalOrderId: ext1, totalPaidFen: 5800, status: "fulfilled" },
        { _id: "ord_2", channel: "douyin_online", externalOrderId: ext2, totalPaidFen: 5800, status: "fulfilled" },
        { _id: "ord_3", channel: "douyin_online", externalOrderId: ext3, totalPaidFen: 5800, status: "fulfilled" },
      ],
      orderPackages: [
        { _id: "pkg_1", orderIds: ["ord_1"], externalOrderIds: [ext1], assignedWeaverId: "usr_1", status: "settled" },
        { _id: "pkg_2", orderIds: ["ord_2"], externalOrderIds: [ext2], assignedWeaverId: "usr_2", status: "settled" },
        { _id: "pkg_3", orderIds: ["ord_3"], externalOrderIds: [ext3], assignedWeaverId: "usr_3", status: "settled" },
      ],
      externalOrderIndex: [
        { _id: `douyin_online:${ext1}`, orderId: "ord_1", packageId: "pkg_1" },
        { _id: `douyin_online:${ext2}`, orderId: "ord_2", packageId: "pkg_2" },
        { _id: `douyin_online:${ext3}`, orderId: "ord_3", packageId: "pkg_3" },
      ],
      shipments: [
        { _id: "ship_pkg_1", packageId: "pkg_1", trackingNo: "YD001", status: "signed", shippingCostFen: 350 },
        { _id: "ship_pkg_2", packageId: "pkg_2", trackingNo: "YD002", status: "signed", shippingCostFen: 350 },
        { _id: "ship_pkg_3", packageId: "pkg_3", trackingNo: "YD003", status: "signed", shippingCostFen: 350 },
      ],
      weaverStock: [{ _id: "stk_1", weaverId: "usr_1", skuCode: "TZ-SASA-01", availableQty: 1, reservedQty: 0 }],
      weaverAccounts: [
        { _id: "acc_1", userId: "usr_1", yarnPoolBalanceFen: 400, payableBalanceFen: 0, depositFen: 0, prepaidYarnBalanceFen: 0 },
        { _id: "acc_2", userId: "usr_2", yarnPoolBalanceFen: 400, payableBalanceFen: 0, depositFen: 0, prepaidYarnBalanceFen: 0 },
        { _id: "acc_3", userId: "usr_3", yarnPoolBalanceFen: 400, payableBalanceFen: 0, depositFen: 0, prepaidYarnBalanceFen: 0 },
      ],
      ledgerEntries: [
        ...[1, 2, 3].flatMap((i) => [
          {
            _id: `accrue_yarn:pkg_${i}`,
            eventType: "yarn_accrue_ship",
            bizId: `pkg_${i}`,
            createdAt: nowMs + i * 10,
            lines: [
              { accountCode: "EXP_MATERIAL_COST", debitFen: 400, creditFen: 0 },
              { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 400, subAccountId: `usr_${i}` },
            ],
          },
          {
            _id: `ship_fee:pkg_${i}`,
            eventType: "ship_fee",
            bizId: `pkg_${i}`,
            createdAt: nowMs + i * 10 + 1,
            lines: [
              { accountCode: "EXP_SHIPPING_PLATFORM", debitFen: 350, creditFen: 0 },
              { accountCode: "ASSET_DOUYIN_AR", debitFen: 0, creditFen: 350 },
            ],
          },
          {
            _id: `accrue:pkg_${i}`,
            eventType: "craft_accrue",
            bizId: `pkg_${i}`,
            createdAt: nowMs + 1000 + i * 10,
            lines: [
              { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2800, subAccountId: `usr_${i}` },
            ],
          },
          {
            _id: `payout:${batchId}:usr_${i}`,
            eventType: "payout",
            bizId: batchId,
            settlementBatchId: batchId,
            payeeId: `usr_${i}`,
            createdAt: nowMs + 2000 + i * 10,
            lines: [
              { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 2800, creditFen: 0, subAccountId: `usr_${i}` },
              { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 2800 },
            ],
          },
        ]),
      ],
      ...extra,
    },
  });

  const makePreWalSnap = () => ({
    runId,
    gitHead,
    collections: {
      orders: mkLedgerSnap().collections.orders,
      orderPackages: [
        { _id: "pkg_1", orderIds: ["ord_1"], externalOrderIds: [ext1], assignedWeaverId: "usr_1", status: "ready_to_ship" },
        { _id: "pkg_2", orderIds: ["ord_2"], externalOrderIds: [ext2], assignedWeaverId: "usr_2", status: "ready_to_ship" },
        { _id: "pkg_3", orderIds: ["ord_3"], externalOrderIds: [ext3], assignedWeaverId: "usr_3", status: "ready_to_ship" },
      ],
      externalOrderIndex: mkLedgerSnap().collections.externalOrderIndex,
      shipments: [],
    },
  });

  const makePlanBDb = () => {
    const snap = mkLedgerSnap();
    snap.collections.orders = Array.from({ length: 8370 }, (_, i) => ({
      _id: `ord_pb_${i}`,
      channel: "douyin_online",
      externalOrderId: `DY_P2_${String(i).padStart(12, "0")}`,
      totalPaidFen: 5200,
      status: i < 1510 ? "refunded" : "fulfilled",
    }));
    snap.collections.orderPackages = snap.collections.orders.map((o, i) => ({
      _id: `pkg_pb_${i}`,
      orderIds: [o._id],
      externalOrderIds: [o.externalOrderId],
      status: i < 1510 ? "cancelled_full" : "settled",
    }));
    snap.collections.externalOrderIndex = snap.collections.orders.map((o, i) => ({
      _id: `douyin_online:${o.externalOrderId}`,
      orderId: o._id,
      packageId: `pkg_pb_${i}`,
    }));
    snap.collections.shipments = [
      { _id: "ship_pkg_pb_1510", packageId: "pkg_pb_1510", trackingNo: "YD_PB_1", status: "signed", shippingCostFen: 350 },
    ];
    return snap;
  };

  const baseAudit = {
    droppedOrderCount: 0,
    duplicateBookingCount: 0,
    duplicateAccrualCount: 0,
    duplicatePayoutCount: 0,
    negativeStockCount: 0,
    negativePayableCount: 0,
    defaultNegativeYarnCount: 0,
    unbalancedEntryCount: 0,
    accountDriftCount: 0,
    ledgerEntryCount: 12,
    totalDebitFen: 19050,
    totalCreditFen: 19050,
    checkedUsersCount: 3,
    douyinOrdersCount: 3,
  };

  const fuzzJson = {
    ok: true,
    fcNumRuns: 500,
    suites: [...P2_FUZZ_SUITES],
    tests: 25,
    pass: 25,
    fail: 0,
    skipped: 0,
    todo: 0,
  };
  const fuzzTap = [
    "TAP version 13",
    ...Array.from({ length: 25 }, (_, i) => `ok ${i + 1} - fuzz test ${i + 1}`),
    "1..25",
    "# tests 25",
    "# pass 25",
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "",
  ].join("\n");
  const soakJson = {
    ok: true,
    simulation: {
      simulatedHours: 72,
      fiveMinuteWatchdogTicks: 864,
      hourlyDispatchTicks: 72,
      watchdogErrorTicks: 34,
      uncaughtExceptions: 0,
      unexpectedLedgerDriftCount: 0,
      unexpectedDailyReconcileMismatches: 0,
      expiredStuckLeaseCount: 0,
    },
    invariants: Object.fromEntries(P2_SOAK_INVARIANTS.map((k) => [k, { passed: true }])),
  };
  const planBJson = {
    ok: true,
    scale: { weaversSeeded: 150, phase1Orders: 1600, totalDouyinOrders: 8370 },
    p2Thresholds: {
      wave20SyncReconcile: {
        wavesRun: 12,
        rowsPerWave: 20,
        ordersCommitted: 240,
        samplesMs: [100, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220],
        p50Ms: 160,
        p95Ms: 220,
        maxMs: 220,
      },
      livestreamSpike5Min: { spikeOrders: 30, windowSpanMs: 240000, wallMs: 320, droppedOrders: 0, duplicateOrders: 0 },
      backlog100Drain: { backlogOrders: 100, drainWallMs: 2400, promotedToWaitingOrBeyond: 100, dispatchedCount: 100, remainingQueued: 0, deadLetterCount: 0 },
      outOfOrderReplay: {
        probesCount: 8,
        wrongStateCount: 0,
        probes: Array.from({ length: 8 }, (_, i) => ({ name: `probe_${i + 1}`, ok: true, detail: "ok" })),
      },
    },
  };
  const walJson = {
    sigkillSignal: "SIGKILL",
    walStatusAtCrash: "pending_waybill_upload",
    pendingWalBeforeRecovery: 1,
    patrolCyclesToConverge: 1,
    virtualRecoveryMs: 300000,
    pendingWalAfterRecovery: 0,
    stuckDispatchingTasks: 0,
    recoveredTrackingNo: "YD001",
    twinSubmittedPostsFinal: 3,
    concurrentPayoutSettlement: { batchId, concurrentAttempts: 5, actualPayoutCalls: 1, idempotentNoopCount: 4, rejectedCount: 0 },
  };
  const twinChaos = {
    submittedOnlinePosts: [
      { orderIds: [ext1], trackingNos: ["YD001"] },
      { orderIds: [ext2], trackingNos: ["YD002"] },
      { orderIds: [ext3], trackingNos: ["YD003"] },
    ],
  };
  const formalModels = Object.fromEntries(
    P2_FORMAL_MODELS.map((slug) => [slug, { exitCode: 0, mainCounterexamples: 0, distinctStates: 1000, mutantsExpected: 4, mutantsKilled: 4 }]),
  );
  const formalLog = [
    "=== check:formal-drift (exit=0) ===",
    ...P2_FORMAL_MODELS.map((s) => `=== ${s} ===\nClean: SANY passed.`),
    ...P2_FORMAL_MODELS.map((s) => [
      `=== formal:${s} (exit=0) ===`,
      "  [PASS] All 3 invariants hold, 0 deadlocks [2000 generated, 1000 distinct, 00s]",
      "=== Mutants (4) ===",
      ...Array.from({ length: 4 }, (_, i) => `  [PASS] mut_${i + 1}: caught (Inv)`),
    ].join("\n")),
    "",
  ].join("\n");
  const formalBundleJson = {
    formalDriftOk: true,
    formalModels,
    cloudBuild: {
      totalBytes: 980000,
      maxBytes: 1013760,
      headroomBytes: 33760,
      routeChunks: ["auth-1.mjs", "weaver-1.mjs", "reviewer-1.mjs", "buyer-1.mjs", "admin-1.mjs", "adminDispatch-1.mjs", "system-1.mjs", "chunk-1.mjs"],
    },
    cloudSmoke: { ok: true, nodeVersion: "v20.19.0", mjsCount: 9, coldStartMs: 25 },
  };

  const files = {
    "00-doctor.json": JSON.stringify({ runId, gitHead, strictAuth: true, allowedOrderIds: [ext1, ext2, ext3] }),
    "01-fuzz-500.json": JSON.stringify(fuzzJson),
    "01-fuzz-500.tap.log": fuzzTap,
    "02-soak-72h.json": JSON.stringify(soakJson),
    "03-plan-b-30day.json": JSON.stringify(planBJson),
    "plan-b-30day-persisted-db.json": JSON.stringify(makePlanBDb()),
    "04-wal-crash-recovery.json": JSON.stringify(walJson),
    "db-snapshot-step04-pre-recovery.json": JSON.stringify(makePreWalSnap()),
    "db-snapshot-final.json": JSON.stringify(mkLedgerSnap()),
    "05-ledger-stock-invariants.json": JSON.stringify({
      soakStackAudit: baseAudit,
      planB30DayAudit: { ...baseAudit, douyinOrdersCount: 8370 },
    }),
    "06-formal-and-cloud-bundle.json": JSON.stringify(formalBundleJson),
    "06-formal-tlc.log": formalLog,
    "cloud.log": "ok\n",
    "twin.log": "ok\n",
    "workstation.log": "ok\n",
    "webhook-alerts.json": JSON.stringify({ alerts: [] }),
    "twin-chaos-state-final.json": JSON.stringify(twinChaos),
  };

  const contract = getScenarioEvidenceContract("P2-stability-soak");
  const steps = Array.from({ length: contract.stepCount }, (_, i) => ({
    step: `${i + 1}　步骤${i + 1}`,
    verdict: "通过",
    evidence: (contract.requiredStepEvidence[i] ?? []).join(", "),
  }));

  const writeFiles = (overrides = {}) => {
    const merged = { ...files, ...overrides };
    for (const [name, content] of Object.entries(merged)) {
      fs.writeFileSync(path.join(runDir, name), content, "utf8");
    }
    const evidenceHashes = Object.fromEntries(
      Object.entries(merged).map(([name, content]) => [name, sha256Hex(Buffer.from(content, "utf8"))]),
    );
    const summary = {
      ok: true,
      gitHead,
      runId,
      externalOrderId: ext1,
      allowedOrderIds: [ext1, ext2, ext3],
      chain: { orderId: "ord_1", packageId: "pkg_1", settlementBatchId: batchId },
      branches: {
        walCrashBranch: { externalOrderId: ext1, orderId: "ord_1", packageId: "pkg_1", fulfillWeaverId: "usr_1", reviewId: "rev_1", bagCode: "BAG-1", trackingNo: "YD001" },
        dupCallbackBranch: { externalOrderId: ext2, orderId: "ord_2", packageId: "pkg_2", fulfillWeaverId: "usr_2", reviewId: "rev_2", bagCode: "BAG-2", trackingNo: "YD002" },
        concurrentSettleBranch: { externalOrderId: ext3, orderId: "ord_3", packageId: "pkg_3", fulfillWeaverId: "usr_3", reviewId: "rev_3", bagCode: "BAG-3", trackingNo: "YD003" },
      },
      dailyReconcile: { failedCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
      screenshots: [],
      evidenceHashes,
      steps,
    };
    fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2), "utf8");
    return summary;
  };

  return {
    writeFiles,
    fuzzJson,
    fuzzTap,
    soakJson,
    planBJson,
    walJson,
    twinChaos,
    formalBundleJson,
    formalLog,
    baseAudit,
    mkLedgerSnap,
    makePreWalSnap,
    makePlanBDb,
  };
}

test("P2-stability-soak dedicated validator accepts clean bundle and rejects 47 mutation counterexamples", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p2-val-"));
  try {
    const b = buildSyntheticP2Bundle(tmpDir);
    const baseSummary = b.writeFiles();
    const okRes = await verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpDir });
    assert.equal(okRes.outcome, "passed");
    assert.equal(okRes.checksPassed.includes("p2_six_tla_formal_models_and_cloud_bundle_budget"), true);
    assert.equal(okRes.financialSummary.ledgerTotalDebitFen, 19050);

    const tree = computeWatchedTreeState(REPO_ROOT);
    const unsignedReceipt = {
      schemaVersion: 1,
      scenarioId: "P2-stability-soak",
      receiptKind: "milestone",
      runId: "p2-syn-01",
      runnerVersion: "v2.2-receipt",
      outcome: "passed",
      failureClass: null,
      firstBreakpoint: null,
      lastPassedStep: "6　步骤6",
      recordedAtUtc: "2027-01-02T00:00:00.000Z",
      recordedAtCst: "2027-01-02 08:00:00.000",
      gitHead: tree.gitHead,
      shortCommit: tree.shortCommit,
      watchedWorktreeClean: true,
      watchedTreeHash: tree.watchedTreeHash,
      packageTreeHashes: tree.packageTreeHashes,
      validatorDigest: tree.validatorDigest,
      orderRef: { externalOrderId: baseSummary.externalOrderId, orderId: "ord_1", packageId: "pkg_1", settlementBatchId: "batch_20270116" },
      steps: baseSummary.steps.map((s) => ({ stepId: s.step, verdict: "passed", evidenceFiles: s.evidence.split(", ").filter(Boolean) })),
      financialSummary: okRes.financialSummary,
      policyAssumptions: ["cloud-bundle-lt-990KiB-headroom-ge-15KiB"],
      scopeBoundaries: ["local-isolated-load-envelope"],
      evidenceDigests: okRes.evidenceDigests,
      redactionAudit: { scannedFiles: okRes.scannedFiles, piiLeakCount: 0, allowedOrderIds: okRes.allowedOrderIds },
      validatorProof: { mode: "redacted_artifact_replay", checksPassed: okRes.checksPassed, bankNegativeControlsRejected: 0, consoleProbesVerified: [] },
    };
    const signedReceipt = { ...unsignedReceipt, receiptDigest: computeReceiptDigest(unsignedReceipt) };
    assert.equal(validateReceiptIntegrity(signedReceipt, "p2-ok").scenarioId, "P2-stability-soak");

    const cases = [
      ["fcNumRuns=499", { "01-fuzz-500.json": JSON.stringify({ ...b.fuzzJson, fcNumRuns: 499 }) }, /fcNumRuns must be 500/],
      ["missing fuzz suite", { "01-fuzz-500.json": JSON.stringify({ ...b.fuzzJson, suites: P2_FUZZ_SUITES.slice(0, 4) }) }, /missing fuzz suite/],
      ["tap fail=1", { "01-fuzz-500.tap.log": b.fuzzTap.replace("# fail 0", "# fail 1") }, /fail=1/],
      ["tap skipped=1", { "01-fuzz-500.tap.log": b.fuzzTap.replace("# skipped 0", "# skipped 1") }, /skipped=1/],
      ["soak 863 ticks", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, simulation: { ...b.soakJson.simulation, fiveMinuteWatchdogTicks: 863 } }) }, /fiveMinuteWatchdogTicks must be 864/],
      ["soak uncaught=1", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, simulation: { ...b.soakJson.simulation, uncaughtExceptions: 1 } }) }, /uncaughtExceptions must be 0/],
      ["soak drift=1", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, simulation: { ...b.soakJson.simulation, unexpectedLedgerDriftCount: 1 } }) }, /unexpectedLedgerDriftCount must be 0/],
      ["soak stuck lease=1", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, simulation: { ...b.soakJson.simulation, expiredStuckLeaseCount: 1 } }) }, /expiredStuckLeaseCount must be 0/],
      ["soak invariant failed", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, invariants: { ...b.soakJson.invariants, no_duplicate_external_booking: { passed: false } } }) }, /did not pass/],
      ["wave20 p95 > 5000ms", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, wave20SyncReconcile: { ...b.planBJson.p2Thresholds.wave20SyncReconcile, samplesMs: [100, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 5001], p95Ms: 220 } } }) }, /exceeds 5000ms/],
      ["wave20 lied p95Ms", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, wave20SyncReconcile: { ...b.planBJson.p2Thresholds.wave20SyncReconcile, p95Ms: 99 } } }) }, /!= recomputed/],
      ["spike > 5m", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, livestreamSpike5Min: { ...b.planBJson.p2Thresholds.livestreamSpike5Min, windowSpanMs: 300001 } } }) }, /300000ms/],
      ["backlog drain > 60s", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, backlog100Drain: { ...b.planBJson.p2Thresholds.backlog100Drain, drainWallMs: 60001 } } }) }, /60000ms/],
      ["backlog remaining=1", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, backlog100Drain: { ...b.planBJson.p2Thresholds.backlog100Drain, remainingQueued: 1 } } }) }, /remainingQueued must be 0/],
      ["ooo wrongState=1", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, outOfOrderReplay: { probesCount: 8, wrongStateCount: 1, probes: [] } } }) }, /wrongStateCount must be 0/],
      ["pre-recovery already has trackingNo", { "db-snapshot-step04-pre-recovery.json": JSON.stringify({ ...b.makePreWalSnap(), collections: { ...b.makePreWalSnap().collections, shipments: [{ _id: "ship_pkg_1", packageId: "pkg_1", trackingNo: "YD001" }] } }) }, /must NOT already hold trackingNo/],
      ["wal recovery 3 cycles", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, patrolCyclesToConverge: 3 }) }, /1\.\.2/],
      ["wal recovery > 10m", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, virtualRecoveryMs: 600001 }) }, /600000ms/],
      ["wal stuck dispatching=1", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, stuckDispatchingTasks: 1 }) }, /stuckDispatchingTasks must be 0/],
      ["twin duplicate post", { "twin-chaos-state-final.json": JSON.stringify({ submittedOnlinePosts: [...b.twinChaos.submittedOnlinePosts, { orderIds: ["6926200087248621581"], trackingNos: ["YD999"] }] }) }, /expected 3 submittedOnlinePosts/],
      ["concurrent payout 2 actual payouts", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, concurrentPayoutSettlement: { batchId: "batch_20270116", concurrentAttempts: 5, actualPayoutCalls: 2, idempotentNoopCount: 3, rejectedCount: 0 } }) }, /actualPayoutCalls must be 1/],
      ["plan-b dropped order", { "plan-b-30day-persisted-db.json": JSON.stringify({ ...b.makePlanBDb(), collections: { ...b.makePlanBDb().collections, orders: b.makePlanBDb().collections.orders.slice(1) } }) }, /droppedOrderCount must be 0/],
      ["plan-b orphan subAccountId", { "plan-b-30day-persisted-db.json": JSON.stringify({ ...b.makePlanBDb(), collections: { ...b.makePlanBDb().collections, ledgerEntries: [...b.makePlanBDb().collections.ledgerEntries, { _id: "misc:orphan", eventType: "misc", bizId: "b1", createdAt: 9999999999998, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 10, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 10, subAccountId: "usr_missing" }] }] } }) }, /accountDriftCount must be 0/],
      ["negative stock", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ weaverStock: [{ _id: "stk_1", availableQty: -1, reservedQty: 0 }] })) }, /negativeStockCount must be 0/],
      ["negative payable", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ weaverAccounts: [{ _id: "acc_1", userId: "usr_1", yarnPoolBalanceFen: 400, payableBalanceFen: -1 }, ...b.mkLedgerSnap().collections.weaverAccounts.slice(1)] })) }, /negativePayableCount must be 0/],
      ["negative yarn pool", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ weaverAccounts: [{ _id: "acc_1", userId: "usr_1", yarnPoolBalanceFen: -1, payableBalanceFen: 0 }, ...b.mkLedgerSnap().collections.weaverAccounts.slice(1)] })) }, /defaultNegativeYarnCount must be 0/],
      ["F-4 config override", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ config: [{ _id: "finance", value: { allowNegativeYarnFloorFen: 100 } }] })) }, /F-4 config override/],
      ["duplicate payout entry", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ ledgerEntries: [...b.mkLedgerSnap().collections.ledgerEntries, { _id: "payout:dup", eventType: "payout", bizId: "batch_20270116", settlementBatchId: "batch_20270116", payeeId: "usr_1", createdAt: 9999999999999, lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 10, creditFen: 0, subAccountId: "usr_1" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 10 }] }] })) }, /duplicatePayoutCount must be 0/],
      ["formal drift failed", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, formalDriftOk: false }) }, /formalDriftOk must be true/],
      ["missing formal model", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, formalModels: Object.fromEntries(Object.entries(b.formalBundleJson.formalModels).slice(1)) }) }, /missing formal model/],
      ["formal unkilled mutant", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, formalModels: { ...b.formalBundleJson.formalModels, "blind-qc-sla": { exitCode: 0, mainCounterexamples: 0, distinctStates: 1000, mutantsExpected: 4, mutantsKilled: 3 } } }) }, /mutantsKilled must equal mutantsExpected/],
      ["cloud bundle >= 990KiB", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, cloudBuild: { ...b.formalBundleJson.cloudBuild, totalBytes: 1013760, headroomBytes: 0 } }) }, /strictly </],
      ["cloud headroom < 15KiB", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, cloudBuild: { ...b.formalBundleJson.cloudBuild, totalBytes: 998401, headroomBytes: 15359 } }) }, /15 KiB/],
      ["cloud missing admin route chunk", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, cloudBuild: { ...b.formalBundleJson.cloudBuild, routeChunks: b.formalBundleJson.cloudBuild.routeChunks.filter((c) => !c.startsWith("admin-")) } }) }, /missing required lazy route chunk "admin-\*"/],
      ["cloud smoke failed", { "06-formal-and-cloud-bundle.json": JSON.stringify({ ...b.formalBundleJson, cloudSmoke: { ...b.formalBundleJson.cloudSmoke, ok: false } }) }, /cloudSmoke\.ok must be true/],
      ["tap duplicate summary hides fail", { "01-fuzz-500.tap.log": b.fuzzTap.replace("# fail 0", "# fail 2\n# fail 0") }, /has fail=2/],
      ["tap tests mismatch vs json", { "01-fuzz-500.json": JSON.stringify({ ...b.fuzzJson, tests: 24, pass: 24 }) }, /tests \(24\) != TAP \(25\)/],
      ["tap not ok line", { "01-fuzz-500.tap.log": b.fuzzTap.replace("ok 1 - fuzz test 1", "not ok 1 - fuzz test 1") }, /notOkCount=1/],
      ["soak watchdogErrorTicks=864", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, simulation: { ...b.soakJson.simulation, watchdogErrorTicks: 864 } }) }, /watchdogErrorTicks out of bounds/],
      ["wave20 samplesMs length mismatch", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, wave20SyncReconcile: { ...b.planBJson.p2Thresholds.wave20SyncReconcile, wavesRun: 11 } } }) }, /length \(12\) != wavesRun \(11\)/],
      ["ooo probes empty", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, outOfOrderReplay: { probesCount: 8, wrongStateCount: 0, probes: [] } } }) }, /probes length \(0\) != probesCount \(8\)/],
      ["ooo probe failed", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, outOfOrderReplay: { probesCount: 8, wrongStateCount: 0, probes: [{ name: "probe_1", ok: false }, ...b.planBJson.p2Thresholds.outOfOrderReplay.probes.slice(1)] } } }) }, /ok===true/],
      ["final snap wal pkg still ready_to_ship", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ orderPackages: b.mkLedgerSnap().collections.orderPackages.map((p, i) => (i === 0 ? { ...p, status: "ready_to_ship" } : p)) })) }, /must be settled by usr_1/],
      ["final snap missing payout for usr_3", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ ledgerEntries: b.mkLedgerSnap().collections.ledgerEntries.filter((e) => e._id !== "payout:batch_20270116:usr_3"), weaverAccounts: b.mkLedgerSnap().collections.weaverAccounts.map((a) => (a.userId === "usr_3" ? { ...a, payableBalanceFen: 2800 } : a)) })) }, /expected exactly 1 payout entry for usr_3/],
      ["conc batchId mismatch", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, concurrentPayoutSettlement: { ...b.walJson.concurrentPayoutSettlement, batchId: "batch_other" } }) }, /must match summary\.chain\.settlementBatchId/],
      ["formal log missing drift SANY", { "06-formal-tlc.log": b.formalLog.replace("Clean: SANY passed.", "Clean: skipped.") }, /SANY passed/],
      ["formal log distinct mismatch", { "06-formal-tlc.log": b.formalLog.replace("1000 distinct", "999 distinct") }, /distinctStates \(999\) != JSON \(1000\)/],
      ["formal log missing mutant caught", { "06-formal-tlc.log": b.formalLog.replace("[PASS] mut_1: caught (Inv)", "[FAIL] mut_1: missed") }, /caught mutants \(3\) != JSON \(4\)/],
    ];

    for (const [label, overrides, pattern] of cases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `counterexample "${label}" was not rejected`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createTempAcceptanceRepo() {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p2-runner-repo-"));
  const git = (args) => execFileSync("git", args, { cwd: tmpRepo, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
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
  return tmpRepo;
}

function createStubP2Deps(bundle, overrides = {}) {
  const ext1 = "6926200087248621581";
  const ext2 = "6926200087248621582";
  const ext3 = "6926200087248621583";
  const batchId = "batch_20270116";
  const totalBytes = overrides.cloudTotalBytes ?? 998400;
  const maxBytes = 1013760;
  const headroomBytes = maxBytes - totalBytes;

  return {
    getFreePort: async () => 39999,
    runSubprocess: (cmd, args) => {
      if (overrides.onSubprocess) {
        const custom = overrides.onSubprocess(cmd, args);
        if (custom) return custom;
      }
      if (args[0] === "--test") {
        return { status: 0, stdout: bundle.fuzzTap, stderr: "" };
      }
      if (args[0] === "scripts/sim/run-unattended-soak.ts") {
        const outIdx = args.indexOf("--out");
        fs.writeFileSync(args[outIdx + 1], JSON.stringify(bundle.soakJson), "utf8");
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
      if (args[0] === "scripts/sim/run-plan-b-30day.ts") {
        const outIdx = args.indexOf("--out");
        const dbIdx = args.indexOf("--save-redacted-db");
        fs.writeFileSync(args[outIdx + 1], JSON.stringify(bundle.planBJson), "utf8");
        fs.writeFileSync(args[dbIdx + 1], JSON.stringify(bundle.makePlanBDb()), "utf8");
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
      if (cmd === "npm" && args[1] === "check:formal-drift") {
        return {
          status: 0,
          stdout: P2_FORMAL_MODELS.map((s) => `=== ${s} ===\nClean: SANY passed.`).join("\n"),
          stderr: "",
        };
      }
      if (cmd === "npm" && typeof args[1] === "string" && args[1].startsWith("formal:")) {
        return {
          status: 0,
          stdout: [
            "  [PASS] All 3 invariants hold, 0 deadlocks [2000 generated, 1000 distinct, 00s]",
            "=== Mutants (4) ===",
            "  [PASS] mut_1: caught (Inv)",
            "  [PASS] mut_2: caught (Inv)",
            "  [PASS] mut_3: caught (Inv)",
            "  [PASS] mut_4: caught (Inv)",
          ].join("\n"),
          stderr: "",
        };
      }
      if (cmd === "npm" && args[1] === "build:cloud") {
        const payload = {
          ok: true,
          totalBytes,
          totalKb: Number((totalBytes / 1024).toFixed(2)),
          maxBytes,
          headroomBytes,
          headroomKb: Number((headroomBytes / 1024).toFixed(2)),
          coldStartMs: 20,
          routeChunks: bundle.formalBundleJson.cloudBuild.routeChunks,
        };
        return { status: 0, stdout: `building...\n${JSON.stringify(payload, null, 2)}\n`, stderr: "" };
      }
      if (cmd === "npm" && args[1] === "smoke:cloud") {
        const payload = { ok: true, nodeVersion: "v20.19.0", mjsCount: 9, coldStartMs: 25 };
        return { status: 0, stdout: `smoking...\n${JSON.stringify(payload, null, 2)}\n`, stderr: "" };
      }
      throw new Error(`Unexpected subprocess: ${cmd} ${args.join(" ")}`);
    },
    runWalStage: async ({ runId, outDir, gitHead }) => {
      const preSnap = { ...bundle.makePreWalSnap(), runId, gitHead };
      const finalSnap = { ...bundle.mkLedgerSnap(), runId, gitHead };
      fs.writeFileSync(path.join(outDir, "00-doctor.json"), JSON.stringify({ runId, gitHead, strictAuth: true, allowedOrderIds: [ext1, ext2, ext3] }), "utf8");
      fs.writeFileSync(path.join(outDir, "04-wal-crash-recovery.json"), JSON.stringify(bundle.walJson), "utf8");
      fs.writeFileSync(path.join(outDir, "db-snapshot-step04-pre-recovery.json"), JSON.stringify(preSnap), "utf8");
      fs.writeFileSync(path.join(outDir, "db-snapshot-final.json"), JSON.stringify(finalSnap), "utf8");
      fs.writeFileSync(path.join(outDir, "twin-chaos-state-final.json"), JSON.stringify(bundle.twinChaos), "utf8");
      fs.writeFileSync(path.join(outDir, "cloud.log"), "ok\n", "utf8");
      fs.writeFileSync(path.join(outDir, "twin.log"), "ok\n", "utf8");
      fs.writeFileSync(path.join(outDir, "workstation.log"), "ok\n", "utf8");
      fs.writeFileSync(path.join(outDir, "webhook-alerts.json"), JSON.stringify({ alerts: [] }), "utf8");
      return {
        allowedOrderIds: [ext1, ext2, ext3],
        settlementBatchId: batchId,
        walReport: bundle.walJson,
        branches: {
          walCrashBranch: { externalOrderId: ext1, orderId: "ord_1", packageId: "pkg_1", fulfillWeaverId: "usr_1", reviewId: "rev_1", bagCode: "BAG-1", trackingNo: "YD001" },
          dupCallbackBranch: { externalOrderId: ext2, orderId: "ord_2", packageId: "pkg_2", fulfillWeaverId: "usr_2", reviewId: "rev_2", bagCode: "BAG-2", trackingNo: "YD002" },
          concurrentSettleBranch: { externalOrderId: ext3, orderId: "ord_3", packageId: "pkg_3", fulfillWeaverId: "usr_3", reviewId: "rev_3", bagCode: "BAG-3", trackingNo: "YD003" },
        },
        finalDailyReconcile: { failedCount: 0, settledReadyCount: 0, reconciledWeavers: 3, mismatches: [] },
      };
    },
  };
}

test("runP2StabilitySoakAcceptance validates artifacts under --no-record, clears stale summary.json, and writes stage-1 failure summary + local failed receipt (#383)", async () => {
  const tmpRepo = createTempAcceptanceRepo();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p2-runner-out-"));
  try {
    const templateDir = path.join(tmpBase, "tpl");
    fs.mkdirSync(templateDir, { recursive: true });
    const bundle = buildSyntheticP2Bundle(templateDir);

    const overBudgetDir = path.join(tmpBase, "over-budget-norecord");
    await assert.rejects(
      () =>
        runP2StabilitySoakAcceptance({
          runId: "p2-overbudget-norecord",
          outDir: overBudgetDir,
          recordReceipt: false,
          commitReceipt: false,
          repoRoot: tmpRepo,
          deps: createStubP2Deps(bundle, { cloudTotalBytes: 998401 }),
        }),
      /headroomBytes 15359 < 15360|15 KiB/,
    );
    const overSummary = JSON.parse(fs.readFileSync(path.join(overBudgetDir, "summary.json"), "utf8"));
    assert.equal(overSummary.ok, false);
    assert.equal(overSummary.failedStep, "6　形式化与包体红线");
    assert.equal(overSummary.failureClass, "product_bug");
    assert.equal(overSummary.lastPassedStep, "5　账本与库存核验");
    assert.match(overSummary.errorMessage, /15359|15 KiB/);
    assert.equal(fs.existsSync(localReceiptPath(tmpRepo, "P2-stability-soak")), false);

    const controlOkDir = path.join(tmpBase, "control-ok-norecord");
    await runP2StabilitySoakAcceptance({
      runId: "p2-control-ok-norecord",
      outDir: controlOkDir,
      recordReceipt: false,
      commitReceipt: false,
      repoRoot: tmpRepo,
      deps: createStubP2Deps(bundle, { cloudTotalBytes: 998400 }),
    });
    const okSummary = JSON.parse(fs.readFileSync(path.join(controlOkDir, "summary.json"), "utf8"));
    assert.equal(okSummary.ok, true);
    assert.equal(okSummary.steps.length, 6);
    assert.equal(fs.existsSync(localReceiptPath(tmpRepo, "P2-stability-soak")), false);

    const stage1FailDir = path.join(tmpBase, "stage1-fail-stale");
    fs.mkdirSync(stage1FailDir, { recursive: true });
    fs.writeFileSync(
      path.join(stage1FailDir, "summary.json"),
      JSON.stringify({ ok: true, runId: "stale-old-pass", verdict: "stale green" }),
      "utf8",
    );
    let sawSummaryClearedBeforeStage1 = false;
    await assert.rejects(
      () =>
        runP2StabilitySoakAcceptance({
          runId: "p2-stage1-fail-01",
          outDir: stage1FailDir,
          recordReceipt: true,
          commitReceipt: false,
          repoRoot: tmpRepo,
          deps: createStubP2Deps(bundle, {
            onSubprocess: (_cmd, args) => {
              if (args[0] === "--test") {
                sawSummaryClearedBeforeStage1 = !fs.existsSync(path.join(stage1FailDir, "summary.json"));
                return {
                  status: 1,
                  stdout: "TAP version 13\nnot ok 1 - phone=13812345678 card=6214830099887761\n",
                  stderr: "fuzz failed for phone=13812345678 card=6214830099887761",
                };
              }
              return null;
            },
          }),
        }),
      /fuzz suite exited 1/,
    );
    assert.equal(sawSummaryClearedBeforeStage1, true, "stale summary.json must be removed before stage 1 runs");

    const failSummaryRaw = fs.readFileSync(path.join(stage1FailDir, "summary.json"), "utf8");
    const failTapRaw = fs.readFileSync(path.join(stage1FailDir, "01-fuzz-500.tap.log"), "utf8");
    assert.equal(failSummaryRaw.includes("13812345678"), false, "summary.json must redact mobile phone");
    assert.equal(failSummaryRaw.includes("6214830099887761"), false, "summary.json must redact bank card");
    assert.equal(failTapRaw.includes("13812345678"), false, "tap log must redact mobile phone");
    assert.equal(failTapRaw.includes("6214830099887761"), false, "tap log must redact bank card");

    const failSummary = JSON.parse(failSummaryRaw);
    assert.equal(failSummary.ok, false);
    assert.equal(failSummary.runId, "p2-stage1-fail-01");
    assert.equal(failSummary.externalOrderId, "");
    assert.deepEqual(failSummary.allowedOrderIds, []);
    assert.equal(failSummary.failedStep, "1　模糊测试500轮");
    assert.equal(failSummary.failureClass, "product_bug");
    assert.equal(failSummary.lastPassedStep, null);
    assert.match(failSummary.errorMessage, /fuzz suite exited 1/);

    const localRecPath = localReceiptPath(tmpRepo, "P2-stability-soak");
    assert.equal(fs.existsSync(localRecPath), true, "stage-1 failure with recordReceipt=true must write local failed receipt");
    const localRec = validateReceiptIntegrity(JSON.parse(fs.readFileSync(localRecPath, "utf8")), "p2-stage1-local");
    assert.equal(localRec.outcome, "failed");
    assert.equal(localRec.receiptKind, "local");
    assert.equal(localRec.orderRef.externalOrderId, "");
    assert.deepEqual(localRec.redactionAudit.allowedOrderIds, []);
    assert.equal(localRec.failureClass, "product_bug");
    assert.equal(localRec.firstBreakpoint?.stepId, "1　模糊测试500轮");
    assert.equal(localRec.lastPassedStep, null);

    const stage2FailDir = path.join(tmpBase, "stage2-fail");
    await assert.rejects(
      () =>
        runP2StabilitySoakAcceptance({
          runId: "p2-stage2-fail-01",
          outDir: stage2FailDir,
          recordReceipt: true,
          commitReceipt: false,
          repoRoot: tmpRepo,
          deps: createStubP2Deps(bundle, {
            onSubprocess: (_cmd, args) => {
              if (args[0] === "scripts/sim/run-unattended-soak.ts") {
                return { status: 1, stdout: "", stderr: "ENV_BLOCKED_soak_port" };
              }
              return null;
            },
          }),
        }),
      /sim:soak exited 1/,
    );
    const stage2Summary = JSON.parse(fs.readFileSync(path.join(stage2FailDir, "summary.json"), "utf8"));
    assert.equal(stage2Summary.ok, false);
    assert.equal(stage2Summary.externalOrderId, "");
    assert.equal(stage2Summary.failedStep, "2　72小时浸泡");
    assert.equal(stage2Summary.failureClass, "env_blocked");
    assert.equal(stage2Summary.lastPassedStep, "1　模糊测试500轮");
    const stage2Rec = validateReceiptIntegrity(JSON.parse(fs.readFileSync(localRecPath, "utf8")), "p2-stage2-local");
    assert.equal(stage2Rec.outcome, "failed");
    assert.equal(stage2Rec.failureClass, "env_blocked");
    assert.equal(stage2Rec.lastPassedStep, "1　模糊测试500轮");
    assert.equal(stage2Rec.firstBreakpoint?.stepId, "2　72小时浸泡");

    const reusedDir = path.join(tmpBase, "reused-dir-stale-artifacts");
    await runP2StabilitySoakAcceptance({
      runId: "p2-reused-run1-pass",
      outDir: reusedDir,
      recordReceipt: true,
      commitReceipt: false,
      repoRoot: tmpRepo,
      deps: createStubP2Deps(bundle, { cloudTotalBytes: 998400 }),
    });
    assert.equal(JSON.parse(fs.readFileSync(localRecPath, "utf8")).outcome, "passed");

    await assert.rejects(
      () =>
        runP2StabilitySoakAcceptance({
          runId: "p2-reused-run2-fail",
          outDir: reusedDir,
          recordReceipt: true,
          commitReceipt: false,
          repoRoot: tmpRepo,
          deps: createStubP2Deps(bundle, {
            onSubprocess: (_cmd, args) => {
              if (args[0] === "--test") {
                return {
                  status: 1,
                  stdout: "TAP version 13\nnot ok 1 - Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3IifQ.sig1234567890abc\n",
                  stderr: "auth failed Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3IifQ.sig1234567890abc wxtz-p2soak-jwt-secret-2026-min32chars",
                };
              }
              return null;
            },
          }),
        }),
      /fuzz suite exited 1/,
    );
    const run2SummaryRaw = fs.readFileSync(path.join(reusedDir, "summary.json"), "utf8");
    const run2TapRaw = fs.readFileSync(path.join(reusedDir, "01-fuzz-500.tap.log"), "utf8");
    assert.equal(run2SummaryRaw.includes("eyJhbGciOiJIUzI1NiI"), false, "summary.json must redact JWT");
    assert.equal(run2SummaryRaw.includes("wxtz-p2soak-jwt-secret"), false, "summary.json must redact secret key");
    assert.equal(run2TapRaw.includes("eyJhbGciOiJIUzI1NiI"), false, "tap log must redact JWT");
    const run2Summary = JSON.parse(run2SummaryRaw);
    assert.equal(Object.hasOwn(run2Summary.evidenceHashes, "00-doctor.json"), false, "stale 00-doctor.json must be cleared before rerun");
    const run2Rec = validateReceiptIntegrity(JSON.parse(fs.readFileSync(localRecPath, "utf8")), "p2-reused-run2");
    assert.equal(run2Rec.runId, "p2-reused-run2-fail");
    assert.equal(run2Rec.outcome, "failed");
    assert.equal(evaluateScenarioStatus(tmpRepo, "P2-stability-soak", computeWatchedTreeState(tmpRepo)).status, "blocked");

    const stage4FailDir = path.join(tmpBase, "stage4-mid-fail");
    const baseDeps = createStubP2Deps(bundle, { cloudTotalBytes: 998400 });
    await assert.rejects(
      () =>
        runP2StabilitySoakAcceptance({
          runId: "p2-stage4-mid-fail",
          outDir: stage4FailDir,
          recordReceipt: true,
          commitReceipt: false,
          repoRoot: tmpRepo,
          deps: {
            ...baseDeps,
            runWalStage: async ({ runId, outDir, gitHead }) => {
              fs.writeFileSync(
                path.join(outDir, "00-doctor.json"),
                JSON.stringify({ runId, gitHead, allowedOrderIds: ["6926200087248621581", "6926200087248621582", "6926200087248621583"] }),
                "utf8",
              );
              fs.writeFileSync(path.join(outDir, "twin.log"), "order=6926200087248621581\n", "utf8");
              throw new Error("Post-restart patrol sync-orders failed for 6926200087248621581");
            },
          },
        }),
      /Post-restart patrol sync-orders failed/,
    );
    const stage4Summary = JSON.parse(fs.readFileSync(path.join(stage4FailDir, "summary.json"), "utf8"));
    assert.equal(stage4Summary.ok, false);
    assert.equal(stage4Summary.externalOrderId, "6926200087248621581");
    assert.equal(stage4Summary.allowedOrderIds.length, 3);
    assert.equal(stage4Summary.lastPassedStep, "3　30天压测与尖峰");
    const stage4Rec = validateReceiptIntegrity(JSON.parse(fs.readFileSync(localRecPath, "utf8")), "p2-stage4-local");
    assert.equal(stage4Rec.runId, "p2-stage4-mid-fail");
    assert.equal(stage4Rec.outcome, "failed");
    assert.equal(stage4Rec.orderRef.externalOrderId, "6926200087248621581");

    const dirtyCommitDir = path.join(tmpBase, "dirty-commit-preserve-pass");
    fs.rmSync(localRecPath, { force: true });
    fs.writeFileSync(path.join(tmpRepo, "packages/cloud/src/index.ts"), "export const v = 2;\n", "utf8");
    await assert.rejects(
      () =>
        runP2StabilitySoakAcceptance({
          runId: "p2-dirty-commit",
          outDir: dirtyCommitDir,
          recordReceipt: true,
          commitReceipt: true,
          repoRoot: tmpRepo,
          deps: createStubP2Deps(bundle, { cloudTotalBytes: 998400 }),
        }),
      /ARTIFACT_DIRTY_RUN_FOR_MILESTONE/,
    );
    const dirtySummary = JSON.parse(fs.readFileSync(path.join(dirtyCommitDir, "summary.json"), "utf8"));
    assert.equal(dirtySummary.ok, true, "passing summary.json must not be overwritten when milestone promotion fails on dirty worktree");
    assert.equal(dirtySummary.steps.length, 6);
    assert.equal(fs.existsSync(localRecPath), false, "dirty milestone promotion error must not write a bogus local failed receipt");
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  P2_FORMAL_MODELS,
  P2_FUZZ_SUITES,
  P2_SOAK_INVARIANTS,
  validateP2StabilitySoakArtifacts,
} from "../../acceptance/p2StabilitySoakValidators.ts";
import { computeReceiptDigest, validateReceiptIntegrity, verifyRunArtifacts } from "../../acceptance/receipt.ts";
import { sha256Hex } from "../../acceptance/redaction.ts";
import { getScenarioEvidenceContract } from "../../acceptance/stepContracts.ts";
import { computeWatchedTreeState } from "../../acceptance/treeHash.ts";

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

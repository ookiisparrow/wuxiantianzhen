import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runP2StabilitySoakAcceptance } from "../../acceptance/p2StabilitySoakRunner.ts";
import { inspectConfigLeases, sanitizeSoakDbSnapshot } from "../../sim/_lib/unattendedSoakChecks.ts";
import {
  P2_FORMAL_MODELS,
  P2_FORMAL_MODEL_SPECS,
  P2_FUZZ_SUITES,
  P2_FUZZ_SUITE_REQUIRED_TESTS,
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
        { _id: "pkg_1", orderIds: ["ord_1"], externalOrderIds: [ext1], assignedWeaverId: "usr_1", status: "settled", settledBatchId: batchId },
        { _id: "pkg_2", orderIds: ["ord_2"], externalOrderIds: [ext2], assignedWeaverId: "usr_2", status: "settled", settledBatchId: batchId },
        { _id: "pkg_3", orderIds: ["ord_3"], externalOrderIds: [ext3], assignedWeaverId: "usr_3", status: "settled", settledBatchId: batchId },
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
      settlementBatches: [
        {
          _id: batchId,
          batchDate: "2027-01-16",
          payeeCount: 3,
          totalAmountFen: 8400,
          status: "paid",
          createdAt: nowMs + 1900,
          paidAt: nowMs + 2500,
          items: [1, 2, 3].map((i) => ({
            weaverId: `usr_${i}`,
            realName: `织女${i}`,
            bankCard: `CARD_${i}`,
            amountFen: 2800,
            packageIds: [`pkg_${i}`],
            status: "paid",
            paidAt: nowMs + 2500,
          })),
        },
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
      channel: "douyin_online",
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
      ...Array.from({ length: 240 }, (_, i) => {
        const w = Math.floor(i / 20);
        const trk = `ZT7998W${String(w).padStart(2, "0")}${String(i % 20).padStart(6, "0")}`;
        return {
          _id: `ship_pkg_pb_${1511 + i}`,
          packageId: `pkg_pb_${1511 + i}`,
          trackingNo: trk,
          status: "signed",
          shippingCostFen: 350,
          reconciledBillKeys: [`BILL_FRESH_W${w}_${trk}`],
        };
      }),
    ];
    snap.collections.refunds = [
      { _id: "ref_pb_0", orderId: "ord_pb_0", status: "succeeded", amountFen: 5200 },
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

  const allFuzzTestTitles = P2_FUZZ_SUITES.flatMap((suite) => P2_FUZZ_SUITE_REQUIRED_TESTS[suite]);
  const fuzzJson = {
    ok: true,
    fcNumRuns: 500,
    suites: [...P2_FUZZ_SUITES],
    tests: allFuzzTestTitles.length,
    pass: allFuzzTestTitles.length,
    fail: 0,
    skipped: 0,
    todo: 0,
  };
  const fuzzTap = [
    "TAP version 13",
    ...allFuzzTestTitles.flatMap((title, i) => [
      `# Subtest: ${title}`,
      `ok ${i + 1} - ${title}`,
      "  ---",
      "  duration_ms: 1.0",
      "  type: 'test'",
      "  ...",
      ...(title === P2_FUZZ_SUITE_REQUIRED_TESTS["packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts"][0]
        ? [
            `# [FC_FUZZ_PROOF] ${JSON.stringify({
              suite: "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts",
              numRuns: 500,
              stepsPerRun: 25,
              executedModelCommands: 12500,
            })}`,
          ]
        : []),
    ]),
    `1..${allFuzzTestTitles.length}`,
    `# tests ${allFuzzTestTitles.length}`,
    `# pass ${allFuzzTestTitles.length}`,
    "# fail 0",
    "# cancelled 0",
    "# skipped 0",
    "# todo 0",
    "",
  ].join("\n");
  const soakT0 = Date.UTC(2026, 11, 13, 16, 0, 0);
  const soakEndNow = soakT0 + 72 * 3600_000;
  const soakOutageStart = soakT0 + 2 * 3600_000;
  const soakOutageEnd = soakT0 + 5 * 3600_000;
  const soakJson = {
    ok: true,
    simulation: {
      startUtcIso: new Date(soakT0).toISOString(),
      endUtcIso: new Date(soakEndNow).toISOString(),
      simulatedHours: 72,
      fiveMinuteWatchdogTicks: 864,
      hourlyDispatchTicks: 72,
      hourlyDispatchSucceededTicks: 72,
      dispatchTickFailures: [],
      unexpectedDispatchTickFailures: 0,
      watchdogErrorTicks: 1,
      unexpectedWatchdogErrorTicks: 0,
      watchdogErrorRecords: [
        {
          tick: 26,
          simNowUtcMs: soakOutageStart + 10 * 60_000,
          inOutageWindow: true,
          failedKeys: ["criticalTicketAlerts"],
          errorSummary: "criticalTicketAlerts: tkt_soak_outage_crit: HTTP 503",
          reason: "outage_webhook_503",
        },
      ],
      faultWindows: {
        webhookOutage: { startUtcMs: soakOutageStart, endUtcMs: soakOutageEnd },
      },
      dailyReconcileOk: true,
      dailyReconcileRuns: [
        { label: "day1_24h", simNowUtcMs: soakT0 + 24 * 3600_000, ymd: "20261215", ok: true, failedCount: 0, code: null, message: null, mismatches: ["usr_w_mismatch"], unexpectedMismatches: [] },
        { label: "day2_48h", simNowUtcMs: soakT0 + 48 * 3600_000, ymd: "20261216", ok: true, failedCount: 0, code: null, message: null, mismatches: ["usr_w_mismatch"], unexpectedMismatches: [] },
        { label: "day3_72h_final", simNowUtcMs: soakEndNow, ymd: "20261217", ok: true, failedCount: 0, code: null, message: null, mismatches: ["usr_w_mismatch"], unexpectedMismatches: [] },
      ],
      uncaughtExceptions: 0,
      unexpectedLedgerDriftCount: 0,
      unexpectedDailyReconcileMismatches: 0,
      expiredStuckLeaseCount: 0,
      stuckLeases: [],
    },
    invariants: {
      ...Object.fromEntries(P2_SOAK_INVARIANTS.map((k) => [k, { passed: true, details: {} }])),
      no_dropped_succeeded_refund: {
        passed: true,
        details: {
          gatewaySucceededCount: 2,
          droppedRefunds: [],
          fallbackRefundId: "ref_ord_soak_refund_1",
          fallbackResolvedBeforeWebhook: true,
          fallbackReplayWebhookResponse: { ok: true, data: { ignoredEventType: "REFUND.SUCCESS" } },
          webhookTargetRefundId: "ref_ord_soak_refund_wh_1",
          webhookTargetWasRefundingBeforeCallback: true,
          unsignedWebhookRejected: true,
          unsignedWebhookResponse: { ok: false, code: "FORBIDDEN", message: "签名校验失败" },
          webhookResponse: {
            ok: true,
            data: {
              ignoredEventType: "REFUND.SUCCESS",
              refundHandled: { refundId: "ref_ord_soak_refund_wh_1", refundStatus: "succeeded" },
            },
          },
        },
      },
    },
  };
  const makeSoakDb = () => ({
    runId,
    gitHead,
    endNowUtcMs: soakEndNow,
    collections: {
      config: [
        { _id: "finance", value: { allowNegativeYarnFloorFen: 0 } },
        {
          _id: "cronJob_dispatchTick",
          jobKey: "dispatchTick",
          status: "succeeded",
          holderId: null,
          leaseExpiresAt: 0,
          value: { jobKey: "dispatchTick", status: "succeeded", holderId: null, leaseExpiresAt: 0 },
        },
      ],
      orders: [
        { _id: "ord_soak_refund", channel: "mp_wechat", status: "refunded", totalPaidFen: 5800 },
        { _id: "ord_soak_refund_wh", channel: "mp_wechat", status: "refunded", totalPaidFen: 5800 },
      ],
      orderPackages: [
        { _id: "pkg_soak_kd", orderIds: ["ord_soak_refund"], status: "ready_to_ship" },
      ],
      shipments: [
        { _id: "ship_pkg_soak_kd", packageId: "pkg_soak_kd", trackingNo: "SF9000000001", status: "pickup_scheduled" },
      ],
      refunds: [
        { _id: "ref_ord_soak_refund_1", orderId: "ord_soak_refund", status: "succeeded", amountFen: 5800 },
        { _id: "ref_ord_soak_refund_wh_1", orderId: "ord_soak_refund_wh", status: "succeeded", amountFen: 5800 },
      ],
      weaverStock: [],
      weaverAccounts: [
        { _id: "acc_usr_w_mismatch", userId: "usr_w_mismatch", yarnPoolBalanceFen: 0, payableBalanceFen: 500, depositFen: 0 },
      ],
      ledgerEntries: [],
    },
  });
  const baseSoak72hAudit = {
    orphanShipmentCount: 0,
    orphanPackageCount: 0,
    duplicateBookingCount: 0,
    negativeStockCount: 0,
    negativePayableCount: 0,
    defaultNegativeYarnCount: 0,
    unbalancedEntryCount: 0,
    expectedMismatchDriftCount: 1,
    unexpectedAccountDriftCount: 0,
    expiredStuckLeaseCount: 0,
    unsettledRefundCount: 0,
    ledgerEntryCount: 0,
    totalDebitFen: 0,
    totalCreditFen: 0,
    checkedUsersCount: 1,
  };
  const planBJson = {
    ok: true,
    runId,
    gitHead,
    scale: { weaversSeeded: 150, phase1Orders: 1600, totalDouyinOrders: 8370, simDouyinOrders: 8370, seedDouyinOrders: 0 },
    dailyThroughput: Array.from({ length: 30 }, (_, i) => ({
      day: i + 1,
      newDouyinOrders: i < 10 ? 160 : i === 10 || i === 11 ? 2485 : i === 28 ? 100 : i === 29 ? 100 : 100,
    })),
    refundStorm: { refundedDouyinOrders: 1510, refundRatePct: 18.04 },
    integrity: { duplicateOrders: 0, duplicateShipments: 0, orphanedPackages: 0, orphanedShipments: 0, strandedCancelPickupPending: 0, anomaliesCount: 0 },
    p2Thresholds: {
      wave20SyncReconcile: {
        billReconcileMode: "mixed_baseline_signed",
        wavesRun: 12,
        rowsPerWave: 20,
        ordersCommitted: 240,
        samplesMs: [100, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 220],
        p50Ms: 160,
        p95Ms: 220,
        maxMs: 220,
      },
      wave20FreshOrderReconcile: {
        wavesRun: 12,
        rowsPerWave: 20,
        ordersCommitted: 240,
        logisticsSignedCount: 240,
        billsUpdatedCount: 240,
        notFoundTrackingCount: 0,
        allShippingCost350Fen: true,
        billKeyPrefix: "BILL_FRESH_W",
        samplesMs: [110, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 230],
        p50Ms: 160,
        p95Ms: 230,
        maxMs: 230,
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
    taskId: "tsk_wal_01",
    preCrashQueueStatus: "running",
    postRestartQueueStatus: "queued",
    postRestartRequiresReconcileBeforeRetry: true,
    postReconcileQueueStatus: "succeeded",
    queueSnapshots: {
      preCrash: { id: "tsk_wal_01", kind: "dispatch", status: "running" },
      postRestart: { id: "tsk_wal_01", kind: "dispatch", status: "queued", requiresReconcileBeforeRetry: true, reconcileBeforeDispatch: true },
      postReconcile: { id: "tsk_wal_01", kind: "dispatch", status: "succeeded", requiresReconcileBeforeRetry: false },
    },
    walStatusAtCrash: "pending_waybill_upload",
    pendingWalBeforeRecovery: 1,
    patrolCyclesToConverge: 1,
    virtualRecoveryMs: 300000,
    pendingWalAfterRecovery: 0,
    stuckDispatchingTasks: 0,
    recoveredTrackingNo: "YD001",
    twinSubmittedPostsFinal: 3,
    duplicateCallbackReplays: 6,
    totalPayoutAmountFen: 8400,
    concurrentPayoutSettlement: { batchId, concurrentAttempts: 5, actualPayoutCalls: 1, idempotentNoopCount: 4, rejectedCount: 0 },
  };
  const twinChaos = {
    submittedOnlinePosts: [
      { orderIds: [ext1], trackingNos: ["YD001"] },
      { orderIds: [ext2], trackingNos: ["YD002"] },
      { orderIds: [ext3], trackingNos: ["YD003"] },
    ],
    cancelledTrackingNos: [],
  };
  const formalModels = Object.fromEntries(
    P2_FORMAL_MODELS.map((slug) => {
      const mutCount = Object.keys(P2_FORMAL_MODEL_SPECS[slug].mutantExpectations).length;
      return [slug, { exitCode: 0, mainCounterexamples: 0, distinctStates: 1000, mutantsExpected: mutCount, mutantsKilled: mutCount }];
    }),
  );
  const formalLog = [
    "=== check:formal-drift (exit=0) ===",
    ...P2_FORMAL_MODELS.map((s) => {
      const spec = P2_FORMAL_MODEL_SPECS[s];
      return `=== ${spec.moduleName} Structural Drift & Syntax Check (10 covered files) ===\nClean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.`;
    }),
    ...P2_FORMAL_MODELS.map((s) => {
      const spec = P2_FORMAL_MODEL_SPECS[s];
      const mutEntries = Object.entries(spec.mutantExpectations);
      return [
        `=== formal:${s} (exit=0) ===`,
        `=== ${spec.moduleName} Structural Drift & Syntax Check (10 covered files) ===`,
        "Clean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.",
        `=== Main Model (${spec.mainCfgFilename}) ===`,
        `  [PASS] All ${spec.minMainInvariants} invariants hold, 0 deadlocks [2000 generated, 1000 distinct, 00s]`,
        `=== Mutants (${mutEntries.length}) ===`,
        ...mutEntries.map(([mutName, invs]) => `  [PASS] ${mutName}: caught (${invs[0]}) [100 distinct, 00s]`),
      ].join("\n");
    }),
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
    "soak-72h-persisted-db.json": JSON.stringify(makeSoakDb()),
    "03-plan-b-30day.json": JSON.stringify(planBJson),
    "plan-b-30day-persisted-db.json": JSON.stringify(makePlanBDb()),
    "04-wal-crash-recovery.json": JSON.stringify(walJson),
    "db-snapshot-step04-pre-recovery.json": JSON.stringify(makePreWalSnap()),
    "db-snapshot-final.json": JSON.stringify(mkLedgerSnap()),
    "05-ledger-stock-invariants.json": JSON.stringify({
      soakStackAudit: baseAudit,
      planB30DayAudit: { ...baseAudit, douyinOrdersCount: 8370 },
      soak72hAudit: baseSoak72hAudit,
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
    makeSoakDb,
  };
}

test("P2-stability-soak dedicated validator accepts clean bundle and rejects 48 mutation counterexamples", async () => {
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
      ["tap tests mismatch vs json", { "01-fuzz-500.json": JSON.stringify({ ...b.fuzzJson, tests: b.fuzzJson.tests - 1, pass: b.fuzzJson.pass - 1 }) }, new RegExp(`tests \\(${b.fuzzJson.tests - 1}\\) != TAP \\(${b.fuzzJson.tests}\\)`)],
      ["tap not ok line", { "01-fuzz-500.tap.log": b.fuzzTap.replace(/^ok 1 - /m, "not ok 1 - ") }, /notOkCount=1/],
      ["soak watchdogErrorTicks=864", { "02-soak-72h.json": JSON.stringify({ ...b.soakJson, simulation: { ...b.soakJson.simulation, watchdogErrorTicks: 864 } }) }, /watchdogErrorTicks out of bounds/],
      ["wave20 samplesMs length mismatch", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, wave20SyncReconcile: { ...b.planBJson.p2Thresholds.wave20SyncReconcile, wavesRun: 11 } } }) }, /length \(12\) != wavesRun \(11\)/],
      ["ooo probes empty", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, outOfOrderReplay: { probesCount: 8, wrongStateCount: 0, probes: [] } } }) }, /probes length \(0\) != probesCount \(8\)/],
      ["ooo probe failed", { "03-plan-b-30day.json": JSON.stringify({ ...b.planBJson, p2Thresholds: { ...b.planBJson.p2Thresholds, outOfOrderReplay: { probesCount: 8, wrongStateCount: 0, probes: [{ name: "probe_1", ok: false }, ...b.planBJson.p2Thresholds.outOfOrderReplay.probes.slice(1)] } } }) }, /ok===true/],
      ["final snap wal pkg still ready_to_ship", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ orderPackages: b.mkLedgerSnap().collections.orderPackages.map((p, i) => (i === 0 ? { ...p, status: "ready_to_ship" } : p)) })) }, /must be settled by usr_1/],
      ["final snap missing payout for usr_3", { "db-snapshot-final.json": JSON.stringify(b.mkLedgerSnap({ ledgerEntries: b.mkLedgerSnap().collections.ledgerEntries.filter((e) => e._id !== "payout:batch_20270116:usr_3"), weaverAccounts: b.mkLedgerSnap().collections.weaverAccounts.map((a) => (a.userId === "usr_3" ? { ...a, payableBalanceFen: 2800 } : a)) })) }, /expected exactly 1 payout entry for usr_3|payout ledger payee count/],
      ["conc batchId mismatch", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, concurrentPayoutSettlement: { ...b.walJson.concurrentPayoutSettlement, batchId: "batch_other" } }) }, /must match summary\.chain\.settlementBatchId/],
      ["formal log missing drift SANY", { "06-formal-tlc.log": b.formalLog.replace("SANY passed.", "SANY skipped.") }, /SANY passed/],
      ["formal log distinct mismatch", { "06-formal-tlc.log": b.formalLog.replace("1000 distinct", "999 distinct") }, /distinctStates \(999\) != JSON \(1000\)/],
      ["formal log missing mutant caught", { "06-formal-tlc.log": b.formalLog.replace("  [PASS] no_wal_stuck_fail_closed: caught (NoSilentLiveBooking) [100 distinct, 00s]\n", "") }, /caught mutants \(4\) != JSON \(5\)/],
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
        const dbIdx = args.indexOf("--save-redacted-db");
        const runIdIdx = args.indexOf("--run-id");
        const gitHeadIdx = args.indexOf("--git-head");
        fs.writeFileSync(args[outIdx + 1], JSON.stringify(bundle.soakJson), "utf8");
        if (dbIdx >= 0 && args[dbIdx + 1]) {
          const soakDb = bundle.makeSoakDb();
          if (runIdIdx >= 0 && args[runIdIdx + 1]) soakDb.runId = args[runIdIdx + 1];
          if (gitHeadIdx >= 0 && args[gitHeadIdx + 1]) soakDb.gitHead = args[gitHeadIdx + 1];
          fs.writeFileSync(args[dbIdx + 1], JSON.stringify(soakDb), "utf8");
        }
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
      if (args[0] === "scripts/sim/run-plan-b-30day.ts") {
        const outIdx = args.indexOf("--out");
        const dbIdx = args.indexOf("--save-redacted-db");
        const runIdIdx = args.indexOf("--run-id");
        const gitHeadIdx = args.indexOf("--git-head");
        const pbJson = structuredClone(bundle.planBJson);
        const pbDb = bundle.makePlanBDb();
        if (runIdIdx >= 0 && args[runIdIdx + 1]) {
          pbJson.runId = args[runIdIdx + 1];
          pbDb.runId = args[runIdIdx + 1];
        }
        if (gitHeadIdx >= 0 && args[gitHeadIdx + 1]) {
          pbJson.gitHead = args[gitHeadIdx + 1];
          pbDb.gitHead = args[gitHeadIdx + 1];
        }
        fs.writeFileSync(args[outIdx + 1], JSON.stringify(pbJson), "utf8");
        fs.writeFileSync(args[dbIdx + 1], JSON.stringify(pbDb), "utf8");
        return { status: 0, stdout: "ok\n", stderr: "" };
      }
      if (cmd === "npm" && args[1] === "check:formal-drift") {
        return {
          status: 0,
          stdout: P2_FORMAL_MODELS.map((s) => {
            const spec = P2_FORMAL_MODEL_SPECS[s];
            return `=== ${spec.moduleName} Structural Drift & Syntax Check (10 covered files) ===\nClean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.`;
          }).join("\n"),
          stderr: "",
        };
      }
      if (cmd === "npm" && typeof args[1] === "string" && args[1].startsWith("formal:")) {
        const slug = args[1].slice("formal:".length);
        const spec = P2_FORMAL_MODEL_SPECS[slug];
        const mutEntries = Object.entries(spec.mutantExpectations);
        return {
          status: 0,
          stdout: [
            `=== ${spec.moduleName} Structural Drift & Syntax Check (10 covered files) ===`,
            "Clean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.",
            `=== Main Model (${spec.mainCfgFilename}) ===`,
            `  [PASS] All ${spec.minMainInvariants} invariants hold, 0 deadlocks [2000 generated, 1000 distinct, 00s]`,
            `=== Mutants (${mutEntries.length}) ===`,
            ...mutEntries.map(([mutName, invs]) => `  [PASS] ${mutName}: caught (${invs[0]}) [100 distinct, 00s]`),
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

test("BP16-15 (#381): stateful_invariant_fuzz strictly parses FC_NUM_RUNS and emits [FC_FUZZ_PROOF]", () => {
  const fuzzFile = path.join(REPO_ROOT, "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts");
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  for (const badVal of ["0", "-1", "1.5", "abc", "", "500abc", "0500", "9007199254740993"]) {
    const res = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fuzzFile], {
      cwd: REPO_ROOT,
      env: { ...cleanEnv, FC_NUM_RUNS: badVal },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.notEqual(res.status, 0, `expected non-zero exit for invalid FC_NUM_RUNS=${JSON.stringify(badVal)}`);
    assert.match(`${res.stdout}\n${res.stderr}`, /Invalid FC_NUM_RUNS/, `missing Invalid FC_NUM_RUNS error for ${JSON.stringify(badVal)}`);
  }

  const okRes = spawnSync(process.execPath, ["--test", "--test-reporter=tap", fuzzFile], {
    cwd: REPO_ROOT,
    env: { ...cleanEnv, FC_NUM_RUNS: "2" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(okRes.status, 0, `expected exit 0 for FC_NUM_RUNS=2: ${okRes.stderr}`);
  const proofMatch = /^\s*#\s+\[FC_FUZZ_PROOF\]\s+(\{[^\n]+\})\s*$/m.exec(okRes.stdout);
  assert(proofMatch, `missing [FC_FUZZ_PROOF] diagnostic line in TAP stdout:\n${okRes.stdout}`);
  const proof = JSON.parse(proofMatch[1]);
  assert.equal(proof.suite, "packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts");
  assert.equal(proof.numRuns, 2);
  assert.equal(proof.executedModelCommands, 50);
});

test("BP16-15 (#381): P2_FORMAL_MODEL_SPECS stays in exact parity with all 6 formal check scripts", async () => {
  for (const slug of P2_FORMAL_MODELS) {
    const mod = await import(`../../formal/check-${slug}.mjs`);
    const spec = P2_FORMAL_MODEL_SPECS[slug];
    assert.equal(spec.minMainInvariants, mod.REQUIRED_MAIN_INVARIANTS.length, `${slug}: minMainInvariants drift`);
    assert.deepEqual(spec.mutantExpectations, mod.MUTANT_EXPECTATIONS, `${slug}: mutantExpectations drift`);
  }
});

test("BP16-15 (#381): validator enforces [FC_FUZZ_PROOF], 5 named TAP suites, and 6 formal models + exact mutants", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-15-"));
  try {
    const b = buildSyntheticP2Bundle(tmpDir);
    const singleSuite5xTap = [
      "TAP version 13",
      "ok 1 - plain test 1",
      "ok 2 - plain test 2",
      "ok 3 - plain test 3",
      "ok 4 - plain test 4",
      "ok 5 - plain test 5",
      "1..5",
      "# tests 5",
      "# pass 5",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo 0",
      "",
    ].join("\n");

    const swapDispatchReshipForOrderSplit = [
      "=== formal:order-split-stock (exit=0) ===",
      "=== DispatchReship Structural Drift & Syntax Check (16 covered files) ===",
      "Clean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.",
      "=== Main Model (DispatchReship.cfg) ===",
      "  [PASS] All 3 invariants hold, 0 deadlocks [25000 generated, 12965 distinct, 00s]",
      "=== Mutants (5) ===",
      "  [PASS] no_wal_stuck_fail_closed: caught (NoSilentLiveBooking) [100 distinct, 00s]",
      "  [PASS] no_cancelled_live_track_alert: caught (NoSilentLiveBooking) [100 distinct, 00s]",
      "  [PASS] no_pre_gate_wal_reconcile: caught (AtMostOneLiveBooking) [100 distinct, 00s]",
      "  [PASS] no_reship_cancel_before_book: caught (AtMostOneLiveBooking) [100 distinct, 00s]",
      "  [PASS] no_skip_voided_track_on_active: caught (NoSilentLiveBooking) [100 distinct, 00s]",
    ].join("\n");

    const bp15Cases = [
      [
        "single suite 5x masquerading as 5 suites",
        {
          "01-fuzz-500.json": JSON.stringify({ ...b.fuzzJson, tests: 5, pass: 5 }),
          "01-fuzz-500.tap.log": singleSuite5xTap,
        },
        /FC_FUZZ_PROOF|missing required TAP ok test/,
      ],
      [
        "missing [FC_FUZZ_PROOF] in TAP log",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace(/^.*\[FC_FUZZ_PROOF\].*\n?/gm, ""),
        },
        /FC_FUZZ_PROOF/,
      ],
      [
        "FC_FUZZ_PROOF numRuns=60 (< 500)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace('"numRuns":500,"stepsPerRun":25,"executedModelCommands":12500', '"numRuns":60,"stepsPerRun":25,"executedModelCommands":1500'),
        },
        /FC_FUZZ_PROOF/,
      ],
      [
        "FC_FUZZ_PROOF executedModelCommands=4999 (< 5000)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace('"numRuns":500,"stepsPerRun":25,"executedModelCommands":12500', '"numRuns":500,"stepsPerRun":25,"executedModelCommands":4999'),
        },
        /FC_FUZZ_PROOF/,
      ],
      [
        "duplicate formal:dispatch-reship with prepended exit=1",
        {
          "06-formal-tlc.log": `=== formal:dispatch-reship (exit=1) ===\n[FAIL] bogus\n${b.formalLog}`,
        },
        /duplicate section|exitCode/,
      ],
      [
        "conflicting [FAIL] marker inside passing formal section",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "=== formal:dispatch-reship (exit=0) ===",
            "=== formal:dispatch-reship (exit=0) ===\n  [FAIL] injected failure marker",
          ),
        },
        /conflicting failure|\[FAIL\]/,
      ],
      [
        "swapped order-split-stock body with dispatch-reship output and updated JSON counts",
        {
          "06-formal-and-cloud-bundle.json": JSON.stringify({
            ...b.formalBundleJson,
            formalModels: {
              ...b.formalBundleJson.formalModels,
              "order-split-stock": {
                exitCode: 0,
                mainCounterexamples: 0,
                distinctStates: 12965,
                mutantsExpected: 5,
                mutantsKilled: 5,
              },
            },
          }),
          "06-formal-tlc.log": b.formalLog.replace(
            /=== formal:order-split-stock \(exit=0\) ===[\s\S]*?(?==== formal:payout-settlement \(exit=0\) ===)/,
            `${swapDispatchReshipForOrderSplit}\n`,
          ),
        },
        /OrderSplitStock|mutantsExpected|mutant/,
      ],
      [
        "duplicate DispatchReship drift block masquerading for BlindQcSla",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            /=== BlindQcSla Structural Drift & Syntax Check[^\n]*\nClean:[^\n]*/,
            "=== DispatchReship Structural Drift & Syntax Check (16 covered files) ===\nClean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.",
          ),
        },
        /duplicate|BlindQcSla/,
      ],
      [
        "duplicate conflicting [FC_FUZZ_PROOF] lines",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace(
            /(# \[FC_FUZZ_PROOF\] [^\n]+\n)/,
            "$1$1",
          ),
        },
        /duplicate \[FC_FUZZ_PROOF\]/,
      ],
      [
        "YAML-smuggled [FC_FUZZ_PROOF] rejected (A1-F1)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap
            .replace(/^# \[FC_FUZZ_PROOF\][^\n]*\n/m, "")
            .replace(
              "  type: 'test'\n  ...",
              '  type: \'test\'\n  # [FC_FUZZ_PROOF] {"suite":"packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts","numRuns":500,"stepsPerRun":25,"executedModelCommands":12500}\n  ...',
            ),
        },
        /smuggled inside TAP YAML/,
      ],
      [
        "detached [FC_FUZZ_PROOF] after plan rejected (A1-F1)",
        {
          "01-fuzz-500.tap.log": `${b.fuzzTap.replace(/^# \[FC_FUZZ_PROOF\][^\n]*\n/m, "")}# [FC_FUZZ_PROOF] {"suite":"packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts","numRuns":500,"stepsPerRun":25,"executedModelCommands":12500}\n`,
        },
        /must appear before TAP plan/,
      ],
      [
        "indented subtest [FC_FUZZ_PROOF] rejected (A1-F1)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace(/^# \[FC_FUZZ_PROOF\]/m, "    # [FC_FUZZ_PROOF]"),
        },
        /malformed \[FC_FUZZ_PROOF\]/,
      ],
      [
        "unnumbered subtest not ok rejected (A1-F2)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("TAP version 13\n", "TAP version 13\n    not ok - hidden fail\n"),
        },
        /notOkCount=1/,
      ],
      [
        "lowercase skip and bare CR skip rejected (A1-F3)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("TAP version 13\n", "TAP version 13\n    ok 1 - sub # skip\n"),
        },
        /skippedLines=1/,
      ],
      [
        "subtest 1..0 # SKIP plan rejected (A1-F3)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("TAP version 13\n", "TAP version 13\n    1..0 # SKIP all\n"),
        },
        /skippedLines=1/,
      ],
      [
        "bare CR # SKIP rejected (A1-F3)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace(/^(ok 1 - [^\n]+)/m, "$1\r# SKIP"),
        },
        /skippedLines=1|missing required TAP ok test/,
      ],
      [
        "omitted # fail summary line rejected (A1-F4)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("# fail 0\n", ""),
        },
        /has fail=null/,
      ],
      [
        "annotated # fail 3 # ignored rejected (A1-F4)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("# fail 0", "# fail 3 # ignored"),
        },
        /malformed TAP summary line/,
      ],
      [
        "duplicate # fail 0 summary line rejected (A1-F4)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("# fail 0", "# fail 0\n# fail 0"),
        },
        /duplicate TAP summary blocks/,
      ],
      [
        "drift 0 covered files or non-clean SANY line rejected (A2-F1)",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            /=== DispatchReship Structural Drift & Syntax Check \(10 covered files\) ===\nClean:[^\n]+/,
            "=== DispatchReship Structural Drift & Syntax Check (0 covered files) ===\nDRIFT FAILED: only SANY passed.",
          ),
        },
        /malformed or smuggled section header|exact Clean SANY/,
      ],
      [
        "null exitCode in formalModels JSON rejected (A2-F2)",
        {
          "06-formal-and-cloud-bundle.json": JSON.stringify({
            ...b.formalBundleJson,
            formalModels: {
              ...b.formalBundleJson.formalModels,
              "dispatch-reship": { ...b.formalBundleJson.formalModels["dispatch-reship"], exitCode: null },
            },
          }),
        },
        /exitCode must be 0/,
      ],
      [
        "mid-line [WARN] and real TLC error strings rejected (A2-F3)",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "Clean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed.",
            "Clean: covered files present, sidecar/barrel AST boundary intact, config/SKILL parity ok, and SANY passed. [WARN] --allow-drift",
          ),
        },
        /conflicting failure\/warning marker/,
      ],
      [
        "forged mutant stats [0 distinct] and extra [SKIP] line rejected (A2-F4)",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "  [PASS] drop_photo_review_cas: caught (SingleFinalDecisionPerReview) [100 distinct, 00s]",
            "  [PASS] drop_photo_review_cas: caught (SingleFinalDecisionPerReview) [0 distinct, 00s]",
          ),
        },
        /malformed mutant PASS line/,
      ],
      [
        "indented/trailing smuggled section header rejected (A2-F5)",
        {
          "06-formal-tlc.log": `${b.formalLog}\n  === formal:dispatch-reship (exit=1) ===\n`,
        },
        /malformed or smuggled section header/,
      ],
      [
        "smuggled [FC_FUZZ_PROOF] inside TAP ok test title",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace(
            /^ok 1 - (.+)$/m,
            'ok 1 - $1 [FC_FUZZ_PROOF] {"suite":"packages/cloud/src/__tests__/stateful_invariant_fuzz.test.ts","numRuns":500,"executedModelCommands":12500}',
          ),
        },
        /malformed \[FC_FUZZ_PROOF\]|missing required TAP ok test/,
      ],
      [
        "single suite replaced by padded dummy ok test (missing workstation suite)",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replaceAll(
            P2_FUZZ_SUITE_REQUIRED_TESTS["packages/workstation/src/__tests__/stateful_wal_crash_conformance.test.ts"][2],
            "Fake padded test title",
          ),
        },
        /missing required TAP ok test for suite "packages\/workstation\/src\/__tests__\/stateful_wal_crash_conformance\.test\.ts"/,
      ],
      [
        "duplicate TAP ok test title",
        {
          "01-fuzz-500.json": JSON.stringify({ ...b.fuzzJson, tests: b.fuzzJson.tests + 1, pass: b.fuzzJson.pass + 1 }),
          "01-fuzz-500.tap.log": b.fuzzTap
            .replace(`1..${b.fuzzJson.tests}`, `ok ${b.fuzzJson.tests + 1} - ${P2_FUZZ_SUITE_REQUIRED_TESTS["packages/cloud/src/__tests__/fast_check_invariants.test.ts"][0]}\n1..${b.fuzzJson.tests + 1}`)
            .replace(`# tests ${b.fuzzJson.tests}`, `# tests ${b.fuzzJson.tests + 1}`)
            .replace(`# pass ${b.fuzzJson.pass}`, `# pass ${b.fuzzJson.pass + 1}`),
        },
        /duplicate TAP ok test title/,
      ],
      [
        "indented subtest not ok hidden under passing top-level tests",
        {
          "01-fuzz-500.tap.log": b.fuzzTap.replace("TAP version 13\n", "TAP version 13\n    not ok 1 - hidden subtest fail\n"),
        },
        /notOkCount=1/,
      ],
      [
        "duplicate passing formal:dispatch-reship section",
        {
          "06-formal-tlc.log": `${b.formalLog}\n=== formal:dispatch-reship (exit=0) ===\n`,
        },
        /duplicate section "formal:dispatch-reship"/,
      ],
      [
        "unexpected extra section in 06-formal-tlc.log",
        {
          "06-formal-tlc.log": `${b.formalLog}\n=== formal:unknown-model (exit=0) ===\n`,
        },
        /unexpected section "formal:unknown-model"/,
      ],
      [
        "conflicting [WARN] --allow-drift marker inside formal section",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "=== formal:blind-qc-sla (exit=0) ===",
            "=== formal:blind-qc-sla (exit=0) ===\n[WARN] --allow-drift active",
          ),
        },
        /conflicting failure\/warning marker/,
      ],
      [
        "mutant swap within blind-qc-sla keeping mutant count=4",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "  [PASS] allow_self_review: caught (NoSelfReviewEverDecides)",
            "  [PASS] no_cas_acquire: caught (NoDualValidLeaseInCritical)",
          ),
        },
        /unexpected mutant "no_cas_acquire"/,
      ],
      [
        "mutant duplicate within blind-qc-sla keeping mutant count=4",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "  [PASS] allow_self_review: caught (NoSelfReviewEverDecides)",
            "  [PASS] drop_photo_review_cas: caught (SingleFinalDecisionPerReview)",
          ),
        },
        /duplicate mutant "drop_photo_review_cas"/,
      ],
      [
        "mutant forged wrong caught invariant within blind-qc-sla",
        {
          "06-formal-tlc.log": b.formalLog.replace(
            "  [PASS] allow_self_review: caught (NoSelfReviewEverDecides)",
            "  [PASS] allow_self_review: caught (TypeOK)",
          ),
        },
        /caught unexpected invariant/,
      ],
      [
        "unexpected extra model key in 06-formal-and-cloud-bundle.json",
        {
          "06-formal-and-cloud-bundle.json": JSON.stringify({
            ...b.formalBundleJson,
            formalModels: {
              ...b.formalBundleJson.formalModels,
              "bogus-model": { exitCode: 0, mainCounterexamples: 0, distinctStates: 10, mutantsExpected: 1, mutantsKilled: 1 },
            },
          }),
        },
        /unexpected formal model "bogus-model"/,
      ],
    ];

    for (const [label, overrides, pattern] of bp15Cases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `BP16-15 counterexample "${label}" was not rejected`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BP16-16 (#380): validator rejects expired top/value leases, daily reconcile failures, out-of-window dispatch failures, unsigned wxpay bypass, and soak-72h persisted DB drift/orphans", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-16-"));
  try {
    const b = buildSyntheticP2Bundle(tmpDir);
    const t0 = Date.UTC(2026, 11, 13, 16, 0, 0);
    const endNow = t0 + 72 * 3600_000;
    const outageStart = t0 + 2 * 3600_000;
    const outageEnd = t0 + 5 * 3600_000;

    const cleanSoakDb = () => ({
      runId: "p2-syn-01",
      gitHead: "ee19d9ef",
      endNowUtcMs: endNow,
      collections: {
        config: [
          { _id: "finance", value: { allowNegativeYarnFloorFen: 0 } },
          {
            _id: "cronJob_dispatchTick",
            jobKey: "dispatchTick",
            status: "succeeded",
            holderId: null,
            leaseExpiresAt: 0,
            value: { jobKey: "dispatchTick", status: "succeeded", holderId: null, leaseExpiresAt: 0 },
          },
        ],
        orders: [
          { _id: "ord_soak_refund", channel: "mp_wechat", status: "refunded", totalPaidFen: 5800 },
          { _id: "ord_soak_refund_wh", channel: "mp_wechat", status: "refunded", totalPaidFen: 5800 },
        ],
        orderPackages: [
          { _id: "pkg_soak_kd", orderIds: ["ord_soak_refund"], status: "ready_to_ship" },
        ],
        shipments: [
          { _id: "ship_pkg_soak_kd", packageId: "pkg_soak_kd", trackingNo: "SF9000000001", status: "pickup_scheduled" },
        ],
        refunds: [
          { _id: "ref_ord_soak_refund_1", orderId: "ord_soak_refund", status: "succeeded", amountFen: 5800 },
          { _id: "ref_ord_soak_refund_wh_1", orderId: "ord_soak_refund_wh", status: "succeeded", amountFen: 5800 },
        ],
        weaverStock: [],
        weaverAccounts: [
          { _id: "acc_usr_w_mismatch", userId: "usr_w_mismatch", yarnPoolBalanceFen: 0, payableBalanceFen: 500, depositFen: 0 },
        ],
        ledgerEntries: [],
      },
    });

    const cleanSoakJson = () => ({
      ok: true,
      simulation: {
        startUtcIso: new Date(t0).toISOString(),
        endUtcIso: new Date(endNow).toISOString(),
        simulatedHours: 72,
        fiveMinuteWatchdogTicks: 864,
        hourlyDispatchTicks: 72,
        hourlyDispatchSucceededTicks: 72,
        dispatchTickFailures: [],
        unexpectedDispatchTickFailures: 0,
        watchdogErrorTicks: 1,
        unexpectedWatchdogErrorTicks: 0,
        watchdogErrorRecords: [
          {
            tick: 26,
            simNowUtcMs: outageStart + 10 * 60_000,
            inOutageWindow: true,
            failedKeys: ["criticalTicketAlerts"],
            errorSummary: "criticalTicketAlerts: tkt_soak_outage_crit: HTTP 503",
            reason: "outage_webhook_503",
          },
        ],
        faultWindows: {
          webhookOutage: { startUtcMs: outageStart, endUtcMs: outageEnd },
        },
        dailyReconcileOk: true,
        dailyReconcileRuns: [
          { label: "day1_24h", simNowUtcMs: t0 + 24 * 3600_000, ymd: "20261215", ok: true, failedCount: 0, code: null, message: null, mismatches: ["usr_w_mismatch"], unexpectedMismatches: [] },
          { label: "day2_48h", simNowUtcMs: t0 + 48 * 3600_000, ymd: "20261216", ok: true, failedCount: 0, code: null, message: null, mismatches: ["usr_w_mismatch"], unexpectedMismatches: [] },
          { label: "day3_72h_final", simNowUtcMs: endNow, ymd: "20261217", ok: true, failedCount: 0, code: null, message: null, mismatches: ["usr_w_mismatch"], unexpectedMismatches: [] },
        ],
        uncaughtExceptions: 0,
        unexpectedLedgerDriftCount: 0,
        unexpectedDailyReconcileMismatches: 0,
        expiredStuckLeaseCount: 0,
        stuckLeases: [],
      },
      invariants: {
        ...Object.fromEntries(P2_SOAK_INVARIANTS.map((k) => [k, { passed: true, details: {} }])),
        no_dropped_succeeded_refund: {
          passed: true,
          details: {
            gatewaySucceededCount: 2,
            droppedRefunds: [],
            fallbackRefundId: "ref_ord_soak_refund_1",
            fallbackResolvedBeforeWebhook: true,
            fallbackReplayWebhookResponse: { ok: true, data: { ignoredEventType: "REFUND.SUCCESS" } },
            webhookTargetRefundId: "ref_ord_soak_refund_wh_1",
            webhookTargetWasRefundingBeforeCallback: true,
            unsignedWebhookRejected: true,
            unsignedWebhookResponse: { ok: false, code: "FORBIDDEN", message: "签名校验失败" },
            webhookResponse: {
              ok: true,
              data: {
                ignoredEventType: "REFUND.SUCCESS",
                refundHandled: { refundId: "ref_ord_soak_refund_wh_1", refundStatus: "succeeded" },
              },
            },
          },
        },
      },
    });

    const cleanSoakAudit = {
      orphanShipmentCount: 0,
      orphanPackageCount: 0,
      duplicateBookingCount: 0,
      negativeStockCount: 0,
      negativePayableCount: 0,
      defaultNegativeYarnCount: 0,
      unbalancedEntryCount: 0,
      expectedMismatchDriftCount: 1,
      unexpectedAccountDriftCount: 0,
      expiredStuckLeaseCount: 0,
      unsettledRefundCount: 0,
      ledgerEntryCount: 0,
      totalDebitFen: 0,
      totalCreditFen: 0,
      checkedUsersCount: 1,
    };

    const baseOverrides = {
      "02-soak-72h.json": JSON.stringify(cleanSoakJson()),
      "soak-72h-persisted-db.json": JSON.stringify(cleanSoakDb()),
      "05-ledger-stock-invariants.json": JSON.stringify({
        soakStackAudit: b.baseAudit,
        planB30DayAudit: { ...b.baseAudit, douyinOrdersCount: 8370 },
        soak72hAudit: cleanSoakAudit,
      }),
    };

    const bp16Cases = [
      [
        "top-level expired leaseExpiresAt in soak-72h-persisted-db.json",
        {
          ...baseOverrides,
          "soak-72h-persisted-db.json": JSON.stringify({
            ...cleanSoakDb(),
            collections: {
              ...cleanSoakDb().collections,
              config: [
                { _id: "finance", value: { allowNegativeYarnFloorFen: 0 } },
                {
                  _id: "cronJob_dispatchTick",
                  jobKey: "dispatchTick",
                  status: "running",
                  holderId: "lease_stuck_top",
                  leaseExpiresAt: endNow - 60_000,
                  value: { jobKey: "dispatchTick", status: "succeeded", holderId: null, leaseExpiresAt: 0 },
                },
              ],
            },
          }),
        },
        /expiredStuckLeaseCount|stuck lease|lease/i,
      ],
      [
        "doc.value expired leaseExpiresAt in soak-72h-persisted-db.json",
        {
          ...baseOverrides,
          "soak-72h-persisted-db.json": JSON.stringify({
            ...cleanSoakDb(),
            collections: {
              ...cleanSoakDb().collections,
              config: [
                { _id: "finance", value: { allowNegativeYarnFloorFen: 0 } },
                {
                  _id: "cronJob_dispatchTick",
                  jobKey: "dispatchTick",
                  status: "succeeded",
                  holderId: null,
                  leaseExpiresAt: 0,
                  value: { jobKey: "dispatchTick", status: "running", holderId: "lease_stuck_val", leaseExpiresAt: endNow - 60_000 },
                },
              ],
            },
          }),
        },
        /expiredStuckLeaseCount|stuck lease|lease/i,
      ],
      [
        "dailySettleAndReconcile.ok === false",
        {
          ...baseOverrides,
          "02-soak-72h.json": JSON.stringify({
            ...cleanSoakJson(),
            simulation: {
              ...cleanSoakJson().simulation,
              dailyReconcileRuns: [
                cleanSoakJson().simulation.dailyReconcileRuns[0],
                cleanSoakJson().simulation.dailyReconcileRuns[1],
                { ...cleanSoakJson().simulation.dailyReconcileRuns[2], ok: false, code: "INTERNAL_ERROR", message: "boom" },
              ],
            },
          }),
        },
        /dailyReconcile/i,
      ],
      [
        "dispatchPoolTick failure outside fault injection window",
        {
          ...baseOverrides,
          "02-soak-72h.json": JSON.stringify({
            ...cleanSoakJson(),
            simulation: {
              ...cleanSoakJson().simulation,
              hourlyDispatchSucceededTicks: 71,
              dispatchTickFailures: [
                {
                  tick: 804,
                  simNowUtcMs: t0 + 67 * 3600_000,
                  code: "INTERNAL_ERROR",
                  message: "injected dispatch failure",
                  inFaultWindow: false,
                  faultReason: null,
                },
              ],
            },
          }),
        },
        /dispatchTick/i,
      ],
      [
        "unsigned webhook.wxpay bypass allowed",
        {
          ...baseOverrides,
          "02-soak-72h.json": JSON.stringify({
            ...cleanSoakJson(),
            invariants: {
              ...cleanSoakJson().invariants,
              no_dropped_succeeded_refund: {
                passed: true,
                details: {
                  ...cleanSoakJson().invariants.no_dropped_succeeded_refund.details,
                  unsignedWebhookRejected: false,
                  unsignedWebhookResponse: { ok: true, data: {} },
                },
              },
            },
          }),
        },
        /unsignedWebhook/i,
      ],
      [
        "webhookResponse.ok !== true (FORBIDDEN)",
        {
          ...baseOverrides,
          "02-soak-72h.json": JSON.stringify({
            ...cleanSoakJson(),
            invariants: {
              ...cleanSoakJson().invariants,
              no_dropped_succeeded_refund: {
                passed: true,
                details: {
                  ...cleanSoakJson().invariants.no_dropped_succeeded_refund.details,
                  webhookResponse: { ok: false, code: "FORBIDDEN", message: "外部回调仅允许经 HTTP 网关或内部通道调用" },
                },
              },
            },
          }),
        },
        /webhookResponse/i,
      ],
      [
        "soak-72h-persisted-db.json unbalanced double-entry ledger",
        {
          ...baseOverrides,
          "soak-72h-persisted-db.json": JSON.stringify({
            ...cleanSoakDb(),
            collections: {
              ...cleanSoakDb().collections,
              ledgerEntries: [
                {
                  _id: "bad_entry_1",
                  eventType: "craft_accrue",
                  bizId: "pkg_soak_kd",
                  createdAt: t0 + 1000,
                  lines: [
                    { accountCode: "EXP_CRAFT_COST", debitFen: 2800, creditFen: 0 },
                    { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 2700, subAccountId: "usr_w_mismatch" },
                  ],
                },
              ],
            },
          }),
        },
        /unbalanced|debit|credit/i,
      ],
      [
        "soak-72h-persisted-db.json orphan shipment",
        {
          ...baseOverrides,
          "soak-72h-persisted-db.json": JSON.stringify({
            ...cleanSoakDb(),
            collections: {
              ...cleanSoakDb().collections,
              shipments: [
                { _id: "ship_orphan", packageId: "pkg_missing", trackingNo: "SF9999999999", status: "pickup_scheduled" },
              ],
            },
          }),
        },
        /orphanShipment/i,
      ],
    ];

    for (const [label, overrides, pattern] of bp16Cases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `BP16-16 counterexample "${label}" was not rejected`);
    }

    const leaseRes = inspectConfigLeases([
      { _id: "cronJob_dispatchTick", status: "running", holderId: "h1", leaseExpiresAt: endNow - 60_000, value: { status: "succeeded", holderId: null, leaseExpiresAt: 0 } },
      { _id: "cronJob_dailyDueAndStockAlert", status: "succeeded", holderId: null, leaseExpiresAt: 0, value: { status: "running", holderId: "h2", leaseExpiresAt: endNow - 10_000 } },
      { _id: "cronJob_weeklyGovernance", status: "running", holderId: "h3", expiresAt: endNow - 5_000 },
      { _id: "dispatchTickLock", status: "running", holderId: "h4", leaseExpiresAt: endNow + 60_000, value: { status: "running", holderId: "h4", leaseExpiresAt: endNow + 60_000 } },
      { _id: "cronJob_zeroExp", status: "running", holderId: "h5", leaseExpiresAt: 0 },
      { _id: "cronJob_strExp", status: "running", holderId: "h6", expiresAt: "9999999999999" },
      { _id: "cronJob_shadowed", status: "succeeded", holderId: "", leaseExpiresAt: endNow - 60_000, value: { status: "running", holderId: "h7" } },
      { _id: "cronJob_released", status: "succeeded", holderId: null, leaseExpiresAt: 0, value: { status: "succeeded", holderId: null, leaseExpiresAt: 0 } },
    ], endNow);
    assert.equal(leaseRes.checkedLeaseDocs, 8);
    assert.equal(leaseRes.expiredStuckLeaseCount, 6);
    assert.equal(leaseRes.validActiveLeaseCount, 1);

    const hardenedCases = [
      [
        "deleted usr_w_mismatch (expectedMismatchDriftCount=0)",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, weaverAccounts: [] } }) },
        /expectedMismatchDriftCount must be 1/,
      ],
      [
        "missing shipments collection",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: Object.fromEntries(Object.entries(cleanSoakDb().collections).filter(([k]) => k !== "shipments")) }) },
        /missing required collection array "shipments"/,
      ],
      [
        "orphan refund in DB",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, refunds: [...cleanSoakDb().collections.refunds, { _id: "ref_orphan", orderId: "ord_missing", status: "succeeded", amountFen: 5800 }] } }) },
        /unsettledRefundCount|gatewaySucceededCount must match/,
      ],
      [
        "refund order still paid in DB",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, orders: cleanSoakDb().collections.orders.map((o) => ({ ...o, status: "paid" })) } }) },
        /unsettledRefundCount/,
      ],
      [
        "shifted webhookOutage window",
        { ...baseOverrides, "02-soak-72h.json": JSON.stringify({ ...cleanSoakJson(), simulation: { ...cleanSoakJson().simulation, faultWindows: { webhookOutage: { startUtcMs: t0 + 60 * 3600_000, endUtcMs: t0 + 64 * 3600_000 } } } }) },
        /webhookOutage\.startUtcMs/,
      ],
      [
        "watchdog error DB_ERROR containing 503",
        { ...baseOverrides, "02-soak-72h.json": JSON.stringify({ ...cleanSoakJson(), simulation: { ...cleanSoakJson().simulation, watchdogErrorRecords: [{ ...cleanSoakJson().simulation.watchdogErrorRecords[0], errors: { criticalTicketAlerts: "DB_ERROR: row 503 corrupted" }, errorSummary: "criticalTicketAlerts: DB_ERROR: row 503 corrupted" }] } }) },
        /not HTTP 503 outage/,
      ],
      [
        "boolean/null coercion on uncaughtExceptions",
        { ...baseOverrides, "02-soak-72h.json": JSON.stringify({ ...cleanSoakJson(), simulation: { ...cleanSoakJson().simulation, uncaughtExceptions: null } }) },
        /must be a safe integer/,
      ],
      [
        "dailyReconcile mismatch substring spoof",
        { ...baseOverrides, "02-soak-72h.json": JSON.stringify({ ...cleanSoakJson(), simulation: { ...cleanSoakJson().simulation, dailyReconcileRuns: [cleanSoakJson().simulation.dailyReconcileRuns[0], cleanSoakJson().simulation.dailyReconcileRuns[1], { ...cleanSoakJson().simulation.dailyReconcileRuns[2], mismatches: ["usr_w_mismatch AND usr_evil"] }] } }) },
        /unexpected mismatch/,
      ],
      [
        "refundHandled.refundId mismatch",
        { ...baseOverrides, "02-soak-72h.json": JSON.stringify({ ...cleanSoakJson(), invariants: { ...cleanSoakJson().invariants, no_dropped_succeeded_refund: { passed: true, details: { ...cleanSoakJson().invariants.no_dropped_succeeded_refund.details, webhookResponse: { ok: true, data: { ignoredEventType: "REFUND.SUCCESS", refundHandled: { refundId: "ref_ord_soak_refund_1", refundStatus: "succeeded" } } } } } } }) },
        /must match webhookTargetRefundId/,
      ],
      [
        "unsignedWebhookResponse non-FORBIDDEN code",
        { ...baseOverrides, "02-soak-72h.json": JSON.stringify({ ...cleanSoakJson(), invariants: { ...cleanSoakJson().invariants, no_dropped_succeeded_refund: { passed: true, details: { ...cleanSoakJson().invariants.no_dropped_succeeded_refund.details, unsignedWebhookResponse: { ok: false, code: "INTERNAL_ERROR", message: "boom" } } } } }) },
        /FORBIDDEN/,
      ],
      [
        "duplicate ledgerEntry _id",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, ledgerEntries: [{ _id: "dup_e", eventType: "misc", bizId: "b1", createdAt: t0, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 10, creditFen: 0 }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 10 }] }, { _id: "dup_e", eventType: "misc", bizId: "b2", createdAt: t0 + 1, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 10, creditFen: 0 }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 10 }] }] } }) },
        /duplicate ledgerEntries\._id/,
      ],
      [
        "unknown ledger accountCode",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, ledgerEntries: [{ _id: "bad_acc", eventType: "misc", bizId: "b1", createdAt: t0, lines: [{ accountCode: "FAKE_CODE", debitFen: 10, creditFen: 0 }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 10 }] }] } }) },
        /invalid ledger accountCode/,
      ],
      [
        "negative depositFen",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, weaverAccounts: [{ _id: "acc_usr_w_mismatch", userId: "usr_w_mismatch", yarnPoolBalanceFen: 0, payableBalanceFen: 500, depositFen: -1 }] } }) },
        /negativePayableCount/,
      ],
      [
        "intermediate negative yarn running balance",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, ledgerEntries: [{ _id: "y_out", eventType: "yarn_claim", bizId: "c1", createdAt: t0 + 1, lines: [{ accountCode: "LIAB_YARN_POOL", debitFen: 500, creditFen: 0, subAccountId: "usr_w_soak_1" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 500 }] }, { _id: "y_in", eventType: "yarn_accrue_ship", bizId: "p1", createdAt: t0 + 2, lines: [{ accountCode: "EXP_MATERIAL_COST", debitFen: 600, creditFen: 0 }, { accountCode: "LIAB_YARN_POOL", debitFen: 0, creditFen: 600, subAccountId: "usr_w_soak_1" }] }], weaverAccounts: [...cleanSoakDb().collections.weaverAccounts, { _id: "acc_usr_w_soak_1", userId: "usr_w_soak_1", yarnPoolBalanceFen: 100, payableBalanceFen: 0, depositFen: 0 }] } }) },
        /defaultNegativeYarnCount/,
      ],
      [
        "duplicate accrual bizId",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, ledgerEntries: [{ _id: "a1", eventType: "craft_accrue", bizId: "pkg_soak_kd", createdAt: t0 + 1, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 100, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 100, subAccountId: "usr_w_soak_1" }] }, { _id: "a2", eventType: "craft_accrue", bizId: "pkg_soak_kd", createdAt: t0 + 2, lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 100, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 100, subAccountId: "usr_w_soak_1" }] }], weaverAccounts: [...cleanSoakDb().collections.weaverAccounts, { _id: "acc_usr_w_soak_1", userId: "usr_w_soak_1", yarnPoolBalanceFen: 0, payableBalanceFen: 200, depositFen: 0 }] } }) },
        /unexpectedAccountDriftCount/,
      ],
      [
        "active shipment missing trackingNo",
        { ...baseOverrides, "soak-72h-persisted-db.json": JSON.stringify({ ...cleanSoakDb(), collections: { ...cleanSoakDb().collections, shipments: [{ _id: "ship_pkg_soak_kd", packageId: "pkg_soak_kd", trackingNo: "", status: "pickup_scheduled" }] } }) },
        /duplicateBookingCount/,
      ],
    ];
    for (const [label, overrides, pattern] of hardenedCases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `BP16-16 hardened counterexample "${label}" was not rejected`);
    }

    const scrubbed = sanitizeSoakDbSnapshot({
      users: [{ phone: "138-1234-5678", bankCardNo: "6222 0212 3456 7890 123", secret: "s1", apiKey: "k1", webhookUrl: "https://hooks.example.com/tok" }],
      config: [{ _id: "auth", authHeader: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c3IifQ.sig1234567890abc" }],
    }, { runId: "p2-scrub", gitHead: "5bca3eb", endNowUtcMs: endNow });
    const scrubbedText = JSON.stringify(scrubbed);
    assert.equal(scrubbedText.includes("138-1234-5678"), false);
    assert.equal(scrubbedText.includes("6222 0212"), false);
    assert.equal(scrubbedText.includes("eyJhbGciOiJIUzI1NiI"), false);
    assert.equal(scrubbedText.includes("hooks.example.com"), false);
    assert.equal(scrubbedText.includes("apiKey"), false);
    assert.equal(scrubbedText.includes("secret"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BP16-17 (#384): validator rejects <100 daily orders, missing/failed fresh-wave reconcile, missing/bad provenance, broken order-package links, empty stock/refunds, anomalies>0, and duplicate ooo probe names", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-17-"));
  try {
    const b = buildSyntheticP2Bundle(tmpDir);
    const validSum = b.writeFiles();
    assert.doesNotThrow(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: validSum }));

    const baseDb = b.makePlanBDb();
    const sumDaily = b.planBJson.dailyThroughput.reduce((s, d) => s + d.newDouyinOrders, 0);
    assert.equal(sumDaily, b.planBJson.scale.totalDouyinOrders);

    const day13Under = structuredClone(b.planBJson);
    day13Under.dailyThroughput[12].newDouyinOrders = 99;
    day13Under.dailyThroughput[10].newDouyinOrders += 1;

    const day30Zero = structuredClone(b.planBJson);
    day30Zero.dailyThroughput[29].newDouyinOrders = 0;
    day30Zero.dailyThroughput[10].newDouyinOrders += 100;

    const missingDay20 = structuredClone(b.planBJson);
    missingDay20.dailyThroughput.splice(19, 1);

    const badFreshMode = structuredClone(b.planBJson);
    delete badFreshMode.p2Thresholds.wave20SyncReconcile.billReconcileMode;

    const missingFresh = structuredClone(b.planBJson);
    delete missingFresh.p2Thresholds.wave20FreshOrderReconcile;

    const failedFreshBills = structuredClone(b.planBJson);
    failedFreshBills.p2Thresholds.wave20FreshOrderReconcile.billsUpdatedCount = 239;

    const failedFreshNotFound = structuredClone(b.planBJson);
    failedFreshNotFound.p2Thresholds.wave20FreshOrderReconcile.notFoundTrackingCount = 1;

    const failedFreshCost = structuredClone(b.planBJson);
    failedFreshCost.p2Thresholds.wave20FreshOrderReconcile.allShippingCost350Fen = false;

    const failedFreshP95 = structuredClone(b.planBJson);
    failedFreshP95.p2Thresholds.wave20FreshOrderReconcile.samplesMs = [100, 120, 130, 140, 150, 160, 170, 180, 190, 200, 210, 5001];
    failedFreshP95.p2Thresholds.wave20FreshOrderReconcile.p95Ms = 5001;

    const missingFreshDbShip = structuredClone(baseDb);
    missingFreshDbShip.collections.shipments = missingFreshDbShip.collections.shipments.filter(
      (sh) => !(Array.isArray(sh.reconciledBillKeys) && sh.reconciledBillKeys[0]?.startsWith("BILL_FRESH_W")),
    );

    const badFreshDbShipCost = structuredClone(baseDb);
    badFreshDbShipCost.collections.shipments[1].shippingCostFen = 300;

    const badReportRunId = { ...b.planBJson, runId: "wrong-run-id" };
    const missingReportGitHead = structuredClone(b.planBJson);
    delete missingReportGitHead.gitHead;

    const badDbRunId = { ...baseDb, runId: "wrong-run-id" };
    const badDbGitHead = { ...baseDb, gitHead: "deadbeef" };

    const reverseBrokenDb = structuredClone(baseDb);
    reverseBrokenDb.collections.orderPackages[5].orderIds = ["ord_pb_4"];

    const forwardBrokenDb = structuredClone(baseDb);
    forwardBrokenDb.collections.orderPackages[5].orderIds.push("ord_pb_ghost");

    const emptyStockDb = structuredClone(baseDb);
    emptyStockDb.collections.weaverStock = [];

    const emptyRefundsDb = structuredClone(baseDb);
    emptyRefundsDb.collections.refunds = [];

    const anomaliesPositive = structuredClone(b.planBJson);
    anomaliesPositive.integrity.anomaliesCount = 1;

    const dupOooProbes = structuredClone(b.planBJson);
    dupOooProbes.p2Thresholds.outOfOrderReplay.probes[7].name = dupOooProbes.p2Thresholds.outOfOrderReplay.probes[0].name;

    const bp17Cases = [
      ["day 13 newDouyinOrders=99 (<100)", { "03-plan-b-30day.json": JSON.stringify(day13Under) }, /day 13|newDouyinOrders/i],
      ["day 30 newDouyinOrders=0 (<100)", { "03-plan-b-30day.json": JSON.stringify(day30Zero) }, /day 30|newDouyinOrders/i],
      ["missing day 20 in dailyThroughput", { "03-plan-b-30day.json": JSON.stringify(missingDay20) }, /dailyThroughput/i],
      ["missing billReconcileMode on wave20SyncReconcile", { "03-plan-b-30day.json": JSON.stringify(badFreshMode) }, /billReconcileMode/i],
      ["missing wave20FreshOrderReconcile", { "03-plan-b-30day.json": JSON.stringify(missingFresh) }, /wave20FreshOrderReconcile/i],
      ["wave20FreshOrderReconcile billsUpdatedCount=239", { "03-plan-b-30day.json": JSON.stringify(failedFreshBills) }, /billsUpdatedCount/i],
      ["wave20FreshOrderReconcile notFoundTrackingCount=1", { "03-plan-b-30day.json": JSON.stringify(failedFreshNotFound) }, /notFoundTrackingCount/i],
      ["wave20FreshOrderReconcile allShippingCost350Fen=false", { "03-plan-b-30day.json": JSON.stringify(failedFreshCost) }, /allShippingCost350Fen/i],
      ["wave20FreshOrderReconcile P95 > 5000ms", { "03-plan-b-30day.json": JSON.stringify(failedFreshP95) }, /5000ms/i],
      ["persisted DB missing BILL_FRESH_W shipments", { "plan-b-30day-persisted-db.json": JSON.stringify(missingFreshDbShip) }, /BILL_FRESH_W|fresh/i],
      ["persisted DB BILL_FRESH_W shippingCostFen=300", { "plan-b-30day-persisted-db.json": JSON.stringify(badFreshDbShipCost) }, /350|shippingCostFen/i],
      ["03-plan-b-30day.json wrong runId", { "03-plan-b-30day.json": JSON.stringify(badReportRunId) }, /runId/i],
      ["03-plan-b-30day.json missing gitHead", { "03-plan-b-30day.json": JSON.stringify(missingReportGitHead) }, /gitHead/i],
      ["plan-b-30day-persisted-db.json wrong runId", { "plan-b-30day-persisted-db.json": JSON.stringify(badDbRunId) }, /runId/i],
      ["plan-b-30day-persisted-db.json wrong gitHead", { "plan-b-30day-persisted-db.json": JSON.stringify(badDbGitHead) }, /gitHead/i],
      ["orders -> orderPackages reverse broken link", { "plan-b-30day-persisted-db.json": JSON.stringify(reverseBrokenDb) }, /orderPackage|unreferenced|droppedOrderCount/i],
      ["orderPackages -> orders forward broken link", { "plan-b-30day-persisted-db.json": JSON.stringify(forwardBrokenDb) }, /droppedOrderCount|order/i],
      ["empty weaverStock in plan-b DB", { "plan-b-30day-persisted-db.json": JSON.stringify(emptyStockDb) }, /weaverStock/i],
      ["empty refunds in plan-b DB", { "plan-b-30day-persisted-db.json": JSON.stringify(emptyRefundsDb) }, /refunds/i],
      ["anomaliesCount > 0", { "03-plan-b-30day.json": JSON.stringify(anomaliesPositive) }, /anomaliesCount/i],
      ["duplicate name among 8 outOfOrderReplay probes", { "03-plan-b-30day.json": JSON.stringify(dupOooProbes) }, /duplicate|probe/i],
    ];

    for (const [label, overrides, pattern] of bp17Cases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `BP16-17 counterexample "${label}" was not rejected`);
    }

    const withUnpaidMp = structuredClone(baseDb);
    withUnpaidMp.collections.orders.push({
      _id: "ord_mp_unpaid_race",
      channel: "mp_wechat",
      totalPaidFen: 4850,
      status: "unpaid",
    });
    const okUnpaidSum = b.writeFiles({ "plan-b-30day-persisted-db.json": JSON.stringify(withUnpaidMp) });
    assert.doesNotThrow(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: okUnpaidSum }));

    const badStepContractDb = b.writeFiles({ "plan-b-30day-persisted-db.json": JSON.stringify(badDbRunId) });
    await assert.rejects(
      () => verifyRunArtifacts({ scenarioId: "P2-stability-soak", runDir: tmpDir }),
      /plan-b-30day-persisted-db\.json runId mismatch/,
    );
    assert.ok(badStepContractDb);

    const { assertBundleCrossSnapshotProvenanceAndOwnership } = await import("../../acceptance/stepContracts.ts");
    for (const missingArt of ["03-plan-b-30day.json", "plan-b-30day-persisted-db.json"]) {
      const sMissing = b.writeFiles({});
      fs.unlinkSync(path.join(tmpDir, missingArt));
      assert.throws(
        () => assertBundleCrossSnapshotProvenanceAndOwnership({ scenarioId: "P2-stability-soak", runDir: tmpDir, summary: sMissing }),
        new RegExp(`missing required provenance artifact ${missingArt.replace(".", "\\.")}`),
        `assertBundleCrossSnapshotProvenanceAndOwnership must reject missing ${missingArt}`,
      );
    }
    b.writeFiles({});

    // /interrogate regression cases
    const fakeBillKeyDb = structuredClone(baseDb);
    fakeBillKeyDb.collections.shipments[1].reconciledBillKeys = ["BILL_FRESH_W_FAKE"];
    const cancelledFreshPkgDb = structuredClone(baseDb);
    cancelledFreshPkgDb.collections.orderPackages[1511].status = "cancelled_full";
    const missingRefundStorm = structuredClone(b.planBJson);
    delete missingRefundStorm.refundStorm;
    const oooSixProbes = structuredClone(b.planBJson);
    oooSixProbes.p2Thresholds.outOfOrderReplay = {
      probesCount: 6,
      wrongStateCount: 0,
      probes: Array.from({ length: 6 }, (_, i) => ({ name: `p_${i}`, ok: true, detail: "ok" })),
    };
    const oooWsDup = structuredClone(b.planBJson);
    oooWsDup.p2Thresholds.outOfOrderReplay.probes[7].name = ` ${oooWsDup.p2Thresholds.outOfOrderReplay.probes[0].name} `;
    const inflatedSeed = structuredClone(b.planBJson);
    inflatedSeed.scale.seedDouyinOrders = 5370;
    inflatedSeed.scale.simDouyinOrders = 3000;
    inflatedSeed.dailyThroughput = Array.from({ length: 30 }, (_, i) => ({ day: i + 1, newDouyinOrders: 100 }));
    const boolDayCoercion = structuredClone(b.planBJson);
    boolDayCoercion.dailyThroughput[0].day = true;
    const junkStockDb = structuredClone(baseDb);
    junkStockDb.collections.weaverStock = [null];
    const mismatchedRefundDb = structuredClone(b.planBJson);
    mismatchedRefundDb.refundStorm.refundRatePct = 19.5;
    const reversedDays = structuredClone(b.planBJson);
    reversedDays.dailyThroughput = [...b.planBJson.dailyThroughput].reverse();
    const interrogateCases = [
      ["malformed BILL_FRESH_W_FAKE", { "plan-b-30day-persisted-db.json": JSON.stringify(fakeBillKeyDb) }, /malformed BILL_FRESH_W/i],
      ["fresh shipment on cancelled package", { "plan-b-30day-persisted-db.json": JSON.stringify(cancelledFreshPkgDb) }, /cancelled package/i],
      ["missing refundStorm", { "03-plan-b-30day.json": JSON.stringify(missingRefundStorm) }, /missing refundStorm/i],
      ["ooo probesCount=6 (<8)", { "03-plan-b-30day.json": JSON.stringify(oooSixProbes) }, /probesCount must be >= 8/i],
      ["ooo whitespace duplicate probe name", { "03-plan-b-30day.json": JSON.stringify(oooWsDup) }, /duplicate probe name/i],
      ["seedDouyinOrders inflation", { "03-plan-b-30day.json": JSON.stringify(inflatedSeed) }, /seedDouyinOrders/i],
      ["day:true boolean coercion", { "03-plan-b-30day.json": JSON.stringify(boolDayCoercion) }, /safe integer/i],
      ["weaverStock:[null] junk", { "plan-b-30day-persisted-db.json": JSON.stringify(junkStockDb) }, /weaverStock/i],
      ["report vs DB refund rate mismatch", { "03-plan-b-30day.json": JSON.stringify(mismatchedRefundDb) }, /refund rate/i],
      ["reversed dailyThroughput order", { "03-plan-b-30day.json": JSON.stringify(reversedDays) }, /ordered days 1\.\.30/i],
    ];
    for (const [label, overrides, pattern] of interrogateCases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `interrogate case "${label}" was not rejected`);
    }

    const { saveSanitizedPlanBDb } = await import("../../sim/_lib/planBP2Benchmarks.ts");
    const provSrc = path.join(tmpDir, "raw-prov.json");
    const provOut = path.join(tmpDir, "out-prov.json");
    fs.writeFileSync(provSrc, JSON.stringify({ runId: "stale-id", gitHead: "0000000000000000", collections: { orders: [{ externalOrderId: "74927996201966010016" }] } }));
    saveSanitizedPlanBDb(provSrc, provOut, { runId: "real-id", gitHead: "abcdef1234567890" });
    const provRes = JSON.parse(fs.readFileSync(provOut, "utf8"));
    assert.equal(provRes.runId, "real-id");
    assert.equal(provRes.gitHead, "abcdef1234567890");
    assert.match(provRes.collections.orders[0].externalOrderId, /^DY_P2_/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("BP16-18 (#382): validator enforces persistent queue timeline, distinct branch entities, uncancelled tracks/bookings, duplicate callbacks, and paid settlement batch reconciliation", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-bp16-18-"));
  try {
    const b = buildSyntheticP2Bundle(tmpDir);
    const baseSummary = b.writeFiles();
    assert.doesNotThrow(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: baseSummary }));

    const cloneLedger = (mutator) => {
      const snap = b.mkLedgerSnap();
      mutator(snap.collections);
      return JSON.stringify(snap);
    };
    const mkBranchOverride = (mutator) => {
      const summary = b.writeFiles();
      const next = structuredClone(summary);
      mutator(next.branches);
      return { summary: next, overrides: {} };
    };

    const bp18Cases = [
      ["missing taskId", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, taskId: "" }) }, /taskId/i],
      ["missing preCrashQueueStatus", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, preCrashQueueStatus: "" }) }, /preCrashQueueStatus/i],
      ["bad postRestartQueueStatus", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, postRestartQueueStatus: "succeeded" }) }, /postRestartQueueStatus.*queued/i],
      ["postRestartRequiresReconcileBeforeRetry=false", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, postRestartRequiresReconcileBeforeRetry: false }) }, /postRestartRequiresReconcileBeforeRetry/i],
      ["postReconcileQueueStatus=queued", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, postReconcileQueueStatus: "queued" }) }, /postReconcileQueueStatus.*succeeded/i],
      ["pre-recovery package already settled", { "db-snapshot-step04-pre-recovery.json": JSON.stringify({ ...b.makePreWalSnap(), collections: { ...b.makePreWalSnap().collections, orderPackages: b.makePreWalSnap().collections.orderPackages.map((p, i) => (i === 0 ? { ...p, status: "settled" } : p)) } }) }, /ready_to_ship/i],
      ["recovered trackingNo in cancelledTrackingNos", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, cancelledTrackingNos: ["YD001"] }) }, /cancelled/i],
      ["kuaidi100Bookings cancelled for branch trackingNo", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, kuaidi100Bookings: [{ trackingNo: "YD002", externalOrderId: b.twinChaos.submittedOnlinePosts[1].orderIds[0], status: "cancelled" }] }) }, /kuaidi100Bookings|cancelled/i],
      ["shipment voidedTrackingNos contains branch trackingNo", { "db-snapshot-final.json": cloneLedger((c) => { c.shipments[0].voidedTrackingNos = ["YD001"]; }) }, /voided/i],
      ["duplicateCallbackReplays=0", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, duplicateCallbackReplays: 0 }) }, /duplicateCallbackReplays/i],
      ["missing duplicateCallbackReplays", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, duplicateCallbackReplays: undefined }) }, /duplicateCallbackReplays/i],
      ["totalPayoutAmountFen=1 mismatch", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, totalPayoutAmountFen: 1 }) }, /totalPayoutAmountFen|totalAmountFen/i],
      ["settlementBatches empty", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches = []; }) }, /settlementBatch/i],
      ["settlementBatch status exported", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].status = "exported"; }) }, /must be paid/i],
      ["settlementBatch payeeCount mismatch", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].payeeCount = 2; }) }, /payeeCount/i],
      ["settlementBatch totalAmountFen mismatch", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].totalAmountFen = 5600; }) }, /totalAmountFen/i],
      ["settlementBatch item status pending", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].items[0].status = "pending"; }) }, /item.*paid/i],
      ["settlementBatch item amount mismatch vs ledger", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].items[0].amountFen = 2700; c.settlementBatches[0].items[1].amountFen = 2900; }) }, /amountFen.*ledger|payout/i],
      ["settlementBatch item missing branch packageId", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].items[0].packageIds = ["pkg_other"]; }) }, /packageIds/i],
      ["orderPackage settledBatchId mismatch", { "db-snapshot-final.json": cloneLedger((c) => { c.orderPackages[0].settledBatchId = "batch_other"; }) }, /settledBatchId/i],
      ["payout ledger amount mismatch vs batch", { "db-snapshot-final.json": cloneLedger((c) => {
        const p = c.ledgerEntries.find((e) => e._id === "payout:batch_20270116:usr_1");
        p.lines[0].debitFen = 2700;
        p.lines[1].creditFen = 2700;
        c.weaverAccounts[0].payableBalanceFen = 100;
      }) }, /payout.*amount|amountFen/i],
      ["extra payout ledger entry for unknown payee", { "db-snapshot-final.json": cloneLedger((c) => {
        c.weaverAccounts.push({ _id: "acc_4", userId: "usr_4", yarnPoolBalanceFen: 0, payableBalanceFen: 0, depositFen: 0 });
        c.ledgerEntries.push(
          { _id: "accrue:pkg_extra", eventType: "craft_accrue", bizId: "pkg_extra", createdAt: Date.UTC(2027, 0, 2, 0, 0, 1), lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 100, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 100, subAccountId: "usr_4" }] },
          { _id: "payout:batch_20270116:usr_4", eventType: "payout", bizId: "batch_20270116", settlementBatchId: "batch_20270116", payeeId: "usr_4", createdAt: Date.UTC(2027, 0, 2, 0, 0, 2), lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 100, creditFen: 0, subAccountId: "usr_4" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 100 }] },
        );
      }) }, /payee|totalAmountFen|payout/i],
    ];

    for (const [label, overrides, pattern] of bp18Cases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `BP16-18 counterexample "${label}" was not rejected`);
    }

    const branchCollisionCases = [
      ["dupCallbackBranch cloned onto walCrashBranch", (brs) => { brs.dupCallbackBranch = { ...brs.walCrashBranch }; }],
      ["reviewId collision across branches", (brs) => { brs.dupCallbackBranch.reviewId = brs.walCrashBranch.reviewId; }],
      ["bagCode collision across branches", (brs) => { brs.concurrentSettleBranch.bagCode = brs.dupCallbackBranch.bagCode; }],
      ["orderId collision across branches", (brs) => { brs.dupCallbackBranch.orderId = brs.concurrentSettleBranch.orderId; }],
      ["packageId collision across branches", (brs) => { brs.concurrentSettleBranch.packageId = brs.walCrashBranch.packageId; }],
      ["fulfillWeaverId collision across branches", (brs) => { brs.dupCallbackBranch.fulfillWeaverId = brs.walCrashBranch.fulfillWeaverId; }],
      ["externalOrderId collision across branches", (brs) => { brs.dupCallbackBranch.externalOrderId = brs.walCrashBranch.externalOrderId; }],
      ["trackingNo collision across branches", (brs) => { brs.concurrentSettleBranch.trackingNo = brs.walCrashBranch.trackingNo; }],
    ];
    for (const [label, mutator] of branchCollisionCases) {
      const { summary } = mkBranchOverride(mutator);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary }), /distinct|unique|duplicate/i, `BP16-18 branch collision "${label}" was not rejected`);
    }

    const interrogateBp18Cases = [
      ["preCrashQueueStatus=queued impossible on loadFromDisk", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, preCrashQueueStatus: "queued" }) }, /preCrashQueueStatus/i],
      ["queueSnapshots missing", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, queueSnapshots: undefined }) }, /queueSnapshots/i],
      ["twinSubmittedPostsFinal mismatch", { "04-wal-crash-recovery.json": JSON.stringify({ ...b.walJson, twinSubmittedPostsFinal: 99 }) }, /twinSubmittedPostsFinal/i],
      ["payout swapped subAccountId", { "db-snapshot-final.json": cloneLedger((c) => {
        const p1 = c.ledgerEntries.find((e) => e._id === "payout:batch_20270116:usr_1");
        const p2 = c.ledgerEntries.find((e) => e._id === "payout:batch_20270116:usr_2");
        p1.lines[0].subAccountId = "usr_2";
        p2.lines[0].subAccountId = "usr_1";
      }) }, /subAccountId/i],
      ["padded settlementBatchId hides extra payout", { "db-snapshot-final.json": cloneLedger((c) => {
        c.weaverAccounts.push({ _id: "acc_4", userId: "usr_4", yarnPoolBalanceFen: 0, payableBalanceFen: 0, depositFen: 0 });
        c.ledgerEntries.push(
          { _id: "accrue:pkg_4", eventType: "craft_accrue", bizId: "pkg_4", createdAt: Date.UTC(2027, 0, 2, 0, 0, 1), lines: [{ accountCode: "EXP_CRAFT_COST", debitFen: 100, creditFen: 0 }, { accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 0, creditFen: 100, subAccountId: "usr_4" }] },
          { _id: "payout:pad:usr_4", eventType: "payout", bizId: "batch_20270116", settlementBatchId: " batch_20270116 ", payeeId: "usr_4", createdAt: Date.UTC(2027, 0, 2, 0, 0, 2), lines: [{ accountCode: "LIAB_WEAVER_PAYABLE", debitFen: 100, creditFen: 0, subAccountId: "usr_4" }, { accountCode: "ASSET_BANK_CASH", debitFen: 0, creditFen: 100 }] },
        );
      }) }, /non-canonical/i],
      ["duplicate settlementBatch id", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches.push({ ...c.settlementBatches[0], status: "exported" }); }) }, /exactly 1 settlementBatch/i],
      ["extra unpaid settlementBatch touching pkg_1", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches.push({ ...c.settlementBatches[0], _id: "batch_shadow", status: "exported" }); }) }, /extra settlementBatch/i],
      ["paidBatch items non-object junk", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].items.push(null); }) }, /array of objects/i],
      ["paidBatch ghost packageId", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].items[0].packageIds.push("pkg_ghost_999"); }) }, /packageIds entry pkg_ghost_999/i],
      ["paidBatch float paidAt", { "db-snapshot-final.json": cloneLedger((c) => { c.settlementBatches[0].paidAt = 1.5; }) }, /paidAt/i],
      ["cancelledTrackingNos non-array string", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, cancelledTrackingNos: "YD001" }) }, /cancelledTrackingNos must be an array/i],
      ["cancelledTrackingNos whitespace padded", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, cancelledTrackingNos: [" YD001 "] }) }, /cancelled/i],
      ["kuaidi100Bookings uppercase CANCELLED", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, kuaidi100Bookings: [{ trackingNo: " YD002 ", status: "CANCELLED" }] }) }, /kuaidi100Bookings/i],
      ["kuaidi100Bookings cancelledAt by packageId", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, kuaidi100Bookings: [{ packageId: "pkg_3", cancelledAt: 12345 }] }) }, /kuaidi100Bookings/i],
      ["submittedOnlinePosts cancelled flag", { "twin-chaos-state-final.json": JSON.stringify({ ...b.twinChaos, submittedOnlinePosts: b.twinChaos.submittedOnlinePosts.map((p, i) => (i === 0 ? { ...p, status: "cancelled" } : p)) }) }, /active booking/i],
      ["voidedTrackingNos non-array string", { "db-snapshot-final.json": cloneLedger((c) => { c.shipments[0].voidedTrackingNos = "YD001"; }) }, /voidedTrackingNos must be an array/i],
      ["voidedTrackingNos whitespace padded", { "db-snapshot-final.json": cloneLedger((c) => { c.shipments[0].voidedTrackingNos = [" YD001 "]; }) }, /voided/i],
      ["branch orderId swapped vs DB", { "db-snapshot-final.json": cloneLedger((c) => {
        c.orderPackages[0].orderIds = ["ord_2"];
        c.orderPackages[1].orderIds = ["ord_1"];
      }) }, /orderId\/externalOrderId mismatch/i],
    ];
    for (const [label, overrides, pattern] of interrogateBp18Cases) {
      const s = b.writeFiles(overrides);
      assert.throws(() => validateP2StabilitySoakArtifacts({ runDir: tmpDir, summary: s }), pattern, `BP16-18 interrogate "${label}" was not rejected`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

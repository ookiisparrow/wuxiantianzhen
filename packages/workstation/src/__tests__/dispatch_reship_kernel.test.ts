import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_CANCEL_COOLDOWN_MS,
  buildWalReconciliationPlan,
  collectExpiredCooldownKeys,
  computeWalRecoveryStopEpochSec,
  decideAutoCancelItemAction,
  decideAutoCancelPostConfirmCooldown,
  decideAutoReshipEligibility,
  decideAutoReshipPostBookOutcome,
  decideAutoReshipPostCancelStep,
  decideAutoReshipPreCancelGate,
  decidePostReconcileWalState,
  deriveWalCheckpointKey,
  filterRemainingWalAfterParcelsImport,
  isPendingWalCheckpoint,
  isReshipInvalidStateTransitionError,
  isReshipWalCheckpoint,
  matchParcelRowsForWalReconciliation,
  planPostParcelsImportWalUpdate,
  resolveReshipWalPackageId,
  type WalCheckpointSnapshot,
} from "../kernel/dispatchReship.kernel.ts";

const NOW_PICKUP_OPEN_UTC_MS = Date.parse("2026-06-15T04:00:00Z"); // 12:00 CST (within pickup hours)
const NOW_PICKUP_CLOSED_UTC_MS = Date.parse("2026-06-15T15:30:00Z"); // 23:30 CST (outside pickup hours)

function makeCp(overrides: Partial<WalCheckpointSnapshot> = {}): WalCheckpointSnapshot {
  return {
    weaverId: "usr_w1",
    weaverNo: "ZJ26001",
    targetOrderIds: ["6948000000000000001"],
    status: "submitting",
    updatedAt: NOW_PICKUP_OPEN_UTC_MS - 3600_000,
    ...overrides,
  };
}

void test("dispatchReship kernel: checkpoint key, pending/reship classification, and recovery stop window", () => {
  const dispatchCp = makeCp({ targetOrderIds: ["6948000000000000002", "6948000000000000001"] });
  assert.equal(deriveWalCheckpointKey(dispatchCp), "dispatch:usr_w1:6948000000000000001,6948000000000000002");
  assert.equal(isPendingWalCheckpoint(dispatchCp), true);
  assert.equal(isPendingWalCheckpoint(makeCp({ status: "submitted" })), false);
  assert.equal(isReshipWalCheckpoint(dispatchCp), false);
  assert.equal(resolveReshipWalPackageId(dispatchCp), "");

  const reshipByKey = makeCp({ checkpointKey: "reship:pkg_123" });
  assert.equal(isReshipWalCheckpoint(reshipByKey), true);
  assert.equal(resolveReshipWalPackageId(reshipByKey), "pkg_123");

  const reshipByPkg = makeCp({ checkpointKey: "reship:pkg_old", packageId: "pkg_explicit" });
  assert.equal(resolveReshipWalPackageId(reshipByPkg), "pkg_explicit");

  const nowSec = Math.floor(NOW_PICKUP_OPEN_UTC_MS / 1000);
  // Empty checkpoints -> 24h lookback
  assert.equal(computeWalRecoveryStopEpochSec({ pendingCheckpoints: [], nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }), nowSec - 24 * 3600);
  // Recent checkpoint (1h old) -> clamped to at least 24h lookback
  assert.equal(
    computeWalRecoveryStopEpochSec({ pendingCheckpoints: [{ updatedAt: NOW_PICKUP_OPEN_UTC_MS - 3600_000 }], nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }),
    nowSec - 24 * 3600,
  );
  // 5-day-old checkpoint -> earliest - 1h
  const fiveDaysAgoMs = NOW_PICKUP_OPEN_UTC_MS - 5 * 86400_000;
  assert.equal(
    computeWalRecoveryStopEpochSec({ pendingCheckpoints: [{ updatedAt: fiveDaysAgoMs }], nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }),
    Math.floor(fiveDaysAgoMs / 1000) - 3600,
  );
  // 45-day-old checkpoint -> clamped to max 29d lookback
  const fortyFiveDaysAgoMs = NOW_PICKUP_OPEN_UTC_MS - 45 * 86400_000;
  assert.equal(
    computeWalRecoveryStopEpochSec({ pendingCheckpoints: [{ updatedAt: fortyFiveDaysAgoMs }], nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }),
    nowSec - 29 * 86400,
  );
});

void test("dispatchReship kernel: buildWalReconciliationPlan separates reship and dispatch replays deterministically", () => {
  const noopPlan = buildWalReconciliationPlan({
    allCheckpoints: [makeCp({ status: "submitted" })],
    forceReconcile: false,
    nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
  });
  assert.equal(noopPlan.kind, "noop");

  const plan = buildWalReconciliationPlan({
    allCheckpoints: [
      makeCp({
        checkpointKey: "reship:pkg_r1",
        packageId: "pkg_r1",
        failedCarrierCode: "yunda",
        targetOrderIds: ["6948000000000000101"],
        status: "pending_waybill_upload",
        waybills: [{ externalOrderId: "6948000000000000101", trackingNo: "ZT1001", carrierCode: "zhongtong" }],
      }),
      makeCp({
        weaverId: "usr_w2",
        weaverNo: "ZJ26002",
        targetOrderIds: ["6948000000000000201_1"],
        parentOrderIdByTarget: { "6948000000000000201_1": "6948000000000000201" },
        status: "pending_waybill_upload",
        waybills: [{ externalOrderId: "6948000000000000201_1", trackingNo: "YD2001", carrierCode: "yunda" }],
      }),
    ],
    forceReconcile: false,
    nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
  });
  assert.equal(plan.kind, "reconcile");
  assert.equal(plan.reshipReplays.length, 1);
  assert.deepEqual(plan.reshipReplays[0], {
    checkpointKey: "reship:pkg_r1",
    packageId: "pkg_r1",
    failedCarrierCode: "yunda",
    trackingNo: "ZT1001",
    carrierCode: "zhongtong",
    targetOrderIds: ["6948000000000000101"],
  });
  assert.equal(plan.dispatchSavedRows.length, 1);
  assert.deepEqual(plan.dispatchSavedRows[0], {
    externalOrderId: "6948000000000000201_1",
    parentExternalOrderId: "6948000000000000201",
    trackingNo: "YD2001",
    carrierCode: "yunda",
  });
  assert.equal(plan.walParentByTarget["6948000000000000201_1"], "6948000000000000201");
  assert.ok(plan.reshipCheckpointsByOrderId["6948000000000000101"]);
});

void test("dispatchReship kernel: matchParcelRowsForWalReconciliation & decidePostReconcileWalState", () => {
  const reshipCp = makeCp({
    checkpointKey: "reship:pkg_r2",
    packageId: "pkg_r2",
    failedCarrierCode: "yunda",
    targetOrderIds: ["6948000000000000301"],
  });
  const dispatchCp = makeCp({
    weaverId: "usr_w2",
    weaverNo: "ZJ26002",
    targetOrderIds: ["6948000000000000401_2", "6948000000000000402"],
    parentOrderIdByTarget: { "6948000000000000401_2": "6948000000000000401" },
  });
  const matched = matchParcelRowsForWalReconciliation({
    logisticsRows: [
      { externalOrderId: "6948000000000000301", trackingNo: "ZT3001", carrierCode: "zhongtong" },
      { externalOrderId: "6948000000000000401", trackingNo: "YD4001", carrierCode: "yunda" },
      { externalOrderId: "6948000000000000999", trackingNo: "ST9999", carrierCode: "shentong" },
    ],
    unresolvedOrderIds: new Set(["6948000000000000301", "6948000000000000401_2", "6948000000000000402"]),
    walParentByTarget: { "6948000000000000401_2": "6948000000000000401" },
    reshipCheckpointsByOrderId: { "6948000000000000301": reshipCp },
    forceReconcile: false,
  });
  assert.equal(matched.reshipMatches.length, 1);
  assert.equal(matched.reshipMatches[0]?.trackingNo, "ZT3001");
  assert.deepEqual(matched.matchedDispatchTargetIds, ["6948000000000000401_2"]);
  assert.equal(matched.fallbackDispatchRows.length, 1);
  assert.equal(matched.fallbackDispatchRows[0]?.externalOrderId, "6948000000000000401_2");

  // With forceReconcile=true, unconsumed rows are included in fallbackDispatchRows
  const forcedMatch = matchParcelRowsForWalReconciliation({
    logisticsRows: [
      { externalOrderId: "6948000000000000401", trackingNo: "YD4001", carrierCode: "yunda" },
      { externalOrderId: "6948000000000000999", trackingNo: "ST9999", carrierCode: "shentong" },
    ],
    unresolvedOrderIds: new Set(["6948000000000000401_2"]),
    walParentByTarget: { "6948000000000000401_2": "6948000000000000401" },
    reshipCheckpointsByOrderId: {},
    forceReconcile: true,
  });
  assert.equal(forcedMatch.fallbackDispatchRows.length, 2);

  // Post-reconcile stuck vs clear
  const auditCp = makeCp({ weaverId: "usr_audit", status: "submitted" });
  const stuck = decidePostReconcileWalState({
    allCheckpoints: [reshipCp, dispatchCp, auditCp],
    pendingCheckpoints: [reshipCp, dispatchCp],
    unresolvedOrderIds: new Set(["6948000000000000402"]),
  });
  assert.equal(stuck.kind, "stuck");
  assert.equal(stuck.remainingCheckpoints.length, 2); // dispatchCp (still stuck) + auditCp (kept)
  assert.equal(stuck.stuckEntries.length, 1);
  assert.deepEqual(stuck.stuckEntries[0]?.orderIds, ["6948000000000000402"]);

  const cleared = decidePostReconcileWalState({
    allCheckpoints: [reshipCp, dispatchCp, auditCp],
    pendingCheckpoints: [reshipCp, dispatchCp],
    unresolvedOrderIds: new Set(),
  });
  assert.equal(cleared.kind, "clear");
  assert.equal(cleared.remainingCheckpoints.length, 1);
  assert.equal(cleared.remainingCheckpoints[0]?.status, "submitted");
});

void test("dispatchReship kernel: post-parcels-import WAL planner respects failed IDs and reship replays", () => {
  const reshipCp = makeCp({ checkpointKey: "reship:pkg_p1", packageId: "pkg_p1", targetOrderIds: ["6948000000000000501"] });
  const dispatchOkCp = makeCp({ weaverId: "usr_ok", targetOrderIds: ["6948000000000000502"] });
  const dispatchFailCp = makeCp({ weaverId: "usr_fail", targetOrderIds: ["6948000000000000503"] });

  const plan = planPostParcelsImportWalUpdate({
    existingCheckpoints: [reshipCp, dispatchOkCp, dispatchFailCp],
    logisticsRows: [
      { externalOrderId: "6948000000000000501", trackingNo: "ZT501", carrierCode: "zhongtong" },
      { externalOrderId: "6948000000000000502", trackingNo: "YD502", carrierCode: "yunda" },
      { externalOrderId: "6948000000000000503", trackingNo: "YD503", carrierCode: "yunda" },
    ],
    failedLogisticsOrderIds: new Set(["6948000000000000503"]),
  });
  assert.equal(plan.reshipReplays.length, 1);
  assert.equal(plan.confirmedOrderIds.has("6948000000000000502"), true);
  assert.equal(plan.confirmedOrderIds.has("6948000000000000503"), false);

  const remaining = filterRemainingWalAfterParcelsImport({
    existingCheckpoints: [reshipCp, dispatchOkCp, dispatchFailCp],
    confirmedOrderIds: plan.confirmedOrderIds,
    replayedReshipKeys: new Set(["reship:pkg_p1"]),
  });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]?.weaverId, "usr_fail");

  // BP14-D1: previousTrackingNo propagates across plan/match/post-import, and initialPendingKeys preserves concurrent appends
  const reshipWithPrev = makeCp({
    checkpointKey: "reship:pkg_prev",
    packageId: "pkg_prev",
    previousTrackingNo: " T1_PREV_01 ",
    targetOrderIds: ["6948000000000000511"],
    status: "pending_waybill_upload",
    waybills: [{ externalOrderId: "6948000000000000511", trackingNo: "T2_NEW_01", carrierCode: "zto" }],
  });
  const prevPlan = buildWalReconciliationPlan({
    allCheckpoints: [reshipWithPrev],
    forceReconcile: false,
    nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
  });
  assert.equal(prevPlan.kind, "reconcile");
  assert.equal(prevPlan.reshipReplays[0]?.previousTrackingNo, "T1_PREV_01");

  const prevMatch = matchParcelRowsForWalReconciliation({
    logisticsRows: [{ externalOrderId: "6948000000000000511", trackingNo: "T2_NEW_01", carrierCode: "zto" }],
    unresolvedOrderIds: new Set(["6948000000000000511"]),
    walParentByTarget: {},
    reshipCheckpointsByOrderId: { "6948000000000000511": reshipWithPrev },
    forceReconcile: false,
  });
  assert.equal(prevMatch.reshipMatches[0]?.previousTrackingNo, "T1_PREV_01");

  const prevPostPlan = planPostParcelsImportWalUpdate({
    existingCheckpoints: [reshipWithPrev],
    logisticsRows: [{ externalOrderId: "6948000000000000511", trackingNo: "T2_NEW_01", carrierCode: "zto" }],
    failedLogisticsOrderIds: new Set(),
  });
  assert.equal(prevPostPlan.reshipReplays[0]?.previousTrackingNo, "T1_PREV_01");

  const cpA = makeCp({ weaverId: "usr_a", targetOrderIds: ["ORD_A"] });
  const cpB = makeCp({ weaverId: "usr_b", targetOrderIds: ["ORD_B"] });
  const postWithConcurrent = decidePostReconcileWalState({
    allCheckpoints: [cpA, cpB],
    pendingCheckpoints: [cpA],
    unresolvedOrderIds: new Set(),
    initialPendingKeys: new Set([deriveWalCheckpointKey(cpA)]),
  });
  assert.equal(postWithConcurrent.kind, "clear");
  assert.deepEqual(
    postWithConcurrent.remainingCheckpoints.map((c) => c.targetOrderIds[0]),
    ["ORD_B"],
  );

  const importRemaining = filterRemainingWalAfterParcelsImport({
    existingCheckpoints: [cpA, cpB],
    confirmedOrderIds: new Set(["ORD_A", "ORD_B"]),
    replayedReshipKeys: new Set(),
    initialPendingKeys: new Set([deriveWalCheckpointKey(cpA)]),
  });
  assert.deepEqual(
    importRemaining.map((c) => c.targetOrderIds[0]),
    ["ORD_B"],
  );

  // F-c7c34738: matchParcelRowsForWalReconciliation skips cancelOnlyPendingSync checkpoints
  const cancelOnlyCp = makeCp({
    checkpointKey: "reship:pkg_co",
    packageId: "pkg_co",
    cancelOnlyPendingSync: true,
    targetOrderIds: ["6948000000000000512"],
    waybills: [{ externalOrderId: "6948000000000000512", trackingNo: "T2_CO", carrierCode: "zto" }],
  });
  const coMatch = matchParcelRowsForWalReconciliation({
    logisticsRows: [{ externalOrderId: "6948000000000000512", trackingNo: "T2_CO", carrierCode: "zto" }],
    unresolvedOrderIds: new Set(["6948000000000000512"]),
    walParentByTarget: {},
    reshipCheckpointsByOrderId: { "6948000000000000512": cancelOnlyCp },
    forceReconcile: false,
  });
  assert.equal(coMatch.reshipMatches.length, 0);
  assert.equal(coMatch.fallbackDispatchRows.length, 0);
  assert.equal(coMatch.matchedDispatchTargetIds.length, 0);

  // F-aae2e46d: bare INVALID_STATE_TRANSITION matches without explicit code, while INTERNAL_SERVER_ERROR never matches
  assert.equal(isReshipInvalidStateTransitionError(new Error("INVALID_STATE_TRANSITION")), true);
  assert.equal(isReshipInvalidStateTransitionError(new Error("[INTERNAL_SERVER_ERROR] 500 INVALID_STATE_TRANSITION 状态已变更")), false);
  assert.equal(isReshipInvalidStateTransitionError(Object.assign(new Error("状态已变更"), { code: "INTERNAL_SERVER_ERROR" })), false);
});

void test("dispatchReship kernel: auto-reship eligibility, pre-cancel gate, post-cancel step, and post-book outcome", () => {
  assert.equal(
    decideAutoReshipEligibility({
      effectiveMode: "full_auto",
      channelDriver: "doudian_openapi",
      riskPaused: false,
      aborting: false,
      manualStopped: false,
      nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
    }).kind,
    "block_experimental_openapi",
  );
  assert.deepEqual(
    decideAutoReshipEligibility({
      effectiveMode: "confirm_once",
      channelDriver: "ego_cdp",
      riskPaused: false,
      aborting: false,
      manualStopped: false,
      nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
    }),
    { kind: "skip", reason: "mode_not_full_auto" },
  );
  assert.deepEqual(
    decideAutoReshipEligibility({
      effectiveMode: "full_auto",
      channelDriver: "ego_cdp",
      riskPaused: false,
      aborting: false,
      manualStopped: false,
      nowUtcMs: NOW_PICKUP_CLOSED_UTC_MS,
    }),
    { kind: "skip", reason: "outside_schedule_window" },
  );
  assert.deepEqual(
    decideAutoReshipEligibility({
      effectiveMode: "full_auto",
      channelDriver: "ego_cdp",
      riskPaused: false,
      aborting: false,
      manualStopped: false,
      nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
    }),
    { kind: "eligible" },
  );

  // Pre-cancel gate
  assert.equal(
    decideAutoReshipPreCancelGate({
      targetOrderIds: [],
      oldTrackingNo: "YD1",
      unrecognizedAftersaleStatusCount: 0,
      usedFallbackAftersaleScan: false,
      matchedActiveRefundCount: 0,
      cancelOnly: false,
    }).kind,
    "block_before_cancel",
  );
  const activeRefundGate = decideAutoReshipPreCancelGate({
    targetOrderIds: ["6948000000000000601"],
    oldTrackingNo: "YD1",
    unrecognizedAftersaleStatusCount: 0,
    usedFallbackAftersaleScan: false,
    matchedActiveRefundCount: 1,
    cancelOnly: false,
  });
  assert.equal(activeRefundGate.kind, "block_before_cancel");
  assert.equal(activeRefundGate.syncRefunds, true);

  assert.equal(
    decideAutoReshipPreCancelGate({
      targetOrderIds: ["6948000000000000601"],
      oldTrackingNo: "YD1",
      unrecognizedAftersaleStatusCount: 0,
      usedFallbackAftersaleScan: false,
      matchedActiveRefundCount: 0,
      cancelOnly: false,
      prequoteVerdict: "risk",
      prequoteReason: "CAPTCHA_REQUIRED: slider",
    }).kind,
    "abort_risk",
  );
  assert.equal(
    decideAutoReshipPreCancelGate({
      targetOrderIds: ["6948000000000000601"],
      oldTrackingNo: "YD1",
      unrecognizedAftersaleStatusCount: 0,
      usedFallbackAftersaleScan: false,
      matchedActiveRefundCount: 0,
      cancelOnly: false,
      prequoteVerdict: "proceed",
    }).kind,
    "proceed_to_cancel",
  );

  // Post-cancel step
  assert.equal(
    decideAutoReshipPostCancelStep({ cancelOutcome: "already_picked_up", cancelOnly: false, shouldAbort: false, sameCloudEnv: true }).kind,
    "sync_already_picked_up",
  );
  assert.equal(
    decideAutoReshipPostCancelStep({ cancelOutcome: "cancel_failed", cancelDetail: "err", cancelOnly: false, shouldAbort: false, sameCloudEnv: true }).kind,
    "fail_cancel",
  );
  assert.equal(
    decideAutoReshipPostCancelStep({ cancelOutcome: "cancelled", cancelOnly: true, shouldAbort: false, sameCloudEnv: true }).kind,
    "reset_cancel_only_pickup",
  );
  const envAbort = decideAutoReshipPostCancelStep({ cancelOutcome: "cancelled", cancelOnly: false, shouldAbort: false, sameCloudEnv: false });
  assert.equal(envAbort.kind, "abort_after_cancel_record_cancel_only");
  assert.equal(envAbort.isEnvMismatch, true);
  assert.equal(
    decideAutoReshipPostCancelStep({ cancelOutcome: "cancelled", cancelOnly: false, shouldAbort: false, sameCloudEnv: true }).kind,
    "proceed_to_rebook",
  );

  // Post-book outcome
  const riskBook = decideAutoReshipPostBookOutcome({
    submitted: false,
    ok: false,
    ambiguous: false,
    captchaDetected: true,
  });
  assert.equal(riskBook.kind, "abort_risk");
  assert.equal(riskBook.shouldClearWalAndRecordCancelOnly, true);

  assert.equal(
    decideAutoReshipPostBookOutcome({ submitted: true, ok: true, ambiguous: false, backfillAttempted: false }).kind,
    "needs_parcel_backfill",
  );
  const missingAfterBackfill = decideAutoReshipPostBookOutcome({ submitted: true, ok: true, ambiguous: false, backfillAttempted: true });
  assert.equal(missingAfterBackfill.kind, "fail_rebook");
  assert.equal(missingAfterBackfill.isUncertain, true);
  assert.equal(missingAfterBackfill.shouldClearWalAndRecordCancelOnly, false);

  const okBook = decideAutoReshipPostBookOutcome({
    submitted: true,
    ok: true,
    ambiguous: false,
    newTrackingNo: "ZT888",
    newCarrierCode: "zhongtong",
  });
  assert.deepEqual(okBook, { kind: "record_reship", newTrackingNo: "ZT888", newCarrierCode: "zhongtong" });
});

void test("dispatchReship kernel: auto-cancel cooldown pruning, item routing, and outbound ID normalization", () => {
  const cooldowns = new Map<string, number>([
    ["pkg_expired", NOW_PICKUP_OPEN_UTC_MS - 1],
    ["pkg_boundary", NOW_PICKUP_OPEN_UTC_MS],
    ["pkg_active", NOW_PICKUP_OPEN_UTC_MS + 10_000],
  ]);
  assert.deepEqual(collectExpiredCooldownKeys(cooldowns, NOW_PICKUP_OPEN_UTC_MS), ["pkg_expired", "pkg_boundary"]);

  assert.equal(
    decideAutoCancelItemAction({
      cooldownUntilMs: undefined,
      nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
      abortRequested: true,
      riskPaused: false,
      trackingNo: "YD1",
      alreadyCancelledTrackingNos: new Map(),
      externalOrderIds: ["6948000000000000701"],
    }).kind,
    "halt_loop",
  );
  assert.equal(
    decideAutoCancelItemAction({
      cooldownUntilMs: NOW_PICKUP_OPEN_UTC_MS + 5000,
      nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
      abortRequested: false,
      riskPaused: false,
      trackingNo: "YD1",
      alreadyCancelledTrackingNos: new Map(),
      externalOrderIds: ["6948000000000000701"],
    }).kind,
    "skip_cooldown",
  );

  // Synthetic slot IDs normalize to DoudianOutboundOrderId (parent shop order ID) and deduplicate
  const browserCancel = decideAutoCancelItemAction({
    cooldownUntilMs: undefined,
    nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
    abortRequested: false,
    riskPaused: false,
    trackingNo: "YD701",
    alreadyCancelledTrackingNos: new Map(),
    confirmedRefundOrderIds: ["6948000000000000701_1", "6948000000000000701_2"],
  });
  assert.equal(browserCancel.kind, "cancel_in_browser");
  assert.deepEqual(browserCancel.targetOrderIds, ["6948000000000000701"]);

  const reuseTrack = decideAutoCancelItemAction({
    cooldownUntilMs: undefined,
    nowUtcMs: NOW_PICKUP_OPEN_UTC_MS,
    abortRequested: false,
    riskPaused: false,
    trackingNo: "YD701",
    alreadyCancelledTrackingNos: new Map([["YD701", "已取消"]]),
    externalOrderIds: ["6948000000000000702"],
  });
  assert.equal(reuseTrack.kind, "reuse_cancelled_tracking");
  assert.equal(reuseTrack.previousDetail, "已取消");

  assert.deepEqual(
    decideAutoCancelPostConfirmCooldown({ outcome: "cancelled", nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }),
    { kind: "clear_cooldown", needsRetry: false },
  );
  assert.deepEqual(
    decideAutoCancelPostConfirmCooldown({ outcome: "already_picked_up", nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }),
    { kind: "clear_cooldown", needsRetry: false },
  );
  assert.deepEqual(
    decideAutoCancelPostConfirmCooldown({ outcome: "cancel_failed", nowUtcMs: NOW_PICKUP_OPEN_UTC_MS }),
    { kind: "set_cooldown", retryAfterUtcMs: NOW_PICKUP_OPEN_UTC_MS + AUTO_CANCEL_COOLDOWN_MS, needsRetry: true },
  );
});

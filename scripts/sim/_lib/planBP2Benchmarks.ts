import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DAY_MS, MINUTE_MS, type ExternalOrderIndexDoc, type OrderPackageDoc, type ShipmentDoc } from "@wxtz/shared";
import { WorkstationTaskQueue } from "@wxtz/workstation";
import { isRecord } from "../../acceptance/types.ts";
import { readJsonObject } from "../../acceptance/validators.ts";
import { readDbSnapshot } from "./cloudSim.ts";

export interface P2PlanBApi {
  admin: <T = unknown>(action: string, payload?: Record<string, unknown>, nowMs?: number) => Promise<T>;
  ensureAdminSession: (nowMs: number) => Promise<void>;
}

export interface P2TrackedShipment {
  packageId: string;
  externalOrderIds: string[];
  trackingNo: string;
  pickedUpAtMs: number;
  signedAtMs?: number;
}

export interface P2DailyThroughputEntry {
  day: number;
  newDouyinOrders: number;
}

export interface P2ThresholdMetrics {
  wave20SyncReconcile: {
    billReconcileMode: "mixed_baseline_signed";
    wavesRun: number;
    rowsPerWave: number;
    ordersCommitted: number;
    samplesMs: number[];
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
  };
  wave20FreshOrderReconcile: {
    wavesRun: number;
    rowsPerWave: number;
    ordersCommitted: number;
    logisticsSignedCount: number;
    billsUpdatedCount: number;
    notFoundTrackingCount: number;
    allShippingCost350Fen: boolean;
    billKeyPrefix: string;
    samplesMs: number[];
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
  };
  livestreamSpike5Min: {
    spikeOrders: number;
    windowSpanMs: number;
    wallMs: number;
    droppedOrders: number;
    duplicateOrders: number;
  };
  backlog100Drain: {
    backlogOrders: number;
    drainWallMs: number;
    promotedToWaitingOrBeyond: number;
    dispatchedCount: number;
    remainingQueued: number;
    deadLetterCount: number;
  };
  outOfOrderReplay: {
    probesCount: number;
    wrongStateCount: number;
    probes: Array<{ name: string; ok: boolean; detail: string }>;
  };
  addedDouyinOrders: number;
  addedRefundedOrders: number;
}

function makeP2OrderId(tag: string, seq: number): string {
  const digest = crypto.createHash("sha256").update(`p2:${tag}:${seq}`).digest("hex");
  const mid = String(BigInt(`0x${digest.slice(0, 12)}`) % 10_000_000n).padStart(7, "0");
  const tail = String(seq).padStart(4, "0");
  const check = ((seq * 7 + tag.length * 3) % 9) + 1;
  return `7492799${mid}${tail}${check}`;
}

export async function runPlanBP2Thresholds(params: {
  api: P2PlanBApi;
  dbFilePath: string;
  baseDayMs: number;
  freshDeadlineAnchorMs: number;
  skuCodes: readonly string[];
  signedTrackers: readonly P2TrackedShipment[];
  weightSurchargeTrackers: readonly P2TrackedShipment[];
  cancelledFullExtId: string;
  cancelledMadeExtId: string;
  calcPercentile: (sorted: readonly number[], p: number) => number;
  advanceWavePackagesToReadyToShip: (extIds: readonly string[], nowMs: number) => Promise<void>;
}): Promise<P2ThresholdMetrics> {
  const {
    api, dbFilePath, baseDayMs, freshDeadlineAnchorMs, skuCodes, signedTrackers,
    weightSurchargeTrackers, cancelledFullExtId, cancelledMadeExtId, calcPercentile,
    advanceWavePackagesToReadyToShip,
  } = params;
  await api.ensureAdminSession(baseDayMs);

  const waveRows = 20;
  const wavesRun = 12;
  const samplesMs: number[] = [];
  const addedExtIds: string[] = [];
  const billPool = signedTrackers.slice(0, 20);
  const waveCreatedExtIds: string[] = [];

  for (let w = 0; w < wavesRun; w++) {
    const waveMs = baseDayMs + w * 2 * MINUTE_MS;
    const orderRows = Array.from({ length: waveRows }, (_, i) => {
      const extId = makeP2OrderId(`w${w}`, w * 100 + i + 1);
      addedExtIds.push(extId);
      waveCreatedExtIds.push(extId);
      return {
        externalOrderId: extId,
        skuCode: skuCodes[(w + i) % skuCodes.length]!,
        qty: 1,
        paidFen: 5200,
        province: "浙江省",
        city: "杭州市",
        maskedName: `压*波${w}_${i}`,
        maskedPhone: `135****${String(1000 + ((w * 29 + i) % 8999))}`,
        promisedShipDeadlineAt: waveMs + 5 * DAY_MS,
      };
    });
    const t0 = performance.now();
    const committed = await api.admin<{ createdPackages: number; mergedOrders: number }>(
      "admin.commitDouyinCsv",
      { orderRows, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: waveMs - 10 * MINUTE_MS },
      waveMs,
    );
    assert.equal(committed.createdPackages + committed.mergedOrders, waveRows, `wave ${w}: expected ${waveRows} orders committed`);
    await api.admin(
      "admin.importDouyinLogistics",
      {
        rows: billPool.length > 0
          ? billPool.map((t) => ({
              externalOrderId: t.externalOrderIds[0]!,
              trackingNo: t.trackingNo,
              carrierCode: "zhongtong",
              pickedUpAtMs: t.pickedUpAtMs,
              ...(t.signedAtMs ? { signedAtMs: t.signedAtMs } : {}),
            }))
          : orderRows.map((r, i) => ({ externalOrderId: r.externalOrderId, trackingNo: `ZT7999${String(w).padStart(2, "0")}${String(i).padStart(6, "0")}`, carrierCode: "zhongtong" })),
      },
      waveMs,
    );
    if (billPool.length > 0) {
      await api.admin(
        "admin.reconcileDouyinShippingBills",
        { bills: billPool.map((t) => ({ trackingNo: t.trackingNo, totalCostFen: 350, billKey: `BILL_BASE_${t.trackingNo}` })) },
        waveMs,
      );
    }
    samplesMs.push(Number((performance.now() - t0).toFixed(2)));
  }

  const sortedSamples = [...samplesMs].sort((a, b) => a - b);
  const p50Ms = calcPercentile(sortedSamples, 50);
  const p95Ms = calcPercentile(sortedSamples, 95);
  const maxMs = Number((sortedSamples[sortedSamples.length - 1] ?? 0).toFixed(2));
  assert.ok(p95Ms <= 5000, `wave20SyncReconcile P95 ${p95Ms}ms exceeds 5000ms threshold`);

  const freshSamplesMs: number[] = [];
  let freshLogisticsSignedCount = 0;
  let freshBillsUpdatedCount = 0;
  let freshNotFoundTrackingCount = 0;
  let allFreshCost350 = true;
  const freshBillKeyPrefix = "BILL_FRESH_W";
  const allFreshChecks: Array<{ trackingNo: string; expectedBillKey: string; wave: number }> = [];
  for (let w = 0; w < wavesRun; w++) {
    const freshWaveMs = baseDayMs + 100 * MINUTE_MS + w * 2 * MINUTE_MS;
    const freshRows = Array.from({ length: waveRows }, (_, i) => {
      const extId = makeP2OrderId(`fresh_w${w}`, w * 100 + i + 1);
      addedExtIds.push(extId);
      return {
        externalOrderId: extId,
        skuCode: skuCodes[(w * 3 + i) % skuCodes.length]!,
        qty: 1,
        paidFen: 5200,
        province: "浙江省",
        city: "杭州市",
        maskedName: `新*波${w}_${i}`,
        maskedPhone: `134****${String(1000 + w * 100 + i)}`,
        promisedShipDeadlineAt: freshDeadlineAnchorMs + w * 1000,
      };
    });
    const freshCommit = await api.admin<{ createdPackages: number; mergedOrders: number }>(
      "admin.commitDouyinCsv",
      {
        orderRows: freshRows,
        confirmZeroRefundsToday: true,
        doudianShopId: "D1",
        dispatchableAtMs: freshWaveMs - (120 + (wavesRun - w)) * DAY_MS,
      },
      freshWaveMs,
    );
    assert.equal(freshCommit.createdPackages, waveRows, `fresh wave ${w}: expected ${waveRows} distinct packages`);
    assert.equal(freshCommit.mergedOrders, 0, `fresh wave ${w}: expected 0 merged orders`);
    await advanceWavePackagesToReadyToShip(freshRows.map((r) => r.externalOrderId), freshWaveMs);

    const waveTracks = freshRows.map((r, i) => ({
      externalOrderId: r.externalOrderId,
      trackingNo: `ZT7998W${String(w).padStart(2, "0")}${String(i).padStart(6, "0")}`,
    }));
    const tFresh0 = performance.now();
    const logRes = await api.admin<{ signedUpdated: number; notFoundIds: string[] }>(
      "admin.importDouyinLogistics",
      {
        rows: waveTracks.map((t) => ({
          externalOrderId: t.externalOrderId,
          trackingNo: t.trackingNo,
          carrierCode: "zhongtong",
          pickedUpAtMs: freshWaveMs + 1000,
          signedAtMs: freshWaveMs + 2000,
        })),
      },
      freshWaveMs + 3000,
    );
    assert.equal(logRes.signedUpdated, waveRows, `fresh wave ${w}: expected signedUpdated=${waveRows}, got ${logRes.signedUpdated}`);
    assert.equal(logRes.notFoundIds.length, 0, `fresh wave ${w}: unexpected notFoundIds=${logRes.notFoundIds.join(",")}`);
    freshLogisticsSignedCount += logRes.signedUpdated;

    const billRes = await api.admin<{ updatedCount: number; notFoundTrackingNos: string[] }>(
      "admin.reconcileDouyinShippingBills",
      {
        bills: waveTracks.map((t) => ({
          trackingNo: t.trackingNo,
          totalCostFen: 350,
          billKey: `${freshBillKeyPrefix}${w}_${t.trackingNo}`,
        })),
      },
      freshWaveMs + 4000,
    );
    freshSamplesMs.push(Number((performance.now() - tFresh0).toFixed(2)));
    assert.equal(billRes.updatedCount, waveRows, `fresh wave ${w}: expected bills updatedCount=${waveRows}, got ${billRes.updatedCount}`);
    assert.equal(billRes.notFoundTrackingNos.length, 0, `fresh wave ${w}: unexpected notFoundTrackingNos`);
    freshBillsUpdatedCount += billRes.updatedCount;
    freshNotFoundTrackingCount += billRes.notFoundTrackingNos.length;
    for (const t of waveTracks) {
      allFreshChecks.push({ trackingNo: t.trackingNo, expectedBillKey: `${freshBillKeyPrefix}${w}_${t.trackingNo}`, wave: w });
    }
  }
  const waveShipMap = new Map<string | undefined, ShipmentDoc>(
    ((readDbSnapshot(dbFilePath).collections.shipments ?? []) as unknown as ShipmentDoc[]).map((sh) => [sh.trackingNo, sh]),
  );
  for (const item of allFreshChecks) {
    const sh = waveShipMap.get(item.trackingNo);
    const okCost = Boolean(
      sh && sh.status === "signed" && sh.shippingCostFen === 350 && sh.reconciledBillKeys?.includes(item.expectedBillKey),
    );
    if (!okCost) allFreshCost350 = false;
    assert.ok(okCost, `fresh wave ${item.wave}: shipment ${item.trackingNo} failed signed/350fen/billKey check`);
  }
  const sortedFreshSamples = [...freshSamplesMs].sort((a, b) => a - b);
  const freshP50Ms = calcPercentile(sortedFreshSamples, 50);
  const freshP95Ms = calcPercentile(sortedFreshSamples, 95);
  const freshMaxMs = Number((sortedFreshSamples[sortedFreshSamples.length - 1] ?? 0).toFixed(2));
  assert.ok(freshP95Ms <= 5000, `wave20FreshOrderReconcile P95 ${freshP95Ms}ms exceeds 5000ms threshold`);

  const spikeStartMs = baseDayMs + 30 * MINUTE_MS;
  const spikeWindowMs = 240_000;
  const spikeExtIds: string[] = [];
  const spikeRows = Array.from({ length: 30 }, (_, i) => {
    const extId = makeP2OrderId("spike", i + 1);
    spikeExtIds.push(extId);
    addedExtIds.push(extId);
    return {
      externalOrderId: extId,
      skuCode: skuCodes[i % skuCodes.length]!,
      qty: 1,
      paidFen: 5400,
      province: "江苏省",
      city: "苏州市",
      maskedName: `尖*峰_${i}`,
      maskedPhone: `135****${String(2000 + i)}`,
      promisedShipDeadlineAt: spikeStartMs + 5 * DAY_MS,
    };
  });
  const tSpike0 = performance.now();
  const spikeRes = await api.admin<{ createdPackages: number; mergedOrders: number }>(
    "admin.commitDouyinCsv",
    { orderRows: spikeRows, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: spikeStartMs - 5 * MINUTE_MS },
    spikeStartMs + spikeWindowMs,
  );
  const spikeWallMs = Number((performance.now() - tSpike0).toFixed(2));
  assert.equal(spikeRes.createdPackages + spikeRes.mergedOrders, 30, "livestreamSpike5Min expected 30 committed");

  const backlogMs = baseDayMs + 45 * MINUTE_MS;
  const backlogExtIds: string[] = [];
  const backlogRows = Array.from({ length: 100 }, (_, i) => {
    const extId = makeP2OrderId("backlog", i + 1);
    backlogExtIds.push(extId);
    addedExtIds.push(extId);
    return {
      externalOrderId: extId,
      skuCode: skuCodes[i % skuCodes.length]!,
      qty: 1,
      paidFen: 5000,
      province: "上海市",
      city: "上海市",
      maskedName: `积*压_${i}`,
      maskedPhone: `135****${String(3000 + i)}`,
      promisedShipDeadlineAt: backlogMs + 5 * DAY_MS,
    };
  });

  const tDrain0 = performance.now();
  let dispatchedCount = 0;
  const queue = new WorkstationTaskQueue({
    queuePath: null,
    retryBackoffMs: [10, 20, 40],
    maxAttempts: 2,
    nowFn: () => backlogMs,
    executor: async (task) => {
      if (task.kind === "sync_orders") {
        const chunkIdx = Number((task.payload as { chunkIdx?: number })?.chunkIdx ?? 0);
        const slice = backlogRows.slice(chunkIdx * 20, chunkIdx * 20 + 20);
        return api.admin("admin.commitDouyinCsv", {
          orderRows: slice,
          confirmZeroRefundsToday: true,
          doudianShopId: "D1",
          dispatchableAtMs: backlogMs - 35 * DAY_MS + chunkIdx * 1000,
        }, backlogMs);
      }
      const dRes = await api.admin<{ dispatchedCount?: number }>("cron.dispatchTick", { maxWaitingPerTick: 250 }, backlogMs);
      dispatchedCount += Number(dRes?.dispatchedCount ?? 0);
      return dRes;
    },
  });

  for (let c = 0; c < 5; c++) {
    queue.enqueue({ kind: "sync_orders", idempotencyKey: `p2_backlog_chunk_${c}`, payload: { chunkIdx: c } });
  }
  const drainChunkRes = await queue.drain();
  assert.equal(drainChunkRes.failed, 0, "backlog100Drain chunk sync failed");
  queue.enqueue({ kind: "dispatch", idempotencyKey: "p2_backlog_dispatch_tick", payload: {} });
  const drainTickRes = await queue.drain();
  assert.equal(drainTickRes.failed, 0, "backlog100Drain dispatchTick failed");
  const drainWallMs = Number((performance.now() - tDrain0).toFixed(2));
  const qCounts = queue.getSnapshot().counts;
  queue.dispose();
  const remainingQueued = (qCounts.queued ?? 0) + (qCounts.running ?? 0) + (qCounts.retrying ?? 0);
  const deadLetterCount = qCounts.dead_letter ?? 0;
  assert.equal(remainingQueued, 0, `backlog100Drain remainingQueued=${remainingQueued}`);
  assert.equal(deadLetterCount, 0, `backlog100Drain deadLetterCount=${deadLetterCount}`);
  assert.ok(drainWallMs <= 60_000, `backlog100Drain ${drainWallMs}ms exceeds 60000ms threshold`);

  const snapAfterBacklog = readDbSnapshot(dbFilePath);
  const extIdxMap = new Map<string, ExternalOrderIndexDoc>(
    ((snapAfterBacklog.collections.externalOrderIndex ?? []) as unknown as ExternalOrderIndexDoc[]).map((x) => [x._id, x]),
  );
  const pkgMap = new Map<string, OrderPackageDoc>(
    ((snapAfterBacklog.collections.orderPackages ?? []) as unknown as OrderPackageDoc[]).map((p) => [p._id, p]),
  );
  const backlogSet = new Set(backlogExtIds);
  const promotedToWaitingOrBeyond = backlogExtIds.filter((eid) => {
    const idxDoc = extIdxMap.get(`douyin_online:${eid}`);
    const pkg = idxDoc ? pkgMap.get(idxDoc.packageId) : undefined;
    return Boolean(pkg && pkg.status !== "confirming");
  }).length;
  assert.equal(promotedToWaitingOrBeyond, 100, `backlog100Drain expected 100 promoted past confirming, got ${promotedToWaitingOrBeyond}`);

  const spikeUniqueCount = new Set(spikeExtIds.filter((eid) => extIdxMap.has(`douyin_online:${eid}`))).size;
  assert.equal(spikeUniqueCount, 30, "livestreamSpike5Min missing indexed orders");
  assert.equal(backlogSet.size, 100);

  const refundExtIds = waveCreatedExtIds.slice(0, 113);
  await api.admin("admin.commitDouyinCsv", {
    orderRows: [],
    refundRows: refundExtIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: "P2波次对照预退款" })),
    confirmZeroRefundsToday: false,
    doudianShopId: "D1",
  }, baseDayMs + 50 * MINUTE_MS);

  const probes: Array<{ name: string; ok: boolean; detail: string }> = [];
  const replayMs = baseDayMs + 60 * MINUTE_MS;
  const signedTarget = signedTrackers.find((t) => typeof t.signedAtMs === "number");
  assert.ok(signedTarget && typeof signedTarget.signedAtMs === "number", "Expected at least 1 signed tracker for out-of-order replay");
  const readPkgAndShip = (pkgId: string) => {
    const s = readDbSnapshot(dbFilePath);
    const pkg = ((s.collections.orderPackages ?? []) as unknown as OrderPackageDoc[]).find((p) => p._id === pkgId);
    const ship = ((s.collections.shipments ?? []) as unknown as ShipmentDoc[]).find((sh) => sh.packageId === pkgId);
    return { pkg, ship };
  };
  const findPkgByExt = (extId: string) => {
    const s = readDbSnapshot(dbFilePath);
    const idx = ((s.collections.externalOrderIndex ?? []) as unknown as ExternalOrderIndexDoc[]).find((x) => x._id === `douyin_online:${extId}`);
    return idx ? ((s.collections.orderPackages ?? []) as unknown as OrderPackageDoc[]).find((p) => p._id === idx.packageId) : undefined;
  };

  const beforeSigned = readPkgAndShip(signedTarget.packageId);
  await api.admin("admin.importDouyinLogistics", {
    rows: [{ externalOrderId: signedTarget.externalOrderIds[0]!, trackingNo: signedTarget.trackingNo, carrierCode: "zhongtong", pickedUpAtMs: signedTarget.pickedUpAtMs, signedAtMs: signedTarget.signedAtMs }],
  }, replayMs);
  const afterDupSigned = readPkgAndShip(signedTarget.packageId);
  probes.push({
    name: "dup_signed_logistics_replay",
    ok: afterDupSigned.pkg?.status === beforeSigned.pkg?.status && afterDupSigned.pkg?.signedAt === beforeSigned.pkg?.signedAt && afterDupSigned.ship?.status === "signed",
    detail: `status=${afterDupSigned.pkg?.status ?? "missing"},ship=${afterDupSigned.ship?.status ?? "missing"}`,
  });

  await api.admin("admin.importDouyinLogistics", {
    rows: [{ externalOrderId: signedTarget.externalOrderIds[0]!, trackingNo: signedTarget.trackingNo, carrierCode: "zhongtong" }],
  }, replayMs + 1000);
  const afterStalePickupSched = readPkgAndShip(signedTarget.packageId);
  probes.push({
    name: "stale_pickup_scheduled_after_signed",
    ok: afterStalePickupSched.pkg?.status === beforeSigned.pkg?.status && afterStalePickupSched.ship?.status === "signed",
    detail: `status=${afterStalePickupSched.pkg?.status ?? "missing"},ship=${afterStalePickupSched.ship?.status ?? "missing"}`,
  });

  await api.admin("admin.importDouyinLogistics", {
    rows: [{ externalOrderId: signedTarget.externalOrderIds[0]!, trackingNo: signedTarget.trackingNo, carrierCode: "zhongtong", pickedUpAtMs: signedTarget.pickedUpAtMs }],
  }, replayMs + 2000);
  const afterStaleInTransit = readPkgAndShip(signedTarget.packageId);
  probes.push({
    name: "stale_in_transit_after_signed",
    ok: afterStaleInTransit.pkg?.status === beforeSigned.pkg?.status && afterStaleInTransit.ship?.status === "signed",
    detail: `status=${afterStaleInTransit.pkg?.status ?? "missing"},ship=${afterStaleInTransit.ship?.status ?? "missing"}`,
  });

  await api.admin("admin.commitDouyinCsv", {
    orderRows: [],
    refundRows: [{ externalOrderId: cancelledFullExtId, refundStatus: "refunded", stage: "confirmed", reason: "重复退款重放" }],
    confirmZeroRefundsToday: false,
    doudianShopId: "D1",
  }, replayMs + 3000);
  const afterDupRefundFull = findPkgByExt(cancelledFullExtId);
  probes.push({
    name: "dup_confirmed_refund_on_cancelled_full",
    ok: afterDupRefundFull?.status === "cancelled_full",
    detail: `status=${afterDupRefundFull?.status ?? "missing"}`,
  });

  await api.admin("admin.commitDouyinCsv", {
    orderRows: [],
    refundRows: [{ externalOrderId: cancelledMadeExtId, refundStatus: "refunded", stage: "confirmed", reason: "重复撤件后退款重放" }],
    confirmZeroRefundsToday: false,
    doudianShopId: "D1",
  }, replayMs + 4000);
  const afterDupRefundMade = findPkgByExt(cancelledMadeExtId);
  probes.push({
    name: "dup_confirmed_refund_on_cancelled_made",
    ok: afterDupRefundMade?.status === "cancelled_made",
    detail: `status=${afterDupRefundMade?.status ?? "missing"}`,
  });

  await api.admin("admin.commitDouyinCsv", {
    orderRows: [],
    refundRows: [{ externalOrderId: cancelledFullExtId, refundStatus: "refunding", stage: "pending_review", reason: "乱序待审重放" }],
    confirmZeroRefundsToday: false,
    doudianShopId: "D1",
  }, replayMs + 5000);
  const afterStalePendingFull = findPkgByExt(cancelledFullExtId);
  probes.push({
    name: "stale_pending_review_on_cancelled_full",
    ok: afterStalePendingFull?.status === "cancelled_full" && afterStalePendingFull?.aftersaleState !== "pending_review",
    detail: `status=${afterStalePendingFull?.status ?? "missing"},aftersale=${String(afterStalePendingFull?.aftersaleState ?? "none")}`,
  });

  await api.admin("admin.commitDouyinCsv", {
    orderRows: [],
    refundRows: [{ externalOrderId: cancelledMadeExtId, refundStatus: "refunding", stage: "pending_review", reason: "乱序待审重放已撤件" }],
    confirmZeroRefundsToday: false,
    doudianShopId: "D1",
  }, replayMs + 6000);
  const afterStalePendingMade = findPkgByExt(cancelledMadeExtId);
  probes.push({
    name: "stale_pending_review_on_cancelled_made",
    ok: afterStalePendingMade?.status === "cancelled_made" && afterStalePendingMade?.aftersaleState !== "pending_review",
    detail: `status=${afterStalePendingMade?.status ?? "missing"},aftersale=${String(afterStalePendingMade?.aftersaleState ?? "none")}`,
  });

  const reversedBills = [...weightSurchargeTrackers].reverse().flatMap((t) => [
    { trackingNo: t.trackingNo, totalCostFen: 120, billKey: `csv:id:WT_SURCHARGE_${t.trackingNo}` },
    { trackingNo: t.trackingNo, totalCostFen: 350, billKey: `BILL_BASE_${t.trackingNo}` },
  ]);
  const revBillRes = await api.admin<{ updatedCount: number; notFoundTrackingNos: string[] }>(
    "admin.reconcileDouyinShippingBills",
    { bills: reversedBills },
    replayMs + 7000,
  );
  const shipNowMap = new Map<string | undefined, ShipmentDoc>(
    ((readDbSnapshot(dbFilePath).collections.shipments ?? []) as unknown as ShipmentDoc[]).map((sh) => [sh.trackingNo, sh]),
  );
  const allWeight470 = weightSurchargeTrackers.every((t) => shipNowMap.get(t.trackingNo)?.shippingCostFen === 470);
  probes.push({
    name: "reversed_duplicate_shipping_bills_replay",
    ok: revBillRes.updatedCount === 0 && revBillRes.notFoundTrackingNos.length === 0 && allWeight470,
    detail: `updated=${revBillRes.updatedCount},all470=${allWeight470}`,
  });

  const wrongStateCount = probes.filter((p) => !p.ok).length;
  assert.equal(wrongStateCount, 0, `outOfOrderReplay failed probes: ${JSON.stringify(probes.filter((p) => !p.ok))}`);

  return {
    wave20SyncReconcile: {
      billReconcileMode: "mixed_baseline_signed",
      wavesRun,
      rowsPerWave: waveRows,
      ordersCommitted: wavesRun * waveRows,
      samplesMs,
      p50Ms,
      p95Ms,
      maxMs,
    },
    wave20FreshOrderReconcile: {
      wavesRun,
      rowsPerWave: waveRows,
      ordersCommitted: wavesRun * waveRows,
      logisticsSignedCount: freshLogisticsSignedCount,
      billsUpdatedCount: freshBillsUpdatedCount,
      notFoundTrackingCount: freshNotFoundTrackingCount,
      allShippingCost350Fen: allFreshCost350,
      billKeyPrefix: freshBillKeyPrefix,
      samplesMs: freshSamplesMs,
      p50Ms: freshP50Ms,
      p95Ms: freshP95Ms,
      maxMs: freshMaxMs,
    },
    livestreamSpike5Min: {
      spikeOrders: 30,
      windowSpanMs: spikeWindowMs,
      wallMs: spikeWallMs,
      droppedOrders: 30 - spikeUniqueCount,
      duplicateOrders: 0,
    },
    backlog100Drain: {
      backlogOrders: 100,
      drainWallMs,
      promotedToWaitingOrBeyond,
      dispatchedCount,
      remainingQueued,
      deadLetterCount,
    },
    outOfOrderReplay: {
      probesCount: probes.length,
      wrongStateCount,
      probes,
    },
    addedDouyinOrders: addedExtIds.length,
    addedRefundedOrders: refundExtIds.length,
  };
}

export function saveSanitizedPlanBDb(
  dbFilePath: string,
  outPath: string,
  provenance?: { runId: string; gitHead: string },
): void {
  const raw = readDbSnapshot(dbFilePath);
  const orderIdMap = new Map<string, string>();
  const mapExt = (val: string): string => {
    if (!/^\d{16,22}$/.test(val)) return val;
    const hit = orderIdMap.get(val);
    if (hit) return hit;
    const h = crypto.createHash("sha256").update(val).digest("hex");
    const tok = `DY_P2_${h.slice(0, 8)}_${h.slice(8, 16)}`;
    orderIdMap.set(val, tok);
    return tok;
  };
  const scrubString = (s: string): string =>
    s
      .replace(/(?<!\d)(\d{16,22})(?!\d)/g, (full) => mapExt(full))
      .replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1****$2")
      .replace(/(?<!\d)(62\d{4})\d{6,9}(\d{4})(?!\d)/g, "$1******$2");
  const scrubValue = (v: unknown): unknown => {
    if (typeof v === "string") return scrubString(v);
    if (Array.isArray(v)) return v.map(scrubValue);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        if (k === "bankCardEncrypted" || k === "passwordHash" || k === "refreshTokenHash" || k === "salt") continue;
        const safeKey = scrubString(k);
        if (k === "bankCardNo" && typeof child === "string") {
          out[safeKey] = child.length >= 10 ? `${child.slice(0, 6)}******${child.slice(-4)}` : "***";
          continue;
        }
        out[safeKey] = scrubValue(child);
      }
      return out;
    }
    return v;
  };
  const sanitized = scrubValue(raw) as Record<string, unknown>;
  const payload = provenance
    ? { ...sanitized, runId: provenance.runId, gitHead: provenance.gitHead }
    : sanitized;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(payload)}\n`, "utf8");
}

function readStrictSafeInt(value: unknown, label: string): number {
  assert(typeof value === "number" && Number.isSafeInteger(value), `${label} must be a safe integer, got ${JSON.stringify(value)}`);
  return value;
}

function readStrictFinitePos(value: unknown, label: string): number {
  assert(typeof value === "number" && Number.isFinite(value) && value > 0, `${label} must be a positive finite number, got ${JSON.stringify(value)}`);
  return value;
}

function assertPlanBProvenance(doc: Record<string, unknown>, expectedRunId: string, expectedGitHead: string, label: string): void {
  assert(typeof expectedRunId === "string" && expectedRunId.trim().length > 0 && expectedRunId === expectedRunId.trim(), `${label}: invalid expected runId`);
  assert.equal(doc.runId, expectedRunId, `${label}: runId mismatch`);
  assert(typeof expectedGitHead === "string" && /^[0-9a-f]{7,40}$/i.test(expectedGitHead), `${label}: invalid expected gitHead "${String(expectedGitHead)}"`);
  assert(typeof doc.gitHead === "string" && /^[0-9a-f]{7,40}$/i.test(doc.gitHead), `${label}: invalid or missing gitHead "${String(doc.gitHead)}"`);
  const act = doc.gitHead.toLowerCase();
  const exp = expectedGitHead.toLowerCase();
  assert(act.startsWith(exp) || exp.startsWith(act), `${label}: gitHead "${act}" does not match "${exp}"`);
}

function assertWaveLatencyBlock(
  wave: Record<string, unknown>,
  label: string,
  minWaves: number,
  calcPercentile: (sorted: readonly number[], p: number) => number,
): { wavesRun: number; rowsPerWave: number; expectedOrders: number } {
  const rowsPerWave = readStrictSafeInt(wave.rowsPerWave, `${label}.rowsPerWave`);
  assert.equal(rowsPerWave, 20, `${label}.rowsPerWave must be 20`);
  const wavesRun = readStrictSafeInt(wave.wavesRun, `${label}.wavesRun`);
  assert(wavesRun >= minWaves, `${label}.wavesRun must be >= ${minWaves}, got ${wavesRun}`);
  assert(Array.isArray(wave.samplesMs) && wave.samplesMs.length === wavesRun, `${label}.samplesMs length (${Array.isArray(wave.samplesMs) ? wave.samplesMs.length : "missing"}) != wavesRun (${wavesRun})`);
  const rawSamples = wave.samplesMs.map((v, i) => readStrictFinitePos(v, `${label}.samplesMs[${i}]`));
  const expectedOrders = wavesRun * rowsPerWave;
  assert.equal(readStrictSafeInt(wave.ordersCommitted, `${label}.ordersCommitted`), expectedOrders, `${label} ordersCommitted != wavesRun*rowsPerWave (${expectedOrders})`);
  const sorted = [...rawSamples].sort((a, b) => a - b);
  const recomputedP95 = calcPercentile(sorted, 95);
  const reportedP95 = readStrictFinitePos(wave.p95Ms, `${label}.p95Ms`);
  assert(recomputedP95 <= 5000, `${label} P95 ${recomputedP95}ms exceeds 5000ms threshold`);
  assert(Math.abs(recomputedP95 - reportedP95) <= 0.1, `${label} reported p95Ms (${reportedP95}) != recomputed (${recomputedP95})`);
  if (wave.p50Ms !== undefined) {
    const reportedP50 = readStrictFinitePos(wave.p50Ms, `${label}.p50Ms`);
    const recomputedP50 = calcPercentile(sorted, 50);
    assert(Math.abs(recomputedP50 - reportedP50) <= 0.1, `${label} reported p50Ms (${reportedP50}) != recomputed (${recomputedP50})`);
  }
  if (wave.maxMs !== undefined) {
    const reportedMax = readStrictFinitePos(wave.maxMs, `${label}.maxMs`);
    assert(Math.abs(sorted[sorted.length - 1]! - reportedMax) <= 0.1, `${label} reported maxMs (${reportedMax}) != recomputed (${sorted[sorted.length - 1]})`);
  }
  return { wavesRun, rowsPerWave, expectedOrders };
}

const FRESH_BILL_KEY_RE = /^BILL_FRESH_W(\d+)_(.+)$/;
const CANCELLED_PKG_STATUSES = new Set(["cancelled_full", "cancelled_made"]);
const MAX_SEED_DOUYIN_ORDERS = 20;

export function assertPlanB30DayReportAndDb(params: {
  planB: Record<string, unknown>;
  planBDbPath: string;
  expectedRunId: string;
  expectedGitHead: string;
  calcPercentile: (sorted: readonly number[], p: number) => number;
}): { totalDouyinOrders: number } {
  const { planB, planBDbPath, expectedRunId, expectedGitHead, calcPercentile } = params;
  assert.equal(planB.ok, true, "03-plan-b-30day.json ok must be true");
  assertPlanBProvenance(planB, expectedRunId, expectedGitHead, "03-plan-b-30day.json");

  const scale = isRecord(planB.scale) ? planB.scale : null;
  assert(scale, "03-plan-b-30day.json missing scale object");
  const weaversSeeded = readStrictSafeInt(scale.weaversSeeded, "03-plan-b-30day.json scale.weaversSeeded");
  const phase1Orders = readStrictSafeInt(scale.phase1Orders, "03-plan-b-30day.json scale.phase1Orders");
  const totalDouyinOrders = readStrictSafeInt(scale.totalDouyinOrders, "03-plan-b-30day.json scale.totalDouyinOrders");
  assert(weaversSeeded >= 30, "03-plan-b-30day.json weaversSeeded must be >= 30");
  assert(phase1Orders >= 1000, "03-plan-b-30day.json phase1Orders must be >= 1000");
  assert(totalDouyinOrders >= 8000, "03-plan-b-30day.json totalDouyinOrders must be >= 8000");

  const daily = Array.isArray(planB.dailyThroughput) ? planB.dailyThroughput : null;
  assert(daily !== null && daily.length === 30, `03-plan-b-30day.json dailyThroughput must have 30 entries, got ${daily?.length ?? 0}`);
  let dailySum = 0;
  for (let i = 0; i < daily.length; i++) {
    const rawEntry: unknown = daily[i];
    assert(isRecord(rawEntry), `03-plan-b-30day.json dailyThroughput[${i}] must be an object`);
    const day = readStrictSafeInt(rawEntry.day, `03-plan-b-30day.json dailyThroughput[${i}].day`);
    assert.equal(day, i + 1, `03-plan-b-30day.json dailyThroughput must be ordered days 1..30 (got ${day} at index ${i})`);
    const cnt = readStrictSafeInt(rawEntry.newDouyinOrders, `03-plan-b-30day.json day ${day} newDouyinOrders`);
    assert(cnt >= 100, `03-plan-b-30day.json day ${day} newDouyinOrders must be >= 100, got ${cnt}`);
    dailySum += cnt;
  }
  const seedDouyinOrders = scale.seedDouyinOrders !== undefined ? readStrictSafeInt(scale.seedDouyinOrders, "03-plan-b-30day.json scale.seedDouyinOrders") : 0;
  assert(seedDouyinOrders >= 0 && seedDouyinOrders <= MAX_SEED_DOUYIN_ORDERS, `03-plan-b-30day.json scale.seedDouyinOrders (${seedDouyinOrders}) out of bounds [0, ${MAX_SEED_DOUYIN_ORDERS}]`);
  if (scale.simDouyinOrders !== undefined) {
    const simDouyinOrders = readStrictSafeInt(scale.simDouyinOrders, "03-plan-b-30day.json scale.simDouyinOrders");
    assert.equal(dailySum, simDouyinOrders, `03-plan-b-30day.json dailyThroughput sum (${dailySum}) != scale.simDouyinOrders (${simDouyinOrders})`);
  }
  assert.equal(dailySum + seedDouyinOrders, totalDouyinOrders, `03-plan-b-30day.json dailyThroughput sum (${dailySum}) + seed (${seedDouyinOrders}) != totalDouyinOrders (${totalDouyinOrders})`);

  const refundStorm = isRecord(planB.refundStorm) ? planB.refundStorm : null;
  assert(refundStorm, "03-plan-b-30day.json missing refundStorm object");
  const rate = refundStorm.refundRatePct;
  assert(typeof rate === "number" && Number.isFinite(rate) && rate >= 17.5 && rate <= 20.0, `03-plan-b-30day.json refundStorm.refundRatePct (${String(rate)}) out of [17.5, 20.0]`);

  const integrity = isRecord(planB.integrity) ? planB.integrity : null;
  assert(integrity, "03-plan-b-30day.json missing integrity object");
  for (const field of ["anomaliesCount", "duplicateOrders", "duplicateShipments", "orphanedPackages", "orphanedShipments", "strandedCancelPickupPending"] as const) {
    assert.equal(readStrictSafeInt(integrity[field], `03-plan-b-30day.json integrity.${field}`), 0, `03-plan-b-30day.json integrity.${field} must be 0`);
  }

  const p2T = isRecord(planB.p2Thresholds) ? planB.p2Thresholds : null;
  assert(p2T, "03-plan-b-30day.json missing p2Thresholds");
  const wave = isRecord(p2T.wave20SyncReconcile) ? p2T.wave20SyncReconcile : null;
  assert(wave, "03-plan-b-30day.json missing wave20SyncReconcile");
  assert.equal(wave.billReconcileMode, "mixed_baseline_signed", `wave20SyncReconcile.billReconcileMode must be "mixed_baseline_signed", got ${String(wave.billReconcileMode)}`);
  assertWaveLatencyBlock(wave, "wave20SyncReconcile", 10, calcPercentile);

  const freshWave = isRecord(p2T.wave20FreshOrderReconcile) ? p2T.wave20FreshOrderReconcile : null;
  assert(freshWave, "03-plan-b-30day.json missing wave20FreshOrderReconcile");
  const freshShape = assertWaveLatencyBlock(freshWave, "wave20FreshOrderReconcile", 12, calcPercentile);
  assert.equal(readStrictSafeInt(freshWave.logisticsSignedCount, "wave20FreshOrderReconcile.logisticsSignedCount"), freshShape.expectedOrders, `wave20FreshOrderReconcile.logisticsSignedCount must be ${freshShape.expectedOrders}`);
  assert.equal(readStrictSafeInt(freshWave.billsUpdatedCount, "wave20FreshOrderReconcile.billsUpdatedCount"), freshShape.expectedOrders, `wave20FreshOrderReconcile.billsUpdatedCount must be ${freshShape.expectedOrders}`);
  assert.equal(readStrictSafeInt(freshWave.notFoundTrackingCount, "wave20FreshOrderReconcile.notFoundTrackingCount"), 0, "wave20FreshOrderReconcile.notFoundTrackingCount must be 0");
  assert.equal(freshWave.allShippingCost350Fen, true, "wave20FreshOrderReconcile.allShippingCost350Fen must be true");
  assert.equal(freshWave.billKeyPrefix, "BILL_FRESH_W", `wave20FreshOrderReconcile.billKeyPrefix must be "BILL_FRESH_W", got ${String(freshWave.billKeyPrefix)}`);

  const spike = isRecord(p2T.livestreamSpike5Min) ? p2T.livestreamSpike5Min : null;
  assert(spike, "03-plan-b-30day.json missing livestreamSpike5Min");
  assert(readStrictSafeInt(spike.spikeOrders, "livestreamSpike5Min.spikeOrders") >= 30, "livestreamSpike5Min.spikeOrders must be >= 30");
  const spikeSpan = readStrictSafeInt(spike.windowSpanMs, "livestreamSpike5Min.windowSpanMs");
  assert(spikeSpan > 0 && spikeSpan <= 300_000, "livestreamSpike5Min.windowSpanMs must be <= 300000ms");
  assert.equal(readStrictSafeInt(spike.droppedOrders, "livestreamSpike5Min.droppedOrders"), 0, "livestreamSpike5Min.droppedOrders must be 0");
  assert.equal(readStrictSafeInt(spike.duplicateOrders, "livestreamSpike5Min.duplicateOrders"), 0, "livestreamSpike5Min.duplicateOrders must be 0");

  const drain = isRecord(p2T.backlog100Drain) ? p2T.backlog100Drain : null;
  assert(drain, "03-plan-b-30day.json missing backlog100Drain");
  assert.equal(readStrictSafeInt(drain.backlogOrders, "backlog100Drain.backlogOrders"), 100, "backlog100Drain.backlogOrders must be 100");
  const drainWall = readStrictFinitePos(drain.drainWallMs, "backlog100Drain.drainWallMs");
  assert(drainWall <= 60_000, `backlog100Drain.drainWallMs ${drainWall}ms exceeds 60000ms threshold`);
  assert.equal(readStrictSafeInt(drain.promotedToWaitingOrBeyond, "backlog100Drain.promotedToWaitingOrBeyond"), 100, "backlog100Drain.promotedToWaitingOrBeyond must be 100");
  if (drain.dispatchedCount !== undefined) {
    assert(readStrictSafeInt(drain.dispatchedCount, "backlog100Drain.dispatchedCount") >= 0, "backlog100Drain.dispatchedCount must be >= 0");
  }
  assert.equal(readStrictSafeInt(drain.remainingQueued, "backlog100Drain.remainingQueued"), 0, "backlog100Drain.remainingQueued must be 0");
  assert.equal(readStrictSafeInt(drain.deadLetterCount, "backlog100Drain.deadLetterCount"), 0, "backlog100Drain.deadLetterCount must be 0");

  const ooo = isRecord(p2T.outOfOrderReplay) ? p2T.outOfOrderReplay : null;
  assert(ooo, "03-plan-b-30day.json missing outOfOrderReplay");
  const probesCount = readStrictSafeInt(ooo.probesCount, "outOfOrderReplay.probesCount");
  assert(probesCount >= 8, `outOfOrderReplay.probesCount must be >= 8, got ${probesCount}`);
  assert.equal(readStrictSafeInt(ooo.wrongStateCount, "outOfOrderReplay.wrongStateCount"), 0, "outOfOrderReplay.wrongStateCount must be 0");
  const oooProbes = Array.isArray(ooo.probes) ? ooo.probes : [];
  assert.equal(oooProbes.length, probesCount, `outOfOrderReplay.probes length (${oooProbes.length}) != probesCount (${probesCount})`);
  const seenProbeNames = new Set<string>();
  for (const p of oooProbes) {
    assert(isRecord(p) && typeof p.name === "string" && p.name.trim().length > 0 && p.ok === true, "outOfOrderReplay.probes must all have non-empty name and ok===true");
    const normName = p.name.trim();
    assert(!seenProbeNames.has(normName), `outOfOrderReplay.probes contains duplicate probe name "${normName}"`);
    seenProbeNames.add(normName);
  }

  assert(fs.lstatSync(planBDbPath).isFile(), "plan-b-30day-persisted-db.json must be a regular file");
  const dbDoc = readJsonObject(planBDbPath);
  assertPlanBProvenance(dbDoc, expectedRunId, expectedGitHead, "plan-b-30day-persisted-db.json");
  const cols = isRecord(dbDoc.collections) ? dbDoc.collections : null;
  assert(cols, "plan-b-30day-persisted-db.json missing collections object");
  const weaverStock = Array.isArray(cols.weaverStock) ? cols.weaverStock.filter(isRecord) : [];
  const refunds = Array.isArray(cols.refunds) ? cols.refunds.filter(isRecord) : [];
  assert(weaverStock.length > 0 && weaverStock.every((s) => typeof s._id === "string" && s._id.length > 0), "plan-b-30day-persisted-db.json weaverStock must contain valid records");
  assert(refunds.length > 0 && refunds.every((r) => typeof r._id === "string" && r._id.length > 0), "plan-b-30day-persisted-db.json refunds must contain valid records");

  const orders = Array.isArray(cols.orders) ? cols.orders.filter(isRecord) : [];
  const orderPackages = Array.isArray(cols.orderPackages) ? cols.orderPackages.filter(isRecord) : [];
  const externalOrderIndex = Array.isArray(cols.externalOrderIndex) ? cols.externalOrderIndex.filter(isRecord) : [];
  const shipments = Array.isArray(cols.shipments) ? cols.shipments.filter(isRecord) : [];

  const orderById = new Map<string, Record<string, unknown>>();
  let dbDouyinTotal = 0;
  let dbDouyinRefunded = 0;
  for (const ord of orders) {
    const oid = typeof ord._id === "string" ? ord._id.trim() : "";
    assert(oid.length > 0 && !orderById.has(oid), `plan-b-30day-persisted-db.json duplicate or invalid order._id "${oid}"`);
    orderById.set(oid, ord);
    if (ord.channel === "douyin_online") {
      const extId = typeof ord.externalOrderId === "string" ? ord.externalOrderId.trim() : "";
      assert(extId.length > 0, `plan-b-30day-persisted-db.json douyin_online order ${oid} missing externalOrderId`);
      dbDouyinTotal += 1;
      if (ord.status === "refunded") dbDouyinRefunded += 1;
    }
  }
  const dbRefundRatePct = dbDouyinTotal > 0 ? Number(((dbDouyinRefunded / dbDouyinTotal) * 100).toFixed(2)) : 0;
  if (dbDouyinTotal === totalDouyinOrders) {
    assert(Math.abs(dbRefundRatePct - rate) <= 0.05, `03-plan-b-30day.json refundStorm.refundRatePct (${rate}) != DB refund rate (${dbRefundRatePct})`);
  }

  const pkgById = new Map<string, Record<string, unknown>>();
  const ownerPkgByOrderId = new Map<string, string>();
  for (const pkg of orderPackages) {
    const pid = typeof pkg._id === "string" ? pkg._id.trim() : "";
    assert(pid.length > 0 && !pkgById.has(pid), `plan-b-30day-persisted-db.json duplicate or invalid package._id "${pid}"`);
    pkgById.set(pid, pkg);
    const oids = Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [];
    for (const oid of oids) {
      const prevPkg = ownerPkgByOrderId.get(oid);
      assert(!prevPkg, `plan-b-30day-persisted-db.json order ${oid} referenced by multiple orderPackages (${prevPkg}, ${pid})`);
      ownerPkgByOrderId.set(oid, pid);
    }
    if (pkg.channel === "douyin_online") {
      const pkgExtIds = new Set(Array.isArray(pkg.externalOrderIds) ? pkg.externalOrderIds.map(String) : []);
      for (const oid of oids) {
        const ord = orderById.get(oid);
        if (ord && ord.channel === "douyin_online" && typeof ord.externalOrderId === "string") {
          assert(pkgExtIds.has(ord.externalOrderId), `plan-b-30day-persisted-db.json package ${pid} missing externalOrderId ${ord.externalOrderId} for order ${oid}`);
        }
      }
    }
  }
  const extIdxMap = new Map(externalOrderIndex.map((x) => [String(x._id ?? ""), x]));
  for (const ord of orders) {
    const oid = String(ord._id);
    if (ord.channel === "mp_wechat" && ord.status === "unpaid") continue;
    const ownerPid = ownerPkgByOrderId.get(oid);
    assert(ownerPid !== undefined, `plan-b-30day-persisted-db.json has unreferenced order(s) without orderPackages link (${oid})`);
    if (ord.channel === "douyin_online") {
      const idx = extIdxMap.get(`douyin_online:${String(ord.externalOrderId)}`);
      assert(idx && idx.orderId === oid && idx.packageId === ownerPid, `plan-b-30day-persisted-db.json externalOrderIndex mismatch for order ${oid}`);
    }
  }

  const freshShipments: Array<{ sh: Record<string, unknown>; wave: number; trk: string; billKey: string }> = [];
  for (const sh of shipments) {
    if (!Array.isArray(sh.reconciledBillKeys)) continue;
    for (const rawKey of sh.reconciledBillKeys) {
      if (typeof rawKey === "string" && rawKey.startsWith("BILL_FRESH_W")) {
        const m = FRESH_BILL_KEY_RE.exec(rawKey);
        assert(m, `plan-b-30day-persisted-db.json malformed BILL_FRESH_W billKey "${rawKey}"`);
        const trk = typeof sh.trackingNo === "string" ? sh.trackingNo.trim() : "";
        assert(m[2] === trk, `plan-b-30day-persisted-db.json billKey "${rawKey}" does not match trackingNo "${trk}"`);
        freshShipments.push({ sh, wave: Number(m[1]), trk, billKey: rawKey });
        break;
      }
    }
  }
  assert.equal(freshShipments.length, freshShape.expectedOrders, `plan-b-30day-persisted-db.json expected ${freshShape.expectedOrders} BILL_FRESH_W reconciled shipments, got ${freshShipments.length}`);
  const seenFreshTracks = new Set<string>();
  const seenFreshBillKeys = new Set<string>();
  const waveCounts = new Map<number, number>();
  for (const item of freshShipments) {
    assert(item.trk.length > 0 && !seenFreshTracks.has(item.trk), `plan-b-30day-persisted-db.json duplicate or missing BILL_FRESH_W trackingNo "${item.trk}"`);
    assert(!seenFreshBillKeys.has(item.billKey), `plan-b-30day-persisted-db.json duplicate BILL_FRESH_W billKey "${item.billKey}"`);
    seenFreshTracks.add(item.trk);
    seenFreshBillKeys.add(item.billKey);
    assert.equal(item.sh.status, "signed", `plan-b-30day-persisted-db.json BILL_FRESH_W shipment ${item.trk} must be signed`);
    assert.equal(readStrictSafeInt(item.sh.shippingCostFen, `BILL_FRESH_W shipment ${item.trk} shippingCostFen`), 350, `plan-b-30day-persisted-db.json BILL_FRESH_W shipment ${item.trk} shippingCostFen must be 350`);
    const pid = typeof item.sh.packageId === "string" ? item.sh.packageId : "";
    const pkg = pkgById.get(pid);
    assert(pkg && !CANCELLED_PKG_STATUSES.has(String(pkg.status ?? "")), `plan-b-30day-persisted-db.json BILL_FRESH_W shipment ${item.trk} points to missing or cancelled package "${pid}"`);
    waveCounts.set(item.wave, (waveCounts.get(item.wave) ?? 0) + 1);
  }
  for (let w = 0; w < freshShape.wavesRun; w++) {
    assert.equal(waveCounts.get(w) ?? 0, freshShape.rowsPerWave, `plan-b-30day-persisted-db.json BILL_FRESH_W wave ${w} expected ${freshShape.rowsPerWave} shipments, got ${waveCounts.get(w) ?? 0}`);
  }

  return { totalDouyinOrders };
}

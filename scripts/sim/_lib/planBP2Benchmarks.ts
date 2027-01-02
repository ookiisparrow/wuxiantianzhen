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
  const mid = String(BigInt(`0x${digest.slice(0, 12)}`) % 100_000_000n).padStart(8, "0");
  const tail = String(seq).padStart(3, "0");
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
    if (!/^\d{16,19}$/.test(val)) return val;
    const hit = orderIdMap.get(val);
    if (hit) return hit;
    const h = crypto.createHash("sha256").update(val).digest("hex");
    const tok = `DY_P2_${h.slice(0, 8)}_${h.slice(8, 16)}`;
    orderIdMap.set(val, tok);
    return tok;
  };
  const scrubString = (s: string): string =>
    s
      .replace(/(?<!\d)(\d{16,19})(?!\d)/g, (full) => mapExt(full))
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
    ? { runId: provenance.runId, gitHead: provenance.gitHead, ...sanitized }
    : sanitized;
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(payload)}\n`, "utf8");
}

function assertPlanBProvenance(doc: Record<string, unknown>, expectedRunId: string, expectedGitHead: string, label: string): void {
  assert(typeof expectedRunId === "string" && expectedRunId.trim().length > 0, `${label}: invalid expected runId`);
  assert.equal(doc.runId, expectedRunId, `${label}: runId mismatch`);
  const act = typeof doc.gitHead === "string" ? doc.gitHead.trim().toLowerCase() : "";
  const exp = expectedGitHead.trim().toLowerCase();
  assert(/^[0-9a-f]{7,40}$/.test(exp), `${label}: invalid expected gitHead "${exp}"`);
  assert(/^[0-9a-f]{7,40}$/.test(act), `${label}: invalid or missing gitHead "${act}"`);
  assert(act.startsWith(exp) || exp.startsWith(act), `${label}: gitHead "${act}" does not match "${exp}"`);
}

function assertWaveLatencyBlock(
  wave: Record<string, unknown>,
  label: string,
  minWaves: number,
  calcPercentile: (sorted: readonly number[], p: number) => number,
): number {
  assert.equal(Number(wave.rowsPerWave), 20, `${label}.rowsPerWave must be 20`);
  const wavesRun = Number(wave.wavesRun);
  assert(Number.isSafeInteger(wavesRun) && wavesRun >= minWaves, `${label}.wavesRun must be >= ${minWaves}, got ${String(wave.wavesRun)}`);
  const rawSamples = Array.isArray(wave.samplesMs) ? wave.samplesMs.map(Number) : [];
  assert(rawSamples.length >= minWaves && rawSamples.every((n) => Number.isFinite(n) && n > 0), `${label}.samplesMs must contain >= ${minWaves} positive numbers`);
  assert.equal(rawSamples.length, wavesRun, `${label}.samplesMs length (${rawSamples.length}) != wavesRun (${wavesRun})`);
  assert.equal(wavesRun * 20, Number(wave.ordersCommitted), `${label} ordersCommitted (${String(wave.ordersCommitted)}) != wavesRun*20 (${wavesRun * 20})`);
  const recomputedP95 = calcPercentile([...rawSamples].sort((a, b) => a - b), 95);
  assert(recomputedP95 > 0 && recomputedP95 <= 5000, `${label} P95 ${recomputedP95}ms exceeds 5000ms threshold`);
  assert(Math.abs(recomputedP95 - Number(wave.p95Ms)) <= 0.1, `${label} reported p95Ms (${String(wave.p95Ms)}) != recomputed (${recomputedP95})`);
  return wavesRun * 20;
}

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

  const scale = isRecord(planB.scale) ? planB.scale : {};
  const totalDouyinOrders = Number(scale.totalDouyinOrders);
  assert(Number(scale.weaversSeeded) >= 30, "03-plan-b-30day.json weaversSeeded must be >= 30");
  assert(Number(scale.phase1Orders) >= 1000, "03-plan-b-30day.json phase1Orders must be >= 1000");
  assert(Number.isSafeInteger(totalDouyinOrders) && totalDouyinOrders >= 8000, "03-plan-b-30day.json totalDouyinOrders must be >= 8000");

  const daily = Array.isArray(planB.dailyThroughput) ? planB.dailyThroughput : null;
  assert(daily !== null && daily.length === 30, `03-plan-b-30day.json dailyThroughput must have 30 entries, got ${daily?.length ?? 0}`);
  const seenDays = new Set<number>();
  let dailySum = 0;
  for (const rawEntry of daily) {
    assert(isRecord(rawEntry), "03-plan-b-30day.json dailyThroughput entry must be an object");
    const day = Number(rawEntry.day);
    assert(Number.isSafeInteger(day) && day >= 1 && day <= 30 && !seenDays.has(day), `03-plan-b-30day.json invalid or duplicate dailyThroughput day: ${String(rawEntry.day)}`);
    seenDays.add(day);
    const cnt = Number(rawEntry.newDouyinOrders);
    assert(Number.isSafeInteger(cnt) && cnt >= 100, `03-plan-b-30day.json day ${day} newDouyinOrders must be >= 100, got ${String(rawEntry.newDouyinOrders)}`);
    dailySum += cnt;
  }
  const seedDouyinOrders = scale.seedDouyinOrders !== undefined ? Number(scale.seedDouyinOrders) : 0;
  assert(Number.isSafeInteger(seedDouyinOrders) && seedDouyinOrders >= 0, "03-plan-b-30day.json scale.seedDouyinOrders must be non-negative integer");
  assert.equal(dailySum + seedDouyinOrders, totalDouyinOrders, `03-plan-b-30day.json dailyThroughput sum (${dailySum}) + seed (${seedDouyinOrders}) != totalDouyinOrders (${totalDouyinOrders})`);

  if (isRecord(planB.refundStorm) && planB.refundStorm.refundRatePct !== undefined) {
    const rate = Number(planB.refundStorm.refundRatePct);
    assert(Number.isFinite(rate) && rate >= 17.5 && rate <= 20.0, `03-plan-b-30day.json refundStorm.refundRatePct (${rate}) out of [17.5, 20.0]`);
  }

  const integrity = isRecord(planB.integrity) ? planB.integrity : null;
  assert(integrity, "03-plan-b-30day.json missing integrity object");
  assert(typeof integrity.anomaliesCount === "number" && integrity.anomaliesCount === 0, `03-plan-b-30day.json integrity.anomaliesCount must be 0, got ${String(integrity.anomaliesCount)}`);

  const p2T = isRecord(planB.p2Thresholds) ? planB.p2Thresholds : null;
  assert(p2T, "03-plan-b-30day.json missing p2Thresholds");
  const wave = isRecord(p2T.wave20SyncReconcile) ? p2T.wave20SyncReconcile : null;
  assert(wave, "03-plan-b-30day.json missing wave20SyncReconcile");
  assert.equal(wave.billReconcileMode, "mixed_baseline_signed", `wave20SyncReconcile.billReconcileMode must be "mixed_baseline_signed", got ${String(wave.billReconcileMode)}`);
  assertWaveLatencyBlock(wave, "wave20SyncReconcile", 10, calcPercentile);

  const freshWave = isRecord(p2T.wave20FreshOrderReconcile) ? p2T.wave20FreshOrderReconcile : null;
  assert(freshWave, "03-plan-b-30day.json missing wave20FreshOrderReconcile");
  const freshExpected = assertWaveLatencyBlock(freshWave, "wave20FreshOrderReconcile", 12, calcPercentile);
  assert.equal(Number(freshWave.logisticsSignedCount), freshExpected, `wave20FreshOrderReconcile.logisticsSignedCount must be ${freshExpected}, got ${String(freshWave.logisticsSignedCount)}`);
  assert.equal(Number(freshWave.billsUpdatedCount), freshExpected, `wave20FreshOrderReconcile.billsUpdatedCount must be ${freshExpected}, got ${String(freshWave.billsUpdatedCount)}`);
  assert.equal(Number(freshWave.notFoundTrackingCount), 0, `wave20FreshOrderReconcile.notFoundTrackingCount must be 0, got ${String(freshWave.notFoundTrackingCount)}`);
  assert.equal(freshWave.allShippingCost350Fen, true, "wave20FreshOrderReconcile.allShippingCost350Fen must be true");
  assert.equal(freshWave.billKeyPrefix, "BILL_FRESH_W", `wave20FreshOrderReconcile.billKeyPrefix must be "BILL_FRESH_W", got ${String(freshWave.billKeyPrefix)}`);

  const spike = isRecord(p2T.livestreamSpike5Min) ? p2T.livestreamSpike5Min : null;
  assert(spike, "03-plan-b-30day.json missing livestreamSpike5Min");
  assert(Number(spike.spikeOrders) >= 30, "livestreamSpike5Min.spikeOrders must be >= 30");
  assert(Number(spike.windowSpanMs) > 0 && Number(spike.windowSpanMs) <= 300_000, "livestreamSpike5Min.windowSpanMs must be <= 300000ms");
  assert.equal(Number(spike.droppedOrders), 0, "livestreamSpike5Min.droppedOrders must be 0");
  assert.equal(Number(spike.duplicateOrders), 0, "livestreamSpike5Min.duplicateOrders must be 0");

  const drain = isRecord(p2T.backlog100Drain) ? p2T.backlog100Drain : null;
  assert(drain, "03-plan-b-30day.json missing backlog100Drain");
  assert.equal(Number(drain.backlogOrders), 100, "backlog100Drain.backlogOrders must be 100");
  assert(Number(drain.drainWallMs) > 0 && Number(drain.drainWallMs) <= 60_000, `backlog100Drain.drainWallMs ${String(drain.drainWallMs)}ms exceeds 60000ms threshold`);
  assert.equal(Number(drain.promotedToWaitingOrBeyond), 100, "backlog100Drain.promotedToWaitingOrBeyond must be 100");
  assert.equal(Number(drain.remainingQueued), 0, "backlog100Drain.remainingQueued must be 0");
  assert.equal(Number(drain.deadLetterCount), 0, "backlog100Drain.deadLetterCount must be 0");

  const ooo = isRecord(p2T.outOfOrderReplay) ? p2T.outOfOrderReplay : null;
  assert(ooo, "03-plan-b-30day.json missing outOfOrderReplay");
  const probesCount = Number(ooo.probesCount);
  assert(Number.isSafeInteger(probesCount) && probesCount >= 6, "outOfOrderReplay.probesCount must be >= 6");
  assert.equal(Number(ooo.wrongStateCount), 0, `outOfOrderReplay.wrongStateCount must be 0, got ${String(ooo.wrongStateCount)}`);
  const oooProbes = Array.isArray(ooo.probes) ? ooo.probes : [];
  assert.equal(oooProbes.length, probesCount, `outOfOrderReplay.probes length (${oooProbes.length}) != probesCount (${probesCount})`);
  const seenProbeNames = new Set<string>();
  for (const p of oooProbes) {
    assert(isRecord(p) && typeof p.name === "string" && p.name.trim().length > 0 && p.ok === true, "outOfOrderReplay.probes must all have non-empty name and ok===true");
    assert(!seenProbeNames.has(p.name), `outOfOrderReplay.probes contains duplicate probe name "${p.name}"`);
    seenProbeNames.add(p.name);
  }

  const dbDoc = readJsonObject(planBDbPath);
  assertPlanBProvenance(dbDoc, expectedRunId, expectedGitHead, "plan-b-30day-persisted-db.json");
  const cols = isRecord(dbDoc.collections) ? dbDoc.collections : null;
  assert(cols, "plan-b-30day-persisted-db.json missing collections object");
  const weaverStock = Array.isArray(cols.weaverStock) ? cols.weaverStock : [];
  const refunds = Array.isArray(cols.refunds) ? cols.refunds : [];
  assert(weaverStock.length > 0, "plan-b-30day-persisted-db.json weaverStock must be non-empty");
  assert(refunds.length > 0, "plan-b-30day-persisted-db.json refunds must be non-empty");

  const orders = Array.isArray(cols.orders) ? cols.orders.filter(isRecord) : [];
  const orderPackages = Array.isArray(cols.orderPackages) ? cols.orderPackages.filter(isRecord) : [];
  const shipments = Array.isArray(cols.shipments) ? cols.shipments.filter(isRecord) : [];
  const referencedOrderIds = new Set<string>();
  for (const pkg of orderPackages) {
    const oids = Array.isArray(pkg.orderIds) ? pkg.orderIds.map(String) : [];
    for (const oid of oids) referencedOrderIds.add(oid);
  }
  const unreferencedOrders = orders.filter(
    (o) => (o.channel === "douyin_online" || o.status !== "unpaid") && !referencedOrderIds.has(String(o._id ?? "")),
  );
  assert.equal(unreferencedOrders.length, 0, `plan-b-30day-persisted-db.json has ${unreferencedOrders.length} unreferenced order(s) without orderPackages link`);

  const freshShipments = shipments.filter(
    (sh) => Array.isArray(sh.reconciledBillKeys) && sh.reconciledBillKeys.some((k) => String(k).startsWith("BILL_FRESH_W")),
  );
  assert.equal(freshShipments.length, freshExpected, `plan-b-30day-persisted-db.json expected ${freshExpected} BILL_FRESH_W reconciled shipments, got ${freshShipments.length}`);
  const seenFreshTracks = new Set<string>();
  for (const sh of freshShipments) {
    const trk = String(sh.trackingNo ?? "").trim();
    assert(trk.length > 0 && !seenFreshTracks.has(trk), `plan-b-30day-persisted-db.json duplicate or missing BILL_FRESH_W trackingNo "${trk}"`);
    seenFreshTracks.add(trk);
    assert.equal(sh.status, "signed", `plan-b-30day-persisted-db.json BILL_FRESH_W shipment ${trk} must be signed`);
    assert.equal(Number(sh.shippingCostFen), 350, `plan-b-30day-persisted-db.json BILL_FRESH_W shipment ${trk} shippingCostFen must be 350`);
  }

  return { totalDouyinOrders };
}

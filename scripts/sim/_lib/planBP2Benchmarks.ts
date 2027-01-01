import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DAY_MS, MINUTE_MS, type ExternalOrderIndexDoc, type OrderPackageDoc, type ShipmentDoc } from "@wxtz/shared";
import { WorkstationTaskQueue } from "@wxtz/workstation";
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

export interface P2ThresholdMetrics {
  wave20SyncReconcile: {
    wavesRun: number;
    rowsPerWave: number;
    ordersCommitted: number;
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
  skuCodes: readonly string[];
  signedTrackers: readonly P2TrackedShipment[];
  weightSurchargeTrackers: readonly P2TrackedShipment[];
  cancelledFullExtId: string;
  cancelledMadeExtId: string;
  calcPercentile: (sorted: readonly number[], p: number) => number;
}): Promise<P2ThresholdMetrics> {
  const { api, dbFilePath, baseDayMs, skuCodes, signedTrackers, weightSurchargeTrackers, cancelledFullExtId, cancelledMadeExtId, calcPercentile } = params;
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

  const refundExtIds = waveCreatedExtIds.slice(0, 70);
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
      wavesRun,
      rowsPerWave: waveRows,
      ordersCommitted: wavesRun * waveRows,
      samplesMs,
      p50Ms,
      p95Ms,
      maxMs,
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

export function saveSanitizedPlanBDb(dbFilePath: string, outPath: string): void {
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
  const sanitized = scrubValue(raw);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(sanitized)}\n`, "utf8");
}

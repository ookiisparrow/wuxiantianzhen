import {
  evaluateFourDispatchGates,
  validateDoubleSnapshotEqual,
  type DoudianDispatchGroupItem,
} from "@wxtz/shared";
import type { DispatchPageSnapshot } from "./egoDriver.ts";
import { chunkArray } from "./fsUtils.ts";

const URGENT_TAG_RE = /催发货|明日达|优先发货|超时未发货/;

export function parseGroupOrderIds(group: DoudianDispatchGroupItem, stripChildSuffix = false): string[] {
  return String(group.unscheduledCommaOrderIds ?? group.commaOrderIds ?? "")
    .split(",")
    .map((s) => (stripChildSuffix ? s.trim().replace(/_\d+$/, "") : s.trim()))
    .filter(Boolean);
}

export function isUrgentDispatchGroup(group: DoudianDispatchGroupItem, nowMs: number = Date.now()): boolean {
  const rawRisk = String(group.riskLevel ?? "");
  if (rawRisk === "urgent" || rawRisk === "deadline_urgent" || group.preferJdUrgentRelay) return true;
  if (typeof group.earliestDeadlineAt === "number" && group.earliestDeadlineAt <= nowMs + 12 * 3600_000) return true;
  return (group.packages ?? []).some(
    (p) =>
      Boolean(p.preferJdUrgentRelay) ||
      (typeof p.promisedShipDeadlineAt === "number" && p.promisedShipDeadlineAt <= nowMs + 12 * 3600_000) ||
      (p.doudianRiskTags ?? []).some((t) => URGENT_TAG_RE.test(t)),
  );
}

export function filterDispatchGroups(
  groups: readonly DoudianDispatchGroupItem[],
  opts: { singleWeaverId?: string; weaverIds?: readonly string[]; urgentOnly?: boolean },
  nowMs: number = Date.now(),
): DoudianDispatchGroupItem[] {
  let out = opts.singleWeaverId ? groups.filter((g) => g.weaverId === opts.singleWeaverId) : [...groups];
  if (Array.isArray(opts.weaverIds) && opts.weaverIds.length > 0) {
    const idSet = new Set(opts.weaverIds.map((s) => s.trim()).filter(Boolean));
    out = out.filter((g) => idSet.has(g.weaverId));
  }
  if (opts.urgentOnly) out = out.filter((g) => isUrgentDispatchGroup(g, nowMs));
  return out;
}

export function evaluateDispatchSnapshots(params: {
  targetOrderIds: readonly string[]; group: DoudianDispatchGroupItem;
  primaryCarrier: string; fallbackCarrier: string; maxFreightFen: number;
  liveRefundedOrderIds: readonly string[]; excludedCarriers?: readonly string[];
  firstSnapshot: DispatchPageSnapshot; secondSnapshot?: DispatchPageSnapshot;
  checkSecondEvenIfFirstFailed?: boolean;
}): { gate1: ReturnType<typeof evaluateFourDispatchGates>; doubleSnapshotFailReason?: string } {
  const evalOne = (snap: DispatchPageSnapshot) =>
    evaluateFourDispatchGates({
      targetOrderIds: params.targetOrderIds, selectedOrderIds: snap.selectedOrderIds,
      weaverNo: params.group.weaverNo, matchedAddressOptions: snap.matchedAddressOptions,
      duplicateAddressDetected: snap.duplicateAddressDetected, verifiedUniqueCount: snap.verifiedUniqueAddressCount,
      selectedAddressText: snap.selectedAddressText, selectedCarrierText: snap.selectedCarrierText,
      primaryCarrier: params.primaryCarrier, fallbackCarrier: params.fallbackCarrier,
      blockedCarriers: params.group.blockedCarriers,
      ...(params.excludedCarriers?.length ? { excludedCarriers: params.excludedCarriers } : {}),
      preferJdUrgentRelay: params.group.preferJdUrgentRelay,
      estimatedFreightFen: snap.estimatedFreightFen, perPackageFreightFen: snap.perPackageFreightFen,
      maxFreightFen: params.maxFreightFen, blockingAlerts: snap.blockingAlerts,
      knownRefundedOrderIds: params.liveRefundedOrderIds, rowRefundedOrderIds: snap.rowRefundedOrderIds,
    });
  const gate1 = evalOne(params.firstSnapshot);
  const dbl = params.secondSnapshot && (gate1.allGreen || params.checkSecondEvenIfFirstFailed)
    ? validateDoubleSnapshotEqual(gate1, evalOne(params.secondSnapshot)) : null;
  return { gate1, ...(dbl && !dbl.valid ? { doubleSnapshotFailReason: dbl.reason } : {}) };
}

export function evaluateStockSyncNeed(
  currentStock: number, targetStock: number, allowAutoIncrease: boolean, minInc = 3,
): { shouldUpdate: boolean; skipMessage?: string } {
  if (currentStock > targetStock || (allowAutoIncrease && currentStock < targetStock && (currentStock === 0 || targetStock - currentStock >= minInc))) {
    return { shouldUpdate: true };
  }
  return {
    shouldUpdate: false,
    skipMessage: !allowAutoIncrease && currentStock < targetStock
      ? `非自动补库白名单款式，保持当前在架 ${currentStock}（安全水位 ${targetStock}，仅允许超卖应急下调）`
      : `当前在架 ${currentStock} 与安全水位 ${targetStock} 已对齐，免改`,
  };
}

export interface CommitDouyinBatchSummary {
  createdPackages: number; mergedOrders: number; cancelledPreMake: number;
  autoDispatchedCount?: number; cancelPickupPendingPackageIds?: string[];
}

export async function commitDouyinBatchToCloud<
  TOrder extends { externalOrderId: string; parentExternalOrderId?: string },
  TRefund extends { externalOrderId: string; parentExternalOrderId?: string },
>(params: {
  cloud: { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> };
  orderRows: readonly TOrder[]; refundRows: readonly TRefund[]; closedRefundExternalIds?: readonly string[];
  doudianShopId?: string; chunkSize?: number; closedChunkSize?: number;
  autoDispatchNow?: boolean; skipWhenAllEmpty?: boolean; shouldAbort?: () => boolean;
}): Promise<CommitDouyinBatchSummary> {
  const chunkSize = Math.max(1, params.chunkSize ?? 250);
  const orderChunks = chunkArray(params.orderRows, chunkSize);
  const refundChunks = chunkArray(params.refundRows, chunkSize);

  const activeRefundIdSet = new Set<string>();
  const refundsByKey = new Map<string, TRefund[]>();
  const addRefundKey = (key: string | undefined, row: TRefund) => {
    const clean = key?.trim();
    if (!clean) return;
    activeRefundIdSet.add(clean);
    const list = refundsByKey.get(clean);
    if (list) list.push(row); else refundsByKey.set(clean, [row]);
  };
  for (const r of params.refundRows) {
    addRefundKey(r.externalOrderId, r);
    addRefundKey(r.parentExternalOrderId, r);
  }
  for (const o of params.orderRows) {
    const oid = o.externalOrderId.trim();
    const opid = o.parentExternalOrderId?.trim();
    if (oid && opid && (activeRefundIdSet.has(oid) || activeRefundIdSet.has(opid))) {
      activeRefundIdSet.add(oid);
      activeRefundIdSet.add(opid);
    }
  }
  const cleanClosedIds = [...new Set(
    (params.closedRefundExternalIds ?? [])
      .map((s) => String(s ?? "").trim())
      .filter((id) => Boolean(id) && !activeRefundIdSet.has(id)),
  )];
  const closedChunks = chunkArray(cleanClosedIds, Math.max(1, params.closedChunkSize ?? chunkSize));
  if (params.skipWhenAllEmpty && !orderChunks.length && !refundChunks.length && !closedChunks.length) {
    return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
  }

  let createdPackages = 0, mergedOrders = 0, cancelledPreMake = 0, autoDispatchedCount = 0;
  let sawAutoDispatched = false, sawCancelPickupIds = false;
  const cancelPickupSet = new Set<string>();
  const autoOpt = (v: boolean) => (params.autoDispatchNow !== undefined ? { autoDispatchNow: v } : {});
  const confirmZeroRefundsToday = params.refundRows.length === 0;

  const send = async (payload: Record<string, unknown>) => {
    if (params.shouldAbort?.()) throw new Error("ABORTED: 紧急急停已触发，同步已中止");
    const res = await params.cloud.invoke<{
      createdPackages?: number; mergedOrders?: number; cancelledPreMake?: number;
      autoDispatchedCount?: number; cancelPickupPendingPackageIds?: unknown;
    }>("admin.commitDouyinCsv", { ...payload, ...(params.doudianShopId ? { doudianShopId: params.doudianShopId } : {}) });
    if (!res || typeof res !== "object") return;
    createdPackages += Number(res.createdPackages ?? 0);
    mergedOrders += Number(res.mergedOrders ?? 0);
    cancelledPreMake += Number(res.cancelledPreMake ?? 0);
    if (typeof res.autoDispatchedCount === "number") { sawAutoDispatched = true; autoDispatchedCount += res.autoDispatchedCount; }
    if (Array.isArray(res.cancelPickupPendingPackageIds)) {
      sawCancelPickupIds = true;
      for (const id of res.cancelPickupPendingPackageIds) if (typeof id === "string" && id.trim()) cancelPickupSet.add(id.trim());
    }
  };

  if (!orderChunks.length && !refundChunks.length && !closedChunks.length) {
    await send({ orderRows: [], refundRows: [], confirmZeroRefundsToday: true, ...autoOpt(Boolean(params.autoDispatchNow)) });
  } else {
    for (const rc of refundChunks) {
      await send({ orderRows: [], refundRows: rc, confirmZeroRefundsToday: false, ...autoOpt(false) });
    }
    for (const cc of closedChunks) {
      await send({ orderRows: [], refundRows: [], closedRefundExternalIds: cc, confirmZeroRefundsToday, ...autoOpt(false) });
    }
    for (let i = 0; i < orderChunks.length; i++) {
      const chunk = orderChunks[i]!;
      const isLastOrderChunk = i === orderChunks.length - 1;
      const chunkRefundSet = new Set<TRefund>();
      for (const o of chunk) {
        const oid = o.externalOrderId.trim();
        const opid = o.parentExternalOrderId?.trim();
        if (oid) for (const r of refundsByKey.get(oid) ?? []) chunkRefundSet.add(r);
        if (opid) for (const r of refundsByKey.get(opid) ?? []) chunkRefundSet.add(r);
      }
      const chunkRefunds = [...chunkRefundSet];
      await send({
        orderRows: chunk,
        refundRows: chunkRefunds,
        confirmZeroRefundsToday: chunkRefunds.length === 0 && confirmZeroRefundsToday,
        ...autoOpt(Boolean(params.autoDispatchNow) && isLastOrderChunk),
      });
    }
  }

  return {
    createdPackages, mergedOrders, cancelledPreMake,
    ...(sawAutoDispatched ? { autoDispatchedCount } : {}),
    ...(sawCancelPickupIds ? { cancelPickupPendingPackageIds: [...cancelPickupSet] } : {}),
  };
}

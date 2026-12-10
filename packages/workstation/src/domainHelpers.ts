import {
  evaluateFourDispatchGates,
  validateDoubleSnapshotEqual,
  type DoudianDispatchGroupItem,
} from "@wxtz/shared";
import type { DispatchPageSnapshot } from "./egoDriver.ts";
import { chunkArray } from "./fsUtils.ts";

const URGENT_TAG_RE = /催发货|明日达|优先发货|超时未发货/;

export function parseGroupOrderIds(group: DoudianDispatchGroupItem, stripChildSuffix = false): string[] {
  return String(group.unscheduledCommaOrderIds || group.commaOrderIds || "")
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
  TRefund extends { externalOrderId: string },
>(params: {
  cloud: { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> };
  orderRows: readonly TOrder[]; refundRows: readonly TRefund[]; closedRefundExternalIds?: readonly string[];
  doudianShopId?: string; chunkSize?: number; closedChunkSize?: number;
  autoDispatchNow?: boolean; skipWhenAllEmpty?: boolean; shouldAbort?: () => boolean;
}): Promise<CommitDouyinBatchSummary> {
  const chunkSize = Math.max(1, params.chunkSize ?? 250);
  const orderChunks = chunkArray(params.orderRows, chunkSize);
  const firstOrderIds = new Set(
    (orderChunks[0] ?? []).flatMap((r) => [r.externalOrderId.trim(), r.parentExternalOrderId?.trim() ?? ""]).filter(Boolean),
  );
  const orderedRefunds = firstOrderIds.size > 0 && params.refundRows.length > 1
    ? [...params.refundRows.filter((rr) => firstOrderIds.has(rr.externalOrderId.trim())), ...params.refundRows.filter((rr) => !firstOrderIds.has(rr.externalOrderId.trim()))]
    : [...params.refundRows];
  const refundChunks = chunkArray(orderedRefunds, chunkSize);
  const closedChunks = chunkArray(params.closedRefundExternalIds ?? [], Math.max(1, params.closedChunkSize ?? chunkSize));
  if (params.skipWhenAllEmpty && !orderChunks.length && !refundChunks.length && !closedChunks.length) {
    return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
  }

  const refundsByExtId = new Map<string, TRefund[]>();
  for (const rr of orderedRefunds) {
    const k = rr.externalOrderId.trim();
    if (!k) continue;
    const list = refundsByExtId.get(k);
    if (list) list.push(rr);
    else refundsByExtId.set(k, [rr]);
  }

  let createdPackages = 0, mergedOrders = 0, cancelledPreMake = 0, autoDispatchedCount = 0;
  let sawAutoDispatched = false, sawCancelPickupIds = false;
  const cancelPickupSet = new Set<string>();
  const autoOpt = (v: boolean) => (params.autoDispatchNow !== undefined ? { autoDispatchNow: v } : {});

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

  await send({
    orderRows: orderChunks[0] ?? [], refundRows: refundChunks[0] ?? [],
    ...(closedChunks[0]?.length ? { closedRefundExternalIds: closedChunks[0] } : {}),
    confirmZeroRefundsToday: orderedRefunds.length === 0, ...autoOpt(Boolean(params.autoDispatchNow)),
  });
  for (let i = 1; i < orderChunks.length; i++) {
    const seen = new Set<string>(), matchedRefunds: TRefund[] = [];
    for (const row of orderChunks[i]!) {
      for (const id of [row.externalOrderId.trim(), row.parentExternalOrderId?.trim()]) {
        if (!id || seen.has(id)) continue;
        seen.add(id);
        for (const rr of refundsByExtId.get(id) ?? []) if (matchedRefunds.length < chunkSize) matchedRefunds.push(rr);
      }
    }
    await send({ orderRows: orderChunks[i]!, refundRows: matchedRefunds, confirmZeroRefundsToday: true, ...autoOpt(Boolean(params.autoDispatchNow)) });
  }
  for (let j = 1; j < refundChunks.length; j++) await send({ orderRows: [], refundRows: refundChunks[j]!, confirmZeroRefundsToday: true, ...autoOpt(false) });
  for (let k = 1; k < closedChunks.length; k++) await send({ orderRows: [], refundRows: [], closedRefundExternalIds: closedChunks[k]!, confirmZeroRefundsToday: true, ...autoOpt(false) });

  return {
    createdPackages, mergedOrders, cancelledPreMake,
    ...(sawAutoDispatched ? { autoDispatchedCount } : {}),
    ...(sawCancelPickupIds ? { cancelPickupPendingPackageIds: [...cancelPickupSet] } : {}),
  };
}

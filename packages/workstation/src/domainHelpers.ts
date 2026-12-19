import {
  evaluateFourDispatchGates,
  hasUrgentDoudianRiskTag,
  stripSyntheticChildSuffix,
  validateDoubleSnapshotEqual,
  type CloudActionInput,
  type DoudianDispatchGroupItem,
  type DouyinOrderCsvRow,
  type DouyinRefundCsvRow,
  type ParsedClosedRefundEntry,
} from "@wxtz/shared";
import type { DispatchPageSnapshot } from "./egoDriver.ts";
import { chunkArray, isRecord } from "./fsUtils.ts";

export function parseGroupOrderIds(group: DoudianDispatchGroupItem, stripChildSuffix = false): string[] {
  return String(group.unscheduledCommaOrderIds ?? group.commaOrderIds ?? "")
    .split(",")
    .map((s) => (stripChildSuffix ? stripSyntheticChildSuffix(s) : s.trim()))
    .filter(Boolean);
}

export function isUrgentDispatchGroup(group: DoudianDispatchGroupItem, nowMs: number = Date.now()): boolean {
  const unscheduledIds = new Set(parseGroupOrderIds(group));
  const pkgs = group.packages ?? [];
  const relevantPkgs = unscheduledIds.size > 0
    ? pkgs.filter((p) => (p.externalOrderIds ?? []).some((id) => unscheduledIds.has(String(id).trim())))
    : pkgs;
  if (relevantPkgs.length > 0) {
    const pkgUrgent = relevantPkgs.some(
      (p) =>
        Boolean(p.preferJdUrgentRelay) ||
        (typeof p.promisedShipDeadlineAt === "number" && p.promisedShipDeadlineAt <= nowMs + 12 * 3600_000) ||
        hasUrgentDoudianRiskTag(p.doudianRiskTags),
    );
    if (pkgUrgent) return true;
    if (relevantPkgs.length < pkgs.length) return false;
  }
  const rawRisk = String(group.riskLevel ?? "");
  if (rawRisk === "urgent" || rawRisk === "deadline_urgent" || group.preferJdUrgentRelay) return true;
  if (typeof group.earliestDeadlineAt === "number" && group.earliestDeadlineAt <= nowMs + 12 * 3600_000) return true;
  return false;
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

export function buildParentOrderIdByTarget(group: Pick<DoudianDispatchGroupItem, "packages">): Record<string, string> {
  const parentOrderIdByTarget: Record<string, string> = {};
  for (const pkg of group.packages ?? []) {
    const exts = pkg.externalOrderIds ?? [];
    const parents = pkg.parentExternalOrderIds ?? [];
    for (let i = 0; i < exts.length; i++) {
      const child = String(exts[i] ?? "").trim();
      const parent = String(parents[i] ?? "").trim();
      if (child && parent && parent !== child) parentOrderIdByTarget[child] = parent;
    }
  }
  return parentOrderIdByTarget;
}

export function evaluateDispatchSnapshots(params: {
  targetOrderIds: readonly string[]; group: DoudianDispatchGroupItem;
  primaryCarrier: string; fallbackCarrier: string; maxFreightFen: number;
  liveRefundedOrderIds: readonly string[]; excludedCarriers?: readonly string[];
  parentOrderIdByTarget?: Record<string, string>;
  firstSnapshot: DispatchPageSnapshot; secondSnapshot?: DispatchPageSnapshot;
  checkSecondEvenIfFirstFailed?: boolean;
}): { gate1: ReturnType<typeof evaluateFourDispatchGates>; doubleSnapshotFailReason?: string } {
  const parentMap = params.parentOrderIdByTarget ?? buildParentOrderIdByTarget(params.group);
  const hasParentMap = Object.keys(parentMap).length > 0;
  const evalOne = (snap: DispatchPageSnapshot) =>
    evaluateFourDispatchGates({
      targetOrderIds: params.targetOrderIds, selectedOrderIds: snap.selectedOrderIds,
      weaverNo: params.group.weaverNo, matchedAddressOptions: snap.matchedAddressOptions,
      duplicateAddressDetected: snap.duplicateAddressDetected, verifiedUniqueCount: snap.verifiedUniqueAddressCount,
      selectedAddressText: snap.selectedAddressText,
      ...(params.group.expectedSenderAddress ? { expectedSenderAddress: params.group.expectedSenderAddress } : {}),
      selectedCarrierText: snap.selectedCarrierText,
      ...(snap.unavailableCarriers?.length ? { unavailableCarriers: snap.unavailableCarriers } : {}),
      primaryCarrier: params.primaryCarrier, fallbackCarrier: params.fallbackCarrier,
      blockedCarriers: params.group.blockedCarriers,
      ...(params.excludedCarriers?.length ? { excludedCarriers: params.excludedCarriers } : {}),
      ...(hasParentMap ? { parentOrderIdByTarget: parentMap } : {}),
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
  skippedOrderErrors?: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }>;
}

export function chunkOrdersByParent<TOrder extends { externalOrderId: string; parentExternalOrderId?: string }>(
  orderRows: readonly TOrder[],
  maxChunkSize: number,
): TOrder[][] {
  if (orderRows.length === 0) return [];
  const limit = Math.max(1, Math.floor(maxChunkSize));
  const groups: TOrder[][] = [];
  const groupIdxByParent = new Map<string, number>();
  for (const row of orderRows) {
    const key = row.parentExternalOrderId?.trim() || row.externalOrderId.trim();
    if (!key) {
      groups.push([row]);
      continue;
    }
    const idx = groupIdxByParent.get(key);
    if (idx !== undefined) groups[idx]!.push(row);
    else {
      groupIdxByParent.set(key, groups.length);
      groups.push([row]);
    }
  }
  const chunks: TOrder[][] = [];
  let current: TOrder[] = [];
  for (const group of groups) {
    if (current.length > 0 && current.length + group.length > limit) {
      chunks.push(current);
      current = [];
    }
    current.push(...group);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export async function commitDouyinBatchToCloud<
  TOrder extends DouyinOrderCsvRow = DouyinOrderCsvRow,
  TRefund extends DouyinRefundCsvRow = DouyinRefundCsvRow,
>(params: {
  cloud: {
    invoke(
      action: "admin.commitDouyinCsv",
      payload: CloudActionInput<"admin.commitDouyinCsv">,
    ): Promise<unknown>;
  };
  orderRows: readonly TOrder[]; refundRows: readonly TRefund[];
  closedRefundExternalIds?: readonly string[];
  closedRefundEntries?: readonly ParsedClosedRefundEntry[];
  doudianShopId?: string; chunkSize?: number; closedChunkSize?: number;
  autoDispatchNow?: boolean; skipCoolingOff?: boolean; skipWhenAllEmpty?: boolean; shouldAbort?: () => boolean;
  onRefundPhaseCommitted?: () => void;
}): Promise<CommitDouyinBatchSummary> {
  const chunkSize = Math.max(1, params.chunkSize ?? 250);
  const orderChunks = chunkOrdersByParent(params.orderRows, chunkSize);
  const refundChunks = chunkArray(params.refundRows, chunkSize);

  const activeRefundIdSet = new Set<string>();
  const parentLevelRefundIdSet = new Set<string>();
  const refundsByKey = new Map<string, TRefund[]>();
  const indexRefundKey = (key: string | undefined, row: TRefund) => {
    const clean = key?.trim();
    if (!clean) return;
    const list = refundsByKey.get(clean);
    if (list) list.push(row); else refundsByKey.set(clean, [row]);
  };
  for (const r of params.refundRows) {
    const extId = r.externalOrderId.trim();
    const parentId = r.parentExternalOrderId?.trim();
    const isParentLevel = !parentId || extId === parentId;
    if (extId) {
      activeRefundIdSet.add(extId);
      indexRefundKey(extId, r);
    }
    if (parentId) {
      activeRefundIdSet.add(parentId);
      indexRefundKey(parentId, r);
    }
    if (isParentLevel) {
      if (extId) parentLevelRefundIdSet.add(extId);
      if (parentId) parentLevelRefundIdSet.add(parentId);
    }
  }
  for (const o of params.orderRows) {
    const oid = o.externalOrderId.trim();
    const opid = o.parentExternalOrderId?.trim();
    if (oid && opid && parentLevelRefundIdSet.has(opid)) {
      activeRefundIdSet.add(oid);
    }
  }
  const cleanClosedEntryMap = new Map<string, ParsedClosedRefundEntry>();
  for (const ce of params.closedRefundEntries ?? []) {
    const extId = String(ce?.externalOrderId ?? "").trim();
    const parentId = String(ce?.parentExternalOrderId ?? "").trim() || undefined;
    if (!extId || activeRefundIdSet.has(extId) || (parentId && parentLevelRefundIdSet.has(parentId))) continue;
    const key = `${extId}::${parentId ?? ""}`;
    if (!cleanClosedEntryMap.has(key)) cleanClosedEntryMap.set(key, { externalOrderId: extId, ...(parentId ? { parentExternalOrderId: parentId } : {}) });
  }
  for (const rawId of params.closedRefundExternalIds ?? []) {
    const extId = String(rawId ?? "").trim();
    if (!extId || activeRefundIdSet.has(extId)) continue;
    if ([...cleanClosedEntryMap.values()].some((e) => e.externalOrderId === extId)) continue;
    cleanClosedEntryMap.set(`${extId}::`, { externalOrderId: extId });
  }
  const cleanClosedEntries = [...cleanClosedEntryMap.values()];
  const closedEntryChunks = chunkArray(cleanClosedEntries, Math.max(1, params.closedChunkSize ?? chunkSize));
  if (params.skipWhenAllEmpty && !orderChunks.length && !refundChunks.length && !closedEntryChunks.length) {
    return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
  }

  let createdPackages = 0, mergedOrders = 0, cancelledPreMake = 0, autoDispatchedCount = 0;
  let sawAutoDispatched = false, sawCancelPickupIds = false;
  const cancelPickupSet = new Set<string>();
  const skippedOrderErrors: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }> = [];
  const autoOpt = (v: boolean) => (params.autoDispatchNow !== undefined ? { autoDispatchNow: v } : {});
  const coolOpt = params.skipCoolingOff !== undefined ? { skipCoolingOff: params.skipCoolingOff } : {};
  const confirmZeroRefundsToday = params.refundRows.length === 0;

  const send = async (payload: Omit<CloudActionInput<"admin.commitDouyinCsv">, "doudianShopId">) => {
    if (params.shouldAbort?.()) throw new Error("ABORTED: 紧急急停已触发，同步已中止");
    const res: unknown = await params.cloud.invoke("admin.commitDouyinCsv", {
      ...payload,
      ...(params.doudianShopId ? { doudianShopId: params.doudianShopId } : {}),
    });
    if (!isRecord(res)) return;
    createdPackages += Number(res.createdPackages ?? 0);
    mergedOrders += Number(res.mergedOrders ?? 0);
    cancelledPreMake += Number(res.cancelledPreMake ?? 0);
    if (typeof res.autoDispatchedCount === "number") { sawAutoDispatched = true; autoDispatchedCount += res.autoDispatchedCount; }
    if (Array.isArray(res.cancelPickupPendingPackageIds)) {
      sawCancelPickupIds = true;
      for (const id of res.cancelPickupPendingPackageIds) if (typeof id === "string" && id.trim()) cancelPickupSet.add(id.trim());
    }
    if (Array.isArray(res.skippedOrderErrors)) {
      for (const e of res.skippedOrderErrors) {
        if (isRecord(e) && typeof e.externalOrderId === "string" && typeof e.reason === "string") {
          skippedOrderErrors.push({
            externalOrderId: e.externalOrderId,
            ...(typeof e.parentExternalOrderId === "string" ? { parentExternalOrderId: e.parentExternalOrderId } : {}),
            reason: e.reason,
          });
        }
      }
    }
  };

  if (!orderChunks.length && !refundChunks.length && !closedEntryChunks.length) {
    await send({ orderRows: [], refundRows: [], confirmZeroRefundsToday: true, ...autoOpt(Boolean(params.autoDispatchNow)), ...coolOpt });
  } else {
    for (const rc of refundChunks) {
      await send({ orderRows: [], refundRows: rc, confirmZeroRefundsToday: false, ...autoOpt(false) });
    }
    if (refundChunks.length > 0) params.onRefundPhaseCommitted?.();
    for (const cc of closedEntryChunks) {
      const hasStructuredParent = cc.some((e) => Boolean(e.parentExternalOrderId));
      const matchedRefundSet = new Set<TRefund>();
      for (const ce of cc) {
        for (const r of refundsByKey.get(ce.externalOrderId) ?? []) matchedRefundSet.add(r);
        if (ce.parentExternalOrderId) {
          for (const r of refundsByKey.get(ce.parentExternalOrderId) ?? []) matchedRefundSet.add(r);
        }
      }
      const matchedRefunds = [...matchedRefundSet];
      await send({
        orderRows: [],
        refundRows: matchedRefunds,
        closedRefundExternalIds: [...new Set(cc.map((e) => e.externalOrderId))],
        ...(hasStructuredParent ? { closedRefundEntries: cc } : {}),
        confirmZeroRefundsToday: matchedRefunds.length === 0 && confirmZeroRefundsToday,
        ...autoOpt(false),
      });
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
        ...coolOpt,
      });
    }
  }

  return {
    createdPackages, mergedOrders, cancelledPreMake,
    ...(sawAutoDispatched ? { autoDispatchedCount } : {}),
    ...(sawCancelPickupIds ? { cancelPickupPendingPackageIds: [...cancelPickupSet] } : {}),
    ...(skippedOrderErrors.length > 0 ? { skippedOrderErrors } : {}),
  };
}

import crypto from "node:crypto";
import {
  COLLECTIONS, DAY_MS, EARLY_MAKE_REFUND_WINDOW_MS, HOUR_MS, NEAR_DUE_WATCHED, ORDER_PACKAGE_STATUS_SPEC,
  REGION_PROTECT_WINDOW_MS, AppError, ERROR_CODES, ZERO_FEN, asNonNegativeFen,
  buildNormalizedPackageAftersalePatch, canTransition, classifyDoudianPreDispatchAction,
  isCorruptedExcelOrderId, isSyntheticChildOfParent, isUrgentBreakRegionProtect,
  normalizeDoudianShopId, normalizeProvinceBase, resolveDoudianRefundTargets,
  type DouyinOrderCsvRow, type DouyinRefundCsvRow, type ExternalOrderIndexDoc, type Fen,
  type OrderDoc, type OrderPackageDoc, type PackageItemSnapshot, type ParsedClosedRefundEntry,
  type PhotoReviewDoc, type ShipmentDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert } from "../kit/alerts.ts";
import { runBounded } from "../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { externalOrderIndexId, newOrderId, newPackageId, shipmentId, weaverStockId } from "../kit/ids.ts";
import {
  CLEAR_AFTERSALE_PATCH, addToMapSet, buildPackageItemSnapshot, cancelPackageShipmentAndStickerTx,
  cancelPendingDispatchOfferTx, casPatchDoc, closeOpenQcReviewsTx, detachOrderFromItems,
  hasActiveAftersaleFreeze, insertSplitCancelledPackageTx, markPackageOrdersRefundedTx,
  mustCasPatchDoc, pushToMapList,
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { applyShippedWeaverStatsBatch } from "../kit/speed.ts";
import { isRestockablePackageItem, releaseReservationsByDocIdsTx, restockFilteredItemsTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import {
  MAX_CSV_BATCH_ROWS, ensureCriticalAlertTicket, extractDouyinExtIdFromIndex, isPlainRowObject,
  isValidEpochMs, resolveDouyinExternalOrderIndices, safeTrimStr, validateLogisticsTimestamps,
  type DouyinImportPreview, type LogisticsUpdateCounts,
} from "./douyinCsv/shared.ts";
import { syncDouyinPackageLogistics } from "./douyinCsv/logisticsSync.ts";
import { resolvePoolMergeMin } from "./douyinCsv/mergeBudget.ts";

export type {
  AutoReshipTaskItem, DoudianDispatchGroup, DouyinImportPreview, DouyinLogisticsCsvRow,
  DouyinOrderCsvRow, DouyinRefundCsvRow, DouyinShippingBillInputRow, FlagSyncTaskItem,
  MultiPackageRiskLevel, UrgentCancelShipmentTaskItem,
} from "./douyinCsv/shared.ts";
export { deduplicateDouyinLogisticsRows, importDouyinLogisticsCsv } from "./douyinCsv/logisticsSync.ts";
export { reconcileDouyinShippingBills } from "./douyinCsv/shippingBills.ts";
export {
  batchLookupDoudianOrderFulfillmentCards, buildDoudianDispatchQueue, getDoudianCopilotStateSnapshot,
  lookupDoudianOrderFulfillmentCard, recordSyncedDoudianFlags,
} from "./douyinCsv/dispatchQueue.ts";
export {
  recordAutoReshipCancelOnly, recordAutoReshipOutcome, resetCancelledDouyinPickup,
} from "./douyinCsv/reshipAndReset.ts";

const CLOSED_AFTERSALE_UNFREEZE_STATES: ReadonlySet<string> = new Set(["pending_review", "cancel_pickup_pending", "in_transit_intercept", "signed_return_pending"]);
const REFUND_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["cancelled_full", "cancelled_made", "returned", "quality_refunded"]);
const DEFAULT_MAX_SINGLE_CUSTOMER_MIN = 840;
const isAddressPlaceholder = (v: string): boolean => !v || v === "待核对" || v === "-" || v === "未知";
// D2/M4-04: unify preview and commit to same-parent-order merge only so Douyin online-post never splits one package into two live waybills.
const allowDouyinRowMerge = (hasParent: boolean): boolean => hasParent;
const canMergeIntoConfirming = (
  p: OrderPackageDoc, now: number, itemMin: number, maxMin: number, shopId: string, entityId?: string, sameParent = false,
): boolean => {
  const statusOk = p.status === "confirming" || (sameParent && p.status === "manual_hold" && !p.assignedWeaverId);
  const timeOk = sameParent ? true : (now < p.dispatchableAt || p.updatedAt === now);
  const minOk = sameParent ? true : p.totalMin + itemMin <= maxMin;
  const freezeOk = !hasActiveAftersaleFreeze(p) || (sameParent && p.aftersaleState === "pending_review" && !p.earlyRefundPendingAt);
  return statusOk && freezeOk && timeOk && minOk &&
    normalizeDoudianShopId(p.doudianShopId) === shopId && (p.legalEntityId ?? undefined) === entityId;
};
const hasValidUnmaskedPhoneSuffix = (maskedPhone: string): boolean => {
  const phone = safeTrimStr(maskedPhone);
  return Boolean(phone) && !(/\*$/.test(phone) || /^1\*{6,10}$/.test(phone) || /^000\*{4}/.test(phone)) && /\d{4}$/.test(phone);
};
export function buildCustomerMergeKey(
  row: Pick<DouyinOrderCsvRow, "province" | "city" | "maskedName" | "maskedPhone"> & { externalOrderId?: string; parentExternalOrderId?: string },
): string {
  const parentId = safeTrimStr(row.parentExternalOrderId);
  if (parentId) return crypto.createHash("sha256").update(`parent|${parentId}`).digest("hex");
  const phone = safeTrimStr(row.maskedPhone);
  const raw = !hasValidUnmaskedPhoneSuffix(phone)
    ? `nomerge|${safeTrimStr(row.externalOrderId) || crypto.randomUUID()}`
    : `${safeTrimStr(row.province)}|${safeTrimStr(row.city)}|${safeTrimStr(row.maskedName)}|${phone}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}
async function validateAndPreloadDouyinImport(
  db: DbAdapter, params: { orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean },
) {
  const blockingErrors: string[] = [];
  if (!Array.isArray(params.orderRows)) blockingErrors.push("订单表 orderRows 必须为数组");
  else if (params.orderRows.length > MAX_CSV_BATCH_ROWS) blockingErrors.push(`单次导入订单行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
  if (params.refundRows !== undefined && !Array.isArray(params.refundRows)) blockingErrors.push("售后退单表 refundRows 必须为数组");
  else if (Array.isArray(params.refundRows) && params.refundRows.length > MAX_CSV_BATCH_ROWS) blockingErrors.push(`单次导入退单行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
  const orderRows = Array.isArray(params.orderRows) ? params.orderRows : [];
  const refundRows = Array.isArray(params.refundRows) ? params.refundRows : undefined;
  if (refundRows === undefined && !params.confirmZeroRefundsToday) {
    blockingErrors.push("尚未上传今日售后退款表（若今日确实 0 退款，请勾选“确认今日 0 退款”后再导入）");
  }
  const allIdxKeys: string[] = [];
  for (let i = 0; i < (refundRows ?? []).length; i++) {
    const rr = refundRows![i];
    if (!isPlainRowObject(rr)) { blockingErrors.push(`售后退单表第 ${i + 1} 行格式非法`); continue; }
    const rid = safeTrimStr(rr.externalOrderId), rParentId = safeTrimStr(rr.parentExternalOrderId);
    if (isCorruptedExcelOrderId(rid)) { blockingErrors.push(`售后退单表第 ${i + 1} 行订单号疑似被 Excel 转为科学计数法或为空：${String(rr.externalOrderId ?? "")}`); continue; }
    if (rParentId && isCorruptedExcelOrderId(rParentId)) { blockingErrors.push(`售后退单表第 ${i + 1} 行主订单号疑似被 Excel 转为科学计数法或截断：${String(rr.parentExternalOrderId ?? "")}`); continue; }
    allIdxKeys.push(externalOrderIndexId("douyin_online", rid));
    if (rParentId) allIdxKeys.push(externalOrderIndexId("douyin_online", rParentId));
  }
  const uniqueSkus: string[] = [], seenBatchExtIds = new Map<string, number>();
  const directBadRows = new Map<object, { extId: string; parentId?: string; reason: string }>();
  const poisonParentIds = new Set<string>();
  const parsedRows: Array<{ idx: number; row: DouyinOrderCsvRow; extId: string; parentId?: string; idxKey: string; skuCode: string }> = [];
  for (let i = 0; i < orderRows.length; i++) {
    const r = orderRows[i], rowLabel = `第 ${i + 1} 行`;
    if (!isPlainRowObject(r)) { blockingErrors.push(`${rowLabel}订单格式非法`); continue; }
    const id = safeTrimStr(r.externalOrderId), parentId = safeTrimStr(r.parentExternalOrderId), skuCode = safeTrimStr(r.skuCode);
    const firstBatchIdx = seenBatchExtIds.get(id);
    const idErr = isCorruptedExcelOrderId(id) ? `${rowLabel}订单号疑似被 Excel 转为科学计数法或为空：${String(r.externalOrderId ?? "")}`
      : parentId && isCorruptedExcelOrderId(parentId) ? `${rowLabel}主订单号疑似被 Excel 转为科学计数法或截断：${String(r.parentExternalOrderId ?? "")}`
      : firstBatchIdx !== undefined ? `${rowLabel}订单号与第 ${firstBatchIdx + 1} 行重复：${id}` : undefined;
    if (idErr) { blockingErrors.push(idErr); continue; }
    seenBatchExtIds.set(id, i);
    if (!skuCode) {
      directBadRows.set(r as object, { extId: id || `row_${i + 1}`, ...(parentId ? { parentId } : {}), reason: `${rowLabel}缺少商家编码(款号)` });
      if (parentId) poisonParentIds.add(parentId);
      continue;
    }
    const fieldErr = typeof r.qty !== "number" || !Number.isInteger(r.qty) || r.qty <= 0 ? `${rowLabel}数量非法：${String(r.qty)}`
      : typeof r.paidFen !== "number" || !Number.isSafeInteger(r.paidFen) || r.paidFen < 0 ? `${rowLabel}实付金额(分)须为非负整数：${String(r.paidFen)}` : undefined;
    if (fieldErr) { blockingErrors.push(fieldErr); continue; }
    if (!validateLogisticsTimestamps(r, rowLabel, blockingErrors, true)) continue;
    const idxKey = externalOrderIndexId("douyin_online", id);
    uniqueSkus.push(skuCode); allIdxKeys.push(idxKey);
    parsedRows.push({ idx: i, row: r as unknown as DouyinOrderCsvRow, extId: id, ...(parentId ? { parentId } : {}), idxKey, skuCode });
  }
  const [styleMap, existingIdxMap] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus),
    getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allIdxKeys),
  ]);
  for (const item of parsedRows) {
    if (existingIdxMap.has(item.idxKey)) continue;
    const style = styleMap.get(item.skuCode);
    if (!style || style.status !== "active") {
      directBadRows.set(item.row as object, {
        extId: item.extId,
        ...(item.parentId ? { parentId: item.parentId } : {}),
        reason: `第 ${item.idx + 1} 行未知或未上架的商家编码(款号)：${item.row.skuCode}`,
      });
      if (item.parentId) poisonParentIds.add(item.parentId);
    }
  }
  const skippedOrderRowSet = new Set<object>(directBadRows.keys());
  const skippedOrderErrors: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }> = [];
  for (const entry of directBadRows.values()) {
    skippedOrderErrors.push({
      externalOrderId: entry.extId,
      ...(entry.parentId ? { parentExternalOrderId: entry.parentId } : {}),
      reason: entry.reason,
    });
  }
  let newOrderCount = 0, mergedIntoExistingPkgCount = 0, logisticsUpdatesCount = 0;
  const newRowMergeEntries: Array<{ mergeKey: string; hasParent: boolean }> = [], seenExtIds = new Set<string>();
  for (const item of parsedRows) {
    if (skippedOrderRowSet.has(item.row as object)) continue;
    const exists = existingIdxMap.has(item.idxKey) || seenExtIds.has(item.extId);
    seenExtIds.add(item.extId);
    if (exists) {
      if (safeTrimStr(item.row.trackingNo) || item.row.pickedUpAtMs || item.row.signedAtMs) logisticsUpdatesCount++;
      continue;
    }
    if (item.parentId && poisonParentIds.has(item.parentId)) {
      skippedOrderRowSet.add(item.row as object);
      skippedOrderErrors.push({
        externalOrderId: item.extId,
        parentExternalOrderId: item.parentId,
        reason: `同父单 ${item.parentId} 含缺码或未上架款号，整父单隔离防拆包`,
      });
      continue;
    }
    newOrderCount++;
    newRowMergeEntries.push({ mergeKey: buildCustomerMergeKey(item.row), hasParent: Boolean(item.parentId) });
  }
  const confirmingByMergeKey = new Map<string, OrderPackageDoc[]>();
  if (newRowMergeEntries.length > 0) {
    const newRowMergeKeys = newRowMergeEntries.map((e) => e.mergeKey);
    for (const pkg of await findWhereChunked<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, "mergeKey", newRowMergeKeys, { channel: "douyin_online", status: { $in: ["confirming", "manual_hold"] } })) {
      if (pkg.mergeKey && (pkg.status === "confirming" || !pkg.assignedWeaverId)) pushToMapList(confirmingByMergeKey, pkg.mergeKey, pkg);
    }
    for (const { mergeKey, hasParent } of newRowMergeEntries) {
      if (allowDouyinRowMerge(hasParent) && confirmingByMergeKey.get(mergeKey)?.some((p) => p.status === "confirming" || !p.assignedWeaverId)) {
        mergedIntoExistingPkgCount++;
      }
    }
  }
  return {
    preview: {
      valid: blockingErrors.length === 0, blockingErrors, newOrderCount, mergedIntoExistingPkgCount, refundSignalsCount: refundRows?.length ?? 0, logisticsUpdatesCount,
      ...(skippedOrderErrors.length > 0 ? { skippedOrderErrors } : {}),
    },
    styleMap, existingIdxMap, confirmingByMergeKey, skippedOrderRowSet,
  };
}
export async function previewDouyinImport(
  db: DbAdapter, params: { orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean },
): Promise<DouyinImportPreview> { return (await validateAndPreloadDouyinImport(db, params)).preview; }
const mustTransitionOrPatchAftersaleTx = (
  tx: DbAdapter, pkg: OrderPackageDoc, patch: Partial<Omit<OrderPackageDoc, "_id" | "version" | "updatedAt">>, now: number,
): Promise<OrderPackageDoc> =>
  mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, patch, now, `包裹售后状态并发冲突 (${pkg._id})`);

const patchPkgAftersaleTx = (
  tx: DbAdapter, pkg: OrderPackageDoc, state: NonNullable<OrderPackageDoc["aftersaleState"]>, mergedOrderIds: string[],
  now: number, extra?: {
    note?: string; retTrack?: string; guard?: (cur: OrderPackageDoc) => boolean;
    confirmedRefundOrderIds?: string[]; pendingAftersaleOrderIds?: string[];
    orderAftersaleMap?: Record<string, "pending_review" | "confirmed">;
  },
): Promise<boolean> =>
  casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, {
    aftersaleState: state, aftersaleOrderIds: mergedOrderIds, aftersaleRequestedAt: pkg.aftersaleRequestedAt ?? now,
    ...(extra?.orderAftersaleMap !== undefined ? { orderAftersaleMap: extra.orderAftersaleMap } : {}),
    ...(extra?.confirmedRefundOrderIds !== undefined ? { confirmedRefundOrderIds: extra.confirmedRefundOrderIds } : {}),
    ...(extra?.pendingAftersaleOrderIds !== undefined ? { pendingAftersaleOrderIds: extra.pendingAftersaleOrderIds } : {}),
    ...(extra?.retTrack ? { aftersaleReturnTrackingNo: extra.retTrack } : {}), ...(extra?.note ? { aftersaleNote: extra.note } : {}),
  }, now, extra?.guard).then((r) => r.updated);
export async function commitDouyinImport(
  db: DbAdapter,
  params: {
    orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[];
    closedRefundExternalIds?: readonly string[]; closedRefundEntries?: readonly ParsedClosedRefundEntry[];
    confirmZeroRefundsToday?: boolean; legalEntityId?: string; doudianShopId?: string; dispatchableAtMs: number;
    spotDispatchableAtMs?: number;
    maxSingleCustomerMin?: number; enableEarlyMakeRefundChoice?: boolean; nowUtcMs?: number;
  },
): Promise<{
  createdPackages: number; mergedOrders: number; cancelledPreMake: number; cancelledInMake: number;
  earlyRefundChoiceQueued: number; heldForRiskReview: number; pendingReviewHeld: number; autoUnfrozenCount: number;
  cancelPickupPendingPackageIds: string[]; inTransitInterceptPackageIds: string[]; signedReturnPendingPackageIds: string[];
  pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; needsAdminRefundExternalIds: string[];
  skippedOrderErrors?: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }>;
}> {
  const { preview, styleMap, existingIdxMap, confirmingByMergeKey, skippedOrderRowSet } = await validateAndPreloadDouyinImport(db, params);
  if (!preview.valid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, preview.blockingErrors.join("；"), { errors: preview.blockingErrors });
  const now = params.nowUtcMs ?? Date.now();
  const maxMin = params.maxSingleCustomerMin ?? await resolvePoolMergeMin(db, now, DEFAULT_MAX_SINGLE_CUSTOMER_MIN, params.doudianShopId);
  let createdPackages = 0, mergedOrders = 0, cancelledPreMake = 0, cancelledInMake = 0;
  let earlyRefundChoiceQueued = 0, heldForRiskReview = 0, pendingReviewHeld = 0, autoUnfrozenCount = 0;
  const logCounts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 };
  const needsAdminRefundExternalIds: string[] = [], cancelPickupPendingPackageIds: string[] = [], inTransitInterceptPackageIds: string[] = [], signedReturnPendingPackageIds: string[] = [];
  const refundRows = params.refundRows ?? [];
  const refundLookupIds = refundRows.flatMap((r) => {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    return rpid ? [rid, rpid] : [rid];
  });
  const refundResolvedMap = await resolveDouyinExternalOrderIndices(db, refundLookupIds, existingIdxMap);
  const resolveRefundResolution = (r: DouyinRefundCsvRow) =>
    resolveDoudianRefundTargets({
      refundExternalOrderId: safeTrimStr(r.externalOrderId),
      refundParentOrderId: safeTrimStr(r.parentExternalOrderId) || undefined,
      lookupById: (id) => refundResolvedMap.get(id) ?? [],
      extractExtId: extractDouyinExtIdFromIndex,
    });
  const unmatchedConfirmedSynthByParent = new Map<string, Set<string>>();
  for (const r of refundRows) {
    if (r.stage === "pending_review") continue;
    const res = resolveRefundResolution(r);
    if (res.kind === "ambiguous_synthetic_partial") {
      addToMapSet(unmatchedConfirmedSynthByParent, res.parentId, safeTrimStr(r.externalOrderId));
    }
  }
  const activeRefundChildIds = new Set<string>(), activeRefundParentIds = new Set<string>(), anyActiveRefundParentIds = new Set<string>(), activeRefundPkgIds = new Set<string>();
  for (const r of refundRows) {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    if (!rid) continue;
    activeRefundChildIds.add(rid);
    if (rpid) {
      anyActiveRefundParentIds.add(rpid);
      if (rid === rpid) activeRefundParentIds.add(rpid);
    }
    for (const matched of resolveRefundResolution(r).docs) {
      activeRefundChildIds.add(extractDouyinExtIdFromIndex(matched));
      const matchedParent = safeTrimStr(matched.parentExternalOrderId);
      if (matchedParent) anyActiveRefundParentIds.add(matchedParent);
      if (matched.packageId) activeRefundPkgIds.add(matched.packageId);
    }
  }
  const isProtectedActiveRefundId = (id: string): boolean => activeRefundChildIds.has(id) || activeRefundParentIds.has(id);
  const closedEntriesInput: ParsedClosedRefundEntry[] = [];
  const seenClosedEntryKey = new Set<string>();
  for (const entry of params.closedRefundEntries ?? []) {
    const extId = safeTrimStr(entry?.externalOrderId);
    const parentId = safeTrimStr(entry?.parentExternalOrderId) || undefined;
    if (!extId || isProtectedActiveRefundId(extId)) continue;
    const dedupeKey = `${extId}::${parentId ?? ""}`;
    if (seenClosedEntryKey.has(dedupeKey)) continue;
    seenClosedEntryKey.add(dedupeKey);
    closedEntriesInput.push({ externalOrderId: extId, ...(parentId ? { parentExternalOrderId: parentId } : {}) });
  }
  for (const rawId of params.closedRefundExternalIds ?? []) {
    const extId = safeTrimStr(rawId);
    if (!extId || isProtectedActiveRefundId(extId)) continue;
    if (closedEntriesInput.some((e) => e.externalOrderId === extId)) continue;
    closedEntriesInput.push({ externalOrderId: extId });
  }
  if (closedEntriesInput.length > 0) {
    const closedLookupIds = closedEntriesInput.flatMap((e) => (e.parentExternalOrderId ? [e.externalOrderId, e.parentExternalOrderId] : [e.externalOrderId]));
    const closedResolvedMap = await resolveDouyinExternalOrderIndices(db, closedLookupIds), closedByPkg = new Map<string, Set<string>>();
    for (const entry of closedEntriesInput) {
      const resolved = resolveDoudianRefundTargets({
        refundExternalOrderId: entry.externalOrderId,
        refundParentOrderId: entry.parentExternalOrderId,
        lookupById: (id) => closedResolvedMap.get(id) ?? [],
        extractExtId: extractDouyinExtIdFromIndex,
      });
      if (resolved.kind === "ambiguous_synthetic_partial") {
        if (!activeRefundParentIds.has(resolved.parentId) && !anyActiveRefundParentIds.has(resolved.parentId)) {
          for (const idx of resolved.docs) {
            const childExtId = extractDouyinExtIdFromIndex(idx);
            if (!idx.packageId || isProtectedActiveRefundId(childExtId)) continue;
            addToMapSet(closedByPkg, idx.packageId, childExtId);
          }
        }
        continue;
      }
      for (const idx of resolved.docs) {
        const childExtId = extractDouyinExtIdFromIndex(idx);
        const idxParentId = safeTrimStr(idx.parentExternalOrderId);
        if (entry.parentExternalOrderId && entry.externalOrderId !== entry.parentExternalOrderId && childExtId !== entry.externalOrderId) continue;
        if (!idx.packageId || isProtectedActiveRefundId(childExtId) || (idxParentId && (activeRefundParentIds.has(idxParentId) || anyActiveRefundParentIds.has(idxParentId)))) continue;
        addToMapSet(closedByPkg, idx.packageId, entry.externalOrderId);
        addToMapSet(closedByPkg, idx.packageId, childExtId);
      }
    }
    const closedShipMap = closedByPkg.size > 0
      ? await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, [...closedByPkg.keys()].map((pid) => shipmentId(pid)))
      : new Map<string, ShipmentDoc>();
    for (const [pkgId, closedSet] of closedByPkg.entries()) {
      const pkgHasOtherActiveRefund = activeRefundPkgIds.has(pkgId);
      const shipStatus = closedShipMap.get(shipmentId(pkgId))?.status;
      const upd = await db.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES, pkgId,
        (cur) => {
          if (!cur.aftersaleState || !CLOSED_AFTERSALE_UNFREEZE_STATES.has(cur.aftersaleState) || REFUND_TERMINAL_STATUSES.has(cur.status)) return false;
          const allowConfirmedReturnUnfreeze = cur.status === "signed" && cur.aftersaleState === "signed_return_pending";
          const canCloseEntry = (id: string, st: string): boolean =>
            closedSet.has(id) && !isProtectedActiveRefundId(id) && (st === "pending_review" || (allowConfirmedReturnUnfreeze && st === "confirmed"));
          const mapEntries = cur.orderAftersaleMap ? Object.entries(cur.orderAftersaleMap) : [];
          const hasMatchingPending = mapEntries.length > 0
            ? mapEntries.some(([id, st]) => canCloseEntry(id, st))
            : (cur.aftersaleOrderIds ?? []).some((id) => closedSet.has(id) && !isProtectedActiveRefundId(id) && (allowConfirmedReturnUnfreeze || !(cur.confirmedRefundOrderIds ?? []).includes(id)));
          if (!hasMatchingPending) return false;
          if (pkgHasOtherActiveRefund) {
            const probe = buildNormalizedPackageAftersalePatch({
              pkg: cur,
              mutateMap: (m) => {
                for (const id of Object.keys(m)) {
                  if (canCloseEntry(id, m[id]!)) delete m[id];
                }
              },
              shipStatus,
              now,
            });
            if (!probe.aftersaleState) return false;
          }
          return true;
        },
        (cur) => {
          const allowConfirmedReturnUnfreeze = cur.status === "signed" && cur.aftersaleState === "signed_return_pending";
          const normalized = buildNormalizedPackageAftersalePatch({
            pkg: cur,
            mutateMap: (m) => {
              for (const id of Object.keys(m)) {
                if (closedSet.has(id) && !isProtectedActiveRefundId(id) && (m[id] === "pending_review" || (allowConfirmedReturnUnfreeze && m[id] === "confirmed"))) {
                  delete m[id];
                }
              }
            },
            shipStatus,
            now,
            note: allowConfirmedReturnUnfreeze ? "抖店退货/仲裁已关闭，已自动解冻恢复 D+7 结算" : "买家已撤销抖店退款申请，已自动解冻恢复履约",
          });
          const shouldAutoRestoreAwaitingSeal =
            cur.status === "manual_hold" &&
            !normalized.aftersaleState &&
            cur.preHoldStatus === "awaiting_seal" &&
            !cur.pendingRiskHoldReason &&
            Boolean(cur.assignedWeaverId) &&
            (!shipStatus || shipStatus === "cancelled" || shipStatus === "awaiting_seal" || shipStatus === "ready_to_ship") &&
            canTransition(ORDER_PACKAGE_STATUS_SPEC, cur.status, "awaiting_seal");
          const resetStallOnMakingUnfreeze = cur.status === "making" && !normalized.aftersaleState;
          return {
            ...cur,
            ...normalized,
            ...(resetStallOnMakingUnfreeze ? { lastProgressAt: now, stallPromptedAt: undefined } : {}),
            ...(shouldAutoRestoreAwaitingSeal ? { status: "awaiting_seal" as const, preHoldStatus: undefined } : {}),
            version: cur.version + 1,
            updatedAt: now,
          };
        },
      );
      if (upd.updated && !upd.doc?.aftersaleState) autoUnfrozenCount++;
    }
  }
  const refundTargetEntries: Array<{ ref: DouyinRefundCsvRow; requestedExtId: string; preIdx: ExternalOrderIndexDoc; childExtId: string }> = [];
  const ambiguousSynthRefundByPkg = new Map<string, { ref: DouyinRefundCsvRow; requestedExtId: string; parentId: string; synthExtIds: Set<string> }>();
  for (const ref of refundRows) {
    const requestedExtId = ref.externalOrderId.trim();
    const res = resolveRefundResolution(ref);
    if (res.kind === "ambiguous_synthetic_partial" && ref.stage !== "pending_review") {
      const confirmedCountForParent = unmatchedConfirmedSynthByParent.get(res.parentId)?.size ?? 0;
      if (confirmedCountForParent < res.docs.length) {
        for (const doc of res.docs) {
          if (!doc.packageId) continue;
          const entry = ambiguousSynthRefundByPkg.get(doc.packageId) ?? {
            ref, requestedExtId, parentId: res.parentId, synthExtIds: new Set<string>(),
          };
          entry.synthExtIds.add(extractDouyinExtIdFromIndex(doc));
          ambiguousSynthRefundByPkg.set(doc.packageId, entry);
        }
        continue;
      }
    }
    for (const preIdx of res.docs) {
      refundTargetEntries.push({ ref, requestedExtId, preIdx, childExtId: extractDouyinExtIdFromIndex(preIdx) });
    }
  }
  for (const [pkgId, ambig] of ambiguousSynthRefundByPkg.entries()) {
    const synthIds = [...ambig.synthExtIds];
    const cleanReason = safeTrimStr(ambig.ref.reason) || undefined;
    const ambigOutcome = await db.transaction(async (tx): Promise<{ held: boolean; pkgStatus?: OrderPackageDoc["status"]; weaverId?: string; cancelPickup?: boolean; needsAdmin?: boolean }> => {
      const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
      if (!pkg || REFUND_TERMINAL_STATUSES.has(pkg.status)) return { held: false };
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
      const note = `多SKU合成子单局部退单待核对（真实退单 ${ambig.requestedExtId}，父单 ${ambig.parentId}）${cleanReason ? `：${cleanReason}` : ""}，已冻结防错发与防误杀`;
      if (pkg.status === "shipped" || pkg.status === "signed") {
        const afterPatch = buildNormalizedPackageAftersalePatch({
          pkg, mutateMap: (m) => { for (const id of synthIds) m[id] = "confirmed"; }, shipStatus: sh?.status, now, note,
        });
        await mustTransitionOrPatchAftersaleTx(tx, pkg, afterPatch, now);
        return { held: true, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId, needsAdmin: true };
      }
      if ((pkg.status === "ready_to_ship" || pkg.status === "manual_hold") && sh?.status === "pickup_scheduled") {
        const afterPatch = buildNormalizedPackageAftersalePatch({
          pkg, mutateMap: (m) => { for (const id of synthIds) m[id] = "pending_review"; }, forcedState: "cancel_pickup_pending", shipStatus: sh.status, now, note,
        });
        await mustTransitionOrPatchAftersaleTx(tx, pkg, afterPatch, now);
        return { held: true, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId, cancelPickup: true };
      }
      const afterPatch = buildNormalizedPackageAftersalePatch({
        pkg, mutateMap: (m) => { for (const id of synthIds) m[id] = "pending_review"; }, forcedState: "pending_review", shipStatus: sh?.status, now, note,
      });
      if ((pkg.status === "confirming" || pkg.status === "waiting_dispatch" || pkg.status === "offered") && canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")) {
        const holdPatch = pkg.status === "offered"
          ? { ...afterPatch, assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined }
          : afterPatch;
        const moved = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", holdPatch, now);
        if (!moved.moved) return { held: false };
        if (pkg.status === "offered") {
          if (pkg.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, pkg._id, now, pkg.attemptCount);
          if (pkg.reservedStockDocId || pkg.isReadyStockReuse) {
            const stockDocIds = new Set<string>();
            if (pkg.reservedStockDocId) stockDocIds.add(pkg.reservedStockDocId);
            if (pkg.isReadyStockReuse && pkg.assignedWeaverId) for (const item of pkg.itemsSnapshot) stockDocIds.add(weaverStockId(pkg.assignedWeaverId, item.skuCode));
            if (stockDocIds.size > 0) {
              const orderSet = new Set(pkg.orderIds);
              await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (rv) => orderSet.has(rv.orderId) || rv.packageId === pkg._id || rv.orderId === pkg._id, now);
            }
          }
        }
        return { held: true, pkgStatus: "manual_hold", weaverId: pkg.assignedWeaverId };
      }
      await mustTransitionOrPatchAftersaleTx(tx, pkg, afterPatch, now);
      return { held: true, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
    });
    if (ambigOutcome.held) {
      pendingReviewHeld++;
      if (ambigOutcome.pkgStatus === "manual_hold") heldForRiskReview++;
      if (ambigOutcome.pkgStatus === "making" && ambigOutcome.weaverId) await compactWeaverQueue(db, ambigOutcome.weaverId, now);
      if (ambigOutcome.cancelPickup) cancelPickupPendingPackageIds.push(pkgId);
      if (ambigOutcome.needsAdmin) {
        needsAdminRefundExternalIds.push(ambig.requestedExtId);
        if (ambigOutcome.pkgStatus === "shipped") inTransitInterceptPackageIds.push(pkgId);
        else if (ambigOutcome.pkgStatus === "signed") signedReturnPendingPackageIds.push(pkgId);
      }
      await ensureCriticalAlertTicket(db, {
        _id: `tkt_dy_ambig_synth_ref_${pkgId}`,
        userId: ambigOutcome.weaverId ?? "admin",
        role: "weaver",
        type: "after_sale",
        relatedId: pkgId,
        nowUtcMs: now,
        content: `多SKU合成子单局部退单歧义冻结（包裹 ${pkgId}，父单 ${ambig.parentId}，真实退单号 ${ambig.requestedExtId}，涉及合成槽位 ${synthIds.join("/")}）：已暂停自动派单/发件且保留未退商品，请运营核对后拆单或收口`,
      });
    }
  }
  const refundTargetPkgIds = [...new Set(refundTargetEntries.map((e) => e.preIdx.packageId).filter(Boolean))];
  const openReviewsByPkg = new Map<string, string[]>(), approvedQcPkgIds = new Set<string>(), refundStyleMap = new Map<string, StyleDoc>(styleMap);
  if (refundTargetPkgIds.length > 0) {
    const [targetReviews, targetPkgs] = await Promise.all([
      findWhereChunked<PhotoReviewDoc>(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", refundTargetPkgIds, { scene: "shipment_qc", status: { $in: ["pending", "needs_admin", "approved", "archived_skip"] } }),
      getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, refundTargetPkgIds),
    ]);
    for (const rev of targetReviews) {
      if (rev.status === "pending" || rev.status === "needs_admin") pushToMapList(openReviewsByPkg, rev.targetId, rev._id);
      else if (rev.status === "approved" || rev.status === "archived_skip") approvedQcPkgIds.add(rev.targetId);
    }
    const missingSkus = [...new Set([...targetPkgs.values()].flatMap((p) => p.itemsSnapshot.map((it) => it.skuCode)).filter((sku) => !refundStyleMap.has(sku)))];
    if (missingSkus.length > 0) for (const [k, v] of (await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, missingSkus)).entries()) refundStyleMap.set(k, v);
  }
  const isRestockableItem = (it: PackageItemSnapshot) => isRestockablePackageItem(it, refundStyleMap.get(it.skuCode));
  for (const { ref, requestedExtId, preIdx, childExtId } of refundTargetEntries) {
    const preOpenRevIds = openReviewsByPkg.get(preIdx.packageId) ?? [];
    const cleanRetTrack = safeTrimStr(ref.returnTrackingNo) || undefined, cleanReason = safeTrimStr(ref.reason) || undefined;
    const refundOutcome = await db.transaction(async (tx): Promise<{
      kind: "none" | "pre" | "post" | "early_choice" | "pending_hold" | "cancel_pickup" | "needs_admin";
      compactWeaverId?: string; pkgId?: string; pkgStatus?: OrderPackageDoc["status"]; weaverId?: string; splitSealedHoldPkgId?: string;
    }> => {
      const idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, preIdx._id);
      const ord = idx ? await tx.get<OrderDoc>(COLLECTIONS.ORDERS, idx.orderId) : null;
      if (!idx || ord?.status === "refunded") return { kind: "none" };
      const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
      if (!pkg || REFUND_TERMINAL_STATUSES.has(pkg.status)) return { kind: "none" };
      const mergedAftersaleOrders = [...new Set([...(pkg.aftersaleOrderIds ?? []), childExtId])];
      if (pkg.status === "shipped" || pkg.status === "signed" || pkg.status === "settled_ready" || pkg.status === "settled") {
        const nextState = pkg.status === "shipped" ? "in_transit_intercept" : pkg.status === "signed" ? "signed_return_pending" : pkg.aftersaleState;
        if (nextState) {
          const targetStage: "pending_review" | "confirmed" = ref.stage === "pending_review" ? "pending_review" : "confirmed";
          const curStage = pkg.orderAftersaleMap?.[childExtId];
          if (pkg.aftersaleState !== nextState || curStage !== targetStage || (cleanRetTrack && pkg.aftersaleReturnTrackingNo !== cleanRetTrack) || mergedAftersaleOrders.length !== (pkg.aftersaleOrderIds?.length ?? 0)) {
            const afterPatch = buildNormalizedPackageAftersalePatch({
              pkg,
              mutateMap: (m) => { m[childExtId] = targetStage; },
              forcedState: nextState,
              now,
              note: cleanReason,
            });
            await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, {
              ...afterPatch,
              ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}),
            }, now, "包裹售后状态并发冲突");
          }
        }
        return { kind: "needs_admin", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
      }
      if (ref.stage === "pending_review") {
        const alreadyPending = Boolean(pkg.orderAftersaleMap ? pkg.orderAftersaleMap[childExtId] === "pending_review" : (pkg.pendingAftersaleOrderIds ?? []).includes(childExtId));
        if (pkg.aftersaleState === "cancel_pickup_pending") {
          if (alreadyPending) return { kind: "none" };
          const afterPatch = buildNormalizedPackageAftersalePatch({
            pkg,
            mutateMap: (m) => { if (m[childExtId] !== "confirmed") m[childExtId] = "pending_review"; },
            forcedState: "cancel_pickup_pending",
            now,
            note: pkg.aftersaleNote || cleanReason || "同包其他子单存在待审核退款",
          });
          const ok = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, afterPatch, now).then((r) => r.updated);
          return ok ? { kind: "pending_hold", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId } : { kind: "none" };
        }
        if (pkg.aftersaleState === "pending_review" && alreadyPending && (pkg.aftersaleOrderIds ?? []).includes(childExtId)) return { kind: "none" };
        const afterPatch = buildNormalizedPackageAftersalePatch({
          pkg,
          mutateMap: (m) => { m[childExtId] = "pending_review"; },
          forcedState: "pending_review",
          now,
          note: cleanReason || "抖店买家申请退款（待商家审核，已冻结发件/派单）",
        });
        const ok = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, afterPatch, now, (cur) => cur.aftersaleState !== "cancel_pickup_pending").then((r) => r.updated);
        return ok ? { kind: "pending_hold", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId } : { kind: "none" };
      }
      if (pkg.status === "ready_to_ship" || pkg.status === "manual_hold") {
        const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
        if (sh?.status === "pickup_scheduled") {
          const alreadyConfirmed = Boolean(pkg.orderAftersaleMap ? pkg.orderAftersaleMap[childExtId] === "confirmed" : (pkg.confirmedRefundOrderIds ?? []).includes(childExtId));
          if (pkg.aftersaleState === "cancel_pickup_pending" && alreadyConfirmed) return { kind: "none" };
          const afterPatch = buildNormalizedPackageAftersalePatch({
            pkg,
            mutateMap: (m) => { m[childExtId] = "confirmed"; },
            forcedState: "cancel_pickup_pending",
            shipStatus: sh.status,
            now,
            note: cleanReason || "买家已确认退单，待工作站自动去抖店取消预约快递单",
          });
          const ok = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, afterPatch, now).then((r) => r.updated);
          return ok ? { kind: "cancel_pickup", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId } : { kind: "none" };
        }
      }
      if (params.enableEarlyMakeRefundChoice && pkg.status === "making" && pkg.orderIds.length === 1 && typeof pkg.acceptedAt === "number" && now - pkg.acceptedAt <= EARLY_MAKE_REFUND_WINDOW_MS && !pkg.earlyRefundPendingAt) {
        if (!(await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { earlyRefundPendingAt: now }, now, (cur) => cur.status === "making" && !cur.earlyRefundPendingAt)).updated) return { kind: "none" };
        if (ord) await markPackageOrdersRefundedTx(tx, [ord._id], now);
        return { kind: "early_choice", pkgId: pkg._id, weaverId: pkg.assignedWeaverId };
      }
      const isManualHoldPostMake = pkg.status === "manual_hold" && Boolean(pkg.assignedWeaverId && pkg.acceptedAt);
      const isPreMake = pkg.status === "confirming" || pkg.status === "waiting_dispatch" || pkg.status === "offered" || (pkg.status === "manual_hold" && !isManualHoldPostMake);
      const isUnshippedPostMake = pkg.status === "making" || pkg.status === "photo_review" || pkg.status === "awaiting_seal" || pkg.status === "ready_to_ship" || isManualHoldPostMake;
      if (!isPreMake && !isUnshippedPostMake) return { kind: "none" };
      const passedQc = pkg.status === "awaiting_seal" || pkg.status === "ready_to_ship" || pkg.isReadyStockReuse || Boolean(pkg.bagQrCode) || approvedQcPkgIds.has(pkg._id);
      if (pkg.orderIds.length > 1 && ord) {
        if (!pkg.orderIds.includes(ord._id)) return { kind: "none" };
        const { nextItems, detachedItems, nextMin, detachedMin } = detachOrderFromItems(pkg.itemsSnapshot, ord.skuCode, ord.qty);
        const breaksSealedBag = pkg.status === "ready_to_ship" || Boolean(pkg.bagQrCode);
        const nextOrderIds = pkg.orderIds.filter((id) => id !== ord._id);
        const nextExtIds = pkg.externalOrderIds.filter((id) => id !== childExtId);
        const survivingKeys = new Set([...nextOrderIds, ...nextExtIds]);
        const normalizedAftersale = buildNormalizedPackageAftersalePatch({
          pkg,
          mutateMap: (m) => {
            delete m[childExtId];
            delete m[requestedExtId];
            delete m[ord._id];
          },
          survivingKeys,
          now,
        });
        const splitBasePatch = {
          ...(breaksSealedBag ? { bagQrCode: undefined, ...(pkg.assignedWeaverId ? { preHoldStatus: "awaiting_seal" as const } : {}) } : {}),
          orderIds: nextOrderIds,
          externalOrderIds: nextExtIds,
          itemsSnapshot: nextItems,
          totalMin: nextMin,
          ...normalizedAftersale,
        };
        const updatedSurviving = breaksSealedBag && canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")
          ? (await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", splitBasePatch, now)).moved
          : (await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, splitBasePatch, now, (cur) => cur.status === pkg.status && cur.orderIds.includes(ord._id))).updated;
        if (!updatedSurviving) return { kind: "none" };
        if (breaksSealedBag) await cancelPackageShipmentAndStickerTx(tx, pkg, now);
        if (isPreMake && pkg.reservedStockDocId) {
          await releaseReservationsByDocIdsTx(tx, [pkg.reservedStockDocId], (r) => r.orderId === ord._id, now);
        }
        const splitPendingQc = !isPreMake && Boolean(pkg.assignedWeaverId) && !passedQc && detachedItems.some(isRestockableItem);
        const splitPkg = await insertSplitCancelledPackageTx(tx, pkg, { orderIds: [ord._id], externalOrderIds: [childExtId], itemsSnapshot: detachedItems, totalMin: detachedMin, status: isPreMake ? "cancelled_full" : "cancelled_made", now });
        if (splitPendingQc) await tx.put<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { ...splitPkg, pendingStockQcAt: now });
        await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkg._id });
        await markPackageOrdersRefundedTx(tx, [ord._id], now);
        if (!isPreMake && pkg.assignedWeaverId && passedQc) await restockFilteredItemsTx(tx, splitPkg, isRestockableItem, now);
        return { kind: isPreMake ? "pre" : "post", weaverId: pkg.assignedWeaverId, ...(breaksSealedBag ? { splitSealedHoldPkgId: pkg._id } : {}) };
      }
      const needsKeptStockQc = !isPreMake && Boolean(pkg.assignedWeaverId) && !passedQc && pkg.itemsSnapshot.some(isRestockableItem);
      const pkgPatch = isPreMake
        ? { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, aftersaleState: "resolved" as const }
        : { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" as const, ...(needsKeptStockQc ? { pendingStockQcAt: now } : {}) };
      if (!(await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, isPreMake ? "cancelled_full" : "cancelled_made", pkgPatch, now)).moved) return { kind: "none" };
      if (isPreMake) {
        if ((pkg.status === "offered" || pkg.status === "manual_hold") && pkg.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, pkg._id, now, pkg.attemptCount);
        if (pkg.reservedStockDocId || pkg.isReadyStockReuse) {
          const stockDocIds = new Set<string>();
          if (pkg.reservedStockDocId) stockDocIds.add(pkg.reservedStockDocId);
          if (pkg.isReadyStockReuse && pkg.assignedWeaverId) {
            for (const item of pkg.itemsSnapshot) stockDocIds.add(weaverStockId(pkg.assignedWeaverId, item.skuCode));
          }
          if (stockDocIds.size > 0) {
            const orderSet = new Set(pkg.orderIds);
            await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (r) => orderSet.has(r.orderId) || r.packageId === pkg._id || r.orderId === pkg._id, now);
          }
        }
      } else {
        await cancelPackageShipmentAndStickerTx(tx, pkg, now);
        if (pkg.status === "photo_review" && preOpenRevIds.length > 0) await closeOpenQcReviewsTx(tx, preOpenRevIds, { decidedBy: "system_douyin_refund", rejectReason: "抖店退单取消", nowUtcMs: now });
        if (pkg.assignedWeaverId && passedQc) await restockFilteredItemsTx(tx, pkg, isRestockableItem, now);
      }
      if (ord) await markPackageOrdersRefundedTx(tx, [ord._id], now);
      return { kind: isPreMake ? "pre" : "post", compactWeaverId: isPreMake ? undefined : pkg.assignedWeaverId };
    });
    if (refundOutcome.kind === "pre") cancelledPreMake++;
    else if (refundOutcome.kind === "early_choice") {
      earlyRefundChoiceQueued++;
      if (refundOutcome.weaverId) await compactWeaverQueue(db, refundOutcome.weaverId, now);
    } else if (refundOutcome.kind === "pending_hold") {
      pendingReviewHeld++;
      if (refundOutcome.pkgStatus === "making" && refundOutcome.weaverId) await compactWeaverQueue(db, refundOutcome.weaverId, now);
    } else if (refundOutcome.kind === "cancel_pickup" && refundOutcome.pkgId) cancelPickupPendingPackageIds.push(refundOutcome.pkgId);
    else if (refundOutcome.kind === "post") {
      cancelledInMake++;
      if (refundOutcome.compactWeaverId) await compactWeaverQueue(db, refundOutcome.compactWeaverId, now);
      if (refundOutcome.splitSealedHoldPkgId) {
        await ensureCriticalAlertTicket(db, {
          _id: `tkt_dy_split_seal_hold_${refundOutcome.splitSealedHoldPkgId}_${childExtId}`,
          userId: refundOutcome.weaverId ?? "admin",
          role: "weaver",
          type: "after_sale",
          relatedId: refundOutcome.splitSealedHoldPkgId,
          nowUtcMs: now,
          content: `合包局部退单（退单 ${childExtId}）拆除了已封袋包裹 ${refundOutcome.splitSealedHoldPkgId}，剩余未退商品已挂起为 manual_hold 并作废原封袋码，请通知织女拆袋重新贴码后放行`,
        });
      }
    } else if (refundOutcome.kind === "needs_admin") {
      needsAdminRefundExternalIds.push(childExtId);
      if (refundOutcome.pkgId && refundOutcome.pkgStatus === "shipped") inTransitInterceptPackageIds.push(refundOutcome.pkgId);
      else if (refundOutcome.pkgId && refundOutcome.pkgStatus === "signed") signedReturnPendingPackageIds.push(refundOutcome.pkgId);
      await ensureCriticalAlertTicket(db, {
        _id: `tkt_dy_postship_ref_${childExtId}`, userId: refundOutcome.weaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: refundOutcome.pkgId ?? childExtId, nowUtcMs: now,
        content: `抖店已发/已签收订单退单预警（订单 ${childExtId}，包裹 ${refundOutcome.pkgId ?? "未知"} 当前状态 ${refundOutcome.pkgStatus ?? "未知"}，请运营跟进退货站点或售后处理）`,
      });
    }
  }
  const batchOrderExtIds = new Set(params.orderRows.map((o) => o.externalOrderId.trim()).filter(Boolean));
  const synthSlotIdsByParent = new Map<string, Set<string>>();
  const maxSynthSlotNoByParent = new Map<string, number>();
  const recordSynthSlot = (pid: string, cid: string) => {
    addToMapSet(synthSlotIdsByParent, pid, cid);
    const slotMatch = /_(\d+)$/.exec(cid);
    if (slotMatch?.[1]) {
      const slotNo = Number(slotMatch[1]);
      if (Number.isInteger(slotNo) && slotNo > (maxSynthSlotNoByParent.get(pid) ?? 0)) maxSynthSlotNoByParent.set(pid, slotNo);
    }
  };
  for (const o of params.orderRows) {
    const cid = safeTrimStr(o.externalOrderId), pid = safeTrimStr(o.parentExternalOrderId);
    if (pid && isSyntheticChildOfParent(cid, pid)) recordSynthSlot(pid, cid);
  }
  if (synthSlotIdsByParent.size > 0) {
    const dbSiblingIndices = await findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", [...synthSlotIdsByParent.keys()]);
    for (const idx of dbSiblingIndices) {
      const pid = safeTrimStr(idx.parentExternalOrderId);
      const cid = extractDouyinExtIdFromIndex(idx);
      if (pid && isSyntheticChildOfParent(cid, pid)) recordSynthSlot(pid, cid);
    }
  }
  const refundedExtIds = new Set<string>(), refundedParentIds = new Set<string>(), fallbackRefundedParentIds = new Set<string>();
  const unmatchedConfirmedChildIdsByParent = new Map<string, Set<string>>();
  const unmatchedConfirmedRowByParent = new Map<string, DouyinRefundCsvRow>();
  const pendingReviewByExt = new Map<string, DouyinRefundCsvRow>(), pendingReviewByParent = new Map<string, DouyinRefundCsvRow>(), fallbackPendingByParent = new Map<string, DouyinRefundCsvRow>();
  for (const r of refundRows) {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    if (!rid) continue;
    const isUnmatchedChild = Boolean(rpid && rid !== rpid && !(refundResolvedMap.get(rid)?.length) && !batchOrderExtIds.has(rid));
    if (r.stage !== "pending_review") {
      refundedExtIds.add(rid);
      if (rpid) {
        refundedParentIds.add(rpid);
        if (isUnmatchedChild) {
          fallbackRefundedParentIds.add(rpid);
          addToMapSet(unmatchedConfirmedChildIdsByParent, rpid, rid);
          if (!unmatchedConfirmedRowByParent.has(rpid)) unmatchedConfirmedRowByParent.set(rpid, r);
        }
      }
    } else {
      pendingReviewByExt.set(rid, r);
      if (rpid) {
        if (!pendingReviewByParent.has(rpid)) pendingReviewByParent.set(rpid, r);
        if (isUnmatchedChild && !fallbackPendingByParent.has(rpid)) fallbackPendingByParent.set(rpid, r);
      }
    }
  }
  const admittedOrderRows = params.orderRows.filter((r) => !skippedOrderRowSet.has(r as object));
  const existingPkgIdsToCheck = [...new Set(admittedOrderRows.map((r) => existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()))?.packageId).filter((id): id is string => Boolean(id)))];
  const [logisticsPkgCache, logisticsShipCache] = existingPkgIdsToCheck.length > 0
    ? await Promise.all([getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, existingPkgIdsToCheck), getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, existingPkgIdsToCheck.map((pid) => shipmentId(pid)))])
    : [new Map<string, OrderPackageDoc>(), new Map<string, ShipmentDoc>()];
  const orderRowGroups = new Map<string, DouyinOrderCsvRow[]>();
  for (const r of admittedOrderRows) {
    const existingIdx = existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()));
    pushToMapList(orderRowGroups, existingIdx ? `pkg:${existingIdx.packageId}` : `mk:${buildCustomerMergeKey(r)}`, r);
  }
  const UNSHIPPED_UPDATE_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(NEAR_DUE_WATCHED);
  const PRE_MAKE_HOLD_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(["confirming", "waiting_dispatch", "offered"]);
  const MID_MAKE_DEFERRED_HOLD_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(["making", "photo_review", "awaiting_seal"]);
  const deferredCommitWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...orderRowGroups.values()], 16, async (groupRows) => {
    for (const r of groupRows) {
      const extId = r.externalOrderId.trim(), idxKey = externalOrderIndexId("douyin_online", extId), existingIdx = existingIdxMap.get(idxKey);
      if (existingIdx) {
        if (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) {
          await syncDouyinPackageLogistics(db, logisticsPkgCache, existingIdx.packageId, r, now, logCounts, logisticsShipCache, deferredCommitWeaverStats);
        }
        const curPkg = logisticsPkgCache.get(existingIdx.packageId) ?? (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, existingIdx.packageId));
        if (curPkg && UNSHIPPED_UPDATE_STATUSES.has(curPkg.status)) {
          const nextProv = safeTrimStr(r.province), nextCity = safeTrimStr(r.city);
          const curProv = safeTrimStr(curPkg.buyerProvince), curCity = safeTrimStr(curPkg.buyerCity);
          const provBackfill = Boolean(isAddressPlaceholder(curProv) && !isAddressPlaceholder(nextProv));
          const cityBackfill = Boolean(isAddressPlaceholder(curCity) && !isAddressPlaceholder(nextCity));
          const provChanged = Boolean(!isAddressPlaceholder(nextProv) && !isAddressPlaceholder(curProv) && normalizeProvinceBase(nextProv) !== normalizeProvinceBase(curProv));
          const cityChanged = Boolean(!isAddressPlaceholder(nextCity) && !isAddressPlaceholder(curCity) && nextCity !== curCity);
          const addrChanged = provChanged || cityChanged;
          const inTags = Array.isArray(r.doudianRiskTags) ? r.doudianRiskTags.map(safeTrimStr).filter(Boolean) : [];
          const mergedTags = [...new Set([...(curPkg.doudianRiskTags ?? []), ...inTags, ...(addrChanged ? ["已改地址"] : [])])];
          const tagsChanged = mergedTags.length !== (curPkg.doudianRiskTags?.length ?? 0);
          const inNote = safeTrimStr(r.buyerNote);
          const nextNote = inNote && (!curPkg.buyerNote || !curPkg.buyerNote.includes(inNote)) ? (curPkg.buyerNote ? `${curPkg.buyerNote} / ${inNote}` : inNote) : curPkg.buyerNote;
          const noteChanged = nextNote !== curPkg.buyerNote;
          const nextDeadline = isValidEpochMs(r.promisedShipDeadlineAt) ? r.promisedShipDeadlineAt : undefined;
          const deadlineChanged = Boolean(nextDeadline && (!curPkg.promisedShipDeadlineAt || nextDeadline < curPkg.promisedShipDeadlineAt));
          const rowAftersalePending = r.aftersaleHoldStage === "pending_review" && !hasActiveAftersaleFreeze(curPkg);
          const effectiveDeadline = nextDeadline ?? curPkg.promisedShipDeadlineAt;
          const urgentUpgrade = curPkg.status === "confirming" && isUrgentBreakRegionProtect({ promisedShipDeadlineAt: effectiveDeadline, doudianRiskTags: mergedTags }, now) && (curPkg.dispatchableAt > now || curPkg.regionProtectUntilAt !== undefined);
          if (addrChanged || provBackfill || cityBackfill || tagsChanged || noteChanged || deadlineChanged || rowAftersalePending || urgentUpgrade) {
            const nextPreAction = classifyDoudianPreDispatchAction({ buyerNote: nextNote, doudianRiskTags: mergedTags });
            const curShipForHold = curPkg.status === "ready_to_ship"
              ? (logisticsShipCache.get(shipmentId(curPkg._id)) ?? (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(curPkg._id))))
              : null;
            const readyToShipCanHold = curPkg.status === "ready_to_ship" && (!curShipForHold || curShipForHold.status === "ready_to_ship" || curShipForHold.status === "awaiting_seal") && !curShipForHold?.trackingNo;
            const shouldHoldPreMake = (addrChanged || nextPreAction === "hold_for_review") && (PRE_MAKE_HOLD_STATUSES.has(curPkg.status) || readyToShipCanHold) && canTransition(ORDER_PACKAGE_STATUS_SPEC, curPkg.status, "manual_hold");
            const deferredRiskReason = (addrChanged || nextPreAction === "hold_for_review") && MID_MAKE_DEFERRED_HOLD_STATUSES.has(curPkg.status)
              ? `${addrChanged ? `在途改址至 ${nextProv || curPkg.buyerProvince}${nextCity || curPkg.buyerCity}` : "在途新增高危风险标签或备注"}${nextNote ? `（${nextNote}）` : ""}`
              : undefined;
            const rowAftersalePatch = rowAftersalePending
              ? buildNormalizedPackageAftersalePatch({
                  pkg: curPkg,
                  mutateMap: (m) => { m[extId] = "pending_review"; },
                  forcedState: "pending_review",
                  now,
                  note: "订单表检测到进行中售后，已冻结履约防错发",
                })
              : {};
            const metaPatch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">> = {
              ...(addrChanged || provBackfill ? { buyerProvince: nextProv || curPkg.buyerProvince } : {}),
              ...(addrChanged || cityBackfill ? { buyerCity: nextCity || curPkg.buyerCity } : {}),
              ...(mergedTags.length > 0 ? { doudianRiskTags: mergedTags } : {}),
              ...(nextNote ? { buyerNote: nextNote } : {}),
              ...(deadlineChanged && nextDeadline ? { promisedShipDeadlineAt: nextDeadline, dueAt: Math.min(curPkg.dueAt ?? nextDeadline, nextDeadline) } : {}),
              ...(urgentUpgrade ? { dispatchableAt: Math.min(curPkg.dispatchableAt, now), regionProtectUntilAt: undefined } : {}),
              ...(deferredRiskReason ? { pendingRiskHoldReason: deferredRiskReason } : {}),
              ...rowAftersalePatch,
            };
            let updatedPkg: OrderPackageDoc | null = null;
            if (shouldHoldPreMake) {
              const heldRes = await db.transaction(async (tx) => {
                const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, curPkg._id);
                if (!fresh || fresh.version !== curPkg.version || !canTransition(ORDER_PACKAGE_STATUS_SPEC, fresh.status, "manual_hold")) return null;
                if (fresh.status === "ready_to_ship") {
                  const txShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
                  if (txShip && (txShip.status === "pickup_scheduled" || txShip.status === "in_transit" || txShip.status === "signed" || Boolean(txShip.trackingNo))) {
                    return (await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, metaPatch, now)).doc ?? null;
                  }
                }
                const holdPatch = fresh.status === "offered"
                  ? { ...metaPatch, preHoldStatus: fresh.status, assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined }
                  : { ...metaPatch, preHoldStatus: fresh.status };
                const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "manual_hold", holdPatch, now);
                if (!tr.moved || !tr.doc) return null;
                if (fresh.status === "offered") {
                  if (fresh.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, fresh._id, now, fresh.attemptCount);
                  if (fresh.reservedStockDocId || fresh.isReadyStockReuse) {
                    const stockDocIds = new Set<string>();
                    if (fresh.reservedStockDocId) stockDocIds.add(fresh.reservedStockDocId);
                    if (fresh.isReadyStockReuse && fresh.assignedWeaverId) {
                      for (const item of fresh.itemsSnapshot) stockDocIds.add(weaverStockId(fresh.assignedWeaverId, item.skuCode));
                    }
                    if (stockDocIds.size > 0) {
                      const orderSet = new Set(fresh.orderIds);
                      await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (rv) => orderSet.has(rv.orderId) || rv.packageId === fresh._id || rv.orderId === fresh._id, now);
                    }
                  }
                }
                return tr.doc;
              });
              if (heldRes) { updatedPkg = heldRes; if (heldRes.status === "manual_hold") heldForRiskReview++; }
            } else {
              const upd = await casPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, curPkg, metaPatch, now);
              if (upd.updated && upd.doc) updatedPkg = upd.doc;
            }
            if (updatedPkg) {
              logisticsPkgCache.set(existingIdx.packageId, updatedPkg);
              if (rowAftersalePending) {
                pendingReviewHeld++;
                if (updatedPkg.status === "making" && updatedPkg.assignedWeaverId) await compactWeaverQueue(db, updatedPkg.assignedWeaverId, now);
              }
              if (addrChanged || nextPreAction === "hold_for_review") {
                await ensureCriticalAlertTicket(db, {
                  _id: `tkt_dy_updhold_${extId}`, userId: updatedPkg.assignedWeaverId ?? "admin", role: "weaver", type: "order_issue", relatedId: updatedPkg._id, nowUtcMs: now,
                  content: `抖店在途订单发生变更（订单 ${extId}，状态 ${updatedPkg.status}）：${addrChanged ? `地址变更至 ${updatedPkg.buyerProvince}${updatedPkg.buyerCity}` : ""}${mergedTags.length ? ` 标签：${mergedTags.join("/")}` : ""}${nextNote ? ` 留言：${nextNote}` : ""}，请客服核实`,
                });
              }
            }
          }
        }
        continue;
      }
      const style = styleMap.get(r.skuCode.trim())!, cleanParentExtId = safeTrimStr(r.parentExternalOrderId) || undefined;
      const sameParent = Boolean(cleanParentExtId);
      const isSynthChild = Boolean(cleanParentExtId && isSyntheticChildOfParent(extId, cleanParentExtId));
      const directOrParentFullRefund = refundedExtIds.has(extId) || Boolean(cleanParentExtId && refundedExtIds.has(cleanParentExtId)) || (!cleanParentExtId && refundedParentIds.has(extId));
      const synthSlotsForParent = cleanParentExtId
        ? Math.max(2, maxSynthSlotNoByParent.get(cleanParentExtId) ?? 0, typeof r.parentTotalSkuCount === "number" && r.parentTotalSkuCount > 0 ? r.parentTotalSkuCount : 0, synthSlotIdsByParent.get(cleanParentExtId)?.size ?? 0)
        : 1;
      const unmatchedConfirmedCountForParent = cleanParentExtId ? (unmatchedConfirmedChildIdsByParent.get(cleanParentExtId)?.size ?? 0) : 0;
      const isSynthFullRefund = Boolean(isSynthChild && fallbackRefundedParentIds.has(cleanParentExtId!) && unmatchedConfirmedCountForParent >= synthSlotsForParent);
      const isAmbiguousSynthPartialRefund = Boolean(isSynthChild && !directOrParentFullRefund && fallbackRefundedParentIds.has(cleanParentExtId!) && unmatchedConfirmedCountForParent < synthSlotsForParent);
      const isAlreadyRefunded = directOrParentFullRefund || isSynthFullRefund;
      const ambiguousSynthRefRow = isAmbiguousSynthPartialRefund && cleanParentExtId ? unmatchedConfirmedRowByParent.get(cleanParentExtId) : undefined;
      const orderRowAftersalePending: DouyinRefundCsvRow | undefined = r.aftersaleHoldStage === "pending_review"
        ? { externalOrderId: extId, ...(cleanParentExtId ? { parentExternalOrderId: cleanParentExtId } : {}), refundStatus: "refunding", stage: "pending_review", reason: "订单表显示存在进行中售后，已冻结派单防错发" }
        : undefined;
      const pendingRefundRow = pendingReviewByExt.get(extId) ?? (cleanParentExtId ? pendingReviewByExt.get(cleanParentExtId) : pendingReviewByParent.get(extId)) ?? (isSynthChild ? fallbackPendingByParent.get(cleanParentExtId!) : undefined) ?? ambiguousSynthRefRow ?? orderRowAftersalePending;
      const itemMin = style.standardMin * r.qty, snapItem = buildPackageItemSnapshot(style, r.qty, "made_to_order"), mergeKey = buildCustomerMergeKey(r);
      const overBudgetSingle = sameParent && itemMin > maxMin;
      const rowShopId = normalizeDoudianShopId(r.doudianShopId?.trim() || params.doudianShopId?.trim()), rowEntityId = params.legalEntityId?.trim() || undefined;
      const cleanBuyerNote = safeTrimStr(r.buyerNote) || undefined;
      const cleanRiskTags = Array.isArray(r.doudianRiskTags) ? [...new Set(r.doudianRiskTags.map(safeTrimStr).filter(Boolean))] : undefined;
      const preAction = classifyDoudianPreDispatchAction({ buyerNote: cleanBuyerNote, doudianRiskTags: cleanRiskTags });
      const promisedDeadline = isValidEpochMs(r.promisedShipDeadlineAt) ? r.promisedShipDeadlineAt : undefined;
      const isSpotRow = r.saleMode === "spot" || (r.saleMode !== "presale" && typeof promisedDeadline === "number" && promisedDeadline - now <= 48 * HOUR_MS);
      const baseDispatchableAt = isSpotRow && typeof params.spotDispatchableAtMs === "number" ? params.spotDispatchableAtMs : params.dispatchableAtMs;
      const effectiveDispatchableAt = preAction === "defer_dispatch" ? Math.max(baseDispatchableAt, now + 24 * HOUR_MS) : baseDispatchableAt;
      const regionProtectUntilAt = preAction === "dispatch_now" && !isUrgentBreakRegionProtect({ promisedShipDeadlineAt: promisedDeadline, doudianRiskTags: cleanRiskTags }, now) ? now + REGION_PROTECT_WINDOW_MS : undefined;
      const mergeCandidateIds = isAlreadyRefunded || !allowDouyinRowMerge(sameParent)
        ? [] : (confirmingByMergeKey.get(mergeKey) ?? []).filter((p) => canMergeIntoConfirming(p, now, itemMin, maxMin, rowShopId, rowEntityId, sameParent)).map((p) => p._id);
      const rowResult = await db.transaction(async (tx): Promise<{ outcome: "skipped" | "cancelled_pre" | "merged" | "created" | "held_risk"; idxDoc?: ExternalOrderIndexDoc; pkgDoc?: OrderPackageDoc; overBudgetHold?: boolean; mergedHeldRisk?: boolean }> => {
        const existingTxIdx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey);
        if (existingTxIdx) return { outcome: "skipped", idxDoc: existingTxIdx };
        const ordId = newOrderId(), parentField = cleanParentExtId ? { parentExternalOrderId: cleanParentExtId } : {};
        const orderDoc: OrderDoc = {
          _id: ordId, channel: "douyin_online", ...(rowEntityId ? { legalEntityId: rowEntityId } : {}), doudianShopId: rowShopId, externalOrderId: extId,
          skuCode: style._id, qty: r.qty, totalPaidFen: asNonNegativeFen(r.paidFen) as Fen, buyerShipFeeFen: ZERO_FEN, status: isAlreadyRefunded ? "refunded" : "paid", paidAt: now, createdAt: now, updatedAt: now,
        };
        const buildFreshPkg = (status: "cancelled_full" | "confirming" | "manual_hold"): OrderPackageDoc => ({
          _id: newPackageId(), channel: "douyin_online", ...(rowEntityId ? { legalEntityId: rowEntityId } : {}), doudianShopId: rowShopId, poolTarget: "live",
          orderIds: [ordId], externalOrderIds: [extId], buyerProvince: safeTrimStr(r.province), buyerCity: safeTrimStr(r.city), mergeKey,
          itemsSnapshot: [snapItem], totalMin: itemMin, status, isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: effectiveDispatchableAt,
          ...(promisedDeadline ? { promisedShipDeadlineAt: promisedDeadline } : {}), ...(cleanRiskTags?.length ? { doudianRiskTags: cleanRiskTags } : {}),
          ...(cleanBuyerNote ? { buyerNote: cleanBuyerNote } : {}), ...(regionProtectUntilAt ? { regionProtectUntilAt } : {}),
          ...((status === "confirming" || status === "manual_hold") && pendingRefundRow ? {
            aftersaleState: "pending_review" as const,
            orderAftersaleMap: { [extId]: "pending_review" as const },
            aftersaleOrderIds: [extId],
            pendingAftersaleOrderIds: [extId],
            aftersaleRequestedAt: now,
            ...(safeTrimStr(pendingRefundRow.returnTrackingNo) ? { aftersaleReturnTrackingNo: safeTrimStr(pendingRefundRow.returnTrackingNo) } : {}),
            aftersaleNote: isAmbiguousSynthPartialRefund
              ? `多SKU合成子单局部退单待核对（真实退单 ${safeTrimStr(pendingRefundRow.externalOrderId)}，父单 ${cleanParentExtId}）：已人工挂起冻结防错发与防误杀`
              : (safeTrimStr(pendingRefundRow.reason) || "买家发起抖店退款待商家审核，已冻结派单"),
          } : {}),
          dueAt: promisedDeadline ?? (now + 14 * DAY_MS), version: 1, updatedAt: now,
        });
        if (isAlreadyRefunded || (!sameParent && (isAmbiguousSynthPartialRefund || preAction === "hold_for_review" || Boolean(pendingRefundRow))) || mergeCandidateIds.length === 0) {
          const freshStatus: "cancelled_full" | "confirming" | "manual_hold" = isAlreadyRefunded ? "cancelled_full" : (isAmbiguousSynthPartialRefund || preAction === "hold_for_review" || overBudgetSingle) ? "manual_hold" : "confirming";
          const pkgDoc = buildFreshPkg(freshStatus);
          const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId: pkgDoc._id, ...parentField, createdAt: now };
          if (!(await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc)).inserted) return { outcome: "skipped" };
          await Promise.all([tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc), tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc)]);
          return {
            outcome: isAlreadyRefunded ? "cancelled_pre" : (isAmbiguousSynthPartialRefund || preAction === "hold_for_review") ? "held_risk" : "created",
            idxDoc, ...(isAlreadyRefunded ? {} : { pkgDoc }), overBudgetHold: !isAlreadyRefunded && overBudgetSingle,
          };
        }
        if (!(await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: idxKey, orderId: ordId, packageId: "", ...parentField, createdAt: now })).inserted) return { outcome: "skipped" };
        await tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc);
        const linkIdx = async (packageId: string) => { const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId, ...parentField, createdAt: now }; await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc); return idxDoc; };
        for (const candidateId of mergeCandidateIds) {
          let mergedOverBudget = false, mergedHeldRisk = false;
          const upd = await tx.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES, candidateId, (cur) => canMergeIntoConfirming(cur, now, itemMin, maxMin, rowShopId, rowEntityId, sameParent),
            (cur) => {
              const nextTotalMin = cur.totalMin + itemMin;
              mergedOverBudget = sameParent && nextTotalMin > maxMin;
              const triggerHoldRisk = isAmbiguousSynthPartialRefund || preAction === "hold_for_review";
              mergedHeldRisk = triggerHoldRisk;
              const nextStatus: OrderPackageDoc["status"] = (mergedOverBudget || triggerHoldRisk) ? "manual_hold" : cur.status;
              const mergedTags = cleanRiskTags?.length ? [...new Set([...(cur.doudianRiskTags ?? []), ...cleanRiskTags])] : cur.doudianRiskTags;
              const mergedNote = cleanBuyerNote ? (cur.buyerNote ? `${cur.buyerNote} / ${cleanBuyerNote}` : cleanBuyerNote) : cur.buyerNote;
              const nextDispatchableAt = Math.max(cur.dispatchableAt, effectiveDispatchableAt);
              const pendingPatch = pendingRefundRow
                ? buildNormalizedPackageAftersalePatch({
                    pkg: cur,
                    mutateMap: (m) => { m[extId] = "pending_review"; },
                    survivingKeys: new Set([...cur.orderIds, ordId, ...cur.externalOrderIds, extId]),
                    forcedState: "pending_review",
                    now,
                    note: isAmbiguousSynthPartialRefund
                      ? `多SKU合成子单局部退单待核对（真实退单 ${safeTrimStr(pendingRefundRow.externalOrderId)}，父单 ${cleanParentExtId}）：已人工挂起冻结防错发与防误杀`
                      : (safeTrimStr(pendingRefundRow.reason) || "买家发起抖店退款待商家审核，已冻结派单"),
                  })
                : {};
              return {
                ...cur, status: nextStatus, orderIds: [...cur.orderIds, ordId], externalOrderIds: [...cur.externalOrderIds, extId], itemsSnapshot: [...cur.itemsSnapshot, snapItem], totalMin: nextTotalMin,
                dispatchableAt: nextDispatchableAt,
                ...(preAction !== "dispatch_now" ? { regionProtectUntilAt: undefined } : {}),
                ...(mergedTags?.length ? { doudianRiskTags: mergedTags } : {}), ...(mergedNote ? { buyerNote: mergedNote } : {}),
                ...(promisedDeadline && (!cur.promisedShipDeadlineAt || promisedDeadline < cur.promisedShipDeadlineAt) ? { promisedShipDeadlineAt: promisedDeadline, dueAt: promisedDeadline } : {}),
                ...pendingPatch,
                ...(pendingRefundRow && safeTrimStr(pendingRefundRow.returnTrackingNo) ? { aftersaleReturnTrackingNo: safeTrimStr(pendingRefundRow.returnTrackingNo) } : {}),
                version: cur.version + 1, updatedAt: now,
              };
            },
          );
          if (upd.updated && upd.doc) return { outcome: "merged", idxDoc: await linkIdx(candidateId), pkgDoc: upd.doc, overBudgetHold: mergedOverBudget, mergedHeldRisk };
        }
        const fallbackStatus: "confirming" | "manual_hold" = (isAmbiguousSynthPartialRefund || preAction === "hold_for_review" || overBudgetSingle) ? "manual_hold" : "confirming";
        const pkgDoc = buildFreshPkg(fallbackStatus);
        const [idxDoc] = await Promise.all([linkIdx(pkgDoc._id), tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc)]);
        return { outcome: (isAmbiguousSynthPartialRefund || preAction === "hold_for_review") ? "held_risk" : "created", idxDoc, pkgDoc, overBudgetHold: overBudgetSingle };
      });
      if (rowResult.idxDoc) existingIdxMap.set(idxKey, rowResult.idxDoc);
      if (rowResult.pkgDoc && (!hasActiveAftersaleFreeze(rowResult.pkgDoc) || (sameParent && rowResult.pkgDoc.aftersaleState === "pending_review")) && (rowResult.pkgDoc.status === "confirming" || (sameParent && rowResult.pkgDoc.status === "manual_hold" && !rowResult.pkgDoc.assignedWeaverId))) {
        const bucket = confirmingByMergeKey.get(mergeKey) ?? confirmingByMergeKey.set(mergeKey, []).get(mergeKey)!;
        const pos = bucket.findIndex((p) => p._id === rowResult.pkgDoc!._id);
        if (pos >= 0) bucket[pos] = rowResult.pkgDoc; else bucket.push(rowResult.pkgDoc);
      }
      if (rowResult.outcome === "cancelled_pre") cancelledPreMake++;
      else if (rowResult.outcome === "merged") {
        mergedOrders++;
        if (pendingRefundRow) pendingReviewHeld++;
        if (rowResult.mergedHeldRisk && rowResult.pkgDoc) {
          heldForRiskReview++;
          if (isAmbiguousSynthPartialRefund && cleanParentExtId && ambiguousSynthRefRow) {
            await ensureCriticalAlertTicket(db, {
              _id: `tkt_dy_ambig_synth_ref_${rowResult.pkgDoc._id}`, userId: "admin", role: "weaver", type: "after_sale", relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
              content: `多SKU合成子单同批局部退单歧义挂起（包裹 ${rowResult.pkgDoc._id}，父单 ${cleanParentExtId}，合成槽位 ${extId}，真实退单号 ${safeTrimStr(ambiguousSynthRefRow.externalOrderId)}）：已冻结并保留未退商品，请运营核对`,
            });
          } else {
            await ensureCriticalAlertTicket(db, {
              _id: `tkt_dy_prehold_${extId}`, userId: "admin", role: "weaver", type: "order_issue", relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
              content: `抖店新单前置风控挂起（订单 ${extId}）：${cleanBuyerNote ? `买家留言「${cleanBuyerNote}」` : ""}${cleanRiskTags?.length ? ` 标签：${cleanRiskTags.join("/")}` : ""}，请客服核实后再放行派单`,
            });
          }
        }
      }
      else if (rowResult.outcome === "created") { createdPackages++; if (pendingRefundRow) pendingReviewHeld++; }
      else if (rowResult.outcome === "held_risk" && rowResult.pkgDoc) {
        createdPackages++; heldForRiskReview++;
        if (pendingRefundRow) pendingReviewHeld++;
        if (isAmbiguousSynthPartialRefund && cleanParentExtId && ambiguousSynthRefRow) {
          await ensureCriticalAlertTicket(db, {
            _id: `tkt_dy_ambig_synth_ref_${rowResult.pkgDoc._id}`, userId: "admin", role: "weaver", type: "after_sale", relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
            content: `多SKU合成子单同批局部退单歧义挂起（包裹 ${rowResult.pkgDoc._id}，父单 ${cleanParentExtId}，合成槽位 ${extId}，真实退单号 ${safeTrimStr(ambiguousSynthRefRow.externalOrderId)}）：已冻结并保留未退商品，请运营核对`,
          });
        } else {
          await ensureCriticalAlertTicket(db, {
            _id: `tkt_dy_prehold_${extId}`, userId: "admin", role: "weaver", type: "order_issue", relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
            content: `抖店新单前置风控挂起（订单 ${extId}）：${cleanBuyerNote ? `买家留言「${cleanBuyerNote}」` : ""}${cleanRiskTags?.length ? ` 标签：${cleanRiskTags.join("/")}` : ""}，请客服核实后再放行派单`,
          });
        }
      }
      if (rowResult.overBudgetHold && rowResult.pkgDoc && cleanParentExtId) {
        await ensureCriticalAlertTicket(db, {
          _id: `tkt_dy_parent_overbudget_${cleanParentExtId}`, userId: "admin", role: "weaver", type: "order_issue", relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
          content: `抖店同父单超载挂起（父单 ${cleanParentExtId}，包裹 ${rowResult.pkgDoc._id}，总工时 ${rowResult.pkgDoc.totalMin} 分钟 > 上限 ${maxMin} 分钟，整包保留未拆单，请人工拆派或指派高产能织女）`,
        });
      }
    }
  });
  if (deferredCommitWeaverStats.length > 0) await applyShippedWeaverStatsBatch(db, deferredCommitWeaverStats);
  const targetImportShopId = params.doudianShopId?.trim() ? normalizeDoudianShopId(params.doudianShopId) : undefined;
  const matchesImportShop = (p: OrderPackageDoc) => !targetImportShopId || normalizeDoudianShopId(p.doudianShopId) === targetImportShopId;
  for (const p of await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", aftersaleState: "cancel_pickup_pending" }, matchesImportShop, { limit: 200 })) {
    if (p._id) cancelPickupPendingPackageIds.push(p._id);
  }
  const orphanScheduledShips = await db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { fulfillMode: "douyin_online", status: "pickup_scheduled" }, (s) => Boolean(s.trackingNo), { limit: 200 });
  if (orphanScheduledShips.length > 0) {
    const orphanPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, orphanScheduledShips.map((s) => s.packageId));
    for (const s of orphanScheduledShips) {
      const p = orphanPkgMap.get(s.packageId);
      if (p && p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made") && matchesImportShop(p)) {
        cancelPickupPendingPackageIds.push(p._id);
      }
    }
  }
  if (preview.skippedOrderErrors?.length) {
    const byParent = new Map<string, typeof preview.skippedOrderErrors>();
    for (const errItem of preview.skippedOrderErrors) {
      const parentKey = errItem.parentExternalOrderId || errItem.externalOrderId;
      const list = byParent.get(parentKey) ?? [];
      list.push(errItem);
      byParent.set(parentKey, list);
    }
    const parentEntries = [...byParent.entries()].slice(0, 50);
    await runBounded(parentEntries, 8, async ([parentKey, items]) => {
      const sample = items.slice(0, 6).map((e) => `${e.externalOrderId}(${e.reason})`).join("；");
      await ensureCriticalAlertTicket(db, {
        _id: `tkt_dy_poison_sku_${parentKey}`, userId: "admin", role: "weaver", type: "order_issue", relatedId: parentKey, nowUtcMs: now,
        content: `抖店进件已整父单隔离 ${items.length} 条缺码/未上架款号订单（其余健康订单正常入库）：${sample}`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alrt_dy_poison_sku_${parentKey}`,
        scene: "douyin_poison_sku",
        payload: { relatedId: parentKey, isolatedCount: items.length, detail: sample },
        nowUtcMs: now,
      });
    });
  }
  return {
    createdPackages, mergedOrders, cancelledPreMake, cancelledInMake, earlyRefundChoiceQueued, heldForRiskReview, pendingReviewHeld, autoUnfrozenCount,
    cancelPickupPendingPackageIds: [...new Set(cancelPickupPendingPackageIds)], inTransitInterceptPackageIds: [...new Set(inTransitInterceptPackageIds)],
    signedReturnPendingPackageIds: [...new Set(signedReturnPendingPackageIds)], ...logCounts, needsAdminRefundExternalIds,
    ...(preview.skippedOrderErrors?.length ? { skippedOrderErrors: preview.skippedOrderErrors } : {}),
  };
}

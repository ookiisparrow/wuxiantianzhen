import crypto from "node:crypto";
import {
  COLLECTIONS, DAY_MS, EARLY_MAKE_REFUND_WINDOW_MS, HOUR_MS, NEAR_DUE_WATCHED, ORDER_PACKAGE_STATUS_SPEC, PACKAGE_STATUS_GROUPS,
  POST_PICKUP_PACKAGE_STATUSES, REGION_PROTECT_WINDOW_MS, TERMINAL_CANCELLED_OR_RETURNED_STATUSES, AppError, ERROR_CODES, ZERO_FEN, asNonNegativeFen, asPackageId, asSkuCode,
  buildNormalizedPackageAftersalePatch, canTransition, classifyDoudianPreDispatchAction,
  isCorruptedExcelOrderId, isSyntheticChildOfParent, isUrgentBreakRegionProtect,
  normalizeDoudianShopId, normalizeProvinceBase, parseDoudianExternalOrderId, resolveDoudianRefundTargets,
  type DouyinOrderCsvRow, type DouyinRefundCsvRow, type ExternalOrderIndexDoc, type Fen,
  type OrderDoc, type OrderPackageDoc, type PackageId, type PackageItemSnapshot, type ParsedClosedRefundEntry,
  type PhotoReviewDoc, type ShipmentDoc, type StyleDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert } from "../kit/alerts.ts";
import { buildDouyinBuyerAntiSelfTokens } from "../kit/auth.ts";
import { runBounded } from "../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { newOrderId, newPackageId, shipmentId } from "../kit/ids.ts";
import {
  addToMapSet, buildPackageItemSnapshot,
  casPatchDoc, checkResaleDedupRowMatch, classifyExternalOrderIndex, detachOrderFromItems, extractDouyinExternalOrderId,
  findExternalOrderIndicesByParent, getExternalOrderIndex, getExternalOrderIndices,
  hasActiveAftersaleFreeze, insertFulfillmentExternalOrderIndex,
  isFulfillmentExternalOrderIndex, markPackageOrdersRefundedTx, mustCasPatchDoc, pushToMapList,
  rebindFulfillmentExternalOrderIndexTx, reportAmbiguousExternalOrderIndices, reversePackageInTx,
  splitPackageForPartialReturnTx, tryHoldUnpickedPackageForQuarantine,
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { BatchSystemicFaultTracker, runQuarantinedEntityStep } from "../kit/resilience.ts";
import { applyShippedWeaverStatsBatch } from "../kit/speed.ts";
import { isRestockablePackageItem, restockFilteredItemsTx } from "../kit/stockLock.ts";
import { atomicSpecValidatedTransition } from "../kit/transition.ts";
import {
  MAX_CSV_BATCH_ROWS, buildParentResaleConflictError, buildResaleConflictError, collectDouyinLookupIds, ensureCriticalAlertTicket, isPlainRowObject,
  isValidEpochMs, recordDouyinResaleMismatchAlerts, resolveDouyinExternalOrderIndices, safeTrimStr, validateLogisticsTimestamps,
  type DouyinImportPreview, type DouyinResaleConflictError, type LogisticsUpdateCounts,
} from "./douyinCsv/shared.ts";
import { syncDouyinPackageLogistics } from "./douyinCsv/logisticsSync.ts";
import { resolvePoolMergeMin } from "./douyinCsv/mergeBudget.ts";

export type {
  AutoReshipTaskItem, DoudianDispatchGroup, DouyinImportPreview, DouyinLogisticsCsvRow,
  DouyinOrderCsvRow, DouyinRefundCsvRow, DouyinResaleConflictError, DouyinShippingBillInputRow, FlagSyncTaskItem,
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
const DEFAULT_MAX_SINGLE_CUSTOMER_MIN = 840;
const extractSynthSlotNo = (extId: string, parentId?: string): number => {
  const parsed = parseDoudianExternalOrderId(extId, parentId);
  return parsed.kind === "synthetic_slot" ? parsed.slotNo : 0;
};
const resolveRefundTarget = (
  res: Awaited<ReturnType<typeof resolveDouyinExternalOrderIndices>>, extId: string, parentId?: string,
) => {
  const rid = safeTrimStr(extId);
  if (rid && (res.resaleIds.has(rid) || res.ambiguous.has(rid))) return { kind: "unmatched" as const, docs: [] as ExternalOrderIndexDoc[] };
  return resolveDoudianRefundTargets({
    refundExternalOrderId: rid, refundParentOrderId: safeTrimStr(parentId) || undefined,
    lookupById: (id) => res.byId.get(id) ?? [], extractExtId: extractDouyinExternalOrderId,
  });
};
const isAddressPlaceholder = (v: string): boolean => !v || v === "待核对" || v === "-" || v === "未知";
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
  const checkExcelOrderIds = (label: string, id: string, rawId: unknown, parentId: string, rawParent: unknown): string | undefined =>
    isCorruptedExcelOrderId(id) ? `${label}订单号疑似被 Excel 转为科学计数法或为空：${String(rawId ?? "")}`
      : parentId && isCorruptedExcelOrderId(parentId) ? `${label}主订单号疑似被 Excel 转为科学计数法或截断：${String(rawParent ?? "")}` : undefined;
  const allExtIds: string[] = [];
  for (let i = 0; i < (refundRows ?? []).length; i++) {
    const rr = refundRows![i];
    if (!isPlainRowObject(rr)) { blockingErrors.push(`售后退单表第 ${i + 1} 行格式非法`); continue; }
    const rid = safeTrimStr(rr.externalOrderId), rParentId = safeTrimStr(rr.parentExternalOrderId);
    const idErr = checkExcelOrderIds(`售后退单表第 ${i + 1} 行`, rid, rr.externalOrderId, rParentId, rr.parentExternalOrderId);
    if (idErr) { blockingErrors.push(idErr); continue; }
    allExtIds.push(rid);
    if (rParentId) allExtIds.push(rParentId);
  }
  const uniqueSkus: string[] = [], seenBatchExtIds = new Map<string, number>();
  const directBadRows = new Map<object, { extId: string; parentId?: string; reason: string }>();
  const poisonParentIds = new Set<string>();
  const markBadRow = (row: object, extId: string, parentId: string | undefined, reason: string) => {
    directBadRows.set(row, { extId, ...(parentId ? { parentId } : {}), reason });
    if (parentId) poisonParentIds.add(parentId);
  };
  const parsedRows: Array<{ idx: number; row: DouyinOrderCsvRow; extId: string; parentId?: string; skuCode: string }> = [];
  for (let i = 0; i < orderRows.length; i++) {
    const r = orderRows[i], rowLabel = `第 ${i + 1} 行`;
    if (!isPlainRowObject(r)) { blockingErrors.push(`${rowLabel}订单格式非法`); continue; }
    const id = safeTrimStr(r.externalOrderId), parentId = safeTrimStr(r.parentExternalOrderId), skuCode = safeTrimStr(r.skuCode);
    const firstBatchIdx = seenBatchExtIds.get(id);
    const idErr = checkExcelOrderIds(rowLabel, id, r.externalOrderId, parentId, r.parentExternalOrderId)
      ?? (firstBatchIdx !== undefined ? `${rowLabel}订单号与第 ${firstBatchIdx + 1} 行重复：${id}` : undefined);
    if (idErr) { blockingErrors.push(idErr); continue; }
    seenBatchExtIds.set(id, i);
    if (!skuCode) { markBadRow(r as object, id || `row_${i + 1}`, parentId || undefined, `${rowLabel}缺少商家编码(款号)`); continue; }
    const fieldErr = typeof r.qty !== "number" || !Number.isInteger(r.qty) || r.qty <= 0 ? `${rowLabel}数量非法：${String(r.qty)}`
      : typeof r.paidFen !== "number" || !Number.isSafeInteger(r.paidFen) || r.paidFen < 0 ? `${rowLabel}实付金额(分)须为非负整数：${String(r.paidFen)}` : undefined;
    if (fieldErr) { blockingErrors.push(fieldErr); continue; }
    if (!validateLogisticsTimestamps(r, rowLabel, blockingErrors, true)) continue;
    uniqueSkus.push(skuCode); allExtIds.push(id);
    if (parentId) allExtIds.push(parentId);
    parsedRows.push({ idx: i, row: r as unknown as DouyinOrderCsvRow, extId: id, ...(parentId ? { parentId } : {}), skuCode });
  }
  const [styleMap, existingIdxMap] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus.map((s) => asSkuCode(s))),
    getExternalOrderIndices(db, allExtIds, "dedup"),
  ]);
  for (const item of parsedRows) {
    if (existingIdxMap.has(item.extId)) continue;
    const parentIdx = item.parentId && item.parentId !== item.extId ? existingIdxMap.get(item.parentId) : undefined;
    if (parentIdx && classifyExternalOrderIndex(parentIdx).kind === "resale_dedup") continue;
    const style = styleMap.get(item.skuCode);
    if (!style || style.status !== "active") markBadRow(item.row as object, item.extId, item.parentId, `第 ${item.idx + 1} 行未知或未上架的商家编码(款号)：${item.row.skuCode}`);
  }
  const skippedOrderRowSet = new Set<object>(directBadRows.keys());
  const skippedOrderErrors = [...directBadRows.values()].map((e) => ({ externalOrderId: e.extId, ...(e.parentId ? { parentExternalOrderId: e.parentId } : {}), reason: e.reason }));
  const resaleConflictErrors: DouyinResaleConflictError[] = [];
  const resaleFallbackPkgIds: PackageId[] = [];
  for (const item of parsedRows) {
    if (skippedOrderRowSet.has(item.row as object)) continue;
    const existingIdx = existingIdxMap.get(item.extId);
    const parentIdx = !existingIdx && item.parentId && item.parentId !== item.extId ? existingIdxMap.get(item.parentId) : undefined;
    const checkIdx = existingIdx ?? parentIdx;
    if (checkIdx && classifyExternalOrderIndex(checkIdx).kind === "resale_dedup" && (!checkIdx.resaleExpectedSkuCode || !checkIdx.resaleExpectedQty)) {
      resaleFallbackPkgIds.push(checkIdx.packageId);
    }
  }
  const resaleFallbackPkgMap = resaleFallbackPkgIds.length > 0
    ? await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, resaleFallbackPkgIds)
    : new Map<string, OrderPackageDoc>();
  let newOrderCount = 0, mergedIntoExistingPkgCount = 0, logisticsUpdatesCount = 0;
  const newRowMergeEntries: Array<{ mergeKey: string; hasParent: boolean }> = [];
  const ambiguousOrderIndices: Array<{ readonly doc: ExternalOrderIndexDoc; readonly reason: string }> = [], ambiguousOrderExtIds = new Set<string>();
  const pushSkipped = (item: { extId: string; parentId?: string }, reason: string) =>
    skippedOrderErrors.push({ externalOrderId: item.extId, ...(item.parentId ? { parentExternalOrderId: item.parentId } : {}), reason });
  for (const item of parsedRows) {
    if (skippedOrderRowSet.has(item.row as object)) continue;
    const existingIdx = existingIdxMap.get(item.extId);
    if (existingIdx) {
      const cls = classifyExternalOrderIndex(existingIdx);
      if (cls.kind === "ambiguous") {
        ambiguousOrderIndices.push({ doc: existingIdx, reason: cls.reason });
        ambiguousOrderExtIds.add(item.extId);
        pushSkipped(item, `外部单号索引字段冲突或归属不明（${cls.reason}），已隔离待人工核查`);
      } else if (cls.kind === "resale_dedup") {
        const match = checkResaleDedupRowMatch(existingIdx, { skuCode: item.skuCode, qty: item.row.qty }, resaleFallbackPkgMap.get(existingIdx.packageId));
        if (!match.matched) {
          skippedOrderRowSet.add(item.row as object);
          resaleConflictErrors.push(buildResaleConflictError({ externalOrderId: item.extId, parentExternalOrderId: item.parentId, actualSkuCode: item.skuCode, actualQty: item.row.qty }, match));
        }
      } else if (cls.kind === "fulfillment" && (safeTrimStr(item.row.trackingNo) || item.row.pickedUpAtMs || item.row.signedAtMs)) {
        logisticsUpdatesCount++;
      }
      continue;
    }
    const parentIdx = item.parentId && item.parentId !== item.extId ? existingIdxMap.get(item.parentId) : undefined;
    if (parentIdx && classifyExternalOrderIndex(parentIdx).kind === "resale_dedup") {
      skippedOrderRowSet.add(item.row as object);
      resaleConflictErrors.push(buildParentResaleConflictError({ externalOrderId: item.extId, parentExternalOrderId: item.parentId!, actualSkuCode: item.skuCode, actualQty: item.row.qty }, parentIdx, resaleFallbackPkgMap.get(parentIdx.packageId)));
      continue;
    }
    if (item.parentId && poisonParentIds.has(item.parentId)) {
      skippedOrderRowSet.add(item.row as object);
      pushSkipped(item, `同父单 ${item.parentId} 含缺码或未上架款号，整父单隔离防拆包`);
      continue;
    }
    newOrderCount++;
    newRowMergeEntries.push({ mergeKey: buildCustomerMergeKey(item.row), hasParent: Boolean(item.parentId) });
  }
  const confirmingByMergeKey = new Map<string, OrderPackageDoc[]>();
  if (newRowMergeEntries.length > 0) {
    for (const pkg of await findWhereChunked<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, "mergeKey", newRowMergeEntries.map((e) => e.mergeKey), { channel: "douyin_online", status: { $in: PACKAGE_STATUS_GROUPS.MERGEABLE_CONFIRMING } })) {
      if (pkg.mergeKey && (pkg.status === "confirming" || !pkg.assignedWeaverId)) pushToMapList(confirmingByMergeKey, pkg.mergeKey, pkg);
    }
    for (const { mergeKey, hasParent } of newRowMergeEntries) {
      if (hasParent && confirmingByMergeKey.has(mergeKey)) mergedIntoExistingPkgCount++;
    }
  }
  return {
    preview: {
      valid: blockingErrors.length === 0, blockingErrors, newOrderCount, mergedIntoExistingPkgCount, refundSignalsCount: refundRows?.length ?? 0, logisticsUpdatesCount,
      skippedOrderErrors,
      resaleConflictErrors,
    },
    styleMap, existingIdxMap, confirmingByMergeKey, skippedOrderRowSet, ambiguousOrderIndices, ambiguousOrderExtIds,
  };
}
export async function previewDouyinImport(
  db: DbAdapter, params: { orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean },
): Promise<DouyinImportPreview> { return (await validateAndPreloadDouyinImport(db, params)).preview; }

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
  skippedOrderErrors: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }>;
  resaleConflictErrors: DouyinResaleConflictError[];
}> {
  const { preview, styleMap, existingIdxMap, confirmingByMergeKey, skippedOrderRowSet, ambiguousOrderIndices, ambiguousOrderExtIds } = await validateAndPreloadDouyinImport(db, params);
  if (!preview.valid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, preview.blockingErrors.join("；"), { errors: preview.blockingErrors });
  const now = params.nowUtcMs ?? Date.now();
  const alertAdmin = (id: string, type: "after_sale" | "order_issue", relatedId: string, content: string) =>
    ensureCriticalAlertTicket(db, { _id: id, userId: "admin", role: "admin", type, relatedId, nowUtcMs: now, content });
  const maxMin = params.maxSingleCustomerMin ?? await resolvePoolMergeMin(db, now, DEFAULT_MAX_SINGLE_CUSTOMER_MIN, params.doudianShopId);
  const faultTracker = new BatchSystemicFaultTracker();
  const quarantinedOrderErrors: Array<{ externalOrderId: string; parentExternalOrderId?: string; reason: string }> = [];
  const txResaleConflictErrors: DouyinResaleConflictError[] = [];
  let createdPackages = 0, mergedOrders = 0, cancelledPreMake = 0, cancelledInMake = 0;
  let earlyRefundChoiceQueued = 0, heldForRiskReview = 0, pendingReviewHeld = 0, autoUnfrozenCount = 0;
  const logCounts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 };
  const needsAdminRefundExternalIds: string[] = [], cancelPickupPendingPackageIds: string[] = [], inTransitInterceptPackageIds: string[] = [], signedReturnPendingPackageIds: string[] = [];
  const refundRows = params.refundRows ?? [];
  const refundResolved = await resolveDouyinExternalOrderIndices(db, collectDouyinLookupIds(refundRows), existingIdxMap);
  const allAmbiguousIndices: Array<{ readonly doc: ExternalOrderIndexDoc; readonly reason: string }> = [
    ...ambiguousOrderIndices, ...refundResolved.ambiguous.values(),
  ];
  const isIsolatedRefundId = (id: string) => Boolean(id && (refundResolved.resaleIds.has(id) || refundResolved.ambiguous.has(id)));
  const unmatchedConfirmedSynthByParent = new Map<string, Set<string>>();
  const activeRefundChildIds = new Set<string>(), activeRefundParentIds = new Set<string>(), anyActiveRefundParentIds = new Set<string>(), activeRefundPkgIds = new Set<string>();
  for (const r of refundRows) {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    if (!rid || isIsolatedRefundId(rid)) continue;
    const res = resolveRefundTarget(refundResolved, r.externalOrderId, r.parentExternalOrderId);
    if (r.stage !== "pending_review" && res.kind === "ambiguous_synthetic_partial") addToMapSet(unmatchedConfirmedSynthByParent, res.parentId, rid);
    activeRefundChildIds.add(rid);
    if (rpid) {
      anyActiveRefundParentIds.add(rpid);
      if (rid === rpid) activeRefundParentIds.add(rpid);
    }
    for (const matched of res.docs) {
      activeRefundChildIds.add(extractDouyinExternalOrderId(matched));
      const matchedParent = safeTrimStr(matched.parentExternalOrderId);
      if (matchedParent) anyActiveRefundParentIds.add(matchedParent);
      if (matched.packageId) activeRefundPkgIds.add(matched.packageId);
    }
  }
  const isProtectedActiveRefundId = (id: string): boolean => activeRefundChildIds.has(id) || activeRefundParentIds.has(id);
  const closedEntriesInput: ParsedClosedRefundEntry[] = [], seenClosedEntryKey = new Set<string>();
  for (const entry of params.closedRefundEntries ?? []) {
    const extId = safeTrimStr(entry?.externalOrderId), parentId = safeTrimStr(entry?.parentExternalOrderId) || undefined;
    const dedupeKey = `${extId}::${parentId ?? ""}`;
    if (!extId || isProtectedActiveRefundId(extId) || seenClosedEntryKey.has(dedupeKey)) continue;
    seenClosedEntryKey.add(dedupeKey);
    closedEntriesInput.push({ externalOrderId: extId, ...(parentId ? { parentExternalOrderId: parentId } : {}) });
  }
  for (const rawId of params.closedRefundExternalIds ?? []) {
    const extId = safeTrimStr(rawId);
    if (!extId || isProtectedActiveRefundId(extId) || closedEntriesInput.some((e) => e.externalOrderId === extId)) continue;
    closedEntriesInput.push({ externalOrderId: extId });
  }
  if (closedEntriesInput.length > 0) {
    const closedResolved = await resolveDouyinExternalOrderIndices(db, collectDouyinLookupIds(closedEntriesInput)), closedByPkg = new Map<string, Set<string>>();
    allAmbiguousIndices.push(...closedResolved.ambiguous.values());
    for (const entry of closedEntriesInput) {
      const resolved = resolveRefundTarget(closedResolved, entry.externalOrderId, entry.parentExternalOrderId);
      if (resolved.kind === "ambiguous_synthetic_partial") {
        if (!anyActiveRefundParentIds.has(resolved.parentId)) {
          for (const idx of resolved.docs) {
            const childExtId = extractDouyinExternalOrderId(idx);
            if (idx.packageId && !isProtectedActiveRefundId(childExtId)) addToMapSet(closedByPkg, idx.packageId, childExtId);
          }
        }
        continue;
      }
      for (const idx of resolved.docs) {
        const childExtId = extractDouyinExternalOrderId(idx), idxParentId = safeTrimStr(idx.parentExternalOrderId);
        if (entry.parentExternalOrderId && entry.externalOrderId !== entry.parentExternalOrderId && childExtId !== entry.externalOrderId) continue;
        if (!idx.packageId || isProtectedActiveRefundId(childExtId) || (idxParentId && anyActiveRefundParentIds.has(idxParentId))) continue;
        addToMapSet(closedByPkg, idx.packageId, entry.externalOrderId);
        addToMapSet(closedByPkg, idx.packageId, childExtId);
      }
    }
    for (const [pkgId, closedSet] of closedByPkg.entries()) {
      const pkgHasOtherActiveRefund = activeRefundPkgIds.has(pkgId);
      const canCloseOnPkg = (cur: OrderPackageDoc, id: string, st: string): boolean =>
        closedSet.has(id) && !isProtectedActiveRefundId(id) && (st === "pending_review" || (cur.status === "signed" && cur.aftersaleState === "signed_return_pending" && st === "confirmed"));
      const unfreezeStep = await runQuarantinedEntityStep({
        db, service: "douyin_csv", operation: "unfreeze_closed_refund", entityId: pkgId, packageId: pkgId, nowUtcMs: now, tracker: faultTracker,
        onHoldPackage: (reason) => tryHoldUnpickedPackageForQuarantine(db, pkgId, reason, now),
      }, () => db.transaction(async (tx) => {
        const shipStatus = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId)))?.status;
        const buildClosedAftersalePatch = (cur: OrderPackageDoc, note?: string) =>
          buildNormalizedPackageAftersalePatch({
            pkg: cur, mutateMap: (m) => { for (const id of Object.keys(m)) if (canCloseOnPkg(cur, id, m[id]!)) delete m[id]; },
            shipStatus, now, ...(note ? { note } : {}),
          });
        const upd = await atomicSpecValidatedTransition(
          tx, COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgId),
          (cur) => {
            if (!cur.aftersaleState || !CLOSED_AFTERSALE_UNFREEZE_STATES.has(cur.aftersaleState) || TERMINAL_CANCELLED_OR_RETURNED_STATUSES.has(cur.status)) return false;
            const allowConfirmed = cur.status === "signed" && cur.aftersaleState === "signed_return_pending";
            const mapEntries = cur.orderAftersaleMap ? Object.entries(cur.orderAftersaleMap) : [];
            const hasMatchingPending = mapEntries.length > 0
              ? mapEntries.some(([id, st]) => canCloseOnPkg(cur, id, st))
              : (cur.aftersaleOrderIds ?? []).some((id) => closedSet.has(id) && !isProtectedActiveRefundId(id) && (allowConfirmed || !(cur.confirmedRefundOrderIds ?? []).includes(id)));
            return hasMatchingPending && (!pkgHasOtherActiveRefund || Boolean(buildClosedAftersalePatch(cur).aftersaleState));
          },
          (cur) => {
            const allowConfirmed = cur.status === "signed" && cur.aftersaleState === "signed_return_pending";
            const normalized = buildClosedAftersalePatch(cur, allowConfirmed ? "抖店退货/仲裁已关闭，已自动解冻恢复 D+7 结算" : "买家已撤销抖店退款申请，已自动解冻恢复履约");
            const shouldAutoRestoreAwaitingSeal =
              cur.status === "manual_hold" && !normalized.aftersaleState && cur.preHoldStatus === "awaiting_seal" && !cur.pendingRiskHoldReason && Boolean(cur.assignedWeaverId) &&
              (!shipStatus || shipStatus === "cancelled" || shipStatus === "awaiting_seal" || shipStatus === "ready_to_ship") && canTransition(ORDER_PACKAGE_STATUS_SPEC, cur.status, "awaiting_seal");
            return {
              ...cur, ...normalized,
              ...(cur.status === "making" && !normalized.aftersaleState ? { lastProgressAt: now, stallPromptedAt: undefined } : {}),
              ...(shouldAutoRestoreAwaitingSeal ? { status: "awaiting_seal" as const, preHoldStatus: undefined } : {}),
              version: cur.version + 1, updatedAt: now,
            };
          },
        );
        return Boolean(upd.updated && !upd.doc?.aftersaleState);
      }));
      if (unfreezeStep.status === "ok" && unfreezeStep.value) autoUnfrozenCount++;
    }
  }
  const refundTargetEntries: Array<{ ref: DouyinRefundCsvRow; requestedExtId: string; preIdx: ExternalOrderIndexDoc; childExtId: string }> = [];
  const ambiguousSynthRefundByPkg = new Map<string, { ref: DouyinRefundCsvRow; requestedExtId: string; parentId: string; synthExtIds: Set<string> }>();
  for (const ref of refundRows) {
    const requestedExtId = ref.externalOrderId.trim();
    const res = resolveRefundTarget(refundResolved, ref.externalOrderId, ref.parentExternalOrderId);
    if (res.kind === "ambiguous_synthetic_partial" && ref.stage !== "pending_review") {
      const confirmedCountForParent = unmatchedConfirmedSynthByParent.get(res.parentId)?.size ?? 0;
      const maxSlotNo = res.docs.reduce((mx, d) => Math.max(mx, extractSynthSlotNo(extractDouyinExternalOrderId(d), res.parentId)), 0);
      if (confirmedCountForParent < Math.max(2, res.docs.length, maxSlotNo)) {
        for (const doc of res.docs) {
          if (!doc.packageId) continue;
          const entry = ambiguousSynthRefundByPkg.get(doc.packageId) ?? { ref, requestedExtId, parentId: res.parentId, synthExtIds: new Set<string>() };
          entry.synthExtIds.add(extractDouyinExternalOrderId(doc));
          ambiguousSynthRefundByPkg.set(doc.packageId, entry);
        }
        continue;
      }
    }
    for (const preIdx of res.docs) refundTargetEntries.push({ ref, requestedExtId, preIdx, childExtId: extractDouyinExternalOrderId(preIdx) });
  }
  for (const [pkgId, ambig] of ambiguousSynthRefundByPkg.entries()) {
    const synthIds = [...ambig.synthExtIds], cleanReason = safeTrimStr(ambig.ref.reason) || undefined;
    const ambigOutcome = await db.transaction(async (tx): Promise<{ held: boolean; pkgStatus?: OrderPackageDoc["status"]; weaverId?: OrderPackageDoc["assignedWeaverId"]; cancelPickup?: boolean; needsAdmin?: boolean }> => {
      const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgId));
      if (!pkg || TERMINAL_CANCELLED_OR_RETURNED_STATUSES.has(pkg.status)) return { held: false };
      if (pkg.status === "settled_ready" || pkg.status === "settled" || pkg.status === "lost_compensated") return { held: true, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId, needsAdmin: true };
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
      const note = `多SKU合成子单局部退单待核对（真实退单 ${ambig.requestedExtId}，父单 ${ambig.parentId}）${cleanReason ? `：${cleanReason}` : ""}，已冻结防错发与防误杀`;
      const isShippedOrSigned = pkg.status === "shipped" || pkg.status === "signed";
      const isPickupScheduled = !isShippedOrSigned && (pkg.status === "ready_to_ship" || pkg.status === "manual_hold") && sh?.status === "pickup_scheduled";
      const afterPatch = buildNormalizedPackageAftersalePatch({
        pkg, mutateMap: (m) => { for (const id of synthIds) m[id] = isShippedOrSigned ? "confirmed" : "pending_review"; },
        ...(isShippedOrSigned ? {} : { forcedState: isPickupScheduled ? ("cancel_pickup_pending" as const) : ("pending_review" as const) }),
        shipStatus: sh?.status, now, note,
      });
      if (!isShippedOrSigned && !isPickupScheduled && (pkg.status === "confirming" || pkg.status === "waiting_dispatch" || pkg.status === "offered") && canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")) {
        const rev = await reversePackageInTx(tx, pkg, {
          toStatus: "manual_hold", patch: afterPatch, ...(pkg.status === "offered" ? { revokeOffer: {}, releaseStock: true } : {}), nowUtcMs: now,
        });
        return rev.moved ? { held: true, pkgStatus: "manual_hold", weaverId: pkg.assignedWeaverId } : { held: false };
      }
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, afterPatch, now, `包裹售后状态并发冲突 (${pkg._id})`);
      return { held: true, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId, ...(isPickupScheduled ? { cancelPickup: true } : {}), ...(isShippedOrSigned ? { needsAdmin: true } : {}) };
    });
    if (ambigOutcome.held) {
      if (!ambigOutcome.needsAdmin) pendingReviewHeld++;
      if (ambigOutcome.pkgStatus === "manual_hold") heldForRiskReview++;
      if (ambigOutcome.pkgStatus === "making" && ambigOutcome.weaverId) await compactWeaverQueue(db, ambigOutcome.weaverId, now);
      if (ambigOutcome.cancelPickup) cancelPickupPendingPackageIds.push(pkgId);
      if (ambigOutcome.needsAdmin) {
        needsAdminRefundExternalIds.push(ambig.requestedExtId);
        if (ambigOutcome.pkgStatus === "shipped") inTransitInterceptPackageIds.push(pkgId);
        else if (ambigOutcome.pkgStatus === "signed") signedReturnPendingPackageIds.push(pkgId);
      }
      await alertAdmin(
        `tkt_dy_ambig_synth_ref_${pkgId}`, "after_sale", pkgId,
        `多SKU合成子单局部退单歧义冻结（包裹 ${pkgId}，父单 ${ambig.parentId}，真实退单号 ${ambig.requestedExtId}，涉及合成槽位 ${synthIds.join("/")}）：已暂停自动派单/发件且保留未退商品，请运营核对后拆单或收口`,
      );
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
    if (missingSkus.length > 0) for (const [k, v] of (await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, missingSkus.map((s) => asSkuCode(s)))).entries()) refundStyleMap.set(k, v);
  }
  const isRestockableItem = (it: PackageItemSnapshot) => isRestockablePackageItem(it, refundStyleMap.get(it.skuCode));
  for (const { ref, requestedExtId, preIdx, childExtId } of refundTargetEntries) {
    const preOpenRevIds = openReviewsByPkg.get(preIdx.packageId) ?? [];
    const cleanRetTrack = safeTrimStr(ref.returnTrackingNo) || undefined, cleanReason = safeTrimStr(ref.reason) || undefined;
    const refundStep = await runQuarantinedEntityStep({
      db, service: "douyin_csv", operation: "apply_refund_row", entityId: childExtId, packageId: preIdx.packageId, nowUtcMs: now, tracker: faultTracker,
      onHoldPackage: (reason) => tryHoldUnpickedPackageForQuarantine(db, preIdx.packageId, reason, now),
    }, () => db.transaction(async (tx): Promise<{
      kind: "none" | "pre" | "post" | "early_choice" | "pending_hold" | "cancel_pickup" | "needs_admin";
      compactWeaverId?: string; pkgId?: string; pkgStatus?: OrderPackageDoc["status"]; weaverId?: OrderPackageDoc["assignedWeaverId"]; splitSealedHoldPkgId?: string;
    }> => {
      const idx = await getExternalOrderIndex(tx, childExtId, "fulfillment");
      const ord = idx ? await tx.get<OrderDoc>(COLLECTIONS.ORDERS, idx.orderId) : null;
      if (!idx || ord?.status === "refunded") return { kind: "none" };
      const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
      if (!pkg || TERMINAL_CANCELLED_OR_RETURNED_STATUSES.has(pkg.status)) return { kind: "none" };
      const mergedAftersaleOrders = [...new Set([...(pkg.aftersaleOrderIds ?? []), childExtId])];
      if (POST_PICKUP_PACKAGE_STATUSES.has(pkg.status)) {
        const nextState = pkg.status === "shipped" ? "in_transit_intercept" : pkg.status === "signed" ? "signed_return_pending" : pkg.aftersaleState;
        if (nextState) {
          const targetStage: "pending_review" | "confirmed" = ref.stage === "pending_review" ? "pending_review" : "confirmed";
          const curStage = pkg.orderAftersaleMap?.[childExtId];
          if (pkg.aftersaleState !== nextState || curStage !== targetStage || (cleanRetTrack && pkg.aftersaleReturnTrackingNo !== cleanRetTrack) || mergedAftersaleOrders.length !== (pkg.aftersaleOrderIds?.length ?? 0)) {
            const afterPatch = buildNormalizedPackageAftersalePatch({ pkg, mutateMap: (m) => { m[childExtId] = targetStage; }, forcedState: nextState, now, note: cleanReason });
            await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { ...afterPatch, ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}) }, now, "包裹售后状态并发冲突");
          }
        }
        return { kind: "needs_admin", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
      }
      if (ref.stage === "pending_review") {
        const alreadyPending = Boolean(pkg.orderAftersaleMap ? pkg.orderAftersaleMap[childExtId] === "pending_review" : (pkg.pendingAftersaleOrderIds ?? []).includes(childExtId));
        const isCancelPending = pkg.aftersaleState === "cancel_pickup_pending";
        if ((isCancelPending && alreadyPending) || (pkg.aftersaleState === "pending_review" && alreadyPending && (pkg.aftersaleOrderIds ?? []).includes(childExtId))) return { kind: "none" };
        const afterPatch = buildNormalizedPackageAftersalePatch({
          pkg, mutateMap: (m) => { if (!isCancelPending || m[childExtId] !== "confirmed") m[childExtId] = "pending_review"; },
          forcedState: isCancelPending ? "cancel_pickup_pending" : "pending_review", now,
          note: isCancelPending ? (pkg.aftersaleNote || cleanReason || "同包其他子单存在待审核退款") : (cleanReason || "抖店买家申请退款（待商家审核，已冻结发件/派单）"),
        });
        const ok = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, afterPatch, now, isCancelPending ? undefined : (cur) => cur.aftersaleState !== "cancel_pickup_pending").then((r) => r.updated);
        return ok ? { kind: "pending_hold", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId } : { kind: "none" };
      }
      if (pkg.status === "ready_to_ship" || pkg.status === "manual_hold") {
        const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
        if (sh?.status === "pickup_scheduled") {
          const alreadyConfirmed = Boolean(pkg.orderAftersaleMap ? pkg.orderAftersaleMap[childExtId] === "confirmed" : (pkg.confirmedRefundOrderIds ?? []).includes(childExtId));
          if (pkg.aftersaleState === "cancel_pickup_pending" && alreadyConfirmed) return { kind: "none" };
          const afterPatch = buildNormalizedPackageAftersalePatch({
            pkg, mutateMap: (m) => { m[childExtId] = "confirmed"; }, forcedState: "cancel_pickup_pending", shipStatus: sh.status, now,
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
        const { nextItems, detachedItems } = detachOrderFromItems(pkg.itemsSnapshot, ord.skuCode, ord.qty);
        const breaksSealedBag = pkg.status === "ready_to_ship" || Boolean(pkg.bagQrCode);
        const nextOrderIds = pkg.orderIds.filter((id) => id !== ord._id);
        const nextExtIds = pkg.externalOrderIds.filter((id) => id !== childExtId);
        const survivingKeys = new Set([...nextOrderIds, ...nextExtIds]);
        const normalizedAftersale = buildNormalizedPackageAftersalePatch({
          pkg, mutateMap: (m) => { delete m[childExtId]; delete m[requestedExtId]; delete m[ord._id]; }, survivingKeys, now,
        });
        const splitPendingQc = !isPreMake && Boolean(pkg.assignedWeaverId) && !passedQc && detachedItems.some(isRestockableItem);
        const splitRes = await splitPackageForPartialReturnTx(tx, pkg, {
          returnedOrderIds: [ord._id], survivingOrderIds: nextOrderIds, returnedExternalIds: [childExtId], survivingExternalIds: nextExtIds, returnedItems: detachedItems, survivingItems: nextItems,
        }, {
          splitStatus: isPreMake ? "cancelled_full" : "cancelled_made", ...(breaksSealedBag ? { survivingStatus: "manual_hold" as const } : {}),
          survivingPatch: { ...(breaksSealedBag ? { bagQrCode: undefined, ...(pkg.assignedWeaverId ? { preHoldStatus: "awaiting_seal" as const } : {}) } : {}), ...normalizedAftersale },
          ...(splitPendingQc ? { splitPendingStockQcAt: now } : {}), cancelShipmentAndSticker: breaksSealedBag, releaseDetachedStock: isPreMake, markDetachedOrdersRefunded: true, nowUtcMs: now,
        });
        if (!splitRes.split || !splitRes.splitPkg) return { kind: "none" };
        if (!isPreMake && pkg.assignedWeaverId && passedQc) await restockFilteredItemsTx(tx, splitRes.splitPkg, isRestockableItem, now);
        return { kind: isPreMake ? "pre" : "post", weaverId: pkg.assignedWeaverId, ...(breaksSealedBag ? { splitSealedHoldPkgId: pkg._id } : {}) };
      }
      const needsKeptStockQc = !isPreMake && Boolean(pkg.assignedWeaverId) && !passedQc && pkg.itemsSnapshot.some(isRestockableItem);
      const rev = await reversePackageInTx(tx, pkg, {
        toStatus: isPreMake ? "cancelled_full" : "cancelled_made", ...(needsKeptStockQc ? { patch: { pendingStockQcAt: now } } : {}),
        ...(isPreMake && (pkg.status === "offered" || pkg.status === "manual_hold") && pkg.attemptCount > 0 ? { revokeOffer: { includeAccepted: pkg.status === "manual_hold" } } : {}),
        releaseStock: isPreMake, cancelShipmentAndSticker: !isPreMake,
        ...(!isPreMake && pkg.status === "photo_review" && preOpenRevIds.length > 0 ? { closeQcReviews: { reviewIds: preOpenRevIds, decidedBy: "system_douyin_refund", rejectReason: "抖店退单取消" } } : {}),
        ...(ord ? { refundOrderIds: [ord._id] } : {}), nowUtcMs: now,
      });
      if (!rev.moved) return { kind: "none" };
      if (!isPreMake && pkg.assignedWeaverId && passedQc) await restockFilteredItemsTx(tx, pkg, isRestockableItem, now);
      return { kind: isPreMake ? "pre" : "post", compactWeaverId: isPreMake ? undefined : pkg.assignedWeaverId };
    }));
      if (refundStep.status !== "ok") {
        if (refundStep.status === "quarantined") {
          const rMsg = refundStep.error instanceof Error ? refundStep.error.message : String(refundStep.error);
          quarantinedOrderErrors.push({ externalOrderId: childExtId, reason: `退单单单隔离(${refundStep.dlqId}): ${rMsg.slice(0, 180)}` });
        }
        continue;
      }
      const refundOutcome = refundStep.value;
      let compactWeaverId: string | undefined;
      if (refundOutcome.kind === "pre") cancelledPreMake++;
      else if (refundOutcome.kind === "early_choice") { earlyRefundChoiceQueued++; compactWeaverId = refundOutcome.weaverId; }
      else if (refundOutcome.kind === "pending_hold") { pendingReviewHeld++; if (refundOutcome.pkgStatus === "making") compactWeaverId = refundOutcome.weaverId; }
      else if (refundOutcome.kind === "cancel_pickup" && refundOutcome.pkgId) cancelPickupPendingPackageIds.push(refundOutcome.pkgId);
      else if (refundOutcome.kind === "post") {
        cancelledInMake++; compactWeaverId = refundOutcome.compactWeaverId;
        if (refundOutcome.splitSealedHoldPkgId) {
          await alertAdmin(
            `tkt_dy_split_seal_hold_${refundOutcome.splitSealedHoldPkgId}_${childExtId}`, "after_sale", refundOutcome.splitSealedHoldPkgId,
            `合包局部退单（退单 ${childExtId}）拆除了已封袋包裹 ${refundOutcome.splitSealedHoldPkgId}，剩余未退商品已挂起为 manual_hold 并作废原封袋码，请通知织女拆袋重新贴码后放行`,
          );
        }
      } else if (refundOutcome.kind === "needs_admin") {
        needsAdminRefundExternalIds.push(childExtId);
        if (refundOutcome.pkgId && refundOutcome.pkgStatus === "shipped") inTransitInterceptPackageIds.push(refundOutcome.pkgId);
        else if (refundOutcome.pkgId && refundOutcome.pkgStatus === "signed") signedReturnPendingPackageIds.push(refundOutcome.pkgId);
        await alertAdmin(
          `tkt_dy_postship_ref_${childExtId}`, "after_sale", refundOutcome.pkgId ?? childExtId,
          `抖店已发/已签收订单退单预警（订单 ${childExtId}，包裹 ${refundOutcome.pkgId ?? "未知"} 当前状态 ${refundOutcome.pkgStatus ?? "未知"}，请运营跟进退货站点或售后处理）`,
        );
      }
      if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  }
  const batchOrderExtIds = new Set(params.orderRows.map((o) => o.externalOrderId.trim()).filter(Boolean));
  const synthSlotIdsByParent = new Map<string, Set<string>>();
  const maxSynthSlotNoByParent = new Map<string, number>();
  const recordSynthSlot = (pid: string, cid: string) => {
    addToMapSet(synthSlotIdsByParent, pid, cid);
    const slotNo = extractSynthSlotNo(cid, pid);
    if (slotNo > (maxSynthSlotNoByParent.get(pid) ?? 0)) maxSynthSlotNoByParent.set(pid, slotNo);
  };
  for (const o of params.orderRows) {
    const cid = safeTrimStr(o.externalOrderId), pid = safeTrimStr(o.parentExternalOrderId);
    if (pid && isSyntheticChildOfParent(cid, pid)) recordSynthSlot(pid, cid);
  }
  if (synthSlotIdsByParent.size > 0) {
    const dbSiblingIndices = await findExternalOrderIndicesByParent(db, [...synthSlotIdsByParent.keys()]);
    for (const idx of dbSiblingIndices) {
      const pid = safeTrimStr(idx.parentExternalOrderId);
      const cid = extractDouyinExternalOrderId(idx);
      if (pid && isSyntheticChildOfParent(cid, pid)) recordSynthSlot(pid, cid);
    }
  }
  const refundedExtIds = new Set<string>(), refundedParentIds = new Set<string>(), fallbackRefundedParentIds = new Set<string>();
  const unmatchedConfirmedChildIdsByParent = new Map<string, Set<string>>();
  const unmatchedConfirmedRowByParent = new Map<string, DouyinRefundCsvRow>();
  const pendingReviewByExt = new Map<string, DouyinRefundCsvRow>(), pendingReviewByParent = new Map<string, DouyinRefundCsvRow>(), fallbackPendingByParent = new Map<string, DouyinRefundCsvRow>();
  for (const r of refundRows) {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    if (!rid || isIsolatedRefundId(rid)) continue;
    const isUnmatchedChild = Boolean(rpid && rid !== rpid && !(refundResolved.byId.get(rid)?.length) && !batchOrderExtIds.has(rid));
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
  const existingPkgIdsToCheck = [...new Set(admittedOrderRows.map((r) => {
    const idx = existingIdxMap.get(r.externalOrderId.trim());
    return isFulfillmentExternalOrderIndex(idx) ? idx.packageId : undefined;
  }).filter((id): id is PackageId => Boolean(id)))];
  const [logisticsPkgCache, logisticsShipCache] = await Promise.all([
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, existingPkgIdsToCheck),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, existingPkgIdsToCheck.map((pid) => shipmentId(pid))),
  ]);
  const orderRowGroups = new Map<string, DouyinOrderCsvRow[]>();
  for (const r of admittedOrderRows) {
    const existingIdx = existingIdxMap.get(r.externalOrderId.trim());
    pushToMapList(orderRowGroups, existingIdx ? `pkg:${existingIdx.packageId}` : `mk:${buildCustomerMergeKey(r)}`, r);
  }
  const UNSHIPPED_UPDATE_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(NEAR_DUE_WATCHED);
  const PRE_MAKE_HOLD_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(["confirming", "waiting_dispatch", "offered"]);
  const MID_MAKE_DEFERRED_HOLD_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(["making", "photo_review", "awaiting_seal"]);
  const deferredCommitWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...orderRowGroups.values()], 16, async (groupRows) => {
    for (const r of groupRows) {
      const extId = r.externalOrderId.trim(), existingIdx = existingIdxMap.get(extId);
      if (existingIdx) {
        const liveDedup = await getExternalOrderIndex(db, extId, "dedup");
        if (!liveDedup) {
          if (classifyExternalOrderIndex(existingIdx).kind !== "resale_dedup") continue;
          const relStyle = styleMap.get(r.skuCode.trim());
          if (!relStyle || relStyle.status !== "active") {
            const pId = safeTrimStr(r.parentExternalOrderId) || undefined;
            quarantinedOrderErrors.push({ externalOrderId: extId, ...(pId ? { parentExternalOrderId: pId } : {}), reason: `未知或未上架的商家编码(款号)：${r.skuCode}` });
            continue;
          }
        } else {
          const liveCls = classifyExternalOrderIndex(liveDedup);
          if (liveCls.kind === "resale_dedup") {
            const retPkg = (!liveDedup.resaleExpectedSkuCode || !liveDedup.resaleExpectedQty)
              ? await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, liveDedup.packageId)
              : null;
            const match = checkResaleDedupRowMatch(liveDedup, { skuCode: safeTrimStr(r.skuCode), qty: r.qty }, retPkg);
            if (!match.matched) {
              txResaleConflictErrors.push(buildResaleConflictError({ externalOrderId: extId, parentExternalOrderId: safeTrimStr(r.parentExternalOrderId) || undefined, actualSkuCode: safeTrimStr(r.skuCode), actualQty: r.qty }, match));
            }
            continue;
          }
          if (liveCls.kind !== "fulfillment") continue;
          const liveIdx = liveDedup;
        if (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) {
          await syncDouyinPackageLogistics(db, logisticsPkgCache, liveIdx.packageId, r, now, logCounts, logisticsShipCache, deferredCommitWeaverStats);
        }
        const curPkg = logisticsPkgCache.get(liveIdx.packageId) ?? (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, liveIdx.packageId));
        if (curPkg && UNSHIPPED_UPDATE_STATUSES.has(curPkg.status) && curPkg.externalOrderIds.includes(extId)) {
          const nextProv = safeTrimStr(r.province), nextCity = safeTrimStr(r.city);
          const curProv = safeTrimStr(curPkg.buyerProvince), curCity = safeTrimStr(curPkg.buyerCity);
      const hasNextProv = !isAddressPlaceholder(nextProv), hasCurProv = !isAddressPlaceholder(curProv);
      const hasNextCity = !isAddressPlaceholder(nextCity), hasCurCity = !isAddressPlaceholder(curCity);
      const provBackfill = !hasCurProv && hasNextProv, cityBackfill = !hasCurCity && hasNextCity;
      const provChanged = hasNextProv && hasCurProv && normalizeProvinceBase(nextProv) !== normalizeProvinceBase(curProv);
      const cityChanged = hasNextCity && hasCurCity && nextCity !== curCity;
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
            const triggerRiskHold = addrChanged || nextPreAction === "hold_for_review";
            const curShipForHold = curPkg.status === "ready_to_ship"
              ? (logisticsShipCache.get(shipmentId(curPkg._id)) ?? (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(curPkg._id))))
              : null;
            const readyToShipCanHold = curPkg.status === "ready_to_ship" && (!curShipForHold || curShipForHold.status === "ready_to_ship" || curShipForHold.status === "awaiting_seal") && !curShipForHold?.trackingNo;
            const shouldHoldPreMake = triggerRiskHold && (PRE_MAKE_HOLD_STATUSES.has(curPkg.status) || readyToShipCanHold) && canTransition(ORDER_PACKAGE_STATUS_SPEC, curPkg.status, "manual_hold");
            const deferredRiskReason = triggerRiskHold && MID_MAKE_DEFERRED_HOLD_STATUSES.has(curPkg.status)
              ? `${addrChanged ? `在途改址至 ${nextProv || curPkg.buyerProvince}${nextCity || curPkg.buyerCity}` : "在途新增高危风险标签或备注"}${nextNote ? `（${nextNote}）` : ""}`
              : undefined;
            const rowAftersalePatch = rowAftersalePending
              ? buildNormalizedPackageAftersalePatch({
                  pkg: curPkg, mutateMap: (m) => { m[extId] = "pending_review"; }, forcedState: "pending_review", now,
                  note: "订单表检测到进行中售后，已冻结履约防错发",
                })
              : {};
            const rowTokens = buildDouyinBuyerAntiSelfTokens(r);
            const mergedAntiSelfTokens = rowTokens.length > 0 ? [...new Set([...(curPkg.buyerAntiSelfTokens ?? []), ...rowTokens])] : curPkg.buyerAntiSelfTokens;
            const metaPatch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">> = {
              ...(addrChanged || provBackfill ? { buyerProvince: nextProv || curPkg.buyerProvince } : {}),
              ...(addrChanged || cityBackfill ? { buyerCity: nextCity || curPkg.buyerCity } : {}),
              ...(mergedAntiSelfTokens?.length ? { buyerAntiSelfTokens: mergedAntiSelfTokens } : {}),
              ...(mergedTags.length > 0 ? { doudianRiskTags: mergedTags } : {}),
              ...(nextNote ? { buyerNote: nextNote } : {}),
              ...(deadlineChanged && nextDeadline ? { promisedShipDeadlineAt: nextDeadline, dueAt: Math.min(curPkg.dueAt ?? nextDeadline, nextDeadline) } : {}),
              ...(urgentUpgrade ? { dispatchableAt: Math.min(curPkg.dispatchableAt, now), regionProtectUntilAt: undefined } : {}),
              ...(deferredRiskReason ? { pendingRiskHoldReason: deferredRiskReason } : {}),
              ...rowAftersalePatch,
            };
            const updatedPkg = await db.transaction(async (tx): Promise<OrderPackageDoc | null> => {
              const txIdx = await getExternalOrderIndex(tx, extId, "fulfillment");
              if (!txIdx || txIdx.packageId !== curPkg._id) return null;
              const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, curPkg._id);
              if (!fresh || fresh.version !== curPkg.version || !fresh.externalOrderIds.includes(extId)) return null;
              if (shouldHoldPreMake && canTransition(ORDER_PACKAGE_STATUS_SPEC, fresh.status, "manual_hold")) {
                if (fresh.status === "ready_to_ship") {
                  const txShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
                  if (txShip && (txShip.status === "pickup_scheduled" || txShip.status === "in_transit" || txShip.status === "signed" || Boolean(txShip.trackingNo))) {
                    return (await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, metaPatch, now)).doc ?? null;
                  }
                }
                const rev = await reversePackageInTx(tx, fresh, {
                  toStatus: "manual_hold", patch: { ...metaPatch, preHoldStatus: fresh.status },
                  ...(fresh.status === "offered" ? { revokeOffer: {}, releaseStock: true } : {}), nowUtcMs: now,
                });
                return rev.moved ? rev.doc : null;
              }
              return (await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, metaPatch, now)).doc ?? null;
            });
            if (updatedPkg) {
              if (shouldHoldPreMake && updatedPkg.status === "manual_hold") heldForRiskReview++;
              logisticsPkgCache.set(liveIdx.packageId, updatedPkg);
              if (rowAftersalePending) {
                pendingReviewHeld++;
                if (updatedPkg.status === "making" && updatedPkg.assignedWeaverId) await compactWeaverQueue(db, updatedPkg.assignedWeaverId, now);
              }
              if (triggerRiskHold) {
                await alertAdmin(
                  `tkt_dy_updhold_${extId}`, "order_issue", updatedPkg._id,
                  `抖店在途订单发生变更（订单 ${extId}，状态 ${updatedPkg.status}）：${addrChanged ? `地址变更至 ${updatedPkg.buyerProvince}${updatedPkg.buyerCity}` : ""}${mergedTags.length ? ` 标签：${mergedTags.join("/")}` : ""}${nextNote ? ` 留言：${nextNote}` : ""}，请客服核实`,
                );
              }
            }
          }
        }
        continue;
        }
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
      const itemMin = style.standardMin * r.qty, snapItem = buildPackageItemSnapshot(style, r.qty, "made_to_order"), mergeKey = buildCustomerMergeKey(r), rowAntiSelfTokens = buildDouyinBuyerAntiSelfTokens(r);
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
      const mergeCandidateIds = isAlreadyRefunded || !sameParent
        ? [] : (confirmingByMergeKey.get(mergeKey) ?? []).filter((p) => canMergeIntoConfirming(p, now, itemMin, maxMin, rowShopId, rowEntityId, sameParent)).map((p) => p._id);
      const pendingAftersaleNote = pendingRefundRow
        ? (isAmbiguousSynthPartialRefund
            ? `多SKU合成子单局部退单待核对（真实退单 ${safeTrimStr(pendingRefundRow.externalOrderId)}，父单 ${cleanParentExtId}）：已人工挂起冻结防错发与防误杀`
            : (safeTrimStr(pendingRefundRow.reason) || "买家发起抖店退款待商家审核，已冻结派单"))
        : undefined;
      const rowStep = await runQuarantinedEntityStep({
        db, service: "douyin_csv", operation: "commit_order_row", entityId: extId, nowUtcMs: now, tracker: faultTracker,
        payload: cleanParentExtId ? { parentExternalOrderId: cleanParentExtId } : undefined,
      }, () => db.transaction(async (tx): Promise<{
        outcome: "skipped" | "resale_conflict" | "ambiguous" | "cancelled_pre" | "merged" | "created" | "held_risk";
        idxDoc?: ExternalOrderIndexDoc; pkgDoc?: OrderPackageDoc; overBudgetHold?: boolean; mergedHeldRisk?: boolean;
        resaleConflict?: DouyinResaleConflictError; ambiguousReason?: string;
      }> => {
        const inspectExistingTxIdx = async (idx: ExternalOrderIndexDoc) => {
          const cls = classifyExternalOrderIndex(idx);
          if (cls.kind === "resale_dedup") {
            const retPkg = (!idx.resaleExpectedSkuCode || !idx.resaleExpectedQty)
              ? await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId)
              : null;
            const match = checkResaleDedupRowMatch(idx, { skuCode: style._id, qty: r.qty }, retPkg);
            if (!match.matched) {
              return { outcome: "resale_conflict" as const, idxDoc: idx, resaleConflict: buildResaleConflictError({ externalOrderId: extId, parentExternalOrderId: cleanParentExtId, actualSkuCode: style._id, actualQty: r.qty }, match) };
            }
            return { outcome: "skipped" as const, idxDoc: idx };
          }
          if (cls.kind === "ambiguous") return { outcome: "ambiguous" as const, idxDoc: idx, ambiguousReason: cls.reason };
          return { outcome: "skipped" as const, idxDoc: idx };
        };
        const existingTxIdx = await getExternalOrderIndex(tx, extId, "dedup");
        if (existingTxIdx) return inspectExistingTxIdx(existingTxIdx);
        if (cleanParentExtId && cleanParentExtId !== extId) {
          const parentTxIdx = await getExternalOrderIndex(tx, cleanParentExtId, "dedup");
          if (parentTxIdx && classifyExternalOrderIndex(parentTxIdx).kind === "resale_dedup") {
            const retPkg = (!parentTxIdx.resaleExpectedSkuCode || !parentTxIdx.resaleExpectedQty)
              ? await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, parentTxIdx.packageId)
              : null;
            return {
              outcome: "resale_conflict",
              resaleConflict: buildParentResaleConflictError({ externalOrderId: extId, parentExternalOrderId: cleanParentExtId, actualSkuCode: style._id, actualQty: r.qty }, parentTxIdx, retPkg),
            };
          }
        }
        const ordId = newOrderId();
        const orderDoc: OrderDoc = {
          _id: ordId, channel: "douyin_online", ...(rowEntityId ? { legalEntityId: rowEntityId } : {}), doudianShopId: rowShopId, externalOrderId: extId,
          skuCode: style._id, qty: r.qty, totalPaidFen: asNonNegativeFen(r.paidFen) as Fen, buyerShipFeeFen: ZERO_FEN, status: isAlreadyRefunded ? "refunded" : "paid", paidAt: now, createdAt: now, updatedAt: now,
        };
        const buildFreshPkg = (status: "cancelled_full" | "confirming" | "manual_hold"): OrderPackageDoc => ({
          _id: newPackageId(), channel: "douyin_online", ...(rowEntityId ? { legalEntityId: rowEntityId } : {}), doudianShopId: rowShopId, poolTarget: "live",
          orderIds: [ordId], externalOrderIds: [extId], ...(rowAntiSelfTokens.length > 0 ? { buyerAntiSelfTokens: rowAntiSelfTokens } : {}), buyerProvince: safeTrimStr(r.province), buyerCity: safeTrimStr(r.city), mergeKey,
          itemsSnapshot: [snapItem], totalMin: itemMin, status, isReadyStockReuse: false, attemptCount: 0, reviewMode: "required", dispatchableAt: effectiveDispatchableAt,
          ...(promisedDeadline ? { promisedShipDeadlineAt: promisedDeadline } : {}), ...(cleanRiskTags?.length ? { doudianRiskTags: cleanRiskTags } : {}),
          ...(cleanBuyerNote ? { buyerNote: cleanBuyerNote } : {}), ...(regionProtectUntilAt ? { regionProtectUntilAt } : {}),
          ...((status === "confirming" || status === "manual_hold") && pendingRefundRow ? {
            aftersaleState: "pending_review" as const, orderAftersaleMap: { [extId]: "pending_review" as const },
            aftersaleOrderIds: [extId], pendingAftersaleOrderIds: [extId], aftersaleRequestedAt: now,
            ...(safeTrimStr(pendingRefundRow.returnTrackingNo) ? { aftersaleReturnTrackingNo: safeTrimStr(pendingRefundRow.returnTrackingNo) } : {}),
            aftersaleNote: pendingAftersaleNote,
          } : {}),
          dueAt: promisedDeadline ?? (now + 14 * DAY_MS), version: 1, updatedAt: now,
        });
        const needsRiskHold = isAmbiguousSynthPartialRefund || preAction === "hold_for_review";
        const newPkgStatus: "confirming" | "manual_hold" = (needsRiskHold || overBudgetSingle) ? "manual_hold" : "confirming";
        if (isAlreadyRefunded || (!sameParent && (needsRiskHold || Boolean(pendingRefundRow))) || mergeCandidateIds.length === 0) {
          const pkgDoc = buildFreshPkg(isAlreadyRefunded ? "cancelled_full" : newPkgStatus);
          const insIdx = await insertFulfillmentExternalOrderIndex(tx, { externalOrderId: extId, orderId: ordId, packageId: pkgDoc._id, parentExternalOrderId: cleanParentExtId, createdAt: now });
          if (!insIdx.inserted) {
            const raced = await getExternalOrderIndex(tx, extId, "dedup");
            return raced ? inspectExistingTxIdx(raced) : { outcome: "skipped" };
          }
          await Promise.all([tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc), tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc)]);
          return { outcome: isAlreadyRefunded ? "cancelled_pre" : needsRiskHold ? "held_risk" : "created", idxDoc: insIdx.doc, ...(isAlreadyRefunded ? {} : { pkgDoc }), overBudgetHold: !isAlreadyRefunded && overBudgetSingle };
        }
        const reservedIdx = await insertFulfillmentExternalOrderIndex(tx, { externalOrderId: extId, orderId: ordId, packageId: mergeCandidateIds[0]!, parentExternalOrderId: cleanParentExtId, createdAt: now });
        if (!reservedIdx.inserted) {
          const raced = await getExternalOrderIndex(tx, extId, "dedup");
          return raced ? inspectExistingTxIdx(raced) : { outcome: "skipped" };
        }
        await tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc);
        const linkIdx = async (packageId: PackageId) =>
          packageId === mergeCandidateIds[0]!
            ? reservedIdx.doc!
            : (await rebindFulfillmentExternalOrderIndexTx(tx, { externalOrderId: extId, packageId, requireExisting: true }))!;
        for (const candidateId of mergeCandidateIds) {
          let mergedOverBudget = false;
          const upd = await atomicSpecValidatedTransition(
            tx,
            COLLECTIONS.ORDER_PACKAGES, candidateId, (cur) => canMergeIntoConfirming(cur, now, itemMin, maxMin, rowShopId, rowEntityId, sameParent),
            (cur) => {
              const nextTotalMin = cur.totalMin + itemMin;
              mergedOverBudget = sameParent && nextTotalMin > maxMin;
              const nextStatus: OrderPackageDoc["status"] = (mergedOverBudget || needsRiskHold) ? "manual_hold" : cur.status;
              const mergedTags = cleanRiskTags?.length ? [...new Set([...(cur.doudianRiskTags ?? []), ...cleanRiskTags])] : cur.doudianRiskTags;
              const mergedNote = cleanBuyerNote ? (cur.buyerNote ? `${cur.buyerNote} / ${cleanBuyerNote}` : cleanBuyerNote) : cur.buyerNote;
              const pendingPatch = pendingRefundRow
                ? buildNormalizedPackageAftersalePatch({
                    pkg: cur, mutateMap: (m) => { m[extId] = "pending_review"; },
                    survivingKeys: new Set([...cur.orderIds, ordId, ...cur.externalOrderIds, extId]),
                    forcedState: "pending_review", now, note: pendingAftersaleNote,
                  })
                : {};
              return {
                ...cur, status: nextStatus, orderIds: [...cur.orderIds, ordId], externalOrderIds: [...cur.externalOrderIds, extId], itemsSnapshot: [...cur.itemsSnapshot, snapItem], totalMin: nextTotalMin,
                ...(rowAntiSelfTokens.length > 0 ? { buyerAntiSelfTokens: [...new Set([...(cur.buyerAntiSelfTokens ?? []), ...rowAntiSelfTokens])] } : {}),
                dispatchableAt: Math.max(cur.dispatchableAt, effectiveDispatchableAt),
                ...(preAction !== "dispatch_now" ? { regionProtectUntilAt: undefined } : {}),
                ...(mergedTags?.length ? { doudianRiskTags: mergedTags } : {}), ...(mergedNote ? { buyerNote: mergedNote } : {}),
                ...(promisedDeadline && (!cur.promisedShipDeadlineAt || promisedDeadline < cur.promisedShipDeadlineAt) ? { promisedShipDeadlineAt: promisedDeadline, dueAt: promisedDeadline } : {}),
                ...pendingPatch,
                ...(pendingRefundRow && safeTrimStr(pendingRefundRow.returnTrackingNo) ? { aftersaleReturnTrackingNo: safeTrimStr(pendingRefundRow.returnTrackingNo) } : {}),
                version: cur.version + 1, updatedAt: now,
              };
            },
          );
          if (upd.updated && upd.doc) return { outcome: "merged", idxDoc: await linkIdx(candidateId), pkgDoc: upd.doc, overBudgetHold: mergedOverBudget, mergedHeldRisk: needsRiskHold };
        }
        const pkgDoc = buildFreshPkg(newPkgStatus);
        const [idxDoc] = await Promise.all([linkIdx(pkgDoc._id), tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc)]);
        return { outcome: needsRiskHold ? "held_risk" : "created", idxDoc, pkgDoc, overBudgetHold: overBudgetSingle };
      }));
      if (rowStep.status !== "ok") {
        if (rowStep.status === "quarantined") {
          const rMsg = rowStep.error instanceof Error ? rowStep.error.message : String(rowStep.error);
          quarantinedOrderErrors.push({
            externalOrderId: extId, ...(cleanParentExtId ? { parentExternalOrderId: cleanParentExtId } : {}),
            reason: `单单隔离(${rowStep.dlqId}): ${rMsg.slice(0, 180)}`,
          });
        }
        continue;
      }
      const rowResult = rowStep.value;
      if (rowResult.idxDoc) existingIdxMap.set(extId, rowResult.idxDoc);
      if (rowResult.outcome === "resale_conflict" && rowResult.resaleConflict) {
        txResaleConflictErrors.push(rowResult.resaleConflict);
        continue;
      }
      if (rowResult.outcome === "ambiguous" && rowResult.idxDoc) {
        const reason = rowResult.ambiguousReason ?? "字段冲突或归属不明";
        allAmbiguousIndices.push({ doc: rowResult.idxDoc, reason });
        quarantinedOrderErrors.push({
          externalOrderId: extId, ...(cleanParentExtId ? { parentExternalOrderId: cleanParentExtId } : {}),
          reason: `外部单号索引字段冲突或归属不明（${reason}），已隔离待人工核查`,
        });
        continue;
      }
      if (rowResult.pkgDoc && (!hasActiveAftersaleFreeze(rowResult.pkgDoc) || (sameParent && rowResult.pkgDoc.aftersaleState === "pending_review")) && (rowResult.pkgDoc.status === "confirming" || (sameParent && rowResult.pkgDoc.status === "manual_hold" && !rowResult.pkgDoc.assignedWeaverId))) {
        const bucket = confirmingByMergeKey.get(mergeKey) ?? confirmingByMergeKey.set(mergeKey, []).get(mergeKey)!;
        const pos = bucket.findIndex((p) => p._id === rowResult.pkgDoc!._id);
        if (pos >= 0) bucket[pos] = rowResult.pkgDoc; else bucket.push(rowResult.pkgDoc);
      }
      if (rowResult.outcome === "cancelled_pre") cancelledPreMake++;
      else if (rowResult.outcome === "merged") mergedOrders++;
      else if (rowResult.outcome === "created" || rowResult.outcome === "held_risk") createdPackages++;
      if (pendingRefundRow && (rowResult.outcome === "merged" || rowResult.outcome === "created" || rowResult.outcome === "held_risk")) pendingReviewHeld++;
      if ((rowResult.outcome === "held_risk" || (rowResult.outcome === "merged" && rowResult.mergedHeldRisk)) && rowResult.pkgDoc) {
        heldForRiskReview++;
        if (isAmbiguousSynthPartialRefund && cleanParentExtId && ambiguousSynthRefRow) {
          await alertAdmin(
            `tkt_dy_ambig_synth_ref_${rowResult.pkgDoc._id}`, "after_sale", rowResult.pkgDoc._id,
            `多SKU合成子单同批局部退单歧义挂起（包裹 ${rowResult.pkgDoc._id}，父单 ${cleanParentExtId}，合成槽位 ${extId}，真实退单号 ${safeTrimStr(ambiguousSynthRefRow.externalOrderId)}）：已冻结并保留未退商品，请运营核对`,
          );
        } else {
          await alertAdmin(
            `tkt_dy_prehold_${extId}`, "order_issue", rowResult.pkgDoc._id,
            `抖店新单前置风控挂起（订单 ${extId}）：${cleanBuyerNote ? `买家留言「${cleanBuyerNote}」` : ""}${cleanRiskTags?.length ? ` 标签：${cleanRiskTags.join("/")}` : ""}，请客服核实后再放行派单`,
          );
        }
      }
      if (rowResult.overBudgetHold && rowResult.pkgDoc && cleanParentExtId) {
        await alertAdmin(
          `tkt_dy_parent_overbudget_${cleanParentExtId}`, "order_issue", rowResult.pkgDoc._id,
          `抖店同父单超载挂起（父单 ${cleanParentExtId}，包裹 ${rowResult.pkgDoc._id}，总工时 ${rowResult.pkgDoc.totalMin} 分钟 > 上限 ${maxMin} 分钟，整包保留未拆单，请人工拆派或指派高产能织女）`,
        );
      }
    }
  });
  if (deferredCommitWeaverStats.length > 0) await applyShippedWeaverStatsBatch(db, deferredCommitWeaverStats);
  const targetImportShopId = params.doudianShopId?.trim() ? normalizeDoudianShopId(params.doudianShopId) : undefined;
  const matchesImportShop = (p: OrderPackageDoc) => !targetImportShopId || normalizeDoudianShopId(p.doudianShopId) === targetImportShopId;
  for (const p of await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", aftersaleState: "cancel_pickup_pending" }, matchesImportShop)) {
    if (p._id) cancelPickupPendingPackageIds.push(p._id);
  }
  const orphanScheduledShips = await db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { fulfillMode: "douyin_online", status: "pickup_scheduled" }, (s) => Boolean(s.trackingNo));
  if (orphanScheduledShips.length > 0) {
    const orphanPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, orphanScheduledShips.map((s) => s.packageId));
    for (const s of orphanScheduledShips) {
      const p = orphanPkgMap.get(s.packageId);
      if (p && p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made") && matchesImportShop(p)) {
        cancelPickupPendingPackageIds.push(p._id);
      }
    }
  }
  if (allAmbiguousIndices.length > 0) await reportAmbiguousExternalOrderIndices(db, allAmbiguousIndices, now, "douyin_csv_import");
  const poisonSkippedErrors = (preview.skippedOrderErrors ?? []).filter((e) => !ambiguousOrderExtIds.has(e.externalOrderId));
  if (poisonSkippedErrors.length > 0) {
    const byParent = new Map<string, typeof poisonSkippedErrors>();
    for (const errItem of poisonSkippedErrors) pushToMapList(byParent, errItem.parentExternalOrderId || errItem.externalOrderId, errItem);
    await runBounded([...byParent.entries()].slice(0, 50), 8, async ([parentKey, items]) => {
      const sample = items.slice(0, 6).map((e) => `${e.externalOrderId}(${e.reason})`).join("；");
      await alertAdmin(`tkt_dy_poison_sku_${parentKey}`, "order_issue", parentKey, `抖店进件已整父单隔离 ${items.length} 条缺码/未上架款号订单（其余健康订单正常入库）：${sample}`);
      await emitAdminSystemAlert(db, { alertId: `alrt_dy_poison_sku_${parentKey}`, scene: "douyin_poison_sku", payload: { relatedId: parentKey, isolatedCount: items.length, detail: sample }, nowUtcMs: now });
    });
  }
  const resaleConflictMap = new Map<string, DouyinResaleConflictError>();
  for (const c of [...(preview.resaleConflictErrors ?? []), ...txResaleConflictErrors]) {
    if (!resaleConflictMap.has(c.externalOrderId)) resaleConflictMap.set(c.externalOrderId, c);
  }
  const allResaleConflictErrors = [...resaleConflictMap.values()];
  const liveResaleConflictErrors = await recordDouyinResaleMismatchAlerts(db, allResaleConflictErrors, now);
  const allSkippedOrderErrors = [...(preview.skippedOrderErrors ?? []), ...quarantinedOrderErrors];
  return {
    createdPackages, mergedOrders, cancelledPreMake, cancelledInMake, earlyRefundChoiceQueued, heldForRiskReview, pendingReviewHeld, autoUnfrozenCount,
    cancelPickupPendingPackageIds: [...new Set(cancelPickupPendingPackageIds)], inTransitInterceptPackageIds: [...new Set(inTransitInterceptPackageIds)],
    signedReturnPendingPackageIds: [...new Set(signedReturnPendingPackageIds)], ...logCounts, needsAdminRefundExternalIds,
    skippedOrderErrors: allSkippedOrderErrors,
    resaleConflictErrors: liveResaleConflictErrors,
  };
}

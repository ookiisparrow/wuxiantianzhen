import crypto from "node:crypto";
import {
  AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS, AUTO_RESHIP_MAX_COUNT, AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS, CARRIER_AUTO_BLOCK_THRESHOLD, COLLECTIONS, DAY_MS, EARLY_MAKE_REFUND_WINDOW_MS, HOUR_MS, LEDGER_ACCOUNT_CODES, ORDER_PACKAGE_STATUS_SPEC,
  REGION_PROTECT_WINDOW_MS, URGENT_JD_RELAY_HORIZON_MS, AppError, ERROR_CODES, ZERO_FEN, asNonNegativeFen, SHIPMENT_STATUS_SPEC, buildNormalizedPackageAftersalePatch, canTransition,
  classifyDoudianPreDispatchAction, computeDesiredDoudianFlagColor, computeDoudianPickupSchedule, hasUrgentDoudianRiskTag, isCorruptedExcelOrderId, isSyntheticChildOfParent, isUrgentBreakRegionProtect,
  normalizeCstBillTimeText, normalizeDoudianShopId, normalizeProvinceBase, resolveDoudianRefundTargets, type AddressDoc, type DoudianInternalFlagColor, type DouyinLogisticsCsvRow, type DouyinOrderCsvRow, type DouyinRefundCsvRow, type DouyinShippingBillInputRow, type ExpectedSenderAddress, type Fen, type ParsedClosedRefundEntry,
  type ExternalOrderIndexDoc, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc, type PackageItemSnapshot, type PhotoReviewDoc, type ShipmentDoc, type StyleDoc,
  type TicketDoc, type UserDoc
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBounded } from "../kit/concurrency.ts";
import { findFirst, findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { externalOrderIndexId, newOrderId, newPackageId, shipmentId, weaverStockId } from "../kit/ids.ts";
import { accrueYarnOnShippedTx, syncShipFeeLedgerTx } from "../kit/ledger.ts";
import {
  CLEAR_AFTERSALE_PATCH, addToMapSet, advanceShipmentToSignedTx, buildPackageItemSnapshot, cancelPackageShipmentAndStickerTx, cancelPendingDispatchOfferTx, casPatchDoc,
  closeOpenQcReviewsTx, detachOrderFromItems, escalateAftersaleOnLogisticsAdvance, hasActiveAftersaleFreeze, insertSplitCancelledPackageTx, markPackageOrdersFulfilledTx,
  markPackageOrdersRefundedTx, mustCasPatchDoc, pushToMapList, sumPackageCraftAndYarn
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { applyShippedWeaverStatsBatch } from "../kit/speed.ts";
import { isRestockablePackageItem, releaseReservationsByDocIdsTx, restockFilteredItemsTx, reverseCancelledPackageWeaverStock } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";

export type { DouyinLogisticsCsvRow, DouyinOrderCsvRow, DouyinRefundCsvRow, DouyinShippingBillInputRow };
export interface DouyinImportPreview {
  valid: boolean; blockingErrors: string[]; newOrderCount: number;
  mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number;
}
export type MultiPackageRiskLevel = "single" | "same_sku" | "mixed_sku" | "collision_high_risk";
export interface DoudianDispatchGroup {
  weaverId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string;
  doudianAddrSyncState: UserDoc["doudianAddrSyncState"] | "pending_sync";
  expectedSenderAddress?: ExpectedSenderAddress;
  blockedReason?: "dirty_addr_changed" | "not_synced"; blockedCarriers?: string[];
  preferJdUrgentRelay?: boolean; earliestDeadlineAt?: number;
  packageCount: number; pickupScheduledCount: number; unscheduledPackageCount: number; deferredPackageCount?: number;
  riskLevel: MultiPackageRiskLevel; commaOrderIds: string; unscheduledCommaOrderIds: string;
  packages: Array<{
    packageId: string; externalOrderIds: string[]; parentExternalOrderIds?: string[]; bagQrCode?: string; skuSummary: string;
    buyerCity: string; trackingNo?: string; shipmentStatus?: ShipmentDoc["status"];
    dispatchEligibleAt?: number; expectedPickupText?: string; preferJdUrgentRelay?: boolean;
    excludedCarriers?: string[]; reshipRequestedAt?: number; promisedShipDeadlineAt?: number;
    buyerNote?: string; doudianRiskTags?: string[]; courierName?: string; courierPhone?: string;
  }>;
}
export interface AutoReshipTaskItem {
  packageId: string; externalOrderIds: string[]; parentExternalOrderIds?: string[]; weaverId: string; weaverNo: string; doudianAddressAlias: string;
  trackingNo: string; failedCarrierCode?: string; excludedCarriers: string[]; blockedCarriers: string[];
  preferJdUrgentRelay: boolean; reason: string;
}
export interface UrgentCancelShipmentTaskItem { packageId: string; externalOrderIds: string[]; trackingNo: string; reason: string }
export interface FlagSyncTaskItem { packageId: string; externalOrderIds: string[]; flagColor: DoudianInternalFlagColor }
interface LogisticsUpdateCounts { pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number }
interface ShipmentMetaInput {
  shipId: string; packageId: string; trackingNo?: string; carrierCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string;
  anomalyTypes?: readonly string[]; shippingCostFen?: Fen; now: number;
}
const MAX_CSV_BATCH_ROWS = 10_000, MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1), BILL_RECONCILE_CONCURRENCY = 16;
const DOUYIN_INDEX_PREFIX = "douyin_online:";
const CLOSED_AFTERSALE_UNFREEZE_STATES: ReadonlySet<string> = new Set(["pending_review", "cancel_pickup_pending", "in_transit_intercept", "signed_return_pending"]);
const REFUND_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["cancelled_full", "cancelled_made", "returned", "quality_refunded"]);
const isPlainRowObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const safeTrimStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isValidEpochMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= MIN_VALID_EPOCH_MS;
const sameStringList = (a?: readonly string[], b?: readonly string[]): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i]);
const extractDouyinExtIdFromIndex = (idx: Pick<ExternalOrderIndexDoc, "_id">): string =>
  idx._id.startsWith(DOUYIN_INDEX_PREFIX) ? idx._id.slice(DOUYIN_INDEX_PREFIX.length) : idx._id;
async function resolveDouyinExternalOrderIndices(
  db: DbAdapter, extIds: readonly string[], directIdxMap?: ReadonlyMap<string, ExternalOrderIndexDoc>,
): Promise<Map<string, ExternalOrderIndexDoc[]>> {
  const uniqueIds = [...new Set(extIds.map(safeTrimStr).filter(Boolean))], resolved = new Map<string, ExternalOrderIndexDoc[]>();
  if (uniqueIds.length === 0) return resolved;
  const directMap = directIdxMap ?? await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, uniqueIds.map((id) => externalOrderIndexId("douyin_online", id)));
  const missedIds: string[] = [];
  for (const extId of uniqueIds) {
    const direct = directMap.get(externalOrderIndexId("douyin_online", extId));
    if (direct) resolved.set(extId, [direct]); else missedIds.push(extId);
  }
  if (missedIds.length > 0) {
    for (const doc of await findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", missedIds)) {
      const parentId = safeTrimStr(doc.parentExternalOrderId);
      if (parentId) pushToMapList(resolved, parentId, doc);
    }
  }
  return resolved;
}
function assertBatchArray<T>(rows: readonly T[], fieldLabel: string, countLabel: string): void {
  if (!Array.isArray(rows)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldLabel} 必须为数组`);
  if (rows.length > MAX_CSV_BATCH_ROWS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次${countLabel}行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
}
function validateLogisticsTimestamps(r: Record<string, unknown>, label: string, errors: string[], stopOnFirst: boolean): boolean {
  let ok = true;
  for (const [k, name] of [["pickedUpAtMs", "揽件"], ["signedAtMs", "签收"]] as const) {
    if (r[k] !== undefined && !isValidEpochMs(r[k])) {
      errors.push(`${label}${name}时间戳非法（须为 2020 年后的毫秒时间戳）：${String(r[k])}`);
      if (stopOnFirst) return false;
      ok = false;
    }
  }
  if (typeof r.pickedUpAtMs === "number" && typeof r.signedAtMs === "number" && r.signedAtMs < r.pickedUpAtMs) {
    errors.push(`${label}签收时间戳早于揽件时间戳：${r.signedAtMs} < ${r.pickedUpAtMs}`);
    return false;
  }
  return ok;
}
function mergeAnomalyTypes(existing?: readonly string[], incoming?: readonly string[]): string[] | undefined {
  const merged = new Set<string>();
  for (const a of [...(existing ?? []), ...(incoming ?? [])]) { const t = safeTrimStr(a); if (t) merged.add(t); }
  return merged.size > 0 ? [...merged] : undefined;
}
const DEFAULT_MAX_SINGLE_CUSTOMER_MIN = 840;
const ensureCriticalAlertTicket = (
  db: DbAdapter,
  p: { _id: string; userId: string; role: TicketDoc["role"]; type: TicketDoc["type"]; relatedId: string; content: string; nowUtcMs: number },
): Promise<boolean> => ensureIdempotentAlertTicket(db, { ...p, alertSeverity: "critical" });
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
  const parsedRows: Array<{ idx: number; row: DouyinOrderCsvRow; extId: string; idxKey: string; skuCode: string }> = [];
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
    const fieldErr = !skuCode ? `${rowLabel}未知或未上架的商家编码(款号)：${String(r.skuCode ?? "")}`
      : typeof r.qty !== "number" || !Number.isInteger(r.qty) || r.qty <= 0 ? `${rowLabel}数量非法：${String(r.qty)}`
      : typeof r.paidFen !== "number" || !Number.isSafeInteger(r.paidFen) || r.paidFen < 0 ? `${rowLabel}实付金额(分)须为非负整数：${String(r.paidFen)}` : undefined;
    if (fieldErr) { blockingErrors.push(fieldErr); continue; }
    if (!validateLogisticsTimestamps(r, rowLabel, blockingErrors, true)) continue;
    const idxKey = externalOrderIndexId("douyin_online", id);
    uniqueSkus.push(skuCode); allIdxKeys.push(idxKey);
    parsedRows.push({ idx: i, row: r as unknown as DouyinOrderCsvRow, extId: id, idxKey, skuCode });
  }
  const [styleMap, existingIdxMap] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus),
    getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allIdxKeys),
  ]);
  let newOrderCount = 0, mergedIntoExistingPkgCount = 0, logisticsUpdatesCount = 0;
  const newRowMergeEntries: Array<{ mergeKey: string; hasParent: boolean }> = [], seenExtIds = new Set<string>();
  for (const item of parsedRows) {
    const exists = existingIdxMap.has(item.idxKey) || seenExtIds.has(item.extId);
    seenExtIds.add(item.extId);
    if (exists) {
      if (safeTrimStr(item.row.trackingNo) || item.row.pickedUpAtMs || item.row.signedAtMs) logisticsUpdatesCount++;
      continue;
    }
    const style = styleMap.get(item.skuCode);
    if (!style || style.status !== "active") { blockingErrors.push(`第 ${item.idx + 1} 行未知或未上架的商家编码(款号)：${item.row.skuCode}`); continue; }
    newOrderCount++;
    newRowMergeEntries.push({ mergeKey: buildCustomerMergeKey(item.row), hasParent: Boolean(safeTrimStr(item.row.parentExternalOrderId)) });
  }
  const confirmingByMergeKey = new Map<string, OrderPackageDoc[]>();
  if (newRowMergeEntries.length > 0) {
    const newRowMergeKeys = newRowMergeEntries.map((e) => e.mergeKey);
    for (const pkg of await findWhereChunked<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, "mergeKey", newRowMergeKeys, { channel: "douyin_online", status: { $in: ["confirming", "manual_hold"] } })) {
      if (pkg.mergeKey && (pkg.status === "confirming" || !pkg.assignedWeaverId)) pushToMapList(confirmingByMergeKey, pkg.mergeKey, pkg);
    }
    for (const { mergeKey, hasParent } of newRowMergeEntries) {
      if (confirmingByMergeKey.get(mergeKey)?.some((p) => p.status === "confirming" || (hasParent && !p.assignedWeaverId))) mergedIntoExistingPkgCount++;
    }
  }
  return {
    preview: { valid: blockingErrors.length === 0, blockingErrors, newOrderCount, mergedIntoExistingPkgCount, refundSignalsCount: refundRows?.length ?? 0, logisticsUpdatesCount },
    styleMap, existingIdxMap, confirmingByMergeKey,
  };
}
export async function previewDouyinImport(
  db: DbAdapter, params: { orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean },
): Promise<DouyinImportPreview> { return (await validateAndPreloadDouyinImport(db, params)).preview; }
function computeShipmentPatch(
  ship: ShipmentDoc | null,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen"> & { now?: number },
  overwriteTracking: boolean, targetStatus?: "pickup_scheduled" | "in_transit" | "signed",
) {
  const trackingNo = overwriteTracking ? meta.trackingNo ?? ship?.trackingNo : ship?.trackingNo ?? meta.trackingNo;
  const carrierCode = overwriteTracking ? meta.carrierCode ?? ship?.carrierCode : ship?.carrierCode ?? meta.carrierCode;
  const courierName = meta.courierName || ship?.courierName, courierPhone = meta.courierPhone || ship?.courierPhone, stationPhone = meta.stationPhone || ship?.stationPhone;
  const trackingChanged = Boolean(ship && trackingNo && trackingNo !== ship.trackingNo);
  const isReplaced = Boolean(ship && ship.reshipRequestedAt !== undefined && trackingChanged);
  const mergedAnomalies = isReplaced ? mergeAnomalyTypes(undefined, meta.anomalyTypes) : mergeAnomalyTypes(ship?.anomalyTypes, meta.anomalyTypes);
  const effectiveShippingCostFen = ship?.reconciledBillKeys?.length ? undefined : meta.shippingCostFen;
  const voidedTrackingNosPatch = trackingChanged && ship?.trackingNo
    ? { voidedTrackingNos: [...new Set([...(ship.voidedTrackingNos ?? []), ship.trackingNo])] }
    : {};
  const pickupScheduledAtPatch =
    targetStatus === "pickup_scheduled" || (trackingChanged && ship?.status === "pickup_scheduled")
      ? { pickupScheduledAt: !trackingChanged && ship?.pickupScheduledAt ? ship.pickupScheduledAt : meta.now }
      : {};
  const commonPatch = {
    trackingNo, carrierCode, ...(courierName ? { courierName } : {}), ...(courierPhone ? { courierPhone } : {}), ...(stationPhone ? { stationPhone } : {}),
    ...(isReplaced ? { anomalyTypes: mergedAnomalies } : mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
    ...(effectiveShippingCostFen !== undefined ? { shippingCostFen: effectiveShippingCostFen } : {}),
    ...(trackingChanged ? { labelVerifiedAt: undefined } : {}),
    ...voidedTrackingNosPatch,
    ...pickupScheduledAtPatch,
    ...(targetStatus === "in_transit" || targetStatus === "signed" || isReplaced ? { reshipRequestedAt: undefined, reshipReason: undefined } : {}),
    ...(isReplaced ? { autoReshipCount: (ship!.autoReshipCount ?? 0) + 1 } : {}),
  };
  const changed = !ship || trackingNo !== ship.trackingNo || carrierCode !== ship.carrierCode || courierName !== ship.courierName ||
    courierPhone !== ship.courierPhone || stationPhone !== ship.stationPhone || (effectiveShippingCostFen !== undefined && ship.shippingCostFen !== effectiveShippingCostFen) ||
    !sameStringList(mergedAnomalies, ship.anomalyTypes);
  return { commonPatch, changed };
}
async function upsertOrAdvanceShipmentTx(
  tx: DbAdapter, ship: ShipmentDoc | null, meta: ShipmentMetaInput,
  opts: { targetStatus?: "pickup_scheduled" | "in_transit" | "signed"; createIfMissing?: boolean; onlyFromStatus?: ShipmentDoc["status"]; patchIfAtTarget?: boolean; overwriteTracking?: boolean; pickedUpAt?: number; preservePickedUpAt?: boolean },
): Promise<{ ship: ShipmentDoc | null; moved: boolean }> {
  const { commonPatch, changed } = computeShipmentPatch(ship, meta, Boolean(opts.overwriteTracking), opts.targetStatus);
  if (!ship) {
    if (!opts.createIfMissing || !opts.targetStatus) return { ship: null, moved: false };
    const fresh: ShipmentDoc = { _id: meta.shipId, packageId: meta.packageId, fulfillMode: "douyin_online", ...commonPatch, ...(opts.pickedUpAt !== undefined ? { pickedUpAt: opts.pickedUpAt } : {}), pickupRetryCount: 0, status: opts.targetStatus, version: 1, updatedAt: meta.now };
    const ins = await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, fresh);
    if (!ins.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单创建并发冲突 (${meta.shipId})`);
    return { ship: fresh, moved: true };
  }
  if (opts.targetStatus && (!opts.onlyFromStatus || ship.status === opts.onlyFromStatus) && canTransition(SHIPMENT_STATUS_SPEC, ship.status, opts.targetStatus)) {
    const setPickedUp = opts.pickedUpAt !== undefined && (!opts.preservePickedUpAt || !ship.pickedUpAt);
    const updated = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, opts.targetStatus, { ...commonPatch, ...(setPickedUp ? { pickedUpAt: opts.pickedUpAt } : {}) }, meta.now, `运单状态流转并发冲突 (${meta.shipId})`);
    return { ship: updated, moved: true };
  }
  if ((opts.targetStatus && !(opts.patchIfAtTarget && ship.status === opts.targetStatus)) || !changed) return { ship, moved: false };
  const patched = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, commonPatch, meta.now, `运单元数据更新并发冲突 (${meta.shipId})`);
  return { ship: patched, moved: false };
}
function isLogisticsSyncNoOp(
  pkg: OrderPackageDoc, ship: ShipmentDoc | undefined,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen">,
  pickedUpAtMs: number | undefined, signedAtMs: number | undefined,
): boolean {
  const hasRealPickup = Boolean(pickedUpAtMs || signedAtMs), st = pkg.status;
  if (st === "cancelled_full" || st === "cancelled_made") {
    if (!meta.trackingNo) return true;
    if (ship?.voidedTrackingNos?.includes(meta.trackingNo)) return true;
    if (ship && ship.trackingNo === meta.trackingNo && pkg.aftersaleState === "resolved" && (ship.status === "cancelled" || ship.status === "signed") && (!hasRealPickup || Boolean(ship.pickedUpAt))) return true;
    if (ship && ship.trackingNo === meta.trackingNo && !hasRealPickup && ship.status === "pickup_scheduled" && pkg.aftersaleState === "cancel_pickup_pending") return true;
    return false;
  }
  const isManualHoldPickup = st === "manual_hold" && hasRealPickup && ship?.status === "pickup_scheduled";
  if ((!isManualHoldPickup && st !== "ready_to_ship" && st !== "shipped" && st !== "signed") || (ship && (ship.status === "cancelled" || ship.status === "lost_or_damaged"))) return true;
  if (isManualHoldPickup) return false;
  if ((st === "shipped" && (pkg.aftersaleState === "cancel_pickup_pending" || pkg.aftersaleState === "pending_review")) || (st === "signed" && (pkg.aftersaleState === "cancel_pickup_pending" || pkg.aftersaleState === "pending_review" || pkg.aftersaleState === "in_transit_intercept"))) return false;
  if ((hasRealPickup && st === "ready_to_ship") || (signedAtMs && st === "shipped")) return false;
  if (meta.trackingNo && !hasRealPickup && st === "ready_to_ship") {
    if (!ship || ship.status === "ready_to_ship") return false;
    if (ship.status === "pickup_scheduled") return !computeShipmentPatch(ship, meta, true).changed;
  }
  return !ship || !computeShipmentPatch(ship, meta, false).changed;
}
async function syncDouyinPackageLogistics(
  db: DbAdapter, pkgCache: Map<string, OrderPackageDoc>, packageId: string,
  row: Pick<DouyinLogisticsCsvRow, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "pickedUpAtMs" | "signedAtMs" | "anomalyTypes" | "shippingCostFen">,
  now: number, counts: LogisticsUpdateCounts, shipCache?: Map<string, ShipmentDoc>,
  deferredWeaverStats?: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>,
): Promise<{ casConflict: boolean }> {
  const cleanTracking = row.trackingNo?.trim() || undefined, cleanCarrier = row.carrierCode?.trim() || undefined;
  const cleanCourierName = row.courierName?.trim() || undefined, cleanCourierPhone = row.courierPhone?.trim() || undefined, cleanStationPhone = row.stationPhone?.trim() || undefined;
  const { pickedUpAtMs, signedAtMs } = row, hasRealPickup = Boolean(pickedUpAtMs || signedAtMs);
  const cleanCostFen = row.shippingCostFen !== undefined ? asNonNegativeFen(row.shippingCostFen) : undefined;
  const hasMeta = cleanCostFen !== undefined || Boolean(row.anomalyTypes?.length || cleanTracking || cleanCarrier || cleanCourierName || cleanCourierPhone || cleanStationPhone);
  if (!hasRealPickup && !hasMeta) return { casConflict: false };
  const sId = shipmentId(packageId);
  const meta: ShipmentMetaInput = { shipId: sId, packageId, trackingNo: cleanTracking, carrierCode: cleanCarrier, courierName: cleanCourierName, courierPhone: cleanCourierPhone, stationPhone: cleanStationPhone, anomalyTypes: row.anomalyTypes, shippingCostFen: cleanCostFen, now };
  const pkgHint = pkgCache.get(packageId);
  if (pkgHint) {
    if (shipCache !== undefined) { if (isLogisticsSyncNoOp(pkgHint, shipCache.get(sId), meta, pickedUpAtMs, signedAtMs)) return { casConflict: false }; }
    else {
      const st = pkgHint.status;
      const isCancelledWithTrack = (st === "cancelled_full" || st === "cancelled_made") && Boolean(cleanTracking);
      const canAdvance = ((st === "ready_to_ship" || st === "manual_hold") && (Boolean(cleanTracking) || hasRealPickup)) || (Boolean(signedAtMs) && st === "shipped");
      const needsAftersaleUpgrade = (st === "shipped" && (pkgHint.aftersaleState === "cancel_pickup_pending" || pkgHint.aftersaleState === "pending_review")) || (st === "signed" && (pkgHint.aftersaleState === "cancel_pickup_pending" || pkgHint.aftersaleState === "pending_review" || pkgHint.aftersaleState === "in_transit_intercept"));
      if (!isCancelledWithTrack && !canAdvance && !needsAftersaleUpgrade && !((st === "ready_to_ship" || st === "shipped" || st === "signed") && hasMeta)) return { casConflict: false };
    }
  }
  type SyncTxResult = {
    pickupScheduledMoved: boolean; shippedMoved: boolean; signedMoved: boolean;
    latestPkg: OrderPackageDoc | undefined; latestShip: ShipmentDoc | undefined;
    cancelledLiveTrackAlert: { trackingNo: string; pkgStatus: OrderPackageDoc["status"]; weaverId?: string; phantomStockShortage?: number } | undefined;
  };
  let res: SyncTxResult | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await db.transaction(async (tx): Promise<SyncTxResult> => {
        let curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
        if (!curPkg) return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: undefined, latestShip: undefined, cancelledLiveTrackAlert: undefined };
        let curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
        if ((curPkg.status === "cancelled_full" || curPkg.status === "cancelled_made") && cleanTracking) {
          if (curShip?.voidedTrackingNos?.includes(cleanTracking)) {
            return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip, cancelledLiveTrackAlert: undefined };
          }
          if (curShip && curShip.trackingNo === cleanTracking && curPkg.aftersaleState === "resolved" && (curShip.status === "cancelled" || curShip.status === "signed") && (!hasRealPickup || Boolean(curShip.pickedUpAt))) {
            return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip, cancelledLiveTrackAlert: undefined };
          }
          const shipTarget: ShipmentDoc["status"] = signedAtMs ? "signed" : hasRealPickup ? "in_transit" : "pickup_scheduled";
          const pkgAftersale: NonNullable<OrderPackageDoc["aftersaleState"]> = signedAtMs ? "signed_return_pending" : hasRealPickup ? "in_transit_intercept" : "cancel_pickup_pending";
          const { commonPatch } = computeShipmentPatch(curShip, meta, true, shipTarget);
          if (!curShip) {
            const freshShip: ShipmentDoc = {
              _id: sId, packageId, fulfillMode: "douyin_online", ...commonPatch,
              ...(hasRealPickup ? { pickedUpAt: pickedUpAtMs ?? signedAtMs ?? now } : {}),
              pickupRetryCount: 0, status: shipTarget, version: 1, updatedAt: now,
            };
            const ins = await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, freshShip);
            if (!ins.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, `取消包裹补建运单并发冲突 (${sId})`);
            curShip = freshShip;
          } else {
            const shipPatch = {
              ...commonPatch, status: shipTarget,
              ...(hasRealPickup ? { pickedUpAt: curShip.pickedUpAt ?? pickedUpAtMs ?? signedAtMs ?? now } : {}),
            };
            curShip = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, curShip, shipPatch, now, `取消包裹更新运单并发冲突 (${sId})`);
          }
          let phantomStockShortage = 0;
          if (hasRealPickup && curPkg.status === "cancelled_made" && curPkg.assignedWeaverId) {
            const rev = await reverseCancelledPackageWeaverStock(tx, curPkg, now);
            phantomStockShortage = rev.shortageQty;
          }
          curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, {
            aftersaleState: pkgAftersale,
            aftersaleOrderIds: curPkg.aftersaleOrderIds?.length ? curPkg.aftersaleOrderIds : curPkg.externalOrderIds,
            aftersaleRequestedAt: curPkg.aftersaleRequestedAt ?? now,
            aftersaleNote: `已取消包裹收到抖店活跃运单 ${cleanTracking}，已置为待撤件/拦截告警，请立即处理`,
          }, now, `取消包裹更新告警状态并发冲突 (${packageId})`);
          return {
            pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip ?? undefined,
            cancelledLiveTrackAlert: { trackingNo: cleanTracking, pkgStatus: curPkg.status, weaverId: curPkg.assignedWeaverId, phantomStockShortage },
          };
        }
        if (curShip && (curShip.status === "cancelled" || curShip.status === "lost_or_damaged")) {
          return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip, cancelledLiveTrackAlert: undefined };
        }
        let pickupScheduledMoved = false, shippedMoved = false, signedMoved = false;
        if (cleanTracking && !hasRealPickup && curPkg.status === "ready_to_ship") {
          const r = await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "pickup_scheduled", createIfMissing: true, onlyFromStatus: "ready_to_ship", patchIfAtTarget: true, overwriteTracking: true });
          curShip = r.ship; pickupScheduledMoved = r.moved;
        }
        if (hasRealPickup && (curPkg.status === "ready_to_ship" || (curPkg.status === "manual_hold" && curShip?.status === "pickup_scheduled"))) {
          const effectivePickupMs = pickedUpAtMs ?? signedAtMs ?? now;
          const shipAftersalePatch = escalateAftersaleOnLogisticsAdvance(curPkg, "shipped", "物流回导检测到快递已揽收，已自动升格为在途拦截");
          curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "shipped", { shippedAt: effectivePickupMs, ...shipAftersalePatch }, now, `包裹揽收流转并发冲突 (${packageId})`);
          shippedMoved = true;
          curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "in_transit", createIfMissing: true, overwriteTracking: true, pickedUpAt: effectivePickupMs })).ship;
          if (curPkg.assignedWeaverId) {
            const { yarnAccrualTotal } = sumPackageCraftAndYarn(curPkg);
            if (yarnAccrualTotal > 0) {
              await accrueYarnOnShippedTx(tx, {
                packageId: curPkg._id, weaverId: curPkg.assignedWeaverId,
                legalEntityId: curPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: curPkg.isReadyStockReuse, nowUtcMs: now,
              });
            }
          }
        }
        if (signedAtMs && curPkg.status === "shipped") {
          const signAftersalePatch = escalateAftersaleOnLogisticsAdvance(curPkg, "signed", "物流回导检测到包裹已签收，已自动升格为签收退货待处理");
          curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "signed", { signedAt: signedAtMs, settleEligibleAt: signedAtMs + 7 * DAY_MS, ...signAftersalePatch }, now, `包裹签收流转并发冲突 (${packageId})`);
          signedMoved = true;
          if (curShip && curShip.status !== "signed") {
            const { commonPatch } = computeShipmentPatch(curShip, meta, true, "signed");
            curShip = await advanceShipmentToSignedTx(tx, curShip, now, {
              ...commonPatch,
              ...(pickedUpAtMs !== undefined && !curShip.pickedUpAt ? { pickedUpAt: pickedUpAtMs } : {}),
            });
          } else {
            curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "signed", overwriteTracking: true, pickedUpAt: pickedUpAtMs, preservePickedUpAt: true })).ship;
          }
          if (curPkg.assignedWeaverId) {
            const { yarnAccrualTotal } = sumPackageCraftAndYarn(curPkg);
            if (yarnAccrualTotal > 0) {
              await accrueYarnOnShippedTx(tx, {
                packageId: curPkg._id, weaverId: curPkg.assignedWeaverId,
                legalEntityId: curPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: curPkg.isReadyStockReuse, nowUtcMs: now,
              });
            }
          }
          await markPackageOrdersFulfilledTx(tx, curPkg, now);
        }
        if (curPkg.status === "shipped" && (curPkg.aftersaleState === "cancel_pickup_pending" || curPkg.aftersaleState === "pending_review")) {
          curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, escalateAftersaleOnLogisticsAdvance(curPkg, "shipped", "物流回导检测到快递已揽收，已自动升格为在途拦截"), now, `包裹售后升格并发冲突 (${packageId})`);
        } else if (curPkg.status === "signed" && (curPkg.aftersaleState === "cancel_pickup_pending" || curPkg.aftersaleState === "pending_review" || curPkg.aftersaleState === "in_transit_intercept")) {
          curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, escalateAftersaleOnLogisticsAdvance(curPkg, "signed", "物流回导检测到包裹已签收，已自动升格为签收退货待处理"), now, `包裹售后升格并发冲突 (${packageId})`);
        }
        if (!pickupScheduledMoved && !shippedMoved && !signedMoved && hasMeta && (curPkg.status === "ready_to_ship" || curPkg.status === "shipped" || curPkg.status === "signed")) {
          curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { overwriteTracking: false })).ship;
        }
        return { pickupScheduledMoved, shippedMoved, signedMoved, latestPkg: curPkg, latestShip: curShip ?? undefined, cancelledLiveTrackAlert: undefined };
      });
      break;
    } catch (err: unknown) {
      if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT) {
        if (attempt < 3) continue;
        return { casConflict: true };
      }
      throw err;
    }
  }
  if (!res) return { casConflict: true };
  if (res.cancelledLiveTrackAlert) {
    const shortageHint = (res.cancelledLiveTrackAlert.phantomStockShortage ?? 0) > 0 ? `；原回库现货已部分被占用（缺口 ${res.cancelledLiveTrackAlert.phantomStockShortage} 件），请核销防超卖` : "";
    await ensureCriticalAlertTicket(db, {
      _id: `tkt_dy_cancelled_live_track_${packageId}_${res.cancelledLiveTrackAlert.trackingNo}`,
      userId: res.cancelledLiveTrackAlert.weaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: packageId, nowUtcMs: now,
      content: `已取消包裹 ${packageId}（状态 ${res.cancelledLiveTrackAlert.pkgStatus}）收到抖店活跃运单 ${res.cancelledLiveTrackAlert.trackingNo}，已置为待撤件/拦截告警，请立即处理并提醒织女勿交快递员${shortageHint}`,
    });
  }
  if (res.shippedMoved && res.latestPkg) {
    const stat = { pkg: res.latestPkg, shippedAtMs: now, ...(cleanCarrier ? { resetCarrier: cleanCarrier } : {}) };
    if (deferredWeaverStats) deferredWeaverStats.push(stat); else await applyShippedWeaverStatsBatch(db, [stat]);
  }
  if (res.latestPkg) pkgCache.set(packageId, res.latestPkg);
  if (res.latestShip && shipCache) shipCache.set(sId, res.latestShip);
  if (res.pickupScheduledMoved) counts.pickupScheduledUpdated++;
  if (res.shippedMoved) counts.shippedUpdated++;
  if (res.signedMoved) counts.signedUpdated++;
  return { casConflict: false };
}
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
}> {
  const { preview, styleMap, existingIdxMap, confirmingByMergeKey } = await validateAndPreloadDouyinImport(db, params);
  if (!preview.valid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, preview.blockingErrors.join("；"), { errors: preview.blockingErrors });
  const now = params.nowUtcMs ?? Date.now(), maxMin = params.maxSingleCustomerMin ?? DEFAULT_MAX_SINGLE_CUSTOMER_MIN;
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
      if (resolved.kind === "ambiguous_synthetic_partial") continue;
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
          const mapEntries = cur.orderAftersaleMap ? Object.entries(cur.orderAftersaleMap) : [];
          const hasMatchingPending = mapEntries.length > 0
            ? mapEntries.some(([id, st]) => st === "pending_review" && closedSet.has(id) && !isProtectedActiveRefundId(id))
            : (cur.aftersaleOrderIds ?? []).some((id) => closedSet.has(id) && !isProtectedActiveRefundId(id) && !(cur.confirmedRefundOrderIds ?? []).includes(id));
          if (!hasMatchingPending) return false;
          if (pkgHasOtherActiveRefund) {
            const probe = buildNormalizedPackageAftersalePatch({
              pkg: cur,
              mutateMap: (m) => {
                for (const id of Object.keys(m)) {
                  if (m[id] === "pending_review" && closedSet.has(id) && !isProtectedActiveRefundId(id)) delete m[id];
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
          const normalized = buildNormalizedPackageAftersalePatch({
            pkg: cur,
            mutateMap: (m) => {
              for (const id of Object.keys(m)) {
                if (m[id] === "pending_review" && closedSet.has(id) && !isProtectedActiveRefundId(id)) delete m[id];
              }
            },
            shipStatus,
            now,
            note: "买家已撤销抖店退款申请，已自动解冻恢复履约",
          });
          return { ...cur, ...normalized, version: cur.version + 1, updatedAt: now };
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
          ...(breaksSealedBag ? { bagQrCode: undefined } : {}),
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
        const splitPkg = await insertSplitCancelledPackageTx(tx, pkg, { orderIds: [ord._id], externalOrderIds: [childExtId], itemsSnapshot: detachedItems, totalMin: detachedMin, status: isPreMake ? "cancelled_full" : "cancelled_made", now });
        await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkg._id });
        await markPackageOrdersRefundedTx(tx, [ord._id], now);
        if (!isPreMake && pkg.assignedWeaverId && passedQc) await restockFilteredItemsTx(tx, splitPkg, isRestockableItem, now);
        return { kind: isPreMake ? "pre" : "post", weaverId: pkg.assignedWeaverId, ...(breaksSealedBag ? { splitSealedHoldPkgId: pkg._id } : {}) };
      }
      const pkgPatch = isPreMake
        ? { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, aftersaleState: "resolved" as const }
        : { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" as const };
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
  const existingPkgIdsToCheck = [...new Set(params.orderRows.map((r) => existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()))?.packageId).filter((id): id is string => Boolean(id)))];
  const [logisticsPkgCache, logisticsShipCache] = existingPkgIdsToCheck.length > 0
    ? await Promise.all([getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, existingPkgIdsToCheck), getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, existingPkgIdsToCheck.map((pid) => shipmentId(pid)))])
    : [new Map<string, OrderPackageDoc>(), new Map<string, ShipmentDoc>()];
  const orderRowGroups = new Map<string, DouyinOrderCsvRow[]>();
  for (const r of params.orderRows) {
    const existingIdx = existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()));
    pushToMapList(orderRowGroups, existingIdx ? `pkg:${existingIdx.packageId}` : `mk:${buildCustomerMergeKey(r)}`, r);
  }
  const UNSHIPPED_UPDATE_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set(["confirming", "waiting_dispatch", "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship", "manual_hold"]);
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
      const mergeCandidateIds = isAlreadyRefunded || (!sameParent && (Boolean(pendingRefundRow) || preAction !== "dispatch_now"))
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
  return {
    createdPackages, mergedOrders, cancelledPreMake, cancelledInMake, earlyRefundChoiceQueued, heldForRiskReview, pendingReviewHeld, autoUnfrozenCount,
    cancelPickupPendingPackageIds: [...new Set(cancelPickupPendingPackageIds)], inTransitInterceptPackageIds: [...new Set(inTransitInterceptPackageIds)],
    signedReturnPendingPackageIds: [...new Set(signedReturnPendingPackageIds)], ...logCounts, needsAdminRefundExternalIds,
  };
}
export function deduplicateDouyinLogisticsRows(rows: readonly DouyinLogisticsCsvRow[]): { rows: DouyinLogisticsCsvRow[]; mergedDuplicatesCount: number } {
  const byKey = new Map<string, DouyinLogisticsCsvRow>();
  let mergedDuplicatesCount = 0;
  for (const raw of rows) {
    const extId = safeTrimStr(raw.externalOrderId), parentExtId = safeTrimStr(raw.parentExternalOrderId), track = safeTrimStr(raw.trackingNo), key = `${extId}::${track}`, ex = byKey.get(key);
    const carrier = safeTrimStr(raw.carrierCode), courierName = safeTrimStr(raw.courierName), courierPhone = safeTrimStr(raw.courierPhone), stationPhone = safeTrimStr(raw.stationPhone);
    if (!ex) {
      byKey.set(key, {
        externalOrderId: extId, ...(parentExtId ? { parentExternalOrderId: parentExtId } : {}), ...(track ? { trackingNo: track } : {}), ...(carrier ? { carrierCode: carrier } : {}),
        ...(courierName ? { courierName } : {}), ...(courierPhone ? { courierPhone } : {}), ...(stationPhone ? { stationPhone } : {}),
        ...(raw.pickedUpAtMs !== undefined ? { pickedUpAtMs: raw.pickedUpAtMs } : {}), ...(raw.signedAtMs !== undefined ? { signedAtMs: raw.signedAtMs } : {}),
        ...(raw.anomalyTypes?.length ? { anomalyTypes: mergeAnomalyTypes(undefined, raw.anomalyTypes) } : {}),
        ...(raw.shippingCostFen !== undefined ? { shippingCostFen: raw.shippingCostFen } : {}),
      });
      continue;
    }
    mergedDuplicatesCount++;
    if (!ex.parentExternalOrderId && parentExtId) ex.parentExternalOrderId = parentExtId;
    ex.carrierCode = ex.carrierCode || carrier || undefined; ex.courierName = ex.courierName || courierName || undefined;
    ex.courierPhone = ex.courierPhone || courierPhone || undefined; ex.stationPhone = ex.stationPhone || stationPhone || undefined;
    if (raw.pickedUpAtMs !== undefined) ex.pickedUpAtMs = ex.pickedUpAtMs !== undefined ? Math.min(ex.pickedUpAtMs, raw.pickedUpAtMs) : raw.pickedUpAtMs;
    if (raw.signedAtMs !== undefined) ex.signedAtMs = ex.signedAtMs !== undefined ? Math.max(ex.signedAtMs, raw.signedAtMs) : raw.signedAtMs;
    const merged = mergeAnomalyTypes(ex.anomalyTypes, raw.anomalyTypes); if (merged) ex.anomalyTypes = merged;
    if (raw.shippingCostFen !== undefined) ex.shippingCostFen = ex.shippingCostFen !== undefined ? Math.max(ex.shippingCostFen, raw.shippingCostFen) : raw.shippingCostFen;
  }
  return { rows: [...byKey.values()], mergedDuplicatesCount };
}
export async function importDouyinLogisticsCsv(
  db: DbAdapter, params: { rows: readonly DouyinLogisticsCsvRow[]; nowUtcMs?: number },
): Promise<{ pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; mergedDuplicatesCount: number; notFoundIds: string[]; casConflictIds: string[] }> {
  assertBatchArray(params.rows, "物流回导表 rows", "物流回导");
  const now = params.nowUtcMs ?? Date.now(), blockingErrors: string[] = [];
  for (let i = 0; i < params.rows.length; i++) {
    const r = params.rows[i], label = `物流回导表第 ${i + 1} 行`;
    if (!isPlainRowObject(r)) { blockingErrors.push(`${label}格式非法`); continue; }
    if (isCorruptedExcelOrderId(safeTrimStr(r.externalOrderId))) blockingErrors.push(`${label}订单号疑似科学计数法或为空：${String(r.externalOrderId ?? "")}`);
    const parentId = safeTrimStr(r.parentExternalOrderId);
    if (parentId && isCorruptedExcelOrderId(parentId)) blockingErrors.push(`${label}主订单号疑似科学计数法或截断：${String(r.parentExternalOrderId ?? "")}`);
    validateLogisticsTimestamps(r, label, blockingErrors, false);
    if (r.shippingCostFen !== undefined && (typeof r.shippingCostFen !== "number" || !Number.isSafeInteger(r.shippingCostFen) || r.shippingCostFen < 0)) {
      blockingErrors.push(`${label}运费金额非法：${String(r.shippingCostFen)}`);
    }
  }
  if (blockingErrors.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, blockingErrors.join("；"), { errors: blockingErrors });
  if (params.rows.length === 0) return { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, mergedDuplicatesCount: 0, notFoundIds: [], casConflictIds: [] };
  const { rows: dedupedRows, mergedDuplicatesCount } = deduplicateDouyinLogisticsRows(params.rows);
  const lookupIds = dedupedRows.flatMap((r) => (r.parentExternalOrderId ? [r.externalOrderId, r.parentExternalOrderId] : [r.externalOrderId]));
  const resolvedIdxMap = await resolveDouyinExternalOrderIndices(db, lookupIds);
  const allTargetPkgIds = [...new Set([...resolvedIdxMap.values()].flat().map((idx) => idx.packageId).filter(Boolean))];
  const [pkgCache, shipCache] = await Promise.all([
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, allTargetPkgIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, allTargetPkgIds.map((pid) => shipmentId(pid))),
  ]);
  const counts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 }, notFoundIds: string[] = [], casConflictIds: string[] = [], rowsByPkgId = new Map<string, DouyinLogisticsCsvRow[]>();
  for (const r of dedupedRows) {
    const directMatches = resolvedIdxMap.get(r.externalOrderId) ?? [];
    const matchedIndices = directMatches.length > 0 ? directMatches : (r.parentExternalOrderId ? (resolvedIdxMap.get(r.parentExternalOrderId) ?? []) : []);
    const targetPkgIds = [...new Set(matchedIndices.map((idx) => idx.packageId).filter((pid) => pkgCache.has(pid)))];
    if (targetPkgIds.length === 0) { notFoundIds.push(r.externalOrderId); continue; }
    for (const pid of targetPkgIds) pushToMapList(rowsByPkgId, pid, r);
  }
  const deferredWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...rowsByPkgId.entries()], 16, async ([pid, pkgRows]) => {
    for (const r of pkgRows) {
      const outcome = await syncDouyinPackageLogistics(db, pkgCache, pid, r, now, counts, shipCache, deferredWeaverStats);
      if (outcome.casConflict && !casConflictIds.includes(pid)) casConflictIds.push(pid);
    }
  });
  if (deferredWeaverStats.length > 0) await applyShippedWeaverStatsBatch(db, deferredWeaverStats);
  return { ...counts, mergedDuplicatesCount, notFoundIds, casConflictIds };
}
export async function reconcileDouyinShippingBills(
  db: DbAdapter, params: { bills: readonly DouyinShippingBillInputRow[]; tolerateNegativeNet?: boolean; nowUtcMs?: number },
): Promise<{
  updatedCount: number; notFoundTrackingNos: string[]; casConflictTrackingNos: string[];
  skippedReversalCount: number; skippedOrphanReversalTrackingNos: string[]; negativeNetTrackingNos: string[];
}> {
  assertBatchArray(params.bills, "运费账单 bills", "运费账单");
  const now = params.nowUtcMs ?? Date.now(), billItemsByTrack = new Map<string, Array<{ key: string; costFen: number }>>(), amtOccByTrack = new Map<string, Map<number, number>>();
  for (let i = 0; i < params.bills.length; i++) {
    const row = params.bills[i];
    if (!isPlainRowObject(row)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行格式非法`);
    const trackingNo = safeTrimStr(row.trackingNo);
    if (!trackingNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行运单号不能为空`);
    if (typeof row.totalCostFen !== "number" || !Number.isSafeInteger(row.totalCostFen)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行金额非法：${String(row.totalCostFen)}`);
    let billKey = safeTrimStr(row.billKey);
    if (!billKey) {
      const occMap = amtOccByTrack.get(trackingNo) ?? amtOccByTrack.set(trackingNo, new Map()).get(trackingNo)!;
      const occ = (occMap.get(row.totalCostFen) ?? 0) + 1; occMap.set(row.totalCostFen, occ);
      billKey = `amt:${row.totalCostFen}#${occ}`;
    }
    pushToMapList(billItemsByTrack, trackingNo, { key: billKey, costFen: row.totalCostFen });
  }
  if (billItemsByTrack.size === 0) return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [], skippedReversalCount: 0, skippedOrphanReversalTrackingNos: [], negativeNetTrackingNos: [] };
  const shipByTrack = new Map<string, ShipmentDoc[]>();
  for (const s of await findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "trackingNo", [...billItemsByTrack.keys()], { fulfillMode: "douyin_online" })) {
    if (s.trackingNo) pushToMapList(shipByTrack, s.trackingNo, s);
  }
  let updatedCount = 0, skippedReversalCount = 0;
  const notFoundTrackingNos: string[] = [], casConflictTrackingNos: string[] = [], skippedOrphanReversalTrackingNos: string[] = [], negativeNetErrors: string[] = [], negativeNetTrackingNos: string[] = [];
  const canonicalizeBillPart = (rawPart: string): string => {
    const p = rawPart.trim();
    if (!p) return "";
    const stripped = p.replace(/^csv:/i, "").trim();
    const directId = /^id:(.+)$/i.exec(stripped);
    if (directId?.[1]) return `id:${directId[1].trim()}`;
    const trackId = /^[^|;]+\|id:(.+)$/i.exec(stripped);
    if (trackId?.[1]) return `id:${trackId[1].trim()}`;
    const segs = stripped.split("|").map((x) => x.trim());
    if (segs.length === 4) {
      const occMatch = /#(\d+)$/.exec(segs[3]!);
      const occ = occMatch ? Number(occMatch[1]) : 1;
      const lastClean = segs[3]!.replace(/#\d+$/, "").trim();
      const third = segs[2]!;
      const isInt = (s: string) => /^-?\d+$/.test(s);
      const occSuffix = occ > 1 ? `#${occ}` : "";
      if (isInt(third) && !isInt(lastClean)) {
        return `${segs[0]}|${segs[1]}|${third}|${normalizeCstBillTimeText(lastClean)}${occSuffix}`;
      }
      if (!isInt(third) && isInt(lastClean)) {
        return `${segs[0]}|${segs[1]}|${lastClean}|${normalizeCstBillTimeText(third)}${occSuffix}`;
      }
    }
    return stripped;
  };
  const splitRawParts = (k: string): string[] => {
    const raw = !k.includes(";") ? [k] : k.split(";");
    const cleaned = [...new Set(raw.map((p) => p.trim()).filter(Boolean))];
    return cleaned.length > 0 ? cleaned : [k.trim()];
  };
  const splitParts = (k: string): string[] => {
    const normalized = [...new Set(splitRawParts(k).map(canonicalizeBillPart).filter(Boolean))];
    return normalized.length > 0 ? normalized : [k.trim()];
  };
  await runBounded([...billItemsByTrack.entries()], BILL_RECONCILE_CONCURRENCY, async ([trackingNo, billItems]) => {
    const rawShips = shipByTrack.get(trackingNo);
    if (!rawShips?.length) { notFoundTrackingNos.push(trackingNo); return; }
    const ships = [...rawShips].sort((a, b) => {
      const aCanc = a.status === "cancelled" ? 1 : 0;
      const bCanc = b.status === "cancelled" ? 1 : 0;
      if (aCanc !== bCanc) return aCanc - bCanc;
      return a.packageId.localeCompare(b.packageId);
    });
    for (let shipIdx = 0; shipIdx < ships.length; shipIdx++) {
      const s = ships[shipIdx]!;
      const isPrimaryShipForTrack = shipIdx === 0;
      const computeDeltaForShip = (curShip: ShipmentDoc) => {
        const initialCovered = new Set((curShip.reconciledBillKeys ?? []).flatMap(splitParts));
        const coveredParts = new Set(initialCovered), newKeys: string[] = [];
        const amountByPart: Record<string, number> = { ...(curShip.reconciledBillAmountsByKey ?? {}) };
        const existingTotal = typeof curShip.reconciledWaybillNetFen === "number"
          ? curShip.reconciledWaybillNetFen
          : (curShip.reconciledBillKeys?.length ? (curShip.shippingCostFen ?? 0) : 0);
        const orderedItems = [...billItems].sort((a, b) => {
          const pa = splitParts(a.key), pb = splitParts(b.key);
          const aSup = initialCovered.size > 0 && pa.length > 1 && [...initialCovered].every((p) => pa.includes(p)) ? 1 : 0;
          const bSup = initialCovered.size > 0 && pb.length > 1 && [...initialCovered].every((p) => pb.includes(p)) ? 1 : 0;
          if (aSup !== bSup) return bSup - aSup;
          return pb.length - pa.length;
        });
        let baseTotal = existingTotal, batchDelta = 0, usedSuperset = false, changed = false, partialOverlapConflict = false;
        for (const item of orderedItems) {
          const rawParts = splitRawParts(item.key);
          const parts = rawParts.map(canonicalizeBillPart);
          if (parts.every((p) => coveredParts.has(p))) continue;
          if (parts.every((p) => !coveredParts.has(p))) {
            batchDelta += item.costFen;
            if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
            if (parts.length === 1) amountByPart[parts[0]!] = item.costFen;
            for (let i = 0; i < parts.length; i++) { coveredParts.add(parts[i]!); newKeys.push(rawParts[i]!); }
            changed = true;
          } else if (coveredParts.size > 0 && [...coveredParts].every((p) => parts.includes(p))) {
            baseTotal = item.costFen; batchDelta = 0; usedSuperset = true;
            for (let i = 0; i < parts.length; i++) if (!coveredParts.has(parts[i]!)) { coveredParts.add(parts[i]!); newKeys.push(rawParts[i]!); }
            changed = true;
          } else {
            const alreadyInParts = parts.filter((p) => coveredParts.has(p));
            const uncoveredIdx = parts.map((p, idx) => (!coveredParts.has(p) ? idx : -1)).filter((idx) => idx >= 0);
            if (alreadyInParts.length > 0 && uncoveredIdx.length > 0 && alreadyInParts.every((p) => typeof amountByPart[p] === "number")) {
              const coveredSum = alreadyInParts.reduce((sum, p) => sum + amountByPart[p]!, 0);
              const uncoveredDelta = item.costFen - coveredSum;
              batchDelta += uncoveredDelta;
              if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
              if (uncoveredIdx.length === 1) amountByPart[parts[uncoveredIdx[0]!]!] = uncoveredDelta;
              for (const idx of uncoveredIdx) { coveredParts.add(parts[idx]!); newKeys.push(rawParts[idx]!); }
              changed = true;
            } else {
              partialOverlapConflict = true;
            }
          }
        }
        return { changed, newKeys, finalNet: baseTotal + batchDelta, batchDelta, usedSuperset, amountByPart, partialOverlapConflict };
      };
      let committed = false, skippedOrNoOp = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        const legacyEntries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: s.packageId });
        const step = await db.transaction(async (tx) => {
          const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s._id);
          if (!freshShip) return { kind: "noop" as const };
          const calc = computeDeltaForShip(freshShip);
          if (calc.partialOverlapConflict) {
            return { kind: "overlap_conflict" as const };
          }
          const ledgerTargetFen = isPrimaryShipForTrack ? calc.finalNet : 0;
          const currentLedgerNet = typeof freshShip.shipFeeLedgerNetFen === "number" ? freshShip.shipFeeLedgerNetFen : (freshShip.reconciledBillKeys?.length ? (freshShip.shippingCostFen ?? 0) : 0);
          const needsPrimaryShiftSync = ships.length > 1 && calc.finalNet >= 0 && (currentLedgerNet !== ledgerTargetFen || freshShip.reconciledWaybillNetFen !== calc.finalNet);
          if ((!calc.changed || calc.newKeys.length === 0) && !needsPrimaryShiftSync) {
            return { kind: "noop" as const };
          }
          if (!Number.isSafeInteger(calc.finalNet)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
          if (calc.finalNet < 0) {
            const curExistingTotal = typeof freshShip.reconciledWaybillNetFen === "number" ? freshShip.reconciledWaybillNetFen : (freshShip.reconciledBillKeys?.length ? (freshShip.shippingCostFen ?? 0) : 0);
            if (curExistingTotal === 0 && !calc.usedSuperset && calc.batchDelta < 0 && !billItems.some((it) => it.costFen > 0)) return { kind: "skip_reversal" as const };
            return { kind: "neg_error" as const, message: `运费账单运单 ${trackingNo} 对账后净运费为负：${calc.finalNet}` };
          }
          const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, freshShip.packageId);
          const led = await syncShipFeeLedgerTx(tx, {
            packageId: freshShip.packageId,
            legalEntityId: pkg?.legalEntityId,
            shipFeeLedgerSeq: freshShip.shipFeeLedgerSeq,
            shipFeeLedgerNetFen: freshShip.shipFeeLedgerNetFen,
            targetFen: ledgerTargetFen,
            creditAccount: LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR,
            memoBase: `抖店在线寄件运费对账（运单 ${trackingNo}）`,
            nowUtcMs: now,
            legacyEntries,
          });
          const nextReconciledKeys = [...(freshShip.reconciledBillKeys ?? []), ...calc.newKeys];
          await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
            shippingCostFen: asNonNegativeFen(ledgerTargetFen),
            reconciledBillKeys: nextReconciledKeys,
            reconciledWaybillNetFen: asNonNegativeFen(calc.finalNet),
            ...(Object.keys(calc.amountByPart).length > 0 ? { reconciledBillAmountsByKey: calc.amountByPart } : {}),
            shipFeeLedgerSeq: led.nextSeq,
            shipFeeLedgerNetFen: led.nextNetFen,
          }, now, "运费对账运单并发冲突");
          return { kind: "updated" as const };
        }).catch((err: unknown) => {
          if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 2) return { kind: "retry" as const };
          throw err;
        });
        if (step.kind === "updated") { committed = true; break; }
        if (step.kind === "overlap_conflict") {
          if (!casConflictTrackingNos.includes(trackingNo)) casConflictTrackingNos.push(trackingNo);
          skippedOrNoOp = true;
          break;
        }
        if (step.kind === "neg_error") {
          negativeNetErrors.push(step.message);
          if (!negativeNetTrackingNos.includes(trackingNo)) negativeNetTrackingNos.push(trackingNo);
          skippedOrNoOp = true;
          break;
        }
        if (step.kind === "skip_reversal") {
          skippedReversalCount++;
          if (!skippedOrphanReversalTrackingNos.includes(trackingNo)) skippedOrphanReversalTrackingNos.push(trackingNo);
          skippedOrNoOp = true;
          break;
        }
        if (step.kind === "noop") { skippedOrNoOp = true; break; }
      }
      if (committed) updatedCount++;
      else if (!skippedOrNoOp && !casConflictTrackingNos.includes(trackingNo)) casConflictTrackingNos.push(trackingNo);
    }
  });
  for (const negTrack of negativeNetTrackingNos) {
    await ensureCriticalAlertTicket(db, {
      _id: `tkt_dy_bill_neg_${negTrack}`,
      userId: "admin",
      role: "weaver",
      type: "other",
      relatedId: negTrack,
      nowUtcMs: now,
      content: `抖店运费账单运单 ${negTrack} 对账后净运费为负，已拦截记账，请核对账单明细后人工处理`,
    });
  }
  if (negativeNetErrors.length > 0 && !params.tolerateNegativeNet) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, negativeNetErrors.join("；"));
  }
  return { updatedCount, notFoundTrackingNos, casConflictTrackingNos, skippedReversalCount, skippedOrphanReversalTrackingNos, negativeNetTrackingNos };
}
export async function buildDoudianDispatchQueue(db: DbAdapter, params: { shopId?: string; nowUtcMs?: number; onlyEligibleNow?: boolean } = {}): Promise<DoudianDispatchGroup[]> {
  const now = params.nowUtcMs ?? Date.now(), targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const filtered = (await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: "ready_to_ship" }))
    .filter((p) => !hasActiveAftersaleFreeze(p) && !p.pendingRiskHoldReason && (!targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId));
  if (filtered.length === 0) return [];
  const weaverIds = [...new Set(filtered.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];
  const allExtIdxKeys = [...new Set(filtered.flatMap((p) => p.externalOrderIds).map((id) => externalOrderIndexId("douyin_online", id)))];
  const [weaverMap, shipMap, extIdxMap, weaverSendAddrs] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, filtered.map((p) => shipmentId(p._id))),
    allExtIdxKeys.length > 0 ? getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allExtIdxKeys) : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
    weaverIds.length > 0 ? findWhereChunked<AddressDoc>(db, COLLECTIONS.ADDRESSES, "ownerUserId", weaverIds, { type: "weaver_send" }) : Promise.resolve([] as AddressDoc[]),
  ]);
  const addrsByWeaver = new Map<string, AddressDoc[]>();
  for (const a of weaverSendAddrs) pushToMapList(addrsByWeaver, a.ownerUserId, a);
  const byWeaver = new Map<string, OrderPackageDoc[]>();
  for (const pkg of filtered) pushToMapList(byWeaver, pkg.assignedWeaverId ?? "unassigned", pkg);
  const groups: DoudianDispatchGroup[] = [];
  for (const [weaverId, pkgs] of byWeaver.entries()) {
    const w = weaverMap.get(weaverId), allExtIds: string[] = [], unscheduledExtIds: string[] = [];
    const sendAddr = w ? await resolveDefaultWeaverSendAddress(db, w, addrsByWeaver.get(weaverId) ?? []) : null;
    const expectedSenderAddress: ExpectedSenderAddress | undefined = sendAddr
      ? { province: sendAddr.province, city: sendAddr.city, contactPhoneLast4: sendAddr.contactPhone.replace(/\D/g, "").slice(-4) }
      : undefined;
    const skuSignatures = new Set<string>(), citySkuMap = new Map<string, Set<string>>();
    let pickupScheduledCount = 0, unscheduledPackageCount = 0, deferredPackageCount = 0, preferJdUrgentRelay = false, earliestDeadlineAt: number | undefined;
    const pkgRows = pkgs.map((p) => {
      const s = shipMap.get(shipmentId(p._id)), isScheduled = s?.status === "pickup_scheduled" || Boolean(s?.trackingNo);
      const dynamicUrgentJd = Boolean(
        s?.preferJdUrgentRelay ||
        hasUrgentDoudianRiskTag(p.doudianRiskTags) ||
        (typeof p.promisedShipDeadlineAt === "number" && p.promisedShipDeadlineAt - now < URGENT_JD_RELAY_HORIZON_MS),
      );
      const liveSchedule = !isScheduled ? computeDoudianPickupSchedule({ nowUtcMs: now, promisedShipDeadlineAt: p.promisedShipDeadlineAt, doudianRiskTags: p.doudianRiskTags }) : undefined;
      const effectiveEligibleAt = !isScheduled && liveSchedule && liveSchedule.dispatchEligibleAt <= now
        ? Math.min(s?.dispatchEligibleAt ?? now, now)
        : s?.dispatchEligibleAt;
      const isDeferred = !isScheduled && !dynamicUrgentJd && typeof effectiveEligibleAt === "number" && effectiveEligibleAt > now;
      if (s?.status === "pickup_scheduled" && s.trackingNo) pickupScheduledCount++;
      if (isDeferred) deferredPackageCount++;
      if (!isScheduled && (!params.onlyEligibleNow || !isDeferred)) {
        unscheduledPackageCount++; unscheduledExtIds.push(...p.externalOrderIds);
        if (dynamicUrgentJd) preferJdUrgentRelay = true;
      }
      if (typeof p.promisedShipDeadlineAt === "number" && (earliestDeadlineAt === undefined || p.promisedShipDeadlineAt < earliestDeadlineAt)) earliestDeadlineAt = p.promisedShipDeadlineAt;
      allExtIds.push(...p.externalOrderIds);
      const parentExternalOrderIds = p.externalOrderIds.map((extId) => safeTrimStr(extIdxMap.get(externalOrderIndexId("douyin_online", extId))?.parentExternalOrderId) || extId);
      const sig = p.itemsSnapshot.map((i) => `${i.skuCode}x${i.qty}`).join("+");
      skuSignatures.add(sig); addToMapSet(citySkuMap, `${p.buyerProvince}-${p.buyerCity}`, sig);
      return {
        packageId: p._id, externalOrderIds: p.externalOrderIds, parentExternalOrderIds, bagQrCode: p.bagQrCode, skuSummary: sig, buyerCity: `${p.buyerProvince}${p.buyerCity}`,
        trackingNo: s?.trackingNo, shipmentStatus: s?.status, ...(effectiveEligibleAt !== undefined ? { dispatchEligibleAt: effectiveEligibleAt } : {}),
        ...(s?.expectedPickupText ? { expectedPickupText: s.expectedPickupText } : {}), ...(dynamicUrgentJd ? { preferJdUrgentRelay: true } : {}),
        ...(s?.excludedCarriers?.length ? { excludedCarriers: s.excludedCarriers } : {}), ...(s?.reshipRequestedAt ? { reshipRequestedAt: s.reshipRequestedAt } : {}),
        ...(p.promisedShipDeadlineAt ? { promisedShipDeadlineAt: p.promisedShipDeadlineAt } : {}), ...(p.buyerNote ? { buyerNote: p.buyerNote } : {}),
        ...(p.doudianRiskTags?.length ? { doudianRiskTags: p.doudianRiskTags } : {}), ...(s?.courierName ? { courierName: s.courierName } : {}), ...(s?.courierPhone ? { courierPhone: s.courierPhone } : {}),
      };
    });
    if (params.onlyEligibleNow && unscheduledPackageCount === 0) continue;
    const riskLevel: MultiPackageRiskLevel = pkgs.length <= 1 ? "single" : [...citySkuMap.values()].some((set) => set.size > 1) ? "collision_high_risk" : skuSignatures.size > 1 ? "mixed_sku" : "same_sku";
    const syncState = w?.doudianAddrSyncState ?? "pending_sync", groupShopId = normalizeDoudianShopId(w?.doudianShopId ?? pkgs[0]?.doudianShopId);
    const blockedReason: DoudianDispatchGroup["blockedReason"] = syncState === "dirty_addr_changed" ? "dirty_addr_changed" : (syncState !== "synced" || !expectedSenderAddress) ? "not_synced" : undefined;
    groups.push({
      weaverId, weaverNo: w?.weaverNo ?? weaverId, doudianShopId: groupShopId,
      doudianAddressAlias: w?.doudianAddressAlias ?? `${groupShopId}-${w?.weaverNo ?? weaverId}-${w?.realName ?? "织女"}`,
      doudianAddrSyncState: syncState, ...(expectedSenderAddress ? { expectedSenderAddress } : {}),
      ...(blockedReason ? { blockedReason } : {}), ...(w?.blockedCarriers?.length ? { blockedCarriers: w.blockedCarriers } : {}),
      ...(preferJdUrgentRelay ? { preferJdUrgentRelay: true } : {}), ...(earliestDeadlineAt !== undefined ? { earliestDeadlineAt } : {}),
      packageCount: pkgs.length, pickupScheduledCount, unscheduledPackageCount, deferredPackageCount, riskLevel,
      commaOrderIds: allExtIds.join(","), unscheduledCommaOrderIds: unscheduledExtIds.join(","), packages: pkgRows,
    });
  }
  return groups.sort((a, b) => (a.earliestDeadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.earliestDeadlineAt ?? Number.MAX_SAFE_INTEGER) || b.packageCount - a.packageCount || a.weaverNo.localeCompare(b.weaverNo));
}
export async function getDoudianCopilotStateSnapshot(db: DbAdapter, params: { shopId?: string; nowUtcMs?: number } = {}) {
  const now = params.nowUtcMs ?? Date.now(), targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const matchShop = (p: OrderPackageDoc) => !targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId;
  const [activePkgs, pickupScheduledShips, allReadyGroups] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: { $in: ["confirming", "waiting_dispatch", "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship"] } }),
    db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
    buildDoudianDispatchQueue(db, { shopId: targetShopId, nowUtcMs: now, onlyEligibleNow: false }),
  ]);
  const scopedActive = activePkgs.filter(matchShop);
  const shipMap = new Map<string, ShipmentDoc>(pickupScheduledShips.map((s) => [s._id, s]));
  const shipByPkgId = new Map<string, ShipmentDoc>();
  for (const s of pickupScheduledShips) if (s.packageId) shipByPkgId.set(s.packageId, s);
  const activePkgIdSet = new Set(activePkgs.map((p) => p._id));
  const scheduledOtherPkgIds = [...new Set(pickupScheduledShips.map((s) => s.packageId).filter((id): id is string => Boolean(id) && !activePkgIdSet.has(id)))];
  const weaverIds = [...new Set(scopedActive.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];
  const [scheduledOtherPkgMap, weaverMap] = await Promise.all([
    scheduledOtherPkgIds.length > 0 ? getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, scheduledOtherPkgIds) : Promise.resolve(new Map<string, OrderPackageDoc>()),
    weaverIds.length > 0 ? getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds) : Promise.resolve(new Map<string, UserDoc>()),
  ]);
  const scopedCancelled = [...scheduledOtherPkgMap.values()].filter(
    (p) => p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made") && matchShop(p),
  );
  const knownActiveExternalOrderIds: string[] = [], pickupTrackingOrderIds: string[] = [];
  const autoReshipTasks: AutoReshipTaskItem[] = [], urgentCancelShipments: UrgentCancelShipmentTaskItem[] = [], flagSyncTasks: FlagSyncTaskItem[] = [];
  const autoReshipDirtyAlerts: Array<{ pkgId: string; weaverId: string; syncState: string }> = [];
  for (const pkg of scopedActive) {
    const s = pkg.status === "ready_to_ship" ? (shipMap.get(shipmentId(pkg._id)) ?? shipByPkgId.get(pkg._id)) : undefined;
    const isScheduled = s?.status === "pickup_scheduled" && Boolean(s.trackingNo);
    if (!pkg.earlyRefundPendingAt && !isScheduled) knownActiveExternalOrderIds.push(...pkg.externalOrderIds);
    if (isScheduled && s?.trackingNo) {
      pickupTrackingOrderIds.push(...pkg.externalOrderIds);
      if (pkg.aftersaleState === "cancel_pickup_pending" || Boolean(pkg.earlyRefundPendingAt)) {
        urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo, reason: pkg.aftersaleState === "cancel_pickup_pending" ? (pkg.aftersaleNote || "买家已确认退单，需取消未揽收寄件退预扣") : "买家退单需取消未揽收寄件退预扣" });
      } else if (!(pkg.aftersaleState && pkg.aftersaleState !== "resolved") && (s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT && pkg.assignedWeaverId) {
        const scheduledAt = s.pickupScheduledAt ?? s.updatedAt;
        const elapsedWait = Math.max(0, now - scheduledAt);
        const minNearDeadlineWait = s.carrierCode === "jd" ? AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS : AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS;
        const overdue = elapsedWait >= 6 * HOUR_MS;
        const nearDeadline = typeof pkg.promisedShipDeadlineAt === "number" && pkg.promisedShipDeadlineAt - now <= 6 * HOUR_MS && elapsedWait >= minNearDeadlineWait;
        if (s.reshipRequestedAt || overdue || nearDeadline) {
          const w = weaverMap.get(pkg.assignedWeaverId);
          if (w?.doudianAddrSyncState !== "synced") {
            autoReshipDirtyAlerts.push({ pkgId: pkg._id, weaverId: pkg.assignedWeaverId, syncState: w?.doudianAddrSyncState ?? "pending_sync" });
          } else {
            autoReshipTasks.push({
              packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, weaverId: pkg.assignedWeaverId, weaverNo: w?.weaverNo ?? pkg.assignedWeaverId,
              doudianAddressAlias: w?.doudianAddressAlias ?? s.doudianAddressAlias ?? pkg.assignedWeaverId, trackingNo: s.trackingNo, failedCarrierCode: s.carrierCode,
              excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])], blockedCarriers: w?.blockedCarriers ?? [],
              preferJdUrgentRelay: Boolean(nearDeadline), reason: s.reshipReason || (nearDeadline ? "临近揽收超时红线自动换快递" : "超过 6 小时未揽收自动换快递"),
            });
          }
        }
      }
    }
    const desiredFlag = computeDesiredDoudianFlagColor(pkg);
    if (desiredFlag !== (pkg.syncedDoudianFlagColor ?? "none") && pkg.externalOrderIds.length > 0 && !isScheduled) flagSyncTasks.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, flagColor: desiredFlag });
  }
  if (autoReshipDirtyAlerts.length > 0) {
    await runBounded(autoReshipDirtyAlerts, 8, async (al) => {
      await ensureCriticalAlertTicket(db, {
        _id: `tkt_reship_addr_dirty_${al.pkgId}`, userId: al.weaverId, role: "weaver", type: "order_issue", relatedId: al.pkgId, nowUtcMs: now,
        content: `包裹 ${al.pkgId} 触发自动换快递，但承接织女（${al.weaverId}）的抖店退换货地址同步状态为 ${al.syncState}（非 synced），已拦截自动换发防寄回旧址，请先完成抖店地址同步后再换发`,
      });
    });
  }
  if (autoReshipTasks.length > 0) {
    const reshipExtKeys = [...new Set(autoReshipTasks.flatMap((t) => t.externalOrderIds).map((id) => externalOrderIndexId("douyin_online", id)))];
    const reshipIdxMap = reshipExtKeys.length > 0 ? await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, reshipExtKeys) : new Map<string, ExternalOrderIndexDoc>();
    for (const task of autoReshipTasks) {
      task.parentExternalOrderIds = task.externalOrderIds.map((extId) => safeTrimStr(reshipIdxMap.get(externalOrderIndexId("douyin_online", extId))?.parentExternalOrderId) || extId);
    }
  }
  for (const pkg of scopedCancelled) {
    const s = shipMap.get(shipmentId(pkg._id)) ?? shipByPkgId.get(pkg._id);
    if (s?.status === "pickup_scheduled" && s.trackingNo) urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo, reason: "包裹已取消但抖店运单仍处于待揽收，需取消寄件退回预扣" });
  }
  const readyDispatchGroups = allReadyGroups.map((g) => {
    const eligiblePkgs = g.packages.filter((p) => !(p.shipmentStatus === "pickup_scheduled" || Boolean(p.trackingNo)) && !(typeof p.dispatchEligibleAt === "number" && p.dispatchEligibleAt > now));
    return { ...g, unscheduledPackageCount: eligiblePkgs.length, unscheduledCommaOrderIds: [...new Set(eligiblePkgs.flatMap((p) => p.externalOrderIds))].join(","), packages: eligiblePkgs };
  }).filter((g) => g.unscheduledPackageCount > 0);
  return {
    knownActiveExternalOrderIds: [...new Set(knownActiveExternalOrderIds)], readyDispatchGroups,
    deferredDispatchCount: allReadyGroups.reduce((sum, g) => sum + (g.deferredPackageCount ?? 0), 0),
    autoReshipTasks, urgentCancelShipments, flagSyncTasks, pickupTrackingOrderIds: [...new Set(pickupTrackingOrderIds)],
  };
}
export async function recordAutoReshipOutcome(
  db: DbAdapter,
  params: { packageId: string; failedCarrierCode?: string; newTrackingNo: string; newCarrierCode?: string; courierName?: string; courierPhone?: string; stationPhone?: string; nowUtcMs?: number },
): Promise<{ shipment: ShipmentDoc; carrierAutoBlocked?: string }> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrack = safeTrimStr(params.newTrackingNo);
  if (cleanTrack.length < 6) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "新运单号格式非法");
  const failedCarrier = safeTrimStr(params.failedCarrierCode) || undefined, nextCarrier = safeTrimStr(params.newCarrierCode) || undefined;
  const [pkg, ship] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId), db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId))]);
  if (!pkg || !ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应包裹或运单");
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹存在进行中的售后或退单，禁止自动换发新快递");
  if (pkg.status !== "ready_to_ship") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许自动换发新快递`);
  const reshipPatch = {
    trackingNo: cleanTrack, carrierCode: nextCarrier ?? ship.carrierCode, courierName: safeTrimStr(params.courierName) || undefined,
    courierPhone: safeTrimStr(params.courierPhone) || undefined, stationPhone: safeTrimStr(params.stationPhone) || undefined,
    labelVerifiedAt: undefined, anomalyTypes: undefined, pickupScheduledAt: now,
    ...(ship.trackingNo && ship.trackingNo !== cleanTrack ? { voidedTrackingNos: [...new Set([...(ship.voidedTrackingNos ?? []), ship.trackingNo])] } : {}),
    expectedPickupText: params.courierName ? `已换发${nextCarrier || "快递"}，预计今日上门（${params.courierName}）` : "已自动换发另一家快递，预计今日上门取件",
    excludedCarriers: [...new Set([...(ship.excludedCarriers ?? []), ...(failedCarrier ? [failedCarrier] : [])])],
    autoReshipCount: (ship.autoReshipCount ?? 0) + 1, reshipRequestedAt: undefined, reshipReason: undefined,
  };
  const updatedShip = await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || freshPkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "包裹状态已变更或存在进行中售后，禁止自动换发新快递");
    const baseShip = ship.status === "pickup_scheduled" ? await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", undefined, now, "更新换发运单发生并发冲突") : ship;
    return mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, baseShip, "pickup_scheduled", reshipPatch, now, "更新换发运单发生并发冲突");
  });
  let carrierAutoBlocked: string | undefined;
  if (failedCarrier && pkg.assignedWeaverId) {
    const updUser = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => {
      const nextCount = (u.carrierNoShowCounts?.[failedCarrier] ?? 0) + 1, prevBlocked = u.blockedCarriers ?? [];
      const shouldBlock = nextCount >= CARRIER_AUTO_BLOCK_THRESHOLD && !prevBlocked.includes(failedCarrier);
      if (shouldBlock) carrierAutoBlocked = failedCarrier;
      return { ...u, carrierNoShowCounts: { ...(u.carrierNoShowCounts ?? {}), [failedCarrier]: nextCount }, ...(shouldBlock ? { blockedCarriers: [...prevBlocked, failedCarrier] } : {}), updatedAt: now };
    });
    if (!updUser.updated) carrierAutoBlocked = undefined;
  }
  return { shipment: updatedShip, ...(carrierAutoBlocked ? { carrierAutoBlocked } : {}) };
}
export async function recordAutoReshipCancelOnly(
  db: DbAdapter,
  params: { packageId: string; failedCarrierCode?: string; reason?: string; nowUtcMs?: number },
): Promise<{ shipment: ShipmentDoc; carrierAutoBlocked?: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const failedCarrier = safeTrimStr(params.failedCarrierCode) || undefined;
  const [pkg, ship] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId), db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId))]);
  if (!pkg || !ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应包裹或运单");
  if (pkg.status !== "ready_to_ship" && pkg.status !== "manual_hold") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许释放已撤件运单`);
  const effectiveFailedCarrier = failedCarrier ?? ship.carrierCode;
  const resetPatch = {
    trackingNo: undefined, carrierCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
    labelVerifiedAt: undefined, anomalyTypes: undefined, pickupScheduledAt: undefined, reshipRequestedAt: undefined, reshipReason: undefined,
    ...(ship.trackingNo ? { voidedTrackingNos: [...new Set([...(ship.voidedTrackingNos ?? []), ship.trackingNo])] } : {}),
    expectedPickupText: safeTrimStr(params.reason) || "原快递已取消，等待重新安排上门取件",
    excludedCarriers: [...new Set([...(ship.excludedCarriers ?? []), ...(effectiveFailedCarrier ? [effectiveFailedCarrier] : [])])],
    autoReshipCount: (ship.autoReshipCount ?? 0) + 1,
  };
  const updatedShip = await db.transaction(async (tx) => {
    const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
    if (!freshShip) throw new AppError(ERROR_CODES.NOT_FOUND, "运单不存在");
    if (freshShip.status === "ready_to_ship" && !freshShip.trackingNo) return freshShip;
    if (freshShip.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `运单当前状态 ${freshShip.status} 不可释放为待重发`);
    return mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, "ready_to_ship", resetPatch, now, "释放换发运单发生并发冲突");
  });
  let carrierAutoBlocked: string | undefined;
  if (effectiveFailedCarrier && pkg.assignedWeaverId) {
    const updUser = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => {
      const nextCount = (u.carrierNoShowCounts?.[effectiveFailedCarrier] ?? 0) + 1, prevBlocked = u.blockedCarriers ?? [];
      const shouldBlock = nextCount >= CARRIER_AUTO_BLOCK_THRESHOLD && !prevBlocked.includes(effectiveFailedCarrier);
      if (shouldBlock) carrierAutoBlocked = effectiveFailedCarrier;
      return { ...u, carrierNoShowCounts: { ...(u.carrierNoShowCounts ?? {}), [effectiveFailedCarrier]: nextCount }, ...(shouldBlock ? { blockedCarriers: [...prevBlocked, effectiveFailedCarrier] } : {}), updatedAt: now };
    });
    if (!updUser.updated) carrierAutoBlocked = undefined;
  }
  return { shipment: updatedShip, ...(carrierAutoBlocked ? { carrierAutoBlocked } : {}) };
}
export async function recordSyncedDoudianFlags(db: DbAdapter, params: { items: ReadonlyArray<{ packageId: string; flagColor: DoudianInternalFlagColor }>; nowUtcMs?: number }): Promise<{ updatedCount: number }> {
  const now = params.nowUtcMs ?? Date.now();
  let updatedCount = 0;
  for (const it of params.items) {
    const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, it.packageId);
    if (pkg && pkg.syncedDoudianFlagColor !== it.flagColor && (await casPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, { syncedDoudianFlagColor: it.flagColor }, now)).updated) updatedCount++;
  }
  return { updatedCount };
}
export async function lookupDoudianOrderFulfillmentCard(db: DbAdapter, params: { externalOrderId: string }) {
  const extId = safeTrimStr(params.externalOrderId);
  if (!extId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "externalOrderId 不能为空");
  const idx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId))
    ?? await findFirst<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, { parentExternalOrderId: extId });
  const pkg = idx ? await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId) : null;
  if (!pkg) return { found: false as const, externalOrderId: extId };
  const [ship, weaver, reviews] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.assignedWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId) : Promise.resolve(null),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc" }),
  ]);
  reviews.sort((a, b) => b.createdAt - a.createdAt);
  return {
    found: true as const, externalOrderId: extId, packageId: pkg._id, packageStatus: pkg.status, weaverNo: weaver?.weaverNo,
    startedMakingAt: pkg.acceptedAt, isMakingOrPast: !["confirming", "waiting_dispatch", "offered", "cancelled_full"].includes(pkg.status),
    skuSummary: pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode} ×${i.qty}`).join(" / "),
    bagQrCode: pkg.bagQrCode, trackingNo: ship?.trackingNo, carrierCode: ship?.carrierCode, shipmentStatus: ship?.status,
    pickedUpAt: ship?.pickedUpAt, signedAt: pkg.signedAt, sealedPhotoFileId: ship?.sealedPhotoFileId, qcPhotos: reviews[0]?.photoSlots, anomalyTypes: ship?.anomalyTypes,
  };
}
export async function batchLookupDoudianOrderFulfillmentCards(db: DbAdapter, params: { externalOrderIds: readonly string[] }) {
  const uniqueIds = [...new Set((params.externalOrderIds ?? []).map(safeTrimStr).filter(Boolean))].slice(0, 200);
  const cards: Record<string, Awaited<ReturnType<typeof lookupDoudianOrderFulfillmentCard>>> = {};
  await runBounded(uniqueIds, 20, async (externalOrderId) => { cards[externalOrderId] = await lookupDoudianOrderFulfillmentCard(db, { externalOrderId }); });
  return { cards };
}
export async function resetCancelledDouyinPickup(
  db: DbAdapter,
  params: { packageId?: string; trackingNo?: string; reason?: string; nowUtcMs?: number },
): Promise<{ reset: boolean; alreadyReset: boolean; packageId: string; voidedTrackingNo?: string; shipment: ShipmentDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const reqPkgId = safeTrimStr(params.packageId), reqTrack = safeTrimStr(params.trackingNo);
  if (!reqPkgId && !reqTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供 packageId 或 trackingNo");
  let ship: ShipmentDoc | null = reqPkgId ? await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(reqPkgId)) : null;
  if (!ship && reqTrack) {
    ship = await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { trackingNo: reqTrack });
    if (!ship) ship = await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { voidedTrackingNos: reqTrack });
  }
  const targetPkgId = reqPkgId || ship?.packageId || "";
  if (!targetPkgId) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到对应运单或包裹（${reqTrack || reqPkgId}）`);
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, targetPkgId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `包裹不存在 (${targetPkgId})`);
  if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅支持抖店在线寄件包裹重置已取消运单");
  if (!ship) ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  if (!ship) throw new AppError(ERROR_CODES.NOT_FOUND, `运单不存在 (${pkg._id})`);
  if (ship.status === "ready_to_ship" && !ship.trackingNo) {
    return { reset: false, alreadyReset: true, packageId: pkg._id, ...(reqTrack ? { voidedTrackingNo: reqTrack } : {}), shipment: ship };
  }
  if (pkg.status !== "ready_to_ship" || ship.status !== "pickup_scheduled") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前状态不可重置待重发（包裹 ${pkg.status} / 运单 ${ship.status}）`);
  }
  if (reqTrack && ship.trackingNo && ship.trackingNo !== reqTrack) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `当前绑定运单 ${ship.trackingNo} 与待重置运单 ${reqTrack} 不一致`);
  }
  const updated = await db.transaction(async (tx) => {
    const curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship!._id);
    if (!curShip) throw new AppError(ERROR_CODES.NOT_FOUND, `运单不存在 (${ship!._id})`);
    if (curShip.status === "ready_to_ship" && !curShip.trackingNo) return { reset: false, ship: curShip, voidedTrack: reqTrack || undefined };
    if (curShip.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单状态已变更为 ${curShip.status}`);
    if (reqTrack && curShip.trackingNo && curShip.trackingNo !== reqTrack) throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单号已更新为 ${curShip.trackingNo}`);
    const txVoidedTrack = curShip.trackingNo?.trim() || reqTrack || undefined;
    const txNextVoided = txVoidedTrack ? [...new Set([...(curShip.voidedTrackingNos ?? []), txVoidedTrack])] : curShip.voidedTrackingNos;
    const moved = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "ready_to_ship", {
      trackingNo: undefined,
      carrierCode: undefined,
      courierName: undefined,
      courierPhone: undefined,
      stationPhone: undefined,
      anomalyTypes: undefined,
      expectedPickupText: undefined,
      pickupScheduledAt: undefined,
      labelVerifiedAt: undefined,
      reshipRequestedAt: undefined,
      reshipReason: undefined,
      ...(txNextVoided ? { voidedTrackingNos: txNextVoided } : {}),
    }, now);
    return { reset: true, ship: moved, voidedTrack: txVoidedTrack };
  });
  return { reset: updated.reset, alreadyReset: !updated.reset, packageId: pkg._id, ...(updated.voidedTrack ? { voidedTrackingNo: updated.voidedTrack } : {}), shipment: updated.ship };
}
import crypto from "node:crypto";
import {
  AUTO_RESHIP_MAX_COUNT, CARRIER_AUTO_BLOCK_THRESHOLD, COLLECTIONS, DAY_MS, EARLY_MAKE_REFUND_WINDOW_MS, HOUR_MS, ORDER_PACKAGE_STATUS_SPEC,
  REGION_PROTECT_WINDOW_MS, AppError, ERROR_CODES, ZERO_FEN, asNonNegativeFen, SHIPMENT_STATUS_SPEC, canTransition, classifyDoudianPreDispatchAction,
  computeDesiredDoudianFlagColor, isCorruptedExcelOrderId, isUrgentBreakRegionProtect, normalizeDoudianShopId, type DoudianInternalFlagColor, type Fen,
  type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc, type PackageItemSnapshot, type PhotoReviewDoc, type ShipmentDoc, type StyleDoc,
  type TicketDoc, type UserDoc
} from "@wxtz/shared";
import { ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBounded } from "../kit/concurrency.ts";
import { findFirst, findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { externalOrderIndexId, newOrderId, newPackageId, shipmentId, weaverStockId } from "../kit/ids.ts";
import {
  CLEAR_AFTERSALE_PATCH, addToMapSet, buildPackageItemSnapshot, cancelPackageShipmentAndStickerTx, cancelPendingDispatchOfferTx, casPatchDoc,
  closeOpenQcReviewsTx, detachOrderFromItems, hasActiveAftersaleFreeze, insertSplitCancelledPackageTx, markPackageOrdersFulfilledTx,
  markPackageOrdersRefundedTx, pushToMapList
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { applyShippedWeaverStatsBatch } from "../kit/speed.ts";
import { isRestockableStyle, releaseReservationsByDocIdsTx, restockFilteredItemsTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";

export interface DouyinOrderCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; skuCode: string; qty: number; paidFen: number;
  province: string; city: string; maskedName: string; maskedPhone: string;
  doudianShopId?: string; trackingNo?: string; pickedUpAtMs?: number; signedAtMs?: number;
  anomalyTypes?: string[]; shippingCostFen?: number; promisedShipDeadlineAt?: number;
  doudianRiskTags?: string[]; buyerNote?: string; courierName?: string; courierPhone?: string; stationPhone?: string;
}
export interface DouyinRefundCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; refundStatus: "refunding" | "refunded";
  stage?: "pending_review" | "confirmed"; returnTrackingNo?: string; reason?: string;
}
export interface DouyinImportPreview {
  valid: boolean; blockingErrors: string[]; newOrderCount: number;
  mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number;
}
export interface DouyinLogisticsCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; trackingNo?: string; carrierCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string;
  pickedUpAtMs?: number; signedAtMs?: number; anomalyTypes?: string[]; shippingCostFen?: number;
}
export interface DouyinShippingBillInputRow { trackingNo: string; totalCostFen: number; billKey?: string }
export type MultiPackageRiskLevel = "single" | "same_sku" | "mixed_sku" | "collision_high_risk";
export interface DoudianDispatchGroup {
  weaverId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string;
  doudianAddrSyncState: UserDoc["doudianAddrSyncState"] | "pending_sync";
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
  packageId: string; externalOrderIds: string[]; weaverId: string; weaverNo: string; doudianAddressAlias: string;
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
const CLOSED_AFTERSALE_UNFREEZE_STATES: ReadonlySet<string> = new Set(["pending_review", "in_transit_intercept", "signed_return_pending"]);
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
async function ensureCriticalAlertTicket(
  db: DbAdapter,
  p: { _id: string; userId: string; role: TicketDoc["role"]; type: TicketDoc["type"]; relatedId: string; content: string; nowUtcMs: number },
): Promise<boolean> {
  const inserted = await ensureIdempotentAlertTicket(db, p);
  await db.atomicUpdate<TicketDoc>(
    COLLECTIONS.TICKETS, p._id, (cur) => cur.alertSeverity !== "critical",
    (cur) => ({ ...cur, alertSeverity: "critical", version: cur.version + 1, updatedAt: p.nowUtcMs }),
  );
  return inserted;
}
const canMergeIntoConfirming = (
  p: OrderPackageDoc, now: number, itemMin: number, maxMin: number, shopId: string, entityId?: string, sameParent = false,
): boolean => {
  const statusOk = p.status === "confirming" || (sameParent && p.status === "manual_hold" && !p.assignedWeaverId);
  const timeOk = sameParent ? now <= p.dispatchableAt : now < p.dispatchableAt;
  const minOk = sameParent ? true : p.totalMin + itemMin <= maxMin;
  return statusOk && !hasActiveAftersaleFreeze(p) && timeOk && minOk &&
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
    allIdxKeys.push(externalOrderIndexId("douyin_online", rid));
    if (rParentId && !isCorruptedExcelOrderId(rParentId)) allIdxKeys.push(externalOrderIndexId("douyin_online", rParentId));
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
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen">,
  overwriteTracking: boolean, targetStatus?: "pickup_scheduled" | "in_transit" | "signed",
) {
  const mergedAnomalies = mergeAnomalyTypes(ship?.anomalyTypes, meta.anomalyTypes);
  const trackingNo = overwriteTracking ? meta.trackingNo ?? ship?.trackingNo : ship?.trackingNo ?? meta.trackingNo;
  const carrierCode = overwriteTracking ? meta.carrierCode ?? ship?.carrierCode : ship?.carrierCode ?? meta.carrierCode;
  const courierName = meta.courierName || ship?.courierName, courierPhone = meta.courierPhone || ship?.courierPhone, stationPhone = meta.stationPhone || ship?.stationPhone;
  const isReplaced = Boolean(ship && ship.reshipRequestedAt !== undefined && trackingNo && trackingNo !== ship.trackingNo);
  const commonPatch = {
    trackingNo, carrierCode, ...(courierName ? { courierName } : {}), ...(courierPhone ? { courierPhone } : {}), ...(stationPhone ? { stationPhone } : {}),
    ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}), ...(meta.shippingCostFen !== undefined ? { shippingCostFen: meta.shippingCostFen } : {}),
    ...(targetStatus === "in_transit" || targetStatus === "signed" || isReplaced ? { reshipRequestedAt: undefined, reshipReason: undefined } : {}),
    ...(isReplaced ? { autoReshipCount: (ship!.autoReshipCount ?? 0) + 1 } : {}),
  };
  const changed = !ship || trackingNo !== ship.trackingNo || carrierCode !== ship.carrierCode || courierName !== ship.courierName ||
    courierPhone !== ship.courierPhone || stationPhone !== ship.stationPhone || (meta.shippingCostFen !== undefined && ship.shippingCostFen !== meta.shippingCostFen) ||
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
    await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, fresh);
    return { ship: fresh, moved: true };
  }
  if (opts.targetStatus && (!opts.onlyFromStatus || ship.status === opts.onlyFromStatus) && canTransition(SHIPMENT_STATUS_SPEC, ship.status, opts.targetStatus)) {
    const setPickedUp = opts.pickedUpAt !== undefined && (!opts.preservePickedUpAt || !ship.pickedUpAt);
    const sTr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, opts.targetStatus, { ...commonPatch, ...(setPickedUp ? { pickedUpAt: opts.pickedUpAt } : {}) }, meta.now);
    return { ship: sTr.doc ?? ship, moved: Boolean(sTr.moved && sTr.doc) };
  }
  if ((opts.targetStatus && !(opts.patchIfAtTarget && ship.status === opts.targetStatus)) || !changed) return { ship, moved: false };
  return { ship: (await casPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, commonPatch, meta.now)).doc ?? ship, moved: false };
}
function isLogisticsSyncNoOp(
  pkg: OrderPackageDoc, ship: ShipmentDoc | undefined,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen">,
  pickedUpAtMs: number | undefined, signedAtMs: number | undefined,
): boolean {
  const hasRealPickup = Boolean(pickedUpAtMs || signedAtMs), st = pkg.status;
  if (st === "cancelled_full" || st === "cancelled_made") {
    if (!meta.trackingNo) return true;
    if (ship && ship.status === "cancelled" && ship.trackingNo === meta.trackingNo && pkg.aftersaleState === "resolved" && !hasRealPickup) return true;
    if (ship && ship.trackingNo === meta.trackingNo && !hasRealPickup && ship.status === "pickup_scheduled" && pkg.aftersaleState === "cancel_pickup_pending") return true;
    return false;
  }
  if ((st !== "ready_to_ship" && st !== "shipped" && st !== "signed") || (ship && (ship.status === "cancelled" || ship.status === "lost_or_damaged"))) return true;
  if ((st === "shipped" && pkg.aftersaleState === "cancel_pickup_pending") || (st === "signed" && (pkg.aftersaleState === "cancel_pickup_pending" || pkg.aftersaleState === "in_transit_intercept"))) return false;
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
): Promise<void> {
  const cleanTracking = row.trackingNo?.trim() || undefined, cleanCarrier = row.carrierCode?.trim() || undefined;
  const cleanCourierName = row.courierName?.trim() || undefined, cleanCourierPhone = row.courierPhone?.trim() || undefined, cleanStationPhone = row.stationPhone?.trim() || undefined;
  const { pickedUpAtMs, signedAtMs } = row, hasRealPickup = Boolean(pickedUpAtMs || signedAtMs);
  const cleanCostFen = row.shippingCostFen !== undefined ? asNonNegativeFen(row.shippingCostFen) : undefined;
  const hasMeta = cleanCostFen !== undefined || Boolean(row.anomalyTypes?.length || cleanTracking || cleanCarrier || cleanCourierName || cleanCourierPhone || cleanStationPhone);
  if (!hasRealPickup && !hasMeta) return;
  const sId = shipmentId(packageId);
  const meta: ShipmentMetaInput = { shipId: sId, packageId, trackingNo: cleanTracking, carrierCode: cleanCarrier, courierName: cleanCourierName, courierPhone: cleanCourierPhone, stationPhone: cleanStationPhone, anomalyTypes: row.anomalyTypes, shippingCostFen: cleanCostFen, now };
  const pkgHint = pkgCache.get(packageId);
  if (pkgHint) {
    if (shipCache !== undefined) { if (isLogisticsSyncNoOp(pkgHint, shipCache.get(sId), meta, pickedUpAtMs, signedAtMs)) return; }
    else {
      const st = pkgHint.status;
      const isCancelledWithTrack = (st === "cancelled_full" || st === "cancelled_made") && Boolean(cleanTracking);
      const canAdvance = (st === "ready_to_ship" && (Boolean(cleanTracking) || hasRealPickup)) || (Boolean(signedAtMs) && st === "shipped");
      const needsAftersaleUpgrade = (st === "shipped" && pkgHint.aftersaleState === "cancel_pickup_pending") || (st === "signed" && (pkgHint.aftersaleState === "cancel_pickup_pending" || pkgHint.aftersaleState === "in_transit_intercept"));
      if (!isCancelledWithTrack && !canAdvance && !needsAftersaleUpgrade && !((st === "ready_to_ship" || st === "shipped" || st === "signed") && hasMeta)) return;
    }
  }
  const res = await db.transaction(async (tx) => {
    let curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    if (!curPkg) return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: undefined as OrderPackageDoc | undefined, latestShip: undefined as ShipmentDoc | undefined, cancelledLiveTrackAlert: undefined as { trackingNo: string; pkgStatus: OrderPackageDoc["status"]; weaverId?: string } | undefined };
    let curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
    if ((curPkg.status === "cancelled_full" || curPkg.status === "cancelled_made") && cleanTracking) {
      if (curShip && curShip.status === "cancelled" && curShip.trackingNo === cleanTracking && curPkg.aftersaleState === "resolved" && !hasRealPickup) {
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
        await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, freshShip);
        curShip = freshShip;
      } else {
        const shipPatch = {
          ...commonPatch, status: shipTarget,
          ...(hasRealPickup ? { pickedUpAt: curShip.pickedUpAt ?? pickedUpAtMs ?? signedAtMs ?? now } : {}),
        };
        curShip = (await casPatchDoc(tx, COLLECTIONS.SHIPMENTS, curShip, shipPatch, now)).doc ?? curShip;
      }
      const pkgUpd = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, {
        aftersaleState: pkgAftersale,
        aftersaleOrderIds: curPkg.aftersaleOrderIds?.length ? curPkg.aftersaleOrderIds : curPkg.externalOrderIds,
        aftersaleRequestedAt: curPkg.aftersaleRequestedAt ?? now,
        aftersaleNote: `已取消包裹收到抖店活跃运单 ${cleanTracking}，已置为待撤件/拦截告警，请立即处理`,
      }, now);
      if (pkgUpd.doc) curPkg = pkgUpd.doc;
      return {
        pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip ?? undefined,
        cancelledLiveTrackAlert: { trackingNo: cleanTracking, pkgStatus: curPkg.status, weaverId: curPkg.assignedWeaverId },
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
    if (hasRealPickup && curPkg.status === "ready_to_ship") {
      const effectivePickupMs = pickedUpAtMs ?? signedAtMs ?? now;
      const shipAftersalePatch = curPkg.aftersaleState === "cancel_pickup_pending"
        ? { aftersaleState: "in_transit_intercept" as const, aftersaleNote: curPkg.aftersaleNote || "物流回导检测到快递已揽收，已自动升格为在途拦截" }
        : {};
      const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "shipped", { shippedAt: effectivePickupMs, ...shipAftersalePatch }, now);
      if (tr.moved && tr.doc) {
        shippedMoved = true; curPkg = tr.doc;
        curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "in_transit", createIfMissing: true, overwriteTracking: true, pickedUpAt: effectivePickupMs })).ship;
      }
    }
    if (signedAtMs && curPkg.status === "shipped") {
      const signAftersalePatch = curPkg.aftersaleState === "cancel_pickup_pending" || curPkg.aftersaleState === "in_transit_intercept"
        ? { aftersaleState: "signed_return_pending" as const, aftersaleNote: curPkg.aftersaleNote || "物流回导检测到包裹已签收，已自动升格为签收退货待处理" }
        : {};
      const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "signed", { signedAt: signedAtMs, settleEligibleAt: signedAtMs + 7 * DAY_MS, ...signAftersalePatch }, now);
      if (tr.moved && tr.doc) {
        signedMoved = true; curPkg = tr.doc;
        curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "signed", overwriteTracking: true, pickedUpAt: pickedUpAtMs, preservePickedUpAt: true })).ship;
        await markPackageOrdersFulfilledTx(tx, curPkg, now);
      }
    }
    if (curPkg.status === "shipped" && curPkg.aftersaleState === "cancel_pickup_pending") {
      const upd = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, { aftersaleState: "in_transit_intercept", aftersaleNote: curPkg.aftersaleNote || "物流回导检测到快递已揽收，已自动升格为在途拦截" }, now);
      if (upd.doc) curPkg = upd.doc;
    } else if (curPkg.status === "signed" && (curPkg.aftersaleState === "cancel_pickup_pending" || curPkg.aftersaleState === "in_transit_intercept")) {
      const upd = await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, { aftersaleState: "signed_return_pending", aftersaleNote: curPkg.aftersaleNote || "物流回导检测到包裹已签收，已自动升格为签收退货待处理" }, now);
      if (upd.doc) curPkg = upd.doc;
    }
    if (!pickupScheduledMoved && !shippedMoved && !signedMoved && hasMeta && (curPkg.status === "ready_to_ship" || curPkg.status === "shipped" || curPkg.status === "signed")) {
      curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { overwriteTracking: false })).ship;
    }
    return { pickupScheduledMoved, shippedMoved, signedMoved, latestPkg: curPkg, latestShip: curShip ?? undefined, cancelledLiveTrackAlert: undefined };
  });
  if (res.cancelledLiveTrackAlert) {
    await ensureCriticalAlertTicket(db, {
      _id: `tkt_dy_cancelled_live_track_${packageId}_${res.cancelledLiveTrackAlert.trackingNo}`,
      userId: res.cancelledLiveTrackAlert.weaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: packageId, nowUtcMs: now,
      content: `已取消包裹 ${packageId}（状态 ${res.cancelledLiveTrackAlert.pkgStatus}）收到抖店活跃运单 ${res.cancelledLiveTrackAlert.trackingNo}，已置为 cancel_pickup_pending，请立即撤件并提醒织女勿交快递员`,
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
}
const patchPkgAftersaleTx = (
  tx: DbAdapter, pkg: OrderPackageDoc, state: NonNullable<OrderPackageDoc["aftersaleState"]>, mergedOrderIds: string[],
  now: number, extra?: { note?: string; retTrack?: string; guard?: (cur: OrderPackageDoc) => boolean },
): Promise<boolean> =>
  casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, {
    aftersaleState: state, aftersaleOrderIds: mergedOrderIds, aftersaleRequestedAt: pkg.aftersaleRequestedAt ?? now,
    ...(extra?.retTrack ? { aftersaleReturnTrackingNo: extra.retTrack } : {}), ...(extra?.note ? { aftersaleNote: extra.note } : {}),
  }, now, extra?.guard).then((r) => r.updated);
export async function commitDouyinImport(
  db: DbAdapter,
  params: {
    orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; closedRefundExternalIds?: readonly string[];
    confirmZeroRefundsToday?: boolean; legalEntityId?: string; doudianShopId?: string; dispatchableAtMs: number;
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
  const resolveRefundMatches = (r: DouyinRefundCsvRow): ExternalOrderIndexDoc[] => {
    const rid = safeTrimStr(r.externalOrderId);
    const direct = refundResolvedMap.get(rid);
    if (direct?.length) return direct;
    const rpid = safeTrimStr(r.parentExternalOrderId);
    return rpid ? (refundResolvedMap.get(rpid) ?? []) : [];
  };
  const activeRefundChildIds = new Set<string>(), activeRefundParentIds = new Set<string>(), activeRefundPkgIds = new Set<string>();
  for (const r of refundRows) {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    if (!rid) continue;
    activeRefundChildIds.add(rid);
    if (rpid) activeRefundParentIds.add(rpid);
    for (const matched of resolveRefundMatches(r)) {
      activeRefundChildIds.add(extractDouyinExtIdFromIndex(matched));
      const matchedParent = safeTrimStr(matched.parentExternalOrderId);
      if (matchedParent) activeRefundParentIds.add(matchedParent);
      if (matched.packageId) activeRefundPkgIds.add(matched.packageId);
    }
  }
  const isProtectedActiveRefundId = (id: string): boolean => activeRefundChildIds.has(id) || activeRefundParentIds.has(id);
  const closedExtIds = [...new Set((params.closedRefundExternalIds ?? []).map((s) => String(s ?? "").trim()).filter((id) => id && !isProtectedActiveRefundId(id)))];
  if (closedExtIds.length > 0) {
    const closedResolvedMap = await resolveDouyinExternalOrderIndices(db, closedExtIds), closedByPkg = new Map<string, Set<string>>();
    for (const extId of closedExtIds) {
      for (const idx of closedResolvedMap.get(extId) ?? []) {
        const childExtId = extractDouyinExtIdFromIndex(idx);
        const idxParentId = safeTrimStr(idx.parentExternalOrderId);
        if (!idx.packageId || activeRefundPkgIds.has(idx.packageId) || isProtectedActiveRefundId(childExtId) || (idxParentId && activeRefundParentIds.has(idxParentId) && extId === idxParentId)) continue;
        addToMapSet(closedByPkg, idx.packageId, extId); addToMapSet(closedByPkg, idx.packageId, childExtId);
      }
    }
    for (const [pkgId, closedSet] of closedByPkg.entries()) {
      if (activeRefundPkgIds.has(pkgId)) continue;
      const upd = await db.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES, pkgId,
        (cur) => Boolean(cur.aftersaleState && CLOSED_AFTERSALE_UNFREEZE_STATES.has(cur.aftersaleState)) && !REFUND_TERMINAL_STATUSES.has(cur.status) &&
          !cur.externalOrderIds.some(isProtectedActiveRefundId) && !(cur.aftersaleOrderIds ?? []).some(isProtectedActiveRefundId),
        (cur) => {
          const remaining = (cur.aftersaleOrderIds ?? []).filter((id) => !closedSet.has(id) || isProtectedActiveRefundId(id));
          return remaining.length > 0
            ? { ...cur, aftersaleOrderIds: remaining, version: cur.version + 1, updatedAt: now }
            : { ...cur, ...CLEAR_AFTERSALE_PATCH, aftersaleNote: "买家已撤销抖店退款申请，已自动解冻恢复履约", version: cur.version + 1, updatedAt: now };
        },
      );
      if (upd.updated && !upd.doc?.aftersaleState) autoUnfrozenCount++;
    }
  }
  const refundTargetEntries = refundRows.flatMap((ref) => {
    const requestedExtId = ref.externalOrderId.trim();
    return resolveRefundMatches(ref).map((preIdx) => ({ ref, requestedExtId, preIdx, childExtId: extractDouyinExtIdFromIndex(preIdx) }));
  });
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
  const isRestockableItem = (it: PackageItemSnapshot) => isRestockableStyle(refundStyleMap.get(it.skuCode));
  for (const { ref, requestedExtId, preIdx, childExtId } of refundTargetEntries) {
    const preOpenRevIds = openReviewsByPkg.get(preIdx.packageId) ?? [];
    const cleanRetTrack = safeTrimStr(ref.returnTrackingNo) || undefined, cleanReason = safeTrimStr(ref.reason) || undefined;
    const refundOutcome = await db.transaction(async (tx): Promise<{
      kind: "none" | "pre" | "post" | "early_choice" | "pending_hold" | "cancel_pickup" | "needs_admin";
      compactWeaverId?: string; pkgId?: string; pkgStatus?: OrderPackageDoc["status"]; weaverId?: string;
    }> => {
      const idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, preIdx._id);
      const ord = idx ? await tx.get<OrderDoc>(COLLECTIONS.ORDERS, idx.orderId) : null;
      if (!idx || ord?.status === "refunded") return { kind: "none" };
      const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
      if (!pkg || REFUND_TERMINAL_STATUSES.has(pkg.status)) return { kind: "none" };
      const mergedAftersaleOrders = [...new Set([...(pkg.aftersaleOrderIds ?? []), childExtId])];
      if (pkg.status === "shipped" || pkg.status === "signed" || pkg.status === "settled_ready" || pkg.status === "settled") {
        const nextState = pkg.status === "shipped" ? "in_transit_intercept" : pkg.status === "signed" ? "signed_return_pending" : pkg.aftersaleState;
        if (nextState && (pkg.aftersaleState !== nextState || (cleanRetTrack && pkg.aftersaleReturnTrackingNo !== cleanRetTrack) || mergedAftersaleOrders.length !== (pkg.aftersaleOrderIds?.length ?? 0))) {
          await patchPkgAftersaleTx(tx, pkg, nextState, mergedAftersaleOrders, now, { retTrack: cleanRetTrack, note: cleanReason });
        }
        return { kind: "needs_admin", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
      }
      if (ref.stage === "pending_review") {
        if (pkg.aftersaleState === "cancel_pickup_pending" || (pkg.aftersaleState === "pending_review" && (pkg.aftersaleOrderIds ?? []).includes(childExtId))) return { kind: "none" };
        const ok = await patchPkgAftersaleTx(tx, pkg, "pending_review", mergedAftersaleOrders, now, { note: cleanReason || "抖店买家申请退款（待商家审核，已冻结发件/派单）", guard: (cur) => cur.aftersaleState !== "cancel_pickup_pending" });
        return ok ? { kind: "pending_hold", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId } : { kind: "none" };
      }
      if (pkg.status === "ready_to_ship") {
        const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
        if (sh?.status === "pickup_scheduled") {
          if (pkg.aftersaleState === "cancel_pickup_pending" && (pkg.aftersaleOrderIds ?? []).includes(childExtId)) return { kind: "none" };
          const ok = await patchPkgAftersaleTx(tx, pkg, "cancel_pickup_pending", mergedAftersaleOrders, now, { note: cleanReason || "买家已确认退单，待工作站自动去抖店取消预约快递单" });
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
      const passedQc = pkg.status === "awaiting_seal" || pkg.status === "ready_to_ship" || approvedQcPkgIds.has(pkg._id);
      if (pkg.orderIds.length > 1 && ord) {
        if (!pkg.orderIds.includes(ord._id)) return { kind: "none" };
        const { nextItems, detachedItems, nextMin, detachedMin } = detachOrderFromItems(pkg.itemsSnapshot, ord.skuCode, ord.qty);
        const breaksSealedBag = pkg.status === "ready_to_ship" || Boolean(pkg.bagQrCode);
        const remainingAftersaleIds = (pkg.aftersaleOrderIds ?? []).filter((id) => id !== childExtId && id !== requestedExtId);
        const splitBasePatch = {
          ...(breaksSealedBag ? { bagQrCode: undefined } : {}), orderIds: pkg.orderIds.filter((id) => id !== ord._id),
          externalOrderIds: pkg.externalOrderIds.filter((id) => id !== childExtId), itemsSnapshot: nextItems, totalMin: nextMin,
          ...(remainingAftersaleIds.length > 0 ? { aftersaleOrderIds: remainingAftersaleIds } : CLEAR_AFTERSALE_PATCH),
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
        return { kind: isPreMake ? "pre" : "post" };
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
    else if (refundOutcome.kind === "early_choice") earlyRefundChoiceQueued++;
    else if (refundOutcome.kind === "pending_hold") pendingReviewHeld++;
    else if (refundOutcome.kind === "cancel_pickup" && refundOutcome.pkgId) cancelPickupPendingPackageIds.push(refundOutcome.pkgId);
    else if (refundOutcome.kind === "post") { cancelledInMake++; if (refundOutcome.compactWeaverId) await compactWeaverQueue(db, refundOutcome.compactWeaverId, now); }
    else if (refundOutcome.kind === "needs_admin") {
      needsAdminRefundExternalIds.push(childExtId);
      if (refundOutcome.pkgId && refundOutcome.pkgStatus === "shipped") inTransitInterceptPackageIds.push(refundOutcome.pkgId);
      else if (refundOutcome.pkgId && refundOutcome.pkgStatus === "signed") signedReturnPendingPackageIds.push(refundOutcome.pkgId);
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_dy_postship_ref_${childExtId}`, userId: refundOutcome.weaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: refundOutcome.pkgId ?? childExtId, nowUtcMs: now,
        content: `抖店已发/已签收订单退单预警（订单 ${childExtId}，包裹 ${refundOutcome.pkgId ?? "未知"} 当前状态 ${refundOutcome.pkgStatus ?? "未知"}，请运营跟进退货站点或售后处理）`,
      });
    }
  }
  const refundedExtIds = new Set<string>(), refundedParentIds = new Set<string>();
  const pendingReviewByExt = new Map<string, DouyinRefundCsvRow>(), pendingReviewByParent = new Map<string, DouyinRefundCsvRow>();
  for (const r of refundRows) {
    const rid = safeTrimStr(r.externalOrderId), rpid = safeTrimStr(r.parentExternalOrderId);
    if (!rid) continue;
    if (r.stage !== "pending_review") {
      refundedExtIds.add(rid);
      if (rpid) refundedParentIds.add(rpid);
    } else {
      pendingReviewByExt.set(rid, r);
      if (rpid && !pendingReviewByParent.has(rpid)) pendingReviewByParent.set(rpid, r);
    }
  }
  const logisticsPkgIds = params.orderRows.map((r) => {
    const idx = existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()));
    return idx && (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) ? idx.packageId : undefined;
  }).filter((id): id is string => Boolean(id));
  const [logisticsPkgCache, logisticsShipCache] = logisticsPkgIds.length > 0
    ? await Promise.all([getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, logisticsPkgIds), getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, logisticsPkgIds.map((pid) => shipmentId(pid)))])
    : [new Map<string, OrderPackageDoc>(), new Map<string, ShipmentDoc>()];
  const orderRowGroups = new Map<string, DouyinOrderCsvRow[]>();
  for (const r of params.orderRows) {
    const existingIdx = existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()));
    pushToMapList(orderRowGroups, existingIdx ? `pkg:${existingIdx.packageId}` : `mk:${buildCustomerMergeKey(r)}`, r);
  }
  const deferredCommitWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...orderRowGroups.values()], 16, async (groupRows) => {
    for (const r of groupRows) {
      const extId = r.externalOrderId.trim(), idxKey = externalOrderIndexId("douyin_online", extId), existingIdx = existingIdxMap.get(idxKey);
      if (existingIdx) {
        if (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) {
          await syncDouyinPackageLogistics(db, logisticsPkgCache, existingIdx.packageId, r, now, logCounts, logisticsShipCache, deferredCommitWeaverStats);
        }
        continue;
      }
      const style = styleMap.get(r.skuCode.trim())!, cleanParentExtId = safeTrimStr(r.parentExternalOrderId) || undefined;
      const sameParent = Boolean(cleanParentExtId);
      const isAlreadyRefunded = refundedExtIds.has(extId) || Boolean(cleanParentExtId && refundedExtIds.has(cleanParentExtId)) || (!cleanParentExtId && refundedParentIds.has(extId));
      const pendingRefundRow = pendingReviewByExt.get(extId) ?? (cleanParentExtId ? pendingReviewByExt.get(cleanParentExtId) : pendingReviewByParent.get(extId));
      const itemMin = style.standardMin * r.qty, snapItem = buildPackageItemSnapshot(style, r.qty, "made_to_order"), mergeKey = buildCustomerMergeKey(r);
      const overBudgetSingle = sameParent && itemMin > maxMin;
      const rowShopId = normalizeDoudianShopId(r.doudianShopId?.trim() || params.doudianShopId?.trim()), rowEntityId = params.legalEntityId?.trim() || undefined;
      const cleanBuyerNote = safeTrimStr(r.buyerNote) || undefined;
      const cleanRiskTags = Array.isArray(r.doudianRiskTags) ? [...new Set(r.doudianRiskTags.map(safeTrimStr).filter(Boolean))] : undefined;
      const preAction = classifyDoudianPreDispatchAction({ buyerNote: cleanBuyerNote, doudianRiskTags: cleanRiskTags });
      const promisedDeadline = isValidEpochMs(r.promisedShipDeadlineAt) ? r.promisedShipDeadlineAt : undefined;
      const effectiveDispatchableAt = preAction === "defer_dispatch" ? Math.max(params.dispatchableAtMs, now + 24 * HOUR_MS) : params.dispatchableAtMs;
      const regionProtectUntilAt = preAction === "dispatch_now" && !isUrgentBreakRegionProtect({ promisedShipDeadlineAt: promisedDeadline, doudianRiskTags: cleanRiskTags }, now) ? now + REGION_PROTECT_WINDOW_MS : undefined;
      const mergeCandidateIds = isAlreadyRefunded || pendingRefundRow || (!sameParent && preAction !== "dispatch_now")
        ? [] : (confirmingByMergeKey.get(mergeKey) ?? []).filter((p) => canMergeIntoConfirming(p, now, itemMin, maxMin, rowShopId, rowEntityId, sameParent)).map((p) => p._id);
      const rowResult = await db.transaction(async (tx): Promise<{ outcome: "skipped" | "cancelled_pre" | "merged" | "created" | "held_risk"; idxDoc?: ExternalOrderIndexDoc; pkgDoc?: OrderPackageDoc; overBudgetHold?: boolean }> => {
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
            aftersaleState: "pending_review" as const, aftersaleOrderIds: [extId], aftersaleRequestedAt: now,
            ...(safeTrimStr(pendingRefundRow.returnTrackingNo) ? { aftersaleReturnTrackingNo: safeTrimStr(pendingRefundRow.returnTrackingNo) } : {}),
            aftersaleNote: safeTrimStr(pendingRefundRow.reason) || "买家发起抖店退款待商家审核，已冻结派单",
          } : {}),
          dueAt: promisedDeadline ?? (now + 14 * DAY_MS), version: 1, updatedAt: now,
        });
        if (isAlreadyRefunded || (!sameParent && preAction === "hold_for_review") || pendingRefundRow || mergeCandidateIds.length === 0) {
          const freshStatus: "cancelled_full" | "confirming" | "manual_hold" = isAlreadyRefunded ? "cancelled_full" : (preAction === "hold_for_review" || overBudgetSingle) ? "manual_hold" : "confirming";
          const pkgDoc = buildFreshPkg(freshStatus);
          const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId: pkgDoc._id, ...parentField, createdAt: now };
          if (!(await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc)).inserted) return { outcome: "skipped" };
          await Promise.all([tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc), tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc)]);
          return {
            outcome: isAlreadyRefunded ? "cancelled_pre" : preAction === "hold_for_review" ? "held_risk" : "created",
            idxDoc, ...(isAlreadyRefunded ? {} : { pkgDoc }), overBudgetHold: !isAlreadyRefunded && overBudgetSingle,
          };
        }
        if (!(await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: idxKey, orderId: ordId, packageId: "", ...parentField, createdAt: now })).inserted) return { outcome: "skipped" };
        await tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc);
        const linkIdx = async (packageId: string) => { const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId, ...parentField, createdAt: now }; await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc); return idxDoc; };
        for (const candidateId of mergeCandidateIds) {
          let mergedOverBudget = false;
          const upd = await tx.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES, candidateId, (cur) => canMergeIntoConfirming(cur, now, itemMin, maxMin, rowShopId, rowEntityId, sameParent),
            (cur) => {
              const nextTotalMin = cur.totalMin + itemMin;
              mergedOverBudget = sameParent && nextTotalMin > maxMin;
              const nextStatus: OrderPackageDoc["status"] = (mergedOverBudget || preAction === "hold_for_review") ? "manual_hold" : cur.status;
              const mergedTags = cleanRiskTags?.length ? [...new Set([...(cur.doudianRiskTags ?? []), ...cleanRiskTags])] : cur.doudianRiskTags;
              const mergedNote = cleanBuyerNote ? (cur.buyerNote ? `${cur.buyerNote} / ${cleanBuyerNote}` : cleanBuyerNote) : cur.buyerNote;
              return {
                ...cur, status: nextStatus, orderIds: [...cur.orderIds, ordId], externalOrderIds: [...cur.externalOrderIds, extId], itemsSnapshot: [...cur.itemsSnapshot, snapItem], totalMin: nextTotalMin,
                ...(mergedTags?.length ? { doudianRiskTags: mergedTags } : {}), ...(mergedNote ? { buyerNote: mergedNote } : {}),
                ...(promisedDeadline && (!cur.promisedShipDeadlineAt || promisedDeadline < cur.promisedShipDeadlineAt) ? { promisedShipDeadlineAt: promisedDeadline, dueAt: promisedDeadline } : {}),
                version: cur.version + 1, updatedAt: now,
              };
            },
          );
          if (upd.updated && upd.doc) return { outcome: "merged", idxDoc: await linkIdx(candidateId), pkgDoc: upd.doc, overBudgetHold: mergedOverBudget };
        }
        const fallbackStatus: "confirming" | "manual_hold" = (preAction === "hold_for_review" || overBudgetSingle) ? "manual_hold" : "confirming";
        const pkgDoc = buildFreshPkg(fallbackStatus);
        const [idxDoc] = await Promise.all([linkIdx(pkgDoc._id), tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc)]);
        return { outcome: preAction === "hold_for_review" ? "held_risk" : "created", idxDoc, pkgDoc, overBudgetHold: overBudgetSingle };
      });
      if (rowResult.idxDoc) existingIdxMap.set(idxKey, rowResult.idxDoc);
      if (rowResult.pkgDoc && !hasActiveAftersaleFreeze(rowResult.pkgDoc) && (rowResult.pkgDoc.status === "confirming" || (sameParent && rowResult.pkgDoc.status === "manual_hold" && !rowResult.pkgDoc.assignedWeaverId))) {
        const bucket = confirmingByMergeKey.get(mergeKey) ?? confirmingByMergeKey.set(mergeKey, []).get(mergeKey)!;
        const pos = bucket.findIndex((p) => p._id === rowResult.pkgDoc!._id);
        if (pos >= 0) bucket[pos] = rowResult.pkgDoc; else bucket.push(rowResult.pkgDoc);
      }
      if (rowResult.outcome === "cancelled_pre") cancelledPreMake++;
      else if (rowResult.outcome === "merged") mergedOrders++;
      else if (rowResult.outcome === "created") { createdPackages++; if (pendingRefundRow) pendingReviewHeld++; }
      else if (rowResult.outcome === "held_risk" && rowResult.pkgDoc) {
        createdPackages++; heldForRiskReview++;
        if (pendingRefundRow) pendingReviewHeld++;
        await ensureIdempotentAlertTicket(db, {
          _id: `tkt_dy_prehold_${extId}`, userId: "admin", role: "weaver", type: "order_issue", relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
          content: `抖店新单前置风控挂起（订单 ${extId}）：${cleanBuyerNote ? `买家留言「${cleanBuyerNote}」` : ""}${cleanRiskTags?.length ? ` 标签：${cleanRiskTags.join("/")}` : ""}，请客服核实后再放行派单`,
        });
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
  for (const p of await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { aftersaleState: "cancel_pickup_pending" }, undefined, { limit: 200 })) {
    if (p._id) cancelPickupPendingPackageIds.push(p._id);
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
): Promise<{ pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; mergedDuplicatesCount: number; notFoundIds: string[] }> {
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
  if (params.rows.length === 0) return { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, mergedDuplicatesCount: 0, notFoundIds: [] };
  const { rows: dedupedRows, mergedDuplicatesCount } = deduplicateDouyinLogisticsRows(params.rows);
  const lookupIds = dedupedRows.flatMap((r) => (r.parentExternalOrderId ? [r.externalOrderId, r.parentExternalOrderId] : [r.externalOrderId]));
  const resolvedIdxMap = await resolveDouyinExternalOrderIndices(db, lookupIds);
  const allTargetPkgIds = [...new Set([...resolvedIdxMap.values()].flat().map((idx) => idx.packageId).filter(Boolean))];
  const [pkgCache, shipCache] = await Promise.all([
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, allTargetPkgIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, allTargetPkgIds.map((pid) => shipmentId(pid))),
  ]);
  const counts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 }, notFoundIds: string[] = [], rowsByPkgId = new Map<string, DouyinLogisticsCsvRow[]>();
  for (const r of dedupedRows) {
    const directMatches = resolvedIdxMap.get(r.externalOrderId) ?? [];
    const matchedIndices = directMatches.length > 0 ? directMatches : (r.parentExternalOrderId ? (resolvedIdxMap.get(r.parentExternalOrderId) ?? []) : []);
    const targetPkgIds = [...new Set(matchedIndices.map((idx) => idx.packageId).filter((pid) => pkgCache.has(pid)))];
    if (targetPkgIds.length === 0) { notFoundIds.push(r.externalOrderId); continue; }
    for (const pid of targetPkgIds) pushToMapList(rowsByPkgId, pid, r);
  }
  const deferredWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...rowsByPkgId.entries()], 16, async ([pid, pkgRows]) => {
    for (const r of pkgRows) await syncDouyinPackageLogistics(db, pkgCache, pid, r, now, counts, shipCache, deferredWeaverStats);
  });
  if (deferredWeaverStats.length > 0) await applyShippedWeaverStatsBatch(db, deferredWeaverStats);
  return { ...counts, mergedDuplicatesCount, notFoundIds };
}
export async function reconcileDouyinShippingBills(
  db: DbAdapter, params: { bills: readonly DouyinShippingBillInputRow[]; nowUtcMs?: number },
): Promise<{ updatedCount: number; notFoundTrackingNos: string[]; casConflictTrackingNos: string[]; skippedReversalCount: number; skippedOrphanReversalTrackingNos: string[] }> {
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
  if (billItemsByTrack.size === 0) return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [], skippedReversalCount: 0, skippedOrphanReversalTrackingNos: [] };
  const shipByTrack = new Map<string, ShipmentDoc[]>();
  for (const s of await findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "trackingNo", [...billItemsByTrack.keys()], { fulfillMode: "douyin_online" })) {
    if (s.trackingNo) pushToMapList(shipByTrack, s.trackingNo, s);
  }
  let updatedCount = 0, skippedReversalCount = 0;
  const notFoundTrackingNos: string[] = [], casConflictTrackingNos: string[] = [], skippedOrphanReversalTrackingNos: string[] = [];
  const splitParts = (k: string) => (!k.includes(";") ? [k] : (k.split(";").map((p) => p.trim()).filter(Boolean).length > 0 ? [...new Set(k.split(";").map((p) => p.trim()).filter(Boolean))] : [k]));
  await runBounded([...billItemsByTrack.entries()], BILL_RECONCILE_CONCURRENCY, async ([trackingNo, billItems]) => {
    const ships = shipByTrack.get(trackingNo);
    if (!ships?.length) { notFoundTrackingNos.push(trackingNo); return; }
    for (const s of ships) {
      const coveredParts = new Set((s.reconciledBillKeys ?? []).flatMap(splitParts)), newKeys: string[] = [];
      const existingTotal = s.reconciledBillKeys?.length ? (s.shippingCostFen ?? 0) : 0;
      let baseTotal = existingTotal, batchDelta = 0, usedSuperset = false, changed = false;
      for (const item of billItems) {
        const parts = splitParts(item.key);
        if (parts.every((p) => coveredParts.has(p))) continue;
        if (parts.every((p) => !coveredParts.has(p))) {
          batchDelta += item.costFen;
          if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
          for (const p of parts) { coveredParts.add(p); newKeys.push(p); }
          changed = true;
        } else if (coveredParts.size > 0 && [...coveredParts].every((p) => parts.includes(p))) {
          baseTotal = item.costFen; batchDelta = 0; usedSuperset = true;
          for (const p of parts) if (!coveredParts.has(p)) { coveredParts.add(p); newKeys.push(p); }
          changed = true;
        }
      }
      if (!changed || newKeys.length === 0) continue;
      const finalNet = baseTotal + batchDelta;
      if (!Number.isSafeInteger(finalNet)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
      if (finalNet < 0) {
        if (existingTotal === 0 && !usedSuperset && batchDelta < 0) {
          skippedReversalCount++;
          if (!skippedOrphanReversalTrackingNos.includes(trackingNo)) skippedOrphanReversalTrackingNos.push(trackingNo);
          continue;
        }
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 对账后净运费为负：${finalNet}`);
      }
      const upd = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, s, { shippingCostFen: asNonNegativeFen(finalNet), reconciledBillKeys: [...(s.reconciledBillKeys ?? []), ...newKeys] }, now);
      if (upd.updated) updatedCount++; else casConflictTrackingNos.push(trackingNo);
    }
  });
  return { updatedCount, notFoundTrackingNos, casConflictTrackingNos, skippedReversalCount, skippedOrphanReversalTrackingNos };
}
export async function buildDoudianDispatchQueue(db: DbAdapter, params: { shopId?: string; nowUtcMs?: number; onlyEligibleNow?: boolean } = {}): Promise<DoudianDispatchGroup[]> {
  const now = params.nowUtcMs ?? Date.now(), targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const filtered = (await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: "ready_to_ship" }))
    .filter((p) => !hasActiveAftersaleFreeze(p) && (!targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId));
  if (filtered.length === 0) return [];
  const allExtIdxKeys = [...new Set(filtered.flatMap((p) => p.externalOrderIds).map((id) => externalOrderIndexId("douyin_online", id)))];
  const [weaverMap, shipMap, extIdxMap] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, [...new Set(filtered.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))]),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, filtered.map((p) => shipmentId(p._id))),
    allExtIdxKeys.length > 0 ? getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allExtIdxKeys) : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
  ]);
  const byWeaver = new Map<string, OrderPackageDoc[]>();
  for (const pkg of filtered) pushToMapList(byWeaver, pkg.assignedWeaverId ?? "unassigned", pkg);
  const groups: DoudianDispatchGroup[] = [];
  for (const [weaverId, pkgs] of byWeaver.entries()) {
    const w = weaverMap.get(weaverId), allExtIds: string[] = [], unscheduledExtIds: string[] = [];
    const skuSignatures = new Set<string>(), citySkuMap = new Map<string, Set<string>>();
    let pickupScheduledCount = 0, unscheduledPackageCount = 0, deferredPackageCount = 0, preferJdUrgentRelay = false, earliestDeadlineAt: number | undefined;
    const pkgRows = pkgs.map((p) => {
      const s = shipMap.get(shipmentId(p._id)), isScheduled = s?.status === "pickup_scheduled" || Boolean(s?.trackingNo);
      const isDeferred = !isScheduled && typeof s?.dispatchEligibleAt === "number" && s.dispatchEligibleAt > now;
      if (s?.status === "pickup_scheduled" && s.trackingNo) pickupScheduledCount++;
      if (isDeferred) deferredPackageCount++;
      if (!isScheduled && (!params.onlyEligibleNow || !isDeferred)) {
        unscheduledPackageCount++; unscheduledExtIds.push(...p.externalOrderIds);
        if (s?.preferJdUrgentRelay) preferJdUrgentRelay = true;
      }
      if (typeof p.promisedShipDeadlineAt === "number" && (earliestDeadlineAt === undefined || p.promisedShipDeadlineAt < earliestDeadlineAt)) earliestDeadlineAt = p.promisedShipDeadlineAt;
      allExtIds.push(...p.externalOrderIds);
      const parentExternalOrderIds = p.externalOrderIds.map((extId) => safeTrimStr(extIdxMap.get(externalOrderIndexId("douyin_online", extId))?.parentExternalOrderId) || extId);
      const sig = p.itemsSnapshot.map((i) => `${i.skuCode}x${i.qty}`).join("+");
      skuSignatures.add(sig); addToMapSet(citySkuMap, `${p.buyerProvince}-${p.buyerCity}`, sig);
      return {
        packageId: p._id, externalOrderIds: p.externalOrderIds, parentExternalOrderIds, bagQrCode: p.bagQrCode, skuSummary: sig, buyerCity: `${p.buyerProvince}${p.buyerCity}`,
        trackingNo: s?.trackingNo, shipmentStatus: s?.status, ...(s?.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: s.dispatchEligibleAt } : {}),
        ...(s?.expectedPickupText ? { expectedPickupText: s.expectedPickupText } : {}), ...(s?.preferJdUrgentRelay ? { preferJdUrgentRelay: true } : {}),
        ...(s?.excludedCarriers?.length ? { excludedCarriers: s.excludedCarriers } : {}), ...(s?.reshipRequestedAt ? { reshipRequestedAt: s.reshipRequestedAt } : {}),
        ...(p.promisedShipDeadlineAt ? { promisedShipDeadlineAt: p.promisedShipDeadlineAt } : {}), ...(p.buyerNote ? { buyerNote: p.buyerNote } : {}),
        ...(p.doudianRiskTags?.length ? { doudianRiskTags: p.doudianRiskTags } : {}), ...(s?.courierName ? { courierName: s.courierName } : {}), ...(s?.courierPhone ? { courierPhone: s.courierPhone } : {}),
      };
    });
    if (params.onlyEligibleNow && unscheduledPackageCount === 0) continue;
    const riskLevel: MultiPackageRiskLevel = pkgs.length <= 1 ? "single" : [...citySkuMap.values()].some((set) => set.size > 1) ? "collision_high_risk" : skuSignatures.size > 1 ? "mixed_sku" : "same_sku";
    const syncState = w?.doudianAddrSyncState ?? "pending_sync", groupShopId = normalizeDoudianShopId(w?.doudianShopId ?? pkgs[0]?.doudianShopId);
    const blockedReason: DoudianDispatchGroup["blockedReason"] = syncState === "dirty_addr_changed" ? "dirty_addr_changed" : syncState !== "synced" ? "not_synced" : undefined;
    groups.push({
      weaverId, weaverNo: w?.weaverNo ?? weaverId, doudianShopId: groupShopId,
      doudianAddressAlias: w?.doudianAddressAlias ?? `${groupShopId}-${w?.weaverNo ?? weaverId}-${w?.realName ?? "织女"}`,
      doudianAddrSyncState: syncState, ...(blockedReason ? { blockedReason } : {}), ...(w?.blockedCarriers?.length ? { blockedCarriers: w.blockedCarriers } : {}),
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
  for (const pkg of scopedActive) {
    const s = pkg.status === "ready_to_ship" ? (shipMap.get(shipmentId(pkg._id)) ?? shipByPkgId.get(pkg._id)) : undefined;
    const isScheduled = s?.status === "pickup_scheduled" && Boolean(s.trackingNo);
    if (!pkg.earlyRefundPendingAt && !isScheduled) knownActiveExternalOrderIds.push(...pkg.externalOrderIds);
    if (isScheduled && s?.trackingNo) {
      pickupTrackingOrderIds.push(...pkg.externalOrderIds);
      if (pkg.aftersaleState === "cancel_pickup_pending" || Boolean(pkg.earlyRefundPendingAt)) {
        urgentCancelShipments.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo, reason: pkg.aftersaleState === "cancel_pickup_pending" ? (pkg.aftersaleNote || "买家已确认退单，需取消未揽收寄件退预扣") : "买家退单需取消未揽收寄件退预扣" });
      } else if (!(pkg.aftersaleState && pkg.aftersaleState !== "resolved") && (s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT && pkg.assignedWeaverId) {
        const overdue = now - s.updatedAt >= 6 * HOUR_MS, nearDeadline = typeof pkg.promisedShipDeadlineAt === "number" && pkg.promisedShipDeadlineAt - now <= 6 * HOUR_MS;
        if (s.reshipRequestedAt || overdue || nearDeadline) {
          const w = weaverMap.get(pkg.assignedWeaverId);
          autoReshipTasks.push({
            packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, weaverId: pkg.assignedWeaverId, weaverNo: w?.weaverNo ?? pkg.assignedWeaverId,
            doudianAddressAlias: w?.doudianAddressAlias ?? s.doudianAddressAlias ?? pkg.assignedWeaverId, trackingNo: s.trackingNo, failedCarrierCode: s.carrierCode,
            excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])], blockedCarriers: w?.blockedCarriers ?? [],
            preferJdUrgentRelay: Boolean(nearDeadline), reason: s.reshipReason || (nearDeadline ? "临近揽收超时红线自动换快递" : "超过 6 小时未揽收自动换快递"),
          });
        }
      }
    }
    const desiredFlag = computeDesiredDoudianFlagColor(pkg);
    if (desiredFlag !== (pkg.syncedDoudianFlagColor ?? "none") && pkg.externalOrderIds.length > 0 && !isScheduled) flagSyncTasks.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, flagColor: desiredFlag });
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
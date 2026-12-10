import crypto from "node:crypto";
import {
  AUTO_RESHIP_MAX_COUNT, CARRIER_AUTO_BLOCK_THRESHOLD, COLLECTIONS, DAY_MS, EARLY_MAKE_REFUND_WINDOW_MS,
  HOUR_MS, ORDER_PACKAGE_STATUS_SPEC, REGION_PROTECT_WINDOW_MS, AppError, ERROR_CODES, ZERO_FEN, asNonNegativeFen,
  SHIPMENT_STATUS_SPEC, canTransition, classifyDoudianPreDispatchAction, computeDesiredDoudianFlagColor,
  isCorruptedExcelOrderId, isUrgentBreakRegionProtect, normalizeDoudianShopId,
  type DoudianInternalFlagColor, type Fen, type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc,
  type PackageItemSnapshot, type PhotoReviewDoc, type ShipmentDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import { ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBounded } from "../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { externalOrderIndexId, newOrderId, newPackageId, shipmentId } from "../kit/ids.ts";
import {
  buildPackageItemSnapshot, cancelPackageShipmentAndStickerTx,
  cancelPendingDispatchOfferTx, closeOpenQcReviewsTx, detachOrderFromItems, markPackageOrdersFulfilledTx,
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { applyShippedWeaverStatsBatch, updateWeaverSpeedFactorOnShipped } from "../kit/speed.ts";
import { registerCancelledPackageToWeaverStock } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";

export interface DouyinOrderCsvRow {
  externalOrderId: string; parentExternalOrderId?: string; skuCode: string; qty: number; paidFen: number;
  province: string; city: string; maskedName: string; maskedPhone: string;
  doudianShopId?: string; trackingNo?: string; pickedUpAtMs?: number; signedAtMs?: number;
  anomalyTypes?: string[]; shippingCostFen?: number;
  promisedShipDeadlineAt?: number; doudianRiskTags?: string[]; buyerNote?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string;
}

export interface DouyinRefundCsvRow {
  externalOrderId: string;
  refundStatus: "refunding" | "refunded";
  /** `pending_review` freezes dispatch/shipping for customer retention without tearing down making/sealed work; omitted or `confirmed` executes refund immediately. */
  stage?: "pending_review" | "confirmed";
  returnTrackingNo?: string;
  reason?: string;
}

export interface DouyinImportPreview {
  valid: boolean; blockingErrors: string[]; newOrderCount: number;
  mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number;
}

export interface DouyinLogisticsCsvRow {
  externalOrderId: string; trackingNo?: string; carrierCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string;
  pickedUpAtMs?: number; signedAtMs?: number; anomalyTypes?: string[]; shippingCostFen?: number;
}

export interface DouyinShippingBillInputRow { trackingNo: string; totalCostFen: number; billKey?: string }

export type MultiPackageRiskLevel = "single" | "same_sku" | "mixed_sku" | "collision_high_risk";

export interface DoudianDispatchGroup {
  weaverId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string;
  doudianAddrSyncState: UserDoc["doudianAddrSyncState"] | "pending_sync";
  blockedReason?: "dirty_addr_changed" | "not_synced";
  blockedCarriers?: string[];
  preferJdUrgentRelay?: boolean;
  earliestDeadlineAt?: number;
  packageCount: number; pickupScheduledCount: number; unscheduledPackageCount: number;
  deferredPackageCount?: number;
  riskLevel: MultiPackageRiskLevel; commaOrderIds: string; unscheduledCommaOrderIds: string;
  packages: Array<{
    packageId: string; externalOrderIds: string[]; bagQrCode?: string; skuSummary: string;
    buyerCity: string; trackingNo?: string; shipmentStatus?: ShipmentDoc["status"];
    dispatchEligibleAt?: number; expectedPickupText?: string; preferJdUrgentRelay?: boolean;
    excludedCarriers?: string[]; reshipRequestedAt?: number; promisedShipDeadlineAt?: number;
    buyerNote?: string; doudianRiskTags?: string[]; courierName?: string; courierPhone?: string;
  }>;
}

interface LogisticsUpdateCounts { pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number }
interface ShipmentMetaInput {
  shipId: string; packageId: string; trackingNo?: string; carrierCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string;
  anomalyTypes?: readonly string[]; shippingCostFen?: Fen; now: number;
}

const MAX_CSV_BATCH_ROWS = 10_000;
const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
const BILL_RECONCILE_CONCURRENCY = 16;
const DOUYIN_INDEX_PREFIX = "douyin_online:";
const CLOSED_AFTERSALE_UNFREEZE_STATES: ReadonlySet<string> = new Set([
  "pending_review",
  "in_transit_intercept",
  "signed_return_pending",
]);
const TERMINAL_PACKAGE_STATUSES: ReadonlySet<string> = new Set([
  "cancelled_full",
  "cancelled_made",
  "returned",
  "quality_refunded",
]);

const isPlainRowObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const safeTrimStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const isInvalidExtId = (id: string): boolean => isCorruptedExcelOrderId(id);
const isValidEpochMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= MIN_VALID_EPOCH_MS;
const sameStringList = (a?: readonly string[], b?: readonly string[]): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i]);
const extractDouyinExtIdFromIndex = (idx: Pick<ExternalOrderIndexDoc, "_id">): string =>
  idx._id.startsWith(DOUYIN_INDEX_PREFIX) ? idx._id.slice(DOUYIN_INDEX_PREFIX.length) : idx._id;

async function resolveDouyinExternalOrderIndices(
  db: DbAdapter,
  extIds: readonly string[],
  directIdxMap?: ReadonlyMap<string, ExternalOrderIndexDoc>,
): Promise<Map<string, ExternalOrderIndexDoc[]>> {
  const uniqueIds = [...new Set(extIds.map((id) => safeTrimStr(id)).filter(Boolean))];
  const resolved = new Map<string, ExternalOrderIndexDoc[]>();
  if (uniqueIds.length === 0) return resolved;

  const directMap = directIdxMap ?? await getManyByIds<ExternalOrderIndexDoc>(
    db,
    COLLECTIONS.EXTERNAL_ORDER_INDEX,
    uniqueIds.map((id) => externalOrderIndexId("douyin_online", id)),
  );

  const missedIds: string[] = [];
  for (const extId of uniqueIds) {
    const direct = directMap.get(externalOrderIndexId("douyin_online", extId));
    if (direct) resolved.set(extId, [direct]);
    else missedIds.push(extId);
  }

  if (missedIds.length > 0) {
    const byParent = await findWhereChunked<ExternalOrderIndexDoc>(
      db,
      COLLECTIONS.EXTERNAL_ORDER_INDEX,
      "parentExternalOrderId",
      missedIds,
    );
    for (const doc of byParent) {
      const parentId = safeTrimStr(doc.parentExternalOrderId);
      if (!parentId) continue;
      (resolved.get(parentId) ?? resolved.set(parentId, []).get(parentId)!).push(doc);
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
  if (r.pickedUpAtMs !== undefined && !isValidEpochMs(r.pickedUpAtMs)) {
    errors.push(`${label}揽件时间戳非法（须为 2020 年后的毫秒时间戳）：${String(r.pickedUpAtMs)}`);
    if (stopOnFirst) return false;
    ok = false;
  }
  if (r.signedAtMs !== undefined && !isValidEpochMs(r.signedAtMs)) {
    errors.push(`${label}签收时间戳非法（须为 2020 年后的毫秒时间戳）：${String(r.signedAtMs)}`);
    if (stopOnFirst) return false;
    ok = false;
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

const canMergeIntoConfirming = (p: OrderPackageDoc, now: number, itemMin: number, maxMin: number, shopId: string, entityId?: string): boolean =>
  p.status === "confirming" &&
  (!p.aftersaleState || p.aftersaleState === "resolved") &&
  !p.earlyRefundPendingAt &&
  now < p.dispatchableAt &&
  p.totalMin + itemMin <= maxMin &&
  normalizeDoudianShopId(p.doudianShopId) === shopId &&
  (p.legalEntityId ?? undefined) === entityId;

function hasValidUnmaskedPhoneSuffix(maskedPhone: string): boolean {
  const phone = safeTrimStr(maskedPhone);
  if (!phone) return false;
  if (/\*$/.test(phone) || /^1\*{6,10}$/.test(phone) || /^000\*{4}/.test(phone)) return false;
  return /\d{4}$/.test(phone);
}

export function buildCustomerMergeKey(
  row: Pick<DouyinOrderCsvRow, "province" | "city" | "maskedName" | "maskedPhone"> & { externalOrderId?: string },
): string {
  const phone = safeTrimStr(row.maskedPhone);
  if (!hasValidUnmaskedPhoneSuffix(phone)) {
    const extId = safeTrimStr(row.externalOrderId);
    const uniqueSeed = extId ? `nomerge|${extId}` : `nomerge|${crypto.randomUUID()}`;
    return crypto.createHash("sha256").update(uniqueSeed).digest("hex");
  }
  const raw = `${safeTrimStr(row.province)}|${safeTrimStr(row.city)}|${safeTrimStr(row.maskedName)}|${phone}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

async function validateAndPreloadDouyinImport(
  db: DbAdapter,
  params: { orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean },
): Promise<{
  preview: DouyinImportPreview;
  styleMap: Map<string, StyleDoc>;
  existingIdxMap: Map<string, ExternalOrderIndexDoc>;
  confirmingByMergeKey: Map<string, OrderPackageDoc[]>;
}> {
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
    const rid = safeTrimStr(rr.externalOrderId);
    if (isInvalidExtId(rid)) { blockingErrors.push(`售后退单表第 ${i + 1} 行订单号疑似被 Excel 转为科学计数法或为空：${String(rr.externalOrderId ?? "")}`); continue; }
    allIdxKeys.push(externalOrderIndexId("douyin_online", rid));
  }

  const uniqueSkus: string[] = [];
  const seenBatchExtIds = new Map<string, number>();
  const parsedRows: Array<{ idx: number; row: DouyinOrderCsvRow; extId: string; idxKey: string; skuCode: string }> = [];

  for (let i = 0; i < orderRows.length; i++) {
    const r = orderRows[i];
    const rowLabel = `第 ${i + 1} 行`;
    if (!isPlainRowObject(r)) { blockingErrors.push(`${rowLabel}订单格式非法`); continue; }
    const id = safeTrimStr(r.externalOrderId);
    if (isInvalidExtId(id)) { blockingErrors.push(`${rowLabel}订单号疑似被 Excel 转为科学计数法或为空：${String(r.externalOrderId ?? "")}`); continue; }
    const parentId = safeTrimStr(r.parentExternalOrderId);
    if (parentId && isInvalidExtId(parentId)) { blockingErrors.push(`${rowLabel}主订单号疑似被 Excel 转为科学计数法或截断：${String(r.parentExternalOrderId ?? "")}`); continue; }
    const firstBatchIdx = seenBatchExtIds.get(id);
    if (firstBatchIdx !== undefined) { blockingErrors.push(`${rowLabel}订单号与第 ${firstBatchIdx + 1} 行重复：${id}`); continue; }
    seenBatchExtIds.set(id, i);

    const skuCode = safeTrimStr(r.skuCode);
    if (!skuCode) { blockingErrors.push(`${rowLabel}未知或未上架的商家编码(款号)：${String(r.skuCode ?? "")}`); continue; }
    if (typeof r.qty !== "number" || !Number.isInteger(r.qty) || r.qty <= 0) { blockingErrors.push(`${rowLabel}数量非法：${String(r.qty)}`); continue; }
    if (typeof r.paidFen !== "number" || !Number.isSafeInteger(r.paidFen) || r.paidFen < 0) { blockingErrors.push(`${rowLabel}实付金额(分)须为非负整数：${String(r.paidFen)}`); continue; }
    if (!validateLogisticsTimestamps(r, rowLabel, blockingErrors, true)) continue;

    const idxKey = externalOrderIndexId("douyin_online", id);
    uniqueSkus.push(skuCode);
    allIdxKeys.push(idxKey);
    parsedRows.push({ idx: i, row: r as unknown as DouyinOrderCsvRow, extId: id, idxKey, skuCode });
  }

  const [styleMap, existingIdxMap] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus),
    getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allIdxKeys),
  ]);

  let newOrderCount = 0;
  let mergedIntoExistingPkgCount = 0;
  let logisticsUpdatesCount = 0;
  const newRowMergeKeys: string[] = [];
  const seenExtIds = new Set<string>();

  for (const item of parsedRows) {
    const style = styleMap.get(item.skuCode);
    if (!style || style.status !== "active") { blockingErrors.push(`第 ${item.idx + 1} 行未知或未上架的商家编码(款号)：${item.row.skuCode}`); continue; }
    const exists = existingIdxMap.has(item.idxKey) || seenExtIds.has(item.extId);
    seenExtIds.add(item.extId);
    if (exists) {
      if (safeTrimStr(item.row.trackingNo) || item.row.pickedUpAtMs || item.row.signedAtMs) logisticsUpdatesCount++;
    } else {
      newOrderCount++;
      newRowMergeKeys.push(buildCustomerMergeKey(item.row));
    }
  }

  const confirmingByMergeKey = new Map<string, OrderPackageDoc[]>();
  if (newRowMergeKeys.length > 0) {
    const confirmingPkgs = await findWhereChunked<OrderPackageDoc>(
      db, COLLECTIONS.ORDER_PACKAGES, "mergeKey", newRowMergeKeys, { channel: "douyin_online", status: "confirming" },
    );
    for (const pkg of confirmingPkgs) {
      if (pkg.mergeKey) (confirmingByMergeKey.get(pkg.mergeKey) ?? confirmingByMergeKey.set(pkg.mergeKey, []).get(pkg.mergeKey)!).push(pkg);
    }
    for (const mKey of newRowMergeKeys) if (confirmingByMergeKey.get(mKey)?.length) mergedIntoExistingPkgCount++;
  }

  return {
    preview: {
      valid: blockingErrors.length === 0, blockingErrors, newOrderCount, mergedIntoExistingPkgCount,
      refundSignalsCount: refundRows?.length ?? 0, logisticsUpdatesCount,
    },
    styleMap, existingIdxMap, confirmingByMergeKey,
  };
}

/** Dry-run validator enforcing the dual-file guard (refund CSV required unless `confirmZeroRefundsToday`). */
export async function previewDouyinImport(
  db: DbAdapter,
  params: { orderRows: readonly DouyinOrderCsvRow[]; refundRows?: readonly DouyinRefundCsvRow[]; confirmZeroRefundsToday?: boolean },
): Promise<DouyinImportPreview> {
  return (await validateAndPreloadDouyinImport(db, params)).preview;
}

async function upsertOrAdvanceShipmentTx(
  tx: DbAdapter,
  ship: ShipmentDoc | null,
  meta: ShipmentMetaInput,
  opts: {
    targetStatus?: "pickup_scheduled" | "in_transit" | "signed";
    createIfMissing?: boolean;
    onlyFromStatus?: ShipmentDoc["status"];
    patchIfAtTarget?: boolean;
    overwriteTracking?: boolean;
    pickedUpAt?: number;
    preservePickedUpAt?: boolean;
  },
): Promise<{ ship: ShipmentDoc | null; moved: boolean }> {
  const mergedAnomalies = mergeAnomalyTypes(ship?.anomalyTypes, meta.anomalyTypes);
  const trackingNo = opts.overwriteTracking ? meta.trackingNo ?? ship?.trackingNo : ship?.trackingNo ?? meta.trackingNo;
  const carrierCode = opts.overwriteTracking ? meta.carrierCode ?? ship?.carrierCode : ship?.carrierCode ?? meta.carrierCode;
  const courierName = meta.courierName || ship?.courierName;
  const courierPhone = meta.courierPhone || ship?.courierPhone;
  const stationPhone = meta.stationPhone || ship?.stationPhone;
  const isReplacedTrackingDuringReship = Boolean(
    ship &&
    ship.reshipRequestedAt !== undefined &&
    trackingNo &&
    trackingNo !== ship.trackingNo,
  );
  const commonPatch = {
    trackingNo, carrierCode,
    ...(courierName ? { courierName } : {}),
    ...(courierPhone ? { courierPhone } : {}),
    ...(stationPhone ? { stationPhone } : {}),
    ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
    ...(meta.shippingCostFen !== undefined ? { shippingCostFen: meta.shippingCostFen } : {}),
    ...(opts.targetStatus === "in_transit" || opts.targetStatus === "signed" || isReplacedTrackingDuringReship
      ? { reshipRequestedAt: undefined, reshipReason: undefined }
      : {}),
    ...(isReplacedTrackingDuringReship ? { autoReshipCount: (ship!.autoReshipCount ?? 0) + 1 } : {}),
  };

  if (!ship) {
    if (!opts.createIfMissing || !opts.targetStatus) return { ship: null, moved: false };
    const fresh: ShipmentDoc = {
      _id: meta.shipId, packageId: meta.packageId, fulfillMode: "douyin_online", ...commonPatch,
      ...(opts.pickedUpAt !== undefined ? { pickedUpAt: opts.pickedUpAt } : {}),
      pickupRetryCount: 0, status: opts.targetStatus, version: 1, updatedAt: meta.now,
    };
    await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, fresh);
    return { ship: fresh, moved: true };
  }

  if (opts.targetStatus && (!opts.onlyFromStatus || ship.status === opts.onlyFromStatus) && canTransition(SHIPMENT_STATUS_SPEC, ship.status, opts.targetStatus)) {
    const setPickedUp = opts.pickedUpAt !== undefined && (!opts.preservePickedUpAt || !ship.pickedUpAt);
    const sTr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, opts.targetStatus, { ...commonPatch, ...(setPickedUp ? { pickedUpAt: opts.pickedUpAt } : {}) }, meta.now);
    return { ship: sTr.doc ?? ship, moved: Boolean(sTr.moved && sTr.doc) };
  }

  const allowPatch = !opts.targetStatus || (opts.patchIfAtTarget && ship.status === opts.targetStatus);
  const changed =
    trackingNo !== ship.trackingNo || carrierCode !== ship.carrierCode ||
    courierName !== ship.courierName || courierPhone !== ship.courierPhone || stationPhone !== ship.stationPhone ||
    (meta.shippingCostFen !== undefined && ship.shippingCostFen !== meta.shippingCostFen) ||
    !sameStringList(mergedAnomalies, ship.anomalyTypes);
  if (!allowPatch || !changed) return { ship, moved: false };

  const upd = await tx.atomicUpdate<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS, ship._id, (s) => s.version === ship.version,
    (s) => ({ ...s, ...commonPatch, version: s.version + 1, updatedAt: meta.now }),
  );
  return { ship: upd.doc ?? ship, moved: false };
}

function shipmentPatchWouldChange(
  ship: ShipmentDoc,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen">,
  overwriteTracking: boolean,
): boolean {
  const trackingNo = overwriteTracking ? meta.trackingNo ?? ship.trackingNo : ship.trackingNo ?? meta.trackingNo;
  const carrierCode = overwriteTracking ? meta.carrierCode ?? ship.carrierCode : ship.carrierCode ?? meta.carrierCode;
  const courierName = meta.courierName || ship.courierName;
  const courierPhone = meta.courierPhone || ship.courierPhone;
  const stationPhone = meta.stationPhone || ship.stationPhone;
  const mergedAnomalies = mergeAnomalyTypes(ship.anomalyTypes, meta.anomalyTypes);
  return (
    trackingNo !== ship.trackingNo ||
    carrierCode !== ship.carrierCode ||
    courierName !== ship.courierName ||
    courierPhone !== ship.courierPhone ||
    stationPhone !== ship.stationPhone ||
    (meta.shippingCostFen !== undefined && ship.shippingCostFen !== meta.shippingCostFen) ||
    !sameStringList(mergedAnomalies, ship.anomalyTypes)
  );
}

function isLogisticsSyncNoOp(
  pkg: OrderPackageDoc,
  ship: ShipmentDoc | undefined,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen">,
  pickedUpAtMs: number | undefined,
  signedAtMs: number | undefined,
): boolean {
  const hasRealPickup = Boolean(pickedUpAtMs || signedAtMs);
  const st = pkg.status;
  const isActive = st === "ready_to_ship" || st === "shipped" || st === "signed";
  if (!isActive) return true;
  if (ship && (ship.status === "cancelled" || ship.status === "lost_or_damaged")) return true;

  if (hasRealPickup && st === "ready_to_ship") return false;
  if (signedAtMs && st === "shipped") return false;

  if (meta.trackingNo && !hasRealPickup && st === "ready_to_ship") {
    if (!ship || ship.status === "ready_to_ship") return false;
    if (ship.status === "pickup_scheduled") {
      return !shipmentPatchWouldChange(ship, meta, true);
    }
  }

  if (!ship) return true;
  return !shipmentPatchWouldChange(ship, meta, false);
}

async function syncDouyinPackageLogistics(
  db: DbAdapter,
  pkgCache: Map<string, OrderPackageDoc>,
  packageId: string,
  row: Pick<DouyinLogisticsCsvRow, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "pickedUpAtMs" | "signedAtMs" | "anomalyTypes" | "shippingCostFen">,
  now: number,
  counts: LogisticsUpdateCounts,
  shipCache?: Map<string, ShipmentDoc>,
  deferredWeaverStats?: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>,
): Promise<void> {
  const cleanTracking = row.trackingNo?.trim() || undefined;
  const cleanCarrier = row.carrierCode?.trim() || undefined;
  const cleanCourierName = row.courierName?.trim() || undefined;
  const cleanCourierPhone = row.courierPhone?.trim() || undefined;
  const cleanStationPhone = row.stationPhone?.trim() || undefined;
  const { pickedUpAtMs, signedAtMs } = row;
  const hasRealPickup = Boolean(pickedUpAtMs || signedAtMs);
  const cleanCostFen = row.shippingCostFen !== undefined ? asNonNegativeFen(row.shippingCostFen) : undefined;
  const hasMeta =
    cleanCostFen !== undefined || Boolean(row.anomalyTypes?.length) || Boolean(cleanTracking) ||
    Boolean(cleanCarrier) || Boolean(cleanCourierName) || Boolean(cleanCourierPhone) || Boolean(cleanStationPhone);
  if (!hasRealPickup && !hasMeta) return;

  const sId = shipmentId(packageId);
  const meta: ShipmentMetaInput = {
    shipId: sId, packageId, trackingNo: cleanTracking, carrierCode: cleanCarrier,
    courierName: cleanCourierName, courierPhone: cleanCourierPhone, stationPhone: cleanStationPhone,
    anomalyTypes: row.anomalyTypes, shippingCostFen: cleanCostFen, now,
  };

  const pkgHint = pkgCache.get(packageId);
  if (pkgHint) {
    if (shipCache !== undefined) {
      if (isLogisticsSyncNoOp(pkgHint, shipCache.get(sId), meta, pickedUpAtMs, signedAtMs)) return;
    } else {
      const st = pkgHint.status;
      const isActive = st === "ready_to_ship" || st === "shipped" || st === "signed";
      const canAdvance = (st === "ready_to_ship" && (Boolean(cleanTracking) || hasRealPickup)) || (Boolean(signedAtMs) && st === "shipped");
      if (!canAdvance && !(isActive && hasMeta)) return;
    }
  }

  const res = await db.transaction(async (tx) => {
    let curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    if (!curPkg) return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: undefined as OrderPackageDoc | undefined, latestShip: undefined as ShipmentDoc | undefined };

    let curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
    if (curShip && (curShip.status === "cancelled" || curShip.status === "lost_or_damaged")) {
      return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip };
    }

    let pickupScheduledMoved = false;
    let shippedMoved = false;
    let signedMoved = false;

    if (cleanTracking && !hasRealPickup && curPkg.status === "ready_to_ship") {
      const r = await upsertOrAdvanceShipmentTx(tx, curShip, meta, {
        targetStatus: "pickup_scheduled", createIfMissing: true, onlyFromStatus: "ready_to_ship", patchIfAtTarget: true, overwriteTracking: true,
      });
      curShip = r.ship;
      pickupScheduledMoved = r.moved;
    }

    if (hasRealPickup && curPkg.status === "ready_to_ship") {
      const effectivePickupMs = pickedUpAtMs ?? signedAtMs ?? now;
      const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "shipped", { shippedAt: effectivePickupMs }, now);
      if (tr.moved && tr.doc) {
        shippedMoved = true;
        curPkg = tr.doc;
        curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, {
          targetStatus: "in_transit", createIfMissing: true, overwriteTracking: true, pickedUpAt: effectivePickupMs,
        })).ship;
      }
    }

    if (signedAtMs && curPkg.status === "shipped") {
      const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "signed", { signedAt: signedAtMs, settleEligibleAt: signedAtMs + 7 * DAY_MS }, now);
      if (tr.moved && tr.doc) {
        signedMoved = true;
        curPkg = tr.doc;
        curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, {
          targetStatus: "signed", overwriteTracking: true, pickedUpAt: pickedUpAtMs, preservePickedUpAt: true,
        })).ship;
        await markPackageOrdersFulfilledTx(tx, curPkg, now);
      }
    }

    if (!pickupScheduledMoved && !shippedMoved && !signedMoved && hasMeta && (curPkg.status === "ready_to_ship" || curPkg.status === "shipped" || curPkg.status === "signed")) {
      curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { overwriteTracking: false })).ship;
    }
    return { pickupScheduledMoved, shippedMoved, signedMoved, latestPkg: curPkg, latestShip: curShip ?? undefined };
  });

  if (res.shippedMoved && res.latestPkg) {
    if (deferredWeaverStats) {
      deferredWeaverStats.push({
        pkg: res.latestPkg,
        shippedAtMs: now,
        ...(cleanCarrier ? { resetCarrier: cleanCarrier } : {}),
      });
    } else {
      await applyShippedWeaverStatsBatch(db, [
        { pkg: res.latestPkg, shippedAtMs: now, ...(cleanCarrier ? { resetCarrier: cleanCarrier } : {}) },
      ]);
    }
  }
  if (res.latestPkg) pkgCache.set(packageId, res.latestPkg);
  if (res.latestShip && shipCache) shipCache.set(sId, res.latestShip);
  if (res.pickupScheduledMoved) counts.pickupScheduledUpdated++;
  if (res.shippedMoved) counts.shippedUpdated++;
  if (res.signedMoved) counts.signedUpdated++;
}

async function markOrderRefundedTx(tx: DbAdapter, ord: OrderDoc | null, now: number): Promise<void> {
  if (ord) await tx.atomicUpdate<OrderDoc>(COLLECTIONS.ORDERS, ord._id, () => true, (cur) => ({ ...cur, status: "refunded", updatedAt: now }));
}

/**
 * Commits Douyin incremental import:
 *  1. Processes refunds FIRST (partial split on merged packages, post-ship admin alert);
 *  2. Merges new orders within `confirming` window up to `maxSingleCustomerMin` cap;
 *  3. Updates tracking numbers & signoff timestamps (`settleEligibleAt = signedAt + 7d`).
 */
export async function commitDouyinImport(
  db: DbAdapter,
  params: {
    orderRows: readonly DouyinOrderCsvRow[];
    refundRows?: readonly DouyinRefundCsvRow[];
    closedRefundExternalIds?: readonly string[];
    confirmZeroRefundsToday?: boolean;
    legalEntityId?: string;
    doudianShopId?: string;
    dispatchableAtMs: number;
    maxSingleCustomerMin?: number;
    enableEarlyMakeRefundChoice?: boolean;
    nowUtcMs?: number;
  },
): Promise<{
  createdPackages: number; mergedOrders: number; cancelledPreMake: number; cancelledInMake: number;
  earlyRefundChoiceQueued: number; heldForRiskReview: number;
  pendingReviewHeld: number; autoUnfrozenCount: number;
  cancelPickupPendingPackageIds: string[];
  inTransitInterceptPackageIds: string[];
  signedReturnPendingPackageIds: string[];
  pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; needsAdminRefundExternalIds: string[];
}> {
  const { preview, styleMap, existingIdxMap, confirmingByMergeKey } = await validateAndPreloadDouyinImport(db, params);
  if (!preview.valid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, preview.blockingErrors.join("；"), { errors: preview.blockingErrors });

  const now = params.nowUtcMs ?? Date.now();
  const maxMin = params.maxSingleCustomerMin ?? 1680;
  let createdPackages = 0;
  let mergedOrders = 0;
  let cancelledPreMake = 0;
  let cancelledInMake = 0;
  let earlyRefundChoiceQueued = 0;
  let heldForRiskReview = 0;
  let pendingReviewHeld = 0;
  let autoUnfrozenCount = 0;
  const logCounts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 };
  const needsAdminRefundExternalIds: string[] = [];
  const cancelPickupPendingPackageIds: string[] = [];
  const inTransitInterceptPackageIds: string[] = [];
  const signedReturnPendingPackageIds: string[] = [];

  const refundRows = params.refundRows ?? [];
  const refundResolvedMap = await resolveDouyinExternalOrderIndices(
    db,
    refundRows.map((r) => r.externalOrderId),
    existingIdxMap,
  );
  const activeRefundExtSet = new Set<string>();
  for (const r of refundRows) {
    const rid = r.externalOrderId.trim();
    if (!rid) continue;
    activeRefundExtSet.add(rid);
    for (const matched of refundResolvedMap.get(rid) ?? []) {
      activeRefundExtSet.add(extractDouyinExtIdFromIndex(matched));
    }
  }

  const closedExtIds = [
    ...new Set(
      (params.closedRefundExternalIds ?? [])
        .map((s) => String(s ?? "").trim())
        .filter((id) => id && !activeRefundExtSet.has(id)),
    ),
  ];
  if (closedExtIds.length > 0) {
    const closedResolvedMap = await resolveDouyinExternalOrderIndices(db, closedExtIds);
    const closedByPkg = new Map<string, Set<string>>();
    for (const extId of closedExtIds) {
      const matchedList = closedResolvedMap.get(extId) ?? [];
      for (const idx of matchedList) {
        if (!idx.packageId) continue;
        const childExtId = extractDouyinExtIdFromIndex(idx);
        if (activeRefundExtSet.has(childExtId)) continue;
        const set = closedByPkg.get(idx.packageId) ?? closedByPkg.set(idx.packageId, new Set()).get(idx.packageId)!;
        set.add(extId);
        set.add(childExtId);
      }
    }
    for (const [pkgId, closedSet] of closedByPkg.entries()) {
      const upd = await db.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES,
        pkgId,
        (cur) =>
          Boolean(cur.aftersaleState && CLOSED_AFTERSALE_UNFREEZE_STATES.has(cur.aftersaleState)) &&
          !TERMINAL_PACKAGE_STATUSES.has(cur.status),
        (cur) => {
          const remaining = (cur.aftersaleOrderIds ?? []).filter((id) => !closedSet.has(id));
          if (remaining.length > 0) {
            return { ...cur, aftersaleOrderIds: remaining, version: cur.version + 1, updatedAt: now };
          }
          return {
            ...cur,
            aftersaleState: undefined,
            aftersaleOrderIds: undefined,
            aftersaleRequestedAt: undefined,
            aftersaleNote: "买家已撤销抖店退款申请，已自动解冻恢复履约",
            version: cur.version + 1,
            updatedAt: now,
          };
        },
      );
      if (upd.updated && !upd.doc?.aftersaleState) autoUnfrozenCount++;
    }
  }

  const refundTargetEntries: Array<{ ref: DouyinRefundCsvRow; requestedExtId: string; preIdx: ExternalOrderIndexDoc; childExtId: string }> = [];
  for (const ref of refundRows) {
    const requestedExtId = ref.externalOrderId.trim();
    const matchedIndices = refundResolvedMap.get(requestedExtId) ?? [];
    for (const preIdx of matchedIndices) {
      refundTargetEntries.push({ ref, requestedExtId, preIdx, childExtId: extractDouyinExtIdFromIndex(preIdx) });
    }
  }

  const refundTargetPkgIds = [...new Set(refundTargetEntries.map((e) => e.preIdx.packageId).filter(Boolean))];
  const openReviewsByPkg = new Map<string, string[]>();
  const approvedQcPkgIds = new Set<string>();
  const refundStyleMap = new Map<string, StyleDoc>(styleMap);
  if (refundTargetPkgIds.length > 0) {
    const [targetReviews, targetPkgs] = await Promise.all([
      findWhereChunked<PhotoReviewDoc>(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", refundTargetPkgIds, {
        scene: "shipment_qc",
        status: { $in: ["pending", "needs_admin", "approved", "archived_skip"] },
      }),
      getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, refundTargetPkgIds),
    ]);
    for (const rev of targetReviews) {
      if (rev.status === "pending" || rev.status === "needs_admin") {
        (openReviewsByPkg.get(rev.targetId) ?? openReviewsByPkg.set(rev.targetId, []).get(rev.targetId)!).push(rev._id);
      } else if (rev.status === "approved" || rev.status === "archived_skip") {
        approvedQcPkgIds.add(rev.targetId);
      }
    }
    const missingSkus = [...new Set(
      [...targetPkgs.values()].flatMap((p) => p.itemsSnapshot.map((it) => it.skuCode)).filter((sku) => !refundStyleMap.has(sku)),
    )];
    if (missingSkus.length > 0) {
      const fetchedStyles = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, missingSkus);
      for (const [k, v] of fetchedStyles.entries()) refundStyleMap.set(k, v);
    }
  }

  const filterCoreStockItems = (items: readonly PackageItemSnapshot[]): PackageItemSnapshot[] =>
    items.filter((it) => refundStyleMap.get(it.skuCode)?.riskClass === "core");

  for (const { ref, requestedExtId, preIdx, childExtId } of refundTargetEntries) {
    const idxKey = preIdx._id;
    const preOpenRevIds = openReviewsByPkg.get(preIdx.packageId) ?? [];
    const isPendingReviewStage = ref.stage === "pending_review";
    const cleanRetTrack = safeTrimStr(ref.returnTrackingNo) || undefined;
    const cleanReason = safeTrimStr(ref.reason) || undefined;
    const refundOutcome = await db.transaction(
      async (tx): Promise<{
        kind: "none" | "pre" | "post" | "early_choice" | "pending_hold" | "cancel_pickup" | "needs_admin";
        compactWeaverId?: string;
        pkgId?: string;
        pkgStatus?: OrderPackageDoc["status"];
        weaverId?: string;
      }> => {
        const idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey);
        const ord = idx ? await tx.get<OrderDoc>(COLLECTIONS.ORDERS, idx.orderId) : null;
        if (!idx || ord?.status === "refunded") return { kind: "none" };
        const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
        if (!pkg || TERMINAL_PACKAGE_STATUSES.has(pkg.status)) return { kind: "none" };

        const mergedAftersaleOrders = [...new Set([...(pkg.aftersaleOrderIds ?? []), childExtId])];

        if (pkg.status === "shipped" || pkg.status === "signed" || pkg.status === "settled_ready" || pkg.status === "settled") {
          const nextAftersaleState =
            pkg.status === "shipped"
              ? ("in_transit_intercept" as const)
              : pkg.status === "signed"
                ? ("signed_return_pending" as const)
                : pkg.aftersaleState;
          if (nextAftersaleState && (pkg.aftersaleState !== nextAftersaleState || (cleanRetTrack && pkg.aftersaleReturnTrackingNo !== cleanRetTrack) || mergedAftersaleOrders.length !== (pkg.aftersaleOrderIds?.length ?? 0))) {
            await tx.atomicUpdate<OrderPackageDoc>(
              COLLECTIONS.ORDER_PACKAGES,
              pkg._id,
              (cur) => cur.version === pkg.version,
              (cur) => ({
                ...cur,
                aftersaleState: nextAftersaleState,
                aftersaleOrderIds: mergedAftersaleOrders,
                aftersaleRequestedAt: cur.aftersaleRequestedAt ?? now,
                ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}),
                ...(cleanReason ? { aftersaleNote: cleanReason } : {}),
                version: cur.version + 1,
                updatedAt: now,
              }),
            );
          }
          return { kind: "needs_admin", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
        }

        // Stage A: Doudian "待商家审核" (pending_review) -> freeze dispatch/shipping for retention without tearing down making/sealed work
        if (isPendingReviewStage) {
          if (pkg.aftersaleState === "cancel_pickup_pending") {
            return { kind: "none" };
          }
          if (pkg.aftersaleState === "pending_review" && (pkg.aftersaleOrderIds ?? []).includes(childExtId)) {
            return { kind: "none" };
          }
          const upd = await tx.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES,
            pkg._id,
            (cur) => cur.version === pkg.version && cur.aftersaleState !== "cancel_pickup_pending",
            (cur) => ({
              ...cur,
              aftersaleState: "pending_review",
              aftersaleOrderIds: mergedAftersaleOrders,
              aftersaleRequestedAt: cur.aftersaleRequestedAt ?? now,
              aftersaleNote: cleanReason || "抖店买家申请退款（待商家审核，已冻结发件/派单）",
              version: cur.version + 1,
              updatedAt: now,
            }),
          );
          if (!upd.updated) return { kind: "none" };
          return { kind: "pending_hold", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
        }

        // Stage B: Confirmed refund on a `ready_to_ship` package (single or multi-order) with active `pickup_scheduled` shipment -> queue workstation auto-cancel pickup
        if (pkg.status === "ready_to_ship") {
          const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
          if (sh && sh.status === "pickup_scheduled") {
            if (pkg.aftersaleState === "cancel_pickup_pending" && (pkg.aftersaleOrderIds ?? []).includes(childExtId)) {
              return { kind: "none" };
            }
            const upd = await tx.atomicUpdate<OrderPackageDoc>(
              COLLECTIONS.ORDER_PACKAGES,
              pkg._id,
              (cur) => cur.version === pkg.version,
              (cur) => ({
                ...cur,
                aftersaleState: "cancel_pickup_pending",
                aftersaleOrderIds: mergedAftersaleOrders,
                aftersaleRequestedAt: cur.aftersaleRequestedAt ?? now,
                aftersaleNote: cleanReason || "买家已确认退单，待工作站自动去抖店取消预约快递单",
                version: cur.version + 1,
                updatedAt: now,
              }),
            );
            if (!upd.updated) return { kind: "none" };
            return { kind: "cancel_pickup", pkgId: pkg._id, pkgStatus: pkg.status, weaverId: pkg.assignedWeaverId };
          }
        }

        // Real-time early-make refund (<30 min after accept): let the weaver choose release_new vs keep_as_stock!
        if (
          params.enableEarlyMakeRefundChoice &&
          pkg.status === "making" &&
          pkg.orderIds.length === 1 &&
          typeof pkg.acceptedAt === "number" &&
          now - pkg.acceptedAt <= EARLY_MAKE_REFUND_WINDOW_MS &&
          !pkg.earlyRefundPendingAt
        ) {
          const upd = await tx.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES, pkg._id,
            (cur) => cur.version === pkg.version && cur.status === "making" && !cur.earlyRefundPendingAt,
            (cur) => ({ ...cur, earlyRefundPendingAt: now, version: cur.version + 1, updatedAt: now }),
          );
          if (!upd.updated) return { kind: "none" };
          await markOrderRefundedTx(tx, ord, now);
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
          const aftersalePatch = remainingAftersaleIds.length > 0
            ? { aftersaleOrderIds: remainingAftersaleIds }
            : { aftersaleState: undefined, aftersaleOrderIds: undefined, aftersaleRequestedAt: undefined };
          const splitBasePatch = {
            ...(breaksSealedBag ? { bagQrCode: undefined } : {}),
            orderIds: pkg.orderIds.filter((id) => id !== ord._id),
            externalOrderIds: pkg.externalOrderIds.filter((id) => id !== childExtId),
            itemsSnapshot: nextItems,
            totalMin: nextMin,
            ...aftersalePatch,
          };

          let updatedSurviving = false;
          if (breaksSealedBag && canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")) {
            updatedSurviving = (await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", splitBasePatch, now)).moved;
          } else {
            const upd = await tx.atomicUpdate<OrderPackageDoc>(
              COLLECTIONS.ORDER_PACKAGES, pkg._id,
              (cur) => cur.version === pkg.version && cur.status === pkg.status && cur.orderIds.includes(ord._id),
              (cur) => ({ ...cur, ...splitBasePatch, version: cur.version + 1, updatedAt: now }),
            );
            updatedSurviving = upd.updated;
          }
          if (!updatedSurviving) return { kind: "none" };
          if (breaksSealedBag) await cancelPackageShipmentAndStickerTx(tx, pkg, now);

          const splitPkgId = newPackageId();
          const splitPkg: OrderPackageDoc = {
            ...pkg, _id: splitPkgId, orderIds: [ord._id], externalOrderIds: [childExtId], itemsSnapshot: detachedItems,
            totalMin: detachedMin, status: isPreMake ? "cancelled_full" : "cancelled_made",
            aftersaleState: "resolved", aftersaleOrderIds: [childExtId],
            bagQrCode: undefined, queueSeq: undefined, stallPromptedAt: undefined, version: 1, updatedAt: now,
          };
          await tx.insert(COLLECTIONS.ORDER_PACKAGES, splitPkg);
          await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkgId });
          await markOrderRefundedTx(tx, ord, now);
          if (!isPreMake && pkg.assignedWeaverId && passedQc) {
            const coreItems = filterCoreStockItems(splitPkg.itemsSnapshot);
            if (coreItems.length > 0) await registerCancelledPackageToWeaverStock(tx, { ...splitPkg, itemsSnapshot: coreItems }, now);
          }
          return { kind: isPreMake ? "pre" : "post" };
        }

        const targetStatus = isPreMake ? "cancelled_full" : "cancelled_made";
        const pkgPatch = isPreMake
          ? { assignedWeaverId: undefined, aftersaleState: "resolved" as const }
          : { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" as const };
        if (!(await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, targetStatus, pkgPatch, now)).moved) return { kind: "none" };

        if (isPreMake) {
          if ((pkg.status === "offered" || pkg.status === "manual_hold") && pkg.attemptCount > 0) {
            await cancelPendingDispatchOfferTx(tx, pkg._id, now, pkg.attemptCount);
          }
        } else {
          await cancelPackageShipmentAndStickerTx(tx, pkg, now);
          if (pkg.status === "photo_review" && preOpenRevIds.length > 0) {
            await closeOpenQcReviewsTx(tx, preOpenRevIds, { decidedBy: "system_douyin_refund", rejectReason: "抖店退单取消", nowUtcMs: now });
          }
          if (pkg.assignedWeaverId && passedQc) {
            const coreItems = filterCoreStockItems(pkg.itemsSnapshot);
            if (coreItems.length > 0) await registerCancelledPackageToWeaverStock(tx, { ...pkg, itemsSnapshot: coreItems }, now);
          }
        }
        await markOrderRefundedTx(tx, ord, now);
        return { kind: isPreMake ? "pre" : "post", compactWeaverId: isPreMake ? undefined : pkg.assignedWeaverId };
      },
    );

    if (refundOutcome.kind === "pre") cancelledPreMake++;
    else if (refundOutcome.kind === "early_choice") earlyRefundChoiceQueued++;
    else if (refundOutcome.kind === "pending_hold") pendingReviewHeld++;
    else if (refundOutcome.kind === "cancel_pickup" && refundOutcome.pkgId) {
      cancelPickupPendingPackageIds.push(refundOutcome.pkgId);
    } else if (refundOutcome.kind === "post") {
      cancelledInMake++;
      if (refundOutcome.compactWeaverId) await compactWeaverQueue(db, refundOutcome.compactWeaverId, now);
    } else if (refundOutcome.kind === "needs_admin") {
      needsAdminRefundExternalIds.push(childExtId);
      if (refundOutcome.pkgId && refundOutcome.pkgStatus === "shipped") {
        inTransitInterceptPackageIds.push(refundOutcome.pkgId);
      } else if (refundOutcome.pkgId && refundOutcome.pkgStatus === "signed") {
        signedReturnPendingPackageIds.push(refundOutcome.pkgId);
      }
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_dy_postship_ref_${childExtId}`, userId: refundOutcome.weaverId ?? "admin", role: "weaver", type: "after_sale",
        relatedId: refundOutcome.pkgId ?? childExtId, nowUtcMs: now,
        content: `抖店已发/已签收订单退单预警（订单 ${childExtId}，包裹 ${refundOutcome.pkgId ?? "未知"} 当前状态 ${refundOutcome.pkgStatus ?? "未知"}，请运营跟进退货站点或售后处理）`,
      });
    }
  }

  const refundedExtIds = new Set(
    refundRows.filter((r) => r.stage !== "pending_review").map((r) => r.externalOrderId.trim()),
  );
  const pendingReviewByExt = new Map<string, DouyinRefundCsvRow>();
  for (const r of refundRows) {
    if (r.stage === "pending_review") pendingReviewByExt.set(r.externalOrderId.trim(), r);
  }
  const logisticsPkgIds = params.orderRows
    .map((r) => {
      const idx = existingIdxMap.get(externalOrderIndexId("douyin_online", r.externalOrderId.trim()));
      return idx && (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) ? idx.packageId : undefined;
    })
    .filter((id): id is string => Boolean(id));
  const [logisticsPkgCache, logisticsShipCache] = logisticsPkgIds.length > 0
    ? await Promise.all([
        getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, logisticsPkgIds),
        getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, logisticsPkgIds.map((pid) => shipmentId(pid))),
      ])
    : [new Map<string, OrderPackageDoc>(), new Map<string, ShipmentDoc>()];

  // Partition order rows by `mergeKey` (and existing packageId) so disjoint customers execute in parallel
  // while rows sharing the same `mergeKey` serialize cleanly for accurate multi-order package merging.
  const orderRowGroups = new Map<string, DouyinOrderCsvRow[]>();
  for (const r of params.orderRows) {
    const extId = r.externalOrderId.trim();
    const idxKey = externalOrderIndexId("douyin_online", extId);
    const existingIdx = existingIdxMap.get(idxKey);
    const groupKey = existingIdx ? `pkg:${existingIdx.packageId}` : `mk:${buildCustomerMergeKey(r)}`;
    const grp = orderRowGroups.get(groupKey) ?? orderRowGroups.set(groupKey, []).get(groupKey)!;
    grp.push(r);
  }
  const deferredCommitWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];

  await runBounded([...orderRowGroups.values()], 16, async (groupRows) => {
    for (const r of groupRows) {
      const extId = r.externalOrderId.trim();
      const idxKey = externalOrderIndexId("douyin_online", extId);
      const existingIdx = existingIdxMap.get(idxKey);

      if (existingIdx) {
        if (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) {
          await syncDouyinPackageLogistics(
            db,
            logisticsPkgCache,
            existingIdx.packageId,
            r,
            now,
            logCounts,
            logisticsShipCache,
            deferredCommitWeaverStats,
          );
        }
        continue;
      }

      const style = styleMap.get(r.skuCode.trim())!;
      const cleanParentExtId = safeTrimStr(r.parentExternalOrderId) || undefined;
      const isAlreadyRefunded = refundedExtIds.has(extId) || (cleanParentExtId ? refundedExtIds.has(cleanParentExtId) : false);
      const pendingRefundRow = pendingReviewByExt.get(extId) ?? (cleanParentExtId ? pendingReviewByExt.get(cleanParentExtId) : undefined);
      const itemMin = style.standardMin * r.qty;
      const snapItem = buildPackageItemSnapshot(style, r.qty, "made_to_order");
      const mergeKey = buildCustomerMergeKey(r);
      const rowShopId = normalizeDoudianShopId(r.doudianShopId?.trim() || params.doudianShopId?.trim());
      const rowEntityId = params.legalEntityId?.trim() || undefined;
      const cleanBuyerNote = safeTrimStr(r.buyerNote) || undefined;
      const cleanRiskTags = Array.isArray(r.doudianRiskTags) ? [...new Set(r.doudianRiskTags.map((t) => safeTrimStr(t)).filter(Boolean))] : undefined;
      const preAction = classifyDoudianPreDispatchAction({ buyerNote: cleanBuyerNote, doudianRiskTags: cleanRiskTags });
      const promisedDeadline = isValidEpochMs(r.promisedShipDeadlineAt) ? r.promisedShipDeadlineAt : undefined;
      const effectiveDispatchableAt = preAction === "defer_dispatch" ? Math.max(params.dispatchableAtMs, now + 24 * HOUR_MS) : params.dispatchableAtMs;
      const regionProtectUntilAt =
        preAction === "dispatch_now" && !isUrgentBreakRegionProtect({ promisedShipDeadlineAt: promisedDeadline, doudianRiskTags: cleanRiskTags }, now)
          ? now + REGION_PROTECT_WINDOW_MS
          : undefined;

      const mergeCandidateIds = isAlreadyRefunded || pendingRefundRow || preAction !== "dispatch_now"
        ? []
        : (confirmingByMergeKey.get(mergeKey) ?? [])
            .filter((p) => canMergeIntoConfirming(p, now, itemMin, maxMin, rowShopId, rowEntityId))
            .map((p) => p._id);

      const rowResult = await db.transaction(
        async (tx): Promise<{ outcome: "skipped" | "cancelled_pre" | "merged" | "created" | "held_risk"; idxDoc?: ExternalOrderIndexDoc; pkgDoc?: OrderPackageDoc }> => {
          const existingTxIdx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey);
          if (existingTxIdx) return { outcome: "skipped", idxDoc: existingTxIdx };

          const ordId = newOrderId();
          const parentField = cleanParentExtId ? { parentExternalOrderId: cleanParentExtId } : {};
          const orderDoc: OrderDoc = {
            _id: ordId, channel: "douyin_online", ...(rowEntityId ? { legalEntityId: rowEntityId } : {}),
            doudianShopId: rowShopId, externalOrderId: extId, skuCode: style._id, qty: r.qty,
            totalPaidFen: asNonNegativeFen(r.paidFen) as Fen, buyerShipFeeFen: ZERO_FEN,
            status: isAlreadyRefunded ? "refunded" : "paid", paidAt: now, createdAt: now, updatedAt: now,
          };

          const buildFreshPkg = (status: "cancelled_full" | "confirming" | "manual_hold"): OrderPackageDoc => ({
            _id: newPackageId(), channel: "douyin_online", ...(rowEntityId ? { legalEntityId: rowEntityId } : {}),
            doudianShopId: rowShopId, poolTarget: "live", orderIds: [ordId], externalOrderIds: [extId],
            buyerProvince: safeTrimStr(r.province), buyerCity: safeTrimStr(r.city), mergeKey,
            itemsSnapshot: [snapItem], totalMin: itemMin, status, isReadyStockReuse: false, attemptCount: 0,
            reviewMode: "required", dispatchableAt: effectiveDispatchableAt,
            ...(promisedDeadline ? { promisedShipDeadlineAt: promisedDeadline } : {}),
            ...(cleanRiskTags?.length ? { doudianRiskTags: cleanRiskTags } : {}),
            ...(cleanBuyerNote ? { buyerNote: cleanBuyerNote } : {}),
            ...(regionProtectUntilAt ? { regionProtectUntilAt } : {}),
            ...(status === "confirming" && pendingRefundRow
              ? {
                  aftersaleState: "pending_review" as const,
                  aftersaleOrderIds: [extId],
                  aftersaleRequestedAt: now,
                  ...(safeTrimStr(pendingRefundRow.returnTrackingNo) ? { aftersaleReturnTrackingNo: safeTrimStr(pendingRefundRow.returnTrackingNo) } : {}),
                  aftersaleNote: safeTrimStr(pendingRefundRow.reason) || "买家发起抖店退款待商家审核，已冻结派单",
                }
              : {}),
            dueAt: promisedDeadline ?? (now + 14 * DAY_MS), version: 1, updatedAt: now,
          });

          // Fast path: when no confirming merge candidate exists, insert index + order + package in ONE parallel round-trip!
          if (isAlreadyRefunded || preAction === "hold_for_review" || pendingRefundRow || mergeCandidateIds.length === 0) {
            const targetStatus = isAlreadyRefunded ? "cancelled_full" : preAction === "hold_for_review" ? "manual_hold" : "confirming";
            const pkgDoc = buildFreshPkg(targetStatus);
            const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId: pkgDoc._id, ...parentField, createdAt: now };
            if (!(await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc)).inserted) {
              return { outcome: "skipped" };
            }
            await Promise.all([
              tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc),
              tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc),
            ]);
            if (isAlreadyRefunded) return { outcome: "cancelled_pre", idxDoc };
            if (preAction === "hold_for_review") return { outcome: "held_risk", idxDoc, pkgDoc };
            return { outcome: "created", idxDoc, pkgDoc };
          }

          // Merge-candidate path: claim index + insert order, then attempt confirming package merge
          if (!(await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: idxKey, orderId: ordId, packageId: "", ...parentField, createdAt: now })).inserted) {
            return { outcome: "skipped" };
          }
          await tx.insert<OrderDoc>(COLLECTIONS.ORDERS, orderDoc);
          const linkIdx = async (packageId: string): Promise<ExternalOrderIndexDoc> => {
            const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId, ...parentField, createdAt: now };
            await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc);
            return idxDoc;
          };

          for (const candidateId of mergeCandidateIds) {
            const upd = await tx.atomicUpdate<OrderPackageDoc>(
              COLLECTIONS.ORDER_PACKAGES, candidateId,
              (cur) => canMergeIntoConfirming(cur, now, itemMin, maxMin, rowShopId, rowEntityId),
              (cur) => ({
                ...cur, orderIds: [...cur.orderIds, ordId], externalOrderIds: [...cur.externalOrderIds, extId],
                itemsSnapshot: [...cur.itemsSnapshot, snapItem], totalMin: cur.totalMin + itemMin,
                ...(promisedDeadline && (!cur.promisedShipDeadlineAt || promisedDeadline < cur.promisedShipDeadlineAt)
                  ? { promisedShipDeadlineAt: promisedDeadline, dueAt: promisedDeadline }
                  : {}),
                version: cur.version + 1, updatedAt: now,
              }),
            );
            if (upd.updated && upd.doc) return { outcome: "merged", idxDoc: await linkIdx(candidateId), pkgDoc: upd.doc };
          }
          const pkgDoc = buildFreshPkg("confirming");
          const [idxDoc] = await Promise.all([
            linkIdx(pkgDoc._id),
            tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDoc),
          ]);
          return { outcome: "created", idxDoc, pkgDoc };
        },
      );

      if (rowResult.idxDoc) existingIdxMap.set(idxKey, rowResult.idxDoc);
      if (rowResult.pkgDoc && rowResult.pkgDoc.status === "confirming" && (!rowResult.pkgDoc.aftersaleState || rowResult.pkgDoc.aftersaleState === "resolved") && !rowResult.pkgDoc.earlyRefundPendingAt) {
        const bucket = confirmingByMergeKey.get(mergeKey) ?? confirmingByMergeKey.set(mergeKey, []).get(mergeKey)!;
        const pos = bucket.findIndex((p) => p._id === rowResult.pkgDoc!._id);
        if (pos >= 0) bucket[pos] = rowResult.pkgDoc;
        else bucket.push(rowResult.pkgDoc);
      }
      if (rowResult.outcome === "cancelled_pre") cancelledPreMake++;
      else if (rowResult.outcome === "merged") mergedOrders++;
      else if (rowResult.outcome === "created") {
        createdPackages++;
        if (pendingRefundRow) pendingReviewHeld++;
      }
      else if (rowResult.outcome === "held_risk" && rowResult.pkgDoc) {
        createdPackages++;
        heldForRiskReview++;
        await ensureIdempotentAlertTicket(db, {
          _id: `tkt_dy_prehold_${extId}`, userId: "admin", role: "weaver", type: "order_issue",
          relatedId: rowResult.pkgDoc._id, nowUtcMs: now,
          content: `抖店新单前置风控挂起（订单 ${extId}）：${cleanBuyerNote ? `买家留言「${cleanBuyerNote}」` : ""}${cleanRiskTags?.length ? ` 标签：${cleanRiskTags.join("/")}` : ""}，请客服核实后再放行派单`,
        });
      }
    }
  });

  if (deferredCommitWeaverStats.length > 0) {
    await applyShippedWeaverStatsBatch(db, deferredCommitWeaverStats);
  }

  // Include any pre-existing `cancel_pickup_pending` packages (e.g. awaiting post-cooldown retry) so
  // workstation can skip heavy `admin.overview` when empty without ever stranding earlier pending cancels.
  const existingCancelPending = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { aftersaleState: "cancel_pickup_pending" },
    undefined,
    { limit: 200 },
  );
  for (const p of existingCancelPending) {
    if (p._id) cancelPickupPendingPackageIds.push(p._id);
  }

  return {
    createdPackages, mergedOrders, cancelledPreMake, cancelledInMake, earlyRefundChoiceQueued,
    heldForRiskReview, pendingReviewHeld, autoUnfrozenCount,
    cancelPickupPendingPackageIds: [...new Set(cancelPickupPendingPackageIds)],
    inTransitInterceptPackageIds: [...new Set(inTransitInterceptPackageIds)],
    signedReturnPendingPackageIds: [...new Set(signedReturnPendingPackageIds)],
    ...logCounts, needsAdminRefundExternalIds,
  };
}

/** Deduplicates `包裹中心` rows where multi-anomaly parcels explode into duplicate `(externalOrderId, trackingNo)` rows. */
export function deduplicateDouyinLogisticsRows(
  rows: readonly DouyinLogisticsCsvRow[],
): { rows: DouyinLogisticsCsvRow[]; mergedDuplicatesCount: number } {
  const byKey = new Map<string, DouyinLogisticsCsvRow>();
  let mergedDuplicatesCount = 0;

  for (const raw of rows) {
    const extId = safeTrimStr(raw.externalOrderId);
    const track = safeTrimStr(raw.trackingNo);
    const carrier = safeTrimStr(raw.carrierCode);
    const courierName = safeTrimStr(raw.courierName);
    const courierPhone = safeTrimStr(raw.courierPhone);
    const stationPhone = safeTrimStr(raw.stationPhone);
    const key = `${extId}::${track}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        externalOrderId: extId, ...(track ? { trackingNo: track } : {}), ...(carrier ? { carrierCode: carrier } : {}),
        ...(courierName ? { courierName } : {}), ...(courierPhone ? { courierPhone } : {}), ...(stationPhone ? { stationPhone } : {}),
        ...(raw.pickedUpAtMs !== undefined ? { pickedUpAtMs: raw.pickedUpAtMs } : {}),
        ...(raw.signedAtMs !== undefined ? { signedAtMs: raw.signedAtMs } : {}),
        ...(raw.anomalyTypes?.length ? { anomalyTypes: mergeAnomalyTypes(undefined, raw.anomalyTypes) } : {}),
        ...(raw.shippingCostFen !== undefined ? { shippingCostFen: raw.shippingCostFen } : {}),
      });
      continue;
    }
    mergedDuplicatesCount++;
    existing.carrierCode = existing.carrierCode || carrier || undefined;
    existing.courierName = existing.courierName || courierName || undefined;
    existing.courierPhone = existing.courierPhone || courierPhone || undefined;
    existing.stationPhone = existing.stationPhone || stationPhone || undefined;
    if (raw.pickedUpAtMs !== undefined) existing.pickedUpAtMs = existing.pickedUpAtMs !== undefined ? Math.min(existing.pickedUpAtMs, raw.pickedUpAtMs) : raw.pickedUpAtMs;
    if (raw.signedAtMs !== undefined) existing.signedAtMs = existing.signedAtMs !== undefined ? Math.max(existing.signedAtMs, raw.signedAtMs) : raw.signedAtMs;
    const merged = mergeAnomalyTypes(existing.anomalyTypes, raw.anomalyTypes);
    if (merged) existing.anomalyTypes = merged;
    if (raw.shippingCostFen !== undefined) existing.shippingCostFen = existing.shippingCostFen !== undefined ? Math.max(existing.shippingCostFen, raw.shippingCostFen) : raw.shippingCostFen;
  }
  return { rows: [...byKey.values()], mergedDuplicatesCount };
}

export async function importDouyinLogisticsCsv(
  db: DbAdapter,
  params: { rows: readonly DouyinLogisticsCsvRow[]; nowUtcMs?: number },
): Promise<{ pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; mergedDuplicatesCount: number; notFoundIds: string[] }> {
  assertBatchArray(params.rows, "物流回导表 rows", "物流回导");
  const now = params.nowUtcMs ?? Date.now();
  const blockingErrors: string[] = [];

  for (let i = 0; i < params.rows.length; i++) {
    const r = params.rows[i];
    const label = `物流回导表第 ${i + 1} 行`;
    if (!isPlainRowObject(r)) { blockingErrors.push(`${label}格式非法`); continue; }
    if (isInvalidExtId(safeTrimStr(r.externalOrderId))) blockingErrors.push(`${label}订单号疑似科学计数法或为空：${String(r.externalOrderId ?? "")}`);
    validateLogisticsTimestamps(r, label, blockingErrors, false);
    if (r.shippingCostFen !== undefined && (typeof r.shippingCostFen !== "number" || !Number.isSafeInteger(r.shippingCostFen) || r.shippingCostFen < 0)) {
      blockingErrors.push(`${label}运费金额非法：${String(r.shippingCostFen)}`);
    }
  }
  if (blockingErrors.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, blockingErrors.join("；"), { errors: blockingErrors });
  if (params.rows.length === 0) return { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, mergedDuplicatesCount: 0, notFoundIds: [] };

  const { rows: dedupedRows, mergedDuplicatesCount } = deduplicateDouyinLogisticsRows(params.rows);
  const resolvedIdxMap = await resolveDouyinExternalOrderIndices(
    db,
    dedupedRows.map((r) => r.externalOrderId),
  );
  const allTargetPkgIds = [...new Set([...resolvedIdxMap.values()].flat().map((idx) => idx.packageId).filter(Boolean))];
  const [pkgCache, shipCache] = await Promise.all([
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, allTargetPkgIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, allTargetPkgIds.map((pid) => shipmentId(pid))),
  ]);

  const counts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 };
  const notFoundIds: string[] = [];
  const rowsByPkgId = new Map<string, DouyinLogisticsCsvRow[]>();
  for (const r of dedupedRows) {
    const matchedIndices = resolvedIdxMap.get(r.externalOrderId) ?? [];
    const targetPkgIds = [...new Set(matchedIndices.map((idx) => idx.packageId).filter((pid) => pkgCache.has(pid)))];
    if (targetPkgIds.length === 0) { notFoundIds.push(r.externalOrderId); continue; }
    for (const pid of targetPkgIds) {
      const list = rowsByPkgId.get(pid) ?? rowsByPkgId.set(pid, []).get(pid)!;
      list.push(r);
    }
  }
  const deferredWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...rowsByPkgId.entries()], 16, async ([pid, pkgRows]) => {
    for (const r of pkgRows) {
      await syncDouyinPackageLogistics(db, pkgCache, pid, r, now, counts, shipCache, deferredWeaverStats);
    }
  });
  if (deferredWeaverStats.length > 0) {
    await applyShippedWeaverStatsBatch(db, deferredWeaverStats);
  }
  return { ...counts, mergedDuplicatesCount, notFoundIds };
}

/** Idempotently reconciles Doudian online-shipping freight bills (`reconciledBillKeys`) onto `SHIPMENTS.shippingCostFen`. */
export async function reconcileDouyinShippingBills(
  db: DbAdapter,
  params: { bills: readonly DouyinShippingBillInputRow[]; nowUtcMs?: number },
): Promise<{
  updatedCount: number;
  notFoundTrackingNos: string[];
  casConflictTrackingNos: string[];
  skippedReversalCount: number;
  skippedOrphanReversalTrackingNos: string[];
}> {
  assertBatchArray(params.bills, "运费账单 bills", "运费账单");
  const now = params.nowUtcMs ?? Date.now();

  const billItemsByTrack = new Map<string, Array<{ key: string; costFen: number }>>();
  const amtOccByTrack = new Map<string, Map<number, number>>();

  for (let i = 0; i < params.bills.length; i++) {
    const row = params.bills[i];
    if (!isPlainRowObject(row)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行格式非法`);
    const trackingNo = safeTrimStr(row.trackingNo);
    if (!trackingNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行运单号不能为空`);
    if (typeof row.totalCostFen !== "number" || !Number.isSafeInteger(row.totalCostFen)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行金额非法：${String(row.totalCostFen)}`);
    }

    let billKey = safeTrimStr(row.billKey);
    if (!billKey) {
      const occMap = amtOccByTrack.get(trackingNo) ?? amtOccByTrack.set(trackingNo, new Map()).get(trackingNo)!;
      const occ = (occMap.get(row.totalCostFen) ?? 0) + 1;
      occMap.set(row.totalCostFen, occ);
      billKey = `amt:${row.totalCostFen}#${occ}`;
    }
    (billItemsByTrack.get(trackingNo) ?? billItemsByTrack.set(trackingNo, []).get(trackingNo)!).push({ key: billKey, costFen: row.totalCostFen });
  }
  if (billItemsByTrack.size === 0) {
    return { updatedCount: 0, notFoundTrackingNos: [], casConflictTrackingNos: [], skippedReversalCount: 0, skippedOrphanReversalTrackingNos: [] };
  }

  const matchedShips = await findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "trackingNo", [...billItemsByTrack.keys()], { fulfillMode: "douyin_online" });
  const shipByTrack = new Map<string, ShipmentDoc[]>();
  for (const s of matchedShips) if (s.trackingNo) (shipByTrack.get(s.trackingNo) ?? shipByTrack.set(s.trackingNo, []).get(s.trackingNo)!).push(s);

  let updatedCount = 0;
  let skippedReversalCount = 0;
  const notFoundTrackingNos: string[] = [];
  const casConflictTrackingNos: string[] = [];
  const skippedOrphanReversalTrackingNos: string[] = [];

  const splitBillKeyParts = (rawKey: string): string[] => {
    if (!rawKey.includes(";")) return [rawKey];
    const parts = rawKey.split(";").map((p) => p.trim()).filter(Boolean);
    return parts.length > 0 ? [...new Set(parts)] : [rawKey];
  };

  await runBounded([...billItemsByTrack.entries()], BILL_RECONCILE_CONCURRENCY, async ([trackingNo, billItems]) => {
    const ships = shipByTrack.get(trackingNo);
    if (!ships?.length) { notFoundTrackingNos.push(trackingNo); return; }
    for (const s of ships) {
      const coveredParts = new Set((s.reconciledBillKeys ?? []).flatMap(splitBillKeyParts));
      const newKeys: string[] = [];
      const existingTotal = s.reconciledBillKeys?.length ? (s.shippingCostFen ?? 0) : 0;
      let baseTotal = existingTotal;
      let batchDelta = 0;
      let usedSuperset = false;
      let changed = false;

      for (const item of billItems) {
        const parts = splitBillKeyParts(item.key);
        if (parts.every((p) => coveredParts.has(p))) continue;

        if (parts.every((p) => !coveredParts.has(p))) {
          batchDelta += item.costFen;
          if (!Number.isSafeInteger(batchDelta) || !Number.isSafeInteger(baseTotal + batchDelta)) {
            throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
          }
          for (const p of parts) {
            coveredParts.add(p);
            newKeys.push(p);
          }
          changed = true;
        } else if (coveredParts.size > 0 && [...coveredParts].every((p) => parts.includes(p))) {
          // Incoming composite key is a strict cumulative superset of all previously reconciled lines (e.g. Day 1 "k1" -> Day 2 "k1;k2")
          baseTotal = item.costFen;
          batchDelta = 0;
          usedSuperset = true;
          for (const p of parts) {
            if (!coveredParts.has(p)) {
              coveredParts.add(p);
              newKeys.push(p);
            }
          }
          changed = true;
        }
      }
      if (!changed || newKeys.length === 0) continue;
      const finalNet = baseTotal + batchDelta;
      if (!Number.isSafeInteger(finalNet)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 累计总运费溢出`);
      }
      if (finalNet < 0) {
        if (existingTotal === 0 && !usedSuperset && batchDelta < 0) {
          skippedReversalCount++;
          if (!skippedOrphanReversalTrackingNos.includes(trackingNo)) {
            skippedOrphanReversalTrackingNos.push(trackingNo);
          }
          continue;
        }
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单运单 ${trackingNo} 对账后净运费为负：${finalNet}`);
      }

      const upd = await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, s._id, (cur) => cur.version === s.version, (cur) => ({
        ...cur, shippingCostFen: asNonNegativeFen(finalNet),
        reconciledBillKeys: [...(s.reconciledBillKeys ?? []), ...newKeys], version: cur.version + 1, updatedAt: now,
      }));
      if (upd.updated) updatedCount++;
      else casConflictTrackingNos.push(trackingNo);
    }
  });
  return { updatedCount, notFoundTrackingNos, casConflictTrackingNos, skippedReversalCount, skippedOrphanReversalTrackingNos };
}

export async function buildDoudianDispatchQueue(
  db: DbAdapter,
  params: { shopId?: string; nowUtcMs?: number; onlyEligibleNow?: boolean } = {},
): Promise<DoudianDispatchGroup[]> {
  const now = params.nowUtcMs ?? Date.now();
  const readyPkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: "ready_to_ship" });
  const nonFrozenReady = readyPkgs.filter((p) => (!p.aftersaleState || p.aftersaleState === "resolved") && !p.earlyRefundPendingAt);
  const targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const filtered = targetShopId ? nonFrozenReady.filter((p) => normalizeDoudianShopId(p.doudianShopId) === targetShopId) : nonFrozenReady;
  if (filtered.length === 0) return [];

  const weaverIds = [...new Set(filtered.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];
  const [weaverMap, shipMap] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, filtered.map((p) => shipmentId(p._id))),
  ]);

  const byWeaver = new Map<string, OrderPackageDoc[]>();
  for (const pkg of filtered) {
    const wid = pkg.assignedWeaverId ?? "unassigned";
    (byWeaver.get(wid) ?? byWeaver.set(wid, []).get(wid)!).push(pkg);
  }

  const groups: DoudianDispatchGroup[] = [];
  for (const [weaverId, pkgs] of byWeaver.entries()) {
    const w = weaverMap.get(weaverId);
    const allExtIds: string[] = [];
    const unscheduledExtIds: string[] = [];
    const skuSignatures = new Set<string>();
    const citySkuMap = new Map<string, Set<string>>();
    let pickupScheduledCount = 0;
    let unscheduledPackageCount = 0;
    let deferredPackageCount = 0;
    let preferJdUrgentRelay = false;
    let earliestDeadlineAt: number | undefined;

    const pkgRows = pkgs.map((p) => {
      const s = shipMap.get(shipmentId(p._id));
      const isScheduled = s?.status === "pickup_scheduled" || Boolean(s?.trackingNo);
      const isDeferred = !isScheduled && typeof s?.dispatchEligibleAt === "number" && s.dispatchEligibleAt > now;
      if (s?.status === "pickup_scheduled" && s.trackingNo) pickupScheduledCount++;
      if (isDeferred) deferredPackageCount++;
      if (!isScheduled && (!params.onlyEligibleNow || !isDeferred)) {
        unscheduledPackageCount++;
        unscheduledExtIds.push(...p.externalOrderIds);
        if (s?.preferJdUrgentRelay) preferJdUrgentRelay = true;
      }
      if (typeof p.promisedShipDeadlineAt === "number" && (earliestDeadlineAt === undefined || p.promisedShipDeadlineAt < earliestDeadlineAt)) {
        earliestDeadlineAt = p.promisedShipDeadlineAt;
      }
      allExtIds.push(...p.externalOrderIds);
      const sig = p.itemsSnapshot.map((i) => `${i.skuCode}x${i.qty}`).join("+");
      skuSignatures.add(sig);
      const cityKey = `${p.buyerProvince}-${p.buyerCity}`;
      (citySkuMap.get(cityKey) ?? citySkuMap.set(cityKey, new Set()).get(cityKey)!).add(sig);
      return {
        packageId: p._id, externalOrderIds: p.externalOrderIds, bagQrCode: p.bagQrCode, skuSummary: sig,
        buyerCity: `${p.buyerProvince}${p.buyerCity}`, trackingNo: s?.trackingNo, shipmentStatus: s?.status,
        ...(s?.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: s.dispatchEligibleAt } : {}),
        ...(s?.expectedPickupText ? { expectedPickupText: s.expectedPickupText } : {}),
        ...(s?.preferJdUrgentRelay ? { preferJdUrgentRelay: true } : {}),
        ...(s?.excludedCarriers?.length ? { excludedCarriers: s.excludedCarriers } : {}),
        ...(s?.reshipRequestedAt ? { reshipRequestedAt: s.reshipRequestedAt } : {}),
        ...(p.promisedShipDeadlineAt ? { promisedShipDeadlineAt: p.promisedShipDeadlineAt } : {}),
        ...(p.buyerNote ? { buyerNote: p.buyerNote } : {}),
        ...(p.doudianRiskTags?.length ? { doudianRiskTags: p.doudianRiskTags } : {}),
        ...(s?.courierName ? { courierName: s.courierName } : {}),
        ...(s?.courierPhone ? { courierPhone: s.courierPhone } : {}),
      };
    });

    if (params.onlyEligibleNow && unscheduledPackageCount === 0) continue;

    const riskLevel: MultiPackageRiskLevel =
      pkgs.length <= 1 ? "single"
        : [...citySkuMap.values()].some((set) => set.size > 1) ? "collision_high_risk"
          : skuSignatures.size > 1 ? "mixed_sku" : "same_sku";
    const syncState = w?.doudianAddrSyncState ?? "pending_sync";
    const blockedReason: DoudianDispatchGroup["blockedReason"] =
      syncState === "dirty_addr_changed" ? "dirty_addr_changed" : syncState !== "synced" ? "not_synced" : undefined;
    const groupShopId = normalizeDoudianShopId(w?.doudianShopId ?? pkgs[0]?.doudianShopId);

    groups.push({
      weaverId, weaverNo: w?.weaverNo ?? weaverId, doudianShopId: groupShopId,
      doudianAddressAlias: w?.doudianAddressAlias ?? `${groupShopId}-${w?.weaverNo ?? weaverId}-${w?.realName ?? "织女"}`,
      doudianAddrSyncState: syncState, ...(blockedReason ? { blockedReason } : {}),
      ...(w?.blockedCarriers?.length ? { blockedCarriers: w.blockedCarriers } : {}),
      ...(preferJdUrgentRelay ? { preferJdUrgentRelay: true } : {}),
      ...(earliestDeadlineAt !== undefined ? { earliestDeadlineAt } : {}),
      packageCount: pkgs.length, pickupScheduledCount, unscheduledPackageCount, deferredPackageCount, riskLevel,
      commaOrderIds: allExtIds.join(","), unscheduledCommaOrderIds: unscheduledExtIds.join(","), packages: pkgRows,
    });
  }
  return groups.sort(
    (a, b) =>
      (a.earliestDeadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.earliestDeadlineAt ?? Number.MAX_SAFE_INTEGER) ||
      b.packageCount - a.packageCount ||
      a.weaverNo.localeCompare(b.weaverNo),
  );
}

export interface AutoReshipTaskItem {
  packageId: string;
  externalOrderIds: string[];
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  trackingNo: string;
  failedCarrierCode?: string;
  excludedCarriers: string[];
  blockedCarriers: string[];
  preferJdUrgentRelay: boolean;
  reason: string;
}

export interface UrgentCancelShipmentTaskItem {
  packageId: string;
  externalOrderIds: string[];
  trackingNo: string;
  reason: string;
}

export interface FlagSyncTaskItem {
  packageId: string;
  externalOrderIds: string[];
  flagColor: DoudianInternalFlagColor;
}

/**
 * Desired-state snapshot for the single-page `online-post` 3-minute state-diff reconciler.
 * Allows crash/restart convergence with zero missed events.
 */
export async function getDoudianCopilotStateSnapshot(
  db: DbAdapter,
  params: { shopId?: string; nowUtcMs?: number } = {},
): Promise<{
  knownActiveExternalOrderIds: string[];
  readyDispatchGroups: DoudianDispatchGroup[];
  deferredDispatchCount: number;
  autoReshipTasks: AutoReshipTaskItem[];
  urgentCancelShipments: UrgentCancelShipmentTaskItem[];
  flagSyncTasks: FlagSyncTaskItem[];
  pickupTrackingOrderIds: string[];
}> {
  const now = params.nowUtcMs ?? Date.now();
  const targetShopId = params.shopId ? normalizeDoudianShopId(params.shopId) : undefined;
  const matchShop = (p: OrderPackageDoc) => !targetShopId || normalizeDoudianShopId(p.doudianShopId) === targetShopId;

  const [activePkgs, cancelledRecentPkgs, allReadyGroups] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      channel: "douyin_online",
      status: { $in: ["confirming", "waiting_dispatch", "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship"] },
    }),
    db.findWhere<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      { channel: "douyin_online", status: { $in: ["cancelled_full", "cancelled_made"] } },
      undefined,
      { orderBy: { field: "updatedAt", direction: "desc" }, limit: 100 },
    ),
    buildDoudianDispatchQueue(db, { shopId: targetShopId, nowUtcMs: now, onlyEligibleNow: false }),
  ]);

  const scopedActive = activePkgs.filter(matchShop);
  const scopedCancelled = cancelledRecentPkgs.filter(matchShop);

  const shipIds = [
    ...scopedActive.filter((p) => p.status === "ready_to_ship").map((p) => shipmentId(p._id)),
    ...scopedCancelled.map((p) => shipmentId(p._id)),
  ];
  const weaverIds = [...new Set(scopedActive.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];

  const [shipMap, weaverMap] = await Promise.all([
    shipIds.length > 0 ? getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, shipIds) : Promise.resolve(new Map<string, ShipmentDoc>()),
    weaverIds.length > 0 ? getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds) : Promise.resolve(new Map<string, UserDoc>()),
  ]);

  const knownActiveExternalOrderIds: string[] = [];
  const pickupTrackingOrderIds: string[] = [];
  const autoReshipTasks: AutoReshipTaskItem[] = [];
  const urgentCancelShipments: UrgentCancelShipmentTaskItem[] = [];
  const flagSyncTasks: FlagSyncTaskItem[] = [];

  for (const pkg of scopedActive) {
    const s = pkg.status === "ready_to_ship" ? shipMap.get(shipmentId(pkg._id)) : undefined;
    const isScheduled = s?.status === "pickup_scheduled" && Boolean(s.trackingNo);

    if (!pkg.earlyRefundPendingAt && !isScheduled) {
      knownActiveExternalOrderIds.push(...pkg.externalOrderIds);
    }

    if (isScheduled && s?.trackingNo) {
      pickupTrackingOrderIds.push(...pkg.externalOrderIds);
      const hasActiveAftersale = Boolean(pkg.aftersaleState && pkg.aftersaleState !== "resolved");
      const needsUrgentCancel = pkg.aftersaleState === "cancel_pickup_pending" || Boolean(pkg.earlyRefundPendingAt);

      if (needsUrgentCancel) {
        urgentCancelShipments.push({
          packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo,
          reason: pkg.aftersaleState === "cancel_pickup_pending"
            ? (pkg.aftersaleNote || "买家已确认退单，需取消未揽收寄件退预扣")
            : "买家退单需取消未揽收寄件退预扣",
        });
      } else if (!hasActiveAftersale && (s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT && pkg.assignedWeaverId) {
        const overdueSinceScheduled = now - s.updatedAt >= 6 * HOUR_MS;
        const nearDeadline = typeof pkg.promisedShipDeadlineAt === "number" && pkg.promisedShipDeadlineAt - now <= 6 * HOUR_MS;
        if (s.reshipRequestedAt || overdueSinceScheduled || nearDeadline) {
          const w = weaverMap.get(pkg.assignedWeaverId);
          autoReshipTasks.push({
            packageId: pkg._id,
            externalOrderIds: pkg.externalOrderIds,
            weaverId: pkg.assignedWeaverId,
            weaverNo: w?.weaverNo ?? pkg.assignedWeaverId,
            doudianAddressAlias: w?.doudianAddressAlias ?? s.doudianAddressAlias ?? pkg.assignedWeaverId,
            trackingNo: s.trackingNo,
            failedCarrierCode: s.carrierCode,
            excludedCarriers: [...new Set([...(s.excludedCarriers ?? []), ...(s.carrierCode ? [s.carrierCode] : [])])],
            blockedCarriers: w?.blockedCarriers ?? [],
            preferJdUrgentRelay: Boolean(nearDeadline),
            reason: s.reshipReason || (nearDeadline ? "临近揽收超时红线自动换快递" : "超过 6 小时未揽收自动换快递"),
          });
        }
      }
    }

    // Pure internal 4-color flag sync (never writes internal tags to buyer-visible text remarks!)
    const desiredFlag = computeDesiredDoudianFlagColor(pkg);
    if (desiredFlag !== (pkg.syncedDoudianFlagColor ?? "none") && pkg.externalOrderIds.length > 0 && !isScheduled) {
      flagSyncTasks.push({ packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, flagColor: desiredFlag });
    }
  }

  for (const pkg of scopedCancelled) {
    const s = shipMap.get(shipmentId(pkg._id));
    if (s && s.status === "pickup_scheduled" && s.trackingNo) {
      urgentCancelShipments.push({
        packageId: pkg._id, externalOrderIds: pkg.externalOrderIds, trackingNo: s.trackingNo,
        reason: "包裹已取消但抖店运单仍处于待揽收，需取消寄件退回预扣",
      });
    }
  }

  const readyDispatchGroups = allReadyGroups
    .map((g) => {
      const eligiblePkgs = g.packages.filter((p) => {
        const isScheduled = p.shipmentStatus === "pickup_scheduled" || Boolean(p.trackingNo);
        const isDeferred = !isScheduled && typeof p.dispatchEligibleAt === "number" && p.dispatchEligibleAt > now;
        return !isScheduled && !isDeferred;
      });
      const extIds = [...new Set(eligiblePkgs.flatMap((p) => p.externalOrderIds))];
      return { ...g, unscheduledPackageCount: eligiblePkgs.length, unscheduledCommaOrderIds: extIds.join(","), packages: eligiblePkgs };
    })
    .filter((g) => g.unscheduledPackageCount > 0);

  const deferredDispatchCount = allReadyGroups.reduce((sum, g) => sum + (g.deferredPackageCount ?? 0), 0);

  return {
    knownActiveExternalOrderIds: [...new Set(knownActiveExternalOrderIds)],
    readyDispatchGroups,
    deferredDispatchCount,
    autoReshipTasks,
    urgentCancelShipments,
    flagSyncTasks,
    pickupTrackingOrderIds: [...new Set(pickupTrackingOrderIds)],
  };
}

/**
 * Records zero-human auto cancel+reship completion and automatically blocks a carrier for this
 * weaver's address once consecutive no-shows reach `CARRIER_AUTO_BLOCK_THRESHOLD` (2).
 */
export async function recordAutoReshipOutcome(
  db: DbAdapter,
  params: {
    packageId: string;
    failedCarrierCode?: string;
    newTrackingNo: string;
    newCarrierCode?: string;
    courierName?: string;
    courierPhone?: string;
    stationPhone?: string;
    nowUtcMs?: number;
  },
): Promise<{ shipment: ShipmentDoc; carrierAutoBlocked?: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanTrack = safeTrimStr(params.newTrackingNo);
  if (cleanTrack.length < 6) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "新运单号格式非法");
  const failedCarrier = safeTrimStr(params.failedCarrierCode) || undefined;
  const nextCarrier = safeTrimStr(params.newCarrierCode) || undefined;

  const [pkg, ship] = await Promise.all([
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId),
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId)),
  ]);
  if (!pkg || !ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应包裹或运单");
  if ((pkg.aftersaleState && pkg.aftersaleState !== "resolved") || Boolean(pkg.earlyRefundPendingAt)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹存在进行中的售后或退单，禁止自动换发新快递");
  }
  if (pkg.status !== "ready_to_ship") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许自动换发新快递`);
  }

  const nextExcluded = [...new Set([...(ship.excludedCarriers ?? []), ...(failedCarrier ? [failedCarrier] : [])])];
  const nextEta = params.courierName
    ? `已换发${nextCarrier || "快递"}，预计今日上门（${params.courierName}）`
    : "已自动换发另一家快递，预计今日上门取件";

  const reshipPatch = {
    trackingNo: cleanTrack,
    carrierCode: nextCarrier ?? ship.carrierCode,
    courierName: safeTrimStr(params.courierName) || undefined,
    courierPhone: safeTrimStr(params.courierPhone) || undefined,
    stationPhone: safeTrimStr(params.stationPhone) || undefined,
    expectedPickupText: nextEta,
    excludedCarriers: nextExcluded,
    autoReshipCount: (ship.autoReshipCount ?? 0) + 1,
    reshipRequestedAt: undefined,
    reshipReason: undefined,
  };

  const updatedShip = await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || freshPkg.status !== "ready_to_ship" || (freshPkg.aftersaleState && freshPkg.aftersaleState !== "resolved") || Boolean(freshPkg.earlyRefundPendingAt)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "包裹状态已变更或存在进行中售后，禁止自动换发新快递");
    }
    if (ship.status === "pickup_scheduled") {
      const resetShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", undefined, now, "更新换发运单发生并发冲突");
      return mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, resetShip, "pickup_scheduled", reshipPatch, now, "更新换发运单发生并发冲突");
    }
    return mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "pickup_scheduled", reshipPatch, now, "更新换发运单发生并发冲突");
  });

  let carrierAutoBlocked: string | undefined;
  if (failedCarrier && pkg.assignedWeaverId) {
    const updUser = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => {
      const prevCount = u.carrierNoShowCounts?.[failedCarrier] ?? 0;
      const nextCount = prevCount + 1;
      const prevBlocked = u.blockedCarriers ?? [];
      const shouldBlock = nextCount >= CARRIER_AUTO_BLOCK_THRESHOLD && !prevBlocked.includes(failedCarrier);
      if (shouldBlock) carrierAutoBlocked = failedCarrier;
      return {
        ...u,
        carrierNoShowCounts: { ...(u.carrierNoShowCounts ?? {}), [failedCarrier]: nextCount },
        ...(shouldBlock ? { blockedCarriers: [...prevBlocked, failedCarrier] } : {}),
        updatedAt: now,
      };
    });
    if (!updUser.updated) carrierAutoBlocked = undefined;
  }

  return { shipment: updatedShip, ...(carrierAutoBlocked ? { carrierAutoBlocked } : {}) };
}

/** Persists synced pure internal 4-color Doudian flags so orders are not redundantly re-flagged. */
export async function recordSyncedDoudianFlags(
  db: DbAdapter,
  params: { items: ReadonlyArray<{ packageId: string; flagColor: DoudianInternalFlagColor }>; nowUtcMs?: number },
): Promise<{ updatedCount: number }> {
  const now = params.nowUtcMs ?? Date.now();
  let updatedCount = 0;
  for (const it of params.items) {
    const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, it.packageId);
    if (!pkg || pkg.syncedDoudianFlagColor === it.flagColor) continue;
    const upd = await db.atomicUpdate<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES, pkg._id, (cur) => cur.version === pkg.version,
      (cur) => ({ ...cur, syncedDoudianFlagColor: it.flagColor, version: cur.version + 1, updatedAt: now }),
    );
    if (upd.updated) updatedCount++;
  }
  return { updatedCount };
}

/** Privacy-safe fulfillment X-ray card for customer service and after-sales defense (no weaver/buyer PII). */
export async function lookupDoudianOrderFulfillmentCard(
  db: DbAdapter,
  params: { externalOrderId: string },
): Promise<{
  found: boolean; externalOrderId: string; packageId?: string; packageStatus?: OrderPackageDoc["status"];
  weaverNo?: string; startedMakingAt?: number; isMakingOrPast?: boolean; skuSummary?: string;
  bagQrCode?: string; trackingNo?: string; carrierCode?: string; shipmentStatus?: ShipmentDoc["status"];
  pickedUpAt?: number; signedAt?: number; sealedPhotoFileId?: string;
  qcPhotos?: { frontOnScaleCard: string; sidePlumpness: string }; anomalyTypes?: string[];
}> {
  const extId = safeTrimStr(params.externalOrderId);
  if (!extId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "externalOrderId 不能为空");

  const directIdx = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId));
  const idx = directIdx ?? (await db.findWhere<ExternalOrderIndexDoc>(
    COLLECTIONS.EXTERNAL_ORDER_INDEX,
    { parentExternalOrderId: extId },
    undefined,
    { limit: 1 },
  ))[0] ?? null;
  const pkg = idx ? await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId) : null;
  if (!pkg) return { found: false, externalOrderId: extId };

  const [ship, weaver, reviews] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.assignedWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId) : Promise.resolve(null),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc" }),
  ]);
  reviews.sort((a, b) => b.createdAt - a.createdAt);

  return {
    found: true, externalOrderId: extId, packageId: pkg._id, packageStatus: pkg.status,
    weaverNo: weaver?.weaverNo, startedMakingAt: pkg.acceptedAt,
    isMakingOrPast: !["confirming", "waiting_dispatch", "offered", "cancelled_full"].includes(pkg.status),
    skuSummary: pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode} ×${i.qty}`).join(" / "),
    bagQrCode: pkg.bagQrCode, trackingNo: ship?.trackingNo, carrierCode: ship?.carrierCode,
    shipmentStatus: ship?.status, pickedUpAt: ship?.pickedUpAt, signedAt: pkg.signedAt,
    sealedPhotoFileId: ship?.sealedPhotoFileId, qcPhotos: reviews[0]?.photoSlots, anomalyTypes: ship?.anomalyTypes,
  };
}

/** Batch privacy-safe fulfillment card lookup to eliminate N+1 serial cloud round-trips during aftersale capture. */
export async function batchLookupDoudianOrderFulfillmentCards(
  db: DbAdapter,
  params: { externalOrderIds: readonly string[] },
): Promise<{
  cards: Record<string, Awaited<ReturnType<typeof lookupDoudianOrderFulfillmentCard>>>;
}> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.externalOrderIds ?? []) {
    const id = safeTrimStr(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
    if (uniqueIds.length >= 200) break;
  }
  const cards: Record<string, Awaited<ReturnType<typeof lookupDoudianOrderFulfillmentCard>>> = {};
  const CHUNK_SIZE = 20;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const resolved = await Promise.all(
      chunk.map((externalOrderId) => lookupDoudianOrderFulfillmentCard(db, { externalOrderId })),
    );
    for (let j = 0; j < chunk.length; j++) {
      cards[chunk[j]!] = resolved[j]!;
    }
  }
  return { cards };
}

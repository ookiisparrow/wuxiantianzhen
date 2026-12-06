import crypto from "node:crypto";
import {
  COLLECTIONS,
  DAY_MS,
  AppError,
  ERROR_CODES,
  ZERO_FEN,
  asNonNegativeFen,
  DISPATCH_OFFER_STATUS_SPEC,
  ORDER_PACKAGE_STATUS_SPEC,
  SHIPMENT_STATUS_SPEC,
  canTransition,
  type DispatchOfferDoc,
  type Fen,
  type ExternalOrderIndexDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PhotoReviewDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
} from "@wxtz/shared";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { dispatchOfferId, externalOrderIndexId, newOrderId, newPackageId, shipmentId } from "../kit/ids.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { updateWeaverSpeedFactorOnShipped } from "../kit/speed.ts";
import { registerCancelledPackageToWeaverStock } from "../kit/stockLock.ts";
import { transitionStatus } from "../kit/transition.ts";

export interface DouyinOrderCsvRow {
  externalOrderId: string;
  skuCode: string;
  qty: number;
  paidFen: number;
  province: string;
  city: string;
  maskedName: string;
  maskedPhone: string;
  doudianShopId?: string;
  trackingNo?: string;
  pickedUpAtMs?: number;
  signedAtMs?: number;
  anomalyTypes?: string[];
  shippingCostFen?: number;
}

export interface DouyinRefundCsvRow {
  externalOrderId: string;
  refundStatus: "refunding" | "refunded";
  reason?: string;
}

export interface DouyinImportPreview {
  valid: boolean;
  blockingErrors: string[];
  newOrderCount: number;
  mergedIntoExistingPkgCount: number;
  refundSignalsCount: number;
  logisticsUpdatesCount: number;
}

const SCIENTIFIC_NOTATION_RE = /^\d+(\.\d+)?e\+\d+$/i;
const MAX_CSV_BATCH_ROWS = 10_000;

function isPlainRowObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function safeTrimStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export function buildCustomerMergeKey(
  row: Pick<DouyinOrderCsvRow, "province" | "city" | "maskedName" | "maskedPhone">,
): string {
  const raw = `${safeTrimStr(row.province)}|${safeTrimStr(row.city)}|${safeTrimStr(row.maskedName)}|${safeTrimStr(row.maskedPhone)}`;
  return crypto.createHash("sha256").update(raw).digest("hex");
}

interface ValidatedImportContext {
  preview: DouyinImportPreview;
  styleMap: Map<string, StyleDoc>;
  existingIdxMap: Map<string, ExternalOrderIndexDoc>;
  confirmingByMergeKey: Map<string, OrderPackageDoc[]>;
}

async function validateAndPreloadDouyinImport(
  db: DbAdapter,
  params: {
    orderRows: readonly DouyinOrderCsvRow[];
    refundRows?: readonly DouyinRefundCsvRow[];
    confirmZeroRefundsToday?: boolean;
  },
): Promise<ValidatedImportContext> {
  const blockingErrors: string[] = [];

  if (!Array.isArray(params.orderRows)) {
    blockingErrors.push("订单表 orderRows 必须为数组");
  } else if (params.orderRows.length > MAX_CSV_BATCH_ROWS) {
    blockingErrors.push(`单次导入订单行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
  }
  if (params.refundRows !== undefined && !Array.isArray(params.refundRows)) {
    blockingErrors.push("售后退单表 refundRows 必须为数组");
  } else if (Array.isArray(params.refundRows) && params.refundRows.length > MAX_CSV_BATCH_ROWS) {
    blockingErrors.push(`单次导入退单行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
  }

  const orderRows = Array.isArray(params.orderRows) ? params.orderRows : [];
  const refundRows = Array.isArray(params.refundRows) ? params.refundRows : undefined;

  if (refundRows === undefined && !params.confirmZeroRefundsToday) {
    blockingErrors.push("尚未上传今日售后退款表（若今日确实 0 退款，请勾选“确认今日 0 退款”后再导入）");
  }

  const allIdxKeys: string[] = [];
  for (let i = 0; i < (refundRows ?? []).length; i++) {
    const rr = refundRows![i];
    if (!isPlainRowObject(rr)) {
      blockingErrors.push(`售后退单表第 ${i + 1} 行格式非法`);
      continue;
    }
    const rid = safeTrimStr(rr.externalOrderId);
    if (!rid || SCIENTIFIC_NOTATION_RE.test(rid) || /e\+/i.test(rid)) {
      blockingErrors.push(`售后退单表第 ${i + 1} 行订单号疑似被 Excel 转为科学计数法或为空：${String(rr.externalOrderId ?? "")}`);
      continue;
    }
    allIdxKeys.push(externalOrderIndexId("douyin_online", rid));
  }

  // First pass: pure in-memory shape/field checks & collect keys for batched DB preloads
  const uniqueSkus: string[] = [];
  const parsedRows: Array<{
    idx: number;
    row: DouyinOrderCsvRow;
    extId: string;
    idxKey: string;
    skuCode: string;
  }> = [];

  for (let i = 0; i < orderRows.length; i++) {
    const r = orderRows[i];
    if (!isPlainRowObject(r)) {
      blockingErrors.push(`第 ${i + 1} 行订单格式非法`);
      continue;
    }
    const id = safeTrimStr(r.externalOrderId);
    if (!id || SCIENTIFIC_NOTATION_RE.test(id) || /e\+/i.test(id)) {
      blockingErrors.push(`第 ${i + 1} 行订单号疑似被 Excel 转为科学计数法或为空：${String(r.externalOrderId ?? "")}`);
      continue;
    }
    const skuCode = safeTrimStr(r.skuCode);
    if (!skuCode) {
      blockingErrors.push(`第 ${i + 1} 行未知或未上架的商家编码(款号)：${String(r.skuCode ?? "")}`);
      continue;
    }
    if (typeof r.qty !== "number" || !Number.isInteger(r.qty) || r.qty <= 0) {
      blockingErrors.push(`第 ${i + 1} 行数量非法：${String(r.qty)}`);
      continue;
    }
    if (typeof r.paidFen !== "number" || !Number.isSafeInteger(r.paidFen) || r.paidFen < 0) {
      blockingErrors.push(`第 ${i + 1} 行实付金额(分)须为非负整数：${String(r.paidFen)}`);
      continue;
    }
    if (
      r.pickedUpAtMs !== undefined &&
      (typeof r.pickedUpAtMs !== "number" || !Number.isSafeInteger(r.pickedUpAtMs) || r.pickedUpAtMs <= 0)
    ) {
      blockingErrors.push(`第 ${i + 1} 行揽件时间戳非法：${String(r.pickedUpAtMs)}`);
      continue;
    }
    if (
      r.signedAtMs !== undefined &&
      (typeof r.signedAtMs !== "number" || !Number.isSafeInteger(r.signedAtMs) || r.signedAtMs <= 0)
    ) {
      blockingErrors.push(`第 ${i + 1} 行签收时间戳非法：${String(r.signedAtMs)}`);
      continue;
    }

    const idxKey = externalOrderIndexId("douyin_online", id);
    uniqueSkus.push(skuCode);
    allIdxKeys.push(idxKey);
    parsedRows.push({ idx: i, row: r as unknown as DouyinOrderCsvRow, extId: id, idxKey, skuCode });
  }

  // Batch-load ONLY referenced styles + externalOrderIndex docs in parallel (2 chunked queries vs 2N+1)
  const [styleMap, existingIdxMap] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus),
    getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allIdxKeys),
  ]);

  let newOrderCount = 0;
  let mergedIntoExistingPkgCount = 0;
  let logisticsUpdatesCount = 0;
  const newMergeKeys: string[] = [];
  const newRowMergeKeys: string[] = [];
  const seenExtIds = new Set<string>();

  for (const item of parsedRows) {
    const style = styleMap.get(item.skuCode);
    if (!style || style.status !== "active") {
      blockingErrors.push(`第 ${item.idx + 1} 行未知或未上架的商家编码(款号)：${item.row.skuCode}`);
      continue;
    }
    const exists = existingIdxMap.has(item.idxKey) || seenExtIds.has(item.extId);
    seenExtIds.add(item.extId);
    if (exists) {
      if (safeTrimStr(item.row.trackingNo) || item.row.pickedUpAtMs || item.row.signedAtMs) logisticsUpdatesCount++;
    } else {
      newOrderCount++;
      const mKey = buildCustomerMergeKey(item.row);
      newMergeKeys.push(mKey);
      newRowMergeKeys.push(mKey);
    }
  }

  // Batch-load ALL open confirming packages for new merge keys ONCE (uses idx_channel_mergeKey_status)
  const confirmingByMergeKey = new Map<string, OrderPackageDoc[]>();
  if (newMergeKeys.length > 0) {
    const confirmingPkgs = await findWhereChunked<OrderPackageDoc>(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      "mergeKey",
      newMergeKeys,
      { channel: "douyin_online", status: "confirming" },
    );
    for (const pkg of confirmingPkgs) {
      if (!pkg.mergeKey) continue;
      let list = confirmingByMergeKey.get(pkg.mergeKey);
      if (!list) {
        list = [];
        confirmingByMergeKey.set(pkg.mergeKey, list);
      }
      list.push(pkg);
    }
    for (const mKey of newRowMergeKeys) {
      const candidates = confirmingByMergeKey.get(mKey);
      if (candidates && candidates.length > 0) {
        mergedIntoExistingPkgCount++;
      }
    }
  }

  return {
    preview: {
      valid: blockingErrors.length === 0,
      blockingErrors,
      newOrderCount,
      mergedIntoExistingPkgCount,
      refundSignalsCount: refundRows?.length ?? 0,
      logisticsUpdatesCount,
    },
    styleMap,
    existingIdxMap,
    confirmingByMergeKey,
  };
}

/**
 * Dry-run validator for Douyin order + refund CSV uploads.
 * Enforces the Round 9 Q7 dual-file guard: refund CSV must be uploaded OR `confirmZeroRefundsToday` explicitly checked.
 */
export async function previewDouyinImport(
  db: DbAdapter,
  params: {
    orderRows: readonly DouyinOrderCsvRow[];
    refundRows?: readonly DouyinRefundCsvRow[];
    confirmZeroRefundsToday?: boolean;
  },
): Promise<DouyinImportPreview> {
  const { preview } = await validateAndPreloadDouyinImport(db, params);
  return preview;
}

function mergeAnomalyTypes(existing: readonly string[] | undefined, incoming: readonly string[] | undefined): string[] | undefined {
  const merged = new Set<string>();
  for (const a of existing ?? []) {
    const t = safeTrimStr(a);
    if (t) merged.add(t);
  }
  for (const a of incoming ?? []) {
    const t = safeTrimStr(a);
    if (t) merged.add(t);
  }
  return merged.size > 0 ? [...merged] : undefined;
}

/**
 * Shared atomic logistics sync helper (`docs/07` §3.3 #15 & 2026-12-06 `包裹中心` probe):
 *  - `trackingNo` WITHOUT `pickedUpAtMs` and WITHOUT `signedAtMs`: strictly advances `SHIPMENTS` to
 *    `pickup_scheduled` (enabling weaver barcode verification), keeping `ORDER_PACKAGES` in `ready_to_ship`
 *    so free yarn accrual & `speedFactor` NEVER fire prematurely.
 *  - Non-empty `pickedUpAtMs` (real `揽件时间`) or `signedAtMs`: advances `ORDER_PACKAGES` `ready_to_ship -> shipped`
 *    and `SHIPMENTS` -> `in_transit`.
 *  - Non-empty `signedAtMs` (real `签收时间`): advances `ORDER_PACKAGES` `shipped -> signed` (`+7d` settlement)
 *    and `ORDERS` -> `fulfilled`.
 */
async function applyDouyinPackageLogistics(
  db: DbAdapter,
  params: {
    packageId: string;
    trackingNo?: string;
    carrierCode?: string;
    pickedUpAtMs?: number;
    signedAtMs?: number;
    anomalyTypes?: readonly string[];
    shippingCostFen?: number;
    nowUtcMs: number;
    pkgHint?: OrderPackageDoc;
  },
): Promise<{
  pickupScheduledMoved: boolean;
  shippedMoved: boolean;
  signedMoved: boolean;
  latestPkg?: OrderPackageDoc;
}> {
  const cleanTracking = params.trackingNo?.trim() || undefined;
  const cleanCarrier = params.carrierCode?.trim() || undefined;
  const { pickedUpAtMs, signedAtMs, nowUtcMs: now } = params;
  const hasRealPickup = Boolean(pickedUpAtMs || signedAtMs);
  const cleanCostFen =
    params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : undefined;

  if (!cleanTracking && !hasRealPickup && cleanCostFen === undefined && !(params.anomalyTypes?.length)) {
    return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: params.pkgHint };
  }

  // Fast-path skip if hint shows package cannot accept any further state/shipment mutation
  if (params.pkgHint) {
    const isReady = params.pkgHint.status === "ready_to_ship";
    const isShipped = params.pkgHint.status === "shipped";
    const isSigned = params.pkgHint.status === "signed";
    const canSchedule = isReady && Boolean(cleanTracking) && !hasRealPickup;
    const canShip = isReady && hasRealPickup;
    const canSign = Boolean(signedAtMs) && (isShipped || canShip);
    const canUpdateMeta =
      (isReady || isShipped || isSigned) && (cleanCostFen !== undefined || Boolean(params.anomalyTypes?.length));
    if (!canSchedule && !canShip && !canSign && !canUpdateMeta) {
      return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: params.pkgHint };
    }
  }

  const sId = shipmentId(params.packageId);
  const res = await db.transaction(async (tx) => {
    let curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!curPkg) {
      return {
        pickupScheduledMoved: false,
        shippedMoved: false,
        signedMoved: false,
        latestPkg: undefined as OrderPackageDoc | undefined,
      };
    }

    let pickupScheduledMoved = false;
    let shippedMoved = false;
    let signedMoved = false;
    let curShip: ShipmentDoc | null = null;
    let shipLoaded = false;
    const loadShip = async (): Promise<ShipmentDoc | null> => {
      if (!shipLoaded) {
        curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
        shipLoaded = true;
      }
      return curShip;
    };

    // Step 1: Waybill generated without real courier pickup (`揽件时间` empty) -> `pickup_scheduled` ONLY
    if (cleanTracking && !hasRealPickup && curPkg.status === "ready_to_ship") {
      const ship = await loadShip();
      if (!ship) {
        const freshShip: ShipmentDoc = {
          _id: sId,
          packageId: curPkg._id,
          fulfillMode: "douyin_online",
          trackingNo: cleanTracking,
          carrierCode: cleanCarrier,
          ...(params.anomalyTypes?.length ? { anomalyTypes: mergeAnomalyTypes(undefined, params.anomalyTypes) } : {}),
          ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
          pickupRetryCount: 0,
          status: "pickup_scheduled",
          version: 1,
          updatedAt: now,
        };
        await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, freshShip);
        curShip = freshShip;
        pickupScheduledMoved = true;
      } else if (ship.status === "ready_to_ship" && canTransition(SHIPMENT_STATUS_SPEC, ship.status, "pickup_scheduled")) {
        const mergedAnomalies = mergeAnomalyTypes(ship.anomalyTypes, params.anomalyTypes);
        const sTr = await transitionStatus(
          tx,
          COLLECTIONS.SHIPMENTS,
          ship._id,
          SHIPMENT_STATUS_SPEC,
          ship.status,
          "pickup_scheduled",
          ship.version,
          () => ({
            trackingNo: cleanTracking,
            carrierCode: cleanCarrier ?? ship.carrierCode,
            ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
            ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
          }),
          now,
        );
        if (sTr.moved && sTr.doc) {
          curShip = sTr.doc;
          pickupScheduledMoved = true;
        }
      } else if (ship.status === "pickup_scheduled") {
        const mergedAnomalies = mergeAnomalyTypes(ship.anomalyTypes, params.anomalyTypes);
        const needsPatch =
          ship.trackingNo !== cleanTracking ||
          (cleanCarrier && ship.carrierCode !== cleanCarrier) ||
          (cleanCostFen !== undefined && ship.shippingCostFen !== cleanCostFen) ||
          JSON.stringify(mergedAnomalies ?? []) !== JSON.stringify(ship.anomalyTypes ?? []);
        if (needsPatch) {
          const upd = await tx.atomicUpdate<ShipmentDoc>(
            COLLECTIONS.SHIPMENTS,
            ship._id,
            (s) => s.version === ship.version,
            (s) => ({
              ...s,
              trackingNo: cleanTracking ?? s.trackingNo,
              carrierCode: cleanCarrier ?? s.carrierCode,
              ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
              ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
              version: s.version + 1,
              updatedAt: now,
            }),
          );
          if (upd.doc) curShip = upd.doc;
        }
      }
    }

    // Step 2: Real courier pickup (`揽件时间` non-empty) -> `ready_to_ship -> shipped` & `SHIPMENTS -> in_transit`
    if (hasRealPickup && curPkg.status === "ready_to_ship") {
      const effectivePickupMs = pickedUpAtMs ?? signedAtMs ?? now;
      const tr = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        curPkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "ready_to_ship",
        "shipped",
        curPkg.version,
        () => ({ shippedAt: effectivePickupMs }),
        now,
      );
      if (tr.moved && tr.doc) {
        shippedMoved = true;
        curPkg = tr.doc;
        const ship = await loadShip();
        if (!ship) {
          const freshShip: ShipmentDoc = {
            _id: sId,
            packageId: curPkg._id,
            fulfillMode: "douyin_online",
            trackingNo: cleanTracking,
            carrierCode: cleanCarrier,
            pickedUpAt: effectivePickupMs,
            ...(params.anomalyTypes?.length ? { anomalyTypes: mergeAnomalyTypes(undefined, params.anomalyTypes) } : {}),
            ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
            pickupRetryCount: 0,
            status: "in_transit",
            version: 1,
            updatedAt: now,
          };
          await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, freshShip);
          curShip = freshShip;
        } else if (canTransition(SHIPMENT_STATUS_SPEC, ship.status, "in_transit")) {
          const mergedAnomalies = mergeAnomalyTypes(ship.anomalyTypes, params.anomalyTypes);
          const sTr = await transitionStatus(
            tx,
            COLLECTIONS.SHIPMENTS,
            ship._id,
            SHIPMENT_STATUS_SPEC,
            ship.status,
            "in_transit",
            ship.version,
            () => ({
              trackingNo: cleanTracking ?? ship.trackingNo,
              carrierCode: cleanCarrier ?? ship.carrierCode,
              pickedUpAt: effectivePickupMs,
              ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
              ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
            }),
            now,
          );
          if (sTr.doc) curShip = sTr.doc;
        }
      }
    }

    // Step 3: Signoff (`签收时间` non-empty) -> `shipped -> signed` + `ORDERS -> fulfilled`
    if (signedAtMs && curPkg.status === "shipped") {
      const tr = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        curPkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "shipped",
        "signed",
        curPkg.version,
        () => ({
          signedAt: signedAtMs,
          settleEligibleAt: signedAtMs + 7 * DAY_MS,
        }),
        now,
      );
      if (tr.moved && tr.doc) {
        signedMoved = true;
        curPkg = tr.doc;
        const ship = await loadShip();
        if (ship && canTransition(SHIPMENT_STATUS_SPEC, ship.status, "signed")) {
          const mergedAnomalies = mergeAnomalyTypes(ship.anomalyTypes, params.anomalyTypes);
          const sTr = await transitionStatus(
            tx,
            COLLECTIONS.SHIPMENTS,
            ship._id,
            SHIPMENT_STATUS_SPEC,
            ship.status,
            "signed",
            ship.version,
            () => ({
              trackingNo: cleanTracking ?? ship.trackingNo,
              carrierCode: cleanCarrier ?? ship.carrierCode,
              ...(pickedUpAtMs && !ship.pickedUpAt ? { pickedUpAt: pickedUpAtMs } : {}),
              ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
              ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
            }),
            now,
          );
          if (sTr.doc) curShip = sTr.doc;
        }
        for (const ordId of curPkg.orderIds) {
          await tx.atomicUpdate<OrderDoc>(
            COLLECTIONS.ORDERS,
            ordId,
            (o) => o.status === "paid",
            (o) => ({ ...o, status: "fulfilled", updatedAt: now }),
          );
        }
      }
    }

    // Step 4: Metadata-only update (anomaly tags or freight bill cost on already shipped/signed shipment)
    if (
      !pickupScheduledMoved &&
      !shippedMoved &&
      !signedMoved &&
      (cleanCostFen !== undefined || Boolean(params.anomalyTypes?.length)) &&
      (curPkg.status === "ready_to_ship" || curPkg.status === "shipped" || curPkg.status === "signed")
    ) {
      const ship = await loadShip();
      if (ship) {
        const mergedAnomalies = mergeAnomalyTypes(ship.anomalyTypes, params.anomalyTypes);
        const needsPatch =
          (cleanCostFen !== undefined && ship.shippingCostFen !== cleanCostFen) ||
          JSON.stringify(mergedAnomalies ?? []) !== JSON.stringify(ship.anomalyTypes ?? []);
        if (needsPatch) {
          const upd = await tx.atomicUpdate<ShipmentDoc>(
            COLLECTIONS.SHIPMENTS,
            ship._id,
            (s) => s.version === ship.version,
            (s) => ({
              ...s,
              ...(mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
              ...(cleanCostFen !== undefined ? { shippingCostFen: cleanCostFen } : {}),
              version: s.version + 1,
              updatedAt: now,
            }),
          );
          if (upd.doc) curShip = upd.doc;
        }
      }
    }

    return { pickupScheduledMoved, shippedMoved, signedMoved, latestPkg: curPkg };
  });

  if (res.shippedMoved && res.latestPkg) {
    await updateWeaverSpeedFactorOnShipped(db, res.latestPkg, now);
  }
  return res;
}

/**
 * Commits Douyin incremental import:
 *  1. Processes refunds FIRST (preventing wasted dispatch on overnight cancellations);
 *  2. Merges new orders within `confirming` window up to `maxSingleCustomerMin` cap;
 *  3. Updates tracking numbers & signoff timestamps (`settleEligibleAt = signedAt + 7d`).
 */
export async function commitDouyinImport(
  db: DbAdapter,
  params: {
    orderRows: readonly DouyinOrderCsvRow[];
    refundRows?: readonly DouyinRefundCsvRow[];
    confirmZeroRefundsToday?: boolean;
    legalEntityId?: string;
    doudianShopId?: string;
    dispatchableAtMs: number;
    maxSingleCustomerMin?: number; // default 1680 min (14d * 4h * 0.5)
    nowUtcMs?: number;
  },
): Promise<{
  createdPackages: number;
  mergedOrders: number;
  cancelledPreMake: number;
  cancelledInMake: number;
  pickupScheduledUpdated: number;
  shippedUpdated: number;
  signedUpdated: number;
}> {
  const { preview, styleMap, existingIdxMap, confirmingByMergeKey } = await validateAndPreloadDouyinImport(db, params);
  if (!preview.valid) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, preview.blockingErrors.join("；"), {
      errors: preview.blockingErrors,
    });
  }

  const now = params.nowUtcMs ?? Date.now();
  const maxMin = params.maxSingleCustomerMin ?? 1680;
  let createdPackages = 0;
  let mergedOrders = 0;
  let cancelledPreMake = 0;
  let cancelledInMake = 0;
  let pickupScheduledUpdated = 0;
  let shippedUpdated = 0;
  let signedUpdated = 0;

  // Step 1: Process refunds FIRST (atomic per-order tx, zero partial-failure corruption)
  const refundRows = params.refundRows ?? [];
  for (const ref of refundRows) {
    const extId = ref.externalOrderId.trim();
    const idxKey = externalOrderIndexId("douyin_online", extId);
    const preIdx = existingIdxMap.get(idxKey);
    if (!preIdx) continue;

    const refundOutcome = await db.transaction(
      async (tx): Promise<{ kind: "none" | "pre" | "post"; compactWeaverId?: string }> => {
        const idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey);
        if (!idx) return { kind: "none" };

        const ord = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, idx.orderId);
        if (ord?.status === "refunded") return { kind: "none" };

        const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
        if (!pkg) return { kind: "none" };

        const isPreMake =
          pkg.status === "confirming" || pkg.status === "waiting_dispatch" || pkg.status === "offered";
        const isUnshippedPostMake =
          pkg.status === "making" ||
          pkg.status === "photo_review" ||
          pkg.status === "awaiting_seal" ||
          pkg.status === "ready_to_ship";

        if (!isPreMake && !isUnshippedPostMake) return { kind: "none" };

        // Partial refund on a merged package: atomically detach ONLY the refunded order, preserving sibling paid orders!
        if (pkg.orderIds.length > 1 && ord) {
          let remainingDeduct = ord.qty;
          const nextItems: PackageItemSnapshot[] = [];
          const detachedItems: PackageItemSnapshot[] = [];

          for (const it of pkg.itemsSnapshot) {
            if (remainingDeduct > 0 && it.skuCode === ord.skuCode) {
              const take = Math.min(it.qty, remainingDeduct);
              remainingDeduct -= take;
              detachedItems.push({ ...it, qty: take });
              if (it.qty - take > 0) {
                nextItems.push({ ...it, qty: it.qty - take });
              }
            } else {
              nextItems.push(it);
            }
          }
          const nextMin = nextItems.reduce((s, it) => s + it.standardMin * it.qty, 0);
          const detachedMin = detachedItems.reduce((s, it) => s + it.standardMin * it.qty, 0);

          const upd = await tx.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES,
            pkg._id,
            (cur) => cur.version === pkg.version && cur.status === pkg.status && cur.orderIds.includes(ord._id),
            (cur) => ({
              ...cur,
              orderIds: cur.orderIds.filter((id) => id !== ord._id),
              externalOrderIds: cur.externalOrderIds.filter((id) => id !== extId),
              itemsSnapshot: nextItems,
              totalMin: nextMin,
              version: cur.version + 1,
              updatedAt: now,
            }),
          );
          if (!upd.updated) {
            return { kind: "none" };
          }

          const splitPkgId = newPackageId();
          const splitPkg: OrderPackageDoc = {
            ...pkg,
            _id: splitPkgId,
            orderIds: [ord._id],
            externalOrderIds: [extId],
            itemsSnapshot: detachedItems,
            totalMin: detachedMin,
            status: isPreMake ? "cancelled_full" : "cancelled_made",
            queueSeq: undefined,
            stallPromptedAt: undefined,
            version: 1,
            updatedAt: now,
          };
          await tx.insert(COLLECTIONS.ORDER_PACKAGES, splitPkg);
          await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
            ...idx,
            packageId: splitPkgId,
          });
          await tx.atomicUpdate<OrderDoc>(
            COLLECTIONS.ORDERS,
            ord._id,
            () => true,
            (cur) => ({ ...cur, status: "refunded", updatedAt: now }),
          );

          if (isPreMake) {
            return { kind: "pre" };
          }
          if (pkg.assignedWeaverId) {
            await registerCancelledPackageToWeaverStock(tx, splitPkg, now);
          }
          return { kind: "post" };
        }

        if (isPreMake) {
          const tr = await transitionStatus(
            tx,
            COLLECTIONS.ORDER_PACKAGES,
            pkg._id,
            ORDER_PACKAGE_STATUS_SPEC,
            pkg.status,
            "cancelled_full",
            pkg.version,
            () => ({ assignedWeaverId: undefined }),
            now,
          );
          if (!tr.moved) return { kind: "none" };

          if (pkg.status === "offered" && pkg.attemptCount > 0) {
            const offId = dispatchOfferId(pkg._id, pkg.attemptCount);
            const off = await tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offId);
            if (off && off.status === "pending") {
              await transitionStatus(
                tx,
                COLLECTIONS.DISPATCH_OFFERS,
                off._id,
                DISPATCH_OFFER_STATUS_SPEC,
                "pending",
                "cancelled",
                off.version,
                () => ({ respondedAt: now }),
                now,
              );
            }
          }
          if (ord) {
            await tx.atomicUpdate<OrderDoc>(
              COLLECTIONS.ORDERS,
              ord._id,
              () => true,
              (cur) => ({ ...cur, status: "refunded", updatedAt: now }),
            );
          }
          return { kind: "pre" };
        }

        const weaverId = pkg.assignedWeaverId;
        const tr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          pkg.status,
          "cancelled_made",
          pkg.version,
          () => ({ queueSeq: undefined, stallPromptedAt: undefined }),
          now,
        );
        if (!tr.moved) return { kind: "none" };

        if (ord) {
          await tx.atomicUpdate<OrderDoc>(
            COLLECTIONS.ORDERS,
            ord._id,
            () => true,
            (cur) => ({ ...cur, status: "refunded", updatedAt: now }),
          );
        }
        if (weaverId) {
          await registerCancelledPackageToWeaverStock(tx, pkg, now);
        }
        return { kind: "post", compactWeaverId: weaverId };
      },
    );

    if (refundOutcome.kind === "pre") {
      cancelledPreMake++;
    } else if (refundOutcome.kind === "post") {
      cancelledInMake++;
      if (refundOutcome.compactWeaverId) {
        await compactWeaverQueue(db, refundOutcome.compactWeaverId, now);
      }
    }
  }

  const refundedExtIds = new Set(refundRows.map((r) => r.externalOrderId.trim()));

  // Preload packages for existing order rows that actually carry logistics/signoff updates (eliminates N+1 db.get)
  const logisticsPkgIds: string[] = [];
  for (const r of params.orderRows) {
    const extId = r.externalOrderId.trim();
    const existingIdx = existingIdxMap.get(externalOrderIndexId("douyin_online", extId));
    if (existingIdx && (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs)) {
      logisticsPkgIds.push(existingIdx.packageId);
    }
  }
  const logisticsPkgCache =
    logisticsPkgIds.length > 0
      ? await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, logisticsPkgIds)
      : new Map<string, OrderPackageDoc>();

  // Step 2: Import new orders & update logistics on existing orders
  for (const r of params.orderRows) {
    const extId = r.externalOrderId.trim();
    const idxKey = externalOrderIndexId("douyin_online", extId);
    const existingIdx = existingIdxMap.get(idxKey);

    if (existingIdx) {
      if (safeTrimStr(r.trackingNo) || r.pickedUpAtMs || r.signedAtMs) {
        const logRes = await applyDouyinPackageLogistics(db, {
          packageId: existingIdx.packageId,
          trackingNo: r.trackingNo,
          pickedUpAtMs: r.pickedUpAtMs,
          signedAtMs: r.signedAtMs,
          anomalyTypes: r.anomalyTypes,
          shippingCostFen: r.shippingCostFen,
          nowUtcMs: now,
          pkgHint: logisticsPkgCache.get(existingIdx.packageId),
        });
        if (logRes.latestPkg) logisticsPkgCache.set(existingIdx.packageId, logRes.latestPkg);
        if (logRes.pickupScheduledMoved) pickupScheduledUpdated++;
        if (logRes.shippedMoved) shippedUpdated++;
        if (logRes.signedMoved) signedUpdated++;
      }
      continue;
    }

    // Atomic claim-first import per new externalOrderId so concurrent CSV commits NEVER build duplicate packages!
    const style = styleMap.get(r.skuCode.trim())!;
    const isAlreadyRefunded = refundedExtIds.has(extId);
    const itemMin = style.standardMin * r.qty;
    const snapItem: PackageItemSnapshot = {
      skuCode: style._id,
      skuName: style.name,
      qty: r.qty,
      standardMin: style.standardMin,
      yarnBomSnapshot: style.yarnBom.map((b) => ({
        yarnCode: b.yarnCode,
        consumedG: Math.ceil((b.netWeightG * (10000 + style.wasteRateBp)) / 10000),
      })),
      materialCostFen: style.materialCostFen,
      craftFeeFen: style.craftFeeFen,
      yarnPoolAccrualFen: style.yarnPoolAccrualFen,
      weaverShipShareFen: style.weaverShipShareFen,
      saleType: "made_to_order",
    };
    const mergeKey = buildCustomerMergeKey(r);
    const rowShopId = r.doudianShopId?.trim() || params.doudianShopId?.trim() || undefined;
    const rowEntityId = params.legalEntityId?.trim() || undefined;

    // Resolve merge candidates from the preloaded & incrementally maintained Map (0 extra findWhere per row!)
    const mergeCandidateIds: string[] = [];
    if (!isAlreadyRefunded) {
      const bucket = confirmingByMergeKey.get(mergeKey);
      if (bucket) {
        for (const p of bucket) {
          if (
            p.status === "confirming" &&
            now < p.dispatchableAt &&
            p.totalMin + itemMin <= maxMin &&
            (p.doudianShopId ?? undefined) === rowShopId &&
            (p.legalEntityId ?? undefined) === rowEntityId
          ) {
            mergeCandidateIds.push(p._id);
          }
        }
      }
    }

    const rowResult = await db.transaction(
      async (
        tx,
      ): Promise<{
        outcome: "skipped" | "cancelled_pre" | "merged" | "created";
        idxDoc?: ExternalOrderIndexDoc;
        pkgDoc?: OrderPackageDoc;
      }> => {
        // 1. Claim deterministic externalOrderIndex FIRST inside transaction (single-doc only!)
        const ordId = newOrderId();
        const idxClaim = await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
          _id: idxKey,
          orderId: ordId,
          packageId: "",
          createdAt: now,
        });
        if (!idxClaim.inserted) {
          return { outcome: "skipped" };
        }

        const orderDoc: OrderDoc = {
          _id: ordId,
          channel: "douyin_online",
          ...(rowEntityId ? { legalEntityId: rowEntityId } : {}),
          ...(rowShopId ? { doudianShopId: rowShopId } : {}),
          externalOrderId: extId,
          skuCode: style._id,
          qty: r.qty,
          totalPaidFen: asNonNegativeFen(r.paidFen) as Fen,
          buyerShipFeeFen: ZERO_FEN,
          status: isAlreadyRefunded ? "refunded" : "paid",
          paidAt: now,
          createdAt: now,
          updatedAt: now,
        };
        await tx.insert(COLLECTIONS.ORDERS, orderDoc);

        if (isAlreadyRefunded) {
          const pkgId = newPackageId();
          const cancelledPkg: OrderPackageDoc = {
            _id: pkgId,
            channel: "douyin_online",
            ...(rowEntityId ? { legalEntityId: rowEntityId } : {}),
            ...(rowShopId ? { doudianShopId: rowShopId } : {}),
            poolTarget: "live",
            orderIds: [ordId],
            externalOrderIds: [extId],
            buyerProvince: safeTrimStr(r.province),
            buyerCity: safeTrimStr(r.city),
            mergeKey,
            itemsSnapshot: [snapItem],
            totalMin: itemMin,
            status: "cancelled_full",
            isReadyStockReuse: false,
            attemptCount: 0,
            reviewMode: "required",
            dispatchableAt: params.dispatchableAtMs,
            dueAt: now + 14 * DAY_MS,
            version: 1,
            updatedAt: now,
          };
          await tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, cancelledPkg);
          const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId: pkgId, createdAt: now };
          await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc);
          return { outcome: "cancelled_pre", idxDoc };
        }

        // Try single-doc CAS merge into pre-fetched confirming package candidate
        for (const candidateId of mergeCandidateIds) {
          const upd = await tx.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES,
            candidateId,
            (cur) =>
              cur.status === "confirming" &&
              now < cur.dispatchableAt &&
              cur.totalMin + itemMin <= maxMin &&
              (cur.doudianShopId ?? undefined) === rowShopId &&
              (cur.legalEntityId ?? undefined) === rowEntityId,
            (cur) => ({
              ...cur,
              orderIds: [...cur.orderIds, ordId],
              externalOrderIds: [...cur.externalOrderIds, extId],
              itemsSnapshot: [...cur.itemsSnapshot, snapItem],
              totalMin: cur.totalMin + itemMin,
              version: cur.version + 1,
              updatedAt: now,
            }),
          );
          if (upd.updated && upd.doc) {
            const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId: candidateId, createdAt: now };
            await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc);
            return { outcome: "merged", idxDoc, pkgDoc: upd.doc };
          }
        }

        // Otherwise create a fresh confirming package
        const pkgId = newPackageId();
        const createdPkg: OrderPackageDoc = {
          _id: pkgId,
          channel: "douyin_online",
          ...(rowEntityId ? { legalEntityId: rowEntityId } : {}),
          ...(rowShopId ? { doudianShopId: rowShopId } : {}),
          poolTarget: "live",
          orderIds: [ordId],
          externalOrderIds: [extId],
          buyerProvince: safeTrimStr(r.province),
          buyerCity: safeTrimStr(r.city),
          mergeKey,
          itemsSnapshot: [snapItem],
          totalMin: itemMin,
          status: "confirming",
          isReadyStockReuse: false,
          attemptCount: 0,
          reviewMode: "required",
          dispatchableAt: params.dispatchableAtMs,
          dueAt: now + 14 * DAY_MS,
          version: 1,
          updatedAt: now,
        };
        await tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, createdPkg);
        const idxDoc: ExternalOrderIndexDoc = { _id: idxKey, orderId: ordId, packageId: pkgId, createdAt: now };
        await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxDoc);
        return { outcome: "created", idxDoc, pkgDoc: createdPkg };
      },
    );

    if (rowResult.idxDoc) {
      existingIdxMap.set(idxKey, rowResult.idxDoc);
    }
    if (rowResult.pkgDoc) {
      let bucket = confirmingByMergeKey.get(mergeKey);
      if (!bucket) {
        bucket = [];
        confirmingByMergeKey.set(mergeKey, bucket);
      }
      const existingPos = bucket.findIndex((p) => p._id === rowResult.pkgDoc!._id);
      if (existingPos >= 0) bucket[existingPos] = rowResult.pkgDoc;
      else bucket.push(rowResult.pkgDoc);
    }

    if (rowResult.outcome === "cancelled_pre") cancelledPreMake++;
    else if (rowResult.outcome === "merged") mergedOrders++;
    else if (rowResult.outcome === "created") createdPackages++;
  }

  return {
    createdPackages,
    mergedOrders,
    cancelledPreMake,
    cancelledInMake,
    pickupScheduledUpdated,
    shippedUpdated,
    signedUpdated,
  };
}

export interface DouyinLogisticsCsvRow {
  externalOrderId: string;
  trackingNo?: string;
  carrierCode?: string;
  /** Real courier pickup timestamp (`包裹中心` column `揽件时间`). Required to transition `ready_to_ship -> shipped`. */
  pickedUpAtMs?: number;
  /** Real delivery signoff timestamp (`包裹中心` column `签收时间`). */
  signedAtMs?: number;
  /** Deduplicated anomaly alert tags from `包裹中心` (e.g. `即将揽收超时`, `即将发运超时`). */
  anomalyTypes?: string[];
  /** Optional reconciled total freight cost in Fen (pre-deducted + next-day weight diff). */
  shippingCostFen?: number;
}

/**
 * Deduplicates `包裹中心导出-*.xlsx` rows where one parcel with multiple anomalies explodes into
 * multiple rows with identical `(externalOrderId, trackingNo)` (2026-12-06 live probe finding).
 */
export function deduplicateDouyinLogisticsRows(
  rows: readonly DouyinLogisticsCsvRow[],
): { rows: DouyinLogisticsCsvRow[]; mergedDuplicatesCount: number } {
  const byKey = new Map<string, DouyinLogisticsCsvRow>();
  let mergedDuplicatesCount = 0;

  for (const raw of rows) {
    const extId = safeTrimStr(raw.externalOrderId);
    const track = safeTrimStr(raw.trackingNo);
    const key = `${extId}::${track}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        externalOrderId: extId,
        ...(track ? { trackingNo: track } : {}),
        ...(safeTrimStr(raw.carrierCode) ? { carrierCode: safeTrimStr(raw.carrierCode) } : {}),
        ...(raw.pickedUpAtMs !== undefined ? { pickedUpAtMs: raw.pickedUpAtMs } : {}),
        ...(raw.signedAtMs !== undefined ? { signedAtMs: raw.signedAtMs } : {}),
        ...(raw.anomalyTypes?.length ? { anomalyTypes: mergeAnomalyTypes(undefined, raw.anomalyTypes) } : {}),
        ...(raw.shippingCostFen !== undefined ? { shippingCostFen: raw.shippingCostFen } : {}),
      });
    } else {
      mergedDuplicatesCount++;
      existing.carrierCode = existing.carrierCode || safeTrimStr(raw.carrierCode) || undefined;
      if (raw.pickedUpAtMs !== undefined) {
        existing.pickedUpAtMs =
          existing.pickedUpAtMs !== undefined ? Math.min(existing.pickedUpAtMs, raw.pickedUpAtMs) : raw.pickedUpAtMs;
      }
      if (raw.signedAtMs !== undefined) {
        existing.signedAtMs =
          existing.signedAtMs !== undefined ? Math.max(existing.signedAtMs, raw.signedAtMs) : raw.signedAtMs;
      }
      const merged = mergeAnomalyTypes(existing.anomalyTypes, raw.anomalyTypes);
      if (merged) existing.anomalyTypes = merged;
      if (raw.shippingCostFen !== undefined) {
        existing.shippingCostFen = raw.shippingCostFen;
      }
    }
  }

  return { rows: [...byKey.values()], mergedDuplicatesCount };
}

/**
 * Dedicated Douyin `包裹中心` / online-shipping waybill, pickup & signoff back-import (`docs/07` §4.1 & §5.1).
 * Strictly separates:
 *  1) `trackingNo` only -> `shipments.status = 'pickup_scheduled'` (package stays `ready_to_ship`, no premature yarn accrual);
 *  2) non-empty `pickedUpAtMs` (`揽件时间`) -> `ready_to_ship -> shipped` (`speedFactor` updated);
 *  3) non-empty `signedAtMs` (`签收时间`) -> `shipped -> signed` (`+7d` settlement + `orders.status = 'fulfilled'`).
 */
export async function importDouyinLogisticsCsv(
  db: DbAdapter,
  params: {
    rows: readonly DouyinLogisticsCsvRow[];
    nowUtcMs?: number;
  },
): Promise<{
  pickupScheduledUpdated: number;
  shippedUpdated: number;
  signedUpdated: number;
  mergedDuplicatesCount: number;
  notFoundIds: string[];
}> {
  if (!Array.isArray(params.rows)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "物流回导表 rows 必须为数组");
  }
  if (params.rows.length > MAX_CSV_BATCH_ROWS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次物流回导行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
  }

  const now = params.nowUtcMs ?? Date.now();
  const blockingErrors: string[] = [];

  for (let i = 0; i < params.rows.length; i++) {
    const r = params.rows[i];
    if (!isPlainRowObject(r)) {
      blockingErrors.push(`物流回导表第 ${i + 1} 行格式非法`);
      continue;
    }
    const extId = safeTrimStr(r.externalOrderId);
    if (!extId || SCIENTIFIC_NOTATION_RE.test(extId) || /e\+/i.test(extId)) {
      blockingErrors.push(`物流回导表第 ${i + 1} 行订单号疑似科学计数法或为空：${String(r.externalOrderId ?? "")}`);
    }
    if (
      r.pickedUpAtMs !== undefined &&
      (typeof r.pickedUpAtMs !== "number" || !Number.isSafeInteger(r.pickedUpAtMs) || r.pickedUpAtMs <= 0)
    ) {
      blockingErrors.push(`物流回导表第 ${i + 1} 行揽件时间戳非法：${String(r.pickedUpAtMs)}`);
    }
    if (
      r.signedAtMs !== undefined &&
      (typeof r.signedAtMs !== "number" || !Number.isSafeInteger(r.signedAtMs) || r.signedAtMs <= 0)
    ) {
      blockingErrors.push(`物流回导表第 ${i + 1} 行签收时间戳非法：${String(r.signedAtMs)}`);
    }
    if (
      r.shippingCostFen !== undefined &&
      (typeof r.shippingCostFen !== "number" || !Number.isSafeInteger(r.shippingCostFen) || r.shippingCostFen < 0)
    ) {
      blockingErrors.push(`物流回导表第 ${i + 1} 行运费金额非法：${String(r.shippingCostFen)}`);
    }
  }
  if (blockingErrors.length > 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, blockingErrors.join("；"), { errors: blockingErrors });
  }

  if (params.rows.length === 0) {
    return {
      pickupScheduledUpdated: 0,
      shippedUpdated: 0,
      signedUpdated: 0,
      mergedDuplicatesCount: 0,
      notFoundIds: [],
    };
  }

  const { rows: dedupedRows, mergedDuplicatesCount } = deduplicateDouyinLogisticsRows(params.rows);

  // Batch-preload all ExternalOrderIndex docs and then all referenced OrderPackage docs
  const idxKeys = dedupedRows.map((r) => externalOrderIndexId("douyin_online", r.externalOrderId));
  const idxMap = await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKeys);
  const pkgIds = [...idxMap.values()].map((idx) => idx.packageId);
  const pkgCache = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pkgIds);

  let pickupScheduledUpdated = 0;
  let shippedUpdated = 0;
  let signedUpdated = 0;
  const notFoundIds: string[] = [];

  for (const r of dedupedRows) {
    const extId = r.externalOrderId;
    const idx = idxMap.get(externalOrderIndexId("douyin_online", extId));
    if (!idx) {
      notFoundIds.push(extId);
      continue;
    }

    const pkgHint = pkgCache.get(idx.packageId);
    if (!pkgHint) {
      notFoundIds.push(extId);
      continue;
    }

    const res = await applyDouyinPackageLogistics(db, {
      packageId: idx.packageId,
      trackingNo: r.trackingNo,
      carrierCode: r.carrierCode,
      pickedUpAtMs: r.pickedUpAtMs,
      signedAtMs: r.signedAtMs,
      anomalyTypes: r.anomalyTypes,
      shippingCostFen: r.shippingCostFen,
      nowUtcMs: now,
      pkgHint,
    });
    if (res.latestPkg) pkgCache.set(idx.packageId, res.latestPkg);
    if (res.pickupScheduledMoved) pickupScheduledUpdated++;
    if (res.shippedMoved) shippedUpdated++;
    if (res.signedMoved) signedUpdated++;
  }

  return {
    pickupScheduledUpdated,
    shippedUpdated,
    signedUpdated,
    mergedDuplicatesCount,
    notFoundIds,
  };
}

export interface DouyinShippingBillInputRow {
  trackingNo: string;
  totalCostFen: number;
}

/**
 * Reconciles summed Doudian online-shipping freight bills (`配送费（预扣）` + next-day weight diff `配送费`)
 * grouped by `trackingNo` onto `SHIPMENTS.shippingCostFen` (`docs/02` §2 & `docs/06` §1.6 P0-3).
 */
export async function reconcileDouyinShippingBills(
  db: DbAdapter,
  params: {
    bills: readonly DouyinShippingBillInputRow[];
    nowUtcMs?: number;
  },
): Promise<{ updatedCount: number; notFoundTrackingNos: string[] }> {
  if (!Array.isArray(params.bills)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "运费账单 bills 必须为数组");
  }
  const now = params.nowUtcMs ?? Date.now();
  const summed = new Map<string, number>();
  for (let i = 0; i < params.bills.length; i++) {
    const row = params.bills[i];
    if (!isPlainRowObject(row)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行格式非法`);
    }
    const trackingNo = safeTrimStr(row.trackingNo);
    if (!trackingNo) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行运单号不能为空`);
    }
    if (typeof row.totalCostFen !== "number" || !Number.isSafeInteger(row.totalCostFen) || row.totalCostFen < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `运费账单第 ${i + 1} 行金额非法：${String(row.totalCostFen)}`);
    }
    summed.set(trackingNo, (summed.get(trackingNo) ?? 0) + row.totalCostFen);
  }
  if (summed.size === 0) return { updatedCount: 0, notFoundTrackingNos: [] };

  const trackingList = [...summed.keys()];
  const matchedShips = await findWhereChunked<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, "trackingNo", trackingList);
  const shipByTrack = new Map<string, ShipmentDoc[]>();
  for (const s of matchedShips) {
    if (!s.trackingNo) continue;
    const list = shipByTrack.get(s.trackingNo) ?? [];
    list.push(s);
    shipByTrack.set(s.trackingNo, list);
  }

  let updatedCount = 0;
  const notFoundTrackingNos: string[] = [];
  for (const [trackingNo, totalFen] of summed.entries()) {
    const ships = shipByTrack.get(trackingNo);
    if (!ships || ships.length === 0) {
      notFoundTrackingNos.push(trackingNo);
      continue;
    }
    const costFen = asNonNegativeFen(totalFen);
    for (const s of ships) {
      const upd = await db.atomicUpdate<ShipmentDoc>(
        COLLECTIONS.SHIPMENTS,
        s._id,
        (cur) => cur.version === s.version,
        (cur) => ({ ...cur, shippingCostFen: costFen, version: cur.version + 1, updatedAt: now }),
      );
      if (upd.updated) updatedCount++;
    }
  }
  return { updatedCount, notFoundTrackingNos };
}

export type MultiPackageRiskLevel = "single" | "same_sku" | "mixed_sku" | "collision_high_risk";

export interface DoudianDispatchGroup {
  weaverId: string;
  weaverNo: string;
  doudianShopId: string;
  doudianAddressAlias: string;
  doudianAddrSyncState: UserDoc["doudianAddrSyncState"] | "pending_sync";
  packageCount: number;
  pickupScheduledCount: number;
  riskLevel: MultiPackageRiskLevel;
  commaOrderIds: string;
  packages: Array<{
    packageId: string;
    externalOrderIds: string[];
    bagQrCode?: string;
    skuSummary: string;
    buyerCity: string;
    trackingNo?: string;
    shipmentStatus?: ShipmentDoc["status"];
  }>;
}

/**
 * Builds the weaver-grouped Doudian PC online-shipping dispatch queue (`docs/06` §1.6 P0-1 & `docs/07` §4.1),
 * computing multi-package mislabeling risk badges (`single` / `same_sku` / `mixed_sku` / `collision_high_risk`).
 */
export async function buildDoudianDispatchQueue(
  db: DbAdapter,
  params: { shopId?: string } = {},
): Promise<DoudianDispatchGroup[]> {
  const readyPkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    channel: "douyin_online",
    status: "ready_to_ship",
  });
  const filtered = params.shopId
    ? readyPkgs.filter((p) => !p.doudianShopId || p.doudianShopId === params.shopId)
    : readyPkgs;
  if (filtered.length === 0) return [];

  const weaverIds = [...new Set(filtered.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];
  const shipIds = filtered.map((p) => shipmentId(p._id));
  const [weaverMap, shipMap] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, shipIds),
  ]);

  const byWeaver = new Map<string, OrderPackageDoc[]>();
  for (const pkg of filtered) {
    const wid = pkg.assignedWeaverId ?? "unassigned";
    const list = byWeaver.get(wid) ?? [];
    list.push(pkg);
    byWeaver.set(wid, list);
  }

  const groups: DoudianDispatchGroup[] = [];
  for (const [weaverId, pkgs] of byWeaver.entries()) {
    const w = weaverMap.get(weaverId);
    const allExtIds: string[] = [];
    const skuSignatures = new Set<string>();
    const citySkuMap = new Map<string, Set<string>>();
    let pickupScheduledCount = 0;

    const pkgRows = pkgs.map((p) => {
      const s = shipMap.get(shipmentId(p._id));
      if (s?.status === "pickup_scheduled" && s.trackingNo) pickupScheduledCount++;
      for (const eid of p.externalOrderIds) allExtIds.push(eid);
      const sig = p.itemsSnapshot.map((i) => `${i.skuCode}x${i.qty}`).join("+");
      skuSignatures.add(sig);
      const cityKey = `${p.buyerProvince}-${p.buyerCity}`;
      const citySkus = citySkuMap.get(cityKey) ?? new Set<string>();
      citySkus.add(sig);
      citySkuMap.set(cityKey, citySkus);
      return {
        packageId: p._id,
        externalOrderIds: p.externalOrderIds,
        bagQrCode: p.bagQrCode,
        skuSummary: sig,
        buyerCity: `${p.buyerProvince}${p.buyerCity}`,
        trackingNo: s?.trackingNo,
        shipmentStatus: s?.status,
      };
    });

    let riskLevel: MultiPackageRiskLevel = "single";
    if (pkgs.length > 1) {
      const hasSameCityDifferentSku = [...citySkuMap.values()].some((set) => set.size > 1);
      if (hasSameCityDifferentSku) riskLevel = "collision_high_risk";
      else if (skuSignatures.size > 1) riskLevel = "mixed_sku";
      else riskLevel = "same_sku";
    }

    groups.push({
      weaverId,
      weaverNo: w?.weaverNo ?? weaverId,
      doudianShopId: w?.doudianShopId ?? "D1",
      doudianAddressAlias: w?.doudianAddressAlias ?? `${w?.doudianShopId ?? "D1"}-${w?.weaverNo ?? weaverId}-${w?.realName ?? "织女"}`,
      doudianAddrSyncState: w?.doudianAddrSyncState ?? "pending_sync",
      packageCount: pkgs.length,
      pickupScheduledCount,
      riskLevel,
      commaOrderIds: allExtIds.join(","),
      packages: pkgRows,
    });
  }

  groups.sort((a, b) => b.packageCount - a.packageCount || a.weaverNo.localeCompare(b.weaverNo));
  return groups;
}

/**
 * Privacy-safe fulfillment X-ray card for FeiGe customer service (`P1-1`) and After-Sales defense (`P1-2`).
 * Never exposes weaver personal phone/address or plaintext buyer PII.
 */
export async function lookupDoudianOrderFulfillmentCard(
  db: DbAdapter,
  params: { externalOrderId: string },
): Promise<{
  found: boolean;
  externalOrderId: string;
  packageId?: string;
  packageStatus?: OrderPackageDoc["status"];
  weaverNo?: string;
  startedMakingAt?: number;
  isMakingOrPast?: boolean;
  skuSummary?: string;
  bagQrCode?: string;
  trackingNo?: string;
  carrierCode?: string;
  shipmentStatus?: ShipmentDoc["status"];
  pickedUpAt?: number;
  signedAt?: number;
  sealedPhotoFileId?: string;
  qcPhotos?: { frontOnScaleCard: string; sidePlumpness: string };
  anomalyTypes?: string[];
}> {
  const extId = safeTrimStr(params.externalOrderId);
  if (!extId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "externalOrderId 不能为空");
  }
  const idx = await db.get<ExternalOrderIndexDoc>(
    COLLECTIONS.EXTERNAL_ORDER_INDEX,
    externalOrderIndexId("douyin_online", extId),
  );
  if (!idx) return { found: false, externalOrderId: extId };

  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
  if (!pkg) return { found: false, externalOrderId: extId };

  const [ship, weaver, reviews] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.assignedWeaverId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId) : Promise.resolve(null),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc" }),
  ]);
  reviews.sort((a, b) => b.createdAt - a.createdAt);
  const latestQc = reviews[0];
  const isMakingOrPast = !["confirming", "waiting_dispatch", "offered", "cancelled_full"].includes(pkg.status);

  return {
    found: true,
    externalOrderId: extId,
    packageId: pkg._id,
    packageStatus: pkg.status,
    weaverNo: weaver?.weaverNo,
    startedMakingAt: pkg.acceptedAt,
    isMakingOrPast,
    skuSummary: pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode} ×${i.qty}`).join(" / "),
    bagQrCode: pkg.bagQrCode,
    trackingNo: ship?.trackingNo,
    carrierCode: ship?.carrierCode,
    shipmentStatus: ship?.status,
    pickedUpAt: ship?.pickedUpAt,
    signedAt: pkg.signedAt,
    sealedPhotoFileId: ship?.sealedPhotoFileId,
    qcPhotos: latestQc?.photoSlots,
    anomalyTypes: ship?.anomalyTypes,
  };
}

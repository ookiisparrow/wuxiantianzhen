import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  SHIPMENT_STATUS_SPEC,
  ZERO_FEN,
  addFen,
  canTransition,
  computeBomConsumedG,
  mulFen,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type Fen,
  type OrderDoc,
  type OrderPackageDoc,
  type PackageItemSnapshot,
  type PhotoReviewDoc,
  type ShipmentDoc,
  type StyleDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import { bagStickerId, dispatchOfferId, shipmentId } from "./ids.ts";
import { transitionDoc } from "./transition.ts";

/** Constructs an immutable `PackageItemSnapshot` from a `StyleDoc` using exact BigInt ceiling BOM math. */
export function buildPackageItemSnapshot(
  style: StyleDoc,
  qty: number,
  saleType: PackageItemSnapshot["saleType"] = "made_to_order",
): PackageItemSnapshot {
  if (!Number.isSafeInteger(qty) || qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Package item qty must be a positive safe integer, got: ${qty}`);
  }
  return {
    skuCode: style._id,
    skuName: style.name,
    qty,
    standardMin: style.standardMin,
    yarnBomSnapshot: style.yarnBom.map((b) => ({
      yarnCode: b.yarnCode,
      consumedG: computeBomConsumedG(b.netWeightG, style.wasteRateBp),
    })),
    materialCostFen: style.materialCostFen,
    craftFeeFen: style.craftFeeFen,
    yarnPoolAccrualFen: style.yarnPoolAccrualFen,
    weaverShipShareFen: style.weaverShipShareFen,
    saleType,
  };
}

export interface PackageFinancialTotals {
  craftTotal: Fen;
  yarnAccrualTotal: Fen;
  materialTotal: Fen;
  weaverShipShareTotal: Fen;
  totalQty: number;
}

export function sumPackageCraftFen(pkg: Pick<OrderPackageDoc, "itemsSnapshot">): Fen {
  let sum: Fen = ZERO_FEN;
  for (const item of pkg.itemsSnapshot) sum = addFen(sum, mulFen(item.craftFeeFen, item.qty));
  return sum;
}

export function sumPackageCraftAndYarn(pkg: Pick<OrderPackageDoc, "itemsSnapshot">): PackageFinancialTotals {
  let craftTotal: Fen = ZERO_FEN;
  let yarnAccrualTotal: Fen = ZERO_FEN;
  let materialTotal: Fen = ZERO_FEN;
  let weaverShipShareTotal: Fen = ZERO_FEN;
  let totalQty = 0;

  for (const item of pkg.itemsSnapshot) {
    craftTotal = addFen(craftTotal, mulFen(item.craftFeeFen, item.qty));
    yarnAccrualTotal = addFen(yarnAccrualTotal, mulFen(item.yarnPoolAccrualFen, item.qty));
    materialTotal = addFen(materialTotal, mulFen(item.materialCostFen, item.qty));
    weaverShipShareTotal = addFen(weaverShipShareTotal, mulFen(item.weaverShipShareFen, item.qty));
    totalQty += item.qty;
    if (!Number.isSafeInteger(totalQty)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Package total quantity overflowed safe integer");
    }
  }
  return { craftTotal, yarnAccrualTotal, materialTotal, weaverShipShareTotal, totalQty };
}

/** Cancels the latest pending `DispatchOfferDoc` for `pkgId` inside an active transaction (no `findWhere`). */
export async function cancelPendingDispatchOfferTx(
  tx: DbAdapter,
  pkgId: string,
  nowUtcMs: number,
  attemptNoHint?: number,
): Promise<{ cancelled: boolean; offerId?: string }> {
  const attemptNo = attemptNoHint ?? (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId))?.attemptCount ?? 0;
  if (attemptNo <= 0) return { cancelled: false };

  const off = await tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkgId, attemptNo));
  if (!off || off.status !== "pending") return { cancelled: false };

  const tr = await transitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, off, "cancelled", { respondedAt: nowUtcMs }, nowUtcMs);
  return tr.moved ? { cancelled: true, offerId: off._id } : { cancelled: false };
}

export interface CancelShipmentAndStickerResult {
  shipmentCancelled: boolean;
  stickerVoided: boolean;
  cancelledTaskId?: string;
  cancelledOrderId?: string;
  fulfillMode?: ShipmentDoc["fulfillMode"];
}

/**
 * Atomically cancels an active pre-transit `ShipmentDoc` (`-> "cancelled"`) and voids any bound
 * `BagStickerDoc` (`bound -> void`) inside `tx`, returning Kuaidi100 IDs for post-commit cancellation.
 */
export async function cancelPackageShipmentAndStickerTx(
  tx: DbAdapter,
  pkg: Pick<OrderPackageDoc, "_id" | "bagQrCode">,
  nowUtcMs: number,
): Promise<CancelShipmentAndStickerResult> {
  let shipmentCancelled = false;
  let stickerVoided = false;
  let cancelledTaskId: string | undefined;
  let cancelledOrderId: string | undefined;
  let fulfillMode: ShipmentDoc["fulfillMode"] | undefined;

  const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  if (ship && canTransition(SHIPMENT_STATUS_SPEC, ship.status, "cancelled")) {
    const tr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "cancelled", undefined, nowUtcMs);
    if (tr.moved) {
      shipmentCancelled = true;
      cancelledTaskId = ship.kuaidi100TaskId;
      cancelledOrderId = ship.kuaidi100OrderId;
      fulfillMode = ship.fulfillMode;
    }
  }

  if (pkg.bagQrCode) {
    const sticker = await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(pkg.bagQrCode));
    if (sticker && sticker.status === "bound" && (!sticker.boundPackageId || sticker.boundPackageId === pkg._id)) {
      const tr = await transitionDoc(tx, COLLECTIONS.BAG_STICKERS, sticker, "void", undefined, nowUtcMs);
      if (tr.moved) stickerVoided = true;
    }
  }

  return {
    shipmentCancelled,
    stickerVoided,
    ...(cancelledTaskId ? { cancelledTaskId } : {}),
    ...(cancelledOrderId ? { cancelledOrderId } : {}),
    ...(fulfillMode ? { fulfillMode } : {}),
  };
}

/** Rejects open (`pending` / `needs_admin`) QC photo reviews by preloaded IDs inside `tx` on order cancellation. */
export async function closeOpenQcReviewsTx(
  tx: DbAdapter,
  reviewIds: readonly string[],
  params: { decidedBy: string; rejectReason: string; nowUtcMs: number },
): Promise<number> {
  let closed = 0;
  for (const revId of reviewIds) {
    const curRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, revId);
    if (!curRev || (curRev.status !== "pending" && curRev.status !== "needs_admin")) continue;
    const tr = await transitionDoc(
      tx,
      COLLECTIONS.PHOTO_REVIEWS,
      curRev,
      "rejected",
      { finalDecisionBy: params.decidedBy, rejectReason: params.rejectReason, decidedAt: params.nowUtcMs },
      params.nowUtcMs,
    );
    if (tr.moved) closed++;
  }
  return closed;
}

/** Transitions every paid `OrderDoc` linked to `pkg.orderIds` from `"paid"` to `"fulfilled"` inside `tx`. */
export async function markPackageOrdersFulfilledTx(
  tx: DbAdapter,
  pkg: Pick<OrderPackageDoc, "orderIds">,
  nowUtcMs: number,
): Promise<number> {
  let updatedCount = 0;
  for (const orderId of new Set((pkg.orderIds ?? []).filter(Boolean))) {
    const upd = await tx.atomicUpdate<OrderDoc>(
      COLLECTIONS.ORDERS,
      orderId,
      (cur) => cur.status === "paid",
      (cur) => ({ ...cur, status: "fulfilled", updatedAt: nowUtcMs }),
    );
    if (upd.updated) updatedCount++;
  }
  return updatedCount;
}

/** Deducts `qtyToDeduct` of `skuCode` from `items`, returning remaining and detached snapshots with exact `standardMin` sums. */
export function detachOrderFromItems(items: readonly PackageItemSnapshot[], skuCode: string, qtyToDeduct: number) {
  let remaining = qtyToDeduct;
  const nextItems: PackageItemSnapshot[] = [];
  const detachedItems: PackageItemSnapshot[] = [];
  for (const it of items) {
    if (remaining > 0 && it.skuCode === skuCode) {
      const take = Math.min(it.qty, remaining);
      remaining -= take;
      detachedItems.push({ ...it, qty: take });
      if (it.qty - take > 0) nextItems.push({ ...it, qty: it.qty - take });
    } else nextItems.push(it);
  }
  const sumMin = (arr: readonly PackageItemSnapshot[]) => arr.reduce((s, it) => s + it.standardMin * it.qty, 0);
  return { nextItems, detachedItems, nextMin: sumMin(nextItems), detachedMin: sumMin(detachedItems) };
}

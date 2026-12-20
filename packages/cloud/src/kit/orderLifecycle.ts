import {
  AppError, COLLECTIONS, ERROR_CODES, SHIPMENT_STATUS_SPEC, ZERO_FEN, addFen, asOrderId, asPhotoReviewId, asYarnCode, canTransition, computeBomConsumedG, mulFen, type AcceptEntityId, type BagStickerDoc,
  type DispatchOfferDoc, type Fen, type OrderDoc, type OrderId, type OrderPackageDoc, type OrderPackageStatus, type PackageItemSnapshot,
  type PhotoReviewDoc, type ShipmentDoc, type StyleDoc
} from "@wxtz/shared";
import { STATE_MACHINE_COLLECTIONS, atomicPatchStateDoc, type CollectionDocMap, type DbReadWrite, type PuttableCollectionName, type StateMachineCollectionName, type WritableCollectionName } from "./db.ts";
import { bagStickerId, dispatchOfferId, newPackageId, shipmentId } from "./ids.ts";
import { transitionDoc, transitionOrderStatus } from "./transition.ts";

export const TERMINAL_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "settled", "cancelled_full", "cancelled_made", "returned", "quality_refunded", "lost_compensated",
]);
export const LOCK1_IN_FLIGHT_DOUYIN_STATUSES: readonly OrderPackageStatus[] = [
  "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship", "manual_hold",
];
export const CLEAR_AFTERSALE_PATCH = { aftersaleState: undefined, aftersaleOrderIds: undefined, confirmedRefundOrderIds: undefined, pendingAftersaleOrderIds: undefined, orderAftersaleMap: undefined, aftersaleRequestedAt: undefined } as const;
export const sumItemsMin = (arr: readonly PackageItemSnapshot[]): number => arr.reduce((s, it) => s + it.standardMin * it.qty, 0);
export const hasActiveAftersaleFreeze = (pkg: Pick<OrderPackageDoc, "aftersaleState" | "earlyRefundPendingAt">): boolean =>
  Boolean((pkg.aftersaleState && pkg.aftersaleState !== "resolved") || pkg.earlyRefundPendingAt);
export function escalateAftersaleOnLogisticsAdvance(
  pkg: Pick<OrderPackageDoc, "aftersaleState" | "aftersaleNote"> & { status?: OrderPackageStatus },
  nextStatus: "shipped" | "signed",
  noteSuffix?: string,
): Partial<Pick<OrderPackageDoc, "aftersaleState" | "aftersaleNote">> {
  const st = pkg.aftersaleState;
  const isCancelledPkg = pkg.status === "cancelled_full" || pkg.status === "cancelled_made";
  if ((!st || st === "resolved") && !isCancelledPkg) return {};
  if (nextStatus === "signed" && (isCancelledPkg || st === "cancel_pickup_pending" || st === "pending_review" || st === "in_transit_intercept")) {
    return {
      aftersaleState: "signed_return_pending",
      ...(noteSuffix ? { aftersaleNote: pkg.aftersaleNote ? `${pkg.aftersaleNote}；${noteSuffix}` : noteSuffix } : {}),
    };
  }
  if (nextStatus === "shipped" && (isCancelledPkg || st === "cancel_pickup_pending" || st === "pending_review")) {
    return {
      aftersaleState: "in_transit_intercept",
      ...(noteSuffix ? { aftersaleNote: pkg.aftersaleNote ? `${pkg.aftersaleNote}；${noteSuffix}` : noteSuffix } : {}),
    };
  }
  return {};
}
export async function advanceShipmentToSignedTx(
  tx: DbReadWrite,
  ship: ShipmentDoc | null | undefined,
  now: number,
  extraPatch?: Partial<Omit<ShipmentDoc, "_id" | "status" | "version">>,
): Promise<ShipmentDoc | null> {
  if (!ship) return null;
  let cur = ship;
  if (cur.status === "awaiting_seal" || cur.status === "ready_to_ship" || cur.status === "pickup_scheduled") {
    const trIn = await transitionDoc(
      tx,
      COLLECTIONS.SHIPMENTS,
      cur,
      "in_transit",
      { pickedUpAt: cur.pickedUpAt ?? now, pickupSchedulingLockAt: undefined, ...extraPatch },
      now,
    );
    if (trIn.doc) cur = trIn.doc;
  }
  if (cur.status === "in_transit") {
    const trSign = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, cur, "signed", { pickedUpAt: cur.pickedUpAt ?? now, ...extraPatch }, now);
    if (trSign.doc) cur = trSign.doc;
  }
  return cur;
}
export function escapeCsvCell(v: string | number | undefined): string {
  if (typeof v === "number") return String(v);
  const raw = String(v ?? "");
  const safe = (/^\s*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw).replace(/(\r?\n)(\s*[=+\-@])/g, "$1'$2");
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
export function buildPackageItemSnapshot(style: StyleDoc, qty: number, saleType: PackageItemSnapshot["saleType"] = "made_to_order"): PackageItemSnapshot {
  if (!Number.isSafeInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Package item qty must be a positive safe integer, got: ${qty}`);
  return {
    skuCode: style._id, skuName: style.name, qty, standardMin: style.standardMin,
    yarnBomSnapshot: style.yarnBom.map((b) => ({ yarnCode: asYarnCode(b.yarnCode), consumedG: computeBomConsumedG(b.netWeightG, style.wasteRateBp) })),
    materialCostFen: style.materialCostFen, craftFeeFen: style.craftFeeFen,
    yarnPoolAccrualFen: style.yarnPoolAccrualFen, weaverShipShareFen: style.weaverShipShareFen, saleType,
  };
}
export interface PackageFinancialTotals { craftTotal: Fen; yarnAccrualTotal: Fen; materialTotal: Fen; weaverShipShareTotal: Fen; totalQty: number }
export function sumPackageCraftFen(pkg: Pick<OrderPackageDoc, "itemsSnapshot">): Fen {
  let sum: Fen = ZERO_FEN;
  for (const item of pkg.itemsSnapshot) sum = addFen(sum, mulFen(item.craftFeeFen, item.qty));
  return sum;
}
export function sumPackageCraftAndYarn(pkg: Pick<OrderPackageDoc, "itemsSnapshot">): PackageFinancialTotals {
  let craftTotal: Fen = ZERO_FEN, yarnAccrualTotal: Fen = ZERO_FEN, materialTotal: Fen = ZERO_FEN, weaverShipShareTotal: Fen = ZERO_FEN, totalQty = 0;
  for (const item of pkg.itemsSnapshot) {
    craftTotal = addFen(craftTotal, mulFen(item.craftFeeFen, item.qty));
    yarnAccrualTotal = addFen(yarnAccrualTotal, mulFen(item.yarnPoolAccrualFen, item.qty));
    materialTotal = addFen(materialTotal, mulFen(item.materialCostFen, item.qty));
    weaverShipShareTotal = addFen(weaverShipShareTotal, mulFen(item.weaverShipShareFen, item.qty));
    totalQty += item.qty;
    if (!Number.isSafeInteger(totalQty)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Package total quantity overflowed safe integer");
  }
  return { craftTotal, yarnAccrualTotal, materialTotal, weaverShipShareTotal, totalQty };
}
export async function cancelPendingDispatchOfferTx(tx: DbReadWrite, pkgId: AcceptEntityId<"PackageId">, nowUtcMs: number, attemptNoHint?: number): Promise<{ cancelled: boolean; offerId?: string }> {
  const attemptNo = attemptNoHint ?? (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId))?.attemptCount ?? 0;
  if (attemptNo <= 0) return { cancelled: false };
  const off = await tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkgId, attemptNo));
  if (!off || off.status !== "pending") return { cancelled: false };
  const tr = await transitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, off, "cancelled", { respondedAt: nowUtcMs }, nowUtcMs);
  return tr.moved ? { cancelled: true, offerId: off._id } : { cancelled: false };
}
export interface CancelShipmentAndStickerResult {
  shipmentCancelled: boolean; stickerVoided: boolean; cancelledTaskId?: string; cancelledOrderId?: string; fulfillMode?: ShipmentDoc["fulfillMode"];
}
export async function cancelPackageShipmentAndStickerTx(tx: DbReadWrite, pkg: Pick<OrderPackageDoc, "_id" | "bagQrCode">, nowUtcMs: number): Promise<CancelShipmentAndStickerResult> {
  let shipmentCancelled = false, stickerVoided = false;
  let cancelledTaskId: string | undefined, cancelledOrderId: string | undefined, fulfillMode: ShipmentDoc["fulfillMode"] | undefined;
  const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  if (ship && canTransition(SHIPMENT_STATUS_SPEC, ship.status, "cancelled")) {
    const tr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "cancelled", undefined, nowUtcMs);
    if (tr.moved) { shipmentCancelled = true; cancelledTaskId = ship.kuaidi100TaskId; cancelledOrderId = ship.kuaidi100OrderId; fulfillMode = ship.fulfillMode; }
  }
  if (pkg.bagQrCode) {
    const sticker = await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(pkg.bagQrCode));
    if (sticker && sticker.status === "bound" && (!sticker.boundPackageId || sticker.boundPackageId === pkg._id)) {
      if ((await transitionDoc(tx, COLLECTIONS.BAG_STICKERS, sticker, "void", undefined, nowUtcMs)).moved) stickerVoided = true;
    }
  }
  return { shipmentCancelled, stickerVoided, ...(cancelledTaskId ? { cancelledTaskId } : {}), ...(cancelledOrderId ? { cancelledOrderId } : {}), ...(fulfillMode ? { fulfillMode } : {}) };
}
export async function closeOpenQcReviewsTx(tx: DbReadWrite, reviewIds: readonly string[], params: { decidedBy: string; rejectReason: string; nowUtcMs: number }): Promise<number> {
  let closed = 0;
  for (const revId of reviewIds) {
    const curRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(revId));
    if (!curRev || (curRev.status !== "pending" && curRev.status !== "needs_admin")) continue;
    if ((await transitionDoc(tx, COLLECTIONS.PHOTO_REVIEWS, curRev, "rejected", { finalDecisionBy: params.decidedBy, rejectReason: params.rejectReason, decidedAt: params.nowUtcMs }, params.nowUtcMs)).moved) closed++;
  }
  return closed;
}
export async function markOrdersStatusTx(
  tx: DbReadWrite, orderIds: readonly string[], guard: (cur: OrderDoc) => boolean, nextStatus: OrderDoc["status"], nowUtcMs: number,
): Promise<number> {
  let updatedCount = 0;
  for (const orderId of new Set(orderIds.filter(Boolean))) {
    if ((await transitionOrderStatus(tx, asOrderId(orderId), nextStatus, guard, undefined, nowUtcMs)).updated) updatedCount++;
  }
  return updatedCount;
}
export const markPackageOrdersFulfilledTx = (tx: DbReadWrite, pkg: Pick<OrderPackageDoc, "orderIds">, nowUtcMs: number): Promise<number> =>
  markOrdersStatusTx(tx, pkg.orderIds ?? [], (cur) => cur.status === "paid", "fulfilled", nowUtcMs);
export const markPackageOrdersRefundedTx = (tx: DbReadWrite, orderIds: readonly string[], nowUtcMs: number): Promise<number> =>
  markOrdersStatusTx(tx, orderIds, (cur) => cur.status !== "refunded", "refunded", nowUtcMs);
export function detachOrderFromItems(items: readonly PackageItemSnapshot[], skuCode: string, qtyToDeduct: number) {
  let remaining = qtyToDeduct;
  const nextItems: PackageItemSnapshot[] = [], detachedItems: PackageItemSnapshot[] = [];
  for (const it of items) {
    if (remaining > 0 && it.skuCode === skuCode) {
      const take = Math.min(it.qty, remaining);
      remaining -= take;
      detachedItems.push({ ...it, qty: take });
      if (it.qty - take > 0) nextItems.push({ ...it, qty: it.qty - take });
    } else nextItems.push(it);
  }
  return { nextItems, detachedItems, nextMin: sumItemsMin(nextItems), detachedMin: sumItemsMin(detachedItems) };
}
export const pushToMapList = <K, V>(map: Map<K, V[]>, key: K, val: V): void => {
  (map.get(key) ?? map.set(key, []).get(key)!).push(val);
};
export const addToMapSet = <K, V>(map: Map<K, Set<V>>, key: K, val: V): void => {
  (map.get(key) ?? map.set(key, new Set()).get(key)!).add(val);
};
export type VersionedCollectionName = {
  [K in WritableCollectionName]: CollectionDocMap[K] extends { version: number } ? K : never;
}[WritableCollectionName];
export type CasPatchInput<C extends VersionedCollectionName> =
  Partial<Omit<CollectionDocMap[C], "_id" | "version" | "updatedAt" | (C extends StateMachineCollectionName ? "status" | "stage" : never)>> &
  (C extends StateMachineCollectionName ? { readonly status?: never; readonly stage?: never } : unknown);
export async function casPatchDoc<C extends VersionedCollectionName>(
  db: DbReadWrite, col: C, cur: CollectionDocMap[C], patch: CasPatchInput<C>, now: number,
  extraGuard?: (doc: CollectionDocMap[C]) => boolean,
): Promise<{ updated: boolean; doc: CollectionDocMap[C] | null }> {
  if (STATE_MACHINE_COLLECTIONS.has(col)) {
    if ("status" in patch || "stage" in patch) {
      throw new AppError(ERROR_CODES.FORBIDDEN, `禁止通过 casPatchDoc 修改状态机集合 ${col} 的 status/stage`);
    }
    const smCol = col as unknown as StateMachineCollectionName;
    const res = await atomicPatchStateDoc(
      db,
      smCol,
      cur._id as never,
      (d) => (d as CollectionDocMap[C]).version === cur.version && (!extraGuard || extraGuard(d as CollectionDocMap[C])),
      (d) => ({ ...patch, version: (d as CollectionDocMap[C]).version + 1, updatedAt: now } as never),
    );
    return { updated: res.updated, doc: res.doc as CollectionDocMap[C] | null };
  }
  return db.atomicUpdate<never, PuttableCollectionName>(
    col as PuttableCollectionName, cur._id as never, (d) => (d as CollectionDocMap[C]).version === cur.version && (!extraGuard || extraGuard(d as CollectionDocMap[C])),
    (d) => ({ ...d, ...patch, version: (d as CollectionDocMap[C]).version + 1, updatedAt: now }) as never,
  ) as Promise<{ updated: boolean; doc: CollectionDocMap[C] | null }>;
}
export async function mustCasPatchDoc<C extends VersionedCollectionName>(
  db: DbReadWrite, col: C, cur: CollectionDocMap[C], patch: CasPatchInput<C>, now: number,
  conflictMsg: string, extraGuard?: (doc: CollectionDocMap[C]) => boolean,
): Promise<CollectionDocMap[C]> {
  const upd = await casPatchDoc(db, col, cur, patch, now, extraGuard);
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  return upd.doc;
}
export async function insertSplitCancelledPackageTx(
  tx: DbReadWrite,
  basePkg: OrderPackageDoc,
  p: {
    orderIds: OrderId[]; externalOrderIds: string[]; itemsSnapshot: PackageItemSnapshot[];
    totalMin: number; status: "cancelled_full" | "cancelled_made" | "returned"; pendingStockQcAt?: number; aftersaleNote?: string; now: number;
  },
): Promise<OrderPackageDoc> {
  const splitPkg: OrderPackageDoc = {
    ...basePkg, _id: newPackageId(), orderIds: p.orderIds, externalOrderIds: p.externalOrderIds,
    itemsSnapshot: p.itemsSnapshot, totalMin: p.totalMin, status: p.status, aftersaleState: "resolved",
    aftersaleOrderIds: p.externalOrderIds, orderAftersaleMap: undefined, pendingAftersaleOrderIds: undefined,
    confirmedRefundOrderIds: undefined, earlyRefundPendingAt: undefined,
    ...(p.pendingStockQcAt !== undefined ? { pendingStockQcAt: p.pendingStockQcAt } : {}),
    ...(p.aftersaleNote ? { aftersaleNote: p.aftersaleNote } : {}),
    bagQrCode: undefined, queueSeq: undefined, stallPromptedAt: undefined, version: 1, updatedAt: p.now,
  };
  await tx.insert(COLLECTIONS.ORDER_PACKAGES, splitPkg);
  return splitPkg;
}
import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, ERROR_CODES, LEDGER_ACCOUNT_CODES, ORDER_PACKAGE_STATUS_SPEC, SHIPMENT_STATUS_SPEC, ZERO_FEN, addFen, asOrderId, asPackageId, asPhotoReviewId, asRecruitFunnelId, asTicketId, asUserId, asYarnCode, buildNormalizedPackageAftersalePatch, canTransition, computeBomConsumedG, extractOrderAftersaleMap, mulFen, type BagStickerDoc,
  type ExternalOrderIndexDoc, type Fen, type FulfillmentExternalOrderIndex, type OrderDoc, type OrderId, type OrderPackageDoc, type OrderPackageStatus, type PackageId, type PackageItemSnapshot,
  type PaymentDoc, type PaymentId, type PhotoReviewDoc, type RefundDoc, type RefundId, type ResaleDedupExternalOrderIndex, type ShipmentDoc, type StyleDoc, type TicketId, type UserId, type WeaverStockDoc
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "./alerts.ts";
import { STATE_MACHINE_COLLECTIONS, atomicPatchStateDoc, findWhereChunked, getManyByIds, type CollectionDocMap, type DbAdapter, type DbReadWrite, type PuttableCollectionName, type StateMachineCollectionName, type TxDbAdapter, type WritableCollectionName } from "./db.ts";
import { bagStickerId, externalOrderIndexId, newPackageId, paymentId, shipmentId, weaverStockId } from "./ids.ts";
import { accrueYarnOnShippedTx, refundWeaverDeposit } from "./ledger.ts";
import { consumeOutboundBlastBudget } from "./config.ts";
import { findStockDocIdsForOrderReservation, releasePackageStockReservationsTx, releaseReservationsByDocIdsTx } from "./stockLock.ts";
import { claimPackageReversalCapability, revokePackageActiveOfferTx, transitionDoc, transitionOrderStatus, transitionPackageCancellationTx, transitionPaymentStatus, transitionPhotoReviewTx, type StatusPatchInput } from "./transition.ts";
import type { PaymentPort, PaymentRefundStatus } from "../ports/index.ts";

const PACKAGE_REVERSAL_CAP = claimPackageReversalCapability();
function assertTxAdapter(tx: DbReadWrite, op: string): asserts tx is TxDbAdapter {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, `${op} 必须在事务内执行`, { op });
}

export const TERMINAL_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "settled", "cancelled_full", "cancelled_made", "returned", "quality_refunded", "lost_compensated",
]);
export const LOCK1_IN_FLIGHT_DOUYIN_STATUSES: readonly OrderPackageStatus[] = [
  "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship", "manual_hold",
];
export const CLEAR_AFTERSALE_PATCH = { aftersaleState: undefined, aftersaleOrderIds: undefined, confirmedRefundOrderIds: undefined, pendingAftersaleOrderIds: undefined, orderAftersaleMap: undefined, aftersaleRequestedAt: undefined } as const;
export const sumItemsMin = (arr: readonly PackageItemSnapshot[]): number => arr.reduce((s, it) => s + it.standardMin * it.qty, 0);
export const formatPackageItemsSummary = (pkg: Pick<OrderPackageDoc, "itemsSnapshot">): string | undefined =>
  (pkg.itemsSnapshot ?? []).map((i) => (i.skuName && i.skuName !== i.skuCode ? `${i.skuName}（${i.skuCode}）×${i.qty}` : `${i.skuCode}×${i.qty}`)).join("、") || undefined;
export const hasActiveAftersaleFreeze = (pkg: Pick<OrderPackageDoc, "aftersaleState" | "earlyRefundPendingAt">): boolean =>
  Boolean((pkg.aftersaleState && pkg.aftersaleState !== "resolved") || pkg.earlyRefundPendingAt);
export const isKeptStockQcPkg = (pkg: Pick<OrderPackageDoc, "status" | "pendingStockQcAt"> | null | undefined): boolean =>
  Boolean(pkg && pkg.status === "cancelled_made" && pkg.pendingStockQcAt);
export const isCancelledNonKeptStockPkg = (pkg: Pick<OrderPackageDoc, "status" | "pendingStockQcAt"> | null | undefined): boolean =>
  Boolean(pkg && (pkg.status === "cancelled_full" || (pkg.status === "cancelled_made" && !pkg.pendingStockQcAt)));
export function mergeVoidedTrackingNos(
  existing: readonly string[] | undefined,
  added: readonly (string | undefined)[],
  activeTrackingNo?: string,
): string[] | undefined {
  const active = activeTrackingNo?.trim() || undefined;
  const merged = new Set<string>();
  for (const t of existing ?? []) { const s = t.trim(); if (s && s !== active) merged.add(s); }
  for (const t of added) { const s = t?.trim(); if (s && s !== active) merged.add(s); }
  return merged.size > 0 ? [...merged] : undefined;
}
export function voidedTrackingPatch(
  ship: Pick<ShipmentDoc, "trackingNo" | "voidedTrackingNos"> | null | undefined,
  opts?: { activeTrackingNo?: string; extraVoided?: readonly (string | undefined)[] },
): { voidedTrackingNos?: string[] } {
  const next = mergeVoidedTrackingNos(ship?.voidedTrackingNos, [ship?.trackingNo, ...(opts?.extraVoided ?? [])], opts?.activeTrackingNo);
  return next ? { voidedTrackingNos: next } : ship?.voidedTrackingNos?.length ? { voidedTrackingNos: undefined } : {};
}
export const isVoidedTrackingNo = (
  ship: Pick<ShipmentDoc, "trackingNo" | "voidedTrackingNos"> | null | undefined,
  trackingNo?: string,
): boolean => {
  const clean = trackingNo?.trim();
  return Boolean(clean && ship?.voidedTrackingNos?.includes(clean) && ship.trackingNo !== clean);
};
export const getPickupGeneration = (
  ship: Pick<ShipmentDoc, "pickupRetryCount" | "pickupGenerationOffset">,
): number => (ship.pickupGenerationOffset ?? 0) + ship.pickupRetryCount;
export const formatPickupThirdOrderId = (packageId: string, generation: number): string => `${packageId}_r${generation}`;
export function parsePickupGeneration(thirdOrderId?: string): number | undefined {
  const m = /_r(\d+)$/.exec(thirdOrderId?.trim() ?? "");
  if (!m?.[1]) return undefined;
  const gen = Number(m[1]);
  return Number.isInteger(gen) ? gen : undefined;
}
export function isStaleCourierCallback(
  ship: Pick<ShipmentDoc, "status" | "kuaidi100TaskId" | "kuaidi100OrderId" | "pickupRetryCount" | "pickupGenerationOffset" | "anomalyTypes" | "trackingNo" | "voidedTrackingNos">,
  params: { thirdOrderId?: string; taskId?: string; orderId?: string; trackingNo?: string; state: string },
): boolean {
  const cbGen = parsePickupGeneration(params.thirdOrderId);
  if (ship.status === "cancelled" && (params.state === "picked_up" || params.state === "signed")) {
    return cbGen !== undefined && cbGen < (ship.pickupGenerationOffset ?? 0);
  }
  if (isVoidedTrackingNo(ship, params.trackingNo)) return true;
  if (params.taskId && ship.kuaidi100TaskId && params.taskId !== ship.kuaidi100TaskId) return true;
  if (params.orderId && ship.kuaidi100OrderId && params.orderId !== ship.kuaidi100OrderId) return true;
  const curGen = getPickupGeneration(ship);
  if (cbGen !== undefined && cbGen !== curGen) {
    const isReconciledTaskMatch =
      cbGen < curGen &&
      (ship.status === "in_transit" || ship.status === "signed") &&
      Boolean(ship.anomalyTypes?.includes("picked_up_after_cancelled")) &&
      Boolean(
        (params.taskId && ship.kuaidi100TaskId && params.taskId === ship.kuaidi100TaskId) ||
        (params.orderId && ship.kuaidi100OrderId && params.orderId === ship.kuaidi100OrderId),
      );
    if (!isReconciledTaskMatch) return true;
  }
  return false;
}
export function shouldSkipVoidedTrackOnActive(
  pkgStatus: OrderPackageStatus,
  ship: Pick<ShipmentDoc, "status" | "trackingNo" | "voidedTrackingNos"> | null | undefined,
  trackingNo: string | undefined,
  pickedUpAtMs: number | undefined,
): boolean {
  if (!isVoidedTrackingNo(ship, trackingNo)) return false;
  if (!pickedUpAtMs) return true;
  return pkgStatus === "shipped" || pkgStatus === "signed" || pkgStatus === "settled_ready" || pkgStatus === "settled" || ship?.status === "in_transit" || ship?.status === "signed";
}
export function escalateAftersaleOnLogisticsAdvance(
  pkg: Pick<OrderPackageDoc, "aftersaleState" | "aftersaleNote"> & { status?: OrderPackageStatus },
  nextStatus: "shipped" | "signed",
  noteSuffix?: string,
): Partial<Pick<OrderPackageDoc, "aftersaleState" | "aftersaleNote">> {
  const st = pkg.aftersaleState, isCancelledPkg = pkg.status === "cancelled_full" || pkg.status === "cancelled_made";
  if ((!st || st === "resolved") && !isCancelledPkg) return {};
  const nextState = nextStatus === "signed" && (isCancelledPkg || st === "cancel_pickup_pending" || st === "pending_review" || st === "in_transit_intercept")
    ? ("signed_return_pending" as const)
    : nextStatus === "shipped" && (isCancelledPkg || st === "cancel_pickup_pending" || st === "pending_review")
      ? ("in_transit_intercept" as const)
      : undefined;
  if (!nextState) return {};
  return {
    aftersaleState: nextState,
    ...(noteSuffix ? { aftersaleNote: pkg.aftersaleNote ? `${pkg.aftersaleNote}；${noteSuffix}` : noteSuffix } : {}),
  };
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
export const sumPackageCraftFen = (pkg: { itemsSnapshot: readonly PackageItemSnapshot[] }): Fen => sumPackageCraftAndYarn(pkg).craftTotal;
export function sumPackageCraftAndYarn(pkg: { itemsSnapshot: readonly PackageItemSnapshot[] }): PackageFinancialTotals {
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
export interface CancelShipmentAndStickerResult {
  shipmentCancelled: boolean; stickerVoided: boolean; cancelledTaskId?: string; cancelledOrderId?: string; fulfillMode?: ShipmentDoc["fulfillMode"];
}
export async function cancelPackageShipmentAndStickerTx(tx: TxDbAdapter, pkg: Pick<OrderPackageDoc, "_id" | "bagQrCode">, nowUtcMs: number): Promise<CancelShipmentAndStickerResult> {
  assertTxAdapter(tx, "cancelPackageShipmentAndStickerTx");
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
export async function closeOpenQcReviewsTx(tx: TxDbAdapter, reviewIds: readonly string[], params: { decidedBy: string; rejectReason: string; nowUtcMs: number; expectedTargetId?: string; closingPreCancelReview?: boolean; requireCancelledPending?: boolean }): Promise<number> {
  assertTxAdapter(tx, "closeOpenQcReviewsTx");
  let closed = 0;
  for (const revId of reviewIds) {
    const curRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(revId));
    if (!curRev || curRev.scene !== "shipment_qc" || (params.requireCancelledPending ? curRev.status !== "pending" : curRev.status !== "pending" && curRev.status !== "needs_admin")) continue;
    if (params.expectedTargetId && curRev.targetId !== params.expectedTargetId) continue;
    if (!params.closingPreCancelReview) {
      const targetPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(String(curRev.targetId)));
      if (params.requireCancelledPending ? !isCancelledNonKeptStockPkg(targetPkg) : isKeptStockQcPkg(targetPkg)) continue;
    }
    if ((await transitionPhotoReviewTx(tx, curRev, "rejected", { finalDecisionBy: params.decidedBy, rejectReason: params.rejectReason, decidedAt: params.nowUtcMs }, params.nowUtcMs)).moved) closed++;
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
export const markPackageOrdersRefundedTx = async (tx: TxDbAdapter, orderIds: readonly string[], nowUtcMs: number): Promise<number> => {
  assertTxAdapter(tx, "markPackageOrdersRefundedTx");
  return markOrdersStatusTx(tx, orderIds, (cur) => cur.status !== "refunded", "refunded", nowUtcMs);
};
export async function closeUnpaidOrderWithStockRelease(
  db: DbAdapter,
  params: { orderId: OrderId; paymentId?: PaymentId; reservedStockDocId?: string; cutoffMs?: number; nowUtcMs: number },
): Promise<{ closed: boolean; releasedUnits: number; payClosed: boolean }> {
  const preStockIds = params.reservedStockDocId ? [params.reservedStockDocId] : await findStockDocIdsForOrderReservation(db, params.orderId);
  return db.transaction(async (tx) => {
    let prevPayId: PaymentId | undefined, prevStockId: string | undefined;
    const closed = await transitionOrderStatus(tx, params.orderId, "closed", (cur) => cur.status === "unpaid" && (params.cutoffMs === undefined || cur.createdAt <= params.cutoffMs), (cur) => { prevPayId = cur.paymentId; prevStockId = cur.reservedStockDocId; return { reservedStockDocId: undefined }; }, params.nowUtcMs);
    if (!closed.updated) return { closed: false, releasedUnits: 0, payClosed: false };
    const payRes = await transitionPaymentStatus(tx, params.paymentId ?? prevPayId ?? paymentId(params.orderId), "closed", (c) => c.status === "init");
    if (!payRes.updated && payRes.doc && payRes.doc.status !== "closed") throw new AppError(ERROR_CODES.CAS_CONFLICT, "支付单关闭并发冲突");
    const stockIds = prevStockId && !preStockIds.includes(prevStockId) ? [...preStockIds, prevStockId] : preStockIds;
    const releasedUnits = stockIds.length > 0 ? (await releaseReservationsByDocIdsTx(tx, stockIds, (r) => r.orderId === params.orderId, params.nowUtcMs)).releasedUnits : 0;
    return { closed: true, releasedUnits, payClosed: payRes.updated };
  });
}
export async function emitRefundAlert(
  db: DbAdapter, refDoc: RefundDoc, nowUtcMs: number,
  opts: { ticketId: string; alertId: string; scene: string; content: string; payload: Record<string, unknown> },
): Promise<void> {
  await ensureIdempotentAlertTicket(db, {
    _id: opts.ticketId, userId: refDoc.operatorId?.startsWith("usr_") ? asUserId(refDoc.operatorId) : "admin",
    role: refDoc.trigger === "pilot_deposit" ? "weaver" : "buyer", type: "after_sale", relatedId: refDoc.packageId,
    nowUtcMs, alertSeverity: "critical", content: opts.content,
  });
  await emitAdminSystemAlert(db, { alertId: opts.alertId, scene: opts.scene, nowUtcMs, payload: opts.payload });
}
export const raiseRefundFailedAlert = (db: DbAdapter, refDoc: RefundDoc, reason: string, nowUtcMs: number): Promise<void> =>
  emitRefundAlert(db, refDoc, nowUtcMs, {
    ticketId: `tkt_wx_refund_failed_${refDoc._id}`, alertId: `alert_wx_refund_failed_${refDoc._id}`, scene: "wx_refund_failed",
    content: `微信退款单 ${refDoc._id}（订单 ${refDoc.orderId}，包裹 ${refDoc.packageId}，金额 ${(refDoc.amountFen / 100).toFixed(2)} 元）退款失败：${reason}，请立即核实并人工补退`,
    payload: { refundId: refDoc._id, orderId: refDoc.orderId, packageId: refDoc.packageId, amountFen: refDoc.amountFen, reason },
  });
export async function callWxInitiateRefund(
  db: DbAdapter, paymentPort: Pick<PaymentPort, "initiateRefund">,
  p: { orderId: string; outRefundNo: string; refundFen: Fen; totalFen: Fen; reason: string; errorPrefix?: string; paymentDoc?: PaymentDoc | null; isManualAdminRescue?: boolean; nowUtcMs?: number },
): Promise<{ wxRefundId?: string; status?: PaymentRefundStatus }> {
  if (!Number.isSafeInteger(p.refundFen) || p.refundFen <= 0 || !Number.isSafeInteger(p.totalFen) || p.totalFen <= 0 || p.refundFen > p.totalFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退款金额不得超过原支付总额");
  }
  if (!p.isManualAdminRescue) {
    await consumeOutboundBlastBudget(db, { channel: "wx_refund_auto", amountFen: p.refundFen, dedupKey: p.outRefundNo, nowUtcMs: p.nowUtcMs });
  }
  const payDoc = p.paymentDoc !== undefined ? p.paymentDoc : await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(p.orderId));
  const gw = await paymentPort.initiateRefund({ mchId: payDoc?.mchId ?? "MCH_DEFAULT", outTradeNo: payDoc?.outTradeNo ?? `WXTZ_${p.orderId}`, outRefundNo: p.outRefundNo, refundFen: p.refundFen, totalFen: p.totalFen, reason: p.reason });
  if (gw.status === "ABNORMAL" || gw.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${p.errorPrefix ?? "微信退款网关返回异常状态"}：${gw.status}`, { status: gw.status, definitiveFailure: true });
  return { wxRefundId: gw.wxRefundId ?? gw.refundId, status: gw.status };
}
export async function tryHoldUnpickedPackageForQuarantine(
  db: DbAdapter,
  packageId: string,
  reason: string,
  nowUtcMs: number,
): Promise<boolean> {
  const pkgId = asPackageId(packageId);
  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
    if (!pkg || TERMINAL_PACKAGE_STATUSES.has(pkg.status) || pkg.status === "manual_hold") return false;
    if (pkg.status === "shipped" || pkg.status === "signed" || pkg.status === "settled_ready") return false;
    if (!canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, "manual_hold")) return false;
    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    if (ship && (ship.status === "pickup_scheduled" || ship.status === "in_transit" || ship.status === "signed")) return false;
    const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", {
      preHoldStatus: pkg.status,
      pendingRiskHoldReason: reason.slice(0, 240),
    }, nowUtcMs);
    return tr.moved;
  });
}
export async function saveRefundingWxIdIfPresent(db: DbAdapter, refDoc: RefundDoc, wxRefundId: string | undefined): Promise<RefundDoc> {
  if (!wxRefundId || wxRefundId === refDoc.wxRefundId) return (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id)) ?? refDoc;
  const upd = await atomicPatchStateDoc(db, COLLECTIONS.REFUNDS, refDoc._id, (cur) => cur.status === "refunding", (cur) => ({ wxRefundId, version: cur.version + 1 }));
  return upd.doc ?? refDoc;
}
export async function settlePilotDepositRefundTx(
  tx: DbReadWrite, p: { weaverId: string; depPayId: PaymentId; funnelId?: string; now: number },
): Promise<{ posted: boolean; alreadyExists: boolean }> {
  const res = await refundWeaverDeposit(tx, p.weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, p.now, `deposit_out:${p.depPayId}`);
  const payUpd = await transitionPaymentStatus(tx, p.depPayId, "closed", (cur) => cur.status === "paid");
  if (!payUpd.updated && payUpd.doc && payUpd.doc.status !== "closed") throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金支付单状态并发变更");
  if (res.posted && p.funnelId) {
    const fUpd = await atomicPatchStateDoc(tx, COLLECTIONS.RECRUIT_FUNNEL, asRecruitFunnelId(p.funnelId), () => true, (f) => ({ depositStatus: "refunded" as const, version: f.version + 1, updatedAt: p.now }));
    if (!fUpd.updated && fUpd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "漏斗保证金状态并发变更");
  }
  return res;
}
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
  return { nextItems, detachedItems, nextMin: sumItemsMin(nextItems), detachedMin: sumItemsMin(detachedItems), shortageQty: remaining };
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
export interface ReversePackageInTxOptions {
  toStatus: "cancelled_full" | "cancelled_made" | "returned" | "waiting_dispatch" | "manual_hold";
  patch?: StatusPatchInput<typeof COLLECTIONS.ORDER_PACKAGES>;
  nowUtcMs: number; conflictMsg?: string;
  revokeOffer?: { toStatus?: "cancelled" | "timeout" | "rejected"; includeAccepted?: boolean; expectedWeaverId?: string; expectedAttemptNo?: number; strictConflictMsg?: string };
  releaseStock?: boolean | { weaverIdOverride?: UserId };
  cancelShipmentAndSticker?: boolean;
  closeQcReviews?: { reviewIds: readonly string[]; decidedBy: string; rejectReason: string };
  refundOrderIds?: readonly OrderId[];
}
function buildTerminalPackageCleanupPatch(
  toStatus: ReversePackageInTxOptions["toStatus"] | SplitPackageForPartialReturnOptions["splitStatus"],
): Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">> {
  if (toStatus === "cancelled_full") {
    return { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined, queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" };
  }
  if (toStatus === "cancelled_made" || toStatus === "returned") {
    return { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" };
  }
  return {};
}
export async function reversePackageInTx(tx: TxDbAdapter, pkg: OrderPackageDoc, opts: ReversePackageInTxOptions) {
  assertTxAdapter(tx, "reversePackageInTx");
  if (opts.toStatus === "cancelled_full" && !opts.releaseStock && (pkg.reservedStockDocId || pkg.isReadyStockReuse)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "cancelled_full 持有库存预占指针时必须显式传入 releaseStock", { packageId: pkg._id });
  }
  if (opts.refundOrderIds?.length) {
    const owned = new Set(pkg.orderIds);
    for (const oid of opts.refundOrderIds) if (!owned.has(oid)) throw new AppError(ERROR_CODES.FORBIDDEN, "逆向取消拒绝跨包裹修改订单状态", { packageId: pkg._id, orderId: oid });
  }
  const basePatch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">> = {
    ...(opts.releaseStock ? { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined } : {}),
    ...buildTerminalPackageCleanupPatch(opts.toStatus),
  };
  const patchInput = opts.patch;
  const mergedPatch: StatusPatchInput<typeof COLLECTIONS.ORDER_PACKAGES> =
    typeof patchInput === "function" ? (cur) => ({ ...basePatch, ...patchInput(cur) }) : { ...basePatch, ...patchInput };
  const tr = opts.toStatus === "cancelled_full" || opts.toStatus === "cancelled_made"
    ? await transitionPackageCancellationTx(PACKAGE_REVERSAL_CAP, tx, pkg, opts.toStatus, mergedPatch, opts.nowUtcMs)
    : await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, opts.toStatus, mergedPatch, opts.nowUtcMs);
  if (!tr.moved || !tr.doc) {
    if (opts.conflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, opts.conflictMsg, { col: COLLECTIONS.ORDER_PACKAGES, id: pkg._id, from: pkg.status, to: opts.toStatus });
    return { moved: false as const, doc: tr.doc, offerRevoked: false, stockReleasedUnits: 0, closedQcReviews: 0, refundedOrders: 0 };
  }
  const attemptNo = opts.revokeOffer ? (opts.revokeOffer.expectedAttemptNo ?? pkg.attemptCount) : 0;
  const offerRevoked = Boolean(opts.revokeOffer && attemptNo > 0 && (await revokePackageActiveOfferTx(tx, pkg._id, opts.revokeOffer.toStatus ?? "cancelled", opts.nowUtcMs, { expectedAttemptNo: attemptNo, includeAccepted: opts.revokeOffer.includeAccepted, expectedWeaverId: opts.revokeOffer.expectedWeaverId, strictConflictMsg: opts.revokeOffer.strictConflictMsg })).revoked);
  const stockReleasedUnits = opts.releaseStock ? (await releasePackageStockReservationsTx(tx, pkg, opts.nowUtcMs, typeof opts.releaseStock === "object" ? opts.releaseStock.weaverIdOverride : undefined)).releasedUnits : 0;
  const shipmentCancel = opts.cancelShipmentAndSticker ? await cancelPackageShipmentAndStickerTx(tx, pkg, opts.nowUtcMs) : undefined;
  const closedQcReviews = opts.closeQcReviews?.reviewIds.length ? await closeOpenQcReviewsTx(tx, opts.closeQcReviews.reviewIds, { ...opts.closeQcReviews, expectedTargetId: pkg._id, closingPreCancelReview: true, nowUtcMs: opts.nowUtcMs }) : 0;
  const refundedOrders = opts.refundOrderIds?.length ? await markPackageOrdersRefundedTx(tx, opts.refundOrderIds, opts.nowUtcMs) : 0;
  return { moved: true as const, doc: tr.doc, offerRevoked, stockReleasedUnits, ...(shipmentCancel ? { shipmentCancel } : {}), closedQcReviews, refundedOrders };
}
function isExactPartition(source: readonly string[], partA: readonly string[], partB: readonly string[]): boolean {
  const srcSet = new Set(source), setA = new Set(partA), setB = new Set(partB);
  return srcSet.size === source.length && setA.size === partA.length && setB.size === partB.length && setA.size + setB.size === srcSet.size && [...srcSet].every((id) => setA.has(id) !== setB.has(id));
}
export interface PartialSplitSlice {
  returnedOrderIds: readonly OrderId[]; survivingOrderIds: readonly OrderId[];
  returnedExternalIds: readonly string[]; survivingExternalIds: readonly string[];
  returnedItems: readonly PackageItemSnapshot[]; survivingItems: readonly PackageItemSnapshot[];
}
export interface SplitPackageForPartialReturnOptions {
  splitStatus: "cancelled_full" | "cancelled_made" | "returned";
  survivingStatus?: "manual_hold"; survivingPatch?: CasPatchInput<typeof COLLECTIONS.ORDER_PACKAGES>;
  splitPendingStockQcAt?: number; splitAftersaleNote?: string;
  cancelShipmentAndSticker?: boolean; releaseDetachedStock?: boolean; markDetachedOrdersRefunded?: boolean;
  nowUtcMs: number; conflictMsg?: string;
}
function summarizeSplitItems(items: readonly PackageItemSnapshot[]) {
  const qtyBySku = new Map<string, number>();
  let totalMin = 0;
  for (const it of items) {
    if (!Number.isSafeInteger(it.qty) || it.qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `部分退拆包明细数量非法：${it.qty}`);
    qtyBySku.set(it.skuCode, (qtyBySku.get(it.skuCode) ?? 0) + it.qty);
    totalMin += it.standardMin * it.qty;
  }
  return { qtyBySku, totalMin, fin: sumPackageCraftAndYarn({ itemsSnapshot: items }) };
}
async function releaseDetachedOrderStockTx(
  tx: TxDbAdapter,
  pkg: Pick<OrderPackageDoc, "_id" | "reservedStockDocId" | "isReadyStockReuse" | "assignedWeaverId">,
  detachedOrderIds: ReadonlySet<string>,
  skuCodes: readonly string[],
  nowUtcMs: number,
  extraStockDocIds: readonly (string | undefined)[] = [],
): Promise<number> {
  const stockDocIds = new Set<string>(pkg.reservedStockDocId ? [pkg.reservedStockDocId] : []);
  for (const id of extraStockDocIds) if (id) stockDocIds.add(id);
  if (pkg.isReadyStockReuse && pkg.assignedWeaverId) for (const sku of skuCodes) stockDocIds.add(weaverStockId(pkg.assignedWeaverId, sku));
  return stockDocIds.size > 0
    ? (await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (r) => detachedOrderIds.has(r.orderId) && (!r.packageId || r.packageId === pkg._id), nowUtcMs)).releasedUnits
    : 0;
}
export async function splitPackageForPartialReturnTx(tx: TxDbAdapter, pkg: OrderPackageDoc, slice: PartialSplitSlice, opts: SplitPackageForPartialReturnOptions) {
  assertTxAdapter(tx, "splitPackageForPartialReturnTx");
  if (opts.splitStatus === "cancelled_full" && !opts.releaseDetachedStock && (pkg.reservedStockDocId || pkg.isReadyStockReuse)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "cancelled_full 拆包持有库存预占指针时必须显式传入 releaseDetachedStock", { packageId: pkg._id });
  }
  if (TERMINAL_PACKAGE_STATUSES.has(pkg.status) || !canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, opts.splitStatus)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态 (${pkg.status}) 不可按 ${opts.splitStatus} 部分退拆包`, { packageId: pkg._id, status: pkg.status, splitStatus: opts.splitStatus });
  }
  if (!slice.returnedOrderIds.length || !slice.survivingOrderIds.length || !isExactPartition(pkg.orderIds, slice.returnedOrderIds, slice.survivingOrderIds) || !isExactPartition(pkg.externalOrderIds, slice.returnedExternalIds, slice.survivingExternalIds)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "部分退拆包订单键与原包裹不匹配或未守恒", { packageId: pkg._id });
  }
  if (!slice.returnedItems.length || !slice.survivingItems.length) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "部分退拆包留存与拆出明细均须非空", { packageId: pkg._id });
  const orig = summarizeSplitItems(pkg.itemsSnapshot), surv = summarizeSplitItems(slice.survivingItems), det = summarizeSplitItems(slice.returnedItems);
  const allSkus = new Set([...orig.qtyBySku.keys(), ...surv.qtyBySku.keys(), ...det.qtyBySku.keys()]);
  const skuConserved = [...allSkus].every((sku) => (orig.qtyBySku.get(sku) ?? 0) === (surv.qtyBySku.get(sku) ?? 0) + (det.qtyBySku.get(sku) ?? 0));
  if (!skuConserved || surv.fin.totalQty + det.fin.totalQty !== orig.fin.totalQty || surv.fin.craftTotal + det.fin.craftTotal !== orig.fin.craftTotal || surv.fin.yarnAccrualTotal + det.fin.yarnAccrualTotal !== orig.fin.yarnAccrualTotal || surv.fin.materialTotal + det.fin.materialTotal !== orig.fin.materialTotal || surv.fin.weaverShipShareTotal + det.fin.weaverShipShareTotal !== orig.fin.weaverShipShareTotal || surv.totalMin + det.totalMin !== orig.totalMin) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "部分退拆包数量/工时/金额不守恒", { packageId: pkg._id });
  }
  if (opts.survivingStatus && pkg.status !== opts.survivingStatus && !canTransition(ORDER_PACKAGE_STATUS_SPEC, pkg.status, opts.survivingStatus)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `留存包裹无法从 ${pkg.status} 流转至 ${opts.survivingStatus}`, { packageId: pkg._id, from: pkg.status, to: opts.survivingStatus });
  }
  const survivingBody: CasPatchInput<typeof COLLECTIONS.ORDER_PACKAGES> = {
    ...opts.survivingPatch, orderIds: [...slice.survivingOrderIds], externalOrderIds: [...slice.survivingExternalIds], itemsSnapshot: [...slice.survivingItems], totalMin: surv.totalMin,
  };
  const upd = opts.survivingStatus && pkg.status !== opts.survivingStatus
    ? await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, opts.survivingStatus, survivingBody, opts.nowUtcMs).then((r) => ({ ok: r.moved, doc: r.doc }))
    : await casPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, survivingBody, opts.nowUtcMs, (cur) => cur.status === pkg.status && slice.returnedOrderIds.every((oid) => cur.orderIds.includes(oid))).then((r) => ({ ok: r.updated, doc: r.doc }));
  if (!upd.ok || !upd.doc) {
    if (opts.conflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, opts.conflictMsg, { packageId: pkg._id });
    return { split: false as const, survivingPkg: null, splitPkg: null, stockReleasedUnits: 0 };
  }
  const survivingPkg = upd.doc;
  const shipmentCancel = opts.cancelShipmentAndSticker ? await cancelPackageShipmentAndStickerTx(tx, pkg, opts.nowUtcMs) : undefined;
  const detachedSet = new Set<string>(slice.returnedOrderIds);
  const stockReleasedUnits = opts.releaseDetachedStock
    ? await releaseDetachedOrderStockTx(tx, pkg, detachedSet, slice.returnedItems.map((it) => it.skuCode), opts.nowUtcMs)
    : 0;
  const splitPkg: OrderPackageDoc = {
    ...pkg, ...buildTerminalPackageCleanupPatch(opts.splitStatus),
    _id: newPackageId(), orderIds: [...slice.returnedOrderIds], externalOrderIds: [...slice.returnedExternalIds],
    itemsSnapshot: [...slice.returnedItems], totalMin: det.totalMin, status: opts.splitStatus,
    aftersaleOrderIds: [...slice.returnedExternalIds], orderAftersaleMap: undefined, pendingAftersaleOrderIds: undefined,
    confirmedRefundOrderIds: undefined, earlyRefundPendingAt: undefined,
    ...(opts.splitPendingStockQcAt !== undefined ? { pendingStockQcAt: opts.splitPendingStockQcAt } : {}),
    ...(opts.splitAftersaleNote ? { aftersaleNote: opts.splitAftersaleNote } : {}),
    bagQrCode: undefined, version: 1, updatedAt: opts.nowUtcMs,
  };
  if (!(await tx.insert(COLLECTIONS.ORDER_PACKAGES, splitPkg)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `拆包包裹已存在：${splitPkg._id}`);
  if (pkg.channel === "douyin_online" && slice.returnedExternalIds.length > 0) {
    for (const extId of slice.returnedExternalIds) {
      await rebindFulfillmentExternalOrderIndexTx(tx, {
        externalOrderId: extId, packageId: splitPkg._id, expectedPackageId: pkg._id, expectedOrderIds: detachedSet,
      });
    }
  }
  if (opts.markDetachedOrdersRefunded) await markPackageOrdersRefundedTx(tx, slice.returnedOrderIds, opts.nowUtcMs);
  return { split: true as const, survivingPkg, splitPkg, ...(shipmentCancel ? { shipmentCancel } : {}), stockReleasedUnits };
}

export function summarizeSingleSkuPackageItems(
  items: readonly PackageItemSnapshot[],
): { skuCode: PackageItemSnapshot["skuCode"]; qty: number } | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  let skuCode: PackageItemSnapshot["skuCode"] | null = null;
  let totalQty = 0;
  for (const it of items) {
    const cleanSku = typeof it.skuCode === "string" ? it.skuCode.trim() : "";
    if (!cleanSku || !Number.isSafeInteger(it.qty) || it.qty <= 0) return null;
    if (skuCode === null) skuCode = it.skuCode;
    else if (skuCode !== it.skuCode) return null;
    totalQty += it.qty;
  }
  return skuCode && totalQty > 0 ? { skuCode, qty: totalQty } : null;
}

export function assertReturnedItemsMatchResaleOrder(
  returnedItems: readonly PackageItemSnapshot[],
  dupOrd: OrderDoc | null,
  externalOrderId: string,
): { skuCode: PackageItemSnapshot["skuCode"]; qty: number } {
  const retItem = summarizeSingleSkuPackageItems(returnedItems);
  if (!retItem) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `退货包裹商品明细非单一有效款式，不可直接用重售订单号 ${externalOrderId} 核销`);
  }
  if (!dupOrd) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 关联订单记录不存在`);
  }
  if (!Number.isSafeInteger(dupOrd.qty) || dupOrd.qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 订单数量非法 (${dupOrd.qty})`);
  }
  if (dupOrd.skuCode !== retItem.skuCode || dupOrd.qty !== retItem.qty) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `重售订单号 ${externalOrderId} 商品或数量（${dupOrd.skuCode}×${dupOrd.qty}）与退回实物（${retItem.skuCode}×${retItem.qty}）不匹配，拒绝核销待派订单`,
    );
  }
  return retItem;
}

export async function detachOrCancelPreDispatchResaleOrderTx(
  tx: TxDbAdapter,
  opts: {
    dupPkg: OrderPackageDoc; dupOrd: OrderDoc | null; expectedOrderId: OrderId; externalOrderId: string;
    returnedItems: readonly PackageItemSnapshot[]; refundId: RefundId; nowUtcMs: number; conflictMsg: string;
  },
): Promise<void> {
  assertTxAdapter(tx, "detachOrCancelPreDispatchResaleOrderTx");
  const { dupPkg, dupOrd, expectedOrderId, externalOrderId, returnedItems, refundId, nowUtcMs, conflictMsg } = opts;
  if (dupPkg.status !== "confirming" && dupPkg.status !== "waiting_dispatch") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `重售订单号 ${externalOrderId} 关联包裹状态 (${dupPkg.status}) 不支持预派单拆出`);
  }
  if (!dupOrd || dupOrd._id !== expectedOrderId || !dupPkg.orderIds.includes(expectedOrderId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 与包裹 ${dupPkg._id} 订单归属不一致`);
  }
  const ordExt = dupOrd.externalOrderId?.trim();
  if (ordExt && ordExt !== externalOrderId) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 与订单记录外部单号 (${ordExt}) 不一致`);
  }
  if (dupPkg.externalOrderIds.length > 0 && !dupPkg.externalOrderIds.includes(externalOrderId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 不在包裹 ${dupPkg._id} 外部单号清单内`);
  }
  if (dupOrd.status !== "paid") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `重售订单号 ${externalOrderId} 订单状态为 ${dupOrd.status}，拒绝拆出或关闭待派包裹`);
  }
  const expectedItem = assertReturnedItemsMatchResaleOrder(returnedItems, dupOrd, externalOrderId);
  if (dupPkg.orderIds.length <= 1) {
    if (dupPkg.orderIds.length !== 1 || dupPkg.orderIds[0] !== dupOrd._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 单单包裹归属异常`);
    }
    const dupSnap = summarizeSingleSkuPackageItems(dupPkg.itemsSnapshot);
    if (!dupSnap || dupSnap.skuCode !== expectedItem.skuCode || dupSnap.qty !== expectedItem.qty) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 关联包裹商品快照与退回实物不匹配，拒绝关闭待派包裹`);
    }
    await reversePackageInTx(tx, dupPkg, {
      toStatus: "cancelled_full", releaseStock: true, nowUtcMs, conflictMsg,
      patch: { aftersaleNote: `该订单 ${externalOrderId} 已由平台退货站点重售履约（退货单 ${refundId}），自动关闭重复待派包裹防重做重付` },
    });
    if (dupOrd.reservedStockDocId && dupOrd.reservedStockDocId !== dupPkg.reservedStockDocId) {
      await releaseDetachedOrderStockTx(tx, dupPkg, new Set<string>([dupOrd._id]), [dupOrd.skuCode], nowUtcMs, [dupOrd.reservedStockDocId]);
    }
  } else {
    if (!Number.isSafeInteger(dupOrd.qty) || dupOrd.qty <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 订单数量非法 (${dupOrd.qty})`);
    }
    const det = detachOrderFromItems(dupPkg.itemsSnapshot, dupOrd.skuCode, dupOrd.qty);
    const nextOrderIds = dupPkg.orderIds.filter((id) => id !== dupOrd._id);
    const nextExternalIds = dupPkg.externalOrderIds.filter((id) => id !== externalOrderId);
    if (det.shortageQty > 0 || det.nextItems.length === 0 || nextOrderIds.length === 0 || (dupPkg.externalOrderIds.length > 0 && nextExternalIds.length === 0)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${externalOrderId} 拆出明细与包裹 ${dupPkg._id} 不守恒`);
    }
    const note = `合单中 ${externalOrderId} 已由平台退货站点重售履约（退货单 ${refundId}），已自动拆出防重派`;
    const hasPerOrderFreeze = Object.keys(extractOrderAftersaleMap(dupPkg)).length > 0;
    const aftersalePatch = hasPerOrderFreeze
      ? buildNormalizedPackageAftersalePatch({
          pkg: dupPkg,
          mutateMap: (m) => { delete m[dupOrd._id]; delete m[externalOrderId]; },
          survivingKeys: new Set<string>([...nextOrderIds, ...nextExternalIds]),
          now: nowUtcMs,
          note,
        })
      : { aftersaleNote: note };
    await releaseDetachedOrderStockTx(tx, dupPkg, new Set<string>([dupOrd._id]), [dupOrd.skuCode], nowUtcMs, [dupOrd.reservedStockDocId]);
    let stockPatch: { reservedStockDocId?: OrderPackageDoc["reservedStockDocId"]; isReadyStockReuse?: boolean } = {};
    if (dupPkg.reservedStockDocId) {
      const curStk = await tx.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, dupPkg.reservedStockDocId);
      const survSet = new Set<string>(nextOrderIds);
      const keepsCurStk = Boolean(curStk?.reservations.some((r) => survSet.has(r.orderId)));
      if (!keepsCurStk) {
        let nextStkId: OrderPackageDoc["reservedStockDocId"];
        for (const sid of nextOrderIds) {
          const sOrd = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, sid);
          if (sOrd?.reservedStockDocId) { nextStkId = sOrd.reservedStockDocId; break; }
        }
        stockPatch = { reservedStockDocId: nextStkId, ...(!nextStkId && !dupPkg.assignedWeaverId ? { isReadyStockReuse: false } : {}) };
      }
    }
    await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, dupPkg, {
      orderIds: nextOrderIds, externalOrderIds: nextExternalIds, itemsSnapshot: det.nextItems, totalMin: det.nextMin,
      ...aftersalePatch, ...stockPatch,
    }, nowUtcMs, conflictMsg);
  }
  const ordRes = await transitionOrderStatus(tx, dupOrd._id, "fulfilled", (cur) => cur.status === "paid", () => ({ reservedStockDocId: undefined }), nowUtcMs);
  if (!ordRes.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "关联重复订单状态竞争冲突，请刷新重试");
}

export type ClassifiedExternalOrderIndex =
  | { readonly kind: "fulfillment"; readonly doc: ExternalOrderIndexDoc }
  | { readonly kind: "resale_dedup"; readonly doc: ExternalOrderIndexDoc }
  | { readonly kind: "ambiguous"; readonly doc: ExternalOrderIndexDoc; readonly reason: string };

const hasNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
export const extractDouyinExternalOrderId = (idx: Pick<ExternalOrderIndexDoc, "_id">): string =>
  idx._id.startsWith("douyin_online:") ? idx._id.slice(14) : idx._id;

export function classifyExternalOrderIndex(doc: ExternalOrderIndexDoc): ClassifiedExternalOrderIndex {
  if (!extractDouyinExternalOrderId(doc).trim() || !hasNonEmptyStr(doc.orderId) || !hasNonEmptyStr(doc.packageId)) {
    return { kind: "ambiguous", doc, reason: "缺少有效单号、订单或包裹归属" };
  }
  if (doc.returnStationResale !== undefined && typeof doc.returnStationResale !== "boolean") {
    return { kind: "ambiguous", doc, reason: "returnStationResale 字段类型非法" };
  }
  const hasRef = hasNonEmptyStr(doc.resaleRefundId), p = doc.indexPurpose;
  const hasExpSku = doc.resaleExpectedSkuCode !== undefined, hasExpQty = doc.resaleExpectedQty !== undefined, hasAnyExp = hasExpSku || hasExpQty;
  const hasSupOrd = doc.supersededOrderId !== undefined;
  const validSupOrd = !hasSupOrd || hasNonEmptyStr(doc.supersededOrderId);
  const validExpSnapshot = !hasAnyExp || (hasNonEmptyStr(doc.resaleExpectedSkuCode) && typeof doc.resaleExpectedQty === "number" && Number.isSafeInteger(doc.resaleExpectedQty) && doc.resaleExpectedQty > 0);
  if (p === "fulfillment") {
    return doc.returnStationResale === true || hasRef || hasAnyExp || hasSupOrd ? { kind: "ambiguous", doc, reason: "indexPurpose=fulfillment 与退货重售字段冲突" } : { kind: "fulfillment", doc };
  }
  if (p === "resale_dedup") {
    if (doc.returnStationResale === false || !hasRef) return { kind: "ambiguous", doc, reason: "indexPurpose=resale_dedup 缺少退货单归属或标记冲突" };
    return validExpSnapshot && validSupOrd ? { kind: "resale_dedup", doc } : { kind: "ambiguous", doc, reason: "indexPurpose=resale_dedup 预期款号/数量或关联订单快照非法" };
  }
  if (p !== undefined) return { kind: "ambiguous", doc, reason: `未知 indexPurpose 取值 (${String(p)})` };
  if (doc.returnStationResale === true) {
    if (!hasRef) return { kind: "ambiguous", doc, reason: "历史 returnStationResale=true 缺少 resaleRefundId 归属" };
    return validExpSnapshot && validSupOrd ? { kind: "resale_dedup", doc } : { kind: "ambiguous", doc, reason: "历史退货重售索引预期款号/数量或关联订单快照非法" };
  }
  return hasRef || hasAnyExp || hasSupOrd ? { kind: "ambiguous", doc, reason: "历史记录含退货重售字段但未标 returnStationResale=true" } : { kind: "fulfillment", doc };
}

export const resaleMismatchTicketId = (externalOrderId: string): TicketId =>
  asTicketId(`tkt_dy_resale_mismatch_${externalOrderId.trim()}`);

export const resaleMismatchDlqId = (externalOrderId: string): string => {
  const raw = externalOrderId.trim();
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  const part = clean === raw && clean.length <= 32 ? clean : `${clean.slice(0, 23)}_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
  return `dlq_douyin_resale_mismatch_${part}`;
};

export type ResaleDedupMatchOutcome =
  | { readonly matched: true }
  | { readonly matched: false; readonly resaleRefundId: string; readonly expectedSkuCode?: string; readonly expectedQty?: number; readonly reason: string };

export function checkResaleDedupRowMatch(
  idx: ExternalOrderIndexDoc,
  row: { readonly skuCode: string; readonly qty: number },
  fallbackPkg?: Pick<OrderPackageDoc, "_id" | "itemsSnapshot"> | null,
): ResaleDedupMatchOutcome {
  const refundId = idx.resaleRefundId ? String(idx.resaleRefundId) : "";
  const hasSnap = hasNonEmptyStr(idx.resaleExpectedSkuCode) && typeof idx.resaleExpectedQty === "number" && Number.isSafeInteger(idx.resaleExpectedQty) && idx.resaleExpectedQty > 0;
  if (hasSnap) {
    if (row.skuCode === idx.resaleExpectedSkuCode && row.qty === idx.resaleExpectedQty) return { matched: true };
    return {
      matched: false,
      resaleRefundId: refundId,
      expectedSkuCode: idx.resaleExpectedSkuCode,
      expectedQty: idx.resaleExpectedQty,
      reason: `重售占号明细冲突（退货单 ${refundId}）：CSV 为 ${row.skuCode}×${row.qty}，退货重售实物为 ${idx.resaleExpectedSkuCode}×${idx.resaleExpectedQty}`,
    };
  }
  if (!fallbackPkg) {
    return {
      matched: false,
      resaleRefundId: refundId,
      reason: `重售占号明细无法核验（退货单 ${refundId}）：关联退货包裹 ${idx.packageId} 不存在`,
    };
  }
  const expected = summarizeSingleSkuPackageItems(fallbackPkg.itemsSnapshot);
  if (!expected) {
    return {
      matched: false,
      resaleRefundId: refundId,
      reason: `重售占号明细冲突（退货单 ${refundId}）：关联退货包裹 ${fallbackPkg._id} 非单一有效款式，无法与 ${row.skuCode}×${row.qty} 自动核销`,
    };
  }
  if (row.skuCode === expected.skuCode && row.qty === expected.qty) return { matched: true };
  return {
    matched: false,
    resaleRefundId: refundId,
    expectedSkuCode: expected.skuCode,
    expectedQty: expected.qty,
    reason: `重售占号明细冲突（退货单 ${refundId}）：CSV 为 ${row.skuCode}×${row.qty}，退货重售实物为 ${expected.skuCode}×${expected.qty}`,
  };
}

export const isFulfillmentExternalOrderIndex = (doc: ExternalOrderIndexDoc | null | undefined): doc is ExternalOrderIndexDoc =>
  Boolean(doc && classifyExternalOrderIndex(doc).kind === "fulfillment");

export async function getExternalOrderIndex(
  db: DbReadWrite, externalOrderId: string, mode: "dedup" | "fulfillment",
): Promise<ExternalOrderIndexDoc | null> {
  const doc = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", externalOrderId.trim()));
  return mode === "dedup" ? doc : (isFulfillmentExternalOrderIndex(doc) ? doc : null);
}

export async function accruePackageYarnOnShippedTx(
  tx: DbReadWrite,
  pkg: Pick<OrderPackageDoc, "_id" | "assignedWeaverId" | "legalEntityId" | "itemsSnapshot" | "isReadyStockReuse">,
  nowUtcMs: number,
): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  const { yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  if (yarnAccrualTotal > 0) {
    await accrueYarnOnShippedTx(tx, {
      packageId: pkg._id, weaverId: pkg.assignedWeaverId, legalEntityId: pkg.legalEntityId,
      yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: pkg.isReadyStockReuse, nowUtcMs,
    });
  }
}
export async function getExternalOrderIndices(
  db: DbAdapter, externalOrderIds: readonly string[], mode: "dedup" | "fulfillment",
): Promise<Map<string, ExternalOrderIndexDoc>> {
  const keys = [...new Set(externalOrderIds.map((s) => s.trim()).filter(Boolean))].map((id) => externalOrderIndexId("douyin_online", id));
  const out = new Map<string, ExternalOrderIndexDoc>();
  for (const doc of (await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, keys)).values()) {
    if (mode === "dedup" || isFulfillmentExternalOrderIndex(doc)) out.set(extractDouyinExternalOrderId(doc), doc);
  }
  return out;
}

export async function findExternalOrderIndicesByParent(
  db: DbAdapter, parentIds: readonly string[], mode: "fulfillment" | "non_resale" = "fulfillment",
): Promise<ExternalOrderIndexDoc[]> {
  const clean = [...new Set(parentIds.map((s) => s.trim()).filter(Boolean))];
  if (clean.length === 0) return [];
  const rows = await findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", clean);
  return rows.filter((d) => {
    const kind = classifyExternalOrderIndex(d).kind;
    return mode === "fulfillment" ? kind === "fulfillment" : kind !== "resale_dedup";
  });
}

export async function reportAmbiguousExternalOrderIndices(
  db: DbAdapter, ambiguous: ReadonlyArray<{ readonly doc: ExternalOrderIndexDoc; readonly reason: string }>, nowUtcMs: number, scene: string,
): Promise<void> {
  const seen = new Set<string>();
  for (const { doc, reason } of ambiguous) {
    if (seen.has(doc._id)) continue;
    seen.add(doc._id);
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_dy_ambig_ext_idx_${extractDouyinExternalOrderId(doc)}`, userId: "admin", role: "admin", type: "order_issue", relatedId: doc._id,
      content: `外部单号索引 ${doc._id}（场景 ${scene}）字段冲突或归属不明（${reason}），已隔离未自动绑定，请人工核查`, nowUtcMs, alertSeverity: "critical",
    });
  }
}

const buildFulfillmentIdx = (id: ExternalOrderIndexDoc["_id"], orderId: OrderId, packageId: PackageId, parentRaw: string | undefined, createdAt: number): FulfillmentExternalOrderIndex => {
  const parent = parentRaw?.trim();
  return { _id: id, orderId, packageId, ...(parent ? { parentExternalOrderId: parent } : {}), indexPurpose: "fulfillment", createdAt };
};

export async function insertFulfillmentExternalOrderIndex(
  db: DbReadWrite,
  p: { externalOrderId: string; orderId: OrderId; packageId: PackageId; parentExternalOrderId?: string; createdAt: number },
): Promise<{ inserted: boolean; doc?: FulfillmentExternalOrderIndex }> {
  const doc: FulfillmentExternalOrderIndex = buildFulfillmentIdx(externalOrderIndexId("douyin_online", p.externalOrderId.trim()), p.orderId, p.packageId, p.parentExternalOrderId, p.createdAt);
  return (await db.insert<FulfillmentExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, doc)).inserted ? { inserted: true, doc } : { inserted: false };
}

export async function rebindFulfillmentExternalOrderIndexTx(
  tx: DbReadWrite,
  p: { externalOrderId: string; packageId: PackageId; expectedPackageId?: PackageId; expectedOrderIds?: ReadonlySet<string>; requireExisting?: boolean },
): Promise<FulfillmentExternalOrderIndex | null> {
  assertTxAdapter(tx, "rebindFulfillmentExternalOrderIndexTx");
  const idx = await getExternalOrderIndex(tx, p.externalOrderId, "dedup");
  if (!idx) {
    if (p.requireExisting) throw new AppError(ERROR_CODES.NOT_FOUND, `外部订单索引不存在：${p.externalOrderId}`);
    return null;
  }
  const cls = classifyExternalOrderIndex(idx);
  if (cls.kind !== "fulfillment") {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "外部订单索引非有效履约用途，拒绝重指包裹", { extId: p.externalOrderId, kind: cls.kind, ...(cls.kind === "ambiguous" ? { reason: cls.reason } : {}) });
  }
  if ((p.expectedPackageId && idx.packageId !== p.expectedPackageId) || (p.expectedOrderIds && !p.expectedOrderIds.has(idx.orderId))) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "外部订单索引归属与原包裹不匹配，拒绝跨包裹重指", { packageId: p.expectedPackageId, extId: p.externalOrderId, actualPackageId: idx.packageId, actualOrderId: idx.orderId });
  }
  const next: FulfillmentExternalOrderIndex = buildFulfillmentIdx(idx._id, idx.orderId, p.packageId, idx.parentExternalOrderId, idx.createdAt);
  await tx.put<FulfillmentExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, next);
  return next;
}

export async function claimResaleDedupExternalOrderIndexTx(
  tx: DbReadWrite,
  p: {
    externalOrderId: string; orderId: OrderId; packageId: PackageId; resaleRefundId: RefundId;
    resaleExpectedSkuCode?: PackageItemSnapshot["skuCode"]; resaleExpectedQty?: number;
    createdAt: number; onExistingFulfillment: (existing: ExternalOrderIndexDoc) => Promise<void>;
  },
): Promise<ResaleDedupExternalOrderIndex> {
  assertTxAdapter(tx, "claimResaleDedupExternalOrderIndexTx");
  const hasExpSku = p.resaleExpectedSkuCode !== undefined, hasExpQty = p.resaleExpectedQty !== undefined;
  if (hasExpSku || hasExpQty) {
    if (!hasNonEmptyStr(p.resaleExpectedSkuCode) || typeof p.resaleExpectedQty !== "number" || !Number.isSafeInteger(p.resaleExpectedQty) || p.resaleExpectedQty <= 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "重售占号预期款号与数量快照须同时为有效款号和正整数");
    }
  }
  const extId = p.externalOrderId.trim(), key = externalOrderIndexId("douyin_online", extId);
  const existing = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, key);
  const resaleDoc: ResaleDedupExternalOrderIndex = {
    _id: key, orderId: p.orderId, packageId: p.packageId, indexPurpose: "resale_dedup", returnStationResale: true, resaleRefundId: p.resaleRefundId,
    ...(hasExpSku && hasExpQty ? { resaleExpectedSkuCode: p.resaleExpectedSkuCode, resaleExpectedQty: p.resaleExpectedQty } : {}),
    createdAt: existing?.createdAt ?? p.createdAt,
  };
  if (!existing) {
    if (!(await tx.insert<ResaleDedupExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, resaleDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `重售订单号 ${extId} 已被并发登记，请刷新重试`);
    return resaleDoc;
  }
  const cls = classifyExternalOrderIndex(existing);
  if (cls.kind === "ambiguous") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `重售订单号 ${extId} 的历史索引存在字段冲突或归属不明（${cls.reason}），已隔离禁止自动覆盖，请人工核查`, { idxId: existing._id, reason: cls.reason });
  if (cls.kind === "resale_dedup") {
    if (existing.resaleRefundId !== p.resaleRefundId) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `重售订单号 ${extId} 已被其他退货重售单占用`);
  } else {
    await p.onExistingFulfillment(existing);
    if (existing.orderId !== p.orderId) resaleDoc.supersededOrderId = existing.orderId;
  }
  await tx.put<ResaleDedupExternalOrderIndex>(COLLECTIONS.EXTERNAL_ORDER_INDEX, resaleDoc);
  return resaleDoc;
}

export async function verifyResaleDedupExternalOrderIndexTx(
  tx: DbReadWrite,
  p: { externalOrderId: string; expectedRefundId: RefundId; expectedPackageId: PackageId; releasedExternalOrderId?: string },
): Promise<ExternalOrderIndexDoc> {
  assertTxAdapter(tx, "verifyResaleDedupExternalOrderIndexTx");
  const extId = p.externalOrderId.trim();
  const targetIdx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId));
  const targetCls = targetIdx ? classifyExternalOrderIndex(targetIdx) : null;
  if (!targetIdx || targetCls?.kind !== "resale_dedup" || targetIdx.resaleRefundId !== p.expectedRefundId || targetIdx.packageId !== p.expectedPackageId) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `目标重售占号索引 ${extId} 缺失或归属不匹配，无法确认幂等纠错`);
  }
  const releasedExtId = p.releasedExternalOrderId?.trim();
  if (releasedExtId && releasedExtId !== extId) {
    const staleOldIdx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", releasedExtId));
    if (staleOldIdx) {
      const oldCls = classifyExternalOrderIndex(staleOldIdx);
      if (oldCls.kind === "resale_dedup" && staleOldIdx.resaleRefundId === p.expectedRefundId) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `原错单索引 ${releasedExtId} 仍被本退货单占用，状态不一致，请人工核查`);
      }
    }
  }
  return targetIdx;
}

export async function releaseResaleDedupExternalOrderIndexTx(
  tx: DbReadWrite,
  p: { externalOrderId: string; expectedRefundId: RefundId; expectedPackageId: PackageId; nowUtcMs: number },
): Promise<void> {
  assertTxAdapter(tx, "releaseResaleDedupExternalOrderIndexTx");
  const extId = p.externalOrderId.trim(), key = externalOrderIndexId("douyin_online", extId);
  const oldIdx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, key);
  if (!oldIdx) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `原重售占号索引 ${extId} 不存在，拒绝自动重绑`);
  }
  const oldCls = classifyExternalOrderIndex(oldIdx);
  if (oldCls.kind !== "resale_dedup" || oldIdx.resaleRefundId !== p.expectedRefundId || oldIdx.packageId !== p.expectedPackageId) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `原单号 ${extId} 索引用途或归属不匹配（${oldCls.kind}），拒绝释放重绑`);
  }
  if (oldIdx.supersededOrderId && oldIdx.supersededOrderId !== oldIdx.orderId) {
    const supRes = await transitionOrderStatus(tx, oldIdx.supersededOrderId, "refunded", (cur) => cur.status === "fulfilled", undefined, p.nowUtcMs);
    if (!supRes.updated && supRes.doc && supRes.doc.status !== "refunded") {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `原重售关联订单 ${oldIdx.supersededOrderId} 状态并发变更（${supRes.doc.status}），请刷新重试`);
    }
  }
  await tx.remove(COLLECTIONS.EXTERNAL_ORDER_INDEX, key);
}
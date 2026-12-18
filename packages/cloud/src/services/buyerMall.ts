import crypto from "node:crypto";
import {
  COLLECTIONS, DAY_MS, MINUTE_MS, PACKAGE_STATUS_GROUPS, AppError, ERROR_CODES, ZERO_FEN, addFen, asNonNegativeFen, asOrderId, asPositiveFen, asRefundId, buildNormalizedPackageAftersalePatch, classifyGatewayError, formatCstYmd, mulFen, subFen,
  SHIPMENT_STATUS_SPEC, LEDGER_ACCOUNT_CODES, canTransition, type Fen, type AddressDoc, type ExternalOrderIndexDoc, type LedgerEntryDoc, type LedgerLine, type NotificationDoc,
  type OrderDoc, type OrderPackageDoc, type PackageItemSnapshot, type PaymentDoc, type PhotoReviewDoc, type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type ShipmentDoc,
  type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type UserDoc, type WeaverStockDoc
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { evaluateStyleSellabilityBatch, type ProductSellabilityResult } from "../kit/capacity.ts";
import { readConfigValue } from "../kit/config.ts";
import { findFirst, findWhereChunked, getManyByIds, isRetryableTxConflictError, type DbAdapter, type DbReadWrite } from "../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../kit/eligibility.ts";
import {
  externalOrderIndexId, ledgerKeyAccrueYarn, ledgerKeyCourierClaim, ledgerKeyLossComp, ledgerKeyPay, ledgerKeyQualityRefund, ledgerKeyReturnAdvance,
  ledgerKeyReturnResaleBalance, newOrderId, paymentId, refundId, shipmentId
} from "../kit/ids.ts";
import { accrueSettledPackage, accrueYarnOnShippedTx, postLedgerEntry, postLedgerPair, refundWeaverDeposit } from "../kit/ledger.ts";
import {
  CLEAR_AFTERSALE_PATCH, TERMINAL_PACKAGE_STATUSES, advanceShipmentToSignedTx, buildPackageItemSnapshot, cancelPackageShipmentAndStickerTx, cancelPendingDispatchOfferTx,
  closeOpenQcReviewsTx, detachOrderFromItems, hasActiveAftersaleFreeze, insertSplitCancelledPackageTx, markPackageOrdersRefundedTx, mustCasPatchDoc, sumItemsMin,
  sumPackageCraftAndYarn
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { recordDeadLetter } from "../kit/resilience.ts";
import {
  STOCK_RESERVE_TTL_MS, commitPaidStockReservationStrict, findStockDocIdForOrderReservation, isRestockablePackageItem,
  releaseStockReservationForOrderOrPackage, reserveReadyStock, restockFilteredItemsTx, restoreClawedBackWeaverStockTx, reverseCancelledPackageWeaverStock
} from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import type { LogisticsPort, PaymentPort, PaymentRefundStatus } from "../ports/index.ts";
import { cancelScheduledMpPickupForRefund, listBuyerOrders, partitionPackageForPartialReturn, selectReturnedPackageOrderIds, type BuyerOrderHistoryItem } from "./buyerMall/helpers.ts";
export { listBuyerOrders, type BuyerOrderHistoryItem };
import { sweepExpiredUnpaidOrdersCore, type SweepExpiredUnpaidOrdersOptions } from "./buyerMall/sweeps.ts";

const DEFAULT_DOUYIN_RETURN_ADVANCE_BP = 5000;
const IN_MAKING_STATUSES: readonly OrderPackageDoc["status"][] = ["making", "photo_review", "awaiting_seal", "ready_to_ship"];
const REFUND_TRIGGER_RULES: Record<Exclude<RefundDoc["trigger"], "buyer_pre_dispatch" | "pilot_deposit">, { allowedFrom: readonly OrderPackageDoc["status"][]; toStatus: OrderPackageDoc["status"] }> = {
  quality_defect: { allowedFrom: ["signed"], toStatus: "quality_refunded" },
  logistics_loss: { allowedFrom: ["shipped"], toStatus: "lost_compensated" },
  in_transit_intercept: { allowedFrom: ["shipped"], toStatus: "cancelled_made" },
  buyer_in_making: { allowedFrom: [...IN_MAKING_STATUSES, "manual_hold"], toStatus: "cancelled_made" },
  buyer_return_7d: { allowedFrom: ["signed"], toStatus: "returned" },
};
function assertRefundTriggerAllowed(trigger: RefundDoc["trigger"], pkgStatus: OrderPackageDoc["status"]): void {
  const rule = trigger === "buyer_pre_dispatch" || trigger === "pilot_deposit" ? undefined : REFUND_TRIGGER_RULES[trigger];
  if (!rule || !rule.allowedFrom.includes(pkgStatus)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkgStatus}) 不支持退款类型 (${trigger})`);
}
async function loadPackageChecked(db: DbReadWrite, packageId: string, opts?: { douyinOnlyMsg?: string; statuses?: readonly OrderPackageDoc["status"][]; statusErr?: (s: string) => string; requireWeaver?: boolean }): Promise<OrderPackageDoc> {
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
  if (opts?.douyinOnlyMsg && pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, opts.douyinOnlyMsg.replace("{ch}", pkg.channel));
  if (opts?.statuses && !opts.statuses.includes(pkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, opts.statusErr ? opts.statusErr(pkg.status) : `当前包裹状态 (${pkg.status}) 不支持此操作`);
  if (opts?.requireWeaver && !pkg.assignedWeaverId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "包裹缺少承接织女记录");
  return pkg;
}
export function isMpSellableStockWeaver(w: UserDoc | undefined, nowUtcMs: number, excludeBuyerId?: string): boolean {
  if (!w) return true;
  if (excludeBuyerId && w._id === excludeBuyerId) return false;
  return w.funnelStage === "approved" && w.exitStatus !== "exiting" && w.exitStatus !== "exited" && w.acceptingOrders === true &&
    !(w.pauseUntil !== undefined && w.pauseUntil > nowUtcMs) && !(w.penaltyPauseUntil !== undefined && w.penaltyPauseUntil > nowUtcMs) &&
    !(w.restDays ?? []).includes(formatCstYmd(nowUtcMs)) && (w.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE;
}
async function evaluateProductSellability(db: DbAdapter, prod: ProductDoc, params: { buyerUserId?: string; qty: number; mpHorizonDays?: number; nowUtcMs: number }): Promise<ProductSellabilityResult> {
  const rawStocks = await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { skuCode: prod.skuCode, availableQty: { $gt: 0 } }, (s) => s.weaverId !== params.buyerUserId);
  const stockWeaverMap = rawStocks.length > 0 ? await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, rawStocks.map((s) => s.weaverId)) : new Map<string, UserDoc>();
  const stocks = rawStocks.filter((s) => isMpSellableStockWeaver(stockWeaverMap.get(s.weaverId), params.nowUtcMs, params.buyerUserId));
  const style = prod.saleType === "ready_stock" ? null : await db.get<StyleDoc>(COLLECTIONS.STYLES, prod.skuCode);
  const needsCap = prod.saleType !== "ready_stock" && Boolean(style && style.status === "active" && Number.isSafeInteger(style.standardMin * params.qty) && style.standardMin * params.qty > 0);
  const [rawWeavers, inFlightPkgs, enrollments] = needsCap
    ? await Promise.all([
        db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }, (u) => u._id !== params.buyerUserId),
        db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.PRE_SEAL_CAPACITY_PIPELINE } }),
        style!.requiresEnrollment ? db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { skuCode: style!._id, status: "certified" }) : Promise.resolve([] as StyleEnrollmentDoc[]),
      ])
    : stocks.length > 0
      ? [
          [...stockWeaverMap.values()].filter((u) => u._id !== params.buyerUserId),
          await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making", queueSeq: 1 }),
          [] as StyleEnrollmentDoc[],
        ]
      : [[] as UserDoc[], [] as OrderPackageDoc[], [] as StyleEnrollmentDoc[]];
  return evaluateStyleSellabilityBatch({
    products: [prod], styleMap: style ? new Map([[style._id, style]]) : new Map(), weavers: rawWeavers.filter((u) => (u.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE),
    inFlightPkgs, stocks, enrollments, buyerUserId: params.buyerUserId, qty: params.qty, horizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs,
  })[prod._id]!;
}
export async function raiseRefundFailedAlert(db: DbAdapter, refDoc: RefundDoc, reason: string, nowUtcMs: number): Promise<void> {
  const isDeposit = refDoc.trigger === "pilot_deposit";
  await ensureIdempotentAlertTicket(db, {
    _id: `tkt_wx_refund_failed_${refDoc._id}`,
    userId: refDoc.operatorId ?? "admin",
    role: isDeposit ? "weaver" : "buyer",
    type: "after_sale",
    relatedId: refDoc.packageId,
    nowUtcMs,
    alertSeverity: "critical",
    content: `微信退款单 ${refDoc._id}（订单 ${refDoc.orderId}，包裹 ${refDoc.packageId}，金额 ${(refDoc.amountFen / 100).toFixed(2)} 元）退款失败：${reason}，请立即核实并人工补退`,
  });
  await emitAdminSystemAlert(db, {
    alertId: `alert_wx_refund_failed_${refDoc._id}`,
    scene: "wx_refund_failed",
    nowUtcMs,
    payload: { refundId: refDoc._id, orderId: refDoc.orderId, packageId: refDoc.packageId, amountFen: refDoc.amountFen, reason },
  });
}
async function callWxInitiateRefund(
  db: DbAdapter, paymentPort: Pick<PaymentPort, "initiateRefund">,
  p: { orderId: string; outRefundNo: string; refundFen: Fen; totalFen: Fen; reason: string; errorPrefix?: string; paymentDoc?: PaymentDoc | null },
): Promise<{ wxRefundId?: string; status?: PaymentRefundStatus }> {
  const payDoc = p.paymentDoc !== undefined ? p.paymentDoc : await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(p.orderId));
  const gw = await paymentPort.initiateRefund({ mchId: payDoc?.mchId ?? "MCH_DEFAULT", outTradeNo: payDoc?.outTradeNo ?? `WXTZ_${p.orderId}`, outRefundNo: p.outRefundNo, refundFen: p.refundFen, totalFen: p.totalFen, reason: p.reason });
  if (gw.status === "ABNORMAL" || gw.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${p.errorPrefix ?? "微信退款网关返回异常状态"}：${gw.status}`, { status: gw.status, definitiveFailure: true });
  return { wxRefundId: gw.wxRefundId ?? gw.refundId, status: gw.status };
}
async function saveRefundingWxIdIfPresent(db: DbAdapter, refDoc: RefundDoc, wxRefundId: string | undefined): Promise<RefundDoc> {
  if (!wxRefundId || wxRefundId === refDoc.wxRefundId) return refDoc;
  const upd = await db.atomicUpdate<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id, (cur) => cur.status === "refunding", (cur) => ({ ...cur, wxRefundId, version: cur.version + 1 }));
  return upd.updated && upd.doc ? upd.doc : { ...refDoc, wxRefundId };
}
async function executeWxRefundWithRevert<T>(db: DbAdapter, refDoc: RefundDoc, now: number, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (gwErr: unknown) {
    if (classifyGatewayError(gwErr) === "failed") {
      let latest = (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id)) ?? refDoc;
      if (latest.status === "refunding") {
        const tr = await transitionDoc(db, COLLECTIONS.REFUNDS, latest, "failed", { completedAt: now }, now);
        if (tr.moved && tr.doc) latest = tr.doc;
      }
      await raiseRefundFailedAlert(db, latest, gwErr instanceof Error ? gwErr.message : String(gwErr), now);
    }
    throw gwErr;
  }
}
async function transitionShipmentIfAllowedTx(tx: DbReadWrite, pkgId: string, toStatus: ShipmentDoc["status"], now: number, patch?: Partial<ShipmentDoc>): Promise<void> {
  const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  if (sh && canTransition(SHIPMENT_STATUS_SPEC, sh.status, toStatus)) {
    const voidPatch = toStatus === "cancelled" && sh.trackingNo
      ? { voidedTrackingNos: [...new Set([...(sh.voidedTrackingNos ?? []), sh.trackingNo])] }
      : {};
    await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, toStatus, { ...voidPatch, ...patch }, now, "运单状态流转并发冲突");
  }
}
async function accrueLostPackageForWeaverTx(tx: DbReadWrite, pkg: OrderPackageDoc, now: number, shipHint?: ShipmentDoc | null): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  const shipDoc = shipHint !== undefined ? shipHint : await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  await accrueSettledPackage(tx, {
    packageId: pkg._id, weaverId: pkg.assignedWeaverId, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
    craftFeeFen: craftTotal, weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: yarnAccrualTotal,
    selfShipReimbFen: shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen ? shipDoc.selfShipReimbFen : ZERO_FEN,
    isReadyStockReuse: pkg.isReadyStockReuse, nowUtcMs: now,
  });
}
const sumOrdersPaidFen = (orderIds: readonly string[], orderMap: ReadonlyMap<string, OrderDoc>): Fen =>
  orderIds.reduce<Fen>((t, oid) => { const ord = orderMap.get(oid); return ord ? addFen(t, ord.totalPaidFen) : t; }, ZERO_FEN);
async function loadPkgRefundContext(db: DbAdapter, pkg: OrderPackageDoc) {
  const primaryOrderId = asOrderId(pkg.orderIds[0] ?? pkg._id);
  const [priorRefs, orderMap] = await Promise.all([
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: primaryOrderId }),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);
  return { primaryOrderId, orderMap, orderPaidTotalFen: sumOrdersPaidFen(pkg.orderIds, orderMap), rId: refundId(primaryOrderId, priorRefs.length + 1) };
}
async function findExistingMpPackageOrThrow(db: DbAdapter, orderId: string, deterministicPkgId: string): Promise<{ packageId: string; alreadyProcessed: true }> {
  const existing = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId)) ?? (await findFirst<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, { orderIds: orderId }));
  if (existing) return { packageId: existing._id, alreadyProcessed: true };
  throw new AppError(ERROR_CODES.CAS_CONFLICT, `订单 ${orderId} 已非待支付状态，无法重复入账建包`);
}
export async function checkProductSellability(
  db: DbAdapter, params: { productId: string; buyerUserId?: string; qty?: number; mpHorizonDays?: number; nowUtcMs?: number },
): Promise<{ sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale" }> {
  const qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  const prod = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId);
  if (!prod || !prod.isOnSale) return { sellable: false, availableReadyUnits: 0, reason: "off_sale" };
  const res = await evaluateProductSellability(db, prod, { buyerUserId: params.buyerUserId, qty, mpHorizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs ?? Date.now() });
  return { sellable: res.sellable, availableReadyUnits: res.availableReadyUnits, ...(res.reason ? { reason: res.reason } : {}) };
}
export async function createMpBuyerOrder(
  db: DbAdapter,
  params: { buyerUserId: string; productId: string; receiverAddrId: string; qty?: number; referrerCreatorId?: string; idempotencyKey?: string; legalEntityId?: string; mchId: string; mpHorizonDays?: number; nowUtcMs?: number },
): Promise<{ order: OrderDoc; payment: PaymentDoc; reservedStockWeaverId?: string; reservedStockDocId?: string; timeExpireIso: string; reused: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  const cleanIdem = params.idempotencyKey?.trim();
  const ordId = cleanIdem ? asOrderId(`ord_idem_${crypto.createHash("sha256").update(`${params.buyerUserId}::${cleanIdem}`).digest("hex").slice(0, 20)}`) : newOrderId();
  let reopeningClosedOrder = false;
  if (cleanIdem) {
    const existingOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
    if (existingOrd) {
      if (existingOrd.buyerUserId !== params.buyerUserId) throw new AppError(ERROR_CODES.FORBIDDEN, "幂等单号归属不匹配");
      if (existingOrd.status === "paid" || existingOrd.status === "fulfilled" || existingOrd.status === "refunding" || existingOrd.status === "refunded") {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成支付或处理，请勿重复下单");
      }
      if (existingOrd.status === "unpaid") {
        const existingPay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, existingOrd.paymentId ?? paymentId(ordId));
        if (existingPay) return { order: existingOrd, payment: existingPay, ...(existingOrd.reservedStockDocId ? { reservedStockDocId: existingOrd.reservedStockDocId } : {}), timeExpireIso: new Date(Math.max(existingOrd.createdAt + STOCK_RESERVE_TTL_MS, now + STOCK_RESERVE_TTL_MS)).toISOString(), reused: true };
      } else if (existingOrd.status === "closed") {
        reopeningClosedOrder = true;
      }
    }
  }
  const [prod, addr] = await Promise.all([db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId), db.get<AddressDoc>(COLLECTIONS.ADDRESSES, params.receiverAddrId)]);
  if (!prod || !prod.isOnSale) throw new AppError(ERROR_CODES.NOT_FOUND, "商品不存在或已下架");
  if (!addr || addr.ownerUserId !== params.buyerUserId || addr.type !== "buyer_recv") throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效");
  const check = await evaluateProductSellability(db, prod, { buyerUserId: params.buyerUserId, qty, mpHorizonDays: params.mpHorizonDays, nowUtcMs: now });
  if (!check.sellable) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "当前产能已满，暂时售罄，可预约到货提醒");
  const totalPaid = addFen(prod.buyerShipFeeFen, mulFen(prod.priceFen, qty)), payId = paymentId(ordId), timeExpireIso = new Date(now + STOCK_RESERVE_TTL_MS).toISOString();
  const paymentDoc: PaymentDoc = { _id: payId, orderId: ordId, buyerUserId: params.buyerUserId, ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}), mchId: params.mchId, outTradeNo: `WXTZ_${ordId}`, amountFen: totalPaid, status: "init" };
  const needsReadyStockLock = prod.saleType === "ready_stock" || check.requiresReadyStockReserve;
  const stockCandidates = needsReadyStockLock ? check.stocks.filter((s) => s.availableQty >= qty).sort((a, b) => a.oldestCreatedAt - b.oldestCreatedAt) : [];
  const { orderDoc, reservedStockWeaverId, reservedStockDocId, reused } = await db.transaction(async (tx) => {
    let chosenWeaverId: string | undefined, chosenStockDocId: string | undefined;
    if (needsReadyStockLock) {
      for (const candidate of stockCandidates) {
        const r = await reserveReadyStock(tx, { weaverId: candidate.weaverId, skuCode: prod.skuCode, orderId: ordId, qty, nowUtcMs: now });
        if (r.reserved) { chosenWeaverId = candidate.weaverId; chosenStockDocId = r.doc?._id ?? candidate._id; break; }
      }
      if (!chosenWeaverId) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "现货刚刚被抢光啦，请稍后再试");
    }
    const nextOrderDoc: OrderDoc = {
      _id: ordId, channel: "mp_wechat", ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}), buyerUserId: params.buyerUserId,
      referrerCreatorId: params.referrerCreatorId, receiverAddrId: addr._id, productId: prod._id, skuCode: prod.skuCode, qty, totalPaidFen: totalPaid,
      buyerShipFeeFen: prod.buyerShipFeeFen, paymentId: payId, ...(chosenStockDocId ? { reservedStockDocId: chosenStockDocId } : {}), status: "unpaid", createdAt: now, updatedAt: now,
    };
    if (reopeningClosedOrder) {
      const reopened = await tx.atomicUpdate<OrderDoc>(COLLECTIONS.ORDERS, ordId, (cur) => cur.status === "closed" && cur.buyerUserId === params.buyerUserId, () => nextOrderDoc);
      if (!reopened.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "原超时关闭订单状态已变化，请重试");
      await tx.put(COLLECTIONS.PAYMENTS, paymentDoc);
    } else {
      await tx.insert(COLLECTIONS.ORDERS, nextOrderDoc); await tx.insert(COLLECTIONS.PAYMENTS, paymentDoc);
    }
    return { orderDoc: nextOrderDoc, reservedStockWeaverId: chosenWeaverId, reservedStockDocId: chosenStockDocId, reused: false };
  }).catch(async (err) => {
    if (cleanIdem) {
      const racedOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
      const racedPay = racedOrd ? await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, racedOrd.paymentId ?? paymentId(ordId)) : null;
      if (racedOrd && racedOrd.status === "unpaid" && racedPay && racedOrd.buyerUserId === params.buyerUserId) return { orderDoc: racedOrd, reservedStockWeaverId: undefined, reservedStockDocId: racedOrd.reservedStockDocId, reused: true };
    }
    if (needsReadyStockLock && isRetryableTxConflictError(err)) {
      const freshStocks = await getManyByIds<WeaverStockDoc>(db, COLLECTIONS.WEAVER_STOCK, stockCandidates.map((s) => s._id));
      if (![...freshStocks.values()].some((s) => s.availableQty >= qty)) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "现货刚刚被抢光啦，请稍后再试");
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "当前抢购人数较多，请稍后再试");
    }
    throw err;
  });
  return { order: orderDoc, payment: (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ordId))) ?? paymentDoc, reservedStockWeaverId, ...(reservedStockDocId ? { reservedStockDocId } : {}), timeExpireIso, reused };
}
export async function handleWxPaySuccessWebhook(
  db: DbAdapter, params: { orderId: string; wxTransactionId: string; nowUtcMs?: number },
): Promise<{ packageId: string; alreadyProcessed: boolean; manualHoldReason?: "ready_stock_expired_after_pay" | "late_pay_after_close" }> {
  const now = params.nowUtcMs ?? Date.now(), deterministicPkgId = `pkg_mp_${params.orderId}`;
  const preOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
  if (!preOrd) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
  if (preOrd.status !== "unpaid" && preOrd.status !== "closed") return findExistingMpPackageOrThrow(db, params.orderId, deterministicPkgId);
  const preProd = preOrd.productId ? await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, preOrd.productId) : null;
  const preStockDocId = preOrd.reservedStockDocId ?? (preProd?.saleType === "ready_stock" ? await findStockDocIdForOrderReservation(db, params.orderId) : undefined);
  const txResult = await db.transaction(async (tx) => {
    const ord = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
    if (!ord) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
    const isLateClosedRecovery = ord.status === "closed";
    if (!(await tx.atomicUpdate<OrderDoc>(COLLECTIONS.ORDERS, ord._id, (cur) => cur.status === "unpaid" || cur.status === "closed", (cur) => ({ ...cur, status: "paid", paidAt: now, updatedAt: now }))).updated) {
      const existingByDet = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
      return existingByDet ? { packageId: existingByDet._id, alreadyProcessed: true } : null;
    }
    const payDoc = await tx.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
    if (payDoc && (payDoc.status === "init" || payDoc.status === "closed")) {
      await tx.put<PaymentDoc>(COLLECTIONS.PAYMENTS, { ...payDoc, wxTransactionId: params.wxTransactionId, status: "paid", paidAt: now, rawNotifyAt: now });
    }
    await postLedgerPair(tx, { _id: ledgerKeyPay(ord._id), eventType: "mp_pay", bizId: ord._id, legalEntityId: ord.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, creditAccount: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, amountFen: ord.totalPaidFen, memo: `小程序订单 ${ord._id} 微信支付收款`, createdAt: now });
    const [style, prod, addr] = await Promise.all([
      tx.get<StyleDoc>(COLLECTIONS.STYLES, ord.skuCode),
      ord.productId ? tx.get<ProductDoc>(COLLECTIONS.PRODUCTS, ord.productId) : Promise.resolve(null),
      ord.receiverAddrId ? tx.get<AddressDoc>(COLLECTIONS.ADDRESSES, ord.receiverAddrId) : Promise.resolve(null),
    ]);
    if (!style) throw new AppError(ERROR_CODES.NOT_FOUND, `款式主数据不存在：${ord.skuCode}`);
    let pkgStatus: OrderPackageDoc["status"] = "waiting_dispatch", isReadyStockReuse = false, boundStockDocId: string | undefined;
    let manualHoldReason: "ready_stock_expired_after_pay" | "late_pay_after_close" | undefined;
    if (isLateClosedRecovery) { pkgStatus = "manual_hold"; boundStockDocId = preStockDocId; manualHoldReason = "late_pay_after_close"; }
    else if (prod?.saleType === "ready_stock" || Boolean(ord.reservedStockDocId)) {
      const commitRes = await commitPaidStockReservationStrict(tx, { orderId: ord._id, packageId: deterministicPkgId, stockDocId: preStockDocId, qty: ord.qty, nowUtcMs: now });
      if (commitRes.status === "committed" || commitRes.status === "reclaimed") { isReadyStockReuse = true; boundStockDocId = commitRes.stockDocId; }
      else { pkgStatus = "manual_hold"; boundStockDocId = preStockDocId; manualHoldReason = "ready_stock_expired_after_pay"; }
    }
    if (!(await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId))) {
      await tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
        _id: deterministicPkgId, channel: "mp_wechat", ...(ord.legalEntityId ? { legalEntityId: ord.legalEntityId } : {}), poolTarget: "mp",
        orderIds: [ord._id], externalOrderIds: [], buyerUserId: ord.buyerUserId, buyerProvince: addr?.province ?? "", buyerCity: addr?.city ?? "",
        itemsSnapshot: [buildPackageItemSnapshot(style, ord.qty, prod?.saleType ?? "made_to_order")], totalMin: style.standardMin * ord.qty,
        status: pkgStatus, isReadyStockReuse, ...(boundStockDocId ? { reservedStockDocId: boundStockDocId } : {}),
        attemptCount: 0, reviewMode: "required", dispatchableAt: now, dueAt: now + 5 * DAY_MS, version: 1, updatedAt: now,
      });
    }
    if (manualHoldReason) {
      const alertId = manualHoldReason === "late_pay_after_close" ? `ntf_late_pay_${deterministicPkgId}` : `ntf_stock_expired_${deterministicPkgId}`;
      if (!(await tx.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertId))) {
        await tx.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: alertId, userId: "admin", channel: "system_alert", scene: manualHoldReason, skuCode: ord.skuCode, status: "queued", payload: { orderId: ord._id, packageId: deterministicPkgId, reservedStockDocId: preStockDocId }, createdAt: now, updatedAt: now });
      }
    }
    return { packageId: deterministicPkgId, alreadyProcessed: false, ...(manualHoldReason ? { manualHoldReason } : {}) };
  });
  if (txResult?.manualHoldReason) {
    const reasonText = txResult.manualHoldReason === "late_pay_after_close" ? "超时关单后晚到支付" : "现货锁过期后晚到支付";
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_mp_pay_hold_${txResult.packageId}`, userId: preOrd.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: txResult.packageId, nowUtcMs: now, alertSeverity: "critical",
      content: `小程序订单 ${params.orderId}（包裹 ${txResult.packageId}）触发${reasonText}，已自动转人工挂起（manual_hold），请运营核实履约或退款`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_mp_pay_hold_${txResult.packageId}`, scene: txResult.manualHoldReason, nowUtcMs: now,
      payload: { orderId: params.orderId, packageId: txResult.packageId, reason: txResult.manualHoldReason },
    });
  }
  return txResult ?? findExistingMpPackageOrThrow(db, params.orderId, deterministicPkgId);
}
export const sweepExpiredUnpaidOrders = (db: DbAdapter, nowUtcMs: number = Date.now(), opts: SweepExpiredUnpaidOrdersOptions = {}) =>
  sweepExpiredUnpaidOrdersCore(db, nowUtcMs, { ...opts, healPaidOrder: opts.healPaidOrder ?? ((p) => handleWxPaySuccessWebhook(db, { orderId: p.orderId, wxTransactionId: p.wxTransactionId, nowUtcMs: p.nowUtcMs })) });
export async function requestMpBuyerRefund(
  db: DbAdapter, params: { orderId: string; buyerUserId: string; reason: string; trigger?: RefundDoc["trigger"]; paymentPort?: Pick<PaymentPort, "initiateRefund">; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
  if (!ord || ord.buyerUserId !== params.buyerUserId) throw new AppError(ERROR_CODES.FORBIDDEN, "订单不存在或无权操作");
  if (ord.status === "refunded") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成退款，请勿重复申请");
  if (ord.status !== "paid" && ord.status !== "fulfilled") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "当前订单未支付，不可发起退款");
  const [pkgs, existingRefunds] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { orderIds: ord._id }, undefined, { limit: 1 }),
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: ord._id }),
  ]);
  const pkg = pkgs[0];
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到关联履约包裹");
  if (pkg.status === "settled_ready" || pkg.status === "settled" || (pkg.status === "signed" && pkg.settleEligibleAt !== undefined && now >= pkg.settleEligibleAt)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "该包裹已超签收后7天售后期并进入工价结算，请提交售后工单联系人工处理");
  }
  if (params.trigger === "buyer_return_7d" && pkg.settleEligibleAt !== undefined && now >= pkg.settleEligibleAt) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "已超过签收后 7 天无理由退货窗口");
  if (existingRefunds.some((r) => r.status === "pending_review" || r.status === "refunding" || r.status === "succeeded")) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中或已完成的退款单");
  const rId = refundId(ord._id, existingRefunds.length + 1);
  if (pkg.status === "waiting_dispatch" || pkg.status === "offered" || (pkg.status === "manual_hold" && !pkg.assignedWeaverId)) {
    const claimedRef = await db.transaction(async (tx) => {
      await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "cancelled_full", { assignedWeaverId: undefined, aftersaleState: "resolved" }, now, "包裹状态已变化（可能已被手艺人接单），请刷新后走开工后售后流程");
      if (pkg.status === "offered" && pkg.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, pkg._id, now, pkg.attemptCount);
      const initRefDoc: RefundDoc = { _id: rId, orderId: ord._id, packageId: pkg._id, channel: "mp_wechat", trigger: "buyer_pre_dispatch", autoApproved: true, amountFen: ord.totalPaidFen, weaverCraftPolicy: "none", status: "refunding", reason: params.reason, version: 1, createdAt: now };
      if (!(await tx.insert(COLLECTIONS.REFUNDS, initRefDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "退款单已存在");
      return initRefDoc;
    });
    const gwRes = await executeWxRefundWithRevert<{ wxRefundId?: string; status?: PaymentRefundStatus }>(db, claimedRef, now, async () => {
      await releaseStockReservationForOrderOrPackage(db, { orderIds: [ord._id], packageId: pkg._id, nowUtcMs: now });
      return params.paymentPort ? callWxInitiateRefund(db, params.paymentPort, { orderId: ord._id, outRefundNo: rId, refundFen: ord.totalPaidFen, totalFen: ord.totalPaidFen, reason: params.reason || "派单前买家秒退" }) : { status: "SUCCESS" as const };
    });
    if (gwRes.status !== "SUCCESS") return saveRefundingWxIdIfPresent(db, claimedRef, gwRes.wxRefundId);
    return db.transaction(async (tx) => {
      await markPackageOrdersRefundedTx(tx, [ord._id], now);
      await postLedgerPair(tx, { _id: `pre_ref:${rId}`, eventType: "quality_refund", bizId: rId, legalEntityId: ord.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: ord.totalPaidFen, memo: `派单前顾客自动秒退 ${ord._id}`, createdAt: now });
      return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, claimedRef, "succeeded", { wxRefundId: gwRes.wxRefundId, completedAt: now }, now, "退款单状态竞争冲突");
    });
  }
  const inferredTrigger: RefundDoc["trigger"] = params.trigger ?? (IN_MAKING_STATUSES.includes(pkg.status) || pkg.status === "manual_hold" ? "buyer_in_making" : pkg.status === "shipped" ? "logistics_loss" : "quality_defect");
  assertRefundTriggerAllowed(inferredTrigger, pkg.status);
  if (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, rId)) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中的退款单，请勿重复提交");
  }
  if (inferredTrigger === "buyer_in_making" && (pkg.status === "ready_to_ship" || pkg.status === "manual_hold")) {
    await cancelScheduledMpPickupForRefund(db, pkg, params.logisticsPort, now);
  }
  const refDoc: RefundDoc = {
    _id: rId, orderId: ord._id, packageId: pkg._id, channel: "mp_wechat", trigger: inferredTrigger, autoApproved: false, amountFen: ord.totalPaidFen,
    weaverCraftPolicy: inferredTrigger === "buyer_in_making" ? "keep_as_stock" : inferredTrigger === "logistics_loss" ? "keep_paid" : "forfeit_craft_only",
    status: "pending_review", reason: params.reason, version: 1, createdAt: now,
  };
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    const effTrigger: RefundDoc["trigger"] = params.trigger ?? (IN_MAKING_STATUSES.includes(freshPkg.status) || freshPkg.status === "manual_hold" ? "buyer_in_making" : freshPkg.status === "shipped" ? "logistics_loss" : "quality_defect");
    assertRefundTriggerAllowed(effTrigger, freshPkg.status);
    const txRefDoc: RefundDoc = effTrigger === refDoc.trigger ? refDoc : {
      ...refDoc,
      trigger: effTrigger,
      weaverCraftPolicy: effTrigger === "buyer_in_making" ? "keep_as_stock" : effTrigger === "logistics_loss" ? "keep_paid" : "forfeit_craft_only",
    };
    if (!(await tx.insert(COLLECTIONS.REFUNDS, txRefDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中的退款单，请勿重复提交");
    if (IN_MAKING_STATUSES.includes(freshPkg.status) || freshPkg.status === "manual_hold" || freshPkg.status === "shipped" || freshPkg.status === "signed") {
      const nextAftersaleState: NonNullable<OrderPackageDoc["aftersaleState"]> =
        freshPkg.status === "signed" ? "signed_return_pending" : freshPkg.status === "shipped" ? "in_transit_intercept" : "pending_review";
      const note = params.reason?.trim() || (freshPkg.status === "signed" ? "小程序买家签收后发起退货/售后申请，7 天自动结算已冻结" : freshPkg.status === "shipped" ? "小程序买家在途发起退款申请，已升级在途拦截" : "小程序买家发起退款申请，已冻结封袋与揽收待审核");
      const upd = await tx.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, freshPkg._id, (cur) => cur.version === freshPkg.version && cur.status === freshPkg.status, (cur) => {
        const afterPatch = buildNormalizedPackageAftersalePatch({
          pkg: cur,
          mutateMap: (m) => { m[ord._id] = "pending_review"; },
          forcedState: nextAftersaleState,
          now,
          note,
        });
        return { ...cur, ...afterPatch, version: cur.version + 1, updatedAt: now };
      });
      if (!upd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态并发变更，请重试提交退款");
    }
  });
  if (pkg.status === "making" && pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  await ensureIdempotentAlertTicket(db, { _id: `tkt_mp_refund_req_${rId}`, userId: params.buyerUserId, role: "buyer", type: "after_sale", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `小程序买家申请退款（退款单 ${rId}，订单 ${ord._id}，包裹 ${pkg._id} 状态 ${pkg.status}）：${params.reason || "未填写原因"}，请尽快审核处理` });
  await emitAdminSystemAlert(db, { alertId: `alert_mp_refund_req_${rId}`, scene: "mp_buyer_refund_requested", nowUtcMs: now, payload: { refundId: rId, orderId: ord._id, packageId: pkg._id, pkgStatus: pkg.status, trigger: inferredTrigger } });
  return refDoc;
}
export async function resolvePendingRefundByAdmin(
  db: DbAdapter,
  params: { refundId: string; adminUserId: string; approve: boolean; paymentPort?: Pick<PaymentPort, "initiateRefund" | "queryRefund">; logisticsPort?: LogisticsPort; confirmedFromWebhook?: boolean; wxRefundIdHint?: string; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now(), ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  const isRetryFromFailed = ref?.status === "failed", isRecoverFromRefunding = ref?.status === "refunding";
  if (!ref || (ref.status !== "pending_review" && !isRetryFromFailed && !isRecoverFromRefunding)) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单不在待审核或待重试状态");
  if (!params.approve) {
    if (isRetryFromFailed || isRecoverFromRefunding) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已触发打款的退款单不可驳回，请重试或核销退款");
    const otherOpenRefsForPkg = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { packageId: ref.packageId }, (r) => r._id !== ref._id && (r.status === "pending_review" || r.status === "refunding"));
    const otherOpenOrderIds = new Set(otherOpenRefsForPkg.map((r) => r.orderId));
    return db.transaction(async (tx) => {
      const rejected = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, ref, "rejected", { operatorId: params.adminUserId, completedAt: now }, now, "退款单状态竞争冲突");
      if (!otherOpenOrderIds.has(ref.orderId)) {
        const pkgUpd = await tx.atomicUpdate<OrderPackageDoc>(
          COLLECTIONS.ORDER_PACKAGES, ref.packageId,
          (cur) => cur.aftersaleState === "pending_review" || cur.aftersaleState === "in_transit_intercept" || cur.aftersaleState === "signed_return_pending",
          (cur) => ({ ...cur, ...buildNormalizedPackageAftersalePatch({ pkg: cur, mutateMap: (m) => { for (const openOid of otherOpenOrderIds) m[openOid] = "pending_review"; delete m[ref.orderId]; }, now, note: `退款单 ${ref._id} 已被驳回，恢复正常履约` }), version: cur.version + 1, updatedAt: now }),
        );
        if (!pkgUpd.updated && pkgUpd.doc?.aftersaleState && pkgUpd.doc.aftersaleState !== "resolved") throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹售后状态并发变更，请重试");
      }
      return rejected;
    });
  }
  if (ref.trigger === "pilot_deposit") {
    const depPayId = ref._id.startsWith("REF_DEP_") ? ref._id.slice("REF_DEP_".length) : paymentId(ref.orderId);
    const depPay = (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, depPayId)) ?? (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ref.orderId)));
    let tr1DepDoc: RefundDoc = ref;
    if (!isRecoverFromRefunding) {
      tr1DepDoc = await mustTransitionDoc(db, COLLECTIONS.REFUNDS, ref, "refunding", { operatorId: params.adminUserId }, now, "保证金退款单状态竞争冲突");
    }
    let depWxRefundId: string | undefined = params.wxRefundIdHint ?? tr1DepDoc.wxRefundId;
    if (!((isRecoverFromRefunding || isRetryFromFailed) && params.confirmedFromWebhook) && params.paymentPort) {
      const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1DepDoc, now, async () => {
        if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
          let q: Awaited<ReturnType<NonNullable<PaymentPort["queryRefund"]>>>;
          try {
            q = await params.paymentPort!.queryRefund({ mchId: depPay?.mchId ?? "MCH_DEFAULT", outRefundNo: ref._id });
          } catch (qErr: unknown) {
            throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `查询微信保证金退款失败：${qErr instanceof Error ? qErr.message : String(qErr)}`, { parseError: true });
          }
          if (q.status === "SUCCESS") return { wxRefundId: q.wxRefundId ?? q.refundId ?? depWxRefundId };
          if (q.status === "PROCESSING") return { wxRefundId: q.wxRefundId ?? q.refundId ?? depWxRefundId, stillProcessing: true };
          if (q.status === "ABNORMAL" || q.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信保证金退款查询返回异常状态：${q.status}`, { status: q.status, definitiveFailure: true });
        }
        const initRes = await callWxInitiateRefund(db, params.paymentPort!, { orderId: ref.orderId, outRefundNo: ref._id, refundFen: asPositiveFen(ref.amountFen), totalFen: depPay ? depPay.amountFen : asPositiveFen(ref.amountFen), reason: ref.reason || "历史试跑期保证金退还", paymentDoc: depPay });
        return { wxRefundId: initRes.wxRefundId ?? depWxRefundId, ...(initRes.status !== "SUCCESS" ? { stillProcessing: true } : {}) };
      });
      if (gwOut.stillProcessing) return saveRefundingWxIdIfPresent(db, tr1DepDoc, gwOut.wxRefundId);
      depWxRefundId = gwOut.wxRefundId;
    }
    return db.transaction(async (tx) => {
      const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, tr1DepDoc._id);
      if (!curRef) throw new AppError(ERROR_CODES.NOT_FOUND, `退款单不存在：${tr1DepDoc._id}`);
      if (curRef.status === "succeeded") return curRef;
      const weaverId = depPay?.buyerUserId ?? ref.operatorId ?? "";
      if (weaverId && depPay) {
        const res = await refundWeaverDeposit(tx, weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, now, `deposit_out:${depPay._id}`);
        const payUpd = await tx.atomicUpdate<PaymentDoc>(COLLECTIONS.PAYMENTS, depPay._id, (p) => p.status === "paid", (p) => ({ ...p, status: "closed" }));
        if (!payUpd.updated && payUpd.doc?.status === "paid") throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金支付单状态并发变更");
        if (res.posted && ref.packageId) {
          const fUpd = await tx.atomicUpdate<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, ref.packageId, () => true, (f) => ({ ...f, depositStatus: "refunded", version: f.version + 1, updatedAt: now }));
          if (!fUpd.updated && fUpd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "漏斗保证金状态并发变更");
        }
      }
      return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { wxRefundId: depWxRefundId, completedAt: now }, now, "保证金退款单状态竞争冲突");
    });
  }
  const [ord, pkg] = await Promise.all([db.get<OrderDoc>(COLLECTIONS.ORDERS, ref.orderId), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId)]);
  if (ord?.status === "refunded" && !isRecoverFromRefunding && !isRetryFromFailed) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "关联订单已退款");
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
  const amt = asPositiveFen(ref.amountFen), isFreshApproval = !isRetryFromFailed && !isRecoverFromRefunding;
  if (isFreshApproval) assertRefundTriggerAllowed(ref.trigger, pkg.status);
  const [pkgReviews, existingShipPre, styleMap] = ref.trigger === "buyer_in_making"
    ? await Promise.all([
        db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc" }),
        db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
        getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, pkg.itemsSnapshot.map((i) => i.skuCode)),
      ])
    : [[] as PhotoReviewDoc[], null as ShipmentDoc | null, new Map<string, StyleDoc>()];
  const openQcReviewIds = pkgReviews.filter((r) => r.status === "pending" || r.status === "needs_admin").map((r) => r._id);
  const hadApprovedQcReview = pkgReviews.some((r) => r.status === "approved" || r.status === "archived_skip");
  let cancelledPickupTaskId: string | undefined;
  if (isFreshApproval && ref.trigger === "buyer_in_making" && existingShipPre) {
    if (existingShipPre.status === "in_transit" || existingShipPre.status === "signed") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹已被快递员揽收发出，禁止按未发货退单处理，请改走拦截或退货流程");
    if (existingShipPre.status === "pickup_scheduled" && existingShipPre.kuaidi100TaskId && params.logisticsPort) {
      try {
        await params.logisticsPort.cancelPickup(existingShipPre.kuaidi100TaskId, "buyer_refund_cancelled", existingShipPre.kuaidi100OrderId, "platform_prepaid");
        cancelledPickupTaskId = existingShipPre.kuaidi100TaskId;
      } catch (err: unknown) { if (err instanceof AppError) throw err; throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `取消快递上门取件失败，已中止退款与余货回库以防重复发货：${err instanceof Error ? err.message : String(err)}`); }
    }
  }
  let tr1Doc: RefundDoc = ref, prevPkgStatus: OrderPackageDoc["status"] = pkg.status;
  if (!isRecoverFromRefunding) {
    let phase1: { doc: RefundDoc; prevStatus: OrderPackageDoc["status"] } | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        phase1 = await db.transaction(async (tx) => {
          const freshRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, ref._id);
          if (!freshRef || (freshRef.status !== "pending_review" && freshRef.status !== "failed")) {
            throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
          }
          let localPrevStatus: OrderPackageDoc["status"] = pkg.status;
          if (isFreshApproval) {
            const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
            if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
            localPrevStatus = freshPkg.status;
            assertRefundTriggerAllowed(ref.trigger, freshPkg.status);
            if (cancelledPickupTaskId) {
              const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(freshPkg._id));
              if (freshShip && (freshShip.status === "in_transit" || freshShip.status === "signed")) {
                throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹已被快递员揽收发出，禁止按未发货退单处理，请改走拦截或退货流程");
              }
              if (freshShip?.kuaidi100TaskId && freshShip.kuaidi100TaskId !== cancelledPickupTaskId) {
                throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹运单任务已更新，请刷新重试");
              }
            }
            const rule = REFUND_TRIGGER_RULES[ref.trigger as Exclude<RefundDoc["trigger"], "buyer_pre_dispatch" | "pilot_deposit">];
            const qcPassedInTx = freshPkg.status === "awaiting_seal" || freshPkg.status === "ready_to_ship" || freshPkg.isReadyStockReuse || (freshPkg.status === "manual_hold" && Boolean(freshPkg.bagQrCode || existingShipPre || hadApprovedQcReview));
            const hasRestockable = ref.trigger === "buyer_in_making" && freshPkg.itemsSnapshot.some((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
            const needsPendingStockQc = ref.trigger === "buyer_in_making" && !qcPassedInTx && hasRestockable && Boolean(freshPkg.assignedWeaverId) && freshRef.weaverCraftPolicy === "keep_as_stock";
            await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, rule.toStatus, ref.trigger === "buyer_in_making" ? { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved", ...(needsPendingStockQc ? { pendingStockQcAt: now } : {}) } : { aftersaleState: "resolved" }, now, "包裹状态竞争冲突");
            if (ref.trigger === "logistics_loss") await transitionShipmentIfAllowedTx(tx, freshPkg._id, "lost_or_damaged", now);
            else if (ref.trigger === "in_transit_intercept") await transitionShipmentIfAllowedTx(tx, freshPkg._id, "cancelled", now);
            else if (ref.trigger === "buyer_in_making") {
              await cancelPackageShipmentAndStickerTx(tx, freshPkg, now);
              await closeOpenQcReviewsTx(tx, openQcReviewIds, { decidedBy: params.adminUserId, rejectReason: "买家退款取消订单", nowUtcMs: now });
            }
          }
          return { doc: await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, freshRef, "refunding", { operatorId: params.adminUserId }, now, "退款单状态竞争冲突"), prevStatus: localPrevStatus };
        });
        break;
      } catch (err: unknown) {
        if (cancelledPickupTaskId && err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue;
        throw err;
      }
    }
    if (!phase1) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
    tr1Doc = phase1.doc; prevPkgStatus = phase1.prevStatus;
  }
  if (ref.trigger === "buyer_pre_dispatch") await releaseStockReservationForOrderOrPackage(db, { orderIds: [ref.orderId], packageId: ref.packageId, nowUtcMs: now });
  let wxRefundId: string | undefined = params.wxRefundIdHint ?? tr1Doc.wxRefundId;
  if (!((isRecoverFromRefunding || isRetryFromFailed) && params.confirmedFromWebhook) && params.paymentPort && ord) {
    const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1Doc, now, async () => {
      if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
        const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
        let q: Awaited<ReturnType<NonNullable<PaymentPort["queryRefund"]>>>;
        try {
          q = await params.paymentPort!.queryRefund({ mchId: payDoc?.mchId ?? "MCH_DEFAULT", outRefundNo: ref._id });
        } catch (qErr: unknown) {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `查询微信退款状态失败：${qErr instanceof Error ? qErr.message : String(qErr)}`, { parseError: true });
        }
        if (q.status === "SUCCESS") return { wxRefundId: q.wxRefundId ?? q.refundId ?? wxRefundId };
        if (q.status === "PROCESSING") return { wxRefundId: q.wxRefundId ?? q.refundId ?? wxRefundId, stillProcessing: true };
        if (q.status === "ABNORMAL" || q.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信退款查询返回异常状态：${q.status}`, { status: q.status, definitiveFailure: true });
      }
      const initRes = await callWxInitiateRefund(db, params.paymentPort!, { orderId: ord._id, outRefundNo: ref._id, refundFen: amt, totalFen: ord.totalPaidFen, reason: ref.reason || ref.trigger });
      return { wxRefundId: initRes.wxRefundId ?? wxRefundId, ...(initRes.status !== "SUCCESS" ? { stillProcessing: true } : {}) };
    });
    if (gwOut.stillProcessing) return saveRefundingWxIdIfPresent(db, tr1Doc, gwOut.wxRefundId);
    wxRefundId = gwOut.wxRefundId;
  }
  const qcPassedForStock = isFreshApproval
    ? prevPkgStatus === "awaiting_seal" || prevPkgStatus === "ready_to_ship" || pkg.isReadyStockReuse || (prevPkgStatus === "manual_hold" && Boolean(pkg.bagQrCode || existingShipPre || hadApprovedQcReview))
    : Boolean(pkg.isReadyStockReuse || pkg.bagQrCode || existingShipPre || hadApprovedQcReview);
  const lossLedgerId = ref._id === `ref_loss_${pkg._id}` ? ledgerKeyLossComp(pkg._id) : `${ledgerKeyLossComp(pkg._id)}:${ref._id}`;
  const ledgerSpec = ({
    buyer_pre_dispatch: { _id: `pre_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: `派单前顾客自动秒退重试完成 ${ref.orderId}` },
    quality_defect: { _id: ledgerKeyQualityRefund(ref._id), eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "质量瑕疵全额退买家（不结该单工价，不倒扣织女其他应得）" },
    logistics_loss: { _id: lossLedgerId, eventType: "loss_comp", bizId: pkg._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "快递丢损平台兜底赔买家（照常给织女结全量工价）" },
    buyer_in_making: { _id: `cancel_made_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "开工后买家取消退款，已审固定款转入余货专区" },
    buyer_return_7d: { _id: `ret7d_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "签收7天无理由退货退款（寄回运营收件点验收，不计入织女居家现货）" },
    in_transit_intercept: { _id: `intercept_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "在途包裹拦截退回退款" },
  } as const)[ref.trigger];
  const completedRef = await db.transaction(async (tx) => {
    if (ref.trigger === "buyer_in_making" && qcPassedForStock) await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
    await postLedgerPair(tx, { _id: ledgerSpec._id, eventType: ledgerSpec.eventType, bizId: ledgerSpec.bizId, legalEntityId: pkg.legalEntityId, debitAccount: ledgerSpec.debit, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: amt, memo: ledgerSpec.memo, createdAt: now });
    if (ref.trigger === "quality_defect" && pkg.assignedWeaverId) {
      const crUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => ({ ...u, creditScore: Math.max(0, Math.min(105, (u.creditScore ?? 100) - 15)), updatedAt: now }));
      if (!crUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "reviewRefund.weaverMissing", weaverId: pkg.assignedWeaverId }));
    } else if (ref.trigger === "logistics_loss") await accrueLostPackageForWeaverTx(tx, pkg, now);
    if (ord) await markPackageOrdersRefundedTx(tx, [ord._id], now);
    return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, tr1Doc, "succeeded", {
      wxRefundId, completedAt: now, ...(ref.trigger === "logistics_loss" ? { courierClaimStatus: "pending" as const } : {}), ...(ref.trigger === "buyer_return_7d" ? { returnStationStatus: "received_at_station" as const } : {}),
    }, now, "退款单状态竞争冲突");
  });
  if (ref.trigger === "buyer_in_making" && pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return completedRef;
}
export async function reconcileStuckRefundingDocs(
  db: DbAdapter,
  paymentPort: Pick<PaymentPort, "initiateRefund" | "queryRefund">,
  nowUtcMs: number = Date.now(),
  opts: { minAgeMs?: number; limit?: number; logisticsPort?: LogisticsPort; excludeIds?: ReadonlySet<string>; maxDurationMs?: number } = {},
): Promise<{ checked: number; completed: number; failed: number; stillProcessing: number; errors: Array<{ refundId: string; error: string }>; processedIds: string[] }> {
  const limit = Math.max(1, Math.trunc(opts.limit ?? 50));
  const stuck = await db.findWhere<RefundDoc>(
    COLLECTIONS.REFUNDS,
    { status: "refunding", createdAt: { $lte: nowUtcMs - (opts.minAgeMs ?? 5 * MINUTE_MS) } },
    opts.excludeIds?.size ? (r) => !opts.excludeIds!.has(r._id) : undefined,
    { orderBy: { field: "createdAt", direction: "asc" }, limit },
  );
  const deadline = opts.maxDurationMs ? Date.now() + Math.max(500, opts.maxDurationMs) : undefined;
  let completed = 0, failed = 0, stillProcessing = 0;
  const errors: Array<{ refundId: string; error: string }> = [];
  const processedIds: string[] = [];
  for (const ref of stuck) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    processedIds.push(ref._id);
    try {
      const res = await resolvePendingRefundByAdmin(db, { refundId: ref._id, adminUserId: "system_refund_reconciler", approve: true, paymentPort, logisticsPort: opts.logisticsPort, nowUtcMs });
      if (res.status === "succeeded") completed++; else if (res.status === "refunding") stillProcessing++; else failed++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ refundId: ref._id, error: msg });
      const curRef = (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, ref._id)) ?? ref;
      if (curRef.status === "failed") {
        failed++;
        await raiseRefundFailedAlert(db, curRef, msg, nowUtcMs);
      } else {
        stillProcessing++;
        await ensureIdempotentAlertTicket(db, {
          _id: `tkt_wx_refund_reconcile_${ref._id}`,
          userId: curRef.operatorId ?? "admin",
          role: curRef.trigger === "pilot_deposit" ? "weaver" : "buyer",
          type: "after_sale",
          relatedId: curRef.packageId,
          nowUtcMs,
          alertSeverity: "critical",
          content: `微信退款单 ${ref._id}（订单 ${curRef.orderId}）巡检核销异常：${msg}，当前仍停留在 ${curRef.status}，请核实微信支付退款状态`,
        });
        await emitAdminSystemAlert(db, {
          alertId: `alert_wx_refund_reconcile_${ref._id}`,
          scene: "wx_refund_reconcile_error",
          nowUtcMs,
          payload: { refundId: ref._id, orderId: curRef.orderId, packageId: curRef.packageId, status: curRef.status, error: msg },
        });
      }
      await recordDeadLetter(db, {
        service: "wxpay",
        operation: "reconcile_stuck_refund",
        targetId: ref._id,
        errorMessage: msg,
        payload: { orderId: ref.orderId, packageId: ref.packageId, status: curRef.status },
        nowUtcMs,
      });
    }
  }
  return { checked: processedIds.length, completed, failed, stillProcessing, errors, processedIds };
}
export async function recordDouyinReturnAtStation(
  db: DbAdapter, params: { packageId: string; adminUserId: string; advanceRatioBp?: number; advanceFen?: number; reason?: string; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; advanceFen: Fen; remainingBalanceFen: Fen; yarnAccrualFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { douyinOnlyMsg: "仅抖店渠道包裹适用退货站点二段结款登记", statuses: ["signed", "shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `当前包裹状态 (${s}) 不可登记退回平台退货站点`, requireWeaver: true });
  const isCancelledIntercept = pkg.status === "cancelled_made" || pkg.status === "cancelled_full";
  if (isCancelledIntercept && pkg.aftersaleState !== "in_transit_intercept" && pkg.aftersaleState !== "signed_return_pending") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不可登记退回平台退货站点`);
  }
  const { primaryOrderId, orderMap, orderPaidTotalFen, rId } = await loadPkgRefundContext(db, pkg);
  const refundedOrderIds = await selectReturnedPackageOrderIds(db, pkg, orderMap);
  const part = partitionPackageForPartialReturn(pkg, refundedOrderIds, orderMap);
  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn({ itemsSnapshot: part.returnedItems }), safeCraftTotal = asPositiveFen(craftTotal);
  let advanceFen: Fen;
  if (params.advanceFen !== undefined) {
    advanceFen = asPositiveFen(params.advanceFen);
    if (advanceFen > safeCraftTotal) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货首期先付金额不得超过该包纯工价总额");
  } else {
    let ratioBp = params.advanceRatioBp;
    if (ratioBp === undefined) {
      const rawCfgBp = readConfigValue<unknown>(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "settlementPolicy"), "douyinReturnAdvanceBp", undefined);
      ratioBp = typeof rawCfgBp === "number" && Number.isInteger(rawCfgBp) && rawCfgBp >= 1 && rawCfgBp <= 10000 ? rawCfgBp : DEFAULT_DOUYIN_RETURN_ADVANCE_BP;
    }
    if (!Number.isInteger(ratioBp) || ratioBp < 1 || ratioBp > 10000) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "advanceRatioBp 须为 1-10000 之间的整数万分比");
    advanceFen = asPositiveFen(Math.max(1, Math.min(safeCraftTotal, Math.floor((safeCraftTotal * ratioBp) / 10000))));
  }
  const remainingBalanceFen = subFen(safeCraftTotal, advanceFen), weaverId = pkg.assignedWeaverId!;
  const effectivePaidTotal = part.isSplit ? part.returnedPaidTotalFen : orderPaidTotalFen;
  const refOrderId = part.isSplit ? (part.returnedOrderIds[0] ?? primaryOrderId) : primaryOrderId;
  let refDoc: RefundDoc = {
    _id: rId, orderId: refOrderId, packageId: pkg._id, channel: "douyin_online", trigger: "buyer_return_7d", autoApproved: false,
    amountFen: effectivePaidTotal > 0 ? effectivePaidTotal : safeCraftTotal, weaverCraftPolicy: "keep_paid", status: "succeeded", operatorId: params.adminUserId,
    reason: params.reason?.trim() || "抖店 7 天无理由退回平台退货站点", returnStationStatus: "received_at_station", returnAdvanceFen: advanceFen, returnBalanceFen: remainingBalanceFen, version: 1, createdAt: now, completedAt: now,
  };
  await db.transaction(async (tx) => {
    let targetPkgId = pkg._id;
    if (part.isSplit) {
      const splitPkg = await insertSplitCancelledPackageTx(tx, pkg, { orderIds: part.returnedOrderIds, externalOrderIds: part.returnedExternalIds, itemsSnapshot: part.returnedItems, totalMin: part.returnedMin, status: "returned", aftersaleNote: params.reason?.trim() || "合单部分退货拆分至平台退货站点并先付预付工价", now });
      targetPkgId = splitPkg._id;
      refDoc = { ...refDoc, packageId: targetPkgId };
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { ...CLEAR_AFTERSALE_PATCH, orderIds: part.survivingOrderIds, externalOrderIds: part.survivingExternalIds, itemsSnapshot: part.survivingItems, totalMin: part.survivingMin, aftersaleNote: `合单部分退货已拆分 ${part.returnedOrderIds.length} 单，留存单正常结算` }, now, "包裹状态已变更，退货登记冲突");
      for (const extId of part.returnedExternalIds) { const idxKey = externalOrderIndexId("douyin_online", extId), idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey); if (idx) await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: targetPkgId }); }
    } else if (isCancelledIntercept) {
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "并发在途退单已退回平台退货站点并先付预付工价" }, now, "包裹状态已变更，退货登记冲突");
      await transitionShipmentIfAllowedTx(tx, pkg._id, "cancelled", now);
    } else {
      await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "returned", { aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "已退回平台退货站点并先付预付工价" }, now, "包裹状态已变更，退货登记冲突");
      if (pkg.status === "shipped") await transitionShipmentIfAllowedTx(tx, pkg._id, "cancelled", now);
    }
    await markPackageOrdersRefundedTx(tx, refundedOrderIds, now);
    if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在退货单：${rId}`);
    const yarnAlreadyAccrued = yarnAccrualTotal > 0 && Boolean(await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn(pkg._id)));
    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: advanceFen, creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: advanceFen },
      ...(yarnAccrualTotal > 0 && !yarnAlreadyAccrued ? [{ accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnAccrualTotal, creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: yarnAccrualTotal }] : []),
    ];
    await postLedgerEntry(tx, { _id: ledgerKeyReturnAdvance(targetPkgId), eventType: "return_advance", bizId: targetPkgId, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}), payeeId: weaverId, lines, memo: yarnAlreadyAccrued ? `抖店7天退回平台站点 ${targetPkgId} 先付织女部分工价（线材池已于发货时计提）` : `抖店7天退回平台站点 ${targetPkgId} 先付织女部分工价与毛线额度`, createdAt: now });
  });
  return { refund: refDoc, advanceFen, remainingBalanceFen, yarnAccrualFen: yarnAccrualTotal };
}
export async function completeReturnStationResale(
  db: DbAdapter, params: { refundId: string; adminUserId: string; resaleOrderId: string; resalePriceFen?: number; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; paidBalanceFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now(), resaleOrderId = params.resaleOrderId.trim();
  if (!resaleOrderId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "重售补付尾款须提供新订单号 resaleOrderId");
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `退货记录不存在：${params.refundId}`);
  if (ref.trigger !== "buyer_return_7d" || ref.returnStationStatus !== "received_at_station") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `退货单当前状态 (${ref.returnStationStatus ?? "none"}) 不可执行重售补尾款`);
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
  if (!pkg || !pkg.assignedWeaverId) throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);
  const resalePriceFen = params.resalePriceFen !== undefined ? asNonNegativeFen(params.resalePriceFen) : undefined, balanceFen = ref.returnBalanceFen ? asNonNegativeFen(ref.returnBalanceFen) : ZERO_FEN;
  const updatedRef = await db.transaction(async (tx) => {
    const upd = await tx.atomicUpdate<RefundDoc>(COLLECTIONS.REFUNDS, ref._id, (cur) => cur.version === ref.version && cur.returnStationStatus === "received_at_station", (cur) => ({ ...cur, returnStationStatus: "resold", resaleOrderId, resalePriceFen, resoldAt: now, operatorId: params.adminUserId, version: cur.version + 1 }));
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点状态竞争冲突，请刷新重试");
    if (balanceFen > 0) {
      await postLedgerPair(tx, { _id: ledgerKeyReturnResaleBalance(pkg._id), eventType: "return_resale_balance", bizId: pkg._id, legalEntityId: pkg.legalEntityId, payeeId: pkg.assignedWeaverId!, debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: pkg.assignedWeaverId!, amountFen: balanceFen, memo: `退货站点二次售出 (${resaleOrderId}) 补付织女剩余工价尾款`, createdAt: now });
    }
    return upd.doc;
  });
  return { refund: updatedRef, paidBalanceFen: balanceFen };
}
export async function releaseAftersaleHold(
  db: DbAdapter,
  params: { packageId: string; adminUserId: string; reason?: string; resetScheduledWaybill?: boolean; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now(), prePkg = await loadPackageChecked(db, params.packageId);
  if (TERMINAL_PACKAGE_STATUSES.has(prePkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${prePkg.status})，不可解除售后冻结`);
  const openRefunds = await findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "orderId", prePkg.orderIds, { status: { $in: ["pending_review", "refunding"] } });
  if (openRefunds.length > 0) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹关联退款单 ${openRefunds[0]!._id} 尚在处理中 (${openRefunds[0]!.status})，请先审核/处理退款单后再解除冻结`);
  const preShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(prePkg._id));
  const shouldResetScheduledShip = Boolean(
    preShip && prePkg.aftersaleState === "cancel_pickup_pending" && preShip.status === "pickup_scheduled" && (
      params.resetScheduledWaybill === true ||
      !(prePkg.channel === "douyin_online" && preShip.fulfillMode === "douyin_online" && Boolean(preShip.trackingNo))
    ),
  );
  let cancelledTaskId: string | undefined;
  if (shouldResetScheduledShip && preShip?.kuaidi100TaskId && params.logisticsPort) {
    try {
      await params.logisticsPort.cancelPickup(preShip.kuaidi100TaskId, "release_aftersale_hold_reset", preShip.kuaidi100OrderId, "platform_prepaid");
      cancelledTaskId = preShip.kuaidi100TaskId;
    } catch (err: unknown) {
      if (err instanceof AppError) throw err;
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `取消原快递上门取件失败，已中止重置运单以防双单：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
        if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
        if (!cancelledTaskId && pkg.version !== prePkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突，请刷新重试");
        if (TERMINAL_PACKAGE_STATUSES.has(pkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${pkg.status})，不可解除售后冻结`);
        const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
        if (cancelledTaskId && ship?.kuaidi100TaskId && ship.kuaidi100TaskId !== cancelledTaskId) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹运单任务已变更，请刷新重试");
        }
        let clearedBagPatch: { bagQrCode: undefined } | undefined;
        if (ship) {
          const canResetShip =
            pkg.aftersaleState === "cancel_pickup_pending" &&
            ship.status === "pickup_scheduled" &&
            (params.resetScheduledWaybill === true || !(pkg.channel === "douyin_online" && ship.fulfillMode === "douyin_online" && Boolean(ship.trackingNo)));
          if (canResetShip) {
            await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", { trackingNo: undefined, carrierCode: undefined, kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined, expectedPickupText: undefined, labelVerifiedAt: undefined, pickupSchedulingLockAt: undefined, ...(ship.trackingNo ? { voidedTrackingNos: [...new Set([...(ship.voidedTrackingNos ?? []), ship.trackingNo])] } : {}) }, now, "运单状态竞争冲突，请刷新重试");
          } else if (ship.status === "cancelled") clearedBagPatch = { bagQrCode: undefined };
        }
        const patch = { ...CLEAR_AFTERSALE_PATCH, pendingRiskHoldReason: undefined, aftersaleNote: params.reason?.trim() || `已由 ${params.adminUserId} 解除售后冻结`, ...clearedBagPatch };
        return ship?.status === "cancelled" && pkg.status === "ready_to_ship"
          ? mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", { ...patch, preHoldStatus: "awaiting_seal" as const }, now, "包裹状态竞争冲突，请刷新重试")
          : mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, patch, now, "包裹状态竞争冲突，请刷新重试");
      });
    } catch (err: unknown) {
      if (cancelledTaskId && err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue;
      throw err;
    }
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突，请刷新重试");
}
export async function confirmDouyinPickupCancelled(
  db: DbAdapter, params: { packageId: string; outcome: "cancelled" | "already_picked_up" | "cancel_failed"; adminUserId: string; reason?: string; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc; outcome: "cancelled" | "already_picked_up" | "cancel_failed" }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { douyinOnlyMsg: "仅抖店渠道包裹支持取消寄件收口（当前渠道：{ch}）" });
  if (params.outcome === "cancel_failed") {
    const updated = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id);
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      const isCancelledOrphanScheduled = (fresh.status === "cancelled_full" || fresh.status === "cancelled_made") && sh?.status === "pickup_scheduled";
      if (
        fresh.status === "shipped" ||
        fresh.status === "signed" ||
        fresh.status === "settled_ready" ||
        fresh.status === "settled" ||
        (!isCancelledOrphanScheduled && (fresh.aftersaleState === "resolved" || !fresh.aftersaleState))
      ) {
        return fresh;
      }
      if (fresh.aftersaleState === "in_transit_intercept" || fresh.aftersaleState === "signed_return_pending") {
        return fresh;
      }
      return mustCasPatchDoc(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        fresh,
        { aftersaleState: "cancel_pickup_pending", aftersaleNote: params.reason?.trim() || "自动取消抖店寄件单失败，请运营手动去抖店取消并提醒织女勿交快递员" },
        now,
        "包裹状态竞争冲突",
      );
    });
    return { package: updated, outcome: "cancel_failed" };
  }
  if (params.outcome === "already_picked_up") {
    let phantomStockShortage = 0;
    const updated = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id, {
        statuses: ["ready_to_ship", "manual_hold", "shipped", "signed", "cancelled_full", "cancelled_made"],
        statusErr: (s) => `包裹已流转至 ${s}，无法升格在途拦截`,
      });
      if (fresh.status === "signed") {
        if (fresh.aftersaleState === "signed_return_pending") return fresh;
        return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
          aftersaleState: "signed_return_pending", aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now,
          aftersaleNote: params.reason?.trim() || "取消寄件时发现包裹已被买家签收，已自动转入签收退货跟进",
        }, now, "包裹状态竞争冲突");
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      if (!sh || sh.status === "cancelled" || sh.status === "lost_or_damaged") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "运单缺失或已取消，不可按已揽收升格在途拦截");
      }
      if ((fresh.status === "cancelled_full" || fresh.status === "cancelled_made") && fresh.aftersaleState !== "cancel_pickup_pending" && sh.status !== "pickup_scheduled") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已流转至 ${fresh.status}，无法升格在途拦截`);
      }
      if (fresh.status === "shipped" && fresh.aftersaleState === "in_transit_intercept") throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹已升格为在途拦截");
      if (canTransition(SHIPMENT_STATUS_SPEC, sh.status, "in_transit")) {
        await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "in_transit", { pickedUpAt: sh.pickedUpAt ?? now }, now, "运单状态竞争冲突");
      }
      if (fresh.status === "cancelled_made" && fresh.assignedWeaverId) {
        const rev = await reverseCancelledPackageWeaverStock(tx, fresh, now);
        phantomStockShortage = rev.shortageQty;
      }
      const isCancelledPkg = fresh.status === "cancelled_full" || fresh.status === "cancelled_made";
      const hasFreeze = isCancelledPkg || hasActiveAftersaleFreeze(fresh);
      const patch = hasFreeze
        ? { aftersaleState: "in_transit_intercept" as const, aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now, aftersaleNote: params.reason?.trim() || "取消寄件时发现快递已揽收，已自动升格为在途拦截", shippedAt: fresh.shippedAt ?? now }
        : { shippedAt: fresh.shippedAt ?? now };
      const nextPkg = fresh.status === "ready_to_ship" || fresh.status === "manual_hold"
        ? await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "shipped", patch, now, "包裹状态竞争冲突")
        : await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, patch, now, "包裹状态竞争冲突");
      if ((fresh.status === "ready_to_ship" || fresh.status === "manual_hold") && nextPkg.assignedWeaverId) {
        const { yarnAccrualTotal } = sumPackageCraftAndYarn(nextPkg);
        if (yarnAccrualTotal > 0) {
          await accrueYarnOnShippedTx(tx, {
            packageId: nextPkg._id, weaverId: nextPkg.assignedWeaverId,
            legalEntityId: nextPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: nextPkg.isReadyStockReuse, nowUtcMs: now,
          });
        }
      }
      return nextPkg;
    });
    if (phantomStockShortage > 0) {
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_phantom_stock_${updated._id}`, userId: updated.assignedWeaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: updated._id, nowUtcMs: now, alertSeverity: "critical",
        content: `已取消包裹 ${updated._id} 实测已被快递揽走，但原回库现货已被占用（缺口 ${phantomStockShortage} 件），请运营立即核销现货库存防超卖`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_phantom_stock_${updated._id}`, scene: "phantom_stock_shortage", nowUtcMs: now,
        payload: { packageId: updated._id, weaverId: updated.assignedWeaverId, shortageQty: phantomStockShortage },
      });
    }
    return { package: updated, outcome: "already_picked_up" };
  }
  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
  const [orderMap, extIdxMap, styleMap] = await Promise.all([
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
    pkg.externalOrderIds.length > 0 ? getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, pkg.externalOrderIds.map((id) => externalOrderIndexId("douyin_online", id))) : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
    uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
  ]);
  const isRestockableItem = (it: PackageItemSnapshot) => isRestockablePackageItem(it, styleMap.get(it.skuCode));
  let splitManualHoldPkgId: string | undefined;
  const updated = await db.transaction(async (tx) => {
    const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["ready_to_ship", "manual_hold", "cancelled_full", "cancelled_made"], statusErr: (s) => `包裹状态已变为 ${s}，无法重复确认取消寄件` });
    const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
    if (fresh.status === "cancelled_full" || fresh.status === "cancelled_made") {
      if (fresh.aftersaleState !== "cancel_pickup_pending" && freshShip?.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status}，无法重复确认取消寄件`);
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
        aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "已取消包裹的抖店预约快递单已撤件收口",
      }, now, "包裹状态竞争冲突");
    }
    if (!hasActiveAftersaleFreeze(fresh)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹当前无进行中的售后冻结，禁止按退单取消收口");
    }
    if (!(fresh.confirmedRefundOrderIds?.length) && Boolean(fresh.pendingAftersaleOrderIds?.length)) {
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      const holdPatch = {
        bagQrCode: undefined,
        ...(fresh.status === "ready_to_ship" ? { preHoldStatus: "awaiting_seal" as const } : {}),
        aftersaleState: "pending_review" as const,
        aftersaleNote: params.reason?.trim() || "抖店预约快递单已撤件止损，当前仅存在待审核退款申请，保留包裹于人工挂起待退款终态确认",
      };
      return fresh.status === "manual_hold"
        ? mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, holdPatch, now, "包裹状态竞争冲突")
        : mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "manual_hold", holdPatch, now, "包裹状态竞争冲突");
    }
    const targetRefundIds = fresh.confirmedRefundOrderIds?.length ? fresh.confirmedRefundOrderIds : (fresh.aftersaleOrderIds ?? []);
    const aftersaleExtSet = new Set(targetRefundIds.map((s) => s.trim()).filter(Boolean));
    const refundedOrderIds: string[] = [], survivingOrderIds: string[] = [];
    for (const oid of fresh.orderIds) {
      const extId = orderMap.get(oid)?.externalOrderId?.trim(), idx = extId ? extIdxMap.get(externalOrderIndexId("douyin_online", extId)) : undefined;
      (aftersaleExtSet.size === 0 || (Boolean(extId) && (aftersaleExtSet.has(extId!) || Boolean(idx?.parentExternalOrderId && aftersaleExtSet.has(idx.parentExternalOrderId)))) ? refundedOrderIds : survivingOrderIds).push(oid);
    }
    if (aftersaleExtSet.size > 0 && refundedOrderIds.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "无法匹配本次确认退单对应的子订单，已中止取消收口以防误删正常订单");
    }
    if (refundedOrderIds.length > 0 && survivingOrderIds.length > 0) {
      const refundedOrderSet = new Set(refundedOrderIds), refundedExtIds: string[] = [], survivingExtIds: string[] = [];
      for (const extId of fresh.externalOrderIds) {
        const idx = extIdxMap.get(externalOrderIndexId("douyin_online", extId));
        ((idx && refundedOrderSet.has(idx.orderId)) || aftersaleExtSet.has(extId) || Boolean(idx?.parentExternalOrderId && aftersaleExtSet.has(idx.parentExternalOrderId)) ? refundedExtIds : survivingExtIds).push(extId);
      }
      let nextItems: PackageItemSnapshot[] = fresh.itemsSnapshot;
      const detachedItems: PackageItemSnapshot[] = [];
      for (const oid of refundedOrderIds) { const ord = orderMap.get(oid); if (ord) { const det = detachOrderFromItems(nextItems, ord.skuCode, ord.qty); nextItems = det.nextItems; detachedItems.push(...det.detachedItems); } }
      const survivingKeys = new Set([...survivingOrderIds, ...survivingExtIds]);
      const normalizedSurviving = buildNormalizedPackageAftersalePatch({
        pkg: fresh,
        mutateMap: (m) => {
          for (const k of Object.keys(m)) {
            if (m[k] === "confirmed" || !survivingKeys.has(k)) delete m[k];
          }
        },
        survivingKeys,
        now,
      });
      const survivingAftersalePatch = normalizedSurviving.aftersaleState
        ? {
            ...normalizedSurviving,
            aftersaleState: "pending_review" as const,
            confirmedRefundOrderIds: undefined,
            aftersaleNote: params.reason?.trim() || "合并包裹已拆出退单，留存子单仍有待审核退款（保留冻结）",
          }
        : {
            ...CLEAR_AFTERSALE_PATCH,
            aftersaleNote: params.reason?.trim() || "合并包裹部分订单已取消寄件并拆单退款，余单已转人工处理",
          };
      const survivingPatch = {
        orderIds: survivingOrderIds, externalOrderIds: survivingExtIds, itemsSnapshot: nextItems, totalMin: sumItemsMin(nextItems), bagQrCode: undefined,
        ...(fresh.status === "ready_to_ship" ? { preHoldStatus: "awaiting_seal" as const } : {}),
        ...survivingAftersalePatch,
      };
      const survivingPkg = fresh.status === "manual_hold"
        ? await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, survivingPatch, now, "包裹状态竞争冲突")
        : await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "manual_hold", survivingPatch, now, "包裹状态竞争冲突");
      splitManualHoldPkgId = survivingPkg._id;
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      const splitPkg = await insertSplitCancelledPackageTx(tx, fresh, {
        orderIds: refundedOrderIds, externalOrderIds: refundedExtIds, itemsSnapshot: detachedItems, totalMin: sumItemsMin(detachedItems), status: "cancelled_made",
        aftersaleNote: params.reason?.trim() || "抖店预约快递单已取消，拆出退款成品已转入织女现货余货池", now,
      });
      for (const extId of refundedExtIds) { const idx = extIdxMap.get(externalOrderIndexId("douyin_online", extId)); if (idx) await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkg._id }); }
      if (fresh.assignedWeaverId) await restockFilteredItemsTx(tx, splitPkg, isRestockableItem, now);
      await markPackageOrdersRefundedTx(tx, refundedOrderIds.filter((oid) => orderMap.has(oid)), now);
      return survivingPkg;
    }
    const moved = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "cancelled_made", {
      queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved", orderAftersaleMap: undefined, confirmedRefundOrderIds: undefined, pendingAftersaleOrderIds: undefined, aftersaleNote: params.reason?.trim() || "抖店预约快递单已取消，成品已转入织女现货余货池",
    }, now, "包裹状态竞争冲突");
    await cancelPackageShipmentAndStickerTx(tx, fresh, now);
    if (fresh.assignedWeaverId) await restockFilteredItemsTx(tx, moved, isRestockableItem, now);
    await markPackageOrdersRefundedTx(tx, fresh.orderIds.filter((oid) => orderMap.has(oid)), now);
    return moved;
  });
  if (splitManualHoldPkgId) {
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_dy_split_cancel_hold_${splitManualHoldPkgId}`, userId: pkg.assignedWeaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: splitManualHoldPkgId, nowUtcMs: now, alertSeverity: "critical",
      content: `合并包裹 ${splitManualHoldPkgId} 部分子单已取消寄件并拆出退款，剩余未退商品已置为 manual_hold 并作废原封袋码，请通知织女拆袋重新贴码后放行`,
    });
  }
  if (pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return { package: updated, outcome: "cancelled" };
}
export async function resolveInTransitReturn(
  db: DbAdapter,
  params: { packageId: string; outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return"; adminUserId: string; interceptFeeFen?: number; returnTrackingNo?: string; advanceRatioBp?: number; advanceFen?: number; reason?: string; paymentPort?: Pick<PaymentPort, "initiateRefund" | "queryRefund">; nowUtcMs?: number },
): Promise<{ outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return"; packageId: string; packageStatus: OrderPackageDoc["status"]; refund?: RefundDoc; interceptFeeFen?: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `仅在途包裹 (shipped) 或并发拦截取消包裹可执行在途拦截收口，当前为 ${s}` });
  const isCancelledIntercept = pkg.status === "cancelled_made" || pkg.status === "cancelled_full";
  if (isCancelledIntercept && pkg.aftersaleState !== "in_transit_intercept") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不在在途拦截状态，不可执行在途拦截收口`);
  }
  if (params.outcome === "return_to_station") {
    if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `仅抖店渠道包裹支持退回平台退货站点（当前渠道：${pkg.channel}）`);
    const res = await recordDouyinReturnAtStation(db, { packageId: pkg._id, adminUserId: params.adminUserId, advanceRatioBp: params.advanceRatioBp, advanceFen: params.advanceFen, reason: params.reason?.trim() || "在途拦截改退平台退货站点，先付部分工价待重售补尾款", nowUtcMs: now });
    return { outcome: "return_to_station", packageId: pkg._id, packageStatus: isCancelledIntercept ? pkg.status : "returned", refund: res.refund };
  }
  const cleanRetTrack = params.returnTrackingNo?.trim() || undefined;
  if (params.outcome === "failed_to_signed_return") {
    const moved = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `包裹状态已变为 ${s}，无法转签收退货` });
      if (fresh.version !== pkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已并发变更，请刷新重试");
      if ((fresh.status === "cancelled_made" || fresh.status === "cancelled_full") && fresh.aftersaleState !== "in_transit_intercept") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status} (${fresh.aftersaleState ?? "none"})，无法转签收退货`);
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      await advanceShipmentToSignedTx(tx, sh, now);
      const patch = {
        signedAt: fresh.signedAt ?? now, settleEligibleAt: (fresh.signedAt ?? now) + 7 * DAY_MS, aftersaleState: "signed_return_pending" as const,
        ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), aftersaleNote: params.reason?.trim() || "在途拦截未成功已被买家签收，已转入签收 7 天退货跟进（7 天结算已冻结）",
      };
      return fresh.status === "shipped"
        ? mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "signed", patch, now, "包裹状态竞争冲突")
        : mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, patch, now, "包裹状态竞争冲突");
    });
    return { outcome: "failed_to_signed_return", packageId: moved._id, packageStatus: moved.status };
  }
  const interceptFeeFen = params.interceptFeeFen !== undefined ? asNonNegativeFen(params.interceptFeeFen) : ZERO_FEN;
  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
  const [{ primaryOrderId, orderMap, orderPaidTotalFen, rId }, styleMap, openMpRefsPre] = await Promise.all([
    loadPkgRefundContext(db, pkg),
    uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
    pkg.channel === "mp_wechat" ? db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { packageId: pkg._id }, (r) => r.status === "pending_review" || r.status === "failed") : Promise.resolve([] as RefundDoc[]),
  ]);
  const openMpRefId = openMpRefsPre[0]?._id;
  const refundedOrderIds = await selectReturnedPackageOrderIds(db, pkg, orderMap);
  const part = partitionPackageForPartialReturn(pkg, refundedOrderIds, orderMap);
  const isMpChannel = pkg.channel === "mp_wechat", effPaid = part.isSplit ? part.returnedPaidTotalFen : orderPaidTotalFen;
  let refDoc: RefundDoc = {
    _id: rId, orderId: part.isSplit ? (part.returnedOrderIds[0] ?? primaryOrderId) : primaryOrderId, packageId: pkg._id, channel: pkg.channel, trigger: "in_transit_intercept", autoApproved: false,
    amountFen: effPaid > 0 ? effPaid : sumPackageCraftAndYarn({ itemsSnapshot: part.returnedItems }).craftTotal, weaverCraftPolicy: "keep_as_stock",
    status: isMpChannel ? "refunding" : "succeeded", operatorId: params.adminUserId, reason: params.reason?.trim() || "在途拦截原路退回织女家，成品转入现货余货池", version: 1, createdAt: now,
    ...(isMpChannel ? {} : { completedAt: now }),
  };
  let mpRefundDocForExecution: RefundDoc | undefined;
  await db.transaction(async (tx) => {
    const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `包裹状态已变为 ${s}，无法重复执行在途拦截收口` });
    if (fresh.version !== pkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已并发变更，请刷新重试");
    if ((fresh.status === "cancelled_made" || fresh.status === "cancelled_full") && fresh.aftersaleState !== "in_transit_intercept") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status} (${fresh.aftersaleState ?? "none"})，无法重复执行在途拦截收口`);
    }
    const patch = { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" as const, ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), ...(interceptFeeFen > 0 ? { aftersaleInterceptFeeFen: interceptFeeFen } : {}), aftersaleNote: refDoc.reason };
    let restockTargetPkg: OrderPackageDoc;
    if (part.isSplit && !isMpChannel) {
      const splitPkg = await insertSplitCancelledPackageTx(tx, fresh, { orderIds: part.returnedOrderIds, externalOrderIds: part.returnedExternalIds, itemsSnapshot: part.returnedItems, totalMin: part.returnedMin, status: "cancelled_made", aftersaleNote: refDoc.reason, now });
      refDoc = { ...refDoc, packageId: splitPkg._id }; restockTargetPkg = splitPkg;
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, { ...CLEAR_AFTERSALE_PATCH, orderIds: part.survivingOrderIds, externalOrderIds: part.survivingExternalIds, itemsSnapshot: part.survivingItems, totalMin: part.survivingMin, ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), ...(interceptFeeFen > 0 ? { aftersaleInterceptFeeFen: interceptFeeFen } : {}), aftersaleNote: `合单在途部分退货已拆分 ${part.returnedOrderIds.length} 单，留存单继续履约` }, now, "包裹状态竞争冲突");
      for (const extId of part.returnedExternalIds) { const idxKey = externalOrderIndexId("douyin_online", extId), idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey); if (idx) await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkg._id }); }
    } else {
      restockTargetPkg = fresh.status === "shipped" ? await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "cancelled_made", patch, now, "包裹状态竞争冲突") : await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, patch, now, "包裹状态竞争冲突");
      await transitionShipmentIfAllowedTx(tx, fresh._id, "cancelled", now);
    }
    if (fresh.assignedWeaverId) {
      const restockItems = restockTargetPkg.itemsSnapshot.filter((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
      if (restockItems.length > 0) {
        await restoreClawedBackWeaverStockTx(tx, { ...restockTargetPkg, itemsSnapshot: restockItems }, now);
        const priorYarnEntry = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn(fresh._id));
        const priorLedgerYarnFen = (priorYarnEntry?.lines ?? []).reduce((sum, line) => (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL && line.subAccountId === fresh.assignedWeaverId ? sum + (line.creditFen as number) - (line.debitFen as number) : sum), 0);
        const priorUsedDoc = await tx.get<{ _id: string; value?: { usedFen?: number } }>(COLLECTIONS.CONFIG, `yarn_prepaid_used:${fresh._id}`);
        const priorUsedFen = Math.max(0, Math.floor(Number(priorUsedDoc?.value?.usedFen ?? 0)));
        const restockYarnCapFen = restockItems.reduce((sum, it) => sum + (mulFen(it.yarnPoolAccrualFen, it.qty) as number), 0);
        const priorYarnFen = Math.min(priorLedgerYarnFen + priorUsedFen, restockYarnCapFen);
        if (priorYarnFen > 0) {
          const retKey = `yarn_prepaid_ret:${restockTargetPkg._id}`;
          if (!(await tx.get(COLLECTIONS.CONFIG, retKey))) {
            await tx.put(COLLECTIONS.CONFIG, { _id: retKey, value: { packageId: restockTargetPkg._id, weaverId: fresh.assignedWeaverId, amountFen: priorYarnFen }, updatedAt: now });
            const balKey = `yarn_prepaid_bal:${fresh.assignedWeaverId}`, curBalDoc = await tx.get<{ _id: string; value?: { balanceFen?: number } }>(COLLECTIONS.CONFIG, balKey);
            await tx.put(COLLECTIONS.CONFIG, { _id: balKey, value: { weaverId: fresh.assignedWeaverId, balanceFen: Math.max(0, Math.floor(Number(curBalDoc?.value?.balanceFen ?? 0))) + priorYarnFen }, updatedAt: now });
          }
        }
      }
    }
    if (!isMpChannel) await markPackageOrdersRefundedTx(tx, refundedOrderIds, now);
    const openRef = openMpRefId ? await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, openMpRefId) : null;
    if (isMpChannel) {
      if (openRef && (openRef.status === "pending_review" || openRef.status === "failed")) {
        mpRefundDocForExecution = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, openRef, "refunding", { trigger: "in_transit_intercept", weaverCraftPolicy: "keep_as_stock", operatorId: params.adminUserId, reason: refDoc.reason }, now, "关联退款单并发冲突");
      } else {
        if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在在途拦截退款单：${rId}`);
        mpRefundDocForExecution = refDoc;
      }
    } else if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在在途拦截退款单：${rId}`);
    if (interceptFeeFen > 0) await postLedgerPair(tx, { _id: `intercept_fee:${pkg._id}`, eventType: "ship_fee", bizId: pkg._id, legalEntityId: pkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, amountFen: interceptFeeFen, memo: `在途包裹拦截退回运费 ${pkg._id}`, createdAt: now });
  });
  let finalRefund: RefundDoc = mpRefundDocForExecution ?? refDoc;
  if (isMpChannel && mpRefundDocForExecution && params.paymentPort) {
    finalRefund = await resolvePendingRefundByAdmin(db, { refundId: mpRefundDocForExecution._id, adminUserId: params.adminUserId, approve: true, paymentPort: params.paymentPort, nowUtcMs: now });
  }
  return { outcome: "return_to_weaver_stock", packageId: pkg._id, packageStatus: part.isSplit && !isMpChannel ? pkg.status : (isCancelledIntercept ? pkg.status : "cancelled_made"), refund: finalRefund, interceptFeeFen };
}
export async function updateAftersaleReturnTracking(db: DbAdapter, params: { packageId: string; returnTrackingNo: string; note?: string; nowUtcMs?: number }): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrack = params.returnTrackingNo.trim();
  if (!cleanTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货物流单号不能为空");
  return mustCasPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, await loadPackageChecked(db, params.packageId), { aftersaleReturnTrackingNo: cleanTrack, ...(params.note?.trim() ? { aftersaleNote: params.note.trim() } : {}) }, now, "包裹状态竞争冲突");
}
export async function recordPackageLogisticsLoss(
  db: DbAdapter,
  params: { packageId: string; adminUserId: string; buyerRefundFen?: number; reason?: string; paymentPort?: Pick<PaymentPort, "initiateRefund">; requirePaymentPort?: boolean; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { statuses: ["shipped"], statusErr: (s) => `仅在途包裹 (shipped) 可登记快递丢件，当前为 ${s}`, requireWeaver: true });
  const { craftTotal } = sumPackageCraftAndYarn(pkg), primaryOrderId = pkg.orderIds[0] ?? pkg._id;
  const [shipDoc, orderMap] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);
  const totalOrderPaidFen = sumOrdersPaidFen(pkg.orderIds, orderMap);
  const buyerRefundFen = params.buyerRefundFen !== undefined ? asNonNegativeFen(params.buyerRefundFen) : totalOrderPaidFen;
  if (params.buyerRefundFen !== undefined && orderMap.size > 0 && buyerRefundFen > totalOrderPaidFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `丢件买家赔付金额 (${buyerRefundFen}) 不得超过关联订单实付总额 (${totalOrderPaidFen})`);
  }
  const rId = asRefundId(`ref_loss_${pkg._id}`), needsWxRefund = pkg.channel === "mp_wechat" && buyerRefundFen > 0;
  if (needsWxRefund && !params.paymentPort && params.requirePaymentPort) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "小程序渠道丢件赔付必须配置微信支付网关 paymentPort");
  const shouldCallWxGateway = needsWxRefund && Boolean(params.paymentPort);
  const baseLossRef = {
    packageId: pkg._id, channel: pkg.channel, trigger: "logistics_loss" as const, autoApproved: false, weaverCraftPolicy: "keep_paid" as const,
    operatorId: params.adminUserId, reason: params.reason?.trim() || "快递在途丢件：先结织女全额工价，平台向快递公司理赔", courierClaimStatus: "pending" as const, version: 1, createdAt: now,
  };
  const plannedRefDocs: RefundDoc[] = [];
  if (shouldCallWxGateway) {
    let remaining = buyerRefundFen as number;
    const targets = pkg.orderIds.length > 0 ? pkg.orderIds : [primaryOrderId];
    for (let idx = 0; idx < targets.length && remaining > 0; idx++) {
      const oid = targets[idx]!, ord = orderMap.get(oid), sliceFen = asPositiveFen(Math.min(remaining, ord ? (ord.totalPaidFen as number) : remaining));
      plannedRefDocs.push({ ...baseLossRef, _id: idx === 0 ? rId : asRefundId(`${rId}_${idx}`), orderId: oid, amountFen: sliceFen, status: "refunding" });
      remaining -= sliceFen as number;
    }
  } else plannedRefDocs.push({ ...baseLossRef, _id: rId, orderId: primaryOrderId, amountFen: buyerRefundFen > 0 ? buyerRefundFen : craftTotal, status: "succeeded", completedAt: now });
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (freshPkg.status !== "shipped") throw new AppError(ERROR_CODES.CAS_CONFLICT, `包裹状态已变更 (${freshPkg.status})，拒绝重复丢件赔付`);
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "lost_compensated", undefined, now, "包裹状态竞争冲突");
    await transitionShipmentIfAllowedTx(tx, freshPkg._id, "lost_or_damaged", now);
    for (const doc of plannedRefDocs) if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, doc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `丢件理赔单已存在：${doc._id}`);
    if (!shouldCallWxGateway) {
      await markPackageOrdersRefundedTx(tx, freshPkg.orderIds.filter((oid) => orderMap.has(oid)), now);
      if (buyerRefundFen > 0) {
        await postLedgerPair(tx, { _id: ledgerKeyLossComp(freshPkg._id), eventType: "loss_comp", bizId: freshPkg._id, legalEntityId: freshPkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, creditAccount: freshPkg.channel === "mp_wechat" ? LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH : LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR, amountFen: buyerRefundFen, memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）", createdAt: now });
      }
    }
    await accrueLostPackageForWeaverTx(tx, freshPkg, now, shipDoc);
  });
  if (!shouldCallWxGateway) return plannedRefDocs[0]!;
  const finalizedDocs: RefundDoc[] = [];
  for (let idx = 0; idx < plannedRefDocs.length; idx++) {
    const refDoc = plannedRefDocs[idx]!, ord = orderMap.get(refDoc.orderId);
    const gwRes = await executeWxRefundWithRevert<{ wxRefundId?: string; status?: PaymentRefundStatus }>(db, refDoc, now, () =>
      callWxInitiateRefund(db, params.paymentPort!, { orderId: refDoc.orderId, outRefundNo: refDoc._id, refundFen: refDoc.amountFen, totalFen: ord ? ord.totalPaidFen : refDoc.amountFen, reason: params.reason?.trim() || "快递在途丢件全额赔付", errorPrefix: "微信丢件退款网关返回异常状态" }),
    );
    if (gwRes.status !== "SUCCESS") { finalizedDocs.push(await saveRefundingWxIdIfPresent(db, refDoc, gwRes.wxRefundId)); continue; }
    let finalizedDoc: RefundDoc = { ...refDoc, status: "succeeded", ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}), completedAt: now };
    await db.transaction(async (tx) => {
      const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id);
      if (!curRef) throw new AppError(ERROR_CODES.NOT_FOUND, `丢件理赔单不存在：${refDoc._id}`);
      finalizedDoc = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}), completedAt: now }, now, "丢件理赔单状态竞争冲突");
      if (orderMap.has(refDoc.orderId)) await markPackageOrdersRefundedTx(tx, [refDoc.orderId], now);
      await postLedgerPair(tx, { _id: idx === 0 ? ledgerKeyLossComp(pkg._id) : `${ledgerKeyLossComp(pkg._id)}:${refDoc._id}`, eventType: "loss_comp", bizId: pkg._id, legalEntityId: pkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: refDoc.amountFen, memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）", createdAt: now });
    });
    finalizedDocs.push(finalizedDoc);
  }
  return finalizedDocs[0]!;
}
export async function recordCourierClaimRecovery(
  db: DbAdapter, params: { refundId: string; adminUserId: string; claimedFen?: number; claimRefNo?: string; writeOff?: boolean; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now(), ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `理赔关联退款单不存在：${params.refundId}`);
  if (ref.trigger !== "logistics_loss" || ref.status !== "succeeded") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅已生效的快递丢件单支持登记快递理赔");
  if (ref.courierClaimStatus === "claimed" || ref.courierClaimStatus === "written_off") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该丢件单已完成快递理赔结案 (${ref.courierClaimStatus})`);
  const isWriteOff = Boolean(params.writeOff), claimedFen = isWriteOff ? ZERO_FEN : asPositiveFen(params.claimedFen ?? 0);
  const claimRefNo = isWriteOff ? params.claimRefNo?.trim() || "WRITTEN_OFF" : params.claimRefNo?.trim() ?? "";
  if (!isWriteOff && !claimRefNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "登记快递理赔到账须填写理赔单号 claimRefNo");
  return db.transaction(async (tx) => {
    const pkg = isWriteOff ? null : await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
    const upd = await tx.atomicUpdate<RefundDoc>(COLLECTIONS.REFUNDS, ref._id, (cur) => cur.version === ref.version && cur.courierClaimStatus !== "claimed" && cur.courierClaimStatus !== "written_off", (cur) => ({ ...cur, courierClaimStatus: isWriteOff ? "written_off" : "claimed", courierClaimedFen: claimedFen, courierClaimRefNo: claimRefNo, courierClaimUpdatedAt: now, operatorId: params.adminUserId, version: cur.version + 1 }));
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递理赔状态冲突");
    if (!isWriteOff) {
      await postLedgerPair(tx, { _id: ledgerKeyCourierClaim(ref._id), eventType: "courier_claim", bizId: ref._id, legalEntityId: pkg?.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, creditAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, amountFen: claimedFen, memo: `快递公司丢件理赔到账 (${claimRefNo}) 冲减平台丢件垫付`, createdAt: now });
    }
    return upd.doc;
  });
}
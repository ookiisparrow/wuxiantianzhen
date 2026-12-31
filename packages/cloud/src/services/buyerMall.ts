import crypto from "node:crypto";
import {
  BUYER_REFUND_TRIGGERS, COLLECTIONS, DAY_MS, MINUTE_MS, PACKAGE_STATUS_GROUPS, AppError, ERROR_CODES,
  addFen, asAddressId, asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asProductId, asRefundId, asUserId, asWeaverStockId,
  buildNormalizedPackageAftersalePatch, classifyGatewayError, formatCstYmd, isValidWeaverShortCode, mulFen,
  LEDGER_ACCOUNT_CODES,
  type AddressDoc, type BagStickerDoc, type BuyerPassportClaimView, type BuyerRefundTrigger, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PackageId, type PaymentDoc,
  type ProductDoc, type RefundDoc, type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc, type UserDoc, type UserId, type WeaverStockDoc, type WeaverStockId,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { buildBuyerAntiSelfTokens, buildWeaverAntiSelfTokens, hasAntiSelfTokenOverlap } from "../kit/auth.ts";
import { evaluateStyleSellabilityBatch, type ProductSellabilityResult } from "../kit/capacity.ts";
import { releaseUniqueKeyTx, reserveUniqueKeyTx } from "../kit/config.ts";
import { atomicPatchStateDoc, findFirst, findWhereChunked, getManyByIds, isRetryableTxConflictError, type DbAdapter } from "../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../kit/eligibility.ts";
import { bagStickerId, ledgerKeyPay, newOrderId, paymentId, refundId, shipmentId } from "../kit/ids.ts";
import { postLedgerPair } from "../kit/ledger.ts";
import { buildPackageItemSnapshot, callWxInitiateRefund, emitRefundAlert, markPackageOrdersRefundedTx, raiseRefundFailedAlert, reversePackageInTx, saveRefundingWxIdIfPresent } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { DLQ_SCENE, recordDeadLetter } from "../kit/resilience.ts";
import {
  STOCK_RESERVE_TTL_MS, commitPaidStockReservationStrict, findStockDocIdForOrderReservation,
  releaseStockReservationForOrderOrPackage, reserveReadyStock,
} from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionOrderStatus, transitionPaymentStatus } from "../kit/transition.ts";
import type { LogisticsPort, PaymentPort, PaymentRefundStatus } from "../ports/index.ts";
import {
  IN_MAKING_STATUSES, assertRefundTriggerAllowed, cancelScheduledMpPickupForRefund,
  executeWxRefundWithRevert, projectDoubleBlindWeaverIdentity, refundCancelDlqId, resolvePendingRefundByAdmin, settleRefundCancelDlqSafely,
} from "./buyerMall/helpers.ts";
import {
  advanceAscKeysetCursor, isAfterAscKeysetCursor, safeSweepLimit, sweepExpiredUnpaidOrdersCore,
  type AscKeysetCursor, type SweepExpiredUnpaidOrdersOptions,
} from "./buyerMall/sweeps.ts";

export {
  completeReturnStationResale, confirmDouyinPickupCancelled, recordCourierClaimRecovery,
  recordDouyinReturnAtStation, recordPackageLogisticsLoss, releaseAftersaleHold,
  resolveInTransitReturn, updateAftersaleReturnTracking,
} from "./buyerMall/douyinAftersaleOps.ts";
export { listBuyerOrders, type BuyerOrderHistoryItem } from "./buyerMall/helpers.ts";
export { raiseRefundFailedAlert, resolvePendingRefundByAdmin };

export function isMpSellableStockWeaver(w: UserDoc | undefined, nowUtcMs: number, excludeBuyerId?: string): boolean {
  if (!w) return true;
  if (excludeBuyerId && w._id === excludeBuyerId) return false;
  return w.funnelStage === "approved" && w.exitStatus !== "exiting" && w.exitStatus !== "exited" && w.acceptingOrders === true &&
    !(w.pauseUntil !== undefined && w.pauseUntil > nowUtcMs) && !(w.penaltyPauseUntil !== undefined && w.penaltyPauseUntil > nowUtcMs) &&
    !(w.restDays ?? []).includes(formatCstYmd(nowUtcMs)) && (w.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE;
}

const unwrapSettled = <T>(res: PromiseSettledResult<T>): T => {
  if (res.status === "rejected") throw res.reason;
  return res.value;
};

async function evaluateProductSellability(
  db: DbAdapter, prod: ProductDoc, params: { buyerUserId?: string; qty: number; mpHorizonDays?: number; nowUtcMs: number },
): Promise<{ result: ProductSellabilityResult; stockWeaverMap: Map<string, UserDoc> }> {
  if (prod.saleType === "ready_stock") {
    const rawStocks = await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { skuCode: prod.skuCode, availableQty: { $gt: 0 } }, (s) => s.weaverId !== params.buyerUserId);
    if (rawStocks.length === 0) {
      return {
        result: evaluateStyleSellabilityBatch({
          products: [prod], styleMap: new Map(), weavers: [], inFlightPkgs: [], stocks: [], enrollments: [],
          buyerUserId: params.buyerUserId, qty: params.qty, horizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs,
        })[prod._id]!,
        stockWeaverMap: new Map<string, UserDoc>(),
      };
    }
    const [stockWeaverRes, makingPkgsRes] = await Promise.allSettled([
      getManyByIds<UserDoc>(db, COLLECTIONS.USERS, rawStocks.map((s) => s.weaverId)),
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making", queueSeq: 1 }),
    ]);
    const stockWeaverMap = unwrapSettled(stockWeaverRes);
    const stocks = rawStocks.filter((s) => isMpSellableStockWeaver(stockWeaverMap.get(s.weaverId), params.nowUtcMs, params.buyerUserId));
    return {
      result: evaluateStyleSellabilityBatch({
        products: [prod], styleMap: new Map(),
        weavers: stocks.length > 0 ? [...stockWeaverMap.values()].filter((u) => u._id !== params.buyerUserId && (u.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE) : [],
        inFlightPkgs: stocks.length > 0 ? unwrapSettled(makingPkgsRes) : [], stocks, enrollments: [],
        buyerUserId: params.buyerUserId, qty: params.qty, horizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs,
      })[prod._id]!,
      stockWeaverMap,
    };
  }
  const [rawStocksRes, styleRes, activeWeaversRes, preSealPkgsRes] = await Promise.allSettled([
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { skuCode: prod.skuCode, availableQty: { $gt: 0 } }, (s) => s.weaverId !== params.buyerUserId),
    db.get<StyleDoc>(COLLECTIONS.STYLES, prod.skuCode),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }, (u) => u._id !== params.buyerUserId),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.PRE_SEAL_CAPACITY_PIPELINE } }),
  ]);
  const rawStocks = unwrapSettled(rawStocksRes);
  const style = unwrapSettled(styleRes);
  const activeWeavers = activeWeaversRes.status === "fulfilled" ? activeWeaversRes.value : [];
  const stockWeaverMap = new Map<string, UserDoc>(activeWeavers.map((u) => [u._id, u]));
  const missingStockWeaverIds = rawStocks.map((s) => s.weaverId).filter((id) => id && !stockWeaverMap.has(id));
  const needsCap = Boolean(style && style.status === "active" && Number.isSafeInteger(style.standardMin * params.qty) && style.standardMin * params.qty > 0);
  if (needsCap && activeWeaversRes.status === "rejected") throw activeWeaversRes.reason;
  const [missingWeaverMap, enrollments] = await Promise.all([
    missingStockWeaverIds.length > 0 ? getManyByIds<UserDoc>(db, COLLECTIONS.USERS, missingStockWeaverIds) : Promise.resolve(null),
    needsCap && style!.requiresEnrollment ? db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { skuCode: style!._id, status: "certified" }) : Promise.resolve([] as StyleEnrollmentDoc[]),
  ]);
  if (missingWeaverMap) for (const [id, w] of missingWeaverMap) stockWeaverMap.set(id, w);
  const stocks = rawStocks.filter((s) => isMpSellableStockWeaver(stockWeaverMap.get(s.weaverId), params.nowUtcMs, params.buyerUserId));
  const rawWeavers = needsCap ? activeWeavers : (stocks.length > 0 ? [...stockWeaverMap.values()].filter((u) => u._id !== params.buyerUserId) : []);
  return {
    result: evaluateStyleSellabilityBatch({
      products: [prod], styleMap: style ? new Map([[style._id, style]]) : new Map(),
      weavers: rawWeavers.filter((u) => (u.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE),
      inFlightPkgs: needsCap || stocks.length > 0 ? unwrapSettled(preSealPkgsRes) : [],
      stocks, enrollments, buyerUserId: params.buyerUserId, qty: params.qty, horizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs,
    })[prod._id]!,
    stockWeaverMap,
  };
}

const orderPaymentId = (ord: Pick<OrderDoc, "_id" | "paymentId">) => ord.paymentId ?? paymentId(ord._id);
const assertMpChannel = (channel: string, label: string): void => {
  if (channel !== "mp_wechat") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${label}仅支持微信渠道（当前渠道：${channel}）`);
};
const assertWithinRefundWindow = (pkg: Pick<OrderPackageDoc, "status" | "settleEligibleAt">, now: number): void => {
  if (pkg.status === "settled_ready" || pkg.status === "settled" || (pkg.status === "signed" && pkg.settleEligibleAt !== undefined && now >= pkg.settleEligibleAt)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "该包裹已超签收后7天售后期并进入工价结算，请提交售后工单联系人工处理");
  }
};

async function findExistingMpPackageOrThrow(db: DbAdapter, orderId: string, deterministicPkgId: PackageId): Promise<{ packageId: string; alreadyProcessed: true }> {
  const existing = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId)) ?? (await findFirst<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, { orderIds: orderId }));
  if (existing) return { packageId: existing._id, alreadyProcessed: true };
  throw new AppError(ERROR_CODES.CAS_CONFLICT, `订单 ${orderId} 已非待支付状态，无法重复入账建包`);
}

export async function checkProductSellability(
  db: DbAdapter, params: { productId: string; buyerUserId?: string; qty?: number; mpHorizonDays?: number; nowUtcMs?: number; product?: ProductDoc | null },
): Promise<{ sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale" }> {
  const qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  const prod = params.product !== undefined ? params.product : await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId(params.productId));
  if (!prod || !prod.isOnSale) return { sellable: false, availableReadyUnits: 0, reason: "off_sale" };
  const { result: res } = await evaluateProductSellability(db, prod, { buyerUserId: params.buyerUserId, qty, mpHorizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs ?? Date.now() });
  return { sellable: res.sellable, availableReadyUnits: res.availableReadyUnits, ...(res.reason ? { reason: res.reason } : {}) };
}

export async function createMpBuyerOrder(
  db: DbAdapter,
  params: { buyerUserId: string; productId: string; receiverAddrId: string; qty?: number; referrerCreatorId?: string; preferredWeaverShortCode?: string; idempotencyKey?: string; legalEntityId?: string; mchId: string; mpHorizonDays?: number; nowUtcMs?: number },
): Promise<{ order: OrderDoc; payment: PaymentDoc; reservedStockWeaverId?: string; reservedStockDocId?: string; timeExpireIso: string; reused: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  const cleanIdem = params.idempotencyKey?.trim();
  const ordId = cleanIdem ? asOrderId(`ord_idem_${crypto.createHash("sha256").update(`${params.buyerUserId}::${cleanIdem}`).digest("hex").slice(0, 20)}`) : newOrderId();
  const buyerId = asUserId(params.buyerUserId);
  const cleanPreferredCode = params.preferredWeaverShortCode?.trim().toUpperCase() || undefined;
  const shouldLookupPreferred = Boolean(cleanPreferredCode && isValidWeaverShortCode(cleanPreferredCode));
  const [existingOrdRes, prodRes, addrRes, buyerUserRes, matchedWeaverRes] = await Promise.allSettled([
    cleanIdem ? db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId) : Promise.resolve(null),
    Promise.resolve().then(() => db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId(params.productId))),
    Promise.resolve().then(() => db.get<AddressDoc>(COLLECTIONS.ADDRESSES, asAddressId(params.receiverAddrId))),
    db.get<UserDoc>(COLLECTIONS.USERS, buyerId),
    shouldLookupPreferred ? db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo: cleanPreferredCode }, undefined, { limit: 1 }) : Promise.resolve([] as UserDoc[]),
  ]);
  const existingOrd = unwrapSettled(existingOrdRes);
  let reopeningClosedOrder = false;
  if (existingOrd) {
    if (existingOrd.buyerUserId !== params.buyerUserId) throw new AppError(ERROR_CODES.FORBIDDEN, "幂等单号归属不匹配");
    assertMpChannel(existingOrd.channel, "小程序下单");
    if (existingOrd.status === "paid" || existingOrd.status === "fulfilled" || existingOrd.status === "refunding" || existingOrd.status === "refunded") {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成支付或处理，请勿重复下单");
    }
    if (existingOrd.status === "unpaid") {
      const existingPay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, orderPaymentId(existingOrd));
      if (existingPay?.status === "paid") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成支付或处理，请勿重复下单");
      if (existingPay?.status === "init") return { order: existingOrd, payment: existingPay, ...(existingOrd.reservedStockDocId ? { reservedStockDocId: existingOrd.reservedStockDocId } : {}), timeExpireIso: new Date(Math.max(existingOrd.createdAt + STOCK_RESERVE_TTL_MS, now + STOCK_RESERVE_TTL_MS)).toISOString(), reused: true };
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "原待支付订单支付单状态异常，请刷新重试");
    } else if (existingOrd.status === "closed") {
      reopeningClosedOrder = true;
    }
  }
  const prod = unwrapSettled(prodRes);
  if (!prod || !prod.isOnSale) throw new AppError(ERROR_CODES.NOT_FOUND, "商品不存在或已下架");
  const addr = unwrapSettled(addrRes);
  if (!addr || addr.ownerUserId !== buyerId || addr.type !== "buyer_recv") throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效");
  let preferredWeaverId: UserId | undefined;
  if (cleanPreferredCode) {
    if (!shouldLookupPreferred) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "手艺人短码格式无效，须为 7 位永久短码");
    const matchedWeaver = unwrapSettled(matchedWeaverRes)[0];
    if (!matchedWeaver) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到短码为 ${cleanPreferredCode} 的手艺人`);
    preferredWeaverId = matchedWeaver._id;
  }
  const buyerUser = unwrapSettled(buyerUserRes);
  const { result: check, stockWeaverMap } = await evaluateProductSellability(db, prod, { buyerUserId: buyerId, qty, mpHorizonDays: params.mpHorizonDays, nowUtcMs: now });
  if (!check.sellable) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "当前产能已满，暂时售罄，可预约到货提醒");
  const totalPaid = addFen(prod.buyerShipFeeFen, mulFen(prod.priceFen, qty)), payId = paymentId(ordId), timeExpireIso = new Date(now + STOCK_RESERVE_TTL_MS).toISOString();
  const paymentDoc: PaymentDoc = { _id: payId, orderId: ordId, buyerUserId: buyerId, ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}), mchId: params.mchId, outTradeNo: `WXTZ_${ordId}`, amountFen: totalPaid, status: "init" };
  const needsReadyStockLock = prod.saleType === "ready_stock" || check.requiresReadyStockReserve;
  let stockCandidates = needsReadyStockLock
    ? check.stocks.filter((s) => s.availableQty >= qty).sort((a, b) => (a.weaverId === preferredWeaverId ? 0 : 1) - (b.weaverId === preferredWeaverId ? 0 : 1) || a.oldestCreatedAt - b.oldestCreatedAt)
    : [];
  const buyerTokens = buildBuyerAntiSelfTokens({ buyerPhone: buyerUser?.phone, address: addr });
  if (stockCandidates.length > 0 && buyerTokens.length > 0) {
    const candWeaverIds = [...new Set(stockCandidates.map((s) => s.weaverId))];
    const candAddrs = await findWhereChunked<AddressDoc>(db, COLLECTIONS.ADDRESSES, "ownerUserId", candWeaverIds, { type: "weaver_send" });
    stockCandidates = stockCandidates.filter((s) => {
      const w = stockWeaverMap.get(s.weaverId);
      if (!w) return true;
      return !hasAntiSelfTokenOverlap(buildWeaverAntiSelfTokens(w, candAddrs.filter((a) => a.ownerUserId === w._id)), buyerTokens);
    });
  }
  const soldOutErr = "现货刚刚被抢光啦，请稍后再试";
  const { orderDoc, reservedStockWeaverId, reservedStockDocId, reused } = await db.transaction(async (tx) => {
    let chosenWeaverId: string | undefined, chosenStockDocId: string | undefined;
    if (needsReadyStockLock) {
      for (const candidate of stockCandidates) {
        const r = await reserveReadyStock(tx, { weaverId: candidate.weaverId, skuCode: prod.skuCode, orderId: ordId, qty, nowUtcMs: now });
        if (r.reserved) { chosenWeaverId = candidate.weaverId; chosenStockDocId = r.doc?._id ?? candidate._id; break; }
      }
      if (!chosenWeaverId) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, soldOutErr);
    }
    const nextOrderDoc: OrderDoc = {
      _id: ordId, channel: "mp_wechat", ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}), buyerUserId: buyerId,
      referrerCreatorId: params.referrerCreatorId, receiverAddrId: addr._id, productId: prod._id,
      ...(cleanPreferredCode ? { preferredWeaverShortCode: cleanPreferredCode } : {}),
      ...(preferredWeaverId ? { preferredWeaverId } : {}),
      skuCode: prod.skuCode, qty, totalPaidFen: totalPaid,
      buyerShipFeeFen: prod.buyerShipFeeFen, paymentId: payId, ...(chosenStockDocId ? { reservedStockDocId: asWeaverStockId(chosenStockDocId) } : {}), status: "unpaid", createdAt: now, updatedAt: now,
    };
    if (reopeningClosedOrder) {
      const { _id: _omitId, status: _omitStatus, ...reopenFields } = nextOrderDoc;
      const reopened = await transitionOrderStatus(
        tx, ordId, "unpaid",
        (cur) => cur.status === "closed" && cur.buyerUserId === params.buyerUserId && cur.channel === "mp_wechat",
        () => ({
          ...reopenFields,
          legalEntityId: nextOrderDoc.legalEntityId,
          referrerCreatorId: nextOrderDoc.referrerCreatorId,
          preferredWeaverShortCode: nextOrderDoc.preferredWeaverShortCode,
          preferredWeaverId: nextOrderDoc.preferredWeaverId,
          reservedStockDocId: nextOrderDoc.reservedStockDocId,
        }),
        now,
      );
      if (!reopened.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "原超时关闭订单状态已变化，请重试");
      const { _id: _omitPayId, status: _omitPayStatus, ...payReset } = paymentDoc;
      const resetPatch = { ...payReset, prepayId: undefined, prepayPayParams: undefined, prepayCreatedAt: undefined };
      const payReopen = await transitionPaymentStatus(tx, payId, "init", (cur) => cur.status === "closed", () => resetPatch);
      const payOk = payReopen.updated
        || (!payReopen.doc ? (await tx.insert(COLLECTIONS.PAYMENTS, paymentDoc)).inserted : payReopen.doc.status === "init" && (await atomicPatchStateDoc(tx, COLLECTIONS.PAYMENTS, payId, (cur) => cur.status === "init", () => resetPatch)).updated);
      if (!payOk) throw new AppError(ERROR_CODES.CAS_CONFLICT, "原超时关闭支付单状态已变化，请重试");
    } else {
      if (!(await tx.insert(COLLECTIONS.ORDERS, nextOrderDoc)).inserted || !(await tx.insert(COLLECTIONS.PAYMENTS, paymentDoc)).inserted) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成支付或处理，请勿重复下单");
      }
    }
    return { orderDoc: nextOrderDoc, reservedStockWeaverId: chosenWeaverId, reservedStockDocId: chosenStockDocId, reused: false };
  }).catch(async (err) => {
    if (cleanIdem) {
      const racedOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
      const racedPay = racedOrd ? await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, orderPaymentId(racedOrd)) : null;
      if (racedOrd && racedOrd.buyerUserId !== params.buyerUserId) throw new AppError(ERROR_CODES.FORBIDDEN, "幂等单号归属不匹配");
      if (racedOrd && racedOrd.channel === "mp_wechat" && racedOrd.status === "unpaid" && racedPay?.status === "init") return { orderDoc: racedOrd, reservedStockWeaverId: undefined, reservedStockDocId: racedOrd.reservedStockDocId, reused: true };
    }
    if (needsReadyStockLock && isRetryableTxConflictError(err)) {
      const freshStocks = await getManyByIds<WeaverStockDoc>(db, COLLECTIONS.WEAVER_STOCK, stockCandidates.map((s) => s._id));
      if (![...freshStocks.values()].some((s) => s.availableQty >= qty)) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, soldOutErr);
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "当前抢购人数较多，请稍后再试");
    }
    throw err;
  });
  return { order: orderDoc, payment: (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, orderPaymentId(orderDoc))) ?? paymentDoc, reservedStockWeaverId, ...(reservedStockDocId ? { reservedStockDocId } : {}), timeExpireIso, reused };
}

export async function handleWxPaySuccessWebhook(
  db: DbAdapter, params: { orderId: string; wxTransactionId: string; nowUtcMs?: number },
): Promise<{ packageId: string; alreadyProcessed: boolean; manualHoldReason?: "ready_stock_expired_after_pay" | "late_pay_after_close" }> {
  const now = params.nowUtcMs ?? Date.now(), ordId = asOrderId(params.orderId), deterministicPkgId = asPackageId(`pkg_mp_${ordId}`);
  const cleanWxTxId = params.wxTransactionId.trim();
  const wxTxConflictMsg = () => `微信支付流水号 ${cleanWxTxId} 已被其他订单占用`;
  const preOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
  if (!preOrd) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
  assertMpChannel(preOrd.channel, "微信支付回调");
  if (preOrd.status !== "unpaid" && preOrd.status !== "closed") {
    if (preOrd.status === "paid" && cleanWxTxId && !cleanWxTxId.startsWith("wx_heal_")) {
      const prePay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, orderPaymentId(preOrd));
      if (prePay?.status === "paid" && prePay.wxTransactionId?.startsWith("wx_heal_")) {
        await db.transaction(async (tx) => {
          const txPay = await tx.get<PaymentDoc>(COLLECTIONS.PAYMENTS, prePay._id);
          if (!txPay || txPay.status !== "paid" || !txPay.wxTransactionId?.startsWith("wx_heal_")) return;
          const prevWxTxId = txPay.wxTransactionId;
          await reserveUniqueKeyTx(tx, "wxTx_", cleanWxTxId, ordId, { conflictMessage: wxTxConflictMsg(), nowUtcMs: now });
          const healedUpd = await atomicPatchStateDoc(tx, COLLECTIONS.PAYMENTS, txPay._id, (cur) => cur.status === "paid" && cur.wxTransactionId === prevWxTxId, () => ({ wxTransactionId: cleanWxTxId, rawNotifyAt: now }));
          if (!healedUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "支付单状态竞争冲突");
          await releaseUniqueKeyTx(tx, "wxTx_", prevWxTxId, ordId);
        });
      }
    }
    return findExistingMpPackageOrThrow(db, ordId, deterministicPkgId);
  }
  const preProd = preOrd.productId ? await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, preOrd.productId) : null;
  const preStockDocId = preOrd.reservedStockDocId ?? (preProd?.saleType === "ready_stock" ? await findStockDocIdForOrderReservation(db, ordId) : undefined);
  const txResult = await db.transaction(async (tx) => {
    const ord = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
    if (!ord) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
    assertMpChannel(ord.channel, "微信支付回调");
    const isLateClosedRecovery = ord.status === "closed";
    if (!(await transitionOrderStatus(tx, ord._id, "paid", (cur) => cur.status === "unpaid" || cur.status === "closed", () => (isLateClosedRecovery ? { paidAt: now, reservedStockDocId: undefined } : { paidAt: now }), now)).updated) {
      const existingByDet = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
      return existingByDet ? { packageId: existingByDet._id, alreadyProcessed: true } : null;
    }
    if (!cleanWxTxId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付流水号不能为空");
    const payUpd = await transitionPaymentStatus(tx, orderPaymentId(ord), "paid", (cur) => cur.status === "init" || cur.status === "closed", () => ({ wxTransactionId: cleanWxTxId, paidAt: now, rawNotifyAt: now }));
    if (!payUpd.updated && payUpd.doc && (payUpd.doc.status === "init" || payUpd.doc.status === "closed")) throw new AppError(ERROR_CODES.CAS_CONFLICT, "支付单状态竞争冲突");
    if (payUpd.updated) {
      await reserveUniqueKeyTx(tx, "wxTx_", cleanWxTxId, ord._id, { conflictMessage: wxTxConflictMsg(), nowUtcMs: now });
    }
    await postLedgerPair(tx, { _id: ledgerKeyPay(ord._id), eventType: "mp_pay", bizId: ord._id, legalEntityId: ord.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, creditAccount: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, amountFen: ord.totalPaidFen, memo: `小程序订单 ${ord._id} 微信支付收款`, createdAt: now });
    const [style, prod, addr, buyerUser] = await Promise.all([
      tx.get<StyleDoc>(COLLECTIONS.STYLES, ord.skuCode),
      ord.productId ? tx.get<ProductDoc>(COLLECTIONS.PRODUCTS, ord.productId) : Promise.resolve(null),
      ord.receiverAddrId ? tx.get<AddressDoc>(COLLECTIONS.ADDRESSES, ord.receiverAddrId) : Promise.resolve(null),
      ord.buyerUserId ? tx.get<UserDoc>(COLLECTIONS.USERS, ord.buyerUserId) : Promise.resolve(null),
    ]);
    if (!style) throw new AppError(ERROR_CODES.NOT_FOUND, `款式主数据不存在：${ord.skuCode}`);
    const buyerAntiSelfTokens = buildBuyerAntiSelfTokens({ buyerPhone: buyerUser?.phone, address: addr });
    let pkgStatus: OrderPackageDoc["status"] = "waiting_dispatch", isReadyStockReuse = false, boundStockDocId: WeaverStockId | undefined;
    let manualHoldReason: "ready_stock_expired_after_pay" | "late_pay_after_close" | undefined;
    const txStockDocId = ord.reservedStockDocId ?? preStockDocId;
    if (isLateClosedRecovery) { pkgStatus = "manual_hold"; boundStockDocId = preStockDocId ? asWeaverStockId(preStockDocId) : undefined; manualHoldReason = "late_pay_after_close"; }
    else if (prod?.saleType === "ready_stock" || Boolean(ord.reservedStockDocId)) {
      const commitRes = await commitPaidStockReservationStrict(tx, { orderId: ord._id, packageId: deterministicPkgId, stockDocId: txStockDocId, qty: ord.qty, nowUtcMs: now });
      if (commitRes.status === "committed" || commitRes.status === "reclaimed") { isReadyStockReuse = true; boundStockDocId = commitRes.stockDocId; }
      else { pkgStatus = "manual_hold"; boundStockDocId = txStockDocId ? asWeaverStockId(txStockDocId) : undefined; manualHoldReason = "ready_stock_expired_after_pay"; }
    }
    if (!(await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId))) {
      const mpMergeKey = `mp:${ord.buyerUserId ?? ord._id}:${ord.receiverAddrId ?? ""}:pref:${ord.preferredWeaverId ?? "none"}`;
      await tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
        _id: deterministicPkgId, channel: "mp_wechat", ...(ord.legalEntityId ? { legalEntityId: ord.legalEntityId } : {}), poolTarget: "mp",
        orderIds: [ord._id], externalOrderIds: [], buyerUserId: ord.buyerUserId,
        ...(buyerAntiSelfTokens.length > 0 ? { buyerAntiSelfTokens } : {}),
        buyerProvince: addr?.province ?? "", buyerCity: addr?.city ?? "", mergeKey: mpMergeKey,
        ...(ord.preferredWeaverId ? { preferredWeaverId: ord.preferredWeaverId } : {}),
        itemsSnapshot: [buildPackageItemSnapshot(style, ord.qty, prod?.saleType ?? "made_to_order")], totalMin: style.standardMin * ord.qty,
        status: pkgStatus, isReadyStockReuse, ...(boundStockDocId ? { reservedStockDocId: boundStockDocId } : {}),
        attemptCount: 0, reviewMode: "required", dispatchableAt: now, dueAt: now + 5 * DAY_MS, version: 1, updatedAt: now,
      });
    }
    if (manualHoldReason) {
      const alertId = asNotificationId(manualHoldReason === "late_pay_after_close" ? `ntf_late_pay_${deterministicPkgId}` : `ntf_stock_expired_${deterministicPkgId}`);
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
  db: DbAdapter, params: { orderId: string; buyerUserId: string; reason: string; trigger?: BuyerRefundTrigger; paymentPort?: Pick<PaymentPort, "initiateRefund">; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<RefundDoc> {
  const raw: unknown = params.trigger;
  const trigger = BUYER_REFUND_TRIGGERS.find((t) => t === raw);
  if (raw !== undefined && !trigger) {
    const isLoss = raw === "logistics_loss";
    throw new AppError(
      isLoss ? ERROR_CODES.INVALID_STATE_TRANSITION : ERROR_CODES.VALIDATION_ERROR,
      isLoss ? "物流丢件赔付仅限运营核实快递异常后登记，在途退款请走拦截退回流程 (in_transit_intercept)" : `不支持的买家退款类型 (${typeof raw === "string" ? raw : typeof raw})`,
    );
  }
  const now = params.nowUtcMs ?? Date.now();
  const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(params.orderId));
  if (!ord || ord.buyerUserId !== params.buyerUserId) throw new AppError(ERROR_CODES.FORBIDDEN, "订单不存在或无权操作");
  assertMpChannel(ord.channel, "小程序买家退款");
  if (ord.status === "refunded") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成退款，请勿重复申请");
  if (ord.status !== "paid" && ord.status !== "fulfilled") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "当前订单未支付，不可发起退款");
  const [pkgs, existingRefunds] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { orderIds: ord._id }, undefined, { limit: 1 }),
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: ord._id }),
  ]);
  const pkg = pkgs[0];
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到关联履约包裹");
  assertMpChannel(pkg.channel, "小程序买家退款");
  assertWithinRefundWindow(pkg, now);
  if (existingRefunds.some((r) => r.status === "pending_review" || r.status === "refunding" || r.status === "succeeded")) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中或已完成的退款单");
  const rId = refundId(ord._id, existingRefunds.length + 1);
  if (pkg.status === "waiting_dispatch" || pkg.status === "offered" || (pkg.status === "manual_hold" && !pkg.assignedWeaverId)) {
    const claimedRef = await db.transaction(async (tx) => {
      await reversePackageInTx(tx, pkg, {
        toStatus: "cancelled_full", ...(pkg.status === "offered" && pkg.attemptCount > 0 ? { revokeOffer: {} } : {}),
        releaseStock: true, nowUtcMs: now, conflictMsg: "包裹状态已变化（可能已被手艺人接单），请刷新后走开工后售后流程",
      });
      const initRefDoc: RefundDoc = { _id: rId, orderId: ord._id, packageId: pkg._id, channel: "mp_wechat", trigger: "buyer_pre_dispatch", autoApproved: true, amountFen: ord.totalPaidFen, weaverCraftPolicy: "none", status: "refunding", reason: params.reason, version: 1, createdAt: now };
      if (!(await tx.insert(COLLECTIONS.REFUNDS, initRefDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "退款单已存在");
      return initRefDoc;
    });
    const gwRes = await executeWxRefundWithRevert<{ wxRefundId?: string; status?: PaymentRefundStatus }>(db, claimedRef, now, async () => {
      await releaseStockReservationForOrderOrPackage(db, { orderIds: [ord._id], packageId: pkg._id, nowUtcMs: now });
      if (!params.paymentPort) return { status: "SUCCESS" as const };
      const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, orderPaymentId(ord));
      return callWxInitiateRefund(db, params.paymentPort, { orderId: ord._id, outRefundNo: rId, refundFen: ord.totalPaidFen, totalFen: ord.totalPaidFen, reason: params.reason || "派单前买家秒退", paymentDoc: payDoc });
    });
    if (gwRes.status !== "SUCCESS") return saveRefundingWxIdIfPresent(db, claimedRef, gwRes.wxRefundId);
    return db.transaction(async (tx) => {
      const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, claimedRef._id);
      if (curRef?.status === "succeeded") return curRef;
      await markPackageOrdersRefundedTx(tx, [ord._id], now);
      await postLedgerPair(tx, { _id: asLedgerEntryId(`pre_ref:${rId}`), eventType: "quality_refund", bizId: rId, legalEntityId: ord.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: ord.totalPaidFen, memo: `派单前顾客自动秒退 ${ord._id}`, createdAt: now });
      return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef ?? claimedRef, "succeeded", { wxRefundId: gwRes.wxRefundId, completedAt: now }, now, "退款单状态竞争冲突");
    });
  }
  const inferTrigger = (st: OrderPackageDoc["status"]): BuyerRefundTrigger =>
    trigger ?? (IN_MAKING_STATUSES.includes(st) || st === "manual_hold" ? "buyer_in_making" : st === "shipped" ? "in_transit_intercept" : "quality_defect");
  const inferredTrigger = inferTrigger(pkg.status);
  assertRefundTriggerAllowed(inferredTrigger, pkg.status);
  const dupRefundErr = "该订单已有处理中的退款单，请勿重复提交";
  if (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, rId)) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, dupRefundErr);
  const craftPolicyForBuyerTrigger = (t: BuyerRefundTrigger): RefundDoc["weaverCraftPolicy"] =>
    t === "buyer_in_making" ? "keep_as_stock" : t === "in_transit_intercept" ? "none" : "forfeit_craft_only";
  const committed = await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    assertMpChannel(freshPkg.channel, "小程序买家退款");
    assertWithinRefundWindow(freshPkg, now);
    const effTrigger = inferTrigger(freshPkg.status);
    assertRefundTriggerAllowed(effTrigger, freshPkg.status);
    const txRefDoc: RefundDoc = {
      _id: rId, orderId: ord._id, packageId: freshPkg._id, channel: "mp_wechat", trigger: effTrigger, autoApproved: false, amountFen: ord.totalPaidFen,
      weaverCraftPolicy: craftPolicyForBuyerTrigger(effTrigger), status: "pending_review", reason: params.reason, version: 1, createdAt: now,
    };
    if (!(await tx.insert(COLLECTIONS.REFUNDS, txRefDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, dupRefundErr);
    const nextAftersaleState: NonNullable<OrderPackageDoc["aftersaleState"]> =
      freshPkg.status === "signed" ? "signed_return_pending" : freshPkg.status === "shipped" ? "in_transit_intercept" : "pending_review";
    const note = params.reason?.trim() || (freshPkg.status === "signed" ? "小程序买家签收后发起退货/售后申请，7 天自动结算已冻结" : freshPkg.status === "shipped" ? "小程序买家在途发起退款申请，已升级在途拦截" : "小程序买家发起退款申请，已冻结封袋与揽收待审核");
    const upd = await atomicPatchStateDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg._id, (cur) => cur.version === freshPkg.version && cur.status === freshPkg.status, (cur) => ({
      ...buildNormalizedPackageAftersalePatch({ pkg: cur, mutateMap: (m) => { m[ord._id] = "pending_review"; }, forcedState: nextAftersaleState, now, note }),
      version: cur.version + 1, updatedAt: now,
    }));
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态并发变更，请重试提交退款");
    return { refDoc: txRefDoc, pkgStatus: freshPkg.status, pkgDoc: upd.doc, assignedWeaverId: freshPkg.assignedWeaverId };
  });
  if (params.logisticsPort && committed.refDoc.trigger === "buyer_in_making" && (committed.pkgStatus === "ready_to_ship" || committed.pkgStatus === "manual_hold")) {
    await cancelLockedRefundPickupBestEffort(db, { refDoc: committed.refDoc, pkg: committed.pkgDoc, logisticsPort: params.logisticsPort, nowUtcMs: now });
  }
  if (committed.pkgStatus === "making" && committed.assignedWeaverId) await compactWeaverQueue(db, committed.assignedWeaverId, now);
  await ensureIdempotentAlertTicket(db, { _id: `tkt_mp_refund_req_${rId}`, userId: asUserId(params.buyerUserId), role: "buyer", type: "after_sale", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `小程序买家申请退款（退款单 ${rId}，订单 ${ord._id}，包裹 ${pkg._id} 状态 ${committed.pkgStatus}）：${params.reason || "未填写原因"}，请尽快审核处理` });
  await emitAdminSystemAlert(db, { alertId: `alert_mp_refund_req_${rId}`, scene: "mp_buyer_refund_requested", nowUtcMs: now, payload: { refundId: rId, orderId: ord._id, packageId: pkg._id, pkgStatus: committed.pkgStatus, trigger: committed.refDoc.trigger } });
  return committed.refDoc;
}

async function cancelLockedRefundPickupBestEffort(
  db: DbAdapter,
  p: { refDoc: RefundDoc; pkg: OrderPackageDoc; logisticsPort: Pick<LogisticsPort, "cancelPickup">; nowUtcMs: number; settleDlqOnCancel?: boolean; maxAttempts?: number },
): Promise<{ gatewayClass?: ReturnType<typeof classifyGatewayError> }> {
  const { refDoc, pkg, logisticsPort, nowUtcMs } = p;
  let dlqId: NotificationDoc["_id"];
  try {
    dlqId = refundCancelDlqId(refDoc._id);
  } catch (idErr: unknown) {
    console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "cancelLockedRefundPickup.dlqIdFailed", refundId: refDoc._id, message: idErr instanceof Error ? idErr.message : String(idErr) }));
    return {};
  }
  let res: Awaited<ReturnType<typeof cancelScheduledMpPickupForRefund>>;
  try {
    res = await cancelScheduledMpPickupForRefund(db, pkg, logisticsPort, nowUtcMs, refDoc.trigger, {
      refundId: refDoc._id,
      requirePendingFreeze: true,
      maxAttempts: p.maxAttempts,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const cls = classifyGatewayError(err);
    const d = err instanceof AppError && err.details && typeof err.details === "object" && !Array.isArray(err.details) ? err.details : undefined;
    const taskId = d && "taskId" in d && typeof d.taskId === "string" ? d.taskId : undefined;
    const kuaidi100OrderId = d && "orderId" in d && typeof d.orderId === "string" ? d.orderId : undefined;
    try {
      await recordDeadLetter(db, {
        id: dlqId, service: "kuaidi100", operation: "cancel_refund_pickup", targetId: taskId ?? pkg._id, errorMessage: msg,
        payload: { packageId: pkg._id, refundId: refDoc._id, orderId: refDoc.orderId, ...(taskId ? { taskId } : {}), ...(kuaidi100OrderId ? { kuaidi100OrderId } : {}), reason: "buyer_refund_requested_auto_cancel" },
        nowUtcMs,
      });
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_kd100_refund_cancel_${dlqId.slice("dlq_kuaidi100_cancel_refund_pickup_".length)}`, userId: pkg.assignedWeaverId ?? pkg.buyerUserId ?? "admin",
        role: pkg.assignedWeaverId ? "weaver" : "buyer", type: "after_sale", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical",
        content: `买家申请退款（退款单 ${refDoc._id}，包裹 ${pkg._id}）已冻结包裹，但自动取消快递100上门取件（任务 ${taskId ?? "-"}）失败：${msg}，已转死信并交由巡检重试`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_kd100_refund_cancel_${dlqId.slice("dlq_kuaidi100_cancel_refund_pickup_".length)}`, scene: "kuaidi100_refund_cancel_failed", nowUtcMs,
        payload: { refundId: refDoc._id, orderId: refDoc.orderId, packageId: pkg._id, ...(taskId ? { taskId } : {}), error: msg },
      });
    } catch (alertErr: unknown) {
      console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "cancelLockedRefundPickup.alertFailed", refundId: refDoc._id, packageId: pkg._id, message: alertErr instanceof Error ? alertErr.message : String(alertErr) }));
    }
    return { gatewayClass: cls };
  }
  if (p.settleDlqOnCancel) {
    if (res.status === "cancelled") {
      await settleRefundCancelDlqSafely(db, dlqId, `已自动补撤退款冻结包裹 ${pkg._id} 的快递100取件任务 ${res.taskId}`, nowUtcMs);
    } else if (res.status === "already_cleared") {
      await settleRefundCancelDlqSafely(db, dlqId, `取件任务 ${res.taskId ?? "-"} 已取消或运单已重置，关闭撤件死信`, nowUtcMs);
    } else if (res.status === "rejected_after_cancel") {
      await settleRefundCancelDlqSafely(db, dlqId, `退款单 ${refDoc._id} 已驳回且旧取件任务 ${res.taskId} 已撤销，运单已重置待重约`, nowUtcMs);
    }
  }
  return {};
}

async function settleOrphanRefundCancelDlqs(db: DbAdapter, nowUtcMs: number, limit: number, deadline?: number): Promise<void> {
  const openDlqs = await db.findWhere<NotificationDoc>(
    COLLECTIONS.NOTIFICATIONS,
    { channel: "system_alert", scene: DLQ_SCENE, status: "queued" },
    (n) => n.payload?.service === "kuaidi100" && n.payload?.operation === "cancel_refund_pickup",
    { limit },
  );
  if (openDlqs.length === 0) return;
  const metaOf = (n: NotificationDoc) => {
    const m = n.payload?.meta;
    return m && typeof m === "object" && !Array.isArray(m) ? Object.fromEntries(Object.entries(m)) : undefined;
  };
  const metas = openDlqs.map((n) => ({ n, m: metaOf(n) }));
  const pkgIds = [...new Set(metas.map(({ m }) => (typeof m?.packageId === "string" ? m.packageId : "")).filter(Boolean))].map((id) => asPackageId(id));
  const refIds = [...new Set(metas.map(({ m }) => (typeof m?.refundId === "string" ? m.refundId : "")).filter(Boolean))].map((id) => asRefundId(id));
  const [pkgMap, shipMap, refMap] = await Promise.all([
    pkgIds.length > 0 ? getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pkgIds) : Promise.resolve(new Map<string, OrderPackageDoc>()),
    pkgIds.length > 0 ? getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, pkgIds.map((id) => shipmentId(id))) : Promise.resolve(new Map<string, ShipmentDoc>()),
    refIds.length > 0 ? getManyByIds<RefundDoc>(db, COLLECTIONS.REFUNDS, refIds) : Promise.resolve(new Map<string, RefundDoc>()),
  ]);
  for (const { n, m } of metas) {
    if (deadline !== undefined && Date.now() >= deadline) break;
    const pkgId = typeof m?.packageId === "string" ? m.packageId : "";
    const refId = typeof m?.refundId === "string" ? m.refundId : "";
    const pkg = pkgId ? pkgMap.get(pkgId) : undefined;
    const ship = pkgId ? shipMap.get(shipmentId(asPackageId(pkgId))) : undefined;
    const ref = refId ? refMap.get(refId) : undefined;
    let detail: string | undefined;
    if (refId && (!ref || ref.status !== "pending_review")) detail = `关联退款单 ${refId} 已流转至 ${ref?.status ?? "missing"}，关闭撤件死信`;
    else if (!pkg || pkg.status === "cancelled_made" || pkg.status === "cancelled_full" || pkg.status === "shipped" || pkg.status === "signed") detail = `包裹 ${pkgId || "-"} 已处于 ${pkg?.status ?? "missing"}，无需继续自动撤件`;
    else if (!ship || ship.status === "cancelled" || ship.status === "in_transit" || ship.status === "signed" || (ship.status === "ready_to_ship" && !ship.kuaidi100TaskId)) detail = `运单已处于 ${ship?.status ?? "missing"}，无需继续自动撤件`;
    if (detail) await settleRefundCancelDlqSafely(db, n._id, detail, nowUtcMs);
  }
}

async function retryPendingRefundPickupCancels(
  db: DbAdapter,
  logisticsPort: Pick<LogisticsPort, "cancelPickup">,
  nowUtcMs: number,
  opts: { cutoff: number; limit: number; deadline?: number },
): Promise<void> {
  const maxScan = Math.min(Math.max(opts.limit * 5, 200), 1000);
  const seenShipIds = new Set<string>();
  const targets: OrderPackageDoc[] = [];
  let cursor: AscKeysetCursor | undefined, totalScanned = 0;
  while (totalScanned < maxScan && targets.length < opts.limit) {
    if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
    const curCursor = cursor;
    const page = await db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", ...(curCursor ? { updatedAt: { $gte: curCursor.value } } : {}) },
      (s) => isAfterAscKeysetCursor(curCursor, s.updatedAt, s._id) && !seenShipIds.has(s._id) && Boolean(s.kuaidi100TaskId),
      { orderBy: { field: "updatedAt", direction: "asc" }, limit: opts.limit },
    );
    if (page.length === 0) break;
    const remaining = maxScan - totalScanned;
    const batch = page.length > remaining ? page.slice(0, remaining) : page;
    cursor = advanceAscKeysetCursor(curCursor, batch, (s) => s.updatedAt);
    for (const s of batch) seenShipIds.add(s._id);
    totalScanned += batch.length;
    const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, batch.map((s) => s.packageId));
    for (const ship of batch) {
      const pkg = pkgMap.get(ship.packageId);
      if (pkg && pkg.channel === "mp_wechat" && (pkg.status === "ready_to_ship" || pkg.status === "manual_hold") && pkg.aftersaleState === "pending_review") {
        targets.push(pkg);
        if (targets.length >= opts.limit) break;
      }
    }
    if (page.length < opts.limit) break;
  }
  if (targets.length > 0) {
    const pkgById = new Map(targets.map((p) => [p._id, p]));
    const openRefs = (await findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "packageId", targets.map((p) => p._id), { status: "pending_review" }))
      .filter((r) => r.channel === "mp_wechat" && r.trigger === "buyer_in_making" && r.createdAt <= opts.cutoff);
    if (openRefs.length > 0) {
      const dlqMap = await getManyByIds<NotificationDoc>(db, COLLECTIONS.NOTIFICATIONS, openRefs.map((r) => refundCancelDlqId(r._id)));
      openRefs.sort((a, b) => (dlqMap.get(refundCancelDlqId(a._id))?.updatedAt ?? 0) - (dlqMap.get(refundCancelDlqId(b._id))?.updatedAt ?? 0) || a.createdAt - b.createdAt);
      for (const ref of openRefs) {
        if (opts.deadline !== undefined && Date.now() >= opts.deadline) break;
        const pkg = pkgById.get(ref.packageId);
        if (!pkg) continue;
        const out = await cancelLockedRefundPickupBestEffort(db, { refDoc: ref, pkg, logisticsPort, nowUtcMs, settleDlqOnCancel: true, maxAttempts: 1 });
        if (out.gatewayClass === "circuit_open") break;
      }
    }
  }
  await settleOrphanRefundCancelDlqs(db, nowUtcMs, opts.limit, opts.deadline);
}

export async function reconcileStuckRefundingDocs(
  db: DbAdapter,
  paymentPort: Pick<PaymentPort, "initiateRefund" | "queryRefund">,
  nowUtcMs: number = Date.now(),
  opts: { minAgeMs?: number; limit?: number; logisticsPort?: LogisticsPort; excludeIds?: ReadonlySet<string>; maxDurationMs?: number } = {},
): Promise<{ checked: number; completed: number; failed: number; stillProcessing: number; errors: Array<{ refundId: string; error: string }>; processedIds: string[] }> {
  const limit = safeSweepLimit(opts.limit, 50);
  const cutoff = nowUtcMs - (opts.minAgeMs ?? 5 * MINUTE_MS);
  const totalBudgetMs = opts.maxDurationMs ? Math.max(500, opts.maxDurationMs) : undefined;
  const deadline = totalBudgetMs ? Date.now() + totalBudgetMs : undefined;
  if (opts.logisticsPort) {
    const pickupBudgetMs = totalBudgetMs ? Math.min(5_000, Math.floor(totalBudgetMs * 0.25)) : undefined;
    const pickupDeadline = pickupBudgetMs ? Date.now() + pickupBudgetMs : undefined;
    try {
      await retryPendingRefundPickupCancels(db, opts.logisticsPort, nowUtcMs, { cutoff, limit, deadline: pickupDeadline });
    } catch (retryErr: unknown) {
      console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "reconcileStuckRefundingDocs.pickupCancelRetryFailed", message: retryErr instanceof Error ? retryErr.message : String(retryErr) }));
    }
  }
  const stuck = await db.findWhere<RefundDoc>(
    COLLECTIONS.REFUNDS,
    { status: "refunding", createdAt: { $lte: cutoff } },
    (r) => r.channel === "mp_wechat" && (!opts.excludeIds?.size || !opts.excludeIds.has(r._id)),
    { orderBy: { field: "createdAt", direction: "asc" }, limit },
  );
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
      const curRef = (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, ref._id)) ?? ref;
      if (curRef.status === "succeeded") { completed++; continue; }
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ refundId: ref._id, error: msg });
      if (curRef.status === "failed") {
        failed++;
        await raiseRefundFailedAlert(db, curRef, msg, nowUtcMs);
      } else {
        stillProcessing++;
        await emitRefundAlert(db, curRef, nowUtcMs, {
          ticketId: `tkt_wx_refund_reconcile_${ref._id}`, alertId: `alert_wx_refund_reconcile_${ref._id}`, scene: "wx_refund_reconcile_error",
          content: `微信退款单 ${ref._id}（订单 ${curRef.orderId}）巡检核销异常：${msg}，当前仍停留在 ${curRef.status}，请核实微信支付退款状态`,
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

const INVALID_PASSPORT_PKG_STATUSES = new Set<OrderPackageDoc["status"]>([
  "cancelled_full", "cancelled_made", "quality_refunded", "returned", "lost_compensated",
]);

function extractBagQrCodeInput(raw: string): string {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  if (/^https?:\/\//i.test(trimmed) && URL.canParse(trimmed)) {
    const u = new URL(trimmed);
    const q = (u.searchParams.get("code") ?? u.searchParams.get("bagQrCode") ?? "").trim();
    if (q) return q;
  }
  return trimmed;
}

export async function claimBuyerPassport(
  db: DbAdapter,
  params: { buyerUserId: string; bagQrCode: string; nowUtcMs?: number },
): Promise<BuyerPassportClaimView> {
  const now = params.nowUtcMs ?? Date.now();
  const buyerId = asUserId(params.buyerUserId);
  const parsedCode = extractBagQrCodeInput(params.bagQrCode);
  if (!parsedCode || parsedCode.length > 64) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供有效的袋卡二维码编号");
  const sticker = (await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(parsedCode)))
    ?? (parsedCode !== parsedCode.toUpperCase() ? await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(parsedCode.toUpperCase())) : null);
  if (!sticker) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到该袋卡编号，请核对后重试");
  if (sticker.status !== "bound" || !sticker.boundPackageId) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该袋卡尚未绑定已完成封袋的作品，暂不可认领护照");
  }
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, sticker.boundPackageId);
  if (!pkg || pkg.bagQrCode !== sticker.code) throw new AppError(ERROR_CODES.NOT_FOUND, "袋卡关联作品信息异常，请联系客服核查");
  const assertPassportEligible = (stk: BagStickerDoc, p: OrderPackageDoc): void => {
    if (INVALID_PASSPORT_PKG_STATUSES.has(p.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该袋卡对应订单已取消或退货，无法认领作品护照");
    if (p.buyerUserId && p.buyerUserId !== buyerId) throw new AppError(ERROR_CODES.FORBIDDEN, "该袋卡归属其他买家订单，无法跨账号认领");
    if (p.assignedWeaverId === buyerId || stk.weaverId === buyerId) throw new AppError(ERROR_CODES.FORBIDDEN, "手艺人本人无法认领自己制作的作品护照");
  };
  assertPassportEligible(sticker, pkg);

  const claimOutcome = await db.transaction(async (tx) => {
    const freshStk = await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, sticker._id);
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshStk || freshStk.status !== "bound" || freshStk.boundPackageId !== freshPkg?._id || !freshPkg || freshPkg.bagQrCode !== freshStk.code) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "袋卡绑定状态已变化，请刷新重试");
    }
    assertPassportEligible(freshStk, freshPkg);
    const stkOwner = freshStk.passportClaimedByUserId, pkgOwner = freshPkg.passportClaimedByUserId;
    if ((stkOwner && stkOwner !== buyerId) || (pkgOwner && pkgOwner !== buyerId)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "该袋卡作品护照已被其他买家认领");
    }
    if (stkOwner && pkgOwner) {
      return { alreadyClaimed: true, claimedAt: freshStk.passportClaimedAt ?? freshPkg.passportClaimedAt ?? now, pkg: freshPkg, weaverId: freshPkg.assignedWeaverId ?? freshStk.weaverId };
    }
    const claimAt = freshStk.passportClaimedAt ?? freshPkg.passportClaimedAt ?? now;
    if (!stkOwner) {
      const stkUpd = await atomicPatchStateDoc(tx, COLLECTIONS.BAG_STICKERS, freshStk._id, (cur) => cur.version === freshStk.version && !cur.passportClaimedByUserId, (cur) => ({ passportClaimedByUserId: buyerId, passportClaimedAt: claimAt, version: cur.version + 1 }));
      if (!stkUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "袋卡认领发生并发冲突，请重试");
    }
    if (!pkgOwner) {
      const pkgUpd = await atomicPatchStateDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg._id, (cur) => cur.version === freshPkg.version && !cur.passportClaimedByUserId, (cur) => ({ passportClaimedByUserId: buyerId, passportClaimedAt: claimAt, version: cur.version + 1, updatedAt: now }));
      if (!pkgUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "作品护照认领发生并发冲突，请重试");
    }
    return { alreadyClaimed: Boolean(stkOwner || pkgOwner), claimedAt: claimAt, pkg: freshPkg, weaverId: freshPkg.assignedWeaverId ?? freshStk.weaverId };
  });

  const committedPkg = claimOutcome.pkg;
  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, claimOutcome.weaverId);
  const proj = projectDoubleBlindWeaverIdentity(weaver ?? undefined);
  return {
    bagQrCode: sticker.code,
    packageId: committedPkg._id,
    claimedAt: claimOutcome.claimedAt,
    alreadyClaimed: claimOutcome.alreadyClaimed,
    weaverProvince: proj.weaverProvince ?? "",
    weaverShortCode: proj.weaverShortCode ?? "",
    weaverDisplayLabel: proj.weaverDisplayLabel ?? "",
    items: committedPkg.itemsSnapshot.map((it) => ({ skuCode: it.skuCode, ...(it.skuName ? { skuName: it.skuName } : {}), qty: it.qty })),
    ...(committedPkg.shippedAt ? { shippedAt: committedPkg.shippedAt } : {}),
    ...(committedPkg.signedAt ? { signedAt: committedPkg.signedAt } : {}),
    canRepeatOrder: Boolean(proj.weaverShortCode && weaver?.funnelStage === "approved" && weaver.exitStatus !== "exiting" && weaver.exitStatus !== "exited"),
  };
}

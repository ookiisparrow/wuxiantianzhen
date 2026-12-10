import crypto from "node:crypto";
import {
  COLLECTIONS, DAY_MS, MINUTE_MS, AppError, ERROR_CODES, ZERO_FEN,
  addFen, asNonNegativeFen, asPositiveFen, formatCstYmd, mulFen, subFen,
  SHIPMENT_STATUS_SPEC, LEDGER_ACCOUNT_CODES, canTransition,
  type Fen, type AddressDoc, type ExternalOrderIndexDoc, type LedgerLine, type NotificationDoc, type OrderDoc,
  type OrderPackageDoc, type PackageItemSnapshot, type PaymentDoc, type PhotoReviewDoc, type ProductDoc,
  type RefundDoc, type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc,
  type SystemConfigDoc, type UserDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import { evaluateStyleSellabilityBatch, type ProductSellabilityResult } from "../kit/capacity.ts";
import { runBounded } from "../kit/concurrency.ts";
import { readConfigValue } from "../kit/config.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../kit/eligibility.ts";
import {
  externalOrderIndexId, ledgerKeyCourierClaim, ledgerKeyLossComp, ledgerKeyPay, ledgerKeyQualityRefund,
  ledgerKeyReturnAdvance, ledgerKeyReturnResaleBalance, newOrderId, newPackageId, paymentId, refundId, shipmentId,
} from "../kit/ids.ts";
import { accrueSettledPackage, postLedgerEntry, postLedgerPair } from "../kit/ledger.ts";
import {
  buildPackageItemSnapshot, cancelPackageShipmentAndStickerTx,
  cancelPendingDispatchOfferTx, closeOpenQcReviewsTx, detachOrderFromItems, sumPackageCraftAndYarn,
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import {
  STOCK_RESERVE_TTL_MS, commitPaidStockReservationStrict, findStockDocIdForOrderReservation,
  registerCancelledPackageToWeaverStock, releaseStockReservationForOrderOrPackage, reserveReadyStock,
} from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import type { LogisticsPort, PaymentPort, PaymentRefundStatus } from "../ports/index.ts";

const BATCH_CONCURRENCY = 16;
const DEFAULT_DOUYIN_RETURN_ADVANCE_BP = 5000;
const UNPAID_ORDER_CLOSE_GRACE_MS = 10 * MINUTE_MS;
const IN_MAKING_STATUSES: readonly OrderPackageDoc["status"][] = ["making", "photo_review", "awaiting_seal", "ready_to_ship"];

const REFUND_TRIGGER_RULES: Record<
  Exclude<RefundDoc["trigger"], "buyer_pre_dispatch">,
  { allowedFrom: readonly OrderPackageDoc["status"][]; toStatus: OrderPackageDoc["status"] }
> = {
  quality_defect: { allowedFrom: ["signed"], toStatus: "quality_refunded" },
  logistics_loss: { allowedFrom: ["shipped"], toStatus: "lost_compensated" },
  in_transit_intercept: { allowedFrom: ["shipped"], toStatus: "cancelled_made" },
  buyer_in_making: { allowedFrom: [...IN_MAKING_STATUSES, "manual_hold"], toStatus: "cancelled_made" },
  buyer_return_7d: { allowedFrom: ["signed"], toStatus: "returned" },
};

function assertRefundTriggerAllowed(trigger: RefundDoc["trigger"], pkgStatus: OrderPackageDoc["status"]): void {
  const rule = trigger === "buyer_pre_dispatch" ? undefined : REFUND_TRIGGER_RULES[trigger];
  if (!rule || !rule.allowedFrom.includes(pkgStatus)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkgStatus}) 不支持退款类型 (${trigger})`);
  }
}

export function isMpSellableStockWeaver(
  w: UserDoc | undefined,
  nowUtcMs: number,
  excludeBuyerId?: string,
): boolean {
  if (!w) return true;
  if (excludeBuyerId && w._id === excludeBuyerId) return false;
  if (w.funnelStage !== "approved") return false;
  if (w.exitStatus === "exiting" || w.exitStatus === "exited") return false;
  if (w.acceptingOrders !== true) return false;
  if (w.pauseUntil !== undefined && w.pauseUntil > nowUtcMs) return false;
  if (w.penaltyPauseUntil !== undefined && w.penaltyPauseUntil > nowUtcMs) return false;
  if ((w.restDays ?? []).includes(formatCstYmd(nowUtcMs))) return false;
  if ((w.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) return false;
  return true;
}

async function evaluateProductSellability(
  db: DbAdapter,
  prod: ProductDoc,
  params: { buyerUserId?: string; qty: number; mpHorizonDays?: number; nowUtcMs: number },
): Promise<ProductSellabilityResult> {
  const rawStocks = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK, { skuCode: prod.skuCode, availableQty: { $gt: 0 } }, (s) => s.weaverId !== params.buyerUserId,
  );
  const stockWeaverMap = rawStocks.length > 0
    ? await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, rawStocks.map((s) => s.weaverId))
    : new Map<string, UserDoc>();
  const stocks = rawStocks.filter((s) => isMpSellableStockWeaver(stockWeaverMap.get(s.weaverId), params.nowUtcMs, params.buyerUserId));

  const style = prod.saleType === "ready_stock" ? null : await db.get<StyleDoc>(COLLECTIONS.STYLES, prod.skuCode);
  const needsCap =
    prod.saleType !== "ready_stock" &&
    Boolean(style && style.status === "active" && Number.isSafeInteger(style.standardMin * params.qty) && style.standardMin * params.qty > 0);

  const [rawWeavers, inFlightPkgs, enrollments] = needsCap
    ? await Promise.all([
        db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }, (u) => u._id !== params.buyerUserId),
        db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: ["confirming", "waiting_dispatch", "offered", "making", "photo_review"] } }),
        style!.requiresEnrollment
          ? db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { skuCode: style!._id, status: "certified" })
          : Promise.resolve([] as StyleEnrollmentDoc[]),
      ])
    : [[] as UserDoc[], [] as OrderPackageDoc[], [] as StyleEnrollmentDoc[]];
  const weavers = rawWeavers.filter((u) => (u.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE);

  return evaluateStyleSellabilityBatch({
    products: [prod], styleMap: style ? new Map([[style._id, style]]) : new Map(),
    weavers, inFlightPkgs, stocks, enrollments,
    buyerUserId: params.buyerUserId, qty: params.qty, horizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs,
  })[prod._id]!;
}

async function callWxInitiateRefund(
  db: DbAdapter,
  paymentPort: Pick<PaymentPort, "initiateRefund">,
  p: { orderId: string; outRefundNo: string; refundFen: Fen; totalFen: Fen; reason: string; errorPrefix?: string },
): Promise<{ wxRefundId?: string; status?: PaymentRefundStatus }> {
  const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(p.orderId));
  const gw = await paymentPort.initiateRefund({
    mchId: payDoc?.mchId ?? "MCH_DEFAULT",
    outTradeNo: payDoc?.outTradeNo ?? `WXTZ_${p.orderId}`,
    outRefundNo: p.outRefundNo,
    refundFen: p.refundFen,
    totalFen: p.totalFen,
    reason: p.reason,
  });
  if (gw.status === "ABNORMAL" || gw.status === "CLOSED") {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${p.errorPrefix ?? "微信退款网关返回异常状态"}：${gw.status}`);
  }
  return { wxRefundId: gw.wxRefundId ?? gw.refundId, status: gw.status };
}

async function saveRefundingWxIdIfPresent(db: DbAdapter, refDoc: RefundDoc, wxRefundId: string | undefined): Promise<RefundDoc> {
  if (!wxRefundId || wxRefundId === refDoc.wxRefundId) return refDoc;
  const upd = await db.atomicUpdate<RefundDoc>(
    COLLECTIONS.REFUNDS,
    refDoc._id,
    (cur) => cur.status === "refunding",
    (cur) => ({ ...cur, wxRefundId, version: cur.version + 1 }),
  );
  return upd.updated && upd.doc ? upd.doc : { ...refDoc, wxRefundId };
}

async function executeWxRefundWithRevert<T>(db: DbAdapter, refDoc: RefundDoc, now: number, work: () => Promise<T>): Promise<T> {
  try { return await work(); } catch (gwErr) {
    await transitionDoc(db, COLLECTIONS.REFUNDS, refDoc, "failed", undefined, now);
    throw gwErr;
  }
}

async function markShipmentLostTx(tx: DbAdapter, pkgId: string, now: number): Promise<void> {
  const curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  if (curShip && canTransition(SHIPMENT_STATUS_SPEC, curShip.status, "lost_or_damaged")) {
    await transitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "lost_or_damaged", undefined, now);
  }
}

async function markOrdersRefundedTx(tx: DbAdapter, orderIds: readonly string[], now: number): Promise<void> {
  for (const oid of orderIds) {
    await tx.atomicUpdate<OrderDoc>(
      COLLECTIONS.ORDERS, oid, (cur) => cur.status !== "refunded", (cur) => ({ ...cur, status: "refunded", updatedAt: now }),
    );
  }
}

async function accrueLostPackageForWeaverTx(tx: DbAdapter, pkg: OrderPackageDoc, now: number, shipHint?: ShipmentDoc | null): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  const shipDoc = shipHint !== undefined ? shipHint : await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  const selfShipReimb = shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen ? shipDoc.selfShipReimbFen : ZERO_FEN;
  await accrueSettledPackage(tx, {
    packageId: pkg._id, weaverId: pkg.assignedWeaverId, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
    craftFeeFen: craftTotal, weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: yarnAccrualTotal, selfShipReimbFen: selfShipReimb, nowUtcMs: now,
  });
}

function sumOrdersPaidFen(orderIds: readonly string[], orderMap: ReadonlyMap<string, OrderDoc>): Fen {
  let total: Fen = ZERO_FEN;
  for (const oid of orderIds) { const ord = orderMap.get(oid); if (ord) total = addFen(total, ord.totalPaidFen); }
  return total;
}

async function findExistingMpPackageOrThrow(
  db: DbAdapter,
  orderId: string,
  deterministicPkgId: string,
): Promise<{ packageId: string; alreadyProcessed: true }> {
  const existingByDet = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
  if (existingByDet) return { packageId: existingByDet._id, alreadyProcessed: true };
  const existingPkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { orderIds: orderId }, undefined, { limit: 1 });
  if (existingPkgs[0]) return { packageId: existingPkgs[0]._id, alreadyProcessed: true };
  throw new AppError(ERROR_CODES.CAS_CONFLICT, `订单 ${orderId} 已非待支付状态，无法重复入账建包`);
}

export async function checkProductSellability(
  db: DbAdapter,
  params: { productId: string; buyerUserId?: string; qty?: number; mpHorizonDays?: number; nowUtcMs?: number },
): Promise<{ sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale" }> {
  const qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");
  const prod = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId);
  if (!prod || !prod.isOnSale) return { sellable: false, availableReadyUnits: 0, reason: "off_sale" };

  const res = await evaluateProductSellability(db, prod, {
    buyerUserId: params.buyerUserId, qty, mpHorizonDays: params.mpHorizonDays, nowUtcMs: params.nowUtcMs ?? Date.now(),
  });
  return res.reason
    ? { sellable: res.sellable, availableReadyUnits: res.availableReadyUnits, reason: res.reason }
    : { sellable: res.sellable, availableReadyUnits: res.availableReadyUnits };
}

/** Creates a Mini-Program buyer order with atomic 15-min ready-stock reservation lock when needed. */
export async function createMpBuyerOrder(
  db: DbAdapter,
  params: {
    buyerUserId: string;
    productId: string;
    receiverAddrId: string;
    qty?: number;
    referrerCreatorId?: string;
    idempotencyKey?: string;
    legalEntityId?: string;
    mchId: string;
    mpHorizonDays?: number;
    nowUtcMs?: number;
  },
): Promise<{
  order: OrderDoc;
  payment: PaymentDoc;
  reservedStockWeaverId?: string;
  reservedStockDocId?: string;
  timeExpireIso: string;
}> {
  const now = params.nowUtcMs ?? Date.now();
  const qty = params.qty ?? 1;
  if (!Number.isInteger(qty) || qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "购买数量须为正整数");

  const cleanIdem = params.idempotencyKey?.trim();
  const ordId = cleanIdem
    ? `ord_idem_${crypto.createHash("sha256").update(`${params.buyerUserId}::${cleanIdem}`).digest("hex").slice(0, 20)}`
    : newOrderId();

  if (cleanIdem) {
    const existingOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
    if (existingOrd) {
      if (existingOrd.buyerUserId !== params.buyerUserId) {
        throw new AppError(ERROR_CODES.FORBIDDEN, "幂等单号归属不匹配");
      }
      const existingPay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, existingOrd.paymentId ?? paymentId(ordId));
      if (existingPay) {
        return {
          order: existingOrd,
          payment: existingPay,
          ...(existingOrd.reservedStockDocId ? { reservedStockDocId: existingOrd.reservedStockDocId } : {}),
          timeExpireIso: new Date(existingOrd.createdAt + STOCK_RESERVE_TTL_MS).toISOString(),
        };
      }
    }
  }

  const [prod, addr] = await Promise.all([
    db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId),
    db.get<AddressDoc>(COLLECTIONS.ADDRESSES, params.receiverAddrId),
  ]);
  if (!prod || !prod.isOnSale) throw new AppError(ERROR_CODES.NOT_FOUND, "商品不存在或已下架");
  if (!addr || addr.ownerUserId !== params.buyerUserId || addr.type !== "buyer_recv") throw new AppError(ERROR_CODES.FORBIDDEN, "收货地址无效");

  const check = await evaluateProductSellability(db, prod, {
    buyerUserId: params.buyerUserId, qty, mpHorizonDays: params.mpHorizonDays, nowUtcMs: now,
  });
  if (!check.sellable) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "当前产能已满，暂时售罄，可预约到货提醒");

  const totalPaid = addFen(prod.buyerShipFeeFen, mulFen(prod.priceFen, qty));
  const payId = paymentId(ordId);
  const timeExpireIso = new Date(now + STOCK_RESERVE_TTL_MS).toISOString();
  const paymentDoc: PaymentDoc = {
    _id: payId, orderId: ordId, buyerUserId: params.buyerUserId,
    ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
    mchId: params.mchId, outTradeNo: `WXTZ_${ordId}`, amountFen: totalPaid, status: "init",
  };

  const needsReadyStockLock = prod.saleType === "ready_stock" || check.requiresReadyStockReserve;
  const stockCandidates = needsReadyStockLock
    ? check.stocks.filter((s) => s.availableQty >= qty).sort((a, b) => a.oldestCreatedAt - b.oldestCreatedAt)
    : [];

  const { orderDoc, reservedStockWeaverId, reservedStockDocId } = await db.transaction(async (tx) => {
    let chosenWeaverId: string | undefined;
    let chosenStockDocId: string | undefined;
    if (needsReadyStockLock) {
      for (const candidate of stockCandidates) {
        const r = await reserveReadyStock(tx, { weaverId: candidate.weaverId, skuCode: prod.skuCode, orderId: ordId, qty, nowUtcMs: now });
        if (r.reserved) { chosenWeaverId = candidate.weaverId; chosenStockDocId = r.doc?._id ?? candidate._id; break; }
      }
      if (!chosenWeaverId) throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "现货刚刚被抢光啦，请稍后再试");
    }

    const nextOrderDoc: OrderDoc = {
      _id: ordId, channel: "mp_wechat", ...(params.legalEntityId ? { legalEntityId: params.legalEntityId } : {}),
      buyerUserId: params.buyerUserId, referrerCreatorId: params.referrerCreatorId, receiverAddrId: addr._id,
      productId: prod._id, skuCode: prod.skuCode, qty, totalPaidFen: totalPaid, buyerShipFeeFen: prod.buyerShipFeeFen,
      paymentId: payId, ...(chosenStockDocId ? { reservedStockDocId: chosenStockDocId } : {}),
      status: "unpaid", createdAt: now, updatedAt: now,
    };
    await tx.insert(COLLECTIONS.ORDERS, nextOrderDoc);
    await tx.insert(COLLECTIONS.PAYMENTS, paymentDoc);
    return { orderDoc: nextOrderDoc, reservedStockWeaverId: chosenWeaverId, reservedStockDocId: chosenStockDocId };
  }).catch(async (err) => {
    if (cleanIdem) {
      const racedOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, ordId);
      const racedPay = racedOrd ? await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, racedOrd.paymentId ?? paymentId(ordId)) : null;
      if (racedOrd && racedPay && racedOrd.buyerUserId === params.buyerUserId) {
        return {
          orderDoc: racedOrd,
          reservedStockWeaverId: undefined,
          reservedStockDocId: racedOrd.reservedStockDocId,
        };
      }
    }
    const errText = `${typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code ?? "") : ""} ${err instanceof Error ? err.message : String(err)}`;
    const isTxConflict = /TRANSACTION_CONFLICT|DATABASE_TRANSACTION_CONFLICT|\b40001\b|\b40P01\b|serialization_failure|deadlock detected/i.test(errText);
    if (isTxConflict && needsReadyStockLock) {
      const freshStocks = await getManyByIds<WeaverStockDoc>(
        db,
        COLLECTIONS.WEAVER_STOCK,
        stockCandidates.map((s) => s._id),
      );
      const anyRemaining = [...freshStocks.values()].some((s) => s.availableQty >= qty);
      if (!anyRemaining) {
        throw new AppError(ERROR_CODES.INSUFFICIENT_STOCK, "现货刚刚被抢光啦，请稍后再试");
      }
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "当前抢购人数较多，请稍后再试");
    }
    throw err;
  });

  const finalPayment = (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ordId))) ?? paymentDoc;
  return {
    order: orderDoc, payment: finalPayment, reservedStockWeaverId,
    ...(reservedStockDocId ? { reservedStockDocId } : {}), timeExpireIso,
  };
}

/** Idempotent WeChat Pay callback: marks paid, posts ledger, creates package (`manual_hold` on expired ready stock or late pay after close). */
export async function handleWxPaySuccessWebhook(
  db: DbAdapter,
  params: { orderId: string; wxTransactionId: string; nowUtcMs?: number },
): Promise<{
  packageId: string;
  alreadyProcessed: boolean;
  manualHoldReason?: "ready_stock_expired_after_pay" | "late_pay_after_close";
}> {
  const now = params.nowUtcMs ?? Date.now();
  const deterministicPkgId = `pkg_mp_${params.orderId}`;

  const preOrd = await db.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
  if (!preOrd) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
  if (preOrd.status !== "unpaid" && preOrd.status !== "closed") {
    return findExistingMpPackageOrThrow(db, params.orderId, deterministicPkgId);
  }

  const preProd = preOrd.productId ? await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, preOrd.productId) : null;
  const preStockDocId =
    preOrd.reservedStockDocId ??
    (preProd?.saleType === "ready_stock" ? await findStockDocIdForOrderReservation(db, params.orderId) : undefined);

  const txResult = await db.transaction(async (tx) => {
    const ord = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, params.orderId);
    if (!ord) throw new AppError(ERROR_CODES.NOT_FOUND, "Order not found");
    const isLateClosedRecovery = ord.status === "closed";

    const claim = await tx.atomicUpdate<OrderDoc>(
      COLLECTIONS.ORDERS,
      ord._id,
      (cur) => cur.status === "unpaid" || cur.status === "closed",
      (cur) => ({ ...cur, status: "paid", paidAt: now, updatedAt: now }),
    );
    if (!claim.updated) {
      const existingByDet = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
      return existingByDet ? { packageId: existingByDet._id, alreadyProcessed: true } : null;
    }

    const payDoc = await tx.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
    if (payDoc && (payDoc.status === "init" || payDoc.status === "closed")) {
      await tx.put<PaymentDoc>(COLLECTIONS.PAYMENTS, {
        ...payDoc, wxTransactionId: params.wxTransactionId, status: "paid", paidAt: now, rawNotifyAt: now,
      });
    }

    await postLedgerPair(tx, {
      _id: ledgerKeyPay(ord._id), eventType: "mp_pay", bizId: ord._id, legalEntityId: ord.legalEntityId,
      debitAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, creditAccount: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES,
      amountFen: ord.totalPaidFen, memo: `小程序订单 ${ord._id} 微信支付收款`, createdAt: now,
    });

    const [style, prod, addr] = await Promise.all([
      tx.get<StyleDoc>(COLLECTIONS.STYLES, ord.skuCode),
      ord.productId ? tx.get<ProductDoc>(COLLECTIONS.PRODUCTS, ord.productId) : Promise.resolve(null),
      ord.receiverAddrId ? tx.get<AddressDoc>(COLLECTIONS.ADDRESSES, ord.receiverAddrId) : Promise.resolve(null),
    ]);
    if (!style) throw new AppError(ERROR_CODES.NOT_FOUND, `款式主数据不存在：${ord.skuCode}`);

    const expectsReadyStock = prod?.saleType === "ready_stock" || Boolean(ord.reservedStockDocId);
    let pkgStatus: OrderPackageDoc["status"] = "waiting_dispatch";
    let isReadyStockReuse = false;
    let boundStockDocId: string | undefined;
    let manualHoldReason: "ready_stock_expired_after_pay" | "late_pay_after_close" | undefined;

    if (isLateClosedRecovery) {
      pkgStatus = "manual_hold";
      isReadyStockReuse = false;
      boundStockDocId = preStockDocId;
      manualHoldReason = "late_pay_after_close";
    } else if (expectsReadyStock) {
      const commitRes = await commitPaidStockReservationStrict(tx, {
        orderId: ord._id, packageId: deterministicPkgId, stockDocId: preStockDocId, qty: ord.qty, nowUtcMs: now,
      });
      if (commitRes.status === "committed" || commitRes.status === "reclaimed") {
        isReadyStockReuse = true;
        boundStockDocId = commitRes.stockDocId;
      } else {
        pkgStatus = "manual_hold";
        boundStockDocId = preStockDocId;
        manualHoldReason = "ready_stock_expired_after_pay";
      }
    }

    const existingPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, deterministicPkgId);
    if (!existingPkg) {
      await tx.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
        _id: deterministicPkgId, channel: "mp_wechat", ...(ord.legalEntityId ? { legalEntityId: ord.legalEntityId } : {}),
        poolTarget: "mp", orderIds: [ord._id], externalOrderIds: [], buyerUserId: ord.buyerUserId,
        buyerProvince: addr?.province ?? "", buyerCity: addr?.city ?? "",
        itemsSnapshot: [buildPackageItemSnapshot(style, ord.qty, prod?.saleType ?? "made_to_order")],
        totalMin: style.standardMin * ord.qty, status: pkgStatus, isReadyStockReuse,
        ...(boundStockDocId ? { reservedStockDocId: boundStockDocId } : {}),
        attemptCount: 0, reviewMode: "required", dispatchableAt: now, dueAt: now + 5 * DAY_MS, version: 1, updatedAt: now,
      });
    }

    if (manualHoldReason) {
      const alertId =
        manualHoldReason === "late_pay_after_close"
          ? `ntf_late_pay_${deterministicPkgId}`
          : `ntf_stock_expired_${deterministicPkgId}`;
      if (!(await tx.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertId))) {
        await tx.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
          _id: alertId, userId: "admin", channel: "system_alert", scene: manualHoldReason, skuCode: ord.skuCode,
          status: "queued", payload: { orderId: ord._id, packageId: deterministicPkgId, reservedStockDocId: preStockDocId },
          createdAt: now, updatedAt: now,
        });
      }
    }

    return { packageId: deterministicPkgId, alreadyProcessed: false, ...(manualHoldReason ? { manualHoldReason } : {}) };
  });

  return txResult ?? (await findExistingMpPackageOrThrow(db, params.orderId, deterministicPkgId));
}

export async function sweepExpiredUnpaidOrders(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts: { ttlMs?: number; limit?: number } = {},
): Promise<{ closedOrders: number; releasedStockUnits: number }> {
  const cutoff = nowUtcMs - (opts.ttlMs ?? (STOCK_RESERVE_TTL_MS + UNPAID_ORDER_CLOSE_GRACE_MS));
  const expiredOrders = await db.findWhere<OrderDoc>(
    COLLECTIONS.ORDERS, { status: "unpaid", createdAt: { $lte: cutoff } }, undefined,
    { orderBy: { field: "createdAt", direction: "asc" }, limit: Math.max(1, Math.trunc(opts.limit ?? 100)) },
  );
  if (expiredOrders.length === 0) return { closedOrders: 0, releasedStockUnits: 0 };

  let closedOrders = 0;
  let releasedStockUnits = 0;
  await runBounded(expiredOrders, BATCH_CONCURRENCY, async (ord) => {
    const upd = await db.atomicUpdate<OrderDoc>(
      COLLECTIONS.ORDERS, ord._id, (cur) => cur.status === "unpaid" && cur.createdAt <= cutoff,
      (cur) => ({ ...cur, status: "closed", updatedAt: nowUtcMs }),
    );
    if (!upd.updated) return;
    closedOrders++;
    await db.atomicUpdate<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id), (c) => c.status === "init", (c) => ({ ...c, status: "closed" }));
    if (ord.reservedStockDocId) releasedStockUnits += await releaseStockReservationForOrderOrPackage(db, { orderIds: [ord._id], nowUtcMs });
  });
  return { closedOrders, releasedStockUnits };
}

/** Buyer refund request: instant auto-refund pre-making (`waiting_dispatch`/`offered`), `pending_review` otherwise. */
export async function requestMpBuyerRefund(
  db: DbAdapter,
  params: {
    orderId: string;
    buyerUserId: string;
    reason: string;
    trigger?: RefundDoc["trigger"];
    paymentPort?: Pick<PaymentPort, "initiateRefund">;
    nowUtcMs?: number;
  },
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
  if (params.trigger === "buyer_return_7d" && pkg.settleEligibleAt !== undefined && now >= pkg.settleEligibleAt) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "已超过签收后 7 天无理由退货窗口");
  }
  if (existingRefunds.some((r) => r.status === "pending_review" || r.status === "refunding" || r.status === "succeeded")) {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中或已完成的退款单");
  }

  const rId = refundId(ord._id, existingRefunds.length + 1);

  const isPreMakingAutoRefund =
    pkg.status === "waiting_dispatch" ||
    pkg.status === "offered" ||
    (pkg.status === "manual_hold" && !pkg.assignedWeaverId);

  if (isPreMakingAutoRefund) {
    const claimedRef = await db.transaction(async (tx) => {
      await mustTransitionDoc(
        tx, COLLECTIONS.ORDER_PACKAGES, pkg, "cancelled_full", { assignedWeaverId: undefined, aftersaleState: "resolved" }, now,
        "包裹状态已变化（可能已被手艺人接单），请刷新后走开工后售后流程",
      );
      if (pkg.status === "offered" && pkg.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, pkg._id, now, pkg.attemptCount);
      const initRefDoc: RefundDoc = {
        _id: rId, orderId: ord._id, packageId: pkg._id, channel: "mp_wechat", trigger: "buyer_pre_dispatch",
        autoApproved: true, amountFen: ord.totalPaidFen, weaverCraftPolicy: "none", status: "refunding",
        reason: params.reason, version: 1, createdAt: now,
      };
      if (!(await tx.insert(COLLECTIONS.REFUNDS, initRefDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "退款单已存在");
      return initRefDoc;
    });

    const gwRes = await executeWxRefundWithRevert<{ wxRefundId?: string; status?: PaymentRefundStatus }>(db, claimedRef, now, async () => {
      await releaseStockReservationForOrderOrPackage(db, { orderIds: [ord._id], packageId: pkg._id, nowUtcMs: now });
      if (!params.paymentPort) return {};
      return callWxInitiateRefund(db, params.paymentPort, {
        orderId: ord._id, outRefundNo: rId, refundFen: ord.totalPaidFen, totalFen: ord.totalPaidFen, reason: params.reason || "派单前买家秒退",
      });
    });

    if (gwRes.status === "PROCESSING") {
      return saveRefundingWxIdIfPresent(db, claimedRef, gwRes.wxRefundId);
    }

    return db.transaction(async (tx) => {
      await markOrdersRefundedTx(tx, [ord._id], now);
      await postLedgerPair(tx, {
        _id: `pre_ref:${rId}`, eventType: "quality_refund", bizId: rId, legalEntityId: ord.legalEntityId,
        debitAccount: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
        amountFen: ord.totalPaidFen, memo: `派单前顾客自动秒退 ${ord._id}`, createdAt: now,
      });
      return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, claimedRef, "succeeded", { wxRefundId: gwRes.wxRefundId, completedAt: now }, now, "退款单状态竞争冲突");
    });
  }

  const inferredTrigger: RefundDoc["trigger"] =
    params.trigger ??
    (IN_MAKING_STATUSES.includes(pkg.status) || pkg.status === "manual_hold"
      ? "buyer_in_making"
      : pkg.status === "shipped"
        ? "logistics_loss"
        : "quality_defect");
  assertRefundTriggerAllowed(inferredTrigger, pkg.status);

  const refDoc: RefundDoc = {
    _id: rId, orderId: ord._id, packageId: pkg._id, channel: "mp_wechat", trigger: inferredTrigger, autoApproved: false,
    amountFen: ord.totalPaidFen,
    weaverCraftPolicy: inferredTrigger === "buyer_in_making" ? "keep_as_stock" : inferredTrigger === "logistics_loss" ? "keep_paid" : "forfeit_craft_only",
    status: "pending_review", reason: params.reason, version: 1, createdAt: now,
  };
  await db.transaction(async (tx) => {
    if (!(await tx.insert(COLLECTIONS.REFUNDS, refDoc)).inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已有处理中的退款单，请勿重复提交");
    }
    if (IN_MAKING_STATUSES.includes(pkg.status) || pkg.status === "manual_hold" || pkg.status === "signed") {
      const nextAftersaleState = pkg.status === "signed" ? ("signed_return_pending" as const) : ("pending_review" as const);
      await tx.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        (cur) => cur.status === pkg.status,
        (cur) => ({
          ...cur,
          aftersaleState: nextAftersaleState,
          aftersaleOrderIds: [...new Set([...(cur.aftersaleOrderIds ?? []), ord._id])],
          aftersaleRequestedAt: cur.aftersaleRequestedAt ?? now,
          aftersaleNote:
            params.reason?.trim() ||
            (pkg.status === "signed" ? "小程序买家签收后发起退货/售后申请，7 天自动结算已冻结" : "小程序买家发起退款申请，已冻结封袋与揽收待审核"),
          version: cur.version + 1,
          updatedAt: now,
        }),
      );
    }
  });
  return refDoc;
}

/** Admin resolves post-acceptance refund / 7d return / quality defect / courier loss (supports retry & recovery). */
export async function resolvePendingRefundByAdmin(
  db: DbAdapter,
  params: {
    refundId: string;
    adminUserId: string;
    approve: boolean;
    paymentPort?: Pick<PaymentPort, "initiateRefund" | "queryRefund">;
    logisticsPort?: LogisticsPort;
    confirmedFromWebhook?: boolean;
    wxRefundIdHint?: string;
    nowUtcMs?: number;
  },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  const isRetryFromFailed = ref?.status === "failed";
  const isRecoverFromRefunding = ref?.status === "refunding";
  if (!ref || (ref.status !== "pending_review" && !isRetryFromFailed && !isRecoverFromRefunding)) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单不在待审核或待重试状态");
  }

  if (!params.approve) {
    if (isRetryFromFailed || isRecoverFromRefunding) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已触发打款的退款单不可驳回，请重试或核销退款");
    }
    const otherOpenRefs = await db.findWhere<RefundDoc>(
      COLLECTIONS.REFUNDS,
      { packageId: ref.packageId },
      (r) => r._id !== ref._id && (r.status === "pending_review" || r.status === "refunding"),
      { limit: 1 },
    );
    return db.transaction(async (tx) => {
      const rejected = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, ref, "rejected", { operatorId: params.adminUserId, completedAt: now }, now, "退款单状态竞争冲突");
      if (otherOpenRefs.length === 0) {
        await tx.atomicUpdate<OrderPackageDoc>(
          COLLECTIONS.ORDER_PACKAGES,
          ref.packageId,
          (cur) => cur.aftersaleState === "pending_review",
          (cur) => ({
            ...cur,
            aftersaleState: undefined,
            aftersaleOrderIds: undefined,
            aftersaleRequestedAt: undefined,
            aftersaleNote: `退款单 ${ref._id} 已被驳回，恢复正常履约`,
            version: cur.version + 1,
            updatedAt: now,
          }),
        );
      }
      return rejected;
    });
  }

  const [ord, pkg] = await Promise.all([
    db.get<OrderDoc>(COLLECTIONS.ORDERS, ref.orderId),
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId),
  ]);
  if (ord?.status === "refunded" && !isRecoverFromRefunding) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "关联订单已退款");
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
  const amt = asPositiveFen(ref.amountFen);
  const isFreshApproval = !isRetryFromFailed && !isRecoverFromRefunding;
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

  // Strict pickup cancellation BEFORE mutating local shipment/package/refund/stock so a failed cancelPickup never double-refunds + ships.
  if (isFreshApproval && ref.trigger === "buyer_in_making" && existingShipPre) {
    if (existingShipPre.status === "in_transit" || existingShipPre.status === "signed") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹已被快递员揽收发出，禁止按未发货退单处理，请改走拦截或退货流程");
    }
    if (existingShipPre.status === "pickup_scheduled" && existingShipPre.kuaidi100TaskId && params.logisticsPort) {
      try {
        await params.logisticsPort.cancelPickup(
          existingShipPre.kuaidi100TaskId,
          "buyer_refund_cancelled",
          existingShipPre.kuaidi100OrderId,
          "platform_prepaid",
        );
      } catch (err: unknown) {
        if (err instanceof AppError) throw err;
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `取消快递上门取件失败，已中止退款与余货回库以防重复发货：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  let tr1Doc: RefundDoc = ref;
  let prevPkgStatus: OrderPackageDoc["status"] = pkg.status;

  if (!isRecoverFromRefunding) {
    const phase1 = await db.transaction(async (tx) => {
      let localPrevStatus: OrderPackageDoc["status"] = pkg.status;

      if (isFreshApproval) {
        const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
        if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
        localPrevStatus = freshPkg.status;
        assertRefundTriggerAllowed(ref.trigger, freshPkg.status);
        const rule = REFUND_TRIGGER_RULES[ref.trigger as Exclude<RefundDoc["trigger"], "buyer_pre_dispatch">];

        await mustTransitionDoc(
          tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, rule.toStatus,
          ref.trigger === "buyer_in_making"
            ? { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" }
            : { aftersaleState: "resolved" },
          now, "包裹状态竞争冲突",
        );
        if (ref.trigger === "logistics_loss") {
          await markShipmentLostTx(tx, freshPkg._id, now);
        } else if (ref.trigger === "buyer_in_making") {
          await cancelPackageShipmentAndStickerTx(tx, freshPkg, now);
          await closeOpenQcReviewsTx(tx, openQcReviewIds, { decidedBy: params.adminUserId, rejectReason: "买家退款取消订单", nowUtcMs: now });
        }
      }

      const doc = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, ref, "refunding", { operatorId: params.adminUserId }, now, "退款单状态竞争冲突");
      return { doc, prevStatus: localPrevStatus };
    });
    tr1Doc = phase1.doc;
    prevPkgStatus = phase1.prevStatus;
  }

  if (ref.trigger === "buyer_pre_dispatch") {
    await releaseStockReservationForOrderOrPackage(db, { orderIds: [ref.orderId], packageId: ref.packageId, nowUtcMs: now });
  }

  let wxRefundId: string | undefined = params.wxRefundIdHint ?? tr1Doc.wxRefundId;
  if (!(isRecoverFromRefunding && params.confirmedFromWebhook) && params.paymentPort && ord) {
    const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1Doc, now, async () => {
      if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
        const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
        const q = await params.paymentPort!.queryRefund({ mchId: payDoc?.mchId ?? "MCH_DEFAULT", outRefundNo: ref._id });
        if (q.status === "SUCCESS") return { wxRefundId: q.wxRefundId ?? q.refundId ?? wxRefundId };
        if (q.status === "PROCESSING") return { wxRefundId: q.wxRefundId ?? q.refundId ?? wxRefundId, stillProcessing: true };
        if (q.status === "ABNORMAL" || q.status === "CLOSED") {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信退款查询返回异常状态：${q.status}`);
        }
      }
      const initRes = await callWxInitiateRefund(db, params.paymentPort!, {
        orderId: ord._id, outRefundNo: ref._id, refundFen: amt, totalFen: ord.totalPaidFen, reason: ref.reason || ref.trigger,
      });
      return {
        wxRefundId: initRes.wxRefundId ?? wxRefundId,
        ...(initRes.status === "PROCESSING" ? { stillProcessing: true } : {}),
      };
    });
    if (gwOut.stillProcessing) {
      return saveRefundingWxIdIfPresent(db, tr1Doc, gwOut.wxRefundId);
    }
    wxRefundId = gwOut.wxRefundId;
  }

  const qcPassedForStock = isFreshApproval
    ? prevPkgStatus === "awaiting_seal" || prevPkgStatus === "ready_to_ship" || (prevPkgStatus === "manual_hold" && Boolean(pkg.bagQrCode || existingShipPre || hadApprovedQcReview))
    : Boolean(pkg.bagQrCode || existingShipPre || hadApprovedQcReview);

  const lossLedgerId = ref._id === `ref_loss_${pkg._id}` ? ledgerKeyLossComp(pkg._id) : `${ledgerKeyLossComp(pkg._id)}:${ref._id}`;
  const ledgerSpecByTrigger: Record<
    RefundDoc["trigger"],
    { _id: string; eventType: "quality_refund" | "loss_comp"; bizId: string; debit: typeof LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES | typeof LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP; memo: string }
  > = {
    buyer_pre_dispatch: { _id: `pre_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: `派单前顾客自动秒退重试完成 ${ref.orderId}` },
    quality_defect: { _id: ledgerKeyQualityRefund(ref._id), eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "质量瑕疵全额退买家（不结该单工价，不倒扣织女其他应得）" },
    logistics_loss: { _id: lossLedgerId, eventType: "loss_comp", bizId: pkg._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "快递丢损平台兜底赔买家（照常给织女结全量工价）" },
    buyer_in_making: { _id: `cancel_made_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "开工后买家取消退款，已审固定款转入余货专区" },
    buyer_return_7d: { _id: `ret7d_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "签收7天无理由退货退款（寄回运营收件点验收，不计入织女居家现货）" },
    in_transit_intercept: { _id: `intercept_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "在途包裹拦截退回退款" },
  };

  const completedRef = await db.transaction(async (tx) => {
    const spec = ledgerSpecByTrigger[ref.trigger];
    if (ref.trigger === "buyer_in_making" && qcPassedForStock) {
      const coreItems = pkg.itemsSnapshot.filter((it) => styleMap.get(it.skuCode)?.riskClass === "core");
      if (coreItems.length > 0) await registerCancelledPackageToWeaverStock(tx, { ...pkg, itemsSnapshot: coreItems }, now);
    }

    await postLedgerPair(tx, {
      _id: spec._id, eventType: spec.eventType, bizId: spec.bizId, legalEntityId: pkg.legalEntityId,
      debitAccount: spec.debit, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
      amountFen: amt, memo: spec.memo, createdAt: now,
    });

    if (ref.trigger === "quality_defect" && pkg.assignedWeaverId) {
      const QC_SKIP_CREDIT_SCORE_THRESHOLD = 120;
      const DEFECT_CREDIT_PENALTY = 15;
      await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => ({
        ...u,
        creditScore: Math.max(0, Math.min(QC_SKIP_CREDIT_SCORE_THRESHOLD - DEFECT_CREDIT_PENALTY, (u.creditScore ?? 100) - DEFECT_CREDIT_PENALTY)),
        updatedAt: now,
      }));
    } else if (ref.trigger === "logistics_loss") {
      await accrueLostPackageForWeaverTx(tx, pkg, now);
    }

    if (ord) await markOrdersRefundedTx(tx, [ord._id], now);
    return mustTransitionDoc(
      tx, COLLECTIONS.REFUNDS, tr1Doc, "succeeded",
      {
        wxRefundId, completedAt: now,
        ...(ref.trigger === "logistics_loss" ? { courierClaimStatus: "pending" as const } : {}),
        ...(ref.trigger === "buyer_return_7d" ? { returnStationStatus: "received_at_station" as const } : {}),
      },
      now, "退款单状态竞争冲突",
    );
  });

  if (ref.trigger === "buyer_in_making" && pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return completedRef;
}

/** Reconciles refund docs stranded in `"refunding"` via idempotent `queryRefund` / `initiateRefund`. */
export async function reconcileStuckRefundingDocs(
  db: DbAdapter,
  paymentPort: Pick<PaymentPort, "initiateRefund" | "queryRefund">,
  nowUtcMs: number = Date.now(),
  opts: { minAgeMs?: number; limit?: number; logisticsPort?: LogisticsPort } = {},
): Promise<{ checked: number; completed: number; failed: number; stillProcessing: number }> {
  const cutoff = nowUtcMs - (opts.minAgeMs ?? 5 * MINUTE_MS);
  const stuck = await db.findWhere<RefundDoc>(
    COLLECTIONS.REFUNDS, { status: "refunding", createdAt: { $lte: cutoff } }, undefined,
    { orderBy: { field: "createdAt", direction: "asc" }, limit: Math.max(1, Math.trunc(opts.limit ?? 50)) },
  );

  let completed = 0;
  let failed = 0;
  let stillProcessing = 0;
  for (const ref of stuck) {
    try {
      const res = await resolvePendingRefundByAdmin(db, {
        refundId: ref._id, adminUserId: "system_refund_reconciler", approve: true, paymentPort, logisticsPort: opts.logisticsPort, nowUtcMs,
      });
      if (res.status === "succeeded") completed++;
      else if (res.status === "refunding") stillProcessing++;
      else failed++;
    } catch { failed++; }
  }
  return { checked: stuck.length, completed, failed, stillProcessing };
}

/** Stage 1 return station payout: `signed -> returned`, pays partial craft advance + yarn pool, tracks resale balance. */
export async function recordDouyinReturnAtStation(
  db: DbAdapter,
  params: { packageId: string; adminUserId: string; advanceRatioBp?: number; advanceFen?: number; reason?: string; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; advanceFen: Fen; remainingBalanceFen: Fen; yarnAccrualFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仅抖店渠道包裹适用退货站点二段结款登记");
  if (pkg.status !== "signed" && pkg.status !== "shipped") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不可登记退回平台退货站点`);
  }
  if (!pkg.assignedWeaverId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "包裹缺少承接织女记录");

  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  const safeCraftTotal = asPositiveFen(craftTotal);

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

  const remainingBalanceFen = subFen(safeCraftTotal, advanceFen);
  const weaverId = pkg.assignedWeaverId;
  const primaryOrderId = pkg.orderIds[0] ?? pkg._id;
  const [priorRefs, orderMap] = await Promise.all([
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: primaryOrderId }),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);
  const orderPaidTotalFen = sumOrdersPaidFen(pkg.orderIds, orderMap);
  const rId = refundId(primaryOrderId, priorRefs.length + 1);

  const refDoc: RefundDoc = {
    _id: rId, orderId: primaryOrderId, packageId: pkg._id, channel: "douyin_online", trigger: "buyer_return_7d", autoApproved: false,
    amountFen: orderPaidTotalFen > 0 ? orderPaidTotalFen : safeCraftTotal, weaverCraftPolicy: "keep_paid", status: "succeeded",
    operatorId: params.adminUserId, reason: params.reason?.trim() || "抖店 7 天无理由退回平台退货站点",
    returnStationStatus: "received_at_station", returnAdvanceFen: advanceFen, returnBalanceFen: remainingBalanceFen,
    version: 1, createdAt: now, completedAt: now,
  };

  await db.transaction(async (tx) => {
    await mustTransitionDoc(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg,
      "returned",
      { aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "已退回平台退货站点并先付预付工价" },
      now,
      "包裹状态已变更，退货登记冲突",
    );
    if (pkg.status === "shipped") {
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
      if (sh && canTransition(SHIPMENT_STATUS_SPEC, sh.status, "cancelled")) {
        await transitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "cancelled", undefined, now);
      }
    }
    await markOrdersRefundedTx(tx, pkg.orderIds.filter((oid) => orderMap.has(oid)), now);
    if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在退货单：${rId}`);

    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: advanceFen, creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: advanceFen },
      ...(yarnAccrualTotal > 0 ? [
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnAccrualTotal, creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: yarnAccrualTotal },
      ] : []),
    ];
    await postLedgerEntry(tx, {
      _id: ledgerKeyReturnAdvance(pkg._id), eventType: "return_advance", bizId: pkg._id,
      ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}), payeeId: weaverId, lines,
      memo: `抖店7天退回平台站点 ${pkg._id} 先付织女部分工价与毛线额度`, createdAt: now,
    });
  });

  return { refund: refDoc, advanceFen, remainingBalanceFen, yarnAccrualFen: yarnAccrualTotal };
}

/** Stage 2 payout on resale of a returned item at the return station: pays remaining `returnBalanceFen` to weaver. */
export async function completeReturnStationResale(
  db: DbAdapter,
  params: { refundId: string; adminUserId: string; resaleOrderId: string; resalePriceFen?: number; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; paidBalanceFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const resaleOrderId = params.resaleOrderId.trim();
  if (!resaleOrderId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "重售补付尾款须提供新订单号 resaleOrderId");

  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `退货记录不存在：${params.refundId}`);
  if (ref.trigger !== "buyer_return_7d" || ref.returnStationStatus !== "received_at_station") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `退货单当前状态 (${ref.returnStationStatus ?? "none"}) 不可执行重售补尾款`);
  }
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
  if (!pkg || !pkg.assignedWeaverId) throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);

  const resalePriceFen = params.resalePriceFen !== undefined ? asNonNegativeFen(params.resalePriceFen) : undefined;
  const balanceFen = ref.returnBalanceFen ? asNonNegativeFen(ref.returnBalanceFen) : ZERO_FEN;

  const updatedRef = await db.transaction(async (tx) => {
    const upd = await tx.atomicUpdate<RefundDoc>(
      COLLECTIONS.REFUNDS, ref._id, (cur) => cur.version === ref.version && cur.returnStationStatus === "received_at_station",
      (cur) => ({ ...cur, returnStationStatus: "resold", resaleOrderId, resalePriceFen, resoldAt: now, operatorId: params.adminUserId, version: cur.version + 1 }),
    );
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点状态竞争冲突，请刷新重试");

    if (balanceFen > 0) {
      await postLedgerPair(tx, {
        _id: ledgerKeyReturnResaleBalance(pkg._id), eventType: "return_resale_balance", bizId: pkg._id,
        legalEntityId: pkg.legalEntityId, payeeId: pkg.assignedWeaverId!,
        debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
        creditSubAccountId: pkg.assignedWeaverId!, amountFen: balanceFen,
        memo: `退货站点二次售出 (${resaleOrderId}) 补付织女剩余工价尾款`, createdAt: now,
      });
    }
    return upd.doc;
  });

  return { refund: updatedRef, paidBalanceFen: balanceFen };
}

export async function releaseAftersaleHold(
  db: DbAdapter,
  params: { packageId: string; adminUserId: string; reason?: string; nowUtcMs?: number },
): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const TERMINAL_PKG_STATUSES = new Set<OrderPackageDoc["status"]>([
    "cancelled_full", "cancelled_made", "settled", "returned", "quality_refunded", "lost_compensated",
  ]);
  const prePkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!prePkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (TERMINAL_PKG_STATUSES.has(prePkg.status)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${prePkg.status})，不可解除售后冻结`);
  }

  const openRefunds = await findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "orderId", prePkg.orderIds, {
    status: { $in: ["pending_review", "refunding"] },
  });
  if (openRefunds.length > 0) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹关联退款单 ${openRefunds[0]!._id} 尚在处理中 (${openRefunds[0]!.status})，请先审核/处理退款单后再解除冻结`);
  }

  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg || pkg.version !== prePkg.version) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突，请刷新重试");
    }
    if (TERMINAL_PKG_STATUSES.has(pkg.status)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${pkg.status})，不可解除售后冻结`);
    }

    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    const clearedShipFields = {
      trackingNo: undefined,
      carrierCode: undefined,
      kuaidi100TaskId: undefined,
      kuaidi100OrderId: undefined,
      pickupCode: undefined,
      courierName: undefined,
      courierPhone: undefined,
      stationPhone: undefined,
      expectedPickupText: undefined,
      labelVerifiedAt: undefined,
      pickupSchedulingLockAt: undefined,
    };
    let clearedBagPatch: { bagQrCode: undefined } | undefined;
    if (ship) {
      if (pkg.aftersaleState === "cancel_pickup_pending" && ship.status === "pickup_scheduled") {
        await transitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", clearedShipFields, now);
      } else if (ship.status === "cancelled") {
        clearedBagPatch = { bagQrCode: undefined };
      }
    }

    const note = params.reason?.trim() || `已由 ${params.adminUserId} 解除售后冻结`;
    const baseHoldClearPatch = {
      aftersaleState: undefined,
      aftersaleOrderIds: undefined,
      aftersaleRequestedAt: undefined,
      aftersaleNote: note,
      ...clearedBagPatch,
    };
    if (ship?.status === "cancelled" && pkg.status === "ready_to_ship") {
      return mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", baseHoldClearPatch, now, "包裹状态竞争冲突，请刷新重试");
    }

    const upd = await tx.atomicUpdate<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      (cur) => cur.version === pkg.version,
      (cur) => ({
        ...cur,
        ...baseHoldClearPatch,
        version: cur.version + 1,
        updatedAt: now,
      }),
    );
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突，请刷新重试");
    return upd.doc;
  });
}

export async function confirmDouyinPickupCancelled(
  db: DbAdapter,
  params: {
    packageId: string;
    outcome: "cancelled" | "already_picked_up" | "cancel_failed";
    adminUserId: string;
    reason?: string;
    nowUtcMs?: number;
  },
): Promise<{ package: OrderPackageDoc; outcome: "cancelled" | "already_picked_up" | "cancel_failed" }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (pkg.channel !== "douyin_online") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `仅抖店渠道包裹支持取消寄件收口（当前渠道：${pkg.channel}）`);
  }

  if (params.outcome === "cancel_failed") {
    const upd = await db.atomicUpdate<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      (cur) => cur.version === pkg.version,
      (cur) => ({
        ...cur,
        aftersaleState: "cancel_pickup_pending",
        aftersaleNote: params.reason?.trim() || "自动取消抖店寄件单失败，请运营手动去抖店取消并提醒织女勿交快递员",
        version: cur.version + 1,
        updatedAt: now,
      }),
    );
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
    return { package: upd.doc, outcome: "cancel_failed" };
  }

  if (params.outcome === "already_picked_up") {
    const updated = await db.transaction(async (tx) => {
      const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!fresh) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
      if (fresh.status !== "ready_to_ship" && fresh.status !== "shipped") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已流转至 ${fresh.status}，无法升格在途拦截`);
      }
      if (fresh.status === "shipped" && fresh.aftersaleState === "in_transit_intercept") {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹已升格为在途拦截");
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      if (sh && canTransition(SHIPMENT_STATUS_SPEC, sh.status, "in_transit")) {
        await transitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "in_transit", { pickedUpAt: sh.pickedUpAt ?? now }, now);
      }
      const patch = {
        aftersaleState: "in_transit_intercept" as const,
        aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now,
        aftersaleNote: params.reason?.trim() || "取消寄件时发现快递已揽收，已自动升格为在途拦截",
        shippedAt: fresh.shippedAt ?? now,
      };
      if (fresh.status === "ready_to_ship") {
        return mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "shipped", patch, now, "包裹状态竞争冲突");
      }
      const upd = await tx.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES,
        fresh._id,
        (cur) => cur.version === fresh.version,
        (cur) => ({ ...cur, ...patch, version: cur.version + 1, updatedAt: now }),
      );
      if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
      return upd.doc;
    });
    return { package: updated, outcome: "already_picked_up" };
  }

  // outcome === "cancelled": cancel local shipment + sticker, split partial aftersale orders if merged, and restock core items
  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
  const [orderMap, extIdxMap, styleMap] = await Promise.all([
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
    pkg.externalOrderIds.length > 0
      ? getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, pkg.externalOrderIds.map((id) => externalOrderIndexId("douyin_online", id)))
      : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
    uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
  ]);
  const filterCoreOrUnseededStock = (items: readonly PackageItemSnapshot[]): PackageItemSnapshot[] =>
    items.filter((it) => styleMap.get(it.skuCode)?.riskClass !== "trial");

  const updated = await db.transaction(async (tx) => {
    const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!fresh) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (fresh.status !== "ready_to_ship") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status}，无法重复确认取消寄件`);
    }

    const aftersaleExtSet = new Set((fresh.aftersaleOrderIds ?? []).map((s) => s.trim()).filter(Boolean));
    const refundedOrderIds: string[] = [];
    const survivingOrderIds: string[] = [];
    for (const oid of fresh.orderIds) {
      const ord = orderMap.get(oid);
      const extId = ord?.externalOrderId?.trim();
      const idx = extId ? extIdxMap.get(externalOrderIndexId("douyin_online", extId)) : undefined;
      const matchesAftersale =
        aftersaleExtSet.size === 0 ||
        (Boolean(extId) && (aftersaleExtSet.has(extId!) || (Boolean(idx?.parentExternalOrderId) && aftersaleExtSet.has(idx!.parentExternalOrderId!))));
      if (matchesAftersale) refundedOrderIds.push(oid);
      else survivingOrderIds.push(oid);
    }

    if (refundedOrderIds.length > 0 && survivingOrderIds.length > 0) {
      const refundedOrderSet = new Set(refundedOrderIds);
      const refundedExtIds: string[] = [];
      const survivingExtIds: string[] = [];
      for (const extId of fresh.externalOrderIds) {
        const idx = extIdxMap.get(externalOrderIndexId("douyin_online", extId));
        const belongsRefunded = (idx && refundedOrderSet.has(idx.orderId)) || aftersaleExtSet.has(extId) || (Boolean(idx?.parentExternalOrderId) && aftersaleExtSet.has(idx!.parentExternalOrderId!));
        if (belongsRefunded) refundedExtIds.push(extId);
        else survivingExtIds.push(extId);
      }

      let nextItems: PackageItemSnapshot[] = fresh.itemsSnapshot;
      const detachedItems: PackageItemSnapshot[] = [];
      for (const oid of refundedOrderIds) {
        const ord = orderMap.get(oid);
        if (!ord) continue;
        const det = detachOrderFromItems(nextItems, ord.skuCode, ord.qty);
        nextItems = det.nextItems;
        detachedItems.push(...det.detachedItems);
      }
      const sumMin = (arr: readonly PackageItemSnapshot[]) => arr.reduce((s, it) => s + it.standardMin * it.qty, 0);
      const nextMin = sumMin(nextItems);
      const detachedMin = sumMin(detachedItems);

      const survivingPkg = await mustTransitionDoc(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        fresh,
        "manual_hold",
        {
          orderIds: survivingOrderIds,
          externalOrderIds: survivingExtIds,
          itemsSnapshot: nextItems,
          totalMin: nextMin,
          bagQrCode: undefined,
          aftersaleState: undefined,
          aftersaleOrderIds: undefined,
          aftersaleRequestedAt: undefined,
          aftersaleNote: params.reason?.trim() || "合并包裹部分订单已取消寄件并拆单退款，余单已转人工处理",
        },
        now,
        "包裹状态竞争冲突",
      );
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);

      const splitPkgId = newPackageId();
      const splitPkg: OrderPackageDoc = {
        ...fresh,
        _id: splitPkgId,
        orderIds: refundedOrderIds,
        externalOrderIds: refundedExtIds,
        itemsSnapshot: detachedItems,
        totalMin: detachedMin,
        status: "cancelled_made",
        aftersaleState: "resolved",
        aftersaleOrderIds: refundedExtIds,
        aftersaleNote: params.reason?.trim() || "抖店预约快递单已取消，拆出退款成品已转入织女现货余货池",
        bagQrCode: undefined,
        queueSeq: undefined,
        stallPromptedAt: undefined,
        version: 1,
        updatedAt: now,
      };
      await tx.insert(COLLECTIONS.ORDER_PACKAGES, splitPkg);
      for (const extId of refundedExtIds) {
        const idxKey = externalOrderIndexId("douyin_online", extId);
        const idx = extIdxMap.get(idxKey);
        if (idx) await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkgId });
      }
      if (fresh.assignedWeaverId) {
        const coreItems = filterCoreOrUnseededStock(splitPkg.itemsSnapshot);
        if (coreItems.length > 0) await registerCancelledPackageToWeaverStock(tx, { ...splitPkg, itemsSnapshot: coreItems }, now);
      }
      await markOrdersRefundedTx(tx, refundedOrderIds.filter((oid) => orderMap.has(oid)), now);
      return survivingPkg;
    }

    const moved = await mustTransitionDoc(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      fresh,
      "cancelled_made",
      {
        queueSeq: undefined,
        stallPromptedAt: undefined,
        aftersaleState: "resolved",
        aftersaleNote: params.reason?.trim() || "抖店预约快递单已取消，成品已转入织女现货余货池",
      },
      now,
      "包裹状态竞争冲突",
    );
    await cancelPackageShipmentAndStickerTx(tx, fresh, now);
    if (fresh.assignedWeaverId) {
      const coreItems = filterCoreOrUnseededStock(moved.itemsSnapshot);
      if (coreItems.length > 0) await registerCancelledPackageToWeaverStock(tx, { ...moved, itemsSnapshot: coreItems }, now);
    }
    await markOrdersRefundedTx(tx, fresh.orderIds.filter((oid) => orderMap.has(oid)), now);
    return moved;
  });
  if (pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return { package: updated, outcome: "cancelled" };
}

/**
 * Resolves an in-transit intercepted package (`shipped`):
 * - `return_to_weaver_stock`: intercepted back to weaver home -> `cancelled_made` + `weaverStock` (100% craft fee on next match), platform pays intercept fee.
 * - `return_to_station`: routed to platform return station -> delegates to `recordDouyinReturnAtStation` (50% advance + 50% resale balance).
 * - `failed_to_signed_return`: interception failed & buyer signed -> transitions to `signed` with `aftersaleState: "signed_return_pending"` (7d settlement stays frozen).
 */
export async function resolveInTransitReturn(
  db: DbAdapter,
  params: {
    packageId: string;
    outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return";
    adminUserId: string;
    interceptFeeFen?: number;
    returnTrackingNo?: string;
    advanceRatioBp?: number;
    advanceFen?: number;
    reason?: string;
    nowUtcMs?: number;
  },
): Promise<{
  outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return";
  packageId: string;
  packageStatus: OrderPackageDoc["status"];
  refund?: RefundDoc;
  interceptFeeFen?: Fen;
}> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (pkg.channel !== "douyin_online") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `仅抖店渠道包裹支持取消寄件收口（当前渠道：${pkg.channel}）`);
  }
  if (pkg.status !== "shipped") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅在途包裹 (shipped) 可执行在途拦截收口，当前为 ${pkg.status}`);
  }

  if (params.outcome === "return_to_station") {
    const res = await recordDouyinReturnAtStation(db, {
      packageId: pkg._id,
      adminUserId: params.adminUserId,
      advanceRatioBp: params.advanceRatioBp,
      advanceFen: params.advanceFen,
      reason: params.reason?.trim() || "在途拦截改退平台退货站点，先付部分工价待重售补尾款",
      nowUtcMs: now,
    });
    return { outcome: "return_to_station", packageId: pkg._id, packageStatus: "returned", refund: res.refund };
  }

  const cleanRetTrack = params.returnTrackingNo?.trim() || undefined;
  if (params.outcome === "failed_to_signed_return") {
    const moved = await db.transaction(async (tx) => {
      const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!fresh) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
      if (fresh.status !== "shipped") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status}，无法转签收退货`);
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      if (sh && canTransition(SHIPMENT_STATUS_SPEC, sh.status, "signed")) {
        await transitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "signed", undefined, now);
      }
      return mustTransitionDoc(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        fresh,
        "signed",
        {
          signedAt: fresh.signedAt ?? now,
          settleEligibleAt: (fresh.signedAt ?? now) + 7 * DAY_MS,
          aftersaleState: "signed_return_pending",
          ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}),
          aftersaleNote: params.reason?.trim() || "在途拦截未成功已被买家签收，已转入签收 7 天退货跟进（7 天结算已冻结）",
        },
        now,
        "包裹状态竞争冲突",
      );
    });
    return { outcome: "failed_to_signed_return", packageId: moved._id, packageStatus: moved.status };
  }

  // outcome === "return_to_weaver_stock"
  const interceptFeeFen = params.interceptFeeFen !== undefined ? asNonNegativeFen(params.interceptFeeFen) : ZERO_FEN;
  const primaryOrderId = pkg.orderIds[0] ?? pkg._id;
  const [priorRefs, orderMap] = await Promise.all([
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: primaryOrderId }),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);
  const totalOrderPaidFen = sumOrdersPaidFen(pkg.orderIds, orderMap);
  const { craftTotal } = sumPackageCraftAndYarn(pkg);
  const rId = refundId(primaryOrderId, priorRefs.length + 1);
  const refDoc: RefundDoc = {
    _id: rId,
    orderId: primaryOrderId,
    packageId: pkg._id,
    channel: pkg.channel,
    trigger: "in_transit_intercept",
    autoApproved: false,
    amountFen: totalOrderPaidFen > 0 ? totalOrderPaidFen : craftTotal,
    weaverCraftPolicy: "keep_as_stock",
    status: "succeeded",
    operatorId: params.adminUserId,
    reason: params.reason?.trim() || "在途拦截原路退回织女家，成品转入现货余货池",
    version: 1,
    createdAt: now,
    completedAt: now,
  };

  await db.transaction(async (tx) => {
    const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!fresh) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (fresh.status !== "shipped") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status}，无法重复执行在途拦截收口`);
    }
    const moved = await mustTransitionDoc(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      fresh,
      "cancelled_made",
      {
        queueSeq: undefined,
        stallPromptedAt: undefined,
        aftersaleState: "resolved",
        ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}),
        ...(interceptFeeFen > 0 ? { aftersaleInterceptFeeFen: interceptFeeFen } : {}),
        aftersaleNote: refDoc.reason,
      },
      now,
      "包裹状态竞争冲突",
    );
    const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
    if (sh && canTransition(SHIPMENT_STATUS_SPEC, sh.status, "cancelled")) {
      await transitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "cancelled", undefined, now);
    }
    if (fresh.assignedWeaverId) await registerCancelledPackageToWeaverStock(tx, moved, now);
    await markOrdersRefundedTx(tx, fresh.orderIds.filter((oid) => orderMap.has(oid)), now);
    if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) {
      throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `在途拦截退单记录已存在：${rId}`);
    }
    if (interceptFeeFen > 0) {
      await postLedgerPair(tx, {
        _id: `intercept_fee:${pkg._id}`,
        eventType: "ship_fee",
        bizId: pkg._id,
        legalEntityId: pkg.legalEntityId,
        debitAccount: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM,
        creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH,
        amountFen: interceptFeeFen,
        memo: `在途包裹拦截退回运费 ${pkg._id}`,
        createdAt: now,
      });
    }
  });
  return { outcome: "return_to_weaver_stock", packageId: pkg._id, packageStatus: "cancelled_made", refund: refDoc, interceptFeeFen };
}

export async function updateAftersaleReturnTracking(
  db: DbAdapter,
  params: { packageId: string; returnTrackingNo: string; note?: string; nowUtcMs?: number },
): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanTrack = params.returnTrackingNo.trim();
  if (!cleanTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货物流单号不能为空");
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  const upd = await db.atomicUpdate<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    pkg._id,
    (cur) => cur.version === pkg.version,
    (cur) => ({
      ...cur,
      aftersaleReturnTrackingNo: cleanTrack,
      ...(params.note?.trim() ? { aftersaleNote: params.note.trim() } : {}),
      version: cur.version + 1,
      updatedAt: now,
    }),
  );
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突");
  return upd.doc;
}

/** Records courier loss on any shipped package: immediately pays weaver 100% craft + yarn, opens pending courier claim. */
export async function recordPackageLogisticsLoss(
  db: DbAdapter,
  params: {
    packageId: string;
    adminUserId: string;
    buyerRefundFen?: number;
    reason?: string;
    paymentPort?: Pick<PaymentPort, "initiateRefund">;
    requirePaymentPort?: boolean;
    nowUtcMs?: number;
  },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
  if (pkg.status !== "shipped") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅在途包裹 (shipped) 可登记快递丢件，当前为 ${pkg.status}`);
  if (!pkg.assignedWeaverId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "包裹缺少承接织女记录");

  const { craftTotal } = sumPackageCraftAndYarn(pkg);
  const primaryOrderId = pkg.orderIds[0] ?? pkg._id;
  const [shipDoc, orderMap] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);

  const totalOrderPaidFen = sumOrdersPaidFen(pkg.orderIds, orderMap);
  const buyerRefundFen = params.buyerRefundFen !== undefined ? asNonNegativeFen(params.buyerRefundFen) : totalOrderPaidFen;
  if (params.buyerRefundFen !== undefined && orderMap.size > 0 && buyerRefundFen > totalOrderPaidFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `丢件买家赔付金额 (${buyerRefundFen}) 不得超过关联订单实付总额 (${totalOrderPaidFen})`);
  }

  const rId = `ref_loss_${pkg._id}`;
  const needsWxRefund = pkg.channel === "mp_wechat" && buyerRefundFen > 0;
  if (needsWxRefund && !params.paymentPort && params.requirePaymentPort) {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "小程序渠道丢件赔付必须配置微信支付网关 paymentPort");
  }
  const shouldCallWxGateway = needsWxRefund && Boolean(params.paymentPort);
  const lossReason = params.reason?.trim() || "快递在途丢件：先结织女全额工价，平台向快递公司理赔";

  // Build per-order RefundDocs when calling WxPay on multi-order MP packages so retry never exceeds order.totalPaidFen.
  const plannedRefDocs: RefundDoc[] = [];
  if (shouldCallWxGateway) {
    let remaining = buyerRefundFen as number;
    const targets = pkg.orderIds.length > 0 ? pkg.orderIds : [primaryOrderId];
    for (let idx = 0; idx < targets.length && remaining > 0; idx++) {
      const oid = targets[idx]!;
      const ord = orderMap.get(oid);
      const sliceFen = asPositiveFen(Math.min(remaining, ord ? (ord.totalPaidFen as number) : remaining));
      plannedRefDocs.push({
        _id: idx === 0 ? rId : `${rId}_${idx}`,
        orderId: oid,
        packageId: pkg._id,
        channel: pkg.channel,
        trigger: "logistics_loss",
        autoApproved: false,
        amountFen: sliceFen,
        weaverCraftPolicy: "keep_paid",
        status: "refunding",
        operatorId: params.adminUserId,
        reason: lossReason,
        courierClaimStatus: "pending",
        version: 1,
        createdAt: now,
      });
      remaining -= sliceFen as number;
    }
  } else {
    plannedRefDocs.push({
      _id: rId,
      orderId: primaryOrderId,
      packageId: pkg._id,
      channel: pkg.channel,
      trigger: "logistics_loss",
      autoApproved: false,
      amountFen: buyerRefundFen > 0 ? buyerRefundFen : craftTotal,
      weaverCraftPolicy: "keep_paid",
      status: "succeeded",
      operatorId: params.adminUserId,
      reason: lossReason,
      courierClaimStatus: "pending",
      version: 1,
      createdAt: now,
      completedAt: now,
    });
  }

  // Phase 1 TX: Atomically claim package (`shipped -> lost_compensated`) and persist deterministic RefundDoc(s)
  // BEFORE any external WeChat Pay refund leaves the account (eliminating cash-out on CAS race).
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (freshPkg.status !== "shipped") {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `包裹状态已变更 (${freshPkg.status})，拒绝重复丢件赔付`);
    }
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "lost_compensated", undefined, now, "包裹状态竞争冲突");
    await markShipmentLostTx(tx, freshPkg._id, now);
    for (const doc of plannedRefDocs) {
      if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, doc)).inserted) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `丢件理赔单已存在：${doc._id}`);
      }
    }
    if (!shouldCallWxGateway) {
      await markOrdersRefundedTx(tx, freshPkg.orderIds.filter((oid) => orderMap.has(oid)), now);
      if (buyerRefundFen > 0) {
        await postLedgerPair(tx, {
          _id: ledgerKeyLossComp(freshPkg._id), eventType: "loss_comp", bizId: freshPkg._id, legalEntityId: freshPkg.legalEntityId,
          debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP,
          creditAccount: freshPkg.channel === "mp_wechat" ? LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH : LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR,
          amountFen: buyerRefundFen, memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）", createdAt: now,
        });
      }
      await accrueLostPackageForWeaverTx(tx, freshPkg, now, shipDoc);
    }
  });

  if (!shouldCallWxGateway) return plannedRefDocs[0]!;

  // External WeChat Pay refund runs ONLY after Phase-1 CAS claim succeeded; each per-order doc handles PROCESSING & failure independently.
  const finalizedDocs: RefundDoc[] = [];
  for (let idx = 0; idx < plannedRefDocs.length; idx++) {
    const refDoc = plannedRefDocs[idx]!;
    const ord = orderMap.get(refDoc.orderId);
    const gwRes = await executeWxRefundWithRevert<{ wxRefundId?: string; status?: PaymentRefundStatus }>(db, refDoc, now, async () =>
      callWxInitiateRefund(db, params.paymentPort!, {
        orderId: refDoc.orderId,
        outRefundNo: refDoc._id,
        refundFen: refDoc.amountFen,
        totalFen: ord ? ord.totalPaidFen : refDoc.amountFen,
        reason: params.reason?.trim() || "快递在途丢件全额赔付",
        errorPrefix: "微信丢件退款网关返回异常状态",
      }),
    );

    if (gwRes.status === "PROCESSING") {
      finalizedDocs.push(await saveRefundingWxIdIfPresent(db, refDoc, gwRes.wxRefundId));
      continue;
    }

    let finalizedDoc: RefundDoc = {
      ...refDoc,
      status: "succeeded",
      ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}),
      completedAt: now,
    };
    await db.transaction(async (tx) => {
      const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id);
      if (!curRef) throw new AppError(ERROR_CODES.NOT_FOUND, `丢件理赔单不存在：${refDoc._id}`);
      finalizedDoc = await mustTransitionDoc(
        tx, COLLECTIONS.REFUNDS, curRef, "succeeded",
        { ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}), completedAt: now },
        now, "丢件理赔单状态竞争冲突",
      );
      if (orderMap.has(refDoc.orderId)) await markOrdersRefundedTx(tx, [refDoc.orderId], now);
      await postLedgerPair(tx, {
        _id: idx === 0 ? ledgerKeyLossComp(pkg._id) : `${ledgerKeyLossComp(pkg._id)}:${refDoc._id}`,
        eventType: "loss_comp",
        bizId: pkg._id,
        legalEntityId: pkg.legalEntityId,
        debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP,
        creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH,
        amountFen: refDoc.amountFen,
        memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）",
        createdAt: now,
      });
      await accrueLostPackageForWeaverTx(tx, pkg, now, shipDoc);
    });
    finalizedDocs.push(finalizedDoc);
  }

  return finalizedDocs[0]!;
}

export async function recordCourierClaimRecovery(
  db: DbAdapter,
  params: { refundId: string; adminUserId: string; claimedFen?: number; claimRefNo?: string; writeOff?: boolean; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, params.refundId);
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `理赔关联退款单不存在：${params.refundId}`);
  if (ref.trigger !== "logistics_loss" || ref.status !== "succeeded") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅已生效的快递丢件单支持登记快递理赔");
  }
  if (ref.courierClaimStatus === "claimed" || ref.courierClaimStatus === "written_off") {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该丢件单已完成快递理赔结案 (${ref.courierClaimStatus})`);
  }

  const isWriteOff = Boolean(params.writeOff);
  const claimedFen = isWriteOff ? ZERO_FEN : asPositiveFen(params.claimedFen ?? 0);
  const claimRefNo = isWriteOff ? params.claimRefNo?.trim() || "WRITTEN_OFF" : params.claimRefNo?.trim() ?? "";
  if (!isWriteOff && !claimRefNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "登记快递理赔到账须填写理赔单号 claimRefNo");

  return db.transaction(async (tx) => {
    const pkg = isWriteOff ? null : await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
    const upd = await tx.atomicUpdate<RefundDoc>(
      COLLECTIONS.REFUNDS, ref._id,
      (cur) => cur.version === ref.version && cur.courierClaimStatus !== "claimed" && cur.courierClaimStatus !== "written_off",
      (cur) => ({
        ...cur, courierClaimStatus: isWriteOff ? "written_off" : "claimed", courierClaimedFen: claimedFen,
        courierClaimRefNo: claimRefNo, courierClaimUpdatedAt: now, operatorId: params.adminUserId, version: cur.version + 1,
      }),
    );
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递理赔状态冲突");

    if (!isWriteOff) {
      await postLedgerPair(tx, {
        _id: ledgerKeyCourierClaim(ref._id), eventType: "courier_claim", bizId: ref._id, legalEntityId: pkg?.legalEntityId,
        debitAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, creditAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP,
        amountFen: claimedFen, memo: `快递公司丢件理赔到账 (${claimRefNo}) 冲减平台丢件垫付`, createdAt: now,
      });
    }
    return upd.doc;
  });
}

export interface BuyerOrderHistoryItem {
  order: OrderDoc;
  packageId?: string;
  packageStatus?: OrderPackageDoc["status"];
  dueAt?: number;
  shippedAt?: number;
  signedAt?: number;
  trackingNo?: string;
  carrierCode?: string;
  shipmentStatus?: ShipmentDoc["status"];
  latestRefund?: Pick<RefundDoc, "_id" | "status" | "trigger" | "amountFen" | "createdAt" | "completedAt">;
}

/** Privacy-safe buyer order history for `mp-buyer` (no weaver PII). */
export async function listBuyerOrders(db: DbAdapter, buyerUserId: string, limit: number = 50): Promise<BuyerOrderHistoryItem[]> {
  const cleanBuyerId = String(buyerUserId ?? "").trim();
  if (!cleanBuyerId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "buyerUserId 不能为空");

  const orders = await db.findWhere<OrderDoc>(
    COLLECTIONS.ORDERS, { buyerUserId: cleanBuyerId }, undefined,
    { orderBy: { field: "createdAt", direction: "desc" }, limit: Math.min(Math.max(Math.trunc(limit), 1), 100) },
  );
  if (orders.length === 0) return [];

  const [pkgs, refunds] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { buyerUserId: cleanBuyerId }),
    findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "orderId", orders.map((o) => o._id)),
  ]);

  const pkgByOrderId = new Map<string, OrderPackageDoc>();
  for (const pkg of pkgs) for (const oid of pkg.orderIds) if (!pkgByOrderId.has(oid)) pkgByOrderId.set(oid, pkg);
  const relevantPkgIds = [...new Set([...pkgByOrderId.values()].map((p) => p._id))];
  const shipMap = relevantPkgIds.length > 0
    ? await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, relevantPkgIds.map((id) => shipmentId(id)))
    : new Map<string, ShipmentDoc>();

  const latestRefundByOrderId = new Map<string, RefundDoc>();
  for (const r of refunds) {
    const prev = latestRefundByOrderId.get(r.orderId);
    if (!prev || r.createdAt > prev.createdAt) latestRefundByOrderId.set(r.orderId, r);
  }

  return orders.map((order) => {
    const pkg = pkgByOrderId.get(order._id);
    const ship = pkg ? shipMap.get(shipmentId(pkg._id)) : undefined;
    const latestRef = latestRefundByOrderId.get(order._id);
    return {
      order,
      ...(pkg ? { packageId: pkg._id, packageStatus: pkg.status, dueAt: pkg.dueAt, shippedAt: pkg.shippedAt, signedAt: pkg.signedAt } : {}),
      ...(ship ? { trackingNo: ship.trackingNo, carrierCode: ship.carrierCode, shipmentStatus: ship.status } : {}),
      ...(latestRef ? {
        latestRefund: {
          _id: latestRef._id, status: latestRef.status, trigger: latestRef.trigger,
          amountFen: latestRef.amountFen, createdAt: latestRef.createdAt, completedAt: latestRef.completedAt,
        },
      } : {}),
    };
  });
}

import { AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, PACKAGE_STATUS_GROUPS, asOrderId, asPackageId, asPaymentId, asSkuCode, classifyGatewayError } from "@wxtz/shared";
import type { Fen, ProductDoc, UserDoc } from "@wxtz/shared";
import { pickDefaultAddress } from "../kit/address.ts";
import type { MiniProgramApp } from "../kit/auth.ts";
import { evaluateStyleSellabilityBatch } from "../kit/capacity.ts";
import { getTypedConfig } from "../kit/config.ts";
import { findWhereChunked, getManyByIds } from "../kit/db.ts";
import type { DbAdapter } from "../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../kit/eligibility.ts";
import { findStockDocIdsForOrderReservation, releaseReservationsByDocIdsTx } from "../kit/stockLock.ts";
import { transitionOrderStatus } from "../kit/transition.ts";
import type { PaymentPort } from "../ports/index.ts";

type Db = DbAdapter;
type MP = MiniProgramApp;
export interface BuyerCatalogResult {
  products: ProductDoc[]; readyStockBySku: Record<string, number>;
  sellabilityByProductId?: Record<string, { sellable: boolean; availableReadyUnits: number; reason?: string }>;
}
const anonCatalogCacheByDb = new WeakMap<object, { expiresAt: number; payload: BuyerCatalogResult }>();
export const invalidateBuyerCatalogCache = (db: object) => { anonCatalogCacheByDb.delete(db); };
async function readMiniappHorizon(db: Db) {
  const raw: unknown = (await getTypedConfig(db, "dispatch")).miniappHorizonDays;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 1 && raw <= 14 ? raw : 3;
}
async function findOptionalMpBuyer(db: Db, app: MP | undefined, openid: string | undefined) {
  if (!openid || app !== "mp-buyer") return null;
  return (await db.findWhere(COLLECTIONS.USERS, { buyerOpenid: openid }, undefined, { limit: 1 }))[0] ?? null;
}
export async function listBuyerCatalog(
  db: Db,
  params: { includeSellability: boolean; app?: MP; openid?: string; nowUtcMs: number; isSellableWeaver: (weaver: UserDoc | undefined, nowMs: number) => boolean },
): Promise<BuyerCatalogResult> {
  const { includeSellability, app, openid, nowUtcMs } = params, isAnonSellable = includeSellability && !(openid && app === "mp-buyer");
  if (isAnonSellable) { const hit = anonCatalogCacheByDb.get(db); if (hit && hit.expiresAt > nowUtcMs) return hit.payload; }
  const products = (await db.findWhere(COLLECTIONS.PRODUCTS, { isOnSale: true })).sort((a, b) => a.sortOrder - b.sortOrder);
  const skuCodes = [...new Set(products.map((prod) => prod.skuCode).filter(Boolean))];
  const rawStocks = await findWhereChunked(db, COLLECTIONS.WEAVER_STOCK, "skuCode", skuCodes, { availableQty: { $gt: 0 } });
  const stockWeaverMap = await getManyByIds(db, COLLECTIONS.USERS, rawStocks.map((s) => s.weaverId));
  const stocks = rawStocks.filter((s) => params.isSellableWeaver(stockWeaverMap.get(s.weaverId), nowUtcMs));
  const readyStockBySku: Record<string, number> = {};
  for (const s of stocks) readyStockBySku[s.skuCode] = (readyStockBySku[s.skuCode] ?? 0) + s.availableQty;
  if (!includeSellability) return { products, readyStockBySku };
  const [buyer, styleMap, rawWeavers, inFlightPkgs, mpHorizonDays] = await Promise.all([
    findOptionalMpBuyer(db, app, openid), getManyByIds(db, COLLECTIONS.STYLES, skuCodes.map((s) => asSkuCode(s))),
    db.findWhere(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.PRE_SEAL_CAPACITY_PIPELINE } }),
    readMiniappHorizon(db),
  ]);
  const weavers = rawWeavers.filter((w) => (w.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE), enrollSkus = skuCodes.filter((sku) => styleMap.get(sku)?.requiresEnrollment);
  const enrollments = enrollSkus.length > 0 ? await db.findWhere(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified", skuCode: { $in: enrollSkus } }) : [];
  const batch = evaluateStyleSellabilityBatch({ products, styleMap, weavers, inFlightPkgs, stocks, enrollments, buyerUserId: buyer?._id, qty: 1, horizonDays: mpHorizonDays, nowUtcMs });
  const sellabilityByProductId = Object.fromEntries(Object.entries(batch).map(([id, r]) => [id, { sellable: r.sellable, availableReadyUnits: r.availableReadyUnits, ...(r.reason ? { reason: r.reason } : {}) }]));
  const out: BuyerCatalogResult = { products, readyStockBySku, sellabilityByProductId };
  if (isAnonSellable) anonCatalogCacheByDb.set(db, { expiresAt: nowUtcMs + 15_000, payload: out });
  return out;
}
export async function checkBuyerProductSellability<T>(
  db: Db,
  params: { productId: string; qty: number; app?: MP; openid?: string; nowUtcMs: number },
  checkFn: (p: { productId: string; buyerUserId?: string; qty: number; mpHorizonDays: number; nowUtcMs: number }) => Promise<T>,
): Promise<T> {
  const [buyer, mpHorizonDays] = await Promise.all([findOptionalMpBuyer(db, params.app, params.openid), readMiniappHorizon(db)]);
  return checkFn({ productId: params.productId, buyerUserId: buyer?._id, qty: params.qty, mpHorizonDays, nowUtcMs: params.nowUtcMs });
}
const pickCfgStr = (raw: unknown, fb?: string) => (typeof raw === "string" && raw.trim() ? raw.trim() : typeof fb === "string" && fb.trim() ? fb.trim() : undefined);
export async function createBuyerOrderWithPrepay<TCreated extends { reused: boolean; timeExpireIso: string; order: { _id: string; skuCode: string; createdAt: number }; payment: { _id: string; mchId: string; outTradeNo: string; amountFen: Fen; prepayId?: string; prepayPayParams?: Record<string, string>; prepayCreatedAt?: number } }>(
  db: Db, paymentPort: Pick<PaymentPort, "createJsapiPrepay">,
  params: {
    buyerUserId: string; buyerOpenid: string; productId: string; receiverAddrId: string; qty: number; referrerCreatorId?: string; idempotencyKey?: string;
    ctxWxpayMchId?: string; ctxLegalEntityId?: string; nowUtcMs: number;
    createOrder: (args: { buyerUserId: string; productId: string; receiverAddrId: string; qty: number; referrerCreatorId?: string; idempotencyKey?: string; legalEntityId?: string; mchId: string; mpHorizonDays: number; nowUtcMs: number }) => Promise<TCreated>;
  },
) {
  const { nowUtcMs: now } = params;
  const [payCfg, finCfg, mpHorizonDays] = await Promise.all([getTypedConfig(db, "payment"), getTypedConfig(db, "finance"), readMiniappHorizon(db)]);
  const res = await params.createOrder({
    buyerUserId: params.buyerUserId, productId: params.productId, receiverAddrId: params.receiverAddrId, qty: params.qty, referrerCreatorId: params.referrerCreatorId,
    ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
    legalEntityId: pickCfgStr(finCfg.legalEntityId, params.ctxLegalEntityId), mchId: pickCfgStr(payCfg.mchId, params.ctxWxpayMchId) ?? "MCH_DEFAULT", mpHorizonDays, nowUtcMs: now,
  });
  if (res.reused && res.payment.prepayId && now - (res.payment.prepayCreatedAt ?? res.order.createdAt) < 15 * MINUTE_MS) {
    return { ...res, prepay: { prepayId: res.payment.prepayId, payParams: res.payment.prepayPayParams ?? { package: `prepay_id=${res.payment.prepayId}` } } };
  }
  try {
    const prepay = await paymentPort.createJsapiPrepay({ mchId: res.payment.mchId, outTradeNo: res.payment.outTradeNo, buyerOpenid: params.buyerOpenid, amountFen: res.payment.amountFen, description: `无限天真手作·${res.order.skuCode}`, timeExpireIso: res.timeExpireIso });
    const cachedPay = await db.atomicUpdate(COLLECTIONS.PAYMENTS, asPaymentId(res.payment._id), (c) => c.status === "init" && (!c.prepayId || now - (c.prepayCreatedAt ?? res.order.createdAt) >= 15 * MINUTE_MS), (c) => ({ ...c, prepayId: prepay.prepayId, prepayPayParams: prepay.payParams, prepayCreatedAt: now }));
    return { ...res, payment: cachedPay.doc ?? { ...res.payment, prepayId: prepay.prepayId, prepayPayParams: prepay.payParams, prepayCreatedAt: now }, prepay };
  } catch (prepayErr) {
    const prepayErrClass = classifyGatewayError(prepayErr);
    if (!res.reused && (prepayErrClass === "failed" || prepayErrClass === "circuit_open")) {
      const orderRec = res.order as { _id: string; reservedStockDocId?: string };
      const stockDocIds = orderRec.reservedStockDocId ? [orderRec.reservedStockDocId] : await findStockDocIdsForOrderReservation(db, res.order._id);
      const { payClosed } = await db.transaction(async (tx) => {
        const closedOrder = await transitionOrderStatus(tx, asOrderId(res.order._id), "closed", (c) => c.status === "unpaid", undefined, now);
        const payRes = await tx.atomicUpdate(COLLECTIONS.PAYMENTS, asPaymentId(res.payment._id), (c) => c.status === "init", (c) => ({ ...c, status: "closed" }));
        if (closedOrder.updated && stockDocIds.length > 0) {
          await releaseReservationsByDocIdsTx(tx, stockDocIds, (r) => r.orderId === res.order._id, now);
        }
        return { payClosed: payRes };
      });
      if (!payClosed.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "buyer.createOrder.closePaymentMissed", paymentId: res.payment._id }));
    }
    throw prepayErr;
  }
}
export async function listBuyerOrdersWithAddress<TOrder>(
  db: Db, buyerUserId: string, loadOrders: () => Promise<TOrder[]>,
) {
  const [orders, buyerAddrs] = await Promise.all([loadOrders(), db.findWhere(COLLECTIONS.ADDRESSES, { ownerUserId: buyerUserId, type: "buyer_recv" }, undefined, { limit: 20 })]);
  return { orders, defaultAddress: pickDefaultAddress(buyerAddrs) };
}
export async function confirmBuyerPackageReceipt<TRes>(
  db: Db, buyerUserId: string, packageId: string, confirmSigned: () => Promise<TRes>,
): Promise<TRes> {
  const pkg = await db.get(COLLECTIONS.ORDER_PACKAGES, asPackageId(packageId));
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
  let owns = pkg.buyerUserId === buyerUserId;
  if (!owns && pkg.orderIds.length > 0) owns = [...(await getManyByIds(db, COLLECTIONS.ORDERS, pkg.orderIds)).values()].some((o) => o.buyerUserId === buyerUserId);
  if (!owns) throw new AppError(ERROR_CODES.FORBIDDEN, "无权确认他人订单收货");
  return confirmSigned();
}

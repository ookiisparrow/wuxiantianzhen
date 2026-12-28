import { AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, PACKAGE_STATUS_GROUPS, asOrderId, asPackageId, asPaymentId, asProductId, classifyGatewayError } from "@wxtz/shared";
import type { Fen, OrderDoc, PaymentDoc, ProductDoc, UserDoc } from "@wxtz/shared";
import { pickDefaultAddress } from "../kit/address.ts";
import type { MiniProgramApp } from "../kit/auth.ts";
import { evaluateStyleSellabilityBatch } from "../kit/capacity.ts";
import { getTypedConfig } from "../kit/config.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds } from "../kit/db.ts";
import type { DbAdapter } from "../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../kit/eligibility.ts";
import { closeUnpaidOrderWithStockRelease } from "../kit/orderLifecycle.ts";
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
  const { includeSellability: inc, app, openid, nowUtcMs } = params, C = COLLECTIONS, isAnon = inc && !(openid && app === "mp-buyer");
  if (isAnon) { const hit = anonCatalogCacheByDb.get(db); if (hit && hit.expiresAt > nowUtcMs) return hit.payload; }
  const [rawProds, buyer, rawWvs, inFlightPkgs, horizonDays] = await Promise.all([
    db.findWhere(C.PRODUCTS, { isOnSale: true }),
    inc ? findOptionalMpBuyer(db, app, openid) : null,
    inc ? db.findWhere(C.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }) : ([] as UserDoc[]),
    inc ? db.findWhere(C.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.PRE_SEAL_CAPACITY_PIPELINE } }) : [],
    inc ? readMiniappHorizon(db) : 3,
  ]);
  const products = rawProds.sort((a, b) => a.sortOrder - b.sortOrder);
  const skus = [...new Set(products.map((p) => p.skuCode).filter(Boolean))];
  const [rawStocks, styleMap] = await Promise.all([
    findWhereChunked(db, C.WEAVER_STOCK, "skuCode", skus, { availableQty: { $gt: 0 } }),
    getManyByIds(db, C.STYLES, inc ? skus : []),
  ]);
  const wMap = new Map<string, UserDoc>(rawWvs.map((w) => [w._id, w]));
  const eSkus = inc ? skus.filter((sku) => styleMap.get(sku)?.requiresEnrollment) : [];
  const [mMap, enrollments] = await Promise.all([
    getManyByIds(db, C.USERS, rawStocks.map((s) => s.weaverId).filter((id) => !wMap.has(id))),
    eSkus.length ? db.findWhere(C.STYLE_ENROLLMENTS, { status: "certified", skuCode: { $in: eSkus } }) : [],
  ]);
  const stocks = rawStocks.filter((s) => params.isSellableWeaver(wMap.get(s.weaverId) ?? mMap.get(s.weaverId), nowUtcMs));
  const readyStockBySku: Record<string, number> = {};
  for (const s of stocks) readyStockBySku[s.skuCode] = (readyStockBySku[s.skuCode] ?? 0) + s.availableQty;
  if (!inc) return { products, readyStockBySku };
  const batch = evaluateStyleSellabilityBatch({ products, styleMap, weavers: rawWvs.filter((w) => (w.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE), inFlightPkgs, stocks, enrollments, buyerUserId: buyer?._id, qty: 1, horizonDays, nowUtcMs });
  const out: BuyerCatalogResult = { products, readyStockBySku, sellabilityByProductId: Object.fromEntries(Object.entries(batch).map(([id, r]) => [id, { sellable: r.sellable, availableReadyUnits: r.availableReadyUnits, ...(r.reason && { reason: r.reason }) }])) };
  if (isAnon) anonCatalogCacheByDb.set(db, { expiresAt: nowUtcMs + 15_000, payload: out });
  return out;
}
export async function checkBuyerProductSellability<T>(
  db: Db,
  params: { productId: string; qty: number; app?: MP; openid?: string; nowUtcMs: number },
  checkFn: (p: { productId: string; buyerUserId?: string; qty: number; mpHorizonDays: number; nowUtcMs: number; product?: ProductDoc | null }) => Promise<T>,
): Promise<T> {
  const { productId, qty, app, openid, nowUtcMs } = params;
  const [buyer, mpHorizonDays, product] = await Promise.all([findOptionalMpBuyer(db, app, openid), readMiniappHorizon(db), db.get(COLLECTIONS.PRODUCTS, asProductId(productId))]);
  return checkFn({ productId, buyerUserId: buyer?._id, qty, mpHorizonDays, nowUtcMs, product });
}
const pickCfgStr = (raw: unknown, fb?: string) => (typeof raw === "string" && raw.trim() ? raw.trim() : typeof fb === "string" && fb.trim() ? fb.trim() : undefined);
export async function createBuyerOrderWithPrepay<TCreated extends { reused: boolean; timeExpireIso: string; order: { _id: string; channel?: OrderDoc["channel"]; skuCode: string; createdAt: number; reservedStockDocId?: string }; payment: { _id: string; mchId: string; outTradeNo: string; amountFen: Fen; status?: PaymentDoc["status"]; prepayId?: string; prepayPayParams?: Record<string, string>; prepayCreatedAt?: number } }>(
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
  if (res.order.channel && res.order.channel !== "mp_wechat") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信预下单仅支持小程序渠道订单（当前渠道：${res.order.channel}）`);
  if (res.payment.status && res.payment.status !== "init") throw new AppError(ERROR_CODES.CAS_CONFLICT, "支付单已非待支付状态，请刷新订单");
  if (res.reused && res.payment.prepayId && now - (res.payment.prepayCreatedAt ?? res.order.createdAt) < 15 * MINUTE_MS) {
    return { ...res, prepay: { prepayId: res.payment.prepayId, payParams: res.payment.prepayPayParams ?? { package: `prepay_id=${res.payment.prepayId}` } } };
  }
  let prepay: Awaited<ReturnType<Pick<PaymentPort, "createJsapiPrepay">["createJsapiPrepay"]>>;
  try {
    prepay = await paymentPort.createJsapiPrepay({ mchId: res.payment.mchId, outTradeNo: res.payment.outTradeNo, buyerOpenid: params.buyerOpenid, amountFen: res.payment.amountFen, description: `无限天真手作·${res.order.skuCode}`, timeExpireIso: res.timeExpireIso });
  } catch (prepayErr) {
    const prepayErrClass = classifyGatewayError(prepayErr);
    if (!res.reused && (prepayErrClass === "failed" || prepayErrClass === "circuit_open")) {
      const closeRes = await closeUnpaidOrderWithStockRelease(db, {
        orderId: asOrderId(res.order._id), paymentId: asPaymentId(res.payment._id), reservedStockDocId: res.order.reservedStockDocId, nowUtcMs: now,
      });
      if (!closeRes.payClosed) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "buyer.createOrder.closePaymentMissed", paymentId: res.payment._id }));
    }
    throw prepayErr;
  }
  const cachedPay = await atomicPatchStateDoc(db, COLLECTIONS.PAYMENTS, asPaymentId(res.payment._id), (c) => c.status === "init" && (!c.prepayId || now - (c.prepayCreatedAt ?? res.order.createdAt) >= 15 * MINUTE_MS), () => ({ prepayId: prepay.prepayId, prepayPayParams: prepay.payParams, prepayCreatedAt: now }));
  if (!cachedPay.updated) {
    if (cachedPay.doc?.status === "paid") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "该订单已完成支付，请勿重复支付");
    if (cachedPay.doc && cachedPay.doc.status !== "init") throw new AppError(ERROR_CODES.CAS_CONFLICT, "支付单状态已变更，请刷新订单后重试");
    if (cachedPay.doc?.prepayId) {
      return { ...res, payment: cachedPay.doc, prepay: { prepayId: cachedPay.doc.prepayId, payParams: cachedPay.doc.prepayPayParams ?? { package: `prepay_id=${cachedPay.doc.prepayId}` } } };
    }
  }
  return { ...res, payment: cachedPay.doc ?? { ...res.payment, prepayId: prepay.prepayId, prepayPayParams: prepay.payParams, prepayCreatedAt: now }, prepay };
}
export async function listBuyerOrdersWithAddress<TOrder>(
  db: Db, buyerUserId: string, loadOrders: () => Promise<TOrder[]>,
) {
  const [rawOrders, buyerAddrs] = await Promise.all([loadOrders(), db.findWhere(COLLECTIONS.ADDRESSES, { ownerUserId: buyerUserId, type: "buyer_recv" }, undefined, { limit: 20 })]);
  const orders = rawOrders.filter((item) => {
    const ch = (item as { order?: { channel?: string } })?.order?.channel;
    return !ch || ch === "mp_wechat";
  });
  return { orders, defaultAddress: pickDefaultAddress(buyerAddrs) };
}
export async function confirmBuyerPackageReceipt<TRes>(
  db: Db, buyerUserId: string, packageId: string, confirmSigned: () => Promise<TRes>,
): Promise<TRes> {
  const pkg = await db.get(COLLECTIONS.ORDER_PACKAGES, asPackageId(packageId));
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
  if (pkg.channel !== "mp_wechat") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `小程序确认收货仅支持微信渠道包裹（当前渠道：${pkg.channel}）`);
  let owns = pkg.buyerUserId === buyerUserId;
  if (!owns && pkg.orderIds.length > 0) owns = [...(await getManyByIds(db, COLLECTIONS.ORDERS, pkg.orderIds)).values()].some((o) => o.buyerUserId === buyerUserId);
  if (!owns) throw new AppError(ERROR_CODES.FORBIDDEN, "无权确认他人订单收货");
  return confirmSigned();
}

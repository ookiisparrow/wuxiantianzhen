import {
  AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, PACKAGE_STATUS_GROUPS, classifyGatewayError, type AddressDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type ProductDoc, type StyleDoc,
  type StyleEnrollmentDoc, type UserDoc, type WeaverStockDoc
} from "@wxtz/shared";
import { pickDefaultAddress } from "../../kit/address.ts";
import { evaluateStyleSellabilityBatch } from "../../kit/capacity.ts";
import { findWhereChunked, getManyByIds } from "../../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../../kit/eligibility.ts";
import { allowEmptyString, optionalBoolean, optionalBoundedInt, optionalEnum, optionalString, requireString } from "../../kit/parse.ts";
import { releaseStockReservationForOrderOrPackage } from "../../kit/stockLock.ts";
import * as mall from "../../services/buyerMall.ts";
import { confirmPackageSigned } from "../../services/fulfillment.ts";
import { subscribeProductRestockReminder } from "../../services/governance.ts";
import { requireMiniProgramUser } from "./guards.ts";
import { getConfigInt, getConfigString, handleTicketList, handleTicketSubmit, upsertUserAddress } from "./helpers.ts";
import type { RouteContext, RouteHandler, RouteMap } from "./types.ts";

const withBuyer = (fn: (rc: RouteContext, p: Record<string, unknown>, u: UserDoc) => Promise<unknown>): RouteHandler =>
  async (rc, p) => fn(rc, p, await requireMiniProgramUser(rc.ctx, "mp-buyer"));
const anonCatalogCacheByDb = new WeakMap<object, { expiresAt: number; payload: unknown }>();
export const invalidateBuyerCatalogCache = (db: object): void => { anonCatalogCacheByDb.delete(db); };
export const routes = {
  "buyer.listCatalog": async ({ ctx, now }, p) => {
    const includeSellability = optionalBoolean(p.includeSellability, "includeSellability") ?? false;
    const isAnonSellable = includeSellability && !(ctx.openid && ctx.app === "mp-buyer");
    if (isAnonSellable) { const hit = anonCatalogCacheByDb.get(ctx.db as object); if (hit && hit.expiresAt > now) return hit.payload; }
    const products = (await ctx.db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { isOnSale: true })).sort((a, b) => a.sortOrder - b.sortOrder);
    const skuCodes = [...new Set(products.map((prod) => prod.skuCode).filter(Boolean))];
    const rawStocks = skuCodes.length > 0 ? await findWhereChunked<WeaverStockDoc>(ctx.db, COLLECTIONS.WEAVER_STOCK, "skuCode", skuCodes, { availableQty: { $gt: 0 } }) : [];
    const stockWeaverMap = rawStocks.length > 0 ? await getManyByIds<UserDoc>(ctx.db, COLLECTIONS.USERS, rawStocks.map((s) => s.weaverId)) : new Map<string, UserDoc>();
    const stocks = rawStocks.filter((s) => mall.isMpSellableStockWeaver(stockWeaverMap.get(s.weaverId), now));
    const readyStockBySku: Record<string, number> = {};
    for (const s of stocks) readyStockBySku[s.skuCode] = (readyStockBySku[s.skuCode] ?? 0) + s.availableQty;
    if (!includeSellability) return { products, readyStockBySku };
    const buyer = ctx.openid && ctx.app === "mp-buyer" ? await requireMiniProgramUser(ctx, "mp-buyer").catch(() => null) : null;
    const [styleMap, rawWeavers, inFlightPkgs, mpHorizonDays] = await Promise.all([
      getManyByIds<StyleDoc>(ctx.db, COLLECTIONS.STYLES, skuCodes),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.PRE_SEAL_CAPACITY_PIPELINE } }),
      getConfigInt(ctx.db, "dispatch", "miniappHorizonDays", 3, 1, 14),
    ]);
    const weavers = rawWeavers.filter((w) => (w.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE);
    const enrollSkus = skuCodes.filter((sku) => styleMap.get(sku)?.requiresEnrollment);
    const enrollments = enrollSkus.length > 0 ? await ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified", skuCode: { $in: enrollSkus } }) : [];
    const batch = evaluateStyleSellabilityBatch({ products, styleMap, weavers, inFlightPkgs, stocks, enrollments, buyerUserId: buyer?._id, qty: 1, horizonDays: mpHorizonDays, nowUtcMs: now });
    const sellabilityByProductId = Object.fromEntries(Object.entries(batch).map(([id, r]) => [id, { sellable: r.sellable, availableReadyUnits: r.availableReadyUnits, ...(r.reason ? { reason: r.reason } : {}) }]));
    const out = { products, readyStockBySku, sellabilityByProductId };
    if (isAnonSellable) anonCatalogCacheByDb.set(ctx.db as object, { expiresAt: now + 15_000, payload: out });
    return out;
  },
  "buyer.saveAddress": withBuyer(async ({ ctx, now }, p, u) => (await upsertUserAddress(ctx.db, { ownerUserId: u._id, type: "buyer_recv", payload: p, nowUtcMs: now })).address),
  "buyer.checkSellability": async ({ ctx, now }, p) => {
    const [u, mpHorizonDays] = await Promise.all([ctx.openid && ctx.app ? requireMiniProgramUser(ctx, "mp-buyer").catch(() => null) : Promise.resolve(null), getConfigInt(ctx.db, "dispatch", "miniappHorizonDays", 3, 1, 14)]);
    return mall.checkProductSellability(ctx.db, { productId: requireString(p.productId, "productId", 80), buyerUserId: u?._id, qty: optionalBoundedInt(p.qty, "qty", 1, 20) ?? 1, mpHorizonDays, nowUtcMs: now });
  },
  "buyer.createOrder": withBuyer(async ({ ctx, now }, p, u) => {
    const productId = requireString(p.productId, "productId", 80), receiverAddrId = requireString(p.receiverAddrId, "receiverAddrId", 80);
    const qty = optionalBoundedInt(p.qty, "qty", 1, 20) ?? 1, referrerCreatorId = optionalString(p.referrerCreatorId, "referrerCreatorId", 64);
    const idempotencyKey = optionalString(p.idempotencyKey, "idempotencyKey", 128);
    if (referrerCreatorId && referrerCreatorId === u._id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "不能填写本人作为推荐人");
    const [cfgMchId, legalEntityId, mpHorizonDays] = await Promise.all([
      getConfigString(ctx.db, "payment", "mchId", ctx.wxpayMchId), getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId),
      getConfigInt(ctx.db, "dispatch", "miniappHorizonDays", 3, 1, 14),
    ]);
    const res = await mall.createMpBuyerOrder(ctx.db, { buyerUserId: u._id, productId, receiverAddrId, qty, referrerCreatorId, ...(idempotencyKey ? { idempotencyKey } : {}), legalEntityId, mchId: cfgMchId ?? "MCH_DEFAULT", mpHorizonDays, nowUtcMs: now });
    const prepayAgeMs = now - (res.payment.prepayCreatedAt ?? res.order.createdAt);
    if (res.reused && res.payment.prepayId && prepayAgeMs < 15 * MINUTE_MS) {
      const cachedPayParams = res.payment.prepayPayParams ?? { package: `prepay_id=${res.payment.prepayId}` };
      return { ...res, prepay: { prepayId: res.payment.prepayId, payParams: cachedPayParams } };
    }
    try {
      const prepay = await ctx.ports.payment.createJsapiPrepay({ mchId: res.payment.mchId, outTradeNo: res.payment.outTradeNo, buyerOpenid: ctx.openid!, amountFen: res.payment.amountFen, description: `无限天真手作·${res.order.skuCode}`, timeExpireIso: res.timeExpireIso });
      const cachedPay = await ctx.db.atomicUpdate<PaymentDoc>(
        COLLECTIONS.PAYMENTS,
        res.payment._id,
        (c) => c.status === "init" && (!c.prepayId || now - (c.prepayCreatedAt ?? res.order.createdAt) >= 15 * MINUTE_MS),
        (c) => ({ ...c, prepayId: prepay.prepayId, prepayPayParams: prepay.payParams, prepayCreatedAt: now }),
      );
      return { ...res, payment: cachedPay.doc ?? { ...res.payment, prepayId: prepay.prepayId, prepayPayParams: prepay.payParams, prepayCreatedAt: now }, prepay };
    } catch (prepayErr: unknown) {
      const prepayErrClass = classifyGatewayError(prepayErr);
      if (!res.reused && (prepayErrClass === "failed" || prepayErrClass === "circuit_open")) {
        const closedOrder = await ctx.db.atomicUpdate<OrderDoc>(
          COLLECTIONS.ORDERS,
          res.order._id,
          (c) => c.status === "unpaid",
          (c) => ({ ...c, status: "closed", updatedAt: now }),
        );
        const [payClosed] = await Promise.allSettled([
          ctx.db.atomicUpdate<PaymentDoc>(COLLECTIONS.PAYMENTS, res.payment._id, (c) => c.status === "init", (c) => ({ ...c, status: "closed" })),
          ...(closedOrder.updated ? [releaseStockReservationForOrderOrPackage(ctx.db, { orderIds: [res.order._id], nowUtcMs: now })] : []),
        ]);
        if (payClosed.status === "fulfilled" && !payClosed.value.updated) {
          console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "buyer.createOrder.closePaymentMissed", paymentId: res.payment._id }));
        }
      }
      throw prepayErr;
    }
  }),
  "buyer.listOrders": withBuyer(async ({ ctx, now }, p, u) => {
    const [orders, buyerAddrs] = await Promise.all([
      mall.listBuyerOrders(ctx.db, u._id, optionalBoundedInt(p.limit, "limit", 1, 100) ?? 50, now),
      ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { ownerUserId: u._id, type: "buyer_recv" }, undefined, { limit: 20 }),
    ]);
    return { orders, defaultAddress: pickDefaultAddress(buyerAddrs) };
  }),
  "buyer.confirmReceipt": withBuyer(async ({ ctx, now }, p, u) => {
    const packageId = requireString(p.packageId, "packageId", 80), pkg = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
    let owns = pkg.buyerUserId === u._id;
    if (!owns && pkg.orderIds.length > 0) owns = [...(await getManyByIds<OrderDoc>(ctx.db, COLLECTIONS.ORDERS, pkg.orderIds)).values()].some((o) => o.buyerUserId === u._id);
    if (!owns) throw new AppError(ERROR_CODES.FORBIDDEN, "无权确认他人订单收货");
    return confirmPackageSigned(ctx.db, { packageId, operatorId: u._id, now });
  }),
  "buyer.requestRefund": withBuyer(({ ctx, now }, p, u) => mall.requestMpBuyerRefund(ctx.db, {
    orderId: requireString(p.orderId, "orderId", 80), buyerUserId: u._id, reason: allowEmptyString(p.reason, "reason", "", 500),
    trigger: optionalEnum(p.trigger, "trigger", ["buyer_pre_dispatch", "buyer_in_making", "buyer_return_7d", "quality_defect", "logistics_loss"] as const),
    paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now,
  })),
  "buyer.subscribeRestock": withBuyer(({ ctx, now }, p, u) => subscribeProductRestockReminder(ctx.db, { userId: u._id, productId: requireString(p.productId, "productId", 80), nowUtcMs: now })),
  "buyer.submitTicket": (rc, p) => handleTicketSubmit(rc, p, "buyer", "after_sale"),
  "buyer.myTickets": (rc, p) => handleTicketList(rc, p, "buyer"),
} satisfies RouteMap;
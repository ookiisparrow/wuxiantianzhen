import { AppError, ERROR_CODES, asAddressId, asOrderId, asPackageId, asProductId } from "@wxtz/shared";
import type { OrderDoc, UserDoc } from "@wxtz/shared";
import { allowEmptyString, optionalBoolean, optionalBoundedInt, optionalEnum, optionalString, requireString } from "../../kit/parse.ts";
import * as mall from "../../services/buyerMall.ts";
import { checkBuyerProductSellability, confirmBuyerPackageReceipt, createBuyerOrderWithPrepay, invalidateBuyerCatalogCache, listBuyerCatalog, listBuyerOrdersWithAddress } from "../../services/buyerPortalService.ts";
import { confirmPackageSigned } from "../../services/fulfillment.ts";
import { subscribeProductRestockReminder } from "../../services/governance.ts";
import { requireMiniProgramUser } from "./guards.ts";
import { handleTicketList, handleTicketSubmit, upsertUserAddress } from "./helpers.ts";
import { defineRoutes } from "./types.ts";
import type { RouteContext } from "./types.ts";

type RC = RouteContext;
type P = Record<string, unknown>;
const withBuyer = <R, Pay = P>(fn: (rc: RC, p: Pay, u: UserDoc) => Promise<R>) => async (rc: RC, p: Pay) => fn(rc, p, await requireMiniProgramUser(rc.ctx, "mp-buyer"));
function stripOrderWeaverLinks(order: OrderDoc): OrderDoc {
  if (order.preferredWeaverId === undefined && order.reservedStockDocId === undefined) return order;
  const { preferredWeaverId: _pw, reservedStockDocId: _rs, ...safeOrder } = order;
  return safeOrder;
}
export { invalidateBuyerCatalogCache };
export const routes = defineRoutes({
  "buyer.listCatalog": ({ ctx, now }, p) => listBuyerCatalog(ctx.db, { includeSellability: optionalBoolean(p.includeSellability, "includeSellability") ?? false, app: ctx.app, openid: ctx.openid, nowUtcMs: now, isSellableWeaver: mall.isMpSellableStockWeaver }),
  "buyer.saveAddress": withBuyer(async ({ ctx, now }, p, u) => (await upsertUserAddress(ctx.db, { ownerUserId: u._id, type: "buyer_recv", payload: p, nowUtcMs: now })).address),
  "buyer.checkSellability": ({ ctx, now }, p) => checkBuyerProductSellability(ctx.db, { productId: asProductId(requireString(p.productId, "productId", 80)), qty: optionalBoundedInt(p.qty, "qty", 1, 20) ?? 1, app: ctx.app, openid: ctx.openid, nowUtcMs: now }, (args) => mall.checkProductSellability(ctx.db, args)),
  "buyer.createOrder": withBuyer(async ({ ctx, now }, p, u) => {
    const productId = asProductId(requireString(p.productId, "productId", 80)), receiverAddrId = asAddressId(requireString(p.receiverAddrId, "receiverAddrId", 80)), qty = optionalBoundedInt(p.qty, "qty", 1, 20) ?? 1;
    const referrerCreatorId = optionalString(p.referrerCreatorId, "referrerCreatorId", 64), preferredWeaverShortCode = optionalString(p.preferredWeaverShortCode, "preferredWeaverShortCode", 16), idempotencyKey = optionalString(p.idempotencyKey, "idempotencyKey", 128);
    if (referrerCreatorId && referrerCreatorId === u._id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "不能填写本人作为推荐人");
    const res = await createBuyerOrderWithPrepay(ctx.db, ctx.ports.payment, { buyerUserId: u._id, buyerOpenid: ctx.openid!, productId, receiverAddrId, qty, referrerCreatorId, idempotencyKey, ctxWxpayMchId: ctx.wxpayMchId, ctxLegalEntityId: ctx.legalEntityId, nowUtcMs: now, createOrder: (args) => mall.createMpBuyerOrder(ctx.db, { ...args, ...(preferredWeaverShortCode ? { preferredWeaverShortCode } : {}) }) });
    const { reservedStockWeaverId: _w, reservedStockDocId: _s, ...safeRes } = res;
    return { ...safeRes, order: stripOrderWeaverLinks(res.order) };
  }),
  "buyer.listOrders": withBuyer(async ({ ctx, now }, p, u) => {
    const res = await listBuyerOrdersWithAddress(ctx.db, u._id, () => mall.listBuyerOrders(ctx.db, u._id, optionalBoundedInt(p.limit, "limit", 1, 100) ?? 50, now));
    return { ...res, orders: res.orders.map((item) => ({ ...item, order: stripOrderWeaverLinks(item.order) })) };
  }),
  "buyer.confirmReceipt": withBuyer(({ ctx, now }, p, u) => {
    const packageId = asPackageId(requireString(p.packageId, "packageId", 80));
    return confirmBuyerPackageReceipt(ctx.db, u._id, packageId, () => confirmPackageSigned(ctx.db, { packageId, operatorId: u._id, now }));
  }),
  "buyer.requestRefund": withBuyer(({ ctx, now }, p, u) => mall.requestMpBuyerRefund(ctx.db, { orderId: asOrderId(requireString(p.orderId, "orderId", 80)), buyerUserId: u._id, reason: allowEmptyString(p.reason, "reason", "", 500), trigger: optionalEnum(p.trigger, "trigger", ["buyer_pre_dispatch", "buyer_in_making", "in_transit_intercept", "buyer_return_7d", "quality_defect"] as const), paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now })),
  "buyer.subscribeRestock": withBuyer(({ ctx, now }, p, u) => subscribeProductRestockReminder(ctx.db, { userId: u._id, productId: asProductId(requireString(p.productId, "productId", 80)), nowUtcMs: now })),
  "buyer.submitTicket": (rc, p) => handleTicketSubmit(rc, p, "buyer", "after_sale"),
  "buyer.myTickets": (rc, p) => handleTicketList(rc, p, "buyer"),
  "buyer.claimPassport": withBuyer(({ ctx, now }, p, u) => mall.claimBuyerPassport(ctx.db, { buyerUserId: u._id, bagQrCode: requireString(p.bagQrCode, "bagQrCode", 256), nowUtcMs: now })),
});

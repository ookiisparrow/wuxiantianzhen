import { AppError, BUYER_REFUND_TRIGGERS, ERROR_CODES, asAddressId, asOrderId, asPackageId, asProductId } from "@wxtz/shared";
import type { BuyerSafeOrderView, OrderDoc, UserDoc } from "@wxtz/shared";
import { saveUserAddressNormalized } from "../../kit/address.ts";
import { allowEmptyString, optionalBoolean, optionalBoundedInt, optionalEnum, optionalString, requireString } from "../../kit/parse.ts";
import * as mall from "../../services/buyerMall.ts";
import { checkBuyerProductSellability, confirmBuyerPackageReceipt, createBuyerOrderWithPrepay, invalidateBuyerCatalogCache, listBuyerCatalog, listBuyerOrdersWithAddress } from "../../services/buyerPortalService.ts";
import { confirmPackageSigned } from "../../services/fulfillment.ts";
import { subscribeProductRestockReminder } from "../../services/governance.ts";
import { mapObjects, pick, pickList, pickNumRecord, pickObjRecord, pickOrNull, pickStrArr, pickStrProps } from "../projection.ts";
import { requireMiniProgramUser } from "./guards.ts";
import { SAFE_ADDRESS_SPEC, handleTicketList, handleTicketSubmit, parseSaveAddressPayload } from "./helpers.ts";
import { defineRoutes } from "./types.ts";
import type { RouteContext } from "./types.ts";

type RC = RouteContext;
type P = Record<string, unknown>;
const withBuyer = <R, Pay = P>(fn: (rc: RC, p: Pay, u: UserDoc) => Promise<R>) => async (rc: RC, p: Pay) => fn(rc, p, await requireMiniProgramUser(rc.ctx, "mp-buyer"));
const reqProdId = (p: Readonly<{ productId?: unknown }>) => asProductId(requireString(p.productId, "productId", 80));
const optQty = (p: Readonly<{ qty?: unknown }>) => optionalBoundedInt(p.qty, "qty", 1, 20) ?? 1;
const projectOrder = (order: OrderDoc): BuyerSafeOrderView =>
  pick(order, "_id channel buyerUserId referrerCreatorId receiverAddrId productId preferredWeaverShortCode skuCode qty totalPaidFen buyerShipFeeFen paymentId status paidAt createdAt updatedAt");
const projectPayParams = (src: unknown) => pickStrProps(src, "appId timeStamp nonceStr package signType paySign");
const optPayParams = (src: unknown) => {
  const m = src !== undefined ? projectPayParams(src) : undefined;
  return m && Object.keys(m).length ? { prepayPayParams: m } : {};
};

export { invalidateBuyerCatalogCache };
export const routes = defineRoutes({
  "buyer.listCatalog": async ({ ctx, now }, p) => {
    const res = await listBuyerCatalog(ctx.db, { includeSellability: optionalBoolean(p.includeSellability, "includeSellability") ?? false, app: ctx.app, openid: ctx.openid, nowUtcMs: now, isSellableWeaver: mall.isMpSellableStockWeaver });
    const products = mapObjects(res.products, (prod) => ({ ...pick(prod, "_id skuCode saleType title priceFen buyerShipFeeFen etaText sortOrder isOnSale updatedAt"), coverFileIds: pickStrArr(prod.coverFileIds), detailFileIds: pickStrArr(prod.detailFileIds) }));
    return {
      products,
      readyStockBySku: pickNumRecord(res.readyStockBySku, products.map((x) => x.skuCode)),
      ...(res.sellabilityByProductId !== undefined ? { sellabilityByProductId: pickObjRecord(res.sellabilityByProductId, (s: { sellable: boolean; availableReadyUnits: number; reason?: string }) => pick(s, "sellable availableReadyUnits reason"), products.map((x) => x._id)) } : {}),
    };
  },
  "buyer.saveAddress": withBuyer(async ({ ctx, now }, p, u) => pick((await saveUserAddressNormalized(ctx.db, { ownerUserId: u._id, type: "buyer_recv", nowUtcMs: now, ...parseSaveAddressPayload(p) })).address, SAFE_ADDRESS_SPEC)),
  "buyer.checkSellability": async ({ ctx, now }, p) => pick(await checkBuyerProductSellability(ctx.db, { productId: reqProdId(p), qty: optQty(p), app: ctx.app, openid: ctx.openid, nowUtcMs: now }, (args) => mall.checkProductSellability(ctx.db, args)), "sellable availableReadyUnits reason"),
  "buyer.createOrder": withBuyer(async ({ ctx, now }, p, u) => {
    const productId = reqProdId(p), receiverAddrId = asAddressId(requireString(p.receiverAddrId, "receiverAddrId", 80)), qty = optQty(p);
    const referrerCreatorId = optionalString(p.referrerCreatorId, "referrerCreatorId", 64), preferredWeaverShortCode = optionalString(p.preferredWeaverShortCode, "preferredWeaverShortCode", 16), idempotencyKey = optionalString(p.idempotencyKey, "idempotencyKey", 128);
    if (referrerCreatorId && referrerCreatorId === u._id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "不能填写本人作为推荐人");
    const res = await createBuyerOrderWithPrepay(ctx.db, ctx.ports.payment, { buyerUserId: u._id, buyerOpenid: ctx.openid!, productId, receiverAddrId, qty, referrerCreatorId, idempotencyKey, ctxWxpayMchId: ctx.wxpayMchId, ctxLegalEntityId: ctx.legalEntityId, nowUtcMs: now, createOrder: (args) => mall.createMpBuyerOrder(ctx.db, { ...args, ...(preferredWeaverShortCode ? { preferredWeaverShortCode } : {}) }) });
    return {
      ...pick(res, "timeExpireIso reused"),
      order: projectOrder(res.order),
      payment: { ...pick(res.payment, "_id orderId buyerUserId mchId outTradeNo wxTransactionId amountFen prepayId prepayCreatedAt status paidAt"), ...optPayParams(res.payment.prepayPayParams) },
      prepay: { prepayId: res.prepay.prepayId, payParams: projectPayParams(res.prepay.payParams) },
    };
  }),
  "buyer.listOrders": withBuyer(async ({ ctx, now }, p, u) => {
    const res = await listBuyerOrdersWithAddress(ctx.db, u._id, () => mall.listBuyerOrders(ctx.db, u._id, optionalBoundedInt(p.limit, "limit", 1, 100) ?? 50, now));
    return {
      orders: mapObjects(res.orders, (item) => {
        const latestRefund = pickOrNull(item.latestRefund, "_id status trigger amountFen createdAt completedAt");
        return {
          ...pick(item, "packageId packageStatus dueAt shippedAt signedAt trackingNo carrierCode shipmentStatus bagQrCode passportClaimedAt weaverProvince weaverShortCode weaverDisplayLabel preferredWeaverShortCode prepayCreatedAt"),
          order: projectOrder(item.order),
          ...optPayParams(item.prepayPayParams),
          ...(latestRefund ? { latestRefund } : {}),
        };
      }),
      defaultAddress: pickOrNull(res.defaultAddress, SAFE_ADDRESS_SPEC),
    };
  }),
  "buyer.confirmReceipt": withBuyer(async ({ ctx, now }, p, u) => {
    const packageId = asPackageId(requireString(p.packageId, "packageId", 80));
    return pick(await confirmBuyerPackageReceipt(ctx.db, u._id, packageId, () => confirmPackageSigned(ctx.db, { packageId, operatorId: u._id, now })), "packageId packageStatus shipmentStatus signedAt settleEligibleAt fulfilledOrders");
  }),
  "buyer.requestRefund": withBuyer(async ({ ctx, now }, p, u) => pick(await mall.requestMpBuyerRefund(ctx.db, { orderId: asOrderId(requireString(p.orderId, "orderId", 80)), buyerUserId: u._id, reason: allowEmptyString(p.reason, "reason", "", 500), trigger: optionalEnum(p.trigger, "trigger", BUYER_REFUND_TRIGGERS), paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now }), "_id orderId packageId channel trigger autoApproved amountFen wxRefundId status reason createdAt completedAt")),
  "buyer.subscribeRestock": withBuyer(async ({ ctx, now }, p, u) => {
    const doc = await subscribeProductRestockReminder(ctx.db, { userId: u._id, productId: reqProdId(p), nowUtcMs: now });
    const payload = pickStrProps(doc.payload, "productId title");
    return { ...pick(doc, "_id channel scene skuCode status createdAt updatedAt"), ...(Object.keys(payload).length ? { payload } : {}) };
  }),
  "buyer.submitTicket": (rc, p) => handleTicketSubmit(rc, p, "buyer", "after_sale"),
  "buyer.myTickets": (rc, p) => handleTicketList(rc, p, "buyer"),
  "buyer.claimPassport": withBuyer(async ({ ctx, now }, p, u) => {
    const res = await mall.claimBuyerPassport(ctx.db, { buyerUserId: u._id, bagQrCode: requireString(p.bagQrCode, "bagQrCode", 256), nowUtcMs: now });
    return { ...pick(res, "bagQrCode packageId claimedAt alreadyClaimed weaverProvince weaverShortCode weaverDisplayLabel shippedAt signedAt canRepeatOrder"), items: pickList(res.items, "skuCode skuName qty") };
  }),
});

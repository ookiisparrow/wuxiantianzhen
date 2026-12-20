import type { CloudActionInput, SharedCloudActionName } from "@wxtz/shared";
import type { ActionPayloadSpec } from "./payloadValidatorTypes.ts";

export const EMPTY_SPEC = { fields: {} } as const;
export const STR_ITEM = { kind: "string" } as const;
export const E_SHIP_MODE = ["auto_pickup", "self_dropoff"] as const;
export const E_FLAG_COLOR = ["none", "yellow", "red", "green"] as const;
export const E_AFTERSALE_STAGE = ["pending_review", "confirmed"] as const;

const ADDRESS_SPEC = {
  fields: { addressId: "string", contactName: "string", contactPhone: "string", province: "string", city: "string", district: "string", detail: "string", isDefault: "boolean" },
  required: ["contactName", "province", "city", "detail"],
} as const;

const TICKET_SPEC = {
  fields: { type: "string", relatedId: "string", content: "string", photoFileIds: "array", voiceFileId: "string" },
  required: ["content"],
  arrayItems: { photoFileIds: STR_ITEM },
} as const;

export const YARN_QTY_ITEM = {
  kind: "object",
  objectSpec: { fields: { yarnCode: "string", qty: "number" }, required: ["yarnCode", "qty"] },
} as const;

const PHOTO_SLOTS_SPEC = {
  fields: { frontOnScaleCard: "string", sidePlumpness: "string" },
  required: ["frontOnScaleCard", "sidePlumpness"],
} as const;

type ClientAction = Exclude<SharedCloudActionName, `admin.${string}`>;

export const CLIENT_ACTION_PAYLOAD_SPECS = {
  "auth.login": { fields: { phoneCode: "string", phone: "string", nickname: "string" } },
  "weaver.funnelStep1": {
    fields: { province: "string", city: "string", ageConfirmed: "boolean", quizCorrectCount: "number", portfolioPhotoFileIds: "array" },
    required: ["province", "city", "quizCorrectCount", "portfolioPhotoFileIds"],
    arrayItems: { portfolioPhotoFileIds: STR_ITEM },
  },
  "weaver.unlockExamSample": EMPTY_SPEC,
  "weaver.submitTrialPhotos": {
    fields: { frontPhotoFileId: "string", sidePhotoFileId: "string" },
    required: ["frontPhotoFileId", "sidePhotoFileId"],
  },
  "weaver.scheduleSampleShipment": {
    fields: { mode: "string", pickupWindow: "string", trackingNo: "string", addressId: "string", contactName: "string", contactPhone: "string", province: "string", city: "string", district: "string", detail: "string" },
    required: ["mode"],
    enums: { mode: E_SHIP_MODE },
  },
  "weaver.signContract": { fields: { contractVersion: "string", dailyCapacityMin: "number" } },
  "weaver.confirmStarterKitReceived": EMPTY_SPEC,
  "weaver.dashboard": EMPTY_SPEC,
  "weaver.saveBankCard": {
    fields: { realName: "string", bankName: "string", bankCardNo: "string" },
    required: ["realName", "bankName", "bankCardNo"],
  },
  "weaver.saveAddress": ADDRESS_SPEC,
  "weaver.reportTrackingNo": {
    fields: { packageId: "string", trackingNo: "string", carrierCode: "string" },
    required: ["packageId", "trackingNo"],
  },
  "weaver.verifyWaybillByTrackingNo": {
    fields: { trackingNo: "string", carrierCode: "string" },
    required: ["trackingNo"],
  },
  "weaver.reportCourierNoShow": { fields: { packageId: "string", reason: "string" }, required: ["packageId"] },
  "weaver.resolveEarlyRefundChoice": {
    fields: { packageId: "string", choice: "string" },
    required: ["packageId", "choice"],
    enums: { choice: ["release_new", "keep_as_stock"] },
  },
  "weaver.respondOffer": {
    fields: { packageId: "string", decision: "string" },
    required: ["packageId", "decision"],
    enums: { decision: ["accept", "reject"] },
  },
  "weaver.getHeadPattern": { fields: { packageId: "string", skuCode: "string" }, required: ["packageId"] },
  "weaver.getPatternSignedUrl": { fields: { packageId: "string", skuCode: "string" }, required: ["packageId"] },
  "weaver.releaseOrder": { fields: { packageId: "string", reason: "string" }, required: ["packageId"] },
  "weaver.submitFinishedWork": {
    fields: { packageId: "string", photoSlots: "object", sealedPhotoFileId: "string", imageHashes: "array", bagStickerCode: "string", pickupWindow: "string", selfDropoffTrackingNo: "string", selfDropoffCarrierCode: "string" },
    required: ["packageId", "photoSlots"],
    nestedObjects: { photoSlots: PHOTO_SLOTS_SPEC },
    arrayItems: { imageHashes: STR_ITEM },
  },
  "weaver.sealAndSubmit": {
    fields: { packageId: "string", bagStickerCode: "string", sealedPhotoFileId: "string", pickupWindow: "string", selfDropoffTrackingNo: "string", selfDropoffCarrierCode: "string" },
    required: ["packageId", "bagStickerCode", "sealedPhotoFileId"],
  },
  "weaver.saveYarnDraft": { fields: { items: "array" }, required: ["items"], arrayItems: { items: YARN_QTY_ITEM } },
  "weaver.submitYarnClaim": { fields: { sendAddrId: "string", items: "array" }, required: ["sendAddrId", "items"], arrayItems: { items: YARN_QTY_ITEM } },
  "weaver.cancelYarnClaim": { fields: { claimId: "string" }, required: ["claimId"] },
  "weaver.confirmYarnReceived": { fields: { claimId: "string", confirmPhotoFileId: "string" }, required: ["claimId"] },
  "weaver.setAcceptingOrders": {
    fields: { acceptingOrders: "boolean", pauseUntil: "number", restDays: "array" },
    required: ["acceptingOrders"],
    arrayItems: { restDays: STR_ITEM },
  },
  "weaver.requestExit": EMPTY_SPEC,
  "weaver.submitTicket": TICKET_SPEC,
  "weaver.myTickets": { fields: { limit: "number" } },
  "reviewer.login": { fields: { username: "string", password: "string" }, required: ["username", "password"] },
  "reviewer.listPending": { fields: { limit: "number", reviewerToken: "string" } },
  "reviewer.getCard": { fields: { reviewId: "string", reviewerToken: "string" }, required: ["reviewId"] },
  "reviewer.decide": {
    fields: { reviewId: "string", verdict: "string", partTags: "array", dwellMs: "number", reviewerToken: "string" },
    required: ["reviewId", "verdict", "dwellMs"],
    enums: { verdict: ["exquisite", "pass", "reject"] },
    arrayItems: { partTags: STR_ITEM },
  },
  "reviewer.listHistory": { fields: { limit: "number", reviewerToken: "string" } },
  "buyer.listCatalog": { fields: { includeSellability: "boolean" } },
  "buyer.saveAddress": ADDRESS_SPEC,
  "buyer.checkSellability": { fields: { productId: "string", qty: "number" }, required: ["productId"] },
  "buyer.createOrder": {
    fields: { productId: "string", receiverAddrId: "string", qty: "number", referrerCreatorId: "string", preferredWeaverShortCode: "string", idempotencyKey: "string" },
    required: ["productId", "receiverAddrId"],
  },
  "buyer.listOrders": { fields: { limit: "number" } },
  "buyer.confirmReceipt": { fields: { packageId: "string", orderId: "string" }, required: ["packageId"] },
  "buyer.requestRefund": {
    fields: { orderId: "string", reason: "string", trigger: "string" },
    required: ["orderId"],
    enums: { trigger: ["buyer_pre_dispatch", "buyer_in_making", "in_transit_intercept", "buyer_return_7d", "quality_defect"] },
  },
  "buyer.subscribeRestock": { fields: { productId: "string" }, required: ["productId"] },
  "buyer.submitTicket": TICKET_SPEC,
  "buyer.myTickets": { fields: { limit: "number" } },
  "buyer.claimPassport": { fields: { bagQrCode: "string" }, required: ["bagQrCode"] },
  "system.health": EMPTY_SPEC,
  "webhook.wxpay": {
    fields: { headers: "object", rawBody: "string", orderId: "string", wxTransactionId: "string" },
    mapValues: { headers: "string" },
  },
  "webhook.kuaidi100": {
    fields: { paramRaw: "string", param: "string", sign: "string", packageId: "string", thirdOrderId: "string", taskId: "string", orderId: "string", state: "string", trackingNo: "string", carrierCode: "string", courierName: "string", courierPhone: "string", pickupCode: "string", shippingCostFen: "number" },
  },
  "cron.dispatchTick": { fields: { maxWaitingPerTick: "number" } },
  "cron.fiveMinuteWatchdog": EMPTY_SPEC,
  "cron.dailySettleAndReconcile": { fields: { forceFullScan: "boolean" } },
  "cron.dailyDueAndStockAlert": EMPTY_SPEC,
  "cron.weeklyGovernance": EMPTY_SPEC,
} as const satisfies { readonly [A in ClientAction]: ActionPayloadSpec<CloudActionInput<A>> };

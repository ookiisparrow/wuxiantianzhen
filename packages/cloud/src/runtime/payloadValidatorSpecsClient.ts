import { BUYER_REFUND_TRIGGERS, type CloudActionInput, type SharedCloudActionName } from "@wxtz/shared";
import type { ActionPayloadSpec, NestedObjectPayloadSpec } from "./payloadValidatorTypes.ts";

export const S = "string" as const;
export const N = "number" as const;
export const B = "boolean" as const;
export const A = "array" as const;
export const O = "object" as const;

export const objItem = <const T extends NestedObjectPayloadSpec>(objectSpec: T) =>
  ({ kind: O, objectSpec }) as const;

export const EMPTY_SPEC = { fields: {} } as const;
export const STR_ITEM = { kind: S } as const;
export const E_SHIP_MODE = ["auto_pickup", "self_dropoff"] as const;
export const E_FLAG_COLOR = ["none", "yellow", "red", "green"] as const;
export const E_AFTERSALE_STAGE = ["pending_review", "confirmed"] as const;

type FieldKindOf<Tok extends string> =
  Tok extends `#${string}` ? "number"
  : Tok extends `?${string}` ? "boolean"
  : Tok extends `@${string}` ? "array"
  : Tok extends `$${string}` ? "object"
  : "string";
type FieldKeyOf<Tok extends string> =
  Tok extends `#${infer K}` | `?${infer K}` | `@${infer K}` | `$${infer K}` ? K : Tok;
type SplitSpace<Str extends string> =
  Str extends "" ? never
  : Str extends `${infer H} ${infer T}` ? H | SplitSpace<T>
  : Str;
type ParsedFields<Spec extends string> = {
  readonly [Tok in SplitSpace<Spec> as FieldKeyOf<Tok>]: FieldKindOf<Tok>;
};

const PREFIX_KIND = { "#": N, "?": B, "@": A, $: O } as const;

export function f<const Spec extends string>(spec: Spec): { readonly fields: ParsedFields<Spec> };
export function f<const Spec extends string, const K extends string>(
  spec: Spec,
  strArrKeys: K,
): { readonly fields: ParsedFields<Spec>; readonly arrayItems: { readonly [P in SplitSpace<K>]: typeof STR_ITEM } };
export function f(spec: string, strArrKeys?: string) {
  const fields: Record<string, string> = {};
  if (spec) {
    for (const tok of spec.split(" ")) {
      const k = PREFIX_KIND[tok[0] as keyof typeof PREFIX_KIND];
      if (k) fields[tok.slice(1)] = k;
      else fields[tok] = S;
    }
  }
  if (!strArrKeys) return { fields };
  const arrayItems: Record<string, typeof STR_ITEM> = {};
  for (const key of strArrKeys.split(" ")) arrayItems[key] = STR_ITEM;
  return { fields, arrayItems };
}

export const REQ_PKG = ["packageId"] as const;
const REQ_CLAIM = ["claimId"] as const;
const REQ_PROD = ["productId"] as const;
export const REQ_ITEMS = ["items"] as const;

export const F_ADDR = "contactName contactPhone province city district detail";
export const F_TRACK = "trackingNo carrierCode";
const F_PICKUP = "pickupWindow selfDropoffTrackingNo selfDropoffCarrierCode";

const ADDRESS_SPEC = { ...f(`addressId ${F_ADDR} ?isDefault`), required: ["contactName", "province", "city", "detail"] } as const;
const TICKET_SPEC = { ...f("type relatedId content @photoFileIds voiceFileId", "photoFileIds"), required: ["content"] } as const;

export const YARN_QTY_ITEM = objItem({ ...f("yarnCode #qty"), required: ["yarnCode", "qty"] });

export const LIMIT_SPEC = f("#limit");
const REV_LIMIT_SPEC = f("#limit reviewerToken");
const PKG_SKU_SPEC = { ...f("packageId skuCode"), required: REQ_PKG } as const;
export const PKG_REASON_SPEC = { ...f("packageId reason"), required: REQ_PKG } as const;

const PHOTO_SLOTS_SPEC = { ...f("frontOnScaleCard sidePlumpness"), required: ["frontOnScaleCard", "sidePlumpness"] } as const;

type ClientAction = Exclude<SharedCloudActionName, `admin.${string}`>;

export const CLIENT_ACTION_PAYLOAD_SPECS = {
  "auth.login": f("phoneCode phone nickname"),
  "weaver.funnelStep1": {
    ...f("province city ?ageConfirmed #quizCorrectCount @portfolioPhotoFileIds", "portfolioPhotoFileIds"),
    required: ["province", "city", "quizCorrectCount", "portfolioPhotoFileIds"],
  },
  "weaver.unlockExamSample": EMPTY_SPEC,
  "weaver.submitTrialPhotos": { ...f("frontPhotoFileId sidePhotoFileId"), required: ["frontPhotoFileId", "sidePhotoFileId"] },
  "weaver.scheduleSampleShipment": { ...f(`mode pickupWindow trackingNo addressId ${F_ADDR}`), required: ["mode"], enums: { mode: E_SHIP_MODE } },
  "weaver.signContract": f("contractVersion #dailyCapacityMin"),
  "weaver.confirmStarterKitReceived": EMPTY_SPEC,
  "weaver.dashboard": EMPTY_SPEC,
  "weaver.saveBankCard": { ...f("realName bankName bankCardNo"), required: ["realName", "bankName", "bankCardNo"] },
  "weaver.saveAddress": ADDRESS_SPEC,
  "weaver.reportTrackingNo": { ...f(`packageId ${F_TRACK}`), required: ["packageId", "trackingNo"] },
  "weaver.verifyWaybillByTrackingNo": { ...f(F_TRACK), required: ["trackingNo"] },
  "weaver.reportCourierNoShow": PKG_REASON_SPEC,
  "weaver.resolveEarlyRefundChoice": { ...f("packageId choice"), required: ["packageId", "choice"], enums: { choice: ["release_new", "keep_as_stock"] } },
  "weaver.respondOffer": { ...f("packageId decision"), required: ["packageId", "decision"], enums: { decision: ["accept", "reject"] } },
  "weaver.getHeadPattern": PKG_SKU_SPEC,
  "weaver.getPatternSignedUrl": PKG_SKU_SPEC,
  "weaver.releaseOrder": PKG_REASON_SPEC,
  "weaver.submitFinishedWork": {
    ...f(`packageId $photoSlots sealedPhotoFileId @imageHashes bagStickerCode ${F_PICKUP}`, "imageHashes"),
    required: ["packageId", "photoSlots"],
    nestedObjects: { photoSlots: PHOTO_SLOTS_SPEC },
  },
  "weaver.sealAndSubmit": {
    ...f(`packageId bagStickerCode sealedPhotoFileId ${F_PICKUP}`),
    required: ["packageId", "bagStickerCode", "sealedPhotoFileId"],
  },
  "weaver.saveYarnDraft": { ...f("@items"), required: REQ_ITEMS, arrayItems: { items: YARN_QTY_ITEM } },
  "weaver.submitYarnClaim": { ...f("sendAddrId @items"), required: ["sendAddrId", "items"], arrayItems: { items: YARN_QTY_ITEM } },
  "weaver.cancelYarnClaim": { ...f("claimId"), required: REQ_CLAIM },
  "weaver.confirmYarnReceived": { ...f("claimId confirmPhotoFileId"), required: REQ_CLAIM },
  "weaver.setAcceptingOrders": { ...f("?acceptingOrders #pauseUntil @restDays", "restDays"), required: ["acceptingOrders"] },
  "weaver.requestExit": EMPTY_SPEC,
  "weaver.submitTicket": TICKET_SPEC,
  "weaver.myTickets": LIMIT_SPEC,
  "reviewer.login": { ...f("username password"), required: ["username", "password"] },
  "reviewer.listPending": REV_LIMIT_SPEC,
  "reviewer.getCard": { ...f("reviewId reviewerToken"), required: ["reviewId"] },
  "reviewer.decide": {
    ...f("reviewId verdict @partTags #dwellMs reviewerToken", "partTags"),
    required: ["reviewId", "verdict", "dwellMs"],
    enums: { verdict: ["exquisite", "pass", "reject"] },
  },
  "reviewer.listHistory": REV_LIMIT_SPEC,
  "buyer.listCatalog": f("?includeSellability"),
  "buyer.saveAddress": ADDRESS_SPEC,
  "buyer.checkSellability": { ...f("productId #qty"), required: REQ_PROD },
  "buyer.createOrder": {
    ...f("productId receiverAddrId #qty referrerCreatorId preferredWeaverShortCode idempotencyKey"),
    required: ["productId", "receiverAddrId"],
  },
  "buyer.listOrders": LIMIT_SPEC,
  "buyer.confirmReceipt": { ...f("packageId orderId"), required: REQ_PKG },
  "buyer.requestRefund": { ...f("orderId reason trigger"), required: ["orderId"], enums: { trigger: BUYER_REFUND_TRIGGERS } },
  "buyer.subscribeRestock": { ...f("productId"), required: REQ_PROD },
  "buyer.submitTicket": TICKET_SPEC,
  "buyer.myTickets": LIMIT_SPEC,
  "buyer.claimPassport": { fields: { bagQrCode: "string" }, required: ["bagQrCode"] },
  "system.health": EMPTY_SPEC,
  "webhook.wxpay": { ...f("$headers rawBody orderId wxTransactionId"), mapValues: { headers: S } },
  "webhook.kuaidi100": f(`paramRaw param sign packageId thirdOrderId taskId orderId state ${F_TRACK} courierName courierPhone pickupCode #shippingCostFen`),
  "cron.dispatchTick": f("#maxWaitingPerTick"),
  "cron.fiveMinuteWatchdog": EMPTY_SPEC,
  "cron.dailySettleAndReconcile": f("?forceFullScan"),
  "cron.dailyDueAndStockAlert": EMPTY_SPEC,
  "cron.weeklyGovernance": EMPTY_SPEC,
} as const satisfies { readonly [A in ClientAction]: ActionPayloadSpec<CloudActionInput<A>> };

import type { AddressDoc, Fen } from "@wxtz/shared";

export type PaymentRefundStatus = "SUCCESS" | "PROCESSING" | "CLOSED" | "ABNORMAL";
export interface MediaTempUrlOptions { maxAge?: number }
export type CloudTempFileRequestItem = string | { fileID: string; maxAge?: number };
export type MediaUrlResolver = (fileId: string, opts?: MediaTempUrlOptions) => Promise<string>;
export type MediaUrlBatchResolver = (fileIds: readonly string[], opts?: MediaTempUrlOptions) => Promise<Record<string, string>>;
type AddressSummary = Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">;
export interface PaymentPort {
  createJsapiPrepay(p: { mchId: string; outTradeNo: string; buyerOpenid: string; amountFen: Fen; description: string; timeExpireIso?: string }): Promise<{ prepayId: string; payParams: Record<string, string> }>;
  initiateRefund(p: { mchId: string; outTradeNo: string; outRefundNo: string; refundFen: Fen; totalFen: Fen; reason: string; notifyUrl?: string }): Promise<{ wxRefundId: string; refundId?: string; status?: PaymentRefundStatus }>;
  queryRefund?(p: { mchId?: string; outRefundNo: string }): Promise<{ refundId?: string; wxRefundId?: string; status: PaymentRefundStatus | "NOT_FOUND"; amountFen?: Fen }>;
  queryOrder?(p: { mchId?: string; outTradeNo: string }): Promise<{ tradeState: "SUCCESS" | "NOTPAY" | "CLOSED" | "REVOKED" | "USERPAYING" | "PAYERROR" | "NOT_FOUND"; wxTransactionId?: string; paidFen?: Fen }>;
}
export interface LogisticsPort {
  scheduleDoorstepPickup(p: {
    packageId: string; thirdOrderId?: string; sender: AddressSummary; receiver: AddressSummary; pickupWindow?: string;
    privacyWaybill: boolean; insuredValueFen?: Fen; billingMode?: "platform_prepaid" | "sender_cod"; carrierCode?: string; cargoName?: string; weightKg?: string;
  }): Promise<{ taskId: string; orderId?: string; carrierCode: string; trackingNo?: string; pickupCode?: string }>;
  cancelPickup(taskId: string, reason: string, orderId?: string, billingMode?: "platform_prepaid" | "sender_cod"): Promise<void>;
  subscribeTracking?(p: { packageId: string; trackingNo: string; carrierCode?: string; phone?: string }): Promise<{ subscribed: boolean }>;
}
export interface NotificationPort {
  sendMiniProgramSubscribe(p: { app?: "mp-buyer" | "mp-weaver"; openid: string; templateId: string; page: string; data: Record<string, { value: string }> }): Promise<{ delivered: boolean }>;
  sendUrgentSms(p: { phone: string; templateCode: string; params: Record<string, string> }): Promise<{ messageId: string; delivered?: boolean; skippedReason?: string }>;
}
export interface ContentSecurityPort {
  submitImageCheckAsync(p: { app?: "mp-buyer" | "mp-weaver"; openid: string; mediaUrl: string; scene: 1 | 2 | 3 | 4; mediaType?: 1 | 2 }): Promise<{ traceId: string }>;
  checkTextSafe(p: { app?: "mp-buyer" | "mp-weaver"; openid: string; content: string; scene?: 1 | 2 | 3 | 4 }): Promise<{ pass: boolean; label?: string }>;
}
export interface WeChatIdentityPort { resolvePhoneByCode(p: { app: "mp-buyer" | "mp-weaver"; code: string }): Promise<{ phone: string }> }
export interface WeChatShippingUploadParams {
  app?: "mp-buyer" | "mp-weaver"; wxTransactionId?: string; mchId?: string; outTradeNo?: string;
  trackingNo: string; carrierCode?: string; itemDesc: string; buyerOpenid: string;
  receiverContactPhone?: string; consignorContactPhone?: string; uploadTimeMs?: number;
}
export interface WeChatShippingPort {
  uploadMiniProgramShippingInfo(p: WeChatShippingUploadParams): Promise<{ uploaded: boolean; alreadyUploaded?: boolean; deferredReason?: string }>;
}
export interface ExternalPorts {
  payment: PaymentPort; logistics: LogisticsPort; notify: NotificationPort; contentSec: ContentSecurityPort;
  identity?: WeChatIdentityPort; shipping?: WeChatShippingPort;
}

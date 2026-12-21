import { AppError, ERROR_CODES, type AddressDoc, type Fen } from "@wxtz/shared";
export { DEFAULT_HTTP_MAX_RETRIES, DEFAULT_HTTP_RETRY_DELAY_MS, DEFAULT_HTTP_TIMEOUT_MS, fetchWithTimeoutAndRetry, truncateUtf8Bytes, type FetchRetryOptions } from "./http.ts";
export * from "./webhooks.ts";
export * from "./kuaidi100.ts";
export * from "./wxpay.ts";
export * from "./wechat.ts";
export type PaymentRefundStatus = "SUCCESS" | "PROCESSING" | "CLOSED" | "ABNORMAL";
export const PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC = 300;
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
export interface MockExternalPortLogs {
  prepays: Parameters<PaymentPort["createJsapiPrepay"]>[0][];
  refunds: Parameters<PaymentPort["initiateRefund"]>[0][];
  pickups: Array<Parameters<LogisticsPort["scheduleDoorstepPickup"]>[0] | { cancel: string; reason: string; orderId?: string }>;
  notifications: Array<({ type: "subscribe" } & Parameters<NotificationPort["sendMiniProgramSubscribe"]>[0]) | ({ type: "sms" } & Parameters<NotificationPort["sendUrgentSms"]>[0])>;
  imageChecks: Parameters<ContentSecurityPort["submitImageCheckAsync"]>[0][];
  phoneResolves: Parameters<WeChatIdentityPort["resolvePhoneByCode"]>[0][];
  shippingUploads: WeChatShippingUploadParams[];
}
export function createMockExternalPorts(): ExternalPorts & { logs: MockExternalPortLogs } {
  const logs: MockExternalPortLogs = { prepays: [], refunds: [], pickups: [], notifications: [], imageChecks: [], phoneResolves: [], shippingUploads: [] };
  return {
    logs,
    identity: {
      async resolvePhoneByCode(p) {
        logs.phoneResolves.push(p);
        const stripped = p.code.replace(/^wx_phone_/, "").trim();
        if (!/^1\d{10}$/.test(stripped)) throw new Error(`Invalid mock WeChat phone code: ${p.code}`);
        return { phone: stripped };
      },
    },
    payment: {
      async createJsapiPrepay(p) { logs.prepays.push(p); return { prepayId: `prepay_${p.outTradeNo}`, payParams: { package: `prepay_id=prepay_${p.outTradeNo}` } }; },
      async initiateRefund(p) { logs.refunds.push(p); return { wxRefundId: `wxref_${p.outRefundNo}`, status: "SUCCESS" }; },
    },
    logistics: {
      async scheduleDoorstepPickup(p) { logs.pickups.push(p); return { taskId: `kd100_${p.packageId}`, orderId: `kd100_ord_${p.packageId}`, carrierCode: p.carrierCode ?? "zhongtong", pickupCode: "2241" }; },
      async cancelPickup(taskId, reason, orderId) { logs.pickups.push({ cancel: taskId, reason, orderId }); },
      async subscribeTracking() { return { subscribed: true }; },
    },
    notify: {
      async sendMiniProgramSubscribe(p) { logs.notifications.push({ type: "subscribe", ...p }); return { delivered: true }; },
      async sendUrgentSms(p) { logs.notifications.push({ type: "sms", ...p }); return { messageId: `sms_${Date.now()}` }; },
    },
    contentSec: {
      async submitImageCheckAsync(p) { logs.imageChecks.push(p); return { traceId: `sec_${Date.now()}` }; },
      async checkTextSafe() { return { pass: true }; },
    },
    shipping: {
      async uploadMiniProgramShippingInfo(p) { logs.shippingUploads.push(p); return { uploaded: true }; },
    },
  };
}
export function createFailClosedExternalPorts(reason?: string): ExternalPorts {
  const suffix = reason?.trim() ? `（${reason.trim()}）` : "";
  const failPort = (port: string, method: string) => async (): Promise<never> => {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `外部网关 ${port}.${method} 未配置，生产环境拒绝回退到 Mock 实现${suffix}`, { port, method, unconfigured: true });
  };
  return {
    payment: { createJsapiPrepay: failPort("payment", "createJsapiPrepay"), initiateRefund: failPort("payment", "initiateRefund"), queryRefund: failPort("payment", "queryRefund") },
    logistics: { scheduleDoorstepPickup: failPort("logistics", "scheduleDoorstepPickup"), cancelPickup: failPort("logistics", "cancelPickup") },
    notify: { sendMiniProgramSubscribe: failPort("notify", "sendMiniProgramSubscribe"), sendUrgentSms: failPort("notify", "sendUrgentSms") },
    contentSec: { submitImageCheckAsync: failPort("contentSec", "submitImageCheckAsync"), checkTextSafe: failPort("contentSec", "checkTextSafe") },
    identity: { resolvePhoneByCode: failPort("identity", "resolvePhoneByCode") },
    shipping: { uploadMiniProgramShippingInfo: failPort("shipping", "uploadMiniProgramShippingInfo") },
  };
}
import type {
  ContentSecurityPort,
  ExternalPorts,
  LogisticsPort,
  NotificationPort,
  PaymentPort,
  WeChatIdentityPort,
  WeChatShippingUploadParams,
} from "./index.ts";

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

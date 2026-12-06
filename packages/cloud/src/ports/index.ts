import type { AddressDoc, Fen } from "@wxtz/shared";
export * from "./webhooks.ts";
export * from "./kuaidi100.ts";
export * from "./wxpay.ts";
export * from "./wechat.ts";

/**
 * Hexagonal Ports & Adapters layer for all external 3rd-party gateways.
 * Business services never call WeChat Pay, Kuaidi100, SMS, or Content Security HTTP APIs directly;
 * swapping providers (e.g., Kuaidi100 -> SF/Cainiao, or switching sole-prop mchId -> company mchId)
 * requires only swapping the adapter implementation.
 */

export interface PaymentPort {
  createJsapiPrepay(params: {
    mchId: string;
    outTradeNo: string;
    buyerOpenid: string;
    amountFen: Fen;
    description: string;
  }): Promise<{ prepayId: string; payParams: Record<string, string> }>;

  initiateRefund(params: {
    mchId: string;
    outTradeNo: string;
    outRefundNo: string;
    refundFen: Fen;
    totalFen: Fen;
    reason: string;
  }): Promise<{ wxRefundId: string }>;
}

export interface LogisticsPort {
  scheduleDoorstepPickup(params: {
    packageId: string;
    sender: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">;
    receiver: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">;
    pickupWindow?: string;
    privacyWaybill: boolean; // MUST be true to hide buyer plaintext phone/name from weaver
    insuredValueFen?: Fen;
    billingMode?: "platform_prepaid" | "sender_cod";
    carrierCode?: string;
    cargoName?: string;
    weightKg?: string;
  }): Promise<{ taskId: string; orderId?: string; carrierCode: string; trackingNo?: string; pickupCode?: string }>;

  cancelPickup(
    taskId: string,
    reason: string,
    orderId?: string,
    billingMode?: "platform_prepaid" | "sender_cod",
  ): Promise<void>;
}

export interface NotificationPort {
  sendMiniProgramSubscribe(params: {
    app?: "mp-buyer" | "mp-weaver";
    openid: string;
    templateId: string;
    page: string;
    data: Record<string, { value: string }>;
  }): Promise<{ delivered: boolean }>;

  sendUrgentSms(params: {
    phone: string;
    templateCode: string;
    params: Record<string, string>;
  }): Promise<{ messageId: string }>;
}

export interface ContentSecurityPort {
  /** Mirrors WeChat `security.mediaCheckAsync` mandatory UGC image review */
  submitImageCheckAsync(params: {
    app?: "mp-buyer" | "mp-weaver";
    openid: string;
    mediaUrl: string;
    scene: 1 | 2 | 3 | 4;
  }): Promise<{ traceId: string }>;

  checkTextSafe(params: {
    app?: "mp-buyer" | "mp-weaver";
    openid: string;
    content: string;
    scene?: 1 | 2 | 3 | 4;
  }): Promise<{ pass: boolean }>;
}

export interface WeChatIdentityPort {
  /** Exchanges WeChat `<button open-type="getPhoneNumber">` one-time code for server-verified phone */
  resolvePhoneByCode(params: {
    app: "mp-buyer" | "mp-weaver";
    code: string;
  }): Promise<{ phone: string }>;
}

export interface WeChatShippingUploadParams {
  app?: "mp-buyer" | "mp-weaver";
  wxTransactionId?: string;
  mchId?: string;
  outTradeNo?: string;
  trackingNo: string;
  carrierCode?: string;
  itemDesc: string;
  buyerOpenid: string;
  receiverContactPhone?: string;
  consignorContactPhone?: string;
  uploadTimeMs?: number;
}

export interface WeChatShippingPort {
  /**
   * Calls official WeChat Mini-Program Shipping Info Management API
   * (`POST /wxa/sec/order/upload_shipping_info`) so WeChat Pay settles funds without 10-15 day holds.
   */
  uploadMiniProgramShippingInfo(params: WeChatShippingUploadParams): Promise<{ uploaded: boolean }>;
}

export interface ExternalPorts {
  payment: PaymentPort;
  logistics: LogisticsPort;
  notify: NotificationPort;
  contentSec: ContentSecurityPort;
  identity?: WeChatIdentityPort;
  shipping?: WeChatShippingPort;
}

export interface MockExternalPortLogs {
  prepays: Parameters<PaymentPort["createJsapiPrepay"]>[0][];
  refunds: Parameters<PaymentPort["initiateRefund"]>[0][];
  pickups: Array<
    Parameters<LogisticsPort["scheduleDoorstepPickup"]>[0] | { cancel: string; reason: string; orderId?: string }
  >;
  notifications: Array<
    ({ type: "subscribe" } & Parameters<NotificationPort["sendMiniProgramSubscribe"]>[0]) |
    ({ type: "sms" } & Parameters<NotificationPort["sendUrgentSms"]>[0])
  >;
  imageChecks: Parameters<ContentSecurityPort["submitImageCheckAsync"]>[0][];
  phoneResolves: Parameters<WeChatIdentityPort["resolvePhoneByCode"]>[0][];
  shippingUploads: WeChatShippingUploadParams[];
}

/**
 * Deterministic in-memory mock ports for local testing & dry-run environments.
 */
export function createMockExternalPorts(): ExternalPorts & {
  logs: MockExternalPortLogs;
} {
  const logs: MockExternalPortLogs = {
    prepays: [],
    refunds: [],
    pickups: [],
    notifications: [],
    imageChecks: [],
    phoneResolves: [],
    shippingUploads: [],
  };

  return {
    logs,
    identity: {
      async resolvePhoneByCode(p) {
        logs.phoneResolves.push(p);
        const stripped = p.code.replace(/^wx_phone_/, "").trim();
        if (!/^1\d{10}$/.test(stripped)) {
          throw new Error(`Invalid mock WeChat phone code: ${p.code}`);
        }
        return { phone: stripped };
      },
    },
    payment: {
      async createJsapiPrepay(p) {
        logs.prepays.push(p);
        return { prepayId: `prepay_${p.outTradeNo}`, payParams: { package: `prepay_id=prepay_${p.outTradeNo}` } };
      },
      async initiateRefund(p) {
        logs.refunds.push(p);
        return { wxRefundId: `wxref_${p.outRefundNo}` };
      },
    },
    logistics: {
      async scheduleDoorstepPickup(p) {
        logs.pickups.push(p);
        return {
          taskId: `kd100_${p.packageId}`,
          orderId: `kd100_ord_${p.packageId}`,
          carrierCode: p.carrierCode ?? "zhongtong",
          pickupCode: "2241",
        };
      },
      async cancelPickup(taskId, reason, orderId) {
        logs.pickups.push({ cancel: taskId, reason, orderId });
      },
    },
    notify: {
      async sendMiniProgramSubscribe(p) {
        logs.notifications.push({ type: "subscribe", ...p });
        return { delivered: true };
      },
      async sendUrgentSms(p) {
        logs.notifications.push({ type: "sms", ...p });
        return { messageId: `sms_${Date.now()}` };
      },
    },
    contentSec: {
      async submitImageCheckAsync(p) {
        logs.imageChecks.push(p);
        return { traceId: `sec_${Date.now()}` };
      },
      async checkTextSafe() {
        return { pass: true };
      },
    },
    shipping: {
      async uploadMiniProgramShippingInfo(p) {
        logs.shippingUploads.push(p);
        return { uploaded: true };
      },
    },
  };
}

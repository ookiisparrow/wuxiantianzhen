import { AppError, ERROR_CODES } from "@wxtz/shared";
import type { ExternalPorts } from "./types.ts";
export { DEFAULT_HTTP_MAX_RETRIES, DEFAULT_HTTP_RETRY_DELAY_MS, DEFAULT_HTTP_TIMEOUT_MS, fetchWithTimeoutAndRetry, truncateUtf8Bytes, type FetchRetryOptions } from "./http.ts";
export * from "./webhooks.ts";
export * from "./kuaidi100.ts";
export * from "./wxpay.ts";
export * from "./wechat.ts";
export * from "./types.ts";
export const PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC = 300;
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
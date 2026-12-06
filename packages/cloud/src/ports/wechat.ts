import { AppError, ERROR_CODES, toCstDate } from "@wxtz/shared";
import type {
  ContentSecurityPort,
  NotificationPort,
  WeChatIdentityPort,
  WeChatShippingPort,
} from "./index.ts";

const CARRIER_TO_WECHAT_EXPRESS_COMPANY: Readonly<Record<string, string>> = {
  zhongtong: "ZTO",
  zto: "ZTO",
  yuantong: "YTO",
  yto: "YTO",
  shentong: "STO",
  sto: "STO",
  yunda: "YD",
  yd: "YD",
  jtexpress: "JTSD",
  jtsd: "JTSD",
  shunfeng: "SF",
  sf: "SF",
  jd: "JD",
  jingdong: "JD",
  ems: "EMS",
  youzhengguonei: "EMS",
};

/**
 * Maps Kuaidi100 carrier codes to WeChat Shipping Info Management standard `express_company` IDs.
 */
export function mapCarrierToWeChatExpressCompany(carrierCode?: string): string {
  const clean = carrierCode?.trim() ?? "";
  if (!clean) return "ZTO";
  const mapped = CARRIER_TO_WECHAT_EXPRESS_COMPANY[clean.toLowerCase()];
  return mapped ?? clean.toUpperCase();
}

/**
 * Masks a 11-digit Chinese mobile number for WeChat Shipping Info `contact` (required by SF Express).
 */
export function maskPhoneForWeChatShipping(phone?: string): string | undefined {
  const digits = (phone ?? "").replace(/\D/g, "");
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}****${digits.slice(7)}`;
  }
  return undefined;
}

/**
 * Formats a UTC millisecond timestamp as RFC 3339 in CST (`+08:00`) required by WeChat `upload_time`.
 */
export function formatRfc3339Cst(utcMs: number): string {
  const cst = toCstDate(utcMs);
  const yyyy = cst.getUTCFullYear();
  const mm = String(cst.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(cst.getUTCDate()).padStart(2, "0");
  const hh = String(cst.getUTCHours()).padStart(2, "0");
  const mi = String(cst.getUTCMinutes()).padStart(2, "0");
  const ss = String(cst.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}+08:00`;
}

export const WECHAT_API_DEFAULT_BASE_URL = "https://api.weixin.qq.com";
export const WECHAT_API_DEFAULT_TIMEOUT_MS = 8000;

export type WeChatMiniAppKey = "mp-buyer" | "mp-weaver";

export interface WeChatAppCredential {
  appId: string;
  appSecret: string;
}

export interface WeChatMiniAppConfig {
  buyer?: WeChatAppCredential;
  weaver?: WeChatAppCredential;
  /** Optional API base URL override for proxy/testing (`WXTZ_WX_API_BASE_URL`) */
  baseUrl?: string;
  /** Target state for subscribe messages (`WXTZ_WX_MINIPROGRAM_STATE`: formal | developer | trial) */
  miniprogramState?: "formal" | "developer" | "trial";
  /** Outbound HTTP timeout in ms (default: 8000, range 500-30000) */
  timeoutMs?: number;
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const INVALID_TOKEN_ERRCODES = new Set([40001, 40014, 42001]);

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readAppPair(
  env: Readonly<Record<string, string | undefined>>,
  idKey: string,
  secretKey: string,
  label: string,
): WeChatAppCredential | undefined {
  const appId = env[idKey]?.trim() ?? "";
  const appSecret = env[secretKey]?.trim() ?? "";
  if (!appId && !appSecret) return undefined;
  if (!appId || !appSecret) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `${label}小程序配置不完整，${idKey} 与 ${secretKey} 必须同时配置或同时留空`,
      { missing: !appId ? [idKey] : [secretKey] },
    );
  }
  return { appId, appSecret };
}

/**
 * Loads WeChat MiniProgram Open API credentials from environment variables.
 * Returns `null` when neither MiniProgram pair is configured (allowing local mock fallback).
 * Fails closed (`VALIDATION_ERROR`) if either pair is half-configured.
 */
export function loadWeChatMiniAppConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WeChatMiniAppConfig | null {
  const buyer = readAppPair(env, "WXTZ_WX_BUYER_APP_ID", "WXTZ_WX_BUYER_APP_SECRET", "买家端");
  const weaver = readAppPair(env, "WXTZ_WX_WEAVER_APP_ID", "WXTZ_WX_WEAVER_APP_SECRET", "织女端");
  if (!buyer && !weaver) {
    return null;
  }

  const baseUrl = (env.WXTZ_WX_API_BASE_URL?.trim() || WECHAT_API_DEFAULT_BASE_URL).replace(/\/+$/, "");
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WX_API_BASE_URL 必须是合法的 HTTP(S) URL");
  }
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WX_API_BASE_URL 仅支持 http/https 协议");
  }

  const rawState = env.WXTZ_WX_MINIPROGRAM_STATE?.trim() || "formal";
  if (rawState !== "formal" && rawState !== "developer" && rawState !== "trial") {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "WXTZ_WX_MINIPROGRAM_STATE 必须为 formal、developer 或 trial",
    );
  }

  let timeoutMs = WECHAT_API_DEFAULT_TIMEOUT_MS;
  const rawTimeout = env.WXTZ_WX_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 500 || n > 30000) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WX_TIMEOUT_MS 必须是 500-30000 的整数");
    }
    timeoutMs = n;
  }

  return {
    buyer,
    weaver,
    baseUrl,
    miniprogramState: rawState,
    timeoutMs,
  };
}

/**
 * Builds the `appId -> MiniProgramApp` lookup table used by `createCloudMainHandler` to trust `wxCtx.APPID`.
 */
export function buildAppByAppIdFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, WeChatMiniAppKey> {
  const out: Record<string, WeChatMiniAppKey> = {};
  const buyerId = env.WXTZ_WX_BUYER_APP_ID?.trim();
  const weaverId = env.WXTZ_WX_WEAVER_APP_ID?.trim();
  if (buyerId) out[buyerId] = "mp-buyer";
  if (weaverId) out[weaverId] = "mp-weaver";
  return out;
}

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

/**
 * Real zero-dependency WeChat MiniProgram Open API adapters covering:
 * - `WeChatIdentityPort.resolvePhoneByCode` (`POST /wxa/business/getuserphonenumber`)
 * - `ContentSecurityPort.submitImageCheckAsync` (`POST /wxa/media_check_async`)
 * - `ContentSecurityPort.checkTextSafe` (`POST /wxa/msg_sec_check`)
 * - `NotificationPort.sendMiniProgramSubscribe` (`POST /cgi-bin/message/subscribe/send`)
 * Uses `POST /cgi-bin/stable_token` with per-app in-memory caching and 1x auto-refresh on token expiry.
 */
export function createWeChatOpenApiPorts(
  config: WeChatMiniAppConfig,
  deps?: {
    fetchImpl?: typeof fetch;
    nowUtcMs?: () => number;
    smsFallback?: NotificationPort["sendUrgentSms"];
  },
): {
  identity: WeChatIdentityPort;
  contentSec: ContentSecurityPort;
  notify: NotificationPort;
  shipping: WeChatShippingPort;
} {
  if (!config.buyer && !config.weaver) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信开放接口适配器至少需要配置一个小程序 AppID/AppSecret");
  }

  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "当前运行环境不支持全局 fetch");
  }
  const nowUtcMs = deps?.nowUtcMs ?? (() => Date.now());
  const baseUrl = (config.baseUrl || WECHAT_API_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? WECHAT_API_DEFAULT_TIMEOUT_MS;
  const miniprogramState = config.miniprogramState ?? "formal";

  const tokenCache = new Map<WeChatMiniAppKey, CachedToken>();
  const inflightToken = new Map<WeChatMiniAppKey, Promise<string>>();
  const inflightForceRefresh = new Map<WeChatMiniAppKey, Promise<string>>();

  function resolveCredential(app?: WeChatMiniAppKey): { key: WeChatMiniAppKey; cred: WeChatAppCredential } {
    if (app === "mp-buyer") {
      if (!config.buyer) {
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "未配置买家端小程序 AppID/AppSecret");
      }
      return { key: "mp-buyer", cred: config.buyer };
    }
    if (app === "mp-weaver") {
      if (!config.weaver) {
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "未配置织女端小程序 AppID/AppSecret");
      }
      return { key: "mp-weaver", cred: config.weaver };
    }
    if (config.weaver) return { key: "mp-weaver", cred: config.weaver };
    return { key: "mp-buyer", cred: config.buyer! };
  }

  async function postJson(url: string, body: Record<string, unknown>, label: string): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let rawText: string;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信接口请求失败 (${label}): ${msg}`, {
        provider: "wechat_openapi",
        api: label,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信接口返回 HTTP ${response.status} (${label})`,
        { provider: "wechat_openapi", api: label, httpStatus: response.status },
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信接口响应非合法 JSON (${label})`, {
        provider: "wechat_openapi",
        api: label,
      });
    }
    if (!isPlainRecord(parsed)) {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信接口响应结构非法 (${label})`, {
        provider: "wechat_openapi",
        api: label,
      });
    }
    return parsed;
  }

  async function fetchStableToken(appKey: WeChatMiniAppKey, cred: WeChatAppCredential, forceRefresh: boolean): Promise<string> {
    const now = nowUtcMs();
    if (!forceRefresh) {
      const cached = tokenCache.get(appKey);
      if (cached && cached.expiresAtMs > now) {
        return cached.accessToken;
      }
      const pendingForce = inflightForceRefresh.get(appKey);
      if (pendingForce) return pendingForce;
      const pending = inflightToken.get(appKey);
      if (pending) return pending;
    } else {
      const pendingForce = inflightForceRefresh.get(appKey);
      if (pendingForce) return pendingForce;
    }

    const promise = (async () => {
      const data = await postJson(
        `${baseUrl}/cgi-bin/stable_token`,
        {
          grant_type: "client_credential",
          appid: cred.appId,
          secret: cred.appSecret,
          force_refresh: forceRefresh,
        },
        "stable_token",
      );

      const errcode = typeof data.errcode === "number" ? data.errcode : 0;
      const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
      if (errcode !== 0 || !accessToken) {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `获取微信 access_token 失败 (${appKey}, errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
          { provider: "wechat_openapi", api: "stable_token", errcode },
        );
      }

      const expiresInSec = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 7200;
      const ttlMs = Math.max(60_000, expiresInSec * 1000 - TOKEN_REFRESH_MARGIN_MS);
      tokenCache.set(appKey, { accessToken, expiresAtMs: nowUtcMs() + ttlMs });
      return accessToken;
    })();

    const tracker = forceRefresh ? inflightForceRefresh : inflightToken;
    tracker.set(appKey, promise);
    try {
      return await promise;
    } finally {
      if (tracker.get(appKey) === promise) {
        tracker.delete(appKey);
      }
    }
  }

  async function refreshInvalidToken(
    appKey: WeChatMiniAppKey,
    cred: WeChatAppCredential,
    failedToken: string,
  ): Promise<string> {
    const cached = tokenCache.get(appKey);
    if (cached && cached.accessToken !== failedToken && cached.expiresAtMs > nowUtcMs()) {
      return cached.accessToken;
    }
    const pendingForce = inflightForceRefresh.get(appKey);
    if (pendingForce) {
      return pendingForce;
    }
    if (cached && cached.accessToken === failedToken) {
      tokenCache.delete(appKey);
    }
    return fetchStableToken(appKey, cred, true);
  }

  async function callWithToken(
    app: WeChatMiniAppKey | undefined,
    endpointPath: string,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { key, cred } = resolveCredential(app);
    let token = await fetchStableToken(key, cred, false);
    let data = await postJson(
      `${baseUrl}${endpointPath}?access_token=${encodeURIComponent(token)}`,
      body,
      endpointPath,
    );
    const errcode = typeof data.errcode === "number" ? data.errcode : 0;
    if (INVALID_TOKEN_ERRCODES.has(errcode)) {
      token = await refreshInvalidToken(key, cred, token);
      data = await postJson(
        `${baseUrl}${endpointPath}?access_token=${encodeURIComponent(token)}`,
        body,
        endpointPath,
      );
    }
    return data;
  }

  const identity: WeChatIdentityPort = {
    async resolvePhoneByCode(params) {
      const code = params.code.trim();
      if (!code) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "缺少微信手机号授权 code");
      }
      const data = await callWithToken(params.app, "/wxa/business/getuserphonenumber", { code });
      const errcode = typeof data.errcode === "number" ? data.errcode : 0;
      if (errcode !== 0) {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `微信手机号换取失败 (errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
          { provider: "wechat_openapi", api: "getuserphonenumber", errcode },
        );
      }
      const info = isPlainRecord(data.phone_info) ? data.phone_info : undefined;
      const rawPhone =
        (typeof info?.purePhoneNumber === "string" && info.purePhoneNumber.trim()) ||
        (typeof info?.phoneNumber === "string" && info.phoneNumber.trim()) ||
        "";
      const normalized = rawPhone.replace(/^\+?86(?=1\d{10}$)/, "");
      if (!normalized) {
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信手机号接口响应缺少 phone_info.purePhoneNumber", {
          provider: "wechat_openapi",
          api: "getuserphonenumber",
        });
      }
      return { phone: normalized };
    },
  };

  const contentSec: ContentSecurityPort = {
    async submitImageCheckAsync(params) {
      const openid = params.openid.trim();
      const mediaUrl = params.mediaUrl.trim();
      if (!openid || !mediaUrl) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图片安全检测缺少 openid 或 mediaUrl");
      }
      const data = await callWithToken(params.app, "/wxa/media_check_async", {
        media_url: mediaUrl,
        media_type: 2,
        version: 2,
        scene: params.scene,
        openid,
      });
      const errcode = typeof data.errcode === "number" ? data.errcode : 0;
      if (errcode !== 0) {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `微信图片内容安全提交失败 (errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
          { provider: "wechat_openapi", api: "media_check_async", errcode },
        );
      }
      const traceId = typeof data.trace_id === "string" ? data.trace_id.trim() : "";
      if (!traceId) {
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信图片安全检测响应缺少 trace_id", {
          provider: "wechat_openapi",
          api: "media_check_async",
        });
      }
      return { traceId };
    },

    async checkTextSafe(params) {
      const openid = params.openid.trim();
      const content = params.content.trim();
      if (!content) {
        return { pass: true };
      }
      if (!openid) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "文本安全检测缺少 openid");
      }
      const data = await callWithToken(params.app, "/wxa/msg_sec_check", {
        content,
        version: 2,
        scene: params.scene ?? 2,
        openid,
      });
      const errcode = typeof data.errcode === "number" ? data.errcode : 0;
      if (errcode === 87014) {
        return { pass: false };
      }
      if (errcode !== 0) {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `微信文本内容安全检测失败 (errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
          { provider: "wechat_openapi", api: "msg_sec_check", errcode },
        );
      }
      const result = isPlainRecord(data.result) ? data.result : undefined;
      if (result && typeof result.suggest === "string") {
        return { pass: result.suggest === "pass" };
      }
      return { pass: true };
    },
  };

  const notify: NotificationPort = {
    async sendMiniProgramSubscribe(params) {
      const openid = params.openid.trim();
      const templateId = params.templateId.trim();
      if (!openid || !templateId) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "发送微信订阅消息缺少 openid 或 templateId");
      }
      const data = await callWithToken(params.app, "/cgi-bin/message/subscribe/send", {
        touser: openid,
        template_id: templateId,
        page: params.page,
        data: params.data,
        miniprogram_state: miniprogramState,
      });
      const errcode = typeof data.errcode === "number" ? data.errcode : 0;
      if (errcode === 0) {
        return { delivered: true };
      }
      // 43101 = user refused or did not subscribe to this message template
      if (errcode === 43101) {
        return { delivered: false };
      }
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信订阅消息发送失败 (errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
        { provider: "wechat_openapi", api: "subscribe_send", errcode },
      );
    },

    async sendUrgentSms(params) {
      if (deps?.smsFallback) {
        return deps.smsFallback(params);
      }
      return { messageId: `sms_noop_${nowUtcMs()}` };
    },
  };

  const shipping: WeChatShippingPort = {
    async uploadMiniProgramShippingInfo(params) {
      const trackingNo = params.trackingNo.trim();
      const buyerOpenid = params.buyerOpenid.trim();
      const itemDesc = params.itemDesc.trim().slice(0, 120) || "手工钩织作品";
      const wxTransactionId = params.wxTransactionId?.trim() ?? "";
      const mchId = params.mchId?.trim() ?? "";
      const outTradeNo = params.outTradeNo?.trim() ?? "";
      if (!trackingNo || !buyerOpenid) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信发货信息回传缺少 trackingNo 或 buyerOpenid");
      }
      if (!wxTransactionId && (!mchId || !outTradeNo)) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          "微信发货信息回传需提供 wxTransactionId 或 (mchId + outTradeNo)",
        );
      }

      const orderKey = wxTransactionId
        ? { order_number_type: 2, transaction_id: wxTransactionId }
        : { order_number_type: 1, mchid: mchId, out_trade_no: outTradeNo };

      const receiverContact = maskPhoneForWeChatShipping(params.receiverContactPhone);
      const consignorContact = maskPhoneForWeChatShipping(params.consignorContactPhone);
      const contact: Record<string, string> = {};
      if (consignorContact) contact.consignor_contact = consignorContact;
      if (receiverContact) contact.receiver_contact = receiverContact;

      const shippingItem: Record<string, unknown> = {
        tracking_no: trackingNo,
        express_company: mapCarrierToWeChatExpressCompany(params.carrierCode),
        item_desc: itemDesc,
      };
      if (Object.keys(contact).length > 0) {
        shippingItem.contact = contact;
      }

      const data = await callWithToken(params.app ?? "mp-buyer", "/wxa/sec/order/upload_shipping_info", {
        order_key: orderKey,
        logistics_type: 1,
        delivery_mode: 1,
        shipping_list: [shippingItem],
        upload_time: formatRfc3339Cst(params.uploadTimeMs ?? nowUtcMs()),
        payer: { openid: buyerOpenid },
      });
      const errcode = typeof data.errcode === "number" ? data.errcode : 0;
      if (errcode === 0) {
        return { uploaded: true };
      }
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信发货信息回传失败 (errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
        { provider: "wechat_openapi", api: "upload_shipping_info", errcode },
      );
    },
  };

  return { identity, contentSec, notify, shipping };
}

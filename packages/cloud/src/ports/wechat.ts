import { AppError, ERROR_CODES, toCstDate } from "@wxtz/shared";
import type { ContentSecurityPort, NotificationPort, WeChatIdentityPort, WeChatShippingPort } from "./index.ts";
import { fetchJsonChecked, isPlainRecord, parseHttpUrl, parseTimeoutEnv, pickNonEmptyString, resolveFetchImpl } from "./http.ts";

const CARRIER_TO_WECHAT_EXPRESS_COMPANY: Readonly<Record<string, string>> = {
  zhongtong: "ZTO", zto: "ZTO", yuantong: "YTO", yto: "YTO", shentong: "STO", sto: "STO",
  yunda: "YD", yd: "YD", jtexpress: "JTSD", jitu: "JTSD", jtsd: "JTSD", shunfeng: "SF", sf: "SF",
  jd: "JD", jingdong: "JD", ems: "EMS", youzhengguonei: "EMS", youzhengbk: "YZBK", yzbk: "YZBK",
  debangkuaidi: "DBL", debangwuliu: "DBL", dbl: "DBL", huitongkuaidi: "HTKY", baishiwuliu: "HTKY", htky: "HTKY",
  tiantian: "TTKDEX", ttkdex: "TTKDEX", danniao: "DNWL", suning: "SNWL", annengwuliu: "ANE", kuayue: "KYE", zhaijisong: "ZJS",
};

/** Maps Kuaidi100 carrier codes to WeChat Shipping Info `express_company` IDs; rejects unresolved `"auto"`. */
export function mapCarrierToWeChatExpressCompany(carrierCode?: string): string {
  const clean = carrierCode?.trim() ?? "";
  if (!clean) return "ZTO";
  const lower = clean.toLowerCase();
  if (lower === "auto") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递公司编码尚未解析（carrierCode=auto），暂缓回传微信发货信息", {
      provider: "wechat_openapi", api: "upload_shipping_info", deferredReason: "unresolved_carrier_auto", retryable: false,
    });
  }
  return CARRIER_TO_WECHAT_EXPRESS_COMPANY[lower] ?? clean.toUpperCase();
}

export function maskPhoneForWeChatShipping(phone?: string): string | undefined {
  const digits = (phone ?? "").replace(/\D/g, "");
  return digits.length === 11 ? `${digits.slice(0, 3)}****${digits.slice(7)}` : undefined;
}

export function formatRfc3339Cst(utcMs: number): string {
  const c = toCstDate(utcMs);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${c.getUTCFullYear()}-${p(c.getUTCMonth() + 1)}-${p(c.getUTCDate())}T${p(c.getUTCHours())}:${p(c.getUTCMinutes())}:${p(c.getUTCSeconds())}+08:00`;
}

export const WECHAT_API_DEFAULT_BASE_URL = "https://api.weixin.qq.com";
export const WECHAT_API_DEFAULT_TIMEOUT_MS = 8000;
export type WeChatMiniAppKey = "mp-buyer" | "mp-weaver";
export interface WeChatAppCredential { appId: string; appSecret: string }
export interface WeChatMiniAppConfig {
  buyer?: WeChatAppCredential; weaver?: WeChatAppCredential;
  baseUrl?: string; miniprogramState?: "formal" | "developer" | "trial"; timeoutMs?: number;
}

const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const SHORT_TOKEN_REFRESH_MARGIN_MS = 5 * 1000;
const FORCE_REFRESH_COOLDOWN_MS = 60 * 1000;
const NON_FORCE_RETRY_MIN_AGE_MS = 5 * 1000;
const INVALID_TOKEN_ERRCODES = new Set([40001, 40014, 42001]);
const SUBSCRIBE_OPT_OUT_ERRCODES = new Set([43101, 43107, 43108]);
const ALREADY_UPLOADED_SHIPPING_ERRCODES = new Set([10060004, 10060023]);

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
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${label}小程序配置不完整，${idKey} 与 ${secretKey} 必须同时配置或同时留空`, {
      missing: !appId ? [idKey] : [secretKey],
    });
  }
  return { appId, appSecret };
}

export function loadWeChatMiniAppConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WeChatMiniAppConfig | null {
  const buyer = readAppPair(env, "WXTZ_WX_BUYER_APP_ID", "WXTZ_WX_BUYER_APP_SECRET", "买家端");
  const weaver = readAppPair(env, "WXTZ_WX_WEAVER_APP_ID", "WXTZ_WX_WEAVER_APP_SECRET", "织女端");
  if (!buyer && !weaver) return null;

  const baseUrl = parseHttpUrl((env.WXTZ_WX_API_BASE_URL?.trim() || WECHAT_API_DEFAULT_BASE_URL).replace(/\/+$/, ""), "WXTZ_WX_API_BASE_URL");
  const rawState = env.WXTZ_WX_MINIPROGRAM_STATE?.trim() || "formal";
  if (rawState !== "formal" && rawState !== "developer" && rawState !== "trial") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WX_MINIPROGRAM_STATE 必须为 formal、developer 或 trial");
  }
  return {
    buyer, weaver, baseUrl, miniprogramState: rawState,
    timeoutMs: parseTimeoutEnv(env.WXTZ_WX_TIMEOUT_MS, "WXTZ_WX_TIMEOUT_MS", WECHAT_API_DEFAULT_TIMEOUT_MS),
  };
}

export function buildAppByAppIdFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, WeChatMiniAppKey> {
  const out: Record<string, WeChatMiniAppKey> = {};
  if (env.WXTZ_WX_BUYER_APP_ID?.trim()) out[env.WXTZ_WX_BUYER_APP_ID.trim()] = "mp-buyer";
  if (env.WXTZ_WX_WEAVER_APP_ID?.trim()) out[env.WXTZ_WX_WEAVER_APP_ID.trim()] = "mp-weaver";
  return out;
}

const getErrCode = (data: Record<string, unknown>): number => (typeof data.errcode === "number" ? data.errcode : 0);

function assertWeChatOk(data: Record<string, unknown>, api: string, label: string): void {
  const errcode = getErrCode(data);
  if (errcode !== 0) {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${label} (errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`, {
      provider: "wechat_openapi", api, errcode,
    });
  }
}

interface CachedToken { accessToken: string; fetchedAtMs: number; expiresAtMs: number }

/** Real zero-dependency WeChat MiniProgram OpenAPI adapters with `stable_token` singleflight & 60s cooldown. */
export function createWeChatOpenApiPorts(
  config: WeChatMiniAppConfig,
  deps?: { fetchImpl?: typeof fetch; nowUtcMs?: () => number; smsFallback?: NotificationPort["sendUrgentSms"] },
): { identity: WeChatIdentityPort; contentSec: ContentSecurityPort; notify: NotificationPort; shipping: WeChatShippingPort } {
  if (!config.buyer && !config.weaver) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信开放接口适配器至少需要配置一个小程序 AppID/AppSecret");
  }
  const fetchImpl = resolveFetchImpl(deps?.fetchImpl);
  const nowUtcMs = deps?.nowUtcMs ?? Date.now;
  const baseUrl = (config.baseUrl || WECHAT_API_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? WECHAT_API_DEFAULT_TIMEOUT_MS;
  const miniprogramState = config.miniprogramState ?? "formal";

  const tokenCache = new Map<WeChatMiniAppKey, CachedToken>();
  const inflightToken = new Map<WeChatMiniAppKey, Promise<string>>();
  const inflightForceRefresh = new Map<WeChatMiniAppKey, Promise<string>>();
  const tokenGen = new Map<WeChatMiniAppKey, number>();
  const lastForceRefreshAt = new Map<WeChatMiniAppKey, number>();

  function resolveCredential(app?: WeChatMiniAppKey): { key: WeChatMiniAppKey; cred: WeChatAppCredential } {
    if (app === "mp-buyer") {
      if (!config.buyer) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "未配置买家端小程序 AppID/AppSecret");
      return { key: "mp-buyer", cred: config.buyer };
    }
    if (app === "mp-weaver") {
      if (!config.weaver) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "未配置织女端小程序 AppID/AppSecret");
      return { key: "mp-weaver", cred: config.weaver };
    }
    if (app !== undefined) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法小程序标识 app: ${String(app)}`);
    if (config.buyer && !config.weaver) return { key: "mp-buyer", cred: config.buyer };
    if (config.weaver && !config.buyer) return { key: "mp-weaver", cred: config.weaver };
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "已同时配置买家端与织女端小程序凭证，调用微信开放接口必须显式指定 app");
  }

  const postJson = (url: string, body: Record<string, unknown>, label: string, idempotent: boolean) =>
    fetchJsonChecked(
      fetchImpl, url,
      { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify(body) },
      { provider: "wechat_openapi", label, errorPrefix: "微信接口", detailKey: "api", timeoutMs, idempotent },
    ) as Promise<Record<string, unknown>>;

  async function fetchStableToken(appKey: WeChatMiniAppKey, cred: WeChatAppCredential, forceRefresh: boolean): Promise<string> {
    const now = nowUtcMs();
    if (!forceRefresh) {
      const cached = tokenCache.get(appKey);
      if (cached && cached.expiresAtMs > now) return cached.accessToken;
      const pending = inflightForceRefresh.get(appKey) ?? inflightToken.get(appKey);
      if (pending) return pending;
    } else if (inflightForceRefresh.has(appKey)) {
      return inflightForceRefresh.get(appKey)!;
    }

    const myGen = (tokenGen.get(appKey) ?? 0) + (forceRefresh ? 1 : 0);
    if (forceRefresh) {
      tokenGen.set(appKey, myGen);
      lastForceRefreshAt.set(appKey, now);
    }

    const promise = (async () => {
      const data = await postJson(
        `${baseUrl}/cgi-bin/stable_token`,
        { grant_type: "client_credential", appid: cred.appId, secret: cred.appSecret, force_refresh: forceRefresh },
        "stable_token",
        true,
      );
      const errcode = getErrCode(data);
      const accessToken = pickNonEmptyString(data.access_token) ?? "";
      if (errcode !== 0 || !accessToken) {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `获取微信 access_token 失败 (${appKey}, errcode=${errcode}): ${String(data.errmsg ?? "未知错误")}`,
          { provider: "wechat_openapi", api: "stable_token", errcode },
        );
      }
      const expiresInSec = typeof data.expires_in === "number" && Number.isFinite(data.expires_in) && data.expires_in > 0 ? data.expires_in : 7200;
      const ttlMs =
        expiresInSec <= 300
          ? Math.max(0, expiresInSec * 1000 - SHORT_TOKEN_REFRESH_MARGIN_MS)
          : Math.max(60_000, expiresInSec * 1000 - TOKEN_REFRESH_MARGIN_MS);
      if ((tokenGen.get(appKey) ?? 0) === myGen && ttlMs > 0) {
        const fetchedAtMs = nowUtcMs();
        tokenCache.set(appKey, { accessToken, fetchedAtMs, expiresAtMs: fetchedAtMs + ttlMs });
      }
      return accessToken;
    })();

    const tracker = forceRefresh ? inflightForceRefresh : inflightToken;
    tracker.set(appKey, promise);
    try {
      return await promise;
    } finally {
      if (tracker.get(appKey) === promise) tracker.delete(appKey);
    }
  }

  async function refreshInvalidToken(appKey: WeChatMiniAppKey, cred: WeChatAppCredential, failedToken: string): Promise<string> {
    const now = nowUtcMs();
    const cached = tokenCache.get(appKey);
    if (cached && cached.accessToken !== failedToken && cached.expiresAtMs > now) return cached.accessToken;
    if (inflightForceRefresh.has(appKey)) return inflightForceRefresh.get(appKey)!;

    const cachedAgeMs = cached && cached.accessToken === failedToken ? now - cached.fetchedAtMs : Number.POSITIVE_INFINITY;
    if (cached && cached.accessToken === failedToken) tokenCache.delete(appKey);

    let candidate = failedToken;
    if (cachedAgeMs >= NON_FORCE_RETRY_MIN_AGE_MS) {
      candidate = await fetchStableToken(appKey, cred, false);
      if (candidate !== failedToken) return candidate;
    }
    const lastForce = lastForceRefreshAt.get(appKey);
    if (lastForce !== undefined && nowUtcMs() - lastForce < FORCE_REFRESH_COOLDOWN_MS) return candidate;
    tokenCache.delete(appKey);
    return fetchStableToken(appKey, cred, true);
  }

  async function callWithToken(app: WeChatMiniAppKey | undefined, path: string, body: Record<string, unknown>, idempotent: boolean) {
    const { key, cred } = resolveCredential(app);
    const token = await fetchStableToken(key, cred, false);
    const exec = (tk: string) => postJson(`${baseUrl}${path}?access_token=${encodeURIComponent(tk)}`, body, path, idempotent);
    let data = await exec(token);
    if (INVALID_TOKEN_ERRCODES.has(getErrCode(data))) {
      const nextToken = await refreshInvalidToken(key, cred, token);
      if (nextToken !== token) data = await exec(nextToken);
    }
    return data;
  }

  return {
    identity: {
      async resolvePhoneByCode(params) {
        const code = params.code.trim();
        if (!code) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "缺少微信手机号授权 code");
        const data = await callWithToken(params.app, "/wxa/business/getuserphonenumber", { code }, false);
        assertWeChatOk(data, "getuserphonenumber", "微信手机号换取失败");
        const info = isPlainRecord(data.phone_info) ? data.phone_info : undefined;
        const normalized = (pickNonEmptyString(info?.purePhoneNumber, info?.phoneNumber) ?? "").replace(/^\+?86(?=1\d{10}$)/, "");
        if (!normalized) {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信手机号接口响应缺少 phone_info.purePhoneNumber", { provider: "wechat_openapi", api: "getuserphonenumber" });
        }
        return { phone: normalized };
      },
    },
    contentSec: {
      async submitImageCheckAsync(params) {
        const openid = params.openid.trim();
        const mediaUrl = params.mediaUrl.trim();
        if (!openid || !mediaUrl) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "图片安全检测缺少 openid 或 mediaUrl");
        const data = await callWithToken(
          params.app, "/wxa/media_check_async",
          { media_url: mediaUrl, media_type: params.mediaType ?? 2, version: 2, scene: params.scene, openid }, true,
        );
        assertWeChatOk(data, "media_check_async", "微信图片内容安全提交失败");
        const traceId = pickNonEmptyString(data.trace_id);
        if (!traceId) {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信图片安全检测响应缺少 trace_id", { provider: "wechat_openapi", api: "media_check_async" });
        }
        return { traceId };
      },
      async checkTextSafe(params) {
        const openid = params.openid.trim();
        const content = params.content.trim();
        if (!content) return { pass: true };
        if (!openid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "文本安全检测缺少 openid");
        const data = await callWithToken(params.app, "/wxa/msg_sec_check", { content, version: 2, scene: params.scene ?? 2, openid }, true);
        if (getErrCode(data) === 87014) return { pass: false };
        assertWeChatOk(data, "msg_sec_check", "微信文本内容安全检测失败");
        const result = isPlainRecord(data.result) ? data.result : undefined;
        return result && typeof result.suggest === "string" ? { pass: result.suggest === "pass" } : { pass: false, label: "missing_suggest" };
      },
    },
    notify: {
      async sendMiniProgramSubscribe(params) {
        const openid = params.openid.trim();
        const templateId = params.templateId.trim();
        if (!openid || !templateId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "发送微信订阅消息缺少 openid 或 templateId");
        const data = await callWithToken(
          params.app, "/cgi-bin/message/subscribe/send",
          { touser: openid, template_id: templateId, page: params.page, data: params.data, miniprogram_state: miniprogramState },
          false,
        );
        const errcode = getErrCode(data);
        if (errcode === 0) return { delivered: true };
        if (SUBSCRIBE_OPT_OUT_ERRCODES.has(errcode)) return { delivered: false };
        assertWeChatOk(data, "subscribe_send", "微信订阅消息发送失败");
        return { delivered: true };
      },
      async sendUrgentSms(params) {
        return deps?.smsFallback ? deps.smsFallback(params) : { messageId: "", delivered: false, skippedReason: "sms_unconfigured" };
      },
    },
    shipping: {
      async uploadMiniProgramShippingInfo(params) {
        const trackingNo = params.trackingNo.trim();
        const buyerOpenid = params.buyerOpenid.trim();
        const wxTransactionId = params.wxTransactionId?.trim() ?? "";
        const mchId = params.mchId?.trim() ?? "";
        const outTradeNo = params.outTradeNo?.trim() ?? "";
        if (!trackingNo || !buyerOpenid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信发货信息回传缺少 trackingNo 或 buyerOpenid");
        if (!wxTransactionId && (!mchId || !outTradeNo)) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信发货信息回传需提供 wxTransactionId 或 (mchId + outTradeNo)");
        }
        if ((params.carrierCode?.trim().toLowerCase() ?? "") === "auto") return { uploaded: false, deferredReason: "unresolved_carrier_auto" };

        const consignorContact = maskPhoneForWeChatShipping(params.consignorContactPhone);
        const receiverContact = maskPhoneForWeChatShipping(params.receiverContactPhone);
        const contact: Record<string, string> = {
          ...(consignorContact ? { consignor_contact: consignorContact } : {}),
          ...(receiverContact ? { receiver_contact: receiverContact } : {}),
        };
        const data = await callWithToken(
          params.app ?? "mp-buyer",
          "/wxa/sec/order/upload_shipping_info",
          {
            order_key: wxTransactionId
              ? { order_number_type: 2, transaction_id: wxTransactionId }
              : { order_number_type: 1, mchid: mchId, out_trade_no: outTradeNo },
            logistics_type: 1,
            delivery_mode: 1,
            shipping_list: [{
              tracking_no: trackingNo,
              express_company: mapCarrierToWeChatExpressCompany(params.carrierCode),
              item_desc: params.itemDesc.trim().slice(0, 120) || "手工钩织作品",
              ...(Object.keys(contact).length > 0 ? { contact } : {}),
            }],
            upload_time: formatRfc3339Cst(params.uploadTimeMs ?? nowUtcMs()),
            payer: { openid: buyerOpenid },
          },
          true,
        );
        const errcode = getErrCode(data);
        if (errcode === 0) return { uploaded: true };
        if (ALREADY_UPLOADED_SHIPPING_ERRCODES.has(errcode)) return { uploaded: true, alreadyUploaded: true };
        assertWeChatOk(data, "upload_shipping_info", "微信发货信息回传失败");
        return { uploaded: true };
      },
    },
  };
}

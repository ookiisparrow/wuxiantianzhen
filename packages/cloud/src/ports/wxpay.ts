import crypto from "node:crypto";
import { AppError, ERROR_CODES, asPositiveFen } from "@wxtz/shared";
import type { PaymentPort } from "./index.ts";

export const WXPAY_V3_DEFAULT_BASE_URL = "https://api.mch.weixin.qq.com";
export const WXPAY_V3_DEFAULT_TIMEOUT_MS = 8000;

export interface WxPayV3LegacyMerchantCredential {
  /** Legacy Merchant ID (e.g., sole-proprietor mchId kept active for 7-15 day post-upgrade refunds) */
  mchId: string;
  /** Legacy Merchant API certificate serial number */
  serialNo: string;
  /** Legacy Merchant API RSA private key PEM (supports escaped `\n`) */
  privateKeyPem: string;
  /** Optional AppID override for this legacy merchant */
  appId?: string;
  /** Optional webhook platform public key PEM for verifying legacy merchant notifications */
  platformPublicKeyPem?: string;
  /** Optional 32-byte APIv3 key for decrypting legacy merchant notifications */
  apiV3Key?: string;
}

export interface WxPayV3Config {
  /** Primary active Merchant ID (`WXTZ_WXPAY_MCH_ID`) */
  mchId: string;
  /** Buyer MiniProgram AppID (`WXTZ_WXPAY_APP_ID`, fallback `WXTZ_WX_BUYER_APP_ID`) */
  appId: string;
  /** Merchant API certificate serial number (`WXTZ_WXPAY_CERT_SERIAL_NO`) */
  serialNo: string;
  /** Merchant API RSA private key PEM (`WXTZ_WXPAY_PRIVATE_KEY_PEM`, supports escaped `\n`) */
  privateKeyPem: string;
  /** Public HTTPS callback URL (`WXTZ_WXPAY_NOTIFY_URL`, ending in `/webhook/wxpay`) */
  notifyUrl: string;
  /** Optional legacy merchants routed by `params.mchId` during sole-prop -> company refund transitions */
  legacyMerchants?: readonly WxPayV3LegacyMerchantCredential[];
  /** Optional API base URL override for sandbox/proxy (`WXTZ_WXPAY_BASE_URL`) */
  baseUrl?: string;
  /** Outbound HTTP timeout in ms (default: 8000, range 500-30000) */
  timeoutMs?: number;
}

export interface WxPayV3AckResponse {
  code: "SUCCESS" | "FAIL";
  message: string;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Normalizes PEM secrets passed via single-line env vars where newlines are escaped as `\n`.
 */
export function normalizePemEnv(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return "";
  return (trimmed.includes("\\n") ? trimmed.replace(/\\n/g, "\n") : trimmed).trim();
}

/**
 * Formats the JSON acknowledgement envelope required by WeChat Pay v3 webhook notifications.
 */
export function formatWxPayV3Ack(ok: boolean, message?: string): WxPayV3AckResponse {
  return {
    code: ok ? "SUCCESS" : "FAIL",
    message: message ?? (ok ? "成功" : "失败"),
  };
}

/**
 * Parses `WXTZ_WXPAY_LEGACY_MCHS_JSON` (optional JSON array of legacy merchant credentials used
 * during sole-proprietor -> company upgrade transitions so refunds on historical orders still route
 * to the original merchant ID without downtime). Fails closed on malformed JSON or missing fields.
 */
export function loadWxPayV3LegacyMerchantsFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WxPayV3LegacyMerchantCredential[] {
  const raw = env.WXTZ_WXPAY_LEGACY_MCHS_JSON?.trim() ?? "";
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_LEGACY_MCHS_JSON 不是合法 JSON 数组");
  }
  if (!Array.isArray(parsed)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_LEGACY_MCHS_JSON 必须为 JSON 数组");
  }
  const out: WxPayV3LegacyMerchantCredential[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!isPlainRecord(item)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WXTZ_WXPAY_LEGACY_MCHS_JSON[${i}] 必须为对象`);
    }
    const mchId = typeof item.mchId === "string" ? item.mchId.trim() : "";
    const serialNo = typeof item.serialNo === "string" ? item.serialNo.trim() : "";
    const privateKeyPem = typeof item.privateKeyPem === "string" ? normalizePemEnv(item.privateKeyPem) : "";
    const appId = typeof item.appId === "string" ? item.appId.trim() || undefined : undefined;
    const platformPublicKeyPem =
      typeof item.platformPublicKeyPem === "string"
        ? normalizePemEnv(item.platformPublicKeyPem) || undefined
        : undefined;
    const apiV3Key = typeof item.apiV3Key === "string" ? item.apiV3Key.trim() || undefined : undefined;
    if (!mchId || !serialNo || !privateKeyPem) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `WXTZ_WXPAY_LEGACY_MCHS_JSON[${i}] 缺少必填字段 mchId/serialNo/privateKeyPem`,
      );
    }
    out.push({ mchId, serialNo, privateKeyPem, appId, platformPublicKeyPem, apiV3Key });
  }
  return out;
}

/**
 * Loads WeChat Pay v3 outbound adapter config from environment variables.
 * Returns `null` when no outbound payment variables are set (allowing local mock fallback).
 * Fails closed (`VALIDATION_ERROR`) if outbound credentials are partially configured.
 */
export function loadWxPayV3ConfigFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WxPayV3Config | null {
  const mchId = env.WXTZ_WXPAY_MCH_ID?.trim() ?? "";
  const explicitAppId = env.WXTZ_WXPAY_APP_ID?.trim() ?? "";
  const appId = explicitAppId || (env.WXTZ_WX_BUYER_APP_ID?.trim() ?? "");
  const serialNo = env.WXTZ_WXPAY_CERT_SERIAL_NO?.trim() ?? "";
  const privateKeyPem = normalizePemEnv(env.WXTZ_WXPAY_PRIVATE_KEY_PEM);
  const notifyUrl = env.WXTZ_WXPAY_NOTIFY_URL?.trim() ?? "";

  // Webhook-only setups may set WXTZ_WXPAY_MCH_ID alone; trigger outbound config only when an outbound key is present.
  const hasAnyOutbound = Boolean(explicitAppId || serialNo || privateKeyPem || notifyUrl);
  if (!hasAnyOutbound) {
    return null;
  }

  const missing: string[] = [];
  if (!mchId) missing.push("WXTZ_WXPAY_MCH_ID");
  if (!appId) missing.push("WXTZ_WXPAY_APP_ID");
  if (!serialNo) missing.push("WXTZ_WXPAY_CERT_SERIAL_NO");
  if (!privateKeyPem) missing.push("WXTZ_WXPAY_PRIVATE_KEY_PEM");
  if (!notifyUrl) missing.push("WXTZ_WXPAY_NOTIFY_URL");
  if (missing.length > 0) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `微信支付 v3 出站配置不完整，缺少环境变量: ${missing.join(", ")}`,
      { missing },
    );
  }

  let parsedNotify: URL;
  try {
    parsedNotify = new URL(notifyUrl);
  } catch {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_NOTIFY_URL 必须是合法的 HTTP(S) URL");
  }
  if (parsedNotify.protocol !== "https:" && parsedNotify.protocol !== "http:") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_NOTIFY_URL 仅支持 http/https 协议");
  }

  const baseUrl = (env.WXTZ_WXPAY_BASE_URL?.trim() || WXPAY_V3_DEFAULT_BASE_URL).replace(/\/+$/, "");
  let parsedBase: URL;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_BASE_URL 必须是合法的 HTTP(S) URL");
  }
  if (parsedBase.protocol !== "https:" && parsedBase.protocol !== "http:") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_BASE_URL 仅支持 http/https 协议");
  }

  let timeoutMs = WXPAY_V3_DEFAULT_TIMEOUT_MS;
  const rawTimeout = env.WXTZ_WXPAY_TIMEOUT_MS?.trim();
  if (rawTimeout) {
    const n = Number(rawTimeout);
    if (!Number.isInteger(n) || n < 500 || n > 30000) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_TIMEOUT_MS 必须是 500-30000 的整数");
    }
    timeoutMs = n;
  }

  const legacyMerchants = loadWxPayV3LegacyMerchantsFromEnv(env);
  return {
    mchId,
    appId,
    serialNo,
    privateKeyPem,
    notifyUrl,
    ...(legacyMerchants.length > 0 ? { legacyMerchants } : {}),
    baseUrl,
    timeoutMs,
  };
}

function signRsaSha256Base64(message: string, privateKey: string | crypto.KeyObject): string {
  try {
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(message, "utf8");
    signer.end();
    return signer.sign(privateKey, "base64");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信支付私钥 RSA-SHA256 签名失败: ${msg}`);
  }
}

/**
 * Builds the official WeChat Pay API v3 `Authorization` header (`WECHATPAY2-SHA256-RSA2048`).
 */
export function computeWxPayV3AuthHeader(params: {
  method: "GET" | "POST";
  canonicalPath: string;
  timestampSec: string;
  nonceStr: string;
  bodyText: string;
  mchId: string;
  serialNo: string;
  privateKeyPem: string | crypto.KeyObject;
}): string {
  const message = `${params.method}\n${params.canonicalPath}\n${params.timestampSec}\n${params.nonceStr}\n${params.bodyText}\n`;
  const signature = signRsaSha256Base64(message, params.privateKeyPem);
  return `WECHATPAY2-SHA256-RSA2048 mchid="${params.mchId}",nonce_str="${params.nonceStr}",signature="${signature}",timestamp="${params.timestampSec}",serial_no="${params.serialNo}"`;
}

/**
 * Builds signed `wx.requestPayment` parameters for WeChat MiniProgram JSAPI v3.
 */
export function buildWxPayMiniProgramPayParams(params: {
  appId: string;
  prepayId: string;
  timestampSec: string;
  nonceStr: string;
  privateKeyPem: string | crypto.KeyObject;
}): Record<string, string> {
  const pkg = `prepay_id=${params.prepayId}`;
  const message = `${params.appId}\n${params.timestampSec}\n${params.nonceStr}\n${pkg}\n`;
  const paySign = signRsaSha256Base64(message, params.privateKeyPem);
  return {
    timeStamp: params.timestampSec,
    nonceStr: params.nonceStr,
    package: pkg,
    signType: "RSA",
    paySign,
  };
}

/**
 * Real zero-dependency WeChat Pay API v3 PaymentPort adapter (`JSAPI` prepay + domestic refunds).
 */
export function createWxPayV3PaymentPort(
  config: WxPayV3Config,
  deps?: {
    fetchImpl?: typeof fetch;
    nowUtcMs?: () => number;
    nonceGenerator?: () => string;
  },
): PaymentPort {
  const privateKeyPem = normalizePemEnv(config.privateKeyPem);
  if (!config.mchId?.trim() || !config.appId?.trim() || !config.serialNo?.trim() || !privateKeyPem || !config.notifyUrl?.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付 v3 适配器缺少 mchId/appId/serialNo/privateKeyPem/notifyUrl");
  }

  const fetchImpl = deps?.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "当前运行环境不支持全局 fetch");
  }
  const nowUtcMs = deps?.nowUtcMs ?? (() => Date.now());
  const nonceGenerator = deps?.nonceGenerator ?? (() => crypto.randomBytes(16).toString("hex"));
  const baseUrl = (config.baseUrl || WXPAY_V3_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? WXPAY_V3_DEFAULT_TIMEOUT_MS;

  interface ResolvedMerchantCred {
    mchId: string;
    appId: string;
    serialNo: string;
    privateKeyPem: string;
    privateKeyObj?: crypto.KeyObject;
    isPrimary: boolean;
  }

  function getMerchantSigningKey(merchant: ResolvedMerchantCred): crypto.KeyObject {
    if (!merchant.privateKeyObj) {
      try {
        merchant.privateKeyObj = crypto.createPrivateKey(merchant.privateKeyPem);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信支付私钥 RSA-SHA256 解析失败: ${msg}`);
      }
    }
    return merchant.privateKeyObj;
  }

  const merchantMap = new Map<string, ResolvedMerchantCred>();
  const primaryMerchant: ResolvedMerchantCred = {
    mchId: config.mchId.trim(),
    appId: config.appId.trim(),
    serialNo: config.serialNo.trim(),
    privateKeyPem,
    isPrimary: true,
  };
  merchantMap.set(primaryMerchant.mchId, primaryMerchant);

  for (const legacy of config.legacyMerchants ?? []) {
    const lmch = legacy.mchId?.trim() ?? "";
    const lser = legacy.serialNo?.trim() ?? "";
    const lkey = normalizePemEnv(legacy.privateKeyPem);
    if (!lmch || !lser || !lkey) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付历史商户凭证缺少 mchId/serialNo/privateKeyPem");
    }
    if (!merchantMap.has(lmch)) {
      merchantMap.set(lmch, {
        mchId: lmch,
        appId: legacy.appId?.trim() || primaryMerchant.appId,
        serialNo: lser,
        privateKeyPem: lkey,
        isPrimary: false,
      });
    }
  }

  function resolveMerchant(requestedMchId: string, allowLegacy: boolean): ResolvedMerchantCred {
    const clean = requestedMchId.trim();
    if (!clean || clean === "MCH_DEFAULT") return primaryMerchant;
    const found = merchantMap.get(clean);
    if (!found || (!allowLegacy && !found.isPrimary)) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `微信支付商户号不匹配: 请求 ${clean}，当前证书商户号 ${primaryMerchant.mchId}`,
      );
    }
    return found;
  }

  async function postV3Json(
    merchant: ResolvedMerchantCred,
    endpointPath: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const fullUrl = `${baseUrl}${endpointPath}`;
    const parsedUrl = new URL(fullUrl);
    const canonicalPath = `${parsedUrl.pathname}${parsedUrl.search}`;
    const bodyText = JSON.stringify(payload);
    const timestampSec = String(Math.floor(nowUtcMs() / 1000));
    const nonceStr = nonceGenerator();
    const authorization = computeWxPayV3AuthHeader({
      method: "POST",
      canonicalPath,
      timestampSec,
      nonceStr,
      bodyText,
      mchId: merchant.mchId,
      serialNo: merchant.serialNo,
      privateKeyPem: getMerchantSigningKey(merchant),
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let rawText: string;
    try {
      response = await fetchImpl(fullUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          Accept: "application/json",
          Authorization: authorization,
          "User-Agent": "wuxiantianzhen-wxtz-api/1.0",
        },
        body: bodyText,
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信支付接口请求失败 (${endpointPath}): ${msg}`,
        { provider: "wxpay_v3", endpointPath },
      );
    } finally {
      clearTimeout(timer);
    }

    let parsed: unknown;
    try {
      parsed = rawText ? JSON.parse(rawText) : {};
    } catch {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信支付接口响应非合法 JSON (${endpointPath}, HTTP ${response.status})`,
        { provider: "wxpay_v3", endpointPath, httpStatus: response.status },
      );
    }

    if (!response.ok) {
      const errRec = isPlainRecord(parsed) ? parsed : {};
      const errCode = typeof errRec.code === "string" ? errRec.code : String(response.status);
      const errMsg = typeof errRec.message === "string" ? errRec.message : "未知错误";
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信支付接口失败 (${endpointPath}, code=${errCode}): ${errMsg}`,
        { provider: "wxpay_v3", endpointPath, httpStatus: response.status, wxCode: errCode },
      );
    }

    if (!isPlainRecord(parsed)) {
      throw new AppError(
        ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
        `微信支付接口响应结构非法 (${endpointPath})`,
        { provider: "wxpay_v3", endpointPath },
      );
    }
    return parsed;
  }

  return {
    async createJsapiPrepay(params) {
      const merchant = resolveMerchant(params.mchId, false);
      const totalFen = asPositiveFen(params.amountFen);
      const outTradeNo = params.outTradeNo.trim();
      const buyerOpenid = params.buyerOpenid.trim();
      const description = params.description.trim();
      if (!outTradeNo || !buyerOpenid || !description) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付统一下单缺少 outTradeNo/buyerOpenid/description");
      }

      const data = await postV3Json(merchant, "/v3/pay/transactions/jsapi", {
        appid: merchant.appId,
        mchid: merchant.mchId,
        description: description.slice(0, 127),
        out_trade_no: outTradeNo,
        notify_url: config.notifyUrl,
        amount: {
          total: totalFen,
          currency: "CNY",
        },
        payer: {
          openid: buyerOpenid,
        },
      });

      const prepayId = typeof data.prepay_id === "string" ? data.prepay_id.trim() : "";
      if (!prepayId) {
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信支付统一下单响应缺少 prepay_id", {
          provider: "wxpay_v3",
        });
      }

      const payParams = buildWxPayMiniProgramPayParams({
        appId: merchant.appId,
        prepayId,
        timestampSec: String(Math.floor(nowUtcMs() / 1000)),
        nonceStr: nonceGenerator(),
        privateKeyPem: getMerchantSigningKey(merchant),
      });

      return { prepayId, payParams };
    },

    async initiateRefund(params) {
      const merchant = resolveMerchant(params.mchId, true);
      const refundFen = asPositiveFen(params.refundFen);
      const totalFen = asPositiveFen(params.totalFen);
      if (refundFen > totalFen) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退款金额不得超过原支付总额");
      }
      const outTradeNo = params.outTradeNo.trim();
      const outRefundNo = params.outRefundNo.trim();
      if (!outTradeNo || !outRefundNo) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付退款缺少 outTradeNo 或 outRefundNo");
      }

      const payload: Record<string, unknown> = {
        out_trade_no: outTradeNo,
        out_refund_no: outRefundNo,
        amount: {
          refund: refundFen,
          total: totalFen,
          currency: "CNY",
        },
      };
      const reason = params.reason.trim();
      if (reason) {
        payload.reason = reason.slice(0, 80);
      }

      const data = await postV3Json(merchant, "/v3/refund/domestic/refunds", payload);
      const status = typeof data.status === "string" ? data.status.trim() : "";
      if (status === "ABNORMAL" || status === "CLOSED") {
        throw new AppError(
          ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
          `微信支付退款状态异常 (${status})`,
          { provider: "wxpay_v3", status },
        );
      }
      const wxRefundId = typeof data.refund_id === "string" ? data.refund_id.trim() : "";
      if (!wxRefundId) {
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信支付退款响应缺少 refund_id", {
          provider: "wxpay_v3",
        });
      }
      return { wxRefundId };
    },
  };
}

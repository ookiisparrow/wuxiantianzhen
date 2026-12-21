import crypto from "node:crypto";
import { AppError, ERROR_CODES, asNonNegativeFen, asPositiveFen, resolveEnvStageFromEnv } from "@wxtz/shared";
import type { PaymentPort, PaymentRefundStatus } from "./index.ts";
import { assertRequiredEnvs, fetchJsonChecked, isPlainRecord, normalizePemEnv, parseHttpUrl, parseTimeoutEnv, pickNonEmptyString, resolveFetchImpl, truncateUtf8Bytes } from "./http.ts";

export { normalizePemEnv } from "./http.ts";
export const WXPAY_V3_DEFAULT_BASE_URL = "https://api.mch.weixin.qq.com";
export const WXPAY_V3_DEFAULT_TIMEOUT_MS = 8000;
export interface WxPayV3LegacyMerchantCredential {
  mchId: string; serialNo: string; privateKeyPem: string; appId?: string; platformPublicKeyPem?: string; serial?: string; apiV3Key?: string;
}
export interface WxPayV3Config {
  mchId: string; appId: string; serialNo: string; privateKeyPem: string; notifyUrl: string;
  refundNotifyUrl?: string; legacyMerchants?: readonly WxPayV3LegacyMerchantCredential[]; baseUrl?: string; timeoutMs?: number;
}
export interface WxPayV3AckResponse { code: "SUCCESS" | "FAIL"; message: string }
const VALID_REFUND_STATUSES: ReadonlySet<PaymentRefundStatus> = new Set(["SUCCESS", "PROCESSING", "CLOSED", "ABNORMAL"]);
const parseRefundStatus = (raw: unknown): PaymentRefundStatus | undefined => { const c = pickNonEmptyString(raw) as PaymentRefundStatus | undefined; return c && VALID_REFUND_STATUSES.has(c) ? c : undefined; };
export const formatWxPayV3Ack = (ok: boolean, message?: string): WxPayV3AckResponse => ({ code: ok ? "SUCCESS" : "FAIL", message: message ?? (ok ? "成功" : "失败") });
export function loadWxPayV3LegacyMerchantsFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): WxPayV3LegacyMerchantCredential[] {
  const raw = env.WXTZ_WXPAY_LEGACY_MCHS_JSON?.trim() ?? "";
  if (!raw) return [];
  const isProd = env.NODE_ENV === "production" || resolveEnvStageFromEnv(env) === "prod";
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_LEGACY_MCHS_JSON 不是合法 JSON 数组"); }
  if (!Array.isArray(parsed)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "WXTZ_WXPAY_LEGACY_MCHS_JSON 必须为 JSON 数组");
  const out: WxPayV3LegacyMerchantCredential[] = [], seen = new Set<string>();
  for (let i = 0; i < parsed.length; i++) {
    const item = parsed[i];
    if (!isPlainRecord(item)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WXTZ_WXPAY_LEGACY_MCHS_JSON[${i}] 必须为对象`);
    const mchId = pickNonEmptyString(item.mchId) ?? "", serialNo = pickNonEmptyString(item.serialNo) ?? "";
    const privateKeyPem = typeof item.privateKeyPem === "string" ? normalizePemEnv(item.privateKeyPem) : "";
    if (!mchId || !serialNo || !privateKeyPem) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WXTZ_WXPAY_LEGACY_MCHS_JSON[${i}] 缺少必填字段 mchId/serialNo/privateKeyPem`);
    if (seen.has(mchId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WXTZ_WXPAY_LEGACY_MCHS_JSON 存在重复的商户号 mchId: ${mchId}`);
    seen.add(mchId);
    const serial = pickNonEmptyString(item.serial, item.platformCertSerial);
    const platformPublicKeyPem = typeof item.platformPublicKeyPem === "string" ? normalizePemEnv(item.platformPublicKeyPem) || undefined : undefined;
    const apiV3Key = pickNonEmptyString(item.apiV3Key);
    if (isProd && (!apiV3Key || !platformPublicKeyPem)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `生产环境 WXTZ_WXPAY_LEGACY_MCHS_JSON[${i}] (${mchId}) 缺少回调验签必填字段 apiV3Key/platformPublicKeyPem`);
    }
    out.push({ mchId, serialNo, privateKeyPem, appId: pickNonEmptyString(item.appId), platformPublicKeyPem, ...(serial ? { serial } : {}), apiV3Key });
  }
  return out;
}
export function loadWxPayV3ConfigFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): WxPayV3Config | null {
  const g = (k: string) => env[k]?.trim() ?? "";
  const mchId = g("WXTZ_WXPAY_MCH_ID"), explicitAppId = g("WXTZ_WXPAY_APP_ID"), appId = explicitAppId || g("WXTZ_WX_BUYER_APP_ID");
  const serialNo = g("WXTZ_WXPAY_CERT_SERIAL_NO"), privateKeyPem = normalizePemEnv(env.WXTZ_WXPAY_PRIVATE_KEY_PEM), notifyUrl = g("WXTZ_WXPAY_NOTIFY_URL");
  const refundNotifyUrl = g("WXTZ_WXPAY_REFUND_NOTIFY_URL") || undefined, legacyMchsRaw = g("WXTZ_WXPAY_LEGACY_MCHS_JSON");
  const rawBaseUrl = g("WXTZ_WXPAY_BASE_URL"), rawTimeout = g("WXTZ_WXPAY_TIMEOUT_MS"), apiV3Key = g("WXTZ_WXPAY_API_V3_KEY"), platformPubPem = g("WXTZ_WXPAY_PLATFORM_PUB_PEM");
  if (!(explicitAppId || serialNo || privateKeyPem || notifyUrl || refundNotifyUrl || legacyMchsRaw || rawBaseUrl || rawTimeout || (apiV3Key && !platformPubPem))) return null;
  assertRequiredEnvs([["WXTZ_WXPAY_MCH_ID", mchId], ["WXTZ_WXPAY_APP_ID", appId], ["WXTZ_WXPAY_CERT_SERIAL_NO", serialNo], ["WXTZ_WXPAY_PRIVATE_KEY_PEM", privateKeyPem], ["WXTZ_WXPAY_NOTIFY_URL", notifyUrl]], "微信支付 v3 出站配置不完整，缺少环境变量");
  parseHttpUrl(notifyUrl, "WXTZ_WXPAY_NOTIFY_URL");
  if (refundNotifyUrl) parseHttpUrl(refundNotifyUrl, "WXTZ_WXPAY_REFUND_NOTIFY_URL");
  const baseUrl = parseHttpUrl((rawBaseUrl || WXPAY_V3_DEFAULT_BASE_URL).replace(/\/+$/, ""), "WXTZ_WXPAY_BASE_URL");
  const timeoutMs = parseTimeoutEnv(rawTimeout, "WXTZ_WXPAY_TIMEOUT_MS", WXPAY_V3_DEFAULT_TIMEOUT_MS);
  const legacyMerchants = loadWxPayV3LegacyMerchantsFromEnv(env);
  if (legacyMerchants.some((lm) => lm.mchId === mchId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WXTZ_WXPAY_LEGACY_MCHS_JSON 中的历史商户号不得与主商户号重复: ${mchId}`);
  return { mchId, appId, serialNo, privateKeyPem, notifyUrl, baseUrl, timeoutMs, ...(refundNotifyUrl ? { refundNotifyUrl } : {}), ...(legacyMerchants.length > 0 ? { legacyMerchants } : {}) };
}
function signRsaSha256Base64(message: string, privateKey: string | crypto.KeyObject): string {
  try { const s = crypto.createSign("RSA-SHA256"); s.update(message, "utf8"); s.end(); return s.sign(privateKey, "base64"); }
  catch (err: unknown) { throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信支付私钥 RSA-SHA256 签名失败: ${err instanceof Error ? err.message : String(err)}`); }
}
export const computeWxPayV3AuthHeader = (p: { method: "GET" | "POST"; canonicalPath: string; timestampSec: string; nonceStr: string; bodyText: string; mchId: string; serialNo: string; privateKeyPem: string | crypto.KeyObject }): string =>
  `WECHATPAY2-SHA256-RSA2048 mchid="${p.mchId}",nonce_str="${p.nonceStr}",signature="${signRsaSha256Base64(`${p.method}\n${p.canonicalPath}\n${p.timestampSec}\n${p.nonceStr}\n${p.bodyText}\n`, p.privateKeyPem)}",timestamp="${p.timestampSec}",serial_no="${p.serialNo}"`;
export const buildWxPayMiniProgramPayParams = (p: { appId: string; prepayId: string; timestampSec: string; nonceStr: string; privateKeyPem: string | crypto.KeyObject }): Record<string, string> => {
  const pkg = `prepay_id=${p.prepayId}`;
  return { timeStamp: p.timestampSec, nonceStr: p.nonceStr, package: pkg, signType: "RSA", paySign: signRsaSha256Base64(`${p.appId}\n${p.timestampSec}\n${p.nonceStr}\n${pkg}\n`, p.privateKeyPem) };
};
interface ResolvedMerchantCred { mchId: string; appId: string; serialNo: string; privateKeyObj: crypto.KeyObject; isPrimary: boolean }
function parseMerchantSigningKey(pem: string, mchIdLabel: string): crypto.KeyObject {
  try { return crypto.createPrivateKey(pem); }
  catch (err: unknown) { throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信支付私钥 RSA-SHA256 解析失败 (${mchIdLabel}): ${err instanceof Error ? err.message : String(err)}`); }
}
export function createWxPayV3PaymentPort(config: WxPayV3Config, deps?: { fetchImpl?: typeof fetch; nowUtcMs?: () => number; nonceGenerator?: () => string }): PaymentPort {
  const privateKeyPem = normalizePemEnv(config.privateKeyPem);
  if (!config.mchId?.trim() || !config.appId?.trim() || !config.serialNo?.trim() || !privateKeyPem || !config.notifyUrl?.trim()) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付 v3 适配器缺少 mchId/appId/serialNo/privateKeyPem/notifyUrl");
  }
  const fetchImpl = resolveFetchImpl(deps?.fetchImpl), nowUtcMs = deps?.nowUtcMs ?? Date.now;
  const nonceGenerator = deps?.nonceGenerator ?? (() => crypto.randomBytes(16).toString("hex"));
  const baseUrl = (config.baseUrl || WXPAY_V3_DEFAULT_BASE_URL).replace(/\/+$/, ""), timeoutMs = config.timeoutMs ?? WXPAY_V3_DEFAULT_TIMEOUT_MS;
  const merchantMap = new Map<string, ResolvedMerchantCred>();
  const registerMerchant = (m: { mchId: string; appId: string; serialNo: string; pem: string; isPrimary: boolean }) => {
    if (merchantMap.has(m.mchId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信支付商户号配置重复: ${m.mchId}`);
    const cred: ResolvedMerchantCred = { mchId: m.mchId, appId: m.appId, serialNo: m.serialNo, privateKeyObj: parseMerchantSigningKey(m.pem, m.mchId), isPrimary: m.isPrimary };
    merchantMap.set(m.mchId, cred);
    return cred;
  };
  const primaryMerchant = registerMerchant({ mchId: config.mchId.trim(), appId: config.appId.trim(), serialNo: config.serialNo.trim(), pem: privateKeyPem, isPrimary: true });
  for (const legacy of config.legacyMerchants ?? []) {
    const [lmch, lser, lkey] = [legacy.mchId?.trim() ?? "", legacy.serialNo?.trim() ?? "", normalizePemEnv(legacy.privateKeyPem)];
    if (!lmch || !lser || !lkey) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付历史商户凭证缺少 mchId/serialNo/privateKeyPem");
    registerMerchant({ mchId: lmch, appId: legacy.appId?.trim() || primaryMerchant.appId, serialNo: lser, pem: lkey, isPrimary: false });
  }
  const resolveMerchant = (requestedMchId: string, allowLegacy: boolean): ResolvedMerchantCred => {
    const clean = requestedMchId.trim();
    if (!clean || clean === "MCH_DEFAULT") return primaryMerchant;
    const found = merchantMap.get(clean);
    if (!found || (!allowLegacy && !found.isPrimary)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信支付商户号不匹配: 请求 ${clean}，当前证书商户号 ${primaryMerchant.mchId}`);
    return found;
  };
  function requestV3Json(merchant: ResolvedMerchantCred, method: "GET" | "POST", endpointPath: string, payload?: Record<string, unknown>, opts?: { allowNotFound?: boolean }) {
    const fullUrl = `${baseUrl}${endpointPath}`, parsedUrl = new URL(fullUrl), bodyText = method === "POST" ? JSON.stringify(payload ?? {}) : "";
    const headers: Record<string, string> = {
      Accept: "application/json", "User-Agent": "wuxiantianzhen-wxtz-api/1.0",
      Authorization: computeWxPayV3AuthHeader({ method, canonicalPath: `${parsedUrl.pathname}${parsedUrl.search}`, timestampSec: String(Math.floor(nowUtcMs() / 1000)), nonceStr: nonceGenerator(), bodyText, mchId: merchant.mchId, serialNo: merchant.serialNo, privateKeyPem: merchant.privateKeyObj }),
      ...(method === "POST" ? { "Content-Type": "application/json; charset=utf-8" } : {}),
    };
    return fetchJsonChecked(fetchImpl, fullUrl, { method, headers, ...(method === "POST" ? { body: bodyText } : {}) }, {
      provider: "wxpay_v3", label: endpointPath, errorPrefix: "微信支付接口", detailKey: "endpointPath", timeoutMs, idempotent: true, allowEmptyBody: true,
      onNonOk: (status, rawText) => {
        let errBody: unknown;
        try { errBody = rawText ? JSON.parse(rawText) : {}; }
        catch {
          if (opts?.allowNotFound && status === 404) return null;
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信支付接口响应非合法 JSON (${endpointPath}, HTTP ${status})`, { provider: "wxpay_v3", endpointPath, httpStatus: status, parseError: true });
        }
        const errRec = isPlainRecord(errBody) ? errBody : {}, wxCode = typeof errRec.code === "string" ? errRec.code : String(status);
        if (opts?.allowNotFound && (status === 404 || wxCode === "RESOURCE_NOT_EXISTS")) return null;
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信支付接口失败 (${endpointPath}, code=${wxCode}): ${typeof errRec.message === "string" ? errRec.message : "未知错误"}`, { provider: "wxpay_v3", endpointPath, httpStatus: status, wxCode });
      },
    });
  }
  return {
    async createJsapiPrepay(params) {
      const merchant = resolveMerchant(params.mchId, false), totalFen = asPositiveFen(params.amountFen);
      const outTradeNo = params.outTradeNo.trim(), buyerOpenid = params.buyerOpenid.trim(), description = truncateUtf8Bytes(params.description.trim(), 127);
      if (!outTradeNo || !buyerOpenid || !description) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付统一下单缺少 outTradeNo/buyerOpenid/description");
      const timeExpire = params.timeExpireIso?.trim();
      const data = (await requestV3Json(merchant, "POST", "/v3/pay/transactions/jsapi", { appid: merchant.appId, mchid: merchant.mchId, description, out_trade_no: outTradeNo, notify_url: config.notifyUrl, amount: { total: totalFen, currency: "CNY" }, payer: { openid: buyerOpenid }, ...(timeExpire ? { time_expire: timeExpire } : {}) }))!;
      const prepayId = pickNonEmptyString(data.prepay_id);
      if (!prepayId) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信支付统一下单响应缺少 prepay_id", { provider: "wxpay_v3", parseError: true });
      return { prepayId, payParams: buildWxPayMiniProgramPayParams({ appId: merchant.appId, prepayId, timestampSec: String(Math.floor(nowUtcMs() / 1000)), nonceStr: nonceGenerator(), privateKeyPem: merchant.privateKeyObj }) };
    },
    async initiateRefund(params) {
      const merchant = resolveMerchant(params.mchId, true), refundFen = asPositiveFen(params.refundFen), totalFen = asPositiveFen(params.totalFen);
      if (refundFen > totalFen) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退款金额不得超过原支付总额");
      const outTradeNo = params.outTradeNo.trim(), outRefundNo = params.outRefundNo.trim();
      if (!outTradeNo || !outRefundNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付退款缺少 outTradeNo 或 outRefundNo");
      const refundNotifyUrl = params.notifyUrl?.trim() || config.refundNotifyUrl?.trim() || config.notifyUrl.trim(), reason = params.reason.trim();
      const data = (await requestV3Json(merchant, "POST", "/v3/refund/domestic/refunds", { out_trade_no: outTradeNo, out_refund_no: outRefundNo, ...(refundNotifyUrl ? { notify_url: refundNotifyUrl } : {}), amount: { refund: refundFen, total: totalFen, currency: "CNY" }, ...(reason ? { reason: reason.slice(0, 80) } : {}) }))!;
      const rawStatus = pickNonEmptyString(data.status) ?? "";
      if (rawStatus === "ABNORMAL" || rawStatus === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信支付退款状态异常 (${rawStatus})`, { provider: "wxpay_v3", status: rawStatus, definitiveFailure: true });
      const status = parseRefundStatus(rawStatus);
      if (!status) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信支付退款响应状态非法 (${String(data.status ?? "")})`, { provider: "wxpay_v3", outRefundNo, rawStatus, parseError: true });
      const wxRefundId = pickNonEmptyString(data.refund_id);
      if (!wxRefundId) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信支付退款响应缺少 refund_id", { provider: "wxpay_v3", parseError: true });
      return { wxRefundId, refundId: wxRefundId, status };
    },
    async queryRefund(params) {
      const outRefundNo = params.outRefundNo.trim();
      if (!outRefundNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "查询微信退款缺少 outRefundNo");
      const data = await requestV3Json(resolveMerchant(params.mchId ?? "", true), "GET", `/v3/refund/domestic/refunds/${encodeURIComponent(outRefundNo)}`, undefined, { allowNotFound: true });
      if (!data) return { status: "NOT_FOUND" };
      const status = parseRefundStatus(data.status);
      if (!status) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信支付退款查询响应状态非法 (${String(data.status ?? "")})`, { provider: "wxpay_v3", outRefundNo, parseError: true });
      const refundId = pickNonEmptyString(data.refund_id), amountObj = isPlainRecord(data.amount) ? data.amount : undefined;
      const amountFen = typeof amountObj?.refund === "number" && Number.isSafeInteger(amountObj.refund) && amountObj.refund >= 0 ? asNonNegativeFen(amountObj.refund) : undefined;
      return { ...(refundId ? { refundId, wxRefundId: refundId } : {}), status, ...(amountFen !== undefined ? { amountFen } : {}) };
    },
    async queryOrder(params) {
      const outTradeNo = params.outTradeNo.trim();
      if (!outTradeNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "查询微信订单缺少 outTradeNo");
      const merchant = resolveMerchant(params.mchId ?? "", true);
      const data = await requestV3Json(merchant, "GET", `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}?mchid=${encodeURIComponent(merchant.mchId)}`, undefined, { allowNotFound: true });
      if (!data) return { tradeState: "NOT_FOUND" as const };
      const rawState = (pickNonEmptyString(data.trade_state) ?? "").toUpperCase();
      const validStates = new Set(["SUCCESS", "NOTPAY", "CLOSED", "REVOKED", "USERPAYING", "PAYERROR"]);
      if (!validStates.has(rawState)) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信支付查单返回非法状态 (${rawState})`, { provider: "wxpay_v3", outTradeNo, parseError: true });
      const wxTransactionId = pickNonEmptyString(data.transaction_id);
      const amtObj = isPlainRecord(data.amount) ? data.amount : undefined;
      const paidFen = typeof amtObj?.total === "number" && Number.isSafeInteger(amtObj.total) && amtObj.total >= 0 ? asNonNegativeFen(amtObj.total) : undefined;
      return {
        tradeState: rawState as "SUCCESS" | "NOTPAY" | "CLOSED" | "REVOKED" | "USERPAYING" | "PAYERROR",
        ...(wxTransactionId ? { wxTransactionId } : {}),
        ...(paidFen !== undefined ? { paidFen } : {}),
      };
    },
  };
}
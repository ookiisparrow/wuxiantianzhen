import crypto from "node:crypto";
import { AppError, ERROR_CODES } from "@wxtz/shared";
import { isPlainRecord, normalizePemEnv, pickNonEmptyString, timingSafeHexEqual } from "./http.ts";

export interface WxPayV3DecryptedTransaction {
  event_type?: string; out_trade_no: string; transaction_id: string; trade_state?: string;
  mchid?: string; appid?: string; amount?: { total?: number; payer_total?: number; currency?: string };
}
export interface WxPayWebhookVerifierKey { mchId?: string; serial?: string; platformPublicKeyPem: string; apiV3Key: string }
export interface WxPayV3VerifiedEnvelope {
  eventId?: string; eventType?: string; resourceType?: string; summary?: string; verifiedMchId?: string; decrypted: Record<string, unknown>;
}
const publicKeyCache = new Map<string, crypto.KeyObject>();
function getCachedPublicKey(rawPem: string): crypto.KeyObject {
  const pem = normalizePemEnv(rawPem), existing = publicKeyCache.get(pem);
  if (existing) return existing;
  const keyObj = crypto.createPublicKey(pem);
  if (publicKeyCache.size >= 32) { const oldest = publicKeyCache.keys().next().value; if (oldest !== undefined) publicKeyCache.delete(oldest); }
  publicKeyCache.set(pem, keyObj);
  return keyObj;
}
function getHeaderCI(headers: Readonly<Record<string, string | undefined>>, target: string): string | undefined {
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower && typeof v === "string") return v.trim();
  return undefined;
}
function orderVerifierKeys(keys: readonly WxPayWebhookVerifierKey[], incomingSerial?: string): WxPayWebhookVerifierKey[] {
  if (!incomingSerial) return [...keys];
  const rank = (k: WxPayWebhookVerifierKey) => { const s = k.serial?.trim(); return s === incomingSerial ? 0 : !s ? 1 : 2; };
  return [...keys].sort((a, b) => rank(a) - rank(b));
}
export function verifyAndDecryptWxPayV3EnvelopeWithKeys(params: {
  headers: Readonly<Record<string, string | undefined>>; rawBody: string; keys: readonly WxPayWebhookVerifierKey[]; nowUtcMs?: number; maxSkewSec?: number;
}): WxPayV3VerifiedEnvelope {
  const usable = params.keys.filter((k) => normalizePemEnv(k.platformPublicKeyPem).length > 0 && k.apiV3Key.trim().length > 0);
  if (usable.length === 0) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");
  const timestamp = getHeaderCI(params.headers, "Wechatpay-Timestamp"), nonce = getHeaderCI(params.headers, "Wechatpay-Nonce");
  const signatureB64 = getHeaderCI(params.headers, "Wechatpay-Signature"), incomingSerial = getHeaderCI(params.headers, "Wechatpay-Serial");
  if (!timestamp || !nonce || !signatureB64 || !params.rawBody) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调缺少必要的签名请求头或报文体");
  const tsNum = Number(timestamp), nowSec = Math.floor((params.nowUtcMs ?? Date.now()) / 1000);
  if (!Number.isInteger(tsNum) || Math.abs(nowSec - tsNum) > (params.maxSkewSec ?? 300)) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调时间戳超出安全防重放窗口");
  let envelope: Record<string, unknown>;
  try { const parsed = JSON.parse(params.rawBody); if (!isPlainRecord(parsed)) throw 0; envelope = parsed; }
  catch { throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调报文 JSON 格式非法"); }
  const res = isPlainRecord(envelope.resource) ? envelope.resource : undefined;
  const ciphertext = pickNonEmptyString(res?.ciphertext), resNonce = pickNonEmptyString(res?.nonce);
  if (!res || res.algorithm !== "AEAD_AES_256_GCM" || !ciphertext || !resNonce) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调加密资源格式不受支持");
  const rawCipher = Buffer.from(ciphertext, "base64");
  if (rawCipher.length <= 16) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败");
  const encrypted = rawCipher.subarray(0, rawCipher.length - 16), authTag = rawCipher.subarray(rawCipher.length - 16);
  const nonceBuf = Buffer.from(resNonce, "utf8"), aadBuf = Buffer.from(typeof res.associated_data === "string" ? res.associated_data : "", "utf8");
  const signMessage = `${timestamp}\n${nonce}\n${params.rawBody}\n`, sigBuf = Buffer.from(signatureB64, "base64");
  const eventId = pickNonEmptyString(envelope.id), eventType = pickNonEmptyString(envelope.event_type);
  const resourceType = pickNonEmptyString(envelope.resource_type), summary = pickNonEmptyString(envelope.summary);
  let lastErr: unknown;
  for (const key of orderVerifierKeys(usable, incomingSerial)) {
    let sigOk = false;
    try { const v = crypto.createVerify("RSA-SHA256"); v.update(signMessage, "utf8"); v.end(); sigOk = v.verify(getCachedPublicKey(key.platformPublicKeyPem), sigBuf); } catch (err) { console.warn("[webhooks] RSA-SHA256 verify error:", err); }
    if (!sigOk) { lastErr = new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 RSA-SHA256 签名校验失败"); continue; }
    const keyBuf = Buffer.from(key.apiV3Key, "utf8");
    if (keyBuf.length !== 32) { lastErr = new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付 APIv3 密钥长度必须为 32 字节"); continue; }
    let decryptedObj: Record<string, unknown>;
    try {
      const dec = crypto.createDecipheriv("aes-256-gcm", keyBuf, nonceBuf, { authTagLength: 16 });
      dec.setAAD(aadBuf); dec.setAuthTag(authTag);
      const parsedDec = JSON.parse(Buffer.concat([dec.update(encrypted), dec.final()]).toString("utf8"));
      if (!isPlainRecord(parsedDec)) throw 0;
      decryptedObj = parsedDec;
    } catch { lastErr = new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败"); continue; }
    const expectedMchId = key.mchId?.trim() || undefined, decMchId = pickNonEmptyString(decryptedObj.mchid) ?? "";
    const isTx = !eventType || eventType.startsWith("TRANSACTION.");
    if (expectedMchId) {
      if (isTx && !decMchId) { lastErr = new AppError(ERROR_CODES.FORBIDDEN, "微信支付交易回调缺少商户号 mchid"); continue; }
      if (decMchId && decMchId !== expectedMchId) { lastErr = new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调商户号不匹配 (${decMchId})`); continue; }
    }
    return {
      ...(eventId ? { eventId } : {}), ...(eventType ? { eventType } : {}), ...(resourceType ? { resourceType } : {}),
      ...(summary ? { summary } : {}), ...(decMchId || expectedMchId ? { verifiedMchId: decMchId || expectedMchId } : {}), decrypted: decryptedObj,
    };
  }
  if (lastErr instanceof AppError) throw lastErr;
  throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签或解密失败");
}
export function verifyAndDecryptWxPayV3NotificationWithKeys(params: {
  headers: Readonly<Record<string, string | undefined>>; rawBody: string; keys: readonly WxPayWebhookVerifierKey[]; nowUtcMs?: number; maxSkewSec?: number;
}): WxPayV3DecryptedTransaction {
  const envelope = verifyAndDecryptWxPayV3EnvelopeWithKeys(params);
  const dec = envelope.decrypted;
  const outTradeNo = pickNonEmptyString(dec.out_trade_no);
  const transactionId = pickNonEmptyString(dec.transaction_id);
  if (!outTradeNo || !transactionId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败");
  }
  const optStr = (key: string): string | undefined => {
    const v = dec[key];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调字段 ${key} 类型非法`);
    return v.trim() || undefined;
  };
  const tradeState = optStr("trade_state");
  const mchid = optStr("mchid");
  const appid = optStr("appid");
  let amount: WxPayV3DecryptedTransaction["amount"];
  if (dec.amount !== undefined) {
    if (!isPlainRecord(dec.amount)) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调字段 amount 格式非法");
    const optFinNum = (v: unknown, label: string): number | undefined => {
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isFinite(v)) throw new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调字段 ${label} 类型非法`);
      return v;
    };
    const total = optFinNum(dec.amount.total, "amount.total");
    const payerTotal = optFinNum(dec.amount.payer_total, "amount.payer_total");
    if (dec.amount.currency !== undefined && typeof dec.amount.currency !== "string") {
      throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调字段 amount.currency 类型非法");
    }
    const currency = typeof dec.amount.currency === "string" ? dec.amount.currency.trim() || undefined : undefined;
    amount = {
      ...(total !== undefined ? { total } : {}),
      ...(payerTotal !== undefined ? { payer_total: payerTotal } : {}),
      ...(currency !== undefined ? { currency } : {}),
    };
  }
  const eventType = envelope.eventType ?? optStr("event_type");
  return {
    out_trade_no: outTradeNo,
    transaction_id: transactionId,
    ...(eventType ? { event_type: eventType } : {}),
    ...(tradeState ? { trade_state: tradeState } : {}),
    ...(mchid ? { mchid } : {}),
    ...(appid ? { appid } : {}),
    ...(amount ? { amount } : {}),
  };
}
export const computeKuaidi100Signature = (paramRaw: string, salt: string): string =>
  crypto.createHash("md5").update(`${paramRaw}${salt}`, "utf8").digest("hex").toUpperCase();
export function verifyKuaidi100Signature(params: { paramRaw: string; sign: string; salt: string }): void {
  const cleanSign = String(params.sign ?? "").trim().toUpperCase();
  if (!params.paramRaw || !params.salt || cleanSign.length !== 32) throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调缺少有效签名参数");
  if (!timingSafeHexEqual(cleanSign, computeKuaidi100Signature(params.paramRaw, params.salt))) throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调签名校验失败");
}
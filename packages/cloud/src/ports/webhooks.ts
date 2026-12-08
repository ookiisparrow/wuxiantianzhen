import crypto from "node:crypto";
import { AppError, ERROR_CODES } from "@wxtz/shared";
import { isPlainRecord, normalizePemEnv, pickNonEmptyString } from "./http.ts";

export interface WxPayV3DecryptedTransaction {
  event_type?: string;
  out_trade_no: string;
  transaction_id: string;
  trade_state?: string;
  mchid?: string;
  appid?: string;
  amount?: { total?: number; payer_total?: number; currency?: string };
}

export interface WxPayWebhookVerifierKey {
  mchId?: string;
  serial?: string;
  platformPublicKeyPem: string;
  apiV3Key: string;
}

export interface WxPayV3VerifiedEnvelope {
  eventId?: string;
  eventType?: string;
  resourceType?: string;
  summary?: string;
  verifiedMchId?: string;
  decrypted: Record<string, unknown>;
}

const MAX_PUBLIC_KEY_CACHE = 32;
const publicKeyCache = new Map<string, crypto.KeyObject>();

function getCachedPublicKey(rawPem: string): crypto.KeyObject {
  const pem = normalizePemEnv(rawPem);
  const existing = publicKeyCache.get(pem);
  if (existing) return existing;
  const keyObj = crypto.createPublicKey(pem);
  if (publicKeyCache.size >= MAX_PUBLIC_KEY_CACHE) {
    const oldest = publicKeyCache.keys().next().value;
    if (oldest !== undefined) publicKeyCache.delete(oldest);
  }
  publicKeyCache.set(pem, keyObj);
  return keyObj;
}

function getHeaderCI(headers: Readonly<Record<string, string | undefined>>, target: string): string | undefined {
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") return v.trim();
  }
  return undefined;
}

function orderVerifierKeys(keys: readonly WxPayWebhookVerifierKey[], incomingSerial?: string): WxPayWebhookVerifierKey[] {
  if (!incomingSerial) return [...keys];
  const rank = (k: WxPayWebhookVerifierKey) => {
    const s = k.serial?.trim();
    return s === incomingSerial ? 0 : !s ? 1 : 2;
  };
  return [...keys].sort((a, b) => rank(a) - rank(b));
}

/** Verifies WeChat Pay v3 RSA-SHA256 notification & decrypts AEAD_AES_256_GCM payload across configured keys. */
export function verifyAndDecryptWxPayV3EnvelopeWithKeys(params: {
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: string;
  keys: readonly WxPayWebhookVerifierKey[];
  nowUtcMs?: number;
  maxSkewSec?: number;
}): WxPayV3VerifiedEnvelope {
  const usable = params.keys.filter((k) => normalizePemEnv(k.platformPublicKeyPem).length > 0 && k.apiV3Key.trim().length > 0);
  if (usable.length === 0) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");
  }

  const timestamp = getHeaderCI(params.headers, "Wechatpay-Timestamp");
  const nonce = getHeaderCI(params.headers, "Wechatpay-Nonce");
  const signatureB64 = getHeaderCI(params.headers, "Wechatpay-Signature");
  const incomingSerial = getHeaderCI(params.headers, "Wechatpay-Serial");
  if (!timestamp || !nonce || !signatureB64 || !params.rawBody) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调缺少必要的签名请求头或报文体");
  }

  const tsNum = Number(timestamp);
  const nowSec = Math.floor((params.nowUtcMs ?? Date.now()) / 1000);
  if (!Number.isInteger(tsNum) || Math.abs(nowSec - tsNum) > (params.maxSkewSec ?? 300)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调时间戳超出安全防重放窗口");
  }

  let envelope: Record<string, unknown>;
  try {
    const parsed = JSON.parse(params.rawBody);
    if (!isPlainRecord(parsed)) throw new Error("not object");
    envelope = parsed;
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调报文 JSON 格式非法");
  }

  const res = isPlainRecord(envelope.resource) ? envelope.resource : undefined;
  const ciphertext = pickNonEmptyString(res?.ciphertext);
  const resNonce = pickNonEmptyString(res?.nonce);
  if (!res || res.algorithm !== "AEAD_AES_256_GCM" || !ciphertext || !resNonce) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调加密资源格式不受支持");
  }

  const rawCipher = Buffer.from(ciphertext, "base64");
  if (rawCipher.length <= 16) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败");
  }
  const encrypted = rawCipher.subarray(0, rawCipher.length - 16);
  const authTag = rawCipher.subarray(rawCipher.length - 16);
  const nonceBuf = Buffer.from(resNonce, "utf8");
  const aadBuf = Buffer.from(typeof res.associated_data === "string" ? res.associated_data : "", "utf8");
  const signMessage = `${timestamp}\n${nonce}\n${params.rawBody}\n`;
  const sigBuf = Buffer.from(signatureB64, "base64");

  const eventId = pickNonEmptyString(envelope.id);
  const eventType = pickNonEmptyString(envelope.event_type);
  const resourceType = pickNonEmptyString(envelope.resource_type);
  const summary = pickNonEmptyString(envelope.summary);
  let lastErr: unknown;

  for (const key of orderVerifierKeys(usable, incomingSerial)) {
    let sigOk = false;
    try {
      const verifier = crypto.createVerify("RSA-SHA256");
      verifier.update(signMessage, "utf8");
      verifier.end();
      sigOk = verifier.verify(getCachedPublicKey(key.platformPublicKeyPem), sigBuf);
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      lastErr = new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 RSA-SHA256 签名校验失败");
      continue;
    }

    const keyBuf = Buffer.from(key.apiV3Key, "utf8");
    if (keyBuf.length !== 32) {
      lastErr = new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付 APIv3 密钥长度必须为 32 字节");
      continue;
    }

    let decryptedObj: Record<string, unknown>;
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, nonceBuf, { authTagLength: 16 });
      decipher.setAAD(aadBuf);
      decipher.setAuthTag(authTag);
      const parsedDec = JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8"));
      if (!isPlainRecord(parsedDec)) throw new Error("not object");
      decryptedObj = parsedDec;
    } catch {
      lastErr = new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败");
      continue;
    }

    const expectedMchId = key.mchId?.trim() || undefined;
    const decMchId = pickNonEmptyString(decryptedObj.mchid) ?? "";
    const isTx = !eventType || eventType.startsWith("TRANSACTION.");
    if (expectedMchId) {
      if (isTx && !decMchId) {
        lastErr = new AppError(ERROR_CODES.FORBIDDEN, "微信支付交易回调缺少商户号 mchid");
        continue;
      }
      if (decMchId && decMchId !== expectedMchId) {
        lastErr = new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调商户号不匹配 (${decMchId})`);
        continue;
      }
    }

    return {
      ...(eventId ? { eventId } : {}),
      ...(eventType ? { eventType } : {}),
      ...(resourceType ? { resourceType } : {}),
      ...(summary ? { summary } : {}),
      ...(decMchId || expectedMchId ? { verifiedMchId: decMchId || expectedMchId } : {}),
      decrypted: decryptedObj,
    };
  }

  if (lastErr instanceof AppError) throw lastErr;
  throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签或解密失败");
}

/** Verifies & decrypts a WeChat Pay v3 transaction webhook against configured primary + legacy keys. */
export function verifyAndDecryptWxPayV3NotificationWithKeys(params: {
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: string;
  keys: readonly WxPayWebhookVerifierKey[];
  nowUtcMs?: number;
  maxSkewSec?: number;
}): WxPayV3DecryptedTransaction {
  const envelope = verifyAndDecryptWxPayV3EnvelopeWithKeys(params);
  const isTx = !envelope.eventType || envelope.eventType.startsWith("TRANSACTION.");
  const dec = envelope.decrypted;
  if (isTx && (!pickNonEmptyString(dec.out_trade_no) || !pickNonEmptyString(dec.transaction_id))) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败");
  }
  const result = dec as unknown as WxPayV3DecryptedTransaction;
  return envelope.eventType ? { ...result, event_type: envelope.eventType } : result;
}

/** Computes Kuaidi100 webhook uppercase MD5 signature: `MD5(paramRaw + salt).toUpperCase()`. */
export function computeKuaidi100Signature(paramRaw: string, salt: string): string {
  return crypto.createHash("md5").update(`${paramRaw}${salt}`, "utf8").digest("hex").toUpperCase();
}

export function verifyKuaidi100Signature(params: { paramRaw: string; sign: string; salt: string }): void {
  const cleanSign = String(params.sign ?? "").trim().toUpperCase();
  if (!params.paramRaw || !params.salt || cleanSign.length !== 32) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调缺少有效签名参数");
  }
  const a = Buffer.from(cleanSign, "utf8");
  const b = Buffer.from(computeKuaidi100Signature(params.paramRaw, params.salt), "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调签名校验失败");
  }
}

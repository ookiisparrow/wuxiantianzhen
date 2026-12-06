import crypto from "node:crypto";
import { AppError, ERROR_CODES } from "@wxtz/shared";

export interface WxPayV3DecryptedTransaction {
  event_type?: string;
  out_trade_no: string;
  transaction_id: string;
  trade_state?: string;
  mchid?: string;
  appid?: string;
  amount?: {
    total?: number;
    payer_total?: number;
    currency?: string;
  };
}

const MAX_PUBLIC_KEY_CACHE = 32;
const publicKeyCache = new Map<string, crypto.KeyObject>();

function getCachedPublicKey(pem: string): crypto.KeyObject {
  const existing = publicKeyCache.get(pem);
  if (existing) return existing;
  const keyObj = crypto.createPublicKey(pem);
  if (publicKeyCache.size >= MAX_PUBLIC_KEY_CACHE) {
    const oldestKey = publicKeyCache.keys().next().value;
    if (oldestKey !== undefined) publicKeyCache.delete(oldestKey);
  }
  publicKeyCache.set(pem, keyObj);
  return keyObj;
}

function getHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | undefined>>,
  target: string,
): string | undefined {
  const lower = target.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower && typeof v === "string") {
      return v.trim();
    }
  }
  return undefined;
}

/**
 * Verifies WeChat Pay API v3 RSA-SHA256 notification headers against the WeChat Pay platform public key
 * and decrypts the `AEAD_AES_256_GCM` payload using the merchant 32-byte `apiV3Key`.
 */
export function verifyAndDecryptWxPayV3Notification(params: {
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: string;
  platformPublicKeyPem: string;
  apiV3Key: string;
  nowUtcMs?: number;
  maxSkewSec?: number;
}): WxPayV3DecryptedTransaction {
  const nowSec = Math.floor((params.nowUtcMs ?? Date.now()) / 1000);
  const maxSkewSec = params.maxSkewSec ?? 300;

  const timestamp = getHeaderCaseInsensitive(params.headers, "Wechatpay-Timestamp");
  const nonce = getHeaderCaseInsensitive(params.headers, "Wechatpay-Nonce");
  const signatureB64 = getHeaderCaseInsensitive(params.headers, "Wechatpay-Signature");

  if (!timestamp || !nonce || !signatureB64 || !params.rawBody) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调缺少必要的签名请求头或报文体");
  }

  const tsNum = Number(timestamp);
  if (!Number.isInteger(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调时间戳超出安全防重放窗口");
  }

  const signMessage = `${timestamp}\n${nonce}\n${params.rawBody}\n`;
  let sigOk = false;
  try {
    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(signMessage, "utf8");
    verifier.end();
    sigOk = verifier.verify(getCachedPublicKey(params.platformPublicKeyPem), Buffer.from(signatureB64, "base64"));
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 RSA-SHA256 签名校验失败");
  }

  const keyBuf = Buffer.from(params.apiV3Key, "utf8");
  if (keyBuf.length !== 32) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "微信支付 APIv3 密钥长度必须为 32 字节");
  }

  let envelope: {
    event_type?: unknown;
    resource?: {
      algorithm?: string;
      ciphertext?: string;
      nonce?: string;
      associated_data?: string;
    };
  };
  try {
    envelope = JSON.parse(params.rawBody);
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调报文 JSON 格式非法");
  }

  const res = envelope?.resource;
  if (!res || res.algorithm !== "AEAD_AES_256_GCM" || !res.ciphertext || !res.nonce) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调加密资源格式不受支持");
  }

  try {
    const rawCipher = Buffer.from(res.ciphertext, "base64");
    if (rawCipher.length <= 16) {
      throw new Error("ciphertext too short");
    }
    const encrypted = rawCipher.subarray(0, rawCipher.length - 16);
    const authTag = rawCipher.subarray(rawCipher.length - 16);
    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBuf, Buffer.from(res.nonce, "utf8"), {
      authTagLength: 16,
    });
    decipher.setAAD(Buffer.from(res.associated_data ?? "", "utf8"));
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
    const parsed = JSON.parse(decrypted) as WxPayV3DecryptedTransaction;
    if (!parsed.out_trade_no || !parsed.transaction_id) {
      throw new Error("missing transaction identifiers");
    }
    if (typeof envelope.event_type === "string" && envelope.event_type.trim()) {
      return { ...parsed, event_type: envelope.event_type.trim() };
    }
    return parsed;
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调 AEAD_AES_256_GCM 解密或认证标签校验失败");
  }
}

export interface WxPayWebhookVerifierKey {
  mchId?: string;
  platformPublicKeyPem: string;
  apiV3Key: string;
}

/**
 * Verifies & decrypts a WeChat Pay v3 webhook against one or more merchant key pairs (primary + legacy
 * transition merchants). Fails closed (`FORBIDDEN`) if no configured key pair validates both the
 * RSA-SHA256 signature and the AEAD_AES_256_GCM payload.
 */
export function verifyAndDecryptWxPayV3NotificationWithKeys(params: {
  headers: Readonly<Record<string, string | undefined>>;
  rawBody: string;
  keys: readonly WxPayWebhookVerifierKey[];
  nowUtcMs?: number;
  maxSkewSec?: number;
}): WxPayV3DecryptedTransaction {
  const usable = params.keys.filter((k) => k.platformPublicKeyPem.trim() && k.apiV3Key.trim());
  if (usable.length === 0) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");
  }
  let lastErr: unknown;
  for (const key of usable) {
    try {
      const tx = verifyAndDecryptWxPayV3Notification({
        headers: params.headers,
        rawBody: params.rawBody,
        platformPublicKeyPem: key.platformPublicKeyPem,
        apiV3Key: key.apiV3Key,
        nowUtcMs: params.nowUtcMs,
        maxSkewSec: params.maxSkewSec,
      });
      if (key.mchId && tx.mchid && tx.mchid !== key.mchId) {
        lastErr = new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调商户号不匹配 (${tx.mchid})`);
        continue;
      }
      return tx;
    } catch (err: unknown) {
      lastErr = err;
    }
  }
  if (lastErr instanceof AppError) throw lastErr;
  throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签或解密失败");
}

/**
 * Computes standard Kuaidi100 webhook uppercase MD5 signature: `MD5(paramRaw + salt).toUpperCase()`.
 */
export function computeKuaidi100Signature(paramRaw: string, salt: string): string {
  return crypto
    .createHash("md5")
    .update(`${paramRaw}${salt}`, "utf8")
    .digest("hex")
    .toUpperCase();
}

/**
 * Verifies Kuaidi100 push webhook signature in constant time.
 */
export function verifyKuaidi100Signature(params: {
  paramRaw: string;
  sign: string;
  salt: string;
}): void {
  const cleanSign = String(params.sign ?? "").trim().toUpperCase();
  if (!params.paramRaw || !params.salt || cleanSign.length !== 32) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调缺少有效签名参数");
  }
  const expected = computeKuaidi100Signature(params.paramRaw, params.salt);
  const a = Buffer.from(cleanSign, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调签名校验失败");
  }
}

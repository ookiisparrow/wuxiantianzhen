import crypto from "node:crypto";
import { AppError, ERROR_CODES, type ReviewerAccountDoc, type UserDoc } from "@wxtz/shared";

const ENC_PREFIX = "enc:v1:";
const ENC_V2_PREFIX = "enc:v2:";
const KEY_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MAX_REVIEWER_PASSWORD_LEN = 128;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

export interface DecryptBankCardOptions {
  fallbackSecrets?: readonly string[];
  nodeEnv?: string;
}

function isEncryptedBankCard(stored: string): boolean {
  return stored.startsWith(ENC_PREFIX) || stored.startsWith(ENC_V2_PREFIX);
}

function deriveAes256Key(secret: string): Buffer {
  const clean = secret.trim();
  if (clean.length < 16) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "银行卡加密密钥长度不足 16 字节，拒绝处理敏感账号");
  }
  return crypto.createHash("sha256").update(clean, "utf8").digest();
}

export function normalizeBankCardDigits(rawCardNo: string): string {
  const digits = String(rawCardNo ?? "").replace(/[\s-]+/g, "");
  if (!/^\d{16,19}$/.test(digits)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "银行卡号须为 16 到 19 位纯数字");
  }
  return digits;
}

export function maskBankCard(last4OrCard: string): string {
  const tail = String(last4OrCard ?? "").replace(/\D+/g, "").slice(-4);
  return tail.length < 4 ? "****" : `**** **** **** ${tail}`;
}

function encryptAes256GcmCard(plainCardNo: string, secret: string, prefix: string): { encrypted: string; last4: string } {
  const digits = normalizeBankCardDigits(plainCardNo);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", deriveAes256Key(secret), iv);
  const enc = Buffer.concat([cipher.update(digits, "utf8"), cipher.final()]);
  return {
    encrypted: `${prefix}${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${enc.toString("base64")}`,
    last4: digits.slice(-4),
  };
}

/** Encrypts a validated bank card number using AES-256-GCM (`enc:v1:<iv>:<tag>:<cipher>`). */
export function encryptBankCard(plainCardNo: string, secret: string): { encrypted: string; last4: string } {
  return encryptAes256GcmCard(plainCardNo, secret, ENC_PREFIX);
}

/** Encrypts a validated bank card number using key-versioned AES-256-GCM (`enc:v2:<kid>:<iv>:<tag>:<cipher>`). */
export function encryptBankCardV2(
  plainCardNo: string,
  secret: string,
  keyId: string = "k1",
): { encrypted: string; last4: string } {
  const cleanKid = String(keyId ?? "").trim();
  if (!KEY_ID_RE.test(cleanKid)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "银行卡密钥版本标识 kid 格式非法");
  }
  return encryptAes256GcmCard(plainCardNo, secret, `${ENC_V2_PREFIX}${cleanKid}:`);
}

function collectCandidateSecrets(
  primarySecret: string | undefined,
  opts: DecryptBankCardOptions | undefined,
  keyId?: string,
): string[] {
  const rawEntries = [
    primarySecret,
    ...(opts?.fallbackSecrets ?? []),
    ...(process.env.WXTZ_BANK_CRYPTO_KEY_FALLBACKS?.split(",") ?? []),
  ]
    .map((s) => (typeof s === "string" ? s.trim() : ""))
    .filter(Boolean);

  const prioritized: string[] = [];
  const rest: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawEntries) {
    const eqIdx = entry.indexOf("=");
    const hasKid = eqIdx > 0 && KEY_ID_RE.test(entry.slice(0, eqIdx));
    const candidateKid = hasKid ? entry.slice(0, eqIdx) : undefined;
    const secretVal = hasKid ? entry.slice(eqIdx + 1).trim() : entry;
    if (!secretVal || seen.has(secretVal)) continue;
    seen.add(secretVal);
    (keyId && candidateKid === keyId ? prioritized : rest).push(secretVal);
  }
  return [...prioritized, ...rest];
}

/** Decrypts `enc:v1:...` or `enc:v2:<kid>:...` bank cards with rotation keys; fails closed on plaintext in prod. */
export function decryptBankCard(stored: string, secret?: string, opts?: DecryptBankCardOptions): string {
  const raw = String(stored ?? "").trim();
  if (!raw) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未绑定收款银行卡");
  if (!isEncryptedBankCard(raw)) {
    if ((opts?.nodeEnv ?? process.env.NODE_ENV) === "production") {
      throw new AppError(ERROR_CODES.FORBIDDEN, "生产环境拒绝明文银行卡号，请先完成加密迁移");
    }
    return raw;
  }

  const isV2 = raw.startsWith(ENC_V2_PREFIX);
  const parts = raw.slice((isV2 ? ENC_V2_PREFIX : ENC_PREFIX).length).split(":");
  if (parts.length !== (isV2 ? 4 : 3) || (isV2 && !KEY_ID_RE.test(parts[0]!))) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "银行卡密文格式损坏");
  }
  const keyId = isV2 ? parts[0] : undefined;
  const [ivB64, tagB64, cipherB64] = (isV2 ? parts.slice(1) : parts) as [string, string, string];

  const keys = collectCandidateSecrets(secret, opts, keyId)
    .filter((s) => s.length >= 16)
    .map(deriveAes256Key);
  if (keys.length === 0) deriveAes256Key(secret ?? "");

  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ciphertext = Buffer.from(cipherB64, "base64");
  if (iv.length !== 12 || tag.length !== 16) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "银行卡密文解密或完整性校验失败");
  }

  for (const key of keys) {
    try {
      const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      if (/^\d{16,19}$/.test(plain)) return plain;
    } catch {
    }
  }
  throw new AppError(ERROR_CODES.FORBIDDEN, "银行卡密文解密或完整性校验失败");
}

export interface ClientSafeUserDoc extends Omit<UserDoc, "bankCardEncrypted" | "idCardHash"> {
  hasBankCard: boolean;
  bankCardMasked?: string;
}

/** Strips server-only sensitive credentials (`bankCardEncrypted`, `idCardHash`) before returning `UserDoc` to clients. */
export function sanitizeUserForClient(user: UserDoc): ClientSafeUserDoc {
  const { bankCardEncrypted, idCardHash: _idCardHash, ...rest } = user;
  const hasBankCard = Boolean(user.realName && bankCardEncrypted);
  const last4 =
    user.bankCardLast4 ??
    (bankCardEncrypted && !isEncryptedBankCard(bankCardEncrypted) ? bankCardEncrypted.slice(-4) : undefined);
  return { ...rest, hasBankCard, bankCardMasked: hasBankCard && last4 ? maskBankCard(last4) : undefined };
}

export function hashReviewerPassword(password: string): string {
  if (typeof password !== "string" || password.trim().length < 6) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员密码须为至少 6 位非空字符");
  }
  if (password.length > MAX_REVIEWER_PASSWORD_LEN) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `审核员密码长度不得超过 ${MAX_REVIEWER_PASSWORD_LEN} 位`);
  }
  const saltHex = crypto.randomBytes(16).toString("hex");
  return `scrypt$${saltHex}$${crypto.scryptSync(password, saltHex, 64, SCRYPT_OPTIONS).toString("hex")}`;
}

function prepareScryptCheck(password: string, storedHash: string): { saltHex: string; expectedBuf: Buffer } | null {
  if (typeof password !== "string" || !password || password.length > MAX_REVIEWER_PASSWORD_LEN) return null;
  if (typeof storedHash !== "string") return null;
  const parts = storedHash.split("$");
  const [scheme, saltHex, expectedHex] = parts;
  if (parts.length !== 3 || scheme !== "scrypt" || !saltHex || !expectedHex || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
    return null;
  }
  return { saltHex, expectedBuf: Buffer.from(expectedHex, "hex") };
}

function timingSafeBufEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyReviewerPassword(password: string, storedHash: string): boolean {
  const parsed = prepareScryptCheck(password, storedHash);
  if (!parsed) return false;
  try {
    return timingSafeBufEqual(crypto.scryptSync(password, parsed.saltHex, 64, SCRYPT_OPTIONS), parsed.expectedBuf);
  } catch {
    return false;
  }
}

export async function verifyReviewerPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  const parsed = prepareScryptCheck(password, storedHash);
  if (!parsed) return false;
  try {
    const derived = await new Promise<Buffer>((resolve, reject) =>
      crypto.scrypt(password, parsed.saltHex, 64, SCRYPT_OPTIONS, (err, key) => (err ? reject(err) : resolve(key))),
    );
    return timingSafeBufEqual(derived, parsed.expectedBuf);
  } catch {
    return false;
  }
}

export type ClientSafeReviewerDoc = Omit<ReviewerAccountDoc, "passwordHash">;

export function sanitizeReviewerForClient(doc: ReviewerAccountDoc): ClientSafeReviewerDoc {
  const { passwordHash: _passwordHash, ...rest } = doc;
  return rest;
}

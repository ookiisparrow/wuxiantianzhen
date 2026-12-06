import crypto from "node:crypto";
import { AppError, ERROR_CODES, type ReviewerAccountDoc, type UserDoc } from "@wxtz/shared";

const ENC_PREFIX = "enc:v1:";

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
  const digits = String(last4OrCard ?? "").replace(/\D+/g, "");
  const tail = digits.slice(-4);
  if (tail.length < 4) return "****";
  return `**** **** **** ${tail}`;
}

/**
 * Encrypts a validated bank card number using AES-256-GCM (`enc:v1:<iv>:<tag>:<cipher>`).
 */
export function encryptBankCard(plainCardNo: string, secret: string): {
  encrypted: string;
  last4: string;
} {
  const digits = normalizeBankCardDigits(plainCardNo);
  const key = deriveAes256Key(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(digits, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encrypted: `${ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`,
    last4: digits.slice(-4),
  };
}

/**
 * Decrypts `enc:v1:...` bank card ciphertext on the server for bank payout CSV export.
 * Passes through legacy non-prefixed test fixtures unchanged.
 */
export function decryptBankCard(stored: string, secret?: string): string {
  const raw = String(stored ?? "").trim();
  if (!raw) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未绑定收款银行卡");
  }
  if (!raw.startsWith(ENC_PREFIX)) {
    return raw;
  }
  const parts = raw.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "银行卡密文格式损坏");
  }
  const key = deriveAes256Key(secret ?? "");
  try {
    const iv = Buffer.from(parts[0]!, "base64");
    const tag = Buffer.from(parts[1]!, "base64");
    const ciphertext = Buffer.from(parts[2]!, "base64");
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error("invalid gcm iv/tag length");
    }
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, "银行卡密文解密或完整性校验失败");
  }
}

export interface ClientSafeUserDoc extends Omit<UserDoc, "bankCardEncrypted" | "idCardHash"> {
  hasBankCard: boolean;
  bankCardMasked?: string;
}

/**
 * Strips server-only sensitive credentials (`bankCardEncrypted`, `idCardHash`) before returning `UserDoc` to clients.
 */
export function sanitizeUserForClient(user: UserDoc): ClientSafeUserDoc {
  const { bankCardEncrypted, idCardHash: _idCardHash, ...rest } = user;
  const hasBankCard = Boolean(user.realName && bankCardEncrypted);
  const last4 =
    user.bankCardLast4 ??
    (bankCardEncrypted && !bankCardEncrypted.startsWith(ENC_PREFIX) ? bankCardEncrypted.slice(-4) : undefined);
  return {
    ...rest,
    hasBankCard,
    bankCardMasked: hasBankCard && last4 ? maskBankCard(last4) : undefined,
  };
}

const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

export function hashReviewerPassword(password: string): string {
  if (typeof password !== "string" || password.trim().length < 6) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员密码须为至少 6 位非空字符");
  }
  const saltHex = crypto.randomBytes(16).toString("hex");
  const hashHex = crypto.scryptSync(password, saltHex, 64, SCRYPT_OPTIONS).toString("hex");
  return `scrypt$${saltHex}$${hashHex}`;
}

function parseScryptHash(storedHash: string): { saltHex: string; expectedBuf: Buffer } | null {
  if (typeof storedHash !== "string") return null;
  const parts = storedHash.split("$");
  const [scheme, saltHex, expectedHex] = parts;
  if (parts.length !== 3 || scheme !== "scrypt" || !saltHex || !expectedHex || !/^[0-9a-f]{128}$/i.test(expectedHex)) {
    return null;
  }
  return { saltHex, expectedBuf: Buffer.from(expectedHex, "hex") };
}

export function verifyReviewerPassword(password: string, storedHash: string): boolean {
  if (typeof password !== "string" || !password) return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const actualBuf = crypto.scryptSync(password, parsed.saltHex, 64, SCRYPT_OPTIONS);
    return actualBuf.length === parsed.expectedBuf.length && crypto.timingSafeEqual(actualBuf, parsed.expectedBuf);
  } catch {
    return false;
  }
}

export async function verifyReviewerPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  if (typeof password !== "string" || !password) return false;
  const parsed = parseScryptHash(storedHash);
  if (!parsed) return false;
  try {
    const actualBuf = await new Promise<Buffer>((resolve, reject) => {
      crypto.scrypt(password, parsed.saltHex, 64, SCRYPT_OPTIONS, (err, derivedKey) => {
        if (err) reject(err);
        else resolve(derivedKey);
      });
    });
    return actualBuf.length === parsed.expectedBuf.length && crypto.timingSafeEqual(actualBuf, parsed.expectedBuf);
  } catch {
    return false;
  }
}

export type ClientSafeReviewerDoc = Omit<ReviewerAccountDoc, "passwordHash">;

export function sanitizeReviewerForClient(doc: ReviewerAccountDoc): ClientSafeReviewerDoc {
  const { passwordHash: _passwordHash, ...rest } = doc;
  return rest;
}

import crypto from "node:crypto";
import { AppError, COLLECTIONS, ERROR_CODES } from "@wxtz/shared";
import type { DbAdapter } from "../kit/db.ts";
import { newAuditId } from "../kit/ids.ts";

export interface AdminTokenPayload {
  sub: string; // admin userId (usr_...)
  role: "admin";
  exp: number; // UTC ms
}

export interface ReviewerTokenPayload {
  sub: string; // reviewer account _id (revacc_...)
  username: string;
  displayName: string;
  role: "reviewer";
  exp: number; // UTC ms
}

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function b64urlDecode(input: string): string {
  return Buffer.from(input, "base64url").toString("utf8");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertJwtSecret(secret: string, secretLabel: string): void {
  if (!secret || secret.trim().length < 16) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${secretLabel} JWT secret must be at least 16 chars`);
  }
}

function signHs256Jwt(payload: object, secret: string, secretLabel: string): string {
  assertJwtSecret(secret, secretLabel);
  const header = b64urlEncode(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64urlEncode(JSON.stringify(payload));
  const sig = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function verifyHs256Jwt(
  token: string | undefined,
  secret: string,
  opts: { secretLabel: string; label: string },
): Record<string, unknown> {
  assertJwtSecret(secret, opts.secretLabel);
  if (!token) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `缺少${opts.label}登录凭证`);
  }
  const parts = token.split(".");
  const [header, body, sig] = parts;
  if (parts.length !== 3 || !header || !body || !sig) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证格式非法`);
  }
  let headerObj: unknown = null;
  try {
    headerObj = JSON.parse(b64urlDecode(header));
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证头部非法`);
  }
  if (!isRecord(headerObj) || headerObj.alg !== "HS256") {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证签名算法非法`);
  }

  const expectedSig = crypto.createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证签名无效`);
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(b64urlDecode(body));
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证载荷非法`);
  }
  if (!isRecord(parsed)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证载荷非法`);
  }
  return parsed;
}

/**
 * Zero-dependency HMAC-SHA256 short-lived JWT for `admin` Web console (docs/07 §2.3).
 * Never expose `secret` to any client bundle.
 */
export function signAdminJwt(payload: AdminTokenPayload, secret: string): string {
  return signHs256Jwt(payload, secret, "Admin");
}

export function verifyAdminJwt(token: string | undefined, secret: string, nowUtcMs: number = Date.now()): AdminTokenPayload {
  const parsed = verifyHs256Jwt(token, secret, { secretLabel: "Admin", label: "运营后台" });
  if (parsed.role !== "admin" || typeof parsed.sub !== "string" || !parsed.sub) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "运营后台凭证无效");
  }
  if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp) || parsed.exp <= nowUtcMs) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "运营后台登录已过期，请重新登录");
  }
  return {
    sub: parsed.sub,
    role: "admin",
    exp: parsed.exp,
  };
}

export function signReviewerJwt(payload: ReviewerTokenPayload, secret: string): string {
  return signHs256Jwt(payload, secret, "Reviewer");
}

export function verifyReviewerJwt(
  token: string | undefined,
  secret: string,
  nowUtcMs: number = Date.now(),
): ReviewerTokenPayload {
  const parsed = verifyHs256Jwt(token, secret, { secretLabel: "Reviewer", label: "审核员" });
  if (
    parsed.role !== "reviewer" ||
    typeof parsed.sub !== "string" ||
    !parsed.sub ||
    typeof parsed.username !== "string" ||
    !parsed.username ||
    typeof parsed.displayName !== "string" ||
    !parsed.displayName
  ) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核员凭证无效");
  }
  if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp) || parsed.exp <= nowUtcMs) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核员登录已过期，请重新登录");
  }
  return {
    sub: parsed.sub,
    username: parsed.username,
    displayName: parsed.displayName,
    role: "reviewer",
    exp: parsed.exp,
  };
}

export interface AuditLogDoc {
  _id: string;
  actorUserId: string;
  action: string;
  targetId?: string;
  summary: string;
  createdAt: number;
}

export async function recordAdminAudit(
  db: DbAdapter,
  params: { actorUserId: string; action: string; targetId?: string; summary: string; nowUtcMs?: number },
): Promise<void> {
  await db.insert<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, {
    _id: newAuditId(),
    actorUserId: params.actorUserId,
    action: params.action,
    ...(params.targetId !== undefined ? { targetId: params.targetId } : {}),
    summary: params.summary,
    createdAt: params.nowUtcMs ?? Date.now(),
  });
}

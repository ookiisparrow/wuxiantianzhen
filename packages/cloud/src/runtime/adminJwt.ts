import crypto from "node:crypto";
import { AppError, COLLECTIONS, ERROR_CODES } from "@wxtz/shared";
import type { DbAdapter } from "../kit/db.ts";
import { newAuditId } from "../kit/ids.ts";
import { isPlainRecord } from "../ports/http.ts";

export interface AdminTokenPayload { sub: string; role: "admin"; exp: number }
export interface ReviewerTokenPayload {
  sub: string; username: string; displayName: string; role: "reviewer"; exp: number; tv?: number;
}
export interface AuditLogDoc { _id: string; actorUserId: string; action: string; targetId?: string; summary: string; createdAt: number }

const MAX_JWT_TOKEN_LEN = 4096;

function assertJwtSecret(secret: string, secretLabel: string): string {
  const clean = typeof secret === "string" ? secret.trim() : "";
  if (clean.length < 16) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${secretLabel} JWT secret must be at least 16 chars`);
  return clean;
}

function signHs256Jwt(payload: object, secret: string, secretLabel: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", assertJwtSecret(secret, secretLabel)).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${sig}`;
}

function parseJsonB64Url(part: string, errMsg: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    if (isPlainRecord(parsed)) return parsed;
  } catch { }
  throw new AppError(ERROR_CODES.FORBIDDEN, errMsg);
}

function verifyRoleJwt(
  token: string | undefined,
  secret: string,
  nowUtcMs: number,
  opts: { secretLabel: string; label: string; expectedRole: "admin" | "reviewer" },
): { sub: string; exp: number; raw: Record<string, unknown> } {
  const cleanSecret = assertJwtSecret(secret, opts.secretLabel);
  if (!token || typeof token !== "string") throw new AppError(ERROR_CODES.FORBIDDEN, `缺少${opts.label}登录凭证`);
  if (token.length > MAX_JWT_TOKEN_LEN) throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证长度超限`);

  const parts = token.split(".");
  const [header, body, sig] = parts;
  if (parts.length !== 3 || !header || !body || !sig) throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证格式非法`);

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(crypto.createHmac("sha256", cleanSecret).update(`${header}.${body}`).digest("base64url"));
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证签名无效`);
  }

  let headerObj: unknown;
  try {
    headerObj = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
  } catch {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证头部非法`);
  }
  if (!isPlainRecord(headerObj) || headerObj.alg !== "HS256") throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证签名算法非法`);

  const parsed = parseJsonB64Url(body, `${opts.label}凭证载荷非法`);
  if (parsed.role !== opts.expectedRole || typeof parsed.sub !== "string" || !parsed.sub) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}凭证无效`);
  }
  if (typeof parsed.exp !== "number" || !Number.isFinite(parsed.exp) || parsed.exp <= nowUtcMs) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${opts.label}登录已过期，请重新登录`);
  }
  return { sub: parsed.sub, exp: parsed.exp, raw: parsed };
}

export function signAdminJwt(payload: AdminTokenPayload, secret: string): string {
  return signHs256Jwt(payload, secret, "Admin");
}

export function verifyAdminJwt(token: string | undefined, secret: string, nowUtcMs: number = Date.now()): AdminTokenPayload {
  const { sub, exp } = verifyRoleJwt(token, secret, nowUtcMs, { secretLabel: "Admin", label: "运营后台", expectedRole: "admin" });
  return { sub, role: "admin", exp };
}

export function signReviewerJwt(payload: ReviewerTokenPayload, secret: string): string {
  const { sub, username, displayName, exp, tv } = payload;
  return signHs256Jwt({ sub, username, displayName, role: "reviewer", exp, ...(tv !== undefined ? { tv } : {}) }, secret, "Reviewer");
}

export function verifyReviewerJwt(token: string | undefined, secret: string, nowUtcMs: number = Date.now()): ReviewerTokenPayload {
  const { sub, exp, raw } = verifyRoleJwt(token, secret, nowUtcMs, { secretLabel: "Reviewer", label: "审核员", expectedRole: "reviewer" });
  if (typeof raw.username !== "string" || !raw.username || typeof raw.displayName !== "string" || !raw.displayName) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核员凭证无效");
  }
  if (raw.tv !== undefined && (typeof raw.tv !== "number" || !Number.isSafeInteger(raw.tv) || raw.tv < 0)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核员凭证版本无效");
  }
  return { sub, username: raw.username, displayName: raw.displayName, role: "reviewer", exp, ...(raw.tv !== undefined ? { tv: raw.tv } : {}) };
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

import crypto from "node:crypto";
import { AppError, COLLECTIONS, ERROR_CODES, type ReviewerAccountDoc, type SystemConfigDoc, type UserDoc } from "@wxtz/shared";
import type { MiniProgramApp } from "../../kit/auth.ts";
import { optionalString } from "../../kit/parse.ts";
import { recordAdminAudit, verifyAdminJwt, verifyReviewerJwt, type AdminTokenPayload, type ReviewerTokenPayload } from "../adminJwt.ts";
import type { CloudRequestContext, RouteContext, RouteHandler } from "./types.ts";

const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 20;
const LOGIN_GLOBAL_MAX_FAILURES = 50;
const LOGIN_BUCKETS_MAX_KEYS = 2048;
const ADMIN_GLOBAL_LOGIN_KEY = "admin:__global__";
const ADMIN_DEVICE_SESSION_PREFIX = "admin_device_session:";
const loginFailureBuckets = new Map<string, number[]>();
const revokedAdminDevicesByDb = new WeakMap<object, Set<string>>();

type LoginScope = "admin" | "reviewer";
const loginKey = (scope: LoginScope, id: string): string => `${scope}:${id.trim().toLowerCase() || "default"}`;

export function computePasscodeFingerprint(passcode: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(passcode.trim(), "utf8").digest("hex");
}

function timingSafeHexEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function markAdminDeviceRevoked(db: object, deviceId: string): void {
  const set = revokedAdminDevicesByDb.get(db) ?? new Set<string>();
  set.add(deviceId);
  revokedAdminDevicesByDb.set(db, set);
}

function pruneBucket(key: string, nowUtcMs: number): number[] {
  const list = loginFailureBuckets.get(key);
  if (!list?.length) return [];
  const recent = list.filter((ts) => ts > nowUtcMs - LOGIN_RATE_WINDOW_MS);
  if (recent.length === 0) loginFailureBuckets.delete(key);
  else if (recent.length !== list.length) loginFailureBuckets.set(key, recent);
  return recent;
}

function makeRoomInLoginBuckets(nowUtcMs: number): boolean {
  if (loginFailureBuckets.size < LOGIN_BUCKETS_MAX_KEYS) return true;
  // Pass 1: Evict expired buckets first so active locked entries are never displaced.
  for (const k of [...loginFailureBuckets.keys()]) {
    if (k === ADMIN_GLOBAL_LOGIN_KEY) continue;
    pruneBucket(k, nowUtcMs);
    if (loginFailureBuckets.size < LOGIN_BUCKETS_MAX_KEYS) return true;
  }
  // Pass 2: Evict oldest unlocked non-global bucket while strictly preserving active locked buckets.
  for (const [k, list] of loginFailureBuckets.entries()) {
    if (k === ADMIN_GLOBAL_LOGIN_KEY) continue;
    if (list.length < LOGIN_MAX_FAILURES) {
      loginFailureBuckets.delete(k);
      if (loginFailureBuckets.size < LOGIN_BUCKETS_MAX_KEYS) return true;
    }
  }
  return false;
}

export function constantTimePasscodeMatch(input: string, expected: string): boolean {
  const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest();
  return crypto.timingSafeEqual(sha(input), sha(expected));
}

export function assertLoginNotRateLimited(ctx: CloudRequestContext, scope: LoginScope, id: string, nowUtcMs: number): void {
  if (ctx.invocationSource === "internal") return;
  if (scope === "admin" && pruneBucket(ADMIN_GLOBAL_LOGIN_KEY, nowUtcMs).length >= LOGIN_GLOBAL_MAX_FAILURES) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "全局登录失败次数过多，请 15 分钟后再试");
  }
  if (pruneBucket(loginKey(scope, id), nowUtcMs).length >= LOGIN_MAX_FAILURES) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "登录失败次数过多，请 15 分钟后再试");
  }
}

export function recordLoginFailure(ctx: CloudRequestContext, scope: LoginScope, id: string, nowUtcMs: number): void {
  if (ctx.invocationSource === "internal") return;
  if (scope === "admin") {
    const globalRecent = pruneBucket(ADMIN_GLOBAL_LOGIN_KEY, nowUtcMs);
    globalRecent.push(nowUtcMs);
    loginFailureBuckets.set(ADMIN_GLOBAL_LOGIN_KEY, globalRecent);
  }
  const key = loginKey(scope, id);
  const recent = pruneBucket(key, nowUtcMs);
  recent.push(nowUtcMs);
  if (!loginFailureBuckets.has(key) && loginFailureBuckets.size >= LOGIN_BUCKETS_MAX_KEYS) {
    if (!makeRoomInLoginBuckets(nowUtcMs)) return;
  }
  loginFailureBuckets.set(key, recent);
}

export const clearLoginFailures = (scope: LoginScope, id: string): void => { loginFailureBuckets.delete(loginKey(scope, id)); };

export function assertNotMiniProgramClient(ctx: CloudRequestContext): void {
  if (ctx.invocationSource === "mp_client" || Boolean(ctx.openid)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "内部回调与定时任务禁止小程序客户端直接调用");
  }
}

export async function assertCronCaller(ctx: CloudRequestContext, nowUtcMs: number): Promise<void> {
  assertNotMiniProgramClient(ctx);
  if (ctx.invocationSource === "timer" || ctx.invocationSource === "internal") return;
  if (ctx.invocationSource === "http_gateway" || process.env.NODE_ENV === "production") {
    await requireAdminSession(ctx, nowUtcMs);
  }
}

export async function requireMiniProgramUser(ctx: CloudRequestContext, expectedApp?: MiniProgramApp): Promise<UserDoc> {
  if (!ctx.openid || !ctx.app) throw new AppError(ERROR_CODES.FORBIDDEN, "请在微信小程序内打开");
  if (expectedApp && ctx.app !== expectedApp) throw new AppError(ERROR_CODES.FORBIDDEN, "当前小程序端无权调用该接口");
  const field = ctx.app === "mp-buyer" ? "buyerOpenid" : "weaverOpenid";
  const found = await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { [field]: ctx.openid }, undefined, { limit: 1 });
  if (!found[0]) throw new AppError(ERROR_CODES.PHONE_REQUIRED, "请先完成手机号绑定登录");
  return found[0];
}

export function assertApprovedWeaver(user: UserDoc): void {
  if (user.funnelStage !== "approved") throw new AppError(ERROR_CODES.FORBIDDEN, "尚未通过接单考核认证，无权执行该操作");
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "当前账号处于退出中或已退出状态，无权执行该操作");
  }
}

export async function requireApprovedWeaver(ctx: CloudRequestContext): Promise<UserDoc> {
  const user = await requireMiniProgramUser(ctx, "mp-weaver");
  assertApprovedWeaver(user);
  return user;
}

export function assertReviewerChannel(ctx: CloudRequestContext): void {
  if (ctx.app !== "mp-weaver") throw new AppError(ERROR_CODES.FORBIDDEN, "审核工作台仅支持在织女端小程序进入");
  if ((ctx.invocationSource === "mp_client" || process.env.NODE_ENV === "production") && !ctx.openid) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核工作台须在微信小程序登录态下访问");
  }
}

export interface VerifiedReviewerSession {
  reviewerId: string; claims: ReviewerTokenPayload; reviewer: ReviewerAccountDoc; callerWeaverUserId?: string;
}

export async function requireReviewerSession(ctx: CloudRequestContext, payload: Record<string, unknown>, nowUtcMs: number): Promise<VerifiedReviewerSession> {
  assertReviewerChannel(ctx);
  const claims = verifyReviewerJwt(ctx.reviewerToken ?? optionalString(payload.reviewerToken, "reviewerToken"), ctx.adminJwtSecret, nowUtcMs);
  const [reviewer, callerUsers] = await Promise.all([
    ctx.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, claims.sub),
    ctx.openid ? ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverOpenid: ctx.openid }, undefined, { limit: 1 }) : Promise.resolve([] as UserDoc[]),
  ]);
  if (!reviewer || reviewer.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号无效或已停用");
  const liveVersion = reviewer.tokenVersion ?? 1;
  if ((claims.tv !== undefined && claims.tv !== liveVersion) || (claims.tv === undefined && liveVersion > 1)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "登录状态已失效，请重新登录");
  }
  return { reviewerId: claims.sub, claims, reviewer, callerWeaverUserId: callerUsers[0]?._id };
}

function extractVerifiedAdminExtraClaims(token: string | undefined): { deviceId?: string; passcodeFp?: string } {
  if (!token) return {};
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return {};
  try {
    const parsed = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return {
      ...(typeof parsed.deviceId === "string" && parsed.deviceId.trim() ? { deviceId: parsed.deviceId.trim() } : {}),
      ...(typeof parsed.passcodeFp === "string" && parsed.passcodeFp.trim() ? { passcodeFp: parsed.passcodeFp.trim() } : {}),
    };
  } catch {
    return {};
  }
}

export function requireAdmin(ctx: CloudRequestContext, nowUtcMs: number): AdminTokenPayload {
  assertNotMiniProgramClient(ctx);
  const claims = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, nowUtcMs);
  const extra = extractVerifiedAdminExtraClaims(ctx.adminToken);
  if (extra.passcodeFp) {
    const expected = (ctx.adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();
    if (expected.length < 8 || !timingSafeHexEqual(computePasscodeFingerprint(expected, ctx.adminJwtSecret), extra.passcodeFp)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令已变更或未配置，管理凭证已失效，请重新登录");
    }
  }
  if (extra.deviceId && revokedAdminDevicesByDb.get(ctx.db as object)?.has(extra.deviceId)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "设备管理凭证已吊销，请重新登录");
  }
  return claims;
}

export async function requireAdminSession(ctx: CloudRequestContext, nowUtcMs: number): Promise<AdminTokenPayload> {
  const claims = requireAdmin(ctx, nowUtcMs);
  const extra = extractVerifiedAdminExtraClaims(ctx.adminToken);
  if (extra.deviceId) {
    const doc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `${ADMIN_DEVICE_SESSION_PREFIX}${extra.deviceId}`);
    const val = (doc?.value ?? undefined) as { revoked?: boolean; expiresAt?: number } | undefined;
    if (!val || val.revoked === true || (typeof val.expiresAt === "number" && val.expiresAt <= nowUtcMs)) {
      markAdminDeviceRevoked(ctx.db as object, extra.deviceId);
      throw new AppError(ERROR_CODES.FORBIDDEN, "设备管理凭证已吊销或已过期，请重新登录");
    }
  }
  return claims;
}

export interface AuditedAdminResult<T = unknown> { data: T; targetId?: string; summary: string }

export function auditedAdmin<T>(
  action: string,
  handler: (rc: RouteContext, payload: Record<string, unknown>, admin: AdminTokenPayload) => Promise<AuditedAdminResult<T>>,
): RouteHandler {
  return async (rc, payload) => {
    const admin = await requireAdminSession(rc.ctx, rc.now);
    const { data, targetId, summary } = await handler(rc, payload, admin);
    await recordAdminAudit(rc.ctx.db, { actorUserId: admin.sub, action, ...(targetId !== undefined ? { targetId } : {}), summary, nowUtcMs: rc.now });
    return data;
  };
}

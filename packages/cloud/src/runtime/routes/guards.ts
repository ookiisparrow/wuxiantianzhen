import crypto from "node:crypto";
import { AppError, ERROR_CODES } from "@wxtz/shared";
import type { ReviewerAccountDoc, UserDoc } from "@wxtz/shared";
import type { MiniProgramApp } from "../../kit/auth.ts";
import { timingSafeHexEqual } from "../../kit/crypto.ts";
import { optionalString } from "../../kit/parse.ts";
import {
  assertAdminDeviceSessionActive, findMiniProgramUser, isAdminDeviceRevokedCached, loadActiveReviewerForSession,
  markAdminDeviceRevoked, parseAdminJwtExtraClaims,
} from "../../kit/routeAuth.ts";
import { recordAdminAudit, verifyAdminJwt, verifyReviewerJwt } from "../adminJwt.ts";
import type { AdminTokenPayload, ReviewerTokenPayload } from "../adminJwt.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";

const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 20;
const LOGIN_GLOBAL_MAX_FAILURES = 50;
const LOGIN_BUCKETS_MAX_KEYS = 2048;
const ADMIN_GLOBAL_LOGIN_KEY = "admin:__global__";
const loginFailureBuckets = new Map<string, number[]>();
type LoginScope = "admin" | "reviewer";
type Ctx = CloudRequestContext;
type RC = RouteContext;
type P = Record<string, unknown>;
type LS = LoginScope;
const loginKey = (scope: LS, id: string) => `${scope}:${id.trim().toLowerCase() || "default"}`;
export { markAdminDeviceRevoked };
export const computePasscodeFingerprint = (passcode: string, secret: string) =>
  crypto.createHmac("sha256", secret).update(passcode.trim(), "utf8").digest("hex");
function pruneBucket(key: string, now: number) {
  const list = loginFailureBuckets.get(key);
  if (!list?.length) return [];
  const recent = list.filter((ts) => ts > now - LOGIN_RATE_WINDOW_MS);
  if (recent.length === 0) loginFailureBuckets.delete(key);
  else if (recent.length !== list.length) loginFailureBuckets.set(key, recent);
  return recent;
}
function makeRoomInLoginBuckets(now: number) {
  if (loginFailureBuckets.size < LOGIN_BUCKETS_MAX_KEYS) return true;
  for (const k of [...loginFailureBuckets.keys()]) {
    if (k === ADMIN_GLOBAL_LOGIN_KEY) continue;
    pruneBucket(k, now);
    if (loginFailureBuckets.size < LOGIN_BUCKETS_MAX_KEYS) return true;
  }
  for (const [k, list] of loginFailureBuckets.entries()) {
    if (k !== ADMIN_GLOBAL_LOGIN_KEY && list.length < LOGIN_MAX_FAILURES) {
      loginFailureBuckets.delete(k);
      if (loginFailureBuckets.size < LOGIN_BUCKETS_MAX_KEYS) return true;
    }
  }
  return false;
}
export function constantTimePasscodeMatch(input: string, expected: string) {
  const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest();
  return crypto.timingSafeEqual(sha(input), sha(expected));
}
export function assertLoginNotRateLimited(ctx: Ctx, scope: LS, id: string, now: number) {
  if (ctx.invocationSource === "internal") return;
  if (scope === "admin" && pruneBucket(ADMIN_GLOBAL_LOGIN_KEY, now).length >= LOGIN_GLOBAL_MAX_FAILURES) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "全局登录失败次数过多，请 15 分钟后再试");
  }
  if (pruneBucket(loginKey(scope, id), now).length >= LOGIN_MAX_FAILURES) throw new AppError(ERROR_CODES.FORBIDDEN, "登录失败次数过多，请 15 分钟后再试");
}
export function recordLoginFailure(ctx: Ctx, scope: LS, id: string, now: number) {
  if (ctx.invocationSource === "internal") return;
  if (scope === "admin") { const g = pruneBucket(ADMIN_GLOBAL_LOGIN_KEY, now); g.push(now); loginFailureBuckets.set(ADMIN_GLOBAL_LOGIN_KEY, g); }
  const key = loginKey(scope, id), recent = pruneBucket(key, now);
  recent.push(now);
  if (!loginFailureBuckets.has(key) && loginFailureBuckets.size >= LOGIN_BUCKETS_MAX_KEYS && !makeRoomInLoginBuckets(now)) return;
  loginFailureBuckets.set(key, recent);
}
export const clearLoginFailures = (scope: LS, id: string) => { loginFailureBuckets.delete(loginKey(scope, id)); };
export function assertNotMiniProgramClient(ctx: Ctx) {
  if (ctx.invocationSource === "mp_client" || Boolean(ctx.openid)) throw new AppError(ERROR_CODES.FORBIDDEN, "内部回调与定时任务禁止小程序客户端直接调用");
}
export async function assertCronCaller(ctx: Ctx, now: number) {
  assertNotMiniProgramClient(ctx);
  if (ctx.invocationSource === "timer" || ctx.invocationSource === "internal") return;
  if (ctx.invocationSource !== "http_gateway") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "定时任务仅允许经定时器、内部通道或人工运营 HTTP 网关调用");
  }
  await requireAdminSession(ctx, now);
  if (parseAdminJwtExtraClaims(ctx.adminToken).deviceId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "设备工作站凭证无权手动触发定时任务");
  }
}
export async function requireMiniProgramUser(ctx: Ctx, expectedApp?: MiniProgramApp): Promise<UserDoc> {
  if (!ctx.openid || !ctx.app) throw new AppError(ERROR_CODES.FORBIDDEN, "请在微信小程序内打开");
  if (expectedApp && ctx.app !== expectedApp) throw new AppError(ERROR_CODES.FORBIDDEN, "当前小程序端无权调用该接口");
  return findMiniProgramUser(ctx.db, ctx.app, ctx.openid);
}
export function assertApprovedWeaver(user: UserDoc) {
  if (user.funnelStage !== "approved") throw new AppError(ERROR_CODES.FORBIDDEN, "尚未通过接单考核认证，无权执行该操作");
  if (user.exitStatus === "exiting" || user.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, "当前账号处于退出中或已退出状态，无权执行该操作");
}
export async function requireApprovedWeaver(ctx: Ctx): Promise<UserDoc> {
  const user = await requireMiniProgramUser(ctx, "mp-weaver");
  assertApprovedWeaver(user);
  return user;
}
export function assertReviewerChannel(ctx: Ctx) {
  if (ctx.app !== "mp-weaver") throw new AppError(ERROR_CODES.FORBIDDEN, "审核工作台仅支持在织女端小程序进入");
  if ((ctx.invocationSource === "mp_client" || process.env.NODE_ENV === "production") && !ctx.openid) throw new AppError(ERROR_CODES.FORBIDDEN, "审核工作台须在微信小程序登录态下访问");
}
export interface VerifiedReviewerSession { reviewerId: string; claims: ReviewerTokenPayload; reviewer: ReviewerAccountDoc; callerWeaverUserId?: string }
export async function requireReviewerSession(ctx: Ctx, payload: { readonly reviewerToken?: unknown }, now: number): Promise<VerifiedReviewerSession> {
  assertReviewerChannel(ctx);
  const claims = verifyReviewerJwt(ctx.reviewerToken ?? optionalString(payload.reviewerToken, "reviewerToken"), ctx.adminJwtSecret, now);
  const { reviewer, callerWeaverUserId } = await loadActiveReviewerForSession(ctx.db, claims.sub, claims.tv, ctx.openid);
  return { reviewerId: claims.sub, claims, reviewer, callerWeaverUserId };
}
export function requireAdmin(ctx: Ctx, now: number): AdminTokenPayload {
  assertNotMiniProgramClient(ctx);
  const claims = verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, now);
  const extra = parseAdminJwtExtraClaims(ctx.adminToken);
  if (extra.passcodeFp) {
    const expected = (ctx.adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();
    if (expected.length < 8 || !timingSafeHexEqual(computePasscodeFingerprint(expected, ctx.adminJwtSecret), extra.passcodeFp)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令已变更或未配置，管理凭证已失效，请重新登录");
    }
  }
  if (extra.deviceId && isAdminDeviceRevokedCached(ctx.db, extra.deviceId)) throw new AppError(ERROR_CODES.FORBIDDEN, "设备管理凭证已吊销，请重新登录");
  return claims;
}
export async function requireAdminSession(ctx: Ctx, now: number): Promise<AdminTokenPayload> {
  const claims = requireAdmin(ctx, now), extra = parseAdminJwtExtraClaims(ctx.adminToken);
  if (extra.deviceId) await assertAdminDeviceSessionActive(ctx.db, extra.deviceId, now);
  return claims;
}
export interface AuditedAdminResult<T = unknown> { data: T; targetId?: string; summary: string }
type Adm = AdminTokenPayload;
export function auditedAdmin<R, Pay = P>(action: string, handler: (rc: RC, payload: Pay, admin: Adm) => Promise<AuditedAdminResult<R>>) {
  return async (rc: RC, payload: Pay): Promise<R> => {
    const admin = await requireAdminSession(rc.ctx, rc.now);
    const { data, targetId, summary } = await handler(rc, payload, admin);
    await recordAdminAudit(rc.ctx.db, { actorUserId: admin.sub, action, ...(targetId !== undefined ? { targetId } : {}), summary, nowUtcMs: rc.now });
    return data;
  };
}

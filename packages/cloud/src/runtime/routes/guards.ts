import crypto from "node:crypto";
import { AppError, COLLECTIONS, ERROR_CODES, type ReviewerAccountDoc, type UserDoc } from "@wxtz/shared";
import type { MiniProgramApp } from "../../kit/auth.ts";
import { optionalString } from "../../kit/parse.ts";
import { recordAdminAudit, verifyAdminJwt, verifyReviewerJwt, type AdminTokenPayload, type ReviewerTokenPayload } from "../adminJwt.ts";
import type { CloudRequestContext, RouteContext, RouteHandler } from "./types.ts";

const LOGIN_RATE_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 20;
const LOGIN_BUCKETS_MAX_KEYS = 2048;
const loginFailureBuckets = new Map<string, number[]>();

type LoginScope = "admin" | "reviewer";
const loginKey = (scope: LoginScope, id: string): string => `${scope}:${id.trim().toLowerCase() || "default"}`;

function pruneBucket(key: string, nowUtcMs: number): number[] {
  const list = loginFailureBuckets.get(key);
  if (!list?.length) return [];
  const recent = list.filter((ts) => ts > nowUtcMs - LOGIN_RATE_WINDOW_MS);
  if (recent.length === 0) loginFailureBuckets.delete(key);
  else if (recent.length !== list.length) loginFailureBuckets.set(key, recent);
  return recent;
}

export function constantTimePasscodeMatch(input: string, expected: string): boolean {
  const sha = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest();
  return crypto.timingSafeEqual(sha(input), sha(expected));
}

export function assertLoginNotRateLimited(ctx: CloudRequestContext, scope: LoginScope, id: string, nowUtcMs: number): void {
  if (ctx.invocationSource !== "internal" && pruneBucket(loginKey(scope, id), nowUtcMs).length >= LOGIN_MAX_FAILURES) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "登录失败次数过多，请 15 分钟后再试");
  }
}

export function recordLoginFailure(ctx: CloudRequestContext, scope: LoginScope, id: string, nowUtcMs: number): void {
  if (ctx.invocationSource === "internal") return;
  const key = loginKey(scope, id);
  const recent = pruneBucket(key, nowUtcMs);
  recent.push(nowUtcMs);
  if (!loginFailureBuckets.has(key) && loginFailureBuckets.size >= LOGIN_BUCKETS_MAX_KEYS) {
    const oldest = loginFailureBuckets.keys().next().value;
    if (oldest !== undefined) loginFailureBuckets.delete(oldest);
  }
  loginFailureBuckets.set(key, recent);
}

export const clearLoginFailures = (scope: LoginScope, id: string): void => { loginFailureBuckets.delete(loginKey(scope, id)); };

export function assertNotMiniProgramClient(ctx: CloudRequestContext): void {
  if (ctx.invocationSource === "mp_client" || Boolean(ctx.openid)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "内部回调与定时任务禁止小程序客户端直接调用");
  }
}

export function assertCronCaller(ctx: CloudRequestContext, nowUtcMs: number): void {
  assertNotMiniProgramClient(ctx);
  if (ctx.invocationSource === "timer" || ctx.invocationSource === "internal") return;
  if (ctx.invocationSource === "http_gateway" || process.env.NODE_ENV === "production") verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, nowUtcMs);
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

export function requireAdmin(ctx: CloudRequestContext, nowUtcMs: number): AdminTokenPayload {
  assertNotMiniProgramClient(ctx);
  return verifyAdminJwt(ctx.adminToken, ctx.adminJwtSecret, nowUtcMs);
}

export interface AuditedAdminResult<T = unknown> { data: T; targetId?: string; summary: string }

export function auditedAdmin<T>(
  action: string,
  handler: (rc: RouteContext, payload: Record<string, unknown>, admin: AdminTokenPayload) => Promise<AuditedAdminResult<T>>,
): RouteHandler {
  return async (rc, payload) => {
    const admin = requireAdmin(rc.ctx, rc.now);
    const { data, targetId, summary } = await handler(rc, payload, admin);
    await recordAdminAudit(rc.ctx.db, { actorUserId: admin.sub, action, ...(targetId !== undefined ? { targetId } : {}), summary, nowUtcMs: rc.now });
    return data;
  };
}

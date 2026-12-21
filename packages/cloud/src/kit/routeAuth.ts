import { AppError, COLLECTIONS, ERROR_CODES, asReviewerAccountId } from "@wxtz/shared";
import type { ReviewerAccountDoc, UserDoc } from "@wxtz/shared";
import type { MiniProgramApp } from "./auth.ts";
import type { DbAdapter } from "./db.ts";

const ADMIN_DEVICE_SESSION_PREFIX = "admin_device_session:";
const revokedAdminDevicesByDb = new WeakMap<object, Set<string>>();
type Db = DbAdapter;
export function markAdminDeviceRevoked(db: object, deviceId: string) {
  const set = revokedAdminDevicesByDb.get(db) ?? new Set<string>();
  set.add(deviceId);
  revokedAdminDevicesByDb.set(db, set);
}
export function isAdminDeviceRevokedCached(db: object, deviceId: string) {
  return Boolean(revokedAdminDevicesByDb.get(db)?.has(deviceId));
}
export function parseAdminJwtExtraClaims(token?: string): { deviceId?: string; passcodeFp?: string } {
  const parts = token?.split(".");
  if (!parts || parts.length !== 3 || !parts[1]) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const did = Reflect.get(parsed, "deviceId"), pfp = Reflect.get(parsed, "passcodeFp");
    return {
      ...(typeof did === "string" && did.trim() ? { deviceId: did.trim() } : {}),
      ...(typeof pfp === "string" && pfp.trim() ? { passcodeFp: pfp.trim() } : {}),
    };
  } catch (err) {
    console.warn("[routeAuth] failed to parse admin JWT extra claims:", err);
    return {};
  }
}
export async function findMiniProgramUser(db: Db, app: MiniProgramApp, openid: string): Promise<UserDoc> {
  const found = await db.findWhere(
    COLLECTIONS.USERS,
    app === "mp-buyer" ? { buyerOpenid: openid } : { weaverOpenid: openid },
    undefined,
    { limit: 1 },
  );
  if (!found[0]) throw new AppError(ERROR_CODES.PHONE_REQUIRED, "请先完成手机号绑定登录");
  return found[0];
}
export async function loadActiveReviewerForSession(db: Db, reviewerId: string, tv: number | undefined, openid?: string): Promise<{ reviewer: ReviewerAccountDoc; callerWeaverUserId?: string }> {
  const [reviewer, callerUsers] = await Promise.all([
    db.get(COLLECTIONS.REVIEWERS, asReviewerAccountId(reviewerId)),
    openid ? db.findWhere(COLLECTIONS.USERS, { weaverOpenid: openid }, undefined, { limit: 1 }) : undefined,
  ]);
  if (!reviewer || reviewer.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号无效或已停用");
  const liveVersion = reviewer.tokenVersion ?? 1;
  if ((tv !== undefined && tv !== liveVersion) || (tv === undefined && liveVersion > 1)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "登录状态已失效，请重新登录");
  }
  return { reviewer, callerWeaverUserId: callerUsers?.[0]?._id };
}
export async function assertAdminDeviceSessionActive(db: Db, deviceId: string, nowUtcMs: number) {
  const doc = await db.get(COLLECTIONS.CONFIG, `${ADMIN_DEVICE_SESSION_PREFIX}${deviceId}`);
  const val = doc?.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : undefined;
  const top = doc && typeof doc === "object" ? doc : undefined;
  const revoked = val ? Reflect.get(val, "revoked") : undefined;
  const topRevoked = top ? Reflect.get(top, "revoked") : undefined;
  const revokedAt = val ? Reflect.get(val, "revokedAt") : undefined;
  const topRevokedAt = top ? Reflect.get(top, "revokedAt") : undefined;
  const valExp = val ? Reflect.get(val, "expiresAt") : undefined;
  const topExp = top ? Reflect.get(top, "expiresAt") : undefined;
  const rawExp = valExp !== undefined ? valExp : topExp;
  const hasInvalidExp = rawExp !== undefined && !(typeof rawExp === "number" && Number.isFinite(rawExp));
  const expiresAt = typeof rawExp === "number" && Number.isFinite(rawExp) ? rawExp : undefined;
  if (
    !doc
    || (!val && expiresAt === undefined && topRevoked === undefined)
    || revoked === true
    || topRevoked === true
    || Boolean(revokedAt)
    || Boolean(topRevokedAt)
    || hasInvalidExp
    || (expiresAt !== undefined && expiresAt <= nowUtcMs)
  ) {
    markAdminDeviceRevoked(db, deviceId);
    throw new AppError(ERROR_CODES.FORBIDDEN, "设备管理凭证已吊销或已过期，请重新登录");
  }
}

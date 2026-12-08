import { COLLECTIONS, AppError, ERROR_CODES, type UserDoc, type UserRole } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import { newUserId } from "./ids.ts";

export type MiniProgramApp = "mp-buyer" | "mp-weaver";

export interface LoginInput {
  app: MiniProgramApp;
  openid: string;
  phone?: string;
  unionid?: string;
  nickname?: string;
  allowOpenidRebind?: boolean;
  allowUnionidRebind?: boolean;
  nowUtcMs?: number;
}

const CN_MOBILE_RE = /^1[3-9]\d{9}$/;

export function normalizeChinaMobilePhone(rawPhone: string): string {
  const cleaned = String(rawPhone ?? "").trim().replace(/^(\+?86)[-\s]*/, "").replace(/[\s-]+/g, "");
  if (!CN_MOBILE_RE.test(cleaned)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供有效的 11 位中国大陆手机号");
  }
  return cleaned;
}

async function findOneUserBy(db: DbAdapter, field: string, value: string): Promise<UserDoc | undefined> {
  return (await db.findWhere<UserDoc>(COLLECTIONS.USERS, { [field]: value }, undefined, { limit: 1 }))[0];
}

async function mergeExistingUserByPhone(
  db: DbAdapter,
  existing: UserDoc,
  input: LoginInput,
  openidField: "buyerOpenid" | "weaverOpenid",
  defaultRole: UserRole,
  now: number,
): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const legacyField = input.app === "mp-buyer" ? "legacyBuyerOpenids" : "legacyWeaverOpenids";
  let rejectedReason: string | null = null;
  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    existing._id,
    (cur) => {
      const unionidChanged = Boolean(cur.unionid && input.unionid && cur.unionid !== input.unionid);
      if (unionidChanged && input.allowUnionidRebind !== true) {
        rejectedReason = "该手机号已绑定其他微信主体账号，禁止覆盖";
        return false;
      }
      const alreadyBoundSameApp = Boolean(cur[openidField] && cur[openidField] !== input.openid);
      const sameUnionId = Boolean(cur.unionid && input.unionid && cur.unionid === input.unionid);
      if (alreadyBoundSameApp && input.allowOpenidRebind !== true && !sameUnionId) {
        rejectedReason = "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移";
        return false;
      }
      return true;
    },
    (cur) => {
      const prevOpenid = cur[openidField];
      const nextLegacyOpenids =
        prevOpenid && prevOpenid !== input.openid
          ? [...new Set([...(cur[legacyField] ?? []), prevOpenid])]
          : cur[legacyField];
      const nextLegacyUnionids =
        cur.unionid && input.unionid && cur.unionid !== input.unionid
          ? [...new Set([...(cur.legacyUnionids ?? []), cur.unionid])]
          : cur.legacyUnionids;
      const resolvedUnionid = input.unionid ?? cur.unionid;
      return {
        ...cur,
        [openidField]: input.openid,
        ...(nextLegacyOpenids ? { [legacyField]: nextLegacyOpenids } : {}),
        ...(resolvedUnionid !== undefined ? { unionid: resolvedUnionid } : {}),
        ...(nextLegacyUnionids ? { legacyUnionids: nextLegacyUnionids } : {}),
        roles: cur.roles.includes(defaultRole) ? cur.roles : [...cur.roles, defaultRole],
        verifyLevel: cur.verifyLevel === "none" ? "phone" : cur.verifyLevel,
        updatedAt: now,
      };
    },
  );
  if (!upd.updated || !upd.doc) {
    throw new AppError(ERROR_CODES.FORBIDDEN, rejectedReason ?? "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移");
  }
  return { user: upd.doc, created: false, mergedByPhone: true };
}

/**
 * Cross-mini-program unified identity login & entity-migration healer (docs/07 §2.1).
 * `_id` is ALWAYS internal `usr_<id>`, NEVER `openid`.
 */
export async function loginOrMergeUser(
  db: DbAdapter,
  input: LoginInput,
): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const now = input.nowUtcMs ?? Date.now();
  const openidField = input.app === "mp-buyer" ? "buyerOpenid" : "weaverOpenid";
  const defaultRole: UserRole = input.app === "mp-buyer" ? "buyer" : "weaver";

  const byOpenid = await findOneUserBy(db, openidField, input.openid);
  if (byOpenid) {
    if (input.unionid && !byOpenid.unionid) {
      const upd = await db.atomicUpdate<UserDoc>(
        COLLECTIONS.USERS,
        byOpenid._id,
        (cur) => !cur.unionid,
        (cur) => ({ ...cur, unionid: input.unionid, updatedAt: now }),
      );
      return { user: upd.doc ?? byOpenid, created: false, mergedByPhone: false };
    }
    return { user: byOpenid, created: false, mergedByPhone: false };
  }

  const rawPhone = input.phone?.trim();
  if (!rawPhone) {
    throw new AppError(ERROR_CODES.PHONE_REQUIRED, "Phone authorization is required to bind or create unified account");
  }
  const normalizedPhone = normalizeChinaMobilePhone(rawPhone);

  const byPhone = await findOneUserBy(db, "phone", normalizedPhone);
  if (byPhone) return mergeExistingUserByPhone(db, byPhone, input, openidField, defaultRole, now);

  const created: UserDoc = {
    _id: newUserId(),
    [openidField]: input.openid,
    ...(input.unionid !== undefined ? { unionid: input.unionid } : {}),
    phone: normalizedPhone,
    ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
    roles: [defaultRole],
    tags: [],
    verifyLevel: "phone",
    funnelStage: "none",
    acceptingOrders: false,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 0,
    speedFactor: 1.0,
    stockQuota: {},
    creditScore: 100,
    consecutiveTimeouts: 0,
    createdAt: now,
    updatedAt: now,
  };
  if ((await db.insert(COLLECTIONS.USERS, created)).inserted) {
    return { user: created, created: true, mergedByPhone: false };
  }
  const racedByOpenid = await findOneUserBy(db, openidField, input.openid);
  if (racedByOpenid) return { user: racedByOpenid, created: false, mergedByPhone: false };
  const racedByPhone = await findOneUserBy(db, "phone", normalizedPhone);
  if (racedByPhone) return mergeExistingUserByPhone(db, racedByPhone, input, openidField, defaultRole, now);
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "账号注册并发冲突，请重试");
}

export function assertNotSelfOrder(buyerUserId: string | undefined, candidateWeaverId: string): void {
  if (buyerUserId && buyerUserId === candidateWeaverId) {
    throw new AppError(
      ERROR_CODES.SELF_ORDER_FORBIDDEN,
      `Weaver ${candidateWeaverId} cannot be assigned their own buyer order`,
    );
  }
}

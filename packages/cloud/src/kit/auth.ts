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

/**
 * Cross-mini-program unified identity login & entity-migration healer (docs/07 §2.1).
 * `_id` is ALWAYS internal `usr_<id>`, NEVER `openid`.
 * Resolution order:
 *  1. Match by `buyerOpenid` or `weaverOpenid`;
 *  2. If not found, match by unique `phone` and attach the new openid (seamless cross-MP & company migration);
 *  3. If brand new, require `phone` and create internal `usr_<id>`.
 */
export async function loginOrMergeUser(
  db: DbAdapter,
  input: LoginInput,
): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const now = input.nowUtcMs ?? Date.now();
  const openidField = input.app === "mp-buyer" ? "buyerOpenid" : "weaverOpenid";
  const defaultRole: UserRole = input.app === "mp-buyer" ? "buyer" : "weaver";

  // 1. Lookup by current app's openid
  const byOpenid = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { [openidField]: input.openid }, undefined, {
    limit: 1,
  });
  if (byOpenid[0]) {
    const existing = byOpenid[0];
    if (input.unionid && !existing.unionid) {
      const upd = await db.atomicUpdate<UserDoc>(
        COLLECTIONS.USERS,
        existing._id,
        (cur) => !cur.unionid,
        (cur) => ({ ...cur, unionid: input.unionid, updatedAt: now }),
      );
      return { user: upd.doc ?? existing, created: false, mergedByPhone: false };
    }
    return { user: existing, created: false, mergedByPhone: false };
  }

  // 2. Lookup by unique phone (handles cross-mini-program linking AND future 个体户->有限公司 openid reset!)
  const normalizedPhone = input.phone?.trim();
  if (!normalizedPhone) {
    throw new AppError(
      ERROR_CODES.PHONE_REQUIRED,
      "Phone authorization is required to bind or create unified account",
    );
  }

  const byPhone = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { phone: normalizedPhone }, undefined, { limit: 1 });
  if (byPhone[0]) {
    const existing = byPhone[0];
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
        const sameUnionIdVerified = Boolean(cur.unionid && input.unionid && cur.unionid === input.unionid);
        if (alreadyBoundSameApp && input.allowOpenidRebind === false && !sameUnionIdVerified) {
          rejectedReason = "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移";
          return false;
        }
        return true;
      },
      (cur) => {
        const unionidChanged = Boolean(cur.unionid && input.unionid && cur.unionid !== input.unionid);
        const alreadyBoundSameApp = Boolean(cur[openidField] && cur[openidField] !== input.openid);
        const prevOpenid = cur[openidField];
        const nextLegacyOpenids =
          alreadyBoundSameApp && prevOpenid
            ? Array.from(new Set([...(cur[legacyField] ?? []), prevOpenid]))
            : cur[legacyField];
        const nextLegacyUnionids =
          unionidChanged && cur.unionid
            ? Array.from(new Set([...(cur.legacyUnionids ?? []), cur.unionid]))
            : cur.legacyUnionids;
        const nextRoles: UserRole[] = cur.roles.includes(defaultRole)
          ? cur.roles
          : [...cur.roles, defaultRole];
        const resolvedUnionid = input.unionid ?? cur.unionid;
        return {
          ...cur,
          [openidField]: input.openid,
          ...(nextLegacyOpenids ? { [legacyField]: nextLegacyOpenids } : {}),
          ...(resolvedUnionid !== undefined ? { unionid: resolvedUnionid } : {}),
          ...(nextLegacyUnionids ? { legacyUnionids: nextLegacyUnionids } : {}),
          roles: nextRoles,
          verifyLevel: cur.verifyLevel === "none" ? "phone" : cur.verifyLevel,
          updatedAt: now,
        };
      },
    );
    if (!upd.updated || !upd.doc) {
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        rejectedReason ?? "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移",
      );
    }
    return { user: upd.doc, created: false, mergedByPhone: true };
  }

  // 3. Brand new user with internal usr_<id>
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
  const ins = await db.insert(COLLECTIONS.USERS, created);
  if (!ins.inserted) {
    // Concurrent signup race on unique openid/phone index: re-fetch the persisted canonical user
    const racedByOpenid = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { [openidField]: input.openid }, undefined, {
      limit: 1,
    });
    if (racedByOpenid[0]) {
      return { user: racedByOpenid[0], created: false, mergedByPhone: false };
    }
    const racedByPhone = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { phone: normalizedPhone }, undefined, {
      limit: 1,
    });
    if (racedByPhone[0]) {
      return { user: racedByPhone[0], created: false, mergedByPhone: false };
    }
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "账号注册并发冲突，请重试");
  }
  return { user: created, created: true, mergedByPhone: false };
}

/**
 * Hard anti-self-order check (docs/07 §2.2).
 */
export function assertNotSelfOrder(buyerUserId: string | undefined, candidateWeaverId: string): void {
  if (buyerUserId && buyerUserId === candidateWeaverId) {
    throw new AppError(
      ERROR_CODES.SELF_ORDER_FORBIDDEN,
      `Weaver ${candidateWeaverId} cannot be assigned their own buyer order`,
    );
  }
}

import crypto from "node:crypto";
import { COLLECTIONS, AppError, ERROR_CODES, normalizeProvinceBase, type AddressDoc, type DouyinOrderCsvRow, type UserDoc, type UserRole } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import { newUserId } from "./ids.ts";

export type MiniProgramApp = "mp-buyer" | "mp-weaver";
export interface LoginInput {
  app: MiniProgramApp; openid: string; phone?: string; unionid?: string; nickname?: string;
  allowOpenidRebind?: boolean; allowUnionidRebind?: boolean; nowUtcMs?: number;
}
const CN_MOBILE_RE = /^1[3-9]\d{9}$/;
export function normalizeChinaMobilePhone(rawPhone: string): string {
  const cleaned = String(rawPhone ?? "").trim().replace(/^(\+?86)[-\s]*/, "").replace(/[\s-]+/g, "");
  if (!CN_MOBILE_RE.test(cleaned)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供有效的 11 位中国大陆手机号");
  return cleaned;
}
const findOneUserBy = async (db: DbAdapter, field: string, value: string): Promise<UserDoc | undefined> =>
  (await db.findWhere<UserDoc>(COLLECTIONS.USERS, { [field]: value }, undefined, { limit: 1 }))[0];
async function mergeExistingUserByPhone(
  db: DbAdapter, existing: UserDoc, input: LoginInput, openidField: "buyerOpenid" | "weaverOpenid", defaultRole: UserRole, now: number,
): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const legacyField = input.app === "mp-buyer" ? "legacyBuyerOpenids" : "legacyWeaverOpenids";
  let rejectedReason: string | null = null;
  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    existing._id,
    (cur) => {
      if (cur.unionid && input.unionid && cur.unionid !== input.unionid && input.allowUnionidRebind !== true) {
        rejectedReason = "该手机号已绑定其他微信主体账号，禁止覆盖";
        return false;
      }
      const sameUnion = Boolean(cur.unionid && input.unionid && cur.unionid === input.unionid);
      if (cur[openidField] && cur[openidField] !== input.openid && input.allowOpenidRebind !== true && !sameUnion) {
        rejectedReason = "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移";
        return false;
      }
      return true;
    },
    (cur) => {
      const prevOpenid = cur[openidField];
      const nextLegacyOpenids = prevOpenid && prevOpenid !== input.openid ? [...new Set([...(cur[legacyField] ?? []), prevOpenid])] : cur[legacyField];
      const nextLegacyUnionids = cur.unionid && input.unionid && cur.unionid !== input.unionid ? [...new Set([...(cur.legacyUnionids ?? []), cur.unionid])] : cur.legacyUnionids;
      const resolvedUnionid = input.unionid ?? cur.unionid;
      return {
        ...cur, [openidField]: input.openid,
        ...(nextLegacyOpenids ? { [legacyField]: nextLegacyOpenids } : {}),
        ...(resolvedUnionid !== undefined ? { unionid: resolvedUnionid } : {}),
        ...(nextLegacyUnionids ? { legacyUnionids: nextLegacyUnionids } : {}),
        roles: cur.roles.includes(defaultRole) ? cur.roles : [...cur.roles, defaultRole],
        verifyLevel: cur.verifyLevel === "none" ? "phone" : cur.verifyLevel, updatedAt: now,
      };
    },
  );
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.FORBIDDEN, rejectedReason ?? "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移");
  return { user: upd.doc, created: false, mergedByPhone: true };
}
export async function loginOrMergeUser(db: DbAdapter, input: LoginInput): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const now = input.nowUtcMs ?? Date.now();
  const openidField = input.app === "mp-buyer" ? "buyerOpenid" : "weaverOpenid";
  const defaultRole: UserRole = input.app === "mp-buyer" ? "buyer" : "weaver";
  const byOpenid = await findOneUserBy(db, openidField, input.openid);
  if (byOpenid) {
    if (input.unionid && !byOpenid.unionid) {
      const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, byOpenid._id, (c) => !c.unionid, (c) => ({ ...c, unionid: input.unionid, updatedAt: now }));
      return { user: upd.doc ?? byOpenid, created: false, mergedByPhone: false };
    }
    return { user: byOpenid, created: false, mergedByPhone: false };
  }
  const rawPhone = input.phone?.trim();
  if (!rawPhone) throw new AppError(ERROR_CODES.PHONE_REQUIRED, "Phone authorization is required to bind or create unified account");
  const normalizedPhone = normalizeChinaMobilePhone(rawPhone);
  const byPhone = await findOneUserBy(db, "phone", normalizedPhone);
  if (byPhone) return mergeExistingUserByPhone(db, byPhone, input, openidField, defaultRole, now);
  const created: UserDoc = {
    _id: newUserId(), [openidField]: input.openid, ...(input.unionid !== undefined ? { unionid: input.unionid } : {}),
    phone: normalizedPhone, ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
    roles: [defaultRole], tags: [], verifyLevel: "phone", funnelStage: "none",
    acceptingOrders: false, acceptsTrial: false, restDays: [], dailyCapacityMin: 0, speedFactor: 1.0,
    stockQuota: {}, creditScore: 100, consecutiveTimeouts: 0, createdAt: now, updatedAt: now,
  };
  if ((await db.insert(COLLECTIONS.USERS, created)).inserted) return { user: created, created: true, mergedByPhone: false };
  const racedByOpenid = await findOneUserBy(db, openidField, input.openid);
  if (racedByOpenid) return { user: racedByOpenid, created: false, mergedByPhone: false };
  const racedByPhone = await findOneUserBy(db, "phone", normalizedPhone);
  if (racedByPhone) return mergeExistingUserByPhone(db, racedByPhone, input, openidField, defaultRole, now);
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "账号注册并发冲突，请重试");
}
const getAntiSelfSalt = (): string => process.env.WXTZ_ANTI_SELF_SALT?.trim() || "wxtz:anti-self:v1";
const hashAntiSelfToken = (kind: string, value: string): string =>
  `as1_${kind}_${crypto.createHash("sha256").update(`${getAntiSelfSalt()}|${kind}|${value}`).digest("hex").slice(0, 24)}`;
function parsePhoneFeatures(raw?: string): { full?: string; prefix3?: string; suffix4?: string } {
  const s = String(raw ?? "").trim().replace(/^(\+?86)[-\s]*/, "").replace(/[\s-]+/g, "");
  if (!s) return {};
  if (CN_MOBILE_RE.test(s)) return { full: s, prefix3: s.slice(0, 3), suffix4: s.slice(-4) };
  const p3 = /^(1[3-9]\d)/.exec(s)?.[1];
  const s4 = !/\*$/.test(s) && !/^000\*{4}/.test(s) ? /(\d{4})$/.exec(s)?.[1] : undefined;
  return { ...(p3 ? { prefix3: p3 } : {}), ...(s4 ? { suffix4: s4 } : {}) };
}
const normalizeCityPart = (raw?: string): string => String(raw ?? "").trim().replace(/(?:市|地区|盟|自治州)$/u, "").toLowerCase();
const normalizeDistrictPart = (raw?: string): string => String(raw ?? "").trim().replace(/(?:区|县|市)$/u, "").toLowerCase();
function normalizeStreetDoor(raw?: string): string {
  const half = String(raw ?? "").replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  return half
    .toLowerCase()
    .replace(/[\s\-_.,，。、#（）()/\\]+/g, "")
    .replace(/(?:幢|号楼|号栋|楼)/gu, "栋")
    .replace(/(?:号室|室|户)$/u, "室");
}
function extractSurname(raw?: string): string {
  const clean = String(raw ?? "").trim().replace(/^\*+/, "");
  if (!clean) return "";
  const cjk = /^([\u4e00-\u9fff])/u.exec(clean);
  if (cjk?.[1]) return cjk[1];
  const word = /^([a-z]{2,16})/i.exec(clean);
  return word?.[1] ? word[1].toLowerCase() : "";
}
function collectAntiSelfTokens(input: {
  phones?: readonly (string | undefined)[];
  names?: readonly (string | undefined)[];
  addresses?: readonly { province?: string; city?: string; district?: string; detail?: string }[];
}): string[] {
  const tokens = new Set<string>();
  const phoneFeats = (input.phones ?? []).map(parsePhoneFeatures).filter((f) => f.full || f.prefix3 || f.suffix4);
  const surnames = [...new Set((input.names ?? []).map(extractSurname).filter(Boolean))];
  const locs: Array<{ prov: string; city: string; dist: string; street: string }> = [];
  for (const a of input.addresses ?? []) {
    const prov = normalizeProvinceBase(a.province ?? ""), city = normalizeCityPart(a.city), dist = normalizeDistrictPart(a.district), street = normalizeStreetDoor(a.detail);
    if (prov || city || street) locs.push({ prov, city, dist, street });
  }
  for (const f of phoneFeats) {
    if (f.full) tokens.add(hashAntiSelfToken("pf", f.full));
    if (f.prefix3 && f.suffix4) {
      for (const sn of surnames) tokens.add(hashAntiSelfToken("sm", `${sn}|${f.prefix3}|${f.suffix4}`));
    }
  }
  for (const loc of locs) {
    if (loc.prov && loc.city && loc.street.length >= 4) {
      if (loc.dist) tokens.add(hashAntiSelfToken("ad", `${loc.prov}|${loc.city}|${loc.dist}|${loc.street}`));
      if (loc.street.length >= 6) tokens.add(hashAntiSelfToken("ac", `${loc.prov}|${loc.city}|${loc.street}`));
    }
    if (loc.prov && loc.city) {
      for (const f of phoneFeats) {
        if (f.prefix3 && f.suffix4) tokens.add(hashAntiSelfToken("lm", `${loc.prov}|${loc.city}|${f.prefix3}|${f.suffix4}`));
        if (f.suffix4) for (const sn of surnames) tokens.add(hashAntiSelfToken("ls4", `${loc.prov}|${loc.city}|${sn}|${f.suffix4}`));
      }
    }
  }
  return [...tokens];
}
export function buildBuyerAntiSelfTokens(params: {
  buyerPhone?: string;
  address?: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail"> | null;
}): string[] {
  return collectAntiSelfTokens({
    phones: [params.buyerPhone, params.address?.contactPhone],
    names: [params.address?.contactName],
    addresses: params.address ? [params.address] : [],
  });
}
export function buildDouyinBuyerAntiSelfTokens(
  row: Pick<DouyinOrderCsvRow, "province" | "city" | "maskedName" | "maskedPhone"> & { district?: string; detail?: string },
): string[] {
  return collectAntiSelfTokens({
    phones: [row.maskedPhone],
    names: [row.maskedName],
    addresses: [{ province: row.province, city: row.city, district: row.district, detail: row.detail }],
  });
}
export function buildWeaverAntiSelfTokens(
  weaver: Pick<UserDoc, "phone" | "realName" | "cityQuotaKey">,
  addresses: readonly Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">[] = [],
): ReadonlySet<string> {
  const [quotaProv, quotaCity] = String(weaver.cityQuotaKey ?? "").split("-");
  const extraLocs = quotaProv && quotaCity ? [{ province: quotaProv, city: quotaCity }] : [];
  return new Set(collectAntiSelfTokens({
    phones: [weaver.phone, ...addresses.map((a) => a.contactPhone)],
    names: [weaver.realName, ...addresses.map((a) => a.contactName)],
    addresses: [...addresses, ...extraLocs],
  }));
}
export function hasAntiSelfTokenOverlap(
  weaverTokens: ReadonlySet<string> | readonly string[] | undefined,
  buyerTokens: readonly string[] | undefined,
): boolean {
  if (!weaverTokens || !buyerTokens?.length) return false;
  if (!Array.isArray(weaverTokens)) {
    const tokenSet = weaverTokens as ReadonlySet<string>;
    if (tokenSet.size === 0) return false;
    return buyerTokens.some((t) => tokenSet.has(t));
  }
  if (weaverTokens.length === 0) return false;
  const set = new Set<string>(weaverTokens);
  return buyerTokens.some((t) => set.has(t));
}
export function assertNotSelfOrder(
  buyerUserId: string | undefined,
  candidateWeaverId: string,
  buyerAntiSelfTokens?: readonly string[],
  weaverAntiSelfTokens?: ReadonlySet<string> | readonly string[],
): void {
  if ((buyerUserId && buyerUserId === candidateWeaverId) || hasAntiSelfTokenOverlap(weaverAntiSelfTokens, buyerAntiSelfTokens)) {
    throw new AppError(ERROR_CODES.SELF_ORDER_FORBIDDEN, `Weaver ${candidateWeaverId} cannot be assigned their own or relative buyer order`);
  }
}
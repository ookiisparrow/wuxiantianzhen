import crypto from "node:crypto";
import {
  COLLECTIONS, CST_OFFSET_MS, AppError, ERROR_CODES, formatWeaverShortCode, isValidWeaverShortCode,
  nextNonFourShortSeq, normalizeProvinceBase, type AddressDoc, type DouyinOrderCsvRow, type ProvinceShortCode,
  type SystemConfigDoc, type UserDoc, type UserId, type UserRole,
} from "@wxtz/shared";
import { readConfigValue, releaseUniqueKeyTx, reserveUniqueKeyTx, type UniqueKeyPrefix } from "./config.ts";
import type { DbAdapter, DbReadWrite, TxDbAdapter } from "./db.ts";
import { newUserId } from "./ids.ts";

export type MiniProgramApp = "mp-buyer" | "mp-weaver";
export interface LoginInput {
  app: MiniProgramApp; openid: string; phone?: string; unionid?: string; nickname?: string;
  allowOpenidRebind?: boolean; allowUnionidRebind?: boolean; nowUtcMs?: number;
}
export type UserFieldPatch = Partial<Omit<UserDoc, "_id" | "createdAt">>;
const CN_MOBILE_RE = /^1[3-9]\d{9}$/;
const WEAVER_NO_RETRY_ERR = "WXTZ_WEAVER_NO_COLLISION_RETRY";
const normNo = (raw?: string) => String(raw ?? "").trim().toUpperCase();
const resKeyOf = (code: string) => `weaverNo_${code}`;
const resOwnerOf = (doc: SystemConfigDoc | null) => readConfigValue<string | undefined>(doc, "ownerUserId", undefined);
const lastSeqOf = (doc: SystemConfigDoc | null) => readConfigValue<number>(doc, "lastSeq", 100);
const occupiedNoErr = (code: string) => new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${code} 已被占用`);
const immutableNoErr = (cur: string, req: string) => new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `织女短码一经分配不可变更（当前：${cur}，请求：${req}）`);
const seqExhaustedErr = (provCode: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, `省份 ${provCode} 年度织女短编号序列已耗尽（超过 999），请联系研发扩容`);
const stripPhone = (raw?: string): string => String(raw ?? "").trim().replace(/^(\+?86)[-\s]*/, "").replace(/[\s-]+/g, "");
export function normalizeChinaMobilePhone(rawPhone: string): string {
  const cleaned = stripPhone(rawPhone);
  if (!CN_MOBILE_RE.test(cleaned)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供有效的 11 位中国大陆手机号");
  return cleaned;
}
export function buildNewUserDoc(fields: Pick<UserDoc, "_id" | "phone"> & Partial<UserDoc>, nowUtcMs: number): UserDoc {
  return {
    roles: [], tags: [], verifyLevel: "phone", funnelStage: "none", acceptingOrders: false, acceptsTrial: false,
    restDays: [], dailyCapacityMin: 0, speedFactor: 1.0, stockQuota: {}, creditScore: 100, consecutiveTimeouts: 0,
    createdAt: nowUtcMs, updatedAt: nowUtcMs, ...fields,
  };
}
export function patchUserFieldsAtomic(
  db: DbReadWrite, userId: UserId, patch: (cur: UserDoc) => UserFieldPatch | null,
  opts?: { guard?: (cur: UserDoc) => boolean; nowUtcMs?: number },
): Promise<{ updated: boolean; doc: UserDoc | null }> {
  return db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, userId, opts?.guard ?? (() => true), (cur) => {
    const delta = patch(cur);
    if (!delta) return cur;
    const curNo = normNo(cur.weaverNo), reqNo = normNo(delta.weaverNo);
    if ("weaverNo" in delta && curNo && reqNo !== curNo) throw immutableNoErr(curNo, reqNo);
    const updatedAt = Math.max(cur.updatedAt, delta.updatedAt ?? opts?.nowUtcMs ?? cur.updatedAt);
    return { ...cur, ...delta, updatedAt };
  });
}
async function probeNextWeaverNo(db: DbAdapter, userId: UserId, provCode: ProvinceShortCode, yearTwo: number, seqKey: string, minSeq: number): Promise<{ weaverNo: string; seq: number }> {
  let seq = nextNonFourShortSeq(Math.max(minSeq, lastSeqOf(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, seqKey)) + 1));
  while (seq <= 999) {
    let formatted: string;
    try { formatted = formatWeaverShortCode(provCode, yearTwo, seq); } catch { throw seqExhaustedErr(provCode); }
    const [resDoc, userHit] = await Promise.all([
      db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, resKeyOf(formatted)),
      db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo: formatted }, undefined, { limit: 1 }),
    ]);
    if (!(resDoc !== null && resOwnerOf(resDoc) !== userId) && !(userHit[0] && userHit[0]._id !== userId)) return { weaverNo: formatted, seq };
    seq = nextNonFourShortSeq(seq + 1);
  }
  throw seqExhaustedErr(provCode);
}
async function reserveWeaverNoTx(tx: TxDbAdapter, p: { userId: UserId; weaverNo: string; isFixed: boolean; seqKey?: string; allocatedSeq?: number; nowUtcMs: number }): Promise<void> {
  const failOccupied = (): never => { if (p.isFixed) throw occupiedNoErr(p.weaverNo); throw new Error(WEAVER_NO_RETRY_ERR); };
  const resKey = resKeyOf(p.weaverNo), existingRes = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, resKey);
  if (existingRes) {
    if (resOwnerOf(existingRes) !== p.userId) failOccupied();
  } else if (!(await tx.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: resKey, ownerUserId: p.userId, weaverNo: p.weaverNo, value: { ownerUserId: p.userId, weaverNo: p.weaverNo }, updatedAt: p.nowUtcMs })).inserted) {
    failOccupied();
  }
  if (p.allocatedSeq !== undefined && p.seqKey) {
    const txSeqDoc = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, p.seqKey), txLastSeq = lastSeqOf(txSeqDoc);
    if (txLastSeq >= p.allocatedSeq) throw new Error(WEAVER_NO_RETRY_ERR);
    const nextSeqDoc: SystemConfigDoc = { _id: p.seqKey, lastSeq: p.allocatedSeq, value: { lastSeq: p.allocatedSeq }, updatedAt: p.nowUtcMs };
    const ok = txSeqDoc
      ? (await tx.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, p.seqKey, (c) => lastSeqOf(c) === txLastSeq, () => nextSeqDoc)).updated
      : (await tx.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, nextSeqDoc)).inserted;
    if (!ok) throw new Error(WEAVER_NO_RETRY_ERR);
  }
}
export interface AllocateWeaverShortCodeInput {
  userId: UserId; existingWeaverNo?: string; explicitWeaverNo?: string;
  provinceCode?: ProvinceShortCode; enforceProvincePrefix?: boolean; retryOnUserConflict?: boolean; nowUtcMs: number;
}
export async function withAllocatedWeaverShortCodeTx<T>(
  db: DbAdapter, params: AllocateWeaverShortCodeInput, runTx: (tx: TxDbAdapter, weaverNo: string, liveUser: UserDoc | null) => Promise<T>,
): Promise<T> {
  const explicitNo = normNo(params.explicitWeaverNo), knownNo = normNo(params.existingWeaverNo);
  if (knownNo && explicitNo && explicitNo !== knownNo) throw immutableNoErr(knownNo, explicitNo);
  if (explicitNo) {
    if (!isValidWeaverShortCode(explicitNo)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `织女短码格式非法（须为 7 位省码且末尾 3 位序号 101-999 避开数字 4，如 ${params.provinceCode ?? "ZJ"}26101）：${explicitNo}`);
    if (params.enforceProvincePrefix && params.provinceCode && !explicitNo.startsWith(params.provinceCode)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `织女短码省码前缀 (${explicitNo.slice(0, 2)}) 与该织女所属省份 (${params.provinceCode}) 不一致`);
    if (explicitNo !== knownNo && (await db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo: explicitNo }, undefined, { limit: 2 })).some((u) => u._id !== params.userId)) throw occupiedNoErr(explicitNo);
  }
  const fixedNo = knownNo || explicitNo;
  if (!fixedNo && !params.provinceCode) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未提供织女短码或自动发号省份代码");
  const yearTwo = new Date(params.nowUtcMs + CST_OFFSET_MS).getUTCFullYear() % 100;
  const seqKey = params.provinceCode ? `weaverSeq_${params.provinceCode}${String(Math.abs(Math.trunc(yearTwo)) % 100).padStart(2, "0")}` : undefined;
  const maxAttempts = fixedNo ? (params.retryOnUserConflict ? 4 : 1) : 64;
  let minSeq = 101;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const allocated = fixedNo ? undefined : await probeNextWeaverNo(db, params.userId, params.provinceCode!, yearTwo, seqKey!, minSeq);
    const candidateNo = fixedNo || allocated!.weaverNo, allocatedSeq = allocated?.seq;
    let usedLiveNo = false;
    try {
      return await db.transaction(async (tx) => {
        const liveUser = await tx.get<UserDoc>(COLLECTIONS.USERS, params.userId), liveNo = normNo(liveUser?.weaverNo);
        if (liveNo && explicitNo && explicitNo !== liveNo) throw immutableNoErr(liveNo, explicitNo);
        usedLiveNo = Boolean(liveNo);
        const resolvedNo = liveNo || candidateNo;
        await reserveWeaverNoTx(tx, { userId: params.userId, weaverNo: resolvedNo, isFixed: Boolean(liveNo || fixedNo), seqKey: liveNo ? undefined : seqKey, allocatedSeq: liveNo ? undefined : allocatedSeq, nowUtcMs: params.nowUtcMs });
        return runTx(tx, resolvedNo, liveUser);
      });
    } catch (err: unknown) {
      const isCas = err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT;
      const errCol = isCas ? (err.details as { col?: string } | undefined)?.col : undefined;
      if (errCol === COLLECTIONS.RECRUIT_FUNNEL) throw err;
      const resDoc = isCas && (fixedNo || errCol === undefined || errCol === COLLECTIONS.CONFIG) ? await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, resKeyOf(candidateNo)) : null;
      const ownedByOther = Boolean(resDoc && resOwnerOf(resDoc) !== params.userId);
      if (!fixedNo && !usedLiveNo && allocatedSeq !== undefined && seqKey && (
        (err instanceof Error && err.message === WEAVER_NO_RETRY_ERR)
        || (isCas && (errCol === COLLECTIONS.CONFIG || (errCol === undefined && (ownedByOther || (!resDoc && lastSeqOf(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, seqKey)) >= allocatedSeq)))))
      )) { minSeq = nextNonFourShortSeq(allocatedSeq + 1); continue; }
      if (fixedNo && ownedByOther) throw occupiedNoErr(candidateNo);
      if (params.retryOnUserConflict && attempt + 1 < maxAttempts && isCas && (errCol === undefined || errCol === COLLECTIONS.USERS || (errCol === COLLECTIONS.CONFIG && !ownedByOther))) continue;
      throw err;
    }
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "织女编号并发分配冲突次数过多，请稍后重试");
}
const findOneUserBy = async (db: DbAdapter, field: string, value: string): Promise<UserDoc | undefined> =>
  (await db.findWhere<UserDoc>(COLLECTIONS.USERS, { [field]: value }, undefined, { limit: 1 }))[0];
const OPENID_OCCUPIED_MSG = "该微信账号已绑定其他手机号，请使用原账号登录";
const USER_INSERT_CONFLICT_ERR = "WXTZ_USER_INSERT_CONFLICT";
async function mergeExistingUserByPhone(
  db: DbAdapter, existing: UserDoc, input: LoginInput, openidField: "buyerOpenid" | "weaverOpenid", openidPrefix: UniqueKeyPrefix, defaultRole: UserRole, now: number,
): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const legacyField = input.app === "mp-buyer" ? "legacyBuyerOpenids" : "legacyWeaverOpenids";
  let rejectedReason = "该手机号已绑定其他微信账号，请使用原账号或联系运营迁移";
  const user = await db.transaction(async (tx) => {
    let prevOpenid: string | undefined;
    const upd = await patchUserFieldsAtomic(tx, existing._id, (cur) => {
      prevOpenid = cur[openidField];
      const prevTrimmed = prevOpenid?.trim() ?? "";
      const nextLegacyOpenids = prevTrimmed && prevTrimmed !== input.openid ? [...new Set([...(cur[legacyField] ?? []), prevTrimmed])] : cur[legacyField];
      const nextLegacyUnionids = cur.unionid && input.unionid && cur.unionid !== input.unionid ? [...new Set([...(cur.legacyUnionids ?? []), cur.unionid])] : cur.legacyUnionids;
      const resolvedUnionid = input.unionid ?? cur.unionid;
      return {
        [openidField]: input.openid,
        ...(nextLegacyOpenids ? { [legacyField]: nextLegacyOpenids } : {}),
        ...(resolvedUnionid !== undefined ? { unionid: resolvedUnionid } : {}),
        ...(nextLegacyUnionids ? { legacyUnionids: nextLegacyUnionids } : {}),
        roles: cur.roles.includes(defaultRole) ? cur.roles : [...cur.roles, defaultRole],
        verifyLevel: cur.verifyLevel === "none" ? "phone" : cur.verifyLevel,
      };
    }, {
      nowUtcMs: now,
      guard: (cur) => {
        if (cur.unionid && input.unionid && cur.unionid !== input.unionid && input.allowUnionidRebind !== true) {
          rejectedReason = "该手机号已绑定其他微信主体账号，禁止覆盖";
          return false;
        }
        const sameUnion = Boolean(cur.unionid && input.unionid && cur.unionid === input.unionid);
        return !(cur[openidField] && cur[openidField] !== input.openid && input.allowOpenidRebind !== true && !sameUnion);
      },
    });
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.FORBIDDEN, rejectedReason);
    await reserveUniqueKeyTx(tx, openidPrefix, input.openid, upd.doc._id, { conflictMessage: OPENID_OCCUPIED_MSG, nowUtcMs: now });
    const prevTrimmed = prevOpenid?.trim() ?? "";
    if (prevTrimmed && prevTrimmed !== input.openid) await releaseUniqueKeyTx(tx, openidPrefix, prevTrimmed, upd.doc._id);
    return upd.doc;
  });
  return { user, created: false, mergedByPhone: true };
}
export async function loginOrMergeUser(db: DbAdapter, input: LoginInput): Promise<{ user: UserDoc; created: boolean; mergedByPhone: boolean }> {
  const now = input.nowUtcMs ?? Date.now();
  const cleanOpenid = input.openid.trim();
  if (!cleanOpenid) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "openid 不能为空");
  const normInput: LoginInput = cleanOpenid === input.openid ? input : { ...input, openid: cleanOpenid };
  const openidField = normInput.app === "mp-buyer" ? "buyerOpenid" : "weaverOpenid";
  const openidPrefix: UniqueKeyPrefix = normInput.app === "mp-buyer" ? "buyerOpenid_" : "weaverOpenid_";
  const defaultRole: UserRole = normInput.app === "mp-buyer" ? "buyer" : "weaver";
  const rawPhone = normInput.phone?.trim();
  const byOpenid = await findOneUserBy(db, openidField, cleanOpenid);
  if (byOpenid) {
    if (rawPhone) {
      const cleaned = stripPhone(rawPhone);
      if (CN_MOBILE_RE.test(cleaned) && cleaned !== byOpenid.phone) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, OPENID_OCCUPIED_MSG);
      }
    }
    if (normInput.unionid && !byOpenid.unionid) {
      const upd = await patchUserFieldsAtomic(db, byOpenid._id, () => ({ unionid: normInput.unionid }), { guard: (c) => !c.unionid, nowUtcMs: now });
      return { user: upd.doc ?? byOpenid, created: false, mergedByPhone: false };
    }
    return { user: byOpenid, created: false, mergedByPhone: false };
  }
  if (!rawPhone) throw new AppError(ERROR_CODES.PHONE_REQUIRED, "Phone authorization is required to bind or create unified account");
  const normalizedPhone = normalizeChinaMobilePhone(rawPhone);
  const byPhone = await findOneUserBy(db, "phone", normalizedPhone);
  if (byPhone) return mergeExistingUserByPhone(db, byPhone, normInput, openidField, openidPrefix, defaultRole, now);
  const created = buildNewUserDoc({
    _id: newUserId(), [openidField]: cleanOpenid, phone: normalizedPhone, roles: [defaultRole],
    ...(normInput.unionid !== undefined ? { unionid: normInput.unionid } : {}), ...(normInput.nickname !== undefined ? { nickname: normInput.nickname } : {}),
  }, now);
  try {
    await db.transaction(async (tx) => {
      await reserveUniqueKeyTx(tx, openidPrefix, cleanOpenid, created._id, { conflictMessage: OPENID_OCCUPIED_MSG, nowUtcMs: now });
      if (!(await tx.insert(COLLECTIONS.USERS, created)).inserted) throw new Error(USER_INSERT_CONFLICT_ERR);
    });
    return { user: created, created: true, mergedByPhone: false };
  } catch (err: unknown) {
    const isDupOpenid = err instanceof AppError && err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY;
    const isInsertConflict = err instanceof Error && err.message === USER_INSERT_CONFLICT_ERR;
    if (!isDupOpenid && !isInsertConflict) throw err;
    const racedByOpenid = await findOneUserBy(db, openidField, cleanOpenid);
    if (racedByOpenid) {
      if (racedByOpenid.phone !== normalizedPhone) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, OPENID_OCCUPIED_MSG);
      return { user: racedByOpenid, created: false, mergedByPhone: false };
    }
    if (isDupOpenid) throw err;
    const racedByPhone = await findOneUserBy(db, "phone", normalizedPhone);
    if (racedByPhone) return mergeExistingUserByPhone(db, racedByPhone, normInput, openidField, openidPrefix, defaultRole, now);
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "账号注册并发冲突，请重试");
  }
}
const getAntiSelfSalt = (): string => process.env.WXTZ_ANTI_SELF_SALT?.trim() || "wxtz:anti-self:v1";
const hashAntiSelfToken = (kind: string, value: string): string =>
  `as1_${kind}_${crypto.createHash("sha256").update(`${getAntiSelfSalt()}|${kind}|${value}`).digest("hex").slice(0, 24)}`;
function parsePhoneFeatures(raw?: string): { full?: string; prefix3?: string; suffix4?: string } {
  const s = stripPhone(raw);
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
  const set = Array.isArray(weaverTokens) ? new Set<string>(weaverTokens) : (weaverTokens as ReadonlySet<string>);
  return set.size > 0 && buyerTokens.some((t) => set.has(t));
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
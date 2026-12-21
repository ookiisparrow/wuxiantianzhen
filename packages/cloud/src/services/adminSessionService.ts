import crypto from "node:crypto";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, asNonNegativeFen, asPatternId, asPatternModuleId, asPositiveFen, asProductId, asSkuCode, asStyleEnrollmentId, asUserId, asYarnCode } from "@wxtz/shared";
import type { DoudianAddrSyncState, DoudianPublishAction, DoudianShipMode, Fen, PatternDoc, PatternModuleId, RegionCode, SkuCode, StyleEnrollmentDoc, SystemConfigDoc, UserId, YarnBomEntry, YarnCatalogDoc } from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS, assertDoudianDriverAllowedForEntity, extractConfigPayload, getTypedConfig, mergeSystemConfig, readMaskedCloudAlertWebhook, resolveDoudianSettings, saveCloudAlertWebhookConfig, validateConfigPayload } from "../kit/config.ts";
import type { WarehouseAddressValue } from "../kit/config.ts";
import { timingSafeHexEqual } from "../kit/crypto.ts";
import type { DbAdapter } from "../kit/db.ts";
import { countOccupiedDoudianShopSlots } from "../kit/doudian.ts";
import { styleEnrollmentId } from "../kit/ids.ts";
import { allowEmptyString, compactObject, optionalBoolean, optionalBoundedInt, optionalEnum, optionalInt, optionalNonNegativeInt, optionalPositiveInt, optionalString, optionalStringArray, readPlainRecord, requireArray, requireEnum, requireNonNegativeInt, requirePlainObject, requirePositiveInt, requireString } from "../kit/parse.ts";
import { ADMIN_DEVICE_SESSION_KIND, ADMIN_DEVICE_SESSION_PREFIX, backfillAdminDeviceSessionKinds, findAdminDeviceSessionDocs } from "../kit/resilience.ts";

export const DEVICE_SESSION_PREFIX = ADMIN_DEVICE_SESSION_PREFIX;
export const DEVICE_SESSION_TTL_MS = 30 * DAY_MS;
export const ADMIN_JWT_TTL_MS = 12 * HOUR_MS;
export const REFRESH_TOKEN_GRACE_MS = 24 * HOUR_MS;
export const ADMIN_DEVICE_TYPES = ["win11_helper", "chrome_ext"] as const;
type DevType = (typeof ADMIN_DEVICE_TYPES)[number];
type Obj = Record<string, unknown>;
type DevSess = {
  sub?: string; tokenHash?: string; prevTokenHash?: string; prevTokenGraceUntil?: number; passcodeFingerprint?: string;
  deviceLabel?: string; deviceType?: DevType; tokenPreview?: string; expiresAt?: number; revoked?: boolean; createdAt?: number; lastRefreshedAt?: number;
};
type Claims = { sub: string; role: "admin"; exp: number; deviceId?: string; passcodeFp?: string };

const REGION_CODES = ["jzh", "north", "sw_ygc", "nw", "south_central"] as const;
const SECTION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  doudian: new Set(["driver", "shipPolicy", "presaleCoolMin", "spotCoolMin"]),
  dispatch: new Set(["dispatchStart", "dispatchEnd", "reviewSlaHours", "miniappHorizonDays", "douyinHorizonDays", "cancelFreeHours", "stallPingHours", "stallReclaimHours", "stockClearDays"]),
  yarn: new Set(["skeinRedeemUnitFen", "minShipSkeins", "shippingFeeFen", "shippingFeeInProvFen", "shippingFeeCrossProvFen"]),
  settlementPolicy: new Set(["douyinReturnAdvanceBp"]),
  finance: new Set(["legalEntityId", "monthlyRevenueTaxAlertFen", "taxBrakeFen", "solePropMonthlyCeilingFen"]),
  payment: new Set(["mchId", "oldMchId", "newMchId", "selfShipReimbFen"]),
  authMigration: new Set(["allowOpenidRebind", "allowUnionidRebind"]),
  warehouse: new Set(["contactName", "contactPhone", "province", "city", "district", "detail", "fullAddress", "returnAddr"]),
  legal: new Set(["contractVersion", "contractTitle", "contractSummary", "contractBody"]),
};
const sha256Hex = (raw: string) => crypto.createHash("sha256").update(raw, "utf8").digest("hex");
const maskRT = (raw: string) => `wxtzrt_****${raw.slice(-4)}`;
const C = COLLECTIONS, vErr = (m: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, m), fErr = (m: string) => new AppError(ERROR_CODES.FORBIDDEN, m);
const strTrim = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const optIntOrFb = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : undefined);
const optRawStr = (v: unknown, f: string): string | undefined => { if (v === undefined) return undefined; if (typeof v !== "string") throw vErr(`${f} 须为字符串`); return v; };
const compact = compactObject, readObj = readPlainRecord;
const sO = (o: Obj, k: string, max?: number) => optionalString(o[k], k, max);
const sR = (o: Obj, k: string, max?: number) => requireString(o[k], k, max);
const bO = (o: Obj, k: string) => optionalBoolean(o[k], k);
const nO = (o: Obj, k: string) => optionalNonNegativeInt(o[k], k);
const saO = (o: Obj, k: string, maxI?: number, maxL?: number) => (o[k] !== undefined ? optionalStringArray(o[k], k, maxI, maxL) : undefined);
const eO = <T extends string>(o: Obj, k: string, v: readonly T[]) => optionalEnum(o[k], k, v);
const reqO = requirePlainObject, reqA = requireArray, reqE = requireEnum, reqPI = requirePositiveInt, reqNI = requireNonNegativeInt, optI = optionalInt, optPI = optionalPositiveInt, optBI = optionalBoundedInt;
const pickBy = <const K extends string, V>(raw: Obj, keys: readonly K[], read: (v: unknown, k: K) => V | undefined): Partial<Record<K, V>> => {
  const out: Partial<Record<K, V>> = {};
  for (const k of keys) { const v = read(raw[k], k); if (v !== undefined) out[k] = v; }
  return out;
};
const pickStrs = <const K extends string>(raw: Obj, specs: readonly (readonly [K, number?])[]) => {
  const out: Partial<Record<K, string>> = {};
  for (const [k, max] of specs) { const v = optionalString(raw[k], k, max); if (v !== undefined) out[k] = v; }
  return out;
};
const pickBools = <const K extends string>(raw: Obj, keys: readonly K[]) => pickBy(raw, keys, (v, k) => optionalBoolean(v, k));
const pickNonNegs = <const K extends string>(raw: Obj, keys: readonly K[]) => pickBy(raw, keys, (v, k) => optionalNonNegativeInt(v, k));
export const resolveExpectedAdminPasscode = (adminPasscode?: string) => (adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();
export function buildAdminSessionClaims(sub: string, exp: number, extra?: { deviceId?: string; passcodeFp?: string }): Claims {
  return compact({ sub, role: "admin", exp, deviceId: extra?.deviceId || undefined, passcodeFp: extra?.passcodeFp || undefined });
}
function readDevSessDoc(doc: SystemConfigDoc): DevSess {
  const top = readObj(doc), val = readObj(doc.value);
  const pick = (k: string) => (val[k] !== undefined ? val[k] : top[k]);
  const str = (k: string) => { const v = pick(k); return typeof v === "string" ? v : undefined; };
  const num = (k: string) => { const v = pick(k); return typeof v === "number" && Number.isFinite(v) ? v : undefined; };
  const revokedFlag = val.revoked === true || top.revoked === true || Boolean(val.revokedAt) || Boolean(top.revokedAt);
  const devType = pick("deviceType");
  return compact({
    sub: str("sub"), tokenHash: str("tokenHash"), prevTokenHash: str("prevTokenHash"), prevTokenGraceUntil: num("prevTokenGraceUntil"),
    passcodeFingerprint: str("passcodeFingerprint"), deviceLabel: str("deviceLabel"),
    deviceType: devType === "chrome_ext" || devType === "win11_helper" ? devType : undefined,
    tokenPreview: str("tokenPreview"), expiresAt: num("expiresAt"),
    revoked: revokedFlag ? true : (typeof val.revoked === "boolean" ? val.revoked : (typeof top.revoked === "boolean" ? top.revoked : undefined)),
    createdAt: num("createdAt"), lastRefreshedAt: num("lastRefreshedAt"),
  });
}
export async function persistNewDeviceSession(db: DbAdapter, opts: { operatorSub: string; passcodeFp?: string; now: number; deviceLabel?: string; deviceType?: DevType }) {
  const deviceId = `dev_${crypto.randomBytes(8).toString("hex")}`, refreshToken = `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshExpiresAt = opts.now + DEVICE_SESSION_TTL_MS, deviceLabel = (opts.deviceLabel ?? "win11-workstation").trim().slice(0, 64) || "win11-workstation";
  const tokenPreview = maskRT(refreshToken), deviceType: DevType = opts.deviceType ?? "win11_helper";
  await db.put<SystemConfigDoc>(C.CONFIG, {
    _id: `${DEVICE_SESSION_PREFIX}${deviceId}`, kind: ADMIN_DEVICE_SESSION_KIND, updatedAt: opts.now,
    value: { sub: opts.operatorSub, tokenHash: sha256Hex(refreshToken), ...(opts.passcodeFp ? { passcodeFingerprint: opts.passcodeFp } : {}), deviceLabel, deviceType, tokenPreview, expiresAt: refreshExpiresAt, revoked: false, createdAt: opts.now, lastRefreshedAt: opts.now },
  });
  return { deviceId, deviceLabel, deviceType, tokenPreview, createdAt: opts.now, refreshToken, refreshExpiresAt };
}
export async function revokeMatchingActiveDeviceSessions(
  db: DbAdapter, opts: { now: number; keepDeviceId?: string; sub?: string; deviceType?: DevType; deviceLabel?: string; revokeAllActive?: boolean; onDeviceRevoked?: (id: string) => void },
): Promise<string[]> {
  if (opts.revokeAllActive) await backfillAdminDeviceSessionKinds(db, { nowUtcMs: opts.now });
  const docs = await findAdminDeviceSessionDocs(db), revokedIds: string[] = [];
  for (const doc of docs) {
    const val = readDevSessDoc(doc);
    if (val.revoked === true || typeof val.expiresAt !== "number" || val.expiresAt <= opts.now) continue;
    const deviceId = doc._id.slice(DEVICE_SESSION_PREFIX.length);
    if (opts.keepDeviceId && deviceId === opts.keepDeviceId) continue;
    if (!opts.revokeAllActive && (val.sub !== opts.sub || (val.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper") !== opts.deviceType || (val.deviceLabel ?? "win11-workstation") !== opts.deviceLabel)) continue;
    const res = await db.atomicUpdate<SystemConfigDoc>(C.CONFIG, doc._id, (cur) => readDevSessDoc(cur).revoked !== true, (cur) => ({ _id: doc._id, kind: ADMIN_DEVICE_SESSION_KIND, value: { ...readDevSessDoc(cur), ...readObj(cur.value), revoked: true }, updatedAt: opts.now }));
    opts.onDeviceRevoked?.(deviceId);
    if (res.updated) revokedIds.push(deviceId);
  }
  return revokedIds;
}
async function issueAndReplaceDevice(
  db: DbAdapter,
  opts: { sub: string; now: number; passcodeFp?: string; deviceLabel?: string; deviceType: DevType; replaceExisting: boolean; onDeviceRevoked: (id: string) => void; signJwt: (c: Claims) => string },
) {
  const dev = await persistNewDeviceSession(db, { operatorSub: opts.sub, passcodeFp: opts.passcodeFp, now: opts.now, deviceLabel: opts.deviceLabel, deviceType: opts.deviceType }), exp = opts.now + ADMIN_JWT_TTL_MS;
  const replacedDeviceIds = opts.replaceExisting ? await revokeMatchingActiveDeviceSessions(db, { now: opts.now, keepDeviceId: dev.deviceId, sub: opts.sub, deviceType: dev.deviceType, deviceLabel: dev.deviceLabel, onDeviceRevoked: opts.onDeviceRevoked }) : [];
  const token = opts.signJwt(buildAdminSessionClaims(opts.sub, exp, { deviceId: dev.deviceId, ...(opts.passcodeFp ? { passcodeFp: opts.passcodeFp } : {}) }));
  return { payload: { token, expiresAt: exp, sub: opts.sub, ...dev, ...(replacedDeviceIds.length > 0 ? { replacedDeviceIds } : {}) }, dev, replacedDeviceIds };
}
export async function loginAdminSession(
  db: DbAdapter,
  opts: { p: Obj; now: number; expectedPasscode: string; passcodeFp: string; assertNotRateLimited: (s: string) => void; checkPasscode: (c: string) => boolean; onFailure: (s: string) => void; onSuccess: (s: string) => void; onDeviceRevoked: (id: string) => void; signJwt: (c: Claims) => string; recordAudit: (a: { actorUserId: string; targetId?: string; summary: string }) => Promise<void> },
) {
  const { p, now } = opts, sub = sO(p, "operatorId", 64) ?? "usr_admin_01", passcode = sR(p, "passcode", 256);
  opts.assertNotRateLimited(sub);
  if (!opts.checkPasscode(passcode)) { opts.onFailure(sub); throw fErr("运营口令错误"); }
  opts.onSuccess(sub);
  const issueRT = bO(p, "issueRefreshToken"), persist = bO(p, "persistDevice"), deviceType = eO(p, "deviceType", ADMIN_DEVICE_TYPES), devName = sO(p, "deviceName", 64), devLabel = sO(p, "deviceLabel", 64);
  const isWeb = Boolean(devLabel && /^(admin[-_]?web|web[-_]?console|browser)/i.test(devLabel));
  const shouldPersist = issueRT === false || persist === false ? false : issueRT === true || persist === true || deviceType !== undefined || devName !== undefined ? true : !isWeb;
  if (!shouldPersist) {
    const exp = now + ADMIN_JWT_TTL_MS, token = opts.signJwt(buildAdminSessionClaims(sub, exp, { passcodeFp: opts.passcodeFp }));
    await opts.recordAudit({ actorUserId: sub, summary: "运营后台网页口令登录签发短效管理凭证（不落库 30 天设备会话）" });
    return { token, expiresAt: exp, sub };
  }
  const { payload, dev, replacedDeviceIds } = await issueAndReplaceDevice(db, { sub, now, passcodeFp: opts.passcodeFp, deviceLabel: devName ?? devLabel, deviceType: deviceType ?? "win11_helper", replaceExisting: bO(p, "replaceExisting") ?? !isWeb, onDeviceRevoked: opts.onDeviceRevoked, signJwt: opts.signJwt });
  await opts.recordAudit({ actorUserId: sub, targetId: dev.deviceId, summary: `运营后台口令登录签发短效凭证与 30 天可吊销设备续期凭证${replacedDeviceIds.length > 0 ? `（替换 ${replacedDeviceIds.length} 台同名旧会话）` : ""}` });
  return payload;
}
export async function issueDeviceSessionWorkflow(
  db: DbAdapter, opts: { p: Obj; adminSub: string; now: number; passcodeFp?: string; onDeviceRevoked: (id: string) => void; signJwt: (c: Claims) => string },
) {
  const deviceLabel = sO(opts.p, "deviceLabel", 64) ?? "win11-workstation", deviceType = eO(opts.p, "deviceType", ADMIN_DEVICE_TYPES) ?? "win11_helper";
  const replaceExisting = bO(opts.p, "replaceExisting") ?? !/^(admin[-_]?web|web[-_]?console|browser)/i.test(deviceLabel);
  const { payload, dev, replacedDeviceIds } = await issueAndReplaceDevice(db, { sub: opts.adminSub, now: opts.now, passcodeFp: opts.passcodeFp, deviceLabel, deviceType, replaceExisting, onDeviceRevoked: opts.onDeviceRevoked, signJwt: opts.signJwt });
  return { data: payload, targetId: dev.deviceId, summary: `签发插件一键配对设备凭证 ${dev.deviceId} (${deviceType})${replacedDeviceIds.length > 0 ? `（替换 ${replacedDeviceIds.length} 台同名旧会话）` : ""}` };
}
export async function revokeDeviceSessionWorkflow(
  db: DbAdapter, opts: { p: Obj; now: number; onDeviceRevoked: (id: string) => void },
): Promise<{ data: { revoked: boolean; deviceId?: string; revokedCount?: number; revokedDeviceIds?: string[]; keptDeviceId?: string }; targetId: string; summary: string }> {
  if (bO(opts.p, "revokeAll") === true) {
    const keepDeviceId = sO(opts.p, "keepDeviceId", 64), revokedDeviceIds = await revokeMatchingActiveDeviceSessions(db, { now: opts.now, revokeAllActive: true, ...(keepDeviceId ? { keepDeviceId } : {}), onDeviceRevoked: opts.onDeviceRevoked });
    return { data: { revoked: revokedDeviceIds.length > 0, revokedCount: revokedDeviceIds.length, revokedDeviceIds, ...(keepDeviceId ? { keptDeviceId: keepDeviceId } : {}) }, targetId: keepDeviceId ?? "all", summary: `批量吊销 ${revokedDeviceIds.length} 台多余授权设备${keepDeviceId ? `（保留 ${keepDeviceId}）` : ""}` };
  }
  const deviceId = sR(opts.p, "deviceId", 64), key = `${DEVICE_SESSION_PREFIX}${deviceId}`;
  const res = await db.atomicUpdate<SystemConfigDoc>(C.CONFIG, key, () => true, (cur) => ({ _id: key, kind: ADMIN_DEVICE_SESSION_KIND, value: { ...readDevSessDoc(cur), ...readObj(cur.value), revoked: true }, updatedAt: opts.now }));
  opts.onDeviceRevoked(deviceId);
  return { data: { revoked: res.updated, deviceId }, targetId: deviceId, summary: res.updated ? `已吊销插件设备凭证 ${deviceId}` : `吊销设备凭证 ${deviceId}（未找到）` };
}
export async function listSanitizedDeviceSessions(db: DbAdapter, now: number) {
  return (await findAdminDeviceSessionDocs(db)).map((doc) => {
    const deviceId = doc._id.slice(DEVICE_SESSION_PREFIX.length), v = readDevSessDoc(doc);
    const issuedAt = typeof v.createdAt === "number" ? v.createdAt : (doc.updatedAt ?? 0), expiresAt = typeof v.expiresAt === "number" ? v.expiresAt : 0, revoked = Boolean(v.revoked);
    return {
      deviceId, name: v.deviceLabel || "win11-workstation", deviceType: v.deviceType === "chrome_ext" ? ("chrome_ext" as const) : ("win11_helper" as const),
      sub: v.sub || "usr_admin_01", tokenPreview: v.tokenPreview || `wxtzrt_****${deviceId.slice(-4)}`,
      issuedAt, expiresAt, lastSeenAt: typeof v.lastRefreshedAt === "number" ? v.lastRefreshedAt : issuedAt, active: !revoked && expiresAt > now, revoked,
    };
  }).sort((a, b) => b.issuedAt - a.issuedAt || a.deviceId.localeCompare(b.deviceId));
}
export async function rotateAdminDeviceSession(
  db: DbAdapter, opts: { deviceId: string; refreshToken: string; now: number; expectedPasscodeLength: number; expectedPasscodeFp?: string; hasPasscodeConfig: boolean; isProd: boolean; onFailure: () => void; onSuccess: () => void },
) {
  const incomingHash = sha256Hex(opts.refreshToken), key = `${DEVICE_SESSION_PREFIX}${opts.deviceId}`, doc = await db.get<SystemConfigDoc>(C.CONFIG, key), val = doc ? readDevSessDoc(doc) : undefined;
  const matchCur = (v: DevSess) => typeof v.tokenHash === "string" && timingSafeHexEqual(incomingHash, v.tokenHash);
  const matchPrev = (v: DevSess) => typeof v.prevTokenHash === "string" && typeof v.prevTokenGraceUntil === "number" && opts.now <= v.prevTokenGraceUntil && timingSafeHexEqual(incomingHash, v.prevTokenHash);
  if (!val || val.revoked || typeof val.expiresAt !== "number" || val.expiresAt <= opts.now || typeof val.tokenHash !== "string") { opts.onFailure(); throw fErr("设备免密续期凭证已过期或已吊销，请重新登录"); }
  const matchedCur = matchCur(val);
  if (!matchedCur && !matchPrev(val)) { opts.onFailure(); throw fErr("设备续期凭证校验失败，请重新登录"); }
  let verifiedFp: string | undefined;
  if (Boolean(val.passcodeFingerprint) || opts.isProd || opts.hasPasscodeConfig) {
    if (opts.expectedPasscodeLength < 8 || !opts.expectedPasscodeFp) throw fErr("未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），拒绝续期设备凭证");
    verifiedFp = opts.expectedPasscodeFp;
    if (!val.passcodeFingerprint || !timingSafeHexEqual(verifiedFp, val.passcodeFingerprint)) throw fErr("运营口令已变更，旧设备凭证已自动失效，请重新登录");
  }
  const nextRT = `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`, nextExp = opts.now + DEVICE_SESSION_TTL_MS, nextHash = sha256Hex(nextRT);
  const rotated = await db.atomicUpdate<SystemConfigDoc>(
    C.CONFIG, key, (cur) => { const cv = readDevSessDoc(cur); return cv.revoked !== true && typeof cv.expiresAt === "number" && cv.expiresAt > opts.now && (matchedCur ? matchCur(cv) : matchPrev(cv)); },
    (cur) => {
      const cv = readDevSessDoc(cur);
      return {
        _id: key, kind: ADMIN_DEVICE_SESSION_KIND, updatedAt: opts.now,
        value: {
          sub: cv.sub || "usr_admin_01", tokenHash: nextHash, prevTokenHash: matchedCur ? cv.tokenHash : cv.prevTokenHash,
          prevTokenGraceUntil: matchedCur ? opts.now + REFRESH_TOKEN_GRACE_MS : cv.prevTokenGraceUntil,
          ...(verifiedFp ? { passcodeFingerprint: verifiedFp } : cv.passcodeFingerprint ? { passcodeFingerprint: cv.passcodeFingerprint } : {}),
          deviceLabel: typeof cv.deviceLabel === "string" ? cv.deviceLabel : "win11-workstation", deviceType: cv.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper",
          tokenPreview: maskRT(nextRT), expiresAt: nextExp, revoked: false, createdAt: typeof cv.createdAt === "number" ? cv.createdAt : opts.now, lastRefreshedAt: opts.now,
        },
      };
    },
  );
  if (!rotated.updated || !rotated.doc) { opts.onFailure(); throw fErr("设备凭证已吊销或已被并发刷新，请重新登录"); }
  opts.onSuccess();
  const finalSub = readDevSessDoc(rotated.doc).sub || "usr_admin_01", exp = opts.now + ADMIN_JWT_TTL_MS;
  return { claims: buildAdminSessionClaims(finalSub, exp, { deviceId: opts.deviceId, ...(verifiedFp ? { passcodeFp: verifiedFp } : {}) }), expiresAt: exp, sub: finalSub, deviceId: opts.deviceId, refreshToken: nextRT, refreshExpiresAt: nextExp };
}
export function expandRegionGatesToActiveRegions(rawGates: unknown): RegionCode[] {
  if (!Array.isArray(rawGates)) return [];
  const out = new Set<RegionCode>();
  for (const item of rawGates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = readObj(item);
    if (rec.open !== true || typeof rec.key !== "string") continue;
    const k = rec.key.trim();
    if (k === "national") { out.add("north"); out.add("sw_ygc"); out.add("nw"); } else if (k === "jzh" || k === "south_central" || k === "north" || k === "sw_ygc" || k === "nw") out.add(k);
  }
  return [...out];
}
export async function buildSettingsSnapshot<TBagStickers>(db: DbAdapter, opts: { now: number; legalEntityId?: string; wxpayMchId?: string; bagStickers: TBagStickers; computeMonthSalesFen: (id: string) => Promise<number> }) {
  const [doudianCfg, dispatchCfg, yarnCfg, settleCfg, finCfg, payCfg, authCfg, whCfg, legalCfg, devices, d1SlotsUsed, d2SlotsUsed, alertWebhook] = await Promise.all([
    getTypedConfig(db, "doudian"), getTypedConfig(db, "dispatch"), getTypedConfig(db, "yarn"), getTypedConfig(db, "settlementPolicy"), getTypedConfig(db, "finance"),
    getTypedConfig(db, "payment"), getTypedConfig(db, "authMigration"), getTypedConfig(db, "warehouse"), getTypedConfig(db, "legal"),
    listSanitizedDeviceSessions(db, opts.now), countOccupiedDoudianShopSlots(db, "D1"), countOccupiedDoudianShopSlots(db, "D2"), readMaskedCloudAlertWebhook(db),
  ]);
  const D = DEFAULT_SETTINGS_VALUES, legalEntityId = strTrim(finCfg.legalEntityId) || opts.legalEntityId?.trim() || D.finance.legalEntityId;
  const currentMonthSalesFen = await opts.computeMonthSalesFen(legalEntityId);
  const oldMchId = typeof payCfg.oldMchId === "string" ? payCfg.oldMchId : (legalEntityId === "sole_prop" && typeof payCfg.mchId === "string" ? payCfg.mchId : D.payment.oldMchId);
  const newMchId = typeof payCfg.newMchId === "string" ? payCfg.newMchId : (legalEntityId === "ltd" && typeof payCfg.mchId === "string" ? payCfg.mchId : D.payment.newMchId);
  const cleanOldMchId = oldMchId.trim(), cleanNewMchId = newMchId.trim();
  const candidateMch = strTrim(payCfg.mchId) || opts.wxpayMchId?.trim() || "";
  const activeMchId = legalEntityId === "ltd" && !cleanNewMchId
    ? (candidateMch && (!cleanOldMchId || candidateMch !== cleanOldMchId) ? candidateMch : "")
    : (candidateMch || D.payment.mchId);
  const isProd = process.env.NODE_ENV === "production", whF = (f: keyof WarehouseAddressValue) => strTrim(whCfg[f]) || (isProd ? "" : String(DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS[f] ?? ""));
  const wh: WarehouseAddressValue = { contactName: whF("contactName"), contactPhone: whF("contactPhone"), province: whF("province"), city: whF("city"), district: whF("district"), detail: whF("detail") };
  return {
    doudian: resolveDoudianSettings(doudianCfg), dispatch: { ...D.dispatch, ...dispatchCfg },
    yarn: { skeinRedeemUnitFen: yarnCfg.skeinRedeemUnitFen ?? D.yarn.skeinRedeemUnitFen, minShipSkeins: yarnCfg.minShipSkeins ?? D.yarn.minShipSkeins, shippingFeeFen: yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeFen, shippingFeeInProvFen: yarnCfg.shippingFeeInProvFen ?? yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeInProvFen, shippingFeeCrossProvFen: yarnCfg.shippingFeeCrossProvFen ?? yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeCrossProvFen },
    settlementPolicy: { douyinReturnAdvanceBp: settleCfg.douyinReturnAdvanceBp ?? D.settlementPolicy.douyinReturnAdvanceBp },
    entity: { legalEntityId, activeMchId, oldMchId, newMchId, selfShipReimbFen: payCfg.selfShipReimbFen ?? D.payment.selfShipReimbFen, allowOpenidRebind: authCfg.allowOpenidRebind === true, allowUnionidRebind: authCfg.allowUnionidRebind === true, currentMonthSalesFen, monthlyRevenueTaxAlertFen: finCfg.monthlyRevenueTaxAlertFen ?? D.finance.monthlyRevenueTaxAlertFen, taxBrakeFen: finCfg.taxBrakeFen ?? D.finance.taxBrakeFen, solePropMonthlyCeilingFen: finCfg.solePropMonthlyCeilingFen ?? D.finance.solePropMonthlyCeilingFen, d1SlotsUsed, d2SlotsUsed, doudianSlotLimit: 500 },
    warehouse: { ...wh, returnAddr: strTrim(whCfg.fullAddress) || `${wh.province}${wh.city}${wh.district}${wh.detail}` },
    legal: { ...D.legal, ...legalCfg }, alertWebhook, devices, bagStickers: opts.bagStickers,
  };
}
export async function updateAdminSettings(db: DbAdapter, opts: { body: Obj; adminSub: string; now: number; fallbackLegalEntityId?: string }) {
  const provided = Object.keys(opts.body).filter((k) => opts.body[k] !== undefined);
  if (provided.length === 0) throw vErr("至少需要提供一个待更新的配置分区");
  const rawPatches: Record<string, Obj> = {};
  for (const sec of provided) {
    const allowed = SECTION_FIELDS[sec];
    if (!allowed) throw vErr(`不支持的系统配置分区：${sec}`);
    const obj = requirePlainObject(opts.body[sec], sec), patch: Obj = {};
    for (const [k, v] of Object.entries(obj)) { if (!allowed.has(k)) throw vErr(`配置分区 ${sec} 包含未知字段：${k}`); if (v !== undefined) patch[k] = v; }
    rawPatches[sec] = patch;
  }
  const keysToLoad = new Set(provided);
  if (keysToLoad.has("finance") || keysToLoad.has("payment")) { keysToLoad.add("finance"); keysToLoad.add("payment"); }
  if (keysToLoad.has("doudian") || keysToLoad.has("finance")) { keysToLoad.add("doudian"); keysToLoad.add("finance"); }
  const ex: Record<string, Obj> = {};
  await Promise.all([...keysToLoad].map(async (k) => { ex[k] = await getTypedConfig(db, k); }));
  const D = DEFAULT_SETTINGS_VALUES, planned: Array<{ key: string; patch: Obj }> = [];
  if (keysToLoad.has("doudian") || keysToLoad.has("finance")) {
    const mFin = { ...(ex.finance ?? {}), ...(rawPatches.finance ?? {}) };
    const mDy = { ...(ex.doudian ?? {}), ...(rawPatches.doudian ?? {}) };
    const effEntity = strTrim(mFin.legalEntityId) || opts.fallbackLegalEntityId?.trim() || D.finance.legalEntityId;
    const effDriver = mDy.driver ?? D.doudian.driver;
    assertDoudianDriverAllowedForEntity(effDriver, effEntity);
  }
  const orderedSecs = (() => {
    const mFin = { ...(ex.finance ?? {}), ...(rawPatches.finance ?? {}) };
    const effEntity = strTrim(mFin.legalEntityId) || opts.fallbackLegalEntityId?.trim() || D.finance.legalEntityId;
    return effEntity === "ltd"
      ? (["finance", "doudian", "dispatch", "yarn", "settlementPolicy", "authMigration", "legal"] as const)
      : (["doudian", "finance", "dispatch", "yarn", "settlementPolicy", "authMigration", "legal"] as const);
  })();
  for (const sec of orderedSecs) {
    const patch = rawPatches[sec];
    if (!patch || Object.keys(patch).length === 0) continue;
    const m = { ...(ex[sec] ?? {}), ...patch };
    validateConfigPayload(sec, sec === "dispatch" ? { dispatchStart: D.dispatch.dispatchStart, dispatchEnd: D.dispatch.dispatchEnd, ...m } : sec === "finance" ? { monthlyRevenueTaxAlertFen: D.finance.monthlyRevenueTaxAlertFen, taxBrakeFen: D.finance.taxBrakeFen, solePropMonthlyCeilingFen: D.finance.solePropMonthlyCeilingFen, ...m } : m);
    planned.push({ key: sec, patch });
  }
  const syncMch = Boolean(rawPatches.payment?.oldMchId !== undefined || rawPatches.payment?.newMchId !== undefined || rawPatches.finance?.legalEntityId !== undefined);
  let clearPaymentMchPatch: Obj | null = null;
  if (rawPatches.payment || syncMch) {
    const pp: Obj = { ...(rawPatches.payment ?? {}) };
    if (pp.mchId === undefined && syncMch) {
      const mFin = { ...(ex.finance ?? {}), ...(rawPatches.finance ?? {}) }, mPay = { ...(ex.payment ?? {}), ...pp };
      const prevEffE = strTrim(ex.finance?.legalEntityId) || opts.fallbackLegalEntityId?.trim() || D.finance.legalEntityId;
      const effE = strTrim(mFin.legalEntityId) || opts.fallbackLegalEntityId?.trim() || D.finance.legalEntityId;
      const prevMchId = strTrim(ex.payment?.mchId), effO = strTrim(mPay.oldMchId), effN = strTrim(mPay.newMchId);
      if (effE === "ltd") {
        if (effN) {
          pp.mchId = effN;
        } else {
          if (pp.oldMchId === undefined && !effO && prevEffE === "sole_prop" && prevMchId) pp.oldMchId = prevMchId;
          if (Object.keys(pp).length > 0 || prevMchId) clearPaymentMchPatch = pp;
        }
      } else if (effO) {
        pp.mchId = effO;
      }
    }
    if (clearPaymentMchPatch) {
      const nextPay: Obj = { ...(ex.payment ?? {}), ...clearPaymentMchPatch };
      delete nextPay.mchId;
      validateConfigPayload("payment", nextPay);
    } else if (Object.keys(pp).length > 0) {
      validateConfigPayload("payment", { ...(ex.payment ?? {}), ...pp });
      planned.push({ key: "payment", patch: pp });
    }
  }
  let partialWh: Obj | null = null;
  if (rawPatches.warehouse && Object.keys(rawPatches.warehouse).length > 0) {
    const rawWh = { ...rawPatches.warehouse }, exWh = ex.warehouse ?? {}, baseWh: Obj = {};
    for (const f of ["contactName", "contactPhone", "province", "city", "district", "detail", "fullAddress"] as const) if (strTrim(exWh[f])) baseWh[f] = strTrim(exWh[f]);
    const retRaw = rawWh.returnAddr; delete rawWh.returnAddr;
    if (retRaw !== undefined) { const cr = requireString(retRaw, "warehouse.returnAddr", 300); rawWh.fullAddress = cr; if (rawWh.detail === undefined) rawWh.detail = cr.slice(0, 256); }
    const mWh: Obj = { ...baseWh, ...rawWh };
    if ((["contactName", "contactPhone", "province", "city", "district"] as const).some((f) => mWh[f] !== undefined)) { validateConfigPayload("warehouse", mWh); planned.push({ key: "warehouse", patch: mWh }); }
    else { if (mWh.fullAddress !== undefined) requireString(mWh.fullAddress, "warehouse.fullAddress", 300); if (mWh.detail !== undefined) requireString(mWh.detail, "warehouse.detail", 256); partialWh = mWh; }
  }
  if (planned.length === 0 && !partialWh && !clearPaymentMchPatch) throw vErr("提交的配置分区未包含任何有效变更字段");
  const updatedSections: string[] = [];
  for (const item of planned) {
    await mergeSystemConfig(db, item.key, item.patch, opts.now, undefined, opts.adminSub, opts.fallbackLegalEntityId ? { fallbackLegalEntityId: opts.fallbackLegalEntityId } : undefined);
    updatedSections.push(item.key);
  }
  if (clearPaymentMchPatch) {
    const buildClearedPaymentDoc = (prevDoc: SystemConfigDoc | null): SystemConfigDoc => {
      const merged: Obj = { selfShipReimbFen: D.payment.selfShipReimbFen, ...extractConfigPayload(prevDoc), ...clearPaymentMchPatch };
      delete merged.mchId;
      validateConfigPayload("payment", merged);
      return { ...merged, _id: "payment", value: merged, updatedBy: opts.adminSub, updatedAt: opts.now };
    };
    const upd = await db.atomicUpdate<SystemConfigDoc>(C.CONFIG, "payment", () => true, buildClearedPaymentDoc);
    if (!upd.updated) {
      const fresh = buildClearedPaymentDoc(null);
      if (!(await db.insert<SystemConfigDoc>(C.CONFIG, fresh)).inserted) {
        const retry = await db.atomicUpdate<SystemConfigDoc>(C.CONFIG, "payment", () => true, buildClearedPaymentDoc);
        if (!retry.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "系统配置 payment 并发更新失败，请重试");
      }
    }
    updatedSections.push("payment");
  }
  if (partialWh) { await db.put<SystemConfigDoc>(C.CONFIG, { ...partialWh, _id: "warehouse", value: { ...partialWh }, updatedBy: opts.adminSub, updatedAt: opts.now }); updatedSections.push("warehouse"); }
  return { updatedSections };
}
export async function updateAlertWebhookConfig(db: DbAdapter, opts: { rawUrl: unknown; rawEnabled: unknown; now: number; adminSub: string }) {
  const url = opts.rawUrl !== undefined ? (typeof opts.rawUrl === "string" ? opts.rawUrl.trim().slice(0, 600) : allowEmptyString(opts.rawUrl, "url")) : undefined;
  return { view: await saveCloudAlertWebhookConfig(db, compact({ url, enabled: optionalBoolean(opts.rawEnabled, "enabled") }), opts.now, opts.adminSub), cleared: url === "" };
}
export function prepareSetConfigInput(p: Obj) {
  const key = sR(p, "key", 80), value = requirePlainObject(p.value, "value");
  let syncedRecruitRegions: RegionCode[] | undefined;
  if (key === "recruitPolicy" && value.regionGates !== undefined) {
    syncedRecruitRegions = expandRegionGatesToActiveRegions(value.regionGates);
    if (syncedRecruitRegions.length === 0) throw vErr("至少须保持一个开放招募大区");
  }
  return compact({ key, value, syncedRecruitRegions });
}
export async function toggleStyleEnrollmentRecord(db: DbAdapter, opts: { weaverId: UserId; skuCode: SkuCode; certified: boolean; adminSub: string; now: number }): Promise<StyleEnrollmentDoc> {
  const docId = styleEnrollmentId(opts.skuCode, opts.weaverId), legacyId = asStyleEnrollmentId(`enr_${opts.weaverId}_${opts.skuCode}`);
  return db.transaction(async (tx) => {
    const [existing, legacy] = await Promise.all([tx.get<StyleEnrollmentDoc>(C.STYLE_ENROLLMENTS, docId), tx.get<StyleEnrollmentDoc>(C.STYLE_ENROLLMENTS, legacyId)]);
    const doc: StyleEnrollmentDoc = { _id: docId, skuCode: opts.skuCode, weaverId: opts.weaverId, creatorUserId: existing?.creatorUserId ?? legacy?.creatorUserId ?? opts.adminSub, status: opts.certified ? "certified" : "revoked", certifiedBy: opts.adminSub, certifiedAt: opts.now, createdAt: existing?.createdAt ?? legacy?.createdAt ?? opts.now };
    await tx.put(C.STYLE_ENROLLMENTS, doc);
    if (legacy && legacy.status !== "revoked") await tx.put(C.STYLE_ENROLLMENTS, { ...legacy, status: "revoked", certifiedBy: opts.adminSub, certifiedAt: opts.now });
    return doc;
  });
}
function parseSteps(steps: unknown, prefix: string) {
  const list = reqA(steps, prefix);
  if (list.length === 0) throw vErr(`${prefix} 至少包含 1 步针法说明`);
  return list.map((raw, i) => {
    const p = `${prefix}[${i}]`, s = reqO(raw, p);
    return compact({ rowNo: reqPI(s.rowNo, `${p}.rowNo`), text: sR(s, "text"), stitchCount: optionalNonNegativeInt(s.stitchCount, `${p}.stitchCount`), note: optRawStr(s.note, `${p}.note`), imageFileId: optRawStr(s.imageFileId, `${p}.imageFileId`), videoId: optRawStr(s.videoId, `${p}.videoId`) || undefined });
  });
}
function parseBom(rawBom: unknown, allowEmpty: boolean): YarnBomEntry[] {
  if (rawBom === null || rawBom === undefined) { if (allowEmpty) return []; throw vErr("款级线材克重 BOM 不能为空"); }
  const list = reqA(rawBom, "yarnBom");
  if (!allowEmpty && list.length === 0) throw vErr("款级线材克重 BOM 不能为空");
  return list.map((raw, i) => { const p = `yarnBom[${i}]`, b = reqO(raw, p); return compact({ yarnCode: asYarnCode(sR(b, "yarnCode")), netWeightG: reqPI(b.netWeightG, `${p}.netWeightG`), slotKey: b.slotKey !== undefined ? sR(b, "slotKey") : undefined }); });
}
export function parseUpsertYarnPayload(raw: Obj): YarnCatalogDoc {
  const itemType = reqE(raw.itemType, "itemType", ["yarn", "accessory_kit", "material_pack"] as const), status = reqE(raw.status ?? "active", "status", ["active", "out_of_stock", "archived"] as const), unitWeightG = reqNI(raw.unitWeightG, "unitWeightG");
  if (itemType === "yarn" && unitWeightG <= 0) throw vErr("毛线单团克重须为正整数克");
  const packItems = raw.packItems !== undefined ? reqA(raw.packItems, "packItems").map((pi, i) => { const o = reqO(pi, `packItems[${i}]`); return { yarnCode: asYarnCode(sR(o, "yarnCode")), qty: reqPI(o.qty, `packItems[${i}].qty`) }; }) : undefined;
  return compact({ _id: asYarnCode(sR(raw, "_id")), name: sR(raw, "name"), brand: allowEmptyString(raw.brand, "brand", ""), itemType, isBase12: Boolean(raw.isBase12), isMaterialPack: Boolean(raw.isMaterialPack || itemType === "material_pack"), packItems, unitWeightG, unitCostFen: status === "active" ? asPositiveFen(reqPI(raw.unitCostFen, "unitCostFen")) : asNonNegativeFen(reqNI(raw.unitCostFen, "unitCostFen")), supplierId: sO(raw, "supplierId") ?? "SUP_JZH_MAIN", supplierSkuCode: sR(raw, "supplierSkuCode"), status });
}
export function parseUpsertPatternModulePayload(raw: Obj) {
  return compact({ _id: asPatternModuleId(sR(raw, "_id")), name: sR(raw, "name"), category: reqE(raw.category, "category", ["body", "head", "outfit", "accessory", "joint"] as const), standardMin: reqPI(raw.standardMin, "standardMin"), yarnBom: parseBom(raw.yarnBom, true), extraAccessoryCostFen: raw.extraAccessoryCostFen !== undefined ? asNonNegativeFen(reqNI(raw.extraAccessoryCostFen, "extraAccessoryCostFen")) : undefined, steps: parseSteps(raw.steps, "图解部件 steps"), authorUserId: sO(raw, "authorUserId") ?? "usr_admin", status: reqE(raw.status ?? "approved", "status", ["draft", "approved", "archived"] as const) });
}
export function parseUpsertPatternPayload(raw: Obj) {
  const parts = raw.parts !== null && raw.parts !== undefined ? reqA(raw.parts, "parts").map((item, i) => { const o = reqO(item, `parts[${i}]`), rawModId = sO(o, "moduleId"); return compact({ partName: sR(o, "partName"), moduleId: rawModId ? asPatternModuleId(rawModId) : undefined, steps: parseSteps(o.steps, `parts[${i}].steps`) }); }) : undefined;
  const rawSourceMods = saO(raw, "sourceModuleIds"), sourceModuleIds: PatternModuleId[] | undefined = raw.sourceModuleIds !== undefined ? rawSourceMods?.map((mid) => asPatternModuleId(mid)) : undefined;
  let colorSlotOverridesByModule: Record<string, Record<string, string>> | undefined;
  if (raw.colorSlotOverridesByModule !== undefined && raw.colorSlotOverridesByModule !== null) {
    const outer = reqO(raw.colorSlotOverridesByModule, "colorSlotOverridesByModule"), pOuter: Record<string, Record<string, string>> = {};
    for (const [mId, rIn] of Object.entries(outer)) {
      const inObj = reqO(rIn, `colorSlotOverridesByModule.${mId}`), pIn: Record<string, string> = {};
      for (const [sk, yv] of Object.entries(inObj)) pIn[sk] = requireString(yv, `colorSlotOverridesByModule.${mId}.${sk}`);
      pOuter[mId] = pIn;
    }
    colorSlotOverridesByModule = pOuter;
  }
  return compact({ _id: raw._id !== undefined ? asPatternId(sR(raw, "_id")) : undefined, skuCode: asSkuCode(sR(raw, "skuCode")), version: reqPI(raw.version ?? 1, "version"), sourceModuleIds, parts: parts satisfies PatternDoc["parts"] | undefined, colorSlotOverridesByModule, authorUserId: sO(raw, "authorUserId") ?? "usr_admin", copyrightDocId: sO(raw, "copyrightDocId") || undefined, status: reqE(raw.status ?? "approved", "status", ["draft", "approved"] as const) });
}
const pickNonNegFens = <const K extends string>(raw: Obj, keys: readonly K[]): Partial<Record<K, Fen>> =>
  pickBy(raw, keys, (v, k) => { const n = optionalNonNegativeInt(v, k); return n !== undefined ? asNonNegativeFen(n) : undefined; });
export function parseUpsertStylePayload(raw: Obj) {
  const _id = sO(raw, "_id"), skuCode = sO(raw, "skuCode");
  if (!_id && !skuCode) throw vErr("参数 skuCode 不能为空");
  return compact({
    _id: _id ? asSkuCode(_id) : undefined, skuCode: skuCode ? asSkuCode(skuCode) : undefined, name: sR(raw, "name"), standardMin: reqPI(raw.standardMin, "standardMin"), patternId: asPatternId(sR(raw, "patternId")), yarnBom: parseBom(raw.yarnBom, false),
    riskClass: eO(raw, "riskClass", ["core", "trial"] as const), ownerType: eO(raw, "ownerType", ["platform", "creator"] as const), qcOwner: eO(raw, "qcOwner", ["reviewer_or_admin", "creator_led"] as const),
    status: eO(raw, "status", ["draft", "active", "archived"] as const), trafficCommissionBp: optBI(raw.trafficCommissionBp, "trafficCommissionBp", 0, 10000), wasteRateBp: optI(raw.wasteRateBp, "wasteRateBp"),
    yarnPoolAccrualFen: asNonNegativeFen(reqNI(raw.yarnPoolAccrualFen, "yarnPoolAccrualFen")), craftFeeFen: asPositiveFen(reqPI(raw.craftFeeFen, "craftFeeFen")),
    ...pickStrs(raw, [["creatorUserId"], ["tutorialVideoUrl"], ["doudianProductId", 64], ["licenseDocId"]] as const),
    ...pickNonNegFens(raw, ["extraAccessoryCostFen", "weaverShipShareFen", "royaltyFen", "creatorQcFeeFen", "customCraftBonusFen"] as const),
    ...pickNonNegs(raw, ["enrollmentQuota", "enrollmentMinOrderCount"] as const),
    ...pickBools(raw, ["autoSyncDoudianStock", "requiresEnrollment", "isZeroProfitSku"] as const),
  });
}
export function parseUpsertProductPayload(raw: Obj) {
  return compact({
    _id: raw._id !== undefined ? asProductId(sR(raw, "_id")) : undefined, skuCode: asSkuCode(sR(raw, "skuCode")),
    saleType: reqE(raw.saleType ?? "made_to_order", "saleType", ["made_to_order", "ready_stock"] as const), title: sR(raw, "title"), priceFen: asPositiveFen(reqPI(raw.priceFen, "priceFen")),
    buyerShipFeeFen: raw.buyerShipFeeFen !== undefined ? asNonNegativeFen(nO(raw, "buyerShipFeeFen") ?? 0) : undefined, coverFileIds: saO(raw, "coverFileIds"), detailFileIds: saO(raw, "detailFileIds"), etaText: sO(raw, "etaText"), sortOrder: optIntOrFb(raw.sortOrder), isOnSale: bO(raw, "isOnSale"),
  });
}
function parseShipMode(raw: unknown): DoudianShipMode | undefined {
  if (raw === undefined || raw === null) return undefined;
  const sm = reqO(raw, "shipMode");
  if (sm.kind === "spot") { const hours = sm.hours === 24 ? (24 as const) : sm.hours === 48 ? (48 as const) : undefined; if (!hours) throw vErr("参数 shipMode.hours 必须为 24 或 48"); return { kind: "spot", hours }; }
  if (sm.kind === "presale") {
    const days = reqPI(sm.days, "shipMode.days");
    if (days < 2 || days > 14) throw vErr(`参数 shipMode.days 须为 2–14 天的整数（当前：${days}）`);
    return { kind: "presale", days };
  }
  throw vErr("参数 shipMode.kind 必须为 spot 或 presale");
}
export function parsePublishUnifiedCatalogPayload(raw: Obj) {
  const trafficCommissionBp = typeof raw.trafficCommissionBp === "number" && Number.isFinite(raw.trafficCommissionBp) ? Math.max(0, Math.min(5000, Math.round(raw.trafficCommissionBp))) : optI(raw.trafficCommissionBp, "trafficCommissionBp");
  const rawProdId = sO(raw, "productId", 80);
  const input = compact({
    skuCode: asSkuCode(sR(raw, "skuCode", 40)), title: sR(raw, "title", 120), patternId: asPatternId(sR(raw, "patternId", 80)), standardMin: optPI(raw.standardMin, "standardMin"),
    yarnBom: raw.yarnBom !== undefined ? parseBom(raw.yarnBom, false) : undefined, wasteRateBp: optBI(raw.wasteRateBp, "wasteRateBp", 0, 10000),
    craftFeeFen: asPositiveFen(reqPI(raw.craftFeeFen, "craftFeeFen")), yarnPoolAccrualFen: asNonNegativeFen(reqNI(raw.yarnPoolAccrualFen, "yarnPoolAccrualFen")), priceFen: asPositiveFen(reqPI(raw.priceFen, "priceFen")),
    saleType: eO(raw, "saleType", ["made_to_order", "ready_stock"] as const), shipMode: parseShipMode(raw.shipMode),
    coverFileIds: saO(raw, "coverFileIds", 20, 300), detailFileIds: saO(raw, "detailFileIds", 30, 300), mainImagePaths: saO(raw, "mainImagePaths", 20, 500), detailImagePaths: saO(raw, "detailImagePaths", 30, 500),
    sortOrder: optIntOrFb(raw.sortOrder), trafficCommissionBp, publishAction: eO(raw, "publishAction", ["save_draft", "pause_before_publish", "submit_publish"] as const) satisfies DoudianPublishAction | undefined,
    riskClass: eO(raw, "riskClass", ["core", "trial"] as const),
    productId: rawProdId ? asProductId(rawProdId) : undefined,
    doudianPriceFen: raw.doudianPriceFen !== undefined ? asPositiveFen(reqPI(raw.doudianPriceFen, "doudianPriceFen")) : undefined,
    ...pickStrs(raw, [["name", 80], ["etaText", 80], ["templateProductId", 64], ["leafCategoryId", 64], ["doudianProductId", 64], ["creatorName", 64], ["applicableAge", 64]] as const),
    ...pickNonNegFens(raw, ["extraAccessoryCostFen", "weaverShipShareFen", "platformOverheadFen", "buyerShipFeeFen", "customEmbroideryExtraFen", "customCraftBonusFen", "royaltyFen", "creatorQcFeeFen"] as const),
    ...pickBools(raw, ["enableCustomEmbroiderySku", "isOnSale", "requiresEnrollment", "autoSyncDoudianStock", "isZeroProfitSku", "isCreatorCollab"] as const),
  });
  return compact({ horizonDays: optBI(raw.horizonDays, "horizonDays", 1, 14), doudianShopId: sO(raw, "doudianShopId", 32), input });
}
export function parseUpsertWeaverProfilePayload(raw: Obj) {
  const addrIn = reqO(raw.sendAddress, "sendAddress");
  const sendAddress = compact({ ...pickStrs(addrIn, [["contactName", 40], ["contactPhone", 32], ["district", 32]] as const), province: sR(addrIn, "province", 32), city: sR(addrIn, "city", 32), detail: sR(addrIn, "detail", 160) });
  let stockBySku: Record<string, number> | undefined;
  if (raw.stockBySku !== undefined && raw.stockBySku !== null && typeof raw.stockBySku === "object" && !Array.isArray(raw.stockBySku)) {
    const ps: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw.stockBySku)) {
      if (typeof v !== "number" || !Number.isFinite(v)) throw vErr(`参数 stockBySku.${k} 必须为有效数字`);
      if (k.trim() && Number.isInteger(v) && v >= 0 && v <= 500) ps[k] = v;
    }
    stockBySku = ps;
  }
  const rawUid = sO(raw, "userId", 80);
  return compact({
    userId: rawUid ? asUserId(rawUid) : undefined,
    phone: sR(raw, "phone", 32), realName: sR(raw, "realName", 40), weaverNo: sR(raw, "weaverNo", 32), regionCode: eO(raw, "regionCode", REGION_CODES), pool: eO(raw, "pool", ["live", "mp"] as const),
    doudianAddrSyncState: eO(raw, "doudianAddrSyncState", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const) satisfies DoudianAddrSyncState | undefined,
    shippingMode: eO(raw, "shippingMode", ["auto_pickup", "self_dropoff"] as const), acceptingOrders: bO(raw, "acceptingOrders"),
    dailyCapacityMin: optBI(raw.dailyCapacityMin, "dailyCapacityMin", 60, 960), creditScore: optBI(raw.creditScore, "creditScore", 0, 130),
    tags: saO(raw, "tags", 20), sendAddress, stockBySku, ...pickStrs(raw, [["nickname", 60], ["doudianShopId", 32], ["bankName", 64], ["bankCardNo", 32]] as const),
  });
}

import crypto from "node:crypto";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, asNonNegativeFen, asPatternId, asPatternModuleId, asPositiveFen, asProductId, asSkuCode, asStyleEnrollmentId, asUserId, asYarnCode } from "@wxtz/shared";
import type { DoudianAddrSyncState, DoudianPublishAction, DoudianShipMode, Fen, PatternDoc, PatternModuleId, RegionCode, SkuCode, StyleEnrollmentDoc, SystemConfigDoc, UserId, YarnBomEntry, YarnCatalogDoc } from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS, assertDoudianDriverAllowedForEntity, extractConfigPayload, getTypedConfig, mergeSystemConfig, readMaskedCloudAlertWebhook, resolveDoudianSettings, saveCloudAlertWebhookConfig, upsertConfigDocAtomic, validateConfigPayload } from "../kit/config.ts";
import type { WarehouseAddressValue } from "../kit/config.ts";
import { timingSafeHexEqual } from "../kit/crypto.ts";
import type { DbAdapter } from "../kit/db.ts";
import { countOccupiedDoudianShopSlots } from "../kit/doudian.ts";
import { styleEnrollmentId } from "../kit/ids.ts";
import { allowEmptyString, compactObject, optionalBoolean, optionalBoundedInt, optionalEnum, optionalInt, optionalNonNegativeInt, optionalPositiveInt, optionalString, optionalStringArray, readPlainRecord, requireArray, requireEnum, requireNonNegativeInt, requirePlainObject, requirePositiveInt, requireString } from "../kit/parse.ts";
import { ADMIN_DEVICE_SESSION_KIND, ADMIN_DEVICE_SESSION_PREFIX, backfillAdminDeviceSessionKinds, findAdminDeviceSessionDocs, isActiveAdminDeviceSession, parseAdminDeviceSessionDoc } from "../kit/resilience.ts";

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

const DEF_DEV_TYPE: DevType = "win11_helper", ALT_DEV_TYPE: DevType = "chrome_ext";
const CFG_WH = "warehouse", BOM_EMPTY_ERR = "款级线材克重 BOM 不能为空";
const setFromSpec = (s: string): ReadonlySet<string> => new Set(s.split(" "));
const REGION_CODES = ["jzh", "north", "sw_ygc", "nw", "south_central"] as const;
const SALE_TYPES = ["made_to_order", "ready_stock"] as const;
const RISK_CLASSES = ["core", "trial"] as const;
const COMMON_STYLE_FENS = "extraAccessoryCostFen weaverShipShareFen royaltyFen creatorQcFeeFen customCraftBonusFen";
const COMMON_STYLE_BOOLS = "autoSyncDoudianStock requiresEnrollment isZeroProfitSku";
const CFG_KEYS = ["doudian", "dispatch", "yarn", "settlementPolicy", "finance", "payment", "authMigration", CFG_WH, "legal"] as const;
const SECTION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  doudian: setFromSpec("driver shipPolicy presaleCoolMin spotCoolMin"),
  dispatch: setFromSpec("dispatchStart dispatchEnd reviewSlaHours miniappHorizonDays douyinHorizonDays cancelFreeHours stallPingHours stallReclaimHours stockClearDays"),
  yarn: setFromSpec("skeinRedeemUnitFen minShipSkeins shippingFeeFen shippingFeeInProvFen shippingFeeCrossProvFen"),
  settlementPolicy: setFromSpec("douyinReturnAdvanceBp"),
  finance: setFromSpec("legalEntityId monthlyRevenueTaxAlertFen taxBrakeFen solePropMonthlyCeilingFen"),
  payment: setFromSpec("mchId oldMchId newMchId selfShipReimbFen"),
  authMigration: setFromSpec("allowOpenidRebind allowUnionidRebind"),
  [CFG_WH]: setFromSpec("contactName contactPhone province city district detail fullAddress returnAddr"),
  legal: setFromSpec("contractVersion contractTitle contractSummary contractBody"),
};
const sha256Hex = (raw: string) => crypto.createHash("sha256").update(raw, "utf8").digest("hex");
const maskRT = (raw: string) => `wxtzrt_****${raw.slice(-4)}`;
const C = COLLECTIONS, vErr = (m: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, m), fErr = (m: string) => new AppError(ERROR_CODES.FORBIDDEN, m);
const strTrim = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const numOr = (v: unknown, fb: number) => (typeof v === "number" ? v : fb);
const hasKeys = (o?: Obj) => Boolean(o && Object.keys(o).length > 0);
const mergeObj = (a?: Obj, b?: Obj): Obj => ({ ...a, ...b });
const optIntOrFb = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : undefined);
const optRawStr = (v: unknown, f: string): string | undefined => { if (v === undefined) return undefined; if (typeof v !== "string") throw vErr(`${f} 须为字符串`); return v; };
const compact = compactObject, readObj = readPlainRecord;
const sO = (o: Obj, k: string, max?: number) => optionalString(o[k], k, max);
const sClear = (o: Obj, k: string, max?: number) => (o[k] === undefined || o[k] === null ? undefined : (optionalString(o[k], k, max) ?? ""));
const sR = (o: Obj, k: string, max?: number) => requireString(o[k], k, max);
const bO = (o: Obj, k: string) => optionalBoolean(o[k], k), nO = (o: Obj, k: string) => optionalNonNegativeInt(o[k], k);
const saO = (o: Obj, k: string, maxI?: number, maxL?: number) => (o[k] !== undefined ? optionalStringArray(o[k], k, maxI, maxL) : undefined);
const eO = <T extends string>(o: Obj, k: string, v: readonly T[]) => optionalEnum(o[k], k, v);
const eR = <T extends string>(o: Obj, k: string, v: readonly T[]) => requireEnum(o[k], k, v);
const eDef = <T extends string>(o: Obj, k: string, fb: T, v: readonly T[]) => requireEnum(o[k] ?? fb, k, v);
const piR = (o: Obj, k: string) => requirePositiveInt(o[k], k), niR = (o: Obj, k: string) => requireNonNegativeInt(o[k], k);
const piO = (o: Obj, k: string) => optionalPositiveInt(o[k], k), iO = (o: Obj, k: string) => optionalInt(o[k], k);
const biO = (o: Obj, k: string, min: number, max: number) => optionalBoundedInt(o[k], k, min, max);
const posFenR = (o: Obj, k: string) => asPositiveFen(piR(o, k)), nnFenR = (o: Obj, k: string) => asNonNegativeFen(niR(o, k));
const reqO = requirePlainObject, reqA = requireArray, reqPI = requirePositiveInt;
const mapObjList = <T>(raw: unknown, name: string, fn: (o: Obj, p: string) => T): T[] =>
  reqA(raw, name).map((it, i) => { const p = `${name}[${i}]`; return fn(reqO(it, p), p); });
const optReqId = <T>(raw: Obj, k: string, brand: (s: string) => T): T | undefined => (raw[k] !== undefined ? brand(sR(raw, k)) : undefined);
const pickSpec = <V>(raw: Obj, spec: string, read: (v: unknown, k: string, arg?: number) => V | undefined): Obj => {
  const out: Obj = {};
  for (const tok of spec.split(" ")) {
    if (!tok) continue;
    const [k, lim] = tok.split(":");
    const v = read(raw[k!], k!, lim ? Number(lim) : undefined);
    if (v !== undefined) out[k!] = v;
  }
  return out;
};
const pickStrs = (raw: Obj, spec: string) => pickSpec(raw, spec, optionalString) as Record<string, string | undefined>;
const pickBools = (raw: Obj, spec: string) => pickSpec(raw, spec, optionalBoolean) as Record<string, boolean | undefined>;
const pickNonNegs = (raw: Obj, spec: string) => pickSpec(raw, spec, optionalNonNegativeInt) as Record<string, number | undefined>;
const pickNonNegFens = (raw: Obj, spec: string) =>
  pickSpec(raw, spec, (v, k) => { const n = optionalNonNegativeInt(v, k); return n !== undefined ? asNonNegativeFen(n) : undefined; }) as Record<string, Fen | undefined>;
export const resolveExpectedAdminPasscode = (adminPasscode?: string) => (adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();
export function buildAdminSessionClaims(sub: string, exp: number, extra?: { deviceId?: string; passcodeFp?: string }): Claims {
  return compact({ sub, role: "admin", exp, deviceId: extra?.deviceId || undefined, passcodeFp: extra?.passcodeFp || undefined });
}
function readDevSessDoc(doc: SystemConfigDoc): DevSess {
  const { hasInvalidExpiresAt: _inv, hasStructuredValue: _sv, hasLegacyAuthFields: _la, ...fields } = parseAdminDeviceSessionDoc(doc);
  return fields;
}
const DEFAULT_DEV_LABEL = "win11-workstation", DEFAULT_ADMIN_SUB = "usr_admin_01", AUTHOR_DEF = "usr_admin";
const subOrDef = (v: DevSess) => v.sub || DEFAULT_ADMIN_SUB;
const normDevType = (t?: DevType): DevType => (t === ALT_DEV_TYPE ? ALT_DEV_TYPE : DEF_DEV_TYPE);
const isWebLabel = (s?: string) => Boolean(s && /^(admin[-_]?web|web[-_]?console|browser)/i.test(s));
const replacedSuffix = (ids: string[]) => (ids.length > 0 ? `（替换 ${ids.length} 台同名旧会话）` : "");
const newRefreshToken = () => `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`;
const deviceSessionKey = (deviceId: string) => `${ADMIN_DEVICE_SESSION_PREFIX}${deviceId}`;
const stripDevPrefix = (id: string) => id.slice(ADMIN_DEVICE_SESSION_PREFIX.length);
const buildDeviceSessionDoc = (key: string, value: Obj, updatedAt: number): SystemConfigDoc =>
  ({ _id: key, kind: ADMIN_DEVICE_SESSION_KIND, updatedAt, value });
async function revokeDeviceSessionRecord(
  db: DbAdapter, deviceId: string, now: number, opts?: { onlyIfActive?: boolean; onDeviceRevoked?: (id: string) => void },
): Promise<boolean> {
  const key = deviceSessionKey(deviceId);
  const res = await db.atomicUpdate<SystemConfigDoc>(
    C.CONFIG, key,
    opts?.onlyIfActive ? (cur) => readDevSessDoc(cur).revoked !== true : () => true,
    (cur) => buildDeviceSessionDoc(key, { ...readDevSessDoc(cur), ...readObj(cur.value), revoked: true }, now),
  );
  opts?.onDeviceRevoked?.(deviceId);
  return res.updated;
}
export async function persistNewDeviceSession(db: DbAdapter, opts: { operatorSub: string; passcodeFp?: string; now: number; deviceLabel?: string; deviceType?: DevType }) {
  const deviceId = `dev_${crypto.randomBytes(8).toString("hex")}`, refreshToken = newRefreshToken();
  const refreshExpiresAt = opts.now + DEVICE_SESSION_TTL_MS, deviceLabel = (opts.deviceLabel ?? DEFAULT_DEV_LABEL).trim().slice(0, 64) || DEFAULT_DEV_LABEL;
  const tokenPreview = maskRT(refreshToken), deviceType: DevType = opts.deviceType ?? DEF_DEV_TYPE;
  const { inserted } = await db.insert<SystemConfigDoc>(C.CONFIG, buildDeviceSessionDoc(deviceSessionKey(deviceId), {
    sub: opts.operatorSub, tokenHash: sha256Hex(refreshToken), ...(opts.passcodeFp ? { passcodeFingerprint: opts.passcodeFp } : {}),
    deviceLabel, deviceType, tokenPreview, expiresAt: refreshExpiresAt, revoked: false, createdAt: opts.now, lastRefreshedAt: opts.now,
  }, opts.now));
  if (!inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, "设备会话编号冲突，请重试");
  return { deviceId, deviceLabel, deviceType, tokenPreview, createdAt: opts.now, refreshToken, refreshExpiresAt };
}
export async function revokeMatchingActiveDeviceSessions(
  db: DbAdapter, opts: { now: number; keepDeviceId?: string; sub?: string; deviceType?: DevType; deviceLabel?: string; revokeAllActive?: boolean; onDeviceRevoked?: (id: string) => void },
): Promise<string[]> {
  await backfillAdminDeviceSessionKinds(db, { nowUtcMs: opts.now });
  const docs = await findAdminDeviceSessionDocs(db), revokedIds: string[] = [];
  for (const doc of docs) {
    if (!isActiveAdminDeviceSession(doc, opts.now)) continue;
    const deviceId = stripDevPrefix(doc._id), val = readDevSessDoc(doc);
    if (opts.keepDeviceId && deviceId === opts.keepDeviceId) continue;
    if (!opts.revokeAllActive) {
      if (val.sub !== opts.sub || normDevType(val.deviceType) !== opts.deviceType || (val.deviceLabel ?? DEFAULT_DEV_LABEL) !== opts.deviceLabel) continue;
      if (opts.keepDeviceId) {
        const docCreatedAt = numOr(val.createdAt, doc.updatedAt ?? 0);
        if (docCreatedAt > opts.now || (docCreatedAt === opts.now && deviceId > opts.keepDeviceId)) continue;
      }
    }
    if (await revokeDeviceSessionRecord(db, deviceId, opts.now, { onlyIfActive: true, onDeviceRevoked: opts.onDeviceRevoked })) revokedIds.push(deviceId);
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
  const { p, now } = opts, sub = sO(p, "operatorId", 64) ?? DEFAULT_ADMIN_SUB, passcode = sR(p, "passcode", 256);
  opts.assertNotRateLimited(sub);
  if (!opts.checkPasscode(passcode)) { opts.onFailure(sub); throw fErr("运营口令错误"); }
  opts.onSuccess(sub);
  const issueRT = bO(p, "issueRefreshToken"), persist = bO(p, "persistDevice"), deviceType = eO(p, "deviceType", ADMIN_DEVICE_TYPES), devName = sO(p, "deviceName", 64), devLabel = sO(p, "deviceLabel", 64);
  const isWeb = isWebLabel(devLabel);
  const shouldPersist = issueRT === false || persist === false ? false : issueRT === true || persist === true || deviceType !== undefined || devName !== undefined ? true : !isWeb;
  if (!shouldPersist) {
    const exp = now + ADMIN_JWT_TTL_MS, token = opts.signJwt(buildAdminSessionClaims(sub, exp, { passcodeFp: opts.passcodeFp }));
    await opts.recordAudit({ actorUserId: sub, summary: "运营后台网页口令登录签发短效管理凭证（不落库 30 天设备会话）" });
    return { token, expiresAt: exp, sub };
  }
  const { payload, dev, replacedDeviceIds } = await issueAndReplaceDevice(db, { sub, now, passcodeFp: opts.passcodeFp, deviceLabel: devName ?? devLabel, deviceType: deviceType ?? DEF_DEV_TYPE, replaceExisting: bO(p, "replaceExisting") ?? !isWeb, onDeviceRevoked: opts.onDeviceRevoked, signJwt: opts.signJwt });
  await opts.recordAudit({ actorUserId: sub, targetId: dev.deviceId, summary: `运营后台口令登录签发短效凭证与 30 天可吊销设备续期凭证${replacedSuffix(replacedDeviceIds)}` });
  return payload;
}
export async function issueDeviceSessionWorkflow(
  db: DbAdapter, opts: { p: Obj; adminSub: string; now: number; passcodeFp?: string; onDeviceRevoked: (id: string) => void; signJwt: (c: Claims) => string },
) {
  const deviceLabel = sO(opts.p, "deviceLabel", 64) ?? DEFAULT_DEV_LABEL, deviceType = eO(opts.p, "deviceType", ADMIN_DEVICE_TYPES) ?? DEF_DEV_TYPE;
  const replaceExisting = bO(opts.p, "replaceExisting") ?? !isWebLabel(deviceLabel);
  const { payload, dev, replacedDeviceIds } = await issueAndReplaceDevice(db, { sub: opts.adminSub, now: opts.now, passcodeFp: opts.passcodeFp, deviceLabel, deviceType, replaceExisting, onDeviceRevoked: opts.onDeviceRevoked, signJwt: opts.signJwt });
  return { data: payload, targetId: dev.deviceId, summary: `签发插件一键配对设备凭证 ${dev.deviceId} (${deviceType})${replacedSuffix(replacedDeviceIds)}` };
}
export async function revokeDeviceSessionWorkflow(
  db: DbAdapter, opts: { p: Obj; now: number; onDeviceRevoked: (id: string) => void },
): Promise<{ data: { revoked: boolean; deviceId?: string; revokedCount?: number; revokedDeviceIds?: string[]; keptDeviceId?: string }; targetId: string; summary: string }> {
  if (bO(opts.p, "revokeAll") === true) {
    const keepDeviceId = sO(opts.p, "keepDeviceId", 64), revokedDeviceIds = await revokeMatchingActiveDeviceSessions(db, { now: opts.now, revokeAllActive: true, ...(keepDeviceId ? { keepDeviceId } : {}), onDeviceRevoked: opts.onDeviceRevoked });
    return { data: { revoked: revokedDeviceIds.length > 0, revokedCount: revokedDeviceIds.length, revokedDeviceIds, ...(keepDeviceId ? { keptDeviceId: keepDeviceId } : {}) }, targetId: keepDeviceId ?? "all", summary: `批量吊销 ${revokedDeviceIds.length} 台多余授权设备${keepDeviceId ? `（保留 ${keepDeviceId}）` : ""}` };
  }
  const deviceId = sR(opts.p, "deviceId", 64);
  const revoked = await revokeDeviceSessionRecord(db, deviceId, opts.now, { onDeviceRevoked: opts.onDeviceRevoked });
  return { data: { revoked, deviceId }, targetId: deviceId, summary: revoked ? `已吊销插件设备凭证 ${deviceId}` : `吊销设备凭证 ${deviceId}（未找到）` };
}
export async function listSanitizedDeviceSessions(db: DbAdapter, now: number) {
  return (await findAdminDeviceSessionDocs(db)).map((doc) => {
    const deviceId = stripDevPrefix(doc._id), v = readDevSessDoc(doc);
    const issuedAt = numOr(v.createdAt, doc.updatedAt ?? 0), expiresAt = numOr(v.expiresAt, 0), revoked = Boolean(v.revoked);
    return {
      deviceId, name: v.deviceLabel || DEFAULT_DEV_LABEL, deviceType: normDevType(v.deviceType),
      sub: subOrDef(v), tokenPreview: v.tokenPreview || `wxtzrt_****${deviceId.slice(-4)}`,
      issuedAt, expiresAt, lastSeenAt: numOr(v.lastRefreshedAt, issuedAt), active: isActiveAdminDeviceSession(doc, now), revoked,
    };
  }).sort((a, b) => b.issuedAt - a.issuedAt || a.deviceId.localeCompare(b.deviceId));
}
export async function rotateAdminDeviceSession(
  db: DbAdapter, opts: { deviceId: string; refreshToken: string; now: number; expectedPasscodeLength: number; expectedPasscodeFp?: string; hasPasscodeConfig: boolean; isProd: boolean; onFailure: () => void; onSuccess: () => void },
) {
  const fail = (m: string): never => { opts.onFailure(); throw fErr(m); };
  const incomingHash = sha256Hex(opts.refreshToken), key = deviceSessionKey(opts.deviceId), doc = await db.get<SystemConfigDoc>(C.CONFIG, key), val = doc ? readDevSessDoc(doc) : undefined;
  const isLive = (v: DevSess) => v.revoked !== true && typeof v.expiresAt === "number" && v.expiresAt > opts.now;
  const matchCur = (v: DevSess) => typeof v.tokenHash === "string" && timingSafeHexEqual(incomingHash, v.tokenHash);
  const matchPrev = (v: DevSess) => typeof v.prevTokenHash === "string" && typeof v.prevTokenGraceUntil === "number" && opts.now <= v.prevTokenGraceUntil && timingSafeHexEqual(incomingHash, v.prevTokenHash);
  if (!val || !isLive(val) || typeof val.tokenHash !== "string") fail("设备免密续期凭证已过期或已吊销，请重新登录");
  const matchedCur = matchCur(val!);
  if (!matchedCur && !matchPrev(val!)) fail("设备续期凭证校验失败，请重新登录");
  let verifiedFp: string | undefined;
  if (Boolean(val!.passcodeFingerprint) || opts.isProd || opts.hasPasscodeConfig) {
    if (opts.expectedPasscodeLength < 8 || !opts.expectedPasscodeFp) throw fErr("未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），拒绝续期设备凭证");
    verifiedFp = opts.expectedPasscodeFp;
    if (!val!.passcodeFingerprint || !timingSafeHexEqual(verifiedFp, val!.passcodeFingerprint)) throw fErr("运营口令已变更，旧设备凭证已自动失效，请重新登录");
  }
  const nextRT = newRefreshToken(), nextExp = opts.now + DEVICE_SESSION_TTL_MS, nextHash = sha256Hex(nextRT);
  const rotated = await db.atomicUpdate<SystemConfigDoc>(
    C.CONFIG, key, (cur) => { const cv = readDevSessDoc(cur); return isLive(cv) && (matchedCur ? matchCur(cv) : matchPrev(cv)); },
    (cur) => {
      const cv = readDevSessDoc(cur);
      return buildDeviceSessionDoc(key, {
        sub: subOrDef(cv), tokenHash: nextHash, prevTokenHash: matchedCur ? cv.tokenHash : cv.prevTokenHash,
        prevTokenGraceUntil: matchedCur ? opts.now + REFRESH_TOKEN_GRACE_MS : cv.prevTokenGraceUntil,
        ...(verifiedFp ? { passcodeFingerprint: verifiedFp } : cv.passcodeFingerprint ? { passcodeFingerprint: cv.passcodeFingerprint } : {}),
        deviceLabel: typeof cv.deviceLabel === "string" ? cv.deviceLabel : DEFAULT_DEV_LABEL, deviceType: normDevType(cv.deviceType),
        tokenPreview: maskRT(nextRT), expiresAt: nextExp, revoked: false, createdAt: numOr(cv.createdAt, opts.now), lastRefreshedAt: opts.now,
      }, opts.now);
    },
  );
  if (!rotated.updated || !rotated.doc) fail("设备凭证已吊销或已被并发刷新，请重新登录");
  opts.onSuccess();
  const finalSub = subOrDef(readDevSessDoc(rotated.doc!)), exp = opts.now + ADMIN_JWT_TTL_MS;
  return { claims: buildAdminSessionClaims(finalSub, exp, { deviceId: opts.deviceId, ...(verifiedFp ? { passcodeFp: verifiedFp } : {}) }), expiresAt: exp, sub: finalSub, deviceId: opts.deviceId, refreshToken: nextRT, refreshExpiresAt: nextExp };
}
export function expandRegionGatesToActiveRegions(rawGates: unknown): RegionCode[] {
  if (!Array.isArray(rawGates)) return [];
  const out = new Set<RegionCode>();
  for (const item of rawGates) {
    const rec = readObj(item);
    if (rec.open !== true || typeof rec.key !== "string") continue;
    const k = rec.key.trim();
    if (k === "national") { out.add("north"); out.add("sw_ygc"); out.add("nw"); }
    else if (REGION_CODES.includes(k as RegionCode)) out.add(k as RegionCode);
  }
  return [...out];
}
export async function buildSettingsSnapshot<TBagStickers>(db: DbAdapter, opts: { now: number; legalEntityId?: string; wxpayMchId?: string; bagStickers: TBagStickers; computeMonthSalesFen: (id: string) => Promise<number> }) {
  const [cfgs, devices, d1SlotsUsed, d2SlotsUsed, alertWebhook] = await Promise.all([
    Promise.all(CFG_KEYS.map((k) => getTypedConfig(db, k))),
    listSanitizedDeviceSessions(db, opts.now), countOccupiedDoudianShopSlots(db, "D1"), countOccupiedDoudianShopSlots(db, "D2"), readMaskedCloudAlertWebhook(db),
  ]);
  const [doudianCfg, dispatchCfg, yarnCfg, settleCfg, finCfg, payCfg, authCfg, whCfg, legalCfg] = cfgs as [Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj];
  const D = DEFAULT_SETTINGS_VALUES, legalEntityId = strTrim(finCfg.legalEntityId) || opts.legalEntityId?.trim() || D.finance.legalEntityId;
  const currentMonthSalesFen = await opts.computeMonthSalesFen(legalEntityId);
  const mchOr = (k: "oldMchId" | "newMchId", ent: string) =>
    typeof payCfg[k] === "string" ? payCfg[k] : (legalEntityId === ent && typeof payCfg.mchId === "string" ? payCfg.mchId : D.payment[k]);
  const oldMchId = mchOr("oldMchId", "sole_prop"), newMchId = mchOr("newMchId", "ltd");
  const cleanOldMchId = oldMchId.trim(), cleanNewMchId = newMchId.trim(), candidateMch = strTrim(payCfg.mchId) || opts.wxpayMchId?.trim() || "";
  const activeMchId = legalEntityId === "ltd" && !cleanNewMchId ? (candidateMch && (!cleanOldMchId || candidateMch !== cleanOldMchId) ? candidateMch : "") : (candidateMch || D.payment.mchId);
  const isProd = process.env.NODE_ENV === "production", whF = (f: keyof WarehouseAddressValue) => strTrim(whCfg[f]) || (isProd ? "" : String(DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS[f] ?? ""));
  const wh: WarehouseAddressValue = { contactName: whF("contactName"), contactPhone: whF("contactPhone"), province: whF("province"), city: whF("city"), district: whF("district"), detail: whF("detail") };
  const fillFrom = <T extends object, K extends keyof T>(src: Obj, def: T, keys: readonly K[]): Pick<T, K> => {
    const out = {} as Pick<T, K>;
    for (const k of keys) out[k] = (src[k as string] ?? def[k]) as T[K];
    return out;
  };
  return {
    doudian: resolveDoudianSettings(doudianCfg), dispatch: { ...D.dispatch, ...dispatchCfg },
    yarn: { ...fillFrom(yarnCfg, D.yarn, ["skeinRedeemUnitFen", "minShipSkeins", "shippingFeeFen"]), shippingFeeInProvFen: (yarnCfg.shippingFeeInProvFen ?? yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeInProvFen) as number, shippingFeeCrossProvFen: (yarnCfg.shippingFeeCrossProvFen ?? yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeCrossProvFen) as number },
    settlementPolicy: fillFrom(settleCfg, D.settlementPolicy, ["douyinReturnAdvanceBp"]),
    entity: { legalEntityId, activeMchId, oldMchId, newMchId, selfShipReimbFen: (payCfg.selfShipReimbFen ?? D.payment.selfShipReimbFen) as number, allowOpenidRebind: authCfg.allowOpenidRebind === true, allowUnionidRebind: authCfg.allowUnionidRebind === true, currentMonthSalesFen, ...fillFrom(finCfg, D.finance, ["monthlyRevenueTaxAlertFen", "taxBrakeFen", "solePropMonthlyCeilingFen"]), d1SlotsUsed, d2SlotsUsed, doudianSlotLimit: 500 },
    [CFG_WH]: { ...wh, returnAddr: strTrim(whCfg.fullAddress) || `${wh.province}${wh.city}${wh.district}${wh.detail}` },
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
    const obj = reqO(opts.body[sec], sec), patch: Obj = {};
    for (const [k, v] of Object.entries(obj)) { if (!allowed.has(k)) throw vErr(`配置分区 ${sec} 包含未知字段：${k}`); if (v !== undefined) patch[k] = v; }
    rawPatches[sec] = patch;
  }
  const keysToLoad = new Set(provided);
  for (const [a, b] of [["finance", "payment"], ["doudian", "finance"]] as const) if (keysToLoad.has(a) || keysToLoad.has(b)) { keysToLoad.add(a); keysToLoad.add(b); }
  const ex: Record<string, Obj> = {};
  await Promise.all([...keysToLoad].map(async (k) => { ex[k] = await getTypedConfig(db, k); }));
  const D = DEFAULT_SETTINGS_VALUES, planned: Array<{ key: string; patch: Obj }> = [];
  const normEntity = (v: unknown) => strTrim(v) || opts.fallbackLegalEntityId?.trim() || D.finance.legalEntityId;
  const effEntity = normEntity(mergeObj(ex.finance, rawPatches.finance).legalEntityId);
  if (keysToLoad.has("doudian") || keysToLoad.has("finance")) {
    assertDoudianDriverAllowedForEntity(mergeObj(ex.doudian, rawPatches.doudian).driver ?? D.doudian.driver, effEntity);
  }
  const orderedSecs = [...(effEntity === "ltd" ? ["finance", "doudian"] : ["doudian", "finance"]), "dispatch", "yarn", "settlementPolicy", "authMigration", "legal"] as const;
  const secDefs: Record<string, Obj> = {
    dispatch: { dispatchStart: D.dispatch.dispatchStart, dispatchEnd: D.dispatch.dispatchEnd },
    finance: { monthlyRevenueTaxAlertFen: D.finance.monthlyRevenueTaxAlertFen, taxBrakeFen: D.finance.taxBrakeFen, solePropMonthlyCeilingFen: D.finance.solePropMonthlyCeilingFen },
  };
  for (const sec of orderedSecs) {
    const patch = rawPatches[sec];
    if (!patch || !hasKeys(patch)) continue;
    validateConfigPayload(sec, { ...secDefs[sec], ...ex[sec], ...patch });
    planned.push({ key: sec, patch });
  }
  const syncMch = Boolean(rawPatches.payment?.oldMchId !== undefined || rawPatches.payment?.newMchId !== undefined || rawPatches.finance?.legalEntityId !== undefined);
  let clearPaymentMchPatch: Obj | null = null;
  if (rawPatches.payment || syncMch) {
    const pp: Obj = { ...rawPatches.payment };
    if (pp.mchId === undefined && syncMch) {
      const mPay = mergeObj(ex.payment, pp), prevEffE = normEntity(ex.finance?.legalEntityId);
      const prevMchId = strTrim(ex.payment?.mchId), effO = strTrim(mPay.oldMchId), effN = strTrim(mPay.newMchId);
      if (effEntity === "ltd") {
        if (effN) pp.mchId = effN;
        else {
          if (pp.oldMchId === undefined && !effO && prevEffE === "sole_prop" && prevMchId) pp.oldMchId = prevMchId;
          if (hasKeys(pp) || prevMchId) clearPaymentMchPatch = pp;
        }
      } else if (effO) pp.mchId = effO;
    }
    if (clearPaymentMchPatch) {
      const nextPay = mergeObj(ex.payment, clearPaymentMchPatch);
      delete nextPay.mchId;
      validateConfigPayload("payment", nextPay);
    } else if (hasKeys(pp)) {
      validateConfigPayload("payment", mergeObj(ex.payment, pp));
      planned.push({ key: "payment", patch: pp });
    }
  }
  let partialWh: Obj | null = null;
  if (hasKeys(rawPatches[CFG_WH])) {
    const whReq = ["contactName", "contactPhone", "province", "city", "district"] as const;
    const rawWh = { ...rawPatches[CFG_WH] }, exWh = ex[CFG_WH] ?? {}, baseWh: Obj = {};
    for (const f of [...whReq, "detail", "fullAddress"] as const) if (strTrim(exWh[f])) baseWh[f] = strTrim(exWh[f]);
    const retRaw = rawWh.returnAddr; delete rawWh.returnAddr;
    if (retRaw !== undefined) { const cr = requireString(retRaw, "warehouse.returnAddr", 300); rawWh.fullAddress = cr; if (rawWh.detail === undefined) rawWh.detail = cr.slice(0, 256); }
    const mWh = mergeObj(baseWh, rawWh);
    if (whReq.some((f) => mWh[f] !== undefined)) { validateConfigPayload(CFG_WH, mWh); planned.push({ key: CFG_WH, patch: rawWh }); }
    else { if (mWh.fullAddress !== undefined) requireString(mWh.fullAddress, "warehouse.fullAddress", 300); if (mWh.detail !== undefined) requireString(mWh.detail, "warehouse.detail", 256); partialWh = rawWh; }
  }
  if (planned.length === 0 && !partialWh && !clearPaymentMchPatch) throw vErr("提交的配置分区未包含任何有效变更字段");
  const updatedSections: string[] = [];
  for (const item of planned) {
    await mergeSystemConfig(db, item.key, item.patch, opts.now, undefined, opts.adminSub, { ordinaryOnly: true, ...(opts.fallbackLegalEntityId ? { fallbackLegalEntityId: opts.fallbackLegalEntityId } : {}) });
    updatedSections.push(item.key);
  }
  const applyAtomicCfg = async (key: string, build: (prev: SystemConfigDoc | null) => Obj) => {
    await upsertConfigDocAtomic(db, key, (prevDoc) => {
      const merged = build(prevDoc);
      return { ...merged, _id: key, value: merged, updatedBy: opts.adminSub, updatedAt: opts.now };
    });
    updatedSections.push(key);
  };
  if (clearPaymentMchPatch) {
    await applyAtomicCfg("payment", (prevDoc) => {
      const merged: Obj = { selfShipReimbFen: D.payment.selfShipReimbFen, ...extractConfigPayload(prevDoc), ...clearPaymentMchPatch };
      const liveNewMch = strTrim(merged.newMchId);
      if (liveNewMch) merged.mchId = liveNewMch; else delete merged.mchId;
      validateConfigPayload("payment", merged);
      return merged;
    });
  }
  if (partialWh) await applyAtomicCfg(CFG_WH, (prevDoc) => mergeObj(extractConfigPayload(prevDoc), partialWh!));
  return { updatedSections };
}
export async function updateAlertWebhookConfig(db: DbAdapter, opts: { rawUrl: unknown; rawEnabled: unknown; now: number; adminSub: string }) {
  const url = opts.rawUrl !== undefined ? (typeof opts.rawUrl === "string" ? opts.rawUrl.trim().slice(0, 600) : allowEmptyString(opts.rawUrl, "url")) : undefined;
  return { view: await saveCloudAlertWebhookConfig(db, compact({ url, enabled: optionalBoolean(opts.rawEnabled, "enabled") }), opts.now, opts.adminSub), cleared: url === "" };
}
export function prepareSetConfigInput(p: Obj) {
  const key = sR(p, "key", 80), value = reqO(p.value, "value");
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
  const list = mapObjList(steps, prefix, (s, p) => compact({ rowNo: reqPI(s.rowNo, `${p}.rowNo`), text: sR(s, "text"), stitchCount: optionalNonNegativeInt(s.stitchCount, `${p}.stitchCount`), note: optRawStr(s.note, `${p}.note`), imageFileId: optRawStr(s.imageFileId, `${p}.imageFileId`), videoId: optRawStr(s.videoId, `${p}.videoId`) || undefined }));
  if (list.length === 0) throw vErr(`${prefix} 至少包含 1 步针法说明`);
  return list;
}
function parseBom(rawBom: unknown, allowEmpty: boolean): YarnBomEntry[] {
  if (rawBom === null || rawBom === undefined) { if (allowEmpty) return []; throw vErr(BOM_EMPTY_ERR); }
  const list = mapObjList(rawBom, "yarnBom", (b, p) => compact({ yarnCode: asYarnCode(sR(b, "yarnCode")), netWeightG: reqPI(b.netWeightG, `${p}.netWeightG`), slotKey: b.slotKey !== undefined ? sR(b, "slotKey") : undefined }));
  if (!allowEmpty && list.length === 0) throw vErr(BOM_EMPTY_ERR);
  return list;
}
export function parseUpsertYarnPayload(raw: Obj): YarnCatalogDoc {
  const itemType = eR(raw, "itemType", ["yarn", "accessory_kit", "material_pack"] as const), status = eDef(raw, "status", "active", ["active", "out_of_stock", "archived"] as const), unitWeightG = niR(raw, "unitWeightG");
  if (itemType === "yarn" && unitWeightG <= 0) throw vErr("毛线单团克重须为正整数克");
  const packItems = raw.packItems !== undefined ? mapObjList(raw.packItems, "packItems", (o, p) => ({ yarnCode: asYarnCode(sR(o, "yarnCode")), qty: reqPI(o.qty, `${p}.qty`) })) : undefined;
  return compact({ _id: asYarnCode(sR(raw, "_id")), name: sR(raw, "name"), brand: allowEmptyString(raw.brand, "brand", ""), itemType, isBase12: Boolean(raw.isBase12), isMaterialPack: Boolean(raw.isMaterialPack || itemType === "material_pack"), packItems, unitWeightG, unitCostFen: status === "active" ? posFenR(raw, "unitCostFen") : nnFenR(raw, "unitCostFen"), supplierId: sO(raw, "supplierId") ?? "SUP_JZH_MAIN", supplierSkuCode: sR(raw, "supplierSkuCode"), status });
}
export function parseUpsertPatternModulePayload(raw: Obj) {
  return compact({ _id: asPatternModuleId(sR(raw, "_id")), name: sR(raw, "name"), category: eR(raw, "category", ["body", "head", "outfit", "accessory", "joint"] as const), standardMin: piR(raw, "standardMin"), yarnBom: parseBom(raw.yarnBom, true), extraAccessoryCostFen: raw.extraAccessoryCostFen !== undefined ? nnFenR(raw, "extraAccessoryCostFen") : undefined, steps: parseSteps(raw.steps, "图解部件 steps"), authorUserId: sO(raw, "authorUserId") ?? AUTHOR_DEF, status: eDef(raw, "status", "approved", ["draft", "approved", "archived"] as const) });
}
export function parseUpsertPatternPayload(raw: Obj) {
  const parts = raw.parts !== null && raw.parts !== undefined ? mapObjList(raw.parts, "parts", (o, p) => { const rawModId = sO(o, "moduleId"); return compact({ partName: sR(o, "partName"), moduleId: rawModId ? asPatternModuleId(rawModId) : undefined, steps: parseSteps(o.steps, `${p}.steps`) }); }) : undefined;
  const sourceModuleIds: PatternModuleId[] | undefined = saO(raw, "sourceModuleIds")?.map((mid) => asPatternModuleId(mid));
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
  return compact({ _id: optReqId(raw, "_id", asPatternId), skuCode: asSkuCode(sR(raw, "skuCode")), version: piR({ version: raw.version ?? 1 }, "version"), sourceModuleIds, parts: parts satisfies PatternDoc["parts"] | undefined, colorSlotOverridesByModule, authorUserId: sO(raw, "authorUserId") ?? AUTHOR_DEF, copyrightDocId: sO(raw, "copyrightDocId") || undefined, status: eDef(raw, "status", "approved", ["draft", "approved"] as const) });
}
export function parseUpsertStylePayload(raw: Obj) {
  const _id = sO(raw, "_id"), skuCode = sO(raw, "skuCode");
  if (!_id && !skuCode) throw vErr("参数 skuCode 不能为空");
  return compact({
    _id: _id ? asSkuCode(_id) : undefined, skuCode: skuCode ? asSkuCode(skuCode) : undefined, name: sR(raw, "name"), standardMin: piR(raw, "standardMin"), patternId: asPatternId(sR(raw, "patternId")), yarnBom: parseBom(raw.yarnBom, false),
    riskClass: eO(raw, "riskClass", RISK_CLASSES), ownerType: eO(raw, "ownerType", ["platform", "creator"] as const), qcOwner: eO(raw, "qcOwner", ["reviewer_or_admin", "creator_led"] as const),
    status: eO(raw, "status", ["draft", "active", "archived"] as const), trafficCommissionBp: biO(raw, "trafficCommissionBp", 0, 10000), wasteRateBp: iO(raw, "wasteRateBp"),
    yarnPoolAccrualFen: nnFenR(raw, "yarnPoolAccrualFen"), craftFeeFen: posFenR(raw, "craftFeeFen"),
    ...pickSpec(raw, "creatorUserId tutorialVideoUrl doudianProductId:64 licenseDocId", (_v, k, max) => sClear(raw, k, max)),
    ...pickNonNegFens(raw, COMMON_STYLE_FENS),
    ...pickNonNegs(raw, "enrollmentQuota enrollmentMinOrderCount"),
    ...pickBools(raw, COMMON_STYLE_BOOLS),
  });
}
export function parseUpsertProductPayload(raw: Obj) {
  return compact({
    _id: optReqId(raw, "_id", asProductId), skuCode: asSkuCode(sR(raw, "skuCode")),
    saleType: eDef(raw, "saleType", "made_to_order", SALE_TYPES), title: sR(raw, "title"), priceFen: posFenR(raw, "priceFen"),
    buyerShipFeeFen: raw.buyerShipFeeFen !== undefined ? asNonNegativeFen(nO(raw, "buyerShipFeeFen") ?? 0) : undefined, coverFileIds: saO(raw, "coverFileIds"), detailFileIds: saO(raw, "detailFileIds"), etaText: sClear(raw, "etaText"), sortOrder: optIntOrFb(raw.sortOrder), isOnSale: bO(raw, "isOnSale"),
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
  const trafficCommissionBp = typeof raw.trafficCommissionBp === "number" && Number.isFinite(raw.trafficCommissionBp) ? Math.max(0, Math.min(5000, Math.round(raw.trafficCommissionBp))) : iO(raw, "trafficCommissionBp");
  const rawProdId = sO(raw, "productId", 80);
  const input = compact({
    skuCode: asSkuCode(sR(raw, "skuCode", 40)), title: sR(raw, "title", 120), patternId: asPatternId(sR(raw, "patternId", 80)), standardMin: piO(raw, "standardMin"),
    yarnBom: raw.yarnBom !== undefined ? parseBom(raw.yarnBom, false) : undefined, wasteRateBp: biO(raw, "wasteRateBp", 0, 10000),
    craftFeeFen: posFenR(raw, "craftFeeFen"), yarnPoolAccrualFen: nnFenR(raw, "yarnPoolAccrualFen"), priceFen: posFenR(raw, "priceFen"),
    saleType: eO(raw, "saleType", SALE_TYPES), shipMode: parseShipMode(raw.shipMode),
    coverFileIds: saO(raw, "coverFileIds", 20, 300), detailFileIds: saO(raw, "detailFileIds", 30, 300), mainImagePaths: saO(raw, "mainImagePaths", 20, 500), detailImagePaths: saO(raw, "detailImagePaths", 30, 500),
    sortOrder: optIntOrFb(raw.sortOrder), trafficCommissionBp, publishAction: eO(raw, "publishAction", ["save_draft", "pause_before_publish", "submit_publish"] as const) satisfies DoudianPublishAction | undefined,
    riskClass: eO(raw, "riskClass", RISK_CLASSES), productId: rawProdId ? asProductId(rawProdId) : undefined,
    doudianPriceFen: raw.doudianPriceFen !== undefined ? posFenR(raw, "doudianPriceFen") : undefined,
    ...pickStrs(raw, "name:80 etaText:80 templateProductId:64 leafCategoryId:64 doudianProductId:64 creatorName:64 applicableAge:64"),
    ...pickNonNegFens(raw, `${COMMON_STYLE_FENS} platformOverheadFen buyerShipFeeFen customEmbroideryExtraFen`),
    ...pickBools(raw, `${COMMON_STYLE_BOOLS} enableCustomEmbroiderySku isOnSale isCreatorCollab`),
  });
  return compact({ horizonDays: biO(raw, "horizonDays", 1, 14), doudianShopId: sO(raw, "doudianShopId", 32), input });
}
export function parseUpsertWeaverProfilePayload(raw: Obj) {
  const addrIn = reqO(raw.sendAddress, "sendAddress");
  const sendAddress = compact({ ...pickStrs(addrIn, "contactName:40 contactPhone:32 district:32"), province: sR(addrIn, "province", 32), city: sR(addrIn, "city", 32), detail: sR(addrIn, "detail", 160) });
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
    dailyCapacityMin: biO(raw, "dailyCapacityMin", 60, 960), creditScore: biO(raw, "creditScore", 0, 130),
    tags: saO(raw, "tags", 20), sendAddress, stockBySku, ...pickStrs(raw, "nickname:60 doudianShopId:32 bankName:64 bankCardNo:32"),
  });
}

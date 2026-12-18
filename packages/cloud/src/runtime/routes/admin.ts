import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, PACKAGE_STATUS_GROUPS, classifyDoudianPreDispatchAction, hasSyntheticChildSuffix, normalizeDoudianShopId, resolveEnvStageFromEnv, type AddressDoc, type DoudianAddrSyncState, type ExternalOrderIndexDoc, type OrderPackageDoc, type PhotoReviewDoc,
  type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type RegionCode, type ReviewerAccountDoc, type SettlementBatchDoc, type ShipmentDoc,
  type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type YarnCatalogDoc
} from "@wxtz/shared";
import { formatSmartAddress, indexDefaultAddressesByOwner } from "../../kit/address.ts";
import { getAnalyticsSummaryFast } from "../../kit/analytics.ts";
import { applyTaxBrakeToPlanEntry, computeLiveSafeStockSnapshot } from "../../kit/capacity.ts";
import {
  DEFAULT_SETTINGS_VALUES, DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS, getTypedConfig, mergeSystemConfig, readMaskedCloudAlertWebhook, resolveDispatchWindow, resolveDoudianSettings,
  saveCloudAlertWebhookConfig, validateConfigPayload, type WarehouseAddressValue
} from "../../kit/config.ts";
import { sanitizeReviewerForClient, sanitizeUserForClient, timingSafeHexEqual } from "../../kit/crypto.ts";
import { findFirst, findWhereChunked, getManyByIds } from "../../kit/db.ts";
import { buildDoudianAddressDeletionTodos, buildDoudianAddressTodosDetailed, countOccupiedDoudianShopSlots, countOccupiedSlotsFromWeavers } from "../../kit/doudian.ts";
import { externalOrderIndexId, recruitFunnelId, styleEnrollmentId } from "../../kit/ids.ts";
import { hasActiveAftersaleFreeze } from "../../kit/orderLifecycle.ts";
import {
  allowEmptyString, optionalBoolean, optionalBoundedInt, optionalEnum, optionalInt, optionalPositiveInt, optionalString, optionalStringArray,
  requireArray, requireBoolean, requireEnum, requireFiniteNumber, requirePlainObject, requireRecordArray, requireString
} from "../../kit/parse.ts";
import { transitionDoc } from "../../kit/transition.ts";
import * as mall from "../../services/buyerMall.ts";
import * as catalog from "../../services/catalogAdmin.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as douyin from "../../services/douyinCsv.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as funnelSvc from "../../services/funnel.ts";
import * as governance from "../../services/governance.ts";
import * as supply from "../../services/supplyAndPayout.ts";
import { recordAdminAudit, signAdminJwt, type AdminTokenPayload } from "../adminJwt.ts";
import { adminHealthRoutes } from "./adminHealth.ts";
import { invalidateBuyerCatalogCache } from "./buyer.ts";
import {
  assertLoginNotRateLimited, assertNotMiniProgramClient, auditedAdmin, clearLoginFailures, computePasscodeFingerprint, constantTimePasscodeMatch,
  markAdminDeviceRevoked, recordLoginFailure, requireAdminSession
} from "./guards.ts";
import { getConfigInt, getConfigString, resolveReviewPhotos } from "./helpers.ts";
import type { CloudRequestContext, RouteHandler, RouteMap } from "./types.ts";

const adminRead = (fn: RouteHandler): RouteHandler => async (rc, p) => { await requireAdminSession(rc.ctx, rc.now); return fn(rc, p); };
const reqStr = (p: Record<string, unknown>, k: string, max = 80) => requireString(p[k], k, max);
const optStr = (p: Record<string, unknown>, k: string, max = 64) => optionalString(p[k], k, max);
const DEVICE_SESSION_PREFIX = "admin_device_session:";
const DEVICE_SESSION_TTL_MS = 30 * DAY_MS;
const ADMIN_JWT_TTL_MS = 12 * HOUR_MS;
const REFRESH_TOKEN_GRACE_MS = 5 * MINUTE_MS;
const ADMIN_DEVICE_TYPES = ["win11_helper", "chrome_ext"] as const;
type AdminDeviceType = (typeof ADMIN_DEVICE_TYPES)[number];
interface AdminDeviceSessionValue {
  sub: string; tokenHash: string; prevTokenHash?: string; prevTokenGraceUntil?: number; passcodeFingerprint?: string; deviceLabel: string; deviceType?: AdminDeviceType;
  tokenPreview?: string; expiresAt: number; revoked: boolean; createdAt: number; lastRefreshedAt: number;
}
const SETTINGS_SECTION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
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
const sha256Hex = (raw: string): string => crypto.createHash("sha256").update(raw, "utf8").digest("hex");
const maskRefreshToken = (raw: string): string => `wxtzrt_****${raw.slice(-4)}`;
const resolveExpectedAdminPasscode = (ctx: CloudRequestContext): string => (ctx.adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();
const signAdminSessionJwt = (sub: string, exp: number, secret: string, extra?: { deviceId?: string; passcodeFp?: string }): string =>
  signAdminJwt({ sub, role: "admin", exp, ...(extra?.deviceId ? { deviceId: extra.deviceId } : {}), ...(extra?.passcodeFp ? { passcodeFp: extra.passcodeFp } : {}) } as AdminTokenPayload, secret);
function expandRegionGatesToActiveRegions(rawGates: unknown): RegionCode[] {
  if (!Array.isArray(rawGates)) return [];
  const out = new Set<RegionCode>();
  for (const item of rawGates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.open !== true || typeof rec.key !== "string") continue;
    const key = rec.key.trim();
    if (key === "national") { out.add("north"); out.add("sw_ygc"); out.add("nw"); }
    else if (key === "jzh" || key === "south_central" || key === "north" || key === "sw_ygc" || key === "nw") out.add(key);
  }
  return [...out];
}
const parseDouyinCsvArgs = (p: Record<string, unknown>) => ({
  orderRows: requireRecordArray(p.orderRows, "orderRows", 5000) as unknown as douyin.DouyinOrderCsvRow[],
  refundRows: p.refundRows !== undefined && p.refundRows !== null ? (requireRecordArray(p.refundRows, "refundRows", 5000) as unknown as douyin.DouyinRefundCsvRow[]) : undefined,
  confirmZeroRefundsToday: optionalBoolean(p.confirmZeroRefundsToday, "confirmZeroRefundsToday") ?? false,
});
const auditedCall = <R>(
  action: string,
  run: (rc: Parameters<RouteHandler>[0], p: Record<string, unknown>, adm: AdminTokenPayload) => Promise<R>,
  summary: (res: R, p: Record<string, unknown>) => string,
  targetId?: (res: R, p: Record<string, unknown>) => string | undefined,
): RouteHandler => auditedAdmin(action, async (rc, p, adm) => {
  const res = await run(rc, p, adm);
  return { data: res, ...(targetId ? { targetId: targetId(res, p) } : {}), summary: summary(res, p) };
});
const catalogUpsert = <D extends { _id: string }>(
  action: string, run: (db: CloudRequestContext["db"], body: Record<string, unknown>, now: number) => Promise<D>, describe: (doc: D) => string,
): RouteHandler => auditedCall(action, ({ ctx, now }, p) => run(ctx.db, requirePlainObject(p, "payload"), now), describe, (r) => r._id);
async function persistNewDeviceSession(ctx: CloudRequestContext, operatorSub: string, expectedPasscode: string, now: number, deviceLabel?: string, deviceType: AdminDeviceType = "win11_helper") {
  const deviceId = `dev_${crypto.randomBytes(8).toString("hex")}`, refreshToken = `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshExpiresAt = now + DEVICE_SESSION_TTL_MS, cleanLabel = (deviceLabel ?? "win11-workstation").trim().slice(0, 64) || "win11-workstation";
  const tokenPreview = maskRefreshToken(refreshToken);
  const val: AdminDeviceSessionValue = {
    sub: operatorSub, tokenHash: sha256Hex(refreshToken),
    ...(expectedPasscode.length >= 8 ? { passcodeFingerprint: computePasscodeFingerprint(expectedPasscode, ctx.adminJwtSecret) } : {}),
    deviceLabel: cleanLabel, deviceType, tokenPreview, expiresAt: refreshExpiresAt, revoked: false, createdAt: now, lastRefreshedAt: now,
  };
  await ctx.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: `${DEVICE_SESSION_PREFIX}${deviceId}`, kind: "admin_device_session", value: { ...val }, updatedAt: now });
  return { deviceId, deviceLabel: cleanLabel, deviceType, tokenPreview, createdAt: now, refreshToken, refreshExpiresAt };
}
async function revokeMatchingActiveDeviceSessions(
  db: CloudRequestContext["db"],
  opts: { now: number; keepDeviceId?: string; sub?: string; deviceType?: AdminDeviceType; deviceLabel?: string; revokeAllActive?: boolean },
): Promise<string[]> {
  const docs = await db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, { kind: "admin_device_session" }, (d) => d._id.startsWith(DEVICE_SESSION_PREFIX));
  const revokedIds: string[] = [];
  for (const doc of docs) {
    const val = (doc.value ?? {}) as Partial<AdminDeviceSessionValue>;
    if (val.revoked === true || typeof val.expiresAt !== "number" || val.expiresAt <= opts.now) continue;
    const deviceId = doc._id.slice(DEVICE_SESSION_PREFIX.length);
    if (opts.keepDeviceId && deviceId === opts.keepDeviceId) continue;
    if (!opts.revokeAllActive) {
      const docType: AdminDeviceType = val.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper";
      const docLabel = typeof val.deviceLabel === "string" ? val.deviceLabel : "win11-workstation";
      if (val.sub !== opts.sub || docType !== opts.deviceType || docLabel !== opts.deviceLabel) continue;
    }
    const res = await db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      doc._id,
      (cur) => (cur.value as Partial<AdminDeviceSessionValue> | undefined)?.revoked !== true,
      (cur) => ({ _id: doc._id, kind: "admin_device_session", value: { ...(cur.value as Record<string, unknown>), revoked: true }, updatedAt: opts.now }),
    );
    markAdminDeviceRevoked(db as object, deviceId);
    if (res.updated) revokedIds.push(deviceId);
  }
  return revokedIds;
}
async function listSanitizedDeviceSessions(db: CloudRequestContext["db"], now: number) {
  const docs = await db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, { kind: "admin_device_session" }, (d) => d._id.startsWith(DEVICE_SESSION_PREFIX));
  return docs.map((doc) => {
    const deviceId = doc._id.slice(DEVICE_SESSION_PREFIX.length), val = (doc.value ?? {}) as Partial<AdminDeviceSessionValue>;
    const issuedAt = typeof val.createdAt === "number" ? val.createdAt : (doc.updatedAt ?? 0), expiresAt = typeof val.expiresAt === "number" ? val.expiresAt : 0;
    const revoked = Boolean(val.revoked);
    return {
      deviceId, name: typeof val.deviceLabel === "string" && val.deviceLabel ? val.deviceLabel : "win11-workstation",
      deviceType: (val.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper") as AdminDeviceType,
      sub: typeof val.sub === "string" && val.sub ? val.sub : "usr_admin_01",
      tokenPreview: typeof val.tokenPreview === "string" && val.tokenPreview ? val.tokenPreview : `wxtzrt_****${deviceId.slice(-4)}`,
      issuedAt, expiresAt, lastSeenAt: typeof val.lastRefreshedAt === "number" ? val.lastRefreshedAt : issuedAt, active: !revoked && expiresAt > now, revoked,
    };
  }).sort((a, b) => b.issuedAt - a.issuedAt || a.deviceId.localeCompare(b.deviceId));
}
async function buildSettingsSnapshot(ctx: CloudRequestContext, now: number) {
  const [doudianCfg, dispatchCfg, yarnCfg, settleCfg, finCfg, payCfg, authCfg, whCfg, legalCfg, devices, bagStickers, d1SlotsUsed, d2SlotsUsed, alertWebhook] = await Promise.all([
    getTypedConfig(ctx.db, "doudian"), getTypedConfig(ctx.db, "dispatch"), getTypedConfig(ctx.db, "yarn"),
    getTypedConfig(ctx.db, "settlementPolicy"), getTypedConfig(ctx.db, "finance"), getTypedConfig(ctx.db, "payment"),
    getTypedConfig(ctx.db, "authMigration"), getTypedConfig(ctx.db, "warehouse"), getTypedConfig(ctx.db, "legal"),
    listSanitizedDeviceSessions(ctx.db, now), catalog.listBagStickerInventoryAndLowStock(ctx.db, { nowUtcMs: now }),
    countOccupiedDoudianShopSlots(ctx.db, "D1"), countOccupiedDoudianShopSlots(ctx.db, "D2"),
    readMaskedCloudAlertWebhook(ctx.db),
  ]);
  const D = DEFAULT_SETTINGS_VALUES;
  const legalEntityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || ctx.legalEntityId?.trim() || D.finance.legalEntityId;
  const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId);
  const activeMchId = (typeof payCfg.mchId === "string" && payCfg.mchId.trim()) || ctx.wxpayMchId?.trim() || D.payment.mchId;
  const oldMchId = typeof payCfg.oldMchId === "string" ? payCfg.oldMchId : (legalEntityId === "sole_prop" && typeof payCfg.mchId === "string" ? payCfg.mchId : D.payment.oldMchId);
  const newMchId = typeof payCfg.newMchId === "string" ? payCfg.newMchId : (legalEntityId === "ltd" && typeof payCfg.mchId === "string" ? payCfg.mchId : D.payment.newMchId);
  const isProd = process.env.NODE_ENV === "production";
  const whField = (f: keyof WarehouseAddressValue) => (typeof whCfg[f] === "string" && whCfg[f]!.trim()) || (isProd ? "" : String(DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS[f] ?? ""));
  const wh: WarehouseAddressValue = { contactName: whField("contactName"), contactPhone: whField("contactPhone"), province: whField("province"), city: whField("city"), district: whField("district"), detail: whField("detail") };
  const returnAddr = (typeof whCfg.fullAddress === "string" && whCfg.fullAddress.trim()) || `${wh.province}${wh.city}${wh.district}${wh.detail}`;
  return {
    doudian: resolveDoudianSettings(doudianCfg),
    dispatch: { ...D.dispatch, ...dispatchCfg },
    yarn: {
      skeinRedeemUnitFen: yarnCfg.skeinRedeemUnitFen ?? D.yarn.skeinRedeemUnitFen, minShipSkeins: yarnCfg.minShipSkeins ?? D.yarn.minShipSkeins,
      shippingFeeFen: yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeFen,
      shippingFeeInProvFen: yarnCfg.shippingFeeInProvFen ?? yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeInProvFen,
      shippingFeeCrossProvFen: yarnCfg.shippingFeeCrossProvFen ?? yarnCfg.shippingFeeFen ?? D.yarn.shippingFeeCrossProvFen,
    },
    settlementPolicy: { douyinReturnAdvanceBp: settleCfg.douyinReturnAdvanceBp ?? D.settlementPolicy.douyinReturnAdvanceBp },
    entity: {
      legalEntityId, activeMchId, oldMchId, newMchId, selfShipReimbFen: payCfg.selfShipReimbFen ?? D.payment.selfShipReimbFen,
      allowOpenidRebind: authCfg.allowOpenidRebind === true, allowUnionidRebind: authCfg.allowUnionidRebind === true, currentMonthSalesFen,
      monthlyRevenueTaxAlertFen: finCfg.monthlyRevenueTaxAlertFen ?? D.finance.monthlyRevenueTaxAlertFen,
      taxBrakeFen: finCfg.taxBrakeFen ?? D.finance.taxBrakeFen, solePropMonthlyCeilingFen: finCfg.solePropMonthlyCeilingFen ?? D.finance.solePropMonthlyCeilingFen,
      d1SlotsUsed, d2SlotsUsed, doudianSlotLimit: 500,
    },
    warehouse: { ...wh, returnAddr }, legal: { ...D.legal, ...legalCfg }, alertWebhook, devices, bagStickers,
  };
}
function pickAllowedSectionPatch(section: string, raw: unknown): Record<string, unknown> {
  const obj = requirePlainObject(raw, section), allowed = SETTINGS_SECTION_FIELDS[section];
  if (!allowed) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的配置分区：${section}`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!allowed.has(k)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置分区 ${section} 包含未知字段：${k}`);
    if (v !== undefined) out[k] = v;
  }
  return out;
}
function buildSyncedPaymentSettingsPatch(p: { rawPayPatch?: Record<string, unknown>; rawFinPatch?: Record<string, unknown>; existingPay: Record<string, unknown>; existingFin: Record<string, unknown>; fallbackLegalEntityId?: string }) {
  const shouldSyncMch = Boolean(p.rawPayPatch?.oldMchId !== undefined || p.rawPayPatch?.newMchId !== undefined || p.rawFinPatch?.legalEntityId !== undefined);
  if (!p.rawPayPatch && !shouldSyncMch) return null;
  const payPatch: Record<string, unknown> = { ...(p.rawPayPatch ?? {}) };
  if (payPatch.mchId === undefined && shouldSyncMch) {
    const mergedFin = { ...p.existingFin, ...(p.rawFinPatch ?? {}) }, mergedPay = { ...p.existingPay, ...payPatch };
    const effEntity = (typeof mergedFin.legalEntityId === "string" && mergedFin.legalEntityId.trim()) || p.fallbackLegalEntityId?.trim() || DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
    const effOld = typeof mergedPay.oldMchId === "string" ? mergedPay.oldMchId.trim() : "", effNew = typeof mergedPay.newMchId === "string" ? mergedPay.newMchId.trim() : "";
    const syncedMch = effEntity === "ltd" && effNew ? effNew : effOld || undefined;
    if (syncedMch) payPatch.mchId = syncedMch;
  }
  return Object.keys(payPatch).length > 0 ? payPatch : null;
}
export const routes = {
  "admin.login": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const expected = resolveExpectedAdminPasscode(ctx);
    if (expected.length < 8) throw new AppError(ERROR_CODES.FORBIDDEN, "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），禁止签发管理凭证");
    const operatorSub = optStr(p, "operatorId") ?? "usr_admin_01";
    assertLoginNotRateLimited(ctx, "admin", operatorSub, now);
    if (!constantTimePasscodeMatch(reqStr(p, "passcode", 256), expected)) { recordLoginFailure(ctx, "admin", operatorSub, now); throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令错误"); }
    clearLoginFailures("admin", operatorSub);
    const issueRefreshToken = optionalBoolean(p.issueRefreshToken, "issueRefreshToken"), persistDevice = optionalBoolean(p.persistDevice, "persistDevice");
    const deviceType = optionalEnum(p.deviceType, "deviceType", ADMIN_DEVICE_TYPES), deviceName = optStr(p, "deviceName", 64), deviceLabel = optStr(p, "deviceLabel", 64);
    const shouldPersistDevice = issueRefreshToken === false || persistDevice === false ? false
      : issueRefreshToken === true || persistDevice === true || deviceType !== undefined || deviceName !== undefined ? true
      : !Boolean(deviceLabel && /^(admin[-_]?web|web[-_]?console|browser)/i.test(deviceLabel));
    const exp = now + ADMIN_JWT_TTL_MS, passcodeFp = computePasscodeFingerprint(expected, ctx.adminJwtSecret);
    if (!shouldPersistDevice) {
      const token = signAdminSessionJwt(operatorSub, exp, ctx.adminJwtSecret, { passcodeFp });
      await recordAdminAudit(ctx.db, { actorUserId: operatorSub, action: "admin.login", summary: "运营后台网页口令登录签发短效管理凭证（不落库 30 天设备会话）", nowUtcMs: now });
      return { token, expiresAt: exp, sub: operatorSub };
    }
    const isWebConsoleLabel = Boolean(deviceLabel && /^(admin[-_]?web|web[-_]?console|browser)/i.test(deviceLabel));
    const replaceExisting = optionalBoolean(p.replaceExisting, "replaceExisting") ?? !isWebConsoleLabel;
    const dev = await persistNewDeviceSession(ctx, operatorSub, expected, now, deviceName ?? deviceLabel, deviceType ?? "win11_helper");
    const replacedDeviceIds = replaceExisting
      ? await revokeMatchingActiveDeviceSessions(ctx.db, { now, keepDeviceId: dev.deviceId, sub: operatorSub, deviceType: dev.deviceType, deviceLabel: dev.deviceLabel })
      : [];
    const token = signAdminSessionJwt(operatorSub, exp, ctx.adminJwtSecret, { deviceId: dev.deviceId, passcodeFp });
    await recordAdminAudit(ctx.db, {
      actorUserId: operatorSub, action: "admin.login", targetId: dev.deviceId,
      summary: `运营后台口令登录签发短效凭证与 30 天可吊销设备续期凭证${replacedDeviceIds.length > 0 ? `（替换 ${replacedDeviceIds.length} 台同名旧会话）` : ""}`,
      nowUtcMs: now,
    });
    return { token, expiresAt: exp, sub: operatorSub, ...dev, ...(replacedDeviceIds.length > 0 ? { replacedDeviceIds } : {}) };
  },
  "admin.refreshSession": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const deviceId = reqStr(p, "deviceId", 64), refreshToken = reqStr(p, "refreshToken", 256);
    if (!/^dev_[a-f0-9]{8,32}$/.test(deviceId)) throw new AppError(ERROR_CODES.FORBIDDEN, "设备会话编号非法，请重新登录");
    const rateKey = `refresh:${deviceId}`;
    assertLoginNotRateLimited(ctx, "admin", rateKey, now);
    const incomingHash = sha256Hex(refreshToken), key = `${DEVICE_SESSION_PREFIX}${deviceId}`;
    const val = (await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, key))?.value as Partial<AdminDeviceSessionValue> | undefined;
    if (!val || val.revoked || typeof val.tokenHash !== "string" || typeof val.expiresAt !== "number" || val.expiresAt <= now) { recordLoginFailure(ctx, "admin", rateKey, now); throw new AppError(ERROR_CODES.FORBIDDEN, "设备免密续期凭证已过期或已吊销，请重新登录"); }
    const matchedCurrent = timingSafeHexEqual(incomingHash, val.tokenHash);
    const matchedPrev = !matchedCurrent && typeof val.prevTokenHash === "string" && typeof val.prevTokenGraceUntil === "number" && now <= val.prevTokenGraceUntil && timingSafeHexEqual(incomingHash, val.prevTokenHash);
    if (!matchedCurrent && !matchedPrev) { recordLoginFailure(ctx, "admin", rateKey, now); throw new AppError(ERROR_CODES.FORBIDDEN, "设备续期凭证校验失败，请重新登录"); }
    const expected = resolveExpectedAdminPasscode(ctx);
    let expectedFp: string | undefined;
    if (Boolean(val.passcodeFingerprint) || process.env.NODE_ENV === "production" || ctx.adminPasscode !== undefined || process.env.WXTZ_ADMIN_PASSCODE !== undefined) {
      if (expected.length < 8) throw new AppError(ERROR_CODES.FORBIDDEN, "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），拒绝续期设备凭证");
      expectedFp = computePasscodeFingerprint(expected, ctx.adminJwtSecret);
      if (!val.passcodeFingerprint || !timingSafeHexEqual(expectedFp, val.passcodeFingerprint)) throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令已变更，旧设备凭证已自动失效，请重新登录");
    }
    const nextRefreshToken = `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`, nextRefreshExpiresAt = now + DEVICE_SESSION_TTL_MS;
    const nextHash = sha256Hex(nextRefreshToken), nextPreview = maskRefreshToken(nextRefreshToken);
    const rotated = await ctx.db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG, key,
      (cur) => {
        const cv = cur.value as Partial<AdminDeviceSessionValue> | undefined;
        if (!cv || cv.revoked === true || typeof cv.tokenHash !== "string" || typeof cv.expiresAt !== "number" || cv.expiresAt <= now) return false;
        return matchedCurrent
          ? timingSafeHexEqual(incomingHash, cv.tokenHash)
          : Boolean(typeof cv.prevTokenHash === "string" && typeof cv.prevTokenGraceUntil === "number" && now <= cv.prevTokenGraceUntil && timingSafeHexEqual(incomingHash, cv.prevTokenHash));
      },
      (cur) => {
        const cv = cur.value as Partial<AdminDeviceSessionValue>;
        const nextVal: AdminDeviceSessionValue = {
          sub: typeof cv.sub === "string" && cv.sub ? cv.sub : "usr_admin_01", tokenHash: nextHash,
          prevTokenHash: matchedCurrent ? cv.tokenHash : cv.prevTokenHash,
          prevTokenGraceUntil: matchedCurrent ? now + REFRESH_TOKEN_GRACE_MS : cv.prevTokenGraceUntil,
          ...(expectedFp ? { passcodeFingerprint: expectedFp } : cv.passcodeFingerprint ? { passcodeFingerprint: cv.passcodeFingerprint } : {}),
          deviceLabel: typeof cv.deviceLabel === "string" ? cv.deviceLabel : "win11-workstation",
          deviceType: cv.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper",
          tokenPreview: nextPreview, expiresAt: nextRefreshExpiresAt, revoked: false, createdAt: typeof cv.createdAt === "number" ? cv.createdAt : now, lastRefreshedAt: now,
        };
        return { _id: key, kind: "admin_device_session", value: { ...nextVal }, updatedAt: now };
      },
    );
    if (!rotated.updated || !rotated.doc) { recordLoginFailure(ctx, "admin", rateKey, now); throw new AppError(ERROR_CODES.FORBIDDEN, "设备凭证已吊销或已被并发刷新，请重新登录"); }
    clearLoginFailures("admin", rateKey);
    const finalSub = String((rotated.doc.value as Partial<AdminDeviceSessionValue>).sub || "usr_admin_01"), exp = now + ADMIN_JWT_TTL_MS;
    return { token: signAdminSessionJwt(finalSub, exp, ctx.adminJwtSecret, { deviceId, ...(expectedFp ? { passcodeFp: expectedFp } : {}) }), expiresAt: exp, sub: finalSub, deviceId, refreshToken: nextRefreshToken, refreshExpiresAt: nextRefreshExpiresAt };
  },
  "admin.issueDeviceSession": auditedAdmin("issueDeviceSession", async ({ ctx, now }, p, adm) => {
    const expected = resolveExpectedAdminPasscode(ctx), deviceLabel = optStr(p, "deviceLabel", 64) ?? "win11-workstation";
    const deviceType = optionalEnum(p.deviceType, "deviceType", ADMIN_DEVICE_TYPES) ?? "win11_helper";
    const isWebConsoleLabel = Boolean(deviceLabel && /^(admin[-_]?web|web[-_]?console|browser)/i.test(deviceLabel));
    const replaceExisting = optionalBoolean(p.replaceExisting, "replaceExisting") ?? !isWebConsoleLabel;
    const dev = await persistNewDeviceSession(ctx, adm.sub, expected, now, deviceLabel, deviceType), exp = now + ADMIN_JWT_TTL_MS;
    const replacedDeviceIds = replaceExisting
      ? await revokeMatchingActiveDeviceSessions(ctx.db, { now, keepDeviceId: dev.deviceId, sub: adm.sub, deviceType: dev.deviceType, deviceLabel: dev.deviceLabel })
      : [];
    const token = signAdminSessionJwt(adm.sub, exp, ctx.adminJwtSecret, { deviceId: dev.deviceId, ...(expected.length >= 8 ? { passcodeFp: computePasscodeFingerprint(expected, ctx.adminJwtSecret) } : {}) });
    return {
      data: { token, expiresAt: exp, sub: adm.sub, ...dev, ...(replacedDeviceIds.length > 0 ? { replacedDeviceIds } : {}) },
      targetId: dev.deviceId,
      summary: `签发插件一键配对设备凭证 ${dev.deviceId} (${deviceType})${replacedDeviceIds.length > 0 ? `（替换 ${replacedDeviceIds.length} 台同名旧会话）` : ""}`,
    };
  }),
  "admin.listDeviceSessions": adminRead(({ ctx, now }) => listSanitizedDeviceSessions(ctx.db, now)),
  "admin.revokeDeviceSession": auditedAdmin<{ revoked: boolean; deviceId?: string; revokedCount?: number; revokedDeviceIds?: string[]; keptDeviceId?: string }>("revokeDeviceSession", async ({ ctx, now }, p) => {
    const revokeAll = optionalBoolean(p.revokeAll, "revokeAll") === true;
    if (revokeAll) {
      const keepDeviceId = optStr(p, "keepDeviceId", 64);
      const revokedDeviceIds = await revokeMatchingActiveDeviceSessions(ctx.db, { now, revokeAllActive: true, ...(keepDeviceId ? { keepDeviceId } : {}) });
      return {
        data: { revoked: revokedDeviceIds.length > 0, revokedCount: revokedDeviceIds.length, revokedDeviceIds, ...(keepDeviceId ? { keptDeviceId: keepDeviceId } : {}) },
        targetId: keepDeviceId ?? "all",
        summary: `批量吊销 ${revokedDeviceIds.length} 台多余授权设备${keepDeviceId ? `（保留 ${keepDeviceId}）` : ""}`,
      };
    }
    const deviceId = reqStr(p, "deviceId", 64), key = `${DEVICE_SESSION_PREFIX}${deviceId}`;
    const res = await ctx.db.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, key, () => true, (cur) => ({ _id: key, kind: "admin_device_session", value: { ...(cur.value as Record<string, unknown>), revoked: true }, updatedAt: now }));
    markAdminDeviceRevoked(ctx.db as object, deviceId);
    return { data: { revoked: res.updated, deviceId }, targetId: deviceId, summary: res.updated ? `已吊销插件设备凭证 ${deviceId}` : `吊销设备凭证 ${deviceId}（未找到）` };
  }),
  "admin.getSettingsSnapshot": adminRead(({ ctx, now }) => buildSettingsSnapshot(ctx, now)),
  "admin.updateSettings": auditedAdmin("updateSettings", async ({ ctx, now }, p, adm) => {
    const body = requirePlainObject(p, "payload"), providedSections = Object.keys(body).filter((k) => body[k] !== undefined);
    if (providedSections.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "至少需要提供一个待更新的配置分区");
    for (const sec of providedSections) if (!Object.hasOwn(SETTINGS_SECTION_FIELDS, sec)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的系统配置分区：${sec}`);
    const rawPatches: Record<string, Record<string, unknown>> = {};
    for (const sec of providedSections) rawPatches[sec] = pickAllowedSectionPatch(sec, body[sec]);
    const keysToLoad = new Set(providedSections);
    if (keysToLoad.has("finance") || keysToLoad.has("payment")) { keysToLoad.add("finance"); keysToLoad.add("payment"); }
    const existingByKey: Record<string, Record<string, unknown>> = {};
    await Promise.all([...keysToLoad].map(async (k) => { existingByKey[k] = await getTypedConfig(ctx.db, k); }));
    const plannedWrites: Array<{ key: string; patch: Record<string, unknown> }> = [];
    for (const sec of ["doudian", "dispatch", "yarn", "settlementPolicy", "finance", "authMigration", "legal"] as const) {
      const patch = rawPatches[sec];
      if (!patch || Object.keys(patch).length === 0) continue;
      const merged = { ...(existingByKey[sec] ?? {}), ...patch };
      if (sec === "dispatch") validateConfigPayload(sec, { dispatchStart: DEFAULT_SETTINGS_VALUES.dispatch.dispatchStart, dispatchEnd: DEFAULT_SETTINGS_VALUES.dispatch.dispatchEnd, ...merged });
      else if (sec === "finance") validateConfigPayload(sec, { monthlyRevenueTaxAlertFen: DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen, taxBrakeFen: DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen, solePropMonthlyCeilingFen: DEFAULT_SETTINGS_VALUES.finance.solePropMonthlyCeilingFen, ...merged });
      else validateConfigPayload(sec, merged);
      plannedWrites.push({ key: sec, patch });
    }
    const payPatch = buildSyncedPaymentSettingsPatch({ rawPayPatch: rawPatches.payment, rawFinPatch: rawPatches.finance, existingPay: existingByKey.payment ?? {}, existingFin: existingByKey.finance ?? {}, fallbackLegalEntityId: ctx.legalEntityId });
    if (payPatch) { validateConfigPayload("payment", { ...(existingByKey.payment ?? {}), ...payPatch }); plannedWrites.push({ key: "payment", patch: payPatch }); }
    let partialWarehouseWrite: Record<string, unknown> | null = null;
    if (rawPatches.warehouse && Object.keys(rawPatches.warehouse).length > 0) {
      const rawWh = { ...rawPatches.warehouse }, existingWh = existingByKey.warehouse ?? {}, baseWh: Record<string, unknown> = {};
      for (const f of ["contactName", "contactPhone", "province", "city", "district", "detail", "fullAddress"] as const) if (typeof existingWh[f] === "string" && existingWh[f]!.trim()) baseWh[f] = existingWh[f]!.trim();
      const returnAddrRaw = rawWh.returnAddr; delete rawWh.returnAddr;
      if (returnAddrRaw !== undefined) { const cleanRet = requireString(returnAddrRaw, "warehouse.returnAddr", 300); rawWh.fullAddress = cleanRet; if (rawWh.detail === undefined) rawWh.detail = cleanRet.slice(0, 256); }
      const mergedWh: Record<string, unknown> = { ...baseWh, ...rawWh };
      if ((["contactName", "contactPhone", "province", "city", "district"] as const).some((f) => mergedWh[f] !== undefined)) { validateConfigPayload("warehouse", mergedWh); plannedWrites.push({ key: "warehouse", patch: mergedWh }); }
      else { if (mergedWh.fullAddress !== undefined) requireString(mergedWh.fullAddress, "warehouse.fullAddress", 300); if (mergedWh.detail !== undefined) requireString(mergedWh.detail, "warehouse.detail", 256); partialWarehouseWrite = mergedWh; }
    }
    if (plannedWrites.length === 0 && !partialWarehouseWrite) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "提交的配置分区未包含任何有效变更字段");
    const updatedSections: string[] = [];
    for (const item of plannedWrites) { await mergeSystemConfig(ctx.db, item.key, item.patch, now, undefined, adm.sub); updatedSections.push(item.key); }
    if (partialWarehouseWrite) {
      await ctx.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { ...partialWarehouseWrite, _id: "warehouse", value: { ...partialWarehouseWrite }, updatedBy: adm.sub, updatedAt: now });
      updatedSections.push("warehouse");
    }
    return { data: { updatedSections, snapshot: await buildSettingsSnapshot(ctx, now) }, targetId: updatedSections.join(","), summary: `更新系统配置分区：${updatedSections.join("、")}` };
  }),
  "admin.recordBagStickerReplenish": auditedAdmin("recordBagStickerReplenish", async ({ ctx, now }, p, adm) => {
    const res = await catalog.recordBagStickerReplenishment(ctx.db, { weaverId: reqStr(p, "weaverId"), mode: requireEnum(p.mode, "mode", ["solo", "yarn"] as const), qty: optionalBoundedInt(p.qty, "qty", 1, 500), note: optStr(p, "note", 300), batchId: optStr(p, "batchId", 80), idempotencyKey: optStr(p, "idempotencyKey", 120), operatorId: adm.sub, nowUtcMs: now });
    return { data: res, targetId: res.batchId, summary: `登记织女 ${res.weaverNo} 袋码补寄 (${res.mode}) ${res.createdCount} 枚，批次 ${res.batchId}${res.idempotentReplay ? "（幂等重放）" : ""}` };
  }),
  "admin.overview": adminRead(async ({ ctx, now }) => {
    const db = ctx.db, finCfg = await getTypedConfig(db, "finance");
    const [
      readyPackages, doudianDispatchGroups, liveWeavers, manualHoldPackages, escalatedReviews,
      rawFunnelCandidates, pendingStarterKits, pendingRefunds, returnStationItems, pendingCourierClaims,
      openTickets, currentMonthSalesFen, openSettlementBatches, settledBatches, latestReconcileDoc,
      coolingPackages, inTransitPackages, cancelPickupPendingPackages, otherAftersalePackages, pickupScheduledShips,
    ] = await Promise.all([
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "ready_to_ship" }), douyin.buildDoudianDispatchQueue(db),
      db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }), db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }),
      db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }),
      db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: { $in: ["apply_entry", "trial_make", "sample_inspect", "wait_capacity", "pending_contract"] } }),
      db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: "approved", starterKitStatus: "pending_pack" }),
      db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "failed"] } }),
      db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: "succeeded", returnStationStatus: "received_at_station" }),
      db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: "succeeded", courierClaimStatus: "pending" }),
      db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: { $in: ["open", "processing"] } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 100 }),
      governance.computeCurrentMonthSalesFen(db, now, finCfg.legalEntityId ?? ctx.legalEntityId),
      db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: ["exported", "confirming"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 20 }),
      db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: ["paid", "voided"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 50 }),
      db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile"), db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "confirming" }),
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "shipped" }, undefined, { orderBy: { field: "updatedAt", direction: "asc" }, limit: 100 }),
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { aftersaleState: "cancel_pickup_pending" }),
      db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { aftersaleState: { $in: ["pending_review", "in_transit_intercept", "signed_return_pending"] } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 150 }),
      db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
    ]);
    const activeAftersaleMap = new Map<string, OrderPackageDoc>([...cancelPickupPendingPackages, ...otherAftersalePackages].map((p) => [p._id, p]));
    const orphanScheduledPkgIds = [...new Set(pickupScheduledShips.map((s) => s.packageId).filter((pid): pid is string => Boolean(pid) && !activeAftersaleMap.has(pid)))];
    if (orphanScheduledPkgIds.length > 0) {
      const orphanPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, orphanScheduledPkgIds);
      for (const p of orphanPkgMap.values()) {
        if (p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made" || Boolean(p.earlyRefundPendingAt))) {
          activeAftersaleMap.set(p._id, { ...p, aftersaleState: "cancel_pickup_pending", aftersaleNote: p.aftersaleNote || "包裹已取消但抖店运单仍处于待揽收，需取消寄件退回预扣" });
        }
      }
    }
    const activeAftersalePackages = [...activeAftersaleMap.values()];
    const portfolioRevIds: string[] = [], applyWithoutRevId: string[] = [];
    for (const f of rawFunnelCandidates) {
      if (f.stage !== "apply_entry") continue;
      const revId = f.portfolioReviewId ?? (f.portfolioAttempts > 0 ? `rev_portfolio_${f.userId}_${f.portfolioAttempts}` : undefined);
      if (revId) portfolioRevIds.push(revId); else applyWithoutRevId.push(f._id);
    }
    const allShipPkgIds = [...new Set([...inTransitPackages.map((p) => p._id), ...activeAftersalePackages.map((p) => p._id)])];
    const aftersaleWeaverIds = [...new Set(activeAftersalePackages.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];
    const kitUserIds = pendingStarterKits.map((k) => k.userId);
    const allAftersaleExtIds = [...new Set(activeAftersalePackages.flatMap((p) => p.externalOrderIds ?? []).filter(Boolean))];
    const [portfolioRevMap, fallbackApprovedRevs, relatedShipments, aftersaleWeaverMap, doudianAddressTodos, starterKitUsers, starterKitAddrs, extIdxMap] = await Promise.all([
      portfolioRevIds.length > 0 ? getManyByIds<PhotoReviewDoc>(ctx.db, COLLECTIONS.PHOTO_REVIEWS, portfolioRevIds) : Promise.resolve(new Map<string, PhotoReviewDoc>()),
      applyWithoutRevId.length > 0 ? findWhereChunked<PhotoReviewDoc>(ctx.db, COLLECTIONS.PHOTO_REVIEWS, "targetId", applyWithoutRevId, { scene: "funnel_portfolio", status: "approved" }) : Promise.resolve([] as PhotoReviewDoc[]),
      allShipPkgIds.length > 0 ? findWhereChunked<ShipmentDoc>(ctx.db, COLLECTIONS.SHIPMENTS, "packageId", allShipPkgIds) : Promise.resolve([] as ShipmentDoc[]),
      aftersaleWeaverIds.length > 0 ? getManyByIds<UserDoc>(ctx.db, COLLECTIONS.USERS, aftersaleWeaverIds) : Promise.resolve(new Map<string, UserDoc>()),
      buildDoudianAddressTodosDetailed(ctx.db, liveWeavers),
      kitUserIds.length > 0 ? ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { _id: { $in: kitUserIds } }) : Promise.resolve([] as UserDoc[]),
      kitUserIds.length > 0 ? ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { ownerUserId: { $in: kitUserIds }, type: "weaver_send" }) : Promise.resolve([] as AddressDoc[]),
      allAftersaleExtIds.length > 0 ? getManyByIds<ExternalOrderIndexDoc>(ctx.db, COLLECTIONS.EXTERNAL_ORDER_INDEX, allAftersaleExtIds.map((id) => externalOrderIndexId("douyin_online", id))) : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
    ]);
    const fallbackApprovedTargets = new Set(fallbackApprovedRevs.map((r) => r.targetId));
    const funnelCandidates = rawFunnelCandidates.filter((f) => {
      if (f.stage !== "apply_entry") return true;
      if ((f as unknown as { portfolioPassedAt?: unknown }).portfolioPassedAt) return false;
      const revId = f.portfolioReviewId ?? (f.portfolioAttempts > 0 ? `rev_portfolio_${f.userId}_${f.portfolioAttempts}` : undefined);
      return revId ? portfolioRevMap.get(revId)?.status !== "approved" : !fallbackApprovedTargets.has(f._id);
    });
    const shipByPkg = new Map<string, ShipmentDoc>();
    for (const s of relatedShipments) if (s.packageId && !shipByPkg.has(s.packageId)) shipByPkg.set(s.packageId, s);
    const kitUserById = new Map<string, UserDoc>(starterKitUsers.map((u) => [u._id, u])), kitAddrByUser = indexDefaultAddressesByOwner(starterKitAddrs);
    return {
      envStage: ctx.envStage ?? resolveEnvStageFromEnv(process.env),
      ...(ctx.envId ? { envId: ctx.envId } : {}),
      readyToShipCount: readyPackages.length, readyPackages, doudianDispatchGroups, doudianAddressTodos,
      aftersaleCases: activeAftersalePackages.map((p) => {
        const sh = shipByPkg.get(p._id), w = p.assignedWeaverId ? aftersaleWeaverMap.get(p.assignedWeaverId) : undefined;
        const extOrderId = p.aftersaleOrderIds?.[0] ?? p.externalOrderIds[0] ?? p.orderIds[0] ?? p._id;
        const skuSummary = p.itemsSnapshot.map((it) => `${it.skuCode} × ${it.qty}`).join("、");
        const safeProofText = ["making", "photo_review", "awaiting_seal", "ready_to_ship"].includes(p.status)
          ? `您好，您的手工定制订单 ${extOrderId}（${skuSummary}）手艺人已投入手工制作，纯手工定制件不支持中途随意取消；如确实不再需要，烦请先和我们沟通确认。`
          : `您好，订单 ${extOrderId}（${skuSummary}）当前状态 ${p.status}${sh?.trackingNo ? `，运单号 ${sh.trackingNo}` : ""}，我们正在为您优先跟进售后处理。`;
        return {
          packageId: p._id, channel: p.channel, ...(p.channel === "douyin_online" ? { doudianShopId: normalizeDoudianShopId(p.doudianShopId) } : {}), aftersaleState: p.aftersaleState!, stage: p.aftersaleState!, status: p.status, pkgStatus: p.status,
          craftFeeFen: p.itemsSnapshot.reduce((s, it) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1), 0),
          orderIds: p.orderIds, externalOrderIds: p.externalOrderIds, aftersaleOrderIds: p.aftersaleOrderIds ?? p.externalOrderIds,
          parentExternalOrderIds: [...new Set((p.externalOrderIds ?? []).map((eid) => extIdxMap.get(externalOrderIndexId("douyin_online", eid))?.parentExternalOrderId).filter((v): v is string => Boolean(v)))],
          parentOrderIdByExtId: Object.fromEntries((p.externalOrderIds ?? []).flatMap((eid) => {
            const pid = extIdxMap.get(externalOrderIndexId("douyin_online", eid))?.parentExternalOrderId;
            return pid ? [[eid, pid] as const] : [];
          })),
          confirmedRefundOrderIds: p.confirmedRefundOrderIds ?? [], pendingAftersaleOrderIds: p.pendingAftersaleOrderIds ?? [],
          primaryOrderId: extOrderId, skuSummary,
          weaverId: p.assignedWeaverId ?? "", weaverNo: w?.weaverNo ?? p.assignedWeaverId ?? "", weaverName: w?.realName || w?.nickname || w?.weaverNo || "",
          trackingNo: sh?.trackingNo ?? "", carrierCode: sh?.carrierCode ?? "", shipmentStatus: sh?.status ?? "",
          courierName: sh?.courierName ?? "", courierPhone: sh?.courierPhone ?? "", stationPhone: sh?.stationPhone ?? "",
          aftersaleReturnTrackingNo: p.aftersaleReturnTrackingNo ?? "", aftersaleNote: p.aftersaleNote ?? "", aftersaleRequestedAt: p.aftersaleRequestedAt ?? p.updatedAt, safeProofText,
        };
      }),
      manualHoldPackages, escalatedReviews: await resolveReviewPhotos(ctx, escalatedReviews), funnelCandidates,
      pendingStarterKits: pendingStarterKits.map((k) => { const u = kitUserById.get(k.userId); return { ...k, weaverNo: u?.weaverNo ?? k.userId, realName: u?.realName || u?.nickname || u?.weaverNo || k.userId, smartAddr: formatSmartAddress(kitAddrByUser.get(k.userId)) }; }),
      pendingRefunds, returnStationItems, pendingCourierClaims, openTicketsCount: openTickets.length, openTickets, currentMonthSalesFen,
      taxPolicy: { monthlyRevenueTaxAlertFen: finCfg.monthlyRevenueTaxAlertFen ?? DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen, taxBrakeFen: finCfg.taxBrakeFen ?? DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen, solePropMonthlyCeilingFen: finCfg.solePropMonthlyCeilingFen ?? DEFAULT_SETTINGS_VALUES.finance.solePropMonthlyCeilingFen },
      d1SlotsUsed: countOccupiedSlotsFromWeavers(liveWeavers, "D1"), d2SlotsUsed: countOccupiedSlotsFromWeavers(liveWeavers, "D2"),
      coolingOrders: coolingPackages.map((p) => ({ packageId: p._id, channel: p.channel, orderIds: p.orderIds, externalOrderIds: p.externalOrderIds, skuSummary: p.itemsSnapshot.map((it) => `${it.skuCode} × ${it.qty}`).join("、"), dispatchableAt: p.dispatchableAt ?? now, remainMin: Math.max(0, Math.ceil(((p.dispatchableAt ?? now) - now) / MINUTE_MS)) })),
      inTransitPackages: inTransitPackages.map((p) => { const sh = shipByPkg.get(p._id); return { packageId: p._id, orderId: p.externalOrderIds[0] ?? p.orderIds[0] ?? p._id, weaverId: p.assignedWeaverId ?? "", trackingNo: sh?.trackingNo ?? "", pickedUpAt: sh?.pickedUpAt ?? p.shippedAt ?? p.updatedAt, status: p.status }; }),
      openSettlementBatches, settledBatches, latestReconcileStatus: latestReconcileDoc ? (latestReconcileDoc.value ?? latestReconcileDoc) : null,
    };
  }),
  "admin.shipStarterKit": auditedCall("shipStarterKit", ({ ctx, now }, p) => funnelSvc.shipStarterKitToWeaver(ctx.db, { userId: reqStr(p, "userId"), trackingNo: reqStr(p, "trackingNo", 64), carrier: optStr(p, "carrier", 32), costFen: optionalInt(p.costFen, "costFen"), nowUtcMs: now }), (r) => `寄发平台自备开工套装给 ${r.userId}，单号 ${r.starterKitTrackingNo}`, (r) => r._id),
  "admin.funnelPassPortfolio": auditedAdmin("funnelPassPortfolio", async ({ ctx, now }, p, adm) => {
    const userId = reqStr(p, "userId"), fId = recruitFunnelId(userId);
    const reviews = await ctx.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "funnel_portfolio", targetId: fId }, (r) => r.status === "pending" || r.status === "needs_admin");
    let approvedCount = 0;
    for (const rev of reviews) if ((await transitionDoc(ctx.db, COLLECTIONS.PHOTO_REVIEWS, rev, "approved", { finalDecisionBy: adm.sub, decidedAt: now }, now)).moved) approvedCount++;
    return { data: { approvedCount }, targetId: fId, summary: `通过申请织女 ${userId} 历史作品初筛（共审结 ${approvedCount} 单）` };
  }),
  "admin.funnelApproveContract": auditedAdmin("funnelApproveContract", async ({ ctx, now }, p) => {
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, { userId: reqStr(p, "userId"), weaverNo: optStr(p, "weaverNo", 32), contractVersion: optStr(p, "contractVersion") ?? await getConfigString(ctx.db, "legal", "contractVersion"), dailyCapacityMin: optionalPositiveInt(p.dailyCapacityMin, "dailyCapacityMin") ?? 240, nowUtcMs: now });
    return { data: sanitizeUserForClient(res), targetId: res._id, summary: `确认实物考级终验与合作协议签署 (${res.contractVersion})，正式开通织女 ${res.weaverNo}` };
  }),
  "admin.funnelSampleInspect": auditedCall("funnelSampleInspect", ({ ctx, now }, p) => funnelSvc.recordPhysicalSampleInspection(ctx.db, { userId: reqStr(p, "userId"), trackingNo: reqStr(p, "trackingNo", 64), passed: requireBoolean(p.passed, "passed"), nowUtcMs: now, shippingModeConfirmed: optionalEnum(p.shippingModeConfirmed, "shippingModeConfirmed", ["auto_pickup", "self_dropoff"] as const) }), (r, p) => `登记实物寄样验收 ${r.userId}（单号 ${p.trackingNo}）-> ${p.passed ? "通过" : "不通过"} (${r.stage})`, (r) => r._id),
  "admin.funnelReleaseWaitCapacity": auditedCall("funnelReleaseWaitCapacity", ({ ctx, now }, p) => funnelSvc.releaseWaitCapacityToContract(ctx.db, { userId: reqStr(p, "userId"), nowUtcMs: now }), (r) => `放行供需等候池织女 ${r.userId} 进入待签约阶段`, (r) => r._id),
  "admin.funnelPassTrialPhotos": auditedCall("funnelPassTrialPhotos", ({ ctx, now }, p) => funnelSvc.passTrialPhotosToSampleInspect(ctx.db, reqStr(p, "userId"), now), (r) => `通过申请织女 ${r.userId} 试钩拍照审核，进入实物寄样阶段`, (r) => r._id),
  "admin.arbitratePhotoReview": auditedCall("arbitratePhotoReview", ({ ctx, now }, p, adm) => fulfillment.adminArbitratePhotoReview(ctx.db, { reviewId: reqStr(p, "reviewId"), adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), notifyPort: ctx.ports.notify, nowUtcMs: now, rejectPartTags: p.rejectPartTags !== undefined ? optionalStringArray(p.rejectPartTags, "rejectPartTags", 10, 64) : undefined, rejectReason: optStr(p, "rejectReason", 300) }), (r, p) => `10秒仲裁审照单 ${p.reviewId} -> ${r.reviewStatus}`, (_r, p) => String(p.reviewId)),
  "admin.upsertReviewer": auditedCall("upsertReviewer", ({ ctx, now }, p) => fulfillment.upsertReviewerAccount(ctx.db, { username: reqStr(p, "username", 64), displayName: reqStr(p, "displayName", 64), password: optStr(p, "password", 128), status: optionalEnum(p.status, "status", ["active", "disabled"] as const), boundUserId: p.boundUserId !== undefined ? allowEmptyString(p.boundUserId, "boundUserId", "", 80) : undefined, nowUtcMs: now }), (r) => `维护审核员账号 ${r.username} (${r.displayName}) [${r.status}]`, (r) => r._id),
  "admin.listReviewers": adminRead(async ({ ctx }, p) => (await ctx.db.findWhere<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, { status: { $in: ["active", "disabled"] } }, undefined, { orderBy: { field: "createdAt", direction: "asc" }, limit: optionalBoundedInt(p.limit, "limit", 1, 200) ?? 100 })).map(sanitizeReviewerForClient)),
  "admin.reassignManualHold": auditedCall("reassignManualHold", ({ ctx, now }, p) => catalog.reassignManualHoldPackage(ctx.db, { packageId: reqStr(p, "packageId"), targetWeaverId: optStr(p, "targetWeaverId", 80), logisticsPort: ctx.ports.logistics, nowUtcMs: now }), (r, p) => p.targetWeaverId ? `异常包裹 ${r.package._id} 定向改派给织女 ${p.targetWeaverId}` : `异常包裹 ${r.package._id} 重置回公共派单池`, (r) => r.package._id),
  "admin.releaseManualHold": auditedCall("releaseManualHold", ({ ctx, now }, p, adm) => catalog.releaseManualHoldPackage(ctx.db, { packageId: reqStr(p, "packageId"), adminUserId: adm.sub, reason: optStr(p, "reason", 300), nowUtcMs: now }), (r) => `人工核实原位放行暂挂包裹 ${r.package._id} -> ${r.package.status}`, (r) => r.package._id),
  "admin.listTickets": adminRead(({ ctx }, p) => governance.listTickets(ctx.db, { status: optionalEnum(p.status, "status", ["open", "processing", "resolved"] as const), userId: optStr(p, "userId", 80), role: optionalEnum(p.role, "role", ["buyer", "weaver"] as const), limit: optionalBoundedInt(p.limit, "limit", 1, 200) ?? 100 })),
  "admin.resolveTicket": auditedCall("resolveTicket", ({ ctx, now }, p, adm) => governance.replyAndResolveTicket(ctx.db, { ticketId: reqStr(p, "ticketId"), handlerId: adm.sub, reply: allowEmptyString(p.reply, "reply", "", 2000), nextStatus: optionalEnum(p.nextStatus, "nextStatus", ["processing", "resolved"] as const), nowUtcMs: now }), (r) => `处理工单 ${r._id} -> ${r.status}`, (r) => r._id),
  "admin.setConfig": auditedAdmin("setConfig", async ({ ctx, now }, p, adm) => {
    const key = reqStr(p, "key"), val = requirePlainObject(p.value, "value");
    let syncedRecruitRegions: RegionCode[] | undefined;
    if (key === "recruitPolicy" && val.regionGates !== undefined) {
      syncedRecruitRegions = expandRegionGatesToActiveRegions(val.regionGates);
      if (syncedRecruitRegions.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "至少须保持一个开放招募大区");
    }
    const res = await catalog.upsertSystemConfig(ctx.db, key, val, adm.sub, now);
    if (syncedRecruitRegions) await catalog.upsertSystemConfig(ctx.db, "recruit", { activeRecruitRegions: syncedRecruitRegions }, adm.sub, now);
    return { data: res, targetId: res._id, summary: `更新系统动态配置项 ${res._id}` };
  }),
  "admin.getConfig": adminRead(({ ctx }, p) => catalog.getSystemConfig(ctx.db, reqStr(p, "key"))),
  "admin.generateBagStickers": auditedAdmin("generateBagStickers", async ({ ctx, now }, p) => {
    const weaverId = reqStr(p, "weaverId"), hasCodes = p.codes !== undefined && p.codes !== null;
    const res = await catalog.generateBagStickerBatch(ctx.db, hasCodes
      ? { weaverId, batchId: reqStr(p, "batchId"), codes: requireArray(p.codes, "codes", 1000).map((c, i) => requireString(c, `codes[${i}]`, 64)), nowUtcMs: now }
      : { weaverId, qty: optionalBoundedInt(p.qty, "qty", 1, 1000), batchId: optStr(p, "batchId", 80), nowUtcMs: now });
    return { data: res, targetId: res.batchId, summary: `为织女 ${weaverId} 生成封袋贴纸批次 ${res.batchId} (${res.createdCount} 张)` };
  }),
  "admin.listWeaverUnusedBagStickers": adminRead(({ ctx }, p) =>
    catalog.listWeaverUnusedBagStickers(ctx.db, { weaverId: reqStr(p, "weaverId", 80), limit: optionalBoundedInt(p.limit, "limit", 1, 100) })),
  "admin.confirmPackageSigned": auditedAdmin("confirmPackageSigned", async ({ ctx, now }, p, adm) => {
    const res = await fulfillment.confirmPackageSigned(ctx.db, { packageId: reqStr(p, "packageId"), signedAtMs: optionalPositiveInt(p.signedAtMs, "signedAtMs"), operatorId: adm.sub, now });
    return { data: res, targetId: res.packageId, summary: `运营确认包裹 ${res.packageId} 已签收（7天后自动进入待结款）` };
  }),
  "admin.upsertWeaverProfile": auditedAdmin("upsertWeaverProfile", async ({ ctx, now }, p) => {
    const res = await catalog.upsertWeaverProfileService(ctx.db, requirePlainObject(p, "payload") as unknown as catalog.UpsertWeaverProfileInput, { bankCryptoSecret: ctx.bankCryptoSecret ?? process.env.WXTZ_BANK_CRYPTO_KEY, now });
    invalidateBuyerCatalogCache(ctx.db as object);
    return { data: { user: sanitizeUserForClient(res.user), address: res.address, stockCount: res.stockCount }, targetId: res.user._id, summary: `维护织女档案 ${res.user.weaverNo ?? res.user._id}（${res.user.realName ?? res.user.nickname ?? ""} · ${res.user.pool ?? "mp"}）` };
  }),
  "admin.manageWeaverStatus": auditedAdmin("manageWeaverStatus", async ({ ctx, now }, p) => {
    const res = await governance.adminManageWeaverStatus(ctx.db, { userId: reqStr(p, "userId"), clearPenaltyPause: optionalBoolean(p.clearPenaltyPause, "clearPenaltyPause"), penaltyPauseUntil: optionalInt(p.penaltyPauseUntil, "penaltyPauseUntil"), creditScore: optionalBoundedInt(p.creditScore, "creditScore", 0, 130), acceptingOrders: optionalBoolean(p.acceptingOrders, "acceptingOrders"), now });
    invalidateBuyerCatalogCache(ctx.db as object);
    return { data: sanitizeUserForClient(res), targetId: res._id, summary: `调整织女 ${res.weaverNo ?? res._id} 治理状态（信用分 ${res.creditScore}，接单 ${res.acceptingOrders ? "开" : "关"}）` };
  }),
  "admin.liveSafeStockPlan": adminRead(async ({ ctx, now }, p) => {
    const horizonDays = optionalBoundedInt(p.horizonDays, "horizonDays", 1, 90) ?? await getConfigInt(ctx.db, "dispatch", "douyinHorizonDays", 5, 1, 20);
    const rawWeights = p.shareWeights !== undefined && p.shareWeights !== null ? requirePlainObject(p.shareWeights, "shareWeights") : {};
    const weights: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawWeights)) { const num = requireFiniteNumber(v, `shareWeights.${k}`); if (num < 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 shareWeights.${k} 不能为负数`); weights[k] = num; }
    const [{ basePlan, finCfg }, products, styles] = await Promise.all([
      computeLiveSafeStockSnapshot(ctx.db, { nowUtcMs: now, horizonDays, shopFilter: optStr(p, "doudianShopId", 32), shareWeights: weights }),
      ctx.db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, {}),
      ctx.db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
    ]);
    const effLegalEntityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || ctx.legalEntityId || DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
    const finCfgWithEntity = { ...finCfg, legalEntityId: effLegalEntityId };
    const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, effLegalEntityId);
    const priceBySku = new Map<string, number>();
    for (const prod of products) if (prod.skuCode && Number(prod.priceFen) > 0 && (!priceBySku.has(prod.skuCode) || prod.isOnSale)) priceBySku.set(prod.skuCode, Number(prod.priceFen));
    const styleBySku = new Map<string, StyleDoc>(styles.map((s) => [s._id, s]));
    const resolveSkuPriceFen = (skuCode: string): number => {
      const direct = priceBySku.get(skuCode);
      if (direct && direct > 0) return direct;
      const st = styleBySku.get(skuCode);
      const costFloor = st ? Number(st.craftFeeFen ?? 0) + Number(st.yarnPoolAccrualFen ?? 0) : 0;
      if (skuCode.endsWith("-CUST")) {
        const baseSku = skuCode.slice(0, -5);
        const basePrice = priceBySku.get(baseSku);
        const baseSt = st ?? styleBySku.get(baseSku);
        if (basePrice && basePrice > 0) {
          return Math.max(costFloor, basePrice + Number(baseSt?.customCraftBonusFen ?? 0));
        }
      }
      return Math.max(5800, costFloor);
    };
    const entries = Object.entries(basePlan);
    const warnFen = typeof finCfg.monthlyRevenueTaxAlertFen === "number" ? finCfg.monthlyRevenueTaxAlertFen : DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen;
    const hardStopFen = typeof finCfg.taxBrakeFen === "number" ? finCfg.taxBrakeFen : DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen;
    const remainingTotalFen = Math.max(0, hardStopFen - currentMonthSalesFen);
    const craftEntries = entries.filter(([, e]) => e.craftCapacity > 0);
    const isLtdBypassed = effLegalEntityId === "ltd" && (finCfg.taxBrakeFen === undefined || finCfg.taxBrakeFen === DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen);
    const shouldApportion = !isLtdBypassed && currentMonthSalesFen >= warnFen && craftEntries.length > 1;
    const totalShareWeight = shouldApportion
      ? craftEntries.reduce((s, [sku]) => s + (typeof weights[sku] === "number" && weights[sku]! > 0 ? weights[sku]! : 1), 0)
      : 0;
    return Object.fromEntries(entries.map(([skuCode, entry]) => {
      const budgetOverride = shouldApportion && entry.craftCapacity > 0 && totalShareWeight > 0
        ? Math.floor((remainingTotalFen * (typeof weights[skuCode] === "number" && weights[skuCode]! > 0 ? weights[skuCode]! : 1)) / totalShareWeight)
        : undefined;
      return [skuCode, applyTaxBrakeToPlanEntry(entry, currentMonthSalesFen, resolveSkuPriceFen(skuCode), finCfgWithEntity, budgetOverride !== undefined ? { remainingBudgetOverrideFen: budgetOverride } : undefined)];
    }));
  }),
  "admin.previewDouyinCsv": adminRead(({ ctx }, p) => douyin.previewDouyinImport(ctx.db, parseDouyinCsvArgs(p))),
  "admin.commitDouyinCsv": auditedAdmin("commitDouyinCsv", async ({ ctx, now }, p) => {
    const autoDispatchNow = optionalBoolean(p.autoDispatchNow, "autoDispatchNow") ?? false, skipCoolingOff = optionalBoolean(p.skipCoolingOff, "skipCoolingOff") ?? false, explicitDispatchableAt = optionalInt(p.dispatchableAtMs, "dispatchableAtMs");
    const saleMode = optionalEnum(p.saleMode, "saleMode", ["presale", "spot"] as const) ?? "presale";
    let dispatchableAtMs = explicitDispatchableAt ?? now;
    let spotDispatchableAtMs: number | undefined;
    if (explicitDispatchableAt === undefined) {
      if (skipCoolingOff) {
        dispatchableAtMs = now;
        spotDispatchableAtMs = now;
      } else {
        const cfg = await getTypedConfig(ctx.db, "doudian"), coolMin = saleMode === "spot" ? cfg.spotCoolMin : cfg.presaleCoolMin;
        if (typeof coolMin === "number" && Number.isSafeInteger(coolMin) && coolMin >= 0) dispatchableAtMs = now + coolMin * MINUTE_MS;
        if (typeof cfg.spotCoolMin === "number" && Number.isSafeInteger(cfg.spotCoolMin) && cfg.spotCoolMin >= 0) spotDispatchableAtMs = now + cfg.spotCoolMin * MINUTE_MS;
      }
    }
    const closedRefundExternalIds = p.closedRefundExternalIds !== undefined ? optionalStringArray(p.closedRefundExternalIds, "closedRefundExternalIds", 500, 64) : undefined;
    const closedRefundEntries = p.closedRefundEntries !== undefined && p.closedRefundEntries !== null
      ? requireArray(p.closedRefundEntries, "closedRefundEntries", 500).map((it, i) => {
          const o = requirePlainObject(it, `closedRefundEntries[${i}]`);
          const parentExternalOrderId = optStr(o, "parentExternalOrderId", 64);
          return { externalOrderId: reqStr(o, "externalOrderId", 64), ...(parentExternalOrderId ? { parentExternalOrderId } : {}) };
        })
      : undefined;
    const maxSingleCustomerMin = optionalPositiveInt(p.maxSingleCustomerMin, "maxSingleCustomerMin");
    const res = await douyin.commitDouyinImport(ctx.db, {
      ...parseDouyinCsvArgs(p),
      ...(closedRefundExternalIds?.length ? { closedRefundExternalIds } : {}),
      ...(closedRefundEntries?.length ? { closedRefundEntries } : {}),
      ...(maxSingleCustomerMin !== undefined ? { maxSingleCustomerMin } : {}),
      legalEntityId: await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId), doudianShopId: optStr(p, "doudianShopId", 32),
      dispatchableAtMs, ...(spotDispatchableAtMs !== undefined ? { spotDispatchableAtMs } : {}), enableEarlyMakeRefundChoice: optionalBoolean(p.enableEarlyMakeRefundChoice, "enableEarlyMakeRefundChoice") ?? false, nowUtcMs: now,
    });
    let dispatchTick: Awaited<ReturnType<typeof dispatch.dispatchPoolTick>> | null = null;
    if (autoDispatchNow) {
      const dispCfg = await getTypedConfig(ctx.db, "dispatch"), dispatchWindow = resolveDispatchWindow(dispCfg);
      dispatchTick = await dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...(typeof dispCfg.miniappHorizonDays === "number" ? { mpHorizonDays: dispCfg.miniappHorizonDays } : {}), ...(typeof dispCfg.douyinHorizonDays === "number" ? { liveHorizonDays: dispCfg.douyinHorizonDays } : {}), ...(dispatchWindow ? { dispatchWindow } : {}) });
    }
    return { data: { ...res, ...(dispatchTick ? { autoDispatchedCount: dispatchTick.dispatchedCount } : {}) }, summary: `导入抖店新包裹 ${res.createdPackages}，合并 ${res.mergedOrders}，拦退单 ${res.cancelledPreMake}${dispatchTick ? `，即时派单 ${dispatchTick.dispatchedCount}` : ""}` };
  }),
  "admin.holdPackage": auditedAdmin("holdPackage", async ({ ctx, now }, p, adm) => {
    const packageId = reqStr(p, "packageId");
    const reason = optStr(p, "reason", 200);
    const res = await catalog.holdPackageByAdmin(ctx.db, { packageId, reason, operatorId: adm.sub, nowUtcMs: now });
    return { data: res, targetId: packageId, summary: `手动暂挂包裹 ${packageId}（manual_hold）${reason ? `：${reason}` : ""}` };
  }),
  "admin.setAlertWebhook": auditedAdmin("setAlertWebhook", async ({ ctx, now }, p, adm) => {
    const url = p.url !== undefined ? (typeof p.url === "string" ? p.url.trim().slice(0, 600) : allowEmptyString(p.url, "url")) : undefined;
    const enabled = optionalBoolean(p.enabled, "enabled");
    const view = await saveCloudAlertWebhookConfig(ctx.db, { ...(url !== undefined ? { url } : {}), ...(enabled !== undefined ? { enabled } : {}) }, now, adm.sub);
    return { data: view, targetId: "alertWebhook", summary: url === "" ? "已清空云端手机告警 Webhook" : `已更新云端手机告警 Webhook（enabled=${view.enabled}, hasUrl=${view.hasUrl}）` };
  }),
  "admin.releaseCoolingPackage": auditedAdmin("releaseCoolingPackage", async ({ ctx, now }, p) => {
    const packageId = reqStr(p, "packageId");
    const existing = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    if (!existing) throw new AppError(ERROR_CODES.NOT_FOUND, `待派包裹 ${packageId} 不存在或已派发`);
    if (hasActiveAftersaleFreeze(existing)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹 ${packageId} 当前处于售后/退单冻结中，禁止提前放行派单`);
    if (existing.status !== "confirming" && existing.status !== "waiting_dispatch") throw new AppError(ERROR_CODES.NOT_FOUND, `待派包裹 ${packageId} 不存在或已派发`);
    const upd = await ctx.db.atomicUpdate<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      packageId,
      (cur) => (cur.status === "confirming" || cur.status === "waiting_dispatch") && !hasActiveAftersaleFreeze(cur),
      (cur) => ({ ...cur, dispatchableAt: 0, updatedAt: now }),
    );
    if (!upd.updated || !upd.doc) {
      const latest = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
      if (latest && hasActiveAftersaleFreeze(latest)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹 ${packageId} 当前处于售后/退单冻结中，禁止提前放行派单`);
      throw new AppError(ERROR_CODES.NOT_FOUND, `待派包裹 ${packageId} 不存在或已派发`);
    }
    const dispCfg = await getTypedConfig(ctx.db, "dispatch"), dispatchWindow = resolveDispatchWindow(dispCfg);
    const tick = await dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, ...(typeof dispCfg.miniappHorizonDays === "number" ? { mpHorizonDays: dispCfg.miniappHorizonDays } : {}), ...(typeof dispCfg.douyinHorizonDays === "number" ? { liveHorizonDays: dispCfg.douyinHorizonDays } : {}), ...(dispatchWindow ? { dispatchWindow } : {}) });
    return { data: { packageId, dispatchedCount: tick.dispatchedCount, tick }, targetId: packageId, summary: `放行包裹 ${packageId} 冷静期并立即派单 (${tick.dispatchedCount})` };
  }),
  "admin.promoteWeaverPool": auditedAdmin("promoteWeaverPool", async ({ ctx, now }, p) => {
    const pool = requireEnum(p.pool, "pool", ["live", "mp"] as const);
    const doc = await catalog.promoteWeaverPoolService(ctx.db, { userId: reqStr(p, "userId"), pool, doudianShopId: optStr(p, "doudianShopId", 32), markSynced: optionalBoolean(p.markSynced, "markSynced"), now });
    return { data: sanitizeUserForClient(doc), targetId: doc._id, summary: `切换织女 ${doc.weaverNo ?? doc._id} 至 ${pool} 排产池` };
  }),
  "admin.syncWeaverDoudianAddress": auditedAdmin("syncWeaverDoudianAddress", async ({ ctx, now }, p) => {
    const state = requireEnum(p.state, "state", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const) as DoudianAddrSyncState;
    const doc = await catalog.syncWeaverDoudianAddressService(ctx.db, { userId: reqStr(p, "userId"), state, doudianShopId: optStr(p, "doudianShopId", 32), fallbackCarrierTag: optStr(p, "fallbackCarrierTag", 16), markAddressDeleted: optionalBoolean(p.markAddressDeleted, "markAddressDeleted"), now });
    return { data: sanitizeUserForClient(doc), targetId: doc._id, summary: `抖店地址态更新 ${doc.weaverNo ?? doc._id} (${doc.doudianAddressAlias ?? ""}) -> ${state}` };
  }),
  "admin.listDoudianDispatchQueue": adminRead(async ({ ctx, now }, p) => {
    const shopId = optStr(p, "doudianShopId", 32);
    const [groups, liveWeavers] = await Promise.all([douyin.buildDoudianDispatchQueue(ctx.db, { shopId, nowUtcMs: now, onlyEligibleNow: optionalBoolean(p.onlyEligibleNow, "onlyEligibleNow") ?? false }), ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" })]);
    return { groups, addressTodos: await buildDoudianAddressTodosDetailed(ctx.db, liveWeavers, shopId) };
  }),
  "admin.getCopilotStateSnapshot": adminRead(async ({ ctx, now }, p) => {
    const shopId = optStr(p, "doudianShopId", 32);
    const [snap, liveWeavers, evictedWeavers, doudianCfg] = await Promise.all([
      douyin.getDoudianCopilotStateSnapshot(ctx.db, { shopId, nowUtcMs: now }),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { doudianAddrSyncState: { $in: ["cold_evicted", "retired"] } }),
      getTypedConfig(ctx.db, "doudian"),
    ]);
    return {
      ...snap,
      addressTodos: await buildDoudianAddressTodosDetailed(ctx.db, liveWeavers, shopId),
      addressDeletionTodos: buildDoudianAddressDeletionTodos(evictedWeavers, shopId),
      doudianSettings: resolveDoudianSettings(doudianCfg),
    };
  }),
  "admin.recordAutoReship": auditedAdmin("recordAutoReship", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipOutcome(ctx.db, { packageId: reqStr(p, "packageId", 80), failedCarrierCode: optStr(p, "failedCarrierCode", 32), newTrackingNo: reqStr(p, "newTrackingNo", 64), newCarrierCode: optStr(p, "newCarrierCode", 32), courierName: optStr(p, "courierName", 40), courierPhone: optStr(p, "courierPhone", 32), stationPhone: optStr(p, "stationPhone", 32), nowUtcMs: now });
    return { data: res, targetId: res.shipment._id, summary: `自动换快递重约成功 ${res.shipment.packageId} -> ${res.shipment.carrierCode ?? ""} ${res.shipment.trackingNo ?? ""}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}` };
  }),
  "admin.recordAutoReshipCancelOnly": auditedAdmin("recordAutoReshipCancelOnly", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipCancelOnly(ctx.db, { packageId: reqStr(p, "packageId", 80), failedCarrierCode: optStr(p, "failedCarrierCode", 32), expectedTrackingNo: optStr(p, "expectedTrackingNo", 64), reason: optStr(p, "reason", 300), nowUtcMs: now });
    return { data: res, targetId: res.shipment._id, summary: `自动换快递已撤旧单并回退待发 ${res.shipment.packageId}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}` };
  }),
  "admin.recordSyncedDoudianFlags": auditedAdmin("recordSyncedDoudianFlags", async ({ ctx, now }, p) => {
    const items = requireArray(p.items, "items", 200).map((it, i) => { const o = requirePlainObject(it, `items[${i}]`); return { packageId: reqStr(o, "packageId", 80), flagColor: requireEnum(o.flagColor, `items[${i}].flagColor`, ["none", "yellow", "red", "green"] as const) }; });
    const res = await douyin.recordSyncedDoudianFlags(ctx.db, { items, nowUtcMs: now });
    return { data: res, summary: `已记录抖店 4 色内部旗帜同步 ${res.updatedCount} 单` };
  }),
  "admin.reconcileDouyinShippingBills": auditedAdmin("reconcileDouyinShippingBills", async ({ ctx, now }, p) => {
    const res = await douyin.reconcileDouyinShippingBills(ctx.db, {
      bills: requireArray(p.bills, "bills", 5000) as douyin.DouyinShippingBillInputRow[],
      tolerateNegativeNet: optionalBoolean(p.tolerateNegativeNet, "tolerateNegativeNet"),
      nowUtcMs: now,
    });
    return { data: res, summary: `对账回填抖店在线寄件运费 ${res.updatedCount} 单（未命中 ${res.notFoundTrackingNos.length} 单）` };
  }),
  "admin.lookupOrderFulfillmentCard": adminRead(({ ctx }, p) => douyin.lookupDoudianOrderFulfillmentCard(ctx.db, { externalOrderId: reqStr(p, "externalOrderId", 64) })),
  "admin.batchLookupOrderFulfillmentCards": adminRead(({ ctx }, p) => douyin.batchLookupDoudianOrderFulfillmentCards(ctx.db, { externalOrderIds: p.externalOrderIds === undefined ? [] : optionalStringArray(p.externalOrderIds, "externalOrderIds", 200, 64) })),
  "admin.reportDoudianAnomalies": auditedAdmin("reportDoudianAnomalies", async ({ ctx, now }, p, adm) => {
    const rawItems = requireArray(p.items, "items", 200);
    if (rawItems.length === 0) return { data: { ticketsCreated: 0, ticketsSkippedExisting: 0, logisticsSynced: 0 }, summary: "包裹中心异常推送：空列表（新建 0 条）" };
    const normalized = rawItems.map((it, i) => {
      if (!it || typeof it !== "object" || Array.isArray(it)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `异常项第 ${i + 1} 条格式非法`);
      const o = it as Record<string, unknown>, anomalyTypes = optionalStringArray(o.anomalyTypes, "anomalyTypes", 10, 64);
      if (anomalyTypes.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `异常项第 ${i + 1} 条缺少 anomalyTypes`);
      return { externalOrderId: reqStr(o, "externalOrderId", 64), parentExternalOrderId: optStr(o, "parentExternalOrderId", 64), trackingNo: optStr(o, "trackingNo", 64), carrierCode: optStr(o, "carrierCode", 32), anomalyTypes, anomalyDesc: optStr(o, "anomalyDesc", 300) };
    });
    const RESOLVED_ANOMALY_DESC_RE = /^(?:已完结|已处理|已忽略|已解决|已关闭|resolved|handled|processed|closed|ignored)$/i;
    const isResolvedDesc = (desc?: string): boolean => {
      const parts = String(desc ?? "").split(/[；;,，]/).map((s) => s.trim()).filter(Boolean);
      return parts.length > 0 && parts.every((part) => RESOLVED_ANOMALY_DESC_RE.test(part));
    };
    const activeItems = normalized.filter((item) => !isResolvedDesc(item.anomalyDesc));
    const skippedResolvedCount = normalized.length - activeItems.length;
    const logisticsRes = activeItems.length > 0
      ? await douyin.importDouyinLogisticsCsv(ctx.db, { rows: activeItems.map(({ externalOrderId, parentExternalOrderId, trackingNo, carrierCode, anomalyTypes }) => ({ externalOrderId, ...(parentExternalOrderId ? { parentExternalOrderId } : {}), trackingNo, carrierCode, anomalyTypes })), nowUtcMs: now })
      : { pickupScheduledUpdated: 0, shippedUpdated: 0 };
    const activeRelated = new Set((await ctx.db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: { $in: ["open", "processing"] } })).map((t) => t.relatedId).filter(Boolean));
    let ticketsCreated = 0, ticketsSkippedExisting = skippedResolvedCount;
    for (const item of activeItems) {
      const key = item.trackingNo || item.externalOrderId;
      if (activeRelated.has(key)) { ticketsSkippedExisting++; continue; }
      const content = [`[抖店包裹异常] 订单 ${item.externalOrderId}`, item.trackingNo ? `运单 ${item.trackingNo}` : "", `异常：${item.anomalyTypes.join(" / ")}`, item.anomalyDesc ? `说明：${item.anomalyDesc}` : ""].filter(Boolean).join(" | ");
      await governance.submitTicket(ctx.db, { userId: adm.sub, role: "weaver", type: "order_issue", relatedId: key, content, nowUtcMs: now });
      activeRelated.add(key); ticketsCreated++;
    }
    return { data: { ticketsCreated, ticketsSkippedExisting, logisticsSynced: logisticsRes.pickupScheduledUpdated + logisticsRes.shippedUpdated }, summary: `包裹中心异常推送：新建工单 ${ticketsCreated} 条，跳过已开 ${ticketsSkippedExisting} 条` };
  }),
  "admin.resetCancelledDouyinPickup": auditedAdmin("resetCancelledDouyinPickup", async ({ ctx, now }, p) => {
    const res = await douyin.resetCancelledDouyinPickup(ctx.db, {
      packageId: optStr(p, "packageId", 80),
      trackingNo: optStr(p, "trackingNo", 64),
      reason: optStr(p, "reason", 300),
      nowUtcMs: now,
    });
    return {
      data: res,
      targetId: res.packageId,
      summary: res.alreadyReset
        ? `包裹 ${res.packageId} 运单已处于待重发状态`
        : `重置已取消抖店运单 ${res.voidedTrackingNo ?? ""}（包裹 ${res.packageId} 已回退待重发）`,
    };
  }),
  "admin.importDouyinLogistics": auditedAdmin("importDouyinLogistics", async ({ ctx, now }, p) => {
    const res = await douyin.importDouyinLogisticsCsv(ctx.db, { rows: (p.rows !== undefined ? requireArray(p.rows, "rows", 5000) : []) as douyin.DouyinLogisticsCsvRow[], nowUtcMs: now });
    return { data: res, summary: `回导抖店物流：待揽收单号 ${res.pickupScheduledUpdated} 单，实揽发货 ${res.shippedUpdated} 单，签收 ${res.signedUpdated} 单（去重 ${res.mergedDuplicatesCount} 行）` };
  }),
  "admin.checkWeaverAddressDeletePreflight": adminRead(async ({ ctx }, p) => {
    let userId = optStr(p, "userId", 80);
    const rawWeaverNo = optStr(p, "weaverNo", 64);
    const weaverNo = rawWeaverNo ? rawWeaverNo.toUpperCase() : undefined;
    if (!userId && weaverNo) {
      userId = (await findFirst<UserDoc>(ctx.db, COLLECTIONS.USERS, { weaverNo }))?._id;
      if (!userId) return { userId: "", weaverNo, userExists: false, canDelete: false, reason: "weaver_not_found", inFlightPackageIds: [], inFlightByStatus: {}, blockingShopIds: [] };
    }
    if (!userId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供 userId 或 weaverNo");
    return catalog.checkWeaverAddressDeletePreflight(ctx.db, {
      userId,
      doudianShopId: optStr(p, "doudianShopId", 32),
      allowDirtyAddressReplace: optionalBoolean(p.allowDirtyAddressReplace, "allowDirtyAddressReplace"),
    });
  }),
  "admin.exportSupplierYarnCsv": auditedCall("exportSupplierYarnCsv", ({ ctx, now }, p) => supply.exportSupplierCsvAndMarkDispatched(ctx.db, { weekKey: reqStr(p, "weekKey", 32), nowUtcMs: now }), (r) => `导出江浙沪主供应商线材单 ${r.exportedClaimCount} 笔并标为 dispatched`, (r) => r.exportBatchId),
  "admin.redownloadSupplierYarnCsv": auditedCall("redownloadSupplierYarnCsv", ({ ctx }, p) => supply.redownloadSupplierYarnCsv(ctx.db, reqStr(p, "exportBatchId")), (r) => `重新下载线材供应商批次 ${r.exportBatchId} CSV（${r.exportedClaimCount} 笔）`, (r) => r.exportBatchId),
  "admin.exportBankPayoutCsv": auditedCall("exportBankPayoutCsv", async ({ ctx, now, bankCryptoSecret }, p) => { const es = optionalBoolean(p.excelSafeBankCard, "excelSafeBankCard"); return supply.createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret, await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId), es !== undefined ? { excelSafeBankCard: es } : undefined); }, (r) => `生成14天网银批量结款单 ${r.payeeCount} 人，总额 ${r.totalAmountFen} 分`, (r) => r.batchId),
  "admin.redownloadBankPayoutCsv": auditedCall("redownloadBankPayoutCsv", ({ ctx, bankCryptoSecret }, p) => supply.redownloadBankPayoutCsv(ctx.db, { batchId: reqStr(p, "batchId"), bankCryptoSecret, excelSafeBankCard: optionalBoolean(p.excelSafeBankCard, "excelSafeBankCard") }), (r) => `重新下载网银结款批次 ${r.batchId} CSV（${r.payeeCount} 人，总额 ${r.totalAmountFen} 分）`, (r) => r.batchId),
  "admin.voidSettlementBatch": auditedCall("voidSettlementBatch", ({ ctx, now }, p) => supply.voidSettlementBatch(ctx.db, { batchId: reqStr(p, "batchId"), reason: reqStr(p, "reason", 500), now }), (r, p) => `作废未打款结款批次 ${r._id}：${p.reason}`, (r) => r._id),
  "admin.confirmBankPayoutPaid": auditedAdmin("confirmBankPayoutPaid", async ({ ctx, now }, p) => {
    const batchId = reqStr(p, "batchId"), failedWeaverIds = p.failedWeaverIds !== undefined ? optionalStringArray(p.failedWeaverIds, "failedWeaverIds", 500, 80) : undefined;
    const failReasons = p.failReasons !== undefined && p.failReasons !== null
      ? Object.fromEntries(Object.entries(requirePlainObject(p.failReasons, "failReasons")).flatMap(([w, v]) => { const c = optionalString(v, `failReasons.${w}`, 300); return c ? [[w, c] as const] : []; }))
      : undefined;
    const res = await supply.confirmSettlementBatchPaid(ctx.db, batchId, now, failedWeaverIds !== undefined || failReasons !== undefined ? { failedWeaverIds, failReasons } : undefined);
    return { data: res, targetId: batchId, summary: `确认结款批次汇出完成：成功 ${res.paidPayees} 人 / 失败 ${res.failedPayees} 人 / ${res.settledPackages} 包` };
  }),
  "admin.resolveRefund": auditedCall("resolveRefund", ({ ctx, now }, p, adm) => mall.resolvePendingRefundByAdmin(ctx.db, { refundId: reqStr(p, "refundId"), adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now }), (r, p) => `${p.approve ? "同意" : "驳回"}退款单 ${r._id} (${r.trigger}) -> ${r.status}`, (r) => r._id),
  "admin.recordDouyinReturnAtStation": auditedCall("recordDouyinReturnAtStation", ({ ctx, now }, p, adm) => mall.recordDouyinReturnAtStation(ctx.db, { packageId: reqStr(p, "packageId"), adminUserId: adm.sub, advanceRatioBp: optionalInt(p.advanceRatioBp, "advanceRatioBp"), advanceFen: optionalPositiveInt(p.advanceFen, "advanceFen"), reason: optStr(p, "reason", 500), nowUtcMs: now }), (r) => `抖店7天退回平台站点 ${r.refund.packageId}，先付织女 ${r.advanceFen} 分，待重售尾款 ${r.remainingBalanceFen} 分`, (r) => r.refund._id),
  "admin.completeReturnStationResale": auditedCall("completeReturnStationResale", ({ ctx, now }, p, adm) => mall.completeReturnStationResale(ctx.db, { refundId: reqStr(p, "refundId"), adminUserId: adm.sub, resaleOrderId: reqStr(p, "resaleOrderId"), resalePriceFen: optionalInt(p.resalePriceFen, "resalePriceFen"), nowUtcMs: now }), (r) => `退货站点重售 (${r.refund.resaleOrderId})，补付织女尾款 ${r.paidBalanceFen} 分`, (r) => r.refund._id),
  "admin.recordPackageLogisticsLoss": auditedCall("recordPackageLogisticsLoss", ({ ctx, now }, p, adm) => mall.recordPackageLogisticsLoss(ctx.db, { packageId: reqStr(p, "packageId"), adminUserId: adm.sub, buyerRefundFen: optionalInt(p.buyerRefundFen, "buyerRefundFen"), reason: optStr(p, "reason", 500), paymentPort: ctx.ports.payment, nowUtcMs: now }), (r) => `包裹 ${r.packageId} 快递丢件先结织女全额工价，立项快递理赔`, (r) => r._id),
  "admin.recordCourierClaimRecovery": auditedCall("recordCourierClaimRecovery", ({ ctx, now }, p, adm) => mall.recordCourierClaimRecovery(ctx.db, { refundId: reqStr(p, "refundId"), adminUserId: adm.sub, claimedFen: optionalPositiveInt(p.claimedFen, "claimedFen"), claimRefNo: optStr(p, "claimRefNo", 80), writeOff: optionalBoolean(p.writeOff, "writeOff"), nowUtcMs: now }), (r) => `快递丢件理赔结案 ${r._id} -> ${r.courierClaimStatus} (${r.courierClaimedFen ?? 0} 分)`, (r) => r._id),
  "admin.releaseAftersaleHold": auditedCall("releaseAftersaleHold", ({ ctx, now }, p, adm) => mall.releaseAftersaleHold(ctx.db, { packageId: reqStr(p, "packageId"), adminUserId: adm.sub, reason: optStr(p, "reason", 300), resetScheduledWaybill: optionalBoolean(p.resetScheduledWaybill, "resetScheduledWaybill"), logisticsPort: ctx.ports.logistics, nowUtcMs: now }), (r) => `解除包裹 ${r._id} 售后冻结，恢复正常履约`, (r) => r._id),
  "admin.confirmDouyinPickupCancelled": auditedCall("confirmDouyinPickupCancelled", ({ ctx, now }, p, adm) => mall.confirmDouyinPickupCancelled(ctx.db, { packageId: reqStr(p, "packageId"), outcome: requireEnum(p.outcome, "outcome", ["cancelled", "already_picked_up", "cancel_failed"] as const), adminUserId: adm.sub, reason: optStr(p, "reason", 300), nowUtcMs: now }), (r, p) => `抖店已打单退货撤件结果 (${r.package._id}) -> ${p.outcome}`, (r) => r.package._id),
  "admin.resolveInTransitReturn": auditedCall("resolveInTransitReturn", ({ ctx, now }, p, adm) => mall.resolveInTransitReturn(ctx.db, { packageId: reqStr(p, "packageId"), outcome: requireEnum(p.outcome, "outcome", ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] as const), adminUserId: adm.sub, interceptFeeFen: optionalInt(p.interceptFeeFen, "interceptFeeFen"), returnTrackingNo: optStr(p, "returnTrackingNo", 64), advanceRatioBp: optionalInt(p.advanceRatioBp, "advanceRatioBp"), advanceFen: optionalPositiveInt(p.advanceFen, "advanceFen"), reason: optStr(p, "reason", 300), paymentPort: ctx.ports.payment, nowUtcMs: now }), (r, p) => `在途退货拦截收口 (${r.packageId}) -> ${p.outcome}`, (r) => r.packageId),
  "admin.confirmPendingAftersaleRefund": auditedAdmin("confirmPendingAftersaleRefund", async ({ ctx, now }, p) => {
    const packageId = reqStr(p, "packageId"), pkg = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
    if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "该操作仅适用于抖店渠道包裹，小程序退款请走 admin.resolveRefund");
    const explicitIds = p.confirmedExternalOrderIds !== undefined ? optionalStringArray(p.confirmedExternalOrderIds, "confirmedExternalOrderIds", 50, 64) : undefined;
    const explicitRealIds = p.resolvedRealRefundIds !== undefined ? optionalStringArray(p.resolvedRealRefundIds, "resolvedRealRefundIds", 50, 64) : [];
    const noteRealIds = typeof pkg.aftersaleNote === "string"
      ? [...pkg.aftersaleNote.matchAll(/真实退单\s*([A-Za-z0-9_-]+)/g)].map((m) => m[1]!).filter(Boolean)
      : [];
    const isAmbiguousSynthPkg =
      pkg.externalOrderIds.length > 1 &&
      (pkg.externalOrderIds.some((id) => hasSyntheticChildSuffix(id)) &&
        ((typeof pkg.aftersaleNote === "string" && pkg.aftersaleNote.includes("多SKU合成子单")) ||
          (pkg.aftersaleOrderIds !== undefined && pkg.aftersaleOrderIds.length === pkg.externalOrderIds.length)));
    if ((!explicitIds || explicitIds.length === 0) && isAmbiguousSynthPkg) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "多SKU合成子单局部退单必须通过 confirmedExternalOrderIds 指定要确认退单的子单号，防止误杀健康子单");
    }
    let extIds: string[];
    if (explicitIds && explicitIds.length > 0) {
      const allowed = new Set(pkg.externalOrderIds);
      const invalid = explicitIds.filter((id) => !allowed.has(id));
      if (invalid.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `指定退单外部单号不属于该包裹：${invalid.join("、")}`);
      extIds = explicitIds;
    } else if (pkg.aftersaleOrderIds && pkg.aftersaleOrderIds.length > 0) {
      extIds = pkg.aftersaleOrderIds;
    } else if (pkg.externalOrderIds.length === 1) {
      extIds = pkg.externalOrderIds;
    } else if (pkg.externalOrderIds.length > 1) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "合单包裹缺少明确售后子单记录，请通过 confirmedExternalOrderIds 指定要确认退单的子单号");
    } else {
      extIds = [];
    }
    if (!extIds.length) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "该包裹缺少关联抖店外部订单号");
    const res = await douyin.commitDouyinImport(ctx.db, { orderRows: [], refundRows: extIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded" as const, stage: "confirmed" as const, reason: optStr(p, "reason", 300) ?? "运营后台确认已退单" })), dispatchableAtMs: now, nowUtcMs: now });
    const realIdsToTombstone = [...new Set([...explicitRealIds, ...noteRealIds])].filter((id) => !pkg.externalOrderIds.includes(id));
    if (realIdsToTombstone.length > 0) {
      const confirmedIdx = await ctx.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extIds[0]!));
      for (const realId of realIdsToTombstone) {
        const tombKey = externalOrderIndexId("douyin_online", realId);
        if (!(await ctx.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, tombKey))) {
          await ctx.db.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
            _id: tombKey,
            orderId: confirmedIdx?.orderId ?? `resolved_refund_${realId}`,
            packageId: confirmedIdx?.packageId ?? "resolved_synthetic_refund",
            ...(confirmedIdx?.parentExternalOrderId ? { parentExternalOrderId: confirmedIdx.parentExternalOrderId } : {}),
            createdAt: now,
          });
        }
      }
      if (isAmbiguousSynthPkg) {
        const surviving = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
        if (surviving && surviving.aftersaleState === "pending_review" && surviving.externalOrderIds.length > 0) {
          const cleared = await ctx.db.atomicUpdate<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES,
            packageId,
            (cur) => cur.aftersaleState === "pending_review",
            (cur) => ({
              ...cur,
              aftersaleState: undefined,
              orderAftersaleMap: undefined,
              aftersaleOrderIds: undefined,
              pendingAftersaleOrderIds: undefined,
              aftersaleNote: undefined,
              ...(cur.status === "manual_hold" && !cur.assignedWeaverId && !cur.pendingRiskHoldReason && classifyDoudianPreDispatchAction({ buyerNote: cur.buyerNote, doudianRiskTags: cur.doudianRiskTags }) !== "hold_for_review" ? { status: "confirming" as const } : {}),
              version: cur.version + 1,
              updatedAt: now,
            }),
          );
          if (!cleared.updated) {
            throw new AppError(ERROR_CODES.CAS_CONFLICT, "解冻合成子单健康兄弟包发生并发冲突，请重试");
          }
        }
      }
    }
    return { data: res, targetId: packageId, summary: `确认待审核退单 (${packageId})，已转正式退单流转` };
  }),
  "admin.updateAftersaleReturnTracking": auditedCall("updateAftersaleReturnTracking", ({ ctx, now }, p) => mall.updateAftersaleReturnTracking(ctx.db, { packageId: reqStr(p, "packageId"), returnTrackingNo: reqStr(p, "returnTrackingNo", 64), note: optStr(p, "note", 300), nowUtcMs: now }), (r) => `登记包裹 ${r._id} 退货物流单号 ${r.aftersaleReturnTrackingNo}`, (r) => r._id),
  "admin.upsertYarn": catalogUpsert("upsertYarn", (db, b) => catalog.upsertYarnCatalogItem(db, b as unknown as YarnCatalogDoc), (r) => `维护线材/辅料目录 ${r._id} (${r.name})`),
  "admin.upsertPatternModule": catalogUpsert("upsertPatternModule", (db, b, now) => catalog.upsertPatternModule(db, b as unknown as Parameters<typeof catalog.upsertPatternModule>[1], now), (r) => `维护可拼装图解部件 ${r._id} (${r.name})`),
  "admin.upsertPattern": catalogUpsert("upsertPattern", (db, b, now) => catalog.upsertPattern(db, b as unknown as Parameters<typeof catalog.upsertPattern>[1], now), (r) => `维护歌词式图解 ${r._id} (款号 ${r.skuCode})`),
  "admin.upsertStyle": catalogUpsert("upsertStyle", async (db, b) => { const doc = await catalog.upsertStyleWithBom(db, b as unknown as Parameters<typeof catalog.upsertStyleWithBom>[1]); invalidateBuyerCatalogCache(db as object); return doc; }, (r) => `维护款式与克重BOM ${r._id} (材料费 ${r.materialCostFen} 分 / 计提 ${r.yarnPoolAccrualFen} 分)`),
  "admin.bindStyleDoudianProduct": auditedAdmin("bindStyleDoudianProduct", async ({ ctx }, p) => {
    const doudianProductId = p.doudianProductId !== undefined ? allowEmptyString(p.doudianProductId, "doudianProductId", "") : undefined;
    const autoSyncDoudianStock = optionalBoolean(p.autoSyncDoudianStock, "autoSyncDoudianStock");
    const doc = await catalog.bindStyleDoudianProduct(ctx.db, { skuCode: reqStr(p, "skuCode", 64), ...(doudianProductId !== undefined ? { doudianProductId } : {}), ...(autoSyncDoudianStock !== undefined ? { autoSyncDoudianStock } : {}) });
    invalidateBuyerCatalogCache(ctx.db as object);
    return { data: doc, targetId: doc._id, summary: `绑定款式 ${doc._id} 抖店商品 (${doc.doudianProductId ?? "未绑定"}) · 自动补库=${doc.autoSyncDoudianStock === true ? "开" : "关"}` };
  }),
  "admin.upsertProduct": catalogUpsert("upsertProduct", async (db, b, now) => { const doc = await catalog.upsertProduct(db, b as unknown as Parameters<typeof catalog.upsertProduct>[1], now); invalidateBuyerCatalogCache(db as object); return doc; }, (r) => `维护上架商品 ${r._id} (${r.title})`),
  "admin.listCatalogStudioAssets": adminRead(({ ctx }) => catalog.listCatalogStudioAssets(ctx.db)),
  "admin.publishUnifiedCatalogItem": auditedAdmin("publishUnifiedCatalogItem", async ({ ctx, now }, p) => {
    const body = requirePlainObject(p, "payload");
    const horizonDays = optionalBoundedInt(body.horizonDays, "horizonDays", 1, 90) ?? await getConfigInt(ctx.db, "dispatch", "douyinHorizonDays", 5, 1, 20);
    const published = await catalog.publishUnifiedCatalogItem(ctx.db, body as unknown as catalog.PublishUnifiedCatalogItemInput, now);
    invalidateBuyerCatalogCache(ctx.db as object);
    const { basePlan, finCfg } = await computeLiveSafeStockSnapshot(ctx.db, { nowUtcMs: now, horizonDays, shopFilter: optStr(body, "doudianShopId", 32) });
    const effLegalEntityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || ctx.legalEntityId || DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
    const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, effLegalEntityId);
    const skuPlan = basePlan[published.style._id] ?? { readyStock: 0, craftCapacity: 0, totalSafeQty: 0 };
    const { taxBrake } = applyTaxBrakeToPlanEntry(skuPlan, currentMonthSalesFen, Number(published.product.priceFen), { ...finCfg, legalEntityId: effLegalEntityId });
    const initialSafeStock = taxBrake.adjustedSafeQty;
    const draftSkus = published.doudianDraftSpec.skus;
    let allocatedSkus: Array<(typeof draftSkus)[number] & { initialSafeStock: number }>;
    if (draftSkus.length <= 1) {
      allocatedSkus = draftSkus.map((s) => ({ ...s, initialSafeStock }));
    } else {
      let remaining = initialSafeStock;
      allocatedSkus = draftSkus.map((s, idx) => {
        const perEntry = basePlan[s.skuCode];
        const perPrice = s.skuCode.endsWith("-CUST")
          ? Number(published.product.priceFen) + Number(published.style.customCraftBonusFen ?? 0)
          : Number(published.product.priceFen);
        const perBrake = perEntry
          ? applyTaxBrakeToPlanEntry(perEntry, currentMonthSalesFen, perPrice, { ...finCfg, legalEntityId: effLegalEntityId }).taxBrake.adjustedSafeQty
          : Math.floor(initialSafeStock / draftSkus.length);
        const share = idx === draftSkus.length - 1
          ? Math.max(0, Math.min(remaining, perBrake))
          : Math.max(0, Math.min(remaining, Math.min(perBrake, Math.ceil(initialSafeStock / draftSkus.length))));
        remaining = Math.max(0, remaining - share);
        return { ...s, initialSafeStock: share };
      });
    }
    return {
      data: { ...published, initialSafeStock, baseSafeStock: skuPlan.totalSafeQty, readyStock: skuPlan.readyStock, craftCapacity: skuPlan.craftCapacity, currentMonthSalesFen, taxBrake, doudianDraftSpec: { ...published.doudianDraftSpec, skus: allocatedSkus } },
      targetId: published.style._id, summary: `一次建品三端同源落库 ${published.style._id} (${published.product._id})，安全初始库存 ${initialSafeStock} 件`,
    };
  }),
  "admin.listWeavers": adminRead(async ({ ctx }) => {
    const [users, enrollments, activePkgs, addrs] = await Promise.all([
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { funnelStage: "approved" }),
      ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } }),
      ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { type: "weaver_send" }),
    ]);
    const stylesByWeaver = new Map<string, string[]>(), inHandByWeaver = new Map<string, number>(), addrByUser = indexDefaultAddressesByOwner(addrs);
    for (const e of enrollments) { const arr = stylesByWeaver.get(e.weaverId) ?? []; if (!arr.includes(e.skuCode)) arr.push(e.skuCode); stylesByWeaver.set(e.weaverId, arr); }
    for (const p of activePkgs) if (p.assignedWeaverId) inHandByWeaver.set(p.assignedWeaverId, (inHandByWeaver.get(p.assignedWeaverId) ?? 0) + 1);
    return {
      weavers: users.map((u) => {
        const c = sanitizeUserForClient(u);
        return {
          userId: c._id, weaverNo: c.weaverNo ?? c._id, name: c.realName || c.nickname || c.weaverNo || c._id, region: c.cityQuotaKey || c.regionCode || "未分区",
          pool: c.pool ?? "mp", shippingMode: c.shippingMode ?? "auto_pickup", doudianShopId: c.doudianShopId ?? "D1",
          doudianAddrSyncState: c.doudianAddrSyncState ?? "pending_sync", doudianAddressAlias: c.doudianAddressAlias ?? `${c.doudianShopId ?? "D1"}-${c.weaverNo ?? c._id}-${c.realName || c.nickname || ""}`,
          creditScore: c.creditScore ?? 100, acceptingOrders: Boolean(c.acceptingOrders), inHandCount: inHandByWeaver.get(c._id) ?? 0,
          completedCount: c.completedOrderCount ?? 0, certifiedStyles: stylesByWeaver.get(c._id) ?? [], smartAddr: formatSmartAddress(addrByUser.get(u._id)),
        };
      }).sort((a, b) => a.weaverNo.localeCompare(b.weaverNo)),
      d1SlotsUsed: countOccupiedSlotsFromWeavers(users, "D1"), d2SlotsUsed: countOccupiedSlotsFromWeavers(users, "D2"), doudianSlotLimit: 500,
    };
  }),
  "admin.toggleStyleEnrollment": auditedAdmin("toggleStyleEnrollment", async ({ ctx, now }, p, adm) => {
    const weaverId = reqStr(p, "weaverId", 80), skuCode = reqStr(p, "skuCode", 64), certified = requireBoolean(p.certified, "certified");
    const docId = styleEnrollmentId(skuCode, weaverId), legacyId = `enr_${weaverId}_${skuCode}`;
    const nextDoc = await ctx.db.transaction(async (tx) => {
      const [existing, legacy] = await Promise.all([tx.get<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, docId), tx.get<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, legacyId)]);
      const doc: StyleEnrollmentDoc = { _id: docId, skuCode, weaverId, creatorUserId: existing?.creatorUserId ?? legacy?.creatorUserId ?? adm.sub, status: certified ? "certified" : "revoked", certifiedBy: adm.sub, certifiedAt: now, createdAt: existing?.createdAt ?? legacy?.createdAt ?? now };
      await tx.put(COLLECTIONS.STYLE_ENROLLMENTS, doc);
      if (legacy && legacy.status !== "revoked") await tx.put(COLLECTIONS.STYLE_ENROLLMENTS, { ...legacy, status: "revoked", certifiedBy: adm.sub, certifiedAt: now });
      return doc;
    });
    invalidateBuyerCatalogCache(ctx.db as object);
    return { data: nextDoc, targetId: docId, summary: `${certified ? "开通" : "撤销"}织女 ${weaverId} 款式 ${skuCode} 认证` };
  }),
  "admin.getRecruitAdminState": adminRead(async ({ ctx }) => {
    const [cfgDoc, waitFunnels] = await Promise.all([ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitPolicy"), ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: "wait_capacity" })]);
    const userById = waitFunnels.length > 0 ? await getManyByIds<UserDoc>(ctx.db, COLLECTIONS.USERS, waitFunnels.map((f) => f.userId)) : new Map<string, UserDoc>();
    const waitingByRegion: Record<string, string[]> = { jzh: [], south_central: [], national: [] };
    for (const f of waitFunnels) { const r = userById.get(f.userId)?.regionCode ?? "national"; waitingByRegion[r === "jzh" || r === "south_central" ? r : "national"]!.push(f.userId); }
    const raw = (cfgDoc?.value ?? {}) as Record<string, unknown>;
    return {
      passPercentile: typeof raw.passPercentile === "number" ? raw.passPercentile : 30,
      regionGates: Array.isArray(raw.regionGates) ? raw.regionGates : [{ key: "jzh", name: "江浙沪核心区（浙 / 苏 / 沪）", open: true }, { key: "south_central", name: "次圈省市（皖 / 鲁 / 闽 / 粤）", open: false }, { key: "national", name: "全国其余省份（候补静默排队）", open: false }],
      quizBank: Array.isArray(raw.quizBank) ? raw.quizBank : [{ no: 1, title: "两张小熊挂件对比，你更愿意送闺蜜哪一只？", tag: "审美判断", weight: 15 }, { no: 2, title: "收到新图解遇到陌生针法，你平时怎么处理？", tag: "学习习惯", weight: 12 }, { no: 3, title: "家里每天大约有几小时安静的空闲时间？", tag: "工时稳定", weight: 10 }, { no: 4, title: "发现钩错两圈，通常会拆掉重来还是凑合藏线？", tag: "返工底线", weight: 18 }],
      waitingByRegion,
    };
  }),
  "admin.getAnalyticsSummary": adminRead(({ ctx, now }, p) => getAnalyticsSummaryFast(ctx.db, now, { forceRefresh: optionalBoolean(p.refresh, "refresh") ?? false })),
  ...adminHealthRoutes,
} satisfies RouteMap;
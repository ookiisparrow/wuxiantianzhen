import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, computeSafeLiveStockPlan, computeTaxBrakeSafeStock,
  formatCstYmd, isDoudianDispatchEligibleWeaver,
  type AddressDoc, type DoudianAddrSyncState, type OrderPackageDoc, type PhotoReviewDoc, type ProductDoc, type RecruitFunnelDoc,
  type RefundDoc, type RegionCode, type ReviewerAccountDoc, type SettlementBatchDoc, type ShipmentDoc, type StyleDoc,
  type StyleEnrollmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type WeaverStockDoc, type YarnCatalogDoc,
} from "@wxtz/shared";
import { getAnalyticsSummaryFast } from "../../kit/analytics.ts";
import { indexCertifiedEnrollments, summarizeWeaverBacklog, toCapacityWeaverInput } from "../../kit/capacity.ts";
import { findWhereChunked, getManyByIds } from "../../kit/db.ts";
import {
  DEFAULT_SETTINGS_VALUES, DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS, getTypedConfig, mergeSystemConfig,
  validateConfigPayload, type WarehouseAddressValue,
} from "../../kit/config.ts";
import { sanitizeReviewerForClient, sanitizeUserForClient } from "../../kit/crypto.ts";
import { buildDoudianAddressTodosDetailed, countOccupiedDoudianShopSlots, countOccupiedSlotsFromWeavers } from "../../kit/doudian.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../../kit/eligibility.ts";
import { recruitFunnelId, styleEnrollmentId } from "../../kit/ids.ts";
import {
  allowEmptyString, optionalBoolean, optionalBoundedInt, optionalEnum, optionalInt, optionalPositiveInt,
  optionalString, optionalStringArray, requireArray, requireBoolean, requireEnum, requireFiniteNumber,
  requirePlainObject, requireString,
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
  assertLoginNotRateLimited, assertNotMiniProgramClient, auditedAdmin, clearLoginFailures,
  computePasscodeFingerprint, constantTimePasscodeMatch, markAdminDeviceRevoked, recordLoginFailure, requireAdminSession,
} from "./guards.ts";
import { getConfigInt, getConfigString, resolveReviewPhotos } from "./helpers.ts";
import type { CloudRequestContext, RouteHandler, RouteMap } from "./types.ts";

const adminRead = (fn: RouteHandler): RouteHandler => async (rc, p) => { await requireAdminSession(rc.ctx, rc.now); return fn(rc, p); };
const reqStr = (p: Record<string, unknown>, k: string, max = 80) => requireString(p[k], k, max);
const optStr = (p: Record<string, unknown>, k: string, max = 64) => optionalString(p[k], k, max);

function signAdminSessionJwt(
  sub: string,
  exp: number,
  secret: string,
  extra?: { deviceId?: string; passcodeFp?: string },
): string {
  return signAdminJwt(
    {
      sub,
      role: "admin",
      exp,
      ...(extra?.deviceId ? { deviceId: extra.deviceId } : {}),
      ...(extra?.passcodeFp ? { passcodeFp: extra.passcodeFp } : {}),
    } as AdminTokenPayload,
    secret,
  );
}

function isLiveEligibleWeaver(w: UserDoc, nowUtcMs: number, shopFilter?: string): boolean {
  if (w.exitStatus === "exiting" || w.exitStatus === "exited") return false;
  if (w.pauseUntil !== undefined && w.pauseUntil > nowUtcMs) return false;
  if (w.penaltyPauseUntil !== undefined && w.penaltyPauseUntil > nowUtcMs) return false;
  if ((w.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) return false;
  return isDoudianDispatchEligibleWeaver(w, shopFilter);
}

function expandRegionGatesToActiveRegions(rawGates: unknown): RegionCode[] {
  if (!Array.isArray(rawGates)) return [];
  const out = new Set<RegionCode>();
  for (const item of rawGates) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (rec.open !== true || typeof rec.key !== "string") continue;
    const key = rec.key.trim();
    if (key === "jzh") out.add("jzh");
    else if (key === "south_central") out.add("south_central");
    else if (key === "national") {
      out.add("north");
      out.add("sw_ygc");
      out.add("nw");
    } else if (key === "north" || key === "sw_ygc" || key === "nw") {
      out.add(key);
    }
  }
  return [...out];
}

const parseDouyinCsvArgs = (p: Record<string, unknown>) => ({
  orderRows: requireArray(p.orderRows, "orderRows", 5000) as douyin.DouyinOrderCsvRow[],
  refundRows: p.refundRows !== undefined && p.refundRows !== null ? (requireArray(p.refundRows, "refundRows", 5000) as douyin.DouyinRefundCsvRow[]) : undefined,
  confirmZeroRefundsToday: optionalBoolean(p.confirmZeroRefundsToday, "confirmZeroRefundsToday") ?? false,
});

const catalogUpsert = <D extends { _id: string }>(
  action: string,
  run: (db: CloudRequestContext["db"], body: Record<string, unknown>, now: number) => Promise<D>,
  describe: (doc: D) => string,
): RouteHandler => auditedAdmin(action, async ({ ctx, now }, p) => {
  const res = await run(ctx.db, requirePlainObject(p, "payload"), now);
  return { data: res, targetId: res._id, summary: describe(res) };
});

const DEVICE_SESSION_PREFIX = "admin_device_session:";
const DEVICE_SESSION_TTL_MS = 30 * DAY_MS;
const ADMIN_JWT_TTL_MS = 12 * HOUR_MS;
const ADMIN_DEVICE_TYPES = ["win11_helper", "chrome_ext"] as const;
type AdminDeviceType = (typeof ADMIN_DEVICE_TYPES)[number];

interface AdminDeviceSessionValue {
  sub: string;
  tokenHash: string;
  passcodeFingerprint?: string;
  deviceLabel: string;
  deviceType?: AdminDeviceType;
  tokenPreview?: string;
  expiresAt: number;
  revoked: boolean;
  createdAt: number;
  lastRefreshedAt: number;
}

interface SanitizedDeviceSession {
  deviceId: string;
  name: string;
  deviceType: AdminDeviceType;
  sub: string;
  tokenPreview: string;
  issuedAt: number;
  expiresAt: number;
  lastSeenAt: number;
  active: boolean;
  revoked: boolean;
}

const SETTINGS_SECTION_FIELDS: Readonly<Record<string, ReadonlySet<string>>> = {
  doudian: new Set(["driver", "shipPolicy", "presaleCoolMin", "spotCoolMin"]),
  dispatch: new Set([
    "dispatchStart", "dispatchEnd", "reviewSlaHours", "miniappHorizonDays", "douyinHorizonDays",
    "cancelFreeHours", "stallPingHours", "stallReclaimHours", "stockClearDays",
  ]),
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
const timingSafeHexEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};
const resolveExpectedAdminPasscode = (ctx: CloudRequestContext): string => (ctx.adminPasscode ?? process.env.WXTZ_ADMIN_PASSCODE ?? "").trim();

async function persistNewDeviceSession(
  ctx: CloudRequestContext,
  operatorSub: string,
  expectedPasscode: string,
  now: number,
  deviceLabel?: string,
  deviceType: AdminDeviceType = "win11_helper",
): Promise<{
  deviceId: string;
  deviceLabel: string;
  deviceType: AdminDeviceType;
  tokenPreview: string;
  createdAt: number;
  refreshToken: string;
  refreshExpiresAt: number;
}> {
  const deviceId = `dev_${crypto.randomBytes(8).toString("hex")}`;
  const refreshToken = `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`;
  const refreshExpiresAt = now + DEVICE_SESSION_TTL_MS;
  const cleanLabel = (deviceLabel ?? "doudian-copilot").trim().slice(0, 64) || "doudian-copilot";
  const tokenPreview = maskRefreshToken(refreshToken);
  const val: AdminDeviceSessionValue = {
    sub: operatorSub,
    tokenHash: sha256Hex(refreshToken),
    ...(expectedPasscode.length >= 8
      ? { passcodeFingerprint: computePasscodeFingerprint(expectedPasscode, ctx.adminJwtSecret) }
      : {}),
    deviceLabel: cleanLabel,
    deviceType,
    tokenPreview,
    expiresAt: refreshExpiresAt,
    revoked: false,
    createdAt: now,
    lastRefreshedAt: now,
  };
  await ctx.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${DEVICE_SESSION_PREFIX}${deviceId}`,
    kind: "admin_device_session",
    value: { ...val },
    updatedAt: now,
  });
  return { deviceId, deviceLabel: cleanLabel, deviceType, tokenPreview, createdAt: now, refreshToken, refreshExpiresAt };
}

async function listSanitizedDeviceSessions(db: CloudRequestContext["db"], now: number): Promise<SanitizedDeviceSession[]> {
  const docs = await db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, { kind: "admin_device_session" }, (d) => d._id.startsWith(DEVICE_SESSION_PREFIX));
  const out: SanitizedDeviceSession[] = [];
  for (const doc of docs) {
    const deviceId = doc._id.slice(DEVICE_SESSION_PREFIX.length);
    const val = (doc.value ?? {}) as Partial<AdminDeviceSessionValue>;
    const issuedAt = typeof val.createdAt === "number" ? val.createdAt : (doc.updatedAt ?? 0);
    const expiresAt = typeof val.expiresAt === "number" ? val.expiresAt : 0;
    const lastSeenAt = typeof val.lastRefreshedAt === "number" ? val.lastRefreshedAt : issuedAt;
    const revoked = Boolean(val.revoked);
    const deviceType: AdminDeviceType = val.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper";
    const tokenPreview = typeof val.tokenPreview === "string" && val.tokenPreview
      ? val.tokenPreview
      : `wxtzrt_****${deviceId.slice(-4)}`;
    out.push({
      deviceId,
      name: typeof val.deviceLabel === "string" && val.deviceLabel ? val.deviceLabel : "doudian-copilot",
      deviceType,
      sub: typeof val.sub === "string" && val.sub ? val.sub : "usr_admin_01",
      tokenPreview,
      issuedAt,
      expiresAt,
      lastSeenAt,
      active: !revoked && expiresAt > now,
      revoked,
    });
  }
  out.sort((a, b) => b.issuedAt - a.issuedAt || a.deviceId.localeCompare(b.deviceId));
  return out;
}

async function buildSettingsSnapshot(ctx: CloudRequestContext, now: number) {
  const [
    doudianCfg, dispatchCfg, yarnCfg, settleCfg, finCfg, payCfg, authCfg, whCfg, legalCfg,
    devices, bagStickers, d1SlotsUsed, d2SlotsUsed,
  ] = await Promise.all([
    getTypedConfig(ctx.db, "doudian"),
    getTypedConfig(ctx.db, "dispatch"),
    getTypedConfig(ctx.db, "yarn"),
    getTypedConfig(ctx.db, "settlementPolicy"),
    getTypedConfig(ctx.db, "finance"),
    getTypedConfig(ctx.db, "payment"),
    getTypedConfig(ctx.db, "authMigration"),
    getTypedConfig(ctx.db, "warehouse"),
    getTypedConfig(ctx.db, "legal"),
    listSanitizedDeviceSessions(ctx.db, now),
    catalog.listBagStickerInventoryAndLowStock(ctx.db, { nowUtcMs: now }),
    countOccupiedDoudianShopSlots(ctx.db, "D1"),
    countOccupiedDoudianShopSlots(ctx.db, "D2"),
  ]);

  const legalEntityId =
    (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) ||
    ctx.legalEntityId?.trim() ||
    DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
  const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId);
  const activeMchId =
    (typeof payCfg.mchId === "string" && payCfg.mchId.trim()) ||
    ctx.wxpayMchId?.trim() ||
    DEFAULT_SETTINGS_VALUES.payment.mchId;
  const oldMchId = typeof payCfg.oldMchId === "string"
    ? payCfg.oldMchId
    : (legalEntityId === "sole_prop" && typeof payCfg.mchId === "string" ? payCfg.mchId : DEFAULT_SETTINGS_VALUES.payment.oldMchId);
  const newMchId = typeof payCfg.newMchId === "string"
    ? payCfg.newMchId
    : (legalEntityId === "ltd" && typeof payCfg.mchId === "string" ? payCfg.mchId : DEFAULT_SETTINGS_VALUES.payment.newMchId);

  const isProd = process.env.NODE_ENV === "production";
  const whFallback = (field: keyof WarehouseAddressValue): string =>
    isProd ? "" : String(DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS[field] ?? "");
  const wh: WarehouseAddressValue = {
    contactName: (typeof whCfg.contactName === "string" && whCfg.contactName.trim()) || whFallback("contactName"),
    contactPhone: (typeof whCfg.contactPhone === "string" && whCfg.contactPhone.trim()) || whFallback("contactPhone"),
    province: (typeof whCfg.province === "string" && whCfg.province.trim()) || whFallback("province"),
    city: (typeof whCfg.city === "string" && whCfg.city.trim()) || whFallback("city"),
    district: (typeof whCfg.district === "string" && whCfg.district.trim()) || whFallback("district"),
    detail: (typeof whCfg.detail === "string" && whCfg.detail.trim()) || whFallback("detail"),
  };
  const returnAddr = (typeof whCfg.fullAddress === "string" && whCfg.fullAddress.trim())
    || `${wh.province}${wh.city}${wh.district}${wh.detail}`;

  const shippingFeeFen = yarnCfg.shippingFeeFen ?? DEFAULT_SETTINGS_VALUES.yarn.shippingFeeFen;
  return {
    doudian: {
      driver: doudianCfg.driver ?? DEFAULT_SETTINGS_VALUES.doudian.driver,
      shipPolicy: doudianCfg.shipPolicy ?? DEFAULT_SETTINGS_VALUES.doudian.shipPolicy,
      presaleCoolMin: doudianCfg.presaleCoolMin ?? DEFAULT_SETTINGS_VALUES.doudian.presaleCoolMin,
      spotCoolMin: doudianCfg.spotCoolMin ?? DEFAULT_SETTINGS_VALUES.doudian.spotCoolMin,
    },
    dispatch: {
      dispatchStart: dispatchCfg.dispatchStart ?? DEFAULT_SETTINGS_VALUES.dispatch.dispatchStart,
      dispatchEnd: dispatchCfg.dispatchEnd ?? DEFAULT_SETTINGS_VALUES.dispatch.dispatchEnd,
      reviewSlaHours: dispatchCfg.reviewSlaHours ?? DEFAULT_SETTINGS_VALUES.dispatch.reviewSlaHours,
      miniappHorizonDays: dispatchCfg.miniappHorizonDays ?? DEFAULT_SETTINGS_VALUES.dispatch.miniappHorizonDays,
      douyinHorizonDays: dispatchCfg.douyinHorizonDays ?? DEFAULT_SETTINGS_VALUES.dispatch.douyinHorizonDays,
      cancelFreeHours: dispatchCfg.cancelFreeHours ?? DEFAULT_SETTINGS_VALUES.dispatch.cancelFreeHours,
      stallPingHours: dispatchCfg.stallPingHours ?? DEFAULT_SETTINGS_VALUES.dispatch.stallPingHours,
      stallReclaimHours: dispatchCfg.stallReclaimHours ?? DEFAULT_SETTINGS_VALUES.dispatch.stallReclaimHours,
      stockClearDays: dispatchCfg.stockClearDays ?? DEFAULT_SETTINGS_VALUES.dispatch.stockClearDays,
    },
    yarn: {
      skeinRedeemUnitFen: yarnCfg.skeinRedeemUnitFen ?? DEFAULT_SETTINGS_VALUES.yarn.skeinRedeemUnitFen,
      minShipSkeins: yarnCfg.minShipSkeins ?? DEFAULT_SETTINGS_VALUES.yarn.minShipSkeins,
      shippingFeeFen,
      shippingFeeInProvFen: yarnCfg.shippingFeeInProvFen ?? yarnCfg.shippingFeeFen ?? DEFAULT_SETTINGS_VALUES.yarn.shippingFeeInProvFen,
      shippingFeeCrossProvFen: yarnCfg.shippingFeeCrossProvFen ?? yarnCfg.shippingFeeFen ?? DEFAULT_SETTINGS_VALUES.yarn.shippingFeeCrossProvFen,
    },
    settlementPolicy: {
      douyinReturnAdvanceBp: settleCfg.douyinReturnAdvanceBp ?? DEFAULT_SETTINGS_VALUES.settlementPolicy.douyinReturnAdvanceBp,
    },
    entity: {
      legalEntityId,
      activeMchId,
      oldMchId,
      newMchId,
      selfShipReimbFen: payCfg.selfShipReimbFen ?? DEFAULT_SETTINGS_VALUES.payment.selfShipReimbFen,
      allowOpenidRebind: authCfg.allowOpenidRebind === true,
      allowUnionidRebind: authCfg.allowUnionidRebind === true,
      currentMonthSalesFen,
      monthlyRevenueTaxAlertFen: finCfg.monthlyRevenueTaxAlertFen ?? DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen,
      taxBrakeFen: finCfg.taxBrakeFen ?? DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen,
      solePropMonthlyCeilingFen: finCfg.solePropMonthlyCeilingFen ?? DEFAULT_SETTINGS_VALUES.finance.solePropMonthlyCeilingFen,
      d1SlotsUsed,
      d2SlotsUsed,
      doudianSlotLimit: 500,
    },
    warehouse: { ...wh, returnAddr },
    legal: {
      contractVersion: legalCfg.contractVersion ?? DEFAULT_SETTINGS_VALUES.legal.contractVersion,
      contractTitle: legalCfg.contractTitle ?? DEFAULT_SETTINGS_VALUES.legal.contractTitle,
      contractSummary: legalCfg.contractSummary ?? DEFAULT_SETTINGS_VALUES.legal.contractSummary,
      contractBody: legalCfg.contractBody ?? DEFAULT_SETTINGS_VALUES.legal.contractBody,
    },
    devices,
    bagStickers,
  };
}

function pickAllowedSectionPatch(section: string, raw: unknown): Record<string, unknown> {
  const obj = requirePlainObject(raw, section);
  const allowed = SETTINGS_SECTION_FIELDS[section];
  if (!allowed) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的配置分区：${section}`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!allowed.has(k)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置分区 ${section} 包含未知字段：${k}`);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function buildSyncedPaymentSettingsPatch(params: {
  rawPayPatch?: Record<string, unknown>;
  rawFinPatch?: Record<string, unknown>;
  existingPay: Record<string, unknown>;
  existingFin: Record<string, unknown>;
  fallbackLegalEntityId?: string;
}): Record<string, unknown> | null {
  const shouldSyncMch = Boolean(
    params.rawPayPatch?.oldMchId !== undefined ||
      params.rawPayPatch?.newMchId !== undefined ||
      params.rawFinPatch?.legalEntityId !== undefined,
  );
  if (!params.rawPayPatch && !shouldSyncMch) return null;

  const payPatch: Record<string, unknown> = { ...(params.rawPayPatch ?? {}) };
  if (payPatch.mchId === undefined && shouldSyncMch) {
    const mergedFin = { ...params.existingFin, ...(params.rawFinPatch ?? {}) };
    const mergedPay = { ...params.existingPay, ...payPatch };
    const effEntity =
      (typeof mergedFin.legalEntityId === "string" && mergedFin.legalEntityId.trim()) ||
      params.fallbackLegalEntityId?.trim() ||
      DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
    const effOld = typeof mergedPay.oldMchId === "string" ? mergedPay.oldMchId.trim() : "";
    const effNew = typeof mergedPay.newMchId === "string" ? mergedPay.newMchId.trim() : "";
    const syncedMch = effEntity === "ltd" && effNew ? effNew : effOld ? effOld : undefined;
    if (syncedMch) payPatch.mchId = syncedMch;
  }
  return Object.keys(payPatch).length > 0 ? payPatch : null;
}

export const routes: RouteMap = {
  "admin.login": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const expected = resolveExpectedAdminPasscode(ctx);
    if (expected.length < 8) throw new AppError(ERROR_CODES.FORBIDDEN, "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），禁止签发管理凭证");
    const operatorSub = optStr(p, "operatorId") ?? "usr_admin_01";
    assertLoginNotRateLimited(ctx, "admin", operatorSub, now);
    if (!constantTimePasscodeMatch(reqStr(p, "passcode", 256), expected)) {
      recordLoginFailure(ctx, "admin", operatorSub, now);
      throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令错误");
    }
    clearLoginFailures("admin", operatorSub);

    const issueRefreshToken = optionalBoolean(p.issueRefreshToken, "issueRefreshToken");
    const persistDevice = optionalBoolean(p.persistDevice, "persistDevice");
    const deviceType = optionalEnum(p.deviceType, "deviceType", ADMIN_DEVICE_TYPES);
    const deviceName = optStr(p, "deviceName", 64);
    const deviceLabel = optStr(p, "deviceLabel", 64);
    const isWebConsoleLabel = Boolean(deviceLabel && /^(admin[-_]?web|web[-_]?console|browser)/i.test(deviceLabel));
    const shouldPersistDevice =
      issueRefreshToken === false || persistDevice === false
        ? false
        : issueRefreshToken === true || persistDevice === true || deviceType !== undefined || deviceName !== undefined
          ? true
          : !isWebConsoleLabel;

    const exp = now + ADMIN_JWT_TTL_MS;
    const passcodeFp = computePasscodeFingerprint(expected, ctx.adminJwtSecret);
    if (!shouldPersistDevice) {
      const token = signAdminSessionJwt(operatorSub, exp, ctx.adminJwtSecret, { passcodeFp });
      await recordAdminAudit(ctx.db, {
        actorUserId: operatorSub,
        action: "admin.login",
        summary: "运营后台网页口令登录签发短效管理凭证（不落库 30 天设备会话）",
        nowUtcMs: now,
      });
      return { token, expiresAt: exp, sub: operatorSub };
    }

    const dev = await persistNewDeviceSession(
      ctx,
      operatorSub,
      expected,
      now,
      deviceName ?? deviceLabel,
      deviceType ?? "win11_helper",
    );
    const token = signAdminSessionJwt(operatorSub, exp, ctx.adminJwtSecret, { deviceId: dev.deviceId, passcodeFp });
    await recordAdminAudit(ctx.db, {
      actorUserId: operatorSub,
      action: "admin.login",
      targetId: dev.deviceId,
      summary: "运营后台口令登录签发短效凭证与 30 天可吊销设备续期凭证",
      nowUtcMs: now,
    });
    return { token, expiresAt: exp, sub: operatorSub, ...dev };
  },
  "admin.refreshSession": async ({ ctx, now }, p) => {
    assertNotMiniProgramClient(ctx);
    const deviceId = reqStr(p, "deviceId", 64);
    const refreshToken = reqStr(p, "refreshToken", 256);
    if (!/^dev_[a-f0-9]{8,32}$/.test(deviceId)) throw new AppError(ERROR_CODES.FORBIDDEN, "设备会话编号非法，请重新登录");
    const rateKey = `refresh:${deviceId}`;
    assertLoginNotRateLimited(ctx, "admin", rateKey, now);

    const incomingHash = sha256Hex(refreshToken);
    const key = `${DEVICE_SESSION_PREFIX}${deviceId}`;
    const doc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, key);
    const val = doc?.value as Partial<AdminDeviceSessionValue> | undefined;
    if (!val || val.revoked || typeof val.tokenHash !== "string" || typeof val.expiresAt !== "number" || val.expiresAt <= now) {
      recordLoginFailure(ctx, "admin", rateKey, now);
      throw new AppError(ERROR_CODES.FORBIDDEN, "设备免密续期凭证已过期或已吊销，请重新登录");
    }
    if (!timingSafeHexEqual(incomingHash, val.tokenHash)) {
      recordLoginFailure(ctx, "admin", rateKey, now);
      throw new AppError(ERROR_CODES.FORBIDDEN, "设备续期凭证校验失败，请重新登录");
    }
    const expected = resolveExpectedAdminPasscode(ctx);
    const mustVerifyPasscode =
      Boolean(val.passcodeFingerprint) ||
      process.env.NODE_ENV === "production" ||
      ctx.adminPasscode !== undefined ||
      process.env.WXTZ_ADMIN_PASSCODE !== undefined;
    let expectedFp: string | undefined;
    if (mustVerifyPasscode) {
      if (expected.length < 8) {
        throw new AppError(ERROR_CODES.FORBIDDEN, "未配置运营登录口令（WXTZ_ADMIN_PASSCODE 需至少 8 位），拒绝续期设备凭证");
      }
      expectedFp = computePasscodeFingerprint(expected, ctx.adminJwtSecret);
      if (!val.passcodeFingerprint || !timingSafeHexEqual(expectedFp, val.passcodeFingerprint)) {
        throw new AppError(ERROR_CODES.FORBIDDEN, "运营口令已变更，旧设备凭证已自动失效，请重新登录");
      }
    }

    const nextRefreshToken = `wxtzrt_${crypto.randomBytes(24).toString("base64url")}`;
    const nextRefreshExpiresAt = now + DEVICE_SESSION_TTL_MS;
    const nextHash = sha256Hex(nextRefreshToken);
    const nextPreview = maskRefreshToken(nextRefreshToken);
    const rotated = await ctx.db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      key,
      (cur) => {
        const cv = cur.value as Partial<AdminDeviceSessionValue> | undefined;
        return Boolean(
          cv &&
            cv.revoked !== true &&
            typeof cv.tokenHash === "string" &&
            timingSafeHexEqual(incomingHash, cv.tokenHash) &&
            typeof cv.expiresAt === "number" &&
            cv.expiresAt > now,
        );
      },
      (cur) => {
        const cv = cur.value as Partial<AdminDeviceSessionValue>;
        const nextVal: AdminDeviceSessionValue = {
          sub: typeof cv.sub === "string" && cv.sub ? cv.sub : "usr_admin_01",
          tokenHash: nextHash,
          ...(expectedFp ? { passcodeFingerprint: expectedFp } : cv.passcodeFingerprint ? { passcodeFingerprint: cv.passcodeFingerprint } : {}),
          deviceLabel: typeof cv.deviceLabel === "string" ? cv.deviceLabel : "doudian-copilot",
          deviceType: cv.deviceType === "chrome_ext" ? "chrome_ext" : "win11_helper",
          tokenPreview: nextPreview,
          expiresAt: nextRefreshExpiresAt,
          revoked: false,
          createdAt: typeof cv.createdAt === "number" ? cv.createdAt : now,
          lastRefreshedAt: now,
        };
        return { _id: key, kind: "admin_device_session", value: { ...nextVal }, updatedAt: now };
      },
    );
    if (!rotated.updated || !rotated.doc) {
      recordLoginFailure(ctx, "admin", rateKey, now);
      throw new AppError(ERROR_CODES.FORBIDDEN, "设备凭证已吊销或已被并发刷新，请重新登录");
    }
    clearLoginFailures("admin", rateKey);
    const finalSub = String((rotated.doc.value as Partial<AdminDeviceSessionValue>).sub || "usr_admin_01");
    const exp = now + ADMIN_JWT_TTL_MS;
    const token = signAdminSessionJwt(finalSub, exp, ctx.adminJwtSecret, {
      deviceId,
      ...(expectedFp ? { passcodeFp: expectedFp } : {}),
    });
    return { token, expiresAt: exp, sub: finalSub, deviceId, refreshToken: nextRefreshToken, refreshExpiresAt: nextRefreshExpiresAt };
  },
  "admin.issueDeviceSession": auditedAdmin("issueDeviceSession", async ({ ctx, now }, p, adm) => {
    const expected = resolveExpectedAdminPasscode(ctx);
    const deviceLabel = optStr(p, "deviceLabel", 64) ?? "doudian-copilot-pair";
    const deviceType = optionalEnum(p.deviceType, "deviceType", ADMIN_DEVICE_TYPES) ?? "win11_helper";
    const dev = await persistNewDeviceSession(ctx, adm.sub, expected, now, deviceLabel, deviceType);
    const exp = now + ADMIN_JWT_TTL_MS;
    const token = signAdminSessionJwt(adm.sub, exp, ctx.adminJwtSecret, {
      deviceId: dev.deviceId,
      ...(expected.length >= 8 ? { passcodeFp: computePasscodeFingerprint(expected, ctx.adminJwtSecret) } : {}),
    });
    return {
      data: { token, expiresAt: exp, sub: adm.sub, ...dev },
      targetId: dev.deviceId,
      summary: `签发插件一键配对设备凭证 ${dev.deviceId} (${deviceType})`,
    };
  }),
  "admin.listDeviceSessions": adminRead(({ ctx, now }) => listSanitizedDeviceSessions(ctx.db, now)),
  "admin.revokeDeviceSession": auditedAdmin("revokeDeviceSession", async ({ ctx, now }, p) => {
    const deviceId = reqStr(p, "deviceId", 64);
    const key = `${DEVICE_SESSION_PREFIX}${deviceId}`;
    const res = await ctx.db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      key,
      () => true,
      (cur) => ({
        _id: key,
        kind: "admin_device_session",
        value: { ...(cur.value as Record<string, unknown>), revoked: true },
        updatedAt: now,
      }),
    );
    markAdminDeviceRevoked(ctx.db as object, deviceId);
    if (!res.updated) return { data: { revoked: false, deviceId }, targetId: deviceId, summary: `吊销设备凭证 ${deviceId}（未找到）` };
    return { data: { revoked: true, deviceId }, targetId: deviceId, summary: `已吊销插件设备凭证 ${deviceId}` };
  }),
  "admin.getSettingsSnapshot": adminRead(({ ctx, now }) => buildSettingsSnapshot(ctx, now)),
  "admin.updateSettings": auditedAdmin("updateSettings", async ({ ctx, now }, p, adm) => {
    const body = requirePlainObject(p, "payload");
    const providedSections = Object.keys(body).filter((k) => body[k] !== undefined);
    if (providedSections.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "至少需要提供一个待更新的配置分区");
    }
    for (const sec of providedSections) {
      if (!Object.hasOwn(SETTINGS_SECTION_FIELDS, sec)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的系统配置分区：${sec}`);
      }
    }

    const rawPatches: Record<string, Record<string, unknown>> = {};
    for (const sec of providedSections) rawPatches[sec] = pickAllowedSectionPatch(sec, body[sec]);

    const keysToLoad = new Set(providedSections);
    if (keysToLoad.has("finance") || keysToLoad.has("payment")) {
      keysToLoad.add("finance");
      keysToLoad.add("payment");
    }
    const existingByKey: Record<string, Record<string, unknown>> = {};
    await Promise.all(
      [...keysToLoad].map(async (k) => {
        existingByKey[k] = await getTypedConfig(ctx.db, k);
      }),
    );

    const plannedWrites: Array<{ key: string; patch: Record<string, unknown> }> = [];
    for (const sec of ["doudian", "dispatch", "yarn", "settlementPolicy", "finance", "authMigration", "legal"] as const) {
      const patch = rawPatches[sec];
      if (!patch || Object.keys(patch).length === 0) continue;
      const merged = { ...(existingByKey[sec] ?? {}), ...patch };
      if (sec === "dispatch") {
        validateConfigPayload(sec, {
          dispatchStart: DEFAULT_SETTINGS_VALUES.dispatch.dispatchStart,
          dispatchEnd: DEFAULT_SETTINGS_VALUES.dispatch.dispatchEnd,
          ...merged,
        });
      } else if (sec === "finance") {
        validateConfigPayload(sec, {
          monthlyRevenueTaxAlertFen: DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen,
          taxBrakeFen: DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen,
          solePropMonthlyCeilingFen: DEFAULT_SETTINGS_VALUES.finance.solePropMonthlyCeilingFen,
          ...merged,
        });
      } else {
        validateConfigPayload(sec, merged);
      }
      plannedWrites.push({ key: sec, patch });
    }

    const payPatch = buildSyncedPaymentSettingsPatch({
      rawPayPatch: rawPatches.payment,
      rawFinPatch: rawPatches.finance,
      existingPay: existingByKey.payment ?? {},
      existingFin: existingByKey.finance ?? {},
      fallbackLegalEntityId: ctx.legalEntityId,
    });
    if (payPatch) {
      validateConfigPayload("payment", { ...(existingByKey.payment ?? {}), ...payPatch });
      plannedWrites.push({ key: "payment", patch: payPatch });
    }

    let partialWarehouseWrite: Record<string, unknown> | null = null;
    if (rawPatches.warehouse && Object.keys(rawPatches.warehouse).length > 0) {
      const rawWh = { ...rawPatches.warehouse };
      const existingWh = existingByKey.warehouse ?? {};
      const baseWh: Record<string, unknown> = {};
      for (const f of ["contactName", "contactPhone", "province", "city", "district", "detail", "fullAddress"] as const) {
        if (typeof existingWh[f] === "string" && existingWh[f]!.trim()) baseWh[f] = existingWh[f]!.trim();
      }
      const returnAddrRaw = rawWh.returnAddr;
      delete rawWh.returnAddr;
      if (returnAddrRaw !== undefined) {
        const cleanRet = requireString(returnAddrRaw, "warehouse.returnAddr", 300);
        rawWh.fullAddress = cleanRet;
        if (rawWh.detail === undefined) rawWh.detail = cleanRet.slice(0, 256);
      }
      const mergedWh: Record<string, unknown> = { ...baseWh, ...rawWh };
      const hasStructuredField = (["contactName", "contactPhone", "province", "city", "district"] as const).some(
        (f) => mergedWh[f] !== undefined,
      );
      if (hasStructuredField) {
        validateConfigPayload("warehouse", mergedWh);
        plannedWrites.push({ key: "warehouse", patch: mergedWh });
      } else {
        if (mergedWh.fullAddress !== undefined) requireString(mergedWh.fullAddress, "warehouse.fullAddress", 300);
        if (mergedWh.detail !== undefined) requireString(mergedWh.detail, "warehouse.detail", 256);
        partialWarehouseWrite = mergedWh;
      }
    }

    if (plannedWrites.length === 0 && !partialWarehouseWrite) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "提交的配置分区未包含任何有效变更字段");
    }

    const updatedSections: string[] = [];
    for (const item of plannedWrites) {
      await mergeSystemConfig(ctx.db, item.key, item.patch, now, undefined, adm.sub);
      updatedSections.push(item.key);
    }
    if (partialWarehouseWrite) {
      await ctx.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
        ...partialWarehouseWrite,
        _id: "warehouse",
        value: { ...partialWarehouseWrite },
        updatedBy: adm.sub,
        updatedAt: now,
      });
      updatedSections.push("warehouse");
    }

    const snapshot = await buildSettingsSnapshot(ctx, now);
    return {
      data: { updatedSections, snapshot },
      targetId: updatedSections.join(","),
      summary: `更新系统配置分区：${updatedSections.join("、")}`,
    };
  }),
  "admin.recordBagStickerReplenish": auditedAdmin("recordBagStickerReplenish", async ({ ctx, now }, p, adm) => {
    const res = await catalog.recordBagStickerReplenishment(ctx.db, {
      weaverId: reqStr(p, "weaverId"),
      mode: requireEnum(p.mode, "mode", ["solo", "yarn"] as const),
      qty: optionalBoundedInt(p.qty, "qty", 1, 500),
      note: optStr(p, "note", 300),
      batchId: optStr(p, "batchId", 80),
      idempotencyKey: optStr(p, "idempotencyKey", 120),
      operatorId: adm.sub,
      nowUtcMs: now,
    });
    return {
      data: res,
      targetId: res.batchId,
      summary: `登记织女 ${res.weaverNo} 袋码补寄 (${res.mode}) ${res.createdCount} 枚，批次 ${res.batchId}${res.idempotentReplay ? "（幂等重放）" : ""}`,
    };
  }),
  "admin.overview": adminRead(async ({ ctx, now }) => {
    const finCfg = await getTypedConfig(ctx.db, "finance");
    const entityId = finCfg.legalEntityId ?? ctx.legalEntityId;
    const [
      readyPackages, doudianDispatchGroups, liveWeavers, manualHoldPackages, escalatedReviews,
      rawFunnelCandidates, pendingStarterKits, pendingRefunds, returnStationItems, pendingCourierClaims,
      openTickets, currentMonthSalesFen, openSettlementBatches, settledBatches, latestReconcileDoc,
      coolingPackages, inTransitPackages, cancelPickupPendingPackages, otherAftersalePackages,
    ] = await Promise.all([
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "ready_to_ship" }),
      douyin.buildDoudianDispatchQueue(ctx.db),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }),
      ctx.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }),
      ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: { $in: ["apply_entry", "trial_make", "sample_inspect", "wait_capacity", "pending_contract"] } }),
      ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: "approved", starterKitStatus: "pending_pack" }),
      ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "failed"] } }),
      ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: "succeeded", returnStationStatus: "received_at_station" }),
      ctx.db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: "succeeded", courierClaimStatus: "pending" }),
      ctx.db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: { $in: ["open", "processing"] } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 30 }),
      governance.computeCurrentMonthSalesFen(ctx.db, now, entityId),
      ctx.db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: ["exported", "confirming"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 20 }),
      ctx.db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: ["paid", "voided"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 10 }),
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile"),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "confirming" }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "shipped" }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 30 }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { aftersaleState: "cancel_pickup_pending" }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
        aftersaleState: { $in: ["pending_review", "in_transit_intercept", "signed_return_pending"] },
      }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 60 }),
    ]);

    const activeAftersalePackages = Array.from(
      new Map([...cancelPickupPendingPackages, ...otherAftersalePackages].map((p) => [p._id, p])).values(),
    );

    const applyEntryCandidates = rawFunnelCandidates.filter((f) => f.stage === "apply_entry");
    const portfolioRevIds: string[] = [];
    const applyWithoutRevIdTargetIds: string[] = [];
    for (const f of applyEntryCandidates) {
      const revId = f.portfolioReviewId ?? (f.portfolioAttempts > 0 ? `rev_portfolio_${f.userId}_${f.portfolioAttempts}` : undefined);
      if (revId) portfolioRevIds.push(revId);
      else applyWithoutRevIdTargetIds.push(f._id);
    }
    const [portfolioRevMap, fallbackApprovedRevs] = await Promise.all([
      portfolioRevIds.length > 0 ? getManyByIds<PhotoReviewDoc>(ctx.db, COLLECTIONS.PHOTO_REVIEWS, portfolioRevIds) : Promise.resolve(new Map<string, PhotoReviewDoc>()),
      applyWithoutRevIdTargetIds.length > 0
        ? findWhereChunked<PhotoReviewDoc>(ctx.db, COLLECTIONS.PHOTO_REVIEWS, "targetId", applyWithoutRevIdTargetIds, { scene: "funnel_portfolio", status: "approved" })
        : Promise.resolve([] as PhotoReviewDoc[]),
    ]);
    const fallbackApprovedTargets = new Set(fallbackApprovedRevs.map((r) => r.targetId));
    const funnelCandidates = rawFunnelCandidates.filter((f) => {
      if (f.stage !== "apply_entry") return true;
      if ((f as unknown as { portfolioPassedAt?: unknown }).portfolioPassedAt) return false;
      const revId = f.portfolioReviewId ?? (f.portfolioAttempts > 0 ? `rev_portfolio_${f.userId}_${f.portfolioAttempts}` : undefined);
      if (revId) return portfolioRevMap.get(revId)?.status !== "approved";
      return !fallbackApprovedTargets.has(f._id);
    });
    const d1SlotsUsed = countOccupiedSlotsFromWeavers(liveWeavers, "D1");
    const d2SlotsUsed = countOccupiedSlotsFromWeavers(liveWeavers, "D2");
    const taxPolicy = {
      monthlyRevenueTaxAlertFen: finCfg.monthlyRevenueTaxAlertFen ?? DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen,
      taxBrakeFen: finCfg.taxBrakeFen ?? DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen,
      solePropMonthlyCeilingFen: finCfg.solePropMonthlyCeilingFen ?? DEFAULT_SETTINGS_VALUES.finance.solePropMonthlyCeilingFen,
    };
    const allShipPkgIds = [...new Set([...inTransitPackages.map((p) => p._id), ...activeAftersalePackages.map((p) => p._id)])];
    const relatedShipments = allShipPkgIds.length > 0
      ? await ctx.db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { packageId: { $in: allShipPkgIds } })
      : [];
    const shipByPkg = new Map<string, ShipmentDoc>();
    for (const s of relatedShipments) {
      if (s.packageId && !shipByPkg.has(s.packageId)) shipByPkg.set(s.packageId, s);
    }
    const aftersaleWeaverIds = [...new Set(activeAftersalePackages.map((p) => p.assignedWeaverId).filter((v): v is string => Boolean(v)))];
    const aftersaleWeaverMap = aftersaleWeaverIds.length > 0
      ? await getManyByIds<UserDoc>(ctx.db, COLLECTIONS.USERS, aftersaleWeaverIds)
      : new Map<string, UserDoc>();
    const aftersaleCases = activeAftersalePackages.map((p) => {
      const sh = shipByPkg.get(p._id);
      const w = p.assignedWeaverId ? aftersaleWeaverMap.get(p.assignedWeaverId) : undefined;
      const extOrderId = p.aftersaleOrderIds?.[0] ?? p.externalOrderIds[0] ?? p.orderIds[0] ?? p._id;
      const skuSummary = p.itemsSnapshot.map((it) => `${it.skuCode} × ${it.qty}`).join("、");
      const safeProofText =
        p.status === "making" || p.status === "photo_review" || p.status === "awaiting_seal" || p.status === "ready_to_ship"
          ? `您好，您的手工定制订单 ${extOrderId}（${skuSummary}）手艺人已投入手工制作，纯手工定制件不支持中途随意取消；如确实不再需要，烦请先和我们沟通确认。`
          : `您好，订单 ${extOrderId}（${skuSummary}）当前状态 ${p.status}${sh?.trackingNo ? `，运单号 ${sh.trackingNo}` : ""}，我们正在为您优先跟进售后处理。`;
      const craftFeeFen = p.itemsSnapshot.reduce((s, it) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1), 0);
      return {
        packageId: p._id,
        channel: p.channel,
        aftersaleState: p.aftersaleState!,
        stage: p.aftersaleState!,
        status: p.status,
        pkgStatus: p.status,
        craftFeeFen,
        orderIds: p.orderIds,
        externalOrderIds: p.externalOrderIds,
        aftersaleOrderIds: p.aftersaleOrderIds ?? p.externalOrderIds,
        primaryOrderId: extOrderId,
        skuSummary,
        weaverId: p.assignedWeaverId ?? "",
        weaverNo: w?.weaverNo ?? p.assignedWeaverId ?? "",
        weaverName: w?.realName || w?.nickname || w?.weaverNo || "",
        trackingNo: sh?.trackingNo ?? "",
        carrierCode: sh?.carrierCode ?? "",
        shipmentStatus: sh?.status ?? "",
        courierName: sh?.courierName ?? "",
        courierPhone: sh?.courierPhone ?? "",
        stationPhone: sh?.stationPhone ?? "",
        aftersaleReturnTrackingNo: p.aftersaleReturnTrackingNo ?? "",
        aftersaleNote: p.aftersaleNote ?? "",
        aftersaleRequestedAt: p.aftersaleRequestedAt ?? p.updatedAt,
        safeProofText,
      };
    });
    const [doudianAddressTodos, starterKitUsers, starterKitAddrs] = await Promise.all([
      buildDoudianAddressTodosDetailed(ctx.db, liveWeavers),
      pendingStarterKits.length > 0
        ? ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { _id: { $in: pendingStarterKits.map((k) => k.userId) } })
        : Promise.resolve([] as UserDoc[]),
      pendingStarterKits.length > 0
        ? ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, {
            ownerUserId: { $in: pendingStarterKits.map((k) => k.userId) },
            type: "weaver_send",
          })
        : Promise.resolve([] as AddressDoc[]),
    ]);
    const kitUserById = new Map(starterKitUsers.map((u) => [u._id, u]));
    const kitAddrByUser = new Map<string, AddressDoc>();
    for (const a of starterKitAddrs) {
      const prev = kitAddrByUser.get(a.ownerUserId);
      if (!prev || (a.isDefault && !prev.isDefault) || a.updatedAt > prev.updatedAt) kitAddrByUser.set(a.ownerUserId, a);
    }
    const enrichedStarterKits = pendingStarterKits.map((k) => {
      const u = kitUserById.get(k.userId);
      const a = kitAddrByUser.get(k.userId);
      const smartAddr = a
        ? `${a.contactName} ${a.contactPhone} ${a.province}${a.city}${a.district}${a.detail}`.trim()
        : "";
      return {
        ...k,
        weaverNo: u?.weaverNo ?? k.userId,
        realName: u?.realName || u?.nickname || u?.weaverNo || k.userId,
        smartAddr,
      };
    });
    return {
      readyToShipCount: readyPackages.length, readyPackages, doudianDispatchGroups,
      doudianAddressTodos, aftersaleCases,
      manualHoldPackages, escalatedReviews: await resolveReviewPhotos(ctx, escalatedReviews),
      funnelCandidates, pendingStarterKits: enrichedStarterKits, pendingRefunds, returnStationItems, pendingCourierClaims,
      openTicketsCount: openTickets.length, openTickets,
      currentMonthSalesFen, taxPolicy, d1SlotsUsed, d2SlotsUsed,
      coolingOrders: coolingPackages.map((p) => ({
        packageId: p._id,
        channel: p.channel,
        orderIds: p.orderIds,
        externalOrderIds: p.externalOrderIds,
        skuSummary: p.itemsSnapshot.map((it) => `${it.skuCode} × ${it.qty}`).join("、"),
        dispatchableAt: p.dispatchableAt ?? now,
        remainMin: Math.max(0, Math.ceil(((p.dispatchableAt ?? now) - now) / MINUTE_MS)),
      })),
      inTransitPackages: inTransitPackages.map((p) => {
        const sh = shipByPkg.get(p._id);
        return {
          packageId: p._id,
          orderId: p.externalOrderIds[0] ?? p.orderIds[0] ?? p._id,
          weaverId: p.assignedWeaverId ?? "",
          trackingNo: sh?.trackingNo ?? "",
          pickedUpAt: sh?.pickedUpAt ?? p.shippedAt ?? p.updatedAt,
          status: p.status,
        };
      }),
      openSettlementBatches, settledBatches,
      latestReconcileStatus: latestReconcileDoc ? (latestReconcileDoc.value ?? latestReconcileDoc) : null,
    };
  }),
  "admin.shipStarterKit": auditedAdmin("shipStarterKit", async ({ ctx, now }, p) => {
    const res = await funnelSvc.shipStarterKitToWeaver(ctx.db, {
      userId: reqStr(p, "userId"), trackingNo: reqStr(p, "trackingNo", 64), carrier: optStr(p, "carrier", 32), costFen: optionalInt(p.costFen, "costFen"), nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `寄发平台自备开工套装给 ${res.userId}，单号 ${res.starterKitTrackingNo}` };
  }),
  "admin.funnelPassPortfolio": auditedAdmin("funnelPassPortfolio", async ({ ctx, now }, p, adm) => {
    const userId = reqStr(p, "userId"), fId = recruitFunnelId(userId);
    const reviews = await ctx.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "funnel_portfolio", targetId: fId }, (r) => r.status === "pending" || r.status === "needs_admin");
    let approvedCount = 0;
    for (const rev of reviews) {
      if ((await transitionDoc(ctx.db, COLLECTIONS.PHOTO_REVIEWS, rev, "approved", { finalDecisionBy: adm.sub, decidedAt: now }, now)).moved) approvedCount++;
    }
    return { data: { approvedCount }, targetId: fId, summary: `通过申请织女 ${userId} 历史作品初筛（共审结 ${approvedCount} 单）` };
  }),
  "admin.funnelApproveContract": auditedAdmin("funnelApproveContract", async ({ ctx, now }, p) => {
    const contractVersion = optStr(p, "contractVersion") ?? await getConfigString(ctx.db, "legal", "contractVersion");
    const res = await funnelSvc.signContractAndApproveWeaver(ctx.db, {
      userId: reqStr(p, "userId"), weaverNo: optStr(p, "weaverNo", 32), contractVersion,
      dailyCapacityMin: optionalPositiveInt(p.dailyCapacityMin, "dailyCapacityMin") ?? 240, nowUtcMs: now,
    });
    return { data: sanitizeUserForClient(res), targetId: res._id, summary: `确认实物考级终验与合作协议签署 (${res.contractVersion})，正式开通织女 ${res.weaverNo}` };
  }),
  "admin.funnelSampleInspect": auditedAdmin("funnelSampleInspect", async ({ ctx, now }, p) => {
    const userId = reqStr(p, "userId"), trackingNo = reqStr(p, "trackingNo", 64), passed = requireBoolean(p.passed, "passed");
    const res = await funnelSvc.recordPhysicalSampleInspection(ctx.db, {
      userId, trackingNo, passed, nowUtcMs: now,
      shippingModeConfirmed: optionalEnum(p.shippingModeConfirmed, "shippingModeConfirmed", ["auto_pickup", "self_dropoff"] as const),
    });
    return { data: res, targetId: res._id, summary: `登记实物寄样验收 ${userId}（单号 ${trackingNo}）-> ${passed ? "通过" : "不通过"} (${res.stage})` };
  }),
  "admin.funnelReleaseWaitCapacity": auditedAdmin("funnelReleaseWaitCapacity", async ({ ctx, now }, p) => {
    const res = await funnelSvc.releaseWaitCapacityToContract(ctx.db, { userId: reqStr(p, "userId"), nowUtcMs: now });
    return { data: res, targetId: res._id, summary: `放行供需等候池织女 ${res.userId} 进入待签约阶段` };
  }),
  "admin.funnelPassTrialPhotos": auditedAdmin("funnelPassTrialPhotos", async ({ ctx, now }, p) => {
    const userId = reqStr(p, "userId"), res = await funnelSvc.passTrialPhotosToSampleInspect(ctx.db, userId, now);
    return { data: res, targetId: res._id, summary: `通过申请织女 ${userId} 试钩拍照审核，进入实物寄样阶段` };
  }),
  "admin.arbitratePhotoReview": auditedAdmin("arbitratePhotoReview", async ({ ctx, now }, p, adm) => {
    const reviewId = reqStr(p, "reviewId");
    const res = await fulfillment.adminArbitratePhotoReview(ctx.db, {
      reviewId, adminUserId: adm.sub, approve: requireBoolean(p.approve, "approve"), nowUtcMs: now,
      rejectPartTags: p.rejectPartTags !== undefined ? optionalStringArray(p.rejectPartTags, "rejectPartTags", 10, 64) : undefined,
      rejectReason: optStr(p, "rejectReason", 300),
    });
    return { data: res, targetId: reviewId, summary: `10秒仲裁审照单 ${reviewId} -> ${res.reviewStatus}` };
  }),
  "admin.upsertReviewer": auditedAdmin("upsertReviewer", async ({ ctx, now }, p) => {
    const res = await fulfillment.upsertReviewerAccount(ctx.db, {
      username: reqStr(p, "username", 64), displayName: reqStr(p, "displayName", 64), password: optStr(p, "password", 128),
      status: optionalEnum(p.status, "status", ["active", "disabled"] as const),
      boundUserId: p.boundUserId !== undefined ? allowEmptyString(p.boundUserId, "boundUserId", "", 80) : undefined, nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `维护审核员账号 ${res.username} (${res.displayName}) [${res.status}]` };
  }),
  "admin.listReviewers": adminRead(async ({ ctx }, p) =>
    (await ctx.db.findWhere<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, { status: { $in: ["active", "disabled"] } }, undefined, {
      orderBy: { field: "createdAt", direction: "asc" }, limit: optionalBoundedInt(p.limit, "limit", 1, 200) ?? 100,
    })).map(sanitizeReviewerForClient),
  ),
  "admin.reassignManualHold": auditedAdmin("reassignManualHold", async ({ ctx, now }, p) => {
    const targetWeaverId = optStr(p, "targetWeaverId", 80);
    const res = await catalog.reassignManualHoldPackage(ctx.db, { packageId: reqStr(p, "packageId"), targetWeaverId, logisticsPort: ctx.ports.logistics, nowUtcMs: now });
    return { data: res, targetId: res.package._id, summary: targetWeaverId ? `异常包裹 ${res.package._id} 定向改派给织女 ${targetWeaverId}` : `异常包裹 ${res.package._id} 重置回公共派单池` };
  }),
  "admin.listTickets": adminRead(({ ctx }, p) =>
    governance.listTickets(ctx.db, {
      status: optionalEnum(p.status, "status", ["open", "processing", "resolved"] as const), userId: optStr(p, "userId", 80),
      role: optionalEnum(p.role, "role", ["buyer", "weaver"] as const), limit: optionalBoundedInt(p.limit, "limit", 1, 200) ?? 100,
    }),
  ),
  "admin.resolveTicket": auditedAdmin("resolveTicket", async ({ ctx, now }, p, adm) => {
    const res = await governance.replyAndResolveTicket(ctx.db, {
      ticketId: reqStr(p, "ticketId"), handlerId: adm.sub, reply: allowEmptyString(p.reply, "reply", "", 2000),
      nextStatus: optionalEnum(p.nextStatus, "nextStatus", ["processing", "resolved"] as const), nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `处理工单 ${res._id} -> ${res.status}` };
  }),
  "admin.setConfig": auditedAdmin("setConfig", async ({ ctx, now }, p, adm) => {
    const key = reqStr(p, "key");
    const val = requirePlainObject(p.value, "value");
    let syncedRecruitRegions: RegionCode[] | undefined;
    if (key === "recruitPolicy" && val.regionGates !== undefined) {
      syncedRecruitRegions = expandRegionGatesToActiveRegions(val.regionGates);
      if (syncedRecruitRegions.length === 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, "至少须保持一个开放招募大区");
      }
    }
    const res = await catalog.upsertSystemConfig(ctx.db, key, val, adm.sub, now);
    if (syncedRecruitRegions) {
      await catalog.upsertSystemConfig(ctx.db, "recruit", { activeRecruitRegions: syncedRecruitRegions }, adm.sub, now);
    }
    return { data: res, targetId: res._id, summary: `更新系统动态配置项 ${res._id}` };
  }),
  "admin.getConfig": adminRead(({ ctx }, p) => catalog.getSystemConfig(ctx.db, reqStr(p, "key"))),
  "admin.generateBagStickers": auditedAdmin("generateBagStickers", async ({ ctx, now }, p) => {
    const weaverId = reqStr(p, "weaverId");
    const hasCodes = p.codes !== undefined && p.codes !== null;
    const res = hasCodes
      ? await catalog.generateBagStickerBatch(ctx.db, {
          weaverId,
          batchId: reqStr(p, "batchId"),
          codes: requireArray(p.codes, "codes", 1000).map((c, idx) => requireString(c, `codes[${idx}]`, 64)),
          nowUtcMs: now,
        })
      : await catalog.generateBagStickerBatch(ctx.db, {
          weaverId,
          qty: optionalBoundedInt(p.qty, "qty", 1, 1000),
          batchId: optStr(p, "batchId", 80),
          nowUtcMs: now,
        });
    return { data: res, targetId: res.batchId, summary: `为织女 ${weaverId} 生成封袋贴纸批次 ${res.batchId} (${res.createdCount} 张)` };
  }),
  "admin.confirmPackageSigned": auditedAdmin("confirmPackageSigned", async ({ ctx, now }, p, adm) => {
    const res = await fulfillment.confirmPackageSigned(ctx.db, {
      packageId: reqStr(p, "packageId"), signedAtMs: optionalPositiveInt(p.signedAtMs, "signedAtMs"), operatorId: adm.sub, now,
    });
    return { data: res, targetId: res.packageId, summary: `运营确认包裹 ${res.packageId} 已签收（7天后自动进入待结款）` };
  }),
  "admin.upsertWeaverProfile": auditedAdmin("upsertWeaverProfile", async ({ ctx, now }, p) => {
    const res = await catalog.upsertWeaverProfileService(
      ctx.db,
      requirePlainObject(p, "payload") as unknown as catalog.UpsertWeaverProfileInput,
      { bankCryptoSecret: ctx.bankCryptoSecret ?? process.env.WXTZ_BANK_CRYPTO_KEY, now },
    );
    invalidateBuyerCatalogCache(ctx.db as object);
    return {
      data: { user: sanitizeUserForClient(res.user), address: res.address, stockCount: res.stockCount },
      targetId: res.user._id,
      summary: `维护织女档案 ${res.user.weaverNo ?? res.user._id}（${res.user.realName ?? res.user.nickname ?? ""} · ${res.user.pool ?? "mp"}）`,
    };
  }),

  "admin.manageWeaverStatus": auditedAdmin("manageWeaverStatus", async ({ ctx, now }, p) => {
    const res = await governance.adminManageWeaverStatus(ctx.db, {
      userId: reqStr(p, "userId"), clearPenaltyPause: optionalBoolean(p.clearPenaltyPause, "clearPenaltyPause"),
      penaltyPauseUntil: optionalInt(p.penaltyPauseUntil, "penaltyPauseUntil"),
      creditScore: optionalBoundedInt(p.creditScore, "creditScore", 0, 130),
      acceptingOrders: optionalBoolean(p.acceptingOrders, "acceptingOrders"), now,
    });
    invalidateBuyerCatalogCache(ctx.db as object);
    return { data: sanitizeUserForClient(res), targetId: res._id, summary: `调整织女 ${res.weaverNo ?? res._id} 治理状态（信用分 ${res.creditScore}，接单 ${res.acceptingOrders ? "开" : "关"}）` };
  }),

  "admin.liveSafeStockPlan": adminRead(async ({ ctx, now }, p) => {
    const horizonDays =
      optionalBoundedInt(p.horizonDays, "horizonDays", 1, 90) ??
      await getConfigInt(ctx.db, "dispatch", "douyinHorizonDays", 5, 1, 20);
    const rawWeights = p.shareWeights !== undefined && p.shareWeights !== null ? requirePlainObject(p.shareWeights, "shareWeights") : {};
    const weights: Record<string, number> = {};
    for (const [k, v] of Object.entries(rawWeights)) {
      const num = requireFiniteNumber(v, `shareWeights.${k}`);
      if (num < 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `参数 shareWeights.${k} 不能为负数`);
      weights[k] = num;
    }
    const shopFilter = optStr(p, "doudianShopId", 32);
    const [styles, rawLiveWeavers, activePkgs, unassignedBacklogPkgs, stocks, enrollments, finCfg, products] = await Promise.all([
      ctx.db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved", acceptingOrders: true }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: ["offered", "making", "photo_review"] } }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: { $in: ["confirming", "waiting_dispatch"] } }),
      ctx.db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
      ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
      getTypedConfig(ctx.db, "finance"),
      ctx.db.findWhere<ProductDoc>(COLLECTIONS.PRODUCTS, { isOnSale: true }),
    ]);
    const todayYmd = formatCstYmd(now);
    const liveWeavers = rawLiveWeavers.filter((w) => isLiveEligibleWeaver(w, now, shopFilter));
    const eligibleStockWeaverIds = new Set(
      liveWeavers.filter((w) => !(w.restDays ?? []).includes(todayYmd)).map((w) => w._id),
    );
    const { byWeaver } = indexCertifiedEnrollments(enrollments);
    const { backlogByWeaver, stalledWeavers } = summarizeWeaverBacklog(activePkgs);
    const unassignedMin = unassignedBacklogPkgs
      .filter((pkg) => !shopFilter || !pkg.doudianShopId || pkg.doudianShopId === shopFilter)
      .reduce((acc, pkg) => acc + pkg.totalMin, 0);
    const perWeaverShare = unassignedMin > 0 && liveWeavers.length > 0 ? Math.ceil(unassignedMin / liveWeavers.length) : 0;
    const stockBySku = new Map<string, number>();
    for (const s of stocks) {
      if (!eligibleStockWeaverIds.has(s.weaverId)) continue;
      stockBySku.set(s.skuCode, (stockBySku.get(s.skuCode) ?? 0) + s.availableQty);
    }

    const basePlan = computeSafeLiveStockPlan(
      liveWeavers.map((w) => toCapacityWeaverInput(w, (backlogByWeaver.get(w._id) ?? 0) + perWeaverShare, stalledWeavers.has(w._id), byWeaver.get(w._id) ?? [])),
      styles.map((st) => ({
        style: { skuCode: st._id, standardMin: st.standardMin, requiresEnrollment: st.requiresEnrollment },
        shareWeight: weights[st._id] ?? Math.floor(100 / Math.max(1, styles.length)),
        availableReadyStock: stockBySku.get(st._id) ?? 0,
      })),
      { nowUtcMs: now, horizonDays },
    );

    const entityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || ctx.legalEntityId;
    const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, entityId);
    const priceBySku = new Map<string, number>();
    for (const prod of products) {
      if (prod.skuCode && Number(prod.priceFen) > 0 && !priceBySku.has(prod.skuCode)) {
        priceBySku.set(prod.skuCode, Number(prod.priceFen));
      }
    }
    const brakedPlan: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: ReturnType<typeof computeTaxBrakeSafeStock> }> = {};
    for (const [skuCode, entry] of Object.entries(basePlan)) {
      const taxBrake = computeTaxBrakeSafeStock({
        baseSafeQty: entry.totalSafeQty,
        readyStockQty: entry.readyStock,
        currentMonthSalesFen: Number(currentMonthSalesFen),
        unitPriceFen: priceBySku.get(skuCode) ?? 5800,
        ...(typeof finCfg.monthlyRevenueTaxAlertFen === "number" ? { warnThresholdFen: finCfg.monthlyRevenueTaxAlertFen } : {}),
        ...(typeof finCfg.taxBrakeFen === "number" ? { hardStopFen: finCfg.taxBrakeFen } : {}),
      });
      brakedPlan[skuCode] = {
        readyStock: entry.readyStock,
        craftCapacity: taxBrake.craftCapQty,
        totalSafeQty: taxBrake.adjustedSafeQty,
        taxBrake,
      };
    }
    return brakedPlan;
  }),
  "admin.previewDouyinCsv": adminRead(({ ctx }, p) => douyin.previewDouyinImport(ctx.db, parseDouyinCsvArgs(p))),
  "admin.commitDouyinCsv": auditedAdmin("commitDouyinCsv", async ({ ctx, now }, p) => {
    const enableEarlyMakeRefundChoice = optionalBoolean(p.enableEarlyMakeRefundChoice, "enableEarlyMakeRefundChoice") ?? false;
    const autoDispatchNow = optionalBoolean(p.autoDispatchNow, "autoDispatchNow") ?? false;
    const explicitDispatchableAt = optionalInt(p.dispatchableAtMs, "dispatchableAtMs");
    const saleMode = optionalEnum(p.saleMode, "saleMode", ["presale", "spot"] as const) ?? "presale";
    let dispatchableAtMs = explicitDispatchableAt ?? now;
    if (explicitDispatchableAt === undefined) {
      const doudianCfg = await getTypedConfig(ctx.db, "doudian");
      const coolMin = saleMode === "spot" ? doudianCfg.spotCoolMin : doudianCfg.presaleCoolMin;
      if (typeof coolMin === "number" && Number.isSafeInteger(coolMin) && coolMin >= 0) {
        dispatchableAtMs = now + coolMin * MINUTE_MS;
      }
    }
    const closedRefundExternalIds = p.closedRefundExternalIds !== undefined
      ? optionalStringArray(p.closedRefundExternalIds, "closedRefundExternalIds", 500, 64)
      : undefined;
    const res = await douyin.commitDouyinImport(ctx.db, {
      ...parseDouyinCsvArgs(p),
      ...(closedRefundExternalIds?.length ? { closedRefundExternalIds } : {}),
      legalEntityId: await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId),
      doudianShopId: optStr(p, "doudianShopId", 32), dispatchableAtMs,
      enableEarlyMakeRefundChoice, nowUtcMs: now,
    });
    let dispatchTick: Awaited<ReturnType<typeof dispatch.dispatchPoolTick>> | null = null;
    if (autoDispatchNow && res.createdPackages > 0) {
      const dispCfg = await getTypedConfig(ctx.db, "dispatch");
      const dispatchWindow =
        typeof dispCfg.dispatchStart === "string" && dispCfg.dispatchStart && typeof dispCfg.dispatchEnd === "string" && dispCfg.dispatchEnd
          ? { start: dispCfg.dispatchStart, end: dispCfg.dispatchEnd }
          : undefined;
      dispatchTick = await dispatch.dispatchPoolTick(ctx.db, {
        nowUtcMs: now,
        ...(typeof dispCfg.miniappHorizonDays === "number" ? { mpHorizonDays: dispCfg.miniappHorizonDays } : {}),
        ...(typeof dispCfg.douyinHorizonDays === "number" ? { liveHorizonDays: dispCfg.douyinHorizonDays } : {}),
        ...(dispatchWindow ? { dispatchWindow } : {}),
      });
    }
    return {
      data: { ...res, ...(dispatchTick ? { autoDispatchedCount: dispatchTick.dispatchedCount } : {}) },
      summary: `导入抖店新包裹 ${res.createdPackages}，合并 ${res.mergedOrders}，拦退单 ${res.cancelledPreMake}${dispatchTick ? `，即时派单 ${dispatchTick.dispatchedCount}` : ""}`,
    };
  }),
  "admin.promoteWeaverPool": auditedAdmin("promoteWeaverPool", async ({ ctx, now }, p) => {
    const pool = requireEnum(p.pool, "pool", ["live", "mp"] as const);
    const doc = await catalog.promoteWeaverPoolService(ctx.db, {
      userId: reqStr(p, "userId"), pool, doudianShopId: optStr(p, "doudianShopId", 32), markSynced: optionalBoolean(p.markSynced, "markSynced"), now,
    });
    return { data: sanitizeUserForClient(doc), targetId: doc._id, summary: `切换织女 ${doc.weaverNo ?? doc._id} 至 ${pool} 排产池` };
  }),
  "admin.syncWeaverDoudianAddress": auditedAdmin("syncWeaverDoudianAddress", async ({ ctx, now }, p) => {
    const state = requireEnum(p.state, "state", ["pending_sync", "synced", "dirty_addr_changed", "cold_evicted", "retired"] as const) as DoudianAddrSyncState;
    const doc = await catalog.syncWeaverDoudianAddressService(ctx.db, {
      userId: reqStr(p, "userId"), state, doudianShopId: optStr(p, "doudianShopId", 32), fallbackCarrierTag: optStr(p, "fallbackCarrierTag", 16), now,
    });
    return { data: sanitizeUserForClient(doc), targetId: doc._id, summary: `抖店地址态更新 ${doc.weaverNo ?? doc._id} (${doc.doudianAddressAlias ?? ""}) -> ${state}` };
  }),
  "admin.listDoudianDispatchQueue": adminRead(async ({ ctx, now }, p) => {
    const shopId = optStr(p, "doudianShopId", 32);
    const onlyEligibleNow = optionalBoolean(p.onlyEligibleNow, "onlyEligibleNow") ?? false;
    const [groups, liveWeavers] = await Promise.all([
      douyin.buildDoudianDispatchQueue(ctx.db, { shopId, nowUtcMs: now, onlyEligibleNow }),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
    ]);
    return { groups, addressTodos: await buildDoudianAddressTodosDetailed(ctx.db, liveWeavers, shopId) };
  }),
  "admin.getCopilotStateSnapshot": adminRead(async ({ ctx, now }, p) => {
    const shopId = optStr(p, "doudianShopId", 32);
    const [snap, liveWeavers, doudianCfg] = await Promise.all([
      douyin.getDoudianCopilotStateSnapshot(ctx.db, { shopId, nowUtcMs: now }),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
      getTypedConfig(ctx.db, "doudian"),
    ]);
    return {
      ...snap,
      addressTodos: await buildDoudianAddressTodosDetailed(ctx.db, liveWeavers, shopId),
      doudianSettings: {
        driver: doudianCfg.driver ?? DEFAULT_SETTINGS_VALUES.doudian.driver,
        shipPolicy: doudianCfg.shipPolicy ?? DEFAULT_SETTINGS_VALUES.doudian.shipPolicy,
        presaleCoolMin: doudianCfg.presaleCoolMin ?? DEFAULT_SETTINGS_VALUES.doudian.presaleCoolMin,
        spotCoolMin: doudianCfg.spotCoolMin ?? DEFAULT_SETTINGS_VALUES.doudian.spotCoolMin,
      },
    };
  }),
  "admin.recordAutoReship": auditedAdmin("recordAutoReship", async ({ ctx, now }, p) => {
    const res = await douyin.recordAutoReshipOutcome(ctx.db, {
      packageId: reqStr(p, "packageId", 80),
      failedCarrierCode: optStr(p, "failedCarrierCode", 32),
      newTrackingNo: reqStr(p, "newTrackingNo", 64),
      newCarrierCode: optStr(p, "newCarrierCode", 32),
      courierName: optStr(p, "courierName", 40),
      courierPhone: optStr(p, "courierPhone", 32),
      stationPhone: optStr(p, "stationPhone", 32),
      nowUtcMs: now,
    });
    return {
      data: res,
      targetId: res.shipment._id,
      summary: `自动换快递重约成功 ${res.shipment.packageId} -> ${res.shipment.carrierCode ?? ""} ${res.shipment.trackingNo ?? ""}${res.carrierAutoBlocked ? `（已自动拉黑 ${res.carrierAutoBlocked}）` : ""}`,
    };
  }),
  "admin.recordSyncedDoudianFlags": auditedAdmin("recordSyncedDoudianFlags", async ({ ctx, now }, p) => {
    const rawItems = requireArray(p.items, "items", 200);
    const items = rawItems.map((it, idx) => {
      const obj = requirePlainObject(it, `items[${idx}]`);
      return {
        packageId: reqStr(obj, "packageId", 80),
        flagColor: requireEnum(obj.flagColor, `items[${idx}].flagColor`, ["none", "yellow", "red", "green"] as const),
      };
    });
    const res = await douyin.recordSyncedDoudianFlags(ctx.db, { items, nowUtcMs: now });
    return { data: res, summary: `已记录抖店 4 色内部旗帜同步 ${res.updatedCount} 单` };
  }),
  "admin.reconcileDouyinShippingBills": auditedAdmin("reconcileDouyinShippingBills", async ({ ctx, now }, p) => {
    const res = await douyin.reconcileDouyinShippingBills(ctx.db, {
      bills: requireArray(p.bills, "bills", 5000) as douyin.DouyinShippingBillInputRow[], nowUtcMs: now,
    });
    return { data: res, summary: `对账回填抖店在线寄件运费 ${res.updatedCount} 单（未命中 ${res.notFoundTrackingNos.length} 单）` };
  }),
  "admin.lookupOrderFulfillmentCard": adminRead(({ ctx }, p) =>
    douyin.lookupDoudianOrderFulfillmentCard(ctx.db, { externalOrderId: reqStr(p, "externalOrderId", 64) }),
  ),
  "admin.batchLookupOrderFulfillmentCards": adminRead(({ ctx }, p) => {
    const ids = p.externalOrderIds === undefined ? [] : optionalStringArray(p.externalOrderIds, "externalOrderIds", 200, 64);
    return douyin.batchLookupDoudianOrderFulfillmentCards(ctx.db, { externalOrderIds: ids });
  }),
  "admin.reportDoudianAnomalies": auditedAdmin("reportDoudianAnomalies", async ({ ctx, now }, p, adm) => {
    const rawItems = requireArray(p.items, "items", 200);
    if (rawItems.length === 0) return { data: { ticketsCreated: 0, ticketsSkippedExisting: 0, logisticsSynced: 0 }, summary: "包裹中心异常推送：空列表（新建 0 条）" };
    const normalized = rawItems.map((it, idx) => {
      if (!it || typeof it !== "object" || Array.isArray(it)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `异常项第 ${idx + 1} 条格式非法`);
      const obj = it as Record<string, unknown>;
      const anomalyTypes = optionalStringArray(obj.anomalyTypes, "anomalyTypes", 10, 64);
      if (anomalyTypes.length === 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `异常项第 ${idx + 1} 条缺少 anomalyTypes`);
      return {
        externalOrderId: reqStr(obj, "externalOrderId", 64), trackingNo: optStr(obj, "trackingNo", 64),
        carrierCode: optStr(obj, "carrierCode", 32), anomalyTypes, anomalyDesc: optStr(obj, "anomalyDesc", 300),
      };
    });
    const logisticsRes = await douyin.importDouyinLogisticsCsv(ctx.db, {
      rows: normalized.map(({ externalOrderId, trackingNo, carrierCode, anomalyTypes }) => ({ externalOrderId, trackingNo, carrierCode, anomalyTypes })),
      nowUtcMs: now,
    });
    const activeRelated = new Set(
      (await ctx.db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { status: { $in: ["open", "processing"] } })).map((t) => t.relatedId).filter(Boolean),
    );
    let ticketsCreated = 0, ticketsSkippedExisting = 0;
    for (const item of normalized) {
      const relatedKey = item.trackingNo || item.externalOrderId;
      if (activeRelated.has(relatedKey)) { ticketsSkippedExisting++; continue; }
      const content = [
        `[抖店包裹异常] 订单 ${item.externalOrderId}`, item.trackingNo ? `运单 ${item.trackingNo}` : "",
        `异常：${item.anomalyTypes.join(" / ")}`, item.anomalyDesc ? `说明：${item.anomalyDesc}` : "",
      ].filter(Boolean).join(" | ");
      await governance.submitTicket(ctx.db, { userId: adm.sub, role: "weaver", type: "order_issue", relatedId: relatedKey, content, nowUtcMs: now });
      activeRelated.add(relatedKey);
      ticketsCreated++;
    }
    return {
      data: { ticketsCreated, ticketsSkippedExisting, logisticsSynced: logisticsRes.pickupScheduledUpdated + logisticsRes.shippedUpdated },
      summary: `包裹中心异常推送：新建工单 ${ticketsCreated} 条，跳过已开 ${ticketsSkippedExisting} 条`,
    };
  }),
  "admin.importDouyinLogistics": auditedAdmin("importDouyinLogistics", async ({ ctx, now }, p) => {
    const rows = (p.rows !== undefined ? requireArray(p.rows, "rows", 5000) : []) as douyin.DouyinLogisticsCsvRow[];
    const res = await douyin.importDouyinLogisticsCsv(ctx.db, { rows, nowUtcMs: now });
    return { data: res, summary: `回导抖店物流：待揽收单号 ${res.pickupScheduledUpdated} 单，实揽发货 ${res.shippedUpdated} 单，签收 ${res.signedUpdated} 单（去重 ${res.mergedDuplicatesCount} 行）` };
  }),
  "admin.checkWeaverAddressDeletePreflight": adminRead(async ({ ctx }, p) => {
    let userId = optStr(p, "userId", 80);
    const weaverNo = optStr(p, "weaverNo", 64);
    if (!userId && weaverNo) {
      const matched = await ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo }, undefined, { limit: 1 });
      userId = matched[0]?._id;
      if (!userId) {
        return {
          userId: "",
          weaverNo,
          userExists: false,
          canDelete: true,
          inFlightPackageIds: [],
          inFlightByStatus: {},
          blockingShopIds: [],
        };
      }
    }
    if (!userId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供 userId 或 weaverNo");
    return catalog.checkWeaverAddressDeletePreflight(ctx.db, { userId, doudianShopId: optStr(p, "doudianShopId", 32) });
  }),

  "admin.exportSupplierYarnCsv": auditedAdmin("exportSupplierYarnCsv", async ({ ctx, now }, p) => {
    const res = await supply.exportSupplierCsvAndMarkDispatched(ctx.db, { weekKey: reqStr(p, "weekKey", 32), nowUtcMs: now });
    return { data: res, targetId: res.exportBatchId, summary: `导出江浙沪主供应商线材单 ${res.exportedClaimCount} 笔并标为 dispatched` };
  }),
  "admin.redownloadSupplierYarnCsv": auditedAdmin("redownloadSupplierYarnCsv", async ({ ctx }, p) => {
    const res = await supply.redownloadSupplierYarnCsv(ctx.db, reqStr(p, "exportBatchId"));
    return { data: res, targetId: res.exportBatchId, summary: `重新下载线材供应商批次 ${res.exportBatchId} CSV（${res.exportedClaimCount} 笔）` };
  }),
  "admin.exportBankPayoutCsv": auditedAdmin("exportBankPayoutCsv", async ({ ctx, now, bankCryptoSecret }, p) => {
    const legalEntityId = await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId);
    const excelSafeBankCard = optionalBoolean(p.excelSafeBankCard, "excelSafeBankCard");
    const res = await supply.createSettlementBatchAndExportBankCsv(ctx.db, now, bankCryptoSecret, legalEntityId, excelSafeBankCard !== undefined ? { excelSafeBankCard } : undefined);
    return { data: res, targetId: res.batchId, summary: `生成14天网银批量结款单 ${res.payeeCount} 人，总额 ${res.totalAmountFen} 分` };
  }),
  "admin.redownloadBankPayoutCsv": auditedAdmin("redownloadBankPayoutCsv", async ({ ctx, bankCryptoSecret }, p) => {
    const res = await supply.redownloadBankPayoutCsv(ctx.db, { batchId: reqStr(p, "batchId"), bankCryptoSecret, excelSafeBankCard: optionalBoolean(p.excelSafeBankCard, "excelSafeBankCard") });
    return { data: res, targetId: res.batchId, summary: `重新下载网银结款批次 ${res.batchId} CSV（${res.payeeCount} 人，总额 ${res.totalAmountFen} 分）` };
  }),
  "admin.voidSettlementBatch": auditedAdmin("voidSettlementBatch", async ({ ctx, now }, p) => {
    const reason = reqStr(p, "reason", 500), res = await supply.voidSettlementBatch(ctx.db, { batchId: reqStr(p, "batchId"), reason, now });
    return { data: res, targetId: res._id, summary: `作废未打款结款批次 ${res._id}：${reason}` };
  }),
  "admin.confirmBankPayoutPaid": auditedAdmin("confirmBankPayoutPaid", async ({ ctx, now }, p) => {
    const batchId = reqStr(p, "batchId");
    const failedWeaverIds = p.failedWeaverIds !== undefined ? optionalStringArray(p.failedWeaverIds, "failedWeaverIds", 500, 80) : undefined;
    const failReasons = p.failReasons !== undefined && p.failReasons !== null
      ? Object.fromEntries(Object.entries(requirePlainObject(p.failReasons, "failReasons")).flatMap(([wid, val]) => {
          const clean = optionalString(val, `failReasons.${wid}`, 300);
          return clean ? [[wid, clean] as const] : [];
        }))
      : undefined;
    const res = await supply.confirmSettlementBatchPaid(ctx.db, batchId, now, failedWeaverIds !== undefined || failReasons !== undefined ? { failedWeaverIds, failReasons } : undefined);
    return { data: res, targetId: batchId, summary: `确认结款批次汇出完成：成功 ${res.paidPayees} 人 / 失败 ${res.failedPayees} 人 / ${res.settledPackages} 包` };
  }),
  "admin.resolveRefund": auditedAdmin("resolveRefund", async ({ ctx, now }, p, adm) => {
    const approve = requireBoolean(p.approve, "approve");
    const res = await mall.resolvePendingRefundByAdmin(ctx.db, {
      refundId: reqStr(p, "refundId"), adminUserId: adm.sub, approve, paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `${approve ? "同意" : "驳回"}退款单 ${res._id} (${res.trigger}) -> ${res.status}` };
  }),
  "admin.recordDouyinReturnAtStation": auditedAdmin("recordDouyinReturnAtStation", async ({ ctx, now }, p, adm) => {
    const res = await mall.recordDouyinReturnAtStation(ctx.db, {
      packageId: reqStr(p, "packageId"), adminUserId: adm.sub, advanceRatioBp: optionalInt(p.advanceRatioBp, "advanceRatioBp"),
      advanceFen: optionalPositiveInt(p.advanceFen, "advanceFen"), reason: optStr(p, "reason", 500), nowUtcMs: now,
    });
    return { data: res, targetId: res.refund._id, summary: `抖店7天退回平台站点 ${res.refund.packageId}，先付织女 ${res.advanceFen} 分，待重售尾款 ${res.remainingBalanceFen} 分` };
  }),
  "admin.completeReturnStationResale": auditedAdmin("completeReturnStationResale", async ({ ctx, now }, p, adm) => {
    const res = await mall.completeReturnStationResale(ctx.db, {
      refundId: reqStr(p, "refundId"), adminUserId: adm.sub, resaleOrderId: reqStr(p, "resaleOrderId"),
      resalePriceFen: optionalInt(p.resalePriceFen, "resalePriceFen"), nowUtcMs: now,
    });
    return { data: res, targetId: res.refund._id, summary: `退货站点重售 (${res.refund.resaleOrderId})，补付织女尾款 ${res.paidBalanceFen} 分` };
  }),
  "admin.recordPackageLogisticsLoss": auditedAdmin("recordPackageLogisticsLoss", async ({ ctx, now }, p, adm) => {
    const res = await mall.recordPackageLogisticsLoss(ctx.db, {
      packageId: reqStr(p, "packageId"), adminUserId: adm.sub, buyerRefundFen: optionalInt(p.buyerRefundFen, "buyerRefundFen"),
      reason: optStr(p, "reason", 500), paymentPort: ctx.ports.payment, nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `包裹 ${res.packageId} 快递丢件先结织女全额工价，立项快递理赔` };
  }),
  "admin.recordCourierClaimRecovery": auditedAdmin("recordCourierClaimRecovery", async ({ ctx, now }, p, adm) => {
    const res = await mall.recordCourierClaimRecovery(ctx.db, {
      refundId: reqStr(p, "refundId"), adminUserId: adm.sub, claimedFen: optionalPositiveInt(p.claimedFen, "claimedFen"),
      claimRefNo: optStr(p, "claimRefNo", 80), writeOff: optionalBoolean(p.writeOff, "writeOff"), nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `快递丢件理赔结案 ${res._id} -> ${res.courierClaimStatus} (${res.courierClaimedFen ?? 0} 分)` };
  }),
  "admin.releaseAftersaleHold": auditedAdmin("releaseAftersaleHold", async ({ ctx, now }, p, adm) => {
    const res = await mall.releaseAftersaleHold(ctx.db, {
      packageId: reqStr(p, "packageId"), adminUserId: adm.sub, reason: optStr(p, "reason", 300), nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `解除包裹 ${res._id} 售后冻结，恢复正常履约` };
  }),
  "admin.confirmDouyinPickupCancelled": auditedAdmin("confirmDouyinPickupCancelled", async ({ ctx, now }, p, adm) => {
    const outcome = requireEnum(p.outcome, "outcome", ["cancelled", "already_picked_up", "cancel_failed"] as const);
    const res = await mall.confirmDouyinPickupCancelled(ctx.db, {
      packageId: reqStr(p, "packageId"), outcome, adminUserId: adm.sub, reason: optStr(p, "reason", 300), nowUtcMs: now,
    });
    return { data: res, targetId: res.package._id, summary: `抖店已打单退货撤件结果 (${res.package._id}) -> ${outcome}` };
  }),
  "admin.resolveInTransitReturn": auditedAdmin("resolveInTransitReturn", async ({ ctx, now }, p, adm) => {
    const outcome = requireEnum(p.outcome, "outcome", ["return_to_weaver_stock", "return_to_station", "failed_to_signed_return"] as const);
    const res = await mall.resolveInTransitReturn(ctx.db, {
      packageId: reqStr(p, "packageId"), outcome, adminUserId: adm.sub,
      interceptFeeFen: optionalInt(p.interceptFeeFen, "interceptFeeFen"),
      returnTrackingNo: optStr(p, "returnTrackingNo", 64),
      advanceRatioBp: optionalInt(p.advanceRatioBp, "advanceRatioBp"),
      advanceFen: optionalPositiveInt(p.advanceFen, "advanceFen"),
      reason: optStr(p, "reason", 300), nowUtcMs: now,
    });
    return { data: res, targetId: res.packageId, summary: `在途退货拦截收口 (${res.packageId}) -> ${outcome}` };
  }),
  "admin.confirmPendingAftersaleRefund": auditedAdmin("confirmPendingAftersaleRefund", async ({ ctx, now }, p) => {
    const packageId = reqStr(p, "packageId");
    const pkg = await ctx.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
    const extIds = pkg.aftersaleOrderIds?.length ? pkg.aftersaleOrderIds : pkg.externalOrderIds;
    if (!extIds.length) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "该包裹缺少关联抖店外部订单号");
    const res = await douyin.commitDouyinImport(ctx.db, {
      orderRows: [],
      refundRows: extIds.map((externalOrderId) => ({
        externalOrderId,
        refundStatus: "refunded" as const,
        stage: "confirmed" as const,
        reason: optStr(p, "reason", 300) ?? "运营后台确认已退单",
      })),
      dispatchableAtMs: now,
      nowUtcMs: now,
    });
    return { data: res, targetId: packageId, summary: `确认待审核退单 (${packageId})，已转正式退单流转` };
  }),
  "admin.updateAftersaleReturnTracking": auditedAdmin("updateAftersaleReturnTracking", async ({ ctx, now }, p) => {
    const res = await mall.updateAftersaleReturnTracking(ctx.db, {
      packageId: reqStr(p, "packageId"), returnTrackingNo: reqStr(p, "returnTrackingNo", 64),
      note: optStr(p, "note", 300), nowUtcMs: now,
    });
    return { data: res, targetId: res._id, summary: `登记包裹 ${res._id} 退货物流单号 ${res.aftersaleReturnTrackingNo}` };
  }),

  "admin.upsertYarn": catalogUpsert("upsertYarn", (db, b) => catalog.upsertYarnCatalogItem(db, b as unknown as YarnCatalogDoc), (r) => `维护线材/辅料目录 ${r._id} (${r.name})`),
  "admin.upsertPatternModule": catalogUpsert("upsertPatternModule", (db, b, now) => catalog.upsertPatternModule(db, b as unknown as Parameters<typeof catalog.upsertPatternModule>[1], now), (r) => `维护可拼装图解部件 ${r._id} (${r.name})`),
  "admin.upsertPattern": catalogUpsert("upsertPattern", (db, b, now) => catalog.upsertPattern(db, b as unknown as Parameters<typeof catalog.upsertPattern>[1], now), (r) => `维护歌词式图解 ${r._id} (款号 ${r.skuCode})`),
  "admin.upsertStyle": catalogUpsert("upsertStyle", async (db, b) => { const doc = await catalog.upsertStyleWithBom(db, b as unknown as Parameters<typeof catalog.upsertStyleWithBom>[1]); invalidateBuyerCatalogCache(db as object); return doc; }, (r) => `维护款式与克重BOM ${r._id} (材料费 ${r.materialCostFen} 分 / 计提 ${r.yarnPoolAccrualFen} 分)`),
  "admin.bindStyleDoudianProduct": auditedAdmin("bindStyleDoudianProduct", async ({ ctx }, p) => {
    const skuCode = reqStr(p, "skuCode", 64);
    const doudianProductId = p.doudianProductId !== undefined ? allowEmptyString(p.doudianProductId, "doudianProductId", "") : undefined;
    const autoSyncDoudianStock = optionalBoolean(p.autoSyncDoudianStock, "autoSyncDoudianStock");
    const doc = await catalog.bindStyleDoudianProduct(ctx.db, {
      skuCode,
      ...(doudianProductId !== undefined ? { doudianProductId } : {}),
      ...(autoSyncDoudianStock !== undefined ? { autoSyncDoudianStock } : {}),
    });
    invalidateBuyerCatalogCache(ctx.db as object);
    return {
      data: doc,
      targetId: doc._id,
      summary: `绑定款式 ${doc._id} 抖店商品 (${doc.doudianProductId ?? "未绑定"}) · 自动补库=${doc.autoSyncDoudianStock === true ? "开" : "关"}`,
    };
  }),
  "admin.upsertProduct": catalogUpsert("upsertProduct", async (db, b, now) => { const doc = await catalog.upsertProduct(db, b as unknown as Parameters<typeof catalog.upsertProduct>[1], now); invalidateBuyerCatalogCache(db as object); return doc; }, (r) => `维护上架商品 ${r._id} (${r.title})`),
  "admin.listCatalogStudioAssets": adminRead(({ ctx }) => catalog.listCatalogStudioAssets(ctx.db)),
  "admin.publishUnifiedCatalogItem": auditedAdmin("publishUnifiedCatalogItem", async ({ ctx, now }, p) => {
    const body = requirePlainObject(p, "payload");
    const horizonDays =
      optionalBoundedInt(body.horizonDays, "horizonDays", 1, 90) ??
      await getConfigInt(ctx.db, "dispatch", "douyinHorizonDays", 5, 1, 20);
    const shopFilter = optStr(body, "doudianShopId", 32);
    const published = await catalog.publishUnifiedCatalogItem(
      ctx.db,
      body as unknown as catalog.PublishUnifiedCatalogItemInput,
      now,
    );
    invalidateBuyerCatalogCache(ctx.db as object);
    const [styles, rawLiveWeavers, activePkgs, unassignedBacklogPkgs, stocks, enrollments, finCfg] = await Promise.all([
      ctx.db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved", acceptingOrders: true }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: ["offered", "making", "photo_review"] } }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: { $in: ["confirming", "waiting_dispatch"] } }),
      ctx.db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
      ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
      getTypedConfig(ctx.db, "finance"),
    ]);
    const todayYmd = formatCstYmd(now);
    const entityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || ctx.legalEntityId;
    const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, entityId);
    const liveWeavers = rawLiveWeavers.filter((w) => isLiveEligibleWeaver(w, now, shopFilter));
    const eligibleStockWeaverIds = new Set(
      liveWeavers.filter((w) => !(w.restDays ?? []).includes(todayYmd)).map((w) => w._id),
    );
    const { byWeaver } = indexCertifiedEnrollments(enrollments);
    const { backlogByWeaver, stalledWeavers } = summarizeWeaverBacklog(activePkgs);
    const unassignedMin = unassignedBacklogPkgs
      .filter((pkg) => !shopFilter || !pkg.doudianShopId || pkg.doudianShopId === shopFilter)
      .reduce((acc, pkg) => acc + pkg.totalMin, 0);
    const perWeaverShare = unassignedMin > 0 && liveWeavers.length > 0 ? Math.ceil(unassignedMin / liveWeavers.length) : 0;
    const stockBySku = new Map<string, number>();
    for (const s of stocks) {
      if (!eligibleStockWeaverIds.has(s.weaverId)) continue;
      stockBySku.set(s.skuCode, (stockBySku.get(s.skuCode) ?? 0) + s.availableQty);
    }

    const plan = computeSafeLiveStockPlan(
      liveWeavers.map((w) => toCapacityWeaverInput(w, (backlogByWeaver.get(w._id) ?? 0) + perWeaverShare, stalledWeavers.has(w._id), byWeaver.get(w._id) ?? [])),
      styles.map((st) => ({
        style: { skuCode: st._id, standardMin: st.standardMin, requiresEnrollment: st.requiresEnrollment },
        shareWeight: Math.floor(100 / Math.max(1, styles.length)),
        availableReadyStock: stockBySku.get(st._id) ?? 0,
      })),
      { nowUtcMs: now, horizonDays },
    );
    const skuPlan = plan[published.style._id] ?? { readyStock: 0, craftCapacity: 0, totalSafeQty: 0 };
    const taxBrake = computeTaxBrakeSafeStock({
      baseSafeQty: skuPlan.totalSafeQty,
      readyStockQty: skuPlan.readyStock,
      currentMonthSalesFen: Number(currentMonthSalesFen),
      unitPriceFen: Number(published.product.priceFen),
      ...(typeof finCfg.monthlyRevenueTaxAlertFen === "number" ? { warnThresholdFen: finCfg.monthlyRevenueTaxAlertFen } : {}),
      ...(typeof finCfg.taxBrakeFen === "number" ? { hardStopFen: finCfg.taxBrakeFen } : {}),
    });
    const initialSafeStock = taxBrake.adjustedSafeQty;
    const doudianDraftSpec = {
      ...published.doudianDraftSpec,
      skus: published.doudianDraftSpec.skus.map((s) => ({ ...s, initialSafeStock })),
    };

    return {
      data: {
        ...published,
        initialSafeStock,
        baseSafeStock: skuPlan.totalSafeQty,
        readyStock: skuPlan.readyStock,
        craftCapacity: skuPlan.craftCapacity,
        currentMonthSalesFen,
        taxBrake,
        doudianDraftSpec,
      },
      targetId: published.style._id,
      summary: `一次建品三端同源落库 ${published.style._id} (${published.product._id})，安全初始库存 ${initialSafeStock} 件`,
    };
  }),

  "admin.listWeavers": adminRead(async ({ ctx }) => {
    const [users, enrollments, activePkgs, addrs] = await Promise.all([
      ctx.db.findWhere<UserDoc>(COLLECTIONS.USERS, { funnelStage: "approved" }),
      ctx.db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
        status: { $in: ["offered", "making", "photo_review", "awaiting_seal", "ready_to_ship"] },
      }),
      ctx.db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { type: "weaver_send" }),
    ]);
    const d1SlotsUsed = countOccupiedSlotsFromWeavers(users, "D1");
    const d2SlotsUsed = countOccupiedSlotsFromWeavers(users, "D2");
    const stylesByWeaver = new Map<string, string[]>();
    for (const e of enrollments) {
      const arr = stylesByWeaver.get(e.weaverId) ?? [];
      if (!arr.includes(e.skuCode)) arr.push(e.skuCode);
      stylesByWeaver.set(e.weaverId, arr);
    }
    const inHandByWeaver = new Map<string, number>();
    for (const p of activePkgs) {
      if (!p.assignedWeaverId) continue;
      inHandByWeaver.set(p.assignedWeaverId, (inHandByWeaver.get(p.assignedWeaverId) ?? 0) + 1);
    }
    const addrByUser = new Map<string, AddressDoc>();
    for (const a of addrs) {
      const prev = addrByUser.get(a.ownerUserId);
      if (!prev || (a.isDefault && !prev.isDefault) || a.updatedAt > prev.updatedAt) addrByUser.set(a.ownerUserId, a);
    }
    const weavers = users
      .map((u) => {
        const clean = sanitizeUserForClient(u);
        const addr = addrByUser.get(u._id);
        const smartAddr = addr
          ? `${addr.contactName} ${addr.contactPhone} ${addr.province}${addr.city}${addr.district}${addr.detail}`.trim()
          : "";
        return {
          userId: clean._id,
          weaverNo: clean.weaverNo ?? clean._id,
          name: clean.realName || clean.nickname || clean.weaverNo || clean._id,
          region: clean.cityQuotaKey || clean.regionCode || "未分区",
          pool: clean.pool ?? "mp",
          shippingMode: clean.shippingMode ?? "auto_pickup",
          doudianShopId: clean.doudianShopId ?? "D1",
          doudianAddrSyncState: clean.doudianAddrSyncState ?? "pending_sync",
          doudianAddressAlias: clean.doudianAddressAlias ?? `${clean.doudianShopId ?? "D1"}-${clean.weaverNo ?? clean._id}-${clean.realName || clean.nickname || ""}`,
          creditScore: clean.creditScore ?? 100,
          acceptingOrders: Boolean(clean.acceptingOrders),
          inHandCount: inHandByWeaver.get(clean._id) ?? 0,
          completedCount: clean.completedOrderCount ?? 0,
          certifiedStyles: stylesByWeaver.get(clean._id) ?? [],
          smartAddr,
        };
      })
      .sort((a, b) => a.weaverNo.localeCompare(b.weaverNo));
    return { weavers, d1SlotsUsed, d2SlotsUsed, doudianSlotLimit: 500 };
  }),

  "admin.toggleStyleEnrollment": auditedAdmin("toggleStyleEnrollment", async ({ ctx, now }, p, adm) => {
    const weaverId = reqStr(p, "weaverId", 80);
    const skuCode = reqStr(p, "skuCode", 64);
    const certified = requireBoolean(p.certified, "certified");
    const docId = styleEnrollmentId(skuCode, weaverId);
    const legacyId = `enr_${weaverId}_${skuCode}`;
    const nextDoc = await ctx.db.transaction(async (tx) => {
      const [existing, legacy] = await Promise.all([
        tx.get<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, docId),
        tx.get<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, legacyId),
      ]);
      const doc: StyleEnrollmentDoc = {
        _id: docId,
        skuCode,
        weaverId,
        creatorUserId: existing?.creatorUserId ?? legacy?.creatorUserId ?? adm.sub,
        status: certified ? "certified" : "revoked",
        certifiedBy: adm.sub,
        certifiedAt: now,
        createdAt: existing?.createdAt ?? legacy?.createdAt ?? now,
      };
      await tx.put(COLLECTIONS.STYLE_ENROLLMENTS, doc);
      if (legacy && legacy.status !== "revoked") {
        await tx.put(COLLECTIONS.STYLE_ENROLLMENTS, { ...legacy, status: "revoked", certifiedBy: adm.sub, certifiedAt: now });
      }
      return doc;
    });
    invalidateBuyerCatalogCache(ctx.db as object);
    return {
      data: nextDoc,
      targetId: docId,
      summary: `${certified ? "开通" : "撤销"}织女 ${weaverId} 款式 ${skuCode} 认证`,
    };
  }),

  "admin.getRecruitAdminState": adminRead(async ({ ctx }) => {
    const [cfgDoc, waitFunnels] = await Promise.all([
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitPolicy"),
      ctx.db.findWhere<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, { stage: "wait_capacity" }),
    ]);
    const userById = waitFunnels.length > 0
      ? await getManyByIds<UserDoc>(ctx.db, COLLECTIONS.USERS, waitFunnels.map((f) => f.userId))
      : new Map<string, UserDoc>();
    const waitingByRegion: Record<string, string[]> = { jzh: [], south_central: [], national: [] };
    for (const f of waitFunnels) {
      const r = userById.get(f.userId)?.regionCode ?? "national";
      const bucket = r === "jzh" ? "jzh" : r === "south_central" ? "south_central" : "national";
      waitingByRegion[bucket]!.push(f.userId);
    }
    const raw = (cfgDoc?.value ?? {}) as Record<string, unknown>;
    return {
      passPercentile: typeof raw.passPercentile === "number" ? raw.passPercentile : 30,
      regionGates: Array.isArray(raw.regionGates) ? raw.regionGates : [
        { key: "jzh", name: "江浙沪核心区（浙 / 苏 / 沪）", open: true },
        { key: "south_central", name: "次圈省市（皖 / 鲁 / 闽 / 粤）", open: false },
        { key: "national", name: "全国其余省份（候补静默排队）", open: false },
      ],
      quizBank: Array.isArray(raw.quizBank) ? raw.quizBank : [
        { no: 1, title: "两张小熊挂件对比，你更愿意送闺蜜哪一只？", tag: "审美判断", weight: 15 },
        { no: 2, title: "收到新图解遇到陌生针法，你平时怎么处理？", tag: "学习习惯", weight: 12 },
        { no: 3, title: "家里每天大约有几小时安静的空闲时间？", tag: "工时稳定", weight: 10 },
        { no: 4, title: "发现钩错两圈，通常会拆掉重来还是凑合藏线？", tag: "返工底线", weight: 18 },
      ],
      waitingByRegion,
    };
  }),

  "admin.getAnalyticsSummary": adminRead(async ({ ctx, now }, p) =>
    getAnalyticsSummaryFast(ctx.db, now, { forceRefresh: optionalBoolean(p.refresh, "refresh") ?? false }),
  ),

  ...adminHealthRoutes,
};

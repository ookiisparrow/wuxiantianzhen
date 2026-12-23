import { AppError, COLLECTIONS, CST_OFFSET_MS, DAY_MS, DEFAULT_DISPATCH_WINDOW_END_CST, DEFAULT_DISPATCH_WINDOW_START_CST, ERROR_CODES, HHMM_CST_RE, MINUTE_MS, PACKAGE_STATUS_GROUPS, REGION_LABELS, isAllowedExternalEndpointUrl, isWithinDispatchWindowInclusiveCst, maskAlertWebhookUrl, parseCstHmToMinutes, resolveEnvStageFromEnv, type ChannelDriverKind, type OrderPackageDoc, type RegionCode, type SystemConfigDoc, type UserDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

export type DoudianShipPolicy = "dual" | "single" | "manual";
export interface WarehouseAddressValue {
  contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string; fullAddress?: string;
}
export interface KnownSystemConfigMap {
  doudian: { driver?: ChannelDriverKind; shipPolicy?: DoudianShipPolicy; presaleCoolMin?: number; spotCoolMin?: number };
  dispatch: {
    dispatchStart?: string; dispatchEnd?: string; reviewSlaHours?: number; miniappHorizonDays?: number;
    douyinHorizonDays?: number; cancelFreeHours?: number; stallPingHours?: number; stallReclaimHours?: number; stockClearDays?: number; offerWindowMin?: number;
  };
  finance: { legalEntityId?: string; monthlyRevenueTaxAlertFen?: number; taxBrakeFen?: number; solePropMonthlyCeilingFen?: number };
  yarn: { skeinRedeemUnitFen?: number; shippingFeeFen?: number; shippingFeeInProvFen?: number; shippingFeeCrossProvFen?: number; minShipSkeins?: number };
  settlementPolicy: { douyinReturnAdvanceBp?: number };
  recruit: { activeRecruitRegions?: RegionCode[] };
  warehouse: WarehouseAddressValue;
  payment: { mchId?: string; oldMchId?: string; newMchId?: string; selfShipReimbFen?: number };
  authMigration: { allowOpenidRebind?: boolean; allowUnionidRebind?: boolean };
  legal: { contractVersion?: string; contractTitle?: string; contractSummary?: string; contractBody?: string };
  recruitGate: {
    activeWeaverCount?: number; recent4WeekPackages?: number; avgWeeklyOrdersPerWeaver?: number;
    minWeeklyOrdersPerWeaver?: number; recommendOpenRecruitment?: boolean; accruedPayableFen?: number;
    unaccruedInFlightCraftFen?: number; projected14dCashOutflowFen?: number;
  };
}
export type ConfigValidator = (merged: Record<string, unknown>) => void;
export const DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS: Readonly<WarehouseAddressValue> = {
  contactName: "无限天真收件处", contactPhone: "13805718899", province: "浙江省", city: "杭州市", district: "滨江区", detail: "江南大道 3 号楼 204",
};
export const DEFAULT_SETTINGS_VALUES = Object.freeze({
  doudian: Object.freeze({ driver: "ego_cdp" as ChannelDriverKind, shipPolicy: "dual" as DoudianShipPolicy, presaleCoolMin: 120, spotCoolMin: 30 }),
  dispatch: Object.freeze({ dispatchStart: DEFAULT_DISPATCH_WINDOW_START_CST, dispatchEnd: DEFAULT_DISPATCH_WINDOW_END_CST, reviewSlaHours: 2, miniappHorizonDays: 3, douyinHorizonDays: 5, cancelFreeHours: 12, stallPingHours: 24, stallReclaimHours: 6, stockClearDays: 7, offerWindowMin: 60 }),
  yarn: Object.freeze({ skeinRedeemUnitFen: 510, minShipSkeins: 3, shippingFeeFen: 250, shippingFeeInProvFen: 250, shippingFeeCrossProvFen: 400 }),
  settlementPolicy: Object.freeze({ douyinReturnAdvanceBp: 5000 }),
  finance: Object.freeze({ legalEntityId: "sole_prop", monthlyRevenueTaxAlertFen: 8_000_000, taxBrakeFen: 9_500_000, solePropMonthlyCeilingFen: 10_000_000 }),
  payment: Object.freeze({ mchId: "MCH_DEFAULT", oldMchId: "", newMchId: "", selfShipReimbFen: 500 }),
  authMigration: Object.freeze({ allowOpenidRebind: false, allowUnionidRebind: false }),
  legal: Object.freeze({ contractVersion: "v2026.12", contractTitle: "《织女订单承揽合作协议》", contractSummary: "含个体户升有限公司自动承继条款与零押金声明，主键全部使用内部 usr_/ord_/pkg_ ID", contractBody: "" }),
  bagStickers: Object.freeze({ lowStockThreshold: 10, defaultReplenishQty: 30 }),
});
const VALID_REGION_CODES: ReadonlySet<string> = new Set(Object.keys(REGION_LABELS));
const RESERVED_META_KEYS = new Set(["_id", "value", "updatedBy", "updatedAt"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_CONFIG_KEYS = new Set([".", "..", "__proto__", "constructor", "prototype"]);
const UNSAFE_CONFIG_KEY_RE = /[\s/?#%\\\x00-\x1f\x7f]|\.\./;
const PHONE_RE = /^1\d{10}$/;
const HHMM_RE = HHMM_CST_RE;
const WAREHOUSE_FIELDS = ["contactName", "contactPhone", "province", "city", "district", "detail"] as const;
const AUTO_BACKFILL_EXCLUDED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  payment: new Set(["mchId", "oldMchId", "newMchId"]), finance: new Set(["legalEntityId"]), yarn: new Set(["shippingFeeInProvFen", "shippingFeeCrossProvFen"]),
};
const parseHHMMToMinutes = (val: string) => parseCstHmToMinutes(val) ?? 0;
const isPlainRecord = (val: unknown): val is Record<string, unknown> => Boolean(val) && typeof val === "object" && !Array.isArray(val);
export function isWithinDispatchWindowCst(nowUtcMs: number, startHHMM: string, endHHMM: string): boolean {
  return isWithinDispatchWindowInclusiveCst(nowUtcMs, startHHMM, endHHMM);
}
export function computeTodayDispatchWindowStartUtcMs(nowUtcMs: number, startHHMM: string): number {
  const cstDayStartUtc = Math.floor((nowUtcMs + CST_OFFSET_MS) / DAY_MS) * DAY_MS - CST_OFFSET_MS;
  return cstDayStartUtc + parseHHMMToMinutes(startHHMM) * MINUTE_MS;
}
export const resolveDispatchWindow = (cfg: Partial<KnownSystemConfigMap["dispatch"]>) =>
  typeof cfg.dispatchStart === "string" && cfg.dispatchStart && typeof cfg.dispatchEnd === "string" && cfg.dispatchEnd
    ? { start: cfg.dispatchStart, end: cfg.dispatchEnd }
    : undefined;
export const resolveDoudianSettings = (cfg: Partial<KnownSystemConfigMap["doudian"]>) => ({
  driver: cfg.driver ?? DEFAULT_SETTINGS_VALUES.doudian.driver,
  shipPolicy: cfg.shipPolicy ?? DEFAULT_SETTINGS_VALUES.doudian.shipPolicy,
  presaleCoolMin: cfg.presaleCoolMin ?? DEFAULT_SETTINGS_VALUES.doudian.presaleCoolMin,
  spotCoolMin: cfg.spotCoolMin ?? DEFAULT_SETTINGS_VALUES.doudian.spotCoolMin,
});
export function extractConfigPayload(doc: SystemConfigDoc | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!isPlainRecord(doc)) return {};
  const merged: Record<string, unknown> = {};
  for (const src of [isPlainRecord(doc.value) ? doc.value : {}, doc]) {
    for (const [k, v] of Object.entries(src)) if (v !== undefined && !RESERVED_META_KEYS.has(k) && !FORBIDDEN_PROTO_KEYS.has(k)) merged[k] = v;
  }
  return merged;
}
export function readConfigValue<T>(doc: SystemConfigDoc | Record<string, unknown> | null | undefined, key: string, fallback: T): T {
  if (!isPlainRecord(doc)) return fallback;
  if (Object.prototype.hasOwnProperty.call(doc, key) && doc[key] !== undefined) return doc[key] as T;
  if (isPlainRecord(doc.value) && Object.prototype.hasOwnProperty.call(doc.value, key) && doc.value[key] !== undefined) return doc.value[key] as T;
  return fallback;
}
export const readPositiveIntConfig = (doc: SystemConfigDoc | null | undefined, key: string, fallback: number): number => {
  const raw = readConfigValue<unknown>(doc, key, undefined);
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
};
export const readTrimmedConfigString = (doc: SystemConfigDoc | null | undefined, key: string): string | undefined => {
  const raw = readConfigValue<unknown>(doc, key, undefined);
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
};
function getDefaultSettingsForKey(key: string): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS_VALUES, key)) return {};
  const raw = (DEFAULT_SETTINGS_VALUES as Record<string, unknown>)[key];
  if (!isPlainRecord(raw)) return {};
  const excluded = Object.hasOwn(AUTO_BACKFILL_EXCLUDED_KEYS, key) ? AUTO_BACKFILL_EXCLUDED_KEYS[key] : undefined;
  return excluded ? Object.fromEntries(Object.entries(raw).filter(([k]) => !excluded.has(k))) : { ...raw };
}
export async function getTypedConfig<K extends keyof KnownSystemConfigMap>(db: DbAdapter, key: K): Promise<Partial<KnownSystemConfigMap[K]>>;
export async function getTypedConfig<T extends Record<string, unknown> = Record<string, unknown>>(db: DbAdapter, key: string): Promise<Partial<T>>;
export async function getTypedConfig(db: DbAdapter, key: string): Promise<Record<string, unknown>> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return {};
  if (FORBIDDEN_CONFIG_KEYS.has(cleanKey) || UNSAFE_CONFIG_KEY_RE.test(cleanKey)) badCfg(`配置项 key 非法：${cleanKey}`);
  return { ...getDefaultSettingsForKey(cleanKey), ...extractConfigPayload(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey)) };
}
function badCfg(msg: string): never { throw new AppError(ERROR_CODES.VALIDATION_ERROR, msg); }
const assertStr = (v: unknown, label: string, maxLen = 128, allowEmpty = false): string => {
  if (typeof v !== "string" || (!allowEmpty && !v.trim()) || v.trim().length > maxLen) {
    badCfg(allowEmpty ? `配置项 ${label} 必须为不超过 ${maxLen} 字符的字符串` : `配置项 ${label} 必须为 1-${maxLen} 位非空字符串`);
  }
  return v.trim();
};
const assertHHMM = (v: unknown, label: string): string => {
  if (typeof v !== "string" || !HHMM_RE.test(v.trim())) badCfg(`配置项 ${label} 必须为有效 HH:MM 时间格式（00:00-23:59）`);
  return v.trim();
};
const assertInt = (v: unknown, label: string, min: number, max?: number) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) badCfg(`配置项 ${label} 必须为${min > 0 ? "正" : "非负"}整数`);
  if (max !== undefined && v > max) badCfg(`配置项 ${label} 不得超过 ${max}`);
};
const checkInts = (m: Record<string, unknown>, prefix: string, specs: ReadonlyArray<readonly [string, number, number?]>) => {
  for (const [k, min, max] of specs) if (m[k] !== undefined) assertInt(m[k], `${prefix}.${k}`, min, max);
};
const CRITICAL_VALIDATORS: Readonly<Record<string, ConfigValidator>> = {
  doudian: (m) => {
    if (m.driver !== undefined && m.driver !== "ego_cdp" && m.driver !== "doudian_openapi") badCfg("配置项 doudian.driver 必须为 ego_cdp 或 doudian_openapi");
    if (m.shipPolicy !== undefined && m.shipPolicy !== "dual" && m.shipPolicy !== "single" && m.shipPolicy !== "manual") badCfg("配置项 doudian.shipPolicy 必须为 dual、single 或 manual");
    checkInts(m, "doudian", [["presaleCoolMin", 0, 1440], ["spotCoolMin", 0, 1440]]);
  },
  dispatch: (m) => {
    const start = m.dispatchStart !== undefined ? assertHHMM(m.dispatchStart, "dispatch.dispatchStart") : undefined;
    const end = m.dispatchEnd !== undefined ? assertHHMM(m.dispatchEnd, "dispatch.dispatchEnd") : undefined;
    if (start && end && parseHHMMToMinutes(start) >= parseHHMMToMinutes(end)) badCfg(`配置项 dispatch.dispatchStart (${start}) 必须早于 dispatch.dispatchEnd (${end})`);
    checkInts(m, "dispatch", [["reviewSlaHours", 1, 12], ["miniappHorizonDays", 1, 14], ["douyinHorizonDays", 1, 14], ["cancelFreeHours", 1, 48], ["stallPingHours", 6, 72], ["stallReclaimHours", 1, 24], ["stockClearDays", 1, 30], ["offerWindowMin", 15, 60]]);
  },
  finance: (m) => {
    if (m.legalEntityId !== undefined) assertStr(m.legalEntityId, "finance.legalEntityId", 64);
    checkInts(m, "finance", [["monthlyRevenueTaxAlertFen", 1], ["taxBrakeFen", 1], ["solePropMonthlyCeilingFen", 1]]);
    const a = m.monthlyRevenueTaxAlertFen as number | undefined, b = m.taxBrakeFen as number | undefined, c = m.solePropMonthlyCeilingFen as number | undefined;
    const isLtd = m.legalEntityId === "ltd";
    if (a !== undefined && b !== undefined && b < a) badCfg("配置项 finance.taxBrakeFen 不得低于 finance.monthlyRevenueTaxAlertFen");
    if (!isLtd && b !== undefined && c !== undefined && b > c) badCfg("配置项 finance.taxBrakeFen 不得高于 finance.solePropMonthlyCeilingFen");
    if (!isLtd && a !== undefined && c !== undefined && a > c) badCfg("配置项 finance.monthlyRevenueTaxAlertFen 不得高于 finance.solePropMonthlyCeilingFen");
  },
  yarn: (m) => checkInts(m, "yarn", [["skeinRedeemUnitFen", 1], ["shippingFeeFen", 0], ["shippingFeeInProvFen", 0], ["shippingFeeCrossProvFen", 0], ["minShipSkeins", 1, 100]]),
  settlementPolicy: (m) => checkInts(m, "settlementPolicy", [["douyinReturnAdvanceBp", 1, 10000]]),
  recruit: (m) => {
    if (m.activeRecruitRegions === undefined) return;
    if (!Array.isArray(m.activeRecruitRegions) || m.activeRecruitRegions.length === 0) badCfg("配置项 recruit.activeRecruitRegions 必须为非空大区列表");
    for (const r of m.activeRecruitRegions) if (typeof r !== "string" || !VALID_REGION_CODES.has(r)) badCfg(`非法的招募大区编码：${String(r)}`);
  },
  warehouse: (m) => {
    assertStr(m.contactName, "warehouse.contactName", 64);
    if (!PHONE_RE.test(assertStr(m.contactPhone, "warehouse.contactPhone", 32))) badCfg("配置项 warehouse.contactPhone 必须为 11 位有效手机号");
    assertStr(m.province, "warehouse.province", 64); assertStr(m.city, "warehouse.city", 64);
    assertStr(m.district, "warehouse.district", 64); assertStr(m.detail, "warehouse.detail", 256);
    if (m.fullAddress !== undefined) assertStr(m.fullAddress, "warehouse.fullAddress", 300, true);
  },
  payment: (m) => {
    if (m.mchId !== undefined) assertStr(m.mchId, "payment.mchId", 64);
    if (m.oldMchId !== undefined) assertStr(m.oldMchId, "payment.oldMchId", 64, true);
    if (m.newMchId !== undefined) assertStr(m.newMchId, "payment.newMchId", 64, true);
    if (m.selfShipReimbFen !== undefined) assertInt(m.selfShipReimbFen, "payment.selfShipReimbFen", 0);
  },
  authMigration: (m) => {
    for (const k of ["allowOpenidRebind", "allowUnionidRebind"]) {
      if (m[k] !== undefined && typeof m[k] !== "boolean") badCfg(`配置项 authMigration.${k} 必须为布尔值`);
    }
  },
  legal: (m) => {
    if (m.contractVersion !== undefined) assertStr(m.contractVersion, "legal.contractVersion", 64);
    if (m.contractTitle !== undefined) assertStr(m.contractTitle, "legal.contractTitle", 128);
    if (m.contractSummary !== undefined) assertStr(m.contractSummary, "legal.contractSummary", 500);
    if (m.contractBody !== undefined) assertStr(m.contractBody, "legal.contractBody", 20000, true);
  },
};
export const validateConfigPayload = (key: string, merged: Record<string, unknown>): void => {
  if (FORBIDDEN_CONFIG_KEYS.has(key) || UNSAFE_CONFIG_KEY_RE.test(key)) badCfg(`配置项 key 非法：${key}`);
  if (Object.hasOwn(CRITICAL_VALIDATORS, key)) CRITICAL_VALIDATORS[key]!(merged);
};
export function assertDoudianDriverAllowedForEntity(driver: unknown, legalEntityId: unknown): void {
  const effEntity = typeof legalEntityId === "string" && legalEntityId.trim() ? legalEntityId.trim() : DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
  if (driver === "doudian_openapi" && effEntity !== "ltd") {
    badCfg("个体工商户主体（sole_prop）禁止启用抖店开放平台官方接口（doudian_openapi），仅有限责任公司（ltd）可启用");
  }
}
export const ADMIN_DEVICE_SESSION_PREFIX = "admin_device_session:";
export const ADMIN_DEVICE_SESSION_KIND = "admin_device_session";
const PROTECTED_EXACT = new Set(["settlementBatchLock", "dispatchTickLock", "ledgerReconcileCheckpoint", "analyticsSnapshot", "alertWebhook"]);
const PROTECTED_PREFIXES = [ADMIN_DEVICE_SESSION_PREFIX, "bag_sticker_replenish:", "weaverNo_", "weaverSeq_", "yarnExport_", "samplePickupResched_", "yarn_prepaid_"];
export const isHardProtectedConfigKey = (k: string): boolean => PROTECTED_EXACT.has(k) || PROTECTED_PREFIXES.some((p) => k.startsWith(p));
export interface CloudAlertWebhookConfigValue {
  url: string;
  enabled: boolean;
}
export interface MaskedCloudAlertWebhookView {
  enabled: boolean;
  hasUrl: boolean;
  maskedUrl: string;
  source: "env" | "db" | "none";
}
export async function saveCloudAlertWebhookConfig(
  db: DbAdapter,
  patch: { url?: string; enabled?: boolean },
  nowUtcMs: number = Date.now(),
  updatedBy = "admin",
): Promise<MaskedCloudAlertWebhookView> {
  const prevDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  const prevUrl = readTrimmedConfigString(prevDoc, "url") ?? "";
  const prevEnabled = readConfigValue<boolean>(prevDoc, "enabled", true);
  let nextUrl = prevUrl;
  if (patch.url !== undefined) {
    const clean = String(patch.url ?? "").trim();
    const allowHttpLoopback = resolveEnvStageFromEnv(process.env) !== "prod" && process.env.NODE_ENV !== "production";
    if (clean && !isAllowedExternalEndpointUrl(clean, { allowHttpLoopback })) {
      badCfg("告警 Webhook 地址必须为公网可访问的 https://（或本机调试）有效 URL");
    }
    nextUrl = clean;
  }
  const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : prevEnabled;
  const val: CloudAlertWebhookConfigValue = { url: nextUrl, enabled: nextEnabled };
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "alertWebhook",
    value: { ...val },
    updatedBy,
    updatedAt: nowUtcMs,
  });
  return readMaskedCloudAlertWebhook(db);
}
export async function resolveCloudAlertWebhookUrl(db: DbAdapter): Promise<string> {
  const doc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  if (doc) {
    const enabled = readConfigValue<boolean>(doc, "enabled", true);
    if (enabled === false) return "";
    const dbUrl = readTrimmedConfigString(doc, "url") ?? "";
    if (dbUrl) return dbUrl;
  }
  return String(process.env.WXTZ_ALERT_WEBHOOK_URL ?? "").trim();
}
export async function readMaskedCloudAlertWebhook(db: DbAdapter): Promise<MaskedCloudAlertWebhookView> {
  const doc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  const envUrl = String(process.env.WXTZ_ALERT_WEBHOOK_URL ?? "").trim();
  if (doc) {
    const dbUrl = readTrimmedConfigString(doc, "url") ?? "";
    const enabled = Boolean(readConfigValue<boolean>(doc, "enabled", true));
    if (dbUrl) {
      return { enabled, hasUrl: true, maskedUrl: maskAlertWebhookUrl(dbUrl), source: "db" };
    }
    if (!enabled) {
      return {
        enabled: false,
        hasUrl: Boolean(envUrl),
        maskedUrl: envUrl ? maskAlertWebhookUrl(envUrl) : "",
        source: envUrl ? "env" : "none",
      };
    }
  }
  if (envUrl) {
    return { enabled: true, hasUrl: true, maskedUrl: maskAlertWebhookUrl(envUrl), source: "env" };
  }
  return { enabled: true, hasUrl: false, maskedUrl: "", source: "none" };
}
export async function mergeSystemConfig(
  db: DbAdapter, key: string, patch: Record<string, unknown>, nowUtcMs: number = Date.now(), validator?: ConfigValidator, updatedBy?: string,
  opts?: { fallbackLegalEntityId?: string },
): Promise<SystemConfigDoc> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey || !isPlainRecord(patch)) badCfg("配置项 key 与对象 patch 不能为空");
  if (FORBIDDEN_CONFIG_KEYS.has(cleanKey) || UNSAFE_CONFIG_KEY_RE.test(cleanKey)) badCfg(`配置项 key 非法：${cleanKey}`);
  if (
    isHardProtectedConfigKey(cleanKey) ||
    ((cleanKey === "dailyReconcile" || cleanKey === "recruitGate") && updatedBy !== "system_cron") ||
    (cleanKey.startsWith("cronJob_") && updatedBy !== "system_cron") ||
    ((cleanKey.startsWith("dailyReconcileWebhook_") ||
      cleanKey.startsWith("dailyDueWebhook_") ||
      cleanKey.startsWith("cronFailWebhook_") ||
      cleanKey.startsWith("cronExhaustedWebhook_")) &&
      updatedBy !== "system_cron") ||
    (cleanKey === "workstationHeartbeat" && updatedBy !== "workstation" && updatedBy !== "system_cron")
  ) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "系统内部受保护配置项禁止通过普通配置接口覆写");
  }
  const cleanPatch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) badCfg(`配置项包含非法保留键名：${k}`);
    if (!RESERVED_META_KEYS.has(k) && v !== undefined) cleanPatch[k] = v;
  }
  const peerFinanceCfg = cleanKey === "doudian" ? await getTypedConfig(db, "finance") : null;
  const peerDoudianCfg = cleanKey === "finance" ? await getTypedConfig(db, "doudian") : null;
  const buildMergedDoc = (prevDoc: SystemConfigDoc | null): SystemConfigDoc => {
    const merged: Record<string, unknown> = { ...getDefaultSettingsForKey(cleanKey), ...extractConfigPayload(prevDoc), ...cleanPatch };
    validateConfigPayload(cleanKey, merged);
    if (cleanKey === "doudian") {
      const peerEntity = typeof peerFinanceCfg?.legalEntityId === "string" && peerFinanceCfg.legalEntityId.trim()
        ? peerFinanceCfg.legalEntityId.trim()
        : opts?.fallbackLegalEntityId?.trim();
      assertDoudianDriverAllowedForEntity(merged.driver, peerEntity);
    }
    if (cleanKey === "finance") assertDoudianDriverAllowedForEntity(peerDoudianCfg?.driver, merged.legalEntityId);
    validator?.(merged);
    const actor = updatedBy ?? prevDoc?.updatedBy;
    return { ...merged, _id: cleanKey, value: merged, ...(actor ? { updatedBy: actor } : {}), updatedAt: nowUtcMs };
  };
  const upd = await db.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey, () => true, buildMergedDoc);
  if (upd.updated && upd.doc) return upd.doc;
  const freshDoc = buildMergedDoc(null);
  if ((await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, freshDoc)).inserted) return freshDoc;
  const retry = await db.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey, () => true, buildMergedDoc);
  if (!retry.updated || !retry.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `系统配置 ${cleanKey} 并发更新失败，请重试`);
  return retry.doc;
}
export async function getDefaultSampleWarehouseAddress(db: DbAdapter, nodeEnv: string | undefined = process.env.NODE_ENV): Promise<WarehouseAddressValue> {
  const cfg = await getTypedConfig(db, "warehouse");
  const resolved: Record<string, string> = {};
  let allPresent = true;
  for (const f of WAREHOUSE_FIELDS) {
    const v = typeof cfg[f] === "string" ? cfg[f]!.trim() : "";
    if (!v) allPresent = false;
    resolved[f] = v;
  }
  if (allPresent) {
    const fullAddress = typeof cfg.fullAddress === "string" ? cfg.fullAddress.trim() : "";
    return { ...(resolved as unknown as WarehouseAddressValue), ...(fullAddress ? { fullAddress } : {}) };
  }
  if (nodeEnv === "production") badCfg("生产环境尚未配置实物样品收件仓地址（config/warehouse）");
  return { ...DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS };
}
const RECRUIT_SHORT_REST_WINDOW_MS = 30 * DAY_MS;
function isAdmittedWeaverForRecruitGate(u: UserDoc, nowUtcMs: number): boolean {
  if (u.funnelStage !== "approved") return false;
  if (u.exitStatus === "exiting" || u.exitStatus === "exited") return false;
  if (u.acceptingOrders) return true;
  const pausedWithinShortRest = typeof u.updatedAt === "number" && nowUtcMs - u.updatedAt < RECRUIT_SHORT_REST_WINDOW_MS;
  const timedResumeSoon = typeof u.pauseUntil === "number" && u.pauseUntil > nowUtcMs && u.pauseUntil - nowUtcMs <= RECRUIT_SHORT_REST_WINDOW_MS;
  return pausedWithinShortRest || timedResumeSoon;
}
export async function evaluateLiveRecruitGate(db: DbAdapter, nowUtcMs: number = Date.now()): Promise<{
  activeWeaverCount: number; recent4WeekPackages: number; avgWeeklyOrdersPerWeaver: number;
  minWeeklyOrdersPerWeaver: number; recommendOpenRecruitment: boolean;
  inFlightPkgs: OrderPackageDoc[];
}> {
  const windowStart = nowUtcMs - 28 * DAY_MS;
  const [approvedWeavers, inFlightPkgs, recentSettledPkgs, existingGateCfg] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.GOVERNANCE_IN_FLIGHT } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.SETTLED_OR_READY }, updatedAt: { $gte: windowStart } }),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate"),
  ]);
  const completedInWindow = (p: OrderPackageDoc) => (p.shippedAt ?? p.signedAt ?? p.updatedAt) >= windowStart;
  let recent4WeekPackages = 0;
  for (const p of inFlightPkgs) if ((p.status === "shipped" || p.status === "signed") && completedInWindow(p)) recent4WeekPackages++;
  for (const p of recentSettledPkgs) if (completedInWindow(p)) recent4WeekPackages++;
  const activeWeaverCount = approvedWeavers.filter((w) => isAdmittedWeaverForRecruitGate(w, nowUtcMs)).length;
  const rawMinWeekly = readConfigValue<unknown>(existingGateCfg, "minWeeklyOrdersPerWeaver", 4);
  const minWeeklyOrdersPerWeaver = typeof rawMinWeekly === "number" && rawMinWeekly > 0 ? rawMinWeekly : 4;
  const avgWeeklyOrdersPerWeaver = activeWeaverCount > 0 ? Number((recent4WeekPackages / activeWeaverCount / 4).toFixed(2)) : 0;
  const effectiveWeeklyDemand = activeWeaverCount > 0 ? avgWeeklyOrdersPerWeaver : Number((recent4WeekPackages / 4).toFixed(2));
  const recommendOpenRecruitment = recent4WeekPackages > 0 && effectiveWeeklyDemand >= minWeeklyOrdersPerWeaver;
  return { activeWeaverCount, recent4WeekPackages, avgWeeklyOrdersPerWeaver, minWeeklyOrdersPerWeaver, recommendOpenRecruitment, inFlightPkgs };
}
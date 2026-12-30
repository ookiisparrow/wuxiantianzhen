import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import { AppError, COLLECTIONS, CST_OFFSET_MS, DAY_MS, DEFAULT_DISPATCH_WINDOW_END_CST, DEFAULT_DISPATCH_WINDOW_START_CST, ERROR_CODES, HHMM_CST_RE, HOUR_MS, MINUTE_MS, PACKAGE_STATUS_GROUPS, REGION_LABELS, asNotificationId, isAllowedExternalEndpointUrl, isWithinDispatchWindowInclusiveCst, maskAlertWebhookUrl, parseCstHmToMinutes, resolveEnvStageFromEnv, type ChannelDriverKind, type NotificationDoc, type OrderPackageDoc, type RegionCode, type SystemConfigDoc, type UserDoc } from "@wxtz/shared";
import { isRetryableTxConflictError, type DbAdapter, type TxDbAdapter } from "./db.ts";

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
const WAREHOUSE_FIELDS = ["contactName", "contactPhone", "province", "city", "district", "detail"] as const;
const AUTO_BACKFILL_EXCLUDED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  payment: new Set(["mchId", "oldMchId", "newMchId"]), finance: new Set(["legalEntityId"]), yarn: new Set(["shippingFeeInProvFen", "shippingFeeCrossProvFen"]),
};
const parseHHMMToMinutes = (val: string) => parseCstHmToMinutes(val) ?? 0;
const isPlainRecord = (val: unknown): val is Record<string, unknown> => Boolean(val) && typeof val === "object" && !Array.isArray(val);
export const isWithinDispatchWindowCst = isWithinDispatchWindowInclusiveCst;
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
  if (Object.hasOwn(doc, key) && doc[key] !== undefined) return doc[key] as T;
  if (isPlainRecord(doc.value) && Object.hasOwn(doc.value, key) && doc.value[key] !== undefined) return doc.value[key] as T;
  return fallback;
}
export const readPositiveIntConfig = (doc: SystemConfigDoc | null | undefined, key: string, fallback: number): number => {
  const raw = readConfigValue<unknown>(doc, key, undefined);
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
};
export const readTrimmedConfigString = (doc: SystemConfigDoc | Record<string, unknown> | null | undefined, key: string): string | undefined => {
  const raw = readConfigValue<unknown>(doc, key, undefined);
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
};
function getDefaultSettingsForKey(key: string): Record<string, unknown> {
  if (!Object.hasOwn(DEFAULT_SETTINGS_VALUES, key)) return {};
  const raw = (DEFAULT_SETTINGS_VALUES as Record<string, unknown>)[key];
  if (!isPlainRecord(raw)) return {};
  const excluded = Object.hasOwn(AUTO_BACKFILL_EXCLUDED_KEYS, key) ? AUTO_BACKFILL_EXCLUDED_KEYS[key] : undefined;
  return excluded ? Object.fromEntries(Object.entries(raw).filter(([k]) => !excluded.has(k))) : { ...raw };
}
function assertSafeConfigKey(key: string): void {
  if (FORBIDDEN_CONFIG_KEYS.has(key) || UNSAFE_CONFIG_KEY_RE.test(key)) badCfg(`配置项 key 非法：${key}`);
}
export async function getTypedConfig<K extends keyof KnownSystemConfigMap>(db: DbAdapter, key: K): Promise<Partial<KnownSystemConfigMap[K]>>;
export async function getTypedConfig<T extends Record<string, unknown> = Record<string, unknown>>(db: DbAdapter, key: string): Promise<Partial<T>>;
export async function getTypedConfig(db: DbAdapter, key: string): Promise<Record<string, unknown>> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return {};
  assertSafeConfigKey(cleanKey);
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
  if (typeof v !== "string" || !HHMM_CST_RE.test(v.trim())) badCfg(`配置项 ${label} 必须为有效 HH:MM 时间格式（00:00-23:59）`);
  return v.trim();
};
const assertInt = (v: unknown, label: string, min: number, max?: number) => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) badCfg(`配置项 ${label} 必须为${min > 0 ? "正" : "非负"}整数`);
  if (max !== undefined && v > max) badCfg(`配置项 ${label} 不得超过 ${max}`);
};
const checkInts = (m: Record<string, unknown>, prefix: string, specs: ReadonlyArray<readonly [string, number, number?]>) => {
  for (const [k, min, max] of specs) if (m[k] !== undefined) assertInt(m[k], `${prefix}.${k}`, min, max);
};
const checkStrs = (m: Record<string, unknown>, prefix: string, specs: ReadonlyArray<readonly [string, number, boolean?]>) => {
  for (const [k, max, allowEmpty] of specs) if (m[k] !== undefined) assertStr(m[k], `${prefix}.${k}`, max, allowEmpty);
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
    for (const f of ["contactName", "province", "city", "district"]) assertStr(m[f], `warehouse.${f}`, 64);
    if (!PHONE_RE.test(assertStr(m.contactPhone, "warehouse.contactPhone", 32))) badCfg("配置项 warehouse.contactPhone 必须为 11 位有效手机号");
    assertStr(m.detail, "warehouse.detail", 256);
    if (m.fullAddress !== undefined) assertStr(m.fullAddress, "warehouse.fullAddress", 300, true);
  },
  payment: (m) => {
    checkStrs(m, "payment", [["mchId", 64], ["oldMchId", 64, true], ["newMchId", 64, true]]);
    if (m.selfShipReimbFen !== undefined) assertInt(m.selfShipReimbFen, "payment.selfShipReimbFen", 0);
  },
  authMigration: (m) => {
    for (const k of ["allowOpenidRebind", "allowUnionidRebind"]) {
      if (m[k] !== undefined && typeof m[k] !== "boolean") badCfg(`配置项 authMigration.${k} 必须为布尔值`);
    }
  },
  legal: (m) => checkStrs(m, "legal", [["contractVersion", 64], ["contractTitle", 128], ["contractSummary", 500], ["contractBody", 20000, true]]),
};
export const validateConfigPayload = (key: string, merged: Record<string, unknown>): void => {
  assertSafeConfigKey(key);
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
export const LEGACY_OUTBOX_CONFIG_PREFIXES = ["dailyReconcileWebhook_", "dailyDueWebhook_", "cronFailWebhook_", "cronExhaustedWebhook_"] as const;
export type ReservedConfigCategory = "lease" | "sequence" | "legacy_capital" | "device_session" | "system_internal";
export interface ReservedConfigPolicy { readonly category: ReservedConfigCategory; readonly hardProtected: boolean; readonly allowedWriters?: readonly string[] }
const SYS: ReservedConfigCategory = "system_internal";
const CRON_WRITERS = ["system_cron"] as const;
const HARD_EXACT_CATEGORY: Readonly<Record<string, ReservedConfigCategory>> = {
  settlementBatchLock: "lease", dispatchTickLock: "lease",
  ledgerReconcileCheckpoint: SYS, analyticsSnapshot: SYS, alertWebhook: SYS,
};
export const UNIQUE_KEY_PREFIXES = ["weaverPhone_", "wxTx_", "buyerOpenid_", "weaverOpenid_"] as const;
export type UniqueKeyPrefix = (typeof UNIQUE_KEY_PREFIXES)[number];
const HARD_PREFIX_CATEGORY: ReadonlyArray<readonly [string, ReservedConfigCategory]> = [
  [ADMIN_DEVICE_SESSION_PREFIX, "device_session"],
  ["weaverNo_", "sequence"], ["weaverSeq_", "sequence"], ["yarn_prepaid_", "legacy_capital"],
  ...UNIQUE_KEY_PREFIXES.map((p) => [p, SYS] as const),
  ["bag_sticker_replenish:", SYS], ["yarnExport_", SYS], ["samplePickupResched_", SYS], ["outboundBlast_", SYS],
];
export const uniqueConfigLockKey = (prefix: UniqueKeyPrefix, value: string): string => {
  const clean = typeof value === "string" ? value.trim() : "";
  if (!clean) badCfg(`唯一性预留键 ${prefix} 值不能为空`);
  return `${prefix}${crypto.createHash("sha256").update(clean).digest("hex").slice(0, 32)}`;
};
const readUniqueLockOwner = (doc: SystemConfigDoc | null): string | undefined =>
  readConfigValue<string | undefined>(doc, "ownerId", undefined) ?? readConfigValue<string | undefined>(doc, "ownerUserId", undefined);
export async function reserveUniqueKeyTx(
  tx: TxDbAdapter, prefix: UniqueKeyPrefix, value: string, ownerId: string,
  opts?: { conflictMessage?: string; nowUtcMs?: number },
): Promise<string> {
  const cleanOwner = typeof ownerId === "string" ? ownerId.trim() : "";
  if (!cleanOwner) badCfg(`唯一性预留键 ${prefix} ownerId 不能为空`);
  const lockKey = uniqueConfigLockKey(prefix, value);
  const conflict = () => new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, opts?.conflictMessage ?? `唯一键 ${prefix} 已被其他记录占用`);
  const existing = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, lockKey);
  if (existing) {
    if (readUniqueLockOwner(existing) !== cleanOwner) throw conflict();
    return lockKey;
  }
  const payload = prefix === "weaverPhone_" ? { ownerId: cleanOwner, ownerUserId: cleanOwner } : { ownerId: cleanOwner };
  if (!(await tx.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: lockKey, ...payload, value: payload, updatedAt: opts?.nowUtcMs ?? Date.now() })).inserted) {
    const raced = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, lockKey);
    if (raced && readUniqueLockOwner(raced) === cleanOwner) return lockKey;
    throw conflict();
  }
  return lockKey;
}
export async function releaseUniqueKeyTx(tx: TxDbAdapter, prefix: UniqueKeyPrefix, value: string, ownerId: string): Promise<void> {
  const lockKey = uniqueConfigLockKey(prefix, value);
  const existing = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, lockKey);
  if (existing && readUniqueLockOwner(existing) === ownerId.trim()) await tx.remove(COLLECTIONS.CONFIG, lockKey);
}
const SCOPED_EXACT_WRITERS: Readonly<Record<string, readonly string[]>> = {
  dailyReconcile: CRON_WRITERS, recruitGate: CRON_WRITERS, workstationHeartbeat: ["workstation", "system_cron"],
};
const SCOPED_PREFIX_POLICY: ReadonlyArray<readonly [string, ReservedConfigCategory, readonly string[]]> = [
  ["cronJob_", "lease", CRON_WRITERS],
  ...LEGACY_OUTBOX_CONFIG_PREFIXES.map((p) => [p, SYS, CRON_WRITERS] as const),
];
export function classifyReservedConfigKey(key: string): ReservedConfigPolicy | null {
  if (Object.hasOwn(HARD_EXACT_CATEGORY, key)) return { category: HARD_EXACT_CATEGORY[key]!, hardProtected: true };
  for (const [p, category] of HARD_PREFIX_CATEGORY) if (key.startsWith(p)) return { category, hardProtected: true };
  if (Object.hasOwn(SCOPED_EXACT_WRITERS, key)) return { category: SYS, hardProtected: false, allowedWriters: SCOPED_EXACT_WRITERS[key]! };
  for (const [p, category, allowedWriters] of SCOPED_PREFIX_POLICY) if (key.startsWith(p)) return { category, hardProtected: false, allowedWriters };
  return null;
}
export const isHardProtectedConfigKey = (k: string): boolean => classifyReservedConfigKey(k)?.hardProtected === true;
export function assertConfigWriteAllowed(key: string, updatedBy?: string, ordinaryOnly = false): void {
  const policy = classifyReservedConfigKey(key);
  if (!policy) return;
  if (ordinaryOnly || policy.hardProtected || !updatedBy || !policy.allowedWriters?.includes(updatedBy)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "系统内部受保护配置项禁止通过普通配置接口覆写");
  }
}
async function upsertConfigDocAtomicRaw(
  db: DbAdapter, key: string, buildDoc: (prevDoc: SystemConfigDoc | null) => SystemConfigDoc,
): Promise<SystemConfigDoc> {
  const upd = await db.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, key, () => true, buildDoc);
  if (upd.updated && upd.doc) return upd.doc;
  const freshDoc = buildDoc(null);
  if ((await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, freshDoc)).inserted) return freshDoc;
  const retry = await db.atomicUpdate<SystemConfigDoc>(COLLECTIONS.CONFIG, key, () => true, buildDoc);
  if (!retry.updated || !retry.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `系统配置 ${key} 并发更新失败，请重试`);
  return retry.doc;
}
export async function upsertConfigDocAtomic(
  db: DbAdapter, key: string, buildDoc: (prevDoc: SystemConfigDoc | null) => SystemConfigDoc,
): Promise<SystemConfigDoc> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) badCfg("配置项 key 不能为空");
  assertSafeConfigKey(cleanKey);
  assertConfigWriteAllowed(cleanKey, undefined, true);
  return upsertConfigDocAtomicRaw(db, cleanKey, buildDoc);
}
export interface CloudAlertWebhookConfigValue { url: string; enabled: boolean }
export interface MaskedCloudAlertWebhookView { enabled: boolean; hasUrl: boolean; maskedUrl: string; source: "env" | "db" | "none" }
const readEnvAlertWebhookUrl = () => String(process.env.WXTZ_ALERT_WEBHOOK_URL ?? "").trim();
function formatMaskedCloudAlertWebhook(doc: SystemConfigDoc | null): MaskedCloudAlertWebhookView {
  const envUrl = readEnvAlertWebhookUrl(), dbUrl = readTrimmedConfigString(doc, "url") ?? "";
  const enabled = doc ? Boolean(readConfigValue<boolean>(doc, "enabled", true)) : true;
  if (doc && dbUrl) return { enabled, hasUrl: true, maskedUrl: maskAlertWebhookUrl(dbUrl), source: "db" };
  return { enabled, hasUrl: Boolean(envUrl), maskedUrl: envUrl ? maskAlertWebhookUrl(envUrl) : "", source: envUrl ? "env" : "none" };
}
export async function saveCloudAlertWebhookConfig(
  db: DbAdapter, patch: { url?: string; enabled?: boolean }, nowUtcMs: number = Date.now(), updatedBy = "admin",
): Promise<MaskedCloudAlertWebhookView> {
  let validatedUrl: string | undefined;
  if (patch.url !== undefined) {
    const clean = String(patch.url ?? "").trim();
    const allowHttpLoopback = resolveEnvStageFromEnv(process.env) !== "prod" && process.env.NODE_ENV !== "production";
    if (clean && !isAllowedExternalEndpointUrl(clean, { allowHttpLoopback })) badCfg("告警 Webhook 地址必须为公网可访问的 https://（或本机调试）有效 URL");
    validatedUrl = clean;
  }
  return formatMaskedCloudAlertWebhook(await upsertConfigDocAtomicRaw(db, "alertWebhook", (prevDoc) => ({
    _id: "alertWebhook",
    value: {
      url: validatedUrl ?? readTrimmedConfigString(prevDoc, "url") ?? "",
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : readConfigValue<boolean>(prevDoc, "enabled", true),
    } satisfies CloudAlertWebhookConfigValue,
    updatedBy, updatedAt: nowUtcMs,
  })));
}
export async function resolveCloudAlertWebhookUrl(db: DbAdapter): Promise<string> {
  const doc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  if (doc && readConfigValue<boolean>(doc, "enabled", true) === false) return "";
  return (doc && readTrimmedConfigString(doc, "url")) || readEnvAlertWebhookUrl();
}
export const readMaskedCloudAlertWebhook = async (db: DbAdapter): Promise<MaskedCloudAlertWebhookView> =>
  formatMaskedCloudAlertWebhook(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook"));
export async function mergeSystemConfig(
  db: DbAdapter, key: string, patch: Record<string, unknown>, nowUtcMs: number = Date.now(), validator?: ConfigValidator, updatedBy?: string,
  opts?: { fallbackLegalEntityId?: string; ordinaryOnly?: boolean },
): Promise<SystemConfigDoc> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey || !isPlainRecord(patch)) badCfg("配置项 key 与对象 patch 不能为空");
  assertSafeConfigKey(cleanKey);
  assertConfigWriteAllowed(cleanKey, updatedBy, opts?.ordinaryOnly);
  const cleanPatch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) badCfg(`配置项包含非法保留键名：${k}`);
    if (!RESERVED_META_KEYS.has(k) && v !== undefined) cleanPatch[k] = v;
  }
  const peerFinanceCfg = cleanKey === "doudian" ? await getTypedConfig(db, "finance") : null;
  const peerDoudianCfg = cleanKey === "finance" ? await getTypedConfig(db, "doudian") : null;
  return upsertConfigDocAtomicRaw(db, cleanKey, (prevDoc) => {
    const merged: Record<string, unknown> = { ...getDefaultSettingsForKey(cleanKey), ...extractConfigPayload(prevDoc), ...cleanPatch };
    validateConfigPayload(cleanKey, merged);
    if (cleanKey === "doudian") {
      assertDoudianDriverAllowedForEntity(merged.driver, readTrimmedConfigString(peerFinanceCfg, "legalEntityId") ?? opts?.fallbackLegalEntityId?.trim());
    }
    if (cleanKey === "finance") assertDoudianDriverAllowedForEntity(peerDoudianCfg?.driver, merged.legalEntityId);
    validator?.(merged);
    const actor = updatedBy ?? prevDoc?.updatedBy;
    return { ...merged, _id: cleanKey, value: merged, ...(actor ? { updatedBy: actor } : {}), updatedAt: nowUtcMs };
  });
}
export async function getDefaultSampleWarehouseAddress(db: DbAdapter, nodeEnv: string | undefined = process.env.NODE_ENV): Promise<WarehouseAddressValue> {
  const cfg = await getTypedConfig(db, "warehouse");
  const resolved: Record<string, string> = {};
  for (const f of WAREHOUSE_FIELDS) {
    const v = typeof cfg[f] === "string" ? cfg[f]!.trim() : "";
    if (!v) {
      if (nodeEnv === "production") badCfg("生产环境尚未配置实物样品收件仓地址（config/warehouse）");
      return { ...DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS };
    }
    resolved[f] = v;
  }
  const fullAddress = typeof cfg.fullAddress === "string" ? cfg.fullAddress.trim() : "";
  return { ...(resolved as unknown as WarehouseAddressValue), ...(fullAddress ? { fullAddress } : {}) };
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

export type OutboundBlastChannel = "wx_refund_auto" | "kuaidi100_pickup_auto" | "urgent_sms";
export interface OutboundBlastLimitRule {
  readonly maxCount15m: number;
  readonly maxCount24h: number;
  readonly maxAmountFen15m?: number;
  readonly maxAmountFen24h?: number;
}
export const DEFAULT_OUTBOUND_BLAST_RULES: Readonly<Record<OutboundBlastChannel, OutboundBlastLimitRule>> = Object.freeze({
  wx_refund_auto: Object.freeze({ maxCount15m: 5, maxCount24h: 25, maxAmountFen15m: 100_000, maxAmountFen24h: 500_000 }),
  kuaidi100_pickup_auto: Object.freeze({ maxCount15m: 20, maxCount24h: 120 }),
  urgent_sms: Object.freeze({ maxCount15m: 10, maxCount24h: 40 }),
});
const BLAST_WINDOW_15M_MS = 15 * MINUTE_MS;
const BLAST_WINDOW_24H_MS = 24 * HOUR_MS;
const blastCheckedStorage = new AsyncLocalStorage<OutboundBlastChannel>();
export const runWithOutboundBlastChecked = <T>(channel: OutboundBlastChannel, fn: () => Promise<T>): Promise<T> =>
  blastCheckedStorage.run(channel, fn);
export interface OutboundBlastEvent { readonly ts: number; readonly amt: number; readonly ref?: string }
export const outboundBlastDocId = (channel: OutboundBlastChannel): string => `outboundBlast_${channel}`;
function sanitizeBlastEvents(raw: unknown, cutoff24h: number): OutboundBlastEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: OutboundBlastEvent[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const ts = typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : 0;
    const amt = typeof item.amt === "number" && Number.isSafeInteger(item.amt) && item.amt >= 0 ? item.amt : 0;
    if (ts <= 0 || ts < cutoff24h) continue;
    const ref = typeof item.ref === "string" && item.ref.trim() ? item.ref.trim().slice(0, 128) : undefined;
    out.push({ ts, amt, ...(ref ? { ref } : {}) });
  }
  return out;
}
function evaluateOutboundBlastWindow(
  events: readonly OutboundBlastEvent[],
  rule: OutboundBlastLimitRule,
  requestedAmt: number,
  now: number,
): { allowed: true } | { allowed: false; window: "15m" | "24h"; metric: "count" | "amount"; limit: number; current: number } {
  const cut15m = now - BLAST_WINDOW_15M_MS;
  const ev15 = events.filter((e) => e.ts >= cut15m);
  const sum15 = ev15.reduce((s, e) => s + e.amt, 0);
  const sum24 = events.reduce((s, e) => s + e.amt, 0);
  if (ev15.length + 1 > rule.maxCount15m) return { allowed: false, window: "15m", metric: "count", limit: rule.maxCount15m, current: ev15.length };
  if (events.length + 1 > rule.maxCount24h) return { allowed: false, window: "24h", metric: "count", limit: rule.maxCount24h, current: events.length };
  if (rule.maxAmountFen15m !== undefined && sum15 + requestedAmt > rule.maxAmountFen15m) return { allowed: false, window: "15m", metric: "amount", limit: rule.maxAmountFen15m, current: sum15 };
  if (rule.maxAmountFen24h !== undefined && sum24 + requestedAmt > rule.maxAmountFen24h) return { allowed: false, window: "24h", metric: "amount", limit: rule.maxAmountFen24h, current: sum24 };
  return { allowed: true };
}
async function recordBlastDeadLetterAndAlert(
  db: DbAdapter,
  p: { channel: OutboundBlastChannel; dedupKey?: string; window: "15m" | "24h"; metric: "count" | "amount"; limit: number; current: number; reqAmt: number; msg: string; now: number },
): Promise<void> {
  const safeTarget = (p.dedupKey ?? `${p.channel}_${p.window}`).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  const dlqId = asNotificationId(`dlq_${p.channel}_outbound_blast_breaker_${safeTarget}`);
  const meta = { channel: p.channel, window: p.window, metric: p.metric, limit: p.limit, current: p.current, requestedAmountFen: p.reqAmt };
  const basePayload = { service: p.channel, operation: "outbound_blast_breaker", targetId: p.dedupKey ?? `${p.channel}_${p.window}`, errorMessage: p.msg.slice(0, 500), meta };
  try {
    let persisted = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      let upd: { updated: boolean; doc: NotificationDoc | null };
      try {
        upd = await db.atomicUpdate<NotificationDoc>(
          COLLECTIONS.NOTIFICATIONS,
          dlqId,
          (cur) => cur.scene === "dlq_external_call",
          (cur) => {
            const rawRetry = cur.payload?.retryCount;
            const nextRetry = typeof rawRetry === "number" && Number.isSafeInteger(rawRetry) && rawRetry >= 1
              ? (rawRetry < Number.MAX_SAFE_INTEGER ? rawRetry + 1 : Number.MAX_SAFE_INTEGER)
              : 2;
            return { ...cur, status: "queued", payload: { ...(cur.payload ?? {}), ...basePayload, retryCount: nextRetry }, updatedAt: p.now };
          },
        );
      } catch (auErr: unknown) {
        if (attempt < 7 && ((auErr instanceof AppError && auErr.code === ERROR_CODES.CAS_CONFLICT) || isRetryableTxConflictError(auErr))) {
          continue;
        }
        throw auErr;
      }
      if (upd.updated) { persisted = true; break; }
      if (upd.doc) {
        console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "outboundBlast.recordDlqSceneMismatch", channel: p.channel, dlqId, actualScene: upd.doc.scene }));
        persisted = true;
        break;
      }
      if ((await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: dlqId, userId: "usr_admin", channel: "system_alert", scene: "dlq_external_call", status: "queued", payload: { ...basePayload, retryCount: 1 }, createdAt: p.now, updatedAt: p.now })).inserted) {
        persisted = true;
        break;
      }
    }
    if (!persisted) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `出站熔断死信 ${dlqId} 并发更新重试耗尽`, { channel: p.channel, dlqId });
    }
  } catch (dlqErr: unknown) {
    console.error(JSON.stringify({ level: "error", service: "wxtz-api", action: "outboundBlast.recordDlqFailed", channel: p.channel, message: dlqErr instanceof Error ? dlqErr.message : String(dlqErr) }));
  }
  const alertId = asNotificationId(`alert_blast_${p.channel}_${Math.floor(p.now / BLAST_WINDOW_15M_MS)}`);
  await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: alertId, userId: "usr_admin", channel: "system_alert", scene: "outbound_blast_breaker_open", status: "sent",
    payload: { ...meta, message: p.msg }, createdAt: p.now, updatedAt: p.now,
  }).catch((alErr: unknown) => {
    console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "outboundBlast.alertSkipped", channel: p.channel, message: alErr instanceof Error ? alErr.message : String(alErr) }));
  });
}
export async function consumeOutboundBlastBudget(
  db: DbAdapter,
  p: {
    channel: OutboundBlastChannel;
    amountFen?: number;
    dedupKey?: string;
    nowUtcMs?: number;
    ruleOverride?: OutboundBlastLimitRule;
  },
): Promise<{ allowed: true; deduped: boolean; count15m: number; count24h: number; amountFen15m: number; amountFen24h: number }> {
  if (blastCheckedStorage.getStore() === p.channel) {
    return { allowed: true, deduped: true, count15m: 0, count24h: 0, amountFen15m: 0, amountFen24h: 0 };
  }
  const now = p.nowUtcMs ?? Date.now();
  const rule = p.ruleOverride ?? DEFAULT_OUTBOUND_BLAST_RULES[p.channel];
  const reqAmt = p.amountFen !== undefined && Number.isSafeInteger(p.amountFen) && p.amountFen > 0 ? p.amountFen : 0;
  const dedupKey = p.dedupKey?.trim() ? p.dedupKey.trim().slice(0, 128) : undefined;
  const docId = outboundBlastDocId(p.channel);
  const cutoff24h = now - BLAST_WINDOW_24H_MS;
  const cutoff15m = now - BLAST_WINDOW_15M_MS;
  type BlastRejection = { window: "15m" | "24h"; metric: "count" | "amount"; limit: number; current: number };
  type BlastStats = { deduped: boolean; count15m: number; count24h: number; amountFen15m: number; amountFen24h: number };
  let rejectionBox: BlastRejection | undefined;
  let statsBox: BlastStats | undefined;
  const setRejection = (r: BlastRejection) => { rejectionBox = r; };
  const setStats = (s: BlastStats) => { statsBox = s; };
  const getRejection = (): BlastRejection | undefined => rejectionBox;
  const getStats = (): BlastStats | undefined => statsBox;
  const readEvents = (doc: SystemConfigDoc | null): OutboundBlastEvent[] => {
    const valObj = isPlainRecord(doc?.value) ? doc.value : null;
    const raw = valObj?.events ?? (isPlainRecord(doc) ? doc.events : undefined);
    return sanitizeBlastEvents(raw, cutoff24h);
  };
  const toStats = (events: readonly OutboundBlastEvent[], deduped: boolean): BlastStats => {
    const ev15 = events.filter((e) => e.ts >= cutoff15m);
    return {
      deduped, count15m: ev15.length, count24h: events.length,
      amountFen15m: ev15.reduce((s, e) => s + e.amt, 0), amountFen24h: events.reduce((s, e) => s + e.amt, 0),
    };
  };
  for (let attempt = 0; attempt < 8; attempt++) {
    rejectionBox = undefined;
    statsBox = undefined;
    const upd = await db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      docId,
      (cur) => {
        const events = readEvents(cur);
        if (dedupKey && events.some((e) => e.ref === dedupKey)) return true;
        const verdict = evaluateOutboundBlastWindow(events, rule, reqAmt, now);
        if (!verdict.allowed) {
          setRejection({ window: verdict.window, metric: verdict.metric, limit: verdict.limit, current: verdict.current });
          return false;
        }
        return true;
      },
      (cur) => {
        const events = readEvents(cur);
        if (dedupKey && events.some((e) => e.ref === dedupKey)) {
          setStats(toStats(events, true));
          return cur;
        }
        const nextEvents = [...events, { ts: now, amt: reqAmt, ...(dedupKey ? { ref: dedupKey } : {}) }];
        setStats(toStats(nextEvents, false));
        return { _id: docId, value: { channel: p.channel, events: nextEvents, lastConsumedAt: now }, updatedBy: "system_blast_breaker", updatedAt: now };
      },
    );
    const committedStats = getStats();
    if (upd.updated && committedStats) return { allowed: true, ...committedStats };
    if (getRejection()) break;
    if (!upd.doc) {
      const verdict = evaluateOutboundBlastWindow([], rule, reqAmt, now);
      if (!verdict.allowed) {
        setRejection({ window: verdict.window, metric: verdict.metric, limit: verdict.limit, current: verdict.current });
        break;
      }
      const nextEvents: OutboundBlastEvent[] = [{ ts: now, amt: reqAmt, ...(dedupKey ? { ref: dedupKey } : {}) }];
      const freshDoc: SystemConfigDoc = { _id: docId, value: { channel: p.channel, events: nextEvents, lastConsumedAt: now }, updatedBy: "system_blast_breaker", updatedAt: now };
      if ((await db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, freshDoc)).inserted) {
        return { allowed: true, ...toStats(nextEvents, false) };
      }
      continue;
    }
  }
  const rej = getRejection();
  if (rej) {
    const msg = rej.metric === "amount"
      ? `出站熔断器 ${p.channel} 已触发（${rej.window} 窗口累计金额 ¥${(rej.current / 100).toFixed(2)} + 本笔 ¥${(reqAmt / 100).toFixed(2)} 超上限 ¥${(rej.limit / 100).toFixed(2)}）`
      : `出站熔断器 ${p.channel} 已触发（${rej.window} 窗口累计 ${rej.current} 笔，已达上限 ${rej.limit} 笔）`;
    await recordBlastDeadLetterAndAlert(db, { channel: p.channel, dedupKey, window: rej.window, metric: rej.metric, limit: rej.limit, current: rej.current, reqAmt, msg, now });
    throw new AppError(ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN, msg, { channel: p.channel, window: rej.window, metric: rej.metric, limit: rej.limit, current: rej.current, requestedAmountFen: reqAmt });
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, `出站熔断器 ${p.channel} 并发计数冲突，请稍后重试`, { channel: p.channel });
}
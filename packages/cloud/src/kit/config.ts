import {
  AppError, COLLECTIONS, ERROR_CODES, REGION_LABELS, toCstDate,
  type ChannelDriverKind, type RegionCode, type SystemConfigDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

export type DoudianShipPolicy = "dual" | "single" | "manual";

export interface WarehouseAddressValue {
  contactName: string; contactPhone: string; province: string; city: string; district: string; detail: string;
  fullAddress?: string;
}

export interface KnownSystemConfigMap {
  doudian: {
    driver?: ChannelDriverKind;
    shipPolicy?: DoudianShipPolicy;
    presaleCoolMin?: number;
    spotCoolMin?: number;
  };
  dispatch: {
    dispatchStart?: string;
    dispatchEnd?: string;
    reviewSlaHours?: number;
    miniappHorizonDays?: number;
    douyinHorizonDays?: number;
    cancelFreeHours?: number;
    stallPingHours?: number;
    stallReclaimHours?: number;
    stockClearDays?: number;
  };
  finance: {
    legalEntityId?: string;
    monthlyRevenueTaxAlertFen?: number;
    taxBrakeFen?: number;
    solePropMonthlyCeilingFen?: number;
  };
  yarn: {
    skeinRedeemUnitFen?: number;
    shippingFeeFen?: number;
    shippingFeeInProvFen?: number;
    shippingFeeCrossProvFen?: number;
    minShipSkeins?: number;
  };
  settlementPolicy: {
    douyinReturnAdvanceBp?: number;
  };
  recruit: { activeRecruitRegions?: RegionCode[] };
  warehouse: WarehouseAddressValue;
  payment: { mchId?: string; oldMchId?: string; newMchId?: string; selfShipReimbFen?: number };
  authMigration: { allowOpenidRebind?: boolean; allowUnionidRebind?: boolean };
  legal: {
    contractVersion?: string;
    contractTitle?: string;
    contractSummary?: string;
    contractBody?: string;
  };
  recruitGate: {
    activeWeaverCount?: number; recent4WeekPackages?: number; avgWeeklyOrdersPerWeaver?: number;
    minWeeklyOrdersPerWeaver?: number; recommendOpenRecruitment?: boolean; accruedPayableFen?: number;
    unaccruedInFlightCraftFen?: number; projected14dCashOutflowFen?: number;
  };
}

export type ConfigValidator = (merged: Record<string, unknown>) => void;

export const DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS: Readonly<WarehouseAddressValue> = {
  contactName: "无限天真收件处", contactPhone: "13805718899", province: "浙江省",
  city: "杭州市", district: "滨江区", detail: "江南大道 3 号楼 204",
};

export const DEFAULT_SETTINGS_VALUES = Object.freeze({
  doudian: Object.freeze({
    driver: "ego_cdp" as ChannelDriverKind,
    shipPolicy: "dual" as DoudianShipPolicy,
    presaleCoolMin: 120,
    spotCoolMin: 30,
  }),
  dispatch: Object.freeze({
    dispatchStart: "08:00",
    dispatchEnd: "21:00",
    reviewSlaHours: 2,
    miniappHorizonDays: 3,
    douyinHorizonDays: 5,
    cancelFreeHours: 12,
    stallPingHours: 24,
    stallReclaimHours: 6,
    stockClearDays: 7,
  }),
  yarn: Object.freeze({
    skeinRedeemUnitFen: 510,
    minShipSkeins: 3,
    shippingFeeFen: 250,
    shippingFeeInProvFen: 250,
    shippingFeeCrossProvFen: 400,
  }),
  settlementPolicy: Object.freeze({
    douyinReturnAdvanceBp: 5000,
  }),
  finance: Object.freeze({
    legalEntityId: "sole_prop",
    monthlyRevenueTaxAlertFen: 8_000_000,
    taxBrakeFen: 9_500_000,
    solePropMonthlyCeilingFen: 10_000_000,
  }),
  payment: Object.freeze({
    mchId: "MCH_DEFAULT",
    oldMchId: "",
    newMchId: "",
    selfShipReimbFen: 500,
  }),
  authMigration: Object.freeze({
    allowOpenidRebind: false,
    allowUnionidRebind: false,
  }),
  legal: Object.freeze({
    contractVersion: "v2026.12",
    contractTitle: "《织女订单承揽合作协议》",
    contractSummary: "含个体户升有限公司自动承继条款与零押金声明，主键全部使用内部 usr_/ord_/pkg_ ID",
    contractBody: "",
  }),
  bagStickers: Object.freeze({
    lowStockThreshold: 10,
    defaultReplenishQty: 30,
  }),
});

const VALID_REGION_CODES: ReadonlySet<string> = new Set(Object.keys(REGION_LABELS));
const VALID_DOUDIAN_DRIVERS: ReadonlySet<string> = new Set<ChannelDriverKind>(["ego_cdp", "doudian_openapi"]);
const VALID_SHIP_POLICIES: ReadonlySet<string> = new Set<DoudianShipPolicy>(["dual", "single", "manual"]);
const RESERVED_META_KEYS = new Set(["_id", "value", "updatedBy", "updatedAt"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const PHONE_RE = /^1\d{10}$/;
const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const WAREHOUSE_FIELDS = ["contactName", "contactPhone", "province", "city", "district", "detail"] as const;

function parseHHMMToMinutes(val: string): number {
  const [h, m] = val.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

/** Returns whether `nowUtcMs` falls inside `[startHHMM, endHHMM)` in China Standard Time (UTC+8). */
export function isWithinDispatchWindowCst(nowUtcMs: number, startHHMM: string, endHHMM: string): boolean {
  if (!HHMM_RE.test(startHHMM) || !HHMM_RE.test(endHHMM)) return true;
  const startMin = parseHHMMToMinutes(startHHMM);
  const endMin = parseHHMMToMinutes(endHHMM);
  if (startMin >= endMin) return true;
  const cst = toCstDate(nowUtcMs);
  const curMin = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  return curMin >= startMin && curMin < endMin;
}

const isPlainRecord = (val: unknown): val is Record<string, unknown> =>
  Boolean(val) && typeof val === "object" && !Array.isArray(val);

function extractConfigPayload(doc: SystemConfigDoc | Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!isPlainRecord(doc)) return {};
  const merged: Record<string, unknown> = {};
  for (const src of [isPlainRecord(doc.value) ? doc.value : {}, doc]) {
    for (const [k, v] of Object.entries(src)) {
      if (v !== undefined && !RESERVED_META_KEYS.has(k) && !FORBIDDEN_PROTO_KEYS.has(k)) merged[k] = v;
    }
  }
  return merged;
}

/** Reads a config field across both flat top-level fields and legacy nested `.value`, preserving falsy values. */
export function readConfigValue<T>(doc: SystemConfigDoc | Record<string, unknown> | null | undefined, key: string, fallback: T): T {
  if (!isPlainRecord(doc)) return fallback;
  if (Object.prototype.hasOwnProperty.call(doc, key) && doc[key] !== undefined) return doc[key] as T;
  if (isPlainRecord(doc.value) && Object.prototype.hasOwnProperty.call(doc.value, key) && doc.value[key] !== undefined) {
    return doc.value[key] as T;
  }
  return fallback;
}

const AUTO_BACKFILL_EXCLUDED_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  payment: new Set(["mchId", "oldMchId", "newMchId"]),
  finance: new Set(["legalEntityId"]),
  yarn: new Set(["shippingFeeInProvFen", "shippingFeeCrossProvFen"]),
};

function getDefaultSettingsForKey(key: string): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS_VALUES, key)) return {};
  const raw = (DEFAULT_SETTINGS_VALUES as Record<string, unknown>)[key];
  if (!isPlainRecord(raw)) return {};
  const excluded = AUTO_BACKFILL_EXCLUDED_KEYS[key];
  if (!excluded) return { ...raw };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!excluded.has(k)) out[k] = v;
  }
  return out;
}

export async function getTypedConfig<K extends keyof KnownSystemConfigMap>(db: DbAdapter, key: K): Promise<Partial<KnownSystemConfigMap[K]>>;
export async function getTypedConfig<T extends Record<string, unknown> = Record<string, unknown>>(db: DbAdapter, key: string): Promise<Partial<T>>;
export async function getTypedConfig(db: DbAdapter, key: string): Promise<Record<string, unknown>> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey) return {};
  const stored = extractConfigPayload(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, cleanKey));
  return { ...getDefaultSettingsForKey(cleanKey), ...stored };
}

function assertStr(val: unknown, label: string, maxLen = 128): string {
  if (typeof val !== "string" || !val.trim() || val.trim().length > maxLen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 ${label} 必须为 1-${maxLen} 位非空字符串`);
  }
  return val.trim();
}

function assertAllowEmptyStr(val: unknown, label: string, maxLen = 128): string {
  if (typeof val !== "string" || val.trim().length > maxLen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 ${label} 必须为不超过 ${maxLen} 字符的字符串`);
  }
  return val.trim();
}

function assertHHMM(val: unknown, label: string): string {
  if (typeof val !== "string" || !HHMM_RE.test(val.trim())) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 ${label} 必须为有效 HH:MM 时间格式（00:00-23:59）`);
  }
  return val.trim();
}

function assertInt(val: unknown, label: string, min: number, max?: number): void {
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val < min) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 ${label} 必须为${min > 0 ? "正" : "非负"}整数`);
  }
  if (max !== undefined && val > max) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 ${label} 不得超过 ${max}`);
}

const assertBool = (val: unknown, label: string) => {
  if (typeof val !== "boolean") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 ${label} 必须为布尔值`);
};

const CRITICAL_VALIDATORS: Readonly<Record<string, ConfigValidator>> = {
  doudian: (m) => {
    if (m.driver !== undefined && (typeof m.driver !== "string" || !VALID_DOUDIAN_DRIVERS.has(m.driver))) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 doudian.driver 必须为 ego_cdp 或 doudian_openapi`);
    }
    if (m.shipPolicy !== undefined && (typeof m.shipPolicy !== "string" || !VALID_SHIP_POLICIES.has(m.shipPolicy))) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 doudian.shipPolicy 必须为 dual、single 或 manual`);
    }
    if (m.presaleCoolMin !== undefined) assertInt(m.presaleCoolMin, "doudian.presaleCoolMin", 0, 1440);
    if (m.spotCoolMin !== undefined) assertInt(m.spotCoolMin, "doudian.spotCoolMin", 0, 1440);
  },
  dispatch: (m) => {
    const start = m.dispatchStart !== undefined ? assertHHMM(m.dispatchStart, "dispatch.dispatchStart") : undefined;
    const end = m.dispatchEnd !== undefined ? assertHHMM(m.dispatchEnd, "dispatch.dispatchEnd") : undefined;
    if (start !== undefined && end !== undefined && parseHHMMToMinutes(start) >= parseHHMMToMinutes(end)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项 dispatch.dispatchStart (${start}) 必须早于 dispatch.dispatchEnd (${end})`);
    }
    if (m.reviewSlaHours !== undefined) assertInt(m.reviewSlaHours, "dispatch.reviewSlaHours", 1, 12);
    if (m.miniappHorizonDays !== undefined) assertInt(m.miniappHorizonDays, "dispatch.miniappHorizonDays", 1, 14);
    if (m.douyinHorizonDays !== undefined) assertInt(m.douyinHorizonDays, "dispatch.douyinHorizonDays", 1, 20);
    if (m.cancelFreeHours !== undefined) assertInt(m.cancelFreeHours, "dispatch.cancelFreeHours", 1, 48);
    if (m.stallPingHours !== undefined) assertInt(m.stallPingHours, "dispatch.stallPingHours", 6, 72);
    if (m.stallReclaimHours !== undefined) assertInt(m.stallReclaimHours, "dispatch.stallReclaimHours", 1, 24);
    if (m.stockClearDays !== undefined) assertInt(m.stockClearDays, "dispatch.stockClearDays", 1, 30);
  },
  finance: (m) => {
    if (m.legalEntityId !== undefined) assertStr(m.legalEntityId, "finance.legalEntityId", 64);
    if (m.monthlyRevenueTaxAlertFen !== undefined) assertInt(m.monthlyRevenueTaxAlertFen, "finance.monthlyRevenueTaxAlertFen", 1);
    if (m.taxBrakeFen !== undefined) assertInt(m.taxBrakeFen, "finance.taxBrakeFen", 1);
    if (m.solePropMonthlyCeilingFen !== undefined) assertInt(m.solePropMonthlyCeilingFen, "finance.solePropMonthlyCeilingFen", 1);
    const alertFen = m.monthlyRevenueTaxAlertFen as number | undefined;
    const brakeFen = m.taxBrakeFen as number | undefined;
    const ceilFen = m.solePropMonthlyCeilingFen as number | undefined;
    if (alertFen !== undefined && brakeFen !== undefined && brakeFen < alertFen) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 finance.taxBrakeFen 不得低于 finance.monthlyRevenueTaxAlertFen");
    }
    if (brakeFen !== undefined && ceilFen !== undefined && brakeFen > ceilFen) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 finance.taxBrakeFen 不得高于 finance.solePropMonthlyCeilingFen");
    }
    if (alertFen !== undefined && ceilFen !== undefined && alertFen > ceilFen) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 finance.monthlyRevenueTaxAlertFen 不得高于 finance.solePropMonthlyCeilingFen");
    }
  },
  yarn: (m) => {
    if (m.skeinRedeemUnitFen !== undefined) assertInt(m.skeinRedeemUnitFen, "yarn.skeinRedeemUnitFen", 1);
    if (m.shippingFeeFen !== undefined) assertInt(m.shippingFeeFen, "yarn.shippingFeeFen", 0);
    if (m.shippingFeeInProvFen !== undefined) assertInt(m.shippingFeeInProvFen, "yarn.shippingFeeInProvFen", 0);
    if (m.shippingFeeCrossProvFen !== undefined) assertInt(m.shippingFeeCrossProvFen, "yarn.shippingFeeCrossProvFen", 0);
    if (m.minShipSkeins !== undefined) assertInt(m.minShipSkeins, "yarn.minShipSkeins", 1, 100);
  },
  settlementPolicy: (m) => {
    if (m.douyinReturnAdvanceBp !== undefined) assertInt(m.douyinReturnAdvanceBp, "settlementPolicy.douyinReturnAdvanceBp", 1, 10000);
  },
  recruit: (m) => {
    if (m.activeRecruitRegions === undefined) return;
    if (!Array.isArray(m.activeRecruitRegions) || m.activeRecruitRegions.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 recruit.activeRecruitRegions 必须为非空大区列表");
    }
    for (const r of m.activeRecruitRegions) {
      if (typeof r !== "string" || !VALID_REGION_CODES.has(r)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的招募大区编码：${String(r)}`);
    }
  },
  warehouse: (m) => {
    assertStr(m.contactName, "warehouse.contactName", 64);
    if (!PHONE_RE.test(assertStr(m.contactPhone, "warehouse.contactPhone", 32))) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 warehouse.contactPhone 必须为 11 位有效手机号");
    }
    assertStr(m.province, "warehouse.province", 64);
    assertStr(m.city, "warehouse.city", 64);
    assertStr(m.district, "warehouse.district", 64);
    assertStr(m.detail, "warehouse.detail", 256);
    if (m.fullAddress !== undefined) assertAllowEmptyStr(m.fullAddress, "warehouse.fullAddress", 300);
  },
  payment: (m) => {
    if (m.mchId !== undefined) assertStr(m.mchId, "payment.mchId", 64);
    if (m.oldMchId !== undefined) assertAllowEmptyStr(m.oldMchId, "payment.oldMchId", 64);
    if (m.newMchId !== undefined) assertAllowEmptyStr(m.newMchId, "payment.newMchId", 64);
    if (m.selfShipReimbFen !== undefined) assertInt(m.selfShipReimbFen, "payment.selfShipReimbFen", 0);
  },
  authMigration: (m) => {
    if (m.allowOpenidRebind !== undefined) assertBool(m.allowOpenidRebind, "authMigration.allowOpenidRebind");
    if (m.allowUnionidRebind !== undefined) assertBool(m.allowUnionidRebind, "authMigration.allowUnionidRebind");
  },
  legal: (m) => {
    if (m.contractVersion !== undefined) assertStr(m.contractVersion, "legal.contractVersion", 64);
    if (m.contractTitle !== undefined) assertStr(m.contractTitle, "legal.contractTitle", 128);
    if (m.contractSummary !== undefined) assertStr(m.contractSummary, "legal.contractSummary", 500);
    if (m.contractBody !== undefined) assertAllowEmptyStr(m.contractBody, "legal.contractBody", 20000);
  },
};

export function validateConfigPayload(key: string, merged: Record<string, unknown>): void {
  CRITICAL_VALIDATORS[key]?.(merged);
}

export function isHardProtectedConfigKey(cleanKey: string): boolean {
  return (
    cleanKey === "settlementBatchLock" ||
    cleanKey === "ledgerReconcileCheckpoint" ||
    cleanKey === "analyticsSnapshot" ||
    cleanKey.startsWith("admin_device_session:") ||
    cleanKey.startsWith("bag_sticker_replenish:") ||
    cleanKey.startsWith("weaverNo_") ||
    cleanKey.startsWith("weaverSeq_") ||
    cleanKey.startsWith("yarnExport_") ||
    cleanKey.startsWith("samplePickupResched_")
  );
}

/** Atomically merges a partial config patch into `COLLECTIONS.CONFIG`, validating critical system keys. */
export async function mergeSystemConfig(
  db: DbAdapter,
  key: string,
  patch: Record<string, unknown>,
  nowUtcMs: number = Date.now(),
  validator?: ConfigValidator,
  updatedBy?: string,
): Promise<SystemConfigDoc> {
  const cleanKey = typeof key === "string" ? key.trim() : "";
  if (!cleanKey || !isPlainRecord(patch)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "配置项 key 与对象 patch 不能为空");
  const isHardProtected = isHardProtectedConfigKey(cleanKey);
  const isCronOnlyProtected = cleanKey === "dailyReconcile" && updatedBy !== "system_cron";
  if (isHardProtected || isCronOnlyProtected) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "系统内部受保护配置项禁止通过普通配置接口覆写");
  }

  const cleanPatch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `配置项包含非法保留键名：${k}`);
    if (!RESERVED_META_KEYS.has(k) && v !== undefined) cleanPatch[k] = v;
  }

  const buildMergedDoc = (prevDoc: SystemConfigDoc | null): SystemConfigDoc => {
    const merged: Record<string, unknown> = {
      ...getDefaultSettingsForKey(cleanKey),
      ...extractConfigPayload(prevDoc),
      ...cleanPatch,
    };
    CRITICAL_VALIDATORS[cleanKey]?.(merged);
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

/** Resolves sample-inspection warehouse address; fails closed in production if unconfigured. */
export async function getDefaultSampleWarehouseAddress(
  db: DbAdapter,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): Promise<WarehouseAddressValue> {
  const cfg = await getTypedConfig(db, "warehouse");
  const resolved: Record<string, string> = {};
  let allPresent = true;
  for (const f of WAREHOUSE_FIELDS) {
    const raw = cfg[f];
    const v = typeof raw === "string" ? raw.trim() : "";
    if (!v) allPresent = false;
    resolved[f] = v;
  }
  if (allPresent) {
    const fullAddress = typeof cfg.fullAddress === "string" ? cfg.fullAddress.trim() : "";
    return {
      ...(resolved as unknown as WarehouseAddressValue),
      ...(fullAddress ? { fullAddress } : {}),
    };
  }
  if (nodeEnv === "production") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "生产环境尚未配置实物样品收件仓地址（config/warehouse）");
  }
  return { ...DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS };
}

import fs from "node:fs";
import { DEFAULT_PROD_API_URL, inferEnvStageFromUrl, type DoudianDeltaProbeSnapshot, type DoudianExportReportKind } from "@wxtz/shared";
import type { CloudWorkstationSettings, WorkstationConfig } from "./autopilotEngine.ts";
import { redactSensitiveText, sanitizeExportPageUrl } from "./ego/riskForensics.ts";
import { asNonNegInt, asPosInt, asStr, errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";

export const DEFAULT_PROD_CLOUD_ENDPOINT_URL = DEFAULT_PROD_API_URL;
export const MAX_PROCESSED_CSV_HASHES = 500;
export const MAX_LEARNED_PRODUCT_IDS = 500;

const EXPORT_REPORT_KINDS: readonly DoudianExportReportKind[] = ["orders", "aftersales", "parcels", "shipping_bills"];
const DELTA_NON_NEG_KEYS = [
  "stockUpOrders", "expShipOrders", "aftersaleWaitAuditCount", "aftersalePlatformAutoCount",
  "aftersaleAggregateTotal", "aftersaleListTotal", "parcelTotal", "parcelShippedCount",
  "parcelSignedCount", "parcelAnomalyCount", "durationMs",
] as const;

export interface SyncCursorsState {
  aftersaleWatermarkSec?: number;
  parcelWatermarkSec?: number;
  shippingBillWatermarkSec?: number;
}

export interface PersistedRiskPauseState {
  kind: "captcha" | "auth_expired";
  source?: "doudian" | "cloud";
  reason: string;
  pausedAt: number;
  exportPageUrl?: string;
  incidentId?: string;
  manualOnly?: boolean;
  verifyType?: string;
  triggerSource?: string;
}

export interface PersistedProdCloudProfile {
  cloudEndpointUrl: string;
  cloudAdminToken?: string;
  deviceId?: string;
  deviceRefreshToken?: string;
  autopilotEnabled?: boolean;
  autopilotMode?: "assist_fill" | "confirm_once" | "full_auto";
  updatedAt: number;
}

export type EnvRuntimeSlotKey = "prod" | "local" | "staging";

export interface PersistedEnvRuntimeSlot {
  dailySchedule?: {
    lastReconcileDateKey?: string;
    lastMorningDispatchDateKey?: string;
    lastDispatchDateKey?: string;
  };
  syncCursors?: SyncCursorsState;
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  lastAutoStockCruiseAt?: number;
  lastSyncedTargetStockBySku?: Record<string, number>;
  cloudSettings?: CloudWorkstationSettings;
  processedCsvHashes?: Record<string, number>;
}

export interface PersistedWorkstationState {
  config?: Partial<WorkstationConfig>;
  prodProfile?: PersistedProdCloudProfile;
  envSlots?: Partial<Record<EnvRuntimeSlotKey, PersistedEnvRuntimeSlot>>;
  cloudSettings?: CloudWorkstationSettings;
  learnedProductIdBySku?: Record<string, string>;
  workstationToken?: string;
  dailySchedule?: {
    lastReconcileDateKey?: string;
    lastMorningDispatchDateKey?: string;
    lastDispatchDateKey?: string;
  };
  syncCursors?: SyncCursorsState;
  processedCsvHashes?: Record<string, number>;
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
  pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  riskPaused?: PersistedRiskPauseState;
  lastAutoStockCruiseAt?: number;
  lastSyncedTargetStockBySku?: Record<string, number>;
  updatedAt?: number;
}

export interface DispatchWeaverCheckpoint {
  weaverId: string;
  weaverNo: string;
  targetOrderIds: string[];
  parentOrderIdByTarget?: Record<string, string>;
  status: "submitting" | "pending_waybill_upload" | "submitted";
  trackingNos?: string[];
  waybills?: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>;
  updatedAt: number;
}

export function sanitizeProcessedCsvHashes(raw: unknown, maxEntries = MAX_PROCESSED_CSV_HASHES): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const limit = asPosInt(maxEntries) ?? MAX_PROCESSED_CSV_HASHES;
  const entries: Array<{ key: string; ts: number; order: number }> = [];
  let idx = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k ?? "").trim().toLowerCase();
    const ts = asPosInt(v);
    if (key && key.length <= 128 && ts !== undefined) entries.push({ key, ts, order: idx++ });
  }
  if (entries.length === 0) return undefined;
  const kept = entries.length > limit ? [...entries].sort((a, b) => b.ts - a.ts || b.order - a.order).slice(0, limit) : entries;
  return Object.fromEntries(kept.map((item) => [item.key, item.ts]));
}

function pickFields<K extends string, V>(raw: unknown, keys: readonly K[], parse: (v: unknown) => V | undefined): Partial<Record<K, V>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<K, V>> = {};
  for (const k of keys) {
    const val = parse(raw[k]);
    if (val !== undefined) out[k] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const optTrimmed = (v: unknown, maxLen = Infinity): string | undefined => {
  const s = typeof v === "string" ? v.trim() : "";
  return s && s.length <= maxLen ? s : undefined;
};

function sanitizeDeltaProbeSnapshot(raw: unknown): DoudianDeltaProbeSnapshot | undefined {
  if (!isRecord(raw) || typeof raw.ok !== "boolean") return undefined;
  const checkedAt = asPosInt(raw.checkedAt);
  if (checkedAt === undefined) return undefined;
  const out: DoudianDeltaProbeSnapshot = { ok: raw.ok, checkedAt, ...(pickFields(raw, DELTA_NON_NEG_KEYS, asNonNegInt) ?? {}) };
  const latest = optTrimmed(raw.latestAftersaleId, 512);
  if (latest) out.latestAftersaleId = latest;
  if (typeof raw.authRedirected === "boolean") out.authRedirected = raw.authRedirected;
  if (typeof raw.captchaDetected === "boolean") out.captchaDetected = raw.captchaDetected;
  return out;
}

function sanitizeLearnedProductIds(raw: unknown, maxEntries = MAX_LEARNED_PRODUCT_IDS): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const limit = asPosInt(maxEntries) ?? MAX_LEARNED_PRODUCT_IDS;
  const entries = Object.entries(raw)
    .map(([k, v]): [string, string] => [String(k ?? "").trim().toUpperCase(), String(v ?? "").trim()])
    .filter(([sku, pid]) => Boolean(sku && pid));
  return entries.length > 0 ? Object.fromEntries(entries.length > limit ? entries.slice(-limit) : entries) : undefined;
}

const VALID_TIME_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const PERSISTED_BOOL_CONFIG_KEYS = new Set<string>([
  "autopilotEnabled", "enableAutoStockCruise", "onlinePostDirectRpc", "enableFrontierPush",
  "autoCancelUnpickedRefunds", "autoSkipBadAddress", "autoResumeAfterVerify",
  "autoReconcileDaily", "desktopNotifyEnabled", "alertWebhookEnabled", "prodEndpointLocked",
]);
const PERSISTED_TIME_CONFIG_KEYS = new Set<string>(["reconcileTimeCst", "morningDispatchTimeCst", "dispatchTimeCst"]);
const PERSISTED_POS_INT_CONFIG_KEYS = new Set<string>(["syncIntervalMin", "maxFreightFen"]);
export const PERSISTED_STRING_CONFIG_KEYS = new Set<string>([
  "doudianShopId", "primaryCarrier", "fallbackCarrier", "templateProductId", "leafCategoryId",
  "cloudEndpointUrl", "cloudAdminToken", "deviceId", "deviceRefreshToken", "csvHotFolderDir", "alertWebhookUrl",
]);

function sanitizeWorkstationConfig(raw: unknown): Partial<WorkstationConfig> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (k === "autopilotMode") {
      if (v === "assist_fill" || v === "confirm_once" || v === "full_auto") out[k] = v;
      continue;
    }
    if (k === "channelDriver") {
      if (v === "ego_cdp" || v === "doudian_openapi") out[k] = v;
      continue;
    }
    if (k === "syncMode") {
      if (v === "auto" || v === "page_json" || v === "scheduled_csv") out[k] = v;
      continue;
    }
    if (PERSISTED_BOOL_CONFIG_KEYS.has(k)) {
      if (typeof v === "boolean") out[k] = v;
      continue;
    }
    if (PERSISTED_TIME_CONFIG_KEYS.has(k)) {
      if (typeof v === "string" && VALID_TIME_CST_RE.test(v.trim())) out[k] = v.trim();
      continue;
    }
    if (PERSISTED_POS_INT_CONFIG_KEYS.has(k)) {
      if (typeof v === "number" && Number.isInteger(v) && Number.isFinite(v) && v > 0) out[k] = v;
      continue;
    }
    if (PERSISTED_STRING_CONFIG_KEYS.has(k)) {
      if (typeof v === "string") out[k] = v;
      continue;
    }
  }
  const morning = typeof out.morningDispatchTimeCst === "string" ? out.morningDispatchTimeCst : undefined;
  const main = typeof out.dispatchTimeCst === "string" ? out.dispatchTimeCst : undefined;
  if (morning && main && morning >= main) {
    delete out.morningDispatchTimeCst;
  }
  return Object.keys(out).length > 0 ? (out as Partial<WorkstationConfig>) : undefined;
}

export function sanitizeCloudSettings(raw: unknown): CloudWorkstationSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const out: CloudWorkstationSettings = {};
  if (isRecord(raw.doudian)) {
    const d: NonNullable<CloudWorkstationSettings["doudian"]> = {};
    if (raw.doudian.driver === "ego_cdp" || raw.doudian.driver === "doudian_openapi") d.driver = raw.doudian.driver;
    if (raw.doudian.shipPolicy === "dual" || raw.doudian.shipPolicy === "single" || raw.doudian.shipPolicy === "manual") {
      d.shipPolicy = raw.doudian.shipPolicy;
    }
    const presaleCoolMin = asNonNegInt(raw.doudian.presaleCoolMin);
    if (presaleCoolMin !== undefined) d.presaleCoolMin = presaleCoolMin;
    const spotCoolMin = asNonNegInt(raw.doudian.spotCoolMin);
    if (spotCoolMin !== undefined) d.spotCoolMin = spotCoolMin;
    if (Object.keys(d).length > 0) out.doudian = d;
  }
  if (isRecord(raw.dispatch)) {
    const douyinHorizonDays = asPosInt(raw.dispatch.douyinHorizonDays);
    if (douyinHorizonDays !== undefined) out.dispatch = { douyinHorizonDays };
  }
  if (isRecord(raw.entity)) {
    const e: NonNullable<CloudWorkstationSettings["entity"]> = {};
    if (raw.entity.legalEntityId === "sole_prop" || raw.entity.legalEntityId === "ltd") e.legalEntityId = raw.entity.legalEntityId;
    const alertFen = asPosInt(raw.entity.monthlyRevenueTaxAlertFen);
    if (alertFen !== undefined) e.monthlyRevenueTaxAlertFen = alertFen;
    const brakeFen = asPosInt(raw.entity.taxBrakeFen);
    if (brakeFen !== undefined) e.taxBrakeFen = brakeFen;
    const ceilingFen = asPosInt(raw.entity.solePropMonthlyCeilingFen);
    if (ceilingFen !== undefined) e.solePropMonthlyCeilingFen = ceilingFen;
    if (Object.keys(e).length > 0) out.entity = e;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeRiskPaused(raw: unknown): PersistedRiskPauseState | undefined {
  if (!isRecord(raw) || (raw.kind !== "captcha" && raw.kind !== "auth_expired")) return undefined;
  const reason = typeof raw.reason === "string" ? redactSensitiveText(raw.reason).trim().slice(0, 500) : "";
  const pausedAt = asPosInt(raw.pausedAt);
  if (!reason || pausedAt === undefined) return undefined;
  const source = raw.source === "cloud" || raw.source === "doudian" ? raw.source : undefined;
  const rawExportUrl = optTrimmed(raw.exportPageUrl, 1024);
  const exportPageUrl = rawExportUrl ? optTrimmed(sanitizeExportPageUrl(rawExportUrl), 1024) : undefined;
  const incidentId = optTrimmed(raw.incidentId, 128);
  const manualOnly = raw.manualOnly === true ? true : undefined;
  const verifyType = optTrimmed(raw.verifyType, 64);
  const triggerSource = optTrimmed(raw.triggerSource, 64);
  return {
    kind: raw.kind,
    ...(source ? { source } : {}),
    reason,
    pausedAt,
    ...(exportPageUrl ? { exportPageUrl } : {}),
    ...(incidentId ? { incidentId } : {}),
    ...(manualOnly ? { manualOnly } : {}),
    ...(verifyType ? { verifyType } : {}),
    ...(triggerSource ? { triggerSource } : {}),
  };
}

function sanitizeSyncedTargetStockBySku(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const entries = Object.entries(raw)
    .map(([k, v]): [string, number | undefined] => [String(k ?? "").trim().toUpperCase(), asNonNegInt(v)])
    .filter((pair): pair is [string, number] => Boolean(pair[0]) && pair[1] !== undefined);
  return entries.length > 0 ? Object.fromEntries(entries.slice(-MAX_LEARNED_PRODUCT_IDS)) : undefined;
}

function sanitizePendingExportTaskMeta(raw: unknown): Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>> = {};
  for (const k of EXPORT_REPORT_KINDS) {
    const entry = raw[k];
    if (!isRecord(entry)) continue;
    const taskId = optTrimmed(entry.taskId, 256);
    const createdAt = asPosInt(entry.createdAt);
    if (taskId && createdAt !== undefined) out[k] = { taskId, createdAt };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeProdCloudProfile(raw: unknown): PersistedProdCloudProfile | undefined {
  if (!isRecord(raw)) return undefined;
  const cloudEndpointUrl = optTrimmed(raw.cloudEndpointUrl, 1024);
  if (!cloudEndpointUrl || inferEnvStageFromUrl(cloudEndpointUrl) !== "prod") return undefined;
  const updatedAt = asPosInt(raw.updatedAt);
  if (updatedAt === undefined) return undefined;
  const cloudAdminToken = optTrimmed(raw.cloudAdminToken, 4096);
  const deviceId = optTrimmed(raw.deviceId, 256);
  const deviceRefreshToken = optTrimmed(raw.deviceRefreshToken, 4096);
  const autopilotEnabled = typeof raw.autopilotEnabled === "boolean" ? raw.autopilotEnabled : undefined;
  const autopilotMode =
    raw.autopilotMode === "assist_fill" || raw.autopilotMode === "confirm_once" || raw.autopilotMode === "full_auto"
      ? raw.autopilotMode
      : undefined;
  return {
    cloudEndpointUrl,
    ...(cloudAdminToken ? { cloudAdminToken } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(deviceRefreshToken ? { deviceRefreshToken } : {}),
    ...(autopilotEnabled !== undefined ? { autopilotEnabled } : {}),
    ...(autopilotMode ? { autopilotMode } : {}),
    updatedAt,
  };
}

const ENV_RUNTIME_SLOT_KEYS: readonly EnvRuntimeSlotKey[] = ["prod", "local", "staging"];

function sanitizeEnvRuntimeSlot(raw: unknown): PersistedEnvRuntimeSlot | undefined {
  if (!isRecord(raw)) return undefined;
  const dailySchedule = pickFields(raw.dailySchedule, ["lastReconcileDateKey", "lastMorningDispatchDateKey", "lastDispatchDateKey"], (v) => optTrimmed(v));
  const syncCursors = pickFields(raw.syncCursors, ["aftersaleWatermarkSec", "parcelWatermarkSec", "shippingBillWatermarkSec"], asPosInt);
  const lastDeltaProbe = sanitizeDeltaProbeSnapshot(raw.lastDeltaProbe);
  const lastAutoStockCruiseAt = asPosInt(raw.lastAutoStockCruiseAt);
  const lastSyncedTargetStockBySku = sanitizeSyncedTargetStockBySku(raw.lastSyncedTargetStockBySku);
  const cloudSettings = sanitizeCloudSettings(raw.cloudSettings);
  const processedCsvHashes = sanitizeProcessedCsvHashes(raw.processedCsvHashes);
  const out: PersistedEnvRuntimeSlot = {
    ...(dailySchedule ? { dailySchedule } : {}),
    ...(syncCursors ? { syncCursors } : {}),
    ...(lastDeltaProbe ? { lastDeltaProbe } : {}),
    ...(lastAutoStockCruiseAt !== undefined ? { lastAutoStockCruiseAt } : {}),
    ...(lastSyncedTargetStockBySku ? { lastSyncedTargetStockBySku } : {}),
    ...(cloudSettings ? { cloudSettings } : {}),
    ...(processedCsvHashes ? { processedCsvHashes } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeEnvRuntimeSlots(raw: unknown): Partial<Record<EnvRuntimeSlotKey, PersistedEnvRuntimeSlot>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<EnvRuntimeSlotKey, PersistedEnvRuntimeSlot>> = {};
  for (const key of ENV_RUNTIME_SLOT_KEYS) {
    const slot = sanitizeEnvRuntimeSlot(raw[key]);
    if (slot) out[key] = slot;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeWorkstationState(obj: Record<string, unknown>, includeUpdatedAt: boolean): PersistedWorkstationState {
  const fields: Partial<PersistedWorkstationState> = {
    config: sanitizeWorkstationConfig(obj.config),
    prodProfile: sanitizeProdCloudProfile(obj.prodProfile),
    envSlots: sanitizeEnvRuntimeSlots(obj.envSlots),
    cloudSettings: sanitizeCloudSettings(obj.cloudSettings),
    learnedProductIdBySku: sanitizeLearnedProductIds(obj.learnedProductIdBySku),
    workstationToken: asStr(obj.workstationToken) || undefined,
    dailySchedule: pickFields(obj.dailySchedule, ["lastReconcileDateKey", "lastMorningDispatchDateKey", "lastDispatchDateKey"], (v) => optTrimmed(v)),
    syncCursors: pickFields(obj.syncCursors, ["aftersaleWatermarkSec", "parcelWatermarkSec", "shippingBillWatermarkSec"], asPosInt),
    processedCsvHashes: sanitizeProcessedCsvHashes(obj.processedCsvHashes),
    lastDeltaProbe: sanitizeDeltaProbeSnapshot(obj.lastDeltaProbe),
    exportCooldownUntil: pickFields(obj.exportCooldownUntil, EXPORT_REPORT_KINDS, asPosInt),
    pendingExportTasks: pickFields(obj.pendingExportTasks, EXPORT_REPORT_KINDS, (v) => optTrimmed(v, 256)),
    pendingExportTaskMeta: sanitizePendingExportTaskMeta(obj.pendingExportTaskMeta),
    riskPaused: sanitizeRiskPaused(obj.riskPaused),
    lastAutoStockCruiseAt: asPosInt(obj.lastAutoStockCruiseAt),
    lastSyncedTargetStockBySku: sanitizeSyncedTargetStockBySku(obj.lastSyncedTargetStockBySku),
    updatedAt: includeUpdatedAt ? Date.now() : typeof obj.updatedAt === "number" ? obj.updatedAt : undefined,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as PersistedWorkstationState;
}

export function loadWorkstationState(statePath?: string | null): PersistedWorkstationState {
  const obj = readJsonSafe(statePath);
  return isRecord(obj) ? sanitizeWorkstationState(obj, false) : {};
}

export function loadWorkstationStateWithBackup(statePath?: string | null): {
  state: PersistedWorkstationState;
  corruptBackupPath?: string;
} {
  if (!statePath || !fs.existsSync(statePath)) return { state: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
    if (isRecord(parsed)) return { state: sanitizeWorkstationState(parsed, false) };
  } catch {
    // Fall through to backup corrupt state file before resetting.
  }
  const corruptBackupPath = `${statePath}.corrupt-${Date.now()}`;
  try {
    fs.copyFileSync(statePath, corruptBackupPath);
    try { fs.chmodSync(corruptBackupPath, 0o600); } catch {}
  } catch (err) {
    console.warn("[workstation] backup corrupt state file failed:", errMsg(err));
  }
  return { state: {}, corruptBackupPath };
}

export function saveWorkstationState(statePath: string | null | undefined, state: PersistedWorkstationState): void {
  if (!statePath) return;
  writeFileAtomic0600(statePath, JSON.stringify(sanitizeWorkstationState(state as Record<string, unknown>, true), null, 2));
}

export function loadDispatchCheckpoints(walPath?: string | null): DispatchWeaverCheckpoint[] {
  if (!walPath || !fs.existsSync(walPath)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(walPath, "utf8")) as unknown;
  } catch (err) {
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL损坏", orderIds: [] }],
      `发件 WAL 检查点文件损坏（${errMsg(err)}），按 Fail-Closed 拦截防重复打单，请先执行包裹对账并人工核销`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL损坏", orderIds: [] }],
      "发件 WAL 检查点文件结构损坏（非数组），按 Fail-Closed 拦截防重复打单，请先执行包裹对账并人工核销",
    );
  }
  const valid = parsed.filter(
    (item): item is DispatchWeaverCheckpoint =>
      isRecord(item) &&
      typeof item.weaverId === "string" &&
      Array.isArray(item.targetOrderIds) &&
      (item.status === "submitting" || item.status === "pending_waybill_upload" || item.status === "submitted"),
  );
  if (valid.length !== parsed.length) {
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL损坏", orderIds: [] }],
      `发件 WAL 检查点含 ${parsed.length - valid.length} 条格式损坏记录，按 Fail-Closed 拦截防重复打单，请先执行包裹对账并人工核销`,
    );
  }
  return valid;
}

export interface DispatchWalStuckEntry {
  weaverId: string;
  weaverNo: string;
  orderIds: string[];
}

export class DispatchWalStuckError extends Error {
  readonly entries: DispatchWalStuckEntry[];

  constructor(entries: readonly DispatchWalStuckEntry[], detail?: string) {
    const totalOrders = entries.reduce((acc, e) => acc + e.orderIds.length, 0);
    const summary = entries.map((e) => `${e.weaverNo || e.weaverId}(${e.orderIds.join(",")})`).join("；");
    super(`DISPATCH_WAL_STUCK: 崩恢复包裹对账仍有 ${totalOrders} 笔未落库订单（Fail-Closed），已保留未确认 WAL 检查点以防重发${summary ? `：${summary}` : ""}${detail ? `（${detail}）` : ""}`);
    this.name = "DispatchWalStuckError";
    this.entries = entries.map((e) => ({ weaverId: e.weaverId, weaverNo: e.weaverNo, orderIds: [...e.orderIds] }));
  }
}

export function saveDispatchCheckpoints(walPath: string | null | undefined, entries: readonly DispatchWeaverCheckpoint[]): void {
  if (!walPath) return;
  writeFileAtomic0600(walPath, JSON.stringify(entries, null, 2), { throwOnError: true });
}

export function removeDispatchCheckpoint(walPath: string | null | undefined, weaverId: string): boolean {
  if (!walPath) return false;
  const cleanId = String(weaverId ?? "").trim();
  if (!cleanId) return false;
  let existing: DispatchWeaverCheckpoint[];
  try {
    existing = loadDispatchCheckpoints(walPath);
  } catch (err) {
    if (err instanceof DispatchWalStuckError && cleanId === "wal_corrupt" && fs.existsSync(walPath)) {
      const backupPath = `${walPath}.corrupt-${Date.now()}`;
      try {
        fs.copyFileSync(walPath, backupPath);
        try { fs.chmodSync(backupPath, 0o600); } catch {}
      } catch {}
      saveDispatchCheckpoints(walPath, []);
      return true;
    }
    throw err;
  }
  const next = existing.filter((e) => !(e.weaverId === cleanId && (e.status === "submitting" || e.status === "pending_waybill_upload")));
  if (next.length === existing.length) return false;
  saveDispatchCheckpoints(walPath, next);
  return true;
}

export function upsertDispatchCheckpoint(
  walPath: string | null | undefined,
  entry: DispatchWeaverCheckpoint,
): DispatchWeaverCheckpoint[] {
  const next = loadDispatchCheckpoints(walPath).filter((e) => e.weaverId !== entry.weaverId);
  next.push(entry);
  saveDispatchCheckpoints(walPath, next);
  return next;
}

export function hasSubmittingDispatchCheckpoint(walPath?: string | null): boolean {
  try {
    return loadDispatchCheckpoints(walPath).some((c) => c.status === "submitting" || c.status === "pending_waybill_upload");
  } catch {
    return true;
  }
}

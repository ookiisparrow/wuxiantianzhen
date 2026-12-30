import fs from "node:fs";
import {
  DEFAULT_PROD_API_URL,
  inferEnvStageFromUrl,
  normalizeDoudianPlatformShopId,
  normalizeDoudianShopId,
  normalizeDoudianShopSlot,
  parseDoudianShopRole,
  parseEnvStage,
  type ChannelDriverKind,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianShopProfile,
  type EnvStage,
  type WorkstationSyncMode,
} from "@wxtz/shared";
import { redactSensitiveText, sanitizeExportPageUrl } from "./ego/riskForensics.ts";
import { sanitizeBootTimestamps } from "./engine/processGuards.ts";
import { asNonNegInt, asPosInt, asStr, errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";

export type WorkstationAutopilotMode = "assist_fill" | "confirm_once" | "full_auto";

export interface WorkstationConfig {
  channelDriver: ChannelDriverKind;
  autopilotEnabled: boolean;
  autopilotMode: WorkstationAutopilotMode;
  syncIntervalMin: number;
  enableAutoStockCruise: boolean;
  doudianShopId: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  templateProductId: string;
  leafCategoryId: string;
  cloudEndpointUrl: string;
  cloudAdminToken: string;
  deviceId?: string;
  deviceRefreshToken?: string;
  reconcileTimeCst?: string;
  morningDispatchTimeCst?: string;
  dispatchTimeCst?: string;
  syncMode?: WorkstationSyncMode;
  csvHotFolderDir?: string;
  onlinePostDirectRpc?: boolean;
  enableFrontierPush?: boolean;
  autoCancelUnpickedRefunds?: boolean;
  autoSkipBadAddress?: boolean;
  autoResumeAfterVerify?: boolean;
  autoReconcileDaily?: boolean;
  desktopNotifyEnabled?: boolean;
  alertWebhookUrl?: string;
  alertWebhookEnabled?: boolean;
  prodEndpointLocked?: boolean;
}

export interface CloudWorkstationSettings {
  doudian?: { driver?: ChannelDriverKind; shipPolicy?: "dual" | "single" | "manual"; presaleCoolMin?: number; spotCoolMin?: number };
  dispatch?: { douyinHorizonDays?: number };
  entity?: { legalEntityId?: "sole_prop" | "ltd"; monthlyRevenueTaxAlertFen?: number; taxBrakeFen?: number; solePropMonthlyCeilingFen?: number };
  alertWebhook?: { enabled: boolean; hasUrl: boolean; maskedUrl: string; source: "env" | "db" | "none" };
}

export const DEFAULT_PROD_CLOUD_ENDPOINT_URL = DEFAULT_PROD_API_URL;
export const MAX_PROCESSED_CSV_HASHES = 500;
export const MAX_LEARNED_PRODUCT_IDS = 500;
export const MAX_SUBMITTED_AUDIT_CHECKPOINTS = 100;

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
  autopilotMode?: WorkstationAutopilotMode;
  updatedAt: number;
}

export type EnvRuntimeSlotKey = "prod" | "local";
export type PersistedDailySlotKey = "reconcile" | "morning_dispatch" | "dispatch";

export interface PersistedDailySlotFailure {
  dateKey: string;
  failures: number;
  nextRetryAt: number;
}

export interface PersistedDailySchedule {
  lastReconcileDateKey?: string;
  lastMorningDispatchDateKey?: string;
  lastDispatchDateKey?: string;
}

export type PersistedDailySlotFailures = Partial<Record<PersistedDailySlotKey, PersistedDailySlotFailure>>;

export interface PersistedEnvRuntimeSlot {
  dailySchedule?: PersistedDailySchedule;
  dailySlotFailures?: PersistedDailySlotFailures;
  syncCursors?: SyncCursorsState;
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  lastAutoStockCruiseAt?: number;
  lastSyncedTargetStockBySku?: Record<string, number>;
  cloudSettings?: CloudWorkstationSettings;
  processedCsvHashes?: Record<string, number>;
}

export type WorkstationBlastActionKind = "dispatch_submit" | "cancel_pickup" | "reship";

export interface PersistedWorkstationBlastQuotaEvent {
  ts: number;
  kind: WorkstationBlastActionKind;
  count: number;
  ref?: string;
}

export interface PersistedWorkstationBlastState {
  events?: PersistedWorkstationBlastQuotaEvent[];
  consecutiveReadbackFailures?: number;
  lastReadbackFailureReason?: string;
  lastReadbackFailureAt?: number;
  autoDowngradedAt?: number;
  lastStockCliffBlockedAt?: number;
  lastStockCliffReason?: string;
}

export interface PersistedWorkstationState {
  config?: Partial<WorkstationConfig>;
  prodProfile?: PersistedProdCloudProfile;
  shopProfiles?: Record<string, DoudianShopProfile>;
  envSlots?: Partial<Record<EnvRuntimeSlotKey, PersistedEnvRuntimeSlot>>;
  cloudSettings?: CloudWorkstationSettings;
  learnedProductIdBySku?: Record<string, string>;
  workstationToken?: string;
  dailySchedule?: PersistedDailySchedule;
  dailySlotFailures?: PersistedDailySlotFailures;
  syncCursors?: SyncCursorsState;
  processedCsvHashes?: Record<string, number>;
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
  pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  riskPaused?: PersistedRiskPauseState;
  lastAutoStockCruiseAt?: number;
  lastSyncedTargetStockBySku?: Record<string, number>;
  blastBreaker?: PersistedWorkstationBlastState;
  bootTimestamps?: number[];
  updatedAt?: number;
}

export interface DispatchWeaverCheckpoint {
  checkpointKey?: string;
  doudianShopId?: string;
  cloudEnvStage?: EnvStage;
  weaverId: string;
  weaverNo: string;
  targetOrderIds: string[];
  parentOrderIdByTarget?: Record<string, string>;
  status: "submitting" | "pending_waybill_upload" | "submitted";
  trackingNos?: string[];
  waybills?: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>;
  packageId?: string;
  failedCarrierCode?: string;
  previousTrackingNo?: string;
  cancelOnlyPendingSync?: boolean;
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

const SYNC_CURSOR_KEYS = ["aftersaleWatermarkSec", "parcelWatermarkSec", "shippingBillWatermarkSec"] as const;
const VALID_TIME_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const PERSISTED_BOOL_CONFIG_KEYS = new Set<string>([
  "autopilotEnabled", "enableAutoStockCruise", "onlinePostDirectRpc", "enableFrontierPush",
  "autoCancelUnpickedRefunds", "autoSkipBadAddress", "autoResumeAfterVerify",
  "autoReconcileDaily", "desktopNotifyEnabled", "alertWebhookEnabled", "prodEndpointLocked",
]);
export const PERSISTED_TIME_CONFIG_KEYS = new Set<string>(["reconcileTimeCst", "morningDispatchTimeCst", "dispatchTimeCst"]);
export const PERSISTED_POS_INT_CONFIG_KEYS = new Set<string>(["syncIntervalMin", "maxFreightFen"]);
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
  if (isRecord(raw.alertWebhook)) {
    const aw = raw.alertWebhook;
    const source = aw.source === "env" || aw.source === "db" || aw.source === "none" ? aw.source : undefined;
    if (typeof aw.enabled === "boolean" && typeof aw.hasUrl === "boolean" && typeof aw.maskedUrl === "string" && source) {
      out.alertWebhook = {
        enabled: aw.enabled,
        hasUrl: aw.hasUrl,
        maskedUrl: aw.maskedUrl.trim().slice(0, 512),
        source,
      };
    }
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

const VALID_BLAST_ACTION_KINDS = new Set<string>(["dispatch_submit", "cancel_pickup", "reship"]);
const MAX_PERSISTED_BLAST_EVENTS = 500;

function sanitizeBlastBreakerState(raw: unknown): PersistedWorkstationBlastState | undefined {
  if (!isRecord(raw)) return undefined;
  const events: PersistedWorkstationBlastQuotaEvent[] = [];
  if (Array.isArray(raw.events)) {
    for (const item of raw.events) {
      if (!isRecord(item)) continue;
      const ts = asPosInt(item.ts);
      const count = asPosInt(item.count);
      const kind = typeof item.kind === "string" && VALID_BLAST_ACTION_KINDS.has(item.kind) ? (item.kind as WorkstationBlastActionKind) : undefined;
      if (ts === undefined || count === undefined || !kind) continue;
      const ref = optTrimmed(item.ref, 128);
      events.push({ ts, kind, count, ...(ref ? { ref } : {}) });
    }
  }
  const clippedEvents = events.length > MAX_PERSISTED_BLAST_EVENTS ? events.slice(-MAX_PERSISTED_BLAST_EVENTS) : events;
  const consecutiveReadbackFailures = asNonNegInt(raw.consecutiveReadbackFailures);
  const lastReadbackFailureReason = typeof raw.lastReadbackFailureReason === "string" ? redactSensitiveText(raw.lastReadbackFailureReason).trim().slice(0, 300) : undefined;
  const lastReadbackFailureAt = asPosInt(raw.lastReadbackFailureAt);
  const autoDowngradedAt = asPosInt(raw.autoDowngradedAt);
  const lastStockCliffBlockedAt = asPosInt(raw.lastStockCliffBlockedAt);
  const lastStockCliffReason = typeof raw.lastStockCliffReason === "string" ? redactSensitiveText(raw.lastStockCliffReason).trim().slice(0, 300) : undefined;
  const out: PersistedWorkstationBlastState = {
    ...(clippedEvents.length > 0 ? { events: clippedEvents } : {}),
    ...(consecutiveReadbackFailures !== undefined && consecutiveReadbackFailures > 0 ? { consecutiveReadbackFailures } : {}),
    ...(lastReadbackFailureReason ? { lastReadbackFailureReason } : {}),
    ...(lastReadbackFailureAt !== undefined ? { lastReadbackFailureAt } : {}),
    ...(autoDowngradedAt !== undefined ? { autoDowngradedAt } : {}),
    ...(lastStockCliffBlockedAt !== undefined ? { lastStockCliffBlockedAt } : {}),
    ...(lastStockCliffReason ? { lastStockCliffReason } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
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

const ENV_RUNTIME_SLOT_KEYS: readonly EnvRuntimeSlotKey[] = ["prod", "local"];
const DAILY_SLOT_KEYS: readonly PersistedDailySlotKey[] = ["reconcile", "morning_dispatch", "dispatch"];

function sanitizeDailySlotFailures(
  raw: unknown,
): Partial<Record<PersistedDailySlotKey, PersistedDailySlotFailure>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<PersistedDailySlotKey, PersistedDailySlotFailure>> = {};
  for (const slot of DAILY_SLOT_KEYS) {
    const entry = raw[slot];
    if (!isRecord(entry)) continue;
    const dateKey = optTrimmed(entry.dateKey, 32);
    const failures = asPosInt(entry.failures);
    const nextRetryAt = asPosInt(entry.nextRetryAt);
    if (dateKey && failures !== undefined && nextRetryAt !== undefined) {
      out[slot] = { dateKey, failures, nextRetryAt };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeDailySchedule(raw: unknown): PersistedDailySchedule | undefined {
  if (!isRecord(raw)) return undefined;
  return pickFields(
    raw,
    ["lastReconcileDateKey", "lastMorningDispatchDateKey", "lastDispatchDateKey"],
    (v) => optTrimmed(v),
  );
}

function sanitizeEnvRuntimeSlot(raw: unknown): PersistedEnvRuntimeSlot | undefined {
  if (!isRecord(raw)) return undefined;
  const dailySchedule = sanitizeDailySchedule(raw.dailySchedule);
  const dailySlotFailures = sanitizeDailySlotFailures(raw.dailySlotFailures);
  const syncCursors = pickFields(raw.syncCursors, SYNC_CURSOR_KEYS, asPosInt);
  const lastDeltaProbe = sanitizeDeltaProbeSnapshot(raw.lastDeltaProbe);
  const lastAutoStockCruiseAt = asPosInt(raw.lastAutoStockCruiseAt);
  const lastSyncedTargetStockBySku = sanitizeSyncedTargetStockBySku(raw.lastSyncedTargetStockBySku);
  const cloudSettings = sanitizeCloudSettings(raw.cloudSettings);
  const processedCsvHashes = sanitizeProcessedCsvHashes(raw.processedCsvHashes);
  const out: PersistedEnvRuntimeSlot = {
    ...(dailySchedule ? { dailySchedule } : {}),
    ...(dailySlotFailures ? { dailySlotFailures } : {}),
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

export function sanitizeShopProfiles(raw: unknown): Record<string, DoudianShopProfile> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, DoudianShopProfile> = {};
  for (const [, entry] of Object.entries(raw)) {
    if (!isRecord(entry)) continue;
    const rawSlot = optTrimmed(entry.logicalShopId, 32);
    if (!rawSlot) continue;
    const role = parseDoudianShopRole(entry.role);
    if (!role) continue;
    const logicalShopId = normalizeDoudianShopSlot(rawSlot);
    const platformShopId = entry.platformShopId !== undefined ? normalizeDoudianPlatformShopId(entry.platformShopId) : undefined;
    const templateProductId = optTrimmed(entry.templateProductId, 64);
    const leafCategoryId = optTrimmed(entry.leafCategoryId, 64);
    const label = optTrimmed(entry.label, 80);
    out[logicalShopId] = {
      logicalShopId,
      role,
      ...(platformShopId ? { platformShopId } : {}),
      ...(templateProductId ? { templateProductId } : {}),
      ...(leafCategoryId ? { leafCategoryId } : {}),
      ...(label ? { label } : {}),
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function backupCorruptFile(filePath: string, label: string): string {
  const backupPath = `${filePath}.corrupt-${Date.now()}`;
  try {
    fs.copyFileSync(filePath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch (chmodErr) {
      console.warn(`[workstation] chmod corrupt ${label} backup failed:`, errMsg(chmodErr));
    }
  } catch (err) {
    console.warn(`[workstation] backup corrupt ${label} file failed:`, errMsg(err));
  }
  return backupPath;
}

function sanitizeWorkstationState(obj: Record<string, unknown>, includeUpdatedAt: boolean): PersistedWorkstationState {
  const fields: Partial<PersistedWorkstationState> = {
    config: sanitizeWorkstationConfig(obj.config),
    prodProfile: sanitizeProdCloudProfile(obj.prodProfile),
    shopProfiles: sanitizeShopProfiles(obj.shopProfiles),
    envSlots: sanitizeEnvRuntimeSlots(obj.envSlots),
    cloudSettings: sanitizeCloudSettings(obj.cloudSettings),
    learnedProductIdBySku: sanitizeLearnedProductIds(obj.learnedProductIdBySku),
    workstationToken: asStr(obj.workstationToken) || undefined,
    dailySchedule: sanitizeDailySchedule(obj.dailySchedule),
    dailySlotFailures: sanitizeDailySlotFailures(obj.dailySlotFailures),
    syncCursors: pickFields(obj.syncCursors, SYNC_CURSOR_KEYS, asPosInt),
    processedCsvHashes: sanitizeProcessedCsvHashes(obj.processedCsvHashes),
    lastDeltaProbe: sanitizeDeltaProbeSnapshot(obj.lastDeltaProbe),
    exportCooldownUntil: pickFields(obj.exportCooldownUntil, EXPORT_REPORT_KINDS, asPosInt),
    pendingExportTasks: pickFields(obj.pendingExportTasks, EXPORT_REPORT_KINDS, (v) => optTrimmed(v, 256)),
    pendingExportTaskMeta: sanitizePendingExportTaskMeta(obj.pendingExportTaskMeta),
    riskPaused: sanitizeRiskPaused(obj.riskPaused),
    lastAutoStockCruiseAt: asPosInt(obj.lastAutoStockCruiseAt),
    lastSyncedTargetStockBySku: sanitizeSyncedTargetStockBySku(obj.lastSyncedTargetStockBySku),
    blastBreaker: sanitizeBlastBreakerState(obj.blastBreaker),
    bootTimestamps: sanitizeBootTimestamps(obj.bootTimestamps),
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
  } catch (err) {
    // Fall through to backup corrupt state file before resetting.
    console.warn("[workstation] parse state file failed:", errMsg(err));
  }
  return { state: {}, corruptBackupPath: backupCorruptFile(statePath, "state") };
}

export function saveWorkstationState(
  statePath: string | null | undefined,
  state: PersistedWorkstationState,
  opts?: { onWriteError?: (info: { statePath: string; reason: string }) => void },
): boolean {
  if (!statePath) return true;
  const ok = writeFileAtomic0600(
    statePath,
    JSON.stringify(sanitizeWorkstationState(state as Record<string, unknown>, true), null, 2),
  );
  if (!ok) {
    const reason = `工作站状态文件写入失败（${statePath}），请检查磁盘空间或文件权限`;
    console.error(`[wxtz-workstation] ${reason}`);
    try {
      opts?.onWriteError?.({ statePath, reason });
    } catch (cbErr) {
      console.error(`[wxtz-workstation] saveWorkstationState onWriteError 回调异常：${errMsg(cbErr)}`);
    }
  }
  return ok;
}

export function normalizeDispatchWalPath(walPath?: string | null): string | null {
  if (typeof walPath !== "string") return null;
  const trimmed = walPath.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function assertPersistentDispatchWalPath(
  walPath: string | null | undefined,
  contextLabel = "执行真实发件",
): string {
  const cleanPath = normalizeDispatchWalPath(walPath);
  if (!cleanPath) {
    throw new Error(
      `DISPATCH_WAL_PATH_REQUIRED: ${contextLabel}必须配置独立的持久化发件 WAL 路径，已按 Fail-Closed 拦截以防崩溃后重复发件`,
    );
  }
  return cleanPath;
}

const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isUnsafeRecordKey = (k: string): boolean => k === "__proto__" || k === "constructor" || k === "prototype";

function parseTrimmedStringArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!(i in raw)) return null;
    const item: unknown = raw[i];
    if (!isNonEmptyStr(item)) return null;
    out.push(item.trim());
  }
  return out;
}

export function parseDispatchCheckpoint(raw: unknown): DispatchWeaverCheckpoint | null {
  if (!isRecord(raw) || raw instanceof Date || raw instanceof RegExp) return null;
  if (!isNonEmptyStr(raw.weaverId) || !isNonEmptyStr(raw.weaverNo)) return null;
  const targetOrderIds = parseTrimmedStringArray(raw.targetOrderIds);
  if (!targetOrderIds) return null;
  if (raw.status !== "submitting" && raw.status !== "pending_waybill_upload" && raw.status !== "submitted") return null;
  if ((raw.status === "submitting" || raw.status === "pending_waybill_upload") && targetOrderIds.length === 0) {
    return null;
  }
  if (typeof raw.updatedAt !== "number" || !Number.isSafeInteger(raw.updatedAt) || raw.updatedAt <= 0) return null;

  const out: DispatchWeaverCheckpoint = {
    weaverId: raw.weaverId.trim(),
    weaverNo: raw.weaverNo.trim(),
    targetOrderIds,
    status: raw.status,
    updatedAt: raw.updatedAt,
  };
  if (raw.checkpointKey !== undefined) {
    const cleanKey = optTrimmed(raw.checkpointKey, 256);
    if (!cleanKey || cleanKey === "reship:") return null;
    out.checkpointKey = cleanKey;
  }
  if (raw.doudianShopId !== undefined) {
    if (!isNonEmptyStr(raw.doudianShopId)) return null;
    out.doudianShopId = normalizeDoudianShopId(raw.doudianShopId);
  }
  if (raw.cloudEnvStage !== undefined) {
    const cleanStage = parseEnvStage(raw.cloudEnvStage);
    if (!cleanStage) return null;
    out.cloudEnvStage = cleanStage;
  }
  if (raw.parentOrderIdByTarget !== undefined) {
    if (!isRecord(raw.parentOrderIdByTarget) || raw.parentOrderIdByTarget instanceof Date || raw.parentOrderIdByTarget instanceof RegExp) {
      return null;
    }
    const parentEntries: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(raw.parentOrderIdByTarget)) {
      const ck = k.trim();
      if (!ck || isUnsafeRecordKey(ck) || !isNonEmptyStr(v)) return null;
      parentEntries.push([ck, v.trim()]);
    }
    out.parentOrderIdByTarget = Object.fromEntries(parentEntries);
  }
  if (raw.trackingNos !== undefined) {
    const trackingNos = parseTrimmedStringArray(raw.trackingNos);
    if (!trackingNos) return null;
    out.trackingNos = trackingNos;
  }
  if (raw.waybills !== undefined) {
    if (!Array.isArray(raw.waybills)) return null;
    const parsedWaybills: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }> = [];
    for (let i = 0; i < raw.waybills.length; i++) {
      if (!(i in raw.waybills)) return null;
      const w: unknown = raw.waybills[i];
      if (!isRecord(w) || !isNonEmptyStr(w.externalOrderId) || !isNonEmptyStr(w.trackingNo)) return null;
      if (w.carrierCode !== undefined && !isNonEmptyStr(w.carrierCode)) return null;
      parsedWaybills.push({
        externalOrderId: w.externalOrderId.trim(),
        trackingNo: w.trackingNo.trim(),
        ...(w.carrierCode !== undefined ? { carrierCode: w.carrierCode.trim() } : {}),
      });
    }
    out.waybills = parsedWaybills;
  }
  if (raw.packageId !== undefined) {
    if (!isNonEmptyStr(raw.packageId)) return null;
    out.packageId = raw.packageId.trim();
  }
  if (raw.failedCarrierCode !== undefined) {
    if (!isNonEmptyStr(raw.failedCarrierCode)) return null;
    out.failedCarrierCode = raw.failedCarrierCode.trim();
  }
  if (raw.previousTrackingNo !== undefined) {
    if (!isNonEmptyStr(raw.previousTrackingNo)) return null;
    out.previousTrackingNo = raw.previousTrackingNo.trim();
  }
  if (raw.cancelOnlyPendingSync !== undefined) {
    if (raw.cancelOnlyPendingSync !== true) return null;
    out.cancelOnlyPendingSync = true;
  }
  return out;
}

export function loadDispatchCheckpoints(walPath?: string | null): DispatchWeaverCheckpoint[] {
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(cleanWalPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return [];
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL不可读", orderIds: [] }],
      `发件 WAL 检查点文件不可读（${errMsg(err)}），按 Fail-Closed 拦截防重复打单，请先检查文件权限并人工核销`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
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
  const valid: DispatchWeaverCheckpoint[] = [];
  for (const item of parsed) {
    const cp = parseDispatchCheckpoint(item);
    if (cp) valid.push(cp);
  }
  if (valid.length !== parsed.length) {
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL损坏", orderIds: [] }],
      `发件 WAL 检查点含 ${parsed.length - valid.length} 条格式损坏记录，按 Fail-Closed 拦截防重复打单，请先执行包裹对账并人工核销`,
    );
  }
  return valid;
}

function normalizeOrderIdsKey(ids: readonly string[]): string {
  return [...new Set(ids.map((s) => String(s ?? "").trim()).filter(Boolean))].sort().join(",");
}

function normalizeCheckpointEntryKey(entry: DispatchWeaverCheckpoint): DispatchWeaverCheckpoint {
  const cleanKey = optTrimmed(entry.checkpointKey, 256);
  if (cleanKey) return entry.checkpointKey === cleanKey ? entry : { ...entry, checkpointKey: cleanKey };
  if (!("checkpointKey" in entry)) return entry;
  const { checkpointKey: _omit, ...rest } = entry;
  return rest;
}

export function deriveDispatchCheckpointKey(
  entry: Pick<DispatchWeaverCheckpoint, "weaverId" | "targetOrderIds" | "checkpointKey">,
): string {
  return (
    optTrimmed(entry.checkpointKey, 256) ||
    `dispatch:${String(entry.weaverId ?? "").trim()}:${[...(entry.targetOrderIds ?? [])].map((s) => String(s).trim()).filter(Boolean).sort().join(",")}`
  );
}

export function isPendingDispatchCheckpoint(entry: DispatchWeaverCheckpoint): boolean {
  return entry.status === "submitting" || entry.status === "pending_waybill_upload";
}

export function isAuditDispatchCheckpoint(entry: DispatchWeaverCheckpoint): boolean {
  return entry.status === "submitted";
}

export function loadPendingDispatchCheckpoints(walPath?: string | null): DispatchWeaverCheckpoint[] {
  return loadDispatchCheckpoints(walPath).filter(isPendingDispatchCheckpoint);
}

export function findPendingDispatchCheckpoint(
  walPath: string | null | undefined,
  weaverId: string,
  opts?: { checkpointKey?: string; orderIds?: readonly string[] },
): DispatchWeaverCheckpoint | undefined {
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return undefined;
  const cleanId = String(weaverId ?? "").trim();
  if (!cleanId) return undefined;
  const pending = loadDispatchCheckpoints(cleanWalPath).filter(
    (c) => c.weaverId === cleanId && isPendingDispatchCheckpoint(c),
  );
  if (pending.length === 0) return undefined;

  const matchByOrderIds = (orderIds: readonly string[]): DispatchWeaverCheckpoint | undefined => {
    const cleanTargetIds = orderIds.map((s) => String(s ?? "").trim()).filter(Boolean);
    if (cleanTargetIds.length === 0) return undefined;
    const targetKey = normalizeOrderIdsKey(cleanTargetIds);
    const exact = pending.find((c) => normalizeOrderIdsKey(c.targetOrderIds) === targetKey);
    if (exact) return exact;
    const targetSet = new Set(cleanTargetIds);
    return pending.find((c) => c.targetOrderIds.some((id) => targetSet.has(String(id ?? "").trim())));
  };

  const cleanKey = optTrimmed(opts?.checkpointKey, 256);
  if (cleanKey) {
    const exactKey = pending.find((c) => c.checkpointKey === cleanKey || deriveDispatchCheckpointKey(c) === cleanKey);
    if (exactKey) return exactKey;
    if (opts?.orderIds?.length) return matchByOrderIds(opts.orderIds);
    return undefined;
  }

  if (opts?.orderIds?.length) return matchByOrderIds(opts.orderIds);
  return pending[pending.length - 1];
}

export function clearSubmittedAuditCheckpoints(walPath?: string | null): number {
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return 0;
  const existing = loadDispatchCheckpoints(cleanWalPath);
  const kept = existing.filter((c) => !isAuditDispatchCheckpoint(c));
  const removed = existing.length - kept.length;
  if (removed > 0) saveDispatchCheckpoints(cleanWalPath, kept);
  return removed;
}

export interface DispatchWalStuckEntry {
  checkpointKey?: string;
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
    this.entries = entries.map((e) => ({
      ...(e.checkpointKey ? { checkpointKey: e.checkpointKey } : {}),
      weaverId: e.weaverId,
      weaverNo: e.weaverNo,
      orderIds: [...e.orderIds],
    }));
  }
}

export function buildWalStuckExceptionPayloads(entries: readonly DispatchWalStuckEntry[]): Array<{
  kind: "dispatch_wal_stuck";
  severity: "critical";
  title: string;
  detail: string;
  weaverId: string;
  weaverNo?: string;
  checkpointKey?: string;
  orderIds: string[];
  evidenceCopy: string;
}> {
  return entries.map((entry) => {
    const label = entry.weaverNo || entry.weaverId;
    const oids = [...entry.orderIds];
    const cpKey = typeof entry.checkpointKey === "string" ? entry.checkpointKey.trim() : "";
    return {
      kind: "dispatch_wal_stuck" as const,
      severity: "critical" as const,
      title: `发件 WAL 卡单阻断：${label}（${oids.length} 笔未确认）`,
      detail: `${label} 仍有 ${oids.length} 笔订单在崩恢复对账后未确认运单（${oids.join("、")}），已 Fail-Closed 锁止全站发件防重发；请核实抖店实际发货后解除卡点。`,
      weaverId: entry.weaverId,
      ...(entry.weaverNo ? { weaverNo: entry.weaverNo } : {}),
      ...(cpKey ? { checkpointKey: cpKey } : {}),
      orderIds: oids,
      evidenceCopy: `weaverId=${entry.weaverId}\nweaverNo=${entry.weaverNo}\norderIds=${oids.join(",")}`,
    };
  });
}

export function saveDispatchCheckpoints(walPath: string | null | undefined, entries: readonly DispatchWeaverCheckpoint[]): void {
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return;
  writeFileAtomic0600(cleanWalPath, JSON.stringify(entries, null, 2), { throwOnError: true });
}

export function removeDispatchCheckpoint(
  walPath: string | null | undefined,
  weaverId: string,
  opts?: { checkpointKey?: string; orderIds?: readonly string[] },
): boolean {
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return false;
  const cleanId = String(weaverId ?? "").trim();
  if (!cleanId) return false;
  const hasKeyFilter = opts?.checkpointKey !== undefined;
  const hasOrderIdsFilter = !hasKeyFilter && opts?.orderIds !== undefined;
  let existing: DispatchWeaverCheckpoint[];
  try {
    existing = loadDispatchCheckpoints(cleanWalPath);
  } catch (err) {
    if (err instanceof DispatchWalStuckError && cleanId === "wal_corrupt" && fs.existsSync(cleanWalPath)) {
      backupCorruptFile(cleanWalPath, "WAL");
      saveDispatchCheckpoints(cleanWalPath, []);
      return true;
    }
    throw err;
  }
  if (hasKeyFilter) {
    const cleanKey = optTrimmed(opts?.checkpointKey, 256);
    if (!cleanKey) return false;
    const next = existing.filter((e) => {
      if (e.weaverId !== cleanId || !isPendingDispatchCheckpoint(e)) return true;
      return !(e.checkpointKey === cleanKey || deriveDispatchCheckpointKey(e) === cleanKey);
    });
    if (next.length === existing.length) return false;
    saveDispatchCheckpoints(cleanWalPath, next);
    return true;
  }
  if (hasOrderIdsFilter) {
    const targetKey = normalizeOrderIdsKey(opts?.orderIds ?? []);
    if (!targetKey) return false;
    const matchedIndices: number[] = [];
    for (let i = 0; i < existing.length; i++) {
      const e = existing[i]!;
      if (e.weaverId !== cleanId || !isPendingDispatchCheckpoint(e)) continue;
      if (normalizeOrderIdsKey(e.targetOrderIds) === targetKey) {
        matchedIndices.push(i);
      }
    }
    if (matchedIndices.length === 0) return false;
    if (matchedIndices.length > 1) {
      throw new Error("AMBIGUOUS_WAL_CHECKPOINT: 同一织女存在多条相同单号的未决检查点，请指定精确 checkpointKey");
    }
    const targetIdx = matchedIndices[0]!;
    const next = existing.filter((_, idx) => idx !== targetIdx);
    saveDispatchCheckpoints(cleanWalPath, next);
    return true;
  }
  const next = existing.filter((e) => e.weaverId !== cleanId || !isPendingDispatchCheckpoint(e));
  if (next.length === existing.length) return false;
  saveDispatchCheckpoints(cleanWalPath, next);
  return true;
}

export function upsertDispatchCheckpoint(
  walPath: string | null | undefined,
  entry: DispatchWeaverCheckpoint,
): DispatchWeaverCheckpoint[] {
  const normalizedKeyEntry = normalizeCheckpointEntryKey(entry);
  const normalizedEntry = parseDispatchCheckpoint(normalizedKeyEntry);
  if (!normalizedEntry) {
    throw new DispatchWalStuckError(
      [{ weaverId: "wal_corrupt", weaverNo: "WAL损坏", orderIds: [] }],
      "尝试写入格式损坏的发件 WAL 检查点，已按 Fail-Closed 拒绝落盘防污染",
    );
  }
  const cleanKey = normalizedEntry.checkpointKey;
  const shouldReplace = (e: DispatchWeaverCheckpoint): boolean => {
    if (cleanKey) {
      return (
        e.checkpointKey === cleanKey ||
        (!e.checkpointKey &&
          e.weaverId === normalizedEntry.weaverId &&
          normalizedEntry.targetOrderIds.some((id) => e.targetOrderIds.includes(id)))
      );
    }
    return (
      e.weaverId === normalizedEntry.weaverId &&
      ((e.targetOrderIds.length === 0 && normalizedEntry.targetOrderIds.length === 0) ||
        normalizedEntry.targetOrderIds.some((id) => e.targetOrderIds.includes(id)))
    );
  };
  const next = loadDispatchCheckpoints(walPath).filter((e) => !shouldReplace(e));
  next.push(normalizedEntry);
  const auditEntries = next.filter(isAuditDispatchCheckpoint);
  const finalEntries =
    auditEntries.length > MAX_SUBMITTED_AUDIT_CHECKPOINTS
      ? [
          ...next.filter((e) => !isAuditDispatchCheckpoint(e)),
          ...auditEntries
            .map((item, idx) => ({ item, idx }))
            .sort((a, b) => b.item.updatedAt - a.item.updatedAt || b.idx - a.idx)
            .slice(0, MAX_SUBMITTED_AUDIT_CHECKPOINTS)
            .reverse()
            .map((x) => x.item),
        ]
      : next;
  saveDispatchCheckpoints(walPath, finalEntries);
  return finalEntries;
}

export function hasSubmittingDispatchCheckpoint(walPath?: string | null): boolean {
  try {
    return loadDispatchCheckpoints(walPath).some((c) => c.status === "submitting" || c.status === "pending_waybill_upload");
  } catch (err) {
    console.warn("[workstation] loadDispatchCheckpoints failed, treating as submitting:", errMsg(err));
    return true;
  }
}

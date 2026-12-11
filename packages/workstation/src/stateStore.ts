import fs from "node:fs";
import type { DoudianDeltaProbeSnapshot, DoudianExportReportKind } from "@wxtz/shared";
import type { WorkstationConfig } from "./autopilotEngine.ts";
import { redactSensitiveText, sanitizeExportPageUrl } from "./ego/riskForensics.ts";
import { asNonNegInt, asPosInt, asStr, errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";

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
}

export interface PersistedWorkstationState {
  config?: Partial<WorkstationConfig>;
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
  riskPaused?: PersistedRiskPauseState;
  updatedAt?: number;
}

export interface DispatchWeaverCheckpoint {
  weaverId: string;
  weaverNo: string;
  targetOrderIds: string[];
  status: "submitting" | "pending_waybill_upload" | "submitted";
  trackingNos?: string[];
  waybills?: Array<{ externalOrderId: string; trackingNo: string }>;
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

function sanitizeRiskPaused(raw: unknown): PersistedRiskPauseState | undefined {
  if (!isRecord(raw) || (raw.kind !== "captcha" && raw.kind !== "auth_expired")) return undefined;
  const reason = typeof raw.reason === "string" ? redactSensitiveText(raw.reason).trim().slice(0, 500) : "";
  const pausedAt = asPosInt(raw.pausedAt);
  if (!reason || pausedAt === undefined) return undefined;
  const source = raw.source === "cloud" || raw.source === "doudian" ? raw.source : undefined;
  const rawExportUrl = optTrimmed(raw.exportPageUrl, 1024);
  const exportPageUrl = rawExportUrl ? optTrimmed(sanitizeExportPageUrl(rawExportUrl), 1024) : undefined;
  const incidentId = optTrimmed(raw.incidentId, 128);
  return { kind: raw.kind, ...(source ? { source } : {}), reason, pausedAt, ...(exportPageUrl ? { exportPageUrl } : {}), ...(incidentId ? { incidentId } : {}) };
}

function sanitizeWorkstationState(obj: Record<string, unknown>, includeUpdatedAt: boolean): PersistedWorkstationState {
  const fields: Partial<PersistedWorkstationState> = {
    config: isRecord(obj.config) ? (obj.config as Partial<WorkstationConfig>) : undefined,
    learnedProductIdBySku: sanitizeLearnedProductIds(obj.learnedProductIdBySku),
    workstationToken: asStr(obj.workstationToken) || undefined,
    dailySchedule: pickFields(obj.dailySchedule, ["lastReconcileDateKey", "lastMorningDispatchDateKey", "lastDispatchDateKey"], (v) => optTrimmed(v)),
    syncCursors: pickFields(obj.syncCursors, ["aftersaleWatermarkSec", "parcelWatermarkSec", "shippingBillWatermarkSec"], asPosInt),
    processedCsvHashes: sanitizeProcessedCsvHashes(obj.processedCsvHashes),
    lastDeltaProbe: sanitizeDeltaProbeSnapshot(obj.lastDeltaProbe),
    exportCooldownUntil: pickFields(obj.exportCooldownUntil, EXPORT_REPORT_KINDS, asPosInt),
    pendingExportTasks: pickFields(obj.pendingExportTasks, EXPORT_REPORT_KINDS, (v) => optTrimmed(v, 256)),
    riskPaused: sanitizeRiskPaused(obj.riskPaused),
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
  const parsed = readJsonSafe(walPath);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (item): item is DispatchWeaverCheckpoint =>
      isRecord(item) &&
      typeof item.weaverId === "string" &&
      Array.isArray(item.targetOrderIds) &&
      (item.status === "submitting" || item.status === "pending_waybill_upload" || item.status === "submitted"),
  );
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
  const existing = loadDispatchCheckpoints(walPath);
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
  return loadDispatchCheckpoints(walPath).some((c) => c.status === "submitting" || c.status === "pending_waybill_upload");
}

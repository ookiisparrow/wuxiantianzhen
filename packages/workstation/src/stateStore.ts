import fs from "node:fs";
import path from "node:path";
import type { DoudianDeltaProbeSnapshot, DoudianExportReportKind } from "@wxtz/shared";
import type { WorkstationConfig } from "./autopilotEngine.ts";

export const MAX_PROCESSED_CSV_HASHES = 500;

const EXPORT_REPORT_KINDS: readonly DoudianExportReportKind[] = [
  "orders",
  "aftersales",
  "parcels",
  "shipping_bills",
];

export interface SyncCursorsState {
  aftersaleWatermarkSec?: number;
  parcelWatermarkSec?: number;
  shippingBillWatermarkSec?: number;
}

export interface PersistedWorkstationState {
  config?: Partial<WorkstationConfig>;
  learnedProductIdBySku?: Record<string, string>;
  workstationToken?: string;
  dailySchedule?: {
    lastReconcileDateKey?: string;
    lastDispatchDateKey?: string;
  };
  syncCursors?: SyncCursorsState;
  processedCsvHashes?: Record<string, number>;
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
  updatedAt?: number;
}

export interface DispatchWeaverCheckpoint {
  weaverId: string;
  weaverNo: string;
  targetOrderIds: string[];
  status: "submitting" | "pending_waybill_upload" | "submitted";
  trackingNos?: string[];
  /** Authoritative per-order waybill pairs captured from Direct RPC or readback (never positionally zipped). */
  waybills?: Array<{ externalOrderId: string; trackingNo: string }>;
  updatedAt: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sanitizePositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function sanitizeNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

export function sanitizeProcessedCsvHashes(
  raw: unknown,
  maxEntries: number = MAX_PROCESSED_CSV_HASHES,
): Record<string, number> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : MAX_PROCESSED_CSV_HASHES;
  const entries: Array<{ key: string; ts: number; order: number }> = [];
  let idx = 0;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k ?? "").trim().toLowerCase();
    const ts = sanitizePositiveInt(v);
    if (key && key.length <= 128 && ts !== undefined) {
      entries.push({ key, ts, order: idx++ });
    }
  }
  if (entries.length === 0) return undefined;
  const kept =
    entries.length > limit
      ? [...entries].sort((a, b) => b.ts - a.ts || b.order - a.order).slice(0, limit)
      : entries;
  const out: Record<string, number> = {};
  for (const item of kept) {
    out[item.key] = item.ts;
  }
  return out;
}

function sanitizeDeltaProbeSnapshot(raw: unknown): DoudianDeltaProbeSnapshot | undefined {
  if (!isPlainRecord(raw)) return undefined;
  if (typeof raw.ok !== "boolean") return undefined;
  const checkedAt = sanitizePositiveInt(raw.checkedAt);
  if (checkedAt === undefined) return undefined;

  const stockUpOrders = sanitizeNonNegInt(raw.stockUpOrders);
  const expShipOrders = sanitizeNonNegInt(raw.expShipOrders);
  const aftersaleWaitAuditCount = sanitizeNonNegInt(raw.aftersaleWaitAuditCount);
  const aftersalePlatformAutoCount = sanitizeNonNegInt(raw.aftersalePlatformAutoCount);
  const aftersaleAggregateTotal = sanitizeNonNegInt(raw.aftersaleAggregateTotal);
  const aftersaleListTotal = sanitizeNonNegInt(raw.aftersaleListTotal);
  const latestAftersaleId =
    typeof raw.latestAftersaleId === "string" && raw.latestAftersaleId.trim().length <= 128
      ? raw.latestAftersaleId.trim()
      : undefined;
  const parcelTotal = sanitizeNonNegInt(raw.parcelTotal);
  const parcelShippedCount = sanitizeNonNegInt(raw.parcelShippedCount);
  const parcelSignedCount = sanitizeNonNegInt(raw.parcelSignedCount);
  const parcelAnomalyCount = sanitizeNonNegInt(raw.parcelAnomalyCount);
  const durationMs = sanitizeNonNegInt(raw.durationMs);

  return {
    ok: raw.ok,
    checkedAt,
    ...(stockUpOrders !== undefined ? { stockUpOrders } : {}),
    ...(expShipOrders !== undefined ? { expShipOrders } : {}),
    ...(aftersaleWaitAuditCount !== undefined ? { aftersaleWaitAuditCount } : {}),
    ...(aftersalePlatformAutoCount !== undefined ? { aftersalePlatformAutoCount } : {}),
    ...(aftersaleAggregateTotal !== undefined ? { aftersaleAggregateTotal } : {}),
    ...(aftersaleListTotal !== undefined ? { aftersaleListTotal } : {}),
    ...(latestAftersaleId !== undefined ? { latestAftersaleId } : {}),
    ...(parcelTotal !== undefined ? { parcelTotal } : {}),
    ...(parcelShippedCount !== undefined ? { parcelShippedCount } : {}),
    ...(parcelSignedCount !== undefined ? { parcelSignedCount } : {}),
    ...(parcelAnomalyCount !== undefined ? { parcelAnomalyCount } : {}),
    ...(typeof raw.authRedirected === "boolean" ? { authRedirected: raw.authRedirected } : {}),
    ...(typeof raw.captchaDetected === "boolean" ? { captchaDetected: raw.captchaDetected } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function sanitizeExportCooldownUntil(raw: unknown): Partial<Record<DoudianExportReportKind, number>> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Partial<Record<DoudianExportReportKind, number>> = {};
  for (const kind of EXPORT_REPORT_KINDS) {
    const until = sanitizePositiveInt(raw[kind]);
    if (until !== undefined) {
      out[kind] = until;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function loadWorkstationState(statePath?: string | null): PersistedWorkstationState {
  if (!statePath) return {};
  try {
    if (!fs.existsSync(statePath)) return {};
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed)) return {};
    const obj = parsed;
    const config = isPlainRecord(obj.config) ? (obj.config as Partial<WorkstationConfig>) : undefined;
    const learned: Record<string, string> = {};
    if (isPlainRecord(obj.learnedProductIdBySku)) {
      for (const [k, v] of Object.entries(obj.learnedProductIdBySku)) {
        const sku = String(k ?? "").trim().toUpperCase();
        const pid = String(v ?? "").trim();
        if (sku && pid) learned[sku] = pid;
      }
    }
    const workstationToken =
      typeof obj.workstationToken === "string" && obj.workstationToken.trim()
        ? obj.workstationToken.trim()
        : undefined;
    const rawSched = isPlainRecord(obj.dailySchedule) ? obj.dailySchedule : undefined;
    const dailySchedule = rawSched
      ? {
          ...(typeof rawSched.lastReconcileDateKey === "string" && rawSched.lastReconcileDateKey.trim()
            ? { lastReconcileDateKey: rawSched.lastReconcileDateKey.trim() }
            : {}),
          ...(typeof rawSched.lastDispatchDateKey === "string" && rawSched.lastDispatchDateKey.trim()
            ? { lastDispatchDateKey: rawSched.lastDispatchDateKey.trim() }
            : {}),
        }
      : undefined;
    const rawCursors = isPlainRecord(obj.syncCursors) ? obj.syncCursors : undefined;
    const syncCursors: SyncCursorsState | undefined = rawCursors
      ? {
          ...(sanitizePositiveInt(rawCursors.aftersaleWatermarkSec) !== undefined
            ? { aftersaleWatermarkSec: sanitizePositiveInt(rawCursors.aftersaleWatermarkSec) }
            : {}),
          ...(sanitizePositiveInt(rawCursors.parcelWatermarkSec) !== undefined
            ? { parcelWatermarkSec: sanitizePositiveInt(rawCursors.parcelWatermarkSec) }
            : {}),
          ...(sanitizePositiveInt(rawCursors.shippingBillWatermarkSec) !== undefined
            ? { shippingBillWatermarkSec: sanitizePositiveInt(rawCursors.shippingBillWatermarkSec) }
            : {}),
        }
      : undefined;
    const processedCsvHashes = sanitizeProcessedCsvHashes(obj.processedCsvHashes);
    const lastDeltaProbe = sanitizeDeltaProbeSnapshot(obj.lastDeltaProbe);
    const exportCooldownUntil = sanitizeExportCooldownUntil(obj.exportCooldownUntil);

    return {
      ...(config ? { config } : {}),
      ...(Object.keys(learned).length > 0 ? { learnedProductIdBySku: learned } : {}),
      ...(workstationToken ? { workstationToken } : {}),
      ...(dailySchedule && Object.keys(dailySchedule).length > 0 ? { dailySchedule } : {}),
      ...(syncCursors && Object.keys(syncCursors).length > 0 ? { syncCursors } : {}),
      ...(processedCsvHashes ? { processedCsvHashes } : {}),
      ...(lastDeltaProbe ? { lastDeltaProbe } : {}),
      ...(exportCooldownUntil ? { exportCooldownUntil } : {}),
      ...(typeof obj.updatedAt === "number" ? { updatedAt: obj.updatedAt } : {}),
    };
  } catch {
    return {};
  }
}

export function saveWorkstationState(statePath: string | null | undefined, state: PersistedWorkstationState): void {
  if (!statePath) return;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    const processedCsvHashes = sanitizeProcessedCsvHashes(state.processedCsvHashes);
    const lastDeltaProbe = sanitizeDeltaProbeSnapshot(state.lastDeltaProbe);
    const exportCooldownUntil = sanitizeExportCooldownUntil(state.exportCooldownUntil);
    const payload: PersistedWorkstationState = {
      ...(state.config ? { config: state.config } : {}),
      ...(state.learnedProductIdBySku ? { learnedProductIdBySku: state.learnedProductIdBySku } : {}),
      ...(state.workstationToken ? { workstationToken: state.workstationToken } : {}),
      ...(state.dailySchedule ? { dailySchedule: state.dailySchedule } : {}),
      ...(state.syncCursors ? { syncCursors: state.syncCursors } : {}),
      ...(processedCsvHashes ? { processedCsvHashes } : {}),
      ...(lastDeltaProbe ? { lastDeltaProbe } : {}),
      ...(exportCooldownUntil ? { exportCooldownUntil } : {}),
      updatedAt: Date.now(),
    };
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, statePath);
    try { fs.chmodSync(statePath, 0o600); } catch {}
  } catch {
    // Non-fatal persistence failure; runtime state stays active in memory
  }
}

export function loadDispatchCheckpoints(walPath?: string | null): DispatchWeaverCheckpoint[] {
  if (!walPath) return [];
  try {
    if (!fs.existsSync(walPath)) return [];
    const parsed = JSON.parse(fs.readFileSync(walPath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DispatchWeaverCheckpoint =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as DispatchWeaverCheckpoint).weaverId === "string" &&
        Array.isArray((item as DispatchWeaverCheckpoint).targetOrderIds) &&
        ((item as DispatchWeaverCheckpoint).status === "submitting" ||
          (item as DispatchWeaverCheckpoint).status === "pending_waybill_upload" ||
          (item as DispatchWeaverCheckpoint).status === "submitted"),
    );
  } catch {
    return [];
  }
}

export function saveDispatchCheckpoints(walPath: string | null | undefined, entries: readonly DispatchWeaverCheckpoint[]): void {
  if (!walPath) return;
  try {
    fs.mkdirSync(path.dirname(walPath), { recursive: true });
    const tmpPath = `${walPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(entries, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, walPath);
    try { fs.chmodSync(walPath, 0o600); } catch {}
  } catch (err) {
    console.warn("[workstation] saveDispatchCheckpoints failed:", err instanceof Error ? err.message : String(err));
  }
}

export function upsertDispatchCheckpoint(
  walPath: string | null | undefined,
  entry: DispatchWeaverCheckpoint,
): DispatchWeaverCheckpoint[] {
  const prev = loadDispatchCheckpoints(walPath);
  const next = prev.filter((e) => e.weaverId !== entry.weaverId);
  next.push(entry);
  saveDispatchCheckpoints(walPath, next);
  return next;
}

export function hasSubmittingDispatchCheckpoint(walPath?: string | null): boolean {
  return loadDispatchCheckpoints(walPath).some((c) => c.status === "submitting" || c.status === "pending_waybill_upload");
}

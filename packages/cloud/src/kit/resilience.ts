import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, ERROR_CODES, HOUR_MS, MINUTE_MS, OPEN_SETTLEMENT_BATCH_STATUSES,
  asNotificationId, asOrderId, asPackageId, asRefundId, asShipmentId,
  checkManualHoldOverdue, isNeedsAdminReviewOverdue, isSettlementBatchOverdue,
  type EnvStage, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc, type RefundDoc,
  type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import { ADMIN_DEVICE_SESSION_KIND, ADMIN_DEVICE_SESSION_PREFIX, DEFAULT_SETTINGS_VALUES, computeTodayDispatchWindowStartUtcMs, getTypedConfig, isWithinDispatchWindowCst, resolveDispatchWindow } from "./config.ts";
import { countOccupiedDoudianShopSlots } from "./doudian.ts";
import type { DbAdapter, DbReadWrite } from "./db.ts";

export type CircuitState = "closed" | "open" | "half_open";
export interface CircuitBreakerOptions { name: string; failureThreshold?: number; cooldownMs?: number; now?: () => number; shouldCountFailure?: (err: unknown) => boolean }
export interface CircuitBreakerSnapshot { name: string; state: CircuitState; consecutiveFailures: number; openedAt: number | null; remainingCooldownMs: number }
const NON_TRIP_CIRCUIT_ERROR_CODES: ReadonlySet<string> = new Set([ERROR_CODES.VALIDATION_ERROR, ERROR_CODES.INVALID_AMOUNT, ERROR_CODES.FORBIDDEN, ERROR_CODES.NOT_FOUND, "UNAUTHORIZED"]);
export function defaultShouldCountCircuitFailure(err: unknown): boolean {
  if (err instanceof AppError && NON_TRIP_CIRCUIT_ERROR_CODES.has(err.code)) return false;
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string" && NON_TRIP_CIRCUIT_ERROR_CODES.has((err as { code: string }).code)) return false;
  const details = (err instanceof AppError ? err.details : (err && typeof err === "object" ? (err as { details?: Record<string, unknown> }).details : undefined)) as Record<string, unknown> | undefined;
  const httpStatus = typeof details?.httpStatus === "number"
    ? details.httpStatus
    : typeof details?.status === "number"
      ? details.status
      : (typeof details?.statusCode === "number" ? details.statusCode : undefined);
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 401 && httpStatus !== 429) return false;
  if (details?.provider === "kuaidi100" && details.returnCode !== undefined) {
    const rc = String(details.returnCode).trim();
    if (/^\d{3}$/.test(rc) && !rc.startsWith("5")) return false;
  }
  return true;
}
export class CircuitBreaker {
  private readonly name: string;
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private readonly shouldCountFailure: (err: unknown) => boolean;
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt: number | null = null;
  private probeInFlight = false;
  private generation = 0;
  constructor(opts: CircuitBreakerOptions) {
    this.name = opts.name;
    this.failureThreshold = Math.max(1, opts.failureThreshold ?? 5);
    this.cooldownMs = Math.max(100, opts.cooldownMs ?? 60_000);
    this.now = opts.now ?? (() => Date.now());
    this.shouldCountFailure = opts.shouldCountFailure ?? defaultShouldCountCircuitFailure;
  }
  getState(): CircuitBreakerSnapshot {
    const remainingCooldownMs = this.state === "open" && this.openedAt !== null ? Math.max(0, this.cooldownMs - (this.now() - this.openedAt)) : 0;
    return { name: this.name, state: this.state, consecutiveFailures: this.consecutiveFailures, openedAt: this.openedAt, remainingCooldownMs };
  }
  reset(): void { this.state = "closed"; this.consecutiveFailures = 0; this.openedAt = null; this.probeInFlight = false; this.generation += 1; }
  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const t = this.now();
    let isHalfOpenProbe = false, callGeneration = this.generation;
    if (this.state === "open") {
      const elapsed = this.openedAt !== null ? t - this.openedAt : 0;
      if (elapsed < this.cooldownMs) {
        const rem = this.cooldownMs - elapsed;
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `外部通道 ${this.name} 熔断保护中，请 ${Math.ceil(rem / 1000)} 秒后重试`, { circuitName: this.name, state: "open", remainingCooldownMs: rem });
      }
      this.state = "half_open"; this.probeInFlight = true; callGeneration = ++this.generation; isHalfOpenProbe = true;
    } else if (this.state === "half_open") {
      if (this.probeInFlight) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `外部通道 ${this.name} 半开探测进行中，请稍后重试`, { circuitName: this.name, state: "half_open", probeInFlight: true });
      this.probeInFlight = true; callGeneration = ++this.generation; isHalfOpenProbe = true;
    }
    try {
      const res = await fn();
      if (callGeneration === this.generation) this.reset();
      return res;
    } catch (err) {
      if (callGeneration === this.generation) {
        if (!this.shouldCountFailure(err)) { if (isHalfOpenProbe) { this.probeInFlight = false; this.generation += 1; } throw err; }
        this.consecutiveFailures += 1;
        if (isHalfOpenProbe || this.state === "half_open" || this.consecutiveFailures >= this.failureThreshold) {
          this.state = "open"; this.openedAt = this.now(); this.probeInFlight = false; this.generation += 1;
        }
      }
      throw err;
    }
  }
}
export const DLQ_SCENE = "dlq_external_call";
export interface DeadLetterRecord {
  id: string; service: string; operation: string; targetId?: string; errorMessage: string; retryCount: number;
  status: "open" | "resolved"; payload?: Record<string, unknown>; createdAt: number; updatedAt: number;
  resolvedBy?: string; resolvedAt?: number; resolutionNote?: string;
}
function sanitizeIdPart(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean.length <= 32 ? clean : `${clean.slice(0, 23)}_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}
export async function recordDeadLetter(db: DbReadWrite, p: {
  id?: string; service: string; operation: string; targetId?: string; errorMessage: string; payload?: Record<string, unknown>; nowUtcMs?: number;
}): Promise<{ id: string; retryCount: number; created: boolean }> {
  const now = p.nowUtcMs ?? Date.now();
  const id = asNotificationId(p.id?.trim() || (p.targetId ? `dlq_${sanitizeIdPart(p.service)}_${sanitizeIdPart(p.operation)}_${sanitizeIdPart(p.targetId)}` : `dlq_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`));
  const writeEntry = async (store: DbReadWrite) => {
    const existing = await store.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, id);
    const basePayload = { service: p.service, operation: p.operation, ...(p.targetId ? { targetId: p.targetId } : {}), errorMessage: p.errorMessage.slice(0, 500), ...(p.payload ? { meta: p.payload } : {}) };
    if (existing && existing.scene === DLQ_SCENE) {
      const retryCount = (typeof existing.payload?.retryCount === "number" ? existing.payload.retryCount : 1) + 1;
      await store.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { ...existing, status: "queued", payload: { ...(existing.payload ?? {}), ...basePayload, retryCount }, updatedAt: now });
      return { id, retryCount, created: false };
    }
    await store.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: id, userId: "usr_admin", channel: "system_alert", scene: DLQ_SCENE, status: "queued", payload: { ...basePayload, retryCount: 1 }, createdAt: now, updatedAt: now });
    return { id, retryCount: 1, created: true };
  };
  return typeof db.transaction === "function" ? db.transaction(writeEntry) : writeEntry(db);
}
function toDeadLetterRecord(doc: NotificationDoc): DeadLetterRecord {
  const pl = (doc.payload ?? {}) as Record<string, unknown>;
  return {
    id: doc._id, service: typeof pl.service === "string" ? pl.service : "unknown", operation: typeof pl.operation === "string" ? pl.operation : "unknown",
    ...(typeof pl.targetId === "string" ? { targetId: pl.targetId } : {}), errorMessage: typeof pl.errorMessage === "string" ? pl.errorMessage : "",
    retryCount: typeof pl.retryCount === "number" ? pl.retryCount : 1, status: doc.status === "queued" ? "open" : "resolved",
    ...(pl.meta && typeof pl.meta === "object" ? { payload: pl.meta as Record<string, unknown> } : {}), createdAt: doc.createdAt, updatedAt: doc.updatedAt,
    ...(typeof pl.resolvedBy === "string" ? { resolvedBy: pl.resolvedBy } : {}), ...(typeof pl.resolvedAt === "number" ? { resolvedAt: pl.resolvedAt } : {}),
    ...(typeof pl.resolutionNote === "string" ? { resolutionNote: pl.resolutionNote } : {}),
  };
}
export async function listOpenDeadLetters(db: DbAdapter, limit = 50): Promise<DeadLetterRecord[]> {
  const docs = await db.findWhere<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { channel: "system_alert", scene: DLQ_SCENE, status: "queued" }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: Math.max(1, Math.min(200, Math.floor(limit))) });
  return docs.map(toDeadLetterRecord);
}
export interface DeadLetterResolveOutcome {
  mode: "replayed" | "cleared_outbox" | "verified_terminal";
  detail: string;
}
export async function verifyGenericDeadLetterTerminalState(
  db: DbAdapter,
  record: DeadLetterRecord,
): Promise<DeadLetterResolveOutcome> {
  const targetId = record.targetId?.trim() ?? "";
  if (record.service === "wxpay" && (record.operation === "refund_webhook_resolve" || record.operation === "reconcile_stuck_refund") && targetId) {
    const refDoc = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(targetId));
    if (refDoc && refDoc.status !== "succeeded" && refDoc.status !== "rejected") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `退款单 ${refDoc._id} 当前状态为 ${refDoc.status}，尚未终态闭环，请先完成退款核销后再关闭死信`, { refundId: refDoc._id, refundStatus: refDoc.status });
    }
    return { mode: "verified_terminal", detail: refDoc ? `退款单 ${refDoc._id} 已处终态 (${refDoc.status})` : "关联退款单不存在，按终态归档" };
  }
  if (record.service === "wxpay" && record.operation === "sweep_expired_unpaid_heal" && targetId) {
    const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(targetId));
    if (ord && ord.status !== "paid" && ord.status !== "fulfilled" && ord.status !== "refunded") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `订单 ${ord._id} 当前状态为 ${ord.status}，尚未完成补单闭环，禁止直接关闭死信`, { orderId: ord._id, orderStatus: ord.status });
    }
    return { mode: "verified_terminal", detail: ord ? `订单 ${ord._id} 已处有效终态 (${ord.status})` : "关联订单不存在，按终态归档" };
  }
  if (record.service === "kuaidi100" && (record.operation === "sweep_schedule_mp_pickup" || record.operation === "schedulePickup") && targetId) {
    const [pkg, ship] = await Promise.all([
      db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(targetId)),
      db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, asShipmentId(`ship_${targetId}`)),
    ]);
    if (pkg && pkg.status === "ready_to_ship" && ship && ship.status === "ready_to_ship" && !ship.kuaidi100TaskId) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹 ${pkg._id} 仍处于待约件状态且无取件任务，请先完成约件或转人工挂起后再关闭死信`, { packageId: pkg._id });
    }
    return { mode: "verified_terminal", detail: pkg ? `包裹 ${pkg._id} 已流转至 ${pkg.status}` : "目标包裹不存在，按终态归档" };
  }
  return { mode: "verified_terminal", detail: "已核验死信无活跃阻塞记录" };
}
export async function resolveDeadLetter(
  db: DbAdapter,
  p: {
    id: string;
    resolvedBy: string;
    note?: string;
    nowUtcMs?: number;
    onResolve?: (record: DeadLetterRecord) => Promise<DeadLetterResolveOutcome | void>;
  },
): Promise<DeadLetterRecord> {
  const now = p.nowUtcMs ?? Date.now(), doc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(p.id));
  if (!doc || doc.scene !== DLQ_SCENE) throw new AppError(ERROR_CODES.NOT_FOUND, `死信记录不存在：${p.id}`);
  if (doc.status !== "queued") return toDeadLetterRecord(doc);
  const outcome = p.onResolve ? await p.onResolve(toDeadLetterRecord(doc)) : undefined;
  const noteParts = [outcome ? `[${outcome.mode}] ${outcome.detail}` : "", p.note?.trim() ?? ""].filter(Boolean);
  const resolutionNote = noteParts.length > 0 ? noteParts.join(" · ").slice(0, 500) : undefined;
  const updated: NotificationDoc = {
    ...doc,
    status: "sent",
    payload: {
      ...(doc.payload ?? {}),
      resolvedBy: p.resolvedBy,
      resolvedAt: now,
      ...(resolutionNote ? { resolutionNote } : {}),
      ...(outcome ? { resolutionMode: outcome.mode } : {}),
    },
    updatedAt: now,
  };
  await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, updated);
  return toDeadLetterRecord(updated);
}
export const WORKSTATION_HEARTBEAT_STALE_MS = 30 * 60_000;
export const WORKSTATION_PROD_STANDBY_MAX_MS = 2 * HOUR_MS;
export const FIVE_MINUTE_WATCHDOG_STALE_MS = 20 * MINUTE_MS;
export const DISPATCH_TICK_STALE_MS = 90 * MINUTE_MS;
export const DISPATCH_TICK_OFFHOURS_STALE_MS = 14 * HOUR_MS;
export type HealthSeverity = "green" | "yellow" | "red";
export interface HealthCheckItem { status: HealthSeverity; summary: string; metrics: Record<string, unknown> }
export interface SystemHealthReport {
  healthy: boolean; status: HealthSeverity; checkedAt: number;
  checks: { ledgerReconcile: HealthCheckItem; cloudCrons: HealthCheckItem; deadLetters: HealthCheckItem; manualBacklog: HealthCheckItem; analyticsFreshness: HealthCheckItem; doudianSlots: HealthCheckItem; taxHeadroom: HealthCheckItem; workstationHeartbeat: HealthCheckItem };
}
const SEVERITY_RANK: Record<HealthSeverity, number> = { green: 0, yellow: 1, red: 2 };
export { ADMIN_DEVICE_SESSION_KIND, ADMIN_DEVICE_SESSION_PREFIX };
export interface ParsedAdminDeviceSession {
  sub?: string;
  tokenHash?: string;
  prevTokenHash?: string;
  prevTokenGraceUntil?: number;
  passcodeFingerprint?: string;
  deviceLabel?: string;
  deviceType?: "win11_helper" | "chrome_ext";
  tokenPreview?: string;
  expiresAt?: number;
  hasInvalidExpiresAt: boolean;
  revoked?: boolean;
  createdAt?: number;
  lastRefreshedAt?: number;
  hasStructuredValue: boolean;
  hasLegacyAuthFields: boolean;
}
const LEGACY_DEVICE_SESSION_FIELDS = [
  "sub", "tokenHash", "prevTokenHash", "prevTokenGraceUntil", "passcodeFingerprint",
  "deviceLabel", "deviceType", "tokenPreview", "expiresAt", "revoked", "revokedAt", "createdAt", "lastRefreshedAt",
] as const;
function readSessionValueRecord(doc: SystemConfigDoc): Record<string, unknown> {
  return doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? (doc.value as Record<string, unknown>) : {};
}
export function parseAdminDeviceSessionDoc(doc: SystemConfigDoc): ParsedAdminDeviceSession {
  const raw = doc as unknown as Record<string, unknown>;
  const hasStructuredValue = Boolean(doc.value && typeof doc.value === "object" && !Array.isArray(doc.value));
  const val = hasStructuredValue ? (doc.value as Record<string, unknown>) : {};
  const pick = (k: string) => (val[k] !== undefined ? val[k] : raw[k]);
  const str = (k: string) => { const v = pick(k); return typeof v === "string" ? v : undefined; };
  const finNum = (k: string) => { const v = pick(k); return typeof v === "number" && Number.isFinite(v) ? v : undefined; };
  const rawExp = pick("expiresAt");
  const hasInvalidExpiresAt = rawExp !== undefined && !(typeof rawExp === "number" && Number.isFinite(rawExp));
  const expiresAt = typeof rawExp === "number" && Number.isFinite(rawExp) ? rawExp : undefined;
  const revokedFlag = val.revoked === true || raw.revoked === true || Boolean(val.revokedAt) || Boolean(raw.revokedAt);
  const revoked = revokedFlag
    ? true
    : (typeof val.revoked === "boolean" ? val.revoked : (typeof raw.revoked === "boolean" ? raw.revoked : undefined));
  const devType = pick("deviceType");
  return {
    ...(str("sub") !== undefined ? { sub: str("sub") } : {}),
    ...(str("tokenHash") !== undefined ? { tokenHash: str("tokenHash") } : {}),
    ...(str("prevTokenHash") !== undefined ? { prevTokenHash: str("prevTokenHash") } : {}),
    ...(finNum("prevTokenGraceUntil") !== undefined ? { prevTokenGraceUntil: finNum("prevTokenGraceUntil") } : {}),
    ...(str("passcodeFingerprint") !== undefined ? { passcodeFingerprint: str("passcodeFingerprint") } : {}),
    ...(str("deviceLabel") !== undefined ? { deviceLabel: str("deviceLabel") } : {}),
    ...(devType === "chrome_ext" || devType === "win11_helper" ? { deviceType: devType } : {}),
    ...(str("tokenPreview") !== undefined ? { tokenPreview: str("tokenPreview") } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    hasInvalidExpiresAt,
    ...(revoked !== undefined ? { revoked } : {}),
    ...(finNum("createdAt") !== undefined ? { createdAt: finNum("createdAt") } : {}),
    ...(finNum("lastRefreshedAt") !== undefined ? { lastRefreshedAt: finNum("lastRefreshedAt") } : {}),
    hasStructuredValue,
    hasLegacyAuthFields: expiresAt !== undefined || raw.revoked !== undefined || raw.revokedAt !== undefined,
  };
}
export function isActiveAdminDeviceSession(doc: SystemConfigDoc, now: number): boolean {
  if (!doc._id.startsWith(ADMIN_DEVICE_SESSION_PREFIX)) return false;
  const parsed = parseAdminDeviceSessionDoc(doc);
  if (!parsed.hasStructuredValue && !parsed.hasLegacyAuthFields) return false;
  if (parsed.revoked === true || parsed.hasInvalidExpiresAt) return false;
  if (parsed.expiresAt !== undefined && parsed.expiresAt <= now) return false;
  return true;
}
export function readDeviceSessionCreatedAt(doc: SystemConfigDoc): number | undefined {
  const raw = doc as unknown as Record<string, unknown>;
  const val = readSessionValueRecord(doc);
  if (typeof val.createdAt === "number" && Number.isFinite(val.createdAt)) return val.createdAt;
  if (typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)) return raw.createdAt;
  if (typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt)) return doc.updatedAt;
  return undefined;
}
export function findAdminDeviceSessionDocs(db: DbAdapter): Promise<SystemConfigDoc[]> {
  return db.findWhere<SystemConfigDoc>(
    COLLECTIONS.CONFIG,
    { kind: ADMIN_DEVICE_SESSION_KIND },
    (d) => d._id.startsWith(ADMIN_DEVICE_SESSION_PREFIX),
  );
}
function needsDeviceSessionBackfill(doc: SystemConfigDoc): boolean {
  if (!doc._id.startsWith(ADMIN_DEVICE_SESSION_PREFIX)) return false;
  if (doc.kind !== ADMIN_DEVICE_SESSION_KIND) return true;
  if (!doc.value || typeof doc.value !== "object" || Array.isArray(doc.value)) return true;
  const raw = doc as unknown as Record<string, unknown>;
  const val = doc.value as Record<string, unknown>;
  for (const field of LEGACY_DEVICE_SESSION_FIELDS) {
    if (val[field] === undefined && raw[field] !== undefined) return true;
  }
  return false;
}
export interface AdminDeviceSessionBackfillResult {
  scannedCount: number;
  alreadyIndexedCount: number;
  repairedIds: string[];
  dryRun: boolean;
}
export async function backfillAdminDeviceSessionKinds(
  db: DbAdapter,
  opts: { nowUtcMs?: number; dryRun?: boolean } = {},
): Promise<AdminDeviceSessionBackfillResult> {
  const now = opts.nowUtcMs ?? Date.now();
  const dryRun = opts.dryRun === true;
  const docs = await db.find<SystemConfigDoc>(COLLECTIONS.CONFIG, (d) => d._id.startsWith(ADMIN_DEVICE_SESSION_PREFIX));
  let alreadyIndexedCount = 0;
  const repairedIds: string[] = [];
  for (const doc of docs) {
    if (!needsDeviceSessionBackfill(doc)) {
      alreadyIndexedCount += 1;
      continue;
    }
    if (dryRun) {
      repairedIds.push(doc._id);
      continue;
    }
    const res = await db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      doc._id,
      (cur) => needsDeviceSessionBackfill(cur),
      (cur) => {
        const raw = cur as unknown as Record<string, unknown>;
        const nextVal: Record<string, unknown> = { ...readSessionValueRecord(cur) };
        for (const field of LEGACY_DEVICE_SESSION_FIELDS) {
          if (nextVal[field] === undefined && raw[field] !== undefined) nextVal[field] = raw[field];
        }
        return {
          ...cur,
          _id: cur._id,
          kind: ADMIN_DEVICE_SESSION_KIND,
          value: nextVal,
          updatedAt: typeof cur.updatedAt === "number" && Number.isFinite(cur.updatedAt) ? cur.updatedAt : now,
        };
      },
    );
    if (res.updated) repairedIds.push(doc._id);
    else alreadyIndexedCount += 1;
  }
  return { scannedCount: docs.length, alreadyIndexedCount, repairedIds, dryRun };
}
export async function runSystemHealthCheck(db: DbAdapter, opts: { nowUtcMs?: number; currentMonthSalesFen: number; envStage?: EnvStage }): Promise<SystemHealthReport> {
  const now = opts.nowUtcMs ?? Date.now();
  const [
    reconcileDoc, analyticsDoc, openDlq, manualHoldPkgs, needsAdminReviews, finCfg, dispCfg, d1Used, d2Used, workstationHbDoc,
    deviceSessionDocs, cronSettleDoc, cronDueDoc, cronWeeklyDoc, cronDispatchDoc, cronWatchdogDoc,
  ] = await Promise.all([
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile"), db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "analyticsSnapshot"),
    listOpenDeadLetters(db, 50), db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }, undefined, { limit: 100 }),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }, undefined, { limit: 100 }),
    getTypedConfig(db, "finance"), getTypedConfig(db, "dispatch"), countOccupiedDoudianShopSlots(db, "D1"), countOccupiedDoudianShopSlots(db, "D2"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat"),
    findAdminDeviceSessionDocs(db),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailyDueAndStockAlert"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_weeklyGovernance"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog"),
  ]);
  const recVal = (reconcileDoc?.value ?? {}) as Record<string, unknown>;
  const recMismatch = typeof recVal.mismatchCount === "number" ? recVal.mismatchCount : 0;
  const recSettleFailed = typeof recVal.failedCount === "number" ? recVal.failedCount : 0;
  const recOk = recVal.ok !== false && recMismatch === 0 && recSettleFailed === 0;
  const recAt = typeof recVal.reconciledAt === "number" ? recVal.reconciledAt : null, recAgeHours = recAt !== null ? Number(((now - recAt) / HOUR_MS).toFixed(1)) : null;
  let ledgerStatus: HealthSeverity = !recOk ? "red" : recAgeHours !== null && recAgeHours > 36 ? "yellow" : "green";
  let ledgerSummary = !recOk
    ? (recMismatch > 0 && recSettleFailed > 0
        ? `日终对账发现 ${recMismatch} 处账实差异且 ${recSettleFailed} 个包裹结算失败`
        : recSettleFailed > 0
          ? `日终结算存在 ${recSettleFailed} 个包裹结算失败`
          : `日终对账发现 ${recMismatch} 处账实差异`)
    : recAt === null
      ? "尚未执行首次日终对账"
      : recAgeHours! > 36
        ? `最近对账已超过 ${recAgeHours} 小时`
        : "复式账本 0 差额";
  const ledgerMetrics: Record<string, unknown> = { ok: recOk, mismatchCount: recMismatch, settleFailedCount: recSettleFailed, reconciledAt: recAt, ageHours: recAgeHours };
  const summarizeCronDoc = (doc: SystemConfigDoc | null) => {
    if (!doc) return undefined;
    const v = (doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : doc) as Record<string, unknown>;
    return {
      status: typeof v.status === "string" ? v.status : "unknown",
      periodKey: typeof v.periodKey === "string" ? v.periodKey : null,
      attempts: typeof v.attempts === "number" ? v.attempts : 0,
      consecutiveFailures: typeof v.consecutiveFailures === "number" ? v.consecutiveFailures : 0,
      startedAt: typeof v.startedAt === "number" ? v.startedAt : null,
      lastSucceededPeriodKey: typeof v.lastSucceededPeriodKey === "string" ? v.lastSucceededPeriodKey : null,
      lastSucceededAt: typeof v.lastSucceededAt === "number" && Number.isFinite(v.lastSucceededAt) ? v.lastSucceededAt : null,
      lastError: typeof v.lastError === "string" ? v.lastError : null,
    };
  };
  const cronSettleInfo = summarizeCronDoc(cronSettleDoc);
  const cronDueInfo = summarizeCronDoc(cronDueDoc);
  const cronWeeklyInfo = summarizeCronDoc(cronWeeklyDoc);
  const cronDispatchInfo = summarizeCronDoc(cronDispatchDoc);
  const cronWatchdogInfo = summarizeCronDoc(cronWatchdogDoc);
  if (cronSettleInfo || cronDueInfo || cronWeeklyInfo || cronDispatchInfo || cronWatchdogInfo) {
    ledgerMetrics.cronJobs = {
      ...(cronSettleInfo ? { dailySettleAndReconcile: cronSettleInfo } : {}),
      ...(cronDueInfo ? { dailyDueAndStockAlert: cronDueInfo } : {}),
      ...(cronWeeklyInfo ? { weeklyGovernance: cronWeeklyInfo } : {}),
      ...(cronDispatchInfo ? { dispatchTick: cronDispatchInfo } : {}),
      ...(cronWatchdogInfo ? { fiveMinuteWatchdog: cronWatchdogInfo } : {}),
    };
  }
  const trackedScheduledCrons: ReadonlyArray<{ key: string; label: string; info: ReturnType<typeof summarizeCronDoc> }> = [
    { key: "dailySettleAndReconcile", label: "日终结算对账", info: cronSettleInfo },
    { key: "dailyDueAndStockAlert", label: "每日临期与税务告警", info: cronDueInfo },
    { key: "weeklyGovernance", label: "每周治理", info: cronWeeklyInfo },
  ];
  const cronIssues: string[] = [];
  let cloudCronsStatus: HealthSeverity = "green";
  const escalateCloudCrons = (sev: HealthSeverity, msg: string) => {
    cronIssues.push(msg);
    if (SEVERITY_RANK[sev] > SEVERITY_RANK[cloudCronsStatus]) cloudCronsStatus = sev;
  };
  for (const item of trackedScheduledCrons) {
    if (!item.info) continue;
    const isFailed = item.info.status === "failed";
    const isStaleRunning = item.info.status === "running" && item.info.startedAt !== null && now - item.info.startedAt > 10 * MINUTE_MS;
    if (isFailed || isStaleRunning) {
      const escalated: HealthSeverity = item.info.attempts >= 3 ? "red" : "yellow";
      const issueMsg = isFailed
        ? `${item.label}定时任务失败（第 ${item.info.attempts} 次）：${item.info.lastError || "未知错误"}`
        : `${item.label}定时任务执行超时卡滞（已运行超过 10 分钟）`;
      escalateCloudCrons(escalated, issueMsg);
      if (SEVERITY_RANK[escalated] > SEVERITY_RANK[ledgerStatus]) {
        ledgerStatus = escalated;
        if (recOk) ledgerSummary = issueMsg;
      }
      if (ledgerMetrics.cronJobStatus === undefined || item.key === "dailySettleAndReconcile") {
        ledgerMetrics.cronJobKey = item.key;
        ledgerMetrics.cronJobStatus = item.info.status;
        ledgerMetrics.cronJobPeriodKey = item.info.periodKey;
        ledgerMetrics.cronJobAttempts = item.info.attempts;
        ledgerMetrics.cronJobLastError = item.info.lastError;
      }
    }
  }
  const isProdStage = opts.envStage === "prod";
  const wdLastOkAt = cronWatchdogInfo?.lastSucceededAt ?? null;
  const wdAgeMin = wdLastOkAt !== null ? Number((Math.max(0, now - wdLastOkAt) / MINUTE_MS).toFixed(1)) : null;
  if (!cronWatchdogInfo || wdLastOkAt === null) {
    if (cronWatchdogInfo?.status === "failed") {
      escalateCloudCrons("red", `5 分钟云端巡检执行失败：${cronWatchdogInfo.lastError || "未知错误"}`);
    } else if (isProdStage) {
      escalateCloudCrons("red", "缺少 5 分钟云端巡检成功信号（cronJob_fiveMinuteWatchdog 未上报）");
    }
  } else if (cronWatchdogInfo.status === "failed") {
    escalateCloudCrons("red", `5 分钟云端巡检最近一次失败：${cronWatchdogInfo.lastError || "未知错误"}`);
  } else if (now - wdLastOkAt > FIVE_MINUTE_WATCHDOG_STALE_MS) {
    escalateCloudCrons("red", `5 分钟云端巡检已失联 ${wdAgeMin} 分钟（超 20 分钟阈值）`);
  }
  const dispatchWindow = resolveDispatchWindow(dispCfg) ?? { start: DEFAULT_SETTINGS_VALUES.dispatch.dispatchStart, end: DEFAULT_SETTINGS_VALUES.dispatch.dispatchEnd };
  const inDispatchWindow = isWithinDispatchWindowCst(now, dispatchWindow.start, dispatchWindow.end);
  const dtLastOkAt = cronDispatchInfo?.lastSucceededAt ?? null;
  const dtAgeMin = dtLastOkAt !== null ? Number((Math.max(0, now - dtLastOkAt) / MINUTE_MS).toFixed(1)) : null;
  if (!cronDispatchInfo || dtLastOkAt === null) {
    if (cronDispatchInfo?.status === "failed") {
      const failCount = Math.max(cronDispatchInfo.attempts, cronDispatchInfo.consecutiveFailures);
      escalateCloudCrons(failCount >= 3 ? "red" : "yellow", `整点派单定时任务失败（连续第 ${failCount} 次）：${cronDispatchInfo.lastError || "未知错误"}`);
    } else if (isProdStage) {
      escalateCloudCrons("red", "缺少整点派单定时任务成功信号（cronJob_dispatchTick 未上报）");
    }
  } else {
    const dtFailed = cronDispatchInfo.status === "failed";
    const dtStaleRunning = cronDispatchInfo.status === "running" && cronDispatchInfo.startedAt !== null && now - cronDispatchInfo.startedAt > 10 * MINUTE_MS;
    if (dtFailed) {
      const failCount = Math.max(cronDispatchInfo.attempts, cronDispatchInfo.consecutiveFailures);
      escalateCloudCrons(failCount >= 3 ? "red" : "yellow", `整点派单定时任务失败（连续第 ${failCount} 次）：${cronDispatchInfo.lastError || "未知错误"}`);
    } else if (dtStaleRunning) {
      escalateCloudCrons("yellow", "整点派单定时任务执行超时卡滞（已运行超过 10 分钟）");
    }
    const dtStaleThreshold = inDispatchWindow ? DISPATCH_TICK_STALE_MS : DISPATCH_TICK_OFFHOURS_STALE_MS;
    const effectiveDtLastOk = inDispatchWindow ? Math.max(dtLastOkAt, computeTodayDispatchWindowStartUtcMs(now, dispatchWindow.start)) : dtLastOkAt;
    if (now - effectiveDtLastOk > dtStaleThreshold) {
      escalateCloudCrons("red", `整点派单定时任务已超过 ${Number((Math.max(0, now - effectiveDtLastOk) / MINUTE_MS).toFixed(1))} 分钟未成功`);
    }
  }
  const cloudCrons: HealthCheckItem = {
    status: cloudCronsStatus,
    summary: cronIssues.length > 0 ? cronIssues[0]! : "云端定时任务心跳与执行均正常",
    metrics: {
      inDispatchWindow,
      issues: cronIssues,
      fiveMinuteWatchdog: {
        status: cronWatchdogInfo?.status ?? "missing",
        lastSucceededAt: wdLastOkAt,
        ageMin: wdAgeMin,
        lastError: cronWatchdogInfo?.lastError ?? null,
      },
      dispatchTick: {
        status: cronDispatchInfo?.status ?? "missing",
        lastSucceededAt: dtLastOkAt,
        ageMin: dtAgeMin,
        attempts: cronDispatchInfo?.attempts ?? 0,
        lastError: cronDispatchInfo?.lastError ?? null,
      },
      dailySettleAndReconcile: cronSettleInfo ?? null,
      dailyDueAndStockAlert: cronDueInfo ?? null,
      weeklyGovernance: cronWeeklyInfo ?? null,
    },
  };
  const ledgerReconcile: HealthCheckItem = {
    status: ledgerStatus,
    summary: ledgerSummary,
    metrics: ledgerMetrics,
  };
  const dlqCount = openDlq.length;
  const deadLetters: HealthCheckItem = { status: dlqCount >= 10 ? "red" : dlqCount > 0 ? "yellow" : "green", summary: dlqCount === 0 ? "外部调用死信队列为空" : `存在 ${dlqCount} 条待处理外部调用死信`, metrics: { openCount: dlqCount } };
  const openSettlementBatches = await db.findWhere<SettlementBatchDoc>(
    COLLECTIONS.SETTLEMENT_BATCHES,
    { status: { $in: OPEN_SETTLEMENT_BATCH_STATUSES } },
    undefined,
    { limit: 50 },
  );
  const overdueManualHoldIds = manualHoldPkgs.filter((p) => checkManualHoldOverdue(p, now).overdue).map((p) => p._id);
  const overdueNeedsAdminIds = needsAdminReviews.filter((r) => isNeedsAdminReviewOverdue(r, now)).map((r) => r._id);
  const staleSettlementBatchIds = openSettlementBatches.filter((b) => isSettlementBatchOverdue(b, now)).map((b) => b._id);
  const manualHoldCount = manualHoldPkgs.length, needsAdminCount = needsAdminReviews.length, staleSettlementBatchCount = staleSettlementBatchIds.length;
  const overdueCount = overdueManualHoldIds.length + overdueNeedsAdminIds.length + staleSettlementBatchCount;
  const backlogTotal = manualHoldCount + needsAdminCount + staleSettlementBatchCount;
  const manualBacklog: HealthCheckItem = {
    status: backlogTotal >= 20 ? "red" : (backlogTotal >= 5 || overdueCount > 0) ? "yellow" : "green",
    summary: backlogTotal === 0
      ? "人工介入积压为 0"
      : overdueCount > 0
        ? `人工待处理 ${backlogTotal} 项，其中 ${overdueCount} 项已超时/临期（滞留单 ${manualHoldCount} / 复审 ${needsAdminCount}${staleSettlementBatchCount > 0 ? ` / 滞留结款批次 ${staleSettlementBatchCount}` : ""}）`
        : `人工待处理 ${backlogTotal} 项（滞留单 ${manualHoldCount} / 复审 ${needsAdminCount}）`,
    metrics: {
      manualHoldCount,
      needsAdminCount,
      staleSettlementBatchCount,
      staleSettlementBatchIds,
      overdueManualHoldCount: overdueManualHoldIds.length,
      overdueNeedsAdminCount: overdueNeedsAdminIds.length,
      overdueCount,
      total: backlogTotal,
    },
  };
  const snapAt = typeof analyticsDoc?.value?.computedAt === "number" ? analyticsDoc.value.computedAt : null, snapAgeHours = snapAt !== null ? Number(((now - snapAt) / HOUR_MS).toFixed(1)) : null;
  const analyticsFreshness: HealthCheckItem = {
    status: snapAgeHours !== null && snapAgeHours > 24 ? "yellow" : "green",
    summary: snapAt === null ? "看板快照按需首次生成" : snapAgeHours! > 24 ? `经营快照已过时 ${snapAgeHours} 小时` : "经营快照在新鲜窗口内",
    metrics: { computedAt: snapAt, ageHours: snapAgeHours, sampledPackages: typeof analyticsDoc?.value?.sampledPackages === "number" ? analyticsDoc.value.sampledPackages : 0 },
  };
  const maxSlotsUsed = Math.max(d1Used, d2Used);
  const doudianSlots: HealthCheckItem = { status: maxSlotsUsed >= 495 ? "red" : maxSlotsUsed >= 450 ? "yellow" : "green", summary: `抖店地址库槽位 D1=${d1Used}/500 · D2=${d2Used}/500`, metrics: { d1Used, d2Used, limit: 500 } };
  const warnFen = Number(finCfg.monthlyRevenueTaxAlertFen ?? DEFAULT_SETTINGS_VALUES.finance.monthlyRevenueTaxAlertFen);
  const brakeFen = Number(finCfg.taxBrakeFen ?? DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen);
  const ceilingFen = Number(finCfg.solePropMonthlyCeilingFen ?? DEFAULT_SETTINGS_VALUES.finance.solePropMonthlyCeilingFen);
  const isLtdDefaultExempt = finCfg.legalEntityId === "ltd" && (finCfg.taxBrakeFen === undefined || finCfg.taxBrakeFen === DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen);
  const salesFen = opts.currentMonthSalesFen;
  const taxStatus: HealthSeverity = isLtdDefaultExempt ? "green" : salesFen >= brakeFen ? "red" : salesFen >= warnFen ? "yellow" : "green";
  const taxHeadroom: HealthCheckItem = {
    status: taxStatus,
    summary: isLtdDefaultExempt
      ? `有限公司主体不适用个体户免税刹车线（本月 ${Math.round(salesFen / 100)} 元）`
      : taxStatus === "red"
        ? `本月营收已触达刹车线（${Math.round(salesFen / 100)} 元）`
        : taxStatus === "yellow"
          ? `本月营收接近预警线（${Math.round(salesFen / 100)} 元）`
          : `免税额度充裕（本月 ${Math.round(salesFen / 100)} 元）`,
    metrics: { currentMonthSalesFen: salesFen, warnFen, brakeFen, ceilingFen, remainingToBrakeFen: Math.max(0, brakeFen - salesFen), exemptLtd: isLtdDefaultExempt },
  };
  const hb = (workstationHbDoc?.value && typeof workstationHbDoc.value === "object" && !Array.isArray(workstationHbDoc.value)
    ? workstationHbDoc.value
    : workstationHbDoc ?? {}) as Record<string, unknown>;
  const activeDeviceSessions = deviceSessionDocs.filter((d) => isActiveAdminDeviceSession(d, now));
  const expectHeartbeat = opts.envStage === "prod" || activeDeviceSessions.length > 0 || Boolean(workstationHbDoc && hb.autopilotEnabled === true);
  let workstationHeartbeat: HealthCheckItem;
  if (!workstationHbDoc || typeof hb.lastHeartbeatAt !== "number") {
    if (!expectHeartbeat) {
      workstationHeartbeat = {
        status: "green",
        summary: "尚未接入自动发件工作站心跳",
        metrics: { state: "never_seen", lastHeartbeatAt: null, ageMin: null },
      };
    } else {
      let firstExpectedAt: number | undefined;
      for (const sess of activeDeviceSessions) {
        const cAt = readDeviceSessionCreatedAt(sess);
        if (cAt !== undefined && (firstExpectedAt === undefined || cAt < firstExpectedAt)) firstExpectedAt = cAt;
      }
      if (firstExpectedAt === undefined && typeof hb.neverSeenSinceAt === "number" && Number.isFinite(hb.neverSeenSinceAt)) {
        firstExpectedAt = hb.neverSeenSinceAt;
      }
      if (firstExpectedAt !== undefined && now - firstExpectedAt > WORKSTATION_HEARTBEAT_STALE_MS) {
        const ageMin = Number((Math.max(0, now - firstExpectedAt) / 60_000).toFixed(1));
        workstationHeartbeat = {
          status: "red",
          summary: "自动发件工作站首次部署超时未上报心跳",
          metrics: { state: "never_seen_stale", lastHeartbeatAt: null, ageMin, firstExpectedAt },
        };
      } else {
        workstationHeartbeat = {
          status: "yellow",
          summary: "尚未收到自动发件工作站首次心跳",
          metrics: { state: "never_seen", lastHeartbeatAt: null, ageMin: null, ...(firstExpectedAt !== undefined ? { firstExpectedAt } : {}) },
        };
      }
    }
  } else {
    const lastHeartbeatAt = hb.lastHeartbeatAt;
    const ageMs = Math.max(0, now - lastHeartbeatAt);
    const ageMin = Number((ageMs / 60_000).toFixed(1));
    const shopId = typeof hb.shopId === "string" && hb.shopId.trim() ? hb.shopId.trim() : "D1";
    const phase = typeof hb.phase === "string" && hb.phase.trim() ? hb.phase.trim() : "idle";
    const autopilotEnabled = hb.autopilotEnabled === true;
    const running = hb.running === true;
    const riskPaused = hb.riskPaused === true;
    const riskReason = typeof hb.riskReason === "string" ? hb.riskReason.trim() : "";
    const riskPausedAt = typeof hb.riskPausedAt === "number" ? hb.riskPausedAt : undefined;
    const criticalHaltReason = typeof hb.criticalHaltReason === "string" ? hb.criticalHaltReason.trim() : "";
    const criticalHaltAt = typeof hb.criticalHaltAt === "number" ? hb.criticalHaltAt : undefined;
    const hasAlertWebhook = hb.hasAlertWebhook === true;
    const autopilotDisabledSinceAt = typeof hb.autopilotDisabledSinceAt === "number" && Number.isFinite(hb.autopilotDisabledSinceAt)
      ? hb.autopilotDisabledSinceAt
      : lastHeartbeatAt;
    const disabledMs = !autopilotEnabled ? Math.max(0, now - autopilotDisabledSinceAt) : 0;
    if (criticalHaltReason) {
      workstationHeartbeat = {
        status: "red",
        summary: `自动发件工作站已紧急停机（${criticalHaltReason}）`,
        metrics: { state: "critical_halt", lastHeartbeatAt, ageMin, shopId, phase, autopilotEnabled, running, riskPaused, riskReason, ...(riskPausedAt !== undefined ? { riskPausedAt } : {}), criticalHaltReason, ...(criticalHaltAt !== undefined ? { criticalHaltAt } : {}), hasAlertWebhook },
      };
    } else if (autopilotEnabled && ageMs > WORKSTATION_HEARTBEAT_STALE_MS) {
      workstationHeartbeat = {
        status: "red",
        summary: `自动发件工作站已失联 ${ageMin} 分钟（超 30 分钟阈值）`,
        metrics: { state: "stale", lastHeartbeatAt, ageMin, shopId, phase, autopilotEnabled: true, running, riskPaused, riskReason, ...(riskPausedAt !== undefined ? { riskPausedAt } : {}), hasAlertWebhook },
      };
    } else if (!autopilotEnabled && isProdStage && ageMs > WORKSTATION_PROD_STANDBY_MAX_MS) {
      workstationHeartbeat = {
        status: "red",
        summary: `生产环境自动发件工作站已停用且失联 ${ageMin} 分钟（超 2 小时阈值）`,
        metrics: { state: "stale_standby", lastHeartbeatAt, ageMin, shopId, phase, autopilotEnabled: false, autopilotDisabledSinceAt, running, riskPaused, riskReason, ...(riskPausedAt !== undefined ? { riskPausedAt } : {}), hasAlertWebhook },
      };
    } else if (!autopilotEnabled && isProdStage && disabledMs > WORKSTATION_PROD_STANDBY_MAX_MS) {
      const disabledMin = Number((disabledMs / 60_000).toFixed(1));
      workstationHeartbeat = {
        status: "yellow",
        summary: `生产环境自动发件工作站已停用 ${disabledMin} 分钟（超 2 小时阈值）`,
        metrics: { state: "autopilot_disabled_prolonged", lastHeartbeatAt, ageMin, disabledMin, shopId, phase, autopilotEnabled: false, autopilotDisabledSinceAt, running, riskPaused, riskReason, ...(riskPausedAt !== undefined ? { riskPausedAt } : {}), hasAlertWebhook },
      };
    } else if (riskPaused) {
      workstationHeartbeat = {
        status: "yellow",
        summary: `自动发件工作站处于风控熔断暂停态（${riskReason || "待处理"}）`,
        metrics: { state: "risk_paused", lastHeartbeatAt, ageMin, shopId, phase, autopilotEnabled, running, riskPaused: true, riskReason, ...(riskPausedAt !== undefined ? { riskPausedAt } : {}), hasAlertWebhook },
      };
    } else {
      workstationHeartbeat = {
        status: "green",
        summary: autopilotEnabled ? `自动发件工作站在线（${ageMin} 分钟前心跳）` : `自动发件工作站待命（${ageMin} 分钟前心跳）`,
        metrics: { state: "online", lastHeartbeatAt, ageMin, shopId, phase, autopilotEnabled, running, riskPaused: false, riskReason, hasAlertWebhook },
      };
    }
  }
  const checks = { ledgerReconcile, cloudCrons, deadLetters, manualBacklog, analyticsFreshness, doudianSlots, taxHeadroom, workstationHeartbeat };
  const status = Object.values(checks).map((c) => c.status).reduce<HealthSeverity>((w, s) => (SEVERITY_RANK[s] > SEVERITY_RANK[w] ? s : w), "green");
  return { healthy: status !== "red", status, checkedAt: now, checks };
}
import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, ERROR_CODES, HOUR_MS, MINUTE_MS, OPEN_SETTLEMENT_BATCH_STATUSES,
  asNotificationId, asOrderId, asPackageId, asRefundId, asShipmentId,
  checkManualHoldOverdue, classifyGatewayError, isNeedsAdminReviewOverdue, isSettlementBatchOverdue,
  type EnvStage, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc, type RefundDoc,
  type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import {
  ADMIN_DEVICE_SESSION_KIND, ADMIN_DEVICE_SESSION_PREFIX, DEFAULT_SETTINGS_VALUES,
  computeTodayDispatchWindowStartUtcMs, getTypedConfig, isWithinDispatchWindowCst, resolveDispatchWindow,
} from "./config.ts";
export {
  DEFAULT_OUTBOUND_BLAST_RULES, consumeOutboundBlastBudget, outboundBlastDocId, runWithOutboundBlastChecked,
  type OutboundBlastChannel, type OutboundBlastEvent, type OutboundBlastLimitRule,
} from "./config.ts";
import { countOccupiedDoudianShopSlots } from "./doudian.ts";
import type { DbAdapter, DbReadWrite } from "./db.ts";

export type CircuitState = "closed" | "open" | "half_open";
export interface CircuitBreakerOptions { name: string; failureThreshold?: number; cooldownMs?: number; now?: () => number; shouldCountFailure?: (err: unknown) => boolean }
export interface CircuitBreakerSnapshot { name: string; state: CircuitState; consecutiveFailures: number; openedAt: number | null; remainingCooldownMs: number }
const NON_TRIP_CIRCUIT_ERROR_CODES: ReadonlySet<string> = new Set([ERROR_CODES.VALIDATION_ERROR, ERROR_CODES.INVALID_AMOUNT, ERROR_CODES.FORBIDDEN, ERROR_CODES.NOT_FOUND, "UNAUTHORIZED"]);
export function defaultShouldCountCircuitFailure(err: unknown): boolean {
  const rec = err && typeof err === "object" ? (err as { code?: unknown; details?: Record<string, unknown> }) : undefined;
  if (typeof rec?.code === "string" && NON_TRIP_CIRCUIT_ERROR_CODES.has(rec.code)) return false;
  const details = rec?.details;
  const httpStatus = typeof details?.httpStatus === "number" ? details.httpStatus : typeof details?.status === "number" ? details.status : (typeof details?.statusCode === "number" ? details.statusCode : undefined);
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500 && httpStatus !== 401 && httpStatus !== 408 && httpStatus !== 429) return false;
  if (details?.provider === "kuaidi100" && details.returnCode !== undefined) return classifyGatewayError(err) === "unknown";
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
export const DLQ_INVARIANT_QUARANTINE_SCENE = "dlq_invariant_quarantine";
export type DeadLetterScene = typeof DLQ_SCENE | typeof DLQ_INVARIANT_QUARANTINE_SCENE;
export const isDeadLetterScene = (scene: unknown): scene is DeadLetterScene =>
  scene === DLQ_SCENE || scene === DLQ_INVARIANT_QUARANTINE_SCENE;
export const DLQ_RESOLVE_CLAIM_LEASE_MS = 2 * MINUTE_MS;
export interface DeadLetterRecord {
  id: string; scene?: DeadLetterScene; service: string; operation: string; targetId?: string; errorMessage: string; retryCount: number;
  status: "open" | "resolved"; payload?: Record<string, unknown>; createdAt: number; updatedAt: number;
  resolvedBy?: string; resolvedAt?: number; resolutionNote?: string;
}
export function isDeadLetterReplayClaimActive(payload: Record<string, unknown> | undefined, now: number): boolean {
  const claimedAt = typeof payload?.resolveClaimedAt === "number" && Number.isFinite(payload.resolveClaimedAt) ? payload.resolveClaimedAt : 0;
  return claimedAt > 0 && now - claimedAt < DLQ_RESOLVE_CLAIM_LEASE_MS;
}
function stripDlqPayloadKeys(payload: Record<string, unknown> | undefined, keys: readonly string[]): Record<string, unknown> {
  const next = { ...(payload ?? {}) };
  for (const k of keys) delete next[k];
  return next;
}
const DLQ_CLAIM_KEYS = ["resolveClaimToken", "resolveClaimedAt", "resolveClaimedBy"] as const;
const DLQ_REOPEN_CLEAR_KEYS = [...DLQ_CLAIM_KEYS, "resolvedBy", "resolvedAt", "resolutionNote", "resolutionMode", "alertedAt", "alertClaimedAt", "smsEscalatedAt"] as const;
const dlqRetryCountOf = (pl: Record<string, unknown> | undefined) => (typeof pl?.retryCount === "number" ? pl.retryCount : 1);
const buildResolvedDlqDoc = (
  cur: NotificationDoc,
  p: { resolvedBy: string; now: number; resolutionNote?: string; mode: DeadLetterResolveOutcome["mode"] },
): NotificationDoc => ({
  ...cur,
  status: "sent",
  payload: {
    ...stripDlqPayloadKeys(cur.payload, DLQ_CLAIM_KEYS),
    resolvedBy: p.resolvedBy,
    resolvedAt: p.now,
    ...(p.resolutionNote ? { resolutionNote: p.resolutionNote } : {}),
    resolutionMode: p.mode,
  },
  updatedAt: Math.max(cur.updatedAt, p.now),
});
function sanitizeIdPart(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean.length <= 32 ? clean : `${clean.slice(0, 23)}_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}
export async function recordDeadLetter(db: DbReadWrite, p: {
  id?: string; scene?: DeadLetterScene; service: string; operation: string; targetId?: string; errorMessage: string; payload?: Record<string, unknown>; nowUtcMs?: number;
}): Promise<{ id: string; retryCount: number; created: boolean }> {
  const now = p.nowUtcMs ?? Date.now();
  const targetScene: DeadLetterScene = p.scene === DLQ_INVARIANT_QUARANTINE_SCENE ? DLQ_INVARIANT_QUARANTINE_SCENE : DLQ_SCENE;
  const prefix = targetScene === DLQ_INVARIANT_QUARANTINE_SCENE ? "dlq_iq" : "dlq";
  const id = asNotificationId(p.id?.trim() || (p.targetId ? `${prefix}_${sanitizeIdPart(p.service)}_${sanitizeIdPart(p.operation)}_${sanitizeIdPart(p.targetId)}` : `${prefix}_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`));
  const writeEntry = async (store: DbReadWrite) => {
    const existing = await store.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, id);
    const basePayload = { service: p.service, operation: p.operation, ...(p.targetId ? { targetId: p.targetId } : {}), errorMessage: p.errorMessage.slice(0, 500), ...(p.payload ? { meta: p.payload } : {}) };
    if (existing && isDeadLetterScene(existing.scene)) {
      const retryCount = dlqRetryCountOf(existing.payload) + 1;
      const prevPayload = existing.status === "queued" ? { ...(existing.payload ?? {}) } : stripDlqPayloadKeys(existing.payload, DLQ_REOPEN_CLEAR_KEYS);
      await store.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { ...existing, scene: targetScene, status: "queued", payload: { ...prevPayload, ...basePayload, retryCount }, updatedAt: now });
      return { id, retryCount, created: false };
    }
    await store.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: id, userId: "usr_admin", channel: "system_alert", scene: targetScene, status: "queued", payload: { ...basePayload, retryCount: 1 }, createdAt: now, updatedAt: now });
    return { id, retryCount: 1, created: true };
  };
  return typeof db.transaction === "function" ? db.transaction(writeEntry) : writeEntry(db);
}
export function recordInvariantQuarantineDeadLetter(
  db: DbReadWrite,
  p: { service: string; operation: string; targetId: string; errorMessage: string; payload?: Record<string, unknown>; nowUtcMs?: number },
): Promise<{ id: string; retryCount: number; created: boolean }> {
  return recordDeadLetter(db, { ...p, scene: DLQ_INVARIANT_QUARANTINE_SCENE });
}
function toDeadLetterRecord(doc: NotificationDoc): DeadLetterRecord {
  const pl = (doc.payload ?? {}) as Record<string, unknown>;
  return {
    id: doc._id, ...(isDeadLetterScene(doc.scene) ? { scene: doc.scene } : {}),
    service: typeof pl.service === "string" ? pl.service : "unknown", operation: typeof pl.operation === "string" ? pl.operation : "unknown",
    ...(typeof pl.targetId === "string" ? { targetId: pl.targetId } : {}), errorMessage: typeof pl.errorMessage === "string" ? pl.errorMessage : "",
    retryCount: dlqRetryCountOf(pl), status: doc.status === "queued" ? "open" : "resolved",
    ...(pl.meta && typeof pl.meta === "object" ? { payload: pl.meta as Record<string, unknown> } : {}), createdAt: doc.createdAt, updatedAt: doc.updatedAt,
    ...(typeof pl.resolvedBy === "string" ? { resolvedBy: pl.resolvedBy } : {}), ...(typeof pl.resolvedAt === "number" ? { resolvedAt: pl.resolvedAt } : {}),
    ...(typeof pl.resolutionNote === "string" ? { resolutionNote: pl.resolutionNote } : {}),
  };
}
export async function listOpenDeadLetters(db: DbAdapter, limit = 50): Promise<DeadLetterRecord[]> {
  const cap = Math.max(1, Math.min(200, Math.floor(limit)));
  const [extDocs, iqDocs] = await Promise.all([
    db.findWhere<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { channel: "system_alert", scene: DLQ_SCENE, status: "queued" }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: cap }),
    db.findWhere<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { channel: "system_alert", scene: DLQ_INVARIANT_QUARANTINE_SCENE, status: "queued" }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: cap }),
  ]);
  return [...extDocs, ...iqDocs].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, cap).map(toDeadLetterRecord);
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
  const stateErr = (msg: string, details: Record<string, unknown>) => new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, msg, details);
  if (record.service === "wxpay" && (record.operation === "refund_webhook_resolve" || record.operation === "reconcile_stuck_refund") && targetId) {
    const refDoc = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(targetId));
    if (refDoc && refDoc.status !== "succeeded" && refDoc.status !== "rejected") {
      throw stateErr(`退款单 ${refDoc._id} 当前状态为 ${refDoc.status}，尚未终态闭环，请先完成退款核销后再关闭死信`, { refundId: refDoc._id, refundStatus: refDoc.status });
    }
    return { mode: "verified_terminal", detail: refDoc ? `退款单 ${refDoc._id} 已处终态 (${refDoc.status})` : "关联退款单不存在，按终态归档" };
  }
  if (record.service === "wxpay" && record.operation === "sweep_expired_unpaid_heal" && targetId) {
    const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(targetId));
    if (ord && ord.status !== "paid" && ord.status !== "fulfilled" && ord.status !== "refunded") {
      throw stateErr(`订单 ${ord._id} 当前状态为 ${ord.status}，尚未完成补单闭环，禁止直接关闭死信`, { orderId: ord._id, orderStatus: ord.status });
    }
    return { mode: "verified_terminal", detail: ord ? `订单 ${ord._id} 已处有效终态 (${ord.status})` : "关联订单不存在，按终态归档" };
  }
  if (record.service === "kuaidi100" && (record.operation === "sweep_schedule_mp_pickup" || record.operation === "schedulePickup") && targetId) {
    const [pkg, ship] = await Promise.all([
      db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(targetId)),
      db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, asShipmentId(`ship_${targetId}`)),
    ]);
    if (pkg && pkg.status === "ready_to_ship" && ship && ship.status === "ready_to_ship" && !ship.kuaidi100TaskId) {
      throw stateErr(`包裹 ${pkg._id} 仍处于待约件状态且无取件任务，请先完成约件或转人工挂起后再关闭死信`, { packageId: pkg._id });
    }
    return { mode: "verified_terminal", detail: pkg ? `包裹 ${pkg._id} 已流转至 ${pkg.status}` : "目标包裹不存在，按终态归档" };
  }
  return { mode: "verified_terminal", detail: "已核验死信无活跃阻塞记录" };
}
export async function settleVerifiedDeadLetter(
  db: DbAdapter,
  p: { id: string; resolvedBy: string; detail: string; nowUtcMs?: number },
): Promise<boolean> {
  const now = p.nowUtcMs ?? Date.now(), resolutionNote = `[verified_terminal] ${p.detail}`.slice(0, 500);
  return (await db.atomicUpdate<NotificationDoc>(
    COLLECTIONS.NOTIFICATIONS,
    asNotificationId(p.id),
    (cur) => isDeadLetterScene(cur.scene) && cur.status === "queued",
    (cur) => buildResolvedDlqDoc(cur, { resolvedBy: p.resolvedBy, now, resolutionNote, mode: "verified_terminal" }),
  )).updated;
}
export async function resolveDeadLetter(
  db: DbAdapter,
  p: { id: string; resolvedBy: string; note?: string; nowUtcMs?: number; onResolve: (record: DeadLetterRecord) => Promise<DeadLetterResolveOutcome> },
): Promise<DeadLetterRecord> {
  const now = p.nowUtcMs ?? Date.now(), docId = asNotificationId(p.id);
  const claimToken = `${now}_${crypto.randomBytes(6).toString("hex")}`;
  const casConflict = (msg: string) => new AppError(ERROR_CODES.CAS_CONFLICT, msg, { dlqId: p.id });
  const claim = await db.atomicUpdate<NotificationDoc>(
    COLLECTIONS.NOTIFICATIONS,
    docId,
    (cur) => isDeadLetterScene(cur.scene) && cur.status === "queued" && !isDeadLetterReplayClaimActive(cur.payload, now),
    (cur) => ({ ...cur, payload: { ...(cur.payload ?? {}), resolveClaimToken: claimToken, resolveClaimedAt: now, resolveClaimedBy: p.resolvedBy }, updatedAt: Math.max(cur.updatedAt, now) }),
  );
  if (!claim.updated || !claim.doc) {
    if (!claim.doc || !isDeadLetterScene(claim.doc.scene)) throw new AppError(ERROR_CODES.NOT_FOUND, `死信记录不存在：${p.id}`);
    if (claim.doc.status !== "queued") return toDeadLetterRecord(claim.doc);
    throw casConflict(`死信 ${p.id} 正在重放处理中，请稍后刷新核对`);
  }
  const claimedRetryCount = dlqRetryCountOf(claim.doc.payload);
  const ownClaimGuard = (cur: NotificationDoc) => isDeadLetterScene(cur.scene) && cur.status === "queued" && cur.payload?.resolveClaimToken === claimToken;
  const releaseOwnClaim = async () => {
    const logRel = (action: string, extra?: Record<string, unknown>) =>
      console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action, dlqId: p.id, ...extra }));
    try {
      const rel = await db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, docId, ownClaimGuard, (cur) => ({ ...cur, payload: stripDlqPayloadKeys(cur.payload, DLQ_CLAIM_KEYS), updatedAt: Math.max(cur.updatedAt, now) }));
      if (!rel.updated) logRel("resolveDeadLetter.releaseClaimMissed");
    } catch (relErr: unknown) {
      logRel("resolveDeadLetter.releaseClaimFailed", { message: relErr instanceof Error ? relErr.message : String(relErr) });
    }
  };
  let outcome: DeadLetterResolveOutcome;
  try {
    outcome = await p.onResolve(toDeadLetterRecord(claim.doc));
  } catch (err: unknown) {
    await releaseOwnClaim();
    throw err;
  }
  const noteParts = [`[${outcome.mode}] ${outcome.detail}`, p.note?.trim() ?? ""].filter(Boolean);
  const resolutionNote = noteParts.length > 0 ? noteParts.join(" · ").slice(0, 500) : undefined;
  const commit = await db.atomicUpdate<NotificationDoc>(
    COLLECTIONS.NOTIFICATIONS,
    docId,
    (cur) => ownClaimGuard(cur) && dlqRetryCountOf(cur.payload) === claimedRetryCount,
    (cur) => buildResolvedDlqDoc(cur, { resolvedBy: p.resolvedBy, now, resolutionNote, mode: outcome.mode }),
  );
  if (commit.updated && commit.doc) return toDeadLetterRecord(commit.doc);
  if (commit.doc && ownClaimGuard(commit.doc)) await releaseOwnClaim();
  throw casConflict(`死信 ${p.id} 状态已并发变更，请刷新核对`);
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
const asPlainObj = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const readSessionValueRecord = (doc: SystemConfigDoc): Record<string, unknown> => asPlainObj(doc.value) ?? {};
const SESSION_STR_FIELDS = ["sub", "tokenHash", "prevTokenHash", "passcodeFingerprint", "deviceLabel", "tokenPreview"] as const;
const SESSION_NUM_FIELDS = ["prevTokenGraceUntil", "createdAt", "lastRefreshedAt"] as const;
export function parseAdminDeviceSessionDoc(doc: SystemConfigDoc): ParsedAdminDeviceSession {
  const raw = doc as unknown as Record<string, unknown>;
  const valObj = asPlainObj(doc.value), hasStructuredValue = valObj !== null, val = valObj ?? {};
  const pick = (k: string) => (val[k] !== undefined ? val[k] : raw[k]);
  const rawExp = pick("expiresAt");
  const expiresAt = typeof rawExp === "number" && Number.isFinite(rawExp) ? rawExp : undefined;
  const hasInvalidExpiresAt = rawExp !== undefined && expiresAt === undefined;
  const revokedFlag = val.revoked === true || raw.revoked === true || Boolean(val.revokedAt) || Boolean(raw.revokedAt);
  const revoked = revokedFlag ? true : (typeof val.revoked === "boolean" ? val.revoked : (typeof raw.revoked === "boolean" ? raw.revoked : undefined));
  const devType = pick("deviceType");
  const out: ParsedAdminDeviceSession = {
    hasInvalidExpiresAt,
    hasStructuredValue,
    hasLegacyAuthFields: expiresAt !== undefined || raw.revoked !== undefined || raw.revokedAt !== undefined,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(revoked !== undefined ? { revoked } : {}),
    ...(devType === "chrome_ext" || devType === "win11_helper" ? { deviceType: devType } : {}),
  };
  for (const k of SESSION_STR_FIELDS) { const v = pick(k); if (typeof v === "string") out[k] = v; }
  for (const k of SESSION_NUM_FIELDS) { const v = pick(k); if (typeof v === "number" && Number.isFinite(v)) out[k] = v; }
  return out;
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
  const ageMins = (ms: number) => Number((Math.max(0, ms) / MINUTE_MS).toFixed(1));
  const [
    reconcileDoc, analyticsDoc, openDlq, manualHoldPkgs, needsAdminReviews, finCfg, dispCfg, d1Used, d2Used, workstationHbDoc,
    deviceSessionDocs, cronSettleDoc, cronDueDoc, cronWeeklyDoc, cronDispatchDoc, cronWatchdogDoc, openSettlementBatches,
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
    db.findWhere<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, { status: { $in: OPEN_SETTLEMENT_BATCH_STATUSES } }, undefined, { limit: 50 }),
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
    const v = asPlainObj(doc.value) ?? (doc as unknown as Record<string, unknown>);
    const s = (k: string) => (typeof v[k] === "string" ? v[k] : null), n = (k: string) => (typeof v[k] === "number" ? v[k] : null);
    return {
      status: s("status") ?? "unknown", periodKey: s("periodKey"), attempts: n("attempts") ?? 0, consecutiveFailures: n("consecutiveFailures") ?? 0,
      startedAt: n("startedAt"), lastSucceededPeriodKey: s("lastSucceededPeriodKey"),
      lastSucceededAt: typeof v.lastSucceededAt === "number" && Number.isFinite(v.lastSucceededAt) ? v.lastSucceededAt : null, lastError: s("lastError"),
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
  const wdLastOkAt = cronWatchdogInfo?.lastSucceededAt ?? null, wdAgeMin = wdLastOkAt !== null ? ageMins(now - wdLastOkAt) : null;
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
  const dtLastOkAt = cronDispatchInfo?.lastSucceededAt ?? null, dtAgeMin = dtLastOkAt !== null ? ageMins(now - dtLastOkAt) : null;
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
      escalateCloudCrons("red", `整点派单定时任务已超过 ${ageMins(now - effectiveDtLastOk)} 分钟未成功`);
    }
  }
  const cloudCrons: HealthCheckItem = {
    status: cloudCronsStatus,
    summary: cronIssues.length > 0 ? cronIssues[0]! : "云端定时任务心跳与执行均正常",
    metrics: {
      inDispatchWindow, issues: cronIssues,
      fiveMinuteWatchdog: { status: cronWatchdogInfo?.status ?? "missing", lastSucceededAt: wdLastOkAt, ageMin: wdAgeMin, lastError: cronWatchdogInfo?.lastError ?? null },
      dispatchTick: { status: cronDispatchInfo?.status ?? "missing", lastSucceededAt: dtLastOkAt, ageMin: dtAgeMin, attempts: cronDispatchInfo?.attempts ?? 0, lastError: cronDispatchInfo?.lastError ?? null },
      dailySettleAndReconcile: cronSettleInfo ?? null, dailyDueAndStockAlert: cronDueInfo ?? null, weeklyGovernance: cronWeeklyInfo ?? null,
    },
  };
  const ledgerReconcile: HealthCheckItem = { status: ledgerStatus, summary: ledgerSummary, metrics: ledgerMetrics };
  const dlqCount = openDlq.length;
  const quarantineOpenCount = openDlq.filter((d) => d.scene === DLQ_INVARIANT_QUARANTINE_SCENE).length;
  const deadLetters: HealthCheckItem = {
    status: dlqCount >= 10 ? "red" : dlqCount > 0 ? "yellow" : "green",
    summary: dlqCount === 0
      ? "外部调用死信队列为空"
      : quarantineOpenCount > 0
        ? `存在 ${dlqCount} 条待处理死信（其中守恒隔离 ${quarantineOpenCount} 条）`
        : `存在 ${dlqCount} 条待处理外部调用死信`,
    metrics: { openCount: dlqCount, quarantineOpenCount },
  };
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
    metrics: { manualHoldCount, needsAdminCount, staleSettlementBatchCount, staleSettlementBatchIds, overdueManualHoldCount: overdueManualHoldIds.length, overdueNeedsAdminCount: overdueNeedsAdminIds.length, overdueCount, total: backlogTotal },
  };
  const snapAt = typeof analyticsDoc?.value?.computedAt === "number" ? analyticsDoc.value.computedAt : null, snapAgeHours = snapAt !== null ? Number(((now - snapAt) / HOUR_MS).toFixed(1)) : null;
  const analyticsFreshness: HealthCheckItem = {
    status: snapAgeHours !== null && snapAgeHours > 24 ? "yellow" : "green",
    summary: snapAt === null ? "看板快照按需首次生成" : snapAgeHours! > 24 ? `经营快照已过时 ${snapAgeHours} 小时` : "经营快照在新鲜窗口内",
    metrics: { computedAt: snapAt, ageHours: snapAgeHours, sampledPackages: typeof analyticsDoc?.value?.sampledPackages === "number" ? analyticsDoc.value.sampledPackages : 0 },
  };
  const maxSlotsUsed = Math.max(d1Used, d2Used);
  const doudianSlots: HealthCheckItem = { status: maxSlotsUsed >= 495 ? "red" : maxSlotsUsed >= 450 ? "yellow" : "green", summary: `抖店地址库槽位 D1=${d1Used}/500 · D2=${d2Used}/500`, metrics: { d1Used, d2Used, limit: 500 } };
  const finDef = DEFAULT_SETTINGS_VALUES.finance;
  const warnFen = Number(finCfg.monthlyRevenueTaxAlertFen ?? finDef.monthlyRevenueTaxAlertFen);
  const brakeFen = Number(finCfg.taxBrakeFen ?? finDef.taxBrakeFen);
  const ceilingFen = Number(finCfg.solePropMonthlyCeilingFen ?? finDef.solePropMonthlyCeilingFen);
  const isLtdDefaultExempt = finCfg.legalEntityId === "ltd" && (finCfg.taxBrakeFen === undefined || finCfg.taxBrakeFen === finDef.taxBrakeFen);
  const salesFen = opts.currentMonthSalesFen, salesYuan = Math.round(salesFen / 100);
  const taxStatus: HealthSeverity = isLtdDefaultExempt ? "green" : salesFen >= brakeFen ? "red" : salesFen >= warnFen ? "yellow" : "green";
  const taxHeadroom: HealthCheckItem = {
    status: taxStatus,
    summary: isLtdDefaultExempt
      ? `有限公司主体不适用个体户免税刹车线（本月 ${salesYuan} 元）`
      : taxStatus === "red"
        ? `本月营收已触达刹车线（${salesYuan} 元）`
        : taxStatus === "yellow"
          ? `本月营收接近预警线（${salesYuan} 元）`
          : `免税额度充裕（本月 ${salesYuan} 元）`,
    metrics: { currentMonthSalesFen: salesFen, warnFen, brakeFen, ceilingFen, remainingToBrakeFen: Math.max(0, brakeFen - salesFen), exemptLtd: isLtdDefaultExempt },
  };
  const hb = asPlainObj(workstationHbDoc?.value) ?? (workstationHbDoc as unknown as Record<string, unknown> | null) ?? {};
  const activeDeviceSessions = deviceSessionDocs.filter((d) => isActiveAdminDeviceSession(d, now));
  const expectHeartbeat = opts.envStage === "prod" || activeDeviceSessions.length > 0 || Boolean(workstationHbDoc && hb.autopilotEnabled === true);
  let workstationHeartbeat: HealthCheckItem;
  if (!workstationHbDoc || typeof hb.lastHeartbeatAt !== "number") {
    if (!expectHeartbeat) {
      workstationHeartbeat = { status: "green", summary: "尚未接入自动发件工作站心跳", metrics: { state: "never_seen", lastHeartbeatAt: null, ageMin: null } };
    } else {
      let firstExpectedAt: number | undefined;
      for (const sess of activeDeviceSessions) {
        const cAt = readDeviceSessionCreatedAt(sess);
        if (cAt !== undefined && (firstExpectedAt === undefined || cAt < firstExpectedAt)) firstExpectedAt = cAt;
      }
      if (firstExpectedAt === undefined && typeof hb.neverSeenSinceAt === "number" && Number.isFinite(hb.neverSeenSinceAt)) firstExpectedAt = hb.neverSeenSinceAt;
      workstationHeartbeat = firstExpectedAt !== undefined && now - firstExpectedAt > WORKSTATION_HEARTBEAT_STALE_MS
        ? { status: "red", summary: "自动发件工作站首次部署超时未上报心跳", metrics: { state: "never_seen_stale", lastHeartbeatAt: null, ageMin: ageMins(now - firstExpectedAt), firstExpectedAt } }
        : { status: "yellow", summary: "尚未收到自动发件工作站首次心跳", metrics: { state: "never_seen", lastHeartbeatAt: null, ageMin: null, ...(firstExpectedAt !== undefined ? { firstExpectedAt } : {}) } };
    }
  } else {
    const lastHeartbeatAt = hb.lastHeartbeatAt, ageMs = Math.max(0, now - lastHeartbeatAt), ageMin = ageMins(ageMs);
    const hbStr = (k: string, fb = "") => (typeof hb[k] === "string" && hb[k].trim() ? hb[k].trim() : fb);
    const hbNum = (k: string) => (typeof hb[k] === "number" ? hb[k] : undefined);
    const shopId = hbStr("shopId", "D1"), phase = hbStr("phase", "idle"), autopilotEnabled = hb.autopilotEnabled === true, running = hb.running === true;
    const riskPaused = hb.riskPaused === true, riskReason = hbStr("riskReason"), riskPausedAt = hbNum("riskPausedAt");
    const criticalHaltReason = hbStr("criticalHaltReason"), criticalHaltAt = hbNum("criticalHaltAt"), hasAlertWebhook = hb.hasAlertWebhook === true;
    const autopilotDisabledSinceAt = typeof hb.autopilotDisabledSinceAt === "number" && Number.isFinite(hb.autopilotDisabledSinceAt) ? hb.autopilotDisabledSinceAt : lastHeartbeatAt;
    const disabledMs = !autopilotEnabled ? Math.max(0, now - autopilotDisabledSinceAt) : 0;
    const baseHb = { lastHeartbeatAt, ageMin, shopId, phase, autopilotEnabled, running, riskPaused, riskReason, hasAlertWebhook };
    const pausedHb = riskPausedAt !== undefined ? { ...baseHb, riskPausedAt } : baseHb;
    if (criticalHaltReason) {
      workstationHeartbeat = { status: "red", summary: `自动发件工作站已紧急停机（${criticalHaltReason}）`, metrics: { state: "critical_halt", ...pausedHb, criticalHaltReason, ...(criticalHaltAt !== undefined ? { criticalHaltAt } : {}) } };
    } else if (autopilotEnabled && ageMs > WORKSTATION_HEARTBEAT_STALE_MS) {
      workstationHeartbeat = { status: "red", summary: `自动发件工作站已失联 ${ageMin} 分钟（超 30 分钟阈值）`, metrics: { state: "stale", ...pausedHb } };
    } else if (!autopilotEnabled && isProdStage && ageMs > WORKSTATION_PROD_STANDBY_MAX_MS) {
      workstationHeartbeat = { status: "red", summary: `生产环境自动发件工作站已停用且失联 ${ageMin} 分钟（超 2 小时阈值）`, metrics: { state: "stale_standby", ...pausedHb, autopilotDisabledSinceAt } };
    } else if (!autopilotEnabled && isProdStage && disabledMs > WORKSTATION_PROD_STANDBY_MAX_MS) {
      const disabledMin = ageMins(disabledMs);
      workstationHeartbeat = { status: "yellow", summary: `生产环境自动发件工作站已停用 ${disabledMin} 分钟（超 2 小时阈值）`, metrics: { state: "autopilot_disabled_prolonged", ...pausedHb, disabledMin, autopilotDisabledSinceAt } };
    } else if (riskPaused) {
      workstationHeartbeat = { status: "yellow", summary: `自动发件工作站处于风控熔断暂停态（${riskReason || "待处理"}）`, metrics: { state: "risk_paused", ...pausedHb } };
    } else {
      workstationHeartbeat = { status: "green", summary: autopilotEnabled ? `自动发件工作站在线（${ageMin} 分钟前心跳）` : `自动发件工作站待命（${ageMin} 分钟前心跳）`, metrics: { state: "online", ...baseHb } };
    }
  }
  const checks = { ledgerReconcile, cloudCrons, deadLetters, manualBacklog, analyticsFreshness, doudianSlots, taxHeadroom, workstationHeartbeat };
  const status = Object.values(checks).map((c) => c.status).reduce<HealthSeverity>((w, s) => (SEVERITY_RANK[s] > SEVERITY_RANK[w] ? s : w), "green");
  return { healthy: status !== "red", status, checkedAt: now, checks };
}

export const SYSTEMIC_DB_IO_FAILURE_THRESHOLD = 5;
const ENTITY_NON_SYSTEMIC_ERROR_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.CAS_CONFLICT,
  ERROR_CODES.INVARIANT_CAGE_TRIPPED,
  ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN,
  ERROR_CODES.VALIDATION_ERROR,
  ERROR_CODES.INVALID_AMOUNT,
  ERROR_CODES.INVALID_STATE_TRANSITION,
  ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  ERROR_CODES.LEDGER_UNBALANCED,
  ERROR_CODES.INSUFFICIENT_YARN_POOL,
  ERROR_CODES.INSUFFICIENT_ACCOUNT_BALANCE,
  ERROR_CODES.INSUFFICIENT_STOCK,
  ERROR_CODES.YARN_CLAIM_MIN_QTY,
  ERROR_CODES.SELF_ORDER_FORBIDDEN,
  ERROR_CODES.PHONE_REQUIRED,
  ERROR_CODES.NOT_FOUND,
  ERROR_CODES.FORBIDDEN,
  ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
]);
const SYSTEMIC_DB_IO_MSG_RE = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|NETWORK_ERROR|CONNECTION_LOST|CONNECTION_CLOSED|DATABASE_CONNECT|SOCKET_HANG_UP|SERVICE_UNAVAILABLE|DB_OUTAGE|TIMEOUT|TIMED\s*OUT|-501001|-502003|DATABASE_REQUEST_FAIL|INTERNAL_SERVER_ERROR/i;
export function isSystemicDbIoError(err: unknown): boolean {
  if (err instanceof AppError && ENTITY_NON_SYSTEMIC_ERROR_CODES.has(err.code)) return false;
  if (!err || typeof err !== "object") return false;
  const rec = err as { code?: unknown; errCode?: unknown; name?: unknown; message?: unknown };
  const codeText = `${typeof rec.code === "string" ? rec.code : ""} ${typeof rec.errCode === "string" ? rec.errCode : ""} ${typeof rec.name === "string" ? rec.name : ""} ${typeof rec.message === "string" ? rec.message : ""}`;
  return SYSTEMIC_DB_IO_MSG_RE.test(codeText);
}
export class BatchSystemicFaultTracker {
  private consecutiveDbIoFailures = 0;
  readonly threshold: number;
  constructor(threshold = SYSTEMIC_DB_IO_FAILURE_THRESHOLD) {
    this.threshold = Math.max(1, Math.floor(threshold));
  }
  getConsecutiveDbIoFailures(): number { return this.consecutiveDbIoFailures; }
  recordSuccess(): void { this.consecutiveDbIoFailures = 0; }
  recordDbIoFailure(err: unknown): void {
    this.consecutiveDbIoFailures += 1;
    if (this.consecutiveDbIoFailures >= this.threshold) throw err;
  }
}
export type QuarantinedEntityStepResult<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "cas_skipped"; readonly error: unknown }
  | { readonly status: "quarantined"; readonly dlqId: string; readonly error: unknown; readonly heldPackage: boolean };
export interface RunQuarantinedEntityStepOptions {
  readonly db: DbAdapter;
  readonly service: string;
  readonly operation: string;
  readonly entityId: string;
  readonly packageId?: string;
  readonly nowUtcMs?: number;
  readonly payload?: Record<string, unknown>;
  readonly tracker?: BatchSystemicFaultTracker;
  readonly onHoldPackage?: (reason: string) => Promise<boolean>;
}
export async function runQuarantinedEntityStep<T>(
  opts: RunQuarantinedEntityStepOptions,
  fn: () => Promise<T>,
): Promise<QuarantinedEntityStepResult<T>> {
  try {
    const value = await fn();
    opts.tracker?.recordSuccess();
    return { status: "ok", value };
  } catch (err: unknown) {
    if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT) {
      return { status: "cas_skipped", error: err };
    }
    if (isSystemicDbIoError(err)) {
      if (opts.tracker) {
        opts.tracker.recordDbIoFailure(err);
        console.warn(JSON.stringify({
          level: "warn",
          service: "wxtz-api",
          action: "runQuarantinedEntityStep.systemicDbErrorSkipped",
          stepService: opts.service,
          operation: opts.operation,
          entityId: opts.entityId,
          consecutiveFailures: opts.tracker.getConsecutiveDbIoFailures(),
          threshold: opts.tracker.threshold,
          message: (err instanceof Error ? err.message : String(err)).slice(0, 300),
        }));
        return { status: "cas_skipped", error: err };
      }
      throw err;
    }
    opts.tracker?.recordSuccess();
    const now = opts.nowUtcMs ?? Date.now();
    const errMsg = err instanceof Error ? err.message : String(err);
    const errCode = err instanceof AppError ? err.code : undefined;
    let dlqId = `dlq_iq_${sanitizeIdPart(opts.service)}_${sanitizeIdPart(opts.operation)}_${sanitizeIdPart(opts.entityId)}`;
    try {
      const dlqRes = await recordInvariantQuarantineDeadLetter(opts.db, {
        service: opts.service,
        operation: opts.operation,
        targetId: opts.entityId,
        errorMessage: errCode ? `[${errCode}] ${errMsg}` : errMsg,
        payload: {
          ...(opts.packageId ? { packageId: opts.packageId } : {}),
          ...(errCode ? { errorCode: errCode } : {}),
          ...(opts.payload ?? {}),
        },
        nowUtcMs: now,
      });
      dlqId = dlqRes.id;
    } catch (dlqErr: unknown) {
      console.error(JSON.stringify({
        level: "error", service: "wxtz-api", action: "runQuarantinedEntityStep.recordDlqFailed",
        entityId: opts.entityId, message: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
      }));
    }
    let heldPackage = false;
    if (opts.onHoldPackage) {
      try {
        heldPackage = await opts.onHoldPackage(`批处理单单隔离(${opts.operation}): ${errCode ? `[${errCode}] ` : ""}${errMsg}`.slice(0, 220));
      } catch (holdErr: unknown) {
        console.warn(JSON.stringify({
          level: "warn", service: "wxtz-api", action: "runQuarantinedEntityStep.holdPackageFailed",
          entityId: opts.entityId, packageId: opts.packageId, message: holdErr instanceof Error ? holdErr.message : String(holdErr),
        }));
      }
    }
    console.warn(JSON.stringify({
      level: "warn", service: "wxtz-api", action: "runQuarantinedEntityStep.quarantined",
      stepService: opts.service, operation: opts.operation, entityId: opts.entityId, dlqId, heldPackage,
      ...(errCode ? { errorCode: errCode } : {}), message: errMsg.slice(0, 300),
    }));
    return { status: "quarantined", dlqId, error: err, heldPackage };
  }
}
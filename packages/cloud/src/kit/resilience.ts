import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, ERROR_CODES, HOUR_MS, MINUTE_MS, OPEN_SETTLEMENT_BATCH_STATUSES,
  checkManualHoldOverdue, isNeedsAdminReviewOverdue, isSettlementBatchOverdue,
  type EnvStage, type NotificationDoc, type OrderPackageDoc, type PhotoReviewDoc, type SettlementBatchDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig } from "./config.ts";
import { countOccupiedDoudianShopSlots } from "./doudian.ts";
import type { DbAdapter } from "./db.ts";

export type CircuitState = "closed" | "open" | "half_open";
export interface CircuitBreakerOptions { name: string; failureThreshold?: number; cooldownMs?: number; now?: () => number; shouldCountFailure?: (err: unknown) => boolean }
export interface CircuitBreakerSnapshot { name: string; state: CircuitState; consecutiveFailures: number; openedAt: number | null; remainingCooldownMs: number }
const NON_TRIP_CIRCUIT_ERROR_CODES: ReadonlySet<string> = new Set([ERROR_CODES.VALIDATION_ERROR, ERROR_CODES.INVALID_AMOUNT, ERROR_CODES.FORBIDDEN, ERROR_CODES.NOT_FOUND, "UNAUTHORIZED"]);
export function defaultShouldCountCircuitFailure(err: unknown): boolean {
  if (err instanceof AppError && NON_TRIP_CIRCUIT_ERROR_CODES.has(err.code)) return false;
  if (err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string" && NON_TRIP_CIRCUIT_ERROR_CODES.has((err as { code: string }).code)) return false;
  const details = (err instanceof AppError ? err.details : (err && typeof err === "object" ? (err as { details?: Record<string, unknown> }).details : undefined)) as Record<string, unknown> | undefined;
  const httpStatus = typeof details?.status === "number" ? details.status : (typeof details?.statusCode === "number" ? details.statusCode : undefined);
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
export async function recordDeadLetter(db: DbAdapter, p: {
  id?: string; service: string; operation: string; targetId?: string; errorMessage: string; payload?: Record<string, unknown>; nowUtcMs?: number;
}): Promise<{ id: string; retryCount: number; created: boolean }> {
  const now = p.nowUtcMs ?? Date.now();
  const id = p.id?.trim() || (p.targetId ? `dlq_${sanitizeIdPart(p.service)}_${sanitizeIdPart(p.operation)}_${sanitizeIdPart(p.targetId)}` : `dlq_${now.toString(36)}_${crypto.randomBytes(4).toString("hex")}`);
  const writeEntry = async (store: DbAdapter) => {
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
export async function resolveDeadLetter(db: DbAdapter, p: { id: string; resolvedBy: string; note?: string; nowUtcMs?: number }): Promise<DeadLetterRecord> {
  const now = p.nowUtcMs ?? Date.now(), doc = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, p.id);
  if (!doc || doc.scene !== DLQ_SCENE) throw new AppError(ERROR_CODES.NOT_FOUND, `死信记录不存在：${p.id}`);
  const updated: NotificationDoc = { ...doc, status: "sent", payload: { ...(doc.payload ?? {}), resolvedBy: p.resolvedBy, resolvedAt: now, ...(p.note ? { resolutionNote: p.note } : {}) }, updatedAt: now };
  await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, updated);
  return toDeadLetterRecord(updated);
}
export const WORKSTATION_HEARTBEAT_STALE_MS = 30 * 60_000;
export type HealthSeverity = "green" | "yellow" | "red";
export interface HealthCheckItem { status: HealthSeverity; summary: string; metrics: Record<string, unknown> }
export interface SystemHealthReport {
  healthy: boolean; status: HealthSeverity; checkedAt: number;
  checks: { ledgerReconcile: HealthCheckItem; deadLetters: HealthCheckItem; manualBacklog: HealthCheckItem; analyticsFreshness: HealthCheckItem; doudianSlots: HealthCheckItem; taxHeadroom: HealthCheckItem; workstationHeartbeat: HealthCheckItem };
}
const SEVERITY_RANK: Record<HealthSeverity, number> = { green: 0, yellow: 1, red: 2 };
function isActiveAdminDeviceSession(doc: SystemConfigDoc, now: number): boolean {
  if (!doc._id.startsWith("admin_device_session:")) return false;
  const raw = doc as unknown as Record<string, unknown>;
  const val = (doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : {}) as Record<string, unknown>;
  if (val.revoked === true || raw.revoked === true) return false;
  if (val.revokedAt || raw.revokedAt) return false;
  const expiresAt = typeof val.expiresAt === "number" ? val.expiresAt : (typeof raw.expiresAt === "number" ? raw.expiresAt : undefined);
  if (expiresAt !== undefined && expiresAt <= now) return false;
  return true;
}
function readDeviceSessionCreatedAt(doc: SystemConfigDoc): number | undefined {
  const raw = doc as unknown as Record<string, unknown>;
  const val = (doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : {}) as Record<string, unknown>;
  if (typeof val.createdAt === "number" && Number.isFinite(val.createdAt)) return val.createdAt;
  if (typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)) return raw.createdAt;
  if (typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt)) return doc.updatedAt;
  return undefined;
}
export async function runSystemHealthCheck(db: DbAdapter, opts: { nowUtcMs?: number; currentMonthSalesFen: number; envStage?: EnvStage }): Promise<SystemHealthReport> {
  const now = opts.nowUtcMs ?? Date.now();
  const [
    reconcileDoc, analyticsDoc, openDlq, manualHoldPkgs, needsAdminReviews, finCfg, d1Used, d2Used, workstationHbDoc,
    deviceSessionDocs, cronSettleDoc, cronDueDoc, cronWeeklyDoc,
  ] = await Promise.all([
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile"), db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "analyticsSnapshot"),
    listOpenDeadLetters(db, 50), db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "manual_hold" }, undefined, { limit: 100 }),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "needs_admin" }, undefined, { limit: 100 }),
    getTypedConfig(db, "finance"), countOccupiedDoudianShopSlots(db, "D1"), countOccupiedDoudianShopSlots(db, "D2"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat"),
    db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, {}, (d) => d._id.startsWith("admin_device_session:")),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailySettleAndReconcile"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dailyDueAndStockAlert"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_weeklyGovernance"),
  ]);
  const recVal = (reconcileDoc?.value ?? {}) as Record<string, unknown>;
  const recMismatch = typeof recVal.mismatchCount === "number" ? recVal.mismatchCount : 0, recOk = recVal.ok !== false && recMismatch === 0;
  const recAt = typeof recVal.reconciledAt === "number" ? recVal.reconciledAt : null, recAgeHours = recAt !== null ? Number(((now - recAt) / HOUR_MS).toFixed(1)) : null;
  let ledgerStatus: HealthSeverity = !recOk ? "red" : recAgeHours !== null && recAgeHours > 36 ? "yellow" : "green";
  let ledgerSummary = !recOk ? `日终对账发现 ${recMismatch} 处账实差异` : recAt === null ? "尚未执行首次日终对账" : recAgeHours! > 36 ? `最近对账已超过 ${recAgeHours} 小时` : "复式账本 0 差额";
  const ledgerMetrics: Record<string, unknown> = { ok: recOk, mismatchCount: recMismatch, reconciledAt: recAt, ageHours: recAgeHours };
  const summarizeCronDoc = (doc: SystemConfigDoc | null) => {
    if (!doc) return undefined;
    const v = (doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : doc) as Record<string, unknown>;
    return {
      status: typeof v.status === "string" ? v.status : "unknown",
      periodKey: typeof v.periodKey === "string" ? v.periodKey : null,
      attempts: typeof v.attempts === "number" ? v.attempts : 0,
      startedAt: typeof v.startedAt === "number" ? v.startedAt : null,
      lastSucceededPeriodKey: typeof v.lastSucceededPeriodKey === "string" ? v.lastSucceededPeriodKey : null,
      lastError: typeof v.lastError === "string" ? v.lastError : null,
    };
  };
  const cronSettleInfo = summarizeCronDoc(cronSettleDoc);
  const cronDueInfo = summarizeCronDoc(cronDueDoc);
  const cronWeeklyInfo = summarizeCronDoc(cronWeeklyDoc);
  if (cronSettleInfo || cronDueInfo || cronWeeklyInfo) {
    ledgerMetrics.cronJobs = {
      ...(cronSettleInfo ? { dailySettleAndReconcile: cronSettleInfo } : {}),
      ...(cronDueInfo ? { dailyDueAndStockAlert: cronDueInfo } : {}),
      ...(cronWeeklyInfo ? { weeklyGovernance: cronWeeklyInfo } : {}),
    };
  }
  if (cronSettleInfo) {
    const isFailed = cronSettleInfo.status === "failed";
    const isStaleRunning = cronSettleInfo.status === "running" && cronSettleInfo.startedAt !== null && now - cronSettleInfo.startedAt > 10 * MINUTE_MS;
    if (isFailed || isStaleRunning) {
      const escalated: HealthSeverity = cronSettleInfo.attempts >= 3 ? "red" : "yellow";
      if (SEVERITY_RANK[escalated] > SEVERITY_RANK[ledgerStatus]) {
        ledgerStatus = escalated;
        if (recOk) {
          ledgerSummary = isFailed
            ? `日终结算对账定时任务失败（第 ${cronSettleInfo.attempts} 次）：${cronSettleInfo.lastError || "未知错误"}`
            : "日终结算对账定时任务执行超时卡滞（已运行超过 10 分钟）";
        }
      }
      ledgerMetrics.cronJobStatus = cronSettleInfo.status;
      ledgerMetrics.cronJobPeriodKey = cronSettleInfo.periodKey;
      ledgerMetrics.cronJobAttempts = cronSettleInfo.attempts;
      ledgerMetrics.cronJobLastError = cronSettleInfo.lastError;
    }
  }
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
  const checks = { ledgerReconcile, deadLetters, manualBacklog, analyticsFreshness, doudianSlots, taxHeadroom, workstationHeartbeat };
  const status = Object.values(checks).map((c) => c.status).reduce<HealthSeverity>((w, s) => (SEVERITY_RANK[s] > SEVERITY_RANK[w] ? s : w), "green");
  return { healthy: status !== "red", status, checkedAt: now, checks };
}
import crypto from "node:crypto";
import { errMsg, isRecord, readJsonSafe, writeFileAtomic0600 } from "./fsUtils.ts";
import { hasSubmittingDispatchCheckpoint } from "./stateStore.ts";

export type WorkstationTaskKind = "sync_orders" | "sync_stock" | "dispatch" | "reconcile" | "address_sync" | "create_product";
export type WorkstationTaskStatus = "queued" | "running" | "succeeded" | "retrying" | "paused_auth" | "paused_captcha" | "dead_letter";
export type QueueBreakerState = "closed" | "paused_auth" | "paused_captcha" | "paused_manual";

export interface WorkstationQueuedTask {
  id: string; kind: WorkstationTaskKind; idempotencyKey: string; payload: Record<string, unknown>;
  status: WorkstationTaskStatus; attempts: number; maxAttempts: number; nextRetryAt?: number;
  createdAt: number; updatedAt: number; lastError?: string; resultSummary?: string; requiresReconcileBeforeRetry?: boolean;
}
export interface TaskQueueSnapshot {
  breakerState: QueueBreakerState; counts: Record<WorkstationTaskStatus, number>; tasks: WorkstationQueuedTask[];
}
export interface WorkstationTaskQueueOptions {
  queuePath?: string | null; dispatchCheckpointPath?: string | null; hasSubmittingDispatch?: () => boolean;
  reconcileBeforeDispatch?: (task: WorkstationQueuedTask) => Promise<void>; isBusy?: () => boolean;
  busyRetryDelayMs?: number; executor: (task: WorkstationQueuedTask) => Promise<unknown>;
  retryBackoffMs?: readonly number[]; maxAttempts?: number; maxRetainedTasks?: number;
  nowFn?: () => number; onChange?: (snapshot: TaskQueueSnapshot) => void;
}

const DEFAULT_BACKOFF_MS = [5_000, 15_000, 45_000] as const;
const BREAKER_STATES = new Set<QueueBreakerState>(["closed", "paused_auth", "paused_captcha", "paused_manual"]);
const DEDUP_STATUSES = new Set<WorkstationTaskStatus>(["queued", "running", "retrying", "paused_auth", "paused_captcha", "succeeded"]);
const RESUMABLE_STATUSES = new Set<WorkstationTaskStatus>(["paused_auth", "paused_captcha", "dead_letter", "retrying"]);

export function isWorkstationBusyError(err: unknown): boolean {
  return /WORKSTATION_BUSY|工作站正忙/i.test(errMsg(err));
}

export function classifyTaskError(err: unknown): "auth" | "captcha" | "busy" | "transient" {
  if (isWorkstationBusyError(err)) return "busy";
  const msg = errMsg(err);
  if (/^\s*CAPTCHA_REQUIRED:/i.test(msg)) return "captcha";
  const isCloudAuthScope =
    err !== null && typeof err === "object" && "authScope" in err && (err as { authScope?: unknown }).authScope === "cloud";
  if (
    isCloudAuthScope ||
    /(?:AUTH_EXPIRED|UNAUTHORIZED|TOKEN_EXPIRED|auth_redirected|auth_login_page|auth_html_response|\bHTTP[_ ]?401\b|登录已?失效|登录已过期|未登录|令牌已过期|凭证已吊销|凭证(?:签名)?无效|缺少.*登录凭证|重新登录)/i.test(msg)
  ) {
    return "auth";
  }
  if (
    /(?:CAPTCHA|滑块|安全验证|人机验证|请完成验证|bdturing|verify_center|\bbiz_code_400012\b|\b400012\b|\bHTTP[_ ]?429\b|\bHTTP[_ ]?403\b|RISK_PAUSED)/i.test(msg)
  ) {
    return "captcha";
  }
  return "transient";
}

export class WorkstationTaskQueue {
  private readonly opts: WorkstationTaskQueueOptions;
  private breakerState: QueueBreakerState = "closed";
  private tasks: WorkstationQueuedTask[] = [];
  private draining = false;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: WorkstationTaskQueueOptions) {
    this.opts = opts;
    this.loadFromDisk();
    this.scheduleRetryTimer();
  }

  dispose(): void { this.disposed = true; this.clearRetryTimer(); }
  private clearRetryTimer(): void { if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; } }
  private now(): number { return this.opts.nowFn ? this.opts.nowFn() : Date.now(); }

  private scheduleRetryTimer(overrideDelayMs?: number): void {
    this.clearRetryTimer();
    if (this.disposed || this.breakerState !== "closed") return;
    let delay = overrideDelayMs;
    if (delay === undefined) {
      let earliest: number | undefined;
      for (const t of this.tasks) {
        if (t.status === "retrying" && typeof t.nextRetryAt === "number" && (earliest === undefined || t.nextRetryAt < earliest)) {
          earliest = t.nextRetryAt;
        }
      }
      if (earliest === undefined) return;
      delay = Math.max(10, earliest - this.now());
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed) void this.drain().catch(() => {});
    }, Math.max(10, delay));
    this.retryTimer.unref?.();
  }

  private loadFromDisk(): void {
    const parsed = readJsonSafe(this.opts.queuePath);
    if (!isRecord(parsed)) return;
    if (typeof parsed.breakerState === "string" && BREAKER_STATES.has(parsed.breakerState as QueueBreakerState)) {
      this.breakerState = parsed.breakerState as QueueBreakerState;
    }
    if (!Array.isArray(parsed.tasks)) return;
    const now = this.now();
    const submitting = Boolean(this.opts.hasSubmittingDispatch?.() || hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath));
    this.tasks = (parsed.tasks as WorkstationQueuedTask[]).map((t) => {
      if (t.status !== "running") return t;
      if (t.kind === "dispatch") {
        return {
          ...t,
          status: "queued",
          requiresReconcileBeforeRetry: true,
          payload: { ...(t.payload ?? {}), reconcileBeforeDispatch: true },
          updatedAt: now,
          lastError: submitting
            ? "recovered mid-submit: parcel-center reconciliation required before re-dispatch"
            : t.lastError ?? "recovered dispatch task: reconcile parcel-center before re-dispatch",
        };
      }
      return { ...t, status: "queued", updatedAt: now, lastError: t.lastError ?? "recovered after process restart" };
    });
  }

  private persist(): void {
    const cap = this.opts.maxRetainedTasks ?? 100;
    if (this.tasks.length > cap) {
      const active = this.tasks.filter((t) => t.status !== "succeeded");
      const done = this.tasks.filter((t) => t.status === "succeeded").slice(0, Math.max(0, cap - active.length));
      this.tasks = [...active, ...done];
    }
    if (this.opts.queuePath) {
      const ok = writeFileAtomic0600(
        this.opts.queuePath,
        JSON.stringify({ breakerState: this.breakerState, tasks: this.tasks }, null, 2),
      );
      if (!ok) {
        console.error(`[wxtz-workstation] 队列持久化写入失败（${this.opts.queuePath}），请检查磁盘空间或文件权限`);
      }
    }
    try { this.opts.onChange?.(this.getSnapshot()); } catch {}
  }

  getSnapshot(): TaskQueueSnapshot {
    const counts: Record<WorkstationTaskStatus, number> = {
      queued: 0, running: 0, succeeded: 0, retrying: 0, paused_auth: 0, paused_captcha: 0, dead_letter: 0,
    };
    for (const t of this.tasks) counts[t.status]++;
    return { breakerState: this.breakerState, counts, tasks: this.tasks.map((t) => ({ ...t })) };
  }

  enqueue(input: {
    kind: WorkstationTaskKind;
    payload?: Record<string, unknown>;
    idempotencyKey?: string;
    maxAttempts?: number;
  }): { task: WorkstationQueuedTask; deduplicated: boolean } {
    const key = (input.idempotencyKey ?? `${input.kind}:${crypto.randomBytes(6).toString("hex")}`).trim();
    const existing = this.tasks.find((t) => t.idempotencyKey === key && DEDUP_STATUSES.has(t.status));
    if (existing) return { task: { ...existing }, deduplicated: true };
    const now = this.now();
    const task: WorkstationQueuedTask = {
      id: `tsk_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`, kind: input.kind,
      idempotencyKey: key, payload: input.payload ?? {}, status: "queued", attempts: 0,
      maxAttempts: Math.max(1, input.maxAttempts ?? this.opts.maxAttempts ?? 3), createdAt: now, updatedAt: now,
    };
    this.tasks.unshift(task);
    this.persist();
    return { task: { ...task }, deduplicated: false };
  }

  pause(reason: Exclude<QueueBreakerState, "closed"> = "paused_manual"): QueueBreakerState {
    if (reason === "paused_manual" && this.breakerState !== "closed") return this.breakerState;
    this.breakerState = reason;
    this.clearRetryTimer();
    this.persist();
    return this.breakerState;
  }

  resume(taskId?: string): { resumedCount: number; breakerState: QueueBreakerState } {
    const now = this.now();
    this.breakerState = "closed";
    let resumedCount = 0;
    for (const t of this.tasks) {
      if ((taskId && t.id !== taskId) || !RESUMABLE_STATUSES.has(t.status)) continue;
      t.status = "queued";
      if (t.attempts >= t.maxAttempts) t.attempts = 0;
      delete t.nextRetryAt;
      t.updatedAt = now;
      resumedCount++;
    }
    this.persist();
    this.scheduleRetryTimer();
    return { resumedCount, breakerState: this.breakerState };
  }

  async drain(): Promise<{ processed: number; succeeded: number; failed: number; breakerState: QueueBreakerState }> {
    if (this.draining) return { processed: 0, succeeded: 0, failed: 0, breakerState: this.breakerState };
    this.draining = true;
    let processed = 0, succeeded = 0, failed = 0, deferredByBusy = false;
    try {
      while (!this.disposed && this.breakerState === "closed") {
        const now = this.now();
        const next = [...this.tasks].reverse().find((t) => t.status === "queued" || (t.status === "retrying" && (t.nextRetryAt ?? 0) <= now));
        if (!next) break;
        if (this.opts.isBusy?.()) { deferredByBusy = true; break; }

        next.status = "running";
        next.attempts++;
        next.updatedAt = now;
        this.persist();
        processed++;

        try {
          if (next.requiresReconcileBeforeRetry && this.opts.reconcileBeforeDispatch) {
            await this.opts.reconcileBeforeDispatch({ ...next });
            delete next.requiresReconcileBeforeRetry;
          }
          const out = await this.opts.executor({ ...next });
          next.status = "succeeded";
          next.updatedAt = this.now();
          delete next.lastError;
          delete next.nextRetryAt;
          delete next.requiresReconcileBeforeRetry;
          next.resultSummary = (typeof out === "string" ? out : JSON.stringify(out ?? {})).slice(0, 200);
          succeeded++;
        } catch (err) {
          const kind = classifyTaskError(err);
          next.updatedAt = this.now();
          if (kind === "busy") {
            next.attempts = Math.max(0, next.attempts - 1);
            next.status = "retrying";
            next.nextRetryAt = this.now() + (this.opts.busyRetryDelayMs ?? 1500);
            deferredByBusy = true;
            this.persist();
            break;
          }
          failed++;
          next.lastError = errMsg(err).slice(0, 300);
          if (next.kind === "dispatch") {
            next.requiresReconcileBeforeRetry = true;
            next.payload = { ...(next.payload ?? {}), reconcileBeforeDispatch: true };
          }
          if (kind === "auth" || kind === "captcha") {
            next.status = kind === "auth" ? "paused_auth" : "paused_captcha";
            this.breakerState = next.status;
          } else if (next.attempts >= next.maxAttempts) {
            next.status = "dead_letter";
          } else {
            const backoffs = this.opts.retryBackoffMs ?? DEFAULT_BACKOFF_MS;
            const delay = backoffs[Math.min(next.attempts - 1, backoffs.length - 1)] ?? 5000;
            next.status = "retrying";
            next.nextRetryAt = this.now() + delay;
          }
        }
        this.persist();
      }
      return { processed, succeeded, failed, breakerState: this.breakerState };
    } finally {
      this.draining = false;
      this.scheduleRetryTimer(deferredByBusy ? (this.opts.busyRetryDelayMs ?? 1500) : undefined);
    }
  }
}

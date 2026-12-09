import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type WorkstationTaskKind =
  | "sync_orders"
  | "sync_stock"
  | "dispatch"
  | "reconcile"
  | "address_sync"
  | "create_product";

export type WorkstationTaskStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "retrying"
  | "paused_auth"
  | "paused_captcha"
  | "dead_letter";

export type QueueBreakerState = "closed" | "paused_auth" | "paused_captcha";

export interface WorkstationQueuedTask {
  id: string;
  kind: WorkstationTaskKind;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  status: WorkstationTaskStatus;
  attempts: number;
  maxAttempts: number;
  nextRetryAt?: number;
  createdAt: number;
  updatedAt: number;
  lastError?: string;
  resultSummary?: string;
}

export interface TaskQueueSnapshot {
  breakerState: QueueBreakerState;
  counts: Record<WorkstationTaskStatus, number>;
  tasks: WorkstationQueuedTask[];
}

export interface WorkstationTaskQueueOptions {
  queuePath?: string | null;
  executor: (task: WorkstationQueuedTask) => Promise<unknown>;
  retryBackoffMs?: readonly number[];
  maxAttempts?: number;
  maxRetainedTasks?: number;
  nowFn?: () => number;
  onChange?: (snapshot: TaskQueueSnapshot) => void;
}

const DEFAULT_BACKOFF_MS = [5_000, 15_000, 45_000] as const;

function classifyTaskError(err: unknown): "auth" | "captcha" | "transient" {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/AUTH_EXPIRED|登录已失效|登录已过期|401|FORBIDDEN/i.test(msg)) return "auth";
  if (/CAPTCHA_REQUIRED|滑块|安全验证/i.test(msg)) return "captcha";
  return "transient";
}

/**
 * Durable atomic WAL task queue with idempotency keys, crash recovery, auth/captcha circuit breaker,
 * exponential retry backoff, and dead-letter replay.
 */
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

  dispose(): void {
    this.disposed = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.disposed || this.breakerState !== "closed") return;
    let earliest: number | undefined;
    for (const t of this.tasks) {
      if (t.status === "retrying" && typeof t.nextRetryAt === "number") {
        if (earliest === undefined || t.nextRetryAt < earliest) earliest = t.nextRetryAt;
      }
    }
    if (earliest === undefined) return;
    const delay = Math.max(10, earliest - this.now());
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (!this.disposed) void this.drain().catch(() => {});
    }, delay);
    this.retryTimer.unref?.();
  }

  private now(): number {
    return this.opts.nowFn ? this.opts.nowFn() : Date.now();
  }

  private loadFromDisk(): void {
    const p = this.opts.queuePath;
    if (!p) return;
    try {
      if (!fs.existsSync(p)) return;
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as {
        breakerState?: QueueBreakerState;
        tasks?: WorkstationQueuedTask[];
      };
      if (parsed.breakerState === "paused_auth" || parsed.breakerState === "paused_captcha" || parsed.breakerState === "closed") {
        this.breakerState = parsed.breakerState;
      }
      if (Array.isArray(parsed.tasks)) {
        const now = this.now();
        // Crash recovery: any task stuck in `running` when the previous process died reverts to `queued`
        this.tasks = parsed.tasks.map((t) =>
          t.status === "running"
            ? { ...t, status: "queued", updatedAt: now, lastError: t.lastError ?? "recovered after process restart" }
            : t,
        );
      }
    } catch {
      this.tasks = [];
      this.breakerState = "closed";
    }
  }

  private persist(): void {
    const cap = this.opts.maxRetainedTasks ?? 100;
    if (this.tasks.length > cap) {
      const active = this.tasks.filter((t) => t.status !== "succeeded");
      const doneLimit = Math.max(0, cap - active.length);
      const done = this.tasks.filter((t) => t.status === "succeeded").slice(0, doneLimit);
      this.tasks = [...active, ...done];
    }
    const p = this.opts.queuePath;
    if (p) {
      try {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify({ breakerState: this.breakerState, tasks: this.tasks }, null, 2), {
          encoding: "utf8",
          mode: 0o600,
        });
        fs.renameSync(tmp, p);
        try { fs.chmodSync(p, 0o600); } catch {}
      } catch {}
    }
    try {
      this.opts.onChange?.(this.getSnapshot());
    } catch {}
  }

  getSnapshot(): TaskQueueSnapshot {
    const counts: Record<WorkstationTaskStatus, number> = {
      queued: 0,
      running: 0,
      succeeded: 0,
      retrying: 0,
      paused_auth: 0,
      paused_captcha: 0,
      dead_letter: 0,
    };
    for (const t of this.tasks) counts[t.status]++;
    return {
      breakerState: this.breakerState,
      counts,
      tasks: this.tasks.map((t) => ({ ...t })),
    };
  }

  enqueue(input: {
    kind: WorkstationTaskKind;
    payload?: Record<string, unknown>;
    idempotencyKey?: string;
    maxAttempts?: number;
  }): { task: WorkstationQueuedTask; deduplicated: boolean } {
    const key = (input.idempotencyKey ?? `${input.kind}:${crypto.randomBytes(6).toString("hex")}`).trim();
    const existing = this.tasks.find(
      (t) =>
        t.idempotencyKey === key &&
        (t.status === "queued" ||
          t.status === "running" ||
          t.status === "retrying" ||
          t.status === "paused_auth" ||
          t.status === "paused_captcha"),
    );
    if (existing) {
      return { task: { ...existing }, deduplicated: true };
    }
    const now = this.now();
    const task: WorkstationQueuedTask = {
      id: `tsk_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`,
      kind: input.kind,
      idempotencyKey: key,
      payload: input.payload ?? {},
      status: "queued",
      attempts: 0,
      maxAttempts: Math.max(1, input.maxAttempts ?? this.opts.maxAttempts ?? 3),
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.unshift(task);
    this.persist();
    return { task: { ...task }, deduplicated: false };
  }

  resume(taskId?: string): { resumedCount: number; breakerState: QueueBreakerState } {
    const now = this.now();
    this.breakerState = "closed";
    let resumedCount = 0;
    for (const t of this.tasks) {
      if (taskId && t.id !== taskId) continue;
      if (t.status === "paused_auth" || t.status === "paused_captcha" || t.status === "dead_letter" || t.status === "retrying") {
        t.status = "queued";
        if (t.attempts >= t.maxAttempts) t.attempts = 0;
        delete t.nextRetryAt;
        t.updatedAt = now;
        resumedCount++;
      }
    }
    this.persist();
    this.scheduleRetryTimer();
    return { resumedCount, breakerState: this.breakerState };
  }

  /** Drains all currently eligible queued/retrying tasks sequentially until empty or breaker opens. */
  async drain(): Promise<{ processed: number; succeeded: number; failed: number; breakerState: QueueBreakerState }> {
    if (this.draining) {
      return { processed: 0, succeeded: 0, failed: 0, breakerState: this.breakerState };
    }
    this.draining = true;
    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    try {
      while (this.breakerState === "closed") {
        const now = this.now();
        // FIFO order (oldest eligible first)
        const next = [...this.tasks]
          .reverse()
          .find((t) => t.status === "queued" || (t.status === "retrying" && (t.nextRetryAt ?? 0) <= now));
        if (!next) break;

        next.status = "running";
        next.attempts++;
        next.updatedAt = now;
        this.persist();
        processed++;

        try {
          const out = await this.opts.executor({ ...next });
          next.status = "succeeded";
          next.updatedAt = this.now();
          delete next.lastError;
          delete next.nextRetryAt;
          next.resultSummary = typeof out === "string" ? out.slice(0, 200) : JSON.stringify(out ?? {}).slice(0, 200);
          succeeded++;
        } catch (err) {
          failed++;
          const kind = classifyTaskError(err);
          const msg = err instanceof Error ? err.message : String(err);
          next.lastError = msg.slice(0, 300);
          next.updatedAt = this.now();
          if (kind === "auth") {
            next.status = "paused_auth";
            this.breakerState = "paused_auth";
          } else if (kind === "captcha") {
            next.status = "paused_captcha";
            this.breakerState = "paused_captcha";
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
      this.scheduleRetryTimer();
    }
  }
}

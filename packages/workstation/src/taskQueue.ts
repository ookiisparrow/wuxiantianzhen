import crypto from "node:crypto";
import fs from "node:fs";
import { classifyWorkstationFault } from "@wxtz/shared";
import { errMsg, isRecord, writeFileAtomic0600 } from "./fsUtils.ts";
import { DispatchWalStuckError, hasSubmittingDispatchCheckpoint } from "./stateStore.ts";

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
  getRiskPauseKind?: () => "auth_expired" | "captcha" | undefined;
  busyRetryDelayMs?: number; executor: (task: WorkstationQueuedTask) => Promise<unknown>;
  retryBackoffMs?: readonly number[]; maxAttempts?: number; maxRetainedTasks?: number; maxDeadLetterTasks?: number;
  nowFn?: () => number; onChange?: (snapshot: TaskQueueSnapshot) => void;
  onCorrupt?: (info: { queuePath: string; backupPath?: string; reason: string }) => void;
  onPersistError?: (info: { queuePath: string; reason: string }) => void;
  onDeadLetter?: (task: WorkstationQueuedTask) => void;
}

export interface TaskKindPolicy {
  readonly retryable: boolean;
  readonly defaultMaxAttempts: number;
  readonly onCrash: "requeue" | "reconcile_first" | "dead_letter";
  readonly confirmationTtlMs?: number;
}

export const TASK_POLICIES = {
  sync_orders: { retryable: true, defaultMaxAttempts: 3, onCrash: "requeue" },
  sync_stock: { retryable: true, defaultMaxAttempts: 3, onCrash: "requeue" },
  reconcile: { retryable: true, defaultMaxAttempts: 3, onCrash: "requeue" },
  address_sync: { retryable: true, defaultMaxAttempts: 2, onCrash: "requeue" },
  dispatch: { retryable: true, defaultMaxAttempts: 3, onCrash: "reconcile_first", confirmationTtlMs: 2 * 60 * 60_000 },
  create_product: { retryable: false, defaultMaxAttempts: 1, onCrash: "dead_letter" },
} as const satisfies Record<WorkstationTaskKind, TaskKindPolicy>;

function sanitizeExpiredConfirmation(task: WorkstationQueuedTask, now: number): WorkstationQueuedTask {
  if (task.kind !== "dispatch" || (task.payload.humanConfirmed !== true && !task.payload.collisionConfirmedWeaverId)) return task;
  const ttl = TASK_POLICIES.dispatch.confirmationTtlMs;
  const confirmedAt =
    typeof task.payload.humanConfirmedAt === "number" && Number.isFinite(task.payload.humanConfirmedAt)
      ? task.payload.humanConfirmedAt
      : task.createdAt;
  if (now - confirmedAt > ttl) {
    const nextPayload: Record<string, unknown> = {
      ...task.payload,
      humanConfirmed: false,
      expiredHumanConfirmation: true,
    };
    delete nextPayload.collisionConfirmedWeaverId;
    return {
      ...task,
      payload: nextPayload,
    };
  }
  return task;
}

const DEFAULT_BACKOFF_MS = [5_000, 15_000, 45_000] as const;
const TASK_KINDS = new Set<WorkstationTaskKind>(["sync_orders", "sync_stock", "dispatch", "reconcile", "address_sync", "create_product"]);
const TASK_STATUSES = new Set<WorkstationTaskStatus>(["queued", "running", "succeeded", "retrying", "paused_auth", "paused_captcha", "dead_letter"]);
const BREAKER_STATES = new Set<QueueBreakerState>(["closed", "paused_auth", "paused_captcha", "paused_manual"]);
const DEDUP_STATUSES = new Set<WorkstationTaskStatus>(["queued", "running", "retrying", "paused_auth", "paused_captcha", "succeeded"]);
const RESUMABLE_STATUSES = new Set<WorkstationTaskStatus>(["paused_auth", "paused_captcha", "dead_letter", "retrying"]);

export function isWorkstationBusyError(err: unknown): boolean {
  return classifyWorkstationFault(err).code === "WORKSTATION_BUSY";
}

export function classifyTaskError(err: unknown): "auth" | "captcha" | "busy" | "fatal" | "aborted" | "transient" {
  if (err instanceof DispatchWalStuckError || /DISPATCH_WAL_STUCK|DISPATCH_WAL_PATH_REQUIRED/.test(errMsg(err))) {
    return "fatal";
  }
  const { code } = classifyWorkstationFault(err);
  switch (code) {
    case "WORKSTATION_BUSY":
      return "busy";
    case "DOUDIAN_AUTH_EXPIRED":
    case "CLOUD_AUTH_EXPIRED":
      return "auth";
    case "DOUDIAN_RISK_CHALLENGE":
    case "DOUDIAN_RATE_LIMITED":
      return "captcha";
    case "WRITE_FIREWALL_BLOCKED":
    case "BIZ_VALIDATION":
      return "fatal";
    case "ABORTED":
      return "aborted";
    case "CDP_BROWSER_DISCONNECTED":
    case "CDP_EVAL_TIMEOUT":
    case "TRANSIENT_OR_UNKNOWN":
      return "transient";
    default: {
      const _exhaustive: never = code;
      return _exhaustive;
    }
  }
}

export class WorkstationTaskQueue {
  private readonly opts: WorkstationTaskQueueOptions;
  private breakerState: QueueBreakerState = "closed";
  private tasks: WorkstationQueuedTask[] = [];
  private draining = false;
  private drainPromise: Promise<unknown> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(opts: WorkstationTaskQueueOptions) {
    this.opts = opts;
    this.loadFromDisk();
    this.scheduleRetryTimer();
  }

  dispose(): void { this.disposed = true; this.clearRetryTimer(); }
  async waitForIdle(timeoutMs = 5_000): Promise<void> {
    if (!this.drainPromise) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.drainPromise.catch((err) => { console.warn(`[wxtz-workstation] taskQueue waitForIdle drain failed: ${errMsg(err)}`); }),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, timeoutMs)); timer.unref?.(); }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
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
      if (!this.disposed) void this.drain().catch((err) => { console.warn(`[wxtz-workstation] taskQueue retry drain failed: ${errMsg(err)}`); });
    }, Math.max(10, delay));
    this.retryTimer.unref?.();
  }

  private handleCorruptQueue(queuePath: string, reason: string): void {
    const backupPath = `${queuePath}.corrupt-${Date.now()}`;
    let backupSucceeded = false;
    try {
      fs.copyFileSync(queuePath, backupPath);
      backupSucceeded = true;
      try {
        fs.chmodSync(backupPath, 0o600);
      } catch (chmodErr) {
        console.warn(`[wxtz-workstation] 损坏队列备份权限设置失败（${backupPath}）：${errMsg(chmodErr)}`);
      }
    } catch (copyErr) {
      console.warn(`[wxtz-workstation] 损坏队列文件备份失败（${queuePath}）：${errMsg(copyErr)}`);
    }
    const detail = backupSucceeded
      ? `队列文件损坏（${reason}），已备份至 ${backupPath} 并以空队列启动，请核查是否有未完成任务丢失`
      : `队列文件损坏（${reason}）且备份失败，已以空队列启动，请立即核查磁盘与任务状态`;
    console.error(`[wxtz-workstation] ${detail}`);
    try {
      this.opts.onCorrupt?.({
        queuePath,
        ...(backupSucceeded ? { backupPath } : {}),
        reason: detail,
      });
    } catch (cbErr) {
      console.error(`[wxtz-workstation] onCorrupt 回调执行失败：${errMsg(cbErr)}`);
    }
  }

  private loadFromDisk(): void {
    const queuePath = this.opts.queuePath;
    if (!queuePath || !fs.existsSync(queuePath)) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(queuePath, "utf8")) as unknown;
    } catch (err) {
      this.handleCorruptQueue(queuePath, `JSON 解析失败：${errMsg(err)}`);
      return;
    }
    if (!isRecord(parsed)) {
      this.handleCorruptQueue(queuePath, "根结构不是合法对象");
      return;
    }
    if (typeof parsed.breakerState === "string" && BREAKER_STATES.has(parsed.breakerState as QueueBreakerState)) {
      this.breakerState = parsed.breakerState as QueueBreakerState;
    }
    if (!Array.isArray(parsed.tasks)) return;
    const now = this.now();
    const submitting = Boolean(this.opts.hasSubmittingDispatch?.() || hasSubmittingDispatchCheckpoint(this.opts.dispatchCheckpointPath));
    const validTasks: WorkstationQueuedTask[] = [];
    for (const raw of parsed.tasks) {
      if (
        !isRecord(raw) ||
        typeof raw.id !== "string" || !raw.id.trim() ||
        typeof raw.kind !== "string" || !TASK_KINDS.has(raw.kind as WorkstationTaskKind) ||
        typeof raw.status !== "string" || !TASK_STATUSES.has(raw.status as WorkstationTaskStatus) ||
        typeof raw.idempotencyKey !== "string" || !raw.idempotencyKey.trim()
      ) {
        continue;
      }
      const kind = raw.kind as WorkstationTaskKind;
      const policy = TASK_POLICIES[kind];
      const parsedMaxAttempts =
        typeof raw.maxAttempts === "number" && Number.isInteger(raw.maxAttempts) && raw.maxAttempts >= 1
          ? raw.maxAttempts
          : policy.defaultMaxAttempts;
      const rawTask: WorkstationQueuedTask = {
        id: raw.id.trim(),
        kind,
        idempotencyKey: raw.idempotencyKey.trim(),
        payload: isRecord(raw.payload) ? raw.payload : {},
        status: raw.status as WorkstationTaskStatus,
        attempts: typeof raw.attempts === "number" && Number.isInteger(raw.attempts) && raw.attempts >= 0 ? raw.attempts : 0,
        maxAttempts: policy.retryable ? parsedMaxAttempts : 1,
        createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : now,
        updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : now,
        ...(typeof raw.nextRetryAt === "number" && Number.isFinite(raw.nextRetryAt) ? { nextRetryAt: raw.nextRetryAt } : {}),
        ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
        ...(typeof raw.resultSummary === "string" ? { resultSummary: raw.resultSummary } : {}),
        ...(raw.requiresReconcileBeforeRetry === true ? { requiresReconcileBeforeRetry: true } : {}),
      };
      const t = rawTask.status === "succeeded" ? rawTask : sanitizeExpiredConfirmation(rawTask, now);
      if (t.status !== "running") {
        validTasks.push(t);
        continue;
      }
      const onCrash: TaskKindPolicy["onCrash"] = policy.onCrash;
      switch (onCrash) {
        case "reconcile_first":
          validTasks.push({
            ...t,
            status: "queued",
            requiresReconcileBeforeRetry: true,
            payload: { ...(t.payload ?? {}), reconcileBeforeDispatch: true },
            updatedAt: now,
            lastError: submitting
              ? "recovered mid-submit: parcel-center reconciliation required before re-dispatch"
              : t.lastError ?? "recovered dispatch task: reconcile parcel-center before re-dispatch",
          });
          break;
        case "dead_letter":
          validTasks.push({
            ...t,
            status: "dead_letter",
            updatedAt: now,
            lastError: "进程重启时不可幂等任务处于执行中，已移入死信队列防重复执行",
          });
          break;
        case "requeue":
          validTasks.push({ ...t, status: "queued", updatedAt: now, lastError: t.lastError ?? "recovered after process restart" });
          break;
        default: {
          const _exhaustive: never = onCrash;
          throw new Error(`Unsupported onCrash policy: ${String(_exhaustive)}`);
        }
      }
    }
    this.tasks = validTasks;
  }

  private persist(): void {
    const cap = Math.max(2, this.opts.maxRetainedTasks ?? 100);
    const deadCap = Math.max(
      1,
      Math.min(
        cap - 1,
        typeof this.opts.maxDeadLetterTasks === "number" &&
          Number.isInteger(this.opts.maxDeadLetterTasks) &&
          this.opts.maxDeadLetterTasks >= 1
          ? this.opts.maxDeadLetterTasks
          : Math.min(50, Math.floor(cap / 2)),
      ),
    );
    const live: WorkstationQueuedTask[] = [];
    const deadLetters: WorkstationQueuedTask[] = [];
    const succeeded: WorkstationQueuedTask[] = [];
    for (const t of this.tasks) {
      if (t.status === "succeeded") succeeded.push(t);
      else if (t.status === "dead_letter") deadLetters.push(t);
      else live.push(t);
    }
    const keptDead = deadLetters.slice(0, deadCap);
    const succeededCap = Math.max(0, cap - live.length - keptDead.length);
    const keptSucceeded = succeeded.slice(0, succeededCap);
    if (keptDead.length !== deadLetters.length || keptSucceeded.length !== succeeded.length) {
      this.tasks = [...live, ...keptDead, ...keptSucceeded];
    }
    if (this.opts.queuePath) {
      const ok = writeFileAtomic0600(
        this.opts.queuePath,
        JSON.stringify({ breakerState: this.breakerState, tasks: this.tasks }, null, 2),
      );
      if (!ok) {
        const reason = `队列持久化写入失败（${this.opts.queuePath}），请检查磁盘空间或文件权限`;
        console.error(`[wxtz-workstation] ${reason}`);
        try {
          this.opts.onPersistError?.({ queuePath: this.opts.queuePath, reason });
        } catch (cbErr) {
          console.error(`[wxtz-workstation] onPersistError 回调执行失败：${errMsg(cbErr)}`);
        }
      }
    }
    try {
      this.opts.onChange?.(this.getSnapshot());
    } catch (cbErr) {
      console.warn(`[wxtz-workstation] taskQueue onChange 回调异常：${errMsg(cbErr)}`);
    }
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
    const policy = TASK_POLICIES[input.kind];
    const maxAttempts = policy.retryable
      ? Math.max(1, input.maxAttempts ?? this.opts.maxAttempts ?? policy.defaultMaxAttempts)
      : 1;
    let payload: Record<string, unknown> = input.payload ? { ...input.payload } : {};
    if (
      input.kind === "dispatch" &&
      payload.humanConfirmed === true &&
      (typeof payload.humanConfirmedAt !== "number" || !Number.isFinite(payload.humanConfirmedAt))
    ) {
      payload = { ...payload, humanConfirmedAt: now };
    }
    const task: WorkstationQueuedTask = {
      id: `tsk_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`, kind: input.kind,
      idempotencyKey: key, payload, status: "queued", attempts: 0,
      maxAttempts, createdAt: now, updatedAt: now,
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

  resume(
    taskIdOrFilter?: string | readonly string[],
    opts?: { includeDeadLetter?: boolean },
  ): { resumedCount: number; breakerState: QueueBreakerState } {
    const now = this.now();
    const includeDeadLetter = opts?.includeDeadLetter !== false;
    const filterSet = Array.isArray(taskIdOrFilter)
      ? new Set(taskIdOrFilter.map((id) => String(id ?? "").trim()).filter(Boolean))
      : typeof taskIdOrFilter === "string" && taskIdOrFilter.trim()
        ? new Set([taskIdOrFilter.trim()])
        : null;
    this.breakerState = "closed";
    let resumedCount = 0;
    for (const t of this.tasks) {
      if (filterSet && !filterSet.has(t.id)) continue;
      if (t.status !== "succeeded") {
        const sanitized = sanitizeExpiredConfirmation(t, now);
        if (sanitized !== t) {
          t.payload = sanitized.payload;
          t.updatedAt = now;
        }
      }
      if (!RESUMABLE_STATUSES.has(t.status)) continue;
      if (!includeDeadLetter && t.status === "dead_letter") continue;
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
    const run = (async () => {
    let processed = 0, succeeded = 0, failed = 0, deferredByBusy = false;
    try {
      while (!this.disposed && this.breakerState === "closed") {
        const now = this.now();
        const next = [...this.tasks].reverse().find((t) => t.status === "queued" || (t.status === "retrying" && (t.nextRetryAt ?? 0) <= now));
        if (!next) break;
        const riskKind = this.opts.getRiskPauseKind?.();
        if (riskKind) {
          this.breakerState = riskKind === "auth_expired" ? "paused_auth" : "paused_captcha";
          this.persist();
          break;
        }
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
          const sanitizedBeforeExec = sanitizeExpiredConfirmation(next, this.now());
          if (sanitizedBeforeExec !== next) {
            next.payload = sanitizedBeforeExec.payload;
            next.updatedAt = this.now();
            this.persist();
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
          const taskPolicy = TASK_POLICIES[next.kind];
          next.updatedAt = this.now();
          if (kind === "busy") {
            next.attempts = Math.max(0, next.attempts - 1);
            next.status = "retrying";
            next.nextRetryAt = this.now() + (this.opts.busyRetryDelayMs ?? 1500);
            deferredByBusy = true;
            this.persist();
            break;
          }
          if (kind === "aborted") {
            next.lastError = errMsg(err).slice(0, 300);
            if (!taskPolicy.retryable) {
              next.status = "dead_letter";
              this.opts.onDeadLetter?.({ ...next });
              if (!this.disposed) {
                const rk = this.opts.getRiskPauseKind?.();
                this.breakerState = rk ? (rk === "auth_expired" ? "paused_auth" : "paused_captcha") : "paused_manual";
              }
              this.persist();
              break;
            }
            next.attempts = Math.max(0, next.attempts - 1);
            if (next.kind === "dispatch") {
              next.requiresReconcileBeforeRetry = true;
              next.payload = { ...(next.payload ?? {}), reconcileBeforeDispatch: true };
            }
            if (this.disposed) {
              next.status = "queued";
            } else {
              const rk = this.opts.getRiskPauseKind?.();
              if (rk) {
                next.status = rk === "auth_expired" ? "paused_auth" : "paused_captcha";
                this.breakerState = next.status;
              } else {
                next.status = "queued";
                this.breakerState = "paused_manual";
              }
            }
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
          } else if (!taskPolicy.retryable || kind === "fatal" || next.attempts >= next.maxAttempts) {
            next.status = "dead_letter";
            this.opts.onDeadLetter?.({ ...next });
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
      this.drainPromise = null;
      this.scheduleRetryTimer(deferredByBusy ? (this.opts.busyRetryDelayMs ?? 1500) : undefined);
    }
    })();
    this.drainPromise = run;
    return run;
  }
}

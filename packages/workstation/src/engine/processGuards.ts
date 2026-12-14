import { spawn, type ChildProcess } from "node:child_process";
import type { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { redactSensitiveText } from "../ego/riskForensics.ts";
import { errMsg } from "../fsUtils.ts";

export const RESTART_STORM_WINDOW_MS = 10 * 60_000;
export const RESTART_STORM_THRESHOLD = 5;
export const MAX_RETAINED_BOOT_TIMESTAMPS = 20;
export const CAFFEINATE_FAILURE_ALERT_THRESHOLD = 3;

export interface RestartStormCheckResult {
  bootTimestamps: number[];
  recentBootCount: number;
  isRestartStorm: boolean;
}

export function sanitizeBootTimestamps(raw: unknown, maxEntries = MAX_RETAINED_BOOT_TIMESTAMPS): number[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const nums = raw
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0)
    .map((v) => Math.floor(v))
    .sort((a, b) => a - b);
  if (nums.length === 0) return undefined;
  return nums.length > maxEntries ? nums.slice(-maxEntries) : nums;
}

export function recordBootAndCheckRestartStorm(
  prevBootTimestamps: readonly number[] | undefined,
  nowMs: number,
  opts?: { windowMs?: number; threshold?: number },
): RestartStormCheckResult {
  const windowMs = opts?.windowMs ?? RESTART_STORM_WINDOW_MS;
  const threshold = opts?.threshold ?? RESTART_STORM_THRESHOLD;
  const floorTs = nowMs - windowMs;
  const ceilTs = nowMs + 60_000;
  const recent = (prevBootTimestamps ?? [])
    .filter((ts) => typeof ts === "number" && Number.isFinite(ts) && ts >= floorTs && ts <= ceilTs)
    .sort((a, b) => a - b);
  recent.push(Math.floor(nowMs));
  const bootTimestamps = recent.length > MAX_RETAINED_BOOT_TIMESTAMPS
    ? recent.slice(-MAX_RETAINED_BOOT_TIMESTAMPS)
    : recent;
  return {
    bootTimestamps,
    recentBootCount: recent.length,
    isRestartStorm: recent.length > threshold,
  };
}

export interface ProcessCrashHandlerOptions {
  alertNotifier: WorkstationAlertNotifier;
  getAlertConfig: () => { webhookUrl?: string; enabled?: boolean; shopId?: string };
  onFatal?: (kind: "uncaughtException" | "unhandledRejection", err: unknown) => void;
  exit?: (code: number) => void;
  logError?: (msg: string) => void;
  flushTimeoutMs?: number;
  processRef?: Pick<NodeJS.Process, "on" | "off">;
}

export function installProcessCrashHandlers(opts: ProcessCrashHandlerOptions): () => void {
  const proc = opts.processRef ?? process;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const logError = opts.logError ?? ((msg: string) => console.error(msg));
  const flushTimeoutMs = opts.flushTimeoutMs ?? 2_000;
  let handlingFatal = false;

  const handleFatal = (kind: "uncaughtException" | "unhandledRejection", err: unknown): void => {
    const rawMsg = err instanceof Error ? `${err.name}: ${err.message}${err.stack ? `\n${err.stack.slice(0, 600)}` : ""}` : errMsg(err);
    const safeMsg = redactSensitiveText(rawMsg);
    logError(`[wxtz-workstation] 致命进程异常（${kind}）：${safeMsg}`);
    if (handlingFatal) return;
    handlingFatal = true;
    try {
      opts.onFatal?.(kind, err);
    } catch (cleanupErr) {
      logError(`[wxtz-workstation] 致命异常清理失败：${redactSensitiveText(errMsg(cleanupErr))}`);
    }
    const cfg = opts.getAlertConfig();
    const alertTask = opts.alertNotifier
      .send({
        webhookUrl: cfg.webhookUrl,
        enabled: cfg.enabled,
        kind: "process_crash",
        entityKey: kind,
        severity: "critical",
        title: `无限天真 · 工作站进程致命崩溃（${kind}）`,
        message: safeMsg.slice(0, 400),
        shopId: cfg.shopId,
        bypassCooldown: true,
      })
      .then(
        () => undefined,
        (alertErr) => {
          logError(`[wxtz-workstation] 崩溃告警推送失败：${redactSensitiveText(errMsg(alertErr))}`);
        },
      );
    let timer: NodeJS.Timeout | undefined;
    const timeoutTask = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, Math.max(50, flushTimeoutMs));
      timer.unref?.();
    });
    void Promise.race([alertTask, timeoutTask]).finally(() => {
      if (timer) clearTimeout(timer);
      exit(1);
    });
  };

  const onUncaught = (err: Error) => handleFatal("uncaughtException", err);
  const onRejection = (reason: unknown) => handleFatal("unhandledRejection", reason);
  proc.on("uncaughtException", onUncaught);
  proc.on("unhandledRejection", onRejection);

  return () => {
    proc.off("uncaughtException", onUncaught);
    proc.off("unhandledRejection", onRejection);
  };
}

export function startCaffeinateGuard(opts: {
  env: NodeJS.ProcessEnv;
  isShuttingDown: () => boolean;
  onRepeatedFailure?: (detail: string) => void;
  logWarn?: (msg: string) => void;
}): { stop: () => void } {
  let caffeinateProc: ChildProcess | undefined;
  let respawnTimer: NodeJS.Timeout | undefined;
  let consecutiveFailures = 0;
  let stopped = false;
  const logWarn = opts.logWarn ?? ((msg: string) => console.warn(msg));

  const recordFailure = (reason: string) => {
    consecutiveFailures++;
    logWarn(`[wxtz-workstation] caffeinate 异常（第 ${consecutiveFailures} 次）：${reason}`);
    if (consecutiveFailures === CAFFEINATE_FAILURE_ALERT_THRESHOLD) {
      opts.onRepeatedFailure?.(`防休眠进程 caffeinate 连续失败 ${consecutiveFailures} 次（${reason}），主机可能进入休眠导致断联`);
    }
  };

  const spawnCaffeinate = () => {
    if (stopped || opts.isShuttingDown() || process.platform !== "darwin" || opts.env.WXTZ_SIM_ONLY === "1" || opts.env.WXTZ_DISABLE_CAFFEINATE === "1") {
      return;
    }
    try {
      const child = spawn("/usr/bin/caffeinate", ["-i", "-s", "-m", "-w", String(process.pid)], {
        stdio: "ignore",
        detached: false,
      });
      const startedAt = Date.now();
      child.on("error", (err) => {
        recordFailure(errMsg(err));
      });
      child.on("exit", (code, signal) => {
        if (caffeinateProc === child) caffeinateProc = undefined;
        if (stopped || opts.isShuttingDown()) return;
        if (Date.now() - startedAt < 5_000 || (code !== null && code !== 0)) {
          recordFailure(`exit code=${String(code)} signal=${String(signal)}`);
        } else {
          consecutiveFailures = 0;
        }
        if (!respawnTimer) {
          respawnTimer = setTimeout(() => {
            respawnTimer = undefined;
            spawnCaffeinate();
          }, 5_000);
          respawnTimer.unref?.();
        }
      });
      child.unref();
      caffeinateProc = child;
    } catch (err) {
      recordFailure(errMsg(err));
    }
  };

  spawnCaffeinate();

  return {
    stop: () => {
      stopped = true;
      if (respawnTimer) {
        clearTimeout(respawnTimer);
        respawnTimer = undefined;
      }
      if (caffeinateProc) {
        try {
          caffeinateProc.kill();
        } catch (err) {
          logWarn(`[wxtz-workstation] 停止 caffeinate 失败：${errMsg(err)}`);
        }
        caffeinateProc = undefined;
      }
    },
  };
}

export function attachCliLifecycleGuards(opts: {
  env: NodeJS.ProcessEnv;
  server: {
    listening: boolean;
    on: (ev: "error", cb: (err: NodeJS.ErrnoException) => void) => unknown;
    close: (cb: () => void) => unknown;
    closeIdleConnections?: () => void;
  };
  engine: {
    dispose: () => void;
    waitForIdle: (timeoutMs?: number) => Promise<void>;
    getAlertNotifier: () => WorkstationAlertNotifier;
    getConfig: () => { alertWebhookUrl?: string; alertWebhookEnabled?: boolean; doudianShopId?: string };
    recordStartupWarning: (title: string, detail: string, opts?: { severity?: "critical" | "warn"; entityKey?: string }) => void;
  };
  taskQueue: { dispose: () => void; waitForIdle: (timeoutMs?: number) => Promise<void> };
  wsHub: { closeAll: () => void };
  waitForCloudIdle: (timeoutMs?: number) => Promise<void>;
  closeTransport?: () => unknown;
  releaseInstanceLock?: () => void;
}): void {
  let shuttingDown = false;
  const caffeinateGuard = startCaffeinateGuard({
    env: opts.env,
    isShuttingDown: () => shuttingDown,
    onRepeatedFailure: (detail) =>
      opts.engine.recordStartupWarning("防休眠守护连续失败", detail, { severity: "critical", entityKey: "caffeinate" }),
  });
  installProcessCrashHandlers({
    alertNotifier: opts.engine.getAlertNotifier(),
    getAlertConfig: () => {
      const cfg = opts.engine.getConfig();
      return { webhookUrl: cfg.alertWebhookUrl, enabled: cfg.alertWebhookEnabled, shopId: cfg.doudianShopId };
    },
    onFatal: () => {
      shuttingDown = true;
      caffeinateGuard.stop();
      opts.releaseInstanceLock?.();
    },
  });
  opts.server.on("error", (err) => {
    console.error(`[wxtz-workstation] HTTP 服务监听失败（${err.code ?? err.message}）：${err.message}`);
    shuttingDown = true;
    caffeinateGuard.stop();
    opts.wsHub.closeAll();
    void Promise.resolve()
      .then(() => opts.closeTransport?.())
      .catch((e) => console.warn(`[wxtz-workstation] 关闭传输异常：${errMsg(e)}`))
      .finally(() => {
        opts.releaseInstanceLock?.();
        process.exit(1);
      });
    setTimeout(() => {
      opts.releaseInstanceLock?.();
      process.exit(1);
    }, 1000).unref();
  });
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    caffeinateGuard.stop();
    try { opts.engine.dispose(); } catch (e) { console.warn(`[wxtz-workstation] engine.dispose 异常：${errMsg(e)}`); }
    try { opts.taskQueue.dispose(); } catch (e) { console.warn(`[wxtz-workstation] taskQueue.dispose 异常：${errMsg(e)}`); }
    opts.wsHub.closeAll();
    opts.server.closeIdleConnections?.();
    const closeServer = () =>
      new Promise<void>((resolve) => {
        if (!opts.server.listening) return resolve();
        opts.server.close(() => resolve());
      });
    void closeServer()
      .then(() =>
        Promise.allSettled([
          opts.engine.waitForIdle(2_000),
          opts.taskQueue.waitForIdle(2_000),
          opts.waitForCloudIdle(2_000),
        ]),
      )
      .then(() => opts.closeTransport?.())
      .catch((e) => console.warn(`[wxtz-workstation] shutdown 清理异常：${errMsg(e)}`))
      .finally(() => {
        opts.releaseInstanceLock?.();
        process.exit(0);
      });
    setTimeout(() => {
      opts.releaseInstanceLock?.();
      process.exit(0);
    }, 3500).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}


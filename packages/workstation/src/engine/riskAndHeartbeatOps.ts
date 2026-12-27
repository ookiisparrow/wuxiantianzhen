import crypto from "node:crypto";
import { DOUDIAN_OPENAPI_ORIGIN, classifyWorkstationFault, type AlertWebhookSeverity, type EnvStage, type FrontierPushEvent } from "@wxtz/shared";
import { buildAlertCooldownKey, type WorkstationAlertDeliveryResult } from "../alertNotifier.ts";
import type { DoudianEgoCdpDriver, ReadonlyAuditSummary } from "../drivers/egoCdpDriver.ts";
import {
  assertLiveDoudianWriteAllowed, isLoopbackHttpUrl, redactSensitiveText, sanitizeExportPageUrl,
  type DoudianOutboundWriteAction, type LiveDoudianWriteTarget,
} from "../ego/riskForensics.ts";
import { errMsg } from "../fsUtils.ts";
import { LIGHT_SELF_CHECK_COOLDOWN_MS, runWorkstationSelfCheck, type SelfCheckMode, type SelfCheckReport } from "../selfCheck.ts";
import type { TaskQueueSnapshot } from "../taskQueue.ts";
import {
  BROWSER_DISCONNECT_ALERT_THRESHOLD, EXPORT_REPORT_KINDS, LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS,
  MAX_AUTO_RISK_PROBES, RISK_RECOVERY_BACKOFF_MS, RISK_RECOVERY_LONG_INTERVAL_MS,
  classifyRiskOrAuthError, type EngineContext, type RiskPauseOpts, type WorkstationExceptionCard,
} from "./autopilotTypes.ts";
import {
  CLOUD_HEARTBEAT_FAILURE_ALERT_THRESHOLD, DESKTOP_NOTIFY_COOLDOWN_MS, MAX_DESKTOP_NOTIFY_KEYS,
  buildCloudHeartbeatPayload, evaluateCloudCronStaleness, filterActiveExceptionsAfterMaintenance,
  formatAlertDeliveryRecord, isBrowserDisconnectError, isManualOnlyRiskPause,
  pruneBoundedTimestampMap,
} from "./livenessGuard.ts";

function isTransientCloudRefreshError(errOrText: unknown): boolean {
  if (errOrText !== null && typeof errOrText === "object" && "code" in errOrText && (errOrText as { code?: unknown }).code === "CLOUD_REFRESH_TRANSIENT") {
    return true;
  }
  return /\[CLOUD_REFRESH_TRANSIENT\]/i.test(errMsg(errOrText));
}

export function pushExceptionOp(ctx: EngineContext, item: Omit<WorkstationExceptionCard, "id" | "createdAt">): void {
  const { st, deps } = ctx;
  const title = redactSensitiveText(item.title), detail = redactSensitiveText(item.detail);
  const createdAt = deps.nowFn();
  const existingIdx = st.exceptions.findIndex((e) => {
    if (e.kind !== item.kind || e.title !== title) return false;
    if (item.kind === "dispatch_wal_stuck") {
      const prevKey = e.checkpointKey?.trim() || "", nextKey = item.checkpointKey?.trim() || "";
      if (prevKey || nextKey) return prevKey === nextKey;
      if (item.orderIds?.length || e.orderIds?.length) {
        const a = [...new Set((e.orderIds ?? []).map((s) => String(s).trim()).filter(Boolean))].sort().join(",");
        const b = [...new Set((item.orderIds ?? []).map((s) => String(s).trim()).filter(Boolean))].sort().join(",");
        return a === b;
      }
    }
    return true;
  });
  if (existingIdx >= 0) {
    const prev = st.exceptions[existingIdx]!;
    st.exceptions[existingIdx] = { ...item, id: prev.id, title, detail, createdAt, ...(item.orderIds ? { orderIds: [...item.orderIds] } : {}) };
    return;
  }
  st.exceptions.unshift({ ...item, title, detail, id: `exc_${crypto.randomBytes(4).toString("hex")}`, createdAt, ...(item.orderIds ? { orderIds: [...item.orderIds] } : {}) });
  while (st.exceptions.length > 30) {
    let evictIdx = -1;
    for (let i = st.exceptions.length - 1; i >= 0; i--) {
      if (st.exceptions[i]!.severity !== "critical") { evictIdx = i; break; }
    }
    if (evictIdx >= 0) st.exceptions.splice(evictIdx, 1);
    else st.exceptions.pop();
  }
}

export function recordAlertDeliveryOp(ctx: EngineContext, kind: string, res: WorkstationAlertDeliveryResult): void {
  const { st, deps } = ctx;
  const out = formatAlertDeliveryRecord(kind, res, deps.nowFn());
  if (out.action === "ignore") return;
  st.lastAlertDelivery = out.record;
  if (out.action === "sent") {
    st.exceptions = st.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "手机告警 Webhook 推送失败"));
  } else {
    ctx.log("warn", `手机告警 Webhook 推送失败（${kind}）：${out.errText}`);
    if (res.skippedReason !== "no_url" || ctx.hasCloudCredentials()) {
      ctx.pushException({
        kind: "system_error", severity: "warn", title: "手机告警 Webhook 推送失败",
        detail: `最近一次告警推送（${kind}）失败：${out.errText}。请检查飞书/企微/钉钉机器人地址与网络连通性。`,
      });
    }
  }
  ctx.emit();
}

export function notifyHumanAlertOp(
  ctx: EngineContext, kind: string, title: string, message: string,
  severity: AlertWebhookSeverity = "warn", entityKey?: string,
): void {
  const { st, deps } = ctx;
  const cooldownKey = buildAlertCooldownKey(kind, entityKey);
  if (deps.opts.notifyDesktop && st.config.desktopNotifyEnabled !== false) {
    const now = deps.nowFn();
    pruneBoundedTimestampMap(st.lastDesktopNotifyAtByKind, now, DESKTOP_NOTIFY_COOLDOWN_MS, MAX_DESKTOP_NOTIFY_KEYS);
    const lastAt = st.lastDesktopNotifyAtByKind.get(cooldownKey) ?? 0;
    if (lastAt === 0 || now - lastAt >= DESKTOP_NOTIFY_COOLDOWN_MS) {
      st.lastDesktopNotifyAtByKind.set(cooldownKey, now);
      try {
        deps.opts.notifyDesktop({ kind, title: redactSensitiveText(title), message: redactSensitiveText(message) });
      } catch (err) { ctx.log("warn", `桌面通知发送异常：${errMsg(err)}`); }
    }
  }
  void deps.alertNotifier.send({
    webhookUrl: st.config.alertWebhookUrl, enabled: st.config.alertWebhookEnabled,
    kind, ...(entityKey ? { entityKey } : {}), severity, title, message, shopId: st.config.doudianShopId,
  }).then(
    (res) => recordAlertDeliveryOp(ctx, kind, res),
    (err) => recordAlertDeliveryOp(ctx, kind, { sent: false, error: errMsg(err) }),
  );
}

export function clearBrowserDisconnectedCardsOp(ctx: EngineContext): void {
  const before = ctx.st.exceptions.length;
  ctx.st.exceptions = ctx.st.exceptions.filter((e) => e.kind !== "browser_disconnected");
  if (ctx.st.exceptions.length !== before) ctx.syncHeartbeatAfterCriticalClear();
}

export function resetBrowserFailuresOp(ctx: EngineContext): void {
  ctx.st.consecutiveBrowserFailures = 0;
  ctx.deps.alertNotifier.clearCooldown?.("browser_disconnected");
  for (const k of [...ctx.st.lastDesktopNotifyAtByKind.keys()]) {
    if (k === "browser_disconnected" || k.startsWith("browser_disconnected:")) ctx.st.lastDesktopNotifyAtByKind.delete(k);
  }
  clearBrowserDisconnectedCardsOp(ctx);
}

export function escalateBrowserDisconnectedOp(ctx: EngineContext, title: string, detail: string): void {
  ctx.pushException({ kind: "browser_disconnected", severity: "critical", title, detail });
  ctx.emit();
  if (!ctx.st.disposed && ctx.st.cloud && ctx.hasCloudCredentials()) {
    void ctx.sendCloudHeartbeat().catch((err) => { ctx.log("warn", `浏览器失联上报心跳失败：${errMsg(err)}`); });
  }
}

export function recordBrowserFailureOp(ctx: EngineContext): void {
  const { st, deps } = ctx;
  st.consecutiveBrowserFailures++;
  if (st.consecutiveBrowserFailures < BROWSER_DISCONNECT_ALERT_THRESHOLD) return;
  const summary = `浏览器已连续 ${st.consecutiveBrowserFailures} 次连接失败，请检查 ego lite 是否在线`;
  ctx.notifyHumanAlert("browser_disconnected", "无限天真 · 浏览器连续失联", summary, "critical", "ego_browser");
  if (st.disposed || st.browserRecoveryPromise) return;
  if (typeof deps.opts.egoDriver.recoverBrowserNetwork !== "function") {
    escalateBrowserDisconnectedOp(ctx, "浏览器连续失联且无自动恢复通道", summary);
    return;
  }
  ctx.log("warn", `浏览器已连续 ${st.consecutiveBrowserFailures} 次连接失败，触发自动网络自愈与浏览器重启恢复`);
  const priorRun = st.activeRunPromise;
  const run = Promise.resolve()
    .then(async () => {
      if (priorRun) await priorRun.catch((err) => { ctx.log("warn", `等待前序任务收尾后启动浏览器恢复：${errMsg(err)}`); });
      return deps.opts.egoDriver.recoverBrowserNetwork({ allowAppRestart: true });
    })
    .then((recRes) => {
      if (recRes?.recovered) {
        st.consecutiveBrowserFailures = 0;
        ctx.log("ok", `浏览器自动自愈恢复成功（阶段：${recRes.stage}）：${recRes.detail}`);
        clearBrowserDisconnectedCardsOp(ctx);
        ctx.emit();
      } else {
        const detail = recRes ? `自动自愈失败（阶段：${recRes.stage}）：${recRes.detail}` : summary;
        ctx.log("warn", `浏览器自动自愈未完全恢复：${detail}`);
        escalateBrowserDisconnectedOp(ctx, recRes?.stage === "skipped" ? "浏览器自动恢复已耗尽，待人工介入" : "浏览器连续失联且自动恢复失败", detail);
      }
    })
    .catch((err) => {
      const msg = errMsg(err);
      ctx.log("warn", `浏览器自动自愈异常：${msg}`);
      escalateBrowserDisconnectedOp(ctx, "浏览器连续失联且自动恢复异常", msg);
    })
    .finally(() => {
      if (st.browserRecoveryPromise === run) st.browserRecoveryPromise = undefined;
      ctx.fireOnIdleIfReady();
    });
  st.browserRecoveryPromise = run;
}

export async function sendTestAlertWebhookOp(ctx: EngineContext, overrideUrl?: string): Promise<WorkstationAlertDeliveryResult> {
  const res = await ctx.deps.alertNotifier.send({
    webhookUrl: overrideUrl?.trim() || ctx.st.config.alertWebhookUrl || "", enabled: true, kind: "test", severity: "info",
    title: "无限天真 · 手机推送测试", message: "工作站告警通道联通正常，后续风控熔断、高危退单或发件完成将自动推送到此。",
    shopId: ctx.st.config.doudianShopId, bypassCooldown: true,
  });
  recordAlertDeliveryOp(ctx, "test", res);
  return res;
}

export async function sendCloudHeartbeatOp(ctx: EngineContext): Promise<boolean> {
  const { st, deps } = ctx;
  if (!st.cloud || !ctx.hasCloudCredentials() || st.riskPaused?.source === "cloud") return false;
  const filteredEx = filterActiveExceptionsAfterMaintenance(st.exceptions, deps.nowFn());
  if (filteredEx.length !== st.exceptions.length) { st.exceptions = filteredEx; ctx.emit(); }
  const diskWalPending = Boolean(deps.opts.egoDriver?.hasPendingDispatchCheckpoint?.());
  const heartbeatExceptions: readonly WorkstationExceptionCard[] =
    diskWalPending && !st.exceptions.some((e) => e.kind === "dispatch_wal_stuck")
      ? [
          ...st.exceptions,
          {
            id: "disk_wal_pending_halt",
            kind: "dispatch_wal_stuck",
            severity: "critical",
            title: "磁盘存在未核销或异常发件 WAL 检查点，已阻断新发件",
            detail: "磁盘发件 WAL 未清空（界面告警已被清空或挤出），仍按 Fail-Closed 阻断发件。",
            createdAt: deps.nowFn(),
          },
        ]
      : st.exceptions;
  const hbBuilt = buildCloudHeartbeatPayload({
    shopId: st.config.doudianShopId, autopilotEnabled: st.config.autopilotEnabled, running: ctx.isRunning(),
    phase: st.phase, riskPaused: st.riskPaused,
    hasAlertWebhook: Boolean((st.config.alertWebhookUrl ?? "").trim() && st.config.alertWebhookEnabled !== false),
    exceptions: heartbeatExceptions, lastHeartbeatHadCriticalHalt: st.lastHeartbeatHadCriticalHalt,
    lastHeartbeatHadPendingHumanConfirm: st.lastHeartbeatHadPendingHumanConfirm,
    lastHeartbeatHadAlertDeliveryFailure: st.lastHeartbeatHadAlertDeliveryFailure,
    lastAlertDelivery: st.lastAlertDelivery,
  });
  try {
    const hbRes = await st.cloud.invoke("admin.workstationHeartbeat", hbBuilt.payload);
    if (st.consecutiveCloudHeartbeatFailures > 0) {
      st.consecutiveCloudHeartbeatFailures = 0;
      deps.alertNotifier.clearCooldown?.("cloud_heartbeat_failed");
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "云端心跳连续失联"));
    }
    st.lastHeartbeatHadCriticalHalt = hbBuilt.hasCriticalHalt;
    st.lastHeartbeatHadPendingHumanConfirm = hbBuilt.hasPendingHumanConfirm;
    st.lastHeartbeatHadAlertDeliveryFailure = hbBuilt.hasAlertDeliveryFailure;
    const nowHbMs = deps.nowFn();
    const cronHealth = evaluateCloudCronStaleness({ cloudCron: hbRes?.cloudCron, nowMs: nowHbMs, engineCreatedAt: deps.engineCreatedAt });
    for (const key of cronHealth.recoveredKeys) {
      deps.alertNotifier.clearCooldown?.(`cloud_cron_stale:${key}`);
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "system_error" && e.title.includes(key === "fiveMinuteWatchdog" ? "5 分钟巡检" : "整点派单")));
    }
    for (const alert of cronHealth.alerts) {
      ctx.pushException({ kind: "system_error", severity: "critical", title: alert.title, detail: alert.message });
      ctx.notifyHumanAlert("cloud_cron_stale", alert.title, alert.message, alert.severity, alert.entityKey);
    }
    const pendingCount = Number(hbRes?.pendingCancelPickupCount ?? 0);
    const pendingIds = Array.isArray((hbRes as { pendingCancelPickupPackageIds?: unknown })?.pendingCancelPickupPackageIds)
      ? (hbRes as { pendingCancelPickupPackageIds: string[] }).pendingCancelPickupPackageIds.filter((id) => typeof id === "string" && id.trim())
      : null;
    if (Number.isFinite(pendingCount) && pendingCount > 0) {
      st.cloudHasPendingCancelPickup = true;
      ctx.pruneCancelPickupCooldowns(nowHbMs);
      const allInCooldown = pendingIds && pendingIds.length > 0
        ? pendingIds.every((id) => (st.cancelPickupCooldownUntil.get(id) ?? 0) > nowHbMs)
        : st.cancelPickupCooldownUntil.size >= pendingCount && [...st.cancelPickupCooldownUntil.values()].every((until) => until > nowHbMs);
      if (
        !allInCooldown && st.config.autopilotEnabled && !ctx.isRunning() && !st.riskPaused && !st.manualStopped &&
        !st.disposed && st.config.autoCancelUnpickedRefunds !== false &&
        (st.config.channelDriver === "ego_cdp" || deps.usesBrowserForDispatch)
      ) {
        void ctx.runPendingAutoCancelsExclusive().catch((err) => ctx.log("warn", `心跳触发自动撤件失败：${errMsg(err)}`));
      }
    } else if (typeof hbRes?.pendingCancelPickupCount === "number") {
      st.cloudHasPendingCancelPickup = false;
    }
    return true;
  } catch (err) {
    const msg = errMsg(err);
    const rk = isTransientCloudRefreshError(err) ? null : classifyRiskOrAuthError(err);
    if (rk?.kind === "auth_expired" && rk.source === "cloud") {
      ctx.tripRisk("auth_expired", msg, { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" }, skipPauseIfAlreadyPaused: true });
    } else {
      st.consecutiveCloudHeartbeatFailures++;
      ctx.log("warn", `云端心跳上报失败（连续第 ${st.consecutiveCloudHeartbeatFailures} 次）：${msg}`);
      if (st.consecutiveCloudHeartbeatFailures >= CLOUD_HEARTBEAT_FAILURE_ALERT_THRESHOLD) {
        const detail = `云端心跳已连续 ${st.consecutiveCloudHeartbeatFailures} 次失败（${redactSensitiveText(msg).slice(0, 160)}），请检查云函数 API 与网络连通性`;
        ctx.pushException({ kind: "system_error", severity: "critical", title: "云端心跳连续失联", detail });
        ctx.notifyHumanAlert("cloud_heartbeat_failed", "无限天真 · 云端 API 心跳连续失联", detail, "critical", "cloud_api");
        ctx.emit();
      }
    }
    return false;
  }
}

export async function probeRiskRecoveryOp(ctx: EngineContext, opts?: { humanConfirmed?: boolean }): Promise<{ recovered: boolean; reason?: string }> {
  const { st, deps } = ctx;
  const capturedPause = st.riskPaused;
  if (!capturedPause) return { recovered: true };
  if (capturedPause.manualOnly && !opts?.humanConfirmed) return { recovered: false, reason: "manual_verify_required" };
  const nonFrontierLocked = deps.browserSession.isLocked() && deps.browserSession.getCurrentOp() !== "frontier_poll";
  if (ctx.isRunning() || st.riskProbeInFlight || Boolean(st.browserRecoveryPromise) || nonFrontierLocked) return { recovered: false, reason: "busy" };
  st.riskProbeInFlight = true;
  try {
    if (capturedPause.source === "cloud") {
      st.pendingCloudTokenRecovery = false;
      if (!st.cloud || (!st.config.cloudAdminToken.trim() && !st.config.deviceRefreshToken?.trim())) return { recovered: false, reason: "cloud_auth_expired" };
      try {
        await ctx.syncCloudSettings();
        st.pendingCloudTokenRecovery = false;
        if (st.riskPaused !== capturedPause) return { recovered: false, reason: st.riskPaused ? "superseded" : "already_cleared" };
        st.riskProbeInFlight = false;
        ctx.clearRiskPause("auto_probe");
        ctx.log("ok", "检测到云端后台登录已恢复，工作站自动恢复运行");
        ctx.emit();
        return { recovered: true };
      } catch (err) {
        if (st.pendingCloudTokenRecovery && st.riskPaused === capturedPause && st.config.cloudAdminToken.trim()) {
          st.pendingCloudTokenRecovery = false;
          st.riskProbeInFlight = false;
          ctx.log("ok", "探测期间收到新的云端后台登录凭证，自动解除暂停并恢复巡航");
          ctx.clearRiskPause("manual_resume");
          ctx.emit();
          return { recovered: true };
        }
        return { recovered: false, reason: !isTransientCloudRefreshError(err) && classifyRiskOrAuthError(err)?.kind === "auth_expired" ? "cloud_auth_expired" : "probe_error" };
      }
    }
    if (st.frontierPollPromise) {
      await st.frontierPollPromise.catch((err) => { ctx.log("warn", `风控复检前等待 Frontier 轮询结束异常：${errMsg(err)}`); });
    }
    const snap = await deps.browserSession.runExclusive("risk_recovery_probe", async (token) =>
      deps.opts.egoDriver.runDeltaProbe({ ...(opts?.humanConfirmed ? { forceRevalidateAuth: true } : {}), lockToken: token }),
    );
    if (snap?.ok && !snap.authRedirected && !snap.captchaDetected) {
      ctx.resetBrowserFailures();
      ctx.saveDeltaProbe(snap);
      if (st.riskPaused !== capturedPause) return { recovered: false, reason: st.riskPaused ? "superseded" : "already_cleared" };
      const shouldImmediatePull = st.config.autopilotEnabled && !st.disposed && ((snap.stockUpOrders ?? 0) > 0 || (snap.aftersaleWaitAuditCount ?? 0) > 0);
      st.riskProbeInFlight = false;
      ctx.clearRiskPause("auto_probe", shouldImmediatePull ? { deferWake: true } : undefined);
      ctx.log("ok", "检测到抖店验证已通过，工作站自动恢复运行");
      ctx.emit();
      if (shouldImmediatePull) {
        const t = setTimeout(() => {
          if (st.disposed || st.riskPaused || !st.config.autopilotEnabled || ctx.isRunning()) return;
          ctx.log("info", `验证恢复探针检测到待发单 ${snap.stockUpOrders ?? 0} / 待审售后 ${snap.aftersaleWaitAuditCount ?? 0}，立即触发同步`);
          void ctx.runOrdersAndStockCruise({ pullOnly: true, forceFull: true })
            .catch((err) => { ctx.log("warn", `风控恢复后立即同步订单异常：${errMsg(err)}`); })
            .finally(() => {
              if (!st.disposed && !st.riskPaused && !ctx.isRunning() && !st.riskProbeInFlight) {
                void ctx.tickDailySchedule().catch((err) => { ctx.log("warn", `风控恢复同步后触发每日排班异常：${errMsg(err)}`); });
              }
            });
        }, 0);
        t.unref?.();
      }
      return { recovered: true };
    }
    if (!snap?.authRedirected && !snap?.captchaDetected && snap?.errorDetail) ctx.log("warn", `风控复检探针接口异常：${snap.errorDetail}`);
    return {
      recovered: false,
      reason: snap?.authRedirected ? "auth_expired" : snap?.captchaDetected ? "captcha" : snap?.errorDetail ? `probe_unavailable (${snap.errorDetail})` : "probe_unavailable",
    };
  } catch (err) {
    ctx.log("warn", `风控复检探针执行异常：${errMsg(err)}`);
    return { recovered: false, reason: "probe_error" };
  } finally { st.riskProbeInFlight = false; }
}

export function scheduleNextRiskRecoveryProbeOp(ctx: EngineContext): void {
  const { st } = ctx;
  if (st.riskRecoveryTimer) { clearTimeout(st.riskRecoveryTimer); st.riskRecoveryTimer = undefined; }
  if (st.disposed || !st.riskPaused || st.riskPaused.manualOnly || !st.config.autopilotEnabled || st.config.autoResumeAfterVerify === false) return;
  if (st.riskPaused.source === "cloud" && !st.config.deviceRefreshToken?.trim()) return;
  const delayMs = st.riskRecoveryAutoProbes >= MAX_AUTO_RISK_PROBES
    ? RISK_RECOVERY_LONG_INTERVAL_MS
    : (RISK_RECOVERY_BACKOFF_MS[Math.min(st.riskRecoveryAutoProbes, RISK_RECOVERY_BACKOFF_MS.length - 1)] ?? 300_000);
  st.riskRecoveryTimer = setTimeout(() => {
    st.riskRecoveryTimer = undefined;
    if (st.disposed || !st.riskPaused || !st.config.autopilotEnabled || st.config.autoResumeAfterVerify === false) return;
    if (ctx.isRunning() || st.riskProbeInFlight) { ctx.scheduleNextRiskRecoveryProbe(); return; }
    st.riskRecoveryAutoProbes++;
    const finish = (recovered: boolean) => {
      if (recovered || !st.riskPaused) return;
      if (st.riskRecoveryAutoProbes >= MAX_AUTO_RISK_PROBES && !st.riskProbeExhaustedAlerted) {
        st.riskProbeExhaustedAlerted = true;
        ctx.log("warn", `风控自动复检已达 ${MAX_AUTO_RISK_PROBES} 次仍未恢复，已切换为每 15 分钟长间隔继续探测，请尽快人工完成验证`);
        ctx.notifyHumanAlert("risk_probe_exhausted", "无限天真 · 风控暂停超时未恢复", `风控自动复检已连续 ${MAX_AUTO_RISK_PROBES} 次未通过，已切换为每 15 分钟长间隔探测，请尽快前往浏览器完成验证`, "critical");
        ctx.emit();
      }
      ctx.scheduleNextRiskRecoveryProbe();
    };
    void probeRiskRecoveryOp(ctx).then((r) => finish(r.recovered), () => finish(false));
  }, delayMs);
  st.riskRecoveryTimer.unref?.();
}

export function assertNotRiskPausedOp(ctx: EngineContext, actionLabel: string): void {
  const paused = ctx.st.riskPaused;
  if (!paused) return;
  const label = paused.source === "cloud" ? "运营后台登录失效" : paused.kind === "auth_expired" ? "登录失效" : "安全验证";
  throw new Error(`RISK_PAUSED: 工作站处于${label}熔断暂停态（${paused.reason}），已拦截 ${actionLabel}，请先人工完成验证并解除熔断`);
}

export function resolveFirewallDoudianOriginOp(ctx: EngineContext, action?: DoudianOutboundWriteAction): string | undefined {
  if (ctx.st.config.channelDriver === "doudian_openapi" && action !== "cancel_pickup" && action !== "dispatch_submit") {
    const openApiUrl = typeof ctx.deps.opts.adapter.getOpenApiBaseUrl === "function" ? ctx.deps.opts.adapter.getOpenApiBaseUrl()?.trim() : undefined;
    return openApiUrl || DOUDIAN_OPENAPI_ORIGIN;
  }
  return ctx.deps.doudianOrigin;
}

export async function ensureCloudEnvStageResolvedOp(ctx: EngineContext): Promise<void> {
  const { st } = ctx;
  if (!st.cloud || st.resolvedCloudEnvStage !== undefined) return;
  const endpoint = st.config.cloudEndpointUrl.trim();
  if (!endpoint || isLoopbackHttpUrl(endpoint)) return;
  const ov = await st.cloud.invoke("admin.overview", {});
  ctx.recordOverviewEnvStage(ov, endpoint);
}

export function assertEngineWriteAllowedOp(
  ctx: EngineContext, action: DoudianOutboundWriteAction,
  opts?: string | { sourceCloudEndpointUrl?: string; sourceEnvStage?: EnvStage; target?: LiveDoudianWriteTarget },
): void {
  const { st } = ctx;
  ctx.assertNotRiskPaused(action);
  const parsedOpts = typeof opts === "string" ? { sourceCloudEndpointUrl: opts } : (opts ?? {});
  const currentEndpoint = st.config.cloudEndpointUrl.trim();
  const provenance = parsedOpts.sourceCloudEndpointUrl?.trim() || st.activeRunCloudEndpointUrl?.trim() || "";
  const curStage = ctx.getCloudEnvStage(), srcStage = parsedOpts.sourceEnvStage ?? st.activeRunEnvStage;
  const firewallOrigin = ctx.resolveFirewallDoudianOrigin(action);
  if (firewallOrigin) {
    const observedShopId = ctx.getObservedShopId();
    assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: currentEndpoint, ...(provenance ? { sourceCloudEndpointUrl: provenance } : {}),
      envStage: curStage, ...(srcStage ? { sourceEnvStage: srcStage } : {}), doudianOrigin: firewallOrigin,
      logicalShopId: st.config.doudianShopId,
      ...(observedShopId ? { observedShopId } : {}),
      shopProfiles: ctx.getShopProfiles(),
      shopBindings: ctx.getShopBindings(),
      action, ...(parsedOpts.target ? { target: parsedOpts.target } : {}),
    });
  }
  if (provenance && currentEndpoint && provenance !== currentEndpoint) {
    throw new Error(`CLOUD_ENDPOINT_CHANGED_MID_RUN: 安全红线拦截（${action}）：任务执行期间后台库地址发生切换，已中止本次写入以防跨库误写`);
  }
  if (srcStage && srcStage !== curStage) {
    throw new Error(`CLOUD_ENDPOINT_CHANGED_MID_RUN: 安全红线拦截（${action}）：任务执行期间后台环境（${srcStage} -> ${curStage}）发生切换，已中止本次写入以防跨库误写`);
  }
}

export function tripRiskOp(
  ctx: EngineContext, kind: "captcha" | "auth_expired", detail: string,
  opts?: { title?: string; pauseReason?: string; externalOrderId?: string; pauseOpts?: RiskPauseOpts; skipPauseIfAlreadyPaused?: boolean },
): void {
  ctx.pushException({
    kind, severity: "critical",
    title: opts?.title ?? (kind === "auth_expired" ? "抖店或后台登录已失效" : "抖店触发安全验证，自动任务已暂停"),
    detail: redactSensitiveText(detail), ...(opts?.externalOrderId ? { externalOrderId: opts.externalOrderId } : {}),
  });
  if (!opts?.skipPauseIfAlreadyPaused || !ctx.st.riskPaused) ctx.setRiskPause(kind, opts?.pauseReason ?? detail, opts?.pauseOpts);
}

export function setRiskPauseOp(ctx: EngineContext, kind: "captcha" | "auth_expired", reason: string, optsOrExportUrl?: RiskPauseOpts): void {
  const { st, deps } = ctx;
  const opts = typeof optsOrExportUrl === "string" ? { exportPageUrl: optsOrExportUrl } : (optsOrExportUrl ?? {});
  const source: "doudian" | "cloud" = opts.source ?? "doudian";
  const safeReason = redactSensitiveText(reason).trim().slice(0, 500) || "未知风控或登录异常";
  const safeExportPageUrl = opts.exportPageUrl ? sanitizeExportPageUrl(opts.exportPageUrl) : undefined;
  const ctxInfo = source === "doudian" ? deps.opts.forensics?.consumeRecentRiskContext(30_000) : undefined;
  const effectiveVerifyType = opts.verifyType ?? ctxInfo?.verifyType;
  const effectiveTriggerSource = opts.triggerSource ?? ctxInfo?.triggerSource;
  const isNonDomManualVerify = isManualOnlyRiskPause({
    kind, manualOnly: opts.manualOnly, verifyType: effectiveVerifyType,
    triggerSource: effectiveTriggerSource, reason: safeReason, ctxReason: ctxInfo?.reason,
  });
  const incident = source === "doudian"
    ? deps.opts.forensics?.recordIncident({
        kind, reason: safeReason, verifyType: effectiveVerifyType, triggerPhase: st.phase,
        triggerSource: effectiveTriggerSource, triggerPath: opts.triggerPath ?? ctxInfo?.triggerPath,
        pageUrl: opts.pageUrl ?? ctxInfo?.pageUrl ?? opts.exportPageUrl, screenshotPath: opts.screenshotPath ?? ctxInfo?.screenshotPath,
        recentLogs: st.recentLogs.slice(0, 20), config: ctx.getConfig() as unknown as Record<string, unknown>,
      })
    : undefined;
  st.riskPaused = {
    kind, ...(source === "cloud" ? { source } : {}), reason: safeReason, pausedAt: deps.nowFn(),
    ...(safeExportPageUrl ? { exportPageUrl: safeExportPageUrl } : {}),
    ...(incident?.incidentId ? { incidentId: incident.incidentId } : {}),
    ...(isNonDomManualVerify ? { manualOnly: true } : {}),
    ...(effectiveVerifyType ? { verifyType: effectiveVerifyType } : {}),
    ...(effectiveTriggerSource ? { triggerSource: effectiveTriggerSource } : {}),
  };
  st.riskRecoveryAutoProbes = 0;
  st.riskProbeExhaustedAlerted = false;
  if (st.riskClearedDailyTimer) { clearTimeout(st.riskClearedDailyTimer); st.riskClearedDailyTimer = undefined; }
  deps.opts.onRiskPausedPersist?.({ ...st.riskPaused });
  ctx.scheduleNextRiskRecoveryProbe();
  const pauseTag = source === "cloud" ? "cloud_auth_expired" : kind;
  ctx.log("error", `零重试风控熔断已触发（${pauseTag}）：${safeReason}，所有自动巡航已暂停等待人工处理`);
  const notifyTitle = source === "cloud" ? "无限天真 · 运营后台登录已过期" : kind === "captcha" ? "无限天真 · 抖店触发验证" : "无限天真 · 抖店登录已失效";
  const notifyBody = source === "cloud" ? `${safeReason}，请在运营总控台重新登录后自动恢复` : `${safeReason}，请尽快前往浏览器处理后恢复自动巡航`;
  ctx.notifyHumanAlert(`risk_${pauseTag}`, notifyTitle, notifyBody, "critical");
  if (source !== "cloud" && !st.disposed && st.config.autopilotEnabled && st.cloud && ctx.hasCloudCredentials()) {
    void ctx.sendCloudHeartbeat().catch((err) => { ctx.log("warn", `风控熔断上报心跳失败：${errMsg(err)}`); });
  }
  ctx.emit();
}

export function clearRiskPauseOp(ctx: EngineContext, recoveryMethod: "auto_probe" | "manual_resume" = "manual_resume", opts?: { deferWake?: boolean }): void {
  const { st, deps } = ctx;
  const wasDoudianRisk = Boolean(st.riskPaused && st.riskPaused.source !== "cloud");
  if (st.riskPaused?.incidentId) deps.opts.forensics?.markIncidentResolved(st.riskPaused.incidentId, recoveryMethod);
  st.riskPaused = undefined;
  st.riskRecoveryAutoProbes = 0;
  st.riskProbeExhaustedAlerted = false;
  if (st.riskRecoveryTimer) { clearTimeout(st.riskRecoveryTimer); st.riskRecoveryTimer = undefined; }
  deps.opts.onRiskPausedPersist?.(undefined);
  deps.alertNotifier.clearCooldown?.("risk");
  for (const k of [...st.lastDesktopNotifyAtByKind.keys()]) {
    if (k === "risk" || k.startsWith("risk_") || k.startsWith("risk:")) st.lastDesktopNotifyAtByKind.delete(k);
  }
  st.exceptions = st.exceptions.filter((e) => e.kind !== "auth_expired" && e.kind !== "captcha");
  ctx.log("info", recoveryMethod === "auto_probe" ? "自动复检通过，工作站解除熔断恢复巡航" : "人工已确认解除风控熔断，工作站恢复自动巡航");
  if (wasDoudianRisk && !st.disposed && st.config.autopilotEnabled && st.cloud && ctx.hasCloudCredentials()) {
    void ctx.sendCloudHeartbeat().catch((err) => { ctx.log("warn", `解除风控暂停上报心跳失败：${errMsg(err)}`); });
  }
  ctx.emit();
  if (!ctx.isRunning() && !opts?.deferWake) {
    ctx.fireOnIdleIfReady();
    if (st.riskClearedDailyTimer) clearTimeout(st.riskClearedDailyTimer);
    st.riskClearedDailyTimer = setTimeout(() => {
      st.riskClearedDailyTimer = undefined;
      if (!ctx.isRunning() && !st.riskPaused && !st.riskProbeInFlight) {
        void ctx.tickDailySchedule().catch((err) => { ctx.log("warn", `解除风控暂停后触发每日排班失败：${errMsg(err)}`); });
      }
    }, 0);
    st.riskClearedDailyTimer.unref?.();
  }
}

export async function runDeltaProbeOp(ctx: EngineContext) {
  const { st, deps } = ctx;
  ctx.assertNotRiskPaused("抖店轻探针探测");
  const nonFrontierLocked = deps.browserSession.isLocked() && deps.browserSession.getCurrentOp() !== "frontier_poll";
  if (ctx.isRunning() || st.riskProbeInFlight || Boolean(st.browserRecoveryPromise) || nonFrontierLocked) {
    const busyLabel = st.browserRecoveryPromise ? "浏览器自动自愈恢复" : st.riskProbeInFlight ? "风控复检探测" : nonFrontierLocked && !st.running ? (deps.browserSession.getCurrentOp() ?? "浏览器操作") : st.currentTaskText;
    throw new Error(`工作站正忙（当前阶段：${busyLabel}），请稍后再试`);
  }
  let snap: Awaited<ReturnType<DoudianEgoCdpDriver["runDeltaProbe"]>>;
  try {
    if (st.frontierPollPromise) {
      await st.frontierPollPromise.catch((err) => { ctx.log("warn", `轻探针前等待 Frontier 轮询结束异常：${errMsg(err)}`); });
    }
    snap = await deps.browserSession.runExclusive("delta_probe", async (token) => deps.opts.egoDriver.runDeltaProbe({ lockToken: token }));
  } catch (err) {
    if (isBrowserDisconnectError(err)) ctx.recordBrowserFailure();
    throw err;
  }
  if (!snap) return null;
  ctx.saveDeltaProbe(snap);
  if (snap.authRedirected) ctx.tripRisk("auth_expired", "轻探针检测到抖店登录已失效，请在 ego lite 中重新扫码登录", { pauseReason: "抖店轻探针检测到登录已失效" });
  else if (snap.captchaDetected) ctx.tripRisk("captcha", "轻探针检测到安全验证，请人工在浏览器中完成后恢复自动巡航", { pauseReason: "抖店轻探针检测到安全验证" });
  else {
    if (snap.ok) ctx.resetBrowserFailures();
    else ctx.recordBrowserFailure();
    ctx.emit();
  }
  return snap;
}

export async function runReadonlySixPageSweepOp(ctx: EngineContext): Promise<ReadonlyAuditSummary> {
  const { st, deps } = ctx;
  if (!st.running && !st.riskProbeInFlight) ctx.assertNotRiskPaused("readonly_sweep");
  return ctx.runExclusive("readonly_sweep", "正在旁路只读巡检抖店 6 大核心页 JSON...", async (token) => {
    const summary = await deps.opts.egoDriver.runReadonlySixPageSweep({ lockToken: token });
    ctx.resetBrowserFailures();
    st.lastReadonlySweep = summary;
    st.lastReadonlySweepAt = Date.now();
    if (summary.authRedirectedPages.length > 0) {
      ctx.tripRisk("auth_expired", "请在 ego lite 中重新扫码登录抖店后台后重试。", {
        title: `抖店登录已过期（${summary.authRedirectedPages.join("、")}）`, pauseReason: `6页巡检检测到登录过期（${summary.authRedirectedPages.join("、")}）`,
      });
    }
    if (summary.captchaPages.length > 0) {
      ctx.tripRisk("captcha", "请人工完成验证后继续。", {
        title: `抖店触发验证（${summary.captchaPages.join("、")}）`, pauseReason: `6页巡检检测到安全验证（${summary.captchaPages.join("、")}）`, skipPauseIfAlreadyPaused: true,
      });
    }
    ctx.log("ok", `6页只读巡检完成：商品 ${summary.products.length}、订单 ${summary.ordersCount}、售后 ${summary.aftersalesCount}、包裹 ${summary.parcelsCount}（实揽 ${summary.pickedUpCount} / 待揽 ${summary.pickupScheduledOnlyCount}）、地址 ${summary.addressBook.normalAddressCount}/500、账单 ${summary.billsCount}`);
    return summary;
  });
}

export async function pollFrontierPushOp(
  ctx: EngineContext,
): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[]; triggeredAction?: string; triggeredActions?: string[] }> {
  const { st, deps } = ctx;
  if (ctx.isRunning() || st.riskPaused || st.riskProbeInFlight || Boolean(st.browserRecoveryPromise) || deps.browserSession.isLocked() || st.frontierPollInFlight) {
    return { installed: st.frontierStatus.installed, wsReadyState: st.frontierStatus.wsReadyState, events: [] };
  }
  st.frontierPollInFlight = true;
  try {
    let drained!: Awaited<ReturnType<DoudianEgoCdpDriver["drainFrontierEvents"]>>;
    const pollWork = deps.browserSession
      .runExclusive("frontier_poll", async (_token) => { drained = await deps.opts.egoDriver.drainFrontierEvents(); })
      .finally(() => { if (st.frontierPollPromise === pollWork) st.frontierPollPromise = undefined; });
    st.frontierPollPromise = pollWork;
    await pollWork;
    if ((drained as { authRedirected?: boolean }).authRedirected) {
      st.frontierStatus = { ...st.frontierStatus, installed: false, wsReadyState: null };
      ctx.tripRisk("auth_expired", "AUTH_EXPIRED: Frontier 轮询检测到抖店页面跳转登录页");
      return { installed: false, wsReadyState: null, events: [] };
    }
    const prevInstalled = st.frontierStatus.installed, prevReady = st.frontierStatus.wsReadyState;
    const existingIds = new Set(st.frontierStatus.recentEvents.map((e) => e.id));
    const newlyAdded = drained.events.filter((ev) => !existingIds.has(ev.id) && (existingIds.add(ev.id), true));
    const lastEventAt = newlyAdded.length > 0 ? newlyAdded[newlyAdded.length - 1]!.ts || deps.nowFn() : st.frontierStatus.lastEventAt;
    st.frontierStatus = {
      installed: drained.installed, wsReadyState: drained.wsReadyState, ...(lastEventAt ? { lastEventAt } : {}),
      recentEvents: [...newlyAdded.slice().reverse(), ...st.frontierStatus.recentEvents].slice(0, 30),
    };
    const triggeredActions: string[] = [];
    if (!st.riskPaused && !st.manualStopped && st.config.enableFrontierPush !== false && newlyAdded.length > 0) {
      const hasExportReady = newlyAdded.some((e) => e.kind === "export_ready");
      const nowMs = deps.nowFn(), aftersaleEv = newlyAdded.find((e) => e.kind === "aftersale_alert");
      const orderEv = newlyAdded.find((e) => e.kind === "new_order" || e.kind === "urgent_ship");
      const shouldWakeAftersale = Boolean(aftersaleEv && (st.lastFrontierAftersaleWakeAt === 0 || nowMs - st.lastFrontierAftersaleWakeAt >= 60_000));
      const shouldWakeOrder = Boolean(!shouldWakeAftersale && orderEv && (st.lastFrontierCruiseWakeAt === 0 || nowMs - st.lastFrontierCruiseWakeAt >= 30_000));
      if (ctx.isRunning()) {
        if (hasExportReady) st.pendingFrontierExportWake = true;
        if (shouldWakeAftersale) st.pendingFrontierAftersaleWake = true;
        else if (shouldWakeOrder) st.pendingFrontierOrderWake = true;
      } else {
        let exportWakePromise: Promise<unknown> | null = null;
        if (hasExportReady) {
          triggeredActions.push("scan_csv_hotfolder");
          const hasPendingTasks = EXPORT_REPORT_KINDS.some((k) => Boolean(ctx.getValidPendingExportTaskId(k, nowMs)));
          ctx.log("info", hasPendingTasks ? "收到抖店 Frontier 导出就绪推送，自动续拉待完成导出任务并扫描热文件夹" : "收到抖店 Frontier 导出就绪推送，自动触发热文件夹扫描");
          exportWakePromise = (hasPendingTasks ? ctx.resumePendingExportsAndScan() : ctx.scanCsvHotFolder()).catch((err) => { ctx.log("warn", `Frontier 导出就绪触发扫描异常：${errMsg(err)}`); });
        }
        if (shouldWakeAftersale || shouldWakeOrder) {
          const runPullWake = () => {
            if (st.disposed || st.riskPaused || st.manualStopped) return;
            if (ctx.isRunning()) {
              if (shouldWakeAftersale) st.pendingFrontierAftersaleWake = true;
              else st.pendingFrontierOrderWake = true;
              return;
            }
            const wakeAt = deps.nowFn();
            if (shouldWakeAftersale) {
              st.lastFrontierAftersaleWakeAt = wakeAt;
              ctx.log("info", `收到抖店 Frontier 售后高优推送（${aftersaleEv!.summary}），立即唤醒抓单拦退`);
            } else {
              st.lastFrontierCruiseWakeAt = wakeAt;
              ctx.log("info", `收到抖店 Frontier 实时推送（${orderEv!.summary}），自动唤醒抓单拦退`);
            }
            void ctx.runOrdersAndStockCruise({ pullOnly: true }).catch((err) => { ctx.log("warn", `Frontier 实时推送唤醒抓单异常：${errMsg(err)}`); });
          };
          if (exportWakePromise) {
            if (shouldWakeAftersale || st.config.syncMode !== "scheduled_csv") {
              triggeredActions.push("sync_orders");
              void exportWakePromise.finally(() => { runPullWake(); });
            }
          } else { triggeredActions.push("sync_orders"); runPullWake(); }
        }
      }
    }
    if (newlyAdded.length > 0 || prevInstalled !== drained.installed || prevReady !== drained.wsReadyState) ctx.emit();
    return {
      installed: drained.installed, wsReadyState: drained.wsReadyState, events: drained.events,
      ...(triggeredActions.length > 0 ? { triggeredAction: triggeredActions.join("+"), triggeredActions } : {}),
    };
  } catch (err) {
    st.frontierStatus = { ...st.frontierStatus, installed: false, wsReadyState: null };
    const msg = errMsg(err), rk = classifyRiskOrAuthError(err);
    if (rk) ctx.tripRisk(rk.kind, msg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
    else if (isBrowserDisconnectError(err)) { ctx.log("warn", `Frontier 实时推送轮询失联：${msg}`); ctx.recordBrowserFailure(); }
    else if (classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") ctx.log("warn", `Frontier 实时推送轮询异常：${msg}`);
    ctx.emit();
    return { installed: false, wsReadyState: null, events: [] };
  } finally { st.frontierPollInFlight = false; }
}

export function flushDeferredFrontierWakesOp(ctx: EngineContext): void {
  const { st, deps } = ctx;
  if (st.disposed || ctx.isRunning() || st.riskPaused || st.manualStopped || st.config.enableFrontierPush === false) return;
  if (!st.pendingFrontierExportWake && !st.pendingFrontierAftersaleWake && !st.pendingFrontierOrderWake) return;
  if (st.frontierDeferredTimer) return;
  st.frontierDeferredTimer = setTimeout(() => {
    st.frontierDeferredTimer = undefined;
    if (st.disposed || ctx.isRunning() || st.riskPaused || st.manualStopped || st.config.enableFrontierPush === false) return;
    if (st.pendingFrontierExportWake) {
      st.pendingFrontierExportWake = false;
      const hasPendingTasks = EXPORT_REPORT_KINDS.some((k) => Boolean(ctx.getValidPendingExportTaskId(k)));
      void (hasPendingTasks ? ctx.resumePendingExportsAndScan() : ctx.scanCsvHotFolder()).catch((err) => { ctx.log("warn", `补跑延后 Frontier 导出唤醒异常：${errMsg(err)}`); });
      return;
    }
    if (st.pendingFrontierAftersaleWake || st.pendingFrontierOrderWake) {
      const isAftersale = st.pendingFrontierAftersaleWake;
      st.pendingFrontierAftersaleWake = false;
      st.pendingFrontierOrderWake = false;
      const wakeAt = deps.nowFn();
      if (isAftersale) st.lastFrontierAftersaleWakeAt = wakeAt;
      else st.lastFrontierCruiseWakeAt = wakeAt;
      void ctx.runOrdersAndStockCruise({ pullOnly: true }).catch((err) => { ctx.log("warn", `补跑延后 Frontier 抓单唤醒异常：${errMsg(err)}`); });
    }
  }, 0);
  st.frontierDeferredTimer.unref?.();
}

export async function runSelfCheckOp(
  ctx: EngineContext,
  opts: { mode?: SelfCheckMode; force?: boolean; queueSnapshot?: TaskQueueSnapshot; healedNotes?: string[]; nowFn?: () => number } = {},
): Promise<SelfCheckReport> {
  const { st, deps } = ctx;
  const mode: SelfCheckMode = opts.mode === "full" ? "full" : "light", nowFn = opts.nowFn ?? Date.now;
  const hasHeals = Array.isArray(opts.healedNotes) && opts.healedNotes.length > 0;
  if (mode === "light" && !opts.force && !hasHeals && st.lastSelfCheck) {
    const ttl = st.lastSelfCheck.status === "green" ? LIGHT_SELF_CHECK_COOLDOWN_MS : st.lastSelfCheck.status === "yellow" ? LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS : 0;
    if (ttl > 0 && nowFn() - st.lastSelfCheck.checkedAt < ttl) return { ...st.lastSelfCheck, fromCache: true };
  }
  return ctx.runExclusive(
    "self_check",
    mode === "full" ? "正在执行寄件全量自检（L1-L4 含真单演练）..." : "正在执行开屏寄件轻量自检（L1-L3）...",
    async (token) => {
      const activeDoudianRiskPause = st.riskPaused && st.riskPaused.source !== "cloud" ? st.riskPaused : undefined;
      const selfCheckDriver: DoudianEgoCdpDriver = activeDoudianRiskPause
        ? new Proxy(deps.opts.egoDriver, {
            get(target, prop, receiver) {
              if (prop === "probeSessionAndAddressBook") {
                return async () => ({
                  pageUrl: "", finalUrl: "", authRedirected: activeDoudianRiskPause.kind === "auth_expired",
                  captchaDetected: activeDoudianRiskPause.kind !== "auth_expired",
                  addressBook: { normalAddressCount: 0, addAddressBlockedToday: false, addresses: [] },
                });
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          })
        : deps.opts.egoDriver;
      const report = await runWorkstationSelfCheck({
        mode, channelDriver: st.config.channelDriver, getChannelDriver: () => st.config.channelDriver,
        getDoudianShopId: () => st.config.doudianShopId, usesBrowserForDispatch: deps.usesBrowserForDispatch,
        hasCloudToken: ctx.hasCloudCredentials(), cloud: st.cloud, egoDriver: selfCheckDriver,
        syncCloudSettings: async () => {
          const prevDriver = st.config.channelDriver, prevSettings = JSON.stringify(st.cloudSettings ?? null);
          const snap = await ctx.syncCloudSettings();
          if (!snap) return { drifted: false, synced: false };
          const driverChanged = st.config.channelDriver !== prevDriver;
          return {
            drifted: driverChanged || (prevSettings !== "null" && prevSettings !== JSON.stringify(st.cloudSettings ?? null)),
            synced: true, ...(driverChanged ? { note: `已自动同步渠道驱动至 ${st.config.channelDriver}` } : {}),
          };
        },
        sendCloudHeartbeat: () => ctx.sendCloudHeartbeat(), queueSnapshot: opts.queueSnapshot,
        activeCriticalExceptionCount: st.exceptions.filter((e) => e.severity === "critical" && e.kind !== "auth_expired" && e.kind !== "captcha").length,
        healedNotes: opts.healedNotes, nowFn, riskPaused: st.riskPaused ?? null, lockToken: token,
      });
      st.lastSelfCheck = report;
      let hitRiskInCheck = false;
      for (const item of report.items) {
        if (item.status !== "fail") continue;
        const itemText = `${item.summary} ${item.detail ?? ""}`;
        const rk = isTransientCloudRefreshError(itemText) ? null : classifyRiskOrAuthError(itemText);
        if (rk) {
          hitRiskInCheck = true;
          if (!activeDoudianRiskPause) {
            ctx.tripRisk(rk.kind, item.detail ? `${item.summary}（${item.detail}）` : item.summary, {
              ...(rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停" } : {}),
              pauseOpts: { source: rk.source, triggerSource: `self_check_${item.id}` }, skipPauseIfAlreadyPaused: true,
            });
          }
          break;
        }
      }
      if (!hitRiskInCheck && !activeDoudianRiskPause) {
        if (st.riskPaused && !st.riskPaused.manualOnly && report.status === "green") ctx.clearRiskPause("auto_probe", { deferWake: true });
        else if (!st.riskPaused && st.exceptions.some((e) => e.kind === "auth_expired" || e.kind === "captcha")) {
          st.exceptions = st.exceptions.filter((e) => e.kind !== "auth_expired" && e.kind !== "captcha");
        }
      }
      ctx.log(report.status === "green" ? "ok" : report.status === "yellow" ? "warn" : "error", `寄件自检完成（${mode === "full" ? "全量 L1-L4" : "轻量 L1-L3"}）：${report.summaryText}（${report.durationMs}ms）`);
      return report;
    },
  );
}

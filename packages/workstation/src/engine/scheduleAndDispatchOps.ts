import {
  classifyWorkstationFault, extractWeaverShortCode, formatCstHm, formatCstYmd, normalizeDoudianShopId,
  type DispatchWaveResult, type DoudianDispatchGroupItem, type DoudianExportReportKind, type DoudianListingDraftSpec,
  type DoudianListingResult, type ParcelsReconcileResult,
  type WeaverAddressSyncAction, type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { filterDispatchGroups } from "../domainHelpers.ts";
import { buildWalStuckExceptionPayloads } from "../drivers/dispatchWalReconciler.ts";
import { errMsg } from "../fsUtils.ts";
import {
  DispatchWalStuckError, sanitizeCloudSettings,
  type PersistedDailySchedule, type PersistedDailySlotFailure, type PersistedEnvRuntimeSlot,
} from "../stateStore.ts";
import type { WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import {
  CLOUD_SETTINGS_REFRESH_MS, DAILY_RETRY_BACKOFF_MS, DAILY_SCHEDULE_SLOTS,
  MAX_DAILY_SLOT_FAILURES, URGENT_RELAY_CHECK_INTERVAL_MS,
  classifyRiskOrAuthError, isNotFoundErr, isPosNum,
  type CloudWorkstationSettings, type DailyScheduleSlot, type DailySlotFailureState,
  type EngineContext, type EngineMutableState, type WorkstationExceptionCard,
} from "./autopilotTypes.ts";
import { assertEnginePullAllowed } from "./cruiseAndStockOps.ts";
import { consumeEngineBlastQuota, getEngineRemainingWaveAndHourQuota, recordEngineReadbackOutcome } from "./blastBreaker.ts";
import { filterActiveExceptionsAfterMaintenance } from "./livenessGuard.ts";
import { evaluateDailyRelayPlan, isUrgentGroupEligibleNow, shouldMarkReconcileDayDone } from "./scheduleBoundary.ts";

function isDispatchWaveCompletedCleanly(
  ctx: EngineContext,
  res: DispatchWaveResult | undefined,
  opts?: { dryRunReset?: boolean },
): boolean {
  const { st } = ctx;
  const hasAwaitingConfirm = Boolean(res?.awaitingConfirmWeaverIds?.length || res?.awaitingConfirmWeaverId);
  return Boolean(res)
    && !opts?.dryRunReset
    && !res!.haltedEarly
    && !(res!.unresolvedWaybillOrderIds?.length)
    && (!hasAwaitingConfirm || res!.dispatchedWeavers > 0)
    && !st.lastRunAborted
    && !st.abortRequested
    && !st.manualStopped
    && !st.riskPaused;
}

function bumpRelayFailure(ctx: EngineContext, kindLabel: "跨夜补发" | "加急接力", dateKey: string, nowMs: number): void {
  const { st } = ctx;
  if (kindLabel === "跨夜补发") {
    const nextCount = st.missedDispatchCatchupFailures.dateKey === dateKey ? st.missedDispatchCatchupFailures.count + 1 : 1;
    st.missedDispatchCatchupFailures = { dateKey, count: nextCount };
    st.missedDispatchCatchupNextRetryAt = nowMs + 15 * 60_000;
    if (nextCount >= MAX_DAILY_SLOT_FAILURES && st.missedCatchupExhaustedDateKey !== dateKey) {
      st.missedCatchupExhaustedDateKey = dateKey;
      emitRelayExhaustedOp(ctx, "跨夜补发", dateKey, nextCount);
    }
    return;
  }
  const nextCount = st.urgentRelayFailures.dateKey === dateKey ? st.urgentRelayFailures.count + 1 : 1;
  st.urgentRelayFailures = { dateKey, count: nextCount, nextRetryAt: nowMs + 15 * 60_000 };
  if (nextCount >= MAX_DAILY_SLOT_FAILURES && st.urgentRelayExhaustedDateKey !== dateKey) {
    st.urgentRelayExhaustedDateKey = dateKey;
    emitRelayExhaustedOp(ctx, "加急接力", dateKey, nextCount);
  }
}

export async function syncCloudSettingsOp(ctx: EngineContext, syncedAtMs = ctx.deps.nowFn()): Promise<CloudWorkstationSettings | null> {
  const { st, deps } = ctx;
  if (!st.cloud) return null;
  let rawSnap: unknown;
  try { rawSnap = await st.cloud.invoke("admin.getSettingsSnapshot", {}); }
  catch (err) { if (isNotFoundErr(err)) return null; throw err; }
  if (!rawSnap || typeof rawSnap !== "object") return null;
  const sanitized = sanitizeCloudSettings(rawSnap);
  const snap: CloudWorkstationSettings = sanitized ?? {};
  st.cloudSettings = snap;
  st.lastCloudSettingsSyncedAt = syncedAtMs;
  deps.opts.onCloudSettingsPersist?.(sanitized);
  const cloudDriver = snap.doudian?.driver;
  const effEntity = snap.entity?.legalEntityId ?? "sole_prop";
  if (effEntity !== "ltd" && (cloudDriver === "doudian_openapi" || st.config.channelDriver === "doudian_openapi")) {
    if (st.config.channelDriver !== "ego_cdp") {
      try {
        deps.opts.adapter.setActiveDriver("ego_cdp");
        st.config.channelDriver = "ego_cdp";
        deps.opts.onConfigPersist?.(ctx.getConfig());
      } catch (err) {
        ctx.log("warn", `个体户主体回退 ego_cdp 失败：${errMsg(err)}`);
      }
    }
    ctx.log("warn", "个体工商户主体（sole_prop）禁止启用抖店开放平台官方接口（doudian_openapi），已按 Fail-Closed 保持/回退 ego_cdp");
  } else if ((cloudDriver === "ego_cdp" || cloudDriver === "doudian_openapi") && cloudDriver !== st.config.channelDriver) {
    try {
      deps.opts.adapter.setActiveDriver(cloudDriver);
      st.config.channelDriver = cloudDriver;
      deps.opts.onConfigPersist?.(ctx.getConfig());
      ctx.log("info", `已按云端系统设置切换渠道驱动至 ${cloudDriver}`);
    } catch (err) {
      ctx.log("warn", cloudDriver === "doudian_openapi" ? "云端已切至 doudian_openapi，但本机尚未配置抖店开放平台凭证，继续使用 ego_cdp" : `同步云端渠道驱动 ${cloudDriver} 失败：${errMsg(err)}`);
    }
  }
  ctx.emit();
  return snap;
}

export function hydrateDailySlotFailuresOp(ctx: EngineContext, raw?: Partial<Record<DailyScheduleSlot, PersistedDailySlotFailure>>): void {
  ctx.st.dailySlotFailures = {};
  if (!raw) return;
  for (const slot of DAILY_SCHEDULE_SLOTS) {
    const entry = raw[slot], dateKey = typeof entry?.dateKey === "string" ? entry.dateKey.trim() : "";
    if (entry && dateKey && isPosNum(entry.failures) && isPosNum(entry.nextRetryAt)) {
      const failures = Math.floor(entry.failures);
      ctx.st.dailySlotFailures[slot] = { dateKey, failures, nextRetryAt: Math.floor(entry.nextRetryAt), exhaustedLogged: failures >= MAX_DAILY_SLOT_FAILURES };
    }
  }
}

export function serializeDailySlotFailuresOp(ctx: EngineContext): Partial<Record<DailyScheduleSlot, PersistedDailySlotFailure>> | undefined {
  const out: Partial<Record<DailyScheduleSlot, PersistedDailySlotFailure>> = {};
  for (const slot of DAILY_SCHEDULE_SLOTS) {
    const entry = ctx.st.dailySlotFailures[slot];
    if (entry && entry.dateKey && isPosNum(entry.failures) && isPosNum(entry.nextRetryAt)) {
      out[slot] = { dateKey: entry.dateKey, failures: entry.failures, nextRetryAt: entry.nextRetryAt };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function canRunDailySlotOp(ctx: EngineContext, slot: DailyScheduleSlot, dateKey: string, nowMs: number): boolean {
  const entry = ctx.st.dailySlotFailures[slot];
  if (!entry || entry.dateKey !== dateKey) {
    if (entry) { delete ctx.st.dailySlotFailures[slot]; ctx.persistDailySlotFailures(); }
    return true;
  }
  return entry.failures < MAX_DAILY_SLOT_FAILURES && nowMs >= entry.nextRetryAt;
}

export function recordDailySlotFailureOp(ctx: EngineContext, slot: DailyScheduleSlot, dateKey: string, nowMs: number): void {
  const prev = ctx.st.dailySlotFailures[slot], sameDay = prev && prev.dateKey === dateKey;
  const failures = (sameDay ? prev.failures : 0) + 1;
  const delayMs = DAILY_RETRY_BACKOFF_MS[Math.min(failures - 1, DAILY_RETRY_BACKOFF_MS.length - 1)] ?? 30 * 60_000;
  const next: DailySlotFailureState = { dateKey, failures, nextRetryAt: nowMs + delayMs, exhaustedLogged: sameDay ? Boolean(prev.exhaustedLogged) : false };
  if (failures >= MAX_DAILY_SLOT_FAILURES && !next.exhaustedLogged) {
    next.exhaustedLogged = true;
    const slotLabel = slot === "reconcile" ? "每日对账" : slot === "morning_dispatch" ? "上午定时发件" : "定时发件";
    ctx.pushException({
      kind: "daily_slot_exhausted", severity: "critical", title: `${dateKey} ${slotLabel}连续失败 ${failures} 次，当日已停跑`,
      detail: `今日 ${slotLabel}（${slot}）已连续失败 ${failures} 次并达到上限，当日不再自动重试，请排查异常后在总控台手动执行。`,
      sourcePhase: slot === "reconcile" ? "reconciling" : "dispatching",
    });
    ctx.notifyHumanAlert("daily_slot_exhausted", `无限天真 · ${slotLabel}当日已停跑`, `${dateKey} ${slotLabel}连续失败 ${failures} 次，当日不再自动重试，请人工介入排查`, "critical", `${slot}:${dateKey}`);
    ctx.log("warn", `今日定时任务（${slot}）已连续失败 ${failures} 次，当日不再自动重试，请排查后手动执行`);
    ctx.emit();
  }
  ctx.st.dailySlotFailures[slot] = next;
  ctx.persistDailySlotFailures();
}

export function announceDispatchReadyOp(ctx: EngineContext, slotLabel: string, nowMs: number, mode: "confirm_once" | "assist_fill" = "confirm_once"): void {
  const dateKey = formatCstYmd(nowMs), isAssist = mode === "assist_fill";
  ctx.pushException({
    kind: "dispatch_ready", severity: "warn",
    title: isAssist ? `${dateKey} ${slotLabel} 辅助预填已就绪，等你确认` : `${dateKey} ${slotLabel} 发件已就绪，等你确认`,
    detail: isAssist
      ? "当前是「辅助预填」档位，系统已预填但不会自动提交。请人工核对后提交，或在总控台切换为全自动补发。"
      : "当前是「确认后发」档位，系统不会自己提交。点「确认发出」后会逐位发完并回传运单。",
  });
  ctx.notifyHumanAlert(
    "dispatch_ready",
    isAssist ? "无限天真 · 辅助预填已完成，等你确认" : "无限天真 · 发件已就绪，等你确认",
    isAssist ? "已完成抖店在线寄件预填，请核对后提交或切换全自动发出" : "打开总控台点「确认发出」开始今天的发件",
    "warn", `${slotLabel}:${dateKey}`,
  );
  ctx.log("info", `${dateKey} ${slotLabel} 定时发件已就绪（${isAssist ? "辅助预填" : "确认后发"}档位，等待运营确认发出）`);
  ctx.emit();
}

export function emitRelayExhaustedOp(ctx: EngineContext, kindLabel: "跨夜补发" | "加急接力", dateKey: string, count: number): void {
  ctx.pushException({
    kind: "daily_slot_exhausted", severity: "critical", title: `${dateKey} ${kindLabel}连续失败 ${count} 次，当日已停跑`,
    detail: `今日 ${kindLabel} 已连续失败 ${count} 次并达到上限，当日不再自动重试，请排查异常后在总控台手动发件。`, sourcePhase: "dispatching",
  });
  ctx.notifyHumanAlert("daily_slot_exhausted", `无限天真 · ${kindLabel}当日已停跑`, `${dateKey} ${kindLabel}连续失败 ${count} 次，当日不再自动重试，请人工介入排查`, "critical", `${kindLabel}:${dateKey}`);
  ctx.log("warn", `今日${kindLabel}已连续失败 ${count} 次，当日不再自动重试，请排查后手动执行`);
  ctx.emit();
}

export async function tickDailyScheduleOp(
  ctx: EngineContext, nowMs = ctx.deps.nowFn(), opts?: { requireInitialCruise?: boolean },
): Promise<{ triggered: "reconcile" | "dispatch" | "none" }> {
  const { st, deps } = ctx;
  if (st.disposed || !st.config.autopilotEnabled || ctx.isRunning() || st.riskPaused) return { triggered: "none" };
  if (opts?.requireInitialCruise && !st.initialCruiseCompleted && st.cloud) {
    await ctx.runOrdersAndStockCruise({ pullOnly: true });
    if (st.disposed || st.riskPaused || st.manualStopped) return { triggered: "none" };
  }
  const filteredEx = filterActiveExceptionsAfterMaintenance(st.exceptions, nowMs);
  if (filteredEx.length !== st.exceptions.length) { st.exceptions = filteredEx; ctx.emit(); }
  let cloudSyncErr: unknown;
  if (st.cloud && (!st.cloudSettings || st.lastCloudSettingsSyncedAt === 0 || nowMs - st.lastCloudSettingsSyncedAt >= CLOUD_SETTINGS_REFRESH_MS)) {
    try { await ctx.syncCloudSettings(nowMs); } catch (err) {
      cloudSyncErr = err;
      const rk = classifyRiskOrAuthError(err);
      if (rk?.kind === "auth_expired" && rk.source === "cloud") {
        ctx.tripRisk("auth_expired", errMsg(err), { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" }, skipPauseIfAlreadyPaused: true });
        return { triggered: "none" };
      }
      const syncFailMsg = `定时排班拉取云端排产配置失败（${st.cloudSettings ? "将沿用本地缓存策略" : "无本地缓存策略"}）：${errMsg(err)}`;
      ctx.log("warn", syncFailMsg);
      ctx.pushException({ kind: "system_error", severity: st.cloudSettings ? "warn" : "critical", title: "定时排班拉取云端配置失败", detail: syncFailMsg });
      ctx.notifyHumanAlert("daily_cloud_sync_failed", "无限天真 · 定时排班云端配置拉取失败", syncFailMsg, st.cloudSettings ? "warn" : "critical");
    }
  }
  if (st.disposed || !st.config.autopilotEnabled || ctx.isRunning() || st.riskPaused) return { triggered: "none" };
  const dateKey = formatCstYmd(nowMs), hm = formatCstHm(nowMs);
  const reconcileTime = st.config.reconcileTimeCst ?? deps.defaultScheduleTimes.reconcile;
  const morningTime = st.config.morningDispatchTimeCst ?? deps.defaultScheduleTimes.morningDispatch;
  const dispatchTime = st.config.dispatchTimeCst ?? deps.defaultScheduleTimes.dispatch;
  const shipPolicy = st.cloudSettings?.doudian?.shipPolicy ?? (cloudSyncErr !== undefined ? undefined : "manual");
  const mode = st.config.autopilotMode, isConfirmOnce = mode === "confirm_once", isAssistFill = mode === "assist_fill";
  const slots: Array<{ slot: DailyScheduleSlot; result: "reconcile" | "dispatch"; enabled: boolean; slotTime: string; run: () => Promise<unknown> }> = [
    { slot: "morning_dispatch", result: "dispatch", enabled: shipPolicy === "dual" && hm >= morningTime && hm < dispatchTime, slotTime: morningTime, run: isConfirmOnce ? () => { announceDispatchReadyOp(ctx, morningTime, nowMs, "confirm_once"); return Promise.resolve(); } : () => ctx.executeDispatchWave() },
    { slot: "dispatch", result: "dispatch", enabled: Boolean(shipPolicy) && shipPolicy !== "manual" && hm >= dispatchTime, slotTime: dispatchTime, run: isConfirmOnce ? () => { announceDispatchReadyOp(ctx, dispatchTime, nowMs, "confirm_once"); return Promise.resolve(); } : () => ctx.executeDispatchWave() },
    { slot: "reconcile", result: "reconcile", enabled: st.config.autoReconcileDaily !== false && hm >= reconcileTime, slotTime: reconcileTime, run: () => ctx.reconcileParcelsAndBills() },
  ];
  for (const s of slots) {
    const alreadyDone = st.dailySuccessDateKeys[s.slot] === dateKey;
    const alreadyAnnounced = s.slot !== "reconcile" && (isConfirmOnce || isAssistFill) && st.dailyAnnouncedDateKeys[s.slot] === dateKey;
    if (!s.enabled || alreadyDone || alreadyAnnounced || !canRunDailySlotOp(ctx, s.slot, dateKey, nowMs)) continue;
    try {
      const out = await s.run();
      if (s.slot === "reconcile") {
        const rRes = out as ParcelsReconcileResult | undefined;
        const casConflicts = Number(rRes?.billCasConflictCount ?? 0) + Number(rRes?.parcelCasConflictCount ?? 0);
        if (casConflicts > 0 || st.lastRunAborted || st.abortRequested || st.manualStopped || st.riskPaused) {
          if (casConflicts > 0) {
            ctx.pushException({
              kind: "system_error", severity: "warn", title: `${dateKey} 运费账单对账存在 ${casConflicts} 笔并发冲突`,
              detail: `今日运费账单对账有 ${casConflicts} 笔 CAS 冲突，未标记当日完成，系统将自动退避重试。`, sourcePhase: "reconciling",
            });
            ctx.notifyHumanAlert("reconcile_cas_conflict", "无限天真 · 运费账单对账并发冲突", `${dateKey} 运费账单对账存在 ${casConflicts} 笔 CAS 冲突，未标记当日完成，将自动退避重试`, "warn", dateKey);
            ctx.emit();
          }
          if (!st.riskPaused) recordDailySlotFailureOp(ctx, s.slot, dateKey, nowMs);
          return { triggered: s.result };
        }
      }
      if (s.slot !== "reconcile") {
        if (isConfirmOnce) {
          if (st.dailySlotFailures[s.slot]) { delete st.dailySlotFailures[s.slot]; ctx.persistDailySlotFailures(); }
          st.dailyAnnouncedDateKeys[s.slot] = dateKey;
          return { triggered: s.result };
        }
        const dRes = out as DispatchWaveResult | undefined;
        if (isAssistFill) {
          if (!Boolean(dRes) || dRes!.haltedEarly || st.lastRunAborted || st.abortRequested || st.manualStopped || st.riskPaused) {
            if (!st.riskPaused) recordDailySlotFailureOp(ctx, s.slot, dateKey, nowMs);
            return { triggered: s.result };
          }
          if (st.dailySlotFailures[s.slot]) { delete st.dailySlotFailures[s.slot]; ctx.persistDailySlotFailures(); }
          st.dailyAnnouncedDateKeys[s.slot] = dateKey;
          announceDispatchReadyOp(ctx, s.slotTime, nowMs, "assist_fill");
          return { triggered: s.result };
        }
        const isCleanDispatch = isDispatchWaveCompletedCleanly(ctx, dRes);
        if (!isCleanDispatch) { if (!st.riskPaused) recordDailySlotFailureOp(ctx, s.slot, dateKey, nowMs); return { triggered: s.result }; }
      }
      const hadSlotFailure = Boolean(st.dailySlotFailures[s.slot]);
      delete st.dailySlotFailures[s.slot];
      if (hadSlotFailure) ctx.persistDailySlotFailures();
      const needPersist = st.dailySuccessDateKeys[s.slot] !== dateKey;
      st.dailySuccessDateKeys[s.slot] = dateKey;
      if (needPersist) ctx.persistDailySchedule();
      return { triggered: s.result };
    } catch (err) {
      if (!st.riskPaused && classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") recordDailySlotFailureOp(ctx, s.slot, dateKey, nowMs);
      throw err;
    }
  }
  if (cloudSyncErr !== undefined && !st.cloudSettings) {
    const failedSlot: DailyScheduleSlot | null = hm >= dispatchTime ? "dispatch" : hm >= morningTime ? "morning_dispatch" : null;
    if (failedSlot && st.dailySuccessDateKeys[failedSlot] !== dateKey && canRunDailySlotOp(ctx, failedSlot, dateKey, nowMs)) {
      ctx.log("warn", `发件钟点拉取云端排产配置失败且无本地缓存，计入 ${failedSlot} 槽位失败重试：${errMsg(cloudSyncErr)}`);
      recordDailySlotFailureOp(ctx, failedSlot, dateKey, nowMs);
    }
  }
  if (shipPolicy && shipPolicy !== "manual" && st.cloud && !st.disposed && !ctx.isRunning() && !st.riskPaused) {
    const yesterdayDateKey = formatCstYmd(nowMs - 24 * 3600_000);
    const hasWalLock = Boolean(deps.opts.egoDriver?.hasPendingDispatchCheckpoint?.()) || st.exceptions.some((e) => e.kind === "dispatch_wal_stuck");
    const { shouldCheckMissedCatchup, shouldCheckUrgentRelay } = evaluateDailyRelayPlan({
      nowMs, dateKey, yesterdayDateKey, hm, dispatchTime, hasWalLock, isConfirmOnce, isAssistFill,
      maxDailySlotFailures: MAX_DAILY_SLOT_FAILURES, urgentRelayIntervalMs: URGENT_RELAY_CHECK_INTERVAL_MS,
      lastUrgentRelayCheckAt: st.lastUrgentRelayCheckAt, dailySuccessDateKeys: st.dailySuccessDateKeys,
      dailyAnnouncedDateKeys: st.dailyAnnouncedDateKeys, dispatchSlotFailures: st.dailySlotFailures.dispatch,
      missedCatchupFailures: st.missedDispatchCatchupFailures, missedCatchupNextRetryAt: st.missedDispatchCatchupNextRetryAt,
      lastMissedAnnouncedDateKey: st.lastMissedDispatchAnnouncedDateKey, lastMissedCatchupDateKey: st.lastMissedDispatchCatchupDateKey,
      urgentRelayFailures: st.urgentRelayFailures,
    });
    if (shouldCheckMissedCatchup || shouldCheckUrgentRelay) {
      let fetchedGroups: DoudianDispatchGroupItem[] = [], queueFetchOk = false;
      try {
        const qRes = await st.cloud.invoke("admin.listDoudianDispatchQueue", {
          ...(st.config.doudianShopId ? { doudianShopId: st.config.doudianShopId } : {}), onlyEligibleNow: true,
        });
        fetchedGroups = Array.isArray(qRes?.groups) ? qRes.groups : [];
        queueFetchOk = true;
      } catch (err) {
        const rk = classifyRiskOrAuthError(err);
        if (rk?.kind === "auth_expired" && rk.source === "cloud") {
          ctx.tripRisk("auth_expired", errMsg(err), { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" }, skipPauseIfAlreadyPaused: true });
          return { triggered: "none" };
        }
        const qErrDetail = `定时排班拉取待发队列失败（跨夜补发与加急接力暂跳过）：${errMsg(err)}`;
        ctx.log("warn", qErrDetail);
        ctx.pushException({ kind: "system_error", severity: "warn", title: "定时排班拉取待发队列失败", detail: qErrDetail });
        ctx.notifyHumanAlert("daily_dispatch_queue_failed", "无限天真 · 待发队列拉取失败", qErrDetail, "warn");
        ctx.emit();
        fetchedGroups = [];
      }
      if (shouldCheckMissedCatchup && queueFetchOk) {
        const readyGroups = fetchedGroups.filter((g) => !g.blockedReason);
        if (readyGroups.length === 0) st.missedDispatchCatchupNextRetryAt = nowMs + 10 * 60_000;
        else {
          const todayStartMs = Date.parse(`${dateKey}T00:00:00+08:00`);
          const hasOvernightPkg = readyGroups.some((g) => (g.packages ?? []).length === 0 || (g.packages ?? []).some((p) => typeof p.dispatchEligibleAt !== "number" || p.dispatchEligibleAt < todayStartMs));
          const catchupLabel = hasOvernightPkg ? "跨夜补发" : "待发波次";
          if (isConfirmOnce) { st.lastMissedDispatchAnnouncedDateKey = dateKey; announceDispatchReadyOp(ctx, catchupLabel, nowMs, "confirm_once"); return { triggered: "dispatch" }; }
          ctx.log("info", hasOvernightPkg ? `检测到昨日（${yesterdayDateKey}）定时发件遗漏且当前有 ${readyGroups.length} 组待发分组，触发跨夜补发波次` : `检测到当前有 ${readyGroups.length} 组今日待发分组（早班尚未发件），触发待发波次`);
          try {
            const dRes = await ctx.executeDispatchWave();
            const clean = Boolean(dRes) && !dRes.haltedEarly && (isAssistFill || !(dRes.unresolvedWaybillOrderIds?.length)) && !st.lastRunAborted && !st.abortRequested && !st.manualStopped && !st.riskPaused;
            if (clean) {
              resetMissedCatchupState(st);
              if (isAssistFill) { st.lastMissedDispatchAnnouncedDateKey = dateKey; announceDispatchReadyOp(ctx, catchupLabel, nowMs, "assist_fill"); }
              else {
                st.lastMissedDispatchCatchupDateKey = dateKey;
                if (!st.dailySuccessDateKeys.dispatch || st.dailySuccessDateKeys.dispatch < yesterdayDateKey) { st.dailySuccessDateKeys.dispatch = yesterdayDateKey; ctx.persistDailySchedule(); }
              }
            } else bumpRelayFailure(ctx, "跨夜补发", dateKey, nowMs);
            return { triggered: "dispatch" };
          } catch (err) {
            if (!st.riskPaused && classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") bumpRelayFailure(ctx, "跨夜补发", dateKey, nowMs);
            throw err;
          }
        }
      }
      if (shouldCheckUrgentRelay && queueFetchOk) {
        st.lastUrgentRelayCheckAt = nowMs;
        const urgentGroups = fetchedGroups.filter((g) => isUrgentGroupEligibleNow(g, nowMs) && (isConfirmOnce || isAssistFill || st.urgentBlockedWeaverDateById.get(g.weaverId) !== dateKey));
        if (urgentGroups.length > 0) {
          const urgentSig = `${dateKey}:${urgentGroups.map((g) => `${g.weaverId}:${g.unscheduledPackageCount ?? g.packageCount ?? g.packages?.length ?? 0}`).sort().join(",")}`;
          if (isConfirmOnce) {
            if (st.lastUrgentAnnouncedSignature !== urgentSig) { st.lastUrgentAnnouncedSignature = urgentSig; announceDispatchReadyOp(ctx, "加急接力", nowMs, "confirm_once"); return { triggered: "dispatch" }; }
          } else if (!(isAssistFill && st.lastUrgentAnnouncedSignature === urgentSig)) {
            ctx.log("info", `检测到 ${urgentGroups.length} 组临期/京东加急接力待发分组（${hm} CST），触发加急发件波次`);
            try {
              const dRes = await ctx.executeDispatchWave({ urgentOnly: true, ...(!isAssistFill ? { weaverIds: urgentGroups.map((g) => g.weaverId) } : {}) });
              const clean = Boolean(dRes) && !dRes.haltedEarly && (isAssistFill || !(dRes.unresolvedWaybillOrderIds?.length)) && !st.lastRunAborted && !st.abortRequested && !st.manualStopped && !st.riskPaused;
              if (isAssistFill) {
                if (clean) { st.lastUrgentAnnouncedSignature = urgentSig; announceDispatchReadyOp(ctx, "加急接力", nowMs, "assist_fill"); }
                else bumpRelayFailure(ctx, "加急接力", dateKey, nowMs);
              } else {
                for (const d of dRes?.details ?? []) { if ((d.outcome === "blocked" || d.outcome === "awaiting_confirm") && d.weaverId) st.urgentBlockedWeaverDateById.set(d.weaverId, dateKey); }
                for (const wid of dRes?.awaitingConfirmWeaverIds ?? []) { if (wid) st.urgentBlockedWeaverDateById.set(wid, dateKey); }
                if (!clean) bumpRelayFailure(ctx, "加急接力", dateKey, nowMs);
                else { st.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 }; st.urgentRelayExhaustedDateKey = undefined; }
              }
              return { triggered: "dispatch" };
            } catch (err) {
              if (!st.riskPaused && classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") bumpRelayFailure(ctx, "加急接力", dateKey, nowMs);
              throw err;
            }
          }
        }
      }
    }
  }
  return { triggered: "none" };
}

async function ensureOpenApiAllowedForEntity(ctx: EngineContext): Promise<void> {
  if (ctx.st.config?.channelDriver !== "doudian_openapi") return;
  if (!ctx.st.cloudSettings && ctx.st.cloud) {
    await syncCloudSettingsOp(ctx);
  }
  const effEntity = ctx.st.cloudSettings?.entity?.legalEntityId ?? "sole_prop";
  if (effEntity !== "ltd") {
    throw new Error("个体工商户主体（sole_prop）或未同步确认有限责任公司（ltd）主体时禁止运行抖店开放平台官方接口（doudian_openapi），请切回 ego_cdp 或升级有限责任公司（ltd）");
  }
}

export async function createProductFromTemplateOp(ctx: EngineContext, spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
  await ensureOpenApiAllowedForEntity(ctx);
  ctx.assertNotRiskPaused("product_clone");
  const resolvedSpec = ctx.resolveListingDraftTemplate(spec);
  return ctx.runExclusive("creating_product", `正在克隆母版建品 ${resolvedSpec.skuCode}...`, async (token) => {
    await ctx.ensureCloudEnvStageResolved();
    await ctx.ensureLiveShopIdentity("商品模板新建", token);
    const skuCodes = [...new Set([resolvedSpec.skuCode, ...(resolvedSpec.skus ?? []).map((s) => s.skuCode)].map((s) => String(s ?? "").trim()).filter(Boolean))];
    ctx.assertEngineWriteAllowed("product_clone", { ...(skuCodes.length > 0 ? { target: { skuCodes } } : {}) });
    const res = await ctx.deps.opts.adapter.createProductFromTemplate(resolvedSpec, { lockToken: token });
    if (!res.ok) {
      ctx.pushException({
        kind: "listing_fallback", severity: "warn", title: `自动建品 ${spec.skuCode} 已降级为官方 .xlsx 模板`,
        detail: (res.warnings ?? []).join("；") || "请点击下方按钮下载抖店官方 Excel 建品模板手动导入。", fallbackXlsxAction: "product", skuCode: spec.skuCode,
      });
    } else {
      if (res.productId && ctx.st.cloud && res.driver !== "ego_cdp") {
        for (const skuCode of skuCodes) {
          try {
            await ctx.st.cloud.invoke("admin.bindStyleDoudianProduct", { skuCode, doudianProductId: res.productId });
          } catch (err) {
            ctx.log("warn", `建品后自动绑定款式 ${skuCode} 抖店商品 ID (${res.productId}) 失败：${errMsg(err)}`);
          }
        }
      }
      ctx.log("ok", `建品成功（${res.mode}）：${spec.skuCode} · 标题读回一致${res.productId ? ` · productId=${res.productId}` : ""}`);
    }
    return res;
  });
}

export async function executeDispatchWaveOp(ctx: EngineContext, opts?: WorkstationDispatchWaveOptions & { dryRunReset?: boolean }): Promise<DispatchWaveResult> {
  const { st, deps } = ctx;
  await ensureOpenApiAllowedForEntity(ctx);
  ctx.assertNotRiskPaused("dispatch_submit");
  return ctx.runExclusive("dispatching", "正在执行发前退单巡检与 5 锁在线寄件...", async (token) => {
    const dispatchSrc = st.config.cloudEndpointUrl.trim();
    const isAssistLocked = st.config.autopilotMode === "assist_fill" || Boolean(opts?.dryRunReset);
    const effectiveMode = isAssistLocked ? "assist_fill" : (opts?.mode ?? st.config.autopilotMode);
    const submitMode = isAssistLocked
      ? "assist_fill"
      : (effectiveMode === "confirm_once" && opts?.humanConfirmed ? "full_auto" : effectiveMode);
    const collisionConfirmedWeaverId = isAssistLocked
      ? undefined
      : (opts?.collisionConfirmedWeaverId?.trim() || (opts?.singleWeaverId && opts?.humanConfirmed ? opts.singleWeaverId : undefined));
    const isLiveWrite = effectiveMode !== "assist_fill" && !opts?.dryRunReset;
    if (isLiveWrite) {
      await ctx.ensureCloudEnvStageResolved();
      await ctx.ensureLiveShopIdentity("执行发件波次", token);
    }
    const dispatchSrcStage = st.activeRunEnvStage ?? ctx.getCloudEnvStage();
    if (isLiveWrite) ctx.assertEngineWriteAllowed("dispatch_submit", { sourceCloudEndpointUrl: dispatchSrc, sourceEnvStage: dispatchSrcStage });
    if (st.cloud && st.config.autoSkipBadAddress === false) {
      const qRes = await st.cloud.invoke("admin.listDoudianDispatchQueue", {
        ...(st.config.doudianShopId ? { doudianShopId: st.config.doudianShopId } : {}), onlyEligibleNow: !opts?.singleWeaverId && !opts?.urgentOnly,
      });
      const queuedGroups = filterDispatchGroups(qRes?.groups ?? [], opts ?? {}, deps.nowFn());
      const badGroups = queuedGroups.filter((g) => Boolean(g.blockedReason) || g.doudianAddrSyncState !== "synced" || !String(g.doudianAddressAlias ?? "").trim());
      if (badGroups.length > 0) {
        const details: NonNullable<DispatchWaveResult["details"]> = badGroups.map((g) => ({
          weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
          reason: g.blockedReason === "dirty_addr_changed" || g.doudianAddrSyncState === "dirty_addr_changed"
            ? "织女改址待同步，已按配置中止本波发件"
            : !String(g.doudianAddressAlias ?? "").trim() ? "缺少抖店发件地址别名，已按配置中止本波发件" : "织女地址尚未同步到抖店，已按配置中止本波发件",
        }));
        const summary = details.map((d) => `${d.weaverNo}: ${d.reason}`).join("；");
        const abortedRes: DispatchWaveResult = { driver: st.config.channelDriver, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: badGroups.length, haltedEarly: true, details };
        st.lastDispatch = abortedRes;
        ctx.pushException({ kind: "dispatch_blocked", severity: "warn", title: `检测到 ${badGroups.length} 位织女地址未就绪，已中止本波发件`, detail: `已关闭「有人地址不对时先发其他人」，本波未发出任何包裹：${summary}` });
        ctx.notifyHumanAlert("dispatch_blocked", "无限天真 · 发件波次已中止", `检测到 ${badGroups.length} 位织女地址异常（${summary.slice(0, 80)}），已整波暂停等待处理`, "warn", badGroups.map((g) => g.weaverId || g.weaverNo).sort().join(","));
        ctx.log("warn", `已关闭自动跳过异常地址（autoSkipBadAddress=false），检测到 ${badGroups.length} 位织女地址异常，已中止整波发件：${summary}`);
        return abortedRes;
      }
      if (isLiveWrite) ctx.assertEngineWriteAllowed("dispatch_submit", { sourceCloudEndpointUrl: dispatchSrc, sourceEnvStage: dispatchSrcStage });
    }
    if (submitMode === "full_auto" && !opts?.dryRunReset) {
      const beforeLen = st.exceptions.length;
      st.exceptions = st.exceptions.filter((e) => e.kind !== "dispatch_ready");
      if (st.exceptions.length !== beforeLen) ctx.emit();
    }
    const maxSubmissionsPerWave = isLiveWrite && submitMode === "full_auto" ? getEngineRemainingWaveAndHourQuota(ctx, "dispatch_submit") : undefined;
    if (maxSubmissionsPerWave === 0) {
      const blockedRes: DispatchWaveResult = {
        driver: st.config.channelDriver, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 1, haltedEarly: true,
        details: [{ weaverId: "blast_breaker", weaverNo: "熔断保护", outcome: "blocked", reason: "已达每小时在线寄件上限，本波已熔断跳过", blockKind: "blast_breaker_open" }],
      };
      st.lastDispatch = blockedRes;
      ctx.pushException({ kind: "dispatch_blocked", severity: "critical", title: "发件出站配额熔断已触发", detail: "本小时在线寄件数量已达上限，已拦停本波自动寄件，请核查订单异常后恢复。" });
      ctx.notifyHumanAlert("dispatch_blast_breaker", "无限天真 · 发件配额熔断", "本小时在线寄件数量已达上限，已拦停自动寄件", "critical");
      return blockedRes;
    }
    let res: DispatchWaveResult;
    try {
      const adapterOpts: WorkstationDispatchWaveOptions = {
        shouldAbort: () =>
          ctx.isAborting() ||
          (Boolean(st.activeRunCloudEndpointUrl) && st.config.cloudEndpointUrl.trim() !== st.activeRunCloudEndpointUrl) ||
          (Boolean(st.activeRunEnvStage) && ctx.getCloudEnvStage() !== st.activeRunEnvStage) ||
          (Boolean(st.activeRunDoudianShopId) && normalizeDoudianShopId(st.config.doudianShopId) !== st.activeRunDoudianShopId),
        ...opts,
        ...(maxSubmissionsPerWave !== undefined ? { maxSubmissionsPerWave } : {}),
        mode: submitMode,
        lockToken: token,
      };
      if (isAssistLocked) {
        adapterOpts.humanConfirmed = false;
        delete adapterOpts.collisionConfirmedWeaverId;
      } else if (collisionConfirmedWeaverId) {
        adapterOpts.collisionConfirmedWeaverId = collisionConfirmedWeaverId;
      } else {
        delete adapterOpts.collisionConfirmedWeaverId;
      }
      res = await deps.opts.adapter.executeDispatchWave(adapterOpts);
    } catch (err) {
      if (err instanceof DispatchWalStuckError) {
        for (const card of buildWalStuckExceptionPayloads(err.entries)) ctx.pushException(card);
        ctx.notifyHumanAlert("dispatch_wal_stuck", "无限天真 · 发件 WAL 卡单阻断", err.message, "critical", err.entries.map((e) => e.checkpointKey || `${e.weaverId}:${e.orderIds.join(",")}`).sort().join("|"));
      }
      throw err;
    }
    st.lastDispatch = res;
    if (isLiveWrite && res.dispatchedWeavers > 0) {
      consumeEngineBlastQuota(ctx, { kind: "dispatch_submit", count: res.dispatchedWeavers });
    }
    if (isLiveWrite && !opts?.dryRunReset) {
      const readbackWarnings = (res.details ?? []).filter((d) => d.outcome === "submitted" && /双快照告警|发后校验告警/.test(d.reason ?? ""));
      const unresolvedCnt = res.unresolvedWaybillOrderIds?.length ?? 0;
      const failCnt = unresolvedCnt + readbackWarnings.length;
      if (failCnt > 0) {
        recordEngineReadbackOutcome(ctx, {
          ok: false,
          failureCount: failCnt,
          reason: unresolvedCnt > 0 ? `已发 ${unresolvedCnt} 笔订单未回读到运单` : readbackWarnings[0]?.reason,
        });
      } else if (res.dispatchedWeavers > 0) {
        recordEngineReadbackOutcome(ctx, { ok: true });
      }
    }
    ctx.clearResolvedDispatchWalCardsIfDiskClean();
    if (!opts?.dryRunReset) {
      const submittedWeaverIds = new Set<string>(), submittedWeaverNos = new Set<string>();
      for (const d of res.details ?? []) { if (d.outcome === "submitted") { if (d.weaverId) submittedWeaverIds.add(d.weaverId); if (d.weaverNo) submittedWeaverNos.add(d.weaverNo); } }
      if (opts?.singleWeaverId && res.dispatchedWeavers > 0 && (!res.details || res.details.length === 0)) submittedWeaverIds.add(opts.singleWeaverId);
      if (submittedWeaverIds.size > 0 || submittedWeaverNos.size > 0) {
        for (const wid of submittedWeaverIds) st.urgentBlockedWeaverDateById.delete(wid);
        st.exceptions = st.exceptions.filter((e) => !((e.kind === "awaiting_confirm" || e.kind === "freight_over_limit" || e.kind === "dispatch_blocked") && ((e.weaverId && submittedWeaverIds.has(e.weaverId)) || (e.weaverNo && submittedWeaverNos.has(e.weaverNo)))));
      }
    }
    const blockedDetails = (res.details ?? []).filter((d) => d.outcome === "blocked");
    const hasBlockedItems = res.blockedExceptions > 0 || blockedDetails.length > 0;
    const isCleanDispatchWave = isDispatchWaveCompletedCleanly(ctx, res, opts);
    if (isCleanDispatchWave && !opts?.singleWeaverId && !(opts?.weaverIds?.length) && !opts?.urgentOnly) {
      st.exceptions = st.exceptions.filter((e) =>
        !(e.kind === "daily_slot_exhausted" && !e.detail.includes("（reconcile）")) &&
        !(!hasBlockedItems && e.kind === "dispatch_blocked" && e.sourcePhase !== "reconciling" && e.sourcePhase !== "auto_reship" && !e.title.includes("未回传运单")),
      );
      ctx.syncHeartbeatAfterCriticalClear();
      if (submitMode === "full_auto") {
        const doneMs = deps.nowFn(), doneDateKey = formatCstYmd(doneMs), doneHm = formatCstHm(doneMs);
        const morningTime = st.config.morningDispatchTimeCst ?? deps.defaultScheduleTimes.morningDispatch;
        const dispatchTime = st.config.dispatchTimeCst ?? deps.defaultScheduleTimes.dispatch;
        const shipPolicy = st.cloudSettings?.doudian?.shipPolicy ?? "manual";
        let schedChanged = false, slotFailuresChanged = false;
        if (doneHm >= dispatchTime) {
          if (st.dailySuccessDateKeys.dispatch !== doneDateKey) { st.dailySuccessDateKeys.dispatch = doneDateKey; schedChanged = true; }
          if (st.dailySlotFailures.dispatch) { delete st.dailySlotFailures.dispatch; slotFailuresChanged = true; }
          resetMissedCatchupState(st);
        } else if (shipPolicy === "dual" && doneHm >= morningTime) {
          if (st.dailySuccessDateKeys.morning_dispatch !== doneDateKey) { st.dailySuccessDateKeys.morning_dispatch = doneDateKey; schedChanged = true; }
          if (st.dailySlotFailures.morning_dispatch) { delete st.dailySlotFailures.morning_dispatch; slotFailuresChanged = true; }
        }
        if (slotFailuresChanged) ctx.persistDailySlotFailures();
        if (schedChanged) ctx.persistDailySchedule();
      }
    }
    if (res.blockedExceptions > 0 || blockedDetails.length > 0) {
      if (blockedDetails.length > 0) {
        for (const d of blockedDetails) {
          const wLabel = d.weaverNo || d.weaverId || "未知织女";
          const isFreightOverLimit = d.blockKind === "freight_over_limit" || /运费.*超过?上限|freight_over_limit|单包运费/i.test(d.reason ?? "");
          ctx.pushException({
            kind: isFreightOverLimit ? "freight_over_limit" : "dispatch_blocked", severity: "warn",
            title: isFreightOverLimit ? `织女 ${wLabel} 运费超限待拍板` : `织女 ${wLabel} 发件受阻被拦停`,
            detail: d.reason ?? (isFreightOverLimit ? "预估单包运费超过上限，请核准放行或跳过。" : "请核查退单、地址唯一性或单包运费上限。"),
            weaverId: d.weaverId, ...(d.weaverNo ? { weaverNo: d.weaverNo } : {}),
            ...(isFreightOverLimit && d.suggestedFreightFen !== undefined ? { suggestedFreightFen: d.suggestedFreightFen } : {}),
            ...(d.failedOrderIds?.length ? { orderIds: [...d.failedOrderIds] } : {}),
          });
        }
      } else ctx.pushException({ kind: "dispatch_blocked", severity: "warn", title: `本波发件有 ${res.blockedExceptions} 位织女被 5 重安全锁拦停`, detail: "请核查退单、地址唯一性或单包运费上限。" });
      const blockedSummary = blockedDetails.map((d) => `${d.weaverNo || d.weaverId}: ${d.reason ?? "受阻"}`).join("；");
      const blockedEntityKey = blockedDetails.map((d) => `${d.weaverId || d.weaverNo}:${d.blockKind ?? "blocked"}`).sort().join(",") || `count:${res.blockedExceptions}`;
      ctx.notifyHumanAlert("dispatch_blocked", "无限天真 · 发件波次有拦停项", `成功 ${res.dispatchedWeavers} 人，拦截 ${Math.max(res.blockedExceptions, blockedDetails.length)} 人（${blockedSummary.slice(0, 80) || "请在总控台查看"}）`, "warn", blockedEntityKey);
    }
    const awaitingIds = res.awaitingConfirmWeaverIds?.length ? res.awaitingConfirmWeaverIds : res.awaitingConfirmWeaverId ? [res.awaitingConfirmWeaverId] : [];
    if (awaitingIds.length > 0) {
      for (const wid of awaitingIds) {
        const hit = (res.details ?? []).find((d) => d.weaverId === wid);
        ctx.pushException({
          kind: "awaiting_confirm", severity: "warn", title: `已为 ${hit?.weaverNo ?? wid} 完成 5 锁预检，等待人工确认发出`,
          detail: "这位织女的单子有撞单风险，系统已完成 5 锁预检但不会自动提交，请在总控台点「确认发出」后自动发件并回传运单。",
          weaverId: wid, ...(hit?.weaverNo ? { weaverNo: hit.weaverNo } : {}),
        });
      }
      ctx.notifyHumanAlert("awaiting_confirm", "无限天真 · 撞单风险待确认发出", `有 ${awaitingIds.length} 位织女的单子存在撞单风险，已完成 5 锁预检，请在总控台点「确认发出」后自动发件并回传运单`, "warn", [...awaitingIds].sort().join(","));
    }
    if (res.unresolvedWaybillOrderIds && res.unresolvedWaybillOrderIds.length > 0) {
      const unresolvedIds = [...res.unresolvedWaybillOrderIds];
      ctx.pushException({
        kind: "dispatch_blocked", severity: "warn", title: `部分已发订单未回传运单，请点对账（${unresolvedIds.length} 笔）`,
        detail: `以下已发订单暂未在包裹中心回读到运单号，请点击「现在对账」补回：${unresolvedIds.join("、")}`,
        sourcePhase: "reconciling", orderIds: unresolvedIds, evidenceCopy: unresolvedIds.join("\n"),
      });
      ctx.notifyHumanAlert("waybill_unresolved", "无限天真 · 部分已发订单未回传运单", `有 ${unresolvedIds.length} 笔已发订单（${unresolvedIds.slice(0, 3).join("、")}）未回传运单，请点击「现在对账」`, "warn", [...unresolvedIds].sort().slice(0, 5).join(","));
    }
    if (!opts?.dryRunReset && res.dispatchedWeavers > 0) {
      ctx.notifyHumanAlert("dispatch_done", "无限天真 · 自动发件完成", `本波成功发件 ${res.dispatchedWeavers} 位织女，回传运单 ${res.capturedWaybills} 笔，拦截 ${res.blockedExceptions} 项`, "info");
    }
    if (!opts?.dryRunReset && !st.riskPaused && !ctx.isAborting()) await ctx.runAutoReshipIfEligible(submitMode, token);
    ctx.log("ok", `发件波次完成：成功 ${res.dispatchedWeavers} 人，回读运单 ${res.capturedWaybills} 笔，拦截 ${res.blockedExceptions} 项`);
    return res;
  });
}

export async function reconcileParcelsAndBillsOp(ctx: EngineContext): Promise<ParcelsReconcileResult> {
  const { st, deps } = ctx;
  await ensureOpenApiAllowedForEntity(ctx);
  if (!st.running && !st.riskProbeInFlight) ctx.assertNotRiskPaused("reconcile");
  return ctx.runExclusive("reconciling", "正在旁路对账包裹揽收与双笔运费账单...", async (token) => {
    await ctx.ensureLiveShopIdentity("包裹与运费对账", token);
    assertEnginePullAllowed(ctx, "reconcile_parcels");
    let res: ParcelsReconcileResult;
    try {
      res = await deps.opts.adapter.reconcileParcelsAndBills({ lockToken: token });
    } catch (err) {
      if (err instanceof DispatchWalStuckError) {
        for (const card of buildWalStuckExceptionPayloads(err.entries)) ctx.pushException(card);
        ctx.notifyHumanAlert("dispatch_wal_stuck", "无限天真 · 对账期间发件 WAL 异常阻断", err.message, "critical", err.entries.map((e) => e.checkpointKey || `${e.weaverId}:${e.orderIds.join(",")}`).sort().join("|"));
      }
      throw err;
    }
    st.lastReconcile = res;
    ctx.clearResolvedDispatchWalCardsIfDiskClean();
    if (Number(res.billCasConflictCount ?? 0) === 0 && Number(res.parcelCasConflictCount ?? 0) === 0 && !st.abortRequested && !st.riskPaused) {
      const doneMs = deps.nowFn(), doneDateKey = formatCstYmd(doneMs);
      if (shouldMarkReconcileDayDone(doneMs, st.config.reconcileTimeCst)) {
        const hadReconcileFailure = Boolean(st.dailySlotFailures.reconcile);
        delete st.dailySlotFailures.reconcile;
        if (hadReconcileFailure) ctx.persistDailySlotFailures();
        if (st.dailySuccessDateKeys.reconcile !== doneDateKey) { st.dailySuccessDateKeys.reconcile = doneDateKey; ctx.persistDailySchedule(); }
      }
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "daily_slot_exhausted" && e.detail.includes("（reconcile）")) && !(e.kind === "dispatch_blocked" && e.title.includes("未回传运单")));
      ctx.syncHeartbeatAfterCriticalClear();
    }
    ctx.notifyHumanAlert("reconcile_done", "无限天真 · 包裹与运费对账完成", `新实揽 ${res.newlyPickedUp}，签收 ${res.newlySigned}，异常 ${res.anomaliesReported}，回填运费 ${res.billsReconciled}`, "info");
    ctx.log("ok", `包裹与运费对账完成：新实揽 ${res.newlyPickedUp}，签收 ${res.newlySigned}，仅待揽 ${res.pickupScheduledOnly}，异常 ${res.anomaliesReported}，回填运费 ${res.billsReconciled}`);
    return res;
  });
}

export async function prepareWeaverAddressSyncOp(ctx: EngineContext, action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
  await ensureOpenApiAllowedForEntity(ctx);
  ctx.assertNotRiskPaused("address_sync");
  return ctx.runExclusive(
    "address_sync",
    action.kind === "prefill_new" ? `正在预填织女新址 ${action.alias ?? action.weaverId}...` : `正在 3 锁核验旧址 ${action.weaverNo}...`,
    async (token) => {
      if (!String(action.kind).startsWith("verify_")) {
        await ctx.ensureCloudEnvStageResolved();
        await ctx.ensureLiveShopIdentity("织女地址同步", token);
        const weaverNos = [...new Set([String(action.weaverNo ?? "").trim(), "alias" in action ? (extractWeaverShortCode(action.alias ?? "") ?? "") : ""].filter(Boolean))];
        ctx.assertEngineWriteAllowed("address_sync", { ...(weaverNos.length > 0 ? { target: { weaverNos } } : {}) });
      }
      const res = await ctx.deps.opts.adapter.prepareWeaverAddressSync(action, { lockToken: token });
      ctx.log(
        res.readyForSmsInput || res.syncedDirectly || res.safeToDelete ? "ok" : "warn",
        action.kind === "prefill_new"
          ? res.syncedDirectly ? "抖店新址已通过接口直接创建完成" : res.readyForSmsInput ? "抖店新址弹窗已预填完毕，等待运营输入短信验证码" : `新址预填拦截：${res.blockReason ?? "失败"}`
          : res.safeToDelete ? `旧址 ${action.weaverNo} 通过 3 重安全锁，可安全删除` : `旧址 ${action.weaverNo} 禁止删除：${res.blockReason ?? "未过 3 锁"}`,
      );
      return res;
    },
  );
}

export type EnvRuntimeSlotExtra = {
  exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
  pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
};

export function buildDailySuccessDateKeys(sched?: PersistedDailySchedule): EngineMutableState["dailySuccessDateKeys"] {
  return {
    ...(sched?.lastReconcileDateKey ? { reconcile: sched.lastReconcileDateKey } : {}),
    ...(sched?.lastMorningDispatchDateKey ? { morning_dispatch: sched.lastMorningDispatchDateKey } : {}),
    ...(sched?.lastDispatchDateKey ? { dispatch: sched.lastDispatchDateKey } : {}),
  };
}

export function hydrateSyncedTargetStock(target: Map<string, number>, raw?: Record<string, number>): void {
  if (!raw) return;
  for (const [sku, qty] of Object.entries(raw)) {
    const cleanSku = String(sku ?? "").trim().toUpperCase();
    if (cleanSku && typeof qty === "number" && Number.isFinite(qty) && qty >= 0) target.set(cleanSku, Math.floor(qty));
  }
}

export function resetMissedCatchupState(st: EngineMutableState, clearKeys = false): void {
  st.missedDispatchCatchupNextRetryAt = 0;
  st.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
  st.missedCatchupExhaustedDateKey = undefined;
  if (clearKeys) {
    st.lastMissedDispatchCatchupDateKey = undefined;
    st.lastMissedDispatchAnnouncedDateKey = undefined;
  }
}

export function resetUrgentRelayState(st: EngineMutableState, scope: "failures" | "check" | "all"): void {
  if (scope === "check" || scope === "all") {
    st.lastUrgentRelayCheckAt = 0;
    st.lastUrgentAnnouncedSignature = undefined;
  }
  if (scope === "failures" || scope === "all") {
    st.urgentBlockedWeaverDateById.clear();
    st.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 };
    st.urgentRelayExhaustedDateKey = undefined;
  }
}

export function resetEnvironmentTransientStateOp(
  ctx: EngineContext,
  targetStage: "prod" | "local",
  opts?: { fromStage?: "prod" | "local"; deferScheduleWake?: boolean },
): { clearedExceptionsCount: number; resetDailySlots: boolean } {
  const { st } = ctx;
  const hadSlotFailures = Object.keys(st.dailySlotFailures).length > 0;
  st.dailySlotFailures = {};
  if (hadSlotFailures) ctx.persistDailySlotFailures();
  resetMissedCatchupState(st);
  const isDoudianOnlyPause = st.riskPaused?.source === "doudian";
  const beforeCount = st.exceptions.length;
  st.exceptions = st.exceptions.filter((e) => {
    if (e.kind === "daily_slot_exhausted") return false;
    if (e.kind === "auth_expired" && !isDoudianOnlyPause) return false;
    if (
      e.kind === "system_error" &&
      (e.sourcePhase === "sync_orders" || e.sourcePhase === "reconciling" || e.sourcePhase === "sync_stock" ||
        /fetch failed|ECONNREFUSED|Cloud HTTP|127\.0\.0\.1|localhost/i.test(e.detail))
    ) return false;
    return true;
  });
  let clearedExceptionsCount = beforeCount - st.exceptions.length;
  const envScopedBizKinds = new Set<WorkstationExceptionCard["kind"]>([
    "making_refund_alert", "dispatch_ready", "awaiting_confirm", "freight_over_limit", "dispatch_blocked",
  ]);
  if (targetStage === "local" && opts?.fromStage === "prod") {
    st.stashedProdExceptions = st.exceptions.filter((e) => envScopedBizKinds.has(e.kind)).map((e) => ({ ...e }));
    st.exceptions = st.exceptions.filter((e) => !envScopedBizKinds.has(e.kind));
  } else if (targetStage === "prod" && st.stashedProdExceptions !== null) {
    if (opts?.fromStage !== "prod") {
      const beforeLocalPrune = st.exceptions.length;
      st.exceptions = st.exceptions.filter((e) => !envScopedBizKinds.has(e.kind));
      clearedExceptionsCount += beforeLocalPrune - st.exceptions.length;
    }
    const existingIds = new Set(st.exceptions.map((e) => e.id));
    for (const saved of st.stashedProdExceptions) {
      if (!existingIds.has(saved.id)) { st.exceptions.push({ ...saved }); existingIds.add(saved.id); }
    }
    st.stashedProdExceptions = null;
  }
  if (st.riskPaused?.source === "cloud") {
    const preservedCaptchas = st.exceptions.filter((e) => e.kind === "captcha");
    ctx.clearRiskPause("manual_resume", { deferWake: opts?.deferScheduleWake === true });
    const existingIds = new Set(st.exceptions.map((e) => e.id));
    for (const cap of preservedCaptchas) {
      if (!existingIds.has(cap.id)) st.exceptions.push(cap);
    }
  }
  ctx.log("info", `已切换云端环境至 ${targetStage}，清理 ${clearedExceptionsCount} 条瞬态异常并重置当日槽位锁`);
  ctx.emit();
  return { clearedExceptionsCount, resetDailySlots: true };
}

export function exportEnvironmentRuntimeSlotOp(ctx: EngineContext): Omit<PersistedEnvRuntimeSlot, "syncCursors"> & EnvRuntimeSlotExtra {
  const { st } = ctx;
  const slotFailures = serializeDailySlotFailuresOp(ctx);
  const dailySchedule: NonNullable<PersistedEnvRuntimeSlot["dailySchedule"]> = {
    ...(st.dailySuccessDateKeys.reconcile ? { lastReconcileDateKey: st.dailySuccessDateKeys.reconcile } : {}),
    ...(st.dailySuccessDateKeys.morning_dispatch ? { lastMorningDispatchDateKey: st.dailySuccessDateKeys.morning_dispatch } : {}),
    ...(st.dailySuccessDateKeys.dispatch ? { lastDispatchDateKey: st.dailySuccessDateKeys.dispatch } : {}),
  };
  const syncedStock = Object.fromEntries(st.lastSyncedTargetStockBySku.entries());
  return {
    ...(Object.keys(dailySchedule).length > 0 ? { dailySchedule } : {}),
    ...(slotFailures ? { dailySlotFailures: slotFailures } : {}),
    ...(st.lastDeltaProbe ? { lastDeltaProbe: { ...st.lastDeltaProbe } } : {}),
    ...(st.lastAutoStockCruiseAt > 0 ? { lastAutoStockCruiseAt: st.lastAutoStockCruiseAt } : {}),
    ...(Object.keys(syncedStock).length > 0 ? { lastSyncedTargetStockBySku: syncedStock } : {}),
    ...(st.cloudSettings ? { cloudSettings: { ...st.cloudSettings } } : {}),
    ...(Object.keys(st.processedCsvHashes).length > 0 ? { processedCsvHashes: { ...st.processedCsvHashes } } : {}),
    ...(Object.keys(st.exportCooldownUntil).length > 0 ? { exportCooldownUntil: { ...st.exportCooldownUntil } } : {}),
    ...(Object.keys(st.pendingExportTasks).length > 0 ? { pendingExportTasks: { ...st.pendingExportTasks } } : {}),
    ...(Object.keys(st.pendingExportTaskMeta).length > 0 ? { pendingExportTaskMeta: { ...st.pendingExportTaskMeta } } : {}),
  };
}

export function swapEnvironmentRuntimeSlotOp(ctx: EngineContext, slot?: PersistedEnvRuntimeSlot & EnvRuntimeSlotExtra): void {
  const { st } = ctx;
  st.dailySuccessDateKeys = buildDailySuccessDateKeys(slot?.dailySchedule);
  hydrateDailySlotFailuresOp(ctx, slot?.dailySlotFailures);
  st.dailyAnnouncedDateKeys = {};
  resetMissedCatchupState(st, true);
  resetUrgentRelayState(st, "all");
  st.cancelPickupCooldownUntil.clear();
  st.cloudHasPendingCancelPickup = false;
  st.hasPendingAutoCancelRetry = false;
  st.cloudSettings = slot?.cloudSettings ? sanitizeCloudSettings(slot.cloudSettings) : undefined;
  st.lastCloudSettingsSyncedAt = 0;
  st.processedCsvHashes = { ...(slot?.processedCsvHashes ?? {}) };
  st.exportCooldownUntil = { ...(slot?.exportCooldownUntil ?? {}) };
  st.pendingExportTasks = { ...(slot?.pendingExportTasks ?? {}) };
  st.pendingExportTaskMeta = { ...(slot?.pendingExportTaskMeta ?? {}) };
  st.lastHotFolderScan = undefined;
  st.lastDeltaProbe = slot?.lastDeltaProbe ? { ...slot.lastDeltaProbe } : undefined;
  st.lastSyncedDeltaProbe = undefined;
  st.lastAutoStockCruiseAt = typeof slot?.lastAutoStockCruiseAt === "number" && slot.lastAutoStockCruiseAt > 0 ? slot.lastAutoStockCruiseAt : 0;
  st.nextAutoStockCruiseAt = st.lastAutoStockCruiseAt > 0 ? st.lastAutoStockCruiseAt + 60 * 60_000 : 0;
  st.lastSyncedTargetStockBySku.clear();
  hydrateSyncedTargetStock(st.lastSyncedTargetStockBySku, slot?.lastSyncedTargetStockBySku);
  ctx.emit();
}

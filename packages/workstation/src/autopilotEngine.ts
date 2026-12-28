import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  inferEnvStageFromUrl,
  loadDoudianShopProfilesFromEnv,
  maskAlertWebhookUrl,
  normalizeDoudianShopId,
  parseEnvStage,
  resolveDoudianGoldenTemplate,
  resolveDoudianShopRole,
  type AlertWebhookSeverity,
  type DispatchWaveResult,
  type DoudianDeltaProbeSnapshot,
  type DoudianDriftBreakerModuleEntry,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianGoldenTemplateTarget,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type DoudianShopProfile,
  type DriftModuleKey,
  type EnvStage,
  type FrontierPushEvent,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
  type WorkstationRuntimeMode,
} from "@wxtz/shared";
import { WorkstationAlertNotifier, type WorkstationAlertDeliveryResult } from "./alertNotifier.ts";
import { BrowserSession, type BrowserLockToken } from "./browserSession.ts";
import type { CsvHotFolderScanResult } from "./csvHotFolder.ts";
import { buildWalStuckExceptionPayloads } from "./drivers/dispatchWalReconciler.ts";
import type { ReadonlyAuditSummary, WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import {
  buildActiveShopProfileSnapshot,
  findDoudianShopProfile,
  isLoopbackHttpUrl,
  redactSensitiveText,
  resolveWorkstationRuntimeMode,
  type ActiveShopProfileSnapshot,
} from "./ego/riskForensics.ts";
import { createAddressAutoSyncState } from "./engine/addressAutoSync.ts";
import {
  BOOL_CONFIG_KEY_SET,
  CLOUD_HEARTBEAT_INTERVAL_MS,
  EXPORT_REPORT_KINDS,
  POS_INT_CONFIG_KEY_SET,
  SELF_CHECK_RELEVANT_KEYS,
  TIME_CST_CONFIG_KEY_SET,
  VALID_TIME_CST_RE,
  classifyRiskOrAuthError,
  isPosNum,
  type AutoReshipTasksResult,
  type CloudWorkstationSettings,
  type DailyScheduleSlot,
  type DailySlotFailureState,
  type EngineContext,
  type EngineMutableState,
  type RiskPauseOpts,
  type WorkstationAutopilotEngineOptions,
  type WorkstationAutopilotMode,
  type WorkstationConfig,
  type WorkstationExceptionCard,
  type WorkstationLogEntry,
  type WorkstationStateSnapshot,
} from "./engine/autopilotTypes.ts";
import {
  assertEnginePullAllowed,
  clearResolvedDispatchWalCardsIfDiskCleanOp,
  getValidPendingExportTaskIdOp,
  processPendingAutoCancelsOp,
  resumePendingExportsAndScanOp,
  runAutoReshipIfEligibleOp,
  runOrdersAndStockCruiseOp,
  runSafeStockCruiseOp,
  scanCsvHotFolderOp,
  setEngineHotFolderPolicy,
  triggerExportAndIngestOp,
  type EngineHotFolderPolicy,
} from "./engine/cruiseAndStockOps.ts";
import { isBrowserDisconnectError, isCriticalHaltException } from "./engine/livenessGuard.ts";
import {
  assertEngineWriteAllowedOp,
  assertNotRiskPausedOp,
  clearRiskPauseOp,
  ensureCloudEnvStageResolvedOp,
  flushDeferredFrontierWakesOp,
  notifyHumanAlertOp,
  pollFrontierPushOp,
  probeRiskRecoveryOp,
  pushExceptionOp,
  recordAlertDeliveryOp,
  recordBrowserFailureOp,
  resetBrowserFailuresOp,
  resolveFirewallDoudianOriginOp,
  runDeltaProbeOp,
  runReadonlySixPageSweepOp,
  runSelfCheckOp,
  scheduleNextRiskRecoveryProbeOp,
  sendCloudHeartbeatOp,
  sendTestAlertWebhookOp,
  setRiskPauseOp,
  tripRiskOp,
} from "./engine/riskAndHeartbeatOps.ts";
import {
  createProductFromTemplateOp,
  executeDispatchWaveOp,
  hydrateDailySlotFailuresOp,
  prepareWeaverAddressSyncOp,
  reconcileParcelsAndBillsOp,
  serializeDailySlotFailuresOp,
  syncCloudSettingsOp,
  tickDailyScheduleOp,
} from "./engine/scheduleAndDispatchOps.ts";
import { errMsg } from "./fsUtils.ts";
import { getActiveDriftBreakerEntry } from "./edgePackLoader.ts";
import { collectExpiredCooldownKeys } from "./kernel/dispatchReship.kernel.ts";
import { generateProductImportXlsx, writeFallbackXlsxToDisk } from "./xlsxFallback.ts";
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "./rules/shipDefaults.ts";
import type { SelfCheckMode, SelfCheckReport } from "./selfCheck.ts";
import { DispatchWalStuckError, sanitizeCloudSettings, type DispatchWalStuckEntry, type PersistedEnvRuntimeSlot } from "./stateStore.ts";
import type { TaskQueueSnapshot } from "./taskQueue.ts";
import type { WorkstationDispatchWaveOptions } from "./writers/dispatchWriter.ts";

export type {
  CloudWorkstationSettings,
  ProdSwitchStatusSnapshot,
  WorkstationAutopilotEngineOptions,
  WorkstationAutopilotMode,
  WorkstationConfig,
  WorkstationExceptionCard,
  WorkstationLogEntry,
  WorkstationStateSnapshot,
} from "./engine/autopilotTypes.ts";

const DEFAULT_RECONCILE_TIME_CST = "09:30";
const DEFAULT_MORNING_DISPATCH_TIME_CST = "10:30";
const DEFAULT_DISPATCH_TIME_CST = "15:30";

export class WorkstationAutopilotEngine {
  private readonly opts: WorkstationAutopilotEngineOptions;
  private readonly nowFn: () => number;
  private readonly usesBrowserForDispatch: boolean;
  private readonly doudianOrigin?: string;
  private readonly alertNotifier: WorkstationAlertNotifier;
  private readonly browserSession: BrowserSession;
  private readonly engineCreatedAt: number;
  private readonly st: EngineMutableState;
  private readonly ctx: EngineContext;

  private get cloud(): WorkstationCloudClient | undefined { return this.st.cloud; }
  private set cloud(v: WorkstationCloudClient | undefined) { this.st.cloud = v; }
  private get exceptions(): WorkstationExceptionCard[] { return this.st.exceptions; }
  private set exceptions(v: WorkstationExceptionCard[]) { this.st.exceptions = v; }
  private get dailySlotFailures(): Partial<Record<DailyScheduleSlot, DailySlotFailureState>> { return this.st.dailySlotFailures; }
  private set dailySlotFailures(v: Partial<Record<DailyScheduleSlot, DailySlotFailureState>>) { this.st.dailySlotFailures = v; }
  private get consecutiveBrowserFailures(): number { return this.st.consecutiveBrowserFailures; }
  private set consecutiveBrowserFailures(v: number) { this.st.consecutiveBrowserFailures = v; }
  private get riskRecoveryTimer(): NodeJS.Timeout | undefined { return this.st.riskRecoveryTimer; }
  private set riskRecoveryTimer(v: NodeJS.Timeout | undefined) { this.st.riskRecoveryTimer = v; }
  private get heartbeatTimer(): NodeJS.Timeout | undefined { return this.st.heartbeatTimer; }
  private set heartbeatTimer(v: NodeJS.Timeout | undefined) { this.st.heartbeatTimer = v; }
  private get timer(): NodeJS.Timeout | undefined { return this.st.timer; }
  private set timer(v: NodeJS.Timeout | undefined) { this.st.timer = v; }
  private get dailyClockTimer(): NodeJS.Timeout | undefined { return this.st.dailyClockTimer; }
  private set dailyClockTimer(v: NodeJS.Timeout | undefined) { this.st.dailyClockTimer = v; }
  private get cancelPickupCooldownUntil(): Map<string, number> { return this.st.cancelPickupCooldownUntil; }

  constructor(opts: WorkstationAutopilotEngineOptions) {
    this.opts = opts;
    this.nowFn = opts.nowFn ?? Date.now;
    this.engineCreatedAt = this.nowFn();
    this.usesBrowserForDispatch = opts.usesBrowserForDispatch ?? true;
    this.doudianOrigin = opts.doudianOrigin ?? (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || undefined);
    this.alertNotifier = opts.alertNotifier ?? new WorkstationAlertNotifier({ nowFn: this.nowFn, onDelivery: (k, res) => this.recordAlertDelivery(k, res) });
    const driverSession = typeof opts.egoDriver.getBrowserSession === "function" ? opts.egoDriver.getBrowserSession() : undefined;
    if (opts.browserSession && driverSession && opts.browserSession !== driverSession) {
      throw new Error("BROWSER_SESSION_SPLIT_OWNER: WorkstationAutopilotEngine 与 DoudianEgoCdpDriver 必须共享同一个 BrowserSession");
    }
    this.browserSession = opts.browserSession ?? driverSession ?? new BrowserSession({ nowFn: this.nowFn });

    const pendingExportTasks = { ...(opts.initialPendingExportTasks ?? {}) };
    const pendingExportTaskMeta: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>> = {};
    for (const k of EXPORT_REPORT_KINDS) {
      const tid = pendingExportTasks[k]?.trim();
      const meta = opts.initialPendingExportTaskMeta?.[k];
      if (tid) {
        pendingExportTaskMeta[k] = meta && meta.taskId === tid && isPosNum(meta.createdAt)
          ? { taskId: tid, createdAt: meta.createdAt }
          : { taskId: tid, createdAt: this.engineCreatedAt };
      }
    }
    const lastSyncedTargetStockBySku = new Map<string, number>();
    if (opts.initialLastSyncedTargetStockBySku) {
      for (const [sku, qty] of Object.entries(opts.initialLastSyncedTargetStockBySku)) {
        const cleanSku = String(sku ?? "").trim().toUpperCase();
        if (cleanSku && typeof qty === "number" && Number.isFinite(qty) && qty >= 0) {
          lastSyncedTargetStockBySku.set(cleanSku, Math.floor(qty));
        }
      }
    }
    const initialStockCruiseAt = isPosNum(opts.initialLastAutoStockCruiseAt) ? opts.initialLastAutoStockCruiseAt : 0;

    this.st = {
      config: {
        channelDriver: opts.adapter.driverKind, autopilotEnabled: false, autopilotMode: "confirm_once",
        syncIntervalMin: 20, enableAutoStockCruise: true, doudianShopId: "D1",
        primaryCarrier: DEFAULT_PRIMARY_CARRIER, fallbackCarrier: DEFAULT_FALLBACK_CARRIER, maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
        templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId, leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "",
        reconcileTimeCst: DEFAULT_RECONCILE_TIME_CST, morningDispatchTimeCst: DEFAULT_MORNING_DISPATCH_TIME_CST, dispatchTimeCst: DEFAULT_DISPATCH_TIME_CST,
        syncMode: "auto", ...(opts.defaultHotFolderDir ? { csvHotFolderDir: opts.defaultHotFolderDir } : {}),
        onlinePostDirectRpc: true, enableFrontierPush: true, autoCancelUnpickedRefunds: true,
        autoSkipBadAddress: true, autoResumeAfterVerify: true, autoReconcileDaily: true, desktopNotifyEnabled: true,
        alertWebhookUrl: "", alertWebhookEnabled: true, prodEndpointLocked: true, ...opts.initialConfig,
      },
      cloud: opts.cloud, running: false, abortRequested: false, manualStopped: false, lastRunAborted: false, disposed: false,
      riskProbeInFlight: false, pendingCloudTokenRecovery: false, riskRecoveryAutoProbes: 0, riskProbeExhaustedAlerted: false,
      frontierPollInFlight: false, lastOverflowAt: 0,
      pendingFrontierExportWake: false, pendingFrontierAftersaleWake: false, pendingFrontierOrderWake: false,
      consecutiveBrowserFailures: 0, consecutiveDeferredUnpairedScans: 0, dailySlotFailures: {},
      phase: "idle", currentTaskText: "待命（随时响应总控台指令或定时巡航）",
      cloudSettings: opts.initialCloudSettings ? sanitizeCloudSettings(opts.initialCloudSettings) : undefined, lastCloudSettingsSyncedAt: 0,
      riskPaused: opts.initialRiskPaused ? { ...opts.initialRiskPaused } : undefined, lastDeltaProbe: opts.initialDeltaProbe,
      frontierStatus: { installed: false, wsReadyState: null, recentEvents: [] },
      processedCsvHashes: { ...(opts.initialProcessedCsvHashes ?? {}) }, exportCooldownUntil: { ...(opts.initialExportCooldowns ?? {}) },
      pendingExportTasks, pendingExportTaskMeta, hasPendingAutoCancelRetry: false, cloudHasPendingCancelPickup: false,
      lastHeartbeatHadCriticalHalt: false, lastHeartbeatHadPendingHumanConfirm: false, lastHeartbeatHadAlertDeliveryFailure: false, consecutiveCloudHeartbeatFailures: 0,
      exceptions: [], recentLogs: [], stashedProdExceptions: null,
      lastFrontierCruiseWakeAt: 0, lastFrontierAftersaleWakeAt: 0,
      lastAutoStockCruiseAt: initialStockCruiseAt, nextAutoStockCruiseAt: initialStockCruiseAt > 0 ? initialStockCruiseAt + 60 * 60_000 : 0,
      lastSyncedTargetStockBySku,
      dailySuccessDateKeys: {
        ...(opts.initialDailySchedule?.lastReconcileDateKey ? { reconcile: opts.initialDailySchedule.lastReconcileDateKey } : {}),
        ...(opts.initialDailySchedule?.lastMorningDispatchDateKey ? { morning_dispatch: opts.initialDailySchedule.lastMorningDispatchDateKey } : {}),
        ...(opts.initialDailySchedule?.lastDispatchDateKey ? { dispatch: opts.initialDailySchedule.lastDispatchDateKey } : {}),
      },
      dailyAnnouncedDateKeys: {}, missedDispatchCatchupNextRetryAt: 0, missedDispatchCatchupFailures: { dateKey: "", count: 0 },
      lastUrgentRelayCheckAt: 0, urgentRelayFailures: { dateKey: "", count: 0, nextRetryAt: 0 },
      urgentBlockedWeaverDateById: new Map(), cancelPickupCooldownUntil: new Map(), lastDesktopNotifyAtByKind: new Map(),
      addressAutoSyncState: createAddressAutoSyncState(), initialCruiseCompleted: false,
    };

    this.ctx = {
      st: this.st,
      deps: {
        opts: this.opts,
        nowFn: this.nowFn,
        engineCreatedAt: this.engineCreatedAt,
        usesBrowserForDispatch: this.usesBrowserForDispatch,
        doudianOrigin: this.doudianOrigin,
        alertNotifier: this.alertNotifier,
        browserSession: this.browserSession,
        defaultScheduleTimes: {
          reconcile: DEFAULT_RECONCILE_TIME_CST,
          morningDispatch: DEFAULT_MORNING_DISPATCH_TIME_CST,
          dispatch: DEFAULT_DISPATCH_TIME_CST,
        },
      },
      log: (level, text) => this.log(level, text),
      pushException: (item) => this.pushException(item),
      notifyHumanAlert: (kind, title, message, severity, entityKey) => this.notifyHumanAlert(kind, title, message, severity, entityKey),
      emit: () => this.emit(),
      hasCloudCredentials: () => this.hasCloudCredentials(),
      isRunning: () => this.isRunning(),
      isAborting: () => this.isAborting(),
      getCloudEnvStage: () => this.getCloudEnvStage(),
      getConfig: () => this.getConfig(),
      getShopProfiles: () => this.getShopProfiles(),
      getShopBindings: () => this.getShopBindings(),
      getObservedShopId: () => this.getObservedShopId(),
      getEffectiveGoldenTemplate: (logicalShopId) => this.getEffectiveGoldenTemplate(logicalShopId),
      resolveListingDraftTemplate: (spec) => this.resolveListingDraftTemplate(spec),
      ensureLiveShopIdentity: (label, token) => this.ensureLiveShopIdentity(label, token),
      recordOverviewEnvStage: (ov, ep) => this.recordOverviewEnvStage(ov, ep),
      syncHeartbeatAfterCriticalClear: () => this.syncHeartbeatAfterCriticalClear(),
      fireOnIdleIfReady: (wasAborted) => this.fireOnIdleIfReady(wasAborted),
      runExclusive: (phase, taskText, fn, exOpts) => this.runExclusive(phase, taskText, fn, exOpts),
      tripRisk: (kind, detail, trOpts) => this.tripRisk(kind, detail, trOpts),
      setRiskPause: (kind, reason, optsOrUrl) => this.setRiskPause(kind, reason, optsOrUrl),
      clearRiskPause: (method, cpOpts) => this.clearRiskPause(method, cpOpts),
      sendCloudHeartbeat: () => this.sendCloudHeartbeat(),
      runPendingAutoCancelsExclusive: () => this.runPendingAutoCancelsExclusive(),
      pruneCancelPickupCooldowns: (nowMs) => this.pruneCancelPickupCooldowns(nowMs),
      saveDeltaProbe: (snap) => this.saveDeltaProbe(snap),
      syncCloudSettings: (syncedAtMs) => this.syncCloudSettings(syncedAtMs),
      tickDailySchedule: (nowMs, tdOpts) => this.tickDailySchedule(nowMs, tdOpts),
      runOrdersAndStockCruise: (crOpts) => this.runOrdersAndStockCruise(crOpts),
      runSafeStockCruise: (ssOpts) => this.runSafeStockCruise(ssOpts),
      executeDispatchWave: (dwOpts) => this.executeDispatchWave(dwOpts),
      reconcileParcelsAndBills: () => this.reconcileParcelsAndBills(),
      processPendingAutoCancels: (token, pendingIds) => this.processPendingAutoCancels(token, pendingIds),
      runAutoReshipIfEligible: (mode, lockToken) => this.runAutoReshipIfEligible(mode, lockToken),
      scanCsvHotFolder: (scOpts) => this.scanCsvHotFolder(scOpts),
      resumePendingExportsAndScan: () => resumePendingExportsAndScanOp(this.ctx),
      getValidPendingExportTaskId: (kind, nowMs) => getValidPendingExportTaskIdOp(this.ctx, kind, nowMs),
      clearResolvedDispatchWalCardsIfDiskClean: () => clearResolvedDispatchWalCardsIfDiskCleanOp(this.ctx),
      persistDailySchedule: () => this.persistDailySchedule(),
      persistDailySlotFailures: () => this.persistDailySlotFailures(),
      assertNotRiskPaused: (label) => assertNotRiskPausedOp(this.ctx, label),
      resolveFirewallDoudianOrigin: (action) => resolveFirewallDoudianOriginOp(this.ctx, action),
      ensureCloudEnvStageResolved: () => ensureCloudEnvStageResolvedOp(this.ctx),
      assertEngineWriteAllowed: (action, wOpts) => assertEngineWriteAllowedOp(this.ctx, action, wOpts),
      resetBrowserFailures: () => resetBrowserFailuresOp(this.ctx),
      recordBrowserFailure: () => recordBrowserFailureOp(this.ctx),
      scheduleNextRiskRecoveryProbe: () => scheduleNextRiskRecoveryProbeOp(this.ctx),
    };

    hydrateDailySlotFailuresOp(this.ctx, opts.initialDailySlotFailures);
    const shouldAbort = () => this.isAborting();
    if (opts.shopProfiles) opts.egoDriver.setShopProfiles?.(opts.shopProfiles);
    opts.egoDriver.setShouldAbort(shouldAbort);
    opts.egoDriver.setCloudEnvStageProvider?.(() => this.getCloudEnvStage());
    if (typeof opts.adapter.setOpenApiShouldAbort === "function") opts.adapter.setOpenApiShouldAbort(shouldAbort);
    if (!opts.deferAutostart) this.restartScheduleIfNeeded();
  }

  recordTaskDeadLetter(task: { id: string; kind: string; lastError?: string }): void {
    const detail = `后台任务 ${task.kind} (${task.id}) 重试耗尽进入死信：${task.lastError || "未知错误"}`;
    this.log("error", detail);
    this.pushException({ kind: "system_error", severity: "critical", title: `后台任务进入死信 (${task.kind})`, detail });
    this.notifyHumanAlert("task_dead_letter", `无限天真 · 后台任务失败 (${task.kind})`, detail, "critical", task.id);
    this.emit();
  }

  start(): void {
    if (this.st.disposed) return;
    this.restartScheduleIfNeeded();
  }

  private clearTimers(): void {
    for (const t of [this.st.timer, this.st.dailyClockTimer, this.st.frontierTimer, this.st.heartbeatTimer]) {
      if (t) clearInterval(t);
    }
    if (this.st.riskRecoveryTimer) clearTimeout(this.st.riskRecoveryTimer);
    if (this.st.riskClearedDailyTimer) clearTimeout(this.st.riskClearedDailyTimer);
    if (this.st.frontierDeferredTimer) clearTimeout(this.st.frontierDeferredTimer);
    this.st.timer = this.st.dailyClockTimer = this.st.frontierTimer = this.st.heartbeatTimer = this.st.riskRecoveryTimer = this.st.riskClearedDailyTimer = this.st.frontierDeferredTimer = undefined;
  }

  dispose(): void {
    this.st.disposed = true;
    this.st.abortRequested = true;
    this.alertNotifier.dispose?.();
    this.clearTimers();
  }

  async waitForIdle(timeoutMs = 5_000): Promise<void> {
    const pending = [this.st.activeRunPromise, this.st.browserRecoveryPromise, this.st.hotFolderScanPromise].filter(Boolean) as Promise<unknown>[];
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(50, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private hasCloudCredentials(): boolean {
    return Boolean(this.st.config.cloudAdminToken.trim() || (this.st.config.deviceId?.trim() && this.st.config.deviceRefreshToken?.trim()));
  }

  isRunning(): boolean {
    return (
      this.st.running ||
      Boolean(this.st.browserRecoveryPromise) ||
      Boolean(this.st.hotFolderScanPromise) ||
      (this.browserSession.isLocked() && this.browserSession.getCurrentOp() !== "frontier_poll")
    );
  }

  isAborting(): boolean { return this.st.abortRequested || this.st.disposed || Boolean(this.st.riskPaused); }
  isManuallyStopped(): boolean { return this.st.manualStopped; }
  clearManualStop(): void { this.st.manualStopped = false; }
  getActiveRunCloudEndpointUrl(): string | undefined { return this.st.activeRunCloudEndpointUrl; }
  getActiveRunEnvStage(): EnvStage | undefined { return this.st.activeRunEnvStage; }
  getActiveCancelPickupWeaverNo(): string | undefined { return this.st.activeCancelPickupWeaverNo; }

  setHotFolderPolicy(policy: EngineHotFolderPolicy): void { setEngineHotFolderPolicy(this.st, policy); }

  getCloudEnvStage(): "local" | "prod" {
    const endpoint = this.st.config.cloudEndpointUrl.trim();
    if (isLoopbackHttpUrl(endpoint)) return "local";
    if (this.st.resolvedCloudEnvStage) {
      return this.st.resolvedCloudEnvStage === "prod" ? "prod" : "local";
    }
    return inferEnvStageFromUrl(endpoint) === "prod" ? "prod" : "local";
  }

  private liveShopProfiles?: Record<string, DoudianShopProfile>;

  getShopProfiles(): Readonly<Record<string, DoudianShopProfile>> {
    if (typeof this.opts.egoDriver.getShopProfiles === "function") return this.opts.egoDriver.getShopProfiles();
    return this.liveShopProfiles ?? this.opts.shopProfiles ?? loadDoudianShopProfilesFromEnv(process.env);
  }

  updateShopProfiles(next: Record<string, DoudianShopProfile>): WorkstationStateSnapshot {
    this.opts.egoDriver.setShopProfiles?.(next);
    const updatedProfiles: Record<string, DoudianShopProfile> = {
      ...(typeof this.opts.egoDriver.getShopProfiles === "function" ? this.opts.egoDriver.getShopProfiles() : next),
    };
    this.liveShopProfiles = updatedProfiles;
    const activeProfile = findDoudianShopProfile(this.st.config.doudianShopId, updatedProfiles);
    const effectiveTemplate = resolveDoudianGoldenTemplate(activeProfile, {
      templateProductId: this.st.config.templateProductId || DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: this.st.config.leafCategoryId || DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    });
    let configChanged = false;
    if (this.st.config.templateProductId !== effectiveTemplate.templateProductId) {
      this.st.config.templateProductId = effectiveTemplate.templateProductId;
      configChanged = true;
    }
    if (this.st.config.leafCategoryId !== effectiveTemplate.leafCategoryId) {
      this.st.config.leafCategoryId = effectiveTemplate.leafCategoryId;
      configChanged = true;
    }
    if (configChanged) {
      this.opts.onConfigPersist?.(this.getConfig());
    }
    this.opts.onShopProfilesPersist?.(updatedProfiles);
    this.log("info", "抖店店铺档案已更新");
    this.emit();
    return this.getSnapshot();
  }

  getShopBindings(): Readonly<Record<string, string>> {
    return typeof this.opts.egoDriver.getShopBindings === "function" ? this.opts.egoDriver.getShopBindings() : {};
  }

  getObservedShopId(): string | undefined {
    return this.opts.egoDriver.getObservedShopId?.() ?? this.opts.forensics?.getRecentObservedShopId();
  }

  getRuntimeMode(): WorkstationRuntimeMode {
    return resolveWorkstationRuntimeMode({
      cloudEnvStage: this.getCloudEnvStage(),
      doudianOrigin: this.doudianOrigin,
      logicalShopId: this.st.config.doudianShopId,
      shopProfiles: this.getShopProfiles(),
    });
  }

  getEffectiveGoldenTemplate(logicalShopId?: string): DoudianGoldenTemplateTarget {
    const slot = logicalShopId ?? this.st.config.doudianShopId;
    const profile = findDoudianShopProfile(slot, this.getShopProfiles());
    return resolveDoudianGoldenTemplate(profile, {
      templateProductId: this.st.config.templateProductId,
      leafCategoryId: this.st.config.leafCategoryId,
    });
  }

  getActiveShopProfile(): ActiveShopProfileSnapshot {
    return buildActiveShopProfileSnapshot({
      logicalShopId: this.st.config.doudianShopId,
      doudianOrigin: this.doudianOrigin,
      shopProfiles: this.getShopProfiles(),
      shopBindings: this.getShopBindings(),
      templateFallback: {
        templateProductId: this.st.config.templateProductId,
        leafCategoryId: this.st.config.leafCategoryId,
      },
    });
  }

  resolveListingDraftTemplate(spec: DoudianListingDraftSpec): DoudianListingDraftSpec {
    const profile = findDoudianShopProfile(this.st.config.doudianShopId, this.getShopProfiles());
    const effective = this.getEffectiveGoldenTemplate();
    const rawTpl = String(spec.templateProductId ?? "").trim();
    const rawCat = String(spec.leafCategoryId ?? "").trim();
    const useProfileTpl = Boolean(profile?.templateProductId?.trim()) && (!rawTpl || rawTpl === DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId);
    const useProfileCat = Boolean(profile?.leafCategoryId?.trim()) && (!rawCat || rawCat === DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId);
    const templateProductId = useProfileTpl ? profile!.templateProductId!.trim() : (rawTpl || effective.templateProductId);
    const leafCategoryId = useProfileCat ? profile!.leafCategoryId!.trim() : (rawCat || effective.leafCategoryId);
    if (templateProductId === spec.templateProductId && leafCategoryId === spec.leafCategoryId) return spec;
    return { ...spec, templateProductId, leafCategoryId };
  }

  async ensureLiveShopIdentity(contextLabel: string, token?: BrowserLockToken): Promise<void> {
    if (this.st.config.channelDriver !== "ego_cdp" && !this.usesBrowserForDispatch) return;
    const origin = this.doudianOrigin?.trim();
    if (!origin || isLoopbackHttpUrl(origin)) return;
    const stage = this.getCloudEnvStage();
    const profiles = this.getShopProfiles();
    const slotRole = resolveDoudianShopRole(this.st.config.doudianShopId, profiles);
    const shouldVerify =
      (stage === "local" && slotRole === "test_shop" && !this.getObservedShopId()) ||
      (stage === "prod" && slotRole === "test_shop");
    if (shouldVerify && typeof this.opts.egoDriver.ensureActiveShopIdentity === "function") {
      await this.opts.egoDriver.ensureActiveShopIdentity(contextLabel, token);
    }
  }

  private recordOverviewEnvStage(overview: unknown, expectedEndpoint?: string): void {
    if (expectedEndpoint && this.st.config.cloudEndpointUrl.trim() !== expectedEndpoint) return;
    if (!overview || typeof overview !== "object") return;
    const parsed = parseEnvStage((overview as { envStage?: unknown }).envStage);
    if (!parsed) return;
    const effectiveStage: "local" | "prod" = parsed === "prod" ? "prod" : "local";
    const wasUnknown = this.st.resolvedCloudEnvStage === undefined;
    this.st.resolvedCloudEnvStage = effectiveStage;
    if (wasUnknown && this.st.running && (!expectedEndpoint || this.st.activeRunCloudEndpointUrl === expectedEndpoint)) {
      this.st.activeRunEnvStage = effectiveStage;
    }
  }

  setCloudClient(cloud: WorkstationCloudClient | undefined): void { this.st.cloud = cloud; }
  getConfig(): WorkstationConfig { return { ...this.st.config }; }
  getLastSelfCheck(): SelfCheckReport | undefined { return this.st.lastSelfCheck; }
  getAlertNotifier(): WorkstationAlertNotifier { return this.alertNotifier; }

  getSnapshot(): WorkstationStateSnapshot {
    const st = this.st;
    const { cloudAdminToken, deviceRefreshToken, alertWebhookUrl, ...safeCfg } = st.config;
    const cleanWebhook = (alertWebhookUrl ?? "").trim();
    return {
      running: st.running,
      phase: st.phase,
      currentTaskText: st.currentTaskText,
      cloudEnvStage: this.getCloudEnvStage(),
      runtimeMode: this.getRuntimeMode(),
      activeShopProfile: this.getActiveShopProfile(),
      shopProfiles: { ...this.getShopProfiles() },
      config: {
        ...safeCfg,
        hasCloudToken: Boolean(cloudAdminToken.trim()),
        hasDeviceRefreshToken: Boolean((deviceRefreshToken ?? "").trim()),
        hasAlertWebhook: Boolean(cleanWebhook && st.config.alertWebhookEnabled !== false),
        alertWebhookMasked: maskAlertWebhookUrl(cleanWebhook),
      },
      ...(st.cloudSettings ? { cloudSettings: st.cloudSettings } : {}),
      ...(st.riskPaused ? { riskPaused: { ...st.riskPaused } } : {}),
      ...(st.lastDeltaProbe ? { lastDeltaProbe: { ...st.lastDeltaProbe } } : {}),
      frontierStatus: {
        installed: st.frontierStatus.installed,
        wsReadyState: st.frontierStatus.wsReadyState,
        ...(st.frontierStatus.lastEventAt ? { lastEventAt: st.frontierStatus.lastEventAt } : {}),
        recentEvents: [...st.frontierStatus.recentEvents],
      },
      ...(st.lastHotFolderScan ? { lastHotFolderScan: st.lastHotFolderScan } : {}),
      ...(st.lastSelfCheck ? { lastSelfCheck: st.lastSelfCheck } : {}),
      ...(st.lastReadonlySweepAt ? { lastReadonlySweepAt: st.lastReadonlySweepAt } : {}),
      ...(st.lastReadonlySweep ? { lastReadonlySweep: st.lastReadonlySweep } : {}),
      ...(st.lastOrderPull ? { lastOrderPull: st.lastOrderPull } : {}),
      ...(st.lastStockSync ? { lastStockSync: st.lastStockSync } : {}),
      ...(st.lastDispatch ? { lastDispatch: st.lastDispatch } : {}),
      ...(st.lastReconcile ? { lastReconcile: st.lastReconcile } : {}),
      ...(st.lastAlertDelivery ? { lastAlertDelivery: { ...st.lastAlertDelivery } } : {}),
      exceptions: [...st.exceptions],
      recentLogs: [...st.recentLogs],
    };
  }

  applyRefreshedCloudToken(patch: { cloudAdminToken: string; deviceRefreshToken?: string; deviceId?: string }): void {
    const st = this.st;
    const nextToken = typeof patch.cloudAdminToken === "string" ? patch.cloudAdminToken.trim() : "";
    const nextRefresh = typeof patch.deviceRefreshToken === "string" ? patch.deviceRefreshToken.trim() : undefined;
    const nextDeviceId = typeof patch.deviceId === "string" ? patch.deviceId.trim() : undefined;
    let changed = false;
    if (nextToken && st.config.cloudAdminToken !== nextToken) { st.config.cloudAdminToken = nextToken; changed = true; }
    if (nextRefresh && st.config.deviceRefreshToken !== nextRefresh) { st.config.deviceRefreshToken = nextRefresh; changed = true; }
    if (nextDeviceId && st.config.deviceId !== nextDeviceId) { st.config.deviceId = nextDeviceId; changed = true; }
    if (!changed) return;
    this.opts.onConfigPersist?.(this.getConfig());
    if (st.riskPaused?.source === "cloud" && !st.riskProbeInFlight && nextToken) {
      this.log("ok", "已静默刷新云端后台登录凭证，自动解除暂停并恢复巡航");
      this.clearRiskPause("auto_probe");
      return;
    }
    this.emit();
  }

  updateConfig(patch: Partial<WorkstationConfig>, opts?: { deferSideEffects?: boolean }): WorkstationStateSnapshot {
    const st = this.st;
    const changedKeys: Array<keyof WorkstationConfig> = [];
    const nextPatch: Partial<WorkstationConfig> = {};
    for (const key of Object.keys(patch) as Array<keyof WorkstationConfig>) {
      let incoming: unknown = patch[key];
      if (incoming === undefined) continue;
      if (key === "autopilotMode" && incoming !== "assist_fill" && incoming !== "confirm_once" && incoming !== "full_auto") continue;
      if (BOOL_CONFIG_KEY_SET.has(key) && typeof incoming !== "boolean") continue;
      if (TIME_CST_CONFIG_KEY_SET.has(key)) {
        if (typeof incoming !== "string" || !VALID_TIME_CST_RE.test(incoming.trim())) continue;
        incoming = incoming.trim();
      }
      if (POS_INT_CONFIG_KEY_SET.has(key) && (typeof incoming !== "number" || !Number.isInteger(incoming) || !Number.isFinite(incoming) || incoming <= 0)) continue;
      if (!Object.is(st.config[key], incoming)) {
        changedKeys.push(key);
        (nextPatch as Record<string, unknown>)[key] = incoming;
      }
    }
    if (changedKeys.length === 0) return this.getSnapshot();
    const effMorning = (nextPatch.morningDispatchTimeCst ?? st.config.morningDispatchTimeCst) ?? DEFAULT_MORNING_DISPATCH_TIME_CST;
    const effMain = (nextPatch.dispatchTimeCst ?? st.config.dispatchTimeCst) ?? DEFAULT_DISPATCH_TIME_CST;
    if (effMorning >= effMain) throw new Error(`早班发件时间（${effMorning}）必须早于主发件时间（${effMain}）`);
    if (
      typeof nextPatch.doudianShopId === "string" &&
      normalizeDoudianShopId(nextPatch.doudianShopId) !== normalizeDoudianShopId(st.config.doudianShopId)
    ) {
      if (this.isRunning()) {
        throw new Error("WORKSTATION_BUSY: 工作站正在执行任务，禁止运行期间切换抖店店铺防串单");
      }
      if (this.opts.egoDriver?.hasPendingDispatchCheckpoint?.()) {
        throw new Error("DISPATCH_WAL_STUCK: 当前店铺存在未核销或异常的发件 WAL 检查点，请先在原店铺查证恢复后再切换店铺");
      }
      this.opts.egoDriver.clearObservedShopId?.();
      this.opts.forensics?.clearObservedShopId();
      const targetProfile = findDoudianShopProfile(nextPatch.doudianShopId, this.getShopProfiles());
      const targetTemplate = resolveDoudianGoldenTemplate(targetProfile, DEFAULT_DOUDIAN_GOLDEN_TEMPLATE);
      if (nextPatch.templateProductId === undefined) nextPatch.templateProductId = targetTemplate.templateProductId;
      if (nextPatch.leafCategoryId === undefined) nextPatch.leafCategoryId = targetTemplate.leafCategoryId;
    }
    const wasAutopilot = st.config.autopilotEnabled;
    const prevMode = st.config.autopilotMode;
    if (nextPatch.channelDriver && nextPatch.channelDriver !== st.config.channelDriver) this.opts.adapter.setActiveDriver(nextPatch.channelDriver);
    if (changedKeys.includes("syncMode")) st.lastOverflowAt = 0;
    if (changedKeys.includes("cloudEndpointUrl")) st.resolvedCloudEnvStage = undefined;
    if (changedKeys.includes("alertWebhookUrl")) this.alertNotifier.clearCooldown?.();
    let slotFailuresCleared = false;
    if (changedKeys.includes("reconcileTimeCst") && st.dailySlotFailures.reconcile) { delete st.dailySlotFailures.reconcile; slotFailuresCleared = true; }
    if (changedKeys.includes("morningDispatchTimeCst") && st.dailySlotFailures.morning_dispatch) { delete st.dailySlotFailures.morning_dispatch; slotFailuresCleared = true; }
    if (changedKeys.includes("dispatchTimeCst")) {
      if (st.dailySlotFailures.dispatch) { delete st.dailySlotFailures.dispatch; slotFailuresCleared = true; }
      st.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
      st.missedDispatchCatchupNextRetryAt = 0;
      st.missedCatchupExhaustedDateKey = undefined;
    }
    if (changedKeys.some((k) => k === "maxFreightFen" || k === "primaryCarrier" || k === "fallbackCarrier" || k === "autopilotMode")) {
      st.urgentBlockedWeaverDateById.clear();
      st.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 };
      st.urgentRelayExhaustedDateKey = undefined;
    }
    const switchedToFullAuto = nextPatch.autopilotMode === "full_auto" && prevMode !== "full_auto";
    if (switchedToFullAuto) {
      st.lastUrgentRelayCheckAt = 0;
      st.lastUrgentAnnouncedSignature = undefined;
      st.lastMissedDispatchCatchupDateKey = undefined;
      st.lastMissedDispatchAnnouncedDateKey = undefined;
      st.missedDispatchCatchupNextRetryAt = 0;
      st.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
      st.missedCatchupExhaustedDateKey = undefined;
      if (st.dailySlotFailures.morning_dispatch) { delete st.dailySlotFailures.morning_dispatch; slotFailuresCleared = true; }
      if (st.dailySlotFailures.dispatch) { delete st.dailySlotFailures.dispatch; slotFailuresCleared = true; }
      st.exceptions = st.exceptions.filter((e) => e.kind !== "dispatch_ready");
    }
    if (slotFailuresCleared) this.persistDailySlotFailures();
    if (nextPatch.autopilotEnabled === true) st.manualStopped = false;
    st.config = { ...st.config, ...nextPatch };
    if (changedKeys.some((k) => SELF_CHECK_RELEVANT_KEYS.has(k))) st.lastSelfCheck = undefined;
    this.opts.onConfigPersist?.(this.getConfig());
    if (opts?.deferSideEffects) {
      this.clearTimers();
      this.log("info", `工作站配置已更新（驱动：${st.config.channelDriver}，档位：${st.config.autopilotMode}）`);
      return this.getSnapshot();
    }
    if (changedKeys.some((k) => k === "autopilotEnabled" || k === "syncIntervalMin" || k === "enableFrontierPush" || k === "autoResumeAfterVerify" || k === "deviceRefreshToken" || k === "cloudAdminToken")) {
      this.restartScheduleIfNeeded();
    }
    if (switchedToFullAuto && st.config.autopilotEnabled && !st.riskPaused && !st.manualStopped && !st.disposed) {
      this.scheduleDailyTickSoon("配置切换后触发每日排班失败");
    }
    if (st.riskPaused?.source === "cloud" && typeof nextPatch.cloudAdminToken === "string" && nextPatch.cloudAdminToken.trim()) {
      if (st.riskProbeInFlight) st.pendingCloudTokenRecovery = true;
      else { this.log("ok", "已收到新的云端后台登录凭证，自动解除暂停并恢复巡航"); this.clearRiskPause("manual_resume"); }
    }
    if (wasAutopilot && !st.config.autopilotEnabled) {
      void this.sendCloudHeartbeat().catch((err) => { this.log("warn", `关闭自动驾驶后上报心跳失败：${errMsg(err)}`); });
    }
    this.log("info", `工作站配置已更新（驱动：${st.config.channelDriver}，档位：${st.config.autopilotMode}）`);
    this.emit();
    return this.getSnapshot();
  }

  private scheduleDailyTickSoon(label: string): void {
    const st = this.st;
    if (st.riskClearedDailyTimer) clearTimeout(st.riskClearedDailyTimer);
    st.riskClearedDailyTimer = setTimeout(() => {
      st.riskClearedDailyTimer = undefined;
      if (!st.disposed && !this.isRunning() && !st.riskPaused && !st.manualStopped && st.config.autopilotEnabled) {
        void this.tickDailySchedule().catch((err) => { this.log("warn", `${label}：${errMsg(err)}`); });
      }
    }, 0);
    st.riskClearedDailyTimer.unref?.();
  }

  stop(): WorkstationStateSnapshot {
    const st = this.st;
    const wasAutopilot = st.config.autopilotEnabled;
    st.manualStopped = true;
    st.config.autopilotEnabled = false;
    this.restartScheduleIfNeeded(true);
    st.abortRequested = st.running;
    if (!st.running) st.phase = "idle";
    st.currentTaskText = st.running ? "正在安全中止当前任务..." : "已暂停自动巡航";
    this.opts.onConfigPersist?.(this.getConfig());
    this.log("warn", "运营手动停止自动驾驶");
    this.opts.onStop?.();
    this.emit();
    if (wasAutopilot) void this.sendCloudHeartbeat().catch((err) => { this.log("warn", `停止自动驾驶后上报心跳失败：${errMsg(err)}`); });
    return this.getSnapshot();
  }

  recordStartupWarning(
    title: string,
    detail: string,
    opts?: { kind?: WorkstationExceptionCard["kind"]; severity?: "critical" | "warn"; entityKey?: string },
  ): void {
    const kind = opts?.kind ?? "system_error";
    const severity = opts?.severity ?? "warn";
    this.pushException({ kind, severity, title, detail });
    this.log(severity === "critical" ? "error" : "warn", `${title}：${detail}`);
    this.notifyHumanAlert(kind === "restart_storm" ? "restart_storm" : "startup_warning", `无限天真 · ${title}`, detail, "critical", opts?.entityKey ?? title.slice(0, 64));
    this.emit();
  }

  recordPersistenceFailure(source: "state_save" | "queue_persist" | "queue_corrupt", filePath: string, detail: string): void {
    const title = source === "state_save" ? "工作站状态持久化写入失败" : source === "queue_persist" ? "工作站任务队列写入失败" : "工作站任务队列文件损坏";
    this.pushException({ kind: "system_error", severity: "critical", title, detail: `${detail}（${filePath}）` });
    this.log("error", `${title}：${detail}`);
    this.notifyHumanAlert(source, `无限天真 · ${title}`, detail, "critical", source);
    this.emit();
  }

  recordDispatchWalStuck(entries: readonly DispatchWalStuckEntry[], reason?: string): void {
    const cards = buildWalStuckExceptionPayloads(entries);
    for (const card of cards) this.pushException(card);
    const detail = reason || cards.map((c) => c.detail).join("；") || "发件 WAL 检查点异常，已按 Fail-Closed 阻断";
    this.log("error", detail);
    this.notifyHumanAlert(
      "dispatch_wal_stuck",
      "无限天真 · 发件 WAL 卡单阻断",
      detail,
      "critical",
      entries.map((e) => e.checkpointKey || `${e.weaverId}:${e.orderIds.join(",")}`).sort().join("|") || "wal_corrupt",
    );
    this.emit();
  }

  private syncHeartbeatAfterCriticalClear(): void {
    if (this.st.lastHeartbeatHadCriticalHalt && !this.st.exceptions.some(isCriticalHaltException)) {
      void this.sendCloudHeartbeat().catch((err) => { this.log("warn", `严重异常解除后上报心跳失败：${errMsg(err)}`); });
    }
  }

  resolveException(id: string): WorkstationStateSnapshot {
    this.st.exceptions = this.st.exceptions.filter((e) => e.id !== id);
    this.syncHeartbeatAfterCriticalClear();
    this.emit();
    return this.getSnapshot();
  }

  resolveDispatchWalStuck(
    weaverId: string,
    removedFromDisk = true,
    opts?: { checkpointKey?: string; orderIds?: readonly string[] },
  ): WorkstationStateSnapshot {
    const st = this.st;
    const cleanId = String(weaverId ?? "").trim();
    const cleanKey = opts?.checkpointKey?.trim() || "";
    const targetOrders = Array.isArray(opts?.orderIds) ? [...new Set(opts.orderIds.map((s) => String(s).trim()).filter(Boolean))].sort() : [];
    const matchesOrders = (cardOrders?: readonly string[]): boolean => {
      if (targetOrders.length === 0) return false;
      const norm = [...new Set((cardOrders ?? []).map((s) => String(s).trim()).filter(Boolean))].sort();
      return norm.length === targetOrders.length && norm.every((v, i) => v === targetOrders[i]);
    };
    st.exceptions = st.exceptions.filter((e) => {
      if (e.kind !== "dispatch_wal_stuck") return true;
      if (cleanKey) {
        if (e.checkpointKey === cleanKey) return false;
        return !(!e.checkpointKey && targetOrders.length > 0 && (!cleanId || e.weaverId === cleanId) && matchesOrders(e.orderIds));
      }
      if (targetOrders.length > 0) return !((!cleanId || e.weaverId === cleanId) && matchesOrders(e.orderIds));
      return !(!cleanId || e.weaverId === cleanId);
    });
    const hasRemainingWalStuck =
      Boolean(this.opts.egoDriver?.hasPendingDispatchCheckpoint?.()) ||
      st.exceptions.some((e) => e.kind === "dispatch_wal_stuck");
    if (!hasRemainingWalStuck) {
      const hadDispatchFailures = Boolean(st.dailySlotFailures.morning_dispatch || st.dailySlotFailures.dispatch);
      delete st.dailySlotFailures.morning_dispatch;
      delete st.dailySlotFailures.dispatch;
      if (hadDispatchFailures) this.persistDailySlotFailures();
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "daily_slot_exhausted" && !e.detail.includes("（reconcile）")));
    }
    this.syncHeartbeatAfterCriticalClear();
    this.log(
      "warn",
      removedFromDisk
        ? `运营已人工核实并解除发件 WAL 卡单检查点（weaverId=${cleanId || "-"}${cleanKey ? ` · key=${cleanKey}` : ""}），恢复发件通道`
        : `运营已人工解除发件 WAL 卡单告警（weaverId=${cleanId || "-"}${cleanKey ? ` · key=${cleanKey}` : ""}；检查点此前已清理）`,
    );
    this.emit();
    if (!hasRemainingWalStuck && st.config.autopilotEnabled && !st.riskPaused && !st.manualStopped && !st.disposed) {
      this.scheduleDailyTickSoon("解除 WAL 卡单后触发每日排班失败");
    }
    return this.getSnapshot();
  }

  resetEnvironmentTransientState(
    targetStage: "prod" | "local",
    opts?: { fromStage?: "prod" | "local"; deferScheduleWake?: boolean },
  ): { clearedExceptionsCount: number; resetDailySlots: boolean } {
    const st = this.st;
    const hadSlotFailures = Object.keys(st.dailySlotFailures).length > 0;
    st.dailySlotFailures = {};
    if (hadSlotFailures) this.persistDailySlotFailures();
    st.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
    st.missedDispatchCatchupNextRetryAt = 0;
    st.missedCatchupExhaustedDateKey = undefined;
    const isDoudianOnlyPause = st.riskPaused?.source === "doudian";
    const beforeCount = st.exceptions.length;
    st.exceptions = st.exceptions.filter((e) => {
      if (e.kind === "daily_slot_exhausted") return false;
      if (e.kind === "auth_expired" && !isDoudianOnlyPause) return false;
      if (
        e.kind === "system_error" &&
        (e.sourcePhase === "sync_orders" ||
          e.sourcePhase === "reconciling" ||
          e.sourcePhase === "sync_stock" ||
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
      this.clearRiskPause("manual_resume", { deferWake: opts?.deferScheduleWake === true });
      const existingIds = new Set(st.exceptions.map((e) => e.id));
      for (const cap of preservedCaptchas) {
        if (!existingIds.has(cap.id)) st.exceptions.push(cap);
      }
    }
    this.log("info", `已切换云端环境至 ${targetStage}，清理 ${clearedExceptionsCount} 条瞬态异常并重置当日槽位锁`);
    this.emit();
    return { clearedExceptionsCount, resetDailySlots: true };
  }

  finalizeEnvironmentSwitch(opts?: { skipHeartbeat?: boolean }): void {
    this.restartScheduleIfNeeded(opts?.skipHeartbeat === true);
    this.emit();
    if (!this.isRunning() && !this.st.riskPaused && !this.st.manualStopped && this.st.config.autopilotEnabled) {
      this.fireOnIdleIfReady();
    }
  }

  exportEnvironmentRuntimeSlot(): Omit<PersistedEnvRuntimeSlot, "syncCursors"> & {
    exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
    pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
    pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  } {
    const st = this.st;
    const slotFailures = serializeDailySlotFailuresOp(this.ctx);
    const dailySchedule: NonNullable<PersistedEnvRuntimeSlot["dailySchedule"]> = {
      ...(st.dailySuccessDateKeys.reconcile ? { lastReconcileDateKey: st.dailySuccessDateKeys.reconcile } : {}),
      ...(st.dailySuccessDateKeys.morning_dispatch ? { lastMorningDispatchDateKey: st.dailySuccessDateKeys.morning_dispatch } : {}),
      ...(st.dailySuccessDateKeys.dispatch ? { lastDispatchDateKey: st.dailySuccessDateKeys.dispatch } : {}),
    };
    const syncedStock = Object.fromEntries(st.lastSyncedTargetStockBySku.entries());
    const hashes = { ...st.processedCsvHashes };
    const cooldowns = { ...st.exportCooldownUntil };
    const pendingTasks = { ...st.pendingExportTasks };
    const pendingMeta = { ...st.pendingExportTaskMeta };
    return {
      ...(Object.keys(dailySchedule).length > 0 ? { dailySchedule } : {}),
      ...(slotFailures ? { dailySlotFailures: slotFailures } : {}),
      ...(st.lastDeltaProbe ? { lastDeltaProbe: { ...st.lastDeltaProbe } } : {}),
      ...(st.lastAutoStockCruiseAt > 0 ? { lastAutoStockCruiseAt: st.lastAutoStockCruiseAt } : {}),
      ...(Object.keys(syncedStock).length > 0 ? { lastSyncedTargetStockBySku: syncedStock } : {}),
      ...(st.cloudSettings ? { cloudSettings: { ...st.cloudSettings } } : {}),
      ...(Object.keys(hashes).length > 0 ? { processedCsvHashes: hashes } : {}),
      ...(Object.keys(cooldowns).length > 0 ? { exportCooldownUntil: cooldowns } : {}),
      ...(Object.keys(pendingTasks).length > 0 ? { pendingExportTasks: pendingTasks } : {}),
      ...(Object.keys(pendingMeta).length > 0 ? { pendingExportTaskMeta: pendingMeta } : {}),
    };
  }

  swapEnvironmentRuntimeSlot(slot?: PersistedEnvRuntimeSlot & {
    exportCooldownUntil?: Partial<Record<DoudianExportReportKind, number>>;
    pendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
    pendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  }): void {
    const st = this.st;
    st.dailySuccessDateKeys = {
      ...(slot?.dailySchedule?.lastReconcileDateKey ? { reconcile: slot.dailySchedule.lastReconcileDateKey } : {}),
      ...(slot?.dailySchedule?.lastMorningDispatchDateKey ? { morning_dispatch: slot.dailySchedule.lastMorningDispatchDateKey } : {}),
      ...(slot?.dailySchedule?.lastDispatchDateKey ? { dispatch: slot.dailySchedule.lastDispatchDateKey } : {}),
    };
    hydrateDailySlotFailuresOp(this.ctx, slot?.dailySlotFailures);
    st.dailyAnnouncedDateKeys = {};
    st.lastMissedDispatchCatchupDateKey = undefined;
    st.lastMissedDispatchAnnouncedDateKey = undefined;
    st.missedDispatchCatchupNextRetryAt = 0;
    st.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
    st.missedCatchupExhaustedDateKey = undefined;
    st.lastUrgentRelayCheckAt = 0;
    st.lastUrgentAnnouncedSignature = undefined;
    st.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 };
    st.urgentRelayExhaustedDateKey = undefined;
    st.urgentBlockedWeaverDateById.clear();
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
    if (slot?.lastSyncedTargetStockBySku) {
      for (const [sku, qty] of Object.entries(slot.lastSyncedTargetStockBySku)) {
        const cleanSku = String(sku ?? "").trim().toUpperCase();
        if (cleanSku && typeof qty === "number" && Number.isFinite(qty) && qty >= 0) st.lastSyncedTargetStockBySku.set(cleanSku, Math.floor(qty));
      }
    }
    this.emit();
  }

  private restartScheduleIfNeeded(skipImmediateHeartbeat = false): void {
    const st = this.st;
    this.clearTimers();
    if (st.disposed) return;
    if (st.cloud && this.hasCloudCredentials()) {
      const hb = setInterval(() => {
        if (!st.disposed) void this.sendCloudHeartbeat().catch((err) => { this.log("warn", `定时云端心跳任务异常：${errMsg(err)}`); });
      }, CLOUD_HEARTBEAT_INTERVAL_MS);
      hb.unref();
      st.heartbeatTimer = hb;
    }
    if (!st.config.autopilotEnabled) return;
    const mkTimer = (label: string, fn: () => Promise<unknown>, ms: number) => {
      const t = setInterval(() => {
        if (!st.disposed && !this.isRunning() && !st.riskPaused) {
          void fn().catch((err) => { this.log("warn", `定时任务（${label}）异常：${errMsg(err)}`); });
        }
      }, ms);
      t.unref();
      return t;
    };
    st.timer = mkTimer("巡航", () => this.runOrdersAndStockCruise(), Math.max(5, Math.min(120, st.config.syncIntervalMin)) * 60_000);
    st.dailyClockTimer = mkTimer("每日排班", () => this.tickDailySchedule(this.nowFn(), { requireInitialCruise: true }), 60_000);
    if (st.config.enableFrontierPush !== false) st.frontierTimer = mkTimer("Frontier轮询", () => this.pollFrontierPush(), 15_000);
    if (!skipImmediateHeartbeat) {
      void this.sendCloudHeartbeat().catch((err) => { this.log("warn", `启动即时云端心跳异常：${errMsg(err)}`); });
    }
    scheduleNextRiskRecoveryProbeOp(this.ctx);
  }

  private async runPendingAutoCancelsExclusive(): Promise<void> {
    if (this.isRunning() || this.st.riskProbeInFlight || this.st.riskPaused || this.st.manualStopped || this.st.disposed) return;
    await this.runExclusive("sync_orders", "检测到云端待撤未揽收寄件单，正在自动撤件...", async (token) => {
      this.st.cloudHasPendingCancelPickup = false;
      await this.processPendingAutoCancels(token);
    });
  }

  private pruneCancelPickupCooldowns(nowMs = this.nowFn()): void {
    for (const pkgId of collectExpiredCooldownKeys(this.st.cancelPickupCooldownUntil, nowMs)) {
      this.st.cancelPickupCooldownUntil.delete(pkgId);
    }
  }

  private saveDeltaProbe(snap: DoudianDeltaProbeSnapshot): void {
    this.st.lastDeltaProbe = snap;
    this.opts.onDeltaProbePersist?.(snap);
  }

  private persistDailySchedule(): void {
    const dk = this.st.dailySuccessDateKeys;
    this.opts.onDailySchedulePersist?.({
      ...(dk.reconcile ? { lastReconcileDateKey: dk.reconcile } : {}),
      ...(dk.morning_dispatch ? { lastMorningDispatchDateKey: dk.morning_dispatch } : {}),
      ...(dk.dispatch ? { lastDispatchDateKey: dk.dispatch } : {}),
    });
  }

  private persistDailySlotFailures(): void {
    const slotFailures = serializeDailySlotFailuresOp(this.ctx);
    this.opts.onDailySlotFailuresPersist?.(slotFailures ? structuredClone(slotFailures) : {});
  }

  private log(level: WorkstationLogEntry["level"], text: string): void {
    this.st.recentLogs.unshift({ ts: Date.now(), level, text: redactSensitiveText(text) });
    if (this.st.recentLogs.length > 40) this.st.recentLogs.length = 40;
  }

  private emit(): void { this.opts.onStateChange?.(this.getSnapshot()); }

  private fireOnIdleIfReady(wasAborted = false): void {
    if (!this.isRunning() && !this.st.riskPaused && !this.st.manualStopped && !wasAborted) {
      this.opts.onIdle?.();
      flushDeferredFrontierWakesOp(this.ctx);
    }
  }

  private async runExclusive<T>(
    phase: WorkstationStateSnapshot["phase"],
    taskText: string,
    fn: (token: BrowserLockToken) => Promise<T>,
    opts?: { suppressOnIdleOnSuccess?: boolean },
  ): Promise<T> {
    const st = this.st;
    if (st.disposed) throw new Error("ABORTED: 工作站已停止");
    const nonFrontierLocked = this.browserSession.isLocked() && this.browserSession.getCurrentOp() !== "frontier_poll";
    if (st.running || st.riskProbeInFlight || Boolean(st.browserRecoveryPromise) || nonFrontierLocked) {
      const busyLabel = st.browserRecoveryPromise ? "浏览器自动自愈恢复" : st.riskProbeInFlight ? "风控复检探测" : nonFrontierLocked && !st.running ? (this.browserSession.getCurrentOp() ?? "浏览器操作") : st.currentTaskText;
      throw new Error(`工作站正忙（当前阶段：${busyLabel}），请稍后再试`);
    }
    st.running = true;
    st.lastRunAborted = false;
    st.activeRunCloudEndpointUrl = st.config.cloudEndpointUrl.trim();
    st.activeRunEnvStage = this.getCloudEnvStage();
    st.activeRunDoudianShopId = normalizeDoudianShopId(st.config.doudianShopId);
    st.phase = phase;
    st.currentTaskText = taskText;
    this.emit();
    let succeeded = false;
    let resolveDone!: () => void;
    const runMarker = new Promise<void>((resolve) => { resolveDone = resolve; });
    st.activeRunPromise = runMarker;
    try {
      if (st.frontierPollPromise) {
        await st.frontierPollPromise.catch((err) => { this.log("warn", `任务启动前等待 Frontier 轮询结束异常：${errMsg(err)}`); });
      }
      const res = await this.browserSession.runExclusive(taskText, (token) => fn(token));
      st.exceptions = st.exceptions.filter((e) => !(e.kind === "system_error" && e.title !== "表格热文件夹订单连续未配对售后表" && (e.sourcePhase === phase || e.title === `${taskText}受阻`)));
      succeeded = true;
      return res;
    } catch (err) {
      const msg = errMsg(err);
      if (msg.startsWith("RISK_PAUSED:")) throw err;
      this.log("error", msg);
      const rk = classifyRiskOrAuthError(err);
      if (rk) {
        this.tripRisk(rk.kind, msg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
      } else {
        if (!(err instanceof DispatchWalStuckError)) {
          this.pushException({ kind: "system_error", severity: "warn", title: `${taskText}受阻`, detail: msg, sourcePhase: phase });
          if (phase === "sync_orders" || phase === "sync_stock" || phase === "dispatching" || phase === "reconciling") {
            const phaseLabel = phase === "sync_orders" ? "抓单拦退" : phase === "sync_stock" ? "安全库存巡航" : phase === "dispatching" ? "自动发件" : "包裹与运费对账";
            this.notifyHumanAlert(`task_failed_${phase}`, `无限天真 · ${phaseLabel}执行受阻`, `${taskText}失败：${msg.slice(0, 120)}`, phase === "sync_stock" ? "critical" : "warn");
          }
        }
        if (isBrowserDisconnectError(err)) recordBrowserFailureOp(this.ctx);
      }
      throw err;
    } finally {
      const wasAborted = st.abortRequested;
      st.lastRunAborted = wasAborted;
      st.running = false;
      st.abortRequested = false;
      st.activeRunCloudEndpointUrl = undefined;
      st.activeRunEnvStage = undefined;
      st.activeRunDoudianShopId = undefined;
      if (st.activeRunPromise === runMarker) st.activeRunPromise = undefined;
      resolveDone();
      st.phase = "idle";
      st.currentTaskText = st.manualStopped ? "已暂停自动巡航" : "待命";
      this.emit();
      if (!(succeeded && opts?.suppressOnIdleOnSuccess)) this.fireOnIdleIfReady(wasAborted);
    }
  }

  private recordAlertDelivery(kind: string, res: WorkstationAlertDeliveryResult): void { recordAlertDeliveryOp(this.ctx, kind, res); }
  private notifyHumanAlert(kind: string, title: string, message: string, severity: AlertWebhookSeverity = "warn", entityKey?: string): void { notifyHumanAlertOp(this.ctx, kind, title, message, severity, entityKey); }
  private pushException(item: Omit<WorkstationExceptionCard, "id" | "createdAt">): void { pushExceptionOp(this.ctx, item); }
  private tripRisk(kind: "captcha" | "auth_expired", detail: string, opts?: { title?: string; pauseReason?: string; externalOrderId?: string; pauseOpts?: RiskPauseOpts; skipPauseIfAlreadyPaused?: boolean }): void { tripRiskOp(this.ctx, kind, detail, opts); }
  private setRiskPause(kind: "captcha" | "auth_expired", reason: string, optsOrExportUrl?: RiskPauseOpts): void { setRiskPauseOp(this.ctx, kind, reason, optsOrExportUrl); }
  private processPendingAutoCancels(token: BrowserLockToken, pendingCancelIds?: readonly string[]): Promise<void> { return processPendingAutoCancelsOp(this.ctx, token, pendingCancelIds); }
  private runAutoReshipIfEligible(effectiveMode?: WorkstationAutopilotMode, lockToken?: BrowserLockToken): Promise<AutoReshipTasksResult | null> { return runAutoReshipIfEligibleOp(this.ctx, effectiveMode, lockToken); }

  sendTestAlertWebhook(overrideUrl?: string): Promise<WorkstationAlertDeliveryResult> { return sendTestAlertWebhookOp(this.ctx, overrideUrl); }
  sendCloudHeartbeat(): Promise<boolean> { return sendCloudHeartbeatOp(this.ctx); }
  probeRiskRecovery(opts?: { humanConfirmed?: boolean }): Promise<{ recovered: boolean; reason?: string }> { return probeRiskRecoveryOp(this.ctx, opts); }
  clearRiskPause(recoveryMethod: "auto_probe" | "manual_resume" = "manual_resume", opts?: { deferWake?: boolean }): void { clearRiskPauseOp(this.ctx, recoveryMethod, opts); }
  runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot | null> { return runDeltaProbeOp(this.ctx); }
  scanCsvHotFolder(opts?: { deferPostIngest?: boolean }): Promise<CsvHotFolderScanResult> { return scanCsvHotFolderOp(this.ctx, opts); }
  triggerExportAndIngest(reportKind: DoudianExportReportKind, lookbackDays?: number): Promise<DoudianExportTriggerResult> { return triggerExportAndIngestOp(this.ctx, reportKind, lookbackDays); }
  pollFrontierPush(): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[]; triggeredAction?: string; triggeredActions?: string[] }> { return pollFrontierPushOp(this.ctx); }
  syncCloudSettings(syncedAtMs?: number): Promise<CloudWorkstationSettings | null> { return syncCloudSettingsOp(this.ctx, syncedAtMs); }
  tickDailySchedule(nowMs?: number, opts?: { requireInitialCruise?: boolean }): Promise<{ triggered: "reconcile" | "dispatch" | "none" }> { return tickDailyScheduleOp(this.ctx, nowMs, opts); }
  runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> { return runReadonlySixPageSweepOp(this.ctx); }
  runOrdersAndStockCruise(opts?: { pullOnly?: boolean; forceFull?: boolean }): Promise<{ orders: OrdersPullResult; stock?: StockSyncResult }> { return runOrdersAndStockCruiseOp(this.ctx, opts); }
  private findProdDriftDegrade(...modules: DriftModuleKey[]): DoudianDriftBreakerModuleEntry | null {
    if (this.st.riskPaused || this.st.config.channelDriver !== "ego_cdp") return null;
    const origin = this.doudianOrigin?.trim();
    if (origin && isLoopbackHttpUrl(origin)) return null;
    if (resolveDoudianShopRole(this.st.config.doudianShopId, this.getShopProfiles()) !== "prod_shop") return null;
    for (const mod of modules) {
      const hit = getActiveDriftBreakerEntry(mod);
      if (hit) return hit;
    }
    return null;
  }

  runSafeStockCruise(opts?: { horizonDays?: number; shareWeights?: Record<string, number> }): Promise<StockSyncResult> {
    const hit = this.findProdDriftDegrade("stockDrawer");
    if (hit) {
      const detail = `备店哨兵检出抖店 ${hit.module} 结构漂移（${hit.reason}），已自动暂停主店 ${this.st.config.doudianShopId} 改库存写入并降级至 .xlsx 导出兜底`;
      this.log("warn", detail);
      this.pushException({ kind: "stock_mismatch", severity: "critical", title: "抖店结构漂移断路器已拦停改库存", detail, fallbackXlsxAction: "stock" });
      this.notifyHumanAlert("doudian_drift_breaker", "无限天真 · 抖店漂移断路器已拦停改库存", detail, "critical", `drift:${hit.module}`);
      const res: StockSyncResult = { driver: this.st.config.channelDriver, updated: 0, skippedAligned: 0, readbackMismatches: [detail], details: [] };
      this.st.lastStockSync = res;
      this.emit();
      return Promise.resolve(res);
    }
    return runSafeStockCruiseOp(this.ctx, opts);
  }
  createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    const hit = this.findProdDriftDegrade("productClone", "presaleRules");
    if (hit) {
      const resolvedSpec = this.resolveListingDraftTemplate(spec);
      const detail = `备店哨兵检出抖店 ${hit.module} 结构漂移（${hit.reason}），已自动将主店 ${this.st.config.doudianShopId} 建品 ${resolvedSpec.skuCode} 降级至官方 .xlsx 模板`;
      const xlsx = Array.isArray(resolvedSpec.skus) && resolvedSpec.skus.length > 0 ? generateProductImportXlsx([resolvedSpec]) : null;
      if (xlsx) writeFallbackXlsxToDisk(xlsx);
      this.log("warn", detail);
      this.pushException({ kind: "listing_fallback", severity: "warn", title: `抖店结构漂移：建品 ${resolvedSpec.skuCode} 已降级 .xlsx`, detail, fallbackXlsxAction: "product", skuCode: resolvedSpec.skuCode });
      this.notifyHumanAlert("doudian_drift_breaker", "无限天真 · 抖店漂移断路器已降级建品", detail, "warn", `drift:${hit.module}`);
      this.emit();
      return Promise.resolve({
        ok: false, driver: this.st.config.channelDriver, mode: "XlsxFallback",
        readbackVerified: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
        warnings: [detail], ...(xlsx ? { fallbackXlsxFileName: xlsx.fileName } : {}),
      });
    }
    return createProductFromTemplateOp(this.ctx, spec);
  }
  async executeDispatchWave(opts?: WorkstationDispatchWaveOptions & { dryRunReset?: boolean }): Promise<DispatchWaveResult> {
    const hit = !opts?.dryRunReset ? this.findProdDriftDegrade("onlinePost", "shopIdExtract") : null;
    const requestedMode = opts?.mode ?? this.st.config.autopilotMode;
    if (hit && requestedMode === "full_auto" && !opts?.humanConfirmed) {
      const detail = `备店哨兵检出抖店 ${hit.module} 结构漂移（${hit.reason}），已将主店 ${this.st.config.doudianShopId} 本波自动发件降级为「确认后发」防盲点`;
      this.log("warn", detail);
      this.pushException({ kind: "dispatch_ready", severity: "critical", title: "抖店结构漂移：发件已自动降级为「确认后发」", detail });
      this.notifyHumanAlert("doudian_drift_breaker", "无限天真 · 抖店漂移断路器已降级发件", detail, "critical", `drift:${hit.module}`);
      this.emit();
      const res = await executeDispatchWaveOp(this.ctx, { ...opts, mode: "confirm_once" });
      return (res.awaitingConfirmWeaverIds?.length ?? 0) > 0 || res.awaitingConfirmWeaverId ? { ...res, haltedEarly: true } : res;
    }
    return executeDispatchWaveOp(this.ctx, opts);
  }
  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    if (this.getRuntimeMode() !== "test_shop") assertEnginePullAllowed(this.ctx, "reconcile_parcels");
    return reconcileParcelsAndBillsOp(this.ctx);
  }
  prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    const hit = action.kind === "prefill_new" ? this.findProdDriftDegrade("addressModal") : null;
    if (hit) {
      const detail = `备店哨兵检出抖店 ${hit.module} 结构漂移（${hit.reason}），已暂停自动预填新地址等待规则包修复`;
      this.log("warn", detail);
      this.pushException({ kind: "system_error", severity: "warn", title: "抖店结构漂移：地址预填已暂停", detail });
      this.emit();
      return Promise.resolve({ driver: this.st.config.channelDriver, readyForSmsInput: false, blockReason: detail });
    }
    return prepareWeaverAddressSyncOp(this.ctx, action);
  }
  runSelfCheck(opts?: { mode?: SelfCheckMode; force?: boolean; queueSnapshot?: TaskQueueSnapshot; healedNotes?: string[]; nowFn?: () => number }): Promise<SelfCheckReport> { return runSelfCheckOp(this.ctx, opts); }
}

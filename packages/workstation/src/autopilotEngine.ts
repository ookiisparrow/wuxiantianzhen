import crypto from "node:crypto";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  computeTaxBrakeSafeStock,
  evaluateAftersaleGuard,
  formatCstHm,
  formatCstYmd,
  isAuthExpiredError,
  type ChannelDriverKind,
  type DispatchWaveResult,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult,
  type FrontierPushEvent,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type StockSyncTarget,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
  type WorkstationSyncMode,
} from "@wxtz/shared";
import type { SalesChannelAdapter } from "./channelRouter.ts";
import { scanAndIngestCsvHotFolder, type CsvHotFolderScanResult } from "./csvHotFolder.ts";
import { batchLookupFulfillmentCards, type DoudianEgoCdpDriver, type ReadonlyAuditSummary, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import {
  assertLiveDoudianWriteAllowed,
  redactSensitiveText,
  type DoudianOutboundWriteAction,
  type RiskForensicsStore,
} from "./ego/riskForensics.ts";
import {
  LIGHT_SELF_CHECK_COOLDOWN_MS,
  runWorkstationSelfCheck,
  type SelfCheckMode,
  type SelfCheckReport,
} from "./selfCheck.ts";
import type { TaskQueueSnapshot } from "./taskQueue.ts";
import { isUrgentDispatchGroup, type WorkstationDispatchWaveOptions } from "./writers/dispatchWriter.ts";

export type WorkstationAutopilotMode = "assist_fill" | "confirm_once" | "full_auto";

export interface WorkstationExceptionCard {
  id: string;
  kind:
    | "auth_expired"
    | "captcha"
    | "making_refund_alert"
    | "dispatch_blocked"
    | "awaiting_confirm"
    | "stock_mismatch"
    | "listing_fallback"
    | "tax_redline"
    | "system_error";
  severity: "critical" | "warn";
  title: string;
  detail: string;
  createdAt: number;
  externalOrderId?: string;
  evidenceCopy?: string;
  fallbackXlsxAction?: "product" | "stock";
}

export interface WorkstationLogEntry {
  ts: number;
  level: "info" | "ok" | "warn" | "error";
  text: string;
}

export interface WorkstationConfig {
  channelDriver: ChannelDriverKind;
  autopilotEnabled: boolean;
  autopilotMode: WorkstationAutopilotMode;
  syncIntervalMin: number;
  enableAutoStockCruise: boolean;
  doudianShopId: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  templateProductId: string;
  leafCategoryId: string;
  cloudEndpointUrl: string;
  cloudAdminToken: string;
  deviceId?: string;
  deviceRefreshToken?: string;
  reconcileTimeCst?: string;
  morningDispatchTimeCst?: string;
  dispatchTimeCst?: string;
  syncMode?: WorkstationSyncMode;
  csvHotFolderDir?: string;
  onlinePostDirectRpc?: boolean;
  enableFrontierPush?: boolean;
  autoCancelUnpickedRefunds?: boolean;
  autoSkipBadAddress?: boolean;
  autoResumeAfterVerify?: boolean;
  autoReconcileDaily?: boolean;
  desktopNotifyEnabled?: boolean;
}

export interface CloudWorkstationSettings {
  doudian?: {
    driver?: ChannelDriverKind;
    shipPolicy?: "dual" | "single" | "manual";
    presaleCoolMin?: number;
    spotCoolMin?: number;
  };
  dispatch?: {
    douyinHorizonDays?: number;
  };
  entity?: {
    monthlyRevenueTaxAlertFen?: number;
    taxBrakeFen?: number;
    solePropMonthlyCeilingFen?: number;
  };
}

export interface WorkstationStateSnapshot {
  running: boolean;
  phase: "idle" | "self_check" | "readonly_sweep" | "sync_orders" | "sync_stock" | "dispatching" | "reconciling" | "creating_product" | "address_sync";
  currentTaskText: string;
  config: Omit<WorkstationConfig, "cloudAdminToken" | "deviceRefreshToken"> & {
    hasCloudToken: boolean;
    hasDeviceRefreshToken: boolean;
  };
  cloudSettings?: CloudWorkstationSettings;
  riskPaused?: {
    kind: "captcha" | "auth_expired";
    reason: string;
    pausedAt: number;
    exportPageUrl?: string;
    incidentId?: string;
  };
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  frontierStatus?: {
    installed: boolean;
    wsReadyState: number | null;
    lastEventAt?: number;
    recentEvents: FrontierPushEvent[];
  };
  lastHotFolderScan?: CsvHotFolderScanResult;
  lastSelfCheck?: SelfCheckReport;
  lastReadonlySweepAt?: number;
  lastReadonlySweep?: ReadonlyAuditSummary;
  lastOrderPull?: OrdersPullResult;
  lastStockSync?: StockSyncResult;
  lastDispatch?: DispatchWaveResult;
  lastReconcile?: ParcelsReconcileResult;
  exceptions: WorkstationExceptionCard[];
  recentLogs: WorkstationLogEntry[];
}

function isNotFoundError(err: unknown): boolean {
  if (err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "NOT_FOUND") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\[?NOT_FOUND\]?|Unknown cloud action/i.test(msg);
}

function isPositiveFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0;
}

const RISK_RECOVERY_BACKOFF_MS = [60_000, 120_000, 300_000] as const;
const MAX_AUTO_RISK_PROBES = 5;
const DAILY_RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const MAX_DAILY_SLOT_FAILURES = 3;
const AUTO_OVERFLOW_STICKY_MS = 6 * 60 * 60_000;
const LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS = 60_000;

const SELF_CHECK_RELEVANT_CONFIG_KEYS: ReadonlySet<keyof WorkstationConfig> = new Set([
  "channelDriver",
  "doudianShopId",
  "cloudEndpointUrl",
  "cloudAdminToken",
  "primaryCarrier",
  "fallbackCarrier",
  "maxFreightFen",
  "onlinePostDirectRpc",
  "syncMode",
]);

const AUTH_EXTRA_RE = /登录已失效|重新扫码登录/i;
const CAPTCHA_ERROR_RE =
  /CAPTCHA|滑块|安全验证|人机验证|请完成验证|bdturing|verify_center|\b400012\b|\bHTTP[_ ]?429\b|\bHTTP[_ ]?403\b/i;

function classifyRiskOrAuthError(errOrText: unknown): "auth_expired" | "captcha" | null {
  const msg = errOrText instanceof Error ? errOrText.message : String(errOrText ?? "");
  if (isAuthExpiredError(errOrText) || AUTH_EXTRA_RE.test(msg)) return "auth_expired";
  if (CAPTCHA_ERROR_RE.test(msg)) return "captcha";
  return null;
}

type DailyScheduleSlot = "reconcile" | "morning_dispatch" | "dispatch";

interface DailySlotFailureState {
  dateKey: string;
  failures: number;
  nextRetryAt: number;
  exhaustedLogged?: boolean;
}

export class WorkstationAutopilotEngine {
  private config: WorkstationConfig;
  private readonly adapter: SalesChannelAdapter;
  private readonly egoDriver: DoudianEgoCdpDriver;
  private cloud?: WorkstationCloudClient;
  private readonly onStateChange?: (snap: WorkstationStateSnapshot) => void;
  private readonly onConfigPersist?: (cfg: WorkstationConfig) => void;
  private readonly onDailySchedulePersist?: (sched: {
    lastReconcileDateKey?: string;
    lastMorningDispatchDateKey?: string;
    lastDispatchDateKey?: string;
  }) => void;
  private readonly notifyDesktop?: (alert: { kind: string; title: string; message: string }) => void;
  private readonly onDeltaProbePersist?: (snap: DoudianDeltaProbeSnapshot) => void;
  private readonly onProcessedCsvHashesPersist?: (next: Record<string, number>) => void;
  private readonly onExportCooldownsPersist?: (next: Partial<Record<DoudianExportReportKind, number>>) => void;
  private readonly onRiskPausedPersist?: (next: WorkstationStateSnapshot["riskPaused"]) => void;
  private readonly defaultHotFolderDir?: string;
  private readonly onIdle?: () => void;
  private readonly onStop?: () => void;
  private readonly nowFn: () => number;
  private readonly usesBrowserForDispatch: boolean;
  private readonly forensics?: RiskForensicsStore;
  private readonly doudianOrigin?: string;

  private running = false;
  private abortRequested = false;
  private manualStopped = false;
  private activeRunCloudEndpointUrl?: string;
  private riskProbeInFlight = false;
  private riskRecoveryAutoProbes = 0;
  private frontierPollInFlight = false;
  private hotFolderScanInFlight = false;
  private lastOverflowAt = 0;
  private dailySlotFailures: Partial<Record<DailyScheduleSlot, DailySlotFailureState>> = {};
  private phase: WorkstationStateSnapshot["phase"] = "idle";
  private currentTaskText = "待命（随时响应总控台指令或定时巡航）";
  private cloudSettings?: CloudWorkstationSettings;
  private riskPaused?: WorkstationStateSnapshot["riskPaused"];
  private lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  private frontierStatus: NonNullable<WorkstationStateSnapshot["frontierStatus"]> = {
    installed: false,
    wsReadyState: null,
    recentEvents: [],
  };
  private lastHotFolderScan?: CsvHotFolderScanResult;
  private processedCsvHashes: Record<string, number>;
  private exportCooldownUntil: Partial<Record<DoudianExportReportKind, number>>;
  private lastSelfCheck?: SelfCheckReport;
  private lastReadonlySweepAt?: number;
  private lastReadonlySweep?: ReadonlyAuditSummary;
  private lastOrderPull?: OrdersPullResult;
  private lastStockSync?: StockSyncResult;
  private lastDispatch?: DispatchWaveResult;
  private lastReconcile?: ParcelsReconcileResult;
  private exceptions: WorkstationExceptionCard[] = [];
  private recentLogs: WorkstationLogEntry[] = [];
  private timer?: NodeJS.Timeout;
  private dailyClockTimer?: NodeJS.Timeout;
  private frontierTimer?: NodeJS.Timeout;
  private riskRecoveryTimer?: NodeJS.Timeout;
  private lastFrontierCruiseWakeAt = 0;
  private lastFrontierAftersaleWakeAt = 0;
  private lastAutoStockCruiseAt = 0;
  private lastReconcileSuccessDateKey?: string;
  private lastMorningDispatchSuccessDateKey?: string;
  private lastDispatchSuccessDateKey?: string;
  private cancelPickupCooldownUntil = new Map<string, number>();
  private lastDesktopNotifyAtByKind = new Map<string, number>();

  constructor(opts: {
    adapter: SalesChannelAdapter;
    egoDriver: DoudianEgoCdpDriver;
    cloud?: WorkstationCloudClient;
    initialConfig?: Partial<WorkstationConfig>;
    initialDailySchedule?: {
      lastReconcileDateKey?: string;
      lastMorningDispatchDateKey?: string;
      lastDispatchDateKey?: string;
    };
    initialDeltaProbe?: DoudianDeltaProbeSnapshot;
    initialProcessedCsvHashes?: Record<string, number>;
    initialExportCooldowns?: Partial<Record<DoudianExportReportKind, number>>;
    initialRiskPaused?: WorkstationStateSnapshot["riskPaused"];
    onStateChange?: (snap: WorkstationStateSnapshot) => void;
    onConfigPersist?: (cfg: WorkstationConfig) => void;
    onDailySchedulePersist?: (sched: {
      lastReconcileDateKey?: string;
      lastMorningDispatchDateKey?: string;
      lastDispatchDateKey?: string;
    }) => void;
    notifyDesktop?: (alert: { kind: string; title: string; message: string }) => void;
    onDeltaProbePersist?: (snap: DoudianDeltaProbeSnapshot) => void;
    onProcessedCsvHashesPersist?: (next: Record<string, number>) => void;
    onExportCooldownsPersist?: (next: Partial<Record<DoudianExportReportKind, number>>) => void;
    onRiskPausedPersist?: (next: WorkstationStateSnapshot["riskPaused"]) => void;
    defaultHotFolderDir?: string;
    onIdle?: () => void;
    onStop?: () => void;
    nowFn?: () => number;
    usesBrowserForDispatch?: boolean;
    forensics?: RiskForensicsStore;
    doudianOrigin?: string;
  }) {
    this.adapter = opts.adapter;
    this.egoDriver = opts.egoDriver;
    this.cloud = opts.cloud;
    this.onStateChange = opts.onStateChange;
    this.onConfigPersist = opts.onConfigPersist;
    this.onDailySchedulePersist = opts.onDailySchedulePersist;
    this.notifyDesktop = opts.notifyDesktop;
    this.onDeltaProbePersist = opts.onDeltaProbePersist;
    this.onProcessedCsvHashesPersist = opts.onProcessedCsvHashesPersist;
    this.onExportCooldownsPersist = opts.onExportCooldownsPersist;
    this.onRiskPausedPersist = opts.onRiskPausedPersist;
    this.defaultHotFolderDir = opts.defaultHotFolderDir;
    this.onIdle = opts.onIdle;
    this.onStop = opts.onStop;
    this.nowFn = opts.nowFn ?? Date.now;
    this.usesBrowserForDispatch = opts.usesBrowserForDispatch ?? true;
    this.forensics = opts.forensics;
    this.doudianOrigin = opts.doudianOrigin ?? (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || undefined);
    this.lastReconcileSuccessDateKey = opts.initialDailySchedule?.lastReconcileDateKey;
    this.lastMorningDispatchSuccessDateKey = opts.initialDailySchedule?.lastMorningDispatchDateKey;
    this.lastDispatchSuccessDateKey = opts.initialDailySchedule?.lastDispatchDateKey;
    this.lastDeltaProbe = opts.initialDeltaProbe;
    this.processedCsvHashes = { ...(opts.initialProcessedCsvHashes ?? {}) };
    this.exportCooldownUntil = { ...(opts.initialExportCooldowns ?? {}) };
    this.riskPaused = opts.initialRiskPaused ? { ...opts.initialRiskPaused } : undefined;
    // S-09: Wire abortRequested predicate directly into egoDriver so stop() halts active dispatch/stock loops immediately
    this.egoDriver.setShouldAbort(() => this.abortRequested);
    this.config = {
      channelDriver: opts.adapter.driverKind,
      autopilotEnabled: false,
      autopilotMode: "confirm_once",
      syncIntervalMin: 20,
      enableAutoStockCruise: true,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
      cloudAdminToken: "",
      reconcileTimeCst: "09:30",
      morningDispatchTimeCst: "10:30",
      dispatchTimeCst: "15:30",
      syncMode: "auto",
      ...(opts.defaultHotFolderDir ? { csvHotFolderDir: opts.defaultHotFolderDir } : {}),
      onlinePostDirectRpc: true,
      enableFrontierPush: true,
      autoCancelUnpickedRefunds: true,
      autoSkipBadAddress: true,
      autoResumeAfterVerify: true,
      autoReconcileDaily: true,
      desktopNotifyEnabled: true,
      ...opts.initialConfig,
    };
    this.restartScheduleIfNeeded();
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.dailyClockTimer) {
      clearInterval(this.dailyClockTimer);
      this.dailyClockTimer = undefined;
    }
    if (this.frontierTimer) {
      clearInterval(this.frontierTimer);
      this.frontierTimer = undefined;
    }
    if (this.riskRecoveryTimer) {
      clearTimeout(this.riskRecoveryTimer);
      this.riskRecoveryTimer = undefined;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  isManuallyStopped(): boolean {
    return this.manualStopped;
  }

  clearManualStop(): void {
    this.manualStopped = false;
  }

  getActiveRunCloudEndpointUrl(): string | undefined {
    return this.activeRunCloudEndpointUrl;
  }

  setCloudClient(cloud: WorkstationCloudClient | undefined): void {
    this.cloud = cloud;
  }

  getConfig(): WorkstationConfig {
    return { ...this.config };
  }

  getSnapshot(): WorkstationStateSnapshot {
    const { cloudAdminToken, deviceRefreshToken, ...safeCfg } = this.config;
    return {
      running: this.running,
      phase: this.phase,
      currentTaskText: this.currentTaskText,
      config: {
        ...safeCfg,
        hasCloudToken: Boolean(cloudAdminToken.trim()),
        hasDeviceRefreshToken: Boolean((deviceRefreshToken ?? "").trim()),
      },
      ...(this.cloudSettings ? { cloudSettings: this.cloudSettings } : {}),
      ...(this.riskPaused ? { riskPaused: { ...this.riskPaused } } : {}),
      ...(this.lastDeltaProbe ? { lastDeltaProbe: { ...this.lastDeltaProbe } } : {}),
      frontierStatus: {
        installed: this.frontierStatus.installed,
        wsReadyState: this.frontierStatus.wsReadyState,
        ...(this.frontierStatus.lastEventAt ? { lastEventAt: this.frontierStatus.lastEventAt } : {}),
        recentEvents: [...this.frontierStatus.recentEvents],
      },
      ...(this.lastHotFolderScan ? { lastHotFolderScan: this.lastHotFolderScan } : {}),
      ...(this.lastSelfCheck ? { lastSelfCheck: this.lastSelfCheck } : {}),
      ...(this.lastReadonlySweepAt ? { lastReadonlySweepAt: this.lastReadonlySweepAt } : {}),
      ...(this.lastReadonlySweep ? { lastReadonlySweep: this.lastReadonlySweep } : {}),
      ...(this.lastOrderPull ? { lastOrderPull: this.lastOrderPull } : {}),
      ...(this.lastStockSync ? { lastStockSync: this.lastStockSync } : {}),
      ...(this.lastDispatch ? { lastDispatch: this.lastDispatch } : {}),
      ...(this.lastReconcile ? { lastReconcile: this.lastReconcile } : {}),
      exceptions: [...this.exceptions],
      recentLogs: [...this.recentLogs],
    };
  }

  updateConfig(patch: Partial<WorkstationConfig>): WorkstationStateSnapshot {
    const changedKeys: Array<keyof WorkstationConfig> = [];
    const nextPatch: Partial<WorkstationConfig> = {};
    for (const key of Object.keys(patch) as Array<keyof WorkstationConfig>) {
      const incoming = patch[key];
      if (incoming === undefined) continue;
      if (!Object.is(this.config[key], incoming)) {
        changedKeys.push(key);
        (nextPatch as Record<string, unknown>)[key] = incoming;
      }
    }
    if (changedKeys.length === 0) {
      return this.getSnapshot();
    }
    if (nextPatch.channelDriver && nextPatch.channelDriver !== this.config.channelDriver) {
      this.adapter.setActiveDriver(nextPatch.channelDriver);
    }
    if (changedKeys.includes("syncMode")) {
      this.lastOverflowAt = 0;
    }
    if (nextPatch.autopilotEnabled === true) {
      this.manualStopped = false;
    }
    this.config = { ...this.config, ...nextPatch };
    // Q-08 / P0-6: Only invalidate cached self-check when a self-check-relevant field actually changed
    if (changedKeys.some((k) => SELF_CHECK_RELEVANT_CONFIG_KEYS.has(k))) {
      this.lastSelfCheck = undefined;
    }
    this.onConfigPersist?.(this.getConfig());
    this.restartScheduleIfNeeded();
    this.log("info", `工作站配置已更新（驱动：${this.config.channelDriver}，档位：${this.config.autopilotMode}）`);
    this.emit();
    return this.getSnapshot();
  }

  stop(): WorkstationStateSnapshot {
    this.manualStopped = true;
    this.dispose();
    this.config.autopilotEnabled = false;
    this.abortRequested = this.running;
    if (!this.running) {
      this.phase = "idle";
    }
    this.currentTaskText = this.running ? "正在安全中止当前任务..." : "已暂停自动巡航";
    this.log("warn", "运营手动停止自动驾驶");
    this.onStop?.();
    this.emit();
    return this.getSnapshot();
  }

  resolveException(id: string): WorkstationStateSnapshot {
    this.exceptions = this.exceptions.filter((e) => e.id !== id);
    this.emit();
    return this.getSnapshot();
  }

  private notifyHumanAlert(kind: string, title: string, message: string): void {
    if (!this.notifyDesktop || this.config.desktopNotifyEnabled === false) return;
    const now = this.nowFn();
    const lastAt = this.lastDesktopNotifyAtByKind.get(kind) ?? 0;
    if (lastAt > 0 && now - lastAt < 5 * 60_000) return;
    this.lastDesktopNotifyAtByKind.set(kind, now);
    try {
      this.notifyDesktop({
        kind,
        title: redactSensitiveText(title),
        message: redactSensitiveText(message),
      });
    } catch {}
  }

  private pruneCancelPickupCooldowns(nowMs: number = this.nowFn()): void {
    for (const [pkgId, until] of this.cancelPickupCooldownUntil) {
      if (until <= nowMs) {
        this.cancelPickupCooldownUntil.delete(pkgId);
      }
    }
  }

  /** Probes whether Doudian login/captcha has cleared; auto-resumes autopilot if healthy. */
  async probeRiskRecovery(): Promise<{ recovered: boolean; reason?: string }> {
    if (!this.riskPaused) return { recovered: true };
    if (this.running || this.riskProbeInFlight) return { recovered: false, reason: "busy" };
    this.riskProbeInFlight = true;
    try {
      const snap = await this.egoDriver.runDeltaProbe();
      if (snap && snap.ok && !snap.authRedirected && !snap.captchaDetected) {
        this.lastDeltaProbe = snap;
        this.onDeltaProbePersist?.(snap);
        this.clearRiskPause("auto_probe");
        this.log("ok", "检测到抖店验证已通过，工作站自动恢复运行");
        this.emit();
        return { recovered: true };
      }
      return {
        recovered: false,
        reason: snap?.authRedirected ? "auth_expired" : snap?.captchaDetected ? "captcha" : "probe_unavailable",
      };
    } catch {
      return { recovered: false, reason: "probe_error" };
    } finally {
      this.riskProbeInFlight = false;
    }
  }

  private scheduleNextRiskRecoveryProbe(): void {
    if (this.riskRecoveryTimer) {
      clearTimeout(this.riskRecoveryTimer);
      this.riskRecoveryTimer = undefined;
    }
    if (!this.riskPaused || !this.config.autopilotEnabled || this.config.autoResumeAfterVerify === false) {
      return;
    }
    if (this.riskRecoveryAutoProbes >= MAX_AUTO_RISK_PROBES) {
      return;
    }
    const delayMs =
      RISK_RECOVERY_BACKOFF_MS[Math.min(this.riskRecoveryAutoProbes, RISK_RECOVERY_BACKOFF_MS.length - 1)] ?? 300_000;
    this.riskRecoveryTimer = setTimeout(() => {
      this.riskRecoveryTimer = undefined;
      if (!this.riskPaused || !this.config.autopilotEnabled || this.config.autoResumeAfterVerify === false) return;
      if (this.running || this.riskProbeInFlight) {
        this.scheduleNextRiskRecoveryProbe();
        return;
      }
      this.riskRecoveryAutoProbes++;
      const finishAttempt = (recovered: boolean) => {
        if (recovered || !this.riskPaused) return;
        if (this.riskRecoveryAutoProbes >= MAX_AUTO_RISK_PROBES) {
          this.log(
            "warn",
            `风控自动复检已达 ${MAX_AUTO_RISK_PROBES} 次上限仍未恢复，已停止自动探测，等待人工完成后手动复检或解除熔断`,
          );
          this.emit();
          return;
        }
        this.scheduleNextRiskRecoveryProbe();
      };
      void this.probeRiskRecovery().then(
        (res) => finishAttempt(res.recovered),
        () => finishAttempt(false),
      );
    }, delayMs);
    this.riskRecoveryTimer.unref?.();
  }

  private assertNotRiskPaused(actionLabel: string): void {
    if (!this.riskPaused) return;
    const kindLabel = this.riskPaused.kind === "auth_expired" ? "登录失效" : "安全验证";
    throw new Error(
      `RISK_PAUSED: 工作站处于${kindLabel}熔断暂停态（${this.riskPaused.reason}），已拦截 ${actionLabel}，请先人工完成验证并解除熔断`,
    );
  }

  private assertEngineWriteAllowed(action: DoudianOutboundWriteAction, sourceCloudEndpointUrl?: string): void {
    this.assertNotRiskPaused(action);
    const currentEndpoint = this.config.cloudEndpointUrl.trim();
    const provenance = sourceCloudEndpointUrl?.trim() || this.activeRunCloudEndpointUrl?.trim() || "";
    if (this.doudianOrigin) {
      assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: currentEndpoint,
        ...(provenance ? { sourceCloudEndpointUrl: provenance } : {}),
        doudianOrigin: this.doudianOrigin,
        action,
      });
    }
    if (provenance && currentEndpoint && provenance !== currentEndpoint) {
      throw new Error(
        `CLOUD_ENDPOINT_CHANGED_MID_RUN: 安全红线拦截（${action}）：任务执行期间后台库地址发生切换，已中止本次写入以防跨库误写`,
      );
    }
  }

  private setRiskPause(
    kind: "captcha" | "auth_expired",
    reason: string,
    optsOrExportUrl?:
      | string
      | {
          exportPageUrl?: string;
          triggerSource?: string;
          triggerPath?: string;
          pageUrl?: string;
          verifyType?: string;
          screenshotPath?: string;
        },
  ): void {
    const opts = typeof optsOrExportUrl === "string" ? { exportPageUrl: optsOrExportUrl } : (optsOrExportUrl ?? {});
    const recentCtx = this.forensics?.consumeRecentRiskContext(30_000);
    const incident = this.forensics?.recordIncident({
      kind,
      reason,
      verifyType: opts.verifyType ?? recentCtx?.verifyType,
      triggerPhase: this.phase,
      triggerSource: opts.triggerSource ?? recentCtx?.triggerSource,
      triggerPath: opts.triggerPath ?? recentCtx?.triggerPath,
      pageUrl: opts.pageUrl ?? recentCtx?.pageUrl ?? opts.exportPageUrl,
      screenshotPath: opts.screenshotPath ?? recentCtx?.screenshotPath,
      recentLogs: this.recentLogs.slice(0, 20),
      config: this.getConfig() as unknown as Record<string, unknown>,
    });
    this.riskPaused = {
      kind,
      reason,
      pausedAt: this.nowFn(),
      ...(opts.exportPageUrl ? { exportPageUrl: opts.exportPageUrl } : {}),
      ...(incident?.incidentId ? { incidentId: incident.incidentId } : {}),
    };
    this.riskRecoveryAutoProbes = 0;
    this.onRiskPausedPersist?.({ ...this.riskPaused });
    this.scheduleNextRiskRecoveryProbe();
    this.log("error", `零重试风控熔断已触发（${kind}）：${reason}，所有自动巡航已暂停等待人工处理`);
    this.notifyHumanAlert(
      `risk_${kind}`,
      kind === "captcha" ? "无限天真 · 抖店触发验证" : "无限天真 · 抖店登录已失效",
      `${reason}，请尽快前往浏览器处理后恢复自动巡航`,
    );
    this.emit();
  }

  /** Clears active risk/auth circuit breaker after human operator finishes verification or re-login. */
  clearRiskPause(recoveryMethod: "auto_probe" | "manual_resume" = "manual_resume"): void {
    const prevIncidentId = this.riskPaused?.incidentId;
    if (prevIncidentId) {
      this.forensics?.markIncidentResolved(prevIncidentId, recoveryMethod);
    }
    this.riskPaused = undefined;
    this.riskRecoveryAutoProbes = 0;
    if (this.riskRecoveryTimer) {
      clearTimeout(this.riskRecoveryTimer);
      this.riskRecoveryTimer = undefined;
    }
    this.onRiskPausedPersist?.(undefined);
    this.exceptions = this.exceptions.filter((e) => e.kind !== "auth_expired" && e.kind !== "captcha");
    this.log("info", "人工已确认解除风控熔断，工作站恢复自动巡航");
    this.emit();
    if (!this.running) {
      this.onIdle?.();
    }
  }

  /** Runs lightweight 171ms delta probe, persists snapshot, and trips risk circuit breaker on auth/captcha. */
  async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot | null> {
    const snap = await this.egoDriver.runDeltaProbe();
    if (!snap) return null;
    this.lastDeltaProbe = snap;
    this.onDeltaProbePersist?.(snap);
    if (snap.authRedirected) {
      this.pushException({
        kind: "auth_expired",
        severity: "critical",
        title: "抖店或后台登录已失效",
        detail: "轻探针检测到抖店登录已失效，请在 ego lite 中重新扫码登录",
      });
      this.setRiskPause("auth_expired", "抖店轻探针检测到登录已失效");
    } else if (snap.captchaDetected) {
      this.pushException({
        kind: "captcha",
        severity: "critical",
        title: "抖店触发安全验证，自动任务已暂停",
        detail: "轻探针检测到安全验证，请人工在浏览器中完成后恢复自动巡航",
      });
      this.setRiskPause("captcha", "抖店轻探针检测到安全验证");
    } else {
      this.emit();
    }
    return snap;
  }

  /** Scans local CSV/XLSX hot-folder and atomically ingests paired orders+refunds, logistics, and shipping bills. */
  async scanCsvHotFolder(): Promise<CsvHotFolderScanResult> {
    if (this.hotFolderScanInFlight) {
      return (
        this.lastHotFolderScan ?? {
          scannedFiles: 0,
          skippedDuplicateFiles: 0,
          ingestedFiles: [],
          deferredUnpairedOrders: [],
          warnings: [],
          errors: [],
          committedOrders: 0,
          committedRefunds: 0,
          committedLogistics: 0,
          committedBills: 0,
          cancelPickupPendingPackageIds: [],
          nextProcessedHashes: { ...this.processedCsvHashes },
        }
      );
    }
    this.hotFolderScanInFlight = true;
    try {
      const hotFolderDir = (this.config.csvHotFolderDir ?? this.defaultHotFolderDir ?? "").trim();
      const res = await scanAndIngestCsvHotFolder({
        hotFolderDir,
        cloud: this.cloud,
        doudianShopId: this.config.doudianShopId,
        processedHashes: this.processedCsvHashes,
        onProcessedHashesChange: (next) => {
          this.processedCsvHashes = next;
          this.onProcessedCsvHashesPersist?.(next);
        },
        nowFn: this.nowFn,
      });
      this.processedCsvHashes = res.nextProcessedHashes;
      this.lastHotFolderScan = res;
      if (res.ingestedFiles.length > 0) {
        this.log(
          "ok",
          `热文件夹入库 ${res.ingestedFiles.length} 份文件（订单 ${res.committedOrders} / 售后 ${res.committedRefunds} / 物流 ${res.committedLogistics} / 运费 ${res.committedBills}）`,
        );
      }
      if (res.deferredUnpairedOrders.length > 0) {
        this.log("warn", `热文件夹暂缓 ${res.deferredUnpairedOrders.length} 份未配对订单表（等待同批售后表）`);
      }
      if (res.warnings.length > 0) {
        this.log("warn", `热文件夹扫描跳过部分异常行（${res.warnings.length} 条警告）：${res.warnings.slice(0, 2).join("；")}`);
      }
      if (res.errors.length > 0) {
        this.log("warn", `热文件夹扫描存在 ${res.errors.length} 条错误：${res.errors.slice(0, 2).join("；")}`);
      }
      this.emit();
      return res;
    } finally {
      this.hotFolderScanInFlight = false;
    }
  }

  /** Triggers zero-DOM-click Doudian Export Center report with 3-min/5-min cooldown & auto hot-folder ingest. */
  async triggerExportAndIngest(
    reportKind: DoudianExportReportKind,
    lookbackDays?: number,
  ): Promise<DoudianExportTriggerResult> {
    if (this.riskPaused) {
      return {
        ok: false,
        reportKind,
        status: "needs_human_verify",
        verifyType: this.riskPaused.kind,
        ...(this.riskPaused.exportPageUrl ? { exportPageUrl: this.riskPaused.exportPageUrl } : {}),
        reason: `工作站处于风控熔断暂停态（${this.riskPaused.reason}），已跳过抖店 ${reportKind} 导出`,
      };
    }
    return this.runExclusive("sync_orders", `正在触发抖店 ${reportKind} 导出并入库...`, () =>
      this.runExportAndIngestInternal(reportKind, lookbackDays),
    );
  }

  private async runExportAndIngestInternal(
    reportKind: DoudianExportReportKind,
    lookbackDays?: number,
  ): Promise<DoudianExportTriggerResult> {
    if (this.riskPaused) {
      return {
        ok: false,
        reportKind,
        status: "needs_human_verify",
        verifyType: this.riskPaused.kind,
        ...(this.riskPaused.exportPageUrl ? { exportPageUrl: this.riskPaused.exportPageUrl } : {}),
        reason: `工作站处于风控熔断暂停态（${this.riskPaused.reason}），已跳过抖店 ${reportKind} 导出`,
      };
    }
    const nowMs = this.nowFn();
    const cooldownUntil = this.exportCooldownUntil[reportKind] ?? 0;
    if (cooldownUntil > nowMs) {
      const waitSec = Math.max(1, Math.ceil((cooldownUntil - nowMs) / 1000));
      return {
        ok: false,
        reportKind,
        status: "cooldown",
        reason: `抖店 ${reportKind} 导出处于冷却期内，请 ${waitSec} 秒后再试`,
      };
    }

    const endSec = Math.floor(nowMs / 1000);
    const days = Math.max(1, Math.min(30, Math.floor(lookbackDays ?? 7)));
    const startSec = endSec - days * 86400;
    const saveDir = (this.config.csvHotFolderDir ?? this.defaultHotFolderDir ?? ".local-dev/csv-hotfolder").trim();

    const res = await this.egoDriver.triggerExportReport({
      reportKind,
      startSec,
      endSec,
      saveDir,
    });

    const cooldownMs =
      res.status === "failed"
        ? 3 * 60_000
        : reportKind === "orders" || reportKind === "aftersales"
          ? 5 * 60_000
          : 3 * 60_000;
    if (res.status === "downloaded" || res.status === "queued" || res.status === "cooldown" || res.status === "failed") {
      this.exportCooldownUntil = {
        ...this.exportCooldownUntil,
        [reportKind]: this.nowFn() + cooldownMs,
      };
      this.onExportCooldownsPersist?.({ ...this.exportCooldownUntil });
    }

    if (res.status === "needs_human_verify") {
      const kind: "captcha" | "auth_expired" = res.verifyType === "auth_expired" ? "auth_expired" : "captcha";
      this.pushException({
        kind,
        severity: "critical",
        title: `抖店导出（${reportKind}）触发人工验证`,
        detail: res.reason || "请在抖店导出中心完成安全验证后恢复自动巡航",
      });
      this.setRiskPause(kind, res.reason || `抖店导出（${reportKind}）需要人工验证`, {
        ...(res.verifyType ? { verifyType: res.verifyType } : {}),
        triggerSource: "export_center",
        ...(res.exportPageUrl ? { exportPageUrl: res.exportPageUrl } : {}),
      });
      return res;
    }

    if (res.status === "downloaded") {
      this.log("ok", `抖店导出文件已下载（${reportKind}）：${res.fileName ?? res.savedPath ?? ""}`);
      try {
        await this.scanCsvHotFolder();
      } catch (err) {
        this.log("warn", `导出后自动扫描热文件夹异常：${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (res.status === "queued") {
      this.log("info", `抖店导出任务已排队（${reportKind} · taskId=${res.taskId ?? "-"}），等待生成完成后入库`);
      this.emit();
    } else {
      this.log("warn", `抖店导出未完成（${reportKind} · ${res.status}）：${res.reason ?? "未知原因"}`);
      this.emit();
    }
    return res;
  }

  /** Drains passive Frontier WebSocket push events and schedules debounced wakeups (zero extra network traffic). */
  async pollFrontierPush(): Promise<{
    installed: boolean;
    wsReadyState: number | null;
    events: FrontierPushEvent[];
    triggeredAction?: string;
    triggeredActions?: string[];
  }> {
    if (this.running || this.frontierPollInFlight) {
      return {
        installed: this.frontierStatus.installed,
        wsReadyState: this.frontierStatus.wsReadyState,
        events: [],
      };
    }
    this.frontierPollInFlight = true;
    try {
      const drained = await this.egoDriver.drainFrontierEvents();
      const prevInstalled = this.frontierStatus.installed;
      const prevReady = this.frontierStatus.wsReadyState;
      const existingIds = new Set(this.frontierStatus.recentEvents.map((e) => e.id));
      const newlyAdded: FrontierPushEvent[] = [];
      for (const ev of drained.events) {
        if (!existingIds.has(ev.id)) {
          existingIds.add(ev.id);
          newlyAdded.push(ev);
        }
      }
      const nextRecent = [...newlyAdded.slice().reverse(), ...this.frontierStatus.recentEvents].slice(0, 30);
      const lastEventAt =
        newlyAdded.length > 0
          ? newlyAdded[newlyAdded.length - 1]!.ts || this.nowFn()
          : this.frontierStatus.lastEventAt;
      this.frontierStatus = {
        installed: drained.installed,
        wsReadyState: drained.wsReadyState,
        ...(lastEventAt ? { lastEventAt } : {}),
        recentEvents: nextRecent,
      };

      const triggeredActions: string[] = [];
      if (!this.running && !this.riskPaused && this.config.enableFrontierPush !== false && newlyAdded.length > 0) {
        const hasExportReady = newlyAdded.some((e) => e.kind === "export_ready");
        const aftersaleEvent = newlyAdded.find((e) => e.kind === "aftersale_alert");
        const orderOrUrgentEvent = newlyAdded.find((e) => e.kind === "new_order" || e.kind === "urgent_ship");

        if (hasExportReady) {
          triggeredActions.push("scan_csv_hotfolder");
          this.log("info", "收到抖店 Frontier 导出就绪推送，自动触发热文件夹扫描");
          void this.scanCsvHotFolder().catch(() => {});
        }

        const nowMs = this.nowFn();
        if (aftersaleEvent) {
          const canWakeAftersale =
            this.lastFrontierAftersaleWakeAt === 0 || nowMs - this.lastFrontierAftersaleWakeAt >= 60_000;
          if (canWakeAftersale) {
            this.lastFrontierAftersaleWakeAt = nowMs;
            triggeredActions.push("sync_orders");
            this.log("info", `收到抖店 Frontier 售后高优推送（${aftersaleEvent.summary}），立即唤醒抓单拦退`);
            void this.runOrdersAndStockCruise({ pullOnly: true }).catch(() => {});
          }
        } else if (orderOrUrgentEvent) {
          const canWakeCruise =
            this.lastFrontierCruiseWakeAt === 0 || nowMs - this.lastFrontierCruiseWakeAt >= 30_000;
          if (canWakeCruise) {
            this.lastFrontierCruiseWakeAt = nowMs;
            triggeredActions.push("sync_orders");
            this.log("info", `收到抖店 Frontier 实时推送（${orderOrUrgentEvent.summary}），自动唤醒抓单拦退`);
            void this.runOrdersAndStockCruise({ pullOnly: true }).catch(() => {});
          }
        }
      }
      const triggeredAction = triggeredActions.length > 0 ? triggeredActions.join("+") : undefined;

      if (newlyAdded.length > 0 || prevInstalled !== drained.installed || prevReady !== drained.wsReadyState) {
        this.emit();
      }

      return {
        installed: drained.installed,
        wsReadyState: drained.wsReadyState,
        events: drained.events,
        ...(triggeredAction ? { triggeredAction, triggeredActions } : {}),
      };
    } finally {
      this.frontierPollInFlight = false;
    }
  }

  /** 拉取云端系统设置快照，并按需对齐渠道驱动（缺本地 OpenAPI 凭证时优雅回落 ego_cdp）。 */
  async syncCloudSettings(): Promise<CloudWorkstationSettings | null> {
    if (!this.cloud) return null;
    let snap: CloudWorkstationSettings;
    try {
      snap = await this.cloud.invoke<CloudWorkstationSettings>("admin.getSettingsSnapshot", {});
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
    if (!snap || typeof snap !== "object") return null;

    this.cloudSettings = snap;
    const cloudDriver = snap.doudian?.driver;
    if ((cloudDriver === "ego_cdp" || cloudDriver === "doudian_openapi") && cloudDriver !== this.config.channelDriver) {
      try {
        this.adapter.setActiveDriver(cloudDriver);
        this.config.channelDriver = cloudDriver;
        this.onConfigPersist?.(this.getConfig());
        this.log("info", `已按云端系统设置切换渠道驱动至 ${cloudDriver}`);
      } catch (err) {
        if (cloudDriver === "doudian_openapi") {
          this.log("warn", "云端已切至 doudian_openapi，但本机尚未配置抖店开放平台凭证，继续使用 ego_cdp");
        } else {
          this.log("warn", `同步云端渠道驱动 ${cloudDriver} 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    this.emit();
    return snap;
  }

  private restartScheduleIfNeeded(): void {
    this.dispose();
    if (!this.config.autopilotEnabled) return;
    const ms = Math.max(5, Math.min(120, this.config.syncIntervalMin)) * 60_000;
    this.timer = setInterval(() => {
      if (this.running || this.riskPaused) return;
      void this.runOrdersAndStockCruise().catch(() => {});
    }, ms);
    this.timer.unref();

    // Q-01: Daily CST clock check triggering 09:30 morning reconcile and 15:30 dispatch wave (once per CST day)
    this.dailyClockTimer = setInterval(() => {
      if (this.running || this.riskPaused) return;
      void this.tickDailySchedule().catch(() => {});
    }, 60_000);
    this.dailyClockTimer.unref();

    if (this.config.enableFrontierPush !== false) {
      this.frontierTimer = setInterval(() => {
        if (this.running || this.riskPaused) return;
        void this.pollFrontierPush().catch(() => {});
      }, 15_000);
      this.frontierTimer.unref();
    }

    this.scheduleNextRiskRecoveryProbe();
  }

  private canRunDailySlot(slot: DailyScheduleSlot, dateKey: string, nowMs: number): boolean {
    const state = this.dailySlotFailures[slot];
    if (!state || state.dateKey !== dateKey) {
      if (state) delete this.dailySlotFailures[slot];
      return true;
    }
    if (state.failures >= MAX_DAILY_SLOT_FAILURES) return false;
    return nowMs >= state.nextRetryAt;
  }

  private recordDailySlotFailure(slot: DailyScheduleSlot, dateKey: string, nowMs: number): void {
    const prev = this.dailySlotFailures[slot];
    const sameDay = prev && prev.dateKey === dateKey;
    const failures = (sameDay ? prev.failures : 0) + 1;
    const delayMs =
      DAILY_RETRY_BACKOFF_MS[Math.min(failures - 1, DAILY_RETRY_BACKOFF_MS.length - 1)] ?? 30 * 60_000;
    const exhaustedLogged = sameDay ? Boolean(prev.exhaustedLogged) : false;
    const nextState: DailySlotFailureState = {
      dateKey,
      failures,
      nextRetryAt: nowMs + delayMs,
      exhaustedLogged,
    };
    if (failures >= MAX_DAILY_SLOT_FAILURES && !nextState.exhaustedLogged) {
      nextState.exhaustedLogged = true;
      this.log("warn", `今日定时任务（${slot}）已连续失败 ${failures} 次，当日不再自动重试，请排查后手动执行`);
      this.emit();
    }
    this.dailySlotFailures[slot] = nextState;
  }

  private clearDailySlotFailure(slot: DailyScheduleSlot): void {
    delete this.dailySlotFailures[slot];
  }

  private persistDailyScheduleState(): void {
    this.onDailySchedulePersist?.({
      ...(this.lastReconcileSuccessDateKey ? { lastReconcileDateKey: this.lastReconcileSuccessDateKey } : {}),
      ...(this.lastMorningDispatchSuccessDateKey ? { lastMorningDispatchDateKey: this.lastMorningDispatchSuccessDateKey } : {}),
      ...(this.lastDispatchSuccessDateKey ? { lastDispatchDateKey: this.lastDispatchSuccessDateKey } : {}),
    });
  }

  /**
   * Q-01 / P0-2: CST daily scheduler for 09:30 morning reconcile and shipPolicy-aware dispatch waves
   * (`dual`: 10:30 + 15:30, `single`: 15:30, `manual`: no scheduled auto-dispatch).
   * Applies exponential retry backoff (5m -> 15m -> 30m, max 3 attempts per CST day) on non-risk failures.
   */
  async tickDailySchedule(nowMs: number = this.nowFn()): Promise<{ triggered: "reconcile" | "dispatch" | "none" }> {
    if (!this.config.autopilotEnabled || this.running || this.riskPaused) return { triggered: "none" };
    const dateKey = formatCstYmd(nowMs);
    const hm = formatCstHm(nowMs);
    const reconcileTime = this.config.reconcileTimeCst ?? "09:30";
    const morningDispatchTime = this.config.morningDispatchTimeCst ?? "10:30";
    const dispatchTime = this.config.dispatchTimeCst ?? "15:30";
    const shipPolicy = this.cloudSettings?.doudian?.shipPolicy ?? "single";

    if (
      this.config.autoReconcileDaily !== false &&
      hm >= reconcileTime &&
      this.lastReconcileSuccessDateKey !== dateKey &&
      this.canRunDailySlot("reconcile", dateKey, nowMs)
    ) {
      try {
        await this.reconcileParcelsAndBills();
        this.clearDailySlotFailure("reconcile");
        this.lastReconcileSuccessDateKey = dateKey;
        this.persistDailyScheduleState();
        return { triggered: "reconcile" };
      } catch (err) {
        if (!this.riskPaused) {
          this.recordDailySlotFailure("reconcile", dateKey, nowMs);
        }
        throw err;
      }
    }

    if (shipPolicy === "manual") {
      return { triggered: "none" };
    }

    if (
      shipPolicy === "dual" &&
      hm >= morningDispatchTime &&
      hm < dispatchTime &&
      this.lastMorningDispatchSuccessDateKey !== dateKey &&
      this.canRunDailySlot("morning_dispatch", dateKey, nowMs)
    ) {
      try {
        await this.executeDispatchWave();
        this.clearDailySlotFailure("morning_dispatch");
        this.lastMorningDispatchSuccessDateKey = dateKey;
        this.persistDailyScheduleState();
        return { triggered: "dispatch" };
      } catch (err) {
        if (!this.riskPaused) {
          this.recordDailySlotFailure("morning_dispatch", dateKey, nowMs);
        }
        throw err;
      }
    }

    if (
      hm >= dispatchTime &&
      this.lastDispatchSuccessDateKey !== dateKey &&
      this.canRunDailySlot("dispatch", dateKey, nowMs)
    ) {
      try {
        await this.executeDispatchWave();
        this.clearDailySlotFailure("dispatch");
        this.lastDispatchSuccessDateKey = dateKey;
        this.persistDailyScheduleState();
        return { triggered: "dispatch" };
      } catch (err) {
        if (!this.riskPaused) {
          this.recordDailySlotFailure("dispatch", dateKey, nowMs);
        }
        throw err;
      }
    }

    return { triggered: "none" };
  }

  private log(level: WorkstationLogEntry["level"], text: string): void {
    this.recentLogs.unshift({ ts: Date.now(), level, text: redactSensitiveText(text) });
    if (this.recentLogs.length > 40) this.recentLogs.length = 40;
  }

  private pushException(item: Omit<WorkstationExceptionCard, "id" | "createdAt">): void {
    const cleanTitle = redactSensitiveText(item.title);
    const cleanDetail = redactSensitiveText(item.detail);
    const dup = this.exceptions.find((e) => e.kind === item.kind && e.title === cleanTitle);
    if (dup) return;
    this.exceptions.unshift({
      ...item,
      title: cleanTitle,
      detail: cleanDetail,
      id: `exc_${crypto.randomBytes(4).toString("hex")}`,
      createdAt: Date.now(),
    });
    if (this.exceptions.length > 30) this.exceptions.length = 30;
  }

  private emit(): void {
    this.onStateChange?.(this.getSnapshot());
  }

  private async runExclusive<T>(
    phase: WorkstationStateSnapshot["phase"],
    taskText: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (this.running) {
      throw new Error(`工作站正忙（当前阶段：${this.currentTaskText}），请稍后再试`);
    }
    this.running = true;
    this.activeRunCloudEndpointUrl = this.config.cloudEndpointUrl.trim();
    this.phase = phase;
    this.currentTaskText = taskText;
    this.emit();
    try {
      const result = await fn();
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith("RISK_PAUSED:")) {
        throw err;
      }
      this.log("error", msg);
      const riskKind = classifyRiskOrAuthError(err);
      if (riskKind === "auth_expired") {
        this.pushException({
          kind: "auth_expired",
          severity: "critical",
          title: "抖店或后台登录已失效",
          detail: msg,
        });
        this.setRiskPause("auth_expired", msg);
      } else if (riskKind === "captcha") {
        this.pushException({
          kind: "captcha",
          severity: "critical",
          title: "抖店触发安全验证，自动任务已暂停",
          detail: msg,
        });
        this.setRiskPause("captcha", msg);
      } else {
        this.pushException({
          kind: "system_error",
          severity: "warn",
          title: `${taskText}受阻`,
          detail: msg,
        });
      }
      throw err;
    } finally {
      const wasAborted = this.abortRequested;
      this.running = false;
      this.abortRequested = false;
      this.activeRunCloudEndpointUrl = undefined;
      this.phase = "idle";
      this.currentTaskText = this.manualStopped ? "已暂停自动巡航" : "待命";
      this.emit();
      if (!this.riskPaused && !this.manualStopped && !wasAborted) {
        this.onIdle?.();
      }
    }
  }

  /** M1: 只读 6 大业务页原生 JSON 全量巡检（零写操作、零副作用）。 */
  async runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> {
    return this.runExclusive("readonly_sweep", "正在旁路只读巡检抖店 6 大核心页 JSON...", async () => {
      const summary = await this.egoDriver.runReadonlySixPageSweep();
      this.lastReadonlySweep = summary;
      this.lastReadonlySweepAt = Date.now();
      if (summary.authRedirectedPages.length > 0) {
        this.pushException({
          kind: "auth_expired",
          severity: "critical",
          title: `抖店登录已过期（${summary.authRedirectedPages.join("、")}）`,
          detail: "请在 ego lite 中重新扫码登录抖店后台后重试。",
        });
        this.setRiskPause("auth_expired", `6页巡检检测到登录过期（${summary.authRedirectedPages.join("、")}）`);
      }
      if (summary.captchaPages.length > 0) {
        this.pushException({
          kind: "captcha",
          severity: "critical",
          title: `抖店触发验证（${summary.captchaPages.join("、")}）`,
          detail: "请人工完成验证后继续。",
        });
        if (!this.riskPaused) {
          this.setRiskPause("captcha", `6页巡检检测到安全验证（${summary.captchaPages.join("、")}）`);
        }
      }
      this.log(
        "ok",
        `6页只读巡检完成：商品 ${summary.products.length}、订单 ${summary.ordersCount}、售后 ${summary.aftersalesCount}、包裹 ${summary.parcelsCount}（实揽 ${summary.pickedUpCount} / 待揽 ${summary.pickupScheduledOnlyCount}）、地址 ${summary.addressBook.normalAddressCount}/500、账单 ${summary.billsCount}`,
      );
      return summary;
    });
  }

  /** M1+M3: 拉取订单/售后入库 + 高危制作中退单无敏举证 + 可选免审库存自动校准。 */
  async runOrdersAndStockCruise(opts?: { pullOnly?: boolean; forceFull?: boolean }): Promise<{ orders: OrdersPullResult; stock?: StockSyncResult }> {
    const orders = await this.runExclusive("sync_orders", "正在旁路抓单与实时拦退...", async () => {
      const startedAt = this.nowFn();
      const overflowStickyActive =
        this.lastOverflowAt > 0 && startedAt - this.lastOverflowAt < AUTO_OVERFLOW_STICKY_MS;
      const useScheduledCsv =
        this.config.syncMode === "scheduled_csv" ||
        (this.config.syncMode !== "page_json" &&
          (Boolean(this.lastOrderPull?.overflowWarning?.overflow) || overflowStickyActive));

      let res: OrdersPullResult;
      if (useScheduledCsv) {
        let latestScan = await this.scanCsvHotFolder();
        const hasFreshPaired =
          latestScan.ingestedFiles.some((f) => f.kind === "orders") &&
          latestScan.ingestedFiles.some((f) => f.kind === "refunds");
        if (!hasFreshPaired && !this.riskPaused) {
          await this.runExportAndIngestInternal("aftersales");
          if (!this.riskPaused) {
            await this.runExportAndIngestInternal("orders");
          }
          if (this.lastHotFolderScan) {
            latestScan = this.lastHotFolderScan;
          }
        }
        res = {
          driver: this.config.channelDriver,
          ordersCount: latestScan.committedOrders,
          aftersalesCount: latestScan.committedRefunds,
          skippedClosedAftersales: 0,
          highRiskMakingRefunds: [],
          captureMetrics: {
            orderPagesCaptured: 0,
            orderCaptureMethod: "scheduled_csv",
            aftersalePagesCaptured: 0,
            aftersaleCaptureMethod: "scheduled_csv",
            durationMs: Math.max(0, this.nowFn() - startedAt),
          },
          committedSummary: {
            createdPackages: latestScan.committedOrders,
            mergedOrders: 0,
            cancelledPreMake: 0,
            cancelPickupPendingPackageIds: [...latestScan.cancelPickupPendingPackageIds],
          },
        };
      } else {
        const hasAdapterPullOverride = Object.prototype.hasOwnProperty.call(this.adapter, "pullOrdersAndAftersales");
        if (this.config.channelDriver === "ego_cdp" && !hasAdapterPullOverride) {
          const hadPriorProbe = Boolean(this.lastDeltaProbe?.ok);
          res = await this.egoDriver.pullOrdersAndAftersales({
            forceFull: opts?.forceFull,
            priorDeltaProbe: this.lastDeltaProbe,
            onDeltaProbe: (snap) => {
              this.lastDeltaProbe = snap;
              this.onDeltaProbePersist?.(snap);
            },
          });
          if (!hadPriorProbe && !this.riskPaused) {
            const seedProbe = await this.egoDriver.runDeltaProbe().catch(() => null);
            if (seedProbe?.authRedirected) {
              this.lastDeltaProbe = seedProbe;
              this.onDeltaProbePersist?.(seedProbe);
              throw new Error("AUTH_EXPIRED: 订单抓取后轻探针检测到抖店登录已失效");
            }
            if (seedProbe?.captchaDetected) {
              this.lastDeltaProbe = seedProbe;
              this.onDeltaProbePersist?.(seedProbe);
              throw new Error("CAPTCHA_REQUIRED: 订单抓取后轻探针检测到抖店安全验证");
            }
            if (seedProbe?.ok) {
              this.lastDeltaProbe = seedProbe;
              this.onDeltaProbePersist?.(seedProbe);
            }
          }
        } else {
          res = await this.adapter.pullOrdersAndAftersales();
        }
      }

      this.lastOrderPull = res;
      if (res.highRiskMakingRefunds.length > 0) {
        const prefetched = res.highRiskMakingRefundCards ?? {};
        const missingIds = res.highRiskMakingRefunds.filter((oid) => !prefetched[oid]);
        const extraCardMap =
          missingIds.length > 0 && this.cloud
            ? await batchLookupFulfillmentCards(this.cloud, missingIds)
            : new Map<string, OrderFulfillmentCard>();
        for (const oid of res.highRiskMakingRefunds) {
          const card = prefetched[oid] ?? extraCardMap.get(oid) ?? { found: false, externalOrderId: oid };
          const guard = evaluateAftersaleGuard(card);
          this.pushException({
            kind: "making_refund_alert",
            severity: "critical",
            title: `高危制作中退单 ${oid}（严防误同意）`,
            detail: guard.headline,
            externalOrderId: oid,
            evidenceCopy: [guard.headline, ...guard.bullets].join("\n"),
          });
        }
        this.notifyHumanAlert(
          "making_refund",
          "无限天真 · 制作中紧急退单",
          `检测到 ${res.highRiskMakingRefunds.length} 笔制作中退单（${res.highRiskMakingRefunds[0]}），已自动冻结待核实`,
        );
      }
      if (res.overflowWarning?.overflow) {
        this.lastOverflowAt = this.nowFn();
        this.log(
          "warn",
          `单量接近/超出页面直抓阈值（${res.overflowWarning.utilizationPct}%）：${res.overflowWarning.reason ?? "建议切定时导出 CSV"}`,
        );
        this.notifyHumanAlert(
          "overflow_csv",
          "无限天真 · 建议切换表格导单",
          `当前单量已达页面直调阈值 ${res.overflowWarning.utilizationPct}%，请前往总控台切定时导表`,
        );
      }
      // S-12 + B-08: Auto-cancel confirmed refunds whose Doudian courier booking is still `pickup_scheduled`.
      // Skip redundant `admin.overview` when commitDouyinCsv explicitly returned `cancelPickupPendingPackageIds: []` or delta probe short-circuited!
      const pendingCancelIds = res.committedSummary?.cancelPickupPendingPackageIds;
      const shouldQueryPendingCancels =
        this.config.autoCancelUnpickedRefunds !== false &&
        !res.captureMetrics?.deltaProbeShortCircuited &&
        (pendingCancelIds === undefined || pendingCancelIds.length > 0);
      if (
        shouldQueryPendingCancels &&
        this.cloud &&
        (this.config.channelDriver === "ego_cdp" || this.usesBrowserForDispatch)
      ) {
        try {
          const overviewSourceEndpoint = this.config.cloudEndpointUrl.trim();
          const ov = await this.cloud.invoke<{
            aftersaleCases?: Array<{
              packageId: string;
              aftersaleState: string;
              externalOrderIds?: string[];
              trackingNo?: string;
            }>;
          }>("admin.overview", {});
          const nowMs = this.nowFn();
          this.pruneCancelPickupCooldowns(nowMs);
          const pendingFilter = pendingCancelIds ? new Set(pendingCancelIds) : null;
          const allPendingCancels = (ov?.aftersaleCases ?? []).filter(
            (c) =>
              c.aftersaleState === "cancel_pickup_pending" &&
              (!pendingFilter || pendingFilter.has(c.packageId)),
          );
          let skippedCooldownCount = 0;
          for (const item of allPendingCancels) {
            if (this.abortRequested || this.riskPaused) break;
            const cooldownUntil = this.cancelPickupCooldownUntil.get(item.packageId) ?? 0;
            if (cooldownUntil > nowMs) {
              skippedCooldownCount++;
              continue;
            }
            const primaryOrderId = item.externalOrderIds?.[0] ?? "";
            if (!primaryOrderId) continue;
            try {
              this.assertEngineWriteAllowed("cancel_pickup", overviewSourceEndpoint);
            } catch (fwErr) {
              this.log(
                "warn",
                `已按本机库安全红线跳过自动取消抖店未揽收寄件单（${primaryOrderId}）：${fwErr instanceof Error ? fwErr.message : String(fwErr)}`,
              );
              break;
            }
            const cRes = await this.egoDriver.cancelScheduledPickup({
              externalOrderId: primaryOrderId,
              trackingNo: item.trackingNo,
            });
            const detailRisk = cRes.outcome !== "cancelled" ? classifyRiskOrAuthError(cRes.detail) : null;
            if (detailRisk) {
              this.pushException({
                kind: detailRisk,
                severity: "critical",
                title: detailRisk === "auth_expired" ? "抖店或后台登录已失效" : "抖店触发安全验证，自动任务已暂停",
                detail: cRes.detail || "取消未揽收寄件单时触发登录或安全验证",
                externalOrderId: primaryOrderId,
              });
              this.setRiskPause(
                detailRisk,
                cRes.detail || `取消未揽收寄件单 ${primaryOrderId} 触发${detailRisk === "auth_expired" ? "登录失效" : "安全验证"}`,
              );
              break;
            }
            if (this.config.cloudEndpointUrl.trim() !== overviewSourceEndpoint) {
              this.log("warn", `自动撤件回执写入已拦截（${primaryOrderId}）：执行期间后台库地址发生切换`);
              break;
            }
            await this.cloud.invoke("admin.confirmDouyinPickupCancelled", {
              packageId: item.packageId,
              outcome: cRes.outcome,
              reason: cRes.detail,
            });
            if (cRes.outcome === "cancelled" || cRes.outcome === "already_picked_up") {
              this.cancelPickupCooldownUntil.delete(item.packageId);
            } else {
              const updatedNow = this.nowFn();
              this.pruneCancelPickupCooldowns(updatedNow);
              this.cancelPickupCooldownUntil.set(item.packageId, updatedNow + 30 * 60_000);
            }
            if (cRes.outcome === "cancelled") {
              this.log("ok", `已自动取消抖店未揽收寄件单 ${primaryOrderId}（包裹 ${item.packageId} 已转织女余货）`);
            } else {
              this.pushException({
                kind: "making_refund_alert",
                severity: "critical",
                title: cRes.outcome === "already_picked_up"
                  ? `退单 ${primaryOrderId} 已被揽收，已升格在途拦截`
                  : `退单 ${primaryOrderId} 自动取消寄件失败`,
                detail: cRes.detail,
                externalOrderId: primaryOrderId,
              });
            }
          }
          if (skippedCooldownCount > 0) {
            this.log("info", `${skippedCooldownCount} 笔未揽收退单处于 30 分钟冷却期内，本轮跳过重复页面检索（待处理项仍在后台收件箱）`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const riskKind = classifyRiskOrAuthError(err);
          if (riskKind) {
            this.pushException({
              kind: riskKind,
              severity: "critical",
              title: riskKind === "auth_expired" ? "抖店或后台登录已失效" : "抖店触发安全验证，自动任务已暂停",
              detail: msg,
            });
            this.setRiskPause(riskKind, msg);
          } else {
            this.log(
              "warn",
              `自动取消未揽收寄件单巡检异常（待处理项仍在后台收件箱）：${msg}`,
            );
          }
        }
      }
      this.log(
        "ok",
        res.captureMetrics?.deltaProbeShortCircuited
          ? `订单售后轻探针命中零增量短路（${res.captureMetrics.durationMs ?? 0}ms），已跳过全量翻页`
          : `订单售后同步完成：订单 ${res.ordersCount}，有效售后 ${res.aftersalesCount}，高危制作中退单 ${res.highRiskMakingRefunds.length}`,
      );
      return res;
    });

    if (opts?.pullOnly || !this.config.enableAutoStockCruise || !this.cloud || this.riskPaused || this.manualStopped) {
      return { orders };
    }
    const nowMs = this.nowFn();
    const AUTO_STOCK_CRUISE_MIN_INTERVAL_MS = 60 * 60_000;
    if (orders.captureMetrics?.deltaProbeShortCircuited) {
      this.log("info", "订单售后零增量，本轮跳过自动库存巡航（降低抖店商品接口频次防风控）");
      return { orders };
    }
    if (this.lastAutoStockCruiseAt > 0 && nowMs - this.lastAutoStockCruiseAt < AUTO_STOCK_CRUISE_MIN_INTERVAL_MS) {
      return { orders };
    }
    const stock = await this.runSafeStockCruise();
    return { orders, stock };
  }

  /** M3: 基于织女实时产能与免税红线自动刹车，免审校准抖店在架库存。 */
  async runSafeStockCruise(opts?: { horizonDays?: number; shareWeights?: Record<string, number> }): Promise<StockSyncResult> {
    this.assertNotRiskPaused("stock_update");
    return this.runExclusive("sync_stock", "正在按产能水位与免税红线校准抖店库存...", async () => {
      const planSourceEndpoint = this.config.cloudEndpointUrl.trim();
      this.assertEngineWriteAllowed("stock_update", planSourceEndpoint);
      if (!this.cloud) throw new Error("未连接云端后台，无法获取安全库存水位");
      const cloudSnap = await this.syncCloudSettings().catch(() => null);
      const horizonDays =
        opts?.horizonDays ??
        (isPositiveFiniteNumber(cloudSnap?.dispatch?.douyinHorizonDays) ? cloudSnap.dispatch.douyinHorizonDays : 5);
      const warnThresholdFen = isPositiveFiniteNumber(cloudSnap?.entity?.monthlyRevenueTaxAlertFen)
        ? cloudSnap.entity.monthlyRevenueTaxAlertFen
        : undefined;
      const hardStopFen = isPositiveFiniteNumber(cloudSnap?.entity?.taxBrakeFen)
        ? cloudSnap.entity.taxBrakeFen
        : undefined;
      const effectiveHardStopFen = hardStopFen ?? 9_500_000;

      const [plan, overview, assets] = await Promise.all([
        this.cloud.invoke<Record<string, {
          readyStock: number;
          craftCapacity: number;
          totalSafeQty: number;
          taxBrake?: { brakeLevel?: string; reason?: string; adjustedSafeQty?: number };
        }>>(
          "admin.liveSafeStockPlan",
          {
            horizonDays,
            ...(opts?.shareWeights ? { shareWeights: opts.shareWeights } : {}),
            doudianShopId: this.config.doudianShopId,
          },
        ),
        this.cloud.invoke<{ currentMonthSalesFen?: number }>("admin.overview", {}),
        this.cloud.invoke<{
          styles?: Array<{ _id: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }>;
          products?: Array<{ skuCode: string; priceFen: number }>;
        }>("admin.listCatalogStudioAssets", {}),
      ]);

      const currentMonthSalesFen = Number(overview?.currentMonthSalesFen ?? 0);
      const priceBySku = new Map<string, number>();
      for (const p of assets?.products ?? []) {
        if (p.skuCode && p.priceFen > 0) priceBySku.set(p.skuCode, p.priceFen);
      }
      const styleBySku = new Map<string, { doudianProductId?: string; autoSyncDoudianStock?: boolean }>();
      for (const st of assets?.styles ?? []) {
        if (st._id) styleBySku.set(st._id, st);
      }

      const targets: StockSyncTarget[] = [];
      let brakeHitReason: string | undefined;
      for (const [skuCode, v] of Object.entries(plan ?? {})) {
        let targetStock: number;
        if (v.taxBrake) {
          // Cloud `admin.liveSafeStockPlan` already computed & applied tax brake; never apply a second time (`ratio^2`).
          targetStock = v.totalSafeQty;
          if (v.taxBrake.brakeLevel && v.taxBrake.brakeLevel !== "normal" && v.taxBrake.reason) {
            brakeHitReason = v.taxBrake.reason;
          }
        } else {
          const brake = computeTaxBrakeSafeStock({
            baseSafeQty: v.totalSafeQty,
            readyStockQty: v.readyStock,
            currentMonthSalesFen,
            unitPriceFen: priceBySku.get(skuCode) ?? 5800,
            ...(warnThresholdFen !== undefined ? { warnThresholdFen } : {}),
            ...(hardStopFen !== undefined ? { hardStopFen } : {}),
          });
          if (brake.brakeLevel !== "normal" && brake.reason) brakeHitReason = brake.reason;
          targetStock = brake.adjustedSafeQty;
        }
        const styleMeta = styleBySku.get(skuCode);
        const weightVal = opts?.shareWeights?.[skuCode];
        // P0-4: Only auto-increase shelf stock when explicitly whitelisted (autoSyncDoudianStock === true) and weight > 0
        const allowAutoIncrease = styleMeta?.autoSyncDoudianStock === true && (weightVal === undefined || weightVal > 0);
        targets.push({
          skuCode,
          ...(styleMeta?.doudianProductId ? { productId: styleMeta.doudianProductId } : {}),
          targetStock,
          allowAutoIncrease,
        });
      }
      if (brakeHitReason) {
        this.pushException({
          kind: "tax_redline",
          severity: currentMonthSalesFen >= effectiveHardStopFen ? "critical" : "warn",
          title: "个体户月度免税红线自动刹车已触发",
          detail: brakeHitReason,
        });
      }

      this.assertEngineWriteAllowed("stock_update", planSourceEndpoint);
      const res = await this.adapter.syncProductSafeStocks(targets);
      this.lastStockSync = res;
      this.lastAutoStockCruiseAt = this.nowFn();
      if (res.readbackMismatches.length > 0) {
        this.pushException({
          kind: "stock_mismatch",
          severity: "warn",
          title: `库存自动校准存在 ${res.readbackMismatches.length} 项未对齐`,
          detail: res.readbackMismatches.slice(0, 3).join("；"),
          fallbackXlsxAction: "stock",
        });
      }
      this.log("ok", `安全库存巡航完成：更新 ${res.updated} 款，已对齐 ${res.skippedAligned} 款，异常 ${res.readbackMismatches.length} 项`);
      return res;
    });
  }

  /** M2: 黄金母版克隆建品（默认存草稿 + 3 重读回硬断言 + Tier-3 `.xlsx` 降级）。 */
  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    this.assertNotRiskPaused("product_clone");
    return this.runExclusive("creating_product", `正在克隆母版建品 ${spec.skuCode}...`, async () => {
      this.assertEngineWriteAllowed("product_clone");
      const res = await this.adapter.createProductFromTemplate(spec);
      if (!res.ok) {
        this.pushException({
          kind: "listing_fallback",
          severity: "warn",
          title: `自动建品 ${spec.skuCode} 已降级为官方 .xlsx 模板`,
          detail: (res.warnings ?? []).join("；") || "请点击下方按钮下载抖店官方 Excel 建品模板手动导入。",
          fallbackXlsxAction: "product",
        });
      } else {
        this.log("ok", `建品成功（${res.mode}）：${spec.skuCode} · 标题读回一致`);
      }
      return res;
    });
  }

  /** M3 + S-09: 执行 5 重硬锁在线寄件波次（支持 urgentOnly 临期优先 / weaverIds 过滤 / stop() 急停）。 */
  async executeDispatchWave(
    opts?: WorkstationDispatchWaveOptions & { dryRunReset?: boolean },
  ): Promise<DispatchWaveResult> {
    this.assertNotRiskPaused("dispatch_submit");
    return this.runExclusive("dispatching", "正在执行发前退单巡检与 5 锁在线寄件...", async () => {
      const dispatchSourceEndpoint = this.config.cloudEndpointUrl.trim();
      const effectiveMode = opts?.mode ?? this.config.autopilotMode;
      if (effectiveMode !== "assist_fill" && !opts?.dryRunReset) {
        this.assertEngineWriteAllowed("dispatch_submit", dispatchSourceEndpoint);
      }
      if (this.config.autoSkipBadAddress === false && this.cloud) {
        const queueRes = await this.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>(
          "admin.listDoudianDispatchQueue",
          {
            ...(this.config.doudianShopId ? { doudianShopId: this.config.doudianShopId } : {}),
            onlyEligibleNow: !opts?.singleWeaverId,
          },
        );
        let candidateGroups = opts?.singleWeaverId
          ? (queueRes?.groups ?? []).filter((g) => g.weaverId === opts.singleWeaverId)
          : [...(queueRes?.groups ?? [])];
        if (Array.isArray(opts?.weaverIds) && opts.weaverIds.length > 0) {
          const idSet = new Set(opts.weaverIds.map((s) => s.trim()).filter(Boolean));
          candidateGroups = candidateGroups.filter((g) => idSet.has(g.weaverId));
        }
        if (opts?.urgentOnly) {
          candidateGroups = candidateGroups.filter((g) => isUrgentDispatchGroup(g, this.nowFn()));
        }
        const badAddressGroups = candidateGroups.filter(
          (g) =>
            Boolean(g.blockedReason) ||
            g.doudianAddrSyncState !== "synced" ||
            !String(g.doudianAddressAlias ?? "").trim(),
        );
        if (badAddressGroups.length > 0) {
          const details: NonNullable<DispatchWaveResult["details"]> = badAddressGroups.map((g) => ({
            weaverId: g.weaverId,
            weaverNo: g.weaverNo,
            outcome: "blocked",
            reason:
              g.blockedReason === "dirty_addr_changed" || g.doudianAddrSyncState === "dirty_addr_changed"
                ? "织女改址待同步，已按配置中止本波发件"
                : !String(g.doudianAddressAlias ?? "").trim()
                  ? "缺少抖店发件地址别名，已按配置中止本波发件"
                  : "织女地址尚未同步到抖店，已按配置中止本波发件",
          }));
          const summary = details.map((d) => `${d.weaverNo}: ${d.reason}`).join("；");
          const abortedRes: DispatchWaveResult = {
            driver: this.config.channelDriver,
            dispatchedWeavers: 0,
            capturedWaybills: 0,
            blockedExceptions: badAddressGroups.length,
            details,
          };
          this.lastDispatch = abortedRes;
          this.pushException({
            kind: "dispatch_blocked",
            severity: "warn",
            title: `检测到 ${badAddressGroups.length} 位织女地址未就绪，已中止本波发件`,
            detail: `已关闭「有人地址不对时先发其他人」，本波未发出任何包裹：${summary}`,
          });
          this.notifyHumanAlert(
            "dispatch_blocked",
            "无限天真 · 发件波次已中止",
            `检测到 ${badAddressGroups.length} 位织女地址异常（${summary.slice(0, 80)}），已整波暂停等待处理`,
          );
          this.log(
            "warn",
            `已关闭自动跳过异常地址（autoSkipBadAddress=false），检测到 ${badAddressGroups.length} 位织女地址异常，已中止整波发件：${summary}`,
          );
          return abortedRes;
        }
      }
      if (effectiveMode !== "assist_fill" && !opts?.dryRunReset) {
        this.assertEngineWriteAllowed("dispatch_submit", dispatchSourceEndpoint);
      }
      const dispatchOpts: WorkstationDispatchWaveOptions = {
        mode: this.config.autopilotMode,
        shouldAbort: () =>
          this.abortRequested ||
          Boolean(this.riskPaused) ||
          (Boolean(this.activeRunCloudEndpointUrl) &&
            this.config.cloudEndpointUrl.trim() !== this.activeRunCloudEndpointUrl),
        ...opts,
      };
      const res = await this.adapter.executeDispatchWave(dispatchOpts);
      this.lastDispatch = res;
      if (res.blockedExceptions > 0) {
        const blockedDetail = (res.details ?? [])
          .filter((d) => d.outcome === "blocked")
          .map((d) => `${d.weaverNo}: ${d.reason ?? "受阻"}`)
          .join("；");
        this.pushException({
          kind: "dispatch_blocked",
          severity: "warn",
          title: `本波发件有 ${res.blockedExceptions} 位织女被 5 重安全锁拦停`,
          detail: blockedDetail || "请核查退单、地址唯一性或单包运费上限。",
        });
        this.notifyHumanAlert(
          "dispatch_blocked",
          "无限天真 · 发件波次有拦停项",
          `成功 ${res.dispatchedWeavers} 人，拦截 ${res.blockedExceptions} 人（${blockedDetail.slice(0, 80) || "请在总控台查看"}）`,
        );
      }
      if (res.awaitingConfirmWeaverId) {
        const hit = (res.details ?? []).find((d) => d.weaverId === res.awaitingConfirmWeaverId);
        this.pushException({
          kind: "awaiting_confirm",
          severity: "warn",
          title: `已为 ${hit?.weaverNo ?? res.awaitingConfirmWeaverId} 填好 5 锁在线寄件单，等待点 1 下确认`,
          detail: "请切至抖店「在线寄件」核对已高亮的「寄件并发货」按钮并点 1 下提交，完成后点右侧按钮立刻回流运单号。",
        });
      }
      this.log("ok", `发件波次完成：成功 ${res.dispatchedWeavers} 人，回读运单 ${res.capturedWaybills} 笔，拦截 ${res.blockedExceptions} 项`);
      return res;
    });
  }

  /** M1+M3: 包裹中心揽收/异常与双笔运费账单对账。 */
  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    return this.runExclusive("reconciling", "正在旁路对账包裹揽收与双笔运费账单...", async () => {
      const res = await this.adapter.reconcileParcelsAndBills();
      this.lastReconcile = res;
      this.exceptions = this.exceptions.filter((e) => e.kind !== "awaiting_confirm");
      this.log(
        "ok",
        `包裹与运费对账完成：新实揽 ${res.newlyPickedUp}，签收 ${res.newlySigned}，仅待揽 ${res.pickupScheduledOnly}，异常 ${res.anomaliesReported}，回填运费 ${res.billsReconciled}`,
      );
      return res;
    });
  }

  /** M3: 织女地址池穿透（新址预填等短信码 / JSON 3 锁删旧核验）。 */
  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    this.assertNotRiskPaused("address_sync");
    return this.runExclusive(
      "address_sync",
      action.kind === "prefill_new" ? `正在预填织女新址 ${action.alias ?? action.weaverId}...` : `正在 3 锁核验旧址 ${action.weaverNo}...`,
      async () => {
        const res = await this.adapter.prepareWeaverAddressSync(action);
        this.log(
          res.readyForSmsInput || res.safeToDelete ? "ok" : "warn",
          action.kind === "prefill_new"
            ? res.readyForSmsInput
              ? "抖店新址弹窗已预填完毕，等待运营输入短信验证码"
              : `新址预填拦截：${res.blockReason ?? "失败"}`
            : res.safeToDelete
              ? `旧址 ${action.weaverNo} 通过 3 重安全锁，可安全删除`
              : `旧址 ${action.weaverNo} 禁止删除：${res.blockReason ?? "未过 3 锁"}`,
        );
        return res;
      },
    );
  }

  getLastSelfCheck(): SelfCheckReport | undefined {
    return this.lastSelfCheck;
  }

  /**
   * 自动化寄件分层一键自检：
   * - `mode: "light"`（开屏自动）：5 分钟冷却防抖，跑 L1-L3，不抢焦不填单；
   * - `mode: "full"`（手动一键自检）：强制跑 L1-L4，含在线寄件页 DOM 契约 + 真单「填单不提交」演练。
   */
  async runSelfCheck(opts: {
    mode?: SelfCheckMode;
    force?: boolean;
    queueSnapshot?: TaskQueueSnapshot;
    healedNotes?: string[];
    nowFn?: () => number;
  } = {}): Promise<SelfCheckReport> {
    const mode: SelfCheckMode = opts.mode === "full" ? "full" : "light";
    const nowFn = opts.nowFn ?? Date.now;
    const now = nowFn();

    // Q-08 / P1: Serve cached green reports for 5m and yellow reports for 60s when !force && !hasHeals;
    // never cache red reports so operators can immediately retry after fixing auth/captcha/missing token.
    const hasHeals = Array.isArray(opts.healedNotes) && opts.healedNotes.length > 0;
    if (mode === "light" && !opts.force && !hasHeals && this.lastSelfCheck) {
      const cacheTtlMs =
        this.lastSelfCheck.status === "green"
          ? LIGHT_SELF_CHECK_COOLDOWN_MS
          : this.lastSelfCheck.status === "yellow"
            ? LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS
            : 0;
      if (cacheTtlMs > 0 && now - this.lastSelfCheck.checkedAt < cacheTtlMs) {
        return { ...this.lastSelfCheck, fromCache: true };
      }
    }

    return this.runExclusive(
      "self_check",
      mode === "full" ? "正在执行寄件全量自检（L1-L4 含真单演练）..." : "正在执行开屏寄件轻量自检（L1-L3）...",
      async () => {
        const report = await runWorkstationSelfCheck({
          mode,
          channelDriver: this.config.channelDriver,
          getChannelDriver: () => this.config.channelDriver,
          getDoudianShopId: () => this.config.doudianShopId,
          usesBrowserForDispatch: this.usesBrowserForDispatch,
          hasCloudToken: Boolean(this.config.cloudAdminToken.trim()),
          cloud: this.cloud,
          egoDriver: this.egoDriver,
          syncCloudSettings: async () => {
            const prevDriver = this.config.channelDriver;
            const prevSettings = JSON.stringify(this.cloudSettings ?? null);
            const snap = await this.syncCloudSettings();
            if (!snap) return { drifted: false, synced: false };
            const nextSettings = JSON.stringify(this.cloudSettings ?? null);
            const driverChanged = this.config.channelDriver !== prevDriver;
            const drifted = driverChanged || (prevSettings !== "null" && prevSettings !== nextSettings);
            return {
              drifted,
              synced: true,
              ...(driverChanged ? { note: `已自动同步渠道驱动至 ${this.config.channelDriver}` } : {}),
            };
          },
          queueSnapshot: opts.queueSnapshot,
          activeCriticalExceptionCount: this.exceptions.filter((e) => e.severity === "critical").length,
          healedNotes: opts.healedNotes,
          nowFn,
        });
        this.lastSelfCheck = report;
        for (const item of report.items) {
          if (item.status !== "fail" || item.layer === "L1") continue;
          const riskKind = classifyRiskOrAuthError(`${item.summary} ${item.detail ?? ""}`);
          if (riskKind) {
            this.setRiskPause(
              riskKind,
              item.detail ? `${item.summary}（${item.detail}）` : item.summary,
            );
            break;
          }
        }
        this.log(
          report.status === "green" ? "ok" : report.status === "yellow" ? "warn" : "error",
          `寄件自检完成（${mode === "full" ? "全量 L1-L4" : "轻量 L1-L3"}）：${report.summaryText}（${report.durationMs}ms）`,
        );
        return report;
      },
    );
  }
}

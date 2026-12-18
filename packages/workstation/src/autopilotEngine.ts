import crypto from "node:crypto";
import {
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  classifyWorkstationFault,
  evaluateAftersaleGuard,
  extractWeaverShortCode,
  formatCstHm,
  formatCstYmd,
  inferEnvStageFromUrl,
  maskAlertWebhookUrl,
  normalizeDoudianShopId,
  parseEnvStage,
  resolveRefundFulfillmentCard,
  type AlertWebhookSeverity,
  type ChannelDriverKind,
  type DispatchWaveResult,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianExportReportKind,
  type DoudianExportTriggerResult,
  type DoudianListingDraftSpec,
  type DoudianListingResult, type DoudianOutboundOrderId,
  type EnvStage,
  type FrontierPushEvent,
  type OrderFulfillmentCard,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type WeaverAddressSyncAction,
  type WeaverAddressSyncResult,
  type WorkstationSyncMode,
} from "@wxtz/shared";
import { buildAlertCooldownKey, WorkstationAlertNotifier, type WorkstationAlertDeliveryResult } from "./alertNotifier.ts";
import { BrowserSession, type BrowserLockToken } from "./browserSession.ts";
import type { SalesChannelAdapter } from "./channelRouter.ts";
import { scanAndIngestCsvHotFolder, type CsvHotFolderScanResult } from "./csvHotFolder.ts";
import { filterDispatchGroups } from "./domainHelpers.ts";
import { buildWalStuckExceptionPayloads } from "./drivers/dispatchWalReconciler.ts";
import { createAddressAutoSyncState, maybeAutoSyncPendingWeaverAddresses } from "./engine/addressAutoSync.ts";
import {
  buildHotFolderErrorAlert,
  computeExportWindowSec,
  computeSafeStockCruiseTargets,
  evaluateDailyRelayPlan,
  filterStagingSafeStockTargets,
  isUrgentGroupEligibleNow,
  resolveSafeStockCloudSettings,
  shouldMarkReconcileDayDone,
} from "./engine/scheduleBoundary.ts";
import { AUTO_CANCEL_COOLDOWN_MS, collectExpiredCooldownKeys, decideAutoCancelItemAction, decideAutoCancelPostConfirmCooldown, decideAutoReshipEligibility } from "./kernel/dispatchReship.kernel.ts";
import { batchLookupFulfillmentCards, isActiveHighRiskMakingCard, type DoudianEgoCdpDriver, type ReadonlyAuditSummary, type WorkstationCloudClient } from "./drivers/egoCdpDriver.ts";
import {
  assertLiveDoudianWriteAllowed,
  isLoopbackHttpUrl,
  redactSensitiveText,
  resolveEffectiveWriteStage,
  sanitizeExportPageUrl,
  type DoudianOutboundWriteAction,
  type LiveDoudianWriteTarget,
  type RiskForensicsStore,
} from "./ego/riskForensics.ts";
import { buildPoisonOrderAlertSpecs, buildQuarantinedCsvAlertSpec } from "./engine/poisonOrderAlerts.ts";
import {
  CLOUD_HEARTBEAT_FAILURE_ALERT_THRESHOLD,
  DESKTOP_NOTIFY_COOLDOWN_MS,
  MAX_DESKTOP_NOTIFY_KEYS,
  buildCloudHeartbeatPayload,
  evaluateCloudCronStaleness,
  filterActiveExceptionsAfterMaintenance,
  formatAlertDeliveryRecord,
  isBrowserDisconnectError,
  isCriticalHaltException,
  isManualOnlyRiskPause,
  pruneBoundedTimestampMap,
  type CloudCronTimestamps,
} from "./engine/livenessGuard.ts";
import { errMsg } from "./fsUtils.ts";
import { DEFAULT_FALLBACK_CARRIER, DEFAULT_MAX_FREIGHT_FEN, DEFAULT_PRIMARY_CARRIER } from "./rules/shipDefaults.ts";
import { LIGHT_SELF_CHECK_COOLDOWN_MS, runWorkstationSelfCheck, type SelfCheckMode, type SelfCheckReport } from "./selfCheck.ts";
import { DispatchWalStuckError, sanitizeCloudSettings, type DispatchWalStuckEntry, type PersistedDailySchedule, type PersistedDailySlotFailure, type PersistedDailySlotFailures, type PersistedEnvRuntimeSlot } from "./stateStore.ts";
import type { TaskQueueSnapshot } from "./taskQueue.ts";
import type { WorkstationDispatchWaveOptions } from "./writers/dispatchWriter.ts";

export type WorkstationAutopilotMode = "assist_fill" | "confirm_once" | "full_auto";
export interface WorkstationExceptionCard {
  id: string;
  kind:
    | "auth_expired"
    | "captcha"
    | "making_refund_alert"
    | "dispatch_blocked"
    | "dispatch_ready"
    | "awaiting_confirm"
    | "freight_over_limit"
    | "dispatch_wal_stuck"
    | "daily_slot_exhausted"
    | "browser_disconnected"
    | "restart_storm"
    | "stock_mismatch"
    | "listing_fallback"
    | "tax_redline"
    | "system_error";
  severity: "critical" | "warn"; title: string; detail: string; createdAt: number;
  sourcePhase?: WorkstationStateSnapshot["phase"] | "auto_reship";
  externalOrderId?: string; evidenceCopy?: string; fallbackXlsxAction?: "product" | "stock"; skuCode?: string;
  weaverId?: string; weaverNo?: string; checkpointKey?: string; suggestedFreightFen?: number; orderIds?: string[];
}
export interface WorkstationLogEntry { ts: number; level: "info" | "ok" | "warn" | "error"; text: string; }
export interface WorkstationConfig {
  channelDriver: ChannelDriverKind; autopilotEnabled: boolean; autopilotMode: WorkstationAutopilotMode;
  syncIntervalMin: number; enableAutoStockCruise: boolean; doudianShopId: string;
  primaryCarrier: string; fallbackCarrier: string; maxFreightFen: number;
  templateProductId: string; leafCategoryId: string; cloudEndpointUrl: string; cloudAdminToken: string;
  deviceId?: string; deviceRefreshToken?: string; reconcileTimeCst?: string; morningDispatchTimeCst?: string;
  dispatchTimeCst?: string; syncMode?: WorkstationSyncMode; csvHotFolderDir?: string;
  onlinePostDirectRpc?: boolean; enableFrontierPush?: boolean; autoCancelUnpickedRefunds?: boolean;
  autoSkipBadAddress?: boolean; autoResumeAfterVerify?: boolean; autoReconcileDaily?: boolean; desktopNotifyEnabled?: boolean;
  alertWebhookUrl?: string; alertWebhookEnabled?: boolean; prodEndpointLocked?: boolean;
}
export interface ProdSwitchStatusSnapshot {
  prodEndpointUrl: string;
  hasProdToken: boolean;
  hasProdDeviceRefreshToken: boolean;
  prodDeviceId?: string;
  prodEndpointLocked: boolean;
}
export interface CloudWorkstationSettings {
  doudian?: { driver?: ChannelDriverKind; shipPolicy?: "dual" | "single" | "manual"; presaleCoolMin?: number; spotCoolMin?: number };
  dispatch?: { douyinHorizonDays?: number };
  entity?: { legalEntityId?: "sole_prop" | "ltd"; monthlyRevenueTaxAlertFen?: number; taxBrakeFen?: number; solePropMonthlyCeilingFen?: number };
  alertWebhook?: { enabled: boolean; hasUrl: boolean; maskedUrl: string; source: "env" | "db" | "none" };
}
export interface WorkstationStateSnapshot {
  running: boolean;
  phase: "idle" | "self_check" | "readonly_sweep" | "sync_orders" | "sync_stock" | "dispatching" | "reconciling" | "creating_product" | "address_sync";
  currentTaskText: string;
  cloudEnvStage: EnvStage;
  config: Omit<WorkstationConfig, "cloudAdminToken" | "deviceRefreshToken" | "alertWebhookUrl"> & {
    hasCloudToken: boolean;
    hasDeviceRefreshToken: boolean;
    hasAlertWebhook: boolean;
    alertWebhookMasked: string;
  };
  prodSwitchStatus?: ProdSwitchStatusSnapshot;
  cloudSettings?: CloudWorkstationSettings;
  riskPaused?: {
    kind: "captcha" | "auth_expired";
    source?: "doudian" | "cloud";
    reason: string;
    pausedAt: number;
    exportPageUrl?: string;
    incidentId?: string;
    manualOnly?: boolean;
    verifyType?: string;
    triggerSource?: string;
  };
  lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  frontierStatus?: { installed: boolean; wsReadyState: number | null; lastEventAt?: number; recentEvents: FrontierPushEvent[] };
  lastHotFolderScan?: CsvHotFolderScanResult; lastSelfCheck?: SelfCheckReport;
  lastReadonlySweepAt?: number; lastReadonlySweep?: ReadonlyAuditSummary;
  lastOrderPull?: OrdersPullResult; lastStockSync?: StockSyncResult;
  lastDispatch?: DispatchWaveResult; lastReconcile?: ParcelsReconcileResult;
  lastAlertDelivery?: { kind: string; sent: boolean; provider?: string; statusCode?: number; error?: string; at: number };
  exceptions: WorkstationExceptionCard[]; recentLogs: WorkstationLogEntry[];
}

interface AutoReshipTasksResult {
  attempted: number;
  reshipped: number;
  alreadyPickedUp: number;
  failed: number;
  details: Array<{
    packageId: string;
    weaverNo: string;
    oldTrackingNo: string;
    newTrackingNo?: string;
    newCarrierCode?: string;
    outcome: "reshipped" | "already_picked_up" | "cancel_failed" | "rebook_failed";
    reason?: string;
  }>;
  pendingWalEntries?: DispatchWalStuckEntry[];
}

type EgoDriverWithR3Extensions = DoudianEgoCdpDriver & {
  executeAutoReshipTasks?: (opts?: {
    shouldAbort?: () => boolean;
    assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void;
    checkSameCloudEnv?: () => boolean;
    lockToken?: BrowserLockToken;
  }) => Promise<AutoReshipTasksResult>;
  cancelScheduledPickup(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; lockToken: BrowserLockToken }): ReturnType<DoudianEgoCdpDriver["cancelScheduledPickup"]>;
};

const RISK_RECOVERY_BACKOFF_MS = [60_000, 120_000, 300_000] as const;
const RISK_RECOVERY_LONG_INTERVAL_MS = 15 * 60_000;
const MAX_AUTO_RISK_PROBES = 5;
const DAILY_RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const MAX_DAILY_SLOT_FAILURES = 3;
const AUTO_OVERFLOW_STICKY_MS = 6 * 60 * 60_000;
const CLOUD_SETTINGS_REFRESH_MS = 5 * 60_000;
const LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS = 60_000;
const CLOUD_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
const URGENT_RELAY_CHECK_INTERVAL_MS = 10 * 60_000;
const PENDING_EXPORT_TASK_TTL_MS = 30 * 60_000;
const BROWSER_DISCONNECT_ALERT_THRESHOLD = 3;
const VALID_TIME_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const BOOL_CONFIG_KEY_SET: ReadonlySet<keyof WorkstationConfig> = new Set([
  "autopilotEnabled", "enableAutoStockCruise", "onlinePostDirectRpc", "enableFrontierPush",
  "autoCancelUnpickedRefunds", "autoSkipBadAddress", "autoResumeAfterVerify",
  "autoReconcileDaily", "desktopNotifyEnabled", "alertWebhookEnabled", "prodEndpointLocked",
]);
const TIME_CST_CONFIG_KEY_SET: ReadonlySet<keyof WorkstationConfig> = new Set([
  "reconcileTimeCst", "morningDispatchTimeCst", "dispatchTimeCst",
]);
const POS_INT_CONFIG_KEY_SET: ReadonlySet<keyof WorkstationConfig> = new Set([
  "syncIntervalMin", "maxFreightFen",
]);
const SELF_CHECK_RELEVANT_KEYS: ReadonlySet<keyof WorkstationConfig> = new Set([
  "channelDriver", "doudianShopId", "cloudEndpointUrl", "cloudAdminToken",
  "primaryCarrier", "fallbackCarrier", "maxFreightFen", "onlinePostDirectRpc", "syncMode",
]);
const isPosNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const isNotFoundErr = (err: unknown): boolean =>
  (err !== null && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "NOT_FOUND") ||
  /\[?NOT_FOUND\]?|Unknown cloud action/i.test(errMsg(err));

function classifyRiskOrAuthError(errOrText: unknown): { kind: "auth_expired" | "captcha"; source: "doudian" | "cloud" } | null {
  const { code } = classifyWorkstationFault(errOrText);
  switch (code) {
    case "CLOUD_AUTH_EXPIRED":
      return { kind: "auth_expired", source: "cloud" };
    case "DOUDIAN_AUTH_EXPIRED":
      return { kind: "auth_expired", source: "doudian" };
    case "DOUDIAN_RISK_CHALLENGE":
    case "DOUDIAN_RATE_LIMITED":
      return { kind: "captcha", source: "doudian" };
    case "CDP_BROWSER_DISCONNECTED":
    case "CDP_EVAL_TIMEOUT":
    case "WRITE_FIREWALL_BLOCKED":
    case "WORKSTATION_BUSY":
    case "ABORTED":
    case "BIZ_VALIDATION":
    case "TRANSIENT_OR_UNKNOWN":
      return null;
    default: {
      const _exhaustive: never = code;
      return _exhaustive;
    }
  }
}

type DailyScheduleSlot = "reconcile" | "morning_dispatch" | "dispatch";
type DailySchedulePersist = PersistedDailySchedule;
type DailySlotFailureState = { dateKey: string; failures: number; nextRetryAt: number; exhaustedLogged?: boolean };
type RiskPauseOpts = string | { source?: "doudian" | "cloud"; exportPageUrl?: string; triggerSource?: string; triggerPath?: string; pageUrl?: string; verifyType?: string; screenshotPath?: string; manualOnly?: boolean };

export interface WorkstationAutopilotEngineOptions {
  adapter: SalesChannelAdapter; egoDriver: DoudianEgoCdpDriver; cloud?: WorkstationCloudClient;
  alertNotifier?: WorkstationAlertNotifier; browserSession?: BrowserSession;
  initialConfig?: Partial<WorkstationConfig>; initialDailySchedule?: DailySchedulePersist;
  initialDailySlotFailures?: PersistedDailySlotFailures;
  initialCloudSettings?: CloudWorkstationSettings;
  initialDeltaProbe?: DoudianDeltaProbeSnapshot; initialProcessedCsvHashes?: Record<string, number>;
  initialExportCooldowns?: Partial<Record<DoudianExportReportKind, number>>;
  initialPendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  initialPendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  initialRiskPaused?: WorkstationStateSnapshot["riskPaused"];
  initialLastAutoStockCruiseAt?: number;
  initialLastSyncedTargetStockBySku?: Record<string, number>;
  onStateChange?: (snap: WorkstationStateSnapshot) => void;
  onConfigPersist?: (cfg: WorkstationConfig) => void;
  onCloudSettingsPersist?: (next: CloudWorkstationSettings | undefined) => void;
  onDailySchedulePersist?: (sched: DailySchedulePersist) => void;
  onDailySlotFailuresPersist?: (failures: PersistedDailySlotFailures) => void;
  notifyDesktop?: (alert: { kind: string; title: string; message: string }) => void;
  onDeltaProbePersist?: (snap: DoudianDeltaProbeSnapshot) => void;
  onProcessedCsvHashesPersist?: (next: Record<string, number>) => void;
  onExportCooldownsPersist?: (next: Partial<Record<DoudianExportReportKind, number>>) => void;
  onPendingExportTasksPersist?: (next: Partial<Record<DoudianExportReportKind, string>>) => void;
  onPendingExportTaskMetaPersist?: (next: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>) => void;
  onRiskPausedPersist?: (next: WorkstationStateSnapshot["riskPaused"]) => void;
  onStockCruiseStatePersist?: (next: { lastAutoStockCruiseAt: number; lastSyncedTargetStockBySku: Record<string, number> }) => void;
  defaultHotFolderDir?: string; onIdle?: () => void; onStop?: () => void;
  nowFn?: () => number; usesBrowserForDispatch?: boolean; forensics?: RiskForensicsStore; doudianOrigin?: string;
  deferAutostart?: boolean;
}

export class WorkstationAutopilotEngine {
  private readonly opts: WorkstationAutopilotEngineOptions;
  private readonly nowFn: () => number;
  private readonly usesBrowserForDispatch: boolean;
  private readonly doudianOrigin?: string;
  private readonly alertNotifier: WorkstationAlertNotifier;
  private readonly browserSession: BrowserSession;
  private config: WorkstationConfig;
  private cloud?: WorkstationCloudClient;

  private readonly engineCreatedAt: number;
  private running = false; private abortRequested = false; private manualStopped = false; private lastRunAborted = false; private disposed = false;
  private activeRunCloudEndpointUrl?: string; private activeRunEnvStage?: EnvStage; private resolvedCloudEnvStage?: EnvStage;
  private activeCancelPickupWeaverNo?: string;
  private riskProbeInFlight = false; private pendingCloudTokenRecovery = false; private riskRecoveryAutoProbes = 0; private riskProbeExhaustedAlerted = false;
  private frontierPollInFlight = false; private frontierPollPromise?: Promise<void>; private hotFolderScanPromise?: Promise<CsvHotFolderScanResult>; private lastOverflowAt = 0;
  private activeRunPromise?: Promise<unknown>;
  private browserRecoveryPromise?: Promise<unknown>;
  private pendingFrontierExportWake = false;
  private pendingFrontierAftersaleWake = false;
  private pendingFrontierOrderWake = false;
  private frontierDeferredTimer?: NodeJS.Timeout;
  private consecutiveBrowserFailures = 0;
  private consecutiveDeferredUnpairedScans = 0;
  private dailySlotFailures: Partial<Record<DailyScheduleSlot, DailySlotFailureState>> = {};
  private phase: WorkstationStateSnapshot["phase"] = "idle";
  private currentTaskText = "待命（随时响应总控台指令或定时巡航）";
  private cloudSettings?: CloudWorkstationSettings; private lastCloudSettingsSyncedAt = 0;
  private riskPaused?: WorkstationStateSnapshot["riskPaused"];
  private lastDeltaProbe?: DoudianDeltaProbeSnapshot;
  private lastSyncedDeltaProbe?: DoudianDeltaProbeSnapshot;
  private frontierStatus: NonNullable<WorkstationStateSnapshot["frontierStatus"]> = { installed: false, wsReadyState: null, recentEvents: [] };
  private lastHotFolderScan?: CsvHotFolderScanResult; private processedCsvHashes: Record<string, number>;
  private exportCooldownUntil: Partial<Record<DoudianExportReportKind, number>>;
  private pendingExportTasks: Partial<Record<DoudianExportReportKind, string>>;
  private pendingExportTaskMeta: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  private hasPendingAutoCancelRetry = false;
  private cloudHasPendingCancelPickup = false;
  private lastSelfCheck?: SelfCheckReport; private lastReadonlySweepAt?: number; private lastReadonlySweep?: ReadonlyAuditSummary;
  private lastOrderPull?: OrdersPullResult; private lastStockSync?: StockSyncResult;
  private lastDispatch?: DispatchWaveResult; private lastReconcile?: ParcelsReconcileResult;
  private lastAlertDelivery?: WorkstationStateSnapshot["lastAlertDelivery"];
  private lastHeartbeatHadCriticalHalt = false;
  private lastHeartbeatHadPendingHumanConfirm = false;
  private lastHeartbeatHadAlertDeliveryFailure = false;
  private consecutiveCloudHeartbeatFailures = 0;
  private exceptions: WorkstationExceptionCard[] = []; private recentLogs: WorkstationLogEntry[] = [];
  private stashedProdExceptions: WorkstationExceptionCard[] | null = null;
  private timer?: NodeJS.Timeout; private dailyClockTimer?: NodeJS.Timeout;
  private frontierTimer?: NodeJS.Timeout; private riskRecoveryTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout; private riskClearedDailyTimer?: NodeJS.Timeout;
  private lastFrontierCruiseWakeAt = 0; private lastFrontierAftersaleWakeAt = 0; private lastAutoStockCruiseAt = 0;
  private nextAutoStockCruiseAt = 0;
  private lastSyncedTargetStockBySku = new Map<string, number>();
  private dailySuccessDateKeys: Partial<Record<DailyScheduleSlot, string>> = {};
  private dailyAnnouncedDateKeys: Partial<Record<"morning_dispatch" | "dispatch", string>> = {};
  private lastMissedDispatchCatchupDateKey?: string;
  private lastMissedDispatchAnnouncedDateKey?: string;
  private missedDispatchCatchupNextRetryAt = 0;
  private missedDispatchCatchupFailures: { dateKey: string; count: number } = { dateKey: "", count: 0 };
  private missedCatchupExhaustedDateKey?: string;
  private lastUrgentRelayCheckAt = 0;
  private lastUrgentAnnouncedSignature?: string;
  private urgentRelayFailures: { dateKey: string; count: number; nextRetryAt: number } = { dateKey: "", count: 0, nextRetryAt: 0 };
  private urgentRelayExhaustedDateKey?: string;
  private urgentBlockedWeaverDateById = new Map<string, string>();
  private cancelPickupCooldownUntil = new Map<string, number>();
  private lastDesktopNotifyAtByKind = new Map<string, number>();

  constructor(opts: WorkstationAutopilotEngineOptions) {
    this.opts = opts;
    this.cloud = opts.cloud;
    this.nowFn = opts.nowFn ?? Date.now;
    this.engineCreatedAt = this.nowFn();
    this.usesBrowserForDispatch = opts.usesBrowserForDispatch ?? true;
    this.doudianOrigin = opts.doudianOrigin ?? (process.env.WXTZ_DOUDIAN_ORIGIN?.trim() || undefined);
    this.alertNotifier = opts.alertNotifier ?? new WorkstationAlertNotifier({ nowFn: this.nowFn, onDelivery: (k, res) => this.recordAlertDelivery(k, res) });
    const driverSession = typeof opts.egoDriver.getBrowserSession === "function" ? opts.egoDriver.getBrowserSession() : undefined;
    if (opts.browserSession && driverSession && opts.browserSession !== driverSession) throw new Error("BROWSER_SESSION_SPLIT_OWNER: WorkstationAutopilotEngine 与 DoudianEgoCdpDriver 必须共享同一个 BrowserSession");
    this.browserSession = opts.browserSession ?? driverSession ?? new BrowserSession({ nowFn: this.nowFn });
    this.cloudSettings = opts.initialCloudSettings ? sanitizeCloudSettings(opts.initialCloudSettings) : undefined;
    this.dailySuccessDateKeys = { ...(opts.initialDailySchedule?.lastReconcileDateKey ? { reconcile: opts.initialDailySchedule.lastReconcileDateKey } : {}), ...(opts.initialDailySchedule?.lastMorningDispatchDateKey ? { morning_dispatch: opts.initialDailySchedule.lastMorningDispatchDateKey } : {}), ...(opts.initialDailySchedule?.lastDispatchDateKey ? { dispatch: opts.initialDailySchedule.lastDispatchDateKey } : {}) };
    this.hydrateDailySlotFailures(opts.initialDailySlotFailures);
    this.lastDeltaProbe = opts.initialDeltaProbe;
    this.processedCsvHashes = { ...(opts.initialProcessedCsvHashes ?? {}) };
    this.exportCooldownUntil = { ...(opts.initialExportCooldowns ?? {}) };
    this.pendingExportTasks = { ...(opts.initialPendingExportTasks ?? {}) };
    this.pendingExportTaskMeta = {};
    for (const k of ["orders", "aftersales", "parcels", "shipping_bills"] as const) {
      const tid = this.pendingExportTasks[k]?.trim();
      const meta = opts.initialPendingExportTaskMeta?.[k];
      if (tid) {
        this.pendingExportTaskMeta[k] = meta && meta.taskId === tid && isPosNum(meta.createdAt)
          ? { taskId: tid, createdAt: meta.createdAt }
          : { taskId: tid, createdAt: this.engineCreatedAt };
      }
    }
    if (isPosNum(opts.initialLastAutoStockCruiseAt)) {
      this.lastAutoStockCruiseAt = opts.initialLastAutoStockCruiseAt;
      this.nextAutoStockCruiseAt = opts.initialLastAutoStockCruiseAt + 60 * 60_000;
    }
    if (opts.initialLastSyncedTargetStockBySku) {
      for (const [sku, qty] of Object.entries(opts.initialLastSyncedTargetStockBySku)) {
        const cleanSku = String(sku ?? "").trim().toUpperCase();
        if (cleanSku && typeof qty === "number" && Number.isFinite(qty) && qty >= 0) {
          this.lastSyncedTargetStockBySku.set(cleanSku, Math.floor(qty));
        }
      }
    }
    this.riskPaused = opts.initialRiskPaused ? { ...opts.initialRiskPaused } : undefined;
    const shouldAbort = () => this.isAborting();
    opts.egoDriver.setShouldAbort(shouldAbort);
    if (typeof opts.adapter.setOpenApiShouldAbort === "function") opts.adapter.setOpenApiShouldAbort(shouldAbort);
    this.config = {
      channelDriver: opts.adapter.driverKind, autopilotEnabled: false, autopilotMode: "confirm_once",
      syncIntervalMin: 20, enableAutoStockCruise: true, doudianShopId: "D1",
      primaryCarrier: DEFAULT_PRIMARY_CARRIER, fallbackCarrier: DEFAULT_FALLBACK_CARRIER, maxFreightFen: DEFAULT_MAX_FREIGHT_FEN,
      templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
      leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "",
      reconcileTimeCst: "09:30", morningDispatchTimeCst: "10:30", dispatchTimeCst: "15:30", syncMode: "auto",
      ...(opts.defaultHotFolderDir ? { csvHotFolderDir: opts.defaultHotFolderDir } : {}),
      onlinePostDirectRpc: true, enableFrontierPush: true, autoCancelUnpickedRefunds: true,
      autoSkipBadAddress: true, autoResumeAfterVerify: true, autoReconcileDaily: true, desktopNotifyEnabled: true,
      alertWebhookUrl: "", alertWebhookEnabled: true, prodEndpointLocked: true,
      ...opts.initialConfig,
    };
    if (!opts.deferAutostart) this.restartScheduleIfNeeded();
  }

  private readonly addressAutoSyncState = createAddressAutoSyncState();
  private initialCruiseCompleted = false;
  recordTaskDeadLetter(task: { id: string; kind: string; lastError?: string }): void { const detail = `后台任务 ${task.kind} (${task.id}) 重试耗尽进入死信：${task.lastError || "未知错误"}`; this.log("error", detail); this.pushException({ kind: "system_error", severity: "critical", title: `后台任务进入死信 (${task.kind})`, detail }); this.notifyHumanAlert("task_dead_letter", `无限天真 · 后台任务失败 (${task.kind})`, detail, "critical", task.id); this.emit(); }
  start(): void {
    if (this.disposed) return;
    this.restartScheduleIfNeeded();
  }

  private clearTimers(): void {
    for (const t of [this.timer, this.dailyClockTimer, this.frontierTimer, this.heartbeatTimer]) if (t) clearInterval(t);
    if (this.riskRecoveryTimer) clearTimeout(this.riskRecoveryTimer);
    if (this.riskClearedDailyTimer) clearTimeout(this.riskClearedDailyTimer);
    if (this.frontierDeferredTimer) clearTimeout(this.frontierDeferredTimer);
    this.timer = this.dailyClockTimer = this.frontierTimer = this.heartbeatTimer = this.riskRecoveryTimer = this.riskClearedDailyTimer = this.frontierDeferredTimer = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.abortRequested = true;
    this.alertNotifier.dispose?.();
    this.clearTimers();
  }

  async waitForIdle(timeoutMs = 5_000): Promise<void> {
    const pending = [this.activeRunPromise, this.browserRecoveryPromise, this.hotFolderScanPromise].filter(Boolean) as Promise<unknown>[];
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
    return Boolean(this.config.cloudAdminToken.trim() || (this.config.deviceId?.trim() && this.config.deviceRefreshToken?.trim()));
  }

  isRunning(): boolean {
    return (
      this.running ||
      Boolean(this.browserRecoveryPromise) ||
      Boolean(this.hotFolderScanPromise) ||
      (this.browserSession.isLocked() && this.browserSession.getCurrentOp() !== "frontier_poll")
    );
  }
  isAborting(): boolean { return this.abortRequested || this.disposed || Boolean(this.riskPaused); }
  isManuallyStopped(): boolean { return this.manualStopped; }
  clearManualStop(): void { this.manualStopped = false; }
  getActiveRunCloudEndpointUrl(): string | undefined { return this.activeRunCloudEndpointUrl; }
  getActiveRunEnvStage(): EnvStage | undefined { return this.activeRunEnvStage; }
  getActiveCancelPickupWeaverNo(): string | undefined { return this.activeCancelPickupWeaverNo; }
  getCloudEnvStage(): EnvStage {
    const endpoint = this.config.cloudEndpointUrl.trim();
    if (isLoopbackHttpUrl(endpoint)) return "local";
    return this.resolvedCloudEnvStage ?? inferEnvStageFromUrl(endpoint);
  }
  private recordOverviewEnvStage(overview: unknown, expectedEndpoint?: string): void {
    if (expectedEndpoint && this.config.cloudEndpointUrl.trim() !== expectedEndpoint) return;
    if (!overview || typeof overview !== "object") return;
    const parsed = parseEnvStage((overview as { envStage?: unknown }).envStage);
    if (!parsed) return;
    const wasUnknown = this.resolvedCloudEnvStage === undefined;
    this.resolvedCloudEnvStage = parsed;
    if (wasUnknown && this.running && (!expectedEndpoint || this.activeRunCloudEndpointUrl === expectedEndpoint)) {
      this.activeRunEnvStage = parsed;
    }
  }
  setCloudClient(cloud: WorkstationCloudClient | undefined): void { this.cloud = cloud; }
  getConfig(): WorkstationConfig { return { ...this.config }; }
  getLastSelfCheck(): SelfCheckReport | undefined { return this.lastSelfCheck; }

  getSnapshot(): WorkstationStateSnapshot {
    const { cloudAdminToken, deviceRefreshToken, alertWebhookUrl, ...safeCfg } = this.config;
    const cleanWebhook = (alertWebhookUrl ?? "").trim();
    return {
      running: this.running, phase: this.phase, currentTaskText: this.currentTaskText,
      cloudEnvStage: this.getCloudEnvStage(),
      config: {
        ...safeCfg,
        hasCloudToken: Boolean(cloudAdminToken.trim()),
        hasDeviceRefreshToken: Boolean((deviceRefreshToken ?? "").trim()),
        hasAlertWebhook: Boolean(cleanWebhook && this.config.alertWebhookEnabled !== false),
        alertWebhookMasked: maskAlertWebhookUrl(cleanWebhook),
      },
      ...(this.cloudSettings ? { cloudSettings: this.cloudSettings } : {}),
      ...(this.riskPaused ? { riskPaused: { ...this.riskPaused } } : {}),
      ...(this.lastDeltaProbe ? { lastDeltaProbe: { ...this.lastDeltaProbe } } : {}),
      frontierStatus: {
        installed: this.frontierStatus.installed, wsReadyState: this.frontierStatus.wsReadyState,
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
      ...(this.lastAlertDelivery ? { lastAlertDelivery: { ...this.lastAlertDelivery } } : {}),
      exceptions: [...this.exceptions], recentLogs: [...this.recentLogs],
    };
  }

  applyRefreshedCloudToken(patch: { cloudAdminToken: string; deviceRefreshToken?: string; deviceId?: string }): void {
    const nextToken = typeof patch.cloudAdminToken === "string" ? patch.cloudAdminToken.trim() : "";
    const nextRefresh = typeof patch.deviceRefreshToken === "string" ? patch.deviceRefreshToken.trim() : undefined;
    const nextDeviceId = typeof patch.deviceId === "string" ? patch.deviceId.trim() : undefined;
    let changed = false;
    if (nextToken && this.config.cloudAdminToken !== nextToken) {
      this.config.cloudAdminToken = nextToken;
      changed = true;
    }
    if (nextRefresh !== undefined && nextRefresh && this.config.deviceRefreshToken !== nextRefresh) {
      this.config.deviceRefreshToken = nextRefresh;
      changed = true;
    }
    if (nextDeviceId !== undefined && nextDeviceId && this.config.deviceId !== nextDeviceId) {
      this.config.deviceId = nextDeviceId;
      changed = true;
    }
    if (!changed) return;
    this.opts.onConfigPersist?.(this.getConfig());
    if (this.riskPaused?.source === "cloud" && !this.riskProbeInFlight && nextToken) {
      this.log("ok", "已静默刷新云端后台登录凭证，自动解除暂停并恢复巡航");
      this.clearRiskPause("auto_probe");
      return;
    }
    this.emit();
  }

  updateConfig(patch: Partial<WorkstationConfig>, opts?: { deferSideEffects?: boolean }): WorkstationStateSnapshot {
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
      if (POS_INT_CONFIG_KEY_SET.has(key)) {
        if (typeof incoming !== "number" || !Number.isInteger(incoming) || !Number.isFinite(incoming) || incoming <= 0) continue;
      }
      if (!Object.is(this.config[key], incoming)) {
        changedKeys.push(key);
        (nextPatch as Record<string, unknown>)[key] = incoming;
      }
    }
    if (changedKeys.length === 0) return this.getSnapshot();
    const effMorning = (nextPatch.morningDispatchTimeCst ?? this.config.morningDispatchTimeCst) ?? "10:30";
    const effMain = (nextPatch.dispatchTimeCst ?? this.config.dispatchTimeCst) ?? "15:30";
    if (effMorning >= effMain) {
      throw new Error(`早班发件时间（${effMorning}）必须早于主发件时间（${effMain}）`);
    }
    const wasAutopilot = this.config.autopilotEnabled;
    const prevMode = this.config.autopilotMode;
    if (nextPatch.channelDriver && nextPatch.channelDriver !== this.config.channelDriver) this.opts.adapter.setActiveDriver(nextPatch.channelDriver);
    if (changedKeys.includes("syncMode")) this.lastOverflowAt = 0;
    if (changedKeys.includes("cloudEndpointUrl")) this.resolvedCloudEnvStage = undefined;
    if (changedKeys.includes("alertWebhookUrl")) this.alertNotifier.clearCooldown?.();
    let slotFailuresCleared = false;
    if (changedKeys.includes("reconcileTimeCst") && this.dailySlotFailures.reconcile) {
      delete this.dailySlotFailures.reconcile;
      slotFailuresCleared = true;
    }
    if (changedKeys.includes("morningDispatchTimeCst") && this.dailySlotFailures.morning_dispatch) {
      delete this.dailySlotFailures.morning_dispatch;
      slotFailuresCleared = true;
    }
    if (changedKeys.includes("dispatchTimeCst")) {
      if (this.dailySlotFailures.dispatch) {
        delete this.dailySlotFailures.dispatch;
        slotFailuresCleared = true;
      }
      this.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
      this.missedDispatchCatchupNextRetryAt = 0;
      this.missedCatchupExhaustedDateKey = undefined;
    }
    if (changedKeys.some((k) => k === "maxFreightFen" || k === "primaryCarrier" || k === "fallbackCarrier" || k === "autopilotMode")) {
      this.urgentBlockedWeaverDateById.clear();
      this.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 };
      this.urgentRelayExhaustedDateKey = undefined;
    }
    const switchedToFullAuto = nextPatch.autopilotMode === "full_auto" && prevMode !== "full_auto";
    if (switchedToFullAuto) {
      this.lastUrgentRelayCheckAt = 0;
      this.lastUrgentAnnouncedSignature = undefined;
      this.lastMissedDispatchCatchupDateKey = undefined;
      this.lastMissedDispatchAnnouncedDateKey = undefined;
      this.missedDispatchCatchupNextRetryAt = 0;
      this.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
      this.missedCatchupExhaustedDateKey = undefined;
      if (this.dailySlotFailures.morning_dispatch) {
        delete this.dailySlotFailures.morning_dispatch;
        slotFailuresCleared = true;
      }
      if (this.dailySlotFailures.dispatch) {
        delete this.dailySlotFailures.dispatch;
        slotFailuresCleared = true;
      }
      this.exceptions = this.exceptions.filter((e) => e.kind !== "dispatch_ready");
    }
    if (slotFailuresCleared) this.persistDailySlotFailures();
    if (nextPatch.autopilotEnabled === true) this.manualStopped = false;
    this.config = { ...this.config, ...nextPatch };
    if (changedKeys.some((k) => SELF_CHECK_RELEVANT_KEYS.has(k))) this.lastSelfCheck = undefined;
    this.opts.onConfigPersist?.(this.getConfig());
    if (opts?.deferSideEffects) {
      this.clearTimers();
      this.log("info", `工作站配置已更新（驱动：${this.config.channelDriver}，档位：${this.config.autopilotMode}）`);
      return this.getSnapshot();
    }
    const timerAffectingChanged = changedKeys.some(
      (k) => k === "autopilotEnabled" || k === "syncIntervalMin" || k === "enableFrontierPush" || k === "autoResumeAfterVerify" || k === "deviceRefreshToken" || k === "cloudAdminToken",
    );
    if (timerAffectingChanged) this.restartScheduleIfNeeded();
    if (switchedToFullAuto && this.config.autopilotEnabled && !this.riskPaused && !this.manualStopped && !this.disposed) {
      if (this.riskClearedDailyTimer) clearTimeout(this.riskClearedDailyTimer);
      this.riskClearedDailyTimer = setTimeout(() => {
        this.riskClearedDailyTimer = undefined;
        if (!this.disposed && !this.isRunning() && !this.riskPaused && !this.manualStopped && this.config.autopilotEnabled) {
          void this.tickDailySchedule().catch(() => {});
        }
      }, 0);
      this.riskClearedDailyTimer.unref?.();
    }
    if (this.riskPaused?.source === "cloud" && typeof nextPatch.cloudAdminToken === "string" && nextPatch.cloudAdminToken.trim()) {
      if (this.riskProbeInFlight) {
        this.pendingCloudTokenRecovery = true;
      } else {
        this.log("ok", "已收到新的云端后台登录凭证，自动解除暂停并恢复巡航");
        this.clearRiskPause("manual_resume");
      }
    }
    if (wasAutopilot && !this.config.autopilotEnabled) {
      void this.sendCloudHeartbeat();
    }
    this.log("info", `工作站配置已更新（驱动：${this.config.channelDriver}，档位：${this.config.autopilotMode}）`);
    this.emit();
    return this.getSnapshot();
  }

  stop(): WorkstationStateSnapshot {
    const wasAutopilot = this.config.autopilotEnabled;
    this.manualStopped = true;
    this.config.autopilotEnabled = false;
    this.restartScheduleIfNeeded(true);
    this.abortRequested = this.running;
    if (!this.running) this.phase = "idle";
    this.currentTaskText = this.running ? "正在安全中止当前任务..." : "已暂停自动巡航";
    this.opts.onConfigPersist?.(this.getConfig());
    this.log("warn", "运营手动停止自动驾驶");
    this.opts.onStop?.();
    this.emit();
    if (wasAutopilot) {
      void this.sendCloudHeartbeat();
    }
    return this.getSnapshot();
  }

  getAlertNotifier(): WorkstationAlertNotifier { return this.alertNotifier; }

  recordStartupWarning(
    title: string,
    detail: string,
    opts?: { kind?: WorkstationExceptionCard["kind"]; severity?: "critical" | "warn"; entityKey?: string },
  ): void {
    const kind = opts?.kind ?? "system_error";
    const severity = opts?.severity ?? "warn";
    this.pushException({ kind, severity, title, detail });
    this.log(severity === "critical" ? "error" : "warn", `${title}：${detail}`);
    this.notifyHumanAlert(
      kind === "restart_storm" ? "restart_storm" : "startup_warning",
      `无限天真 · ${title}`,
      detail,
      "critical",
      opts?.entityKey ?? title.slice(0, 64),
    );
    this.emit();
  }

  recordPersistenceFailure(source: "state_save" | "queue_persist" | "queue_corrupt", filePath: string, detail: string): void {
    const title = source === "state_save" ? "工作站状态持久化写入失败" : source === "queue_persist" ? "工作站任务队列写入失败" : "工作站任务队列文件损坏";
    this.pushException({ kind: "system_error", severity: "critical", title, detail: `${detail}（${filePath}）` });
    this.log("error", `${title}：${detail}`);
    this.notifyHumanAlert(source, `无限天真 · ${title}`, detail, "critical", source);
    this.emit();
  }

  private syncHeartbeatAfterCriticalClear(): void {
    if (this.lastHeartbeatHadCriticalHalt && !this.exceptions.some(isCriticalHaltException)) {
      void this.sendCloudHeartbeat();
    }
  }

  resolveException(id: string): WorkstationStateSnapshot {
    this.exceptions = this.exceptions.filter((e) => e.id !== id);
    this.syncHeartbeatAfterCriticalClear();
    this.emit();
    return this.getSnapshot();
  }

  resolveDispatchWalStuck(
    weaverId: string,
    removedFromDisk = true,
    opts?: { checkpointKey?: string; orderIds?: readonly string[] },
  ): WorkstationStateSnapshot {
    const cleanId = String(weaverId ?? "").trim();
    const cleanKey = opts?.checkpointKey?.trim() || "";
    const targetOrders = Array.isArray(opts?.orderIds)
      ? [...new Set(opts.orderIds.map((s) => String(s).trim()).filter(Boolean))].sort()
      : [];
    const matchesOrders = (cardOrders?: readonly string[]): boolean => {
      if (targetOrders.length === 0) return false;
      const norm = [...new Set((cardOrders ?? []).map((s) => String(s).trim()).filter(Boolean))].sort();
      return norm.length === targetOrders.length && norm.every((v, i) => v === targetOrders[i]);
    };
    this.exceptions = this.exceptions.filter((e) => {
      if (e.kind !== "dispatch_wal_stuck") return true;
      if (cleanKey) {
        if (e.checkpointKey === cleanKey) return false;
        if (!e.checkpointKey && targetOrders.length > 0 && (!cleanId || e.weaverId === cleanId) && matchesOrders(e.orderIds)) {
          return false;
        }
        return true;
      }
      if (targetOrders.length > 0) {
        return !((!cleanId || e.weaverId === cleanId) && matchesOrders(e.orderIds));
      }
      return !(!cleanId || e.weaverId === cleanId);
    });
    const hasRemainingWalStuck = this.exceptions.some((e) => e.kind === "dispatch_wal_stuck");
    if (!hasRemainingWalStuck) {
      const hadDispatchFailures = Boolean(this.dailySlotFailures.morning_dispatch || this.dailySlotFailures.dispatch);
      delete this.dailySlotFailures.morning_dispatch;
      delete this.dailySlotFailures.dispatch;
      if (hadDispatchFailures) this.persistDailySlotFailures();
      this.exceptions = this.exceptions.filter((e) => !(e.kind === "daily_slot_exhausted" && !e.detail.includes("（reconcile）")));
    }
    this.syncHeartbeatAfterCriticalClear();
    this.log(
      "warn",
      removedFromDisk
        ? `运营已人工核实并解除发件 WAL 卡单检查点（weaverId=${cleanId || "-"}${cleanKey ? ` · key=${cleanKey}` : ""}），恢复发件通道`
        : `运营已人工解除发件 WAL 卡单告警（weaverId=${cleanId || "-"}${cleanKey ? ` · key=${cleanKey}` : ""}；检查点此前已清理）`,
    );
    this.emit();
    if (!hasRemainingWalStuck && this.config.autopilotEnabled && !this.riskPaused && !this.manualStopped && !this.disposed) {
      if (this.riskClearedDailyTimer) clearTimeout(this.riskClearedDailyTimer);
      this.riskClearedDailyTimer = setTimeout(() => {
        this.riskClearedDailyTimer = undefined;
        if (!this.disposed && !this.isRunning() && !this.riskPaused && !this.manualStopped && this.config.autopilotEnabled) {
          void this.tickDailySchedule().catch(() => {});
        }
      }, 0);
      this.riskClearedDailyTimer.unref?.();
    }
    return this.getSnapshot();
  }

  resetEnvironmentTransientState(
    targetStage: "prod" | "local" | "staging",
    opts?: { fromStage?: "prod" | "local" | "staging"; deferScheduleWake?: boolean },
  ): { clearedExceptionsCount: number; resetDailySlots: boolean } {
    const hadSlotFailures = Object.keys(this.dailySlotFailures).length > 0;
    this.dailySlotFailures = {};
    if (hadSlotFailures) this.persistDailySlotFailures();
    this.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
    this.missedDispatchCatchupNextRetryAt = 0;
    this.missedCatchupExhaustedDateKey = undefined;
    const isDoudianOnlyPause = this.riskPaused?.source === "doudian";
    const beforeCount = this.exceptions.length;
    this.exceptions = this.exceptions.filter((e) => {
      if (e.kind === "daily_slot_exhausted") return false;
      if (e.kind === "auth_expired" && !isDoudianOnlyPause) return false;
      if (
        e.kind === "system_error" &&
        (e.sourcePhase === "sync_orders" ||
          e.sourcePhase === "reconciling" ||
          e.sourcePhase === "sync_stock" ||
          /fetch failed|ECONNREFUSED|Cloud HTTP|127\.0\.0\.1|localhost/i.test(e.detail))
      ) {
        return false;
      }
      return true;
    });
    let clearedExceptionsCount = beforeCount - this.exceptions.length;
    const envScopedBizKinds = new Set<WorkstationExceptionCard["kind"]>([
      "making_refund_alert",
      "dispatch_ready",
      "awaiting_confirm",
      "freight_over_limit",
      "dispatch_blocked",
    ]);
    if (targetStage === "local" && opts?.fromStage === "prod") {
      this.stashedProdExceptions = this.exceptions
        .filter((e) => envScopedBizKinds.has(e.kind))
        .map((e) => ({ ...e }));
      this.exceptions = this.exceptions.filter((e) => !envScopedBizKinds.has(e.kind));
    } else if (targetStage === "prod" && this.stashedProdExceptions !== null) {
      if (opts?.fromStage !== "prod") {
        const beforeLocalPrune = this.exceptions.length;
        this.exceptions = this.exceptions.filter((e) => !envScopedBizKinds.has(e.kind));
        clearedExceptionsCount += beforeLocalPrune - this.exceptions.length;
      }
      const existingIds = new Set(this.exceptions.map((e) => e.id));
      for (const saved of this.stashedProdExceptions) {
        if (!existingIds.has(saved.id)) {
          this.exceptions.push({ ...saved });
          existingIds.add(saved.id);
        }
      }
      this.stashedProdExceptions = null;
    }
    if (this.riskPaused?.source === "cloud") {
      const preservedCaptchas = this.exceptions.filter((e) => e.kind === "captcha");
      this.clearRiskPause("manual_resume", { deferWake: opts?.deferScheduleWake === true });
      if (preservedCaptchas.length > 0) {
        const existingIds = new Set(this.exceptions.map((e) => e.id));
        for (const cap of preservedCaptchas) {
          if (!existingIds.has(cap.id)) this.exceptions.push(cap);
        }
      }
    }
    this.log("info", `已切换云端环境至 ${targetStage}，清理 ${clearedExceptionsCount} 条瞬态异常并重置当日槽位锁`);
    this.emit();
    return { clearedExceptionsCount, resetDailySlots: true };
  }

  finalizeEnvironmentSwitch(opts?: { skipHeartbeat?: boolean }): void {
    this.restartScheduleIfNeeded(opts?.skipHeartbeat === true);
    this.emit();
    if (!this.isRunning() && !this.riskPaused && !this.manualStopped && this.config.autopilotEnabled) {
      this.fireOnIdleIfReady();
    }
  }

  exportEnvironmentRuntimeSlot(): Omit<PersistedEnvRuntimeSlot, "syncCursors"> {
    const slotFailures = this.serializeDailySlotFailures();
    const dailySchedule: NonNullable<PersistedEnvRuntimeSlot["dailySchedule"]> = {
      ...(this.dailySuccessDateKeys.reconcile ? { lastReconcileDateKey: this.dailySuccessDateKeys.reconcile } : {}),
      ...(this.dailySuccessDateKeys.morning_dispatch ? { lastMorningDispatchDateKey: this.dailySuccessDateKeys.morning_dispatch } : {}),
      ...(this.dailySuccessDateKeys.dispatch ? { lastDispatchDateKey: this.dailySuccessDateKeys.dispatch } : {}),
    };
    const syncedStock = Object.fromEntries(this.lastSyncedTargetStockBySku.entries());
    const hashes = { ...this.processedCsvHashes };
    return {
      ...(Object.keys(dailySchedule).length > 0 ? { dailySchedule } : {}),
      ...(slotFailures ? { dailySlotFailures: slotFailures } : {}),
      ...(this.lastDeltaProbe ? { lastDeltaProbe: { ...this.lastDeltaProbe } } : {}),
      ...(this.lastAutoStockCruiseAt > 0 ? { lastAutoStockCruiseAt: this.lastAutoStockCruiseAt } : {}),
      ...(Object.keys(syncedStock).length > 0 ? { lastSyncedTargetStockBySku: syncedStock } : {}),
      ...(this.cloudSettings ? { cloudSettings: { ...this.cloudSettings } } : {}),
      ...(Object.keys(hashes).length > 0 ? { processedCsvHashes: hashes } : {}),
    };
  }

  swapEnvironmentRuntimeSlot(slot?: PersistedEnvRuntimeSlot): void {
    this.dailySuccessDateKeys = {
      ...(slot?.dailySchedule?.lastReconcileDateKey ? { reconcile: slot.dailySchedule.lastReconcileDateKey } : {}),
      ...(slot?.dailySchedule?.lastMorningDispatchDateKey ? { morning_dispatch: slot.dailySchedule.lastMorningDispatchDateKey } : {}),
      ...(slot?.dailySchedule?.lastDispatchDateKey ? { dispatch: slot.dailySchedule.lastDispatchDateKey } : {}),
    };
    this.hydrateDailySlotFailures(slot?.dailySlotFailures);
    this.dailyAnnouncedDateKeys = {};
    this.lastMissedDispatchCatchupDateKey = undefined;
    this.lastMissedDispatchAnnouncedDateKey = undefined;
    this.missedDispatchCatchupNextRetryAt = 0;
    this.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
    this.missedCatchupExhaustedDateKey = undefined;
    this.lastUrgentRelayCheckAt = 0;
    this.lastUrgentAnnouncedSignature = undefined;
    this.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 };
    this.urgentRelayExhaustedDateKey = undefined;
    this.urgentBlockedWeaverDateById.clear();
    this.cancelPickupCooldownUntil.clear();
    this.cloudHasPendingCancelPickup = false;
    this.hasPendingAutoCancelRetry = false;
    this.cloudSettings = slot?.cloudSettings ? sanitizeCloudSettings(slot.cloudSettings) : undefined;
    this.lastCloudSettingsSyncedAt = 0;
    this.processedCsvHashes = { ...(slot?.processedCsvHashes ?? {}) };
    this.lastHotFolderScan = undefined;
    this.lastDeltaProbe = slot?.lastDeltaProbe ? { ...slot.lastDeltaProbe } : undefined;
    this.lastSyncedDeltaProbe = undefined;
    this.lastAutoStockCruiseAt = typeof slot?.lastAutoStockCruiseAt === "number" && slot.lastAutoStockCruiseAt > 0 ? slot.lastAutoStockCruiseAt : 0;
    this.nextAutoStockCruiseAt = this.lastAutoStockCruiseAt > 0 ? this.lastAutoStockCruiseAt + 60 * 60_000 : 0;
    this.lastSyncedTargetStockBySku.clear();
    if (slot?.lastSyncedTargetStockBySku) {
      for (const [sku, qty] of Object.entries(slot.lastSyncedTargetStockBySku)) {
        const cleanSku = String(sku ?? "").trim().toUpperCase();
        if (cleanSku && typeof qty === "number" && Number.isFinite(qty) && qty >= 0) {
          this.lastSyncedTargetStockBySku.set(cleanSku, Math.floor(qty));
        }
      }
    }
    this.emit();
  }

  private recordAlertDelivery(kind: string, res: WorkstationAlertDeliveryResult): void {
    const out = formatAlertDeliveryRecord(kind, res, this.nowFn());
    if (out.action === "ignore") return;
    this.lastAlertDelivery = out.record;
    if (out.action === "sent") {
      this.exceptions = this.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "手机告警 Webhook 推送失败"));
    } else {
      this.log("warn", `手机告警 Webhook 推送失败（${kind}）：${out.errText}`);
      if (res.skippedReason !== "no_url" || this.hasCloudCredentials()) {
        this.pushException({
          kind: "system_error", severity: "warn", title: "手机告警 Webhook 推送失败",
          detail: `最近一次告警推送（${kind}）失败：${out.errText}。请检查飞书/企微/钉钉机器人地址与网络连通性。`,
        });
      }
    }
    this.emit();
  }

  private notifyHumanAlert(kind: string, title: string, message: string, severity: AlertWebhookSeverity = "warn", entityKey?: string): void {
    const cooldownKey = buildAlertCooldownKey(kind, entityKey);
    if (this.opts.notifyDesktop && this.config.desktopNotifyEnabled !== false) {
      const now = this.nowFn();
      pruneBoundedTimestampMap(this.lastDesktopNotifyAtByKind, now, DESKTOP_NOTIFY_COOLDOWN_MS, MAX_DESKTOP_NOTIFY_KEYS);
      const lastAt = this.lastDesktopNotifyAtByKind.get(cooldownKey) ?? 0;
      if (lastAt === 0 || now - lastAt >= DESKTOP_NOTIFY_COOLDOWN_MS) {
        this.lastDesktopNotifyAtByKind.set(cooldownKey, now);
        try { this.opts.notifyDesktop({ kind, title: redactSensitiveText(title), message: redactSensitiveText(message) }); } catch (err) { this.log("warn", `桌面通知发送异常：${errMsg(err)}`); }
      }
    }
    void this.alertNotifier.send({
      webhookUrl: this.config.alertWebhookUrl, enabled: this.config.alertWebhookEnabled,
      kind, ...(entityKey ? { entityKey } : {}), severity, title, message, shopId: this.config.doudianShopId,
    }).then((res) => this.recordAlertDelivery(kind, res), (err) => this.recordAlertDelivery(kind, { sent: false, error: errMsg(err) }));
  }

  private clearBrowserDisconnectedCards(): void {
    const before = this.exceptions.length;
    this.exceptions = this.exceptions.filter((e) => e.kind !== "browser_disconnected");
    if (this.exceptions.length !== before) this.syncHeartbeatAfterCriticalClear();
  }

  private resetBrowserFailures(): void {
    this.consecutiveBrowserFailures = 0;
    this.alertNotifier.clearCooldown?.("browser_disconnected");
    for (const k of [...this.lastDesktopNotifyAtByKind.keys()]) {
      if (k === "browser_disconnected" || k.startsWith("browser_disconnected:")) this.lastDesktopNotifyAtByKind.delete(k);
    }
    this.clearBrowserDisconnectedCards();
  }

  private escalateBrowserDisconnected(title: string, detail: string): void {
    this.pushException({ kind: "browser_disconnected", severity: "critical", title, detail });
    this.emit();
    if (!this.disposed && this.cloud && this.hasCloudCredentials()) void this.sendCloudHeartbeat();
  }

  private recordBrowserFailure(): void {
    this.consecutiveBrowserFailures++;
    if (this.consecutiveBrowserFailures < BROWSER_DISCONNECT_ALERT_THRESHOLD) return;
    const summary = `浏览器已连续 ${this.consecutiveBrowserFailures} 次连接失败，请检查 ego lite 是否在线`;
    this.notifyHumanAlert("browser_disconnected", "无限天真 · 浏览器连续失联", summary, "critical", "ego_browser");
    if (this.disposed || this.browserRecoveryPromise) return;
    if (typeof this.opts.egoDriver.recoverBrowserNetwork !== "function") {
      this.escalateBrowserDisconnected("浏览器连续失联且无自动恢复通道", summary);
      return;
    }
    this.log("warn", `浏览器已连续 ${this.consecutiveBrowserFailures} 次连接失败，触发自动网络自愈与浏览器重启恢复`);
    const run = Promise.resolve()
      .then(() => this.opts.egoDriver.recoverBrowserNetwork({ allowAppRestart: true }))
      .then((recRes) => {
        if (recRes?.recovered) {
          this.consecutiveBrowserFailures = 0;
          this.log("ok", `浏览器自动自愈恢复成功（阶段：${recRes.stage}）：${recRes.detail}`);
          this.clearBrowserDisconnectedCards();
          this.emit();
        } else {
          const detail = recRes ? `自动自愈失败（阶段：${recRes.stage}）：${recRes.detail}` : summary;
          this.log("warn", `浏览器自动自愈未完全恢复：${detail}`);
          this.escalateBrowserDisconnected(recRes?.stage === "skipped" ? "浏览器自动恢复已耗尽，待人工介入" : "浏览器连续失联且自动恢复失败", detail);
        }
      })
      .catch((err) => {
        const msg = errMsg(err);
        this.log("warn", `浏览器自动自愈异常：${msg}`);
        this.escalateBrowserDisconnected("浏览器连续失联且自动恢复异常", msg);
      })
      .finally(() => {
        if (this.browserRecoveryPromise === run) this.browserRecoveryPromise = undefined;
        this.fireOnIdleIfReady();
      });
    this.browserRecoveryPromise = run;
  }

  async sendTestAlertWebhook(overrideUrl?: string): Promise<WorkstationAlertDeliveryResult> {
    const webhookUrl = overrideUrl?.trim() || this.config.alertWebhookUrl || "";
    const res = await this.alertNotifier.send({
      webhookUrl,
      enabled: true,
      kind: "test",
      severity: "info",
      title: "无限天真 · 手机推送测试",
      message: "工作站告警通道联通正常，后续风控熔断、高危退单或发件完成将自动推送到此。",
      shopId: this.config.doudianShopId,
      bypassCooldown: true,
    });
    this.recordAlertDelivery("test", res);
    return res;
  }

  async sendCloudHeartbeat(): Promise<boolean> {
    if (!this.cloud || !this.hasCloudCredentials() || this.riskPaused?.source === "cloud") return false;
    const filteredEx = filterActiveExceptionsAfterMaintenance(this.exceptions, this.nowFn());
    if (filteredEx.length !== this.exceptions.length) { this.exceptions = filteredEx; this.emit(); }
    const hbBuilt = buildCloudHeartbeatPayload({
      shopId: this.config.doudianShopId, autopilotEnabled: this.config.autopilotEnabled, running: this.isRunning(),
      phase: this.phase, riskPaused: this.riskPaused,
      hasAlertWebhook: Boolean((this.config.alertWebhookUrl ?? "").trim() && this.config.alertWebhookEnabled !== false),
      exceptions: this.exceptions, lastHeartbeatHadCriticalHalt: this.lastHeartbeatHadCriticalHalt,
      lastHeartbeatHadPendingHumanConfirm: this.lastHeartbeatHadPendingHumanConfirm,
      lastHeartbeatHadAlertDeliveryFailure: this.lastHeartbeatHadAlertDeliveryFailure,
      lastAlertDelivery: this.lastAlertDelivery,
    });
    try {
      const hbRes = await this.cloud.invoke<{ ok?: boolean; pendingCancelPickupCount?: number; cloudCron?: CloudCronTimestamps }>(
        "admin.workstationHeartbeat",
        hbBuilt.payload,
      );
      if (this.consecutiveCloudHeartbeatFailures > 0) {
        this.consecutiveCloudHeartbeatFailures = 0;
        this.alertNotifier.clearCooldown?.("cloud_heartbeat_failed");
        this.exceptions = this.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "云端心跳连续失联"));
      }
      this.lastHeartbeatHadCriticalHalt = hbBuilt.hasCriticalHalt;
      this.lastHeartbeatHadPendingHumanConfirm = hbBuilt.hasPendingHumanConfirm;
      this.lastHeartbeatHadAlertDeliveryFailure = hbBuilt.hasAlertDeliveryFailure;
      const nowHbMs = this.nowFn();
      const cronHealth = evaluateCloudCronStaleness({ cloudCron: hbRes?.cloudCron, nowMs: nowHbMs, engineCreatedAt: this.engineCreatedAt });
      for (const key of cronHealth.recoveredKeys) {
        this.alertNotifier.clearCooldown?.(`cloud_cron_stale:${key}`);
        this.exceptions = this.exceptions.filter((e) => !(e.kind === "system_error" && e.title.includes(key === "fiveMinuteWatchdog" ? "5 分钟巡检" : "整点派单")));
      }
      for (const alert of cronHealth.alerts) {
        this.pushException({ kind: "system_error", severity: "critical", title: alert.title, detail: alert.message });
        this.notifyHumanAlert("cloud_cron_stale", alert.title, alert.message, alert.severity, alert.entityKey);
      }
      const pendingCount = Number(hbRes?.pendingCancelPickupCount ?? 0);
      const pendingIds = Array.isArray((hbRes as { pendingCancelPickupPackageIds?: unknown })?.pendingCancelPickupPackageIds) ? ((hbRes as { pendingCancelPickupPackageIds: string[] }).pendingCancelPickupPackageIds).filter((id) => typeof id === "string" && id.trim()) : null;
      if (Number.isFinite(pendingCount) && pendingCount > 0) {
        this.cloudHasPendingCancelPickup = true;
        this.pruneCancelPickupCooldowns(nowHbMs);
        const allInCooldown = pendingIds && pendingIds.length > 0
          ? pendingIds.every((id) => (this.cancelPickupCooldownUntil.get(id) ?? 0) > nowHbMs)
          : this.cancelPickupCooldownUntil.size >= pendingCount && [...this.cancelPickupCooldownUntil.values()].every((until) => until > nowHbMs);
        if (
          !allInCooldown && this.config.autopilotEnabled && !this.isRunning() && !this.riskPaused && !this.manualStopped &&
          !this.disposed && this.config.autoCancelUnpickedRefunds !== false &&
          (this.config.channelDriver === "ego_cdp" || this.usesBrowserForDispatch)
        ) {
          void this.runPendingAutoCancelsExclusive().catch((err) => this.log("warn", `心跳触发自动撤件失败：${errMsg(err)}`));
        }
      } else if (typeof hbRes?.pendingCancelPickupCount === "number") {
        this.cloudHasPendingCancelPickup = false;
      }
      return true;
    } catch (err) {
      const msg = errMsg(err);
      const rk = classifyRiskOrAuthError(err);
      if (rk?.kind === "auth_expired" && rk.source === "cloud") {
        this.tripRisk("auth_expired", msg, { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" }, skipPauseIfAlreadyPaused: true });
      } else {
        this.consecutiveCloudHeartbeatFailures++;
        this.log("warn", `云端心跳上报失败（连续第 ${this.consecutiveCloudHeartbeatFailures} 次）：${msg}`);
        if (this.consecutiveCloudHeartbeatFailures >= CLOUD_HEARTBEAT_FAILURE_ALERT_THRESHOLD) {
          const detail = `云端心跳已连续 ${this.consecutiveCloudHeartbeatFailures} 次失败（${redactSensitiveText(msg).slice(0, 160)}），请检查云函数 API 与网络连通性`;
          this.pushException({ kind: "system_error", severity: "critical", title: "云端心跳连续失联", detail });
          this.notifyHumanAlert("cloud_heartbeat_failed", "无限天真 · 云端 API 心跳连续失联", detail, "critical", "cloud_api");
          this.emit();
        }
      }
      return false;
    }
  }

  private async runPendingAutoCancelsExclusive(): Promise<void> {
    if (this.isRunning() || this.riskProbeInFlight || this.riskPaused || this.manualStopped || this.disposed) return;
    await this.runExclusive("sync_orders", "检测到云端待撤未揽收寄件单，正在自动撤件...", async (token) => {
      this.cloudHasPendingCancelPickup = false;
      await this.processPendingAutoCancels(token);
    });
  }

  private pruneCancelPickupCooldowns(nowMs = this.nowFn()): void {
    for (const pkgId of collectExpiredCooldownKeys(this.cancelPickupCooldownUntil, nowMs)) this.cancelPickupCooldownUntil.delete(pkgId);
  }

  private saveDeltaProbe(snap: DoudianDeltaProbeSnapshot): void {
    this.lastDeltaProbe = snap;
    this.opts.onDeltaProbePersist?.(snap);
  }

  async probeRiskRecovery(opts?: { humanConfirmed?: boolean }): Promise<{ recovered: boolean; reason?: string }> {
    const capturedPause = this.riskPaused;
    if (!capturedPause) return { recovered: true };
    if (capturedPause.manualOnly && !opts?.humanConfirmed) return { recovered: false, reason: "manual_verify_required" };
    const nonFrontierLocked = this.browserSession.isLocked() && this.browserSession.getCurrentOp() !== "frontier_poll";
    if (this.isRunning() || this.riskProbeInFlight || Boolean(this.browserRecoveryPromise) || nonFrontierLocked) {
      return { recovered: false, reason: "busy" };
    }
    this.riskProbeInFlight = true;
    try {
      if (capturedPause.source === "cloud") {
        this.pendingCloudTokenRecovery = false;
        if (!this.cloud || (!this.config.cloudAdminToken.trim() && !this.config.deviceRefreshToken?.trim())) {
          return { recovered: false, reason: "cloud_auth_expired" };
        }
        try {
          await this.syncCloudSettings();
          this.pendingCloudTokenRecovery = false;
          if (this.riskPaused !== capturedPause) {
            return { recovered: false, reason: this.riskPaused ? "superseded" : "already_cleared" };
          }
          this.riskProbeInFlight = false;
          this.clearRiskPause("auto_probe");
          this.log("ok", "检测到云端后台登录已恢复，工作站自动恢复运行");
          this.emit();
          return { recovered: true };
        } catch (err) {
          if (this.pendingCloudTokenRecovery && this.riskPaused === capturedPause && this.config.cloudAdminToken.trim()) {
            this.pendingCloudTokenRecovery = false;
            this.riskProbeInFlight = false;
            this.log("ok", "探测期间收到新的云端后台登录凭证，自动解除暂停并恢复巡航");
            this.clearRiskPause("manual_resume");
            this.emit();
            return { recovered: true };
          }
          return { recovered: false, reason: classifyRiskOrAuthError(err)?.kind === "auth_expired" ? "cloud_auth_expired" : "probe_error" };
        }
      }
      if (this.frontierPollPromise) {
        await this.frontierPollPromise.catch(() => {});
      }
      const snap = await this.browserSession.runExclusive("risk_recovery_probe", async (_token) =>
        this.opts.egoDriver.runDeltaProbe(
          opts?.humanConfirmed ? { forceRevalidateAuth: true } : undefined,
        ),
      );
      if (snap?.ok && !snap.authRedirected && !snap.captchaDetected) {
        this.resetBrowserFailures();
        this.saveDeltaProbe(snap);
        if (this.riskPaused !== capturedPause) {
          return { recovered: false, reason: this.riskPaused ? "superseded" : "already_cleared" };
        }
        const shouldImmediatePull =
          this.config.autopilotEnabled &&
          !this.disposed &&
          ((snap.stockUpOrders ?? 0) > 0 || (snap.aftersaleWaitAuditCount ?? 0) > 0);
        this.riskProbeInFlight = false;
        this.clearRiskPause("auto_probe", shouldImmediatePull ? { deferWake: true } : undefined);
        this.log("ok", "检测到抖店验证已通过，工作站自动恢复运行");
        this.emit();
        if (shouldImmediatePull) {
          const t = setTimeout(() => {
            if (this.disposed || this.riskPaused || !this.config.autopilotEnabled || this.isRunning()) return;
            this.log("info", `验证恢复探针检测到待发单 ${snap.stockUpOrders ?? 0} / 待审售后 ${snap.aftersaleWaitAuditCount ?? 0}，立即触发同步`);
            void this.runOrdersAndStockCruise({ pullOnly: true, forceFull: true })
              .catch(() => {})
              .finally(() => {
                if (!this.disposed && !this.riskPaused && !this.isRunning() && !this.riskProbeInFlight) {
                  void this.tickDailySchedule().catch(() => {});
                }
              });
          }, 0);
          t.unref?.();
        }
        return { recovered: true };
      }
      if (!snap?.authRedirected && !snap?.captchaDetected && snap?.errorDetail) {
        this.log("warn", `风控复检探针接口异常：${snap.errorDetail}`);
      }
      return {
        recovered: false,
        reason: snap?.authRedirected
          ? "auth_expired"
          : snap?.captchaDetected
            ? "captcha"
            : snap?.errorDetail
              ? `probe_unavailable (${snap.errorDetail})`
              : "probe_unavailable",
      };
    } catch { return { recovered: false, reason: "probe_error" }; }
    finally { this.riskProbeInFlight = false; }
  }

  private scheduleNextRiskRecoveryProbe(): void {
    if (this.riskRecoveryTimer) { clearTimeout(this.riskRecoveryTimer); this.riskRecoveryTimer = undefined; }
    if (this.disposed || !this.riskPaused || this.riskPaused.manualOnly || !this.config.autopilotEnabled || this.config.autoResumeAfterVerify === false) return;
    if (this.riskPaused.source === "cloud" && !this.config.deviceRefreshToken?.trim()) return;
    const delayMs = this.riskRecoveryAutoProbes >= MAX_AUTO_RISK_PROBES
      ? RISK_RECOVERY_LONG_INTERVAL_MS
      : (RISK_RECOVERY_BACKOFF_MS[Math.min(this.riskRecoveryAutoProbes, RISK_RECOVERY_BACKOFF_MS.length - 1)] ?? 300_000);
    this.riskRecoveryTimer = setTimeout(() => {
      this.riskRecoveryTimer = undefined;
      if (this.disposed || !this.riskPaused || !this.config.autopilotEnabled || this.config.autoResumeAfterVerify === false) return;
      if (this.isRunning() || this.riskProbeInFlight) { this.scheduleNextRiskRecoveryProbe(); return; }
      this.riskRecoveryAutoProbes++;
      const finish = (recovered: boolean) => {
        if (recovered || !this.riskPaused) return;
        if (this.riskRecoveryAutoProbes >= MAX_AUTO_RISK_PROBES && !this.riskProbeExhaustedAlerted) {
          this.riskProbeExhaustedAlerted = true;
          this.log("warn", `风控自动复检已达 ${MAX_AUTO_RISK_PROBES} 次仍未恢复，已切换为每 15 分钟长间隔继续探测，请尽快人工完成验证`);
          this.notifyHumanAlert(
            "risk_probe_exhausted",
            "无限天真 · 风控暂停超时未恢复",
            `风控自动复检已连续 ${MAX_AUTO_RISK_PROBES} 次未通过，已切换为每 15 分钟长间隔探测，请尽快前往浏览器完成验证`,
            "critical",
          );
          this.emit();
        }
        this.scheduleNextRiskRecoveryProbe();
      };
      void this.probeRiskRecovery().then((r) => finish(r.recovered), () => finish(false));
    }, delayMs);
    this.riskRecoveryTimer.unref?.();
  }

  private assertNotRiskPaused(actionLabel: string): void {
    if (!this.riskPaused) return;
    const label = this.riskPaused.source === "cloud" ? "运营后台登录失效" : this.riskPaused.kind === "auth_expired" ? "登录失效" : "安全验证";
    throw new Error(`RISK_PAUSED: 工作站处于${label}熔断暂停态（${this.riskPaused.reason}），已拦截 ${actionLabel}，请先人工完成验证并解除熔断`);
  }

  private resolveFirewallDoudianOrigin(action?: DoudianOutboundWriteAction): string | undefined {
    if (this.config.channelDriver === "doudian_openapi" && action !== "cancel_pickup" && action !== "dispatch_submit") {
      const openApiUrl = typeof this.opts.adapter.getOpenApiBaseUrl === "function"
        ? this.opts.adapter.getOpenApiBaseUrl()?.trim()
        : undefined;
      return openApiUrl || "https://openapi-fxg.jinritemai.com";
    }
    return this.doudianOrigin;
  }

  private async ensureCloudEnvStageResolved(): Promise<void> {
    if (!this.cloud || this.resolvedCloudEnvStage !== undefined) return;
    const endpoint = this.config.cloudEndpointUrl.trim();
    if (!endpoint || isLoopbackHttpUrl(endpoint)) return;
    const ov = await this.cloud.invoke<{ envStage?: EnvStage }>("admin.overview", {});
    this.recordOverviewEnvStage(ov, endpoint);
  }

  private assertEngineWriteAllowed(
    action: DoudianOutboundWriteAction,
    opts?: string | {
      sourceCloudEndpointUrl?: string;
      sourceEnvStage?: EnvStage;
      target?: LiveDoudianWriteTarget;
    },
  ): void {
    this.assertNotRiskPaused(action);
    const parsedOpts = typeof opts === "string" ? { sourceCloudEndpointUrl: opts } : (opts ?? {});
    const currentEndpoint = this.config.cloudEndpointUrl.trim();
    const provenance = parsedOpts.sourceCloudEndpointUrl?.trim() || this.activeRunCloudEndpointUrl?.trim() || "";
    const curStage = this.getCloudEnvStage();
    const srcStage = parsedOpts.sourceEnvStage ?? this.activeRunEnvStage;
    const firewallOrigin = this.resolveFirewallDoudianOrigin(action);
    if (firewallOrigin) {
      assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: currentEndpoint,
        ...(provenance ? { sourceCloudEndpointUrl: provenance } : {}),
        envStage: curStage,
        ...(srcStage ? { sourceEnvStage: srcStage } : {}),
        doudianOrigin: firewallOrigin,
        action,
        ...(parsedOpts.target ? { target: parsedOpts.target } : {}),
      });
    }
    if (provenance && currentEndpoint && provenance !== currentEndpoint) {
      throw new Error(`CLOUD_ENDPOINT_CHANGED_MID_RUN: 安全红线拦截（${action}）：任务执行期间后台库地址发生切换，已中止本次写入以防跨库误写`);
    }
    if (srcStage && srcStage !== curStage) {
      throw new Error(`CLOUD_ENDPOINT_CHANGED_MID_RUN: 安全红线拦截（${action}）：任务执行期间后台环境（${srcStage} -> ${curStage}）发生切换，已中止本次写入以防跨库误写`);
    }
  }

  private tripRisk(
    kind: "captcha" | "auth_expired", detail: string,
    opts?: { title?: string; pauseReason?: string; externalOrderId?: string; pauseOpts?: RiskPauseOpts; skipPauseIfAlreadyPaused?: boolean },
  ): void {
    this.pushException({
      kind, severity: "critical",
      title: opts?.title ?? (kind === "auth_expired" ? "抖店或后台登录已失效" : "抖店触发安全验证，自动任务已暂停"),
      detail: redactSensitiveText(detail), ...(opts?.externalOrderId ? { externalOrderId: opts.externalOrderId } : {}),
    });
    if (!opts?.skipPauseIfAlreadyPaused || !this.riskPaused) this.setRiskPause(kind, opts?.pauseReason ?? detail, opts?.pauseOpts);
  }

  private setRiskPause(kind: "captcha" | "auth_expired", reason: string, optsOrExportUrl?: RiskPauseOpts): void {
    const opts = typeof optsOrExportUrl === "string" ? { exportPageUrl: optsOrExportUrl } : (optsOrExportUrl ?? {});
    const source: "doudian" | "cloud" = opts.source ?? "doudian";
    const safeReason = redactSensitiveText(reason).trim().slice(0, 500) || "未知风控或登录异常";
    const safeExportPageUrl = opts.exportPageUrl ? sanitizeExportPageUrl(opts.exportPageUrl) : undefined;
    const ctx = source === "doudian" ? this.opts.forensics?.consumeRecentRiskContext(30_000) : undefined;
    const effectiveVerifyType = opts.verifyType ?? ctx?.verifyType;
    const effectiveTriggerSource = opts.triggerSource ?? ctx?.triggerSource;
    const isNonDomManualVerify = isManualOnlyRiskPause({
      kind, manualOnly: opts.manualOnly, verifyType: effectiveVerifyType, triggerSource: effectiveTriggerSource, reason: safeReason, ctxReason: ctx?.reason,
    });
    const incident = source === "doudian"
      ? this.opts.forensics?.recordIncident({
        kind, reason: safeReason, verifyType: effectiveVerifyType, triggerPhase: this.phase,
        triggerSource: effectiveTriggerSource, triggerPath: opts.triggerPath ?? ctx?.triggerPath,
        pageUrl: opts.pageUrl ?? ctx?.pageUrl ?? opts.exportPageUrl, screenshotPath: opts.screenshotPath ?? ctx?.screenshotPath,
        recentLogs: this.recentLogs.slice(0, 20), config: this.getConfig() as unknown as Record<string, unknown>,
      })
      : undefined;
    this.riskPaused = {
      kind,
      ...(source === "cloud" ? { source } : {}),
      reason: safeReason, pausedAt: this.nowFn(),
      ...(safeExportPageUrl ? { exportPageUrl: safeExportPageUrl } : {}),
      ...(incident?.incidentId ? { incidentId: incident.incidentId } : {}),
      ...(isNonDomManualVerify ? { manualOnly: true } : {}),
      ...(effectiveVerifyType ? { verifyType: effectiveVerifyType } : {}),
      ...(effectiveTriggerSource ? { triggerSource: effectiveTriggerSource } : {}),
    };
    this.riskRecoveryAutoProbes = 0;
    this.riskProbeExhaustedAlerted = false;
    if (this.riskClearedDailyTimer) { clearTimeout(this.riskClearedDailyTimer); this.riskClearedDailyTimer = undefined; }
    this.opts.onRiskPausedPersist?.({ ...this.riskPaused });
    this.scheduleNextRiskRecoveryProbe();
    const pauseTag = source === "cloud" ? "cloud_auth_expired" : kind;
    this.log("error", `零重试风控熔断已触发（${pauseTag}）：${safeReason}，所有自动巡航已暂停等待人工处理`);
    const notifyTitle = source === "cloud" ? "无限天真 · 运营后台登录已过期" : kind === "captcha" ? "无限天真 · 抖店触发验证" : "无限天真 · 抖店登录已失效";
    const notifyBody = source === "cloud" ? `${safeReason}，请在运营总控台重新登录后自动恢复` : `${safeReason}，请尽快前往浏览器处理后恢复自动巡航`;
    this.notifyHumanAlert(`risk_${pauseTag}`, notifyTitle, notifyBody, "critical");
    if (source !== "cloud" && !this.disposed && this.config.autopilotEnabled && this.cloud && this.hasCloudCredentials()) void this.sendCloudHeartbeat();
    this.emit();
  }

  clearRiskPause(recoveryMethod: "auto_probe" | "manual_resume" = "manual_resume", opts?: { deferWake?: boolean }): void {
    const wasDoudianRisk = Boolean(this.riskPaused && this.riskPaused.source !== "cloud");
    if (this.riskPaused?.incidentId) this.opts.forensics?.markIncidentResolved(this.riskPaused.incidentId, recoveryMethod);
    this.riskPaused = undefined;
    this.riskRecoveryAutoProbes = 0;
    this.riskProbeExhaustedAlerted = false;
    if (this.riskRecoveryTimer) { clearTimeout(this.riskRecoveryTimer); this.riskRecoveryTimer = undefined; }
    this.opts.onRiskPausedPersist?.(undefined);
    this.alertNotifier.clearCooldown?.("risk");
    for (const k of [...this.lastDesktopNotifyAtByKind.keys()]) {
      if (k === "risk" || k.startsWith("risk_") || k.startsWith("risk:")) this.lastDesktopNotifyAtByKind.delete(k);
    }
    this.exceptions = this.exceptions.filter((e) => e.kind !== "auth_expired" && e.kind !== "captcha");
    this.log("info", recoveryMethod === "auto_probe" ? "自动复检通过，工作站解除熔断恢复巡航" : "人工已确认解除风控熔断，工作站恢复自动巡航");
    if (wasDoudianRisk && !this.disposed && this.config.autopilotEnabled && this.cloud && this.hasCloudCredentials()) void this.sendCloudHeartbeat();
    this.emit();
    if (!this.isRunning() && !opts?.deferWake) {
      this.fireOnIdleIfReady();
      if (this.riskClearedDailyTimer) clearTimeout(this.riskClearedDailyTimer);
      this.riskClearedDailyTimer = setTimeout(() => {
        this.riskClearedDailyTimer = undefined;
        if (!this.isRunning() && !this.riskPaused && !this.riskProbeInFlight) void this.tickDailySchedule().catch(() => {});
      }, 0);
      this.riskClearedDailyTimer.unref?.();
    }
  }

  async runDeltaProbe(): Promise<DoudianDeltaProbeSnapshot | null> {
    this.assertNotRiskPaused("抖店轻探针探测");
    const nonFrontierLocked = this.browserSession.isLocked() && this.browserSession.getCurrentOp() !== "frontier_poll";
    if (this.isRunning() || this.riskProbeInFlight || Boolean(this.browserRecoveryPromise) || nonFrontierLocked) {
      const busyLabel = this.browserRecoveryPromise
        ? "浏览器自动自愈恢复"
        : this.riskProbeInFlight
          ? "风控复检探测"
          : nonFrontierLocked && !this.running
            ? (this.browserSession.getCurrentOp() ?? "浏览器操作")
            : this.currentTaskText;
      throw new Error(`工作站正忙（当前阶段：${busyLabel}），请稍后再试`);
    }
    let snap: DoudianDeltaProbeSnapshot | null;
    try {
      if (this.frontierPollPromise) {
        await this.frontierPollPromise.catch(() => {});
      }
      snap = await this.browserSession.runExclusive("delta_probe", async (_token) => this.opts.egoDriver.runDeltaProbe());
    } catch (err) {
      if (isBrowserDisconnectError(err)) this.recordBrowserFailure();
      throw err;
    }
    if (!snap) return null;
    this.saveDeltaProbe(snap);
    if (snap.authRedirected) this.tripRisk("auth_expired", "轻探针检测到抖店登录已失效，请在 ego lite 中重新扫码登录", { pauseReason: "抖店轻探针检测到登录已失效" });
    else if (snap.captchaDetected) this.tripRisk("captcha", "轻探针检测到安全验证，请人工在浏览器中完成后恢复自动巡航", { pauseReason: "抖店轻探针检测到安全验证" });
    else {
      if (snap.ok) this.resetBrowserFailures();
      else this.recordBrowserFailure();
      this.emit();
    }
    return snap;
  }

  private async handleCsvHotFolderPostIngest(
    token: BrowserLockToken,
    scan: CsvHotFolderScanResult,
    opts?: { skipAutoCancel?: boolean },
  ): Promise<{ highRiskMakingRefunds: string[]; highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> }> {
    const highRiskMakingRefunds: string[] = [];
    const highRiskMakingRefundCards: Record<string, OrderFulfillmentCard> = {};
    if (this.cloud && scan.committedRefundExternalIds.length > 0) {
      const parentByExt = scan.committedRefundParentByExternalId ?? {};
      const lookupIds = [...new Set(scan.committedRefundExternalIds.flatMap((oid) => (parentByExt[oid] ? [oid, parentByExt[oid]!] : [oid])))];
      const cardMap = await batchLookupFulfillmentCards(this.cloud, lookupIds, () => this.isAborting());
      for (const oid of scan.committedRefundExternalIds) {
        const card = resolveRefundFulfillmentCard(cardMap, oid, parentByExt[oid]);
        if (isActiveHighRiskMakingCard(card)) { highRiskMakingRefunds.push(oid); highRiskMakingRefundCards[oid] = card!; }
      }
    }
    if (highRiskMakingRefunds.length > 0) {
      for (const oid of highRiskMakingRefunds) {
        const guard = evaluateAftersaleGuard(highRiskMakingRefundCards[oid] ?? { found: false, externalOrderId: oid });
        this.pushException({
          kind: "making_refund_alert", severity: "critical", title: `高危制作中退单 ${oid}（严防误同意）`,
          detail: guard.headline, externalOrderId: oid, evidenceCopy: [guard.headline, ...guard.bullets].join("\n"),
        });
      }
      this.notifyHumanAlert("making_refund", "无限天真 · 制作中紧急退单", `检测到 ${highRiskMakingRefunds.length} 笔制作中退单（${highRiskMakingRefunds[0]}），已自动冻结待核实`, "critical", [...highRiskMakingRefunds].sort().join(","));
      this.emit();
    }
    if (
      !opts?.skipAutoCancel &&
      scan.cancelPickupPendingPackageIds.length > 0 &&
      this.config.autoCancelUnpickedRefunds !== false &&
      this.cloud &&
      (this.config.channelDriver === "ego_cdp" || this.usesBrowserForDispatch)
    ) {
      await this.processPendingAutoCancels(token, scan.cancelPickupPendingPackageIds);
    }
    return { highRiskMakingRefunds, highRiskMakingRefundCards };
  }

  private executeHotFolderScanWithLock(
    token: BrowserLockToken,
    opts?: { deferPostIngest?: boolean },
  ): Promise<CsvHotFolderScanResult> {
    if (this.hotFolderScanPromise) return this.hotFolderScanPromise;
    const run = (async () => {
      const res = await scanAndIngestCsvHotFolder({
        hotFolderDir: (this.config.csvHotFolderDir ?? this.opts.defaultHotFolderDir ?? "").trim(),
        cloud: this.cloud, doudianShopId: this.config.doudianShopId, processedHashes: this.processedCsvHashes,
        onProcessedHashesChange: (next) => { this.processedCsvHashes = next; this.opts.onProcessedCsvHashesPersist?.(next); },
        nowFn: this.nowFn,
      });
      this.processedCsvHashes = res.nextProcessedHashes;
      this.lastHotFolderScan = res;
      if (res.ingestedFiles.length) this.log("ok", `热文件夹入库 ${res.ingestedFiles.length} 份文件（订单 ${res.committedOrders} / 售后 ${res.committedRefunds} / 物流 ${res.committedLogistics} / 运费 ${res.committedBills}）`);
      if (res.deferredUnpairedOrders.length) {
        this.consecutiveDeferredUnpairedScans++;
        this.log("warn", `热文件夹暂缓 ${res.deferredUnpairedOrders.length} 份未配对订单表（等待同批售后表）`);
        if (this.consecutiveDeferredUnpairedScans >= 2) {
          const severity = this.consecutiveDeferredUnpairedScans >= 3 ? "critical" : "warn";
          const detail = `热文件夹已连续 ${this.consecutiveDeferredUnpairedScans} 轮暂缓 ${res.deferredUnpairedOrders.length} 份未配对订单表（${res.deferredUnpairedOrders.slice(0, 3).map((d) => d.fileName).join("、")}），请确认同批售后 CSV 是否已导出`;
          this.pushException({
            kind: "system_error",
            severity,
            title: "表格热文件夹订单连续未配对售后表",
            detail,
            sourcePhase: "sync_orders",
          });
          this.notifyHumanAlert("csv_unpaired_orders", "无限天真 · 表格订单连续未配对售后", detail, severity, res.deferredUnpairedOrders.map((d) => d.fileName).sort().slice(0, 3).join(","));
        }
      } else {
        this.consecutiveDeferredUnpairedScans = 0;
        this.exceptions = this.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "表格热文件夹订单连续未配对售后表"));
      }
      if (res.warnings.length) this.log("warn", `热文件夹扫描跳过部分异常行（${res.warnings.length} 条警告）：${res.warnings.slice(0, 2).join("；")}`);
      if (res.errors.length) {
        const alert = buildHotFolderErrorAlert(res.errors);
        this.log("error", alert.detail);
        this.pushException({ kind: "system_error", severity: "critical", title: alert.title, detail: alert.detail });
        this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", alert.detail, "critical");
      } else {
        this.exceptions = this.exceptions.filter((e) => !(e.kind === "system_error" && e.title === "表格热文件夹解析或入库失败"));
      }
      if (!opts?.deferPostIngest) {
        await this.handleCsvHotFolderPostIngest(token, res);
      }
      this.emit();
      return res;
    })().finally(() => {
      if (this.hotFolderScanPromise === run) this.hotFolderScanPromise = undefined;
    });
    this.hotFolderScanPromise = run;
    return run;
  }

  async scanCsvHotFolder(opts?: { deferPostIngest?: boolean }): Promise<CsvHotFolderScanResult> {
    if (this.hotFolderScanPromise) return this.hotFolderScanPromise;
    return this.runExclusive("sync_orders", "正在扫描热文件夹表格并入库...", (token) => this.executeHotFolderScanWithLock(token, opts));
  }

  private makeRiskPausedExportResult(reportKind: DoudianExportReportKind): DoudianExportTriggerResult {
    return {
      ok: false, reportKind, status: "needs_human_verify", verifyType: this.riskPaused!.kind,
      ...(this.riskPaused!.exportPageUrl ? { exportPageUrl: this.riskPaused!.exportPageUrl } : {}),
      reason: `工作站处于风控熔断暂停态（${this.riskPaused!.reason}），已跳过抖店 ${reportKind} 导出`,
    };
  }

  async triggerExportAndIngest(reportKind: DoudianExportReportKind, lookbackDays?: number): Promise<DoudianExportTriggerResult> {
    if (this.riskPaused) return this.makeRiskPausedExportResult(reportKind);
    const resumeTaskId = this.getValidPendingExportTaskId(reportKind);
    return this.runExclusive("sync_orders", `正在触发抖店 ${reportKind} 导出并入库...`, (token) =>
      this.runExportAndIngestInternal(token, reportKind, lookbackDays, resumeTaskId ? { resumeTaskId } : undefined),
    );
  }

  private getValidPendingExportTaskId(reportKind: DoudianExportReportKind, nowMs = this.nowFn()): string | undefined {
    const tid = this.pendingExportTasks[reportKind]?.trim();
    if (!tid) return undefined;
    const meta = this.pendingExportTaskMeta[reportKind];
    if (meta && meta.taskId === tid && isPosNum(meta.createdAt) && nowMs - meta.createdAt > PENDING_EXPORT_TASK_TTL_MS) {
      this.setPendingExportTask(reportKind, undefined);
      this.log("warn", `抖店 ${reportKind} 待续拉导出任务（${tid}）已超过 30 分钟有效期，自动清理并重新触发`);
      return undefined;
    }
    return tid;
  }

  private setPendingExportTask(reportKind: DoudianExportReportKind, taskId?: string): void {
    const clean = taskId?.trim();
    const prev = this.pendingExportTasks[reportKind];
    if (clean) {
      const existingMeta = this.pendingExportTaskMeta[reportKind];
      const createdAt = existingMeta && existingMeta.taskId === clean && isPosNum(existingMeta.createdAt) ? existingMeta.createdAt : this.nowFn();
      if (prev === clean && existingMeta?.taskId === clean) return;
      this.pendingExportTasks = { ...this.pendingExportTasks, [reportKind]: clean };
      this.pendingExportTaskMeta = { ...this.pendingExportTaskMeta, [reportKind]: { taskId: clean, createdAt } };
    } else {
      if (prev === undefined && this.pendingExportTaskMeta[reportKind] === undefined) return;
      const next = { ...this.pendingExportTasks };
      delete next[reportKind];
      this.pendingExportTasks = next;
      const nextMeta = { ...this.pendingExportTaskMeta };
      delete nextMeta[reportKind];
      this.pendingExportTaskMeta = nextMeta;
    }
    this.opts.onPendingExportTasksPersist?.({ ...this.pendingExportTasks });
    this.opts.onPendingExportTaskMetaPersist?.({ ...this.pendingExportTaskMeta });
  }

  private async runExportAndIngestInternal(
    token: BrowserLockToken,
    reportKind: DoudianExportReportKind,
    lookbackDays?: number,
    opts?: { skipHotFolderScan?: boolean; resumeTaskId?: string },
  ): Promise<DoudianExportTriggerResult> {
    if (this.riskPaused) return this.makeRiskPausedExportResult(reportKind);
    const resumeTaskId = opts?.resumeTaskId?.trim() || undefined;
    const nowMs = this.nowFn(), cooldownUntil = this.exportCooldownUntil[reportKind] ?? 0;
    if (!resumeTaskId && cooldownUntil > nowMs) {
      return { ok: false, reportKind, status: "cooldown", reason: `抖店 ${reportKind} 导出处于冷却期内，请 ${Math.max(1, Math.ceil((cooldownUntil - nowMs) / 1000))} 秒后再试` };
    }
    const { startSec, endSec } = computeExportWindowSec(nowMs, lookbackDays);
    const saveDir = (this.config.csvHotFolderDir ?? this.opts.defaultHotFolderDir ?? ".local-dev/csv-hotfolder").trim();
    const res = await this.opts.egoDriver.triggerExportReport({
      reportKind, startSec, endSec, saveDir, ...(resumeTaskId ? { resumeTaskId } : {}), lockToken: token,
    });
    const cooldownMs = res.status !== "failed" && (reportKind === "orders" || reportKind === "aftersales") ? 5 * 60_000 : 3 * 60_000;
    if (res.status === "downloaded" || res.status === "queued" || res.status === "cooldown" || res.status === "failed") {
      this.exportCooldownUntil = { ...this.exportCooldownUntil, [reportKind]: this.nowFn() + cooldownMs };
      this.opts.onExportCooldownsPersist?.({ ...this.exportCooldownUntil });
    }
    if (res.status === "queued" && res.taskId?.trim()) {
      this.setPendingExportTask(reportKind, res.taskId.trim());
    } else if (res.status === "downloaded" || res.status === "failed") {
      this.setPendingExportTask(reportKind, undefined);
    }
    if (res.status === "needs_human_verify") {
      if (res.verifyType === "password_zip" || res.verifyType === "not_allowed") {
        this.setPendingExportTask(reportKind, undefined);
      }
      const kind: "captcha" | "auth_expired" = res.verifyType === "auth_expired" ? "auth_expired" : "captcha";
      this.tripRisk(kind, res.reason || "请在抖店导出中心完成安全验证后恢复自动巡航", {
        title: `抖店导出（${reportKind}）触发人工验证`, pauseReason: res.reason || `抖店导出（${reportKind}）需要人工验证`,
        pauseOpts: {
          ...(res.verifyType ? { verifyType: res.verifyType } : {}),
          triggerSource: "export_center",
          ...(kind !== "auth_expired" ? { manualOnly: true } : {}),
          ...(res.exportPageUrl ? { exportPageUrl: res.exportPageUrl } : {}),
        },
      });
      return res;
    }
    if (res.status === "downloaded") {
      this.log("ok", `抖店导出文件已下载（${reportKind}）：${res.fileName ?? res.savedPath ?? ""}`);
      if (!opts?.skipHotFolderScan) {
        try { await this.executeHotFolderScanWithLock(token); } catch (err) {
          if (classifyRiskOrAuthError(err)) throw err;
          const detail = `导出后自动扫描热文件夹异常：${errMsg(err)}`;
          this.log("error", detail);
          this.pushException({ kind: "system_error", severity: "critical", title: "导出后热文件夹扫描异常", detail });
          this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", detail, "critical");
        }
      }
    } else if (res.status === "queued") { this.log("info", `抖店导出任务已排队（${reportKind} · taskId=${res.taskId ?? "-"}），等待生成完成后入库`); this.emit(); }
    else { this.log("warn", `抖店导出未完成（${reportKind} · ${res.status}）：${res.reason ?? "未知原因"}`); this.emit(); }
    return res;
  }

  private async resumePendingExportsAndScan(): Promise<void> {
    const nowMs = this.nowFn();
    const entries = (["orders", "aftersales", "parcels", "shipping_bills"] as const)
      .map((kind) => [kind, this.getValidPendingExportTaskId(kind, nowMs)] as const)
      .filter((pair): pair is [DoudianExportReportKind, string] => Boolean(pair[1]?.trim()));
    if (entries.length === 0) {
      const scan = await this.scanCsvHotFolder();
      if (scan.errors.length > 0) {
        const errText = `热文件夹 CSV 解析或入库失败：${scan.errors.slice(0, 3).join("；")}`;
        this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", "hotfolder_scan");
        throw new Error(errText);
      }
      return;
    }
    await this.runExclusive("sync_orders", "收到导出就绪推送，正在续拉导出文件并入库...", async (token) => {
      const resumeErrors: string[] = [];
      for (const [kind, taskId] of entries) {
        if (this.riskPaused || this.isAborting()) break;
        try {
          const r = await this.runExportAndIngestInternal(token, kind, undefined, { skipHotFolderScan: true, resumeTaskId: taskId });
          if (r.status === "failed") {
            resumeErrors.push(`抖店 ${kind} 续拉导出失败：${r.reason ?? "未知原因"}`);
          }
        } catch (err) {
          const rk = classifyRiskOrAuthError(err);
          if (rk) throw err;
          resumeErrors.push(`抖店 ${kind} 续拉导出异常：${errMsg(err)}`);
        }
      }
      const scanErrors: string[] = [];
      if (!this.riskPaused && !this.isAborting()) {
        const scan = await this.executeHotFolderScanWithLock(token, { deferPostIngest: true });
        await this.handleCsvHotFolderPostIngest(token, scan);
        if (scan.errors.length > 0) {
          scanErrors.push(`导出后热文件夹扫描入库失败：${scan.errors.slice(0, 3).join("；")}`);
        }
      }
      const allErrors = [...resumeErrors, ...scanErrors];
      if (allErrors.length > 0) {
        const errText = allErrors.join("；");
        this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", entries.map(([k]) => k).sort().join(","));
        throw new Error(errText);
      }
    });
  }

  async pollFrontierPush(): Promise<{ installed: boolean; wsReadyState: number | null; events: FrontierPushEvent[]; triggeredAction?: string; triggeredActions?: string[] }> {
    if (
      this.isRunning() ||
      this.riskPaused ||
      this.riskProbeInFlight ||
      Boolean(this.browserRecoveryPromise) ||
      this.browserSession.isLocked() ||
      this.frontierPollInFlight
    ) {
      return { installed: this.frontierStatus.installed, wsReadyState: this.frontierStatus.wsReadyState, events: [] };
    }
    this.frontierPollInFlight = true;
    try {
      let drained!: Awaited<ReturnType<DoudianEgoCdpDriver["drainFrontierEvents"]>>;
      const pollWork = this.browserSession
        .runExclusive("frontier_poll", async (_token) => {
          drained = await this.opts.egoDriver.drainFrontierEvents();
        })
        .finally(() => {
          if (this.frontierPollPromise === pollWork) this.frontierPollPromise = undefined;
        });
      this.frontierPollPromise = pollWork;
      await pollWork;
      if ((drained as { authRedirected?: boolean }).authRedirected) {
        this.frontierStatus = { ...this.frontierStatus, installed: false, wsReadyState: null };
        this.tripRisk("auth_expired", "AUTH_EXPIRED: Frontier 轮询检测到抖店页面跳转登录页");
        return { installed: false, wsReadyState: null, events: [] };
      }
      const prevInstalled = this.frontierStatus.installed, prevReady = this.frontierStatus.wsReadyState;
      const existingIds = new Set(this.frontierStatus.recentEvents.map((e) => e.id));
      const newlyAdded = drained.events.filter((ev) => !existingIds.has(ev.id) && (existingIds.add(ev.id), true));
      const lastEventAt = newlyAdded.length > 0 ? newlyAdded[newlyAdded.length - 1]!.ts || this.nowFn() : this.frontierStatus.lastEventAt;
      this.frontierStatus = {
        installed: drained.installed, wsReadyState: drained.wsReadyState, ...(lastEventAt ? { lastEventAt } : {}),
        recentEvents: [...newlyAdded.slice().reverse(), ...this.frontierStatus.recentEvents].slice(0, 30),
      };
      const triggeredActions: string[] = [];
      if (!this.riskPaused && !this.manualStopped && this.config.enableFrontierPush !== false && newlyAdded.length > 0) {
        const hasExportReady = newlyAdded.some((e) => e.kind === "export_ready");
        const nowMs = this.nowFn(), aftersaleEv = newlyAdded.find((e) => e.kind === "aftersale_alert");
        const orderEv = newlyAdded.find((e) => e.kind === "new_order" || e.kind === "urgent_ship");
        const shouldWakeAftersale = Boolean(aftersaleEv && (this.lastFrontierAftersaleWakeAt === 0 || nowMs - this.lastFrontierAftersaleWakeAt >= 60_000));
        const shouldWakeOrder = Boolean(!shouldWakeAftersale && orderEv && (this.lastFrontierCruiseWakeAt === 0 || nowMs - this.lastFrontierCruiseWakeAt >= 30_000));
        if (this.isRunning()) {
          if (hasExportReady) this.pendingFrontierExportWake = true;
          if (shouldWakeAftersale) this.pendingFrontierAftersaleWake = true;
          else if (shouldWakeOrder) this.pendingFrontierOrderWake = true;
        } else {
          let exportWakePromise: Promise<unknown> | null = null;
          if (hasExportReady) {
            triggeredActions.push("scan_csv_hotfolder");
            const hasPendingTasks = (["orders", "aftersales", "parcels", "shipping_bills"] as const).some((k) => Boolean(this.getValidPendingExportTaskId(k, nowMs)));
            this.log("info", hasPendingTasks
              ? "收到抖店 Frontier 导出就绪推送，自动续拉待完成导出任务并扫描热文件夹"
              : "收到抖店 Frontier 导出就绪推送，自动触发热文件夹扫描");
            exportWakePromise = (hasPendingTasks ? this.resumePendingExportsAndScan() : this.scanCsvHotFolder()).catch((err) => {
              this.log("warn", `Frontier 导出就绪触发扫描异常：${errMsg(err)}`);
            });
          }
          if (shouldWakeAftersale || shouldWakeOrder) {
            const runPullWake = () => {
              if (this.disposed || this.riskPaused || this.manualStopped) return;
              if (this.isRunning()) {
                if (shouldWakeAftersale) this.pendingFrontierAftersaleWake = true;
                else this.pendingFrontierOrderWake = true;
                return;
              }
              const wakeAt = this.nowFn();
              if (shouldWakeAftersale) {
                this.lastFrontierAftersaleWakeAt = wakeAt;
                this.log("info", `收到抖店 Frontier 售后高优推送（${aftersaleEv!.summary}），立即唤醒抓单拦退`);
              } else {
                this.lastFrontierCruiseWakeAt = wakeAt;
                this.log("info", `收到抖店 Frontier 实时推送（${orderEv!.summary}），自动唤醒抓单拦退`);
              }
              void this.runOrdersAndStockCruise({ pullOnly: true }).catch((err) => {
                this.log("warn", `Frontier 实时推送唤醒抓单异常：${errMsg(err)}`);
              });
            };
            if (exportWakePromise) {
              if (shouldWakeAftersale || this.config.syncMode !== "scheduled_csv") {
                triggeredActions.push("sync_orders");
                void exportWakePromise.finally(() => { runPullWake(); });
              }
            } else {
              triggeredActions.push("sync_orders");
              runPullWake();
            }
          }
        }
      }
      if (newlyAdded.length > 0 || prevInstalled !== drained.installed || prevReady !== drained.wsReadyState) this.emit();
      return {
        installed: drained.installed, wsReadyState: drained.wsReadyState, events: drained.events,
        ...(triggeredActions.length > 0 ? { triggeredAction: triggeredActions.join("+"), triggeredActions } : {}),
      };
    } catch (err) {
      this.frontierStatus = { ...this.frontierStatus, installed: false, wsReadyState: null };
      const msg = errMsg(err);
      const rk = classifyRiskOrAuthError(err);
      if (rk) {
        this.tripRisk(rk.kind, msg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
      } else if (isBrowserDisconnectError(err)) {
        this.log("warn", `Frontier 实时推送轮询失联：${msg}`);
        this.recordBrowserFailure();
      } else if (classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") {
        this.log("warn", `Frontier 实时推送轮询异常：${msg}`);
      }
      this.emit();
      return { installed: false, wsReadyState: null, events: [] };
    } finally { this.frontierPollInFlight = false; }
  }

  async syncCloudSettings(syncedAtMs = this.nowFn()): Promise<CloudWorkstationSettings | null> {
    if (!this.cloud) return null;
    let snap: CloudWorkstationSettings;
    try { snap = await this.cloud.invoke<CloudWorkstationSettings>("admin.getSettingsSnapshot", {}); }
    catch (err) { if (isNotFoundErr(err)) return null; throw err; }
    if (!snap || typeof snap !== "object") return null;
    this.cloudSettings = snap;
    this.lastCloudSettingsSyncedAt = syncedAtMs;
    this.opts.onCloudSettingsPersist?.(sanitizeCloudSettings(snap));
    const cloudDriver = snap.doudian?.driver;
    if ((cloudDriver === "ego_cdp" || cloudDriver === "doudian_openapi") && cloudDriver !== this.config.channelDriver) {
      try {
        this.opts.adapter.setActiveDriver(cloudDriver);
        this.config.channelDriver = cloudDriver;
        this.opts.onConfigPersist?.(this.getConfig());
        this.log("info", `已按云端系统设置切换渠道驱动至 ${cloudDriver}`);
      } catch (err) {
        this.log("warn", cloudDriver === "doudian_openapi"
          ? "云端已切至 doudian_openapi，但本机尚未配置抖店开放平台凭证，继续使用 ego_cdp"
          : `同步云端渠道驱动 ${cloudDriver} 失败：${errMsg(err)}`);
      }
    }
    this.emit();
    return snap;
  }

  private restartScheduleIfNeeded(skipImmediateHeartbeat = false): void {
    this.clearTimers(); if (this.disposed) return;
    if (this.cloud && this.hasCloudCredentials()) { const hb = setInterval(() => { if (!this.disposed) void this.sendCloudHeartbeat().catch(() => {}); }, CLOUD_HEARTBEAT_INTERVAL_MS); hb.unref(); this.heartbeatTimer = hb; }
    if (!this.config.autopilotEnabled) return;
    const mkTimer = (fn: () => Promise<unknown>, ms: number) => { const t = setInterval(() => { if (!this.disposed && !this.isRunning() && !this.riskPaused) void fn().catch(() => {}); }, ms); t.unref(); return t; };
    this.timer = mkTimer(() => this.runOrdersAndStockCruise(), Math.max(5, Math.min(120, this.config.syncIntervalMin)) * 60_000);
    this.dailyClockTimer = mkTimer(() => this.tickDailySchedule(this.nowFn(), { requireInitialCruise: true }), 60_000);
    if (this.config.enableFrontierPush !== false) this.frontierTimer = mkTimer(() => this.pollFrontierPush(), 15_000);
    if (!skipImmediateHeartbeat) void this.sendCloudHeartbeat().catch(() => {});
    this.scheduleNextRiskRecoveryProbe();
  }

  private hydrateDailySlotFailures(raw?: Partial<Record<DailyScheduleSlot, PersistedDailySlotFailure>>): void {
    this.dailySlotFailures = {}; if (!raw) return;
    for (const slot of ["reconcile", "morning_dispatch", "dispatch"] as const) {
      const st = raw[slot]; const dateKey = typeof st?.dateKey === "string" ? st.dateKey.trim() : "";
      if (st && dateKey && isPosNum(st.failures) && isPosNum(st.nextRetryAt)) {
        const failures = Math.floor(st.failures);
        this.dailySlotFailures[slot] = { dateKey, failures, nextRetryAt: Math.floor(st.nextRetryAt), exhaustedLogged: failures >= MAX_DAILY_SLOT_FAILURES };
      }
    }
  }

  private serializeDailySlotFailures(): Partial<Record<DailyScheduleSlot, PersistedDailySlotFailure>> | undefined {
    const out: Partial<Record<DailyScheduleSlot, PersistedDailySlotFailure>> = {};
    for (const slot of ["reconcile", "morning_dispatch", "dispatch"] as const) {
      const st = this.dailySlotFailures[slot];
      if (st && st.dateKey && isPosNum(st.failures) && isPosNum(st.nextRetryAt)) {
        out[slot] = { dateKey: st.dateKey, failures: st.failures, nextRetryAt: st.nextRetryAt };
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private canRunDailySlot(slot: DailyScheduleSlot, dateKey: string, nowMs: number): boolean {
    const st = this.dailySlotFailures[slot];
    if (!st || st.dateKey !== dateKey) {
      if (st) {
        delete this.dailySlotFailures[slot];
        this.persistDailySlotFailures();
      }
      return true;
    }
    return st.failures < MAX_DAILY_SLOT_FAILURES && nowMs >= st.nextRetryAt;
  }

  private recordDailySlotFailure(slot: DailyScheduleSlot, dateKey: string, nowMs: number): void {
    const prev = this.dailySlotFailures[slot], sameDay = prev && prev.dateKey === dateKey;
    const failures = (sameDay ? prev.failures : 0) + 1;
    const delayMs = DAILY_RETRY_BACKOFF_MS[Math.min(failures - 1, DAILY_RETRY_BACKOFF_MS.length - 1)] ?? 30 * 60_000;
    const next: DailySlotFailureState = { dateKey, failures, nextRetryAt: nowMs + delayMs, exhaustedLogged: sameDay ? Boolean(prev.exhaustedLogged) : false };
    if (failures >= MAX_DAILY_SLOT_FAILURES && !next.exhaustedLogged) {
      next.exhaustedLogged = true;
      const slotLabel = slot === "reconcile" ? "每日对账" : slot === "morning_dispatch" ? "上午定时发件" : "定时发件";
      this.pushException({
        kind: "daily_slot_exhausted",
        severity: "critical",
        title: `${dateKey} ${slotLabel}连续失败 ${failures} 次，当日已停跑`,
        detail: `今日 ${slotLabel}（${slot}）已连续失败 ${failures} 次并达到上限，当日不再自动重试，请排查异常后在总控台手动执行。`,
        sourcePhase: slot === "reconcile" ? "reconciling" : "dispatching",
      });
      this.notifyHumanAlert("daily_slot_exhausted", `无限天真 · ${slotLabel}当日已停跑`, `${dateKey} ${slotLabel}连续失败 ${failures} 次，当日不再自动重试，请人工介入排查`, "critical", `${slot}:${dateKey}`);
      this.log("warn", `今日定时任务（${slot}）已连续失败 ${failures} 次，当日不再自动重试，请排查后手动执行`);
      this.emit();
    }
    this.dailySlotFailures[slot] = next;
    this.persistDailySlotFailures();
  }

  private announceDispatchReady(slotLabel: string, nowMs: number, mode: "confirm_once" | "assist_fill" = "confirm_once"): void {
    const dateKey = formatCstYmd(nowMs);
    const isAssist = mode === "assist_fill";
    this.pushException({
      kind: "dispatch_ready",
      severity: "warn",
      title: isAssist ? `${dateKey} ${slotLabel} 辅助预填已就绪，等你确认` : `${dateKey} ${slotLabel} 发件已就绪，等你确认`,
      detail: isAssist
        ? "当前是「辅助预填」档位，系统已预填但不会自动提交。请人工核对后提交，或在总控台切换为全自动补发。"
        : "当前是「确认后发」档位，系统不会自己提交。点「确认发出」后会逐位发完并回传运单。",
    });
    this.notifyHumanAlert("dispatch_ready", isAssist ? "无限天真 · 辅助预填已完成，等你确认" : "无限天真 · 发件已就绪，等你确认", isAssist ? "已完成抖店在线寄件预填，请核对后提交或切换全自动发出" : "打开总控台点「确认发出」开始今天的发件", "warn", `${slotLabel}:${dateKey}`);
    this.log("info", `${dateKey} ${slotLabel} 定时发件已就绪（${isAssist ? "辅助预填" : "确认后发"}档位，等待运营确认发出）`);
    this.emit();
  }

  private persistDailySchedule(): void {
    this.opts.onDailySchedulePersist?.({
      ...(this.dailySuccessDateKeys.reconcile ? { lastReconcileDateKey: this.dailySuccessDateKeys.reconcile } : {}),
      ...(this.dailySuccessDateKeys.morning_dispatch ? { lastMorningDispatchDateKey: this.dailySuccessDateKeys.morning_dispatch } : {}),
      ...(this.dailySuccessDateKeys.dispatch ? { lastDispatchDateKey: this.dailySuccessDateKeys.dispatch } : {}),
    });
  }

  private persistDailySlotFailures(): void {
    const slotFailures = this.serializeDailySlotFailures();
    this.opts.onDailySlotFailuresPersist?.(slotFailures ? structuredClone(slotFailures) : {});
  }

  private emitRelayExhausted(kindLabel: "跨夜补发" | "加急接力", dateKey: string, count: number): void {
    this.pushException({
      kind: "daily_slot_exhausted",
      severity: "critical",
      title: `${dateKey} ${kindLabel}连续失败 ${count} 次，当日已停跑`,
      detail: `今日 ${kindLabel} 已连续失败 ${count} 次并达到上限，当日不再自动重试，请排查异常后在总控台手动发件。`,
      sourcePhase: "dispatching",
    });
    this.notifyHumanAlert("daily_slot_exhausted", `无限天真 · ${kindLabel}当日已停跑`, `${dateKey} ${kindLabel}连续失败 ${count} 次，当日不再自动重试，请人工介入排查`, "critical", `${kindLabel}:${dateKey}`);
    this.log("warn", `今日${kindLabel}已连续失败 ${count} 次，当日不再自动重试，请排查后手动执行`);
    this.emit();
  }

  async tickDailySchedule(nowMs = this.nowFn(), opts?: { requireInitialCruise?: boolean }): Promise<{ triggered: "reconcile" | "dispatch" | "none" }> {
    if (this.disposed || !this.config.autopilotEnabled || this.isRunning() || this.riskPaused) return { triggered: "none" };
    if (opts?.requireInitialCruise && !this.initialCruiseCompleted && this.cloud) { await this.runOrdersAndStockCruise({ pullOnly: true }); if (this.disposed || this.riskPaused || this.manualStopped) return { triggered: "none" }; }
    const filteredEx = filterActiveExceptionsAfterMaintenance(this.exceptions, nowMs);
    if (filteredEx.length !== this.exceptions.length) { this.exceptions = filteredEx; this.emit(); }
    let cloudSyncErr: unknown;
    if (
      this.cloud &&
      (!this.cloudSettings || this.lastCloudSettingsSyncedAt === 0 || nowMs - this.lastCloudSettingsSyncedAt >= CLOUD_SETTINGS_REFRESH_MS)
    ) {
      try {
        await this.syncCloudSettings(nowMs);
      } catch (err) {
        cloudSyncErr = err;
        const rk = classifyRiskOrAuthError(err);
        if (rk?.kind === "auth_expired" && rk.source === "cloud") {
          this.tripRisk("auth_expired", errMsg(err), {
            title: "运营后台登录已过期，自动任务已暂停",
            pauseOpts: { source: "cloud" },
            skipPauseIfAlreadyPaused: true,
          });
          return { triggered: "none" };
        }
        const syncFailMsg = `定时排班拉取云端排产配置失败（${this.cloudSettings ? "将沿用本地缓存策略" : "无本地缓存策略"}）：${errMsg(err)}`;
        this.log("warn", syncFailMsg);
        this.pushException({ kind: "system_error", severity: this.cloudSettings ? "warn" : "critical", title: "定时排班拉取云端配置失败", detail: syncFailMsg });
        this.notifyHumanAlert("daily_cloud_sync_failed", "无限天真 · 定时排班云端配置拉取失败", syncFailMsg, this.cloudSettings ? "warn" : "critical");
      }
    }
    if (this.disposed || !this.config.autopilotEnabled || this.isRunning() || this.riskPaused) return { triggered: "none" };
    const dateKey = formatCstYmd(nowMs), hm = formatCstHm(nowMs);
    const reconcileTime = this.config.reconcileTimeCst ?? "09:30", morningTime = this.config.morningDispatchTimeCst ?? "10:30", dispatchTime = this.config.dispatchTimeCst ?? "15:30";
    const shipPolicy = this.cloudSettings?.doudian?.shipPolicy ?? (cloudSyncErr !== undefined ? undefined : "manual");
    const mode = this.config.autopilotMode;
    const isConfirmOnce = mode === "confirm_once";
    const isAssistFill = mode === "assist_fill";
    const slots: Array<{ slot: DailyScheduleSlot; result: "reconcile" | "dispatch"; enabled: boolean; slotTime: string; run: () => Promise<unknown> }> = [
      { slot: "morning_dispatch", result: "dispatch", enabled: shipPolicy === "dual" && hm >= morningTime && hm < dispatchTime, slotTime: morningTime, run: isConfirmOnce ? () => { this.announceDispatchReady(morningTime, nowMs, "confirm_once"); return Promise.resolve(); } : () => this.executeDispatchWave() },
      { slot: "dispatch", result: "dispatch", enabled: Boolean(shipPolicy) && shipPolicy !== "manual" && hm >= dispatchTime, slotTime: dispatchTime, run: isConfirmOnce ? () => { this.announceDispatchReady(dispatchTime, nowMs, "confirm_once"); return Promise.resolve(); } : () => this.executeDispatchWave() },
      { slot: "reconcile", result: "reconcile", enabled: this.config.autoReconcileDaily !== false && hm >= reconcileTime, slotTime: reconcileTime, run: () => this.reconcileParcelsAndBills() },
    ];
    for (const s of slots) {
      const alreadyDone = this.dailySuccessDateKeys[s.slot] === dateKey;
      const alreadyAnnounced = s.slot !== "reconcile" && (isConfirmOnce || isAssistFill) && this.dailyAnnouncedDateKeys[s.slot] === dateKey;
      if (!s.enabled || alreadyDone || alreadyAnnounced || !this.canRunDailySlot(s.slot, dateKey, nowMs)) continue;
      try {
        const out = await s.run();
        if (s.slot === "reconcile") {
          const rRes = out as ParcelsReconcileResult | undefined;
          const casConflicts = Number(rRes?.billCasConflictCount ?? 0) + Number(rRes?.parcelCasConflictCount ?? 0);
          if (casConflicts > 0 || this.lastRunAborted || this.abortRequested || this.manualStopped || this.riskPaused) {
            if (casConflicts > 0) {
              this.pushException({
                kind: "system_error",
                severity: "warn",
                title: `${dateKey} 运费账单对账存在 ${casConflicts} 笔并发冲突`,
                detail: `今日运费账单对账有 ${casConflicts} 笔 CAS 冲突，未标记当日完成，系统将自动退避重试。`,
                sourcePhase: "reconciling",
              });
              this.notifyHumanAlert("reconcile_cas_conflict", "无限天真 · 运费账单对账并发冲突", `${dateKey} 运费账单对账存在 ${casConflicts} 笔 CAS 冲突，未标记当日完成，将自动退避重试`, "warn", dateKey);
              this.emit();
            }
            if (!this.riskPaused) this.recordDailySlotFailure(s.slot, dateKey, nowMs);
            return { triggered: s.result };
          }
        }
        if (s.slot !== "reconcile") {
          if (isConfirmOnce) {
            if (this.dailySlotFailures[s.slot]) {
              delete this.dailySlotFailures[s.slot];
              this.persistDailySlotFailures();
            }
            this.dailyAnnouncedDateKeys[s.slot] = dateKey;
            return { triggered: s.result };
          }
          const dRes = out as DispatchWaveResult | undefined;
          if (isAssistFill) {
            const isCleanPrefill =
              Boolean(dRes) &&
              !dRes!.haltedEarly &&
              !this.lastRunAborted &&
              !this.abortRequested &&
              !this.manualStopped &&
              !this.riskPaused;
            if (!isCleanPrefill) {
              if (!this.riskPaused) this.recordDailySlotFailure(s.slot, dateKey, nowMs);
              return { triggered: s.result };
            }
            if (this.dailySlotFailures[s.slot]) {
              delete this.dailySlotFailures[s.slot];
              this.persistDailySlotFailures();
            }
            this.dailyAnnouncedDateKeys[s.slot] = dateKey;
            this.announceDispatchReady(s.slotTime, nowMs, "assist_fill");
            return { triggered: s.result };
          }
          const isCleanDispatch = Boolean(dRes) && !dRes!.haltedEarly && !(dRes!.unresolvedWaybillOrderIds?.length) && !dRes!.awaitingConfirmWeaverId && !(dRes!.awaitingConfirmWeaverIds?.length) && !(dRes!.details?.some((d) => d.outcome === "awaiting_confirm")) && !this.lastRunAborted && !this.abortRequested && !this.manualStopped && !this.riskPaused;
          if (!isCleanDispatch) {
            if (!this.riskPaused) this.recordDailySlotFailure(s.slot, dateKey, nowMs);
            return { triggered: s.result };
          }
        }
        const hadSlotFailure = Boolean(this.dailySlotFailures[s.slot]);
        delete this.dailySlotFailures[s.slot];
        if (hadSlotFailure) this.persistDailySlotFailures();
        const needPersist = this.dailySuccessDateKeys[s.slot] !== dateKey;
        this.dailySuccessDateKeys[s.slot] = dateKey;
        if (needPersist) this.persistDailySchedule();
        return { triggered: s.result };
      } catch (err) {
        if (!this.riskPaused && classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") {
          this.recordDailySlotFailure(s.slot, dateKey, nowMs);
        }
        throw err;
      }
    }
    if (cloudSyncErr !== undefined && !this.cloudSettings) {
      const failedSlot: DailyScheduleSlot | null = hm >= dispatchTime ? "dispatch" : hm >= morningTime ? "morning_dispatch" : null;
      if (failedSlot && this.dailySuccessDateKeys[failedSlot] !== dateKey && this.canRunDailySlot(failedSlot, dateKey, nowMs)) {
        this.log("warn", `发件钟点拉取云端排产配置失败且无本地缓存，计入 ${failedSlot} 槽位失败重试：${errMsg(cloudSyncErr)}`);
        this.recordDailySlotFailure(failedSlot, dateKey, nowMs);
      }
    }
    if (shipPolicy && shipPolicy !== "manual" && this.cloud && !this.disposed && !this.isRunning() && !this.riskPaused) {
      const yesterdayDateKey = formatCstYmd(nowMs - 24 * 3600_000);
      const hasWalLock =
        Boolean(this.opts.egoDriver?.hasPendingDispatchCheckpoint?.()) ||
        this.exceptions.some((e) => e.kind === "dispatch_wal_stuck");
      const { shouldCheckMissedCatchup, shouldCheckUrgentRelay } = evaluateDailyRelayPlan({
        nowMs, dateKey, yesterdayDateKey, hm, dispatchTime, hasWalLock, isConfirmOnce, isAssistFill,
        maxDailySlotFailures: MAX_DAILY_SLOT_FAILURES, urgentRelayIntervalMs: URGENT_RELAY_CHECK_INTERVAL_MS,
        lastUrgentRelayCheckAt: this.lastUrgentRelayCheckAt, dailySuccessDateKeys: this.dailySuccessDateKeys,
        dailyAnnouncedDateKeys: this.dailyAnnouncedDateKeys, dispatchSlotFailures: this.dailySlotFailures.dispatch,
        missedCatchupFailures: this.missedDispatchCatchupFailures, missedCatchupNextRetryAt: this.missedDispatchCatchupNextRetryAt,
        lastMissedAnnouncedDateKey: this.lastMissedDispatchAnnouncedDateKey, lastMissedCatchupDateKey: this.lastMissedDispatchCatchupDateKey,
        urgentRelayFailures: this.urgentRelayFailures,
      });
      if (shouldCheckMissedCatchup || shouldCheckUrgentRelay) {
        let fetchedGroups: DoudianDispatchGroupItem[] = [];
        let queueFetchOk = false;
        try {
          const qRes = await this.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>("admin.listDoudianDispatchQueue", {
            ...(this.config.doudianShopId ? { doudianShopId: this.config.doudianShopId } : {}),
            onlyEligibleNow: true,
          });
          fetchedGroups = Array.isArray(qRes?.groups) ? qRes.groups : [];
          queueFetchOk = true;
        } catch (err) {
          const rk = classifyRiskOrAuthError(err);
          if (rk?.kind === "auth_expired" && rk.source === "cloud") {
            this.tripRisk("auth_expired", errMsg(err), {
              title: "运营后台登录已过期，自动任务已暂停",
              pauseOpts: { source: "cloud" },
              skipPauseIfAlreadyPaused: true,
            });
            return { triggered: "none" };
          }
          const qErrDetail = `定时排班拉取待发队列失败（跨夜补发与加急接力暂跳过）：${errMsg(err)}`;
          this.log("warn", qErrDetail);
          this.pushException({ kind: "system_error", severity: "warn", title: "定时排班拉取待发队列失败", detail: qErrDetail });
          this.notifyHumanAlert("daily_dispatch_queue_failed", "无限天真 · 待发队列拉取失败", qErrDetail, "warn");
          this.emit();
          fetchedGroups = [];
        }
        if (shouldCheckMissedCatchup && queueFetchOk) {
          const readyGroups = fetchedGroups.filter((g) => !g.blockedReason);
          if (readyGroups.length === 0) {
            this.missedDispatchCatchupNextRetryAt = nowMs + 10 * 60_000;
          } else {
            const todayStartMs = Date.parse(`${dateKey}T00:00:00+08:00`);
            const hasOvernightPkg = readyGroups.some((g) => {
              const pkgs = g.packages ?? [];
              if (pkgs.length === 0) return true;
              return pkgs.some((p) => typeof p.dispatchEligibleAt !== "number" || p.dispatchEligibleAt < todayStartMs);
            });
            const catchupLabel = hasOvernightPkg ? "跨夜补发" : "待发波次";
            if (isConfirmOnce) {
              this.lastMissedDispatchAnnouncedDateKey = dateKey;
              this.announceDispatchReady(catchupLabel, nowMs, "confirm_once");
              return { triggered: "dispatch" };
            }
            this.log("info", hasOvernightPkg
              ? `检测到昨日（${yesterdayDateKey}）定时发件遗漏且当前有 ${readyGroups.length} 组待发分组，触发跨夜补发波次`
              : `检测到当前有 ${readyGroups.length} 组今日待发分组（早班尚未发件），触发待发波次`);
            try {
              const dRes = await this.executeDispatchWave();
              const clean =
                Boolean(dRes) &&
                !dRes.haltedEarly &&
                (isAssistFill || !(dRes.unresolvedWaybillOrderIds?.length)) &&
                !this.lastRunAborted &&
                !this.abortRequested &&
                !this.manualStopped &&
                !this.riskPaused;
              if (clean) {
                this.missedDispatchCatchupNextRetryAt = 0;
                this.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
                this.missedCatchupExhaustedDateKey = undefined;
                if (isAssistFill) {
                  this.lastMissedDispatchAnnouncedDateKey = dateKey;
                  this.announceDispatchReady(catchupLabel, nowMs, "assist_fill");
                } else {
                  this.lastMissedDispatchCatchupDateKey = dateKey;
                  if (!this.dailySuccessDateKeys.dispatch || this.dailySuccessDateKeys.dispatch < yesterdayDateKey) {
                    this.dailySuccessDateKeys.dispatch = yesterdayDateKey;
                    this.persistDailySchedule();
                  }
                }
              } else {
                const nextCount = this.missedDispatchCatchupFailures.dateKey === dateKey ? this.missedDispatchCatchupFailures.count + 1 : 1;
                this.missedDispatchCatchupFailures = { dateKey, count: nextCount };
                this.missedDispatchCatchupNextRetryAt = nowMs + 15 * 60_000;
                if (nextCount >= MAX_DAILY_SLOT_FAILURES && this.missedCatchupExhaustedDateKey !== dateKey) {
                  this.missedCatchupExhaustedDateKey = dateKey;
                  this.emitRelayExhausted("跨夜补发", dateKey, nextCount);
                }
              }
              return { triggered: "dispatch" };
            } catch (err) {
              if (!this.riskPaused && classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") {
                const nextCount = this.missedDispatchCatchupFailures.dateKey === dateKey ? this.missedDispatchCatchupFailures.count + 1 : 1;
                this.missedDispatchCatchupFailures = { dateKey, count: nextCount };
                this.missedDispatchCatchupNextRetryAt = nowMs + 15 * 60_000;
                if (nextCount >= MAX_DAILY_SLOT_FAILURES && this.missedCatchupExhaustedDateKey !== dateKey) {
                  this.missedCatchupExhaustedDateKey = dateKey;
                  this.emitRelayExhausted("跨夜补发", dateKey, nextCount);
                }
              }
              throw err;
            }
          }
        }
        if (shouldCheckUrgentRelay && queueFetchOk) {
          this.lastUrgentRelayCheckAt = nowMs;
          const urgentGroups = fetchedGroups.filter(
            (g) => isUrgentGroupEligibleNow(g, nowMs) && (isConfirmOnce || isAssistFill || this.urgentBlockedWeaverDateById.get(g.weaverId) !== dateKey),
          );
          if (urgentGroups.length > 0) {
            const urgentSig = `${dateKey}:${urgentGroups.map((g) => `${g.weaverId}:${g.unscheduledPackageCount ?? g.packageCount ?? g.packages?.length ?? 0}`).sort().join(",")}`;
            if (isConfirmOnce) {
              if (this.lastUrgentAnnouncedSignature !== urgentSig) {
                this.lastUrgentAnnouncedSignature = urgentSig;
                this.announceDispatchReady("加急接力", nowMs, "confirm_once");
                return { triggered: "dispatch" };
              }
            } else if (isAssistFill && this.lastUrgentAnnouncedSignature === urgentSig) {
              // Same urgent group set already prefilled & announced today
            } else {
              this.log("info", `检测到 ${urgentGroups.length} 组临期/京东加急接力待发分组（${hm} CST），触发加急发件波次`);
              try {
                const dRes = await this.executeDispatchWave({
                  urgentOnly: true,
                  ...(!isAssistFill ? { weaverIds: urgentGroups.map((g) => g.weaverId) } : {}),
                });
                const clean =
                  Boolean(dRes) &&
                  !dRes.haltedEarly &&
                  (isAssistFill || !(dRes.unresolvedWaybillOrderIds?.length)) &&
                  !this.lastRunAborted &&
                  !this.abortRequested &&
                  !this.manualStopped &&
                  !this.riskPaused;
                if (isAssistFill) {
                  if (clean) {
                    this.lastUrgentAnnouncedSignature = urgentSig;
                    this.announceDispatchReady("加急接力", nowMs, "assist_fill");
                  } else {
                    const nextCount = this.urgentRelayFailures.dateKey === dateKey ? this.urgentRelayFailures.count + 1 : 1;
                    this.urgentRelayFailures = { dateKey, count: nextCount, nextRetryAt: nowMs + 15 * 60_000 };
                    if (nextCount >= MAX_DAILY_SLOT_FAILURES && this.urgentRelayExhaustedDateKey !== dateKey) {
                      this.urgentRelayExhaustedDateKey = dateKey;
                      this.emitRelayExhausted("加急接力", dateKey, nextCount);
                    }
                  }
                } else {
                  for (const d of dRes?.details ?? []) {
                    if ((d.outcome === "blocked" || d.outcome === "awaiting_confirm") && d.weaverId) {
                      this.urgentBlockedWeaverDateById.set(d.weaverId, dateKey);
                    }
                  }
                  for (const wid of dRes?.awaitingConfirmWeaverIds ?? []) {
                    if (wid) this.urgentBlockedWeaverDateById.set(wid, dateKey);
                  }
                  if (!clean) {
                    const nextCount = this.urgentRelayFailures.dateKey === dateKey ? this.urgentRelayFailures.count + 1 : 1;
                    this.urgentRelayFailures = { dateKey, count: nextCount, nextRetryAt: nowMs + 15 * 60_000 };
                    if (nextCount >= MAX_DAILY_SLOT_FAILURES && this.urgentRelayExhaustedDateKey !== dateKey) {
                      this.urgentRelayExhaustedDateKey = dateKey;
                      this.emitRelayExhausted("加急接力", dateKey, nextCount);
                    }
                  } else {
                    this.urgentRelayFailures = { dateKey: "", count: 0, nextRetryAt: 0 };
                    this.urgentRelayExhaustedDateKey = undefined;
                  }
                }
                return { triggered: "dispatch" };
              } catch (err) {
                if (!this.riskPaused && classifyWorkstationFault(err).code !== "WORKSTATION_BUSY") {
                  const nextCount = this.urgentRelayFailures.dateKey === dateKey ? this.urgentRelayFailures.count + 1 : 1;
                  this.urgentRelayFailures = { dateKey, count: nextCount, nextRetryAt: nowMs + 15 * 60_000 };
                  if (nextCount >= MAX_DAILY_SLOT_FAILURES && this.urgentRelayExhaustedDateKey !== dateKey) {
                    this.urgentRelayExhaustedDateKey = dateKey;
                    this.emitRelayExhausted("加急接力", dateKey, nextCount);
                  }
                }
                throw err;
              }
            }
          }
        }
      }
    }
    return { triggered: "none" };
  }

  private log(level: WorkstationLogEntry["level"], text: string): void {
    this.recentLogs.unshift({ ts: Date.now(), level, text: redactSensitiveText(text) });
    if (this.recentLogs.length > 40) this.recentLogs.length = 40;
  }

  private pushException(item: Omit<WorkstationExceptionCard, "id" | "createdAt">): void {
    const title = redactSensitiveText(item.title), detail = redactSensitiveText(item.detail);
    const createdAt = this.nowFn();
    const existingIdx = this.exceptions.findIndex((e) => {
      if (e.kind !== item.kind || e.title !== title) return false;
      if (item.kind === "dispatch_wal_stuck") {
        const prevKey = e.checkpointKey?.trim() || "";
        const nextKey = item.checkpointKey?.trim() || "";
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
      const prev = this.exceptions[existingIdx]!;
      this.exceptions[existingIdx] = {
        ...item,
        id: prev.id,
        title,
        detail,
        createdAt,
        ...(item.orderIds ? { orderIds: [...item.orderIds] } : {}),
      };
      return;
    }
    this.exceptions.unshift({
      ...item,
      title,
      detail,
      id: `exc_${crypto.randomBytes(4).toString("hex")}`,
      createdAt,
      ...(item.orderIds ? { orderIds: [...item.orderIds] } : {}),
    });
    while (this.exceptions.length > 30) {
      let evictIdx = -1;
      for (let i = this.exceptions.length - 1; i >= 0; i--) {
        if (this.exceptions[i]!.severity !== "critical") {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx >= 0) this.exceptions.splice(evictIdx, 1);
      else this.exceptions.pop();
    }
  }

  private emit(): void { this.opts.onStateChange?.(this.getSnapshot()); }

  private flushDeferredFrontierWakes(): void {
    if (this.disposed || this.isRunning() || this.riskPaused || this.manualStopped || this.config.enableFrontierPush === false) return;
    if (!this.pendingFrontierExportWake && !this.pendingFrontierAftersaleWake && !this.pendingFrontierOrderWake) return;
    if (this.frontierDeferredTimer) return;
    this.frontierDeferredTimer = setTimeout(() => {
      this.frontierDeferredTimer = undefined;
      if (this.disposed || this.isRunning() || this.riskPaused || this.manualStopped || this.config.enableFrontierPush === false) return;
      if (this.pendingFrontierExportWake) {
        this.pendingFrontierExportWake = false;
        const hasPendingTasks = (["orders", "aftersales", "parcels", "shipping_bills"] as const).some((k) => Boolean(this.getValidPendingExportTaskId(k)));
        void (hasPendingTasks ? this.resumePendingExportsAndScan() : this.scanCsvHotFolder()).catch(() => {});
        return;
      }
      if (this.pendingFrontierAftersaleWake || this.pendingFrontierOrderWake) {
        const isAftersale = this.pendingFrontierAftersaleWake;
        this.pendingFrontierAftersaleWake = false;
        this.pendingFrontierOrderWake = false;
        const wakeAt = this.nowFn();
        if (isAftersale) this.lastFrontierAftersaleWakeAt = wakeAt;
        else this.lastFrontierCruiseWakeAt = wakeAt;
        void this.runOrdersAndStockCruise({ pullOnly: true }).catch(() => {});
      }
    }, 0);
    this.frontierDeferredTimer.unref?.();
  }

  private fireOnIdleIfReady(wasAborted = false): void {
    if (!this.isRunning() && !this.riskPaused && !this.manualStopped && !wasAborted) {
      this.opts.onIdle?.();
      this.flushDeferredFrontierWakes();
    }
  }

  private async runExclusive<T>(
    phase: WorkstationStateSnapshot["phase"],
    taskText: string,
    fn: (token: BrowserLockToken) => Promise<T>,
    opts?: { suppressOnIdleOnSuccess?: boolean },
  ): Promise<T> {
    if (this.disposed) {
      throw new Error("ABORTED: 工作站已停止");
    }
    const nonFrontierLocked = this.browserSession.isLocked() && this.browserSession.getCurrentOp() !== "frontier_poll";
    if (this.running || this.riskProbeInFlight || Boolean(this.browserRecoveryPromise) || nonFrontierLocked) {
      const busyLabel = this.browserRecoveryPromise
        ? "浏览器自动自愈恢复"
        : this.riskProbeInFlight
          ? "风控复检探测"
          : nonFrontierLocked && !this.running
            ? (this.browserSession.getCurrentOp() ?? "浏览器操作")
            : this.currentTaskText;
      throw new Error(`工作站正忙（当前阶段：${busyLabel}），请稍后再试`);
    }
    this.running = true;
    this.lastRunAborted = false;
    this.activeRunCloudEndpointUrl = this.config.cloudEndpointUrl.trim();
    this.activeRunEnvStage = this.getCloudEnvStage();
    this.phase = phase; this.currentTaskText = taskText; this.emit();
    let succeeded = false;
    let resolveDone!: () => void;
    const runMarker = new Promise<void>((resolve) => { resolveDone = resolve; });
    this.activeRunPromise = runMarker;
    try {
      if (this.frontierPollPromise) {
        await this.frontierPollPromise.catch(() => {});
      }
      const res = await this.browserSession.runExclusive(taskText, (token) => fn(token));
      this.exceptions = this.exceptions.filter(
        (e) =>
          !(
            e.kind === "system_error" &&
            e.title !== "表格热文件夹订单连续未配对售后表" &&
            (e.sourcePhase === phase || e.title === `${taskText}受阻`)
          ),
      );
      succeeded = true;
      return res;
    }
    catch (err) {
      const msg = errMsg(err);
      if (msg.startsWith("RISK_PAUSED:")) throw err;
      this.log("error", msg);
      const rk = classifyRiskOrAuthError(err);
      if (rk) {
        this.tripRisk(rk.kind, msg, {
          ...(rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : {}),
        });
      } else {
        if (!(err instanceof DispatchWalStuckError)) {
          this.pushException({ kind: "system_error", severity: "warn", title: `${taskText}受阻`, detail: msg, sourcePhase: phase });
          if (phase === "sync_orders" || phase === "sync_stock" || phase === "dispatching" || phase === "reconciling") {
            const phaseLabel =
              phase === "sync_orders" ? "抓单拦退"
                : phase === "sync_stock" ? "安全库存巡航"
                  : phase === "dispatching" ? "自动发件"
                    : "包裹与运费对账";
            this.notifyHumanAlert(
              `task_failed_${phase}`,
              `无限天真 · ${phaseLabel}执行受阻`,
              `${taskText}失败：${msg.slice(0, 120)}`,
              phase === "sync_stock" ? "critical" : "warn",
            );
          }
        }
        if (isBrowserDisconnectError(err)) this.recordBrowserFailure();
      }
      throw err;
    } finally {
      const wasAborted = this.abortRequested;
      this.lastRunAborted = wasAborted;
      this.running = false; this.abortRequested = false; this.activeRunCloudEndpointUrl = undefined; this.activeRunEnvStage = undefined;
      if (this.activeRunPromise === runMarker) this.activeRunPromise = undefined;
      resolveDone();
      this.phase = "idle"; this.currentTaskText = this.manualStopped ? "已暂停自动巡航" : "待命";
      this.emit();
      if (!(succeeded && opts?.suppressOnIdleOnSuccess)) this.fireOnIdleIfReady(wasAborted);
    }
  }

  async runReadonlySixPageSweep(): Promise<ReadonlyAuditSummary> {
    if (!this.running && !this.riskProbeInFlight) this.assertNotRiskPaused("readonly_sweep");
    return this.runExclusive("readonly_sweep", "正在旁路只读巡检抖店 6 大核心页 JSON...", async () => {
      const summary = await this.opts.egoDriver.runReadonlySixPageSweep();
      this.resetBrowserFailures();
      this.lastReadonlySweep = summary; this.lastReadonlySweepAt = Date.now();
      if (summary.authRedirectedPages.length > 0) {
        this.tripRisk("auth_expired", "请在 ego lite 中重新扫码登录抖店后台后重试。", {
          title: `抖店登录已过期（${summary.authRedirectedPages.join("、")}）`, pauseReason: `6页巡检检测到登录过期（${summary.authRedirectedPages.join("、")}）`,
        });
      }
      if (summary.captchaPages.length > 0) {
        this.tripRisk("captcha", "请人工完成验证后继续。", {
          title: `抖店触发验证（${summary.captchaPages.join("、")}）`, pauseReason: `6页巡检检测到安全验证（${summary.captchaPages.join("、")}）`, skipPauseIfAlreadyPaused: true,
        });
      }
      this.log("ok", `6页只读巡检完成：商品 ${summary.products.length}、订单 ${summary.ordersCount}、售后 ${summary.aftersalesCount}、包裹 ${summary.parcelsCount}（实揽 ${summary.pickedUpCount} / 待揽 ${summary.pickupScheduledOnlyCount}）、地址 ${summary.addressBook.normalAddressCount}/500、账单 ${summary.billsCount}`);
      return summary;
    });
  }

  async runOrdersAndStockCruise(opts?: { pullOnly?: boolean; forceFull?: boolean }): Promise<{ orders: OrdersPullResult; stock?: StockSyncResult }> {
    if (!this.running && !this.riskProbeInFlight) this.assertNotRiskPaused("sync_orders");
    const suppressFirstIdle = !opts?.pullOnly, runStartEndpoint = this.config.cloudEndpointUrl.trim();
    const orders = await this.runExclusive("sync_orders", "正在旁路抓单与实时拦退...", async (token) => {
      const startedAt = this.nowFn();
      const useScheduledCsv = this.config.syncMode === "scheduled_csv" ||
        (this.config.syncMode !== "page_json" && (Boolean(this.lastOrderPull?.overflowWarning?.overflow) || (this.lastOverflowAt > 0 && startedAt - this.lastOverflowAt < AUTO_OVERFLOW_STICKY_MS)));
      let res: OrdersPullResult;
      let csvPostIngestHandled = false;
      if (useScheduledCsv) {
        let scan = await this.executeHotFolderScanWithLock(token, { deferPostIngest: true });
        const qAlert1 = scan.quarantinedFiles?.length ? buildQuarantinedCsvAlertSpec(scan.quarantinedFiles) : null;
        if (qAlert1) { this.pushException({ kind: "system_error", severity: "critical", title: qAlert1.cardTitle, detail: qAlert1.detail }); this.notifyHumanAlert(qAlert1.alertType, qAlert1.alertTitle, qAlert1.detail, "critical", qAlert1.dedupeKey); }
        if (scan.errors.length > 0) {
          if (scan.committedRefundExternalIds.length > 0) await this.handleCsvHotFolderPostIngest(token, scan, { skipAutoCancel: true });
          const errText = `热文件夹 CSV 解析或入库失败：${scan.errors.slice(0, 3).join("；")}`;
          this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", "hotfolder_scan");
          throw new Error(errText);
        }
        let totalCommittedOrders = scan.committedOrders, totalCommittedRefunds = scan.committedRefunds;
        let anyCsvCommitted = scan.ingestedFiles.some((f) => f.kind === "orders" || f.kind === "refunds") || scan.committedOrders > 0 || scan.committedRefunds > 0;
        const mergedRefundExternalIds = new Set<string>(scan.committedRefundExternalIds);
        const mergedRefundParents: Record<string, string> = { ...(scan.committedRefundParentByExternalId ?? {}) };
        const mergedCancelPickupIds = new Set<string>(scan.cancelPickupPendingPackageIds);
        if (!(scan.ingestedFiles.some((f) => f.kind === "orders") && scan.ingestedFiles.some((f) => f.kind === "refunds")) && !this.riskPaused) {
          const validOrdResume = this.getValidPendingExportTaskId("orders");
          const ordRes = await this.runExportAndIngestInternal(token, "orders", 15, { skipHotFolderScan: true, ...(validOrdResume ? { resumeTaskId: validOrdResume } : {}) });
          if (ordRes.status === "needs_human_verify") throw new Error(`${ordRes.verifyType === "auth_expired" ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED"}: ${ordRes.reason ?? "抖店 orders 导出触发人工验证"}`);
          if (ordRes.status === "failed") { const errText = `抖店 orders 导出失败：${ordRes.reason ?? "未知原因"}`; this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单导出失败", errText, "critical", "orders"); throw new Error(errText); }
          const validAfterResume = this.getValidPendingExportTaskId("aftersales");
          const afterRes = !this.riskPaused ? await this.runExportAndIngestInternal(token, "aftersales", 30, { skipHotFolderScan: true, ...(validAfterResume ? { resumeTaskId: validAfterResume } : {}) }) : undefined;
          if (afterRes?.status === "needs_human_verify") throw new Error(`${afterRes.verifyType === "auth_expired" ? "AUTH_EXPIRED" : "CAPTCHA_REQUIRED"}: ${afterRes.reason ?? "抖店 aftersales 导出触发人工验证"}`);
          if (afterRes?.status === "failed") { const errText = `抖店 aftersales 导出失败：${afterRes.reason ?? "未知原因"}`; this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单导出失败", errText, "critical", "aftersales"); throw new Error(errText); }
          const waitingQueuedOrders = ordRes.status === "queued" && scan.deferredUnpairedOrders.length === 0 && !scan.ingestedFiles.some((f) => f.kind === "orders");
          const waitingQueuedAftersales = afterRes?.status === "queued" && !scan.ingestedFiles.some((f) => f.kind === "refunds");
          if ((ordRes.status === "downloaded" || afterRes?.status === "downloaded") && !waitingQueuedOrders && !waitingQueuedAftersales && !this.riskPaused) {
            scan = await this.executeHotFolderScanWithLock(token, { deferPostIngest: true });
            totalCommittedOrders += scan.committedOrders; totalCommittedRefunds += scan.committedRefunds;
            if (scan.ingestedFiles.some((f) => f.kind === "orders" || f.kind === "refunds") || scan.committedOrders > 0 || scan.committedRefunds > 0) anyCsvCommitted = true;
            for (const id of scan.committedRefundExternalIds) mergedRefundExternalIds.add(id);
            if (scan.committedRefundParentByExternalId) Object.assign(mergedRefundParents, scan.committedRefundParentByExternalId);
            for (const id of scan.cancelPickupPendingPackageIds) mergedCancelPickupIds.add(id);
            const qAlert2 = scan.quarantinedFiles?.length ? buildQuarantinedCsvAlertSpec(scan.quarantinedFiles) : null;
            if (qAlert2) { this.pushException({ kind: "system_error", severity: "critical", title: qAlert2.cardTitle, detail: qAlert2.detail }); this.notifyHumanAlert(qAlert2.alertType, qAlert2.alertTitle, qAlert2.detail, "critical", qAlert2.dedupeKey); }
            if (scan.errors.length > 0) {
              if (mergedRefundExternalIds.size > 0) await this.handleCsvHotFolderPostIngest(token, { ...scan, committedOrders: totalCommittedOrders, committedRefunds: totalCommittedRefunds, committedRefundExternalIds: [...mergedRefundExternalIds], ...(Object.keys(mergedRefundParents).length > 0 ? { committedRefundParentByExternalId: mergedRefundParents } : {}), cancelPickupPendingPackageIds: [...mergedCancelPickupIds] }, { skipAutoCancel: true });
              const errText = `导出后热文件夹扫描入库失败：${scan.errors.slice(0, 3).join("；")}`;
              this.notifyHumanAlert("csv_ingest_failed", "无限天真 · 表格导单入库失败", errText, "critical", "post_export_scan");
              throw new Error(errText);
            }
          }
        }
        const combinedScan: CsvHotFolderScanResult = { ...scan, committedOrders: totalCommittedOrders, committedRefunds: totalCommittedRefunds, committedRefundExternalIds: [...mergedRefundExternalIds], ...(Object.keys(mergedRefundParents).length > 0 ? { committedRefundParentByExternalId: mergedRefundParents } : {}), cancelPickupPendingPackageIds: [...mergedCancelPickupIds] };
        const { highRiskMakingRefunds, highRiskMakingRefundCards } = await this.handleCsvHotFolderPostIngest(token, combinedScan, { skipAutoCancel: true });
        csvPostIngestHandled = true;
        res = {
          driver: this.config.channelDriver, ordersCount: totalCommittedOrders, aftersalesCount: totalCommittedRefunds,
          skippedClosedAftersales: 0, highRiskMakingRefunds,
          ...(Object.keys(highRiskMakingRefundCards).length > 0 ? { highRiskMakingRefundCards } : {}),
          captureMetrics: { orderPagesCaptured: 0, orderCaptureMethod: "scheduled_csv", aftersalePagesCaptured: 0, aftersaleCaptureMethod: "scheduled_csv", durationMs: Math.max(0, this.nowFn() - startedAt) },
          committedSummary: { createdPackages: totalCommittedOrders, mergedOrders: 0, cancelledPreMake: 0, ...(anyCsvCommitted || mergedCancelPickupIds.size > 0 ? { cancelPickupPendingPackageIds: [...mergedCancelPickupIds] } : {}) },
        };
      } else {
        try {
          if (this.config.channelDriver === "ego_cdp" && !Object.prototype.hasOwnProperty.call(this.opts.adapter, "pullOrdersAndAftersales")) {
            let preWalOk = false;
            if (this.opts.egoDriver.hasPendingDispatchCheckpoint?.()) {
              try { await this.opts.egoDriver.reconcilePendingDispatchWal?.(false); preWalOk = true; } catch (walErr) {
                if (!(walErr instanceof DispatchWalStuckError)) throw walErr;
                for (const card of buildWalStuckExceptionPayloads(walErr.entries)) this.pushException(card);
                this.notifyHumanAlert("dispatch_wal_stuck", "无限天真 · 抓单前发件 WAL 卡单阻断", walErr.message, "critical"); preWalOk = true;
              }
            }
            res = await this.opts.egoDriver.pullOrdersAndAftersales({
              forceFull: opts?.forceFull, priorDeltaProbe: this.lastSyncedDeltaProbe, skipPrePullWalReconcile: preWalOk,
              onDeltaProbe: (s) => { this.lastDeltaProbe = s; },
              onSyncedDeltaProbe: (s) => { this.lastSyncedDeltaProbe = s; this.saveDeltaProbe(s); },
            });
          } else {
            res = await this.opts.adapter.pullOrdersAndAftersales();
          }
        } catch (err) {
          if ((this.config.syncMode ?? "auto") === "auto" && /truncated|截断/i.test(errMsg(err))) {
            this.lastOverflowAt = this.nowFn();
            this.log("warn", `页面直抓触发分页截断，已记录溢出时间戳以自动切换定时导出 CSV：${errMsg(err)}`);
            this.notifyHumanAlert("overflow_csv", "无限天真 · 已触发自动切换表格导单", `页面直抓分页截断（${errMsg(err).slice(0, 80)}），工作站将在后续巡航自动切换定时导出 CSV`, "warn");
          }
          throw err;
        }
      }

      this.resetBrowserFailures();
      this.initialCruiseCompleted = true;
      this.clearResolvedDispatchWalCardsIfDiskClean();
      this.lastOrderPull = res;
      if (res.highRiskMakingRefunds.length > 0 && !csvPostIngestHandled) {
        const prefetched = res.highRiskMakingRefundCards ?? {};
        const missingIds = res.highRiskMakingRefunds.filter((oid) => !prefetched[oid]);
        const extraMap = missingIds.length > 0 && this.cloud ? await batchLookupFulfillmentCards(this.cloud, missingIds) : new Map<string, OrderFulfillmentCard>();
        for (const oid of res.highRiskMakingRefunds) {
          const guard = evaluateAftersaleGuard(prefetched[oid] ?? extraMap.get(oid) ?? { found: false, externalOrderId: oid });
          this.pushException({
            kind: "making_refund_alert", severity: "critical", title: `高危制作中退单 ${oid}（严防误同意）`,
            detail: guard.headline, externalOrderId: oid, evidenceCopy: [guard.headline, ...guard.bullets].join("\n"),
          });
        }
        this.notifyHumanAlert("making_refund", "无限天真 · 制作中紧急退单", `检测到 ${res.highRiskMakingRefunds.length} 笔制作中退单（${res.highRiskMakingRefunds[0]}），已自动冻结待核实`, "critical", [...res.highRiskMakingRefunds].sort().join(","));
      }
      if (res.overflowWarning?.overflow) {
        this.lastOverflowAt = this.nowFn();
        this.log("warn", `单量接近/超出页面直抓阈值（${res.overflowWarning.utilizationPct}%）：${res.overflowWarning.reason ?? "建议切定时导出 CSV"}`);
        this.notifyHumanAlert("overflow_csv", "无限天真 · 建议切换表格导单", `当前单量已达页面直调阈值 ${res.overflowWarning.utilizationPct}%，请前往总控台切定时导表`, "warn");
      }
      const pendingCancelIds = res.committedSummary?.cancelPickupPendingPackageIds;
      const nowCancelCheckMs = this.nowFn();
      const hasExpiredCancelCooldown = [...this.cancelPickupCooldownUntil.values()].some((until) => until <= nowCancelCheckMs);
      const hasUnexpiredCancelCooldown = [...this.cancelPickupCooldownUntil.values()].some((until) => until > nowCancelCheckMs);
      const hasDueAutoCancel = hasExpiredCancelCooldown || (this.hasPendingAutoCancelRetry && !hasUnexpiredCancelCooldown);
      const canRunAutoCancel =
        this.config.autoCancelUnpickedRefunds !== false &&
        Boolean(this.cloud) &&
        (this.config.channelDriver === "ego_cdp" || this.usesBrowserForDispatch);
      if (canRunAutoCancel && res.captureMetrics?.deltaProbeShortCircuited && !hasDueAutoCancel && !this.cloudHasPendingCancelPickup) {
        await this.sendCloudHeartbeat();
      }
      const triggeredByCloudPending = this.cloudHasPendingCancelPickup;
      if (
        canRunAutoCancel &&
        (hasDueAutoCancel || triggeredByCloudPending || (!res.captureMetrics?.deltaProbeShortCircuited && (pendingCancelIds === undefined || pendingCancelIds.length > 0)))
      ) {
        if (triggeredByCloudPending) this.cloudHasPendingCancelPickup = false;
        await this.processPendingAutoCancels(token, hasDueAutoCancel || triggeredByCloudPending ? undefined : pendingCancelIds);
      }
      if (!this.riskPaused && !this.isAborting()) {
        await this.runAutoReshipIfEligible(this.config.autopilotMode, token);
        if (!opts?.pullOnly && this.config.autopilotEnabled && this.cloud && !this.riskPaused && !this.isAborting() && this.config.cloudEndpointUrl.trim() === runStartEndpoint) {
          await maybeAutoSyncPendingWeaverAddresses({ cloud: this.cloud, now: this.nowFn(), channelDriver: this.config.channelDriver, shopId: this.config.doudianShopId, state: this.addressAutoSyncState, prepare: (a) => this.opts.adapter.prepareWeaverAddressSync(a, { lockToken: token }), onAlert: (title, detail, key) => { this.pushException({ kind: "system_error", severity: "warn", title, detail, sourcePhase: "address_sync" }); this.notifyHumanAlert("address_sync", title, detail, "warn", key); } });
        }
      }
      this.log("ok", res.captureMetrics?.deltaProbeShortCircuited
        ? `订单售后轻探针命中零增量短路（${res.captureMetrics.durationMs ?? 0}ms），已跳过全量翻页`
        : `订单售后同步完成：订单 ${res.ordersCount}，有效售后 ${res.aftersalesCount}，高危制作中退单 ${res.highRiskMakingRefunds.length}`);
      return res;
    }, { suppressOnIdleOnSuccess: suppressFirstIdle });
    for (const sp of buildPoisonOrderAlertSpecs(orders)) { this.log("warn", sp.detail); this.pushException({ kind: "system_error", severity: "critical", title: sp.cardTitle, detail: sp.detail }); this.notifyHumanAlert(sp.alertType, sp.alertTitle, sp.detail, "critical", sp.dedupeKey); this.emit(); }
    if (opts?.pullOnly) return { orders };
    if (!this.config.enableAutoStockCruise || !this.cloud || this.riskPaused || this.manualStopped || this.isRunning()) {
      this.fireOnIdleIfReady();
      return { orders };
    }
    const nowStockMs = this.nowFn();
    const needsBaselineStockSync = this.lastAutoStockCruiseAt === 0;
    const stockElapsedDue = needsBaselineStockSync || nowStockMs >= this.nextAutoStockCruiseAt;
    if (orders.captureMetrics?.deltaProbeShortCircuited) {
      const hasCapacityDrop = !stockElapsedDue && (await this.hasCloudSafeStockDrop());
      if (!stockElapsedDue && !hasCapacityDrop) {
        this.log("info", "订单售后零增量，本轮跳过自动库存巡航（降低抖店商品接口频次防风控）");
        this.fireOnIdleIfReady();
        return { orders };
      }
    } else if (!stockElapsedDue) {
      const hasCapacityDrop = await this.hasCloudSafeStockDrop();
      if (!hasCapacityDrop) {
        this.fireOnIdleIfReady();
        return { orders };
      }
    }
    return { orders, stock: await this.runSafeStockCruise() };
  }

  private async hasCloudSafeStockDrop(): Promise<boolean> {
    if (!this.cloud || this.lastSyncedTargetStockBySku.size === 0) return false;
    try {
      const horizonDays = isPosNum(this.cloudSettings?.dispatch?.douyinHorizonDays) ? this.cloudSettings.dispatch.douyinHorizonDays : 5;
      const plan = await this.cloud.invoke<Record<string, { totalSafeQty?: number }>>("admin.liveSafeStockPlan", {
        horizonDays,
        doudianShopId: this.config.doudianShopId,
      });
      for (const [skuCode, lastTarget] of this.lastSyncedTargetStockBySku.entries()) {
        const entry = plan?.[skuCode];
        if (entry && typeof entry.totalSafeQty === "number" && Number.isFinite(entry.totalSafeQty) && entry.totalSafeQty < lastTarget) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  private async runAutoReshipIfEligible(effectiveMode: WorkstationAutopilotMode = this.config.autopilotMode, lockToken?: BrowserLockToken): Promise<AutoReshipTasksResult | null> {
    const elig = decideAutoReshipEligibility({ effectiveMode, channelDriver: this.config.channelDriver, riskPaused: Boolean(this.riskPaused), aborting: this.isAborting(), manualStopped: this.manualStopped, nowUtcMs: this.nowFn() });
    if (elig.kind === "block_experimental_openapi") { this.pushException({ kind: "system_error", severity: "warn", title: elig.title, detail: elig.detail, sourcePhase: "auto_reship" }); return null; }
    if (elig.kind !== "eligible") return null;
    const driver = this.opts.egoDriver as EgoDriverWithR3Extensions;
    if (typeof driver?.executeAutoReshipTasks !== "function") return null;
    try {
      await this.ensureCloudEnvStageResolved();
      const srcEndpoint = this.config.cloudEndpointUrl.trim();
      const srcStage = this.activeRunEnvStage ?? this.getCloudEnvStage();
      const checkSameCloudEnv = () =>
        this.config.cloudEndpointUrl.trim() === srcEndpoint && this.getCloudEnvStage() === srcStage;
      const res = await driver.executeAutoReshipTasks({
        shouldAbort: () => this.isAborting() || !checkSameCloudEnv(),
        checkSameCloudEnv,
        ...(lockToken ? { lockToken } : {}),
        assertWriteAllowed: (action, weaverNo) => {
          this.assertEngineWriteAllowed(action, {
            sourceCloudEndpointUrl: srcEndpoint,
            sourceEnvStage: srcStage,
            ...(weaverNo ? { target: { weaverNos: [weaverNo] } } : {}),
          });
        },
      });
      if (res.attempted > 0) {
        this.log(
          res.failed > 0 ? "warn" : "ok",
          `自动改派重发执行完成：尝试 ${res.attempted} 笔，成功改派 ${res.reshipped} 笔，已实揽跳过 ${res.alreadyPickedUp} 笔，失败 ${res.failed} 笔`,
        );
      }
      if (res.pendingWalEntries?.length) {
        for (const card of buildWalStuckExceptionPayloads(res.pendingWalEntries)) this.pushException(card);
        this.notifyHumanAlert("dispatch_wal_stuck", "无限天真 · 自动换发 WAL 卡单阻断", `自动换发遗留 ${res.pendingWalEntries.length} 条未落库 WAL 检查点，已 Fail-Closed 锁止发件`, "critical");
      }
      if (res.failed > 0) {
        const failLines = (res.details ?? [])
          .filter((d) => d.outcome === "cancel_failed" || d.outcome === "rebook_failed")
          .map((d) => `${d.weaverNo || d.packageId}(${d.oldTrackingNo}): ${d.reason || d.outcome}`)
          .slice(0, 5)
          .join("；");
        this.pushException({
          kind: "dispatch_blocked",
          severity: "warn",
          title: `自动改派重发有 ${res.failed} 笔失败待核查`,
          detail: failLines || `共尝试 ${res.attempted} 笔自动改派重发，其中 ${res.failed} 笔失败，请核查原运单与重发状态。`,
          sourcePhase: "auto_reship",
        });
        this.notifyHumanAlert("auto_reship_failed", `无限天真 · 自动改派重发 ${res.failed} 笔失败`, failLines || `共 ${res.failed} 笔自动改派重发失败，请尽快核查`, "warn", (res.details ?? []).filter((d) => d.outcome === "cancel_failed" || d.outcome === "rebook_failed").map((d) => d.packageId).sort().join(",") || "batch");
        this.emit();
      } else if (res.attempted > 0) {
        const before = this.exceptions.length;
        this.exceptions = this.exceptions.filter(
          (e) => !(e.kind === "dispatch_blocked" && (e.sourcePhase === "auto_reship" || e.title.startsWith("自动改派重发"))),
        );
        if (this.exceptions.length !== before) this.emit();
      }
      return res;
    } catch (err) {
      const msg = errMsg(err);
      const rk = classifyRiskOrAuthError(err);
      if (err instanceof DispatchWalStuckError) {
        for (const card of buildWalStuckExceptionPayloads(err.entries)) this.pushException(card);
        this.notifyHumanAlert("dispatch_wal_stuck", "无限天真 · 自动换发 WAL 卡单阻断", err.message, "critical");
        this.emit();
      } else if (rk) {
        this.tripRisk(rk.kind, msg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
      } else {
        this.log("warn", `自动改派重发执行异常：${msg}`);
        this.pushException({
          kind: "dispatch_blocked",
          severity: "warn",
          title: "自动改派重发执行异常",
          detail: msg,
          sourcePhase: "auto_reship",
        });
        this.notifyHumanAlert("auto_reship_error", "无限天真 · 自动改派重发执行异常", `自动改派重发执行异常（${msg.slice(0, 120)}），请尽快核查未揽收包裹`, "critical");
        if (isBrowserDisconnectError(err)) this.recordBrowserFailure();
        this.emit();
      }
      return null;
    }
  }

  private clearResolvedDispatchWalCardsIfDiskClean(): void {
    if (this.opts.egoDriver?.hasPendingDispatchCheckpoint?.()) return;
    const before = this.exceptions.length;
    this.exceptions = this.exceptions.filter((e) => e.kind !== "dispatch_wal_stuck");
    if (this.exceptions.length !== before) { this.syncHeartbeatAfterCriticalClear(); this.emit(); }
  }

  private async processPendingAutoCancels(_token: BrowserLockToken, pendingCancelIds?: readonly string[]): Promise<void> {
    try {
      if (this.config.channelDriver === "ego_cdp" && this.opts.egoDriver.hasPendingDispatchCheckpoint()) await this.opts.egoDriver.reconcilePendingDispatchWal(false);
      this.clearResolvedDispatchWalCardsIfDiskClean();
      const srcEndpoint = this.config.cloudEndpointUrl.trim();
      const ov = await this.cloud!.invoke<{
        envStage?: EnvStage;
        aftersaleCases?: Array<{
          packageId: string;
          channel?: string;
          doudianShopId?: string;
          aftersaleState: string;
          externalOrderIds?: string[];
          aftersaleOrderIds?: string[];
          confirmedRefundOrderIds?: string[];
          parentOrderIdByExtId?: Record<string, string>;
          primaryOrderId?: string;
          trackingNo?: string;
          weaverNo?: string;
        }>;
      }>("admin.overview", {});
      this.recordOverviewEnvStage(ov, srcEndpoint);
      const srcStage = this.activeRunEnvStage ?? this.getCloudEnvStage();
      const nowMs = this.nowFn();
      this.pruneCancelPickupCooldowns(nowMs);
      const filterSet = pendingCancelIds ? new Set(pendingCancelIds) : null;
      const targetShopId = normalizeDoudianShopId(this.config.doudianShopId);
      const list = (ov?.aftersaleCases ?? []).filter(
        (c) =>
          c.aftersaleState === "cancel_pickup_pending" &&
          (c.channel === undefined || c.channel === "douyin_online") &&
          (!filterSet || filterSet.has(c.packageId)) &&
          normalizeDoudianShopId(c.doudianShopId) === targetShopId,
      );
      let skippedCooldown = 0;
      let anyRemainingOrFailed = false;
      const cancelledTrackingNos = new Map<string, string>();
      for (const item of list) {
        const cleanTrackingNo = String(item.trackingNo ?? "").trim();
        const itemAction = decideAutoCancelItemAction({
          cooldownUntilMs: this.cancelPickupCooldownUntil.get(item.packageId), nowUtcMs: nowMs, abortRequested: this.abortRequested, riskPaused: Boolean(this.riskPaused),
          trackingNo: cleanTrackingNo, alreadyCancelledTrackingNos: cancelledTrackingNos, confirmedRefundOrderIds: item.confirmedRefundOrderIds,
          aftersaleOrderIds: item.aftersaleOrderIds, primaryOrderId: item.primaryOrderId, externalOrderIds: item.externalOrderIds, parentOrderIdByExtId: item.parentOrderIdByExtId,
        });
        if (itemAction.kind === "halt_loop") { anyRemainingOrFailed = true; break; }
        if (itemAction.kind === "skip_cooldown") { skippedCooldown++; anyRemainingOrFailed = true; continue; }
        if (itemAction.kind === "skip_empty_targets") continue;
        const targetOids = itemAction.targetOrderIds;
        const displayOid = targetOids[0]!;
        const weaverNo = String(item.weaverNo ?? "").trim();
        try {
          this.assertEngineWriteAllowed("cancel_pickup", {
            sourceCloudEndpointUrl: srcEndpoint,
            sourceEnvStage: srcStage,
            ...(weaverNo ? { target: { weaverNos: [weaverNo] } } : {}),
          });
        } catch (fwErr) {
          const msg = errMsg(fwErr);
          this.log("warn", `已按环境安全红线跳过自动取消抖店未揽收寄件单（${displayOid}）：${msg}`);
          anyRemainingOrFailed = true;
          if (msg.startsWith("LIVE_DOUDIAN_WRITE_BLOCKED_ON_STAGING_DB")) continue;
          break;
        }
        try {
          let pkgOutcome: "cancelled" | "already_picked_up" | "cancel_failed" = "cancelled";
          const details: string[] = [];
          let hitRisk = false;
          if (itemAction.kind === "reuse_cancelled_tracking") {
            details.push(`同运单 ${itemAction.trackingNo} 已随同批退单取消（${itemAction.previousDetail}）`);
          } else {
            const egoDriverExt = this.opts.egoDriver as EgoDriverWithR3Extensions;
            for (const oid of targetOids) {
              if (this.abortRequested || this.riskPaused) { anyRemainingOrFailed = true; hitRisk = true; break; }
              this.activeCancelPickupWeaverNo = weaverNo || undefined;
              let cRes: Awaited<ReturnType<DoudianEgoCdpDriver["cancelScheduledPickup"]>>;
              try {
                cRes = await egoDriverExt.cancelScheduledPickup({
                  externalOrderId: oid,
                  trackingNo: item.trackingNo,
                  ...(weaverNo ? { weaverNo } : {}),
                  lockToken: _token,
                });
              } finally {
                this.activeCancelPickupWeaverNo = undefined;
              }
              const detailRisk = cRes.outcome !== "cancelled" ? classifyRiskOrAuthError(cRes.detail) : null;
              if (detailRisk) {
                anyRemainingOrFailed = true;
                hitRisk = true;
                this.tripRisk(detailRisk.kind, cRes.detail || "取消未揽收寄件单时触发登录或安全验证", {
                  externalOrderId: oid, pauseReason: cRes.detail || `取消未揽收寄件单 ${oid} 触发${detailRisk.kind === "auth_expired" ? "登录失效" : "安全验证"}`,
                  pauseOpts: { source: detailRisk.source },
                });
                break;
              }
              if (cRes.detail) details.push(targetOids.length > 1 ? `${oid}:${cRes.detail}` : cRes.detail);
              if (cRes.outcome === "already_picked_up") {
                pkgOutcome = "already_picked_up";
                if (cleanTrackingNo) break;
              } else if (cleanTrackingNo && cRes.outcome === "cancelled" && pkgOutcome !== "already_picked_up") {
                pkgOutcome = "cancelled";
                cancelledTrackingNos.set(cleanTrackingNo, cRes.detail || "已取消");
                break;
              } else if (cRes.outcome === "cancel_failed" && pkgOutcome !== "already_picked_up") {
                pkgOutcome = "cancel_failed";
              }
            }
          }
          if (hitRisk) break;
          if (this.config.cloudEndpointUrl.trim() !== srcEndpoint || this.getCloudEnvStage() !== srcStage) {
            anyRemainingOrFailed = true;
            this.log("warn", `自动撤件回执写入已拦截（${displayOid}）：执行期间后台库地址或环境发生切换`);
            break;
          }
          const combinedDetail = details.join("；");
          await this.cloud!.invoke("admin.confirmDouyinPickupCancelled", { packageId: item.packageId, outcome: pkgOutcome, reason: combinedDetail });
          const cooldownDecision = decideAutoCancelPostConfirmCooldown({ outcome: pkgOutcome, nowUtcMs: this.nowFn() });
          if (cooldownDecision.kind === "clear_cooldown") this.cancelPickupCooldownUntil.delete(item.packageId);
          else {
            anyRemainingOrFailed = true;
            this.pruneCancelPickupCooldowns(cooldownDecision.retryAfterUtcMs - AUTO_CANCEL_COOLDOWN_MS);
            this.cancelPickupCooldownUntil.set(item.packageId, cooldownDecision.retryAfterUtcMs);
          }
          if (pkgOutcome === "cancelled") {
            this.log("ok", `已自动取消抖店未揽收寄件单 ${targetOids.join("、")}（包裹 ${item.packageId} 已转织女余货）`);
          } else {
            this.pushException({
              kind: "making_refund_alert", severity: "critical",
              title: pkgOutcome === "already_picked_up" ? `退单 ${displayOid} 已被揽收，已升格在途拦截` : `退单 ${displayOid} 自动取消寄件失败`,
              detail: combinedDetail, externalOrderId: displayOid,
            });
            this.notifyHumanAlert(
              pkgOutcome === "already_picked_up" ? "auto_cancel_picked_up" : "auto_cancel_failed",
              pkgOutcome === "already_picked_up" ? `无限天真 · 退单 ${displayOid} 已被揽收需在途拦截` : `无限天真 · 退单 ${displayOid} 自动取消寄件失败`,
              combinedDetail || "请立即前往运营总控台与抖店核查处理",
              "critical",
              item.packageId,
            );
          }
        } catch (itemErr) {
          anyRemainingOrFailed = true;
          const itemMsg = errMsg(itemErr);
          const rk = classifyRiskOrAuthError(itemErr);
          if (rk) {
            this.tripRisk(rk.kind, itemMsg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
            break;
          }
          const n = this.nowFn();
          this.pruneCancelPickupCooldowns(n);
          this.cancelPickupCooldownUntil.set(item.packageId, n + AUTO_CANCEL_COOLDOWN_MS);
          this.log("warn", `自动取消未揽收寄件单异常（包裹 ${item.packageId} · 单号 ${displayOid}）：${itemMsg}`);
          this.notifyHumanAlert("auto_cancel_error", `无限天真 · 退单 ${displayOid} 自动撤件异常`, `包裹 ${item.packageId} 自动撤件或回执写入异常（${itemMsg.slice(0, 120)}），请尽快在后台人工核实拦截`, "critical", item.packageId);
          continue;
        }
      }
      this.hasPendingAutoCancelRetry = anyRemainingOrFailed;
      if (skippedCooldown > 0) this.log("info", `${skippedCooldown} 笔未揽收退单处于 30 分钟冷却期内，本轮跳过重复页面检索（待处理项仍在后台收件箱）`);
    } catch (err) {
      this.hasPendingAutoCancelRetry = true;
      const msg = errMsg(err), rk = classifyRiskOrAuthError(err);
      if (rk) this.tripRisk(rk.kind, msg, rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停", pauseOpts: { source: "cloud" } } : undefined);
      else {
        this.log("warn", `自动取消未揽收寄件单巡检异常（待处理项仍在后台收件箱）：${msg}`);
        this.notifyHumanAlert(
          "auto_cancel_cruise_error",
          "无限天真 · 自动撤件巡检异常",
          `自动取消未揽收寄件单巡检异常（${msg.slice(0, 120)}），待处理项仍在后台收件箱，请尽快核查`,
          "critical",
        );
      }
    }
  }

  async runSafeStockCruise(opts?: { horizonDays?: number; shareWeights?: Record<string, number> }): Promise<StockSyncResult> {
    this.assertNotRiskPaused("stock_update");
    return this.runExclusive("sync_stock", "正在按产能水位与免税红线校准抖店库存...", async (token) => {
      const planSrc = this.config.cloudEndpointUrl.trim();
      const initialStage = this.activeRunEnvStage ?? this.getCloudEnvStage();
      const stockOrigin = this.resolveFirewallDoudianOrigin("stock_update");
      if (stockOrigin && !isLoopbackHttpUrl(stockOrigin) && resolveEffectiveWriteStage({ cloudEndpointUrl: planSrc, envStage: initialStage }) === "local") {
        this.assertEngineWriteAllowed("stock_update", { sourceCloudEndpointUrl: planSrc, sourceEnvStage: initialStage });
      }
      if (!this.cloud) throw new Error("未连接云端后台，无法获取安全库存水位");
      const cloudSnap = await resolveSafeStockCloudSettings({
        syncCloudSettings: () => this.syncCloudSettings(),
        cachedSettings: this.cloudSettings,
        isRiskOrAuthError: (err) => Boolean(classifyRiskOrAuthError(err)),
        onTransientFallback: (msg) => this.log("warn", msg),
      });
      const horizonDays = opts?.horizonDays ?? (isPosNum(cloudSnap?.dispatch?.douyinHorizonDays) ? cloudSnap.dispatch.douyinHorizonDays : 5);
      const warnThresholdFen = isPosNum(cloudSnap?.entity?.monthlyRevenueTaxAlertFen) ? cloudSnap.entity.monthlyRevenueTaxAlertFen : undefined;
      const hardStopFen = isPosNum(cloudSnap?.entity?.taxBrakeFen) ? cloudSnap.entity.taxBrakeFen : undefined;
      const [plan, overview, assets] = await Promise.all([
        this.cloud.invoke<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake?: { brakeLevel?: string; reason?: string; adjustedSafeQty?: number } }>>(
          "admin.liveSafeStockPlan", { horizonDays, ...(opts?.shareWeights ? { shareWeights: opts.shareWeights } : {}), doudianShopId: this.config.doudianShopId },
        ),
        this.cloud.invoke<{ currentMonthSalesFen?: number; envStage?: EnvStage }>("admin.overview", {}),
        this.cloud.invoke<{ styles?: Array<{ _id: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }>; products?: Array<{ skuCode: string; priceFen: number }> }>("admin.listCatalogStudioAssets", {}),
      ]);
      this.recordOverviewEnvStage(overview, planSrc);
      const planSrcStage = this.activeRunEnvStage ?? this.getCloudEnvStage();
      const currentMonthSalesFen = Number(overview?.currentMonthSalesFen ?? 0);
      const { targets, brakeHitReason } = computeSafeStockCruiseTargets({
        plan, assets, currentMonthSalesFen, legalEntityId: cloudSnap?.entity?.legalEntityId,
        warnThresholdFen, hardStopFen, shareWeights: opts?.shareWeights,
      });
      if (brakeHitReason) {
        const taxSeverity = currentMonthSalesFen >= (hardStopFen ?? 9_500_000) ? "critical" : "warn";
        this.pushException({ kind: "tax_redline", severity: taxSeverity, title: "个体户月度免税红线自动刹车已触发", detail: brakeHitReason });
        this.notifyHumanAlert("tax_redline", "无限天真 · 月度免税红线自动刹车已触发", brakeHitReason, taxSeverity);
      }
      let effectiveTargets = targets;
      const effectiveStage = resolveEffectiveWriteStage({
        cloudEndpointUrl: this.config.cloudEndpointUrl.trim(),
        sourceCloudEndpointUrl: planSrc,
        envStage: this.getCloudEnvStage(),
        sourceEnvStage: planSrcStage,
      });
      if (effectiveStage === "staging" && stockOrigin && !isLoopbackHttpUrl(stockOrigin)) {
        const { allowed, skipped } = filterStagingSafeStockTargets(targets, process.env);
        if (skipped.length > 0) {
          this.log("warn", `线上测试库（staging）安全红线：已跳过 ${skipped.length} 款非白名单正式商品库存写入（${skipped.map((s) => s.skuCode).slice(0, 5).join("、")}）`);
        }
        if (allowed.length === 0) {
          this.assertEngineWriteAllowed("stock_update", {
            sourceCloudEndpointUrl: planSrc,
            sourceEnvStage: planSrcStage,
            target: {
              productIds: targets.map((t) => t.productId).filter((s): s is string => Boolean(s)),
              skuCodes: targets.map((t) => t.skuCode).filter(Boolean),
            },
          });
        }
        effectiveTargets = allowed;
      }
      this.assertEngineWriteAllowed("stock_update", {
        sourceCloudEndpointUrl: planSrc,
        sourceEnvStage: planSrcStage,
        target: {
          productIds: effectiveTargets.map((t) => t.productId).filter((s): s is string => Boolean(s)),
          skuCodes: effectiveTargets.map((t) => t.skuCode).filter(Boolean),
        },
      });
      const res = await this.opts.adapter.syncProductSafeStocks(effectiveTargets, { lockToken: token });
      const syncedAt = this.nowFn();
      this.lastStockSync = res;
      this.lastAutoStockCruiseAt = syncedAt;
      if (res.readbackMismatches.length > 0) {
        this.nextAutoStockCruiseAt = syncedAt + 10 * 60_000;
        const mismatchDetail = res.readbackMismatches.slice(0, 3).join("；");
        this.pushException({ kind: "stock_mismatch", severity: "warn", title: `库存自动校准存在 ${res.readbackMismatches.length} 项未对齐`, detail: mismatchDetail, fallbackXlsxAction: "stock" });
        this.notifyHumanAlert("stock_mismatch", `无限天真 · 库存校准 ${res.readbackMismatches.length} 项未对齐`, mismatchDetail, "critical", [...res.readbackMismatches].sort().slice(0, 5).join(","));
        for (const d of res.details ?? []) {
          if (d.action === "updated" || d.action === "skipped_aligned") {
            const target = effectiveTargets.find((t) => t.skuCode === d.skuCode);
            if (target) this.lastSyncedTargetStockBySku.set(target.skuCode, target.targetStock);
          }
        }
      } else {
        this.nextAutoStockCruiseAt = syncedAt + 60 * 60_000;
        for (const t of effectiveTargets) {
          this.lastSyncedTargetStockBySku.set(t.skuCode, t.targetStock);
        }
      }
      this.opts.onStockCruiseStatePersist?.({
        lastAutoStockCruiseAt: this.lastAutoStockCruiseAt,
        lastSyncedTargetStockBySku: Object.fromEntries(this.lastSyncedTargetStockBySku.entries()),
      });
      this.log("ok", `安全库存巡航完成：更新 ${res.updated} 款，已对齐 ${res.skippedAligned} 款，异常 ${res.readbackMismatches.length} 项`);
      return res;
    });
  }

  async createProductFromTemplate(spec: DoudianListingDraftSpec): Promise<DoudianListingResult> {
    this.assertNotRiskPaused("product_clone");
    return this.runExclusive("creating_product", `正在克隆母版建品 ${spec.skuCode}...`, async (token) => {
      await this.ensureCloudEnvStageResolved();
      const skuCodes = [...new Set([spec.skuCode, ...(spec.skus ?? []).map((s) => s.skuCode)].map((s) => String(s ?? "").trim()).filter(Boolean))];
      this.assertEngineWriteAllowed("product_clone", {
        ...(skuCodes.length > 0 ? { target: { skuCodes } } : {}),
      });
      const res = await this.opts.adapter.createProductFromTemplate(spec, { lockToken: token });
      if (!res.ok) {
        this.pushException({
          kind: "listing_fallback", severity: "warn", title: `自动建品 ${spec.skuCode} 已降级为官方 .xlsx 模板`,
          detail: (res.warnings ?? []).join("；") || "请点击下方按钮下载抖店官方 Excel 建品模板手动导入。",
          fallbackXlsxAction: "product", skuCode: spec.skuCode,
        });
      } else this.log("ok", `建品成功（${res.mode}）：${spec.skuCode} · 标题读回一致`);
      return res;
    });
  }

  async executeDispatchWave(opts?: WorkstationDispatchWaveOptions & { dryRunReset?: boolean }): Promise<DispatchWaveResult> {
    this.assertNotRiskPaused("dispatch_submit");
    return this.runExclusive("dispatching", "正在执行发前退单巡检与 5 锁在线寄件...", async (token) => {
      const dispatchSrc = this.config.cloudEndpointUrl.trim();
      const effectiveMode = opts?.mode ?? this.config.autopilotMode;
      const submitMode = effectiveMode === "confirm_once" && opts?.humanConfirmed ? "full_auto" : effectiveMode;
      const isLiveWrite = effectiveMode !== "assist_fill" && !opts?.dryRunReset;
      if (isLiveWrite) await this.ensureCloudEnvStageResolved();
      const dispatchSrcStage = this.activeRunEnvStage ?? this.getCloudEnvStage();
      const dispatchOrigin = this.resolveFirewallDoudianOrigin("dispatch_submit");
      const isStagingLive = isLiveWrite && Boolean(dispatchOrigin) && !isLoopbackHttpUrl(dispatchOrigin!)
        && resolveEffectiveWriteStage({ cloudEndpointUrl: dispatchSrc, envStage: dispatchSrcStage }) === "staging";
      if (isLiveWrite && !isStagingLive) {
        this.assertEngineWriteAllowed("dispatch_submit", { sourceCloudEndpointUrl: dispatchSrc, sourceEnvStage: dispatchSrcStage });
      }
      let queuedGroups: DoudianDispatchGroupItem[] | undefined;
      if (this.cloud && (this.config.autoSkipBadAddress === false || isStagingLive)) {
        const qRes = await this.cloud.invoke<{ groups?: DoudianDispatchGroupItem[] }>("admin.listDoudianDispatchQueue", {
          ...(this.config.doudianShopId ? { doudianShopId: this.config.doudianShopId } : {}), onlyEligibleNow: !opts?.singleWeaverId && !opts?.urgentOnly,
        });
        queuedGroups = filterDispatchGroups(qRes?.groups ?? [], opts ?? {}, this.nowFn());
        if (this.config.autoSkipBadAddress === false) {
          const badGroups = queuedGroups.filter(
            (g) => Boolean(g.blockedReason) || g.doudianAddrSyncState !== "synced" || !String(g.doudianAddressAlias ?? "").trim(),
          );
          if (badGroups.length > 0) {
            const details: NonNullable<DispatchWaveResult["details"]> = badGroups.map((g) => ({
              weaverId: g.weaverId, weaverNo: g.weaverNo, outcome: "blocked",
              reason: g.blockedReason === "dirty_addr_changed" || g.doudianAddrSyncState === "dirty_addr_changed"
                ? "织女改址待同步，已按配置中止本波发件"
                : !String(g.doudianAddressAlias ?? "").trim() ? "缺少抖店发件地址别名，已按配置中止本波发件" : "织女地址尚未同步到抖店，已按配置中止本波发件",
            }));
            const summary = details.map((d) => `${d.weaverNo}: ${d.reason}`).join("；");
            const abortedRes: DispatchWaveResult = { driver: this.config.channelDriver, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: badGroups.length, haltedEarly: true, details };
            this.lastDispatch = abortedRes;
            this.pushException({ kind: "dispatch_blocked", severity: "warn", title: `检测到 ${badGroups.length} 位织女地址未就绪，已中止本波发件`, detail: `已关闭「有人地址不对时先发其他人」，本波未发出任何包裹：${summary}` });
            this.notifyHumanAlert("dispatch_blocked", "无限天真 · 发件波次已中止", `检测到 ${badGroups.length} 位织女地址异常（${summary.slice(0, 80)}），已整波暂停等待处理`, "warn", badGroups.map((g) => g.weaverId || g.weaverNo).sort().join(","));
            this.log("warn", `已关闭自动跳过异常地址（autoSkipBadAddress=false），检测到 ${badGroups.length} 位织女地址异常，已中止整波发件：${summary}`);
            return abortedRes;
          }
        }
      }
      if (isLiveWrite) {
        if (isStagingLive && this.cloud && queuedGroups && queuedGroups.length === 0) {
          const emptyRes: DispatchWaveResult = { driver: this.config.channelDriver, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [] };
          this.lastDispatch = emptyRes;
          this.log("info", "线上测试库（staging）当前无待发织女分组，已跳过抖店发件写操作");
          return emptyRes;
        }
        const weaverNos = (queuedGroups ?? []).map((g) => String(g.weaverNo ?? "").trim()).filter(Boolean);
        if (isStagingLive && (queuedGroups ?? []).some((g) => !String(g.weaverNo ?? "").trim())) {
          weaverNos.push("__MISSING_WEAVER_NO__");
        }
        this.assertEngineWriteAllowed("dispatch_submit", {
          sourceCloudEndpointUrl: dispatchSrc,
          sourceEnvStage: dispatchSrcStage,
          ...(weaverNos.length > 0 ? { target: { weaverNos } } : {}),
        });
      }
      if (submitMode === "full_auto" && !opts?.dryRunReset) {
        const beforeLen = this.exceptions.length;
        this.exceptions = this.exceptions.filter((e) => e.kind !== "dispatch_ready");
        if (this.exceptions.length !== beforeLen) this.emit();
      }
      let res: DispatchWaveResult;
      try {
        res = await this.opts.adapter.executeDispatchWave({
          shouldAbort: () =>
            this.isAborting() ||
            (Boolean(this.activeRunCloudEndpointUrl) && this.config.cloudEndpointUrl.trim() !== this.activeRunCloudEndpointUrl) ||
            (Boolean(this.activeRunEnvStage) && this.getCloudEnvStage() !== this.activeRunEnvStage),
          ...opts,
          mode: opts?.dryRunReset ? "assist_fill" : submitMode,
          lockToken: token,
        } as WorkstationDispatchWaveOptions);
      } catch (err) {
        if (err instanceof DispatchWalStuckError) {
          for (const card of buildWalStuckExceptionPayloads(err.entries)) this.pushException(card);
          const walEntityKey = err.entries.map((e) => e.checkpointKey || `${e.weaverId}:${e.orderIds.join(",")}`).sort().join("|");
          this.notifyHumanAlert("dispatch_wal_stuck", "无限天真 · 发件 WAL 卡单阻断", err.message, "critical", walEntityKey);
        }
        throw err;
      }
      this.lastDispatch = res;
      if (!opts?.dryRunReset) {
        const submittedWeaverIds = new Set<string>();
        const submittedWeaverNos = new Set<string>();
        for (const d of res.details ?? []) {
          if (d.outcome === "submitted") {
            if (d.weaverId) submittedWeaverIds.add(d.weaverId);
            if (d.weaverNo) submittedWeaverNos.add(d.weaverNo);
          }
        }
        if (opts?.singleWeaverId && res.dispatchedWeavers > 0 && (!res.details || res.details.length === 0)) {
          submittedWeaverIds.add(opts.singleWeaverId);
        }
        if (submittedWeaverIds.size > 0 || submittedWeaverNos.size > 0) {
          for (const wid of submittedWeaverIds) this.urgentBlockedWeaverDateById.delete(wid);
          this.exceptions = this.exceptions.filter(
            (e) =>
              !(
                (e.kind === "awaiting_confirm" || e.kind === "freight_over_limit" || e.kind === "dispatch_blocked") &&
                ((e.weaverId && submittedWeaverIds.has(e.weaverId)) || (e.weaverNo && submittedWeaverNos.has(e.weaverNo)))
              ),
          );
        }
      }
      const blockedDetails = (res.details ?? []).filter((d) => d.outcome === "blocked");
      const isCleanDispatchWave =
        !opts?.dryRunReset &&
        !res.haltedEarly &&
        res.blockedExceptions === 0 &&
        blockedDetails.length === 0 &&
        !(res.unresolvedWaybillOrderIds?.length) &&
        !this.abortRequested &&
        !this.riskPaused;
      if (isCleanDispatchWave && !opts?.singleWeaverId && !(opts?.weaverIds?.length) && !opts?.urgentOnly) {
        this.exceptions = this.exceptions.filter(
          (e) =>
            !(
              e.kind === "dispatch_blocked" &&
              e.sourcePhase !== "reconciling" &&
              e.sourcePhase !== "auto_reship" &&
              !e.title.includes("未回传运单")
            ) &&
            !(e.kind === "daily_slot_exhausted" && !e.detail.includes("（reconcile）")),
        );
        this.syncHeartbeatAfterCriticalClear();
        if (submitMode === "full_auto") {
          const doneMs = this.nowFn();
          const doneDateKey = formatCstYmd(doneMs);
          const doneHm = formatCstHm(doneMs);
          const morningTime = this.config.morningDispatchTimeCst ?? "10:30";
          const dispatchTime = this.config.dispatchTimeCst ?? "15:30";
          const shipPolicy = this.cloudSettings?.doudian?.shipPolicy ?? "manual";
          let schedChanged = false;
          let slotFailuresChanged = false;
          if (doneHm >= dispatchTime) {
            if (this.dailySuccessDateKeys.dispatch !== doneDateKey) {
              this.dailySuccessDateKeys.dispatch = doneDateKey;
              schedChanged = true;
            }
            if (this.dailySlotFailures.dispatch) {
              delete this.dailySlotFailures.dispatch;
              slotFailuresChanged = true;
            }
            this.missedDispatchCatchupNextRetryAt = 0;
            this.missedDispatchCatchupFailures = { dateKey: "", count: 0 };
            this.missedCatchupExhaustedDateKey = undefined;
          } else if (shipPolicy === "dual" && doneHm >= morningTime) {
            if (this.dailySuccessDateKeys.morning_dispatch !== doneDateKey) {
              this.dailySuccessDateKeys.morning_dispatch = doneDateKey;
              schedChanged = true;
            }
            if (this.dailySlotFailures.morning_dispatch) {
              delete this.dailySlotFailures.morning_dispatch;
              slotFailuresChanged = true;
            }
          }
          if (slotFailuresChanged) this.persistDailySlotFailures();
          if (schedChanged) this.persistDailySchedule();
        }
      }
      if (res.blockedExceptions > 0 || blockedDetails.length > 0) {
        if (blockedDetails.length > 0) {
          for (const d of blockedDetails) {
            const wLabel = d.weaverNo || d.weaverId || "未知织女";
            const isFreightOverLimit =
              d.blockKind === "freight_over_limit" ||
              /运费.*超过?上限|freight_over_limit|单包运费/i.test(d.reason ?? "");
            this.pushException({
              kind: isFreightOverLimit ? "freight_over_limit" : "dispatch_blocked",
              severity: "warn",
              title: isFreightOverLimit ? `织女 ${wLabel} 运费超限待拍板` : `织女 ${wLabel} 发件受阻被拦停`,
              detail: d.reason ?? (isFreightOverLimit ? "预估单包运费超过上限，请核准放行或跳过。" : "请核查退单、地址唯一性或单包运费上限。"),
              weaverId: d.weaverId,
              ...(d.weaverNo ? { weaverNo: d.weaverNo } : {}),
              ...(isFreightOverLimit && d.suggestedFreightFen !== undefined ? { suggestedFreightFen: d.suggestedFreightFen } : {}),
              ...(d.failedOrderIds?.length ? { orderIds: [...d.failedOrderIds] } : {}),
            });
          }
        } else {
          this.pushException({
            kind: "dispatch_blocked",
            severity: "warn",
            title: `本波发件有 ${res.blockedExceptions} 位织女被 5 重安全锁拦停`,
            detail: "请核查退单、地址唯一性或单包运费上限。",
          });
        }
        const blockedSummary = blockedDetails.map((d) => `${d.weaverNo || d.weaverId}: ${d.reason ?? "受阻"}`).join("；");
        const blockedEntityKey = blockedDetails.map((d) => `${d.weaverId || d.weaverNo}:${d.blockKind ?? "blocked"}`).sort().join(",") || `count:${res.blockedExceptions}`;
        this.notifyHumanAlert("dispatch_blocked", "无限天真 · 发件波次有拦停项", `成功 ${res.dispatchedWeavers} 人，拦截 ${Math.max(res.blockedExceptions, blockedDetails.length)} 人（${blockedSummary.slice(0, 80) || "请在总控台查看"}）`, "warn", blockedEntityKey);
      }
      const awaitingIds = res.awaitingConfirmWeaverIds?.length
        ? res.awaitingConfirmWeaverIds
        : res.awaitingConfirmWeaverId
          ? [res.awaitingConfirmWeaverId]
          : [];
      if (awaitingIds.length > 0) {
        for (const wid of awaitingIds) {
          const hit = (res.details ?? []).find((d) => d.weaverId === wid);
          const wLabel = hit?.weaverNo ?? wid;
          this.pushException({
            kind: "awaiting_confirm",
            severity: "warn",
            title: `已为 ${wLabel} 完成 5 锁预检，等待人工确认发出`,
            detail: "这位织女的单子有撞单风险，系统已完成 5 锁预检但不会自动提交，请在总控台点「确认发出」后自动发件并回传运单。",
            weaverId: wid,
            ...(hit?.weaverNo ? { weaverNo: hit.weaverNo } : {}),
          });
        }
        this.notifyHumanAlert("awaiting_confirm", "无限天真 · 撞单风险待确认发出", `有 ${awaitingIds.length} 位织女的单子存在撞单风险，已完成 5 锁预检，请在总控台点「确认发出」后自动发件并回传运单`, "warn", [...awaitingIds].sort().join(","));
      }
      if (res.unresolvedWaybillOrderIds && res.unresolvedWaybillOrderIds.length > 0) {
        const unresolvedIds = [...res.unresolvedWaybillOrderIds];
        this.pushException({
          kind: "dispatch_blocked",
          severity: "warn",
          title: `部分已发订单未回传运单，请点对账（${unresolvedIds.length} 笔）`,
          detail: `以下已发订单暂未在包裹中心回读到运单号，请点击「现在对账」补回：${unresolvedIds.join("、")}`,
          sourcePhase: "reconciling",
          orderIds: unresolvedIds,
          evidenceCopy: unresolvedIds.join("\n"),
        });
        this.notifyHumanAlert("waybill_unresolved", "无限天真 · 部分已发订单未回传运单", `有 ${unresolvedIds.length} 笔已发订单（${unresolvedIds.slice(0, 3).join("、")}）未回传运单，请点击「现在对账」`, "warn", [...unresolvedIds].sort().slice(0, 5).join(","));
      }
      if (!opts?.dryRunReset && res.dispatchedWeavers > 0) {
        this.notifyHumanAlert(
          "dispatch_done",
          "无限天真 · 自动发件完成",
          `本波成功发件 ${res.dispatchedWeavers} 位织女，回传运单 ${res.capturedWaybills} 笔，拦截 ${res.blockedExceptions} 项`,
          "info",
        );
      }
      if (!opts?.dryRunReset && !this.riskPaused && !this.isAborting()) {
        await this.runAutoReshipIfEligible(submitMode, token);
      }
      this.log("ok", `发件波次完成：成功 ${res.dispatchedWeavers} 人，回读运单 ${res.capturedWaybills} 笔，拦截 ${res.blockedExceptions} 项`);
      return res;
    });
  }

  async reconcileParcelsAndBills(): Promise<ParcelsReconcileResult> {
    if (!this.running && !this.riskProbeInFlight) this.assertNotRiskPaused("reconcile");
    return this.runExclusive("reconciling", "正在旁路对账包裹揽收与双笔运费账单...", async () => {
      const res = await this.opts.adapter.reconcileParcelsAndBills();
      this.lastReconcile = res;
      this.clearResolvedDispatchWalCardsIfDiskClean();
      if (Number(res.billCasConflictCount ?? 0) === 0 && Number(res.parcelCasConflictCount ?? 0) === 0 && !this.abortRequested && !this.riskPaused) {
        const doneMs = this.nowFn();
        const doneDateKey = formatCstYmd(doneMs);
        if (shouldMarkReconcileDayDone(doneMs, this.config.reconcileTimeCst)) {
          const hadReconcileFailure = Boolean(this.dailySlotFailures.reconcile);
          delete this.dailySlotFailures.reconcile;
          if (hadReconcileFailure) this.persistDailySlotFailures();
          if (this.dailySuccessDateKeys.reconcile !== doneDateKey) {
            this.dailySuccessDateKeys.reconcile = doneDateKey;
            this.persistDailySchedule();
          }
        }
        this.exceptions = this.exceptions.filter((e) => !(e.kind === "daily_slot_exhausted" && e.detail.includes("（reconcile）")) && !(e.kind === "dispatch_blocked" && e.title.includes("未回传运单")));
        this.syncHeartbeatAfterCriticalClear();
      }
      this.notifyHumanAlert("reconcile_done", "无限天真 · 包裹与运费对账完成", `新实揽 ${res.newlyPickedUp}，签收 ${res.newlySigned}，异常 ${res.anomaliesReported}，回填运费 ${res.billsReconciled}`, "info");
      this.log("ok", `包裹与运费对账完成：新实揽 ${res.newlyPickedUp}，签收 ${res.newlySigned}，仅待揽 ${res.pickupScheduledOnly}，异常 ${res.anomaliesReported}，回填运费 ${res.billsReconciled}`);
      return res;
    });
  }

  async prepareWeaverAddressSync(action: WeaverAddressSyncAction): Promise<WeaverAddressSyncResult> {
    this.assertNotRiskPaused("address_sync");
    return this.runExclusive(
      "address_sync",
      action.kind === "prefill_new" ? `正在预填织女新址 ${action.alias ?? action.weaverId}...` : `正在 3 锁核验旧址 ${action.weaverNo}...`,
      async (token) => {
        if (!String(action.kind).startsWith("verify_")) {
          await this.ensureCloudEnvStageResolved();
          const weaverNos = [...new Set([
            String(action.weaverNo ?? "").trim(),
            "alias" in action ? (extractWeaverShortCode(action.alias ?? "") ?? "") : "",
          ].filter(Boolean))];
          this.assertEngineWriteAllowed("address_sync", {
            ...(weaverNos.length > 0 ? { target: { weaverNos } } : {}),
          });
        }
        const res = await this.opts.adapter.prepareWeaverAddressSync(action, { lockToken: token });
        this.log(
          res.readyForSmsInput || res.syncedDirectly || res.safeToDelete ? "ok" : "warn",
          action.kind === "prefill_new"
            ? res.syncedDirectly ? "抖店新址已通过接口直接创建完成" : res.readyForSmsInput ? "抖店新址弹窗已预填完毕，等待运营输入短信验证码" : `新址预填拦截：${res.blockReason ?? "失败"}`
            : res.safeToDelete ? `旧址 ${action.weaverNo} 通过 3 重安全锁，可安全删除` : `旧址 ${action.weaverNo} 禁止删除：${res.blockReason ?? "未过 3 锁"}`,
        );
        return res;
      },
    );
  }

  async runSelfCheck(opts: { mode?: SelfCheckMode; force?: boolean; queueSnapshot?: TaskQueueSnapshot; healedNotes?: string[]; nowFn?: () => number } = {}): Promise<SelfCheckReport> {
    const mode: SelfCheckMode = opts.mode === "full" ? "full" : "light", nowFn = opts.nowFn ?? Date.now;
    const hasHeals = Array.isArray(opts.healedNotes) && opts.healedNotes.length > 0;
    if (mode === "light" && !opts.force && !hasHeals && this.lastSelfCheck) {
      const ttl = this.lastSelfCheck.status === "green" ? LIGHT_SELF_CHECK_COOLDOWN_MS : this.lastSelfCheck.status === "yellow" ? LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS : 0;
      if (ttl > 0 && nowFn() - this.lastSelfCheck.checkedAt < ttl) return { ...this.lastSelfCheck, fromCache: true };
    }
    return this.runExclusive(
      "self_check",
      mode === "full" ? "正在执行寄件全量自检（L1-L4 含真单演练）..." : "正在执行开屏寄件轻量自检（L1-L3）...",
      async (token) => {
        const activeDoudianRiskPause = this.riskPaused && this.riskPaused.source !== "cloud" ? this.riskPaused : undefined;
        const selfCheckDriver: DoudianEgoCdpDriver = activeDoudianRiskPause
          ? new Proxy(this.opts.egoDriver, {
              get(target, prop, receiver) {
                if (prop === "probeSessionAndAddressBook") {
                  return async () => ({
                    pageUrl: "",
                    finalUrl: "",
                    authRedirected: activeDoudianRiskPause.kind === "auth_expired",
                    captchaDetected: activeDoudianRiskPause.kind !== "auth_expired",
                    addressBook: { normalAddressCount: 0, addAddressBlockedToday: false, addresses: [] },
                  });
                }
                const value = Reflect.get(target, prop, receiver);
                return typeof value === "function" ? value.bind(target) : value;
              },
            })
          : this.opts.egoDriver;
        const report = await runWorkstationSelfCheck({
          mode, channelDriver: this.config.channelDriver, getChannelDriver: () => this.config.channelDriver,
          getDoudianShopId: () => this.config.doudianShopId, usesBrowserForDispatch: this.usesBrowserForDispatch,
          hasCloudToken: this.hasCloudCredentials(), cloud: this.cloud, egoDriver: selfCheckDriver,
          syncCloudSettings: async () => {
            const prevDriver = this.config.channelDriver, prevSettings = JSON.stringify(this.cloudSettings ?? null);
            const snap = await this.syncCloudSettings();
            if (!snap) return { drifted: false, synced: false };
            const driverChanged = this.config.channelDriver !== prevDriver;
            return {
              drifted: driverChanged || (prevSettings !== "null" && prevSettings !== JSON.stringify(this.cloudSettings ?? null)),
              synced: true, ...(driverChanged ? { note: `已自动同步渠道驱动至 ${this.config.channelDriver}` } : {}),
            };
          },
          sendCloudHeartbeat: () => this.sendCloudHeartbeat(),
          queueSnapshot: opts.queueSnapshot,
          activeCriticalExceptionCount: this.exceptions.filter((e) => e.severity === "critical" && e.kind !== "auth_expired" && e.kind !== "captcha").length,
          healedNotes: opts.healedNotes, nowFn,
          riskPaused: this.riskPaused ?? null,
          lockToken: token,
        });
        this.lastSelfCheck = report;
        let hitRiskInCheck = false;
        for (const item of report.items) {
          if (item.status !== "fail") continue;
          const rk = classifyRiskOrAuthError(`${item.summary} ${item.detail ?? ""}`);
          if (rk) {
            hitRiskInCheck = true;
            if (!activeDoudianRiskPause) {
              this.tripRisk(rk.kind, item.detail ? `${item.summary}（${item.detail}）` : item.summary, {
                ...(rk.source === "cloud" ? { title: "运营后台登录已过期，自动任务已暂停" } : {}),
                pauseOpts: { source: rk.source, triggerSource: `self_check_${item.id}` },
                skipPauseIfAlreadyPaused: true,
              });
            }
            break;
          }
        }
        if (!hitRiskInCheck && !activeDoudianRiskPause) {
          if (this.riskPaused && !this.riskPaused.manualOnly && report.status === "green") {
            this.clearRiskPause("auto_probe", { deferWake: true });
          } else if (!this.riskPaused) {
            const hadStaleRiskEx = this.exceptions.some((e) => e.kind === "auth_expired" || e.kind === "captcha");
            if (hadStaleRiskEx) {
              this.exceptions = this.exceptions.filter((e) => e.kind !== "auth_expired" && e.kind !== "captcha");
            }
          }
        }
        this.log(report.status === "green" ? "ok" : report.status === "yellow" ? "warn" : "error", `寄件自检完成（${mode === "full" ? "全量 L1-L4" : "轻量 L1-L3"}）：${report.summaryText}（${report.durationMs}ms）`);
        return report;
      },
    );
  }
}

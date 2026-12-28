import {
  classifyWorkstationFault,
  type ChannelDriverKind,
  type DispatchWaveResult,
  type DoudianDeltaProbeSnapshot,
  type DoudianExportReportKind,
  type DoudianGoldenTemplateTarget,
  type DoudianListingDraftSpec,
  type DoudianOutboundOrderId,
  type DoudianShopProfile,
  type EnvStage,
  type FrontierPushEvent,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type WorkstationRuntimeMode,
  type WorkstationSyncMode,
} from "@wxtz/shared";
import type { WorkstationAlertNotifier } from "../alertNotifier.ts";
import type { BrowserLockToken, BrowserSession } from "../browserSession.ts";
import type { SalesChannelAdapter } from "../channelRouter.ts";
import type { CsvHotFolderScanResult } from "../csvHotFolder.ts";
import type { DoudianEgoCdpDriver, ReadonlyAuditSummary, WorkstationCloudClient } from "../drivers/egoCdpDriver.ts";
import type { ActiveShopProfileSnapshot, DoudianOutboundWriteAction, LiveDoudianWriteTarget, RiskForensicsStore } from "../ego/riskForensics.ts";
import { errMsg } from "../fsUtils.ts";
import type { SelfCheckReport } from "../selfCheck.ts";
import type { DispatchWalStuckEntry, PersistedDailySchedule, PersistedDailySlotFailures, PersistedWorkstationBlastState } from "../stateStore.ts";
import type { WorkstationDispatchWaveOptions } from "../writers/dispatchWriter.ts";
import type { AddressAutoSyncState } from "./addressAutoSync.ts";

export type WorkstationAutopilotMode = "assist_fill" | "confirm_once" | "full_auto";

export interface WorkstationExceptionCard {
  id: string;
  kind:
    | "auth_expired" | "captcha" | "making_refund_alert" | "dispatch_blocked" | "dispatch_ready"
    | "awaiting_confirm" | "freight_over_limit" | "dispatch_wal_stuck" | "daily_slot_exhausted"
    | "browser_disconnected" | "restart_storm" | "stock_mismatch" | "listing_fallback"
    | "tax_redline" | "system_error";
  severity: "critical" | "warn";
  title: string;
  detail: string;
  createdAt: number;
  sourcePhase?: WorkstationStateSnapshot["phase"] | "auto_reship";
  externalOrderId?: string;
  evidenceCopy?: string;
  fallbackXlsxAction?: "product" | "stock";
  skuCode?: string;
  weaverId?: string;
  weaverNo?: string;
  checkpointKey?: string;
  suggestedFreightFen?: number;
  orderIds?: string[];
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
  alertWebhookUrl?: string;
  alertWebhookEnabled?: boolean;
  prodEndpointLocked?: boolean;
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
  runtimeMode: WorkstationRuntimeMode;
  activeShopProfile: ActiveShopProfileSnapshot;
  shopProfiles?: Record<string, DoudianShopProfile>;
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
  lastHotFolderScan?: CsvHotFolderScanResult;
  lastSelfCheck?: SelfCheckReport;
  lastReadonlySweepAt?: number;
  lastReadonlySweep?: ReadonlyAuditSummary;
  lastOrderPull?: OrdersPullResult;
  lastStockSync?: StockSyncResult;
  lastDispatch?: DispatchWaveResult;
  lastReconcile?: ParcelsReconcileResult;
  lastAlertDelivery?: { kind: string; sent: boolean; provider?: string; statusCode?: number; error?: string; at: number };
  exceptions: WorkstationExceptionCard[];
  recentLogs: WorkstationLogEntry[];
}

export interface AutoReshipTasksResult {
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

export type EgoDriverWithR3Extensions = DoudianEgoCdpDriver & {
  executeAutoReshipTasks?: (opts?: {
    shouldAbort?: () => boolean;
    assertWriteAllowed?: (action: "cancel_pickup" | "dispatch_submit", weaverNo: string) => void;
    checkSameCloudEnv?: () => boolean;
    lockToken?: BrowserLockToken;
  }) => Promise<AutoReshipTasksResult>;
  cancelScheduledPickup(params: { externalOrderId: DoudianOutboundOrderId; trackingNo?: string; weaverNo?: string; lockToken: BrowserLockToken }): ReturnType<DoudianEgoCdpDriver["cancelScheduledPickup"]>;
};

export const RISK_RECOVERY_BACKOFF_MS = [60_000, 120_000, 300_000] as const;
export const RISK_RECOVERY_LONG_INTERVAL_MS = 15 * 60_000;
export const MAX_AUTO_RISK_PROBES = 5;
export const DAILY_RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export const MAX_DAILY_SLOT_FAILURES = 3;
export const AUTO_OVERFLOW_STICKY_MS = 6 * 60 * 60_000;
export const CLOUD_SETTINGS_REFRESH_MS = 5 * 60_000;
export const LIGHT_SELF_CHECK_YELLOW_COOLDOWN_MS = 60_000;
export const CLOUD_HEARTBEAT_INTERVAL_MS = 5 * 60_000;
export const URGENT_RELAY_CHECK_INTERVAL_MS = 10 * 60_000;
export const PENDING_EXPORT_TASK_TTL_MS = 30 * 60_000;
export const BROWSER_DISCONNECT_ALERT_THRESHOLD = 3;
export const VALID_TIME_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const EXPORT_REPORT_KINDS: readonly DoudianExportReportKind[] = ["orders", "aftersales", "parcels", "shipping_bills"];
export const DAILY_SCHEDULE_SLOTS: readonly DailyScheduleSlot[] = ["reconcile", "morning_dispatch", "dispatch"];

export const BOOL_CONFIG_KEY_SET: ReadonlySet<keyof WorkstationConfig> = new Set([
  "autopilotEnabled", "enableAutoStockCruise", "onlinePostDirectRpc", "enableFrontierPush",
  "autoCancelUnpickedRefunds", "autoSkipBadAddress", "autoResumeAfterVerify",
  "autoReconcileDaily", "desktopNotifyEnabled", "alertWebhookEnabled", "prodEndpointLocked",
]);
export const TIME_CST_CONFIG_KEY_SET: ReadonlySet<keyof WorkstationConfig> = new Set(["reconcileTimeCst", "morningDispatchTimeCst", "dispatchTimeCst"]);
export const POS_INT_CONFIG_KEY_SET: ReadonlySet<keyof WorkstationConfig> = new Set(["syncIntervalMin", "maxFreightFen"]);
export const SELF_CHECK_RELEVANT_KEYS: ReadonlySet<keyof WorkstationConfig> = new Set([
  "channelDriver", "doudianShopId", "cloudEndpointUrl", "cloudAdminToken",
  "primaryCarrier", "fallbackCarrier", "maxFreightFen", "onlinePostDirectRpc", "syncMode",
]);

export const isPosNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
export const isNotFoundErr = (err: unknown): boolean =>
  (err !== null && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "NOT_FOUND") ||
  /\[?NOT_FOUND\]?|Unknown cloud action/i.test(errMsg(err));

export function classifyRiskOrAuthError(errOrText: unknown): { kind: "auth_expired" | "captcha"; source: "doudian" | "cloud" } | null {
  const { code } = classifyWorkstationFault(errOrText);
  switch (code) {
    case "CLOUD_AUTH_EXPIRED": return { kind: "auth_expired", source: "cloud" };
    case "DOUDIAN_AUTH_EXPIRED": return { kind: "auth_expired", source: "doudian" };
    case "DOUDIAN_RISK_CHALLENGE":
    case "DOUDIAN_RATE_LIMITED": return { kind: "captcha", source: "doudian" };
    case "CDP_BROWSER_DISCONNECTED":
    case "CDP_EVAL_TIMEOUT":
    case "WRITE_FIREWALL_BLOCKED":
    case "WORKSTATION_BUSY":
    case "ABORTED":
    case "BIZ_VALIDATION":
    case "TRANSIENT_OR_UNKNOWN": return null;
    default: { const _exhaustive: never = code; return _exhaustive; }
  }
}

export type DailyScheduleSlot = "reconcile" | "morning_dispatch" | "dispatch";
export type DailySchedulePersist = PersistedDailySchedule;
export type DailySlotFailureState = { dateKey: string; failures: number; nextRetryAt: number; exhaustedLogged?: boolean };
export type RiskPauseOpts =
  | string
  | { source?: "doudian" | "cloud"; exportPageUrl?: string; triggerSource?: string; triggerPath?: string; pageUrl?: string; verifyType?: string; screenshotPath?: string; manualOnly?: boolean };

export interface WorkstationAutopilotEngineOptions {
  adapter: SalesChannelAdapter;
  egoDriver: DoudianEgoCdpDriver;
  cloud?: WorkstationCloudClient;
  alertNotifier?: WorkstationAlertNotifier;
  browserSession?: BrowserSession;
  initialConfig?: Partial<WorkstationConfig>;
  initialDailySchedule?: DailySchedulePersist;
  initialDailySlotFailures?: PersistedDailySlotFailures;
  initialCloudSettings?: CloudWorkstationSettings;
  initialDeltaProbe?: DoudianDeltaProbeSnapshot;
  initialProcessedCsvHashes?: Record<string, number>;
  initialExportCooldowns?: Partial<Record<DoudianExportReportKind, number>>;
  initialPendingExportTasks?: Partial<Record<DoudianExportReportKind, string>>;
  initialPendingExportTaskMeta?: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  initialRiskPaused?: WorkstationStateSnapshot["riskPaused"];
  initialLastAutoStockCruiseAt?: number;
  initialLastSyncedTargetStockBySku?: Record<string, number>;
  initialBlastBreakerState?: PersistedWorkstationBlastState;
  onBlastBreakerStatePersist?: (next: PersistedWorkstationBlastState) => void;
  onStateChange?: (snap: WorkstationStateSnapshot) => void;
  onConfigPersist?: (cfg: WorkstationConfig) => void;
  onShopProfilesPersist?: (next: Record<string, DoudianShopProfile>) => void;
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
  defaultHotFolderDir?: string;
  onIdle?: () => void;
  onStop?: () => void;
  nowFn?: () => number;
  usesBrowserForDispatch?: boolean;
  forensics?: RiskForensicsStore;
  doudianOrigin?: string;
  shopProfiles?: Readonly<Record<string, DoudianShopProfile>>;
  deferAutostart?: boolean;
}

export interface EngineMutableState {
  config: WorkstationConfig; cloud?: WorkstationCloudClient;
  running: boolean; abortRequested: boolean; manualStopped: boolean; lastRunAborted: boolean; disposed: boolean;
  activeRunCloudEndpointUrl?: string; activeRunEnvStage?: EnvStage; activeRunDoudianShopId?: string; resolvedCloudEnvStage?: EnvStage; activeCancelPickupWeaverNo?: string;
  riskProbeInFlight: boolean; pendingCloudTokenRecovery: boolean; riskRecoveryAutoProbes: number; riskProbeExhaustedAlerted: boolean;
  frontierPollInFlight: boolean; frontierPollPromise?: Promise<void>; hotFolderScanPromise?: Promise<CsvHotFolderScanResult>; lastOverflowAt: number;
  activeRunPromise?: Promise<unknown>; browserRecoveryPromise?: Promise<unknown>;
  pendingFrontierExportWake: boolean; pendingFrontierAftersaleWake: boolean; pendingFrontierOrderWake: boolean; frontierDeferredTimer?: NodeJS.Timeout;
  consecutiveBrowserFailures: number; consecutiveDeferredUnpairedScans: number;
  dailySlotFailures: Partial<Record<DailyScheduleSlot, DailySlotFailureState>>;
  phase: WorkstationStateSnapshot["phase"]; currentTaskText: string;
  cloudSettings?: CloudWorkstationSettings; lastCloudSettingsSyncedAt: number;
  riskPaused?: WorkstationStateSnapshot["riskPaused"];
  lastDeltaProbe?: DoudianDeltaProbeSnapshot; lastSyncedDeltaProbe?: DoudianDeltaProbeSnapshot;
  frontierStatus: NonNullable<WorkstationStateSnapshot["frontierStatus"]>;
  lastHotFolderScan?: CsvHotFolderScanResult; processedCsvHashes: Record<string, number>;
  exportCooldownUntil: Partial<Record<DoudianExportReportKind, number>>;
  pendingExportTasks: Partial<Record<DoudianExportReportKind, string>>;
  pendingExportTaskMeta: Partial<Record<DoudianExportReportKind, { taskId: string; createdAt: number }>>;
  hasPendingAutoCancelRetry: boolean; cloudHasPendingCancelPickup: boolean;
  lastSelfCheck?: SelfCheckReport; lastReadonlySweepAt?: number; lastReadonlySweep?: ReadonlyAuditSummary;
  lastOrderPull?: OrdersPullResult; lastStockSync?: StockSyncResult; lastDispatch?: DispatchWaveResult; lastReconcile?: ParcelsReconcileResult;
  lastAlertDelivery?: WorkstationStateSnapshot["lastAlertDelivery"];
  lastHeartbeatHadCriticalHalt: boolean; lastHeartbeatHadPendingHumanConfirm: boolean; lastHeartbeatHadAlertDeliveryFailure: boolean; consecutiveCloudHeartbeatFailures: number;
  exceptions: WorkstationExceptionCard[]; recentLogs: WorkstationLogEntry[]; stashedProdExceptions: WorkstationExceptionCard[] | null;
  timer?: NodeJS.Timeout; dailyClockTimer?: NodeJS.Timeout; frontierTimer?: NodeJS.Timeout; riskRecoveryTimer?: NodeJS.Timeout; heartbeatTimer?: NodeJS.Timeout; riskClearedDailyTimer?: NodeJS.Timeout;
  lastFrontierCruiseWakeAt: number; lastFrontierAftersaleWakeAt: number; lastAutoStockCruiseAt: number; nextAutoStockCruiseAt: number;
  lastSyncedTargetStockBySku: Map<string, number>;
  dailySuccessDateKeys: Partial<Record<DailyScheduleSlot, string>>;
  dailyAnnouncedDateKeys: Partial<Record<"morning_dispatch" | "dispatch", string>>;
  lastMissedDispatchCatchupDateKey?: string; lastMissedDispatchAnnouncedDateKey?: string;
  missedDispatchCatchupNextRetryAt: number; missedDispatchCatchupFailures: { dateKey: string; count: number }; missedCatchupExhaustedDateKey?: string;
  lastUrgentRelayCheckAt: number; lastUrgentAnnouncedSignature?: string;
  urgentRelayFailures: { dateKey: string; count: number; nextRetryAt: number }; urgentRelayExhaustedDateKey?: string;
  urgentBlockedWeaverDateById: Map<string, string>; cancelPickupCooldownUntil: Map<string, number>; lastDesktopNotifyAtByKind: Map<string, number>;
  addressAutoSyncState: AddressAutoSyncState; initialCruiseCompleted: boolean;
}

export interface EngineDefaultScheduleTimes { reconcile: string; morningDispatch: string; dispatch: string; }

export interface EngineDeps {
  opts: WorkstationAutopilotEngineOptions; nowFn: () => number; engineCreatedAt: number;
  usesBrowserForDispatch: boolean; doudianOrigin?: string; alertNotifier: WorkstationAlertNotifier;
  browserSession: BrowserSession; defaultScheduleTimes: EngineDefaultScheduleTimes;
}

export interface EngineContext {
  st: EngineMutableState; deps: EngineDeps;
  log(level: WorkstationLogEntry["level"], text: string): void;
  pushException(item: Omit<WorkstationExceptionCard, "id" | "createdAt">): void;
  notifyHumanAlert(kind: string, title: string, message: string, severity?: "info" | "warn" | "critical", entityKey?: string): void;
  emit(): void; hasCloudCredentials(): boolean; isRunning(): boolean; isAborting(): boolean;
  getCloudEnvStage(): EnvStage; getConfig(): WorkstationConfig;
  getShopProfiles(): Readonly<Record<string, DoudianShopProfile>>;
  getShopBindings(): Readonly<Record<string, string>>;
  getObservedShopId(): string | undefined;
  getEffectiveGoldenTemplate(logicalShopId?: string): DoudianGoldenTemplateTarget;
  resolveListingDraftTemplate(spec: DoudianListingDraftSpec): DoudianListingDraftSpec;
  ensureLiveShopIdentity(contextLabel: string, token?: BrowserLockToken): Promise<void>;
  recordOverviewEnvStage(overview: unknown, expectedEndpoint?: string): void;
  syncHeartbeatAfterCriticalClear(): void; fireOnIdleIfReady(wasAborted?: boolean): void;
  runExclusive<T>(phase: WorkstationStateSnapshot["phase"], taskText: string, fn: (token: BrowserLockToken) => Promise<T>, opts?: { suppressOnIdleOnSuccess?: boolean }): Promise<T>;
  tripRisk(kind: "captcha" | "auth_expired", detail: string, opts?: { title?: string; pauseReason?: string; externalOrderId?: string; pauseOpts?: RiskPauseOpts; skipPauseIfAlreadyPaused?: boolean }): void;
  setRiskPause(kind: "captcha" | "auth_expired", reason: string, optsOrExportUrl?: RiskPauseOpts): void;
  clearRiskPause(recoveryMethod?: "auto_probe" | "manual_resume", opts?: { deferWake?: boolean }): void;
  sendCloudHeartbeat(): Promise<boolean>; runPendingAutoCancelsExclusive(): Promise<void>;
  pruneCancelPickupCooldowns(nowMs?: number): void; saveDeltaProbe(snap: DoudianDeltaProbeSnapshot): void;
  syncCloudSettings(syncedAtMs?: number): Promise<CloudWorkstationSettings | null>;
  tickDailySchedule(nowMs?: number, opts?: { requireInitialCruise?: boolean }): Promise<{ triggered: "reconcile" | "dispatch" | "none" }>;
  runOrdersAndStockCruise(opts?: { pullOnly?: boolean; forceFull?: boolean }): Promise<{ orders: OrdersPullResult; stock?: StockSyncResult }>;
  runSafeStockCruise(opts?: { horizonDays?: number; shareWeights?: Record<string, number> }): Promise<StockSyncResult>;
  executeDispatchWave(opts?: WorkstationDispatchWaveOptions & { dryRunReset?: boolean }): Promise<DispatchWaveResult>;
  reconcileParcelsAndBills(): Promise<ParcelsReconcileResult>;
  processPendingAutoCancels(token: BrowserLockToken, pendingCancelIds?: readonly string[]): Promise<void>;
  runAutoReshipIfEligible(effectiveMode?: WorkstationAutopilotMode, lockToken?: BrowserLockToken): Promise<AutoReshipTasksResult | null>;
  scanCsvHotFolder(opts?: { deferPostIngest?: boolean }): Promise<CsvHotFolderScanResult>;
  resumePendingExportsAndScan(): Promise<void>;
  getValidPendingExportTaskId(reportKind: DoudianExportReportKind, nowMs?: number): string | undefined;
  clearResolvedDispatchWalCardsIfDiskClean(): void; persistDailySchedule(): void; persistDailySlotFailures(): void;
  assertNotRiskPaused(actionLabel: string): void; resolveFirewallDoudianOrigin(action?: DoudianOutboundWriteAction): string | undefined;
  ensureCloudEnvStageResolved(): Promise<void>;
  assertEngineWriteAllowed(action: DoudianOutboundWriteAction, opts?: string | { sourceCloudEndpointUrl?: string; sourceEnvStage?: EnvStage; target?: LiveDoudianWriteTarget }): void;
  resetBrowserFailures(): void; recordBrowserFailure(): void; scheduleNextRiskRecoveryProbe(): void;
}

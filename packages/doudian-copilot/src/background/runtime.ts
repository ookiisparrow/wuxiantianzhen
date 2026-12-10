import {
  computeHumanPaceDelayMs, decodeJwtExpMs, isAllowedExternalEndpointUrl, isAuthExpiredError,
  isLocalhostEndpointUrl, isTokenExpiringSoon, redactSensitiveText,
} from "../core/autonomy.ts";
import { AUTH_REDIRECT_ALERT_RE, classifyPageUrl, formatCstHm, getCstDateKey } from "../core/extractors.ts";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION, DEFAULT_COPILOT_SETTINGS, DOUDIAN_PAGE_URLS,
  type AutopilotLogEntry, type AutopilotPhase, type AutopilotRunState, type ContentCommand,
  type CopilotSettings, type DailyProgressRecord, type ExceptionInboxItem, type SupportedDoudianPageKind,
} from "../core/types.ts";

export const SETTINGS_KEY = "wxtz_copilot_settings_v1";
export const DAILY_PROGRESS_KEY = "wxtz_copilot_daily_v1";
export const AUTOPILOT_STATE_KEY = "wxtz_copilot_autopilot_v1";
export const PENDING_BRIDGE_PAIR_KEY = "wxtz_copilot_pending_pair_v1";
export const ALARM_ORDER_SYNC = "wxtz_auto_sync_orders";
export const ALARM_DAILY_CLOCK = "wxtz_daily_clock";

export interface PendingBridgePairRequest {
  pairingCode: string;
  targetEndpointUrl: string;
  currentEndpointUrl: string;
  sourceTabUrl?: string;
  requestedAt: number;
}
export const IDLE_TASK_TEXT = "待命中 · 后台定时自动守护已就绪";
export const CONFIRM_WAIT_LEASE_TTL_MS = 30 * 60_000;

const TRANSIENT_PHASES: ReadonlySet<AutopilotPhase> = new Set([
  "sync_orders", "pre_dispatch_refund_check", "dispatching", "capturing_waybills", "reconciling", "auditing",
]);

export function getSwVersion(): string {
  try { return chrome?.runtime?.getManifest?.()?.version?.trim() || "0.4.0"; } catch { return "0.4.0"; }
}

const initialAutopilotState = (): AutopilotRunState => ({
  swVersion: getSwVersion(), running: false, phase: "idle", currentTaskText: IDLE_TASK_TEXT,
  waveTotalWeavers: 0, waveCompletedWeavers: 0, waveSkippedWeavers: 0, consecutiveFailures: 0,
  stopRequested: false, pendingConfirm: null, exceptions: [], recentLogs: [], liveRefundedOrderIds: [],
});

let liveState: AutopilotRunState = initialAutopilotState();
let hydrationPromise: Promise<AutopilotRunState> | null = null;
let storageWriteTail: Promise<unknown> = Promise.resolve();
let activeWorkflowLock: string | null = null;
let pendingHydratedExpiryExc: ExceptionInboxItem | null = null;
let refreshSessionInFlight: Promise<{ connected: boolean; method: "refresh" | "local_bootstrap" | "none"; settings: CopilotSettings; reason?: string }> | null = null;
let lastAutoRecoverProbeAt = 0;

export function enqueueStorageOp<T>(op: () => Promise<T>): Promise<T> {
  const next = storageWriteTail.then(op, op);
  storageWriteTail = next.then(() => undefined, () => undefined);
  return next;
}

export function tryAcquireWorkflowLockSync(lockName: string): boolean {
  if (activeWorkflowLock !== null) return false;
  activeWorkflowLock = lockName;
  return true;
}

export function releaseWorkflowLock(lockName: string): void {
  if (activeWorkflowLock === lockName) activeWorkflowLock = null;
}

export const getLiveState = (): AutopilotRunState => liveState;
export const isPausedPhase = (p: AutopilotPhase): boolean =>
  p === "paused_captcha" || p === "paused_circuit_breaker" || p === "paused_auth_expired";
export const shouldBlockAlarmForPhase = (p: AutopilotPhase): boolean => isPausedPhase(p) || p === "awaiting_confirm";

export function isPendingConfirmExpired(
  state: Pick<AutopilotRunState, "phase" | "pendingConfirm" | "leaseUntilMs">,
  nowMs: number = Date.now(),
): boolean {
  if (state.phase !== "awaiting_confirm") return false;
  if (!state.pendingConfirm) return true;
  const deadline = typeof state.leaseUntilMs === "number" && Number.isFinite(state.leaseUntilMs)
    ? state.leaseUntilMs
    : state.pendingConfirm.createdAt + CONFIRM_WAIT_LEASE_TTL_MS;
  return nowMs >= deadline;
}

function buildConfirmExpiredException(
  state: Pick<AutopilotRunState, "pendingConfirm" | "queue" | "cursor" | "submittedAny">,
  nowMs: number,
): ExceptionInboxItem {
  const pc = state.pendingConfirm;
  const remaining = Math.max(1, (state.queue?.length ?? 0) - (state.cursor ?? 0));
  const mins = Math.round(CONFIRM_WAIT_LEASE_TTL_MS / 60_000);
  const waybillNote = state.submittedAny ? "（此前已发出的订单可稍后点「手动抓已寄件运单」或等次日早盘自动回流）" : "";
  return {
    id: `confirm_expired:${pc?.weaverId ?? "wave"}`,
    kind: "dispatch_blocked",
    severity: "warn",
    title: `待确认发件超时已自动收尾（${pc?.alias ?? "本波"} 等 ${remaining} 位未发）`,
    detail: `等待人工确认超过 ${mins} 分钟，已自动结束本轮等待以恢复后台定时同步与次日任务；稍后可点「重试这位」或「立即跑一轮自动发件」续发。${waybillNote}`,
    createdAt: nowMs,
    ...(pc ? { weaverId: pc.weaverId, weaverNo: pc.weaverNo } : {}),
    targetPageKind: "online_post",
  };
}

export function canResumeFromResolvedException(
  phase: AutopilotPhase,
  resolved: Pick<ExceptionInboxItem, "id" | "kind"> | undefined,
  remaining: readonly Pick<ExceptionInboxItem, "id" | "kind">[],
): boolean {
  if (!isPausedPhase(phase) || !resolved) return false;
  if (phase === "paused_auth_expired") {
    const isAuth = (e: Pick<ExceptionInboxItem, "id" | "kind">) => e.kind === "auth_expired" || e.id === "auth:expired";
    return isAuth(resolved) && !remaining.some(isAuth);
  }
  if (phase === "paused_captcha") {
    const isCaptcha = (e: Pick<ExceptionInboxItem, "id" | "kind">) => e.kind === "captcha" || e.id.startsWith("captcha:");
    return isCaptcha(resolved) && !remaining.some(isCaptcha);
  }
  if (phase === "paused_circuit_breaker") {
    const isBreaker = (e: Pick<ExceptionInboxItem, "id" | "kind">) =>
      e.id === "system:circuit_breaker" || e.id === "system:pre_dispatch_refund_incomplete";
    return (isBreaker(resolved) || resolved.kind === "system_error") && !remaining.some(isBreaker);
  }
  return false;
}

export function broadcastStateUpdate(): void {
  try { chrome?.runtime?.sendMessage?.({ type: "SP_STATE_UPDATED" })?.catch?.(() => {}); } catch { }
}

async function hydrateFromStorageOnce(): Promise<AutopilotRunState> {
  const saved = (await chrome.storage.local.get(AUTOPILOT_STATE_KEY))[AUTOPILOT_STATE_KEY] as Partial<AutopilotRunState> | undefined;
  if (saved) {
    const phase: AutopilotPhase = saved.phase ?? "idle";
    const now = Date.now();
    const awaitingExpired = phase === "awaiting_confirm" && isPendingConfirmExpired(
      { phase, pendingConfirm: saved.pendingConfirm ?? null, leaseUntilMs: saved.leaseUntilMs },
      now,
    );
    const awaiting = phase === "awaiting_confirm" && Boolean(saved.pendingConfirm) && !awaitingExpired;
    // Cold-starting a fresh MV3 Service Worker can NEVER still have a transient task in flight from a dead SW instance.
    // Waiting on saved.leaseUntilMs would deadlock the sidepanel and alarms forever because hydration is memoized.
    const crashed = Boolean(saved.running) && !awaiting;
    const reset = (crashed && TRANSIENT_PHASES.has(phase)) || awaitingExpired;
    let exceptions = Array.isArray(saved.exceptions) ? [...saved.exceptions] : [];
    let recentLogs = Array.isArray(saved.recentLogs) ? saved.recentLogs.slice(0, 40) : [];
    if (awaitingExpired) {
      const exc = buildConfirmExpiredException(
        { pendingConfirm: saved.pendingConfirm ?? null, queue: saved.queue, cursor: saved.cursor, submittedAny: saved.submittedAny },
        now,
      );
      exceptions = [exc, ...exceptions.filter((e) => e.id !== exc.id)];
      const expiryLog: AutopilotLogEntry = { ts: now, level: "warn", layer: "L3", text: exc.title };
      recentLogs = [expiryLog, ...recentLogs].slice(0, 40);
      pendingHydratedExpiryExc = exc;
    }
    liveState = {
      ...initialAutopilotState(),
      ...saved,
      swVersion: getSwVersion(),
      running: crashed || awaitingExpired ? false : Boolean(saved.running),
      phase: reset ? "idle" : phase,
      currentTaskText: awaitingExpired
        ? "上一轮待确认发件已超时收尾 · 待命中"
        : (reset ? IDLE_TASK_TEXT : (saved.currentTaskText || IDLE_TASK_TEXT)),
      leaseUntilMs: crashed || awaitingExpired ? undefined : saved.leaseUntilMs,
      queue: awaitingExpired ? [] : (Array.isArray(saved.queue) ? saved.queue : undefined),
      cursor: awaitingExpired ? 0 : (typeof saved.cursor === "number" ? saved.cursor : undefined),
      workerTabId: typeof saved.workerTabId === "number" ? saved.workerTabId : undefined,
      stopRequested: Boolean(saved.stopRequested),
      pendingConfirm: awaiting ? (saved.pendingConfirm ?? null) : null,
      exceptions,
      recentLogs,
      liveRefundedOrderIds: Array.isArray(saved.liveRefundedOrderIds) ? saved.liveRefundedOrderIds : [],
    };
    if (crashed) {
      try { void chrome?.storage?.local?.set?.({ [AUTOPILOT_STATE_KEY]: liveState }); } catch { }
    }
  } else {
    liveState.swVersion = getSwVersion();
  }
  return liveState;
}

export const ensureHydrated = (): Promise<AutopilotRunState> => (hydrationPromise ??= hydrateFromStorageOnce());

export async function expireStaleAwaitingConfirmIfNeeded(
  nowMs: number = Date.now(),
  opts?: { ignoreLock?: boolean },
): Promise<boolean> {
  await ensureHydrated();
  if (pendingHydratedExpiryExc) {
    const exc = pendingHydratedExpiryExc;
    pendingHydratedExpiryExc = null;
    await persistAutopilotState();
    void notifyOperatorAlert(exc);
    return true;
  }
  if (!opts?.ignoreLock && activeWorkflowLock !== null) return false;
  if (!isPendingConfirmExpired(liveState, nowMs)) return false;
  const exc = buildConfirmExpiredException(liveState, nowMs);
  Object.assign(liveState, {
    running: false,
    phase: "idle",
    pendingConfirm: null,
    queue: [],
    cursor: 0,
    leaseUntilMs: undefined,
    currentTaskText: "上一轮待确认发件已超时收尾 · 待命中",
  });
  const expiryLog: AutopilotLogEntry = { ts: nowMs, level: "warn", layer: "L3", text: exc.title };
  liveState.recentLogs = [expiryLog, ...liveState.recentLogs].slice(0, 40);
  await upsertException(exc, true);
  return true;
}

export function persistAutopilotState(): Promise<void> {
  return enqueueStorageOp(async () => {
    await ensureHydrated();
    const snapshot: AutopilotRunState = {
      ...liveState,
      swVersion: getSwVersion(),
      stopRequested: Boolean(liveState.stopRequested),
      recentLogs: liveState.recentLogs.slice(0, 40),
    };
    await chrome.storage.local.set({ [AUTOPILOT_STATE_KEY]: snapshot });
    broadcastStateUpdate();
  });
}

export async function appendLog(level: AutopilotLogEntry["level"], layer: AutopilotLogEntry["layer"], text: string): Promise<void> {
  await ensureHydrated();
  liveState.recentLogs = [{ ts: Date.now(), level, layer, text }, ...liveState.recentLogs].slice(0, 40);
  await persistAutopilotState();
}

export async function upsertException(
  item: Omit<ExceptionInboxItem, "createdAt"> & { createdAt?: number },
  alertOperator = true,
): Promise<void> {
  await ensureHydrated();
  const full: ExceptionInboxItem = { createdAt: Date.now(), ...item };
  const idx = liveState.exceptions.findIndex((e) => e.id === full.id);
  if (idx < 0) liveState.exceptions = [full, ...liveState.exceptions];
  else liveState.exceptions[idx] = { ...liveState.exceptions[idx]!, ...full };
  await persistAutopilotState();
  if (alertOperator && idx < 0) void notifyOperatorAlert(full);
}

export async function removeException(id: string): Promise<void> {
  await ensureHydrated();
  const prevLen = liveState.exceptions.length;
  liveState.exceptions = liveState.exceptions.filter((e) => e.id !== id);
  if (liveState.exceptions.length !== prevLen) await persistAutopilotState();
}

export async function resolveExceptionState(exceptionId: string): Promise<{ resumed: boolean; state: AutopilotRunState }> {
  await ensureHydrated();
  const resolvedItem = liveState.exceptions.find((e) => e.id === exceptionId);
  await removeException(exceptionId);
  let resumed = false;
  if (canResumeFromResolvedException(liveState.phase, resolvedItem, liveState.exceptions)) {
    Object.assign(liveState, { phase: "idle", consecutiveFailures: 0, currentTaskText: "异常已清除，待命中" });
    await persistAutopilotState();
    resumed = true;
  }
  return { resumed, state: liveState };
}

export async function loadSettings(): Promise<CopilotSettings> {
  const s = ((await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] ?? {}) as Partial<CopilotSettings>;
  const d = DEFAULT_COPILOT_SETTINGS;
  const str = (v: unknown, fb: string, allowEmpty = false) => (typeof v === "string" && (allowEmpty || v.trim()) ? v.trim() : fb);
  const intMin = (v: unknown, min: number, fb: number) => (typeof v === "number" && Number.isFinite(v) && v >= min ? Math.round(v) : fb);
  const hhmm = (v: unknown, fb: string) => (typeof v === "string" && /^\d{2}:\d{2}$/.test(v.trim()) ? v.trim() : fb);
  const adminToken = str(s.adminToken, "", true);
  const storedExp = typeof s.adminTokenExpiresAt === "number" && Number.isFinite(s.adminTokenExpiresAt) ? s.adminTokenExpiresAt : undefined;
  const derivedExp = adminToken ? (storedExp ?? decodeJwtExpMs(adminToken) ?? undefined) : undefined;
  const deviceId = str(s.deviceId, "", true) || undefined;
  const refreshToken = str(s.refreshToken, "", true) || undefined;
  const refreshTokenExpiresAt = typeof s.refreshTokenExpiresAt === "number" && Number.isFinite(s.refreshTokenExpiresAt) ? s.refreshTokenExpiresAt : undefined;
  const rawSchema = typeof s.settingsSchemaVersion === "number" && Number.isFinite(s.settingsSchemaVersion) ? s.settingsSchemaVersion : 1;
  const rawSyncInterval = intMin(s.orderSyncIntervalMin, 3, d.orderSyncIntervalMin);
  const migratedSyncInterval = rawSchema < CURRENT_SETTINGS_SCHEMA_VERSION && rawSyncInterval === 30 ? d.orderSyncIntervalMin : rawSyncInterval;
  const loaded: CopilotSettings = {
    settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
    endpointUrl: str(s.endpointUrl, d.endpointUrl),
    adminToken,
    ...(derivedExp !== undefined ? { adminTokenExpiresAt: derivedExp } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
    doudianShopId: str(s.doudianShopId, d.doudianShopId),
    primaryCarrier: str(s.primaryCarrier, d.primaryCarrier),
    fallbackCarrier: str(s.fallbackCarrier, d.fallbackCarrier, true),
    maxFreightFen: typeof s.maxFreightFen === "number" && Number.isSafeInteger(s.maxFreightFen) && s.maxFreightFen > 0 ? s.maxFreightFen : d.maxFreightFen,
    autopilotEnabled: typeof s.autopilotEnabled === "boolean" ? s.autopilotEnabled : d.autopilotEnabled,
    autopilotMode: s.autopilotMode === "assist_fill" || s.autopilotMode === "confirm_countdown" || s.autopilotMode === "full_auto" ? s.autopilotMode : d.autopilotMode,
    orderSyncIntervalMin: migratedSyncInterval,
    enableAutoStockCap: typeof s.enableAutoStockCap === "boolean" ? s.enableAutoStockCap : d.enableAutoStockCap,
    enableInternalFlagSync: typeof s.enableInternalFlagSync === "boolean" ? s.enableInternalFlagSync : d.enableInternalFlagSync,
    enableZeroHumanAutoReship: typeof s.enableZeroHumanAutoReship === "boolean" ? s.enableZeroHumanAutoReship : d.enableZeroHumanAutoReship,
    enableAutoGuardFix: typeof s.enableAutoGuardFix === "boolean" ? s.enableAutoGuardFix : d.enableAutoGuardFix,
    dispatchTimeCst: hhmm(s.dispatchTimeCst, d.dispatchTimeCst),
    reconcileTimeCst: hhmm(s.reconcileTimeCst, d.reconcileTimeCst),
    minPaceDelayMs: intMin(s.minPaceDelayMs, 1500, d.minPaceDelayMs),
    maxPaceDelayMs: intMin(s.maxPaceDelayMs, 2000, d.maxPaceDelayMs),
    consecutiveFailLimit: intMin(s.consecutiveFailLimit, 1, d.consecutiveFailLimit),
    l1FastModelUrl: str(s.l1FastModelUrl, "", true),
    l1FastModelKey: str(s.l1FastModelKey, "", true),
    l1MinConfidence: typeof s.l1MinConfidence === "number" && s.l1MinConfidence > 0 && s.l1MinConfidence <= 1 ? s.l1MinConfidence : d.l1MinConfidence,
    l2SlowModelUrl: str(s.l2SlowModelUrl, "", true),
    l2SlowModelKey: str(s.l2SlowModelKey, "", true),
    alertWebhookUrl: str(s.alertWebhookUrl, "", true),
  };
  if (rawSchema < CURRENT_SETTINGS_SCHEMA_VERSION && Object.keys(s).length > 0 && migratedSyncInterval !== rawSyncInterval) {
    chrome.storage?.local?.set?.({ [SETTINGS_KEY]: loaded }).catch?.(() => {});
  }
  return loaded;
}

export function saveSettings(patch: Partial<CopilotSettings>): Promise<CopilotSettings> {
  return enqueueStorageOp(async () => {
    const prev = await loadSettings();
    const endpointChanged =
      typeof patch.endpointUrl === "string" &&
      patch.endpointUrl.trim().length > 0 &&
      patch.endpointUrl.trim() !== prev.endpointUrl.trim();
    const next: CopilotSettings = {
      ...prev,
      ...(endpointChanged ? { adminToken: "", adminTokenExpiresAt: undefined, deviceId: "", refreshToken: "", refreshTokenExpiresAt: undefined } : {}),
      ...patch,
      settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION,
    };
    for (const [label, url, req] of [
      ["后台服务地址", next.endpointUrl, true],
      ["L1 快模型接口", next.l1FastModelUrl, false],
      ["L2 慢系统模型接口", next.l2SlowModelUrl, false],
      ["异常推送 Webhook", next.alertWebhookUrl, false],
    ] as const) {
      const clean = url.trim();
      if (!clean) { if (req) throw new Error(`${label}不能为空`); }
      else if (!isAllowedExternalEndpointUrl(clean)) throw new Error(`${label}协议非法：仅允许 https:// 或本机 http://localhost / http://127.0.0.1`);
    }
    if (patch.adminToken !== undefined && patch.adminTokenExpiresAt === undefined) {
      next.adminTokenExpiresAt = decodeJwtExpMs(next.adminToken) ?? undefined;
    }
    const writes: Record<string, unknown> = { [SETTINGS_KEY]: next };
    if (endpointChanged) {
      await ensureHydrated();
      const preservedWorkerTabId = liveState.workerTabId;
      liveState = {
        ...initialAutopilotState(),
        ...(preservedWorkerTabId !== undefined ? { workerTabId: preservedWorkerTabId } : {}),
      };
      writes[AUTOPILOT_STATE_KEY] = { ...liveState, swVersion: getSwVersion() };
      writes[DAILY_PROGRESS_KEY] = {
        dateKey: getCstDateKey(), ordersSyncedCount: 0, refundsBlockedCount: 0, shippedWaybillCount: 0, shippedWeaverIds: [],
      } satisfies DailyProgressRecord;
    }
    await chrome.storage.local.set(writes);
    broadcastStateUpdate();
    return next;
  });
}

export async function loadDailyProgress(nowMs: number = Date.now()): Promise<DailyProgressRecord> {
  const today = getCstDateKey(nowMs);
  const saved = (await chrome.storage.local.get(DAILY_PROGRESS_KEY))[DAILY_PROGRESS_KEY] as Partial<DailyProgressRecord> | undefined;
  const base: DailyProgressRecord = { dateKey: today, ordersSyncedCount: 0, refundsBlockedCount: 0, shippedWaybillCount: 0, shippedWeaverIds: [] };
  if (!saved || saved.dateKey !== today) return base;
  return {
    ...base,
    ...saved,
    dateKey: today,
    ordersSyncedCount: Number(saved.ordersSyncedCount ?? 0),
    refundsBlockedCount: Number(saved.refundsBlockedCount ?? 0),
    shippedWaybillCount: Number(saved.shippedWaybillCount ?? 0),
    shippedWeaverIds: Array.isArray(saved.shippedWeaverIds) ? saved.shippedWeaverIds.map(String) : [],
  };
}

export function saveDailyProgress(patch: Partial<DailyProgressRecord>, nowMs: number = Date.now()): Promise<DailyProgressRecord> {
  return enqueueStorageOp(async () => {
    const cur = await loadDailyProgress(nowMs);
    const next: DailyProgressRecord = {
      ...cur,
      ...patch,
      dateKey: cur.dateKey,
      shippedWeaverIds: Array.isArray(patch.shippedWeaverIds) ? [...new Set(patch.shippedWeaverIds)] : cur.shippedWeaverIds,
    };
    await chrome.storage.local.set({ [DAILY_PROGRESS_KEY]: next });
    broadcastStateUpdate();
    return next;
  });
}

export async function loadPendingBridgePair(): Promise<PendingBridgePairRequest | null> {
  const saved = (await chrome.storage.local.get(PENDING_BRIDGE_PAIR_KEY))[PENDING_BRIDGE_PAIR_KEY] as Partial<PendingBridgePairRequest> | undefined;
  if (!saved || typeof saved.pairingCode !== "string" || typeof saved.targetEndpointUrl !== "string") return null;
  return {
    pairingCode: saved.pairingCode,
    targetEndpointUrl: saved.targetEndpointUrl,
    currentEndpointUrl: typeof saved.currentEndpointUrl === "string" ? saved.currentEndpointUrl : "",
    ...(typeof saved.sourceTabUrl === "string" ? { sourceTabUrl: saved.sourceTabUrl } : {}),
    requestedAt: typeof saved.requestedAt === "number" ? saved.requestedAt : Date.now(),
  };
}

export function savePendingBridgePair(req: PendingBridgePairRequest): Promise<PendingBridgePairRequest> {
  return enqueueStorageOp(async () => {
    await chrome.storage.local.set({ [PENDING_BRIDGE_PAIR_KEY]: req });
    broadcastStateUpdate();
    return req;
  });
}

export function clearPendingBridgePair(): Promise<void> {
  return enqueueStorageOp(async () => {
    if (typeof chrome.storage.local.remove === "function") {
      await chrome.storage.local.remove(PENDING_BRIDGE_PAIR_KEY);
    } else {
      await chrome.storage.local.set({ [PENDING_BRIDGE_PAIR_KEY]: null });
    }
    broadcastStateUpdate();
  });
}

export function resetStateStoreMemoryForTest(): void {
  liveState = initialAutopilotState();
  hydrationPromise = null;
  storageWriteTail = Promise.resolve();
  activeWorkflowLock = null;
  pendingHydratedExpiryExc = null;
  refreshSessionInFlight = null;
  lastAutoRecoverProbeAt = 0;
}

export async function notifyOperatorAlert(
  item: ExceptionInboxItem,
  opts?: { sendWebhook?: boolean },
): Promise<void> {
  const safeTitle = redactSensitiveText(item.title);
  const safeDetail = redactSensitiveText(item.detail);
  try {
    chrome.notifications?.create?.(`wxtz_${item.id}`, {
      type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"),
      title: `无限天真 · ${safeTitle}`, message: safeDetail, priority: item.severity === "critical" ? 2 : 1,
    });
  } catch { }

  if (opts?.sendWebhook === false) return;
  const webhookUrl = (await loadSettings()).alertWebhookUrl.trim();
  if (!webhookUrl) return;
  if (!isAllowedExternalEndpointUrl(webhookUrl)) {
    await appendLog("warn", "L0", "手机推送 Webhook 地址协议不安全，已拒绝发送（仅允许 https:// 或本机 http://localhost / http://127.0.0.1）");
    return;
  }
  try {
    const text = `[无限天真无人发件提醒] ${safeTitle}\n${safeDetail}`;
    const res = await fetch(webhookUrl, {
      method: "POST", signal: AbortSignal.timeout(6_000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ msgtype: "text", text: { content: text }, content: { text } }),
    });
    if (!res.ok) await appendLog("warn", "L0", `手机推送 Webhook 返回 HTTP ${res.status}，请检查机器人地址或站点权限`);
  } catch (err) {
    await appendLog("warn", "L0", `手机推送 Webhook 发送失败：${(err instanceof Error ? err.message : String(err)).slice(0, 80)}`);
  }
}

export async function invokeWxtzApi<T = unknown>(
  endpointUrl: string,
  adminToken: string,
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const cleanUrl = endpointUrl.trim();
  if (!cleanUrl) throw new Error("请先在右上角「设置」填写后台地址并登录");
  if (!isAllowedExternalEndpointUrl(cleanUrl)) throw new Error("后台服务地址协议不安全：仅允许 https:// 或本机 http://localhost / http://127.0.0.1");
  const res = await fetch(cleanUrl, {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}) },
    // CloudBase function_v2 HTTP triggers unwrap JSON body directly into `event` without HTTP headers,
    // so send BOTH Authorization header and body.adminToken (parity with packages/admin/src/console.js).
    body: JSON.stringify({ action, ...(adminToken ? { adminToken } : {}), payload }),
  });
  const raw = await res.text();
  let body: { ok?: boolean; data?: T; code?: string; message?: string };
  try { body = raw ? (JSON.parse(raw) as { ok?: boolean; data?: T; code?: string; message?: string }) : {}; } catch { throw new Error(`[HTTP_${res.status}] 后台返回异常：${raw.slice(0, 120)}`); }
  if (!res.ok && !body.code) throw new Error(`[HTTP_${res.status}] ${body.message ?? "后台请求失败"}`);
  if (!body.ok) {
    const rawMsg = body.message ?? "后台请求失败";
    if (body.code === "NOT_FOUND" && /Unknown cloud action/i.test(rawMsg)) {
      throw new Error(`云端后台版本过旧（缺少 ${action} 接口），请先重新部署 wxtz-api 云函数`);
    }
    throw new Error(`[${body.code ?? "ERROR"}] ${rawMsg}`);
  }
  return body.data as T;
}

async function clearAuthExpiredPauseIfRecovered(taskText: string): Promise<void> {
  await removeException("auth:expired");
  if (liveState.phase === "paused_auth_expired") {
    Object.assign(liveState, { phase: "idle", currentTaskText: taskText });
    await persistAutopilotState();
  }
}

/**
 * Single-flight zero-touch session renewal:
 * 1) Rotates 30-day revocable device `refreshToken` via `admin.refreshSession` (works on both prod & local);
 * 2) Falls back to loopback `GET /__dev/bootstrap` on localhost dev server so zero passcode typing is needed locally.
 */
export function tryAutoConnectOrRefreshSession(
  settingsOverride?: CopilotSettings,
): Promise<{ connected: boolean; method: "refresh" | "local_bootstrap" | "none"; settings: CopilotSettings; reason?: string }> {
  if (refreshSessionInFlight) return refreshSessionInFlight;
  let run: Promise<{ connected: boolean; method: "refresh" | "local_bootstrap" | "none"; settings: CopilotSettings; reason?: string }> | null = null;
  run = (async () => {
    try {
      const cur = settingsOverride ?? (await loadSettings());
      const cleanUrl = cur.endpointUrl.trim();
      if (!cleanUrl || !isAllowedExternalEndpointUrl(cleanUrl)) {
        return { connected: false, method: "none" as const, settings: cur, reason: "后台地址未配置" };
      }

      if (cur.deviceId && cur.refreshToken && (!cur.refreshTokenExpiresAt || cur.refreshTokenExpiresAt > Date.now())) {
        try {
          const res = await invokeWxtzApi<{
            token: string; expiresAt: number; deviceId: string; refreshToken: string; refreshExpiresAt: number;
          }>(cleanUrl, "", "admin.refreshSession", { deviceId: cur.deviceId, refreshToken: cur.refreshToken });
          const next = await saveSettings({
            endpointUrl: cleanUrl,
            adminToken: res.token,
            adminTokenExpiresAt: res.expiresAt,
            deviceId: res.deviceId,
            refreshToken: res.refreshToken,
            refreshTokenExpiresAt: res.refreshExpiresAt,
          });
          await clearAuthExpiredPauseIfRecovered("后台会话已自动无感续期，待命中");
          await appendLog("ok", "L0", "后台会话已静默无感续期（自动顺延 30 天免重登）");
          return { connected: true, method: "refresh" as const, settings: next };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (isAuthExpiredError(err) || /已过期|已吊销|口令已变更|校验失败/.test(msg)) {
            await saveSettings({ deviceId: "", refreshToken: "", refreshTokenExpiresAt: undefined }).catch(() => {});
          }
          if (!isLocalhostEndpointUrl(cleanUrl)) {
            return { connected: false, method: "none" as const, settings: cur, reason: msg };
          }
        }
      }

      if (isLocalhostEndpointUrl(cleanUrl)) {
        try {
          const origin = new URL(cleanUrl).origin;
          const res = await fetch(`${origin}/__dev/bootstrap`, { method: "GET", signal: AbortSignal.timeout(4000) });
          if (res.ok) {
            const body = (await res.json()) as { ok?: boolean; apiUrl?: string; adminToken?: string };
            if (body?.ok && typeof body.adminToken === "string" && body.adminToken.split(".").length === 3) {
              const targetUrl = body.apiUrl && isLocalhostEndpointUrl(body.apiUrl) ? body.apiUrl : cleanUrl;
              const next = await saveSettings({
                endpointUrl: targetUrl,
                adminToken: body.adminToken,
                adminTokenExpiresAt: decodeJwtExpMs(body.adminToken) ?? undefined,
              });
              await clearAuthExpiredPauseIfRecovered("已自动免密接入本机后台，待命中");
              await appendLog("ok", "L0", "已自动免密接入本机联调后台");
              return { connected: true, method: "local_bootstrap" as const, settings: next };
            }
          }
        } catch { }
      }

      return { connected: false, method: "none" as const, settings: cur };
    } finally {
      if (refreshSessionInFlight === run) refreshSessionInFlight = null;
    }
  })();

  refreshSessionInFlight = run;
  return run;
}

export async function callCloud<T = unknown>(
  settings: CopilotSettings,
  action: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  let active = settings;
  if (!active.adminToken) {
    const auto = await tryAutoConnectOrRefreshSession(active);
    if (auto.connected) active = auto.settings;
  }
  try {
    return await invokeWxtzApi<T>(active.endpointUrl, active.adminToken, action, payload);
  } catch (err) {
    if (isAuthExpiredError(err)) {
      const auto = await tryAutoConnectOrRefreshSession(active);
      if (auto.connected) {
        return invokeWxtzApi<T>(auto.settings.endpointUrl, auto.settings.adminToken, action, payload);
      }
    }
    throw err;
  }
}

export async function pauseAutopilot(
  phase: "paused_auth_expired" | "paused_captcha" | "paused_circuit_breaker",
  exc?: Omit<ExceptionInboxItem, "createdAt">,
  taskText?: string,
): Promise<void> {
  liveState.phase = phase;
  liveState.running = false;
  liveState.pendingConfirm = null;
  liveState.leaseUntilMs = undefined;
  if (taskText) liveState.currentTaskText = taskText;
  if (exc) await upsertException(exc, true);
  await persistAutopilotState();
}

export const raiseAuthExpiredPause = (detail: string) =>
  pauseAutopilot(
    "paused_auth_expired",
    { id: "auth:expired", kind: "auth_expired", severity: "critical", title: "后台登录凭证已过期或即将过期，自动任务已暂停", detail },
    "后台或抖店登录凭证已过期，自动任务已暂停",
  );

const PROACTIVE_REFRESH_WINDOW_MS = 2 * 3_600_000;

export async function ensureValidAdminSession(settings: CopilotSettings, minHeadroomMs = 0): Promise<CopilotSettings> {
  const expiresAt = settings.adminTokenExpiresAt ?? decodeJwtExpMs(settings.adminToken);
  const needsProactiveRefresh =
    !settings.adminToken ||
    (expiresAt !== null && isTokenExpiringSoon(expiresAt, Math.max(minHeadroomMs, PROACTIVE_REFRESH_WINDOW_MS)));

  if (needsProactiveRefresh) {
    const auto = await tryAutoConnectOrRefreshSession(settings);
    if (auto.connected) return auto.settings;
  }

  if (!settings.adminToken) {
    await raiseAuthExpiredPause("尚未登录后台，请在驾驶舱顶部一键登录或输入运营口令。");
    throw new Error("AUTH_EXPIRED: 请先登录后台");
  }
  if (expiresAt !== null && isTokenExpiringSoon(expiresAt, minHeadroomMs)) {
    const minsLeft = Math.max(0, Math.floor((expiresAt - Date.now()) / 60_000));
    const msg = minsLeft <= 0
      ? "后台登录令牌已过期且自动续期失败，请点「一键登录」或重新输入运营口令恢复。"
      : `后台登录令牌仅剩 ${minsLeft} 分钟（低于发件安全余量 30 分钟），自动续期暂未成功，请重新登录。`;
    await raiseAuthExpiredPause(msg);
    throw new Error(`AUTH_EXPIRED: ${msg}`);
  }
  return settings;
}

export async function tryAutoRecoverPausedState(
  handlers?: { runAutoOrderSync?: () => Promise<unknown> },
  opts?: { force?: boolean; triggerSync?: boolean },
): Promise<{ recovered: boolean; reason?: string }> {
  await ensureHydrated();
  if (liveState.running || activeWorkflowLock !== null) return { recovered: false };
  if (liveState.phase !== "paused_auth_expired" && liveState.phase !== "paused_captcha") return { recovered: false };

  const now = Date.now();
  if (!opts?.force && now - lastAutoRecoverProbeAt < 8_000) return { recovered: false };
  lastAutoRecoverProbeAt = now;

  let settings = await loadSettings();
  if (liveState.phase === "paused_auth_expired") {
    const exp = settings.adminTokenExpiresAt ?? decodeJwtExpMs(settings.adminToken);
    if (!settings.adminToken || (exp !== null && isTokenExpiringSoon(exp, 30 * 60_000))) {
      const auto = await tryAutoConnectOrRefreshSession(settings);
      if (!auto.connected) return { recovered: false, reason: "admin_auth_needed" };
      settings = auto.settings;
    }
  }

  // Probe any open fxg tab silently to verify Doudian login / captcha is cleared
  let fxgTabs: chrome.tabs.Tab[] = [];
  try {
    fxgTabs = (await chrome.tabs.query({ url: ["https://fxg.jinritemai.com/*"] })) ?? [];
  } catch {
    try { fxgTabs = (await chrome.tabs.query({})) ?? []; } catch { fxgTabs = []; }
  }
  const cleanTab = fxgTabs.find((t) => typeof t.id === "number" && t.url && !isLoginUrl(t.url) && classifyPageUrl(t.url) !== "unsupported");
  if (!cleanTab?.id) {
    // If paused solely for backend auth (not Doudian tab login), recover once adminToken is fresh
    const exc = liveState.exceptions.find((e) => e.id === "auth:expired");
    if (liveState.phase === "paused_auth_expired" && exc && !/抖店/.test(exc.title + exc.detail)) {
      await clearAuthExpiredPauseIfRecovered("后台凭证已自动续期，待命中");
      if (opts?.triggerSync && handlers?.runAutoOrderSync) void handlers.runAutoOrderSync().catch(() => {});
      return { recovered: true, reason: "admin_session_restored" };
    }
    return { recovered: false, reason: "no_clean_fxg_tab" };
  }

  try {
    const probe = await sendTabCommandToId<{ ready?: boolean; authExpired?: boolean; blockingAlerts?: string[] }>(cleanTab.id, {
      type: "COPILOT_WAIT_READY",
      payload: { timeoutMs: 1200 },
    });
    if (probe?.authExpired) return { recovered: false, reason: "doudian_still_logged_out" };
    if (liveState.phase === "paused_captcha" && ((probe?.blockingAlerts?.length ?? 0) > 0 || !probe?.ready)) {
      return { recovered: false, reason: "captcha_still_visible" };
    }
  } catch {
    return { recovered: false, reason: "tab_not_ready" };
  }

  if (liveState.phase === "paused_auth_expired") {
    await removeException("auth:expired");
    Object.assign(liveState, { phase: "idle", consecutiveFailures: 0, currentTaskText: "检测到登录已恢复，自动继续守护" });
    await appendLog("ok", "L0", "检测到抖店与后台登录均已恢复，已自动解除暂停");
  } else {
    liveState.exceptions = liveState.exceptions.filter((e) => e.kind !== "captcha" && !e.id.startsWith("captcha:"));
    Object.assign(liveState, { phase: "idle", consecutiveFailures: 0, currentTaskText: "检测到安全校验已通过，自动继续守护" });
    await appendLog("ok", "L0", "检测到安全校验弹窗已消失，已自动恢复运行");
  }
  await persistAutopilotState();
  if (opts?.triggerSync && handlers?.runAutoOrderSync) void handlers.runAutoOrderSync().catch(() => {});
  return { recovered: true };
}

export async function handleAuthErrorIfDetected(err: unknown): Promise<boolean> {
  if (!isAuthExpiredError(err)) return false;
  await raiseAuthExpiredPause(`认证失败（${(err instanceof Error ? err.message : String(err)).slice(0, 80)}），请重新登录后台或抖店后再恢复。`);
  return true;
}

export const ALARM_DAILY_RECOVER_THROTTLE_MS = 5 * 60_000;
export const DAILY_TASK_MAX_FAILED_ATTEMPTS = 3;
export const DAILY_TASK_RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;

export function decideScheduledDailyTask(input: {
  nowMs: number;
  settings: Pick<CopilotSettings, "reconcileTimeCst" | "dispatchTimeCst">;
  daily: Pick<
    DailyProgressRecord,
    | "dateKey"
    | "reconcileDateKey"
    | "dispatchAttemptedDateKey"
    | "parcelsAt"
    | "shippedAt"
    | "reconcileFailureCount"
    | "reconcileNextRetryAt"
    | "dispatchFailureCount"
    | "dispatchNextRetryAt"
  >;
}): "reconcile" | "dispatch" | null {
  const today = getCstDateKey(input.nowMs);
  const hm = formatCstHm(input.nowMs);
  const sameDay = input.daily.dateKey === today;
  const reconcileBlocked =
    sameDay &&
    ((input.daily.reconcileFailureCount ?? 0) >= DAILY_TASK_MAX_FAILED_ATTEMPTS ||
      (typeof input.daily.reconcileNextRetryAt === "number" && input.nowMs < input.daily.reconcileNextRetryAt));
  if (hm >= input.settings.reconcileTimeCst && input.daily.reconcileDateKey !== today && !input.daily.parcelsAt && !reconcileBlocked) {
    return "reconcile";
  }
  const dispatchBlocked =
    sameDay &&
    ((input.daily.dispatchFailureCount ?? 0) >= DAILY_TASK_MAX_FAILED_ATTEMPTS ||
      (typeof input.daily.dispatchNextRetryAt === "number" && input.nowMs < input.daily.dispatchNextRetryAt));
  if (hm >= input.settings.dispatchTimeCst && input.daily.dispatchAttemptedDateKey !== today && !input.daily.shippedAt && !dispatchBlocked) {
    return "dispatch";
  }
  return null;
}

export async function syncAlarms(
  settings: CopilotSettings,
  opts?: { forceRecreate?: boolean },
): Promise<{ created: string[]; cleared: string[]; unchanged: string[] }> {
  const created: string[] = [];
  const cleared: string[] = [];
  const unchanged: string[] = [];
  if (!chrome?.alarms?.create) return { created, cleared, unchanged };
  const getAlarm = (name: string) => (typeof chrome.alarms.get === "function" ? chrome.alarms.get(name) : Promise.resolve(undefined));

  if (!settings.autopilotEnabled) {
    for (const name of [ALARM_ORDER_SYNC, ALARM_DAILY_CLOCK]) {
      if ((await getAlarm(name)) || opts?.forceRecreate) {
        await chrome.alarms.clear(name);
        cleared.push(name);
      }
    }
    return { created, cleared, unchanged };
  }

  for (const [name, periodInMinutes] of [[ALARM_ORDER_SYNC, Math.max(3, Math.round(settings.orderSyncIntervalMin))], [ALARM_DAILY_CLOCK, 1]] as const) {
    const existing = await getAlarm(name);
    if (!opts?.forceRecreate && existing?.periodInMinutes === periodInMinutes) { unchanged.push(name); continue; }
    if (existing) { await chrome.alarms.clear(name); cleared.push(name); }
    chrome.alarms.create(name, { delayInMinutes: periodInMinutes, periodInMinutes });
    created.push(name);
  }
  return { created, cleared, unchanged };
}

export async function handleAlarmEvent(
  alarm: chrome.alarms.Alarm,
  handlers: {
    runAutoOrderSync: () => Promise<{ ok?: boolean; shouldTriggerDispatch?: boolean } | unknown>;
    runAutoReconcile: (includeBills: boolean) => Promise<unknown>;
    runDispatchWave: () => Promise<unknown>;
  },
  nowMs: number = Date.now(),
): Promise<{ executed: "order_sync" | "reconcile" | "dispatch" | "skipped" }> {
  await expireStaleAwaitingConfirmIfNeeded(nowMs);
  let settings = await loadSettings();
  if (!settings.autopilotEnabled) {
    return { executed: "skipped" };
  }
  if (liveState.phase === "paused_auth_expired" || liveState.phase === "paused_captcha") {
    const lastProbe = typeof liveState.lastAlarmRecoverProbeAt === "number" ? liveState.lastAlarmRecoverProbeAt : 0;
    const shouldProbe =
      alarm.name !== ALARM_DAILY_CLOCK ||
      lastProbe === 0 ||
      nowMs < lastProbe ||
      nowMs - lastProbe >= ALARM_DAILY_RECOVER_THROTTLE_MS;
    if (shouldProbe) {
      if (alarm.name === ALARM_DAILY_CLOCK) {
        liveState.lastAlarmRecoverProbeAt = nowMs;
        await persistAutopilotState();
      }
      await tryAutoRecoverPausedState(undefined, { force: true, triggerSync: false });
      settings = await loadSettings();
    }
  }
  if (liveState.running || shouldBlockAlarmForPhase(liveState.phase)) {
    return { executed: "skipped" };
  }
  if (!settings.adminToken) {
    const auto = await tryAutoConnectOrRefreshSession(settings);
    if (!auto.connected) return { executed: "skipped" };
    settings = auto.settings;
  }
  const runSafely = async <T>(label: string, fn: () => Promise<T>): Promise<{ ok: boolean; value?: T }> => {
    try {
      return { ok: true, value: await fn() };
    } catch (err) {
      await appendLog("warn", "L0", `${label}：${err instanceof Error ? err.message : String(err)}`);
      return { ok: false };
    }
  };
  const isCompletedWithoutInterrupt = (run: { ok: boolean; value?: unknown }): boolean => {
    if (!run.ok || isPausedPhase(liveState.phase)) return false;
    if (run.value && typeof run.value === "object" && (run.value as { ok?: boolean }).ok === false) return false;
    return true;
  };

  if (alarm.name === ALARM_ORDER_SYNC) {
    const run = await runSafely("定时单页差值对账跳过", handlers.runAutoOrderSync);
    const res = run.value as { shouldTriggerDispatch?: boolean } | undefined;
    if (res?.shouldTriggerDispatch && settings.autopilotMode === "full_auto" && !liveState.running && !shouldBlockAlarmForPhase(liveState.phase)) {
      await runSafely("织女封袋即时自动寄件异常", handlers.runDispatchWave);
    }
    return { executed: "order_sync" };
  }
  if (alarm.name === ALARM_DAILY_CLOCK) {
    const daily = await loadDailyProgress(nowMs);
    const task = decideScheduledDailyTask({ nowMs, settings, daily });
    const todayKey = getCstDateKey(nowMs);
    if (task === "reconcile") {
      const run = await runSafely("早盘自动收尾异常", () => handlers.runAutoReconcile(true));
      if (isCompletedWithoutInterrupt(run)) {
        await saveDailyProgress({ reconcileDateKey: todayKey, reconcileFailureCount: 0, reconcileNextRetryAt: undefined }, nowMs);
      } else if (!isPausedPhase(liveState.phase)) {
        const nextCount = (daily.reconcileFailureCount ?? 0) + 1;
        const backoffMs = DAILY_TASK_RETRY_BACKOFF_MS[Math.min(nextCount - 1, DAILY_TASK_RETRY_BACKOFF_MS.length - 1)]!;
        await saveDailyProgress({ reconcileFailureCount: nextCount, reconcileNextRetryAt: nowMs + backoffMs }, nowMs);
        if (nextCount >= DAILY_TASK_MAX_FAILED_ATTEMPTS) {
          await appendLog("warn", "L0", `早盘自动收尾今日已连续失败 ${nextCount} 次，暂停今日自动重试`);
        }
      }
      return { executed: "reconcile" };
    }
    if (task === "dispatch") {
      const run = await runSafely("定时自动发件异常", handlers.runDispatchWave);
      if (isCompletedWithoutInterrupt(run)) {
        await saveDailyProgress({ dispatchAttemptedDateKey: todayKey, dispatchFailureCount: 0, dispatchNextRetryAt: undefined }, nowMs);
      } else if (!isPausedPhase(liveState.phase)) {
        const nextCount = (daily.dispatchFailureCount ?? 0) + 1;
        const backoffMs = DAILY_TASK_RETRY_BACKOFF_MS[Math.min(nextCount - 1, DAILY_TASK_RETRY_BACKOFF_MS.length - 1)]!;
        await saveDailyProgress({ dispatchFailureCount: nextCount, dispatchNextRetryAt: nowMs + backoffMs }, nowMs);
        if (nextCount >= DAILY_TASK_MAX_FAILED_ATTEMPTS) {
          await appendLog("warn", "L0", `定时自动发件今日已连续失败 ${nextCount} 次，暂停今日自动重试`);
        }
      }
      return { executed: "dispatch" };
    }
  }
  return { executed: "skipped" };
}

export const swSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
export const isLoginUrl = (rawUrl: string | undefined): boolean => Boolean(rawUrl && /\/login\b|passport\.|sso\.|\/oauth/i.test(rawUrl));
export const getActiveTab = async (): Promise<chrome.tabs.Tab | null> => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0] ?? null;

export async function sendTabCommandToId<T = unknown>(tabId: number, command: ContentCommand, timeoutMs = 35_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const sendPromise = chrome.tabs.sendMessage<{ ok: boolean; data?: T; error?: string }>(tabId, command);
    const resp = timeoutMs > 0
      ? await Promise.race([
          sendPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`页面指令超时（${Math.round(timeoutMs / 1000)}s，目标标签页可能被系统休眠或加载卡住）`)), timeoutMs);
          }),
        ])
      : await sendPromise;
    if (!resp) throw new Error("页面脚本未响应，请刷新当前抖店页面后再试");
    if (!resp.ok) throw new Error(resp.error || "页面操作失败");
    return resp.data as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("Receiving end does not exist") || msg.includes("Could not establish connection")) {
      throw new Error("页面还在加载中，请稍等 1 秒或刷新抖店页面");
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function sendTabCommand<T = unknown>(command: ContentCommand, pinnedTabId?: number): Promise<T> {
  let tab: chrome.tabs.Tab | null = null;
  if (typeof pinnedTabId === "number") {
    try { const t = await chrome.tabs.get(pinnedTabId); if (t?.id && classifyPageUrl(t.url ?? "") !== "unsupported") tab = t; } catch { }
  }
  tab ??= await getActiveTab();
  if (!tab?.id) throw new Error("未找到当前打开的浏览器页面");
  if (isLoginUrl(tab.url)) throw new Error("AUTH_EXPIRED: 抖店已跳转登录页，请重新登录抖店后台");
  if (classifyPageUrl(tab.url ?? "") === "unsupported") throw new Error("当前不是抖店后台页面（fxg.jinritemai.com）");
  return sendTabCommandToId<T>(tab.id, command);
}

export function waitForTabComplete(tabId: number, timeoutMs = 12_000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
      resolve();
    };
    const listener = (id: number, info: { status?: string }) => { if (id === tabId && info.status === "complete") finish(); };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => { if (t?.status === "complete") finish(); }).catch(() => {});
  });
}

export interface EnsureDoudianPageOptions {
  background?: boolean;
  avoidTabId?: number;
}

export async function ensureDoudianPage(
  pageKind: SupportedDoudianPageKind,
  waitReadyMs = 4200,
  preferredTabId?: number,
  opts?: EnsureDoudianPageOptions,
): Promise<{ tabId: number; navigated: boolean; pageKind: SupportedDoudianPageKind; ready: boolean }> {
  const targetUrl = DOUDIAN_PAGE_URLS[pageKind];
  if (!targetUrl?.startsWith("https://fxg.jinritemai.com/")) throw new Error("不允许跳转到非抖店页面");

  const background = Boolean(opts?.background);
  const avoidTabId = opts?.avoidTabId;
  const isExact = (url?: string) => Boolean(url && !isLoginUrl(url) && classifyPageUrl(url) === pageKind && (pageKind !== "order_list" || url.includes("tab=stock_up")));

  let tab: chrome.tabs.Tab | null = null;
  let navigated = false;

  if (background) {
    const candidateId =
      typeof preferredTabId === "number" && preferredTabId !== avoidTabId
        ? preferredTabId
        : (typeof liveState.workerTabId === "number" && liveState.workerTabId !== avoidTabId ? liveState.workerTabId : undefined);
    if (typeof candidateId === "number") {
      try {
        const c = await chrome.tabs.get(candidateId);
        if (c?.id && c.id !== avoidTabId && c.active !== true) tab = c;
      } catch { tab = null; }
    }
    if (tab?.id) {
      if (!isExact(tab.url)) {
        await chrome.tabs.update(tab.id, { url: targetUrl });
        navigated = true;
      }
    } else {
      tab = await chrome.tabs.create({ url: targetUrl, active: false });
      navigated = true;
    }
    if (tab?.id && tab.id !== avoidTabId) {
      const keepExistingWorker = typeof liveState.workerTabId === "number" && liveState.workerTabId === avoidTabId;
      if (!keepExistingWorker) liveState.workerTabId = tab.id;
    }
  } else {
    if (typeof preferredTabId === "number") {
      try { const c = await chrome.tabs.get(preferredTabId); if (c?.id) tab = c; } catch { tab = null; }
    }
    tab ??= await getActiveTab();
    if (!(tab?.id && isExact(tab.url))) {
      if (tab?.id && (tab.url ?? "").startsWith("https://fxg.jinritemai.com/")) {
        await chrome.tabs.update(tab.id, { url: targetUrl, active: true });
        navigated = true;
      } else {
        const candidates = await chrome.tabs.query({ lastFocusedWindow: true, url: ["https://fxg.jinritemai.com/*"] });
        const reusable = candidates.find((c) => c.id && c.id !== liveState.workerTabId) ?? candidates[0];
        if (reusable?.id) {
          navigated = !isExact(reusable.url);
          await chrome.tabs.update(reusable.id, navigated ? { url: targetUrl, active: true } : { active: true });
          tab = reusable;
        } else {
          tab = await chrome.tabs.create({ url: targetUrl, active: true });
          navigated = true;
        }
      }
    }
    if (tab?.id && tab.id === liveState.workerTabId) liveState.workerTabId = undefined;
  }

  if (!tab?.id) throw new Error("无法打开抖店目标页面");
  if (navigated) await waitForTabComplete(tab.id, 12_000);

  try {
    if (isLoginUrl((await chrome.tabs.get(tab.id)).url)) throw new Error("AUTH_EXPIRED: 抖店已跳转至登录页，请重新登录抖店后台");
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("AUTH_EXPIRED:")) throw err;
  }

  const waitPing = async (n: number) => {
    for (let i = 0; i < n; i++) {
      try { await sendTabCommandToId(tab!.id!, { type: "COPILOT_PING" }); return true; } catch { await swSleep(300); }
    }
    return false;
  };
  let pingOk = await waitPing(navigated ? 12 : 4);
  if (!pingOk && !navigated) {
    await chrome.tabs.update(tab.id, background ? { url: targetUrl } : { url: targetUrl, active: true });
    await waitForTabComplete(tab.id, 12_000);
    navigated = true;
    pingOk = await waitPing(12);
  }
  if (!pingOk) throw new Error("抖店页面加载超时，请确认已登录抖店后台");

  let ready = true;
  try {
    const res = await sendTabCommandToId<{ ready?: boolean; authExpired?: boolean }>(tab.id, {
      type: "COPILOT_WAIT_READY",
      payload: { expectedKind: pageKind, timeoutMs: waitReadyMs },
    });
    if (res?.authExpired) throw new Error("AUTH_EXPIRED: 抖店登录已失效，请重新登录抖店后台");
    ready = Boolean(res?.ready);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("AUTH_EXPIRED:")) throw err;
    ready = false;
  }
  return { tabId: tab.id, navigated, pageKind, ready };
}

export async function openCleanPage(
  pageKind: SupportedDoudianPageKind,
  preferredTabId?: number,
  opts?: EnsureDoudianPageOptions,
): Promise<number> {
  const waitMs = opts?.background && (pageKind === "online_post" || pageKind === "aftersale_list" || pageKind === "parcel_center") ? 7500 : 4200;
  const { tabId } = await ensureDoudianPage(pageKind, waitMs, preferredTabId, opts);
  await sendTabCommandToId(tabId, { type: "P0_CLOSE_BENIGN_POPUPS" }).catch(() => {});
  return tabId;
}

/**
 * Briefly wakes a cold hidden Doudian worker tab once so Doudian's micro-frontend mounts its
 * table, then immediately restores the user's previously active tab.
 */
export async function hydrateBackgroundPageOnce(
  tabId: number,
  expectedKind: SupportedDoudianPageKind = "online_post",
): Promise<boolean> {
  const prevActive = await getActiveTab().catch(() => null);
  if (prevActive?.id === tabId) return true;
  try {
    await chrome.tabs.update(tabId, { active: true });
    const readyRes = await sendTabCommandToId<{ ready?: boolean }>(tabId, {
      type: "COPILOT_WAIT_READY",
      payload: { expectedKind, timeoutMs: 4500 },
    }).catch(() => ({ ready: false }));
    return Boolean(readyRes?.ready);
  } catch {
    return false;
  } finally {
    if (typeof prevActive?.id === "number" && prevActive.id !== tabId) {
      await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {});
    }
  }
}

export const hydrateBackgroundOnlinePostOnce = (tabId: number): Promise<boolean> =>
  hydrateBackgroundPageOnce(tabId, "online_post");

const BLANK_TAB_URL_RE = /^(?:$|about:blank$|chrome:\/\/newtab\/?$|edge:\/\/newtab\/?$)/i;

/**
 * Automatically switches to an open Doudian tab (preferring `online_post`) or opens Doudian `online-post`
 * whenever the user opens the extension sidepanel. Leaves the active tab untouched if already on Doudian.
 */
export async function ensureDoudianOpenOnSidepanelOpen(): Promise<{
  action: "already_on_doudian" | "activated_existing" | "reused_blank_tab" | "created_tab";
  tabId?: number;
}> {
  await ensureHydrated();
  const activeTab = await getActiveTab();
  if (activeTab?.url?.startsWith("https://fxg.jinritemai.com/")) {
    return { action: "already_on_doudian", tabId: activeTab.id };
  }

  let fxgTabs: chrome.tabs.Tab[] = [];
  try {
    fxgTabs = (await chrome.tabs.query({ lastFocusedWindow: true, url: ["https://fxg.jinritemai.com/*"] })) ?? [];
  } catch {
    try {
      const all = (await chrome.tabs.query({ lastFocusedWindow: true })) ?? [];
      fxgTabs = all.filter((t) => Boolean(t.url?.startsWith("https://fxg.jinritemai.com/")));
    } catch {
      fxgTabs = [];
    }
  }

  const nonWorker = fxgTabs.filter((t) => typeof t.id === "number" && t.id !== liveState.workerTabId);
  const existing =
    nonWorker.find((t) => classifyPageUrl(t.url ?? "") === "online_post") ??
    nonWorker[0] ??
    fxgTabs.find((t) => typeof t.id === "number");

  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.id === liveState.workerTabId) liveState.workerTabId = undefined;
    return { action: "activated_existing", tabId: existing.id };
  }

  if (activeTab?.id !== undefined && BLANK_TAB_URL_RE.test((activeTab.url ?? "").trim())) {
    await chrome.tabs.update(activeTab.id, { url: DOUDIAN_PAGE_URLS.online_post, active: true });
    return { action: "reused_blank_tab", tabId: activeTab.id };
  }

  const created = await chrome.tabs.create({ url: DOUDIAN_PAGE_URLS.online_post, active: true });
  return { action: "created_tab", tabId: created?.id };
}

export async function setWavePhase(phase: AutopilotPhase, currentTaskText: string, leaseMs = 90_000): Promise<void> {
  liveState.phase = phase;
  liveState.leaseUntilMs = Date.now() + leaseMs;
  liveState.currentTaskText = currentTaskText;
  await persistAutopilotState();
}

export async function withWorkflow<T>(
  lockName: string,
  opts: { phase: AutopilotPhase; taskText: string; leaseMs?: number; minHeadroomMs?: number; busyError?: string; keepAwaitingConfirm?: boolean },
  fn: (ctx: { settings: CopilotSettings; state: AutopilotRunState }) => Promise<T>,
): Promise<T> {
  if (!tryAcquireWorkflowLockSync(lockName)) throw new Error(opts.busyError ?? "已有自动任务正在运行，请稍候");
  let entered = false;
  try {
    await expireStaleAwaitingConfirmIfNeeded(Date.now(), { ignoreLock: true });
    const rawSettings = await loadSettings();
    if (liveState.running) {
      if (liveState.phase === "awaiting_confirm") throw new Error(opts.busyError ?? "已有待确认发件正在等待处理");
      // We hold activeWorkflowLock exclusively in this SW, so any non-awaiting running flag is an orphaned lock; self-heal it.
      liveState.running = false;
      liveState.leaseUntilMs = undefined;
    }
    const settings = await ensureValidAdminSession(rawSettings, opts.minHeadroomMs ?? 0);
    entered = true;
    liveState.running = true;
    liveState.stopRequested = false;
    await setWavePhase(opts.phase, opts.taskText, opts.leaseMs);
    return await fn({ settings, state: liveState });
  } catch (err) {
    await handleAuthErrorIfDetected(err);
    throw err;
  } finally {
    if (entered && !(opts.keepAwaitingConfirm && liveState.phase === "awaiting_confirm")) {
      liveState.running = false;
      liveState.leaseUntilMs = undefined;
      if (!isPausedPhase(liveState.phase)) {
        liveState.phase = "idle";
        liveState.currentTaskText = liveState.stopRequested ? "已人工暂停 · 随时可重新启动" : IDLE_TASK_TEXT;
      }
      await persistAutopilotState();
    }
    releaseWorkflowLock(lockName);
  }
}

export async function pauseForBlockingAlert(
  firstAlert: string,
  targetPageKind: SupportedDoudianPageKind,
  opts: { captchaId: string; authTitle: string; captchaTitle: string; detail: string; authSummary?: string; captchaSummary?: string },
): Promise<{ ok: false; summary: string }> {
  const isAuth = AUTH_REDIRECT_ALERT_RE.test(firstAlert);
  await pauseAutopilot(isAuth ? "paused_auth_expired" : "paused_captcha", {
    id: isAuth ? "auth:expired" : opts.captchaId,
    kind: isAuth ? "auth_expired" : "captcha",
    severity: "critical",
    title: isAuth ? opts.authTitle : opts.captchaTitle,
    detail: opts.detail,
    targetPageKind,
  });
  return { ok: false, summary: isAuth ? (opts.authSummary ?? opts.authTitle) : (opts.captchaSummary ?? opts.captchaTitle) };
}

export async function tripCircuitBreaker(title: string, detail: string): Promise<void> {
  await pauseAutopilot("paused_circuit_breaker", { id: "system:circuit_breaker", kind: "system_error", severity: "critical", title, detail, targetPageKind: "online_post" });
  await appendLog("error", "L0", "触发连续失败熔断，已自动停机");
}

export async function syncTruncationException(
  id: string,
  truncated: boolean | undefined,
  title: string,
  detail: string,
  targetPageKind: SupportedDoudianPageKind,
): Promise<void> {
  if (truncated) await upsertException({ id, kind: "system_error", severity: "warn", title, detail, targetPageKind });
  else await removeException(id);
}

export async function sleepHumanPace(settings: CopilotSettings): Promise<void> {
  const paceMs = computeHumanPaceDelayMs(settings.minPaceDelayMs, settings.maxPaceDelayMs);
  liveState.currentTaskText = `拟人节拍等待 ${(paceMs / 1000).toFixed(1)} 秒后处理下一位…`;
  await persistAutopilotState();
  for (let elapsed = 0; elapsed < paceMs && !liveState.stopRequested; elapsed += 400) {
    await swSleep(Math.min(400, paceMs - elapsed));
  }
}

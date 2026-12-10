import {
  computeHumanPaceDelayMs, decodeJwtExpMs, isAllowedExternalEndpointUrl, isAuthExpiredError,
  isLocalhostEndpointUrl, isTokenExpiringSoon, redactSensitiveText,
} from "../core/autonomy.ts";
import { AUTH_REDIRECT_ALERT_RE, classifyPageUrl, deduplicateScrapedLogistics, formatCstHm, getCstDateKey } from "../core/extractors.ts";
import {
  CURRENT_SETTINGS_SCHEMA_VERSION, DEFAULT_COPILOT_SETTINGS, DOUDIAN_PAGE_URLS,
  type AutopilotLogEntry, type AutopilotPhase, type AutopilotRunState, type ContentCommand,
  type CopilotSettings, type DailyProgressRecord, type ExceptionInboxItem, type PageCompletenessSignals,
  type ScrapedShippedRow, type SupportedDoudianPageKind,
} from "../core/types.ts";

export const SETTINGS_KEY = "wxtz_copilot_settings_v1", DAILY_PROGRESS_KEY = "wxtz_copilot_daily_v1", AUTOPILOT_STATE_KEY = "wxtz_copilot_autopilot_v1", PENDING_BRIDGE_PAIR_KEY = "wxtz_copilot_pending_pair_v1";
export const ALARM_ORDER_SYNC = "wxtz_auto_sync_orders", ALARM_DAILY_CLOCK = "wxtz_daily_clock", IDLE_TASK_TEXT = "待命中 · 后台定时自动守护已就绪";
export const CONFIRM_WAIT_LEASE_TTL_MS = 30 * 60_000, ALARM_DAILY_RECOVER_THROTTLE_MS = 5 * 60_000, DAILY_TASK_MAX_FAILED_ATTEMPTS = 3;
export const DAILY_TASK_RETRY_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
export interface PendingBridgePairRequest { pairingCode: string; targetEndpointUrl: string; currentEndpointUrl: string; sourceTabUrl?: string; requestedAt: number; }
export interface EnsureDoudianPageOptions { background?: boolean; avoidTabId?: number }
type AutoConnectResult = { connected: boolean; method: "refresh" | "local_bootstrap" | "none"; settings: CopilotSettings; reason?: string };

const TRANSIENT_PHASES: ReadonlySet<AutopilotPhase> = new Set(["sync_orders", "pre_dispatch_refund_check", "dispatching", "capturing_waybills", "reconciling", "auditing"]);
const PROACTIVE_REFRESH_WINDOW_MS = 2 * 3_600_000, BLANK_TAB_URL_RE = /^(?:$|about:blank$|chrome:\/\/newtab\/?$|edge:\/\/newtab\/?$)/i;
export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export function getSwVersion(): string { try { return chrome?.runtime?.getManifest?.()?.version?.trim() || "0.4.0"; } catch { return "0.4.0"; } }
const initialAutopilotState = (): AutopilotRunState => ({
  swVersion: getSwVersion(), running: false, phase: "idle", currentTaskText: IDLE_TASK_TEXT,
  waveTotalWeavers: 0, waveCompletedWeavers: 0, waveSkippedWeavers: 0, consecutiveFailures: 0,
  stopRequested: false, pendingConfirm: null, exceptions: [], recentLogs: [], liveRefundedOrderIds: [],
});
const emptyDaily = (dateKey: string): DailyProgressRecord => ({ dateKey, ordersSyncedCount: 0, refundsBlockedCount: 0, shippedWaybillCount: 0, shippedWeaverIds: [] });

let liveState: AutopilotRunState = initialAutopilotState(), hydrationPromise: Promise<AutopilotRunState> | null = null;
let storageWriteTail: Promise<unknown> = Promise.resolve(), activeWorkflowLock: string | null = null;
let pendingHydratedExpiryExc: ExceptionInboxItem | null = null, refreshSessionInFlight: Promise<AutoConnectResult> | null = null, lastAutoRecoverProbeAt = 0;

export function enqueueStorageOp<T>(op: () => Promise<T>): Promise<T> { const next = storageWriteTail.then(op, op); storageWriteTail = next.then(() => undefined, () => undefined); return next; }
const readKey = async <T>(key: string): Promise<T | undefined> => (await chrome.storage.local.get(key))[key] as T | undefined;
const writeKeys = async (items: Record<string, unknown>): Promise<void> => { await chrome.storage.local.set(items); broadcastStateUpdate(); };
export const tryAcquireWorkflowLockSync = (lockName: string): boolean => (activeWorkflowLock !== null ? false : ((activeWorkflowLock = lockName), true));
export const releaseWorkflowLock = (lockName: string): void => { if (activeWorkflowLock === lockName) activeWorkflowLock = null; };
export const getLiveState = (): AutopilotRunState => liveState;
export const isPausedPhase = (p: AutopilotPhase): boolean => p === "paused_captcha" || p === "paused_circuit_breaker" || p === "paused_auth_expired";
export const shouldBlockAlarmForPhase = (p: AutopilotPhase): boolean => isPausedPhase(p) || p === "awaiting_confirm";
export const swSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const isLoginUrl = (rawUrl: string | undefined): boolean => Boolean(rawUrl && /\/login\b|passport\.|sso\.|\/oauth/i.test(rawUrl));
export const getActiveTab = async (): Promise<chrome.tabs.Tab | null> => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0] ?? null;
export function broadcastStateUpdate(): void { try { chrome?.runtime?.sendMessage?.({ type: "SP_STATE_UPDATED" })?.catch?.(() => {}); } catch {} }

export function isPendingConfirmExpired(state: Pick<AutopilotRunState, "phase" | "pendingConfirm" | "leaseUntilMs">, nowMs = Date.now()): boolean {
  if (state.phase !== "awaiting_confirm") return false;
  if (!state.pendingConfirm) return true;
  const deadline = typeof state.leaseUntilMs === "number" && Number.isFinite(state.leaseUntilMs) ? state.leaseUntilMs : state.pendingConfirm.createdAt + CONFIRM_WAIT_LEASE_TTL_MS;
  return nowMs >= deadline;
}

function buildConfirmExpiredException(state: Pick<AutopilotRunState, "pendingConfirm" | "queue" | "cursor" | "submittedAny">, nowMs: number): ExceptionInboxItem {
  const pc = state.pendingConfirm, rem = Math.max(1, (state.queue?.length ?? 0) - (state.cursor ?? 0));
  return {
    id: `confirm_expired:${pc?.weaverId ?? "wave"}`, kind: "dispatch_blocked", severity: "warn",
    title: `待确认发件超时已自动收尾（${pc?.alias ?? "本波"} 等 ${rem} 位未发）`,
    detail: `等待人工确认超过 ${Math.round(CONFIRM_WAIT_LEASE_TTL_MS / 60_000)} 分钟，已自动结束本轮等待以恢复后台定时同步与次日任务；稍后可点「重试这位」或「立即跑一轮自动发件」续发。${state.submittedAny ? "（此前已发出的订单可稍后点「手动抓已寄件运单」或等次日早盘自动回流）" : ""}`,
    createdAt: nowMs, ...(pc ? { weaverId: pc.weaverId, weaverNo: pc.weaverNo } : {}), targetPageKind: "online_post",
  };
}

export function canResumeFromResolvedException(phase: AutopilotPhase, resolved: Pick<ExceptionInboxItem, "id" | "kind"> | undefined, remaining: readonly Pick<ExceptionInboxItem, "id" | "kind">[]): boolean {
  if (!isPausedPhase(phase) || !resolved) return false;
  const match = phase === "paused_auth_expired" ? (e: Pick<ExceptionInboxItem, "id" | "kind">) => e.kind === "auth_expired" || e.id === "auth:expired"
    : phase === "paused_captcha" ? (e: Pick<ExceptionInboxItem, "id" | "kind">) => e.kind === "captcha" || e.id.startsWith("captcha:")
    : (e: Pick<ExceptionInboxItem, "id" | "kind">) => e.id === "system:circuit_breaker" || e.id === "system:pre_dispatch_refund_incomplete";
  return (match(resolved) || (phase === "paused_circuit_breaker" && resolved.kind === "system_error")) && !remaining.some(match);
}

async function hydrateFromStorageOnce(): Promise<AutopilotRunState> {
  const saved = await readKey<Partial<AutopilotRunState>>(AUTOPILOT_STATE_KEY);
  if (!saved) { liveState.swVersion = getSwVersion(); return liveState; }
  const phase: AutopilotPhase = saved.phase ?? "idle", now = Date.now();
  const awaitingExpired = phase === "awaiting_confirm" && isPendingConfirmExpired({ phase, pendingConfirm: saved.pendingConfirm ?? null, leaseUntilMs: saved.leaseUntilMs }, now);
  const awaiting = phase === "awaiting_confirm" && Boolean(saved.pendingConfirm) && !awaitingExpired;
  const crashed = Boolean(saved.running) && !awaiting, reset = (crashed && TRANSIENT_PHASES.has(phase)) || awaitingExpired;
  let exceptions = Array.isArray(saved.exceptions) ? [...saved.exceptions] : [], recentLogs = Array.isArray(saved.recentLogs) ? saved.recentLogs.slice(0, 40) : [];
  if (awaitingExpired) {
    const exc = buildConfirmExpiredException({ pendingConfirm: saved.pendingConfirm ?? null, queue: saved.queue, cursor: saved.cursor, submittedAny: saved.submittedAny }, now);
    exceptions = [exc, ...exceptions.filter((e) => e.id !== exc.id)];
    recentLogs = [{ ts: now, level: "warn" as const, layer: "L3" as const, text: exc.title }, ...recentLogs].slice(0, 40);
    pendingHydratedExpiryExc = exc;
  }
  liveState = {
    ...initialAutopilotState(), ...saved, swVersion: getSwVersion(),
    running: crashed || awaitingExpired ? false : Boolean(saved.running), phase: reset ? "idle" : phase,
    currentTaskText: awaitingExpired ? "上一轮待确认发件已超时收尾 · 待命中" : (reset ? IDLE_TASK_TEXT : (saved.currentTaskText || IDLE_TASK_TEXT)),
    leaseUntilMs: crashed || awaitingExpired ? undefined : saved.leaseUntilMs,
    queue: awaitingExpired ? [] : (Array.isArray(saved.queue) ? saved.queue : undefined),
    cursor: awaitingExpired ? 0 : (typeof saved.cursor === "number" ? saved.cursor : undefined),
    workerTabId: typeof saved.workerTabId === "number" ? saved.workerTabId : undefined,
    stopRequested: Boolean(saved.stopRequested), pendingConfirm: awaiting ? (saved.pendingConfirm ?? null) : null,
    exceptions, recentLogs, liveRefundedOrderIds: Array.isArray(saved.liveRefundedOrderIds) ? saved.liveRefundedOrderIds : [],
  };
  if (crashed) try { void chrome?.storage?.local?.set?.({ [AUTOPILOT_STATE_KEY]: liveState }); } catch {}
  return liveState;
}
export const ensureHydrated = (): Promise<AutopilotRunState> => (hydrationPromise ??= hydrateFromStorageOnce());

export async function expireStaleAwaitingConfirmIfNeeded(nowMs = Date.now(), opts?: { ignoreLock?: boolean }): Promise<boolean> {
  await ensureHydrated();
  if (pendingHydratedExpiryExc) { const exc = pendingHydratedExpiryExc; pendingHydratedExpiryExc = null; await persistAutopilotState(); void notifyOperatorAlert(exc); return true; }
  if ((!opts?.ignoreLock && activeWorkflowLock !== null) || !isPendingConfirmExpired(liveState, nowMs)) return false;
  const exc = buildConfirmExpiredException(liveState, nowMs);
  Object.assign(liveState, { running: false, phase: "idle", pendingConfirm: null, queue: [], cursor: 0, leaseUntilMs: undefined, currentTaskText: "上一轮待确认发件已超时收尾 · 待命中" });
  liveState.recentLogs = [{ ts: nowMs, level: "warn" as const, layer: "L3" as const, text: exc.title }, ...liveState.recentLogs].slice(0, 40);
  await upsertException(exc, true);
  return true;
}

export const persistAutopilotState = (): Promise<void> => enqueueStorageOp(async () => {
  await ensureHydrated();
  await writeKeys({ [AUTOPILOT_STATE_KEY]: { ...liveState, swVersion: getSwVersion(), stopRequested: Boolean(liveState.stopRequested), recentLogs: liveState.recentLogs.slice(0, 40) } });
});
export async function appendLog(level: AutopilotLogEntry["level"], layer: AutopilotLogEntry["layer"], text: string): Promise<void> {
  await ensureHydrated(); liveState.recentLogs = [{ ts: Date.now(), level, layer, text }, ...liveState.recentLogs].slice(0, 40); await persistAutopilotState();
}
export async function upsertException(item: Omit<ExceptionInboxItem, "createdAt"> & { createdAt?: number }, alertOperator = true): Promise<void> {
  await ensureHydrated();
  const full: ExceptionInboxItem = { createdAt: Date.now(), ...item }, idx = liveState.exceptions.findIndex((e) => e.id === full.id);
  if (idx < 0) liveState.exceptions = [full, ...liveState.exceptions]; else liveState.exceptions[idx] = { ...liveState.exceptions[idx]!, ...full };
  await persistAutopilotState();
  if (alertOperator && idx < 0) void notifyOperatorAlert(full);
}
export async function removeException(id: string): Promise<void> {
  await ensureHydrated();
  const prevLen = liveState.exceptions.length; liveState.exceptions = liveState.exceptions.filter((e) => e.id !== id);
  if (liveState.exceptions.length !== prevLen) await persistAutopilotState();
}
export async function resolveExceptionState(exceptionId: string): Promise<{ resumed: boolean; state: AutopilotRunState }> {
  await ensureHydrated();
  const resolvedItem = liveState.exceptions.find((e) => e.id === exceptionId);
  await removeException(exceptionId);
  const resumed = canResumeFromResolvedException(liveState.phase, resolvedItem, liveState.exceptions);
  if (resumed) { Object.assign(liveState, { phase: "idle", consecutiveFailures: 0, currentTaskText: "异常已清除，待命中" }); await persistAutopilotState(); }
  return { resumed, state: liveState };
}

export async function loadSettings(): Promise<CopilotSettings> {
  const s = (await readKey<Partial<CopilotSettings>>(SETTINGS_KEY)) ?? {}, d = DEFAULT_COPILOT_SETTINGS;
  const str = (v: unknown, fb: string, allowEmpty = false) => (typeof v === "string" && (allowEmpty || v.trim()) ? v.trim() : fb);
  const intMin = (v: unknown, min: number, fb: number) => (typeof v === "number" && Number.isFinite(v) && v >= min ? Math.round(v) : fb);
  const numOpt = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const bool = (v: unknown, fb: boolean) => (typeof v === "boolean" ? v : fb);
  const hhmm = (v: unknown, fb: string) => (typeof v === "string" && /^\d{2}:\d{2}$/.test(v.trim()) ? v.trim() : fb);
  const adminToken = str(s.adminToken, "", true), derivedExp = adminToken ? (numOpt(s.adminTokenExpiresAt) ?? decodeJwtExpMs(adminToken) ?? undefined) : undefined;
  const deviceId = str(s.deviceId, "", true) || undefined, refreshToken = str(s.refreshToken, "", true) || undefined, refreshTokenExpiresAt = numOpt(s.refreshTokenExpiresAt);
  const rawSchema = numOpt(s.settingsSchemaVersion) ?? 1, rawSync = intMin(s.orderSyncIntervalMin, 3, d.orderSyncIntervalMin);
  const migratedSync = rawSchema < CURRENT_SETTINGS_SCHEMA_VERSION && rawSync === 30 ? d.orderSyncIntervalMin : rawSync;
  const loaded: CopilotSettings = {
    settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION, endpointUrl: str(s.endpointUrl, d.endpointUrl), adminToken,
    ...(derivedExp !== undefined ? { adminTokenExpiresAt: derivedExp } : {}), ...(deviceId ? { deviceId } : {}),
    ...(refreshToken ? { refreshToken } : {}), ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
    doudianShopId: str(s.doudianShopId, d.doudianShopId), primaryCarrier: str(s.primaryCarrier, d.primaryCarrier), fallbackCarrier: str(s.fallbackCarrier, d.fallbackCarrier, true),
    maxFreightFen: typeof s.maxFreightFen === "number" && Number.isSafeInteger(s.maxFreightFen) && s.maxFreightFen > 0 ? s.maxFreightFen : d.maxFreightFen,
    autopilotEnabled: bool(s.autopilotEnabled, d.autopilotEnabled),
    autopilotMode: s.autopilotMode === "assist_fill" || s.autopilotMode === "confirm_countdown" || s.autopilotMode === "full_auto" ? s.autopilotMode : d.autopilotMode,
    orderSyncIntervalMin: migratedSync, enableAutoStockCap: bool(s.enableAutoStockCap, d.enableAutoStockCap),
    enableInternalFlagSync: bool(s.enableInternalFlagSync, d.enableInternalFlagSync), enableZeroHumanAutoReship: bool(s.enableZeroHumanAutoReship, d.enableZeroHumanAutoReship),
    enableAutoGuardFix: bool(s.enableAutoGuardFix, d.enableAutoGuardFix), dispatchTimeCst: hhmm(s.dispatchTimeCst, d.dispatchTimeCst), reconcileTimeCst: hhmm(s.reconcileTimeCst, d.reconcileTimeCst),
    minPaceDelayMs: intMin(s.minPaceDelayMs, 1500, d.minPaceDelayMs), maxPaceDelayMs: intMin(s.maxPaceDelayMs, 2000, d.maxPaceDelayMs), consecutiveFailLimit: intMin(s.consecutiveFailLimit, 1, d.consecutiveFailLimit),
    l1FastModelUrl: str(s.l1FastModelUrl, "", true), l1FastModelKey: str(s.l1FastModelKey, "", true),
    l1MinConfidence: typeof s.l1MinConfidence === "number" && s.l1MinConfidence > 0 && s.l1MinConfidence <= 1 ? s.l1MinConfidence : d.l1MinConfidence,
    l2SlowModelUrl: str(s.l2SlowModelUrl, "", true), l2SlowModelKey: str(s.l2SlowModelKey, "", true), alertWebhookUrl: str(s.alertWebhookUrl, "", true),
  };
  if (rawSchema < CURRENT_SETTINGS_SCHEMA_VERSION && Object.keys(s).length > 0 && migratedSync !== rawSync) chrome.storage?.local?.set?.({ [SETTINGS_KEY]: loaded }).catch?.(() => {});
  return loaded;
}

export const saveSettings = (patch: Partial<CopilotSettings>): Promise<CopilotSettings> => enqueueStorageOp(async () => {
  const prev = await loadSettings(), endpointChanged = typeof patch.endpointUrl === "string" && patch.endpointUrl.trim().length > 0 && patch.endpointUrl.trim() !== prev.endpointUrl.trim();
  const next: CopilotSettings = { ...prev, ...(endpointChanged ? { adminToken: "", adminTokenExpiresAt: undefined, deviceId: "", refreshToken: "", refreshTokenExpiresAt: undefined } : {}), ...patch, settingsSchemaVersion: CURRENT_SETTINGS_SCHEMA_VERSION };
  for (const [label, url, req] of [["后台服务地址", next.endpointUrl, true], ["L1 快模型接口", next.l1FastModelUrl, false], ["L2 慢系统模型接口", next.l2SlowModelUrl, false], ["异常推送 Webhook", next.alertWebhookUrl, false]] as const) {
    const clean = url.trim();
    if (!clean) { if (req) throw new Error(`${label}不能为空`); }
    else if (!isAllowedExternalEndpointUrl(clean)) throw new Error(`${label}协议非法：仅允许 https:// 或本机 http://localhost / http://127.0.0.1`);
  }
  if (patch.adminToken !== undefined && patch.adminTokenExpiresAt === undefined) next.adminTokenExpiresAt = decodeJwtExpMs(next.adminToken) ?? undefined;
  const writes: Record<string, unknown> = { [SETTINGS_KEY]: next };
  if (endpointChanged) {
    await ensureHydrated();
    const workerTabId = liveState.workerTabId;
    liveState = { ...initialAutopilotState(), ...(workerTabId !== undefined ? { workerTabId } : {}) };
    writes[AUTOPILOT_STATE_KEY] = { ...liveState, swVersion: getSwVersion() };
    writes[DAILY_PROGRESS_KEY] = emptyDaily(getCstDateKey());
  }
  await writeKeys(writes);
  return next;
});

export async function loadDailyProgress(nowMs = Date.now()): Promise<DailyProgressRecord> {
  const today = getCstDateKey(nowMs), base = emptyDaily(today), saved = await readKey<Partial<DailyProgressRecord>>(DAILY_PROGRESS_KEY);
  return !saved || saved.dateKey !== today ? base : {
    ...base, ...saved, dateKey: today, ordersSyncedCount: Number(saved.ordersSyncedCount ?? 0),
    refundsBlockedCount: Number(saved.refundsBlockedCount ?? 0), shippedWaybillCount: Number(saved.shippedWaybillCount ?? 0),
    shippedWeaverIds: Array.isArray(saved.shippedWeaverIds) ? saved.shippedWeaverIds.map(String) : [],
  };
}
export const saveDailyProgress = (patch: Partial<DailyProgressRecord>, nowMs = Date.now()): Promise<DailyProgressRecord> => enqueueStorageOp(async () => {
  const cur = await loadDailyProgress(nowMs);
  const next: DailyProgressRecord = { ...cur, ...patch, dateKey: cur.dateKey, shippedWeaverIds: Array.isArray(patch.shippedWeaverIds) ? [...new Set(patch.shippedWeaverIds)] : cur.shippedWeaverIds };
  await writeKeys({ [DAILY_PROGRESS_KEY]: next });
  return next;
});

export async function loadPendingBridgePair(): Promise<PendingBridgePairRequest | null> {
  const s = await readKey<Partial<PendingBridgePairRequest>>(PENDING_BRIDGE_PAIR_KEY);
  if (!s || typeof s.pairingCode !== "string" || typeof s.targetEndpointUrl !== "string") return null;
  return { pairingCode: s.pairingCode, targetEndpointUrl: s.targetEndpointUrl, currentEndpointUrl: typeof s.currentEndpointUrl === "string" ? s.currentEndpointUrl : "", ...(typeof s.sourceTabUrl === "string" ? { sourceTabUrl: s.sourceTabUrl } : {}), requestedAt: typeof s.requestedAt === "number" ? s.requestedAt : Date.now() };
}
export const savePendingBridgePair = (req: PendingBridgePairRequest): Promise<PendingBridgePairRequest> => enqueueStorageOp(async () => { await writeKeys({ [PENDING_BRIDGE_PAIR_KEY]: req }); return req; });
export const clearPendingBridgePair = (): Promise<void> => enqueueStorageOp(async () => {
  if (typeof chrome.storage.local.remove === "function") { await chrome.storage.local.remove(PENDING_BRIDGE_PAIR_KEY); broadcastStateUpdate(); }
  else await writeKeys({ [PENDING_BRIDGE_PAIR_KEY]: null });
});

export function resetStateStoreMemoryForTest(): void {
  liveState = initialAutopilotState(); hydrationPromise = activeWorkflowLock = pendingHydratedExpiryExc = refreshSessionInFlight = null;
  storageWriteTail = Promise.resolve(); lastAutoRecoverProbeAt = 0;
}

export async function notifyOperatorAlert(item: ExceptionInboxItem, opts?: { sendWebhook?: boolean }): Promise<void> {
  const safeTitle = redactSensitiveText(item.title), safeDetail = redactSensitiveText(item.detail);
  try { chrome.notifications?.create?.(`wxtz_${item.id}`, { type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"), title: `无限天真 · ${safeTitle}`, message: safeDetail, priority: item.severity === "critical" ? 2 : 1 }); } catch {}
  if (opts?.sendWebhook === false) return;
  const webhookUrl = (await loadSettings()).alertWebhookUrl.trim();
  if (!webhookUrl) return;
  if (!isAllowedExternalEndpointUrl(webhookUrl)) return appendLog("warn", "L0", "手机推送 Webhook 地址协议不安全，已拒绝发送（仅允许 https:// 或本机 http://localhost / http://127.0.0.1）");
  try {
    const text = `[无限天真无人发件提醒] ${safeTitle}\n${safeDetail}`;
    const res = await fetch(webhookUrl, { method: "POST", signal: AbortSignal.timeout(6_000), headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msgtype: "text", text: { content: text }, content: { text } }) });
    if (!res.ok) await appendLog("warn", "L0", `手机推送 Webhook 返回 HTTP ${res.status}，请检查机器人地址或站点权限`);
  } catch (err) { await appendLog("warn", "L0", `手机推送 Webhook 发送失败：${errText(err).slice(0, 80)}`); }
}

export async function invokeWxtzApi<T = unknown>(endpointUrl: string, adminToken: string, action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const cleanUrl = endpointUrl.trim();
  if (!cleanUrl) throw new Error("请先在右上角「设置」填写后台地址并登录");
  if (!isAllowedExternalEndpointUrl(cleanUrl)) throw new Error("后台服务地址协议不安全：仅允许 https:// 或本机 http://localhost / http://127.0.0.1");
  const res = await fetch(cleanUrl, {
    method: "POST", signal: AbortSignal.timeout(15_000),
    headers: { "Content-Type": "application/json", ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}) },
    body: JSON.stringify({ action, ...(adminToken ? { adminToken } : {}), payload }),
  });
  const raw = await res.text();
  let body: { ok?: boolean; data?: T; code?: string; message?: string };
  try { body = raw ? JSON.parse(raw) : {}; } catch { throw new Error(`[HTTP_${res.status}] 后台返回异常：${raw.slice(0, 120)}`); }
  if (!res.ok && !body.code) throw new Error(`[HTTP_${res.status}] ${body.message ?? "后台请求失败"}`);
  if (!body.ok) {
    const msg = body.message ?? "后台请求失败";
    throw new Error(body.code === "NOT_FOUND" && /Unknown cloud action/i.test(msg) ? `云端后台版本过旧（缺少 ${action} 接口），请先重新部署 wxtz-api 云函数` : `[${body.code ?? "ERROR"}] ${msg}`);
  }
  return body.data as T;
}

export async function clearAuthExpiredPauseIfRecovered(taskText: string): Promise<void> {
  await removeException("auth:expired");
  if (liveState.phase === "paused_auth_expired") { Object.assign(liveState, { phase: "idle", currentTaskText: taskText }); await persistAutopilotState(); }
}

export function tryAutoConnectOrRefreshSession(settingsOverride?: CopilotSettings): Promise<AutoConnectResult> {
  if (refreshSessionInFlight) return refreshSessionInFlight;
  let run: Promise<AutoConnectResult> | null = null;
  run = (async () => {
    try {
      const cur = settingsOverride ?? (await loadSettings()), cleanUrl = cur.endpointUrl.trim();
      if (!cleanUrl || !isAllowedExternalEndpointUrl(cleanUrl)) return { connected: false, method: "none" as const, settings: cur, reason: "后台地址未配置" };
      if (cur.deviceId && cur.refreshToken && (!cur.refreshTokenExpiresAt || cur.refreshTokenExpiresAt > Date.now())) {
        try {
          const r = await invokeWxtzApi<{ token: string; expiresAt: number; deviceId: string; refreshToken: string; refreshExpiresAt: number }>(cleanUrl, "", "admin.refreshSession", { deviceId: cur.deviceId, refreshToken: cur.refreshToken });
          const next = await saveSettings({ endpointUrl: cleanUrl, adminToken: r.token, adminTokenExpiresAt: r.expiresAt, deviceId: r.deviceId, refreshToken: r.refreshToken, refreshTokenExpiresAt: r.refreshExpiresAt });
          await clearAuthExpiredPauseIfRecovered("后台会话已自动无感续期，待命中");
          await appendLog("ok", "L0", "后台会话已静默无感续期（自动顺延 30 天免重登）");
          return { connected: true, method: "refresh" as const, settings: next };
        } catch (err) {
          const msg = errText(err);
          if (isAuthExpiredError(err) || /已过期|已吊销|口令已变更|校验失败/.test(msg)) await saveSettings({ deviceId: "", refreshToken: "", refreshTokenExpiresAt: undefined }).catch(() => {});
          if (!isLocalhostEndpointUrl(cleanUrl)) return { connected: false, method: "none" as const, settings: cur, reason: msg };
        }
      }
      if (isLocalhostEndpointUrl(cleanUrl)) {
        try {
          const res = await fetch(`${new URL(cleanUrl).origin}/__dev/bootstrap`, { method: "GET", signal: AbortSignal.timeout(4000) });
          const b = res.ok ? ((await res.json()) as { ok?: boolean; apiUrl?: string; adminToken?: string }) : null;
          if (b?.ok && typeof b.adminToken === "string" && b.adminToken.split(".").length === 3) {
            const next = await saveSettings({ endpointUrl: b.apiUrl && isLocalhostEndpointUrl(b.apiUrl) ? b.apiUrl : cleanUrl, adminToken: b.adminToken, adminTokenExpiresAt: decodeJwtExpMs(b.adminToken) ?? undefined });
            await clearAuthExpiredPauseIfRecovered("已自动免密接入本机后台，待命中");
            await appendLog("ok", "L0", "已自动免密接入本机联调后台");
            return { connected: true, method: "local_bootstrap" as const, settings: next };
          }
        } catch {}
      }
      return { connected: false, method: "none" as const, settings: cur };
    } finally { if (refreshSessionInFlight === run) refreshSessionInFlight = null; }
  })();
  return (refreshSessionInFlight = run);
}

export async function callCloud<T = unknown>(settings: CopilotSettings, action: string, payload: Record<string, unknown> = {}): Promise<T> {
  let active = settings;
  if (!active.adminToken) { const auto = await tryAutoConnectOrRefreshSession(active); if (auto.connected) active = auto.settings; }
  try { return await invokeWxtzApi<T>(active.endpointUrl, active.adminToken, action, payload); }
  catch (err) {
    if (isAuthExpiredError(err)) { const auto = await tryAutoConnectOrRefreshSession(active); if (auto.connected) return invokeWxtzApi<T>(auto.settings.endpointUrl, auto.settings.adminToken, action, payload); }
    throw err;
  }
}

export async function pauseAutopilot(phase: "paused_auth_expired" | "paused_captcha" | "paused_circuit_breaker", exc?: Omit<ExceptionInboxItem, "createdAt">, taskText?: string): Promise<void> {
  Object.assign(liveState, { phase, running: false, pendingConfirm: null, leaseUntilMs: undefined, ...(taskText ? { currentTaskText: taskText } : {}) });
  if (exc) await upsertException(exc, true);
  await persistAutopilotState();
}

export const raiseAuthExpiredPause = (detail: string) =>
  pauseAutopilot("paused_auth_expired", { id: "auth:expired", kind: "auth_expired", severity: "critical", title: "后台登录凭证已过期或即将过期，自动任务已暂停", detail }, "后台或抖店登录凭证已过期，自动任务已暂停");

export async function ensureValidAdminSession(settings: CopilotSettings, minHeadroomMs = 0): Promise<CopilotSettings> {
  const expiresAt = settings.adminTokenExpiresAt ?? decodeJwtExpMs(settings.adminToken);
  if (!settings.adminToken || (expiresAt !== null && isTokenExpiringSoon(expiresAt, Math.max(minHeadroomMs, PROACTIVE_REFRESH_WINDOW_MS)))) {
    const auto = await tryAutoConnectOrRefreshSession(settings);
    if (auto.connected) return auto.settings;
  }
  if (!settings.adminToken) { await raiseAuthExpiredPause("尚未登录后台，请在驾驶舱顶部一键登录或输入运营口令。"); throw new Error("AUTH_EXPIRED: 请先登录后台"); }
  if (expiresAt !== null && isTokenExpiringSoon(expiresAt, minHeadroomMs)) {
    const mins = Math.max(0, Math.floor((expiresAt - Date.now()) / 60_000));
    const msg = mins <= 0 ? "后台登录令牌已过期且自动续期失败，请点「一键登录」或重新输入运营口令恢复。" : `后台登录令牌仅剩 ${mins} 分钟（低于发件安全余量 30 分钟），自动续期暂未成功，请重新登录。`;
    await raiseAuthExpiredPause(msg); throw new Error(`AUTH_EXPIRED: ${msg}`);
  }
  return settings;
}

async function queryFxgTabs(lastFocusedWindow = false): Promise<chrome.tabs.Tab[]> {
  try { return (await chrome.tabs.query({ ...(lastFocusedWindow ? { lastFocusedWindow: true } : {}), url: ["https://fxg.jinritemai.com/*"] })) ?? []; }
  catch { try { return ((await chrome.tabs.query(lastFocusedWindow ? { lastFocusedWindow: true } : {})) ?? []).filter((t) => Boolean(t.url?.startsWith("https://fxg.jinritemai.com/"))); } catch { return []; } }
}

export async function tryAutoRecoverPausedState(handlers?: { runAutoOrderSync?: () => Promise<unknown> }, opts?: { force?: boolean; triggerSync?: boolean }): Promise<{ recovered: boolean; reason?: string }> {
  await ensureHydrated();
  if (liveState.running || activeWorkflowLock !== null || (liveState.phase !== "paused_auth_expired" && liveState.phase !== "paused_captcha")) return { recovered: false };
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
  const cleanTab = (await queryFxgTabs()).find((t) => typeof t.id === "number" && t.url && !isLoginUrl(t.url) && classifyPageUrl(t.url) !== "unsupported");
  if (!cleanTab?.id) {
    const exc = liveState.exceptions.find((e) => e.id === "auth:expired");
    if (liveState.phase === "paused_auth_expired" && exc && !/抖店/.test(exc.title + exc.detail)) {
      await clearAuthExpiredPauseIfRecovered("后台凭证已自动续期，待命中");
      if (opts?.triggerSync && handlers?.runAutoOrderSync) void handlers.runAutoOrderSync().catch(() => {});
      return { recovered: true, reason: "admin_session_restored" };
    }
    return { recovered: false, reason: "no_clean_fxg_tab" };
  }
  try {
    const probe = await sendTabCommandToId<{ ready?: boolean; authExpired?: boolean; blockingAlerts?: string[] }>(cleanTab.id, { type: "COPILOT_WAIT_READY", payload: { timeoutMs: 1200 } });
    if (probe?.authExpired) return { recovered: false, reason: "doudian_still_logged_out" };
    if (liveState.phase === "paused_captcha" && ((probe?.blockingAlerts?.length ?? 0) > 0 || !probe?.ready)) return { recovered: false, reason: "captcha_still_visible" };
  } catch { return { recovered: false, reason: "tab_not_ready" }; }

  const isAuth = liveState.phase === "paused_auth_expired";
  if (isAuth) await removeException("auth:expired");
  else liveState.exceptions = liveState.exceptions.filter((e) => e.kind !== "captcha" && !e.id.startsWith("captcha:"));
  Object.assign(liveState, { phase: "idle", consecutiveFailures: 0, currentTaskText: isAuth ? "检测到登录已恢复，自动继续守护" : "检测到安全校验已通过，自动继续守护" });
  await appendLog("ok", "L0", isAuth ? "检测到抖店与后台登录均已恢复，已自动解除暂停" : "检测到安全校验弹窗已消失，已自动恢复运行");
  await persistAutopilotState();
  if (opts?.triggerSync && handlers?.runAutoOrderSync) void handlers.runAutoOrderSync().catch(() => {});
  return { recovered: true };
}

export async function handleAuthErrorIfDetected(err: unknown): Promise<boolean> {
  if (!isAuthExpiredError(err)) return false;
  await raiseAuthExpiredPause(`认证失败（${errText(err).slice(0, 80)}），请重新登录后台或抖店后再恢复。`);
  return true;
}

export function decideScheduledDailyTask(input: {
  nowMs: number; settings: Pick<CopilotSettings, "reconcileTimeCst" | "dispatchTimeCst">;
  daily: Pick<DailyProgressRecord, "dateKey" | "reconcileDateKey" | "dispatchAttemptedDateKey" | "parcelsAt" | "shippedAt" | "reconcileFailureCount" | "reconcileNextRetryAt" | "dispatchFailureCount" | "dispatchNextRetryAt">;
}): "reconcile" | "dispatch" | null {
  const today = getCstDateKey(input.nowMs), hm = formatCstHm(input.nowMs), sameDay = input.daily.dateKey === today;
  const blocked = (cnt?: number, retryAt?: number) => sameDay && ((cnt ?? 0) >= DAILY_TASK_MAX_FAILED_ATTEMPTS || (typeof retryAt === "number" && input.nowMs < retryAt));
  if (hm >= input.settings.reconcileTimeCst && input.daily.reconcileDateKey !== today && !input.daily.parcelsAt && !blocked(input.daily.reconcileFailureCount, input.daily.reconcileNextRetryAt)) return "reconcile";
  if (hm >= input.settings.dispatchTimeCst && input.daily.dispatchAttemptedDateKey !== today && !input.daily.shippedAt && !blocked(input.daily.dispatchFailureCount, input.daily.dispatchNextRetryAt)) return "dispatch";
  return null;
}

export async function syncAlarms(settings: CopilotSettings, opts?: { forceRecreate?: boolean }) {
  const created: string[] = [], cleared: string[] = [], unchanged: string[] = [];
  if (!chrome?.alarms?.create) return { created, cleared, unchanged };
  const getAlarm = (name: string) => (typeof chrome.alarms.get === "function" ? chrome.alarms.get(name) : Promise.resolve(undefined));
  if (!settings.autopilotEnabled) {
    for (const name of [ALARM_ORDER_SYNC, ALARM_DAILY_CLOCK]) if ((await getAlarm(name)) || opts?.forceRecreate) { await chrome.alarms.clear(name); cleared.push(name); }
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
  handlers: { runAutoOrderSync: () => Promise<{ ok?: boolean; shouldTriggerDispatch?: boolean } | unknown>; runAutoReconcile: (includeBills: boolean) => Promise<unknown>; runDispatchWave: () => Promise<unknown> },
  nowMs = Date.now(),
): Promise<{ executed: "order_sync" | "reconcile" | "dispatch" | "skipped" }> {
  await expireStaleAwaitingConfirmIfNeeded(nowMs);
  let settings = await loadSettings();
  if (!settings.autopilotEnabled) return { executed: "skipped" };
  if (liveState.phase === "paused_auth_expired" || liveState.phase === "paused_captcha") {
    const lastProbe = typeof liveState.lastAlarmRecoverProbeAt === "number" ? liveState.lastAlarmRecoverProbeAt : 0;
    if (alarm.name !== ALARM_DAILY_CLOCK || lastProbe === 0 || nowMs < lastProbe || nowMs - lastProbe >= ALARM_DAILY_RECOVER_THROTTLE_MS) {
      if (alarm.name === ALARM_DAILY_CLOCK) { liveState.lastAlarmRecoverProbeAt = nowMs; await persistAutopilotState(); }
      await tryAutoRecoverPausedState(undefined, { force: true, triggerSync: false });
      settings = await loadSettings();
    }
  }
  if (liveState.running || shouldBlockAlarmForPhase(liveState.phase)) return { executed: "skipped" };
  if (!settings.adminToken) { const auto = await tryAutoConnectOrRefreshSession(settings); if (!auto.connected) return { executed: "skipped" }; settings = auto.settings; }
  const runSafely = async <T>(label: string, fn: () => Promise<T>): Promise<{ ok: boolean; value?: T }> => {
    try { return { ok: true, value: await fn() }; } catch (err) { await appendLog("warn", "L0", `${label}：${errText(err)}`); return { ok: false }; }
  };
  if (alarm.name === ALARM_ORDER_SYNC) {
    const run = await runSafely("定时单页差值对账跳过", handlers.runAutoOrderSync);
    if ((run.value as { shouldTriggerDispatch?: boolean } | undefined)?.shouldTriggerDispatch && settings.autopilotMode === "full_auto" && !liveState.running && !shouldBlockAlarmForPhase(liveState.phase)) {
      await runSafely("织女封袋即时自动寄件异常", handlers.runDispatchWave);
    }
    return { executed: "order_sync" };
  }
  if (alarm.name === ALARM_DAILY_CLOCK) {
    const daily = await loadDailyProgress(nowMs), task = decideScheduledDailyTask({ nowMs, settings, daily });
    if (task) {
      const isRec = task === "reconcile", label = isRec ? "早盘自动收尾" : "定时自动发件";
      const run = await runSafely(`${label}异常`, () => (isRec ? handlers.runAutoReconcile(true) : handlers.runDispatchWave()));
      const completed = run.ok && !isPausedPhase(liveState.phase) && !(run.value && typeof run.value === "object" && (run.value as { ok?: boolean }).ok === false);
      if (completed) await saveDailyProgress(isRec ? { reconcileDateKey: getCstDateKey(nowMs), reconcileFailureCount: 0, reconcileNextRetryAt: undefined } : { dispatchAttemptedDateKey: getCstDateKey(nowMs), dispatchFailureCount: 0, dispatchNextRetryAt: undefined }, nowMs);
      else if (!isPausedPhase(liveState.phase)) {
        const nextCount = ((isRec ? daily.reconcileFailureCount : daily.dispatchFailureCount) ?? 0) + 1;
        const backoff = DAILY_TASK_RETRY_BACKOFF_MS[Math.min(nextCount - 1, DAILY_TASK_RETRY_BACKOFF_MS.length - 1)]!;
        await saveDailyProgress(isRec ? { reconcileFailureCount: nextCount, reconcileNextRetryAt: nowMs + backoff } : { dispatchFailureCount: nextCount, dispatchNextRetryAt: nowMs + backoff }, nowMs);
        if (nextCount >= DAILY_TASK_MAX_FAILED_ATTEMPTS) await appendLog("warn", "L0", `${label}今日已连续失败 ${nextCount} 次，暂停今日自动重试`);
      }
      return { executed: task };
    }
  }
  return { executed: "skipped" };
}

export async function sendTabCommandToId<T = unknown>(tabId: number, command: ContentCommand, timeoutMs = 35_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = chrome.tabs.sendMessage<{ ok: boolean; data?: T; error?: string }>(tabId, command);
    const resp = timeoutMs > 0 ? await Promise.race([p, new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`页面指令超时（${Math.round(timeoutMs / 1000)}s，目标标签页可能被系统休眠或加载卡住）`)), timeoutMs); })]) : await p;
    if (!resp) throw new Error("页面脚本未响应，请刷新当前抖店页面后再试");
    if (!resp.ok) throw new Error(resp.error || "页面操作失败");
    return resp.data as T;
  } catch (err) {
    const msg = errText(err);
    if (msg.includes("Receiving end does not exist") || msg.includes("Could not establish connection")) throw new Error("页面还在加载中，请稍等 1 秒或刷新抖店页面");
    throw err;
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

export const switchPostTab = (tabId: number, tab: "pending" | "shipped") => sendTabCommandToId(tabId, { type: "P0_SWITCH_ONLINE_POST_TAB", payload: { tab } }).catch(() => {});

export async function sendTabCommand<T = unknown>(command: ContentCommand, pinnedTabId?: number): Promise<T> {
  let tab: chrome.tabs.Tab | null = null;
  if (typeof pinnedTabId === "number") { try { const t = await chrome.tabs.get(pinnedTabId); if (t?.id && classifyPageUrl(t.url ?? "") !== "unsupported") tab = t; } catch {} }
  tab ??= await getActiveTab();
  if (!tab?.id) throw new Error("未找到当前打开的浏览器页面");
  if (isLoginUrl(tab.url)) throw new Error("AUTH_EXPIRED: 抖店已跳转登录页，请重新登录抖店后台");
  if (classifyPageUrl(tab.url ?? "") === "unsupported") throw new Error("当前不是抖店后台页面（fxg.jinritemai.com）");
  return sendTabCommandToId<T>(tab.id, command);
}

export function waitForTabComplete(tabId: number, timeoutMs = 12_000): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer); resolve(); } };
    const listener = (id: number, info: { status?: string }) => { if (id === tabId && info.status === "complete") finish(); };
    const timer = setTimeout(finish, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((t) => { if (t?.status === "complete") finish(); }).catch(() => {});
  });
}

export async function ensureDoudianPage(pageKind: SupportedDoudianPageKind, waitReadyMs = 4200, preferredTabId?: number, opts?: EnsureDoudianPageOptions) {
  const targetUrl = DOUDIAN_PAGE_URLS[pageKind];
  if (!targetUrl?.startsWith("https://fxg.jinritemai.com/")) throw new Error("不允许跳转到非抖店页面");
  const background = Boolean(opts?.background), avoidTabId = opts?.avoidTabId;
  const isExact = (url?: string) => Boolean(url && !isLoginUrl(url) && classifyPageUrl(url) === pageKind && (pageKind !== "order_list" || url.includes("tab=stock_up")));
  const tryGet = async (id?: number) => { if (typeof id !== "number") return null; try { return await chrome.tabs.get(id); } catch { return null; } };
  let tab: chrome.tabs.Tab | null = null, navigated = false;

  if (background) {
    const cid = typeof preferredTabId === "number" && preferredTabId !== avoidTabId ? preferredTabId : (typeof liveState.workerTabId === "number" && liveState.workerTabId !== avoidTabId ? liveState.workerTabId : undefined);
    const c = await tryGet(cid);
    if (c?.id && c.id !== avoidTabId && c.active !== true) tab = c;
    if (tab?.id) { if (!isExact(tab.url)) { await chrome.tabs.update(tab.id, { url: targetUrl }); navigated = true; } }
    else { tab = await chrome.tabs.create({ url: targetUrl, active: false }); navigated = true; }
    if (tab?.id && tab.id !== avoidTabId && !(typeof liveState.workerTabId === "number" && liveState.workerTabId === avoidTabId)) liveState.workerTabId = tab.id;
  } else {
    tab = (await tryGet(preferredTabId)) ?? (await getActiveTab());
    if (!(tab?.id && isExact(tab.url))) {
      if (tab?.id && (tab.url ?? "").startsWith("https://fxg.jinritemai.com/")) { await chrome.tabs.update(tab.id, { url: targetUrl, active: true }); navigated = true; }
      else {
        const candidates = await chrome.tabs.query({ lastFocusedWindow: true, url: ["https://fxg.jinritemai.com/*"] });
        const reusable = candidates.find((x) => x.id && x.id !== liveState.workerTabId) ?? candidates[0];
        if (reusable?.id) { navigated = !isExact(reusable.url); await chrome.tabs.update(reusable.id, navigated ? { url: targetUrl, active: true } : { active: true }); tab = reusable; }
        else { tab = await chrome.tabs.create({ url: targetUrl, active: true }); navigated = true; }
      }
    }
    if (tab?.id && tab.id === liveState.workerTabId) liveState.workerTabId = undefined;
  }
  if (!tab?.id) throw new Error("无法打开抖店目标页面");
  if (navigated) await waitForTabComplete(tab.id, 12_000);
  try { if (isLoginUrl((await chrome.tabs.get(tab.id)).url)) throw new Error("AUTH_EXPIRED: 抖店已跳转至登录页，请重新登录抖店后台"); }
  catch (err) { if (err instanceof Error && err.message.startsWith("AUTH_EXPIRED:")) throw err; }

  const waitPing = async (n: number) => { for (let i = 0; i < n; i++) { try { await sendTabCommandToId(tab!.id!, { type: "COPILOT_PING" }); return true; } catch { await swSleep(300); } } return false; };
  let pingOk = await waitPing(navigated ? 12 : 4);
  if (!pingOk && !navigated) { await chrome.tabs.update(tab.id, background ? { url: targetUrl } : { url: targetUrl, active: true }); await waitForTabComplete(tab.id, 12_000); navigated = true; pingOk = await waitPing(12); }
  if (!pingOk) throw new Error("抖店页面加载超时，请确认已登录抖店后台");

  let ready = true;
  try {
    const res = await sendTabCommandToId<{ ready?: boolean; authExpired?: boolean }>(tab.id, { type: "COPILOT_WAIT_READY", payload: { expectedKind: pageKind, timeoutMs: waitReadyMs } });
    if (res?.authExpired) throw new Error("AUTH_EXPIRED: 抖店登录已失效，请重新登录抖店后台");
    ready = Boolean(res?.ready);
  } catch (err) { if (err instanceof Error && err.message.startsWith("AUTH_EXPIRED:")) throw err; ready = false; }
  return { tabId: tab.id, navigated, pageKind, ready };
}

export async function openCleanPage(pageKind: SupportedDoudianPageKind, preferredTabId?: number, opts?: EnsureDoudianPageOptions): Promise<number> {
  const waitMs = opts?.background && (pageKind === "online_post" || pageKind === "aftersale_list" || pageKind === "parcel_center") ? 7500 : 4200;
  const { tabId } = await ensureDoudianPage(pageKind, waitMs, preferredTabId, opts);
  await sendTabCommandToId(tabId, { type: "P0_CLOSE_BENIGN_POPUPS" }).catch(() => {});
  return tabId;
}

export async function hydrateBackgroundPageOnce(tabId: number, expectedKind: SupportedDoudianPageKind = "online_post"): Promise<boolean> {
  const prevActive = await getActiveTab().catch(() => null);
  if (prevActive?.id === tabId) return true;
  try {
    await chrome.tabs.update(tabId, { active: true });
    return Boolean((await sendTabCommandToId<{ ready?: boolean }>(tabId, { type: "COPILOT_WAIT_READY", payload: { expectedKind, timeoutMs: 4500 } }).catch(() => ({ ready: false })))?.ready);
  } catch { return false; }
  finally { if (typeof prevActive?.id === "number" && prevActive.id !== tabId) await chrome.tabs.update(prevActive.id, { active: true }).catch(() => {}); }
}

export async function scrapeWithHydrateRetry<T extends { rows?: unknown[]; completeness?: Partial<PageCompletenessSignals> }>(
  tabId: number, pageKind: SupportedDoudianPageKind, run: () => Promise<T>,
  shouldRetry: (res: T) => boolean = (r) => (r.rows?.length ?? 0) === 0 && Boolean(r.completeness) && !r.completeness?.tableHeaderPresent && !r.completeness?.explicitEmptyStateVisible && (r.completeness?.blockingAlerts?.length ?? 0) === 0,
): Promise<T> {
  let res = await run();
  if (shouldRetry(res) && !liveState.stopRequested && (await hydrateBackgroundPageOnce(tabId, pageKind)) && !liveState.stopRequested) res = await run();
  return res;
}

export async function syncLogisticsRows<T = { pickupScheduledUpdated?: number; shippedUpdated?: number; signedUpdated?: number }>(
  settings: CopilotSettings, scrapedRows: readonly ScrapedShippedRow[] | undefined, filterOrderIds?: readonly string[],
) {
  const deduped = deduplicateScrapedLogistics(scrapedRows ?? []);
  const rows = filterOrderIds?.length ? deduped.rows.filter((r) => filterOrderIds.includes(r.externalOrderId)) : deduped.rows;
  return rows.length ? { rows, result: await callCloud<T>(settings, "admin.importDouyinLogistics", { rows }) } : { rows: [] };
}

export async function ensureDoudianOpenOnSidepanelOpen(): Promise<{ action: "already_on_doudian" | "activated_existing" | "reused_blank_tab" | "created_tab"; tabId?: number }> {
  await ensureHydrated();
  const activeTab = await getActiveTab();
  if (activeTab?.url?.startsWith("https://fxg.jinritemai.com/")) return { action: "already_on_doudian", tabId: activeTab.id };
  const fxgTabs = await queryFxgTabs(true), nonWorker = fxgTabs.filter((t) => typeof t.id === "number" && t.id !== liveState.workerTabId);
  const existing = nonWorker.find((t) => classifyPageUrl(t.url ?? "") === "online_post") ?? nonWorker[0] ?? fxgTabs.find((t) => typeof t.id === "number");
  if (existing?.id !== undefined) {
    await chrome.tabs.update(existing.id, { active: true });
    if (existing.id === liveState.workerTabId) liveState.workerTabId = undefined;
    return { action: "activated_existing", tabId: existing.id };
  }
  if (activeTab?.id !== undefined && BLANK_TAB_URL_RE.test((activeTab.url ?? "").trim())) {
    await chrome.tabs.update(activeTab.id, { url: DOUDIAN_PAGE_URLS.online_post, active: true });
    return { action: "reused_blank_tab", tabId: activeTab.id };
  }
  return { action: "created_tab", tabId: (await chrome.tabs.create({ url: DOUDIAN_PAGE_URLS.online_post, active: true }))?.id };
}

export async function setWavePhase(phase: AutopilotPhase, currentTaskText: string, leaseMs = 90_000): Promise<void> {
  Object.assign(liveState, { phase, leaseUntilMs: Date.now() + leaseMs, currentTaskText });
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
      Object.assign(liveState, { running: false, leaseUntilMs: undefined });
    }
    const settings = await ensureValidAdminSession(rawSettings, opts.minHeadroomMs ?? 0);
    entered = true; Object.assign(liveState, { running: true, stopRequested: false });
    await setWavePhase(opts.phase, opts.taskText, opts.leaseMs);
    return await fn({ settings, state: liveState });
  } catch (err) { await handleAuthErrorIfDetected(err); throw err; }
  finally {
    if (entered && !(opts.keepAwaitingConfirm && liveState.phase === "awaiting_confirm")) {
      Object.assign(liveState, { running: false, leaseUntilMs: undefined });
      if (!isPausedPhase(liveState.phase)) Object.assign(liveState, { phase: "idle", currentTaskText: liveState.stopRequested ? "已人工暂停 · 随时可重新启动" : IDLE_TASK_TEXT });
      await persistAutopilotState();
    }
    releaseWorkflowLock(lockName);
  }
}

export async function pauseForBlockingAlert(firstAlert: string, targetPageKind: SupportedDoudianPageKind, opts: { captchaId: string; authTitle: string; captchaTitle: string; detail: string; authSummary?: string; captchaSummary?: string }): Promise<{ ok: false; summary: string }> {
  const isAuth = AUTH_REDIRECT_ALERT_RE.test(firstAlert);
  await pauseAutopilot(isAuth ? "paused_auth_expired" : "paused_captcha", { id: isAuth ? "auth:expired" : opts.captchaId, kind: isAuth ? "auth_expired" : "captcha", severity: "critical", title: isAuth ? opts.authTitle : opts.captchaTitle, detail: opts.detail, targetPageKind });
  return { ok: false, summary: isAuth ? (opts.authSummary ?? opts.authTitle) : (opts.captchaSummary ?? opts.captchaTitle) };
}
export async function tripCircuitBreaker(title: string, detail: string): Promise<void> {
  await pauseAutopilot("paused_circuit_breaker", { id: "system:circuit_breaker", kind: "system_error", severity: "critical", title, detail, targetPageKind: "online_post" });
  await appendLog("error", "L0", "触发连续失败熔断，已自动停机");
}
export const syncTruncationException = (id: string, truncated: boolean | undefined, title: string, detail: string, targetPageKind: SupportedDoudianPageKind): Promise<void> =>
  truncated ? upsertException({ id, kind: "system_error", severity: "warn", title, detail, targetPageKind }) : removeException(id);
export async function sleepHumanPace(settings: CopilotSettings): Promise<void> {
  const paceMs = computeHumanPaceDelayMs(settings.minPaceDelayMs, settings.maxPaceDelayMs);
  liveState.currentTaskText = `拟人节拍等待 ${(paceMs / 1000).toFixed(1)} 秒后处理下一位…`; await persistAutopilotState();
  for (let elapsed = 0; elapsed < paceMs && !liveState.stopRequested; elapsed += 400) await swSleep(Math.min(400, paceMs - elapsed));
}

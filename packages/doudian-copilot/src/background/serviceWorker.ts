import { isAllowedAdminBridgeTabUrl, parsePairingCode } from "../core/autonomy.ts";
import { classifyPageUrl } from "../core/extractors.ts";
import type { BackgroundRequest, DoudianAddressTodoItem } from "../core/types.ts";
import {
  appendLog, callCloud, clearAuthExpiredPauseIfRecovered, clearPendingBridgePair, ensureDoudianOpenOnSidepanelOpen,
  ensureDoudianPage, ensureHydrated, errText, expireStaleAwaitingConfirmIfNeeded, getLiveState, handleAlarmEvent,
  invokeWxtzApi, isLoginUrl, isPausedPhase, loadDailyProgress, loadPendingBridgePair, loadSettings, removeException,
  resolveExceptionState, saveDailyProgress, savePendingBridgePair, saveSettings, sendTabCommand, syncAlarms,
  tryAutoConnectOrRefreshSession, tryAutoRecoverPausedState, upsertException,
} from "./runtime.ts";
import { handleConfirmPendingDispatch, requestStopAutopilot, runDispatchWave } from "./workflows/dispatchWave.ts";
import { runAutoAudit, runAutoOrderSync, runAutoReconcile, runFullSyncAndAudit, syncAddressTodoExceptions } from "./workflows/syncAndReconcile.ts";

export type CopilotBackgroundRequest =
  | BackgroundRequest
  | { type: "BG_GET_PENDING_BRIDGE_PAIR" }
  | { type: "BG_RESOLVE_PENDING_BRIDGE_PAIR"; payload: { approve: boolean } };

type BgHandler<T extends CopilotBackgroundRequest["type"]> = (msg: Extract<CopilotBackgroundRequest, { type: T }>, sender?: { id?: string; tab?: { url?: string } }) => Promise<unknown> | unknown;
const extractOriginSafe = (rawUrl: string): string => { try { return new URL(rawUrl.trim()).origin.toLowerCase(); } catch { return ""; } };

async function onAdminSessionEstablished(taskText: string): Promise<void> {
  await clearAuthExpiredPauseIfRecovered(taskText);
  const s = await loadSettings(), state = getLiveState();
  await syncAlarms(s);
  if (s.autopilotEnabled && !state.running && !isPausedPhase(state.phase)) void runAutoOrderSync().catch(() => {});
}

async function pairWithCode(pairingCode: string, viaLabel: string) {
  const parsed = parsePairingCode(pairingCode);
  if (!parsed) throw new Error("配对码格式无效，请在运营总控台重新点「插件一键配对」");
  const r = await invokeWxtzApi<{ token: string; expiresAt: number; sub: string; deviceId: string; refreshToken: string; refreshExpiresAt: number }>(parsed.endpointUrl, "", "admin.refreshSession", { deviceId: parsed.deviceId, refreshToken: parsed.refreshToken });
  await saveSettings({ endpointUrl: parsed.endpointUrl, adminToken: r.token, adminTokenExpiresAt: r.expiresAt, deviceId: r.deviceId, refreshToken: r.refreshToken, refreshTokenExpiresAt: r.refreshExpiresAt });
  await clearPendingBridgePair();
  await removeException("system:pending_bridge_pair");
  await appendLog("ok", "L0", `已通过${viaLabel}一键直连后台（30 天无感自动续期）`);
  await onAdminSessionEstablished("总控台一键配对成功，待命中");
  return { endpointUrl: parsed.endpointUrl, token: r.token, expiresAt: r.expiresAt };
}

async function handleAdminBridgePair(pairingCode: string, sourceTabUrl?: string) {
  const parsed = parsePairingCode(pairingCode);
  if (!parsed) throw new Error("配对码格式无效，请在运营总控台重新点「插件一键配对」");
  const cur = await loadSettings(), isPaired = Boolean(cur.adminToken.trim() || cur.refreshToken?.trim() || cur.deviceId?.trim());
  const curOrigin = extractOriginSafe(cur.endpointUrl), inOrigin = extractOriginSafe(parsed.endpointUrl);
  const trusted = isAllowedAdminBridgeTabUrl(parsed.endpointUrl, { configuredEndpointUrl: cur.endpointUrl });
  const isCrossOrigin = isPaired && Boolean(curOrigin) && Boolean(inOrigin) && inOrigin !== curOrigin;
  if (isCrossOrigin || !trusted) {
    await savePendingBridgePair({ pairingCode, targetEndpointUrl: parsed.endpointUrl, currentEndpointUrl: cur.endpointUrl, ...(sourceTabUrl ? { sourceTabUrl } : {}), requestedAt: Date.now() });
    await upsertException({
      id: "system:pending_bridge_pair", kind: "system_error", severity: "warn",
      title: isCrossOrigin ? "收到跨环境总控台配对请求，需人工确认" : "收到未认证后台地址配对请求，需人工确认",
      detail: isCrossOrigin
        ? `请求将后台从 ${curOrigin} 切换至 ${inOrigin}。为防误切或跨源劫持，请在上方确认后再切换。`
        : `收到来自非预设白名单地址（${inOrigin || parsed.endpointUrl}）的配对请求，为防本地页面劫持，请在上方人工确认。`,
    });
    await appendLog("warn", "L3", `已拦截总控台配对请求（${curOrigin || "未配对"} -> ${inOrigin || parsed.endpointUrl}），等待侧边栏人工确认`);
    return { pendingConfirmation: true, targetEndpointUrl: parsed.endpointUrl, currentEndpointUrl: cur.endpointUrl };
  }
  return pairWithCode(pairingCode, "总控台直连");
}

const BG_HANDLERS: { [K in CopilotBackgroundRequest["type"]]: BgHandler<K> } = {
  BG_GET_SETTINGS: () => loadSettings(),
  BG_SAVE_SETTINGS: async (m) => { const next = await saveSettings(m.payload ?? {}); await syncAlarms(next, { forceRecreate: true }); return next; },
  BG_GET_DAILY_PROGRESS: () => loadDailyProgress(),
  BG_GET_AUTOPILOT_STATE: async () => (await expireStaleAwaitingConfirmIfNeeded(), getLiveState()),
  BG_RUN_DISPATCH_WAVE: (m) => runDispatchWave(m.payload),
  BG_STOP_AUTOPILOT: async () => (await requestStopAutopilot(), getLiveState()),
  BG_CONFIRM_PENDING_DISPATCH: (m) => handleConfirmPendingDispatch(m.payload.decision),
  BG_RUN_AUTO_SYNC_ORDERS: () => runAutoOrderSync(),
  BG_RUN_AUTO_RECONCILE: (m) => runAutoReconcile(m.payload?.includeBills ?? true),
  BG_RUN_AUTO_AUDIT: () => runAutoAudit(),
  BG_RUN_FULL_SYNC_AND_AUDIT: () => runFullSyncAndAudit(),
  BG_RECORD_MANUAL_WAYBILLS: async (m) => {
    const count = Math.max(0, Math.floor(Number(m.payload?.count ?? 0))), cur = await loadDailyProgress();
    return count === 0 ? cur : saveDailyProgress({ shippedAt: Date.now(), shippedWaybillCount: cur.shippedWaybillCount + count });
  },
  BG_ENSURE_DOUDIAN_OPEN: () => ensureDoudianOpenOnSidepanelOpen(),
  BG_RESOLVE_EXCEPTION: async (m) => {
    const { state } = await resolveExceptionState(m.payload.exceptionId);
    if (m.payload.resumeWave && !state.running && !isPausedPhase(state.phase)) void runDispatchWave().catch(() => {});
    return state;
  },
  BG_ADMIN_LOGIN: async (m) => {
    const endpointUrl = m.payload.endpointUrl.trim();
    const data = await invokeWxtzApi<{ token: string; expiresAt: number; sub: string; deviceId?: string; refreshToken?: string; refreshExpiresAt?: number }>(endpointUrl, "", "admin.login", { passcode: m.payload.passcode, deviceType: "chrome_ext", deviceLabel: "doudian-copilot", ...(m.payload.operatorId ? { operatorId: m.payload.operatorId } : {}) });
    await saveSettings({ endpointUrl, adminToken: data.token, adminTokenExpiresAt: data.expiresAt, ...(data.deviceId ? { deviceId: data.deviceId } : {}), ...(data.refreshToken ? { refreshToken: data.refreshToken } : {}), ...(data.refreshExpiresAt !== undefined ? { refreshTokenExpiresAt: data.refreshExpiresAt } : {}) });
    await onAdminSessionEstablished("后台登录成功（已开启 30 天无感自动续期），待命中");
    return data;
  },
  BG_AUTO_CONNECT: async (m) => {
    const cur = await loadSettings(), res = await tryAutoConnectOrRefreshSession(m.payload?.endpointUrl?.trim() ? { ...cur, endpointUrl: m.payload.endpointUrl.trim() } : cur);
    if (res.connected) await onAdminSessionEstablished("已自动连接后台，待命中");
    return { connected: res.connected, method: res.method, endpointUrl: res.settings.endpointUrl, reason: res.reason };
  },
  BG_PAIR_LOGIN: (m) => pairWithCode(m.payload.pairingCode, "配对码"),
  BG_ADMIN_BRIDGE_PAIR: (m, sender) => handleAdminBridgePair(m.payload.pairingCode, sender?.tab?.url),
  BG_GET_PENDING_BRIDGE_PAIR: () => loadPendingBridgePair(),
  BG_RESOLVE_PENDING_BRIDGE_PAIR: async (m) => {
    const pending = await loadPendingBridgePair();
    await clearPendingBridgePair(); await removeException("system:pending_bridge_pair");
    if (!pending) return { resolved: false, approved: false };
    if (!m.payload.approve) { await appendLog("info", "L3", `已拒绝跨环境配对请求（${pending.targetEndpointUrl}），保持原后台不变`); return { resolved: true, approved: false }; }
    return { resolved: true, approved: true, ...(await pairWithCode(pending.pairingCode, "总控台直连（人工确认切换）")) };
  },
  BG_ADMIN_CALL: async (m) => {
    const data = await callCloud(await loadSettings(), m.payload.action, m.payload.params ?? {});
    if (m.payload.action === "admin.listDoudianDispatchQueue" && data && typeof data === "object") await syncAddressTodoExceptions((data as { addressTodos?: DoudianAddressTodoItem[] }).addressTodos ?? []);
    return data;
  },
  BG_ENSURE_DOUDIAN_PAGE: (m) => ensureDoudianPage(m.payload.pageKind, m.payload.waitReadyMs, m.payload.tabId),
  BG_SEND_TAB_COMMAND: (m) => sendTabCommand(m.payload, m.tabId),
};

export async function handleDoudianTabUpdated(_tabId: number, info: { status?: string }, tab: { url?: string } | undefined): Promise<boolean> {
  if (info.status !== "complete" || !tab?.url?.startsWith("https://fxg.jinritemai.com/") || isLoginUrl(tab.url) || classifyPageUrl(tab.url) === "unsupported") return false;
  await ensureHydrated();
  const phase = getLiveState().phase;
  if (phase !== "paused_auth_expired" && phase !== "paused_captcha") return false;
  return Boolean((await tryAutoRecoverPausedState({ runAutoOrderSync }, { triggerSync: true }).catch(() => ({ recovered: false })))?.recovered);
}

export async function handleBackgroundMessage(message: CopilotBackgroundRequest, sender: { id?: string; tab?: { url?: string } }): Promise<{ ok: boolean; data?: unknown; error?: string }> {
  if (typeof chrome !== "undefined" && chrome.runtime?.id && sender.id !== chrome.runtime.id) return { ok: false, error: "非法扩展来源" };
  if (!message || typeof message.type !== "string" || !message.type.startsWith("BG_")) return { ok: false, error: "未知后台指令" };
  await ensureHydrated();
  if (sender.tab) {
    const currentSettings = await loadSettings();
    if (message.type !== "BG_ADMIN_BRIDGE_PAIR" || !isAllowedAdminBridgeTabUrl(sender.tab.url, { configuredEndpointUrl: currentSettings.endpointUrl })) {
      return { ok: false, error: "当前页面来源未在总控台白名单内，已拒绝配对" };
    }
  }
  try {
    const handler = BG_HANDLERS[message.type] as ((m: CopilotBackgroundRequest, s?: { id?: string; tab?: { url?: string } }) => Promise<unknown> | unknown) | undefined;
    return handler ? { ok: true, data: await handler(message, sender) } : { ok: false, error: "未知后台指令" };
  } catch (err) { return { ok: false, error: errText(err) }; }
}

if (typeof chrome !== "undefined") {
  chrome.alarms?.onAlarm?.addListener((alarm) => void handleAlarmEvent(alarm, { runAutoOrderSync, runAutoReconcile, runDispatchWave }));
  const boot = (forceRecreate: boolean) => void loadSettings().then(async (s) => { await syncAlarms(s, forceRecreate ? { forceRecreate: true } : undefined); if (!s.adminToken) await tryAutoConnectOrRefreshSession(s); });
  chrome.runtime?.onInstalled?.addListener(() => { chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {}); boot(true); });
  chrome.action?.onClicked?.addListener((tab) => { if (chrome.sidePanel?.open && tab.windowId !== undefined) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {}); void ensureDoudianOpenOnSidepanelOpen().catch(() => {}); });
  chrome.tabs?.onUpdated?.addListener((tabId, info, tab) => void handleDoudianTabUpdated(tabId, info, tab));
  void ensureHydrated().then(() => boot(false));
  chrome.runtime?.onMessage?.addListener((message: CopilotBackgroundRequest, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (!message || typeof message.type !== "string" || !message.type.startsWith("BG_")) return false;
    if (sender.tab && message.type !== "BG_ADMIN_BRIDGE_PAIR") return false;
    void handleBackgroundMessage(message, sender).then((resp) => sendResponse(resp));
    return true;
  });
}

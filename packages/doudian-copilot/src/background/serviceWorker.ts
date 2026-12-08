import { isAllowedAdminBridgeTabUrl, parsePairingCode } from "../core/autonomy.ts";
import { classifyPageUrl } from "../core/extractors.ts";
import type { BackgroundRequest, DoudianAddressTodoItem } from "../core/types.ts";
import {
  appendLog, callCloud, ensureDoudianOpenOnSidepanelOpen, ensureDoudianPage, ensureHydrated,
  expireStaleAwaitingConfirmIfNeeded, getLiveState, handleAlarmEvent, invokeWxtzApi, isLoginUrl,
  isPausedPhase, loadDailyProgress, loadSettings, persistAutopilotState, removeException,
  resolveExceptionState, saveDailyProgress, saveSettings, sendTabCommand, syncAlarms,
  tryAutoConnectOrRefreshSession, tryAutoRecoverPausedState,
} from "./runtime.ts";
import { handleConfirmPendingDispatch, requestStopAutopilot, runDispatchWave } from "./workflows/dispatchWave.ts";
import { runAutoAudit, runAutoOrderSync, runAutoReconcile, runFullSyncAndAudit, syncAddressTodoExceptions } from "./workflows/syncAndReconcile.ts";

type BgHandler<T extends BackgroundRequest["type"]> = (msg: Extract<BackgroundRequest, { type: T }>) => Promise<unknown> | unknown;

async function onAdminSessionEstablished(taskText: string): Promise<void> {
  await removeException("auth:expired");
  const state = getLiveState();
  if (state.phase === "paused_auth_expired") {
    Object.assign(state, { phase: "idle", currentTaskText: taskText });
    await persistAutopilotState();
  }
  const s = await loadSettings();
  await syncAlarms(s);
  if (s.autopilotEnabled && !state.running && !isPausedPhase(state.phase)) {
    void runAutoOrderSync().catch(() => {});
  }
}

async function pairWithCode(pairingCode: string, viaLabel: string): Promise<{ endpointUrl: string; token: string; expiresAt: number }> {
  const parsed = parsePairingCode(pairingCode);
  if (!parsed) throw new Error("配对码格式无效，请在运营总控台重新点「插件一键配对」");
  const refreshed = await invokeWxtzApi<{
    token: string; expiresAt: number; sub: string; deviceId: string; refreshToken: string; refreshExpiresAt: number;
  }>(parsed.endpointUrl, "", "admin.refreshSession", { deviceId: parsed.deviceId, refreshToken: parsed.refreshToken });
  await saveSettings({
    endpointUrl: parsed.endpointUrl,
    adminToken: refreshed.token,
    adminTokenExpiresAt: refreshed.expiresAt,
    deviceId: refreshed.deviceId,
    refreshToken: refreshed.refreshToken,
    refreshTokenExpiresAt: refreshed.refreshExpiresAt,
  });
  await appendLog("ok", "L0", `已通过${viaLabel}一键直连后台（30 天无感自动续期）`);
  await onAdminSessionEstablished("总控台一键配对成功，待命中");
  return { endpointUrl: parsed.endpointUrl, token: refreshed.token, expiresAt: refreshed.expiresAt };
}

const BG_HANDLERS: { [K in BackgroundRequest["type"]]: BgHandler<K> } = {
  BG_GET_SETTINGS: () => loadSettings(),
  BG_SAVE_SETTINGS: async (m) => {
    const next = await saveSettings(m.payload ?? {});
    await syncAlarms(next, { forceRecreate: true });
    return next;
  },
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
    const count = Math.max(0, Math.floor(Number(m.payload?.count ?? 0)));
    if (count === 0) return loadDailyProgress();
    const cur = await loadDailyProgress();
    return saveDailyProgress({ shippedAt: Date.now(), shippedWaybillCount: cur.shippedWaybillCount + count });
  },
  BG_ENSURE_DOUDIAN_OPEN: () => ensureDoudianOpenOnSidepanelOpen(),
  BG_RESOLVE_EXCEPTION: async (m) => {
    const { state } = await resolveExceptionState(m.payload.exceptionId);
    if (m.payload.resumeWave && !state.running && !isPausedPhase(state.phase)) void runDispatchWave().catch(() => {});
    return state;
  },
  BG_ADMIN_LOGIN: async (m) => {
    const endpointUrl = m.payload.endpointUrl.trim();
    const data = await invokeWxtzApi<{
      token: string; expiresAt: number; sub: string; deviceId?: string; refreshToken?: string; refreshExpiresAt?: number;
    }>(endpointUrl, "", "admin.login", {
      passcode: m.payload.passcode,
      deviceLabel: "doudian-copilot",
      ...(m.payload.operatorId ? { operatorId: m.payload.operatorId } : {}),
    });
    await saveSettings({
      endpointUrl,
      adminToken: data.token,
      adminTokenExpiresAt: data.expiresAt,
      ...(data.deviceId ? { deviceId: data.deviceId } : {}),
      ...(data.refreshToken ? { refreshToken: data.refreshToken } : {}),
      ...(data.refreshExpiresAt !== undefined ? { refreshTokenExpiresAt: data.refreshExpiresAt } : {}),
    });
    await onAdminSessionEstablished("后台登录成功（已开启 30 天无感自动续期），待命中");
    return data;
  },
  BG_AUTO_CONNECT: async (m) => {
    const cur = await loadSettings();
    const candidate = m.payload?.endpointUrl?.trim() ? { ...cur, endpointUrl: m.payload.endpointUrl.trim() } : cur;
    const res = await tryAutoConnectOrRefreshSession(candidate);
    if (res.connected) await onAdminSessionEstablished("已自动连接后台，待命中");
    return { connected: res.connected, method: res.method, endpointUrl: res.settings.endpointUrl, reason: res.reason };
  },
  BG_PAIR_LOGIN: (m) => pairWithCode(m.payload.pairingCode, "配对码"),
  BG_ADMIN_BRIDGE_PAIR: (m) => pairWithCode(m.payload.pairingCode, "总控台直连"),
  BG_ADMIN_CALL: async (m) => {
    const data = await callCloud(await loadSettings(), m.payload.action, m.payload.params ?? {});
    if (m.payload.action === "admin.listDoudianDispatchQueue" && data && typeof data === "object") {
      await syncAddressTodoExceptions((data as { addressTodos?: DoudianAddressTodoItem[] }).addressTodos ?? []);
    }
    return data;
  },
  BG_ENSURE_DOUDIAN_PAGE: (m) => ensureDoudianPage(m.payload.pageKind, m.payload.waitReadyMs, m.payload.tabId),
  BG_SEND_TAB_COMMAND: (m) => sendTabCommand(m.payload, m.tabId),
};

if (typeof chrome !== "undefined") {
  chrome.alarms?.onAlarm?.addListener((alarm) => void handleAlarmEvent(alarm, { runAutoOrderSync, runAutoReconcile, runDispatchWave }));
  chrome.runtime?.onInstalled?.addListener(() => {
    chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true }).catch(() => {});
    void loadSettings().then(async (s) => {
      await syncAlarms(s, { forceRecreate: true });
      if (!s.adminToken) await tryAutoConnectOrRefreshSession(s);
    });
  });
  chrome.action?.onClicked?.addListener((tab) => {
    if (chrome.sidePanel?.open && tab.windowId !== undefined) chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    void ensureDoudianOpenOnSidepanelOpen().catch(() => {});
  });
  chrome.tabs?.onUpdated?.addListener((_tabId, info, tab) => {
    if (info.status !== "complete" || !tab?.url?.startsWith("https://fxg.jinritemai.com/")) return;
    if (isLoginUrl(tab.url) || classifyPageUrl(tab.url) === "unsupported") return;
    const phase = getLiveState().phase;
    if (phase === "paused_auth_expired" || phase === "paused_captcha") {
      void tryAutoRecoverPausedState({ runAutoOrderSync }, { triggerSync: true }).catch(() => {});
    }
  });
  void ensureHydrated().then(() => loadSettings()).then(async (s) => {
    await syncAlarms(s);
    if (!s.adminToken) await tryAutoConnectOrRefreshSession(s);
  });

  chrome.runtime?.onMessage?.addListener((message: BackgroundRequest, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    if (!message || typeof message.type !== "string" || !message.type.startsWith("BG_")) return false;
    if (sender.tab) {
      if (message.type !== "BG_ADMIN_BRIDGE_PAIR" || !isAllowedAdminBridgeTabUrl(sender.tab.url)) return false;
    }
    (async () => {
      try {
        await ensureHydrated();
        const handler = BG_HANDLERS[message.type] as ((m: BackgroundRequest) => Promise<unknown> | unknown) | undefined;
        if (!handler) return sendResponse({ ok: false, error: "未知后台指令" });
        sendResponse({ ok: true, data: await handler(message) });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  });
}

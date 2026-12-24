import {
  CLOUD_JWT_SESSION_KEY, DB_MODE_META, DB_MODE_STORAGE_KEY, DEFAULT_STAGING_API_URL, ENDPOINT_SESSION_KEY,
  JWT_SESSION_KEY, PROD_JWT_SESSION_KEY, STAGING_JWT_SESSION_KEY, STATE, addLog, callAdmin, callWorkstation,
  captureEnvGuard, computeDispatchWaveTimeoutMs, computeDualEnvState, connectWorkstationWs, errMsg,
  formatWorkstationError, getActiveDbMode, getStoredStageJwt, getWorkstationWsBase, isAdminAuthed,
  isLoopbackOriginPage, isValidHttpUrl, loadSettings, loadTabData, loadWorkstationRiskIncidents, localStorageSet,
  refreshLoopbackWorkstationToken, refreshOverview, resetSensitiveAdminState, runWorkstationSelfCheckApi,
  setWorkstationToken, storageSet, syncAdminUserFromToken, syncCredentialsToWorkstation,
} from "../f3b3Core.js";
import {
  readyStats, renderAll, renderAuthModalBody, renderOfflineShipModalBody, renderSafeStockModalBody,
  renderSelfCheckModalBody, renderWorkstationRailOnly,
} from "../f3b3Views.js";
import {
  $, bumpAuthSessionEpoch, closeDialog, handleActionError, openConfirmDialog, openModal,
  runAction, safeRenderAll, showToast, val, warnCatch,
} from "./uiFeedback.js";

/** @type {Record<string, "assist_fill" | "confirm_once" | "full_auto">} */
export const MODE_TO_WS = { assist: "assist_fill", confirm: "confirm_once", full: "full_auto" };

let manualStopSeq = 0;
let stopInFlight = false;
let envSwitchSeq = 0;
let inFlightWakePromise = /** @type {Promise<boolean> | null} */ (null);
let inFlightRestartPromise = /** @type {Promise<{ ok: boolean; message?: string }> | null} */ (null);
let lastWsExcSig = "";
let lastWsOnline = /** @type {boolean | null} */ (null);
let lastWsCfgSig = "";
let lastWsDualSig = "";

export function resetWsUpdateTracking() {
  lastWsExcSig = "";
  lastWsOnline = null;
  lastWsCfgSig = "";
  lastWsDualSig = "";
}

/** @param {string} route @param {unknown} [body] @param {{ timeoutMs?: number; signal?: AbortSignal; dedupeKey?: string }} [opts] */
export async function callWsSnap(route, body = undefined, opts = {}) {
  const guard = captureEnvGuard();
  const res = await callWorkstation(route, body, opts);
  const snap = res?.snapshot && typeof res.snapshot === "object" ? res.snapshot : (res && typeof res === "object" && "running" in res ? res : null);
  if (snap && guard.isCurrent()) STATE.wsSnapshot = snap;
  return res;
}

/** @param {Record<string, unknown>} patch @param {string} log @param {string} toast @param {boolean} [railOnly] @param {number | undefined} [ms] */
async function applyWsConfigPatch(patch, log, toast, railOnly = false, ms = undefined) {
  const guard = captureEnvGuard();
  await callWsSnap("/api/workstation/config", patch);
  if (!guard.isCurrent()) return;
  if (log) addLog(log);
  if (toast) showToast(toast, ms);
  (railOnly ? renderWorkstationRailOnly : renderAll)();
}

/** @param {string} label @param {Record<string, unknown>} patch @param {string} log @param {string} toast @param {boolean} [railOnly] @param {number | undefined} [ms] */
export const wsCfgPatch = (label, patch, log, toast, railOnly = false, ms = undefined) =>
  runAction(() => applyWsConfigPatch(patch, log, toast, railOnly, ms), label);

export const syncWsSettingsIfOnline = () =>
  (STATE.wsOnline ? callWorkstation("/api/workstation/sync-settings", {}).catch(warnCatch("syncWsSettings")) : null);

/** @param {unknown} spec */
export const createWorkstationProduct = (spec) =>
  callWorkstation("/api/workstation/create-product", { spec }, { timeoutMs: 120_000 });

/** @param {Record<string, unknown>} payload */
export const pushWorkstationSafeStock = (payload) =>
  callWorkstation("/api/workstation/sync-stock", payload);

/** @param {Record<string, unknown>} payload @param {{ timeoutMs?: number; signal?: AbortSignal }} [opts] */
export const syncWorkstationAddress = (payload, opts = undefined) =>
  callWorkstation("/api/workstation/address-sync", payload, opts);

/** @param {"doudian_openapi" | "ego_cdp"} driver */
export const syncWorkstationChannelDriver = (driver) =>
  (STATE.wsOnline ? callWorkstation("/api/workstation/config", { channelDriver: driver }).catch(warnCatch("channelDriver")) : null);

/** @param {number} [limit] */
export const refreshWorkstationRiskIncidents = (limit = 15) => loadWorkstationRiskIncidents(limit);

/** @param {string} token */
export function updateWorkstationTokenAndReconnect(token) {
  setWorkstationToken(token);
  connectWsBridge({ forceReconnect: true });
}

/** @param {string | undefined} userId @param {string | undefined} weaverNo */
export function maybeAutoRetryBlockedWeaver(userId, weaverNo) {
  if (!STATE.wsOnline || STATE.wsSnapshot?.config?.autoResumeAfterVerify === false) return;
  const ds = STATE.wsSnapshot?.lastDispatch?.details;
  if (!Array.isArray(ds) || !ds.some((d) => d.outcome === "blocked" && (d.weaverId === userId || (weaverNo && d.weaverNo === weaverNo)))) return;
  const guard = captureEnvGuard();
  showToast(`地址已同步，正在自动重发 ${weaverNo || userId} 的待发包…`, 4500);
  void callWorkstation(
    "/api/workstation/dispatch",
    { singleWeaverId: userId, mode: MODE_TO_WS[STATE.mode] || "confirm_once", humanConfirmed: true },
    { timeoutMs: 120_000, dedupeKey: `dispatch:autoRetry:${userId || weaverNo || ""}` },
  ).then(async () => {
    if (!guard.isCurrent()) return;
    await refreshOverview();
    if (guard.isCurrent()) safeRenderAll();
  }).catch(warnCatch("autoRetryBlockedWeaver"));
}

/** @param {string} waveKind @param {string | undefined} [singleWeaverId] @param {string[] | undefined} [explicitWeaverIds] */
export async function handleDispatchWave(waveKind, singleWeaverId = undefined, explicitWeaverIds = undefined) {
  const rs = readyStats(), T = { timeoutMs: 120_000 };
  if (["sync_all", "sync", "reconcile", "readonly"].includes(waveKind)) {
    if (waveKind === "readonly") {
      const res = await callWorkstation("/api/workstation/sync-readonly", {}, T);
      addLog(`6 页只读巡检完成：品 ${res?.products?.length ?? 0} / 址 ${res?.addressBook?.normalAddressCount ?? 0}`);
      showToast("本机工作站 6 页只读巡检完成");
    } else if (waveKind === "reconcile") {
      await callWorkstation("/api/workstation/reconcile", {}, T);
      await refreshOverview();
      addLog("本机工作站包裹与运费对账完成");
      showToast("包裹与运费对账完成");
    } else {
      const res = await callWorkstation("/api/workstation/sync-orders", { pullOnly: true }, T), o = res?.orders;
      if (waveKind === "sync_all") await callWorkstation("/api/workstation/reconcile", {}, T);
      await refreshOverview();
      addLog(`${waveKind === "sync_all" ? "一键同步完成" : "进单滤退同步完成"}：订单 ${o?.ordersCount ?? 0}，售后 ${o?.aftersalesCount ?? 0}`);
      showToast(`同步完成：订单 ${o?.ordersCount ?? 0} / 售后 ${o?.aftersalesCount ?? 0}${waveKind === "sync_all" ? "，包裹与运费已更新" : ""}`);
    }
    return renderAll();
  }
  const isUrgent = waveKind === "dispatch_urgent", isRetry = waveKind === "dispatch_blocked_retry";
  const retryIds = isRetry && Array.isArray(explicitWeaverIds) ? explicitWeaverIds.map((s) => String(s || "").trim()).filter(Boolean) : [];
  const urgentIds = isUrgent ? rs.urgentWeaverIds : [];
  if (isUrgent && !urgentIds.length) return showToast("当前没有临期加急待发织女，无需发件");
  if (isRetry && !retryIds.length) return showToast("没有需要重发的被拦织女");
  if (!STATE.wsOnline) {
    if (singleWeaverId) {
      STATE.offlineShipWeaverId = singleWeaverId;
      return openModal("offlineShipModal", renderOfflineShipModalBody);
    }
    STATE.showWeaverRows = true;
    renderAll();
    return showToast("本机助手离线：已展开每位织女的手工复制发件三件套");
  }
  const wsMode = MODE_TO_WS[STATE.mode] || "confirm_once";
  const basePayload = {
    ...(singleWeaverId ? { singleWeaverId } : {}),
    ...(isUrgent ? { urgentOnly: true, weaverIds: urgentIds } : {}),
    ...(isRetry ? { weaverIds: retryIds } : {}),
    mode: wsMode,
  };
  const targetWeavers = singleWeaverId ? 1 : isUrgent ? urgentIds.length : isRetry ? retryIds.length : rs.weavers;
  const dispatchT = { timeoutMs: computeDispatchWaveTimeoutMs(targetWeavers) };
  const runNow = async (humanConfirmed = false) => {
    const stopSeqAtStart = manualStopSeq, guard = captureEnvGuard();
    const payload = humanConfirmed ? { ...basePayload, humanConfirmed: true } : basePayload;
    const res = await callWorkstation("/api/workstation/dispatch", payload, dispatchT);
    if (!guard.isCurrent()) return;
    await refreshOverview();
    if (!guard.isCurrent()) return;
    if (manualStopSeq !== stopSeqAtStart) return safeRenderAll();
    const blk = Number(res?.blockedExceptions || 0), done = Number(res?.dispatchedWeavers || 0), wb = Number(res?.capturedWaybills || 0);
    const reason = res?.details?.find((/** @type {{ outcome?: string; reason?: string }} */ d) => d.outcome === "blocked")?.reason;
    const summary = blk > 0 ? `发件波次完成：成功 ${done} 人 / 拦截 ${blk} 项${reason ? `（${reason}）` : ""}` : `发件波次完成：成功 ${done} 人，回读运单 ${wb} 笔`;
    addLog(summary);
    showToast(summary, blk > 0 ? 6000 : 3600);
    safeRenderAll();
  };
  if (STATE.mode === "full") return runNow(false);
  openConfirmDialog({
    title: singleWeaverId ? "确认单发该织女待发包" : isUrgent ? `确认先发临期加急（${rs.urgentPkgs} 包）` : `确认一键发全部（${rs.totalPkgs} 包）`,
    desc: "将通过本机电脑助手逐位切换抖店发件人并预约上门取件。",
    details: [
      { k: "本次范围", v: singleWeaverId ? `织女 ${singleWeaverId}` : isUrgent ? `${urgentIds.length} 位临期织女 · ${rs.urgentPkgs} 包` : `${rs.weavers} 位织女 · ${rs.totalPkgs} 包` },
      { k: "执行档位", v: STATE.mode === "assist" ? "只填单，停在提交前" : "确认后逐位自动提交并回传运单" },
    ],
    okLabel: "立即启动波次",
    onConfirm: () => runAction(() => runNow(STATE.mode === "confirm"), "发件波次"),
  });
}

/** @param {{ excId: string; payload: Record<string, unknown>; toastMsg: string }} opts */
async function dispatchSingleFromExceptionCard({ excId, payload, toastMsg }) {
  const guard = captureEnvGuard();
  const timeoutMs = payload?.singleWeaverId ? 120_000 : computeDispatchWaveTimeoutMs(readyStats().weavers);
  const res = await callWorkstation("/api/workstation/dispatch", payload, { timeoutMs });
  if (!guard.isCurrent()) return;
  const dispatched = Number(res?.dispatchedWeavers || 0);
  const blocked = Number(res?.blockedExceptions || 0);
  if (dispatched > 0 && blocked === 0) {
    if (excId) {
      await callWsSnap("/api/workstation/resolve-exception", { id: excId }).catch(warnCatch("resolveException"));
      if (guard.isCurrent() && Array.isArray(STATE.wsSnapshot?.exceptions)) {
        STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== excId);
      }
    }
    if (!guard.isCurrent()) return;
    await refreshOverview();
    if (!guard.isCurrent()) return;
    safeRenderAll();
    showToast(toastMsg);
    return;
  }
  await callWsSnap("/api/workstation/status").catch(warnCatch("wsStatus"));
  if (!guard.isCurrent()) return;
  const details = Array.isArray(res?.details) ? /** @type {Array<{ outcome?: string; reason?: string; weaverId?: string; suggestedFreightFen?: number }>} */ (res.details) : [];
  const detail = details.find((d) => d?.outcome === "blocked") || details.find((d) => d?.reason) || details[0] || null;
  if (excId && detail && Array.isArray(STATE.wsSnapshot?.exceptions)) {
    const targetExc = STATE.wsSnapshot.exceptions.find((e) => e.id === excId);
    if (targetExc && (!detail.weaverId || !targetExc.weaverId || detail.weaverId === targetExc.weaverId)) {
      if (detail.reason) targetExc.detail = detail.reason;
      if (Number.isFinite(Number(detail.suggestedFreightFen)) && Number(detail.suggestedFreightFen) > 0) {
        targetExc.suggestedFreightFen = Number(detail.suggestedFreightFen);
      }
    }
  }
  await refreshOverview();
  if (!guard.isCurrent()) return;
  safeRenderAll();
  const reason = detail?.reason || (blocked > 0 ? `仍有 ${blocked} 项拦截未放行，已保留异常卡片` : "未能发出包裹，已保留异常卡片，请核对最新状态");
  addLog(`放行发件未完成：${reason}`);
  showToast(`未能发出：${reason}`, 5000);
}

export async function performAdminLogout() {
  envSwitchSeq++;
  bumpAuthSessionEpoch();
  storageSet(JWT_SESSION_KEY, "");
  storageSet(CLOUD_JWT_SESSION_KEY, "");
  storageSet(STAGING_JWT_SESSION_KEY, "");
  storageSet(PROD_JWT_SESSION_KEY, "");
  resetSensitiveAdminState();
  syncAdminUserFromToken();
  closeDialog("authModal");
  showToast("已锁屏退出运营后台");
  safeRenderAll();
}

/** @param {string} logMsg @param {string} toastMsg @param {{ skipWsSync?: boolean; skipAutoSelfCheck?: boolean }} [opts] */
async function finishAuthedSession(logMsg, toastMsg, opts = {}) {
  STATE.autoSelfCheckTriggered = true;
  await refreshLoopbackWorkstationToken(true);
  if (!opts.skipWsSync) await syncCredentialsToWorkstation();
  await loadTabData(STATE.tab);
  if (STATE.tab !== "settings" && !STATE.settings) await loadSettings();
  addLog(logMsg);
  showToast(toastMsg);
  renderAll();
  if (!opts.skipAutoSelfCheck && STATE.wsOnline) void triggerSelfCheck("light", false);
  else if (!STATE.wsOnline) STATE.autoSelfCheckTriggered = false;
}

/** @param {{ purged?: { clearedExceptionsCount?: number; resetDailySlots?: boolean }; heartbeatOk?: boolean; selfCheck?: { summaryText?: string } } | null | undefined} res */
function buildProdRecoveredBannerText(res) {
  const cleared = Number(res?.purged?.clearedExceptionsCount || 0);
  const resetSlots = Boolean(res?.purged?.resetDailySlots);
  const parts = [
    cleared > 0 ? `已清扫 ${cleared} 条测试残留报错` : "",
    resetSlots ? "已重置今日对账停跑锁" : "",
    res?.heartbeatOk ? "正式云端心跳已恢复" : "",
    res?.selfCheck?.summaryText ? `自检：${res.selfCheck.summaryText}` : "",
  ].filter(Boolean);
  return `已切回线上正式云端并开启生产防劫持锁${parts.length ? `（${parts.join(" · ")}）` : ""}`;
}

async function fetchLoopbackDevBootstrap() {
  const r = await fetch("/__dev/bootstrap");
  const i = r.ok ? await r.json() : null;
  if (i?.apiUrl) STATE.localDevApiUrl = i.apiUrl;
  if (i?.adminToken) STATE.localDevAdminToken = i.adminToken;
  if (typeof i?.stagingApiUrl === "string" && isValidHttpUrl(i.stagingApiUrl)) { STATE.stagingApiUrl = i.stagingApiUrl; STATE.cloudApiUrl = i.stagingApiUrl; }
  if (typeof i?.prodApiUrl === "string" && isValidHttpUrl(i.prodApiUrl)) STATE.prodApiUrl = i.prodApiUrl;
  return i;
}

async function requestLoopbackWorkstationRestart() {
  if (inFlightRestartPromise) return inFlightRestartPromise;
  const bearer = String(STATE.localDevAdminToken || STATE.adminToken || "").trim();
  const req = (async () => {
    const res = await fetch("/__dev/restart-workstation", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: "{}",
    });
    const json = await res.json().catch((err) => { console.warn("[admin] restart json parse failed:", errMsg(err)); return {}; });
    return { ok: Boolean(res.ok && json?.ok), message: typeof json?.message === "string" ? json.message : "" };
  })().finally(() => {
    if (inFlightRestartPromise === req) inFlightRestartPromise = null;
  });
  inFlightRestartPromise = req;
  return req;
}

/** @param {number} [timeoutMs] @param {{ markOnline?: boolean }} [opts] */
export async function probeLoopbackWorkstationStatus(timeoutMs = 1800, { markOnline = true } = {}) {
  if (!isLoopbackOriginPage()) return null;
  const guard = captureEnvGuard(), switchSeq = envSwitchSeq;
  if (!STATE.workstationToken && (STATE.localDevAdminToken || isAdminAuthed())) {
    await refreshLoopbackWorkstationToken(true);
    if (!guard.isCurrent() || switchSeq !== envSwitchSeq) return null;
  }
  try {
    const snap = await callWorkstation("/api/workstation/status", undefined, { timeoutMs });
    if (!guard.isCurrent() || switchSeq !== envSwitchSeq) return null;
    if (snap && typeof snap === "object" && "running" in snap && snap.config && typeof snap.config === "object") {
      if (markOnline) STATE.wsOnline = true;
      STATE.wsSnapshot = snap;
      if (snap.lastSelfCheck) STATE.selfCheckReport = snap.lastSelfCheck;
      if (snap.config.autopilotMode === "assist_fill") STATE.mode = "assist";
      else if (snap.config.autopilotMode === "full_auto") STATE.mode = "full";
      else if (snap.config.autopilotMode === "confirm_once") STATE.mode = "confirm";
      return snap;
    }
  } catch (err) {
    console.warn("[admin] probeLoopbackWorkstationStatus failed:", errMsg(err));
  }
  return null;
}

async function ensureLoopbackWorkstationOnline() {
  if (STATE.wsOnline) return true;
  if (!isLoopbackOriginPage()) return false;
  if (inFlightWakePromise) return inFlightWakePromise;
  const wake = (async () => {
    if (!STATE.localDevAdminToken) {
      try { await fetchLoopbackDevBootstrap(); }
      catch (err) { console.warn("[admin] ensureLoopbackWorkstationOnline bootstrap failed:", errMsg(err)); }
    }
    if (await probeLoopbackWorkstationStatus(2000, { markOnline: true })) {
      connectWorkstationWs(handleWorkstationWsUpdate);
      return true;
    }
    try {
      const restarted = await requestLoopbackWorkstationRestart();
      if (!restarted.ok) return false;
    } catch (err) {
      console.warn("[admin] restart-workstation failed:", errMsg(err));
      return false;
    }
    await refreshLoopbackWorkstationToken(true);
    connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
    return Boolean(await probeLoopbackWorkstationStatus(5000, { markOnline: true }));
  })().finally(() => {
    if (inFlightWakePromise === wake) inFlightWakePromise = null;
  });
  inFlightWakePromise = wake;
  return wake;
}

/** @param {{ endpointUrl?: string; token: string; stageForToken?: "staging" | "prod" | ""; dbModeToPersist?: string; snapshot?: unknown; selfCheck?: unknown }} opts */
function applyStageSession({ endpointUrl, token, stageForToken = "", dbModeToPersist = "", snapshot = null, selfCheck = null }) {
  envSwitchSeq++;
  bumpAuthSessionEpoch();
  if (dbModeToPersist) localStorageSet(DB_MODE_STORAGE_KEY, dbModeToPersist);
  resetSensitiveAdminState();
  if (endpointUrl !== undefined) {
    STATE.endpointUrl = endpointUrl;
    storageSet(ENDPOINT_SESSION_KEY, endpointUrl);
  }
  STATE.adminToken = token;
  storageSet(JWT_SESSION_KEY, token);
  if (stageForToken === "staging") storageSet(STAGING_JWT_SESSION_KEY, token);
  else if (stageForToken === "prod") storageSet(PROD_JWT_SESSION_KEY, token);
  if (snapshot && typeof snapshot === "object") STATE.wsSnapshot = /** @type {import("../adminTypes.d.ts").WorkstationSnapshot} */ (snapshot);
  if (selfCheck && typeof selfCheck === "object") STATE.selfCheckReport = /** @type {import("../adminTypes.d.ts").SelfCheckReport} */ (selfCheck);
  syncAdminUserFromToken();
}

/** @param {{ runSelfCheck?: boolean; ensureAutopilot?: boolean; ignoreStoredJwt?: boolean; snapOverride?: import("../adminTypes.d.ts").WorkstationSnapshot | null }} [opts] */
export async function trySilentProdHydrateFromWorkstation({ runSelfCheck = false, ensureAutopilot = false, ignoreStoredJwt = false, snapOverride = null } = {}) {
  if (!isLoopbackOriginPage() || !STATE.prodApiUrl) return false;
  const snap = snapOverride || (STATE.wsOnline ? STATE.wsSnapshot : null);
  if (!snap) return false;
  const ps = snap.prodSwitchStatus;
  const hasProdCreds = Boolean(
    ps?.hasProdDeviceRefreshToken
    || ps?.hasProdToken
    || (snap.cloudEnvStage === "prod" && snap.config?.hasCloudToken),
  );
  if (!hasProdCreds) return false;
  const switchSeq = envSwitchSeq;
  try {
    if (ignoreStoredJwt) storageSet(PROD_JWT_SESSION_KEY, "");
    const storedProdJwt = ignoreStoredJwt ? "" : getStoredStageJwt("prod");
    const res = await callWorkstation("/api/workstation/switch-env", {
      target: "prod",
      cloudEndpointUrl: STATE.prodApiUrl,
      ...(storedProdJwt ? { cloudAdminToken: storedProdJwt } : {}),
      lockProdEndpoint: true,
      runSelfCheck,
      ...(ensureAutopilot ? { ensureAutopilot: true } : {}),
    }, { timeoutMs: 20_000 });
    if (switchSeq !== envSwitchSeq) return false;
    const nextUrl = res?.cloudEndpointUrl || STATE.prodApiUrl;
    const nextTok = res?.cloudAdminToken || storedProdJwt || "";
    if (!isValidHttpUrl(nextUrl) || !nextTok) return false;
    applyStageSession({ endpointUrl: nextUrl, token: nextTok, stageForToken: "prod", dbModeToPersist: "prod", snapshot: res?.snapshot, selfCheck: res?.selfCheck });
    return isAdminAuthed();
  } catch (err) {
    console.warn("[admin] trySilentProdHydrateFromWorkstation failed:", errMsg(err));
    return false;
  }
}

/** @returns {Promise<void>} */
export async function handleOneClickSwitchToProd() {
  if (STATE.envSwitching || STATE.busy) return;
  if (!STATE.prodApiUrl) {
    return showToast("正式云环境尚未配置（在 .env.prod.local 填入 WXTZ_PROD_API_URL 后启用）", 4500);
  }
  const switchSeq = envSwitchSeq;
  if (!STATE.wsOnline && isLoopbackOriginPage()) {
    STATE.envSwitching = true;
    STATE.envPopoverOpen = false;
    STATE.envSwitchStepText = "正在自动唤醒本机电脑助手…";
    renderAll();
    try {
      await ensureLoopbackWorkstationOnline();
    } finally {
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
    }
    if (switchSeq !== envSwitchSeq) return;
  }
  if (!STATE.wsOnline) {
    STATE.envPopoverOpen = false;
    if (isLoopbackOriginPage()) return handleSwitchDbMode("prod");
    renderAll();
    openModal("authModal", renderAuthModalBody);
    setTimeout(() => $("inpAuthPasscode")?.focus(), 40);
    return showToast("本机电脑助手未连接，请先在环境面板配对或直接登录正式后台");
  }
  await runAction(async () => {
    STATE.envSwitching = true;
    STATE.envPopoverOpen = false;
    STATE.envRecoveredBannerText = "";
    STATE.envSwitchStepText = "正在校验 30 天设备凭证、清理测试残留并执行自检…";
    renderAll();
    try {
      const storedProdJwt = getStoredStageJwt("prod");
      const res = await callWorkstation("/api/workstation/switch-env", {
        target: "prod",
        cloudEndpointUrl: STATE.prodApiUrl,
        ...(storedProdJwt ? { cloudAdminToken: storedProdJwt } : {}),
        lockProdEndpoint: true,
        ensureAutopilot: true,
        runSelfCheck: true,
      }, { timeoutMs: 45_000 });
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
      if (switchSeq !== envSwitchSeq) return;
      const nextUrl = res?.cloudEndpointUrl || STATE.prodApiUrl;
      const nextTok = res?.cloudAdminToken || storedProdJwt || (getActiveDbMode() === "prod" ? STATE.adminToken : "");
      STATE.pendingProdSwitchAfterLogin = false;
      STATE.authInlineError = "";
      applyStageSession({ endpointUrl: nextUrl, token: nextTok, stageForToken: "prod", dbModeToPersist: "prod", snapshot: res?.snapshot, selfCheck: res?.selfCheck });
      STATE.envRecoveredBannerText = buildProdRecoveredBannerText(res);
      await finishAuthedSession(
        "已一键切回线上正式云端并开启生产防劫持锁",
        "已切回线上正式云端 · 生产防劫持锁已开启",
        { skipWsSync: true, skipAutoSelfCheck: Boolean(res?.selfCheck) },
      );
    } catch (err) {
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
      if (switchSeq !== envSwitchSeq) return;
      if (err && typeof err === "object" && "code" in err && err.code === "PROD_AUTH_REQUIRED") {
        applyStageSession({ endpointUrl: STATE.prodApiUrl, token: "", stageForToken: "prod" });
        STATE.pendingProdSwitchAfterLogin = true;
        STATE.authInlineError = "";
        renderAll();
        openModal("authModal", renderAuthModalBody);
        setTimeout(() => $("inpAuthPasscode")?.focus(), 40);
        showToast("正式凭证尚未授权或已过期，请输入运营口令完成切回", 4500);
        return;
      }
      renderAll();
      throw err;
    }
  }, "切回正式云端");
}

/** @param {string} targetMode @returns {Promise<void>} */
export async function handleSwitchDbMode(targetMode) {
  if (STATE.envSwitching || STATE.busy) return;
  STATE.envPopoverOpen = false;
  const nextMode = targetMode === "cloud" ? "staging" : targetMode;
  if (nextMode !== "local" && nextMode !== "staging" && nextMode !== "prod") return;
  if (nextMode === "prod" && !STATE.prodApiUrl) {
    return showToast("正式云环境尚未配置（在 .env.prod.local 填入 WXTZ_PROD_API_URL 后启用）", 4500);
  }
  const switchSeq = envSwitchSeq;
  if (!STATE.wsOnline && isLoopbackOriginPage() && (nextMode === "prod" || nextMode === "staging" || nextMode === "local")) {
    STATE.envSwitching = true;
    try { await ensureLoopbackWorkstationOnline(); }
    finally { STATE.envSwitching = false; }
    if (switchSeq !== envSwitchSeq) return;
  }
  if (nextMode === "prod" && STATE.wsOnline) {
    return handleOneClickSwitchToProd();
  }
  if (!isLoopbackOriginPage()) return;
  const curMode = getActiveDbMode();
  const dual = computeDualEnvState();
  const nextMeta = DB_MODE_META[nextMode] || DB_MODE_META.local;
  const splitNeedsResync = (nextMode === "local" && (dual.kind === "split_web_local_ws_prod" || dual.kind === "split_ws_on_local"))
    || (nextMode === "staging" && dual.wsOnline && dual.wsStage !== "staging")
    || (nextMode === "prod" && dual.wsOnline && dual.wsStage !== "prod");
  if (nextMode === curMode && isAdminAuthed() && !splitNeedsResync) {
    renderAll();
    return showToast(`当前已在「${nextMeta.shortLabel}」`);
  }
  await runAction(async () => {
    if (nextMode === "local" && (!STATE.localDevApiUrl || !STATE.localDevAdminToken)) {
      await fetchLoopbackDevBootstrap();
      if (switchSeq !== envSwitchSeq) return;
    }
    const nextUrl = nextMode === "prod"
      ? STATE.prodApiUrl
      : nextMode === "staging"
        ? (STATE.stagingApiUrl || DEFAULT_STAGING_API_URL)
        : (STATE.localDevApiUrl || `${location.origin}/wxtz-api`);
    let nextTok = getStoredStageJwt(nextMode) || "";
    let switchedWsViaEndpoint = false;
    let stagingAuthRequired = false;
    let nextWsSnapshot = null;
    if ((nextMode === "local" || nextMode === "staging") && STATE.wsOnline) {
      STATE.envSwitching = true;
      try {
        const swRes = await callWorkstation(
          "/api/workstation/switch-env",
          {
            target: nextMode,
            cloudEndpointUrl: nextUrl,
            ...(nextTok ? { cloudAdminToken: nextTok } : {}),
          },
          nextMode === "staging" ? { timeoutMs: 25_000 } : undefined,
        );
        if (swRes?.snapshot && typeof swRes.snapshot === "object") nextWsSnapshot = swRes.snapshot;
        if (nextMode === "staging" && typeof swRes?.cloudAdminToken === "string" && swRes.cloudAdminToken.trim()) {
          nextTok = swRes.cloudAdminToken.trim();
        }
        switchedWsViaEndpoint = true;
      } catch (swErr) {
        if (!(nextMode === "staging" && swErr && typeof swErr === "object" && "code" in swErr && swErr.code === "STAGING_AUTH_REQUIRED")) {
          throw swErr;
        }
        stagingAuthRequired = true;
        storageSet(STAGING_JWT_SESSION_KEY, "");
        nextTok = "";
      } finally {
        STATE.envSwitching = false;
      }
      if (switchSeq !== envSwitchSeq) return;
    }
    if (curMode === "staging" && STATE.adminToken && !stagingAuthRequired) storageSet(STAGING_JWT_SESSION_KEY, STATE.adminToken);
    if (curMode === "prod" && STATE.adminToken) storageSet(PROD_JWT_SESSION_KEY, STATE.adminToken);
    Object.assign(STATE, { selfCheckReport: null, selfCheckError: "", autoSelfCheckTriggered: false, envRecoveredBannerText: "" });
    applyStageSession({ endpointUrl: nextUrl, token: nextTok, dbModeToPersist: nextMode, snapshot: nextWsSnapshot });
    if (isAdminAuthed()) {
      return finishAuthedSession(
        `已切换至「${nextMeta.label}」`,
        nextMode === "local" ? "已切换至「本机测试」（不影响真实店铺）" : `已切换至「${nextMeta.shortLabel}」`,
        { skipWsSync: switchedWsViaEndpoint },
      );
    }
    await refreshLoopbackWorkstationToken(true);
    renderAll();
    openModal("authModal", renderAuthModalBody);
    setTimeout(() => $("inpAuthPasscode")?.focus(), 40);
    showToast(`请输入运营口令登录「${nextMeta.shortLabel}」`);
  }, "切换数据库");
}

export const handleAdminLoginSubmit = () => runAction(async () => {
  const ep = val("inpAuthEndpoint", STATE.endpointUrl || ""), passcode = val("inpAuthPasscode");
  if (!isValidHttpUrl(ep)) {
    STATE.authInlineError = "请输入合法的 http(s) 后台网关地址";
    renderAuthModalBody();
    $("inpAuthEndpoint")?.focus();
    return;
  }
  if (passcode.length < 8) {
    STATE.authInlineError = passcode ? "运营口令至少需要 8 位字符，请核对后重试" : "请输入运营口令（至少 8 位）";
    renderAuthModalBody();
    $("inpAuthPasscode")?.focus();
    return;
  }
  STATE.authInlineError = "";
  STATE.endpointUrl = ep;
  storageSet(ENDPOINT_SESSION_KEY, ep);
  const activeMode = getActiveDbMode(), chkEl = $("chkAuthPersist30d");
  const shouldSwitchWsProd = STATE.wsOnline && (STATE.pendingProdSwitchAfterLogin || activeMode === "prod");
  const persistDevice = Boolean(chkEl ? chkEl.checked : shouldSwitchWsProd);
  const shouldWriteWsSession = Boolean(persistDevice && shouldSwitchWsProd);
  let data;
  try {
    data = await callAdmin("admin.login", { passcode, deviceLabel: shouldWriteWsSession ? "workstation-host" : "admin-web", persistDevice, replaceExisting: shouldWriteWsSession }, { skipAuth: true });
  } catch (err) {
    STATE.authInlineError = errMsg(err);
    renderAuthModalBody();
    $("inpAuthPasscode")?.focus();
    showToast(`登录失败：${STATE.authInlineError}`, 4500);
    return;
  }
  const tok = String(data.token || "");
  applyStageSession({
    token: tok,
    stageForToken: activeMode === "staging" || activeMode === "prod" ? activeMode : "",
    dbModeToPersist: isLoopbackOriginPage() ? activeMode : "",
  });
  const modeLabel = (DB_MODE_META[activeMode] || DB_MODE_META.local).shortLabel;
  const loginSwitchSeq = envSwitchSeq;
  STATE.pendingProdSwitchAfterLogin = false;
  closeDialog("authModal");
  if (shouldSwitchWsProd) {
    STATE.envSwitching = true;
    STATE.envSwitchStepText = "正在写入正式凭证、开启生产防劫持锁并执行自检…";
    renderAll();
    try {
      const swRes = await callWorkstation("/api/workstation/switch-env", {
        target: "prod",
        cloudEndpointUrl: STATE.endpointUrl,
        cloudAdminToken: tok,
        ...(data.deviceId ? { deviceId: data.deviceId } : {}),
        ...(data.refreshToken ? { deviceRefreshToken: data.refreshToken } : {}),
        lockProdEndpoint: true,
        runSelfCheck: true,
      }, { timeoutMs: 45_000 });
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
      if (loginSwitchSeq !== envSwitchSeq) return;
      if (swRes?.snapshot && typeof swRes.snapshot === "object") STATE.wsSnapshot = swRes.snapshot;
      if (swRes?.selfCheck) STATE.selfCheckReport = swRes.selfCheck;
      STATE.envRecoveredBannerText = buildProdRecoveredBannerText(swRes);
      await finishAuthedSession(
        `运营口令登录并切回正式云端成功（${STATE.adminUser}）`,
        `欢迎回来，${STATE.adminUser} · 已切回正式云端`,
        { skipWsSync: true, skipAutoSelfCheck: Boolean(swRes?.selfCheck) },
      );
      return;
    } catch (swErr) {
      STATE.envSwitching = false;
      STATE.envSwitchStepText = "";
      if (loginSwitchSeq !== envSwitchSeq) return;
      addLog(`登录后同步切回助手失败：${errMsg(swErr)}`);
      if (shouldWriteWsSession && data.deviceId && data.refreshToken) {
        await syncCredentialsToWorkstation({ force: true, deviceId: data.deviceId, deviceRefreshToken: data.refreshToken });
      }
      showToast(`网页已登录，但切回助手失败：${errMsg(swErr)}`, 5000);
    }
  } else if (STATE.wsOnline && activeMode === "staging") {
    try {
      const swRes = await callWorkstation("/api/workstation/switch-env", {
        target: "staging",
        cloudEndpointUrl: STATE.endpointUrl,
        cloudAdminToken: tok,
        ...(data.deviceId ? { deviceId: data.deviceId } : {}),
        ...(data.refreshToken ? { deviceRefreshToken: data.refreshToken } : {}),
      }, { timeoutMs: 25_000 });
      if (loginSwitchSeq !== envSwitchSeq) return;
      if (swRes?.snapshot && typeof swRes.snapshot === "object") STATE.wsSnapshot = swRes.snapshot;
      await finishAuthedSession(`运营口令登录并切换至线上测试成功（${STATE.adminUser}）`, `欢迎回来，${STATE.adminUser} · 已切至线上测试`, { skipWsSync: true });
      return;
    } catch (swErr) {
      if (loginSwitchSeq !== envSwitchSeq) return;
      addLog(`登录后同步切换助手至线上测试失败：${errMsg(swErr)}`);
      showToast(`网页已登录，但切换助手至线上测试失败：${errMsg(swErr)}`, 5000);
    }
  }
  if (loginSwitchSeq !== envSwitchSeq) return;
  await finishAuthedSession(`运营口令登录成功（${STATE.adminUser} · ${modeLabel}）`, `欢迎回来，${STATE.adminUser}`);
}, "登录");

/** @param {string} wsAction @param {HTMLElement} btn */
export function handleWsAction(wsAction, btn) {
  if ((wsAction === "toggle-auto" || wsAction === "resume-risk-pause" || wsAction === "resume-queue") && !STATE.wsOnline) return showToast("本机电脑助手未连接");
  if (wsAction === "toggle-auto") {
    const on = STATE.wsSnapshot?.config?.autopilotEnabled === false, msg = on ? "已恢复自动处理" : "已暂停自动处理";
    return wsCfgPatch("切换自动运行", { autopilotEnabled: on }, msg, msg, true);
  }
  /** @type {Record<string, [string, () => Promise<void>]>} */
  const acts = {
    "resume-risk-pause": ["检测并恢复自动运行", async () => {
      const guard = captureEnvGuard();
      const isCloud = STATE.wsSnapshot?.riskPaused?.source === "cloud";
      if (isCloud && STATE.adminToken) await syncCredentialsToWorkstation(true).catch(warnCatch("syncCredentials"));
      if (!guard.isCurrent()) return;
      const res = await callWsSnap("/api/workstation/risk-pause/probe", { humanConfirmed: true }, { timeoutMs: 60_000 });
      if (!guard.isCurrent()) return;
      if (res?.recovered) {
        addLog(isCloud ? "后台登录已恢复，自动运行已恢复" : "抖店验证已通过，自动运行已恢复");
        showToast("已确认通过，自动运行已恢复");
      } else {
        const msg = res?.reason === "cloud_auth_expired"
          ? "运营后台登录凭证仍已过期，请在总控台重新登录管理员口令"
          : (res?.reason || "抖店页面仍待验证，请在抖店浏览器完成后重试");
        showToast(msg, 4500);
      }
      renderWorkstationRailOnly();
    }],
    "trigger-export": ["触发抖店导表", async () => {
      const guard = captureEnvGuard();
      const raw = String(btn.getAttribute("data-report-kind") || "orders").trim();
      const reportKind = ["orders", "aftersales", "parcels", "shipping_bills"].includes(raw) ? raw : "orders";
      const res = await callWorkstation("/api/workstation/export/trigger", { reportKind }, { timeoutMs: 120_000 }), st = res?.status || "queued";
      if (!guard.isCurrent()) return;
      const msg = st === "needs_human_verify" ? `触发导表需要人工验证：${res?.reason || res?.verifyType || "请前往抖店导出中心"}`
        : st === "cooldown" ? `抖店导出冷却中：${res?.reason || "请稍后再试"}`
          : `已触发抖店导表（${reportKind} · ${st}${res?.fileName ? ` · ${res.fileName}` : ""}）`;
      addLog(msg);
      showToast(msg, st === "needs_human_verify" ? 6000 : 3600);
      renderWorkstationRailOnly();
    }],
    "scan-hotfolder": ["扫描热文件夹", async () => {
      const guard = captureEnvGuard();
      const res = await callWorkstation("/api/workstation/csv-hotfolder/scan", {}, { timeoutMs: 120_000 });
      if (!guard.isCurrent()) return;
      const ing = Array.isArray(res?.ingestedFiles) ? res.ingestedFiles.length : 0;
      const def = Array.isArray(res?.deferredUnpairedOrders) ? res.deferredUnpairedOrders.length : 0;
      const msg = `热文件夹扫描完成：入库 ${ing} 份（订单 ${res?.committedOrders ?? 0} / 售后 ${res?.committedRefunds ?? 0} / 物流 ${res?.committedLogistics ?? 0} / 运费 ${res?.committedBills ?? 0}）${def ? ` · 暂缓未配对订单表 ${def} 份` : ""}`;
      addLog(msg);
      showToast(msg, 4500);
      await refreshOverview();
      if (guard.isCurrent()) safeRenderAll();
    }],
    "resume-queue": ["恢复队列", async () => {
      const guard = captureEnvGuard();
      const excId = btn.getAttribute("data-ws-exc-id") || "";
      const res = await callWorkstation("/api/workstation/queue/resume", { includeDeadLetter: true }, { timeoutMs: 30_000 });
      if (!guard.isCurrent()) return;
      if (res?.queue && STATE.wsSnapshot && typeof STATE.wsSnapshot === "object") STATE.wsSnapshot.queue = res.queue;
      if (excId) {
        await callWsSnap("/api/workstation/resolve-exception", { id: excId }).catch(warnCatch("resolveException"));
        if (guard.isCurrent() && Array.isArray(STATE.wsSnapshot?.exceptions)) {
          STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== excId);
        }
      }
      if (!guard.isCurrent()) return;
      await callWsSnap("/api/workstation/status").catch(warnCatch("wsStatus"));
      if (!guard.isCurrent()) return;
      const resumed = Number(res?.resumedCount || 0);
      const msg = resumed > 0 ? `队列已恢复，正在重试 ${resumed} 条任务` : "队列已恢复运行";
      addLog(msg);
      showToast(msg, 4000);
      safeRenderAll();
    }],
  };
  const act = acts[wsAction];
  if (act) return runAction(act[1], act[0]);
}

export function reconnectWsWithToast() {
  const res = connectWorkstationWs(handleWorkstationWsUpdate);
  if (STATE.wsOnline) showToast("本机电脑助手当前在线");
  else if (res?.reason === "mixed_content") showToast(`当前浏览器在 HTTPS 下拦截了本地 ${getWorkstationWsBase()}，请使用本机统一入口 http://127.0.0.1:3880`, 5000);
  else showToast("正在尝试连接本机电脑助手…");
}

export async function stopWorkstationNow() {
  if (stopInFlight) return;
  stopInFlight = true;
  const guard = captureEnvGuard();
  try {
    manualStopSeq++;
    await callWsSnap("/api/workstation/stop", {});
    if (!guard.isCurrent()) return;
    addLog("已停止当前任务，并暂停自动运行");
    showToast("已停止当前任务，并暂停了自动运行。需要时点「恢复自动」。", 5000);
    renderWorkstationRailOnly();
  } catch (err) {
    if (guard.isCurrent()) handleActionError(err, "停止任务");
  } finally {
    stopInFlight = false;
  }
}

export const grantWorkstation30d = () => runAction(async () => {
  if (!STATE.wsOnline) throw new Error("请先连接本机电脑助手再授权");
  const d = await callAdmin("admin.issueDeviceSession", { deviceLabel: "本机自动值守工作站", deviceType: "win11_helper", replaceExisting: true });
  await callWorkstation("/api/workstation/config", { cloudEndpointUrl: STATE.endpointUrl, cloudAdminToken: d.token || STATE.adminToken, deviceId: d.deviceId, deviceRefreshToken: d.refreshToken });
  await loadSettings().catch(warnCatch("grantWorkstation30d.loadSettings"));
  addLog(`已为本机工作站签发 30 天无人值守凭证（${d.deviceId}）`);
  showToast("已授权本机 30 天无人值守，关掉网页也不会掉线", 4500);
  renderAll();
  if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
}, "授权 30 天值守");

export const restartLocalDaemon = () => isLoopbackOriginPage() && runAction(async () => {
  const restarted = await requestLoopbackWorkstationRestart();
  if (!restarted.ok) throw new Error(restarted.message || "重启本机助手失败");
  showToast("本机助手已重启，正在重新连接…");
  await refreshLoopbackWorkstationToken(true);
  STATE.autoSelfCheckTriggered = true;
  connectWorkstationWs(handleWorkstationWsUpdate, { forceReconnect: true });
  setTimeout(() => { if (STATE.wsOnline) void triggerSelfCheck("light", true); }, 1500);
}, "重启本机助手");

/** @param {import("@wxtz/shared").CloudActionInput<"admin.setAlertWebhook">} patch */
async function syncCloudAlertWebhook(patch) {
  if (!isAdminAuthed()) return null;
  const view = await callAdmin("admin.setAlertWebhook", patch);
  if (STATE.settings && view && typeof view === "object" && "source" in view) {
    STATE.settings = { ...STATE.settings, alertWebhook: view };
  } else {
    await loadSettings().catch(warnCatch("reloadSettings"));
  }
  return view;
}

/** @param {string} url @param {boolean} enabled @param {string} verb @param {{ value?: string } | null} [clearEl] */
async function updateAlertWebhookConfig(url, enabled, verb, clearEl = null) {
  if (!STATE.wsOnline && !isAdminAuthed()) return showToast("请先登录管理员或连接本机电脑助手");
  if (STATE.wsOnline) await callWsSnap("/api/workstation/config", enabled ? { alertWebhookUrl: url, alertWebhookEnabled: true } : { alertWebhookUrl: "" });
  if (isAdminAuthed()) await syncCloudAlertWebhook(enabled ? { url, enabled: true } : { url: "" });
  if (clearEl) clearEl.value = "";
  const scope = STATE.wsOnline && isAdminAuthed() ? "本机 + 云端" : STATE.wsOnline ? "本机" : "云端";
  addLog(enabled ? `已保存并同步手机推送机器人地址（${scope}）` : `已清空手机推送机器人地址（${scope}）`);
  safeRenderAll();
  showToast(`已${verb}手机推送地址（${scope}）`);
}

export async function handleSaveAlertWebhook() {
  const inp = $("inpWsAlertWebhook"), url = String(inp?.value ?? "").trim();
  if (!url) return showToast("请输入 https:// 机器人地址");
  await updateAlertWebhookConfig(url, true, "保存", inp);
}

export const handleClearAlertWebhook = () => updateAlertWebhookConfig("", false, "清空");

export async function handleTestAlertWebhook() {
  const url = String($("inpWsAlertWebhook")?.value ?? "").trim();
  const res = await callWorkstation("/api/workstation/alert/test", url ? { webhookUrl: url } : {});
  const provider = res?.provider || "webhook";
  if (res?.sent === false || res?.ok === false || res?.delivered === false || res?.skipped === true) {
    const detail = res?.error || res?.skippedReason || res?.reason || res?.message || "发送未成功";
    addLog(`测试提醒发送失败（${provider}）：${detail}`);
    return showToast(`测试提醒失败（${provider}）：${detail}`, 5000);
  }
  const msg = `已发送测试提醒（${provider}）`;
  addLog(msg);
  showToast(msg);
}

/** @param {string} k @param {HTMLElement} btn */
export function handleWsBoolToggle(k, btn) {
  if (!k) return;
  const nextVal = btn.getAttribute("aria-checked") !== "true";
  if (k === "alertWebhookEnabled") {
    if (!STATE.wsOnline && !isAdminAuthed()) return showToast("请先登录管理员或连接本机电脑助手");
    return runAction(async () => {
      if (STATE.wsOnline) await callWsSnap("/api/workstation/config", { alertWebhookEnabled: nextVal });
      if (isAdminAuthed()) await syncCloudAlertWebhook({ enabled: nextVal });
      showToast(nextVal ? "已开启" : "已关闭", 2200);
      renderAll();
    }, "保存手机推送开关");
  }
  if (!STATE.wsOnline) return showToast("本机电脑助手未连接，无法修改自动开关");
  const toastMsg = k === "prodEndpointLocked"
    ? (nextVal ? "已开启生产防劫持锁：本地测试页不会静默改写助手" : "已关闭生产防劫持锁（仅建议临时排查时关闭）")
    : (nextVal ? "已开启" : "已关闭");
  return wsCfgPatch("保存开关", { [k]: nextVal }, "", toastMsg, false, 2600);
}

/** @param {string} m */
export function handleModeSwitch(m) {
  if (m === "pause") {
    return runAction(async () => {
      if (!STATE.wsOnline && isLoopbackOriginPage()) await ensureLoopbackWorkstationOnline();
      if (!STATE.wsOnline) return showToast("本机电脑助手未连接");
      await applyWsConfigPatch({ autopilotEnabled: false }, "已暂停自动处理", "已暂停自动运行");
    }, "暂停自动运行");
  }
  return runAction(async () => {
    const lbl = /** @type {Record<string, string>} */ ({ assist: "只填单", confirm: "确认后发", full: "全自动" })[m] || m;
    STATE.mode = m;
    renderAll();
    if (!STATE.wsOnline && isLoopbackOriginPage()) await ensureLoopbackWorkstationOnline();
    if (STATE.wsOnline) {
      const wasPaused = STATE.wsSnapshot?.config?.autopilotEnabled === false;
      const shouldWake = wasPaused && getActiveDbMode() !== "local";
      const patch = { autopilotMode: MODE_TO_WS[m] || "confirm_once", ...(shouldWake ? { autopilotEnabled: true } : {}) };
      const toast = shouldWake
        ? `已启动自动运行并切至：${lbl}`
        : (wasPaused && getActiveDbMode() === "local" ? `已切换发件档位：${lbl}（本机测试期间暂停抓真店订单）` : `已切换自动发件档位：${lbl}`);
      await applyWsConfigPatch(patch, "", toast);
    }
  }, "同步档位");
}

/** @param {string} id */
export const handleResolveWsExc = (id) => runAction(async () => {
  await callWsSnap("/api/workstation/resolve-exception", { id });
  if (Array.isArray(STATE.wsSnapshot?.exceptions)) {
    STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== id);
  }
  renderAll();
}, "清除异常提示");

const isAssistFillActive = () =>
  STATE.wsSnapshot?.config?.autopilotMode === "assist_fill" || (!STATE.wsOnline && STATE.mode === "assist");

/** @param {string} _v @param {HTMLElement} btn */
export const handleConfirmReadyWave = (_v, btn) => runAction(async () => {
  if (isAssistFillActive()) return showToast("当前为「只填单」档位，已禁止自动提交；请人工核对提交或切换为「确认后发 / 全自动」", 5000);
  if (!STATE.wsOnline) return handleDispatchWave("dispatch_all");
  const excId = btn.getAttribute("data-ws-exc-id")
    || (STATE.wsSnapshot?.exceptions || []).find((e) => e.kind === "dispatch_ready")?.id
    || "";
  await dispatchSingleFromExceptionCard({
    excId,
    payload: { mode: "confirm_once", humanConfirmed: true },
    toastMsg: "已确认并启动本波自动发件",
  });
}, "确认发件波次");

/** @param {string} weaverId @param {HTMLElement} btn */
export const handleWsRetryWeaver = (weaverId, btn) => runAction(async () => {
  if (!weaverId) throw new Error("没找到这位织女的发件记录，请刷新后重试");
  if (!STATE.wsOnline) return handleDispatchWave("dispatch_single", weaverId);
  const excId = btn.getAttribute("data-ws-exc-id") || "";
  await dispatchSingleFromExceptionCard({
    excId,
    payload: { singleWeaverId: weaverId, mode: MODE_TO_WS[STATE.mode] || "confirm_once", humanConfirmed: true },
    toastMsg: "已重新发起该织女发件",
  });
}, "重试发件");

/** @param {string} weaverId @param {HTMLElement} btn */
export const handleWsConfirmWeaver = (weaverId, btn) => runAction(async () => {
  if (!weaverId) throw new Error("没找到这位织女的发件记录，请刷新后重试");
  if (isAssistFillActive()) return showToast("当前为「只填单」档位，已禁止自动提交；请人工核对提交或切换为「确认后发 / 全自动」", 5000);
  const excId = btn.getAttribute("data-ws-exc-id") || (STATE.wsSnapshot?.exceptions || []).find((e) => e.kind === "awaiting_confirm" && (!e.weaverId || e.weaverId === weaverId))?.id || "";
  await dispatchSingleFromExceptionCard({ excId, payload: { singleWeaverId: weaverId, mode: "confirm_once", humanConfirmed: true }, toastMsg: "已确认发出，正在更新发件状态" });
}, "确认发出");

/** @param {string} weaverId @param {HTMLElement} btn */
export const handleWsFreightWeaver = (weaverId, btn) => runAction(async () => {
  const fen = Number(btn.getAttribute("data-ws-freight-fen") || 0), excId = btn.getAttribute("data-ws-exc-id") || "";
  if (!weaverId || !Number.isFinite(fen) || fen <= 0) throw new Error("运费放行参数不完整，请刷新后重试");
  await dispatchSingleFromExceptionCard({ excId, payload: { singleWeaverId: weaverId, mode: "confirm_once", humanConfirmed: true, overrideMaxFreightFen: fen }, toastMsg: `已按 ¥${(fen / 100).toFixed(2)} 放行发出` });
}, "放行发出");

/** @param {string} weaverId @param {HTMLElement} btn */
export function handleWsWalResolve(weaverId, btn) {
  const excId = btn.getAttribute("data-ws-exc-id") || "";
  if (!weaverId) return handleActionError(new Error("没找到这位织女的记录，请刷新后重试"), "解除发件锁定");
  const exceptions = STATE.wsSnapshot?.exceptions || [];
  const ex = (excId ? exceptions.find((e) => e.id === excId) : undefined) || exceptions.find((e) => e.kind === "dispatch_wal_stuck" && e.weaverId === weaverId);
  const details = [{ k: "织女编号", v: ex?.weaverNo || weaverId }, ...(Array.isArray(ex?.orderIds) && ex.orderIds.length ? [{ k: "涉及单号", v: ex.orderIds.join("、") }] : [])];
  return openConfirmDialog({
    title: "确认解除发件锁定",
    desc: "请先在抖店「在线寄件」里核对，确认这笔单确实还没有发出后再解除锁定。",
    details,
    okLabel: "确认未发出，解除锁定",
    danger: true,
    onConfirm: () => runAction(async () => {
      const payload = { weaverId, ...(ex?.checkpointKey ? { checkpointKey: ex.checkpointKey } : {}), ...(Array.isArray(ex?.orderIds) && ex.orderIds.length ? { orderIds: ex.orderIds } : {}) };
      if (weaverId !== "wal_corrupt" && !payload.checkpointKey && !payload.orderIds) throw new Error("该锁定记录缺少检查点单号信息，请先刷新工作站状态后再试");
      const res = await callWsSnap("/api/workstation/dispatch-wal/resolve", payload);
      const stillHas = excId && Array.isArray(STATE.wsSnapshot?.exceptions) && STATE.wsSnapshot.exceptions.some((e) => e.id === excId);
      if (excId && (!res?.snapshot || stillHas)) {
        await callWsSnap("/api/workstation/resolve-exception", { id: excId }).catch(warnCatch("resolveException"));
        if (Array.isArray(STATE.wsSnapshot?.exceptions)) STATE.wsSnapshot.exceptions = STATE.wsSnapshot.exceptions.filter((e) => e.id !== excId);
      }
      await refreshOverview();
      safeRenderAll();
      showToast("已解除发件锁定，可重新发件");
    }, "解除发件锁定"),
  });
}

/** @param {string} [mode] @param {boolean} [force] */
export async function triggerSelfCheck(mode = "light", force = false) {
  if (!STATE.wsOnline || STATE.selfCheckRunning) return;
  const guard = captureEnvGuard();
  renderWorkstationRailOnly();
  if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
  try {
    const r = await runWorkstationSelfCheckApi({ mode, force });
    if (!guard.isCurrent()) return;
    if (r) {
      addLog(`寄件自检（${mode === "full" ? "全量" : "轻量"}）：${r.summaryText}`);
      if (mode === "full") showToast(`寄件自检完成：${r.summaryText}`, r.status === "red" ? 5000 : 3200);
      else if (r.status === "red") showToast(`开屏寄件自检发现异常：${r.summaryText}（点右侧「详情」查看）`, 5000);
    }
  } catch (err) {
    if (!guard.isCurrent()) return;
    const msg = formatWorkstationError(err);
    addLog(`寄件自检失败：${msg}`);
    if (mode === "full") showToast(`寄件自检失败：${msg}`, 5000);
  } finally {
    if (guard.isCurrent()) {
      renderWorkstationRailOnly();
      if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
    }
  }
}

export const maybeRunAutoLightSelfCheck = () => {
  if (!STATE.autoSelfCheckTriggered && STATE.wsOnline && isAdminAuthed()) {
    STATE.autoSelfCheckTriggered = true;
    void triggerSelfCheck("light", false);
  }
};

export const runFullSelfCheck = () => {
  openModal("selfCheckModal", renderSelfCheckModalBody);
  return triggerSelfCheck("full", true);
};

/** @param {HTMLElement | null} root */
function isEditingTextInput(root) {
  /** @type {(Element & import("../adminTypes.d.ts").AdminControlFields) | null} */
  const el = typeof document !== "undefined" ? document.activeElement : null;
  if (!el || !root?.contains?.(el)) return false;
  const tag = String(el.tagName || "").toUpperCase();
  if (tag === "TEXTAREA" || tag === "SELECT") return !el.disabled && !el.readOnly;
  if (tag !== "INPUT") return false;
  const type = String(el.type || "text").toLowerCase();
  return !el.disabled && !el.readOnly && !["checkbox", "radio", "button", "submit", "reset", "file", "range", "color"].includes(type);
}

/** @param {import("../adminTypes.d.ts").WorkstationSnapshot | null | undefined} snap */
function wsConfigSignature(snap) {
  const c = snap?.config;
  if (!c || typeof c !== "object") return "";
  return [
    c.autopilotEnabled, c.autopilotMode, c.syncMode,
    c.primaryCarrier, c.fallbackCarrier, c.maxFreightFen,
    c.reconcileTimeCst, c.morningDispatchTimeCst, c.dispatchTimeCst,
    c.enableAutoStockCruise,
    c.autoCancelUnpickedRefunds, c.autoSkipBadAddress, c.autoResumeAfterVerify,
    c.autoReconcileDaily, c.desktopNotifyEnabled,
    c.alertWebhookEnabled, c.hasAlertWebhook, c.alertWebhookMasked,
    c.hasDeviceRefreshToken, c.deviceId,
    snap?.cloudEnvStage, c.cloudEndpointUrl, c.prodEndpointLocked,
    snap?.prodSwitchStatus?.prodEndpointLocked, snap?.prodSwitchStatus?.hasProdDeviceRefreshToken,
  ].map((v) => String(v ?? "")).join("|");
}

export const handleWorkstationWsUpdate = () => {
  const excSig = (STATE.wsSnapshot?.exceptions || [])
    .map((e) => `${e.id}:${e.kind ?? ""}:${e.suggestedFreightFen ?? ""}:${e.detail ?? ""}`)
    .join("|");
  const onlineNow = Boolean(STATE.wsOnline);
  const cfgSig = wsConfigSignature(STATE.wsSnapshot);
  const dual = computeDualEnvState();
  const dualSig = `${dual.kind}|${dual.wsEndpointShort}|${dual.prodLocked}|${dual.hasProdRefresh}`;
  const excChanged = excSig !== lastWsExcSig;
  const onlineChanged = lastWsOnline !== null ? onlineNow !== lastWsOnline : true;
  const cfgChanged = cfgSig !== lastWsCfgSig;
  const dualChanged = dualSig !== lastWsDualSig;
  const onWatchTab = STATE.tab === "inbox" || STATE.tab === "settings";
  const root = $("appRoot");
  const editing = isEditingTextInput(root);
  const needFullRender = (dualChanged && !editing) || (isAdminAuthed() && (
    (onlineChanged && onWatchTab)
    || (!editing && onWatchTab && (cfgChanged || (excChanged && STATE.tab === "inbox")))
  ));
  if (needFullRender) {
    lastWsOnline = onlineNow;
    lastWsCfgSig = cfgSig;
    lastWsExcSig = excSig;
    lastWsDualSig = dualSig;
    const webhookDraft = String($("inpWsAlertWebhook")?.value ?? "");
    /** @type {(Element & import("../adminTypes.d.ts").AdminControlFields) | null} */
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const activeDraft = activeEl && root?.contains?.(activeEl) && activeEl.id && (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA")
      ? { id: activeEl.id, value: activeEl.value, start: activeEl.selectionStart, end: activeEl.selectionEnd }
      : null;
    safeRenderAll();
    if (webhookDraft) {
      const nextWebhook = $("inpWsAlertWebhook");
      if (nextWebhook && !nextWebhook.value) nextWebhook.value = webhookDraft;
    }
    if (activeDraft) {
      const nextEl = $(activeDraft.id);
      if (nextEl && !nextEl.disabled) {
        nextEl.value = activeDraft.value;
        if (typeof activeDraft.start === "number" && typeof nextEl.setSelectionRange === "function") {
          try { nextEl.setSelectionRange(activeDraft.start, activeDraft.end ?? activeDraft.start); } catch (err) { console.warn("[admin] setSelectionRange failed:", errMsg(err)); }
        }
      }
    }
  } else {
    lastWsOnline = onlineNow;
    if (!editing || !onWatchTab) {
      lastWsCfgSig = cfgSig;
      lastWsExcSig = excSig;
      lastWsDualSig = dualSig;
    }
    renderWorkstationRailOnly();
  }
  if ($("selfCheckModal")?.open) renderSelfCheckModalBody();
  if ($("safeStockModal")?.open) renderSafeStockModalBody();
  maybeRunAutoLightSelfCheck();
};

/** @param {{ forceReconnect?: boolean }} [opts] */
export const connectWsBridge = (opts = undefined) => connectWorkstationWs(handleWorkstationWsUpdate, opts);

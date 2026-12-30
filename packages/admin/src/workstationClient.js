export const DEFAULT_WORKSTATION_PORT = 3881;
export const WS_TOKEN_STORAGE_KEY = "wxtz_ws_token";

/** @param {unknown} e */
const errMsgLocal = (e) => (e instanceof Error ? e.message : String(e ?? "未知错误"));

/** @param {Location | { hostname?: string; search?: string } | null} [loc] */
export function resolveLoopbackWorkstationPort(loc = typeof location !== "undefined" ? location : null) {
  try {
    if (!loc || !/^(127\.0\.0\.1|localhost)$/i.test(String(loc.hostname || ""))) return DEFAULT_WORKSTATION_PORT;
    const raw = new URLSearchParams(String(loc.search || "")).get("wsPort") || "";
    const p = /^\d+$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(p) && p >= 1024 && p <= 65535 ? p : DEFAULT_WORKSTATION_PORT;
  } catch (err) {
    console.warn("[admin] resolveLoopbackWorkstationPort failed:", errMsgLocal(err));
    return DEFAULT_WORKSTATION_PORT;
  }
}

/** @param {Location | { hostname?: string; search?: string } | null} [loc] */
export function hasCustomLoopbackWorkstationPort(loc = typeof location !== "undefined" ? location : null) {
  return resolveLoopbackWorkstationPort(loc) !== DEFAULT_WORKSTATION_PORT;
}

/** @param {Location | { hostname?: string; search?: string } | null} [loc] */
export const getWorkstationHttpBase = (loc = typeof location !== "undefined" ? location : null) =>
  `http://127.0.0.1:${resolveLoopbackWorkstationPort(loc)}`;

/** @param {Location | { hostname?: string; search?: string } | null} [loc] */
export const getWorkstationWsBase = (loc = typeof location !== "undefined" ? location : null) =>
  `ws://127.0.0.1:${resolveLoopbackWorkstationPort(loc)}`;

/** @param {string} route @param {Location | { hostname?: string; search?: string } | null} [loc] */
export const buildWorkstationHttpUrl = (route, loc = typeof location !== "undefined" ? location : null) =>
  `${getWorkstationHttpBase(loc)}${route}`;

export const WORKSTATION_HTTP = getWorkstationHttpBase();
export const WORKSTATION_WS = getWorkstationWsBase();

/** @param {unknown} err */
export const formatWorkstationError = (err) => {
  const raw = errMsgLocal(err);
  return /Failed to fetch|NetworkError|Load failed|ECONNREFUSED|fetch failed/i.test(raw)
    ? "本机电脑助手未启动（请在终端运行 npm run workstation）"
    : raw;
};

/** @param {number | undefined} [weaverCount] */
export function computeDispatchWaveTimeoutMs(weaverCount = 1) {
  const n = Math.max(1, Math.floor(Number(weaverCount) || 1));
  return Math.max(120_000, Math.min(2_400_000, 60_000 + n * 35_000));
}

const WS_BACKOFF_MS = [4000, 8000, 15000];
/** @type {Record<string, import("./adminTypes.d.ts").AutopilotUiMode>} */
const MODE_FROM_WS = { assist_fill: "assist", full_auto: "full", confirm_once: "confirm" };

/** @param {Response} res */
export async function parseJsonResponse(res) {
  const raw = await res.text();
  try { return raw ? JSON.parse(raw) : {}; }
  catch { throw new Error(`[HTTP_${res.status}] 后台返回非 JSON 响应：${raw.slice(0, 140)}`); }
}

/**
 * @param {{
 *   state: import("./adminTypes.d.ts").AdminState;
 *   addLog: (txt: string) => void;
 *   captureEnvGuard: () => { isCurrent: () => boolean };
 *   isAdminAuthed: () => boolean;
 *   isLoopbackOriginPage: () => boolean;
 *   isIsolatedLocalDevPage: () => boolean;
 *   isWorkstationProdLockedAgainstLocal: () => boolean;
 *   localStorageGet: (k: string) => string;
 *   localStorageSet: (k: string, v: string) => void;
 *   timeoutSignal: (ms: number, explicit?: AbortSignal) => AbortSignal | undefined;
 * }} deps
 */
export function createWorkstationClient(deps) {
  const {
    state, addLog, captureEnvGuard, isAdminAuthed, isLoopbackOriginPage,
    isIsolatedLocalDevPage, isWorkstationProdLockedAgainstLocal,
    localStorageGet, localStorageSet, timeoutSignal,
  } = deps;

  /** @type {Map<string, ReturnType<typeof execWorkstationJson>>} */
  const inFlightWrites = new Map();
  let lastSyncedCredentialKey = "";
  let pendingVisibilitySync = false;
  let visibilityListenerBound = false;
  let wsConn = /** @type {WebSocket | null} */ (null);
  let wsConnGen = 0;
  let wsReconnectTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null);
  let wsReconnectStep = 0;
  let wsUpdateSubscriber = /** @type {(() => void) | null} */ (null);
  let riskIncidentsReqSeq = 0;
  let selfCheckReqSeq = 0;

  const workstationHeaders = (/** @type {Record<string, string>} */ extra = {}) => {
    const tok = String(state.workstationToken || "").trim();
    return { ...(tok ? { "X-Workstation-Token": tok } : {}), ...extra };
  };

  /** @param {Location | { hostname?: string; search?: string } | null} [loc] */
  const buildWorkstationWsUrl = (loc = typeof location !== "undefined" ? location : null) => {
    const base = getWorkstationWsBase(loc), tok = String(state.workstationToken || "").trim();
    return tok ? `${base}?token=${encodeURIComponent(tok)}` : base;
  };

  /** @param {unknown} token */
  function setWorkstationToken(token) {
    const clean = String(token ?? "").trim();
    state.workstationToken = clean;
    localStorageSet(WS_TOKEN_STORAGE_KEY, clean);
    lastSyncedCredentialKey = "";
    state.wsSyncWarning = "";
    return clean;
  }

  function resetSyncState() {
    lastSyncedCredentialKey = "";
    pendingVisibilitySync = false;
  }

  async function refreshLoopbackWorkstationToken(force = false) {
    const bearer = String(state.localDevAdminToken || state.adminToken || "").trim();
    if (!isLoopbackOriginPage() || !bearer) return "";
    const customWsPort = hasCustomLoopbackWorkstationPort();
    const isolatedLocalDev = isIsolatedLocalDevPage();
    const existing = String(state.workstationToken || localStorageGet(WS_TOKEN_STORAGE_KEY) || "").trim();
    if ((customWsPort || isolatedLocalDev) && existing) {
      state.workstationToken = existing;
      return existing;
    }
    if (!force && existing) {
      state.workstationToken = existing;
      return existing;
    }
    try {
      const tokenUrl = customWsPort
        ? `/__dev/workstation-token?wsPort=${resolveLoopbackWorkstationPort()}`
        : "/__dev/workstation-token";
      const res = await fetch(tokenUrl, { headers: { Authorization: `Bearer ${bearer}` } });
      const info = res.ok ? await res.json() : null;
      if (typeof info?.token === "string" && info.token.trim()) {
        return setWorkstationToken(info.token);
      }
    } catch (err) {
      console.warn("[admin] refreshLoopbackWorkstationToken failed:", errMsgLocal(err));
    }
    return "";
  }

  const canAutoRefreshWsToken = () =>
    isLoopbackOriginPage()
    && isAdminAuthed()
    && (!(hasCustomLoopbackWorkstationPort() || isIsolatedLocalDevPage()) || !state.workstationToken);

  /** @param {number} status @param {string} errCode @param {boolean | undefined} retried */
  function shouldRetryWsAuth(status, errCode, retried) {
    return (status === 401 || status === 403)
      && !retried
      && errCode !== "PROD_AUTH_REQUIRED"
      && errCode !== "PROD_ENDPOINT_LOCKED"
      && (!errCode || errCode === "UNAUTHORIZED" || errCode === "FORBIDDEN")
      && canAutoRefreshWsToken();
  }

  /** @param {string} route @param {unknown} [body] @param {{ timeoutMs?: number; signal?: AbortSignal }} [reqOpts] */
  async function fetchWorkstationRaw(route, body = undefined, reqOpts = {}) {
    const headers = workstationHeaders(body !== undefined ? { "Content-Type": "application/json" } : {});
    const signal = timeoutSignal(reqOpts.timeoutMs ?? 15_000, reqOpts.signal);
    const opts = {
      method: body !== undefined ? "POST" : "GET",
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    };
    try { return await fetch(buildWorkstationHttpUrl(route), opts); }
    catch (err) { throw new Error(formatWorkstationError(err)); }
  }

  /** @param {string} route @param {unknown} body @param {{ timeoutMs?: number; signal?: AbortSignal; _retried?: boolean }} reqOpts */
  async function execWorkstationJson(route, body, reqOpts) {
    const res = await fetchWorkstationRaw(route, body, reqOpts);
    let json;
    try { json = await parseJsonResponse(res); }
    catch (parseErr) {
      if (shouldRetryWsAuth(res.status, "", reqOpts._retried)) {
        setWorkstationToken("");
        if (await refreshLoopbackWorkstationToken(true)) return execWorkstationJson(route, body, { ...reqOpts, _retried: true });
      }
      throw parseErr;
    }
    const errCode = typeof json?.code === "string" ? json.code : "";
    if (shouldRetryWsAuth(res.status, errCode, reqOpts._retried)) {
      setWorkstationToken("");
      if (await refreshLoopbackWorkstationToken(true)) return execWorkstationJson(route, body, { ...reqOpts, _retried: true });
    }
    if (!json.ok) {
      /** @type {Error & { code?: string; status?: number }} */
      const err = new Error(json.message || "本机工作站调用失败");
      if (errCode) err.code = errCode;
      err.status = res.status;
      throw err;
    }
    return json.data;
  }

  /** @param {string} route @param {unknown} [body] @param {{ timeoutMs?: number; signal?: AbortSignal; dedupeKey?: string; _retried?: boolean }} [reqOpts] */
  async function callWorkstation(route, body = undefined, reqOpts = {}) {
    if (body !== undefined && !reqOpts._retried) {
      const key = reqOpts.dedupeKey
        ? `${state.authEpoch}|${reqOpts.dedupeKey}`
        : `${state.authEpoch}|${buildWorkstationHttpUrl(route)}|${JSON.stringify(body)}`;
      const existing = inFlightWrites.get(key);
      if (existing) return existing;
      const reqPromise = execWorkstationJson(route, body, reqOpts).finally(() => {
        if (inFlightWrites.get(key) === reqPromise) inFlightWrites.delete(key);
      });
      inFlightWrites.set(key, reqPromise);
      return reqPromise;
    }
    return execWorkstationJson(route, body, reqOpts);
  }

  /** @param {string} route @param {unknown} body @param {string} errLabel @param {{ timeoutMs?: number; signal?: AbortSignal; _retried?: boolean }} [reqOpts] @returns {Promise<Blob>} */
  async function callWorkstationBlob(route, body, errLabel, reqOpts = {}) {
    const res = await fetchWorkstationRaw(route, body, reqOpts);
    if (!res.ok) {
      let errCode = "", parsedMsg = "";
      try {
        const raw = typeof res.text === "function" ? await res.text() : "";
        const parsed = raw ? JSON.parse(raw) : null;
        if (typeof parsed?.code === "string") errCode = parsed.code;
        if (typeof parsed?.message === "string") parsedMsg = parsed.message;
      } catch (err) {
        console.warn("[admin] callWorkstationBlob error body parse failed:", errMsgLocal(err));
      }
      if (shouldRetryWsAuth(res.status, errCode, reqOpts._retried)) {
        setWorkstationToken("");
        if (await refreshLoopbackWorkstationToken(true)) return callWorkstationBlob(route, body, errLabel, { ...reqOpts, _retried: true });
      }
      /** @type {Error & { code?: string; status?: number }} */
      const err = new Error(parsedMsg || `${errLabel} (HTTP ${res.status})`);
      if (errCode) err.code = errCode;
      err.status = res.status;
      throw err;
    }
    return res.blob();
  }

  function ensureVisibilitySyncListener() {
    if (visibilityListenerBound || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    visibilityListenerBound = true;
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && pendingVisibilitySync && state.wsOnline && isAdminAuthed()) {
        pendingVisibilitySync = false;
        void syncCredentialsToWorkstation();
      }
    });
  }

  /** @param {boolean | { force?: boolean; deviceId?: string; deviceRefreshToken?: string }} [force] */
  async function syncCredentialsToWorkstation(force = false) {
    if (!state.wsOnline || !isAdminAuthed()) return false;
    if (isWorkstationProdLockedAgainstLocal()) return false;
    const opts = typeof force === "object" && force ? force : {};
    const credKey = `${state.endpointUrl}|${state.adminToken}|${opts.deviceId || ""}`;
    const isForced = force === true || Boolean(opts.force);
    if (!isForced && credKey === lastSyncedCredentialKey) return false;
    pendingVisibilitySync = false;
    const guard = captureEnvGuard();
    try {
      await callWorkstation("/api/workstation/config", {
        cloudEndpointUrl: state.endpointUrl,
        cloudAdminToken: state.adminToken,
        ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
        ...(opts.deviceRefreshToken ? { deviceRefreshToken: opts.deviceRefreshToken } : {}),
      });
      if (!guard.isCurrent()) return false;
      lastSyncedCredentialKey = credKey;
      state.wsSyncWarning = "";
      return true;
    } catch (err) {
      const msg = errMsgLocal(err);
      if (guard.isCurrent()) state.wsSyncWarning = msg;
      console.warn("[admin] syncCredentialsToWorkstation failed:", msg);
      return false;
    }
  }

  function clearWsReconnectTimer() {
    if (wsReconnectTimer !== null) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
  }

  function disconnectWorkstationWs() {
    clearWsReconnectTimer();
    wsReconnectStep = 0;
    wsConnGen++;
    lastSyncedCredentialKey = "";
    if (wsConn) {
      const prev = wsConn;
      wsConn = null;
      state.wsOnline = false;
      try { prev.close(); } catch (err) { console.warn("[admin] ws close failed:", errMsgLocal(err)); }
    } else {
      state.wsOnline = false;
    }
  }

  /** @param {(() => void) | undefined} [onUpdate] @param {{ forceReconnect?: boolean }} [opts] */
  function connectWorkstationWs(onUpdate, opts = {}) {
    if (typeof onUpdate === "function") wsUpdateSubscriber = onUpdate;
    if (typeof WebSocket === "undefined") return { started: false, reason: "unsupported" };
    if (opts?.forceReconnect) {
      disconnectWorkstationWs();
    } else if (wsConn && (wsConn.readyState === WebSocket.OPEN || wsConn.readyState === WebSocket.CONNECTING)) {
      clearWsReconnectTimer();
      return { started: true, reason: wsConn.readyState === WebSocket.OPEN ? "already_open" : "connecting" };
    } else {
      clearWsReconnectTimer();
    }
    try {
      const gen = ++wsConnGen;
      const ws = (wsConn = new WebSocket(buildWorkstationWsUrl()));
      const isCurrent = () => gen === wsConnGen && wsConn === ws;
      ws.addEventListener("open", () => {
        if (!isCurrent()) return;
        clearWsReconnectTimer();
        wsReconnectStep = 0;
        state.wsOnline = true;
        addLog("本机电脑助手 WebSocket 已连接在线");
        if (typeof document !== "undefined" && document.hidden === true) {
          pendingVisibilitySync = true;
          ensureVisibilitySyncListener();
        } else {
          pendingVisibilitySync = false;
          void syncCredentialsToWorkstation();
        }
        wsUpdateSubscriber?.();
      });
      ws.addEventListener("message", (ev) => {
        if (!isCurrent() || state.envSwitching) return;
        try {
          if (typeof ev.data !== "string" || !ev.data.trim()) return;
          const msg = JSON.parse(ev.data);
          if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
          if (msg.type !== "workstation_state" || !msg.data || typeof msg.data !== "object" || Array.isArray(msg.data)) return;
          state.wsSnapshot = msg.data;
          if (msg.data.lastSelfCheck && typeof msg.data.lastSelfCheck === "object" && !Array.isArray(msg.data.lastSelfCheck)) {
            state.selfCheckReport = msg.data.lastSelfCheck;
          }
          const cfg = msg.data.config && typeof msg.data.config === "object" && !Array.isArray(msg.data.config) ? msg.data.config : null;
          const modeKey = typeof cfg?.autopilotMode === "string" ? cfg.autopilotMode : "";
          const mappedMode = modeKey && Object.prototype.hasOwnProperty.call(MODE_FROM_WS, modeKey) ? MODE_FROM_WS[modeKey] : undefined;
          if (mappedMode) state.mode = mappedMode;
          wsUpdateSubscriber?.();
        } catch (err) {
          console.warn("[admin] ws message parse failed:", errMsgLocal(err));
        }
      });
      ws.addEventListener("close", () => {
        if (!isCurrent()) return;
        wsConn = null;
        lastSyncedCredentialKey = "";
        const was = state.wsOnline;
        state.wsOnline = false;
        if (was) {
          addLog("本机电脑助手连接已断开，自动切入离线兜底态");
          wsUpdateSubscriber?.();
        }
        if (!wsReconnectTimer) {
          const base = WS_BACKOFF_MS[Math.min(wsReconnectStep, 2)] ?? 3000;
          wsReconnectStep = Math.min(wsReconnectStep + 1, 2);
          wsReconnectTimer = setTimeout(() => {
            wsReconnectTimer = null;
            if (gen === wsConnGen) connectWorkstationWs(undefined);
          }, base + Math.floor(Math.random() * Math.round(base * 0.25)));
        }
      });
      let errClosing = false;
      ws.addEventListener("error", () => {
        if (!isCurrent() || errClosing) return;
        errClosing = true;
        try { ws.close(); } catch (err) { console.warn("[admin] ws error close failed:", errMsgLocal(err)); }
      });
      return { started: true, reason: "connecting" };
    } catch (err) {
      state.wsOnline = false;
      return { started: false, reason: location.protocol === "https:" ? "mixed_content" : "error", error: errMsgLocal(err) };
    }
  }

  async function loadWorkstationRiskIncidents(limit = 15) {
    if (!state.wsOnline) {
      state.wsRiskIncidents = [];
      state.wsRiskIncidentsLoading = false;
      return [];
    }
    const reqSeq = ++riskIncidentsReqSeq, guard = captureEnvGuard();
    state.wsRiskIncidentsLoading = true;
    try {
      const data = await callWorkstation(`/api/workstation/risk-incidents?limit=${Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)))}`);
      if (!guard.isCurrent() || reqSeq !== riskIncidentsReqSeq) return state.wsRiskIncidents;
      return (state.wsRiskIncidents = state.wsOnline && Array.isArray(data?.incidents) ? data.incidents : []);
    } catch (err) {
      console.warn("[admin] loadWorkstationRiskIncidents failed:", errMsgLocal(err));
      return state.wsRiskIncidents;
    } finally {
      if (reqSeq === riskIncidentsReqSeq) state.wsRiskIncidentsLoading = false;
    }
  }

  async function runWorkstationSelfCheckApi({ mode = "light", force = false } = {}) {
    if (!state.wsOnline) throw new Error("本机电脑助手未连接，请先启动 npm run workstation");
    const reqSeq = ++selfCheckReqSeq, guard = captureEnvGuard();
    state.selfCheckRunning = true;
    state.selfCheckError = "";
    try {
      const skipCredPush = isWorkstationProdLockedAgainstLocal();
      const report = await callWorkstation("/api/workstation/self-check", {
        mode,
        force,
        ...(!skipCredPush && state.endpointUrl ? { cloudEndpointUrl: state.endpointUrl } : {}),
        ...(!skipCredPush && state.adminToken ? { cloudAdminToken: state.adminToken } : {}),
      });
      if (!guard.isCurrent() || reqSeq !== selfCheckReqSeq) return null;
      if (report) state.selfCheckReport = report;
      return report;
    } catch (err) {
      if (!guard.isCurrent() || reqSeq !== selfCheckReqSeq) return null;
      state.selfCheckError = errMsgLocal(err);
      throw err;
    } finally {
      if (reqSeq === selfCheckReqSeq) state.selfCheckRunning = false;
    }
  }

  return {
    workstationHeaders,
    buildWorkstationWsUrl,
    setWorkstationToken,
    resetSyncState,
    refreshLoopbackWorkstationToken,
    callWorkstation,
    callWorkstationBlob,
    syncCredentialsToWorkstation,
    disconnectWorkstationWs,
    connectWorkstationWs,
    loadWorkstationRiskIncidents,
    runWorkstationSelfCheckApi,
  };
}

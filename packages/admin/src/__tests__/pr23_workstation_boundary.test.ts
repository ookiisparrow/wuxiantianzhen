import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const [coreMod, consoleMod, bridgeMod, uiMod] = await Promise.all([
  "../f3b3Core.js",
  "../console.js",
  "../controllers/workstationBridgeController.js",
  "../controllers/uiFeedback.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const {
  DEFAULT_PROD_API_URL,
  STATE,
  WS_TOKEN_STORAGE_KEY,
  buildWorkstationWsUrl,
  callWorkstation,
  connectWorkstationWs,
  loadWorkstationRiskIncidents,
  resetSensitiveAdminState,
  runWorkstationSelfCheckApi,
  syncCredentialsToWorkstation,
} = coreMod;
const { handleGlobalClick } = consoleMod;
const {
  connectWsBridge,
  handleOneClickSwitchToProd,
  handleSwitchDbMode,
  probeLoopbackWorkstationStatus,
  reconnectWsWithToast,
  stopWorkstationNow,
  triggerSelfCheck,
} = bridgeMod;
const { downloadWorkstationXlsx } = uiMod;

const ADMIN_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_LOCAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fbG9jYWwiLCJyb2xlIjoiYWRtaW4ifQ.sig_local_pr23";
const FAKE_PROD_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fcHJvZCIsInJvbGUiOiJhZG1pbiJ9.sig_prod_pr23";

const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
    clear: () => { map.clear(); },
  };
}

function installDom() {
  const els = new Map<string, any>();
  const docListeners = new Map<string, Array<(...args: any[]) => void>>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const cls = new Set<string>();
    const attrs = new Map<string, string>();
    const el: any = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      readOnly: false,
      className: "",
      open: false,
      style: {},
      tagName: "DIV",
      type: "",
      title: "",
      outerHTML: "",
      focused: false,
      dataset: {},
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
      hasAttribute(k: string) { return attrs.has(k); },
      getAttributeNames() { return [...attrs.keys()]; },
      addEventListener() {},
      classList: {
        add: (c: string) => cls.add(c),
        remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false,
      focus() { this.focused = true; },
      close() { this.open = false; },
      showModal() { this.open = true; },
      remove: () => els.delete(id),
      querySelector: () => null,
      ...extra,
    };
    els.set(id, el);
    return el;
  };
  for (const id of [
    "appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn",
    "authModal", "authModalBody", "selfCheckModal", "selfCheckModalBody",
    "safeStockModal", "safeStockBody",
  ]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    body: makeEl("body"),
    activeElement: null,
    hidden: false,
    addEventListener(type: string, fn: (...args: any[]) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
    querySelectorAll: () => [],
    contains: () => true,
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  return {
    els,
    docListeners,
    makeEl,
    appRoot: els.get("appRoot"),
    toastText: els.get("toastText"),
    restore() { (globalThis as any).document = prevDoc; },
  };
}

function clickElement({ id = "", attrs = {} }: { id?: string; attrs?: Record<string, string> }) {
  const btn = {
    id,
    disabled: false,
    closest: () => null,
    hasAttribute: (k: string) => k in attrs,
    getAttribute: (k: string) => attrs[k] ?? null,
    getAttributeNames: () => Object.keys(attrs),
  };
  return handleGlobalClick({
    target: {
      closest: (sel: string) => (sel.includes("button") ? btn : null),
    },
  });
}

function resetAdminState() {
  resetSensitiveAdminState();
  STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
  STATE.adminToken = FAKE_LOCAL_JWT;
  STATE.adminUser = "usr_admin_local";
  STATE.localDevApiUrl = "http://127.0.0.1:3880/wxtz-api";
  STATE.localDevAdminToken = FAKE_LOCAL_JWT;
  STATE.localDevIsolated = false;
  STATE.prodApiUrl = DEFAULT_PROD_API_URL;
  STATE.workstationToken = "ws_tok_pr23";
  STATE.wsOnline = true;
  STATE.wsSnapshot = {
    running: false,
    cloudEnvStage: "local",
    config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", autopilotEnabled: true, autopilotMode: "confirm_once" },
    exceptions: [],
  };
  STATE.selfCheckRunning = false;
  STATE.selfCheckReport = null;
  STATE.selfCheckError = "";
  STATE.autoSelfCheckTriggered = false;
  STATE.wsRiskIncidents = [];
  STATE.wsRiskIncidentsLoading = false;
  STATE.tab = "inbox";
  STATE.settingsSection = "auto";
  STATE.busy = false;
  STATE.mode = "confirm";
  STATE.envPopoverOpen = false;
  STATE.envSwitching = false;
  STATE.envSwitchStepText = "";
  STATE.envRecoveredBannerText = "";
}

test("PR-23 (1): HTTP/WS URLs resolve ?wsPort dynamically, unify auth & 401 token refresh across JSON and blob downloads, and preserve mixed-content/offline errors", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevCreateUrl = URL.createObjectURL;
  const prevRevokeUrl = URL.revokeObjectURL;
  const dom = installDom();
  const seen: Array<{ url: string; token: string }> = [];
  const blobs: Blob[] = [];
  try {
    resetAdminState();
    const local = makeMemoryStorage({ [WS_TOKEN_STORAGE_KEY]: "tok_custom_port" });
    (globalThis as any).localStorage = local;
    STATE.workstationToken = "tok_custom_port";
    (globalThis as any).location = {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3880",
      origin: "http://127.0.0.1:3880",
      href: "http://127.0.0.1:3880/?wsPort=41234",
      search: "?wsPort=41234",
    };

    assert.equal(buildWorkstationWsUrl(), "ws://127.0.0.1:41234?token=tok_custom_port");

    URL.createObjectURL = ((b: Blob) => { blobs.push(b); return "blob:pr23"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};

    let blobAttempts = 0;
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, token: headers["X-Workstation-Token"] ?? "" });
      if (url.endsWith("/__dev/workstation-token")) {
        return jsonResp({ ok: true, token: "tok_refreshed_3881" });
      }
      if (url.endsWith("/api/workstation/status")) {
        return jsonResp({ ok: true, data: { running: false, config: {} } });
      }
      if (url.endsWith("/api/workstation/xlsx/custom-report")) {
        blobAttempts++;
        if (blobAttempts === 1) {
          return jsonResp({ ok: false, code: "UNAUTHORIZED", message: "token expired" }, false, 401);
        }
        return {
          ok: true,
          status: 200,
          blob: async () => new Blob(["xlsx-bytes"]),
          text: async () => "",
        } as Response;
      }
      throw new TypeError("Failed to fetch");
    }) as typeof fetch;

    await callWorkstation("/api/workstation/status");
    assert.equal(seen[0]?.url, "http://127.0.0.1:41234/api/workstation/status");
    assert.equal(seen[0]?.token, "tok_custom_port");

    (globalThis as any).location = {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3880",
      origin: "http://127.0.0.1:3880",
      href: "http://127.0.0.1:3880/",
      search: "",
    };
    STATE.workstationToken = "stale_3881_tok";
    seen.length = 0;
    await downloadWorkstationXlsx("/api/workstation/xlsx/custom-report", { kind: "demo" }, "demo.xlsx", "导出失败", "导出成功");
    assert.equal(blobAttempts, 2);
    assert.equal(seen[0]?.url, "http://127.0.0.1:3881/api/workstation/xlsx/custom-report");
    assert.equal(seen[0]?.token, "stale_3881_tok");
    assert.equal(seen[1]?.url, "/__dev/workstation-token");
    assert.equal(seen[2]?.url, "http://127.0.0.1:3881/api/workstation/xlsx/custom-report");
    assert.equal(seen[2]?.token, "tok_refreshed_3881");
    assert.equal(blobs.length, 1);

    await assert.rejects(
      () => callWorkstation("/api/workstation/unreachable"),
      /本机电脑助手未启动（请在终端运行 npm run workstation）/,
    );

    const prevWs = (globalThis as any).WebSocket;
    try {
      (globalThis as any).location = {
        protocol: "https:",
        hostname: "wxtz.tcloudbaseapp.com",
        origin: "https://wxtz.tcloudbaseapp.com",
        search: "",
      };
      STATE.wsOnline = false;
      (globalThis as any).WebSocket = class BlockedWs {
        constructor() { throw new Error("SecurityError: insecure ws"); }
      };
      reconnectWsWithToast();
      assert.match(dom.toastText.textContent, /ws:\/\/127\.0\.0\.1:3881.*http:\/\/127\.0\.0\.1:3880/);
    } finally {
      (globalThis as any).WebSocket = prevWs;
    }
  } finally {
    globalThis.fetch = prevFetch;
    URL.createObjectURL = prevCreateUrl;
    URL.revokeObjectURL = prevRevokeUrl;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage; else (globalThis as any).localStorage = prevLocalStorage;
    dom.restore();
    resetAdminState();
  }
});

test("PR-23 (2): Stale workstation HTTP responses (self-check, risk-incidents, status probe, config) never overwrite a newer environment", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const dom = installDom();
  const selfCheckGate = deferred<Response>();
  const incidentsGate = deferred<Response>();
  const probeGate = deferred<Response>();
  const configGate = deferred<Response>();
  try {
    resetAdminState();
    (globalThis as any).location = {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3880",
      origin: "http://127.0.0.1:3880",
      href: "http://127.0.0.1:3880/",
      search: "",
    };

    globalThis.fetch = (async (u: any) => {
      const url = String(u);
      if (url.endsWith("/api/workstation/self-check")) return selfCheckGate.promise;
      if (url.includes("/api/workstation/risk-incidents")) return incidentsGate.promise;
      if (url.endsWith("/api/workstation/status")) return probeGate.promise;
      if (url.endsWith("/api/workstation/config")) return configGate.promise;
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const pSelf = triggerSelfCheck("full", true);
    const pInc = loadWorkstationRiskIncidents(10);
    const pProbe = probeLoopbackWorkstationStatus(2000, { markOnline: true });
    const pCfg = clickElement({ attrs: { "data-ws-bool": "autoReconcileDaily", "aria-checked": "false" } });

    STATE.authEpoch++;
    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = FAKE_PROD_JWT;
    const prodSnap = {
      running: false,
      cloudEnvStage: "prod" as const,
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, autopilotMode: "full_auto", prodEndpointLocked: true },
      exceptions: [],
    };
    const prodReport = { status: "green", summaryText: "正式环境绿灯", items: [] };
    STATE.wsSnapshot = prodSnap;
    STATE.selfCheckReport = prodReport;
    STATE.selfCheckError = "";
    STATE.wsRiskIncidents = [{ incidentId: "inc_prod_fresh" }];
    STATE.mode = "full";
    dom.toastText.textContent = "已切回线上正式";

    selfCheckGate.resolve(jsonResp({ ok: true, data: { status: "red", summaryText: "旧本地报错", items: [] } }));
    incidentsGate.resolve(jsonResp({ ok: true, data: { incidents: [{ incidentId: "inc_local_stale" }] } }));
    probeGate.resolve(jsonResp({
      ok: true,
      data: {
        running: false,
        cloudEnvStage: "local",
        config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", autopilotMode: "assist_fill" },
        lastSelfCheck: { status: "yellow", summaryText: "旧探针报告" },
      },
    }));
    configGate.resolve(jsonResp({
      ok: true,
      data: {
        running: false,
        cloudEnvStage: "local",
        config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", autoReconcileDaily: true },
      },
    }));

    await Promise.all([pSelf, pInc, pProbe, pCfg]);

    assert.equal(STATE.wsSnapshot?.cloudEnvStage, "prod");
    assert.equal(STATE.selfCheckReport?.summaryText, "正式环境绿灯");
    assert.equal(STATE.selfCheckError, "");
    assert.equal(STATE.selfCheckRunning, false);
    assert.deepEqual(STATE.wsRiskIncidents, [{ incidentId: "inc_prod_fresh" }]);
    assert.equal(STATE.wsRiskIncidentsLoading, false);
    assert.equal(STATE.mode, "full");
    assert.equal(dom.toastText.textContent, "已切回线上正式");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    dom.restore();
    resetAdminState();
  }
});

test("PR-23 (3): Duplicate clicks and concurrent identical writes trigger only a single workstation write request", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const dom = installDom();
  try {
    resetAdminState();
    (globalThis as any).location = {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3880",
      origin: "http://127.0.0.1:3880",
      href: "http://127.0.0.1:3880/",
      search: "",
    };

    const stopGate = deferred<Response>();
    let stopCount = 0;
    STATE.busy = true;
    globalThis.fetch = (async (u: any) => {
      if (String(u).endsWith("/api/workstation/stop")) {
        stopCount++;
        return stopGate.promise;
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const s1 = stopWorkstationNow();
    const s2 = stopWorkstationNow();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stopCount, 1, "Emergency stop must still fire while STATE.busy is true and double-click must trigger only one POST /api/workstation/stop");
    stopGate.resolve(jsonResp({ ok: true, data: { running: false, config: { autopilotEnabled: false } } }));
    await Promise.all([s1, s2]);
    STATE.busy = false;

    const restartGate = deferred<Response>();
    let restartCount = 0;
    let switchCount = 0;
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    globalThis.fetch = (async (u: any) => {
      const url = String(u);
      if (url.endsWith("/api/workstation/status")) {
        if (restartCount === 0) throw new TypeError("Failed to fetch");
        return jsonResp({
          ok: true,
          data: {
            running: false,
            cloudEnvStage: "local",
            config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
          },
        });
      }
      if (url.endsWith("/__dev/restart-workstation")) {
        restartCount++;
        return restartGate.promise;
      }
      if (url.endsWith("/__dev/workstation-token")) return jsonResp({ ok: true, token: "ws_tok_pr23" });
      if (url.endsWith("/api/workstation/switch-env")) {
        switchCount++;
        return jsonResp({
          ok: true,
          data: {
            target: "prod",
            cloudEndpointUrl: DEFAULT_PROD_API_URL,
            cloudAdminToken: FAKE_PROD_JWT,
            snapshot: { running: false, cloudEnvStage: "prod", config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true } },
          },
        });
      }
      return jsonResp({ ok: true, data: { envStage: "prod" } });
    }) as typeof fetch;

    const sw1 = handleOneClickSwitchToProd();
    const sw2 = handleOneClickSwitchToProd();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(restartCount, 1, "Double-clicking switch-to-prod while offline must trigger only one daemon restart");
    restartGate.resolve(jsonResp({ ok: true }));
    await Promise.all([sw1, sw2]);
    assert.equal(switchCount, 1, "Double-clicking switch-to-prod must trigger only one /api/workstation/switch-env");

    resetAdminState();
    const cfgGate = deferred<Response>();
    let cfgCalls = 0;
    globalThis.fetch = (async (u: any) => {
      if (String(u).endsWith("/api/workstation/config")) {
        cfgCalls++;
        return cfgGate.promise;
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const c1 = syncCredentialsToWorkstation(true);
    const c2 = syncCredentialsToWorkstation(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(cfgCalls, 1, "Concurrent identical POST writes through callWorkstation must coalesce to 1 request");
    cfgGate.resolve(jsonResp({ ok: true, data: { running: false, config: {} } }));
    await Promise.all([c1, c2]);

    const c3 = await callWorkstation("/api/workstation/config", { autopilotMode: "full_auto" });
    assert.ok(c3);
    assert.equal(cfgCalls, 2, "Subsequent write after first finishes must execute normally");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    dom.restore();
    resetAdminState();
  }
});

test("PR-23 (4): Reconnecting WebSocket cancels pending timers, ignores stale sockets, and never duplicates update notifications or visibility listeners", async () => {
  const prevWs = (globalThis as any).WebSocket;
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const dom = installDom();
  const sockets: FakeWs[] = [];
  const scheduled = new Map<number, () => void>();
  let nextTimerId = 1;

  class FakeWs {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    url: string;
    listeners = new Map<string, Array<(ev?: any) => void>>();
    constructor(url: string) {
      this.url = String(url);
      sockets.push(this);
    }
    addEventListener(type: string, fn: (ev?: any) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, ev?: any) {
      if (type === "open") this.readyState = 1;
      if (type === "close") this.readyState = 3;
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    close() { this.readyState = 3; }
  }

  try {
    resetAdminState();
    (globalThis as any).location = {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3880",
      origin: "http://127.0.0.1:3880",
      href: "http://127.0.0.1:3880/",
      search: "",
    };
    (globalThis as any).WebSocket = FakeWs;
    globalThis.fetch = (async () => jsonResp({ ok: true, data: { running: false, config: {} } })) as typeof fetch;
    (globalThis as any).setTimeout = ((fn: () => void, ms?: number) => {
      if (typeof ms === "number" && ms >= 3000) {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return prevSetTimeout(fn, ms);
    }) as typeof setTimeout;
    (globalThis as any).clearTimeout = ((id: any) => {
      if (typeof id === "number" && scheduled.has(id)) {
        scheduled.delete(id);
        return;
      }
      prevClearTimeout(id);
    }) as typeof clearTimeout;

    let updateCalls = 0;
    const onUpdate = () => { updateCalls++; };

    connectWorkstationWs(onUpdate, { forceReconnect: true });
    assert.equal(sockets.length, 1);
    sockets[0]!.emit("open");
    assert.equal(updateCalls, 1);

    sockets[0]!.emit("close");
    assert.equal(scheduled.size, 1, "Close should schedule exactly one reconnect timer");

    connectWorkstationWs(onUpdate);
    assert.equal(scheduled.size, 0, "Manual reconnect must cancel pending backoff timer");
    assert.equal(sockets.length, 2);

    sockets[0]!.emit("message", {
      data: JSON.stringify({ type: "workstation_state", data: { running: true, cloudEnvStage: "local", config: {} } }),
    });
    assert.equal(updateCalls, 2, "Stale closed socket message must not invoke onUpdate");

    sockets[1]!.emit("open");
    updateCalls = 0;
    connectWorkstationWs(onUpdate, { forceReconnect: true });
    connectWorkstationWs(onUpdate, { forceReconnect: true });
    assert.equal(sockets.length, 4);
    sockets[3]!.emit("open");
    updateCalls = 0;

    sockets[3]!.emit("message", {
      data: JSON.stringify({
        type: "workstation_state",
        data: { running: false, cloudEnvStage: "local", config: { autopilotMode: "full_auto" }, exceptions: [] },
      }),
    });
    assert.equal(updateCalls, 1, "After multiple reconnects, one WS frame must fire subscriber exactly once");

    STATE.envSwitching = true;
    STATE.wsSnapshot = { running: false, cloudEnvStage: "prod", config: { cloudEndpointUrl: DEFAULT_PROD_API_URL } };
    sockets[3]!.emit("message", {
      data: JSON.stringify({
        type: "workstation_state",
        data: { running: false, cloudEnvStage: "local", config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" } },
      }),
    });
    assert.equal(STATE.wsSnapshot.cloudEnvStage, "prod", "WS state frame arriving mid-envSwitching must not overwrite snapshot");
    STATE.envSwitching = false;

    const visCount = (dom.docListeners.get("visibilitychange") ?? []).length;
    assert.ok(visCount <= 1, `visibilitychange listener must be registered at most once, got ${visCount}`);
  } finally {
    connectWorkstationWs(() => {}, { forceReconnect: true });
    sockets.forEach((s) => s.close());
    (globalThis as any).setTimeout = prevSetTimeout;
    (globalThis as any).clearTimeout = prevClearTimeout;
    (globalThis as any).WebSocket = prevWs;
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    dom.restore();
    resetAdminState();
  }
});

test("PR-23 (5): Architecture guard — console.js, uiFeedback.js, csvImportController.js, and inboxAndSettingsController.js never call fetch(WORKSTATION_HTTP) or callWorkstation directly", () => {
  const consumerFiles = [
    "console.js",
    "controllers/uiFeedback.js",
    "controllers/csvImportController.js",
    "controllers/inboxAndSettingsController.js",
  ];
  for (const rel of consumerFiles) {
    const src = fs.readFileSync(path.join(ADMIN_SRC_DIR, rel), "utf8");
    assert.doesNotMatch(src, /\bWORKSTATION_HTTP\b/, `${rel} must not reference WORKSTATION_HTTP directly`);
    assert.doesNotMatch(src, /\bcallWorkstation\s*\(/, `${rel} must route workstation requests through workstationBridgeController.js`);
    assert.doesNotMatch(src, /\bnew\s+WebSocket\s*\(/, `${rel} must not construct WebSocket directly`);
  }
  assert.equal(typeof connectWsBridge, "function");
  assert.equal(typeof handleSwitchDbMode, "function");
});

test("PR-23 (6): Stale switch-env never resurrects after logout, mode double-click wakes once, and controller actions (driver/stock/address/token) route cleanly", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const prevWs = (globalThis as any).WebSocket;
  const prevLocalStorage = (globalThis as any).localStorage;
  const dom = installDom();
  const wsCalls: Array<{ path: string; body: any }> = [];
  const openedWsUrls: string[] = [];
  class TrackingWs {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    constructor(url: string) { openedWsUrls.push(String(url)); }
    addEventListener() {}
    close() { this.readyState = 3; }
  }
  try {
    resetAdminState();
    (globalThis as any).localStorage = makeMemoryStorage();
    (globalThis as any).WebSocket = TrackingWs;
    (globalThis as any).location = {
      protocol: "http:",
      hostname: "127.0.0.1",
      port: "3880",
      origin: "http://127.0.0.1:3880",
      href: "http://127.0.0.1:3880/?wsPort=41555",
      search: "?wsPort=41555",
    };

    const swGate = deferred<Response>();
    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = FAKE_PROD_JWT;
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: false },
    };
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.includes("/api/workstation/switch-env")) return swGate.promise;
      if (url.includes("/api/workstation/")) {
        wsCalls.push({ path: new URL(url).pathname, body });
        return jsonResp({ ok: true, data: { safeToDelete: true, locks: [], readyForSmsInput: true } });
      }
      return jsonResp({ ok: true, data: { snapshot: { doudian: { driver: "doudian_openapi" } } } });
    }) as typeof fetch;

    const swPromise = handleSwitchDbMode("local");
    await new Promise((r) => setTimeout(r, 10));
    await bridgeMod.performAdminLogout();
    swGate.resolve(jsonResp({
      ok: true,
      data: {
        target: "local",
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        snapshot: { running: false, cloudEnvStage: "local", config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" } },
      },
    }));
    await swPromise;
    assert.equal(STATE.adminToken, "", "Stale switch-env response must not resurrect session after logout");
    assert.equal(STATE.wsSnapshot?.cloudEnvStage, "prod", "Stale switch-env response must not overwrite wsSnapshot after logout");

    resetAdminState();
    let restartCount = 0;
    let configCount = 0;
    const restartGate = deferred<Response>();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.endsWith("/api/workstation/status")) {
        if (restartCount === 0) throw new TypeError("Failed to fetch");
        return jsonResp({ ok: true, data: { running: false, cloudEnvStage: "local", config: { autopilotMode: "confirm_once" } } });
      }
      if (url.endsWith("/__dev/restart-workstation")) {
        restartCount++;
        return restartGate.promise;
      }
      if (url.includes("/__dev/workstation-token")) return jsonResp({ ok: true, token: "tok_41555" });
      if (url.endsWith("/api/workstation/config")) {
        configCount++;
        wsCalls.push({ path: "/api/workstation/config", body });
        return jsonResp({ ok: true, data: { running: false, cloudEnvStage: "local", config: { ...body } } });
      }
      if (url.includes("/api/workstation/")) {
        wsCalls.push({ path: new URL(url).pathname, body });
        return jsonResp({ ok: true, data: { safeToDelete: true, locks: [], readyForSmsInput: true } });
      }
      return jsonResp({ ok: true, data: { snapshot: { doudian: { driver: "doudian_openapi" } } } });
    }) as typeof fetch;

    const m1 = clickElement({ attrs: { "data-mode": "full" } });
    const m2 = clickElement({ attrs: { "data-mode": "full" } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(restartCount, 1, "Double-clicking mode switch while offline must trigger only one restart");
    restartGate.resolve(jsonResp({ ok: true }));
    await Promise.all([m1, m2]);
    assert.equal(configCount, 1, "Double-clicking mode switch must write workstation config only once");

    wsCalls.length = 0;
    openedWsUrls.length = 0;
    STATE.wsOnline = true;
    await clickElement({ attrs: { "data-driver": "doudian_openapi" } });
    assert.equal(wsCalls.some((c) => c.path === "/api/workstation/config" && c.body?.channelDriver === "doudian_openapi"), true);

    STATE.studioAssets = { patterns: [], products: [], yarns: [], styles: [{ _id: "TZ-SASA-01", status: "active" }] };
    dom.makeEl("inpSsHorizon", { value: "5" });
    dom.makeEl("inpSsWeight", { value: "70" });
    await clickElement({ id: "btnSsPush" });
    assert.equal(wsCalls.some((c) => c.path === "/api/workstation/sync-stock" && c.body?.horizonDays === 5), true);

    STATE.weavers = [{ userId: "usr_w_1", weaverNo: "ZJ1001", doudianAddressAlias: "D1-ZJ1001" }];
    await clickElement({ attrs: { "data-preflight-del": "usr_w_1:ZJ1001" } });
    assert.equal(wsCalls.some((c) => c.path === "/api/workstation/address-sync" && c.body?.kind === "verify_delete_3locks"), true);

    dom.makeEl("inpWorkstationToken", { value: "new_tok_41555" });
    await clickElement({ id: "btnSaveWorkstationToken" });
    assert.equal(STATE.workstationToken, "new_tok_41555");
    assert.equal(openedWsUrls.at(-1), "ws://127.0.0.1:41555?token=new_tok_41555");
  } finally {
    connectWorkstationWs(() => {}, { forceReconnect: true });
    globalThis.fetch = prevFetch;
    if (prevWs === undefined) delete (globalThis as any).WebSocket; else (globalThis as any).WebSocket = prevWs;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage; else (globalThis as any).localStorage = prevLocalStorage;
    dom.restore();
    resetAdminState();
  }
});

test("BP14-C6: connectWorkstationWs ignores malformed WebSocket payloads and prototype mode keys", () => {
  const prevWs = (globalThis as any).WebSocket;
  const prevLoc = (globalThis as any).location;
  const prevFetch = globalThis.fetch;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const scheduled = new Map<number, () => void>();
  let nextTimerId = 1;
  const sockets: Array<{ readyState: number; emit: (t: string, e?: unknown) => void; close: () => void }> = [];
  class FakeWs {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 1;
    listeners = new Map<string, Array<(e?: unknown) => void>>();
    constructor() { sockets.push(this); }
    addEventListener(type: string, fn: (e?: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    emit(type: string, ev?: unknown) { for (const fn of this.listeners.get(type) ?? []) fn(ev); }
    close() { this.readyState = 3; }
  }
  try {
    resetSensitiveAdminState();
    STATE.envSwitching = false;
    STATE.mode = "assist";
    STATE.wsSnapshot = null;
    STATE.selfCheckReport = null;
    (globalThis as any).location = { hostname: "127.0.0.1", protocol: "http:", origin: "http://127.0.0.1:3880", href: "http://127.0.0.1:3880/", search: "" };
    (globalThis as any).WebSocket = FakeWs;
    globalThis.fetch = (async () => jsonResp({ ok: true, data: {} })) as typeof fetch;
    (globalThis as any).setTimeout = ((fn: () => void, ms?: number) => {
      if (typeof ms === "number" && ms >= 3000) {
        const id = nextTimerId++;
        scheduled.set(id, fn);
        return id as unknown as ReturnType<typeof setTimeout>;
      }
      return prevSetTimeout(fn, ms);
    }) as typeof setTimeout;
    (globalThis as any).clearTimeout = ((id: any) => {
      if (typeof id === "number" && scheduled.has(id)) { scheduled.delete(id); return; }
      prevClearTimeout(id);
    }) as typeof clearTimeout;

    let updates = 0;
    connectWorkstationWs(() => { updates++; }, { forceReconnect: true });
    const ws = sockets[0]!;
    ws.emit("open");
    updates = 0;

    for (const raw of [
      null,
      123,
      { binary: true },
      "",
      "null",
      "[]",
      JSON.stringify({ type: "workstation_state", data: null }),
      JSON.stringify({ type: "workstation_state", data: "oops" }),
      JSON.stringify({ type: "workstation_state", data: [] }),
    ]) {
      ws.emit("message", { data: raw });
    }
    assert.equal(updates, 0);
    assert.equal(STATE.wsSnapshot, null);

    ws.emit("message", {
      data: JSON.stringify({
        type: "workstation_state",
        data: { running: true, lastSelfCheck: "not-an-object", config: { autopilotMode: "toString" } },
      }),
    });
    assert.equal(updates, 1);
    assert.equal(STATE.wsSnapshot?.running, true);
    assert.equal(STATE.selfCheckReport, null);
    assert.equal(STATE.mode, "assist");

    ws.emit("message", {
      data: JSON.stringify({
        type: "workstation_state",
        data: { running: false, lastSelfCheck: { ok: true }, config: { autopilotMode: "confirm_once" } },
      }),
    });
    assert.equal(updates, 2);
    assert.deepEqual(STATE.selfCheckReport, { ok: true });
    assert.equal(STATE.mode, "confirm");
  } finally {
    connectWorkstationWs(() => {}, { forceReconnect: true });
    globalThis.fetch = prevFetch;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    if (prevWs === undefined) delete (globalThis as any).WebSocket; else (globalThis as any).WebSocket = prevWs;
    if (prevLoc === undefined) delete (globalThis as any).location; else (globalThis as any).location = prevLoc;
    resetSensitiveAdminState();
  }
});


import assert from "node:assert/strict";
import test from "node:test";

const [coreMod, viewsMod, consoleMod, bridgeMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
  "../console.js",
  "../controllers/workstationBridgeController.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const {
  DB_MODE_STORAGE_KEY,
  DEFAULT_PROD_API_URL,
  STATE,
  bootstrapEndpoint,
  computeDualEnvState,
  resetSensitiveAdminState,
  runWorkstationSelfCheckApi,
  syncCredentialsToWorkstation,
} = coreMod;
const { renderAll, renderAuthModalBody } = viewsMod;
const { handleGlobalClick, handleGlobalKeydown } = consoleMod;
const { handleWorkstationWsUpdate, resetWsUpdateTracking } = bridgeMod;

const FAKE_LOCAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fbG9jYWwiLCJyb2xlIjoiYWRtaW4ifQ.sig_local_123";
const FAKE_PROD_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fcHJvZCIsInJvbGUiOiJhZG1pbiJ9.sig_prod_456";

const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

function installDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const cls = new Set<string>();
    const attrs = new Map<string, string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", checked: false, hidden: false,
      disabled: false, readOnly: false, className: "", open: false, style: {},
      tagName: "DIV", type: "", title: "", outerHTML: "", focused: false,
      setAttribute(k: string, v: string) { attrs.set(k, String(v)); },
      getAttribute(k: string) { return attrs.get(k) ?? null; },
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
  for (const id of ["appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn", "authModal", "authModalBody"]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    body: makeEl("body"), activeElement: null, hidden: false,
    addEventListener: () => {}, querySelectorAll: () => [],
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  return {
    els,
    makeEl,
    appRoot: els.get("appRoot"),
    toastText: els.get("toastText"),
    authModal: els.get("authModal"),
    authModalBody: els.get("authModalBody"),
    restore() { (globalThis as any).document = prevDoc; },
  };
}

function clickElement({
  id = "",
  attrs = {},
  inEnvWrap = false,
}: {
  id?: string;
  attrs?: Record<string, string>;
  inEnvWrap?: boolean;
}) {
  const btn = {
    id,
    closest: (sel: string) => (inEnvWrap && sel.includes("#envCapsuleWrap") ? { id: "envCapsuleWrap" } : null),
    hasAttribute: (k: string) => k in attrs,
    getAttribute: (k: string) => attrs[k] ?? null,
    getAttributeNames: () => Object.keys(attrs),
  };
  return handleGlobalClick({
    target: {
      closest: (sel: string) => {
        if (inEnvWrap && sel.includes("#envCapsuleWrap")) return { id: "envCapsuleWrap" };
        if (sel.includes("button")) return btn;
        return null;
      },
    },
  });
}

function resetEnvTestState() {
  resetSensitiveAdminState();
  STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
  STATE.adminToken = "";
  STATE.localDevApiUrl = "http://127.0.0.1:3880/wxtz-api";
  STATE.localDevAdminToken = FAKE_LOCAL_JWT;
  STATE.prodApiUrl = DEFAULT_PROD_API_URL;
  STATE.workstationToken = "ws_tok_valid_test";
  STATE.wsOnline = false;
  STATE.wsSnapshot = null;
  STATE.health = null;
  STATE.tab = "inbox";
  STATE.envPopoverOpen = false;
  STATE.envSwitching = false;
  STATE.envSwitchStepText = "";
  STATE.envRecoveredBannerText = "";
  STATE.authIssue30dDevice = true;
  STATE.authInlineError = "";
  STATE.pendingProdSwitchAfterLogin = false;
}

test("computeDualEnvState() distinguishes dual-end states and workstation runtimeMode (dev_sim / test_shop / prod)", () => {
  const prevLoc = (globalThis as any).location;
  try {
    resetEnvTestState();

    (globalThis as any).location = {
      protocol: "https:",
      hostname: "cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com",
      origin: "https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com",
    };
    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      cloudEnvStage: "local",
      config: { cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api", prodEndpointLocked: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: false, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
    };
    STATE.health = { checks: { workstationHeartbeat: { status: "red", metrics: { ageMin: 142.4 } } } };
    const splitFromHttps = computeDualEnvState();
    assert.equal(splitFromHttps.kind, "split_ws_on_local");
    assert.equal(splitFromHttps.webMode, "prod");
    assert.equal(splitFromHttps.wsEndpointShort, ":50080");
    assert.equal(splitFromHttps.hasProdRefresh, true);
    assert.equal(splitFromHttps.heartbeatAgeMin, 142);

    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880" };
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    const splitFromLocal = computeDualEnvState();
    assert.equal(splitFromLocal.kind, "split_ws_on_local");
    assert.equal(splitFromLocal.webMode, "local");
    assert.equal(splitFromLocal.wsEndpointShort, ":50080");

    STATE.wsSnapshot = {
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
    };
    const webLocalWsProd = computeDualEnvState();
    assert.equal(webLocalWsProd.kind, "split_web_local_ws_prod");
    assert.equal(webLocalWsProd.prodLocked, true);

    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    const stale = computeDualEnvState();
    assert.equal(stale.kind, "prod_heartbeat_stale");
    assert.equal(stale.heartbeatStale, true);
    assert.equal(stale.heartbeatAgeMin, 142);

    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true },
    };
    STATE.health = { checks: { workstationHeartbeat: { status: "green", metrics: { ageMin: 1 } } } };
    const synced = computeDualEnvState();
    assert.equal(synced.kind, "prod_synced");

    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.wsSnapshot = {
      cloudEnvStage: "local",
      runtimeMode: "dev_sim",
      activeShopProfile: { logicalShopId: "D1", role: "sim", label: "D1（本地仿真）" },
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", prodEndpointLocked: true },
    };
    const localDrill = computeDualEnvState();
    assert.equal(localDrill.kind, "local_drill");
    assert.equal(localDrill.runtimeMode, "dev_sim");

    STATE.wsSnapshot = {
      cloudEnvStage: "local",
      runtimeMode: "test_shop",
      activeShopProfile: { logicalShopId: "FLEVER", role: "test_shop", label: "flever 备店" },
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", prodEndpointLocked: true },
    };
    const testShopDrill = computeDualEnvState();
    assert.equal(testShopDrill.kind, "local_drill");
    assert.equal(testShopDrill.runtimeMode, "test_shop");
    assert.equal(testShopDrill.activeShopLabel, "flever 备店");
  } finally {
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    resetEnvTestState();
  }
});

test("Anti-hijack guard blocks silent credential push and strips self-check creds when workstation is locked on prod while browser is on local", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const calls: Array<{ path: string; body: any }> = [];
  try {
    resetEnvTestState();
    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880" };
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_LOCAL_JWT;
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true },
    };

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const path = new URL(String(u)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body });
      return jsonResp({ ok: true, data: { status: "green", summaryText: "ok", items: [] } });
    }) as typeof fetch;

    const pushedLocked = await syncCredentialsToWorkstation(true);
    assert.equal(pushedLocked, false);
    assert.equal(calls.length, 0);

    await runWorkstationSelfCheckApi({ mode: "light", force: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, "/api/workstation/self-check");
    assert.equal("cloudEndpointUrl" in calls[0]!.body, false);
    assert.equal("cloudAdminToken" in calls[0]!.body, false);

    STATE.wsSnapshot.config.prodEndpointLocked = false;
    const pushedUnlocked = await syncCredentialsToWorkstation(true);
    assert.equal(pushedUnlocked, true);
    assert.equal(calls[1]!.path, "/api/workstation/config");
    assert.equal(calls[1]!.body.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    resetEnvTestState();
  }
});

test("Clicking #btnOneClickSwitchProd switches atomically via /api/workstation/switch-env, hydrates web state, and renders green recovery banner", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const dom = installDom();
  const wsCalls: Array<{ path: string; body: any }> = [];
  try {
    resetEnvTestState();
    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880" };
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_LOCAL_JWT;
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      cloudEnvStage: "local",
      config: { cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api", prodEndpointLocked: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: false, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
      exceptions: [{ id: "exc_dead_port", kind: "system_error", title: "fetch failed" }],
    };

    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="envRescueBanner" class="env-rescue-banner is-err"/);
    assert.match(dom.appRoot.innerHTML, /id="btnOneClickSwitchProd"/);
    assert.match(dom.appRoot.innerHTML, /脑裂异常 · 助手卡在 :50080/);

    const prodSnapshot = {
      running: false,
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true, hasDeviceRefreshToken: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
      exceptions: [],
    };

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("/api/workstation/")) {
        const path = new URL(url).pathname;
        wsCalls.push({ path, body });
        if (path === "/api/workstation/switch-env") {
          return jsonResp({
            ok: true,
            data: {
              target: "prod",
              cloudEndpointUrl: DEFAULT_PROD_API_URL,
              cloudAdminToken: FAKE_PROD_JWT,
              purged: { clearedExceptionsCount: 2, resetDailySlots: true },
              heartbeatOk: true,
              selfCheck: { status: "green", summaryText: "L1–L3 全部绿灯", items: [] },
              steps: [],
              snapshot: prodSnapshot,
            },
          });
        }
        return jsonResp({ ok: true, data: prodSnapshot });
      }
      if (url.endsWith("/__dev/workstation-token")) return jsonResp({ token: "ws_tok_valid_test" });
      return jsonResp({
        ok: true,
        data: { envStage: "prod", status: "green", checks: { workstationHeartbeat: { status: "green", metrics: { ageMin: 0 } } } },
      });
    }) as typeof fetch;

    await clickElement({ id: "btnOneClickSwitchProd", attrs: { "data-one-click-prod": "" } });

    assert.equal(wsCalls.length, 1);
    assert.equal(wsCalls[0]!.path, "/api/workstation/switch-env");
    assert.equal(wsCalls[0]!.body.target, "prod");
    assert.equal(wsCalls[0]!.body.cloudEndpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(wsCalls[0]!.body.lockProdEndpoint, true);
    assert.equal(wsCalls[0]!.body.runSelfCheck, true);

    assert.equal(STATE.endpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(STATE.adminToken, FAKE_PROD_JWT);
    assert.equal(STATE.wsSnapshot.cloudEnvStage, "prod");
    assert.equal(computeDualEnvState().kind, "prod_synced");
    assert.match(dom.appRoot.innerHTML, /id="envRescueBanner" class="env-rescue-banner is-ok"/);
    assert.match(dom.appRoot.innerHTML, /已清扫 2 条测试残留报错/);
    assert.match(dom.appRoot.innerHTML, /线上正式 · 助手同步/);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    dom.restore();
    resetEnvTestState();
  }
});

test("401 PROD_AUTH_REQUIRED opens #authModal, validates passcode length inline, and completes switch-env after login", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const dom = installDom();
  const wsCalls: Array<{ path: string; body: any }> = [];
  const cloudActions: Array<{ action: string; payload: any }> = [];
  let switchCalls = 0;

  try {
    resetEnvTestState();
    (globalThis as any).location = {
      protocol: "https:",
      hostname: "cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com",
      origin: "https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com",
    };
    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = "";
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      cloudEnvStage: "local",
      config: { cloudEndpointUrl: "http://127.0.0.1:50080/wxtz-api", prodEndpointLocked: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: false, hasProdDeviceRefreshToken: false, prodEndpointLocked: true },
    };

    const prodSnapshotAfterLogin = {
      running: false,
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true, hasDeviceRefreshToken: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
      exceptions: [],
    };

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("/api/workstation/")) {
        const path = new URL(url).pathname;
        wsCalls.push({ path, body });
        if (path === "/api/workstation/switch-env") {
          switchCalls++;
          if (switchCalls === 1) {
            return jsonResp({ ok: false, code: "PROD_AUTH_REQUIRED", message: "正式凭证已过期，请重新输入运营口令" }, false, 401);
          }
          return jsonResp({
            ok: true,
            data: {
              target: "prod",
              cloudEndpointUrl: DEFAULT_PROD_API_URL,
              cloudAdminToken: FAKE_PROD_JWT,
              purged: { clearedExceptionsCount: 1, resetDailySlots: false },
              heartbeatOk: true,
              selfCheck: { status: "green", summaryText: "体检通过", items: [] },
              steps: [],
              snapshot: prodSnapshotAfterLogin,
            },
          });
        }
        return jsonResp({ ok: true, data: prodSnapshotAfterLogin });
      }
      cloudActions.push({ action: body.action, payload: body.payload });
      if (body.action === "admin.login") {
        return jsonResp({
          ok: true,
          data: { token: FAKE_PROD_JWT, deviceId: "dev_prod_30d", refreshToken: "rt_prod_30d_secret" },
        });
      }
      return jsonResp({ ok: true, data: { envStage: "prod", status: "green", checks: {} } });
    }) as typeof fetch;

    await clickElement({ id: "btnOneClickSwitchProd", attrs: { "data-one-click-prod": "" } });

    assert.equal(STATE.workstationToken, "ws_tok_valid_test");
    assert.equal(STATE.pendingProdSwitchAfterLogin, true);
    assert.equal(dom.authModal.open, true);
    assert.match(dom.authModalBody.innerHTML, /id="chkAuthPersist30d"/);

    const inpPass = dom.makeEl("inpAuthPasscode", { value: "short" });
    dom.makeEl("inpAuthEndpoint", { value: DEFAULT_PROD_API_URL });
    dom.makeEl("chkAuthPersist30d", { checked: true });
    await clickElement({ id: "btnAdminLoginSubmit" });
    assert.equal(cloudActions.length, 0);
    assert.match(STATE.authInlineError, /8 位/);
    assert.match(dom.authModalBody.innerHTML, /id="authInlineError"/);
    assert.equal(inpPass.focused, true);

    inpPass.value = "ProdPasscode#2026";
    await clickElement({ id: "btnAdminLoginSubmit" });

    assert.equal(cloudActions[0]!.action, "admin.login");
    assert.equal(cloudActions[0]!.payload.persistDevice, true);
    assert.equal(wsCalls.length, 2);
    assert.equal(wsCalls[1]!.path, "/api/workstation/switch-env");
    assert.equal(wsCalls[1]!.body.deviceId, "dev_prod_30d");
    assert.equal(wsCalls[1]!.body.deviceRefreshToken, "rt_prod_30d_secret");
    assert.equal(wsCalls[1]!.body.lockProdEndpoint, true);
    assert.equal(dom.authModal.open, false);
    assert.equal(STATE.pendingProdSwitchAfterLogin, false);
    assert.equal(STATE.wsSnapshot.cloudEnvStage, "prod");
    assert.match(dom.appRoot.innerHTML, /env-rescue-banner is-ok/);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    dom.restore();
    resetEnvTestState();
  }
});

test("Clicking #btnEnvCapsule toggles #envCapsulePopover, Escape closes it, and toggling #swProdEndpointLock sends prodEndpointLocked to /api/workstation/config", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const dom = installDom();
  const wsCalls: Array<{ path: string; body: any }> = [];

  try {
    resetEnvTestState();
    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880" };
    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = FAKE_PROD_JWT;
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
    };

    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="envCapsulePopover"[^>]*hidden/);

    await clickElement({ id: "btnEnvCapsule", attrs: { "data-toggle-env-popover": "" }, inEnvWrap: true });
    assert.equal(STATE.envPopoverOpen, true);
    assert.doesNotMatch(dom.appRoot.innerHTML, /id="envCapsulePopover"[^>]*hidden/);
    assert.match(dom.appRoot.innerHTML, /aria-checked="true"\s+id="swProdEndpointLock"/);

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const path = new URL(String(u)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      wsCalls.push({ path, body });
      return jsonResp({
        ok: true,
        data: {
          running: false,
          cloudEnvStage: "prod",
          config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: body.prodEndpointLocked },
          prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: body.prodEndpointLocked },
        },
      });
    }) as typeof fetch;

    await clickElement({
      id: "swProdEndpointLock",
      attrs: { "data-ws-bool": "prodEndpointLocked", "aria-checked": "true" },
      inEnvWrap: true,
    });
    assert.deepEqual(wsCalls[0], { path: "/api/workstation/config", body: { prodEndpointLocked: false } });
    assert.match(dom.appRoot.innerHTML, /aria-checked="false"\s+id="swProdEndpointLock"/);
    assert.match(dom.appRoot.innerHTML, /id="envAutopilotModeGroup"/);

    await clickElement({ attrs: { "data-mode": "full" }, inEnvWrap: true });
    assert.deepEqual(wsCalls[1], { path: "/api/workstation/config", body: { autopilotMode: "full_auto" } });
    assert.match(dom.toastText.textContent, /已切换自动发件档位：全自动/);

    const capBtn = dom.makeEl("btnEnvCapsule");
    handleGlobalKeydown({ key: "Escape", preventDefault() {} });
    assert.equal(STATE.envPopoverOpen, false);
    assert.match(dom.appRoot.innerHTML, /id="envCapsulePopover"[^>]*hidden/);
    assert.equal(capBtn.focused, true);

    wsCalls.length = 0;
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("/api/workstation/")) {
        const path = new URL(url).pathname;
        wsCalls.push({ path, body });
        return jsonResp({
          ok: true,
          data: {
            target: "local",
            cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
            snapshot: { running: false, cloudEnvStage: "local", config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", prodEndpointLocked: false } },
          },
        });
      }
      if (url.endsWith("/__dev/workstation-token")) return jsonResp({ token: "ws_tok_valid_test" });
      return jsonResp({ ok: true, data: { envStage: "local" } });
    }) as typeof fetch;

    await clickElement({ attrs: { "data-switch-db": "local" }, inEnvWrap: true });
    assert.equal(wsCalls.some((c) => c.path === "/api/workstation/switch-env" && c.body.target === "local"), true);
    assert.equal(computeDualEnvState().kind, "local_drill");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    dom.restore();
    resetEnvTestState();
  }
});

test("2-tier switcher omits staging, displays runtimeMode (dev_sim / test_shop / prod), falls back legacy staging storage to local, and 4-gear pause/wake + offline auto-wake work", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const prevLocalStorage = (globalThis as any).localStorage;
  const prevSessionStorage = (globalThis as any).sessionStorage;
  const dom = installDom();
  const calls: Array<{ url: string; method: string; body: any }> = [];

  try {
    resetEnvTestState();
    const lsMap = new Map<string, string>([[DB_MODE_STORAGE_KEY, "staging"]]);
    const ssMap = new Map<string, string>();
    (globalThis as any).localStorage = {
      getItem: (k: string) => lsMap.get(k) ?? null,
      setItem: (k: string, v: string) => { lsMap.set(k, String(v)); },
      removeItem: (k: string) => { lsMap.delete(k); },
    };
    (globalThis as any).sessionStorage = {
      getItem: (k: string) => ssMap.get(k) ?? null,
      setItem: (k: string, v: string) => { ssMap.set(k, String(v)); },
      removeItem: (k: string) => { ssMap.delete(k); },
    };
    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880", port: "3880", search: "" };
    STATE.endpointUrl = "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api";
    STATE.adminToken = "";
    globalThis.fetch = (async (u: any) => {
      const url = String(u);
      if (url.endsWith("/__dev/bootstrap")) {
        return jsonResp({
          mode: "local-dev",
          apiUrl: "http://127.0.0.1:3880/wxtz-api",
          adminToken: FAKE_LOCAL_JWT,
          prodApiUrl: DEFAULT_PROD_API_URL,
        });
      }
      if (url.endsWith("/__dev/workstation-token")) return jsonResp({ token: "ws_tok_valid_test" });
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await bootstrapEndpoint();
    assert.equal(lsMap.get(DB_MODE_STORAGE_KEY), "local", "legacy staging localStorage must fall back to local");
    assert.equal(STATE.endpointUrl, "http://127.0.0.1:3880/wxtz-api", "legacy staging endpoint must reset to local dev API");
    assert.equal(STATE.adminToken, FAKE_LOCAL_JWT);

    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "local",
      runtimeMode: "test_shop",
      activeShopProfile: { logicalShopId: "FLEVER", role: "test_shop", label: "flever 备店" },
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", prodEndpointLocked: true, autopilotEnabled: true, autopilotMode: "confirm_once" },
    };
    renderAll();
    assert.doesNotMatch(dom.appRoot.innerHTML, /data-switch-db="staging"/);
    assert.match(dom.appRoot.innerHTML, /备店实测 · flever 备店/);
    assert.match(dom.appRoot.innerHTML, /当前为备店实测模式（flever 备店）/);

    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "local",
      runtimeMode: "dev_sim",
      activeShopProfile: { logicalShopId: "D1", role: "sim", label: "D1（本地仿真）" },
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", prodEndpointLocked: true, autopilotEnabled: true, autopilotMode: "confirm_once" },
    };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /本地仿真 · 抖店禁写/);

    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = FAKE_PROD_JWT;
    STATE.prodApiUrl = DEFAULT_PROD_API_URL;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "prod",
      runtimeMode: "prod",
      activeShopProfile: { logicalShopId: "D1", role: "prod_shop", label: "D1（正式店铺）" },
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true, autopilotEnabled: true, autopilotMode: "confirm_once" },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
    };

    renderAll();
    assert.doesNotMatch(dom.appRoot.innerHTML, /data-switch-db="staging"/);
    assert.match(dom.appRoot.innerHTML, /线上正式 · 助手同步/);
    assert.match(dom.appRoot.innerHTML, /data-mode="pause"/);

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: String(init?.method || "GET"), body });
      if (url.includes("/api/workstation/config")) {
        STATE.wsSnapshot = {
          ...STATE.wsSnapshot,
          config: { ...STATE.wsSnapshot.config, ...body },
        };
        return jsonResp({ ok: true, data: STATE.wsSnapshot });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ attrs: { "data-mode": "pause" }, inEnvWrap: true });
    assert.deepEqual(calls[0]!.body, { autopilotEnabled: false });
    assert.match(dom.toastText.textContent, /已暂停自动运行/);

    await clickElement({ attrs: { "data-mode": "full" }, inEnvWrap: true });
    assert.deepEqual(calls[1]!.body, { autopilotMode: "full_auto", autopilotEnabled: true });
    assert.match(dom.toastText.textContent, /已启动自动运行并切至：全自动/);

    calls.length = 0;
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_LOCAL_JWT;
    let restarted = false;

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: String(init?.method || "GET"), body });
      if (url.endsWith("/__dev/restart-workstation")) {
        restarted = true;
        return jsonResp({ ok: true, message: "本机助手已重启在线" });
      }
      if (url.endsWith("/__dev/workstation-token")) return jsonResp({ token: "ws_tok_valid_test" });
      if (url.includes("/api/workstation/status")) {
        if (!restarted) throw new Error("fetch failed");
        return jsonResp({
          ok: true,
          data: {
            running: false,
            cloudEnvStage: "local",
            config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", prodEndpointLocked: true },
            prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: false, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
          },
        });
      }
      if (url.includes("/api/workstation/switch-env")) {
        return jsonResp({
          ok: true,
          data: {
            target: "prod",
            cloudEndpointUrl: DEFAULT_PROD_API_URL,
            cloudAdminToken: FAKE_PROD_JWT,
            purged: { clearedExceptionsCount: 0, resetDailySlots: true },
            heartbeatOk: true,
            selfCheck: { status: "green", summaryText: "L1–L3 绿灯", items: [] },
            steps: [],
            snapshot: {
              running: false,
              cloudEnvStage: "prod",
              config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true, autopilotEnabled: true },
              prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
              exceptions: [],
            },
          },
        });
      }
      return jsonResp({ ok: true, data: { envStage: "prod", status: "green", checks: {} } });
    }) as typeof fetch;

    await clickElement({ id: "btnOneClickSwitchProd", attrs: { "data-one-click-prod": "" } });
    assert.equal(restarted, true);
    assert.equal(calls.some((c) => c.url.endsWith("/__dev/restart-workstation")), true);
    const swCall = calls.find((c) => c.url.includes("/api/workstation/switch-env"));
    assert.ok(swCall);
    assert.equal(swCall!.body.target, "prod");
    assert.equal(swCall!.body.ensureAutopilot, true);
    assert.equal(STATE.endpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(STATE.wsSnapshot.config.autopilotEnabled, true);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    if (prevLocalStorage === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLocalStorage;
    if (prevSessionStorage === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevSessionStorage;
    dom.restore();
    resetEnvTestState();
  }
});

test("PROD_AUTH_REQUIRED and failed switch-env(local) never leak stale cross-env admin cache", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  try {
    (globalThis as any).location = {
      origin: "http://127.0.0.1:3880",
      hostname: "127.0.0.1",
      protocol: "http:",
      href: "http://127.0.0.1:3880/",
      search: "",
    };
    resetEnvTestState();
    STATE.prodApiUrl = DEFAULT_PROD_API_URL;
    STATE.localDevApiUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.localDevAdminToken = FAKE_LOCAL_JWT;
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_LOCAL_JWT;
    STATE.wsOnline = true;
    STATE.workstationToken = "ws_tok_valid_test";
    STATE.tab = "settings";
    STATE.overview = { envStage: "local", kpis: { pendingDispatchPackages: 99 } };
    STATE.settings = { doudian: { shipPolicy: "manual" } };
    STATE.health = { status: "yellow", checks: {} };
    STATE.tickets = [{ _id: "tkt_local_only", status: "open" }];

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.includes("/api/workstation/switch-env") && body?.target === "prod") {
        return jsonResp({ ok: false, code: "PROD_AUTH_REQUIRED", message: "正式凭证已过期" }, false, 401);
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ id: "btnOneClickSwitchProd", attrs: { "data-one-click-prod": "" } });
    assert.equal(STATE.endpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(STATE.adminToken, "");
    assert.equal(STATE.overview, null);
    assert.equal(STATE.settings, null);
    assert.equal(STATE.health, null);
    assert.deepEqual(STATE.tickets, []);

    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = FAKE_PROD_JWT;
    STATE.overview = { envStage: "prod", kpis: { pendingDispatchPackages: 3 } };
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "prod",
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true },
      prodSwitchStatus: { prodEndpointUrl: DEFAULT_PROD_API_URL, hasProdToken: true, hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
      exceptions: [],
    };
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.includes("/api/workstation/switch-env") && body?.target === "local") {
        return jsonResp({ ok: false, code: "WORKSTATION_BUSY", message: "工作站正在执行任务" }, false, 409);
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await clickElement({ attrs: { "data-db-mode": "local" }, inEnvWrap: true });
    assert.equal(STATE.endpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(STATE.adminToken, FAKE_PROD_JWT);
    assert.equal(STATE.overview?.envStage, "prod");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    dom.restore();
    resetEnvTestState();
  }
});

test("ENV-03 regression: multi-tab stale staging endpoint resets cleanly on loopback & tcloudbaseapp, and offline ws hides activeShopLabel", async () => {
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const prevLs = (globalThis as any).localStorage;
  const prevSs = (globalThis as any).sessionStorage;
  const makeStore = (init: Record<string, string> = {}) => {
    const map = new Map<string, string>(Object.entries(init));
    return {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)); },
      removeItem: (k: string) => { map.delete(k); },
    };
  };
  const STALE_STAGING_URL = "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api";
  const STALE_STAGING_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJzdGdfdXNlciJ9.sig_stg";

  try {
    resetEnvTestState();
    const ls = makeStore({ [DB_MODE_STORAGE_KEY]: "local" });
    (globalThis as any).localStorage = ls;
    (globalThis as any).sessionStorage = makeStore();
    (globalThis as any).location = { protocol: "http:", hostname: "127.0.0.1", origin: "http://127.0.0.1:3880" };
    STATE.endpointUrl = STALE_STAGING_URL;
    STATE.adminToken = STALE_STAGING_JWT;
    globalThis.fetch = (async (u: any) => {
      if (String(u).includes("/__dev/bootstrap")) {
        return jsonResp({ mode: "local-dev", apiUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: FAKE_LOCAL_JWT });
      }
      return jsonResp({ token: "" });
    }) as typeof fetch;

    await bootstrapEndpoint();
    assert.equal(STATE.endpointUrl, "http://127.0.0.1:3880/wxtz-api");
    assert.equal(STATE.adminToken, FAKE_LOCAL_JWT);

    resetEnvTestState();
    const lsHosted = makeStore({ [DB_MODE_STORAGE_KEY]: "staging" });
    (globalThis as any).localStorage = lsHosted;
    (globalThis as any).sessionStorage = makeStore();
    (globalThis as any).location = {
      protocol: "https:",
      hostname: "cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com",
      origin: "https://cloud1-d8g0zdtwsc86f0ed8-1557746601.tcloudbaseapp.com",
    };
    STATE.endpointUrl = STALE_STAGING_URL;
    STATE.adminToken = STALE_STAGING_JWT;

    await bootstrapEndpoint();
    assert.equal(lsHosted.getItem(DB_MODE_STORAGE_KEY), "local");
    assert.equal(STATE.endpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(STATE.adminToken, "");

    STATE.wsOnline = false;
    STATE.wsSnapshot = {
      cloudEnvStage: "local",
      runtimeMode: "test_shop",
      activeShopProfile: { logicalShopId: "flever", role: "test_shop", label: "flever 备店", platformShopIdBound: true },
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
    };
    const dualOffline = computeDualEnvState();
    assert.equal(dualOffline.activeShopLabel, "");
    assert.equal(dualOffline.runtimeMode, "prod");
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    if (prevLs === undefined) delete (globalThis as any).localStorage;
    else (globalThis as any).localStorage = prevLs;
    if (prevSs === undefined) delete (globalThis as any).sessionStorage;
    else (globalThis as any).sessionStorage = prevSs;
    resetEnvTestState();
  }
});

test("Web one-click FLEVER console: #envShopSwitchGroup, #shopProfilesCard, save/switch guards, WS input preservation, and drill results", async () => {
  const dom = installDom();
  const prevFetch = globalThis.fetch;
  const prevLoc = (globalThis as any).location;
  const calls: Array<{ url: string; method: string; body?: any }> = [];

  try {
    (globalThis as any).location = {
      origin: "http://127.0.0.1:3880",
      hostname: "127.0.0.1",
      protocol: "http:",
      href: "http://127.0.0.1:3880/",
      search: "",
    };
    resetEnvTestState();
    resetWsUpdateTracking();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_LOCAL_JWT;
    STATE.wsOnline = true;
    STATE.tab = "settings";
    STATE.settingsSection = "device";
    STATE.envPopoverOpen = true;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "local",
      runtimeMode: "dev_sim",
      activeShopProfile: { logicalShopId: "D1", role: "sim", label: "主店 D1", platformShopIdBound: false },
      shopProfiles: {},
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianShopId: "D1", prodEndpointLocked: true },
      exceptions: [],
    };

    renderAll();
    const simHtml = dom.appRoot.innerHTML;
    assert.match(simHtml, /id="envShopSwitchGroup"/);
    assert.match(simHtml, /data-open-flever-panel/);
    assert.match(simHtml, /id="shopProfilesCard"/);
    assert.match(simHtml, /本地仿真 · 抖店禁写/);
    assert.match(simHtml, /id="fleverDrillBar"/);
    assert.match(simHtml, /data-flever-drill="readonly_sweep" disabled/);
    assert.match(simHtml, /data-flever-drill="export_parcels" disabled/);
    assert.match(simHtml, /data-flever-drill="sync_stock" disabled/);
    assert.match(simHtml, /切到「本机测试 \+ 备店实测」后解锁以下真店实测按钮/);

    const d1Inp = dom.makeEl("inpShopD1PlatformId", { tagName: "INPUT", type: "text", value: "" });
    const testInp = dom.makeEl("inpShopTestPlatformId", { tagName: "INPUT", type: "text", value: "" });
    const tplInp = dom.makeEl("inpShopTestTemplateId", { tagName: "INPUT", type: "text", value: "" });
    const catInp = dom.makeEl("inpShopTestLeafCatId", { tagName: "INPUT", type: "text", value: "" });

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method: String(init?.method || "GET"), body });
      if (url.includes("/api/workstation/shop-profiles")) {
        return jsonResp({
          ok: true,
          data: {
            running: false,
            cloudEnvStage: "local",
            runtimeMode: "dev_sim",
            activeShopProfile: { logicalShopId: "D1", role: "sim", label: "主店 D1", platformShopIdBound: true },
            shopProfiles: {
              D1: { logicalShopId: "D1", role: "prod_shop", platformShopId: body.d1PlatformShopId },
              FLEVER: {
                logicalShopId: "FLEVER",
                role: "test_shop",
                label: "flever 备店",
                platformShopId: body.testPlatformShopId,
                templateProductId: body.testTemplateProductId,
                leafCategoryId: body.testLeafCategoryId,
              },
            },
            config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianShopId: "D1", prodEndpointLocked: true },
            exceptions: [],
          },
        });
      }
      if (url.includes("/api/workstation/config")) {
        const isFlever = body?.doudianShopId === "FLEVER";
        return jsonResp({
          ok: true,
          data: {
            running: false,
            cloudEnvStage: "local",
            runtimeMode: isFlever ? "test_shop" : "dev_sim",
            activeShopProfile: isFlever
              ? { logicalShopId: "FLEVER", role: "test_shop", label: "flever 备店", platformShopIdBound: true }
              : { logicalShopId: "D1", role: "sim", label: "主店 D1", platformShopIdBound: true },
            shopProfiles: STATE.wsSnapshot?.shopProfiles || {},
            config: {
              cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
              doudianShopId: body?.doudianShopId || "D1",
              prodEndpointLocked: true,
            },
            exceptions: [],
          },
        });
      }
      if (url.includes("/api/workstation/sync-readonly")) {
        return jsonResp({
          ok: true,
          data: {
            products: [{ productId: "p1" }, { productId: "p2" }],
            ordersCount: 4,
            aftersalesCount: 1,
            parcelsCount: 3,
            addressBook: { normalAddressCount: 12 },
            billsCount: 2,
            authRedirectedPages: [],
            captchaPages: [],
          },
        });
      }
      if (url.includes("/api/workstation/export/trigger")) {
        return jsonResp({ ok: true, data: { status: "downloaded", fileName: "parcels_flever.xlsx", taskId: "exp_01" } });
      }
      if (url.includes("/api/workstation/sync-stock")) {
        return jsonResp({ ok: true, data: { updated: 2, skippedAligned: 3, readbackMismatches: [] } });
      }
      return jsonResp({ ok: true, data: { envStage: "local", status: "green", checks: {} } });
    }) as typeof fetch;

    STATE.tab = "inbox";
    await clickElement({ attrs: { "data-switch-shop": "FLEVER" }, inEnvWrap: true });
    assert.equal(STATE.tab, "settings");
    assert.equal(STATE.settingsSection, "device");
    assert.equal(testInp.focused, true);
    assert.match(dom.toastText.textContent, /数字店铺 ID/);
    assert.equal(calls.some((c) => c.url.includes("/api/workstation/config")), false);

    dom.appRoot.contains = (el: unknown) => el === testInp;
    testInp.closest = (sel: string) => (sel === "#shopProfilesCard" ? { id: "shopProfilesCard" } : null);
    (globalThis as any).document.activeElement = testInp;
    testInp.value = "9000123";
    const beforeHtml = dom.appRoot.innerHTML;
    STATE.wsSnapshot.shopProfiles = { D1: { logicalShopId: "D1", role: "prod_shop", platformShopId: "1110001" } };
    handleWorkstationWsUpdate();
    assert.equal(testInp.value, "9000123");
    assert.equal(dom.appRoot.innerHTML, beforeHtml);
    (globalThis as any).document.activeElement = null;

    d1Inp.value = "1110001";
    testInp.value = "900012345";
    tplInp.value = "88880001";
    catInp.value = "20000088";
    await clickElement({ id: "btnSaveShopProfiles" });
    const saveCall = calls.find((c) => c.url.includes("/api/workstation/shop-profiles"));
    assert.ok(saveCall);
    assert.equal(saveCall!.body.d1PlatformShopId, "1110001");
    assert.equal(saveCall!.body.testPlatformShopId, "900012345");
    assert.equal(saveCall!.body.testTemplateProductId, "88880001");
    assert.equal(saveCall!.body.testLeafCategoryId, "20000088");
    assert.equal(STATE.wsSnapshot.shopProfiles.FLEVER.platformShopId, "900012345");

    await clickElement({ attrs: { "data-switch-shop": "FLEVER" } });
    assert.equal(STATE.wsSnapshot.runtimeMode, "test_shop");
    assert.equal(STATE.wsSnapshot.config.doudianShopId, "FLEVER");
    const testShopHtml = dom.appRoot.innerHTML;
    assert.match(testShopHtml, /备店实测 · FLEVER/);
    assert.doesNotMatch(testShopHtml, /data-flever-drill="readonly_sweep" disabled/);
    assert.doesNotMatch(testShopHtml, /data-flever-drill="export_parcels" disabled/);
    assert.doesNotMatch(testShopHtml, /data-flever-drill="sync_stock" disabled/);

    await clickElement({ attrs: { "data-flever-drill": "readonly_sweep" } });
    assert.equal(STATE.fleverDrillResult?.kind, "readonly_sweep");
    assert.equal(STATE.fleverDrillResult?.ok, true);
    assert.match(dom.appRoot.innerHTML, /id="fleverDrillResult"/);
    assert.match(dom.appRoot.innerHTML, /商品 2 · 订单 4 · 售后 1 · 包裹 3 · 地址 12 · 账单 2/);

    await clickElement({ attrs: { "data-flever-drill": "export_parcels" } });
    assert.equal(STATE.fleverDrillResult?.kind, "export_parcels");
    assert.equal(STATE.fleverDrillResult?.ok, true);
    assert.match(dom.appRoot.innerHTML, /parcels_flever\.xlsx/);

    await clickElement({ attrs: { "data-flever-drill": "sync_stock" } });
    assert.equal(STATE.fleverDrillResult?.kind, "sync_stock");
    assert.equal(STATE.fleverDrillResult?.ok, true);
    assert.match(dom.appRoot.innerHTML, /已改库存 2 款 · 已对齐跳过 3 款 · 回读不一致 0 款/);

    await clickElement({ attrs: { "data-switch-shop": "D1" } });
    assert.equal(STATE.wsSnapshot.runtimeMode, "dev_sim");
    assert.equal(STATE.wsSnapshot.config.doudianShopId, "D1");

    STATE.endpointUrl = DEFAULT_PROD_API_URL;
    STATE.adminToken = FAKE_PROD_JWT;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "prod",
      runtimeMode: "prod",
      activeShopProfile: { logicalShopId: "D1", role: "prod_shop", label: "主店 D1", platformShopIdBound: true },
      shopProfiles: STATE.wsSnapshot.shopProfiles,
      config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, doudianShopId: "D1", prodEndpointLocked: true },
      exceptions: [],
    };
    renderAll();
    const prodHtml = dom.appRoot.innerHTML;
    assert.doesNotMatch(prodHtml, /id="envShopSwitchGroup"/);
    assert.match(prodHtml, /线上正式 · 主店 D1/);
    assert.match(prodHtml, /备店实测仅支持在「本机测试」下开启/);
    assert.match(prodHtml, /data-switch-shop="FLEVER" disabled/);
    assert.match(prodHtml, /data-flever-drill="readonly_sweep" disabled/);

    calls.length = 0;
    await clickElement({ attrs: { "data-switch-shop": "FLEVER" } });
    assert.equal(calls.length, 0);
    assert.match(dom.toastText.textContent, /本机测试/);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    dom.restore();
    resetEnvTestState();
  }
});

test("BP14-E1 (#238): defers lastWsOnline advance during #shopProfilesCard edit, renders once after blur, and avoids oscillation", () => {
  const dom = installDom();
  const prevLoc = (globalThis as any).location;
  let innerHtmlWrites = 0;
  let rawInnerHtml = "";
  Object.defineProperty(dom.appRoot, "innerHTML", {
    configurable: true,
    get() { return rawInnerHtml; },
    set(v: string) { innerHtmlWrites += 1; rawInnerHtml = v; },
  });

  try {
    (globalThis as any).location = {
      origin: "http://127.0.0.1:3880",
      hostname: "127.0.0.1",
      protocol: "http:",
      href: "http://127.0.0.1:3880/",
      search: "",
    };
    resetEnvTestState();
    resetWsUpdateTracking();
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_LOCAL_JWT;
    STATE.tab = "settings";
    STATE.settingsSection = "device";
    STATE.wsOnline = false;
    STATE.wsSnapshot = {
      running: false,
      cloudEnvStage: "local",
      runtimeMode: "dev_sim",
      shopProfiles: {},
      config: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianShopId: "D1", prodEndpointLocked: true },
      exceptions: [],
    };
    // Initial sync establishes lastWsOnline = false and identical dualSig/cfgSig baselines.
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 1);
    assert.match(dom.appRoot.innerHTML, /助手未连接/);
    assert.match(dom.appRoot.innerHTML, /data-ws-action="scan-hotfolder" disabled/);

    const testInp = dom.makeEl("inpShopTestPlatformId", { tagName: "INPUT", type: "text", value: "9000123" });
    testInp.closest = (sel: string) => (sel === "#shopProfilesCard" ? { id: "shopProfilesCard" } : null);
    dom.appRoot.contains = (el: unknown) => el === testInp;
    (globalThis as any).document.activeElement = testInp;

    const beforeEditHtml = dom.appRoot.innerHTML;
    innerHtmlWrites = 0;
    STATE.wsOnline = true;
    handleWorkstationWsUpdate();
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 0);
    assert.equal(dom.appRoot.innerHTML, beforeEditHtml);
    assert.equal(testInp.value, "9000123");

    // Once editing ends, the deferred online transition renders exactly once with zero oscillation.
    (globalThis as any).document.activeElement = null;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 1);
    assert.match(dom.appRoot.innerHTML, /助手在线 · 建议开启 30 天免登录/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /data-ws-action="scan-hotfolder" disabled/);

    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 1);

    // Transient online -> offline -> online during edit leaves net state unchanged after blur.
    (globalThis as any).document.activeElement = testInp;
    innerHtmlWrites = 0;
    STATE.wsOnline = false;
    handleWorkstationWsUpdate();
    STATE.wsOnline = true;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 0);
    (globalThis as any).document.activeElement = null;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 0);

    // Initial null -> true transition during edit is also deferred until blur.
    resetWsUpdateTracking();
    STATE.wsOnline = false;
    handleWorkstationWsUpdate();
    assert.match(dom.appRoot.innerHTML, /助手未连接/);
    resetWsUpdateTracking();
    (globalThis as any).document.activeElement = testInp;
    innerHtmlWrites = 0;
    STATE.wsOnline = true;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 0);
    (globalThis as any).document.activeElement = null;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 1);
    assert.match(dom.appRoot.innerHTML, /助手在线 · 建议开启 30 天免登录/);
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 1);

    // Off watch tab, lastWsOnline advances even while editing #shopProfilesCard.
    STATE.wsOnline = false;
    handleWorkstationWsUpdate();
    STATE.tab = "orders";
    (globalThis as any).document.activeElement = testInp;
    innerHtmlWrites = 0;
    STATE.wsOnline = true;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 0);
    STATE.tab = "settings";
    (globalThis as any).document.activeElement = null;
    handleWorkstationWsUpdate();
    assert.equal(innerHtmlWrites, 0);
  } finally {
    if (prevLoc === undefined) delete (globalThis as any).location;
    else (globalThis as any).location = prevLoc;
    dom.restore();
    resetEnvTestState();
  }
});

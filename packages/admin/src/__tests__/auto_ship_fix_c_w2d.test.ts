import assert from "node:assert/strict";
import test from "node:test";
import { withEngine } from "../../../workstation/src/__tests__/_helpers.ts";

const [coreMod, viewsMod, consoleMod] = await Promise.all([
  "../f3b3Core.js",
  "../f3b3Views.js",
  "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { STATE, resetSensitiveAdminState, syncCredentialsToWorkstation, connectWorkstationWs } = coreMod;
const { readyStats } = viewsMod;
const { handleGlobalClick } = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";
const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

function installDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const cls = new Set<string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", disabled: false, readOnly: false, className: "", open: false, style: {},
      tagName: "DIV", type: "", title: "", outerHTML: "",
      setAttribute() {}, addEventListener() {},
      classList: {
        add: (c: string) => cls.add(c),
        remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false, focus: () => {}, close() { this.open = false; }, showModal() { this.open = true; },
      remove: () => els.delete(id), querySelector: () => null,
      ...extra,
    };
    return els.set(id, el), el;
  };
  for (const id of ["appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn"]) makeEl(id);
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
    toastText: els.get("toastText"),
    restore() { (globalThis as any).document = prevDoc; },
  };
}

function clickAttrs(attrs: Record<string, string>) {
  const btn = {
    id: "", closest: () => null,
    hasAttribute: (k: string) => k in attrs,
    getAttribute: (k: string) => attrs[k] ?? null,
    getAttributeNames: () => Object.keys(attrs),
  };
  return handleGlobalClick({ target: { closest: (sel: string) => (sel.includes("button") ? btn : null) } });
}

test("S8-2: freight_over_limit override that gets re-blocked must retain exception card, refresh status snapshot, and toast real reason", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installDom();
  let quoteFen = 850;
  let statusCalls = 0;
  let resolveCalls = 0;
  try {
    await withEngine(
      {
        initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto" },
        adapterOverrides: {
          async executeDispatchWave(opts: any) {
            const limit = opts?.overrideMaxFreightFen ?? 600;
            if (quoteFen > limit) {
              return {
                driver: "ego_cdp" as const, dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 1,
                details: [{
                  weaverId: "usr_w_fr", weaverNo: "ZJ26301", outcome: "blocked" as const,
                  blockKind: "freight_over_limit", suggestedFreightFen: quoteFen,
                  reason: `单包运费 ¥${(quoteFen / 100).toFixed(2)} 超过上限 ¥${(limit / 100).toFixed(2)}`,
                }],
              };
            }
            return { driver: "ego_cdp" as const, dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
          },
        },
      },
      async ({ engine }) => {
        await engine.executeDispatchWave();
        const exc1 = engine.getSnapshot().exceptions.find((e) => e.kind === "freight_over_limit");
        assert.ok(exc1);
        quoteFen = 980;
        STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
        STATE.adminToken = FAKE_JWT;
        STATE.mode = "full";
        STATE.wsOnline = true;
        STATE.tab = "inbox";
        STATE.wsSnapshot = structuredClone(engine.getSnapshot());
        globalThis.fetch = (async (u: any, init?: RequestInit) => {
          const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
          if (url.endsWith("/api/workstation/dispatch")) return jsonResp({ ok: true, data: await engine.executeDispatchWave(body) });
          if (url.endsWith("/api/workstation/status")) {
            statusCalls++;
            return jsonResp({ ok: true, data: engine.getSnapshot() });
          }
          if (url.endsWith("/api/workstation/resolve-exception")) {
            resolveCalls++;
            return jsonResp({ ok: true, data: engine.resolveException(String(body.id ?? "")) });
          }
          return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
        }) as typeof fetch;

        await clickAttrs({ "data-ws-freight-weaver": "usr_w_fr", "data-ws-freight-fen": "850", "data-ws-exc-id": exc1.id });

        const afterExceptions = engine.getSnapshot().exceptions.filter((e) => e.kind === "freight_over_limit");
        assert.ok(afterExceptions.length > 0);
        assert.equal(resolveCalls, 0);
        assert.equal(statusCalls, 1);
        assert.equal(
          STATE.wsSnapshot.exceptions.find((e: any) => e.kind === "freight_over_limit")?.suggestedFreightFen,
          980,
        );
        assert.doesNotMatch(dom.toastText.textContent, /已按 ¥8\.50 放行发出/);
        assert.match(dom.toastText.textContent, /9\.80|超过上限/);
      },
    );
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("S8-2: data-ws-freight-weaver always uses confirm_once with humanConfirmed even in assist mode, and awaiting_confirm retains card when dispatchedWeavers=0", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installDom();
  const wsCalls: Array<{ path: string; body: any }> = [];
  let dispatchReply: any = { dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.mode = "assist";
    STATE.wsOnline = true;
    STATE.tab = "inbox";
    STATE.wsSnapshot = {
      running: false,
      config: { autopilotEnabled: true, autopilotMode: "assist_fill" },
      exceptions: [
        { id: "exc_fr_assist", kind: "freight_over_limit", weaverId: "usr_w_a", suggestedFreightFen: 920, title: "运费超限", detail: "¥9.20" },
        { id: "exc_ac_zero", kind: "awaiting_confirm", weaverId: "usr_w_b", title: "待确认", detail: "确认发件" },
      ],
    };
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("/api/workstation/")) {
        const path = new URL(url).pathname;
        wsCalls.push({ path, body });
        if (path === "/api/workstation/dispatch") return jsonResp({ ok: true, data: dispatchReply });
        if (path === "/api/workstation/status") return jsonResp({ ok: true, data: STATE.wsSnapshot });
        if (path === "/api/workstation/resolve-exception") {
          const remaining = (STATE.wsSnapshot?.exceptions || []).filter((e: any) => e.id !== body.id);
          return jsonResp({ ok: true, data: { running: false, exceptions: remaining } });
        }
        return jsonResp({ ok: true, data: { running: false, exceptions: [] } });
      }
      return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
    }) as typeof fetch;

    await clickAttrs({ "data-ws-freight-weaver": "usr_w_a", "data-ws-freight-fen": "920", "data-ws-exc-id": "exc_fr_assist" });
    assert.deepEqual(wsCalls[0], {
      path: "/api/workstation/dispatch",
      body: { singleWeaverId: "usr_w_a", mode: "confirm_once", humanConfirmed: true, overrideMaxFreightFen: 920 },
    });
    assert.deepEqual(wsCalls[1], { path: "/api/workstation/resolve-exception", body: { id: "exc_fr_assist" } });
    assert.match(dom.toastText.textContent, /已按 ¥9\.20 放行发出/);

    wsCalls.length = 0;
    dispatchReply = { dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0, details: [{ outcome: "skipped", reason: "未找到待发订单" }] };
    await clickAttrs({ "data-ws-confirm-weaver": "usr_w_b", "data-ws-exc-id": "exc_ac_zero" });
    assert.equal(wsCalls.some((c) => c.path === "/api/workstation/resolve-exception"), false);
    assert.ok(STATE.wsSnapshot.exceptions.some((e: any) => e.id === "exc_ac_zero"));
    assert.match(dom.toastText.textContent, /未找到待发订单/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
    STATE.mode = "confirm";
  }
});

test("S8-4: resume-risk-pause for cloud auth_expired force-pushes valid adminToken even if lastSyncedCredentialKey matched before restart", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installDom();
  let wsTokenOnServer = FAKE_JWT;
  const wsConfigCalls: any[] = [];
  let probeCalls = 0;

  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.wsOnline = true;
    STATE.tab = "inbox";

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/api/workstation/config")) {
        wsConfigCalls.push(body);
        if (typeof body.cloudAdminToken === "string") wsTokenOnServer = body.cloudAdminToken;
        return jsonResp({ ok: true, data: { running: false, config: { hasCloudToken: Boolean(wsTokenOnServer) } } });
      }
      if (url.endsWith("/api/workstation/risk-pause/probe")) {
        probeCalls++;
        const recovered = wsTokenOnServer === FAKE_JWT;
        return jsonResp({
          ok: true,
          data: {
            recovered,
            ...(recovered ? {} : { reason: "cloud_auth_expired" }),
            snapshot: {
              running: false, config: { autopilotEnabled: true },
              ...(recovered ? {} : { riskPaused: { kind: "auth_expired", source: "cloud", reason: "token expired", pausedAt: Date.now() } }),
            },
          },
        });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    assert.equal(await syncCredentialsToWorkstation(), true);
    assert.equal(wsConfigCalls.length, 1);

    wsTokenOnServer = "EXPIRED_TOKEN_ON_DISK";
    STATE.wsSnapshot = {
      running: false, config: { autopilotEnabled: true },
      riskPaused: { kind: "auth_expired", source: "cloud", reason: "运营后台登录已过期", pausedAt: Date.now() },
      exceptions: [],
    };

    await clickAttrs({ "data-ws-action": "resume-risk-pause" });

    assert.equal(probeCalls, 1);
    assert.equal(wsConfigCalls.length, 2);
    assert.equal(wsTokenOnServer, FAKE_JWT);
    assert.match(dom.toastText.textContent, /自动运行已恢复/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("S8-4: WebSocket close clears lastSyncedCredentialKey so reconnect automatically re-pushes adminToken", async () => {
  const prevWs = globalThis.WebSocket;
  const prevFetch = globalThis.fetch;
  const dom = installDom();
  const wsInstances: any[] = [];
  const configCalls: any[] = [];

  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; readyState = 0;
    listeners = new Map<string, Array<(ev?: any) => void>>();
    constructor() { wsInstances.push(this); }
    addEventListener(type: string, fn: (ev?: any) => void) {
      (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)!).push(fn);
    }
    emit(type: string, ev?: any) {
      if (type === "open") this.readyState = 1;
      if (type === "close") this.readyState = 3;
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    close() { this.readyState = 3; }
  }

  try {
    (globalThis as any).WebSocket = FakeWebSocket;
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/api/workstation/config")) configCalls.push(body);
      return jsonResp({ ok: true, data: { running: false, config: {} } });
    }) as typeof fetch;

    connectWorkstationWs(() => {}, { forceReconnect: true });
    wsInstances[0].emit("open");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(configCalls.length, 1);

    wsInstances[0].emit("close");
    assert.equal(STATE.wsOnline, false);

    connectWorkstationWs(() => {}, { forceReconnect: true });
    wsInstances[1].emit("open");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(configCalls.length, 2);
    assert.equal(configCalls[1].cloudAdminToken, FAKE_JWT);
  } finally {
    wsInstances.forEach((ws) => ws.close());
    (globalThis as any).WebSocket = prevWs;
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("S8-6: readyStats() detects urgent dispatch groups from buildDoudianDispatchQueue via earliestDeadlineAt, preferJdUrgentRelay, promisedShipDeadlineAt, and doudianRiskTags", () => {
  try {
    const now = Date.now();
    STATE.overview = {
      doudianDispatchGroups: [
        {
          weaverId: "usr_w_deadline", weaverNo: "ZJ26109", doudianAddressAlias: "D1-ZJ26109-王五",
          earliestDeadlineAt: now + 2 * 3600_000, packageCount: 1, unscheduledPackageCount: 1, riskLevel: "single",
          commaOrderIds: "694800999", unscheduledCommaOrderIds: "694800999",
          packages: [{ packageId: "pkg_1", externalOrderIds: ["694800999"], promisedShipDeadlineAt: now + 2 * 3600_000 }],
        },
        {
          weaverId: "usr_w_tag", weaverNo: "ZJ26110", doudianAddressAlias: "D1-ZJ26110-赵六",
          earliestDeadlineAt: now + 36 * 3600_000, packageCount: 2, unscheduledPackageCount: 2, riskLevel: "same_sku",
          commaOrderIds: "694801001,694801002", unscheduledCommaOrderIds: "694801001,694801002",
          packages: [{ packageId: "pkg_2", externalOrderIds: ["694801001"], doudianRiskTags: ["客服承诺早发货"] }],
        },
        {
          weaverId: "usr_w_pkg_jd", weaverNo: "ZJ26111", doudianAddressAlias: "D1-ZJ26111-钱七",
          earliestDeadlineAt: now + 48 * 3600_000, packageCount: 1, unscheduledPackageCount: 1, riskLevel: "single",
          commaOrderIds: "694801003", unscheduledCommaOrderIds: "694801003",
          packages: [{ packageId: "pkg_3", externalOrderIds: ["694801003"], preferJdUrgentRelay: true }],
        },
        {
          weaverId: "usr_w_pkg_deadline", weaverNo: "ZJ26112", doudianAddressAlias: "D1-ZJ26112-孙八",
          packageCount: 1, unscheduledPackageCount: 1, riskLevel: "single",
          commaOrderIds: "694801004", unscheduledCommaOrderIds: "694801004",
          packages: [{ packageId: "pkg_4", externalOrderIds: ["694801004"], promisedShipDeadlineAt: now + 6 * 3600_000 }],
        },
        {
          weaverId: "usr_w_normal", weaverNo: "ZJ26113", doudianAddressAlias: "D1-ZJ26113-周九",
          earliestDeadlineAt: now + 48 * 3600_000, packageCount: 3, unscheduledPackageCount: 3, riskLevel: "same_sku",
          commaOrderIds: "694801005,694801006,694801007", unscheduledCommaOrderIds: "694801005,694801006,694801007",
          packages: [{ packageId: "pkg_5", externalOrderIds: ["694801005"], promisedShipDeadlineAt: now + 48 * 3600_000, doudianRiskTags: ["普通备注"] }],
        },
      ],
    };
    const stats = readyStats();
    assert.equal(stats.urgentPkgs, 5);
    assert.deepEqual(stats.urgentWeaverIds, ["usr_w_deadline", "usr_w_tag", "usr_w_pkg_jd", "usr_w_pkg_deadline"]);
  } finally {
    resetSensitiveAdminState();
  }
});

test("S8-7: real console.js handleWorkstationWsUpdate re-renders Settings -> Auto on WS online/offline/config changes while protecting active webhook input editing", async () => {
  const prevWs = globalThis.WebSocket, prevFetch = globalThis.fetch;
  const prevDoc = (globalThis as any).document, prevLoc = (globalThis as any).location;
  const prevWin = (globalThis as any).window, prevHist = (globalThis as any).history;

  const els = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const cls = new Set<string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", className: "", open: false, style: {}, title: "", outerHTML: "",
      tagName: "DIV", type: "", disabled: false, readOnly: false,
      setAttribute() {}, addEventListener() {},
      classList: {
        add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c), toggle: () => {},
      },
      contains: () => false, focus: () => {}, close() { this.open = false; }, showModal() { this.open = true; },
      remove: () => els.delete(id), querySelector: () => null,
      ...extra,
    };
    return els.set(id, el), el;
  };
  for (const id of ["appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn", "authModal", "authModalBody"]) makeEl(id);
  const webhookInp = makeEl("inpWsAlertWebhook", { tagName: "INPUT", type: "url", value: "", disabled: true });
  const appRoot = els.get("appRoot");
  appRoot.contains = (node: any) => node === webhookInp;

  (globalThis as any).document = {
    body: makeEl("body"), activeElement: null, hidden: false,
    addEventListener: () => {}, querySelectorAll: () => [],
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  (globalThis as any).location = { href: "http://127.0.0.1:3880/?t=settings", origin: "http://127.0.0.1:3880", protocol: "http:", hostname: "127.0.0.1", search: "?t=settings" };
  (globalThis as any).window = { scrollY: 0, addEventListener: () => {} };
  (globalThis as any).history = { replaceState() {} };

  let wsInstance: any = null;
  class FakeWebSocket {
    static CONNECTING = 0; static OPEN = 1; readyState = 0;
    listeners = new Map<string, Array<(ev?: any) => void>>();
    constructor() { wsInstance = this; }
    addEventListener(type: string, fn: (ev?: any) => void) { (this.listeners.get(type) ?? this.listeners.set(type, []).get(type)!).push(fn); }
    emit(type: string, ev?: any) {
      if (type === "open") this.readyState = 1;
      if (type === "close") this.readyState = 3;
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
    close() { this.readyState = 3; }
  }
  (globalThis as any).WebSocket = FakeWebSocket;
  globalThis.fetch = (async (u: any) => {
    const url = String(u);
    if (url.includes("/__dev/bootstrap")) return jsonResp({ mode: "local-dev", apiUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: FAKE_JWT });
    if (url.includes("/__dev/workstation-token")) return jsonResp({ token: "ws_tok_1" });
    return jsonResp({ ok: true, data: {} });
  }) as typeof fetch;

  try {
    STATE.tab = "settings"; STATE.settingsSection = "auto"; STATE.wsOnline = false; STATE.wsSnapshot = null;
    const freshConsole = await import(new URL("../console.js?w2d_s8_7=1", import.meta.url).href);
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(wsInstance);
    assert.match(appRoot.innerHTML, /id="btnTestAlertWebhook"[^>]*disabled/);
    assert.doesNotMatch(appRoot.innerHTML, /id="inpWsAlertWebhook"[^>]*disabled/);

    wsInstance.emit("open");
    wsInstance.emit("message", {
      data: JSON.stringify({ type: "workstation_state", data: { running: false, config: { autopilotEnabled: false, hasAlertWebhook: false }, exceptions: [] } }),
    });
    assert.equal(STATE.wsOnline, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.doesNotMatch(appRoot.innerHTML, /id="btnTestAlertWebhook"[^>]*disabled/);
    assert.match(appRoot.innerHTML, /aria-checked="false"[^>]*data-ws-bool="autopilotEnabled"/);

    webhookInp.disabled = false;
    webhookInp.value = "https://open.feishu.cn/open-apis/bot/v2/hook/editing";
    (globalThis as any).document.activeElement = webhookInp;
    const htmlWhileEditing = appRoot.innerHTML;
    wsInstance.emit("message", {
      data: JSON.stringify({ type: "workstation_state", data: { running: false, config: { autopilotEnabled: true, hasAlertWebhook: false }, exceptions: [] } }),
    });
    assert.equal(appRoot.innerHTML, htmlWhileEditing);
    assert.equal(webhookInp.value, "https://open.feishu.cn/open-apis/bot/v2/hook/editing");

    (globalThis as any).document.activeElement = null;
    wsInstance.emit("message", {
      data: JSON.stringify({ type: "workstation_state", data: { running: false, config: { autopilotEnabled: true, hasAlertWebhook: false }, exceptions: [] } }),
    });
    assert.match(appRoot.innerHTML, /aria-checked="true"[^>]*data-ws-bool="autopilotEnabled"/);

    wsInstance.emit("close");
    assert.match(appRoot.innerHTML, /id="btnTestAlertWebhook"[^>]*disabled/);

    webhookInp.disabled = true;
    (globalThis as any).document.activeElement = webhookInp;
    const reconnectBtn = { id: "btnModalReconnectWs", closest: () => null, hasAttribute: () => false, getAttribute: () => null, getAttributeNames: () => [] };
    await freshConsole.handleGlobalClick({ target: { closest: (sel: string) => (sel.includes("button") ? reconnectBtn : null) } });
    wsInstance.emit("open");
    assert.doesNotMatch(appRoot.innerHTML, /id="inpWsAlertWebhook"[^>]*disabled/);
  } finally {
    connectWorkstationWs(() => {}, { forceReconnect: true });
    wsInstance?.close();
    (globalThis as any).WebSocket = prevWs; globalThis.fetch = prevFetch;
    (globalThis as any).document = prevDoc; (globalThis as any).location = prevLoc;
    (globalThis as any).window = prevWin; (globalThis as any).history = prevHist;
    resetSensitiveAdminState(); STATE.wsOnline = false; STATE.wsSnapshot = null;
  }
});

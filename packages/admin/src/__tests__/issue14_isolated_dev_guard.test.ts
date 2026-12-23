import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const coreMod = await import(new URL("../f3b3Core.js", import.meta.url).href);
const {
  DB_MODE_STORAGE_KEY,
  DEFAULT_PROD_API_URL,
  STATE,
  WS_TOKEN_STORAGE_KEY,
  bootstrapEndpoint,
  callWorkstation,
  computeDualEnvState,
  refreshLoopbackWorkstationToken,
  resetSensitiveAdminState,
} = coreMod;

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../../..");
const FAKE_LOCAL_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fbG9jYWwiLCJyb2xlIjoiYWRtaW4ifQ.sig_local_123";
const FAKE_PROD_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fcHJvZCIsInJvbGUiOiJhZG1pbiJ9.sig_prod_456";

const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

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

function makeMockLocation(rawUrl: string, opts: { omitPort?: boolean } = {}) {
  const u = new URL(rawUrl);
  return {
    href: u.href,
    origin: u.origin,
    protocol: u.protocol,
    hostname: u.hostname,
    ...(opts.omitPort ? {} : { port: u.port }),
    search: u.search,
    pathname: u.pathname,
  };
}

function makeMockDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const attrs = new Map<string, string>();
    const cls = new Set<string>();
    const el: any = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      checked: false,
      hidden: false,
      disabled: false,
      readOnly: false,
      open: false,
      style: {},
      className: "",
      tagName: "DIV",
      setAttribute: (k: string, v: string) => attrs.set(k, String(v)),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      hasAttribute: (k: string) => attrs.has(k),
      getAttributeNames: () => [...attrs.keys()],
      addEventListener: () => {},
      classList: {
        add: (c: string) => cls.add(c),
        remove: (c: string) => cls.delete(c),
        contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false,
      focus: () => {},
      showModal: () => { el.open = true; },
      close: () => { el.open = false; },
      remove: () => els.delete(id),
      querySelector: () => null,
    };
    els.set(id, el);
    return el;
  };
  for (const id of ["appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn", "authModal", "authModalBody"]) makeEl(id);
  return {
    body: makeEl("body"),
    activeElement: null,
    hidden: false,
    addEventListener: () => {},
    querySelectorAll: () => [],
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
}

function resetState() {
  resetSensitiveAdminState();
  STATE.endpointUrl = "";
  STATE.adminToken = "";
  STATE.localDevApiUrl = "";
  STATE.localDevAdminToken = "";
  STATE.localDevIsolated = false;
  STATE.prodApiUrl = DEFAULT_PROD_API_URL;
  STATE.workstationToken = "";
  STATE.wsOnline = false;
  STATE.wsSnapshot = null;
  STATE.tab = "inbox";
  STATE.envPopoverOpen = false;
  STATE.envSwitching = false;
  STATE.envRecoveredBannerText = "";
}

async function spawnDevServer(args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, "scripts/dev-server.ts"), ...args], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const baseUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`dev-server timed out:\n${buf}`)), 12_000);
    child.stdout.on("data", (d) => {
      buf += d.toString("utf8");
      const m = /\[wxtz-dev\] READY (http:\/\/[^\s]+)/.exec(buf);
      if (m?.[1]) { clearTimeout(timer); resolve(m[1]); }
    });
    child.stderr.on("data", (d) => { buf += d.toString("utf8"); });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`dev-server exited (${code}):\n${buf}`)); });
  });
  return {
    baseUrl,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

function withBrowserGlobals(
  url: string,
  opts: {
    localInit?: Record<string, string>;
    sessionInit?: Record<string, string>;
    omitPort?: boolean;
    fetchImpl: typeof fetch;
    wsUrls?: string[];
  },
) {
  const prev = {
    fetch: globalThis.fetch,
    location: (globalThis as any).location,
    localStorage: (globalThis as any).localStorage,
    sessionStorage: (globalThis as any).sessionStorage,
    document: (globalThis as any).document,
    window: (globalThis as any).window,
    history: (globalThis as any).history,
    WebSocket: (globalThis as any).WebSocket,
  };
  const local = makeMemoryStorage(opts.localInit);
  const session = makeMemoryStorage(opts.sessionInit);
  const wsUrls = opts.wsUrls ?? [];
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    readyState = 0;
    constructor(wsUrl: string) { wsUrls.push(String(wsUrl)); }
    addEventListener() {}
    close() { this.readyState = 3; }
  }
  (globalThis as any).location = makeMockLocation(url, { omitPort: opts.omitPort });
  (globalThis as any).localStorage = local;
  (globalThis as any).sessionStorage = session;
  (globalThis as any).document = makeMockDom();
  (globalThis as any).window = { scrollY: 0, addEventListener: () => {} };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).WebSocket = FakeWebSocket;
  globalThis.fetch = opts.fetchImpl;
  return {
    local,
    session,
    wsUrls,
    restore() {
      globalThis.fetch = prev.fetch;
      if (prev.location === undefined) delete (globalThis as any).location; else (globalThis as any).location = prev.location;
      if (prev.localStorage === undefined) delete (globalThis as any).localStorage; else (globalThis as any).localStorage = prev.localStorage;
      if (prev.sessionStorage === undefined) delete (globalThis as any).sessionStorage; else (globalThis as any).sessionStorage = prev.sessionStorage;
      if (prev.document === undefined) delete (globalThis as any).document; else (globalThis as any).document = prev.document;
      if (prev.window === undefined) delete (globalThis as any).window; else (globalThis as any).window = prev.window;
      if (prev.history === undefined) delete (globalThis as any).history; else (globalThis as any).history = prev.history;
      if (prev.WebSocket === undefined) delete (globalThis as any).WebSocket; else (globalThis as any).WebSocket = prev.WebSocket;
      resetState();
    },
  };
}

test("Issue #14 (1): isolated dev-server marks bootstrap isolated and refuses to leak host :3881 token while preserving explicit WXTZ_WORKSTATION_TOKEN", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-i14-home-"));
  const dataDirA = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-i14-a-"));
  const dataDirB = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-i14-b-"));
  fs.mkdirSync(path.join(fakeHome, ".wxtz-workstation"), { recursive: true });
  fs.writeFileSync(
    path.join(fakeHome, ".wxtz-workstation", "workstation-state.json"),
    JSON.stringify({ workstationToken: "host_prod_3881_secret" }),
  );
  const envNoTok: NodeJS.ProcessEnv = { ...process.env, HOME: fakeHome };
  delete envNoTok.WXTZ_WORKSTATION_TOKEN;

  const srvA = await spawnDevServer(
    ["--run-id", "issue14-test", "--port", "0", "--host", "127.0.0.1", "--data-dir", dataDirA, "--reset", "--mock-ports"],
    envNoTok,
  );
  const srvB = await spawnDevServer(
    ["--run-id", "issue14-env", "--port", "0", "--host", "127.0.0.1", "--data-dir", dataDirB, "--reset", "--mock-ports"],
    { ...process.env, HOME: fakeHome, WXTZ_WORKSTATION_TOKEN: "explicit_e2e_tok" },
  );
  try {
    const bootA = await (await fetch(`${srvA.baseUrl}/__dev/bootstrap`)).json() as any;
    assert.equal(bootA.isolated, true);
    assert.equal(bootA.runId, "issue14-test");
    assert.equal(bootA.mockPorts, true);
    const tokA = await (await fetch(`${srvA.baseUrl}/__dev/workstation-token`, {
      headers: { Authorization: `Bearer ${bootA.adminToken}` },
    })).json() as any;
    assert.deepEqual(tokA, { ok: true, token: "" });

    const bootB = await (await fetch(`${srvB.baseUrl}/__dev/bootstrap`)).json() as any;
    const tokB = await (await fetch(`${srvB.baseUrl}/__dev/workstation-token?wsPort=56942`, {
      headers: { Authorization: `Bearer ${bootB.adminToken}` },
    })).json() as any;
    assert.deepEqual(tokB, { ok: true, token: "explicit_e2e_tok" });
  } finally {
    await Promise.all([srvA.stop(), srvB.stop()]);
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(dataDirA, { recursive: true, force: true });
    fs.rmSync(dataDirB, { recursive: true, force: true });
  }
});

test("Issue #14 (2): boot() on isolated local dev origin stays local even when :3881 reports cloudEnvStage=prod", async () => {
  resetState();
  const switchEnvCalls: string[] = [];
  const wsUrls: string[] = [];
  const ctx = withBrowserGlobals("http://127.0.0.1:56686/", {
    wsUrls,
    fetchImpl: (async (input: any) => {
      const url = String(input);
      if (url.endsWith("/__dev/bootstrap")) {
        return jsonResp({
          ok: true,
          mode: "local-dev",
          apiUrl: "http://127.0.0.1:56686/wxtz-api",
          adminToken: FAKE_LOCAL_JWT,
          prodApiUrl: DEFAULT_PROD_API_URL,
          runId: "test-iso",
          mockPorts: true,
          isolated: true,
        });
      }
      if (url.includes("/__dev/workstation-token")) return jsonResp({ ok: true, token: "host_3881_prod_tok" });
      if (url === "http://127.0.0.1:3881/api/workstation/status") {
        return jsonResp({
          ok: true,
          data: {
            running: true,
            cloudEnvStage: "prod",
            config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, hasCloudToken: true },
            prodSwitchStatus: { hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
          },
        });
      }
      if (url.includes("/api/workstation/switch-env")) {
        switchEnvCalls.push(url);
        return jsonResp({ ok: true, data: { target: "prod", cloudEndpointUrl: DEFAULT_PROD_API_URL, cloudAdminToken: FAKE_PROD_JWT } });
      }
      return jsonResp({ ok: true, data: { envStage: "local" } });
    }) as typeof fetch,
  });
  try {
    await import(new URL("../console.js?issue14_isolated_boot=1", import.meta.url).href);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(switchEnvCalls, []);
    assert.equal(STATE.endpointUrl, "http://127.0.0.1:56686/wxtz-api");
    assert.equal(ctx.local.getItem(DB_MODE_STORAGE_KEY), null);
    assert.equal(computeDualEnvState().kind, "local_drill");
    assert.deepEqual(wsUrls, []);
  } finally {
    ctx.restore();
  }
});

test("Issue #14 (3): non-isolated primary :3880 origin still aligns fresh session to :3881 prod", async () => {
  resetState();
  const switchEnvBodies: any[] = [];
  const ctx = withBrowserGlobals("http://127.0.0.1:3880/", {
    fetchImpl: (async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/__dev/bootstrap")) {
        return jsonResp({
          ok: true,
          mode: "local-dev",
          apiUrl: "http://127.0.0.1:3880/wxtz-api",
          adminToken: FAKE_LOCAL_JWT,
          prodApiUrl: DEFAULT_PROD_API_URL,
          runId: "local",
          mockPorts: false,
          isolated: false,
        });
      }
      if (url.endsWith("/__dev/workstation-token")) return jsonResp({ ok: true, token: "host_3881_prod_tok" });
      if (url === "http://127.0.0.1:3881/api/workstation/status") {
        return jsonResp({
          ok: true,
          data: {
            running: true,
            cloudEnvStage: "prod",
            config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, hasCloudToken: true },
            prodSwitchStatus: { hasProdDeviceRefreshToken: true, prodEndpointLocked: true },
          },
        });
      }
      if (url === "http://127.0.0.1:3881/api/workstation/switch-env") {
        switchEnvBodies.push(init?.body ? JSON.parse(String(init.body)) : {});
        return jsonResp({
          ok: true,
          data: {
            target: "prod",
            cloudEndpointUrl: DEFAULT_PROD_API_URL,
            cloudAdminToken: FAKE_PROD_JWT,
            snapshot: { running: true, cloudEnvStage: "prod", config: { cloudEndpointUrl: DEFAULT_PROD_API_URL, prodEndpointLocked: true } },
          },
        });
      }
      return jsonResp({ ok: true, data: { envStage: "prod" } });
    }) as typeof fetch,
  });
  try {
    await import(new URL("../console.js?issue14_primary_boot=1", import.meta.url).href);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(switchEnvBodies.length, 1);
    assert.equal(switchEnvBodies[0].target, "prod");
    assert.equal(STATE.endpointUrl, DEFAULT_PROD_API_URL);
    assert.equal(ctx.local.getItem(DB_MODE_STORAGE_KEY), "prod");
  } finally {
    ctx.restore();
  }
});

test("Issue #14 (4): ?wsPort preserves saved token across bootstrap/refresh/401, fetches ?wsPort when empty, and :3880 still refreshes", async () => {
  resetState();
  const tokCalls4a: string[] = [];
  const ctx4a = withBrowserGlobals("http://127.0.0.1:56686/?wsPort=56942", {
    localInit: { [WS_TOKEN_STORAGE_KEY]: "iso_ws_token_56942" },
    fetchImpl: (async (input: any) => {
      const url = String(input);
      if (url.endsWith("/__dev/bootstrap")) {
        return jsonResp({ ok: true, mode: "local-dev", apiUrl: "http://127.0.0.1:56686/wxtz-api", adminToken: FAKE_LOCAL_JWT, prodApiUrl: DEFAULT_PROD_API_URL, isolated: true });
      }
      if (url.includes("/__dev/workstation-token")) {
        tokCalls4a.push(url);
        return jsonResp({ ok: true, token: "host_3881_tok" });
      }
      return jsonResp({ ok: false, code: "UNAUTHORIZED", message: "bad token" }, false, 401);
    }) as typeof fetch,
  });
  try {
    STATE.workstationToken = "iso_ws_token_56942";
    await bootstrapEndpoint();
    await refreshLoopbackWorkstationToken(true);
    assert.deepEqual(tokCalls4a, []);
    assert.equal(STATE.workstationToken, "iso_ws_token_56942");
    assert.equal(ctx4a.local.getItem(WS_TOKEN_STORAGE_KEY), "iso_ws_token_56942");

    await assert.rejects(() => callWorkstation("/api/workstation/status"), /bad token/);
    assert.deepEqual(tokCalls4a, []);
    assert.equal(STATE.workstationToken, "iso_ws_token_56942");
    assert.equal(ctx4a.local.getItem(WS_TOKEN_STORAGE_KEY), "iso_ws_token_56942");
  } finally {
    ctx4a.restore();
  }

  const tokCalls4c: string[] = [];
  const ctx4c = withBrowserGlobals("http://127.0.0.1:56686/?wsPort=56942", {
    fetchImpl: (async (input: any) => {
      const url = String(input);
      if (url.endsWith("/__dev/bootstrap")) {
        return jsonResp({ ok: true, mode: "local-dev", apiUrl: "http://127.0.0.1:56686/wxtz-api", adminToken: FAKE_LOCAL_JWT, prodApiUrl: DEFAULT_PROD_API_URL, isolated: true });
      }
      if (url.includes("/__dev/workstation-token")) {
        tokCalls4c.push(url);
        return jsonResp({ ok: true, token: "paired_e2e_env_tok" });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch,
  });
  try {
    await bootstrapEndpoint();
    assert.deepEqual(tokCalls4c, ["/__dev/workstation-token?wsPort=56942"]);
    assert.equal(STATE.workstationToken, "paired_e2e_env_tok");
  } finally {
    ctx4c.restore();
  }

  const tokCalls4d: string[] = [];
  const ctx4d = withBrowserGlobals("http://127.0.0.1:3880/", {
    omitPort: true,
    localInit: { [WS_TOKEN_STORAGE_KEY]: "old_3881_tok" },
    fetchImpl: (async (input: any) => {
      const url = String(input);
      if (url.endsWith("/__dev/bootstrap")) {
        return jsonResp({ ok: true, mode: "local-dev", apiUrl: "http://127.0.0.1:3880/wxtz-api", adminToken: FAKE_LOCAL_JWT, prodApiUrl: DEFAULT_PROD_API_URL, isolated: false });
      }
      if (url.includes("/__dev/workstation-token")) {
        tokCalls4d.push(url);
        return jsonResp({ ok: true, token: "fresh_3881_tok" });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch,
  });
  try {
    STATE.workstationToken = "old_3881_tok";
    await bootstrapEndpoint();
    assert.deepEqual(tokCalls4d, ["/__dev/workstation-token"]);
    assert.equal(STATE.workstationToken, "fresh_3881_tok");
    assert.equal(ctx4d.local.getItem(WS_TOKEN_STORAGE_KEY), "fresh_3881_tok");
  } finally {
    ctx4d.restore();
  }
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { createFakeEgoBin, withTempDir } from "./_helpers.ts";

async function withHttpOrigin<T>(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, url: URL) => void | Promise<void>,
  fn: (origin: string) => Promise<T>,
): Promise<T> {
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    void Promise.resolve(handler(req, res, url)).catch((err) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err));
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
}

interface MockBrowserTabSpec {
  label?: string;
  initialUrl: string;
}

function makeMultiTabVmEgoBin(
  dir: string,
  origin: string,
  stateFile: string,
  tabsSpec: MockBrowserTabSpec[],
): string {
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      tabs: tabsSpec.map((t, i) => ({
        id: `t${i + 1}`,
        label: t.label ?? "",
        url: t.initialUrl,
        gotoHistory: [] as string[],
      })),
      adoptedIds: [] as string[],
    }),
    "utf8",
  );
  return createFakeEgoBin(
    dir,
    "fake-ego-multitab.mjs",
    `
import fs from "node:fs";
import vm from "node:vm";

let src = "";
for await (const chunk of process.stdin) src += chunk.toString("utf8");
const origin = ${JSON.stringify(origin)};
const stateFile = ${JSON.stringify(stateFile)};
const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const persist = () => fs.writeFileSync(stateFile, JSON.stringify(state), "utf8");

function makePage(tabState) {
  const mkWin = () => ({
    location: {
      get href() { return tabState.url; },
      set href(v) { tabState.url = String(v); persist(); },
      get origin() { try { return new URL(tabState.url).origin; } catch { return ""; } },
      get protocol() { try { return new URL(tabState.url).protocol; } catch { return "http:"; } },
    },
    setInterval,
    clearInterval,
    setTimeout: (fn, _ms, ...a) => setTimeout(fn, 0, ...a),
    clearTimeout,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    fetch: (u, init = {}) => {
      const base = new URL(tabState.url).origin;
      if (base !== origin) {
        return Promise.reject(new TypeError("CORS blocked cross-origin fetch from " + base));
      }
      const { credentials: _c, ...rest } = init ?? {};
      return fetch(new URL(String(u), origin), rest);
    },
  });
  return {
    get label() { return tabState.label || "p1"; },
    targetId: tabState.id,
    url: async () => tabState.url,
    goto: async (u) => {
      tabState.gotoHistory.push(String(u));
      tabState.url = String(u);
      persist();
    },
    cdp: async () => ({}),
    events: async () => [],
    evaluate: async (fn, arg) => {
      const win = mkWin();
      const ctx = vm.createContext({
        window: win,
        document: {
          readyState: "complete",
          querySelectorAll: () => [],
          querySelector: () => null,
          body: { innerText: "" },
        },
        location: win.location,
        localStorage: { getItem: () => null, setItem() {} },
        HTMLElement: class {},
        getComputedStyle: win.getComputedStyle,
        Headers,
        AbortController,
        TextDecoder,
        URL,
        URLSearchParams,
        btoa,
        atob,
        setTimeout: win.setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        __arg: arg,
      });
      return await vm.runInContext("(" + fn.toString() + ")(__arg)", ctx);
    },
  };
}

const pageById = new Map(state.tabs.map((t) => [t.id, makePage(t)]));
const task = {
  pages: async () => state.tabs.filter((t) => Boolean(t.label)).map((t) => pageById.get(t.id)),
  tabs: async () => state.tabs.map((t) => ({
    ...(t.label ? { label: t.label } : {}),
    targetId: t.id,
    url: t.url,
    page: pageById.get(t.id),
  })),
  adopt: async (p) => {
    const t = state.tabs.find((item) => item.id === p.targetId);
    if (t && !t.label) {
      t.label = "p" + (state.tabs.indexOf(t) + 1);
      state.adoptedIds.push(t.id);
      persist();
    }
    return p;
  },
  finish: async () => {},
};
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runner = new AsyncFunction("listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", src);
await runner(async () => [], async () => task, async () => task, async () => task);
`,
  );
}

async function respondDeltaEndpoints(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  opts: { loggedIn: boolean; captchaOnTabCnt?: boolean; stockUp?: number; afPeekBizErr?: { code: number; msg: string } },
): Promise<void> {
  if (opts.captchaOnTabCnt && url.pathname === "/api/order/tabcnt") {
    res.writeHead(200, {
      "content-type": "application/json",
      "bdturing-verify": JSON.stringify({ subtype: "slide" }),
    });
    res.end(JSON.stringify({ code: 400012, msg: "need verify" }));
    return;
  }
  if (!opts.loggedIn) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 10008, login_code: 1, msg: "login expired" }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  if (url.pathname === "/api/order/tabcnt") {
    res.end(JSON.stringify({ code: 0, data: { stock_up: opts.stockUp ?? 2, exp_ship: 0 } }));
    return;
  }
  if (url.pathname === "/shopuser/aftersale/counts") {
    res.end(JSON.stringify({ code: 0, data: { wait_shop_audit_aggregate_count: 0 } }));
    return;
  }
  if (url.pathname === "/shopuser/power/getPackageFastTagInfo") {
    res.end(JSON.stringify({ code: 0, data: { Total: 3, ShippedCount: 3, SignedCount: 3 } }));
    return;
  }
  if (url.pathname === "/shopuser/power/getExceptionPackageAggr") {
    res.end(JSON.stringify({ code: 0, data: [] }));
    return;
  }
  if (url.pathname === "/after_sale/pc/list") {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const parsed = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>) : {};
    const orderBy = Array.isArray(parsed.order_by) ? parsed.order_by : [];
    if (opts.afPeekBizErr) {
      res.end(JSON.stringify({ code: opts.afPeekBizErr.code, st: opts.afPeekBizErr.code, msg: opts.afPeekBizErr.msg, data: { items: [] } }));
      return;
    }
    if (orderBy.length !== 1 || orderBy[0] !== "apply_time desc") {
      res.end(JSON.stringify({ code: 5199999, st: 5199999, msg: "参数错误", data: { items: [] } }));
      return;
    }
    res.end(JSON.stringify({ code: 0, data: { total: 0, items: [] } }));
    return;
  }
  res.end(JSON.stringify({ code: 0, data: { list: [], data: [], items: [], total: 0 } }));
}

test("runDeltaProbe stays non-disruptive while logged out on login URL, then auto-recovers once another tab logs in", async () => {
  let loggedIn = false;
  await withTempDir("wxtz-auth-rec-1-", async (dir) => {
    await withHttpOrigin(
      (req, res, url) => respondDeltaEndpoints(req, res, url, { loggedIn, stockUp: 4 }),
      async (origin) => {
        const stateFile = path.join(dir, "browser-state.json");
        const egoBin = makeMultiTabVmEgoBin(dir, origin, stateFile, [
          { label: "p1", initialUrl: `${origin}/login/common` },
        ]);
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });

        const snapLoggedOut = await transport.runDeltaProbe!();
        assert.equal(snapLoggedOut.ok, false);
        assert.equal(snapLoggedOut.authRedirected, true);
        const stateAfterLoggedOut = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          tabs: Array<{ url: string; gotoHistory: string[] }>;
        };
        assert.equal(
          stateAfterLoggedOut.tabs[0]!.gotoHistory.length,
          0,
          "must not reload or navigate the login page while user has not logged in yet",
        );

        loggedIn = true;
        const snapRecovered = await transport.runDeltaProbe!();
        assert.equal(snapRecovered.ok, true);
        assert.equal(snapRecovered.authRedirected, false);
        assert.equal(snapRecovered.stockUpOrders, 4);
        const stateAfterRecovered = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          tabs: Array<{ url: string; gotoHistory: string[] }>;
        };
        assert.equal(stateAfterRecovered.tabs[0]!.gotoHistory.length, 1);
        assert.match(stateAfterRecovered.tabs[0]!.url, /\/ffa\/morder\/order\/list\?tab=stock_up$/);
      },
    );
  });
});

test("runDeltaProbe adopts an already logged-in sibling tab in the same task space without reloading the login tab", async () => {
  await withTempDir("wxtz-auth-rec-2-", async (dir) => {
    await withHttpOrigin(
      (req, res, url) => respondDeltaEndpoints(req, res, url, { loggedIn: true, stockUp: 7 }),
      async (origin) => {
        const stateFile = path.join(dir, "browser-state.json");
        const egoBin = makeMultiTabVmEgoBin(dir, origin, stateFile, [
          { label: "p1", initialUrl: `${origin}/login/common` },
          { initialUrl: `${origin}/ffa/morder/order/list?tab=stock_up` },
        ]);
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });

        const snap = await transport.runDeltaProbe!();
        assert.equal(snap.ok, true);
        assert.equal(snap.authRedirected, false);
        assert.equal(snap.stockUpOrders, 7);
        const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          tabs: Array<{ id: string; gotoHistory: string[] }>;
          adoptedIds: string[];
        };
        assert.deepEqual(state.adoptedIds, ["t2"]);
        assert.equal(state.tabs[0]!.gotoHistory.length, 0);
      },
    );
  });
});

test("probeRiskRecovery keeps cross-origin login page intact on auto-probe and recovers when humanConfirmed is true", async () => {
  await withTempDir("wxtz-auth-rec-3-", async (dir) => {
    await withHttpOrigin(
      (req, res, url) => respondDeltaEndpoints(req, res, url, { loggedIn: true, stockUp: 1 }),
      async (origin) => {
        const stateFile = path.join(dir, "browser-state.json");
        const egoBin = makeMultiTabVmEgoBin(dir, origin, stateFile, [
          { label: "p1", initialUrl: "https://account.jinritemai.com/oauth/login" },
        ]);
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
        const egoDriver = new DoudianEgoCdpDriver({ transport });
        const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
        const engine = new WorkstationAutopilotEngine({
          adapter,
          egoDriver,
          initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
        });
        try {
          await engine.runDeltaProbe();
          assert.equal(engine.getSnapshot().riskPaused?.kind, "auth_expired");
          const autoRes = await engine.probeRiskRecovery();
          assert.equal(autoRes.recovered, false);
          assert.equal(autoRes.reason, "auth_expired");
          const stateAfterAuto = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
            tabs: Array<{ gotoHistory: string[] }>;
          };
          assert.equal(stateAfterAuto.tabs[0]!.gotoHistory.length, 0);

          const manualRes = await engine.probeRiskRecovery({ humanConfirmed: true });
          assert.equal(manualRes.recovered, true);
          assert.equal(engine.getSnapshot().riskPaused, undefined);
          const stateAfterManual = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
            tabs: Array<{ url: string; gotoHistory: string[] }>;
          };
          assert.equal(stateAfterManual.tabs[0]!.gotoHistory.length, 1);
          assert.match(stateAfterManual.tabs[0]!.url, /\/ffa\/morder\/order\/list\?tab=stock_up$/);
        } finally {
          engine.dispose();
        }
      },
    );
  });
});

test("runDeltaProbe never navigates over a captcha triggered during login cookie revalidation", async () => {
  await withTempDir("wxtz-auth-rec-4-", async (dir) => {
    await withHttpOrigin(
      (req, res, url) => respondDeltaEndpoints(req, res, url, { loggedIn: true, captchaOnTabCnt: true }),
      async (origin) => {
        const stateFile = path.join(dir, "browser-state.json");
        const egoBin = makeMultiTabVmEgoBin(dir, origin, stateFile, [
          { label: "p1", initialUrl: `${origin}/login/common` },
        ]);
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });

        const snap = await transport.runDeltaProbe!({ forceRevalidateAuth: true });
        assert.equal(snap.ok, false);
        assert.equal(snap.captchaDetected, true);
        assert.equal(snap.authRedirected, false);
        const state = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          tabs: Array<{ gotoHistory: string[] }>;
        };
        assert.equal(state.tabs[0]!.gotoHistory.length, 0);
      },
    );
  });
});

test("captureMultiplexedSweep and probeOnlinePostDom recover from stuck login URL when cookies are valid", async () => {
  await withTempDir("wxtz-auth-rec-5-", async (dir) => {
    await withHttpOrigin(
      (req, res, url) => respondDeltaEndpoints(req, res, url, { loggedIn: true }),
      async (origin) => {
        const stateFile = path.join(dir, "browser-state.json");
        const egoBin = makeMultiTabVmEgoBin(dir, origin, stateFile, [
          { label: "p1", initialUrl: `${origin}/login/common` },
        ]);
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });

        const sweep = await transport.captureMultiplexedSweep!({ lookbackDays: 7 });
        assert.equal(sweep.authRedirected, false);
        assert.equal(sweep.captchaDetected, false);

        const stateReset = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
          tabs: Array<{ url: string; gotoHistory: string[] }>;
        };
        stateReset.tabs[0]!.url = `${origin}/login/common`;
        stateReset.tabs[0]!.gotoHistory = [];
        fs.writeFileSync(stateFile, JSON.stringify(stateReset), "utf8");

        const locators = loadEffectiveLocators(path.join(dir, "locators.json")).writers.onlinePost;
        const domProbe = await transport.probeOnlinePostDom!({ locators });
        assert.equal(domProbe.authRedirected, false);
        assert.match(domProbe.finalUrl, /\/ffa\/morder\/logistics\/online-post/);
      },
    );
  });
});

test("probeRiskRecovery surfaces failing endpoint code and message when delta probe returns non-zero biz error", async () => {
  await withTempDir("wxtz-auth-rec-6-", async (dir) => {
    await withHttpOrigin(
      (req, res, url) => respondDeltaEndpoints(req, res, url, { loggedIn: true, afPeekBizErr: { code: 5199999, msg: "参数错误" } }),
      async (origin) => {
        const stateFile = path.join(dir, "browser-state.json");
        const egoBin = makeMultiTabVmEgoBin(dir, origin, stateFile, [
          { label: "p1", initialUrl: `${origin}/ffa/morder/order/list?tab=stock_up` },
        ]);
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
        const egoDriver = new DoudianEgoCdpDriver({ transport });
        const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
        const engine = new WorkstationAutopilotEngine({
          adapter,
          egoDriver,
          initialConfig: { autopilotEnabled: true, autoResumeAfterVerify: true },
          initialRiskPaused: {
            kind: "auth_expired",
            reason: "AUTH_EXPIRED",
            pausedAt: Date.now() - 5_000,
          },
        });
        try {
          const res = await engine.probeRiskRecovery({ humanConfirmed: true });
          assert.equal(res.recovered, false);
          assert.equal(res.reason, "probe_unavailable (afPeek(code=5199999:参数错误))");
        } finally {
          engine.dispose();
        }
      },
    );
  });
});

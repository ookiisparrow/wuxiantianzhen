import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { startDoudianDigitalTwin } from "../../../../scripts/sim/doudianDigitalTwin.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { assertLiveDoudianWriteAllowed, DEFAULT_OUTBOUND_RATE_BUDGET, DoudianOutboundLimiter, isLoopbackHttpUrl, OUTBOUND_RATE_WINDOW_GUARD_MS, redactSensitiveText, RiskForensicsStore, sanitizeDoudianUrlPath } from "../ego/riskForensics.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { createFakeEgoBin, makeDeltaProbe, makeDraftSpec, makeMockAdapter, makeTransport, withTempDir, withTestBrowserLock, withWorkstationServer } from "./_helpers.ts";

interface WireHit { ts: number; method: string; path: string; }

class FakeBrowserWindow {
  [key: string]: unknown;
  readonly origin: string;
  readonly hits: WireHit[];
  location: { href: string; origin: string; protocol: string };
  setInterval = setInterval; clearInterval = clearInterval; setTimeout = setTimeout;
  getComputedStyle = () => ({ display: "block", visibility: "visible", opacity: "1" });
  fetch: (u: string, init?: Record<string, unknown>) => Promise<Response>;

  constructor(origin: string, hits: WireHit[], href = `${origin}/ffa/morder/order/list?tab=stock_up`) {
    this.origin = origin;
    this.hits = hits;
    this.location = { href, origin, protocol: new URL(origin).protocol };
    this.fetch = async (u: string, init: Record<string, unknown> = {}) => {
      const abs = new URL(String(u), origin);
      const { credentials: _c, ...rest } = init ?? {};
      this.hits.push({ ts: Date.now(), method: String(rest.method || "GET").toUpperCase(), path: abs.pathname });
      return fetch(abs, rest as RequestInit);
    };
  }
}

async function runInFakeWindow<T>(win: FakeBrowserWindow, body: string): Promise<T> {
  const fakeDocument = { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } };
  const noopLocalStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  class FakeHTMLElement {}
  const ctx = vm.createContext({
    window: win, document: fakeDocument, location: win.location, localStorage: noopLocalStorage,
    HTMLElement: FakeHTMLElement, getComputedStyle: win.getComputedStyle,
    Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return vm.runInContext(`(async () => {\n${body}\n})()`, ctx) as Promise<T>;
}

function maxInSlidingWindow(ts: number[], windowMs: number): number {
  const sorted = [...ts].sort((a, b) => a - b);
  let best = 0, lo = 0;
  for (let hi = 0; hi < sorted.length; hi++) {
    while (sorted[hi]! - sorted[lo]! >= windowMs) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

test("P0-1: Local-DB write firewall pins data provenance across mid-run Test->Live flip", async () => {
  const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
  const LIVE_DB = "https://cloud1-d8g0zdtwsc86f0ed8-1557746601.ap-shanghai.app.tcloudbase.com/wxtz-api";

  await withTempDir("wxtz-p0-fw-", async (tmpDir) => {
    const logFile = path.join(tmpDir, "ego-calls.jsonl");
    const fakeBin = createFakeEgoBin(tmpDir, "ego-browser", `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  const pm = /const __P = \\([\\s\\S]*?\\)\\("([A-Za-z0-9+/=]*)"\\);/.exec(s);
  const oid = (pm ? JSON.parse(Buffer.from(pm[1], "base64").toString("utf8")).targetOid : "") || "";
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cancelOid: oid }) + "\\n");
  if (out) fs.writeFileSync(out, JSON.stringify({ outcome: "cancelled", detail: "fake cancelled " + oid }));
});
`);

    let engineRef: WorkstationAutopilotEngine | undefined;
    const cloudCalls: Array<{ endpoint: string; action: string }> = [];
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin, persistentSession: false, doudianOrigin: "https://fxg.jinritemai.com",
      getCloudEndpointUrl: () => {
        const active = engineRef?.getActiveRunCloudEndpointUrl();
        return active && isLoopbackHttpUrl(active) ? active : (engineRef?.getConfig().cloudEndpointUrl ?? "");
      },
    });
    const egoDriver = new DoudianEgoCdpDriver({ transport });
    const cloud = {
      async invoke(action: string) {
        cloudCalls.push({ endpoint: engineRef!.getConfig().cloudEndpointUrl, action });
        if (action === "admin.overview") {
          engineRef!.updateConfig({ cloudEndpointUrl: LIVE_DB });
          return { aftersaleCases: [{ packageId: "pkg_local_test_1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6941000000000000777"], trackingNo: "YD_LOCAL" }] };
        }
        return {};
      },
    };
    const adapter = makeMockAdapter({
      async pullOrdersAndAftersales() {
        return { highRiskMakingRefunds: [], captureMetrics: {}, committedSummary: { cancelPickupPendingPackageIds: ["pkg_local_test_1"] } };
      },
    });
    const engine = new WorkstationAutopilotEngine({
      adapter: adapter as never, egoDriver, cloud: cloud as never, doudianOrigin: "https://fxg.jinritemai.com",
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", syncMode: "page_json", autoCancelUnpickedRefunds: true },
    });
    engineRef = engine;
    try {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim() : "", "", "local-DB rows must NEVER trigger live Doudian cancel_pickup after mid-run flip");
      assert.deepEqual(cloudCalls.map((c) => c.action), ["admin.overview"], "receipt must NEVER be written to LIVE DB after mid-run flip");
    } finally { engine.dispose(); }
  });
});

test("P0-2 & P0-3: engine.stop() halts queued writes and active riskPaused blocks all Doudian writes (engine + HTTP)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const cloneCalls: string[] = [];

  await withWorkstationServer({
    dispatchCheckpointPath: null, incidentsDir: null, doudianOrigin: "http://127.0.0.1:3905",
    initialConfig: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
    transport: makeTransport({
      async runDeltaProbe() { return makeDeltaProbe({ ok: false, captchaDetected: true, reason: "CAPTCHA_REQUIRED" }); },
      async executeCloneListing({ spec }) {
        cloneCalls.push(spec.skuCode);
        if (first) { first = false; await gate; }
        return {
          ok: true, mode: "SaveDraft",
          readback: { title: spec.title, skuCodes: spec.skus.map((x) => x.skuCode), pricesFen: spec.skus.map((x) => x.priceFen), stocks: spec.skus.map((x) => x.initialSafeStock) },
          checkPassed: true, checkMessages: [],
        };
      },
      async executeStockDrawerUpdate() { throw new Error("should not execute"); },
      async executeOnlinePostGroup() { throw new Error("should not execute"); },
      async executeAddressModalPrefill() { throw new Error("should not execute"); },
      async cancelOnlinePostPickup() { throw new Error("should not execute"); },
    }),
  }, async ({ ws, req }) => {
    ws.taskQueue.enqueue({ kind: "create_product", payload: { spec: makeDraftSpec("TZ-STOP-01") }, idempotencyKey: "stop-a" });
    ws.taskQueue.enqueue({ kind: "create_product", payload: { spec: makeDraftSpec("TZ-STOP-02") }, idempotencyKey: "stop-b" });
    const drainP = ws.taskQueue.drain();
    for (let i = 0; i < 50 && cloneCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(cloneCalls.length, 1);

    ws.engine.stop();
    assert.equal(ws.taskQueue.getSnapshot().breakerState, "paused_manual");
    release();
    await drainP;
    await new Promise((r) => setTimeout(r, 150));

    assert.deepEqual(cloneCalls, ["TZ-STOP-01"], "no queued write may start after engine.stop()");
    assert.equal(ws.taskQueue.getSnapshot().counts.queued, 1);

    await ws.engine.runDeltaProbe();
    const pausedSnap = ws.engine.getSnapshot();
    assert.ok(pausedSnap.riskPaused, "captcha probe sets riskPaused");
    const incidentIdBefore = pausedSnap.riskPaused.incidentId;

    await assert.rejects(() => ws.engine.createProductFromTemplate(makeDraftSpec("TZ-RISK-01")), /RISK_PAUSED/);
    await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), /RISK_PAUSED/);
    await assert.rejects(() => ws.engine.runSafeStockCruise(), /RISK_PAUSED/);
    await assert.rejects(() => ws.engine.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "W01" }), /RISK_PAUSED/);
    assert.deepEqual(cloneCalls, ["TZ-STOP-01"], "zero writes issued while riskPaused");
    assert.equal(ws.engine.getSnapshot().riskPaused?.incidentId, incidentIdBefore, "blocked writes must not overwrite or duplicate forensic incidents");

    const httpCreate = await req("/api/workstation/create-product", { body: { spec: makeDraftSpec("TZ-RISK-HTTP") } });
    assert.equal(httpCreate.status, 409);
    assert.equal(((await httpCreate.json()) as { code?: string }).code, "RISK_PAUSED");
    assert.equal((await req("/api/workstation/dispatch", { body: { mode: "full_auto" } })).status, 409);
    assert.equal((await req("/api/workstation/sync-stock", { body: {} })).status, 409);
  });
});

test("P1-4a & P1-5a: Export Center binary download honors in-page rate slot against live Digital Twin Auto-WAF", async () => {
  const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: 0 });
  try {
    await fetch(`${twin.origin}/__chaos/config`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoWaf: { enabled: true, maxReqPer10s: 6, maxReqPer60s: 25, maxHeavyGoodsPer60s: 4, crossEndpointContagionMs: 180_000 } }),
    });
    const hits: WireHit[] = [];
    const win = new FakeBrowserWindow(twin.origin, hits);
    const nowSec = Math.floor(Date.now() / 1000);
    const snippet = buildExportTriggerScriptSnippet({
      reportKind: "orders", startSec: nowSec - 86400, endSec: nowSec, saveDir: "/tmp/x", inPageRateOpts: { ...DEFAULT_OUTBOUND_RATE_BUDGET },
    });
    const results: Array<{ status?: string }> = [];
    for (let i = 0; i < 2; i++) results.push(await runInFakeWindow<{ status?: string }>(win, `return await ${snippet};`));

    const apiHits = hits.filter((h) => !h.path.startsWith("/ffa/"));
    const max10 = maxInSlidingWindow(apiHits.map((h) => h.ts), 10_000);
    const rlState = ((win as any)[Symbol.for("app.net.state.v1")]?.rateLimiter ?? win.__wxtzRateLimiter) as { timestamps: number[] };
    assert.equal(rlState.timestamps.length, apiHits.length, "every wire request including binary download must take a rate slot");
    assert.ok(max10 <= DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s, `10s wire rate exceeded budget: ${max10}`);
    assert.equal(results[0]?.status, "downloaded");
    assert.equal(results[1]?.status, "downloaded", "second back-to-back export must complete without tripping Auto-WAF");
  } finally { await twin.close(); }
});

test("P1-4b/4c/4d & P1-5b: createEgoCliTransport enforces Node limiter after session queue, across navigations, on all methods, and in WXTZ_SIM_ONLY=1", async () => {
  await withTempDir("wxtz-p1-lim-", async (tmpDir) => {
    const spawnLog = path.join(tmpDir, "spawns.log"), scriptCapture = path.join(tmpDir, "sim-script.js");
    const fakeBin = createFakeEgoBin(tmpDir, "fake-ego.mjs", `
import fs from "node:fs";
let src = ""; process.stdin.setEncoding("utf8"); for await (const c of process.stdin) src += c;
const started = Date.now();
if (process.env.WXTZ_TEST_CAPTURE) fs.writeFileSync(process.env.WXTZ_TEST_CAPTURE, src, "utf8");
const logFile = process.env.WXTZ_TEST_SPAWN_LOG;
const count = logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
if (logFile) fs.appendFileSync(logFile, String(started) + "\\n");
if (count === 0 && Number(process.env.WXTZ_TEST_FIRST_MS || 0) > 0) await new Promise((r) => setTimeout(r, Number(process.env.WXTZ_TEST_FIRST_MS)));
const m = /fs\\.writeFileSync\\("([^"]*wxtz-ego-res-[^"]*\\.json)"/.exec(src);
if (m) {
  const deltaJson = process.env.WXTZ_TEST_RATE_DELTA ? JSON.parse(process.env.WXTZ_TEST_RATE_DELTA) : null;
  fs.writeFileSync(m[1], JSON.stringify({
    ok: true, checkedAt: started, durationMs: 1, authRedirected: false, captchaDetected: false,
    stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, parcelTotal: 0, parcelAnomalyCount: 0,
    pageUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post", finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
    responses: [], foundSelectors: ["orderSearchInput"], missingSelectors: [], visibleRowCount: 0, readyForSmsInput: true,
    ...(deltaJson ? { _forensics: { flightLog: [], rateDelta: deltaJson } } : {}),
  }), "utf8");
}
`);

    const prevSim = process.env.WXTZ_SIM_ONLY, prevOrigin = process.env.WXTZ_DOUDIAN_ORIGIN;
    try {
      process.env.WXTZ_SIM_ONLY = "1"; process.env.WXTZ_DOUDIAN_ORIGIN = "http://127.0.0.1:3905"; process.env.WXTZ_TEST_CAPTURE = scriptCapture;
      delete process.env.WXTZ_TEST_SPAWN_LOG; delete process.env.WXTZ_TEST_FIRST_MS; delete process.env.WXTZ_TEST_RATE_DELTA;

      const simTransport = createEgoCliTransport({ egoBinPath: fakeBin, persistentSession: false, doudianOrigin: "http://127.0.0.1:3905" });
      await simTransport.runDeltaProbe!();
      const cfgMatch = /const _NET_RATE_CFG = \{[^}]*\}/.exec(fs.readFileSync(scriptCapture, "utf8"));
      assert.ok(cfgMatch, "_NET_RATE_CFG must be embedded in generated script");
      assert.match(cfgMatch[0], /maxPer10s:\s*6\b/);
      assert.match(cfgMatch[0], /maxPer60s:\s*25\b/);
      assert.match(cfgMatch[0], /maxHeavyGoodsPer60s:\s*4\b/);

      const now = Date.now();
      process.env.WXTZ_TEST_RATE_DELTA = JSON.stringify({ timestamps: [now - 50, now - 10], heavyTimestamps: [] });
      const seedTransport = createEgoCliTransport({ egoBinPath: fakeBin, persistentSession: false, doudianOrigin: "http://127.0.0.1:3905", rateBudget: { maxPer10s: 6, maxPer60s: 25, maxHeavyGoodsPer60s: 4 } });
      await seedTransport.runDeltaProbe!();
      delete process.env.WXTZ_TEST_RATE_DELTA;
      await seedTransport.runDeltaProbe!();
      const seedMatch = /const _NET_RATE_SEED = \{\s*timestamps:\s*(\[[^\]]*\])/.exec(fs.readFileSync(scriptCapture, "utf8"));
      assert.ok(seedMatch, "_NET_RATE_SEED must be injected into subsequent script");
      const seededTs = JSON.parse(seedMatch[1]!) as number[];
      assert.ok(seededTs.includes(now - 50) && seededTs.includes(now - 10), "Node limiter must propagate prior in-page rateDelta into fresh realms");

      delete process.env.WXTZ_TEST_CAPTURE; process.env.WXTZ_TEST_SPAWN_LOG = spawnLog; process.env.WXTZ_TEST_FIRST_MS = "1500";
      const queuedTransport = createEgoCliTransport({
        egoBinPath: fakeBin, spaceName: `wxtz-reg-queue-${Date.now()}`, doudianOrigin: "http://127.0.0.1:3905",
        rateBudget: { maxPer10s: 2, maxPer60s: 25, maxHeavyGoodsPer60s: 4 },
      });
      await Promise.all([
        queuedTransport.runDeltaProbe!(),
        queuedTransport.probeOnlinePostDom!({ locators: { pageUrl: "http://127.0.0.1:3905/ffa/morder/logistics/online-post" } as never }),
        withTestBrowserLock((lockToken) => queuedTransport.executeAddressModalPrefill({
          input: { alias: "D1-W01", contactPhone: "13800000000", province: "浙江省", city: "嘉兴市", district: "南湖区", detail: "测试地址", smartFillLine: "D1-W01 13800000000 浙江省嘉兴市南湖区测试地址", dryRunCloseModal: true },
          locators: { pageUrl: "http://127.0.0.1:3905/ffa/morder/logistics/address" } as never,
          lockToken,
        })),
        queuedTransport.runDeltaProbe!(),
      ]);
      const starts = fs.readFileSync(spawnLog, "utf8").trim().split("\n").map(Number);
      assert.equal(starts.length, 4);
      const max10 = maxInSlidingWindow(starts, 10_000);
      assert.ok(max10 <= 2, `Node limiter allowed ${max10} scripts inside 10s window (budget 2)`);
    } finally {
      if (prevSim === undefined) delete process.env.WXTZ_SIM_ONLY; else process.env.WXTZ_SIM_ONLY = prevSim;
      if (prevOrigin === undefined) delete process.env.WXTZ_DOUDIAN_ORIGIN; else process.env.WXTZ_DOUDIAN_ORIGIN = prevOrigin;
      for (const k of ["WXTZ_TEST_CAPTURE", "WXTZ_TEST_SPAWN_LOG", "WXTZ_TEST_FIRST_MS", "WXTZ_TEST_RATE_DELTA"]) delete process.env[k];
    }
  });
});

test("P1-6: Blackbox redaction covers JSON tokens, multi-cookie headers, CSRF, +86/86 phones, URL paths & persisted incidents", async () => {
  const textCases: Array<[string, string]> = [
    ['{"token":"sk_live_ABCDEF123456"}', "sk_live_ABCDEF123456"],
    ['body={"__token":"tok_SECRET_9988"}', "tok_SECRET_9988"],
    ['{"msToken": "msTok_ZZZ111222333"}', "msTok_ZZZ111222333"],
    ["Cookie: sessionid=sess_AAA111; sid_tt=sidtt_BBB222", "sidtt_BBB222"],
    ["set-cookie sessionid=sess_CCC333; path=/", "sess_CCC333"],
    ["passport_csrf_token=csrf_DDD444", "csrf_DDD444"],
    ["x-secsdk-csrf-token: 0001000000017a8bSECRETCSRF", "SECRETCSRF"],
    ["收件人电话 +8613812345678", "13812345678"],
    ["tel=8613812345678", "13812345678"],
    ["url=https%3A%2F%2Ffxg.jinritemai.com%2Fapi%3F__token%3Dtok_ENC_777", "tok_ENC_777"],
  ];
  for (const [input, secret] of textCases) {
    const out = redactSensitiveText(input);
    assert.equal(out.includes(secret), false, `redactSensitiveText leaked ${secret} from ${input} -> ${out}`);
  }
  assert.equal(redactSensitiveText("order=6926100100001090012 tel=+8613812345678").includes("6926100100001090012"), true, "19-digit Doudian order ID must remain intact");

  const urlCases: Array<[string, string]> = [
    ["/api/user/13812345678/detail?x=1", "13812345678"],
    ["/api/order/searchlist?page=0&_signature=_02B4Z6wo00SIG_SECRET", "SIG_SECRET"],
    ["/api/order/searchlist?sessionid=sess_EEE555", "sess_EEE555"],
    ["/api/x?csrftoken=csrf_FFF666", "csrf_FFF666"],
    ["/api/x?filter=%7B%22post_tel%22%3A%22%2B8613812345678%22%7D", "13812345678"],
  ];
  for (const [input, secret] of urlCases) {
    const out = sanitizeDoudianUrlPath(input);
    assert.equal(out.includes(secret) || decodeURIComponent(out).includes(secret), false, `sanitizeDoudianUrlPath leaked ${secret} -> ${out}`);
  }

  await withTempDir("wxtz-p1-redact-", (dir) => {
    const store = new RiskForensicsStore({ incidentsDir: dir });
    store.recordFlight({ ts: Date.now(), method: "GET", path: "/api/user/13812345678/detail?_signature=SIG_SECRET", status: 200, durationMs: 1, riskKind: "ok" });
    store.recordIncident({
      kind: "captcha", reason: 'CAPTCHA_REQUIRED body={"token":"sk_live_ABCDEF123456"} Cookie: sessionid=a; sid_tt=sidtt_BBB222',
      triggerPhase: "dispatching", recentLogs: [{ ts: Date.now(), level: "info", text: "收件人 +8613812345678" }], config: {},
    });
    const blobs: string[] = [];
    for (const d of fs.readdirSync(dir)) {
      const p = path.join(dir, d);
      if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p)) blobs.push(fs.readFileSync(path.join(p, f), "utf8"));
      else blobs.push(fs.readFileSync(p, "utf8"));
    }
    const allDisk = blobs.join("\n");
    for (const secret of ["sk_live_ABCDEF123456", "sidtt_BBB222", "13812345678", "SIG_SECRET"]) {
      assert.equal(allDisk.includes(secret), false, `persisted incident file leaked ${secret}`);
    }
  });
});

test("P2-7 & P2-8: Loopback variants are blocked by write firewall and malformed incident JSON never breaks listRecentIncidents", async () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "0.0.0.0", "[::1]", "[::]", "[::ffff:127.0.0.1]", "localhost", "localhost.", "dev.localhost."]) {
    const url = `http://${host}:3880/wxtz-api`;
    assert.equal(isLoopbackHttpUrl(url), true, `${url} must be detected as loopback`);
    assert.throws(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: url, doudianOrigin: "https://fxg.jinritemai.com", action: "dispatch_submit" }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
  }
  await withTempDir("wxtz-p2-corrupt-", (dir) => {
    const store = new RiskForensicsStore({ incidentsDir: dir });
    const good = store.recordIncident({ kind: "captcha", reason: "CAPTCHA_REQUIRED", triggerPhase: "idle", recentLogs: [], config: {} });
    const dayDir = path.join(dir, fs.readdirSync(dir).find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))!);
    fs.writeFileSync(path.join(dayDir, "inc_9999999999999_badshape.json"), JSON.stringify({ incidentId: "inc_9999999999999_badshape", triggeredAt: 9999999999999, recentRequests: {} }));
    fs.writeFileSync(path.join(dayDir, "inc_9999999999998_broken.json"), "{not-valid-json");

    const listed = new RiskForensicsStore({ incidentsDir: dir }).listRecentIncidents(10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.incidentId, good.incidentId);
  });
});

test("Rate-limiter guard band keeps Node and in-page bursts strictly outside inclusive 10s boundaries", async () => {
  assert.equal(OUTBOUND_RATE_WINDOW_GUARD_MS, 350);

  const t0 = 1_770_000_000_000;
  let clock = t0;
  const nodeLimiter = new DoudianOutboundLimiter(
    { maxPer10s: 2, maxPer60s: 10, maxHeavyGoodsPer60s: 5 },
    { nowFn: () => clock, sleepFn: async (ms: number) => { clock += ms; } },
  );
  const first = await nodeLimiter.acquire("/api/order/searchlist");
  const second = await nodeLimiter.acquire("/api/order/searchlist");
  assert.equal(first.waitedMs, 0);
  assert.equal(second.waitedMs, 0);
  assert.equal(nodeLimiter.checkDelayMs("/api/order/searchlist", t0 + 10_000), OUTBOUND_RATE_WINDOW_GUARD_MS + 1);
  assert.equal(nodeLimiter.checkDelayMs("/api/order/searchlist", t0 + 10_000 + OUTBOUND_RATE_WINDOW_GUARD_MS), 1);

  const third = await nodeLimiter.acquire("/api/order/searchlist");
  assert.equal(third.waitedMs, 10_000 + OUTBOUND_RATE_WINDOW_GUARD_MS + 1);
  assert.ok(third.tokenTs! - first.tokenTs! > 10_000 + OUTBOUND_RATE_WINDOW_GUARD_MS);

  const single = new DoudianOutboundLimiter({ maxPer10s: 2, maxPer60s: 1, maxHeavyGoodsPer60s: 1 }, { nowFn: () => t0 });
  await single.acquire("/api/order/searchlist");
  assert.equal(single.exportState(t0 + 60_000 + OUTBOUND_RATE_WINDOW_GUARD_MS).timestamps.length, 1, "60s blocking entry retained across guard band");
  assert.equal(single.checkDelayMs("/api/order/searchlist", t0 + 60_000 + OUTBOUND_RATE_WINDOW_GUARD_MS), 1);
  assert.equal(single.getWindowCounts(t0 + 60_000).reqLast60s, 0, "getWindowCounts keeps exact 60s metric");

  const snippet = buildInPageRiskFetchSnippet({ maxPer10s: 2, maxPer60s: 10, maxHeavyGoodsPer60s: 5 });
  assert.match(snippet, new RegExp(`const _NET_RATE_CFG = \\{[^}]*\\};\\nconst _NET_RATE_GUARD_MS = ${OUTBOUND_RATE_WINDOW_GUARD_MS};`));

  let pageClock = t0;
  const pageWin: Record<string, unknown> = { location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list", origin: "https://fxg.jinritemai.com" } };
  const fakeDate = Object.assign(function (...args: unknown[]) { return new Date(...(args as [])); }, { now: () => pageClock });
  const pageCtx = vm.createContext({
    window: pageWin,
    document: { querySelectorAll: () => [] },
    location: pageWin.location,
    localStorage: { getItem: () => null, setItem() {} },
    HTMLElement: class {},
    Date: fakeDate,
    URL,
    setTimeout: (fn: () => void, ms = 0) => { pageClock += Math.max(0, ms); fn(); return 0; },
    clearTimeout() {},
  });
  const recorded = await vm.runInContext(`(async () => {\n${snippet}\nawait acquireInPageRateSlot("/api/order/searchlist");\nawait acquireInPageRateSlot("/api/order/searchlist");\nawait acquireInPageRateSlot("/api/order/searchlist");\nreturn (window[Symbol.for("app.net.state.v1")]?.rateLimiter ?? window.__wxtzRateLimiter).timestamps.slice();\n})()`, pageCtx) as number[];
  assert.equal(recorded.length, 3);
  assert.equal(recorded[2]! - recorded[0]!, 10_000 + OUTBOUND_RATE_WINDOW_GUARD_MS + 1);
  assert.ok(maxInSlidingWindow(recorded, 10_000 + 1) <= 2, "in-page bursts stay strictly outside inclusive 10s window");
});


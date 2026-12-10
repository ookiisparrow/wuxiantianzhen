import assert from "node:assert/strict";
import fs from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_DOUDIAN_GOLDEN_TEMPLATE } from "@wxtz/shared";
import { startDoudianDigitalTwin } from "../../../../scripts/sim/doudianDigitalTwin.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import {
  assertLiveDoudianWriteAllowed,
  DEFAULT_OUTBOUND_RATE_BUDGET,
  isLoopbackHttpUrl,
  redactSensitiveText,
  RiskForensicsStore,
  sanitizeDoudianUrlPath,
} from "../ego/riskForensics.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { createWorkstationServer } from "../server.ts";

interface WireHit {
  ts: number;
  method: string;
  path: string;
}

class FakeBrowserWindow {
  [key: string]: unknown;
  readonly origin: string;
  readonly hits: WireHit[];
  location: { href: string; origin: string; protocol: string };
  setInterval = setInterval;
  clearInterval = clearInterval;
  setTimeout = setTimeout;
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
  const fakeDocument = {
    readyState: "complete",
    querySelectorAll: () => [],
    querySelector: () => null,
    body: { innerText: "" },
  };
  // Intentionally no-op localStorage so tests prove Node<->in-page seeding without relying on storage alone
  const noopLocalStorage = { getItem: () => null, setItem() {}, removeItem() {} };
  class FakeHTMLElement {}
  // eslint-disable-next-line no-new-func
  const fn = new Function(
    "window",
    "document",
    "location",
    "localStorage",
    "HTMLElement",
    "getComputedStyle",
    `return (async () => {\n${body}\n})();`,
  );
  return fn(win, fakeDocument, win.location, noopLocalStorage, FakeHTMLElement, win.getComputedStyle) as Promise<T>;
}

function maxInSlidingWindow(ts: number[], windowMs: number): number {
  const sorted = [...ts].sort((a, b) => a - b);
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < sorted.length; hi++) {
    while (sorted[hi]! - sorted[lo]! >= windowMs) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

function makeDraftSpec(sku: string) {
  return {
    skuCode: sku,
    templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
    leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    title: "原创手工钩织毛线momo小花挂件包包挂饰",
    mainImagePaths: [],
    detailImagePaths: [],
    shipMode: { kind: "presale" as const, days: 5 },
    skus: [{ specLabel: "常规款", skuCode: sku, priceFen: 5800, initialSafeStock: 6 }],
    publishAction: "save_draft" as const,
  };
}

test("P0-1: Local-DB write firewall pins data provenance across mid-run Test->Live flip", async () => {
  const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
  const LIVE_DB = "https://gengduomi-d2gx44r3jda1fb1c4-1440904924.ap-shanghai.app.tcloudbase.com/wxtz-api";

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p0-fw-"));
  const logFile = path.join(tmpDir, "ego-calls.jsonl");
  const fakeBin = path.join(tmpDir, "ego-browser");
  fs.writeFileSync(
    fakeBin,
    `#!${process.execPath}
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  const oid = (s.match(/const TARGET_OID = "([^"]*)"/) || [])[1] || "";
  fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cancelOid: oid }) + "\\n");
  if (out) fs.writeFileSync(out, JSON.stringify({ outcome: "cancelled", detail: "fake cancelled " + oid }));
});
`,
    { mode: 0o755 },
  );

  let engineRef: WorkstationAutopilotEngine | undefined;
  const cloudCalls: Array<{ endpoint: string; action: string }> = [];
  const transport = createEgoCliTransport({
    egoBinPath: fakeBin,
    persistentSession: false,
    doudianOrigin: "https://fxg.jinritemai.com",
    getCloudEndpointUrl: () => {
      const active = engineRef?.getActiveRunCloudEndpointUrl();
      if (active && isLoopbackHttpUrl(active)) return active;
      return engineRef?.getConfig().cloudEndpointUrl ?? "";
    },
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport });
  const cloud = {
    async invoke(action: string) {
      cloudCalls.push({ endpoint: engineRef!.getConfig().cloudEndpointUrl, action });
      if (action === "admin.overview") {
        // Operator flips Test -> Live while local DB overview is in flight
        engineRef!.updateConfig({ cloudEndpointUrl: LIVE_DB });
        return {
          aftersaleCases: [
            {
              packageId: "pkg_local_test_1",
              aftersaleState: "cancel_pickup_pending",
              externalOrderIds: ["6941000000000000777"],
              trackingNo: "YD_LOCAL",
            },
          ],
        };
      }
      return {};
    },
  };
  const adapter = {
    driverKind: "ego_cdp",
    setActiveDriver() {},
    async pullOrdersAndAftersales() {
      return {
        highRiskMakingRefunds: [],
        captureMetrics: {},
        committedSummary: { cancelPickupPendingPackageIds: ["pkg_local_test_1"] },
      };
    },
  };
  const engine = new WorkstationAutopilotEngine({
    adapter: adapter as never,
    egoDriver,
    cloud: cloud as never,
    doudianOrigin: "https://fxg.jinritemai.com",
    initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", syncMode: "page_json", autoCancelUnpickedRefunds: true },
  });
  engineRef = engine;
  try {
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    const egoCalls = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim() : "";
    assert.equal(egoCalls, "", "local-DB rows must NEVER trigger live Doudian cancel_pickup after mid-run flip");
    assert.deepEqual(
      cloudCalls.map((c) => c.action),
      ["admin.overview"],
      "receipt must NEVER be written to LIVE DB after mid-run flip",
    );
  } finally {
    engine.dispose();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("P0-2 & P0-3: engine.stop() halts queued writes and active riskPaused blocks all Doudian writes (engine + HTTP)", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let first = true;
  const cloneCalls: string[] = [];

  const ws = createWorkstationServer({
    port: 0,
    host: "127.0.0.1",
    statePath: null,
    queuePath: null,
    dispatchCheckpointPath: null,
    incidentsDir: null,
    doudianOrigin: "http://127.0.0.1:3905",
    initialConfig: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api" },
    transport: {
      async capturePassiveJson({ pageUrl }) {
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
      },
      async runDeltaProbe() {
        return {
          ok: false,
          checkedAt: Date.now(),
          durationMs: 1,
          authRedirected: false,
          captchaDetected: true,
          stockUpOrders: 0,
          aftersaleWaitAuditCount: 0,
          aftersalePlatformAutoCount: 0,
          aftersaleAggregateTotal: 0,
          parcelTotal: 0,
          parcelAnomalyCount: 0,
          reason: "CAPTCHA_REQUIRED",
        };
      },
      async executeCloneListing({ spec }) {
        cloneCalls.push(spec.skuCode);
        if (first) {
          first = false;
          await gate;
        }
        return {
          ok: true,
          mode: "SaveDraft",
          readback: {
            title: spec.title,
            skuCodes: spec.skus.map((x) => x.skuCode),
            pricesFen: spec.skus.map((x) => x.priceFen),
            stocks: spec.skus.map((x) => x.initialSafeStock),
          },
          checkPassed: true,
          checkMessages: [],
        };
      },
      async executeStockDrawerUpdate() { throw new Error("should not execute"); },
      async executeOnlinePostGroup() { throw new Error("should not execute"); },
      async executeAddressModalPrefill() { throw new Error("should not execute"); },
      async cancelOnlinePostPickup() { throw new Error("should not execute"); },
    },
  });

  await new Promise<void>((resolve, reject) => {
    ws.server.once("error", reject);
    ws.server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (ws.server.address() as net.AddressInfo).port;

  try {
    // P0-2: stop() during in-flight queued write pauses queue and stops TZ-STOP-02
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

    // P0-3: active riskPaused blocks createProductFromTemplate, executeDispatchWave, runSafeStockCruise, prepareWeaverAddressSync & HTTP routes
    await ws.engine.runDeltaProbe();
    const pausedSnap = ws.engine.getSnapshot();
    assert.ok(pausedSnap.riskPaused, "captcha probe sets riskPaused");
    const incidentIdBefore = pausedSnap.riskPaused.incidentId;

    await assert.rejects(() => ws.engine.createProductFromTemplate(makeDraftSpec("TZ-RISK-01")), /RISK_PAUSED/);
    await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), /RISK_PAUSED/);
    await assert.rejects(() => ws.engine.runSafeStockCruise(), /RISK_PAUSED/);
    await assert.rejects(
      () => ws.engine.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "W01" }),
      /RISK_PAUSED/,
    );
    assert.deepEqual(cloneCalls, ["TZ-STOP-01"], "zero writes issued while riskPaused");
    assert.equal(
      ws.engine.getSnapshot().riskPaused?.incidentId,
      incidentIdBefore,
      "blocked writes must not overwrite or duplicate forensic incidents",
    );

    const headers = { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken };
    const httpCreate = await fetch(`http://127.0.0.1:${port}/api/workstation/create-product`, {
      method: "POST",
      headers,
      body: JSON.stringify({ spec: makeDraftSpec("TZ-RISK-HTTP") }),
    });
    assert.equal(httpCreate.status, 409);
    const httpCreateJson = (await httpCreate.json()) as { code?: string };
    assert.equal(httpCreateJson.code, "RISK_PAUSED");

    const httpDispatch = await fetch(`http://127.0.0.1:${port}/api/workstation/dispatch`, {
      method: "POST",
      headers,
      body: JSON.stringify({ mode: "full_auto" }),
    });
    assert.equal(httpDispatch.status, 409);

    const httpStock = await fetch(`http://127.0.0.1:${port}/api/workstation/sync-stock`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    assert.equal(httpStock.status, 409);
  } finally {
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
    ws.closeTransport();
    ws.wsHub.closeAll();
  }
});

test("P1-4a & P1-5a: Export Center binary download honors in-page rate slot against live Digital Twin Auto-WAF", async () => {
  const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: 0 });
  try {
    await fetch(`${twin.origin}/__chaos/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        autoWaf: { enabled: true, maxReqPer10s: 6, maxReqPer60s: 25, maxHeavyGoodsPer60s: 4, crossEndpointContagionMs: 180_000 },
      }),
    });

    const hits: WireHit[] = [];
    const win = new FakeBrowserWindow(twin.origin, hits);
    const nowSec = Math.floor(Date.now() / 1000);
    const snippet = buildExportTriggerScriptSnippet({
      reportKind: "orders",
      startSec: nowSec - 86400,
      endSec: nowSec,
      saveDir: "/tmp/x",
      inPageRateOpts: { ...DEFAULT_OUTBOUND_RATE_BUDGET },
    });

    const results: Array<{ status?: string }> = [];
    for (let i = 0; i < 2; i++) {
      const res = await runInFakeWindow<{ status?: string }>(win, `return await ${snippet};`);
      results.push(res);
    }

    const apiHits = hits.filter((h) => !h.path.startsWith("/ffa/"));
    const max10 = maxInSlidingWindow(apiHits.map((h) => h.ts), 10_000);
    const rateState = win.__wxtzRateLimiter as { timestamps: number[] };
    assert.equal(rateState.timestamps.length, apiHits.length, "every wire request including binary download must take a rate slot");
    assert.ok(max10 <= DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s, `10s wire rate exceeded budget: ${max10}`);
    assert.equal(results[0]?.status, "downloaded");
    assert.equal(results[1]?.status, "downloaded", "second back-to-back export must complete without tripping Auto-WAF");
  } finally {
    await twin.close();
  }
});

test("P1-4b/4c/4d & P1-5b: createEgoCliTransport enforces Node limiter after session queue, across navigations, on all methods, and in WXTZ_SIM_ONLY=1", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p1-lim-"));
  const spawnLog = path.join(tmpDir, "spawns.log");
  const scriptCapture = path.join(tmpDir, "sim-script.js");

  // Fake ego binary: records spawn timestamp, sleeps on first call to build session queue backlog,
  // and optionally returns a simulated _forensics.rateDelta for cross-navigation sync testing.
  const fakeBin = path.join(tmpDir, "fake-ego.mjs");
  fs.writeFileSync(
    fakeBin,
    `#!${process.execPath}
import fs from "node:fs";
let src = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) src += c;
const started = Date.now();
if (process.env.WXTZ_TEST_CAPTURE) fs.writeFileSync(process.env.WXTZ_TEST_CAPTURE, src, "utf8");
const logFile = process.env.WXTZ_TEST_SPAWN_LOG;
const count = logFile && fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
if (logFile) fs.appendFileSync(logFile, String(started) + "\\n");
if (count === 0 && Number(process.env.WXTZ_TEST_FIRST_MS || 0) > 0) {
  await new Promise((r) => setTimeout(r, Number(process.env.WXTZ_TEST_FIRST_MS)));
}
const m = /fs\\.writeFileSync\\("([^"]*wxtz-ego-res-[^"]*\\.json)"/.exec(src);
if (m) {
  const deltaJson = process.env.WXTZ_TEST_RATE_DELTA ? JSON.parse(process.env.WXTZ_TEST_RATE_DELTA) : null;
  const payload = {
    ok: true,
    checkedAt: started,
    durationMs: 1,
    authRedirected: false,
    captchaDetected: false,
    stockUpOrders: 0,
    aftersaleWaitAuditCount: 0,
    aftersalePlatformAutoCount: 0,
    aftersaleAggregateTotal: 0,
    parcelTotal: 0,
    parcelAnomalyCount: 0,
    pageUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
    finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
    responses: [],
    foundSelectors: ["orderSearchInput"],
    missingSelectors: [],
    visibleRowCount: 0,
    readyForSmsInput: true,
    ...(deltaJson ? { _forensics: { flightLog: [], rateDelta: deltaJson } } : {}),
  };
  fs.writeFileSync(m[1], JSON.stringify(payload), "utf8");
}
`,
    { mode: 0o755 },
  );

  const prevSim = process.env.WXTZ_SIM_ONLY;
  const prevOrigin = process.env.WXTZ_DOUDIAN_ORIGIN;
  try {
    // 1) WXTZ_SIM_ONLY=1 must use production budget (6/25/4), never 100x relaxed 600
    process.env.WXTZ_SIM_ONLY = "1";
    process.env.WXTZ_DOUDIAN_ORIGIN = "http://127.0.0.1:3905";
    process.env.WXTZ_TEST_CAPTURE = scriptCapture;
    delete process.env.WXTZ_TEST_SPAWN_LOG;
    delete process.env.WXTZ_TEST_FIRST_MS;
    delete process.env.WXTZ_TEST_RATE_DELTA;

    const simTransport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: "http://127.0.0.1:3905",
    });
    await simTransport.runDeltaProbe!();
    const capturedScript = fs.readFileSync(scriptCapture, "utf8");
    const cfgMatch = /const WXTZ_RATE_CFG = \{[^}]*\}/.exec(capturedScript);
    assert.ok(cfgMatch, "WXTZ_RATE_CFG must be embedded in generated script");
    assert.match(cfgMatch[0], /maxPer10s:\s*6\b/, "WXTZ_SIM_ONLY=1 must inject production maxPer10s=6");
    assert.match(cfgMatch[0], /maxPer60s:\s*25\b/, "WXTZ_SIM_ONLY=1 must inject production maxPer60s=25");
    assert.match(cfgMatch[0], /maxHeavyGoodsPer60s:\s*4\b/, "WXTZ_SIM_ONLY=1 must inject production maxHeavyGoodsPer60s=4");

    // 2) Cross-navigation seeding + rateDelta reconciliation:
    // Simulate Call 1 reporting 2 in-page fetches via _forensics.rateDelta; Call 2 must receive those 2 timestamps in WXTZ_RATE_SEED
    const now = Date.now();
    process.env.WXTZ_TEST_RATE_DELTA = JSON.stringify({ timestamps: [now - 50, now - 10], heavyTimestamps: [] });
    const seedTransport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: "http://127.0.0.1:3905",
      rateBudget: { maxPer10s: 6, maxPer60s: 25, maxHeavyGoodsPer60s: 4 },
    });
    await seedTransport.runDeltaProbe!();
    delete process.env.WXTZ_TEST_RATE_DELTA;
    await seedTransport.runDeltaProbe!();
    const secondScript = fs.readFileSync(scriptCapture, "utf8");
    const seedMatch = /const WXTZ_RATE_SEED = \{\s*timestamps:\s*(\[[^\]]*\])/.exec(secondScript);
    assert.ok(seedMatch, "WXTZ_RATE_SEED must be injected into subsequent script");
    const seededTs = JSON.parse(seedMatch[1]!) as number[];
    assert.ok(seededTs.includes(now - 50) && seededTs.includes(now - 10), "Node limiter must propagate prior in-page rateDelta into fresh realms");

    // 3) Session queue ordering (4d) + executeAddressModalPrefill & probeOnlinePostDom (4c) + mutation killer (5b):
    // maxPer10s=2 with 4 calls queued behind a 1.5s first call (including probeOnlinePostDom & executeAddressModalPrefill).
    // If nodeLimiter is disabled or stamped before session queue, all 3 trailing calls fire within <1s (max10 >= 3) and fail!
    delete process.env.WXTZ_TEST_CAPTURE;
    process.env.WXTZ_TEST_SPAWN_LOG = spawnLog;
    process.env.WXTZ_TEST_FIRST_MS = "1500";
    const queuedTransport = createEgoCliTransport({
      egoBinPath: fakeBin,
      spaceName: `wxtz-reg-queue-${Date.now()}`,
      doudianOrigin: "http://127.0.0.1:3905",
      rateBudget: { maxPer10s: 2, maxPer60s: 25, maxHeavyGoodsPer60s: 4 },
    });
    await Promise.all([
      queuedTransport.runDeltaProbe!(),
      queuedTransport.probeOnlinePostDom!({ locators: { pageUrl: "http://127.0.0.1:3905/ffa/morder/logistics/online-post" } as never }),
      queuedTransport.executeAddressModalPrefill({
        input: {
          alias: "D1-W01",
          contactPhone: "13800000000",
          province: "浙江省",
          city: "嘉兴市",
          district: "南湖区",
          detail: "测试地址",
          smartFillLine: "D1-W01 13800000000 浙江省嘉兴市南湖区测试地址",
          dryRunCloseModal: true,
        },
        locators: { pageUrl: "http://127.0.0.1:3905/ffa/morder/logistics/address" } as never,
      }),
      queuedTransport.runDeltaProbe!(),
    ]);
    const starts = fs.readFileSync(spawnLog, "utf8").trim().split("\n").map(Number);
    assert.equal(starts.length, 4);
    const max10 = maxInSlidingWindow(starts, 10_000);
    assert.ok(max10 <= 2, `Node limiter allowed ${max10} scripts inside 10s window (budget 2)`);
  } finally {
    if (prevSim === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = prevSim;
    if (prevOrigin === undefined) delete process.env.WXTZ_DOUDIAN_ORIGIN;
    else process.env.WXTZ_DOUDIAN_ORIGIN = prevOrigin;
    delete process.env.WXTZ_TEST_CAPTURE;
    delete process.env.WXTZ_TEST_SPAWN_LOG;
    delete process.env.WXTZ_TEST_FIRST_MS;
    delete process.env.WXTZ_TEST_RATE_DELTA;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("P1-6: Blackbox redaction covers JSON tokens, multi-cookie headers, CSRF, +86/86 phones, URL paths & persisted incidents", () => {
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
  assert.equal(
    redactSensitiveText("order=6926100100001090012 tel=+8613812345678").includes("6926100100001090012"),
    true,
    "19-digit Doudian order ID must remain intact",
  );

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

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p1-redact-"));
  try {
    const store = new RiskForensicsStore({ incidentsDir: dir });
    store.recordFlight({
      ts: Date.now(),
      method: "GET",
      path: "/api/user/13812345678/detail?_signature=SIG_SECRET",
      status: 200,
      durationMs: 1,
      riskKind: "ok",
    });
    store.recordIncident({
      kind: "captcha",
      reason: 'CAPTCHA_REQUIRED body={"token":"sk_live_ABCDEF123456"} Cookie: sessionid=a; sid_tt=sidtt_BBB222',
      triggerPhase: "dispatching",
      recentLogs: [{ ts: Date.now(), level: "info", text: "收件人 +8613812345678" }],
      config: {},
    });
    const blobs: string[] = [];
    for (const d of fs.readdirSync(dir)) {
      const p = path.join(dir, d);
      if (fs.statSync(p).isDirectory()) {
        for (const f of fs.readdirSync(p)) blobs.push(fs.readFileSync(path.join(p, f), "utf8"));
      } else {
        blobs.push(fs.readFileSync(p, "utf8"));
      }
    }
    const allDisk = blobs.join("\n");
    for (const secret of ["sk_live_ABCDEF123456", "sidtt_BBB222", "13812345678", "SIG_SECRET"]) {
      assert.equal(allDisk.includes(secret), false, `persisted incident file leaked ${secret}`);
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test("P2-7 & P2-8: Loopback variants are blocked by write firewall and malformed incident JSON never breaks listRecentIncidents", async () => {
  for (const host of ["127.0.0.1", "127.0.0.2", "0.0.0.0", "[::1]", "[::]", "[::ffff:127.0.0.1]", "localhost", "localhost.", "dev.localhost."]) {
    const url = `http://${host}:3880/wxtz-api`;
    assert.equal(isLoopbackHttpUrl(url), true, `${url} must be detected as loopback`);
    assert.throws(
      () =>
        assertLiveDoudianWriteAllowed({
          cloudEndpointUrl: url,
          doudianOrigin: "https://fxg.jinritemai.com",
          action: "dispatch_submit",
        }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      `${url} must block live Doudian writes`,
    );
  }

  // P2-8: Corrupt / unexpected-shape incident files on disk must be skipped cleanly without 500
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-p2-corrupt-"));
  try {
    const store = new RiskForensicsStore({ incidentsDir: dir });
    const good = store.recordIncident({
      kind: "captcha",
      reason: "CAPTCHA_REQUIRED",
      triggerPhase: "idle",
      recentLogs: [],
      config: {},
    });
    const dayDir = path.join(dir, fs.readdirSync(dir).find((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))!);
    fs.writeFileSync(
      path.join(dayDir, "inc_9999999999999_badshape.json"),
      JSON.stringify({ incidentId: "inc_9999999999999_badshape", triggeredAt: 9999999999999, recentRequests: {} }),
    );
    fs.writeFileSync(path.join(dayDir, "inc_9999999999998_broken.json"), "{not-valid-json");

    const fresh = new RiskForensicsStore({ incidentsDir: dir });
    const listed = fresh.listRecentIncidents(10);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.incidentId, good.incidentId);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

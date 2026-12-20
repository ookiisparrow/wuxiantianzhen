#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEAVER_PROJ = path.join(REPO_ROOT, "packages/mp-weaver");
const BUYER_PROJ = path.join(REPO_ROOT, "packages/mp-buyer");
const SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");
const CLIENT = "antigravity";
const KEEP_SERVER = process.argv.includes("--keep-server");

function parseRunId(argv) {
  const idx = argv.indexOf("--run-id");
  const runId = idx >= 0 ? argv[idx + 1] : "mp-real-ui-1213";
  if (!runId || !/^[a-zA-Z0-9_-]+$/.test(runId)) throw new Error(`Invalid --run-id: ${runId}`);
  return runId;
}

const RUN_ID = parseRunId(process.argv.slice(2));
const DATA_DIR = path.join("/tmp", `wxtz-verify-${RUN_ID}`);
const INSTANCE_FILE = path.join(DATA_DIR, "instance.json");
const DB_FILE = path.join(DATA_DIR, "db.json");
const LOG_FILE = path.join(DATA_DIR, "server.log");
const OUT_DIR = path.join(REPO_ROOT, ".verify-artifacts", RUN_ID);

export function buildDevServerArgs({
  serverScript = SERVER_SCRIPT,
  runId,
  dataDir,
  port = 0,
  host = "127.0.0.1",
  reset = true,
  mockPorts = true,
} = {}) {
  if (!runId || !/^[a-zA-Z0-9_-]+$/.test(String(runId))) throw new Error(`Invalid --run-id: ${runId}`);
  if (!dataDir || typeof dataDir !== "string") throw new Error(`Invalid --data-dir: ${dataDir}`);
  const args = [serverScript, "--run-id", String(runId), "--port", String(port), "--host", String(host), "--data-dir", dataDir];
  if (reset) args.push("--reset");
  if (mockPorts) args.push("--mock-ports");
  args.push("--strict-auth");
  return args;
}

export function buildAdminAuthHeaders(adminToken) {
  if (!adminToken || typeof adminToken !== "string") throw new Error("Missing signed adminToken");
  return { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` };
}

export function buildPhoneCodeLoginBody(app, openid, phoneCode, nickname) {
  if (app !== "mp-buyer" && app !== "mp-weaver") throw new Error(`Invalid app: ${app}`);
  if (!openid || typeof openid !== "string") throw new Error("Missing openid");
  if (!phoneCode || typeof phoneCode !== "string" || !phoneCode.startsWith("wx_phone_")) {
    throw new Error(`Invalid phoneCode for strict-auth login: ${phoneCode}`);
  }
  return {
    action: "auth.login",
    app,
    openid,
    payload: { phoneCode, ...(nickname ? { nickname } : {}) },
  };
}

let BASE_URL = "";
let API_URL = "";
let ADMIN_TOKEN = "";
let SERVER_PID = null;

async function ensureIsolatedDevServer() {
  if (fs.existsSync(INSTANCE_FILE)) {
    try {
      const prev = JSON.parse(fs.readFileSync(INSTANCE_FILE, "utf8"));
      if (Number.isInteger(prev?.pid) && prev.pid > 0) process.kill(prev.pid, "SIGTERM");
    } catch {}
    await sleep(250);
  }
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const outFd = fs.openSync(LOG_FILE, "a");
  const child = spawn(
    process.execPath,
    buildDevServerArgs({ runId: RUN_ID, dataDir: DATA_DIR, port: 0, host: "127.0.0.1", reset: true, mockPorts: true }),
    { cwd: REPO_ROOT, detached: true, stdio: ["ignore", outFd, outFd] },
  );
  child.unref();
  fs.closeSync(outFd);
  let ready = null;
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(INSTANCE_FILE)) {
      try {
        const meta = JSON.parse(fs.readFileSync(INSTANCE_FILE, "utf8"));
        const doc = await (await fetch(`${meta.baseUrl}/__doctor`)).json();
        if (doc?.ok && doc?.runId === RUN_ID) {
          ready = { meta, doc };
          break;
        }
      } catch {}
    }
    await sleep(200);
  }
  if (!ready) {
    if (Number.isInteger(child.pid) && child.pid > 0) {
      try { process.kill(child.pid, "SIGTERM"); } catch {}
    }
    throw new Error(`Isolated dev-server did not become READY. Log: ${LOG_FILE}`);
  }
  if (ready.doc.strictAuth !== true) {
    if (Number.isInteger(ready.meta?.pid) && ready.meta.pid > 0) {
      try { process.kill(ready.meta.pid, "SIGTERM"); } catch {}
    }
    throw new Error(`Expected isolated dev-server strictAuth=true, got ${JSON.stringify(ready.doc.strictAuth)}`);
  }
  BASE_URL = ready.meta.baseUrl;
  API_URL = ready.meta.apiUrl;
  ADMIN_TOKEN = ready.meta.adminToken;
  SERVER_PID = ready.meta.pid;
  console.log(`[server] READY ${BASE_URL} (pid=${SERVER_PID}, strictAuth=${ready.doc.strictAuth})`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ide(tool, args = []) {
  const raw = execFileSync("wechatide", ["-c", CLIENT, tool, ...args], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const brace = raw.indexOf("{");
  if (brace < 0) throw new Error(`wechatide ${tool} returned non-JSON: ${raw.slice(0, 300)}`);
  const parsed = JSON.parse(raw.slice(brace));
  const status = parsed?.result?.status ?? parsed?.status;
  if (status === "pending") {
    const taskId = parsed?.result?.taskId ?? parsed?.taskId ?? "";
    console.error(JSON.stringify({ pendingTask: taskId, tool, message: "WeChat DevTools requires user approval" }));
    process.exit(2);
  }
  if (!parsed.ok || parsed?.result?.success === false) {
    throw new Error(`wechatide ${tool} failed: ${JSON.stringify(parsed).slice(0, 600)}`);
  }
  return parsed.result;
}

const nav = (proj, action, url, extra = []) =>
  ide("automation_navigate", ["--project", proj, "--action", action, ...(url ? ["--url", url] : []), ...extra]);

const tap = (proj, selector, extra = []) =>
  ide("automation_element_action", ["--project", proj, "--action", "tap", "--selector", selector, ...extra]);

const input = (proj, selector, value, extra = []) =>
  ide("automation_element_action", ["--project", proj, "--action", "input", "--selector", selector, "--value", String(value), ...extra]);

const getData = (proj, dataPath = "", extra = []) =>
  ide("automation_page_action", ["--project", proj, "--action", "getData", ...(dataPath ? ["--data-path", dataPath] : []), ...extra]).data;

const evalFn = (proj, fnSource) =>
  ide("automation_evaluate", ["--project", proj, "--fn-source", fnSource])?.result?.result;

const mockedByProj = new Map();
const mockWx = (proj, method, resultObj) => {
  const res = ide("automation_wx_api", ["--project", proj, "--action", "mock", "--method", method, "--result", JSON.stringify(resultObj)]);
  const set = mockedByProj.get(proj) ?? new Set();
  set.add(method);
  mockedByProj.set(proj, set);
  return res;
};

const restoreWx = (proj, method) => {
  try { ide("automation_wx_api", ["--project", proj, "--action", "restore", "--method", method]); } catch {}
};

const shot = (proj, name, extra = []) => {
  const fp = path.join(OUT_DIR, name);
  const res = ide("simulator_screenshot", ["--project", proj, "--path", fp, ...extra]);
  return { name, path: res.path || fp, width: res.imageWidth, height: res.imageHeight };
};

const runtimeInfo = (proj) => ide("automation_runtime_info", ["--project", proj, "--action", "currentPage"]);

async function waitForData(proj, dataPath, predicate, { timeoutMs = 10_000, pollMs = 300, label = dataPath } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = getData(proj, dataPath);
      if (predicate(last)) return last;
    } catch {}
    await sleep(pollMs);
  }
  throw new Error(`waitForData timeout (${label}): last=${JSON.stringify(last)?.slice(0, 400)}`);
}

async function waitForRoute(proj, expectedRoute, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const info = runtimeInfo(proj);
      last = String(info?.currentPage?.path ?? info?.pagePath ?? info?.route ?? "");
      if (last.includes(expectedRoute)) return last;
    } catch {}
    await sleep(300);
  }
  throw new Error(`waitForRoute timeout (expected ${expectedRoute}, got ${last})`);
}

async function enterHiddenReviewerLogin(proj) {
  for (let burst = 0; burst < 2; burst++) {
    for (let t = 0; t < 5; t++) tap(proj, ".version-footer");
    try {
      await waitForRoute(proj, "pages/reviewer-login/index", burst === 0 ? 2500 : 8000);
      return;
    } catch (err) {
      if (burst === 1) throw err;
    }
  }
}

async function adminCall(action, payload = {}) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: buildAdminAuthHeaders(ADMIN_TOKEN),
    body: JSON.stringify({ action, payload }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`admin ${action} failed: ${JSON.stringify(json)}`);
  return json.data;
}

async function clientAuthLogin(app, openid, phoneCode, nickname) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(buildPhoneCodeLoginBody(app, openid, phoneCode, nickname)),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`client auth.login (${app}) failed: ${JSON.stringify(json)}`);
  return json.data;
}

async function clientCall(app, openid, action, payload = {}) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, app, openid, payload }),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`client ${action} (${app}) failed: ${JSON.stringify(json)}`);
  return json.data;
}

async function devPost(endpoint, body = {}) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`dev ${endpoint} failed: ${JSON.stringify(json)}`);
  return json.data;
}

function readDb() {
  return JSON.parse(fs.readFileSync(DB_FILE, "utf8")).collections;
}

async function waitForAppReady(proj, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ok = evalFn(proj, 'function(){ return Boolean(typeof getApp === "function" && getApp() && getApp().globalData); }');
      if (ok) return;
    } catch {}
    await sleep(400);
  }
  throw new Error(`waitForAppReady timeout for ${proj}`);
}

function wireWeaver(openid, origin = BASE_URL) {
  return evalFn(
    WEAVER_PROJ,
    `function(){ var a = getApp(); a.globalData.localDev.enabled = true; a.globalData.localDev.devOrigin = ${JSON.stringify(origin)}; a.globalData.localDev.apiUrl = ${JSON.stringify(`${origin}/wxtz-api`)}; a.globalData.localDev.openid = ${JSON.stringify(openid)}; a.globalData._dashboardCache = null; a.globalData._dashboardInFlight = null; a.globalData.cachedPackages = null; return a.globalData.localDev; }`,
  );
}

function wireBuyer(openid, origin = BASE_URL) {
  return evalFn(
    BUYER_PROJ,
    `function(){ var a = getApp(); a.globalData.localDev.enabled = true; a.globalData.localDev.devOrigin = ${JSON.stringify(origin)}; a.globalData.localDev.apiUrl = ${JSON.stringify(`${origin}/wxtz-api`)}; a.globalData.localDev.openid = ${JSON.stringify(openid)}; a.globalData._buyerCatalogCache = null; a.globalData._buyerCatalogInFlight = null; return a.globalData.localDev; }`,
  );
}

const summary = {
  runId: RUN_ID,
  baseUrl: BASE_URL,
  buyerPages: [],
  weaverPages: [],
  screenshots: [],
  checks: {},
  consoleErrors: {},
};
const recordShot = (proj, name, extra = []) => {
  const s = shot(proj, name, extra);
  summary.screenshots.push(s.name);
  console.log(`[shot] ${s.name} (${s.width}x${s.height})`);
  return s;
};

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  try {
    await ensureIsolatedDevServer();
    summary.baseUrl = BASE_URL;
    await adminCall("admin.setConfig", { key: "dispatch", value: { dispatchStart: "00:00", dispatchEnd: "23:59" } });
    ide("open_project_window", ["--project", WEAVER_PROJ, "--window-mode", "liteMode", "--always-on-top", "false"]);
    ide("open_project_window", ["--project", BUYER_PROJ, "--window-mode", "liteMode", "--always-on-top", "false"]);
    await waitForAppReady(BUYER_PROJ);
    await waitForAppReady(WEAVER_PROJ);
    const weaverWxOk = evalFn(WEAVER_PROJ, 'function(){ return typeof wx.chooseMedia === "function" && typeof wx.scanCode === "function"; }');
    if (!weaverWxOk) {
      ide("simulator_refresh", ["--project", WEAVER_PROJ]);
      await sleep(1500);
      await waitForAppReady(WEAVER_PROJ);
    }

    console.log("=== PART 1: mp-buyer mall + checkout ===");
    wireBuyer("oid_b_demo_01");
    mockWx(BUYER_PROJ, "showModal", { errMsg: "showModal:ok", confirm: true, cancel: false });
    nav(BUYER_PROJ, "reLaunch", "/pages/mall/index", ["--wait", "1"]);
    await waitForData(BUYER_PROJ, "visibleProducts", (v) => Array.isArray(v) && v.length > 0, { label: "buyer visibleProducts" });
    recordShot(BUYER_PROJ, "01-buyer-mall.jpg");
    summary.buyerPages.push("pages/mall/index");

    tap(BUYER_PROJ, '.tab-item[data-tab="made_to_order"]');
    await sleep(300);
    tap(BUYER_PROJ, '.card .btn-primary[data-id="prod_sasa_mto"]', ["--wait-for-selector", '.card .btn-primary[data-id="prod_sasa_mto"]']);
    await waitForRoute(BUYER_PROJ, "pages/order/index");
    await sleep(600);

    await clientAuthLogin("mp-buyer", "oid_b_demo_01", "wx_phone_13955556666");
    const savedBuyerAddr = await clientCall("mp-buyer", "oid_b_demo_01", "buyer.saveAddress", {
      contactName: "陈买家",
      contactPhone: "13955556666",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路 99 号",
      isDefault: true,
    });
    ide("automation_page_action", ["--project", BUYER_PROJ, "--action", "setData", "--patch", JSON.stringify({ receiverAddrId: savedBuyerAddr._id, addr: savedBuyerAddr })]);
    await waitForData(BUYER_PROJ, "receiverAddrId", (v) => Boolean(v && v !== "addr_buyer_default"), { label: "buyer saved receiverAddrId" });
    tap(BUYER_PROJ, ".pay-btn", ["--wait-for-selector", ".pay-btn"]);
    const buyerOrderId = await waitForData(BUYER_PROJ, "currentOrderId", (v) => typeof v === "string" && v.startsWith("ord_"), { timeoutMs: 12_000, label: "buyer currentOrderId" });
    await sleep(800);
    recordShot(BUYER_PROJ, "02-buyer-order-paid.jpg");
    summary.buyerPages.push("pages/order/index");

    const buyerPkgId = `pkg_mp_${buyerOrderId}`;
    const dispRes = await devPost("/__dev/cron", { action: "cron.dispatchTick" });
    const buyerPkgDoc = readDb().orderPackages.find((p) => p._id === buyerPkgId);
    assert(buyerPkgDoc && buyerPkgDoc.status === "offered", `Expected ${buyerPkgId} offered, got ${JSON.stringify(buyerPkgDoc)}`);
    const assignedWeaverId = buyerPkgDoc.assignedWeaverId;
    const assignedUser = readDb().users.find((u) => u._id === assignedWeaverId);
    const assignedOpenid = assignedUser?.weaverOpenid || "oid_w_live_01";
    const assignedBagCode = assignedWeaverId === "usr_w_mp_02" ? "BAG-DEV-004" : "BAG-DEV-001";
    summary.checks.buyerOrder = { buyerOrderId, buyerPkgId, dispatchedCount: dispRes.dispatchedCount, assignedWeaverId, assignedOpenid };
    console.log("[check] buyerOrder:", summary.checks.buyerOrder);

    console.log("=== PART 2: mp-weaver core fulfillment + blind QC ===");
    wireWeaver("oid_w_live_01");
    mockWx(WEAVER_PROJ, "chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: "/assets/guides/front-ok.png", size: 2048, fileType: "image" }] });
    mockWx(WEAVER_PROJ, "scanCode", { errMsg: "scanCode:ok", result: assignedBagCode, scanType: "QR_CODE" });
    mockWx(WEAVER_PROJ, "showModal", { errMsg: "showModal:ok", confirm: true, cancel: false });
    mockWx(WEAVER_PROJ, "chooseAddress", {
      errMsg: "chooseAddress:ok",
      userName: "林织巧",
      telNumber: "13800001111",
      provinceName: "浙江省",
      cityName: "嘉兴市",
      countyName: "南湖区",
      detailInfo: "凌公塘路 88 号 2 幢",
    });

    nav(WEAVER_PROJ, "reLaunch", "/pages/workbench/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "primaryOffer", (v) => Boolean(v && v._id), { label: "weaver primaryOffer" });
    recordShot(WEAVER_PROJ, "03-weaver-workbench.jpg");
    summary.weaverPages.push("pages/workbench/index");

    tap(WEAVER_PROJ, ".wx-switch-hit");
    await sleep(300);
    tap(WEAVER_PROJ, 'button.sheet-opt[data-days="1"]', ["--wait-for-selector", 'button.sheet-opt[data-days="1"]']);
    await waitForData(WEAVER_PROJ, "acceptingOrders", (v) => v === false, { label: "weaver paused" });
    recordShot(WEAVER_PROJ, "03b-weaver-paused.jpg");
    tap(WEAVER_PROJ, "button.resume-btn", ["--wait-for-selector", "button.resume-btn"]);
    await waitForData(WEAVER_PROJ, "acceptingOrders", (v) => v === true, { label: "weaver resumed" });
    summary.checks.pauseResumeToggle = true;

    if (assignedOpenid !== "oid_w_live_01") {
      wireWeaver(assignedOpenid);
    }

    nav(WEAVER_PROJ, "navigateTo", `/pages/offer-detail/index?packageId=${buyerPkgId}`, ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "pkg", (v) => Boolean(v && v._id === buyerPkgId), { label: "offer-detail pkg" });
    recordShot(WEAVER_PROJ, "04-weaver-offer-detail.jpg");
    summary.weaverPages.push("pages/offer-detail/index");
    tap(WEAVER_PROJ, 'button.v10-cta[data-decision="accept"]');
    await waitForRoute(WEAVER_PROJ, "pages/work/index", 8000);
    await sleep(600);

    wireWeaver("oid_w_live_01");
    nav(WEAVER_PROJ, "reLaunch", "/pages/work/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "headWork", (v) => Boolean(v && v._id), { label: "work headWork" });
    recordShot(WEAVER_PROJ, "05-weaver-work-making.jpg");
    summary.weaverPages.push("pages/work/index");

    nav(WEAVER_PROJ, "navigateTo", "/pages/pattern/index?packageId=pkg_making_demo_01", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "currStep", (v) => Boolean(v), { label: "pattern loaded" });
    let stepsWalked = 0;
    for (let guard = 0; guard < 20; guard++) {
      const isLast = getData(WEAVER_PROJ, "isLastStep");
      if (isLast) break;
      tap(WEAVER_PROJ, 'button.next-round-btn[data-delta="1"]');
      stepsWalked++;
      await sleep(180);
    }
    assert.equal(getData(WEAVER_PROJ, "isLastStep"), true, "pattern should reach final step");
    recordShot(WEAVER_PROJ, "06-weaver-pattern-last-step.jpg");
    summary.weaverPages.push("pages/pattern/index");
    summary.checks.patternStepsWalked = stepsWalked;

    tap(WEAVER_PROJ, "button.done-btn");
    await waitForRoute(WEAVER_PROJ, "pages/submit/index", 8000);
    await waitForData(WEAVER_PROJ, "step", (v) => v === "front", { label: "submit front step" });
    tap(WEAVER_PROJ, '.upload-area[data-slot="frontOnScaleCard"]');
    await waitForData(WEAVER_PROJ, "step", (v) => v === "side", { timeoutMs: 10_000, label: "submit auto-advance side" });
    recordShot(WEAVER_PROJ, "07-weaver-submit-side.jpg");
    tap(WEAVER_PROJ, '.upload-area[data-slot="sidePlumpness"]');
    await waitForData(WEAVER_PROJ, "sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "side photo cloud://local-uploads" });
    tap(WEAVER_PROJ, "button.v10-cta");
    await waitForData(WEAVER_PROJ, "step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: "submit photo_wait" });
    summary.weaverPages.push("pages/submit/index");

    const buyerPkgNow = readDb().orderPackages.find((p) => p._id === buyerPkgId);
    const qcApproveTargetPkgId = buyerPkgNow?.status === "making" ? buyerPkgId : "pkg_rev_demo_01";
    if (buyerPkgNow?.status === "making") {
      wireWeaver(assignedOpenid);
      nav(WEAVER_PROJ, "redirectTo", `/pages/submit/index?packageId=${buyerPkgId}&step=front`, ["--wait", "1"]);
      await waitForData(WEAVER_PROJ, "step", (v) => v === "front", { label: "buyerPkg front step" });
      tap(WEAVER_PROJ, '.upload-area[data-slot="frontOnScaleCard"]');
      await waitForData(WEAVER_PROJ, "step", (v) => v === "side", { timeoutMs: 10_000, label: "buyerPkg side step" });
      tap(WEAVER_PROJ, '.upload-area[data-slot="sidePlumpness"]');
      await waitForData(WEAVER_PROJ, "sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "buyerPkg side uploaded" });
      tap(WEAVER_PROJ, "button.v10-cta");
      await waitForData(WEAVER_PROJ, "step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: "buyerPkg photo_wait" });
    }
    summary.checks.twoPhotoUploadsSubmitted = buyerPkgNow?.status === "making" ? ["pkg_making_demo_01", buyerPkgId] : ["pkg_making_demo_01"];
    summary.checks.buyerReadyStockReuse = Boolean(buyerPkgNow?.isReadyStockReuse);

    wireWeaver("oid_w_live_01");
    nav(WEAVER_PROJ, "switchTab", "/pages/income/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "payableYuan", (v) => typeof v === "string", { label: "income loaded" });
    recordShot(WEAVER_PROJ, "08-weaver-income.jpg");
    summary.weaverPages.push("pages/income/index");

    tap(WEAVER_PROJ, '.utility-link[data-url="/pages/about/index"]');
    await waitForRoute(WEAVER_PROJ, "pages/about/index", 8000);
    await sleep(300);
    recordShot(WEAVER_PROJ, "09-weaver-about.jpg");
    summary.weaverPages.push("pages/about/index");

    await enterHiddenReviewerLogin(WEAVER_PROJ);
    summary.checks.fiveTapHiddenEntry = true;

    wireWeaver("oid_staff_rev_01");
    input(WEAVER_PROJ, 'input.big-input[data-field="username"]', "rev_01");
    input(WEAVER_PROJ, 'input.big-input[data-field="password"]', "123456");
    await sleep(200);
    recordShot(WEAVER_PROJ, "10-reviewer-login.jpg");
    summary.weaverPages.push("pages/reviewer-login/index");
    tap(WEAVER_PROJ, "button.v10-cta");
    await waitForRoute(WEAVER_PROJ, "pages/reviewer/index", 8000);

    const dbReviews = readDb().photoReviews || [];
    const dbRevMaking = dbReviews.find((r) => r.targetId === "pkg_making_demo_01" && r.status === "pending");
    const dbRevApprove = dbReviews.find((r) => r.targetId === qcApproveTargetPkgId && r.status === "pending");
    assert(dbRevMaking && dbRevApprove, `Missing pending photoReviews in DB for pkg_making_demo_01 / ${qcApproveTargetPkgId}`);

    const pendingList = await waitForData(WEAVER_PROJ, "pendingReviews", (v) => Array.isArray(v) && v.length >= 2, { label: "reviewer pendingReviews" });
    const revMaking = pendingList.find((r) => r._id === dbRevMaking._id);
    const revApprove = pendingList.find((r) => r._id === dbRevApprove._id);
    assert(revMaking && revApprove, `Missing expected review cards in queue: ${JSON.stringify(pendingList.map((r) => r._id))}`);
    assert(!("weaverId" in revMaking) && !("weaverId" in revApprove) && !("targetId" in revMaking), "Blind review violated: weaverId or targetId exposed");

    tap(WEAVER_PROJ, `.queue-card[data-id="${revMaking._id}"]`);
    await waitForData(WEAVER_PROJ, "activeCard", (v) => Boolean(v && v._id === revMaking._id), { label: "activeCard making" });
    await sleep(2300);
    assert.equal(getData(WEAVER_PROJ, "minDwellReady"), true, "Expected minDwellReady after 2.3s");
    assert.equal(getData(WEAVER_PROJ, "hasPhotoError"), false, "Expected uploaded PNG to render cleanly without binderror");
    tap(WEAVER_PROJ, "button.v-reject");
    await sleep(250);
    tap(WEAVER_PROJ, '.part-chip[data-tag="五官歪斜"]', ["--wait-for-selector", '.part-chip[data-tag="五官歪斜"]']);
    await sleep(200);
    recordShot(WEAVER_PROJ, "11-reviewer-reject-panel.jpg");
    tap(WEAVER_PROJ, "button.danger-cta");
    await waitForData(WEAVER_PROJ, "activeCard", (v) => !v || v._id !== revMaking._id, { timeoutMs: 8000, label: "reject submitted" });

    const curActive = getData(WEAVER_PROJ, "activeCard");
    if (!curActive || curActive._id !== revApprove._id) {
      if (curActive) { tap(WEAVER_PROJ, ".summary-act"); await sleep(300); }
      tap(WEAVER_PROJ, `.queue-card[data-id="${revApprove._id}"]`, ["--wait-for-selector", `.queue-card[data-id="${revApprove._id}"]`]);
      await waitForData(WEAVER_PROJ, "activeCard", (v) => Boolean(v && v._id === revApprove._id), { label: "activeCard approveTarget" });
    }
    await sleep(2300);
    assert.equal(getData(WEAVER_PROJ, "minDwellReady"), true, "Expected minDwellReady on approve card");
    assert.equal(getData(WEAVER_PROJ, "hasPhotoError"), false, "Expected valid PNG on approve review card");
    recordShot(WEAVER_PROJ, "12-reviewer-blind-approve.jpg");
    tap(WEAVER_PROJ, 'button.v-exquisite[data-verdict="exquisite"]');
    await waitForData(WEAVER_PROJ, "activeCard", (v) => !v || v._id !== revApprove._id, { timeoutMs: 8000, label: "exquisite submitted" });

    if (getData(WEAVER_PROJ, "activeCard")) { tap(WEAVER_PROJ, ".summary-act"); await sleep(300); }
    tap(WEAVER_PROJ, '.rev-tab[data-tab="history"]');
    await sleep(500);
    recordShot(WEAVER_PROJ, "13-reviewer-history.jpg");
    summary.weaverPages.push("pages/reviewer/index");
    summary.checks.blindQc = { rejectedReviewId: revMaking._id, approvedReviewId: revApprove._id, approvedPkgId: qcApproveTargetPkgId, blindRedacted: true, photoRenderOk: true };
    tap(WEAVER_PROJ, ".exit-btn");
    await waitForRoute(WEAVER_PROJ, "pages/income/index", 8000);

    wireWeaver("oid_w_live_01");
    nav(WEAVER_PROJ, "reLaunch", "/pages/work/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "headWork", (v) => Boolean(v && v._id), { label: "work after qc" });
    recordShot(WEAVER_PROJ, "14-weaver-work-after-qc.jpg");

    wireWeaver(assignedOpenid);
    nav(WEAVER_PROJ, "navigateTo", `/pages/submit/index?packageId=${buyerPkgId}&step=seal`, ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "step", (v) => v === "seal", { label: "seal step" });
    tap(WEAVER_PROJ, '.action-card[data-kind="bag"]');
    await waitForData(WEAVER_PROJ, "bagStickerCode", (v) => v === assignedBagCode, { label: "scanned bag code" });
    tap(WEAVER_PROJ, '.action-card[data-slot="sealedPhotoFileId"]');
    await waitForData(WEAVER_PROJ, "sealedPhotoFileId", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "sealed photo uploaded" });
    recordShot(WEAVER_PROJ, "15-weaver-seal-bag.jpg");
    tap(WEAVER_PROJ, "button.v10-cta");
    await waitForData(WEAVER_PROJ, "step", (v) => v === "pickup", { label: "pickup step" });
    tap(WEAVER_PROJ, 'button.v10-cta[data-way="pickup"]');
    await waitForData(WEAVER_PROJ, "step", (v) => v === "done", { timeoutMs: 10_000, label: "pickup booked done" });
    recordShot(WEAVER_PROJ, "16-weaver-pickup-booked.jpg");
    summary.checks.bagSealAndPickup = { buyerPkgId, bagCode: assignedBagCode, shipmentStatus: getData(WEAVER_PROJ, "shipmentStatus") };

    wireWeaver("oid_w_live_01");
    await adminCall("admin.importDouyinLogistics", {
      rows: [{ externalOrderId: "DY_SEED_READY_01", trackingNo: "YD880011223344", carrierCode: "yunda" }],
    });
    mockWx(WEAVER_PROJ, "scanCode", { errMsg: "scanCode:ok", result: "YD880011223344", scanType: "BARCODE" });
    nav(WEAVER_PROJ, "reLaunch", "/pages/submit/index?packageId=pkg_ready_seed_01", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "boundTrackingNo", (v) => v === "YD880011223344", { label: "douyin boundTrackingNo" });
    tap(WEAVER_PROJ, 'button.v10-cta[data-kind="douyin"]');
    await waitForData(WEAVER_PROJ, "labelVerified", (v) => v === true, { timeoutMs: 8000, label: "douyin labelVerified" });
    recordShot(WEAVER_PROJ, "17-weaver-douyin-waybill-verified.jpg");
    summary.checks.douyinWaybillVerify = { packageId: "pkg_ready_seed_01", trackingNo: "YD880011223344", labelVerified: true };

    console.log("=== PART 3: Remaining 5 mp-weaver pages ===");
    await adminCall("admin.exportSupplierYarnCsv", { weekKey: "2026W48" });
    nav(WEAVER_PROJ, "reLaunch", "/pages/yarn/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "inTransitClaim", (v) => Boolean(v && v._id === "claim_usr_w_live_01_2026W48"), { label: "yarn inTransitClaim" });
    tap(WEAVER_PROJ, ".arrive-strip");
    await waitForData(WEAVER_PROJ, "showArriveSheet", (v) => v === true, { timeoutMs: 5000, label: "yarn showArriveSheet" });
    tap(WEAVER_PROJ, "button.sheet-btn-allow");
    await waitForData(WEAVER_PROJ, "inTransitClaim", (v) => !v || !v._id, { timeoutMs: 8000, label: "yarn received confirmed" });
    if (getData(WEAVER_PROJ, "redeemableSkeins") >= 1 && getData(WEAVER_PROJ, "remainingSkeins") >= 1) {
      tap(WEAVER_PROJ, ".yarn-add-btn");
      await sleep(250);
    }
    recordShot(WEAVER_PROJ, "18-weaver-yarn.jpg");
    summary.weaverPages.push("pages/yarn/index");
    summary.checks.yarnConfirmedReceived = true;

    nav(WEAVER_PROJ, "navigateTo", "/pages/bank-card/index", ["--wait", "1"]);
    await sleep(300);
    input(WEAVER_PROJ, 'input.big-input[data-field="realName"]', "林织巧");
    input(WEAVER_PROJ, 'input.big-input[data-field="bankCardNo"]', "6214830012349988");
    input(WEAVER_PROJ, 'input.big-input[data-field="bankName"]', "招商银行嘉兴分行");
    await sleep(250);
    recordShot(WEAVER_PROJ, "19-weaver-bank-card.jpg");
    tap(WEAVER_PROJ, "button.v10-cta");
    await sleep(900);
    const updatedUserAfterCard = readDb().users.find((u) => u._id === "usr_w_live_01");
    assert.equal(updatedUserAfterCard?.bankCardLast4, "9988", "Expected bankCardLast4 updated to 9988");
    summary.weaverPages.push("pages/bank-card/index");
    summary.checks.bankCardUpdatedLast4 = "9988";

    nav(WEAVER_PROJ, "navigateTo", "/pages/tickets/index", ["--wait", "1"]);
    await sleep(300);
    tap(WEAVER_PROJ, '.issue-opt[data-val="pattern_bug"]');
    input(WEAVER_PROJ, "input.big-input", "图解第 4 圈收口留线长度请确认");
    await sleep(200);
    tap(WEAVER_PROJ, "button.v10-cta");
    await sleep(800);
    const newTicket = readDb().tickets.find((t) => String(t.content || "").includes("收口留线长度"));
    assert(newTicket, "Expected newly submitted weaver ticket in DB");
    await adminCall("admin.resolveTicket", { ticketId: newTicket._id, reply: "第 4 圈收口留 15 厘米藏线即可。", nextStatus: "resolved" });
    nav(WEAVER_PROJ, "redirectTo", "/pages/tickets/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "tickets", (arr) => Array.isArray(arr) && arr.some((t) => t._id === newTicket._id && t.resolved === true), { label: "resolved ticket on UI" });
    recordShot(WEAVER_PROJ, "20-weaver-tickets.jpg");
    summary.weaverPages.push("pages/tickets/index");
    summary.checks.ticketRoundTrip = newTicket._id;

    nav(WEAVER_PROJ, "navigateTo", "/pages/address/index", ["--wait", "1"]);
    await sleep(300);
    tap(WEAVER_PROJ, ".l1-card button.wx-cta");
    await waitForData(WEAVER_PROJ, "savedNotice", (v) => typeof v === "string" && v.length > 0, { timeoutMs: 8000, label: "address savedNotice" });
    recordShot(WEAVER_PROJ, "21-weaver-address.jpg");
    const liveAfterAddr = readDb().users.find((u) => u._id === "usr_w_live_01");
    assert.equal(liveAfterAddr?.doudianAddrSyncState, "dirty_addr_changed", "Expected live weaver address edit to trip dirty_addr_changed");
    summary.weaverPages.push("pages/address/index");
    summary.checks.addressDirtyGuard = liveAfterAddr?.doudianAddrSyncState;

    await clientAuthLogin("mp-weaver", "oid_w_new_1213", "wx_phone_13900001213", "本地测试报名");
    wireWeaver("oid_w_new_1213");
    mockWx(WEAVER_PROJ, "chooseMedia", {
      errMsg: "chooseMedia:ok",
      type: "image",
      tempFiles: [
        { tempFilePath: "/assets/guides/front-ok.png", size: 2048, fileType: "image" },
        { tempFilePath: "/assets/guides/side-ok.png", size: 2048, fileType: "image" },
        { tempFilePath: "/assets/guides/front-ok.png", size: 2048, fileType: "image" },
      ],
    });
    nav(WEAVER_PROJ, "reLaunch", "/pages/funnel/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "wizardStep", (v) => v === "welcome", { label: "funnel welcome" });
    await waitForData(WEAVER_PROJ, "loggedIn", (v) => v === true, { label: "funnel loggedIn" });
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "wizardStep", (v) => v === "region", { timeoutMs: 8000, label: "funnel region" });
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "wizardStep", (v) => v === "years", { label: "funnel years" });
    tap(WEAVER_PROJ, '.option-item[data-val="1_3"]');
    await waitForData(WEAVER_PROJ, "wizardStep", (v) => v === "daily_time", { label: "funnel daily_time" });
    tap(WEAVER_PROJ, '.option-item[data-min="240"]');
    await waitForData(WEAVER_PROJ, "wizardStep", (v) => v === "portfolio", { label: "funnel portfolio" });
    tap(WEAVER_PROJ, "button.v10-ghost");
    await waitForData(WEAVER_PROJ, "portfolioPhotoFileIds", (v) => Array.isArray(v) && v.length >= 3, { timeoutMs: 10_000, label: "3 portfolio photos" });
    recordShot(WEAVER_PROJ, "22-weaver-funnel-step1.jpg");
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "portfolioSubmitted", (v) => v === true, { timeoutMs: 10_000, label: "portfolioSubmitted" });

    const newCand = readDb().users.find((u) => u.weaverOpenid === "oid_w_new_1213");
    assert(newCand, "New funnel candidate user missing in DB");
    await adminCall("admin.funnelPassPortfolio", { userId: newCand._id });
    tap(WEAVER_PROJ, ".bar-foot button.v10-ghost");
    await waitForData(WEAVER_PROJ, "portfolioApproved", (v) => v === true, { timeoutMs: 8000, label: "portfolioApproved" });
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "funnelStage", (v) => v === "trial_make", { timeoutMs: 8000, label: "funnel trial_make" });

    mockWx(WEAVER_PROJ, "chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: "/assets/guides/front-ok.png", size: 2048, fileType: "image" }] });
    tap(WEAVER_PROJ, '.bar-foot button.v10-cta[data-k="trialSubStep"][data-v="photos"]');
    await waitForData(WEAVER_PROJ, "trialSubStep", (v) => v === "photos", { label: "trial photos substep" });
    tap(WEAVER_PROJ, '.trial-slot[data-slot="front"]');
    await waitForData(WEAVER_PROJ, "trialFrontPhoto", (v) => typeof v === "string" && v.startsWith("cloud://"), { timeoutMs: 8000, label: "trialFrontPhoto" });
    tap(WEAVER_PROJ, '.trial-slot[data-slot="side"]');
    await waitForData(WEAVER_PROJ, "trialSidePhoto", (v) => typeof v === "string" && v.startsWith("cloud://"), { timeoutMs: 8000, label: "trialSidePhoto" });
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "trialSubmitted", (v) => v === true, { timeoutMs: 8000, label: "trialSubmitted" });
    await adminCall("admin.funnelPassTrialPhotos", { userId: newCand._id });
    tap(WEAVER_PROJ, ".bar-foot button.v10-ghost");
    await waitForData(WEAVER_PROJ, "funnelStage", (v) => v === "sample_inspect", { timeoutMs: 8000, label: "funnel sample_inspect" });

    tap(WEAVER_PROJ, '.v10-link-btn[data-k="sampleSubStep"][data-v="manual_addr"]');
    await waitForData(WEAVER_PROJ, "sampleSubStep", (v) => v === "manual_addr", { label: "sample manual_addr" });
    input(WEAVER_PROJ, 'input.big-input[data-field="contactName"]', "周新巧");
    input(WEAVER_PROJ, 'input.big-input[data-field="contactPhone"]', "13966668899");
    input(WEAVER_PROJ, 'input.big-input[data-field="addrDetail"]', "湖墅南路 168 号 1 幢");
    await sleep(200);
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "sampleSubStep", (v) => v === "pickup", { timeoutMs: 5000, label: "sample pickup" });
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "sampleShippedAt", (v) => typeof v === "number" && v > 0, { timeoutMs: 10_000, label: "sampleShippedAt" });

    const funnelDoc = readDb().recruitFunnel.find((f) => f.userId === newCand._id);
    await adminCall("admin.funnelSampleInspect", { userId: newCand._id, trackingNo: funnelDoc?.sampleTrackingNo || "SF_SAMPLE_NEW_01", passed: true });
    tap(WEAVER_PROJ, ".bar-foot button.v10-ghost");
    await waitForData(WEAVER_PROJ, "funnelStage", (v) => v === "pending_contract", { timeoutMs: 8000, label: "funnel pending_contract" });

    if (getData(WEAVER_PROJ, "onboardStep") === "address") {
      if (!getData(WEAVER_PROJ, "hasSavedAddress") && !getData(WEAVER_PROJ, "manualAddrMode")) {
        tap(WEAVER_PROJ, ".bar-foot button.wx-cta");
      } else {
        tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
      }
      await waitForData(WEAVER_PROJ, "onboardStep", (v) => v === "contract", { timeoutMs: 8000, label: "onboardStep contract" });
    }
    tap(WEAVER_PROJ, ".agree-row");
    await sleep(200);
    recordShot(WEAVER_PROJ, "23-weaver-funnel-contract.jpg");
    tap(WEAVER_PROJ, ".bar-foot button.v10-cta");
    await waitForData(WEAVER_PROJ, "funnelStage", (v) => v === "approved", { timeoutMs: 8000, label: "funnel approved" });
    summary.weaverPages.push("pages/funnel/index");

    const graduatedUser = readDb().users.find((u) => u._id === newCand._id);
    assert(graduatedUser?.weaverNo && !graduatedUser.weaverNo.includes("4"), `Expected valid non-4 weaverNo, got ${graduatedUser?.weaverNo}`);
    await adminCall("admin.shipStarterKit", { userId: newCand._id, trackingNo: "ZT998877665544" });
    wireWeaver("oid_w_new_1213");
    nav(WEAVER_PROJ, "reLaunch", "/pages/workbench/index", ["--wait", "1"]);
    await waitForData(WEAVER_PROJ, "starterKitStatus", (v) => v === "shipped", { timeoutMs: 8000, label: "starterKit shipped" });
    tap(WEAVER_PROJ, ".kit-strip");
    await waitForData(WEAVER_PROJ, "starterKitStatus", (v) => v === "received", { timeoutMs: 8000, label: "starterKit received" });
    recordShot(WEAVER_PROJ, "24-weaver-funnel-graduated.jpg");
    summary.checks.funnelGraduated = { userId: newCand._id, weaverNo: graduatedUser.weaverNo, starterKitConfirmed: true };

    console.log("=== PART 4: mp-buyer confirm receipt ===");
    await devPost("/__dev/simulate-kuaidi100", { packageId: buyerPkgId, state: "picked_up", trackingNo: "ZT665544332211" });
    nav(BUYER_PROJ, "reLaunch", "/pages/order/index", ["--wait", "1"]);
    await waitForData(BUYER_PROJ, "orders", (arr) => Array.isArray(arr) && arr.some((o) => (o.orderId === buyerOrderId || o._id === buyerOrderId) && o.packageStatus === "shipped"), { timeoutMs: 8000, label: "buyer order shipped" });
    tap(BUYER_PROJ, `.refund-actions .btn-primary[data-package-id="${buyerPkgId}"]`, ["--wait-for-selector", `.refund-actions .btn-primary[data-package-id="${buyerPkgId}"]`]);
    await waitForData(BUYER_PROJ, "orders", (arr) => Array.isArray(arr) && arr.some((o) => (o.orderId === buyerOrderId || o._id === buyerOrderId) && o.packageStatus === "signed"), { timeoutMs: 8000, label: "buyer order signed" });
    recordShot(BUYER_PROJ, "25-buyer-confirm-receipt.jpg");
    summary.checks.buyerConfirmReceipt = { buyerOrderId, buyerPkgId, status: "signed" };

    console.log("=== PART 5: Console error audit ===");
    const weaverErrs = ide("get_simulator_console", ["--project", WEAVER_PROJ, "--command", "grep -iE 'TypeError|ReferenceError|SyntaxError|Unhandled'"]);
    const buyerErrs = ide("get_simulator_console", ["--project", BUYER_PROJ, "--command", "grep -iE 'TypeError|ReferenceError|SyntaxError|Unhandled'"]);
    summary.consoleErrors = {
      mpWeaver: String(weaverErrs?.output ?? weaverErrs?.logs ?? "").trim(),
      mpBuyer: String(buyerErrs?.output ?? buyerErrs?.logs ?? "").trim(),
    };

    const uniqueWeaverPages = [...new Set(summary.weaverPages)];
    const uniqueBuyerPages = [...new Set(summary.buyerPages)];
    summary.coverage = {
      weaverPagesVisited: uniqueWeaverPages.length,
      weaverPagesTotal: 14,
      buyerPagesVisited: uniqueBuyerPages.length,
      buyerPagesTotal: 2,
      screenshotsSaved: summary.screenshots.length,
    };
    assert.equal(uniqueWeaverPages.length, 14, `Expected 14/14 mp-weaver pages, got ${uniqueWeaverPages.length}: ${uniqueWeaverPages.join(", ")}`);
    assert.equal(uniqueBuyerPages.length, 2, `Expected 2/2 mp-buyer pages, got ${uniqueBuyerPages.length}`);

    fs.writeFileSync(path.join(OUT_DIR, "28-mp-devtools-summary.json"), JSON.stringify(summary, null, 2), "utf8");
    console.log("\n=== MP DevTools Full-UI Summary ===");
    console.log(JSON.stringify(summary.coverage, null, 2));
    console.log(JSON.stringify(summary.checks, null, 2));
  } finally {
    // Only restore wx APIs that were actually mocked in this run (restoring unmocked methods clobbers wx[m] to undefined)
    for (const [proj, set] of mockedByProj.entries()) {
      for (const m of set) restoreWx(proj, m);
    }
    try {
      wireWeaver("oid_w_live_01", "http://127.0.0.1:3880");
      nav(WEAVER_PROJ, "reLaunch", "/pages/workbench/index");
    } catch {}
    try {
      ide("close_project_window", ["--project", BUYER_PROJ]);
    } catch {}
    if (!KEEP_SERVER && SERVER_PID) {
      try { process.kill(SERVER_PID, "SIGTERM"); } catch {}
      try { fs.rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
    }
  }
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  const argPath = path.resolve(process.argv[1]);
  const modPath = fileURLToPath(metaUrl);
  if (argPath === modPath) return true;
  try {
    return fs.realpathSync(argPath) === fs.realpathSync(modPath);
  } catch {
    return false;
  }
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error("[verify-mp-devtools] FAILED:", err);
    process.exit(1);
  });
}

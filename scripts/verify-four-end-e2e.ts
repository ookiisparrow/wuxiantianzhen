#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  REPO_ROOT,
  buildIsolatedEnv,
  fetchJson,
  readDbSnapshot,
  sleep,
  verifyPersistedDoubleEntryLedger,
  waitForCondition,
} from "./sim/_lib/cloudSim.ts";
import {
  SIM_STYLES,
  makeOrderId,
  makeSimWeavers,
  makeTwinAddress,
  makeTwinBill,
  makeTwinOrder,
  makeTwinParcel,
  makeTwinProduct,
} from "./sim/_lib/twinFixtures.ts";
import {
  bootstrapTwinStack,
  closeDedicatedEgoSpace,
  runEgoBrowserScript,
  type TwinStackHandle,
} from "./sim/_lib/twinStack.ts";

const RUN_ID = process.argv.includes("--run-id")
  ? String(process.argv[process.argv.indexOf("--run-id") + 1] || "four-end-e2e-1213")
  : "four-end-e2e-1213";
const TWIN_PORT = 3995;
const CLOUD_PORT = 3999;
const WORKSTATION_PORT = 3989;
const DOUDIAN_EGO_SPACE = "wxtz-four-end-doudian";
const ADMIN_EGO_SPACE = "wxtz-four-end-admin";
const WEAVER_PROJ = path.join(REPO_ROOT, "packages/mp-weaver");
const OUT_DIR = path.join(REPO_ROOT, ".verify-artifacts", RUN_ID);
const QC_REQUIRED_CREDIT_SCORE = 100;
fs.mkdirSync(OUT_DIR, { recursive: true });

interface WechatIdeResult {
  success?: boolean;
  status?: string;
  data?: unknown;
  result?: { result?: unknown };
  imageWidth?: number;
  imageHeight?: number;
  currentPage?: { path?: string };
  pagePath?: string;
  path?: string;
  route?: string;
  output?: string;
  logs?: string;
}

interface WechatIdeResponse {
  ok?: boolean;
  status?: string;
  result?: WechatIdeResult;
}

interface PendingReviewCard {
  _id: string;
  [key: string]: unknown;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function ide(tool: string, args: string[] = []): WechatIdeResult {
  const out = execFileSync("wechatide", ["-c", "antigravity", tool, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const s = out.indexOf("{");
  const e = out.lastIndexOf("}");
  if (s < 0 || e < s) throw new Error(`Unexpected wechatide ${tool} output: ${out.slice(0, 400)}`);
  const parsed = JSON.parse(out.slice(s, e + 1)) as WechatIdeResponse;
  if (parsed?.status === "pending" || parsed?.result?.status === "pending") {
    throw new Error(`WeChat DevTools requires approval on ${tool}: ${JSON.stringify(parsed)}`);
  }
  if (!parsed.ok || parsed?.result?.success === false) {
    throw new Error(`wechatide ${tool} failed: ${JSON.stringify(parsed).slice(0, 600)}`);
  }
  return parsed.result ?? {};
}

const nav = (action: string, url?: string, extra: string[] = []) =>
  ide("automation_navigate", ["--project", WEAVER_PROJ, "--action", action, ...(url ? ["--url", url] : []), ...extra]);
const tap = (selector: string, extra: string[] = []) =>
  ide("automation_element_action", ["--project", WEAVER_PROJ, "--action", "tap", "--selector", selector, ...extra]);
const input = (selector: string, value: string, extra: string[] = []) =>
  ide("automation_element_action", ["--project", WEAVER_PROJ, "--action", "input", "--selector", selector, "--value", value, ...extra]);
const getData = (dataPath = "") =>
  ide("automation_page_action", ["--project", WEAVER_PROJ, "--action", "getData", ...(dataPath ? ["--data-path", dataPath] : [])]).data;
const evalFn = (fnSource: string) =>
  ide("automation_evaluate", ["--project", WEAVER_PROJ, "--fn-source", fnSource])?.result?.result;
const runtimeInfo = () => ide("automation_runtime_info", ["--project", WEAVER_PROJ, "--action", "currentPage"]);

const mockedWxMethods = new Set<string>();
const mockWx = (method: string, resultObj: Record<string, unknown>) => {
  ide("automation_wx_api", ["--project", WEAVER_PROJ, "--action", "mock", "--method", method, "--result", JSON.stringify(resultObj)]);
  mockedWxMethods.add(method);
};
const restoreAllWx = () => {
  for (const m of mockedWxMethods) {
    try { ide("automation_wx_api", ["--project", WEAVER_PROJ, "--action", "restore", "--method", m]); } catch {}
  }
  mockedWxMethods.clear();
};

const screenshots: string[] = [];
function shotMp(name: string) {
  const fp = path.join(OUT_DIR, name);
  const res = ide("simulator_screenshot", ["--project", WEAVER_PROJ, "--path", fp]);
  screenshots.push(name);
  console.log(`[shot:mp] ${name} (${res.imageWidth}x${res.imageHeight})`);
}

async function waitForAppReady(timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const ok = evalFn("function() { const a = typeof getApp === 'function' ? getApp() : null; return Boolean(a && a.globalData); }");
      if (ok) return;
    } catch {}
    await sleep(400);
  }
  throw new Error("Timed out waiting for mp-weaver getApp().globalData");
}

function wireWeaver(openid: string, apiBase: string) {
  const fn = `function() {
    const a = getApp();
    a.globalData.localDev = { enabled: true, apiUrl: ${JSON.stringify(`${apiBase}/wxtz-api`)}, openid: ${JSON.stringify(openid)} };
    Object.assign(a.globalData, { _dashboardCache: null, _dashboardInFlight: null, cachedPackages: null, cachedPackagesAt: 0 });
    try { wx.setStorageSync("wxtz_local_openid_v1", ${JSON.stringify(openid)}); } catch (e) {}
    return a.globalData.localDev;
  }`;
  return evalFn(fn);
}

async function waitForData<T = unknown>(
  dataPath: string,
  predicate: (v: unknown) => boolean,
  opts: { timeoutMs?: number; pollMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const pollMs = opts.pollMs ?? 300;
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      last = getData(dataPath);
      if (predicate(last)) return last as T;
    } catch {}
    await sleep(pollMs);
  }
  throw new Error(`waitForData timeout (${opts.label ?? dataPath}): last=${JSON.stringify(last)?.slice(0, 400)}`);
}

async function waitForRoute(expectedRoute: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    try {
      const info = runtimeInfo();
      last = String(info?.currentPage?.path ?? info?.pagePath ?? info?.path ?? info?.route ?? "");
      if (last.includes(expectedRoute)) return last;
    } catch {}
    await sleep(300);
  }
  throw new Error(`waitForRoute timeout (${expectedRoute}): last=${last}`);
}

async function enterHiddenReviewerLogin(): Promise<void> {
  for (let burst = 0; burst < 2; burst++) {
    for (let t = 0; t < 5; t++) tap(".version-footer");
    try {
      await waitForRoute("pages/reviewer-login/index", burst === 0 ? 2500 : 8000);
      return;
    } catch (err) {
      if (burst === 1) throw err;
    }
  }
}

async function alignCloudClockToDaytimeCst(stack: TwinStackHandle): Promise<void> {
  const realNowMs = Date.now();
  const cstNow = new Date(realNowMs + 8 * 3600_000);
  const cstHour = cstNow.getUTCHours();
  if (cstHour >= 9 && cstHour < 16) return;
  const today1030UtcMs = Date.UTC(cstNow.getUTCFullYear(), cstNow.getUTCMonth(), cstNow.getUTCDate(), 2, 30, 0, 0);
  const targetDaytimeUtcMs = today1030UtcMs > realNowMs ? today1030UtcMs : today1030UtcMs + 86_400_000;
  const advanceMs = Math.max(60_000, targetDaytimeUtcMs - realNowMs);
  const tShift = await fetchJson<{ ok: boolean; adminToken?: string }>(`${stack.cloudOrigin}/__dev/time`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ advanceMs }),
  });
  assert(tShift.ok && tShift.json.ok, `Daytime clock align failed: ${tShift.rawText}`);
  if (tShift.json.adminToken) {
    stack.adminToken = tShift.json.adminToken;
    await stack.wsApi("POST", "/api/workstation/config", { cloudAdminToken: stack.adminToken });
  }
  console.log(`[clock] Advanced isolated cloud clock by +${Math.round(advanceMs / 60_000)}m to 10:30 CST for daytime dispatch wave`);
}

const egoEnv = buildIsolatedEnv(process.env, {}, "four-end-admin");
async function runAdminEgo<T = Record<string, unknown>>(body: string, timeoutMs = 60_000): Promise<T> {
  const res = await runEgoBrowserScript<T>(
    `const fs = await import("node:fs");\n${body}`,
    { childEnv: egoEnv, timeoutMs },
  );
  if (!res.ok || !res.data) {
    throw new Error(`Admin ego-browser step failed: ${res.err ?? "empty result"}`);
  }
  return res.data;
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const stack = await bootstrapTwinStack({
    tag: "four-end-1213",
    twinPort: TWIN_PORT,
    cloudPort: CLOUD_PORT,
    workstationPort: WORKSTATION_PORT,
    egoSpaceName: DOUDIAN_EGO_SPACE,
    egoSessionId: DOUDIAN_EGO_SPACE,
    adminPasscode: "wxtz-four-end-passcode-2026",
    operatorId: "usr_admin_four_end",
    useCloudProxy: false,
    startWorkstation: true,
  });

  const adminUrl = `${stack.cloudOrigin}/?wsPort=${WORKSTATION_PORT}`;
  const EXT_ORDER_ID = makeOrderId(9, 1);

  try {
    await alignCloudClockToDaytimeCst(stack);

    const [cloudHealth, bootRes, wsHealth, sysHealth] = await Promise.all([
      fetchJson(`${stack.cloudOrigin}/health`),
      fetchJson(`${stack.cloudOrigin}/__dev/bootstrap`),
      fetchJson(`${stack.wsOrigin}/health`),
      stack.cloudInvoke("system.health"),
    ]);
    assert(cloudHealth.ok && bootRes.ok && wsHealth.ok, "Doctor health check failed");
    fs.writeFileSync(
      path.join(OUT_DIR, "00-doctor.json"),
      JSON.stringify({ runId: RUN_ID, cloudOrigin: stack.cloudOrigin, wsOrigin: stack.wsOrigin, twinOrigin: stack.twin.origin, cloudHealth: cloudHealth.json, wsHealth: wsHealth.json, sysHealth }, null, 2),
      "utf8",
    );

    await stack.seedMomoStyleAndBind();
    const [w1] = makeSimWeavers({ idPrefix: "fe", noBase: 26200, phonePrefix: "1381200", addrPrefix: "addr_fe", streetBase: 200 });
    assert(w1, "Expected w1 weaver fixture");
    await stack.seedWeavers([w1], { dailyCapacityMin: 480, stickerQty: 4 });
    await stack.cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: QC_REQUIRED_CREDIT_SCORE, acceptingOrders: true });
    const bagCode = w1.bagCodes[0];
    assert(bagCode, "Expected generated bag sticker code for w1");
    for (const seedUid of ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02"]) {
      await stack.cloudInvoke("admin.manageWeaverStatus", { userId: seedUid, acceptingOrders: false }).catch(() => {});
    }

    const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
    const twinOrder = makeTwinOrder({
      orderId: EXT_ORDER_ID,
      skuCode: "TZ-SASA-01",
      productId: "3700000001",
      productName: "天真宝宝·sasa 挂件",
      paidFen: 5800,
      createdAgoSec: 900,
    });
    await stack.chaosReset();
    await stack.chaosSeed({
      products: baseProducts,
      addresses: [makeTwinAddress(w1, true)],
      orders: [twinOrder],
      aftersales: [],
      parcels: [],
      shippingBills: [],
    });

    console.log("=== PHASE A: Doudian order -> Admin Web Console + Workstation live pull ===");
    const phaseARes = await runAdminEgo<{ doudianTitle: string; wsOnline: boolean; syncToast: string }>(`
      const task = await taskSpace(${JSON.stringify(ADMIN_EGO_SPACE)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(`${stack.twin.origin}/ffa/morder/order/list`)});
      await page.waitForFunction(() => (document.body?.textContent || "").includes("仿真孪生"), undefined, { timeout: 15000 });
      await page.waitForTimeout(500);
      const doudianTitle = await page.title();
      await page.screenshot({ path: ${JSON.stringify(path.join(OUT_DIR, "01-doudian-new-order.png"))} });

      await page.goto(${JSON.stringify(adminUrl)});
      await page.waitForFunction(() => {
        const b = document.querySelector("#btnOpenAuth");
        return Boolean(b && b.textContent && b.textContent.includes("账号") && !document.body.classList.contains("helper-offline"));
      }, undefined, { timeout: 20000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: ${JSON.stringify(path.join(OUT_DIR, "02-admin-workstation-online.png"))} });

      await page.click("#btnManualMenu", { label: "Open manual wave menu" });
      await page.click('#manualMenuPopover button[data-wave="sync_all"]', { label: "Trigger live Doudian order sync" });
      await page.waitForFunction(() => {
        const t = document.querySelector("#toastText")?.textContent || "";
        return t.includes("同步完成");
      }, undefined, { timeout: 45000 });
      const syncToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      fs.writeFileSync(OUT_FILE, JSON.stringify({ doudianTitle, wsOnline: true, syncToast }), "utf8");
    `, 90_000);
    screenshots.push("01-doudian-new-order.png", "02-admin-workstation-online.png");
    console.log("[phaseA] Admin+Workstation live sync:", phaseARes);

    const cardAfterPull = await waitForCondition(async () => {
      const c = await stack.cloudInvoke<{ found: boolean; packageId?: string; packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
      return c.found && c.packageId ? c : null;
    }, { timeoutMs: 15_000, pollMs: 300, label: "order pulled into cloud DB" });
    const pkgId = cardAfterPull.packageId!;

    await stack.cloudDevCron("cron.dispatchTick");
    const cardAfterDispatch = await stack.cloudInvoke<{ found: boolean; packageId?: string; packageStatus?: string; weaverNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
    assert.equal(cardAfterDispatch.packageStatus, "offered", `Expected offered, got ${JSON.stringify(cardAfterDispatch)}`);
    assert.equal(cardAfterDispatch.weaverNo, w1.weaverNo, `Expected assigned to ${w1.weaverNo}, got ${cardAfterDispatch.weaverNo}`);

    await runAdminEgo(`
      const task = await taskSpace(${JSON.stringify(ADMIN_EGO_SPACE)});
      const page = task.page("p1");
      await page.reload();
      await page.waitForFunction(() => !document.body.classList.contains("helper-offline"), undefined, { timeout: 15000 });
      await page.waitForTimeout(400);
      await page.screenshot({ path: ${JSON.stringify(path.join(OUT_DIR, "03-admin-order-pulled-and-offered.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
    `);
    screenshots.push("03-admin-order-pulled-and-offered.png");

    console.log("=== PHASE B: Real WeChat DevTools weaver fulfillment + 5-tap blind QC ===");
    ide("open_project_window", ["--project", WEAVER_PROJ]);
    await waitForAppReady();
    const wxCheck = evalFn("function() { return typeof wx.chooseMedia + '|' + typeof wx.scanCode + '|' + typeof wx.showModal; }");
    if (wxCheck !== "function|function|function") {
      console.log("[heal] Refreshing mp-weaver simulator to restore native wx.* APIs");
      ide("simulator_refresh", ["--project", WEAVER_PROJ]);
      await sleep(1500);
      await waitForAppReady();
    }

    wireWeaver(w1.openid, stack.cloudOrigin);
    mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: "/assets/guides/front-ok.png", size: 2048, fileType: "image" }] });
    mockWx("scanCode", { errMsg: "scanCode:ok", result: bagCode, scanType: "QR_CODE" });
    mockWx("showModal", { errMsg: "showModal:ok", confirm: true, cancel: false });

    nav("reLaunch", "/pages/workbench/index", ["--wait", "1"]);
    await waitForData(
      "",
      (d) =>
        isRecord(d) &&
        ((isRecord(d.primaryOffer) && d.primaryOffer._id === pkgId) ||
          (Array.isArray(d.otherOffers) && d.otherOffers.some((o) => isRecord(o) && o._id === pkgId))),
      { timeoutMs: 12_000, label: "douyin offer on workbench" },
    );
    shotMp("04-mp-weaver-douyin-offer.jpg");

    nav("navigateTo", `/pages/offer-detail/index?packageId=${pkgId}`, ["--wait", "1"]);
    await waitForData("pkg", (v) => isRecord(v) && v._id === pkgId, { label: "offer-detail pkg" });
    tap('button.v10-cta[data-decision="accept"]');
    await waitForRoute("pages/work/index", 10_000);
    await waitForData("headWork", (v) => isRecord(v) && v._id === pkgId, { timeoutMs: 10_000, label: "headWork making" });
    shotMp("05-mp-weaver-accepted-making.jpg");

    nav("navigateTo", `/pages/pattern/index?packageId=${pkgId}`, ["--wait", "1"]);
    await waitForData("currStep", (v) => Boolean(v), { label: "pattern loaded" });
    let patternStepsWalked = 0;
    for (let i = 0; i < 20; i++) {
      if (getData("isLastStep") === true) break;
      tap('button.next-round-btn[data-delta="1"]');
      patternStepsWalked++;
      await sleep(180);
    }
    assert.equal(getData("isLastStep"), true, "Pattern should reach final step");
    shotMp("06-mp-weaver-pattern-done.jpg");

    tap("button.done-btn");
    await waitForRoute("pages/submit/index", 10_000);
    await waitForData("step", (v) => v === "front", { label: "submit front" });
    tap('.upload-area[data-slot="frontOnScaleCard"]');
    await waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: "submit auto-advance side" });
    tap('.upload-area[data-slot="sidePlumpness"]');
    await waitForData("sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "side photo uploaded" });
    tap("button.v10-cta");
    await waitForData("step", (v) => v === "photo_wait", { timeoutMs: 10_000, label: "submit photo_wait" });
    shotMp("07-mp-weaver-photos-submitted.jpg");

    nav("switchTab", "/pages/income/index", ["--wait", "1"]);
    await waitForData("payableYuan", (v) => typeof v === "string", { label: "income loaded" });
    tap('.utility-link[data-url="/pages/about/index"]');
    await waitForRoute("pages/about/index", 8000);
    await sleep(250);
    await enterHiddenReviewerLogin();
    wireWeaver("oid_staff_rev_01", stack.cloudOrigin);
    input('input.big-input[data-field="username"]', "rev_01");
    input('input.big-input[data-field="password"]', "123456");
    await sleep(200);
    tap("button.v10-cta");
    await waitForRoute("pages/reviewer/index", 8000);

    const dbRev = (readDbSnapshot(stack.cloudDbFile).collections.photoReviews ?? []).find(
      (r) => r.targetId === pkgId && r.status === "pending",
    ) as { _id: string } | undefined;
    assert(dbRev?._id, `Missing pending photoReview in DB for ${pkgId}`);
    const pendingList = await waitForData<PendingReviewCard[]>(
      "pendingReviews",
      (arr) => Array.isArray(arr) && arr.some((r) => isRecord(r) && r._id === dbRev._id),
      { label: "reviewer pendingReviews" },
    );
    const revCard = pendingList.find((r) => r._id === dbRev._id);
    assert(revCard && !("weaverId" in revCard) && !("targetId" in revCard), "Blind QC violated: weaverId or targetId exposed");

    tap(`.queue-card[data-id="${dbRev._id}"]`);
    await waitForData("activeCard", (v) => isRecord(v) && v._id === dbRev._id, { label: "activeCard opened" });
    await sleep(2300);
    assert.equal(getData("minDwellReady"), true, "Expected minDwellReady after 2.3s");
    assert.equal(getData("hasPhotoError"), false, "Expected uploaded PNG to render cleanly");
    shotMp("08-mp-reviewer-blind-qc.jpg");
    tap('button.v-exquisite[data-verdict="exquisite"]');
    await waitForData("activeCard", (v) => !isRecord(v) || !v._id || v._id !== dbRev._id, { timeoutMs: 8000, label: "exquisite verdict submitted" });
    tap(".exit-btn");
    await waitForRoute("pages/income/index", 8000);

    wireWeaver(w1.openid, stack.cloudOrigin);
    nav("reLaunch", `/pages/submit/index?packageId=${pkgId}&step=seal&channel=douyin_online`, ["--wait", "1"]);
    await waitForData("step", (v) => v === "seal", { label: "seal step" });
    tap('.action-card[data-kind="bag"]');
    await waitForData("bagStickerCode", (v) => v === bagCode, { label: "scanned bagCode" });
    tap('.action-card[data-slot="sealedPhotoFileId"]');
    await waitForData("sealedPhotoFileId", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "sealed photo uploaded" });
    shotMp("09-mp-weaver-bag-sealed.jpg");
    tap("button.v10-cta");
    await waitForData("step", (v) => v === "douyin_wait", { timeoutMs: 10_000, label: "douyin_wait after seal" });
    shotMp("10-mp-weaver-waiting-courier.jpg");

    const cardReady = await stack.cloudInvoke<{ packageStatus?: string; bagQrCode?: string; trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
    assert.equal(cardReady.packageStatus, "ready_to_ship", `Expected ready_to_ship, got ${JSON.stringify(cardReady)}`);
    assert.equal(cardReady.bagQrCode, bagCode);
    assert(!cardReady.trackingNo, "Expected no trackingNo before workstation online-ship");

    console.log("=== PHASE C: Admin + Workstation live online-ship on Doudian -> Weaver scans real waybill ===");
    const dispatchUi = await runAdminEgo<{ dispatchToast: string }>(`
      const task = await taskSpace(${JSON.stringify(ADMIN_EGO_SPACE)});
      const page = task.page("p1");
      await page.reload();
      await page.waitForFunction(() => !document.body.classList.contains("helper-offline"), undefined, { timeout: 15000 });
      await page.waitForTimeout(400);
      await page.click("#btnManualMenu", { label: "Open manual wave menu" });
      await page.click('#manualMenuPopover button[data-wave="dispatch_all"]', { label: "Start live Doudian online-ship wave" });
      await page.waitForTimeout(400);
      const hasConfirm = await page.evaluate(() => Boolean(document.querySelector("#confirmModal[open] #btnCfmOk")));
      if (hasConfirm) await page.click("#confirmModal[open] #btnCfmOk", { label: "Confirm dispatch wave" });
      await page.waitForFunction(() => {
        const t = document.querySelector("#toastText")?.textContent || "";
        return t.includes("发件波次完成") && t.includes("回读运单");
      }, undefined, { timeout: 60000 });
      const dispatchToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      await page.waitForTimeout(400);
      await page.screenshot({ path: ${JSON.stringify(path.join(OUT_DIR, "11-admin-dispatched-waybill.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ dispatchToast }), "utf8");
    `, 90_000);
    screenshots.push("11-admin-dispatched-waybill.png");
    console.log("[phaseC] Dispatch wave toast:", dispatchUi.dispatchToast);

    const cardWithWaybill = await waitForCondition(async () => {
      const c = await stack.cloudInvoke<{ trackingNo?: string; packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
      return c.trackingNo ? c : null;
    }, { timeoutMs: 15_000, pollMs: 300, label: "waybill uploaded to cloud DB" });
    const bookedTrackingNo = cardWithWaybill.trackingNo!;
    const twinAfterShip = await stack.chaosState();
    assert.equal(twinAfterShip.submittedOnlinePosts.length, 1, `Expected 1 real Doudian online-ship post, got ${twinAfterShip.submittedOnlinePosts.length}`);
    console.log("[phaseC] Live Doudian waybill captured:", bookedTrackingNo);

    mockWx("scanCode", { errMsg: "scanCode:ok", result: bookedTrackingNo, scanType: "BARCODE" });
    nav("reLaunch", `/pages/submit/index?packageId=${pkgId}`, ["--wait", "1"]);
    await waitForData("boundTrackingNo", (v) => v === bookedTrackingNo, { timeoutMs: 10_000, label: "real boundTrackingNo on mp-weaver" });
    tap('button.v10-cta[data-kind="douyin"]');
    await waitForData("labelVerified", (v) => v === true, { timeoutMs: 8000, label: "douyin waybill verified on mp-weaver" });
    shotMp("12-mp-weaver-waybill-verified.jpg");

    console.log("=== PHASE D: Pickup + bill reconcile -> confirm signed -> 7d settle -> bank payout -> 0-diff ledger ===");
    await stack.chaosSeed({
      mode: "merge",
      parcels: [makeTwinParcel({ orderId: EXT_ORDER_ID, trackingNo: bookedTrackingNo, pickedUp: true })],
      shippingBills: [makeTwinBill({ billId: "BILL_4END_01", trackingNo: bookedTrackingNo, amountFen: 420 })],
    });

    await runAdminEgo(`
      const task = await taskSpace(${JSON.stringify(ADMIN_EGO_SPACE)});
      const page = task.page("p1");
      await page.click("#btnManualMenu", { label: "Open manual wave menu" });
      await page.click('#manualMenuPopover button[data-wave="reconcile"]', { label: "Reconcile parcels and bills from Doudian" });
      await page.waitForFunction(() => {
        const t = document.querySelector("#toastText")?.textContent || "";
        return t.includes("包裹与运费对账完成");
      }, undefined, { timeout: 45000 });
      await page.waitForTimeout(400);
      await page.click("#btnManualMenu", { label: "Open manual menu for CSV / sign view" });
      await page.click('#manualMenuPopover button[data-tab="csv"]', { label: "Open in-transit manual sign list" });
      await page.waitForSelector(${JSON.stringify(`button[data-confirm-signed="${pkgId}"]`)}, { timeout: 10000 });
      await page.click(${JSON.stringify(`button[data-confirm-signed="${pkgId}"]`)}, { label: "Confirm buyer signed parcel" });
      await page.waitForFunction((pid) => !document.querySelector(\`button[data-confirm-signed="\${pid}"]\`), ${JSON.stringify(pkgId)}, { timeout: 10000 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: ${JSON.stringify(path.join(OUT_DIR, "13-admin-parcel-reconciled-and-signed.png"))} });
      fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
    `, 90_000);
    screenshots.push("13-admin-parcel-reconciled-and-signed.png");

    const cardSigned = await stack.cloudInvoke<{ packageStatus?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
    assert.equal(cardSigned.packageStatus, "signed", `Expected signed, got ${JSON.stringify(cardSigned)}`);

    nav("navigateTo", "/pages/bank-card/index", ["--wait", "1"]);
    await sleep(300);
    input('input.big-input[data-field="realName"]', w1.realName);
    input('input.big-input[data-field="bankCardNo"]', "6214830099887766");
    input('input.big-input[data-field="bankName"]', "招商银行嘉兴分行");
    await sleep(200);
    tap("button.v10-cta");
    await waitForCondition(async () => {
      const u = (readDbSnapshot(stack.cloudDbFile).collections.users ?? []).find((x) => x._id === w1.userId) as { bankCardLast4?: string } | undefined;
      return u?.bankCardLast4 === "7766" ? u : null;
    }, { timeoutMs: 8000, pollMs: 250, label: "w1 bankCardLast4 saved" });

    const timeRes = await fetchJson<{ ok: boolean; adminToken?: string }>(`${stack.cloudOrigin}/__dev/time`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ advanceMs: 8 * 86_400_000 }),
    });
    assert(timeRes.ok && timeRes.json.ok, `Time advance failed: ${timeRes.rawText}`);
    if (timeRes.json.adminToken) stack.adminToken = timeRes.json.adminToken;
    const settleCron = await stack.cloudDevCron("cron.dailySettleAndReconcile");
    console.log("[phaseD] 8-day settle cron:", settleCron);

    wireWeaver(w1.openid, stack.cloudOrigin);
    nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    const payableYuanBeforePayout = await waitForData<string>("payableYuan", (v) => typeof v === "string" && Number(v) > 0, { timeoutMs: 10_000, label: "w1 payableYuan > 0" });
    shotMp("14-mp-weaver-income-payable.jpg");
    console.log("[phaseD] w1 payableYuan before payout:", payableYuanBeforePayout);

    const payoutUi = await runAdminEgo<{ settleToast: string }>(`
      const task = await taskSpace(${JSON.stringify(ADMIN_EGO_SPACE)});
      const page = task.page("p1");
      await page.goto(${JSON.stringify(adminUrl)});
      await page.waitForFunction(() => {
        const b = document.querySelector("#btnOpenAuth");
        return Boolean(b && b.textContent && b.textContent.includes("账号"));
      }, undefined, { timeout: 15000 });
      await page.click('button[data-tab="settings"]', { label: "Open settings tab" });
      await page.waitForSelector('button[data-settings-sec="money"]', { timeout: 10000 });
      await page.click('button[data-settings-sec="money"]', { label: "Open finance and payout section" });
      await page.waitForSelector("#btnExportBankPayout", { timeout: 10000 });
      await page.click("#btnExportBankPayout", { label: "Export bank payout CSV batch" });
      await page.waitForSelector("button[data-open-settle]", { timeout: 10000 });
      await page.click("button[data-open-settle]", { label: "Open bank remittance settlement modal" });
      await page.waitForSelector("#settlementModal[open] #btnSettleConfirm", { timeout: 10000 });
      await page.screenshot({ path: ${JSON.stringify(path.join(OUT_DIR, "15-admin-settlement-modal.png"))} });
      await page.click("#settlementModal[open] #btnSettleConfirm", { label: "Confirm bank remittance and write ledger" });
      await page.waitForFunction(() => !document.querySelector("#settlementModal[open]"), undefined, { timeout: 15000 });
      await page.waitForTimeout(300);
      const settleToast = await page.evaluate(() => document.querySelector("#toastText")?.textContent?.trim() || "");
      fs.writeFileSync(OUT_FILE, JSON.stringify({ settleToast }), "utf8");
    `, 60_000);
    screenshots.push("15-admin-settlement-modal.png");
    console.log("[phaseD] Bank remittance toast:", payoutUi.settleToast);

    wireWeaver(w1.openid, stack.cloudOrigin);
    nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    const payableYuanAfterPayout = await waitForData<string>("payableYuan", (v) => v === "0.00", { timeoutMs: 10_000, label: "w1 payableYuan === 0.00 after payout" });
    shotMp("16-mp-weaver-income-paid.jpg");

    const mpErrRes = ide("get_simulator_console", ["--project", WEAVER_PROJ, "--command", "grep -iE 'TypeError|ReferenceError|SyntaxError|Unhandled'"]);
    const mpConsoleErrors = String(mpErrRes?.output ?? mpErrRes?.logs ?? "").trim();
    assert.equal(mpConsoleErrors, "", `Uncaught mp-weaver simulator console errors: ${mpConsoleErrors}`);

    const finalReconcile = await stack.cloudDevCron("cron.dailySettleAndReconcile");
    const mismatches = isRecord(finalReconcile) && Array.isArray(finalReconcile.mismatches) ? finalReconcile.mismatches : [];
    assert.equal(mismatches.length, 0, `Expected 0 reconcile mismatches, got ${JSON.stringify(finalReconcile)}`);
    const ledgerAudit = verifyPersistedDoubleEntryLedger(stack.cloudDbFile);
    assert.equal(ledgerAudit.unbalancedEntryIds.length, 0, `Unbalanced ledger entries: ${JSON.stringify(ledgerAudit.unbalancedEntryIds)}`);
    assert.equal(ledgerAudit.accountDrifts.length, 0, `Weaver account drifts: ${JSON.stringify(ledgerAudit.accountDrifts)}`);
    assert.equal(ledgerAudit.negativeWalletCount, 0, "Negative weaver wallet detected");
    assert.equal(ledgerAudit.totalDebitFen, ledgerAudit.totalCreditFen, "Ledger debit != credit");

    fs.copyFileSync(stack.cloudDbFile, path.join(OUT_DIR, "db-snapshot.json"));
    const elapsedMs = Math.round(performance.now() - t0);
    const summary = {
      ok: true,
      runId: RUN_ID,
      elapsedMs,
      externalOrderId: EXT_ORDER_ID,
      packageId: pkgId,
      weaver: { userId: w1.userId, weaverNo: w1.weaverNo, realName: w1.realName, bagCode },
      bookedTrackingNo,
      patternStepsWalked,
      blindQcReviewId: dbRev._id,
      payableYuanBeforePayout,
      payableYuanAfterPayout,
      doudianSubmittedOnlinePosts: twinAfterShip.submittedOnlinePosts.length,
      shippingBillAmountFen: 420,
      mpConsoleErrors,
      finalReconcile,
      ledgerAudit,
      screenshots,
    };
    fs.writeFileSync(path.join(OUT_DIR, "17-four-end-summary.json"), JSON.stringify(summary, null, 2), "utf8");
    console.log("\n=== Four-End Live Joint E2E Summary ===");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    restoreAllWx();
    try {
      wireWeaver("oid_w_live_01", "http://127.0.0.1:3880");
      nav("reLaunch", "/pages/workbench/index");
    } catch {}
    await closeDedicatedEgoSpace(ADMIN_EGO_SPACE, undefined, egoEnv).catch(() => {});
    await stack.cleanup();
  }
}

main().catch((err) => {
  console.error("[verify-four-end-e2e] FAILED:", err);
  process.exit(1);
});

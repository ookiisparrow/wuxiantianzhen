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
  ? String(process.argv[process.argv.indexOf("--run-id") + 1] || "four-end-zero-click-1213")
  : "four-end-zero-click-1213";
const TWIN_PORT = 3995;
const CLOUD_PORT = 3999;
const WORKSTATION_PORT = 3989;
const DOUDIAN_EGO_SPACE = "wxtz-zero-click-doudian";
const ADMIN_EGO_SPACE = "wxtz-zero-click-admin";
const WEAVER_PROJ = path.join(REPO_ROOT, "packages/mp-weaver");
const OUT_DIR = path.join(REPO_ROOT, ".verify-artifacts", RUN_ID);
const QC_EXEMPT_CREDIT_SCORE = 120;
fs.mkdirSync(OUT_DIR, { recursive: true });

function formatRealCstHm(utcMs: number): string {
  const d = new Date(utcMs + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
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
  if (tShift.json.adminToken) stack.adminToken = tShift.json.adminToken;
  console.log(`[setup] Cloud virtual clock aligned to daytime 10:30 CST (+${Math.round(advanceMs / 60_000)}m)`);
}

async function waitForCleanMinuteStart(): Promise<void> {
  const secNow = new Date().getUTCSeconds();
  if (secNow > 35) {
    const waitSec = 62 - secNow;
    console.log(`[setup] Waiting ${waitSec}s to start cleanly at top of minute...`);
    await sleep(waitSec * 1000);
  }
}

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

const egoEnv = buildIsolatedEnv(process.env, {}, "zero-click-admin");
async function passiveAdminShot(name: string, opts: { gotoUrl?: string; reload?: boolean } = {}): Promise<void> {
  const fp = path.join(OUT_DIR, name);
  const res = await runEgoBrowserScript<{ ok: boolean }>(`
    const fs = await import("node:fs");
    const task = await taskSpace(${JSON.stringify(ADMIN_EGO_SPACE)});
    const page = task.page("p1");
    if (${JSON.stringify(Boolean(opts.gotoUrl))}) {
      await page.goto(${JSON.stringify(opts.gotoUrl ?? "")});
      await page.waitForFunction(() => {
        const b = document.querySelector("#btnOpenAuth");
        return Boolean(b && b.textContent && b.textContent.includes("账号") && !document.body.classList.contains("helper-offline"));
      }, undefined, { timeout: 20000 });
    } else if (${JSON.stringify(Boolean(opts.reload))}) {
      await page.reload();
      await page.waitForFunction(() => !document.body.classList.contains("helper-offline"), undefined, { timeout: 15000 });
    }
    await page.waitForTimeout(400);
    await page.screenshot({ path: ${JSON.stringify(fp)} });
    fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
  `, { childEnv: egoEnv, timeoutMs: 35_000 });
  if (!res.ok) throw new Error(`Passive admin screenshot ${name} failed: ${res.err}`);
  screenshots.push(name);
  console.log(`[shot:admin-passive] ${name} (0 clicks)`);
}

async function main(): Promise<void> {
  const t0 = performance.now();
  const stack = await bootstrapTwinStack({
    tag: "zero-click-1213",
    twinPort: TWIN_PORT,
    cloudPort: CLOUD_PORT,
    workstationPort: WORKSTATION_PORT,
    egoSpaceName: DOUDIAN_EGO_SPACE,
    egoSessionId: DOUDIAN_EGO_SPACE,
    adminPasscode: "wxtz-zero-click-passcode-2026",
    operatorId: "usr_admin_zero_click",
    useCloudProxy: false,
    startWorkstation: true,
  });

  const adminUrl = `${stack.cloudOrigin}/?wsPort=${WORKSTATION_PORT}`;
  const EXT_ORDER_ID = makeOrderId(8, 1);
  let cronTimer: NodeJS.Timeout | null = null;

  try {
    await alignCloudClockToDaytimeCst(stack);

    await stack.cloudInvoke("admin.updateSettings", {
      dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
      doudian: { driver: "ego_cdp", shipPolicy: "single", presaleCoolMin: 0, spotCoolMin: 0 },
    });
    await stack.seedMomoStyleAndBind();
    const [w1] = makeSimWeavers({ idPrefix: "zc", noBase: 26300, phonePrefix: "1381300", addrPrefix: "addr_zc", streetBase: 300 });
    assert(w1, "Expected w1 weaver");
    await stack.seedWeavers([w1], { dailyCapacityMin: 480, stickerQty: 4 });
    await stack.cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: QC_EXEMPT_CREDIT_SCORE, acceptingOrders: true });
    const bagCode = w1.bagCodes[0]!;
    for (const seedUid of ["usr_w_live_01", "usr_e2e_weaver_zj01", "usr_w_mp_02"]) {
      await stack.cloudInvoke("admin.manageWeaverStatus", { userId: seedUid, acceptingOrders: false }).catch(() => {});
    }

    const baseProducts = SIM_STYLES.map((st) => makeTwinProduct({ productId: st.productId, skuId: st.skuId, skuCode: st.skuCode, title: st.name, priceFen: st.priceFen, stockNum: 30 }));
    await stack.chaosReset();
    await stack.chaosSeed({ products: baseProducts, addresses: [makeTwinAddress(w1, true)], orders: [], aftersales: [], parcels: [], shippingBills: [] });

    const probeRes = await stack.wsApi("POST", "/api/workstation/delta-probe");
    assert(probeRes.ok && probeRes.json.ok, `Pre-run delta-probe failed: ${probeRes.rawText}`);

    await waitForCleanMinuteStart();
    const startWallMs = Date.now();
    const dispatchTimeCst = formatRealCstHm(startWallMs + 2 * 60_000);
    const reconcileTimeCst = formatRealCstHm(startWallMs + 4 * 60_000);
    console.log(`[setup] Enabling FULL AUTOPILOT: dispatchTimeCst=${dispatchTimeCst}, reconcileTimeCst=${reconcileTimeCst} (real CST now=${formatRealCstHm(startWallMs)})`);

    const cfgRes = await stack.wsApi("POST", "/api/workstation/config", {
      autopilotEnabled: true,
      autopilotMode: "full_auto",
      enableFrontierPush: true,
      autoReconcileDaily: true,
      enableAutoStockCruise: false,
      morningDispatchTimeCst: "00:00",
      dispatchTimeCst,
      reconcileTimeCst,
      cloudAdminToken: stack.adminToken,
    });
    assert(cfgRes.ok && cfgRes.json.ok, `Enable autopilot failed: ${cfgRes.rawText}`);

    await waitForCondition(async () => {
      const st = await stack.wsApi<{ installed: boolean; wsReadyState: number | null }>("GET", "/api/workstation/frontier/status");
      const cs = await stack.chaosState();
      return st.ok && st.json.data?.installed && st.json.data.wsReadyState === 1 && cs.wsClientsCount >= 1 ? cs : null;
    }, { timeoutMs: 35_000, pollMs: 500, label: "Workstation 15s frontierTimer auto-attached WS" });
    console.log("[setup] Frontier WebSocket listener auto-attached (wsReadyState=1)");

    await passiveAdminShot("01-admin-hands-off-watching.png", { gotoUrl: adminUrl });

    cronTimer = setInterval(() => {
      void stack.cloudDevCron("cron.dispatchTick").catch(() => {});
    }, 5_000);
    cronTimer.unref?.();

    console.log("=== STAGE 1 (0 CLICKS): Doudian new order + Frontier WS push -> auto-pull -> auto-dispatch ===");
    const twinOrder = makeTwinOrder({
      orderId: EXT_ORDER_ID,
      skuCode: "TZ-SASA-01",
      productId: "3700000001",
      productName: "天真宝宝·sasa 挂件",
      paidFen: 5800,
      createdAgoSec: 600,
    });
    await stack.chaosSeed({ mode: "merge", orders: [twinOrder] });
    await stack.chaosWsPush({
      payload: {
        web_floating_notices: [{
          notice_id: `notice_ord_${EXT_ORDER_ID}`,
          title: "新订单提醒",
          content: `您有一笔新订单 ${EXT_ORDER_ID} 待发货`,
          template_code: "order_paid",
          jump_url: "/ffa/morder/order/list",
        }],
      },
    });

    const offeredCard = await waitForCondition(async () => {
      const c = await stack.cloudInvoke<{ found: boolean; packageId?: string; packageStatus?: string; weaverNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
      return c.found && c.packageId && c.packageStatus === "offered" && c.weaverNo === w1.weaverNo ? c : null;
    }, { timeoutMs: 60_000, pollMs: 1000, label: "auto-pulled via Frontier WS & auto-dispatched to w1" });
    const pkgId = offeredCard.packageId!;
    console.log(`[stage1] AUTO-PULLED & AUTO-DISPATCHED with 0 clicks: pkgId=${pkgId}, weaver=${w1.weaverNo}`);
    await passiveAdminShot("02-admin-auto-pulled-and-dispatched.png", { reload: true });

    console.log("=== WEAVER PHONE (WeChat DevTools): Accept -> Pattern -> 2 Photos (exempt) -> Seal Bag ===");
    ide("open_project_window", ["--project", WEAVER_PROJ]);
    await waitForAppReady();
    const wxCheck = evalFn("function() { return typeof wx.chooseMedia + '|' + typeof wx.scanCode + '|' + typeof wx.showModal; }");
    if (wxCheck !== "function|function|function") {
      ide("simulator_refresh", ["--project", WEAVER_PROJ]);
      await sleep(1500);
      await waitForAppReady();
    }
    wireWeaver(w1.openid, stack.cloudOrigin);
    mockWx("chooseMedia", { errMsg: "chooseMedia:ok", type: "image", tempFiles: [{ tempFilePath: "/assets/guides/front-ok.png", size: 2048, fileType: "image" }] });
    mockWx("scanCode", { errMsg: "scanCode:ok", result: bagCode, scanType: "QR_CODE" });
    mockWx("showModal", { errMsg: "showModal:ok", confirm: true, cancel: false });

    nav("navigateTo", `/pages/offer-detail/index?packageId=${pkgId}`, ["--wait", "1"]);
    await waitForData("pkg", (v) => isRecord(v) && v._id === pkgId, { label: "offer-detail pkg" });
    tap('button.v10-cta[data-decision="accept"]');
    await waitForRoute("pages/work/index", 10_000);

    nav("navigateTo", `/pages/pattern/index?packageId=${pkgId}`, ["--wait", "1"]);
    await waitForData("currStep", (v) => Boolean(v), { label: "pattern loaded" });
    for (let i = 0; i < 20; i++) {
      if (getData("isLastStep") === true) break;
      tap('button.next-round-btn[data-delta="1"]');
      await sleep(160);
    }
    tap("button.done-btn");
    await waitForRoute("pages/submit/index", 10_000);
    await waitForData("step", (v) => v === "front", { label: "submit front" });
    tap('.upload-area[data-slot="frontOnScaleCard"]');
    await waitForData("step", (v) => v === "side", { timeoutMs: 10_000, label: "submit side" });
    tap('.upload-area[data-slot="sidePlumpness"]');
    await waitForData("sidePlumpness", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "side photo uploaded" });
    tap("button.v10-cta");
    await waitForData("step", (v) => v === "seal", { timeoutMs: 10_000, label: "exempt weaver straight to seal" });
    tap('.action-card[data-kind="bag"]');
    await waitForData("bagStickerCode", (v) => v === bagCode, { label: "scanned bagCode" });
    tap('.action-card[data-slot="sealedPhotoFileId"]');
    await waitForData("sealedPhotoFileId", (v) => typeof v === "string" && v.startsWith("cloud://local-uploads/"), { label: "sealed photo uploaded" });
    tap("button.v10-cta");
    await waitForData("step", (v) => v === "douyin_wait", { timeoutMs: 10_000, label: "douyin_wait" });
    shotMp("03-mp-weaver-sealed-waiting-auto-ship.jpg");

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

    console.log(`=== STAGE 2 (0 CLICKS): Waiting for scheduled dispatchTimeCst=${dispatchTimeCst} (now=${formatRealCstHm(Date.now())}) ===`);
    const shippedWaybillCard = await waitForCondition(async () => {
      const c = await stack.cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
      return c.trackingNo ? c : null;
    }, { timeoutMs: 165_000, pollMs: 2000, label: `auto-dispatch via dailyClockTimer at ${dispatchTimeCst}` });
    const bookedTrackingNo = shippedWaybillCard.trackingNo!;
    const twinAfterAutoShip = await stack.chaosState();
    assert.equal(twinAfterAutoShip.submittedOnlinePosts.length, 1, "Expected 1 automated Doudian online-ship post");
    console.log(`[stage2] AUTO-SHIPPED by dailyClockTimer with 0 clicks: trackingNo=${bookedTrackingNo} (now=${formatRealCstHm(Date.now())})`);
    await passiveAdminShot("04-admin-auto-shipped-waybill.png", { reload: true });

    mockWx("scanCode", { errMsg: "scanCode:ok", result: bookedTrackingNo, scanType: "BARCODE" });
    wireWeaver(w1.openid, stack.cloudOrigin);
    nav("reLaunch", `/pages/submit/index?packageId=${pkgId}`, ["--wait", "1"]);
    await waitForData("boundTrackingNo", (v) => v === bookedTrackingNo, { timeoutMs: 10_000, label: "boundTrackingNo on mp-weaver" });
    tap('button.v10-cta[data-kind="douyin"]');
    await waitForData("labelVerified", (v) => v === true, { timeoutMs: 8000, label: "labelVerified on mp-weaver" });
    shotMp("05-mp-weaver-auto-waybill-verified.jpg");

    await stack.chaosSeed({
      mode: "merge",
      parcels: [makeTwinParcel({ orderId: EXT_ORDER_ID, trackingNo: bookedTrackingNo, pickedUp: true, signed: true })],
      shippingBills: [makeTwinBill({ billId: "BILL_ZC_01", trackingNo: bookedTrackingNo, amountFen: 420 })],
    });

    console.log(`=== STAGE 3 (0 CLICKS): Waiting for scheduled reconcileTimeCst=${reconcileTimeCst} (now=${formatRealCstHm(Date.now())}) ===`);
    const autoSignedCard = await waitForCondition(async () => {
      const c = await stack.cloudInvoke<{ packageStatus?: string; signedAt?: number }>("admin.lookupOrderFulfillmentCard", { externalOrderId: EXT_ORDER_ID });
      return c.packageStatus === "signed" ? c : null;
    }, { timeoutMs: 165_000, pollMs: 2000, label: `auto-reconcile & auto-sign via dailyClockTimer at ${reconcileTimeCst}` });
    console.log(`[stage3] AUTO-RECONCILED & AUTO-SIGNED by dailyClockTimer with 0 clicks: signedAt=${autoSignedCard.signedAt} (now=${formatRealCstHm(Date.now())})`);
    await passiveAdminShot("06-admin-auto-reconciled-and-signed.png", { reload: true });

    console.log("=== STAGE 4 (0 CLICKS): 8-day time advance -> auto-settle 28.00 Yuan into weaver wallet ===");
    const advRes = await fetchJson<{ ok: boolean; adminToken?: string; crons?: unknown }>(`${stack.cloudOrigin}/__dev/time`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ advanceMs: 8 * 86_400_000 }),
    });
    assert(advRes.ok && advRes.json.ok, `8-day advance failed: ${advRes.rawText}`);
    if (advRes.json.adminToken) stack.adminToken = advRes.json.adminToken;

    wireWeaver(w1.openid, stack.cloudOrigin);
    nav("reLaunch", "/pages/income/index", ["--wait", "1"]);
    const payableYuan = await waitForData<string>("payableYuan", (v) => v === "28.00", { timeoutMs: 10_000, label: "w1 auto-settled payableYuan === 28.00" });
    shotMp("07-mp-weaver-auto-settled-28yuan.jpg");

    const mpErrRes = ide("get_simulator_console", ["--project", WEAVER_PROJ, "--command", "grep -iE 'TypeError|ReferenceError|SyntaxError|Unhandled'"]);
    const mpConsoleErrors = String(mpErrRes?.output ?? mpErrRes?.logs ?? "").trim();
    assert.equal(mpConsoleErrors, "", `Uncaught mp-weaver console errors: ${mpConsoleErrors}`);

    const ledgerAudit = verifyPersistedDoubleEntryLedger(stack.cloudDbFile);
    assert.equal(ledgerAudit.unbalancedEntryIds.length, 0, "Unbalanced ledger entries");
    assert.equal(ledgerAudit.accountDrifts.length, 0, "Weaver account drifts");
    assert.equal(ledgerAudit.negativeWalletCount, 0, "Negative weaver wallet");
    assert.equal(ledgerAudit.totalDebitFen, ledgerAudit.totalCreditFen, "Debit != Credit");

    const wsFinalSnap = await stack.wsStatus();
    const summary = {
      ok: true,
      runId: RUN_ID,
      elapsedMs: Math.round(performance.now() - t0),
      scheduledSlots: { dispatchTimeCst, reconcileTimeCst },
      externalOrderId: EXT_ORDER_ID,
      packageId: pkgId,
      weaver: { userId: w1.userId, weaverNo: w1.weaverNo, realName: w1.realName, creditScore: QC_EXEMPT_CREDIT_SCORE, reviewMode: "skip", bagCode },
      bookedTrackingNo,
      autoSignedAt: autoSignedCard.signedAt,
      payableYuanAutoSettled: payableYuan,
      doudianSubmittedOnlinePosts: twinAfterAutoShip.submittedOnlinePosts.length,
      shippingBillAmountFen: 420,
      mpConsoleErrors,
      workstationAutoLogs: wsFinalSnap.recentLogs.slice(-15).map((l) => l.text),
      ledgerAudit,
      screenshots,
    };
    fs.writeFileSync(path.join(OUT_DIR, "08-zero-click-summary.json"), JSON.stringify(summary, null, 2), "utf8");
    console.log("\n=== Zero-Click Hands-Off Autopilot Summary ===");
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    if (cronTimer) clearInterval(cronTimer);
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
  console.error("[verify-four-end-zero-click] FAILED:", err);
  process.exit(1);
});

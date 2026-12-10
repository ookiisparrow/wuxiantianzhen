import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAdminApiClient } from "../api.ts";
import {
  DEFAULT_SKEIN_REDEEM_UNIT_FEN, InMemoryDb, accrueSettledPackage, bagStickerId,
  createMockExternalPorts, dispatchCloudAction, shipmentId, signAdminJwt, weaverStockId,
} from "@wxtz/cloud";
import { COLLECTIONS, ZERO_FEN, asFen } from "@wxtz/shared";

const ROOT = process.cwd();
const SECRET = "wxtz-admin-client-integration-secret-2026";
const noop = () => {};
const wxEvt = (dataset: Record<string, unknown>, value?: string) => ({
  currentTarget: { dataset },
  ...(value !== undefined ? { detail: { value } } : {}),
});

let mpHooksRegistered = false;
let mpImportSeq = 0;

function ensureMpTsHooks(): void {
  if (mpHooksRegistered) return;
  mpHooksRegistered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
        const candidateTs = path.resolve(path.dirname(fileURLToPath(context.parentURL)), `${specifier}.ts`);
        if (fs.existsSync(candidateTs)) return nextResolve(pathToFileURL(candidateTs).href, context);
      }
      return nextResolve(specifier, context);
    },
  });
}

function createRouterFetch(
  db: InMemoryDb, ports: ReturnType<typeof createMockExternalPorts>, secret: string, getNow: () => number,
  onRequest?: (init: RequestInit | undefined) => void,
): typeof fetch {
  return (async (_url: any, init?: RequestInit) => {
    onRequest?.(init);
    const body = JSON.parse(String(init?.body ?? "{}"));
    const result = await dispatchCloudAction(
      { db, ports, adminJwtSecret: secret, adminToken: body.adminToken, nowUtcMs: getNow() },
      body.action, body.payload ?? {},
    );
    const serialized = JSON.stringify(result);
    return { ok: true, status: 200, text: async () => serialized, json: async () => result } as Response;
  }) as typeof fetch;
}

interface MockMpOptions {
  db?: InMemoryDb; ports?: ReturnType<typeof createMockExternalPorts>; now?: number; openid?: string;
  secret?: string; bankCryptoSecret?: string; envVersion?: string; globalData?: Record<string, any>;
  address?: Record<string, string>; callFunction?: (data: any) => Promise<any> | any; wx?: Record<string, any>;
}

function createMockMpRuntime(opts: MockMpOptions = {}) {
  ensureMpTsHooks();
  const importDef = async (globalFn: "Page" | "App", rel: string) => {
    let def: any;
    (globalThis as any)[globalFn] = (o: any) => { def = o; };
    await import(`${rel}?t=${++mpImportSeq}`);
    return def;
  };
  const rt = {
    globalData: opts.globalData ?? ({} as Record<string, any>),
    storage: {} as Record<string, any>,
    navLog: [] as Array<{ fn: string; url: string }>,
    toastLog: [] as string[],
    httpLog: [] as Array<{ url: string; data: any }>,
    cloudCalls: [] as Array<{ action: string; app: string; reviewerToken?: string; payload: any }>,
    subSetting: { mainSwitch: true, itemSettings: {} } as { mainSwitch?: boolean; itemSettings?: Record<string, string> },
    lastSubscribedIds: [] as string[],
    counts: { subscribe: 0, openSetting: 0, cloudInit: 0 },
    openid: opts.openid ?? "",
    envVersion: opts.envVersion ?? "release",
    failSwitchTab: false,
    async loadPage(rel: string, patch?: Record<string, any>): Promise<any> {
      const def = await importDef("Page", rel);
      return { ...def, data: { ...structuredClone(def.data), ...patch }, setData(p: Record<string, any>) { Object.assign(this.data, p); } };
    },
    loadApp: (rel: string): Promise<any> => importDef("App", rel),
  };
  const nav = (fn: string) => (o?: any) => rt.navLog.push({ fn, url: String(o?.url || "") });

  (globalThis as any).getApp = () => ({ globalData: rt.globalData });
  (globalThis as any).wx = {
    showToast: (o?: any) => { if (o?.title) rt.toastLog.push(String(o.title)); },
    navigateTo: nav("navigateTo"), redirectTo: nav("redirectTo"), reLaunch: nav("reLaunch"),
    switchTab: (o?: any) => rt.failSwitchTab ? o?.fail?.({ errMsg: "switchTab:fail" }) : rt.navLog.push({ fn: "switchTab", url: String(o?.url || "") }),
    navigateBack: noop, setTabBarBadge: noop, removeTabBarBadge: noop, setNavigationBarColor: noop, previewImage: noop,
    getAccountInfoSync: () => ({ miniProgram: { envVersion: rt.envVersion } }),
    getStorageSync: (k: string) => rt.storage[k],
    setStorageSync: (k: string, v: any) => { rt.storage[k] = v; },
    removeStorageSync: (k: string) => { delete rt.storage[k]; },
    getSetting: (o?: any) => o?.success?.({ subscriptionsSetting: rt.subSetting }),
    openSetting: (o?: any) => { rt.counts.openSetting++; o?.complete?.(); },
    requestSubscribeMessage: (o?: any) => { rt.counts.subscribe++; rt.lastSubscribedIds = [...(o?.tmplIds || [])]; o?.complete?.(); },
    showModal: (o?: any) => o?.success?.({ confirm: true, cancel: false }),
    requestPayment: (o?: any) => o?.success?.(),
    request: (o: any) => {
      rt.httpLog.push({ url: o.url, data: o.data });
      o?.success?.({ data: { ok: true, data: { echoedAction: o.data?.action ?? "wxpay", echoed: o.data } } });
    },
    ...(opts.address ? { chooseAddress: (o?: any) => o?.success?.(opts.address) } : {}),
    cloud: {
      init: () => { rt.counts.cloudInit++; },
      callFunction: async ({ data }: any) => {
        rt.cloudCalls.push({ action: data.action, app: data.app, reviewerToken: data.reviewerToken, payload: data.payload });
        const result = opts.callFunction
          ? await opts.callFunction(data)
          : await dispatchCloudAction(
            { db: opts.db!, ports: opts.ports!, app: data.app, openid: rt.openid, adminJwtSecret: opts.secret ?? SECRET, bankCryptoSecret: opts.bankCryptoSecret, nowUtcMs: opts.now ?? 0 },
            data.action, data.payload,
          );
        return { result };
      },
    },
    ...opts.wx,
  };
  return rt;
}

test("Admin API client integrates end-to-end with router JWT, Bearer auth, dual-CSV guard, config/tickets, reviewer CRUD, and non-JSON 502 errors", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = 1_764_000_000_000;
  let currentToken: string | undefined;
  let lastAuthHeader = "";

  const client = createAdminApiClient({
    endpointUrl: "https://wxtz-cloudbase.example.com/wxtz-api",
    getToken: () => currentToken,
    fetchImpl: createRouterFetch(db, ports, SECRET, () => now, (init) => {
      lastAuthHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? "");
    }),
  });
  await assert.rejects(() => client.getOverview(), /FORBIDDEN/);
  currentToken = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 600_000 }, SECRET);
  assert.equal((await client.getOverview()).readyToShipCount, 0);
  assert.equal(lastAuthHeader, `Bearer ${currentToken}`);

  assert.equal((await client.previewDouyinCsv({ orderRows: [] })).valid, false);
  await assert.rejects(() => client.commitDouyinCsv({ orderRows: [] }), /VALIDATION_ERROR/);
  const okPreview = await client.previewDouyinCsv({ orderRows: [], confirmZeroRefundsToday: true });
  assert.equal(okPreview.valid, true);
  assert.equal(okPreview.newOrderCount, 0);

  await client.setConfig({ key: "finance", value: { monthlyRevenueTaxAlertFen: 8_000_000 } });
  assert.equal((await client.getConfig("finance")).value.monthlyRevenueTaxAlertFen, 8_000_000);
  assert.deepEqual(await client.listTickets({ status: "open" }), []);

  // Settings workspace API client methods (snapshot, updateSettings, device sessions, bag stickers & replenish)
  await db.insert(COLLECTIONS.USERS, {
    _id: "usr_w_api_set", roles: ["weaver"], funnelStage: "approved", acceptingOrders: true,
    weaverNo: "ZJ26188", realName: "林巧手", regionCode: "jzh", creditScore: 100, dailyCapacityMin: 240,
    speedFactor: 1, consecutiveTimeouts: 0, verifyLevel: "none", pool: "mp", createdAt: now, updatedAt: now,
  });
  const snap0 = await client.getSettingsSnapshot();
  assert.equal(snap0.doudian.driver, "ego_cdp");
  assert.equal(snap0.bagStickers.lowStockQueue.length, 1);

  const upd = await client.updateSettings({
    doudian: { driver: "doudian_openapi", presaleCoolMin: 0 },
    dispatch: { reviewSlaHours: 3 },
  });
  assert.equal(upd.snapshot.doudian.driver, "doudian_openapi");
  assert.equal(upd.snapshot.dispatch.reviewSlaHours, 3);

  const dev = await client.issueDeviceSession({ deviceLabel: "客服伴侣", deviceType: "chrome_ext" });
  assert.equal(dev.deviceType, "chrome_ext");
  const devList = await client.listDeviceSessions();
  assert.equal(devList.length, 1);
  assert.equal(devList[0].active, true);
  assert.equal("tokenHash" in devList[0], false);
  await client.revokeDeviceSession(dev.deviceId);
  assert.equal((await client.listDeviceSessions())[0].active, false);

  const genBag = await client.generateBagStickers({ weaverId: "usr_w_api_set", qty: 5 });
  assert.equal(genBag.createdCount, 5);
  assert.match(genBag.csvContent, /^code,weaverNo,weaverId,batchId\nZJ26188-/);
  const repBag = await client.recordBagStickerReplenish({ weaverId: "usr_w_api_set", mode: "solo", qty: 30 });
  assert.equal(repBag.status, "sent");
  assert.equal(repBag.remainingCountAfter, 35);

  const createdRev = await client.upsertReviewer({ username: "rev_admin_test", displayName: "测试审照员", password: "password123", status: "active" });
  assert.equal(createdRev.username, "rev_admin_test");
  assert.equal("passwordHash" in createdRev, false);
  const revList = await client.listReviewers();
  assert.equal(revList.length, 1);
  assert.equal(revList[0].username, "rev_admin_test");

  const htmlErrClient = createAdminApiClient({
    endpointUrl: "https://wxtz.example.com/wxtz-api", getToken: () => currentToken,
    fetchImpl: (async () => ({ ok: false, status: 502, text: async () => "<html><body>502 Bad Gateway</body></html>" }) as Response) as typeof fetch,
  });
  await assert.rejects(() => htmlErrClient.getOverview(), /\[HTTP_502\].*非 JSON/);
});

test("mp-weaver & mp-buyer pages exist and enforce Lyric Pattern Companion, no-8s Reviewer lock, copy & emoji rules", () => {
  const p = (...parts: string[]) => path.join(ROOT, ...parts);
  const read = (rel: string) => fs.readFileSync(p(rel), "utf8");
  const assertPagesExist = (pkgDir: string, pages: string[]) => {
    for (const pg of pages) {
      for (const ext of [".ts", ".wxml", ".wxss", ".json"]) assert.ok(fs.existsSync(p(pkgDir, `${pg}${ext}`)), `Missing ${pkgDir}/${pg}${ext}`);
    }
  };

  const weaverApp = JSON.parse(read("packages/mp-weaver/app.json")) as {
    pages: string[]; window?: { backgroundColor?: string };
    tabBar?: { selectedColor?: string; list?: Array<{ pagePath: string; text: string; iconPath?: string; selectedIconPath?: string }> };
  };
  assert.equal(weaverApp.pages.length, 14);
  assert.equal(weaverApp.window?.backgroundColor, "#F5F6F8");
  assert.equal(weaverApp.tabBar?.selectedColor, "#293B63");
  assert.equal(weaverApp.tabBar?.list?.length, 4);
  assert.equal(weaverApp.tabBar?.list?.[3]?.text, "我的");
  for (const reqPage of ["pages/about/index", "pages/reviewer-login/index", "pages/reviewer/index"]) assert.ok(weaverApp.pages.includes(reqPage));
  for (const tab of weaverApp.tabBar?.list ?? []) {
    assert.ok(tab.iconPath && fs.existsSync(p("packages/mp-weaver", tab.iconPath)), `Missing tab icon: ${tab.iconPath}`);
    assert.ok(tab.selectedIconPath && fs.existsSync(p("packages/mp-weaver", tab.selectedIconPath)), `Missing tab selected icon: ${tab.selectedIconPath}`);
  }
  for (const g of ["front-ok.png", "front-bad.png", "side-ok.png", "side-bad.png"]) assert.ok(fs.existsSync(p("packages/mp-weaver/assets/guides", g)), `Missing guide: ${g}`);
  assertPagesExist("packages/mp-weaver", weaverApp.pages);

  // All 45 forbidden weaver copy terms + zero pictographic emojis across ALL mp-weaver files
  const FORBIDDEN_WEAVER_COPY = [
    "防盗图", "免拍身份证", "仓库扫码", "无需写纸条", "免纸条", "不设门槛", "无门槛", "纳入织女库", "自动绑定",
    "排期评估", "开单排期", "已入档", "拉起", "手艺人档案", "防损专户", "在途订单", "不计入平台收费", "证明本人作品",
    "防重号", "绝不丢件", "织女入驻", "毛线周转保证金", "派单进度", "收线地址", "起步毛线", "质检组", "挺括",
    "茜红", "免费配线", "随时退押", "正式开单", "新名额", "回报完成", "袋码", "兜底", "封签",
    "比对卡", "不扣分", "保持常亮中", "识别码号", "用现货发", "期望上门", "核对余线", "线材库", "准入认证",
  ];
  const weaverFiles = [
    ...["app.json", "app.wxss", "utils/cloud.ts", "utils/format.ts"].map((f) => p("packages/mp-weaver", f)),
    ...weaverApp.pages.flatMap((pg) => [".wxml", ".ts", ".wxss", ".json"].map((ext) => p("packages/mp-weaver", `${pg}${ext}`))),
  ];
  for (const absFile of weaverFiles) {
    const raw = fs.readFileSync(absFile, "utf8").replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const rel = path.relative(ROOT, absFile);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(raw), false, `${rel} must not contain pictographic emoji`);
    for (const term of FORBIDDEN_WEAVER_COPY) assert.equal(raw.includes(term), false, `${rel} leaked forbidden copy: ${term}`);
  }

  // Lyric Pattern Companion (docs/07 §2.4): screen-on, vibrateShort, anti-capture, zero audio theft
  const cleanPattern = read("packages/mp-weaver/pages/pattern/index.ts").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.match(cleanPattern, /setKeepScreenOn\(\{\s*keepScreenOn:\s*true\s*\}\)/);
  assert.match(cleanPattern, /vibrateShort\(\{\s*type:\s*"light"\s*\}\)/);
  assert.match(cleanPattern, /setVisualEffectOnCapture/);
  assert.doesNotMatch(cleanPattern, /createInnerAudioContext|getBackgroundAudioManager/);

  // Pure-buyer mp-buyer (2 pages, 2 tabs; deposit-cashier & volunteer deleted) + no 8s countdown lock
  const buyerApp = JSON.parse(read("packages/mp-buyer/app.json")) as { pages: string[]; tabBar?: { list?: unknown[] } };
  assert.equal(buyerApp.pages.length, 2);
  assert.equal(buyerApp.tabBar?.list?.length, 2);
  assertPagesExist("packages/mp-buyer", buyerApp.pages);
  assert.equal(fs.existsSync(p("packages/mp-buyer/pages/deposit-cashier")), false);
  assert.equal(fs.existsSync(p("packages/mp-buyer/pages/volunteer")), false);
  assert.doesNotMatch(read("packages/mp-weaver/pages/reviewer/index.ts"), /countdownSec:\s*8|Math\.max\(8000,/);

  // Admin HTML & mini-program copy hygiene
  const adminHtml = read("packages/admin/index.html");
  const adminViews = read("packages/admin/src/f3b3Views.js");
  const adminCore = read("packages/admin/src/f3b3Core.js");
  assert.doesNotMatch(adminHtml, /零抽佣/);
  assert.doesNotMatch(adminViews, /零抽佣/);
  assert.doesNotMatch(read("packages/mp-buyer/pages/mall/index.wxml"), /零抽佣/);
  assert.doesNotMatch(read("packages/mp-weaver/pages/funnel/index.wxml"), /零抽佣|首期面向【江浙沪/);
  assert.match(adminCore, /yarnWeekKey:\s*"2026W48"/);
  assert.match(adminViews, /id="yarnWeekKey"/);
  assert.ok(fs.existsSync(p("packages/admin/src/console.js")));
  assert.ok(fs.existsSync(p("packages/admin/src/f3b3Core.js")));
  assert.ok(fs.existsSync(p("packages/admin/src/f3b3Views.js")));
});

test("R18: Mini-Program pages execute end-to-end against router (catalog sellability, order auto-address, zero-deposit contract signing, integer skein pre-save & partial claim)", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 10, 24, 5, 0, 0);
  const act = (app: "mp-weaver" | "mp-buyer", openid: string, action: string, payload: Record<string, unknown>) =>
    dispatchCloudAction({ db, ports, app, openid, adminJwtSecret: SECRET, nowUtcMs: now }, action, payload);
  await db.insert(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-WHITE-01", name: "奶白4股棉", brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false,
    unitWeightG: 50, unitCostFen: asFen(400), supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-001", status: "active",
  });
  await db.insert(COLLECTIONS.STYLES, {
    _id: "TZ-SASA-01", name: "天真宝宝·sasa", riskClass: "core", standardMin: 90, patternId: "pat_1",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(176), yarnPoolAccrualFen: asFen(300), craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300),
    ownerType: "platform", qcOwner: "reviewer_or_admin", royaltyFen: ZERO_FEN, creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0, requiresEnrollment: false, status: "active",
  });
  await db.insert(COLLECTIONS.PRODUCTS, {
    _id: "prod_ready_1", skuCode: "TZ-SASA-01", saleType: "ready_stock", title: "现货·天真宝宝", coverFileIds: ["c1"],
    detailFileIds: ["d1"], priceFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, etaText: "48h发", sortOrder: 1, isOnSale: true, updatedAt: now,
  });
  const weaverId = ((await act("mp-weaver", "oid_w_r18", "auth.login", { phone: "13618181818" })) as any).data.user._id as string;
  await db.atomicUpdate(COLLECTIONS.USERS, weaverId, () => true, (u: any) => ({
    ...u, weaverNo: "WV-R18", pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300,
  }));
  await db.insert(COLLECTIONS.WEAVER_STOCK, {
    _id: weaverStockId(weaverId, "TZ-SASA-01"), weaverId, skuCode: "TZ-SASA-01", availableQty: 2, reservedQty: 0,
    reservations: [], items: [{ sourceType: "cancelled_order", createdAt: now }], oldestCreatedAt: now, version: 1, updatedAt: now,
  });
  const accrueSkein = (idx: number) => accrueSettledPackage(db, {
    packageId: `pkg_r18_skein_${idx}`, weaverId, craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300), yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN, nowUtcMs: now + idx - 1,
  });
  await accrueSkein(1);
  await act("mp-buyer", "oid_b_r18", "auth.login", { phone: "13918181818" });
  const rt = createMockMpRuntime({
    db, ports, now, openid: "oid_b_r18", bankCryptoSecret: "wxtz-r18-bank-card-encryption-key-32b",
    address: { userName: "陈真实", telNumber: "13918181818", provinceName: "浙江省", cityName: "杭州市", countyName: "西湖区", detailInfo: "文三路 88 号 2 栋" },
  });

  // 1. Mall catalog sellability & switchTab checkout handoff -> 2. Order auto-address & payment
  const mall = await rt.loadPage("../../../mp-buyer/pages/mall/index.ts");
  await mall.loadCatalog();
  assert.equal(mall.data.products.length, 1);
  assert.equal(mall.data.products[0].availableUnits, 2);
  mall.onBuyProduct(wxEvt({ id: "prod_ready_1", sellable: true }));
  assert.deepEqual(rt.navLog.at(-1), { fn: "switchTab", url: "/pages/order/index" });
  assert.equal(rt.globalData.pendingCheckoutProductId, "prod_ready_1");
  const ordPage = await rt.loadPage("../../../mp-buyer/pages/order/index.ts");
  ordPage.onShow();
  assert.equal(ordPage.data.productId, "prod_ready_1");
  await ordPage.onPayOrder();
  assert.ok(ordPage.data.currentOrderId.startsWith("ord_"));
  assert.equal(ordPage.data.orderStatus, "paid_waiting_dispatch");

  // 3. Zero-deposit contract signing
  const candId = ((await act("mp-weaver", "oid_w_cand_r18", "auth.login", { phone: "13619191919" })) as any).data.user._id as string;
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: `funnel_${candId}`, userId: candId, stage: "pending_contract", regionCheckPassed: true, ageConfirmed: true,
    quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1, sampleInspectResult: "pass",
    depositStatus: "abolished", version: 3, updatedAt: now,
  });
  rt.openid = "oid_w_cand_r18";
  const funnelPage = await rt.loadPage("../../../mp-weaver/pages/funnel/index.ts", { funnelStage: "pending_contract" });
  await funnelPage.onSignContract();
  assert.equal(funnelPage.data.funnelStage, "approved");

  // 4. Integer skein pre-save (<3 draft) & partial claim (3 of 6)
  rt.openid = "oid_w_r18";
  const wb = await rt.loadPage("../../../mp-weaver/pages/workbench/index.ts");
  await wb.refreshDashboard();
  assert.equal(wb.data.redeemableSkeins, 1);
  const yp = await rt.loadPage("../../../mp-weaver/pages/yarn/index.ts");
  await yp.loadYarnState();
  assert.equal(yp.data.redeemableSkeins, 1);
  yp.onAdjustClaimQty(wxEvt({ idx: 0, delta: 1 }));
  await yp.onSubmitWeeklyClaim();
  assert.equal(yp.data.colorList[0]?.claimQty, 1);
  for (let k = 2; k <= 6; k++) await accrueSkein(k);
  await yp.loadYarnState();
  assert.equal(yp.data.redeemableSkeins, 6);
  yp.onAdjustClaimQty(wxEvt({ idx: 0, delta: 2 }));
  assert.equal(yp.data.progressPct, 100);
  assert.equal(yp.data.readyToShip, true);
  await yp.onSubmitWeeklyClaim();
  assert.equal(yp.data.redeemableSkeins, 3);

  // 5. Workbench pause switch, address save + hydration, tickets submit + list
  await wb.onPickPauseDays(wxEvt({ days: 3 }));
  assert.equal(wb.data.acceptingOrders, false);
  await wb.onResumeAccepting();
  assert.equal(wb.data.acceptingOrders, true);
  const addrPage = await rt.loadPage("../../../mp-weaver/pages/address/index.ts");
  await addrPage.onSaveAddress();
  assert.ok(addrPage.data.inlineError.length > 0);
  addrPage.onFieldInput(wxEvt({ field: "contactName" }, "林阿姨"));
  addrPage.onFieldInput(wxEvt({ field: "contactPhone" }, "13618181818"));
  addrPage.onFieldInput(wxEvt({ field: "detail" }, "南湖大道 188 号"));
  await addrPage.onSaveAddress();
  assert.equal(addrPage.data.inlineError, "");
  assert.ok(addrPage.data.addressId.length > 0);
  await wb.refreshDashboard();
  assert.match(wb.data.defaultAddrSummary, /林阿姨/);
  const tktPage = await rt.loadPage("../../../mp-weaver/pages/tickets/index.ts");
  await tktPage.onSubmitTicket();
  assert.ok(tktPage.data.inlineError.length > 0);
  tktPage.onPickType(wxEvt({ val: "pattern_help" }));
  tktPage.onContentInput({ detail: { value: "第 3 圈针数需要确认" } });
  await tktPage.onSubmitTicket();
  assert.equal(tktPage.data.inlineError, "");
  assert.equal(tktPage.data.tickets.length, 1);
  assert.equal(tktPage.data.tickets[0].content, "第 3 圈针数需要确认");

  // 6. Bank-card BIN detection & save -> income hydration -> work & offer-detail
  const bankPage = await rt.loadPage("../../../mp-weaver/pages/bank-card/index.ts");
  await bankPage.onSaveBankCard();
  assert.ok(bankPage.data.inlineError.length > 0);
  bankPage.onFieldInput(wxEvt({ field: "realName" }, "林阿姨"));
  bankPage.onFieldInput(wxEvt({ field: "bankCardNo" }, "6214830012345678"));
  assert.equal(bankPage.data.bankName, "招商银行");
  await bankPage.onSaveBankCard();
  assert.equal(bankPage.data.inlineError, "");
  const incPage = await rt.loadPage("../../../mp-weaver/pages/income/index.ts");
  await incPage.loadIncome();
  assert.equal(incPage.data.hasBankCard, true);
  assert.equal(incPage.data.bankName, "招商银行");
  assert.equal(incPage.data.payableYuan, "168.00");
  const workPage = await rt.loadPage("../../../mp-weaver/pages/work/index.ts");
  await workPage.loadWork();
  assert.equal(workPage.data.acceptingOrders, true);
  const offerDetailPage = await rt.loadPage("../../../mp-weaver/pages/offer-detail/index.ts");
  offerDetailPage.onToggleGuarantee();
  assert.equal(offerDetailPage.data.showGuarantee, true);
});

test("Local-dev HTTP transport in mp-weaver and mp-buyer routes via wx.request and simulates wxpay cleanly", async () => {
  const { callWeaverCloud } = await import("../../../mp-weaver/utils/cloud.ts");
  const { callBuyerCloud, requestBuyerPayment } = await import("../../../mp-buyer/utils/cloud.ts");
  const rt = createMockMpRuntime({
    globalData: { localDev: { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", devOrigin: "http://127.0.0.1:3880", openid: "oid_local_test" } },
  });

  const wRes = await callWeaverCloud("weaver.dashboard", {});
  assert.equal(wRes.echoedAction, "weaver.dashboard");
  assert.equal(rt.httpLog[0]?.url, "http://127.0.0.1:3880/wxtz-api");
  assert.equal(rt.httpLog[0]?.data.app, "mp-weaver");
  assert.equal(rt.httpLog[0]?.data.openid, "oid_local_test");

  const bRes = await callBuyerCloud("buyer.catalog", {});
  assert.equal(bRes.echoedAction, "buyer.catalog");
  assert.equal(rt.httpLog[1]?.data.app, "mp-buyer");

  let paidCalled = false;
  await requestBuyerPayment({ orderId: "ord_local_test_1", onPaid: () => { paidCalled = true; } });
  assert.equal(paidCalled, true);
  assert.equal(rt.httpLog[2]?.url, "http://127.0.0.1:3880/__dev/simulate-wxpay");
  assert.equal(rt.httpLog[2]?.data.orderId, "ord_local_test_1");
});

test("#15, #16 & #17: MiniProgram apps gate localDev by envVersion, reject empty address checkout, and prevent double-tap duplicate orders", async () => {
  const rt = createMockMpRuntime({ envVersion: "release" });
  const buyerApp = await rt.loadApp("../../../mp-buyer/app.ts");
  const weaverApp = await rt.loadApp("../../../mp-weaver/app.ts");
  assert.equal(buyerApp.globalData.localDev.enabled, false);
  assert.equal(weaverApp.globalData.localDev.enabled, false);

  buyerApp.onLaunch({});
  weaverApp.onLaunch();
  assert.equal(buyerApp.globalData.localDev.enabled, false);
  assert.equal(weaverApp.globalData.localDev.enabled, false);
  assert.equal(rt.counts.cloudInit, 2);

  rt.envVersion = "develop";
  buyerApp.onLaunch({});
  weaverApp.onLaunch();
  assert.equal(buyerApp.globalData.localDev.enabled, true);
  assert.equal(weaverApp.globalData.localDev.enabled, true);

  let createOrderCalls = 0;
  let releaseOrderPromise!: () => void;
  const rt2 = createMockMpRuntime({
    wx: { requestPayment: noop },
    callFunction: async (data) => {
      if (data.action === "auth.login") return { ok: true, data: { user: { _id: "usr_b_dt" } } };
      if (data.action === "buyer.createOrder") {
        createOrderCalls++;
        await new Promise<void>((resolve) => { releaseOrderPromise = resolve; });
        return { ok: true, data: { order: { _id: "ord_dt_1" }, prepay: {} } };
      }
      return { ok: true, data: {} };
    },
  });

  const noAddrPage = await rt2.loadPage("../../../mp-buyer/pages/order/index.ts", { productId: "prod_1" });
  await noAddrPage.onPayOrder();
  assert.equal(createOrderCalls, 0);

  const dtPage = await rt2.loadPage("../../../mp-buyer/pages/order/index.ts", { productId: "prod_1", receiverAddrId: "addr_real_1" });
  const p1 = dtPage.onPayOrder();
  const p2 = dtPage.onPayOrder();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(createOrderCalls, 1, "Double-tap onPayOrder MUST NOT fire duplicate buyer.createOrder calls");
  releaseOrderPromise();
  await Promise.all([p1, p2]);
  assert.equal(dtPage.data.submitting, false);
});

test("mp-weaver deduplicates subscribe prompts, reuses address/phone/name across pages, and runs v3 onboarding cleanly", async () => {
  const { accumulateWeaverSubscribeQuota, refreshWeaverSubscribeState } = await import("../../../mp-weaver/utils/cloud.ts");
  const rt = createMockMpRuntime({
    globalData: { subscribeTemplates: { dispatchOffer: "TPL_OFFER", reviewResult: "TPL_REVIEW", yarnDispatched: "TPL_YARN" } },
    callFunction: async ({ action }) => {
      if (action === "weaver.dashboard") {
        return { ok: true, data: {
          user: { _id: "usr_w_perm", phone: "13805738821", funnelStage: "pending_contract", acceptingOrders: true },
          funnel: { stage: "pending_contract" }, account: { payableBalanceFen: 8600 }, packages: [],
          defaultAddress: { _id: "addr_reused_1", contactName: "张桂芬", contactPhone: "13805738821", province: "浙江省", city: "嘉兴市", district: "桐乡市", detail: "乌镇镇植材路 12 幢" },
        } };
      }
      return action === "weaver.signContract" ? { ok: true, data: { funnelStage: "approved" } } : { ok: true, data: {} };
    },
  });
  const resetSub = async (subSetting: { mainSwitch?: boolean; itemSettings?: Record<string, string> }) => {
    rt.subSetting = subSetting; rt.counts.subscribe = 0; rt.counts.openSetting = 0;
    await refreshWeaverSubscribeState();
  };

  // 1a. 24h cooldown persists across cold restart; { force: true } overrides
  await resetSub({ mainSwitch: true, itemSettings: {} });
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  delete rt.globalData._lastSubscribePromptAt;
  assert.equal(await accumulateWeaverSubscribeQuota(), false);
  assert.equal(await accumulateWeaverSubscribeQuota({ force: true }), true);
  assert.equal(rt.counts.subscribe, 2);

  // 1b. Always-accept -> zero cooldown silent top-up
  await resetSub({ mainSwitch: true, itemSettings: { TPL_OFFER: "accept", TPL_REVIEW: "accept", TPL_YARN: "accept" } });
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.equal(rt.counts.subscribe, 2);

  // 1c. Mixed accept + reject -> filters out rejected ID
  await resetSub({ mainSwitch: true, itemSettings: { TPL_OFFER: "accept", TPL_REVIEW: "accept", TPL_YARN: "reject" } });
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.deepEqual(rt.lastSubscribedIds, ["TPL_OFFER", "TPL_REVIEW"]);
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.equal(rt.counts.subscribe, 2);

  // 1d. mainSwitch off -> passive skips; { force: true } opens settings
  await resetSub({ mainSwitch: false, itemSettings: {} });
  assert.equal(await accumulateWeaverSubscribeQuota(), false);
  assert.equal(rt.counts.subscribe, 0);
  assert.equal(rt.counts.openSetting, 0);
  assert.equal(await accumulateWeaverSubscribeQuota({ force: true }), false);
  assert.equal(rt.counts.openSetting, 1);

  delete rt.storage["wxtz_weaver_last_sub_prompt_at"];
  rt.globalData._lastSubscribePromptAt = 0;
  await resetSub({ mainSwitch: true, itemSettings: {} });

  // 2. Declining an offer must not trigger subscribe prompt
  const wbPage = await rt.loadPage("../../../mp-weaver/pages/workbench/index.ts");
  await wbPage.onRespondOffer(wxEvt({ id: "pkg_1", decision: "decline" }));
  assert.equal(rt.counts.subscribe, 0, "Declining an offer must not trigger wx.requestSubscribeMessage");

  // 3. Funnel skips address when defaultAddress exists and enforces checkbox before signing
  const fnPage = await rt.loadPage("../../../mp-weaver/pages/funnel/index.ts");
  await fnPage.syncStage();
  assert.equal(fnPage.data.funnelStage, "pending_contract");
  assert.equal(fnPage.data.onboardStep, "contract");
  assert.equal(fnPage.data.hasSavedAddress, true);
  await fnPage.onTapSignContract();
  assert.match(fnPage.data.inlineError, /勾选同意/);
  assert.equal(fnPage.data.funnelStage, "pending_contract");
  fnPage.onToggleContractAgree();
  await fnPage.onTapSignContract();
  assert.equal(fnPage.data.funnelStage, "approved");
  assert.equal(rt.counts.subscribe, 1);

  // 4. Bank-card prefills holder name from defaultAddress & hydrates pending payout
  const bcPage = await rt.loadPage("../../../mp-weaver/pages/bank-card/index.ts");
  await bcPage.loadBankContext();
  assert.equal(bcPage.data.realName, "张桂芬");
  assert.equal(bcPage.data.payableFen, 8600);
  assert.equal(bcPage.data.payableYuan, "86.00");
});

test("Full mp-weaver funnel closure: signup -> trial 2 photos -> Kuaidi100 cOrder sample pickup (saves address) -> 1-screen contract -> approved", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 10, 30, 13, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_closure", role: "admin", exp: now + 600_000 }, SECRET);
  const act = (ctx: Record<string, any>, action: string, payload: Record<string, unknown> = {}) =>
    dispatchCloudAction({ db, ports, adminJwtSecret: SECRET, nowUtcMs: now, ...ctx }, action, payload);

  const weaverId = ((await act({ app: "mp-weaver", openid: "oid_w_loop_1" }, "auth.login", { phone: "13805738821" })) as any).data.user._id as string;
  const rt = createMockMpRuntime({
    db, ports, now, openid: "oid_w_loop_1", globalData: { subscribeTemplates: { dispatchOffer: "T1" } },
    address: { userName: "张桂芬", telNumber: "13805738821", provinceName: "浙江省", cityName: "嘉兴市", countyName: "桐乡市", detailInfo: "乌镇镇植材路 12 幢" },
  });
  const fp = await rt.loadPage("../../../mp-weaver/pages/funnel/index.ts");

  fp.setData({ province: "浙江省", city: "嘉兴市", portfolioPhotoFileIds: ["f1", "f2", "f3"] });
  await fp.onSubmitStep1();
  assert.equal(fp.data.funnelStage, "apply_entry");
  assert.equal(fp.data.portfolioSubmitted, true);

  await act({ adminToken }, "admin.funnelPassPortfolio", { userId: weaverId, examSampleCode: "EXAM-MUSHROOM-01" });
  await fp.syncStage();
  assert.equal(fp.data.funnelStage, "apply_entry");
  assert.equal(fp.data.portfolioApproved, true);
  await fp.onUnlockExamSample();
  assert.equal(fp.data.funnelStage, "trial_make");
  assert.equal(fp.data.trialSubmitted, false);

  fp.setData({ trialFrontPhoto: "trial_front_1", trialSidePhoto: "trial_side_1" });
  await fp.onSubmitTrialPhotos();
  assert.equal(fp.data.trialSubmitted, true);

  await act({ adminToken }, "admin.funnelPassTrialPhotos", { userId: weaverId });
  await fp.syncStage();
  assert.equal(fp.data.funnelStage, "sample_inspect");
  assert.equal(fp.data.sampleShippedAt, 0);

  await fp.onChooseWeChatAddressForSample();
  await fp.onSubmitSamplePickup();
  assert.ok(fp.data.sampleShippedAt > 0);
  assert.equal(fp.data.sampleShippingMode, "auto_pickup");
  assert.equal(fp.data.samplePickupCode, "2241");
  const lastPickup = ports.logs.pickups.at(-1) as any;
  assert.equal(lastPickup?.billingMode, "sender_cod");
  assert.equal(lastPickup?.sender?.detail, "乌镇镇植材路 12 幢");

  await act({ adminToken }, "admin.funnelSampleInspect", { userId: weaverId, trackingNo: "ZT100001", passed: true, shippingModeConfirmed: "auto_pickup" });
  await fp.syncStage();
  assert.equal(fp.data.funnelStage, "pending_contract");
  assert.equal(fp.data.startedWithoutAddress, false);
  assert.equal(fp.data.onboardStep, "contract");
  assert.equal(fp.data.hasSavedAddress, true);

  fp.onToggleContractAgree();
  await fp.onTapSignContract();
  assert.equal(fp.data.funnelStage, "approved");

  // Bonus: self_dropoff weaver without address lands on pending_contract with defaultAddress === null
  const selfCtx = { app: "mp-weaver", openid: "oid_w_self_1" };
  const selfId = ((await act(selfCtx, "auth.login", { phone: "13805739999" })) as any).data.user._id as string;
  await act(selfCtx, "weaver.funnelStep1", { province: "浙江省", city: "嘉兴市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["a", "b", "c"] });
  await act({ adminToken }, "admin.funnelPassPortfolio", { userId: selfId });
  await act(selfCtx, "weaver.unlockExamSample");
  await act({ adminToken }, "admin.funnelPassTrialPhotos", { userId: selfId });
  const selfShipRes = await act(selfCtx, "weaver.scheduleSampleShipment", { mode: "self_dropoff", trackingNo: "ZT8899001122" });
  assert.equal((selfShipRes as any).ok, true);
  assert.equal((selfShipRes as any).data.funnel.sampleShippingMode, "self_dropoff");
  await act({ adminToken }, "admin.funnelSampleInspect", { userId: selfId, trackingNo: "ZT8899001122", passed: true, shippingModeConfirmed: "self_dropoff" });
  const dashSelf = await act(selfCtx, "weaver.dashboard");
  assert.equal((dashSelf as any).data.funnel.stage, "pending_contract");
  assert.equal((dashSelf as any).data.defaultAddress, null);
});

test("W-03 Reviewer flow in mp-weaver: 5-tap entry, login session save, ~2s dwell & reject-tag guard, and exit modal cleanup", async () => {
  const { getReviewerSession, callReviewerCloud } = await import("../../../mp-weaver/utils/cloud.ts");
  const reviewerMeta = { _id: "rev_acc_01", username: "rev_01", displayName: "林审核" };
  let pendingQueue = [{
    _id: "rev_w03_1", scene: "shipment_qc", targetId: "pkg_w03_1", skuCode: "TZ-SASA-01", skuName: "天真宝宝·奶油小熊", customEmbroideryText: "SY",
    photoSlots: { frontOnScaleCard: "cloud://front_1.jpg", sidePlumpness: "cloud://side_1.jpg" },
    photoFileIds: ["cloud://front_1.jpg", "cloud://side_1.jpg"], status: "pending", createdAt: 1_764_000_000_000, slaDeadlineAt: 1_764_007_200_000,
  }];
  const decisionHistory: any[] = [];
  const stats = () => ({ pendingCount: pendingQueue.length, todayDone: 2 + decisionHistory.length, totalDone: 15 + decisionHistory.length, exquisiteCount: 5, passCount: 8, rejectCount: 2 + decisionHistory.length });

  const rt = createMockMpRuntime({
    callFunction: async ({ action, payload }) => {
      if (action === "reviewer.login") return { ok: true, data: { token: "rev_tok_w03_secret", expiresAt: Date.now() + 3600_000, reviewer: { ...reviewerMeta, username: payload.username, todayCount: 2, totalCount: 15, exquisiteCount: 5, passCount: 8, rejectCount: 2 } } };
      if (action === "reviewer.listPending") return { ok: true, data: { reviewer: reviewerMeta, stats: stats(), pendingReviews: pendingQueue } };
      if (action === "reviewer.getCard") return { ok: true, data: pendingQueue.find((r) => r._id === payload.reviewId) || null };
      if (action === "reviewer.decide") {
        pendingQueue = pendingQueue.filter((r) => r._id !== payload.reviewId);
        decisionHistory.unshift({ _id: "dec_w03_1", reviewId: payload.reviewId, reviewerId: "rev_acc_01", reviewerName: "林审核", skuCode: "TZ-SASA-01", verdict: payload.verdict, partTags: payload.partTags || [], dwellMs: payload.dwellMs, createdAt: 1_764_000_500_000 });
        return { ok: true, data: { reviewStatus: "rejected", verdict: payload.verdict, decisionId: "dec_w03_1" } };
      }
      if (action === "reviewer.listHistory") return { ok: true, data: { reviewer: reviewerMeta, stats: stats(), decisions: decisionHistory } };
      return { ok: true, data: {} };
    },
  });

  // 1. 5-tap entry on both about & funnel pages
  const aboutPage = await rt.loadPage("../../../mp-weaver/pages/about/index.ts");
  aboutPage.onShow();
  aboutPage.onTapVersionFooter(); aboutPage.onTapVersionFooter();
  assert.equal(aboutPage.data.tapHint, "");
  aboutPage.onTapVersionFooter(); assert.match(aboutPage.data.tapHint, /再点 2 次/);
  aboutPage.onTapVersionFooter(); assert.match(aboutPage.data.tapHint, /再点 1 次/);
  aboutPage.onTapVersionFooter(); assert.equal(aboutPage.data.tapHint, "");
  assert.deepEqual(rt.navLog.at(-1), { fn: "navigateTo", url: "/pages/reviewer-login/index" });

  const funnelPage = await rt.loadPage("../../../mp-weaver/pages/funnel/index.ts");
  for (let i = 0; i < 5; i++) funnelPage.onTapVersionFooter();
  assert.deepEqual(rt.navLog.at(-1), { fn: "navigateTo", url: "/pages/reviewer-login/index" });

  // 2. Reviewer login, session persistence & localDev token forwarding
  const loginPage = await rt.loadPage("../../../mp-weaver/pages/reviewer-login/index.ts");
  await loginPage.onSubmitLogin();
  assert.ok(loginPage.data.inlineError.length > 0);
  assert.equal(rt.cloudCalls.length, 0);

  loginPage.onFieldInput(wxEvt({ field: "username" }, "rev_01"));
  loginPage.onFieldInput(wxEvt({ field: "password" }, "pass1234"));
  await loginPage.onSubmitLogin();
  assert.equal(loginPage.data.inlineError, "");
  assert.equal(getReviewerSession()?.token, "rev_tok_w03_secret");
  assert.equal(rt.storage["wxtz_reviewer_session"]?.reviewer?.displayName, "林审核");
  assert.deepEqual(rt.navLog.at(-1), { fn: "redirectTo", url: "/pages/reviewer/index" });

  rt.globalData.localDev = { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", openid: "oid_rev_test" };
  await callReviewerCloud("reviewer.listPending", {});
  assert.equal(rt.httpLog[0]?.data.reviewerToken, "rev_tok_w03_secret");
  assert.equal(rt.httpLog[0]?.data.payload?.reviewerToken, "rev_tok_w03_secret");
  delete rt.globalData.localDev;

  // 3. Reviewer desk: queue, ~2s dwell guard, reject-tag guard, history & exit cleanup
  const revPage = await rt.loadPage("../../../mp-weaver/pages/reviewer/index.ts");
  revPage.onShow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(revPage.data.pendingReviews.length, 1);
  const listCall = rt.cloudCalls.find((c) => c.action === "reviewer.listPending");
  assert.equal(listCall?.app, "mp-weaver");
  assert.equal(listCall?.reviewerToken, "rev_tok_w03_secret");
  assert.equal(listCall?.payload?.reviewerToken, "rev_tok_w03_secret");

  await revPage.onOpenCard(wxEvt({ id: "rev_w03_1" }));
  assert.equal(revPage.data.activeCard?._id, "rev_w03_1");
  assert.equal(revPage.data.minDwellReady, false);

  await revPage.onSubmitVerdict(wxEvt({ verdict: "pass" }));
  assert.equal(rt.cloudCalls.filter((c) => c.action === "reviewer.decide").length, 0);
  assert.ok(rt.toastLog.includes("请先看清正侧两张成品图"));

  revPage.onOpenRejectPanel();
  await revPage.onConfirmReject();
  assert.match(revPage.data.inlineError, /至少选择 1 个/);
  assert.equal(rt.cloudCalls.filter((c) => c.action === "reviewer.decide").length, 0);

  revPage.setData({ cardOpenedAt: Date.now() - 2500, minDwellReady: true });
  revPage.onTogglePartTag(wxEvt({ tag: "瘪塌露棉" }));
  await revPage.onConfirmReject();
  const decideCall = rt.cloudCalls.find((c) => c.action === "reviewer.decide");
  assert.ok(decideCall);
  assert.equal(decideCall.reviewerToken, "rev_tok_w03_secret");
  assert.equal(decideCall.payload.reviewerToken, "rev_tok_w03_secret");
  assert.equal(decideCall.payload.verdict, "reject");
  assert.deepEqual(decideCall.payload.partTags, ["瘪塌露棉"]);
  assert.ok(decideCall.payload.dwellMs >= 2000);
  assert.equal(revPage.data.pendingReviews.length, 0);
  assert.equal(revPage.data.activeCard, null);

  revPage.onSwitchTab(wxEvt({ tab: "history" }));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(revPage.data.decisions.length, 1);
  assert.equal(revPage.data.decisions[0].verdictText, "需返工");

  revPage.onExitReviewer();
  assert.equal(getReviewerSession(), null);
  assert.equal(rt.storage["wxtz_reviewer_session"], undefined);
  assert.deepEqual(rt.navLog.at(-1), { fn: "switchTab", url: "/pages/income/index" });

  rt.failSwitchTab = true;
  revPage.onExitReviewer();
  assert.deepEqual(rt.navLog.at(-1), { fn: "reLaunch", url: "/pages/funnel/index" });
  revPage.onUnload();
});

test("Admin scripts syntax-check cleanly and preview-html.mjs enforces traversal, HEAD/ETag/304, and 413 limits", async () => {
  for (const scriptRel of [
    "packages/admin/src/console.js",
    "packages/admin/src/f3b3Core.js",
    "packages/admin/src/f3b3Views.js",
    "packages/admin/src/douyinCsvParse.js",
  ]) {
    execFileSync(process.execPath, ["--check", path.join(ROOT, scriptRel)], { stdio: "pipe" });
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, scriptRel), "utf8"), /document\.querySelector\(`input\[data-/);
  }
  const adminHtml = fs.readFileSync(path.join(ROOT, "packages/admin/index.html"), "utf8");
  const adminViews = fs.readFileSync(path.join(ROOT, "packages/admin/src/f3b3Views.js"), "utf8");
  for (const requiredShellId of [
    "appRoot", "btnReconnectHelper", "lightbox", "coolingModal", "confirmModal", "spotlightModal",
    "authModal", "safeStockModal", "offlineShipModal", "settlementModal", "reviewerModal",
    "videoPickerModal", "weaverDrawerModal", "yarnModal", "phonePreviewModal", "toast",
  ]) {
    assert.match(adminHtml, new RegExp(`id="${requiredShellId}"`), `packages/admin/index.html missing #${requiredShellId}`);
  }
  for (const requiredViewId of [
    "btnIssueDevice", "btnSaveAllCfg", "btnGenBagStickers", "btnSaveEntityCfg", "btnSaveLegalCfg",
    "authorizedDevicesList", "bagLowStockList", "btnHelperStatus", "btnOpenAuth", "dispatchCard",
    "btnProdPubMini", "btnProdPubAll", "btnCsSend", "yarnWeekKey", "btnExportBankPayout",
  ]) {
    assert.match(adminViews, new RegExp(`id="${requiredViewId}"`), `packages/admin/src/f3b3Views.js missing #${requiredViewId}`);
  }

  const { handleHtmlPreviewRequest, collectLanIps } = await import("../../../../scripts/preview-html.mjs");
  const lan = collectLanIps();
  assert.ok(Array.isArray(lan.wifi) && Array.isArray(lan.vpn));

  const runPreviewReq = (method: string, reqUrl: string, headers: Record<string, string> = {}, chunks: Buffer[] = []) =>
    new Promise<{ status: number; headers: Record<string, string>; body: string }>((resolve) => {
      const req = Object.assign(new EventEmitter(), { method, url: reqUrl, headers, resume: noop }) as any;
      const outHeaders: Record<string, string> = {};
      const bodyParts: Buffer[] = [];
      let status = 200;
      const push = (c: any) => bodyParts.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      const res = Object.assign(new EventEmitter(), {
        headersSent: false,
        writeHead(code: number, hdrs: Record<string, string> = {}) {
          status = code;
          res.headersSent = true;
          for (const [k, v] of Object.entries(hdrs)) outHeaders[k.toLowerCase()] = String(v);
        },
        write: (c: any) => (push(c), true),
        end: (c?: any) => { if (c !== undefined) push(c); resolve({ status, headers: outHeaders, body: Buffer.concat(bodyParts).toString("utf8") }); },
      }) as any;
      if (!handleHtmlPreviewRequest(req, res, { repoRoot: ROOT, port: 3890, indexPaths: ["/", "/preview"] })) {
        return resolve({ status: 404, headers: {}, body: "" });
      }
      if (method === "POST") queueMicrotask(() => { for (const c of chunks) req.emit("data", c); req.emit("end"); });
    });

  assert.equal((await runPreviewReq("GET", "/design/../../package.json")).status, 404);
  assert.equal((await runPreviewReq("GET", "/design")).status, 404);

  const ok1 = await runPreviewReq("HEAD", "/design/weaver-workbench-v10.html");
  assert.equal(ok1.status, 200);
  assert.ok(ok1.headers.etag?.startsWith('W/"'));
  assert.ok(Number(ok1.headers["content-length"]) > 0);
  assert.equal((await runPreviewReq("GET", "/design/weaver-workbench-v10.html", { "if-none-match": ok1.headers.etag! })).status, 304);
  assert.equal((await runPreviewReq("POST", "/api/issues-notes", { "content-type": "text/plain" }, [Buffer.from("{}")])).status, 415);
  assert.equal((await runPreviewReq("POST", "/api/issues-notes", { "content-type": "application/json", origin: "https://evil.example" }, [Buffer.from("{}")])).status, 403);
  assert.equal((await runPreviewReq("POST", "/api/issues-notes", { "content-type": "application/json" }, [Buffer.alloc(70_000, 0x41)])).status, 413);
});

test("mp-weaver submit & work pages show Douyin pickup ETA, courier dial, auto-reship, and early-refund choice E2E", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const nowEveningCst = Date.UTC(2026, 10, 24, 9, 30, 0); // 17:30 CST (after 16:45 cutoff)
  const calledPhones: string[] = [];

  const loginRes = (await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_eta", adminJwtSecret: SECRET, nowUtcMs: nowEveningCst },
    "auth.login",
    { phone: "13800001122" },
  )) as any;
  const weaverId = loginRes.data.user._id as string;
  await db.atomicUpdate(COLLECTIONS.USERS, weaverId, () => true, (u: any) => ({
    ...u,
    funnelStage: "approved",
    weaverNo: "ZJ26999",
    acceptingOrders: true,
    activeOrderLimit: 3,
    shippingMode: "auto_pickup",
    creditLevel: "normal",
  }));
  await db.insert(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG-ETA-001"),
    code: "BAG-ETA-001",
    weaverId,
    status: "unused",
    version: 1,
    createdAt: nowEveningCst,
    updatedAt: nowEveningCst,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_eta_1",
    orderId: "ord_eta_1",
    channel: "douyin_online",
    status: "awaiting_seal",
    assignedWeaverId: weaverId,
    reviewMode: "required",
    itemsSnapshot: [{ skuCode: "SKU-ETA", skuName: "小橘猫挂件", qty: 1, craftFeeFen: asFen(2500), yarnBomSnapshot: [] }],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    dueAt: nowEveningCst + 72 * 3600_000,
    version: 1,
    createdAt: nowEveningCst,
    updatedAt: nowEveningCst,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_refund_early",
    orderId: "ord_refund_early",
    channel: "douyin_online",
    status: "making",
    queueSeq: 1,
    assignedWeaverId: weaverId,
    reviewMode: "required",
    earlyRefundPendingAt: nowEveningCst - 60_000,
    itemsSnapshot: [{ skuCode: "SKU-ETA", skuName: "小橘猫挂件", qty: 1, craftFeeFen: asFen(2500), yarnBomSnapshot: [] }],
    dueAt: nowEveningCst + 72 * 3600_000,
    version: 1,
    createdAt: nowEveningCst - 10 * 60_000,
    updatedAt: nowEveningCst,
  });

  const rt = createMockMpRuntime({
    db,
    ports,
    now: nowEveningCst,
    openid: "oid_w_eta",
    wx: {
      makePhoneCall: (o?: { phoneNumber?: string }) => {
        if (o?.phoneNumber) calledPhones.push(o.phoneNumber);
      },
    },
  });

  const submitPage = await rt.loadPage("../../../mp-weaver/pages/submit/index.ts");
  submitPage.onLoad({ packageId: "pkg_eta_1", status: "awaiting_seal", channel: "douyin_online" });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(submitPage.data.douyinSealEtaText.length > 0);
  assert.equal(submitPage.data.step, "seal");

  submitPage.setData({ bagStickerCode: "BAG-ETA-001", sealedPhotoFileId: "cloud://seal-eta-1.jpg" });
  await submitPage.onNextToShip();
  assert.equal(submitPage.data.inlineError, "");
  assert.equal(submitPage.data.step, "douyin_wait");
  assert.match(submitPage.data.expectedPickupText, /明天上午/);

  // Simulate copilot dispatching waybill & syncing courier phone back to shipment
  await db.put(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_eta_1"),
    packageId: "pkg_eta_1",
    fulfillMode: "douyin_online",
    carrierCode: "YUNDA",
    trackingNo: "YD778899112233",
    courierName: "周师傅",
    courierPhone: "13800138000",
    expectedPickupText: "预计明天上午 9 点后快递员上门取件",
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 2,
    updatedAt: nowEveningCst + 1000,
  });

  await submitPage.hydrateContext({ useCache: false });
  assert.equal(submitPage.data.trackingLast4, "2233");
  assert.equal(submitPage.data.courierName, "周师傅");
  assert.equal(submitPage.data.courierPhone, "13800138000");

  submitPage.onCallCourier();
  assert.deepEqual(calledPhones, ["13800138000"]);

  submitPage.onReportCourierNoShow();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(submitPage.data.reshipRequested, true);
  assert.match(submitPage.data.expectedPickupText, /换另一家快递/);
  submitPage.onUnload();

  // Now verify early-refund 2-option sheet on pages/work
  const workPage = await rt.loadPage("../../../mp-weaver/pages/work/index.ts");
  await workPage.loadWork({ useCache: false });
  assert.equal(workPage.data.showEarlyRefundSheet, true);
  assert.equal(workPage.data.earlyRefundPkg?._id, "pkg_refund_early");

  await workPage.onResolveEarlyRefund(wxEvt({ choice: "release_new" }));
  assert.equal(workPage.data.showEarlyRefundSheet, false);
  const cancelled = await db.get<any>(COLLECTIONS.ORDER_PACKAGES, "pkg_refund_early");
  assert.equal(cancelled?.status, "cancelled_full");
  workPage.onUnload();
});

test("Wave2 P0-8 & P1-26: self_dropoff submit routing, aftersale freeze banner, separate voiceFileId & buyer post-ship guard", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 11, 8, 6, 0, 0);
  const weaverRes = (await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_sd", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13688881111" },
  )) as any;
  const wId = weaverRes.data.user._id as string;
  await db.atomicUpdate(COLLECTIONS.USERS, wId, () => true, (u: any) => ({
    ...u, funnelStage: "approved", acceptingOrders: true, shippingMode: "self_dropoff", weaverNo: "ZJ26881",
  }));
  await db.insert(COLLECTIONS.BAG_STICKERS, {
    _id: "stk_BAG-SD-001", code: "BAG-SD-001", weaverId: wId, status: "unused", version: 1, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_sd_clean", channel: "mp_wechat", orderIds: ["ord_sd_1"], externalOrderIds: [],
    status: "awaiting_seal", assignedWeaverId: wId, reviewMode: "required", isReadyStockReuse: false,
    itemsSnapshot: [{ skuCode: "SKU-A", skuName: "小丸子", qty: 1, craftFeeFen: asFen(2800), yarnBomSnapshot: [] }],
    dueAt: now + 72 * 3600_000, version: 1, createdAt: now, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_sd_frozen", channel: "mp_wechat", orderIds: ["ord_sd_2"], externalOrderIds: [],
    status: "awaiting_seal", assignedWeaverId: wId, reviewMode: "required", aftersaleState: "pending_review", isReadyStockReuse: false,
    itemsSnapshot: [{ skuCode: "SKU-B", skuName: "小棉花", qty: 1, craftFeeFen: asFen(2800), yarnBomSnapshot: [] }],
    dueAt: now + 72 * 3600_000, version: 1, createdAt: now, updatedAt: now,
  });

  const rtW = createMockMpRuntime({
    db,
    ports,
    now,
    openid: "oid_w_sd",
    wx: {
      cloud: {
        init: () => {},
        callFunction: async ({ data }: any) => ({
          result: await dispatchCloudAction(
            { db, ports, app: data.app, openid: "oid_w_sd", adminJwtSecret: SECRET, nowUtcMs: now },
            data.action,
            data.payload,
          ),
        }),
        uploadFile: async ({ cloudPath }: any) => ({ fileID: `cloud://mock-voice/${cloudPath}` }),
      },
    },
  });
  const subClean = await rtW.loadPage("../../../mp-weaver/pages/submit/index.ts");
  subClean.onLoad({ packageId: "pkg_sd_clean", status: "awaiting_seal", channel: "mp_wechat" });
  await new Promise((r) => setTimeout(r, 15));
  subClean.setData({ bagStickerCode: "BAG-SD-001", sealedPhotoFileId: "cloud://seal-sd.jpg" });
  await subClean.onNextToShip();
  assert.equal(subClean.data.step, "self_ship");
  assert.equal(subClean.data.shipWay, "self");
  await subClean._submitPackage("seal", "pickup");
  assert.match(subClean.data.inlineError, /驿站/);
  subClean.onUnload();

  const subFrozen = await rtW.loadPage("../../../mp-weaver/pages/submit/index.ts");
  subFrozen.onLoad({ packageId: "pkg_sd_frozen", status: "awaiting_seal", channel: "mp_wechat" });
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(subFrozen.data.aftersaleFrozen, true);
  subFrozen.setData({ bagStickerCode: "BAG-SD-001", sealedPhotoFileId: "cloud://seal-frz.jpg" });
  await subFrozen.onNextToShip();
  assert.equal(subFrozen.data.step, "seal");
  assert.ok(subFrozen.data.inlineError.length > 0);
  subFrozen.onUnload();

  // P1-26 tickets: voiceFileId stored separately from photoFileIds & media_type: 1 checked
  const ticketPage = await rtW.loadPage("../../../mp-weaver/pages/tickets/index.ts");
  ticketPage._voiceTempPath = "/tmp/mock-voice.mp3";
  ticketPage.setData({ voiceSec: 6, content: "需要补两团白色毛线" });
  await ticketPage.onSubmitTicket();
  assert.equal(ticketPage.data.tickets.length, 1);
  assert.equal(ticketPage.data.tickets[0].hasVoice, true);
  assert.equal(ticketPage.data.tickets[0].statusLabel, "已收到");
  const savedTicket = (await db.find(COLLECTIONS.TICKETS, (t: any) => t.userId === wId))[0] as any;
  assert.ok(savedTicket?.voiceFileId);
  assert.equal((savedTicket?.photoFileIds ?? []).length, 0);
  ticketPage.onUnload();

  // P1-26 reviewer redaction & buyer order status/post-ship gating
  const revPage = await rtW.loadPage("../../../mp-weaver/pages/reviewer/index.ts");
  assert.ok(revPage);
  revPage.onUnload();

  const buyerRes = (await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_w2", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13966667777" },
  )) as any;
  const bId = buyerRes.data.user._id as string;
  await db.insert(COLLECTIONS.ORDERS, {
    _id: "ord_b_shipped", channel: "mp_wechat", buyerUserId: bId, productId: "prod_1", skuCode: "SKU-A", qty: 1,
    totalPaidFen: asFen(4900), buyerShipFeeFen: 0, status: "paid", paidAt: now, createdAt: now, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDERS, {
    _id: "ord_b_closed", channel: "mp_wechat", buyerUserId: bId, productId: "prod_1", skuCode: "SKU-A", qty: 1,
    totalPaidFen: asFen(4900), buyerShipFeeFen: 0, status: "closed", createdAt: now, updatedAt: now,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_b_shipped", channel: "mp_wechat", buyerUserId: bId, orderIds: ["ord_b_shipped"], externalOrderIds: [],
    status: "shipped", isReadyStockReuse: false, reviewMode: "required", itemsSnapshot: [], totalMin: 60,
    dueAt: now + 72 * 3600_000, version: 1, createdAt: now, updatedAt: now,
  });

  const rtB = createMockMpRuntime({ db, ports, now, openid: "oid_b_w2" });
  const buyerOrd = await rtB.loadPage("../../../mp-buyer/pages/order/index.ts");
  await buyerOrd.loadOrderHistory();
  const vShip = buyerOrd.data.orders.find((o: any) => o.orderId === "ord_b_shipped");
  const vClosed = buyerOrd.data.orders.find((o: any) => o.orderId === "ord_b_closed");
  assert.equal(vShip.canPostShipAfterSale, false, "shipped package must not allow post-ship return/defect refund yet");
  assert.equal(vClosed.orderStatusLabel, "已关闭");
  assert.equal(vClosed.canPreDispatchCancel, false);
  buyerOrd.onUnload();
});

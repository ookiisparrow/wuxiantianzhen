import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createAdminApiClient } from "../api.ts";
import {
  InMemoryDb,
  createMockExternalPorts,
  dispatchCloudAction,
  signAdminJwt,
} from "@wxtz/cloud";

const ROOT = process.cwd();
const SECRET = "wxtz-admin-client-integration-secret-2026";

test("Admin API client integrates end-to-end with CloudBase router JWT & error contract", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = 1_764_000_000_000;
  let currentToken: string | undefined;

  const fakeFetch: typeof fetch = (async (_url: any, init: any) => {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const result = await dispatchCloudAction(
      {
        db,
        ports,
        adminJwtSecret: SECRET,
        adminToken: body.adminToken,
        nowUtcMs: now,
      },
      body.action,
      body.payload ?? {},
    );
    return {
      async json() {
        return result;
      },
    } as Response;
  }) as typeof fetch;

  const client = createAdminApiClient({
    endpointUrl: "https://wxtz-cloudbase.example.com/wxtz-api",
    getToken: () => currentToken,
    fetchImpl: fakeFetch,
  });

  // Without JWT -> throws FORBIDDEN
  await assert.rejects(() => client.getOverview(), /FORBIDDEN/);

  // With valid short-lived JWT -> succeeds
  currentToken = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 600_000 }, SECRET);
  const overview = await client.getOverview();
  assert.equal(overview.readyToShipCount, 0);

  // Douyin dual-CSV guard blocks missing refund confirmation
  const badPreview = await client.previewDouyinCsv({ orderRows: [] });
  assert.equal(badPreview.valid, false);
  await assert.rejects(() => client.commitDouyinCsv({ orderRows: [] }), /VALIDATION_ERROR/);

  const okPreview = await client.previewDouyinCsv({ orderRows: [], confirmZeroRefundsToday: true });
  assert.equal(okPreview.valid, true);
  assert.equal(okPreview.newOrderCount, 0);

  // Config & ticket client methods round-trip cleanly
  await client.setConfig({ key: "finance", value: { monthlyRevenueTaxAlertFen: 8_000_000 } });
  const finCfg = await client.getConfig("finance");
  assert.equal(finCfg.value.monthlyRevenueTaxAlertFen, 8_000_000);
  const tickets = await client.listTickets({ status: "open" });
  assert.deepEqual(tickets, []);
});

test("mp-weaver & mp-buyer pages exist and enforce Lyric Pattern Companion, ~2s Reviewer Dwell Guard & P0 copy rules", () => {
  // 1. Verify all registered pages in mp-weaver/app.json exist (4-tab layout with "我的" + 14 pages incl. about & reviewer)
  const weaverAppJson = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages/mp-weaver/app.json"), "utf8"),
  ) as {
    pages: string[];
    window?: { backgroundColor?: string };
    tabBar?: {
      selectedColor?: string;
      list?: Array<{ pagePath: string; text: string; iconPath?: string; selectedIconPath?: string }>;
    };
  };
  assert.equal(weaverAppJson.pages.length, 14);
  assert.equal(weaverAppJson.window?.backgroundColor, "#F5F6F8");
  assert.equal(weaverAppJson.tabBar?.selectedColor, "#293B63");
  assert.equal(weaverAppJson.tabBar?.list?.length, 4);
  assert.equal(weaverAppJson.tabBar?.list?.[3]?.text, "我的");
  assert.ok(weaverAppJson.pages.includes("pages/about/index"));
  assert.ok(weaverAppJson.pages.includes("pages/reviewer-login/index"));
  assert.ok(weaverAppJson.pages.includes("pages/reviewer/index"));
  for (const tab of weaverAppJson.tabBar?.list ?? []) {
    assert.ok(tab.iconPath && fs.existsSync(path.join(ROOT, "packages/mp-weaver", tab.iconPath)), `Missing tab icon: ${tab.iconPath}`);
    assert.ok(
      tab.selectedIconPath && fs.existsSync(path.join(ROOT, "packages/mp-weaver", tab.selectedIconPath)),
      `Missing tab selected icon: ${tab.selectedIconPath}`,
    );
  }
  for (const guide of ["front-ok.png", "front-bad.png", "side-ok.png", "side-bad.png"]) {
    assert.ok(
      fs.existsSync(path.join(ROOT, "packages/mp-weaver/assets/guides", guide)),
      `Missing photo comparison guide: ${guide}`,
    );
  }
  for (const pg of weaverAppJson.pages) {
    for (const ext of [".ts", ".wxml", ".wxss", ".json"]) {
      assert.ok(
        fs.existsSync(path.join(ROOT, "packages/mp-weaver", `${pg}${ext}`)),
        `Missing mp-weaver file: ${pg}${ext}`,
      );
    }
  }

  // 1b. Enforce weaver-ux-guard copy rules & zero pictographic emojis across ALL packages/mp-weaver files
  const FORBIDDEN_WEAVER_COPY = [
    "防盗图", "免拍身份证", "仓库扫码", "无需写纸条", "免纸条", "不设门槛", "无门槛",
    "纳入织女库", "自动绑定", "排期评估", "开单排期", "已入档", "拉起", "手艺人档案",
    "防损专户", "在途订单", "不计入平台收费", "证明本人作品", "防重号", "绝不丢件",
    "织女入驻", "毛线周转保证金", "派单进度", "收线地址", "起步毛线", "质检组",
    "挺括", "茜红", "免费配线", "随时退押", "正式开单", "新名额", "回报完成",
    "袋码", "兜底", "封签", "比对卡", "不扣分", "保持常亮中", "识别码号",
    "用现货发", "期望上门", "核对余线", "线材库", "准入认证",
  ];
  const weaverFiles: string[] = [
    path.join(ROOT, "packages/mp-weaver/app.json"),
    path.join(ROOT, "packages/mp-weaver/app.wxss"),
    path.join(ROOT, "packages/mp-weaver/utils/cloud.ts"),
    path.join(ROOT, "packages/mp-weaver/utils/format.ts"),
    ...weaverAppJson.pages.flatMap((pg) =>
      [".wxml", ".ts", ".wxss", ".json"].map((ext) => path.join(ROOT, "packages/mp-weaver", `${pg}${ext}`)),
    ),
  ];
  for (const absFile of weaverFiles) {
    const raw = fs.readFileSync(absFile, "utf8").replace(/<!--[\s\S]*?-->/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
    const rel = path.relative(ROOT, absFile);
    assert.equal(/[\u{1F300}-\u{1FAFF}]/u.test(raw), false, `${rel} must not contain pictographic emoji`);
    for (const term of FORBIDDEN_WEAVER_COPY) {
      assert.equal(raw.includes(term), false, `${rel} leaked forbidden weaver copy: ${term}`);
    }
  }

  // 2. Verify Lyric Pattern Companion Rules (docs/07 §2.4): screen-on, vibrateShort, anti-capture, zero audio theft
  const patternTs = fs.readFileSync(
    path.join(ROOT, "packages/mp-weaver/pages/pattern/index.ts"),
    "utf8",
  );
  const cleanCode = patternTs
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.match(cleanCode, /setKeepScreenOn\(\{\s*keepScreenOn:\s*true\s*\}\)/);
  assert.match(cleanCode, /vibrateShort\(\{\s*type:\s*"light"\s*\}\)/);
  assert.match(cleanCode, /setVisualEffectOnCapture/);
  assert.doesNotMatch(cleanCode, /createInnerAudioContext|getBackgroundAudioManager/);

  // 3. Verify pure-buyer mp-buyer/app.json (2 pages, 2 tabs, volunteer & deposit-cashier deleted)
  const buyerAppJson = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages/mp-buyer/app.json"), "utf8"),
  ) as {
    pages: string[];
    tabBar?: { list?: Array<{ pagePath: string; text: string }> };
  };
  assert.equal(buyerAppJson.pages.length, 2);
  assert.equal(buyerAppJson.tabBar?.list?.length, 2);
  for (const pg of buyerAppJson.pages) {
    for (const ext of [".ts", ".wxml", ".wxss", ".json"]) {
      assert.ok(
        fs.existsSync(path.join(ROOT, "packages/mp-buyer", `${pg}${ext}`)),
        `Missing mp-buyer file: ${pg}${ext}`,
      );
    }
  }
  assert.equal(
    fs.existsSync(path.join(ROOT, "packages/mp-buyer/pages/deposit-cashier")),
    false,
    "deposit-cashier page directory must be deleted",
  );
  assert.equal(
    fs.existsSync(path.join(ROOT, "packages/mp-buyer/pages/volunteer")),
    false,
    "volunteer page directory must be deleted from pure buyer mp-buyer",
  );

  // 3b. Verify W-03 dedicated reviewer workbench in mp-weaver enforces ~2s invisible dwell guard & clean exit
  const reviewerTs = fs.readFileSync(
    path.join(ROOT, "packages/mp-weaver/pages/reviewer/index.ts"),
    "utf8",
  );
  assert.doesNotMatch(reviewerTs, /countdownSec:\s*8/);
  assert.doesNotMatch(reviewerTs, /Math\.max\(8000,/);
  assert.match(reviewerTs, /minDwellReady/);
  assert.match(reviewerTs, /dwellMs\s*<\s*2000/);
  assert.match(reviewerTs, /onExitReviewer/);
  assert.match(reviewerTs, /clearReviewerSession/);
  assert.match(reviewerTs, /reviewer\.decide/);

  // 4. Verify Admin HTML console & mini-program pages contain no false "零抽佣" or outdated JZH-only recruit claims
  const adminHtml = fs.readFileSync(path.join(ROOT, "packages/admin/index.html"), "utf8");
  const mallWxml = fs.readFileSync(path.join(ROOT, "packages/mp-buyer/pages/mall/index.wxml"), "utf8");
  const funnelWxml = fs.readFileSync(path.join(ROOT, "packages/mp-weaver/pages/funnel/index.wxml"), "utf8");
  assert.doesNotMatch(adminHtml, /零抽佣/);
  assert.doesNotMatch(mallWxml, /零抽佣/);
  assert.doesNotMatch(funnelWxml, /零抽佣/);
  assert.doesNotMatch(funnelWxml, /首期面向【江浙沪/);
  assert.match(adminHtml, /id="yarnWeekKey"[^>]*value="2026W48"/);
  assert.ok(fs.existsSync(path.join(ROOT, "packages/admin/src/console.js")));
});

test("R18: Mini-Program pages execute end-to-end against router (catalog sellability, order auto-address, zero-deposit contract signing, integer skein pre-save & partial claim)", async () => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const {
    COLLECTIONS,
    ZERO_FEN,
    asFen,
  } = await import("@wxtz/shared");
  const { DEFAULT_SKEIN_REDEEM_UNIT_FEN, accrueSettledPackage, weaverStockId } = await import("@wxtz/cloud");

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidateTs = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidateTs)) {
          return nextResolve(pathToFileURL(candidateTs).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 10, 24, 5, 0, 0);

  await db.insert(COLLECTIONS.YARN_CATALOG, {
    _id: "YARN-WHITE-01",
    name: "奶白4股棉",
    brand: "江南线厂",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(400),
    supplierId: "SUP_JZH_01",
    supplierSkuCode: "JZH-4P-001",
    status: "active",
  });
  await db.insert(COLLECTIONS.STYLES, {
    _id: "TZ-SASA-01",
    name: "天真宝宝·sasa",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_1",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    wasteRateBp: 1000,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(176),
    yarnPoolAccrualFen: asFen(300),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
  await db.insert(COLLECTIONS.PRODUCTS, {
    _id: "prod_ready_1",
    skuCode: "TZ-SASA-01",
    saleType: "ready_stock",
    title: "现货·天真宝宝",
    coverFileIds: ["c1"],
    detailFileIds: ["d1"],
    priceFen: asFen(5800),
    buyerShipFeeFen: ZERO_FEN,
    etaText: "48h发",
    sortOrder: 1,
    isOnSale: true,
    updatedAt: now,
  });

  // Login weaver & buyer
  const wRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_r18", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13618181818" },
  );
  const weaverId = (wRes as any).data.user._id as string;
  await db.atomicUpdate(COLLECTIONS.USERS, weaverId, () => true, (u: any) => ({
    ...u,
    weaverNo: "WV-R18",
    pool: "mp",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: 300,
  }));
  await db.insert(COLLECTIONS.WEAVER_STOCK, {
    _id: weaverStockId(weaverId, "TZ-SASA-01"),
    weaverId,
    skuCode: "TZ-SASA-01",
    availableQty: 2,
    reservedQty: 0,
    reservations: [],
    items: [{ sourceType: "cancelled_order", createdAt: now }],
    oldestCreatedAt: now,
    version: 1,
    updatedAt: now,
  });
  await accrueSettledPackage(db, {
    packageId: "pkg_r18_skein_1",
    weaverId,
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN,
    nowUtcMs: now,
  });

  await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_r18", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13918181818" },
  );

  const pages: Record<string, any> = {};
  let loadingKey = "";
  let activeOpenid = "oid_b_r18";
  const sharedGlobalData: Record<string, any> = {};
  let lastSwitchedTab = "";
  (globalThis as any).Page = (opts: any) => {
    pages[loadingKey] = opts;
  };
  (globalThis as any).getApp = () => ({ globalData: sharedGlobalData });
  (globalThis as any).wx = {
    showToast() {},
    navigateBack() {},
    navigateTo() {},
    setTabBarBadge() {},
    removeTabBarBadge() {},
    switchTab(opts: any) {
      lastSwitchedTab = opts?.url || "";
    },
    chooseAddress(opts: any) {
      opts?.success?.({
        userName: "陈真实",
        telNumber: "13918181818",
        provinceName: "浙江省",
        cityName: "杭州市",
        countyName: "西湖区",
        detailInfo: "文三路 88 号 2 栋",
      });
    },
    requestPayment(opts: any) {
      if (opts?.success) opts.success();
    },
    cloud: {
      async callFunction({ data }: any) {
        const result = await dispatchCloudAction(
          {
            db,
            ports,
            app: data.app,
            openid: activeOpenid,
            adminJwtSecret: SECRET,
            bankCryptoSecret: "wxtz-r18-bank-card-encryption-key-32b",
            nowUtcMs: now,
          },
          data.action,
          data.payload,
        );
        return { result };
      },
    },
  };

  const importMp = (rel: string): Promise<any> => import(rel);

  loadingKey = "mall";
  await importMp("../../../mp-buyer/pages/mall/index.ts");
  loadingKey = "order";
  await importMp("../../../mp-buyer/pages/order/index.ts");
  loadingKey = "workbench";
  await importMp("../../../mp-weaver/pages/workbench/index.ts");
  loadingKey = "yarn";
  await importMp("../../../mp-weaver/pages/yarn/index.ts");

  // 1. Mall page displays on-sale catalog & jumps to tabBar order page via switchTab (never navigateTo)
  const mall = {
    ...pages.mall,
    data: structuredClone(pages.mall.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await mall.loadCatalog();
  assert.equal(mall.data.products.length, 1);
  assert.equal(mall.data.products[0].availableUnits, 2);
  mall.onBuyProduct({ currentTarget: { dataset: { id: "prod_ready_1", sellable: true } } });
  assert.equal(lastSwitchedTab, "/pages/order/index");
  assert.equal(sharedGlobalData.pendingCheckoutProductId, "prod_ready_1");

  // 2. Order page picks up pendingCheckoutProductId in onShow, chooses real WeChat address, and places order cleanly
  const ordPage = {
    ...pages.order,
    data: structuredClone(pages.order.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  ordPage.onShow();
  assert.equal(ordPage.data.productId, "prod_ready_1");
  await ordPage.onPayOrder();
  assert.ok(ordPage.data.currentOrderId.startsWith("ord_"));
  assert.equal(ordPage.data.orderStatus, "paid_waiting_dispatch");

  // 3. Funnel page signs online cooperation contract with zero deposit (`weaver.signContract`)
  loadingKey = "funnel";
  await importMp("../../../mp-weaver/pages/funnel/index.ts");
  const candRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_cand_r18", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13619191919" },
  );
  const candId = (candRes as any).data.user._id as string;
  await db.insert(COLLECTIONS.RECRUIT_FUNNEL, {
    _id: `funnel_${candId}`,
    userId: candId,
    stage: "pending_contract",
    regionCheckPassed: true,
    ageConfirmed: true,
    quizAttempts: 1,
    portfolioAttempts: 1,
    trialAttempts: 1,
    sampleAttempts: 1,
    sampleInspectResult: "pass",
    depositStatus: "abolished",
    version: 3,
    updatedAt: now,
  });
  activeOpenid = "oid_w_cand_r18";
  const funnelPage = {
    ...pages.funnel,
    data: { ...structuredClone(pages.funnel.data), funnelStage: "pending_contract" },
    setData(p: any) { Object.assign(this.data, p); },
  };
  await funnelPage.onSignContract();
  assert.equal(funnelPage.data.funnelStage, "approved");

  // 4. Weaver workbench displays integer `redeemableSkeins = 1` & yarn page saves 1-skein draft then submits 3 of 6 skeins
  activeOpenid = "oid_w_r18";
  const wb = {
    ...pages.workbench,
    data: structuredClone(pages.workbench.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await wb.refreshDashboard();
  assert.equal(wb.data.redeemableSkeins, 1);

  const yp = {
    ...pages.yarn,
    data: structuredClone(pages.yarn.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await yp.loadYarnState();
  assert.equal(yp.data.redeemableSkeins, 1);
  yp.onAdjustClaimQty({ currentTarget: { dataset: { idx: 0, delta: 1 } } });
  await yp.onSubmitWeeklyClaim(); // < 3 skeins -> saves draft!
  assert.equal(yp.data.colorList[0]?.claimQty, 1);

  // Accrue 5 more skeins (total 6) and submit 3 skeins -> leaves 3 skeins
  for (let k = 2; k <= 6; k++) {
    await accrueSettledPackage(db, {
      packageId: `pkg_r18_skein_${k}`,
      weaverId,
      craftFeeFen: asFen(2800),
      weaverShipShareFen: asFen(300),
      yarnPoolAccrualFen: DEFAULT_SKEIN_REDEEM_UNIT_FEN,
      nowUtcMs: now + k,
    });
  }
  await yp.loadYarnState();
  assert.equal(yp.data.redeemableSkeins, 6);
  yp.onAdjustClaimQty({ currentTarget: { dataset: { idx: 0, delta: 2 } } }); // 1 + 2 = 3 skeins
  assert.equal(yp.data.progressPct, 100);
  assert.equal(yp.data.readyToShip, true);
  await yp.onSubmitWeeklyClaim();
  assert.equal(yp.data.redeemableSkeins, 3);

  // 5. PR-5 new mp-weaver flows: workbench pause switch, address page save + dashboard hydration, tickets page submit + list
  await wb.onPickPauseDays({ currentTarget: { dataset: { days: 3 } } });
  assert.equal(wb.data.acceptingOrders, false);
  await wb.onResumeAccepting();
  assert.equal(wb.data.acceptingOrders, true);

  loadingKey = "address";
  await importMp("../../../mp-weaver/pages/address/index.ts");
  const addrPage = {
    ...pages.address,
    data: structuredClone(pages.address.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await addrPage.onSaveAddress(); // empty -> inline error
  assert.ok(addrPage.data.inlineError.length > 0);
  addrPage.onFieldInput({ currentTarget: { dataset: { field: "contactName" } }, detail: { value: "林阿姨" } });
  addrPage.onFieldInput({ currentTarget: { dataset: { field: "contactPhone" } }, detail: { value: "13618181818" } });
  addrPage.onFieldInput({ currentTarget: { dataset: { field: "detail" } }, detail: { value: "南湖大道 188 号" } });
  await addrPage.onSaveAddress();
  assert.equal(addrPage.data.inlineError, "");
  assert.ok(addrPage.data.addressId.length > 0);
  await wb.refreshDashboard();
  assert.match(wb.data.defaultAddrSummary, /林阿姨/);

  loadingKey = "tickets";
  await importMp("../../../mp-weaver/pages/tickets/index.ts");
  const tktPage = {
    ...pages.tickets,
    data: structuredClone(pages.tickets.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await tktPage.onSubmitTicket(); // empty -> inline error
  assert.ok(tktPage.data.inlineError.length > 0);
  tktPage.onPickType({ currentTarget: { dataset: { val: "pattern_help" } } });
  tktPage.onContentInput({ detail: { value: "第 3 圈针数需要确认" } });
  await tktPage.onSubmitTicket();
  assert.equal(tktPage.data.inlineError, "");
  assert.equal(tktPage.data.tickets.length, 1);
  assert.equal(tktPage.data.tickets[0].content, "第 3 圈针数需要确认");

  // 6. v10 4-tab parity pages: bank-card BIN detection & save -> income dashboard hydration -> work & offer-detail pages
  loadingKey = "bank-card";
  await importMp("../../../mp-weaver/pages/bank-card/index.ts");
  const bankPage = {
    ...pages["bank-card"],
    data: structuredClone(pages["bank-card"].data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await bankPage.onSaveBankCard(); // empty -> inline error
  assert.ok(bankPage.data.inlineError.length > 0);
  bankPage.onFieldInput({ currentTarget: { dataset: { field: "realName" } }, detail: { value: "林阿姨" } });
  bankPage.onFieldInput({ currentTarget: { dataset: { field: "bankCardNo" } }, detail: { value: "6214830012345678" } });
  assert.equal(bankPage.data.bankName, "招商银行");
  await bankPage.onSaveBankCard();
  assert.equal(bankPage.data.inlineError, "");

  loadingKey = "income";
  await importMp("../../../mp-weaver/pages/income/index.ts");
  const incPage = {
    ...pages.income,
    data: structuredClone(pages.income.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await incPage.loadIncome();
  assert.equal(incPage.data.hasBankCard, true);
  assert.equal(incPage.data.bankName, "招商银行");
  assert.equal(incPage.data.payableYuan, "168.00");

  loadingKey = "work";
  await importMp("../../../mp-weaver/pages/work/index.ts");
  const workPage = {
    ...pages.work,
    data: structuredClone(pages.work.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await workPage.loadWork();
  assert.equal(workPage.data.acceptingOrders, true);

  loadingKey = "offer-detail";
  await importMp("../../../mp-weaver/pages/offer-detail/index.ts");
  const offerDetailPage = {
    ...pages["offer-detail"],
    data: structuredClone(pages["offer-detail"].data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  offerDetailPage.onToggleGuarantee();
  assert.equal(offerDetailPage.data.showGuarantee, true);
});

test("Local-dev HTTP transport in mp-weaver and mp-buyer routes via wx.request and simulates wxpay cleanly", async () => {
  const { callWeaverCloud } = await import("../../../mp-weaver/utils/cloud.ts");
  const { callBuyerCloud, requestBuyerPayment } = await import("../../../mp-buyer/utils/cloud.ts");

  const requests: Array<{ url: string; data: any }> = [];
  (globalThis as any).getApp = () => ({
    globalData: {
      localDev: {
        enabled: true,
        apiUrl: "http://127.0.0.1:3880/wxtz-api",
        devOrigin: "http://127.0.0.1:3880",
        openid: "oid_local_test",
      },
    },
  });
  (globalThis as any).wx = {
    showToast() {},
    showModal(opts: any) {
      opts?.success?.({ confirm: true });
    },
    request(opts: any) {
      requests.push({ url: opts.url, data: opts.data });
      opts?.success?.({ data: { ok: true, data: { echoedAction: opts.data.action ?? "wxpay" } } });
    },
  };

  const wRes = await callWeaverCloud("weaver.dashboard", {});
  assert.equal(wRes.echoedAction, "weaver.dashboard");
  assert.equal(requests[0]?.url, "http://127.0.0.1:3880/wxtz-api");
  assert.equal(requests[0]?.data.app, "mp-weaver");
  assert.equal(requests[0]?.data.openid, "oid_local_test");

  const bRes = await callBuyerCloud("buyer.catalog", {});
  assert.equal(bRes.echoedAction, "buyer.catalog");
  assert.equal(requests[1]?.data.app, "mp-buyer");

  let paidCalled = false;
  requestBuyerPayment({
    orderId: "ord_local_test_1",
    onPaid: () => {
      paidCalled = true;
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(paidCalled, true);
  assert.equal(requests[2]?.url, "http://127.0.0.1:3880/__dev/simulate-wxpay");
  assert.equal(requests[2]?.data.orderId, "ord_local_test_1");
});

test("#15, #16 & #17: MiniProgram apps gate localDev by envVersion, reject empty address checkout, and prevent double-tap duplicate orders", async () => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidateTs = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidateTs)) {
          return nextResolve(pathToFileURL(candidateTs).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  // #17: Both app.ts files MUST default localDev.enabled to false and enable ONLY when envVersion === 'develop'
  const apps: Record<string, any> = {};
  let appKey = "";
  let envVersion = "release";
  let cloudInitCount = 0;
  (globalThis as any).App = (opts: any) => {
    apps[appKey] = opts;
  };
  (globalThis as any).wx = {
    getAccountInfoSync: () => ({ miniProgram: { envVersion } }),
    cloud: {
      init() {
        cloudInitCount++;
      },
    },
  };

  appKey = "buyer";
  await import(`../../../mp-buyer/app.ts?t=${Date.now()}`);
  appKey = "weaver";
  await import(`../../../mp-weaver/app.ts?t=${Date.now()}`);

  assert.equal(apps.buyer.globalData.localDev.enabled, false);
  assert.equal(apps.weaver.globalData.localDev.enabled, false);

  // In release mode: localDev stays disabled and wx.cloud.init runs
  apps.buyer.onLaunch({});
  apps.weaver.onLaunch();
  assert.equal(apps.buyer.globalData.localDev.enabled, false);
  assert.equal(apps.weaver.globalData.localDev.enabled, false);
  assert.equal(cloudInitCount, 2);

  // In develop mode: localDev enables
  envVersion = "develop";
  apps.buyer.onLaunch({});
  apps.weaver.onLaunch();
  assert.equal(apps.buyer.globalData.localDev.enabled, true);
  assert.equal(apps.weaver.globalData.localDev.enabled, true);

  // #15 & #16: Empty address without chooseAddress blocks order creation; concurrent double-tap fires only 1 createOrder
  let orderPageDef: any;
  let createOrderCalls = 0;
  let releaseOrderPromise!: () => void;
  (globalThis as any).Page = (opts: any) => {
    orderPageDef = opts;
  };
  (globalThis as any).getApp = () => ({ globalData: {} });
  (globalThis as any).wx = {
    showToast() {},
    requestPayment() {},
    cloud: {
      async callFunction({ data }: any) {
        if (data.action === "auth.login") return { result: { ok: true, data: { user: { _id: "usr_b_dt" } } } };
        if (data.action === "buyer.createOrder") {
          createOrderCalls++;
          await new Promise<void>((resolve) => {
            releaseOrderPromise = resolve;
          });
          return { result: { ok: true, data: { order: { _id: "ord_dt_1" }, prepay: {} } } };
        }
        return { result: { ok: true, data: {} } };
      },
    },
  };
  await import(`../../../mp-buyer/pages/order/index.ts?t=${Date.now()}`);

  // No address & no wx.chooseAddress -> must NOT create order
  const noAddrPage = {
    ...orderPageDef,
    data: { ...structuredClone(orderPageDef.data), productId: "prod_1" },
    setData(p: any) { Object.assign(this.data, p); },
  };
  await noAddrPage.onPayOrder();
  assert.equal(createOrderCalls, 0);

  // With valid saved receiverAddrId, concurrent double-tap fires only 1 createOrder
  const dtPage = {
    ...orderPageDef,
    data: { ...structuredClone(orderPageDef.data), productId: "prod_1", receiverAddrId: "addr_real_1" },
    setData(p: any) { Object.assign(this.data, p); },
  };
  const p1 = dtPage.onPayOrder();
  const p2 = dtPage.onPayOrder();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(createOrderCalls, 1, "Double-tap onPayOrder MUST NOT fire duplicate buyer.createOrder calls");
  releaseOrderPromise();
  await Promise.all([p1, p2]);
  assert.equal(dtPage.data.submitting, false);
});

test("mp-weaver deduplicates subscribe prompts, reuses address/phone/name across pages, and runs v3 onboarding cleanly", async () => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidateTs = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidateTs)) {
          return nextResolve(pathToFileURL(candidateTs).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  const { accumulateWeaverSubscribeQuota, refreshWeaverSubscribeState } = await import(
    "../../../mp-weaver/utils/cloud.ts"
  );

  let subscribePromptCalls = 0;
  let lastSubscribedIds: string[] = [];
  let openSettingCalls = 0;
  const mockStorage: Record<string, any> = {};
  let mockSubSetting: { mainSwitch?: boolean; itemSettings?: Record<string, string> } = {
    mainSwitch: true,
    itemSettings: {},
  };
  const appState: Record<string, any> = {
    subscribeTemplates: {
      dispatchOffer: "TPL_OFFER",
      reviewResult: "TPL_REVIEW",
      yarnDispatched: "TPL_YARN",
    },
  };
  (globalThis as any).getApp = () => ({ globalData: appState });
  (globalThis as any).wx = {
    showToast() {},
    switchTab() {},
    navigateTo() {},
    navigateBack() {},
    setTabBarBadge() {},
    removeTabBarBadge() {},
    setNavigationBarColor() {},
    getStorageSync(key: string) {
      return mockStorage[key];
    },
    setStorageSync(key: string, val: any) {
      mockStorage[key] = val;
    },
    getSetting(opts: any) {
      opts?.success?.({ subscriptionsSetting: mockSubSetting });
    },
    openSetting(opts: any) {
      openSettingCalls++;
      opts?.complete?.();
    },
    requestSubscribeMessage(opts: any) {
      subscribePromptCalls++;
      lastSubscribedIds = [...(opts?.tmplIds || [])];
      opts?.complete?.();
    },
    cloud: {
      async callFunction({ data }: any) {
        if (data.action === "weaver.dashboard") {
          return {
            result: {
              ok: true,
              data: {
                user: { _id: "usr_w_perm", phone: "13805738821", funnelStage: "pending_contract", acceptingOrders: true },
                funnel: { stage: "pending_contract" },
                account: { payableBalanceFen: 8600 },
                defaultAddress: {
                  _id: "addr_reused_1",
                  contactName: "张桂芬",
                  contactPhone: "13805738821",
                  province: "浙江省",
                  city: "嘉兴市",
                  district: "桐乡市",
                  detail: "乌镇镇植材路 12 幢",
                },
                packages: [],
              },
            },
          };
        }
        if (data.action === "weaver.signContract") {
          return { result: { ok: true, data: { funnelStage: "approved" } } };
        }
        return { result: { ok: true, data: {} } };
      },
    },
  };

  // 1a. Unpersisted templates -> 24h cooldown persists across cold restarts via storage; `{ force: true }` overrides
  await refreshWeaverSubscribeState();
  const firstPrompt = await accumulateWeaverSubscribeQuota();
  delete appState._lastSubscribePromptAt; // simulate app cold restart (memory cleared, storage kept)
  const secondPrompt = await accumulateWeaverSubscribeQuota();
  const forcedPrompt = await accumulateWeaverSubscribeQuota({ force: true });
  assert.equal(firstPrompt, true);
  assert.equal(secondPrompt, false);
  assert.equal(forcedPrompt, true);
  assert.equal(subscribePromptCalls, 2);

  // 1b. Always-accept ("总是保持") -> zero cooldown, silent +1 top-up on every positive tap
  mockSubSetting = {
    mainSwitch: true,
    itemSettings: { TPL_OFFER: "accept", TPL_REVIEW: "accept", TPL_YARN: "accept" },
  };
  await refreshWeaverSubscribeState();
  subscribePromptCalls = 0;
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.equal(subscribePromptCalls, 2);

  // 1c. Mixed (accept + reject) -> filters out rejected ID and silently tops up accepted IDs with zero cooldown
  mockSubSetting = {
    mainSwitch: true,
    itemSettings: { TPL_OFFER: "accept", TPL_REVIEW: "accept", TPL_YARN: "reject" },
  };
  await refreshWeaverSubscribeState();
  subscribePromptCalls = 0;
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.deepEqual(lastSubscribedIds, ["TPL_OFFER", "TPL_REVIEW"]);
  assert.equal(await accumulateWeaverSubscribeQuota(), true);
  assert.equal(subscribePromptCalls, 2);

  // 1d. Always-reject / mainSwitch off -> passive tap skips completely; explicit `{ force: true }` opens settings
  mockSubSetting = { mainSwitch: false, itemSettings: {} };
  await refreshWeaverSubscribeState();
  subscribePromptCalls = 0;
  openSettingCalls = 0;
  assert.equal(await accumulateWeaverSubscribeQuota(), false);
  assert.equal(subscribePromptCalls, 0);
  assert.equal(openSettingCalls, 0);
  assert.equal(await accumulateWeaverSubscribeQuota({ force: true }), false);
  assert.equal(openSettingCalls, 1);

  // Reset subscribe mock for downstream page checks
  mockSubSetting = { mainSwitch: true, itemSettings: {} };
  delete mockStorage["wxtz_weaver_last_sub_prompt_at"];
  await refreshWeaverSubscribeState();

  // 2. Declining an offer in workbench MUST NOT trigger subscribe permission popup
  const loadedPages: Record<string, any> = {};
  let loadName = "";
  (globalThis as any).Page = (opts: any) => {
    loadedPages[loadName] = opts;
  };
  const cacheBust = Date.now();
  loadName = "workbench";
  await import(`../../../mp-weaver/pages/workbench/index.ts?t=${cacheBust}`);
  loadName = "funnel";
  await import(`../../../mp-weaver/pages/funnel/index.ts?t=${cacheBust}`);
  loadName = "bank-card";
  await import(`../../../mp-weaver/pages/bank-card/index.ts?t=${cacheBust}`);

  appState._lastSubscribePromptAt = 0;
  subscribePromptCalls = 0;
  const wbPage = {
    ...loadedPages.workbench,
    data: structuredClone(loadedPages.workbench.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await wbPage.onRespondOffer({ currentTarget: { dataset: { id: "pkg_1", decision: "decline" } } });
  assert.equal(subscribePromptCalls, 0, "Declining an offer must not trigger wx.requestSubscribeMessage");

  // 3. Funnel `pending_contract` auto-skips address step when defaultAddress already exists, and enforces checkbox before signing
  const fnPage = {
    ...loadedPages.funnel,
    data: structuredClone(loadedPages.funnel.data),
    setData(p: any) { Object.assign(this.data, p); },
  };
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
  assert.equal(subscribePromptCalls, 1);

  // 4. Bank-card page auto-prefills holder name from defaultAddress & hydrates pending payout banner
  const bcPage = {
    ...loadedPages["bank-card"],
    data: structuredClone(loadedPages["bank-card"].data),
    setData(p: any) { Object.assign(this.data, p); },
  };
  await bcPage.loadBankContext();
  assert.equal(bcPage.data.realName, "张桂芬");
  assert.equal(bcPage.data.payableFen, 8600);
  assert.equal(bcPage.data.payableYuan, "86.00");
});

test("Full mp-weaver funnel closure: signup -> trial 2 photos -> Kuaidi100 cOrder sample pickup (saves address) -> 1-screen contract -> approved", async () => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidateTs = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidateTs)) {
          return nextResolve(pathToFileURL(candidateTs).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 10, 30, 13, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin_closure", role: "admin", exp: now + 600_000 }, SECRET);

  // Login candidate weaver
  const loginRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_loop_1", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13805738821" },
  );
  const weaverId = (loginRes as any).data.user._id as string;

  let funnelDef: any;
  const mockStorage: Record<string, any> = {};
  (globalThis as any).Page = (opts: any) => {
    funnelDef = opts;
  };
  (globalThis as any).getApp = () => ({ globalData: { subscribeTemplates: { dispatchOffer: "T1" } } });
  (globalThis as any).wx = {
    showToast() {},
    switchTab() {},
    navigateTo() {},
    getStorageSync: (k: string) => mockStorage[k],
    setStorageSync: (k: string, v: any) => { mockStorage[k] = v; },
    requestSubscribeMessage: (o: any) => o?.complete?.(),
    chooseAddress(opts: any) {
      opts?.success?.({
        userName: "张桂芬",
        telNumber: "13805738821",
        provinceName: "浙江省",
        cityName: "嘉兴市",
        countyName: "桐乡市",
        detailInfo: "乌镇镇植材路 12 幢",
      });
    },
    cloud: {
      async callFunction({ data }: any) {
        const result = await dispatchCloudAction(
          { db, ports, app: data.app, openid: "oid_w_loop_1", adminJwtSecret: SECRET, nowUtcMs: now },
          data.action,
          data.payload,
        );
        return { result };
      },
    },
  };

  await import(`../../../mp-weaver/pages/funnel/index.ts?t=${Date.now()}`);
  const fp = {
    ...funnelDef,
    data: structuredClone(funnelDef.data),
    setData(p: any) { Object.assign(this.data, p); },
  };

  // Step 1: submit signup portfolio
  fp.setData({ province: "浙江省", city: "嘉兴市", portfolioPhotoFileIds: ["f1", "f2", "f3"] });
  await fp.onSubmitStep1();
  assert.equal(fp.data.funnelStage, "apply_entry");
  assert.equal(fp.data.portfolioSubmitted, true);

  // Admin passes portfolio -> weaver sees portfolioApproved=true and unlocks trial_make
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.funnelPassPortfolio",
    { userId: weaverId, examSampleCode: "EXAM-MUSHROOM-01" },
  );
  await fp.syncStage();
  assert.equal(fp.data.funnelStage, "apply_entry");
  assert.equal(fp.data.portfolioApproved, true);
  await fp.onUnlockExamSample();
  assert.equal(fp.data.funnelStage, "trial_make");
  assert.equal(fp.data.trialSubmitted, false);

  // Step 2: submit 2 trial photos (front + side)
  fp.setData({ trialFrontPhoto: "trial_front_1", trialSidePhoto: "trial_side_1" });
  await fp.onSubmitTrialPhotos();
  assert.equal(fp.data.trialSubmitted, true);

  // Admin passes trial photos -> sample_inspect
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.funnelPassTrialPhotos",
    { userId: weaverId },
  );
  await fp.syncStage();
  assert.equal(fp.data.funnelStage, "sample_inspect");
  assert.equal(fp.data.sampleShippedAt, 0);

  // Step 3: pick WeChat address + schedule Kuaidi100 cOrder pickup (saves defaultAddress automatically!)
  await fp.onChooseWeChatAddressForSample();
  await fp.onSubmitSamplePickup();
  assert.ok(fp.data.sampleShippedAt > 0);
  assert.equal(fp.data.sampleShippingMode, "auto_pickup");
  assert.equal(fp.data.samplePickupCode, "2241");
  const lastPickup = ports.logs.pickups.at(-1) as any;
  assert.equal(lastPickup?.billingMode, "sender_cod");
  assert.equal(lastPickup?.sender?.detail, "乌镇镇植材路 12 幢");

  // Admin passes physical sample -> pending_contract
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.funnelSampleInspect",
    { userId: weaverId, trackingNo: "ZT100001", passed: true, shippingModeConfirmed: "auto_pickup" },
  );
  await fp.syncStage();
  // Because sample pickup already saved defaultAddress, onboarding lands directly on 1-screen contract!
  assert.equal(fp.data.funnelStage, "pending_contract");
  assert.equal(fp.data.startedWithoutAddress, false);
  assert.equal(fp.data.onboardStep, "contract");
  assert.equal(fp.data.hasSavedAddress, true);

  // Step 4: check agreement & sign contract -> approved
  fp.onToggleContractAgree();
  await fp.onTapSignContract();
  assert.equal(fp.data.funnelStage, "approved");

  // Bonus check: self_dropoff weaver without address gets automatic 2-step address fill in pending_contract
  const loginSelf = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_self_1", adminJwtSecret: SECRET, nowUtcMs: now },
    "auth.login",
    { phone: "13805739999" },
  );
  const selfId = (loginSelf as any).data.user._id as string;
  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_self_1", adminJwtSecret: SECRET, nowUtcMs: now },
    "weaver.funnelStep1",
    { province: "浙江省", city: "嘉兴市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["a", "b", "c"] },
  );
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.funnelPassPortfolio",
    { userId: selfId },
  );
  await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_self_1", adminJwtSecret: SECRET, nowUtcMs: now },
    "weaver.unlockExamSample",
    {},
  );
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.funnelPassTrialPhotos",
    { userId: selfId },
  );
  const selfShipRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_self_1", adminJwtSecret: SECRET, nowUtcMs: now },
    "weaver.scheduleSampleShipment",
    { mode: "self_dropoff", trackingNo: "ZT8899001122" },
  );
  assert.equal((selfShipRes as any).ok, true);
  assert.equal((selfShipRes as any).data.funnel.sampleShippingMode, "self_dropoff");
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: now },
    "admin.funnelSampleInspect",
    { userId: selfId, trackingNo: "ZT8899001122", passed: true, shippingModeConfirmed: "self_dropoff" },
  );
  const dashSelf = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_self_1", adminJwtSecret: SECRET, nowUtcMs: now },
    "weaver.dashboard",
    {},
  );
  assert.equal((dashSelf as any).data.funnel.stage, "pending_contract");
  assert.equal((dashSelf as any).data.defaultAddress, null);
});

test("W-03 Reviewer flow in mp-weaver: 5-tap entry, login session save, ~2s dwell & reject-tag guard, and exit modal cleanup", async () => {
  const { registerHooks } = await import("node:module");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith(".") && !path.extname(specifier) && context.parentURL) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const candidateTs = path.resolve(parentDir, `${specifier}.ts`);
        if (fs.existsSync(candidateTs)) {
          return nextResolve(pathToFileURL(candidateTs).href, context);
        }
      }
      return nextResolve(specifier, context);
    },
  });

  const { getReviewerSession, callReviewerCloud } = await import("../../../mp-weaver/utils/cloud.ts");

  const loaded: Record<string, any> = {};
  let loadKey = "";
  const mockStorage: Record<string, any> = {};
  const appState: Record<string, any> = {};
  const navLog: Array<{ fn: string; url: string }> = [];
  const toastLog: string[] = [];
  const cloudCalls: Array<{ action: string; app: string; reviewerToken?: string; payload: any }> = [];
  const httpCalls: Array<{ url: string; data: any }> = [];
  let failNextSwitchTab = false;
  let pendingQueue = [
    {
      _id: "rev_w03_1",
      scene: "shipment_qc",
      targetId: "pkg_w03_1",
      skuCode: "TZ-SASA-01",
      skuName: "天真宝宝·奶油小熊",
      customEmbroideryText: "SY",
      photoSlots: {
        frontOnScaleCard: "cloud://front_1.jpg",
        sidePlumpness: "cloud://side_1.jpg",
      },
      photoFileIds: ["cloud://front_1.jpg", "cloud://side_1.jpg"],
      status: "pending",
      createdAt: 1_764_000_000_000,
      slaDeadlineAt: 1_764_007_200_000,
    },
  ];
  const decisionHistory: any[] = [];

  (globalThis as any).Page = (opts: any) => {
    loaded[loadKey] = opts;
  };
  (globalThis as any).getApp = () => ({ globalData: appState });
  (globalThis as any).wx = {
    getStorageSync: (k: string) => mockStorage[k],
    setStorageSync: (k: string, v: any) => {
      mockStorage[k] = v;
    },
    removeStorageSync: (k: string) => {
      delete mockStorage[k];
    },
    showToast: (opts: any) => {
      if (opts?.title) toastLog.push(String(opts.title));
    },
    navigateTo: (opts: any) => navLog.push({ fn: "navigateTo", url: String(opts?.url || "") }),
    redirectTo: (opts: any) => navLog.push({ fn: "redirectTo", url: String(opts?.url || "") }),
    reLaunch: (opts: any) => navLog.push({ fn: "reLaunch", url: String(opts?.url || "") }),
    switchTab: (opts: any) => {
      if (failNextSwitchTab) {
        opts?.fail?.({ errMsg: "switchTab:fail" });
        return;
      }
      navLog.push({ fn: "switchTab", url: String(opts?.url || "") });
    },
    showModal: (opts: any) => {
      opts?.success?.({ confirm: true, cancel: false });
    },
    previewImage: () => {},
    request: (opts: any) => {
      httpCalls.push({ url: opts.url, data: opts.data });
      opts?.success?.({ data: { ok: true, data: { echoed: opts.data } } });
    },
    cloud: {
      async callFunction({ data }: any) {
        cloudCalls.push({
          action: data.action,
          app: data.app,
          reviewerToken: data.reviewerToken,
          payload: data.payload,
        });
        if (data.action === "reviewer.login") {
          return {
            result: {
              ok: true,
              data: {
                token: "rev_tok_w03_secret",
                expiresAt: Date.now() + 3600_000,
                reviewer: {
                  _id: "rev_acc_01",
                  username: data.payload.username,
                  displayName: "林审核",
                  todayCount: 2,
                  totalCount: 15,
                  exquisiteCount: 5,
                  passCount: 8,
                  rejectCount: 2,
                },
              },
            },
          };
        }
        if (data.action === "reviewer.listPending") {
          return {
            result: {
              ok: true,
              data: {
                reviewer: { _id: "rev_acc_01", username: "rev_01", displayName: "林审核" },
                stats: {
                  pendingCount: pendingQueue.length,
                  todayDone: 2 + decisionHistory.length,
                  totalDone: 15 + decisionHistory.length,
                  exquisiteCount: 5,
                  passCount: 8,
                  rejectCount: 2 + decisionHistory.length,
                },
                pendingReviews: pendingQueue,
              },
            },
          };
        }
        if (data.action === "reviewer.getCard") {
          const hit = pendingQueue.find((r) => r._id === data.payload.reviewId) || null;
          return { result: { ok: true, data: hit } };
        }
        if (data.action === "reviewer.decide") {
          pendingQueue = pendingQueue.filter((r) => r._id !== data.payload.reviewId);
          decisionHistory.unshift({
            _id: "dec_w03_1",
            reviewId: data.payload.reviewId,
            reviewerId: "rev_acc_01",
            reviewerName: "林审核",
            skuCode: "TZ-SASA-01",
            verdict: data.payload.verdict,
            partTags: data.payload.partTags || [],
            dwellMs: data.payload.dwellMs,
            createdAt: 1_764_000_500_000,
          });
          return {
            result: {
              ok: true,
              data: { reviewStatus: "rejected", verdict: data.payload.verdict, decisionId: "dec_w03_1" },
            },
          };
        }
        if (data.action === "reviewer.listHistory") {
          return {
            result: {
              ok: true,
              data: {
                reviewer: { _id: "rev_acc_01", username: "rev_01", displayName: "林审核" },
                stats: {
                  todayDone: 2 + decisionHistory.length,
                  totalDone: 15 + decisionHistory.length,
                  exquisiteCount: 5,
                  passCount: 8,
                  rejectCount: 2 + decisionHistory.length,
                },
                decisions: decisionHistory,
              },
            },
          };
        }
        return { result: { ok: true, data: {} } };
      },
    },
  };

  const t = Date.now();
  loadKey = "about";
  await import(`../../../mp-weaver/pages/about/index.ts?t=${t}`);
  loadKey = "funnel";
  await import(`../../../mp-weaver/pages/funnel/index.ts?t=${t}`);
  loadKey = "reviewer-login";
  await import(`../../../mp-weaver/pages/reviewer-login/index.ts?t=${t}`);
  loadKey = "reviewer";
  await import(`../../../mp-weaver/pages/reviewer/index.ts?t=${t}`);

  // 1. About page 5-tap version footer navigates to /pages/reviewer-login/index
  const aboutPage = {
    ...loaded.about,
    data: structuredClone(loaded.about.data),
    setData(p: any) {
      Object.assign(this.data, p);
    },
  };
  aboutPage.onShow();
  aboutPage.onTapVersionFooter();
  aboutPage.onTapVersionFooter();
  assert.equal(aboutPage.data.tapHint, "");
  aboutPage.onTapVersionFooter();
  assert.match(aboutPage.data.tapHint, /再点 2 次/);
  aboutPage.onTapVersionFooter();
  assert.match(aboutPage.data.tapHint, /再点 1 次/);
  aboutPage.onTapVersionFooter();
  assert.equal(aboutPage.data.tapHint, "");
  assert.deepEqual(navLog.at(-1), { fn: "navigateTo", url: "/pages/reviewer-login/index" });

  // 1b. Funnel welcome footer also supports the same 5-tap entry for non-weaver reviewers
  const funnelPage = {
    ...loaded.funnel,
    data: structuredClone(loaded.funnel.data),
    setData(p: any) {
      Object.assign(this.data, p);
    },
  };
  for (let i = 0; i < 5; i++) funnelPage.onTapVersionFooter();
  assert.deepEqual(navLog.at(-1), { fn: "navigateTo", url: "/pages/reviewer-login/index" });

  // 2. Reviewer login validates empty input, then logs in and saves session
  const loginPage = {
    ...loaded["reviewer-login"],
    data: structuredClone(loaded["reviewer-login"].data),
    setData(p: any) {
      Object.assign(this.data, p);
    },
  };
  await loginPage.onSubmitLogin();
  assert.ok(loginPage.data.inlineError.length > 0);
  assert.equal(cloudCalls.length, 0);

  loginPage.onFieldInput({ currentTarget: { dataset: { field: "username" } }, detail: { value: "rev_01" } });
  loginPage.onFieldInput({ currentTarget: { dataset: { field: "password" } }, detail: { value: "pass1234" } });
  await loginPage.onSubmitLogin();
  assert.equal(loginPage.data.inlineError, "");
  assert.equal(getReviewerSession()?.token, "rev_tok_w03_secret");
  assert.equal(mockStorage["wxtz_reviewer_session"]?.reviewer?.displayName, "林审核");
  assert.deepEqual(navLog.at(-1), { fn: "redirectTo", url: "/pages/reviewer/index" });

  // Verify localDev transport also sends reviewerToken both top-level and inside payload
  appState.localDev = { enabled: true, apiUrl: "http://127.0.0.1:3880/wxtz-api", openid: "oid_rev_test" };
  await callReviewerCloud("reviewer.listPending", {});
  assert.equal(httpCalls[0]?.data.reviewerToken, "rev_tok_w03_secret");
  assert.equal(httpCalls[0]?.data.payload?.reviewerToken, "rev_tok_w03_secret");
  delete appState.localDev;

  // 3. Reviewer workbench: loadPending, openCard, ~2s dwell guard, reject-tag validation, history & exit cleanup
  const revPage = {
    ...loaded.reviewer,
    data: structuredClone(loaded.reviewer.data),
    setData(p: any) {
      Object.assign(this.data, p);
    },
  };
  revPage.onShow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(revPage.data.pendingReviews.length, 1);
  const listCall = cloudCalls.find((c) => c.action === "reviewer.listPending");
  assert.equal(listCall?.app, "mp-weaver");
  assert.equal(listCall?.reviewerToken, "rev_tok_w03_secret");
  assert.equal(listCall?.payload?.reviewerToken, "rev_tok_w03_secret");

  await revPage.onOpenCard({ currentTarget: { dataset: { id: "rev_w03_1" } } });
  assert.equal(revPage.data.activeCard?._id, "rev_w03_1");
  assert.equal(revPage.data.minDwellReady, false);

  // Submitting before 2s is blocked cleanly
  await revPage.onSubmitVerdict({ currentTarget: { dataset: { verdict: "pass" } } });
  assert.equal(cloudCalls.filter((c) => c.action === "reviewer.decide").length, 0);
  assert.ok(toastLog.includes("请先看清正侧两张成品图"));

  // Rejecting with 0 selected part tags is blocked with inline error
  revPage.onOpenRejectPanel();
  await revPage.onConfirmReject();
  assert.match(revPage.data.inlineError, /至少选择 1 个/);
  assert.equal(cloudCalls.filter((c) => c.action === "reviewer.decide").length, 0);

  // After >= 2s dwell and picking a defect part tag, reject submits cleanly
  revPage.setData({ cardOpenedAt: Date.now() - 2500, minDwellReady: true });
  revPage.onTogglePartTag({ currentTarget: { dataset: { tag: "瘪塌露棉" } } });
  await revPage.onConfirmReject();
  const decideCall = cloudCalls.find((c) => c.action === "reviewer.decide");
  assert.ok(decideCall);
  assert.equal(decideCall.reviewerToken, "rev_tok_w03_secret");
  assert.equal(decideCall.payload.reviewerToken, "rev_tok_w03_secret");
  assert.equal(decideCall.payload.verdict, "reject");
  assert.deepEqual(decideCall.payload.partTags, ["瘪塌露棉"]);
  assert.ok(decideCall.payload.dwellMs >= 2000);
  assert.equal(revPage.data.pendingReviews.length, 0);
  assert.equal(revPage.data.activeCard, null);

  // Switch to history tab
  revPage.onSwitchTab({ currentTarget: { dataset: { tab: "history" } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(revPage.data.decisions.length, 1);
  assert.equal(revPage.data.decisions[0].verdictText, "需返工");

  // Exit reviewer confirms modal -> clears session & switches tab (and falls back to funnel when switchTab fails)
  revPage.onExitReviewer();
  assert.equal(getReviewerSession(), null);
  assert.equal(mockStorage["wxtz_reviewer_session"], undefined);
  assert.deepEqual(navLog.at(-1), { fn: "switchTab", url: "/pages/income/index" });

  failNextSwitchTab = true;
  revPage.onExitReviewer();
  assert.deepEqual(navLog.at(-1), { fn: "reLaunch", url: "/pages/funnel/index" });

  revPage.onUnload();
});

test("Admin API client handles reviewer CRUD, Bearer auth, non-JSON 502 errors, and hardened console/preview contracts", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = 1_764_000_000_000;
  const adminToken = signAdminJwt({ sub: "usr_admin_hardening", role: "admin", exp: now + 600_000 }, SECRET);
  let lastAuthHeader = "";

  const liveClient = createAdminApiClient({
    endpointUrl: "https://wxtz.example.com/wxtz-api",
    getToken: () => adminToken,
    fetchImpl: (async (_url: any, init: any) => {
      lastAuthHeader = String(init?.headers?.Authorization ?? "");
      const body = JSON.parse(String(init?.body ?? "{}"));
      const result = await dispatchCloudAction(
        { db, ports, adminJwtSecret: SECRET, adminToken: body.adminToken, nowUtcMs: now },
        body.action,
        body.payload ?? {},
      );
      const serialized = JSON.stringify(result);
      return {
        ok: true,
        status: 200,
        async text() {
          return serialized;
        },
        async json() {
          return result;
        },
      } as Response;
    }) as typeof fetch,
  });

  // Reviewer management methods wired in api.ts + Authorization Bearer header sent
  const createdRev = await liveClient.upsertReviewer({
    username: "rev_admin_test",
    displayName: "测试审照员",
    password: "password123",
    status: "active",
  });
  assert.equal(createdRev.username, "rev_admin_test");
  assert.equal("passwordHash" in createdRev, false);
  assert.equal(lastAuthHeader, `Bearer ${adminToken}`);

  const revList = await liveClient.listReviewers();
  assert.equal(revList.length, 1);
  assert.equal(revList[0].username, "rev_admin_test");

  // Non-JSON 502 HTML gateway error surfaces clear [HTTP_502] error instead of raw SyntaxError
  const htmlErrClient = createAdminApiClient({
    endpointUrl: "https://wxtz.example.com/wxtz-api",
    getToken: () => adminToken,
    fetchImpl: (async () =>
      ({
        ok: false,
        status: 502,
        async text() {
          return "<html><body>502 Bad Gateway</body></html>";
        },
      }) as Response) as typeof fetch,
  });
  await assert.rejects(() => htmlErrClient.getOverview(), /\[HTTP_502\].*非 JSON/);

  // Console hardening invariants: escapeHtml, logistics contract alignment, passcode-leak JWT guard, Blob URL cleanup
  const { execFileSync } = await import("node:child_process");
  execFileSync(process.execPath, ["--check", path.join(ROOT, "packages/admin/src/console.js")], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", path.join(ROOT, "packages/admin/src/douyinCsvParse.js")], { stdio: "pipe" });
  const consoleJs = fs.readFileSync(path.join(ROOT, "packages/admin/src/console.js"), "utf8");
  assert.match(consoleJs, /function escapeHtml\(/);
  assert.match(consoleJs, /res\.pickupScheduledUpdated/);
  assert.match(consoleJs, /res\.shippedUpdated/);
  assert.match(consoleJs, /res\.signedUpdated/);
  assert.match(consoleJs, /res\.notFoundIds/);
  assert.match(consoleJs, /looksLikeJwt/);
  assert.match(consoleJs, /URL\.revokeObjectURL/);
  assert.match(consoleJs, /AbortController/);
  assert.doesNotMatch(consoleJs, /document\.querySelector\(`input\[data-/);

  // Preview server hardening: ETag/304, traversal containment, and 413 body limit + split UTF-8 safety
  const { EventEmitter } = await import("node:events");
  const { handleHtmlPreviewRequest, collectLanIps } = await import("../../../../scripts/preview-html.mjs");
  const lan = collectLanIps();
  assert.ok(Array.isArray(lan.wifi) && Array.isArray(lan.vpn));

  const runPreviewReq = (method: string, reqUrl: string, headers: Record<string, string> = {}, chunks: Buffer[] = []) =>
    new Promise<{ status: number; headers: Record<string, string>; body: string }>((resolve) => {
      const req = new EventEmitter() as any;
      req.method = method;
      req.url = reqUrl;
      req.headers = headers;
      req.resume = () => {};
      const outHeaders: Record<string, string> = {};
      let status = 200;
      const bodyParts: Buffer[] = [];
      const res = new EventEmitter() as any;
      res.headersSent = false;
      res.writeHead = (code: number, hdrs: Record<string, string> = {}) => {
        status = code;
        res.headersSent = true;
        for (const [k, v] of Object.entries(hdrs)) outHeaders[k.toLowerCase()] = String(v);
      };
      res.write = (chunk: any) => {
        bodyParts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      };
      res.end = (chunk?: any) => {
        if (chunk !== undefined) bodyParts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        resolve({ status, headers: outHeaders, body: Buffer.concat(bodyParts).toString("utf8") });
      };
      const handled = handleHtmlPreviewRequest(req, res, { repoRoot: ROOT, port: 3890, indexPaths: ["/", "/preview"] });
      if (!handled) {
        resolve({ status: 404, headers: {}, body: "" });
        return;
      }
      if (method === "POST") {
        queueMicrotask(() => {
          for (const c of chunks) req.emit("data", c);
          req.emit("end");
        });
      }
    });

  // Path traversal blocked
  const trav = await runPreviewReq("GET", "/design/../../package.json");
  assert.equal(trav.status, 404);
  const rootLeak = await runPreviewReq("GET", "/design");
  assert.equal(rootLeak.status, 404);

  // Valid preview file returns ETag & Content-Length, and 304 on matching If-None-Match
  const ok1 = await runPreviewReq("HEAD", "/design/weaver-workbench-v10.html");
  assert.equal(ok1.status, 200);
  assert.ok(ok1.headers.etag?.startsWith('W/"'));
  assert.ok(Number(ok1.headers["content-length"]) > 0);
  const ok304 = await runPreviewReq("GET", "/design/weaver-workbench-v10.html", { "if-none-match": ok1.headers.etag! });
  assert.equal(ok304.status, 304);

  // Oversized POST to /api/issues-notes rejected cleanly with 413
  const big = await runPreviewReq("POST", "/api/issues-notes", {}, [Buffer.alloc(70_000, 0x41)]);
  assert.equal(big.status, 413);
});

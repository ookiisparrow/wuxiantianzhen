import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import test from "node:test";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import {
  evaluateJsonAddressDeleteLocks,
  mergeDoudianOrderResponses,
  parseDoudianOrderSearchListJson,
  parseDoudianShippingBillJson,
} from "../jsonParsers.ts";
import { runWorkstationSelfCheck } from "../selfCheck.ts";
import { runProductCloneWriter } from "../writers/productCloneWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import { generateStockUpdateXlsx } from "../xlsxFallback.ts";
import { makeDraftSpec, makeMockCloud, makeTransport, withTempDir, withTestBrowserLock } from "./_helpers.ts";

// ---------------------------------------------------------------------------
// RC1-a: csvHotFolder fail-closed without cloud client
// ---------------------------------------------------------------------------
void test("RC1-a: 无 cloud 客户端时订单/售后及物流/运费账单均不得归档或写入已处理哈希", async () => {
  await withTempDir("wxtz-slice1-rc1a-", async (dir) => {
    const orderFile = path.join(dir, "orders_no_cloud.csv");
    const refundFile = path.join(dir, "aftersales_no_cloud.csv");
    const logisticsFile = path.join(dir, "logistics_no_cloud.csv");
    const billFile = path.join(dir, "shipping_bills_no_cloud.csv");

    fs.writeFileSync(
      orderFile,
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6948000000000001001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\r\n",
      "utf8",
    );
    fs.writeFileSync(
      refundFile,
      "\uFEFF子订单编号,售后状态,售后原因\r\n6948000000000001002,待商家同意退款,不想要了\r\n",
      "utf8",
    );
    fs.writeFileSync(
      logisticsFile,
      "\uFEFF子订单编号,运单号,快递公司,揽收时间\r\n6948000000000001001,YD990000000001,韵达快递,2026-12-14 10:00:00\r\n",
      "utf8",
    );
    fs.writeFileSync(
      billFile,
      "\uFEFF运单号,结算金额(元),结算时间\r\nYD990000000001,3.50,2026-12-14 10:00:00\r\n",
      "utf8",
    );

    const res = await scanAndIngestCsvHotFolder({
      hotFolderDir: dir,
      cloud: undefined,
      archiveProcessed: true,
    });

    assert.ok(res.errors.length >= 3, `应报错拒绝入库订单/售后、物流与运费账单，实际: ${JSON.stringify(res.errors)}`);
    assert.ok(res.errors.some((e) => e.includes("缺少云端客户端")));
    assert.ok(res.errors.some((e) => e.includes("logistics_no_cloud.csv") && e.includes("缺少云端客户端")));
    assert.ok(res.errors.some((e) => e.includes("shipping_bills_no_cloud.csv") && e.includes("缺少云端客户端")));

    assert.equal(fs.existsSync(orderFile), true, "订单表不得被移入 processed/");
    assert.equal(fs.existsSync(refundFile), true, "售后表不得被移入 processed/");
    assert.equal(fs.existsSync(logisticsFile), true, "物流表不得被移入 processed/");
    assert.equal(fs.existsSync(billFile), true, "运费账单表不得被移入 processed/");
    assert.equal(fs.existsSync(path.join(dir, "processed")), false, "不应创建 processed/ 目录");
    assert.equal(Object.keys(res.nextProcessedHashes).length, 0, "不得记录任何已处理哈希");
    assert.equal(res.ingestedFiles.length, 0, "不得记录任何已入库文件");
  });
});

// ---------------------------------------------------------------------------
// RC1-c + RC4 manualOnly: selfCheck fail-closed & manualOnly browser skip
// ---------------------------------------------------------------------------
void test("RC1-c: 待发队列与总览均拉取失败时 L3/L4 核对必须报 fail；未 mock 返回空对象时仍保持 pass", async () => {
  const failingCloud = makeMockCloud({
    "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
    "admin.listDoudianDispatchQueue": () => {
      throw new Error("CLOUD_TIMEOUT: dispatch queue unavailable");
    },
    "admin.overview": () => {
      throw new Error("CLOUD_TIMEOUT: overview unavailable");
    },
  });

  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud: failingCloud });
  egoDriver.probeSessionAndAddressBook = async () => ({
    pageUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
    finalUrl: "https://fxg.jinritemai.com/ffa/mshop/address-list",
    authRedirected: false,
    captchaDetected: false,
    addressBook: { normalAddressCount: 5, addAddressBlockedToday: false, addresses: [] },
  });
  egoDriver.probeOnlinePostDomContract = async () => ({
    ok: true,
    finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
    authRedirected: false,
    captchaDetected: false,
    foundSelectors: ["orderSearchInput"],
    missingSelectors: [],
    visibleRowCount: 0,
  });

  const fullReport = await runWorkstationSelfCheck({
    mode: "full",
    channelDriver: "ego_cdp",
    hasCloudToken: true,
    cloud: failingCloud,
    egoDriver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
  });

  const aliasItem = fullReport.items.find((i) => i.id === "dispatch_weaver_aliases");
  const refundItem = fullReport.items.find((i) => i.id === "dispatch_refund_collision");
  const dryRunItem = fullReport.items.find((i) => i.id === "online_post_dry_run");
  assert.equal(aliasItem?.status, "fail");
  assert.match(aliasItem?.detail ?? "", /CLOUD_TIMEOUT/);
  assert.equal(refundItem?.status, "fail");
  assert.match(refundItem?.detail ?? "", /CLOUD_TIMEOUT/);
  assert.equal(dryRunItem?.status, "fail");
  assert.match(dryRunItem?.detail ?? "", /CLOUD_TIMEOUT/);

  // Unmocked makeMockCloud returns {} without throwing -> must NOT treat as fetch error
  const emptyCloud = makeMockCloud({
    "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
  });
  const okReport = await runWorkstationSelfCheck({
    mode: "light",
    channelDriver: "ego_cdp",
    hasCloudToken: true,
    cloud: emptyCloud,
    egoDriver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
  });
  assert.equal(okReport.items.find((i) => i.id === "dispatch_weaver_aliases")?.status, "pass");
  assert.equal(okReport.items.find((i) => i.id === "dispatch_refund_collision")?.status, "pass");
});

void test("RC4 manualOnly: 处于人工风控熔断暂停态时自检必须跳过所有抖店页面探测", async () => {
  let probeAddrCalled = 0;
  let probeAftersaleCalled = 0;
  let probeDomCalled = 0;

  const cloud = makeMockCloud({
    "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
    "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud });
  egoDriver.probeSessionAndAddressBook = async () => {
    probeAddrCalled++;
    throw new Error("should not call probeSessionAndAddressBook");
  };
  egoDriver.probeActiveAftersalesFast = async () => {
    probeAftersaleCalled++;
    throw new Error("should not call probeActiveAftersalesFast");
  };
  egoDriver.probeOnlinePostDomContract = async () => {
    probeDomCalled++;
    throw new Error("should not call probeOnlinePostDomContract");
  };

  const report = await runWorkstationSelfCheck({
    mode: "full",
    channelDriver: "ego_cdp",
    hasCloudToken: true,
    cloud,
    egoDriver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
    riskPaused: { kind: "captcha", reason: "触发抖店安全滑块，需人工解除", manualOnly: true },
  });

  assert.equal(probeAddrCalled, 0, "不得调用 probeSessionAndAddressBook");
  assert.equal(probeAftersaleCalled, 0, "不得调用 probeActiveAftersalesFast");
  assert.equal(probeDomCalled, 0, "不得调用 probeOnlinePostDomContract");
  const sessionItem = report.items.find((i) => i.id === "doudian_session");
  assert.equal(sessionItem?.status, "fail");
  assert.match(sessionItem?.summary ?? "", /人工风控熔断暂停态/);
  assert.equal(sessionItem?.detail, "触发抖店安全滑块，需人工解除");
  assert.equal(report.items.find((i) => i.id === "address_book_capacity")?.status, "skipped");
  assert.equal(report.items.find((i) => i.id === "dispatch_weaver_aliases")?.status, "skipped");
  assert.equal(report.items.find((i) => i.id === "dispatch_refund_collision")?.status, "skipped");
  assert.equal(report.items.find((i) => i.id === "online_post_dom_contract")?.status, "skipped");
  assert.equal(report.items.find((i) => i.id === "online_post_dry_run")?.status, "skipped");
});

// ---------------------------------------------------------------------------
// RC1-e: productCloneWriter rethrows risk errors instead of XlsxFallback
// ---------------------------------------------------------------------------
void test("RC1-e: 建品遇到 CAPTCHA/AUTH 风控错误（含自愈重试后）必须上抛风控信号，普通读回失败仍走 XlsxFallback", async () => {
  await withTempDir("wxtz-slice1-rc1e-", async (dir) => {
    const locators = loadEffectiveLocators();
    const spec = makeDraftSpec("TZ-SLICE1-01");

    // 1. Initial CAPTCHA_REQUIRED
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => runProductCloneWriter(spec, {
          locators,
          lockToken,
          fallbackOutputDir: dir,
          transport: makeTransport({
            async executeCloneListing() {
              return {
                ok: false,
                mode: "SaveDraft",
                readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
                checkPassed: false,
                checkMessages: [],
                error: "CAPTCHA_REQUIRED: 抖店建品页触发安全验证",
              };
            },
          }),
        })),
      /CAPTCHA_REQUIRED/,
    );

    // 2. Initial raw risk error without CAPTCHA_REQUIRED prefix -> normalized with CAPTCHA_REQUIRED:
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => runProductCloneWriter(spec, {
          locators,
          lockToken,
          fallbackOutputDir: dir,
          transport: makeTransport({
            async executeCloneListing() {
              return {
                ok: false,
                mode: "SaveDraft",
                readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
                checkPassed: false,
                checkMessages: [],
                error: "biz_code_400012 verify_center",
              };
            },
          }),
        })),
      /^Error: CAPTCHA_REQUIRED: biz_code_400012 verify_center$|^CAPTCHA_REQUIRED: biz_code_400012 verify_center$/,
    );

    // 3. Initial raw auth risk error -> normalized with AUTH_EXPIRED:
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => runProductCloneWriter(spec, {
          locators,
          lockToken,
          fallbackOutputDir: dir,
          transport: makeTransport({
            async executeCloneListing() {
              return {
                ok: false,
                mode: "SaveDraft",
                readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
                checkPassed: false,
                checkMessages: [],
                error: "auth_login_page redirected",
              };
            },
          }),
        })),
      /AUTH_EXPIRED: auth_login_page redirected/,
    );

    // 4. Healed retry returns AUTH_EXPIRED -> must throw instead of XlsxFallback
    const healerServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ selector: "#healed-title" }));
    });
    await new Promise<void>((r) => healerServer.listen(0, "127.0.0.1", r));
    const healerPort = (healerServer.address() as net.AddressInfo).port;
    let cloneCalls = 0;
    try {
      await assert.rejects(
        () =>
          withTestBrowserLock((lockToken) => runProductCloneWriter(spec, {
            locators,
            lockToken,
            healerUrl: `http://127.0.0.1:${healerPort}/heal`,
            fallbackOutputDir: dir,
            transport: makeTransport({
              async executeCloneListing(params) {
                if (params.verifySelectorOnly) {
                  return {
                    ok: true,
                    mode: "SaveDraft",
                    readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
                    checkPassed: true,
                    checkMessages: [],
                  };
                }
                cloneCalls++;
                if (cloneCalls === 1) {
                  return {
                    ok: false,
                    mode: "SaveDraft",
                    ariaSnapshot: "textbox 'Title'",
                    readback: { title: "wrong", skuCodes: [], pricesFen: [], stocks: [] },
                    checkPassed: false,
                    checkMessages: [],
                    error: "selector_not_found",
                  };
                }
                return {
                  ok: false,
                  mode: "SaveDraft",
                  readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
                  checkPassed: false,
                  checkMessages: [],
                  error: "登录已失效",
                };
              },
            }),
          })),
        /AUTH_EXPIRED: 登录已失效/,
      );
    } finally {
      await new Promise<void>((r) => healerServer.close(() => r()));
    }

    // 5. Non-risk selector/readback failure still falls back to XlsxFallback
    const fb = await withTestBrowserLock((lockToken) => runProductCloneWriter(spec, {
      locators,
      lockToken,
      fallbackOutputDir: dir,
      transport: makeTransport({
        async executeCloneListing() {
          return {
            ok: false,
            mode: "SaveDraft",
            readback: { title: "mismatch", skuCodes: [], pricesFen: [], stocks: [] },
            checkPassed: false,
            checkMessages: [],
            error: "title_input_not_found",
          };
        },
      }),
    }));
    assert.equal(fb.ok, false);
    assert.equal(fb.mode, "XlsxFallback");
    assert.ok(fb.fallbackXlsxFilePath && fs.existsSync(fb.fallbackXlsxFilePath));
  });
});

// ---------------------------------------------------------------------------
// RC5-b + RC7 static proofs: jsonParsers.ts
// ---------------------------------------------------------------------------
void test("RC5-b: parseDoudianShippingBillJson 严格执行显式单位 Fail-Closed 契约（无单位裸整数拒收，显式 fen/yuan 同值一致）", () => {
  const ordRes = parseDoudianOrderSearchListJson({
    data: {
      list: [
        {
          shop_order_id: "6948000000000050001",
          order_status: 2,
          pay_amount: "1200",
          receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
          product_item: [{ item_order_id: "6948000000000050001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: "1200" }],
        },
      ],
    },
  });

  const billRes = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "b_bare_int_str", logisticsNo: "YD_BARE_STR", settlementAmount: "1200" },
        { id: "b_bare_int_num", logisticsNo: "YD_BARE_NUM", settlementAmount: 1200 },
        { id: "b_fen_str", logisticsNo: "YD1", settlementAmount: "1200", amountUnit: "fen" },
        { id: "b_fen_num", logisticsNo: "YD1N", settlementAmount: 1200, amountUnit: "fen" },
        { id: "b_neg_fen_str", logisticsNo: "YD2", settlementAmount: "-300", amountUnit: "fen" },
        { id: "b_dec_str", logisticsNo: "YD3", settlementAmount: "3.39" },
        { id: "b_neg_dec_str", logisticsNo: "YD4", settlementAmount: "-1.20" },
        { id: "b_explicit_unit_yuan_str", logisticsNo: "YD5", settlementAmount: "1200", amountUnit: "yuan" },
        { id: "b_explicit_unit_yuan_num", logisticsNo: "YD6", settlementAmount: 1200, amountUnit: "yuan" },
        { id: "b_explicit_yuan_field", logisticsNo: "YD7", settlementAmount: "300", settlementAmountYuan: "3" },
      ],
    },
  });

  assert.equal(ordRes.rows[0]?.paidFen, 1200);
  assert.equal(billRes.errors.length, 2, "无单位裸整数（数字与字符串）均须 Fail-Closed 进 errors");
  assert.ok(billRes.errors.some((e) => e.includes("YD_BARE_STR")));
  assert.ok(billRes.errors.some((e) => e.includes("YD_BARE_NUM")));
  const byTrack = new Map(billRes.bills.map((b) => [b.trackingNo, b.totalCostFen]));
  assert.equal(byTrack.has("YD_BARE_STR"), false);
  assert.equal(byTrack.has("YD_BARE_NUM"), false);
  assert.equal(byTrack.get("YD1"), 1200, "显式 amountUnit='fen' 字符串按分解析");
  assert.equal(byTrack.get("YD1N"), 1200, "显式 amountUnit='fen' 数字按分解析");
  assert.equal(byTrack.get("YD2"), -300, "显式 amountUnit='fen' 负整数按分解析");
  assert.equal(byTrack.get("YD3"), 339, "显式小数元字符串按元解析");
  assert.equal(byTrack.get("YD4"), -120, "负小数元字符串按元解析");
  assert.equal(byTrack.get("YD5"), 120000, "显式 amountUnit='yuan' 字符串按元解析");
  assert.equal(byTrack.get("YD6"), 120000, "显式 amountUnit='yuan' 数字按元解析");
  assert.equal(byTrack.get("YD7"), 300, "显式 settlementAmountYuan 优先按元解析");
});

void test("RC7 static proof: mergeDoudianOrderResponses 后抓响应覆盖旧副本", () => {
  const merged = mergeDoudianOrderResponses([
    {
      body: {
        data: {
          total: 1,
          list: [
            {
              shop_order_id: "6948000000000060001",
              order_status: 2,
              pay_amount: 5800,
              buyer_words: "旧备注",
              receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
              product_item: [{ item_order_id: "6948000000000060001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
            },
          ],
        },
      },
    },
    {
      body: {
        data: {
          total: 1,
          list: [
            {
              shop_order_id: "6948000000000060001",
              order_status: 2,
              pay_amount: 6800,
              buyer_words: "最新改址备注",
              receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "江苏省", city: "苏州市" } },
              product_item: [{ item_order_id: "6948000000000060001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 6800 }],
            },
          ],
        },
      },
    },
  ]);

  assert.equal(merged.rows.length, 1);
  assert.equal(merged.rows[0]?.paidFen, 6800);
  assert.equal(merged.rows[0]?.province, "江苏省");
  assert.equal(merged.rows[0]?.city, "苏州市");
  assert.equal(merged.rows[0]?.buyerNote, "最新改址备注");
});

void test("RC7 static proof: evaluateJsonAddressDeleteLocks 地址簿分页采集不完整时锁 3 Fail-Closed 禁删", () => {
  const res = evaluateJsonAddressDeleteLocks({
    targetWeaverNo: "ZJ26108",
    inFlightPackageCount: 0,
    book: {
      addAddressBlockedToday: false,
      normalAddressCount: 50,
      addresses: [
        {
          id: "addr_108",
          userName: "D1-ZJ26108-林姨",
          weaverNo: "ZJ26108",
          mobile: "13800138000",
          province: "浙江省",
          city: "杭州市",
          district: "西湖区",
          detail: "文三路 1 号",
          isDefaultReturn: false,
          isSendDefault: false,
          afterSaleNote: "",
          canDeleteByPlatform: true,
        },
      ],
    },
  });

  assert.equal(res.safeToDelete, false);
  const lock3 = res.locks.find((l) => l.lockNo === 3);
  assert.equal(lock3?.passed, false);
  assert.match(lock3?.detail ?? "", /地址簿分页采集不完整（已抓 1 \/ 总计 50 条），无法确认无重复地址，禁止删除/);
});

// ---------------------------------------------------------------------------
// RC5-c: xlsxFallback aligns with stockDrawerWriter on allowAutoIncrease
// ---------------------------------------------------------------------------
void test("RC5-c: generateStockUpdateXlsx 与 stockDrawerWriter 对未设置 allowAutoIncrease 的补库决策一致", async () => {
  const targets = [
    { skuCode: "TZ-INC-BIG", productId: "prod_1", currentShelfStock: 2, targetStock: 10 }, // delta 8 >= 3 -> update
    { skuCode: "TZ-INC-TINY", productId: "prod_2", currentShelfStock: 8, targetStock: 10 }, // delta 2 < 3 -> skip
    { skuCode: "TZ-INC-ZERO", productId: "prod_3", currentShelfStock: 0, targetStock: 1 }, // current === 0 -> update
    { skuCode: "TZ-DEC", productId: "prod_4", currentShelfStock: 10, targetStock: 6 }, // decrease -> update
    { skuCode: "TZ-NO-INC", productId: "prod_5", currentShelfStock: 2, targetStock: 10, allowAutoIncrease: false }, // disabled -> skip
    { skuCode: "TZ-NO-INC-UNK", productId: "prod_6", targetStock: 10, allowAutoIncrease: false }, // unknown + disabled -> skip
  ];

  const drawerRes = await withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(targets, {
    transport: makeTransport(),
    locators: loadEffectiveLocators(),
    lockToken,
    currentProducts: [
      { productId: "prod_1", title: "1", skuCode: "TZ-INC-BIG", marketPriceFen: 5800, discountPriceFen: 5800, stockNum: 2, presellType: 0, deliveryDelayDay: 0, checkStatus: 3, status: 0 },
      { productId: "prod_2", title: "2", skuCode: "TZ-INC-TINY", marketPriceFen: 5800, discountPriceFen: 5800, stockNum: 8, presellType: 0, deliveryDelayDay: 0, checkStatus: 3, status: 0 },
      { productId: "prod_3", title: "3", skuCode: "TZ-INC-ZERO", marketPriceFen: 5800, discountPriceFen: 5800, stockNum: 0, presellType: 0, deliveryDelayDay: 0, checkStatus: 3, status: 0 },
      { productId: "prod_4", title: "4", skuCode: "TZ-DEC", marketPriceFen: 5800, discountPriceFen: 5800, stockNum: 10, presellType: 0, deliveryDelayDay: 0, checkStatus: 3, status: 0 },
      { productId: "prod_5", title: "5", skuCode: "TZ-NO-INC", marketPriceFen: 5800, discountPriceFen: 5800, stockNum: 2, presellType: 0, deliveryDelayDay: 0, checkStatus: 3, status: 0 },
      { productId: "prod_6", title: "6", skuCode: "TZ-NO-INC-UNK", marketPriceFen: 5800, discountPriceFen: 5800, stockNum: 2, presellType: 0, deliveryDelayDay: 0, checkStatus: 3, status: 0 },
    ],
    interSkuDelayMs: 0,
  }));

  const xlsxRes = generateStockUpdateXlsx(targets);
  assert.equal(drawerRes.updated, 3);
  assert.equal(xlsxRes.rowCount, 3);
});

// ---------------------------------------------------------------------------
// RC7-a: exportCenterDriver never falls back to list[0] across all 4 report kinds
// ---------------------------------------------------------------------------
function makeFakeExportWindow(
  handler: (url: string) => { status?: number; contentType?: string; body?: unknown; bytes?: Uint8Array },
) {
  const calledUrls: string[] = [];
  const fakeWindow = {
    __vc_is_render__: false,
    setInterval,
    clearInterval,
    setTimeout: (fn: () => void) => setTimeout(fn, 1),
    clearTimeout,
    fetch: async (url: string) => {
      calledUrls.push(String(url));
      const spec = handler(String(url));
      const status = spec.status ?? 200;
      if (spec.bytes) {
        const buf = spec.bytes;
        return {
          status,
          redirected: false,
          url,
          headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? (spec.contentType ?? "application/octet-stream") : null) },
          text: async () => "",
          json: async () => ({}),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
        };
      }
      const jsonText = JSON.stringify(spec.body ?? {});
      return {
        status,
        redirected: false,
        url,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? (spec.contentType ?? "application/json") : null) },
        text: async () => jsonText,
        json: async () => spec.body ?? {},
        arrayBuffer: async () => new TextEncoder().encode(jsonText).buffer,
      };
    },
  };

  const run = async (snippet: string) => {
    const runner = new Function(
      "window",
      "document",
      "location",
      "localStorage",
      "setTimeout",
      "AbortController",
      "btoa",
      "TextDecoder",
      `return ${snippet};`,
    ) as (...args: unknown[]) => Promise<{ ok: boolean; status: string; taskId?: string; fileName?: string; reason?: string }>;
    return runner(
      fakeWindow,
      { querySelectorAll: () => [], body: { innerText: "" } },
      { href: "https://fxg.jinritemai.com/ffa/settlement_center/merchant-shipping", origin: "https://fxg.jinritemai.com" },
      { getItem: () => null },
      (fn: () => void) => setTimeout(fn, 1),
      AbortController,
      (s: string) => Buffer.from(s, "binary").toString("base64"),
      TextDecoder,
    );
  };
  return { calledUrls, run };
}

void test("RC7-a: exportCenterDriver 四类导出未命中目标 taskId 或未返回 taskId 时均不得回退下载历史 list[0]", async () => {
  const fakeZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
  const baseParams = { startSec: 1_760_000_000, endSec: 1_760_100_000, saveDir: "/tmp", maxPollTries: 1, pollDelayMs: 0 };

  // 1. shipping_bills: missing target taskId -> must NOT download list[0]
  {
    const { calledUrls, run } = makeFakeExportWindow((url) => {
      if (url.includes("ExportSettlementList")) return { body: { code: 0, data: { taskId: "new_bill_999" } } };
      if (url.includes("ListExportSettlementTask")) {
        return {
          body: {
            code: 0,
            data: { list: [{ taskId: "old_bill_111", status: 60, downloadUrl: "https://fxg.jinritemai.com/old_bills.xlsx", fileName: "old_bills.xlsx" }] },
          },
        };
      }
      return { bytes: fakeZip };
    });
    const res = await run(buildExportTriggerScriptSnippet({ ...baseParams, reportKind: "shipping_bills" }));
    assert.equal(res.status, "queued");
    assert.equal(calledUrls.some((u) => u.includes("old_bills.xlsx")), false);
  }

  // 2. shipping_bills: ExportSettlementList returns no taskId -> fail immediately
  {
    const { calledUrls, run } = makeFakeExportWindow((url) => {
      if (url.includes("ExportSettlementList")) return { body: { code: 0, data: {} } };
      return { body: { code: 0, data: { list: [] } } };
    });
    const res = await run(buildExportTriggerScriptSnippet({ ...baseParams, reportKind: "shipping_bills" }));
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.match(res.reason ?? "", /运费账单导出未返回 taskId/);
    assert.equal(calledUrls.some((u) => u.includes("ListExportSettlementTask")), false);
  }

  // 3. orders: queryDownloadStatus only has unrelated task_id -> must NOT download
  {
    const { calledUrls, run } = makeFakeExportWindow((url) => {
      if (url.includes("checkIsAllowExport")) return { body: { code: 0, data: { is_allow: true } } };
      if (url.includes("/order/torder/export")) return { body: { code: 0, data: { task_id: "new_ord_999" } } };
      if (url.includes("queryDownloadStatus")) return { body: { code: 0, data: [{ task_id: "old_ord_111", status: 2 }] } };
      return { bytes: fakeZip };
    });
    const res = await run(buildExportTriggerScriptSnippet({ ...baseParams, reportKind: "orders" }));
    assert.equal(res.status, "queued");
    assert.equal(calledUrls.some((u) => u.includes("downloadfile")), false);
  }

  // 4. aftersales: POST returns no task_id -> fail immediately without polling history
  {
    const { calledUrls, run } = makeFakeExportWindow((url) => {
      if (url.includes("aftersale/export/config")) return { body: { code: 0, data: { export_version: 2, default_selected_fields: ["order_id"] } } };
      if (url.includes("aftersale/export")) return { body: { code: 0, data: {} } };
      return { body: { code: 0, data: { task_list: [] } } };
    });
    const res = await run(buildExportTriggerScriptSnippet({ ...baseParams, reportKind: "aftersales" }));
    assert.equal(res.ok, false);
    assert.equal(res.status, "failed");
    assert.match(res.reason ?? "", /售后导出未返回 task_id/);
    assert.equal(calledUrls.some((u) => u.includes("aftersale/export/history")), false);
  }

  // 5. aftersales: history only has unrelated task_id -> must NOT download list[0]
  {
    const { calledUrls, run } = makeFakeExportWindow((url) => {
      if (url.includes("aftersale/export/config")) return { body: { code: 0, data: { export_version: 2, default_selected_fields: ["order_id"] } } };
      if (url.includes("aftersale/export/history")) {
        return { body: { code: 0, data: { task_list: [{ task_id: "old_af_111", status: 2, resource_url: "https://fxg.jinritemai.com/old_af.xlsx" }] } } };
      }
      if (url.includes("aftersale/export")) return { body: { code: 0, data: { task_id: "new_af_999" } } };
      return { bytes: fakeZip };
    });
    const res = await run(buildExportTriggerScriptSnippet({ ...baseParams, reportKind: "aftersales" }));
    assert.equal(res.status, "queued");
    assert.equal(calledUrls.some((u) => u.includes("old_af.xlsx")), false);
  }

  // 6. parcels: queryExceptionExportStatus only has unrelated task_id -> must NOT download arr[0]
  {
    const { calledUrls, run } = makeFakeExportWindow((url) => {
      if (url.includes("exportPackageList")) return { body: { code: 0, data: { taskId: "new_pkg_999" } } };
      if (url.includes("queryExceptionExportStatus")) return { body: { code: 0, data: [{ task_id: "old_pkg_111", status: "SUCCESS" }] } };
      return { bytes: fakeZip };
    });
    const res = await run(buildExportTriggerScriptSnippet({ ...baseParams, reportKind: "parcels" }));
    assert.equal(res.status, "queued");
    assert.equal(calledUrls.some((u) => u.includes("downloadPackageException")), false);
  }
});

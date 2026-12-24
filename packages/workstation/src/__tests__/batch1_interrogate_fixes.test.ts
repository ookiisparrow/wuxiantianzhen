import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { COLLECTIONS, WorkstationFaultError, ZERO_FEN, asOrderId, asPackageId, asUserId, classifyWorkstationFault, toOutboundDoudianOrderId, type PackageItemSnapshot, asSkuCode } from "@wxtz/shared";
import { InMemoryDb, batchLookupDoudianOrderFulfillmentCards, externalOrderIndexId } from "@wxtz/cloud";
import { attemptAriaSelectorHeal } from "../ariaHealer.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, createHttpDoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { classifyDoudianApiRisk } from "../ego/riskGuard.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { isManualOnlyRiskPause } from "../engine/livenessGuard.ts";
import { DOUDIAN_CAPTCHA_ERR_RE, NON_DOM_VERIFY_CHALLENGE_RE, formatDoudianRiskError } from "../rules/doudianRiskRules.ts";
import { runWorkstationSelfCheck } from "../selfCheck.ts";
import {
  createFakeEgoBin,
  makeCapture,
  makeGoodSnap,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withTestBrowserLock,
} from "./_helpers.ts";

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

function makeVmEgoBin(dir: string, origin: string, initialPath = "/ffa/morder/logistics/online-post"): string {
  return createFakeEgoBin(
    dir,
    "fake-ego-interrogate-vm.mjs",
    `
import vm from "node:vm";
let src = "";
for await (const chunk of process.stdin) src += chunk.toString("utf8");
const origin = ${JSON.stringify(origin)};
let curUrl = origin + ${JSON.stringify(initialPath)};
const win = {
  location: { get href() { return curUrl; }, set href(v) { curUrl = String(v); }, origin, protocol: "http:" },
  setInterval, clearInterval,
  setTimeout: (fn, _ms, ...a) => setTimeout(fn, 0, ...a),
  clearTimeout,
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  fetch: (u, init = {}) => {
    const { credentials: _c, ...rest } = init ?? {};
    return fetch(new URL(String(u), origin), rest);
  },
};
const page = {
  label: "p1",
  url: async () => curUrl,
  goto: async (u) => { curUrl = String(u); },
  cdp: async () => ({}),
  events: async () => [],
  evaluate: async (fn, arg) => {
    const ctx = vm.createContext({
      window: win,
      document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } },
      location: win.location,
      localStorage: { getItem: () => null, setItem() {} },
      HTMLElement: class {},
      getComputedStyle: win.getComputedStyle,
      Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob,
      setTimeout: win.setTimeout, clearTimeout, setInterval, clearInterval,
      __arg: arg,
    });
    return await vm.runInContext("(" + fn.toString() + ")(__arg)", ctx);
  },
};
const task = { pages: async () => [page], tabs: async () => [{ page }], adopt: async (p) => p, finish: async () => {} };
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
await new AsyncFunction("listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", src)(async () => [], async () => task, async () => task, async () => task);
`,
  );
}

test("[014fa68-Fix1] OpenAPI driver populates highRiskMakingRefundCards so engine alert carries real card details without redundant child lookup", async () => {
  const oaChild = "6948500000000000022";
  const oaParent = "6948500000000000021";
  const lookupCalls: string[][] = [];
  const cloud = makeMockCloud({
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.batchLookupOrderFulfillmentCards": (p) => {
      const ids = (p.externalOrderIds as string[]) ?? [];
      lookupCalls.push([...ids]);
      const cards: Record<string, unknown> = {};
      for (const id of ids) {
        cards[id] = id === oaParent
          ? {
              found: true,
              externalOrderId: oaParent,
              matchedExternalOrderId: oaParent,
              matchedBy: "direct",
              packageId: "pkg_oa_p1",
              packageStatus: "making",
              weaverNo: "ZJ26101",
              skuSummary: "小熊挂件 ×1",
              isMakingOrPast: true,
            }
          : { found: false, externalOrderId: id };
      }
      return { cards };
    },
  });
  const oaDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "shop_1" },
    cloud,
    transport: {
      async call<T>(m: string): Promise<T> {
        if (m === "afterSale.List") {
          return {
            items: [{
              order_info: { shop_order_id: oaParent, sku_order_id: oaChild },
              after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" },
            }],
            total: 1,
          } as T;
        }
        return { shop_order_list: [], total: 0 } as T;
      },
    },
  });
  const adapter = new SalesChannelAdapter({
    activeDriver: "doudian_openapi",
    egoDriver: new DoudianEgoCdpDriver({ transport: makeTransport(), cloud }),
    openApiDriver: oaDriver,
  });
  await withEngine({ cloud, adapter, initialConfig: { channelDriver: "doudian_openapi" } }, async ({ engine }) => {
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    const pull = engine.getSnapshot().lastOrderPull;
    const alert = engine.getSnapshot().exceptions.find((e) => e.kind === "making_refund_alert");
    assert.deepEqual(pull?.highRiskMakingRefunds, [oaChild]);
    assert.equal(pull?.highRiskMakingRefundCards?.[oaChild]?.packageId, "pkg_oa_p1");
    assert.equal(lookupCalls.length, 1, "engine must reuse prefetched highRiskMakingRefundCards instead of re-querying missing child ID");
    assert.ok(alert, "engine must emit making_refund_alert");
    assert.doesNotMatch(alert!.detail, /后台暂未查到此订单号/, "alert detail must reflect real making card, not not-found fallback");
    assert.match(alert!.detail, /严防手滑误同意|已开工/);
    assert.match(alert!.evidenceCopy ?? "", /ZJ26101/);
    assert.match(alert!.evidenceCopy ?? "", /小熊挂件/);
  });
});

test("[014fa68-Fix2] Real InMemoryDb parent card fallback rejects unimported sibling C2 while preserving legacy parent & synthetic-slot alerts", async () => {
  const db = new InMemoryDb();
  const now = Date.now();
  const mkSnap = (skuCode: string, skuName: string): PackageItemSnapshot => ({
    skuCode: asSkuCode(skuCode), skuName, qty: 1, standardMin: 90, yarnBomSnapshot: [],
    materialCostFen: ZERO_FEN, craftFeeFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN,
    weaverShipShareFen: ZERO_FEN, saleType: "made_to_order",
  });
  const w1Id = asUserId("usr_w1");
  await db.put(COLLECTIONS.USERS, {
    _id: w1Id, phone: "13800000101", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved",
    weaverNo: "ZJ26101", acceptingOrders: true, acceptsTrial: true, restDays: [], dailyCapacityMin: 240,
    speedFactor: 1, stockQuota: {}, creditScore: 100, consecutiveTimeouts: 0, createdAt: now, updatedAt: now,
  });

  // Scenario A: Real child C1 is making under parent P1; unimported real sibling C2 is refunded -> MUST NOT false-alert
  const parent1 = "6948500000000000100";
  const makingC1 = "6948500000000000101";
  const unimportedC2 = "6948500000000000102";
  const ordC1 = asOrderId("ord_c1"), pkgC1 = asPackageId("pkg_c1_making");
  await db.insert(COLLECTIONS.ORDERS, { _id: ordC1, channel: "douyin_online", externalOrderId: makingC1, skuCode: asSkuCode("TZ-MOMO-01"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now - 7200_000, updatedAt: now });
  assert.equal((await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: pkgC1,
    channel: "douyin_online",
    poolTarget: "live",
    status: "making",
    assignedWeaverId: w1Id,
    orderIds: [ordC1],
    externalOrderIds: [makingC1],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [mkSnap("TZ-MOMO-01", "毛毛挂件")],
    totalMin: 90,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: now - 7200_000,
    acceptedAt: now - 3600_000,
    version: 1,
    updatedAt: now,
  })).inserted, true);
  await db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", makingC1),
    orderId: ordC1,
    packageId: pkgC1,
    parentExternalOrderId: parent1,
    createdAt: now - 7200_000,
  });

  // Scenario B: Legacy single-ID order stored directly under parent P2; refund arrives as (child, P2) -> MUST alert
  const legacyParent2 = "6948500000000000200";
  const legacyChild2 = "6948500000000000201";
  const ordP2 = asOrderId("ord_p2"), pkgP2 = asPackageId("pkg_legacy_p2");
  await db.insert(COLLECTIONS.ORDERS, { _id: ordP2, channel: "douyin_online", externalOrderId: legacyParent2, skuCode: asSkuCode("TZ-MOMO-02"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now - 7200_000, updatedAt: now });
  assert.equal((await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: pkgP2,
    channel: "douyin_online",
    poolTarget: "live",
    status: "making",
    assignedWeaverId: w1Id,
    orderIds: [ordP2],
    externalOrderIds: [legacyParent2],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [mkSnap("TZ-MOMO-02", "云朵挂件")],
    totalMin: 90,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: now - 7200_000,
    acceptedAt: now - 3600_000,
    version: 1,
    updatedAt: now,
  })).inserted, true);
  await db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", legacyParent2),
    orderId: ordP2,
    packageId: pkgP2,
    createdAt: now - 7200_000,
  });

  // Scenario C: Synthetic slot P3_1 is making under parent P3; refund arrives as real child (child3, P3) -> MUST alert
  const synthParent3 = "6948500000000000300";
  const synthSlot3 = `${synthParent3}_1`;
  const realChild3 = "6948500000000000301";
  const ordP3 = asOrderId("ord_p3"), pkgP3 = asPackageId("pkg_synth_p3");
  await db.insert(COLLECTIONS.ORDERS, { _id: ordP3, channel: "douyin_online", externalOrderId: synthSlot3, skuCode: asSkuCode("TZ-MOMO-03"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now - 7200_000, updatedAt: now });
  assert.equal((await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: pkgP3,
    channel: "douyin_online",
    poolTarget: "live",
    status: "making",
    assignedWeaverId: w1Id,
    orderIds: [ordP3],
    externalOrderIds: [synthSlot3],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [mkSnap("TZ-MOMO-03", "星星挂件")],
    totalMin: 90,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: now - 7200_000,
    acceptedAt: now - 3600_000,
    version: 1,
    updatedAt: now,
  })).inserted, true);
  await db.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", synthSlot3),
    orderId: ordP3,
    packageId: pkgP3,
    parentExternalOrderId: synthParent3,
    createdAt: now - 7200_000,
  });

  const realCloud = makeMockCloud({
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.batchLookupOrderFulfillmentCards": async (p) =>
      await batchLookupDoudianOrderFulfillmentCards(db, { externalOrderIds: (p.externalOrderIds as string[]) ?? [] }),
  });

  const aftersalePayload = [
    { order_info: { shop_order_id: parent1, sku_order_id: unimportedC2 }, after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" } },
    { order_info: { shop_order_id: legacyParent2, sku_order_id: legacyChild2 }, after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" } },
    { order_info: { shop_order_id: synthParent3, sku_order_id: realChild3 }, after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" } },
  ];

  // 2a. OpenAPI pull
  const oaDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "shop_1" },
    cloud: realCloud,
    transport: {
      async call<T>(m: string): Promise<T> {
        if (m === "afterSale.List") return { items: aftersalePayload, total: aftersalePayload.length } as T;
        return { shop_order_list: [], total: 0 } as T;
      },
    },
  });
  const oaRes = await oaDriver.pullOrdersAndAftersales();
  assert.deepEqual(
    oaRes.highRiskMakingRefunds,
    [legacyChild2, realChild3],
    "OpenAPI pull must exclude unimported sibling C2 while keeping legacy parent and synthetic-slot matches",
  );
  assert.equal(oaRes.highRiskMakingRefundCards?.[legacyChild2]?.packageId, "pkg_legacy_p2");
  assert.equal(oaRes.highRiskMakingRefundCards?.[realChild3]?.packageId, "pkg_synth_p3");

  // 2b. Ego CDP pull
  const egoDriver = new DoudianEgoCdpDriver({
    cloud: realCloud,
    transport: makeTransport({
      capturePassiveJson: async (p) =>
        p.pageUrl.includes("aftersale")
          ? makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { total: aftersalePayload.length, items: aftersalePayload } } }])
          : makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, total: 0, data: [] } }]),
    }),
  });
  const egoRes = await egoDriver.pullOrdersAndAftersales({ forceFull: true });
  assert.deepEqual(
    egoRes.highRiskMakingRefunds,
    [legacyChild2, realChild3],
    "Ego CDP pull must exclude unimported sibling C2 while keeping legacy parent and synthetic-slot matches",
  );

  // 2c. CSV Hot Folder + Engine E2E alert
  await withTempDir("wxtz-fix2-csv-", async (hotDir) => {
    fs.writeFileSync(
      path.join(hotDir, "aftersales_siblings.csv"),
      [
        "\uFEFF子订单编号,主订单编号,售后状态,售后原因",
        `${unimportedC2},${parent1},待商家处理,拍错`,
        `${legacyChild2},${legacyParent2},待商家处理,拍错`,
        `${realChild3},${synthParent3},待商家处理,拍错`,
      ].join("\r\n") + "\r\n",
      "utf8",
    );
    await withEngine({ cloud: realCloud, initialConfig: { csvHotFolderDir: hotDir } }, async ({ engine }) => {
      await engine.scanCsvHotFolder();
      const alerts = engine.getSnapshot().exceptions.filter((e) => e.kind === "making_refund_alert");
      assert.deepEqual(
        alerts.map((a) => a.externalOrderId).sort(),
        [legacyChild2, realChild3].sort(),
        "CSV hot-folder engine alerts must exclude unimported sibling C2 and keep legitimate matches",
      );
      for (const a of alerts) {
        assert.doesNotMatch(a.detail, /后台暂未查到此订单号/);
      }
    });
  });
});

test("[014fa68-Fix3] egoCdpDriver stops immediately via unified risk rules on directStock biz_code_400012, cancel login-expired, and dispatch/reship backfill rate-limit", async () => {
  // 3a. directStock update returns biz_code_400012 / 人机验证 -> must throw CAPTCHA_REQUIRED on 1st SKU
  let directStockCalls = 0;
  const stockDriver = new DoudianEgoCdpDriver({
    previewPacingMs: 0,
    transport: makeTransport({
      capturePassiveJson: async () =>
        makeCapture("https://fxg.jinritemai.com/ffa/g/list", [{
          url: "https://fxg.jinritemai.com/product/tproduct/list",
          status: 200,
          body: {
            code: 0,
            data: [
              { product_id: "p1", name: "款1", spec_prices: [{ id: "s1", code: "SKU-1", stock_num: 10, sku_type: 0 }] },
              { product_id: "p2", name: "款2", spec_prices: [{ id: "s2", code: "SKU-2", stock_num: 10, sku_type: 0 }] },
            ],
          },
        }]),
      fetchProductSkuPreview: async (pid) => ({
        ok: true,
        productId: pid,
        authRedirected: false,
        captchaDetected: false,
        body: {
          code: 0,
          data: {
            product_id: pid,
            req_token: "tok",
            sku_lock_infos: {},
            spec_prices: [{ id: pid === "p1" ? "s1" : "s2", code: pid === "p1" ? "SKU-1" : "SKU-2", stock_num: 10, sku_type: 0, lock_stock_num: 0, step_stock_num: 1, spec_detail_ids: [1] }],
          },
        },
      }),
      executeDirectStockUpdate: async ({ skuCode }) => {
        directStockCalls++;
        return { ok: false, skuCode, error: "触发人机验证，请完成验证 (biz_code_400012)" };
      },
    }),
  });
  await assert.rejects(
    () => stockDriver.syncProductSafeStocks([{ skuCode: "SKU-1", targetStock: 2 }, { skuCode: "SKU-2", targetStock: 2 }]),
    /CAPTCHA_REQUIRED/,
  );
  assert.equal(directStockCalls, 1, "directStock must abort after 1st SKU on biz_code_400012");

  // 3b. cancelOnlinePostPickup returns Chinese 登录已过期 without AUTH_EXPIRED prefix -> must throw AUTH_EXPIRED on 1st task
  let cancelCalls = 0;
  const cancelDriver = new DoudianEgoCdpDriver({
    cloud: makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [
          { packageId: "p1", externalOrderIds: ["6948200000000000001"], weaverId: "u1", weaverNo: "ZJ26101", doudianAddressAlias: "D1-ZJ26101-A", trackingNo: "YD1", failedCarrierCode: "yunda", excludedCarriers: ["yunda"], blockedCarriers: [], cancelOnly: true },
          { packageId: "p2", externalOrderIds: ["6948200000000000002"], weaverId: "u2", weaverNo: "ZJ26102", doudianAddressAlias: "D1-ZJ26102-B", trackingNo: "YD2", failedCarrierCode: "yunda", excludedCarriers: ["yunda"], blockedCarriers: [], cancelOnly: true },
        ],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    }),
    transport: makeTransport({
      queryAftersalesByOrderIds: async () =>
        makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [{
          url: "https://fxg.jinritemai.com/after_sale/pc/list",
          status: 200,
          body: { code: 0, data: { items: [], total: 0 } },
        }]),
      cancelOnlinePostPickup: async () => {
        cancelCalls++;
        return { outcome: "cancel_failed", detail: "直连取消寄件失败：登录已过期，请重新扫码登录" };
      },
    }),
  });
  await assert.rejects(() => cancelDriver.executeAutoReshipTasks(), /AUTH_EXPIRED/);
  assert.equal(cancelCalls, 1, "cancel loop must abort after 1st task when detail indicates 登录已过期");

  // 3c. reship waybill backfill throws WorkstationFaultError(DOUDIAN_RATE_LIMITED, "http_429") -> must rethrow on 1st attempt
  await withTempDir("wxtz-fix3-reship-backfill-", async (tmpDir) => {
    let reshipParcelCalls = 0;
    const reshipBackfillDriver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: path.join(tmpDir, "reship-wal.json"),
      cloud: makeMockCloud({
        "admin.getCopilotStateSnapshot": () => ({
          autoReshipTasks: [{
            packageId: "pkg_v4",
            externalOrderIds: ["6948200000000000001"],
            parentExternalOrderIds: ["6948200000000000001"],
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            doudianAddressAlias: "D1-ZJ26101-林姨",
            trackingNo: "YD_OLD",
            failedCarrierCode: "yunda",
            excludedCarriers: ["yunda"],
            blockedCarriers: [],
          }],
        }),
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      }),
      waybillRetryDelaysMs: [0, 0, 0],
      transport: makeTransport({
        queryAftersalesByOrderIds: async () =>
          makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [{
            url: "https://fxg.jinritemai.com/after_sale/pc/list",
            status: 200,
            body: { code: 0, data: { items: [], total: 0 } },
          }]),
        cancelOnlinePostPickup: async () => ({ outcome: "cancelled", trackingNo: "YD_OLD", detail: "cancelled" }),
        executeOnlinePostGroup: async ({ input }) => ({
          ok: true,
          firstSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
          secondSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
          submitted: !input.dryRunReset,
          resetDone: Boolean(input.dryRunReset),
          capturedTrackingNos: [],
          steps: [],
        }),
        capturePassiveJson: async () => {
          reshipParcelCalls++;
          throw new WorkstationFaultError("DOUDIAN_RATE_LIMITED", "http_429");
        },
      }),
    });
    await assert.rejects(() => reshipBackfillDriver.executeAutoReshipTasks(), (err: unknown) => classifyWorkstationFault(err).code === "DOUDIAN_RATE_LIMITED");
    assert.equal(reshipParcelCalls, 1, "reship backfill must stop on 1st rate-limit error instead of retrying 3 times");

    // 3d. dispatch wave waybill backfill throws WorkstationFaultError(DOUDIAN_RATE_LIMITED, "http_429") -> must rethrow on 1st attempt
    let dispatchParcelCalls = 0;
    const dispatchBackfillDriver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json"),
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [{
            weaverId: "usr_w1",
            weaverNo: "ZJ26101",
            doudianShopId: "shop_1",
            doudianAddressAlias: "D1-ZJ26101-林姨",
            doudianAddrSyncState: "synced",
            packageCount: 1,
            pickupScheduledCount: 0,
            unscheduledPackageCount: 1,
            riskLevel: "single",
            commaOrderIds: "6948200000000000099",
            unscheduledCommaOrderIds: "6948200000000000099",
            packages: [{
              packageId: "pkg_d1",
              externalOrderIds: ["6948200000000000099"],
              parentExternalOrderIds: ["6948200000000000099"],
              skuSummary: "小熊 ×1",
              buyerCity: "杭州",
            }],
          }],
        }),
      }),
      waybillRetryDelaysMs: [0, 0, 0],
      transport: makeTransport({
        queryAftersalesByOrderIds: async () =>
          makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [{
            url: "https://fxg.jinritemai.com/after_sale/pc/list",
            status: 200,
            body: { code: 0, data: { items: [], total: 0 } },
          }]),
        executeOnlinePostGroup: async ({ input }) => ({
          ok: true,
          firstSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递"),
          secondSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递"),
          submitted: true,
          capturedTrackingNos: [],
          steps: [],
        }),
        capturePassiveJson: async () => {
          dispatchParcelCalls++;
          throw new WorkstationFaultError("DOUDIAN_RATE_LIMITED", "http_429");
        },
      }),
    });
    await assert.rejects(
      () => dispatchBackfillDriver.executeDispatchWave({ mode: "full_auto" }),
      (err: unknown) => classifyWorkstationFault(err).code === "DOUDIAN_RATE_LIMITED",
    );
    assert.equal(dispatchParcelCalls, 1, "dispatch wave backfill must stop on 1st rate-limit error instead of retrying 3 times");
  });
});

test("[014fa68-Fix4] Track A & Track B keep paginating multi-child parent orders when total=0 and server caps pageSize <= searchIds.length", async () => {
  const P1 = "6948600000000000001";
  const c1 = "6948600000000000011";
  const c2 = "6948600000000000012";
  const P2 = "6948600000000000002";
  const c3 = "6948600000000000021";
  const mkRow = (shop_order_id: string, item_order_id: string) => ({
    shop_order_id,
    order_status: 2,
    receiver_info: { post_receiver: "张*", post_addr: { province: "浙江省", city: "杭州市" } },
    product_item: [{ item_order_id, aftersale_status: 0 }],
  });

  for (const preferDirectRpc of [false, true]) {
    await withTempDir(`wxtz-fix4-${preferDirectRpc ? "tracka" : "trackb"}-`, async (dir) => {
      const pagesSeen: number[] = [];
      await withHttpOrigin(async (_req, res, url) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (url.pathname === "/api/order/searchlist") {
          const page = Number(url.searchParams.get("page") ?? "0");
          pagesSeen.push(page);
          if (page === 0) { res.end(JSON.stringify({ code: 0, data: [mkRow(P1, c1), mkRow(P1, c2)] })); return; }
          if (page === 1) { res.end(JSON.stringify({ code: 0, data: [mkRow(P2, c3)] })); return; }
          res.end(JSON.stringify({ code: 0, data: [] }));
          return;
        }
        if (url.pathname === "/api/order/getPackageConfig") {
          res.end(JSON.stringify({ code: 0, data: { package_config: { config_value: JSON.stringify({ auto_combine: false }) } } }));
          return;
        }
        if (url.pathname === "/shopuser/tshopuser/getAfterSaleList") {
          res.end(JSON.stringify({
            code: 0,
            data: { total: 1, address_list: [{ address_id: "a1", user_name: "D1-ZJ26108-林姨", mobile: "13800138000", province_name: "浙江省", city_name: "杭州市", detail: "测试路1号" }] },
          }));
          return;
        }
        res.end(JSON.stringify({ code: 0, data: {} }));
      }, async (origin) => {
        const transport = createEgoCliTransport({ egoBinPath: makeVmEgoBin(dir, origin), doudianOrigin: origin, persistentSession: false });
        const r = await withTestBrowserLock((lockToken) =>
          transport.executeOnlinePostGroup({
            input: {
              weaverId: "usr_w1",
              weaverNo: "ZJ26108",
              doudianAddressAlias: "D1-ZJ26108-林姨",
              targetOrderIds: [c1, c2, c3].map((id) => toOutboundDoudianOrderId(id)),
              parentOrderIdByTarget: { [c1]: P1, [c2]: P1, [c3]: P2 },
              primaryCarrier: "韵达快递",
              fallbackCarrier: "中通快递",
              maxFreightFen: 600,
              knownRefundedOrderIds: [],
              mode: "full_auto",
              preferDirectRpc,
            },
            locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
            lockToken,
          }),
        );
        const label = preferDirectRpc ? "Track A" : "Track B";
        assert.ok(pagesSeen.includes(1), `${label} must fetch page 1 when total=0 and page 0 has multi-child rows leaving P2/c3 unseen (seen=${pagesSeen.join(",")})`);
        if (preferDirectRpc) {
          assert.deepEqual(r.firstSnapshot.selectedOrderIds.sort(), [c1, c2, c3].sort(), "Track A must select all 3 targets across pages 0 and 1");
        } else {
          assert.deepEqual(r.firstSnapshot.rowRefundedOrderIds, [], "Track B must not flag page-1 target c3 as missing/refunded");
          assert.equal(r.firstSnapshot.blockingAlerts.some((a) => a.includes("缺失目标单") || a.includes("分页不完整")), false);
        }
      });
    });
  }
});

test("[014fa68-Fix5] Compound decision_* tokens align with classifyDoudianApiRisk and verifycenter triggers manual-only pause", () => {
  for (const decision of ["BLOCKED", "FORBIDDEN", "VERIFY_SLIDE", "RISK_BLOCK"]) {
    const risk = classifyDoudianApiRisk({ status: 200, body: { code: 0, data: { decision } } });
    assert.equal(risk.kind, "captcha");
    const reason = risk.reason ?? "";
    assert.equal(DOUDIAN_CAPTCHA_ERR_RE.test(reason), true, `DOUDIAN_CAPTCHA_ERR_RE must match ${reason}`);
    assert.match(formatDoudianRiskError(reason) ?? "", /^CAPTCHA_REQUIRED:/, `formatDoudianRiskError must format ${reason}`);
    assert.equal(classifyWorkstationFault(new Error(reason)).code, "DOUDIAN_RISK_CHALLENGE", `faultClassifier must classify ${reason} as DOUDIAN_RISK_CHALLENGE`);
  }
  assert.equal(DOUDIAN_CAPTCHA_ERR_RE.test("decision_ALLOW"), false, "benign decision_ALLOW must not match captcha regex");
  assert.equal(classifyWorkstationFault(new Error("decision_PASS")).code, "TRANSIENT_OR_UNKNOWN");

  assert.equal(NON_DOM_VERIFY_CHALLENGE_RE.test("verifycenter redirected"), true, "NON_DOM_VERIFY_CHALLENGE_RE must match verifycenter without underscore");
  assert.equal(
    isManualOnlyRiskPause({ kind: "captcha", reason: "verifycenter redirected", triggerSource: "capturePassiveJson:orderList" }),
    true,
    "verifycenter redirect must be treated as manual-only risk pause",
  );
});

test("[014fa68-Fix6] ariaHealer rejects non-zero body.st and faultClassifier enforces biz_code_\\b and OpenAPI status_code/sub_code/st", async () => {
  const heal = await attemptAriaSelectorHeal({
    healerUrl: "http://127.0.0.1:9999/heal",
    section: "onlinePost",
    fieldKey: "orderIdInput",
    failedSelector: "#old",
    ariaSnapshot: "textbox order_id",
    verifyCandidate: async () => true,
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 0, st: 50001, selector: "#bogus" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  assert.equal(heal.healed, false, "ariaHealer must reject non-zero body.st even when code===0");
  assert.match(heal.reason, /50001/);

  assert.equal(
    classifyWorkstationFault(new Error("参数非法 · biz_code_40100")).code,
    "TRANSIENT_OR_UNKNOWN",
    "biz_code_40100 must not match biz_code_401 as DOUDIAN_AUTH_EXPIRED",
  );
  assert.equal(classifyWorkstationFault(new Error("biz_code_401")).code, "DOUDIAN_AUTH_EXPIRED");

  for (const [field, code, expectedFault] of [
    ["status_code", 10005, "DOUDIAN_AUTH_EXPIRED"],
    ["sub_code", 10008, "DOUDIAN_AUTH_EXPIRED"],
    ["st", 80200, "DOUDIAN_AUTH_EXPIRED"],
    ["status_code", 400012, "DOUDIAN_RISK_CHALLENGE"],
    ["sub_code", 400013, "DOUDIAN_RATE_LIMITED"],
  ] as const) {
    const tr = createHttpDoudianOpenApiTransport(
      { appKey: "k", appSecret: "s", accessToken: "t" },
      async () =>
        new Response(JSON.stringify({ code: 10000, [field]: code, msg: "gateway error" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await assert.rejects(
      () => tr.call("order.searchList", {}),
      (err: unknown) => classifyWorkstationFault(err).code === expectedFault,
      `OpenAPI ${field}=${code} must classify as ${expectedFault}`,
    );
  }
});

test("[014fa68-Fix7] selfCheck catches Case 3a/3b without Case 3d false positives, and reship blocks synthetic P_1 refund lacking shop_order_id", async () => {
  const parentId = "6948700000000000001";
  const childId = "6948700000000000002";
  const synthParent = "6948700000000000010";
  const synthChild = `${synthParent}_1`;
  const realChildOfSynth = "6948700000000000011";
  const healthyParent = "6948700000000000020";
  const healthyChild = "6948700000000000021";
  const refundedSibling = "6948700000000000022";

  const egoDriver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      capturePassiveJson: async (p) =>
        p.pageUrl.includes("address-list")
          ? makeCapture(p.pageUrl, [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", status: 200, body: { code: 0, data: { address_list: [], normal_address_count: 0 } } }])
          : makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [{
              url: "https://fxg.jinritemai.com/after_sale/pc/list",
              status: 200,
              body: {
                code: 0,
                data: {
                  total: 3,
                  items: [
                    { order_info: { shop_order_id: parentId, sku_order_id: childId }, after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" } },
                    { order_info: { shop_order_id: synthParent, sku_order_id: realChildOfSynth }, after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" } },
                    { order_info: { shop_order_id: healthyParent, sku_order_id: refundedSibling }, after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" } },
                  ],
                },
              },
            }]),
    }),
  });
  const report = await runWorkstationSelfCheck({
    mode: "light",
    channelDriver: "ego_cdp",
    hasCloudToken: true,
    egoDriver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
    cloud: makeMockCloud({
      "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
      "admin.listDoudianDispatchQueue": () => ({
        groups: [{
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "D1-ZJ26101-林姨",
          commaOrderIds: `${parentId},${synthChild},${healthyChild}`,
          unscheduledCommaOrderIds: `${parentId},${synthChild},${healthyChild}`,
          packages: [
            { packageId: "p1", externalOrderIds: [parentId], parentExternalOrderIds: [parentId], skuSummary: "S1", buyerCity: "杭州" },
            { packageId: "p2", externalOrderIds: [synthChild], parentExternalOrderIds: [synthParent], skuSummary: "S2", buyerCity: "杭州" },
            { packageId: "p3", externalOrderIds: [healthyChild], parentExternalOrderIds: [healthyParent], skuSummary: "S3", buyerCity: "杭州" },
          ],
        }],
      }),
    }),
  });
  const collision = report.items.find((i) => i.id === "dispatch_refund_collision");
  assert.equal(collision?.status, "fail", "selfCheck must fail on Case 3a (parentId) & Case 3b (synthChild)");
  assert.ok(collision?.detail?.includes(parentId), `Case 3a parentId must appear in collision detail: ${collision?.detail}`);
  assert.ok(collision?.detail?.includes(synthChild), `Case 3b synthChild must appear in collision detail: ${collision?.detail}`);
  assert.ok(!collision?.detail?.includes(healthyChild), `Case 3d healthy real sibling must NOT be flagged: ${collision?.detail}`);

  // 7b. Reship pre-check blocks synthetic child P_1 refund even when Doudian payload omits shop_order_id
  const f5Parent = "6948800000000000050";
  const f5Child = "6948800000000000051";
  let f5CancelCalls = 0;
  const syncedRefunds: Array<{ externalOrderId: string; parentExternalOrderId?: string }> = [];
  const f5Driver = new DoudianEgoCdpDriver({
    waybillRetryDelaysMs: [0],
    cloud: makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [{
          packageId: "pkg_f5",
          externalOrderIds: [f5Child],
          parentExternalOrderIds: [f5Parent],
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "D1-ZJ26101-林姨",
          trackingNo: "YD_OLD_F5",
          failedCarrierCode: "yunda",
          excludedCarriers: ["yunda"],
          blockedCarriers: [],
        }],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.commitDouyinCsv": (p) => {
        for (const r of (p.refundRows as Array<{ externalOrderId: string; parentExternalOrderId?: string }>) ?? []) {
          syncedRefunds.push(r);
        }
        return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
      },
      "admin.recordAutoReship": () => ({ ok: true }),
    }),
    transport: makeTransport({
      queryAftersalesByOrderIds: async () =>
        makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [{
          url: "https://fxg.jinritemai.com/after_sale/pc/list",
          status: 200,
          body: {
            code: 0,
            data: {
              total: 1,
              items: [{
                order_info: { order_id: `${f5Parent}_1` },
                after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" },
              }],
            },
          },
        }]),
      cancelOnlinePostPickup: async () => {
        f5CancelCalls++;
        return { outcome: "cancelled", trackingNo: "YD_OLD_F5", detail: "cancelled" };
      },
      executeOnlinePostGroup: async ({ input }) => ({
        ok: true,
        firstSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
        secondSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
        submitted: !input.dryRunReset,
        resetDone: Boolean(input.dryRunReset),
        capturedTrackingNos: input.dryRunReset ? [] : ["ZT_NEW_F5"],
        steps: [],
      }),
    }),
  });
  const f5Res = await f5Driver.executeAutoReshipTasks();
  assert.equal(f5CancelCalls, 0, "synthetic child P_1 without shop_order_id must block cancel & rebook");
  assert.equal(f5Res.reshipped, 0);
  assert.equal(f5Res.details[0]?.outcome, "cancel_failed");
  assert.equal(syncedRefunds.length, 1);
  assert.equal(syncedRefunds[0]?.externalOrderId, `${f5Parent}_1`);
  assert.equal(syncedRefunds[0]?.parentExternalOrderId, f5Parent);
});

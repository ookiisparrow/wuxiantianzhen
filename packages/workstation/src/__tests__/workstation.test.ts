import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COLLECTIONS,
  DEFAULT_DOUDIAN_GOLDEN_TEMPLATE,
  type DoudianListingDraftSpec,
  type OrderPackageDoc,
  type ShipmentDoc,
} from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, signAdminJwt } from "@wxtz/cloud";
import { parseSpreadsheetBytes } from "../../../admin/src/douyinCsvParse.js";
import { seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import {
  DoudianEgoCdpDriver,
  DoudianOpenApiDriver,
  SalesChannelAdapter,
  attemptAriaSelectorHeal,
  createWorkstationServer,
  evaluateJsonAddressDeleteLocks,
  generateProductImportXlsx,
  generateStockUpdateXlsx,
  loadEffectiveLocators,
  mergeDoudianAddressBookResponses,
  parseDoudianAddressListJson,
  parseDoudianAftersaleListJson,
  parseDoudianOrderSearchListJson,
  parseDoudianParcelCenterJson,
  parseDoudianProductListJson,
  parseDoudianShippingBillJson,
  sanitizeAriaSnapshot,
  signDoudianOpenApiRequest,
  type EgoBrowserTransport,
  type WorkstationCloudClient,
} from "../index.ts";

const SECRET = "wxtz-workstation-test-secret-2026-min32";
const BANK_KEY = "wxtz-workstation-bank-key-2026-min32";

function makeCloudClient(db: InMemoryDb, now: number): WorkstationCloudClient {
  const ports = createMockExternalPorts();
  const adminToken = signAdminJwt({ sub: "usr_admin_ws", role: "admin", exp: now + 3_600_000 }, SECRET);
  return {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      const res = await dispatchCloudAction(
        { db, ports, adminJwtSecret: SECRET, adminToken, bankCryptoSecret: BANK_KEY, nowUtcMs: now },
        action,
        payload,
      );
      if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
      return res.data as T;
    },
  };
}

// ============================================================================
// M1: 6 大抖店原生 JSON 旁路契约解析测试
// ============================================================================
test("M1: All 6 Doudian native JSON passive-mirror parsers handle real shapes and critical invariants", () => {
  // 1. 商品列表 /product/tproduct/list
  const products = parseDoudianProductListJson({
    data: [
      {
        product_id: "3858030749064233873",
        name: "原创手工钩织毛线sasa挂件 [母版勿删]",
        out_product_id: "TZ-SASA-01",
        img: "https://p3.ecombdimg.com/sasa.jpg",
        market_price: 6800,
        discount_price: 5800,
        stock_num: 12,
        presell_type: 1,
        delivery_delay_day: 5,
        first_cid: "100",
        second_cid: "200",
        third_cid: "1000005698",
        check_status: 3,
        status: 0,
      },
    ],
  });
  assert.equal(products.length, 1);
  assert.equal(products[0]!.skuCode, "TZ-SASA-01");
  assert.equal(products[0]!.stockNum, 12);
  assert.equal(products[0]!.leafCid, "1000005698");

  // 2. 订单列表 /api/order/searchlist (merchant_sku_code even when table column collapsed)
  const orders = parseDoudianOrderSearchListJson({
    total: 2,
    data: [
      {
        shop_order_id: "6948123456789012345",
        order_status: 2,
        pay_amount: 5800,
        buyer_words: "绣字母 A.B",
        exp_ship_time: 1764600000,
        receiver_info: {
          post_receiver: "周*",
          post_tel: "138****6611",
          post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } },
        },
        product_item: [
          {
            merchant_sku_code: "TZ-SASA-01",
            combo_num: 1,
            pay_amount: 5800,
            sku_customization_info: [{ text: "直绣 A.B" }],
          },
        ],
      },
      {
        shop_order_id: "6948123456789012999",
        order_status: 4, // cancelled/closed -> skipped
        pay_amount: 5800,
        product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1 }],
      },
    ],
  });
  assert.equal(orders.rows.length, 1);
  assert.equal(orders.rows[0]!.externalOrderId, "6948123456789012345");
  assert.equal(orders.rows[0]!.skuCode, "TZ-SASA-01");
  assert.equal(orders.rows[0]!.paidFen, 5800);
  assert.match(orders.rows[0]!.buyerNote ?? "", /直绣 A\.B/);

  // 3. 售后列表 /after_sale/pc/list (closed skipped, unknown counted for fail-closed)
  const aftersales = parseDoudianAftersaleListJson({
    data: {
      items: [
        { after_sale_info: { after_sale_status_desc: "待商家处理", reason: "拍错了" }, order_info: { shop_order_id: "6948123456789012345" } },
        { after_sale_info: { after_sale_status_desc: "买家已撤销" }, order_info: { shop_order_id: "6948123456789012346" } },
        { after_sale_info: { after_sale_status_desc: "退款成功" }, order_info: { shop_order_id: "6948123456789012347" } },
        { after_sale_info: { after_sale_status_desc: "神秘未知状态XYZ" }, order_info: { shop_order_id: "6948123456789012348" } },
      ],
    },
  });
  assert.equal(aftersales.rows.length, 2);
  assert.equal(aftersales.skippedClosedCount, 1);
  assert.equal(aftersales.unrecognizedStatusCount, 1);

  // 4. 包裹中心 /shopuser/power/getPackageList (collectTime === 0 MUST stay pickup_scheduled, NEVER shipped!)
  const parcels = parseDoudianParcelCenterJson({
    data: {
      list: [
        {
          trackNo: "YD460000111",
          express: "yunda",
          expressName: "韵达快递",
          deliveryTime: 1764200000,
          collectTime: 0, // NOT YET PICKED UP
          packageState: 1,
          exceptionList: [],
          orderList: [{ orderId: "6948123456789012345" }],
        },
        {
          trackNo: "ZT758000222",
          express: "zhongtong",
          expressName: "中通快递",
          deliveryTime: 1764200000,
          collectTime: 1764210000, // REAL PICKUP
          packageState: 2,
          exceptionList: [
            { exceptionName: "揽收超时", statusDesc: "已完结" },
            { exceptionName: "滞留", statusDesc: "待处理", exceptionDesc: "分拨中心滞留超过24小时" },
          ],
          orderList: ["6948123456789012350"],
        },
      ],
    },
  });
  assert.equal(parcels.pickupScheduledOnlyCount, 1);
  assert.equal(parcels.pickedUpCount, 1);
  assert.equal(parcels.logisticsRows[0]!.pickedUpAtMs, undefined);
  assert.equal(parcels.logisticsRows[1]!.pickedUpAtMs, 1764210000 * 1000);
  assert.deepEqual(parcels.anomalyItems[0]!.anomalyTypes, ["滞留"]);

  // 5. 地址库 /shopuser/tshopuser/getAfterSaleList + JSON 3 锁删址
  const book = parseDoudianAddressListJson({
    data: {
      add_address_block: false,
      normal_address_count: 2,
      address_list: [
        { id: "addr_1", user_name: "平台退货仓", mobile: "13800000001", is_default: 1, is_send_default: 0 },
        { id: "addr_2", user_name: "D1-ZJ26108-林织巧", mobile: "13800001111", is_default: 0, is_send_default: 0 },
        { id: "addr_3", user_name: "D1-ZJ26109-默认发", mobile: "13800002222", is_default: 0, is_send_default: 1 },
      ],
    },
  });
  assert.equal(book.normalAddressCount, 2);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: 0, book }).safeToDelete, true);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: 1, book }).safeToDelete, false);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26109", inFlightPackageCount: 0, book }).safeToDelete, false);
  // Custom Chinese alias matches Lock 3 uniquely and is blocked by Lock 2 (is_default === 1)
  const chineseDefaultLock = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "平台退货仓", inFlightPackageCount: 0, book });
  assert.equal(chineseDefaultLock.safeToDelete, false);
  assert.equal(chineseDefaultLock.locks[2]!.passed, true);
  assert.equal(chineseDefaultLock.locks[1]!.passed, false);

  // 6. 运费账单 QuerySettlementList (pre-deducted + next-day weight diff summed)
  const bills = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "b1", logisticsNo: "ZT758000222", feeCategoryId: "PRE", feeName: "首重预扣", settlementAmount: "3.39" },
        { id: "b2", logisticsNo: "ZT758000222", feeCategoryId: "DIFF", feeName: "续重尾差", settlementAmount: "0.80" },
        { id: "b2", logisticsNo: "ZT758000222", feeCategoryId: "DIFF", feeName: "续重尾差", settlementAmount: "0.80" }, // duplicate
      ],
    },
  });
  assert.equal(bills.bills.length, 1);
  assert.equal(bills.bills[0]!.totalCostFen, 419);
  assert.equal(bills.duplicatesSkipped, 1);

  // Live Doudian regressions:
  // (a) address-list sends pageSize=1 preview + shopAddressPreCheck + pageSize=10 full list
  const mergedBook = mergeDoudianAddressBookResponses([
    {
      url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=1",
      body: { data: { normal_address_count: 8, address_list: [{ id: "addr_1", user_name: "默认店仓", is_send_default: 1 }] } },
    },
    {
      url: "https://fxg.jinritemai.com/shopuser/tshopuser/shopAddressPreCheck",
      body: { data: { add_address_block: true, add_address_block_reason: "当日报错达上限" } },
    },
    {
      url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=10",
      body: {
        data: {
          normal_address_count: 8,
          address_list: [
            { id: "addr_1", user_name: "默认店仓", is_send_default: 1 },
            { id: "addr_2", user_name: "D1-ZJ26108-林织巧", is_default: 0, is_send_default: 0 },
          ],
        },
      },
    },
  ]);
  assert.equal(mergedBook.addAddressBlockedToday, true);
  assert.equal(mergedBook.normalAddressCount, 8);
  assert.equal(mergedBook.addresses.length, 2);

  // (b) live QuerySettlementList puts waybill in chargeNo/extendMap.biz_no, fen in settlementAmount, yuan in settlementAmountYuan, and emits Order_Canceled refunds
  const liveBills = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "c1", logisticsNo: "", chargeNo: "79215298084535", feeCategoryId: 601, settlementAmount: -300, settlementAmountYuan: "-3", extendMap: { biz_no: "79215298084535", charge_node: "ONLINE-DELIVER_Order_Canceled" } },
        { id: "p1", logisticsNo: "", chargeNo: "79215298099999", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3", extendMap: { biz_no: "79215298099999" } },
        { id: "p2", logisticsNo: "", chargeNo: "79215298099999", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8", extendMap: { biz_no: "79215298099999" } },
      ],
    },
  });
  assert.equal(liveBills.errors.length, 0);
  assert.equal(liveBills.cancelledRefundRowsSkipped, 1);
  assert.equal(liveBills.bills.length, 1);
  assert.equal(liveBills.bills[0]!.trackingNo, "79215298099999");
  assert.equal(liveBills.bills[0]!.totalCostFen, 380);
});

// ============================================================================
// M2: Tier-3 官方 .xlsx 生成器往返实测（被 admin 零依赖解析器无损读回）
// ============================================================================
test("M2: Zero-dep .xlsx fallback generators produce valid OOXML parsed losslessly by admin spreadsheet parser", async () => {
  const spec: DoudianListingDraftSpec = {
    skuCode: "TZ-MOMO-01",
    templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
    leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    title: "原创手工钩织毛线momo小花挂件包包挂饰",
    mainImagePaths: ["/tmp/1.jpg", "/tmp/2.jpg"],
    detailImagePaths: [],
    shipMode: { kind: "presale", days: 5 },
    skus: [
      { specLabel: "常规款（7天无理由）", skuCode: "TZ-MOMO-01", priceFen: 5800, initialSafeStock: 6 },
      { specLabel: "纯毛线直绣定制（不可退）", skuCode: "TZ-MOMO-01-CUST", priceFen: 6800, initialSafeStock: 6 },
    ],
    publishAction: "save_draft",
  };
  const prodXlsx = generateProductImportXlsx([spec]);
  assert.equal(prodXlsx.rowCount, 2);
  const parsedProd = await parseSpreadsheetBytes(prodXlsx.buffer);
  assert.equal(parsedProd[0]![0], "商品标题");
  assert.equal(parsedProd[1]![4], "TZ-MOMO-01");
  assert.equal(parsedProd[2]![4], "TZ-MOMO-01-CUST");
  assert.equal(parsedProd[2]![5], "68");

  const stockXlsx = generateStockUpdateXlsx([
    { productId: "3858030749064233873", skuCode: "TZ-SASA-01", currentShelfStock: 15, targetStock: 7 },
  ]);
  const parsedStock = await parseSpreadsheetBytes(stockXlsx.buffer);
  assert.equal(parsedStock[0]![3], "改后安全库存");
  assert.equal(parsedStock[1]![1], "TZ-SASA-01");
  assert.equal(parsedStock[1]![3], "7");
});

// ============================================================================
// M3: 5-lock dispatch (live refund block + double-snapshot drift) + stock drawer + ARIA healer + HTTP/WS server
// ============================================================================
test("M3: 5-lock dispatch blocks refunded orders & double-snapshot drift, stock drawer syncs cleanly, and ARIA healer redacts PII & enforces L0", async () => {
  const db = new InMemoryDb();
  const now = 1_764_200_000_000;
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  const cloud = makeCloudClient(db, now);

  // 1) Refunded order in live /after_sale/pc/list MUST block dispatch (Gate 5)
  let driftSecondSnapshot = false;
  let refundReadyOrder = true;
  let dupAddr = false;
  let ambiguousSubmit = false;
  const fakeTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      if (pageUrl.includes("aftersale")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [
            {
              url: "https://fxg.jinritemai.com/after_sale/pc/list",
              status: 200,
              body: {
                data: {
                  items: refundReadyOrder
                    ? [{ after_sale_info: { after_sale_status_desc: "退款中" }, order_info: { shop_order_id: "DY_SEED_READY_01" } }]
                    : [],
                },
              },
            },
          ],
        };
      }
      if (pageUrl.includes("/ffa/g/list")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [
            {
              url: "https://fxg.jinritemai.com/product/tproduct/list",
              status: 200,
              body: {
                data: [
                  { product_id: "3858030749064233873", name: "sasa", out_product_id: "TZ-SASA-01", stock_num: 20 },
                  { product_id: "3858030749064233874", name: "papa", out_product_id: "TZ-PAPA-01", stock_num: 5 },
                ],
              },
            },
          ],
        };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeCloneListing({ spec }) {
      return {
        ok: true,
        mode: "SaveDraft",
        productId: "3858999999999999999",
        readback: {
          title: spec.title,
          skuCodes: spec.skus.map((s) => s.skuCode),
          pricesFen: spec.skus.map((s) => s.priceFen),
          stocks: spec.skus.map((s) => s.initialSafeStock),
        },
        checkPassed: true,
        checkMessages: [],
      };
    },
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) {
      return { ok: true, skuCode, productId, previousStock: 20, readbackStock: targetStock };
    },
    async executeOnlinePostGroup({ input }) {
      const snap1 = {
        selectedOrderIds: input.targetOrderIds,
        matchedAddressOptions: dupAddr
          ? [`${input.doudianAddressAlias} 浙江省嘉兴市`, `${input.doudianAddressAlias} 浙江省嘉兴市(旧)`]
          : [`${input.doudianAddressAlias} 浙江省嘉兴市`],
        duplicateAddressDetected: dupAddr,
        verifiedUniqueAddressCount: dupAddr ? 2 : 1,
        selectedAddressText: `${input.doudianAddressAlias} 浙江省嘉兴市`,
        selectedCarrierText: "韵达快递",
        estimatedFreightFen: 420,
        blockingAlerts: [],
        rowRefundedOrderIds: [],
      };
      const snap2 = driftSecondSnapshot ? { ...snap1, estimatedFreightFen: 980 } : snap1;
      if (ambiguousSubmit) {
        return {
          ok: false,
          firstSnapshot: snap1,
          secondSnapshot: snap2,
          submitted: false,
          ambiguous: true,
          capturedTrackingNos: [],
          error: "点击下单后抖店返回异常提示（结果未确认，请人工核验防重发）：余额不足",
        };
      }
      return {
        ok: true,
        firstSnapshot: snap1,
        secondSnapshot: snap2,
        submitted: !driftSecondSnapshot && !refundReadyOrder && !dupAddr && input.mode === "full_auto",
        awaitingHumanConfirm: !driftSecondSnapshot && !refundReadyOrder && !dupAddr && input.mode === "confirm_once",
        capturedTrackingNos: !driftSecondSnapshot && !refundReadyOrder && !dupAddr && input.mode === "full_auto" ? ["YD999000111"] : [],
      };
    },
    async executeAddressModalPrefill() {
      return { ok: true, readyForSmsInput: true };
    },
  };

  const driver = new DoudianEgoCdpDriver({ transport: fakeTransport, cloud });

  // Blocked by live Gate 5 refund scan
  const blockedRefund = await driver.executeDispatchWave({ mode: "full_auto" });
  assert.equal(blockedRefund.dispatchedWeavers, 0);
  assert.equal(blockedRefund.blockedExceptions, 1);

  // Blocked by Gate 2 duplicate address
  refundReadyOrder = false;
  dupAddr = true;
  const blockedDup = await driver.executeDispatchWave({ mode: "full_auto" });
  assert.equal(blockedDup.dispatchedWeavers, 0);
  assert.equal(blockedDup.blockedExceptions, 1);
  dupAddr = false;

  // Blocked by 500ms double-snapshot drift
  driftSecondSnapshot = true;
  const blockedDrift = await driver.executeDispatchWave({ mode: "full_auto" });
  assert.equal(blockedDrift.dispatchedWeavers, 0);
  assert.equal(blockedDrift.blockedExceptions, 1);
  driftSecondSnapshot = false;

  // Blocked by post-click ambiguous submit alert (Fail-Closed, never retries)
  ambiguousSubmit = true;
  const blockedAmbiguous = await driver.executeDispatchWave({ mode: "full_auto" });
  assert.equal(blockedAmbiguous.dispatchedWeavers, 0);
  assert.equal(blockedAmbiguous.blockedExceptions, 1);
  assert.match(blockedAmbiguous.details?.[0]?.reason ?? "", /余额不足/);
  ambiguousSubmit = false;

  // confirm_once via engine creates awaiting_confirm card and reconcile prunes it
  const { server, wsHub, engine } = createWorkstationServer({ transport: fakeTransport, cloudClient: cloud });
  const confirmRes = await engine.executeDispatchWave({ mode: "confirm_once" });
  assert.ok(confirmRes.awaitingConfirmWeaverId);
  assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "awaiting_confirm"));
  await engine.reconcileParcelsAndBills();
  assert.ok(!engine.getSnapshot().exceptions.some((e) => e.kind === "awaiting_confirm"));

  // Clean full_auto passes all 5 locks + double snapshot and writes pickup_scheduled trackingNo back to cloud
  const okWave = await driver.executeDispatchWave({ mode: "full_auto" });
  assert.equal(okWave.dispatchedWeavers, 1);
  assert.equal(okWave.capturedWaybills, 1);

  // Stock drawer sync: TZ-SASA-01 drops from 20 -> 8 (updated), TZ-PAPA-01 at 5 vs target 6 (delta < 3 -> skippedAligned)
  const stockRes = await driver.syncProductSafeStocks([
    { skuCode: "TZ-SASA-01", targetStock: 8 },
    { skuCode: "TZ-PAPA-01", targetStock: 6 },
  ]);
  assert.equal(stockRes.updated, 1);
  assert.equal(stockRes.skippedAligned, 1);

  // ARIA healer redacts PII and persists verified override
  const redacted = sanitizeAriaSnapshot("手机号 13812345678 订单 6948123456789012345 浙江省杭州市西湖区文三路99号");
  assert.ok(!redacted.includes("13812345678"));
  assert.ok(!redacted.includes("6948123456789012345"));
  const tmpOverride = path.join(os.tmpdir(), `wxtz-locators-override-${Date.now()}.json`);
  try {
    const healed = await attemptAriaSelectorHeal({
      healerUrl: "https://healer.example.com/propose",
      overridePath: tmpOverride,
      section: "productClone",
      fieldKey: "titleInput",
      failedSelector: "#old-title",
      ariaSnapshot: "textbox 标题",
      verifyCandidate: async (sel) => sel === "#pg-title-input-v2",
      fetchImpl: (async () => ({
        ok: true,
        status: 200,
        json: async () => ({ selector: "#pg-title-input-v2" }),
      })) as unknown as typeof fetch,
    });
    assert.equal(healed.healed, true);
    const reloaded = loadEffectiveLocators(tmpOverride);
    assert.equal(reloaded.writers.productClone.titleInput, "#pg-title-input-v2");
  } finally {
    fs.rmSync(tmpOverride, { force: true });
  }

  // Workstation HTTP + WebSocket live server smoke check
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/workstation/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { ok: boolean; service: string };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.service, "wxtz-workstation");

    const xlsxRes = await fetch(`http://127.0.0.1:${port}/api/workstation/xlsx/stock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targets: [{ skuCode: "TZ-SASA-01", targetStock: 5 }] }),
    });
    assert.equal(xlsxRes.status, 200);
    const buf = Buffer.from(await xlsxRes.arrayBuffer());
    assert.equal(buf[0], 0x50); // ZIP magic PK
    assert.equal(buf[1], 0x4b);
  } finally {
    wsHub.closeAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ============================================================================
// M4: Contract parity test — ego_cdp vs doudian_openapi produce identical domain state
// ============================================================================
test("M4: Contract parity — ego_cdp and doudian_openapi yield identical domain orders, packages & shipments", async () => {
  const now = 1_764_200_000_000;
  const dbEgo = new InMemoryDb();
  const dbApi = new InMemoryDb();
  await seedDevBaseline(dbEgo, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  await seedDevBaseline(dbApi, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  const cloudEgo = makeCloudClient(dbEgo, now);
  const cloudApi = makeCloudClient(dbApi, now);

  // Verify deterministic HMAC-SHA256 OpenAPI v2 signing
  const sig1 = signDoudianOpenApiRequest({
    appKey: "app_123",
    appSecret: "sec_456",
    method: "product.addV2",
    paramJson: "{\"a\":1}",
    timestamp: "2026-12-07 22:00:00",
  });
  const sig2 = signDoudianOpenApiRequest({
    appKey: "app_123",
    appSecret: "sec_456",
    method: "product.addV2",
    paramJson: "{\"a\":1}",
    timestamp: "2026-12-07 22:00:00",
  });
  assert.equal(sig1.length, 64);
  assert.equal(sig1, sig2);

  const sharedOrderId = "6948999988887777666";
  const sharedListingSpec: DoudianListingDraftSpec = {
    skuCode: "TZ-SASA-01",
    templateProductId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.templateProductId,
    leafCategoryId: DEFAULT_DOUDIAN_GOLDEN_TEMPLATE.leafCategoryId,
    title: "原创手工钩织毛线sasa挂件包包挂饰",
    mainImagePaths: [],
    detailImagePaths: [],
    shipMode: { kind: "presale", days: 5 },
    skus: [{ skuCode: "TZ-SASA-01", priceFen: 5800, initialSafeStock: 6 }],
    publishAction: "save_draft",
  };

  const egoDriver = new DoudianEgoCdpDriver({
    cloud: cloudEgo,
    transport: {
      async capturePassiveJson({ pageUrl }) {
        if (pageUrl.includes("order/list")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [
              {
                url: "https://fxg.jinritemai.com/api/order/searchlist",
                status: 200,
                body: {
                  data: [
                    {
                      shop_order_id: sharedOrderId,
                      order_status: 2,
                      pay_amount: 5800,
                      receiver_info: { post_receiver: "赵*", post_tel: "139****1122", post_addr: { province: "浙江省", city: "杭州市" } },
                      product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
                    },
                  ],
                },
              },
            ],
          };
        }
        if (pageUrl.includes("aftersale")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [] } } }],
          };
        }
        if (pageUrl.includes("parcelCenter")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [
              {
                url: "https://fxg.jinritemai.com/shopuser/power/getPackageList",
                status: 200,
                body: {
                  data: {
                    list: [
                      {
                        trackNo: "ZT758009999",
                        express: "zhongtong",
                        collectTime: Math.floor((now + 60_000) / 1000),
                        orderList: ["DY_SEED_READY_01"],
                      },
                    ],
                  },
                },
              },
            ],
          };
        }
        if (pageUrl.includes("merchant-shipping")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [
              {
                url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList",
                status: 200,
                body: { data: { list: [{ id: "b1", logisticsNo: "ZT758009999", settlementAmount: "3.50" }] } },
              },
            ],
          };
        }
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
      },
      async executeCloneListing({ spec }) {
        return {
          ok: true,
          mode: "SaveDraft",
          productId: "385800001",
          readback: {
            title: spec.title,
            skuCodes: spec.skus.map((s) => s.skuCode),
            pricesFen: spec.skus.map((s) => s.priceFen),
            stocks: spec.skus.map((s) => s.initialSafeStock),
          },
          checkPassed: true,
          checkMessages: [],
        };
      },
      async executeStockDrawerUpdate({ skuCode, targetStock }) {
        return { ok: true, skuCode, readbackStock: targetStock };
      },
      async executeOnlinePostGroup() {
        throw new Error("not used");
      },
      async executeAddressModalPrefill() {
        return { ok: true, readyForSmsInput: true };
      },
    },
  });

  const openApiDriver = new DoudianOpenApiDriver({
    cloud: cloudApi,
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport: {
      async call<T = Record<string, unknown>>(method: string): Promise<T> {
        if (method === "product.addV2") return { product_id: "385800001" } as unknown as T;
        if (method === "order.searchList") {
          return {
            shop_order_list: [
              {
                order_id: sharedOrderId,
                sku_code: "TZ-SASA-01",
                qty: 1,
                pay_amount: 5800,
                province: "浙江省",
                city: "杭州市",
                masked_name: "赵*",
                masked_phone: "139****1122",
              },
            ],
          } as unknown as T;
        }
        if (method === "afterSale.List") return { items: [] } as unknown as T;
        if (method === "logistics.trackNoRouteDetail") {
          return {
            rows: [
              {
                externalOrderId: "DY_SEED_READY_01",
                trackingNo: "ZT758009999",
                carrierCode: "zhongtong",
                pickedUpAtMs: Math.floor((now + 60_000) / 1000) * 1000,
              },
            ],
          } as unknown as T;
        }
        if (method === "order.getSettleBillDetailV3") {
          return { bills: [{ trackingNo: "ZT758009999", totalCostFen: 350 }] } as unknown as T;
        }
        return {} as unknown as T;
      },
    },
  });

  // Exercise both drivers via SalesChannelAdapter router
  const router = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver, openApiDriver });
  const egoCreate = await router.createProductFromTemplate(sharedListingSpec);
  const egoOrders = await router.pullOrdersAndAftersales();
  const egoReconcile = await router.reconcileParcelsAndBills();

  router.setActiveDriver("doudian_openapi");
  const apiCreate = await router.createProductFromTemplate(sharedListingSpec);
  const apiOrders = await router.pullOrdersAndAftersales();
  const apiReconcile = await router.reconcileParcelsAndBills();

  assert.equal(egoCreate.ok, apiCreate.ok);
  assert.equal(egoCreate.mode, apiCreate.mode);
  assert.deepEqual(egoCreate.readbackVerified, apiCreate.readbackVerified);

  assert.equal(egoOrders.ordersCount, apiOrders.ordersCount);
  assert.equal(egoOrders.committedSummary?.createdPackages, apiOrders.committedSummary?.createdPackages);
  assert.equal(egoReconcile.newlyPickedUp, apiReconcile.newlyPickedUp);
  assert.equal(egoReconcile.billsReconciled, apiReconcile.billsReconciled);

  // Verify DB state parity across both clouds
  const egoPkgs = await dbEgo.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes(sharedOrderId));
  const apiPkgs = await dbApi.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes(sharedOrderId));
  assert.equal(egoPkgs.length, 1);
  assert.equal(apiPkgs.length, 1);
  assert.equal(egoPkgs[0]!.status, apiPkgs[0]!.status);
  assert.equal(egoPkgs[0]!.totalMin, apiPkgs[0]!.totalMin);

  const egoShips = await dbEgo.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, (s) => s.trackingNo === "ZT758009999");
  const apiShips = await dbApi.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, (s) => s.trackingNo === "ZT758009999");
  assert.equal(egoShips.length, 1);
  assert.equal(apiShips.length, 1);
  assert.equal(egoShips[0]!.status, apiShips[0]!.status);
  assert.equal(egoShips[0]!.shippingCostFen, apiShips[0]!.shippingCostFen);
});

test("M5: Workstation syncs cloud settings (driver switch + graceful fallback) and honors custom horizonDays & taxBrakeFen", async () => {
  const db = new InMemoryDb();
  const now = 1_764_200_000_000;
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK_KEY });
  const baseCloud = makeCloudClient(db, now);

  await baseCloud.invoke("admin.updateSettings", {
    doudian: { driver: "doudian_openapi", shipPolicy: "single" },
    dispatch: { douyinHorizonDays: 9 },
    finance: { monthlyRevenueTaxAlertFen: 150_000, taxBrakeFen: 200_000 },
  });

  const capturedHorizonDays: number[] = [];
  let simulatedMonthSalesFen = 250_000;
  const spyCloud: WorkstationCloudClient = {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      if (action === "admin.liveSafeStockPlan") {
        capturedHorizonDays.push(Number(payload.horizonDays));
        return {
          "TZ-SASA-01": { readyStock: 2, craftCapacity: 10, totalSafeQty: 12 },
        } as unknown as T;
      }
      if (action === "admin.overview") {
        return { currentMonthSalesFen: simulatedMonthSalesFen } as unknown as T;
      }
      if (action === "admin.listCatalogStudioAssets") {
        return { products: [{ skuCode: "TZ-SASA-01", priceFen: 5800 }] } as unknown as T;
      }
      return baseCloud.invoke<T>(action, payload);
    },
  };

  const stockUpdates: Array<{ skuCode: string; targetStock: number }> = [];
  const minimalTransport: EgoBrowserTransport = {
    async capturePassiveJson({ pageUrl }) {
      if (pageUrl.includes("/ffa/g/list")) {
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [
            {
              url: "https://fxg.jinritemai.com/product/tproduct/list",
              status: 200,
              body: {
                data: [{ product_id: "3858030749064233873", name: "sasa", out_product_id: "TZ-SASA-01", stock_num: 15 }],
              },
            },
          ],
        };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeCloneListing() {
      throw new Error("not used");
    },
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) {
      stockUpdates.push({ skuCode, targetStock });
      return { ok: true, skuCode, productId, previousStock: 15, readbackStock: targetStock };
    },
    async executeOnlinePostGroup() {
      throw new Error("not used");
    },
    async executeAddressModalPrefill() {
      return { ok: true, readyForSmsInput: true };
    },
  };

  const withoutOpenApi = createWorkstationServer({
    transport: minimalTransport,
    cloudClient: spyCloud,
  });
  const syncedFallback = await withoutOpenApi.engine.syncCloudSettings();
  assert.equal(syncedFallback?.doudian?.driver, "doudian_openapi");
  assert.equal(syncedFallback?.doudian?.shipPolicy, "single");
  assert.equal(withoutOpenApi.engine.getSnapshot().config.channelDriver, "ego_cdp");
  assert.equal(withoutOpenApi.adapter.driverKind, "ego_cdp");
  assert.equal(withoutOpenApi.engine.getSnapshot().exceptions.length, 0);
  assert.ok(
    withoutOpenApi.engine
      .getSnapshot()
      .recentLogs.some((l) => l.level === "warn" && l.text.includes("云端已切至 doudian_openapi") && l.text.includes("继续使用 ego_cdp")),
  );

  await withoutOpenApi.engine.runSafeStockCruise();
  assert.deepEqual(capturedHorizonDays, [9]);
  assert.deepEqual(stockUpdates, [{ skuCode: "TZ-SASA-01", targetStock: 2 }]);
  const criticalTaxCard = withoutOpenApi.engine.getSnapshot().exceptions.find((e) => e.kind === "tax_redline");
  assert.ok(criticalTaxCard, "expected tax_redline exception at custom taxBrakeFen=200_000");
  assert.equal(criticalTaxCard.severity, "critical");

  withoutOpenApi.engine.resolveException(criticalTaxCard.id);
  simulatedMonthSalesFen = 175_000;
  await withoutOpenApi.engine.runSafeStockCruise();
  const warnTaxCard = withoutOpenApi.engine.getSnapshot().exceptions.find((e) => e.kind === "tax_redline");
  assert.ok(warnTaxCard, "expected tax_redline warn exception at custom monthlyRevenueTaxAlertFen=150_000");
  assert.equal(warnTaxCard.severity, "warn");

  const legacyCloud: WorkstationCloudClient = {
    async invoke() {
      throw new Error("[NOT_FOUND] Unknown cloud action: admin.getSettingsSnapshot");
    },
  };
  withoutOpenApi.engine.setCloudClient(legacyCloud);
  const legacyRes = await withoutOpenApi.engine.syncCloudSettings();
  assert.equal(legacyRes, null);

  const withOpenApi = createWorkstationServer({
    transport: minimalTransport,
    cloudClient: spyCloud,
    openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
  });
  assert.equal(withOpenApi.adapter.driverKind, "ego_cdp");

  await new Promise<void>((resolve) => withOpenApi.server.listen(0, "127.0.0.1", () => resolve()));
  const addr = withOpenApi.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const cfgOverrideRes = await fetch(`http://127.0.0.1:${port}/api/workstation/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cloudAdminToken: "tok_override", channelDriver: "ego_cdp" }),
    });
    assert.equal(cfgOverrideRes.status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(withOpenApi.adapter.driverKind, "ego_cdp");

    const syncRes = await fetch(`http://127.0.0.1:${port}/api/workstation/sync-settings`, { method: "POST" });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as {
      ok: boolean;
      data: { config: { channelDriver: string }; cloudSettings?: { dispatch?: { douyinHorizonDays?: number } } };
    };
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.data.config.channelDriver, "doudian_openapi");
    assert.equal(syncJson.data.cloudSettings?.dispatch?.douyinHorizonDays, 9);
    assert.equal(withOpenApi.adapter.driverKind, "doudian_openapi");

    withOpenApi.engine.updateConfig({ channelDriver: "ego_cdp" });
    assert.equal(withOpenApi.adapter.driverKind, "ego_cdp");
    const cfgAutoRes = await fetch(`http://127.0.0.1:${port}/api/workstation/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cloudAdminToken: "tok_fresh_connect" }),
    });
    assert.equal(cfgAutoRes.status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(withOpenApi.adapter.driverKind, "doudian_openapi");
  } finally {
    withOpenApi.wsHub.closeAll();
    await new Promise<void>((resolve) => withOpenApi.server.close(() => resolve()));
  }
});

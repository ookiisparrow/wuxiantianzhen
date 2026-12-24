import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  COLLECTIONS,
  asShipmentId,
  asUserId,
  type CloudActionOutput,
  type CloudCallArgs,
  type OrderPackageDoc,
  type SharedCloudActionName,
  type ShipmentDoc,
} from "@wxtz/shared";
import { mustTransitionDoc } from "@wxtz/cloud";
import { parseSpreadsheetBytes } from "../../../admin/src/sharedDoudianCsvParse.js";
import {
  DoudianEgoCdpDriver, DoudianOpenApiDriver, SalesChannelAdapter, WorkstationTaskQueue,
  attemptAriaSelectorHeal, createEgoCliTransport, createWorkstationServer, evaluateJsonAddressDeleteLocks,
  generateProductImportXlsx, generateStockUpdateXlsx, isAllowedWorkstationOrigin,
  loadEffectiveLocators, mergeDoudianAddressBookResponses, parseDoudianAddressListJson,
  parseDoudianAftersaleListJson, parseDoudianOrderSearchListJson, parseDoudianParcelCenterJson,
  parseDoudianProductListJson, parseDoudianShippingBillJson, sanitizeAriaSnapshot,
  signDoudianOpenApiRequest, type EgoBrowserTransport, type WorkstationCloudClient,
} from "../index.ts";
import {
  makeCapture, makeCaptureByRoute, makeDispatchGroup, makeDraftSpec, makeGoodSnap, makeMockCloud, makeOrderJson,
  makeParcelJson, makeSeededCloud, makeSubmitRes, makeTransport, withTempDir, withTestBrowserLock, withWorkstationServer,
} from "./_helpers.ts";

test("M1: All 6 Doudian native JSON passive-mirror parsers handle real shapes and critical invariants", () => {
  const products = parseDoudianProductListJson({
    data: [{
      product_id: "3858030749064233873", name: "原创手工钩织毛线sasa挂件 [母版勿删]", out_product_id: "TZ-SASA-01",
      img: "https://p3.ecombdimg.com/sasa.jpg", market_price: 6800, discount_price: 5800, stock_num: 12,
      presell_type: 1, delivery_delay_day: 5, first_cid: "100", second_cid: "200", third_cid: "1000005698", check_status: 3, status: 0,
    }],
  });
  assert.deepEqual([products.length, products[0]!.skuCode, products[0]!.stockNum, products[0]!.leafCid], [1, "TZ-SASA-01", 12, "1000005698"]);

  const orders = parseDoudianOrderSearchListJson({
    total: 2,
    data: [
      {
        shop_order_id: "6948123456789012345", order_status: 2, pay_amount: 5800, buyer_words: "绣字母 A.B", exp_ship_time: 1764600000,
        receiver_info: { post_receiver: "周*", post_tel: "138****6611", post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } } },
        product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800, sku_customization_info: [{ text: "直绣 A.B" }] }],
      },
      { shop_order_id: "6948123456789012999", order_status: 4, pay_amount: 5800, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1 }] },
    ],
  });
  assert.deepEqual([orders.rows.length, orders.rows[0]!.externalOrderId, orders.rows[0]!.skuCode, orders.rows[0]!.paidFen], [1, "6948123456789012345", "TZ-SASA-01", 5800]);
  assert.match(orders.rows[0]!.buyerNote ?? "", /直绣 A\.B/);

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
  assert.deepEqual([aftersales.rows.length, aftersales.skippedClosedCount, aftersales.unrecognizedStatusCount], [2, 1, 1]);

  const parcels = parseDoudianParcelCenterJson({
    data: {
      list: [
        { trackNo: "YD460000111", express: "yunda", expressName: "韵达快递", deliveryTime: 1764200000, collectTime: 0, packageState: 1, exceptionList: [], orderList: [{ orderId: "6948123456789012345" }] },
        { trackNo: "ZT758000222", express: "zhongtong", expressName: "中通快递", deliveryTime: 1764200000, collectTime: 1764210000, packageState: 2, exceptionList: [{ exceptionName: "揽收超时", statusDesc: "已完结" }, { exceptionName: "滞留", statusDesc: "待处理", exceptionDesc: "分拨中心滞留超过24小时" }], orderList: ["6948123456789012350"] },
        { trackNo: "YD460000333", express: "yunda", expressName: "韵达快递", deliveryTime: 1764200000, updateTime: 1764290000, collectTime: 1764210000, signTime: 0, packageState: 3, packageStateDesc: "已签收", exceptionList: [], orderList: [{ orderId: "6948123456789012351" }] },
      ],
    },
  });
  assert.deepEqual([parcels.pickupScheduledOnlyCount, parcels.pickedUpCount, parcels.signedCount, parcels.logisticsRows[0]!.pickedUpAtMs, parcels.logisticsRows[1]!.pickedUpAtMs, parcels.logisticsRows[2]!.signedAtMs, parcels.anomalyItems[0]!.anomalyTypes], [1, 2, 0, undefined, 1764210000 * 1000, undefined, ["滞留"]]);

  const book = parseDoudianAddressListJson({
    data: {
      add_address_block: false, normal_address_count: 2,
      address_list: [
        { id: "addr_1", user_name: "平台退货仓", mobile: "13800000001", is_default: 1, is_send_default: 0 },
        { id: "addr_2", user_name: "D1-ZJ26108-林织巧", mobile: "13800001111", is_default: 0, is_send_default: 0, operation_pre_check_info: { can_delete: true } },
        { id: "addr_3", user_name: "D1-ZJ26109-默认发", mobile: "13800002222", is_default: 0, is_send_default: 1 },
      ],
    },
  });
  assert.equal(book.normalAddressCount, 2);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: 0, book }).safeToDelete, true);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26108", inFlightPackageCount: 1, book }).safeToDelete, false);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26109", inFlightPackageCount: 0, book }).safeToDelete, false);
  const chineseDefaultLock = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "平台退货仓", inFlightPackageCount: 0, book });
  assert.equal(chineseDefaultLock.safeToDelete, false);
  assert.equal(chineseDefaultLock.locks[2]!.passed, true);
  assert.equal(chineseDefaultLock.locks[1]!.passed, false);

  const bills = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "b1", logisticsNo: "ZT758000222", feeCategoryId: "PRE", feeName: "首重预扣", settlementAmount: "3.39" },
        { id: "b2", logisticsNo: "ZT758000222", feeCategoryId: "DIFF", feeName: "续重尾差", settlementAmount: "0.80" },
        { id: "b2", logisticsNo: "ZT758000222", feeCategoryId: "DIFF", feeName: "续重尾差", settlementAmount: "0.80" },
      ],
    },
  });
  assert.equal(bills.bills.length, 2);
  assert.deepEqual(bills.bills.map((b) => ({ cost: b.totalCostFen, key: b.billKey })), [{ cost: 339, key: "ZT758000222|id:b1" }, { cost: 80, key: "ZT758000222|id:b2" }]);
  assert.equal(bills.duplicatesSkipped, 1);

  const mergedBook = mergeDoudianAddressBookResponses([
    { url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=1", body: { data: { normal_address_count: 8, address_list: [{ id: "addr_1", user_name: "默认店仓", is_send_default: 1 }] } } },
    { url: "https://fxg.jinritemai.com/shopuser/tshopuser/shopAddressPreCheck", body: { data: { add_address_block: true, add_address_block_reason: "当日报错达上限" } } },
    { url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1&pageSize=10", body: { data: { normal_address_count: 8, address_list: [{ id: "addr_1", user_name: "默认店仓", is_send_default: 1 }, { id: "addr_2", user_name: "D1-ZJ26108-林织巧", is_default: 0, is_send_default: 0 }] } } },
  ]);
  assert.equal(mergedBook.addAddressBlockedToday, true);
  assert.equal(mergedBook.normalAddressCount, 8);
  assert.equal(mergedBook.addresses.length, 2);

  const liveBills = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "c1", logisticsNo: "", chargeNo: "79215298084535", feeCategoryId: 601, settlementAmount: -300, settlementAmountYuan: "-3", extendMap: { biz_no: "79215298084535", charge_node: "ONLINE-DELIVER_Order_Canceled" } },
        { id: "p1", logisticsNo: "", chargeNo: "79215298099999", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3", extendMap: { biz_no: "79215298099999" } },
        { id: "p2", logisticsNo: "", chargeNo: "79215298099999", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8", extendMap: { biz_no: "79215298099999" } },
      ],
    },
  });
  assert.deepEqual([liveBills.errors.length, liveBills.cancelledRefundRowsSkipped, liveBills.bills.length], [0, 0, 3]);
  assert.deepEqual(liveBills.bills.map((b) => [b.trackingNo, b.totalCostFen, b.billKey]), [["79215298084535", -300, "79215298084535|id:c1"], ["79215298099999", 300, "79215298099999|id:p1"], ["79215298099999", 80, "79215298099999|id:p2"]]);
});

test("M2: Zero-dep .xlsx fallback generators produce valid OOXML parsed losslessly by admin spreadsheet parser", async () => {
  const spec = makeDraftSpec("TZ-MOMO-01", {
    mainImagePaths: ["/tmp/1.jpg", "/tmp/2.jpg"],
    skus: [
      { specLabel: "常规款（7天无理由）", skuCode: "TZ-MOMO-01", priceFen: 5800, initialSafeStock: 6 },
      { specLabel: "纯毛线直绣定制（不可退）", skuCode: "TZ-MOMO-01-CUST", priceFen: 6800, initialSafeStock: 6 },
    ],
  });
  const prodXlsx = generateProductImportXlsx([spec]);
  assert.equal(prodXlsx.rowCount, 2);
  const parsedProd = await parseSpreadsheetBytes(prodXlsx.buffer);
  assert.equal(parsedProd[0]![0], "商品标题");
  assert.equal(parsedProd[1]![4], "TZ-MOMO-01");
  assert.equal(parsedProd[2]![4], "TZ-MOMO-01-CUST");
  assert.equal(parsedProd[2]![5], "68");

  const stockXlsx = generateStockUpdateXlsx([{ productId: "3858030749064233873", skuCode: "TZ-SASA-01", currentShelfStock: 15, targetStock: 7 }]);
  const parsedStock = await parseSpreadsheetBytes(stockXlsx.buffer);
  assert.equal(parsedStock[0]![3], "改后安全库存");
  assert.equal(parsedStock[1]![1], "TZ-SASA-01");
  assert.equal(parsedStock[1]![3], "7");
});

test("M3: 5-lock dispatch blocks refunded orders & double-snapshot drift, stock drawer syncs cleanly, and ARIA healer redacts PII & enforces L0", async () => {
  const { cloud } = await makeSeededCloud();
  let driftSecondSnapshot = false, refundReadyOrder = true, dupAddr = false, ambiguousSubmit = false;

  const fakeTransport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({
      aftersales: () => ({ data: { items: [{ after_sale_info: { after_sale_status_desc: refundReadyOrder ? "待商家审核" : "售后关闭" }, order_info: { shop_order_id: "DY_SEED_READY_01" } }] } }),
      goods: { data: [{ product_id: "3858030749064233873", name: "sasa", out_product_id: "TZ-SASA-01", stock_num: 20 }, { product_id: "3858030749064233874", name: "papa", out_product_id: "TZ-PAPA-01", stock_num: 5 }] },
      orders: { code: 0, data: [] },
      parcels: { data: { list: [] } },
      bills: { code: 0, data: { list: [] } },
    }),
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) { return { ok: true, skuCode, productId, previousStock: 20, readbackStock: targetStock }; },
    async executeOnlinePostGroup({ input }) {
      const addr = `${input.doudianAddressAlias} 浙江省嘉兴市`;
      const snap1 = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递", {
        matchedAddressOptions: dupAddr ? [addr, `${addr}(旧)`] : [addr],
        duplicateAddressDetected: dupAddr, verifiedUniqueAddressCount: dupAddr ? 2 : 1, selectedAddressText: addr,
      });
      const snap2 = driftSecondSnapshot ? { ...snap1, estimatedFreightFen: 980 } : snap1;
      if (ambiguousSubmit) {
        return { ok: false, firstSnapshot: snap1, secondSnapshot: snap2, submitted: false, ambiguous: true, capturedTrackingNos: [], error: "点击下单后抖店返回异常提示（结果未确认，请人工核验防重发）：余额不足" };
      }
      const clean = !driftSecondSnapshot && !refundReadyOrder && !dupAddr;
      return { ok: true, firstSnapshot: snap1, secondSnapshot: snap2, submitted: clean && input.mode === "full_auto", awaitingHumanConfirm: clean && input.mode === "confirm_once", capturedTrackingNos: clean && input.mode === "full_auto" ? ["YD999000111"] : [] };
    },
  });

  await withTempDir("wxtz-m3-", async (tmpDir) => {
    const driver = new DoudianEgoCdpDriver({ transport: fakeTransport, cloud, dispatchCheckpointPath: path.join(tmpDir, "driver-wal.json") });
    for (const [label, setup, checkReason] of [
      ["refund", () => {}, undefined],
      ["dupAddr", () => { refundReadyOrder = false; dupAddr = true; }, undefined],
      ["drift", () => { dupAddr = false; driftSecondSnapshot = true; }, undefined],
      ["ambiguous", () => { driftSecondSnapshot = false; ambiguousSubmit = true; }, /余额不足/],
    ] as const) {
      setup();
      const res = await driver.executeDispatchWave({ mode: "full_auto" });
      assert.equal(res.dispatchedWeavers, 0, label);
      assert.equal(res.blockedExceptions, 1, label);
      if (checkReason) assert.match(res.details?.[0]?.reason ?? "", checkReason);
    }
    ambiguousSubmit = false;

    await withWorkstationServer({ dispatchCheckpointPath: path.join(tmpDir, "server-wal.json"), transport: fakeTransport, cloudClient: cloud }, async ({ ws, req }) => {
      const confirmRes = await ws.engine.executeDispatchWave({ mode: "confirm_once" });
      assert.ok(confirmRes.awaitingConfirmWeaverId);
      assert.ok(ws.engine.getSnapshot().exceptions.some((e) => e.kind === "awaiting_confirm"));
      await ws.engine.reconcileParcelsAndBills();
      assert.ok(ws.engine.getSnapshot().exceptions.some((e) => e.kind === "awaiting_confirm"));

      const okWave = await ws.engine.executeDispatchWave({ mode: "full_auto" });
      assert.equal(okWave.dispatchedWeavers, 1);
      assert.equal(okWave.capturedWaybills, 1);
      assert.ok(!ws.engine.getSnapshot().exceptions.some((e) => e.kind === "awaiting_confirm"));

      const stockRes = await driver.syncProductSafeStocks([{ skuCode: "TZ-SASA-01", targetStock: 8 }, { skuCode: "TZ-PAPA-01", targetStock: 6 }]);
      assert.equal(stockRes.updated, 1);
      assert.equal(stockRes.skippedAligned, 1);

      const redacted = sanitizeAriaSnapshot("手机号 13812345678 订单 6948123456789012345 浙江省杭州市西湖区文三路99号");
      assert.ok(!redacted.includes("13812345678") && !redacted.includes("6948123456789012345"));
      const tmpOverride = path.join(os.tmpdir(), `wxtz-locators-override-${Date.now()}.json`);
      try {
        const healed = await attemptAriaSelectorHeal({
          healerUrl: "https://healer.example.com/propose", overridePath: tmpOverride, section: "productClone", fieldKey: "titleInput",
          failedSelector: "#old-title", ariaSnapshot: "textbox 标题", verifyCandidate: async (sel) => sel === "#pg-title-input-v2",
          fetchImpl: (async () => ({ ok: true, status: 200, json: async () => ({ selector: "#pg-title-input-v2" }) })) as unknown as typeof fetch,
        });
        assert.equal(healed.healed, true);
        assert.equal(loadEffectiveLocators(tmpOverride).writers.productClone.titleInput, "#pg-title-input-v2");
      } finally { fs.rmSync(tmpOverride, { force: true }); }

      const statusRes = await req("/api/workstation/status");
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as { ok: boolean; service: string };
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.service, "wxtz-workstation");

      const xlsxRes = await req("/api/workstation/xlsx/stock", { body: { targets: [{ skuCode: "TZ-SASA-01", targetStock: 5 }] } });
      assert.equal(xlsxRes.status, 200);
      const buf = Buffer.from(await xlsxRes.arrayBuffer());
      assert.equal(buf[0], 0x50);
      assert.equal(buf[1], 0x4b);
    });
  });
});

test("M4: Contract parity — ego_cdp and doudian_openapi yield identical domain orders, packages & shipments", async () => {
  const now = 1_764_200_000_000;
  const { db: dbEgo, cloud: cloudEgo } = await makeSeededCloud(now);
  const { db: dbApi, cloud: cloudApi } = await makeSeededCloud(now);

  const sig1 = signDoudianOpenApiRequest({ appKey: "app_123", appSecret: "sec_456", method: "product.addV2", paramJson: '{"a":1}', timestamp: "2026-12-07 22:00:00" });
  const sig2 = signDoudianOpenApiRequest({ appKey: "app_123", appSecret: "sec_456", method: "product.addV2", paramJson: '{"a":1}', timestamp: "2026-12-07 22:00:00" });
  assert.equal(sig1.length, 64);
  assert.equal(sig1, sig2);

  const sharedOrderId = "6948999988887777666";
  const sharedListingSpec = makeDraftSpec("TZ-SASA-01", { title: "原创手工钩织毛线sasa挂件包包挂饰" });

  const egoDriver = new DoudianEgoCdpDriver({
    cloud: cloudEgo,
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        orders: { data: [makeOrderJson(sharedOrderId, "TZ-SASA-01", { receiver_info: { post_receiver: "赵*", post_tel: "139****1122", post_addr: { province: "浙江省", city: "杭州市" } } })] },
        aftersales: { data: { items: [] } },
        parcels: { data: { list: [makeParcelJson("ZT758009999", ["DY_SEED_READY_01"], { express: "zhongtong", collectTime: Math.floor((now + 60_000) / 1000) })] } },
        bills: { data: { list: [{ id: "b1", logisticsNo: "ZT758009999", settlementAmount: "3.50" }] } },
      }),
      async executeCloneListing({ spec }) {
        return {
          ok: true, mode: "SaveDraft", productId: "385800001",
          readback: {
            title: spec.title,
            skuCodes: spec.skus.map((s) => s.skuCode),
            pricesFen: spec.skus.map((s) => s.priceFen),
            stocks: spec.skus.map((s) => s.initialSafeStock),
            shipModeKind: spec.shipMode.kind,
            ...(spec.shipMode.kind === "presale" ? { presaleDays: spec.shipMode.days } : {}),
          },
          checkPassed: true, checkMessages: [],
        };
      },
      async executeOnlinePostGroup() { throw new Error("not used"); },
    }),
  });

  const openApiDriver = new DoudianOpenApiDriver({
    cloud: cloudApi,
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport: {
      async call<T = Record<string, unknown>>(method: string): Promise<T> {
        const table: Record<string, unknown> = {
          "product.addV2": { product_id: "385800001" },
          "order.searchList": { shop_order_list: [{ order_id: sharedOrderId, sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800, province: "浙江省", city: "杭州市", masked_name: "赵*", masked_phone: "139****1122" }] },
          "afterSale.List": { items: [] },
          "logistics.trackNoRouteDetail": { rows: [{ externalOrderId: "DY_SEED_READY_01", trackingNo: "ZT758009999", carrierCode: "zhongtong", pickedUpAtMs: Math.floor((now + 60_000) / 1000) * 1000 }] },
          "order.getSettleBillDetailV3": { bills: [{ trackingNo: "ZT758009999", totalCostFen: 350, billKey: "ZT758009999|id:b1" }] },
        };
        return (table[method] ?? {}) as T;
      },
    },
  });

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

  const egoPkgs = await dbEgo.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes(sharedOrderId));
  const apiPkgs = await dbApi.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes(sharedOrderId));
  assert.equal(egoPkgs.length, 1); assert.equal(apiPkgs.length, 1);
  assert.equal(egoPkgs[0]!.status, apiPkgs[0]!.status);
  assert.equal(egoPkgs[0]!.totalMin, apiPkgs[0]!.totalMin);

  const egoShips = await dbEgo.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, (s) => s.trackingNo === "ZT758009999");
  const apiShips = await dbApi.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, (s) => s.trackingNo === "ZT758009999");
  assert.equal(egoShips.length, 1); assert.equal(apiShips.length, 1);
  assert.equal(egoShips[0]!.status, apiShips[0]!.status);
  assert.equal(egoShips[0]!.shippingCostFen, apiShips[0]!.shippingCostFen);
});

test("M5: Workstation syncs cloud settings (driver switch + graceful fallback) and honors custom horizonDays & taxBrakeFen", async () => {
  const { cloud: baseCloud } = await makeSeededCloud();
  await baseCloud.invoke("admin.updateSettings", {
    doudian: { driver: "doudian_openapi", shipPolicy: "single" },
    dispatch: { douyinHorizonDays: 9 },
    finance: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 150_000, taxBrakeFen: 200_000 },
  });

  const capturedHorizonDays: number[] = [];
  let simulatedMonthSalesFen = 250_000;
  const spyCloud: WorkstationCloudClient = {
    async invoke<A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>): Promise<CloudActionOutput<A>> {
      const payload: Record<string, unknown> = Object.fromEntries(Object.entries(args[0] ?? {}));
      if (action === "admin.liveSafeStockPlan") { capturedHorizonDays.push(Number(payload.horizonDays)); return { "TZ-SASA-01": { readyStock: 2, craftCapacity: 10, totalSafeQty: 12 } } as CloudActionOutput<A>; }
      if (action === "admin.overview") return { currentMonthSalesFen: simulatedMonthSalesFen } as CloudActionOutput<A>;
      if (action === "admin.listCatalogStudioAssets") return { products: [{ skuCode: "TZ-SASA-01", priceFen: 5800 }] } as CloudActionOutput<A>;
      return baseCloud.invoke(action, ...args);
    },
  };

  const stockUpdates: Array<{ skuCode: string; targetStock: number }> = [];
  const minimalTransport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({ goods: { data: [{ product_id: "3858030749064233873", name: "sasa", out_product_id: "TZ-SASA-01", stock_num: 15 }] }, orders: { code: 0, data: [] } }),
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) {
      stockUpdates.push({ skuCode, targetStock });
      return { ok: true, skuCode, productId, previousStock: 15, readbackStock: targetStock };
    },
  });

  const withoutOpenApi = createWorkstationServer({ transport: minimalTransport, cloudClient: spyCloud });
  const syncedFallback = await withoutOpenApi.engine.syncCloudSettings();
  assert.equal(syncedFallback?.doudian?.driver, "doudian_openapi");
  assert.equal(syncedFallback?.doudian?.shipPolicy, "single");
  assert.equal(withoutOpenApi.engine.getSnapshot().config.channelDriver, "ego_cdp");
  assert.equal(withoutOpenApi.adapter.driverKind, "ego_cdp");
  assert.equal(withoutOpenApi.engine.getSnapshot().exceptions.length, 0);
  assert.ok(withoutOpenApi.engine.getSnapshot().recentLogs.some((l) => l.level === "warn" && l.text.includes("云端已切至 doudian_openapi") && l.text.includes("继续使用 ego_cdp")));

  await withoutOpenApi.engine.runSafeStockCruise();
  assert.deepEqual(capturedHorizonDays, [9]);
  assert.deepEqual(stockUpdates, [{ skuCode: "TZ-SASA-01", targetStock: 2 }]);
  const criticalTaxCard = withoutOpenApi.engine.getSnapshot().exceptions.find((e) => e.kind === "tax_redline");
  assert.equal(criticalTaxCard?.severity, "critical");

  withoutOpenApi.engine.resolveException(criticalTaxCard!.id);
  simulatedMonthSalesFen = 175_000;
  await withoutOpenApi.engine.runSafeStockCruise();
  assert.equal(withoutOpenApi.engine.getSnapshot().exceptions.find((e) => e.kind === "tax_redline")?.severity, "warn");

  withoutOpenApi.engine.setCloudClient({ async invoke() { throw new Error("[NOT_FOUND] Unknown cloud action: admin.getSettingsSnapshot"); } });
  assert.equal(await withoutOpenApi.engine.syncCloudSettings(), null);

  await withWorkstationServer({ transport: minimalTransport, cloudClient: spyCloud, openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" } }, async ({ ws, req }) => {
    assert.equal(ws.adapter.driverKind, "ego_cdp");
    assert.equal((await req("/api/workstation/config", { body: { cloudAdminToken: "tok_override", channelDriver: "ego_cdp" } })).status, 200);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ws.adapter.driverKind, "ego_cdp");

    const syncRes = await req("/api/workstation/sync-settings", { method: "POST" });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as { ok: boolean; data: { config: { channelDriver: string }; cloudSettings?: { dispatch?: { douyinHorizonDays?: number } } } };
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.data.config.channelDriver, "doudian_openapi");
    assert.equal(syncJson.data.cloudSettings?.dispatch?.douyinHorizonDays, 9);
    assert.equal(ws.adapter.driverKind, "doudian_openapi");

    ws.engine.updateConfig({ channelDriver: "ego_cdp" });
    assert.equal(ws.adapter.driverKind, "ego_cdp");
    assert.equal((await req("/api/workstation/config", { body: { cloudAdminToken: "tok_fresh_connect" } })).status, 200);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ws.adapter.driverKind, "doudian_openapi");
  });
});

test("M6: Stress-test P0/P1 regressions (multi-page merge, persisted SKU-productId, stock whitelist, state persistence, exact async waybill verify)", async () => {
  const now = 1_764_200_000_000;
  const { db, cloud } = await makeSeededCloud(now);
  await cloud.invoke("admin.bindStyleDoudianProduct", { skuCode: "TZ-SASA-01", autoSyncDoudianStock: true });
  await cloud.invoke("admin.upsertPattern", { _id: "pat_leg_01", skuCode: "SKU-LEG-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "6X", stitchCount: 6 }] }] });
  await cloud.invoke("admin.upsertStyle", { _id: "SKU-LEG-01", name: "历史旧款", riskClass: "core", standardMin: 45, patternId: "pat_leg_01", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 10 }], wasteRateBp: 1000, extraAccessoryCostFen: 0, yarnPoolAccrualFen: 300, craftFeeFen: 1200, weaverShipShareFen: 300, status: "active" });

  await withTempDir("wxtz-ws-persist-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const stockUpdates: Array<{ skuCode: string; productId?: string; targetStock: number }> = [];
    let parcelPollAttempt = 0;

    const mkT = (): EgoBrowserTransport => makeTransport({
      async capturePassiveJson({ pageUrl, paginate }) {
        assert.equal(paginate, true);
        if (pageUrl.includes("/ffa/g/list")) return makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/product/tproduct/list", status: 200, body: { data: [{ product_id: "385800001111", name: "手工sasa", out_product_id: "", stock_num: 0 }, { product_id: "385800009999", name: "历史旧款", out_product_id: "SKU-LEG-01", stock_num: 0 }] } }]);
        if (pageUrl.includes("/morder/order/list")) return makeCapture(pageUrl, [0, 1].map((pg) => ({ url: `https://fxg.jinritemai.com/api/order/searchlist?page=${pg}`, status: 200, body: { total: 2, data: [{ shop_order_id: `6948999000${pg + 1}`, order_status: 2, pay_amount: 5800, product_item: [{ product_id: "385800001111", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }] }] } })), { pagesCaptured: 2 });
        if (pageUrl.includes("aftersale")) return makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [] } } }]);
        if (pageUrl.includes("getAfterSaleList") || pageUrl.includes("address")) return makeCapture(pageUrl, [
          { url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1", status: 200, body: { data: { normal_address_count: 25, address_list: [{ id: "a_1", user_name: "熊熊", is_default: 1, is_send_default: 0 }] } } },
          { url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=2", status: 200, body: { data: { normal_address_count: 25, address_list: Array.from({ length: 23 }, (_, idx) => ({ id: `a_${idx + 2}`, user_name: `D1-ZJ26${String(idx + 2).padStart(3, "0")}-织女`, is_default: 0, is_send_default: 0 })) } } },
          { url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=3", status: 200, body: { data: { normal_address_count: 25, address_list: [{ id: "a_25", user_name: "D1-ZJ26125-分页织女", is_default: 0, is_send_default: 0, operation_pre_check_info: { can_delete: true } }] } } },
        ], { pagesCaptured: 3 });
        if (pageUrl.includes("package") || pageUrl.includes("parcel") || pageUrl.includes("onlinepost")) {
          const list = [{ trackNo: "YD_UNRELATED_999", express: "yunda", collectTime: 0, orderList: [{ orderId: "OTHER_ORDER_999" }] }, ...(++parcelPollAttempt > 1 ? [{ trackNo: "YD_TARGET_777", express: "yunda", collectTime: 0, orderList: [{ orderId: "69489990001" }] }] : [])];
          return makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { data: { list } } }]);
        }
        if (pageUrl.includes("settlement") || pageUrl.includes("bill")) return makeCapture(pageUrl, [
          { url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList?page=1", status: 200, body: { data: { list: [{ id: "b1", logisticsNo: "YD_TARGET_777", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" }] } } },
          { url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList?page=2", status: 200, body: { data: { list: [{ id: "b2", logisticsNo: "YD_TARGET_777", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8" }] } } },
        ], { pagesCaptured: 2 });
        return makeCapture(pageUrl);
      },
      async executeStockDrawerUpdate({ skuCode, productId, targetStock }) { stockUpdates.push({ skuCode, productId, targetStock }); return { ok: true, skuCode, productId, previousStock: 0, readbackStock: targetStock }; },
      async executeOnlinePostGroup({ input }) { return makeSubmitRes(input.targetOrderIds, input.weaverNo, []); },
    });

    const ws1 = createWorkstationServer({ transport: mkT(), cloudClient: cloud, statePath, waybillRetryDelaysMs: [0, 0], nowFn: () => now, deferAutostart: true });
    ws1.engine.updateConfig({ cloudEndpointUrl: "https://persisted.example.com/wxtz-api", cloudAdminToken: "tok_persisted_123", deviceRefreshToken: "ref_persisted_456", autopilotMode: "full_auto" });
    assert.equal((await ws1.engine.runOrdersAndStockCruise({ pullOnly: true })).orders.ordersCount, 2);
    assert.equal((await ws1.engine.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26125", inFlightPackageCount: 0 })).safeToDelete, true);
    assert.equal((await ws1.engine.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "熊熊", inFlightPackageCount: 0 })).safeToDelete, false);

    const ws2 = createWorkstationServer({ transport: mkT(), cloudClient: cloud, statePath, waybillRetryDelaysMs: [0, 0], nowFn: () => now, deferAutostart: true });
    const snap2 = ws2.engine.getSnapshot();
    assert.equal(snap2.config.cloudEndpointUrl, "https://persisted.example.com/wxtz-api");
    assert.equal(snap2.config.hasCloudToken, true);
    assert.equal(snap2.config.hasDeviceRefreshToken, true);
    assert.equal(snap2.config.autopilotMode, "full_auto");

    const stockRes = await ws2.engine.runSafeStockCruise();
    assert.ok(stockUpdates.some((u) => u.skuCode === "TZ-SASA-01" && u.productId === "385800001111" && u.targetStock > 0));
    assert.equal(stockUpdates.some((u) => u.skuCode === "SKU-LEG-01"), false);
    assert.equal(stockRes.details.find((d) => d.skuCode === "SKU-LEG-01")?.action, "skipped_aligned");

    const targetPkg = (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("69489990001")))[0]!;
    const readyPath = ["confirming", "waiting_dispatch", "offered", "making", "ready_to_ship"] as const;
    const readyStart = (readyPath as readonly OrderPackageDoc["status"][]).indexOf(targetPkg.status);
    assert.ok(readyStart >= 0, `Unexpected package status ${targetPkg.status}`);
    let curTarget = targetPkg;
    for (let i = readyStart + 1; i < readyPath.length; i++) {
      curTarget = await mustTransitionDoc(
        db,
        COLLECTIONS.ORDER_PACKAGES,
        curTarget,
        readyPath[i]!,
        i === readyPath.length - 1 ? { assignedWeaverId: asUserId("usr_w_live_01") } : undefined,
        now + 1000,
      );
    }
    const shipIns = await db.insert(COLLECTIONS.SHIPMENTS, { _id: asShipmentId(`ship_${targetPkg._id}`), packageId: targetPkg._id, fulfillMode: "douyin_online", doudianAddressAlias: "D1-WV-JZH-001-林织巧", dispatchEligibleAt: now - 1000, pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: now + 1000 } satisfies ShipmentDoc);
    assert.equal(shipIns.inserted, true);

    const waveRes = await ws2.engine.executeDispatchWave({ mode: "full_auto", singleWeaverId: "usr_w_live_01" });
    assert.equal(parcelPollAttempt, 2);
    assert.equal(waveRes.capturedWaybills, 1);
    assert.deepEqual(waveRes.details?.[0]?.trackingNos, ["YD_TARGET_777"]);

    const recRes = await ws2.engine.reconcileParcelsAndBills();
    assert.equal(recRes.billsReconciled, 1);
    assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, asShipmentId(`ship_${targetPkg._id}`)))?.shippingCostFen, 380);
  });
});

test("M7: WorkstationTaskQueue enforces idempotency, crash recovery, auth breaker, exponential backoff -> dead_letter, and HTTP queue controls", async () => {
  await withTempDir("wxtz-ws-m7-", async (tmpDir) => {
    const queuePath = path.join(tmpDir, "queue.json");
    let clock = 1_764_300_000_000, mode: "ok" | "auth" | "transient" = "transient", calls = 0;
    const q1 = new WorkstationTaskQueue({
      queuePath, retryBackoffMs: [1000, 3000], maxAttempts: 3, nowFn: () => clock,
      executor: async (task) => { calls++; if (mode === "auth") throw new Error("AUTH_EXPIRED: 抖店登录已失效"); if (mode === "transient") throw new Error("network timeout"); return { handled: task.kind }; },
    });

    const e1 = q1.enqueue({ kind: "sync_orders", idempotencyKey: "sync_wave_1" });
    const e2 = q1.enqueue({ kind: "sync_orders", idempotencyKey: "sync_wave_1" });
    assert.equal(e1.deduplicated, false); assert.equal(e2.deduplicated, true); assert.equal(e1.task.id, e2.task.id);

    await q1.drain(); assert.equal(q1.getSnapshot().counts.retrying, 1);
    clock += 1001; await q1.drain(); assert.equal(q1.getSnapshot().counts.retrying, 1);
    clock += 3001; await q1.drain(); assert.equal(q1.getSnapshot().counts.dead_letter, 1); assert.equal(calls, 3);

    mode = "auth";
    assert.equal(q1.resume(e1.task.id).resumedCount, 1);
    await q1.drain();
    assert.equal(q1.getSnapshot().breakerState, "paused_auth");
    assert.equal(q1.getSnapshot().counts.paused_auth, 1);

    mode = "ok"; q1.resume(); await q1.drain();
    assert.equal(q1.getSnapshot().breakerState, "closed");
    assert.equal(q1.getSnapshot().counts.succeeded, 1);

    const raw = JSON.parse(fs.readFileSync(queuePath, "utf8")) as { breakerState: string; tasks: Array<Record<string, unknown>> };
    raw.tasks.unshift({ id: "tsk_crashed_01", kind: "reconcile", idempotencyKey: "rec_crash_1", payload: {}, status: "running", attempts: 1, maxAttempts: 3, createdAt: clock, updatedAt: clock });
    fs.writeFileSync(queuePath, JSON.stringify(raw), "utf8");

    const q2 = new WorkstationTaskQueue({ queuePath, nowFn: () => clock + 5000, executor: async () => ({ recovered: true }) });
    assert.equal(q2.getSnapshot().counts.queued, 1);
    assert.equal((await q2.drain()).succeeded, 1);
    assert.equal(q2.getSnapshot().counts.queued, 0);
  });
});

test("M8: Workstation enforces Origin allowlist on HTTP/WS and never positionally zips multi-order waybills", async () => {
  for (const [origin, expected] of [
    [undefined, true], ["http://127.0.0.1:3880", true], ["http://localhost:3880", true],
    ["https://cloud1-d8g0zdtwsc86f0ed8.tcloudbaseapp.com", true],
    ["https://demo.tcloudbaseapp.com", false], ["https://evil.example.com", false], ["null", false],
  ] as const) assert.equal(isAllowedWorkstationOrigin(origin), expected);

  await withWorkstationServer({}, async ({ req }) => {
    assert.equal((await req("/health", { noToken: true, headers: { Origin: "https://evil.example.com" } })).status, 403);
    const okRes = await req("/health", { noToken: true, headers: { Origin: "http://127.0.0.1:3880" } });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("access-control-allow-origin"), "http://127.0.0.1:3880");
    assert.deepEqual(await okRes.json(), { ok: true, status: "ok", authRequired: true });
  });
});

test("M9: WorkstationTaskQueue auto-drains retries via timer, deduplicates paused_auth, and never truncates active tasks", async () => {
  let attempts = 0;
  const q = new WorkstationTaskQueue({
    queuePath: null, retryBackoffMs: [25, 25], maxAttempts: 3, maxRetainedTasks: 3,
    executor: async (task) => {
      if (task.idempotencyKey === "auth_trip") throw new Error("AUTH_EXPIRED: 401");
      if (++attempts === 1) throw new Error("ECONNRESET transient");
      return { ok: true, attempts };
    },
  });
  try {
    q.enqueue({ kind: "sync_orders", idempotencyKey: "auto_retry_1" });
    await q.drain();
    assert.equal(q.getSnapshot().counts.retrying, 1);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(q.getSnapshot().counts.succeeded, 1);
    assert.equal(attempts, 2);

    q.enqueue({ kind: "sync_orders", idempotencyKey: "auth_trip" });
    await q.drain();
    assert.equal(q.getSnapshot().breakerState, "paused_auth");
    assert.equal(q.enqueue({ kind: "sync_orders", idempotencyKey: "auth_trip" }).deduplicated, true);

    for (let i = 0; i < 5; i++) q.enqueue({ kind: "reconcile", idempotencyKey: `keep_active_${i}` });
    const snap = q.getSnapshot();
    assert.equal(snap.counts.queued, 5);
    assert.equal(snap.counts.paused_auth, 1);
    assert.equal(snap.counts.succeeded, 0);
  } finally { q.dispose(); }
});

test("M10: Workstation self-check enforces L1-L4, 5-min light cache, silent credential heal, 0-order fallback, dry-run non-submit reset & failure alerts", async () => {
  let captureCalls = 0, dryRunCalls = 0, recoverCalls = 0;
  let lastDryRunInput: Record<string, unknown> | undefined;
  let simAuthExpired = false, simHangOnce = false, simMissingAddr = false, simRefundOrder = false, simMissingDom = false;
  let simGroups: Array<Record<string, unknown>> = [];

  const mockCloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "dual", presaleCoolMin: 120, spotCoolMin: 30 } }),
    "admin.systemHealthCheck": () => ({ healthy: true, status: "green", checks: { ledgerReconcile: { status: "green", summary: "账本 0 差" }, deadLetters: { status: "green", summary: "0 死信", metrics: { openCount: 0 } }, taxHeadroom: { status: "green", summary: "免税余量充裕" } } }),
    "admin.overview": () => ({ doudianDispatchGroups: simGroups }),
  });

  const mockRoutes = makeCaptureByRoute({
    addresses: () => ({ data: { normal_address_count: 12, list: simMissingAddr ? [] : [{ address_id: "addr_1", user_name: "D1-ZJ26018-林姨", mobile: "13800138018", province: "浙江省", city: "杭州市", town: "西湖区", detail: "文三路1号", is_default: 0, is_send_default: 0 }] } }),
    aftersales: () => ({ data: { list: simRefundOrder ? [{ shop_order_id: "695812345678901234", aftersale_status_text: "待商家同意退货" }] : [] } }),
    orders: { code: 0, data: [] },
  });
  const mockTransport = makeTransport({
    async capturePassiveJson(p) {
      captureCalls++;
      if (simHangOnce) { simHangOnce = false; throw new Error("PageNavigationTimeoutError: page.goto timed out after 35000ms waiting for load; had not committed"); }
      if (simAuthExpired) return makeCapture(p.pageUrl, [], { finalUrl: "https://fxg.jinritemai.com/login/common", authRedirected: true });
      return mockRoutes(p);
    },
    async probeOnlinePostDom({ locators }) {
      return {
        ok: !simMissingDom, finalUrl: locators.pageUrl || "https://fxg.jinritemai.com/ffa/morder/logistics/online-post",
        authRedirected: false, captchaDetected: false,
        foundSelectors: simMissingDom ? ["orderSearchInput"] : ["orderSearchInput", "searchButton", "shippedTab", "ordersTable", "openDrawerButton"],
        missingSelectors: simMissingDom ? ["searchButton", "ordersTable"] : [], visibleRowCount: simGroups.length > 0 ? 1 : 0,
      };
    },
    async executeOnlinePostGroup({ input }) {
      dryRunCalls++; lastDryRunInput = input as unknown as Record<string, unknown>;
      const snap = makeGoodSnap(input.targetOrderIds, "ZJ26018", "韵达快递", { selectedAddressText: "D1-ZJ26018-林姨 浙江省杭州市西湖区文三路1号", matchedAddressOptions: ["D1-ZJ26018-林姨 浙江省杭州市西湖区文三路1号"], estimatedFreightFen: 350, perPackageFreightFen: [350] });
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, resetDone: Boolean(input.dryRunReset), capturedTrackingNos: [] };
    },
    async recoverBrowserNetwork() { recoverCalls++; return { recovered: true, stage: "network_service", detail: "已热重启 NetworkService" }; },
  });

  await withWorkstationServer({ cloudClient: mockCloud, transport: mockTransport, initialConfig: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "" } }, async ({ req }) => {
    const callSC = async (body: Record<string, unknown>) => {
      const r = await req("/api/workstation/self-check", { headers: { Origin: "http://127.0.0.1:3880" }, body });
      assert.equal(r.status, 200);
      return ((await r.json()) as { ok: boolean; data: any }).data;
    };

    const light1 = await callSC({ mode: "light", force: false, cloudAdminToken: "fresh_jwt_token_123" });
    assert.equal(light1.status, "green"); assert.equal(light1.fromCache, false); assert.equal(light1.counts.healed, 1);
    assert.equal(light1.items.find((i: any) => i.layer === "L4")?.status, "skipped");
    const callsAfterLight1 = captureCalls;

    const light2 = await callSC({ mode: "light", force: false, cloudAdminToken: "fresh_jwt_token_123" });
    assert.equal(light2.fromCache, true); assert.equal(captureCalls, callsAfterLight1);

    const fullZero = await callSC({ mode: "full", force: true });
    assert.equal(fullZero.status, "green");
    assert.equal(fullZero.items.find((i: any) => i.id === "online_post_dom_contract")?.status, "pass");
    assert.equal(fullZero.items.find((i: any) => i.id === "online_post_dry_run")?.status, "skipped");
    assert.equal(dryRunCalls, 0);

    simGroups = [{ weaverId: "usr_w_18", weaverNo: "ZJ26018", doudianAddressAlias: "D1-ZJ26018-林姨", unscheduledPackageCount: 1, unscheduledCommaOrderIds: "695812345678901234", commaOrderIds: "695812345678901234", riskLevel: "normal" }];
    const fullReal = await callSC({ mode: "full", force: true });
    assert.equal(fullReal.status, "green"); assert.equal(dryRunCalls, 1);
    assert.equal(lastDryRunInput?.mode, "assist_fill"); assert.equal(lastDryRunInput?.dryRunReset, true);
    assert.equal(fullReal.dryRunReadback?.submitted, false); assert.equal(fullReal.dryRunReadback?.resetDone, true);
    assert.equal(fullReal.dryRunReadback?.estimatedFreightFen, 350);

    simMissingAddr = true; simRefundOrder = true; simMissingDom = true;
    const fullBad = await callSC({ mode: "full", force: true });
    assert.equal(fullBad.status, "red");
    for (const [id, st] of [["dispatch_weaver_aliases", "fail"], ["dispatch_refund_collision", "fail"], ["online_post_dom_contract", "fail"], ["online_post_dry_run", "skipped"]] as const) {
      assert.equal(fullBad.items.find((i: any) => i.id === id)?.status, st);
    }

    simAuthExpired = true;
    const authBad = await callSC({ mode: "light", force: true });
    assert.equal(authBad.status, "red");
    assert.equal(authBad.items.find((i: any) => i.id === "doudian_session")?.status, "fail");

    simAuthExpired = false; simMissingAddr = false; simRefundOrder = false; simMissingDom = false; simGroups = []; simHangOnce = true;
    const pausedNoProbe = await callSC({ mode: "light", force: true });
    assert.equal(pausedNoProbe.status, "red");
    assert.equal(recoverCalls, 0);
    const resumeRes = await req("/api/workstation/risk-pause/resume", { headers: { Origin: "http://127.0.0.1:3880" }, body: {} });
    assert.equal(resumeRes.status, 200);
    const healedHang = await callSC({ mode: "light", force: true });
    assert.equal(healedHang.status, "green"); assert.equal(recoverCalls, 1);
    assert.equal(healedHang.items.find((i: any) => i.id === "doudian_session")?.status, "healed");
  });
});

test("M11: Aftersale JSON stage classification (pending_review / confirmed / closedOrderIds) and auto-cancel pickup cruise", async () => {
  const parsed = parseDoudianAftersaleListJson({
    data: {
      items: [
        { shop_order_id: "695900001", aftersale_status_text: "待商家审核", reason_text: "拍错了" },
        { shop_order_id: "695900002", aftersale_status_text: "退款成功", reason_text: "七天无理由", return_logistics_code: "SF99887766" },
        { shop_order_id: "695900003", aftersale_status_text: "售后关闭", reason_text: "买家撤销申请" },
      ],
    },
  });
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows.find((r) => r.externalOrderId === "695900001")?.stage, "pending_review");
  assert.equal(parsed.rows.find((r) => r.externalOrderId === "695900002")?.stage, "confirmed");
  assert.equal(parsed.rows.find((r) => r.externalOrderId === "695900002")?.returnTrackingNo, "SF99887766");
  assert.deepEqual(parsed.closedOrderIds, ["695900003"]);

  const reportedOutcomes: Array<{ packageId: string; outcome: string }> = [];
  const cancelCalls: Array<{ orderIds: string[]; trackingNo?: string }> = [];
  let cancelMode: "cancelled" | "already_picked_up" = "cancelled";
  const cloud = makeMockCloud({
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.overview": () => ({ aftersaleCases: [{ packageId: "pkg_auto_cancel_1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["695911111"], trackingNo: "ZT_AUTO_01" }] }),
    "admin.confirmDouyinPickupCancelled": (p) => { reportedOutcomes.push({ packageId: String(p.packageId), outcome: String(p.outcome) }); return { ok: true }; },
  });
  const transport = makeTransport({
    async cancelOnlinePostPickup({ externalOrderId, trackingNo }) {
      cancelCalls.push({ orderIds: [externalOrderId], trackingNo });
      return cancelMode === "cancelled"
        ? { outcome: "cancelled", detail: "已取消在线寄件" }
        : { outcome: "already_picked_up", detail: "快递员已揽收" };
    },
  });

  const ws = createWorkstationServer({ transport, cloudClient: cloud });
  try {
    await ws.engine.runOrdersAndStockCruise();
    assert.equal(cancelCalls.length, 1);
    assert.deepEqual(cancelCalls[0]?.orderIds, ["695911111"]);
    assert.deepEqual(reportedOutcomes, [{ packageId: "pkg_auto_cancel_1", outcome: "cancelled" }]);

    cancelMode = "already_picked_up";
    await ws.engine.runOrdersAndStockCruise();
    assert.equal(reportedOutcomes.length, 2);
    assert.equal(reportedOutcomes[1]?.outcome, "already_picked_up");
    assert.ok(ws.engine.getSnapshot().exceptions.some((e) => e.title.includes("已被揽收")));
  } finally {
    await ws.closeTransport(); ws.wsHub.closeAll();
  }
});

test("M12: probeActiveAftersalesFast and L3 self-check fail closed on unrecognized aftersale status", async () => {
  const transport = makeTransport({
    async capturePassiveJson({ pageUrl }) {
      const ok = (url: string, body: unknown) => ({ pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url, status: 200, body }] });
      if (pageUrl.includes("address")) {
        return ok("https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", {
          data: { normal_address_count: 1, address_list: [{ id: "a1", user_name: "D1-ZJ26108-林织巧", is_default: 0, is_send_default: 0 }] },
        });
      }
      if (pageUrl.includes("aftersale")) {
        return ok("https://fxg.jinritemai.com/after_sale/pc/list", {
          data: { items: [{ order_info: { shop_order_id: "6959222220000000001" }, after_sale_info: { aftersale_id: "AS_UNK", after_sale_status_desc: "平台新发明的神秘状态XYZ" } }] },
        });
      }
      return ok(pageUrl, { data: {} });
    },
  });
  const cloud = makeMockCloud({
    "admin.listDoudianDispatchQueue": () => ({
      groups: [{
        weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林织巧",
        packageCount: 1, unscheduledPackageCount: 1, commaOrderIds: "6959222220000000001", unscheduledCommaOrderIds: "6959222220000000001",
      }],
    }),
  });
  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  await assert.rejects(() => driver.probeActiveAftersalesFast(), /Fail-Closed|未识别售后状态/);

  const ws = createWorkstationServer({ transport, cloudClient: cloud, initialConfig: { cloudAdminToken: "tok_test" } });
  try {
    const report = await ws.engine.runSelfCheck({ mode: "light", force: true });
    assert.equal(report.status, "red");
    const item = report.items.find((i) => i.id === "dispatch_refund_collision");
    assert.equal(item?.status, "fail");
    assert.match(item?.summary ?? "", /未识别/);
  } finally {
    await ws.closeTransport(); ws.wsHub.closeAll();
  }

  const badHttpTransport = makeTransport({
    async capturePassiveJson({ pageUrl }) {
      const ok = (url: string, body: unknown) => ({ pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url, status: 200, body }] });
      if (pageUrl.includes("address")) {
        return ok("https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", {
          data: { normal_address_count: 1, address_list: [{ id: "a1", user_name: "D1-ZJ26108-林织巧", is_default: 0, is_send_default: 0 }] },
        });
      }
      if (pageUrl.includes("aftersale")) {
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 502, body: {} }] };
      }
      return ok(pageUrl, { data: {} });
    },
  });
  const wsHttp = createWorkstationServer({ transport: badHttpTransport, cloudClient: cloud, initialConfig: { cloudAdminToken: "tok_test" } });
  try {
    const report = await wsHttp.engine.runSelfCheck({ mode: "light", force: true });
    assert.equal(report.status, "red");
    const item = report.items.find((i) => i.id === "dispatch_refund_collision");
    assert.equal(item?.status, "fail");
    assert.match(item?.summary ?? "", /完整性校验/);
    assert.doesNotMatch(item?.summary ?? "", /未识别/);
  } finally {
    await wsHttp.closeTransport(); wsHttp.wsHub.closeAll();
  }
});

test("Fix1: confirm_once with humanConfirmed submits all clean groups, unconfirmed stops at first, and scheduled confirm_once raises dispatch_ready until confirmed", async () => {
  const groups = [
    makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948123456789000001"] }),
    makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948123456789000002"] }),
  ];
  const seenModes: string[] = [];
  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } }, orders: { code: 0, data: [] }, parcels: { data: [] } }),
    async executeOnlinePostGroup({ input }) {
      seenModes.push(input.mode);
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo);
      return {
        ok: true, firstSnapshot: snap, secondSnapshot: snap,
        submitted: input.mode === "full_auto", awaitingHumanConfirm: input.mode === "confirm_once",
        capturedTrackingNos: input.mode === "full_auto" ? [`YD_${input.weaverNo}`] : [],
      };
    },
  });
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.listDoudianDispatchQueue": () => ({ groups }),
    "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 1 }),
  });

  await withTempDir("wxtz-fix1-", async (tmpDir) => {
    await withWorkstationServer({ dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json"), transport, cloudClient: cloud, initialConfig: { autopilotEnabled: true, autopilotMode: "confirm_once", autoReconcileDaily: false } }, async ({ ws, req }) => {
      const t1531 = Date.parse("2026-12-11T15:31:00+08:00");
      assert.equal((await ws.engine.tickDailySchedule(t1531)).triggered, "dispatch");
      assert.equal(seenModes.length, 0);
      assert.equal(ws.engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_ready").length, 1);

      // Second tick on the same day must not duplicate dispatch_ready or run the driver.
      assert.equal((await ws.engine.tickDailySchedule(t1531 + 60_000)).triggered, "none");
      assert.equal(seenModes.length, 0);
      assert.equal(ws.engine.getSnapshot().exceptions.filter((e) => e.kind === "dispatch_ready").length, 1);

      // Confirming via HTTP with humanConfirmed=true submits all clean weavers and clears dispatch_ready.
      const confirmedHttp = await req("/api/workstation/dispatch", { body: { mode: "confirm_once", humanConfirmed: true } });
      assert.equal(confirmedHttp.status, 200);
      const confirmedJson = (await confirmedHttp.json()) as { data: { dispatchedWeavers: number; awaitingConfirmWeaverId?: string } };
      assert.equal(confirmedJson.data.dispatchedWeavers, 2);
      assert.equal(confirmedJson.data.awaitingConfirmWeaverId, undefined);
      assert.deepEqual(seenModes, ["full_auto", "full_auto"]);
      assert.equal(ws.engine.getSnapshot().exceptions.some((e) => e.kind === "dispatch_ready"), false);

      // Unconfirmed confirm_once continues across all weavers and accumulates awaitingConfirmWeaverIds.
      seenModes.length = 0;
      const unconfirmed = await ws.engine.executeDispatchWave({ mode: "confirm_once" });
      assert.equal(unconfirmed.awaitingConfirmWeaverId, "usr_w1");
      assert.deepEqual(unconfirmed.awaitingConfirmWeaverIds, ["usr_w1", "usr_w2"]);
      assert.deepEqual(seenModes, ["confirm_once", "confirm_once"]);
    });
  });
});

test("Address modal prefill readback accepts nested region inputs and rejects empty or placeholder regions", async () => {
  await withTempDir("wxtz-addr-region-readback-", async (dir) => {
    const capturePath = path.join(dir, "captured-script.js");
    const fakeBin = path.join(dir, "fake-ego.mjs");
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
import fs from "node:fs";
let script = ""; process.stdin.setEncoding("utf8"); for await (const c of process.stdin) script += c;
fs.writeFileSync(${JSON.stringify(capturePath)}, script, "utf8");
const m = /fs\\.writeFileSync\\("([^"]*wxtz-ego-res-[^"]*\\.json)"/.exec(script);
if (m) fs.writeFileSync(m[1], JSON.stringify({ ok: true, readyForSmsInput: true }), "utf8");
`,
      { mode: 0o755 },
    );
    const transport = createEgoCliTransport({ egoBinPath: fakeBin, persistentSession: false, doudianOrigin: "http://127.0.0.1:3905" });
    await withTestBrowserLock((lockToken) => transport.executeAddressModalPrefill({
      input: {
        alias: "D1-ZJ26299-预填演练", contactPhone: "13822001999", province: "浙江省", city: "嘉兴市", district: "南湖区",
        detail: "凌公塘路 299 号 3 单元", smartFillLine: "D1-ZJ26299-预填演练 13822001999 浙江省嘉兴市南湖区凌公塘路 299 号 3 单元",
      },
      locators: loadEffectiveLocators().writers.addressModal,
      lockToken,
    }));
    const script = fs.readFileSync(capturePath, "utf8");
    const m = /const res = await page\.evaluate\(async \(\{ inp, loc \}\) => \{([\s\S]*?)\n\}, \{ inp: INPUT, loc: LOC \}\);/.exec(script);
    assert.ok(m?.[1], "expected page.evaluate body in executeAddressModalPrefill script");
    const evalBody = m[1]!;

    const runModalCheck = async (regionWrapper: { value?: string; innerText: string; childInputValues: string[] }) => {
      class FakeEl {
        value = ""; innerText = ""; textContent = "";
        getBoundingClientRect() { return { width: 120, height: 32 }; }
        dispatchEvent() { return true; }
        focus() {}
        click() {}
        querySelectorAll(_sel: string): FakeEl[] { return []; }
        getAttribute(_name: string): string | null { return null; }
        closest(_sel: string): FakeEl | null { return null; }
      }
      const makeBox = (extra: Record<string, unknown> = {}) => Object.assign(new FakeEl(), extra);
      const nameEl = makeBox(), phoneEl = makeBox(), detailEl = makeBox(), remarkEl = makeBox({ getAttribute: (n: string) => (n === "placeholder" ? "售后备注" : null) }), smsEl = makeBox();
      const childInputs = regionWrapper.childInputValues.map((v) => makeBox({ value: v }));
      const regionDiv = makeBox({ value: regionWrapper.value ?? "", innerText: regionWrapper.innerText, textContent: regionWrapper.innerText, querySelectorAll: (sel: string) => (sel === "input" ? childInputs : []) });
      const modal = makeBox({
        innerText: "新建地址 联系人 详细地址",
        getBoundingClientRect: () => ({ width: 500, height: 400 }),
        querySelector: (sel: string) => {
          if (sel === "#name") return nameEl;
          if (sel === "#phone") return phoneEl;
          if (sel === "#detail") return detailEl;
          if (sel === "#remark") return remarkEl;
          if (sel === "#sms") return smsEl;
          return null;
        },
        querySelectorAll: (sel: string) => (sel.includes("region") ? [regionDiv] : []),
      });
      const fakeDoc = { querySelectorAll: () => [modal] };
      const fakeWin = {
        getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
        HTMLInputElement: FakeEl,
        HTMLTextAreaElement: FakeEl,
      };
      const fn = new Function("document", "window", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Event", "inp", "loc", `return (async () => { ${evalBody} })();`);
      return (await fn(fakeDoc, fakeWin, FakeEl, FakeEl, FakeEl, class { constructor(_t: string, _o?: unknown) {} }, {
        alias: "D1-ZJ26299-预填演练", contactPhone: "13822001999", detail: "凌公塘路 299 号 3 单元", smartFillLine: "",
      }, {
        drawerContainer: "#modal", contactNameInput: "#name", contactPhoneInput: "#phone", detailAddressInput: "#detail",
        aftersaleRemarkInput: "#remark", smsCodeInput: "#sms", smartFillTextarea: "#smart",
      })) as { ok: boolean };
    };

    assert.equal((await runModalCheck({ innerText: "", childInputValues: ["浙江省", "嘉兴市", "南湖区"] })).ok, true);
    assert.equal((await runModalCheck({ innerText: "", childInputValues: ["", "", ""] })).ok, false);
    assert.equal((await runModalCheck({ innerText: "请选择省市区", childInputValues: [] })).ok, false);
  });
});

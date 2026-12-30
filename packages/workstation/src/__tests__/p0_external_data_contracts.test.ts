import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { toOutboundDoudianOrderId } from "@wxtz/shared";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { createHttpDoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { decodeStructuredEgoParams, decodeStructuredEgoParamsFromScript, encodeStructuredEgoParams } from "../ego/egoScriptRunner.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { ONLINE_POST_ORDER_PARSER_JS } from "../ego/inPageSnippets.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import {
  evaluateJsonAddressDeleteLocks,
  mergeDoudianAddressBookResponses,
  mergeDoudianOrderResponses,
  parseDoudianAddressListJson,
  parseDoudianOrderSearchListJson,
  parseDoudianPreviewOnlineJson,
  parseDoudianProductListJson,
  parseDoudianShippingBillJson,
} from "../jsonParsers.ts";
import { callCloudEndpointOnce } from "../server/cloudHttpClient.ts";
import { parseDoudianListingDraftSpec, parseShareWeights, parseWeaverAddressSyncAction } from "../server/httpRouteHandlers.ts";
import { DispatchWalStuckError, saveDispatchCheckpoints } from "../stateStore.ts";
import { createFakeEgoBin, makeAftersaleJson, makeCaptureByRoute, makeMockCloud, makeTransport, withTempDir, withTestBrowserLock } from "./_helpers.ts";

void test("P0-5.1: parseDoudianShippingBillJson enforces strict Fail-Closed unit contract across number and string payloads", () => {
  const bareRes = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "bare_num", logisticsNo: "YD_BARE_NUM", settlementAmount: 1200 },
        { id: "bare_str", logisticsNo: "YD_BARE_STR", settlementAmount: "1200" },
        { id: "bare_neg_num", logisticsNo: "YD_BARE_NEG_NUM", settlementAmount: -300 },
        { id: "bare_neg_str", logisticsNo: "YD_BARE_NEG_STR", settlementAmount: "-300" },
        { id: "bad_unit", logisticsNo: "YD_BAD_UNIT", settlementAmount: 1200, amountUnit: "jiao" },
        { id: "fen_decimal_num", logisticsNo: "YD_FEN_DEC_NUM", settlementAmount: 12.5, amountUnit: "fen" },
        { id: "fen_decimal_str", logisticsNo: "YD_FEN_DEC_STR", settlementAmount: "12.5", amountUnit: "fen" },
      ],
    },
  });
  assert.equal(bareRes.bills.length, 0);
  assert.equal(bareRes.errors.length, 7);
  assert.match(bareRes.errors[0] ?? "", /YD_BARE_NUM.*缺少显式单位/);
  assert.match(bareRes.errors[1] ?? "", /YD_BARE_STR.*缺少显式单位/);
  assert.match(bareRes.errors[4] ?? "", /YD_BAD_UNIT.*非法金额单位/);

  const explicitRes = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "fen_num", logisticsNo: "YD_FEN_NUM", settlementAmount: 1200, amountUnit: "fen" },
        { id: "fen_str", logisticsNo: "YD_FEN_STR", settlementAmount: "1200", amountUnit: "fen" },
        { id: "yuan_num", logisticsNo: "YD_YUAN_NUM", settlementAmount: 1200, amountUnit: "yuan" },
        { id: "yuan_str", logisticsNo: "YD_YUAN_STR", settlementAmount: "1200", amountUnit: "yuan" },
        { id: "dec_pos", logisticsNo: "YD_DEC_POS", settlementAmount: "3.39" },
        { id: "dec_neg", logisticsNo: "YD_DEC_NEG", settlementAmount: "-1.20" },
        { id: "yuan_consistent", logisticsNo: "YD_CONSISTENT", settlementAmount: 300, amountUnit: "fen", settlementAmountYuan: "3" },
      ],
    },
  });
  assert.deepEqual(explicitRes.errors, []);
  const byTrack = new Map(explicitRes.bills.map((b) => [b.trackingNo, b.totalCostFen]));
  assert.equal(byTrack.get("YD_FEN_NUM"), 1200);
  assert.equal(byTrack.get("YD_FEN_STR"), 1200);
  assert.equal(byTrack.get("YD_YUAN_NUM"), 120000);
  assert.equal(byTrack.get("YD_YUAN_STR"), 120000);
  assert.equal(byTrack.get("YD_DEC_POS"), 339);
  assert.equal(byTrack.get("YD_DEC_NEG"), -120);
  assert.equal(byTrack.get("YD_CONSISTENT"), 300);

  const conflictRes = parseDoudianShippingBillJson({
    data: {
      list: [
        { id: "conflict_1", logisticsNo: "YD_CONFLICT_1", settlementAmount: 500, amountUnit: "fen", settlementAmountYuan: "3" },
        { id: "conflict_2", logisticsNo: "YD_CONFLICT_2", settlementAmount: "3.00", amountUnit: "fen", settlementAmountYuan: "3" },
      ],
    },
  });
  assert.equal(conflictRes.bills.length, 0);
  assert.equal(conflictRes.errors.length, 2);
  assert.match(conflictRes.errors[0] ?? "", /YD_CONFLICT_1.*冲突/);
  assert.match(conflictRes.errors[1] ?? "", /YD_CONFLICT_2.*冲突/);
});

void test("P0-5.2: multi-item orders forbid fabricated _1/_2 child IDs and pullOrdersAndAftersales commits refunds before throwing Fail-Closed", async () => {
  const receiver = { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } };

  // 1. Missing item_order_id on multi-item order
  const missingRes = parseDoudianOrderSearchListJson({
    data: [{
      shop_order_id: "6960000000000001000",
      order_status: 2,
      pay_amount: 11600,
      receiver_info: receiver,
      product_item: [
        { merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
        { merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
      ],
    }],
  });
  assert.deepEqual(missingRes.rows, []);
  assert.equal(missingRes.skippedMissingChildIdCount, 1);
  assert.deepEqual(missingRes.missingChildIdOrderIds, ["6960000000000001000"]);

  // 2. item_order_id === shop_order_id on multi-item order
  const sameAsParentRes = parseDoudianOrderSearchListJson({
    data: [{
      shop_order_id: "6960000000000002000",
      order_status: 2,
      pay_amount: 11600,
      receiver_info: receiver,
      product_item: [
        { item_order_id: "6960000000000002000", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
        { item_order_id: "6960000000000002002", merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
      ],
    }],
  });
  assert.deepEqual(sameAsParentRes.rows, []);
  assert.equal(sameAsParentRes.skippedMissingChildIdCount, 1);
  assert.deepEqual(sameAsParentRes.missingChildIdOrderIds, ["6960000000000002000"]);

  // 3. Duplicate item_order_id across two items
  const dupChildRes = parseDoudianOrderSearchListJson({
    data: [{
      shop_order_id: "6960000000000003000",
      order_status: 2,
      pay_amount: 11600,
      receiver_info: receiver,
      product_item: [
        { item_order_id: "6960000000000003001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
        { item_order_id: "6960000000000003001", merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
      ],
    }],
  });
  assert.deepEqual(dupChildRes.rows, []);
  assert.equal(dupChildRes.skippedMissingChildIdCount, 1);
  assert.deepEqual(dupChildRes.missingChildIdOrderIds, ["6960000000000003000"]);

  // 4. Valid distinct item_order_id parses cleanly
  const validRes = parseDoudianOrderSearchListJson({
    data: [{
      shop_order_id: "6960000000000004000",
      order_status: 2,
      pay_amount: 11600,
      receiver_info: receiver,
      product_item: [
        { item_order_id: "6960000000000004001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
        { item_order_id: "6960000000000004002", merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
      ],
    }],
  });
  assert.equal(validRes.skippedMissingChildIdCount, undefined);
  assert.deepEqual(
    validRes.rows.map((r) => [r.externalOrderId, r.parentExternalOrderId]),
    [
      ["6960000000000004001", "6960000000000004000"],
      ["6960000000000004002", "6960000000000004000"],
    ],
  );

  // 5. mergeDoudianOrderResponses aggregates counts & deduplicates parent IDs
  const merged = mergeDoudianOrderResponses([
    {
      body: {
        data: [{
          shop_order_id: "6960000000000005000",
          order_status: 2,
          pay_amount: 11600,
          receiver_info: receiver,
          product_item: [
            { merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
            { merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
          ],
        }],
      },
    },
    {
      body: {
        data: [{
          shop_order_id: "6960000000000005000",
          order_status: 2,
          pay_amount: 11600,
          receiver_info: receiver,
          product_item: [
            { merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
            { merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
          ],
        }],
      },
    },
  ]);
  assert.equal(merged.skippedMissingChildIdCount, 2);
  assert.deepEqual(merged.missingChildIdOrderIds, ["6960000000000005000"]);

  // 6. pullOrdersAndAftersales commits refundRows first and throws Fail-Closed without committing orderRows
  const commitCalls: Array<{ orderRows?: unknown[]; refundRows?: Array<{ externalOrderId: string }>; autoDispatchNow?: boolean }> = [];
  const cloud = makeMockCloud({
    "admin.getOrderFulfillmentCard": () => ({ found: false }),
    "admin.commitDouyinCsv": (p) => {
      commitCalls.push(p as (typeof commitCalls)[number]);
      return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
    },
  });
  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({
      orders: {
        total: 2,
        data: [
          {
            shop_order_id: "6960000000000006000",
            order_status: 2,
            pay_amount: 5800,
            receiver_info: receiver,
            product_item: [{ item_order_id: "6960000000000006001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
          },
          {
            shop_order_id: "6960000000000007000",
            order_status: 2,
            pay_amount: 11600,
            receiver_info: receiver,
            product_item: [
              { merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
              { merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 },
            ],
          },
        ],
      },
      aftersales: {
        code: 0,
        data: {
          total: 1,
          items: [makeAftersaleJson("6960000000000009999", "退款中")],
        },
      },
    }),
  });
  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  const pullRes = await driver.pullOrdersAndAftersales();
  assert.equal(pullRes.ordersCount, 1, "healthy order 6001 must still be admitted while poison order 7000 is isolated");
  assert.deepEqual(pullRes.isolatedOrderIds, ["6960000000000007000"]);
  assert.equal(commitCalls.length, 2, "refundRows commit first, followed by healthy orderRows chunk");
  assert.equal(commitCalls[0]?.refundRows?.[0]?.externalOrderId, "6960000000000009999");
  assert.equal(commitCalls[0]?.autoDispatchNow, false);
  assert.deepEqual(
    ((commitCalls[1]?.orderRows as Array<{ externalOrderId: string }>) ?? []).map((r) => r.externalOrderId),
    ["6960000000000006001"],
    "only healthy order 6001 is committed; bad multi-item order 7000 is isolated",
  );
});

void test("P0-5.3: orders export script in node:vm fails closed when /order/torder/export omits task_id and never touches /order/torder/exportHistory", async () => {
  const snippet = buildExportTriggerScriptSnippet({
    reportKind: "orders",
    startSec: 1_760_000_000,
    endSec: 1_760_100_000,
    saveDir: "/tmp",
    maxPollTries: 1,
    pollDelayMs: 0,
  });

  const calledUrls: string[] = [];
  const fakeFetch = async (rawUrl: string) => {
    const url = String(rawUrl);
    calledUrls.push(url);
    const makeJsonResp = (body: unknown) => {
      const jsonText = JSON.stringify(body);
      return {
        status: 200,
        redirected: false,
        url,
        headers: { get: (k: string) => (k.toLowerCase() === "content-type" ? "application/json" : null) },
        text: async () => jsonText,
        json: async () => body,
        arrayBuffer: async () => new TextEncoder().encode(jsonText).buffer,
      };
    };
    if (url.includes("/order/torder/checkIsAllowExport")) {
      return makeJsonResp({ code: 0, data: { is_allow: true } });
    }
    if (url.includes("/order/torder/exportHistory/downloadfile")) {
      throw new Error("Should never download stale export task");
    }
    if (url.includes("/order/torder/exportHistory")) {
      return makeJsonResp({
        code: 0,
        data: { task_list: [{ task_id: "OLD_STALE_TASK_999", status: 2 }] },
      });
    }
    if (url.includes("/order/torder/export")) {
      return makeJsonResp({ code: 0, data: {} });
    }
    if (url.includes("/order/torder/queryDownloadStatus")) {
      return makeJsonResp({ code: 0, data: [{ task_id: "OLD_STALE_TASK_999", status: 2 }] });
    }
    return makeJsonResp({ code: 0, data: {} });
  };

  const fakeWindow: Record<string, unknown> = {
    fetch: fakeFetch,
    location: { href: "https://fxg.jinritemai.com/ffa/morder/order/export", origin: "https://fxg.jinritemai.com" },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, Math.min(ms ?? 1, 5)),
    clearTimeout,
    setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms ?? 50),
    clearInterval,
  };
  fakeWindow.window = fakeWindow;

  const sandbox = vm.createContext({
    window: fakeWindow,
    globalThis: fakeWindow,
    document: { querySelectorAll: () => [], body: { innerText: "" } },
    location: fakeWindow.location,
    localStorage: { getItem: () => null },
    setTimeout: fakeWindow.setTimeout,
    clearTimeout,
    setInterval: fakeWindow.setInterval,
    clearInterval,
    AbortController,
    btoa: (s: string) => Buffer.from(s, "binary").toString("base64"),
    TextDecoder,
    TextEncoder,
    Uint8Array,
    URL,
    Date,
    Promise,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    RegExp,
    encodeURIComponent,
  });

  const result = (await vm.runInContext(snippet, sandbox)) as {
    ok: boolean;
    status: string;
    taskId?: string;
    reason?: string;
  };

  assert.equal(result.ok, false);
  assert.equal(result.status, "failed");
  assert.equal(result.taskId, undefined);
  assert.match(result.reason ?? "", /订单导出未返回 task_id/);
  assert.equal(
    calledUrls.some((u) => u.includes("/order/torder/exportHistory")),
    false,
    "/order/torder/exportHistory must NEVER be fetched",
  );
  assert.equal(
    calledUrls.some((u) => u.includes("OLD_STALE_TASK_999")),
    false,
    "OLD_STALE_TASK_999 must NEVER be polled or downloaded",
  );
});

void test("P0-4: reconcilePendingDispatchWal preserves separate stuck entries per checkpointKey for the same weaver", async () => {
  await withTempDir("wxtz-p0-wal-key-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    saveDispatchCheckpoints(walPath, [
      {
        checkpointKey: "dispatch:usr_w1:wave_a",
        weaverId: "usr_w1",
        weaverNo: "ZJ26108",
        targetOrderIds: ["6960000000000010001"],
        status: "submitting",
        updatedAt: Date.now() - 60_000,
      },
      {
        checkpointKey: "dispatch:usr_w1:wave_b",
        weaverId: "usr_w1",
        weaverNo: "ZJ26108",
        targetOrderIds: ["6960000000000010002"],
        status: "submitting",
        updatedAt: Date.now() - 50_000,
      },
    ]);

    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.importDouyinLogistics": () => ({ pickupScheduledUpdated: 0 }),
    });
    const transport = makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        parcels: { code: 0, data: { list: [] } },
        aftersales: { code: 0, data: { items: [], total: 0 } },
      }),
    });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });

    let caught: unknown;
    try {
      await driver.executeDispatchWave({ mode: "full_auto" });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof DispatchWalStuckError, "Expected DispatchWalStuckError");
    assert.equal(caught.entries.length, 2, "Two distinct checkpoints of the same weaver must NOT collapse into one entry");
    assert.deepEqual(
      caught.entries.map((e) => ({ checkpointKey: e.checkpointKey, orderIds: e.orderIds })),
      [
        { checkpointKey: "dispatch:usr_w1:wave_a", orderIds: ["6960000000000010001"] },
        { checkpointKey: "dispatch:usr_w1:wave_b", orderIds: ["6960000000000010002"] },
      ],
    );
  });
});

void test("Blocker #4: address delete preflight fails closed on missing operation_pre_check_info or missing total count metadata", () => {
  // 1. Missing operation_pre_check_info -> canDeleteByPlatform=false & Lock 2 fails
  const bookMissingPrecheck = parseDoudianAddressListJson({
    data: {
      normal_address_count: 1,
      address_list: [
        { id: "addr_no_pre", user_name: "D1-ZJ26201-林姨", mobile: "13800002201", is_default: 0, is_send_default: 0 },
      ],
    },
  });
  assert.equal(bookMissingPrecheck.addresses[0]?.canDeleteByPlatform, false);
  assert.equal(bookMissingPrecheck.normalAddressCountKnown, true);
  const lockMissingPre = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26201", inFlightPackageCount: 0, book: bookMissingPrecheck });
  assert.equal(lockMissingPre.safeToDelete, false);
  assert.equal(lockMissingPre.locks.find((l) => l.lockNo === 2)?.passed, false);
  assert.match(lockMissingPre.locks.find((l) => l.lockNo === 2)?.detail ?? "", /缺少 operation_pre_check_info\.can_delete 显式许可/);

  // 2. Missing normal_address_count and total -> normalAddressCountKnown=false & Lock 3 fails (direct + merged)
  const bookMissingCount = parseDoudianAddressListJson({
    data: {
      address_list: [
        { id: "addr_no_cnt", user_name: "D1-ZJ26202-王姨", mobile: "13800002202", is_default: 0, is_send_default: 0, operation_pre_check_info: { can_delete: true } },
      ],
    },
  });
  assert.equal(bookMissingCount.normalAddressCountKnown, false);
  assert.equal(bookMissingCount.addresses[0]?.canDeleteByPlatform, true);
  const lockMissingCount = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26202", inFlightPackageCount: 0, book: bookMissingCount });
  assert.equal(lockMissingCount.safeToDelete, false);
  assert.equal(lockMissingCount.locks.find((l) => l.lockNo === 3)?.passed, false);
  assert.match(lockMissingCount.locks.find((l) => l.lockNo === 3)?.detail ?? "", /缺少 normal_address_count\/total/);

  const mergedMissingCount = mergeDoudianAddressBookResponses([
    {
      url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1",
      body: {
        data: {
          address_list: [
            { id: "addr_no_cnt", user_name: "D1-ZJ26202-王姨", mobile: "13800002202", is_default: 0, is_send_default: 0, operation_pre_check_info: { can_delete: true } },
          ],
        },
      },
    },
  ]);
  assert.equal(mergedMissingCount.normalAddressCountKnown, false);
  assert.equal(evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26202", inFlightPackageCount: 0, book: mergedMissingCount }).safeToDelete, false);

  // 3. Explicit operation_pre_check_info.can_delete=true + normal_address_count=1 + inFlightPackageCount=0 -> safeToDelete=true
  const bookExplicitOk = parseDoudianAddressListJson({
    data: {
      normal_address_count: 1,
      address_list: [
        { id: "addr_ok", user_name: "D1-ZJ26203-张姨", mobile: "13800002203", is_default: 0, is_send_default: 0, operation_pre_check_info: { can_delete: true } },
      ],
    },
  });
  assert.equal(bookExplicitOk.normalAddressCountKnown, true);
  assert.equal(bookExplicitOk.addresses[0]?.canDeleteByPlatform, true);
  const lockOk = evaluateJsonAddressDeleteLocks({ targetWeaverNo: "ZJ26203", inFlightPackageCount: 0, book: bookExplicitOk });
  assert.equal(lockOk.safeToDelete, true);
  assert.equal(lockOk.targetAddressId, "addr_ok");
});

void test("Blocker #5: live dispatch rejects synthetic child IDs in parseOnlinePostOrders and blocks sendcheck when real item_order_id is missing", async () => {
  // 1. VM-compiled parseOnlinePostOrders rejects legacy `${shopOrderId}_1` target & multi-SKU missing item_order_id
  const compiled = vm.runInNewContext(
    `${ONLINE_POST_ORDER_PARSER_JS}\n({ parseOnlinePostOrders })`,
    { globalThis: {} },
  ) as {
    parseOnlinePostOrders: (
      body: unknown,
      targetSet: Set<string>,
      knownRefundSet: Set<string> | null,
      includeContactInFp?: boolean,
    ) => { matchedOrders: unknown[]; selectedOrderIds: string[]; riskAlerts: string[] };
  };

  const parentId = "6965000000000001000";
  const syntheticRes = compiled.parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [{ aftersale_status: 0 }],
      }],
    },
    new Set([`${parentId}_1`]),
    new Set(),
    true,
  );
  assert.deepEqual([...syntheticRes.selectedOrderIds], []);
  assert.equal(syntheticRes.matchedOrders.length, 0);
  assert.ok(syntheticRes.riskAlerts.length > 0);
  assert.match(syntheticRes.riskAlerts[0] ?? "", /历史合成子单号.*Fail-Closed/);

  const multiMissingCidRes = compiled.parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [{ aftersale_status: 0 }, { aftersale_status: 0 }],
      }],
    },
    new Set([parentId]),
    new Set(),
    true,
  );
  assert.deepEqual([...multiMissingCidRes.selectedOrderIds], []);
  assert.equal(multiMissingCidRes.matchedOrders.length, 0);
  assert.ok(multiMissingCidRes.riskAlerts.length > 0);
  assert.match(multiMissingCidRes.riskAlerts[0] ?? "", /缺少唯一真实子订单号.*Fail-Closed/);

  // 2. executeOnlinePostGroup against mock HTTP server blocks in Phase 1 and NEVER sends /api/order/sendcheck
  const sendCheckPayloads: unknown[] = [];
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" });
    if (url.pathname === "/api/order/getPackageConfig") {
      res.end(JSON.stringify({ code: 0, package_config: { config_value: JSON.stringify({ auto_combine: false }) } }));
      return;
    }
    if (url.pathname === "/api/order/searchlist") {
      res.end(JSON.stringify({
        code: 0,
        total: 1,
        data: [{
          shop_order_id: parentId,
          order_status: 2,
          receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市", detail: "西湖区" } },
          product_item: [{ aftersale_status: 0 }],
        }],
      }));
      return;
    }
    if (url.pathname === "/shopuser/tshopuser/getAfterSaleList") {
      res.end(JSON.stringify({
        code: 0,
        total: 1,
        data: {
          address_list: [{ address_id: "addr_1", user_name: "D1-ZJ26108-林姨", mobile: "13800001111", province_name: "浙江省", city_name: "杭州市", detail: "西湖路1号" }],
        },
      }));
      return;
    }
    if (url.pathname === "/api/order/sendcheck") {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        sendCheckPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.end(JSON.stringify({ code: 0, data: {} }));
      });
      return;
    }
    res.end(JSON.stringify({ code: 0, data: {} }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  try {
    const port = (srv.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;
    await withTempDir("wxtz-blocker5-sendcheck-", async (dir) => {
      const egoBin = createFakeEgoBin(
        dir,
        "fake-ego-b5.mjs",
        `
import vm from "node:vm";
let src = "";
for await (const chunk of process.stdin) src += chunk.toString("utf8");
const origin = ${JSON.stringify(origin)};
let curUrl = origin + "/ffa/morder/logistics/online-post";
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
const task = {
  pages: async () => [page],
  tabs: async () => [{ page }],
  adopt: async (p) => p,
  finish: async () => {},
};
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runner = new AsyncFunction("listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", src);
await runner(async () => [], async () => task, async () => task, async () => task);
`,
      );
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false, rateBudget: { maxPer10s: 200, maxPer60s: 600 } });
      const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          doudianAddressAlias: "D1-ZJ26108-林姨",
          targetOrderIds: [toOutboundDoudianOrderId(parentId)],
          primaryCarrier: "韵达快递",
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          knownRefundedOrderIds: [],
          mode: "full_auto",
        },
        locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
        lockToken,
      }));
      assert.equal(res.submitted, false);
      assert.equal(sendCheckPayloads.length, 0, "/api/order/sendcheck MUST NOT be called when real item_order_id/sku_order_id is missing");
      assert.ok(res.firstSnapshot.blockingAlerts.some((a) => /缺少真实子订单号.*Fail-Closed/.test(a)));
    });
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

void test("Gap C: strict numeric parsers reject present-and-illegal quantities, prices, and stock instead of clamping", () => {
  const receiver = { post_receiver: "周*", post_tel: "138****9999", post_addr: { province: "浙江省", city: "杭州市" } };

  // 1. parseDoudianOrderSearchListJson rejects illegal combo_num & pay_amount atomically per parent order
  const badOrdersPayload = {
    data: [
      { shop_order_id: "6966000000000000001", order_status: 2, pay_amount: 5800, receiver_info: receiver, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 0, pay_amount: 5800 }] },
      { shop_order_id: "6966000000000000002", order_status: 2, pay_amount: 5800, receiver_info: receiver, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: -2, pay_amount: 5800 }] },
      { shop_order_id: "6966000000000000003", order_status: 2, pay_amount: 5800, receiver_info: receiver, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: "abc", pay_amount: 5800 }] },
      { shop_order_id: "6966000000000000004", order_status: 2, pay_amount: -100, receiver_info: receiver, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }] },
      { shop_order_id: "6966000000000000005", order_status: 2, pay_amount: "NaN", receiver_info: receiver, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1 }] },
      // Multi-item atomic rejection: item #1 is valid, item #2 has illegal pay_amount
      {
        shop_order_id: "6966000000000000006",
        order_status: 2,
        pay_amount: 11600,
        receiver_info: receiver,
        product_item: [
          { item_order_id: "6966000000000000061", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 },
          { item_order_id: "6966000000000000062", merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: -100 },
        ],
      },
    ],
  };
  const badOrders = parseDoudianOrderSearchListJson(badOrdersPayload);
  assert.deepEqual(badOrders.rows, []);
  assert.equal(badOrders.skippedInvalidFieldCount, 6);
  assert.deepEqual(badOrders.invalidFieldOrderIds, [
    "6966000000000000001",
    "6966000000000000002",
    "6966000000000000003",
    "6966000000000000004",
    "6966000000000000005",
    "6966000000000000006",
  ]);
  const mergedBad = mergeDoudianOrderResponses([{ body: badOrdersPayload }]);
  assert.equal(mergedBad.skippedInvalidFieldCount, 6);
  assert.equal(mergedBad.invalidFieldOrderIds?.length, 6);

  // 2. parseDoudianPreviewOnlineJson returns null when stock_num is missing, negative, float, or non-numeric
  for (const badSku of [
    { id: "sku_missing", code: "TZ-SASA-01", price: 5800 },
    { id: "sku_neg", code: "TZ-SASA-01", stock_num: -5, price: 5800 },
    { id: "sku_float", code: "TZ-SASA-01", stock_num: 1.5, price: 5800 },
    { id: "sku_str", code: "TZ-SASA-01", stock_num: "oops", price: 5800 },
  ]) {
    assert.equal(
      parseDoudianPreviewOnlineJson({ data: { product_id: "385800001111", req_token: "tok_1", spec_prices: [badSku] } }),
      null,
      `Expected null for invalid previewOnline SKU ${badSku.id}`,
    );
  }
  const okPreview = parseDoudianPreviewOnlineJson({
    data: { product_id: "385800001111", req_token: "tok_1", spec_prices: [{ id: "sku_ok", code: "TZ-SASA-01", stock_num: 0, price: 5800 }] },
  });
  assert.equal(okPreview?.skus[0]?.stockNum, 0);

  // 3. parseDoudianProductListJson drops corrupted negative/non-numeric stock or price items while keeping valid ones
  const products = parseDoudianProductListJson({
    data: [
      { product_id: "p_bad_neg", name: "负库存", out_product_id: "TZ-BAD-01", stock_num: -3, discount_price: 5800 },
      { product_id: "p_bad_str", name: "非数字库存", out_product_id: "TZ-BAD-02", stock_num: "oops", discount_price: 5800 },
      { product_id: "p_bad_sku", name: "子SKU坏库存", out_product_id: "TZ-BAD-03", stock_num: 5, skus: [{ id: "s1", stock_num: -1, price: 5800 }] },
      { product_id: "p_ok", name: "正常商品", out_product_id: "TZ-OK-01", stock_num: 7, market_price: 6800, discount_price: 5800 },
    ],
  });
  assert.deepEqual(products.map((p) => [p.productId, p.stockNum]), [["p_ok", 7]]);
});

void test("BP14-C6: OpenAPI, cloud HTTP, route parsers, and structured ego params enforce runtime boundary contracts", async () => {
  const oaNoData = createHttpDoudianOpenApiTransport(
    { appKey: "k", appSecret: "s", accessToken: "t", baseUrl: "https://example.invalid" },
    async () => new Response(JSON.stringify({ err_no: 0, message: "ok" }), { status: 200 }),
  );
  await assert.rejects(() => oaNoData.call("order.searchList", {}), /Doudian OpenAPI order\.searchList 响应缺少 data 字段/);
  const oaNoDataJsonFallback = createHttpDoudianOpenApiTransport(
    { appKey: "k", appSecret: "s", accessToken: "t", baseUrl: "https://example.invalid" },
    (async () => ({ ok: true, status: 200, json: async () => ({ err_no: 0, data: undefined }) })) as unknown as typeof fetch,
  );
  await assert.rejects(() => oaNoDataJsonFallback.call("order.searchList", {}), /缺少 data 字段/);
  const oaNullAck = createHttpDoudianOpenApiTransport(
    { appKey: "k", appSecret: "s", accessToken: "t", baseUrl: "https://example.invalid" },
    async () => new Response(JSON.stringify({ err_no: 0, data: null }), { status: 200 }),
  );
  assert.equal(await oaNullAck.call("sku.syncStockBatch", {}), null);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ foo: "bar" }), { status: 200, headers: { "Content-Type": "application/json" } });
    await assert.rejects(
      () => callCloudEndpointOnce("http://127.0.0.1:9/wxtz-api", "tok", "admin.getSettingsSnapshot", {}),
      /Cloud HTTP 200: invalid envelope missing boolean ok/,
    );
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, data: {} }), { status: 500, headers: { "Content-Type": "application/json" } });
    await assert.rejects(
      () => callCloudEndpointOnce("http://127.0.0.1:9/wxtz-api", "tok", "admin.getSettingsSnapshot", {}),
      /contradictory ok=true/,
    );
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, code: 123, message: { bad: 1 }, data: { n: 1 } }), { status: 200 });
    assert.deepEqual(await callCloudEndpointOnce("http://127.0.0.1:9/wxtz-api", "tok", "admin.getSettingsSnapshot", {}), { ok: true, data: { n: 1 } });
  } finally {
    globalThis.fetch = origFetch;
  }

  const addrOk = parseWeaverAddressSyncAction({ kind: "prefill_new", weaverId: " u1 ", weaverNo: " ZJ01 ", alias: " D1-ZJ01 ", contactPhone: "138", extraIgnored: true });
  assert.equal(addrOk.ok, true);
  if (addrOk.ok && addrOk.action.kind === "prefill_new") {
    assert.equal(addrOk.action.weaverId, "u1");
    assert.equal("extraIgnored" in addrOk.action, false);
  }
  assert.equal(parseShareWeights({ "TZ-1": -1 }).ok, false);
  assert.equal(parseShareWeights({ "TZ-1": "10" }).ok, false);
  assert.deepEqual(parseShareWeights({ "TZ-1": 60 }), { ok: true, value: { "TZ-1": 60 } });

  const baseSpec = {
    skuCode: "TZ-SASA-01",
    title: "手工钩织包包挂件礼物",
    shipMode: { kind: "spot", hours: 48 },
    publishAction: "save_draft",
    skus: [{ skuCode: "TZ-SASA-01", priceFen: 5800, initialSafeStock: 2 }],
  };
  assert.equal(parseDoudianListingDraftSpec({ ...baseSpec, shipMode: undefined }).ok, false);
  assert.equal(parseDoudianListingDraftSpec({ ...baseSpec, shipMode: { kind: "spot", hours: 72 } }).ok, false);
  assert.equal(parseDoudianListingDraftSpec({ ...baseSpec, publishAction: "force_publish" }).ok, false);
  assert.equal(parseDoudianListingDraftSpec({ ...baseSpec, skus: [null] }).ok, false);
  assert.equal(parseDoudianListingDraftSpec({ ...baseSpec, mainImagePaths: [123] }).ok, false);
  const specOk = parseDoudianListingDraftSpec(baseSpec);
  assert.equal(specOk.ok, true);
  if (specOk.ok) assert.deepEqual([specOk.spec.templateProductId, specOk.spec.mainImagePaths], ["", []]);

  assert.throws(() => decodeStructuredEgoParams("not!valid!b64"), /STRUCTURED_EGO_PARAMS_INVALID/);
  assert.throws(() => decodeStructuredEgoParams(Buffer.from("{bad", "utf8").toString("base64")), /STRUCTURED_EGO_PARAMS_INVALID/);
  const goodB64 = encodeStructuredEgoParams({ count: 2 });
  assert.throws(
    () => decodeStructuredEgoParams(goodB64, (v) => { throw new Error(`bad:${String(v)}`); }),
    /bad:/,
  );
  assert.deepEqual(
    decodeStructuredEgoParamsFromScript(`;{\nconst __P = ((b)=>b)("${goodB64}");\n}\n`, (v) => v),
    { count: 2 },
  );
});


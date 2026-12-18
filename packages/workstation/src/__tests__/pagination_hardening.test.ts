import assert from "node:assert/strict";
import test from "node:test";
import { toOutboundDoudianOrderId } from "@wxtz/shared";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { DOUDIAN_DIRECT_REQUEST_JS, META_PARSER_JS } from "../ego/inPageSnippets.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { createFakeEgoBin, makeCapture, makeMockCloud, makeTransport, withTempDir, withTestBrowserLock } from "./_helpers.ts";

const TWIN_DOUDIAN = "http://127.0.0.1:3899";

test("[PG-1] DoudianOpenApiDriver paginates address.list, logistics.trackNoRouteDetail, and order.getSettleBillDetailV3 and fails closed on truncation", async () => {
  const seenCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const makeDriver = (transport: DoudianOpenApiTransport, cloud = makeMockCloud({})) =>
    new DoudianOpenApiDriver({
      config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
      transport,
      cloud,
    });

  // 1) address.list merges page 1 + page 2 and detects page 2 match and cross-page duplicates
  const addrDriver = makeDriver({
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      seenCalls.push({ method, params });
      if (method === "address.list") {
        if (params.page_no === 1) {
          return {
            addresses: [
              { id: "a1", user_name: "D1-ZJ26101-张姨", is_default: 0, is_send_default: 0 },
              { id: "a2", user_name: "D1-ZJ26108-林姨", is_default: 0, is_send_default: 0 },
            ],
            total: 4,
            has_more: true,
          } as T;
        }
        return {
          addresses: [
            { id: "a3", user_name: "D1-ZJ26109-王姨", is_default: 0, is_send_default: 0 },
            { id: "a4", user_name: "D1-ZJ26108-林姨备用", is_default: 0, is_send_default: 0 },
          ],
          total: 4,
          has_more: false,
        } as T;
      }
      return {} as T;
    },
  });

  // Page 2 unique match passes Lock 3
  const page2Match = await addrDriver.prepareWeaverAddressSync({
    kind: "verify_delete_3locks",
    weaverNo: "ZJ26109",
    inFlightPackageCount: 0,
  });
  assert.equal(page2Match.safeToDelete, true);
  assert.equal(seenCalls.filter((c) => c.method === "address.list").length, 2);
  assert.equal(seenCalls[0]?.params.page_no, 1);
  assert.equal(seenCalls[0]?.params.page_size, 100);
  assert.equal(seenCalls[1]?.params.page_no, 2);

  // Cross-page duplicate (a2 on page 1 + a4 on page 2) fails Lock 3
  const dupMatch = await addrDriver.prepareWeaverAddressSync({
    kind: "verify_delete_3locks",
    weaverNo: "ZJ26108",
    inFlightPackageCount: 0,
  });
  assert.equal(dupMatch.safeToDelete, false);
  assert.equal(dupMatch.locks?.[2]?.passed, false);
  assert.match(dupMatch.locks?.[2]?.detail ?? "", /命中 2 条/);

  // Truncated address.list fails closed
  const truncAddrDriver = makeDriver({
    async call<T>(_method: string, params: Record<string, unknown>): Promise<T> {
      if (params.page_no === 1) {
        return { addresses: [{ id: "a1", user_name: "D1-ZJ26101-张姨", is_default: 0, is_send_default: 0 }], total: 5 } as T;
      }
      return { addresses: [], total: 5 } as T;
    },
  });
  await assert.rejects(
    () => truncAddrDriver.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26101", inFlightPackageCount: 0 }),
    /OpenAPI 地址库分页不完整/,
  );

  // 2) logistics.trackNoRouteDetail & order.getSettleBillDetailV3 merge page 1 + page 2
  const uploadedRows: unknown[] = [];
  const uploadedBills: unknown[] = [];
  const cloud = makeMockCloud({
    "admin.importDouyinLogistics": (p) => {
      uploadedRows.push(...(p.rows as unknown[]));
      return { shippedUpdated: 1, signedUpdated: 1 };
    },
    "admin.reconcileDouyinShippingBills": (p) => {
      uploadedBills.push(...(p.bills as unknown[]));
      return { updatedCount: (p.bills as unknown[]).length, notFoundTrackingNos: [] };
    },
  });
  const reconcileDriver = makeDriver(
    {
      async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === "logistics.trackNoRouteDetail") {
          if (params.page_no === 1) {
            return { rows: [{ externalOrderId: "ORD1", trackingNo: "TRK1", pickedUpAtMs: 1000 }], total: 2 } as T;
          }
          return { rows: [{ externalOrderId: "ORD2", trackingNo: "TRK2", pickedUpAtMs: 1000, signedAtMs: 2000 }], total: 2 } as T;
        }
        if (method === "order.getSettleBillDetailV3") {
          if (params.page_no === 1) {
            return { bills: [{ trackingNo: "TRK1", totalCostFen: 350, billKey: "b1" }], has_more: true } as T;
          }
          return { bills: [{ trackingNo: "TRK2", totalCostFen: 420, billKey: "b2" }], has_more: false } as T;
        }
        return {} as T;
      },
    },
    cloud,
  );
  const rec = await reconcileDriver.reconcileParcelsAndBills();
  assert.equal(uploadedRows.length, 2);
  assert.equal(uploadedBills.length, 2);
  assert.equal(rec.billsReconciled, 2);

  // Truncated logistics fails closed
  const truncLogDriver = makeDriver({
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method === "logistics.trackNoRouteDetail") {
        if (params.page_no === 1) return { rows: [{ externalOrderId: "ORD1", trackingNo: "TRK1" }], total: 10 } as T;
        return { rows: [], total: 10 } as T;
      }
      return { bills: [] } as T;
    },
  });
  await assert.rejects(() => truncLogDriver.reconcileParcelsAndBills(), /OpenAPI 物流轨迹分页不完整/);

  // Truncated bills fails closed
  const truncBillDriver = makeDriver({
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method === "logistics.trackNoRouteDetail") return { rows: [] } as T;
      if (method === "order.getSettleBillDetailV3") {
        if (params.page_no === 1) return { bills: [{ trackingNo: "TRK1", totalCostFen: 350 }], has_more: true } as T;
        return { bills: [], has_more: true } as T;
      }
      return {} as T;
    },
  });
  await assert.rejects(() => truncBillDriver.reconcileParcelsAndBills(), /OpenAPI 运费账单分页不完整/);
});

test("[PG-2] DoudianEgoCdpDriver prepareWeaverAddressSync and fetchCurrentShelfProducts fail closed when cap.truncated === true", async () => {
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson(p) {
        return makeCapture(p.pageUrl, [{ url: p.pageUrl, status: 200, body: { code: 0, data: [] } }], {
          truncated: true,
          pagesCaptured: 5,
          stopReason: "max_pages_reached",
        });
      },
    }),
  });

  await assert.rejects(
    () => driver.fetchCurrentShelfProducts(),
    /商品列表分页采集不完整/,
  );
  await assert.rejects(
    () => driver.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26108", inFlightPackageCount: 0 }),
    /地址库分页采集不完整/,
  );
});

test("[PG-3] egoDriver Track A confirm_once and dryRunReset run Phase 1 RPC, skip Phase 3 submit, and paginate addresses/orders/verifyRes", async () => {
  await withTempDir("wxtz-pg3-ego-", async (tmpDir) => {
    // A fake ego-browser binary that actually executes the emitted page.evaluate async function against an in-memory Doudian API mock!
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-pg3",
      `
const fs = require("node:fs");
const vm = require("node:vm");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", async () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (!out) return;
  const scenario = process.env.PG3_SCENARIO || "multipage_ok";
  const fetchLog = [];
  const mockFetch = async (urlStr) => {
    const u = new URL(urlStr, "https://fxg.jinritemai.com");
    fetchLog.push(u.pathname + u.search);
    const jsonRes = (body) => ({
      ok: true, status: 200, url: u.href, redirected: false,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify(body),
      json: async () => body,
    });
    if (u.pathname === "/api/order/getPackageConfig") {
      return jsonRes({ code: 0, data: { package_config: { config_value: JSON.stringify({ auto_combine: false }) } } });
    }
    if (u.pathname === "/shopuser/tshopuser/getAfterSaleList") {
      const page = Number(u.searchParams.get("page") || "1");
      if (scenario === "addr_truncated") {
        return jsonRes({ code: 0, data: { address_list: page === 1 ? [{ address_id: "1", user_name: "D1-OTHER-甲", mobile: "13800000001" }] : [], total: 5 } });
      }
      if (scenario === "addr_page2_dup") {
        if (page === 1) return jsonRes({ code: 0, data: { address_list: [{ address_id: "1", user_name: "D1-ZJ26108-林姨", mobile: "13800000001" }], total: 2 } });
        return jsonRes({ code: 0, data: { address_list: [{ address_id: "2", user_name: "D1-ZJ26108-林姨重复", mobile: "13800000002" }], total: 2 } });
      }
      // Default: page 1 has unrelated address (capped pageSize=1, total=2), page 2 has ZJ26108!
      if (page === 1) return jsonRes({ code: 0, data: { address_list: [{ address_id: "1", user_name: "D1-OTHER-甲", mobile: "13800000001" }], total: 2 } });
      return jsonRes({ code: 0, data: { address_list: [{ address_id: "2", user_name: "D1-ZJ26108-林姨", mobile: "13800000002", province_name: "浙江省", city_name: "杭州市" }], total: 2 } });
    }
    if (u.pathname === "/api/order/searchlist") {
      const page = Number(u.searchParams.get("page") || "0");
      const mkOrd = (id) => ({
        shop_order_id: id, order_status: 2,
        receiver_info: { post_receiver: "买家*", post_tel: "139****0000", post_addr: { province: "浙江省", city: "杭州市", detail: "西湖区" } },
        product_item: [{ item_order_id: id + "_1", aftersale_status: 0 }],
      });
      if (page === 0) return jsonRes({ code: 0, data: [mkOrd("6948100000000000001")], total: 2 });
      return jsonRes({ code: 0, data: [mkOrd("6948100000000000002")], total: 2 });
    }
    if (u.pathname === "/api/order/sendcheck") return jsonRes({ code: 0, data: {} });
    if (u.pathname === "/api/order/get_online_send_express_info") {
      return jsonRes({
        code: 0,
        data: {
          express_info: [{
            logistics_company_code: "yunda", logistics_company_name: "韵达快递", cant_send: false,
            total_cost: 840, price_infos: [{ logistics_cost: 420 }, { logistics_cost: 420 }],
          }],
        },
      });
    }
    if (u.pathname === "/api/order/is_tracking_no_and_logistics_company_match") return jsonRes({ code: 0, data: { notice_message_list: [] } });
    if (u.pathname === "/api/order/create_online_send_track_nos_and_deliver_goods") {
      return jsonRes({ code: 0, data: { success_deliver_list: [{ shop_order_id: "6948100000000000001", tracking_no: "YD1000000001" }] } });
    }
    if (u.pathname === "/api/order/searchPackageList") {
      const page = Number(u.searchParams.get("page") || "0");
      if (page === 0) {
        return jsonRes({ code: 0, data: [{ tracking_no: "YD1000000001", online_send_track_status: "normal", shop_order_list: [{ shop_order_id: "6948100000000000001" }] }], total: 2 });
      }
      return jsonRes({ code: 0, data: [{ tracking_no: "YD1000000002", online_send_track_status: "normal", shop_order_list: [{ shop_order_id: "6948100000000000002" }] }], total: 2 });
    }
    if (u.pathname === "/after_sale/pc/list") {
      // Simulate 5 pages all full with total=600 -> must mark truncated=true
      return jsonRes({ code: 0, data: { items: [{ after_sale_info: { after_sale_status: 6 }, order_info: { shop_order_id: "6948100000000000001" } }], total: 600, has_more: true } });
    }
    if (u.pathname === "/shopuser/power/getExceptionPackageAggr") {
      if (process.env.PG3_DELTA_LOG) fs.writeFileSync(process.env.PG3_DELTA_LOG, u.searchParams.get("pageSize") || "");
      return jsonRes({ code: 0, data: { list: [], total: 0 } });
    }
    return jsonRes({ code: 0, data: {} });
  };

  globalThis.location = { href: "https://fxg.jinritemai.com/ffa/morder/logistics/online-post", origin: "https://fxg.jinritemai.com" };
  globalThis.window = { __vc_is_render__: false, setInterval, clearInterval, setTimeout, clearTimeout, fetch: mockFetch };
  globalThis.document = { querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } };
  globalThis.fetch = mockFetch;
  const page = {
    goto: async () => {},
    evaluate: async (fn, arg) => fn(arg),
  };
  const sleep = async () => {};
  const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], listPages: async () => [page], newPage: async () => page, finish: async () => {} };
  const listTaskSpaces = async () => [space];
  const createTaskSpace = async () => space;
  const taskSpace = async () => space;
  const finishTaskSpace = async () => {};
  const newPage = async () => page;
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFn("page", "sleep", "listTaskSpaces", "createTaskSpace", "taskSpace", "finishTaskSpace", "newPage", s)(
    page, sleep, listTaskSpaces, createTaskSpace, taskSpace, finishTaskSpace, newPage,
  );
});
`,
    );

    const cliTransport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: TWIN_DOUDIAN,
      rateBudget: { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 },
    });
    const baseInput = {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      doudianAddressAlias: "D1-ZJ26108-林姨",
      targetOrderIds: ["6948100000000000001", "6948100000000000002"].map((id) => toOutboundDoudianOrderId(id)),
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      knownRefundedOrderIds: [] as string[],
    };

    // 1) dryRunReset with mode="assist_fill" (L4 full self-check path) runs Track A RPC Phase 1, merges page 2 address & page 1+2 orders, never submits!
    process.env.PG3_SCENARIO = "multipage_ok";
    let beforeSubmitCalled = false;
    const dryRes = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: { ...baseInput, mode: "assist_fill", dryRunReset: true },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
      beforeSubmitClick: async () => { beforeSubmitCalled = true; },
    }));
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.submitted, false);
    assert.equal(dryRes.resetDone, true);
    assert.equal(beforeSubmitCalled, false);
    assert.deepEqual(dryRes.firstSnapshot.selectedOrderIds.sort(), ["6948100000000000001", "6948100000000000002"]);
    assert.equal(dryRes.firstSnapshot.verifiedUniqueAddressCount, 1);
    assert.match(dryRes.firstSnapshot.selectedAddressText, /ZJ26108/);

    // 2) confirm_once runs Track A RPC Phase 1 and stops awaiting human confirmation
    const confirmRes = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: { ...baseInput, mode: "confirm_once" },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
      beforeSubmitClick: async () => { beforeSubmitCalled = true; },
    }));
    assert.equal(confirmRes.ok, true);
    assert.equal(confirmRes.submitted, false);
    assert.equal(confirmRes.awaitingHumanConfirm, true);
    assert.equal(beforeSubmitCalled, false);

    // 3) full_auto runs Phase 1 + Phase 3 and harvests waybills from page 0 AND page 1 of searchPackageList!
    const fullRes = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: { ...baseInput, mode: "full_auto" },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(fullRes.ok, true);
    assert.equal(fullRes.submitted, true);
    assert.deepEqual(fullRes.capturedTrackingNos.sort(), ["YD1000000001", "YD1000000002"]);

    // 4) Page 2 duplicate address is detected (never missed!) and blocks submit
    process.env.PG3_SCENARIO = "addr_page2_dup";
    const dupRes = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: { ...baseInput, mode: "full_auto" },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(dupRes.submitted, false);
    assert.equal(dupRes.firstSnapshot.duplicateAddressDetected, true);
    assert.equal(dupRes.firstSnapshot.verifiedUniqueAddressCount, 2);

    // 5) Address pagination truncation pushes blockingAlert and blocks submit
    process.env.PG3_SCENARIO = "addr_truncated";
    const truncRes = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: { ...baseInput, mode: "full_auto" },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
    }));
    assert.equal(truncRes.submitted, false);
    assert.equal(truncRes.firstSnapshot.blockingAlerts.some((a) => /发件地址分页拉取不完整/.test(a)), true);

    // 6) queryAftersalesByOrderIds marks truncated=true when page 5 finishes while more rows remain
    const afRes = await cliTransport.queryAftersalesByOrderIds!([toOutboundDoudianOrderId("6948100000000000001")]);
    assert.equal(afRes.pagesCaptured, 5);
    assert.equal(afRes.truncated, true);
    assert.equal(afRes.stopReason, "max_pages_reached");

    // 7) runDeltaProbe requests pageSize=50 for getExceptionPackageAggr (so all 13 exception subtypes fit on page 1)
    const deltaLogPath = `${tmpDir}/delta-pagesize.txt`;
    process.env.PG3_DELTA_LOG = deltaLogPath;
    const delta = await cliTransport.runDeltaProbe!();
    assert.equal(delta.ok, true);
    const { readFileSync } = await import("node:fs");
    assert.equal(readFileSync(deltaLogPath, "utf8").trim(), "50");
    delete process.env.PG3_DELTA_LOG;
    delete process.env.PG3_SCENARIO;
  });
});

test("[PG-4] runDirectPagination computes totalNeeded from observed actualPageSize when Doudian caps pageSize", async () => {
  const seenPages: number[] = [];
  const fn = new Function(
    "safeFetchJson",
    "isVerifyCenterActive",
    "location",
    "sleepIn",
    `${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nreturn runDirectPagination;`,
  );
  const runDirectPagination = fn(
    async (url: string) => {
      const u = new URL(url, "https://fxg.jinritemai.com");
      const page = Number(u.searchParams.get("page") || "0");
      seenPages.push(page);
      // Requested pageSize=100, but Doudian caps actual page size at 50 with total=120 -> requires pages 0, 1, 2
      const count = page < 2 ? 50 : 20;
      const data = Array.from({ length: count }, (_, i) => ({ shop_order_id: `${page}_${i}`, create_time: 1764200000 - page * 100 - i }));
      return { ok: true, status: 200, body: { code: 0, data, total: 120 } };
    },
    () => false,
    { href: "https://fxg.jinritemai.com/ffa/morder/order/list", origin: "https://fxg.jinritemai.com" },
    async () => {},
  ) as (cfg: Record<string, unknown>) => Promise<{ ok: boolean; pagesCaptured: number; pageSizeObserved: number; truncated: boolean }>;

  const res = await runDirectPagination({
    kind: "orderList",
    maxPages: 10,
    reqOpts: { nowSec: 1764200000, applyStartSec: 1764100000, searchIds: [] },
    paginate: true,
    parallelOrders: true,
    interPageMs: 0,
  });
  assert.equal(res.ok, true);
  assert.equal(res.pagesCaptured, 3);
  assert.equal(res.pageSizeObserved, 50);
  assert.equal(res.truncated, false);
  assert.deepEqual(seenPages.sort((a, b) => a - b), [0, 1, 2]);
});

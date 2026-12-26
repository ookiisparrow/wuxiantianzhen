import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { formatOutboundDoudianOrderIds, toOutboundDoudianOrderId } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { assertValidAftersaleCapture, assertValidOrderCapture, DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import {
  DOM_HELPERS_JS,
  DOUDIAN_DIRECT_REQUEST_JS,
  META_PARSER_JS,
  ONLINE_POST_ORDER_PARSER_JS,
} from "../ego/inPageSnippets.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import {
  createEgoCliTransport,
  evaluateCancelPickupAfterState,
  parseDeltaProbeBodies,
  processRpcBookingResult,
  verifyOnlinePostSnapshotsBeforeSubmit,
} from "../egoDriver.ts";
import { loadDispatchCheckpoints } from "../stateStore.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import {
  createFakeEgoBin,
  makeCapture,
  makeDispatchGroup,
  makeGoodSnap,
  makeMockCloud,
  makeTransport,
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
    "fake-ego-vm.mjs",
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
}

function compileParseOnlinePostOrders() {
  return new Function(`${ONLINE_POST_ORDER_PARSER_JS}\nreturn { parseOnlinePostOrders };`)() as {
    parseOnlinePostOrders: (
      body: unknown,
      targetSet: Set<string>,
      knownRefundSet: Set<string> | null,
      includeContactInFp?: boolean,
    ) => {
      matchedOrders: unknown[];
      selectedOrderIds: string[];
      rowRefundedOrderIds: string[];
      riskAlerts: string[];
      addressFingerprints: Record<string, string>;
      shopOrderToTargetIds: Record<string, string[]>;
    };
  };
}

test("[S1-7 / S3-7] runDirectPagination and queryAftersalesByOrderIds fail-closed on premature empty_page / hasMore=false", async (t) => {
  await t.test("runDirectPagination marks truncated=true and stopReason=empty_page when total=50 returns empty data", async () => {
    const sandbox: Record<string, unknown> = {
      location: { href: "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", origin: "https://fxg.jinritemai.com" },
      URL,
      isVerifyCenterActive: () => false,
      sleepIn: async () => {},
      safeFetchJson: async () => ({ ok: true, status: 200, captchaDetected: false, authRedirected: false, body: { code: 0, total: 50, data: [] } }),
    };
    const fn = vm.runInNewContext(`${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nrunDirectPagination`, sandbox) as (
      cfg: Record<string, unknown>,
    ) => Promise<{ ok: boolean; responses: Array<{ url: string; status: number; body: unknown }>; truncated: boolean; stopReason: string; totalReported: number }>;
    const pageRes = await fn({ kind: "orderList", maxPages: 50, paginate: true, reqOpts: { nowSec: 1764200000, searchIds: [] } });
    assert.equal(pageRes.truncated, true);
    assert.equal(pageRes.stopReason, "empty_page");
    const orderCap = {
      pageUrl: "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up",
      finalUrl: "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up",
      authRedirected: false,
      captchaDetected: false,
      responses: pageRes.responses,
      truncated: pageRes.truncated,
      stopReason: pageRes.stopReason as "empty_page",
      totalReported: pageRes.totalReported,
    };
    assert.throws(() => assertValidOrderCapture(orderCap, "抓单拦退"), /不完整|truncated/);
  });

  await t.test("runDirectPagination marks truncated=true when aftersaleList returns has_more=false before maxTotal", async () => {
    let calls = 0;
    const sandbox: Record<string, unknown> = {
      location: { href: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", origin: "https://fxg.jinritemai.com" },
      URL,
      isVerifyCenterActive: () => false,
      sleepIn: async () => {},
      safeFetchJson: async () => {
        calls++;
        return {
          ok: true,
          status: 200,
          captchaDetected: false,
          authRedirected: false,
          body: { code: 0, data: { total: 20, has_more: false, items: [{ after_sale_info: { after_sale_status: 6 } }] } },
        };
      },
    };
    const fn = vm.runInNewContext(`${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nrunDirectPagination`, sandbox) as (
      cfg: Record<string, unknown>,
    ) => Promise<{ truncated: boolean; stopReason: string; totalReported: number }>;
    const res = await fn({ kind: "aftersaleList", maxPages: 10, paginate: true, reqOpts: { nowSec: 1764200000, applyStartSec: 1761608000, searchIds: [] } });
    assert.equal(calls, 1);
    assert.equal(res.truncated, true);
    assert.equal(res.stopReason, "empty_page");
  });

  await t.test("queryAftersalesByOrderIds marks truncated=true and accumulates totalReported across 80-order sub-chunks", async () => {
    const orderIds = Array.from({ length: 90 }, (_, i) => `694870000000000${String(i + 1).padStart(4, "0")}`);
    await withTempDir("wxtz-w2a-s3-7-", async (dir) => {
      await withHttpOrigin(async (req, res, url) => {
        if (url.pathname === "/after_sale/pc/list") {
          const chunks: Buffer[] = [];
          for await (const c of req) chunks.push(Buffer.from(c));
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { page: number; search_id: string };
          const ids = body.search_id.split(",");
          res.writeHead(200, { "content-type": "application/json" });
          if (ids.length === 80) {
            const items = Array.from({ length: 100 }, (_, k) => ({
              after_sale_info: { after_sale_status: 14 },
              order_info: { shop_order_id: `699900000000000${String(k).padStart(4, "0")}` },
            }));
            res.end(JSON.stringify({ code: 0, data: { total: 100, items } }));
            return;
          }
          if (body.page === 1) {
            const items = Array.from({ length: 40 }, (_, k) => ({
              after_sale_info: { after_sale_status: 14 },
              order_info: { shop_order_id: `699800000000000${String(k).padStart(4, "0")}` },
            }));
            res.end(JSON.stringify({ code: 0, data: { total: 80, items } }));
            return;
          }
          res.end(JSON.stringify({ code: 0, data: { total: 80, items: [] } }));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      }, async (origin) => {
        const egoBin = makeVmEgoBin(dir, origin, "/ffa/maftersale/aftersale/list");
        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
        const cap = await transport.queryAftersalesByOrderIds!(formatOutboundDoudianOrderIds(orderIds));
        assert.equal(cap.truncated, true);
        assert.equal(cap.stopReason, "empty_page");
        assert.equal(cap.totalReported, 180);
        assert.throws(() => assertValidAftersaleCapture(cap, "发前精准退单核对"), /不完整|truncated/);
      });
    });
  });
});

test("[S1-8] runDeltaProbe uses 30d apply_time desc for afPeek, rejects unsupported update_time desc, and populates aftersaleCategoryCounts", async () => {
  const capturedAfPeekBodies: Array<Record<string, unknown>> = [];
  await withTempDir("wxtz-w2a-s1-8-", async (dir) => {
    await withHttpOrigin(async (req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/order/tabcnt") {
        res.end(JSON.stringify({ code: 0, data: { stock_up: 0, exp_ship: 0 } }));
        return;
      }
      if (url.pathname === "/shopuser/aftersale/counts") {
        res.end(JSON.stringify({
          code: 0,
          data: {
            wait_shop_audit_aggregate_count: 1,
            wait_shop_receive_or_send_aggregate_count: 2,
            wait_user_deal_aggregate_count: 3,
            dispute_aggregate_count: 4,
            platform_auto_deal_aggregate_count: 5,
          },
        }));
        return;
      }
      if (url.pathname === "/shopuser/power/getPackageFastTagInfo") {
        res.end(JSON.stringify({ code: 0, data: { Total: 10, ShippedCount: 5, SignedCount: 5 } }));
        return;
      }
      if (url.pathname === "/shopuser/power/getExceptionPackageAggr") {
        res.end(JSON.stringify({ code: 0, data: [] }));
        return;
      }
      if (url.pathname === "/after_sale/pc/list") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const bodyObj = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        capturedAfPeekBodies.push(bodyObj);
        const ob = Array.isArray(bodyObj.order_by) ? bodyObj.order_by : [];
        if (ob.length !== 1 || ob[0] !== "apply_time desc") {
          res.end(JSON.stringify({ code: 5199999, st: 5199999, msg: "参数错误", data: { items: [], has_more: false } }));
          return;
        }
        res.end(JSON.stringify({ code: 0, data: { total: 15, items: [] } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin, "/ffa/morder/order/list?tab=stock_up");
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
      const snap = await transport.runDeltaProbe!();
      assert.equal(snap.ok, true);
      assert.deepEqual(snap.aftersaleCategoryCounts, {
        wait_shop_audit: 1,
        wait_shop_receive_or_send: 2,
        wait_user_deal: 3,
        dispute: 4,
        platform_auto_deal: 5,
      });
      assert.equal(capturedAfPeekBodies.length, 1);
      const body = capturedAfPeekBodies[0]!;
      const orderBy = body.order_by as string[];
      assert.deepEqual(orderBy, ["apply_time desc"]);
      const windowSec = Number(body.apply_time_end) - Number(body.apply_time_start);
      assert.ok(windowSec >= 29 * 86400 && windowSec <= 31 * 86400, `expected 30d window, got ${windowSec}s`);
    });
  });

  const parsed = parseDeltaProbeBodies({
    bodies: {
      tabCnt: { ok: true, body: { code: 0, data: { stock_up: 0 } } },
      afCnt: {
        ok: true,
        body: {
          code: 0,
          data: {
            wait_shop_audit_aggregate_count: 0,
            wait_shop_receive_or_send_aggregate_count: 1,
            wait_user_deal_aggregate_count: 0,
            dispute_aggregate_count: 0,
            platform_auto_deal_aggregate_count: 0,
          },
        },
      },
      fastTag: { ok: true, body: { code: 0, data: { Total: 0 } } },
      afPeek: { ok: true, body: { code: 0, data: { total: 1, items: [] } } },
    },
  }, Date.now());
  assert.deepEqual(parsed.aftersaleCategoryCounts, {
    wait_shop_audit: 0,
    wait_shop_receive_or_send: 1,
    wait_user_deal: 0,
    dispute: 0,
    platform_auto_deal: 0,
  });
});

test("[S3-1] parseOnlinePostOrders blocks whole parent submission when active sibling child is not in targetSet, allows when sibling is closed", async () => {
  const parentId = "6948100000000000001";
  const child1 = "6948100000000000011";
  const child2 = "6948100000000000012";
  const { parseOnlinePostOrders } = compileParseOnlinePostOrders();

  const blocked = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "林*", post_tel: "138****", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [
          { item_order_id: child1, sku_order_status: 2, aftersale_status: 0 },
          { item_order_id: child2, sku_order_status: 2, aftersale_status: 0 },
        ],
      }],
    },
    new Set([child1]),
    new Set(),
    true,
  );
  assert.equal(blocked.selectedOrderIds.length, 0);
  assert.equal(blocked.matchedOrders.length, 0);
  assert.ok(blocked.riskAlerts.length > 0);

  const allowedClosedSibling = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "林*", post_tel: "138****", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [
          { item_order_id: child1, sku_order_status: 2, aftersale_status: 0 },
          { item_order_id: child2, sku_order_status: 4, after_sale_info: { after_sale_status_desc: "退款成功" } },
        ],
      }],
    },
    new Set([child1]),
    new Set(),
    true,
  );
  assert.deepEqual(allowedClosedSibling.selectedOrderIds, [child1]);
  assert.deepEqual(allowedClosedSibling.riskAlerts, []);
  assert.deepEqual(allowedClosedSibling.rowRefundedOrderIds, []);

  const bookedPayloads: unknown[] = [];
  await withTempDir("wxtz-w2a-s3-1-", async (dir) => {
    await withHttpOrigin(async (req, res, url) => {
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
            receiver_info: { post_receiver: "林*", post_tel: "138****", post_addr: { province: "浙江省", city: "杭州市", detail: "西湖区" } },
            product_item: [
              { item_order_id: child1, aftersale_status: 0 },
              { item_order_id: child2, aftersale_status: 0 },
            ],
          }],
        }));
        return;
      }
      if (url.pathname === "/shopuser/tshopuser/getAfterSaleList") {
        res.end(JSON.stringify({ code: 0, total: 1, data: { address_list: [{ address_id: "addr_1", user_name: "D1-ZJ26108-林姨", mobile: "13800001111", province_name: "浙江省", city_name: "杭州市", detail: "西湖路1号" }] } }));
        return;
      }
      if (url.pathname === "/api/order/create_online_send_track_nos_and_deliver_goods") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        bookedPayloads.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.end(JSON.stringify({ code: 0, data: { success_deliver_list: [{ shop_order_id: parentId, tracking_no: "YD1000000001" }] } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin);
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false, rateBudget: { maxPer10s: 200, maxPer60s: 600 } });
      const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林姨",
          targetOrderIds: [toOutboundDoudianOrderId(child1)], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
          maxFreightFen: 600, knownRefundedOrderIds: [], mode: "full_auto",
        },
        locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
        lockToken,
      }));
      assert.equal(res.submitted, false);
      assert.equal(bookedPayloads.length, 0);
      assert.ok(res.firstSnapshot.blockingAlerts.length > 0);
    });
  });
});

test("[S3-2] processRpcBookingResult never marks fail_deliver_list orders as submitted or captured even when in success_fetch_tracking_no_list", async (t) => {
  await t.test("direct target order stays in failedOrderIds with empty waybills and submitted=false", () => {
    const directOrderId = "6948200000000000001";
    const parsedDirect = processRpcBookingResult(
      [directOrderId],
      { [directOrderId]: [directOrderId] },
      {
        ok: true,
        body: {
          code: 0,
          data: {
            success_fetch_tracking_no_list: [{ shop_order_id: directOrderId, tracking_no: "YD2000000001" }],
            fail_deliver_list: [{ shop_order_id: directOrderId, fail_msg: "订单已申请退款，发货失败" }],
          },
        },
      },
    );
    assert.equal(parsedDirect.submitted, false);
    assert.equal(parsedDirect.ambiguous, false);
    assert.deepEqual(parsedDirect.failedOrderIds, [directOrderId]);
    assert.deepEqual(parsedDirect.capturedWaybills, []);
    assert.deepEqual(parsedDirect.capturedTrackingNos, []);
  });

  await t.test("child order mapped via shopOrderToTargetIds is not uploaded or marked WAL submitted", async () => {
    const parentId = "6948200000000000010";
    const childId = "6948200000000000011";
    const parsedChild = processRpcBookingResult(
      [childId],
      { [parentId]: [childId] },
      {
        ok: true,
        body: {
          code: 0,
          data: {
            success_fetch_tracking_no_list: [{ shop_order_id: parentId, tracking_no: "YD2000000002" }],
            fail_deliver_list: [{ shop_order_id: parentId, fail_msg: "发货接口返回失败" }],
          },
        },
      },
    );
    assert.equal(parsedChild.submitted, false);
    assert.deepEqual(parsedChild.capturedTrackingNos, []);
    assert.deepEqual(parsedChild.capturedWaybills, []);
    assert.deepEqual(parsedChild.failedOrderIds, [childId]);

    await withTempDir("wxtz-w2a-s3-2-", async (dir) => {
      const walPath = path.join(dir, "wal.json");
      const uploadedRows: unknown[] = [];
      const cloud = makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: [childId] })] }),
        "admin.importDouyinLogistics": (p) => { uploadedRows.push(...((p.rows as unknown[]) ?? [])); return { pickupScheduledUpdated: 1 }; },
      });
      const snap = makeGoodSnap([childId], "ZJ26108", "韵达快递");
      const transport = makeTransport({
        queryAftersalesByOrderIds: async () => makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } }]),
        executeOnlinePostGroup: async () => ({
          ok: parsedChild.ok, firstSnapshot: snap, secondSnapshot: snap, submitted: parsedChild.submitted,
          ambiguous: parsedChild.ambiguous,
          capturedTrackingNos: parsedChild.capturedTrackingNos,
          ...(parsedChild.capturedWaybills.length ? { capturedWaybills: parsedChild.capturedWaybills } : {}),
          ...(parsedChild.failedOrderIds?.length ? { failedOrderIds: parsedChild.failedOrderIds } : {}),
          error: parsedChild.error,
        }),
      });
      const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
      await driver.executeDispatchWave({ mode: "full_auto" });
      assert.deepEqual(uploadedRows, []);
      assert.notEqual(loadDispatchCheckpoints(walPath)[0]?.status, "submitted");
    });
  });
});

test("[S3-3] RPC Phase 3 never harvests shop_canceled / logistics_canceled tracking numbers from verifyRes", async () => {
  const orderId = "6948300000000000001";
  const cancelledTrack = "YD9999999999";
  const realNewTrack = "ZT1111111111";

  await withTempDir("wxtz-w2a-s3-3-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    const egoBin = createFakeEgoBin(
      dir,
      "fake-ego-s3-3.mjs",
      `
import fs from "node:fs";
let src = "";
for await (const chunk of process.stdin) src += chunk.toString("utf8");
const m = /fs\\.writeFileSync\\(("[^"]+\\.json")/.exec(src);
const outFile = JSON.parse(m[1]);
const pm = /const __P = \\([\\s\\S]*?\\)\\("([A-Za-z0-9+/=]*)"\\);/.exec(src);
const p = pm ? JSON.parse(Buffer.from(pm[1], "base64").toString("utf8")) : {};
if (src.includes("create_online_send_track_nos_and_deliver_goods")) {
  fs.writeFileSync(outFile, JSON.stringify({
    bookRes: { ok: true, status: 200, body: { code: 0, data: { success_deliver_list: [{ shop_order_id: ${JSON.stringify(orderId)} }] } } },
    verifyRes: { ok: true, status: 200, body: { code: 0, data: [{ online_send_track_status: "shop_canceled", tracking_no: ${JSON.stringify(cancelledTrack)}, order_list: [{ shop_order_id: ${JSON.stringify(orderId)} }] }] } },
  }), "utf8");
} else if (src.includes("get_online_send_express_info")) {
  const snap = {
    selectedOrderIds: [${JSON.stringify(orderId)}],
    matchedAddressOptions: ["D1-ZJ26108-林姨 浙江省杭州市"],
    duplicateAddressDetected: false,
    verifiedUniqueAddressCount: 1,
    selectedAddressText: "D1-ZJ26108-林姨 浙江省杭州市",
    selectedCarrierText: "中通快递",
    estimatedFreightFen: 420,
    perPackageFreightFen: [420],
    blockingAlerts: [],
    rowRefundedOrderIds: [],
  };
  fs.writeFileSync(outFile, JSON.stringify({
    rpcReady: true,
    firstSnapshot: snap,
    secondSnapshot: snap,
    bookingPayload: { address: {}, logistics_company_code: "zhongtong", shop_order_list: [{}], matchedShopOrderIds: [${JSON.stringify(orderId)}], shopOrderToTargetIds: { ${JSON.stringify(orderId)}: [${JSON.stringify(orderId)}] } },
    steps: [],
  }), "utf8");
} else if (p.directFetchKind === "parcelCenter") {
  fs.writeFileSync(outFile, JSON.stringify({
    pageUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter",
    finalUrl: "https://fxg.jinritemai.com/ffa/morder/logistics/parcelcenter",
    authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch",
    responses: [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { code: 0, data: { list: [{ trackNo: ${JSON.stringify(realNewTrack)}, express: "zhongtong", orderList: [${JSON.stringify(orderId)}] }] } } }],
    pagesCaptured: 1, truncated: false, stopReason: "completed",
  }), "utf8");
} else if (src.includes("aftersaleList")) {
  fs.writeFileSync(outFile, JSON.stringify({
    pageUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
    finalUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
    authRedirected: false, captchaDetected: false, captureMethod: "direct_fetch",
    responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } }],
    pagesCaptured: 1, truncated: false, stopReason: "completed",
  }), "utf8");
} else {
  fs.writeFileSync(outFile, JSON.stringify({ ok: true }), "utf8");
}
`,
    );
    const uploadedRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
    const cloud = makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: [orderId] })] }),
      "admin.importDouyinLogistics": (p) => { uploadedRows.push(...((p.rows as Array<{ externalOrderId: string; trackingNo: string }>) ?? [])); return { pickupScheduledUpdated: 1 }; },
    });
    const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: "http://127.0.0.1:19999", persistentSession: false });
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0] });
    await driver.executeDispatchWave({ mode: "full_auto" });

    assert.equal(uploadedRows.some((r) => r.trackingNo === cancelledTrack), false);
    assert.equal(uploadedRows.some((r) => r.trackingNo === realNewTrack), true);
  });
});

test("[S3-4] parseOnlinePostOrders rejects synthetic child order IDs (${shopOrderId}_1 / _2) fail-closed and requires real distinct item_order_id with full active sibling coverage", () => {
  const parentId = "6948400000000000001";
  const syntheticIds = [`${parentId}_1`, `${parentId}_2`];
  const realChild1 = "6948400000000000011";
  const realChild2 = "6948400000000000012";
  const { parseOnlinePostOrders } = compileParseOnlinePostOrders();

  // Legacy synthetic targets MUST fail closed when product_item lacks real item_order_id / sku_order_id
  const rejectedSynthetic = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "王*", post_tel: "139****1234", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [{ aftersale_status: 0 }, { aftersale_status: 0 }],
      }],
    },
    new Set(syntheticIds),
    new Set(),
    true,
  );
  assert.deepEqual(rejectedSynthetic.selectedOrderIds, []);
  assert.equal(rejectedSynthetic.matchedOrders.length, 0);
  assert.ok(rejectedSynthetic.riskAlerts.length > 0);
  assert.match(rejectedSynthetic.riskAlerts[0] ?? "", /历史合成子单号.*Fail-Closed/);

  // Real distinct item_order_id succeeds when all active items are covered
  const fullReal = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "王*", post_tel: "139****1234", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [
          { item_order_id: realChild1, aftersale_status: 0 },
          { item_order_id: realChild2, aftersale_status: 0 },
        ],
      }],
    },
    new Set([realChild1, realChild2]),
    new Set(),
    true,
  );
  assert.deepEqual([...fullReal.selectedOrderIds].sort(), [realChild1, realChild2]);
  assert.deepEqual([...(fullReal.shopOrderToTargetIds[parentId] ?? [])].sort(), [realChild1, realChild2]);
  assert.deepEqual(fullReal.riskAlerts, []);

  // Partial coverage of active real sibling items is still blocked
  const partialReal = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        receiver_info: { post_receiver: "王*", post_tel: "139****1234", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [
          { item_order_id: realChild1, aftersale_status: 0 },
          { item_order_id: realChild2, aftersale_status: 0 },
        ],
      }],
    },
    new Set([realChild1]),
    new Set(),
    true,
  );
  assert.equal(partialReal.selectedOrderIds.length, 0);
  assert.ok(partialReal.riskAlerts.length > 0);
});

test("[S3-5] dispatchWriter continues to subsequent weavers on single explicit non-ambiguous rejection and halts immediately on ambiguous=true", async () => {
  const w1Order = "6948500000000000001";
  const w2Order = "6948500000000000002";
  const attempted: string[] = [];

  const wave = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          attempted.push(input.weaverId);
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          if (input.weaverId === "usr_w1") {
            return {
              ok: false,
              firstSnapshot: snap,
              secondSnapshot: snap,
              submitted: false,
              ambiguous: false,
              capturedTrackingNos: [],
              failedOrderIds: [w1Order],
              error: "直连下单失败：收件地址超区停发",
            };
          }
          return {
            ok: true,
            firstSnapshot: snap,
            secondSnapshot: snap,
            submitted: true,
            capturedTrackingNos: ["YD5000000002"],
            capturedWaybills: [{ externalOrderId: w2Order, trackingNo: "YD5000000002" }],
          };
        },
      }),
      locators: loadEffectiveLocators(),
      lockToken,
      groups: [
        makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: [w1Order] }),
        makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: [w2Order] }),
      ],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      interWeaverDelayMs: 0,
    },
    { mode: "full_auto" },
  ));
  assert.deepEqual(attempted, ["usr_w1", "usr_w2"]);
  assert.equal(wave.haltedEarly, undefined);
  assert.equal(wave.dispatchedWeavers, 1);
  assert.deepEqual(wave.details?.find((d) => d.weaverId === "usr_w1")?.failedOrderIds, [w1Order]);

  const ambAttempted: string[] = [];
  const ambWave = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          ambAttempted.push(input.weaverId);
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          return {
            ok: false,
            firstSnapshot: snap,
            secondSnapshot: snap,
            submitted: false,
            ambiguous: true,
            capturedTrackingNos: [],
            error: "直连下单响应异常（结果未确认）",
          };
        },
      }),
      locators: loadEffectiveLocators(),
      lockToken,
      groups: [
        makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: [w1Order] }),
        makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: [w2Order] }),
      ],
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      interWeaverDelayMs: 0,
    },
    { mode: "full_auto" },
  ));
  assert.deepEqual(ambAttempted, ["usr_w1"]);
  assert.equal(ambWave.haltedEarly, true);
});

test("[S3-6 / S6-11] dispatchWriter passes parentOrderIdByTarget and verifyOnlinePostSnapshotsBeforeSubmit blocks child when parent is refunded", async () => {
  const parentId = "6948600000000000001";
  const childId = "6948600000000000002";

  const snap = makeGoodSnap([childId], "ZJ26108", "韵达快递");
  const verdict = verifyOnlinePostSnapshotsBeforeSubmit(
    {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      doudianAddressAlias: "D1-ZJ26108-林姨",
      targetOrderIds: [toOutboundDoudianOrderId(childId)],
      parentOrderIdByTarget: { [childId]: parentId },
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      knownRefundedOrderIds: [parentId],
      mode: "full_auto",
    },
    snap,
    snap,
  );
  assert.equal(verdict.passed, false);

  let seenParentMap: Record<string, string> | undefined;
  const group = makeDispatchGroup({
    weaverId: "usr_w1",
    weaverNo: "ZJ26108",
    orderIds: [childId],
    packages: [{ packageId: "pkg_1", externalOrderIds: [childId], parentExternalOrderIds: [parentId], skuSummary: "TZ-SASA-01 × 1", buyerCity: "杭州市" }],
  });
  await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          seenParentMap = input.parentOrderIdByTarget;
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
        },
      }),
      locators: loadEffectiveLocators(),
      lockToken,
      groups: [group],
      liveRefundedOrderIds: [parentId],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      interWeaverDelayMs: 0,
    },
    { mode: "full_auto" },
  ));
  assert.deepEqual(seenParentMap, { [childId]: parentId });
});

test("[S3-8] TRACKING_VALUE_RE accepts JDVA / JDV / JDVB / JDX / DPK waybills while rejecting mobiles and timestamps", () => {
  const orderId = "6948800000000000001";
  for (const track of ["JDVA01234567890", "JDV01234567890", "JDVB01234567890", "JDX01234567890", "DPK364012345678"]) {
    const r1 = processRpcBookingResult([orderId], { [orderId]: [orderId] }, {
      ok: true,
      body: { code: 0, data: { success_deliver_list: [{ shop_order_id: orderId, tracking_no: track }] } },
    });
    assert.deepEqual(r1.capturedWaybills, [{ externalOrderId: orderId, trackingNo: track }]);
  }

  const r2 = processRpcBookingResult(
    [orderId],
    { [orderId]: [orderId] },
    { ok: true, body: { code: 0, data: {} } },
    { ok: true, body: { code: 0, data: [{ online_send_track_status: "wait_collect", tracking_no: "JDVA01234567890", order_list: [{ shop_order_id: orderId }] }] } },
  );
  assert.equal(r2.submitted, true);
  assert.equal(r2.ok, true);
});

test("[S3-9] Track A RPC Phase 1 fails closed when getPackageConfig / sendcheck / carrier-match fail or return non-zero code", async () => {
  const orderId = "6948900000000000001";
  await withTempDir("wxtz-w2a-s3-9-", async (dir) => {
    await withHttpOrigin(async (_req, res, url) => {
      if (url.pathname === "/api/order/getPackageConfig" || url.pathname === "/api/order/sendcheck" || url.pathname === "/api/order/is_tracking_no_and_logistics_company_match") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 500, msg: "internal error" }));
        return;
      }
      if (url.pathname === "/api/order/searchlist") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          code: 0, total: 1,
          data: [{ shop_order_id: orderId, order_status: 2, receiver_info: { post_receiver: "陈*", post_tel: "139****5555", post_addr: { province: "浙江省", city: "杭州市" } }, product_item: [{ item_order_id: orderId, aftersale_status: 0 }] }],
        }));
        return;
      }
      if (url.pathname === "/shopuser/tshopuser/getAfterSaleList") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, total: 1, data: { address_list: [{ address_id: "addr_1", user_name: "D1-ZJ26108-林姨", mobile: "13800001111", province_name: "浙江省", city_name: "杭州市", detail: "西湖路1号" }] } }));
        return;
      }
      if (url.pathname === "/api/order/get_online_send_express_info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { express_info: [{ logistics_company_code: "yunda", logistics_company_name: "韵达快递", total_cost: 420, price_infos: [{ logistics_cost: 420 }] }] } }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin);
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false, rateBudget: { maxPer10s: 200, maxPer60s: 600 } });
      const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林姨",
          targetOrderIds: [toOutboundDoudianOrderId(orderId)], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递",
          maxFreightFen: 600, knownRefundedOrderIds: [], mode: "confirm_once",
        },
        locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
        lockToken,
      }));
      assert.notEqual(res.awaitingHumanConfirm, true);
      assert.ok(res.firstSnapshot.blockingAlerts.length > 0);
    });
  });
});

test("[S5-2] checkPageRiskDom uses isVcDomActive (ignoring hidden display:none captcha) and detects account.jinritemai", () => {
  class FakeHTMLElement {
    readonly style: { display: string; visibility: string; opacity: string };
    readonly rect: { width: number; height: number };
    constructor(display: string, w: number, h: number) {
      this.style = { display, visibility: "visible", opacity: "1" };
      this.rect = { width: w, height: h };
    }
    getBoundingClientRect() { return this.rect; }
  }
  const evalCheck = (href: string, el: FakeHTMLElement | null, selectorMatch: string) => {
    const fakeWindow = { __vc_is_render__: false, getComputedStyle: (e: FakeHTMLElement) => e.style };
    const fakeDocument = {
      body: { innerText: "订单管理 待发货" },
      querySelector: (sel: string) => (el && sel.includes(selectorMatch) ? el : null),
      querySelectorAll: (sel: string) => (el && sel.includes(selectorMatch) ? [el] : []),
    };
    const fakeLocation = { href, origin: "https://fxg.jinritemai.com" };
    return (new Function("window", "document", "location", "HTMLElement", `${buildInPageRiskFetchSnippet()}\n${DOM_HELPERS_JS}\nreturn { vc: isVerifyCenterActive(), dom: checkPageRiskDom() };`)(
      fakeWindow, fakeDocument, fakeLocation, FakeHTMLElement,
    )) as { vc: boolean; dom: { authRedirected: boolean; captchaDetected: boolean } };
  };

  const hidden = evalCheck("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", new FakeHTMLElement("none", 0, 0), "#vc_captcha_wrapper");
  assert.equal(hidden.vc, false);
  assert.equal(hidden.dom.captchaDetected, false);

  const visibleVerify = evalCheck("https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up", new FakeHTMLElement("block", 300, 200), ".captcha_verify_container");
  assert.equal(visibleVerify.dom.captchaDetected, true);

  const accountAuth = evalCheck("https://account.jinritemai.com/oauth", null, "#vc_captcha_wrapper");
  assert.equal(accountAuth.dom.authRedirected, true);
});

test("[S6-4 / S6-5] parseOnlinePostOrders excludes closed aftersales (14/28/售后已关闭) and blocks refunded child (sku_order_status=4)", () => {
  const { parseOnlinePostOrders } = compileParseOnlinePostOrders();
  const oid = "6948000000000004001";

  const closedAs = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: oid,
        order_status: 2,
        order_status_info: { order_status_text: "待发货" },
        product_item: [{ item_order_id: oid, after_sale_info: { after_sale_status: 14, after_sale_text: "售后已关闭" } }],
        receiver_info: { post_receiver: "王*", post_tel: "138****4001", post_addr: { province: "浙江省", city: "杭州市" } },
      }],
    },
    new Set([oid]),
    new Set(),
    true,
  );
  assert.deepEqual(closedAs.rowRefundedOrderIds, []);
  assert.deepEqual(closedAs.selectedOrderIds, [oid]);

  const parentId = "6948000000000004100";
  const childRefunded = "6948000000000004101";
  const refundedChild = parseOnlinePostOrders(
    {
      data: [{
        shop_order_id: parentId,
        order_status: 2,
        order_status_info: { order_status_text: "待发货" },
        product_item: [
          { item_order_id: childRefunded, sku_order_status: 4, after_sale_info: { after_sale_status_desc: "退款成功" } },
          { item_order_id: "6948000000000004102", sku_order_status: 2 },
        ],
        receiver_info: { post_receiver: "王*", post_tel: "138****4101", post_addr: { province: "浙江省", city: "杭州市" } },
      }],
    },
    new Set([childRefunded]),
    new Set(),
    true,
  );
  assert.deepEqual(refundedChild.rowRefundedOrderIds, [childRefunded]);
  assert.deepEqual(refundedChild.selectedOrderIds, []);
});

test("[S6-9] evaluateCancelPickupAfterState prioritizes already_picked_up over cancelled and tightens waybill cancel regex", () => {
  const picked = evaluateCancelPickupAfterState({
    afterRowText: "6948000000000006001 买家订单已取消 物流状态：已揽收 运单号 YT6001123456",
    pageCancelledText: false,
    isLoading: false,
    hasExplicitEmptyState: false,
    renderedRowCount: 1,
  });
  assert.equal(picked.outcome, "already_picked_up");

  const orderCancelledOnly = evaluateCancelPickupAfterState({
    afterRowText: "6948000000000006002 买家订单已取消 待揽收",
    pageCancelledText: false,
    isLoading: false,
    hasExplicitEmptyState: false,
    renderedRowCount: 1,
  });
  assert.equal(orderCancelledOnly.outcome, "cancel_failed");

  const waybillCancelled = evaluateCancelPickupAfterState({
    afterRowText: "6948000000000006003 已取消寄件",
    pageCancelledText: false,
    isLoading: false,
    hasExplicitEmptyState: false,
    renderedRowCount: 1,
  });
  assert.equal(waybillCancelled.outcome, "cancelled");
});

test("[S6-12] dispatchWriter does not trip haltedEarly or consecutiveNonRiskFailures on refund_blocked weavers", async () => {
  const g1 = makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948000000000009201"] });
  const g2 = makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948000000000009202"] });
  const g3 = makeDispatchGroup({ weaverId: "usr_w3", weaverNo: "ZJ26103", orderIds: ["6948000000000009203"] });
  const submittedWeavers: string[] = [];

  const wave = await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          const refunded = input.targetOrderIds.filter((id) => input.knownRefundedOrderIds.includes(id));
          if (refunded.length > 0) {
            const snap = makeGoodSnap([], input.weaverNo, "韵达快递", { rowRefundedOrderIds: refunded });
            return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [] };
          }
          submittedWeavers.push(input.weaverId);
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "韵达快递");
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: true, capturedTrackingNos: ["YD9203"] };
        },
      }),
      locators: loadEffectiveLocators(),
      lockToken,
      groups: [g1, g2, g3],
      liveRefundedOrderIds: ["6948000000000009201", "6948000000000009202"],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      interWeaverDelayMs: 0,
    },
    { mode: "full_auto" },
  ));
  assert.deepEqual(submittedWeavers, ["usr_w3"]);
  assert.equal(wave.haltedEarly, undefined);
});

test("[S7-6] executeStockDrawerUpdate detects login redirect / captcha via checkPageRiskDom", async () => {
  await withTempDir("wxtz-w2a-s7-6-", async (tmpDir) => {
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-s7-6",
      `
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", async () => {
  globalThis.location = { href: "https://fxg.jinritemai.com/login/common" };
  globalThis.HTMLElement = class HTMLElement {};
  globalThis.window = { __vc_is_render__: true, getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }) };
  globalThis.document = {
    body: { innerText: "扫码登录 请完成安全验证" },
    querySelectorAll: () => [],
    querySelector: (sel) => String(sel).includes("captcha") ? {} : null,
  };
  const page = {
    cdp: async () => ({}),
    events: async () => [],
    goto: async () => {},
    evaluate: async (fn, arg) => fn(arg),
    snapshot: async () => "login page",
    waitForSelector: async () => {},
  };
  const sleep = async () => {};
  const space = { name: "wxtz-doudian-workstation", id: "sp1", pages: async () => [page], adopt: async () => page, finish: async () => {} };
  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFn("page", "sleep", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", s)(
    page, sleep, async () => [space], async () => space, async () => space, async () => space,
  );
});
`,
    );

    const transport = createEgoCliTransport({ egoBinPath: fakeBin, doudianOrigin: "http://127.0.0.1:3905" });
    const locators = loadEffectiveLocators();
    await assert.rejects(
      () => withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(
        [{ skuCode: "TZ-SASA-01", productId: "P1", currentShelfStock: 10, targetStock: 0 }],
        { transport, locators, lockToken, currentProducts: [], interSkuDelayMs: 0 },
      )),
      /AUTH_EXPIRED|CAPTCHA_REQUIRED/,
    );
  });
});

test("[S3-6 / S6-4 / S6-9] Track B DOM queryLiveBackend uses knownRefundSet, prepRows checks rowAllIds & ignores 售后已关闭, and DOM cancel checks picked-up first", async () => {
  const parentId = "6948600000000000001";
  const childId = "6948600000000000002";
  await withTempDir("wxtz-w2a-trackb-", async (dir) => {
    await withHttpOrigin(async (_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/order/searchlist") {
        res.end(JSON.stringify({
          code: 0,
          total: 1,
          data: [{
            shop_order_id: parentId,
            order_status: 2,
            receiver_info: { post_receiver: "张*", post_addr: { province: "浙江省", city: "杭州市" } },
            product_item: [{ item_order_id: childId, aftersale_status: 0 }],
          }],
        }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin);
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
      const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          doudianAddressAlias: "D1-ZJ26108-林姨",
          targetOrderIds: [toOutboundDoudianOrderId(childId)],
          parentOrderIdByTarget: { [childId]: parentId },
          primaryCarrier: "韵达快递",
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          knownRefundedOrderIds: [parentId],
          mode: "full_auto",
          preferDirectRpc: false,
        },
        locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
        lockToken,
      }));
      assert.equal(res.submitted, false);
      assert.ok(res.firstSnapshot.rowRefundedOrderIds.includes(childId));
    });
  });
});


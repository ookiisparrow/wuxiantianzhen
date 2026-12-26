import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { classifyWorkstationFault, toOutboundDoudianOrderId } from "@wxtz/shared";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver } from "../drivers/openApiDriver.ts";
import { EXPORT_PAGE_URLS } from "../ego/exportCenterDriver.ts";
import { decodeStructuredEgoParamsFromScript } from "../ego/egoScriptRunner.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { createEgoCliTransport, processRpcBookingResult } from "../egoDriver.ts";
import { DOUDIAN_AUTH_ERR_RE, DOUDIAN_CAPTCHA_ERR_RE } from "../rules/doudianRiskRules.ts";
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
    "fake-ego-batch1-vm.mjs",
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

test("[Batch1-1] risk regexes catch biz_code_401/6xxxx0901/decision_*/verifycenter and biz-code checks inspect status_code & sub_code", async () => {
  // 1a. Risk regex alignment with classifyInPageRisk outputs
  assert.equal(DOUDIAN_AUTH_ERR_RE.test("biz_code_401"), true, "DOUDIAN_AUTH_ERR_RE must match biz_code_401");
  assert.equal(DOUDIAN_AUTH_ERR_RE.test("biz_code_600010901"), true, "DOUDIAN_AUTH_ERR_RE must match biz_code_6xxxx0901");
  assert.equal(DOUDIAN_CAPTCHA_ERR_RE.test("decision_BLOCK"), true, "DOUDIAN_CAPTCHA_ERR_RE must match decision_BLOCK");
  assert.equal(DOUDIAN_CAPTCHA_ERR_RE.test("decision_VERIFY"), true, "DOUDIAN_CAPTCHA_ERR_RE must match decision_VERIFY");
  assert.equal(DOUDIAN_CAPTCHA_ERR_RE.test("verifycenter redirected"), true, "DOUDIAN_CAPTCHA_ERR_RE must match verifycenter");
  assert.equal(classifyWorkstationFault(new Error("decision_BLOCK")).code, "DOUDIAN_RISK_CHALLENGE");
  assert.equal(classifyWorkstationFault(new Error("verifycenter challenge")).code, "DOUDIAN_RISK_CHALLENGE");
  assert.equal(classifyWorkstationFault(new Error("biz_code_400012")).code, "DOUDIAN_RISK_CHALLENGE");

  // 1b. processRpcBookingResult catches non-zero status_code / sub_code even when code is 0 or absent
  const targetId = "6948100000000000001";
  const rStatusCode = processRpcBookingResult(
    [targetId],
    { [targetId]: [targetId] },
    { ok: true, status: 200, body: { code: 0, status_code: 50001, msg: "风控校验拒绝" } },
    undefined,
    "yunda",
  );
  assert.equal(rStatusCode.ok, false);
  assert.equal(rStatusCode.ambiguous, false, "explicit non-zero status_code with zero successes must fail definitively, not ambiguous");
  assert.equal(rStatusCode.outcome.status, "failed");
  if (rStatusCode.outcome.status === "failed") assert.equal(rStatusCode.outcome.faultCode, "biz_code_50001");

  const rSubCode = processRpcBookingResult(
    [targetId],
    { [targetId]: [targetId] },
    { ok: true, status: 200, body: { sub_code: 50002, sub_msg: "渠道子错误" } },
    undefined,
    "yunda",
  );
  assert.equal(rSubCode.ok, false);
  assert.equal(rSubCode.ambiguous, false, "explicit non-zero sub_code with zero successes must fail definitively");
  assert.equal(rSubCode.outcome.status, "failed");
  if (rSubCode.outcome.status === "failed") assert.equal(rSubCode.outcome.faultCode, "biz_code_50002");

  // 1c. safeFetchJson triggers CSRF refresh when 10010 / 6xxxx0902 arrives in status_code or sub_code (even with code=0)
  const runSafeFetch = async (firstBody: Record<string, unknown>) => {
    const reqUrls: string[] = [];
    let bizCalls = 0;
    const winObj: Record<string, unknown> = {
      location: { href: "https://fxg.jinritemai.com/ffa/g/list", origin: "https://fxg.jinritemai.com" },
      __INITIAL_USER_INFO__: { data: { token: "old_tok" } },
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
      fetch: async (u: string) => {
        reqUrls.push(String(u));
        if (String(u).includes("/common/index/index")) {
          return new Response(JSON.stringify({ code: 0, data: { token: "fresh_tok" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        bizCalls += 1;
        if (bizCalls === 1) {
          return new Response(JSON.stringify(firstBody), { status: 200, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ code: 0, data: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    };
    const ctx = vm.createContext({
      window: winObj,
      location: winObj.location,
      document: { querySelectorAll: () => [] },
      HTMLElement: class {},
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      Headers,
      AbortController,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
    const fn = vm.runInContext(
      `(async () => { ${buildInPageRiskFetchSnippet({ stealthState: false })}; return await safeFetchJson("/api/test/ping"); })()`,
      ctx,
    ) as Promise<{ ok: boolean; body?: { data?: { ok?: boolean } } }>;
    const out = await fn;
    return { out, reqUrls, bizCalls };
  };

  const csrfFromStatusCode = await runSafeFetch({ code: 0, status_code: 10010 });
  assert.equal(csrfFromStatusCode.bizCalls, 2, "status_code=10010 with code=0 must trigger CSRF refresh & retry");
  assert.equal(csrfFromStatusCode.out.body?.data?.ok, true);

  const csrfFromSubCode = await runSafeFetch({ code: 0, sub_code: 600010902 });
  assert.equal(csrfFromSubCode.bizCalls, 2, "sub_code=600010902 with code=0 must trigger CSRF refresh & retry");
  assert.equal(csrfFromSubCode.out.body?.data?.ok, true);

  // 1d. fetchProductSkuPreview & executeDirectStockUpdate fail closed on non-zero status_code/sub_code with code=0
  await withTempDir("wxtz-b1-subcode-", async (dir) => {
    await withHttpOrigin(async (_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/product/tproduct/previewOnline") {
        res.end(JSON.stringify({ code: 0, status_code: 50011, msg: "预览状态码异常" }));
        return;
      }
      if (url.pathname === "/stock/manage/edit") {
        res.end(JSON.stringify({ code: 0, sub_code: 50012, sub_msg: "库存子码拒绝" }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin, "/ffa/g/list");
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
      const preview = await transport.fetchProductSkuPreview!("3858030749064233873");
      assert.equal(preview.ok, false, "fetchProductSkuPreview must fail when status_code is non-zero even if code===0");
      assert.match(preview.error ?? "", /预览状态码异常|50011/);

      const stockRes = await withTestBrowserLock((lockToken) =>
        transport.executeDirectStockUpdate!({
          productId: "3858030749064233873",
          skuId: "sku_1",
          skuCode: "TZ-MOMO-01",
          specDetailIds: "1001",
          stepStockNum: 1,
          currentStock: 5,
          targetStock: 3,
          reqToken: "tok_1",
          lockToken,
        }),
      );
      assert.equal(stockRes.ok, false, "executeDirectStockUpdate must fail when sub_code is non-zero even if code===0");
      assert.match(stockRes.error ?? "", /库存子码拒绝|50012/);
    });
  });
});

test("[Batch1-2] executeAutoReshipTasks waybill backfill enforces capture health check instead of skipHealthCheck", async () => {
  const orderId = "6948200000000000001";
  const oldTrack = "YD_OLD_2001";

  for (const riskMode of ["auth", "captcha"] as const) {
    let parcelCaptures = 0;
    const cloud = makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [{
          packageId: "pkg_reship_2001",
          externalOrderIds: [orderId],
          parentExternalOrderIds: [orderId],
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "D1-ZJ26101-林姨",
          trackingNo: oldTrack,
          failedCarrierCode: "yunda",
          excludedCarriers: ["yunda"],
          blockedCarriers: [],
          preferJdUrgentRelay: false,
          reason: "超时未揽收",
        }],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
    });
    const transport = makeTransport({
      queryAftersalesByOrderIds: async () =>
        makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [
          { url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], total: 0 } } },
        ]),
      cancelOnlinePostPickup: async () => ({ outcome: "cancelled", trackingNo: oldTrack, detail: "cancelled" }),
      executeOnlinePostGroup: async ({ input }) => ({
        ok: true,
        firstSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
        secondSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
        submitted: !input.dryRunReset,
        resetDone: Boolean(input.dryRunReset),
        capturedTrackingNos: [],
        steps: [],
      }),
      capturePassiveJson: async (p) => {
        parcelCaptures += 1;
        return {
          pageUrl: p.pageUrl,
          finalUrl: riskMode === "auth" ? "https://fxg.jinritemai.com/login/common" : p.pageUrl,
          authRedirected: riskMode === "auth",
          captchaDetected: riskMode === "captcha",
          responses: [],
        };
      },
    });
    await withTempDir("wxtz-batch1-2-", async (dir) => {
      const driver = new DoudianEgoCdpDriver({
        transport,
        cloud,
        dispatchCheckpointPath: path.join(dir, "dispatch-wal.json"),
        waybillRetryDelaysMs: [0, 0, 0],
      });
      await assert.rejects(
        () => driver.executeAutoReshipTasks(),
        riskMode === "auth" ? /AUTH_EXPIRED/ : /CAPTCHA_REQUIRED/,
        `reship backfill must throw immediately on ${riskMode} instead of skipping health check`,
      );
      assert.equal(parcelCaptures, 1, `reship backfill must stop on first ${riskMode} failure, not retry 3 times`);
    });
  }
});

test("[Batch1-3] executeAutoReshipTasks blocks & syncs parent-order / synthetic-child refunds while preserving healthy real sibling isolation", async () => {
  const runReshipRefundCase = async (params: {
    taskExternalOrderIds: string[];
    taskParentExternalOrderIds?: string[];
    aftersaleItems: Array<{ shopOrderId: string; skuOrderId: string }>;
  }) => {
    let cancelCalls = 0;
    const syncedRefundOrderIds: string[] = [];
    const cloud = makeMockCloud({
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [{
          packageId: "pkg_reship_3001",
          externalOrderIds: params.taskExternalOrderIds,
          ...(params.taskParentExternalOrderIds ? { parentExternalOrderIds: params.taskParentExternalOrderIds } : {}),
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "D1-ZJ26101-林姨",
          trackingNo: "YD_OLD_3001",
          failedCarrierCode: "yunda",
          excludedCarriers: ["yunda"],
          blockedCarriers: [],
          preferJdUrgentRelay: false,
          reason: "超时未揽收",
        }],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.commitDouyinCsv": (p) => {
        for (const r of (p.refundRows as Array<{ externalOrderId: string }>) ?? []) {
          syncedRefundOrderIds.push(r.externalOrderId);
        }
        return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
      },
      "admin.recordAutoReship": () => ({ ok: true }),
    });
    const transport = makeTransport({
      queryAftersalesByOrderIds: async () =>
        makeCapture("https://fxg.jinritemai.com/ffa/merchant-aftersale-workbench/aftersale/list", [{
          url: "https://fxg.jinritemai.com/after_sale/pc/list",
          status: 200,
          body: {
            code: 0,
            data: {
              total: params.aftersaleItems.length,
              items: params.aftersaleItems.map((it) => ({
                order_info: { shop_order_id: it.shopOrderId, sku_order_id: it.skuOrderId },
                after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" },
              })),
            },
          },
        }]),
      cancelOnlinePostPickup: async () => {
        cancelCalls += 1;
        return { outcome: "cancelled", trackingNo: "YD_OLD_3001", detail: "cancelled" };
      },
      executeOnlinePostGroup: async ({ input }) => ({
        ok: true,
        firstSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
        secondSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递"),
        submitted: !input.dryRunReset,
        resetDone: Boolean(input.dryRunReset),
        capturedTrackingNos: input.dryRunReset ? [] : ["ZT_NEW_3001"],
        steps: [],
      }),
    });
    const res = await withTempDir("wxtz-batch1-3-", async (dir) => {
      const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: path.join(dir, "dispatch-wal.json"), waybillRetryDelaysMs: [0] });
      return driver.executeAutoReshipTasks();
    });
    return { res, cancelCalls, syncedRefundOrderIds };
  };

  // Case 3a: task stores parent order ID P, Doudian aftersale returns child order C under parent P
  const caseA = await runReshipRefundCase({
    taskExternalOrderIds: ["6948300000000000001"],
    taskParentExternalOrderIds: ["6948300000000000001"],
    aftersaleItems: [{ shopOrderId: "6948300000000000001", skuOrderId: "6948300000000000002" }],
  });
  assert.equal(caseA.cancelCalls, 0, "Case 3a: child refund under task parent P must block cancel & rebook");
  assert.equal(caseA.res.details[0]?.outcome, "cancel_failed");
  assert.deepEqual(caseA.syncedRefundOrderIds, ["6948300000000000002"]);

  // Case 3b: task stores synthetic child P_1 without separate parentExternalOrderIds, Doudian returns real child C under P
  const caseB = await runReshipRefundCase({
    taskExternalOrderIds: ["6948300000000000010_1"],
    aftersaleItems: [{ shopOrderId: "6948300000000000010", skuOrderId: "6948300000000000011" }],
  });
  assert.equal(caseB.cancelCalls, 0, "Case 3b: child refund under synthetic child's parent P must block cancel & rebook");
  assert.equal(caseB.res.details[0]?.outcome, "cancel_failed");
  assert.deepEqual(caseB.syncedRefundOrderIds, ["6948300000000000011"]);

  // Case 3c: task stores real child C1 with parent P, Doudian returns synthetic child P_1 under P
  const caseC = await runReshipRefundCase({
    taskExternalOrderIds: ["6948300000000000021"],
    taskParentExternalOrderIds: ["6948300000000000020"],
    aftersaleItems: [{ shopOrderId: "6948300000000000020", skuOrderId: "6948300000000000020_1" }],
  });
  assert.equal(caseC.cancelCalls, 0, "Case 3c: synthetic child refund P_1 must block sibling C1 under P");
  assert.equal(caseC.res.details[0]?.outcome, "cancel_failed");
  assert.deepEqual(caseC.syncedRefundOrderIds, ["6948300000000000020_1"]);

  // Case 3d: distinct healthy real child C1 under P must NOT be blocked by real sibling C2 refund
  const caseD = await runReshipRefundCase({
    taskExternalOrderIds: ["6948300000000000031"],
    taskParentExternalOrderIds: ["6948300000000000030"],
    aftersaleItems: [{ shopOrderId: "6948300000000000030", skuOrderId: "6948300000000000032" }],
  });
  assert.equal(caseD.cancelCalls, 1, "Case 3d: distinct sibling C2 refund must not falsely block healthy child C1");
  assert.equal(caseD.res.reshipped, 1);
});

test("[Batch1-4] Track B DOM queryLiveBackend adapts to capped pageSize without total and flags premature empty page as truncated", async () => {
  const o1 = "6948400000000000001";
  const o2 = "6948400000000000002";
  const o3 = "6948400000000000003";
  const mkOrder = (id: string) => ({
    shop_order_id: id,
    order_status: 2,
    receiver_info: { post_receiver: "张*", post_addr: { province: "浙江省", city: "杭州市" } },
    product_item: [{ item_order_id: id, aftersale_status: 0 }],
  });

  // 4a. Server caps pageSize to 2 and omits total (total: 0): page 0 -> [o1, o2], page 1 -> [o3]
  await withTempDir("wxtz-b1-trackb-cap-", async (dir) => {
    const pagesSeen: number[] = [];
    await withHttpOrigin(async (_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/order/searchlist") {
        const page = Number(url.searchParams.get("page") ?? "0");
        pagesSeen.push(page);
        if (page === 0) { res.end(JSON.stringify({ code: 0, data: [mkOrder(o1), mkOrder(o2)] })); return; }
        if (page === 1) { res.end(JSON.stringify({ code: 0, data: [mkOrder(o3)] })); return; }
        res.end(JSON.stringify({ code: 0, data: [] }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin);
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
      const res = await withTestBrowserLock((lockToken) =>
        transport.executeOnlinePostGroup({
          input: {
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            targetOrderIds: [o1, o2, o3].map((id) => toOutboundDoudianOrderId(id)),
            primaryCarrier: "韵达快递",
            fallbackCarrier: "中通快递",
            maxFreightFen: 600,
            knownRefundedOrderIds: [],
            mode: "full_auto",
            preferDirectRpc: false,
          },
          locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
          lockToken,
        }),
      );
      assert.ok(pagesSeen.includes(1), `Track B must fetch page 1 when server caps pageSize below 100 (seen pages=${pagesSeen.join(",")})`);
      assert.equal(
        res.firstSnapshot.blockingAlerts.some((a) => a.includes("缺失目标单") || a.includes("分页不完整")),
        false,
        `Track B must find all 3 orders across capped pages without missing/truncated alerts, got: ${res.firstSnapshot.blockingAlerts.join(" | ")}`,
      );
      assert.deepEqual(res.firstSnapshot.rowRefundedOrderIds, []);
    });
  });

  // 4b. Server reports total=3, page 0 returns 2 rows, page 1 returns empty [] -> must flag 分页不完整
  await withTempDir("wxtz-b1-trackb-trunc-", async (dir) => {
    await withHttpOrigin(async (_req, res, url) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (url.pathname === "/api/order/searchlist") {
        const page = Number(url.searchParams.get("page") ?? "0");
        if (page === 0) { res.end(JSON.stringify({ code: 0, total: 3, data: [mkOrder(o1), mkOrder(o2)] })); return; }
        res.end(JSON.stringify({ code: 0, total: 3, data: [] }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    }, async (origin) => {
      const egoBin = makeVmEgoBin(dir, origin);
      const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
      const res = await withTestBrowserLock((lockToken) =>
        transport.executeOnlinePostGroup({
          input: {
            weaverId: "usr_w1",
            weaverNo: "ZJ26108",
            doudianAddressAlias: "D1-ZJ26108-林姨",
            targetOrderIds: [o1, o2].map((id) => toOutboundDoudianOrderId(id)),
            primaryCarrier: "韵达快递",
            fallbackCarrier: "中通快递",
            maxFreightFen: 600,
            knownRefundedOrderIds: [],
            mode: "full_auto",
            preferDirectRpc: false,
          },
          locators: { pageUrl: `${origin}/ffa/morder/logistics/online-post` } as never,
          lockToken,
        }),
      );
      assert.ok(
        res.firstSnapshot.blockingAlerts.some((a) => a.includes("分页不完整")),
        `Track B must flag premature empty page when allRows.length < total, got: ${res.firstSnapshot.blockingAlerts.join(" | ")}`,
      );
    });
  });
});

test("[Batch1-5] CSV hot folder & OpenAPI refund card lookup checks child first and falls back to parent without duplicate or sibling false alerts", async () => {
  // 5a. Child C1 missing in cloud index, parent P1 is in making -> fallback hits P1 and alerts under C1 (once)
  await withTempDir("wxtz-b1-csv-fb-", async (hotDir) => {
    const childId = "6948500000000000002";
    const parentId = "6948500000000000001";
    fs.writeFileSync(
      path.join(hotDir, "aftersales_fallback.csv"),
      `\uFEFF子订单编号,主订单编号,售后状态,售后原因\r\n${childId},${parentId},待商家处理,拍错\r\n`,
      "utf8",
    );
    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
      "admin.batchLookupOrderFulfillmentCards": (p) => {
        const ids = (p.externalOrderIds as string[]) ?? [];
        const cards: Record<string, unknown> = {};
        for (const id of ids) {
          cards[id] = id === parentId
            ? { found: true, externalOrderId: parentId, packageId: "pkg_p1", packageStatus: "making", isMakingOrPast: true }
            : { found: false, externalOrderId: id };
        }
        return { cards };
      },
    });
    const scan = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, archiveProcessed: false });
    assert.deepEqual(scan.committedRefundExternalIds, [childId]);
    assert.deepEqual(scan.committedRefundParentByExternalId, { [childId]: parentId });

    await withEngine({ cloud, initialConfig: { csvHotFolderDir: hotDir } }, async ({ engine }) => {
      await engine.scanCsvHotFolder();
      const alerts = engine.getSnapshot().exceptions.filter((e) => e.kind === "making_refund_alert");
      assert.equal(alerts.length, 1, "must emit exactly 1 making_refund_alert via parent fallback");
      assert.equal(alerts[0]?.externalOrderId, childId, "alert must be keyed to refunded child externalOrderId, not parentId");
    });
  });

  // 5b. Child C1 is found directly as already refunded while sibling under P1 is still making -> 0 alerts (no fallback to P1)
  await withTempDir("wxtz-b1-csv-nofb-", async (hotDir) => {
    const childId = "6948500000000000012";
    const parentId = "6948500000000000011";
    fs.writeFileSync(
      path.join(hotDir, "aftersales_direct_refunded.csv"),
      `\uFEFF子订单编号,主订单编号,售后状态,售后原因\r\n${childId},${parentId},退款成功,协商退款\r\n`,
      "utf8",
    );
    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
      "admin.batchLookupOrderFulfillmentCards": () => ({
        cards: {
          [childId]: { found: true, externalOrderId: childId, packageId: "pkg_c1", packageStatus: "refunded", isMakingOrPast: true },
          [parentId]: { found: true, externalOrderId: parentId, packageId: "pkg_c2_sibling", packageStatus: "making", isMakingOrPast: true },
        },
      }),
    });
    await withEngine({ cloud, initialConfig: { csvHotFolderDir: hotDir } }, async ({ engine }) => {
      await engine.scanCsvHotFolder();
      const alerts = engine.getSnapshot().exceptions.filter((e) => e.kind === "making_refund_alert");
      assert.equal(alerts.length, 0, "must NOT fall back to parent P1 when direct child card C1 is already found (refunded)");
    });
  });

  // 5c. OpenAPI driver also falls back from child externalOrderId to parentExternalOrderId
  const oaChild = "6948500000000000022";
  const oaParent = "6948500000000000021";
  const oaCloud = makeMockCloud({
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }),
    "admin.batchLookupOrderFulfillmentCards": () => ({
      cards: {
        [oaChild]: { found: false, externalOrderId: oaChild },
        [oaParent]: { found: true, externalOrderId: oaParent, packageId: "pkg_oa_p1", packageStatus: "making", isMakingOrPast: true },
      },
    }),
  });
  const oaDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "shop_1" },
    cloud: oaCloud,
    transport: {
      async call<T>(method: string): Promise<T> {
        if (method === "order.searchList") return { shop_order_list: [], total: 0 } as T;
        if (method === "afterSale.List") {
          return {
            items: [{
              order_info: { shop_order_id: oaParent, sku_order_id: oaChild },
              after_sale_info: { after_sale_status: 6, after_sale_status_text: "待商家处理" },
            }],
            total: 1,
          } as T;
        }
        return {} as T;
      },
    },
  });
  const oaRes = await oaDriver.pullOrdersAndAftersales();
  assert.deepEqual(oaRes.highRiskMakingRefunds, [oaChild], "OpenAPI pull must fall back to parent card when child card is not found");
});

test("[Batch1-6] drifted Doudian page URLs align with doudian-locators.json across exportCenterDriver and egoDriver", async () => {
  const baseLocators = loadEffectiveLocators();
  const canonicalAftersaleUrl = baseLocators.passiveJsonEndpoints.aftersaleList!.pageUrl;
  const canonicalParcelUrl = baseLocators.passiveJsonEndpoints.parcelCenter!.pageUrl;
  const canonicalAddressUrl = baseLocators.passiveJsonEndpoints.addressList!.pageUrl;

  assert.equal(EXPORT_PAGE_URLS.aftersales, canonicalAftersaleUrl, "EXPORT_PAGE_URLS.aftersales must match doudian-locators.json");
  assert.equal(EXPORT_PAGE_URLS.parcels, canonicalParcelUrl, "EXPORT_PAGE_URLS.parcels must match doudian-locators.json");

  await withTempDir("wxtz-b1-urls-", async (dir) => {
    const capturedScripts: string[] = [];
    const spyBin = createFakeEgoBin(
      dir,
      "spy-ego.mjs",
      `
import fs from "node:fs";
let src = "";
for await (const chunk of process.stdin) src += chunk.toString("utf8");
fs.appendFileSync(${JSON.stringify(path.join(dir, "scripts.log"))}, src + "\\n---END---\\n", "utf8");
const m = src.match(/fs\\.writeFileSync\\(([^,]+),/);
if (m) {
  const outPath = JSON.parse(m[1]);
  fs.writeFileSync(outPath, JSON.stringify({
    ok: true, readyForSmsInput: false, authRedirected: false, captchaDetected: false, durationMs: 1,
    goods: { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] },
    orders: { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] },
    aftersales: { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] },
    parcels: { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] },
    addresses: { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] },
    bills: { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [] },
  }), "utf8");
}
`,
    );
    const transport = createEgoCliTransport({
      egoBinPath: spyBin,
      persistentSession: false,
    });
    const emptyAftersaleCap = await transport.queryAftersalesByOrderIds!([]);
    assert.equal(emptyAftersaleCap.pageUrl, canonicalAftersaleUrl, "queryAftersalesByOrderIds must use canonical aftersale URL");

    await transport.captureMultiplexedSweep!({ lookbackDays: 7, parcelSignedLookbackDays: 7 });
    const logContent = fs.readFileSync(path.join(dir, "scripts.log"), "utf8");
    capturedScripts.push(logContent);
    const decoded = decodeStructuredEgoParamsFromScript<{ domainUrls?: Record<string, string> }>(logContent);
    const serializedUrls = JSON.stringify(decoded?.domainUrls ?? {});
    assert.equal(decoded?.domainUrls?.aftersaleList, canonicalAftersaleUrl, "captureMultiplexedSweep must use canonical aftersale URL");
    assert.equal(decoded?.domainUrls?.parcelCenter, canonicalParcelUrl, "captureMultiplexedSweep must use canonical parcelCenter URL");
    assert.ok(!serializedUrls.includes("/ffa/maftersale/aftersale/list") && !logContent.includes("/ffa/maftersale/aftersale/list"), "captureMultiplexedSweep must not contain drifted /ffa/maftersale URL");
    assert.ok(!serializedUrls.includes("/ffa/morder/logistics/parcelcenter") && !logContent.includes("/ffa/morder/logistics/parcelcenter"), "captureMultiplexedSweep must not contain drifted /ffa/morder/logistics/parcelcenter URL");

    const egoSrc = fs.readFileSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../egoDriver.ts"), "utf8");
    assert.ok(
      !egoSrc.includes('"/ffa/morder/logistics/address"'),
      "egoDriver.ts executeAddressModalPrefill fallback ratePath must align to /ffa/morder/logistics/address-list",
    );
    assert.ok(canonicalAddressUrl.endsWith("/ffa/morder/logistics/address-list"));
  });
});

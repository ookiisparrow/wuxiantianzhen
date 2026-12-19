import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { chunkShippingBillsByTrackingNo, scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { commitDouyinBatchToCloud, parseGroupOrderIds } from "../domainHelpers.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { DOUDIAN_DIRECT_REQUEST_JS, DOM_HELPERS_JS, META_PARSER_JS } from "../ego/inPageSnippets.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { makeDispatchGroup, makeMockCloud, withTempDir } from "./_helpers.ts";

function runVmSnippet<T>(origin: string, code: string, opts: { fastTimers?: boolean } = {}): Promise<T> {
  const fastSetTimeout = opts.fastTimers
    ? (fn: (...args: unknown[]) => void, _ms?: number, ...args: unknown[]) => setTimeout(fn, 0, ...args)
    : setTimeout;
  const win: Record<string, unknown> = {
    location: { href: `${origin}/ffa/morder/order/list`, origin, protocol: new URL(origin).protocol },
    setInterval,
    clearInterval,
    setTimeout: fastSetTimeout,
    clearTimeout,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    fetch: (u: string, init: Record<string, unknown> = {}) => {
      const { credentials: _c, ...rest } = init ?? {};
      return fetch(new URL(String(u), origin), rest as RequestInit);
    },
  };
  const ctx = vm.createContext({
    window: win,
    document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } },
    location: win.location,
    localStorage: { getItem: () => null, setItem() {} },
    HTMLElement: class {},
    getComputedStyle: win.getComputedStyle,
    Headers,
    AbortController,
    TextDecoder,
    URL,
    URLSearchParams,
    btoa,
    atob,
    setTimeout: fastSetTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  });
  return vm.runInContext(`(async () => {\n${code}\n})()`, ctx) as Promise<T>;
}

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

test("[P0-08a] csvHotFolder fails closed without archiving or committing when any row has fatal parse warnings", async () => {
  const cases: Array<{ name: string; fileName: string; content: string; warnPat: RegExp }> = [
    {
      name: "refund unrecognized status alongside valid row",
      fileName: "aftersales_partial_bad.csv",
      content: [
        "子订单编号,售后状态,售后原因",
        "6951000000000000001,待商家处理,拍错了",
        "6951000000000000002,未知神秘状态XYZ,坏了",
      ].join("\r\n"),
      warnPat: /售后状态无法识别/,
    },
    {
      name: "order scientific notation alongside valid row",
      fileName: "orders_sci.csv",
      content: [
        "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
        "6951000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1111",
        "6.951E+18,TZ-SASA-01,1,58.00,浙江省,杭州市,王*,138****2222",
      ].join("\r\n"),
      warnPat: /科学计数法/,
    },
    {
      name: "order empty skuCode alongside valid row",
      fileName: "orders_nosku.csv",
      content: [
        "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
        "6951000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1111",
        "6951000000000000003,,1,58.00,浙江省,杭州市,王*,138****2222",
      ].join("\r\n"),
      warnPat: /商家编码为空/,
    },
    {
      name: "order invalid qty and paid alongside valid row",
      fileName: "orders_badnum.csv",
      content: [
        "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
        "6951000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1111",
        "6951000000000000004,TZ-SASA-01,0,bad_amt,浙江省,杭州市,王*,138****2222",
      ].join("\r\n"),
      warnPat: /数量非法|金额非法/,
    },
  ];

  for (const tc of cases) {
    await withTempDir("wxtz-p008-fatal-", async (tmpDir) => {
      const validRefund = "子订单编号,售后状态,售后原因\r\n6951000000000000099,已撤销,取消\r\n";
      const validOrders = [
        "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
        "6951000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1111",
      ].join("\r\n");

      if (tc.fileName.startsWith("orders_")) {
        fs.writeFileSync(path.join(tmpDir, "aftersales_ok.csv"), `\uFEFF${validRefund}`, "utf8");
      } else {
        fs.writeFileSync(path.join(tmpDir, "orders_ok.csv"), `\uFEFF${validOrders}`, "utf8");
      }
      const badPath = path.join(tmpDir, tc.fileName);
      fs.writeFileSync(badPath, `\uFEFF${tc.content}`, "utf8");

      let committedOrdersSeen = 0;
      const cloud = makeMockCloud({
        "admin.commitDouyinCsv": (p) => {
          committedOrdersSeen += ((p.orderRows as unknown[]) ?? []).length;
          return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 };
        },
      });
      const res = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud, archiveProcessed: true });

      assert.equal(res.errors.length, 1, `${tc.name}: expected 1 error`);
      assert.match(res.errors[0]!, tc.warnPat, tc.name);
      assert.equal(fs.existsSync(badPath), false, `${tc.name}: bad file must be moved out of hot folder into quarantine`);
      const qEntry = res.quarantinedFiles?.find((q) => q.fileName === tc.fileName);
      assert.ok(qEntry && fs.existsSync(qEntry.targetPath), `${tc.name}: bad file must be preserved in quarantine/`);
      assert.equal(fs.existsSync(path.join(tmpDir, "processed", tc.fileName)), false, tc.name);
      assert.equal(committedOrdersSeen, 0, `${tc.name}: bad file must NOT partially commit orders`);
      assert.equal(res.committedOrders, 0);
      if (!tc.fileName.startsWith("orders_")) {
        assert.equal(res.deferredUnpairedOrders.length, 1);
      }
    });
  }
});

test("[P0-08b] 0-refund empty CSV archives normally but does NOT record SHA-256 in processedCsvHashes", async () => {
  await withTempDir("wxtz-p008-emptyref-", async (tmpDir) => {
    const emptyRefundCsv = "\uFEFF子订单编号,售后状态,售后原因\r\n";
    const orderCsv1 = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6952000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1111",
    ].join("\r\n");
    const orderCsv2 = [
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6952000000000000002,TZ-SASA-01,1,58.00,浙江省,杭州市,王*,138****2222",
    ].join("\r\n");

    const committedOrderIds: string[] = [];
    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": (p) => {
        for (const r of (p.orderRows as Array<{ externalOrderId: string }>) ?? []) committedOrderIds.push(r.externalOrderId);
        return { createdPackages: (p.orderRows as unknown[]).length, mergedOrders: 0, cancelledPreMake: 0 };
      },
    });

    fs.writeFileSync(path.join(tmpDir, "orders_1.csv"), orderCsv1, "utf8");
    fs.writeFileSync(path.join(tmpDir, "refunds_empty.csv"), emptyRefundCsv, "utf8");
    const res1 = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud, archiveProcessed: true });

    assert.deepEqual(res1.errors, []);
    assert.equal(res1.committedOrders, 1);
    assert.equal(res1.committedRefunds, 0);
    assert.deepEqual(res1.committedRefundExternalIds, []);
    assert.equal(Object.keys(res1.nextProcessedHashes).length, 1, "only orders_1.csv hash should be saved, NOT empty refunds CSV");
    assert.equal(fs.existsSync(path.join(tmpDir, "processed", "refunds_empty.csv")), true, "0-refund CSV should still be archived");

    // Next batch arrives with an identical 0-refund empty file and new orders_2.csv
    fs.writeFileSync(path.join(tmpDir, "orders_2.csv"), orderCsv2, "utf8");
    fs.writeFileSync(path.join(tmpDir, "refunds_empty.csv"), emptyRefundCsv, "utf8");
    const res2 = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpDir,
      cloud,
      processedHashes: res1.nextProcessedHashes,
      archiveProcessed: true,
    });

    assert.deepEqual(res2.errors, []);
    assert.equal(res2.skippedDuplicateFiles, 0, "identical 0-refund CSV must NOT be skipped as duplicate");
    assert.equal(res2.deferredUnpairedOrders.length, 0);
    assert.equal(res2.committedOrders, 1);
    assert.deepEqual(committedOrderIds, ["6952000000000000001", "6952000000000000002"]);
  });
});

test("[P0-09a & P1-07] csvHotFolder returns committedRefundExternalIds only on successful cloud commit and exports chunkShippingBillsByTrackingNo", async () => {
  await withTempDir("wxtz-p009-refids-", async (tmpDir) => {
    fs.writeFileSync(
      path.join(tmpDir, "aftersales.csv"),
      "\uFEFF子订单编号,售后状态,售后原因\r\n6953000000000000001,待商家处理,拍错\r\n6953000000000000001,退款中,拍错\r\n6953000000000000002,已撤销,取消\r\n",
      "utf8",
    );

    // Without cloud client: not committed -> []
    const noCloudRes = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, archiveProcessed: false });
    assert.deepEqual(noCloudRes.committedRefundExternalIds, []);

    // When cloud commit fails -> []
    const failCloud = makeMockCloud({
      "admin.commitDouyinCsv": () => { throw new Error("CLOUD_DOWN"); },
    });
    const failRes = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud: failCloud, archiveProcessed: false });
    assert.equal(failRes.errors.length, 1);
    assert.deepEqual(failRes.committedRefundExternalIds, []);

    // When cloud commit succeeds -> deduplicated active refund IDs (excludes closed)
    const okCloud = makeMockCloud({ "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1 }) });
    const okRes = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud: okCloud, archiveProcessed: false });
    assert.deepEqual(okRes.errors, []);
    assert.deepEqual(okRes.committedRefundExternalIds, ["6953000000000000001"]);
  });

  // Exported chunkShippingBillsByTrackingNo keeps same trackingNo together and enforces maxCloudBatchSize
  const bills = [
    { trackingNo: "TRK_A", totalCostFen: 500, billKey: "k1" },
    { trackingNo: "TRK_B", totalCostFen: 300, billKey: "k2" },
    { trackingNo: "TRK_A", totalCostFen: -100, billKey: "k3" },
    { trackingNo: "TRK_C", totalCostFen: 400, billKey: "k4" },
  ];
  const chunks = chunkShippingBillsByTrackingNo(bills, 2);
  assert.equal(chunks.length, 2);
  assert.deepEqual(chunks[0]!.map((b) => b.billKey), ["k1", "k3"]);
  assert.deepEqual(chunks[1]!.map((b) => b.billKey), ["k2", "k4"]);
  assert.throws(
    () => chunkShippingBillsByTrackingNo([{ trackingNo: "TRK_BIG", totalCostFen: 1 }, { trackingNo: "TRK_BIG", totalCostFen: 2 }], 2, 1),
    /超过单批上限 1/,
  );
});

test("[P0-09b] exportCenterDriver supports resumeTaskId for orders and aftersales without creating duplicate export tasks or picking wrong task", async () => {
  // 1) orders resumeTaskId skips checkIsAllowExport & export POST, polls queryDownloadStatus and downloads
  const seenOrderPaths: string[] = [];
  await withHttpOrigin((_req, res, url) => {
    seenOrderPaths.push(url.pathname);
    if (url.pathname === "/order/torder/queryDownloadStatus") {
      const tid = url.searchParams.get("task_id_list");
      res.writeHead(200, { "content-type": "application/json" });
      if (tid === "TASK_ORD_99") {
        res.end(JSON.stringify({ code: 0, data: [{ task_id: "TASK_ORD_99", status: 2 }] }));
      } else {
        res.end(JSON.stringify({ code: 0, data: [] }));
      }
      return;
    }
    if (url.pathname === "/order/torder/exportHistory/downloadfile" && !url.searchParams.has("file_name")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { file_name: "resumed_orders.csv" } }));
      return;
    }
    if (url.pathname === "/order/torder/exportHistory/downloadfile") {
      res.writeHead(200, { "content-type": "text/csv" });
      res.end("col1,col2\n1,2\n");
      return;
    }
    res.writeHead(500);
    res.end("unexpected");
  }, async (origin) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const inPageRateOpts = { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 };
    const snippetOk = buildExportTriggerScriptSnippet({
      reportKind: "orders", startSec: nowSec - 3600, endSec: nowSec, saveDir: "/tmp/x", resumeTaskId: "TASK_ORD_99", inPageRateOpts,
    });
    const outOk = await runVmSnippet<{ ok: boolean; status: string; taskId?: string; fileName?: string; fileBase64?: string }>(
      origin,
      `return await ${snippetOk};`,
      { fastTimers: true },
    );
    assert.equal(outOk.ok, true);
    assert.equal(outOk.status, "downloaded");
    assert.equal(outOk.taskId, "TASK_ORD_99");
    assert.equal(outOk.fileName, "resumed_orders.csv");
    assert.equal(Buffer.from(outOk.fileBase64!, "base64").toString("utf8"), "col1,col2\n1,2\n");
    assert.equal(seenOrderPaths.includes("/order/torder/checkIsAllowExport"), false);
    assert.equal(seenOrderPaths.includes("/order/torder/export"), false);

    const snippetMissing = buildExportTriggerScriptSnippet({
      reportKind: "orders", startSec: nowSec - 3600, endSec: nowSec, saveDir: "/tmp/x", resumeTaskId: "TASK_ORD_MISSING", inPageRateOpts,
    });
    const outMissing = await runVmSnippet<{ ok: boolean; status: string; reason?: string }>(
      origin,
      `return await ${snippetMissing};`,
      { fastTimers: true },
    );
    assert.equal(outMissing.ok, false);
    assert.equal(outMissing.status, "failed");
    assert.match(outMissing.reason ?? "", /TASK_ORD_MISSING/);
  });

  // 2) aftersales resumeTaskId skips export/config & export POST, finds exact task_id in history (never falls back to list[0])
  const seenAfterPaths: string[] = [];
  await withHttpOrigin((_req, res, url) => {
    seenAfterPaths.push(url.pathname);
    if (url.pathname === "/shopuser/aftersale/export/history") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        code: 0,
        data: {
          task_list: [
            { task_id: "TASK_OTHER_01", status: 2, resource_url: "/dl/wrong.xlsx" },
            { task_id: "TASK_AF_88", status: 2, resource_url: "/dl/target_88.xlsx" },
            { task_id: "TASK_AF_QUEUED", status: 1 },
          ],
        },
      }));
      return;
    }
    if (url.pathname === "/dl/target_88.xlsx") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("TARGET_88_CONTENT");
      return;
    }
    if (url.pathname === "/dl/wrong.xlsx") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("WRONG_CONTENT");
      return;
    }
    res.writeHead(500);
    res.end("unexpected");
  }, async (origin) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const inPageRateOpts = { maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 };
    const snippetAf = buildExportTriggerScriptSnippet({
      reportKind: "aftersales", startSec: nowSec - 3600, endSec: nowSec, saveDir: "/tmp/x", resumeTaskId: "TASK_AF_88", inPageRateOpts,
    });
    const outAf = await runVmSnippet<{ ok: boolean; status: string; taskId?: string; fileBase64?: string }>(
      origin,
      `return await ${snippetAf};`,
      { fastTimers: true },
    );
    assert.equal(outAf.ok, true);
    assert.equal(outAf.status, "downloaded");
    assert.equal(outAf.taskId, "TASK_AF_88");
    assert.equal(Buffer.from(outAf.fileBase64!, "base64").toString("utf8"), "TARGET_88_CONTENT");
    assert.equal(seenAfterPaths.includes("/shopuser/aftersale/export/config"), false);
    assert.equal(seenAfterPaths.includes("/shopuser/aftersale/export"), false);

    // Missing task_id must fail cleanly and NOT download list[0] (TASK_OTHER_01)
    const snippetMissing = buildExportTriggerScriptSnippet({
      reportKind: "aftersales", startSec: nowSec - 3600, endSec: nowSec, saveDir: "/tmp/x", resumeTaskId: "TASK_AF_NOT_FOUND", inPageRateOpts,
    });
    const outMissing = await runVmSnippet<{ ok: boolean; status: string; reason?: string; fileBase64?: string }>(
      origin,
      `return await ${snippetMissing};`,
      { fastTimers: true },
    );
    assert.equal(outMissing.ok, false);
    assert.equal(outMissing.status, "failed");
    assert.equal(outMissing.fileBase64, undefined);
    assert.match(outMissing.reason ?? "", /TASK_AF_NOT_FOUND/);

    // Queued task_id returns queued cleanly
    const snippetQueued = buildExportTriggerScriptSnippet({
      reportKind: "aftersales", startSec: nowSec - 3600, endSec: nowSec, saveDir: "/tmp/x", resumeTaskId: "TASK_AF_QUEUED", inPageRateOpts,
    });
    const outQueued = await runVmSnippet<{ ok: boolean; status: string; taskId?: string }>(
      origin,
      `return await ${snippetQueued};`,
      { fastTimers: true },
    );
    assert.equal(outQueued.ok, true);
    assert.equal(outQueued.status, "queued");
    assert.equal(outQueued.taskId, "TASK_AF_QUEUED");
  });
});

test("[P0-11] runDirectPagination respects hasMore when maxTotal===0, recomputes parallel totalNeeded on growth, and marks truncated on short parallel pages", async () => {
  const snippetRisk = buildInPageRiskFetchSnippet({ maxPer10s: 200, maxPer60s: 600, maxHeavyGoodsPer60s: 200 });

  // 1) maxTotal===0, count < pageSize (100), has_more===true -> must NOT stop on page 0
  await withHttpOrigin((_req, res, url) => {
    if (url.pathname === "/api/order/searchlist") {
      const page = Number(url.searchParams.get("page") || "0");
      res.writeHead(200, { "content-type": "application/json" });
      if (page === 0) {
        res.end(JSON.stringify({ code: 0, total: 0, has_more: true, data: [{ shop_order_id: "O1" }, { shop_order_id: "O2" }] }));
      } else {
        res.end(JSON.stringify({ code: 0, total: 0, has_more: false, data: [{ shop_order_id: "O3" }] }));
      }
      return;
    }
    res.writeHead(404).end();
  }, async (origin) => {
    const out = await runVmSnippet<{ ok: boolean; pagesCaptured: number; truncated: boolean; responses: Array<{ body: { data: unknown[] } }> }>(
      origin,
      `${snippetRisk}\n${DOM_HELPERS_JS}\n${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nreturn await runDirectPagination({ kind: "orderList", maxPages: 10, reqOpts: { nowSec: 1764200000 }, interPageMs: 0 });`,
    );
    assert.equal(out.ok, true);
    assert.equal(out.pagesCaptured, 2);
    assert.equal(out.truncated, false);
    assert.equal(out.responses.flatMap((r) => r.body.data).length, 3);
  });

  // 2) parallelOrders recomputes totalNeeded when maxTotal grows during pagination (pageSize capped at 2, total 4 -> grows to 6 on page 1)
  const seenPages: number[] = [];
  await withHttpOrigin((_req, res, url) => {
    if (url.pathname === "/api/order/searchlist") {
      const page = Number(url.searchParams.get("page") || "0");
      seenPages.push(page);
      res.writeHead(200, { "content-type": "application/json" });
      if (page === 0) {
        res.end(JSON.stringify({ code: 0, total: 4, data: [{ shop_order_id: "O0" }, { shop_order_id: "O1" }] }));
      } else if (page === 1) {
        res.end(JSON.stringify({ code: 0, total: 5, data: [{ shop_order_id: "O2" }, { shop_order_id: "O3" }] }));
      } else {
        res.end(JSON.stringify({ code: 0, total: 5, data: [{ shop_order_id: "O4" }] }));
      }
      return;
    }
    res.writeHead(404).end();
  }, async (origin) => {
    const out = await runVmSnippet<{ ok: boolean; pagesCaptured: number; totalReported: number; truncated: boolean }>(
      origin,
      `${snippetRisk}\n${DOM_HELPERS_JS}\n${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nreturn await runDirectPagination({ kind: "orderList", maxPages: 10, reqOpts: { nowSec: 1764200000 }, parallelOrders: true });`,
      { fastTimers: true },
    );
    assert.equal(out.ok, true);
    assert.deepEqual(seenPages, [0, 1, 2]);
    assert.equal(out.pagesCaptured, 3);
    assert.equal(out.totalReported, 5);
    assert.equal(out.truncated, false);
  });

  // 3) parallelOrders marks truncated=true when accCount < maxTotal even if pagesCaptured < pageLimit
  await withHttpOrigin((_req, res, url) => {
    if (url.pathname === "/api/order/searchlist") {
      const page = Number(url.searchParams.get("page") || "0");
      res.writeHead(200, { "content-type": "application/json" });
      if (page === 0) {
        res.end(JSON.stringify({ code: 0, total: 4, data: [{ shop_order_id: "O0" }, { shop_order_id: "O1" }] }));
      } else {
        res.end(JSON.stringify({ code: 0, total: 4, data: [{ shop_order_id: "O2" }] }));
      }
      return;
    }
    res.writeHead(404).end();
  }, async (origin) => {
    const out = await runVmSnippet<{ ok: boolean; pagesCaptured: number; totalReported: number; truncated: boolean }>(
      origin,
      `${snippetRisk}\n${DOM_HELPERS_JS}\n${META_PARSER_JS}\n${DOUDIAN_DIRECT_REQUEST_JS}\nreturn await runDirectPagination({ kind: "orderList", maxPages: 50, reqOpts: { nowSec: 1764200000 }, parallelOrders: true });`,
      { fastTimers: true },
    );
    assert.equal(out.ok, true);
    assert.equal(out.pagesCaptured, 2);
    assert.equal(out.totalReported, 4);
    assert.equal(out.truncated, true);
  });
});

test("[P1-02] safeFetchJson detects captcha WAF HTML responses while preserving login HTML detection", async () => {
  const snippet = buildInPageRiskFetchSnippet();
  await withHttpOrigin((_req, res, url) => {
    if (url.pathname === "/api/captcha_html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>安全验证</title></head><body><div id='vc'>请完成滑块验证 bdturing verifycenter</div></body></html>");
      return;
    }
    if (url.pathname === "/api/login_html") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>商家登录</title></head><body>请扫码登录 passport</body></html>");
      return;
    }
    if (url.pathname === "/api/need_csrf") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 10010, msg: "token expired" }));
      return;
    }
    if (url.pathname === "/common/index/index") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body><script src='https://verify_center/captcha.js'></script></body></html>");
      return;
    }
    res.writeHead(404).end();
  }, async (origin) => {
    const capOut = await runVmSnippet<{ ok: boolean; captchaDetected: boolean; authRedirected: boolean; reason?: string }>(
      origin,
      `${snippet}\nreturn await safeFetchJson("/api/captcha_html");`,
    );
    assert.equal(capOut.ok, false);
    assert.equal(capOut.captchaDetected, true);
    assert.equal(capOut.authRedirected, false);
    assert.equal(capOut.reason, "captcha_html_response");

    const loginOut = await runVmSnippet<{ ok: boolean; captchaDetected: boolean; authRedirected: boolean; reason?: string }>(
      origin,
      `${snippet}\nreturn await safeFetchJson("/api/login_html");`,
    );
    assert.equal(loginOut.ok, false);
    assert.equal(loginOut.authRedirected, true);
    assert.equal(loginOut.captchaDetected, false);
    assert.equal(loginOut.reason, "auth_html_response");

    const csrfCapOut = await runVmSnippet<{ ok: boolean; captchaDetected: boolean; reason?: string }>(
      origin,
      `${snippet}\nreturn await safeFetchJson("/api/need_csrf");`,
    );
    assert.equal(csrfCapOut.ok, false);
    assert.equal(csrfCapOut.captchaDetected, true);
    assert.equal(csrfCapOut.reason, "captcha_html_response");
  });
});

test("[P1-03 & P1-09] parseGroupOrderIds uses nullish coalescing and commitDouyinBatchToCloud commits all refunds/closed before orders with autoDispatchNow only on last order chunk", async () => {
  // P1-03: empty string unscheduledCommaOrderIds must NOT fall back to commaOrderIds
  const emptyUnscheduled = makeDispatchGroup({ commaOrderIds: "69001,69002", unscheduledCommaOrderIds: "" });
  assert.deepEqual(parseGroupOrderIds(emptyUnscheduled), []);
  const undefinedUnscheduled = makeDispatchGroup({ commaOrderIds: "69001,69002", unscheduledCommaOrderIds: undefined });
  assert.deepEqual(parseGroupOrderIds(undefinedUnscheduled), ["69001", "69002"]);

  // P1-09: 5 refunds + 3 closed + 5 orders with chunkSize=2 & autoDispatchNow=true
  const calls: Array<Record<string, unknown>> = [];
  const cloud = makeMockCloud(
    {
      "admin.commitDouyinCsv": (p) => ({
        createdPackages: (p.orderRows as unknown[]).length,
        mergedOrders: 0,
        cancelledPreMake: (p.refundRows as unknown[]).length,
        autoDispatchedCount: p.autoDispatchNow ? 1 : 0,
      }),
    },
    (_action, payload) => calls.push(payload),
  );
  const orderRows = Array.from({ length: 5 }, (_, i) => ({
    externalOrderId: `ORD_${i + 1}`,
    skuCode: "TZ-SASA-01",
    qty: 1,
    paidFen: 5800,
    province: "浙江省",
    city: "杭州市",
    maskedName: "林*",
    maskedPhone: "138****0001",
  }));
  const refundRows = Array.from({ length: 5 }, (_, i) => ({ externalOrderId: `ORD_${i + 1}`, refundStatus: "refunding" as const }));
  const closedRefundExternalIds = ["CLS_1", "CLS_2", "CLS_3"];

  const summary = await commitDouyinBatchToCloud({
    cloud,
    orderRows,
    refundRows,
    closedRefundExternalIds,
    chunkSize: 2,
    closedChunkSize: 2,
    autoDispatchNow: true,
  });

  assert.equal(summary.createdPackages, 5);
  assert.equal(summary.cancelledPreMake, 10);
  assert.equal(summary.autoDispatchedCount, 1);
  // Expect: 3 refund chunks, then 2 closed chunks, then 3 order chunks (with matching same-batch refunds attached) = 8 calls
  assert.equal(calls.length, 8);
  assert.deepEqual(calls.slice(0, 3).map((c) => (c.refundRows as unknown[]).length), [2, 2, 1]);
  assert.deepEqual(calls.slice(0, 3).map((c) => (c.orderRows as unknown[]).length), [0, 0, 0]);
  assert.deepEqual(calls.slice(3, 5).map((c) => (c.closedRefundExternalIds as unknown[]).length), [2, 1]);
  assert.deepEqual(calls.slice(5, 8).map((c) => (c.orderRows as unknown[]).length), [2, 2, 1]);
  assert.deepEqual(calls.slice(5, 8).map((c) => (c.refundRows as unknown[]).length), [2, 2, 1]);
  // autoDispatchNow must be false on all refund/closed/non-final order chunks, true ONLY on the last order chunk
  assert.deepEqual(calls.map((c) => c.autoDispatchNow), [false, false, false, false, false, false, false, true]);
  assert.deepEqual(calls.map((c) => c.confirmZeroRefundsToday), Array(8).fill(false));
});

test("[P1-12] DoudianOpenApiDriver defaults missing province/city to 待核对, fails closed on missing arrays or missing dispatchFallback, and chunks admin uploads <=250", async () => {
  const makeDriver = (transport: DoudianOpenApiTransport, cloud = makeMockCloud({})) =>
    new DoudianOpenApiDriver({
      config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
      transport,
      cloud,
    });

  // 1) Missing dispatchFallback throws Error
  const noDispatchDriver = makeDriver({ async call<T>() { return {} as T; } });
  await assert.rejects(() => noDispatchDriver.executeDispatchWave(), /dispatchFallback|Fail-Closed/);

  // 2) Missing arrays fail closed in pullOrdersAndAftersales and reconcileParcelsAndBills
  await assert.rejects(
    () => makeDriver({ async call<T>() { return {} as T; } }).pullOrdersAndAftersales(),
    /缺少订单数组/,
  );
  await assert.rejects(
    () => makeDriver({
      async call<T>(m: string) {
        if (m === "order.searchList") return { shop_order_list: [] } as T;
        return {} as T;
      },
    }).pullOrdersAndAftersales(),
    /缺少售后数组/,
  );
  await assert.rejects(
    () => makeDriver({ async call<T>() { return {} as T; } }).reconcileParcelsAndBills(),
    /缺少 rows 数组/,
  );
  await assert.rejects(
    () => makeDriver({
      async call<T>(m: string) {
        if (m === "logistics.trackNoRouteDetail") return { rows: [] } as T;
        return {} as T;
      },
    }).reconcileParcelsAndBills(),
    /缺少 bills 数组/,
  );

  // 3) Missing province/city defaults to "待核对" and >250 orders/logistics/bills are chunked <=250 (bills grouped by trackingNo)
  const committedProvinces: Array<{ province: string; city: string }> = [];
  const orderCommitLens: number[] = [];
  const logChunkLens: number[] = [];
  const billChunkTrackings: string[][] = [];
  const bigCloud = makeMockCloud({
    "admin.commitDouyinCsv": (p) => {
      const ords = (p.orderRows as Array<{ province: string; city: string }>) ?? [];
      orderCommitLens.push(ords.length);
      for (const o of ords) committedProvinces.push({ province: o.province, city: o.city });
      return { createdPackages: ords.length, mergedOrders: 0, cancelledPreMake: 0 };
    },
    "admin.importDouyinLogistics": (p) => {
      const rows = (p.rows as unknown[]) ?? [];
      logChunkLens.push(rows.length);
      return { shippedUpdated: rows.length, signedUpdated: 0 };
    },
    "admin.reconcileDouyinShippingBills": (p) => {
      const bills = (p.bills as Array<{ trackingNo: string }>) ?? [];
      billChunkTrackings.push(bills.map((b) => b.trackingNo));
      return { updatedCount: bills.length, notFoundTrackingNos: [] };
    },
  });

  const manyOrders = Array.from({ length: 300 }, (_, i) => ({
    sku_order_id: `699800000000000${String(i + 1).padStart(4, "0")}`,
    sku_code: "TZ-SASA-01",
    qty: 1,
    pay_amount: 5800,
    ...(i === 0 ? {} : { province: "广东省", city: "深圳市" }),
  }));
  const manyLogRows = Array.from({ length: 300 }, (_, i) => ({
    externalOrderId: `699800000000000${String(i + 1).padStart(4, "0")}`,
    trackingNo: `YT_LOG_${i + 1}`,
    pickedUpAtMs: 1_764_210_000_000,
  }));
  // 260 bills: TRK_SHARED has 1 item at index 0 and 1 item at index 259, padded with 258 unique trackingNos -> must stay together in chunk 0 or chunk 1 without splitting TRK_SHARED!
  const manyBills = [
    { trackingNo: "TRK_SHARED", totalCostFen: 500, billKey: "b_shared_1" },
    ...Array.from({ length: 258 }, (_, i) => ({ trackingNo: `TRK_U_${i}`, totalCostFen: 300, billKey: `b_u_${i}` })),
    { trackingNo: "TRK_SHARED", totalCostFen: -120, billKey: "b_shared_2" },
  ];

  const bigDriver = makeDriver({
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method === "order.searchList") {
        const pg = Number(params.page ?? 0);
        return { total: manyOrders.length, shop_order_list: pg === 0 ? manyOrders.slice(0, 100) : pg === 1 ? manyOrders.slice(100, 200) : manyOrders.slice(200) } as T;
      }
      if (method === "afterSale.List") return { total: 0, items: [] } as T;
      if (method === "logistics.trackNoRouteDetail") {
        const pg = Number(params.page_no ?? 1);
        return { total: manyLogRows.length, rows: pg === 1 ? manyLogRows.slice(0, 100) : pg === 2 ? manyLogRows.slice(100, 200) : manyLogRows.slice(200) } as T;
      }
      if (method === "order.getSettleBillDetailV3") {
        const pg = Number(params.page_no ?? 1);
        return { total: manyBills.length, bills: pg === 1 ? manyBills.slice(0, 100) : pg === 2 ? manyBills.slice(100, 200) : manyBills.slice(200) } as T;
      }
      return {} as T;
    },
  }, bigCloud);

  const pullRes = await bigDriver.pullOrdersAndAftersales();
  assert.equal(pullRes.ordersCount, 300);
  assert.deepEqual(committedProvinces[0], { province: "待核对", city: "待核对" });
  assert.deepEqual(committedProvinces[1], { province: "广东省", city: "深圳市" });
  assert.deepEqual(orderCommitLens, [250, 50]);

  const recRes = await bigDriver.reconcileParcelsAndBills();
  assert.equal(recRes.newlyPickedUp, 300);
  assert.equal(recRes.billsReconciled, 260);
  assert.deepEqual(logChunkLens, [250, 50]);
  assert.equal(billChunkTrackings.length, 2);
  assert.ok(billChunkTrackings.every((chunk) => chunk.length <= 250));
  const chunksWithShared = billChunkTrackings.filter((chunk) => chunk.includes("TRK_SHARED"));
  assert.equal(chunksWithShared.length, 1, "TRK_SHARED bills must not be split across chunks");
  assert.equal(chunksWithShared[0]!.filter((t) => t === "TRK_SHARED").length, 2);
});

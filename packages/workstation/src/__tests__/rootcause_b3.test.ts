import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyWorkstationFault } from "@wxtz/shared";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { DOUDIAN_DIRECT_REQUEST_JS } from "../ego/inPageSnippets.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { mergeDoudianOrderResponses, parseDoudianOrderSearchListJson } from "../jsonParsers.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import { withTestBrowserLock } from "./_helpers.ts";

function makeMockWindow(mockFetch: unknown, href = "https://fxg.jinritemai.com/ffa/morder/order/list") {
  return {
    location: { href },
    fetch: mockFetch,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}

function makeMockDocument() {
  return {
    body: { innerText: "" },
    title: "抖店商家后台",
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function toExactArrayBuffer(text: string): ArrayBuffer {
  return Uint8Array.from(Buffer.from(text, "utf8")).buffer;
}

function makeFakeEgoScriptRunner(dir: string, runnerJs: string): string {
  const binPath = path.join(dir, "fake-ego.mjs");
  const script = `#!${process.execPath}
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
let code = "";
for await (const chunk of process.stdin) code += chunk.toString("utf8");
const runWithPage = async (page) => {
  const task = { pages: async () => [page], tabs: async () => [{ page }], adopt: async () => page, page: () => page, finish: async () => {} };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const runner = new AsyncFunction("listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", "require", code);
  await runner(async () => [], async () => task, async () => task, async () => task, require);
};
${runnerJs}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

test("L6-02: passive CDP capture records headers, runs classifyDoudianApiRisk, and assertBizOk preserves biz_code_<code>", async () => {
  const makeCap = (url: string, json: unknown, headers?: Record<string, string>) => ({
    ok: true,
    pageUrl: url,
    finalUrl: url,
    authRedirected: false,
    captchaDetected: false,
    responses: [{ url, status: 200, ...(headers ? { headers } : {}), body: json }],
    pagesCaptured: 1,
    captureMethod: "passive_cdp" as const,
  });

  // 1) login_code: 1 with empty list fails closed as DOUDIAN_AUTH_EXPIRED (never silent 0 orders)
  const authDriver = new DoudianEgoCdpDriver({
    transport: {
      capturePassiveJson: async (req: { pageUrl: string }) =>
        req.pageUrl.includes("aftersale")
          ? makeCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { items: [], total: 0 } })
          : makeCap("https://fxg.jinritemai.com/api/order/searchlist", { code: 0, login_code: 1, data: { list: [], total: 0 } }),
    } as never,
  });
  await assert.rejects(
    () => authDriver.pullOrdersAndAftersales(),
    (err: unknown) => classifyWorkstationFault(err).code === "DOUDIAN_AUTH_EXPIRED",
  );

  // 2) verify_data with empty list fails closed as DOUDIAN_RISK_CHALLENGE
  const captchaDriver = new DoudianEgoCdpDriver({
    transport: {
      capturePassiveJson: async (req: { pageUrl: string }) =>
        req.pageUrl.includes("aftersale")
          ? makeCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { verify_data: { subtype: "slide" }, items: [], total: 0 } })
          : makeCap("https://fxg.jinritemai.com/api/order/searchlist", { code: 0, data: { list: [], total: 0 } }),
    } as never,
  });
  await assert.rejects(
    () => captchaDriver.pullOrdersAndAftersales(),
    (err: unknown) => classifyWorkstationFault(err).code === "DOUDIAN_RISK_CHALLENGE",
  );

  // 3) bdturing-verify header on HTTP 200 empty response fails closed as DOUDIAN_RISK_CHALLENGE
  const headerDriver = new DoudianEgoCdpDriver({
    transport: {
      capturePassiveJson: async () =>
        makeCap(
          "https://fxg.jinritemai.com/api/order/searchlist",
          { code: 0, data: { list: [], total: 0 } },
          { "bdturing-verify": JSON.stringify({ subtype: "slide" }) },
        ),
    } as never,
  });
  await assert.rejects(
    () => headerDriver.pullOrdersAndAftersales(),
    (err: unknown) => classifyWorkstationFault(err).code === "DOUDIAN_RISK_CHALLENGE",
  );

  // 4) Non-zero risk/auth biz codes keep biz_code_<code> and never collapse to TRANSIENT_OR_UNKNOWN
  const cases: Array<{ payload: Record<string, unknown>; expectedFault: string; expectedTag: string }> = [
    { payload: { code: 400012, msg: "风控校验拦截" }, expectedFault: "DOUDIAN_RISK_CHALLENGE", expectedTag: "biz_code_400012" },
    { payload: { code: 400013, msg: "操作频繁" }, expectedFault: "DOUDIAN_RATE_LIMITED", expectedTag: "biz_code_400013" },
    { payload: { err_no: 10005 }, expectedFault: "DOUDIAN_AUTH_EXPIRED", expectedTag: "biz_code_10005" },
    { payload: { code: 98765, msg: "上游临时异常" }, expectedFault: "TRANSIENT_OR_UNKNOWN", expectedTag: "biz_code_98765" },
  ];
  for (const c of cases) {
    const errDriver = new DoudianEgoCdpDriver({
      transport: {
        capturePassiveJson: async (req: { pageUrl: string }) =>
          req.pageUrl.includes("aftersale")
            ? makeCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { items: [], total: 0 } })
            : makeCap("https://fxg.jinritemai.com/api/order/searchlist", c.payload),
      } as never,
    });
    let thrown: unknown;
    try {
      await errDriver.pullOrdersAndAftersales();
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown instanceof Error, `Expected throw for ${JSON.stringify(c.payload)}`);
    assert.equal(classifyWorkstationFault(thrown).code, c.expectedFault, `Unexpected fault for ${thrown.message}`);
    assert.ok(thrown.message.includes(c.expectedTag), `Expected ${c.expectedTag} in: ${thrown.message}`);
  }

  // 5) capturePassiveJson itself records headers & sets captchaDetected on header-only risk
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-b3-l602-"));
  try {
    const egoBin = makeFakeEgoScriptRunner(
      tmpDir,
      `
let evBatch = 0;
const page = {
  url: async () => "https://fxg.jinritemai.com/ffa/morder/order/list",
  goto: async () => {},
  cdp: async (method) => {
    if (method === "Network.getResponseBody") return { body: JSON.stringify({ code: 0, data: { list: [], total: 0 } }), base64Encoded: false };
    return {};
  },
  events: async () => {
    evBatch++;
    if (evBatch === 2) {
      return [
        { method: "Network.responseReceived", params: { requestId: "r1", response: { url: "https://fxg.jinritemai.com/api/order/searchlist?page=0", status: 200, headers: { "bdturing-verify": '{"subtype":"slide"}' } } } },
        { method: "Network.loadingFinished", params: { requestId: "r1" } },
      ];
    }
    return [];
  },
  evaluate: async (fn) => {
    const s = String(fn);
    if (s.includes("checkPageRiskDom")) return { finalUrl: "https://fxg.jinritemai.com/ffa/morder/order/list", authRedirected: false, captchaDetected: false };
    return "https://fxg.jinritemai.com/ffa/morder/order/list";
  },
};
await runWithPage(page);
`,
    );
    const transport = createEgoCliTransport({ egoBinPath: egoBin, persistentSession: false });
    const cap = await transport.capturePassiveJson({
      pageUrl: "https://fxg.jinritemai.com/ffa/morder/order/list",
      urlPatterns: ["/api/order/searchlist"],
      waitMs: 800,
    });
    assert.equal(cap.captchaDetected, true, "capturePassiveJson must set captchaDetected from bdturing-verify header");
    assert.ok(
      (cap.responses[0] as { headers?: Record<string, string> } | undefined)?.headers?.["bdturing-verify"],
      "capturePassiveJson must preserve response headers",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L6-03: exportCenterDriver safeFetchBinary settles after arrayBuffer, rejects 0 bytes, sniffs risk regardless of Content-Type, and triggerExportReport fails closed without fileBase64", async () => {
  const snippet = buildExportTriggerScriptSnippet({
    reportKind: "orders",
    startSec: 1700000000,
    endSec: 1700086400,
    saveDir: "/tmp/test",
    resumeTaskId: "task_123",
    maxPollTries: 1,
    pollDelayMs: 0,
  });

  async function runSnippetWithFetch(
    mockFetch: (url: string, init?: unknown) => Promise<unknown>,
    winOverride?: Record<string, unknown>,
  ) {
    const win = winOverride ?? makeMockWindow(mockFetch);
    if (winOverride) win.fetch = mockFetch;
    const fn = new Function(
      "fetch",
      "window",
      "document",
      "location",
      "localStorage",
      "AbortController",
      "TextDecoder",
      "btoa",
      "Uint8Array",
      `return ${snippet};`,
    );
    return await fn(
      mockFetch,
      win,
      makeMockDocument(),
      { href: "https://fxg.jinritemai.com/ffa/morder/order/list", pathname: "/ffa/morder/order/list" },
      { getItem: () => null },
      AbortController,
      TextDecoder,
      (s: string) => Buffer.from(s, "binary").toString("base64"),
      Uint8Array,
    );
  }

  const baseStatusStub = (url: string) => {
    if (url.includes("/order/torder/queryDownloadStatus")) {
      return {
        status: 200,
        redirected: false,
        url,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ code: 0, data: [{ task_id: "task_123", status: 2 }] }),
      };
    }
    if (url.includes("/exportHistory/downloadfile") && !url.includes("file_name=")) {
      return {
        status: 200,
        redirected: false,
        url,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () => JSON.stringify({ code: 0, data: { file_name: "orders.csv" } }),
      };
    }
    return null;
  };

  // 1) text/plain captcha HTML is sniffed and rejected as needs_human_verify
  const resTextPlainHtml = await runSnippetWithFetch(async (url: string) => {
    const stub = baseStatusStub(url);
    if (stub) return stub;
    const html = "  <!doctype html><html><body>请完成安全验证 bdturing_verify</body></html>";
    return {
      status: 200,
      redirected: false,
      url,
      headers: new Headers({ "content-type": "text/plain; charset=utf-8" }),
      arrayBuffer: async () => toExactArrayBuffer(html),
    };
  });
  assert.equal(resTextPlainHtml.ok, false);
  assert.equal(resTextPlainHtml.status, "needs_human_verify");

  // 2) application/octet-stream JSON 400012 risk payload is sniffed and rejected as needs_human_verify
  const resOctetJsonRisk = await runSnippetWithFetch(async (url: string) => {
    const stub = baseStatusStub(url);
    if (stub) return stub;
    const json = JSON.stringify({ code: 400012, msg: "风控拦截" });
    return {
      status: 200,
      redirected: false,
      url,
      headers: new Headers({ "content-type": "application/octet-stream" }),
      arrayBuffer: async () => toExactArrayBuffer(json),
    };
  });
  assert.equal(resOctetJsonRisk.ok, false);
  assert.equal(resOctetJsonRisk.status, "needs_human_verify");

  // 3) 0-byte 200 response fails closed as status: "failed"
  const resZeroBytes = await runSnippetWithFetch(async (url: string) => {
    const stub = baseStatusStub(url);
    if (stub) return stub;
    return {
      status: 200,
      redirected: false,
      url,
      headers: new Headers({ "content-type": "application/octet-stream" }),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  });
  assert.equal(resZeroBytes.ok, false);
  assert.equal(resZeroBytes.status, "failed");

  // 4) Verify sentinel remains active while resp.arrayBuffer() is pending (catches mid-body captcha)
  const sharedWin = Object.assign(makeMockWindow(null), { __vc_is_render__: false }) as Record<string, unknown>;
  const resMidBodyCaptcha = await runSnippetWithFetch(async (url: string) => {
    const stub = baseStatusStub(url);
    if (stub) return stub;
    return {
      status: 200,
      redirected: false,
      url,
      headers: new Headers({ "content-type": "application/octet-stream" }),
      arrayBuffer: async () => {
        await new Promise((r) => setTimeout(r, 40));
        sharedWin.__vc_is_render__ = true;
        await new Promise((r) => setTimeout(r, 250));
        return toExactArrayBuffer("col1,col2\n1,2\n");
      },
    };
  }, sharedWin);
  assert.equal(resMidBodyCaptcha.ok, false);
  assert.equal(resMidBodyCaptcha.status, "needs_human_verify");

  // 5) triggerExportReport fails closed when downloaded result omits fileBase64
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-b3-l603-"));
  try {
    const egoBin = makeFakeEgoScriptRunner(
      tmpDir,
      `
const page = {
  url: async () => "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up",
  goto: async () => {},
  evaluate: async (fn) => {
    const s = String(fn);
    if (s.includes("REPORT_KIND")) return { ok: true, reportKind: "orders", status: "downloaded", fileName: "orders.csv", fileBase64: "" };
    if (s.includes("abortedByCaptcha")) return { abortedByCaptcha: false };
    return "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up";
  },
};
await runWithPage(page);
`,
    );
    const transport = createEgoCliTransport({ egoBinPath: egoBin, persistentSession: false });
    const trigRes = await withTestBrowserLock((lockToken) => transport.triggerExportReport!({
      reportKind: "orders",
      startSec: 1700000000,
      endSec: 1700086400,
      saveDir: tmpDir,
      lockToken,
    }));
    assert.equal(trigRes.ok, false);
    assert.equal(trigRes.status, "failed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L6-05: parseDoudianOrderSearchListJson & hot-folder ingest enforce pending-only allowlist and alert on 100% non-pending export", async () => {
  const driftedSearchList = {
    data: {
      list: [
        {
          order_id: "6912345678900001",
          order_status: 1,
          order_status_info: { order_status_text: "待支付" },
          create_time: 1700000000,
          product_item: [{ code: "TZ-001", combo_num: 1, product_name: "测试手绳" }],
          receiver_info: { post_receiver: "李四", post_tel: "13900139000", post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } } },
        },
        {
          order_id: "6912345678900002",
          order_status: 3,
          order_status_info: { order_status_text: "已发货" },
          create_time: 1700000000,
          product_item: [{ code: "TZ-001", combo_num: 1, product_name: "测试手绳" }],
          receiver_info: { post_receiver: "王五", post_tel: "13700137000", post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } } },
        },
      ],
    },
  };
  const parsed = parseDoudianOrderSearchListJson(driftedSearchList);
  assert.equal(parsed.rows.length, 0);
  const merged = mergeDoudianOrderResponses([{ body: driftedSearchList }]) as unknown as {
    rows: unknown[];
    allNonPendingExport?: boolean;
    warnings?: string[];
  };
  assert.equal(merged.rows.length, 0);
  assert.equal(merged.allNonPendingExport, true);
  assert.ok((merged.warnings ?? []).some((w) => /全部\s*2\s*条均为非待发货状态/.test(w)));

  // Pending order_status === 2 with 备货中 IS accepted while non-pending is skipped
  const mixed = parseDoudianOrderSearchListJson({
    data: {
      list: [
        ...driftedSearchList.data.list,
        {
          order_id: "6912345678900003",
          order_status: 2,
          order_status_info: { order_status_text: "备货中" },
          create_time: 1700000000,
          product_item: [{ code: "TZ-001", combo_num: 1, product_name: "测试手绳" }],
          receiver_info: { post_receiver: "张三", post_tel: "13800138000", post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } } },
        },
      ],
    },
  });
  assert.deepEqual(
    mixed.rows.map((r) => r.externalOrderId),
    ["6912345678900003"],
  );

  // 100% non-pending CSV in hot folder fails closed into errors + critical exception + alert
  const hotDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-b3-l605-hot-"));
  const alerts: unknown[] = [];
  try {
    fs.writeFileSync(
      path.join(hotDir, "orders_non_pending.csv"),
      [
        "主订单编号,商家编码,选购商品,商品数量,订单应付金额,收件人,收件人手机号,省,市,订单状态",
        "6912345678900011,TZ-001,测试手绳,1,39.00,李四,13900139000,浙江省,杭州市,待支付",
        "6912345678900012,TZ-001,测试手绳,1,39.00,王五,13700137000,浙江省,杭州市,已发货",
      ].join("\n"),
      "utf8",
    );
    const engine = new WorkstationAutopilotEngine({
      deferAutostart: true,
      defaultHotFolderDir: hotDir,
      adapter: { driverKind: "ego_cdp", setActiveDriver: () => {} } as never,
      egoDriver: { setShouldAbort: () => {} } as never,
      cloud: { invoke: async () => ({}) } as never,
      alertNotifier: {
        send: async (p: unknown) => {
          alerts.push(p);
          return { sent: true };
        },
        clearCooldown: () => {},
      } as never,
      initialConfig: { cloudAdminToken: "tok", alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
    });
    const scanRes = await engine.scanCsvHotFolder();
    assert.ok(scanRes.errors.some((e) => /全部\s*2\s*行均为非待发货状态/.test(e)));
    assert.ok(engine.getSnapshot().exceptions.some((e) => e.severity === "critical"));
    assert.ok(alerts.length >= 1, "expected critical alert on 100% non-pending CSV export");
    engine.dispose();
  } finally {
    fs.rmSync(hotDir, { recursive: true, force: true });
  }
});

test("L6-06: executeStockDrawerUpdate matches write endpoints only, requires every status field === 0, preserves biz_code_<code>, and stops stockDrawerWriter on risk", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-b3-l606-"));
  try {
    const locators = loadEffectiveLocators();
    const egoBin = makeFakeEgoScriptRunner(
      tmpDir,
      `
let evBatch = 0;
const page = {
  url: async () => "https://fxg.jinritemai.com/ffa/g/list",
  goto: async () => {},
  waitForSelector: async () => {},
  snapshot: async () => "",
  cdp: async (method, params) => {
    if (method === "Network.getResponseBody") {
      if (params.requestId === "read_1") return { body: JSON.stringify({ code: 0, st: 0 }), base64Encoded: false };
      if (params.requestId === "write_1") return { body: JSON.stringify({ st: 0, code: 400012, msg: "风控校验拦截" }), base64Encoded: false };
    }
    return {};
  },
  events: async () => {
    evBatch++;
    if (evBatch === 3) {
      return [
        { method: "Network.responseReceived", params: { requestId: "read_1", response: { url: "https://fxg.jinritemai.com/stock/querySku?sku=SKU-1", status: 200, headers: {} } } },
        { method: "Network.responseReceived", params: { requestId: "write_1", response: { url: "https://fxg.jinritemai.com/product/tproduct/editStock", status: 200, headers: {} } } },
      ];
    }
    return [];
  },
  evaluate: async (fn) => {
    const s = String(fn);
    if (s.includes("triggerMissing")) return { found: true, clicked: true };
    if (s.includes("isMultiSkuDrawer")) return { ok: true, previousStock: 2, isMultiSkuDrawer: false };
    if (s.includes("drawerStillOpen")) return { drawerStillOpen: false, domStock: 2 };
    if (s.includes("return checkPageRiskDom()")) return { finalUrl: "https://fxg.jinritemai.com/ffa/g/list", authRedirected: false, captchaDetected: false };
    return null;
  },
};
await runWithPage(page);
`,
    );
    const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: "http://127.0.0.1:19999", persistentSession: false });
    const attempted: string[] = [];
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) =>
          runStockDrawerSyncWriter(
            [
              { skuCode: "SKU-1", targetStock: 10, productId: "P1", currentShelfStock: 2 },
              { skuCode: "SKU-2", targetStock: 20, productId: "P2", currentShelfStock: 2 },
              { skuCode: "SKU-3", targetStock: 30, productId: "P3", currentShelfStock: 2 },
            ],
            {
              transport: {
                executeStockDrawerUpdate: async (req: Parameters<typeof transport.executeStockDrawerUpdate>[0]) => {
                  attempted.push(req.skuCode);
                  const r = await transport.executeStockDrawerUpdate(req);
                  assert.equal(r.ok, false);
                  assert.match(r.error ?? "", /biz_code_400012/);
                  assert.match(r.error ?? "", /CAPTCHA_REQUIRED/);
                  return r;
                },
              } as never,
              locators,
              currentProducts: [],
              interSkuDelayMs: 0,
              lockToken,
            },
          ),
        ),
      /CAPTCHA_REQUIRED/,
    );
    assert.deepEqual(attempted, ["SKU-1"], "stockDrawerWriter must abort immediately on SKU-1 risk instead of hammering SKU-2/SKU-3");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L6-10: riskGuard safeFetchJson catches redirects to account.jinritemai and verifycenter", async () => {
  const snippet = buildInPageRiskFetchSnippet();
  const runFetch = async (redirectUrl: string) => {
    const fn = new Function(
      "fetch",
      "window",
      "document",
      "location",
      "AbortController",
      `${snippet}\nreturn safeFetchJson("https://fxg.jinritemai.com/api/order/searchlist");`,
    );
    const mockFetch = async () => ({
      status: 200,
      redirected: true,
      url: redirectUrl,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () => JSON.stringify({ code: 0, data: { list: [] } }),
    });
    return await fn(
      mockFetch,
      makeMockWindow(mockFetch),
      makeMockDocument(),
      { href: "https://fxg.jinritemai.com/ffa/morder/order/list", pathname: "/ffa/morder/order/list" },
      AbortController,
    );
  };

  const accRes = await runFetch("https://account.jinritemai.com/oauth/authorize?next=fxg");
  assert.equal(accRes.ok, false);
  assert.equal(accRes.authRedirected, true);

  const vcRes = await runFetch("https://verifycenter.jinritemai.com/challenge?aid=4272");
  assert.equal(vcRes.ok, false);
  assert.equal(vcRes.captchaDetected || vcRes.authRedirected, true);
});

test("L6-11: executeHotFolderScanWithLock alerts and pushes critical exception on CSV parse errors", async () => {
  const hotDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-b3-l611-"));
  const alertsSent: unknown[] = [];
  try {
    fs.writeFileSync(path.join(hotDir, "orders_drifted.csv"), "新订单号,新规格码,件数\n10001,TZ-001,1\n", "utf8");
    const engine = new WorkstationAutopilotEngine({
      deferAutostart: true,
      defaultHotFolderDir: hotDir,
      adapter: { driverKind: "ego_cdp", setActiveDriver: () => {} } as never,
      egoDriver: { setShouldAbort: () => {} } as never,
      cloud: { invoke: async () => ({}) } as never,
      alertNotifier: {
        send: async (p: unknown) => {
          alertsSent.push(p);
          return { sent: true };
        },
        clearCooldown: () => {},
      } as never,
      initialConfig: { cloudAdminToken: "tok", alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test" },
    });
    const scanRes = await engine.scanCsvHotFolder();
    assert.ok(scanRes.errors.length > 0);
    assert.ok(engine.getSnapshot().exceptions.some((e) => e.kind === "system_error" && e.severity === "critical"));
    assert.ok(alertsSent.length >= 1, "expected critical alert on hot-folder scan error");
    engine.dispose();
  } finally {
    fs.rmSync(hotDir, { recursive: true, force: true });
  }
});

test("L1-11 & L3-07: pollFrontierPush clears stale frontierStatus and counts browser disconnects; runAutoReshipIfEligible and tickDailySchedule alert on failures", async () => {
  const sentAlerts: Array<{ kind: string; severity?: string }> = [];
  const notifier = new WorkstationAlertNotifier({
    fetchImpl: (async (_url, init) => {
      sentAlerts.push({ kind: "webhook", severity: String(init?.body ?? "") });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch,
  });
  let failDrain = false;
  let recoverCalls = 0;
  const fakeTransport = {
    async capturePassiveJson() { throw new Error("unused"); },
    async executeCloneListing() { throw new Error("unused"); },
    async executeStockDrawerUpdate() { throw new Error("unused"); },
    async executeOnlinePostGroup() { throw new Error("unused"); },
    async executeAddressModalPrefill() { throw new Error("unused"); },
    async drainFrontierEvents() {
      if (failDrain) throw new Error("CDP disconnected: Target closed");
      return { installed: true, wsReadyState: 1, events: [] };
    },
    async recoverBrowserNetwork() {
      recoverCalls++;
      return { recovered: true, stage: "app_restart" as const, detail: "restarted" };
    },
  };
  const egoDriver = new DoudianEgoCdpDriver({ transport: fakeTransport });
  (egoDriver as unknown as { executeAutoReshipTasks: () => Promise<unknown> }).executeAutoReshipTasks = async () => {
    throw new Error("Simulated auto-reship internal error");
  };
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
  const daytime1400 = Date.parse("2026-12-14T14:00:00+08:00");
  let nowMs = daytime1400;
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud: {
      invoke: async (action: string) => {
        if (action === "admin.overview") return { envStage: "prod" };
        if (action === "admin.getSettingsSnapshot") throw new Error("Cloud HTTP 503");
        if (action === "admin.listDoudianDispatchQueue") throw new Error("Queue HTTP 503");
        return {};
      },
    } as never,
    alertNotifier: notifier,
    nowFn: () => nowMs,
    deferAutostart: true,
    initialDailySchedule: { lastReconcileDateKey: "2026-12-14" },
    initialCloudSettings: { doudian: { driver: "ego_cdp", shipPolicy: "single" } },
    initialConfig: {
      autopilotEnabled: true,
      autopilotMode: "full_auto",
      enableFrontierPush: true,
      cloudEndpointUrl: "https://cloud1.example.com/wxtz-api",
      cloudAdminToken: "tok_valid",
      alertWebhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-key",
      alertWebhookEnabled: true,
    },
  });

  await engine.pollFrontierPush();
  assert.equal(engine.getSnapshot().frontierStatus?.installed, true);

  failDrain = true;
  for (let i = 0; i < 3; i++) {
    const res = await engine.pollFrontierPush();
    assert.equal(res.installed, false);
    assert.equal(res.wsReadyState, null);
  }
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(engine.getSnapshot().frontierStatus?.installed, false);
  assert.equal(engine.getSnapshot().frontierStatus?.wsReadyState, null);
  assert.ok(recoverCalls >= 1, "pollFrontierPush must route disconnects to recordBrowserFailure / recoverBrowserNetwork");
  assert.ok(sentAlerts.length >= 1, "3 consecutive Frontier disconnects must alert");

  const alertsBeforeReship = sentAlerts.length;
  await (engine as unknown as { runAutoReshipIfEligible: (m?: string) => Promise<unknown> }).runAutoReshipIfEligible("full_auto");
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(sentAlerts.length > alertsBeforeReship, "runAutoReshipIfEligible exception must alert");

  // tickDailySchedule: syncCloudSettings & listDoudianDispatchQueue failures alert AND cached shipPolicy="single" is preserved (not defaulted to "manual")
  const alertsBeforeTick = sentAlerts.length;
  nowMs = Date.parse("2026-12-14T14:10:00+08:00");
  await engine.tickDailySchedule(nowMs);
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(sentAlerts.length > alertsBeforeTick, "tickDailySchedule cloud fetch failures must alert");
  assert.ok(engine.getSnapshot().exceptions.some((e) => e.title.includes("拉取云端配置失败")));
  assert.ok(engine.getSnapshot().exceptions.some((e) => e.title.includes("拉取待发队列失败")));
  engine.dispose();
});

test("L3-10: runSafeStockCruise falls back to cached cloudSettings on transient syncCloudSettings failure and fails closed without cache", async () => {
  let syncedTargets: Array<{ skuCode: string; targetStock: number }> = [];
  const fakeDriver = { setShouldAbort() {} } as never;
  const fakeAdapter = {
    driverKind: "ego_cdp" as const,
    async syncProductSafeStocks(targets: Array<{ skuCode: string; targetStock: number }>) {
      syncedTargets = targets;
      return { driver: "ego_cdp", updated: targets.length, skippedAligned: 0, readbackMismatches: [] };
    },
  } as never;
  const fakeCloud = {
    async invoke<T = unknown>(action: string): Promise<T> {
      if (action === "admin.getSettingsSnapshot") throw new Error("Transient 503");
      if (action === "admin.liveSafeStockPlan") return { "SKU-1": { readyStock: 0, craftCapacity: 10, totalSafeQty: 10 } } as T;
      if (action === "admin.overview") return { currentMonthSalesFen: 9_600_000, envStage: "prod" } as T;
      if (action === "admin.listCatalogStudioAssets") return { styles: [{ _id: "SKU-1", doudianProductId: "p1", autoSyncDoudianStock: true }], products: [{ skuCode: "SKU-1", priceFen: 5800 }] } as T;
      return {} as T;
    },
  };

  // With cached ltd settings -> preserves ltd exemption (targetStock stays 10, NOT zeroed by sole-prop brake)
  const cachedEngine = new WorkstationAutopilotEngine({
    adapter: fakeAdapter,
    egoDriver: fakeDriver,
    cloud: fakeCloud,
    deferAutostart: true,
    initialCloudSettings: { entity: { legalEntityId: "ltd" } },
    initialConfig: { autopilotEnabled: true, cloudEndpointUrl: "https://cloud1.example.com/wxtz-api", cloudAdminToken: "tok" },
  });
  await cachedEngine.runSafeStockCruise();
  assert.equal(syncedTargets[0]?.targetStock, 10, "cached ltd entity must not trigger sole-prop 95k tax brake");
  cachedEngine.dispose();

  // Without cached settings -> fails closed instead of running with null settings
  const coldEngine = new WorkstationAutopilotEngine({
    adapter: fakeAdapter,
    egoDriver: fakeDriver,
    cloud: fakeCloud,
    deferAutostart: true,
    initialConfig: { autopilotEnabled: true, cloudEndpointUrl: "https://cloud1.example.com/wxtz-api", cloudAdminToken: "tok" },
  });
  await assert.rejects(() => coldEngine.runSafeStockCruise(), /Fail-Closed|无本地缓存/);
  coldEngine.dispose();
});

test("L5-01: runAutoReshipIfEligible runs only within CST pickup hours (08:30-17:30)", async () => {
  let reshipCalls = 0;
  let nowMs = Date.parse("2026-12-14T21:30:00+08:00");
  const fakeDriver = {
    setShouldAbort() {},
    async executeAutoReshipTasks() {
      reshipCalls++;
      return { attempted: 0, reshipped: 0, alreadyPickedUp: 0, failed: 0, details: [] };
    },
  } as never;
  const engine = new WorkstationAutopilotEngine({
    adapter: { driverKind: "ego_cdp" } as never,
    egoDriver: fakeDriver,
    cloud: { invoke: async () => ({ envStage: "prod" }) } as never,
    nowFn: () => nowMs,
    deferAutostart: true,
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", channelDriver: "ego_cdp", cloudEndpointUrl: "https://cloud1.example.com/wxtz-api", cloudAdminToken: "tok" },
  });

  // 21:30 CST & 07:30 CST -> skipped
  await (engine as unknown as { runAutoReshipIfEligible: () => Promise<unknown> }).runAutoReshipIfEligible();
  nowMs = Date.parse("2026-12-15T07:30:00+08:00");
  await (engine as unknown as { runAutoReshipIfEligible: () => Promise<unknown> }).runAutoReshipIfEligible();
  assert.equal(reshipCalls, 0);

  // 14:00 CST -> allowed
  nowMs = Date.parse("2026-12-15T14:00:00+08:00");
  await (engine as unknown as { runAutoReshipIfEligible: () => Promise<unknown> }).runAutoReshipIfEligible();
  assert.equal(reshipCalls, 1);
  engine.dispose();
});

test("L5-02: tickDailySchedule urgent relay dispatches eligible urgent packages after 17:50 CST and before 08:30 CST", async () => {
  const sealAt1810 = Date.parse("2026-12-14T18:10:00+08:00");
  const deadline2200 = Date.parse("2026-12-14T22:00:00+08:00");
  let nowMs = sealAt1810;
  let dispatchCalls = 0;
  const egoDriver: Record<string, unknown> = {
    driverKind: "ego_cdp",
    setShouldAbort: () => {},
    hasPendingDispatchCheckpoint: () => false,
    executeDispatchWave: async () => {
      dispatchCalls++;
      return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
    },
  };
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: egoDriver as never });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: egoDriver as never,
    cloud: {
      invoke: async (action: string) => {
        if (action === "admin.getSettingsSnapshot") return { doudian: { driver: "ego_cdp", shipPolicy: "single" } };
        if (action === "admin.listDoudianDispatchQueue") {
          return {
            groups: [
              {
                weaverId: "usr_w1",
                weaverNo: "ZJ26101",
                doudianAddressAlias: "D1-ZJ26101-张阿姨",
                doudianAddrSyncState: "synced",
                packageCount: 1,
                unscheduledPackageCount: 1,
                commaOrderIds: "6900000000000000002",
                unscheduledCommaOrderIds: "6900000000000000002",
                preferJdUrgentRelay: true,
                earliestDeadlineAt: deadline2200,
                riskLevel: "deadline_urgent",
                packages: [
                  {
                    packageId: "pkg_urg",
                    externalOrderIds: ["6900000000000000002"],
                    dispatchEligibleAt: sealAt1810,
                    promisedShipDeadlineAt: deadline2200,
                    preferJdUrgentRelay: true,
                  },
                ],
              },
            ],
          };
        }
        return {};
      },
    } as never,
    nowFn: () => nowMs,
    deferAutostart: true,
    initialDailySchedule: { lastDispatchDateKey: "2026-12-14", lastReconcileDateKey: "2026-12-14" },
    initialCloudSettings: { doudian: { driver: "ego_cdp", shipPolicy: "single" } },
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", doudianShopId: "D1", cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "tok" },
  });

  const res1810 = await engine.tickDailySchedule(sealAt1810);
  assert.equal(res1810.triggered, "dispatch");
  assert.equal(dispatchCalls, 1);

  nowMs = Date.parse("2026-12-15T07:30:00+08:00");
  const res0730 = await engine.tickDailySchedule(nowMs);
  assert.equal(res0730.triggered, "dispatch");
  assert.equal(dispatchCalls, 2);
  engine.dispose();
});

test("L5-04: reconcileParcelsAndBills before reconcileTimeCst does not mark the day done so scheduled 09:30 CST still runs", async () => {
  const t0800 = Date.parse("2026-12-14T08:00:00+08:00");
  const t0935 = Date.parse("2026-12-14T09:35:00+08:00");
  let nowMs = t0800;
  let reconcileCalls = 0;
  const egoDriver: Record<string, unknown> = {
    driverKind: "ego_cdp",
    setShouldAbort: () => {},
    hasPendingDispatchCheckpoint: () => false,
    reconcileParcelsAndBills: async () => {
      reconcileCalls++;
      return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
    },
  };
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: egoDriver as never });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: egoDriver as never,
    cloud: { invoke: async (a: string) => (a === "admin.getSettingsSnapshot" ? { doudian: { driver: "ego_cdp", shipPolicy: "single" } } : {}) } as never,
    nowFn: () => nowMs,
    deferAutostart: true,
    initialCloudSettings: { doudian: { driver: "ego_cdp", shipPolicy: "single" } },
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", reconcileTimeCst: "09:30", autoReconcileDaily: true, cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "tok" },
  });

  await engine.reconcileParcelsAndBills();
  assert.equal(reconcileCalls, 1);

  nowMs = t0935;
  const tick1 = await engine.tickDailySchedule(t0935);
  assert.equal(tick1.triggered, "reconcile");
  assert.equal(reconcileCalls, 2);

  // Subsequent tick at 09:40 CST sees day marked done
  nowMs = Date.parse("2026-12-14T09:40:00+08:00");
  const tick2 = await engine.tickDailySchedule(nowMs);
  assert.equal(tick2.triggered, "none");
  assert.equal(reconcileCalls, 2);
  engine.dispose();
});

test("L5-06: aftersaleList, shippingBill, afPeek, and triggerExportReport include +300s clock-skew headroom", async () => {
  // 1) aftersaleList & shippingBill in DOUDIAN_DIRECT_REQUEST_JS
  const buildDirect = new Function(`${DOUDIAN_DIRECT_REQUEST_JS}\nreturn buildDoudianDirectReq;`)() as (
    kind: string,
    idx: number,
    o: Record<string, unknown>,
  ) => { url: string; init: { body?: string } };
  const nowSec = 1764500000;
  const afReq = buildDirect("aftersaleList", 0, { nowSec, applyStartSec: nowSec - 14 * 86400 });
  const afBody = JSON.parse(String(afReq.init.body)) as { apply_time_start: number; apply_time_end: number };
  assert.equal(afBody.apply_time_end, nowSec + 300);

  const af30Req = buildDirect("aftersaleList", 0, { nowSec, applyStartSec: nowSec - 30 * 86400 });
  const af30Body = JSON.parse(String(af30Req.init.body)) as { apply_time_start: number; apply_time_end: number };
  assert.equal(af30Body.apply_time_end, nowSec + 300);
  assert.ok(af30Body.apply_time_end - af30Body.apply_time_start <= 30 * 86400);

  const billReq = buildDirect("shippingBill", 0, { nowSec, billStartSec: nowSec - 7 * 86400 });
  assert.ok(billReq.url.includes(`settleTimeEnd=${nowSec + 300}`), `expected +300s in ${billReq.url}`);

  // 2) afPeek in runDeltaProbe
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-b3-l506-"));
  try {
    let capturedAfPeekBody = "";
    const outFile = path.join(tmpDir, "afpeek.json");
    const egoBin = makeFakeEgoScriptRunner(
      tmpDir,
      `
const page = {
  url: async () => "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up",
  goto: async () => {},
  evaluate: async (fn, arg) => {
    const s = String(fn);
    if (s.includes("safeFetchJson") && arg && typeof arg === "object") {
      const reqUrl = String(arg.url || arg.u || "");
      const reqInit = arg.init || arg.i || {};
      if (reqUrl.includes("/after_sale/pc/list")) {
        fs.writeFileSync(${JSON.stringify(outFile)}, String(reqInit?.body || ""), "utf8");
        return { ok: true, status: 200, body: { code: 0, data: { total: 0, items: [] } }, captchaDetected: false, authRedirected: false };
      }
      return { ok: true, status: 200, body: { code: 0, data: {} }, captchaDetected: false, authRedirected: false };
    }
    if (s.includes("isVcDomActive")) return { authNow: false, vcActive: false, preCaptcha: false, authBlocked: false };
    return "https://fxg.jinritemai.com/ffa/morder/order/list?tab=stock_up";
  },
};
await runWithPage(page);
`,
    );
    const beforeSec = Math.floor(Date.now() / 1000);
    const transport = createEgoCliTransport({ egoBinPath: egoBin, persistentSession: false });
    await transport.runDeltaProbe!();
    capturedAfPeekBody = fs.readFileSync(outFile, "utf8");
    const parsedAfPeek = JSON.parse(capturedAfPeekBody) as { apply_time_start: number; apply_time_end: number };
    assert.ok(parsedAfPeek.apply_time_end >= beforeSec + 295, `expected afPeek +300s headroom, got ${parsedAfPeek.apply_time_end} vs ${beforeSec}`);
    assert.ok(parsedAfPeek.apply_time_end - parsedAfPeek.apply_time_start <= 30 * 86400);

    // 3) triggerExportReport via autopilotEngine
    const fixedNowMs = 1764500000_000;
    let capturedExport: { startSec: number; endSec: number } | undefined;
    const engine = new WorkstationAutopilotEngine({
      adapter: { driverKind: "ego_cdp" } as never,
      egoDriver: {
        setShouldAbort: () => {},
        triggerExportReport: async (p: { startSec: number; endSec: number }) => {
          capturedExport = { startSec: p.startSec, endSec: p.endSec };
          return { ok: true, reportKind: "orders", status: "queued", taskId: "t1" };
        },
      } as never,
      nowFn: () => fixedNowMs,
      deferAutostart: true,
      initialConfig: { autopilotEnabled: true, doudianShopId: "D1" },
    });
    await engine.triggerExportAndIngest("orders", 30);
    assert.ok(capturedExport);
    assert.equal(capturedExport!.endSec, Math.floor(fixedNowMs / 1000) + 300);
    assert.ok(capturedExport!.endSec - capturedExport!.startSec <= 30 * 86400);
    engine.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

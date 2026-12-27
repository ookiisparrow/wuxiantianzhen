import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { buildInPageRiskFetchSnippet, createEgoCliTransport } from "../egoDriver.ts";
import { runWorkstationSelfCheck } from "../selfCheck.ts";
import { DEFAULT_PROD_CLOUD_ENDPOINT_URL, createWorkstationServer } from "../server.ts";
import {
  createFakeEgoBin,
  makeCapture,
  makeDeltaProbe,
  makeDispatchGroup,
  makeMockCloud,
  makeOkCap,
  makeOrderJson,
  makeAftersaleJson,
  makeTransport,
  withEngine,
  withTempDir,
  withWorkstationServer,
} from "./_helpers.ts";

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const PROD_DB = DEFAULT_PROD_CLOUD_ENDPOINT_URL;
const CUSTOM_STAGING_DB = "https://custom-pre-01.example.com/wxtz-api";
const LIVE_DOUDIAN = "https://fxg.jinritemai.com";
const TWIN_DOUDIAN = "http://127.0.0.1:3905";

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

test("#19 [P0]: Doudian shop_id identity lock blocks L2 selfCheck, recovery probe, pulls, stock sync, and dispatch waves with SHOP_MISMATCH", async () => {
  let committedOrders = 0;
  let stockWrites = 0;
  let dispatchSubmits = 0;

  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
    "admin.systemHealthCheck": () => ({ status: "green", checks: {} }),
    "admin.listDoudianDispatchQueue": () => ({
      groups: [makeDispatchGroup({ weaverId: "usr_w19", weaverNo: "ZJ26108", orderIds: ["6962000000000190001"] })],
    }),
    "admin.commitDouyinCsv": () => {
      committedOrders++;
      return { createdPackages: 1, mergedOrders: 0, cancelledPreMake: 0 };
    },
  });

  const wrongShopTransport = makeTransport({
    async runDeltaProbe() {
      return makeDeltaProbe({ ok: true, stockUpOrders: 1, observedShopId: "9990002" });
    },
    async capturePassiveJson(p) {
      if (p.pageUrl.includes("address-list") || p.directFetchKind === "addressList") {
        return makeOkCap("https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?shop_id=9990002", {
          code: 0,
          data: {
            shop_id: "9990002",
            total: 1,
            list: [{ id: "a1", user_name: "D1-ZJ26108-林姨", mobile: "13800001111", province: "浙江省", city: "杭州市", detail: "测试路1号" }],
          },
        });
      }
      if (p.directFetchKind === "orderList") {
        return makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", {
          code: 0,
          total: 1,
          data: [makeOrderJson("6962000000000190001", "TZ-SASA-01", { shop_id: "9990002" })],
        });
      }
      if (p.directFetchKind === "aftersaleList") {
        return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", {
          code: 0,
          data: { total: 1, shop_id: "9990002", items: [makeAftersaleJson("6962000000000190002", 6)] },
        });
      }
      if (p.directFetchKind === "goodsList" || p.pageUrl.includes("/ffa/g/list")) {
        return makeOkCap("https://fxg.jinritemai.com/product/tproduct/list", {
          code: 0,
          data: { shop_id: "9990002", total: 1, list: [{ product_id: "3858030749064233873", name: "测试款", out_product_id: "TZ-SASA-01", stock_num: 10 }] },
        });
      }
      return makeCapture(p.pageUrl);
    },
    async queryAftersalesByOrderIds() {
      return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", {
        code: 0,
        data: { shop_id: "9990002", total: 0, items: [] },
      });
    },
    async executeDirectStockUpdate() {
      stockWrites++;
      return { ok: true, skuCode: "TZ-SASA-01", readbackStock: 5 };
    },
    async executeStockDrawerUpdate() {
      stockWrites++;
      return { ok: true, skuCode: "TZ-SASA-01", readbackStock: 5 };
    },
    async executeOnlinePostGroup() {
      dispatchSubmits++;
      throw new Error("should never reach submit on SHOP_MISMATCH");
    },
  });

  const driver = new DoudianEgoCdpDriver({
    transport: wrongShopTransport,
    cloud,
    doudianShopId: "D1",
  });
  const bindFn = (driver as unknown as { bindShopPlatformId?: (shop: string, pid: string) => void }).bindShopPlatformId;
  assert.equal(typeof bindFn, "function", "DoudianEgoCdpDriver must expose bindShopPlatformId for D1/D2 shop lock");
  bindFn!.call(driver, "D1", "1110001");
  bindFn!.call(driver, "D2", "2220002");

  // 1) L2 selfCheck must fail with SHOP_MISMATCH
  const sc = await runWorkstationSelfCheck({
    mode: "light",
    channelDriver: "ego_cdp",
    doudianShopId: "D1",
    hasCloudToken: true,
    cloud,
    egoDriver: driver,
    syncCloudSettings: async () => ({ drifted: false, synced: true }),
    activeCriticalExceptionCount: 0,
  });
  assert.equal(sc.status, "red");
  const l2 = sc.items.find((it) => it.id === "doudian_session");
  assert.equal(l2?.status, "fail");
  assert.match(`${l2?.summary ?? ""} ${l2?.detail ?? ""}`, /SHOP_MISMATCH/);

  // 2) Recovery probe must refuse to clear riskPaused on SHOP_MISMATCH
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: driver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: driver,
    cloud,
    deferAutostart: true,
    initialConfig: { doudianShopId: "D1", autopilotEnabled: true },
    initialRiskPaused: { kind: "captcha", reason: "captcha", pausedAt: Date.now() - 5000 },
  });
  try {
    const rec = await engine.probeRiskRecovery({ humanConfirmed: true });
    assert.equal(rec.recovered, false);
    assert.match(rec.reason ?? "", /SHOP_MISMATCH/);
    assert.ok(engine.getSnapshot().riskPaused, "riskPaused must stay set on SHOP_MISMATCH");
  } finally {
    engine.dispose();
  }

  // 3) Order/aftersale pull must block with SHOP_MISMATCH before cloud commit
  await assert.rejects(() => driver.pullOrdersAndAftersales({ forceFull: true }), /SHOP_MISMATCH/);
  assert.equal(committedOrders, 0, "must never commit orders from mismatched shop");

  // 4) Stock sync must block with SHOP_MISMATCH before any stock write
  await assert.rejects(
    () => driver.syncProductSafeStocks([{ skuCode: "TZ-SASA-01", productId: "3858030749064233873", targetStock: 5 }]),
    /SHOP_MISMATCH/,
  );
  assert.equal(stockWrites, 0, "must never write stock to mismatched shop");

  // 5) Dispatch wave must block with SHOP_MISMATCH before submit
  await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /SHOP_MISMATCH/);
  assert.equal(dispatchSubmits, 0, "must never dispatch on mismatched shop");
});

test("#20 [P0]: 2-tier DB isolation blocks live Doudian pulls/downloads on local & legacy staging URLs, isolates envSlots, and scopes hot-folder under <dir>/<envStage>/", async () => {
  await withTempDir("wxtz-pr02-env20-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const hotDir = path.join(dir, "hotfolder");
    fs.mkdirSync(path.join(hotDir, "prod"), { recursive: true });
    fs.mkdirSync(path.join(hotDir, "local"), { recursive: true });

    // Place a prod-only orders+aftersales pair in hotDir/prod/ with old mtime so stability check passes
    const oldTime = new Date(Date.now() - 10_000);
    const prodOrd = path.join(hotDir, "prod", "orders_prod.csv");
    const prodAft = path.join(hotDir, "prod", "aftersales_prod.csv");
    fs.writeFileSync(prodOrd, "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6962000000000200001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****2001\r\n", "utf8");
    fs.writeFileSync(prodAft, "\uFEFF子订单编号,售后状态,售后原因\r\n", "utf8");
    fs.utimesSync(prodOrd, oldTime, oldTime);
    fs.utimesSync(prodAft, oldTime, oldTime);

    let pullTransportCalls = 0;
    let exportTransportCalls = 0;
    const cloudCommits: string[] = [];

    const cloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.overview": () => ({ envStage: "local", aftersaleCases: [] }),
      "admin.commitDouyinCsv": (p) => {
        for (const r of (p.orderRows as Array<{ externalOrderId: string }>) ?? []) cloudCommits.push(r.externalOrderId);
        return { createdPackages: ((p.orderRows as unknown[]) ?? []).length, mergedOrders: 0, cancelledPreMake: 0 };
      },
    });

    const spyTransport = makeTransport({
      async capturePassiveJson(p) {
        pullTransportCalls++;
        return makeCapture(p.pageUrl);
      },
      async triggerExportReport({ reportKind }) {
        exportTransportCalls++;
        return { ok: true, reportKind, status: "queued", taskId: `t_${reportKind}` };
      },
    });

    // 1) Local DB + live Doudian origin blocks pulls, reconciles, and exports
    await withEngine(
      {
        cloud,
        transport: spyTransport,
        doudianOrigin: LIVE_DOUDIAN,
        initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok_local", csvHotFolderDir: hotDir, enableAutoStockCruise: false },
      },
      async ({ engine }) => {
        await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
        await assert.rejects(() => engine.reconcileParcelsAndBills(), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
        await assert.rejects(() => engine.triggerExportAndIngest("aftersales"), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
        assert.equal(pullTransportCalls, 0);
        assert.equal(exportTransportCalls, 0);

        // Hot-folder scan on local MUST ONLY scan hotDir/local/ and NOT ingest hotDir/prod/!
        const scanLocal = await engine.scanCsvHotFolder();
        assert.equal(scanLocal.committedOrders, 0);
        assert.deepEqual(cloudCommits, []);
        assert.equal(fs.existsSync(prodOrd), true, "prod hotfolder file must stay untouched when scanning local");
      },
    );

    await withEngine(
      {
        cloud: makeMockCloud({ "admin.overview": () => ({ envStage: "staging", aftersaleCases: [] }) }),
        transport: spyTransport,
        doudianOrigin: LIVE_DOUDIAN,
        initialConfig: {
          cloudEndpointUrl: "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api",
          cloudAdminToken: "tok_stg",
          enableAutoStockCruise: false,
        },
      },
      async ({ engine }) => {
        assert.equal(engine.getCloudEnvStage(), "local");
        await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
        await assert.rejects(() => engine.reconcileParcelsAndBills(), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
        await assert.rejects(() => engine.triggerExportAndIngest("aftersales"), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
      },
    );

    // 3) Transport layer blocks live Doudian pulls on local before spawning ego-browser
    const spawnLog = path.join(dir, "spawn.log");
    const fakeBin = createFakeEgoBin(dir, "fake-ego-block.mjs", `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(spawnLog)}, "spawned");`);
    const blockedTransport = createEgoCliTransport({
      egoBinPath: fakeBin,
      doudianOrigin: LIVE_DOUDIAN,
      persistentSession: false,
      getCloudEndpointUrl: () => LOCAL_DB,
      getCloudEnvStage: () => "local",
    });
    await assert.rejects(
      () => blockedTransport.capturePassiveJson({ pageUrl: `${LIVE_DOUDIAN}/ffa/morder/order/list`, urlPatterns: ["/api/order/searchlist"], directFetchKind: "orderList" }),
      /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/,
    );
    assert.equal(fs.existsSync(spawnLog), false, "blocked live pull must never spawn ego-browser");

    // 4) envSlots isolates pendingExportTasks, pendingExportTaskMeta, exportCooldownUntil, learnedProductIdBySku across prod <-> local and persists across restart
    const prodCloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.workstationHeartbeat": () => ({ ok: true }),
      "admin.bindStyleDoudianProduct": () => ({ ok: true }),
    });
    const exportCalls: Array<{ reportKind: string; resumeTaskId?: string }> = [];
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: TWIN_DOUDIAN,
        cloudClient: prodCloud,
        transport: makeTransport({
          async triggerExportReport({ reportKind, resumeTaskId }) {
            exportCalls.push({ reportKind, ...(resumeTaskId ? { resumeTaskId } : {}) });
            return { ok: true, reportKind, status: "queued", taskId: resumeTaskId ?? `task_${exportCalls.length}_${reportKind}` };
          },
          async capturePassiveJson(p) {
            if (p.directFetchKind === "orderList") {
              return makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", {
                code: 0,
                total: 1,
                data: [makeOrderJson("6962000000000200099", "TZ-PROD-ONLY", { product_item: [{ item_order_id: "6962000000000200099", product_id: "39990001", merchant_sku_code: "TZ-PROD-ONLY", combo_num: 1, pay_amount: 5800 }] })],
              });
            }
            return makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { code: 0, data: { total: 0, items: [] } });
          },
        }),
        initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", autopilotEnabled: false, enableFrontierPush: false, enableAutoStockCruise: false },
      },
      async ({ ws, req }) => {
        await ws.engine.triggerExportAndIngest("aftersales");
        await ws.egoDriver.pullOrdersAndAftersales({ forceFull: true });
        assert.equal(ws.egoDriver.getLearnedProductIds()["TZ-PROD-ONLY"], "39990001");

        // Switch prod -> local: prod's pendingExportTasks, cooldowns, and learnedProductIdBySku must NOT leak into local!
        const swLocal = await req("/api/workstation/switch-env", {
          method: "POST",
          body: { target: "local", cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok_local" },
        });
        assert.equal(swLocal.status, 200);
        assert.deepEqual(ws.egoDriver.getLearnedProductIds(), {}, "prod learnedProductIdBySku must not leak into local");
        // Cooldown & pendingExportTasks from prod must not leak into local export against Digital Twin!
        const localExp = await ws.engine.triggerExportAndIngest("aftersales");
        assert.equal(localExp.status, "queued", "prod exportCooldownUntil must not leak into local");
        assert.equal(exportCalls[1]?.resumeTaskId, undefined, "local export must NOT inherit prod's pendingExportTasks.aftersales");

        // Switch local -> prod: prod's learnedProductIdBySku & pendingExportTasks must restore!
        const swProd = await req("/api/workstation/switch-env", {
          method: "POST",
          body: { target: "prod", cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", runSelfCheck: false },
        });
        assert.equal(swProd.status, 200);
        assert.equal(ws.egoDriver.getLearnedProductIds()["TZ-PROD-ONLY"], "39990001", "prod learnedProductIdBySku must restore on return to prod");
        const prodExpResume = await ws.engine.triggerExportAndIngest("aftersales");
        assert.equal(prodExpResume.status, "queued");
        assert.equal(exportCalls[2]?.resumeTaskId, "task_1_aftersales", "returning to prod must resume prod's exact saved taskId");
      },
    );

    // Restart server from disk statePath and verify prod learnedProductIdBySku persisted inside envSlots!
    const restarted = createWorkstationServer({
      statePath,
      queuePath: null,
      dispatchCheckpointPath: null,
      doudianOrigin: TWIN_DOUDIAN,
      cloudClient: prodCloud,
      transport: makeTransport(),
      deferAutostart: true,
    });
    try {
      assert.equal(restarted.egoDriver.getLearnedProductIds()["TZ-PROD-ONLY"], "39990001");
    } finally {
      await restarted.closeTransport();
      restarted.wsHub.closeAll();
    }
  });
});

test("#2 [P0]: Unattended cruise never triggers SMS-gated orders export on >800 aftersale overflow and degrades export channel without global manualOnly halt", async () => {
  await withTempDir("wxtz-pr02-overflow-", async (hotDir) => {
    const exportedKinds: string[] = [];
    const committedOrderIds: string[] = [];
    let aftersaleExportMode: "download" | "needs_verify" = "download";

    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": (p) => {
        for (const r of (p.orderRows as Array<{ externalOrderId: string }>) ?? []) committedOrderIds.push(r.externalOrderId);
        return { createdPackages: ((p.orderRows as unknown[]) ?? []).length, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] };
      },
      "admin.overview": () => ({ aftersaleCases: [] }),
    });

    const transport = makeTransport({
      async capturePassiveJson(p) {
        if (p.directFetchKind === "orderList") {
          return makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", {
            code: 0,
            total: 1,
            data: [makeOrderJson("6962000000000020001", "TZ-SASA-01")],
          });
        }
        // First tick simulates 30-day aftersale overflow (>800 reported)
        return {
          ...makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", {
            code: 0,
            data: { total: 950, items: [] },
          }),
          totalReported: 950,
          truncated: true,
          stopReason: "max_pages_reached",
          overflowSuggestedCsv: true,
        };
      },
      async triggerExportReport({ reportKind, saveDir }) {
        exportedKinds.push(reportKind);
        if (aftersaleExportMode === "needs_verify") {
          return {
            ok: false,
            reportKind,
            status: "needs_human_verify",
            verifyType: "sms_verify",
            exportPageUrl: "https://fxg.jinritemai.com/ffa/morder/aftersale/list",
            reason: "抖店导出需短信验证",
          };
        }
        fs.mkdirSync(saveDir, { recursive: true });
        const fp = path.join(saveDir, "aftersales_bg.csv");
        fs.writeFileSync(fp, "\uFEFF子订单编号,售后状态,售后原因\r\n", "utf8");
        return { ok: true, reportKind, status: "downloaded", fileName: "aftersales_bg.csv", savedPath: fp };
      },
    });

    let nowMs = Date.now();
    await withEngine(
      {
        cloud,
        transport,
        nowFn: () => nowMs,
        initialConfig: {
          syncMode: "auto",
          csvHotFolderDir: hotDir,
          autopilotEnabled: true,
          enableAutoStockCruise: false,
          autoCancelUnpickedRefunds: false,
        },
      },
      async ({ engine }) => {
        // Tick 1: aftersale > 800 truncated -> sets lastOverflowAt
        await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /truncated|截断|分页采集不完整/);

        // Tick 2: unattended overflow cruise must NEVER call orders export; MUST call aftersales export and keep orders on page_json!
        const tick2 = await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(exportedKinds.includes("orders"), false, "unattended overflow must NEVER auto-trigger SMS-gated orders export");
        assert.equal(exportedKinds.includes("aftersales"), true, "unattended overflow should trigger SMS-free aftersales export");
        assert.equal(tick2.orders.ordersCount, 1, "orders must still be pulled via page_json pagination");
        assert.deepEqual(committedOrderIds, ["6962000000000020001"]);

        // Tick 2b: after cooldown expires, a second identical aftersales CSV download (duplicate hash) must NOT stall order pulling!
        nowMs += 6 * 60_000;
        const tick2b = await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(tick2b.orders.ordersCount, 1, "identical aftersales CSV hash must not starve page_json order pulling");

        // Tick 3: aftersales export returns needs_human_verify -> degrade export channel ONLY, NEVER trip global manualOnly=true riskPaused!
        nowMs += 10 * 60_000;
        aftersaleExportMode = "needs_verify";
        await engine.runOrdersAndStockCruise({ pullOnly: true });
        assert.equal(engine.getSnapshot().riskPaused, undefined, "report export needs_human_verify during unattended cruise must NOT trip global riskPaused / manualOnly halt");
      },
    );
  });
});

test("#3 [P0] & #6 [P1]: Hot-folder emits poison-SKU alert, writes retryable remainder without duplicating healthy orders, ignores temp files, and honors minFileStabilityMs=2500", async () => {
  await withTempDir("wxtz-pr02-hf36-", async (hotDir) => {
    // Temp download files must be ignored
    fs.writeFileSync(path.join(hotDir, "downloading.csv.crdownload"), "partial", "utf8");
    fs.writeFileSync(path.join(hotDir, "downloading.csv.part"), "partial", "utf8");
    fs.writeFileSync(path.join(hotDir, "downloading.csv.tmp"), "partial", "utf8");

    const ordersCsv = [
      "\uFEFF子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
      "6962000000000300001,6962000000000300010,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****3001",
      "6962000000000300002,6962000000000300099,TZ-UNREG-99,1,68.00,浙江省,杭州市,王*,138****3002",
    ].join("\r\n");
    const refundsCsv = "\uFEFF子订单编号,售后状态,售后原因\r\n";

    fs.writeFileSync(path.join(hotDir, "orders_mixed.csv"), ordersCsv, "utf8");
    fs.writeFileSync(path.join(hotDir, "aftersales_ok.csv"), refundsCsv, "utf8");

    let skuRegistered = false;
    const committedByCall: string[][] = [];
    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": (p) => {
        const rows = (p.orderRows as Array<{ externalOrderId: string; parentExternalOrderId?: string; skuCode: string }>) ?? [];
        const okRows = rows.filter((r) => r.skuCode !== "TZ-UNREG-99" || skuRegistered);
        const badRows = rows.filter((r) => r.skuCode === "TZ-UNREG-99" && !skuRegistered);
        if (okRows.length > 0) committedByCall.push(okRows.map((r) => r.externalOrderId));
        return {
          createdPackages: okRows.length,
          mergedOrders: 0,
          cancelledPreMake: 0,
          ...(badRows.length > 0
            ? {
                skippedOrderErrors: badRows.map((r) => ({
                  externalOrderId: r.externalOrderId,
                  ...(r.parentExternalOrderId ? { parentExternalOrderId: r.parentExternalOrderId } : {}),
                  reason: `未知商家编码 ${r.skuCode}`,
                })),
              }
            : {}),
        };
      },
    });

    // 1) Scan 1: healthy order commits, unregistered SKU order is NOT lost — remainder file written, warning emitted
    const scan1 = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, archiveProcessed: true });
    assert.equal(scan1.committedOrders, 1, "only the healthy order should count as committed");
    assert.equal((scan1 as { skippedOrderErrors?: unknown[] }).skippedOrderErrors?.length, 1);
    assert.ok(scan1.warnings.some((w) => w.includes("6962000000000300002") || w.includes("TZ-UNREG-99")));
    assert.deepEqual(committedByCall, [["6962000000000300001"]]);

    // 2) Scan 2 (SKU STILL unregistered): healthy order must NOT be duplicated, remainder stays retryable
    const scan2 = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, processedHashes: scan1.nextProcessedHashes, archiveProcessed: true });
    assert.equal(scan2.committedOrders, 0);
    assert.deepEqual(committedByCall, [["6962000000000300001"]], "healthy order must NEVER be re-submitted");

    // 3) Operator creates SKU TZ-UNREG-99 -> Scan 3 commits ONLY the skipped order cleanly!
    skuRegistered = true;
    const scan3 = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, processedHashes: scan2.nextProcessedHashes, archiveProcessed: true });
    assert.equal(scan3.committedOrders, 1);
    assert.deepEqual(committedByCall, [["6962000000000300001"], ["6962000000000300002"]]);

    // 4) Engine hot-folder scan emits poison_order_isolated exception card & honors default 2500ms stability via createWorkstationServer
    const prodSub = path.join(hotDir, "prod");
    fs.mkdirSync(prodSub, { recursive: true });
    const freshOrd = path.join(prodSub, "orders_fresh.csv");
    const freshAft = path.join(prodSub, "aftersales_fresh.csv");
    fs.writeFileSync(freshOrd, "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6962000000000300088,TZ-UNREG-99,1,58.00,浙江省,杭州市,林*,138****3088\r\n", "utf8");
    fs.writeFileSync(freshAft, refundsCsv, "utf8");
    skuRegistered = false;

    await withWorkstationServer(
      {
        statePath: null,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: TWIN_DOUDIAN,
        cloudClient: cloud,
        transport: makeTransport(),
        initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok_prod", csvHotFolderDir: hotDir, autopilotEnabled: false },
      },
      async ({ ws }) => {
        // Freshly written (< 2500ms): must be deferred by default 2500ms stability window!
        const tooFresh = await ws.engine.scanCsvHotFolder();
        assert.equal(tooFresh.ingestedFiles.length, 0);
        assert.ok(tooFresh.warnings.some((w) => w.includes("2500ms") || w.includes("刚写入")));

        // Age files past 2500ms -> now scanned, skippedOrderErrors triggers critical poison alert card!
        const past = new Date(Date.now() - 5000);
        fs.utimesSync(freshOrd, past, past);
        fs.utimesSync(freshAft, past, past);
        await ws.engine.scanCsvHotFolder();
        assert.ok(
          ws.engine.getSnapshot().exceptions.some((e) => e.severity === "critical" && e.title.includes("未知/未上架款号")),
          "engine hot-folder scan must emit critical poison-order alert card when skippedOrderErrors is non-empty",
        );
      },
    );
  });
});

test("#22 [P1]: egoScriptRunner passes _allowLoginPage=true as 5th arg and riskGuard allows recovery probe from /verifycenter/ once slider overlay disappears", async () => {
  // 1) Unit check on buildInPageRiskFetchSnippet in VM on /verifycenter/
  const snippet = buildInPageRiskFetchSnippet({ stealthState: true });
  const runInVerifyCenter = async (sliderVisible: boolean, staleVcRender: boolean, allowLoginPage: boolean) => {
    let fetchCalled = 0;
    const win: Record<string, unknown> = {
      __vc_is_render__: staleVcRender,
      location: { href: "https://fxg.jinritemai.com/verifycenter/captcha?type=slide", origin: "https://fxg.jinritemai.com", protocol: "https:" },
      getComputedStyle: () => ({ display: sliderVisible ? "block" : "none", visibility: "visible", opacity: "1" }),
      fetch: async () => {
        fetchCalled++;
        return new Response(JSON.stringify({ code: 0, data: { stock_up: 3 } }), { status: 200, headers: { "content-type": "application/json" } });
      },
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    class FakeHtmlEl {
      getBoundingClientRect() {
        return sliderVisible ? { width: 320, height: 240 } : { width: 0, height: 0 };
      }
    }
    const doc = {
      readyState: "complete",
      querySelectorAll: () => (sliderVisible ? [new FakeHtmlEl()] : []),
      querySelector: () => (sliderVisible ? new FakeHtmlEl() : null),
      body: { innerText: "" },
    };
    const ctx = vm.createContext({
      window: win,
      document: doc,
      location: win.location,
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      HTMLElement: FakeHtmlEl,
      getComputedStyle: win.getComputedStyle,
      Headers,
      AbortController,
      TextDecoder,
      URL,
      URLSearchParams,
      btoa,
      atob,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    });
    const res = (await vm.runInContext(
      `(async () => { ${snippet}; return await safeFetchJson("/api/order/tabcnt", { credentials: "include" }, 8000, false, ${JSON.stringify(allowLoginPage)}); })()`,
      ctx,
    )) as { ok: boolean; captchaDetected: boolean; reason?: string };
    return { res, fetchCalled };
  };

  // Slider visible -> MUST still block even on recovery probe
  const blocked = await runInVerifyCenter(true, true, true);
  assert.equal(blocked.res.captchaDetected, true);
  assert.equal(blocked.fetchCalled, 0);

  // Slider gone + normal fetch (_allowLoginPage=false) -> still blocked as verify_center_page
  const normalBlocked = await runInVerifyCenter(false, false, false);
  assert.equal(normalBlocked.res.captchaDetected, true);
  assert.equal(normalBlocked.fetchCalled, 0);

  // Slider gone + recovery probe (_allowLoginPage=true), even with stale __vc_is_render__ -> MUST probe & succeed!
  const recovered = await runInVerifyCenter(false, true, true);
  assert.equal(recovered.res.ok, true);
  assert.equal(recovered.res.captchaDetected, false);
  assert.equal(recovered.fetchCalled, 1);

  // 2) End-to-end transport runDeltaProbe recovery from /verifycenter/ via fake ego-browser
  await withTempDir("wxtz-pr02-vc-", async (dir) => {
    await withHttpOrigin(
      (_req, res, url) => {
        res.writeHead(200, { "content-type": "application/json" });
        if (url.pathname === "/api/order/tabcnt") { res.end(JSON.stringify({ code: 0, data: { stock_up: 5, exp_ship: 0 } })); return; }
        if (url.pathname === "/shopuser/aftersale/counts") { res.end(JSON.stringify({ code: 0, data: { wait_shop_audit_aggregate_count: 0 } })); return; }
        if (url.pathname === "/shopuser/power/getPackageFastTagInfo") { res.end(JSON.stringify({ code: 0, data: { Total: 1, ShippedCount: 1, SignedCount: 1 } })); return; }
        if (url.pathname === "/shopuser/power/getExceptionPackageAggr") { res.end(JSON.stringify({ code: 0, data: [] })); return; }
        if (url.pathname === "/after_sale/pc/list") { res.end(JSON.stringify({ code: 0, data: { total: 0, items: [] } })); return; }
        res.end(JSON.stringify({ code: 0, data: {} }));
      },
      async (origin) => {
        const stateFile = path.join(dir, "vc-state.json");
        fs.writeFileSync(stateFile, JSON.stringify({ url: `${origin}/verifycenter/captcha`, sliderVisible: true, gotoHistory: [] }), "utf8");
        const egoBin = createFakeEgoBin(
          dir,
          "fake-ego-vc.mjs",
          `
import fs from "node:fs";
import vm from "node:vm";
let src = "";
for await (const c of process.stdin) src += c.toString("utf8");
const origin = ${JSON.stringify(origin)};
const stateFile = ${JSON.stringify(stateFile)};
const st = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st), "utf8");
class FakeEl { getBoundingClientRect() { return st.sliderVisible ? { width: 300, height: 200 } : { width: 0, height: 0 }; } }
const page = {
  label: "p1", targetId: "t1",
  url: async () => st.url,
  goto: async (u) => { st.gotoHistory.push(String(u)); st.url = String(u); save(); },
  cdp: async () => ({}), events: async () => [],
  evaluate: async (fn, arg) => {
    const win = {
      __vc_is_render__: st.sliderVisible,
      location: { get href() { return st.url; }, get origin() { return origin; }, get protocol() { return "http:"; } },
      getComputedStyle: () => ({ display: st.sliderVisible ? "block" : "none", visibility: "visible", opacity: "1" }),
      fetch: (u, init = {}) => { const { credentials: _c, ...rest } = init ?? {}; return fetch(new URL(String(u), origin), rest); },
      setTimeout: (f, _m, ...a) => setTimeout(f, 0, ...a), clearTimeout, setInterval, clearInterval,
    };
    const ctx = vm.createContext({
      window: win, location: win.location, HTMLElement: FakeEl, getComputedStyle: win.getComputedStyle,
      document: { readyState: "complete", querySelectorAll: () => (st.sliderVisible ? [new FakeEl()] : []), querySelector: () => (st.sliderVisible ? new FakeEl() : null), body: { innerText: "" } },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob,
      setTimeout: win.setTimeout, clearTimeout, setInterval, clearInterval, __arg: arg,
    });
    return await vm.runInContext("(" + fn.toString() + ")(__arg)", ctx);
  },
};
const task = { pages: async () => [page], tabs: async () => [{ label: "p1", targetId: "t1", url: st.url, page }], adopt: async (p) => p, finish: async () => {} };
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
await new AsyncFunction("listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", src)(async () => [], async () => task, async () => task, async () => task);
`,
        );

        const transport = createEgoCliTransport({ egoBinPath: egoBin, doudianOrigin: origin, persistentSession: false });
        // Still showing slider -> captchaDetected=true, 0 navigations
        const snap1 = await transport.runDeltaProbe!();
        assert.equal(snap1.ok, false);
        assert.equal(snap1.captchaDetected, true);
        assert.equal((JSON.parse(fs.readFileSync(stateFile, "utf8")) as { gotoHistory: string[] }).gotoHistory.length, 0);

        // User completes slider (overlay gone) -> runDeltaProbe probes, navigates back to orderList, and succeeds!
        const nextSt = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { url: string; sliderVisible: boolean; gotoHistory: string[] };
        nextSt.sliderVisible = false;
        fs.writeFileSync(stateFile, JSON.stringify(nextSt), "utf8");
        const snap2 = await transport.runDeltaProbe!();
        assert.equal(snap2.ok, true);
        assert.equal(snap2.captchaDetected, false);
        assert.equal(snap2.stockUpOrders, 5);
        const afterSt = JSON.parse(fs.readFileSync(stateFile, "utf8")) as { url: string; gotoHistory: string[] };
        assert.equal(afterSt.gotoHistory.length, 1);
        assert.match(afterSt.url, /\/ffa\/morder\/order\/list\?tab=stock_up$/);
      },
    );
  });
});

test("#23 [P1]: switch-env rejects retired staging target and disk state load silently ignores legacy stagingProfile / envSlots.staging", async () => {
  await withTempDir("wxtz-pr02-stg23-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        config: {
          cloudEndpointUrl: PROD_DB,
          cloudAdminToken: "jwt_prod_keep",
          deviceId: "dev_prod_keep",
          deviceRefreshToken: "ref_prod_keep",
          prodEndpointLocked: true,
          autopilotEnabled: true,
        },
        prodProfile: {
          cloudEndpointUrl: PROD_DB,
          cloudAdminToken: "jwt_prod_keep",
          deviceId: "dev_prod_keep",
          deviceRefreshToken: "ref_prod_keep",
          updatedAt: Date.now(),
        },
        envSlots: {
          prod: { syncCursors: { aftersaleWatermarkSec: 1700000100 } },
          staging: { syncCursors: { aftersaleWatermarkSec: 1700000200 } },
          local: { syncCursors: { aftersaleWatermarkSec: 1700000300 } },
        },
      }),
      "utf8",
    );
    fs.writeFileSync(
      `${statePath}.ext.json`,
      JSON.stringify({
        stagingProfile: {
          cloudEndpointUrl: CUSTOM_STAGING_DB,
          cloudAdminToken: "jwt_stg_legacy",
          deviceId: "dev_stg_legacy",
          deviceRefreshToken: "ref_stg_legacy",
          updatedAt: Date.now(),
        },
        platformShopIdByShop: { D1: "1110001" },
        envExtSlots: {
          prod: { learnedProductIdBySku: { "TZ-SASA-01": "prod_101" } },
          staging: { learnedProductIdBySku: { "TZ-TEST-01": "stg_999" } },
          local: { learnedProductIdBySku: { "TZ-SASA-01": "local_101" } },
        },
      }),
      "utf8",
    );

    const mockCloud = makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.workstationHeartbeat": () => ({ ok: true }),
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: TWIN_DOUDIAN,
        cloudClient: mockCloud,
        transport: makeTransport(),
      },
      async ({ req }) => {
        const stRes = await req("/api/workstation/status");
        assert.equal(stRes.status, 200);
        const stJson = (await stRes.json()) as {
          data: {
            cloudEnvStage: string;
            prodSwitchStatus: { prodEndpointUrl: string; prodDeviceId?: string; hasProdDeviceRefreshToken: boolean };
            stagingSwitchStatus?: unknown;
            envSlots?: Record<string, unknown>;
            shopBindings?: Record<string, string>;
          };
        };
        assert.equal(stJson.data.cloudEnvStage, "prod");
        assert.equal(stJson.data.prodSwitchStatus.prodEndpointUrl, PROD_DB);
        assert.equal(stJson.data.prodSwitchStatus.prodDeviceId, "dev_prod_keep");
        assert.equal(stJson.data.prodSwitchStatus.hasProdDeviceRefreshToken, true);
        assert.equal("stagingSwitchStatus" in stJson.data, false, "stagingSwitchStatus must be retired");
        assert.equal("staging" in (stJson.data.envSlots ?? {}), false, "envSlots.staging must be ignored");
        assert.equal(stJson.data.shopBindings?.D1, "1110001");

        const swStg = await req("/api/workstation/switch-env", {
          method: "POST",
          body: {
            target: "staging",
            cloudEndpointUrl: PROD_DB,
            cloudAdminToken: "jwt_stg_1",
            runSelfCheck: false,
          },
        });
        assert.equal(swStg.status, 400, "switch-env target=staging must be rejected with 400");
        const stgErr = (await swStg.json()) as { ok: boolean; code: string; message: string };
        assert.equal(stgErr.ok, false);
        assert.equal(stgErr.code, "VALIDATION_ERROR");
        assert.match(stgErr.message, /仅支持 prod \/ local/);

        const swLocal = await req("/api/workstation/switch-env", {
          method: "POST",
          body: { target: "local", cloudEndpointUrl: LOCAL_DB, runSelfCheck: false },
        });
        assert.equal(swLocal.status, 200);
        const swProd = await req("/api/workstation/switch-env", {
          method: "POST",
          body: { target: "prod", runSelfCheck: false },
        });
        assert.equal(swProd.status, 200);
        const prodJson = (await swProd.json()) as { data: { cloudEndpointUrl: string; snapshot: { cloudEnvStage: string } } };
        assert.equal(prodJson.data.cloudEndpointUrl, PROD_DB);
        assert.equal(prodJson.data.snapshot.cloudEnvStage, "prod");
      },
    );

    const rewrittenState = JSON.parse(fs.readFileSync(statePath, "utf8")) as { envSlots?: Record<string, unknown> };
    const rewrittenExt = JSON.parse(fs.readFileSync(`${statePath}.ext.json`, "utf8")) as Record<string, unknown>;
    assert.equal("staging" in (rewrittenState.envSlots ?? {}), false);
    assert.equal("stagingProfile" in rewrittenExt, false);
    assert.equal("staging" in ((rewrittenExt.envExtSlots as Record<string, unknown>) ?? {}), false);
  });
});

test("[ENV-03] Non-prod overview stage never overwrites persisted prodProfile, and legacy staging mirror never leaks into envSlots.local", async () => {
  await withTempDir("env03-nonprod-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const CUSTOM_NONPROD_URL = "https://pre-custom.example.com/wxtz-api";
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        config: {
          cloudEndpointUrl: CUSTOM_NONPROD_URL,
          cloudAdminToken: "jwt_nonprod",
          deviceId: "dev_nonprod",
          deviceRefreshToken: "ref_nonprod",
          autopilotEnabled: false,
          prodEndpointLocked: false,
        },
        prodProfile: {
          cloudEndpointUrl: PROD_DB,
          cloudAdminToken: "jwt_real_prod",
          deviceId: "dev_real_prod",
          deviceRefreshToken: "ref_real_prod",
          updatedAt: Date.now(),
        },
        envSlots: {
          prod: { syncCursors: { aftersaleWatermarkSec: 777 } },
          staging: { syncCursors: { aftersaleWatermarkSec: 999 } },
        },
        syncCursors: { aftersaleWatermarkSec: 999 },
      }),
      "utf8",
    );

    const mockCloud = makeMockCloud({
      "admin.overview": () => ({ envStage: "staging", aftersaleCases: [] }),
      "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
      "admin.workstationHeartbeat": () => ({ ok: true }),
    });

    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: TWIN_DOUDIAN,
        cloudClient: mockCloud,
        transport: makeTransport(),
      },
      async ({ req, ws }) => {
        await ws.engine.syncCloudSettings();
        await ws.engine.runOrdersAndStockCruise({ pullOnly: true }).catch(() => {});
        assert.equal(ws.engine.getCloudEnvStage(), "local");

        const cfgRes = await req("/api/workstation/config", {
          method: "POST",
          body: { autopilotEnabled: false },
        });
        assert.equal(cfgRes.status, 200);

        const swLocal = await req("/api/workstation/switch-env", {
          method: "POST",
          body: { target: "local", cloudEndpointUrl: LOCAL_DB, runSelfCheck: false },
        });
        assert.equal(swLocal.status, 200);

        const stRes = await req("/api/workstation/status");
        const stJson = (await stRes.json()) as {
          data: {
            prodSwitchStatus: { prodEndpointUrl: string; prodDeviceId?: string };
            syncCursors?: { aftersaleWatermarkSec?: number };
          };
        };
        assert.equal(stJson.data.prodSwitchStatus.prodEndpointUrl, PROD_DB);
        assert.equal(stJson.data.prodSwitchStatus.prodDeviceId, "dev_real_prod");
        assert.equal(stJson.data.syncCursors?.aftersaleWatermarkSec, undefined);
      },
    );
  });

  await withTempDir("env03-nonprod-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        config: {
          cloudEndpointUrl: "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api",
          cloudAdminToken: "jwt_legacy_stg",
          autopilotEnabled: false,
        },
        envSlots: {
          prod: { syncCursors: { aftersaleWatermarkSec: 777 } },
          staging: { syncCursors: { aftersaleWatermarkSec: 888 } },
        },
        syncCursors: { aftersaleWatermarkSec: 888 },
      }),
      "utf8",
    );
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: TWIN_DOUDIAN,
        cloudClient: makeMockCloud({}),
        transport: makeTransport(),
      },
      async ({ req }) => {
        const stRes = await req("/api/workstation/status");
        const stJson = (await stRes.json()) as {
          data: { cloudEnvStage: string; syncCursors?: { aftersaleWatermarkSec?: number } };
        };
        assert.equal(stJson.data.cloudEnvStage, "local");
        assert.equal(stJson.data.syncCursors?.aftersaleWatermarkSec, undefined);
      },
    );
  });

  await withTempDir("env03-custom-stg-boot-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const CUSTOM_STG_URL = "https://pre-custom-retired.example.com/wxtz-api";
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        config: {
          cloudEndpointUrl: CUSTOM_STG_URL,
          cloudAdminToken: "jwt_stg_custom",
          deviceId: "dev_stg_custom",
          deviceRefreshToken: "ref_stg_custom",
          autopilotEnabled: false,
        },
        syncCursors: { aftersaleWatermarkSec: 555 },
      }),
      "utf8",
    );
    fs.writeFileSync(
      `${statePath}.ext.json`,
      JSON.stringify({
        stagingProfile: {
          cloudEndpointUrl: CUSTOM_STG_URL,
          cloudAdminToken: "jwt_stg_custom",
          deviceId: "dev_stg_custom",
          deviceRefreshToken: "ref_stg_custom",
          updatedAt: Date.now(),
        },
      }),
      "utf8",
    );
    await withWorkstationServer(
      {
        statePath,
        queuePath: null,
        dispatchCheckpointPath: null,
        doudianOrigin: TWIN_DOUDIAN,
        cloudClient: makeMockCloud({}),
        transport: makeTransport(),
      },
      async ({ req }) => {
        const stRes = await req("/api/workstation/status");
        const stJson = (await stRes.json()) as {
          data: {
            cloudEnvStage: string;
            config: { cloudEndpointUrl: string; hasDeviceRefreshToken?: boolean };
            prodSwitchStatus: { prodEndpointUrl: string; hasProdToken: boolean; hasProdDeviceRefreshToken: boolean };
            syncCursors?: { aftersaleWatermarkSec?: number };
          };
        };
        assert.equal(stJson.data.cloudEnvStage, "local");
        assert.equal(stJson.data.config.cloudEndpointUrl, "http://127.0.0.1:3880/wxtz-api");
        assert.equal(stJson.data.config.hasDeviceRefreshToken, false);
        assert.equal(stJson.data.prodSwitchStatus.hasProdToken, false);
        assert.equal(stJson.data.prodSwitchStatus.hasProdDeviceRefreshToken, false);
        assert.notEqual(stJson.data.prodSwitchStatus.prodEndpointUrl, CUSTOM_STG_URL);
        assert.equal(stJson.data.syncCursors?.aftersaleWatermarkSec, undefined);
      },
    );
  });
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { COLLECTIONS, asFen, asOrderId, asPackageId, toOutboundDoudianOrderId, type DoudianListingDraftSpec, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, asSkuCode, asTrackingNo } from "@wxtz/shared";
import { shipmentId } from "@wxtz/cloud";
import { startDoudianDigitalTwin } from "../../../../scripts/sim/doudianDigitalTwin.ts";
import { WorkstationAlertNotifier } from "../alertNotifier.ts";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver, type DoudianOpenApiTransport } from "../drivers/openApiDriver.ts";
import { buildExportTriggerScriptSnippet } from "../ego/exportCenterDriver.ts";
import { assertLiveDoudianWriteAllowed, redactSensitiveText, resolveEffectiveWriteStage, RiskForensicsStore } from "../ego/riskForensics.ts";
import { buildInPageRiskFetchSnippet } from "../ego/riskGuard.ts";
import { createEgoCliTransport } from "../egoDriver.ts";
import { parseDoudianOrderSearchListJson } from "../jsonParsers.ts";
import { createWorkstationServer } from "../server.ts";
import { loadDispatchCheckpoints, loadWorkstationState, saveDispatchCheckpoints, saveWorkstationState } from "../stateStore.ts";
import { WorkstationTaskQueue } from "../taskQueue.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import {
  createFakeEgoBin,
  makeCaptureByRoute,
  makeDeltaProbe,
  makeDispatchGroup,
  makeDraftSpec,
  makeGoodSnap,
  makeMockAdapter,
  makeMockCloud,
  makeSeededCloud,
  makeSubmitRes,
  makeTransport,
  withEngine,
  withTempDir,
  withTestBrowserLock,
  withWorkstationServer,
} from "./_helpers.ts";

const LOCAL_DB = "http://127.0.0.1:3880/wxtz-api";
const STAGING_DB = "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api";
const PROD_DB = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
const LIVE_DOUDIAN = "https://fxg.jinritemai.com";
const TWIN_DOUDIAN = "http://127.0.0.1:3905";

test("[A-F1] crash recovery treats non-ok getPackageList biz code as incomplete, fails closed on unresolved orders, and clears only resolved checkpoints", async () => {
  await withTempDir("wxtz-af1-wal-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "dispatch-wal.json");
    const submitCalls: string[][] = [];
    const group = makeDispatchGroup({
      weaverId: "usr_w1",
      weaverNo: "ZJ26101",
      orderIds: ["6948111111111111111", "6948111111111111112"],
    });

    // 1. ParcelCenter lag after pending_waybill_upload -> fail closed and keep checkpoint
    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      waybillRetryDelaysMs: [0],
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [group] }),
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          aftersales: { code: 0, data: { items: [] } },
          parcels: { code: 0, data: { list: [] } },
        }),
        async executeOnlinePostGroup({ input }) {
          submitCalls.push([...input.targetOrderIds]);
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD111", "YD222"]);
        },
      }),
    });

    await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(submitCalls.length, 1);
    assert.equal(loadDispatchCheckpoints(walPath)[0]?.status, "pending_waybill_upload");

    await assert.rejects(
      () => driver.executeDispatchWave({ mode: "full_auto" }),
      /unresolved|Fail-Closed|对账|WAL|未落库/i,
    );
    assert.equal(submitCalls.length, 1, "already-submitted orders must NEVER be double-shipped");
    assert.equal(loadDispatchCheckpoints(walPath).length, 1, "unresolved checkpoint must remain in WAL");

    // 2. Non-ok biz code (err_no !== 0) on getPackageList -> fail closed and keep checkpoint
    const bizErrDriver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { err_no: 10001, msg: "upstream error", data: { list: [] } },
        }),
      }),
    });
    await assert.rejects(
      () => bizErrDriver.executeDispatchWave({ mode: "full_auto" }),
      /错误|Fail-Closed|WAL|upstream/i,
    );
    assert.equal(loadDispatchCheckpoints(walPath).length, 1, "biz-error capture must keep WAL checkpoints");

    // 3. Partial resolution across 2 checkpoints -> clears resolved one, keeps unresolved one
    saveDispatchCheckpoints(walPath, [
      { weaverId: "usr_resolved", weaverNo: "ZJ26101", targetOrderIds: ["6948111111111111111"], status: "submitting", updatedAt: Date.now() },
      { weaverId: "usr_unresolved", weaverNo: "ZJ26102", targetOrderIds: ["6948111111111111999"], status: "submitting", updatedAt: Date.now() },
    ]);
    const partialDriver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: { code: 0, data: { list: [{ trackNo: "YD_FOUND_1", express: "yunda", collectTime: 1764210000, orderList: [{ orderId: "6948111111111111111" }] }] } },
        }),
      }),
    });
    await assert.rejects(() => partialDriver.executeDispatchWave({ mode: "full_auto" }), /Fail-Closed|未落库|WAL/i);
    const remaining = loadDispatchCheckpoints(walPath);
    assert.deepEqual(remaining.map((c) => c.weaverId), ["usr_unresolved"]);
  });
});

test("[A-F2] engine.stop() during Phase 1 aborts before Phase 3 submit in pipelined hook and egoDriver RPC/DOM paths", async () => {
  await withTempDir("wxtz-af2-abort-", async (tmpDir) => {
    // 1. Pipelined hook path stops wave and prevents Phase 3 submit
    let releasePhase1!: () => void;
    const phase1Barrier = new Promise<void>((r) => {
      releasePhase1 = r;
    });
    let phase1Started!: () => void;
    const phase1StartedP = new Promise<void>((r) => {
      phase1Started = r;
    });
    let phase3Submitted = 0;

    const walPath = path.join(tmpDir, "wal.json");
    const group = makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948111111111111111"] });
    const ws = createWorkstationServer({
      statePath: null,
      queuePath: null,
      dispatchCheckpointPath: walPath,
      incidentsDir: null,
      cloudClient: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [group] }),
        "admin.importDouyinLogistics": () => ({ shippedUpdated: 1 }),
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          phase1Started();
          await phase1Barrier;
          await beforeSubmitClick?.();
          phase3Submitted++;
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD999"]);
        },
      }),
    });

    try {
      const waveP = ws.engine.executeDispatchWave({ mode: "full_auto" });
      await phase1StartedP;
      ws.engine.stop();
      releasePhase1();
      const waveRes = await waveP;
      assert.equal(phase3Submitted, 0, "Phase 3 submit must NOT fire after engine.stop() during Phase 1");
      assert.equal(waveRes.dispatchedWeavers, 0);
      assert.equal(waveRes.blockedExceptions, 0);
      assert.equal(loadDispatchCheckpoints(walPath).length, 0, "aborted-before-submit weaver must not leave submitting WAL");
    } finally {
      await ws.closeTransport();
      ws.wsHub.closeAll();
    }

    // 2. Real createEgoCliTransport RPC and DOM paths abort before Phase 3 spawn
    for (const preferDirectRpc of [true, false]) {
      const logFile = path.join(tmpDir, `calls-${preferDirectRpc ? "rpc" : "dom"}.log`);
      const fakeBin = createFakeEgoBin(
        tmpDir,
        `ego-af2-${preferDirectRpc ? "rpc" : "dom"}`,
        `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (!out) return;
  const snap = { selectedOrderIds: ["6948111111111111111"], matchedAddressOptions: ["D1-ZJ26101-林姨"], duplicateAddressDetected: false, verifiedUniqueAddressCount: 1, selectedAddressText: "D1-ZJ26101-林姨", selectedCarrierText: "韵达快递", estimatedFreightFen: 420, perPackageFreightFen: [420], blockingAlerts: [], rowRefundedOrderIds: [] };
  if (s.includes("getPackageConfig")) {
    fs.appendFileSync(${JSON.stringify(logFile)}, "rpcPhase1\\n");
    fs.writeFileSync(out, JSON.stringify({ rpcReady: true, firstSnapshot: snap, secondSnapshot: snap, steps: [], bookingPayload: { address: {}, logistics_company_code: "yunda", shop_order_list: [{}], matchedShopOrderIds: ["6948111111111111111"] } }));
  } else if (s.includes("queryLiveBackend")) {
    fs.appendFileSync(${JSON.stringify(logFile)}, "domPhase1\\n");
    fs.writeFileSync(out, JSON.stringify({ firstSnapshot: snap, secondSnapshot: snap, steps: [], captchaDetected: false, authRedirected: false }));
  } else if (s.includes("create_online_send_track_nos_and_deliver_goods") || s.includes("submitButtonRegex")) {
    fs.appendFileSync(${JSON.stringify(logFile)}, "phase3\\n");
    fs.writeFileSync(out, JSON.stringify({ ok: true, submitted: true, bookRes: { ok: true, body: { code: 0 } }, cdpJsonBodies: [], scrapedTrackingNos: ["YD_SHOULD_NOT_HAPPEN"], steps: [] }));
  } else {
    fs.appendFileSync(${JSON.stringify(logFile)}, "finish\\n");
    fs.writeFileSync(out, JSON.stringify({ ok: true }));
  }
});
`,
      );
      let aborted = false;
      const transport = createEgoCliTransport({
        egoBinPath: fakeBin,
        persistentSession: false,
        doudianOrigin: TWIN_DOUDIAN,
        shouldAbort: () => aborted,
      });
      const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "D1-ZJ26101-林姨",
          targetOrderIds: [toOutboundDoudianOrderId("6948111111111111111")],
          primaryCarrier: "韵达快递",
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          knownRefundedOrderIds: [],
          mode: "full_auto",
          preferDirectRpc,
        },
        locators: loadEffectiveLocators().writers.onlinePost,
        lockToken,
        beforeSubmitClick: async () => {
          aborted = true;
        },
      }));
      assert.equal(res.submitted, false, `preferDirectRpc=${preferDirectRpc} must not submit on abort`);
      assert.equal(res.ambiguous ?? false, false, `preferDirectRpc=${preferDirectRpc} abort must not mark ambiguous`);
      assert.equal(res.ok, true);
      const phases = fs.readFileSync(logFile, "utf8").trim().split("\n");
      assert.deepEqual(phases, [preferDirectRpc ? "rpcPhase1" : "domPhase1", "finish"], `preferDirectRpc=${preferDirectRpc} must not invoke Phase 3 ego-browser`);
    }
  });
});

test("[A-F3] legacy staging URL fails closed to local in both engine and egoDriver without spawning ego-browser", async () => {
  const mixedSpec: DoudianListingDraftSpec = makeDraftSpec("TZ-TEST-01", {
    skus: [
      { specLabel: "测试款", skuCode: "TZ-TEST-01", priceFen: 5800, initialSafeStock: 5 },
      { specLabel: "正式款", skuCode: "TZ-SASA-01", priceFen: 5800, initialSafeStock: 5 },
    ],
  });

  await withEngine(
    {
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: STAGING_DB, cloudAdminToken: "tok" },
      adapterOverrides: {
        async createProductFromTemplate() {
          return { ok: true, driver: "ego_cdp", mode: "SaveDraft" };
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(
        () => engine.createProductFromTemplate(mixedSpec),
        /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      );
    },
  );

  await withTempDir("wxtz-af3-ego-", async (tmpDir) => {
    const spawnLog = path.join(tmpDir, "spawns.log");
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-browser",
      `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawned\\n");`,
    );
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LIVE_DOUDIAN,
      getCloudEndpointUrl: () => STAGING_DB,
      getCloudEnvStage: () => "local",
    });
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) =>
          transport.executeCloneListing({
            cloneUrl: "https://fxg.jinritemai.com/ffa/g/create",
            spec: mixedSpec,
            locators: loadEffectiveLocators().writers.productClone,
            lockToken,
          }),
        ),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.equal(fs.existsSync(spawnLog), false);
  });
});

test("[A-F4] resolveEffectiveWriteStage fails closed to local when cloudEndpointUrl is empty and createEgoCliTransport always enforces firewall", async () => {
  assert.equal(resolveEffectiveWriteStage({ cloudEndpointUrl: "" }), "local");
  assert.throws(
    () =>
      assertLiveDoudianWriteAllowed({
        cloudEndpointUrl: "",
        doudianOrigin: LIVE_DOUDIAN,
        action: "dispatch_submit",
      }),
    /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
  );

  await withTempDir("wxtz-af4-ego-", async (tmpDir) => {
    const spawnLog = path.join(tmpDir, "spawns.log");
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-browser",
      `const fs = require("node:fs"); fs.appendFileSync(${JSON.stringify(spawnLog)}, "spawned\\n");`,
    );
    const transport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: LIVE_DOUDIAN,
      getCloudEndpointUrl: () => "",
    });
    await assert.rejects(
      () =>
        withTestBrowserLock((lockToken) => transport.cancelOnlinePostPickup!({
          externalOrderId: toOutboundDoudianOrderId("6948123456789012345"),
          weaverNo: "ZJ26108",
          locators: loadEffectiveLocators().writers.onlinePost,
          lockToken,
        })),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.equal(fs.existsSync(spawnLog), false);
  });
});

test("[A-F5] doudian_openapi enforces OpenAPI baseUrl firewall, guards write address sync kinds while exempting verify_*, and wires setShouldAbort in server.ts", async () => {
  const openApiCalls: Array<{ method: string; param: Record<string, unknown> }> = [];
  const mockOpenApiTransport: DoudianOpenApiTransport = {
    async call<T>(method: string, paramJson: Record<string, unknown>): Promise<T> {
      openApiCalls.push({ method, param: paramJson });
      if (method === "address.list") return { addresses: [] } as T;
      return {} as T;
    },
  };
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ entity: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi" }, dispatch: { douyinHorizonDays: 5 } }),
    "admin.liveSafeStockPlan": () => ({ "TZ-SASA-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 } }),
    "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "local" }),
    "admin.listCatalogStudioAssets": () => ({
      styles: [{ _id: "TZ-SASA-01", doudianProductId: "3858030749064233873", autoSyncDoudianStock: true }],
      products: [{ skuCode: "TZ-SASA-01", priceFen: 5800 }],
    }),
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport: makeTransport(), cloud });
  const openApiDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport: mockOpenApiTransport,
    cloud,
    dispatchFallback: egoDriver,
  });
  const adapter = new SalesChannelAdapter({ activeDriver: "doudian_openapi", egoDriver, openApiDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    doudianOrigin: TWIN_DOUDIAN,
    initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", channelDriver: "doudian_openapi" },
  });

  try {
    // Write kind in prepareWeaverAddressSync must be blocked on local DB
    await assert.rejects(
      () =>
        engine.prepareWeaverAddressSync({
          kind: "prefill_new",
          weaverId: "usr_w1",
          weaverNo: "ZJ26108",
          alias: "D1-ZJ26108-林姨",
          contactPhone: "13800000000",
          province: "浙江省",
          city: "杭州市",
          detail: "测试路1号",
        }),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.equal(openApiCalls.filter((c) => c.method === "address.create").length, 0);

    // Read-only verify_* kind remains exempt from write firewall on local DB
    const verifyRes = await engine.prepareWeaverAddressSync({
      kind: "verify_delete_3locks",
      weaverNo: "ZJ26108",
      inFlightPackageCount: 0,
    });
    assert.equal(verifyRes.safeToDelete, false);

    // Loopback doudianOrigin must NOT exempt live OpenAPI stock writes on local DB
    await assert.rejects(
      () => engine.runSafeStockCruise(),
      /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
    );
    assert.equal(openApiCalls.filter((c) => c.method === "sku.syncStockBatch").length, 0);
  } finally {
    engine.dispose();
  }

  // Loopback OpenAPI baseUrl IS exempted as Digital Twin
  const twinOpenApiCalls: string[] = [];
  const twinOpenApiDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1", baseUrl: "http://127.0.0.1:3906" },
    transport: {
      async call<T>(method: string): Promise<T> {
        twinOpenApiCalls.push(method);
        return {} as T;
      },
    },
    cloud,
  });
  const twinEngine = new WorkstationAutopilotEngine({
    adapter: new SalesChannelAdapter({ activeDriver: "doudian_openapi", egoDriver, openApiDriver: twinOpenApiDriver }),
    egoDriver,
    cloud,
    doudianOrigin: LIVE_DOUDIAN,
    initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", channelDriver: "doudian_openapi" },
  });
  try {
    await twinEngine.runSafeStockCruise();
    assert.ok(twinOpenApiCalls.includes("sku.syncStockBatch"));
  } finally {
    twinEngine.dispose();
  }

  // server.ts wires openApiDriver.setShouldAbort so engine.stop() halts OpenAPI writes
  const origFetch = globalThis.fetch;
  const openApiSyncSkus: string[] = [];
  let wsRef: ReturnType<typeof createWorkstationServer> | undefined;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = String(input);
    if (u.includes("sku/syncStockBatch")) {
      const parsed = new URL(u);
      assert.equal(parsed.searchParams.has("param_json"), false, "param_json must be sent in POST body only, never duplicated in URL query string");
      const paramJson = JSON.parse(String(init?.body ?? "{}")) as { out_sku_id?: string };
      const sku = String(paramJson.out_sku_id ?? "");
      openApiSyncSkus.push(sku);
      if (sku === "TZ-SASA-01") wsRef?.engine.stop();
    }
    return new Response(JSON.stringify({ err_no: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const prodCloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ entity: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi" }, dispatch: { douyinHorizonDays: 5 } }),
    "admin.liveSafeStockPlan": () => ({
      "TZ-SASA-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 },
      "TZ-PAPA-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 },
    }),
    "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "prod" }),
    "admin.listCatalogStudioAssets": () => ({
      styles: [
        { _id: "TZ-SASA-01", doudianProductId: "3858030749064233873", autoSyncDoudianStock: true },
        { _id: "TZ-PAPA-01", doudianProductId: "3858030749064233874", autoSyncDoudianStock: true },
      ],
      products: [
        { skuCode: "TZ-SASA-01", priceFen: 5800 },
        { skuCode: "TZ-PAPA-01", priceFen: 5800 },
      ],
    }),
  });
  wsRef = createWorkstationServer({
    statePath: null,
    queuePath: null,
    dispatchCheckpointPath: null,
    incidentsDir: null,
    cloudClient: prodCloud,
    transport: makeTransport(),
    openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok", channelDriver: "doudian_openapi" },
  });
  try {
    await wsRef.engine.runSafeStockCruise();
    assert.deepEqual(openApiSyncSkus, ["TZ-SASA-01"]);
  } finally {
    globalThis.fetch = origFetch;
    await wsRef.closeTransport();
    wsRef.wsHub.closeAll();
  }
});

test("[A-F6] executeDispatchWave and createProductFromTemplate query admin.overview to resolve custom-domain non-prod stage and fail closed if overview fails", async () => {
  const CUSTOM_STAGING_URL = "https://pre-custom.example.com/wxtz-api";
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.overview": () => ({ envStage: "staging", currentMonthSalesFen: 0 }),
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w_formal", weaverNo: "ZJ26108" })],
        }),
      }),
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: CUSTOM_STAGING_URL, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      adapterOverrides: {
        async executeDispatchWave() {
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
        async createProductFromTemplate() {
          return { ok: true, driver: "ego_cdp", mode: "SaveDraft" };
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(
        () => engine.executeDispatchWave({ mode: "full_auto" }),
        /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      );
      await assert.rejects(
        () => engine.createProductFromTemplate(makeDraftSpec("TZ-SASA-01")),
        /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/,
      );
    },
  );

  // If admin.overview fails when resolvedCloudEnvStage is undefined, block the write
  let dispatchCalls = 0;
  let cloneCalls = 0;
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.overview": () => {
          throw new Error("OVERVIEW_UNAVAILABLE");
        },
      }),
      doudianOrigin: LIVE_DOUDIAN,
      initialConfig: { cloudEndpointUrl: CUSTOM_STAGING_URL, cloudAdminToken: "tok", autopilotMode: "full_auto" },
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
        async createProductFromTemplate() {
          cloneCalls++;
          return { ok: true, driver: "ego_cdp", mode: "SaveDraft" };
        },
      },
    },
    async ({ engine }) => {
      await assert.rejects(() => engine.executeDispatchWave({ mode: "full_auto" }), /OVERVIEW_UNAVAILABLE/);
      await assert.rejects(() => engine.createProductFromTemplate(makeDraftSpec("TZ-TEST-01")), /OVERVIEW_UNAVAILABLE/);
      assert.equal(dispatchCalls, 0);
      assert.equal(cloneCalls, 0);
    },
  );
});

test("[A-F7a] concurrent runDeltaProbe setting riskPaused aborts in-flight runSafeStockCruise on egoDriver and openApiDriver", async () => {
  let releaseSku1!: () => void;
  const sku1Barrier = new Promise<void>((r) => {
    releaseSku1 = r;
  });
  let sku1Started!: () => void;
  const sku1StartedP = new Promise<void>((r) => {
    sku1Started = r;
  });
  const writtenSkus: string[] = [];

  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ dispatch: { douyinHorizonDays: 5 } }),
        "admin.liveSafeStockPlan": () => ({
          "TZ-SASA-01": { readyStock: 1, craftCapacity: 1, totalSafeQty: 2 },
          "TZ-PAPA-01": { readyStock: 1, craftCapacity: 1, totalSafeQty: 2 },
        }),
        "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "prod" }),
        "admin.listCatalogStudioAssets": () => ({
          styles: [
            { _id: "TZ-SASA-01", doudianProductId: "3858030749064233873", autoSyncDoudianStock: true },
            { _id: "TZ-PAPA-01", doudianProductId: "3858030749064233874", autoSyncDoudianStock: true },
          ],
          products: [
            { skuCode: "TZ-SASA-01", priceFen: 5800 },
            { skuCode: "TZ-PAPA-01", priceFen: 5800 },
          ],
        }),
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          goods: {
            code: 0,
            data: {
              list: [
                { product_id: "3858030749064233873", out_product_id: "TZ-SASA-01", stock_num: 10 },
                { product_id: "3858030749064233874", out_product_id: "TZ-PAPA-01", stock_num: 10 },
              ],
            },
          },
        }),
        async runDeltaProbe() {
          return makeDeltaProbe({ ok: false, captchaDetected: true });
        },
        async executeStockDrawerUpdate({ skuCode, targetStock }) {
          writtenSkus.push(skuCode);
          if (skuCode === "TZ-SASA-01") {
            sku1Started();
            await sku1Barrier;
          }
          return { ok: true, skuCode, readbackStock: targetStock };
        },
      }),
      initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok" },
    },
    async ({ engine }) => {
      const cruiseP = engine.runSafeStockCruise();
      await sku1StartedP;
      await assert.rejects(() => engine.runDeltaProbe(), /工作站正忙/);
      (engine as unknown as { tripRisk: (k: "captcha", d: string) => void }).tripRisk("captcha", "mid-cruise captcha risk");
      assert.equal(engine.getSnapshot().riskPaused?.kind, "captcha");
      releaseSku1();
      await cruiseP;
      assert.deepEqual(writtenSkus, ["TZ-SASA-01"], "SKU 2 must NOT be written after riskPaused was tripped");
    },
  );

  // Also verify openApiDriver aborts remaining SKU writes when concurrent runDeltaProbe trips riskPaused
  let releaseOpenApiSku1!: () => void;
  const openApiBarrier = new Promise<void>((r) => {
    releaseOpenApiSku1 = r;
  });
  let openApiSku1Started!: () => void;
  const openApiSku1StartedP = new Promise<void>((r) => {
    openApiSku1Started = r;
  });
  const openApiWritten: string[] = [];
  const oaCloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ entity: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi" }, dispatch: { douyinHorizonDays: 5 } }),
    "admin.liveSafeStockPlan": () => ({
      "TZ-SASA-01": { readyStock: 1, craftCapacity: 1, totalSafeQty: 2 },
      "TZ-PAPA-01": { readyStock: 1, craftCapacity: 1, totalSafeQty: 2 },
    }),
    "admin.overview": () => ({ currentMonthSalesFen: 0, envStage: "prod" }),
    "admin.listCatalogStudioAssets": () => ({
      styles: [
        { _id: "TZ-SASA-01", doudianProductId: "3858030749064233873", autoSyncDoudianStock: true },
        { _id: "TZ-PAPA-01", doudianProductId: "3858030749064233874", autoSyncDoudianStock: true },
      ],
      products: [
        { skuCode: "TZ-SASA-01", priceFen: 5800 },
        { skuCode: "TZ-PAPA-01", priceFen: 5800 },
      ],
    }),
  });
  const oaEgoDriver = new DoudianEgoCdpDriver({
    cloud: oaCloud,
    transport: makeTransport({
      async runDeltaProbe() {
        return makeDeltaProbe({ ok: false, captchaDetected: true });
      },
    }),
  });
  const oaDriver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    cloud: oaCloud,
    transport: {
      async call<T>(method: string, paramJson: Record<string, unknown>): Promise<T> {
        if (method === "sku.syncStockBatch") {
          const sku = String(paramJson.out_sku_id ?? "");
          openApiWritten.push(sku);
          if (sku === "TZ-SASA-01") {
            openApiSku1Started();
            await openApiBarrier;
          }
        }
        return {} as T;
      },
    },
  });
  const oaEngine = new WorkstationAutopilotEngine({
    adapter: new SalesChannelAdapter({ activeDriver: "doudian_openapi", egoDriver: oaEgoDriver, openApiDriver: oaDriver }),
    egoDriver: oaEgoDriver,
    cloud: oaCloud,
    initialConfig: { cloudEndpointUrl: PROD_DB, cloudAdminToken: "tok", channelDriver: "doudian_openapi" },
  });
  try {
    const cruiseP = oaEngine.runSafeStockCruise();
    await openApiSku1StartedP;
    await assert.rejects(() => oaEngine.runDeltaProbe(), /工作站正忙/);
    (oaEngine as unknown as { tripRisk: (k: "captcha", d: string) => void }).tripRisk("captcha", "mid-cruise captcha risk");
    assert.equal(oaEngine.getSnapshot().riskPaused?.kind, "captcha");
    releaseOpenApiSku1();
    await cruiseP;
    assert.deepEqual(openApiWritten, ["TZ-SASA-01"], "openApiDriver SKU 2 must NOT be written after riskPaused was tripped");
  } finally {
    oaEngine.dispose();
  }
});

test("[A-F7b] Track B DOM executeOnlinePostGroup returns ok:false with CAPTCHA_REQUIRED or AUTH_EXPIRED when phase1 hits captcha/auth", async () => {
  await withTempDir("wxtz-af7b-dom-", async (tmpDir) => {
    for (const kind of ["captcha", "auth"] as const) {
      const fakeBin = createFakeEgoBin(
        tmpDir,
        `ego-browser-${kind}`,
        `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (!out) return;
  const snap = { selectedOrderIds: ["6948111111111111111"], matchedAddressOptions: ["D1-ZJ26101-林"], duplicateAddressDetected: false, verifiedUniqueAddressCount: 1, selectedAddressText: "D1-ZJ26101-林", selectedCarrierText: "韵达快递", estimatedFreightFen: 420, blockingAlerts: [${JSON.stringify(kind === "captcha" ? "DOM 双快照复核期间触发抖店安全验证" : "DOM 双快照复核期间抖店登录失效")}], rowRefundedOrderIds: [] };
  fs.writeFileSync(out, JSON.stringify({ firstSnapshot: snap, secondSnapshot: snap, steps: [], captchaDetected: ${kind === "captcha"}, authRedirected: ${kind === "auth"} }));
});
`,
      );
      const transport = createEgoCliTransport({
        egoBinPath: fakeBin,
        persistentSession: false,
        doudianOrigin: TWIN_DOUDIAN,
      });
      const res = await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "usr_w1",
          weaverNo: "ZJ26101",
          doudianAddressAlias: "D1-ZJ26101-林",
          targetOrderIds: [toOutboundDoudianOrderId("6948111111111111111")],
          primaryCarrier: "韵达快递",
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          knownRefundedOrderIds: [],
          mode: "full_auto",
          preferDirectRpc: false,
        },
        locators: loadEffectiveLocators().writers.onlinePost,
        lockToken,
      }));
      assert.equal(res.ok, false);
      assert.equal(res.submitted, false);
      assert.match(res.error ?? "", kind === "captcha" ? /CAPTCHA_REQUIRED/ : /AUTH_EXPIRED/);
    }
  });
});

test("[A-F8] stockDrawerWriter uses per-SKU stock from matched.skus and previewOnline single-SKU fallback applies only when SKU code is empty", async () => {
  const editedSkus: string[] = [];
  await withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(
    [{ productId: "P1", skuCode: "TZ-SASA-01", targetStock: 5, allowAutoIncrease: false }],
    {
      locators: loadEffectiveLocators(),
      lockToken,
      currentProducts: [
        {
          productId: "P1",
          title: "多规格商品",
          skuCode: "TZ-PARENT",
          marketPriceFen: 6800,
          discountPriceFen: 5800,
          stockNum: 100,
          presellType: 0,
          deliveryDelayDay: 0,
          checkStatus: 3,
          status: 0,
          skus: [
            { skuId: "s1", code: "TZ-SASA-01", stockNum: 2 },
            { skuId: "s2", code: "TZ-OTHER-02", stockNum: 98 },
          ],
        },
      ],
      transport: makeTransport({
        async executeStockDrawerUpdate({ skuCode, targetStock }) {
          editedSkus.push(skuCode);
          return { ok: true, skuCode, readbackStock: targetStock };
        },
      }),
    },
  ));
  assert.deepEqual(editedSkus, [], "TZ-SASA-01 actual stock is 2 < 5 with allowAutoIncrease=false; must NOT overwrite");

  const directWrites: string[] = [];
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({ goods: { code: 0, data: { list: [] } } }),
      async fetchProductSkuPreview(productId) {
        return {
          ok: true,
          productId,
          body: {
            code: 0,
            data: {
              product_id: productId,
              req_token: "tok_1",
              sku_lock_infos: {},
              spec_prices: [{ id: "sku_wrong", code: "TZ-OTHER-99", stock_num: 20, step_stock_num: 1, lock_stock_num: 0, sku_type: 0, spec_detail_ids: [1], price: 5800 }],
            },
          },
        };
      },
      async executeDirectStockUpdate(params) {
        directWrites.push(params.skuId);
        return { ok: true, skuCode: params.skuCode, productId: params.productId, readbackStock: params.targetStock };
      },
    }),
  });
  await driver.syncProductSafeStocks([{ productId: "3858030749064233873", skuCode: "TZ-SASA-01", targetStock: 5 }]);
  assert.deepEqual(directWrites, [], "must NOT overwrite SKU TZ-OTHER-99 when target skuCode is TZ-SASA-01");
});

test("[A-F9] partial-failure dispatch persists pending_waybill_upload WAL with waybills before calling admin.importDouyinLogistics", async () => {
  await withTempDir("wxtz-af9-wal-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "dispatch-wal.json");
    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({
          groups: [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948111111111111111", "6948111111111111112"] })],
        }),
        "admin.importDouyinLogistics": () => {
          throw new Error("TRANSIENT_CLOUD_TIMEOUT");
        },
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        capturePassiveJson: makeCaptureByRoute({ aftersales: { code: 0, data: { items: [] } } }),
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD_PARTIAL_1"], "韵达快递", {
            ok: false,
            capturedWaybills: [{ externalOrderId: "6948111111111111111", trackingNo: "YD_PARTIAL_1" }],
            error: "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：超区",
          });
        },
      }),
    });

    await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /TRANSIENT_CLOUD_TIMEOUT/);
    const cp = loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w1");
    assert.equal(cp?.status, "pending_waybill_upload");
    assert.deepEqual(cp?.waybills, [{ externalOrderId: "6948111111111111111", trackingNo: "YD_PARTIAL_1" }]);
  });
});

test("[B-B1] dryRunReset forces assist_fill mode past opts, forwards dryRunReset through dispatchWriter, and never submits in egoDriver", async () => {
  const calls: Array<{ mode: string; dryRunReset?: boolean }> = [];
  const groups = [makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26108", orderIds: ["6948123456789012345"] })];
  const cloud = makeMockCloud({
    "admin.listDoudianDispatchQueue": () => ({ groups }),
    "admin.importDouyinLogistics": () => ({}),
  });
  const transport = makeTransport({
    capturePassiveJson: makeCaptureByRoute({ aftersales: { data: { items: [] } }, parcels: { data: { list: [] } } }),
    async executeOnlinePostGroup({ input }) {
      calls.push({ mode: input.mode, dryRunReset: input.dryRunReset });
      if (input.mode === "assist_fill" || input.dryRunReset) {
        const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, input.primaryCarrier);
        return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, resetDone: true, capturedTrackingNos: [] };
      }
      return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD999000111"]);
    },
  });
  const egoDriver = new DoudianEgoCdpDriver({ transport, cloud, waybillRetryDelaysMs: [0] });
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver,
    cloud,
    doudianOrigin: LIVE_DOUDIAN,
    initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto", autoSkipBadAddress: true },
  });
  try {
    const res = await engine.executeDispatchWave({ mode: "full_auto", dryRunReset: true });
    assert.equal(res.dispatchedWeavers, 0);
    assert.deepEqual(calls, [{ mode: "assist_fill", dryRunReset: true }]);
  } finally {
    engine.dispose();
  }

  // Direct runDispatchWaveWriter forwards dryRunReset and forces assist_fill
  const writerCalls: Array<{ mode: string; dryRunReset?: boolean }> = [];
  await withTestBrowserLock((lockToken) => runDispatchWaveWriter(
    {
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          writerCalls.push({ mode: input.mode, dryRunReset: input.dryRunReset });
          const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, input.primaryCarrier);
          return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: false, resetDone: true, capturedTrackingNos: [] };
        },
      }),
      locators: loadEffectiveLocators(),
      lockToken,
      groups,
      liveRefundedOrderIds: [],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      interWeaverDelayMs: 0,
    },
    { mode: "full_auto", dryRunReset: true },
  ));
  assert.deepEqual(writerCalls, [{ mode: "assist_fill", dryRunReset: true }]);

  // Real egoDriver runs Track A RPC Phase 1 (skipping beforeSubmitClick + Phase 3 submit) and Track B DOM reset when preferDirectRpc: false
  await withTempDir("wxtz-bb1-ego-", async (tmpDir) => {
    let beforeSubmitCalled = false;
    const fakeBin = createFakeEgoBin(
      tmpDir,
      "ego-bb1",
      `
const fs = require("node:fs");
let s = ""; process.stdin.on("data", (c) => (s += c)); process.stdin.on("end", () => {
  const out = (s.match(/[^"'\\s]*wxtz-ego-res-[^"'\\s]*\\.json/) || [])[0];
  if (!out) return;
  const snap = { selectedOrderIds: ["6948123456789012345"], matchedAddressOptions: ["D1-ZJ26108-林姨"], duplicateAddressDetected: false, verifiedUniqueAddressCount: 1, selectedAddressText: "D1-ZJ26108-林姨", selectedCarrierText: "韵达快递", estimatedFreightFen: 420, blockingAlerts: [], rowRefundedOrderIds: [] };
  if (s.includes("create_online_send_track_nos_and_deliver_goods")) {
    fs.writeFileSync(out, JSON.stringify({ bookRes: { ok: true, body: { code: 0 } }, steps: ["unexpected_rpc_submit"] }));
  } else if (s.includes("getPackageConfig")) {
    fs.writeFileSync(out, JSON.stringify({
      rpcReady: true, firstSnapshot: snap, secondSnapshot: snap,
      bookingPayload: { address: {}, logistics_company_code: "yunda", shop_order_list: [{}], matchedShopOrderIds: ["6948123456789012345"] },
      steps: ["rpc_phase1_ok"],
    }));
  } else if (s.includes("queryLiveBackend")) {
    fs.writeFileSync(out, JSON.stringify({ firstSnapshot: snap, secondSnapshot: snap, steps: [], captchaDetected: false, authRedirected: false }));
  } else {
    const canReset = /if \\(INPUT\\.dryRunReset\\)|INPUT\\.mode === "assist_fill" && INPUT\\.dryRunReset/.test(s);
    const wouldSubmit = !canReset && /else if \\(INPUT\\.mode === "full_auto"\\)/.test(s);
    fs.writeFileSync(out, JSON.stringify({ ok: true, submitted: wouldSubmit, resetDone: canReset, cdpJsonBodies: [], scrapedTrackingNos: [], steps: [] }));
  }
});
`,
    );
    const cliTransport = createEgoCliTransport({
      egoBinPath: fakeBin,
      persistentSession: false,
      doudianOrigin: TWIN_DOUDIAN,
    });
    const baseInput = {
      weaverId: "usr_w1",
      weaverNo: "ZJ26108",
      doudianAddressAlias: "D1-ZJ26108-林姨",
      targetOrderIds: [toOutboundDoudianOrderId("6948123456789012345")],
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      knownRefundedOrderIds: [] as string[],
      mode: "full_auto" as const,
      dryRunReset: true,
    };
    const resRpc = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: baseInput,
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
      beforeSubmitClick: async () => { beforeSubmitCalled = true; },
    }));
    assert.equal(resRpc.ok, true);
    assert.equal((resRpc.steps ?? []).includes("rpc_phase1_ok"), true);
    assert.equal((resRpc.steps ?? []).includes("unexpected_rpc_submit"), false);
    assert.equal(beforeSubmitCalled, false);
    assert.equal(resRpc.submitted, false);
    assert.equal(resRpc.resetDone, true);

    const resDom = await withTestBrowserLock((lockToken) => cliTransport.executeOnlinePostGroup({
      input: { ...baseInput, preferDirectRpc: false },
      locators: loadEffectiveLocators().writers.onlinePost,
      lockToken,
      beforeSubmitClick: async () => { beforeSubmitCalled = true; },
    }));
    assert.equal(beforeSubmitCalled, false);
    assert.equal(resDom.submitted, false);
    assert.equal(resDom.resetDone, true);
  });
});

test("[C-1] executeDispatchWave throws on CAPTCHA_REQUIRED/AUTH_EXPIRED so runExclusive trips riskPaused and pauses TaskQueue", async () => {
  const blockedSnap = makeGoodSnap(["6948100000000001001"], "WV-01", "韵达快递", {
    selectedOrderIds: [],
    matchedAddressOptions: [],
    verifiedUniqueAddressCount: 0,
    selectedAddressText: "",
    selectedCarrierText: "",
    estimatedFreightFen: null,
    blockingAlerts: ["触发抖店安全验证，已中止直连发件"],
  });
  const transport = makeTransport({
    async queryAftersalesByOrderIds() {
      return {
        pageUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
        finalUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
        authRedirected: false,
        captchaDetected: false,
        responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { code: 0, data: { items: [], has_more: false } } }],
      };
    },
    async executeOnlinePostGroup() {
      return {
        ok: false,
        firstSnapshot: blockedSnap,
        secondSnapshot: blockedSnap,
        submitted: false,
        capturedTrackingNos: [],
        error: "CAPTCHA_REQUIRED: 触发抖店安全验证，已中止直连发件",
      };
    },
  });
  const cloud = makeMockCloud({
    "admin.listDoudianDispatchQueue": () => ({
      groups: [makeDispatchGroup({ weaverId: "w1", weaverNo: "WV-01", orderIds: ["6948100000000001001"] })],
    }),
  });
  await withTempDir("wxtz-c1-captcha-", async (tmpDir) => {
    const egoDriver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json") });
    const engine = new WorkstationAutopilotEngine({
      adapter: new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver }),
      egoDriver,
      cloud,
      doudianOrigin: TWIN_DOUDIAN,
      initialConfig: { cloudEndpointUrl: LOCAL_DB, cloudAdminToken: "tok", autopilotMode: "full_auto" },
    });
    const queue = new WorkstationTaskQueue({
      queuePath: null,
      executor: () => engine.executeDispatchWave({ mode: "full_auto" }),
    });

    try {
      queue.enqueue({ kind: "dispatch", payload: { mode: "full_auto" }, idempotencyKey: "k1" });
      const drainRes = await queue.drain();
      const snap = engine.getSnapshot();
      const qSnap = queue.getSnapshot();
      assert.equal(snap.riskPaused?.kind, "captcha");
      assert.equal(drainRes.breakerState, "paused_captcha");
      assert.equal(qSnap.counts.paused_captcha, 1);
    } finally {
      queue.dispose();
      engine.dispose();
    }
  });
});

test("[C-2] doubleSnapshotFailReason on CAPTCHA or AUTH_EXPIRED throws and halts wave without attempting next weaver", async () => {
  const calls: string[] = [];
  const locators = loadEffectiveLocators();
  const transport = makeTransport({
    async executeOnlinePostGroup({ input }) {
      calls.push(input.weaverNo);
      return {
        ok: false,
        firstSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, input.primaryCarrier),
        secondSnapshot: makeGoodSnap(input.targetOrderIds, input.weaverNo, input.primaryCarrier, {
          selectedOrderIds: [],
          blockingAlerts: ["二次快照期间触发抖店安全验证"],
        }),
        submitted: false,
        capturedTrackingNos: [],
      };
    },
  });

  await assert.rejects(
    () =>
      withTestBrowserLock((lockToken) => runDispatchWaveWriter(
        {
          transport,
          locators,
          lockToken,
          groups: [
            makeDispatchGroup({ weaverId: "w1", weaverNo: "WV-01", orderIds: ["6948100000000001001"] }),
            makeDispatchGroup({ weaverId: "w2", weaverNo: "WV-02", orderIds: ["6948100000000001002"] }),
          ],
          liveRefundedOrderIds: [],
          primaryCarrier: "韵达快递",
          fallbackCarrier: "中通快递",
          maxFreightFen: 600,
          interWeaverDelayMs: 0,
        },
        { mode: "full_auto" },
      )),
    /CAPTCHA_REQUIRED/,
  );
  assert.deepEqual(calls, ["WV-01"]);
});

function runInPageSnippet<T>(origin: string, code: string): Promise<T> {
  const win: Record<string, unknown> = {
    location: { href: `${origin}/ffa/morder/order/list`, origin, protocol: new URL(origin).protocol },
    setInterval, clearInterval, setTimeout,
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
    Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return vm.runInContext(`(async () => {\n${code}\n})()`, ctx) as Promise<T>;
}

test("[C-3] buildInPageRiskFetchSnippet appends to window.__wxtzRateLimiterDelta and drain resets it so reconcileInPageDelta keeps every slot", async () => {
  await withTempDir("wxtz-c3-rate-desync-", async (tmpDir) => {
    const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: 0 });
    const hitsLog = path.join(tmpDir, "hits.jsonl");
    try {
      await fetch(`${twin.origin}/__chaos/config`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoWaf: { enabled: true, maxReqPer10s: 3, maxReqPer60s: 25, maxHeavyGoodsPer60s: 4, crossEndpointContagionMs: 180_000 } }),
      });

      const fakeBin = createFakeEgoBin(tmpDir, "fake-ego-c3.mjs", `
import fs from "node:fs";
import vm from "node:vm";
let src = "";
process.stdin.setEncoding("utf8");
for await (const c of process.stdin) src += c;
const stateFile = ${JSON.stringify(path.join(tmpDir, "page-state.json"))};
const saved = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {};
const pageWindow = {
  location: { href: ${JSON.stringify(twin.origin + "/ffa/morder/logistics/online-post")}, origin: ${JSON.stringify(twin.origin)}, protocol: "http:" },
  setInterval, clearInterval, setTimeout,
  getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
  fetch: async (u, init = {}) => {
    const abs = new URL(String(u), ${JSON.stringify(twin.origin)});
    fs.appendFileSync(${JSON.stringify(hitsLog)}, JSON.stringify({ ts: Date.now(), path: abs.pathname }) + "\\n");
    const { credentials: _c, ...rest } = init ?? {};
    return fetch(abs, rest);
  },
};
const _stealthSym = Symbol.for("app.net.state.v1");
if (saved.delta || saved.limiter || saved.flightLog) {
  pageWindow[_stealthSym] = {
    rateLimiter: saved.limiter || null,
    rateLimiterDelta: saved.delta || { timestamps: [], heavyTimestamps: [] },
    flightLog: saved.flightLog || [],
  };
}

const mkEl = (text, opts = {}) => ({
  tagName: opts.tagName || "DIV",
  textContent: text,
  innerText: text,
  className: opts.className || "",
  disabled: false,
  checked: Boolean(opts.checked),
  value: opts.value || "",
  style: {},
  getAttribute: (k) => (opts.attrs && opts.attrs[k]) || null,
  getBoundingClientRect: () => ({ width: 100, height: 30, left: 10, top: 10 }),
  scrollIntoView() {},
  focus() {},
  click() { if (opts.onClick) opts.onClick(); },
  dispatchEvent() {},
  closest() { return null; },
  querySelector(sel) { return (opts.children && opts.children[sel]) || null; },
  querySelectorAll(sel) { return (opts.all && opts.all[sel]) || []; },
});

const orderRow = mkEl("6948100000000001001 韵达快递 物流费: ¥3.50", {
  attrs: { "data-row-key": "6948100000000001001" },
  children: { "input[type='checkbox']": mkEl("", { tagName: "INPUT", checked: true }) },
});
const carrierEl = mkEl("韵达快递 ¥3.50", { className: "expressCardActive" });
const submitBtn = mkEl("寄件并发货", {
  tagName: "BUTTON",
  onClick() {
    void pageWindow.fetch("/api/order/create_online_send_track_nos_and_deliver_goods", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
  },
});
const addrSel = mkEl("WV-HN-001 王大姐", { tagName: "SELECT" });
addrSel.options = [{ textContent: "WV-HN-001 王大姐", value: "addr_1" }];
addrSel.selectedOptions = [addrSel.options[0]];
const drawer = mkEl("发货地址 WV-HN-001 王大姐 发货物流商 韵达快递 预估总报价 ¥3.50 寄件并发货 6948100000000001001", {
  all: {
    "tbody tr, [class*='order-item'], [class*='row']": [orderRow],
    "tbody tr": [orderRow],
    "[class*='expressCard__'], [class*='express-card'], [class*='carrier'], [role='radio']": [carrierEl],
    "[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i], [aria-checked='true']": [carrierEl],
    "button, [role='button']": [submitBtn],
  },
  children: {
    "[class*='sender'] select, [class*='address'] select": addrSel,
    "[class*='expressCardActive' i], [class*='express'][class*='active' i], [class*='carrier'][class*='selected' i]": carrierEl,
  },
});

const fakeDoc = {
  readyState: "complete",
  body: { innerText: "" },
  dispatchEvent() {},
  querySelector(sel) { return (sel.includes("order_id") || sel.includes("单号")) ? mkEl("", { tagName: "INPUT" }) : null; },
  querySelectorAll(sel) {
    if (sel.includes("drawer") || sel.includes("dialog")) return [drawer];
    if (sel.includes("tbody tr")) return [orderRow];
    if (sel.includes("button")) return [submitBtn];
    if (sel.includes("-message-success")) return [mkEl("寄件成功")];
    return [];
  },
};

class FakeHTMLElement {}
class FakeHTMLInputElement extends FakeHTMLElement {}
class FakeHTMLTextAreaElement extends FakeHTMLElement {}
pageWindow.HTMLInputElement = FakeHTMLInputElement;
pageWindow.HTMLTextAreaElement = FakeHTMLTextAreaElement;
const pageCtx = vm.createContext({
  window: pageWindow, document: fakeDoc, location: pageWindow.location,
  localStorage: { getItem: () => null, setItem() {} },
  HTMLElement: FakeHTMLElement, HTMLInputElement: FakeHTMLInputElement, HTMLTextAreaElement: FakeHTMLTextAreaElement,
  Event: class { constructor(t) { this.type = t; } },
  KeyboardEvent: class { constructor(t) { this.type = t; } },
  MouseEvent: class { constructor(t) { this.type = t; } },
  getComputedStyle: pageWindow.getComputedStyle,
  Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
});

const page = {
  label: "p1",
  async evaluate(fn, arg) { return vm.runInContext("(" + fn.toString() + ")(" + JSON.stringify(arg) + ")", pageCtx); },
  async goto() {},
  async cdp() {},
  async events() { return []; },
  async url() { return pageWindow.location.href; },
};
const task = { async pages() { return [page]; }, async finish() {} };
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const cleaned = src.replace(/const fs = await import\\("node:fs"\\);/, "");
const fn = new AsyncFunction("fs", "listTaskSpaces", "taskSpace", "claimTaskSpace", "takeOverTaskSpace", cleaned);
await fn(fs, async () => [{ name: "wxtz-c3-test", id: "1", ownership: "agent" }], async () => task, async () => task, async () => task);

const _stOut = pageWindow[Symbol.for("app.net.state.v1")] || {};
fs.writeFileSync(stateFile, JSON.stringify({
  delta: _stOut.rateLimiterDelta ?? pageWindow.__wxtzRateLimiterDelta,
  limiter: _stOut.rateLimiter ?? pageWindow.__wxtzRateLimiter,
  flightLog: _stOut.flightLog ?? pageWindow.__wxtzFlightLog,
}));
`);

      const transport = createEgoCliTransport({
        egoBinPath: fakeBin,
        spaceName: "wxtz-c3-test",
        doudianOrigin: twin.origin,
        rateBudget: { maxPer10s: 3, maxPer60s: 25, maxHeavyGoodsPer60s: 4 },
      });
      await withTestBrowserLock((lockToken) => transport.executeOnlinePostGroup({
        input: {
          weaverId: "w1", weaverNo: "WV-HN-001", doudianAddressAlias: "WV-HN-001",
          targetOrderIds: [toOutboundDoudianOrderId("6948100000000001001")],
          primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600,
          knownRefundedOrderIds: [], mode: "full_auto", preferDirectRpc: false,
        },
        locators: loadEffectiveLocators().writers.onlinePost,
        lockToken,
      }));

      const preview = await transport.fetchProductSkuPreview!("3858030749064233873");
      const hits = fs.readFileSync(hitsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ts: number; path: string });
      assert.equal(hits.length, 4);
      assert.equal(preview.captchaDetected, false, `fetchProductSkuPreview tripped Auto-WAF: ${JSON.stringify(preview)}`);
      const savedState = JSON.parse(fs.readFileSync(path.join(tmpDir, "page-state.json"), "utf8")) as { delta?: { timestamps?: number[]; heavyTimestamps?: number[] } };
      assert.deepEqual(savedState.delta?.timestamps ?? [], [], "drained delta timestamps must be reset");
      assert.deepEqual(savedState.delta?.heavyTimestamps ?? [], [], "drained delta heavyTimestamps must be reset");
    } finally {
      await twin.close();
    }
  });
});

test("[C-4] getWxtzRateLimiterState takes union of localStorage and WXTZ_RATE_SEED timestamps and heavyTimestamps", async () => {
  const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: 0 });
  try {
    await fetch(`${twin.origin}/__chaos/config`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ autoWaf: { enabled: true, maxReqPer10s: 4, maxReqPer60s: 25, maxHeavyGoodsPer60s: 4, crossEndpointContagionMs: 180_000 } }),
    });

    const now = Date.now();
    const storedArr = [now - 200, now - 150];
    const seedArr = [now - 50, now - 150];
    const storedHeavy = [now - 300, now - 250];
    const seedHeavy = [now - 100, now - 250];

    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${twin.origin}/api/order/tabcnt`);
      assert.equal(r.status, 200);
    }

    const snippet = buildInPageRiskFetchSnippet({
      maxPer10s: 4, maxPer60s: 25, maxHeavyGoodsPer60s: 4,
      initialTimestamps: seedArr,
      initialHeavyTimestamps: seedHeavy,
    });

    const win: Record<string, unknown> = {
      location: { href: `${twin.origin}/ffa/morder/order/list`, origin: twin.origin, protocol: "http:" },
      setInterval, clearInterval, setTimeout,
      getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
      fetch: (u: string, init: Record<string, unknown> = {}) => {
        const { credentials: _c, ...rest } = init ?? {};
        return fetch(new URL(String(u), twin.origin), rest as RequestInit);
      },
    };
    const fakeStorage = {
      data: { __wxtz_rate_limiter_v1: JSON.stringify({ timestamps: storedArr, heavyTimestamps: storedHeavy }) } as Record<string, string>,
      getItem(k: string) { return this.data[k] ?? null; },
      setItem(k: string, v: string) { this.data[k] = v; },
    };
    const ctx = vm.createContext({
      window: win, document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } },
      location: win.location, localStorage: fakeStorage, HTMLElement: class {}, getComputedStyle: win.getComputedStyle,
      Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
    });

    const res = await vm.runInContext(`(async () => {\n${snippet}\nconst initSt = _getNetRateState();\nconst initialTimestamps = initSt.timestamps.slice();\nconst initialHeavyTimestamps = initSt.heavyTimestamps.slice();\nconst r1 = await safeFetchJson("/api/order/tabcnt");\nconst r2 = await safeFetchJson("/api/order/tabcnt");\nreturn { initialTimestamps, initialHeavyTimestamps, r1, r2 };\n})()`, ctx) as {
      initialTimestamps: number[];
      initialHeavyTimestamps: number[];
      r1: { ok: boolean; captchaDetected: boolean };
      r2: { ok: boolean; captchaDetected: boolean };
    };

    assert.deepEqual([...res.initialTimestamps], [now - 200, now - 150, now - 50]);
    assert.deepEqual([...res.initialHeavyTimestamps], [now - 300, now - 250, now - 100]);
    assert.equal(res.r2.captchaDetected, false, `Auto-WAF tripped because seed timestamp was dropped: ${JSON.stringify(res.r2)}`);
  } finally {
    await twin.close();
  }
});

test("[C-5] safeFetchJson classifies 401/429/captcha on /common/index/index during CSRF refresh instead of falling through to ok:true", async () => {
  for (const mode of ["auth_401", "captcha_429", "captcha_biz"] as const) {
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/common/index/index") {
        if (mode === "auth_401") {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 10008, msg: "请先登录" }));
        } else if (mode === "captcha_429") {
          res.writeHead(429, { "content-type": "application/json", "bdturing-verify": JSON.stringify({ subtype: "slide" }) });
          res.end(JSON.stringify({ code: 400012, msg: "请完成安全验证" }));
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 400012, msg: "请完成安全验证" }));
        }
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 10010, msg: "token expired" }));
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as { port: number }).port;
      const origin = `http://127.0.0.1:${port}`;
      const snippet = buildInPageRiskFetchSnippet();
      const out = await runInPageSnippet<{ ok: boolean; authRedirected: boolean; captchaDetected: boolean }>(
        origin,
        `${snippet}\nreturn await safeFetchJson("/api/order/create_online_send_track_nos_and_deliver_goods", { method: "POST" });`,
      );
      assert.equal(out.ok, false);
      if (mode === "auth_401") {
        assert.equal(out.authRedirected, true, `Expected authRedirected=true on 401 CSRF refresh, got ${JSON.stringify(out)}`);
      } else {
        assert.equal(out.captchaDetected, true, `Expected captchaDetected=true on ${mode} CSRF refresh, got ${JSON.stringify(out)}`);
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }
});

test("[C-6] safeFetchJson respects remaining timeoutMs across slow resp.text() and CSRF refresh", async () => {
  // 1. Slow CSRF refresh
  const csrfSrv = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (url.pathname === "/common/index/index") {
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ code: 0, data: { token: "fresh_tok" } }));
        }
      }, 600);
      req.on("close", () => clearTimeout(t));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: 10010, msg: "token expired" }));
  });
  await new Promise<void>((r) => csrfSrv.listen(0, "127.0.0.1", r));
  try {
    const port = (csrfSrv.address() as { port: number }).port;
    const snippet = buildInPageRiskFetchSnippet();
    const t0 = Date.now();
    const out = await runInPageSnippet<{ ok: boolean; reason?: string }>(
      `http://127.0.0.1:${port}`,
      `${snippet}\nreturn await safeFetchJson("/api/test", { method: "POST" }, 120);`,
    );
    const elapsed = Date.now() - t0;
    const maxElapsedMs = process.env.CI ? 2_000 : 400;
    assert.ok(elapsed < maxElapsedMs && out.reason === "fetch_timeout", `Expected CSRF refresh timeout within budget, waited ${elapsed}ms: ${JSON.stringify(out)}`);
  } finally {
    await new Promise<void>((r) => csrfSrv.close(() => r()));
  }

  // 2. Slow resp.text() body after headers arrive
  const bodySrv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"code":0,');
    const t = setTimeout(() => {
      if (!res.writableEnded) res.end('"data":{}}');
    }, 600);
    req.on("close", () => clearTimeout(t));
  });
  await new Promise<void>((r) => bodySrv.listen(0, "127.0.0.1", r));
  try {
    const port = (bodySrv.address() as { port: number }).port;
    const snippet = buildInPageRiskFetchSnippet();
    const t0 = Date.now();
    const out = await runInPageSnippet<{ ok: boolean; reason?: string }>(
      `http://127.0.0.1:${port}`,
      `${snippet}\nreturn await safeFetchJson("/api/test", { method: "GET" }, 120);`,
    );
    const elapsed = Date.now() - t0;
    const maxElapsedMs = process.env.CI ? 2_000 : 400;
    assert.ok(elapsed < maxElapsedMs && out.reason === "fetch_timeout", `Expected resp.text() timeout within budget, waited ${elapsed}ms: ${JSON.stringify(out)}`);
  } finally {
    await new Promise<void>((r) => bodySrv.close(() => r()));
  }
});

test("[C-7] safeFetchBinary returns needs_human_verify/auth_expired on login HTML and failed on any other text/html", async () => {
  for (const mode of ["login_html", "generic_html"] as const) {
    const srv = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      if (url.pathname === "/order/torder/checkIsAllowExport") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { is_allow: true } }));
      } else if (url.pathname === "/order/torder/export") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { task_id: "t_1" } }));
      } else if (url.pathname === "/order/torder/queryDownloadStatus") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: [{ task_id: "t_1", status: 2 }] }));
      } else if (url.pathname === "/order/torder/exportHistory/downloadfile" && !url.searchParams.has("file_name")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 0, data: { file_name: "orders_t_1.csv" } }));
      } else if (url.pathname === "/order/torder/exportHistory/downloadfile") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(
          mode === "login_html"
            ? "<!DOCTYPE html><html><head><title>商家登录 - 抖店</title></head><body><h1>请先登录抖店商家后台</h1></body></html>"
            : "<!DOCTYPE html><html><head><title>系统维护</title></head><body><h1>服务暂时不可用</h1></body></html>",
        );
      }
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const port = (srv.address() as { port: number }).port;
      const origin = `http://127.0.0.1:${port}`;
      const nowSec = Math.floor(Date.now() / 1000);
      const snippet = buildExportTriggerScriptSnippet({
        reportKind: "orders", startSec: nowSec - 3600, endSec: nowSec, saveDir: "/tmp/x",
      });
      const out = await runInPageSnippet<{ ok: boolean; status: string; verifyType?: string; fileBase64?: string }>(origin, `return await ${snippet};`);
      assert.equal(out.ok, false);
      assert.equal(out.fileBase64, undefined);
      if (mode === "login_html") {
        assert.equal(out.status, "needs_human_verify");
        assert.equal(out.verifyType, "auth_expired");
      } else {
        assert.equal(out.status, "failed");
      }
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }
});

test("[C-8] setRiskPause and stateStore.sanitizeRiskPaused redact riskPaused.reason and sanitize exportPageUrl on load and save", async () => {
  await withTempDir("wxtz-c8-riskpaused-", async (dir) => {
    const statePath = path.join(dir, "workstation-state.json");
    const secretUrl = "https://fxg.jinritemai.com/api/x?__token=tok_LEAK_999&tel=13812345678";
    const secretCookie = "Cookie: sid_tt=sid_LEAK_888";
    const dirtyExportUrl = "https://fxg.jinritemai.com/ffa/morder/order/export?__token=tok_EXPORT_SECRET&tel=13812345678&tab=1";
    await withWorkstationServer({
      statePath,
      incidentsDir: path.join(dir, "risk-incidents"),
      dispatchCheckpointPath: null,
      doudianOrigin: TWIN_DOUDIAN,
      initialConfig: { cloudEndpointUrl: LOCAL_DB },
      transport: makeTransport({
        async runDeltaProbe() { return makeDeltaProbe(); },
        async capturePassiveJson() {
          throw new Error(`CAPTCHA_REQUIRED: ${secretUrl} ${secretCookie}`);
        },
        async triggerExportReport() {
          return {
            ok: false,
            reportKind: "orders",
            status: "needs_human_verify",
            verifyType: "captcha",
            exportPageUrl: dirtyExportUrl,
            reason: `导出验证失败: ${secretUrl} ${secretCookie}`,
          };
        },
      }),
    }, async ({ ws, req }) => {
      await ws.engine.triggerExportAndIngest("orders");
      const res = await req("/api/workstation/status");
      assert.equal(res.status, 200);
      const json = (await res.json()) as { data: { riskPaused?: { reason?: string; exportPageUrl?: string } } };
      const statusReason = json.data.riskPaused?.reason ?? "";
      const statusExportUrl = json.data.riskPaused?.exportPageUrl ?? "";
      const diskState = loadWorkstationState(statePath);
      const diskReason = diskState.riskPaused?.reason ?? "";
      const diskExportUrl = diskState.riskPaused?.exportPageUrl ?? "";

      assert.match(statusExportUrl, /^https:\/\/fxg\.jinritemai\.com\/ffa\/morder\/order\/export/);
      assert.equal(statusExportUrl.includes("tab=1"), true);
      for (const secret of ["tok_LEAK_999", "tok_EXPORT_SECRET", "13812345678", "sid_LEAK_888"]) {
        assert.equal(statusReason.includes(secret), false, `status riskPaused.reason leaked ${secret}: ${statusReason}`);
        assert.equal(diskReason.includes(secret), false, `disk riskPaused.reason leaked ${secret}: ${diskReason}`);
        assert.equal(statusExportUrl.includes(secret), false, `status exportPageUrl leaked ${secret}: ${statusExportUrl}`);
        assert.equal(diskExportUrl.includes(secret), false, `disk exportPageUrl leaked ${secret}: ${diskExportUrl}`);
      }

      // Direct save & load through stateStore also sanitizes dirty persisted riskPaused
      const manualPath = path.join(dir, "manual-state.json");
      saveWorkstationState(manualPath, {
        riskPaused: {
          kind: "captcha",
          reason: `dirty ${secretUrl} ${secretCookie}`,
          exportPageUrl: dirtyExportUrl,
          pausedAt: Date.now(),
        },
      });
      const rawSaved = fs.readFileSync(manualPath, "utf8");
      const reloaded = loadWorkstationState(manualPath);
      for (const secret of ["tok_LEAK_999", "tok_EXPORT_SECRET", "13812345678", "sid_LEAK_888"]) {
        assert.equal(rawSaved.includes(secret), false, `saved state leaked ${secret}`);
        assert.equal((reloaded.riskPaused?.reason ?? "").includes(secret), false);
        assert.equal((reloaded.riskPaused?.exportPageUrl ?? "").includes(secret), false);
      }

      // Tampered on-disk JSON is also sanitized on load
      fs.writeFileSync(manualPath, JSON.stringify({
        riskPaused: {
          kind: "auth_expired",
          reason: "auth failed Cookie: sid_tt=sid_LEAK_888",
          exportPageUrl: dirtyExportUrl,
          pausedAt: Date.now(),
        },
      }));
      const fromTampered = loadWorkstationState(manualPath);
      assert.equal((fromTampered.riskPaused?.reason ?? "").includes("sid_LEAK_888"), false);
      assert.equal((fromTampered.riskPaused?.exportPageUrl ?? "").includes("tok_EXPORT_SECRET"), false);
      assert.equal((fromTampered.riskPaused?.exportPageUrl ?? "").includes("13812345678"), false);
    });
  });
});

test("[C-9] redactSensitiveText covers JSON cookies, HttpOnly cookies, Basic Auth, bare csrf=, and city+district+road addresses", async () => {
  const cases: Array<[string, string]> = [
    ['{"cookie":"sessionid=sess_A; s_v_web_id=verify_LEAK_COOKIE_123"}', "verify_LEAK_COOKIE_123"],
    ["Cookie: sessionid=sess_A; HttpOnly; Path=/; s_v_web_id=verify_LEAK_COOKIE_456", "verify_LEAK_COOKIE_456"],
    ["Authorization: Basic dXNlcjpzZWNyZXRfY3JlZHM=", "dXNlcjpzZWNyZXRfY3JlZHM="],
    ["csrf=LEAK_CSRF_987", "LEAK_CSRF_987"],
    ["收件地址：杭州市西湖区文三路", "杭州市西湖区文三路"],
  ];

  await withTempDir("wxtz-c9-redact-", async (dir) => {
    const store = new RiskForensicsStore({ incidentsDir: dir });
    const sentBodies: string[] = [];
    const notifier = new WorkstationAlertNotifier({
      cooldownMs: 0,
      fetchImpl: async (_url, init) => {
        sentBodies.push(String(init?.body ?? ""));
        return new Response("ok", { status: 200 });
      },
    });

    const leaks: string[] = [];
    for (const [raw, secret] of cases) {
      const redacted = redactSensitiveText(raw);
      store.recordIncident({
        kind: "captcha",
        reason: raw,
        triggerPhase: "dispatching",
        recentLogs: [{ ts: Date.now(), level: "error", text: raw }],
        config: {},
      });
      await notifier.send({
        webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-hook",
        kind: "test_leak",
        severity: "critical",
        title: "风控告警",
        message: raw,
        bypassCooldown: true,
      });
      if (redacted.includes(secret)) leaks.push(`redactSensitiveText(${secret})`);
    }
    const diskFiles = fs.readdirSync(dir, { recursive: true })
      .map((f) => path.join(dir, String(f)))
      .filter((p) => fs.statSync(p).isFile() && p.endsWith(".json"));
    const diskAll = diskFiles.map((p) => fs.readFileSync(p, "utf8")).join("\n");
    const webhookAll = sentBodies.join("\n");
    for (const [, secret] of cases) {
      if (diskAll.includes(secret)) leaks.push(`diskIncident(${secret})`);
      if (webhookAll.includes(secret)) leaks.push(`alertWebhook(${secret})`);
    }
    assert.deepEqual(leaks, [], `Leaked secrets into forensics/alerts: ${leaks.join(", ")}`);
  });
});

test("[C-10] in-page redactInPageValue masks wxtzrt_ tokens, Bearer, and nested key=value secrets inside next=/redirect=", async () => {
  const snippet = buildInPageRiskFetchSnippet();
  const win: Record<string, unknown> = {
    location: {
      href: "https://fxg.jinritemai.com/ffa/morder/order/list?next=https%3A%2F%2Ffxg.jinritemai.com%2F%3F__token%3Dtok_NEXT_LEAK_777&redirect=https%3A%2F%2Ffxg.jinritemai.com%2F%3Fcsrf%3Dcsrf_REDIR_555",
      origin: "https://fxg.jinritemai.com",
      protocol: "https:",
    },
    setInterval, clearInterval, setTimeout,
    getComputedStyle: () => ({ display: "block", visibility: "visible", opacity: "1" }),
    fetch: async () => new Response(JSON.stringify({ code: 400012 }), { status: 200, headers: { "content-type": "application/json" } }),
  };
  const ctx = vm.createContext({
    window: win, document: { readyState: "complete", querySelectorAll: () => [], querySelector: () => null, body: { innerText: "" } },
    location: win.location, localStorage: { getItem: () => null, setItem() {} }, HTMLElement: class {},
    getComputedStyle: win.getComputedStyle, Headers, AbortController, TextDecoder, URL, URLSearchParams, btoa, atob, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  const out = await vm.runInContext(
    `(async () => {\n${snippet}\nreturn await safeFetchJson("/api/x?extra=wxtzrt_LEAK_RT_999&auth=Bearer+tok_BEARER_333&next=" + encodeURIComponent("https://fxg.jinritemai.com/?__token=tok_URL_LEAK_888&token=tok_INNER_111"));\n})()`,
    ctx,
  ) as { triggerPath?: string; pageUrl?: string; flightLog?: Array<{ path: string }> };
  const _stLog = (win as any)[Symbol.for("app.net.state.v1")]?.flightLog ?? win.__wxtzFlightLog;
  const blob = JSON.stringify({ out, log: _stLog });
  for (const secret of ["tok_NEXT_LEAK_777", "csrf_REDIR_555", "wxtzrt_LEAK_RT_999", "tok_BEARER_333", "tok_URL_LEAK_888", "tok_INNER_111"]) {
    assert.equal(blob.includes(secret), false, `in-page flight log / triggerPath leaked ${secret}: ${blob}`);
  }
});

// ============================================================================
// Wave 3: State, Concurrency & Boundaries (B-B2..B-B10, D-1..D-5)
// ============================================================================

test("[B-B2] engine.stop() persists autopilotEnabled=false across server restart", async () => {
  await withTempDir("wxtz-bb2-stop-persist-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const queuePath = path.join(tmpDir, "queue.json");
    const walPath = path.join(tmpDir, "wal.json");
    const incidentsDir = path.join(tmpDir, "incidents");

    const ws1 = createWorkstationServer({
      statePath,
      queuePath,
      dispatchCheckpointPath: walPath,
      incidentsDir,
      transport: makeTransport(),
      cloudClient: makeMockCloud({}),
      workstationToken: "ws_tok_bb2",
    });
    await new Promise<void>((r) => ws1.server.listen(0, "127.0.0.1", () => r()));
    const port1 = (ws1.server.address() as { port: number }).port;
    try {
      const cfgRes = await fetch(`http://127.0.0.1:${port1}/api/workstation/config`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-workstation-token": "ws_tok_bb2" },
        body: JSON.stringify({ autopilotEnabled: true }),
      });
      assert.equal(cfgRes.status, 200);

      const stopRes = await fetch(`http://127.0.0.1:${port1}/api/workstation/stop`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-workstation-token": "ws_tok_bb2" },
        body: "{}",
      });
      assert.equal(stopRes.status, 200);
      assert.equal(ws1.engine.getSnapshot().config.autopilotEnabled, false);
    } finally {
      await ws1.closeTransport();
      ws1.wsHub.closeAll();
      await new Promise<void>((r) => ws1.server.close(() => r()));
    }

    const ws2 = createWorkstationServer({
      statePath,
      queuePath,
      dispatchCheckpointPath: walPath,
      incidentsDir,
      transport: makeTransport(),
      cloudClient: makeMockCloud({}),
      workstationToken: "ws_tok_bb2",
    });
    try {
      assert.equal(
        ws2.engine.getSnapshot().config.autopilotEnabled,
        false,
        `Persisted disk config still had autopilotEnabled=${String(loadWorkstationState(statePath).config?.autopilotEnabled)}`,
      );
    } finally {
      await ws2.closeTransport();
      ws2.wsHub.closeAll();
    }
  });
});

test("[B-B3] runOrdersAndStockCruise suppresses onIdle between phases and fires onIdle exactly once on every exit path", async () => {
  let releasePull!: () => void;
  const pullGate = new Promise<void>((r) => (releasePull = r));
  let pullStarted!: () => void;
  const pullStartedP = new Promise<void>((r) => (pullStarted = r));

  await withWorkstationServer(
    {
      initialConfig: { enableAutoStockCruise: true, autoCancelUnpickedRefunds: false, cloudAdminToken: "tok" },
      cloudClient: makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
        "admin.liveSafeStockPlan": () => ({}),
        "admin.overview": () => ({ currentMonthSalesFen: 0 }),
        "admin.listCatalogStudioAssets": () => ({ styles: [], products: [] }),
      }),
      transport: makeTransport({
        async capturePassiveJson(p) {
          if (p.pageUrl.includes("order/list")) {
            pullStarted();
            await pullGate;
            return { pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { code: 0, data: [] } }] };
          }
          if (p.pageUrl.includes("aftersale")) {
            return { pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [] } } }] };
          }
          return { pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
        },
      }),
    },
    async ({ ws }) => {
      const cruiseP = ws.engine.runOrdersAndStockCruise();
      await pullStartedP;

      ws.taskQueue.enqueue({ kind: "reconcile", idempotencyKey: "rec_overlap_1" });
      await ws.taskQueue.drain();
      assert.equal(ws.taskQueue.getSnapshot().counts.queued, 1);

      releasePull();
      const res = await cruiseP;
      assert.ok(res.stock, "expected stock cruise to succeed without WORKSTATION_BUSY collision from onIdle");
    },
  );

  // Verify onIdle fires exactly once on every exit path (normal stock, pullOnly, deltaProbeShortCircuited, cooldown, orders error)
  let idleCount = 0;
  let nowMs = 1_764_200_000_000;
  let pullMode: "normal" | "short_circuit" | "throw" = "normal";
  await withEngine(
    {
      cloud: makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp" } }),
        "admin.liveSafeStockPlan": () => ({}),
        "admin.overview": () => ({ currentMonthSalesFen: 0 }),
        "admin.listCatalogStudioAssets": () => ({ styles: [], products: [] }),
      }),
      initialConfig: { enableAutoStockCruise: true, autoCancelUnpickedRefunds: false, cloudAdminToken: "tok" },
      nowFn: () => nowMs,
      onIdle: () => { idleCount++; },
      adapterOverrides: {
        async pullOrdersAndAftersales() {
          if (pullMode === "throw") throw new Error("transient pull failure");
          return {
            driver: "ego_cdp",
            ordersCount: 0,
            aftersalesCount: 0,
            skippedClosedAftersales: 0,
            highRiskMakingRefunds: [],
            ...(pullMode === "short_circuit"
              ? { captureMetrics: { orderPagesCaptured: 0, orderCaptureMethod: "delta_probe_zero", aftersalePagesCaptured: 0, aftersaleCaptureMethod: "delta_probe_zero", durationMs: 1, deltaProbeShortCircuited: true } }
              : {}),
          };
        },
        async syncProductSafeStocks() {
          return { driver: "ego_cdp", updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] };
        },
      },
    },
    async ({ engine }) => {
      // 1. Normal path (orders + stock) -> 1 onIdle
      await engine.runOrdersAndStockCruise();
      assert.equal(idleCount, 1);

      // 2. Cooldown early return -> 1 onIdle
      await engine.runOrdersAndStockCruise();
      assert.equal(idleCount, 2);

      // 3. pullOnly early return -> 1 onIdle
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(idleCount, 3);

      // 4. deltaProbeShortCircuited early return (past stock cooldown) -> 1 onIdle
      nowMs += 2 * 3600_000;
      pullMode = "short_circuit";
      await engine.runOrdersAndStockCruise();
      assert.equal(idleCount, 4);

      // 5. Orders phase throw -> 1 onIdle
      pullMode = "throw";
      await assert.rejects(() => engine.runOrdersAndStockCruise(), /transient pull failure/);
      assert.equal(idleCount, 5);
    },
  );
});

test("[B-B4] probeRiskRecovery checks riskPaused identity before clearing and runExclusive rejects while riskProbeInFlight", async () => {
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((r) => (releaseProbe = r));
  let probeStarted!: () => void;
  const probeStartedP = new Promise<void>((r) => (probeStarted = r));
  let deltaCalls = 0;

  const engine = new WorkstationAutopilotEngine({
    adapter: makeMockAdapter() as never,
    egoDriver: new DoudianEgoCdpDriver({
      transport: makeTransport({
        async runDeltaProbe() {
          deltaCalls++;
          if (deltaCalls === 1) {
            probeStarted();
            await probeGate;
            return makeDeltaProbe({ ok: true });
          }
          return makeDeltaProbe({ ok: false, authRedirected: true });
        },
      }),
    }),
    initialRiskPaused: { kind: "captcha", reason: "old captcha pause", pausedAt: Date.now() - 5000 },
  });

  try {
    const probeP = engine.probeRiskRecovery();
    await probeStartedP;

    await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /工作站正忙|WORKSTATION_BUSY/);

    // Concurrent runDeltaProbe is rejected while riskPaused / riskProbeInFlight; simulate a newer auth_expired trip mid-probe
    await assert.rejects(() => engine.runDeltaProbe(), /RISK_PAUSED|工作站正忙/);
    (engine as unknown as { tripRisk: (k: "auth_expired", d: string) => void }).tripRisk("auth_expired", "newer auth expiry during probe");
    assert.equal(engine.getSnapshot().riskPaused?.kind, "auth_expired");

    releaseProbe();
    const probeRes = await probeP;
    assert.equal(probeRes.recovered, false);
    assert.equal(
      engine.getSnapshot().riskPaused?.kind,
      "auth_expired",
      "stale probeRiskRecovery must NOT clear a newer riskPaused tripped while probe was in flight",
    );
  } finally {
    engine.dispose();
  }
});

test("[B-B5] POST /api/workstation/config { autopilotEnabled: true } resumes paused_manual queue and drains queued tasks", async () => {
  await withWorkstationServer(
    {
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({ parcels: { data: { list: [] } }, bills: { code: 0, data: { list: [] } } }),
      }),
      cloudClient: makeMockCloud({}),
    },
    async ({ ws, req }) => {
      assert.equal((await req("/api/workstation/stop", { body: {} })).status, 200);
      assert.equal(ws.taskQueue.getSnapshot().breakerState, "paused_manual");

      const enq = await req("/api/workstation/queue/enqueue", { body: { kind: "reconcile", idempotencyKey: "strand_1" } });
      assert.equal(enq.status, 200);

      const cfg = await req("/api/workstation/config", { body: { autopilotEnabled: true } });
      assert.equal(cfg.status, 200);
      await new Promise((r) => setTimeout(r, 120));

      const q = ws.taskQueue.getSnapshot();
      assert.equal(q.breakerState, "closed");
      assert.equal(q.counts.succeeded, 1, `Expected queued task to drain upon re-enabling autopilot, got counts=${JSON.stringify(q.counts)}`);
    },
  );
});

test("[B-B6] tickDailySchedule syncs unsynced cloudSettings and fails closed to shipPolicy='manual' when unknown while still running reconcile", async () => {
  let dispatchCalls = 0;
  let reconcileCalls = 0;
  await withEngine(
    {
      adapterOverrides: {
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
      cloud: makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "manual" } }),
      }),
      initialConfig: { autopilotEnabled: true, enableAutoStockCruise: false, cloudAdminToken: "tok" },
      initialDailySchedule: { lastReconcileDateKey: "2026-12-10" },
    },
    async ({ engine }) => {
      const res = await engine.tickDailySchedule(Date.parse("2026-12-10T15:35:00+08:00"));
      assert.equal(res.triggered, "none", `Expected no dispatch when cloud shipPolicy is 'manual', got dispatchCalls=${dispatchCalls}`);
      assert.equal(dispatchCalls, 0);
    },
  );

  // When cloudSettings sync fails (or no cloud), dispatch must fail closed ('manual'), while reconcile still runs
  await withEngine(
    {
      adapterOverrides: {
        async reconcileParcelsAndBills() {
          reconcileCalls++;
          return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 };
        },
        async executeDispatchWave() {
          dispatchCalls++;
          return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] };
        },
      },
      cloud: makeMockCloud({
        "admin.getSettingsSnapshot": () => { throw new Error("network timeout"); },
      }),
      initialConfig: { autopilotEnabled: true, enableAutoStockCruise: false, cloudAdminToken: "tok" },
    },
    async ({ engine }) => {
      assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-10T15:35:00+08:00"))).triggered, "reconcile");
      assert.equal(reconcileCalls, 1);
      assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-10T15:36:00+08:00"))).triggered, "none");
      assert.equal(dispatchCalls, 0);
    },
  );
});

test("[B-B7] WorkstationTaskQueue.drain() checks !this.disposed and stops launching subsequent queued tasks", async () => {
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => (releaseFirst = r));
  let firstStarted!: () => void;
  const firstStartedP = new Promise<void>((r) => (firstStarted = r));
  const executed: string[] = [];

  const q = new WorkstationTaskQueue({
    queuePath: null,
    executor: async (task) => {
      executed.push(task.idempotencyKey);
      if (task.idempotencyKey === "t1") {
        firstStarted();
        await firstGate;
      }
      return { ok: true };
    },
  });
  q.enqueue({ kind: "reconcile", idempotencyKey: "t1" });
  q.enqueue({ kind: "reconcile", idempotencyKey: "t2" });

  const drainP = q.drain();
  await firstStartedP;
  q.dispose();
  releaseFirst();
  await drainP;

  assert.deepEqual(executed, ["t1"], "dispose() must prevent drain() from starting subsequent queued tasks");
});

test("[B-B8] scanCsvHotFolder awaits in-flight scan instead of returning stale cache and triggering redundant exports", async () => {
  await withTempDir("wxtz-bb8-hot-", async (hotDir) => {
    fs.writeFileSync(
      path.join(hotDir, "orders.csv"),
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6948123456789012345,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1234\r\n",
      "utf8",
    );
    fs.writeFileSync(path.join(hotDir, "aftersales.csv"), "\uFEFF子订单编号,售后状态,售后原因\r\n", "utf8");

    let releaseCloud!: () => void;
    const cloudGate = new Promise<void>((r) => (releaseCloud = r));
    let commitEntered = false;
    let exportCalls = 0;

    const cloud = makeMockCloud({
      "admin.commitDouyinCsv": async () => {
        commitEntered = true;
        await cloudGate;
        return { createdPackages: 1, mergedOrders: 0, cancelPickupPendingPackageIds: [] };
      },
    });
    const transport = makeTransport({
      async drainFrontierEvents() {
        return {
          installed: true,
          wsReadyState: 1,
          events: [
            { id: "ev_exp", kind: "export_ready", summary: "导出就绪", ts: Date.now() },
            { id: "ev_ord", kind: "new_order", summary: "新订单", ts: Date.now() },
          ],
        };
      },
      async triggerExportReport({ reportKind }) {
        exportCalls++;
        return { ok: false, reportKind, status: "failed", reason: "mocked export" };
      },
    });
    const egoDriver = new DoudianEgoCdpDriver({ transport, cloud });
    const engine = new WorkstationAutopilotEngine({
      adapter: new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver }),
      egoDriver,
      cloud,
      defaultHotFolderDir: hotDir,
      initialConfig: { syncMode: "scheduled_csv", enableFrontierPush: true, autoCancelUnpickedRefunds: false, cloudAdminToken: "tok" },
    });
    try {
      await engine.pollFrontierPush();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(commitEntered, true, "expected scanCsvHotFolder to enter admin.commitDouyinCsv");
      releaseCloud();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(exportCalls, 0, `Expected runOrdersAndStockCruise to await in-flight scanCsvHotFolder instead of triggering ${exportCalls} redundant export(s)`);
    } finally {
      engine.dispose();
    }
  });
});

test("[B-B9] startup backs up corrupted workstation-state.json to .corrupt-<epochMs>, forces autopilotEnabled=false, and surfaces warn card/log", async () => {
  await withTempDir("wxtz-bb9-corrupt-", async (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const queuePath = path.join(tmpDir, "queue.json");
    const walPath = path.join(tmpDir, "wal.json");
    const incidentsDir = path.join(tmpDir, "incidents");

    saveWorkstationState(statePath, {
      workstationToken: "orig_ws_tok_123",
      config: { autopilotEnabled: true },
      riskPaused: { kind: "captcha", reason: "active captcha", pausedAt: Date.now() },
      dailySchedule: { lastDispatchDateKey: "2026-12-10" },
    });
    const originalRaw = fs.readFileSync(statePath, "utf8");
    const corruptRaw = originalRaw.slice(0, Math.floor(originalRaw.length / 2));
    fs.writeFileSync(statePath, corruptRaw, "utf8");

    const ws = createWorkstationServer({
      statePath,
      queuePath,
      dispatchCheckpointPath: walPath,
      incidentsDir,
      transport: makeTransport(),
      cloudClient: makeMockCloud({}),
      initialConfig: { autopilotEnabled: true },
    });
    try {
      const backups = fs.readdirSync(tmpDir).filter((f) => /^workstation-state\.json\.corrupt-\d+$/.test(f));
      assert.equal(backups.length, 1, `expected corrupt state backup file in ${tmpDir}, got ${fs.readdirSync(tmpDir).join(",")}`);
      assert.equal(fs.readFileSync(path.join(tmpDir, backups[0]!), "utf8"), corruptRaw);

      const snap = ws.engine.getSnapshot();
      assert.equal(snap.config.autopilotEnabled, false);
      const hasWarnCardOrLog =
        snap.exceptions.some((e) => e.severity === "warn" && /损坏|corrupt|状态文件/i.test(`${e.title} ${e.detail}`)) ||
        snap.recentLogs.some((l) => l.level === "warn" && /损坏|corrupt|状态文件/i.test(l.text));
      assert.equal(hasWarnCardOrLog, true, "expected warn exception card or warn log entry on corrupt state startup");
    } finally {
      await ws.closeTransport();
      ws.wsHub.closeAll();
    }
  });
});

test("[B-B10] runtime dispatch retry sets payload.reconcileBeforeDispatch=true alongside requiresReconcileBeforeRetry", async () => {
  let attempt = 0;
  let sawReconcileOnRetry = false;
  await withWorkstationServer(
    {
      dispatchCheckpointPath: null,
      waybillRetryDelaysMs: [0],
      cloudClient: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      }),
      transport: makeTransport({
        async capturePassiveJson(p) {
          if (p.pageUrl.includes("parcelCenter")) sawReconcileOnRetry = true;
          return { pageUrl: p.pageUrl, finalUrl: p.pageUrl, authRedirected: false, captchaDetected: false, responses: [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { data: { list: [] } } }] };
        },
      }),
    },
    async ({ ws }) => {
      const origExec = ws.engine.executeDispatchWave.bind(ws.engine);
      let firstFail = true;
      ws.engine.executeDispatchWave = async (opts) => {
        attempt++;
        if (firstFail) {
          firstFail = false;
          throw new Error("ECONNRESET transient dispatch failure");
        }
        if (opts?.reconcileBeforeDispatch) sawReconcileOnRetry = true;
        return origExec(opts);
      };
      ws.taskQueue.enqueue({ kind: "dispatch", idempotencyKey: "disp_retry_rec_1", payload: { mode: "full_auto" } });
      await ws.taskQueue.drain();
      const t0 = ws.taskQueue.getSnapshot().tasks[0];
      assert.equal(t0?.requiresReconcileBeforeRetry, true);
      assert.equal(t0?.payload?.reconcileBeforeDispatch, true);

      ws.taskQueue.resume();
      await ws.taskQueue.drain();
      assert.equal(attempt, 2);
      assert.equal(sawReconcileOnRetry, true, "expected runtime dispatch retry to trigger reconcileBeforeDispatch");
    },
  );
});

test("[D-1] openApiDriver and parseDoudianOrderSearchListJson emit empty maskedPhone instead of 138****0000 so unrelated buyers stay unmerged", async () => {
  const now = 1_764_200_000_000;
  const { db, cloud } = await makeSeededCloud(now);
  const oaTransport: DoudianOpenApiTransport = {
    async call<T = Record<string, unknown>>(method: string): Promise<T> {
      if (method === "order.searchList") {
        return {
          total: 2,
          shop_order_list: [
            { sku_order_id: "6991000000000000001", shop_order_id: "6991000000000000001", sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800 },
            { sku_order_id: "6991000000000000002", shop_order_id: "6991000000000000002", sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800 },
          ],
        } as T;
      }
      if (method === "afterSale.List") return { total: 0, items: [] } as T;
      throw new Error(`Unexpected method ${method}`);
    },
  };
  const driver = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport: oaTransport,
    cloud,
  });
  const res = await driver.pullOrdersAndAftersales();
  assert.equal(res.committedSummary?.createdPackages, 2);

  const parsed = parseDoudianOrderSearchListJson({
    total: 2,
    data: [
      {
        shop_order_id: "6992000000000000001",
        order_status: 2,
        pay_amount: 5800,
        receiver_info: { post_receiver: "***", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [{ item_order_id: "6992000000000000001", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
      },
      {
        shop_order_id: "6992000000000000002",
        order_status: 2,
        pay_amount: 5800,
        receiver_info: { post_receiver: "***", post_addr: { province: "浙江省", city: "杭州市" } },
        product_item: [{ item_order_id: "6992000000000000002", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
      },
    ],
  });
  assert.equal(parsed.rows[0]?.maskedPhone, "");
  assert.equal(parsed.rows[1]?.maskedPhone, "");
  const commit = await cloud.invoke("admin.commitDouyinCsv", {
    orderRows: parsed.rows,
    refundRows: [],
    confirmZeroRefundsToday: true,
  });
  const pkgs = await db.find<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    (p) => p.externalOrderIds.includes("6992000000000000001") || p.externalOrderIds.includes("6992000000000000002"),
  );
  assert.equal(commit.createdPackages, 2);
  assert.equal(pkgs.length, 2);
});

test("[D-2] scheduled_csv exports both aftersales and orders before running one scanCsvHotFolder so they pair", async () => {
  await withTempDir("wxtz-d2-sched-", async (hotDir) => {
    const now = 1_764_200_000_000;
    const { db, cloud } = await makeSeededCloud(now);
    const beforePkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {});
    await withEngine(
      {
        cloud,
        initialConfig: { syncMode: "scheduled_csv", csvHotFolderDir: hotDir, cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "tok" },
        transport: makeTransport({
          async triggerExportReport({ reportKind, saveDir }) {
            const targetDir = saveDir || hotDir;
            fs.mkdirSync(targetDir, { recursive: true });
            if (reportKind === "aftersales") {
              const filePath = path.join(targetDir, "aftersales_export.csv");
              fs.writeFileSync(filePath, "\uFEFF子订单编号,售后状态,售后原因\r\n", "utf8");
              return { ok: true, reportKind, status: "downloaded", fileName: "aftersales_export.csv", savedPath: filePath };
            }
            if (reportKind === "orders") {
              const filePath = path.join(targetDir, "orders_export.csv");
              fs.writeFileSync(
                filePath,
                "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6993000000000000001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****1234\r\n",
                "utf8",
              );
              return { ok: true, reportKind, status: "downloaded", fileName: "orders_export.csv", savedPath: filePath };
            }
            return { ok: false, reportKind, status: "failed" };
          },
        }),
      },
      async ({ engine }) => {
        const res = await engine.runOrdersAndStockCruise({ pullOnly: true });
        const snap = engine.getSnapshot();
        const afterPkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {});
        assert.equal(res.orders.ordersCount, 1);
        assert.equal(afterPkgs.length - beforePkgs.length, 1);
        assert.deepEqual(snap.lastHotFolderScan?.deferredUnpairedOrders, []);
      },
    );
  });
});

test("[D-3] csvHotFolder chunks shipping bills by trackingNo so one trackingNo never spans two chunks", async () => {
  await withTempDir("wxtz-d3-bills-", async (hotDir) => {
    const now = 1_764_200_000_000;
    const { db, cloud } = await makeSeededCloud(now);
    const ordId = asOrderId("ord_d3_1");
    const pkgId = asPackageId("pkg_d3_1");
    const shipId = shipmentId(pkgId);
    await db.seedBatch(async () => {
      await db.insert(COLLECTIONS.ORDERS, {
        _id: ordId,
        channel: "douyin_online",
        doudianShopId: "D1",
        skuCode: asSkuCode("TZ-SASA-01"),
        qty: 1,
        totalPaidFen: asFen(5800),
        buyerShipFeeFen: asFen(0),
        status: "paid",
        createdAt: now,
        updatedAt: now,
      } satisfies OrderDoc);
      await db.insert(COLLECTIONS.ORDER_PACKAGES, {
        _id: pkgId,
        channel: "douyin_online",
        doudianShopId: "D1",
        poolTarget: "live",
        orderIds: [ordId],
        externalOrderIds: [],
        buyerProvince: "浙江省",
        buyerCity: "杭州市",
        itemsSnapshot: [],
        totalMin: 90,
        status: "shipped",
        isReadyStockReuse: false,
        attemptCount: 1,
        reviewMode: "skip",
        dispatchableAt: now,
        version: 1,
        updatedAt: now,
      } satisfies OrderPackageDoc);
      await db.insert(COLLECTIONS.SHIPMENTS, {
        _id: shipId,
        packageId: pkgId,
        fulfillMode: "douyin_online",
        trackingNo: asTrackingNo("YT7700112233"),
        pickupRetryCount: 0,
        status: "in_transit",
        pickedUpAt: now,
        version: 1,
        updatedAt: now,
      } satisfies ShipmentDoc);
    });

    const lines = ["运单号,结算金额(元),账单编号,费用项,计费时间"];
    lines.push("YT7700112233,-1.20,BILL_ADJ_1,尾差退费,2026-12-09 12:00:00");
    for (let i = 1; i <= 249; i++) {
      lines.push(`YT999900${String(i).padStart(4, "0")},3.50,BILL_PAD_${i},基础运费,2026-12-09 12:00:00`);
    }
    lines.push("YT7700112233,5.00,BILL_BASE_1,基础运费,2026-12-09 11:00:00");
    fs.writeFileSync(path.join(hotDir, "bills_chunk_split.csv"), `\uFEFF${lines.join("\r\n")}`, "utf8");

    const scanRes = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, archiveProcessed: false });
    const ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipId);
    assert.deepEqual(scanRes.errors, []);
    assert.equal(scanRes.committedBills, 251);
    assert.equal(ship?.shippingCostFen, 380);
  });

  // Single trackingNo group with >250 rows (<=5000) stays one chunk; >5000 throws a clear error
  await withTempDir("wxtz-d3-oversize-", async (hotDir) => {
    const chunkSizes: number[] = [];
    const mockCloud = makeMockCloud({
      "admin.reconcileDouyinShippingBills": (p) => {
        chunkSizes.push((p.bills as unknown[]).length);
        return { updatedCount: 1, notFoundTrackingNos: [], casConflictTrackingNos: [] };
      },
    });
    const over250Lines = ["运单号,结算金额(元),账单编号,费用项,计费时间"];
    for (let i = 1; i <= 260; i++) {
      over250Lines.push(`YT_BIG_260,1.00,BILL_260_${i},基础运费,2026-12-09 12:00:00`);
    }
    fs.writeFileSync(path.join(hotDir, "bills_260.csv"), `\uFEFF${over250Lines.join("\r\n")}`, "utf8");
    const r260 = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud: mockCloud, archiveProcessed: false });
    assert.deepEqual(r260.errors, []);
    assert.deepEqual(chunkSizes, [260]);
  });

  await withTempDir("wxtz-d3-over5000-", async (hotDir) => {
    let calls = 0;
    const mockCloud = makeMockCloud({
      "admin.reconcileDouyinShippingBills": () => {
        calls++;
        return { updatedCount: 1, notFoundTrackingNos: [], casConflictTrackingNos: [] };
      },
    });
    const over5000Lines = ["运单号,结算金额(元),账单编号,费用项,计费时间"];
    for (let i = 1; i <= 5001; i++) {
      over5000Lines.push(`YT_HUGE_5001,1.00,BILL_5001_${i},基础运费,2026-12-09 12:00:00`);
    }
    fs.writeFileSync(path.join(hotDir, "bills_5001.csv"), `\uFEFF${over5000Lines.join("\r\n")}`, "utf8");
    const r5001 = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud: mockCloud, archiveProcessed: false });
    assert.equal(calls, 0);
    assert.equal(r5001.errors.length, 1);
    assert.match(r5001.errors[0]!, /超过单批上限|5000/);
  });
});

test("[D-4] DoudianOpenApiDriver verify_delete_3locks Lock 3 uses matchesWeaverAddressOption / extractWeaverShortCode", async () => {
  const oaTransport: DoudianOpenApiTransport = {
    async call<T = Record<string, unknown>>(method: string): Promise<T> {
      if (method === "address.list") {
        return { addresses: [{ id: "addr_1", user_name: "D1-ZJ26010-陈姨", is_default: 0, is_send_default: 0 }] } as T;
      }
      throw new Error(`Unexpected method ${method}`);
    },
  };
  const driver = new DoudianOpenApiDriver({
    config: { appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test", shopId: "D1" },
    transport: oaTransport,
  });
  const okRes = await driver.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26010", inFlightPackageCount: 0 });
  assert.equal(okRes.safeToDelete, true, `locks=${JSON.stringify(okRes.locks)}`);
  const prefixNoRes = await driver.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ2601", inFlightPackageCount: 0 });
  assert.equal(prefixNoRes.safeToDelete, false);
});

test("[D-5] DoudianOpenApiDriver verify_delete_3locks fills inFlightPackageCount via admin.checkWeaverAddressDeletePreflight and fails closed without cloud", async () => {
  const oaServer = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ err_no: 0, data: { addresses: [{ id: "addr_1", user_name: "ZJ26010 陈姨", is_default: 0, is_send_default: 0 }] } }));
  });
  await new Promise<void>((resolve) => oaServer.listen(0, "127.0.0.1", resolve));
  const oaAddr = oaServer.address();
  const oaPort = typeof oaAddr === "object" && oaAddr ? oaAddr.port : 0;

  let preflightCalls = 0;
  const cloud = makeMockCloud({
    "admin.getSettingsSnapshot": () => ({ entity: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi" } }),
    "admin.checkWeaverAddressDeletePreflight": () => {
      preflightCalls++;
      return { userId: "usr_w1", weaverNo: "ZJ26010", canDelete: true, inFlightPackageIds: [] };
    },
  });
  const ws = createWorkstationServer({
    cloudClient: cloud,
    transport: makeTransport(),
    statePath: null,
    queuePath: null,
    dispatchCheckpointPath: null,
    incidentsDir: null,
    initialConfig: { channelDriver: "doudian_openapi" },
    openApiConfig: { appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test", shopId: "D1", baseUrl: `http://127.0.0.1:${oaPort}` },
  });

  await new Promise<void>((resolve) => ws.server.listen(0, "127.0.0.1", resolve));
  try {
    const addr = ws.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const res = await fetch(`http://127.0.0.1:${port}/api/workstation/address-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workstation-Token": ws.workstationToken },
      body: JSON.stringify({ kind: "verify_delete_3locks", weaverId: "usr_w1", weaverNo: "ZJ26010", senderAlias: "ZJ26010 陈姨" }),
    });
    const json = (await res.json()) as { ok: boolean; data?: { safeToDelete?: boolean; locks?: Array<{ lockNo: number; passed: boolean; detail: string }> } };
    assert.equal(json.ok, true);
    assert.equal(preflightCalls, 1);
    assert.equal(json.data?.safeToDelete, true, `preflightCalls=${preflightCalls}, locks=${JSON.stringify(json.data?.locks)}`);

    // Without cloud client, omitting inFlightPackageCount fails Lock 1 closed
    const noCloudDriver = new DoudianOpenApiDriver({
      config: { appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test", shopId: "D1", baseUrl: `http://127.0.0.1:${oaPort}` },
    });
    const failClosed = await noCloudDriver.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverId: "usr_w1", weaverNo: "ZJ26010" });
    assert.equal(failClosed.safeToDelete, false);
    assert.equal(failClosed.locks?.[0]?.passed, false);
  } finally {
    await new Promise<void>((resolve) => ws.server.close(() => resolve()));
    await new Promise<void>((resolve) => oaServer.close(() => resolve()));
    ws.wsHub.closeAll();
    await ws.closeTransport();
  }
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { COLLECTIONS, asAddressId, asFen, asOrderId, asPackageId, asUserId, evaluatePageCaptureOverflow, toOutboundDoudianOrderId, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, asSkuCode, asTrackingNo } from "@wxtz/shared";
import { shipmentId } from "@wxtz/cloud";
import { parseSpreadsheetBytes } from "../../../admin/src/sharedDoudianCsvParse.js";
import { startDoudianDigitalTwin } from "../../../../scripts/sim/doudianDigitalTwin.ts";
import {
  DoudianEgoCdpDriver, DoudianOpenApiDriver, DoudianOutboundLimiter, SalesChannelAdapter,
  WorkstationTaskQueue, assertLiveDoudianWriteAllowed,
  assertValidAftersaleCapture, classifyFrontierPayloadEvents, classifyTaskError,
  createHttpDoudianOpenApiTransport, createWorkstationServer, evaluateCancelPickupAfterState,
  extractCaptureItemTimeBounds, filterActiveShippedWaybillTexts, generateStockUpdateXlsx,
  harvestTrackingNumbersFromJson, isAllowedCloudEndpointUrl, isAllowedWorkstationOrigin,
  loadDispatchCheckpoints, loadEffectiveLocators, loadWorkstationState, matchesExactSkuToken,
  parseDoudianAftersaleListJson, parseDoudianOrderSearchListJson, parseDoudianParcelCenterJson,
  parseDoudianShippingBillJson, redactSensitiveText, runDispatchWaveWriter,
  runProductCloneWriter, runStockDrawerSyncWriter, sanitizeDoudianUrlPath, saveWorkstationState,
  verifyOnlinePostSnapshotsBeforeSubmit,
} from "../index.ts";
import {
  makeAftersaleJson, makeCapture, makeCaptureByRoute, makeDeltaProbe, makeDispatchGroup,
  makeDraftSpec, makeGoodSnap, makeMockAdapter, makeMockCloud, makeParcelJson, makeSeededCloud,
  makeSubmitRes, makeTransport, withEngine, withTempDir, withTestBrowserLock, withWorkstationServer,
} from "./_helpers.ts";

test("S-01: Multi-SKU order emits parentExternalOrderId and aftersale/parcel parsers prioritize child order IDs", () => {
  const parentId = "6948123456789010000", child1 = "6948123456789010001", child2 = "6948123456789010002";
  const parsedOrders = parseDoudianOrderSearchListJson({
    data: [
      { shop_order_id: parentId, order_status: 2, pay_amount: 11600, product_item: [{ sku_order_id: child1, merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }, { sku_order_id: child2, merchant_sku_code: "TZ-PAPA-01", combo_num: 1, pay_amount: 5800 }] },
      { shop_order_id: "6948123456789020000", order_status: 2, pay_amount: 11600, product_item: [{ merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }, { merchant_sku_code: "TZ-PAPA-01", combo_num: 1, pay_amount: 5800 }] },
    ],
  });
  assert.deepEqual(
    parsedOrders.rows.map((r) => [r.externalOrderId, r.parentExternalOrderId]),
    [[child1, parentId], [child2, parentId]],
  );
  assert.equal(parsedOrders.skippedMissingChildIdCount, 1);
  assert.deepEqual(parsedOrders.missingChildIdOrderIds, ["6948123456789020000"]);

  const parsedAfter = parseDoudianAftersaleListJson({ data: { items: [makeAftersaleJson(parentId, "退款中", {}, { sku_order_id: child1 })] } });
  assert.equal(parsedAfter.rows.length, 1);
  assert.equal(parsedAfter.rows[0]!.externalOrderId, child1);
  assert.equal(parsedAfter.rows[0]!.parentExternalOrderId, parentId);

  const parsedParcels = parseDoudianParcelCenterJson({
    data: {
      list: [
        makeParcelJson("ZT88800112233", [{ shop_order_id: parentId, sku_order_id: child2 }], { express: "zhongtong" }),
        makeParcelJson("YD88800112244", [{ shop_order_id: parentId, skuOrderList: [{ sku_order_id: child1 }] }]),
      ],
    },
  });
  assert.deepEqual(parsedParcels.logisticsRows.map((r) => [r.externalOrderId, r.parentExternalOrderId]), [[child2, parentId], [child1, parentId]]);
});

test("S-04: Status 27 maps to refunding, active refund strips closedOrderIds on same page, and XHR errors/truncation Fail-Closed", async () => {
  const parsed = parseDoudianAftersaleListJson({
    data: {
      items: [
        makeAftersaleJson("6948000000000000027", 27),
        makeAftersaleJson("6948000000000000099", 28),
        makeAftersaleJson("6948000000000000099", 6),
        makeAftersaleJson("6948000000000000100", 28),
      ],
    },
  });
  assert.equal(parsed.rows.find((r) => r.externalOrderId === "6948000000000000027")?.refundStatus, "refunding");
  assert.ok(!parsed.closedOrderIds?.includes("6948000000000000027") && !parsed.closedOrderIds?.includes("6948000000000000099"));
  assert.deepEqual(parsed.closedOrderIds, ["6948000000000000100"]);

  const failCases: Array<[string, Parameters<typeof makeCapture>[1], Parameters<typeof makeCapture>[2]?]> = [
    ["0 responses (timeout)", []],
    ["HTTP 429 rate-limit", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 429, body: { err_no: 429, msg: "rate limit" } }]],
    ["HTTP 200 error JSON", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { err_no: 10001, msg: "系统繁忙" } }]],
    ["truncated flag true", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [], total: 0 } } }], { truncated: true }],
    ["accCount < maxTotal", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: [{ after_sale_info: { after_sale_status: 28 }, order_info: { shop_order_id: "6948000000000000101" } }], total: 5 } } }]],
  ];
  for (const [name, responses, extra] of failCases) {
    let commitCalled = false, dispatchCalled = false;
    const driver = new DoudianEgoCdpDriver({
      cloud: makeMockCloud({
        "admin.commitDouyinCsv": () => { commitCalled = true; return {}; },
        "admin.listDoudianDispatchQueue": () => { dispatchCalled = true; return {}; },
      }),
      transport: makeTransport({
        async capturePassiveJson({ pageUrl }) {
          return pageUrl.includes("aftersale")
            ? makeCapture(pageUrl, responses, extra)
            : makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { data: [] } }]);
        },
      }),
    });
    await assert.rejects(() => driver.pullOrdersAndAftersales(), /Fail-Closed/, name);
    assert.equal(commitCalled, false, name);
    await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /Fail-Closed/, name);
    assert.equal(dispatchCalled, false, name);
  }
});

test("S-07: Canonical Node 5-gate accepts jtexpress consistently and dispatchWriter NEVER drops captured waybills when submitted===true", async () => {
  const input = { weaverId: "usr_w1", weaverNo: "ZJ26108", doudianAddressAlias: "D1-ZJ26108-林姨", targetOrderIds: [toOutboundDoudianOrderId("6948123456789012345")], primaryCarrier: "极兔速递", fallbackCarrier: "中通快递", maxFreightFen: 600, knownRefundedOrderIds: [], mode: "full_auto" as const };
  const snap = makeGoodSnap(["6948123456789012345"], "ZJ26108", "极兔速递");
  assert.equal(verifyOnlinePostSnapshotsBeforeSubmit(input, snap, snap).passed, true);
  assert.equal(verifyOnlinePostSnapshotsBeforeSubmit({ ...input, blockedCarriers: ["jtexpress"] }, snap, snap).passed, false);

  const uploaded: Array<{ externalOrderId: string; trackingNo: string }> = [];
  await withTempDir("wxtz-s07-", async (tmpDir) => {
    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json"),
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup()] }),
        "admin.importDouyinLogistics": (p) => { uploaded.push(...(p.rows as Array<{ externalOrderId: string; trackingNo: string }>)); return { pickupScheduledUpdated: 1 }; },
      }),
      transport: makeTransport({
        async executeOnlinePostGroup({ input: inp }) {
          const warnSnap = makeGoodSnap(inp.targetOrderIds, inp.weaverNo, "顺丰速运", { estimatedFreightFen: 750, perPackageFreightFen: [750] });
          return { ok: true, firstSnapshot: warnSnap, secondSnapshot: warnSnap, submitted: true, capturedTrackingNos: ["JT555000111222"], error: "发后提示：轻微延迟" };
        },
      }),
    });
    const wave = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(wave.dispatchedWeavers, 1);
    assert.equal(wave.capturedWaybills, 1);
    assert.equal(wave.details?.[0]?.outcome, "submitted");
    assert.deepEqual(wave.details?.[0]?.trackingNos, ["JT555000111222"]);
    assert.match(wave.details?.[0]?.reason ?? "", /发后校验告警|轻微延迟/);
    assert.deepEqual(uploaded, [{ externalOrderId: "6948123456789012345", trackingNo: "JT555000111222" }]);
  });
});

test("S-08: Per-weaver atomic WAL checkpoint flushes waybill immediately before weaver 2 crashes and crash recovery reconciles before re-shipping", async () => {
  await withTempDir("wxtz-s08-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "dispatch-wal.json"), queuePath = path.join(tmpDir, "queue.json");
    const events: string[] = [], uploadedTracks: Array<{ externalOrderId: string; trackingNo: string }> = [];
    const groups = [
      makeDispatchGroup({ weaverId: "usr_w1", weaverNo: "ZJ26101", orderIds: ["6948111111111111111"] }),
      makeDispatchGroup({ weaverId: "usr_w2", weaverNo: "ZJ26102", orderIds: ["6948222222222222222"] }),
    ];
    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups }),
        "admin.importDouyinLogistics": (p) => { uploadedTracks.push(...(p.rows as Array<{ externalOrderId: string; trackingNo: string }>)); return { pickupScheduledUpdated: 1 }; },
      }, (a) => events.push(`cloud:${a}`)),
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) {
          events.push(`submit:${input.weaverId}`);
          assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === input.weaverId)?.status, "submitting");
          if (input.weaverId === "usr_w2") throw new Error("CRASH_MID_WEAVER_2");
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YD111000999"]);
        },
      }),
    });
    await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto" }), /CRASH_MID_WEAVER_2/);
    assert.deepEqual(uploadedTracks, [{ externalOrderId: "6948111111111111111", trackingNo: "YD111000999" }]);
    assert.ok(events.indexOf("cloud:admin.importDouyinLogistics") > 0 && events.indexOf("cloud:admin.importDouyinLogistics") < events.indexOf("submit:usr_w2"));
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w1")?.status, "submitted");
    assert.equal(loadDispatchCheckpoints(walPath).find((c) => c.weaverId === "usr_w2")?.status, "submitting");

    fs.writeFileSync(queuePath, JSON.stringify({ breakerState: "closed", tasks: [{ id: "tsk_disp_crash", kind: "dispatch", idempotencyKey: "disp_wave_crash", payload: { mode: "full_auto" }, status: "running", attempts: 1, maxAttempts: 3, createdAt: Date.now() - 5000, updatedAt: Date.now() - 5000 }] }), "utf8");
    const qRecovered = new WorkstationTaskQueue({ queuePath, dispatchCheckpointPath: walPath, executor: async () => ({ ok: true }) });
    assert.equal(qRecovered.getSnapshot().tasks[0]!.requiresReconcileBeforeRetry, true);
    assert.equal(qRecovered.getSnapshot().tasks[0]!.payload.reconcileBeforeDispatch, true);

    const recoveryOrder: string[] = [];
    await new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }, (a) => recoveryOrder.push(`cloud:${a}`)),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          onCall: ({ pageUrl }) => { if (pageUrl.includes("parcelCenter")) recoveryOrder.push("browser:parcelCenter"); },
          parcels: { data: { list: [makeParcelJson("YD222000888", ["6948222222222222222"], { collectTime: 0 })] } },
          aftersales: { data: { items: [] } },
        }),
      }),
    }).executeDispatchWave({ mode: "full_auto" });
    assert.equal(recoveryOrder[0], "browser:parcelCenter");
    assert.equal(recoveryOrder[1], "cloud:admin.importDouyinLogistics");
    assert.ok(recoveryOrder.indexOf("cloud:admin.listDoudianDispatchQueue") > 1);
    assert.equal(loadDispatchCheckpoints(walPath).some((c) => c.status === "submitting"), false);
    qRecovered.dispose();
  });
});

test("S-09: stop() halts mid-wave dispatch & stock sync immediately, and urgentOnly / weaverIds filter dispatches only matching weavers", async () => {
  const now = Date.now();
  const groups = [
    makeDispatchGroup({ weaverId: "usr_urgent", weaverNo: "ZJ26201", preferJdUrgentRelay: true, earliestDeadlineAt: now + 2 * 3600_000, orderIds: ["6948333333333333331"] }),
    makeDispatchGroup({ weaverId: "usr_normal", weaverNo: "ZJ26202", earliestDeadlineAt: now + 72 * 3600_000, orderIds: ["6948333333333333332"] }),
  ];

  const dispatchedIds: string[] = [];
  await withTempDir("wxtz-s09-", async (tmpDir) => {
    await withWorkstationServer({
      dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal-1.json"),
      cloudClient: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups }) }),
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) { dispatchedIds.push(input.weaverId); return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`YD_${input.weaverNo}`]); },
      }),
    }, async ({ req }) => {
      assert.equal((await req("/api/workstation/dispatch", { body: { mode: "full_auto", urgentOnly: true } })).status, 200);
      assert.deepEqual(dispatchedIds, ["usr_urgent"]);
      dispatchedIds.length = 0;
      assert.equal((await req("/api/workstation/dispatch", { body: { mode: "full_auto", weaverIds: ["usr_normal"] } })).status, 200);
      assert.deepEqual(dispatchedIds, ["usr_normal"]);
    });

    const uploaded: string[] = [];
    let stopFn: (() => void) | undefined;
    const wsAbort = createWorkstationServer({
      statePath: null, queuePath: null, dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal-2.json"),
      cloudClient: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups }),
        "admin.importDouyinLogistics": (p) => { for (const r of p.rows as Array<{ trackingNo: string }>) uploaded.push(r.trackingNo); return {}; },
      }),
      transport: makeTransport({
        async executeOnlinePostGroup({ input }) { if (input.weaverId === "usr_urgent") stopFn?.(); return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`YD_${input.weaverNo}`]); },
      }),
    });
    stopFn = () => wsAbort.engine.stop();
    try {
      assert.equal((await wsAbort.engine.executeDispatchWave({ mode: "full_auto" })).dispatchedWeavers, 1);
      assert.deepEqual(uploaded, ["YD_ZJ26201"]);
    } finally { await wsAbort.closeTransport(); wsAbort.wsHub.closeAll(); }
  });

  let abortStock = false;
  const touchedSkus: string[] = [];
  const stockRes = await withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(
    [{ skuCode: "TZ-SASA-01", currentShelfStock: 20, targetStock: 5 }, { skuCode: "TZ-PAPA-01", currentShelfStock: 20, targetStock: 5 }],
    {
      locators: loadEffectiveLocators(), lockToken, currentProducts: [], shouldAbort: () => abortStock,
      transport: makeTransport({ async executeStockDrawerUpdate({ skuCode, targetStock }) { touchedSkus.push(skuCode); abortStock = true; return { ok: true, skuCode, readbackStock: targetStock }; } }),
    },
  ));
  assert.deepEqual(touchedSkus, ["TZ-SASA-01"]);
  assert.equal(stockRes.updated, 1);
});

test("S-10: Waybill harvester ignores unrelated numeric/timestamp arrays, filters cancelled rows, and rejects cancel during loading skeleton", () => {
  const harvested = harvestTrackingNumbersFromJson({
    timestamps: ["1764200000123", "1764200000456"], product_ids: ["3858030749064233873"], phone_list: ["13812345678"],
    data: { order_id: "6948123456789012345", waybill_no: "YT758000111222", nested: { tracking_no: "SF102030405060", unrelated_ids: ["99887766554433"] } },
  }, ["6948123456789012345"]);
  assert.deepEqual(harvested.sort(), ["SF102030405060", "YT758000111222"]);

  const activeRows = filterActiveShippedWaybillTexts(["订单 6948111 运单 YD111111111111 已取消寄件", "订单 6948111 运单 YD222222222222 待揽收 取消寄件"]);
  assert.equal(activeRows.length, 1);
  assert.match(activeRows[0]!, /YD222222222222/);

  assert.equal(evaluateCancelPickupAfterState({ afterRowText: "", pageCancelledText: false, isLoading: true, hasExplicitEmptyState: false, renderedRowCount: 0 }).outcome, "cancel_failed");
  assert.equal(evaluateCancelPickupAfterState({ afterRowText: "", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: false, renderedRowCount: 0 }).outcome, "cancel_failed");
  assert.equal(evaluateCancelPickupAfterState({ afterRowText: "", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: true, renderedRowCount: 0 }).outcome, "cancelled");
  assert.equal(evaluateCancelPickupAfterState({ afterRowText: "订单 6948111 已取消", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: false, renderedRowCount: 1 }).outcome, "cancel_failed");
  assert.equal(evaluateCancelPickupAfterState({ afterRowText: "订单 6948111 已取消寄件", pageCancelledText: false, isLoading: false, hasExplicitEmptyState: false, renderedRowCount: 1 }).outcome, "cancelled");
});

test("S-12: OpenAPI driver checks err_no, honors allowAutoIncrease===false, paginates & classifies aftersales, and keeps browser auto-cancel & self-check", async () => {
  const httpTransport = createHttpDoudianOpenApiTransport({ appKey: "k", appSecret: "s", accessToken: "t" }, (async () => ({ ok: true, status: 200, json: async () => ({ err_no: 40002, message: "access_token expired" }) })) as unknown as typeof fetch);
  await assert.rejects(() => httpTransport.call("order.searchList", {}), /err_no=40002/);

  const syncedBatches: Array<Record<string, unknown>> = [];
  const openApi = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    cloud: makeMockCloud({
      "admin.lookupOrderFulfillmentCard": (p) => ({ found: true, externalOrderId: String(p.externalOrderId), isMakingOrPast: p.externalOrderId === "69485550001" }),
      "admin.commitDouyinCsv": () => ({ createdPackages: 2, mergedOrders: 0, cancelledPreMake: 0 }),
    }),
    transport: {
      async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown>): Promise<T> {
        if (method === "sku.list") return { sku_list: [{ out_sku_id: params.out_sku_id, stock_num: params.out_sku_id === "TZ-SASA-01" ? 5 : 15 }] } as unknown as T;
        if (method === "sku.syncStockBatch") { syncedBatches.push(params); return {} as T; }
        const pg = Number(params.page ?? 0);
        if (method === "order.searchList") return { total: 2, shop_order_list: [{ order_id: pg === 0 ? "69485550001" : "69485550002", sku_code: "TZ-SASA-01", qty: 1, pay_amount: 5800 }] } as unknown as T;
        if (method === "afterSale.List") return { total: 2, items: [{ order_info: { shop_order_id: pg === 0 ? "69485550001" : "69485550002" }, after_sale_info: { after_sale_status_desc: pg === 0 ? "退款中" : "买家已撤销" } }] } as unknown as T;
        return {} as T;
      },
    },
  });
  const stockRes = await openApi.syncProductSafeStocks([
    { skuCode: "TZ-SASA-01", productId: "p1", targetStock: 12, allowAutoIncrease: false },
    { skuCode: "TZ-PAPA-01", productId: "p2", targetStock: 8, allowAutoIncrease: false },
  ]);
  assert.equal(stockRes.updated, 1); assert.equal(stockRes.skippedAligned, 1);
  assert.deepEqual(syncedBatches, [{ product_id: "p2", out_sku_id: "TZ-PAPA-01", stock_num: 8 }]);

  const pullRes = await openApi.pullOrdersAndAftersales();
  assert.equal(pullRes.ordersCount, 2); assert.equal(pullRes.aftersalesCount, 1);
  assert.equal(pullRes.skippedClosedAftersales, 1);
  assert.deepEqual(pullRes.highRiskMakingRefunds, ["69485550001"]);

  let cancelCalled = 0, browserAddressProbeCalled = 0;
  const wsOpen = createWorkstationServer({
    statePath: null, queuePath: null, initialConfig: { channelDriver: "doudian_openapi", cloudAdminToken: "tok_open" },
    openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    cloudClient: makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ entity: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi" } }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.overview": () => ({ aftersaleCases: [{ packageId: "pkg_c1", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["69485550099"], trackingNo: "YD999" }] }),
    }),
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        addresses: () => { browserAddressProbeCalled++; return { data: { normal_address_count: 5, list: [] } }; },
        aftersales: { data: { items: [] } },
      }),
      async cancelOnlinePostPickup() { cancelCalled++; return { outcome: "cancelled", detail: "已自动取消" }; },
    }),
  });
  try {
    const sc = await wsOpen.engine.runSelfCheck({ mode: "light", force: true });
    assert.equal(browserAddressProbeCalled, 1);
    assert.equal(sc.items.find((i) => i.id === "doudian_session")?.status, "pass");
    wsOpen.adapter.pullOrdersAndAftersales = async () => ({ driver: "doudian_openapi", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] });
    await wsOpen.engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(cancelCalled, 1);
  } finally { await wsOpen.closeTransport(); wsOpen.wsHub.closeAll(); }
});

test("A-01: Strict origin allowlist, X-Workstation-Token on HTTP & WS, minimal /health, and cloudEndpointUrl allowlist", async () => {
  assert.equal(isAllowedWorkstationOrigin("https://attacker.tcloudbaseapp.com"), false);
  assert.equal(isAllowedWorkstationOrigin("https://attacker.service.tcloudbase.com"), false);
  assert.equal(isAllowedWorkstationOrigin("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), false);
  assert.equal(isAllowedWorkstationOrigin("https://cloud1-d8g0zdtwsc86f0ed8.tcloudbaseapp.com"), true);
  assert.equal(isAllowedCloudEndpointUrl("http://127.0.0.1:3880/wxtz-api"), true);
  assert.equal(isAllowedCloudEndpointUrl("https://cloud1-d8g0zdtwsc86f0ed8.service.tcloudbase.com/wxtz-api"), true);
  assert.equal(isAllowedCloudEndpointUrl("https://evil.attacker.com/exfil"), false);

  await withWorkstationServer({}, async ({ ws, port, req }) => {
    assert.ok(ws.workstationToken.length >= 32);
    const h = await req("/health", { noToken: true });
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true, status: "ok", authRequired: true });
    assert.equal(h.headers.get("access-control-allow-headers")?.includes("X-Workstation-Token"), true);

    assert.equal((await req("/api/workstation/status", { noToken: true })).status, 401);
    assert.equal((await req("/api/workstation/status", { headers: { "X-Workstation-Token": "wrong-token" } })).status, 401);
    assert.equal((await req("/api/workstation/status")).status, 200);
    assert.equal((await req("/api/workstation/config", { body: { cloudEndpointUrl: "https://evil.attacker.com/steal" } })).status, 400);

    const wsUpgradeStatus = (reqPath: string) => new Promise<number>((resolve, reject) => {
      const sock = net.createConnection(port, "127.0.0.1", () => sock.write(`GET ${reqPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`));
      sock.once("data", (buf) => { const m = /HTTP\/1\.1\s+(\d+)/.exec(buf.toString("utf8").split("\r\n")[0] ?? ""); sock.destroy(); resolve(m ? Number(m[1]) : 0); });
      sock.on("error", reject);
    });
    assert.equal(await wsUpgradeStatus("/"), 401);
    assert.equal(await wsUpgradeStatus("/?token=wrong"), 401);
    assert.equal(await wsUpgradeStatus(`/?token=${ws.workstationToken}`), 101);
  });
});

test("F-01: Multi-SKU clone listing rejects missing -CUST SKU in readback and stock drawer exact SKU matcher rejects prefix collisions", async () => {
  assert.equal(matchesExactSkuToken("常规款 TZ-MOMO-01 库存 10", "TZ-MOMO-01"), true);
  assert.equal(matchesExactSkuToken("定制款 TZ-MOMO-01-CUST 库存 10", "TZ-MOMO-01"), false);
  assert.equal(matchesExactSkuToken("定制款 TZ-MOMO-01-CUST 库存 10", "TZ-MOMO-01-CUST"), true);

  await withTempDir("wxtz-f01-", async (tmpDir) => {
    const spec = makeDraftSpec("TZ-MOMO-01", { skus: [{ specLabel: "常规款", skuCode: "TZ-MOMO-01", priceFen: 5800, initialSafeStock: 6 }, { specLabel: "定制款", skuCode: "TZ-MOMO-01-CUST", priceFen: 6800, initialSafeStock: 4 }] });
    const failRes = await withTestBrowserLock((lockToken) => runProductCloneWriter(spec, {
      locators: loadEffectiveLocators(), fallbackOutputDir: tmpDir, lockToken,
      transport: makeTransport({ async executeCloneListing({ spec: s }) { return { ok: true, mode: "SaveDraft", readback: { title: s.title, skuCodes: ["TZ-MOMO-01"], pricesFen: [5800], stocks: [6] }, checkPassed: true, checkMessages: [] }; } }),
    }));
    assert.equal(failRes.ok, false); assert.equal(failRes.mode, "XlsxFallback");
    assert.ok(failRes.fallbackXlsxFilePath && fs.existsSync(failRes.fallbackXlsxFilePath));

    const okRes = await withTestBrowserLock((lockToken) => runProductCloneWriter(spec, { locators: loadEffectiveLocators(), fallbackOutputDir: tmpDir, lockToken, transport: makeTransport() }));
    assert.equal(okRes.ok, true);
  });
});

test("F-04: Day 1 + Day 2 shipping bill reconciliation against cloud produces exact 380 fen (never 680 double-count)", async () => {
  const now = 1_764_200_000_000;
  const { db, cloud } = await makeSeededCloud(now);
  const f04OrdId = asOrderId("ord_f04_1"), f04PkgId = asPackageId("pkg_f04_1"), f04ShipId = shipmentId(f04PkgId);
  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.ORDERS, { _id: f04OrdId, channel: "douyin_online", doudianShopId: "D1", skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid", createdAt: now, updatedAt: now } satisfies OrderDoc);
    await db.insert(COLLECTIONS.ORDER_PACKAGES, { _id: f04PkgId, channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", orderIds: [f04OrdId], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [], totalMin: 90, status: "shipped", isReadyStockReuse: false, attemptCount: 1, reviewMode: "skip", dispatchableAt: now, version: 1, updatedAt: now } satisfies OrderPackageDoc);
    assert.equal((await db.insert(COLLECTIONS.SHIPMENTS, { _id: f04ShipId, packageId: f04PkgId, fulfillMode: "douyin_online", trackingNo: asTrackingNo("ZT758000999"), pickupRetryCount: 0, status: "in_transit", pickedUpAt: now, version: 1, updatedAt: now } satisfies ShipmentDoc)).inserted, true);
  });

  const day1 = parseDoudianShippingBillJson({ data: { list: [{ id: "B1", logisticsNo: "ZT758000999", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" }] } });
  assert.equal(day1.bills.length, 1);
  await cloud.invoke("admin.reconcileDouyinShippingBills", { bills: day1.bills });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, f04ShipId))?.shippingCostFen, 300);

  const day2 = parseDoudianShippingBillJson({ data: { list: [{ id: "B1", logisticsNo: "ZT758000999", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" }, { id: "B2", logisticsNo: "ZT758000999", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8" }] } });
  assert.equal(day2.bills.length, 2);
  await cloud.invoke("admin.reconcileDouyinShippingBills", { bills: day2.bills });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, f04ShipId))?.shippingCostFen, 380);
});

test("C-06: Order IDs containing 401 and generic business FORBIDDEN do NOT trip paused_auth; explicit auth errors do", () => {
  for (const [msg, expected] of [
    ["订单 6948123401567890123 同步失败", "transient"], ["[FORBIDDEN] 该 SKU 无权修改", "transient"],
    ["HTTP_401 Unauthorized", "auth"], ["HTTP 401 login required", "auth"], ["AUTH_EXPIRED: 登录已过期", "auth"],
    ["TOKEN_EXPIRED", "auth"], ["未登录", "auth"], ["令牌已过期", "auth"], ["工作站正忙（当前阶段：发件中）", "busy"],
  ] as const) assert.equal(classifyTaskError(new Error(msg)), expected);
});

test("Q-01: Busy engine defers queued tasks without burning attempts and CST daily scheduler fires 09:30 reconcile & 15:30 dispatch once after success", async () => {
  let busy = true, execCalls = 0, clock = 1_764_300_000_000;
  const q = new WorkstationTaskQueue({
    queuePath: null, maxAttempts: 2, busyRetryDelayMs: 50, nowFn: () => clock, isBusy: () => busy,
    executor: async () => { if (++execCalls === 1) throw new Error("工作站正忙（当前阶段：同步中），请稍后再试"); return { ok: true }; },
  });
  try {
    q.enqueue({ kind: "reconcile", idempotencyKey: "q01_busy_test" });
    await q.drain(); assert.equal(q.getSnapshot().tasks[0]!.attempts, 0); assert.equal(q.getSnapshot().counts.dead_letter, 0);
    busy = false;
    await q.drain(); assert.equal(q.getSnapshot().tasks[0]!.attempts, 0); assert.equal(q.getSnapshot().counts.dead_letter, 0);
    clock += 100;
    await q.drain(); assert.equal(q.getSnapshot().counts.succeeded, 1);
  } finally { q.dispose(); }

  let reconcileCount = 0, dispatchCount = 0, failOnce = true;
  await withEngine({
    cloud: makeMockCloud({ "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }) }),
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" },
    adapterOverrides: {
      reconcileParcelsAndBills: async () => { reconcileCount++; if (failOnce) { failOnce = false; throw new Error("temporary reconcile glitch"); } return { driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 }; },
      executeDispatchWave: async () => { dispatchCount++; return { driver: "ego_cdp", dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0 }; },
    },
  }, async ({ engine }) => {
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-09T09:15:00+08:00"))).triggered, "none");
    const t0935 = Date.parse("2026-12-09T09:35:00+08:00");
    await assert.rejects(() => engine.tickDailySchedule(t0935), /temporary reconcile glitch/); assert.equal(reconcileCount, 1);
    assert.equal((await engine.tickDailySchedule(t0935 + 60_000)).triggered, "none"); assert.equal(reconcileCount, 1);
    assert.equal((await engine.tickDailySchedule(t0935 + 5 * 60_000)).triggered, "reconcile"); assert.equal(reconcileCount, 2);
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-09T10:00:00+08:00"))).triggered, "none"); assert.equal(reconcileCount, 2);
    const t1535 = Date.parse("2026-12-09T15:35:00+08:00");
    assert.equal((await engine.tickDailySchedule(t1535)).triggered, "dispatch"); assert.equal(dispatchCount, 1);
    assert.equal((await engine.tickDailySchedule(t1535 + 60_000)).triggered, "none"); assert.equal(dispatchCount, 1);
  });
});

test("Q-02: SalesChannelAdapter rethrows AUTH/CAPTCHA/compliance errors, persists fallback .xlsx on disk, and honors allowAutoIncrease===false", async () => {
  await withTempDir("wxtz-q02-", async (tmpDir) => {
    const validSpec = makeDraftSpec("TZ-MOMO-01");
    let mode: "auth" | "captcha" | "dom_fail" = "auth";
    const errFn = () => { if (mode === "auth") throw new Error("AUTH_EXPIRED: 登录已失效"); if (mode === "captcha") throw new Error("CAPTCHA_REQUIRED: 弹出滑块"); throw new Error("DOM changed"); };
    const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: makeMockAdapter({ createProductFromTemplate: async () => errFn(), syncProductSafeStocks: async () => errFn() }) as never, fallbackOutputDir: tmpDir });

    await assert.rejects(() => adapter.createProductFromTemplate({ ...validSpec, title: "全网最低公益手工钩织毛线momo小花挂件" }), /违规|禁用词|建品前置校验拦截/);
    for (const [m, re] of [["auth", /AUTH_EXPIRED/], ["captcha", /CAPTCHA_REQUIRED/]] as const) {
      mode = m;
      await assert.rejects(() => adapter.createProductFromTemplate(validSpec), re);
      await assert.rejects(() => adapter.syncProductSafeStocks([{ skuCode: "TZ-MOMO-01", targetStock: 5 }]), re);
    }
    mode = "dom_fail";
    const prodFb = await adapter.createProductFromTemplate(validSpec);
    assert.equal(prodFb.mode, "XlsxFallback");
    assert.ok(prodFb.fallbackXlsxFilePath && fs.statSync(prodFb.fallbackXlsxFilePath).size > 100);
    const stockFb = await adapter.syncProductSafeStocks([{ skuCode: "TZ-MOMO-01", currentShelfStock: 10, targetStock: 5, allowAutoIncrease: false }]);
    assert.ok(stockFb.fallbackXlsxFilePath && fs.existsSync(stockFb.fallbackXlsxFilePath));

    const xlsx = generateStockUpdateXlsx([{ skuCode: "TZ-SKIP-UP", currentShelfStock: 3, targetStock: 10, allowAutoIncrease: false }, { skuCode: "TZ-SKIP-UNKNOWN", targetStock: 10, allowAutoIncrease: false }, { skuCode: "TZ-CAP-DOWN", currentShelfStock: 10, targetStock: 4, allowAutoIncrease: false }]);
    assert.equal(xlsx.rowCount, 1);
    const parsedRows = await parseSpreadsheetBytes(xlsx.buffer);
    assert.equal(parsedRows.length, 2); assert.equal(parsedRows[1]![1], "TZ-CAP-DOWN"); assert.equal(parsedRows[1]![3], "4");
  });
});

test("Q-05: egoCdpDriver reads live doudianShopId dynamically and chunks closedRefundExternalIds (<=500) & anomalyItems (<=200)", async () => {
  let liveShop = "D1";
  const commitCalls: Array<{ shopId?: string; closedLen: number }> = [], anomalyBatchSizes: number[] = [];
  const closedItems = Array.from({ length: 520 }, (_, i) => makeAftersaleJson(`694870000000000${String(i).padStart(4, "0")}`, 28));
  const anomalyParcels = Array.from({ length: 245 }, (_, i) => makeParcelJson(`ZT758000${String(i).padStart(5, "0")}`, [`694880000000000${String(i).padStart(4, "0")}`], { express: "zhongtong", exceptionList: [{ exceptionName: "滞留", statusDesc: "待处理" }] }));

  const driver = new DoudianEgoCdpDriver({
    doudianShopId: "D1", getLiveConfig: () => ({ doudianShopId: liveShop }),
    cloud: makeMockCloud({
      "admin.commitDouyinCsv": (p) => { commitCalls.push({ shopId: typeof p.doudianShopId === "string" ? p.doudianShopId : undefined, closedLen: Array.isArray(p.closedRefundExternalIds) ? p.closedRefundExternalIds.length : 0 }); return { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0 }; },
      "admin.reportDoudianAnomalies": (p) => { const items = Array.isArray(p.items) ? p.items : []; anomalyBatchSizes.push(items.length); return { ticketsCreated: items.length }; },
    }),
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({ orders: { data: [] }, aftersales: { data: { items: closedItems, total: closedItems.length } }, parcels: { data: { list: anomalyParcels } }, bills: { code: 0, data: { list: [] } } }),
    }),
  });
  liveShop = "D2";
  await driver.pullOrdersAndAftersales();
  assert.deepEqual(commitCalls, [{ shopId: "D2", closedLen: 500 }, { shopId: "D2", closedLen: 20 }]);
  const rec = await driver.reconcileParcelsAndBills();
  assert.deepEqual(anomalyBatchSizes, [200, 45]);
  assert.equal(rec.anomaliesReported, 245);
});

test("Q-08: Self-check never caches red reports, bypasses cache on heal, reads driver after L1 sync, and scopes L3/L4 queue by doudianShopId", async () => {
  const queueQueryShops: Array<string | undefined> = [];
  let simAuthExpired = true;
  const ws = createWorkstationServer({
    statePath: null, queuePath: null, initialConfig: { doudianShopId: "D2", cloudAdminToken: "" },
    openApiConfig: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D2" },
    cloudClient: makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ entity: { legalEntityId: "ltd" }, doudian: { driver: "doudian_openapi" } }),
      "admin.systemHealthCheck": () => ({ healthy: true, status: "green" }),
      "admin.listDoudianDispatchQueue": (p) => { queueQueryShops.push(typeof p.doudianShopId === "string" ? p.doudianShopId : undefined); return { groups: [] }; },
    }),
    transport: makeTransport({
      async capturePassiveJson(p) {
        if (p.pageUrl.includes("address-list") && simAuthExpired) return makeCapture(p.pageUrl, [], { finalUrl: "https://fxg.jinritemai.com/login", authRedirected: true });
        return makeCaptureByRoute({ addresses: { data: { normal_address_count: 3, list: [] } }, aftersales: { data: { items: [] } } })(p);
      },
    }),
  });
  try {
    assert.equal((await ws.engine.runSelfCheck({ mode: "light", force: false })).status, "red");
    ws.engine.updateConfig({ cloudAdminToken: "tok_healed" });
    const r2 = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(r2.fromCache, false); assert.equal(r2.status, "red");
    simAuthExpired = false;
    const rPaused = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(rPaused.status, "red");
    ws.engine.clearRiskPause();
    const r3 = await ws.engine.runSelfCheck({ mode: "light", force: false });
    assert.equal(r3.fromCache, false); assert.equal(r3.status, "green");
    assert.equal(ws.engine.getSnapshot().config.channelDriver, "doudian_openapi");
    assert.match(r3.items.find((i) => i.id === "cloud_auth_and_config")?.summary ?? "", /doudian_openapi/);
    assert.ok(queueQueryShops.includes("D2"));
    assert.equal((await ws.engine.runSelfCheck({ mode: "light", force: false })).fromCache, true);
    assert.equal((await ws.engine.runSelfCheck({ mode: "light", force: false, healedNotes: ["已刷新凭证"] })).fromCache, false);
  } finally { await ws.closeTransport(); ws.wsHub.closeAll(); }
});

test("Wave1 P0-3/P0-5/P1-2: regional CloudBase URL allowlist, multi-order WAL pending_waybill_upload + Fail-Closed crash recovery, and single tax brake", async () => {
  assert.equal(isAllowedCloudEndpointUrl("https://cloud1-d8g0zdtwsc86f0ed8-1557746601.ap-shanghai.app.tcloudbase.com/wxtz-api"), true);

  await withTempDir("wxtz-wal-w1-", async (tmpDir) => {
    const walPath = path.join(tmpDir, "wal.json"), now = Date.UTC(2026, 10, 24, 2, 0, 0);
    const { db, cloud } = await makeSeededCloud(now);
    let parcelRespCount = 0;
    const driver = new DoudianEgoCdpDriver({
      cloud, dispatchCheckpointPath: walPath, waybillRetryDelaysMs: [0],
      getLiveConfig: () => ({ doudianShopId: "D1", primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600 }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          onCall: ({ pageUrl }) => { if (pageUrl.includes("parcel")) parcelRespCount++; },
          aftersales: { code: 0, data: { total: 0, list: [] } },
        }),
        async executeOnlinePostGroup({ input }) { return makeSubmitRes(input.targetOrderIds, input.weaverNo, []); },
      }),
    });

    const w0Id = asUserId("usr_w_wal_w1");
    await db.put(COLLECTIONS.USERS, { _id: w0Id, roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "live", regionCode: "jzh", weaverNo: "ZJ26888", realName: "林测试", phone: "13800008888", acceptingOrders: true, acceptsTrial: true, restDays: [], stockQuota: {}, doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26888-林测试", creditScore: 100, consecutiveTimeouts: 0, speedFactor: 1, dailyCapacityMin: 240, createdAt: now, updatedAt: now });
    await db.put(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_w_wal_w1"), ownerUserId: w0Id, type: "weaver_send", isDefault: true, contactName: "林测试", contactPhone: "13800008888", province: "浙江省", city: "杭州市", district: "西湖区", detail: "西溪路88号", createdAt: now, updatedAt: now });
    for (const [idx, prov, city] of [["1", "浙江省", "杭州市"], ["2", "江苏省", "苏州市"]] as const) {
      const ordId = asOrderId(`ord_wal_m${idx}`);
      await db.insert(COLLECTIONS.ORDERS, { _id: ordId, channel: "douyin_online", externalOrderId: `DY_WAL_M${idx}`, skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: asFen(0), buyerShipFeeFen: asFen(0), status: "paid", createdAt: now, updatedAt: now });
      assert.equal((await db.insert(COLLECTIONS.ORDER_PACKAGES, {
        _id: asPackageId(`pkg_wal_m${idx}`), channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w0Id,
        orderIds: [ordId], externalOrderIds: [`DY_WAL_M${idx}`], totalMin: 60, attemptCount: 1, buyerProvince: prov, buyerCity: city,
        itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), skuName: "sasa", qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(300), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400), weaverShipShareFen: asFen(300), saleType: "made_to_order" }],
        reviewMode: "skip", isReadyStockReuse: false, dispatchableAt: now, updatedAt: now, version: 1,
      })).inserted, true);
    }
    await driver.executeDispatchWave({ mode: "full_auto", weaverIds: [w0Id] });
    assert.equal(loadDispatchCheckpoints(walPath)[0]?.status, "pending_waybill_upload");
    await assert.rejects(() => driver.executeDispatchWave({ mode: "full_auto", weaverIds: [w0Id] }), /Fail-Closed/);
    assert.equal(loadDispatchCheckpoints(walPath).length, 1);

    const { db: dbTax, cloud: taxCloud } = await makeSeededCloud(now);
    await dbTax.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_tax_warn"), buyerUserId: asUserId("usr_b_tax"), channel: "mp_wechat", legalEntityId: "sole_prop", skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: asFen(8_750_000), buyerShipFeeFen: asFen(0), status: "paid", createdAt: now, updatedAt: now });
    const directPlan = await taxCloud.invoke("admin.liveSafeStockPlan", { horizonDays: 5 });
    const syncedTargets: Array<{ skuCode: string; targetStock: number }> = [];
    await withEngine({
      cloud: taxCloud, initialConfig: { doudianShopId: "D1" },
      adapterOverrides: {
        async syncProductSafeStocks(targets: ReadonlyArray<{ skuCode: string; targetStock: number }>) {
          for (const t of targets) syncedTargets.push({ skuCode: t.skuCode, targetStock: t.targetStock });
          return { driver: "ego_cdp" as const, updated: targets.length, skippedAligned: 0, readbackMismatches: [], details: targets.map((t) => ({ skuCode: t.skuCode, targetStock: t.targetStock, action: "updated" as const })) };
        },
      },
    }, async ({ engine: engineTax }) => {
      await engineTax.runSafeStockCruise();
      assert.ok(syncedTargets.length > 0);
      for (const t of syncedTargets) assert.equal(t.targetStock, directPlan[t.skuCode]?.totalSafeQty);
    });
  });
});

test("Wave 3 (P1-20..P1-24): Workstation queue idempotency/retry reconcile, clone tuple alignment, fail-closed probes, OpenAPI canonical signing, and bill reversals", async () => {
  let clock = 1_700_000_000_000, dispatchAttempts = 0, reconciledBeforeRetry = false;
  const q = new WorkstationTaskQueue({
    queuePath: null, retryBackoffMs: [100], maxAttempts: 3, nowFn: () => clock,
    reconcileBeforeDispatch: async () => { reconciledBeforeRetry = true; },
    executor: async (task) => { if (task.kind === "sync_orders") return { ok: true }; if (++dispatchAttempts === 1) throw new Error("transient network reset"); return { ok: true }; },
  });
  const s1 = q.enqueue({ kind: "sync_orders", idempotencyKey: "k_once" });
  await q.drain(); assert.equal(q.getSnapshot().counts.succeeded, 1);
  const s2 = q.enqueue({ kind: "sync_orders", idempotencyKey: "k_once" });
  assert.equal(s2.deduplicated, true); assert.equal(s2.task.id, s1.task.id);
  q.enqueue({ kind: "dispatch", idempotencyKey: "k_disp_1" });
  await q.drain();
  const rt = q.getSnapshot().tasks.find((t) => t.idempotencyKey === "k_disp_1");
  assert.equal(rt?.status, "retrying"); assert.equal(rt?.requiresReconcileBeforeRetry, true);
  clock += 200; await q.drain();
  assert.equal(reconciledBeforeRetry, true); assert.equal(dispatchAttempts, 2);
  q.dispose();

  let verifiedProbeCalled = false;
  const healerServer = http.createServer((_req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ selector: "#real-title" })); });
  await new Promise<void>((r) => healerServer.listen(0, "127.0.0.1", r));
  const healerPort = (healerServer.address() as net.AddressInfo).port;
  let misaligned: Awaited<ReturnType<typeof runProductCloneWriter>>;
  try {
    misaligned = await withTestBrowserLock((lockToken) => runProductCloneWriter(
      makeDraftSpec("W3-SKU-01", { title: "手工钩织波浪花束毛线包挂件测试款", skus: [{ specLabel: "常规", skuCode: "W3-SKU-01", priceFen: 5800, initialSafeStock: 6 }, { specLabel: "定制", skuCode: "W3-SKU-02", priceFen: 6800, initialSafeStock: 6 }] }),
      {
        locators: loadEffectiveLocators(), healerUrl: `http://127.0.0.1:${healerPort}/heal`, fallbackOutputDir: os.tmpdir(), lockToken,
        transport: makeTransport({
          async executeCloneListing(params) {
            if (params.verifySelectorOnly) { verifiedProbeCalled = params.verifySelectorOnly.candidateSelector === "#real-title"; return { ok: verifiedProbeCalled, mode: "ReadyForHumanPublish", readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] }, checkPassed: verifiedProbeCalled, checkMessages: [] }; }
            return { ok: true, mode: "SaveDraft", ariaSnapshot: "textbox 'Title'", readback: { title: params.spec.title, skuCodes: ["W3-SKU-01", "W3-SKU-02"], pricesFen: [6800, 5800], stocks: [6, 6] }, checkPassed: true, checkMessages: [] };
          },
        }),
      },
    ));
  } finally { await new Promise<void>((r) => healerServer.close(() => r())); }
  assert.equal(misaligned.ok, false); assert.equal(misaligned.mode, "XlsxFallback"); assert.equal(verifiedProbeCalled, true);
  if (misaligned.fallbackXlsxFilePath && fs.existsSync(misaligned.fallbackXlsxFilePath)) fs.unlinkSync(misaligned.fallbackXlsxFilePath);

  const emptyDriver = new DoudianEgoCdpDriver({ transport: makeTransport({ async capturePassiveJson({ pageUrl }) { return makeCapture(pageUrl); } }) });
  await assert.rejects(() => emptyDriver.probeSessionAndAddressBook(), /HTTP 200/);
  await assert.rejects(() => emptyDriver.probeActiveAftersalesFast(), /未捕获到有效的售后列表/);

  const seenUrls: string[] = [], seenBodies: string[] = [];
  const oaTransport = createHttpDoudianOpenApiTransport({ appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test", baseUrl: "https://openapi.example.test" }, (async (url: string | URL, init?: RequestInit) => {
    seenUrls.push(new URL(String(url)).toString()); seenBodies.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ err_no: 0, data: { addresses: [{ id: "a1", user_name: "D1-ZJ26010-陈姨", is_default: 0, is_send_default: 0 }] } }), { status: 200 });
  }) as typeof fetch);
  await oaTransport.call("order.searchList", { z: 1, nested: { b: 2, a: 3 }, a: 0 });
  assert.equal(seenBodies[0], '{"a":0,"nested":{"a":3,"b":2},"z":1}');
  const sentTs = new URL(seenUrls[0]!).searchParams.get("timestamp") ?? "";
  assert.match(sentTs, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  assert.ok(Math.abs(Date.parse(sentTs.replace(" ", "T") + "Z") - (Date.now() + 8 * 3600_000)) < 15_000);

  const oa = new DoudianOpenApiDriver({ config: { appKey: "k_test", appSecret: "sec_test", accessToken: "tok_test" }, transport: oaTransport });
  assert.equal((await oa.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ2601", inFlightPackageCount: 0 })).safeToDelete, false);

  const bareBadUnitParsed = parseDoudianShippingBillJson({ data: { list: [{ id: "r_bad_unit", logisticsNo: "YT999", settlementAmount: 5 }] } });
  assert.equal(bareBadUnitParsed.bills.length, 0);
  assert.equal(bareBadUnitParsed.errors.length, 1);

  const billParsed = parseDoudianShippingBillJson({ data: { list: [{ id: "r_cancel", chargeNo: "77001", settlementAmount: -300, settlementAmountYuan: "-3", extendMap: { charge_node: "ONLINE-DELIVER_Order_Canceled" } }, { id: "r_adj", logisticsNo: "YT999", settlementAmountYuan: "-1.20" }, { id: "r_yuan_explicit", logisticsNo: "YT999", settlementAmount: 5, amountUnit: "yuan" }] } });
  assert.equal(billParsed.cancelledRefundRowsSkipped, 0); assert.equal(billParsed.bills.length, 3);
  const ytBills = billParsed.bills.filter((b) => b.trackingNo === "YT999");
  assert.equal(ytBills[0]?.totalCostFen, 500); assert.equal(ytBills[1]?.totalCostFen, -120);
  const adjRow = billParsed.bills.find((b) => b.totalCostFen === -120)!;

  const billNow = 1_760_000_000_000;
  const { db: dbBill, cloud: billCloud } = await makeSeededCloud(billNow);
  const w3OrdId = asOrderId("ord_w3_neg_1"), w3PkgId = asPackageId("pkg_w3_neg_1"), w3ShipId = shipmentId(w3PkgId);
  await dbBill.seedBatch(async () => {
    await dbBill.insert(COLLECTIONS.ORDERS, { _id: w3OrdId, channel: "douyin_online", doudianShopId: "D1", skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid", createdAt: billNow, updatedAt: billNow } satisfies OrderDoc);
    await dbBill.insert(COLLECTIONS.ORDER_PACKAGES, { _id: w3PkgId, channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", orderIds: [w3OrdId], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [], totalMin: 90, status: "shipped", isReadyStockReuse: false, attemptCount: 1, reviewMode: "skip", dispatchableAt: billNow, version: 1, updatedAt: billNow } satisfies OrderPackageDoc);
    await dbBill.insert(COLLECTIONS.SHIPMENTS, { _id: w3ShipId, packageId: w3PkgId, fulfillMode: "douyin_online", trackingNo: asTrackingNo("YT999"), status: "in_transit", pickedUpAt: billNow, pickupRetryCount: 0, version: 1, updatedAt: billNow } satisfies ShipmentDoc);
  });
  await billCloud.invoke("admin.reconcileDouyinShippingBills", { bills: [{ trackingNo: "YT999", totalCostFen: 500, billKey: "YT999|id:d1" }] });
  await billCloud.invoke("admin.reconcileDouyinShippingBills", { bills: [adjRow] });
  assert.equal((await dbBill.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, w3ShipId))?.shippingCostFen, 380);
  await assert.rejects(() => billCloud.invoke("admin.reconcileDouyinShippingBills", { bills: [{ trackingNo: "YT999", totalCostFen: -500, billKey: "YT999|id:d3_over" }] }), /净运费为负/);
});

test("Page-JSON optimization: overflow evaluator, time-bounds, watermark fail-closed, syncCursors, batch lookup & same-page reuse", async () => {
  const vOk = evaluatePageCaptureOverflow({ endpoint: "orderList", totalReported: 120, capturedCount: 120, maxPages: 50, truncated: false, stopReason: "completed" });
  assert.equal(vOk.overflow, false); assert.equal(vOk.recommendedMode, "page_json");
  assert.equal(evaluatePageCaptureOverflow({ endpoint: "aftersaleList", totalReported: 1733, capturedCount: 100, maxPages: 30, truncated: false, stopReason: "watermark_reached" }).overflow, false);
  const vTrunc = evaluatePageCaptureOverflow({ endpoint: "orderList", totalReported: 950, capturedCount: 950, maxPages: 50, truncated: true, stopReason: "max_pages_reached" });
  assert.equal(vTrunc.overflow, true); assert.equal(vTrunc.recommendedMode, "scheduled_csv");

  const bounds = extractCaptureItemTimeBounds({ data: { total: 1733, items: [{ after_sale_info: { apply_time: 1_796_700_000, update_time: 1_796_787_391 } }, { after_sale_info: { apply_time: 1_796_647_000_000 } }] } });
  assert.deepEqual([bounds.total, bounds.count, bounds.parsedCount, bounds.maxSec, bounds.minSec], [1733, 2, 2, 1_796_787_391, 1_796_647_000]);

  const sampleAfterBody = { data: { total: 1733, items: [{ after_sale_info: { after_sale_status: 12 }, order_info: { shop_order_id: "69590001" } }] } };
  assert.doesNotThrow(() => assertValidAftersaleCapture(makeCapture("https://fxg.jinritemai.com/aftersale", [{ url: "/after_sale/pc/list", status: 200, body: sampleAfterBody }], { pagesCaptured: 1, truncated: false, stopReason: "watermark_reached" }), "测试"));
  assert.throws(() => assertValidAftersaleCapture(makeCapture("https://fxg.jinritemai.com/aftersale", [{ url: "/after_sale/pc/list", status: 200, body: sampleAfterBody }], { pagesCaptured: 1, truncated: true, stopReason: "max_pages_reached", overflowSuggestedCsv: true }), "测试"), /定时导出 CSV/);

  const capturedCalls: Array<{ url: string; preferMaxPageSize?: boolean; stopBeforeEpochSec?: number; maxPages?: number }> = [];
  const cloudActions: string[] = [];
  let savedCursors: { aftersaleWatermarkSec?: number } | undefined;
  const testNowSec = Math.floor(Date.now() / 1000), newerTs = testNowSec - 60;
  const pullRes = await new DoudianEgoCdpDriver({
    initialSyncCursors: { aftersaleWatermarkSec: testNowSec - 7200 }, onSyncCursors: (next) => { savedCursors = next; },
    cloud: makeMockCloud({
      "admin.batchLookupOrderFulfillmentCards": (p) => ({ cards: Object.fromEntries(((p.externalOrderIds as string[]) ?? []).map((id) => [id, { found: true, externalOrderId: id, isMakingOrPast: id.endsWith("001") }])) }),
      "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1 }),
    }, (a) => cloudActions.push(a)),
    transport: makeTransport({
      async capturePassiveJson(p) {
        capturedCalls.push({ url: p.pageUrl, preferMaxPageSize: p.preferMaxPageSize, stopBeforeEpochSec: p.stopBeforeEpochSec, maxPages: p.maxPages });
        if (p.pageUrl.includes("aftersale")) return makeCapture(p.pageUrl, [{ url: "/after_sale/pc/list", status: 200, body: { data: { total: 1733, items: [{ after_sale_info: { after_sale_status: 6, update_time: newerTs }, order_info: { shop_order_id: "6959000100000000001" } }, { after_sale_info: { after_sale_status: 6, update_time: newerTs - 1000 }, order_info: { shop_order_id: "6959000100000000002" } }] } } }], { pagesCaptured: 1, pageSizeObserved: 100, totalReported: 1733, newestItemEpochSec: newerTs, truncated: false, stopReason: "watermark_reached" });
        return makeCapture(p.pageUrl, [{ url: "/api/order/searchlist", status: 200, body: { data: [] } }], { pagesCaptured: 1, pageSizeObserved: 10, totalReported: 0, truncated: false, stopReason: "completed" });
      },
    }),
  }).pullOrdersAndAftersales();
  assert.equal(pullRes.aftersalesCount, 2); assert.deepEqual(pullRes.highRiskMakingRefunds, ["6959000100000000001"]);
  assert.equal(pullRes.overflowWarning?.overflow, false); assert.equal(savedCursors?.aftersaleWatermarkSec, newerTs);
  assert.equal(cloudActions.filter((a) => a === "admin.batchLookupOrderFulfillmentCards").length, 1);
  assert.equal(cloudActions.includes("admin.lookupOrderFulfillmentCard"), false);
  const afterCall = capturedCalls.find((c) => c.url.includes("aftersale"));
  assert.equal(afterCall?.preferMaxPageSize, true); assert.ok((afterCall?.stopBeforeEpochSec ?? 0) > 0);

  const reuseFlags: Array<boolean | undefined> = [];
  await withTestBrowserLock((lockToken) => runDispatchWaveWriter({
    locators: loadEffectiveLocators(), lockToken,
    groups: [makeDispatchGroup({ weaverId: "usr_ZJ26101", weaverNo: "ZJ26101", orderIds: ["6959111111111111111"] }), makeDispatchGroup({ weaverId: "usr_ZJ26102", weaverNo: "ZJ26102", orderIds: ["6959222222222222222"] })],
    liveRefundedOrderIds: [], primaryCarrier: "韵达快递", fallbackCarrier: "中通快递", maxFreightFen: 600,
    transport: makeTransport({
      async executeOnlinePostGroup({ input }) {
        reuseFlags.push(input.reuseCurrentPage);
        return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`YD${input.targetOrderIds[0]!.slice(-6)}`]);
      },
    }),
  }, { mode: "full_auto" }));
  assert.deepEqual(reuseFlags, [false, true]);

  const cap2Calls: Array<{ url: string; preferMaxPageSize?: boolean; stopBeforeEpochSec?: number; maxPages?: number }> = [];
  let saved2Cursors: { aftersaleWatermarkSec?: number; parcelWatermarkSec?: number; shippingBillWatermarkSec?: number } | undefined;
  const driver2 = new DoudianEgoCdpDriver({
    initialSyncCursors: { aftersaleWatermarkSec: testNowSec - 7200, parcelWatermarkSec: testNowSec - 3600, shippingBillWatermarkSec: testNowSec - 3600 },
    onSyncCursors: (next) => { saved2Cursors = next; },
    cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [] }) }),
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        onCall: (p) => cap2Calls.push({ url: p.pageUrl, preferMaxPageSize: p.preferMaxPageSize, stopBeforeEpochSec: p.stopBeforeEpochSec, maxPages: p.maxPages }),
        aftersales: { data: { total: 1733, items: [makeAftersaleJson("6959000100000000099", 6, { update_time: newerTs })] } },
        parcels: { data: { total: 1, data: [] } },
        bills: { code: 0, data: { list: [] } },
        extra: { pagesCaptured: 1, pageSizeObserved: 100, totalReported: 1733, newestItemEpochSec: newerTs, truncated: false, stopReason: "watermark_reached" },
      }),
    }),
  });
  await driver2.executeDispatchWave({ mode: "full_auto" });
  const preAfter = cap2Calls.find((c) => c.url.includes("aftersale"));
  assert.equal(preAfter?.preferMaxPageSize, true); assert.equal(preAfter?.maxPages, 30);
  assert.ok(Math.abs((preAfter?.stopBeforeEpochSec ?? 0) - (testNowSec - 30 * 86400)) <= 5);
  assert.equal(saved2Cursors?.aftersaleWatermarkSec, newerTs);

  await driver2.reconcileParcelsAndBills();
  const parcelReconcileCall = cap2Calls.find((c) => c.url.includes("parcelCenter"));
  const billReconcileCall = cap2Calls.find((c) => c.url.includes("merchant-shipping") || c.url.includes("settlement"));
  assert.equal(parcelReconcileCall?.maxPages, 60); assert.equal(parcelReconcileCall?.preferMaxPageSize, true);
  assert.ok(Math.abs((parcelReconcileCall?.stopBeforeEpochSec ?? 0) - (testNowSec - 14 * 86400)) <= 5);
  assert.equal(billReconcileCall?.maxPages, 60); assert.equal(billReconcileCall?.preferMaxPageSize, true);
  assert.ok(Math.abs((billReconcileCall?.stopBeforeEpochSec ?? 0) - (testNowSec - 3600 - 24 * 3600)) <= 5);
});

test("1-stage pipelined dispatch overlaps Phase 1 with prior upload, flushes at wave end, and fails closed on upload error", async () => {
  const mkGroups = () => [
    makeDispatchGroup({ weaverId: "usr_p1", weaverNo: "ZJ26201", orderIds: ["6959100000000000001"] }),
    makeDispatchGroup({ weaverId: "usr_p2", weaverNo: "ZJ26202", orderIds: ["6959200000000000002"] }),
  ];

  await withTempDir("wxtz-pipe-ok-", async (tmp1) => {
    const wal1 = path.join(tmp1, "dispatch-wal.json"), timeline: string[] = [];
    let releaseUpload1!: () => void;
    const upload1Barrier = new Promise<void>((r) => { releaseUpload1 = r; });
    const wave1 = await new DoudianEgoCdpDriver({
      dispatchCheckpointPath: wal1,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: mkGroups() }),
        "admin.importDouyinLogistics": async (p) => {
          const oid = (p.rows as Array<{ externalOrderId: string }>)[0]!.externalOrderId;
          timeline.push(`upload_start:${oid}`);
          if (oid === "6959100000000000001") await upload1Barrier; else await new Promise((r) => setTimeout(r, 20));
          timeline.push(`upload_done:${oid}`);
          return { pickupScheduledUpdated: 1 };
        },
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          timeline.push(`phase1:${input.weaverId}`);
          if (input.weaverId === "usr_p2") { assert.ok(!timeline.includes("upload_done:6959100000000000001")); releaseUpload1(); }
          await beforeSubmitClick?.();
          timeline.push(`phase3_submit:${input.weaverId}`);
          if (input.weaverId === "usr_p2") assert.ok(timeline.includes("upload_done:6959100000000000001"));
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`YD${input.targetOrderIds[0]!.slice(-6)}`]);
        },
      }),
    }).executeDispatchWave({ mode: "full_auto" });
    assert.equal(wave1.capturedWaybills, 2);
    assert.ok(timeline.indexOf("phase1:usr_p2") < timeline.indexOf("upload_done:6959100000000000001"));
    assert.ok(timeline.indexOf("upload_done:6959100000000000001") < timeline.indexOf("phase3_submit:usr_p2"));
    assert.ok(timeline.includes("upload_done:6959200000000000002"));
    const cps1 = loadDispatchCheckpoints(wal1);
    assert.equal(cps1.find((c) => c.weaverId === "usr_p1")?.status, "submitted");
    assert.equal(cps1.find((c) => c.weaverId === "usr_p2")?.status, "submitted");
  });

  await withTempDir("wxtz-pipe-fail-", async (tmp2) => {
    const wal2 = path.join(tmp2, "dispatch-wal.json");
    let weaver2SubmitClicked = false;
    const driver2 = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: wal2,
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: mkGroups() }),
        "admin.importDouyinLogistics": () => { throw new Error("CLOUD_UPLOAD_TIMEOUT"); },
      }),
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          if (input.weaverId === "usr_p2") weaver2SubmitClicked = true;
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, [`YD${input.targetOrderIds[0]!.slice(-6)}`]);
        },
      }),
    });
    await assert.rejects(() => driver2.executeDispatchWave({ mode: "full_auto" }), /CLOUD_UPLOAD_TIMEOUT/);
    assert.equal(weaver2SubmitClicked, false);
    const cps2 = loadDispatchCheckpoints(wal2);
    assert.equal(cps2.find((c) => c.weaverId === "usr_p1")?.status, "pending_waybill_upload");
    assert.equal(cps2.find((c) => c.weaverId === "usr_p2"), undefined);
  });
});

test("Direct-fetch wiring, 2500 overflow threshold, card prefetch reuse, and cancel_pickup_pending 30-min cooldown", async () => {
  const capKinds: Array<{ url: string; directFetchKind?: string }> = [], cloudCalls: string[] = [];
  let fakeNowMs = 1_796_825_000_000, cancelInvocations: string[] = [], pendingOutcome: "cancel_failed" | "cancelled" = "cancel_failed";
  const recentSec = Math.floor(fakeNowMs / 1000) - 60;

  const cloud = makeMockCloud({
    "admin.batchLookupOrderFulfillmentCards": (p) => ({ cards: Object.fromEntries(((p.externalOrderIds as string[]) ?? []).map((id) => [id, { found: true, externalOrderId: id, isMakingOrPast: true, statusLabel: "制作中", weaverNo: "ZJ1", skuSummary: "s" }])) }),
    "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1 }),
    "admin.overview": () => ({ aftersaleCases: [{ packageId: "pkg_fail_cooldown", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6959000000000000101"], trackingNo: "YD101" }, { packageId: "pkg_ok_cancel", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["6959000000000000102"], trackingNo: "YD102" }] }),
  }, (a) => cloudCalls.push(a));

  const egoDriver = new DoudianEgoCdpDriver({
    cloud,
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        onCall: (p) => capKinds.push({ url: p.pageUrl, directFetchKind: p.directFetchKind }),
        aftersales: { data: { total: 1733, items: [makeAftersaleJson("6959000000000000901", 6, { update_time: recentSec }), ...Array.from({ length: 1732 }, (_, idx) => makeAftersaleJson(`6959000000009${String(idx).padStart(6, "0")}`, 28, { update_time: recentSec - 60 - idx }))] } },
        parcels: { data: { total: 0, list: [] } },
        bills: { code: 0, data: { list: [] } },
        addresses: { data: { normal_address_count: 0, list: [] } },
        orders: { data: [] },
        extra: { captureMethod: "direct_fetch", pagesCaptured: 18, pageSizeObserved: 100, totalReported: 1733, newestItemEpochSec: recentSec, truncated: false, stopReason: "completed" },
      }),
      async cancelOnlinePostPickup({ externalOrderId }) {
        cancelInvocations.push(externalOrderId);
        return externalOrderId.endsWith("101") ? { outcome: pendingOutcome, detail: pendingOutcome === "cancel_failed" ? "未找到订单" : "已取消" } : { outcome: "cancelled", detail: "已取消" };
      },
    }),
  });

  await egoDriver.runReadonlySixPageSweep();
  const byHint = (sub: string) => capKinds.find((x) => x.url.includes(sub))?.directFetchKind;
  assert.deepEqual([byHint("/ffa/g/list"), byHint("address-list"), byHint("/order/list"), byHint("aftersale"), byHint("parcelCenter"), byHint("merchant-shipping")], [undefined, undefined, "orderList", "aftersaleList", "parcelCenter", "shippingBill"]);

  await withEngine({ egoDriver, cloud, nowFn: () => fakeNowMs }, async ({ engine }) => {
    cloudCalls.length = 0; cancelInvocations = [];
    const r1 = await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(r1.orders.overflowWarning?.overflow, false);
    assert.equal(r1.orders.captureMetrics?.aftersaleCaptureMethod, "direct_fetch");
    assert.equal(cloudCalls.filter((a) => a === "admin.batchLookupOrderFulfillmentCards").length, 1);
    assert.deepEqual(cancelInvocations, ["6959000000000000101", "6959000000000000102"]);

    fakeNowMs += 5 * 60_000; cancelInvocations = [];
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.deepEqual(cancelInvocations, ["6959000000000000102"]);

    fakeNowMs += 26 * 60_000; pendingOutcome = "cancelled"; cancelInvocations = [];
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.deepEqual(cancelInvocations, ["6959000000000000101", "6959000000000000102"]);
  });
});

test("Workflow upgrades: shipPolicy dual/single/manual daily scheduling & 5-min desktop alert cooldown", async () => {
  let fakeNowMs = Date.parse("2026-12-10T10:35:00+08:00"), dispatchCalls = 0, reconcileCalls = 0, activePolicy: "dual" | "single" | "manual" = "dual";
  let mockBlockedCount = 0;
  const persistedScheds: Array<{ lastReconcileDateKey?: string; lastMorningDispatchDateKey?: string; lastDispatchDateKey?: string }> = [];
  const alerts: Array<{ kind: string; title: string; message: string }> = [];
  const stubDriver = {
    driverKind: "ego_cdp" as const, setShouldAbort() {},
    async runDeltaProbe() { return makeDeltaProbe({ checkedAt: fakeNowMs, captchaDetected: true }); },
    async reconcileParcelsAndBills() { reconcileCalls++; return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 }; },
    async executeDispatchWave() {
      dispatchCalls++;
      return mockBlockedCount > 0
        ? { driver: "ego_cdp" as const, dispatchedWeavers: 1, blockedExceptions: 1, capturedWaybills: 1, haltedEarly: true, details: [{ weaverId: "w_blk", weaverNo: "ZJ1", outcome: "blocked" as const, reason: "运费超上限", trackingNos: [] }] }
        : { driver: "ego_cdp" as const, dispatchedWeavers: 1, blockedExceptions: 0, capturedWaybills: 1, details: [] };
    },
  } as unknown as DoudianEgoCdpDriver;

  await withEngine({
    egoDriver: stubDriver, cloud: makeMockCloud({ "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: activePolicy } }) }),
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto" }, initialDailySchedule: { lastReconcileDateKey: "2026-12-10" },
    onDailySchedulePersist: (s) => persistedScheds.push(s), notifyDesktop: (a) => alerts.push(a), nowFn: () => fakeNowMs,
  }, async ({ engine }) => {
    await engine.syncCloudSettings();
    assert.equal((await engine.tickDailySchedule(fakeNowMs)).triggered, "dispatch"); assert.equal(dispatchCalls, 1);
    assert.equal(persistedScheds.at(-1)?.lastMorningDispatchDateKey, "2026-12-10");
    assert.equal(persistedScheds.at(-1)?.lastDispatchDateKey, undefined);
    assert.equal((await engine.tickDailySchedule(fakeNowMs + 60_000)).triggered, "none"); assert.equal(dispatchCalls, 1);

    mockBlockedCount = 1;
    await engine.executeDispatchWave();
    assert.equal(alerts.filter((a) => a.kind === "dispatch_blocked").length, 1);
    fakeNowMs += 2 * 60_000;
    await engine.executeDispatchWave();
    assert.equal(alerts.filter((a) => a.kind === "dispatch_blocked").length, 1);

    fakeNowMs = Date.parse("2026-12-10T15:35:00+08:00");
    assert.equal((await engine.tickDailySchedule(fakeNowMs)).triggered, "dispatch");
    assert.equal(alerts.filter((a) => a.kind === "dispatch_blocked").length, 2);
    assert.equal(persistedScheds.at(-1)?.lastDispatchDateKey, undefined);

    mockBlockedCount = 0;
    fakeNowMs += 5 * 60_000 + 1000;
    assert.equal((await engine.tickDailySchedule(fakeNowMs)).triggered, "dispatch");
    assert.equal(persistedScheds.at(-1)?.lastDispatchDateKey, "2026-12-10");

    activePolicy = "manual"; await engine.syncCloudSettings();
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T09:35:00+08:00"))).triggered, "reconcile"); assert.equal(reconcileCalls, 1);
    const beforeManual = dispatchCalls;
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T10:35:00+08:00"))).triggered, "none");
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-11T15:35:00+08:00"))).triggered, "none");
    assert.equal(dispatchCalls, beforeManual);

    await engine.runDeltaProbe();
    assert.equal(alerts.filter((a) => a.kind === "risk_captcha").length, 1);
  });
});

test("Autopilot Wave 6: probeRiskRecovery auto-clears riskPaused & boolean switches (desktopNotifyEnabled, autoReconcileDaily, config/probe HTTP)", async () => {
  let captchaActive = true, reconcileCalls = 0;
  const alerts: Array<{ kind: string; title: string; message: string }> = [];
  const stubDriver = {
    setShouldAbort() {},
    async runDeltaProbe() { return makeDeltaProbe({ ok: !captchaActive, captchaDetected: captchaActive }); },
    async reconcileParcelsAndBills() { reconcileCalls++; return { driver: "ego_cdp" as const, newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0, anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0 }; },
  } as unknown as DoudianEgoCdpDriver;

  await withEngine({
    egoDriver: stubDriver, cloud: makeMockCloud({}),
    initialConfig: { autopilotEnabled: true, desktopNotifyEnabled: false, autoReconcileDaily: false, autoResumeAfterVerify: true }, notifyDesktop: (a) => alerts.push(a),
  }, async ({ engine }) => {
    await engine.runDeltaProbe();
    assert.ok(engine.getSnapshot().riskPaused); assert.equal(alerts.length, 0);
    assert.equal((await engine.tickDailySchedule(Date.parse("2026-12-12T09:35:00+08:00"))).triggered, "none"); assert.equal(reconcileCalls, 0);
    assert.equal((await engine.probeRiskRecovery()).recovered, false); assert.ok(engine.getSnapshot().riskPaused);
    captchaActive = false;
    assert.equal((await engine.probeRiskRecovery()).recovered, true); assert.equal(engine.getSnapshot().riskPaused, undefined);
  });

  await withWorkstationServer({}, async ({ req }) => {
    const flags = { autoCancelUnpickedRefunds: false, autoSkipBadAddress: false, autoResumeAfterVerify: false, autoReconcileDaily: false, desktopNotifyEnabled: false };
    const cfgRes = await req("/api/workstation/config", { body: flags });
    assert.equal(cfgRes.status, 200);
    const cfgJson = (await cfgRes.json()) as { ok: boolean; data: { config: Record<string, unknown> } };
    assert.equal(cfgJson.ok, true);
    for (const k of Object.keys(flags)) assert.equal(cfgJson.data.config[k], false);

    const probeRes = await req("/api/workstation/risk-pause/probe", { body: {} });
    assert.equal(probeRes.status, 200);
    const probeJson = (await probeRes.json()) as { ok: boolean; data: { recovered: boolean; snapshot: Record<string, unknown> } };
    assert.equal(probeJson.ok, true); assert.equal(probeJson.data.recovered, true); assert.ok(probeJson.data.snapshot && typeof probeJson.data.snapshot === "object");
  });
});

test("Anti-captcha stock cruise guard: skips on delta short-circuit, enforces 60m cooldown, caps blind previewOnline probes & 6h negative cache", async () => {
  const previewCalls: string[] = [];
  let nowMs = 1_765_000_000_000;
  const shelfProducts = Array.from({ length: 8 }, (_, idx) => ({ product_id: `P_BLIND_${idx + 1}`, name: `在售商品 ${idx + 1}`, status: 0 }));
  const mkStockTransport = (prods: typeof shelfProducts) => makeTransport({
    capturePassiveJson: makeCaptureByRoute({ goods: { data: prods } }),
    async fetchProductSkuPreview(productId) { previewCalls.push(productId); return { ok: true, productId, body: { code: 0, data: { product_id: productId, req_token: "tok", spec_prices: [{ id: `SKU_${productId}`, code: `OTHER_${productId}`, stock_num: 10, sku_type: 0, spec_detail_ids: [1], price: 5800 }] } } }; },
    async executeDirectStockUpdate() { return { ok: true, skuCode: "X", previousStock: 10, readbackStock: 10 }; },
  });

  const driver = new DoudianEgoCdpDriver({ transport: mkStockTransport(shelfProducts), previewPacingMs: 0, maxBlindPreviewProbes: 3, nowFn: () => nowMs });
  const rNonWl = await driver.syncProductSafeStocks([{ skuCode: "UNMAPPED-NON-WL", targetStock: 5, allowAutoIncrease: false }]);
  assert.equal(previewCalls.length, 0); assert.equal(rNonWl.details[0]?.action, "skipped_not_found");

  const rCapped = await driver.syncProductSafeStocks([{ skuCode: "UNMAPPED-WL-CAP", targetStock: 5, allowAutoIncrease: true }]);
  assert.equal(previewCalls.length, 3); assert.match(rCapped.details[0]?.message ?? "", /防风控上限/);

  previewCalls.length = 0;
  const smallDriver = new DoudianEgoCdpDriver({ transport: mkStockTransport(shelfProducts.slice(0, 2)), previewPacingMs: 0, maxBlindPreviewProbes: 3, nowFn: () => nowMs });
  await smallDriver.syncProductSafeStocks([{ skuCode: "NO-SUCH-SKU", targetStock: 5, allowAutoIncrease: true }]);
  assert.equal(previewCalls.length, 2);
  await smallDriver.syncProductSafeStocks([{ skuCode: "NO-SUCH-SKU", targetStock: 5, allowAutoIncrease: true }]);
  assert.equal(previewCalls.length, 2);

  let stockSyncCalls = 0, shortCircuitNext = true;
  await withEngine({
    egoDriver: smallDriver, nowFn: () => nowMs, initialConfig: { enableAutoStockCruise: true, autoCancelUnpickedRefunds: false },
    cloud: makeMockCloud({ "admin.liveSafeStockPlan": () => ({ "TZ-SASA-01": { readyStock: 2, craftCapacity: 3, totalSafeQty: 5 } }), "admin.overview": () => ({ currentMonthSalesFen: 0 }), "admin.listCatalogStudioAssets": () => ({ styles: [], products: [] }), "admin.getSettings": () => ({ dispatch: { douyinHorizonDays: 5 }, entity: {} }) }),
    adapterOverrides: {
      async pullOrdersAndAftersales() { return { driver: "ego_cdp" as const, ordersCount: shortCircuitNext ? 0 : 1, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [], captureMetrics: { orderPagesCaptured: shortCircuitNext ? 0 : 1, aftersalePagesCaptured: shortCircuitNext ? 0 : 1, deltaProbeShortCircuited: shortCircuitNext, durationMs: 200 } }; },
      async syncProductSafeStocks() { stockSyncCalls++; return { driver: "ego_cdp" as const, updated: 0, skippedAligned: 0, readbackMismatches: [], details: [] }; },
    },
  }, async ({ engine }) => {
    assert.ok((await engine.runOrdersAndStockCruise()).stock); assert.equal(stockSyncCalls, 1);
    nowMs += 10 * 60_000;
    assert.equal((await engine.runOrdersAndStockCruise()).stock, undefined); assert.equal(stockSyncCalls, 1);
    nowMs += 51 * 60_000;
    shortCircuitNext = false;
    assert.ok((await engine.runOrdersAndStockCruise()).stock); assert.equal(stockSyncCalls, 2);
    nowMs += 20 * 60_000;
    assert.equal((await engine.runOrdersAndStockCruise()).stock, undefined); assert.equal(stockSyncCalls, 2);
  });
});

test("Anti-storm hardening: daily 3-attempt cap, updateConfig no-op, riskPaused persistence, Frontier todo_num=0 filter & expanded captcha classifier", async () => {
  for (const s of ["CAPTCHA challenge popped", "触发人机验证，请完成验证", "HTTP 429 bdturing verify_center 400012", "HTTP_403 blocked"]) assert.equal(classifyTaskError(s), "captcha");
  assert.equal(classifyFrontierPayloadEvents({ "230001": [{ todo_desc: "待处理售后退款", todo_num: 0 }] })[0]?.kind, "todo_update");
  assert.equal(classifyFrontierPayloadEvents({ "230001": [{ todo_desc: "待处理售后退款", todo_num: 2 }] })[0]?.kind, "aftersale_alert");

  await withTempDir("wxtz-risk-persist-", (dir) => {
    const p = path.join(dir, "state.json");
    saveWorkstationState(p, { config: { autopilotEnabled: true }, riskPaused: { kind: "captcha", reason: "CAPTCHA_REQUIRED: test", pausedAt: 1_765_000_000_000 } });
    const loaded = loadWorkstationState(p);
    assert.equal(loaded.riskPaused?.kind, "captcha"); assert.equal(loaded.riskPaused?.reason, "CAPTCHA_REQUIRED: test");
  });

  let failAttempts = 0, persistCalls = 0;
  await withEngine({
    adapterOverrides: { async reconcileParcelsAndBills() { failAttempts++; throw new Error("network timeout 504"); } },
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" }, onConfigPersist: () => { persistCalls++; },
  }, async ({ engine: eng }) => {
    const logsBefore = eng.getSnapshot().recentLogs.length;
    eng.updateConfig({ autopilotEnabled: true, reconcileTimeCst: "09:30" });
    assert.equal(persistCalls, 0); assert.equal(eng.getSnapshot().recentLogs.length, logsBefore);

    const day1 = Date.parse("2026-12-10T09:35:00+08:00");
    await assert.rejects(() => eng.tickDailySchedule(day1), /network timeout 504/); assert.equal(failAttempts, 1);
    assert.equal((await eng.tickDailySchedule(day1 + 60_000)).triggered, "none");
    await assert.rejects(() => eng.tickDailySchedule(day1 + 5 * 60_000), /network timeout 504/); assert.equal(failAttempts, 2);
    assert.equal((await eng.tickDailySchedule(day1 + 10 * 60_000)).triggered, "none");
    await assert.rejects(() => eng.tickDailySchedule(day1 + 20 * 60_000), /network timeout 504/); assert.equal(failAttempts, 3);
    assert.equal((await eng.tickDailySchedule(day1 + 4 * 3600_000)).triggered, "none"); assert.equal(failAttempts, 3);
    await assert.rejects(() => eng.tickDailySchedule(Date.parse("2026-12-11T09:35:00+08:00")), /network timeout 504/); assert.equal(failAttempts, 4);
  });
});

test("Safeguards & Digital Twin Auto-WAF E2E: local-DB write firewall, outbound rate limiter, redacted blackbox forensics & HTTP /risk-incidents", async () => {
  const STAGING_DB = "https://wxtz-staging-disabled.ap-shanghai.app.tcloudbase.com/wxtz-api";
  const PROD_DB = "https://wxtz-prod-001.ap-shanghai.app.tcloudbase.com/wxtz-api";
  const fleverProfiles = {
    D1: { logicalShopId: "D1", role: "prod_shop" as const, platformShopId: "1110001" },
    FLEVER: { logicalShopId: "FLEVER", role: "test_shop" as const, platformShopId: "900012345" },
  };
  for (const action of ["dispatch_submit", "cancel_pickup", "stock_update", "product_clone"] as const) {
    assert.throws(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianOrigin: "https://fxg.jinritemai.com", action }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianOrigin: "http://127.0.0.1:3905", action }));
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: PROD_DB, doudianOrigin: "https://fxg.jinritemai.com", action }));
    assert.throws(() => assertLiveDoudianWriteAllowed({ cloudEndpointUrl: STAGING_DB, doudianOrigin: "https://fxg.jinritemai.com", action }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
    assert.doesNotThrow(() => assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", doudianOrigin: "https://fxg.jinritemai.com", action,
      logicalShopId: "FLEVER", observedShopId: "900012345", shopProfiles: fleverProfiles,
    }));
  }

  let clock = 1_770_000_000_000, totalSleptMs = 0;
  const limiter = new DoudianOutboundLimiter({ maxPer10s: 3, maxPer60s: 6, maxHeavyGoodsPer60s: 2 }, { nowFn: () => clock, sleepFn: async (ms: number) => { totalSleptMs += ms; clock += ms; } });
  for (let i = 0; i < 3; i++) assert.equal((await limiter.acquire("/api/order/searchlist")).waitedMs, 0);
  assert.ok((await limiter.acquire("/api/order/searchlist")).waitedMs >= 10_000);
  await limiter.acquire("/product/tproduct/previewOnline");
  await limiter.acquire("/product/tproduct/previewOnline");
  assert.ok((await limiter.acquire("/product/tproduct/previewOnline")).waitedMs > 0 && totalSleptMs >= 50_000);

  const twin = await startDoudianDigitalTwin({ host: "127.0.0.1", port: 0 });
  try {
    await withTempDir("wxtz-forensics-e2e-", async (tmpIncDir) => {
      await withWorkstationServer({
        dispatchCheckpointPath: null, incidentsDir: tmpIncDir, doudianOrigin: "https://fxg.jinritemai.com",
        initialConfig: { cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api", cloudAdminToken: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.fakeSecretSig" },
        transport: makeTransport({
          async capturePassiveJson({ pageUrl }) { return makeCapture(pageUrl, [], { captchaDetected: true }); },
          async runDeltaProbe() { return makeDeltaProbe({ ok: false, durationMs: 12, captchaDetected: true, reason: "CAPTCHA_REQUIRED: 13812345678 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.sig123 __token=secret_abc" }); },
          async executeOnlinePostGroup() { throw new Error("should be blocked by firewall"); },
          async executeCloneListing() { throw new Error("should be blocked by firewall"); },
          async executeStockDrawerUpdate() { throw new Error("should be blocked by firewall"); },
          async cancelOnlinePostPickup() { throw new Error("should be blocked by firewall"); },
        }),
      }, async ({ ws, req }) => {
        await assert.rejects(() => ws.engine.executeDispatchWave({ mode: "full_auto" }), /LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB/);
        await assert.rejects(() => ws.engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true }), /LIVE_DOUDIAN_PULL_BLOCKED_ON_LOCAL_DB/);
        assert.equal((await fetch(`${twin.origin}/__chaos/config`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autoWaf: { enabled: true, maxReqPer10s: 4, maxReqPer60s: 20, maxHeavyGoodsPer60s: 2, crossEndpointContagionMs: 60_000 } }) })).status, 200);

        for (let i = 0; i < 4; i++) {
          const okRes = await fetch(`${twin.origin}/api/order/tabcnt?tab=stock_up`);
          assert.equal(((await okRes.json()) as { code?: number }).code, 0);
          ws.forensics.recordFlight({ ts: Date.now(), method: "GET", path: sanitizeDoudianUrlPath("/api/order/tabcnt?tab=stock_up&__token=secret_tok_999&mobile=13812345678"), status: okRes.status, durationMs: 12, bizCode: "0", riskKind: "ok" });
        }
        const tripRes = await fetch(`${twin.origin}/api/order/tabcnt?tab=stock_up`);
        assert.ok(tripRes.headers.get("bdturing-verify")?.includes("slide"));
        assert.equal(((await tripRes.json()) as { code?: number }).code, 400012);
        assert.equal(((await (await fetch(`${twin.origin}/api/order/searchlist?page=0&pageSize=20`)).json()) as { code?: number }).code, 400012);

        const stAfter = (await (await fetch(`${twin.origin}/__chaos/state`)).json()) as { wafMetrics: { contagionActive: boolean; autoWafTriggeredCount: number; lastAutoWafReason: string } };
        assert.equal(stAfter.wafMetrics.contagionActive, true);
        assert.ok(stAfter.wafMetrics.autoWafTriggeredCount >= 2);
        assert.match(stAfter.wafMetrics.lastAutoWafReason, /auto_waf_10s_burst/);

        await fetch(`${twin.origin}/__chaos/captcha/solve`, { method: "POST" });
        assert.equal(((await (await fetch(`${twin.origin}/api/order/tabcnt?tab=stock_up`)).json()) as { code?: number }).code, 0);

        ws.engine.updateConfig({ cloudEndpointUrl: PROD_DB });
        await assert.rejects(() => ws.engine.runOrdersAndStockCruise({ pullOnly: true, forceFull: true }), /CAPTCHA_REQUIRED/);
        assert.ok(ws.engine.getSnapshot().riskPaused?.incidentId);

        const redactedSample = redactSensitiveText("CAPTCHA_REQUIRED: 13812345678 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.sig123 __token=secret_abc order=6926100100001090012");
        for (const s of ["13812345678", "secret_abc", "sig123"]) assert.equal(redactedSample.includes(s), false);
        assert.equal(redactedSample.includes("6926100100001090012"), true);

        assert.equal((await req("/api/workstation/risk-incidents", { noToken: true })).status, 401);
        const incRes = await req("/api/workstation/risk-incidents?limit=10");
        assert.equal(incRes.status, 200);
        const incJson = (await incRes.json()) as { ok: boolean; data: { incidents: Array<{ incidentId: string; triggeredAt: number; reason: string; stats: { reqLast60s: number }; recentRequests: Array<{ path: string }>; resolvedAt?: number; recoveryMethod?: string }> } };
        assert.equal(incJson.ok, true); assert.equal(incJson.data.incidents.length, 1);
        const inc = incJson.data.incidents[0]!;
        assert.ok(inc.triggeredAt > 0); assert.equal(inc.stats.reqLast60s, 4); assert.equal(inc.recentRequests.length, 4);
        assert.equal(fs.existsSync(path.join(tmpIncDir, "index.jsonl")), true);
        const serialized = JSON.stringify(inc);
        for (const s of ["13812345678", "secret_abc", "fakeSecretSig", "sig123"]) assert.equal(serialized.includes(s), false);
        assert.equal(inc.recentRequests[0]!.path.includes("secret_tok_999"), false);
        assert.equal(redactSensitiveText("tel 13988887777 order 6926100100001090012").includes("6926100100001090012"), true);

        ws.engine.clearRiskPause("manual_resume");
        const incAfter = ((await (await req("/api/workstation/risk-incidents?limit=10")).json()) as { data: { incidents: Array<{ resolvedAt?: number; recoveryMethod?: string }> } }).data.incidents[0];
        assert.ok(incAfter?.resolvedAt); assert.equal(incAfter?.recoveryMethod, "manual_resume");
      });
    });
  } finally { await twin.close(); }
});

test("Code-health P0 regressions: incidentId restart persistence, unified redaction (wxtzrt/pair/address), and autoSkipBadAddress=false abort", async () => {
  const redacted = redactSensitiveText("token=wxtzrt_secret123 pair=wxtz-pair:ABCDEF123456 addr=浙江省嘉兴市南湖区凌公塘路88号 tel=13812345678 order=6926100100001090012");
  for (const s of ["wxtzrt_secret123", "wxtz-pair:ABCDEF123456", "凌公塘路88号", "13812345678"]) assert.equal(redacted.includes(s), false);
  assert.equal(redacted.includes("6926100100001090012"), true);

  await withTempDir("wxtz-inc-persist-", (dir) => {
    const p = path.join(dir, "state.json");
    saveWorkstationState(p, { config: { autopilotEnabled: true }, riskPaused: { kind: "captcha", reason: "CAPTCHA_REQUIRED: test", pausedAt: 1_770_000_000_000, incidentId: "inc_persist_01" } });
    assert.equal(loadWorkstationState(p).riskPaused?.incidentId, "inc_persist_01");
  });

  let adapterDispatchCalled = 0;
  await withEngine({
    adapterOverrides: { async executeDispatchWave() { adapterDispatchCalled++; return { driver: "ego_cdp" as const, dispatchedWeavers: 1, capturedWaybills: 1, blockedExceptions: 0, details: [] }; } },
    cloud: makeMockCloud({
      "admin.listDoudianDispatchQueue": () => ({
        groups: [
          { weaverId: "usr_ok", weaverNo: "W01", weaverName: "织女甲", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-W01-织女甲", orderNos: ["6926100100001090012"], packageIds: ["pkg_1"] },
          { weaverId: "usr_bad", weaverNo: "W02", weaverName: "织女乙", doudianAddrSyncState: "pending_sync", doudianAddressAlias: "", blockedReason: "未同步抖店地址", orderNos: ["6926100100001090025"], packageIds: ["pkg_2"] },
        ],
      }),
    }),
    initialConfig: { autoSkipBadAddress: false },
  }, async ({ engine: eng }) => {
    const res = await eng.executeDispatchWave({ mode: "full_auto" });
    assert.equal(adapterDispatchCalled, 0); assert.equal(res.dispatchedWeavers, 0); assert.ok(res.blockedExceptions >= 1);
  });
});

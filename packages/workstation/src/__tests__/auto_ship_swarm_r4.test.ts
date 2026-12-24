import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { shouldRethrowWithoutXlsxFallback } from "../channelRouter.ts";
import { scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver } from "../drivers/openApiDriver.ts";
import { AbortedBeforeSubmitError, processRpcBookingResult } from "../egoDriver.ts";
import { evaluateJsonAddressDeleteLocks, mergeDoudianParcelResponses } from "../jsonParsers.ts";
import { acquireWorkstationInstanceLock, createWorkstationServer } from "../server.ts";
import { DispatchWalStuckError, loadDispatchCheckpoints, saveWorkstationState } from "../stateStore.ts";
import { WorkstationTaskQueue, classifyTaskError } from "../taskQueue.ts";
import { runWeaverAddressSyncWriter } from "../writers/addressPrefillWriter.ts";
import { runStockDrawerSyncWriter } from "../writers/stockDrawerWriter.ts";
import {
  makeCapture,
  makeGoodSnap,
  makeMockCloud,
  makeTransport,
  withEngine,
  withTempDir,
  withTestBrowserLock,
  withWorkstationServer,
} from "./_helpers.ts";

const LOCATORS = loadEffectiveLocators();

test("R4-M1-06 & M1-09 & M2-10: hotFolder processed/ refund pairing, parcel signedAtMs clamp, address delete can_delete lock & alias shortCode guard", async () => {
  // M1-06: hotFolder pairs new orders.csv against recent refund CSV already archived in processed/
  await withTempDir("wxtz-r4-hot-", async (hotDir) => {
    const processedDir = path.join(hotDir, "processed");
    fs.mkdirSync(processedDir, { recursive: true });
    fs.writeFileSync(path.join(processedDir, "aftersales_recent.csv"), "\uFEFF子订单编号,售后状态,售后原因\r\n6961000000000010001,待商家审核,拍错\r\n", "utf8");
    fs.writeFileSync(
      path.join(hotDir, "orders_late.csv"),
      "\uFEFF子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\r\n6961000000000010001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\r\n",
      "utf8",
    );
    const commits: Array<Record<string, unknown>> = [];
    const cloud = makeMockCloud({ "admin.commitDouyinCsv": () => ({ createdPackages: 0, cancelledPreMake: 1 }) }, (_a, p) => commits.push(p));
    const res = await scanAndIngestCsvHotFolder({ hotFolderDir: hotDir, cloud, processedHashes: {} });
    assert.equal(res.committedOrders, 1);
    assert.equal(res.deferredUnpairedOrders.length, 0);
    assert.ok(commits.some((c) => Array.isArray(c.refundRows) && (c.refundRows as any[]).some((r) => r.externalOrderId === "6961000000000010001")));
  });

  // M1-09: mergeDoudianParcelResponses clamps signedAtMs >= pickedUpAtMs
  const mergedParcels = mergeDoudianParcelResponses([
    { url: "/api/order/searchPackageList", body: { data: { list: [{ trackNo: "YD900000009001", packageState: 3, collectTime: 1765500500, signTime: 1765500100, orderList: [{ shopOrderId: "6961000000000020001" }] }] } } },
  ]);
  assert.equal(mergedParcels.logisticsRows.length, 1);
  assert.ok((mergedParcels.logisticsRows[0]!.signedAtMs ?? 0) >= (mergedParcels.logisticsRows[0]!.pickedUpAtMs ?? 0));

  // M2-10: Lock 2 blocks canDeleteByPlatform=false & addressPrefillWriter rejects alias without matching weaverNo
  const lockCheck = evaluateJsonAddressDeleteLocks({
    targetWeaverNo: "ZJ26001",
    inFlightPackageCount: 0,
    book: {
      addAddressBlockedToday: false,
      normalAddressCount: 1,
      addresses: [{ id: "addr_1", userName: "D1-ZJ26001-林姨", weaverNo: "ZJ26001", mobile: "13800138000", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefaultReturn: false, isSendDefault: false, afterSaleNote: "", canDeleteByPlatform: false }],
    },
  });
  assert.equal(lockCheck.safeToDelete, false);
  const prefillBad = await withTestBrowserLock((lockToken) => runWeaverAddressSyncWriter(
    { kind: "prefill_new", weaverId: "usr_1", weaverNo: "ZJ26001", alias: "纯姓名无短码", contactPhone: "13800138000", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号" },
    { transport: makeTransport(), locators: LOCATORS, addressBook: { addAddressBlockedToday: false, normalAddressCount: 0, addresses: [] }, lockToken },
  ));
  assert.equal(prefillBad.readyForSmsInput, false);
  assert.match(prefillBad.blockReason ?? "", /短码/);
});

test("R4-M4 & M8-11: processRpcBookingResult verifyRes non-overwrite, OpenAPI string error rejection, corrupted WAL fail-closed, autoReship cancel-only, and multi-SKU stock drawer", async () => {
  // M4-06: verifyRes must NOT overwrite bookRes waybill and must ignore courier_canceled
  const rpcRes = processRpcBookingResult(
    ["6963000000000010001"],
    {},
    { ok: true, body: { code: 0, data: { success_deliver_list: [{ shop_order_id: "6963000000000010001", tracking_no: "YD9000111111111", logistics_company_code: "yunda" }] } } },
    { ok: true, body: { data: [{ online_send_track_status: "wait_collect", tracking_no: "YD9000999999999", order_list: [{ shop_order_id: "6963000000000010001" }] }, { online_send_track_status: "courier_canceled", tracking_no: "YD9000000000000", order_list: [{ shop_order_id: "6963000000000010001" }] }] } },
    "yunda",
  );
  assert.equal(rpcRes.capturedWaybills[0]?.trackingNo, "YD9000111111111");
  assert.ok(!rpcRes.capturedTrackingNos.includes("YD9000000000000"));

  // M4-10: OpenAPI rejects string error code "40004"
  const openApi = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    transport: { call: async () => ({ code: "40004", err_no: "40004", sub_msg: "invalid sku" }) as any },
  });
  await assert.rejects(() => openApi.syncProductSafeStocks([{ productId: "p1", skuCode: "TZ-SASA-01", targetStock: 5, currentShelfStock: 1 }]), /40004/);

  // M4-11: corrupted WAL file fails closed with DispatchWalStuckError
  await withTempDir("wxtz-r4-wal-", async (dir) => {
    const walPath = path.join(dir, "bad.dispatch-wal.json");
    fs.writeFileSync(walPath, "{corrupt json", "utf8");
    assert.throws(() => loadDispatchCheckpoints(walPath), DispatchWalStuckError);
  });

  // M4-04: executeAutoReshipTasks invokes admin.recordAutoReshipCancelOnly when cancel succeeds but rebook fails cleanly
  const cloudActions: string[] = [];
  const cloud = makeMockCloud(
    {
      "admin.getCopilotStateSnapshot": () => ({
        autoReshipTasks: [{
          packageId: "pkg_reship_1",
          externalOrderIds: ["6963000000000020001"],
          parentExternalOrderIds: ["6963000000000020000"],
          weaverId: "usr_w1",
          weaverNo: "ZJ26001",
          doudianAddressAlias: "D1-ZJ26001-林姨",
          trackingNo: "YD_OLD_22222222",
          failedCarrierCode: "yunda",
        }],
      }),
      "admin.listDoudianDispatchQueue": () => ({ groups: [] }),
      "admin.recordAutoReshipCancelOnly": () => ({ ok: true }),
    },
    (a) => cloudActions.push(a),
  );
  const transport = makeTransport({
    async queryAftersalesByOrderIds() { return makeCapture("/aftersale", [{ url: "/after_sale/pc/list?page=1", status: 200, body: { code: 0, data: { items: [], total: 0 } } }]); },
    async cancelOnlinePostPickup() { return { outcome: "cancelled", detail: "已取消原单" }; },
    async executeOnlinePostGroup({ input }) {
      if (input.dryRunReset) {
        const goodSnap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递");
        return { ok: true, firstSnapshot: goodSnap, secondSnapshot: goodSnap, submitted: false, resetDone: true, capturedTrackingNos: [] };
      }
      const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, "中通快递", { estimatedFreightFen: 950, perPackageFreightFen: [950] });
      return { ok: false, firstSnapshot: snap, secondSnapshot: snap, submitted: false, capturedTrackingNos: [], error: "运费超限" };
    },
  });
  await withTempDir("wxtz-r4-reship-", async (dir) => {
    const driver = new DoudianEgoCdpDriver({ transport, cloud, dispatchCheckpointPath: path.join(dir, "dispatch-wal.json") });
    const rRes = await driver.executeAutoReshipTasks();
    assert.equal(rRes.failed, 1);
    assert.ok(cloudActions.includes("admin.recordAutoReshipCancelOnly"));
  });

  // M8-11: multi-SKU stockDrawerWriter with allowAutoIncrease=true does NOT skip sold-out SKU using aggregate stockNum
  let drawerUpdated = 0;
  const stockRes = await withTestBrowserLock((lockToken) => runStockDrawerSyncWriter(
    [{ productId: "prod_multi", skuCode: "TZ-MOMO-01", targetStock: 10, allowAutoIncrease: true }],
    {
      transport: makeTransport({
        async executeStockDrawerUpdate() { drawerUpdated++; return { ok: true, skuCode: "TZ-MOMO-01", previousStock: 0, readbackStock: 10 }; },
      }),
      locators: LOCATORS,
      lockToken,
      currentProducts: [{ productId: "prod_multi", skuCode: "TZ-MOMO-ROOT", title: "多规格", stockNum: 10, marketPriceFen: 3900, discountPriceFen: 3900, presellType: 0, deliveryDelayDay: 3, checkStatus: 3, status: 0 }],
      interSkuDelayMs: 0,
    },
  ));
  assert.equal(drawerUpdated, 1);
  assert.equal(stockRes.updated, 1);
});

test("R4-M5-05 & M6 & M7 & M8-06/07: taskQueue fatal/abort, channelRouter rethrow, lock symlink, empty token env, handleConfig guards, and autopilot scheduler", async () => {
  // M6-07: channelRouter rethrows CDP_BROWSER_DISCONNECTED, CDP_EVAL_TIMEOUT, WORKSTATION_BUSY
  assert.equal(shouldRethrowWithoutXlsxFallback(new Error("CDP disconnected")), true);
  assert.equal(shouldRethrowWithoutXlsxFallback(new Error("PageEvaluationTimeoutError")), true);
  assert.equal(shouldRethrowWithoutXlsxFallback(new Error("WORKSTATION_BUSY")), true);

  // M6-04: taskQueue classifies WAL/firewall/validation as fatal (dead_letter in 1 attempt) and ABORTED as aborted
  assert.equal(classifyTaskError(new DispatchWalStuckError([{ weaverId: "w1", weaverNo: "ZJ1", orderIds: ["1"] }])), "fatal");
  assert.equal(classifyTaskError(new AbortedBeforeSubmitError()), "aborted");
  let fatalExecs = 0;
  const q = new WorkstationTaskQueue({
    queuePath: null,
    retryBackoffMs: [5, 5],
    executor: async () => { fatalExecs++; throw new DispatchWalStuckError([{ weaverId: "w1", weaverNo: "ZJ1", orderIds: ["1"] }]); },
  });
  try {
    q.enqueue({ kind: "dispatch", payload: {} });
    await q.drain();
    assert.equal(fatalExecs, 1);
    assert.equal(q.getSnapshot().counts.dead_letter, 1);
  } finally {
    q.dispose();
  }

  // M6-09: dangling symlink lock file is cleaned up and acquired
  await withTempDir("wxtz-r4-lock-", async (dir) => {
    const statePath = path.join(dir, "state.json");
    fs.symlinkSync(path.join(dir, "nonexistent-target"), `${statePath}.lock`);
    const lock = acquireWorkstationInstanceLock(statePath, process.pid);
    assert.equal(lock.acquired, true);
    if (lock.acquired) lock.release();
  });

  // M6-06 + M6-05 + M7-07/M8-07: empty WXTZ_WORKSTATION_TOKEN preserves persisted token; handleConfig validates morning < main & preserves cloud webhook URL
  await withTempDir("wxtz-r4-srv-", async (dir) => {
    const statePath = path.join(dir, "ws-state.json");
    saveWorkstationState(statePath, { workstationToken: "persisted_r4_token_xyz" });
    const prevTokEnv = process.env.WXTZ_WORKSTATION_TOKEN;
    process.env.WXTZ_WORKSTATION_TOKEN = "";
    try {
      const ws = createWorkstationServer({ statePath, queuePath: null, transport: makeTransport() });
      try {
        assert.equal(ws.workstationToken, "persisted_r4_token_xyz");
      } finally {
        await ws.closeTransport();
        ws.wsHub.closeAll();
      }
    } finally {
      if (prevTokEnv === undefined) delete process.env.WXTZ_WORKSTATION_TOKEN;
      else process.env.WXTZ_WORKSTATION_TOKEN = prevTokEnv;
    }
  });

  const webhookPayloads: Array<Record<string, unknown>> = [];
  await withWorkstationServer(
    {
      initialConfig: { cloudAdminToken: "tok_ok", alertWebhookUrl: "" },
      cloudClient: makeMockCloud({ "admin.setAlertWebhook": () => ({ enabled: false, hasUrl: true }) }, (a, p) => {
        if (a === "admin.setAlertWebhook") webhookPayloads.push(p);
      }),
    },
    async ({ req }) => {
      const badTime = await req("/api/workstation/config", { body: { morningDispatchTimeCst: "16:30", dispatchTimeCst: "15:30" } });
      assert.equal(badTime.status, 400);
      const toggleRes = await req("/api/workstation/config", { body: { alertWebhookEnabled: false } });
      assert.equal(toggleRes.status, 200);
      assert.equal(webhookPayloads.length, 1);
      assert.equal("url" in webhookPayloads[0]!, false, "toggling alertWebhookEnabled must NOT send url:'' to wipe cloud webhook");
    },
  );

  // M5-05 + M6-03 + M8-06: already_picked_up not overwritten by sibling cancelled; disposed engine blocks runExclusive; reconcile exhausted sets sourcePhase="reconciling"
  const cancelReports: Array<Record<string, unknown>> = [];
  let cancelStep = 0;
  let nowMs = Date.parse("2026-12-12T10:00:00+08:00");
  await withEngine(
    {
      nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", autoCancelUnpickedRefunds: true, enableAutoStockCruise: false, cloudAdminToken: "tok" },
      cloud: makeMockCloud(
        {
          "admin.getSettingsSnapshot": () => ({ doudian: { driver: "ego_cdp", shipPolicy: "single" } }),
          "admin.overview": () => ({
            aftersaleCases: [
              { packageId: "pkg_mp_ignore", channel: "mp_wechat", aftersaleState: "cancel_pickup_pending", externalOrderIds: ["MP1"], trackingNo: "ZT1" },
              { packageId: "pkg_mix", channel: "douyin_online", doudianShopId: "D1", aftersaleState: "cancel_pickup_pending", confirmedRefundOrderIds: ["6968001", "6968002"], trackingNo: "YD_MIX" },
            ],
          }),
          "admin.confirmDouyinPickupCancelled": () => ({ ok: true }),
        },
        (a, p) => { if (a === "admin.confirmDouyinPickupCancelled") cancelReports.push(p); },
      ),
      transport: makeTransport({
        async cancelOnlinePostPickup() {
          cancelStep++;
          return cancelStep === 1 ? { outcome: "already_picked_up", detail: "已揽收" } : { outcome: "cancelled", detail: "已取消" };
        },
      }),
      adapterOverrides: {
        async pullOrdersAndAftersales() { return { driver: "ego_cdp", ordersCount: 0, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [] }; },
        async reconcileParcelsAndBills() { throw new Error("reconcile transient error"); },
      },
    },
    async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(cancelReports.length, 1);
      assert.equal(cancelReports[0]?.packageId, "pkg_mix");
      assert.equal(cancelReports[0]?.outcome, "already_picked_up");

      // M8-06: 3 reconcile failures set sourcePhase="reconciling"
      for (let i = 0; i < 3; i++) {
        await assert.rejects(() => engine.tickDailySchedule(nowMs));
        nowMs += 31 * 60_000;
      }
      const ex = engine.getSnapshot().exceptions.find((e) => e.kind === "daily_slot_exhausted");
      assert.equal(ex?.sourcePhase, "reconciling");

      // M6-03: disposed engine rejects runExclusive
      engine.dispose();
      await assert.rejects(() => engine.reconcileParcelsAndBills(), /ABORTED/);
    },
  );
});

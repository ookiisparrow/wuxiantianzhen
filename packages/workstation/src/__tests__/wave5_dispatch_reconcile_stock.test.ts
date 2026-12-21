import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { loadEffectiveLocators } from "../ariaHealer.ts";
import { BrowserSession } from "../browserSession.ts";
import { runDispatchWaveWriter } from "../writers/dispatchWriter.ts";
import { generateStockUpdateXlsx } from "../xlsxFallback.ts";
import { makeDispatchGroup, makeGoodSnap, makeMockCloud, makeOkCap, makeTransport, withTempDir } from "./_helpers.ts";

test("Wave 5 [M4-01 D8a]: full_auto isolates colliding packages within weaver group and dispatches clean packages without halting wave", async () => {
  const submittedOrderBatches: string[][] = [];
  const snapFor = (oids: readonly string[]) => makeGoodSnap(oids, "ZJ26510", "韵达快递");
  const grp = makeDispatchGroup({
    weaverId: "usr_w5_iso",
    weaverNo: "ZJ26510",
    orderIds: ["6965000000000000101", "6965000000000000102", "6965000000000000103"],
    riskLevel: "collision_high_risk",
    packages: [
      { packageId: "pkg_col_1", externalOrderIds: ["6965000000000000101"], skuSummary: "TZ-SASA-01x1", buyerCity: "浙江省杭州市" },
      { packageId: "pkg_col_2", externalOrderIds: ["6965000000000000102"], skuSummary: "TZ-PAPA-01x1", buyerCity: "浙江省杭州市" },
      { packageId: "pkg_clean_3", externalOrderIds: ["6965000000000000103"], skuSummary: "TZ-MOMO-01x1", buyerCity: "江苏省南京市" },
    ],
  });
  const bs = new BrowserSession();
  const res = await bs.runExclusive("dispatching", async (lockToken) =>
    runDispatchWaveWriter(
      {
        groups: [grp],
        transport: makeTransport({
          executeOnlinePostGroup: async ({ input }) => {
            submittedOrderBatches.push([...input.targetOrderIds]);
            assert.equal(input.mode, "full_auto", "clean non-colliding package must submit in full_auto");
            const s = snapFor(input.targetOrderIds);
            return { ok: true, submitted: true, firstSnapshot: s, secondSnapshot: s, capturedTrackingNos: ["YD555001"] };
          },
        }),
        locators: loadEffectiveLocators(),
        lockToken,
        primaryCarrier: "韵达快递",
        fallbackCarrier: "中通快递",
        maxFreightFen: 600,
        liveRefundedOrderIds: [],
      },
      { mode: "full_auto" },
    ),
  );
  assert.deepEqual(submittedOrderBatches, [["6965000000000000103"]], "only clean non-colliding order 103 should auto-submit");
  assert.equal(res.dispatchedWeavers, 1);
  assert.ok(res.details?.some((d) => d.outcome === "awaiting_confirm" || d.outcome === "blocked"), "colliding packages must still be surfaced as awaiting_confirm/blocked");
});

test("Wave 5 [M8-01 / M6-03 & M4-01]: tickDailySchedule retries on parcelCasConflictCount > 0 and does NOT mark dispatch done when awaiting_confirm remains", async () => {
  const fixedNow = Date.parse("2026-12-16T10:30:00+08:00");
  let reconcileCalls = 0;
  const fakeDriver: any = {
    name: "ego_cdp",
    setShouldAbort() {},
    reconcileParcelsAndBills: async () => {
      reconcileCalls++;
      return {
        driver: "ego_cdp", newlyPickedUp: 1, newlySigned: 0, pickupScheduledOnly: 0,
        anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0, parcelsNotFound: 0,
        parcelCasConflictCount: 1, billCasConflictCount: 0,
      };
    },
    executeDispatchWave: async () => ({
      driver: "ego_cdp", dispatchedWeavers: 0, capturedWaybills: 0, blockedExceptions: 0,
      awaitingConfirmWeaverId: "usr_w5", awaitingConfirmWeaverIds: ["usr_w5"],
      details: [{ weaverId: "usr_w5", weaverNo: "ZJ26501", outcome: "awaiting_confirm", reason: "撞单待确认" }],
    }),
  };
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: fakeDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: fakeDriver,
    cloud: makeMockCloud({
      "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "single", reconcileTimeCst: "09:30", dispatchTimeCst: "10:00" } }),
    }),
    deferAutostart: true,
    nowFn: () => fixedNow,
    initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", enableFrontierPush: false, autoReconcileDaily: true },
  });
  try {
    await engine.tickDailySchedule();
    assert.equal(engine.exportEnvironmentRuntimeSlot().dailySchedule?.lastDispatchDateKey, undefined, "M4-01: awaiting_confirm must NOT mark dispatch day done");
    // Now test reconcile slot with parcelCasConflictCount > 0
    const engine2 = new WorkstationAutopilotEngine({
      adapter,
      egoDriver: fakeDriver,
      cloud: makeMockCloud({
        "admin.getSettingsSnapshot": () => ({ doudian: { shipPolicy: "manual", reconcileTimeCst: "09:30" } }),
      }),
      deferAutostart: true,
      nowFn: () => fixedNow,
      initialConfig: { autopilotEnabled: true, autopilotMode: "full_auto", enableFrontierPush: false, autoReconcileDaily: true },
    });
    try {
      reconcileCalls = 0;
      await engine2.tickDailySchedule();
      assert.equal(reconcileCalls, 1);
      assert.equal(engine2.exportEnvironmentRuntimeSlot().dailySchedule?.lastReconcileDateKey, undefined, "M8-01: parcelCasConflictCount > 0 must NOT mark reconcile day done");
    } finally {
      engine2.dispose();
    }
  } finally {
    engine.dispose();
  }
});

test("Wave 5 [M8-02 D9c]: reconcileParcelsAndBills uploads parcel logistics & reconciles WAL BEFORE shippingBill parse failure", async () => {
  await withTempDir("wxtz-w5-m802-", async (dir) => {
    const walPath = path.join(dir, "wal.json");
    let logisticsUploaded = 0;
    const cloud = makeMockCloud({
      "admin.importDouyinLogistics": (p) => {
        logisticsUploaded += ((p.rows as unknown[]) ?? []).length;
        return { shippedUpdated: 1 };
      },
    });
    const drv = new DoudianEgoCdpDriver({
      cloud,
      dispatchCheckpointPath: walPath,
      transport: makeTransport({
        capturePassiveJson: async (p) => {
          if (p.directFetchKind === "parcelCenter") {
            return makeOkCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", {
              code: 0,
              data: {
                total: 1,
                list: [{
                  trackNo: "YD8020001",
                  expressName: "韵达快递",
                  packageState: 2,
                  collectTime: Math.floor(Date.now() / 1000) - 3600,
                  orderList: [{ skuOrderId: "6965000000000000802", shopOrderId: "6965000000000000802" }],
                }],
              },
            });
          }
          // Shipping bill returns invalid bare integer fee -> triggers bill parse error!
          return makeOkCap("https://fxg.jinritemai.com/settlement/QuerySettlementList", {
            code: 0,
            data: { total: 1, list: [{ waybill_no: "YD8020001", amount: 450 }] },
          });
        },
      }),
    });
    await assert.rejects(() => drv.reconcileParcelsAndBills(), /运费账单解析失败/);
    assert.ok(logisticsUploaded >= 1, "M8-02: parcel logistics upload MUST commit before shipping bill parse error throws");
  });
});

test("Wave 5 [M8-07 & M8-08]: clone listing binds -CUST SKU, allowAutoIncrease=false still probes previewOnline, zero target not-found emits mismatch, and xlsx includes emergency zeroing", async () => {
  const boundSkus: string[] = [];
  const cloud = makeMockCloud({
    "admin.bindStyleDoudianProduct": (p) => { boundSkus.push(String(p.skuCode)); return { ok: true }; },
  });
  let previewProbeCount = 0;
  const drv = new DoudianEgoCdpDriver({
    cloud,
    transport: makeTransport({
      executeCloneListing: async () => ({
        ok: true,
        mode: "SaveDraft" as const,
        productId: "3858000000807",
        checkPassed: true,
        checkMessages: [],
        readback: {
          title: "原创手工毛线钩织可爱挂件摆件新款",
          skuCodes: ["TZ-NEW-807", "TZ-NEW-807-CUST"],
          pricesFen: [5800, 6800],
          stocks: [5, 3],
          shipModeKind: "presale" as const,
          presaleDays: 7,
        },
      }),
      capturePassiveJson: async () => makeOkCap("https://fxg.jinritemai.com/product/tproduct/list", {
        code: 0,
        data: [{ product_id: "3858000000999", name: "无编码商品", out_product_id: "", stock_num: 10 }],
      }),
      fetchProductSkuPreview: async (pid) => {
        previewProbeCount++;
        return { ok: true, productId: pid, body: { code: 0, data: { product_id: pid, spec_prices: [{ sku_id: "sku1", code: "TZ-BRAKE-01", stock_num: 5, sku_type: 0, lock_stock_num: 0 }] } } };
      },
      executeDirectStockUpdate: async (p) => ({ ok: true, skuCode: p.skuCode, previousStock: 5, readbackStock: 0 }),
    }),
  });
  await drv.createProductFromTemplate({
    skuCode: "TZ-NEW-807", title: "原创手工毛线钩织可爱挂件摆件新款", leafCategoryId: "1", templateProductId: "T1",
    shipMode: { kind: "presale", days: 7 }, publishAction: "save_draft", mainImagePaths: [], detailImagePaths: [],
    skus: [
      { specLabel: "常规款", skuCode: "TZ-NEW-807", priceFen: 5800, initialSafeStock: 5 },
      { specLabel: "定制款", skuCode: "TZ-NEW-807-CUST", priceFen: 6800, initialSafeStock: 3 },
    ],
  });
  assert.ok(boundSkus.includes("TZ-NEW-807-CUST"), "M8-07: clone listing must bind -CUST SKU to new productId");

  const syncRes = await drv.syncProductSafeStocks([
    { skuCode: "TZ-BRAKE-01", targetStock: 0, allowAutoIncrease: false },
    { skuCode: "TZ-MISSING-00", targetStock: 0, allowAutoIncrease: false },
  ]);
  assert.ok(previewProbeCount >= 1, "M8-07: allowAutoIncrease=false must still probe previewOnline for unbound SKU to allow emergency reduction");
  assert.equal(syncRes.updated, 1);
  assert.ok(syncRes.readbackMismatches.some((m) => m.includes("TZ-MISSING-00")), "M8-07: missing SKU with targetStock=0 (tax brake) must surface as mismatch/alert");

  // M8-08: generateStockUpdateXlsx includes emergency targetStock=0 even when currentShelfStock is unknown
  const xlsx = generateStockUpdateXlsx([{ skuCode: "TZ-BRAKE-02", productId: "P2", targetStock: 0, allowAutoIncrease: false }]);
  assert.equal(xlsx.rowCount, 1, "M8-08: emergency zeroing target must not generate 0-row empty xlsx");
});

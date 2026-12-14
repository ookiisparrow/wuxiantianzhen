import assert from "node:assert/strict";
import test from "node:test";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { isActiveHighRiskMakingCard } from "../drivers/egoCdpDriver.ts";
import { mergeDoudianParcelResponses, parseDoudianParcelCenterJson } from "../jsonParsers.ts";

test("P0-1 & P1-2: parcel center parser tracks cancelledTrackingNos (minus active) and filters 已完结 anomalyDesc", () => {
  const page1 = {
    data: {
      list: [
        {
          orderList: [{ skuOrderId: "6932425771616600012" }],
          trackNo: "321524506485241",
          packageState: 8,
          packageStateDesc: "已取消寄件",
          expressName: "申通快递",
        },
        {
          orderList: [{ skuOrderId: "6932425771616600099" }],
          trackNo: "321524506485999",
          packageState: 2,
          packageStateDesc: "已揽收",
          collectTime: Math.floor(Date.now() / 1000) - 600,
          expressName: "申通快递",
          exceptionList: [
            { exceptionType: "GOT_TIMEOUT", exceptionDesc: "已完结" },
            { exceptionType: "SIGN_EXCEPTION", exceptionDesc: "收件人电话无人接听" },
          ],
        },
      ],
    },
  };
  const page2 = {
    data: {
      list: [
        {
          orderList: [{ skuOrderId: "6932425771616600099" }],
          trackNo: "321524506485999",
          packageState: 8,
          packageStateDesc: "已取消",
          expressName: "申通快递",
        },
      ],
    },
  };

  const single = parseDoudianParcelCenterJson(page1);
  assert.deepEqual(single.cancelledTrackingNos, ["321524506485241"]);
  assert.equal(single.anomalyItems.length, 1);
  assert.deepEqual(single.anomalyItems[0]?.anomalyTypes, ["派送异常"]);

  const merged = mergeDoudianParcelResponses([{ body: page1 }, { body: page2 }]);
  // 321524506485999 has an active row in page1, so it must NOT be reported in cancelledTrackingNos
  assert.deepEqual(merged.cancelledTrackingNos, ["321524506485241"]);
  assert.equal(merged.logisticsRows.length, 1);
  assert.equal(merged.anomalyItems.length, 1);
});

test("P1-1: isActiveHighRiskMakingCard suppresses already-cancelled terminal orders without live shipment", () => {
  const base = { externalOrderId: "DY_CARD_1" };
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "cancelled_made", shipmentStatus: "cancelled" }), false);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "cancelled_made" }), false);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "refunded" }), false);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "returned" }), false);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "making" }), true);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "ready_to_ship" }), true);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "cancelled_made", shipmentStatus: "pickup_scheduled" }), true);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: true, isMakingOrPast: true, packageStatus: "cancelled_made", shipmentStatus: "in_transit" }), true);
  assert.equal(isActiveHighRiskMakingCard({ ...base, found: false, isMakingOrPast: true, packageStatus: "making" }), false);
});

test("P0-2: probeRiskRecovery immediately triggers pullOnly orders_sync when stockUpOrders > 0 after recovery", async () => {
  let pullCalls = 0;
  let lastPullForceFull = false;
  const fakeDriver: any = {
    name: "ego_cdp",
    setShouldAbort() {},
    runDeltaProbe: async () => ({
      ok: true,
      authRedirected: false,
      captchaDetected: false,
      checkedAt: Date.now(),
      stockUpOrders: 1,
      aftersaleWaitAuditCount: 0,
      hasDelta: true,
    }),
    pullOrdersAndAftersales: async (opts?: { forceFull?: boolean }) => {
      pullCalls++;
      lastPullForceFull = Boolean(opts?.forceFull);
      return {
        driver: "ego_cdp",
        ordersCount: 1,
        aftersalesCount: 0,
        skippedClosedAftersales: 0,
        highRiskMakingRefunds: [],
      };
    },
    dispatchReadyPackages: async () => ({ driver: "ego_cdp", dispatchedWeavers: 0, blockedExceptions: 0, details: [] }),
    reconcileParcelsAndBills: async () => ({
      driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0,
      anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0, parcelsNotFound: 0,
    }),
    syncLiveStock: async () => ({ driver: "ego_cdp", updatedSkus: 0, mode: "dry_run", details: [] }),
    prepareWeaverAddressSync: async () => ({ ok: true, kind: "prefill_new", detail: "ok" }),
  };
  const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: fakeDriver });
  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: fakeDriver,
    deferAutostart: true,
    cloud: {
      invoke: async (action: string) => (action === "admin.getSettingsSnapshot" ? { doudian: { shipPolicy: "single" } } : {}),
    } as any,
    initialConfig: {
      autopilotEnabled: true,
      enableFrontierPush: false,
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
      cloudAdminToken: "tok_test",
    },
    initialRiskPaused: {
      pausedAt: Date.now() - 60_000,
      source: "doudian",
      kind: "auth_expired",
      reason: "test pause",
    },
  });

  try {
    const res = await engine.probeRiskRecovery();
    assert.equal(res.recovered, true);
    for (let i = 0; i < 30 && pullCalls === 0; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(pullCalls, 1);
    assert.equal(lastPullForceFull, true);
  } finally {
    engine.dispose();
  }
});

test("P1-4: missed catchup labels same-day ready packages as 待发波次 instead of 跨夜补发", async () => {
  const fixedNow = Date.parse("2026-12-14T14:30:00+08:00");
  const todaySealedAt = Date.parse("2026-12-14T14:10:00+08:00");
  const yesterdaySealedAt = Date.parse("2026-12-13T21:00:00+08:00");

  const runCase = async (dispatchEligibleAt: number) => {
    const fakeDriver: any = {
      name: "ego_cdp",
      setShouldAbort() {},
      pullOrdersAndRefunds: async () => ({
        driver: "ego_cdp", ordersCount: 0, refundsCount: 0, createdPackages: 0, refundsApplied: 0, highRiskMakingRefunds: [],
      }),
      dispatchReadyPackages: async () => ({ driver: "ego_cdp", dispatchedWeavers: 0, blockedExceptions: 0, details: [] }),
      reconcileParcelsAndBills: async () => ({
        driver: "ego_cdp", newlyPickedUp: 0, newlySigned: 0, pickupScheduledOnly: 0,
        anomaliesReported: 0, billsReconciled: 0, billsNotFound: 0, parcelsNotFound: 0,
      }),
      syncLiveStock: async () => ({ driver: "ego_cdp", updatedSkus: 0, mode: "dry_run", details: [] }),
      prepareWeaverAddressSync: async () => ({ ok: true, kind: "prefill_new", detail: "ok" }),
    };
    const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver: fakeDriver });
    const eng = new WorkstationAutopilotEngine({
      adapter,
      egoDriver: fakeDriver,
      deferAutostart: true,
      nowFn: () => fixedNow,
      initialCloudSettings: { doudian: { shipPolicy: "single" } },
      initialDailySchedule: { lastReconcileDateKey: "2026-12-14" },
      initialConfig: {
        autopilotEnabled: true,
        autopilotMode: "confirm_once",
        autoReconcileDaily: false,
        enableFrontierPush: false,
        dispatchTimeCst: "17:00",
        cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
        cloudAdminToken: "tok_test",
      },
      cloud: {
        invoke: async (action: string) => {
          if (action === "admin.getSettingsSnapshot") return { doudian: { shipPolicy: "single" } };
          if (action === "admin.listDoudianDispatchQueue") {
            return {
              groups: [{
                weaverId: "usr_w1",
                weaverNo: "ZJ26101",
                unscheduledPackageCount: 1,
                packages: [{ packageId: "pkg_1", externalOrderIds: ["DY1"], dispatchEligibleAt }],
              }],
            };
          }
          return {};
        },
      } as any,
    });
    try {
      await eng.tickDailySchedule(fixedNow);
      return eng.getSnapshot().exceptions.find((e) => e.kind === "dispatch_ready");
    } finally {
      eng.dispose();
    }
  };

  const excToday = await runCase(todaySealedAt);
  assert.ok(excToday, "expected dispatch_ready exception card for same-day sealed package");
  assert.match(excToday.title, /待发波次/);
  assert.doesNotMatch(excToday.title, /跨夜补发/);

  const excOvernight = await runCase(yesterdaySealedAt);
  assert.ok(excOvernight, "expected dispatch_ready exception card for overnight sealed package");
  assert.match(excOvernight.title, /跨夜补发/);
});

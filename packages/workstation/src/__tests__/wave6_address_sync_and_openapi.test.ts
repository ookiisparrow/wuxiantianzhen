import assert from "node:assert/strict";
import test from "node:test";
import type { WeaverAddressSyncAction, WeaverAddressSyncResult } from "@wxtz/shared";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { DoudianOpenApiDriver } from "../drivers/openApiDriver.ts";
import { autoSyncPendingWeaverAddresses } from "../engine/addressAutoSync.ts";
import { makeMockAdapter, makeTransport } from "./_helpers.ts";

test("Wave 6 [M2-02 & M2-01]: OpenAPI prefill_new returns syncedDirectly:true and addressAutoSync closes pending & dirty flows", async () => {
  const oa = new DoudianOpenApiDriver({
    config: { appKey: "k", appSecret: "s", accessToken: "t", shopId: "D1" },
    allowLocalDbWrite: true,
    transport: {
      async call(method) {
        if (method === "address.list") return { addresses: [], total: 0 } as any;
        if (method === "address.create") return { address_id: "addr_oa_1" } as any;
        return {} as any;
      },
    },
  });
  const res = await oa.prepareWeaverAddressSync({
    kind: "prefill_new", weaverId: "usr_w6_oa", weaverNo: "ZJ26601", alias: "D1-ZJ26601-林姨",
    contactPhone: "13800138601", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路88号",
  });
  assert.equal(res.readyForSmsInput, false);
  assert.equal(res.syncedDirectly, true, "OpenAPI address.create success must return syncedDirectly: true");

  const cloudCalls: Array<{ action: string; payload: any }> = [];
  const alerts: Array<{ title: string; detail: string; weaverId: string }> = [];
  const preparedActions: WeaverAddressSyncAction[] = [];
  const syncRes = await autoSyncPendingWeaverAddresses({
    cloud: {
      async invoke(action, payload) {
        cloudCalls.push({ action, payload });
        if (action === "admin.getCopilotStateSnapshot") {
          return {
            addressTodos: [
              {
                userId: "usr_w6_oa", weaverNo: "ZJ26601", doudianShopId: "D1",
                doudianAddressAlias: "D1-ZJ26601-林姨", doudianAddrSyncState: "pending_sync",
                address: { contactPhone: "13800138601", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路88号" },
              },
            ],
            addressDeletionTodos: [],
          } as any;
        }
        return {} as any;
      },
    },
    now: Date.now(),
    channelDriver: "doudian_openapi",
    prepare: async (a): Promise<WeaverAddressSyncResult> => {
      preparedActions.push(a);
      return oa.prepareWeaverAddressSync(a);
    },
    onAlert: (title, detail, weaverId) => alerts.push({ title, detail, weaverId }),
  });
  assert.equal(syncRes.attempted, 1);
  assert.equal(syncRes.synced, 1);
  assert.equal(syncRes.failed, 0);
  assert.ok(cloudCalls.some((c) => c.action === "admin.syncWeaverDoudianAddress" && c.payload?.state === "synced"));
  assert.equal(alerts.length, 0);
});

test("Wave 6 [M2-03 workstation]: executeAutoReshipTasks handles cancelOnly task by cancelling pickup and calling resetCancelledDouyinPickup without rebooking", async () => {
  let rebookCalls = 0;
  const cancelledArgs: Array<{ externalOrderId: string; trackingNo?: string }> = [];
  const cloudCalls: Array<{ action: string; payload: any }> = [];
  const transport = makeTransport({
    async queryAftersalesByOrderIds() {
      return { pageUrl: "", finalUrl: "", authRedirected: false, captchaDetected: false, responses: [{ url: "/after_sale/pc/list", status: 200, body: { data: { items: [], total: 0 } } }] };
    },
    async cancelOnlinePostPickup(params) {
      cancelledArgs.push({ externalOrderId: params.externalOrderId, trackingNo: params.trackingNo });
      return { outcome: "cancelled", trackingNo: params.trackingNo, detail: "cancelled for dirty addr" };
    },
    async executeOnlinePostGroup() {
      rebookCalls++;
      throw new Error("cancelOnly task must NEVER rebook a new waybill");
    },
  });
  const cloud = {
    async invoke(action: string, payload?: Record<string, unknown>) {
      cloudCalls.push({ action, payload });
      if (action === "admin.getCopilotStateSnapshot") {
        return {
          autoReshipTasks: [{
            packageId: "pkg_w6_cancel_only", externalOrderIds: ["6941000000000600001"],
            weaverId: "usr_w6_dirty", weaverNo: "ZJ26601", doudianAddressAlias: "D1-ZJ26601-旧址",
            trackingNo: "YD_OLD_DIRTY_1", failedCarrierCode: "yunda",
            excludedCarriers: ["yunda"], blockedCarriers: [], preferJdUrgentRelay: false,
            cancelOnly: true, reason: "织女改址自动撤旧单",
          }],
        } as any;
      }
      return { reset: true } as any;
    },
  };
  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  const res = await driver.executeAutoReshipTasks();
  assert.equal(res.attempted, 1);
  assert.equal(res.failed, 0);
  assert.equal(rebookCalls, 0, "cancelOnly task must NOT rebook");
  assert.equal(cancelledArgs.length, 1);
  assert.equal(cancelledArgs[0]?.trackingNo, "YD_OLD_DIRTY_1");
  const resetCall = cloudCalls.find((c) => c.action === "admin.resetCancelledDouyinPickup");
  assert.ok(resetCall, "cancelOnly must call admin.resetCancelledDouyinPickup");
  assert.equal(resetCall.payload?.packageId, "pkg_w6_cancel_only");
  assert.equal(resetCall.payload?.trackingNo, "YD_OLD_DIRTY_1");
});

test("Wave 6 [M4-07 / M6-06 D10]: doudian_openapi in full_auto surfaces explicit experimental Fail-Closed warning instead of silent skip", async () => {
  const adapter = makeMockAdapter({ driverKind: "doudian_openapi" });
  const engine = new WorkstationAutopilotEngine({
    adapter: adapter as never,
    egoDriver: new DoudianEgoCdpDriver({ transport: makeTransport() }),
    cloud: { async invoke() { return {}; } } as never,
    doudianOrigin: "http://127.0.0.1:3905",
    nowFn: () => Date.parse("2026-12-16T10:00:00+08:00"),
    initialConfig: {
      channelDriver: "doudian_openapi",
      autopilotMode: "full_auto",
      cloudEndpointUrl: "http://127.0.0.1:3880/wxtz-api",
      cloudAdminToken: "tok",
    },
  });
  try {
    await engine.runOrdersAndStockCruise({ pullOnly: true });
    const snap = engine.getSnapshot();
    assert.ok(
      snap.exceptions.some((e) => e.title.includes("OpenAPI") && e.detail.includes("实验")),
      "doudian_openapi in full_auto must push explicit experimental Fail-Closed warning card",
    );
  } finally {
    engine.dispose();
  }
});

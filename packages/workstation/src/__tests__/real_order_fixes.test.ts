import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { harvestTrackingNumbersFromJson, processRpcBookingResult } from "../egoDriver.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { loadDispatchCheckpoints, saveDispatchCheckpoints } from "../stateStore.ts";
import { makeCaptureByRoute, makeMockCloud, makeTransport, withTempDir } from "./_helpers.ts";

test("[real-order] JD JDAZ waybill prefix is captured immediately from RPC and JSON harvesting", () => {
  const orderId = "6932420738487778360";
  const track = "JDAZ29490443721";
  assert.deepEqual(harvestTrackingNumbersFromJson({ tracking_no: track }, [orderId]), [track]);

  const res = processRpcBookingResult(
    [orderId],
    { [orderId]: [orderId] },
    { ok: true, body: { code: 0, data: { success_deliver_list: [{ shop_order_id: orderId, tracking_no: track }] } } },
  );
  assert.equal(res.ok, true);
  assert.equal(res.submitted, true);
  assert.deepEqual(res.capturedWaybills, [{ externalOrderId: orderId, trackingNo: track }]);
});

test("[real-order] reconcileParcelsAndBills clears resolved pending_waybill_upload WAL and retains failed ones", async () => {
  await withTempDir("wxtz-reconcile-wal-", async (dir) => {
    const walPath = path.join(dir, "dispatch-wal.json");
    const resolvedOrderId = "6932420738487778360";
    const unresolvedOrderId = "6932420738487778361";
    saveDispatchCheckpoints(walPath, [
      {
        weaverId: "usr_w1",
        weaverNo: "ZJ26101",
        targetOrderIds: [resolvedOrderId],
        status: "pending_waybill_upload",
        trackingNos: [],
        updatedAt: Date.now(),
      },
      {
        weaverId: "usr_w2",
        weaverNo: "ZJ26102",
        targetOrderIds: [unresolvedOrderId],
        status: "pending_waybill_upload",
        trackingNos: [],
        updatedAt: Date.now(),
      },
    ]);

    const driver = new DoudianEgoCdpDriver({
      dispatchCheckpointPath: walPath,
      cloud: makeMockCloud({
        "admin.importDouyinLogistics": () => ({
          shippedUpdated: 0,
          signedUpdated: 0,
          notFoundIds: [unresolvedOrderId],
        }),
        "admin.reportDoudianAnomalies": () => ({ ticketsCreated: 0 }),
        "admin.reconcileDouyinShippingBills": () => ({ updatedCount: 0 }),
      }),
      transport: makeTransport({
        capturePassiveJson: makeCaptureByRoute({
          parcels: {
            code: 0,
            data: {
              list: [
                {
                  orderId: resolvedOrderId,
                  trackNo: "JDAZ29490443721",
                  expressName: "京东快递",
                  packageStateDesc: "待揽收",
                },
                {
                  orderId: unresolvedOrderId,
                  trackNo: "JDAZ29490443722",
                  expressName: "京东快递",
                  packageStateDesc: "待揽收",
                },
              ],
            },
          },
          bills: { code: 0, data: { list: [] } },
        }),
      }),
    });

    await driver.reconcileParcelsAndBills();
    const remaining = loadDispatchCheckpoints(walPath);
    assert.deepEqual(
      remaining.map((c) => ({ weaverId: c.weaverId, status: c.status })),
      [{ weaverId: "usr_w2", status: "pending_waybill_upload" }],
    );
  });
});

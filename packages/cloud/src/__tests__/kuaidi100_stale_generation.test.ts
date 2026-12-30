import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, asAddressId, asBagStickerBatchId, asFen, asNotificationId, asOrderId, asPackageId, asSkuCode, asTicketId, asTrackingNo, asUserId,
  type BagStickerDoc, type LedgerEntryDoc, type NotificationDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc, type UserDoc,
} from "@wxtz/shared";
import { InMemoryDb } from "../kit/inMemoryDb.ts";
import { bagStickerId, shipmentId } from "../kit/ids.ts";
import { casPatchDoc } from "../kit/orderLifecycle.ts";
import { applyShippedWeaverStatsBatch } from "../kit/speed.ts";
import { transitionDoc } from "../kit/transition.ts";
import { createKuaidi100LogisticsPort } from "../ports/kuaidi100.ts";
import { releaseAftersaleHold } from "../services/buyerMall/douyinAftersaleOps.ts";
import { sealAndSubmitShipment } from "../services/fulfillment.ts";
import { handleKuaidi100Webhook, isStaleCourierCallback } from "../services/fulfillment/kuaidi100Webhook.ts";
import { scheduleMpPickupForShipment } from "../services/fulfillment/pickupOps.ts";
import { makeJsonResponse, mkAddr, mkWeaver } from "./_helpers.ts";

const T0 = 1_766_000_000_000;

async function seedPickupPkg(db: InMemoryDb, pkgId: string, shipOverrides: Partial<ShipmentDoc> = {}, pkgOverrides: Partial<OrderPackageDoc> = {}) {
  await db.insert(COLLECTIONS.ORDERS, {
    _id: asOrderId(`ord_${pkgId}`), channel: "mp_wechat", buyerUserId: asUserId("u_b"),
    receiverAddrId: asAddressId("a_r"), skuCode: asSkuCode("SKU1"), qty: 1,
    totalPaidFen: asFen(1500), buyerShipFeeFen: asFen(0), status: "paid",
    createdAt: T0, updatedAt: T0,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: asPackageId(pkgId), channel: "mp_wechat", poolTarget: "mp",
    orderIds: [asOrderId(`ord_${pkgId}`)], externalOrderIds: [], buyerUserId: asUserId("u_b"),
    assignedWeaverId: asUserId("u_w"), buyerProvince: "ZJ", buyerCity: "HZ",
    itemsSnapshot: [{
      skuCode: asSkuCode("SKU1"), skuName: "S", qty: 1, standardMin: 60, yarnBomSnapshot: [],
      materialCostFen: asFen(100), craftFeeFen: asFen(1000), yarnPoolAccrualFen: asFen(200),
      weaverShipShareFen: asFen(0), saleType: "made_to_order",
    }],
    totalMin: 60, status: "ready_to_ship", isReadyStockReuse: false,
    attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 86_400_000 * 5,
    version: 1, updatedAt: T0,
    ...pkgOverrides,
  });
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId(pkgId), packageId: asPackageId(pkgId), fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("a_s"), receiverAddrId: asAddressId("a_r"),
    status: "pickup_scheduled", kuaidi100TaskId: "t0", kuaidi100OrderId: "o0",
    pickupRetryCount: 0, pickupScheduledAt: T0, version: 1, updatedAt: T0,
    ...shipOverrides,
  });
}

async function advanceToRetry1Scheduled(db: InMemoryDb, pkgId: string) {
  await handleKuaidi100Webhook(db, {
    packageId: pkgId, thirdOrderId: `${pkgId}_r0`, taskId: "t0", orderId: "o0",
    state: "pickup_failed", nowUtcMs: T0 + 100,
  });
  const cur = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  assert.ok(cur);
  await transitionDoc(db, COLLECTIONS.SHIPMENTS, cur, "pickup_scheduled", {
    kuaidi100TaskId: "t1", kuaidi100OrderId: "o1",
  }, T0 + 150);
}

test("kuaidi100 stale _r0 callbacks are ignored across in_transit, signed, lost, and transit_alert (A1/A2)", async () => {
  const db1 = new InMemoryDb();
  await seedPickupPkg(db1, "pkg_a1");
  await advanceToRetry1Scheduled(db1, "pkg_a1");
  await handleKuaidi100Webhook(db1, {
    packageId: "pkg_a1", thirdOrderId: "pkg_a1_r1", taskId: "t1", orderId: "o1",
    state: "picked_up", trackingNo: "LIVE_TRK_1", carrierCode: "zhongtong", nowUtcMs: T0 + 200,
  });
  const rA1 = await handleKuaidi100Webhook(db1, {
    packageId: "pkg_a1", thirdOrderId: "pkg_a1_r0", state: "signed", nowUtcMs: T0 + 300,
  });
  assert.equal(rA1.handled, false);
  const rLost = await handleKuaidi100Webhook(db1, {
    packageId: "pkg_a1", thirdOrderId: "pkg_a1_r0", state: "lost", nowUtcMs: T0 + 310,
  });
  assert.equal(rLost.handled, false);
  const rAlert = await handleKuaidi100Webhook(db1, {
    packageId: "pkg_a1", thirdOrderId: "pkg_a1_r0", state: "transit_alert", nowUtcMs: T0 + 320,
  });
  assert.equal(rAlert.handled, false);
  const ship1 = await db1.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_a1"));
  const pkg1 = await db1.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_a1"));
  assert.equal(ship1?.status, "in_transit");
  assert.equal(ship1?.kuaidi100TaskId, "t1");
  assert.equal(pkg1?.status, "shipped");
  assert.equal(await db1.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_logistics_lost_pkg_a1")), null);
  assert.equal(await db1.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_transit_alert_pkg_a1")), null);

  const db2 = new InMemoryDb();
  await seedPickupPkg(db2, "pkg_a2");
  await handleKuaidi100Webhook(db2, {
    packageId: "pkg_a2", thirdOrderId: "pkg_a2_r0", taskId: "t0", orderId: "o0",
    state: "pickup_failed", nowUtcMs: T0 + 100,
  });
  await handleKuaidi100Webhook(db2, {
    packageId: "pkg_a2", thirdOrderId: "pkg_a2_r1", state: "picked_up",
    trackingNo: "LIVE_TRK_2", carrierCode: "zhongtong", nowUtcMs: T0 + 200,
  });
  const rA2 = await handleKuaidi100Webhook(db2, {
    packageId: "pkg_a2", thirdOrderId: "pkg_a2_r0", taskId: "t0", orderId: "o0",
    state: "signed", nowUtcMs: T0 + 300,
  });
  assert.equal(rA2.handled, false);
  const ship2 = await db2.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_a2"));
  assert.equal(ship2?.status, "in_transit");
  assert.equal(ship2?.kuaidi100TaskId, undefined);
});

test("kuaidi100 TOCTOU stale _r0 picked_up and pickup_failed cannot overwrite or cancel live _r1 (A3/A3-fail)", async () => {
  const db3 = new InMemoryDb();
  await seedPickupPkg(db3, "pkg_a3");
  const origTx3 = db3.transaction.bind(db3);
  let injected3 = false;
  const racingDb3 = Object.create(db3) as InMemoryDb;
  racingDb3.transaction = async (fn) => {
    if (!injected3) {
      injected3 = true;
      await advanceToRetry1Scheduled(db3, "pkg_a3");
    }
    return origTx3(fn);
  };
  const rA3 = await handleKuaidi100Webhook(racingDb3, {
    packageId: "pkg_a3", thirdOrderId: "pkg_a3_r0", taskId: "t0", orderId: "o0",
    state: "picked_up", trackingNo: "STALE_TRK_0", carrierCode: "zhongtong", nowUtcMs: T0 + 300,
  });
  assert.equal(rA3.handled, false);
  const ship3 = await db3.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_a3"));
  const pkg3 = await db3.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_a3"));
  assert.equal(ship3?.status, "pickup_scheduled");
  assert.equal(ship3?.kuaidi100TaskId, "t1");
  assert.equal(ship3?.kuaidi100OrderId, "o1");
  assert.equal(ship3?.trackingNo, undefined);
  assert.equal(pkg3?.status, "ready_to_ship");

  const db3f = new InMemoryDb();
  await seedPickupPkg(db3f, "pkg_a3f");
  const origUpdate3f = db3f.atomicUpdate.bind(db3f);
  let injected3f = false;
  const racingDb3f = Object.create(db3f) as InMemoryDb;
  racingDb3f.atomicUpdate = async (col, id, guard, mut) => {
    if (!injected3f && col === COLLECTIONS.SHIPMENTS && String(id) === String(shipmentId("pkg_a3f"))) {
      injected3f = true;
      await advanceToRetry1Scheduled(db3f, "pkg_a3f");
    }
    return origUpdate3f(col, id, guard, mut);
  };
  const rA3f = await handleKuaidi100Webhook(racingDb3f, {
    packageId: "pkg_a3f", thirdOrderId: "pkg_a3f_r0", taskId: "t0", orderId: "o0",
    state: "pickup_failed", nowUtcMs: T0 + 300,
  });
  assert.equal(rA3f.handled, false);
  const ship3f = await db3f.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_a3f"));
  assert.equal(ship3f?.status, "pickup_scheduled");
  assert.equal(ship3f?.pickupRetryCount, 1);
  assert.equal(ship3f?.kuaidi100TaskId, "t1");
});

test("kuaidi100 cancelled shipment reconciles physical picked_up/signed for older _r0 with anomaly and rejects non-reconcile states", async () => {
  const dbP = new InMemoryDb();
  await seedPickupPkg(dbP, "pkg_can_p", {
    status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 3,
  });
  assert.equal(isStaleCourierCallback({ status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 3 }, { thirdOrderId: "pkg_can_p_r0", state: "in_transit" }), true);
  assert.equal(isStaleCourierCallback({ status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 3 }, { thirdOrderId: "pkg_can_p_r0", state: "settled_fee" }), true);
  const rIgnored = await handleKuaidi100Webhook(dbP, {
    packageId: "pkg_can_p", thirdOrderId: "pkg_can_p_r0", state: "in_transit", nowUtcMs: T0 + 100,
  });
  assert.equal(rIgnored.handled, false);
  const rPick = await handleKuaidi100Webhook(dbP, {
    packageId: "pkg_can_p", thirdOrderId: "pkg_can_p_r0", taskId: "t_old", state: "picked_up",
    trackingNo: "YT_REAL_PICK", carrierCode: "yuantong", nowUtcMs: T0 + 200,
  });
  assert.equal(rPick.shipmentStatus, "in_transit");
  assert.equal(rPick.packageStatus, "shipped");
  const shipP = await dbP.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_can_p"));
  assert.ok(shipP?.anomalyTypes?.includes("picked_up_after_cancelled"));
  assert.ok(await dbP.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_kd100_cancelled_ship_reconciled_pkg_can_p")));

  // Follow-up webhooks for the reconciled _r0 task must continue to advance state & post ship_fee
  const rForeign = await handleKuaidi100Webhook(dbP, {
    packageId: "pkg_can_p", thirdOrderId: "pkg_can_p_r1", taskId: "t_other", state: "signed", nowUtcMs: T0 + 250,
  });
  assert.equal(rForeign.handled, false);
  const rFollowSign = await handleKuaidi100Webhook(dbP, {
    packageId: "pkg_can_p", thirdOrderId: "pkg_can_p_r0", taskId: "t_old", state: "signed",
    trackingNo: "YT_REAL_PICK", carrierCode: "yuantong", nowUtcMs: T0 + 300,
  });
  assert.equal(rFollowSign.shipmentStatus, "signed");
  assert.equal(rFollowSign.packageStatus, "signed");
  const rFollowFee = await handleKuaidi100Webhook(dbP, {
    packageId: "pkg_can_p", thirdOrderId: "pkg_can_p_r0", taskId: "t_old", state: "settled_fee",
    shippingCostFen: 800, nowUtcMs: T0 + 350,
  });
  assert.notEqual(rFollowFee.handled, false);
  const feeEntriesP = await dbP.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: asPackageId("pkg_can_p") });
  assert.ok(feeEntriesP.length > 0, "Expected ship_fee ledger posting after reconciled _r0 settled_fee");

  // Reconciling a cancelled shipment that still retains prior cancelled taskId/orderId switches IDs cleanly
  const dbOldIds = new InMemoryDb();
  await seedPickupPkg(dbOldIds, "pkg_can_ids", {
    status: "cancelled", kuaidi100TaskId: "t1", kuaidi100OrderId: "o1", pickupRetryCount: 3,
  });
  const rPickIds = await handleKuaidi100Webhook(dbOldIds, {
    packageId: "pkg_can_ids", thirdOrderId: "pkg_can_ids_r0", taskId: "t0", orderId: "o0", state: "picked_up",
    trackingNo: "YT_REAL_OLD", carrierCode: "yuantong", nowUtcMs: T0 + 200,
  });
  assert.equal(rPickIds.shipmentStatus, "in_transit");
  const shipIds = await dbOldIds.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_can_ids"));
  assert.equal(shipIds?.kuaidi100TaskId, "t0");
  assert.equal(shipIds?.kuaidi100OrderId, "o0");
  const rSignIds = await handleKuaidi100Webhook(dbOldIds, {
    packageId: "pkg_can_ids", thirdOrderId: "pkg_can_ids_r0", taskId: "t0", orderId: "o0", state: "signed",
    trackingNo: "YT_REAL_OLD", carrierCode: "yuantong", nowUtcMs: T0 + 300,
  });
  assert.equal(rSignIds.shipmentStatus, "signed");

  const dbS = new InMemoryDb();
  await seedPickupPkg(dbS, "pkg_can_s", {
    status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 3,
  });
  const rSign = await handleKuaidi100Webhook(dbS, {
    packageId: "pkg_can_s", thirdOrderId: "pkg_can_s_r2", state: "signed",
    trackingNo: "YT_REAL_SIGN", carrierCode: "yuantong", nowUtcMs: T0 + 200,
  });
  assert.equal(rSign.shipmentStatus, "signed");
  assert.equal(rSign.packageStatus, "signed");
  const shipS = await dbS.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_can_s"));
  assert.ok(shipS?.anomalyTypes?.includes("picked_up_after_cancelled"));
  assert.ok(await dbS.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_kd100_cancelled_ship_reconciled_pkg_can_s")));
});

test("kuaidi100 TOCTOU stale _r0 settled_fee writes zero ship_fee ledger entries", async () => {
  const dbFee = new InMemoryDb();
  await seedPickupPkg(dbFee, "pkg_fee_toctou");
  const origTx = dbFee.transaction.bind(dbFee);
  let injected = false;
  const racingDb = Object.create(dbFee) as InMemoryDb;
  racingDb.transaction = async (fn) => {
    if (!injected) {
      injected = true;
      await advanceToRetry1Scheduled(dbFee, "pkg_fee_toctou");
    }
    return origTx(fn);
  };
  const res = await handleKuaidi100Webhook(racingDb, {
    packageId: "pkg_fee_toctou", thirdOrderId: "pkg_fee_toctou_r0", taskId: "t0", orderId: "o0",
    state: "settled_fee", shippingCostFen: 800, nowUtcMs: T0 + 300,
  });
  assert.equal(res.handled, false);
  const feeEntries = await dbFee.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: asPackageId("pkg_fee_toctou") });
  assert.equal(feeEntries.length, 0);
});

test("PR-11b (kuaidi100): pickup_failed/cancel preserves voidedTrackingNos, rejects voided-only/future _rN/taskId mismatches, keeps terminal monotonic, and counts completedOrderCount strictly once", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.USERS, mkWeaver("u_w", { completedOrderCount: 0, qcTier: "required" }));
  await seedPickupPkg(db, "pkg_11b_kd", {
    trackingNo: asTrackingNo("KD_OLD_R0"),
    carrierCode: "yuantong",
  });

  // 1) pickup_failed on _r0 clears active trackingNo and records KD_OLD_R0 into voidedTrackingNos
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r0", taskId: "t0", orderId: "o0",
    state: "pickup_failed", nowUtcMs: T0 + 100,
  });
  const afterFail = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_kd"));
  assert.equal(afterFail?.status, "ready_to_ship");
  assert.equal(afterFail?.trackingNo, undefined);
  assert.deepEqual(afterFail?.voidedTrackingNos, ["KD_OLD_R0"]);

  // Schedule _r1 with active trackingNo KD_LIVE_R1
  await transitionDoc(db, COLLECTIONS.SHIPMENTS, afterFail!, "pickup_scheduled", {
    kuaidi100TaskId: "t1", kuaidi100OrderId: "o1", trackingNo: asTrackingNo("KD_LIVE_R1"),
  }, T0 + 150);

  // 2) Stale callback carrying ONLY voided trackingNo (no packageId/thirdOrderId/taskId) is rejected without NOT_FOUND or mutation
  const staleByVoidedTrack = await handleKuaidi100Webhook(db, {
    trackingNo: "KD_OLD_R0", state: "picked_up", nowUtcMs: T0 + 160,
  });
  assert.equal(staleByVoidedTrack.handled, false);
  // Future / pre-reseal _r2 generation (> pickupRetryCount=1) and mismatched taskId are also rejected
  const staleFutureGen = await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r2", state: "picked_up", nowUtcMs: T0 + 165,
  });
  assert.equal(staleFutureGen.handled, false);
  const staleTaskMismatch = await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r1", taskId: "t_wrong", state: "picked_up", nowUtcMs: T0 + 170,
  });
  assert.equal(staleTaskMismatch.handled, false);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("u_w")))?.completedOrderCount, 0);

  // 3) Valid _r1 picked_up advances once -> duplicate picked_up -> signed -> out-of-order picked_up/in_transit/lost/pickup_failed never regress or double-count
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r1", taskId: "t1", orderId: "o1",
    state: "picked_up", trackingNo: "KD_LIVE_R1", carrierCode: "zhongtong", nowUtcMs: T0 + 200,
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r1", taskId: "t1", orderId: "o1",
    state: "picked_up", trackingNo: "KD_LIVE_R1", carrierCode: "zhongtong", nowUtcMs: T0 + 210,
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r1", taskId: "t1", orderId: "o1",
    state: "signed", trackingNo: "KD_LIVE_R1", carrierCode: "zhongtong", nowUtcMs: T0 + 300,
  });
  // Out-of-order picked_up & in_transit & lost after signed must not regress or clobber trackingNo
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r1", taskId: "t1", orderId: "o1",
    state: "picked_up", trackingNo: "KD_CLOBBER", shippingCostFen: 999, nowUtcMs: T0 + 310,
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_kd", thirdOrderId: "pkg_11b_kd_r1", taskId: "t1", orderId: "o1",
    state: "lost", nowUtcMs: T0 + 320,
  });
  const finalShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_kd"));
  const finalPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_11b_kd"));
  assert.equal(finalShip?.status, "signed");
  assert.equal(finalShip?.trackingNo, "KD_LIVE_R1");
  assert.equal(finalPkg?.status, "signed");
  assert.ok(finalPkg?.weaverStatCountedAt !== undefined);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("u_w")))?.completedOrderCount, 1);

  // 4) Direct duplicate / in-batch duplicate / concurrent applyShippedWeaverStatsBatch calls still keep completedOrderCount strictly at 1
  await Promise.all([
    applyShippedWeaverStatsBatch(db, [
      { pkg: finalPkg!, shippedAtMs: T0 + 400 },
      { pkg: finalPkg!, shippedAtMs: T0 + 401 },
    ]),
    applyShippedWeaverStatsBatch(db, [{ pkg: finalPkg!, shippedAtMs: T0 + 402 }]),
  ]);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("u_w")))?.completedOrderCount, 1);

  // 5) Cancelled shipment looked up solely by voided trackingNo reconciles physical pickup, keeps active/voided disjoint, and counts strictly once
  await seedPickupPkg(db, "pkg_11b_can_trk", {
    status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,
    trackingNo: undefined, voidedTrackingNos: ["KD_CAN_OLD", "KD_CAN_OTHER"], pickupRetryCount: 3,
  });
  const rCanPick = await handleKuaidi100Webhook(db, {
    trackingNo: "KD_CAN_OLD", taskId: "t_can_old", state: "picked_up", carrierCode: "yuantong", nowUtcMs: T0 + 500,
  });
  assert.equal(rCanPick.shipmentStatus, "in_transit");
  assert.equal(rCanPick.packageStatus, "shipped");
  const canShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_can_trk"));
  assert.equal(canShip?.trackingNo, "KD_CAN_OLD");
  assert.deepEqual(canShip?.voidedTrackingNos, ["KD_CAN_OTHER"]);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("u_w")))?.completedOrderCount, 2);

  // Follow-up signed on reconciled shipment must not double-count
  await handleKuaidi100Webhook(db, {
    trackingNo: "KD_CAN_OLD", taskId: "t_can_old", state: "signed", carrierCode: "yuantong", nowUtcMs: T0 + 600,
  });
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("u_w")))?.completedOrderCount, 2);

  // 6) Cancelled package (cancelled_made) must NEVER increment completedOrderCount even on physical pickup or direct stats call
  await seedPickupPkg(db, "pkg_11b_canc_pkg", {
    status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,
    trackingNo: undefined, voidedTrackingNos: ["KD_CANC_PKG_T0"], pickupRetryCount: 3,
  }, { status: "cancelled_made" });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_canc_pkg", trackingNo: "KD_CANC_PKG_T0", state: "picked_up", nowUtcMs: T0 + 700,
  });
  const cancPkgAfter = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_11b_canc_pkg")))!;
  assert.equal(cancPkgAfter.status, "cancelled_made");
  await applyShippedWeaverStatsBatch(db, [{ pkg: cancPkgAfter, shippedAtMs: T0 + 710 }]);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, asUserId("u_w")))?.completedOrderCount, 2);

  // 7) Retry exhaustion (pickupRetryCount=2 -> cancelled + manual_hold) preserves voided trackingNo in voidedTrackingNos
  await seedPickupPkg(db, "pkg_11b_exhaust", {
    status: "pickup_scheduled", pickupRetryCount: 2, trackingNo: asTrackingNo("KD_EXHAUST_R2"), kuaidi100TaskId: "t2",
  });
  const exhaustRes = await handleKuaidi100Webhook(db, {
    packageId: "pkg_11b_exhaust", thirdOrderId: "pkg_11b_exhaust_r2", taskId: "t2", state: "pickup_failed", nowUtcMs: T0 + 800,
  });
  assert.equal(exhaustRes.shipmentStatus, "cancelled");
  assert.equal(exhaustRes.movedToManualHold, true);
  const exhaustShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_exhaust"));
  assert.equal(exhaustShip?.trackingNo, undefined);
  assert.deepEqual(exhaustShip?.voidedTrackingNos, ["KD_EXHAUST_R2"]);
});

test("PR-06: pickup_failed rebook unknown outcome, fast webhook race, aftersale freeze orphan failure, and lock retention during orphan cancel", async (t) => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("a_s", "u_w", "weaver_send"));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("a_r", "u_b", "buyer_recv"));

  await t.test("pickup_failed immediate rebook tracks unknown outcomes on _r1 without minting _r2", async () => {
    await seedPickupPkg(db, "pkg_pr06_rebook");
    const sentIds: string[] = [];
    let step = 0;
    const kdPort = createKuaidi100LogisticsPort(
      { key: "K_RB", secret: "S_RB", callbackUrl: "https://api.wxtz.test/hook", webhookSalt: "SALT_RB" },
      {
        fetchImpl: async (_u, init) => {
          const param = JSON.parse(new URLSearchParams(String(init?.body ?? "")).get("param") ?? "{}");
          sentIds.push(param.thirdOrderId ?? "");
          step++;
          if (step === 1) return makeJsonResponse({ result: false, returnCode: "503", message: "上游繁忙" });
          return makeJsonResponse({ result: false, returnCode: "400", message: "重复 thirdOrderId" });
        },
      },
    );
    const whFail = await handleKuaidi100Webhook(db, {
      packageId: "pkg_pr06_rebook", thirdOrderId: "pkg_pr06_rebook_r0", taskId: "t0", orderId: "o0",
      state: "pickup_failed", logisticsPort: kdPort, nowUtcMs: T0 + 100,
    });
    const afterUnk = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_rebook"));
    assert.deepEqual([whFail.shipmentStatus, whFail.movedToManualHold, afterUnk?.pickupRetryCount, afterUnk?.pickupAmbiguousRetryCount, afterUnk?.pickupSchedulingLockAt], ["ready_to_ship", false, 1, 1, undefined]);
    const retryHold = await scheduleMpPickupForShipment(db, "pkg_pr06_rebook", kdPort, T0 + 500);
    assert.deepEqual([retryHold.scheduled, retryHold.retries, retryHold.movedToManualHold, sentIds], [false, 1, true, ["pkg_pr06_rebook_r1", "pkg_pr06_rebook_r1"]]);
    assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr06_rebook")))?.status, "manual_hold");
  });

  await t.test("after unknown _r1, stale _r0 callback is ignored while live _r1 reconciles and resets ambiguous count", async () => {
    await seedPickupPkg(db, "pkg_pr06_reconcile", { status: "ready_to_ship", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 1, pickupAmbiguousRetryCount: 1 });
    const staleR0 = await handleKuaidi100Webhook(db, {
      packageId: "pkg_pr06_reconcile", thirdOrderId: "pkg_pr06_reconcile_r0", taskId: "t0", state: "in_progress", nowUtcMs: T0 + 600,
    });
    assert.equal(staleR0.handled, false);
    const liveR1 = await handleKuaidi100Webhook(db, {
      packageId: "pkg_pr06_reconcile", thirdOrderId: "pkg_pr06_reconcile_r1", taskId: "t1_real", state: "in_progress", trackingNo: "ZT_R1_LIVE", nowUtcMs: T0 + 700,
    });
    const shipRec = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_reconcile"));
    assert.deepEqual([liveR1.shipmentStatus, shipRec?.kuaidi100TaskId, shipRec?.pickupAmbiguousRetryCount], ["pickup_scheduled", "t1_real", 0]);
  });

  await t.test("lock stays held during orphan cancel, concurrent edit retries CAS cleanly, aftersale orphan failure bumps ambiguous count, and fast webhook commit is never cancelled", async () => {
    await seedPickupPkg(db, "pkg_pr06_race", { status: "ready_to_ship", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 0 });
    let workerBScheduled = true;
    const racePort = {
      async scheduleDoorstepPickup() {
        const cur = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_race")))!;
        await casPatchDoc(db, COLLECTIONS.SHIPMENTS, cur, { expectedPickupText: "并发更新备注" }, T0 + 800);
        return { taskId: "t_orphan_race", orderId: "o_orphan_race", carrierCode: "zhongtong" };
      },
      async cancelPickup() {
        const probe = await scheduleMpPickupForShipment(db, "pkg_pr06_race", {
          async scheduleDoorstepPickup() { throw new Error("should not execute while lock held"); },
          async cancelPickup() {},
        }, T0 + 810);
        workerBScheduled = probe.scheduled;
        const cur = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_race")))!;
        await casPatchDoc(db, COLLECTIONS.SHIPMENTS, cur, { expectedPickupText: "取消期间二次更新" }, T0 + 820);
        throw new Error("CANCEL_RACE_503");
      },
    };
    const raceRes = await scheduleMpPickupForShipment(db, "pkg_pr06_race", racePort, T0 + 750);
    const shipRace = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_race"));
    assert.deepEqual([raceRes.scheduled, workerBScheduled, shipRace?.status, shipRace?.pickupSchedulingLockAt, shipRace?.pickupAmbiguousRetryCount], [false, false, "ready_to_ship", undefined, 1]);
    assert.ok(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("dlq_kuaidi100_cancel_orphan_pickup_t_orphan_race")));
    assert.equal((await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_kd100_orphan_cancel_pkg_pr06_race_t_orphan_race")))?.alertSeverity, "critical");
    assert.ok(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("alert_kd100_orphan_cancel_pkg_pr06_race_t_orphan_race")));

    await seedPickupPkg(db, "pkg_pr06_af_orphan", { status: "ready_to_ship", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 0 });
    const afPort = {
      async scheduleDoorstepPickup() {
        const curPkg = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_pr06_af_orphan")))!;
        await casPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, curPkg, { aftersaleState: "pending_review" }, T0 + 910);
        return { taskId: "t_orphan_af", orderId: "o_orphan_af", carrierCode: "zhongtong" };
      },
      async cancelPickup() { throw new Error("CANCEL_AF_503"); },
    };
    assert.equal((await scheduleMpPickupForShipment(db, "pkg_pr06_af_orphan", afPort, T0 + 900)).scheduled, false);
    const shipAf = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_pr06_af_orphan"));
    assert.deepEqual([shipAf?.status, shipAf?.pickupSchedulingLockAt, shipAf?.pickupAmbiguousRetryCount], ["ready_to_ship", undefined, 1]);

    await seedPickupPkg(db, "pkg_pr06_fast_wh", { status: "ready_to_ship", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupRetryCount: 0 });
    const fastCancels: string[] = [];
    const fastWhPort = {
      async scheduleDoorstepPickup() {
        await handleKuaidi100Webhook(db, { packageId: "pkg_pr06_fast_wh", thirdOrderId: "pkg_pr06_fast_wh_r0", taskId: "t_fast_wh", orderId: "o_fast_wh", state: "in_progress", trackingNo: "ZT_FAST_WH", carrierCode: "zhongtong", nowUtcMs: T0 + 960 });
        return { taskId: "t_fast_wh", orderId: "o_fast_wh", carrierCode: "zhongtong", trackingNo: "ZT_FAST_WH" };
      },
      async cancelPickup(tid: string) { fastCancels.push(tid); },
    };
    const fastRes = await scheduleMpPickupForShipment(db, "pkg_pr06_fast_wh", fastWhPort, T0 + 950);
    assert.deepEqual([fastRes.scheduled, fastRes.taskId, fastCancels], [true, "t_fast_wh", []]);
  });
});

test("BP11-06 (#71): settled_fee and metadata trackingNo replacements record old trackingNo into voidedTrackingNos", async () => {
  const db = new InMemoryDb();

  // 1) settled_fee replacing trackingNo records old trackingNo in voidedTrackingNos
  await seedPickupPkg(db, "pkg_71_fee", {
    status: "pickup_scheduled", trackingNo: asTrackingNo("KD_FEE_OLD"), carrierCode: "zhongtong",
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_71_fee", thirdOrderId: "pkg_71_fee_r0", taskId: "t0", orderId: "o0",
    state: "picked_up", trackingNo: "KD_FEE_OLD", carrierCode: "zhongtong", nowUtcMs: T0 + 50,
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_71_fee", thirdOrderId: "pkg_71_fee_r0", taskId: "t0", orderId: "o0",
    state: "settled_fee", trackingNo: "KD_FEE_NEW", shippingCostFen: 750, nowUtcMs: T0 + 100,
  });
  const feeShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_71_fee"));
  assert.equal(feeShip?.trackingNo, "KD_FEE_NEW");
  assert.deepEqual(feeShip?.voidedTrackingNos, ["KD_FEE_OLD"]);
  const staleFeeTrack = await handleKuaidi100Webhook(db, {
    trackingNo: "KD_FEE_OLD", state: "picked_up", nowUtcMs: T0 + 150,
  });
  assert.equal(staleFeeTrack.handled, false);

  // 2) default metadata branch replacing trackingNo pre-pickup records old trackingNo in voidedTrackingNos
  await seedPickupPkg(db, "pkg_71_meta", {
    status: "pickup_scheduled", trackingNo: asTrackingNo("KD_META_OLD"), carrierCode: "zhongtong",
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_71_meta", thirdOrderId: "pkg_71_meta_r0", taskId: "t0", orderId: "o0",
    state: "in_progress", trackingNo: "KD_META_NEW", nowUtcMs: T0 + 200,
  });
  const metaShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_71_meta"));
  assert.equal(metaShip?.trackingNo, "KD_META_NEW");
  assert.deepEqual(metaShip?.voidedTrackingNos, ["KD_META_OLD"]);
  const staleMetaTrack = await handleKuaidi100Webhook(db, {
    trackingNo: "KD_META_OLD", state: "picked_up", nowUtcMs: T0 + 250,
  });
  assert.equal(staleMetaTrack.handled, false);

  // 3) default metadata branch on in_transit that keeps existing trackingNo must NOT void it
  await seedPickupPkg(db, "pkg_71_keep", {
    status: "pickup_scheduled", trackingNo: asTrackingNo("KD_KEEP_OLD"), carrierCode: "zhongtong",
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_71_keep", thirdOrderId: "pkg_71_keep_r0", taskId: "t0", orderId: "o0",
    state: "picked_up", trackingNo: "KD_KEEP_OLD", carrierCode: "zhongtong", nowUtcMs: T0 + 280,
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_71_keep", thirdOrderId: "pkg_71_keep_r0", taskId: "t0", orderId: "o0",
    state: "in_progress", trackingNo: "KD_KEEP_IGNORED", courierName: "王师傅", nowUtcMs: T0 + 300,
  });
  const keepShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_71_keep"));
  assert.equal(keepShip?.trackingNo, "KD_KEEP_OLD");
  assert.equal(keepShip?.voidedTrackingNos, undefined);
});

test("BP11-06 (#123): pickup generation stays strictly monotonic across reseals without colliding with retry ceiling", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.USERS, mkWeaver("u_w", { pool: "mp", defaultSendAddrId: asAddressId("a_s") }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("a_s", "u_w", "weaver_send"));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("a_r", "u_b", "buyer_recv"));
  await db.insert(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG-123-RESEAL"), code: "BAG-123-RESEAL", weaverId: asUserId("u_w"),
    batchId: asBagStickerBatchId("B123"), status: "unused", version: 1,
  } satisfies BagStickerDoc);
  await seedPickupPkg(db, "pkg_123_gen", {
    status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,
    trackingNo: undefined, voidedTrackingNos: ["KD_123_OLD"], pickupRetryCount: 3,
  }, { status: "awaiting_seal" });

  const sentThirdOrderIds: string[] = [];
  let seq = 0;
  const kdPort = {
    async scheduleDoorstepPickup(p: { thirdOrderId?: string }) {
      sentThirdOrderIds.push(p.thirdOrderId ?? "");
      seq++;
      return { taskId: `t_123_${seq}`, orderId: `o_123_${seq}`, carrierCode: "zhongtong", trackingNo: `KD_123_NEW_${seq}` };
    },
    async cancelPickup() {},
  };

  const reseal = await sealAndSubmitShipment(db, {
    packageId: "pkg_123_gen", weaverId: "u_w", bagStickerCode: "BAG-123-RESEAL",
    sealedPhotoFileId: "cloud://seal_123.jpg", logisticsPort: kdPort, nowUtcMs: T0 + 100,
  });
  assert.equal(reseal.status, "ready_to_ship");
  assert.deepEqual(sentThirdOrderIds, ["pkg_123_gen_r4"]);
  const shipAfterReseal = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_123_gen"));
  assert.equal(shipAfterReseal?.pickupRetryCount, 0);
  assert.deepEqual(shipAfterReseal?.voidedTrackingNos, ["KD_123_OLD"]);

  // Stale _r0.._r3 webhooks must all be ignored against resealed _r4
  for (const staleGen of [0, 1, 2, 3]) {
    const res = await handleKuaidi100Webhook(db, {
      packageId: "pkg_123_gen", thirdOrderId: `pkg_123_gen_r${staleGen}`, state: "picked_up", nowUtcMs: T0 + 150 + staleGen,
    });
    assert.equal(res.handled, false);
  }
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_123_gen")))?.status, "pickup_scheduled");

  // First pickup_failed on _r4 keeps full retry budget (pickupRetryCount: 1, NOT cancelled) and advances generation to _r5
  const failR4 = await handleKuaidi100Webhook(db, {
    packageId: "pkg_123_gen", thirdOrderId: "pkg_123_gen_r4", taskId: "t_123_1", orderId: "o_123_1",
    state: "pickup_failed", logisticsPort: kdPort, nowUtcMs: T0 + 200,
  });
  assert.equal(failR4.movedToManualHold, false);
  assert.equal(failR4.retries, 1);
  assert.deepEqual(sentThirdOrderIds, ["pkg_123_gen_r4", "pkg_123_gen_r5"]);
  assert.equal((await handleKuaidi100Webhook(db, {
    packageId: "pkg_123_gen", thirdOrderId: "pkg_123_gen_r4", state: "picked_up", nowUtcMs: T0 + 210,
  })).handled, false);

  // Untouched douyinAftersaleOps.releaseAftersaleHold bumping pickupRetryCount still keeps generation monotonic (5 -> 6)
  const pkgR5 = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_123_gen")))!;
  await casPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, pkgR5, { aftersaleState: "cancel_pickup_pending" }, T0 + 220);
  await releaseAftersaleHold(db, {
    packageId: "pkg_123_gen", adminUserId: "usr_admin", resetScheduledWaybill: true, logisticsPort: kdPort, nowUtcMs: T0 + 230,
  });
  const schedR6 = await scheduleMpPickupForShipment(db, "pkg_123_gen", kdPort, T0 + 240);
  assert.equal(schedR6.scheduled, true);
  assert.deepEqual(sentThirdOrderIds, ["pkg_123_gen_r4", "pkg_123_gen_r5", "pkg_123_gen_r6"]);
  const shipR6 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_123_gen"));
  assert.equal(shipR6?.pickupRetryCount, 2);
});

test("BP11-06 (#121): handleKuaidi100Webhook pickup_failed/cancelled isolates non-mp_wechat and non-kuaidi100_pickup shipments", async () => {
  const db = new InMemoryDb();
  let cancelCalls = 0;
  const port = {
    async scheduleDoorstepPickup() { throw new Error("must not schedule"); },
    async cancelPickup() { cancelCalls++; },
  };
  await seedPickupPkg(db, "pkg_121_dy", {
    trackingNo: asTrackingNo("KD_121_DY"), carrierCode: "zhongtong", kuaidi100TaskId: "t_dy",
  }, { channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_121"] });
  for (const state of ["pickup_failed", "cancelled"] as const) {
    const res = await handleKuaidi100Webhook(db, {
      packageId: "pkg_121_dy", thirdOrderId: "pkg_121_dy_r0", taskId: "t_dy", state, logisticsPort: port, nowUtcMs: T0 + 100,
    });
    assert.equal(res.handled, false);
  }
  const dyShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_121_dy"));
  assert.equal(dyShip?.status, "pickup_scheduled");
  assert.equal(dyShip?.trackingNo, "KD_121_DY");
  assert.equal(dyShip?.voidedTrackingNos, undefined);
  assert.equal(cancelCalls, 0);

  await seedPickupPkg(db, "pkg_121_self", {
    fulfillMode: "weaver_self_ship", trackingNo: asTrackingNo("SF_121_SELF"), carrierCode: "shunfeng", kuaidi100TaskId: "t_self",
  });
  const selfRes = await handleKuaidi100Webhook(db, {
    packageId: "pkg_121_self", thirdOrderId: "pkg_121_self_r0", taskId: "t_self", state: "pickup_failed", logisticsPort: port, nowUtcMs: T0 + 200,
  });
  assert.equal(selfRes.handled, false);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_121_self")))?.trackingNo, "SF_121_SELF");
});

test("BP12-D3 (#204): settled_fee uploaded-track & 0-cost, metadata guards, post-reseal cancelled _r0, and definitive rebook retry increment", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.USERS, mkWeaver("u_w", { pool: "mp", defaultSendAddrId: asAddressId("a_s") }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("a_s", "u_w", "weaver_send"));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("a_r", "u_b", "buyer_recv"));

  // 1) Post-pickup settled_fee refuses to replace/void already-uploaded trackingNo and handles shippingCostFen=0
  await seedPickupPkg(db, "pkg_204_fee_up", {
    status: "pickup_scheduled", trackingNo: asTrackingNo("KD_UP_OLD"), carrierCode: "zhongtong",
  });
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_fee_up", thirdOrderId: "pkg_204_fee_up_r0", taskId: "t0", orderId: "o0",
    state: "picked_up", trackingNo: "KD_UP_OLD", carrierCode: "zhongtong", shippingCostFen: 800, nowUtcMs: T0 + 20,
  });
  const pickedShip = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_fee_up")))!;
  await casPatchDoc(db, COLLECTIONS.SHIPMENTS, pickedShip, { wxShippingSyncStatus: "uploaded", labelVerifiedAt: T0 + 10 }, T0 + 30);
  await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_fee_up", thirdOrderId: "pkg_204_fee_up_r0", taskId: "t0", orderId: "o0",
    state: "settled_fee", trackingNo: "KD_UP_NEW", carrierCode: "yuantong", shippingCostFen: 0, nowUtcMs: T0 + 100,
  });
  const feeUpShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_fee_up"));
  assert.equal(feeUpShip?.trackingNo, "KD_UP_OLD");
  assert.equal(feeUpShip?.voidedTrackingNos, undefined);
  assert.equal(feeUpShip?.carrierCode, "zhongtong");
  assert.equal(feeUpShip?.labelVerifiedAt, T0 + 10);
  assert.equal(feeUpShip?.shippingCostFen, asFen(0));
  assert.equal(feeUpShip?.shipFeeLedgerNetFen, asFen(0));
  const signAfterFee = await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_fee_up", thirdOrderId: "pkg_204_fee_up_r0", taskId: "t0", orderId: "o0",
    state: "signed", trackingNo: "KD_UP_OLD", nowUtcMs: T0 + 200,
  });
  assert.equal(signAfterFee.shipmentStatus, "signed");

  // 2) Default metadata branch isolates non-MP / non-kuaidi100_pickup and blocks resealed omitted thirdOrderId
  await seedPickupPkg(db, "pkg_204_dy_meta", {
    status: "pickup_scheduled", trackingNo: asTrackingNo("DY_META_KEEP"), carrierCode: "zhongtong", kuaidi100TaskId: "t_dy_m",
  }, { channel: "douyin_online", poolTarget: "live", externalOrderIds: ["DY_204_M"] });
  assert.equal((await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_dy_meta", taskId: "t_dy_m", state: "in_progress", trackingNo: "DY_META_CLOBBER", nowUtcMs: T0 + 210,
  })).handled, false);
  const dyMetaShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_dy_meta"));
  assert.equal(dyMetaShip?.trackingNo, "DY_META_KEEP");
  assert.equal(dyMetaShip?.voidedTrackingNos, undefined);

  await seedPickupPkg(db, "pkg_204_self_meta", {
    fulfillMode: "weaver_self_ship", status: "pickup_scheduled", trackingNo: asTrackingNo("SF_META_KEEP"), kuaidi100TaskId: "t_self_m",
  });
  assert.equal((await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_self_meta", taskId: "t_self_m", state: "in_progress", trackingNo: "SF_META_CLOBBER", nowUtcMs: T0 + 220,
  })).handled, false);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_self_meta")))?.trackingNo, "SF_META_KEEP");

  await seedPickupPkg(db, "pkg_204_reseal_meta", {
    status: "ready_to_ship", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,
    pickupGenerationOffset: 4, pickupRetryCount: 0,
  });
  assert.equal((await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_reseal_meta", taskId: "t_old_pre_reseal", state: "in_progress", nowUtcMs: T0 + 230,
  })).handled, false);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_reseal_meta")))?.status, "ready_to_ship");

  // 3) Post-reseal cancelled shipment rejects pre-reseal _r0 picked_up while still reconciling current epoch _r4
  await seedPickupPkg(db, "pkg_204_can_epoch", {
    status: "cancelled", kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,
    pickupGenerationOffset: 4, pickupRetryCount: 3,
  });
  assert.equal((await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_can_epoch", thirdOrderId: "pkg_204_can_epoch_r0", taskId: "t0", state: "picked_up", nowUtcMs: T0 + 240,
  })).handled, false);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_can_epoch")))?.status, "cancelled");
  assert.equal((await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_can_epoch", thirdOrderId: "pkg_204_can_epoch_r4", taskId: "t4", state: "picked_up", nowUtcMs: T0 + 250,
  })).shipmentStatus, "in_transit");

  // 4) Definitive failure during immediate rebook (skipRetryIncrementOnError: true) still increments retry so next sweep uses _r2 not duplicate _r1
  await seedPickupPkg(db, "pkg_204_rebook_def");
  const sentIds: string[] = [];
  const defFailPort = createKuaidi100LogisticsPort(
    { key: "K_204", secret: "S_204", callbackUrl: "https://api.wxtz.test/hook", webhookSalt: "SALT_204" },
    {
      fetchImpl: async (_u, init) => {
        const param = JSON.parse(new URLSearchParams(String(init?.body ?? "")).get("param") ?? "{}");
        sentIds.push(param.thirdOrderId ?? "");
        return makeJsonResponse({ result: false, returnCode: "400", message: "地址不支持" });
      },
    },
  );
  const failRes = await handleKuaidi100Webhook(db, {
    packageId: "pkg_204_rebook_def", thirdOrderId: "pkg_204_rebook_def_r0", taskId: "t0", orderId: "o0",
    state: "pickup_failed", logisticsPort: defFailPort, nowUtcMs: T0 + 300,
  });
  assert.equal(failRes.retries, 2);
  const retryShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_204_rebook_def"));
  assert.equal(retryShip?.pickupRetryCount, 2);
  const nextRes = await scheduleMpPickupForShipment(db, "pkg_204_rebook_def", defFailPort, T0 + 400);
  assert.equal(nextRes.movedToManualHold, true);
  assert.deepEqual(sentIds, ["pkg_204_rebook_def_r1", "pkg_204_rebook_def_r2"]);
});

test("BP14-C6: createKuaidi100LogisticsPort rejects malformed result/returnCode/data envelopes and accepts valid null data / 501 subscribe", async () => {
  const mkPort = (body: unknown) =>
    createKuaidi100LogisticsPort(
      { key: "K_C6", secret: "S_C6", callbackUrl: "https://api.wxtz.test/hook", webhookSalt: "SALT_C6" },
      { fetchImpl: async () => makeJsonResponse(body) },
    );
  const pickupReq = {
    packageId: "pkg_c6_kd",
    sender: mkAddr("s", "w", "weaver_send"),
    receiver: mkAddr("r", "b", "buyer_recv"),
    privacyWaybill: false,
  };
  for (const badBody of [
    { result: "true", returnCode: "200" },
    { result: true, returnCode: null },
    { result: true, returnCode: { nested: 1 } },
    { result: true, returnCode: "200", data: "not-an-object" },
    { result: true, returnCode: "200", data: ["bad"] },
  ]) {
    await assert.rejects(
      () => mkPort(badBody).scheduleDoorstepPickup(pickupReq),
      (err: unknown) => err instanceof Error && /快递100接口响应/.test(err.message),
    );
    await assert.rejects(
      () => mkPort(badBody).subscribeTracking!({ packageId: "pkg_c6_kd", trackingNo: "ZT123", carrierCode: "zhongtong" }),
      (err: unknown) => err instanceof Error && /快递100接口响应/.test(err.message),
    );
  }
  await assert.rejects(
    () => mkPort({ result: true, returnCode: "200", data: { taskId: 12345 } }).scheduleDoorstepPickup(pickupReq),
    /缺少 taskId/,
  );
  await mkPort({ result: true, returnCode: "200", data: null }).cancelPickup("t_c6", "cancel");
  assert.deepEqual(await mkPort({ result: false, returnCode: "501", data: null }).subscribeTracking!({ packageId: "pkg_c6_kd", trackingNo: "ZT123", carrierCode: "zhongtong" }), { subscribed: true });
});

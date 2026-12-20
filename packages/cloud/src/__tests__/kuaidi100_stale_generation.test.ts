import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, asAddressId, asFen, asOrderId, asPackageId, asSkuCode, asTicketId, asUserId,
  type LedgerEntryDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc,
} from "@wxtz/shared";
import { InMemoryDb } from "../kit/db.ts";
import { shipmentId } from "../kit/ids.ts";
import { transitionDoc } from "../kit/transition.ts";
import { handleKuaidi100Webhook, isStaleCourierCallback } from "../services/fulfillment/kuaidi100Webhook.ts";

const T0 = 1_766_000_000_000;

async function seedPickupPkg(db: InMemoryDb, pkgId: string, shipOverrides: Partial<ShipmentDoc> = {}) {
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

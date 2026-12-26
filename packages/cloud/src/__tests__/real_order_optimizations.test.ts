import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS, ERROR_CODES, asFen, asOrderId, asPackageId, type OrderPackageDoc, type ShipmentDoc, type TicketDoc } from "@wxtz/shared";
import { externalOrderIndexId, shipmentId } from "../index.ts";
import { createHarness, mkDyRow, mkOrder, mkPkg, mkShipment, mkWeaver, patchDoc, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

test("P0-1: admin.resetCancelledDouyinPickup resets pickup_scheduled -> ready_to_ship idempotently and enforces guards", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 4, 0, 0) });
  await seedCatalog(h.db, { now: h.now });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_reset", { weaverNo: "ZJ26101", pool: "live", doudianAddrSyncState: "synced" }));
  const pkg = mkPkg("pkg_dy_reset_1", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_reset",
    externalOrderIds: ["6932425771616600012"],
    bagQrCode: "ZJ26101-B261211-002",
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkg);
  const ship = mkShipment("pkg_dy_reset_1", {
    fulfillMode: "douyin_online",
    status: "pickup_scheduled",
    trackingNo: "321524506485241",
    carrierCode: "STO",
    courierName: "张快递",
    courierPhone: "13800138000",
    expectedPickupText: "预计今日上门",
    anomalyTypes: ["揽收超时"],
    pickupScheduledAt: h.now - 10_000,
    labelVerifiedAt: h.now - 10_000,
  });
  await h.db.insert(COLLECTIONS.SHIPMENTS, ship);

  // Guard: mismatched trackingNo -> CAS_CONFLICT
  const mismatch = await h.adminErr("admin.resetCancelledDouyinPickup", {
    packageId: "pkg_dy_reset_1",
    trackingNo: "999999999999999",
  });
  assert.equal(mismatch.code, ERROR_CODES.CAS_CONFLICT);

  // Success via trackingNo lookup
  const res1 = await h.admin("admin.resetCancelledDouyinPickup", {
    trackingNo: "321524506485241",
    reason: "抖店手动取消寄件",
  });
  assert.equal(res1.reset, true);
  assert.equal(res1.alreadyReset, false);
  assert.equal(res1.packageId, "pkg_dy_reset_1");
  assert.equal(res1.voidedTrackingNo, "321524506485241");

  const updatedShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_dy_reset_1"));
  assert.equal(updatedShip?.status, "ready_to_ship");
  assert.equal(updatedShip?.trackingNo, undefined);
  assert.equal(updatedShip?.carrierCode, undefined);
  assert.equal(updatedShip?.courierName, undefined);
  assert.equal(updatedShip?.courierPhone, undefined);
  assert.equal(updatedShip?.expectedPickupText, undefined);
  assert.equal(updatedShip?.anomalyTypes, undefined);
  assert.equal(updatedShip?.pickupScheduledAt, undefined);
  assert.deepEqual(updatedShip?.voidedTrackingNos, ["321524506485241"]);

  // Idempotent replay via voided trackingNo or packageId
  const res2 = await h.admin("admin.resetCancelledDouyinPickup", {
    trackingNo: "321524506485241",
  });
  assert.equal(res2.reset, false);
  assert.equal(res2.alreadyReset, true);
  assert.equal(res2.packageId, "pkg_dy_reset_1");

  // Guard: in_transit shipment cannot be reset
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_pkg_dy_transit", {
      channel: "douyin_online",
      externalOrderId: "6932425771616600013",
      status: "paid",
      totalPaidFen: asFen(5800),
    })],
    [COLLECTIONS.ORDER_PACKAGES, {
      ...pkg,
      _id: asPackageId("pkg_dy_transit"),
      orderIds: [asOrderId("ord_pkg_dy_transit")],
      externalOrderIds: ["6932425771616600013"],
      bagQrCode: "ZJ26101-B261211-003",
      status: "shipped",
    } satisfies OrderPackageDoc],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_dy_transit", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "321524506485999",
      pickedUpAt: h.now - 5_000,
      updatedAt: h.now,
    })],
  ]);
  const badState = await h.adminErr("admin.resetCancelledDouyinPickup", { packageId: "pkg_dy_transit" });
  assert.equal(badState.code, ERROR_CODES.INVALID_STATE_TRANSITION);
});

test("P1-2: admin.reportDoudianAnomalies skips resolved anomalyDesc while opening genuine anomalies", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 5, 0, 0) });
  await seedCatalog(h.db, { now: h.now });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_anom", { weaverNo: "ZJ26102", pool: "live", doudianAddrSyncState: "synced" }));
  await h.admin("admin.commitDouyinCsv", {
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now,
    orderRows: [
      mkDyRow("DY_ANOM_RESOLVED", { paidFen: 4900 }),
      mkDyRow("DY_ANOM_OPEN", { paidFen: 4900 }),
    ],
  });

  const res = await h.admin("admin.reportDoudianAnomalies", {
    items: [
      { externalOrderId: "DY_ANOM_RESOLVED", trackingNo: "TRK_RES_1", anomalyTypes: ["未按时揽收"], anomalyDesc: "已完结" },
      { externalOrderId: "DY_ANOM_RESOLVED", trackingNo: "TRK_RES_2", anomalyTypes: ["未按时揽收"], anomalyDesc: "已处理；已完结" },
      { externalOrderId: "DY_ANOM_OPEN", trackingNo: "TRK_OPEN_1", anomalyTypes: ["未按时揽收"], anomalyDesc: "网点反馈未联系上发件人" },
    ],
  });
  assert.equal(res.ticketsCreated, 1);

  const tickets = await h.db.find<TicketDoc>(COLLECTIONS.TICKETS, () => true);
  assert.equal(tickets.length, 1);
  assert.match(tickets[0]!.content, /TRK_OPEN_1/);
  assert.doesNotMatch(tickets[0]!.content, /已完结/);
});

test("P1-3: admin.listWeaverUnusedBagStickers returns sorted unused codes with limit and excludes used stickers", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 6, 0, 0) });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_bag", { weaverNo: "ZJ26101", realName: "林巧手", pool: "live" }));
  await h.admin("admin.generateBagStickers", {
    weaverId: "usr_w_bag",
    batchId: "B261214",
    codes: ["ZJ26101-B261214-003", "ZJ26101-B261214-001", "ZJ26101-B261214-002"],
  });
  // Mark 001 as used
  const allStickers = await h.db.find<any>(COLLECTIONS.BAG_STICKERS, (d: any) => d.code === "ZJ26101-B261214-001");
  assert.equal(allStickers.length, 1);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_bag_used_001", { assignedWeaverId: "usr_w_bag", status: "ready_to_ship" }));
  await patchDoc(h.db, COLLECTIONS.BAG_STICKERS, allStickers[0]._id, { status: "bound", boundPackageId: "pkg_bag_used_001", boundAt: h.now });

  const list = await h.admin("admin.listWeaverUnusedBagStickers", { weaverId: "usr_w_bag", limit: 1 });
  assert.equal(list.weaverNo, "ZJ26101");
  assert.equal(list.unusedCount, 2);
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].code, "ZJ26101-B261214-002");

  const listAll = await h.admin("admin.listWeaverUnusedBagStickers", { weaverId: "usr_w_bag", limit: 20 });
  assert.deepEqual(listAll.items.map((x: { code: string }) => x.code), ["ZJ26101-B261214-002", "ZJ26101-B261214-003"]);
});

test("F1: admin.importDouyinLogistics ignores stale voided trackingNo without pickup and preserves live reship", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 7, 0, 0) });
  await seedCatalog(h.db, { now: h.now });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_f1", { weaverNo: "ZJ26109", pool: "live", doudianAddrSyncState: "synced" }));
  const extId = "6932425771616600099";
  const oldTrack = "321524506485101";
  const liveTrack = "773399881122334";
  const pkg = mkPkg("pkg_dy_f1_stale", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_f1",
    externalOrderIds: [extId],
    bagQrCode: "ZJ26109-B261214-001",
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkg);
  await seedDoc(h.db, COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", extId),
    orderId: "ord_f1_1",
    packageId: pkg._id,
    createdAt: h.now,
  });
  await h.db.insert(
    COLLECTIONS.SHIPMENTS,
    mkShipment(pkg._id, {
      status: "pickup_scheduled",
      trackingNo: liveTrack,
      carrierCode: "JD",
      courierName: "李京东",
      voidedTrackingNos: [oldTrack],
      autoReshipCount: 1,
      pickupScheduledAt: h.now - 10_000,
    }),
  );

  const res = await h.admin("admin.importDouyinLogistics", {
    rows: [
      {
        externalOrderId: extId,
        trackingNo: oldTrack,
        carrierCode: "STO",
        courierName: "旧申通",
      },
    ],
  });
  assert.deepEqual(res.casConflictIds, []);
  assert.deepEqual(res.notFoundIds, []);

  const ship = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  assert.equal(ship?.status, "pickup_scheduled");
  assert.equal(ship?.trackingNo, liveTrack);
  assert.deepEqual(ship?.voidedTrackingNos, [oldTrack]);
  assert.equal(ship?.courierName, "李京东");
});

test("F1: admin.importDouyinLogistics still advances package to shipped when a voided trackingNo has real pickup", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 14, 7, 30, 0) });
  await seedCatalog(h.db, { now: h.now });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_f1_pick", { weaverNo: "ZJ26110", pool: "live", doudianAddrSyncState: "synced" }));
  const extId = "6932425771616600100";
  const oldTrack = "321524506485202";
  const liveTrack = "773399881122445";
  const pkg = mkPkg("pkg_dy_f1_pickup", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_f1_pick",
    externalOrderIds: [extId],
    bagQrCode: "ZJ26110-B261214-001",
  });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkg);
  await seedDoc(h.db, COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", extId),
    orderId: "ord_f1_2",
    packageId: pkg._id,
    createdAt: h.now,
  });
  await h.db.insert(
    COLLECTIONS.SHIPMENTS,
    mkShipment(pkg._id, {
      status: "pickup_scheduled",
      trackingNo: liveTrack,
      carrierCode: "JD",
      courierName: "李京东",
      voidedTrackingNos: [oldTrack],
      autoReshipCount: 1,
      pickupScheduledAt: h.now - 10_000,
    }),
  );

  const res = await h.admin("admin.importDouyinLogistics", {
    rows: [
      {
        externalOrderId: extId,
        trackingNo: oldTrack,
        carrierCode: "STO",
        pickedUpAtMs: h.now - 1_000,
      },
    ],
  });
  assert.equal(res.shippedUpdated, 1);

  const nextPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  const nextShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  assert.equal(nextPkg?.status, "shipped");
  assert.equal(nextShip?.status, "in_transit");
});

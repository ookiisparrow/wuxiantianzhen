import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS, HOUR_MS, asOrderId, asPackageId, type OrderDoc, type OrderPackageDoc, type ShipmentDoc } from "@wxtz/shared";
import {
  commitDouyinImport,
  externalOrderIndexId,
  previewDouyinImport,
  recordAutoReshipCancelOnly,
  recordDouyinReturnAtStation,
  resolveInTransitReturn,
  shipmentId,
  submitFinishedWork,
} from "../index.ts";
import { createHarness, mkDyRow, mkOrder, mkPkg, mkRefundRow, mkShipment, mkSticker, mkWeaver, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

test("Wave 2 [M4-03]: recordAutoReshipCancelOnly rejects stale expectedTrackingNo with CAS_CONFLICT without wiping live T2", async () => {
  const h = createHarness();
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cas_1", { channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: "usr_w_1" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_cas_1", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "T2_LIVE", carrierCode: "zto" }));

  await assert.rejects(
    () =>
      recordAutoReshipCancelOnly(h.db, {
        packageId: "pkg_cas_1",
        failedCarrierCode: "yunda",
        expectedTrackingNo: "T1_STALE",
        reason: "stale cancel-only must be rejected",
        nowUtcMs: h.now,
      } as Parameters<typeof recordAutoReshipCancelOnly>[1]),
    /CAS_CONFLICT|不一致/,
  );

  const ship = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_cas_1"));
  assert.equal(ship?.trackingNo, "T2_LIVE", "Live T2 must remain untouched");
  assert.equal(ship?.status, "pickup_scheduled");
  assert.equal((ship?.voidedTrackingNos ?? []).includes("T2_LIVE"), false, "Live T2 must NOT be voided");
});

test("Wave 2 [M4-04]: cross-order same-buyer rows without parentExternalOrderId never merge in preview OR commit (preview === commit)", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });

  const row1 = mkDyRow("696000000001", { maskedName: "林*敏", maskedPhone: "138****8888" });
  const row2 = mkDyRow("696000000002", { maskedName: "林*敏", maskedPhone: "138****8888" });

  const c1 = await commitDouyinImport(h.db, {
    orderRows: [row1],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now + 2 * HOUR_MS,
    nowUtcMs: h.now,
  });
  assert.equal(c1.createdPackages, 1);

  const preview2 = await previewDouyinImport(h.db, {
    orderRows: [row2],
    confirmZeroRefundsToday: true,
  });
  const c2 = await commitDouyinImport(h.db, {
    orderRows: [row2],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now + 2 * HOUR_MS,
    nowUtcMs: h.now + 1000,
  });
  assert.equal(preview2.mergedIntoExistingPkgCount, 0, "Preview must NOT claim cross-order non-parent merge");
  assert.equal(c2.mergedOrders, 0, "Commit must NOT merge distinct Douyin parent orders");
  assert.equal(c2.createdPackages, 1);

  // Same parentExternalOrderId MUST still merge in both preview and commit.
  const child1 = mkDyRow("696000000011", { parentExternalOrderId: "696000000010", maskedName: "陈*花", maskedPhone: "139****6666" });
  const child2 = mkDyRow("696000000012", { parentExternalOrderId: "696000000010", maskedName: "陈*花", maskedPhone: "139****6666" });
  await commitDouyinImport(h.db, { orderRows: [child1], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 2 * HOUR_MS, nowUtcMs: h.now + 2000 });
  const prevSameParent = await previewDouyinImport(h.db, { orderRows: [child2], confirmZeroRefundsToday: true });
  const commitSameParent = await commitDouyinImport(h.db, { orderRows: [child2], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 2 * HOUR_MS, nowUtcMs: h.now + 3000 });
  assert.equal(prevSameParent.mergedIntoExistingPkgCount, 1);
  assert.equal(commitSameParent.mergedOrders, 1);
});

test("Wave 2 [M5-01]: signed_return_pending (7/11 return or arbitration) auto-unfreezes when Douyin aftersale closes (14/28)", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  const extId = "696100000001";
  const pkgId = "pkg_signed_ret_1";
  const ordId = "ord_signed_ret_1";
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder(ordId, { channel: "douyin_online", externalOrderId: extId })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, {
      channel: "douyin_online",
      status: "signed",
      orderIds: [ordId],
      externalOrderIds: [extId],
      shippedAt: h.now - 2 * HOUR_MS,
      signedAt: h.now - HOUR_MS,
      aftersaleState: "signed_return_pending",
      orderAftersaleMap: { [extId]: "confirmed" },
      aftersaleOrderIds: [extId],
      confirmedRefundOrderIds: [extId],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: h.now - 2 * HOUR_MS, updatedAt: h.now - HOUR_MS })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", extId), orderId: ordId, packageId: pkgId, createdAt: h.now }],
  ]);

  const res = await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [],
    closedRefundEntries: [{ externalOrderId: extId }],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now,
    nowUtcMs: h.now + 10_000,
  });
  assert.equal(res.autoUnfrozenCount, 1, "Closing 7/11 return or arbitration must auto-unfreeze signed_return_pending");
  const pkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgId));
  assert.equal(pkgAfter?.aftersaleState, undefined);
  assert.deepEqual(pkgAfter?.confirmedRefundOrderIds ?? [], []);
});

test("Wave 2 [M5-03]: synthetic multi-SKU partial refund blocks blind confirm without child ID, prevents 5-min re-freeze after resolving, and unfreezes when all refunds on parent close", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  const parentId = "696200000000";
  const c1 = `${parentId}_1`;
  const c2 = `${parentId}_2`;
  const imp = await commitDouyinImport(h.db, {
    orderRows: [
      mkDyRow(c1, { parentExternalOrderId: parentId, skuCode: "TZ-SASA-01" }),
      mkDyRow(c2, { parentExternalOrderId: parentId, skuCode: "TZ-SASA-01" }),
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now + 2 * HOUR_MS,
    nowUtcMs: h.now,
  });
  assert.equal(imp.createdPackages, 1);
  const pkgs = await h.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online" });
  const pkg = pkgs[0]!;

  // Real Douyin refund arrives with real child order ID 696200000099 under same parentId (ambiguous synthetic partial).
  const realChildRefundId = "696200000099";
  await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [mkRefundRow(realChildRefundId, { parentExternalOrderId: parentId, stage: "confirmed", refundStatus: "refunded" })],
    dispatchableAtMs: h.now,
    nowUtcMs: h.now + 5_000,
  });

  // 1) Blind confirm without confirmedExternalOrderIds must be rejected so healthy sibling is not killed.
  const blindErr = await h.adminErr("admin.confirmPendingAftersaleRefund", { packageId: pkg._id }, h.now + 6_000);
  assert.equal(blindErr.code, "VALIDATION_ERROR");

  // 2) Explicit child confirm splits only c1 and records tombstone for realChildRefundId so next 5-min 30d refund pull does NOT re-freeze c2!
  await h.admin("admin.confirmPendingAftersaleRefund", {
    packageId: pkg._id,
    confirmedExternalOrderIds: [c1],
    resolvedRealRefundIds: [realChildRefundId],
  }, h.now + 7_000);
  const afterConfirm = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.deepEqual(afterConfirm?.externalOrderIds, [c2], "Only c1 should be cancelled; c2 must survive");
  assert.equal(afterConfirm?.aftersaleState, undefined, "Surviving c2 must be unfrozen");

  // Re-run 30-day aftersale pull with the SAME realChildRefundId 5 minutes later: must NOT re-freeze surviving c2!
  await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [mkRefundRow(realChildRefundId, { parentExternalOrderId: parentId, stage: "confirmed", refundStatus: "refunded" })],
    dispatchableAtMs: h.now,
    nowUtcMs: h.now + 300_000,
  });
  const afterRepull = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(afterRepull?.aftersaleState, undefined, "Surviving c2 must NOT be re-frozen by already-resolved realChildRefundId");
});

test("Wave 2 [M5-04]: resealing a split bag preserves voidedTrackingNos and post-ship partial return only marks refunded order, not healthy sibling", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_seal", { pool: "live", creditScore: 130, qcTier: "skip", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-W-SEAL" }));
  await h.db.insert(COLLECTIONS.BAG_STICKERS, mkSticker("BAG-NEW-02", "usr_w_seal"));

  // 1) Resealing a package that already had a cancelled shipment with voided/old tracking numbers must preserve voidedTrackingNos!
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_reseal_1", {
    channel: "douyin_online",
    status: "making",
    assignedWeaverId: "usr_w_seal",
    queueSeq: 1,
    reviewMode: "skip",
  }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_reseal_1", {
    fulfillMode: "douyin_online",
    status: "cancelled",
    trackingNo: "OLD_VOID_T1",
    voidedTrackingNos: ["EARLIER_VOID_T0"],
  }));

  await submitFinishedWork(h.db, {
    packageId: "pkg_reseal_1",
    weaverId: "usr_w_seal",
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" },
    imageHashes: ["h1_unique", "h2_unique"],
    bagStickerCode: "BAG-NEW-02",
    sealedPhotoFileId: "seal_1",
    nowUtcMs: h.now + 10_000,
  });
  const newShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_reseal_1"));
  assert.ok(newShip?.voidedTrackingNos?.includes("OLD_VOID_T1"), "Resealing must preserve prior cancelled trackingNo in voidedTrackingNos");
  assert.ok(newShip?.voidedTrackingNos?.includes("EARLIER_VOID_T0"), "Resealing must preserve prior voidedTrackingNos list");

  // 2) Post-ship partial return on a 2-order merged package must only mark the refunded order as refunded, not the healthy sibling!
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_ret_a", { channel: "douyin_online", externalOrderId: "696300000001", status: "paid" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_keep_b", { channel: "douyin_online", externalOrderId: "696300000002", status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_post_partial", {
      channel: "douyin_online",
      status: "signed",
      assignedWeaverId: "usr_w_seal",
      orderIds: ["ord_ret_a", "ord_keep_b"],
      externalOrderIds: ["696300000001", "696300000002"],
      shippedAt: h.now - 2 * HOUR_MS,
      signedAt: h.now - HOUR_MS,
      aftersaleState: "signed_return_pending",
      aftersaleOrderIds: ["696300000001"],
      confirmedRefundOrderIds: ["696300000001"],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_post_partial", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: h.now - 2 * HOUR_MS, updatedAt: h.now - HOUR_MS })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "696300000001"), orderId: "ord_ret_a", packageId: "pkg_post_partial", createdAt: h.now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "696300000002"), orderId: "ord_keep_b", packageId: "pkg_post_partial", createdAt: h.now }],
  ]);
  await recordDouyinReturnAtStation(h.db, { packageId: "pkg_post_partial", adminUserId: "usr_admin", nowUtcMs: h.now + 20_000 });
  const ordA = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_ret_a"));
  const ordB = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_keep_b"));
  assert.equal(ordA?.status, "refunded");
  assert.equal(ordB?.status, "paid", "Healthy sibling order in merged package must NOT be marked refunded");

  // Also test resolveInTransitReturn (return_to_weaver_stock) on partial multi-order package.
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_int_a", { channel: "douyin_online", externalOrderId: "696400000001", status: "paid" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_int_b", { channel: "douyin_online", externalOrderId: "696400000002", status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_int_partial", {
      channel: "douyin_online",
      status: "shipped",
      assignedWeaverId: "usr_w_seal",
      orderIds: ["ord_int_a", "ord_int_b"],
      externalOrderIds: ["696400000001", "696400000002"],
      shippedAt: h.now - HOUR_MS,
      aftersaleState: "in_transit_intercept",
      aftersaleOrderIds: ["696400000001"],
      confirmedRefundOrderIds: ["696400000001"],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_int_partial", { fulfillMode: "douyin_online", status: "in_transit", pickedUpAt: h.now - HOUR_MS, updatedAt: h.now })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "696400000001"), orderId: "ord_int_a", packageId: "pkg_int_partial", createdAt: h.now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "696400000002"), orderId: "ord_int_b", packageId: "pkg_int_partial", createdAt: h.now }],
  ]);
  await resolveInTransitReturn(h.db, { packageId: "pkg_int_partial", outcome: "return_to_weaver_stock", adminUserId: "usr_admin", nowUtcMs: h.now + 30_000 });
  const intA = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_int_a"));
  const intB = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_int_b"));
  assert.equal(intA?.status, "refunded");
  assert.equal(intB?.status, "paid", "Healthy sibling order must NOT be marked refunded on in-transit intercept");
});

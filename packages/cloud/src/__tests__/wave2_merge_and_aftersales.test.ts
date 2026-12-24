import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, ERROR_CODES, HOUR_MS, ORDER_PACKAGE_STATUS_SPEC, asOrderId, asPackageId, asPhotoReviewId, asSkuCode,
  type BagStickerDoc, type DispatchOfferDoc, type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc,
  type PhotoReviewDoc, type ShipmentDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  atomicSpecValidatedTransition,
  bagStickerId,
  cancelPackageShipmentAndStickerTx,
  claimPackageReversalCapability,
  closeOpenQcReviewsTx,
  commitDouyinImport,
  dispatchOfferId,
  externalOrderIndexId,
  markPackageOrdersRefundedTx,
  mustTransitionDoc,
  previewDouyinImport,
  recordAutoReshipCancelOnly,
  recordDouyinReturnAtStation,
  resolveInTransitReturn,
  reversePackageInTx,
  shipmentId,
  splitPackageForPartialReturnTx,
  submitFinishedWork,
  sumItemsMin,
  sumPackageCraftAndYarn,
  transitionDoc,
  transitionPackageCancellationTx,
  transitionStatus,
  weaverStockId,
  type TxDbAdapter,
} from "../index.ts";
import { createHarness, mkDyRow, mkOffer, mkOrder, mkPkg, mkRefundRow, mkShipment, mkSticker, mkStock, mkWeaver, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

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

test("PR-13.1: partial return split only affects target items/orders/stock and conserves quantities, minutes, and financial totals", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  const weaver = mkWeaver("usr_pr13_w1", { pool: "live", creditScore: 130, qcTier: "skip" });
  const ord1 = mkOrder("ord_pr13_1", { channel: "douyin_online", externalOrderId: "697000000001", skuCode: "SKU-A", qty: 2, status: "paid", reservedStockDocId: weaverStockId(weaver._id, "SKU-A") });
  const ord2 = mkOrder("ord_pr13_2", { channel: "douyin_online", externalOrderId: "697000000002", skuCode: "SKU-B", qty: 1, status: "paid", reservedStockDocId: weaverStockId(weaver._id, "SKU-B") });
  const item1 = { ...mkPkg("tmp1").itemsSnapshot[0]!, skuCode: asSkuCode("SKU-A"), qty: 2, standardMin: 40, craftFeeFen: 1500 as any, yarnPoolAccrualFen: 400 as any, materialCostFen: 600 as any, weaverShipShareFen: 200 as any };
  const item2 = { ...mkPkg("tmp2").itemsSnapshot[0]!, skuCode: asSkuCode("SKU-B"), qty: 1, standardMin: 60, craftFeeFen: 2200 as any, yarnPoolAccrualFen: 500 as any, materialCostFen: 700 as any, weaverShipShareFen: 300 as any };
  const stockA = mkStock(weaver._id, "SKU-A", {
    availableQty: 0, reservedQty: 2,
    items: [{ sourceType: "cancelled_order", createdAt: h.now }, { sourceType: "cancelled_order", createdAt: h.now }],
    reservations: [{ orderId: ord1._id, packageId: asPackageId("pkg_pr13_pre"), qty: 2, expireAt: h.now + HOUR_MS }],
  });
  const stockB = mkStock(weaver._id, "SKU-B", {
    availableQty: 0, reservedQty: 1,
    items: [{ sourceType: "cancelled_order", createdAt: h.now }],
    reservations: [{ orderId: ord2._id, packageId: asPackageId("pkg_pr13_pre"), qty: 1, expireAt: h.now + HOUR_MS }],
  });
  const prePkg = mkPkg("pkg_pr13_pre", {
    channel: "douyin_online", status: "offered", assignedWeaverId: weaver._id, isReadyStockReuse: true, reservedStockDocId: stockA._id,
    orderIds: [ord1._id, ord2._id], externalOrderIds: ["697000000001", "697000000002"],
    itemsSnapshot: [item1, item2], totalMin: 140,
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDERS, ord1],
    [COLLECTIONS.ORDERS, ord2],
    [COLLECTIONS.WEAVER_STOCK, stockA],
    [COLLECTIONS.WEAVER_STOCK, stockB],
    [COLLECTIONS.ORDER_PACKAGES, prePkg],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "697000000001"), orderId: ord1._id, packageId: prePkg._id, createdAt: h.now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "697000000002"), orderId: ord2._id, packageId: prePkg._id, createdAt: h.now }],
  ]);

  const beforeFin = sumPackageCraftAndYarn(prePkg);
  const beforeMin = sumItemsMin(prePkg.itemsSnapshot);

  // Tampered split (unconserved qty or craftFee) must fail closed without mutating DB
  await assert.rejects(
    () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, prePkg, {
      returnedOrderIds: [ord1._id], survivingOrderIds: [ord2._id],
      returnedExternalIds: ["697000000001"], survivingExternalIds: ["697000000002"],
      returnedItems: [{ ...item1, qty: 1 }], survivingItems: [item2],
    }, { splitStatus: "cancelled_full", releaseDetachedStock: true, markDetachedOrdersRefunded: true, nowUtcMs: h.now })),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, prePkg._id))?.version, 1);

  const splitRes = await h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, prePkg, {
    returnedOrderIds: [ord1._id], survivingOrderIds: [ord2._id],
    returnedExternalIds: ["697000000001"], survivingExternalIds: ["697000000002"],
    returnedItems: [item1], survivingItems: [item2],
  }, { splitStatus: "cancelled_full", releaseDetachedStock: true, markDetachedOrdersRefunded: true, nowUtcMs: h.now + 1000, conflictMsg: "conflict" }));

  assert.equal(splitRes.split, true);
  assert.ok(splitRes.survivingPkg && splitRes.splitPkg);
  assert.equal(splitRes.stockReleasedUnits, 2);

  // Conservation across surviving + split packages
  const survFin = sumPackageCraftAndYarn(splitRes.survivingPkg);
  const detFin = sumPackageCraftAndYarn(splitRes.splitPkg);
  assert.equal(survFin.totalQty + detFin.totalQty, beforeFin.totalQty);
  assert.equal(survFin.craftTotal + detFin.craftTotal, beforeFin.craftTotal);
  assert.equal(survFin.yarnAccrualTotal + detFin.yarnAccrualTotal, beforeFin.yarnAccrualTotal);
  assert.equal(survFin.materialTotal + detFin.materialTotal, beforeFin.materialTotal);
  assert.equal(survFin.weaverShipShareTotal + detFin.weaverShipShareTotal, beforeFin.weaverShipShareTotal);
  assert.equal(splitRes.survivingPkg.totalMin + splitRes.splitPkg.totalMin, beforeMin);

  // Only detached order/index/stock affected; surviving order/index/stock untouched
  const afterOrd1 = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1._id);
  const afterOrd2 = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord2._id);
  assert.equal(afterOrd1?.status, "refunded");
  assert.equal(afterOrd1?.reservedStockDocId, undefined);
  assert.equal(afterOrd2?.status, "paid");
  assert.equal(afterOrd2?.reservedStockDocId, stockB._id);

  const afterStockA = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockA._id);
  const afterStockB = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockB._id);
  assert.equal(afterStockA?.availableQty, 2);
  assert.equal(afterStockA?.reservedQty, 0);
  assert.equal(afterStockB?.availableQty, 0);
  assert.equal(afterStockB?.reservedQty, 1);

  const idx1 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "697000000001"));
  const idx2 = await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "697000000002"));
  assert.equal(idx1?.packageId, splitRes.splitPkg._id);
  assert.equal(idx2?.packageId, prePkg._id);
});

test("PR-13.2: step-by-step injected failure in reversePackageInTx and splitPackageForPartialReturnTx rolls back atomically", async () => {
  const wrapFailOnStep = (tx: TxDbAdapter, failStep: number): { proxy: TxDbAdapter; writes: number } => {
    const state = { writes: 0 };
    const bump = () => {
      state.writes++;
      if (state.writes === failStep) throw new Error(`INJECTED_STEP_FAILURE_${failStep}`);
    };
    const proxy: TxDbAdapter = {
      isTransaction: true,
      get: (col, id) => tx.get(col as never, id as never),
      insert: (col, doc) => { bump(); return tx.insert(col as never, doc as never); },
      put: (col, doc) => { bump(); return tx.put(col as never, doc as never); },
      atomicUpdate: (col, id, guard, mutate) => { bump(); return tx.atomicUpdate(col as never, id as never, guard as never, mutate as never); },
      remove: (col, id) => { bump(); return tx.remove(col as never, id as never); },
      transaction: (fn) => fn(proxy),
    };
    return { proxy, get writes() { return state.writes; } };
  };

  // A) reversePackageInTx (transition + offer revoke + stock release + shipment cancel + sticker void + QC close + order refund)
  for (let failStep = 1; failStep <= 7; failStep++) {
    const db = new InMemoryDb({ enforceWorldInvariants: false });
    const now = Date.UTC(2026, 6, 1);
    const weaver = mkWeaver("usr_rb_w1");
    const ord = mkOrder("ord_rb_1", { status: "paid", reservedStockDocId: weaverStockId(weaver._id, "SKU-1") });
    const stock = mkStock(weaver._id, "SKU-1", {
      availableQty: 0, reservedQty: 1, items: [{ sourceType: "cancelled_order", createdAt: now }],
      reservations: [{ orderId: ord._id, packageId: asPackageId("pkg_rb_1"), qty: 1, expireAt: now + HOUR_MS }],
    });
    const pkg = mkPkg("pkg_rb_1", {
      status: "photo_review", assignedWeaverId: weaver._id, attemptCount: 1, bagQrCode: "BAG-RB-1",
      orderIds: [ord._id], isReadyStockReuse: true, reservedStockDocId: stock._id,
    });
    const offer = mkOffer(dispatchOfferId(pkg._id, 1), pkg._id, weaver._id, { attemptNo: 1, status: "accepted" });
    const ship = mkShipment(pkg._id, { status: "ready_to_ship" });
    const sticker = mkSticker("BAG-RB-1", weaver._id, { status: "bound", boundPackageId: pkg._id });
    const rev: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_rb_1"), scene: "shipment_qc", targetId: pkg._id, weaverId: weaver._id,
      photoFileIds: ["f1"], imageHashes: ["h1"], duplicateFlag: false, isCalibrationSample: false,
      requiredVotes: 1, slaDeadlineAt: now + HOUR_MS, voteCount: 0, status: "pending", version: 1, createdAt: now,
    };
    await putMany(db, [
      [COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, ord], [COLLECTIONS.WEAVER_STOCK, stock],
      [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.DISPATCH_OFFERS, offer], [COLLECTIONS.SHIPMENTS, ship],
      [COLLECTIONS.BAG_STICKERS, sticker], [COLLECTIONS.PHOTO_REVIEWS, rev],
    ]);

    await assert.rejects(
      () => db.transaction((tx) => reversePackageInTx(wrapFailOnStep(tx, failStep).proxy, pkg, {
        toStatus: "cancelled_made",
        revokeOffer: { includeAccepted: true, expectedWeaverId: weaver._id },
        releaseStock: true,
        cancelShipmentAndSticker: true,
        closeQcReviews: { reviewIds: [rev._id], decidedBy: "admin", rejectReason: "cancel" },
        refundOrderIds: [ord._id],
        nowUtcMs: now + 1000,
        conflictMsg: "conflict",
      })),
      new RegExp(`INJECTED_STEP_FAILURE_${failStep}`),
    );

    assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, "photo_review", `step ${failStep} must roll back pkg`);
    assert.equal((await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offer._id))?.status, "accepted", `step ${failStep} must roll back offer`);
    assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock._id))?.reservedQty, 1, `step ${failStep} must roll back stock`);
    assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))?.status, "ready_to_ship", `step ${failStep} must roll back shipment`);
    assert.equal((await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, sticker._id))?.status, "bound", `step ${failStep} must roll back sticker`);
    assert.equal((await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, rev._id))?.status, "pending", `step ${failStep} must roll back qc review`);
    assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ord._id))?.status, "paid", `step ${failStep} must roll back order`);
  }

  // B) splitPackageForPartialReturnTx (surviving update + ship cancel + sticker void + stock release + split insert + extIndex repoint + order refund)
  for (let failStep = 1; failStep <= 7; failStep++) {
    const db = new InMemoryDb({ enforceWorldInvariants: false });
    const now = Date.UTC(2026, 6, 1);
    const weaver = mkWeaver("usr_srb_w1");
    const ord1 = mkOrder("ord_srb_1", { channel: "douyin_online", externalOrderId: "697100000001", skuCode: "SKU-A", qty: 1, status: "paid", reservedStockDocId: weaverStockId(weaver._id, "SKU-A") });
    const ord2 = mkOrder("ord_srb_2", { channel: "douyin_online", externalOrderId: "697100000002", skuCode: "SKU-B", qty: 1, status: "paid" });
    const it1 = { ...mkPkg("t1").itemsSnapshot[0]!, skuCode: asSkuCode("SKU-A"), qty: 1 };
    const it2 = { ...mkPkg("t2").itemsSnapshot[0]!, skuCode: asSkuCode("SKU-B"), qty: 1 };
    const stock = mkStock(weaver._id, "SKU-A", {
      availableQty: 0, reservedQty: 1, items: [{ sourceType: "cancelled_order", createdAt: now }],
      reservations: [{ orderId: ord1._id, packageId: asPackageId("pkg_srb_1"), qty: 1, expireAt: now + HOUR_MS }],
    });
    const pkg = mkPkg("pkg_srb_1", {
      channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: weaver._id, bagQrCode: "BAG-SRB-1",
      orderIds: [ord1._id, ord2._id], externalOrderIds: ["697100000001", "697100000002"],
      itemsSnapshot: [it1, it2], totalMin: sumItemsMin([it1, it2]), reservedStockDocId: stock._id,
    });
    const ship = mkShipment(pkg._id, { status: "ready_to_ship" });
    const sticker = mkSticker("BAG-SRB-1", weaver._id, { status: "bound", boundPackageId: pkg._id });
    const idx1: ExternalOrderIndexDoc = { _id: externalOrderIndexId("douyin_online", "697100000001"), orderId: ord1._id, packageId: pkg._id, createdAt: now };
    const idx2: ExternalOrderIndexDoc = { _id: externalOrderIndexId("douyin_online", "697100000002"), orderId: ord2._id, packageId: pkg._id, createdAt: now };
    await putMany(db, [
      [COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, ord1], [COLLECTIONS.ORDERS, ord2], [COLLECTIONS.WEAVER_STOCK, stock],
      [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.SHIPMENTS, ship], [COLLECTIONS.BAG_STICKERS, sticker],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, idx1], [COLLECTIONS.EXTERNAL_ORDER_INDEX, idx2],
    ]);

    await assert.rejects(
      () => db.transaction((tx) => splitPackageForPartialReturnTx(wrapFailOnStep(tx, failStep).proxy, pkg, {
        returnedOrderIds: [ord1._id], survivingOrderIds: [ord2._id],
        returnedExternalIds: ["697100000001"], survivingExternalIds: ["697100000002"],
        returnedItems: [it1], survivingItems: [it2],
      }, {
        splitStatus: "cancelled_made", survivingStatus: "manual_hold", survivingPatch: { bagQrCode: undefined },
        cancelShipmentAndSticker: true, releaseDetachedStock: true, markDetachedOrdersRefunded: true, nowUtcMs: now + 1000, conflictMsg: "conflict",
      })),
      new RegExp(`INJECTED_STEP_FAILURE_${failStep}`),
    );

    const allPkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
    assert.equal(allPkgs.length, 1, `split step ${failStep} must not leave orphan split package`);
    assert.equal(allPkgs[0]?.status, "ready_to_ship", `split step ${failStep} must roll back surviving pkg`);
    assert.deepEqual(allPkgs[0]?.orderIds, [ord1._id, ord2._id]);
    assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))?.status, "ready_to_ship");
    assert.equal((await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, sticker._id))?.status, "bound");
    assert.equal((await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stock._id))?.reservedQty, 1);
    assert.equal((await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idx1._id))?.packageId, pkg._id);
    assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1._id))?.status, "paid");
  }
});

test("PR-13.3: cross-tx, wrong-package, wrong-order, forged-cap, non-tx, and duplicate-cancel are rejected while other legal transitions keep working", async () => {
  const db = new InMemoryDb({ enforceWorldInvariants: false });
  const now = Date.UTC(2026, 6, 1);
  const ordA1 = mkOrder("ord_sec_a1", { channel: "douyin_online", externalOrderId: "697200000001", status: "paid" });
  const ordA2 = mkOrder("ord_sec_a2", { channel: "douyin_online", externalOrderId: "697200000002", status: "paid" });
  const ordB = mkOrder("ord_sec_b1", { channel: "douyin_online", externalOrderId: "697200000003", status: "paid" });
  const itA1 = { ...mkPkg("ta1").itemsSnapshot[0]!, skuCode: asSkuCode("SKU-A"), qty: 1 };
  const itA2 = { ...mkPkg("ta2").itemsSnapshot[0]!, skuCode: asSkuCode("SKU-B"), qty: 1 };
  const pkgA = mkPkg("pkg_sec_a", {
    channel: "douyin_online", status: "waiting_dispatch",
    orderIds: [ordA1._id, ordA2._id], externalOrderIds: ["697200000001", "697200000002"],
    itemsSnapshot: [itA1, itA2], totalMin: sumItemsMin([itA1, itA2]),
  });
  const pkgB = mkPkg("pkg_sec_b", {
    channel: "douyin_online", status: "waiting_dispatch",
    orderIds: [ordB._id], externalOrderIds: ["697200000003"],
  });
  await putMany(db, [
    [COLLECTIONS.ORDERS, ordA1], [COLLECTIONS.ORDERS, ordA2], [COLLECTIONS.ORDERS, ordB],
    [COLLECTIONS.ORDER_PACKAGES, pkgA], [COLLECTIONS.ORDER_PACKAGES, pkgB],
    // Intentionally corrupt idx for 697200000001 to belong to pkgB to test cross-package index protection
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "697200000001"), orderId: ordA1._id, packageId: pkgB._id, createdAt: now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "697200000002"), orderId: ordA2._id, packageId: pkgA._id, createdAt: now }],
  ]);

  // 1) Non-tx adapter rejected across all reversal/split helpers
  await assert.rejects(() => reversePackageInTx(db as unknown as TxDbAdapter, pkgB, { toStatus: "cancelled_full", nowUtcMs: now }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => splitPackageForPartialReturnTx(db as unknown as TxDbAdapter, pkgA, { returnedOrderIds: [ordA1._id], survivingOrderIds: [ordA2._id], returnedExternalIds: ["697200000001"], survivingExternalIds: ["697200000002"], returnedItems: [itA1], survivingItems: [itA2] }, { splitStatus: "cancelled_full", nowUtcMs: now }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => cancelPackageShipmentAndStickerTx(db as unknown as TxDbAdapter, pkgB, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => closeOpenQcReviewsTx(db as unknown as TxDbAdapter, [], { decidedBy: "a", rejectReason: "r", nowUtcMs: now }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => markPackageOrdersRefundedTx(db as unknown as TxDbAdapter, [ordB._id], now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);

  // 2) Direct cancel transition & atomicSpecValidatedTransition bypass & forged/re-claimed capability rejected
  assert.throws(() => claimPackageReversalCapability(), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  await db.transaction(async (tx) => {
    await assert.rejects(() => (transitionDoc as any)(tx, COLLECTIONS.ORDER_PACKAGES, pkgB, "cancelled_full", undefined, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => (transitionStatus as any)(tx, COLLECTIONS.ORDER_PACKAGES, pkgB._id, ORDER_PACKAGE_STATUS_SPEC, "waiting_dispatch", "cancelled_full", 1, undefined, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => atomicSpecValidatedTransition(tx, COLLECTIONS.ORDER_PACKAGES, pkgB._id, () => true, (c) => ({ ...c, status: "cancelled_full", version: c.version + 1 })), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
    await assert.rejects(() => transitionPackageCancellationTx({} as any, tx, pkgB, "cancelled_full", undefined, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  });

  // 3) Cross-tx, wrong-package, and wrong-target-status attempts INSIDE a live reversal AsyncLocalStorage scope are all rejected
  const otherDb = new InMemoryDb({ enforceWorldInvariants: false });
  await otherDb.insert(COLLECTIONS.ORDER_PACKAGES, pkgB);
  await otherDb.transaction(async (otherTx) => {
    await db.transaction(async (tx) => {
      let crossTxErr: unknown;
      let wrongPkgErr: unknown;
      let wrongStatusErr: unknown;
      await reversePackageInTx(tx, pkgB, {
        toStatus: "cancelled_full",
        nowUtcMs: now,
        patch: () => {
          // Inside authorizedPackageCancel scope for (tx, pkgB._id, "cancelled_full"):
          // Synchronous guard checks run before any await inside transitionStatus!
          (transitionDoc as any)(otherTx, COLLECTIONS.ORDER_PACKAGES, pkgB, "cancelled_full", undefined, now).catch((e: unknown) => { crossTxErr = e; });
          (transitionDoc as any)(tx, COLLECTIONS.ORDER_PACKAGES, pkgA, "cancelled_full", undefined, now).catch((e: unknown) => { wrongPkgErr = e; });
          (transitionDoc as any)(tx, COLLECTIONS.ORDER_PACKAGES, pkgB, "cancelled_made", undefined, now).catch((e: unknown) => { wrongStatusErr = e; });
          return { aftersaleNote: "ok" };
        },
      });
      await new Promise((r) => setImmediate(r));
      assert.ok(crossTxErr instanceof AppError && crossTxErr.code === ERROR_CODES.FORBIDDEN, "cross-tx cancel must throw FORBIDDEN");
      assert.ok(wrongPkgErr instanceof AppError && wrongPkgErr.code === ERROR_CODES.FORBIDDEN, "wrong-package cancel must throw FORBIDDEN");
      assert.ok(wrongStatusErr instanceof AppError && wrongStatusErr.code === ERROR_CODES.FORBIDDEN, "wrong-status cancel must throw FORBIDDEN");
    });
  });
  assert.equal((await otherDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgB._id))?.status, "waiting_dispatch", "otherTx package must stay untouched");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgA._id))?.status, "waiting_dispatch", "wrong package pkgA must stay untouched");
  const cancelledB = (await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgB._id))!;
  assert.equal(cancelledB.status, "cancelled_full");

  // 4) Duplicate cancel on already-cancelled package (both fresh terminal doc & stale snapshot) rejected
  await db.transaction(async (tx) => {
    await assert.rejects(
      () => reversePackageInTx(tx, cancelledB, { toStatus: "cancelled_full", nowUtcMs: now + 1000, conflictMsg: "dup" }),
      (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
    await assert.rejects(
      () => reversePackageInTx(tx, pkgB, { toStatus: "cancelled_full", nowUtcMs: now + 1000, conflictMsg: "stale_dup" }),
      (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT,
    );
    await assert.rejects(
      () => splitPackageForPartialReturnTx(tx, cancelledB, { returnedOrderIds: [ordB._id], survivingOrderIds: [ordA2._id], returnedExternalIds: [], survivingExternalIds: [], returnedItems: [itA1], survivingItems: [itA2] }, { splitStatus: "cancelled_full", nowUtcMs: now + 1000 }),
      (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
  });

  // 5) Wrong order key in reversePackageInTx & cross-package EXTERNAL_ORDER_INDEX mismatch in splitPackageForPartialReturnTx rejected
  await db.transaction(async (tx) => {
    await assert.rejects(
      () => reversePackageInTx(tx, pkgA, { toStatus: "cancelled_full", refundOrderIds: [ordB._id], nowUtcMs: now + 2000 }),
      (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    );
  });
  await assert.rejects(
    () => db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgA, {
      returnedOrderIds: [ordA1._id], survivingOrderIds: [ordA2._id],
      returnedExternalIds: ["697200000001"], survivingExternalIds: ["697200000002"],
      returnedItems: [itA1], survivingItems: [itA2],
    }, { splitStatus: "cancelled_full", markDetachedOrdersRefunded: true, nowUtcMs: now + 2000 })),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT,
  );
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgA._id))?.version, 1, "cross-package index failure must roll back pkgA");
  assert.equal((await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "697200000001")))?.packageId, pkgB._id);

  // 6) Other legal state transitions on ORDER_PACKAGES still work normally
  let cur = mkPkg("pkg_legal_flow", { status: "confirming" });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, cur);
  for (const nextStatus of ["waiting_dispatch", "offered", "making", "photo_review", "awaiting_seal", "ready_to_ship", "shipped", "signed", "settled_ready", "settled"] as const) {
    cur = await mustTransitionDoc(db, COLLECTIONS.ORDER_PACKAGES, cur, nextStatus, undefined, now + 3000);
    assert.equal(cur.status, nextStatus);
  }
  const retPkg = mkPkg("pkg_legal_ret", { status: "signed" });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, retPkg);
  assert.equal((await mustTransitionDoc(db, COLLECTIONS.ORDER_PACKAGES, retPkg, "returned", undefined, now + 3000)).status, "returned");
});

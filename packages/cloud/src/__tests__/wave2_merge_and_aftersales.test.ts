import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, ORDER_PACKAGE_STATUS_SPEC, ZERO_FEN,
  asFen, asLedgerEntryId, asOrderId, asPackageId, asPhotoReviewId, asSkuCode,
  type BagStickerDoc, type DispatchOfferDoc, type ExternalOrderIndexDoc, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc,
  type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type WeaverAccountDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  accruePackageYarnOnShippedTx,
  atomicSpecValidatedTransition,
  bagStickerId,
  cancelPackageShipmentAndStickerTx,
  claimPackageReversalCapability,
  closeOpenQcReviewsTx,
  commitDouyinImport,
  completeReturnStationResale,
  dispatchOfferId,
  externalOrderIndexId,
  ledgerKeyCourierClaim,
  ledgerKeyLossComp,
  ledgerKeyReturnAdvance,
  ledgerKeyReturnResaleBalance,
  markPackageOrdersRefundedTx,
  mustTransitionDoc,
  previewDouyinImport,
  reconcileAllWeaverAccounts,
  recordAutoReshipCancelOnly,
  recordCourierClaimRecovery,
  recordDouyinReturnAtStation,
  recordPackageLogisticsLoss,
  requestMpBuyerRefund,
  resolveInTransitReturn,
  resolvePendingRefundByAdmin,
  reversePackageInTx,
  shipmentId,
  splitPackageForPartialReturnTx,
  submitFinishedWork,
  sumItemsMin,
  sumPackageCraftAndYarn,
  transitionDoc,
  transitionPackageCancellationTx,
  transitionStatus,
  weaverAccountId,
  weaverStockId,
  type TxDbAdapter,
} from "../index.ts";
import { syncDouyinPackageLogistics } from "../services/douyinCsv/logisticsSync.ts";
import { resolveDouyinExternalOrderIndices } from "../services/douyinCsv/shared.ts";
import { createHarness, mkDyRow, mkOffer, mkOrder, mkPayment, mkPkg, mkRefundRow, mkShipment, mkSticker, mkStock, mkWeaver, putMany, seedBuyerWithAddr, seedCatalog, seedDoc } from "./_helpers.ts";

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
  const twoItemSnap = [{ ...mkPkg("tmp_two").itemsSnapshot[0]!, qty: 2 }];
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_ret_a", { channel: "douyin_online", externalOrderId: "696300000001", status: "paid" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_keep_b", { channel: "douyin_online", externalOrderId: "696300000002", status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_post_partial", {
      channel: "douyin_online",
      status: "signed",
      assignedWeaverId: "usr_w_seal",
      orderIds: ["ord_ret_a", "ord_keep_b"],
      externalOrderIds: ["696300000001", "696300000002"],
      itemsSnapshot: twoItemSnap,
      totalMin: 120,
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
      itemsSnapshot: twoItemSnap,
      totalMin: 120,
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

test("PR-18a.1: dual-channel in-transit intercept succeeded compares craft, yarn, stock, refunds, ledgers, and external calls", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_18a_b1", "13900018001");
  const wDy = mkWeaver("usr_18a_w_dy", { pool: "live", creditScore: 130, qcTier: "skip", doudianAddrSyncState: "synced" });
  const wMp = mkWeaver("usr_18a_w_mp", { pool: "mp", creditScore: 130, qcTier: "skip" });
  let wxInitCalls = 0;
  let wxQueryCalls = 0;
  const initiatedRefunds = new Set<string>();
  const countedPayPort = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) {
      wxInitCalls++;
      initiatedRefunds.add(p.outRefundNo);
      return { wxRefundId: `wx_18a_${p.outRefundNo}`, status: "SUCCESS" as const };
    },
    async queryRefund(p: Parameters<NonNullable<typeof h.ports.payment.queryRefund>>[0]) {
      wxQueryCalls++;
      return initiatedRefunds.has(p.outRefundNo)
        ? { wxRefundId: `wx_18a_${p.outRefundNo}`, status: "SUCCESS" as const }
        : { status: "NOT_FOUND" as const };
    },
  };

  const itemA = { ...mkPkg("t_dy_1").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 2, craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(300) };
  const pkgDy = mkPkg("pkg_18a_dy_int", {
    channel: "douyin_online", status: "shipped", assignedWeaverId: wDy._id,
    orderIds: ["ord_18a_dy_1", "ord_18a_dy_2"], externalOrderIds: ["DY_18A_INT_1", "DY_18A_INT_2"],
    itemsSnapshot: [itemA], totalMin: 120, shippedAt: h.now - HOUR_MS,
    aftersaleState: "in_transit_intercept", aftersaleOrderIds: ["DY_18A_INT_1"], confirmedRefundOrderIds: ["DY_18A_INT_1"],
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wDy], [COLLECTIONS.USERS, wMp],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_dy_1", { channel: "douyin_online", externalOrderId: "DY_18A_INT_1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_dy_2", { channel: "douyin_online", externalOrderId: "DY_18A_INT_2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.ORDER_PACKAGES, pkgDy],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgDy._id, { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "SF_18A_DY_1", pickedUpAt: h.now - HOUR_MS })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_18A_INT_1"), orderId: asOrderId("ord_18a_dy_1"), packageId: pkgDy._id, createdAt: h.now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_18A_INT_2"), orderId: asOrderId("ord_18a_dy_2"), packageId: pkgDy._id, createdAt: h.now }],
  ]);
  await h.db.transaction((tx) => accruePackageYarnOnShippedTx(tx, pkgDy, h.now - HOUR_MS));

  const dyRes = await resolveInTransitReturn(h.db, {
    packageId: pkgDy._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin",
    interceptFeeFen: 800, returnTrackingNo: "RET_DY_001", paymentPort: countedPayPort, nowUtcMs: h.now,
  });
  assert.equal(dyRes.packageStatus, "shipped", "Douyin partial split keeps surviving pkg shipped");
  assert.equal(dyRes.refund?.status, "succeeded");
  assert.equal(dyRes.refund?.channel, "douyin_online");
  assert.equal(dyRes.refund?.amountFen, asFen(5900));
  assert.equal(wxInitCalls, 0, "Douyin intercept must never call wxpay");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_18a_dy_1")))?.status, "refunded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_18a_dy_2")))?.status, "paid");
  const dyStock = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wDy._id, "TZ-SASA-01"));
  assert.equal(dyStock?.availableQty, 1, "Douyin partial intercept restocks exactly 1 detached unit");
  const dyAcc = await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wDy._id));
  assert.equal(dyAcc?.payableBalanceFen, ZERO_FEN, "Intercept to stock pays 0 craft wage");
  assert.equal(dyAcc?.prepaidYarnBalanceFen, asFen(300), "Prepaid yarn return credits 1 detached unit yarn");
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`intercept_fee:${dyRes.refund!.packageId}`)));

  const ledgerCountAfterDy = (await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length;
  await assert.rejects(
    () => resolveInTransitReturn(h.db, { packageId: dyRes.refund!.packageId, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", paymentPort: countedPayPort, nowUtcMs: h.now + 500 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, ledgerCountAfterDy);
  assert.equal(wxInitCalls, 0);

  const pkgMp = mkPkg("pkg_18a_mp_int", {
    channel: "mp_wechat", status: "shipped", buyerUserId: buyerId, assignedWeaverId: wMp._id,
    orderIds: ["ord_18a_mp_1"], externalOrderIds: [],
    itemsSnapshot: [{ ...itemA, qty: 1 }], totalMin: 60, shippedAt: h.now - HOUR_MS,
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_mp_1", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_18a_mp_1", { buyerUserId: buyerId, amountFen: asFen(5900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, pkgMp],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgMp._id, { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "KD_18A_MP_1", pickedUpAt: h.now - HOUR_MS })],
  ]);
  await h.db.transaction((tx) => accruePackageYarnOnShippedTx(tx, pkgMp, h.now - HOUR_MS));
  const mpReqRef = await requestMpBuyerRefund(h.db, { orderId: "ord_18a_mp_1", buyerUserId: buyerId, reason: "在途不要了", nowUtcMs: h.now + 1000 });
  assert.equal(mpReqRef.trigger, "in_transit_intercept");
  assert.equal(mpReqRef.status, "pending_review");

  const mpRes = await resolveInTransitReturn(h.db, {
    packageId: pkgMp._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin",
    interceptFeeFen: 600, returnTrackingNo: "RET_MP_001", paymentPort: countedPayPort, nowUtcMs: h.now + 2000,
  });
  assert.equal(mpRes.packageStatus, "cancelled_made");
  assert.equal(mpRes.refund?._id, mpReqRef._id, "MP intercept reuses pending_review refund doc");
  assert.equal(mpRes.refund?.status, "succeeded");
  assert.equal(wxInitCalls, 1, "MP intercept calls wxpay initiateRefund exactly once");
  assert.equal(wxQueryCalls, 1, "MP intercept checks queryRefund once on refunding recovery before initiateRefund");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_18a_mp_1")))?.status, "refunded");
  const mpStock = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wMp._id, "TZ-SASA-01"));
  assert.equal(mpStock?.availableQty, 1);
  const mpAcc = await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wMp._id));
  assert.equal(mpAcc?.payableBalanceFen, ZERO_FEN);
  assert.equal(mpAcc?.prepaidYarnBalanceFen, asFen(300));
  const mpRefLedger = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`intercept_ref:${mpReqRef._id}`));
  assert.ok(mpRefLedger?.lines.some((l) => l.accountCode === LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH && l.creditFen === asFen(5900)));

  const ledgerCountAfterMp = (await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length;
  const dupWebhook = await resolvePendingRefundByAdmin(h.db, {
    refundId: mpReqRef._id, adminUserId: "wxpay_refund_webhook", approve: true,
    paymentPort: countedPayPort, confirmedFromWebhook: true, wxRefundIdHint: "wx_dup_1", nowUtcMs: h.now + 3000,
  });
  assert.equal(dupWebhook.status, "succeeded");
  await assert.rejects(
    () => resolveInTransitReturn(h.db, { packageId: pkgMp._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", paymentPort: countedPayPort, nowUtcMs: h.now + 3500 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal(wxInitCalls, 1, "Duplicate notifications must not trigger another wxpay call");
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wMp._id, "TZ-SASA-01")))?.availableQty, 1);
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, ledgerCountAfterMp);

  const pkgDySeq = mkPkg("pkg_18a_dy_seq", {
    channel: "douyin_online", status: "signed", assignedWeaverId: wDy._id,
    orderIds: ["ord_18a_seq_1", "ord_18a_seq_2"], externalOrderIds: ["DY_SEQ_1", "DY_SEQ_2"],
    itemsSnapshot: [itemA], totalMin: 120, shippedAt: h.now - 2 * HOUR_MS, signedAt: h.now - HOUR_MS,
    aftersaleState: "signed_return_pending", aftersaleOrderIds: ["DY_SEQ_2"], confirmedRefundOrderIds: ["DY_SEQ_2"],
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_seq_1", { channel: "douyin_online", externalOrderId: "DY_SEQ_1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_seq_2", { channel: "douyin_online", externalOrderId: "DY_SEQ_2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.ORDER_PACKAGES, pkgDySeq],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgDySeq._id, { fulfillMode: "douyin_online", status: "signed", pickedUpAt: h.now - 2 * HOUR_MS })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_SEQ_1"), orderId: asOrderId("ord_18a_seq_1"), packageId: pkgDySeq._id, createdAt: h.now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_SEQ_2"), orderId: asOrderId("ord_18a_seq_2"), packageId: pkgDySeq._id, createdAt: h.now }],
  ]);
  const seq1 = await recordDouyinReturnAtStation(h.db, { packageId: pkgDySeq._id, adminUserId: "usr_admin", nowUtcMs: h.now + 4000 });
  assert.equal(seq1.refund.orderId, asOrderId("ord_18a_seq_2"));
  const seq2 = await recordDouyinReturnAtStation(h.db, { packageId: pkgDySeq._id, adminUserId: "usr_admin", nowUtcMs: h.now + 5000 });
  assert.equal(seq2.refund.orderId, asOrderId("ord_18a_seq_1"));

  const pkgMpAlreadyRef = mkPkg("pkg_18a_mp_already_ref", {
    channel: "mp_wechat", status: "cancelled_made", buyerUserId: buyerId, assignedWeaverId: wMp._id,
    orderIds: ["ord_18a_mp_already"], externalOrderIds: [], itemsSnapshot: [{ ...itemA, qty: 1 }], totalMin: 60,
    aftersaleState: "in_transit_intercept",
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_mp_already", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "refunded", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.ORDER_PACKAGES, pkgMpAlreadyRef],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgMpAlreadyRef._id, { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "KD_ALREADY_1" })],
    [COLLECTIONS.REFUNDS, {
      _id: "ref_ord_18a_mp_already_1" as RefundDoc["_id"], orderId: asOrderId("ord_18a_mp_already"), packageId: pkgMpAlreadyRef._id,
      channel: "mp_wechat", trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5900), weaverCraftPolicy: "keep_as_stock",
      status: "succeeded", operatorId: "usr_admin", reason: "已退", version: 2, createdAt: h.now - 1000, completedAt: h.now - 500,
    }],
  ]);
  const alreadyRefRes = await resolveInTransitReturn(h.db, {
    packageId: pkgMpAlreadyRef._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", paymentPort: countedPayPort, nowUtcMs: h.now + 6000,
  });
  assert.equal(alreadyRefRes.refund?._id, "ref_ord_18a_mp_already_1");
  assert.equal(wxInitCalls, 1, "Already-refunded MP cancelled_made intercept must not double-refund via wxpay");

  const pkgMpForeignRef = mkPkg("pkg_18a_mp_foreign_ref", {
    channel: "mp_wechat", status: "shipped", buyerUserId: buyerId, assignedWeaverId: wMp._id,
    orderIds: ["ord_18a_mp_target"], externalOrderIds: [], itemsSnapshot: [{ ...itemA, qty: 1 }], totalMin: 60,
    shippedAt: h.now - HOUR_MS, aftersaleState: "in_transit_intercept",
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_mp_target", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_18a_mp_target", { buyerUserId: buyerId, amountFen: asFen(5900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, pkgMpForeignRef],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgMpForeignRef._id, { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "KD_FOREIGN_1", pickedUpAt: h.now - HOUR_MS })],
    [COLLECTIONS.REFUNDS, {
      _id: "ref_ord_other_1" as RefundDoc["_id"], orderId: asOrderId("ord_18a_mp_other"), packageId: pkgMpForeignRef._id,
      channel: "mp_wechat", trigger: "quality_defect", autoApproved: false, amountFen: asFen(1000), weaverCraftPolicy: "none",
      status: "succeeded", operatorId: "usr_admin", reason: "其他单已退", version: 2, createdAt: h.now - 2000, completedAt: h.now - 1500,
    }],
  ]);
  const foreignRes = await resolveInTransitReturn(h.db, {
    packageId: pkgMpForeignRef._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", paymentPort: countedPayPort, nowUtcMs: h.now + 7000,
  });
  assert.equal(foreignRes.refund?.trigger, "in_transit_intercept");
  assert.equal(foreignRes.refund?.orderId, asOrderId("ord_18a_mp_target"));
  assert.equal(foreignRes.refund?.status, "succeeded");
  assert.equal(wxInitCalls, 2, "Unrelated succeeded refund on package must not suppress target intercept wxpay refund");
  assert.equal((await reconcileAllWeaverAccounts(h.db)).ok, true);
});

test("PR-18a.2: dual-channel intercept failed -> signed return preserves 7d freeze, 0 refunds/stock/external calls, and rejects repeat", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const w = mkWeaver("usr_18a_w_sign", { pool: "live", creditScore: 130, qcTier: "skip" });
  let wxCalls = 0;
  const payPort = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) { wxCalls++; return h.ports.payment.initiateRefund(p); },
  };
  for (const [ch, pkgId, shipMode] of [
    ["douyin_online", "pkg_18a_fail_dy", "douyin_online"],
    ["mp_wechat", "pkg_18a_fail_mp", "kuaidi100_pickup"],
  ] as const) {
    await putMany(h.db, [
      [COLLECTIONS.USERS, w],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, {
        channel: ch, status: "shipped", assignedWeaverId: w._id,
        shippedAt: h.now - HOUR_MS, aftersaleState: "in_transit_intercept",
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: shipMode, status: "in_transit", pickedUpAt: h.now - HOUR_MS })],
    ]);
    const res = await resolveInTransitReturn(h.db, {
      packageId: pkgId, outcome: "failed_to_signed_return", adminUserId: "usr_admin",
      returnTrackingNo: `RET_FAIL_${ch}`, paymentPort: payPort, nowUtcMs: h.now,
    });
    assert.equal(res.packageStatus, "signed");
    const pkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pkgId));
    assert.equal(pkgAfter?.aftersaleState, "signed_return_pending");
    assert.equal(pkgAfter?.settleEligibleAt, h.now + 7 * DAY_MS);
    assert.equal(pkgAfter?.aftersaleReturnTrackingNo, `RET_FAIL_${ch}`);
    assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId)))?.status, "signed");
    await assert.rejects(
      () => resolveInTransitReturn(h.db, { packageId: pkgId, outcome: "failed_to_signed_return", adminUserId: "usr_admin", paymentPort: payPort, nowUtcMs: h.now + 1000 }),
      (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
  }
  assert.equal(wxCalls, 0);
  assert.equal((await h.db.find<RefundDoc>(COLLECTIONS.REFUNDS, () => true)).length, 0);
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, 0);
});

test("PR-18a.3: return station channel boundary (Douyin 2-stage advance+resale vs MP rejection + MP 7d buyer return)", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_18a_b3", "13900018003");
  const wDy = mkWeaver("usr_18a_w_st_dy", { pool: "live", creditScore: 130, qcTier: "skip" });
  const wMp = mkWeaver("usr_18a_w_st_mp", { pool: "mp", creditScore: 130, qcTier: "skip" });
  let wxCalls = 0;
  const payPort = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) {
      wxCalls++;
      return { wxRefundId: `wx_st_${p.outRefundNo}`, status: "SUCCESS" as const };
    },
  };
  const snap = { ...mkPkg("t_st").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1, craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(400) };
  await putMany(h.db, [
    [COLLECTIONS.USERS, wDy], [COLLECTIONS.USERS, wMp],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_st_dy", { channel: "douyin_online", externalOrderId: "DY_ST_18A_1", status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_st_dy", {
      channel: "douyin_online", status: "shipped", assignedWeaverId: wDy._id,
      orderIds: ["ord_18a_st_dy"], externalOrderIds: ["DY_ST_18A_1"], itemsSnapshot: [snap],
      shippedAt: h.now - HOUR_MS, aftersaleState: "in_transit_intercept",
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_st_dy", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "SF_ST_1" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_ST_18A_1"), orderId: asOrderId("ord_18a_st_dy"), packageId: asPackageId("pkg_18a_st_dy"), createdAt: h.now }],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_st_mp", { channel: "mp_wechat", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_18a_st_mp", { buyerUserId: buyerId, amountFen: asFen(5900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_st_mp", {
      channel: "mp_wechat", status: "shipped", buyerUserId: buyerId, assignedWeaverId: wMp._id,
      orderIds: ["ord_18a_st_mp"], externalOrderIds: [], itemsSnapshot: [snap],
      shippedAt: h.now - HOUR_MS, aftersaleState: "in_transit_intercept",
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_st_mp", { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "KD_ST_1" })],
  ]);

  const stRes = await resolveInTransitReturn(h.db, {
    packageId: "pkg_18a_st_dy", outcome: "return_to_station", adminUserId: "usr_admin",
    advanceRatioBp: 5000, paymentPort: payPort, nowUtcMs: h.now,
  });
  assert.equal(stRes.packageStatus, "returned");
  assert.equal(stRes.refund?.returnStationStatus, "received_at_station");
  assert.equal(stRes.refund?.returnAdvanceFen, asFen(1000));
  assert.equal(stRes.refund?.returnBalanceFen, asFen(1000));
  assert.equal(wxCalls, 0);
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnAdvance("pkg_18a_st_dy")));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wDy._id)))?.payableBalanceFen, asFen(1000));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wDy._id)))?.yarnPoolBalanceFen, asFen(400));
  assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wDy._id, "TZ-SASA-01")), null, "Return station does not add weaver home stock");

  const resale = await completeReturnStationResale(h.db, {
    refundId: stRes.refund!._id, adminUserId: "usr_admin", resaleOrderId: "DY_ST_RESALE_1", resalePriceFen: 5800, nowUtcMs: h.now + DAY_MS,
  });
  assert.equal(resale.paidBalanceFen, asFen(1000));
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyReturnResaleBalance("pkg_18a_st_dy")));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wDy._id)))?.payableBalanceFen, asFen(2000));
  await assert.rejects(
    () => recordDouyinReturnAtStation(h.db, { packageId: "pkg_18a_st_dy", adminUserId: "usr_admin", nowUtcMs: h.now + DAY_MS + 100 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  await assert.rejects(
    () => resolveInTransitReturn(h.db, { packageId: "pkg_18a_st_mp", outcome: "return_to_station", adminUserId: "usr_admin", paymentPort: payPort, nowUtcMs: h.now }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR,
  );
  await assert.rejects(
    () => recordDouyinReturnAtStation(h.db, { packageId: "pkg_18a_st_mp", adminUserId: "usr_admin", nowUtcMs: h.now }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.equal(wxCalls, 0);

  await resolveInTransitReturn(h.db, { packageId: "pkg_18a_st_mp", outcome: "failed_to_signed_return", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 });
  const mp7dReq = await requestMpBuyerRefund(h.db, { orderId: "ord_18a_st_mp", buyerUserId: buyerId, trigger: "buyer_return_7d", reason: "7天无理由", nowUtcMs: h.now + 2000 });
  const mp7dDone = await resolvePendingRefundByAdmin(h.db, { refundId: mp7dReq._id, adminUserId: "usr_admin", approve: true, paymentPort: payPort, nowUtcMs: h.now + 3000 });
  assert.equal(mp7dDone.status, "succeeded");
  assert.equal(mp7dDone.returnStationStatus, "received_at_station");
  assert.equal(wxCalls, 1);
  assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wMp._id, "TZ-SASA-01")), null);
  const mp7dDup = await resolvePendingRefundByAdmin(h.db, { refundId: mp7dReq._id, adminUserId: "wxpay_refund_webhook", approve: true, paymentPort: payPort, confirmedFromWebhook: true, nowUtcMs: h.now + 4000 });
  assert.equal(mp7dDup.status, "succeeded");
  assert.equal(wxCalls, 1);
  assert.equal((await reconcileAllWeaverAccounts(h.db)).ok, true);
});

test("PR-18a.4: dual-channel logistics loss compensation & courier claim recovery + concurrent duplicate webhook convergence", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_18a_b4", "13900018004");
  const wDy = mkWeaver("usr_18a_w_loss_dy", { pool: "live", creditScore: 130, qcTier: "skip" });
  const wMp = mkWeaver("usr_18a_w_loss_mp", { pool: "mp", creditScore: 130, qcTier: "skip" });
  const snap = { ...mkPkg("t_loss").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1, craftFeeFen: asFen(1800), yarnPoolAccrualFen: asFen(350) };

  await putMany(h.db, [
    [COLLECTIONS.USERS, wDy], [COLLECTIONS.USERS, wMp],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_loss_dy", { channel: "douyin_online", externalOrderId: "DY_LOSS_18A", status: "paid", totalPaidFen: asFen(6800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_loss_dy", {
      channel: "douyin_online", status: "shipped", assignedWeaverId: wDy._id,
      orderIds: ["ord_18a_loss_dy"], externalOrderIds: ["DY_LOSS_18A"], itemsSnapshot: [snap], shippedAt: h.now - HOUR_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_loss_dy", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "SF_LOSS_DY" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_loss_mp", { channel: "mp_wechat", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(6800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_18a_loss_mp", { buyerUserId: buyerId, amountFen: asFen(6800), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_loss_mp", {
      channel: "mp_wechat", status: "shipped", buyerUserId: buyerId, assignedWeaverId: wMp._id,
      orderIds: ["ord_18a_loss_mp"], externalOrderIds: [], itemsSnapshot: [snap], shippedAt: h.now - HOUR_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_loss_mp", { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "KD_LOSS_MP" })],
  ]);

  let wxInitCalls = 0;
  const racingPayPort = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) {
      wxInitCalls++;
      await resolvePendingRefundByAdmin(h.db, {
        refundId: p.outRefundNo, adminUserId: "wxpay_refund_webhook", approve: true,
        confirmedFromWebhook: true, wxRefundIdHint: `wx_race_${p.outRefundNo}`, nowUtcMs: h.now + 50,
      });
      return { wxRefundId: `wx_race_${p.outRefundNo}`, status: "SUCCESS" as const };
    },
  };

  const dyLoss = await recordPackageLogisticsLoss(h.db, {
    packageId: "pkg_18a_loss_dy", adminUserId: "usr_admin", paymentPort: racingPayPort, nowUtcMs: h.now,
  });
  assert.equal(dyLoss.status, "succeeded");
  assert.equal(wxInitCalls, 0);
  const dyLossLedger = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyLossComp("pkg_18a_loss_dy"));
  assert.ok(dyLossLedger?.lines.some((l) => l.accountCode === LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR && l.creditFen === asFen(6800)));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wDy._id)))?.payableBalanceFen, asFen(1800));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wDy._id)))?.yarnPoolBalanceFen, asFen(350));

  const dyClaim = await recordCourierClaimRecovery(h.db, { refundId: dyLoss._id, adminUserId: "usr_admin", claimedFen: 5000, claimRefNo: "SF_CLAIM_18A", nowUtcMs: h.now + DAY_MS });
  assert.equal(dyClaim.courierClaimStatus, "claimed");
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyCourierClaim(dyLoss._id)));
  await assert.rejects(
    () => recordCourierClaimRecovery(h.db, { refundId: dyLoss._id, adminUserId: "usr_admin", claimedFen: 5000, claimRefNo: "SF_CLAIM_DUP", nowUtcMs: h.now + DAY_MS + 100 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  await assert.rejects(
    () => recordPackageLogisticsLoss(h.db, { packageId: "pkg_18a_loss_dy", adminUserId: "usr_admin", nowUtcMs: h.now + DAY_MS + 200 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  const mpLoss = await recordPackageLogisticsLoss(h.db, {
    packageId: "pkg_18a_loss_mp", adminUserId: "usr_admin", paymentPort: racingPayPort, nowUtcMs: h.now,
  });
  assert.equal(mpLoss.status, "succeeded");
  assert.equal(wxInitCalls, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_18a_loss_mp")))?.status, "refunded");
  const mpLossLedger = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyLossComp("pkg_18a_loss_mp"));
  assert.ok(mpLossLedger?.lines.some((l) => l.accountCode === LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH && l.creditFen === asFen(6800)));
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wMp._id)))?.payableBalanceFen, asFen(1800), "Concurrent webhook must not double-pay weaver craft");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wMp._id)))?.yarnPoolBalanceFen, asFen(350));
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wMp._id, "TZ-SASA-01"))), null);
  assert.equal((await reconcileAllWeaverAccounts(h.db)).ok, true);
});

test("BP12-D3 (#80): logisticsSync CAS_CONFLICT interpolates effPkgId after redirect and ambiguous map indexes parentExternalOrderId", async () => {
  const h = createHarness();
  const pkgRedirect = mkPkg("pkg_80_eff", { channel: "douyin_online", status: "ready_to_ship", orderIds: ["ord_80_1"], externalOrderIds: ["DY_80_C1"] });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgRedirect],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_80_C1"), orderId: asOrderId("ord_80_1"), packageId: pkgRedirect._id, indexPurpose: "fulfillment", createdAt: h.now }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_80_AMB_C"), orderId: asOrderId("ord_80_a"), packageId: asPackageId("pkg_80_a"), parentExternalOrderId: "DY_80_AMB_P", indexPurpose: "fulfillment", returnStationResale: true, createdAt: h.now }],
  ]);

  const resolved = await resolveDouyinExternalOrderIndices(h.db, ["DY_80_AMB_P"]);
  assert.equal(resolved.ambiguous.has("DY_80_AMB_C"), true);
  assert.equal(resolved.ambiguous.has("DY_80_AMB_P"), true);
  assert.equal(resolved.ambiguous.get("DY_80_AMB_P")?.doc._id, externalOrderIndexId("douyin_online", "DY_80_AMB_C"));

  const capturedErrors: string[] = [];
  const origTx = h.db.transaction.bind(h.db);
  const proxyDb = Object.create(h.db) as InMemoryDb;
  proxyDb.transaction = async (fn) => {
    try {
      return await origTx(async (tx) => {
        const wrappedTx: TxDbAdapter = {
          isTransaction: true,
          get: (col, id) => tx.get(col as never, id as never),
          insert: (col, doc) => tx.insert(col as never, doc as never),
          put: (col, doc) => tx.put(col as never, doc as never),
          remove: (col, id) => tx.remove(col as never, id as never),
          transaction: (nested) => nested(wrappedTx),
          atomicUpdate: async (col, id, guard, mutate) => {
            if (col === COLLECTIONS.ORDER_PACKAGES && String(id) === pkgRedirect._id) {
              return { updated: false, doc: null };
            }
            return tx.atomicUpdate(col as never, id as never, guard as never, mutate as never);
          },
        };
        return fn(wrappedTx);
      });
    } catch (err: unknown) {
      if (err instanceof AppError) capturedErrors.push(err.message);
      throw err;
    }
  };
  const syncRes = await syncDouyinPackageLogistics(
    proxyDb,
    new Map(),
    "pkg_80_stale_hint",
    { externalOrderId: "DY_80_C1", trackingNo: "ZT_80_TRK", pickedUpAtMs: h.now },
    h.now,
    { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 },
    new Map(),
  );
  assert.equal(syncRes.casConflict, true);
  assert.ok(capturedErrors.length > 0);
  assert.ok(capturedErrors.every((m) => m.includes("pkg_80_eff") && !m.includes("pkg_80_stale_hint")));
});


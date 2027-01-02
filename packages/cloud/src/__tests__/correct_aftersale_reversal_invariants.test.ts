import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS,
  asFen, asLedgerEntryId, asOrderId, asPackageId, asPhotoReviewId, asRefundId, asSkuCode, asUserId,
  type ExternalOrderIndexDoc, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc,
  type PhotoReviewDoc, type RefundDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import {
  accruePackageYarnOnShippedTx,
  adminArbitratePhotoReview,
  atomicPatchStateDoc,
  commitDouyinImport,
  completeReturnStationResale,
  confirmDouyinPickupCancelled,
  confirmPackageSigned,
  externalOrderIndexId,
  reconcileStuckRefundingDocs,
  recordDouyinReturnAtStation,
  resolveInTransitReturn,
  resolvePendingRefundByAdmin,
  reversePackageInTx,
  saveRefundingWxIdIfPresent,
  splitPackageForPartialReturnTx,
  submitFinishedWork,
  submitReviewerDecision,
  upsertReviewerAccount,
  weaverResolveEarlyRefundChoice,
  weaverStockId,
} from "../index.ts";
import { confirmPendingAftersaleRefundWorkflow } from "../services/adminConsoleService.ts";
import { partitionPackageForPartialReturn } from "../services/buyerMall/helpers.ts";
import { createHarness, mkDyRow, mkOrder, mkPayment, mkPkg, mkRefundRow, mkShipment, mkStock, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

const T0 = Date.UTC(2026, 6, 10, 4, 0, 0);

test("#68: reversePackageInTx and splitPackageForPartialReturnTx invariants", async (t) => {
  const h = createHarness({ now: T0 });
  const w = mkWeaver("usr_w_68", { weaverNo: "ZJ26681" });
  const snap = { ...mkPkg("t_68").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 2 };
  const oneItem = { ...snap, qty: 1 };

  await t.test("reversePackageInTx clears queueSeq/stallPromptedAt/weaver/stock on cancelled_full and returned", async () => {
    const pkgFull = mkPkg("pkg_68_full", {
      status: "waiting_dispatch", assignedWeaverId: w._id, queueSeq: 3, stallPromptedAt: T0 - HOUR_MS,
      reservedStockDocId: weaverStockId(w._id, "TZ-SASA-01"), isReadyStockReuse: true,
      orderIds: ["ord_68_f1"], externalOrderIds: [],
    });
    const pkgRet = mkPkg("pkg_68_ret", {
      status: "signed", assignedWeaverId: w._id, queueSeq: 2, stallPromptedAt: T0 - HOUR_MS,
      orderIds: ["ord_68_r1"], externalOrderIds: [],
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, pkgFull],
      [COLLECTIONS.ORDER_PACKAGES, pkgRet],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgRet._id, { status: "signed", trackingNo: "KD_68_R1" })],
    ]);

    await assert.rejects(
      () => h.db.transaction((tx) => reversePackageInTx(tx, pkgFull, { toStatus: "cancelled_full", nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => h.db.transaction((tx) => reversePackageInTx(tx, pkgFull, { toStatus: "cancelled_full", releaseStock: false, nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgFull._id))?.status, "waiting_dispatch");
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgFull._id))?.reservedStockDocId, pkgFull.reservedStockDocId);

    const revFull = await h.db.transaction((tx) =>
      reversePackageInTx(tx, pkgFull, { toStatus: "cancelled_full", releaseStock: true, nowUtcMs: T0 }),
    );
    assert.equal(revFull.moved, true);
    assert.equal(revFull.doc?.queueSeq, undefined);
    assert.equal(revFull.doc?.stallPromptedAt, undefined);
    assert.equal(revFull.doc?.assignedWeaverId, undefined);
    assert.equal(revFull.doc?.reservedStockDocId, undefined);
    assert.equal(revFull.doc?.isReadyStockReuse, false);

    const revRet = await h.db.transaction((tx) =>
      reversePackageInTx(tx, pkgRet, { toStatus: "returned", nowUtcMs: T0 }),
    );
    assert.equal(revRet.moved, true);
    assert.equal(revRet.doc?.queueSeq, undefined);
    assert.equal(revRet.doc?.stallPromptedAt, undefined);
  });

  await t.test("splitPackageForPartialReturnTx rejects fabricated externalOrderIds on empty or duplicate source lists", async () => {
    const pkgNoExt = mkPkg("pkg_68_noext", {
      channel: "mp_wechat", status: "waiting_dispatch", orderIds: ["ord_68_e1", "ord_68_e2"], externalOrderIds: [],
      itemsSnapshot: [snap], totalMin: 120,
    });
    const pkgDupExt = mkPkg("pkg_68_dupext", {
      channel: "douyin_online", status: "waiting_dispatch", orderIds: ["ord_68_d1", "ord_68_d2"],
      externalOrderIds: ["DY_68_D1", "DY_68_D1", "DY_68_D2"], itemsSnapshot: [snap], totalMin: 120,
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, pkgNoExt],
      [COLLECTIONS.ORDER_PACKAGES, pkgDupExt],
    ]);
    await assert.rejects(
      () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgNoExt, {
        returnedOrderIds: [asOrderId("ord_68_e1")], survivingOrderIds: [asOrderId("ord_68_e2")],
        returnedExternalIds: ["FABRICATED_EXT"], survivingExternalIds: [],
        returnedItems: [oneItem], survivingItems: [oneItem],
      }, { splitStatus: "cancelled_full", nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgDupExt, {
        returnedOrderIds: [asOrderId("ord_68_d1")], survivingOrderIds: [asOrderId("ord_68_d2")],
        returnedExternalIds: ["DY_68_D1", "DY_FABRICATED"], survivingExternalIds: ["DY_68_D2"],
        returnedItems: [oneItem], survivingItems: [oneItem],
      }, { splitStatus: "cancelled_full", nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
  });

  await t.test("splitPackageForPartialReturnTx rejects illegal survivingStatus and illegal splitStatus transitions", async () => {
    const pkgShipped = mkPkg("pkg_68_shipped", {
      channel: "douyin_online", status: "shipped", orderIds: ["ord_68_s1", "ord_68_s2"],
      externalOrderIds: ["DY_68_S1", "DY_68_S2"], itemsSnapshot: [snap], totalMin: 120,
    });
    const pkgSettledReady = mkPkg("pkg_68_sr", {
      channel: "douyin_online", status: "settled_ready", assignedWeaverId: w._id,
      orderIds: ["ord_68_sr1", "ord_68_sr2"], externalOrderIds: ["DY_68_SR1", "DY_68_SR2"],
      itemsSnapshot: [snap], totalMin: 120,
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, pkgShipped],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgShipped._id, { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "SF_68_S1" })],
      [COLLECTIONS.ORDER_PACKAGES, pkgSettledReady],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgSettledReady._id, { fulfillMode: "douyin_online", status: "signed", trackingNo: "SF_68_SR1" })],
    ]);
    await assert.rejects(
      () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgShipped, {
        returnedOrderIds: [asOrderId("ord_68_s1")], survivingOrderIds: [asOrderId("ord_68_s2")],
        returnedExternalIds: ["DY_68_S1"], survivingExternalIds: ["DY_68_S2"],
        returnedItems: [oneItem], survivingItems: [oneItem],
      }, { splitStatus: "cancelled_made", survivingStatus: "manual_hold", nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
    await assert.rejects(
      () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgSettledReady, {
        returnedOrderIds: [asOrderId("ord_68_sr1")], survivingOrderIds: [asOrderId("ord_68_sr2")],
        returnedExternalIds: ["DY_68_SR1"], survivingExternalIds: ["DY_68_SR2"],
        returnedItems: [oneItem], survivingItems: [oneItem],
      }, { splitStatus: "returned", nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
  });

  await t.test("splitPackageForPartialReturnTx clears assignedWeaverId/reservedStockDocId/isReadyStockReuse on cancelled_full splitPkg", async () => {
    const pkgSplitFull = mkPkg("pkg_68_split_full", {
      channel: "douyin_online", status: "offered", assignedWeaverId: w._id,
      reservedStockDocId: weaverStockId(w._id, "TZ-SASA-01"), isReadyStockReuse: true,
      orderIds: ["ord_68_sf1", "ord_68_sf2"], externalOrderIds: ["DY_68_SF1", "DY_68_SF2"],
      itemsSnapshot: [snap], totalMin: 120,
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, pkgSplitFull],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_68_SF1"), orderId: asOrderId("ord_68_sf1"), packageId: pkgSplitFull._id, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_68_SF2"), orderId: asOrderId("ord_68_sf2"), packageId: pkgSplitFull._id, createdAt: T0 }],
    ]);
    await assert.rejects(
      () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgSplitFull, {
        returnedOrderIds: [asOrderId("ord_68_sf1")], survivingOrderIds: [asOrderId("ord_68_sf2")],
        returnedExternalIds: ["DY_68_SF1"], survivingExternalIds: ["DY_68_SF2"],
        returnedItems: [oneItem], survivingItems: [oneItem],
      }, { splitStatus: "cancelled_full", nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgSplitFull, {
        returnedOrderIds: [asOrderId("ord_68_sf1")], survivingOrderIds: [asOrderId("ord_68_sf2")],
        returnedExternalIds: ["DY_68_SF1"], survivingExternalIds: ["DY_68_SF2"],
        returnedItems: [oneItem], survivingItems: [oneItem],
      }, { splitStatus: "cancelled_full", releaseDetachedStock: false, nowUtcMs: T0 })),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgSplitFull._id))?.version, 1);

    const splitRes = await h.db.transaction((tx) => splitPackageForPartialReturnTx(tx, pkgSplitFull, {
      returnedOrderIds: [asOrderId("ord_68_sf1")], survivingOrderIds: [asOrderId("ord_68_sf2")],
      returnedExternalIds: ["DY_68_SF1"], survivingExternalIds: ["DY_68_SF2"],
      returnedItems: [oneItem], survivingItems: [oneItem],
    }, { splitStatus: "cancelled_full", releaseDetachedStock: true, nowUtcMs: T0 }));
    assert.equal(splitRes.split, true);
    assert.equal(splitRes.splitPkg?.assignedWeaverId, undefined);
    assert.equal(splitRes.splitPkg?.reservedStockDocId, undefined);
    assert.equal(splitRes.splitPkg?.isReadyStockReuse, false);
  });
});

test("#76: completeReturnStationResale pre-dispatch detachment, aftersale normalization, alias/state guards, and stock cleanup", async (t) => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_76", { weaverNo: "ZJ26761", pool: "live", doudianAddrSyncState: "synced" });
  await h.db.put(COLLECTIONS.USERS, w);

  async function seedReturnedStationRefund(tag: string, itemsSnapshot?: OrderPackageDoc["itemsSnapshot"]) {
    const pid = `pkg_76_ret_${tag}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online", poolTarget: "live", orderIds: [`ord_76_r_${tag}`], externalOrderIds: [`DY_76_ORIG_${tag}`],
        assignedWeaverId: w._id, status: "shipped", shippedAt: T0,
        ...(itemsSnapshot ? { itemsSnapshot } : {}),
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "in_transit", trackingNo: `ZT_76_${tag}` })],
    ]);
    await confirmPackageSigned(h.db, { packageId: pid, signedAtMs: T0 + DAY_MS, now: T0 + DAY_MS });
    return recordDouyinReturnAtStation(h.db, { packageId: pid, adminUserId: "usr_admin", nowUtcMs: T0 + 2 * DAY_MS });
  }

  await t.test("multi-order detachment clears per-order freeze belonging to detached child and preserves package-level freeze", async () => {
    const ret1 = await seedReturnedStationRefund("1");
    await commitDouyinImport(h.db, {
      orderRows: [
        mkDyRow("DY_76_M1", { parentExternalOrderId: "DY_76_P" }),
        mkDyRow("DY_76_M2", { parentExternalOrderId: "DY_76_P" }),
      ],
      confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 5 * DAY_MS, nowUtcMs: T0 + 2 * DAY_MS + HOUR_MS,
    });
    await commitDouyinImport(h.db, {
      orderRows: [],
      refundRows: [mkRefundRow("DY_76_M1", { stage: "pending_review", reason: "买家暂退" })],
      dispatchableAtMs: T0 + 5 * DAY_MS, nowUtcMs: T0 + 2 * DAY_MS + 2 * HOUR_MS,
    });
    const m1Idx = (await h.db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_76_M1")))!;
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, m1Idx.packageId))?.aftersaleState, "pending_review");

    await completeReturnStationResale(h.db, {
      refundId: ret1.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_M1", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS,
    });
    const afterDetach = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, m1Idx.packageId))!;
    assert.deepEqual(afterDetach.externalOrderIds, ["DY_76_M2"]);
    assert.equal(afterDetach.aftersaleState, undefined);
    assert.equal(afterDetach.pendingAftersaleOrderIds, undefined);
    assert.equal(afterDetach.aftersaleOrderIds, undefined);
    assert.equal(afterDetach.orderAftersaleMap, undefined);

    const retPkgLevel = await seedReturnedStationRefund("pl");
    const snap2 = { ...mkPkg("t_76_pl").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 2 };
    const plOrd1 = mkOrder("ord_76_pl1", { channel: "douyin_online", externalOrderId: "DY_76_PL1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const plOrd2 = mkOrder("ord_76_pl2", { channel: "douyin_online", externalOrderId: "DY_76_PL2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const plPkg = mkPkg("pkg_76_pl", {
      channel: "douyin_online", status: "confirming", orderIds: [plOrd1._id, plOrd2._id], externalOrderIds: ["DY_76_PL1", "DY_76_PL2"],
      itemsSnapshot: [snap2], totalMin: 120, aftersaleState: "pending_review",
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, plOrd1], [COLLECTIONS.ORDERS, plOrd2], [COLLECTIONS.ORDER_PACKAGES, plPkg],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_PL1"), orderId: plOrd1._id, packageId: plPkg._id, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_PL2"), orderId: plOrd2._id, packageId: plPkg._id, createdAt: T0 }],
    ]);
    await completeReturnStationResale(h.db, {
      refundId: retPkgLevel.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_PL1", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS,
    });
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, plPkg._id))?.aftersaleState, "pending_review");
  });

  await t.test("single-order status/alias mismatch and multi-order alias/qty mismatch fail closed", async () => {
    const ret2 = await seedReturnedStationRefund("2");
    const badOrd = mkOrder("ord_76_bad", { channel: "douyin_online", externalOrderId: "DY_76_BAD", status: "refunded", totalPaidFen: asFen(5800) });
    const badPkg = mkPkg("pkg_76_bad", {
      channel: "douyin_online", status: "confirming", orderIds: [badOrd._id], externalOrderIds: ["DY_76_BAD"],
    });
    const aliasOrd = mkOrder("ord_76_alias", { channel: "douyin_online", externalOrderId: "DY_76_REAL", status: "paid", totalPaidFen: asFen(5800) });
    const aliasPkg = mkPkg("pkg_76_alias", {
      channel: "douyin_online", status: "confirming", orderIds: [aliasOrd._id], externalOrderIds: ["DY_76_REAL"],
    });
    const zeroOrd1 = mkOrder("ord_76_z1", { channel: "douyin_online", externalOrderId: "DY_76_Z1", skuCode: "TZ-SASA-01", qty: 0, status: "paid", totalPaidFen: asFen(5800) });
    const zeroOrd2 = mkOrder("ord_76_z2", { channel: "douyin_online", externalOrderId: "DY_76_Z2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const zeroPkg = mkPkg("pkg_76_zero", {
      channel: "douyin_online", status: "confirming", orderIds: [zeroOrd1._id, zeroOrd2._id], externalOrderIds: ["DY_76_Z1", "DY_76_Z2"],
      itemsSnapshot: [{ ...mkPkg("tz").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 2 }], totalMin: 120,
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, badOrd], [COLLECTIONS.ORDER_PACKAGES, badPkg],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_BAD"), orderId: badOrd._id, packageId: badPkg._id, createdAt: T0 }],
      [COLLECTIONS.ORDERS, aliasOrd], [COLLECTIONS.ORDER_PACKAGES, aliasPkg],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_WRONG_ALIAS"), orderId: aliasOrd._id, packageId: aliasPkg._id, createdAt: T0 }],
      [COLLECTIONS.ORDERS, zeroOrd1], [COLLECTIONS.ORDERS, zeroOrd2], [COLLECTIONS.ORDER_PACKAGES, zeroPkg],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_Z1"), orderId: zeroOrd1._id, packageId: zeroPkg._id, createdAt: T0 }],
    ]);

    await assert.rejects(
      () => completeReturnStationResale(h.db, { refundId: ret2.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_BAD", nowUtcMs: T0 + 3 * DAY_MS }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    );
    await assert.rejects(
      () => completeReturnStationResale(h.db, { refundId: ret2.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_WRONG_ALIAS", nowUtcMs: T0 + 3 * DAY_MS }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => completeReturnStationResale(h.db, { refundId: ret2.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_Z1", nowUtcMs: T0 + 3 * DAY_MS }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, badPkg._id))?.status, "confirming");
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, aliasPkg._id))?.status, "confirming");
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, zeroPkg._id))?.orderIds.length, 2);
  });

  await t.test("multi-SKU detachment releases order-level reservedStockDocId and clears stale package stock pointers", async () => {
    const stkAId = weaverStockId(w._id, "TZ-SASA-01");
    const stkBId = weaverStockId(w._id, "TZ-SASA-02");
    const itemA = { ...mkPkg("ts1").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1, saleType: "ready_stock" as const };
    const itemB = { ...mkPkg("ts2").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-02"), qty: 1, saleType: "ready_stock" as const };
    const itemC = { ...mkPkg("ts3").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1, saleType: "made_to_order" as const };
    const retStk1 = await seedReturnedStationRefund("stk1", [itemB]);
    const retStk2 = await seedReturnedStationRefund("stk2", [itemA]);

    const ordA = mkOrder("ord_76_sa", { channel: "douyin_online", externalOrderId: "DY_76_SA", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800), reservedStockDocId: stkAId });
    const ordB = mkOrder("ord_76_sb", { channel: "douyin_online", externalOrderId: "DY_76_SB", skuCode: "TZ-SASA-02", qty: 1, status: "paid", totalPaidFen: asFen(5800), reservedStockDocId: stkBId });
    const ordC = mkOrder("ord_76_sc", { channel: "douyin_online", externalOrderId: "DY_76_SC", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const pkgStk = mkPkg("pkg_76_stk", {
      channel: "douyin_online", status: "confirming", orderIds: [ordA._id, ordB._id, ordC._id],
      externalOrderIds: ["DY_76_SA", "DY_76_SB", "DY_76_SC"], itemsSnapshot: [itemA, itemB, itemC],
      totalMin: 180, isReadyStockReuse: true, reservedStockDocId: stkAId,
    });
    const stkA = mkStock(w._id, "TZ-SASA-01", {
      availableQty: 0, reservedQty: 1,
      reservations: [{ orderId: ordA._id, packageId: pkgStk._id, qty: 1, expireAt: T0 + 10 * DAY_MS, paid: true }],
      items: [{ sourceType: "premade_quota", createdAt: T0 }],
    });
    const stkB = mkStock(w._id, "TZ-SASA-02", {
      availableQty: 0, reservedQty: 1,
      reservations: [{ orderId: ordB._id, packageId: pkgStk._id, qty: 1, expireAt: T0 + 10 * DAY_MS, paid: true }],
      items: [{ sourceType: "premade_quota", createdAt: T0 }],
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, ordA], [COLLECTIONS.ORDERS, ordB], [COLLECTIONS.ORDERS, ordC],
      [COLLECTIONS.WEAVER_STOCK, stkA], [COLLECTIONS.WEAVER_STOCK, stkB], [COLLECTIONS.ORDER_PACKAGES, pkgStk],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_SA"), orderId: ordA._id, packageId: pkgStk._id, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_SB"), orderId: ordB._id, packageId: pkgStk._id, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_76_SC"), orderId: ordC._id, packageId: pkgStk._id, createdAt: T0 }],
    ]);

    await completeReturnStationResale(h.db, {
      refundId: retStk1.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_SB", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS,
    });
    const stkBAfter = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stkBId);
    assert.equal(stkBAfter?.availableQty, 1);
    assert.equal(stkBAfter?.reservedQty, 0);
    assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordB._id))?.reservedStockDocId, undefined);

    await completeReturnStationResale(h.db, {
      refundId: retStk2.refund._id, adminUserId: "usr_admin", resaleOrderId: "DY_76_SA", resalePriceFen: 5800, nowUtcMs: T0 + 3 * DAY_MS + 1000,
    });
    const pkgAfterBoth = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgStk._id);
    assert.equal(pkgAfterBoth?.reservedStockDocId, undefined);
    assert.equal(pkgAfterBoth?.isReadyStockReuse, false);
  });
});

test("#87: cross-channel guards, strict partition, restockQcPassed recovery, sequential intercept fees, and fresh saveRefundingWxIdIfPresent", async (t) => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0, products: true });
  const w = mkWeaver("usr_w_87", { weaverNo: "ZJ26871", pool: "live", doudianAddrSyncState: "synced" });
  const buyerId = asUserId("usr_buyer_87");
  const snap3 = { ...mkPkg("t_87").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 3 };
  await h.db.put(COLLECTIONS.USERS, w);

  await t.test("resolvePendingRefundByAdmin blocks douyin_online on both approve and reject, and completeReturnStationResale blocks mp_wechat", async () => {
    let wxInitCalls = 0;
    let kuaidiCancelCalls = 0;
    const payPort = {
      async initiateRefund() { wxInitCalls++; return { wxRefundId: "wx_87_1", status: "PROCESSING" as const }; },
      async queryRefund() { return { wxRefundId: "wx_87_1", status: "SUCCESS" as const }; },
    };
    const logPort = { ...h.ports.logistics, async cancelPickup() { kuaidiCancelCalls++; } };

    const dyOrd = mkOrder("ord_87_dy", { channel: "douyin_online", externalOrderId: "DY_87_1", status: "paid", totalPaidFen: asFen(5800) });
    const dyPkg = mkPkg("pkg_87_dy", {
      channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: w._id,
      orderIds: [dyOrd._id], externalOrderIds: ["DY_87_1"], aftersaleState: "pending_review",
      aftersaleOrderIds: [dyOrd._id], pendingAftersaleOrderIds: [dyOrd._id], orderAftersaleMap: { [dyOrd._id]: "pending_review" },
    });
    const dyRef: RefundDoc = {
      _id: asRefundId("ref_87_dy"), orderId: dyOrd._id, packageId: dyPkg._id, channel: "douyin_online",
      trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "keep_as_stock",
      status: "pending_review", reason: "抖店退单误调微信审核", version: 1, createdAt: T0,
    };
    const misChRef: RefundDoc = { ...dyRef, _id: asRefundId("ref_87_misch"), channel: "mp_wechat" };
    const mpRetPkg = mkPkg("pkg_87_mp_ret", {
      channel: "mp_wechat", status: "returned", buyerUserId: buyerId, assignedWeaverId: w._id,
      orderIds: ["ord_87_mp_ret"], externalOrderIds: [],
    });
    const mpRetRef: RefundDoc = {
      _id: asRefundId("ref_87_mp_ret"), orderId: asOrderId("ord_87_mp_ret"), packageId: mpRetPkg._id, channel: "mp_wechat",
      trigger: "buyer_return_7d", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "forfeit_craft_only",
      status: "succeeded", returnStationStatus: "received_at_station", reason: "小程序7天退货", version: 1, createdAt: T0, completedAt: T0,
    };
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, dyOrd], [COLLECTIONS.ORDER_PACKAGES, dyPkg],
      [COLLECTIONS.SHIPMENTS, mkShipment(dyPkg._id, { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", kuaidi100TaskId: "task_87_dy" })],
      [COLLECTIONS.REFUNDS, dyRef], [COLLECTIONS.REFUNDS, misChRef],
      [COLLECTIONS.ORDER_PACKAGES, mpRetPkg], [COLLECTIONS.REFUNDS, mpRetRef],
    ]);

    await assert.rejects(
      () => resolvePendingRefundByAdmin(h.db, { refundId: dyRef._id, adminUserId: "usr_admin", approve: true, paymentPort: payPort, logisticsPort: logPort, nowUtcMs: T0 + 1000 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    await assert.rejects(
      () => resolvePendingRefundByAdmin(h.db, { refundId: misChRef._id, adminUserId: "usr_admin", approve: false, nowUtcMs: T0 + 1000 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dyPkg._id))?.aftersaleState, "pending_review");
    assert.equal(wxInitCalls, 0);
    assert.equal(kuaidiCancelCalls, 0);

    await assert.rejects(
      () => completeReturnStationResale(h.db, { refundId: mpRetRef._id, adminUserId: "usr_admin", resaleOrderId: "DY_87_FORBID", nowUtcMs: T0 + 1000 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    assert.equal(await h.db.get(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "DY_87_FORBID")), null);
  });

  await t.test("partitionPackageForPartialReturn and recordDouyinReturnAtStation fail closed on missing order, missing extId, SKU shortage, and duplicate keys", async () => {
    const o1 = mkOrder("ord_87_p1", { channel: "douyin_online", externalOrderId: "DY_87_P1", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(3000) });
    const o2 = mkOrder("ord_87_p2", { channel: "douyin_online", externalOrderId: "DY_87_P2", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(4000) });
    const o3 = mkOrder("ord_87_p3", { channel: "douyin_online", externalOrderId: "DY_87_P3", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(5000) });
    const pkg3 = mkPkg("pkg_87_p3", {
      channel: "douyin_online", orderIds: [o1._id, o2._id, o3._id], externalOrderIds: ["DY_87_P1", "DY_87_P2", "DY_87_P3"],
      itemsSnapshot: [snap3], totalMin: 180,
    });
    assert.equal(partitionPackageForPartialReturn(pkg3, [o1._id, o2._id], new Map([[o1._id, o1], [o3._id, o3]])).isSplit, false);

    const o2NoExt = mkOrder("ord_87_p2", { channel: "douyin_online", externalOrderId: undefined, skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(4000) });
    assert.equal(partitionPackageForPartialReturn(pkg3, [o1._id, o2._id], new Map([[o1._id, o1], [o2._id, o2NoExt], [o3._id, o3]])).isSplit, false);

    const skuMismatchOrd = mkOrder("ord_87_p1", { channel: "douyin_online", externalOrderId: "DY_87_P1", skuCode: "TZ-OTHER-99", qty: 1, totalPaidFen: asFen(3000) });
    assert.equal(partitionPackageForPartialReturn(pkg3, [o1._id, o2._id], new Map([[o1._id, skuMismatchOrd], [o2._id, o2], [o3._id, o3]])).isSplit, false);

    const dupOrderPkg = mkPkg("pkg_87_dup", {
      channel: "douyin_online", orderIds: [o1._id, o1._id, o2._id], externalOrderIds: ["DY_87_P1", "DY_87_P2"],
      itemsSnapshot: [snap3], totalMin: 180,
    });
    const dupRes = partitionPackageForPartialReturn(dupOrderPkg, [o1._id], new Map([[o1._id, o1], [o2._id, o2]]));
    assert.equal(dupRes.isSplit, false);
    assert.equal(dupRes.returnedPaidTotalFen, asFen(7000));

    const dupExtPkg = mkPkg("pkg_87_dupext", {
      channel: "douyin_online", orderIds: [o1._id, o2._id], externalOrderIds: ["DY_87_P1", "DY_87_P1", "DY_87_P2"],
      itemsSnapshot: [{ ...snap3, qty: 2 }], totalMin: 120,
    });
    assert.equal(partitionPackageForPartialReturn(dupExtPkg, [o1._id], new Map([[o1._id, o1], [o2._id, o2]])).isSplit, false);

    const b1 = mkOrder("ord_87_b1", { channel: "douyin_online", externalOrderId: "DY_87_B1", skuCode: "TZ-MISMATCH", qty: 1, status: "fulfilled", totalPaidFen: asFen(3000) });
    const b2 = mkOrder("ord_87_b2", { channel: "douyin_online", externalOrderId: "DY_87_B2", skuCode: "TZ-SASA-01", qty: 1, status: "fulfilled", totalPaidFen: asFen(4000) });
    const pkgB = mkPkg("pkg_87_b", {
      channel: "douyin_online", status: "signed", assignedWeaverId: w._id,
      orderIds: [b1._id, b2._id], externalOrderIds: ["DY_87_B1", "DY_87_B2"],
      itemsSnapshot: [{ ...snap3, qty: 2 }], totalMin: 120,
      aftersaleState: "signed_return_pending", aftersaleOrderIds: ["DY_87_B1"], confirmedRefundOrderIds: ["DY_87_B1"],
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, b1], [COLLECTIONS.ORDERS, b2], [COLLECTIONS.ORDER_PACKAGES, pkgB],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgB._id, { fulfillMode: "douyin_online", status: "signed", trackingNo: "ZT_87_B" })],
    ]);
    await assert.rejects(
      () => recordDouyinReturnAtStation(h.db, { packageId: pkgB._id, adminUserId: "usr_admin", nowUtcMs: T0 + DAY_MS }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgB._id))?.status, "signed");
  });

  await t.test("restockQcPassed preserves skip-QC awaiting_seal restock across PROCESSING->webhook, blocks un-QC making with cancelled shipment, and honors concurrent bagQrCode on sync approval", async () => {
    const payProc = {
      async initiateRefund() { return { wxRefundId: "wx_87_proc", status: "PROCESSING" as const }; },
      async queryRefund() { return { wxRefundId: "wx_87_proc", status: "SUCCESS" as const }; },
    };

    const mpSkipOrd = mkOrder("ord_87_skip", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const mpSkipPkg = mkPkg("pkg_87_skip", {
      channel: "mp_wechat", status: "awaiting_seal", reviewMode: "skip", buyerUserId: buyerId, assignedWeaverId: w._id,
      orderIds: [mpSkipOrd._id], externalOrderIds: [], itemsSnapshot: [{ ...snap3, qty: 1 }],
    });
    const mpSkipRef: RefundDoc = {
      _id: asRefundId("ref_87_skip"), orderId: mpSkipOrd._id, packageId: mpSkipPkg._id, channel: "mp_wechat",
      trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "keep_as_stock",
      status: "pending_review", reason: "免审待封袋取消", version: 1, createdAt: T0,
    };
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, mpSkipOrd], [COLLECTIONS.PAYMENTS, mkPayment(mpSkipOrd._id, { buyerUserId: buyerId, amountFen: asFen(5800), status: "paid" })],
      [COLLECTIONS.ORDER_PACKAGES, mpSkipPkg], [COLLECTIONS.REFUNDS, mpSkipRef],
    ]);
    const procRef = await resolvePendingRefundByAdmin(h.db, { refundId: mpSkipRef._id, adminUserId: "usr_admin", approve: true, paymentPort: payProc, nowUtcMs: T0 + 2000 });
    assert.equal(procRef.status, "refunding");
    assert.equal(procRef.restockQcPassed, true);
    const doneRef = await resolvePendingRefundByAdmin(h.db, { refundId: mpSkipRef._id, adminUserId: "system_wxpay_webhook", approve: true, confirmedFromWebhook: true, wxRefundIdHint: "wx_87_proc", nowUtcMs: T0 + 3000 });
    assert.equal(doneRef.status, "succeeded");
    assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);

    const wUnqc = mkWeaver("usr_w_87_unqc", { weaverNo: "ZJ26872", pool: "live" });
    const unqcOrd = mkOrder("ord_87_unqc", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const unqcPkg = mkPkg("pkg_87_unqc", {
      channel: "mp_wechat", status: "making", buyerUserId: buyerId, assignedWeaverId: wUnqc._id,
      orderIds: [unqcOrd._id], externalOrderIds: [], itemsSnapshot: [{ ...snap3, qty: 1 }],
    });
    const unqcRef: RefundDoc = {
      _id: asRefundId("ref_87_unqc"), orderId: unqcOrd._id, packageId: unqcPkg._id, channel: "mp_wechat",
      trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "keep_as_stock",
      status: "pending_review", reason: "返工中退单", version: 1, createdAt: T0,
    };
    await putMany(h.db, [
      [COLLECTIONS.USERS, wUnqc], [COLLECTIONS.ORDERS, unqcOrd],
      [COLLECTIONS.PAYMENTS, mkPayment(unqcOrd._id, { buyerUserId: buyerId, amountFen: asFen(5800), status: "paid" })],
      [COLLECTIONS.ORDER_PACKAGES, unqcPkg],
      [COLLECTIONS.SHIPMENTS, mkShipment(unqcPkg._id, { fulfillMode: "kuaidi100_pickup", status: "cancelled" })],
      [COLLECTIONS.REFUNDS, unqcRef],
    ]);
    const unqcProc = await resolvePendingRefundByAdmin(h.db, { refundId: unqcRef._id, adminUserId: "usr_admin", approve: true, paymentPort: payProc, nowUtcMs: T0 + 2000 });
    assert.equal(unqcProc.restockQcPassed, false);
    await resolvePendingRefundByAdmin(h.db, { refundId: unqcRef._id, adminUserId: "system_wxpay_webhook", approve: true, confirmedFromWebhook: true, wxRefundIdHint: "wx_87_proc", nowUtcMs: T0 + 3000 });
    assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wUnqc._id, "TZ-SASA-01")), null);

    const wRace = mkWeaver("usr_w_87_race", { weaverNo: "ZJ26873", pool: "live" });
    const raceOrd = mkOrder("ord_87_rbag", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const racePkg = mkPkg("pkg_87_rbag", {
      channel: "mp_wechat", status: "manual_hold", buyerUserId: buyerId, assignedWeaverId: wRace._id,
      orderIds: [raceOrd._id], externalOrderIds: [], itemsSnapshot: [{ ...snap3, qty: 1 }],
    });
    const raceRef: RefundDoc = {
      _id: asRefundId("ref_87_rbag"), orderId: raceOrd._id, packageId: racePkg._id, channel: "mp_wechat",
      trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "keep_as_stock",
      status: "pending_review", reason: "人工挂起并发贴码", version: 1, createdAt: T0,
    };
    await putMany(h.db, [
      [COLLECTIONS.USERS, wRace], [COLLECTIONS.ORDERS, raceOrd],
      [COLLECTIONS.PAYMENTS, mkPayment(raceOrd._id, { buyerUserId: buyerId, amountFen: asFen(5800), status: "paid" })],
      [COLLECTIONS.ORDER_PACKAGES, racePkg], [COLLECTIONS.REFUNDS, raceRef],
    ]);
    let injected = false;
    const racedDb = new Proxy(h.db, {
      get(target, prop, recv) {
        if (prop === "transaction") {
          return async <T>(fn: Parameters<typeof target.transaction<T>>[0]) => {
            if (!injected) {
              injected = true;
              await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, { ...racePkg, bagQrCode: "BG_87_RACE", version: racePkg.version + 1 }]]);
            }
            return target.transaction(fn);
          };
        }
        const v = Reflect.get(target, prop, recv);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const raceDone = await resolvePendingRefundByAdmin(racedDb, {
      refundId: raceRef._id, adminUserId: "usr_admin", approve: true,
      paymentPort: { async initiateRefund() { return { wxRefundId: "wx_87_rb", status: "SUCCESS" as const }; } },
      nowUtcMs: T0 + 4000,
    });
    assert.equal(raceDone.status, "succeeded");
    assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wRace._id, "TZ-SASA-01")))?.availableQty, 1);
  });

  await t.test("sequential partial in-transit intercepts post distinct intercept_fee ledger entries", async () => {
    const pkgSeq = mkPkg("pkg_87_seq", {
      channel: "douyin_online", status: "shipped", assignedWeaverId: w._id,
      orderIds: ["ord_87_s1", "ord_87_s2", "ord_87_s3"], externalOrderIds: ["DY_87_S1", "DY_87_S2", "DY_87_S3"],
      itemsSnapshot: [{ ...snap3, qty: 3, craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(300) }], totalMin: 180,
      shippedAt: T0 - HOUR_MS, aftersaleState: "in_transit_intercept", aftersaleOrderIds: ["DY_87_S1"], confirmedRefundOrderIds: ["DY_87_S1"],
    });
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, mkOrder("ord_87_s1", { channel: "douyin_online", externalOrderId: "DY_87_S1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) })],
      [COLLECTIONS.ORDERS, mkOrder("ord_87_s2", { channel: "douyin_online", externalOrderId: "DY_87_S2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) })],
      [COLLECTIONS.ORDERS, mkOrder("ord_87_s3", { channel: "douyin_online", externalOrderId: "DY_87_S3", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) })],
      [COLLECTIONS.ORDER_PACKAGES, pkgSeq],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgSeq._id, { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "SF_87_SEQ" })],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_87_S1"), orderId: asOrderId("ord_87_s1"), packageId: pkgSeq._id, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_87_S2"), orderId: asOrderId("ord_87_s2"), packageId: pkgSeq._id, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_87_S3"), orderId: asOrderId("ord_87_s3"), packageId: pkgSeq._id, createdAt: T0 }],
    ]);
    await h.db.transaction((tx) => accruePackageYarnOnShippedTx(tx, pkgSeq, T0 - HOUR_MS));
    const seq1 = await resolveInTransitReturn(h.db, {
      packageId: pkgSeq._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", interceptFeeFen: 500, nowUtcMs: T0 + 4000,
    });
    const survAfter1 = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgSeq._id))!;
    await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, {
      ...survAfter1, aftersaleState: "in_transit_intercept", aftersaleOrderIds: ["DY_87_S2"], confirmedRefundOrderIds: ["DY_87_S2"], version: survAfter1.version + 1,
    }]]);
    const seq2 = await resolveInTransitReturn(h.db, {
      packageId: pkgSeq._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", interceptFeeFen: 700, nowUtcMs: T0 + 5000,
    });
    const fee1 = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`intercept_fee:${seq1.refund!.packageId}`));
    const fee2 = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId(`intercept_fee:${seq2.refund!.packageId}`));
    assert.ok(fee1);
    assert.ok(fee2);
    assert.notEqual(fee1!._id, fee2!._id);
    assert.equal(fee1!.lines[0]!.debitFen + fee2!.lines[0]!.debitFen, asFen(1200));
  });

  await t.test("saveRefundingWxIdIfPresent returns live succeeded doc across new, identical, and undefined wxRefundId", async () => {
    const ordRace = mkOrder("ord_87_rec", { channel: "mp_wechat", buyerUserId: buyerId, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const pkgRace = mkPkg("pkg_87_rec", {
      channel: "mp_wechat", status: "cancelled_full", buyerUserId: buyerId,
      orderIds: [ordRace._id], externalOrderIds: [], itemsSnapshot: [{ ...snap3, qty: 1 }],
    });
    const refRace: RefundDoc = {
      _id: asRefundId("ref_87_rec"), orderId: ordRace._id, packageId: pkgRace._id, channel: "mp_wechat",
      trigger: "buyer_pre_dispatch", autoApproved: true, amountFen: asFen(5800), weaverCraftPolicy: "none",
      status: "refunding", wxRefundId: "wx_87_same", reason: "并发巡检", version: 2, createdAt: T0 - HOUR_MS,
    };
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, ordRace], [COLLECTIONS.PAYMENTS, mkPayment(ordRace._id, { buyerUserId: buyerId, amountFen: asFen(5800), status: "paid" })],
      [COLLECTIONS.ORDER_PACKAGES, pkgRace], [COLLECTIONS.REFUNDS, refRace],
    ]);

    const recOut = await reconcileStuckRefundingDocs(h.db, {
      async initiateRefund() { return { wxRefundId: "wx_87_same", status: "PROCESSING" as const }; },
      async queryRefund() {
        await resolvePendingRefundByAdmin(h.db, {
          refundId: refRace._id, adminUserId: "system_wxpay_webhook", approve: true,
          confirmedFromWebhook: true, wxRefundIdHint: "wx_87_same", nowUtcMs: T0 + 100,
        });
        return { wxRefundId: "wx_87_same", status: "PROCESSING" as const };
      },
    }, T0 + 200);
    assert.equal(recOut.completed, 1);
    assert.equal(recOut.stillProcessing, 0);

    const staleInput: RefundDoc = { ...refRace, status: "refunding", version: 1, completedAt: undefined };
    assert.equal((await saveRefundingWxIdIfPresent(h.db, staleInput, "wx_87_new")).status, "succeeded");
    assert.equal((await saveRefundingWxIdIfPresent(h.db, staleInput, "wx_87_same")).status, "succeeded");
    assert.equal((await saveRefundingWxIdIfPresent(h.db, staleInput, undefined)).status, "succeeded");
  });
});

test("BP14-D4: confirmPendingAftersaleRefundWorkflow clears full CLEAR_AFTERSALE_PATCH and confirmDouyinPickupCancelled derives stage from orderAftersaleMap", async () => {
  const h = createHarness({ now: T0 });
  const w = mkWeaver("usr_w_d4", { weaverNo: "ZJ26401", pool: "live" });
  const snap = { ...mkPkg("t_d4").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 1 };
  const survId = asPackageId("pkg_d4_surv");
  const ord1 = mkOrder("ord_d4_s1", { channel: "douyin_online", externalOrderId: "100001_1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
  const ord2 = mkOrder("ord_d4_s2", { channel: "douyin_online", externalOrderId: "100001_2", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDERS, ord1],
    [COLLECTIONS.ORDERS, ord2],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(survId, {
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: [ord1._id, ord2._id],
      externalOrderIds: ["100001_1", "100001_2"],
      itemsSnapshot: [snap, snap],
      status: "manual_hold",
      aftersaleState: "pending_review",
      orderAftersaleMap: { "100001_1": "pending_review", "100001_2": "confirmed" },
      aftersaleOrderIds: ["100001_1", "100001_2"],
      pendingAftersaleOrderIds: ["100001_1"],
      confirmedRefundOrderIds: ["100001_2"],
      aftersaleRequestedAt: 123456,
      aftersaleReturnTrackingNo: "YT_RET_REAL_1",
      aftersaleNote: "多SKU合成子单 真实退单 999999",
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "100001_1"), orderId: ord1._id, packageId: survId, parentExternalOrderId: "100001", createdAt: T0 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "100001_2"), orderId: ord2._id, packageId: survId, parentExternalOrderId: "100001", createdAt: T0 }],
  ]);

  await confirmPendingAftersaleRefundWorkflow(h.db, {
    packageId: survId,
    confirmedExternalOrderIds: ["100001_1"],
    resolvedRealRefundIds: ["999999"],
    now: T0 + 999,
    commitRefunds: async () => {
      await atomicPatchStateDoc(h.db, COLLECTIONS.ORDER_PACKAGES, survId, () => true, (c) => ({
        externalOrderIds: ["100001_2"],
        orderIds: [ord2._id],
        orderAftersaleMap: { "100001_2": "confirmed" as const },
        pendingAftersaleOrderIds: undefined,
        confirmedRefundOrderIds: ["100001_2"],
        version: c.version + 1,
      }));
      return { ok: true };
    },
  });

  const survAfter = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, survId))!;
  assert.equal(survAfter.status, "waiting_dispatch");
  assert.equal(survAfter.aftersaleState, undefined);
  assert.equal(survAfter.aftersaleOrderIds, undefined);
  assert.equal(survAfter.pendingAftersaleOrderIds, undefined);
  assert.equal(survAfter.confirmedRefundOrderIds, undefined);
  assert.equal(survAfter.orderAftersaleMap, undefined);
  assert.equal(survAfter.aftersaleRequestedAt, undefined);
  assert.equal(survAfter.aftersaleReturnTrackingNo, undefined);
  assert.equal(survAfter.aftersaleNote, undefined);

  const pendPkgId = asPackageId("pkg_d4_pend_map");
  const pendOrd = mkOrder("ord_d4_p1", { channel: "douyin_online", externalOrderId: "DY_D4_P1", skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, pendOrd],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(pendPkgId, {
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: [pendOrd._id],
      externalOrderIds: ["DY_D4_P1"],
      itemsSnapshot: [snap],
      assignedWeaverId: w._id,
      status: "ready_to_ship",
      aftersaleState: "cancel_pickup_pending",
      orderAftersaleMap: { DY_D4_P1: "pending_review" },
      aftersaleOrderIds: ["DY_D4_P1"],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment(pendPkgId, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YT_D4_P1" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_D4_P1"), orderId: pendOrd._id, packageId: pendPkgId, createdAt: T0 }],
  ]);

  const pendRes = await confirmDouyinPickupCancelled(h.db, {
    packageId: pendPkgId,
    outcome: "cancelled",
    adminUserId: "usr_admin",
    nowUtcMs: T0 + 2000,
  });
  assert.equal(pendRes.package.status, "manual_hold");
  assert.equal(pendRes.package.aftersaleState, "pending_review");

  // Interrogated regression: extra aftersaleOrderIds must never be backfilled as confirmed
  const bfCases: Array<{
    tag: string;
    orderAftersaleMap?: Record<string, "pending_review" | "confirmed">;
    pendingAftersaleOrderIds?: string[];
    confirmedRefundOrderIds?: string[];
    expectPkgStatus: OrderPackageDoc["status"];
    expectOrd1Status: OrderDoc["status"];
    expectOrd2Status: OrderDoc["status"];
  }> = [
    {
      tag: "bf1",
      orderAftersaleMap: { DY_BF1_1: "pending_review" },
      pendingAftersaleOrderIds: ["DY_BF1_1"],
      expectPkgStatus: "manual_hold",
      expectOrd1Status: "paid",
      expectOrd2Status: "paid",
    },
    {
      tag: "bf2",
      pendingAftersaleOrderIds: ["DY_BF2_1"],
      expectPkgStatus: "manual_hold",
      expectOrd1Status: "paid",
      expectOrd2Status: "paid",
    },
    {
      tag: "bf3",
      orderAftersaleMap: { DY_BF3_1: "confirmed" },
      confirmedRefundOrderIds: ["DY_BF3_1"],
      expectPkgStatus: "manual_hold",
      expectOrd1Status: "refunded",
      expectOrd2Status: "paid",
    },
  ];
  for (const tc of bfCases) {
    const ext1 = `DY_${tc.tag.toUpperCase()}_1`, ext2 = `DY_${tc.tag.toUpperCase()}_2`;
    const o1 = mkOrder(`ord_${tc.tag}_1`, { channel: "douyin_online", externalOrderId: ext1, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const o2 = mkOrder(`ord_${tc.tag}_2`, { channel: "douyin_online", externalOrderId: ext2, skuCode: "TZ-SASA-01", qty: 1, status: "paid", totalPaidFen: asFen(5800) });
    const pid = asPackageId(`pkg_${tc.tag}`);
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, o1],
      [COLLECTIONS.ORDERS, o2],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "douyin_online",
        poolTarget: "live",
        orderIds: [o1._id, o2._id],
        externalOrderIds: [ext1, ext2],
        itemsSnapshot: [snap, snap],
        assignedWeaverId: w._id,
        status: "ready_to_ship",
        aftersaleState: "cancel_pickup_pending",
        aftersaleOrderIds: [ext1, ext2],
        ...(tc.orderAftersaleMap ? { orderAftersaleMap: tc.orderAftersaleMap } : {}),
        ...(tc.pendingAftersaleOrderIds ? { pendingAftersaleOrderIds: tc.pendingAftersaleOrderIds } : {}),
        ...(tc.confirmedRefundOrderIds ? { confirmedRefundOrderIds: tc.confirmedRefundOrderIds } : {}),
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: `YT_${tc.tag}` })],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", ext1), orderId: o1._id, packageId: pid, createdAt: T0 }],
      [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", ext2), orderId: o2._id, packageId: pid, createdAt: T0 }],
    ]);
    const res = await confirmDouyinPickupCancelled(h.db, { packageId: pid, outcome: "cancelled", adminUserId: "usr_admin", nowUtcMs: T0 + 3000 });
    assert.equal(res.package.status, tc.expectPkgStatus, tc.tag);
    assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, o1._id))?.status, tc.expectOrd1Status, `${tc.tag} ord1`);
    assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, o2._id))?.status, tc.expectOrd2Status, `${tc.tag} ord2`);
  }
});

test("BP16-05 (#376): kept-stock QC enforces single-flight pendingStockQcReviewId across serial/concurrent resubmits, legacy open reviews, reject-retake, and single restock", async (t) => {
  const isSingleFlightConflict = (err: unknown): boolean =>
    err instanceof AppError && (err.code === ERROR_CODES.CAS_CONFLICT || err.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY);

  await t.test("serial resubmit during needs_admin duplicate check is rejected, reject clears lock for legal retake, approve clears both & restocks once", async () => {
    const h = createHarness({ now: T0 });
    await seedCatalog(h.db, { now: T0 });
    const w = mkWeaver("usr_w_376_s", { pool: "live", weaverNo: "ZJ26376", doudianAddrSyncState: "synced", qcTier: "required" });
    const wOther = mkWeaver("usr_w_376_o", { pool: "live", weaverNo: "ZJ26377", doudianAddrSyncState: "synced", qcTier: "required" });
    const reviewer = await upsertReviewerAccount(h.db, { username: "rev_376_s", displayName: "盲审376S", password: "Password123!", nowUtcMs: T0 });
    const pkgOther = mkPkg("pkg_376_other", { assignedWeaverId: wOther._id, status: "making", queueSeq: 1, reviewMode: "required" });
    const pkgKept = mkPkg("pkg_376_serial", {
      assignedWeaverId: w._id, status: "making", queueSeq: 1, reviewMode: "required",
      earlyRefundPendingAt: T0 - HOUR_MS, aftersaleState: "pending_review",
    });
    await putMany(h.db, [
      [COLLECTIONS.USERS, w],
      [COLLECTIONS.USERS, wOther],
      [COLLECTIONS.ORDER_PACKAGES, pkgOther],
      [COLLECTIONS.ORDER_PACKAGES, pkgKept],
    ]);

    await submitFinishedWork(h.db, {
      packageId: pkgOther._id, weaverId: wOther._id,
      photoSlots: { frontOnScaleCard: "cloud://376/other-f.jpg", sidePlumpness: "cloud://376/other-s.jpg" },
      imageHashes: ["hash_376_dup_front", "hash_376_other_side"],
      nowUtcMs: T0,
    });
    const choice = await weaverResolveEarlyRefundChoice(h.db, { packageId: pkgKept._id, weaverId: w._id, choice: "keep_as_stock", nowUtcMs: T0 + 100 });
    assert.equal(choice.status, "cancelled_made");
    assert.equal(choice.pendingQcForStock, true);

    const first = await submitFinishedWork(h.db, {
      packageId: pkgKept._id, weaverId: w._id,
      photoSlots: { frontOnScaleCard: "cloud://376/dup-f.jpg", sidePlumpness: "cloud://376/dup-s.jpg" },
      imageHashes: ["hash_376_dup_front", "hash_376_s1_side"],
      nowUtcMs: T0 + 200,
    });
    assert.equal(first.duplicateFlagged, true);
    assert.ok(first.reviewId);
    const rev1 = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(first.reviewId));
    assert.equal(rev1?.status, "needs_admin");
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKept._id))?.pendingStockQcReviewId, first.reviewId);

    // Resubmitting fresh photos while needs_admin is open MUST fail closed
    await assert.rejects(
      () => submitFinishedWork(h.db, {
        packageId: pkgKept._id, weaverId: w._id,
        photoSlots: { frontOnScaleCard: "cloud://376/fresh-f.jpg", sidePlumpness: "cloud://376/fresh-s.jpg" },
        imageHashes: ["hash_376_fresh_f", "hash_376_fresh_s"],
        nowUtcMs: T0 + 300,
      }),
      isSingleFlightConflict,
    );
    const reviewsBeforeArb = await h.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkgKept._id, scene: "shipment_qc" });
    assert.equal(reviewsBeforeArb.length, 1);
    assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")), null);

    // Admin rejects rev1 -> preserves pendingStockQcAt, clears pendingStockQcReviewId, allows legal retake
    await adminArbitratePhotoReview(h.db, {
      reviewId: first.reviewId, adminUserId: "usr_admin", approve: false,
      rejectReason: "疑似复图，请重拍正侧双图", nowUtcMs: T0 + 400,
    });
    const pkgAfterRej = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKept._id))!;
    assert.equal(pkgAfterRej.status, "cancelled_made");
    assert.equal(pkgAfterRej.pendingStockQcAt, T0 + 100);
    assert.equal(pkgAfterRej.pendingStockQcReviewId, undefined);

    const second = await submitFinishedWork(h.db, {
      packageId: pkgKept._id, weaverId: w._id,
      photoSlots: { frontOnScaleCard: "cloud://376/retake-f.jpg", sidePlumpness: "cloud://376/retake-s.jpg" },
      imageHashes: ["hash_376_retake_f", "hash_376_retake_s"],
      nowUtcMs: T0 + 500,
    });
    assert.ok(second.reviewId && second.reviewId !== first.reviewId);
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKept._id))?.pendingStockQcReviewId, second.reviewId);

    // Approve second -> restocks ONCE and clears both pendingStockQcAt & pendingStockQcReviewId
    await submitReviewerDecision(h.db, {
      reviewId: second.reviewId, reviewerId: reviewer._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 600,
    });
    const pkgFinal = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgKept._id))!;
    assert.equal(pkgFinal.status, "cancelled_made");
    assert.equal(pkgFinal.pendingStockQcAt, undefined);
    assert.equal(pkgFinal.pendingStockQcReviewId, undefined);
    assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  });

  await t.test("concurrent Promise.all double-submit creates exactly 1 active review, 1 restock, and survives reject->retake", async () => {
    const h = createHarness({ now: T0 });
    await seedCatalog(h.db, { now: T0 });
    const w = mkWeaver("usr_w_376_c", { pool: "live", weaverNo: "ZJ26378", doudianAddrSyncState: "synced", qcTier: "required" });
    const reviewer = await upsertReviewerAccount(h.db, { username: "rev_376_c", displayName: "盲审376C", password: "Password123!", nowUtcMs: T0 });
    const pkgConc = mkPkg("pkg_376_conc", {
      assignedWeaverId: w._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "required",
    });
    await putMany(h.db, [
      [COLLECTIONS.USERS, w],
      [COLLECTIONS.ORDER_PACKAGES, pkgConc],
    ]);

    const settled = await Promise.allSettled([
      submitFinishedWork(h.db, {
        packageId: pkgConc._id, weaverId: w._id,
        photoSlots: { frontOnScaleCard: "cloud://376/c1-f.jpg", sidePlumpness: "cloud://376/c1-s.jpg" },
        imageHashes: ["hash_376_c1_f", "hash_376_c1_s"],
        nowUtcMs: T0 + 100,
      }),
      submitFinishedWork(h.db, {
        packageId: pkgConc._id, weaverId: w._id,
        photoSlots: { frontOnScaleCard: "cloud://376/c2-f.jpg", sidePlumpness: "cloud://376/c2-s.jpg" },
        imageHashes: ["hash_376_c2_f", "hash_376_c2_s"],
        nowUtcMs: T0 + 100,
      }),
    ]);
    const ok = settled.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof submitFinishedWork>>> => r.status === "fulfilled");
    const err = settled.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(ok.length, 1, "exactly one concurrent kept-stock submit must succeed");
    assert.equal(err.length, 1, "the losing concurrent kept-stock submit must fail");
    assert.ok(isSingleFlightConflict(err[0]!.reason), `expected CAS_CONFLICT or DUPLICATE_IDEMPOTENCY_KEY, got ${String(err[0]!.reason)}`);

    const reviewsAfterRace = await h.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkgConc._id, scene: "shipment_qc" });
    assert.equal(reviewsAfterRace.length, 1);
    const winningReviewId = ok[0]!.value.reviewId!;
    assert.equal(reviewsAfterRace[0]!._id, winningReviewId);
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgConc._id))?.pendingStockQcReviewId, winningReviewId);

    // Reject winner via blind QC reviewer -> clears pendingStockQcReviewId, keeps pendingStockQcAt
    await submitReviewerDecision(h.db, {
      reviewId: winningReviewId, reviewerId: reviewer._id, verdict: "reject", partTags: ["五官歪斜"], dwellMs: 2500, nowUtcMs: T0 + 200,
    });
    const pkgAfterRej = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgConc._id))!;
    assert.equal(pkgAfterRej.pendingStockQcAt, T0);
    assert.equal(pkgAfterRej.pendingStockQcReviewId, undefined);
    assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")), null);

    // Legal retake after reject succeeds and approves with exactly 1 restock
    const retake = await submitFinishedWork(h.db, {
      packageId: pkgConc._id, weaverId: w._id,
      photoSlots: { frontOnScaleCard: "cloud://376/c3-f.jpg", sidePlumpness: "cloud://376/c3-s.jpg" },
      imageHashes: ["hash_376_c3_f", "hash_376_c3_s"],
      nowUtcMs: T0 + 300,
    });
    await submitReviewerDecision(h.db, {
      reviewId: retake.reviewId!, reviewerId: reviewer._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 400,
    });
    const pkgDone = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgConc._id))!;
    assert.equal(pkgDone.pendingStockQcAt, undefined);
    assert.equal(pkgDone.pendingStockQcReviewId, undefined);
    assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  });

  await t.test("legacy open review without pendingStockQcReviewId still blocks resubmission and approves cleanly", async () => {
    const h = createHarness({ now: T0 });
    await seedCatalog(h.db, { now: T0 });
    const w = mkWeaver("usr_w_376_l", { pool: "live", weaverNo: "ZJ26379", doudianAddrSyncState: "synced", qcTier: "required" });
    const reviewer = await upsertReviewerAccount(h.db, { username: "rev_376_l", displayName: "盲审376L", password: "Password123!", nowUtcMs: T0 });
    const pkgLegacy = mkPkg("pkg_376_legacy", {
      assignedWeaverId: w._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "required",
    });
    const legacyRev: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_376_legacy_open"),
      scene: "shipment_qc",
      targetId: pkgLegacy._id,
      weaverId: w._id,
      skuCode: asSkuCode("TZ-SASA-01"),
      photoSlots: { frontOnScaleCard: "cloud://376/leg-f.jpg", sidePlumpness: "cloud://376/leg-s.jpg" },
      photoFileIds: ["cloud://376/leg-f.jpg", "cloud://376/leg-s.jpg"],
      imageHashes: ["hash_376_leg_f", "hash_376_leg_s"],
      duplicateFlag: false,
      isCalibrationSample: false,
      requiredVotes: 1,
      slaDeadlineAt: T0 + 2 * HOUR_MS,
      voteCount: 0,
      status: "pending",
      version: 1,
      createdAt: T0 + 50,
    };
    await putMany(h.db, [
      [COLLECTIONS.USERS, w],
      [COLLECTIONS.ORDER_PACKAGES, pkgLegacy],
      [COLLECTIONS.PHOTO_REVIEWS, legacyRev],
    ]);

    await assert.rejects(
      () => submitFinishedWork(h.db, {
        packageId: pkgLegacy._id, weaverId: w._id,
        photoSlots: { frontOnScaleCard: "cloud://376/leg2-f.jpg", sidePlumpness: "cloud://376/leg2-s.jpg" },
        imageHashes: ["hash_376_leg2_f", "hash_376_leg2_s"],
        nowUtcMs: T0 + 100,
      }),
      isSingleFlightConflict,
    );
    assert.equal((await h.db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkgLegacy._id, scene: "shipment_qc" })).length, 1);

    await submitReviewerDecision(h.db, {
      reviewId: legacyRev._id, reviewerId: reviewer._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 200,
    });
    const pkgDone = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgLegacy._id))!;
    assert.equal(pkgDone.pendingStockQcAt, undefined);
    assert.equal(pkgDone.pendingStockQcReviewId, undefined);
    assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  });

  await t.test("stale review cannot approve or clear pendingStockQcReviewId bound to another active review", async () => {
    const h = createHarness({ now: T0 });
    await seedCatalog(h.db, { now: T0 });
    const w = mkWeaver("usr_w_376_m", { pool: "live", weaverNo: "ZJ26380", doudianAddrSyncState: "synced", qcTier: "required" });
    const reviewer = await upsertReviewerAccount(h.db, { username: "rev_376_m", displayName: "盲审376M", password: "Password123!", nowUtcMs: T0 });
    const activeRevId = asPhotoReviewId("rev_376_active");
    const staleRevId = asPhotoReviewId("rev_376_stale");
    const pkg = mkPkg("pkg_376_mismatch", {
      assignedWeaverId: w._id, status: "cancelled_made", pendingStockQcAt: T0, pendingStockQcReviewId: activeRevId, reviewMode: "required",
    });
    const mkRev = (id: PhotoReviewDoc["_id"], status: PhotoReviewDoc["status"]): PhotoReviewDoc => ({
      _id: id, scene: "shipment_qc", targetId: pkg._id, weaverId: w._id, skuCode: asSkuCode("TZ-SASA-01"),
      photoSlots: { frontOnScaleCard: `cloud://376/${id}-f.jpg`, sidePlumpness: `cloud://376/${id}-s.jpg` },
      photoFileIds: [`cloud://376/${id}-f.jpg`, `cloud://376/${id}-s.jpg`],
      imageHashes: [`h_${id}_f`, `h_${id}_s`],
      duplicateFlag: status === "needs_admin", isCalibrationSample: false, requiredVotes: 1,
      slaDeadlineAt: T0 + 2 * HOUR_MS, voteCount: 0, status, version: 1, createdAt: T0 + 10,
    });
    await putMany(h.db, [
      [COLLECTIONS.USERS, w],
      [COLLECTIONS.ORDER_PACKAGES, pkg],
      [COLLECTIONS.PHOTO_REVIEWS, mkRev(activeRevId, "needs_admin")],
      [COLLECTIONS.PHOTO_REVIEWS, mkRev(staleRevId, "pending")],
    ]);

    // Approving stale review while activeRevId is bound MUST fail with CAS_CONFLICT and NOT restock
    await assert.rejects(
      () => submitReviewerDecision(h.db, { reviewId: staleRevId, reviewerId: reviewer._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 100 }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT,
    );
    assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")), null);
    assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.pendingStockQcReviewId, activeRevId);

    // Admin rejecting stale orphan review must NOT clear activeRevId lock
    await adminArbitratePhotoReview(h.db, {
      reviewId: staleRevId, adminUserId: "usr_admin", approve: false, rejectReason: "关闭历史冗余审照单", nowUtcMs: T0 + 150,
    });
    const pkgAfterStaleRej = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
    assert.equal(pkgAfterStaleRej.pendingStockQcReviewId, activeRevId);
    assert.equal(pkgAfterStaleRej.pendingStockQcAt, T0);

    // Approving the bound activeRevId succeeds and restocks once
    await adminArbitratePhotoReview(h.db, {
      reviewId: activeRevId, adminUserId: "usr_admin", approve: true, nowUtcMs: T0 + 200,
    });
    const pkgFinal = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
    assert.equal(pkgFinal.pendingStockQcAt, undefined);
    assert.equal(pkgFinal.pendingStockQcReviewId, undefined);
    assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  });
});

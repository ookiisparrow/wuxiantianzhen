import test from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  asFen,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  CircuitBreaker,
  InMemoryDb,
  buildCustomerMergeKey,
  buildDoudianAddressTodos,
  buildDoudianAddressTodosDetailed,
  buildDoudianDispatchQueue,
  commitDouyinImport,
  compactWeaverQueue,
  confirmDouyinPickupCancelled,
  confirmPackageSigned,
  createMockExternalPorts,
  dispatchCloudAction,
  dispatchPoolTick,
  externalOrderIndexId,
  getDoudianCopilotStateSnapshot,
  getHeadPatternForWeaver,
  getTypedConfig,
  handleKuaidi100Webhook,
  importDouyinLogisticsCsv,
  ledgerKeyShipFee,
  mergeSystemConfig,
  previewDouyinImport,
  reconcileDouyinShippingBills,
  recordAutoReshipOutcome,
  releaseMakingOrderVoluntarily,
  reserveReadyStock,
  respondDispatchOffer,
  scheduleMpPickupForShipment,
  shipmentId,
  submitFinishedWork,
  sweepOffersAndStalledPackages,
  sweepPendingWeChatShippingUploads,
  sweepSettleEligiblePackages,
  weaverStockId,
  type DbAdapter,
  type WeChatShippingPort,
} from "../index.ts";
import {
  T0,
  mkAddr,
  mkOrder,
  mkPayment,
  mkPkg,
  mkRefund,
  mkReview,
  mkShipment,
  mkStock,
  mkStyle,
  mkWeaver,
  seedCatalog,
} from "./_helpers.ts";

test("S-01 & C-01: parentExternalOrderId index fallback (refund/unfreeze/logistics) and corrupted Excel order IDs", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });

  // C-01: reject lowercase scientific notation without '+' and 15-digit zero-truncated 19-digit IDs
  const badPrev = await previewDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6.91e18", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "138****1234" },
      { externalOrderId: "6912345678901230000", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "李*", maskedPhone: "138****5678" },
    ],
    confirmZeroRefundsToday: true,
  });
  assert.equal(badPrev.valid, false);
  assert.equal(badPrev.blockingErrors.length, 2);

  await assert.rejects(
    () => importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: "6912345678901230000", trackingNo: "YT000111222" }], nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // S-01: persist parentExternalOrderId on sub-order index rows and hit child packages via parent ID
  const parentId = "6941000000000000900";
  const sub1 = "6941000000000000901";
  const sub2 = "6941000000000000902";
  const imp = await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: sub1, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "136****1111" },
      { externalOrderId: sub2, parentExternalOrderId: parentId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "上海市", city: "上海市", maskedName: "周*", maskedPhone: "137****2222" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0,
  });
  assert.equal(imp.createdPackages, 2);

  const idx1 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", sub1));
  const idx2 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", sub2));
  assert.equal(idx1?.parentExternalOrderId, parentId);
  assert.equal(idx2?.parentExternalOrderId, parentId);

  // Parent-level pending_review refund freezes BOTH child packages; parent-level closedRefundExternalIds unfreezes BOTH
  const holdRes = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: parentId, refundStatus: "refunding", stage: "pending_review", reason: "主单发起售后" }],
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  assert.equal(holdRes.pendingReviewHeld, 2);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx1!.packageId))?.aftersaleState, "pending_review");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx2!.packageId))?.aftersaleState, "pending_review");

  const unfreezeRes = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [],
    closedRefundExternalIds: [parentId],
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0 + 2000,
  });
  assert.equal(unfreezeRes.autoUnfrozenCount, 2);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx1!.packageId))?.aftersaleState, undefined);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx2!.packageId))?.aftersaleState, undefined);

  // Parent-level logistics CSV updates BOTH child packages when ready_to_ship
  for (const pid of [idx1!.packageId, idx2!.packageId]) {
    await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pid, () => true, (p) => ({ ...p, status: "ready_to_ship", version: p.version + 1 }));
  }
  const logRes = await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: parentId, trackingNo: "JT888000111222", carrierCode: "JITU", pickedUpAtMs: T0 + 5000 }],
    nowUtcMs: T0 + 6000,
  });
  assert.equal(logRes.shippedUpdated, 2);
  assert.equal(logRes.notFoundIds.length, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx1!.packageId))?.status, "shipped");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idx2!.packageId))?.status, "shipped");
});

test("S-02 & C-08: getTypedConfig / mergeSystemConfig merge defaults and masked phones never collide", async () => {
  const db = new InMemoryDb();

  // S-02: unseeded config/doudian returns default presaleCoolMin = 120
  const doudianCfg = await getTypedConfig(db, "doudian");
  assert.equal(doudianCfg.presaleCoolMin, 120);
  assert.equal(doudianCfg.spotCoolMin, 30);

  // Stored overrides win over defaults
  await mergeSystemConfig(db, "doudian", { presaleCoolMin: 60 }, T0);
  assert.equal((await getTypedConfig(db, "doudian")).presaleCoolMin, 60);
  assert.equal((await getTypedConfig(db, "doudian")).spotCoolMin, 30);

  // C-08: partial dispatchStart patch on unseeded DB validates against default dispatchEnd ("21:00")
  await assert.rejects(
    () => mergeSystemConfig(db, "dispatch", { dispatchStart: "22:00" }, T0),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  const okDisp = await mergeSystemConfig(db, "dispatch", { dispatchStart: "09:00" }, T0);
  assert.equal(okDisp.value.dispatchStart, "09:00");
  assert.equal(okDisp.value.dispatchEnd, "21:00");

  // S-02: masked phone without real 4-digit suffix never merges unrelated strangers in the same city
  await seedCatalog(db, { now: T0 });
  const kStar1 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "1**********", externalOrderId: "6941000000000000101" });
  const kStar2 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "1**********", externalOrderId: "6941000000000000102" });
  assert.notEqual(kStar1, kStar2);

  const kZero1 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "000****1234", externalOrderId: "6941000000000000103" });
  const kZero2 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "000****1234", externalOrderId: "6941000000000000104" });
  assert.notEqual(kZero1, kZero2);

  const kShort1 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "138****12", externalOrderId: "6941000000000000105" });
  const kShort2 = buildCustomerMergeKey({ province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "138****12", externalOrderId: "6941000000000000106" });
  assert.notEqual(kShort1, kShort2);

  const imp = await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6941000000000000201", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "1**********" },
      { externalOrderId: "6941000000000000202", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "1**********" },
      { externalOrderId: "6941000000000000203", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "139****5678" },
      { externalOrderId: "6941000000000000204", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "139****5678" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0,
  });
  assert.equal(imp.createdPackages, 3);
  assert.equal(imp.mergedOrders, 1);
});

test("S-03: cancel_pickup_pending routes to urgentCancelShipments, aftersale excluded from reship, and CAS shipment transition", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_w_s03", { pool: "live", doudianAddrSyncState: "synced", weaverNo: "ZJ26003" });
  await db.insert(COLLECTIONS.USERS, w);

  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cancel_pu", {
    channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
    assignedWeaverId: w._id, externalOrderIds: ["6941000000000000301"], aftersaleState: "cancel_pickup_pending",
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_cancel_pu", {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD301000111", carrierCode: "YUNDA", reshipRequestedAt: T0 - HOUR_MS,
  }));

  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pending_rev", {
    channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
    assignedWeaverId: w._id, externalOrderIds: ["6941000000000000302"], aftersaleState: "pending_review",
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_pending_rev", {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD302000111", carrierCode: "YUNDA", reshipRequestedAt: T0 - HOUR_MS,
  }));

  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ok_reship", {
    channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
    assignedWeaverId: w._id, externalOrderIds: ["6941000000000000303"],
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ok_reship", {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD303000111", carrierCode: "YUNDA", reshipRequestedAt: T0 - HOUR_MS,
  }));

  const snap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: T0 });
  assert.deepEqual(snap.urgentCancelShipments.map((u) => u.packageId), ["pkg_cancel_pu"]);
  assert.deepEqual(snap.autoReshipTasks.map((t) => t.packageId), ["pkg_ok_reship"]);

  // recordAutoReshipOutcome rejects aftersale-active package
  await assert.rejects(
    () => recordAutoReshipOutcome(db, { packageId: "pkg_pending_rev", newTrackingNo: "JT999888777", nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // recordAutoReshipOutcome rejects cancelled shipment (obeys SHIPMENT_STATUS_SPEC)
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cancelled_ship", {
    channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", status: "ready_to_ship",
    assignedWeaverId: w._id, externalOrderIds: ["6941000000000000304"],
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_cancelled_ship", {
    fulfillMode: "douyin_online", status: "cancelled", trackingNo: "YD304000111",
  }));
  await assert.rejects(
    () => recordAutoReshipOutcome(db, { packageId: "pkg_cancelled_ship", newTrackingNo: "JT999888778", nowUtcMs: T0 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // Valid pickup_scheduled shipment transitions cleanly via CAS
  const okRes = await recordAutoReshipOutcome(db, {
    packageId: "pkg_ok_reship", failedCarrierCode: "YUNDA", newTrackingNo: "JT999888779", newCarrierCode: "JITU", nowUtcMs: T0,
  });
  assert.equal(okRes.shipment.status, "pickup_scheduled");
  assert.equal(okRes.shipment.trackingNo, "JT999888779");
  assert.equal(okRes.shipment.autoReshipCount, 1);
  assert.equal(okRes.shipment.reshipRequestedAt, undefined);
});

test("S-06: earlyRefundPendingAt guards across fulfillment/dispatch/queue and merged-package partial refund split", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_s06", { pool: "live", doudianAddrSyncState: "synced", weaverNo: "ZJ26006" });
  await db.insert(COLLECTIONS.USERS, w);

  // 1) submitFinishedWork blocked when earlyRefundPendingAt is set
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_sub", {
    status: "making", assignedWeaverId: w._id, queueSeq: 1, earlyRefundPendingAt: T0 - 5 * MINUTE_MS,
  }));
  await assert.rejects(
    () => submitFinishedWork(db, {
      packageId: "pkg_er_sub", weaverId: w._id,
      photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["h1", "h2"], nowUtcMs: T0,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // 2) releaseMakingOrderVoluntarily closes early-refunded package to cancelled_full with 0 penalty
  const relRes = await releaseMakingOrderVoluntarily(db, { packageId: "pkg_er_sub", weaverId: w._id, nowUtcMs: T0 + 20 * HOUR_MS });
  assert.equal(relRes.penaltyApplied, 0);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_er_sub"))?.status, "cancelled_full");

  // 3) sweepOffersAndStalledPackages closes stalled early-refunded package to cancelled_full (NOT waiting_dispatch)
  const stallPromptAt = Date.UTC(2026, 10, 25, 2, 0, 0);
  const reclaimNow = Date.UTC(2026, 10, 25, 9, 0, 0);
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_stall", {
    status: "making", assignedWeaverId: w._id, queueSeq: 1, earlyRefundPendingAt: stallPromptAt - HOUR_MS,
    stallPromptedAt: stallPromptAt, acceptedAt: stallPromptAt - 25 * HOUR_MS, lastProgressAt: stallPromptAt - 25 * HOUR_MS,
  }));
  const swRes = await sweepOffersAndStalledPackages(db, reclaimNow);
  assert.equal(swRes.reclaimedStalls, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_er_stall"))?.status, "cancelled_full");

  // 4) dispatchPoolTick and buildDoudianDispatchQueue skip earlyRefundPendingAt packages
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_wait", {
    channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", dispatchableAt: T0, earlyRefundPendingAt: T0,
  }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_er_rts", {
    channel: "douyin_online", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: w._id,
    externalOrderIds: ["6941000000000000601"], earlyRefundPendingAt: T0,
  }));
  const tickRes = await dispatchPoolTick(db, { nowUtcMs: T0 });
  assert.equal(tickRes.dispatchedCount, 0);
  const queueRes = await buildDoudianDispatchQueue(db, { nowUtcMs: T0 });
  assert.equal(queueRes.length, 0);

  // 5) Merged package partial refund: clears surviving package's aftersaleState & enters cancel_pickup_pending when pickup_scheduled
  const imp = await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6941000000000000611", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "陈*", maskedPhone: "138****6611" },
      { externalOrderId: "6941000000000000612", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "陈*", maskedPhone: "138****6611" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0,
  });
  assert.equal(imp.createdPackages, 1);
  assert.equal(imp.mergedOrders, 1);
  const idx611 = await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6941000000000000611"));
  const mergedPkgId = idx611!.packageId;

  // Stage A pending_review on sub-order 611 -> freezes merged pkg
  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "6941000000000000611", refundStatus: "refunding", stage: "pending_review" }],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkgId))?.aftersaleState, "pending_review");

  // Confirm refund on sub-order 611 -> splits out 611 and UNFREEZES surviving 612
  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "6941000000000000611", refundStatus: "refunded" }],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 2000,
  });
  const surviving = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkgId);
  assert.deepEqual(surviving?.externalOrderIds, ["6941000000000000612"]);
  assert.equal(surviving?.aftersaleState, undefined);
  assert.equal(surviving?.aftersaleOrderIds, undefined);

  // Multi-order package in ready_to_ship + pickup_scheduled enters cancel_pickup_pending
  const imp2 = await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6941000000000000621", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "赵*", maskedPhone: "138****6622" },
      { externalOrderId: "6941000000000000622", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "赵*", maskedPhone: "138****6622" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 3000,
  });
  assert.equal(imp2.mergedOrders, 1);
  const mergedPkg2Id = (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", "6941000000000000621")))!.packageId;
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkg2Id, () => true, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, version: p.version + 1 }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(mergedPkg2Id, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD621000111" }));
  const cpRes = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "6941000000000000621", refundStatus: "refunded" }],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 4000,
  });
  assert.deepEqual(cpRes.cancelPickupPendingPackageIds, [mergedPkg2Id]);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, mergedPkg2Id))?.aftersaleState, "cancel_pickup_pending");
});

test("S-11: importDouyinLogisticsCsv replacing trackingNo clears reshipRequestedAt and increments autoReshipCount", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_s11", { pool: "live", doudianAddrSyncState: "synced", weaverNo: "ZJ26011" });
  await db.insert(COLLECTIONS.USERS, w);
  const extId = "6941000000000001101";
  await commitDouyinImport(db, {
    orderRows: [{ externalOrderId: extId, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "孙*", maskedPhone: "138****1101" }],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });
  const pkgId = (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId)))!.packageId;
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId, () => true, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, version: p.version + 1 }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "OLD_TRACK_01", carrierCode: "YUNDA",
    reshipRequestedAt: T0 + 1000, reshipReason: "快递员未上门", autoReshipCount: 0,
  }));

  // Same trackingNo does NOT clear reshipRequestedAt
  await importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: extId, trackingNo: "OLD_TRACK_01", carrierCode: "YUNDA" }], nowUtcMs: T0 + 2000 });
  const sameShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  assert.ok(sameShip?.reshipRequestedAt);
  assert.equal(sameShip?.autoReshipCount, 0);

  // Replacement trackingNo clears reshipRequestedAt and increments autoReshipCount
  await importDouyinLogisticsCsv(db, { rows: [{ externalOrderId: extId, trackingNo: "NEW_TRACK_02", carrierCode: "JITU" }], nowUtcMs: T0 + 3000 });
  const newShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  assert.equal(newShip?.trackingNo, "NEW_TRACK_02");
  assert.equal(newShip?.reshipRequestedAt, undefined);
  assert.equal(newShip?.autoReshipCount, 1);

  const snap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: T0 + 4000 });
  assert.equal(snap.autoReshipTasks.length, 0);
});

test("S-13: Kuaidi100 ambiguous timeout preserves thirdOrderId retry key and webhook rejects stale taskId across all branches", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_w_s13");
  await db.insert(COLLECTIONS.USERS, w);
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_send_13", w._id, "weaver_send"));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_recv_13", "usr_buyer_13", "buyer_recv"));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_s13", { receiverAddrId: "addr_recv_13" }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s13", { orderIds: ["ord_s13"], status: "ready_to_ship", assignedWeaverId: w._id }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_s13", {
    status: "ready_to_ship", senderAddrId: "addr_send_13", receiverAddrId: "addr_recv_13", pickupRetryCount: 0,
  }));

  const seenThirdOrderIds: string[] = [];
  const ports = createMockExternalPorts();
  let callIdx = 0;
  ports.logistics.scheduleDoorstepPickup = async (req) => {
    seenThirdOrderIds.push(req.thirdOrderId ?? "");
    callIdx++;
    if (callIdx === 1) {
      const timeoutErr = new Error("The operation was aborted due to timeout");
      timeoutErr.name = "AbortError";
      throw timeoutErr;
    }
    if (callIdx === 2) {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "快递100业务受理失败 (bOrder, code=500): 地址超区", { returnCode: "500" });
    }
    return { taskId: "task_new_13", orderId: "ord_new_13", carrierCode: "yuantong", trackingNo: "YT130001" };
  };

  // Call 1: ambiguous AbortError -> pickupRetryCount stays 0
  const r1 = await scheduleMpPickupForShipment(db, "pkg_s13", ports.logistics, T0);
  assert.equal(r1.scheduled, false);
  assert.equal(r1.retries, 0);

  // Call 2: reuses exact same thirdOrderId "pkg_s13_r0"; explicit business rejection bumps pickupRetryCount -> 1
  const r2 = await scheduleMpPickupForShipment(db, "pkg_s13", ports.logistics, T0 + 1000);
  assert.equal(r2.scheduled, false);
  assert.equal(r2.retries, 1);
  assert.equal(seenThirdOrderIds[0], "pkg_s13_r0");
  assert.equal(seenThirdOrderIds[1], "pkg_s13_r0");

  // Call 3: uses new key "pkg_s13_r1" and succeeds with task_new_13
  const r3 = await scheduleMpPickupForShipment(db, "pkg_s13", ports.logistics, T0 + 2000);
  assert.equal(r3.scheduled, true);
  assert.equal(seenThirdOrderIds[2], "pkg_s13_r1");

  // Stale taskId ignored across picked_up, signed, lost, settled_fee, pickup_failed, cancelled
  for (const state of ["picked_up", "signed", "lost", "settled_fee", "pickup_failed", "cancelled"] as const) {
    const staleRes = await handleKuaidi100Webhook(db, {
      packageId: "pkg_s13", taskId: "task_old_superseded", state, shippingCostFen: 700, nowUtcMs: T0 + 3000,
    });
    assert.equal(staleRes.handled, false);
    assert.equal(staleRes.shipmentStatus, "pickup_scheduled");
    assert.equal(staleRes.packageStatus, "ready_to_ship");
  }
  assert.equal(await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_s13")), null);
});

test("F-04: 2-day Douyin bill dedup (per-line & composite) and Kuaidi100 ledger fee delta after early signoff & repricing", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_b1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "TRK_B1" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_b2", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "TRK_B2" }));

  // Per-line Day 1 -> Day 2 overlap
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B1", totalCostFen: 350, billKey: "TRK_B1|id:L1" }], nowUtcMs: T0 });
  await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "TRK_B1", totalCostFen: 350, billKey: "TRK_B1|id:L1" },
      { trackingNo: "TRK_B1", totalCostFen: 43, billKey: "TRK_B1|id:L2" },
    ],
    nowUtcMs: T0 + DAY_MS,
  });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_b1")))?.shippingCostFen, 393);

  // Day 1 single key -> Day 2 composite key "K1;K2" -> Day 3 per-line replay: converges to 393 (never 743)
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B2", totalCostFen: 350, billKey: "K1" }], nowUtcMs: T0 });
  await reconcileDouyinShippingBills(db, { bills: [{ trackingNo: "TRK_B2", totalCostFen: 393, billKey: "K1;K2" }], nowUtcMs: T0 + DAY_MS });
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_b2")))?.shippingCostFen, 393);
  const replay = await reconcileDouyinShippingBills(db, {
    bills: [{ trackingNo: "TRK_B2", totalCostFen: 350, billKey: "K1" }, { trackingNo: "TRK_B2", totalCostFen: 43, billKey: "K2" }],
    nowUtcMs: T0 + 2 * DAY_MS,
  });
  assert.equal(replay.updatedCount, 0);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_b2")))?.shippingCostFen, 393);

  // Kuaidi100 Case A: buyer confirms receipt BEFORE signed webhook delivers shippingCostFen -> ledger still gets 600 Fen
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_f04a"));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f04a", { orderIds: ["ord_f04a"], status: "shipped", assignedWeaverId: "usr_w1" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_f04a", { status: "in_transit", kuaidi100TaskId: "t_f04a" }));
  await confirmPackageSigned(db, { packageId: "pkg_f04a", signedAtMs: T0 + HOUR_MS, now: T0 + HOUR_MS });
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04a", taskId: "t_f04a", state: "signed", shippingCostFen: 600, nowUtcMs: T0 + 2 * HOUR_MS });
  const baseA = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee("pkg_f04a"));
  assert.ok(baseA, "shipping fee must be posted even if buyer confirmed signoff before webhook");
  assert.equal(baseA.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM)?.debitFen, 600);

  // Kuaidi100 Case B: picked_up posts 600 Fen -> signed reprices to 800 Fen -> posts +200 delta; settled_fee 800 is no-op; settled_fee 750 posts -50 credit
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_f04b"));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f04b", { orderIds: ["ord_f04b"], status: "ready_to_ship", assignedWeaverId: "usr_w1" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_f04b", { status: "pickup_scheduled", kuaidi100TaskId: "t_f04b" }));
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "picked_up", shippingCostFen: 600, nowUtcMs: T0 + HOUR_MS });
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "signed", shippingCostFen: 800, nowUtcMs: T0 + 2 * HOUR_MS });
  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "settled_fee", shippingCostFen: 800, nowUtcMs: T0 + 3 * HOUR_MS });

  const sumShipFee = async (pkgId: string) => {
    const entries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkgId });
    return entries.reduce(
      (sum, e) => sum + e.lines.reduce((s, l) => (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM ? s + (l.debitFen as number) - (l.creditFen as number) : s), 0),
      0,
    );
  };
  assert.equal(await sumShipFee("pkg_f04b"), 800);
  const adj800 = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, "ship_fee_adj:pkg_f04b:800");
  assert.equal(adj800?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID)?.creditFen, 200);

  await handleKuaidi100Webhook(db, { packageId: "pkg_f04b", taskId: "t_f04b", state: "settled_fee", shippingCostFen: 750, nowUtcMs: T0 + 4 * HOUR_MS });
  assert.equal(await sumShipFee("pkg_f04b"), 750);
});

test("F-07: weaverStock QC + core-style gate, unfreezing shipped/signed withdrawn aftersales, and stale pending_review guard", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-TRIAL-01", { riskClass: "trial" }));
  const w = mkWeaver("usr_w_f07", { pool: "live", doudianAddrSyncState: "synced" });
  await db.insert(COLLECTIONS.USERS, w);

  await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6941000000000000701", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "甲*", maskedPhone: "138****0701" },
      { externalOrderId: "6941000000000000702", skuCode: "TZ-TRIAL-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "乙*", maskedPhone: "138****0702" },
      { externalOrderId: "6941000000000000703", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "丙*", maskedPhone: "138****0703" },
      { externalOrderId: "6941000000000000704", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "丁*", maskedPhone: "138****0704" },
      { externalOrderId: "6941000000000000705", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "戊*", maskedPhone: "138****0705" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });

  const getPkgId = async (extId: string) =>
    (await db.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", extId)))!.packageId;

  const pMaking = await getPkgId("6941000000000000701");
  const pTrialRts = await getPkgId("6941000000000000702");
  const pCoreHoldQc = await getPkgId("6941000000000000703");
  const pSigned = await getPkgId("6941000000000000704");
  const pCancelPu = await getPkgId("6941000000000000705");

  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pMaking, () => true, (p) => ({ ...p, status: "making", assignedWeaverId: w._id, acceptedAt: T0 - HOUR_MS, version: p.version + 1 }));
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pTrialRts, () => true, (p) => ({ ...p, status: "ready_to_ship", assignedWeaverId: w._id, acceptedAt: T0 - HOUR_MS, version: p.version + 1 }));
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pCoreHoldQc, () => true, (p) => ({ ...p, status: "manual_hold", assignedWeaverId: w._id, acceptedAt: T0 - HOUR_MS, version: p.version + 1 }));
  await db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_f07_ok", { targetId: pCoreHoldQc, weaverId: w._id, status: "approved" }));
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pSigned, () => true, (p) => ({
    ...p, status: "signed", assignedWeaverId: w._id, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS,
    aftersaleState: "signed_return_pending", aftersaleOrderIds: ["6941000000000000704"], version: p.version + 1,
  }));
  await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pCancelPu, () => true, (p) => ({
    ...p, status: "ready_to_ship", assignedWeaverId: w._id, aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: ["6941000000000000705"], version: p.version + 1,
  }));

  // Cancel un-inspected making, trial ready_to_ship, and QC-approved core manual_hold; also test stale pending_review against cancel_pickup_pending
  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [
      { externalOrderId: "6941000000000000701", refundStatus: "refunded" },
      { externalOrderId: "6941000000000000702", refundStatus: "refunded" },
      { externalOrderId: "6941000000000000703", refundStatus: "refunded" },
      { externalOrderId: "6941000000000000705", refundStatus: "refunding", stage: "pending_review" },
    ],
    closedRefundExternalIds: ["6941000000000000704"],
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 1000,
  });

  // Only pCoreHoldQc (passed QC + core) entered weaverStock!
  const coreStock = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(coreStock?.availableQty, 1);
  assert.equal(coreStock?.items[0]?.sourcePkgId, pCoreHoldQc);
  assert.equal(await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-TRIAL-01")), null);

  // Stale pending_review never downgraded cancel_pickup_pending
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pCancelPu))?.aftersaleState, "cancel_pickup_pending");

  // Withdrawn signed_return_pending unfroze and is now settleable!
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pSigned))?.aftersaleState, undefined);
  const settleRes = await sweepSettleEligiblePackages(db, T0 + 2000);
  assert.equal(settleRes.settledReadyCount, 1);
});

test("F-08: dispatchPoolTick atomically reserves ready stock on offer, releases on reject/timeout and manual_hold", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_f08", { pool: "live", doudianAddrSyncState: "synced" });
  await db.insert(COLLECTIONS.USERS, w);
  await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01", { availableQty: 1 }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f08_1", {
    channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0, dispatchableAt: T0,
  }));

  // 1) Stock offer atomically reserves stock, blocking concurrent buyer steal
  const tick1 = await dispatchPoolTick(db, { nowUtcMs: T0 });
  assert.equal(tick1.dispatchedCount, 1);
  const stockWhileOffered = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stockWhileOffered?.availableQty, 0);
  assert.equal(stockWhileOffered?.reservedQty, 1);

  const stealRes = await reserveReadyStock(db, { weaverId: w._id, skuCode: "TZ-SASA-01", orderId: "ord_steal", qty: 1, nowUtcMs: T0 + 500 });
  assert.equal(stealRes.reserved, false);

  // 2) Weaver rejects offer -> reservation atomically released back to availableQty
  await respondDispatchOffer(db, { packageId: "pkg_f08_1", weaverId: w._id, action: "reject", nowUtcMs: T0 + 1000 });
  const stockAfterReject = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stockAfterReject?.availableQty, 1);
  assert.equal(stockAfterReject?.reservedQty, 0);

  // 3) Exhausted package transitioning to manual_hold releases its paid stock reservation
  await db.put(COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01", {
    availableQty: 0, reservedQty: 1,
    reservations: [{ orderId: "ord_f08_mh", qty: 1, expireAt: T0 + 15 * MINUTE_MS, paid: true, packageId: "pkg_f08_mh" }],
  }));
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_f08_mh", {
    orderIds: ["ord_f08_mh"], status: "waiting_dispatch", attemptCount: 5, dispatchableAt: T0,
  }));
  const tickMh = await dispatchPoolTick(db, { nowUtcMs: T0 + 2000, maxDispatchAttempts: 5 });
  assert.equal(tickMh.movedToManualHold, 1);
  const stockAfterMh = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01"));
  assert.equal(stockAfterMh?.availableQty, 1);
  assert.equal(stockAfterMh?.reservedQty, 0);
});

test("C-07: cold_evicted weavers are excluded from Doudian address-add todos", async () => {
  const db = new InMemoryDb();
  const weavers: UserDoc[] = [
    mkWeaver("usr_w_pend", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "pending_sync", weaverNo: "ZJ26101" }),
    mkWeaver("usr_w_dirty", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "dirty_addr_changed", weaverNo: "ZJ26102" }),
    mkWeaver("usr_w_cold", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted", weaverNo: "ZJ26103" }),
    mkWeaver("usr_w_sync", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", weaverNo: "ZJ26104" }),
  ];
  const todos = buildDoudianAddressTodos(weavers, "D1");
  assert.deepEqual(todos.map((t) => t.userId), ["usr_w_pend", "usr_w_dirty"]);
  const detailed = await buildDoudianAddressTodosDetailed(db, weavers, "D1");
  assert.deepEqual(detailed.map((t) => t.userId), ["usr_w_pend", "usr_w_dirty"]);
});

test("C-09: compactWeaverQueue retries up to 8x on CAS conflict; getHeadPatternForWeaver & watchdog self-heal headless queues", async () => {
  const baseDb = new InMemoryDb();
  await seedCatalog(baseDb, { now: T0 });
  const w = mkWeaver("usr_w_c09");
  await baseDb.insert(COLLECTIONS.USERS, w);
  await baseDb.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c09_a", { assignedWeaverId: w._id, status: "making", queueSeq: 2, acceptedAt: T0 }));
  await baseDb.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c09_b", { assignedWeaverId: w._id, status: "making", queueSeq: 3, acceptedAt: T0 + 1000 }));

  // Simulate 4 transient CAS conflicts before succeeding on attempt 5 (previously failed at attempt 2)
  let remainingConflicts = 4;
  const flakyDb: DbAdapter = {
    get: (c, id) => baseDb.get(c, id),
    find: (c, p) => baseDb.find(c, p),
    findWhere: (c, f, r, o) => baseDb.findWhere(c, f, r, o),
    insert: (c, d) => baseDb.insert(c, d),
    put: (c, d) => baseDb.put(c, d),
    remove: (c, id) => baseDb.remove(c, id),
    transaction: (fn) => baseDb.transaction(fn),
    async atomicUpdate(c, id, g, m) {
      if (remainingConflicts > 0 && c === COLLECTIONS.ORDER_PACKAGES && id === "pkg_c09_a") {
        remainingConflicts--;
        return { updated: false, doc: null };
      }
      return baseDb.atomicUpdate(c, id, g, m);
    },
  };
  await compactWeaverQueue(flakyDb, w._id, T0 + 2000);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_c09_a"))?.queueSeq, 1);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_c09_b"))?.queueSeq, 2);

  // Non-head package STILL blocked when queueSeq === 1 exists
  await assert.rejects(
    () => getHeadPatternForWeaver(baseDb, { packageId: "pkg_c09_b", weaverId: w._id, nowUtcMs: T0 + 3000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );

  // Break queue so no queueSeq === 1 exists -> getHeadPatternForWeaver self-heals and unlocks oldest!
  await baseDb.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_c09_a", () => true, (p) => ({ ...p, status: "photo_review", queueSeq: undefined, version: p.version + 1 }));
  const patRes = await getHeadPatternForWeaver(baseDb, { packageId: "pkg_c09_b", weaverId: w._id, nowUtcMs: T0 + 4000 });
  assert.equal(patRes.pattern.skuCode, "TZ-SASA-01");
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_c09_b"))?.queueSeq, 1);

  // Watchdog sweepOffersAndStalledPackages self-heals a headless making queue
  const w2 = mkWeaver("usr_w_c09b");
  await baseDb.insert(COLLECTIONS.USERS, w2);
  await baseDb.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c09_wd", { assignedWeaverId: w2._id, status: "making", queueSeq: 2, acceptedAt: T0 }));
  await sweepOffersAndStalledPackages(baseDb, T0 + 5000);
  assert.equal((await baseDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_c09_wd"))?.queueSeq, 1);
});

test("Q-04: anti-starvation in WeChat shipping upload sweep, settle sweep, and dispatchPoolTick urgency sort", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_q04", { pool: "live", doudianAddrSyncState: "synced", dailyCapacityMin: 2000 });
  await db.insert(COLLECTIONS.USERS, w);
  await db.insert(COLLECTIONS.USERS, { ...mkWeaver("usr_buyer_q04"), roles: ["buyer"], buyerOpenid: "oid_b_q04" });

  // 1) 35 carrierCode="auto" shipments do NOT starve real carrier shipment #36 in sweepPendingWeChatShippingUploads
  for (let i = 0; i < 35; i++) {
    const pid = `pkg_wx_auto_${i}`;
    await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", buyerUserId: "usr_buyer_q04", orderIds: [`ord_${pid}`], status: "shipped" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pid, {
      fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: `AUTO_${i}`, carrierCode: "auto", wxShippingSyncStatus: "pending", updatedAt: T0 + i,
    }));
  }
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_real", { channel: "mp_wechat", buyerUserId: "usr_buyer_q04", orderIds: ["ord_wx_real"], status: "shipped" }));
  await db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_wx_real", { wxTransactionId: "WX_TX_REAL", status: "paid" }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_real", {
    fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: "YT_REAL_36", carrierCode: "yuantong", wxShippingSyncStatus: "pending", updatedAt: T0 + 1000,
  }));

  const uploadedTracks: string[] = [];
  const mockWxShip: WeChatShippingPort = {
    async uploadMiniProgramShippingInfo(req) {
      uploadedTracks.push(req.trackingNo);
      return { uploaded: true };
    },
  };
  const wxSweep = await sweepPendingWeChatShippingUploads(db, mockWxShip, T0 + 2000);
  assert.equal(wxSweep.uploadedCount, 1);
  assert.deepEqual(uploadedTracks, ["YT_REAL_36"]);

  // 2) Disputed / open-refund signed packages exceeding limit do NOT starve clean package in sweepSettleEligiblePackages
  for (let i = 0; i < 15; i++) {
    const pid = `pkg_disp_${i}`;
    await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
      assignedWeaverId: w._id, status: "signed", signedAt: T0 - 9 * DAY_MS, settleEligibleAt: T0 - 2 * DAY_MS + i,
      ...(i < 10 ? { aftersaleState: "signed_return_pending" as const } : {}),
    }));
    if (i >= 10) {
      await db.insert(COLLECTIONS.REFUNDS, mkRefund(`ref_disp_${i}`, `ord_${pid}`, pid, { status: "pending_review" }));
    }
  }
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_clean_settle", {
    assignedWeaverId: w._id, status: "signed", signedAt: T0 - 8 * DAY_MS, settleEligibleAt: T0 - DAY_MS,
  }));
  const settleSweep = await sweepSettleEligiblePackages(db, T0, { limit: 5 });
  assert.equal(settleSweep.settledReadyCount, 1);
  assert.equal(settleSweep.skippedOpenRefundCount, 15);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_clean_settle"))?.status, "settled_ready");

  // 3) Frozen + older normal waiting_dispatch packages do NOT starve a newer urgent 明日达 package
  const db3 = new InMemoryDb();
  await seedCatalog(db3, { now: T0 });
  const w3 = mkWeaver("usr_w_q04c", { pool: "live", doudianAddrSyncState: "synced", dailyCapacityMin: 2000 });
  await db3.insert(COLLECTIONS.USERS, w3);
  for (let i = 0; i < 6; i++) {
    await db3.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_frz_${i}`, {
      channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
      dispatchableAt: T0 - 10 * HOUR_MS + i, aftersaleState: "pending_review",
    }));
  }
  for (let i = 0; i < 6; i++) {
    await db3.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_norm_${i}`, {
      channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
      dispatchableAt: T0 - 5 * HOUR_MS + i,
    }));
  }
  await db3.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_urgent_mrd", {
    channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
    dispatchableAt: T0, promisedShipDeadlineAt: T0 + 18 * HOUR_MS, doudianRiskTags: ["明日达"],
  }));

  const dRes = await dispatchPoolTick(db3, { nowUtcMs: T0, maxWaitingPerTick: 2, maxSimultaneousOffersPerWeaver: 1 });
  assert.equal(dRes.dispatchedCount, 1);
  assert.equal((await db3.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_urgent_mrd"))?.status, "offered");
});

test("Q-06: CircuitBreaker excludes VALIDATION_ERROR, enforces single half_open probe, and ignores stale generation completions", async () => {
  let clock = T0;
  const cb = new CircuitBreaker({ name: "kd100_test", failureThreshold: 2, cooldownMs: 5000, now: () => clock });

  // Client/validation errors never count toward tripping the circuit
  for (let i = 0; i < 5; i++) {
    await assert.rejects(
      () => cb.execute(async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "bad address"); }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
  }
  assert.equal(cb.getState().state, "closed");
  assert.equal(cb.getState().consecutiveFailures, 0);

  // Two real gateway errors open the circuit
  for (let i = 0; i < 2; i++) {
    await assert.rejects(() => cb.execute(async () => { throw new Error("ETIMEDOUT"); }));
  }
  assert.equal(cb.getState().state, "open");

  // Advance past cooldown -> ONLY ONE concurrent probe allowed; 2nd caller fast-fails without calling fn
  clock += 6000;
  let releaseProbe!: () => void;
  const probeGate = new Promise<void>((r) => { releaseProbe = r; });
  let probeCalls = 0;
  const p1 = cb.execute(async () => {
    probeCalls++;
    await probeGate;
    return "probe_ok";
  });

  let secondFnCalled = false;
  await assert.rejects(
    () => cb.execute(async () => { secondFnCalled = true; return "should_not_run"; }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR && err.details?.state === "half_open",
  );
  assert.equal(secondFnCalled, false);
  assert.equal(probeCalls, 1);

  releaseProbe();
  assert.equal(await p1, "probe_ok");
  assert.equal(cb.getState().state, "closed");

  // Stale probe failure after manual reset() (generation changed) never reopens circuit
  for (let i = 0; i < 2; i++) {
    await assert.rejects(() => cb.execute(async () => { throw new Error("502"); }));
  }
  assert.equal(cb.getState().state, "open");
  clock += 6000;
  let rejectStale!: (err: Error) => void;
  const stalePromise = cb.execute(() => new Promise<never>((_, rej) => { rejectStale = rej; }));
  assert.equal(cb.getState().state, "half_open");

  cb.reset();
  assert.equal(cb.getState().state, "closed");

  rejectStale(new Error("stale_timeout"));
  await assert.rejects(() => stalePromise, /stale_timeout/);
  assert.equal(cb.getState().state, "closed");
  assert.equal(cb.getState().consecutiveFailures, 0);
});

test("Wave1 P0-1/P0-2/P1-1: config env precedence, merged-pkg partial cancel split, and cross-weaver stock release", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  await seedCatalog(db, { now: T0, products: true });

  // P0-1: unseeded payment/finance/yarn do NOT auto-backfill mchId, legalEntityId, or province shipping overrides
  const payCfg = await getTypedConfig(db, "payment");
  const finCfg = await getTypedConfig(db, "finance");
  const yarnCfg = await getTypedConfig(db, "yarn");
  assert.equal(payCfg.mchId, undefined);
  assert.equal(finCfg.legalEntityId, undefined);
  assert.equal(yarnCfg.shippingFeeInProvFen, undefined);
  await mergeSystemConfig(db, "yarn", { shippingFeeFen: 180 }, T0);
  await mergeSystemConfig(db, "finance", { monthlyRevenueTaxAlertFen: 7_500_000 }, T0);
  const adminTok = (await import("../index.ts")).signAdminJwt({ sub: "usr_admin_w1", role: "admin", exp: T0 + HOUR_MS }, "s_w1_test_secret_min32_1234567890");
  const snapRes = (await dispatchCloudAction(
    { db, ports, adminJwtSecret: "s_w1_test_secret_min32_1234567890", adminToken: adminTok, legalEntityId: "ltd", wxpayMchId: "MCH_PROD_999", nowUtcMs: T0 },
    "admin.getSettingsSnapshot",
    {},
  )) as any;
  assert.equal(snapRes.ok, true);
  assert.equal(snapRes.data.entity.legalEntityId, "ltd");
  assert.equal(snapRes.data.entity.activeMchId, "MCH_PROD_999");
  assert.equal(snapRes.data.yarn.shippingFeeInProvFen, 180);
  assert.equal(snapRes.data.yarn.shippingFeeCrossProvFen, 180);

  // P0-2: partial refund on merged ready_to_ship package keeps healthy order alive in manual_hold
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_part", { weaverNo: "ZJ26801", pool: "live" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_part_1", { channel: "douyin_online", externalOrderId: "DY_PART_1", skuCode: "TZ-SASA-01", qty: 1, status: "paid" }));
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_part_2", { channel: "douyin_online", externalOrderId: "DY_PART_2", skuCode: "TZ-SASA-01", qty: 1, status: "paid" }));
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_PART_1"), orderId: "ord_part_1", packageId: "pkg_merged_part", createdAt: T0 });
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "DY_PART_2"), orderId: "ord_part_2", packageId: "pkg_merged_part", createdAt: T0 });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_merged_part", {
    channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: "usr_w_part",
    orderIds: ["ord_part_1", "ord_part_2"], externalOrderIds: ["DY_PART_1", "DY_PART_2"],
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01", skuName: "sasa", qty: 2, standardMin: 60,
        yarnBomSnapshot: [{ yarnCode: "YARN-WHITE-01", consumedG: 20 }],
        materialCostFen: asFen(300), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400), weaverShipShareFen: asFen(300), saleType: "made_to_order",
      },
    ],
    totalMin: 120,
    aftersaleState: "cancel_pickup_pending",
    aftersaleOrderIds: ["DY_PART_1"],
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_merged_part", { fulfillMode: "douyin_online", status: "pickup_scheduled" }));

  const cancelSplit = await confirmDouyinPickupCancelled(db, {
    packageId: "pkg_merged_part",
    outcome: "cancelled",
    adminUserId: "usr_adm",
    nowUtcMs: T0 + 1000,
  });
  assert.equal(cancelSplit.outcome, "cancelled");
  assert.equal(cancelSplit.package.status, "manual_hold");
  assert.deepEqual(cancelSplit.package.orderIds, ["ord_part_2"]);
  assert.deepEqual(cancelSplit.package.externalOrderIds, ["DY_PART_2"]);
  assert.equal(cancelSplit.package.itemsSnapshot[0]?.qty, 1);
  assert.equal((await db.get<any>(COLLECTIONS.ORDERS, "ord_part_1"))?.status, "refunded");
  assert.equal((await db.get<any>(COLLECTIONS.ORDERS, "ord_part_2"))?.status, "paid");
  const restockPart = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_part", "TZ-SASA-01"));
  assert.equal(restockPart?.availableQty, 1);

  // P1-1: cross-weaver ready-stock reassignment must NOT release newly locked stock of weaver B
  const db2 = new InMemoryDb();
  await seedCatalog(db2, { now: T0, products: true });
  await db2.insert(COLLECTIONS.USERS, mkWeaver("usr_w_a", { weaverNo: "ZJ26802", acceptingOrders: false }));
  await db2.insert(COLLECTIONS.USERS, mkWeaver("usr_w_b", { weaverNo: "ZJ26803", acceptingOrders: true, pool: "mp" }));
  await db2.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_a", "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: "ord_x_re", packageId: "pkg_x_re", qty: 1, expireAt: T0 + HOUR_MS, paid: true }],
  }));
  await db2.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_b", "TZ-SASA-01", { availableQty: 1 }));
  await db2.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_x_re", {
    channel: "mp_wechat", poolTarget: "mp", status: "waiting_dispatch",
    orderIds: ["ord_x_re"],
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01", skuName: "sasa", qty: 1, standardMin: 60,
        yarnBomSnapshot: [{ yarnCode: "YARN-WHITE-01", consumedG: 20 }],
        materialCostFen: asFen(300), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400), weaverShipShareFen: asFen(300), saleType: "made_to_order",
      },
    ],
    totalMin: 60,
  }));
  await dispatchPoolTick(db2, { nowUtcMs: T0 + 2000 });
  const stockA = await db2.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_a", "TZ-SASA-01"));
  const stockB = await db2.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_b", "TZ-SASA-01"));
  assert.equal(stockA?.reservedQty, 0);
  assert.equal(stockA?.availableQty, 1);
  assert.equal(stockB?.availableQty, 0);
  assert.equal(stockB?.reservedQty, 1);
});

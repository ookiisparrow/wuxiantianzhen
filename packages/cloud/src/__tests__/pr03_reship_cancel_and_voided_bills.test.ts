import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_RESHIP_OVERDUE_PICKUP_HOURS,
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  AppError,
  asFen,
  asPackageId,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  buildDoudianDispatchQueue,
  commitDouyinImport,
  externalOrderIndexId,
  getDoudianCopilotStateSnapshot,
  importDouyinLogisticsCsv,
  reconcileDouyinShippingBills,
  recordAutoReshipCancelOnly,
  recordAutoReshipOutcome,
  shipmentId,
} from "../index.ts";
import { mkOrder, mkPkg, mkShipment, mkWeaver, putMany, seedDoc } from "./_helpers.ts";

const T0 = Date.parse("2026-12-14T10:30:00+08:00");

function computeShipFeeLedgerSummary(entries: readonly LedgerEntryDoc[]) {
  let expNet = 0;
  let totalDebit = 0;
  let totalCredit = 0;
  for (const e of entries) {
    for (const l of e.lines) {
      totalDebit += l.debitFen as number;
      totalCredit += l.creditFen as number;
      if (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM) {
        expNet += (l.debitFen as number) - (l.creditFen as number);
      }
    }
  }
  return { expNet, totalDebit, totalCredit };
}

test("PR-03 #14 (cloud): recordAutoReshipCancelOnly during pending_review clears stale T1 so withdrawn refund re-enters buildDoudianDispatchQueue", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_w_pr03_14", {
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ014-王阿姨",
    weaverNo: "ZJ014",
  });
  await db.insert(COLLECTIONS.USERS, w);
  const extId = "6960000000000000014";
  await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_pr03_14", {
    channel: "douyin_online",
    externalOrderId: extId,
    status: "paid",
  }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr03_14", {
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    status: "ready_to_ship",
    assignedWeaverId: w._id,
    orderIds: ["ord_pr03_14"],
    externalOrderIds: [extId],
    aftersaleState: "pending_review",
    pendingAftersaleOrderIds: [extId],
    aftersaleOrderIds: [extId],
    orderAftersaleMap: { [extId]: "pending_review" },
  }));
  await db.insert(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: `douyin_online:${extId}` as never,
    orderId: "ord_pr03_14" as never,
    packageId: asPackageId("pkg_pr03_14"),
    createdAt: T0,
  });
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr03_14", {
    fulfillMode: "douyin_online",
    status: "pickup_scheduled",
    trackingNo: "T1_STALE_14",
    carrierCode: "yunda",
    pickupScheduledAt: T0 - 3 * HOUR_MS,
  }));

  // Simulate #14 rollback: after cancelling T2 on Doudian, workstation calls recordAutoReshipCancelOnly(expectedTrackingNo: T1_STALE_14)
  const cancelRes = await recordAutoReshipCancelOnly(db, {
    packageId: "pkg_pr03_14",
    failedCarrierCode: "yunda",
    expectedTrackingNo: "T1_STALE_14",
    reason: "自动换发遇并发售后回滚取消新旧运单，释放待揽收运单号",
    nowUtcMs: T0,
  });
  assert.equal(cancelRes.shipment.status, "ready_to_ship");
  assert.equal(cancelRes.shipment.trackingNo, undefined);
  assert.deepEqual(cancelRes.shipment.voidedTrackingNos, ["T1_STALE_14"]);

  // Still frozen while pending_review is active
  assert.equal((await buildDoudianDispatchQueue(db, { shopId: "D1", nowUtcMs: T0 + 1000 })).length, 0);

  // Buyer withdraws pending_review refund -> unfreezes package -> must re-enter dispatch queue!
  const unfreezeRes = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [],
    closedRefundExternalIds: [extId],
    dispatchableAtMs: T0 + 2000,
    nowUtcMs: T0 + 2000,
  });
  assert.equal(unfreezeRes.autoUnfrozenCount, 1);
  const queue = await buildDoudianDispatchQueue(db, { shopId: "D1", nowUtcMs: T0 + 3000, onlyEligibleNow: true });
  assert.equal(queue.length, 1);
  assert.equal(queue[0]!.unscheduledPackageCount, 1);
  assert.equal(queue[0]!.packages[0]!.packageId, "pkg_pr03_14");
  assert.equal(queue[0]!.packages[0]!.trackingNo, undefined);
});

test("PR-03 #15: AUTO_RESHIP_OVERDUE_PICKUP_HOURS = 2, updated overdue reason, and 24h pickup deadline triggers nearDeadline/preferJdUrgentRelay", async () => {
  assert.equal(AUTO_RESHIP_OVERDUE_PICKUP_HOURS, 2);

  const db = new InMemoryDb();
  const booked1030 = Date.parse("2026-12-14T10:30:00+08:00");
  const w = mkWeaver("usr_w_pr03_15", {
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ015-李阿姨",
    weaverNo: "ZJ015",
  });
  await db.insert(COLLECTIONS.USERS, w);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr03_15_2h", {
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    externalOrderIds: ["6960000000000000151"],
    status: "ready_to_ship",
    assignedWeaverId: w._id,
    dispatchableAt: booked1030,
    promisedShipDeadlineAt: booked1030 + 72 * HOUR_MS,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr03_15_2h", {
    fulfillMode: "douyin_online",
    status: "pickup_scheduled",
    trackingNo: "YD150001",
    carrierCode: "yunda",
    pickupScheduledAt: booked1030,
    updatedAt: booked1030,
  }));

  // Before 2 pickup business hours (12:29 CST): NOT overdue
  const snap1229 = await getDoudianCopilotStateSnapshot(db, {
    shopId: "D1",
    nowUtcMs: Date.parse("2026-12-14T12:29:00+08:00"),
  });
  assert.equal(snap1229.autoReshipTasks.length, 0);

  // At 2 pickup business hours (12:30 CST): overdue triggers with 2h reason, NOT nearDeadline yet
  const snap1230 = await getDoudianCopilotStateSnapshot(db, {
    shopId: "D1",
    nowUtcMs: Date.parse("2026-12-14T12:30:00+08:00"),
  });
  assert.equal(snap1230.autoReshipTasks.length, 1);
  assert.equal(snap1230.autoReshipTasks[0]!.preferJdUrgentRelay, false);
  assert.match(snap1230.autoReshipTasks[0]!.reason, /2\s*小时/);

  // 24h pickup deadline: booked at 15:30 day 1, promisedShipDeadlineAt is 72h away (or absent),
  // at 09:30 day 2 (18h elapsed -> 6h left to 24h pickup deadline), nearDeadline & preferJdUrgentRelay must be true!
  const booked1530 = Date.parse("2026-12-14T15:30:00+08:00");
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr03_15_24h", {
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    externalOrderIds: ["6960000000000000152"],
    status: "ready_to_ship",
    assignedWeaverId: w._id,
    dispatchableAt: booked1530,
    promisedShipDeadlineAt: booked1530 + 72 * HOUR_MS,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr03_15_24h", {
    fulfillMode: "douyin_online",
    status: "pickup_scheduled",
    trackingNo: "YD150002",
    carrierCode: "yunda",
    dispatchEligibleAt: booked1530,
    pickupScheduledAt: booked1530,
    updatedAt: booked1530,
  }));
  const snapDay2_0930 = await getDoudianCopilotStateSnapshot(db, {
    shopId: "D1",
    nowUtcMs: Date.parse("2026-12-15T09:30:00+08:00"),
  });
  const task24h = snapDay2_0930.autoReshipTasks.find((t) => t.packageId === "pkg_pr03_15_24h");
  assert.ok(task24h, "must trigger autoReshipTask at 18h (6h before 24h pickup deadline)");
  assert.equal(task24h!.preferJdUrgentRelay, true, "approaching 24h pickup deadline must set preferJdUrgentRelay=true");
  assert.match(task24h!.reason, /临近揽收超时红线/);

  // After 1st reship at Day 2 08:30 (dispatchEligibleAt = Day 1 15:30, pickupScheduledAt = Day 2 08:30, elapsedWait = 100min >= 90min):
  // At Day 2 10:10, elapsedPickupHours since 08:30 is 1h40m (< 2h), NOT overdue,
  // BUT firstScheduledAt + 24h (Day 2 15:30) is 5h20m away (<= 6h) -> nearDeadline MUST still trigger preferJdUrgentRelay=true!
  const reshipAt0830 = Date.parse("2026-12-15T08:30:00+08:00");
  await recordAutoReshipOutcome(db, {
    packageId: "pkg_pr03_15_24h",
    failedCarrierCode: "yunda",
    newTrackingNo: "ZT150002_R1",
    newCarrierCode: "zto",
    nowUtcMs: reshipAt0830,
  });
  const snapDay2_1010 = await getDoudianCopilotStateSnapshot(db, {
    shopId: "D1",
    nowUtcMs: reshipAt0830 + 100 * MINUTE_MS,
  });
  const task24hAfterReship = snapDay2_1010.autoReshipTasks.find((t) => t.packageId === "pkg_pr03_15_24h");
  assert.ok(task24hAfterReship, "reshipped package approaching original 24h pickup deadline must trigger nearDeadline");
  assert.equal(task24hAfterReship!.preferJdUrgentRelay, true);
});

test("PR-03 #35: reconcileDouyinShippingBills matches voidedTrackingNos + trackingNo in single pass: T1(+300,-300) + T2(+280) = 280 fen net", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_w_pr03_35", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_35_a", { channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: w._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_35_a", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "T1_BILL_35A", carrierCode: "yunda" })],
  ]);

  // Step 1: T1 charged +300 fen before reship
  const r1 = await reconcileDouyinShippingBills(db, {
    bills: [{ trackingNo: "T1_BILL_35A", totalCostFen: asFen(300), billKey: "T1_BILL_35A|id:pre1" }],
    nowUtcMs: T0,
  });
  assert.equal(r1.updatedCount, 1);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_a")))?.shippingCostFen, 300);

  // Step 2: Reship T1 -> T2 (T1 moves into voidedTrackingNos)
  await recordAutoReshipOutcome(db, {
    packageId: "pkg_35_a",
    failedCarrierCode: "yunda",
    newTrackingNo: "T2_BILL_35A",
    newCarrierCode: "zto",
    nowUtcMs: T0 + HOUR_MS,
  });

  // Step 3: Single CSV batch contains BOTH T1:-300 (voided) and T2:+280 (current)
  const r2 = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_BILL_35A", totalCostFen: -300 as never, billKey: "T1_BILL_35A|id:rev1" },
      { trackingNo: "T2_BILL_35A", totalCostFen: asFen(280), billKey: "T2_BILL_35A|id:pre2" },
    ],
    nowUtcMs: T0 + 2 * HOUR_MS,
  });
  assert.deepEqual(r2.notFoundTrackingNos, []);
  assert.deepEqual(r2.casConflictTrackingNos, []);
  assert.deepEqual(r2.negativeNetTrackingNos, []);
  assert.deepEqual(r2.skippedOrphanReversalTrackingNos, []);
  assert.equal(r2.updatedCount, 1);

  const shipA = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_a"));
  assert.equal(shipA?.shippingCostFen, 280);
  assert.equal(shipA?.shipFeeLedgerNetFen, 280);
  const ledgerA = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: "pkg_35_a" });
  const sumA = computeShipFeeLedgerSummary(ledgerA);
  assert.equal(sumA.expNet, 280, "EXP_SHIPPING_PLATFORM net must equal exact 280 fen");
  assert.equal(sumA.totalDebit, sumA.totalCredit, "double-entry ledger must stay balanced");

  // Re-importing the same batch must be idempotent (updatedCount=0, net still 280)
  const r2Dup = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_BILL_35A", totalCostFen: -300 as never, billKey: "T1_BILL_35A|id:rev1" },
      { trackingNo: "T2_BILL_35A", totalCostFen: asFen(280), billKey: "T2_BILL_35A|id:pre2" },
    ],
    nowUtcMs: T0 + 3 * HOUR_MS,
  });
  assert.equal(r2Dup.updatedCount, 0);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_a")))?.shippingCostFen, 280);
});

test("PR-03 #35: orphan reversal on voided T1 is skipped without eating into T2 freight, and auto-generated keys do not collide across T1/T2", async () => {
  const db = new InMemoryDb();
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_35_orphan", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_35_orphan", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "T2_ORPHAN_35",
      voidedTrackingNos: ["T1_ORPHAN_35"],
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_35_sameamt", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_35_sameamt", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "T2_AMT_35",
      voidedTrackingNos: ["T1_AMT_35"],
    })],
  ]);

  // Case A: Same batch has orphan T1:-300 (no prior T1 charge) + valid T2:+280 -> T1 skipped, T2 booked at 280!
  const resOrphan1 = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_ORPHAN_35", totalCostFen: -300 as never, billKey: "T1_ORPHAN_35|id:rev" },
      { trackingNo: "T2_ORPHAN_35", totalCostFen: asFen(280), billKey: "T2_ORPHAN_35|id:pre" },
    ],
    nowUtcMs: T0,
  });
  assert.deepEqual(resOrphan1.notFoundTrackingNos, []);
  assert.deepEqual(resOrphan1.skippedOrphanReversalTrackingNos, ["T1_ORPHAN_35"]);
  assert.equal(resOrphan1.skippedReversalCount, 1);
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_orphan")))?.shippingCostFen, 280);

  // Case B: Subsequent orphan reversal on T1 after T2 already settled at 280 must STILL be skipped and keep 280!
  const resOrphan2 = await reconcileDouyinShippingBills(db, {
    bills: [{ trackingNo: "T1_ORPHAN_35", totalCostFen: -300 as never, billKey: "T1_ORPHAN_35|id:rev2" }],
    nowUtcMs: T0 + 1000,
  });
  assert.deepEqual(resOrphan2.skippedOrphanReversalTrackingNos, ["T1_ORPHAN_35"]);
  assert.equal(resOrphan2.updatedCount, 0);
  const ledgerOrphan = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: "pkg_35_orphan" });
  const sumOrphan = computeShipFeeLedgerSummary(ledgerOrphan);
  assert.equal(sumOrphan.expNet, 280);
  assert.equal(sumOrphan.totalDebit, sumOrphan.totalCredit);

  // Case C: Identical per-waybill keys on both T1 and T2 must NOT collide across waybills!
  await reconcileDouyinShippingBills(db, {
    bills: [{ trackingNo: "T1_AMT_35", totalCostFen: asFen(300), billKey: "amt:300#1" }],
    nowUtcMs: T0,
  });
  await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_AMT_35", totalCostFen: -300 as never, billKey: "amt:-300#1" },
      { trackingNo: "T2_AMT_35", totalCostFen: asFen(300), billKey: "amt:300#1" },
    ],
    nowUtcMs: T0 + 1000,
  });
  const shipAmt = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_sameamt"));
  assert.equal(shipAmt?.shippingCostFen, 300, "T2 +300 with same key must not collide with T1 +300");

  // Case D: Per-waybill negative net error on T1 (+300 then -500) must NOT be masked by T2 (+280)!
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_35_neg", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_35_neg", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "T2_NEG_35",
      voidedTrackingNos: ["T1_NEG_35"],
    })],
  ]);
  await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_NEG_35", totalCostFen: asFen(300), billKey: "T1_NEG_35|id:pre" },
      { trackingNo: "T2_NEG_35", totalCostFen: asFen(280), billKey: "T2_NEG_35|id:pre" },
    ],
    nowUtcMs: T0 + 1500,
  });
  await assert.rejects(
    () =>
      reconcileDouyinShippingBills(db, {
        bills: [{ trackingNo: "T1_NEG_35", totalCostFen: -500 as never, billKey: "T1_NEG_35|id:bad_neg" }],
        nowUtcMs: T0 + 2000,
      }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_neg")))?.shippingCostFen, 580);
});

test("PR-03 #35 regression: pre-PR-03 legacy csv:<trackingNo>| and unprefixed csv:id: shipments attribute T1 legacy balance properly after reship", async () => {
  const db = new InMemoryDb();
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_35_leg_csv", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_35_leg_csv", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "T2_NEW_LEG1",
      voidedTrackingNos: ["T1_OLD_LEG1"],
      shippingCostFen: asFen(300),
      reconciledWaybillNetFen: 300,
      shipFeeLedgerNetFen: asFen(300),
      shipFeeLedgerSeq: 1,
      reconciledBillKeys: ["csv:T1_OLD_LEG1|配送费（预扣）||300#1"],
      reconciledBillAmountsByKey: { "csv:T1_OLD_LEG1|配送费（预扣）||300#1": 300 },
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_35_leg_id", { channel: "douyin_online", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_35_leg_id", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "T2_NEW_LEG2",
      voidedTrackingNos: ["T1_OLD_LEG2"],
      shippingCostFen: asFen(300),
      reconciledWaybillNetFen: 300,
      shipFeeLedgerNetFen: asFen(300),
      shipFeeLedgerSeq: 1,
      reconciledBillKeys: ["csv:id:legacy_pre_1"],
      reconciledBillAmountsByKey: { "id:legacy_pre_1": 300 },
    })],
  ]);

  const resCsv = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_OLD_LEG1", totalCostFen: -300 as never, billKey: "csv:T1_OLD_LEG1|配送费（冲销）|2026-12-14 10:30:00|-300#1" },
      { trackingNo: "T2_NEW_LEG1", totalCostFen: asFen(280), billKey: "csv:T2_NEW_LEG1|配送费（预扣）|2026-12-14 10:35:00|280#1" },
    ],
    nowUtcMs: T0,
  });
  assert.deepEqual(resCsv.skippedOrphanReversalTrackingNos, []);
  assert.deepEqual(resCsv.notFoundTrackingNos, []);
  assert.deepEqual(resCsv.negativeNetTrackingNos, []);
  const ship1 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_leg_csv"));
  assert.equal(ship1?.shippingCostFen, 280);
  assert.equal(ship1?.reconciledWaybillNetFen, 280);
  assert.equal(ship1?.shipFeeLedgerNetFen, 280);
  assert.equal(ship1?.reconciledBillAmountsByKey?.["wb:T1_OLD_LEG1"], 0);
  assert.equal(ship1?.reconciledBillAmountsByKey?.["wb:T2_NEW_LEG1"], 280);

  const resId = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T1_OLD_LEG2", totalCostFen: -300 as never, billKey: "csv:id:legacy_rev_1" },
      { trackingNo: "T2_NEW_LEG2", totalCostFen: asFen(280), billKey: "csv:id:legacy_pre_2" },
    ],
    nowUtcMs: T0 + 1000,
  });
  assert.deepEqual(resId.skippedOrphanReversalTrackingNos, []);
  assert.deepEqual(resId.notFoundTrackingNos, []);
  assert.deepEqual(resId.negativeNetTrackingNos, []);
  const ship2 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_35_leg_id"));
  assert.equal(ship2?.shippingCostFen, 280);
  assert.equal(ship2?.reconciledWaybillNetFen, 280);
  assert.equal(ship2?.shipFeeLedgerNetFen, 280);
  assert.equal(ship2?.reconciledBillAmountsByKey?.["wb:T1_OLD_LEG2"], 0);
  assert.equal(ship2?.reconciledBillAmountsByKey?.["wb:T2_NEW_LEG2"], 280);
});

test("PR-11b (douyin): old voided pickup adoption keeps active/voided disjoint, blocks superseded T2, counts completedOrderCount strictly once, and voided bills never regress terminal status", async () => {
  const db = new InMemoryDb();
  const w = mkWeaver("usr_w_11b_dy", {
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    completedOrderCount: 0,
    qcTier: "required",
  });
  const extId = "6960000000000011001";
  await putMany(db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDERS, mkOrder("ord_11b_dy", { channel: "douyin_online", externalOrderId: extId, status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_11b_dy", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
      status: "ready_to_ship", assignedWeaverId: w._id, orderIds: ["ord_11b_dy"], externalOrderIds: [extId],
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, {
      _id: externalOrderIndexId("douyin_online", extId), orderId: "ord_11b_dy" as never, packageId: asPackageId("pkg_11b_dy"), createdAt: T0,
    }],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_11b_dy", {
      fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "T1_DY_11B", carrierCode: "yunda", pickupScheduledAt: T0 - HOUR_MS,
    })],
  ]);

  // 1) Reship T1 -> T2 moves T1 into voidedTrackingNos
  await recordAutoReshipOutcome(db, {
    packageId: "pkg_11b_dy", failedCarrierCode: "yunda", newTrackingNo: "T2_DY_11B", newCarrierCode: "zto", nowUtcMs: T0,
  });

  // 2) Non-pickup / signedAt-only row on voided T1 is ignored; completedOrderCount stays 0
  await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extId, trackingNo: "T1_DY_11B", carrierCode: "yunda", signedAtMs: T0 + 100 }],
    nowUtcMs: T0 + 100,
  });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_11b_dy")))?.status, "ready_to_ship");
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, w._id))?.completedOrderCount, 0);

  // 3) Genuine physical pickup on old T1 before T2 pickup adopts T1 cleanly, moves T2 into voidedTrackingNos (disjoint from T1), and counts completedOrderCount ONCE
  const rPickOld = await importDouyinLogisticsCsv(db, {
    rows: [
      { externalOrderId: extId, trackingNo: "T1_DY_11B", carrierCode: "yunda", pickedUpAtMs: T0 + 200 },
      { externalOrderId: extId, trackingNo: "T1_DY_11B", carrierCode: "yunda", pickedUpAtMs: T0 + 200 },
    ],
    nowUtcMs: T0 + 250,
  });
  assert.equal(rPickOld.shippedUpdated, 1);
  const shipAfterAdopt = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_dy"));
  assert.equal(shipAfterAdopt?.status, "in_transit");
  assert.equal(shipAfterAdopt?.trackingNo, "T1_DY_11B");
  assert.deepEqual(shipAfterAdopt?.voidedTrackingNos, ["T2_DY_11B"]);
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, w._id))?.completedOrderCount, 1);

  // 4) Superseded T2 late pickup/sign row is ignored; active T1 advances to signed without double-counting; out-of-order pickup never regresses signed
  await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extId, trackingNo: "T2_DY_11B", carrierCode: "zto", pickedUpAtMs: T0 + 300, signedAtMs: T0 + 400 }],
    nowUtcMs: T0 + 450,
  });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_11b_dy")))?.status, "shipped");
  const rSign = await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extId, trackingNo: "T1_DY_11B", carrierCode: "yunda", pickedUpAtMs: T0 + 200, signedAtMs: T0 + 500 }],
    nowUtcMs: T0 + 550,
  });
  assert.equal(rSign.signedUpdated, 1);
  await importDouyinLogisticsCsv(db, {
    rows: [{ externalOrderId: extId, trackingNo: "T1_DY_11B", carrierCode: "yunda", pickedUpAtMs: T0 + 200 }],
    nowUtcMs: T0 + 600,
  });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_11b_dy")))?.status, "signed");
  assert.equal((await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_dy")))?.status, "signed");
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, w._id))?.completedOrderCount, 1);

  // 5) Reconciling shipping bills on BOTH voided T2 (+300/-300) and active T1 (+260) never regresses signed status or active trackingNo or completedOrderCount
  const rBill = await reconcileDouyinShippingBills(db, {
    bills: [
      { trackingNo: "T2_DY_11B", totalCostFen: asFen(300), billKey: "T2_DY_11B|id:pre11b" },
      { trackingNo: "T2_DY_11B", totalCostFen: -300 as never, billKey: "T2_DY_11B|id:rev11b" },
      { trackingNo: "T1_DY_11B", totalCostFen: asFen(260), billKey: "T1_DY_11B|id:act11b" },
    ],
    nowUtcMs: T0 + 700,
  });
  assert.equal(rBill.updatedCount, 1);
  const shipAfterBill = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_11b_dy"));
  const pkgAfterBill = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_11b_dy"));
  assert.equal(shipAfterBill?.status, "signed");
  assert.equal(shipAfterBill?.trackingNo, "T1_DY_11B");
  assert.equal(shipAfterBill?.shippingCostFen, 260);
  assert.equal(pkgAfterBill?.status, "signed");
  assert.equal((await db.get<UserDoc>(COLLECTIONS.USERS, w._id))?.completedOrderCount, 1);
});

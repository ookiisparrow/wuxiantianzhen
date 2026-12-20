import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, DAY_MS, HOUR_MS, ZERO_FEN, asFen, asOrderId, asPackageId, asSettlementBatchId, asSkuCode, asUserId,
  type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc,
  type SettlementBatchDoc, type ShipmentDoc, type StyleDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, asBagStickerBatchId, asPatternId,
} from "@wxtz/shared";
import {
  InMemoryDb, bagStickerId, commitDouyinImport, confirmDouyinPickupCancelled, createMockExternalPorts,
  createSettlementBatchAndExportBankCsv, dispatchCloudAction, encryptBankCardV2, externalOrderIndexId,
  getDoudianCopilotStateSnapshot, holdPackageByAdmin, releaseAftersaleHold, releaseManualHoldPackage,
  runDailyDueAndStockAlerts, runSystemHealthCheck, sealAndSubmitShipment, shipmentId, submitFinishedWork,
  weaverAccountId,
} from "../index.ts";
import { putMany, seedDoc, type LooseIds } from "./_helpers.ts";

const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);

const mkStyle = (skuCode = "SKU-001"): StyleDoc => ({
  _id: asSkuCode(skuCode),
  name: "测试手作挂件",
  riskClass: "core",
  standardMin: 60,
  patternId: asPatternId("pat_1"),
  yarnBom: [],
  wasteRateBp: 1000,
  extraAccessoryCostFen: ZERO_FEN,
  materialCostFen: asFen(500),
  craftFeeFen: asFen(2000),
  yarnPoolAccrualFen: asFen(600),
  weaverShipShareFen: ZERO_FEN,
  ownerType: "platform",
  qcOwner: "reviewer_or_admin",
  royaltyFen: ZERO_FEN,
  creatorQcFeeFen: ZERO_FEN,
  trafficCommissionBp: 0,
  status: "active",
  requiresEnrollment: false,
});

const mkWeaver = (id = "usr_w1", o: Partial<UserDoc> = {}): UserDoc => ({
  _id: asUserId(id),
  phone: `1380013${id.slice(-4).padStart(4, "0")}`,
  roles: ["weaver"],
  tags: [],
  verifyLevel: "full",
  weaverNo: "ZJ26101",
  realName: "张织女",
  nickname: "张织女",
  funnelStage: "approved",
  acceptingOrders: true,
  acceptsTrial: false,
  restDays: [],
  pool: "live",
  doudianShopId: "D1",
  doudianAddrSyncState: "synced",
  doudianAddressAlias: "D1-ZJ26101-张织女",
  shippingMode: "auto_pickup",
  dailyCapacityMin: 240,
  speedFactor: 1,
  stockQuota: {},
  creditScore: 100,
  consecutiveTimeouts: 0,
  exitStatus: "active",
  createdAt: T0,
  updatedAt: T0,
  ...o,
});

const mkPkg = (id: string, o: Partial<LooseIds<OrderPackageDoc>> = {}): OrderPackageDoc => ({
  _id: asPackageId(id),
  channel: "douyin_online",
  doudianShopId: "D1",
  poolTarget: "live",
  orderIds: [asOrderId(`ord_${id}`)],
  externalOrderIds: [`EXT_${id}`],
  buyerProvince: "浙江省",
  buyerCity: "杭州市",
  itemsSnapshot: [
    {
      skuCode: asSkuCode("SKU-001"),
      qty: 1,
      standardMin: 60,
      yarnBomSnapshot: [],
      materialCostFen: asFen(500),
      craftFeeFen: asFen(2000),
      yarnPoolAccrualFen: asFen(600),
      weaverShipShareFen: ZERO_FEN,
      saleType: "made_to_order",
    },
  ],
  totalMin: 60,
  status: "making",
  assignedWeaverId: asUserId("usr_w1"),
  acceptedAt: T0 - 2 * HOUR_MS,
  queueSeq: 1,
  isReadyStockReuse: false,
  attemptCount: 1,
  reviewMode: "required",
  dispatchableAt: T0 - 3 * HOUR_MS,
  dueAt: T0 + 48 * HOUR_MS,
  version: 1,
  updatedAt: T0,
  ...(o as Partial<OrderPackageDoc>),
});

async function runFiveMinuteWatchdog(db: InMemoryDb, nowUtcMs: number) {
  const res = await dispatchCloudAction(
    {
      db,
      ports: createMockExternalPorts(),
      invocationSource: "timer",
      envStage: "prod",
      adminJwtSecret: "test-jwt-secret-1234567890",
      adminPasscode: "TestPass#2026",
      nowUtcMs,
    },
    "cron.fiveMinuteWatchdog",
    {},
  );
  assert.equal(res.ok, true);
  return res.data as Record<string, unknown>;
}

test("L2-01: holdPackageByAdmin + releaseManualHoldPackage returns photo_review with no open review to making so weaver can resubmit", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w1"));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_l201", { status: "making" }));

  const sub = await submitFinishedWork(db, {
    packageId: asPackageId("pkg_l201"),
    weaverId: "usr_w1",
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "s1" },
    imageHashes: ["h1", "h2"],
    nowUtcMs: T0,
  });
  assert.equal(sub.nextStatus, "photo_review");

  await holdPackageByAdmin(db, {
    packageId: asPackageId("pkg_l201"),
    reason: "临时核对定制文字",
    operatorId: "admin_1",
    nowUtcMs: T0 + 60_000,
  });

  const rel = await releaseManualHoldPackage(db, {
    packageId: asPackageId("pkg_l201"),
    adminUserId: "admin_1",
    nowUtcMs: T0 + 120_000,
  });
  assert.equal(rel.package.status, "making");

  const resub = await submitFinishedWork(db, {
    packageId: asPackageId("pkg_l201"),
    weaverId: "usr_w1",
    photoSlots: { frontOnScaleCard: "f2", sidePlumpness: "s2" },
    imageHashes: ["h3", "h4"],
    nowUtcMs: T0 + 180_000,
  });
  assert.equal(resub.nextStatus, "photo_review");
  assert.ok(resub.reviewId);
});

test("L2-04 & L8-09: aged pending_review/cancel_pickup_pending raise critical tickets; pending-only pickup cancel then withdraw auto-restores awaiting_seal", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("SKU-001"));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w1"));

  const ord1: OrderDoc = {
    _id: asOrderId("ord_p1"), channel: "douyin_online", doudianShopId: "D1", externalOrderId: "EXT_P1",
    skuCode: asSkuCode("SKU-001"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, status: "paid",
    paidAt: T0 - DAY_MS, createdAt: T0 - DAY_MS, updatedAt: T0 - DAY_MS,
  };
  await db.insert(COLLECTIONS.ORDERS, ord1);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p1", {
    orderIds: ["ord_p1"], externalOrderIds: ["EXT_P1"], status: "confirming", dueAt: T0 + 10 * DAY_MS,
  }));
  await seedDoc(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", "EXT_P1"), orderId: "ord_p1", packageId: "pkg_p1", createdAt: T0 - DAY_MS,
  } as ExternalOrderIndexDoc);

  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "EXT_P1", refundStatus: "refunding", stage: "pending_review", reason: "买家申请退款待审" }],
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });

  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cancel_aged", {
    status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", aftersaleRequestedAt: T0 - 3 * HOUR_MS,
    dueAt: T0 + 5 * DAY_MS,
  }));

  await runFiveMinuteWatchdog(db, T0 + 13 * HOUR_MS);
  const tickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, () => true);
  assert.ok(
    tickets.some((t) => t.relatedId === "pkg_p1" && t.alertSeverity === "critical"),
    "Aged pending_review package must raise critical alert ticket",
  );
  assert.ok(
    tickets.some((t) => t.relatedId === "pkg_cancel_aged" && t.alertSeverity === "critical"),
    "Aged cancel_pickup_pending package must raise critical alert ticket",
  );

  // Pending-only pickup cancel -> buyer withdraws -> auto-restores awaiting_seal (not stranded in manual_hold)
  const ord2: OrderDoc = { ...ord1, _id: asOrderId("ord_p2"), externalOrderId: "EXT_P2" };
  await db.insert(COLLECTIONS.ORDERS, ord2);
  await seedDoc(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, {
    _id: externalOrderIndexId("douyin_online", "EXT_P2"), orderId: "ord_p2", packageId: "pkg_p2", createdAt: T0 - DAY_MS,
  } as ExternalOrderIndexDoc);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p2", {
    orderIds: ["ord_p2"], externalOrderIds: ["EXT_P2"], status: "ready_to_ship", bagQrCode: "BAG_P2",
    aftersaleState: "cancel_pickup_pending", pendingAftersaleOrderIds: ["EXT_P2"],
    orderAftersaleMap: { EXT_P2: "pending_review" }, aftersaleOrderIds: ["EXT_P2"],
    dueAt: T0 + 12 * HOUR_MS,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_p2"), packageId: "pkg_p2", fulfillMode: "douyin_online", trackingNo: "YT9999999999",
    status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);

  await confirmDouyinPickupCancelled(db, { packageId: "pkg_p2", outcome: "cancelled", adminUserId: "admin_1", nowUtcMs: T0 + 1000 });
  const p2Held = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p2"));
  assert.equal(p2Held?.status, "manual_hold");
  assert.equal(p2Held?.preHoldStatus, "awaiting_seal");

  await commitDouyinImport(db, {
    orderRows: [], refundRows: [], closedRefundExternalIds: ["EXT_P2"], dispatchableAtMs: T0 + 2000, nowUtcMs: T0 + 2000,
  });
  const p2AfterWithdraw = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p2"));
  assert.equal(p2AfterWithdraw?.aftersaleState, undefined);
  assert.equal(p2AfterWithdraw?.status, "awaiting_seal");
});

test("L2-05: aged shipped package (>10 days) raises critical alert ticket via fiveMinuteWatchdog without auto-confirming", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_self", { pool: "mp", shippingMode: "self_dropoff", doudianAddrSyncState: undefined }));
  await db.insert(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG_SELF_A2"), code: "BAG_SELF_A2", batchId: asBagStickerBatchId("b1"), weaverId: asUserId("usr_self"), status: "unused", version: 1,
  });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_self_a2", {
    channel: "mp_wechat", poolTarget: "mp", doudianShopId: undefined,
    orderIds: ["ord_self_a2"], externalOrderIds: [], buyerUserId: "usr_b1",
    status: "awaiting_seal", assignedWeaverId: "usr_self", queueSeq: undefined,
  }));

  const sealRes = await sealAndSubmitShipment(db, {
    packageId: "pkg_self_a2", weaverId: "usr_self", bagStickerCode: "BAG_SELF_A2",
    sealedPhotoFileId: "seal_img_1", selfDropoffTrackingNo: "SF1088888888888", selfDropoffCarrierCode: "sf",
    standardSelfShipReimbFen: asFen(800), nowUtcMs: T0,
  });
  assert.equal(sealRes.status, "shipped");

  // At day 9: no stale-shipped delivery alert yet
  await runFiveMinuteWatchdog(db, T0 + 9 * DAY_MS);
  const ticketsDay9 = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_self_a2" && /未签收/.test(t.content));
  assert.equal(ticketsDay9.length, 0);

  // At day 11: self-ship auto-confirms under D9a (M3-03) while non-self-ship aged shipped raises critical alert without auto-confirming
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_kd_a2", {
      channel: "mp_wechat", poolTarget: "mp", doudianShopId: undefined,
      orderIds: ["ord_kd_a2"], externalOrderIds: [], buyerUserId: "usr_b1",
      status: "shipped", assignedWeaverId: "usr_self", shippedAt: T0, updatedAt: T0,
    })],
    [COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_kd_a2"), packageId: "pkg_kd_a2", fulfillMode: "kuaidi100_pickup",
      trackingNo: "SF1099999999999", carrierCode: "shunfeng", pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0,
    } as ShipmentDoc],
  ]);
  await runFiveMinuteWatchdog(db, T0 + 11 * DAY_MS);
  const ticketsDay11 = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_kd_a2" && /未签收/.test(t.content));
  assert.equal(ticketsDay11.length, 1);
  assert.equal(ticketsDay11[0]?.alertSeverity, "critical");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_kd_a2")))?.status, "shipped");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_self_a2")))?.status, "signed");
});

test("L2-07: getDoudianCopilotStateSnapshot includes manual_hold + pickup_scheduled in urgentCancelShipments & pickupTrackingOrderIds", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w1"));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_cancel", {
    externalOrderIds: ["EXT_MH_1"], status: "manual_hold", aftersaleState: "cancel_pickup_pending",
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_mh_cancel"), packageId: "pkg_mh_cancel", fulfillMode: "douyin_online",
    trackingNo: "YT_MH_001", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);

  const snap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: T0 });
  assert.equal(snap.urgentCancelShipments.length, 1);
  assert.equal(snap.urgentCancelShipments[0]?.packageId, "pkg_mh_cancel");
  assert.equal(snap.pickupTrackingOrderIds.includes("EXT_MH_1"), true);
});

test("L2-08: partial split & pickup-cancel holds set preHoldStatus=awaiting_seal and releaseManualHoldPackage restores voided bags to awaiting_seal", async () => {
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.STYLES, mkStyle("SKU-001"));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w1"));

  // Path 1: partial refund on sealed ready_to_ship in douyinCsv.ts
  const ord1: OrderDoc = { _id: asOrderId("ord_s1"), channel: "douyin_online", doudianShopId: "D1", externalOrderId: "EXT_S1", skuCode: asSkuCode("SKU-001"), qty: 1, totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0 };
  const ord2: OrderDoc = { ...ord1, _id: asOrderId("ord_s2"), externalOrderId: "EXT_S2" };
  await db.insert(COLLECTIONS.ORDERS, ord1);
  await db.insert(COLLECTIONS.ORDERS, ord2);
  await seedDoc(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "EXT_S1"), orderId: "ord_s1", packageId: "pkg_split", createdAt: T0 } as ExternalOrderIndexDoc);
  await seedDoc(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "EXT_S2"), orderId: "ord_s2", packageId: "pkg_split", createdAt: T0 } as ExternalOrderIndexDoc);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_split", {
    orderIds: ["ord_s1", "ord_s2"], externalOrderIds: ["EXT_S1", "EXT_S2"],
    itemsSnapshot: [{ skuCode: asSkuCode("SKU-001"), qty: 2, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(600), weaverShipShareFen: ZERO_FEN, saleType: "made_to_order" }],
    totalMin: 120, status: "ready_to_ship", bagQrCode: "BAG_SP_1",
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, { _id: shipmentId("pkg_split"), packageId: "pkg_split", fulfillMode: "douyin_online", status: "ready_to_ship", pickupRetryCount: 0, version: 1, updatedAt: T0 } as ShipmentDoc);

  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "EXT_S1", refundStatus: "refunded", stage: "confirmed" }],
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 1000,
  });
  const heldSplit = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_split"));
  assert.equal(heldSplit?.status, "manual_hold");
  assert.equal(heldSplit?.preHoldStatus, "awaiting_seal");
  const relSplit = await releaseManualHoldPackage(db, { packageId: asPackageId("pkg_split"), adminUserId: "admin_1", nowUtcMs: T0 + 2000 });
  assert.equal(relSplit.package.status, "awaiting_seal");

  // Path 2: releaseAftersaleHold on ready_to_ship with cancelled shipment in buyerMall.ts
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_af", {
    status: "ready_to_ship", bagQrCode: "BAG_AF_1", aftersaleState: "pending_review",
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_rel_af"), packageId: "pkg_rel_af", fulfillMode: "douyin_online", status: "cancelled", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);
  const heldAf = await releaseAftersaleHold(db, { packageId: "pkg_rel_af", adminUserId: "admin_1", nowUtcMs: T0 + 3000 });
  assert.equal(heldAf.status, "manual_hold");
  assert.equal(heldAf.preHoldStatus, "awaiting_seal");
  const relAf = await releaseManualHoldPackage(db, { packageId: asPackageId("pkg_rel_af"), adminUserId: "admin_1", nowUtcMs: T0 + 4000 });
  assert.equal(relAf.package.status, "awaiting_seal");

  // Path 3: confirmDouyinPickupCancelled partial split surviving package in buyerMall.ts
  const ord3: OrderDoc = { ...ord1, _id: asOrderId("ord_s3"), externalOrderId: "EXT_S3" };
  const ord4: OrderDoc = { ...ord1, _id: asOrderId("ord_s4"), externalOrderId: "EXT_S4" };
  await db.insert(COLLECTIONS.ORDERS, ord3);
  await db.insert(COLLECTIONS.ORDERS, ord4);
  await seedDoc(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "EXT_S3"), orderId: "ord_s3", packageId: "pkg_split_pickup", createdAt: T0 } as ExternalOrderIndexDoc);
  await seedDoc(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: externalOrderIndexId("douyin_online", "EXT_S4"), orderId: "ord_s4", packageId: "pkg_split_pickup", createdAt: T0 } as ExternalOrderIndexDoc);
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_split_pickup", {
    orderIds: ["ord_s3", "ord_s4"], externalOrderIds: ["EXT_S3", "EXT_S4"],
    itemsSnapshot: [{ skuCode: asSkuCode("SKU-001"), qty: 2, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(600), weaverShipShareFen: ZERO_FEN, saleType: "made_to_order" }],
    totalMin: 120, status: "ready_to_ship", bagQrCode: "BAG_SP_2",
    aftersaleState: "cancel_pickup_pending", confirmedRefundOrderIds: ["EXT_S3"], orderAftersaleMap: { EXT_S3: "confirmed" }, aftersaleOrderIds: ["EXT_S3"],
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_split_pickup"), packageId: "pkg_split_pickup", fulfillMode: "douyin_online", trackingNo: "YT_SP_2", status: "pickup_scheduled", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);
  const splitPickupRes = await confirmDouyinPickupCancelled(db, { packageId: "pkg_split_pickup", outcome: "cancelled", adminUserId: "admin_1", nowUtcMs: T0 + 4500 });
  assert.equal(splitPickupRes.package.status, "manual_hold");
  assert.equal(splitPickupRes.package.preHoldStatus, "awaiting_seal");
  const relSplitPickup = await releaseManualHoldPackage(db, { packageId: asPackageId("pkg_split_pickup"), adminUserId: "admin_1", nowUtcMs: T0 + 4600 });
  assert.equal(relSplitPickup.package.status, "awaiting_seal");

  // Path 4: legacy manual_hold without preHoldStatus but with cancelled shipment (voided bag) -> awaiting_seal
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_legacy_void", {
    status: "manual_hold", preHoldStatus: undefined, bagQrCode: undefined,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_legacy_void"), packageId: "pkg_legacy_void", fulfillMode: "douyin_online", status: "cancelled", pickupRetryCount: 0, version: 1, updatedAt: T0,
  } as ShipmentDoc);
  const relLegacy = await releaseManualHoldPackage(db, { packageId: asPackageId("pkg_legacy_void"), adminUserId: "admin_1", nowUtcMs: T0 + 5000 });
  assert.equal(relLegacy.package.status, "awaiting_seal");
});

test("L2-09: stale exported/confirming SettlementBatchDoc (>24h) raises critical ticket and surfaces in runSystemHealthCheck", async () => {
  const db = new InMemoryDb();
  const secret = "test-secret-32-bytes-minimum-len!!";
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w1", {
    bankName: "招商银行", bankCardEncrypted: encryptBankCardV2("6225880100001234", secret).encrypted, bankCardLast4: "1234",
  }));
  await seedDoc(db, COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId("usr_w1"), userId: "usr_w1", depositFen: ZERO_FEN,
    payableBalanceFen: asFen(2000), yarnPoolBalanceFen: ZERO_FEN, version: 1, updatedAt: T0,
  } as WeaverAccountDoc);

  const b1 = await createSettlementBatchAndExportBankCsv(db, T0, secret);
  const batchDoc = await db.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(b1.batchId));
  assert.equal(batchDoc?.status, "exported");

  const t26h = T0 + 26 * HOUR_MS;
  await runFiveMinuteWatchdog(db, t26h);
  const tickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === b1.batchId);
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0]?.alertSeverity, "critical");

  const health = await runSystemHealthCheck(db, { nowUtcMs: t26h, currentMonthSalesFen: 0 });
  assert.equal(health.checks.manualBacklog.status, "yellow");
  assert.equal(JSON.stringify(health).includes(b1.batchId), true);
});

test("L8-06 & L3-11: manual_hold overdue/near-due included in dailyDueAndStockAlerts, alerts via watchdog, and turns manualBacklog yellow even for 1 item; stale needs_admin QC >12h also alerts and turns yellow", async () => {
  const db = new InMemoryDb();
  const now = Date.parse("2026-12-14T09:00:00+08:00");
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_held_overdue", {
    status: "manual_hold",
    dueAt: now - 2 * HOUR_MS,
    promisedShipDeadlineAt: now - 2 * HOUR_MS,
    updatedAt: now - 2 * DAY_MS,
  }));

  const daily = await runDailyDueAndStockAlerts(db, now);
  assert.equal(daily.nearDuePackageIds.includes("pkg_held_overdue"), true);

  const healthHold = await runSystemHealthCheck(db, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "prod" });
  assert.equal(healthHold.checks.manualBacklog.status, "yellow");
  assert.equal(healthHold.checks.manualBacklog.metrics.manualHoldCount, 1);

  await runFiveMinuteWatchdog(db, now);
  const holdTickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_held_overdue");
  assert.ok(holdTickets.some((t) => t.alertSeverity === "critical"));

  // Separate DB with only 1 stale needs_admin QC review (>12h)
  const dbQc = new InMemoryDb();
  await dbQc.insert(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_stale_1",
    scene: "shipment_qc",
    targetId: "pkg_qc_1",
    weaverId: "usr_w1",
    photoFileIds: ["f1"],
    imageHashes: ["h1"],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: now - 14 * HOUR_MS,
    voteCount: 0,
    status: "needs_admin",
    version: 2,
    createdAt: now - 16 * HOUR_MS,
  } as PhotoReviewDoc);

  const healthQc = await runSystemHealthCheck(dbQc, { nowUtcMs: now, currentMonthSalesFen: 0, envStage: "prod" });
  assert.equal(healthQc.checks.manualBacklog.status, "yellow");

  await runFiveMinuteWatchdog(dbQc, now);
  const qcTickets = await dbQc.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_qc_1");
  assert.ok(qcTickets.some((t) => t.alertSeverity === "critical"));
});

test("L8-07: overdue pickup_scheduled shipments (reship exhausted, confirm_once mode, general overdue, mp_wechat kuaidi100) raise critical tickets via fiveMinuteWatchdog", async () => {
  const db = new InMemoryDb();
  const now = Date.parse("2026-12-14T16:00:00+08:00");
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w1"));

  // Case 1: Douyin reship exhausted (autoReshipCount >= 1) after 7h
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_reship_exhausted", {
    status: "ready_to_ship", dueAt: now + 2 * DAY_MS, promisedShipDeadlineAt: now + 2 * DAY_MS,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_reship_exhausted"), packageId: "pkg_reship_exhausted", fulfillMode: "douyin_online",
    status: "pickup_scheduled", trackingNo: "YT9998887776661", carrierCode: "yuantong",
    pickupScheduledAt: now - 7 * HOUR_MS, autoReshipCount: 1, pickupRetryCount: 0, version: 1, updatedAt: now - 7 * HOUR_MS,
  } as ShipmentDoc);

  // Case 2: mp_wechat kuaidi100_pickup overdue 7h
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mp_kd100", {
    channel: "mp_wechat", poolTarget: "mp", doudianShopId: undefined,
    status: "ready_to_ship", dueAt: now + 2 * DAY_MS,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_mp_kd100"), packageId: "pkg_mp_kd100", fulfillMode: "kuaidi100_pickup",
    status: "pickup_scheduled", trackingNo: "KD100999888", carrierCode: "zhongtong",
    pickupScheduledAt: now - 7 * HOUR_MS, pickupRetryCount: 0, version: 1, updatedAt: now - 7 * HOUR_MS,
  } as ShipmentDoc);

  // Case 3: Douyin confirm_once mode (autoReshipCount = 0) overdue 6.5h
  await db.put(COLLECTIONS.CONFIG, {
    _id: "workstationHeartbeat",
    value: { shopId: "D1", autopilotEnabled: true, autopilotMode: "confirm_once", lastHeartbeatAt: now - 60_000 },
    updatedAt: now - 60_000,
  });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_confirm_once", {
    status: "ready_to_ship", dueAt: now + 2 * DAY_MS, promisedShipDeadlineAt: now + 2 * DAY_MS,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_confirm_once"), packageId: "pkg_confirm_once", fulfillMode: "douyin_online",
    status: "pickup_scheduled", trackingNo: "YD777666555", carrierCode: "yunda",
    pickupScheduledAt: now - 6.5 * HOUR_MS, autoReshipCount: 0, pickupRetryCount: 0, version: 1, updatedAt: now - 6.5 * HOUR_MS,
  } as ShipmentDoc);

  await runFiveMinuteWatchdog(db, now);
  const tickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, () => true);
  for (const pkgId of ["pkg_reship_exhausted", "pkg_mp_kd100", "pkg_confirm_once"]) {
    assert.ok(
      tickets.some((t) => t.relatedId === pkgId && t.alertSeverity === "critical"),
      `Expected critical alert ticket for overdue pickup_scheduled package ${pkgId}`,
    );
  }

  // Case 4: General overdue (>8h) in full_auto when auto-reship didn't run
  const dbGeneral = new InMemoryDb();
  await dbGeneral.put(COLLECTIONS.CONFIG, {
    _id: "workstationHeartbeat",
    value: { shopId: "D1", autopilotEnabled: true, autopilotMode: "full_auto", lastHeartbeatAt: now - 60_000 },
    updatedAt: now - 60_000,
  });
  await seedDoc(dbGeneral, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_general_overdue", {
    status: "ready_to_ship", dueAt: now + 2 * DAY_MS, promisedShipDeadlineAt: now + 2 * DAY_MS,
  }));
  await dbGeneral.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_general_overdue"), packageId: "pkg_general_overdue", fulfillMode: "douyin_online",
    status: "pickup_scheduled", trackingNo: "ZT111222333", carrierCode: "zhongtong",
    pickupScheduledAt: now - 9 * HOUR_MS, autoReshipCount: 0, pickupRetryCount: 0, version: 1, updatedAt: now - 9 * HOUR_MS,
  } as ShipmentDoc);
  await runFiveMinuteWatchdog(dbGeneral, now);
  const generalTickets = await dbGeneral.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_general_overdue");
  assert.ok(generalTickets.some((t) => t.alertSeverity === "critical"));
});

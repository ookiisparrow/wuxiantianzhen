import assert from "node:assert/strict";
import test from "node:test";
import { COLLECTIONS, HOUR_MS, asFen, asPackageId, asPhotoReviewId, asShipmentId, asTicketId, type PhotoReviewDoc, asSkuCode, asTrackingNo } from "@wxtz/shared";
import {
  InMemoryDb,
  dispatchPoolTick,
  getDoudianCopilotStateSnapshot,
  isWithinDispatchWindowCst,
  listPendingReviewsForReviewer,
  submitFinishedWork,
  sweepPhotoReviewSla,
  upsertReviewerAccount,
} from "../index.ts";
import { mkPkg, mkWeaver, seedDoc } from "./_helpers.ts";

test("L5-01 (cloud): 15:30 CST shipment does not trigger overnight auto-reship at 21:30/09:30 CST and triggers after 6 pickup business hours at 12:30 CST next day", async () => {
  const db = new InMemoryDb();
  const booked1530 = Date.parse("2026-12-14T15:30:00+08:00");
  const evening2130 = Date.parse("2026-12-14T21:30:00+08:00");
  const nextMorning0930 = Date.parse("2026-12-15T09:30:00+08:00");
  const nextNoon1229 = Date.parse("2026-12-15T12:29:00+08:00");
  const nextNoon1230 = Date.parse("2026-12-15T12:30:00+08:00");

  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_l501", {
    pool: "live",
    shippingMode: "auto_pickup",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26101-张阿姨",
    weaverNo: "ZJ26101",
    createdAt: booked1530,
    updatedAt: booked1530,
  }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_1530", {
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    externalOrderIds: ["6900000000000000001"],
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_l501",
    dispatchableAt: booked1530,
    dueAt: booked1530 + 72 * HOUR_MS,
    promisedShipDeadlineAt: booked1530 + 48 * HOUR_MS,
    updatedAt: booked1530,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: asShipmentId("shp_pkg_1530"),
    packageId: asPackageId("pkg_1530"),
    fulfillMode: "douyin_online",
    trackingNo: asTrackingNo("758000111222"),
    carrierCode: "zhongtong",
    pickupScheduledAt: booked1530,
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 1,
    updatedAt: booked1530,
  });

  assert.equal((await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: evening2130 })).autoReshipTasks.length, 0);
  assert.equal((await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: nextMorning0930 })).autoReshipTasks.length, 0);
  assert.equal((await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: nextNoon1229 })).autoReshipTasks.length, 0);

  const overdueSnap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: nextNoon1230 });
  assert.equal(overdueSnap.autoReshipTasks.length, 1);
  assert.equal(overdueSnap.autoReshipTasks[0]!.packageId, "pkg_1530");
  assert.equal(overdueSnap.autoReshipTasks[0]!.failedCarrierCode, "zhongtong");

  const booked1030 = Date.parse("2026-12-14T10:30:00+08:00");
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_1030", {
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    externalOrderIds: ["6900000000000000002"],
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_l501",
    dispatchableAt: booked1030,
    dueAt: booked1030 + 72 * HOUR_MS,
    promisedShipDeadlineAt: booked1030 + 48 * HOUR_MS,
    updatedAt: booked1030,
  }));
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: asShipmentId("shp_pkg_1030"),
    packageId: asPackageId("pkg_1030"),
    fulfillMode: "douyin_online",
    trackingNo: asTrackingNo("758000111333"),
    carrierCode: "yunda",
    pickupScheduledAt: booked1030,
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 1,
    updatedAt: booked1030,
  });

  const before6h = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: Date.parse("2026-12-14T16:29:00+08:00") });
  assert.equal(before6h.autoReshipTasks.filter((t) => t.packageId === "pkg_1030").length, 0);
  const at6h = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: Date.parse("2026-12-14T16:30:00+08:00") });
  assert.equal(at6h.autoReshipTasks.filter((t) => t.packageId === "pkg_1030").length, 1);
});

test("L5-05 (window): 21:00 CST dispatch window endpoint is inclusive and dispatchPoolTick dispatches at 21:00 CST", async () => {
  const t0759 = Date.parse("2026-12-14T07:59:00+08:00");
  const t0800 = Date.parse("2026-12-14T08:00:00+08:00");
  const t2100 = Date.parse("2026-12-14T21:00:00+08:00");
  const t210059 = Date.parse("2026-12-14T21:00:59+08:00");
  const t2101 = Date.parse("2026-12-14T21:01:00+08:00");

  assert.equal(isWithinDispatchWindowCst(t0759, "08:00", "21:00"), false);
  assert.equal(isWithinDispatchWindowCst(t0800, "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowCst(t2100, "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowCst(t210059, "08:00", "21:00"), true);
  assert.equal(isWithinDispatchWindowCst(t2101, "08:00", "21:00"), false);

  const db = new InMemoryDb();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_l505", {
    pool: "mp",
    acceptingOrders: true,
    dailyCapacityMin: 240,
    createdAt: t2100 - HOUR_MS,
    updatedAt: t2100 - HOUR_MS,
  }));
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_l505_2100", {
    channel: "mp_wechat",
    poolTarget: "mp",
    status: "waiting_dispatch",
    dispatchableAt: t2100 - 1000,
    dueAt: t2100 + 72 * HOUR_MS,
    totalMin: 30,
    updatedAt: t2100 - 1000,
  }));

  const tick2100 = await dispatchPoolTick(db, { nowUtcMs: t2100, dispatchWindow: { start: "08:00", end: "21:00" } });
  assert.equal(tick2100.outsideDispatchWindow, undefined);
  assert.equal(tick2100.dispatchedCount, 1);

  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_l505_2101", {
    channel: "mp_wechat",
    poolTarget: "mp",
    status: "waiting_dispatch",
    dispatchableAt: t2101 - 1000,
    dueAt: t2101 + 72 * HOUR_MS,
    totalMin: 30,
    updatedAt: t2101 - 1000,
  }));
  const tick2101 = await dispatchPoolTick(db, { nowUtcMs: t2101, dispatchWindow: { start: "08:00", end: "21:00" } });
  assert.equal(tick2101.outsideDispatchWindow, true);
  assert.equal(tick2101.dispatchedCount, 0);
});

test("L5-07: late-night QC submission at 22:30 CST uses awake-hour SLA so review stays pending overnight and visible at 08:00 CST", async () => {
  const db = new InMemoryDb();
  const t2230 = Date.parse("2026-12-14T22:30:00+08:00");
  const t0030 = Date.parse("2026-12-15T00:30:00+08:00");
  const t0800 = Date.parse("2026-12-15T08:00:00+08:00");
  const t0830 = Date.parse("2026-12-15T08:30:00+08:00");

  const rev = await upsertReviewerAccount(db, { username: "rev_l507", displayName: "审图小王", password: "password123", nowUtcMs: t2230 });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_l507_night", {
    channel: "douyin_online",
    doudianShopId: "D1",
    poolTarget: "live",
    externalOrderIds: ["6900000000000000099"],
    status: "making",
    assignedWeaverId: "usr_w_l507",
    queueSeq: 1,
    reviewMode: "required",
    dispatchableAt: t2230,
    dueAt: t2230 + 72 * HOUR_MS,
    itemsSnapshot: [{ skuCode: asSkuCode("SKU-1"), skuName: "挂件", qty: 1, standardMin: 30, yarnBomSnapshot: [], materialCostFen: asFen(100), craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), saleType: "made_to_order" }],
    updatedAt: t2230,
  }));

  const sub = await submitFinishedWork(db, {
    packageId: "pkg_l507_night",
    weaverId: "usr_w_l507",
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" },
    imageHashes: ["h_l507_1", "h_l507_2"],
    reviewSlaHours: 2,
    nowUtcMs: t2230,
  });
  assert.equal(sub.nextStatus, "photo_review");
  const reviewDoc = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(sub.reviewId!));
  assert.equal(reviewDoc?.slaDeadlineAt, t0830);

  const sweepOvernight = await sweepPhotoReviewSla(db, t0030);
  assert.equal(sweepOvernight.escalatedToAdmin, 0);
  assert.equal(await db.get(COLLECTIONS.TICKETS, asTicketId(`tkt_qc_sla_${sub.reviewId}`)), null);

  const listAt0800 = await listPendingReviewsForReviewer(db, { reviewerId: rev._id, nowUtcMs: t0800 });
  assert.equal(listAt0800.pendingReviews.length, 1);
  assert.equal(listAt0800.pendingReviews[0]!._id, sub.reviewId);

  const sweepAfterAwakeSla = await sweepPhotoReviewSla(db, t0830);
  assert.equal(sweepAfterAwakeSla.escalatedToAdmin, 1);
});

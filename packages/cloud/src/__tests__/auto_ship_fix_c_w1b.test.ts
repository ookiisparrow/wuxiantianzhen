import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, DAY_MS, HOUR_MS, MINUTE_MS, ERROR_CODES, AppError, REVIEW_REJECT_PART_TAGS, asFen, asPackageId, asTicketId,
  parseAlertWebhookResponse,
  type DispatchOfferDoc, type NotificationDoc, type OrderPackageDoc, type PhotoReviewDoc,
  type ShipmentDoc, type TicketDoc, type WeaverStockDoc, asOrderId, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb, atomicPatchStateDoc, commitDouyinImport, computeLiveSafeStockSnapshot, dispatchOfferId, dispatchPoolTick,
  getDoudianCopilotStateSnapshot, getHeadPatternForWeaver, listPendingReviewsForReviewer,
  reassignManualHoldPackage, releaseMakingOrderVoluntarily, respondDispatchOffer,
  sealAndSubmitShipment, shipmentId, submitFinishedWork, submitReviewerDecision,
  sweepOffersAndStalledPackages, sweepPhotoReviewSla, upsertReviewerAccount,
  weaverReportTrackingNo, weaverStockId, type DbAdapter,
} from "../index.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import {
  T0, createHarness, mkDyRow, mkOffer, mkOrder, mkPattern, mkPkg, mkProduct, mkReview,
  mkShipment, mkSnap, mkSticker, mkStock, mkStyle, mkWeaver, mkYarn, patchDoc, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

type AlertTicketDoc = TicketDoc & { alertSeverity?: "warn" | "critical"; pushedAt?: number };

test("S2-1 [BLOCKS]: pool with <5 eligible weavers all rejecting/timing-out escalates to manual_hold with critical ticket and notification", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_1a", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  const w2 = mkWeaver("usr_w_s2_1b", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  const wOtherShop = mkWeaver("usr_w_s2_1c", { pool: "live", doudianShopId: "D2", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.USERS, wOtherShop],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_deadlock", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      status: "waiting_dispatch", attemptCount: 0, totalMin: 90, dispatchableAt: T0, updatedAt: T0,
      externalOrderIds: ["DY_S2_1"],
    })],
  ]);

  await dispatchPoolTick(db, { nowUtcMs: T0 });
  const after1 = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_deadlock"));
  assert.equal(after1?.status, "offered");
  await respondDispatchOffer(db, { packageId: "pkg_s2_deadlock", weaverId: after1!.assignedWeaverId!, action: "reject", nowUtcMs: T0 + 1000 });

  await dispatchPoolTick(db, { nowUtcMs: T0 + 2000 });
  const after2 = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_deadlock"));
  assert.equal(after2?.status, "offered");
  await respondDispatchOffer(db, { packageId: "pkg_s2_deadlock", weaverId: after2!.assignedWeaverId!, action: "reject", nowUtcMs: T0 + 3000 });

  await dispatchPoolTick(db, { nowUtcMs: T0 + HOUR_MS });
  const held = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_deadlock"));
  assert.equal(held?.status, "manual_hold");

  const tkt = await db.get<AlertTicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dispatch_hold_pkg_s2_deadlock"));
  assert.ok(tkt);
  assert.equal(tkt.alertSeverity, "critical");
  const notices = await db.find<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, (n) => n.scene === "dispatch_manual_hold");
  assert.equal(notices.length, 1);
});

test("S2-2 [BLOCKS]: offer expiring while frozen by pending_review marks offer as cancelled, allowing innocent weaver to re-accept after unfreeze", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_2", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  await db.insert(COLLECTIONS.USERS, w1);

  await commitDouyinImport(db, {
    orderRows: [mkDyRow("DY_S2_FREEZE_01")],
    refundRows: [],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0,
  });
  await dispatchPoolTick(db, { nowUtcMs: T0 });
  const pkg = (await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true))[0]!;
  assert.equal(pkg.status, "offered");
  assert.equal(pkg.assignedWeaverId, w1._id);

  await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "DY_S2_FREEZE_01", refundStatus: "refunding", stage: "pending_review" }],
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 10 * MINUTE_MS,
  });

  await sweepOffersAndStalledPackages(db, T0 + 2 * HOUR_MS);
  const oldOffer = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkg._id, 1));
  assert.equal(oldOffer?.status, "cancelled");

  const unfreeze = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [],
    closedRefundExternalIds: ["DY_S2_FREEZE_01"],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0,
    nowUtcMs: T0 + 3 * HOUR_MS,
  });
  assert.equal(unfreeze.autoUnfrozenCount, 1);

  const tickAfterUnfreeze = await dispatchPoolTick(db, { nowUtcMs: T0 + 3 * HOUR_MS + 1000 });
  assert.equal(tickAfterUnfreeze.dispatchedCount, 1);
});

test("S2-3 [BLOCKS]: aftersale-frozen head package yields queueSeq=1 to healthy orders, rejected frozen QC does not jump head, and voluntary release blocks frozen packages", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_3", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const reviewer = await upsertReviewerAccount(db, { username: "rev_s2_3", displayName: "审核员S23", password: "password123", nowUtcMs: T0 });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDERS, mkOrder("ord_s2_3_head", { channel: "douyin_online", externalOrderId: "DY_S2_3_HEAD", status: "paid" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: "douyin_online:DY_S2_3_HEAD", orderId: "ord_s2_3_head", packageId: "pkg_s2_3_head", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_3_head", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_s2_3_head"], externalOrderIds: ["DY_S2_3_HEAD"],
      status: "making", assignedWeaverId: w1._id, queueSeq: 1, acceptedAt: T0 - 15 * HOUR_MS, lastProgressAt: T0 - 15 * HOUR_MS,
      aftersaleState: "pending_review", aftersaleOrderIds: ["DY_S2_3_HEAD"],
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_3_next", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_s2_3_next"], externalOrderIds: ["DY_S2_3_NEXT"],
      status: "making", assignedWeaverId: w1._id, queueSeq: 2, acceptedAt: T0 - 10 * HOUR_MS, lastProgressAt: T0 - 10 * HOUR_MS,
    })],
  ]);

  const patRes = await getHeadPatternForWeaver(db, { packageId: "pkg_s2_3_next", weaverId: w1._id, nowUtcMs: T0 + HOUR_MS });
  assert.ok(patRes.pattern);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_3_next")))?.queueSeq, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_3_head")))?.queueSeq, 2);

  await assert.rejects(
    () => releaseMakingOrderVoluntarily(db, { packageId: "pkg_s2_3_head", weaverId: w1._id, nowUtcMs: T0 + HOUR_MS }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_3_rej_frz", {
      channel: "douyin_online", poolTarget: "live", status: "photo_review", assignedWeaverId: w1._id,
      aftersaleState: "pending_review", aftersaleOrderIds: ["DY_S2_3_REJ"],
    })],
    [COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_s2_3_frz", {
      scene: "shipment_qc", targetId: "pkg_s2_3_rej_frz", weaverId: w1._id, status: "pending", createdAt: T0,
    })],
  ]);
  await submitReviewerDecision(db, {
    reviewId: "rev_s2_3_frz", reviewerId: reviewer._id, verdict: "reject", partTags: [REVIEW_REJECT_PART_TAGS[0]], dwellMs: 3000, nowUtcMs: T0 + 2 * HOUR_MS,
  });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_3_next")))?.queueSeq, 1);
  const rejFrzPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_3_rej_frz"));
  assert.ok((rejFrzPkg?.queueSeq ?? 0) > 1);

  await compactWeaverQueue(db, w1._id, T0 + 3 * HOUR_MS);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_3_next")))?.queueSeq, 1);
});

test("S2-4 [BLOCKS]: concurrent dispatchPoolTick calls serialize via config/dispatchTickLock and preserve capacity and maxOffers", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_4", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 60 });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_4_a", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      status: "waiting_dispatch", attemptCount: 0, totalMin: 150, dispatchableAt: T0, updatedAt: T0,
      promisedShipDeadlineAt: T0 + 48 * HOUR_MS,
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_4_b", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      status: "confirming", attemptCount: 0, totalMin: 150, dispatchableAt: T0 + HOUR_MS, updatedAt: T0,
      promisedShipDeadlineAt: T0 + 12 * HOUR_MS,
    })],
  ]);

  let releaseTickA!: () => void;
  const tickAGate = new Promise<void>((r) => { releaseTickA = r; });
  let tickAReadDone!: () => void;
  const tickAReadReady = new Promise<void>((r) => { tickAReadDone = r; });
  let gatedOnce = false;

  const dbForTickA: DbAdapter = {
    get: (c, id) => db.get(c, id),
    find: (c, p) => db.find(c, p),
    findWhere: (c, f, r, o) => db.findWhere(c, f, r, o),
    insert: (c, d) => db.insert(c, d),
    put: (c, d) => db.put(c, d),
    remove: (c, id) => db.remove(c, id),
    atomicUpdate: (c, id, g, m) => db.atomicUpdate(c, id, g, m),
    transaction: async (fn) => {
      if (!gatedOnce) {
        gatedOnce = true;
        tickAReadDone();
        await tickAGate;
      }
      return db.transaction(fn);
    },
  };

  const pA = dispatchPoolTick(dbForTickA, { nowUtcMs: T0, maxSimultaneousOffersPerWeaver: 1 });
  await tickAReadReady;

  await atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_4_b"), () => true, () => ({ dispatchableAt: 0 }));
  const resB = await dispatchPoolTick(db, { nowUtcMs: T0, maxSimultaneousOffersPerWeaver: 1 });
  releaseTickA();
  const resA = await pA;

  const offeredToW1 = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.assignedWeaverId === w1._id && p.status === "offered");
  const totalAssignedMin = offeredToW1.reduce((sum, p) => sum + p.totalMin, 0);
  assert.equal(resB.dispatchedCount, 0);
  assert.equal(resA.dispatchedCount, 1);
  assert.ok(totalAssignedMin <= 210 && offeredToW1.length <= 1);
});

test("S2-5a [BLOCKS]: exceedsPoolMax protects paid ready-stock packages and excludes short-term restDays from theoretical single-weaver ceiling", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0, skuCode: "SKU-BIG", styleOverrides: { standardMin: 300 } });
  const w1 = mkWeaver("usr_w_s2_5a", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 60 });
  const stkId = weaverStockId(w1._id, "SKU-BIG");
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.WEAVER_STOCK, mkStock(w1._id, "SKU-BIG", {
      availableQty: 0, reservedQty: 1,
      reservations: [{ orderId: asOrderId("ord_rs_big"), qty: 1, expireAt: T0 + 15 * MINUTE_MS, paid: true, packageId: asPackageId("pkg_rs_big") }],
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_busy_1", { channel: "douyin_online", poolTarget: "live", status: "offered", assignedWeaverId: w1._id, totalMin: 30 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_busy_2", { channel: "douyin_online", poolTarget: "live", status: "offered", assignedWeaverId: w1._id, totalMin: 30 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_busy_3", { channel: "douyin_online", poolTarget: "live", status: "offered", assignedWeaverId: w1._id, totalMin: 30 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rs_big", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      orderIds: ["ord_rs_big"], externalOrderIds: ["DY_RS_BIG"],
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("SKU-BIG"), standardMin: 300 })],
      totalMin: 300, status: "waiting_dispatch", attemptCount: 0,
      isReadyStockReuse: true, reservedStockDocId: stkId, dispatchableAt: T0, updatedAt: T0,
    })],
  ]);

  await dispatchPoolTick(db, { nowUtcMs: T0 });
  const afterPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_rs_big"));
  const afterStk = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stkId);
  assert.equal(afterPkg?.status, "waiting_dispatch");
  assert.equal(afterStk?.reservedQty, 1);

  const dbRest = new InMemoryDb();
  await seedCatalog(dbRest, { now: T0 });
  const wRest = mkWeaver("usr_w_s2_5a_rest", {
    pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240,
    restDays: ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"],
  });
  await putMany(dbRest, [
    [COLLECTIONS.USERS, wRest],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rest_wait", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      status: "waiting_dispatch", attemptCount: 0, totalMin: 400, dispatchableAt: T0, updatedAt: T0,
    })],
  ]);
  const restTick = await dispatchPoolTick(dbRest, { nowUtcMs: T0 });
  assert.equal(restTick.movedToManualHold, 0);
  assert.equal((await dbRest.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_rest_wait")))?.status, "waiting_dispatch");
});

test("S2-6 [BLOCKS]: weaverReportTrackingNo rejects unbooked douyin_online shipments and allows verification only after pickup_scheduled with trackingNo", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_6", {
    pool: "live", weaverNo: "ZJ26101", doudianShopId: "D1", doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26101-林芳",
  });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.BAG_STICKERS, mkSticker("BAG-S2-6", w1._id)],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_6", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      orderIds: ["ord_s2_6"], externalOrderIds: ["DY_S2_6"],
      status: "awaiting_seal", assignedWeaverId: w1._id,
    })],
  ]);

  await sealAndSubmitShipment(db, {
    packageId: "pkg_s2_6", weaverId: w1._id, bagStickerCode: "BAG-S2-6",
    sealedPhotoFileId: "cloud://seal_s2_6.jpg", nowUtcMs: Date.parse("2026-12-11T10:00:00+08:00"),
  });

  await assert.rejects(
    () => weaverReportTrackingNo(db, {
      packageId: "pkg_s2_6", weaverId: w1._id, trackingNo: "WRONG_BARCODE_12345",
      nowUtcMs: Date.parse("2026-12-11T10:05:00+08:00"),
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  const afterSnap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: Date.parse("2026-12-11T10:30:00+08:00") });
  assert.equal(afterSnap.readyDispatchGroups.length, 1);

  await patchDoc(db, COLLECTIONS.SHIPMENTS, shipmentId("pkg_s2_6"), (s) => ({
    ...s, status: "pickup_scheduled", trackingNo: "YT9998887776", version: s.version + 1,
  }));
  const okRes = await weaverReportTrackingNo(db, {
    packageId: "pkg_s2_6", weaverId: w1._id, trackingNo: "YT9998887776",
    nowUtcMs: Date.parse("2026-12-11T10:35:00+08:00"),
  });
  assert.equal(okRes.shipment.trackingNo, "YT9998887776");
  assert.ok(okRes.labelVerifiedAt > 0);
});

test("S2-7 [BLOCKS]: QC SLA escalation, duplicateFlag needs_admin, and 5-attempt manual_hold emit critical tickets pushed by watchdog with retry on failure", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_7", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const reviewer = await upsertReviewerAccount(h.db, { username: "rev_s2_7", displayName: "审核员A", password: "password123", nowUtcMs: T0 });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_7_qc", {
      channel: "douyin_online", poolTarget: "live", status: "photo_review", assignedWeaverId: w1._id,
    })],
    [COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_s2_7_overdue", {
      scene: "shipment_qc", targetId: "pkg_s2_7_qc", weaverId: w1._id,
      status: "pending", createdAt: T0, slaDeadlineAt: T0 + 2 * HOUR_MS, imageHashes: ["DUP_HASH_77"],
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_7_exh", {
      channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch",
      attemptCount: 5, dispatchableAt: T0, updatedAt: T0, externalOrderIds: ["DY_S2_7_EXH"],
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_7_dup", {
      channel: "douyin_online", poolTarget: "live", status: "making", assignedWeaverId: w1._id, queueSeq: 1,
    })],
  ]);

  const slaRes = await sweepPhotoReviewSla(h.db, T0 + 3 * HOUR_MS);
  assert.equal(slaRes.escalatedToAdmin, 1);
  const revPending = await listPendingReviewsForReviewer(h.db, { reviewerId: reviewer._id, nowUtcMs: T0 + 3 * HOUR_MS });
  assert.equal(revPending.pendingReviews.length, 1, "D4: normal >2h SLA keeps review open to reviewers while alerting admin");

  const dupRes = await submitFinishedWork(h.db, {
    packageId: "pkg_s2_7_dup", weaverId: w1._id,
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["DUP_HASH_77"], nowUtcMs: T0 + 3 * HOUR_MS,
  });
  assert.equal(dupRes.duplicateFlagged, true);

  const tickRes = await dispatchPoolTick(h.db, { nowUtcMs: T0 + 3 * HOUR_MS });
  assert.equal(tickRes.movedToManualHold, 1);

  const tickets = await h.db.find<AlertTicketDoc>(COLLECTIONS.TICKETS, (t) => t.alertSeverity === "critical");
  assert.equal(tickets.length, 3);
  const notices = await h.db.find<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, (n) => n.channel === "system_alert");
  assert.ok(notices.length >= 3);

  const origWebhook = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const origSimOnly = process.env.WXTZ_SIM_ONLY;
  const origFetch = globalThis.fetch;
  let calls = 0;
  process.env.WXTZ_ALERT_WEBHOOK_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/test-s27";
  delete process.env.WXTZ_SIM_ONLY;
  globalThis.fetch = (async () => {
    calls++;
    if (calls <= 3) return new Response(JSON.stringify({ code: 19024, msg: "keyword err" }), { status: 200 });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    const wd1 = await h.cron("cron.fiveMinuteWatchdog", {}, T0 + 3 * HOUR_MS + 5 * MINUTE_MS);
    assert.equal(wd1.criticalTicketAlerts.pushed, 0);
    assert.equal(wd1.criticalTicketAlerts.failed, 3);
    const unpushed = await h.db.find<AlertTicketDoc>(COLLECTIONS.TICKETS, (t) => t.alertSeverity === "critical" && !t.pushedAt);
    assert.equal(unpushed.length, 3);

    const wd2 = await h.cron("cron.fiveMinuteWatchdog", {}, T0 + 3 * HOUR_MS + 10 * MINUTE_MS);
    assert.equal(wd2.criticalTicketAlerts.pushed, 3);
    assert.equal(wd2.criticalTicketAlerts.failed, 0);
    const pushedAll = await h.db.find<AlertTicketDoc>(COLLECTIONS.TICKETS, (t) => t.alertSeverity === "critical" && typeof t.pushedAt === "number");
    assert.equal(pushedAll.length, 3);

    const wd3 = await h.cron("cron.fiveMinuteWatchdog", {}, T0 + 3 * HOUR_MS + 15 * MINUTE_MS);
    assert.equal(wd3.criticalTicketAlerts.scanned, 0);
  } finally {
    globalThis.fetch = origFetch;
    if (origWebhook === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = origWebhook;
    if (origSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = origSimOnly;
  }
});

test("S2-8 [BLOCKS]: reassignManualHoldPackage blocks aftersale-frozen packages both at entry and inside transaction", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_8", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_8_mh_frz", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      status: "manual_hold", attemptCount: 1, aftersaleState: "pending_review", aftersaleOrderIds: ["DY_MH_FRZ"],
    })],
  ]);

  await assert.rejects(
    () => reassignManualHoldPackage(db, { packageId: asPackageId("pkg_s2_8_mh_frz"), targetWeaverId: w1._id, nowUtcMs: T0 + HOUR_MS }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_8_mh_race", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
    status: "manual_hold", attemptCount: 1,
  }));
  let raced = false;
  const raceDb: DbAdapter = {
    get: (c, id) => db.get(c, id),
    find: (c, p) => db.find(c, p),
    findWhere: (c, f, r, o) => db.findWhere(c, f, r, o),
    insert: (c, d) => db.insert(c, d),
    put: (c, d) => db.put(c, d),
    remove: (c, id) => db.remove(c, id),
    atomicUpdate: (c, id, g, m) => db.atomicUpdate(c, id, g, m),
    transaction: async (fn) => {
      if (!raced) {
        raced = true;
        await atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_8_mh_race"), () => true, (cur) => ({
          aftersaleState: "pending_review" as const, version: cur.version + 1,
        }));
      }
      return db.transaction(fn);
    },
  };
  await assert.rejects(
    () => reassignManualHoldPackage(raceDb, { packageId: asPackageId("pkg_s2_8_mh_race"), targetWeaverId: w1._id, nowUtcMs: T0 + HOUR_MS }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
});

test("S2-9 [DEGRADES]: low-credit (<60) weaver does not pollute liveProvSet/liveRegionSet or maxZeroBacklogLive", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const wLowZj = mkWeaver("usr_w_s2_9_low", {
    pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", creditScore: 40, dailyCapacityMin: 600,
  });
  const wOkGd = mkWeaver("usr_w_s2_9_gd", {
    pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    regionCode: "south_central", cityQuotaKey: "广东省-广州市", creditScore: 100, dailyCapacityMin: 120,
  });
  await putMany(db, [
    [COLLECTIONS.USERS, wLowZj],
    [COLLECTIONS.USERS, wOkGd],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_9_zj", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      buyerProvince: "浙江省", buyerCity: "杭州市", regionProtectUntilAt: T0 + 2 * HOUR_MS,
      status: "waiting_dispatch", attemptCount: 0, totalMin: 90, dispatchableAt: T0, updatedAt: T0,
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_9_huge", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      buyerProvince: "广东省", buyerCity: "广州市",
      status: "waiting_dispatch", attemptCount: 0, totalMin: 1000, dispatchableAt: T0, updatedAt: T0,
    })],
  ]);

  await dispatchPoolTick(db, { nowUtcMs: T0 });
  const zjPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_9_zj"));
  const hugePkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_9_huge"));
  assert.equal(zjPkg?.status, "offered");
  assert.equal(zjPkg?.assignedWeaverId, wOkGd._id);
  assert.equal(hugePkg?.status, "manual_hold");
});

test("S2-10 [DEGRADES]: stall reclaim clears acceptedAt/lastProgressAt, excludes stalled weaver via timeout offer + alert, and non-stock dispatch clears stale reservedStockDocId", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w1 = mkWeaver("usr_w_s2_10a", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  const w2 = mkWeaver("usr_w_s2_10b", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240 });
  await putMany(db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s2_10_stall", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      status: "making", assignedWeaverId: w1._id, queueSeq: 1, attemptCount: 1,
      acceptedAt: T0, lastProgressAt: T0, dispatchableAt: T0, updatedAt: T0,
      reservedStockDocId: "stale_stock_doc_id",
    })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId("pkg_s2_10_stall", 1), "pkg_s2_10_stall", w1._id, { status: "accepted" })],
  ]);

  await sweepOffersAndStalledPackages(db, T0 + 25 * HOUR_MS);
  await sweepOffersAndStalledPackages(db, T0 + 40 * HOUR_MS);
  const reclaimed = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_10_stall"));
  assert.equal(reclaimed?.status, "waiting_dispatch");
  assert.equal(reclaimed?.acceptedAt, undefined);
  assert.equal(reclaimed?.lastProgressAt, undefined);
  const oldOffer = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId("pkg_s2_10_stall", 1));
  assert.equal(oldOffer?.status, "timeout");
  const notices = await db.find<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, (n) => n.scene === "making_stall_reclaimed");
  assert.equal(notices.length, 1);

  await dispatchPoolTick(db, { nowUtcMs: T0 + 41 * HOUR_MS });
  const redispatched = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s2_10_stall"));
  assert.equal(redispatched?.status, "offered");
  assert.equal(redispatched?.assignedWeaverId, w2._id);
  assert.equal(redispatched?.reservedStockDocId, undefined);
});

test("S5-5 [BLOCKS] & S5-6 [DEGRADES]: watchdog retries outage alert when external channel fails and validates webhook JSON business codes", async () => {
  assert.deepEqual(parseAlertWebhookResponse("https://open.feishu.cn/open-apis/bot/v2/hook/k", 200, JSON.stringify({ code: 0 })), { ok: true });
  assert.equal(parseAlertWebhookResponse("https://open.feishu.cn/open-apis/bot/v2/hook/k", 200, JSON.stringify({ code: 19024, msg: "Key Words Not Found" })).ok, false);
  assert.equal(parseAlertWebhookResponse("https://open.feishu.cn/open-apis/bot/v2/hook/k", 200, JSON.stringify({ StatusCode: 19001 })).ok, false);
  assert.equal(parseAlertWebhookResponse("https://oapi.dingtalk.com/robot/send?access_token=x", 200, JSON.stringify({ errcode: 310000, errmsg: "keywords not in content" })).ok, false);
  assert.deepEqual(parseAlertWebhookResponse("https://oapi.dingtalk.com/robot/send?access_token=x", 200, JSON.stringify({ errcode: 0 })), { ok: true });
  assert.equal(parseAlertWebhookResponse("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=x", 200, JSON.stringify({ errcode: 93000 })).ok, false);
  assert.equal(parseAlertWebhookResponse("https://api.day.app/mykey", 200, JSON.stringify({ code: 400, message: "bad" })).ok, false);
  assert.deepEqual(parseAlertWebhookResponse("https://api.day.app/mykey", 200, JSON.stringify({ code: 200, message: "success" })), { ok: true });
  assert.equal(parseAlertWebhookResponse("https://example.com/hook", 502, "Bad Gateway").ok, false);
  assert.deepEqual(parseAlertWebhookResponse("https://example.com/hook", 200, "OK"), { ok: true });
  assert.equal(parseAlertWebhookResponse("https://example.com/hook", 200, JSON.stringify({ ok: false, error: "denied" })).ok, false);

  const h = createHarness();
  const origWebhook = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const origSimOnly = process.env.WXTZ_SIM_ONLY;
  const origFetch = globalThis.fetch;

  let fetchAttempts = 0;
  process.env.WXTZ_ALERT_WEBHOOK_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/test-key";
  delete process.env.WXTZ_SIM_ONLY;
  globalThis.fetch = (async () => {
    fetchAttempts++;
    if (fetchAttempts === 1) return new Response("Bad Gateway", { status: 502 });
    if (fetchAttempts === 2) return new Response(JSON.stringify({ code: 19024, msg: "Key Words Not Found" }), { status: 200 });
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    const hbAt = h.now;
    await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true, running: false }, hbAt);

    const wd1 = await h.cron("cron.fiveMinuteWatchdog", {}, hbAt + 35 * MINUTE_MS);
    assert.equal(wd1.workstationHeartbeat.stale, true);
    assert.equal(wd1.workstationHeartbeat.webhookSent, false);

    const wd2 = await h.cron("cron.fiveMinuteWatchdog", {}, hbAt + 40 * MINUTE_MS);
    assert.equal(wd2.workstationHeartbeat.webhookSent, false);

    const wd3 = await h.cron("cron.fiveMinuteWatchdog", {}, hbAt + 45 * MINUTE_MS);
    assert.equal(wd3.workstationHeartbeat.webhookSent, true);

    const wd4 = await h.cron("cron.fiveMinuteWatchdog", {}, hbAt + 50 * MINUTE_MS);
    assert.equal(wd4.workstationHeartbeat.deduped, true);
  } finally {
    globalThis.fetch = origFetch;
    if (origWebhook === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = origWebhook;
    if (origSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = origSimOnly;
  }
});

test("S5-10 [DEGRADES] & S6-14: workstationHeartbeat tracks riskPausedSinceAt and pendingCancelPickupCount; watchdog escalates prolonged riskPaused>=30m", async () => {
  const h = createHarness();
  const origWebhook = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const origSimOnly = process.env.WXTZ_SIM_ONLY;
  const origFetch = globalThis.fetch;

  let webhookCalls = 0;
  process.env.WXTZ_ALERT_WEBHOOK_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/test-risk";
  delete process.env.WXTZ_SIM_ONLY;
  globalThis.fetch = (async () => {
    webhookCalls++;
    return new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;

  try {
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cancel_pu_1", { channel: "douyin_online", status: "ready_to_ship", aftersaleState: "cancel_pickup_pending" })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cancel_pu_2", { channel: "douyin_online", status: "ready_to_ship", aftersaleState: "cancel_pickup_pending" })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cancel_pu_other", { channel: "douyin_online", status: "ready_to_ship", aftersaleState: "pending_review" })],
    ]);

    const t0 = h.now;
    const hb1 = await h.admin("admin.workstationHeartbeat", {
      shopId: "D1", autopilotEnabled: true, running: false, riskPaused: true, riskReason: "触发滑块验证",
    }, t0);
    assert.equal(hb1.pendingCancelPickupCount, 2);

    const wdEarly = await h.cron("cron.fiveMinuteWatchdog", {}, t0 + 20 * MINUTE_MS);
    assert.equal(wdEarly.workstationHeartbeat.alerted, false);

    await h.admin("admin.workstationHeartbeat", {
      shopId: "D1", autopilotEnabled: true, running: false, riskPaused: true, riskReason: "触发滑块验证",
    }, t0 + 35 * MINUTE_MS);
    const wdAlert = await h.cron("cron.fiveMinuteWatchdog", {}, t0 + 36 * MINUTE_MS);
    assert.equal(wdAlert.workstationHeartbeat.alerted, true);
    assert.equal(wdAlert.workstationHeartbeat.webhookSent, true);
    assert.equal(webhookCalls, 1);

    const wdDedup = await h.cron("cron.fiveMinuteWatchdog", {}, t0 + 41 * MINUTE_MS);
    assert.equal(wdDedup.workstationHeartbeat.alerted, false);
    assert.equal(wdDedup.workstationHeartbeat.deduped, true);
    assert.equal(webhookCalls, 1);

    await h.admin("admin.workstationHeartbeat", {
      shopId: "D1", autopilotEnabled: true, running: true, riskPaused: false, riskReason: "",
    }, t0 + 45 * MINUTE_MS);
    const wdRecovered = await h.cron("cron.fiveMinuteWatchdog", {}, t0 + 46 * MINUTE_MS);
    assert.equal(wdRecovered.workstationHeartbeat.alerted, false);
  } finally {
    globalThis.fetch = origFetch;
    if (origWebhook === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = origWebhook;
    if (origSimOnly === undefined) delete process.env.WXTZ_SIM_ONLY;
    else process.env.WXTZ_SIM_ONLY = origSimOnly;
  }
});

test("S7-2 [BLOCKS]: computeLiveSafeStockSnapshot deducts unassigned backlog only from weavers with free capacity and prioritizes certified weavers for enrollment SKUs", async () => {
  const h = createHarness({ now: T0 });
  const weavers = ["usr_w1", "usr_w2", "usr_w3", "usr_w4", "usr_w5"].map((id, i) =>
    mkWeaver(id, {
      pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
      weaverNo: `ZJ2000${i + 1}`, dailyCapacityMin: 240, speedFactor: 1.0,
    }),
  );
  await putMany(h.db, [
    [COLLECTIONS.YARN_CATALOG, mkYarn()],
    [COLLECTIONS.PATTERNS, mkPattern()],
    [COLLECTIONS.STYLES, mkStyle("TZ-SASA-01", { standardMin: 120 })],
    [COLLECTIONS.PRODUCTS, mkProduct()],
    ...weavers.map((w) => [COLLECTIONS.USERS, w] as const),
  ]);

  for (let i = 0; i < 4; i++) {
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_full_${i + 1}`, {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), qty: 7, standardMin: 120 })],
      totalMin: 840, assignedWeaverId: `usr_w${i + 1}`, status: "making",
    }));
  }
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_unassigned_1", {
    channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01"), qty: 7, standardMin: 120 })],
    totalMin: 840, assignedWeaverId: undefined, status: "confirming", attemptCount: 0,
  }));

  const { basePlan } = await computeLiveSafeStockSnapshot(h.db, { nowUtcMs: T0, horizonDays: 5, shopFilter: "D1" });
  assert.equal(basePlan["TZ-SASA-01"]?.totalSafeQty, 0);

  const hEnr = createHarness({ now: T0 });
  const wCert = mkWeaver("usr_w_cert", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 120, speedFactor: 1.0 });
  const wPlain = mkWeaver("usr_w_plain", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 240, speedFactor: 1.0 });
  await putMany(hEnr.db, [
    [COLLECTIONS.YARN_CATALOG, mkYarn()],
    [COLLECTIONS.PATTERNS, mkPattern()],
    [COLLECTIONS.STYLES, mkStyle("TZ-STD-01", { standardMin: 120, requiresEnrollment: false })],
    [COLLECTIONS.STYLES, mkStyle("TZ-PRO-01", { standardMin: 120, requiresEnrollment: true })],
    [COLLECTIONS.USERS, wCert],
    [COLLECTIONS.USERS, wPlain],
    [COLLECTIONS.STYLE_ENROLLMENTS, { _id: "TZ-PRO-01__usr_w_cert", skuCode: "TZ-PRO-01", weaverId: wCert._id, creatorUserId: "usr_admin", status: "certified", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_unassigned_pro", {
      channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-PRO-01"), qty: 3, standardMin: 120 })],
      totalMin: 360, assignedWeaverId: undefined, status: "waiting_dispatch", attemptCount: 0,
    })],
  ]);
  const { basePlan: enrPlan } = await computeLiveSafeStockSnapshot(hEnr.db, {
    nowUtcMs: T0, horizonDays: 5, shopFilter: "D1", shareWeights: { "TZ-STD-01": 50, "TZ-PRO-01": 50 },
  });
  assert.equal(enrPlan["TZ-PRO-01"]?.totalSafeQty, 0);
  assert.ok((enrPlan["TZ-STD-01"]?.totalSafeQty ?? 0) >= 2);
});

test("S7-7 (dispatch): freightAvgByWeaverProv excludes cancelled shipments when tie-breaking weavers", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const wCheap = mkWeaver("usr_w_s7_cheap", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", regionCode: "south_central", cityQuotaKey: "广东省-广州市", creditScore: 100 });
  const wExp = mkWeaver("usr_w_s7_exp", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", regionCode: "south_central", cityQuotaKey: "广东省-深圳市", creditScore: 100 });
  await putMany(db, [
    [COLLECTIONS.USERS, wCheap],
    [COLLECTIONS.USERS, wExp],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_hist_cheap", { channel: "douyin_online", assignedWeaverId: wCheap._id, buyerProvince: "浙江省", status: "signed" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_hist_cheap", { fulfillMode: "douyin_online", status: "signed", shippingCostFen: asFen(600) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_hist_exp_signed", { channel: "douyin_online", assignedWeaverId: wExp._id, buyerProvince: "浙江省", status: "signed" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_hist_exp_signed", { fulfillMode: "douyin_online", status: "signed", shippingCostFen: asFen(1000) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_hist_exp_cancelled", { channel: "douyin_online", assignedWeaverId: wExp._id, buyerProvince: "浙江省", status: "cancelled_made" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_hist_exp_cancelled", { fulfillMode: "douyin_online", status: "cancelled", shippingCostFen: asFen(100) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_s7_7_target", {
      channel: "douyin_online", poolTarget: "live", doudianShopId: "D1",
      buyerProvince: "浙江省", buyerCity: "杭州市", status: "waiting_dispatch", attemptCount: 0, totalMin: 90, dispatchableAt: T0, updatedAt: T0,
    })],
  ]);

  await dispatchPoolTick(db, { nowUtcMs: T0 });
  const assigned = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_s7_7_target"));
  assert.equal(assigned?.assignedWeaverId, wCheap._id);
});

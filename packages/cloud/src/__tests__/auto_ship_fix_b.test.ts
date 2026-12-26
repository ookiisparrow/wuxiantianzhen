import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, ERROR_CODES, HOUR_MS, MINUTE_MS, AppError, asPackageId, asSkuCode, asStyleEnrollmentId, asTicketId,
  type DispatchOfferDoc, type OrderPackageDoc, type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc, type TicketDoc, type UserDoc, type WeaverStockDoc, asOrderId,
} from "@wxtz/shared";
import {
  InMemoryDb, atomicPatchStateDoc, commitDouyinImport, dispatchOfferId, dispatchPoolTick, respondDispatchOffer,
  runDailyDueAndStockAlerts, shipmentId, sweepOffersAndStalledPackages, weaverReportCourierNoShow,
  weaverStockId, type DbAdapter, type TxDbAdapter,
} from "../index.ts";
import {
  T0, createHarness, mkDyRow, mkOffer, mkOrder, mkPkg, mkShipment, mkSnap, mkStock, mkWeaver, putMany, seedCatalog, seedDoc
} from "./_helpers.ts";

test("P0-14 & MUST-5: dispatchPoolTick holds only structurally over-budget packages, keeps waited/near-deadline packages in waiting_dispatch with tkt_dispatch_wait_* alerts, respects dispatchWindow start for overnight packages, and governance scans pre-make statuses", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const weaver = mkWeaver("usr_w_p014", {
    pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 200,
  });
  const pausedCertWeaver = mkWeaver("usr_w_p014_cert_paused", {
    pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 200, acceptingOrders: false,
  });
  await db.insert(COLLECTIONS.USERS, weaver);
  await db.insert(COLLECTIONS.USERS, pausedCertWeaver);
  await db.insert<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, {
    _id: asStyleEnrollmentId("enr_p014_enroll_hold"), skuCode: asSkuCode("TZ-ENROLL-HOLD"), weaverId: pausedCertWeaver._id, creatorUserId: "usr_admin", status: "certified", createdAt: T0,
  });

  // (a) totalMin = 1200 > live 5-day max budget (200 * 5 = 1000) -> immediate manual_hold + tkt_dispatch_hold_*
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_over_budget", {
    channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
    totalMin: 1200, dispatchableAt: T0, updatedAt: T0, externalOrderIds: ["DY_OVER_1"],
  }));
  // (b) waited >= 2h -> stays waiting_dispatch (does NOT release stock) and creates tkt_dispatch_wait_* alert
  await db.insert(COLLECTIONS.STYLES, {
    ...(await db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-SASA-01")))!,
    _id: asSkuCode("TZ-ENROLL-HOLD"), requiresEnrollment: true,
  });
  await db.seedBatch(async () => {
    const stkId = weaverStockId(weaver._id, "TZ-SASA-01");
    await db.insert(COLLECTIONS.ORDERS, mkOrder("ord_pkg_wait_2h", { channel: "douyin_online", status: "paid", reservedStockDocId: stkId }));
    await db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(weaver._id, "TZ-SASA-01", {
      availableQty: 0, reservedQty: 1,
      reservations: [{ orderId: asOrderId("ord_pkg_wait_2h"), qty: 1, expireAt: T0 + 15 * MINUTE_MS, paid: true, packageId: asPackageId("pkg_wait_2h") }],
    }));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wait_2h", {
      channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-ENROLL-HOLD") })], totalMin: 90,
      isReadyStockReuse: true, reservedStockDocId: stkId,
      dispatchableAt: T0 - 2 * HOUR_MS, updatedAt: T0 - 2 * HOUR_MS, externalOrderIds: ["DY_WAIT_2H"],
    }));
  });
  // (c) promisedShipDeadlineAt < 24h away -> stays waiting_dispatch and creates tkt_dispatch_wait_* alert
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_near_ddl", {
    channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-ENROLL-HOLD") })], totalMin: 90,
    dispatchableAt: T0 - 10 * MINUTE_MS, promisedShipDeadlineAt: T0 + 23 * HOUR_MS, updatedAt: T0 - 10 * MINUTE_MS,
    externalOrderIds: ["DY_NEAR_DDL"],
  }));
  // Fresh unmatchable package (<2h, no <24h deadline, totalMin <= max budget) -> stays waiting_dispatch without alert
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_keep_waiting", {
    channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0,
    itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-ENROLL-HOLD") })], totalMin: 90,
    dispatchableAt: T0 - 30 * MINUTE_MS, promisedShipDeadlineAt: T0 + 48 * HOUR_MS, updatedAt: T0 - 30 * MINUTE_MS,
    externalOrderIds: ["DY_KEEP_WAIT"],
  }));

  const tick1 = await dispatchPoolTick(db, { nowUtcMs: T0 });
  assert.equal(tick1.movedToManualHold, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_over_budget")))?.status, "manual_hold");
  const wait2h = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_wait_2h"));
  assert.equal(wait2h?.status, "waiting_dispatch");
  assert.equal(wait2h?.isReadyStockReuse, true);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_near_ddl")))?.status, "waiting_dispatch");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_keep_waiting")))?.status, "waiting_dispatch");

  const stk = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(weaver._id, "TZ-SASA-01"));
  assert.equal(stk?.availableQty, 0);
  assert.equal(stk?.reservedQty, 1);

  const holdTickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t._id.startsWith("tkt_dispatch_hold_"));
  assert.deepEqual(holdTickets.map((t) => t._id), ["tkt_dispatch_hold_pkg_over_budget"]);
  const waitTickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t._id.startsWith("tkt_dispatch_wait_"));
  assert.deepEqual(waitTickets.map((t) => t._id).sort(), ["tkt_dispatch_wait_pkg_near_ddl", "tkt_dispatch_wait_pkg_wait_2h"]);

  // Overnight + near-deadline packages in morning (08:00 CST) with empty weaver pool must stay waiting_dispatch and can dispatch once weaver opens
  const dbMorning = new InMemoryDb();
  const nightMs = Date.parse("2026-12-10T22:30:00+08:00");
  const morning0800Ms = Date.parse("2026-12-11T08:00:00+08:00");
  await seedCatalog(dbMorning, { now: nightMs });
  await putMany(dbMorning, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_overnight", { channel: "douyin_online", poolTarget: "live", status: "confirming", attemptCount: 0, dispatchableAt: nightMs, updatedAt: nightMs, promisedShipDeadlineAt: nightMs + 48 * HOUR_MS, externalOrderIds: ["DY_NIGHT"] })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_near24_fresh", { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", attemptCount: 0, dispatchableAt: morning0800Ms, updatedAt: morning0800Ms, promisedShipDeadlineAt: morning0800Ms + 20 * HOUR_MS, externalOrderIds: ["DY_NEAR20"] })],
  ]);
  const nightTick = await dispatchPoolTick(dbMorning, { nowUtcMs: nightMs + 60_000, dispatchWindow: { start: "08:00", end: "21:00" } });
  assert.equal(nightTick.outsideDispatchWindow, true);
  assert.equal(nightTick.promotedConfirming, 1);

  const morningTick = await dispatchPoolTick(dbMorning, { nowUtcMs: morning0800Ms, dispatchWindow: { start: "08:00", end: "21:00" } });
  assert.equal(morningTick.movedToManualHold, 0);
  assert.equal((await dbMorning.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_overnight")))?.status, "waiting_dispatch");
  assert.equal((await dbMorning.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_near24_fresh")))?.status, "waiting_dispatch");
  // At 08:00, pkg_overnight waited 0h inside dispatchWindow (since 08:00) so no wait ticket yet; pkg_near24_fresh (<24h ddl) gets wait ticket
  assert.equal(Boolean(await dbMorning.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dispatch_wait_pkg_overnight"))), false);
  assert.equal(Boolean(await dbMorning.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dispatch_wait_pkg_near24_fresh"))), true);

  // At 10:00 CST (2h after window start) still no weaver -> tkt_dispatch_wait_pkg_overnight is emitted, status stays waiting_dispatch
  await dispatchPoolTick(dbMorning, { nowUtcMs: morning0800Ms + 2 * HOUR_MS, dispatchWindow: { start: "08:00", end: "21:00" } });
  assert.equal((await dbMorning.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_overnight")))?.status, "waiting_dispatch");
  assert.equal(Boolean(await dbMorning.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dispatch_wait_pkg_overnight"))), true);

  // When a weaver comes online at 10:30 CST, both packages are dispatched automatically
  await dbMorning.insert(COLLECTIONS.USERS, mkWeaver("usr_w_morning", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" }));
  const lateTick = await dispatchPoolTick(dbMorning, { nowUtcMs: morning0800Ms + 2.5 * HOUR_MS, dispatchWindow: { start: "08:00", end: "21:00" } });
  assert.equal(lateTick.dispatchedCount, 2);
  assert.equal((await dbMorning.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_overnight")))?.status, "offered");
  assert.equal((await dbMorning.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_near24_fresh")))?.status, "offered");

  // governance.runDailyDueAndStockAlerts scans confirming, waiting_dispatch, offered
  const dbGov = new InMemoryDb();
  await putMany(dbGov, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_due_conf", { status: "confirming", dueAt: T0 + 12 * HOUR_MS })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_due_wait", { status: "waiting_dispatch", dueAt: T0 + 24 * HOUR_MS })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_due_off", { status: "offered", dueAt: T0 + 36 * HOUR_MS })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_due_far", { status: "waiting_dispatch", dueAt: T0 + 72 * HOUR_MS })],
  ]);
  const govAlert = await runDailyDueAndStockAlerts(dbGov, T0);
  assert.deepEqual(govAlert.nearDuePackageIds.sort(), ["pkg_due_conf", "pkg_due_off", "pkg_due_wait"]);
});

test("P1-11: respondDispatchOffer blocks frozen packages (outer & inner tx), Douyin pre-make refund releases stock lock, sweep skips frozen making/timeouts and alerts awaiting_seal, and courier no-show creates ticket", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  const w = mkWeaver("usr_w_p111", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", consecutiveTimeouts: 0 });
  await db.insert(COLLECTIONS.USERS, w);

  // 1) respondDispatchOffer reject frozen (outer check)
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_frz_accept", {
      channel: "douyin_online", poolTarget: "live", status: "offered", assignedWeaverId: w._id, attemptCount: 1, aftersaleState: "pending_review",
    })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId("pkg_frz_accept", 1), "pkg_frz_accept", w._id, { expireAt: T0 + HOUR_MS })],
  ]);
  await assert.rejects(
    () => respondDispatchOffer(db, { packageId: "pkg_frz_accept", weaverId: w._id, action: "accept", nowUtcMs: T0 + 1000 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // 1b) respondDispatchOffer inner tx freshPkg check when package becomes frozen concurrently before tx.get
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_frz_race", {
      channel: "douyin_online", poolTarget: "live", status: "offered", assignedWeaverId: w._id, attemptCount: 1,
    })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId("pkg_frz_race", 1), "pkg_frz_race", w._id, { expireAt: T0 + HOUR_MS })],
  ]);
  let injectedFreeze = false;
  const raceDb: DbAdapter = {
    get: (c, id) => db.get(c, id),
    find: (c, p) => db.find(c, p),
    findWhere: (c, f, r, o) => db.findWhere(c, f, r, o),
    insert: (c, d) => db.insert(c, d),
    put: (c, d) => db.put(c, d),
    remove: (c, id) => db.remove(c, id),
    atomicUpdate: (c, id, g, m) => db.atomicUpdate(c, id, g, m),
    async transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> {
      if (!injectedFreeze) {
        injectedFreeze = true;
        await atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_frz_race"), () => true, (cur) => ({
          aftersaleState: "pending_review" as const, version: cur.version + 1,
        }));
      }
      return db.transaction(fn);
    },
  };
  await assert.rejects(
    () => respondDispatchOffer(raceDb, { packageId: "pkg_frz_race", weaverId: w._id, action: "accept", nowUtcMs: T0 + 1000 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // 2) douyinCsv isPreMake refund on offered ready-stock package releases WeaverStockDoc reservation
  const stkId = weaverStockId(w._id, "TZ-SASA-01");
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_dy_rs_1", { channel: "douyin_online", externalOrderId: "DY_RS_REF_1", status: "paid", reservedStockDocId: stkId })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01", {
      availableQty: 0, reservedQty: 1,
      reservations: [{ orderId: asOrderId("ord_dy_rs_1"), qty: 1, expireAt: T0 + 15 * MINUTE_MS, paid: true, packageId: asPackageId("pkg_dy_rs_1") }],
    })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: "douyin_online:DY_RS_REF_1", orderId: "ord_dy_rs_1", packageId: "pkg_dy_rs_1", createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_rs_1", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_dy_rs_1"], externalOrderIds: ["DY_RS_REF_1"],
      status: "offered", assignedWeaverId: w._id, attemptCount: 1, isReadyStockReuse: true, reservedStockDocId: stkId,
    })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId("pkg_dy_rs_1", 1), "pkg_dy_rs_1", w._id, { expireAt: T0 + HOUR_MS })],
  ]);
  const dyRefRes = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "DY_RS_REF_1", refundStatus: "refunded", stage: "confirmed" }],
    dispatchableAtMs: T0, nowUtcMs: T0 + 2000,
  });
  assert.equal(dyRefRes.cancelledPreMake, 1);
  const cancelledPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_dy_rs_1"));
  assert.equal(cancelledPkg?.status, "cancelled_full");
  assert.equal(cancelledPkg?.isReadyStockReuse, false);
  assert.equal(cancelledPkg?.reservedStockDocId, undefined);
  const stkAfterRef = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stkId);
  assert.equal(stkAfterRef?.availableQty, 1);
  assert.equal(stkAfterRef?.reservedQty, 0);
  assert.equal(stkAfterRef?.reservations.length, 0);

  // 3) sweepOffersAndStalledPackages: frozen offer timeout does not increment consecutiveTimeouts; frozen making skipped; awaiting_seal stalled alerts once
  const dbSweep = new InMemoryDb();
  const wSweep = mkWeaver("usr_w_sweep", { pool: "mp", consecutiveTimeouts: 1 });
  await putMany(dbSweep, [
    [COLLECTIONS.USERS, wSweep],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sw_off_frz", {
      status: "offered", assignedWeaverId: wSweep._id, attemptCount: 1, aftersaleState: "pending_review", updatedAt: T0,
    })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId("pkg_sw_off_frz", 1), "pkg_sw_off_frz", wSweep._id, { offeredAt: T0, expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sw_mk_frz", {
      status: "making", assignedWeaverId: wSweep._id, queueSeq: 1, aftersaleState: "pending_review", lastProgressAt: T0 - 30 * HOUR_MS, updatedAt: T0 - 30 * HOUR_MS,
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sw_seal_stall", {
      status: "awaiting_seal", assignedWeaverId: wSweep._id, lastProgressAt: T0 - 25 * HOUR_MS, updatedAt: T0 - 25 * HOUR_MS,
    })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sw_seal_frz", {
      status: "awaiting_seal", assignedWeaverId: wSweep._id, aftersaleState: "pending_review", lastProgressAt: T0 - 25 * HOUR_MS, updatedAt: T0 - 25 * HOUR_MS,
    })],
  ]);
  const sweepRes1 = await sweepOffersAndStalledPackages(dbSweep, T0 + 2 * HOUR_MS);
  assert.equal(sweepRes1.timedOutOffers, 1);
  assert.equal(sweepRes1.promptedStalls, 0);
  assert.equal(sweepRes1.awaitingSealAlerts, 1);
  assert.equal((await dbSweep.get<UserDoc>(COLLECTIONS.USERS, wSweep._id))?.consecutiveTimeouts, 1);
  assert.equal((await dbSweep.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_sw_off_frz")))?.status, "waiting_dispatch");
  assert.equal((await dbSweep.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_sw_mk_frz")))?.stallPromptedAt, undefined);
  assert.equal((await dbSweep.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_sw_seal_stall")))?.status, "awaiting_seal");
  const sealTickets = await dbSweep.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_sw_seal_stall");
  assert.equal(sealTickets.length, 1);
  assert.equal((await dbSweep.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_sw_seal_frz")).length, 0);
  // Idempotent on second sweep
  const sweepRes2 = await sweepOffersAndStalledPackages(dbSweep, T0 + 3 * HOUR_MS);
  assert.equal(sweepRes2.awaitingSealAlerts, 0);

  // 4) weaverReportCourierNoShow first report creates alert ticket and returns CS-escalation text
  await putMany(dbSweep, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_noshow_1", { channel: "douyin_online", poolTarget: "live", status: "ready_to_ship", assignedWeaverId: wSweep._id })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_noshow_1", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD12345678", autoReshipCount: 0 })],
  ]);
  const noShowRes = await weaverReportCourierNoShow(dbSweep, { packageId: "pkg_noshow_1", weaverId: wSweep._id, reason: "快递员未联系", nowUtcMs: T0 + 4 * HOUR_MS });
  assert.equal(noShowRes.mode, "auto_reship_queued");
  assert.equal(noShowRes.expectedPickupText, "已通知客服为您加急处理，请留意电话");
  assert.doesNotMatch(noShowRes.expectedPickupText, /换另一家快递/);
  const noShowTickets = await dbSweep.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_noshow_1");
  assert.equal(noShowTickets.length, 1);
  assert.equal((await dbSweep.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_noshow_1")))?.expectedPickupText, "已通知客服为您加急处理，请留意电话");
  // Idempotent ticket on repeat report
  await weaverReportCourierNoShow(dbSweep, { packageId: "pkg_noshow_1", weaverId: wSweep._id, reason: "再次催促", nowUtcMs: T0 + 5 * HOUR_MS });
  assert.equal((await dbSweep.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === "pkg_noshow_1")).length, 1);
});

test("P2-06: admin.releaseCoolingPackage blocks frozen packages and sets dispatchableAt=0 to bypass confirming backlog without instant 2h hold", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  const w = mkWeaver("usr_w_p206", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 300 });
  await h.db.insert(COLLECTIONS.USERS, w);

  // Frozen cooling package must be rejected with INVALID_STATE_TRANSITION
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cool_frozen", {
    channel: "douyin_online", poolTarget: "live", status: "confirming", attemptCount: 0,
    dispatchableAt: h.now + HOUR_MS, aftersaleState: "pending_review",
  }));
  const frozenErr = await h.adminErr("admin.releaseCoolingPackage", { packageId: "pkg_cool_frozen" });
  assert.equal(frozenErr.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  // Seed 305 earlier confirming packages (> DEFAULT_MAX_WAITING_PER_TICK=300) so target package would starve without dispatchableAt=0
  for (let i = 0; i < 305; i++) {
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_cool_head_${i}`, {
      channel: "douyin_online", poolTarget: "live", status: "confirming", attemptCount: 0,
      dispatchableAt: h.now - 10_000 + i, updatedAt: h.now,
    }));
  }
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cool_target", {
    channel: "douyin_online", poolTarget: "live", status: "confirming", attemptCount: 0,
    dispatchableAt: h.now + HOUR_MS, updatedAt: h.now,
  }));

  const relRes = await h.admin("admin.releaseCoolingPackage", { packageId: "pkg_cool_target" });
  assert.equal(relRes.packageId, "pkg_cool_target");
  const targetPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cool_target"));
  assert.equal(targetPkg?.dispatchableAt, 0);
  assert.equal(targetPkg?.status, "offered");
  assert.equal(targetPkg?.assignedWeaverId, w._id);

  // When no weaver is available at release time, dispatchableAt=0 should NOT cause instant 2h manual_hold
  const hBusy = createHarness();
  await seedCatalog(hBusy.db, { now: hBusy.now });
  await seedDoc(hBusy.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cool_noweaver", {
    channel: "douyin_online", poolTarget: "live", status: "confirming", attemptCount: 0,
    dispatchableAt: hBusy.now + HOUR_MS, updatedAt: hBusy.now,
  }));
  await hBusy.admin("admin.releaseCoolingPackage", { packageId: "pkg_cool_noweaver" });
  const releasedNoWeaver = await hBusy.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cool_noweaver"));
  assert.equal(releasedNoWeaver?.dispatchableAt, 0);
  assert.equal(releasedNoWeaver?.status, "waiting_dispatch");
});

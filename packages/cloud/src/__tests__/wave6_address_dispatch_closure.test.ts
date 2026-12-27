import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, REVIEW_REJECT_PART_TAGS, AppError, asBagStickerId, asNotificationId, asOrderId, asTicketId, formatCstYmd,
  type BagStickerDoc, type DispatchOfferDoc, type NotificationDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc, type UserDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import { buildBuyerAntiSelfTokens } from "../kit/auth.ts";
import { assertUniversalSingleDocInvariant, atomicPatchStateDoc, matchesDbFilter, type DbFilter } from "../kit/db.ts";
import { InMemoryDb } from "../kit/inMemoryDb.ts";
import { WxCloudDbAdapter, type WxCloudDatabase, type WxCloudQuery } from "../runtime/wxCloudAdapter.ts";
import { revertPendingOffersAndAlertDirtyAddress } from "../kit/doudian.ts";
import { generateBagStickerBatch } from "../services/catalogAdmin.ts";
import {
  dispatchPoolTick, getHeadPatternForWeaver, respondDispatchOffer, sweepOffersAndStalledPackages,
} from "../services/dispatch.ts";
import {
  getBlindReviewCardForReviewer, sealAndSubmitShipment, submitFinishedWork, submitReviewerDecision,
  sweepUnscheduledMpPickups, upsertReviewerAccount, weaverReportCourierNoShow, weaverReportTrackingNo,
} from "../services/fulfillment.ts";
import { setWeaverOrderAcceptance } from "../services/governance.ts";
import {
  commitDouyinImport, getDoudianCopilotStateSnapshot, resetCancelledDouyinPickup,
} from "../services/douyinCsv.ts";
import { resolvePoolMergeMin } from "../services/douyinCsv/mergeBudget.ts";
import { bagStickerId, dispatchOfferId, shipmentId, weaverStockId } from "../kit/ids.ts";
import {
  T0, createHarness, mkAddr, mkOffer, mkOrder, mkPkg, mkReview, mkShipment, mkSnap, mkSticker, mkStock, mkWeaver, putMany, seedCatalog,
} from "./_helpers.ts";

test("Wave 6 [M2-03]: dirty_addr_changed emits cancelOnly tasks for ready_to_ship & manual_hold, and resetCancelledDouyinPickup accepts manual_hold with trackingNo CAS", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const wDirty = mkWeaver("usr_w6_dirty", {
    weaverNo: "ZJ26601", pool: "live", doudianShopId: "D1",
    doudianAddrSyncState: "dirty_addr_changed", doudianAddressAlias: "D1-ZJ26601-旧址",
  });
  const pkgReady = mkPkg("pkg_w6_dirty_ready", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W6_R1"],
    assignedWeaverId: wDirty._id, status: "ready_to_ship",
  });
  const shipReady = mkShipment(pkgReady._id, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_W6_OLD_1",
    carrierCode: "yunda", pickupScheduledAt: T0 - 8 * HOUR_MS,
  });
  const pkgHold = mkPkg("pkg_w6_dirty_hold", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W6_H1"],
    assignedWeaverId: wDirty._id, status: "manual_hold",
  });
  const shipHold = mkShipment(pkgHold._id, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_W6_OLD_2",
    carrierCode: "yunda", pickupScheduledAt: T0 - 8 * HOUR_MS,
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wDirty],
    [COLLECTIONS.ORDER_PACKAGES, pkgReady], [COLLECTIONS.SHIPMENTS, shipReady],
    [COLLECTIONS.ORDER_PACKAGES, pkgHold], [COLLECTIONS.SHIPMENTS, shipHold],
  ]);

  const snap = await getDoudianCopilotStateSnapshot(h.db, { shopId: "D1", nowUtcMs: T0 });
  const readyTask = snap.autoReshipTasks.find((t) => t.packageId === pkgReady._id);
  const holdTask = snap.autoReshipTasks.find((t) => t.packageId === pkgHold._id);
  assert.ok(readyTask && readyTask.cancelOnly === true, "ready_to_ship dirty_addr_changed package must emit cancelOnly task");
  assert.ok(holdTask && holdTask.cancelOnly === true, "manual_hold dirty_addr_changed package must emit cancelOnly task");

  // P0-5 unconfirmed #1 anti-regression: mismatched trackingNo MUST throw CAS_CONFLICT
  await assert.rejects(
    () => resetCancelledDouyinPickup(h.db, { packageId: pkgHold._id, trackingNo: "YD_WRONG_NO", nowUtcMs: T0 + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT,
  );

  // Matching trackingNo on manual_hold MUST succeed and clear trackingNo
  const resHold = await resetCancelledDouyinPickup(h.db, { packageId: pkgHold._id, trackingNo: "YD_W6_OLD_2", nowUtcMs: T0 + 2000 });
  assert.equal(resHold.reset, true);
  assert.equal(resHold.shipment.status, "ready_to_ship");
  assert.equal(resHold.shipment.trackingNo, undefined);
  assert.ok(resHold.shipment.voidedTrackingNos?.includes("YD_W6_OLD_2"));

  // Matching trackingNo on ready_to_ship also succeeds
  const resReady = await resetCancelledDouyinPickup(h.db, { packageId: pkgReady._id, trackingNo: "YD_W6_OLD_1", nowUtcMs: T0 + 3000 });
  assert.equal(resReady.reset, true);
  assert.equal(resReady.shipment.status, "ready_to_ship");
});

test("Wave 6 [M2-04 D5b]: dispatch notifies weaver, pausing withdraws pending offers, timeouts do not 7d-ban, and stall prompt notifies weaver", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w1 = mkWeaver("usr_w6_n1", {
    weaverNo: "ZJ26602", pool: "mp", phone: "13800138602", weaverOpenid: "oid_w6_n1",
    consecutiveTimeouts: 2, dailyCapacityMin: 480,
  });
  const pkg1 = mkPkg("pkg_w6_n1", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, totalMin: 60,
  });
  const pkgPauseStock = mkPkg("pkg_w6_pause_stk", {
    channel: "mp_wechat", status: "offered", assignedWeaverId: w1._id, attemptCount: 1,
    isReadyStockReuse: true, reservedStockDocId: weaverStockId(w1._id, "TZ-SASA-01"),
  });
  const offPauseStock = mkOffer(dispatchOfferId(pkgPauseStock._id, 1), pkgPauseStock._id, w1._id, { expireAt: T0 + HOUR_MS });
  const stk = mkStock(w1._id, "TZ-SASA-01", {
    availableQty: 0, reservedQty: 1,
    reservations: [{ orderId: pkgPauseStock.orderIds[0]!, packageId: pkgPauseStock._id, qty: 1, expireAt: T0 + HOUR_MS, paid: true }],
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.ORDER_PACKAGES, pkg1],
    [COLLECTIONS.ORDER_PACKAGES, pkgPauseStock],
    [COLLECTIONS.DISPATCH_OFFERS, offPauseStock],
    [COLLECTIONS.WEAVER_STOCK, stk],
  ]);

  // 1) dispatchPoolTick sends notification when notifyPort provided
  const tick = await dispatchPoolTick(h.db, { nowUtcMs: T0, notifyPort: h.ports.notify });
  assert.equal(tick.dispatchedCount, 1);
  assert.ok(h.ports.logs.notifications.length >= 1, "dispatchPoolTick must notify assigned weaver");

  // 2) setWeaverOrderAcceptance(false) withdraws all pending offers & releases stock
  await setWeaverOrderAcceptance(h.db, { weaverId: w1._id, acceptingOrders: false, nowUtcMs: T0 + 1000 });
  const pkg1AfterPause = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg1._id);
  const pkgStkAfterPause = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgPauseStock._id);
  const offStkAfterPause = await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offPauseStock._id);
  const stkAfterPause = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stk._id);
  assert.equal(pkg1AfterPause?.status, "waiting_dispatch");
  assert.equal(pkgStkAfterPause?.status, "waiting_dispatch");
  assert.equal(offStkAfterPause?.status, "cancelled");
  assert.equal(stkAfterPause?.reservedQty, 0);
  assert.equal(stkAfterPause?.availableQty, 1);

  // 3) 3rd offer timeout no longer triggers 7-day penaltyPauseUntil ban (D5b)
  await setWeaverOrderAcceptance(h.db, { weaverId: w1._id, acceptingOrders: true, nowUtcMs: T0 + 2000 });
  const pkgTo = mkPkg("pkg_w6_to", { channel: "mp_wechat", status: "offered", assignedWeaverId: w1._id, attemptCount: 1 });
  const offTo = mkOffer(dispatchOfferId(pkgTo._id, 1), pkgTo._id, w1._id, { expireAt: T0 + 5000 });
  const pkgStall = mkPkg("pkg_w6_stall", {
    channel: "mp_wechat", status: "making", assignedWeaverId: w1._id, queueSeq: 1,
    acceptedAt: T0 - 30 * HOUR_MS, lastProgressAt: T0 - 30 * HOUR_MS,
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgTo], [COLLECTIONS.DISPATCH_OFFERS, offTo], [COLLECTIONS.ORDER_PACKAGES, pkgStall],
  ]);
  const beforeNotifCount = h.ports.logs.notifications.length;
  const sweep = await sweepOffersAndStalledPackages(h.db, T0 + 10_000, { notifyPort: h.ports.notify });
  assert.equal(sweep.timedOutOffers, 1);
  assert.equal(sweep.promptedStalls, 1);
  const wAfterTo = await h.db.get<UserDoc>(COLLECTIONS.USERS, w1._id);
  assert.equal(wAfterTo?.penaltyPauseUntil, undefined, "D5b: 3 timeouts must NOT impose 7-day penaltyPauseUntil ban");
  assert.equal(wAfterTo?.pauseUntil, undefined, "D5b: 3 timeouts must NOT impose 7-day pauseUntil ban");
  assert.ok(h.ports.logs.notifications.length > beforeNotifCount, "stallPromptedAt must notify weaver");
});

test("Wave 6 [M2-05]: paused peer avoids premature manual_hold on 1st reject, and mergeBudget strictly counts synced weavers (anti-P0-2 #3)", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  // Peer A accepts then rejects; Peer B is temporarily paused for 30 min -> theoreticalPool still has Peer B!
  const wA = mkWeaver("usr_w6_pa", { weaverNo: "ZJ26611", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240 });
  const wB = mkWeaver("usr_w6_pb", { weaverNo: "ZJ26612", pool: "mp", acceptingOrders: false, pauseUntil: T0 + 30 * MINUTE_MS, dailyCapacityMin: 240 });
  const pkg = mkPkg("pkg_w6_peer", { channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, totalMin: 60 });
  await putMany(h.db, [[COLLECTIONS.USERS, wA], [COLLECTIONS.USERS, wB], [COLLECTIONS.ORDER_PACKAGES, pkg]]);

  assert.equal((await dispatchPoolTick(h.db, { nowUtcMs: T0 })).dispatchedCount, 1);
  await respondDispatchOffer(h.db, { packageId: pkg._id, weaverId: wA._id, action: "reject", nowUtcMs: T0 + 1000 });
  const tick2 = await dispatchPoolTick(h.db, { nowUtcMs: T0 + 2000 });
  assert.equal(tick2.movedToManualHold, 0, "must NOT move to manual_hold while paused peer exists in theoreticalPool");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, "waiting_dispatch");

  // P0-2 #3 anti-regression: dirty_addr_changed high-capacity weaver MUST NOT inflate merge budget!
  const wSyncedSmall = mkWeaver("usr_w6_sync_sm", {
    weaverNo: "ZJ26621", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", dailyCapacityMin: 120,
  });
  const wDirtyHuge = mkWeaver("usr_w6_dirty_lg", {
    weaverNo: "ZJ26622", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "dirty_addr_changed", dailyCapacityMin: 480,
  });
  await putMany(h.db, [[COLLECTIONS.USERS, wSyncedSmall], [COLLECTIONS.USERS, wDirtyHuge]]);
  const budget = await resolvePoolMergeMin(h.db, T0, 840);
  // 120 min/day * 5 horizonDays * 0.7 (or similar freeMin) <= 600, strictly < 840 (not inflated by 480/day dirty weaver)
  assert.ok(budget < 840 && budget <= 600, `expected merge budget bounded by synced weaver only, got ${budget}`);

  // commitDouyinImport uses dynamic merge budget when maxSingleCustomerMin omitted
  const imp = await commitDouyinImport(h.db, {
    orderRows: [
      { externalOrderId: "DY_MB_1", parentExternalOrderId: "DY_MB_P1", skuCode: "TZ-SASA-01", qty: 4, paidFen: 20000, province: "浙江省", city: "杭州市", maskedName: "买*", maskedPhone: "139****1111" },
      { externalOrderId: "DY_MB_2", parentExternalOrderId: "DY_MB_P1", skuCode: "TZ-SASA-01", qty: 4, paidFen: 20000, province: "浙江省", city: "杭州市", maskedName: "买*", maskedPhone: "139****1111" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: T0 + HOUR_MS,
    nowUtcMs: T0,
  });
  assert.equal(imp.createdPackages, 1);
  assert.equal(imp.mergedOrders, 1);
});

test("Wave 6 [M2-01 cloud]: copilot snapshot exposes addressDeletionTodos for cold_evicted weavers and clears after markAddressDeleted", async () => {
  const h = createHarness();
  const wEvicted = mkWeaver("usr_w6_evict", {
    weaverNo: "ZJ26631", pool: "mp", doudianShopId: "D1", doudianAddrSyncState: "cold_evicted",
    doudianAddressAlias: "D1-ZJ26631-冷淘",
  });
  await h.db.insert(COLLECTIONS.USERS, wEvicted);
  const snap1 = await h.admin("admin.getCopilotStateSnapshot", { doudianShopId: "D1" });
  assert.ok(
    Array.isArray(snap1.addressDeletionTodos) && snap1.addressDeletionTodos.some((t: any) => t.userId === wEvicted._id),
    "getCopilotStateSnapshot must expose addressDeletionTodos for cold_evicted weavers",
  );
  await h.admin("admin.syncWeaverDoudianAddress", { userId: wEvicted._id, state: "cold_evicted", markAddressDeleted: true });
  const snap2 = await h.admin("admin.getCopilotStateSnapshot", { doudianShopId: "D1" });
  assert.ok(
    !snap2.addressDeletionTodos?.some((t: any) => t.userId === wEvicted._id),
    "markAddressDeleted: true must clear weaver from addressDeletionTodos",
  );
});

test("PR4 regression: legacy package-keyed stock reservations (orderId === pkg._id, packageId unset) release on dirty-address revert and pause", async () => {
  const h = createHarness({ db: new InMemoryDb({ enforceWorldInvariants: false }) });
  await seedCatalog(h.db, { now: T0 });
  const w1 = mkWeaver("usr_w6_leg1", { weaverNo: "ZJ26641", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240 });
  const w2 = mkWeaver("usr_w6_leg2", { weaverNo: "ZJ26642", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240 });
  const stkId1 = weaverStockId(w1._id, "TZ-SASA-01");
  const stkId2 = weaverStockId(w2._id, "TZ-SASA-01");
  const pkg1 = mkPkg("pkg_w6_leg_dirty", {
    channel: "douyin_online", status: "offered", assignedWeaverId: w1._id, attemptCount: 1,
    isReadyStockReuse: true, reservedStockDocId: stkId1,
  });
  const pkg2 = mkPkg("pkg_w6_leg_pause", {
    channel: "mp_wechat", status: "offered", assignedWeaverId: w2._id, attemptCount: 1,
    isReadyStockReuse: true, reservedStockDocId: stkId2,
  });
  const stk1 = mkStock(w1._id, "TZ-SASA-01", {
    availableQty: 0, reservedQty: 1,
    reservations: [{ orderId: asOrderId(String(pkg1._id)), qty: 1, expireAt: T0 + HOUR_MS, paid: true }],
  });
  const stk2 = mkStock(w2._id, "TZ-SASA-01", {
    availableQty: 0, reservedQty: 1,
    reservations: [{ orderId: asOrderId(String(pkg2._id)), qty: 1, expireAt: T0 + HOUR_MS, paid: true }],
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1], [COLLECTIONS.USERS, w2],
    [COLLECTIONS.ORDER_PACKAGES, pkg1], [COLLECTIONS.ORDER_PACKAGES, pkg2],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkg1._id, 1), pkg1._id, w1._id, { expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkg2._id, 1), pkg2._id, w2._id, { expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.WEAVER_STOCK, stk1], [COLLECTIONS.WEAVER_STOCK, stk2],
  ]);

  const dirtyRes = await revertPendingOffersAndAlertDirtyAddress(h.db, w1._id, "测试改址", T0 + 1000);
  assert.equal(dirtyRes.revertedOfferCount, 1);
  const stk1After = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stkId1);
  assert.equal(stk1After?.reservedQty, 0);
  assert.equal(stk1After?.availableQty, 1);
  assert.equal(stk1After?.reservations.length, 0);

  await setWeaverOrderAcceptance(h.db, { weaverId: w2._id, acceptingOrders: false, nowUtcMs: T0 + 2000 });
  const stk2After = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stkId2);
  assert.equal(stk2After?.reservedQty, 0);
  assert.equal(stk2After?.availableQty, 1);
  assert.equal(stk2After?.reservations.length, 0);

  await assert.rejects(
    () => generateBagStickerBatch(h.db, { weaverId: w1._id, batchId: "   ", codes: ["W1-B260101-001"], nowUtcMs: T0 + 3000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR && err.message.includes("批次号与袋码列表不能为空"),
  );
});

test("dispatchPoolTick quarantines pre-existing empty-orderIds packages into manual_hold with critical alert without starving healthy siblings", async () => {
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const colMap = (name: string): Map<string, Record<string, unknown>> => {
    let m = store.get(name);
    if (!m) { m = new Map(); store.set(name, m); }
    return m;
  };
  const buildQuery = (name: string, filter: Record<string, unknown>, offset = 0, sortSpec?: { field: string; order: "asc" | "desc" }): WxCloudQuery => ({
    orderBy: (field, order) => buildQuery(name, filter, offset, { field, order }),
    skip: (s) => buildQuery(name, filter, s, sortSpec),
    limit: (lim) => ({
      get: async () => {
        let rows = [...colMap(name).entries()]
          .map(([id, d]) => ({ ...structuredClone(d), _id: id }))
          .filter((doc) => matchesDbFilter(doc as Record<string, unknown>, filter as DbFilter));
        if (sortSpec) {
          rows = rows.sort((a, b) => {
            const av = (a as Record<string, unknown>)[sortSpec.field] as number | string | undefined;
            const bv = (b as Record<string, unknown>)[sortSpec.field] as number | string | undefined;
            const cmp = (av ?? 0) < (bv ?? 0) ? -1 : (av ?? 0) > (bv ?? 0) ? 1 : 0;
            return sortSpec.order === "desc" ? -cmp : cmp;
          });
        }
        return { data: rows.slice(offset, offset + lim) };
      },
    }),
  });
  const rawDb: WxCloudDatabase = {
    collection: (name) => ({
      doc: (id) => ({
        get: async () => { const found = colMap(name).get(id); return found ? { data: structuredClone(found) } : {}; },
        set: async ({ data }) => { colMap(name).set(id, structuredClone(data)); return {}; },
        remove: async () => ({ stats: { removed: colMap(name).delete(id) ? 1 : 0 } }),
      }),
      add: async ({ data }) => {
        const id = String(data._id ?? "");
        if (colMap(name).has(id)) throw new Error("errCode: -502001 duplicate key");
        const cp = structuredClone(data);
        delete cp._id;
        colMap(name).set(id, cp);
        return {};
      },
      where: (q) => buildQuery(name, q),
    }),
    runTransaction: async (fn) => fn(rawDb),
  };
  const seedRaw = (col: string, id: string, doc: object) => {
    const cp = structuredClone(doc) as Record<string, unknown>;
    delete cp._id;
    colMap(col).set(id, cp);
  };

  const wxDb = new WxCloudDbAdapter(rawDb);
  await seedCatalog(wxDb, { now: T0 });
  const wStock = mkWeaver("usr_w6_empty_stk", {
    weaverNo: "ZJ26651", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240,
  });
  const wMto = mkWeaver("usr_w6_empty_mto", {
    weaverNo: "ZJ26652", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240,
  });
  const badStockPkg = mkPkg("pkg_w6_empty_stk_bad", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - 2 * MINUTE_MS,
    orderIds: [], externalOrderIds: [], isReadyStockReuse: true, attemptCount: 0, totalMin: 60,
  });
  const goodStockPkg = mkPkg("pkg_w6_empty_stk_good", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS,
    isReadyStockReuse: true, attemptCount: 0, totalMin: 60,
  });
  const badMtoPkg = mkPkg("pkg_w6_empty_mto_bad", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - 2 * MINUTE_MS,
    orderIds: [], externalOrderIds: [], isReadyStockReuse: false, attemptCount: 0, totalMin: 60,
  });
  const badConfirmingPkg = mkPkg("pkg_w6_empty_cfm_bad", {
    channel: "mp_wechat", status: "confirming", dispatchableAt: T0 - 2 * MINUTE_MS,
    orderIds: [], externalOrderIds: [], isReadyStockReuse: false, attemptCount: 0, totalMin: 60,
  });
  const badMalformedPkg = mkPkg("pkg_w6_malformed_orderids_bad", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - 2 * MINUTE_MS,
    orderIds: [], externalOrderIds: [], isReadyStockReuse: false, attemptCount: 0, totalMin: 60,
  });
  const badMalformedRaw = {
    ...badMalformedPkg,
    orderIds: undefined,
    externalOrderIds: undefined,
  } as unknown as OrderPackageDoc;
  const stk = mkStock(wStock._id, "TZ-SASA-01", {
    availableQty: 1, reservedQty: 0, reservations: [],
  });
  await wxDb.insert(COLLECTIONS.USERS, wStock);
  await wxDb.insert(COLLECTIONS.USERS, wMto);
  await wxDb.insert(COLLECTIONS.ORDER_PACKAGES, goodStockPkg);
  await wxDb.insert(COLLECTIONS.WEAVER_STOCK, stk);

  await assert.rejects(
    () => wxDb.insert(COLLECTIONS.ORDER_PACKAGES, badStockPkg),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION && err.message.includes("requires non-empty orderIds"),
    "insert must remain fail-closed for empty orderIds",
  );

  seedRaw(COLLECTIONS.ORDER_PACKAGES, badStockPkg._id, badStockPkg);
  seedRaw(COLLECTIONS.ORDER_PACKAGES, badMtoPkg._id, badMtoPkg);
  seedRaw(COLLECTIONS.ORDER_PACKAGES, badConfirmingPkg._id, badConfirmingPkg);
  seedRaw(COLLECTIONS.ORDER_PACKAGES, badMalformedPkg._id, badMalformedRaw);

  const tick = await dispatchPoolTick(wxDb, { nowUtcMs: T0, maxSimultaneousOffersPerWeaver: 1 });
  assert.equal(tick.movedToManualHold, 4, `expected all 4 empty/malformed-orderIds packages quarantined into manual_hold, got ${JSON.stringify(tick)}`);
  assert.equal(tick.dispatchedCount, 1, `expected only healthy sibling dispatched, got ${JSON.stringify(tick)}`);

  const badStockAfter = await wxDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, badStockPkg._id);
  const badMtoAfter = await wxDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, badMtoPkg._id);
  const badConfirmingAfter = await wxDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, badConfirmingPkg._id);
  const badMalformedAfter = await wxDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, badMalformedPkg._id);
  const goodStockAfter = await wxDb.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, goodStockPkg._id);
  assert.equal(badStockAfter?.status, "manual_hold");
  assert.equal(badMtoAfter?.status, "manual_hold");
  assert.equal(badConfirmingAfter?.status, "manual_hold");
  assert.equal(badMalformedAfter?.status, "manual_hold");
  assert.deepEqual(badMalformedAfter?.orderIds, []);
  assert.equal(goodStockAfter?.status, "offered");

  const offersBadMto = await wxDb.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, { packageId: badMtoPkg._id });
  assert.equal(offersBadMto.length, 0, "empty-orderIds made-to-order package must never create a dispatch offer");

  for (const badId of [badStockPkg._id, badMtoPkg._id, badConfirmingPkg._id, badMalformedPkg._id]) {
    const tkt = await wxDb.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_dispatch_hold_${badId}`));
    assert.equal(tkt?.alertSeverity, "critical");
    assert.match(tkt?.content ?? "", /orderIds 为空/);
    assert.match(tkt?.content ?? "", /无关联订单号/);
  }

  for (const badId of [badStockPkg._id, badMtoPkg._id, badConfirmingPkg._id, badMalformedPkg._id]) {
    const notice = await wxDb.get<NotificationDoc>(
      COLLECTIONS.NOTIFICATIONS,
      asNotificationId(`alert_dispatch_hold_${badId}_0`),
    );
    assert.equal(notice?.channel, "system_alert");
    assert.equal(notice?.scene, "dispatch_manual_hold");
  }

  for (const nonArrayOrderIds of ["ab", {}]) {
    const prevMalformed = {
      ...badMalformedPkg,
      status: "waiting_dispatch" as const,
      orderIds: nonArrayOrderIds,
    } as unknown as OrderPackageDoc;
    const nextMalformed = {
      ...badMalformedPkg,
      status: "manual_hold" as const,
      orderIds: nonArrayOrderIds,
    } as unknown as OrderPackageDoc;
    assert.throws(
      () => assertUniversalSingleDocInvariant(COLLECTIONS.ORDER_PACKAGES, nextMalformed, prevMalformed),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
      `expected manual_hold with non-array orderIds (${JSON.stringify(nonArrayOrderIds)}) to fail closed`,
    );
  }
});

test("PR-17.1: dual-channel dispatch -> reject/redispatch -> accept -> head-of-queue & capacity -> submit -> blind QC reject/pass -> seal", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const wMp1 = mkWeaver("usr_pr17_mp1", {
    weaverNo: "ZJ26701", pool: "mp", acceptingOrders: true, dailyCapacityMin: 120,
    cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", defaultSendAddrId: "addr_pr17_mp1",
  });
  const wMp2 = mkWeaver("usr_pr17_mp2", {
    weaverNo: "ZJ26702", pool: "mp", acceptingOrders: true, dailyCapacityMin: 120,
    cityQuotaKey: "浙江省-宁波市", regionCode: "jzh", defaultSendAddrId: "addr_pr17_mp2",
  });
  const wLive1 = mkWeaver("usr_pr17_live1", {
    weaverNo: "ZJ26703", pool: "live", acceptingOrders: true, dailyCapacityMin: 120,
    doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26703-甲",
    cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", defaultSendAddrId: "addr_pr17_live1",
  });
  const wLive2 = mkWeaver("usr_pr17_live2", {
    weaverNo: "ZJ26704", pool: "live", acceptingOrders: true, dailyCapacityMin: 120,
    doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26704-乙",
    cityQuotaKey: "浙江省-温州市", regionCode: "jzh", defaultSendAddrId: "addr_pr17_live2",
  });
  const wLiveOtherShop = mkWeaver("usr_pr17_live_d2", {
    weaverNo: "ZJ26705", pool: "live", acceptingOrders: true, dailyCapacityMin: 240,
    doudianShopId: "D2", doudianAddrSyncState: "synced", doudianAddressAlias: "D2-ZJ26705-丙",
    cityQuotaKey: "浙江省-杭州市", regionCode: "jzh", defaultSendAddrId: "addr_pr17_live_d2",
  });
  const pkgMp = mkPkg("pkg_pr17_mp", {
    channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_pr17_mp"], status: "waiting_dispatch",
    dispatchableAt: T0 - MINUTE_MS, totalMin: 60, reviewMode: "required", buyerProvince: "浙江省",
  });
  const pkgDy = mkPkg("pkg_pr17_dy", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", orderIds: ["ord_pr17_dy"],
    externalOrderIds: ["DY_PR17_001"], status: "waiting_dispatch",
    dispatchableAt: T0 - MINUTE_MS, totalMin: 60, reviewMode: "required", buyerProvince: "浙江省",
  });
  const pkgMpOverCap = mkPkg("pkg_pr17_mp_cap", {
    channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_pr17_mp_cap"], status: "waiting_dispatch",
    dispatchableAt: T0 - MINUTE_MS, totalMin: 360, reviewMode: "required", buyerProvince: "浙江省",
  });
  const pkgDyInCap = mkPkg("pkg_pr17_dy_cap", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", orderIds: ["ord_pr17_dy_cap"],
    externalOrderIds: ["DY_PR17_002"], status: "waiting_dispatch",
    dispatchableAt: T0 - MINUTE_MS, totalMin: 300, reviewMode: "required", buyerProvince: "浙江省",
  });
  const rev = await upsertReviewerAccount(h.db, { username: "rev_pr17", password: "Password123!", displayName: "盲审PR17", nowUtcMs: T0 });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wMp1], [COLLECTIONS.USERS, wMp2], [COLLECTIONS.USERS, wLive1], [COLLECTIONS.USERS, wLive2], [COLLECTIONS.USERS, wLiveOtherShop],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_mp1", wMp1._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_mp2", wMp2._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_live1", wLive1._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_live2", wLive2._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_live_d2", wLiveOtherShop._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_buyer", "usr_buyer_default", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_mp", { receiverAddrId: "addr_pr17_buyer" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_dy", { channel: "douyin_online" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_mp_cap", { receiverAddrId: "addr_pr17_buyer" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_dy_cap", { channel: "douyin_online" })],
    [COLLECTIONS.ORDER_PACKAGES, pkgMp], [COLLECTIONS.ORDER_PACKAGES, pkgDy],
    [COLLECTIONS.ORDER_PACKAGES, pkgMpOverCap], [COLLECTIONS.ORDER_PACKAGES, pkgDyInCap],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-MP-01", wMp2._id)],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-DY-01", wLive2._id)],
  ]);

  const tick1 = await dispatchPoolTick(h.db, { nowUtcMs: T0, mpHorizonDays: 2, liveHorizonDays: 5 });
  assert.equal(tick1.dispatchedCount, 3);
  assert.equal(tick1.movedToManualHold, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMpOverCap._id))?.status, "manual_hold");
  const mpOff1 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMp._id);
  const dyOff1 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDy._id);
  const dyCapOff = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDyInCap._id);
  assert.ok(mpOff1?.assignedWeaverId === wMp1._id || mpOff1?.assignedWeaverId === wMp2._id, "mp_wechat should prefer mp pool over live pool");
  assert.ok(dyOff1?.assignedWeaverId === wLive1._id || dyOff1?.assignedWeaverId === wLive2._id, "douyin_online must only route to matching D1 synced live weaver");
  assert.notEqual(dyOff1?.assignedWeaverId, wLiveOtherShop._id);
  assert.notEqual(dyCapOff?.assignedWeaverId, wLiveOtherShop._id);

  const firstMpWeaver = mpOff1!.assignedWeaverId!;
  const firstDyWeaver = dyOff1!.assignedWeaverId!;
  assert.equal((await respondDispatchOffer(h.db, { packageId: pkgMp._id, weaverId: firstMpWeaver, action: "reject", nowUtcMs: T0 + 1000 })).status, "waiting_dispatch");
  assert.equal((await respondDispatchOffer(h.db, { packageId: pkgDy._id, weaverId: firstDyWeaver, action: "reject", nowUtcMs: T0 + 1000 })).status, "waiting_dispatch");
  const tick2 = await dispatchPoolTick(h.db, { nowUtcMs: T0 + 2000, mpHorizonDays: 2, liveHorizonDays: 5 });
  assert.equal(tick2.dispatchedCount, 2);
  const mpOff2 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMp._id);
  const dyOff2 = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgDy._id);
  assert.notEqual(mpOff2?.assignedWeaverId, firstMpWeaver);
  assert.notEqual(dyOff2?.assignedWeaverId, firstDyWeaver);
  const finalMpWeaver = mpOff2!.assignedWeaverId!;
  const finalDyWeaver = dyOff2!.assignedWeaverId!;
  await putMany(h.db, [
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-MP-WIN", finalMpWeaver)],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-DY-WIN", finalDyWeaver)],
  ]);

  const accMp = await respondDispatchOffer(h.db, { packageId: pkgMp._id, weaverId: finalMpWeaver, action: "accept", nowUtcMs: T0 + 3000 });
  const accDy = await respondDispatchOffer(h.db, { packageId: pkgDy._id, weaverId: finalDyWeaver, action: "accept", nowUtcMs: T0 + 3000 });
  assert.deepEqual([accMp.status, accMp.queueSeq], ["making", 1]);
  assert.deepEqual([accDy.status, accDy.queueSeq], ["making", 1]);

  const pkgMp2 = mkPkg("pkg_pr17_mp_q2", {
    channel: "mp_wechat", status: "offered", assignedWeaverId: finalMpWeaver, attemptCount: 1, totalMin: 60, reviewMode: "required",
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgMp2],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgMp2._id, 1), pkgMp2._id, finalMpWeaver, { expireAt: T0 + HOUR_MS })],
  ]);
  const accMp2 = await respondDispatchOffer(h.db, { packageId: pkgMp2._id, weaverId: finalMpWeaver, action: "accept", nowUtcMs: T0 + 3500 });
  assert.equal(accMp2.queueSeq, 2);
  await assert.rejects(
    () => getHeadPatternForWeaver(h.db, { packageId: pkgMp2._id, weaverId: finalMpWeaver, nowUtcMs: T0 + 3600 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    "non-head package must not unlock pattern",
  );
  await assert.rejects(
    () => submitFinishedWork(h.db, { packageId: pkgMp2._id, weaverId: finalMpWeaver, photoSlots: { frontOnScaleCard: "f", sidePlumpness: "s" }, imageHashes: ["h_q2"], nowUtcMs: T0 + 3600 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    "non-head package must not submit finished work",
  );
  const pat = await getHeadPatternForWeaver(h.db, { packageId: pkgMp._id, weaverId: finalMpWeaver, nowUtcMs: T0 + 3700 });
  assert.ok(pat.pattern._id);

  const subMp1 = await submitFinishedWork(h.db, {
    packageId: pkgMp._id, weaverId: finalMpWeaver,
    photoSlots: { frontOnScaleCard: "cloud://mp_f1.jpg", sidePlumpness: "cloud://mp_s1.jpg" },
    imageHashes: ["h_pr17_mp1"], nowUtcMs: T0 + 4000,
  });
  assert.equal(subMp1.nextStatus, "photo_review");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMp2._id))?.queueSeq, 2);
  const blindCard = await getBlindReviewCardForReviewer(h.db, { reviewId: subMp1.reviewId!, reviewerId: rev._id });
  assert.equal("weaverId" in blindCard, false);
  await submitReviewerDecision(h.db, {
    reviewId: subMp1.reviewId!, reviewerId: rev._id, verdict: "reject", partTags: [REVIEW_REJECT_PART_TAGS[0]!], dwellMs: 2500, nowUtcMs: T0 + 5000,
  });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMp._id))?.status, "making");
  await assert.rejects(
    () => sealAndSubmitShipment(h.db, {
      packageId: pkgMp._id, weaverId: finalMpWeaver, bagStickerCode: "PR17-MP-WIN", sealedPhotoFileId: "cloud://seal_fail.jpg",
      logisticsPort: h.ports.logistics, nowUtcMs: T0 + 5100,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    "QC-rejected package must never be sealable/shippable",
  );
  assert.equal(await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgMp._id)), null);

  const subMp2 = await submitFinishedWork(h.db, {
    packageId: pkgMp._id, weaverId: finalMpWeaver,
    photoSlots: { frontOnScaleCard: "cloud://mp_f2.jpg", sidePlumpness: "cloud://mp_s2.jpg" },
    imageHashes: ["h_pr17_mp2"], nowUtcMs: T0 + 6000,
  });
  const subDy = await submitFinishedWork(h.db, {
    packageId: pkgDy._id, weaverId: finalDyWeaver,
    photoSlots: { frontOnScaleCard: "cloud://dy_f1.jpg", sidePlumpness: "cloud://dy_s1.jpg" },
    imageHashes: ["h_pr17_dy1"], nowUtcMs: T0 + 6000,
  });
  await submitReviewerDecision(h.db, { reviewId: subMp2.reviewId!, reviewerId: rev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: T0 + 7000 });
  await submitReviewerDecision(h.db, { reviewId: subDy.reviewId!, reviewerId: rev._id, verdict: "exquisite", dwellMs: 2500, nowUtcMs: T0 + 7000 });

  const pickupsBefore = h.ports.logs.pickups.length;
  const sealMp = await sealAndSubmitShipment(h.db, {
    packageId: pkgMp._id, weaverId: finalMpWeaver, bagStickerCode: "PR17-MP-WIN", sealedPhotoFileId: "cloud://mp_seal.jpg",
    logisticsPort: h.ports.logistics, shippingPort: h.ports.shipping, nowUtcMs: T0 + 8000,
  });
  assert.equal(sealMp.status, "ready_to_ship");
  assert.equal(sealMp.expectedPickupText, undefined);
  assert.equal(h.ports.logs.pickups.length, pickupsBefore + 1, "mp_wechat seal must schedule kuaidi100 pickup once");
  const mpShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgMp._id));
  assert.equal(mpShip?.fulfillMode, "kuaidi100_pickup");
  assert.equal(mpShip?.receiverAddrId, "addr_pr17_buyer");
  assert.equal(mpShip?.doudianAddressAlias, undefined);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMp2._id))?.queueSeq, 1);

  const pickupsBeforeDy = h.ports.logs.pickups.length;
  const sealDy = await sealAndSubmitShipment(h.db, {
    packageId: pkgDy._id, weaverId: finalDyWeaver, bagStickerCode: "PR17-DY-WIN", sealedPhotoFileId: "cloud://dy_seal.jpg",
    logisticsPort: h.ports.logistics, shippingPort: h.ports.shipping, nowUtcMs: T0 + 8000,
  });
  assert.equal(sealDy.status, "ready_to_ship");
  assert.ok(sealDy.expectedPickupText, "douyin_online seal must compute expectedPickupText");
  assert.equal(h.ports.logs.pickups.length, pickupsBeforeDy, "douyin_online seal must NOT call kuaidi100 pickup");
  const dyShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgDy._id));
  assert.equal(dyShip?.fulfillMode, "douyin_online");
  assert.equal(dyShip?.receiverAddrId, undefined);
  assert.ok(dyShip?.doudianAddressAlias?.startsWith("D1-"));
});

test("PR-17.2: concurrent and sequential duplicate sealing produce zero duplicate shipments/pickups across both channels", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const wMp = mkWeaver("usr_pr17_dup_mp", { weaverNo: "ZJ26711", pool: "mp", defaultSendAddrId: "addr_pr17_d_mp" });
  const wDy = mkWeaver("usr_pr17_dup_dy", {
    weaverNo: "ZJ26712", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26712-重封", defaultSendAddrId: "addr_pr17_d_dy",
  });
  const pkgMp = mkPkg("pkg_pr17_dup_mp", {
    channel: "mp_wechat", orderIds: ["ord_pr17_dup_mp"], assignedWeaverId: wMp._id, status: "awaiting_seal",
  });
  const pkgDy = mkPkg("pkg_pr17_dup_dy", {
    channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", orderIds: ["ord_pr17_dup_dy"],
    externalOrderIds: ["DY_DUP_1"], assignedWeaverId: wDy._id, status: "awaiting_seal",
  });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wMp], [COLLECTIONS.USERS, wDy],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_d_mp", wMp._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_d_dy", wDy._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_d_recv", "usr_buyer_default", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_dup_mp", { receiverAddrId: "addr_pr17_d_recv" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_dup_dy", { channel: "douyin_online" })],
    [COLLECTIONS.ORDER_PACKAGES, pkgMp], [COLLECTIONS.ORDER_PACKAGES, pkgDy],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-DUP-MP", wMp._id)],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-DUP-DY", wDy._id)],
  ]);

  const mpRace = await Promise.allSettled([
    sealAndSubmitShipment(h.db, { packageId: pkgMp._id, weaverId: wMp._id, bagStickerCode: "PR17-DUP-MP", sealedPhotoFileId: "cloud://s_mp.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 100 }),
    sealAndSubmitShipment(h.db, { packageId: pkgMp._id, weaverId: wMp._id, bagStickerCode: "PR17-DUP-MP", sealedPhotoFileId: "cloud://s_mp.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 100 }),
  ]);
  assert.equal(mpRace.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(mpRace.filter((r) => r.status === "rejected").length, 1);
  assert.equal(h.ports.logs.pickups.length, 1, "concurrent MP seal must call scheduleDoorstepPickup strictly once");

  const dyRace = await Promise.allSettled([
    sealAndSubmitShipment(h.db, { packageId: pkgDy._id, weaverId: wDy._id, bagStickerCode: "PR17-DUP-DY", sealedPhotoFileId: "cloud://s_dy.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 100 }),
    sealAndSubmitShipment(h.db, { packageId: pkgDy._id, weaverId: wDy._id, bagStickerCode: "PR17-DUP-DY", sealedPhotoFileId: "cloud://s_dy.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 100 }),
  ]);
  assert.equal(dyRace.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(dyRace.filter((r) => r.status === "rejected").length, 1);
  assert.equal(h.ports.logs.pickups.length, 1, "concurrent Douyin seal must make zero kuaidi100 calls");

  await assert.rejects(
    () => sealAndSubmitShipment(h.db, { packageId: pkgMp._id, weaverId: wMp._id, bagStickerCode: "PR17-DUP-MP", sealedPhotoFileId: "cloud://s_mp.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 200 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () => sealAndSubmitShipment(h.db, { packageId: pkgDy._id, weaverId: wDy._id, bagStickerCode: "PR17-DUP-DY", sealedPhotoFileId: "cloud://s_dy.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 200 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
  );
  assert.equal((await h.db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { packageId: pkgMp._id })).length, 1);
  assert.equal((await h.db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { packageId: pkgDy._id })).length, 1);
  assert.equal((await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, asBagStickerId(bagStickerId("PR17-DUP-MP"))))?.boundPackageId, pkgMp._id);
  assert.equal(h.ports.logs.pickups.length, 1);
});

test("PR-17.3: dispatch tx eligibility TOCTOU, accept penalty/unsealed-head seq, skip-QC head-of-queue TOCTOU, and channel sweep/noshow guards", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const wCreditDrop = mkWeaver("usr_pr17_cdrop", { weaverNo: "ZJ26721", pool: "mp", acceptingOrders: true, creditScore: 80, dailyCapacityMin: 240 });
  const pkgCredit = mkPkg("pkg_pr17_cdrop", { channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, totalMin: 60 });
  await putMany(h.db, [[COLLECTIONS.USERS, wCreditDrop], [COLLECTIONS.ORDER_PACKAGES, pkgCredit]]);

  const origTx = h.db.transaction.bind(h.db);
  let dropped = false;
  const creditRaceDb = Object.create(h.db) as InMemoryDb;
  creditRaceDb.transaction = async (fn) => {
    if (!dropped) {
      dropped = true;
      await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wCreditDrop._id, () => true, (u) => ({ ...u, creditScore: 50, updatedAt: T0 + 1 }));
    }
    return origTx(fn);
  };
  const tickDrop = await dispatchPoolTick(creditRaceDb, { nowUtcMs: T0 });
  assert.equal(tickDrop.dispatchedCount, 0, "in-tx creditScore drop must abort dispatch");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgCredit._id))?.status, "waiting_dispatch");

  const hRest = createHarness();
  await seedCatalog(hRest.db, { now: T0 });
  const todayYmd = formatCstYmd(T0);
  const wRest = mkWeaver("usr_pr17_rest", { weaverNo: "ZJ26722", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240 });
  const pkgRest = mkPkg("pkg_pr17_rest", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, isReadyStockReuse: true, totalMin: 60,
  });
  await putMany(hRest.db, [
    [COLLECTIONS.USERS, wRest],
    [COLLECTIONS.ORDER_PACKAGES, pkgRest],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wRest._id, "TZ-SASA-01", { availableQty: 1, reservedQty: 0, reservations: [] })],
  ]);
  const origRestTx = hRest.db.transaction.bind(hRest.db);
  let rested = false;
  const restRaceDb = Object.create(hRest.db) as InMemoryDb;
  restRaceDb.transaction = async (fn) => {
    if (!rested) {
      rested = true;
      await hRest.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wRest._id, () => true, (u) => ({ ...u, restDays: [todayYmd], updatedAt: T0 + 1 }));
    }
    return origRestTx(fn);
  };
  const tickRest = await dispatchPoolTick(restRaceDb, { nowUtcMs: T0 });
  assert.equal(tickRest.dispatchedCount, 0, "in-tx restDays update must abort ready-stock dispatch");
  assert.equal((await hRest.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgRest._id))?.status, "waiting_dispatch");

  const wPen = mkWeaver("usr_pr17_pen", { weaverNo: "ZJ26723", pool: "mp", penaltyPauseUntil: T0 + DAY_MS });
  const pkgPen = mkPkg("pkg_pr17_pen", { channel: "mp_wechat", status: "offered", assignedWeaverId: wPen._id, attemptCount: 1 });
  const wHead = mkWeaver("usr_pr17_head", { weaverNo: "ZJ26724", pool: "mp", defaultSendAddrId: "addr_pr17_head" });
  const pkgSealHead = mkPkg("pkg_pr17_shead", { channel: "mp_wechat", status: "awaiting_seal", assignedWeaverId: wHead._id });
  const pkgNewOffer = mkPkg("pkg_pr17_newoff", { channel: "mp_wechat", status: "offered", assignedWeaverId: wHead._id, attemptCount: 1 });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wPen], [COLLECTIONS.ORDER_PACKAGES, pkgPen],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgPen._id, 1), pkgPen._id, wPen._id, { expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.USERS, wHead], [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_head", wHead._id, "weaver_send")],
    [COLLECTIONS.ORDER_PACKAGES, pkgSealHead], [COLLECTIONS.ORDER_PACKAGES, pkgNewOffer],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgNewOffer._id, 1), pkgNewOffer._id, wHead._id, { expireAt: T0 + HOUR_MS })],
  ]);
  await assert.rejects(
    () => respondDispatchOffer(h.db, { packageId: pkgPen._id, weaverId: wPen._id, action: "accept", nowUtcMs: T0 + 100 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    "penalty-paused weaver must be blocked from accepting offer",
  );
  const accBehindHead = await respondDispatchOffer(h.db, { packageId: pkgNewOffer._id, weaverId: wHead._id, action: "accept", nowUtcMs: T0 + 100 });
  assert.equal(accBehindHead.queueSeq, 2, "accepting while awaiting_seal head exists must assign queueSeq=2 directly");

  const pkgSkip = mkPkg("pkg_pr17_skip_toctou", {
    channel: "mp_wechat", orderIds: ["ord_pr17_skip"], assignedWeaverId: wHead._id,
    status: "making", queueSeq: 1, reviewMode: "skip",
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_skip")],
    [COLLECTIONS.ORDER_PACKAGES, pkgSkip],
    [COLLECTIONS.BAG_STICKERS, mkSticker("PR17-SKIP-01", wHead._id)],
  ]);
  let bumpedSeq = false;
  const seqRaceDb = Object.create(h.db) as InMemoryDb;
  seqRaceDb.transaction = async (fn) => {
    if (!bumpedSeq) {
      bumpedSeq = true;
      await atomicPatchStateDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgSkip._id, () => true, (cur) => ({ queueSeq: 2, version: cur.version + 1 }));
    }
    return origTx(fn);
  };
  await assert.rejects(
    () => submitFinishedWork(seqRaceDb, {
      packageId: pkgSkip._id, weaverId: wHead._id,
      photoSlots: { frontOnScaleCard: "cloud://sk_f.jpg", sidePlumpness: "cloud://sk_s.jpg" },
      imageHashes: ["h_pr17_skip"], bagStickerCode: "PR17-SKIP-01", sealedPhotoFileId: "cloud://sk_seal.jpg",
      nowUtcMs: T0 + 200,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT,
    "skip-QC direct seal must reject if queueSeq is no longer 1 inside tx",
  );

  const pkgDyCorrupt = mkPkg("pkg_pr17_dy_corrupt", {
    channel: "douyin_online", poolTarget: "live", assignedWeaverId: wHead._id, status: "ready_to_ship",
  });
  const shipDyCorrupt = mkShipment(pkgDyCorrupt._id, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" });
  const pkgMpSelfShip = mkPkg("pkg_pr17_mp_self", {
    channel: "mp_wechat", assignedWeaverId: wHead._id, status: "ready_to_ship",
  });
  const shipMpSelfShip = mkShipment(pkgMpSelfShip._id, { fulfillMode: "weaver_self_ship", status: "pickup_scheduled", trackingNo: "SF1234567890" });
  const pkgMpDouyinShip = mkPkg("pkg_pr17_mp_dy_ship", {
    channel: "mp_wechat", assignedWeaverId: wHead._id, status: "ready_to_ship",
  });
  const shipMpDouyinShip = mkShipment(pkgMpDouyinShip._id, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YT9988776655" });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgDyCorrupt], [COLLECTIONS.SHIPMENTS, shipDyCorrupt],
    [COLLECTIONS.ORDER_PACKAGES, pkgMpSelfShip], [COLLECTIONS.SHIPMENTS, shipMpSelfShip],
    [COLLECTIONS.ORDER_PACKAGES, pkgMpDouyinShip], [COLLECTIONS.SHIPMENTS, shipMpDouyinShip],
  ]);
  const sweepRes = await sweepUnscheduledMpPickups(h.db, h.ports.logistics, T0 + 300);
  assert.equal(sweepRes.retriedCount, 0, "douyin_online package must never be retried by sweepUnscheduledMpPickups");
  await assert.rejects(
    () => weaverReportCourierNoShow(h.db, { packageId: pkgMpSelfShip._id, weaverId: wHead._id, nowUtcMs: T0 + 400 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "mp_wechat self_ship shipment must not fall into Douyin auto-reship",
  );
  await assert.rejects(
    () => weaverReportCourierNoShow(h.db, { packageId: pkgMpDouyinShip._id, weaverId: wHead._id, nowUtcMs: T0 + 400 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    "mp_wechat package with mismatched douyin_online shipment must not queue Douyin auto-reship",
  );
});

test("PR-17.4: interrogate regressions — QC cooldown/ABA/prior-reject, shippingMode TOCTOU, ready-stock queue compaction, address anti-self, creditScore, in-tx capacity, resting stock, and voided trackingNo", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const revAcc = await upsertReviewerAccount(h.db, { username: "rev_pr17_4", password: "Password123!", displayName: "盲审4", nowUtcMs: T0 });

  const wQc = mkWeaver("usr_pr17_4_qc", {
    weaverNo: "ZJ26731", pool: "mp", shippingMode: "auto_pickup", qcTier: "skip", completedOrderCount: 25, defaultSendAddrId: "addr_pr17_4_qc",
  });
  const pkgHead = mkPkg("pkg_pr17_4_head", { channel: "mp_wechat", orderIds: ["ord_pr17_4_h"], assignedWeaverId: wQc._id, status: "making", queueSeq: 1, reviewMode: "skip" });
  const pkgOther = mkPkg("pkg_pr17_4_other", { channel: "mp_wechat", orderIds: ["ord_pr17_4_o"], assignedWeaverId: wQc._id, status: "photo_review", aftersaleState: "pending_review", reviewMode: "required" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wQc],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_4_qc", wQc._id, "weaver_send")],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_4_h")],
    [COLLECTIONS.ORDER_PACKAGES, pkgHead],
    [COLLECTIONS.ORDER_PACKAGES, pkgOther],
    [COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_pr17_4_other", { targetId: pkgOther._id, weaverId: wQc._id, status: "pending" })],
    [COLLECTIONS.BAG_STICKERS, mkSticker("STK-PR17-4-QC", wQc._id)],
  ]);
  const origTx = h.db.transaction.bind(h.db);
  let rejFired = false;
  const qcRaceDb = Object.create(h.db) as InMemoryDb;
  qcRaceDb.transaction = async (fn) => {
    if (!rejFired) {
      rejFired = true;
      await submitReviewerDecision(h.db, { reviewId: "rev_pr17_4_other", reviewerId: revAcc._id, verdict: "reject", partTags: [REVIEW_REJECT_PART_TAGS[0]!], dwellMs: 3000, nowUtcMs: T0 + 10 });
    }
    return origTx(fn);
  };
  await assert.rejects(
    () => submitFinishedWork(qcRaceDb, {
      packageId: pkgHead._id, weaverId: wQc._id,
      photoSlots: { frontOnScaleCard: "cloud://f4.jpg", sidePlumpness: "cloud://s4.jpg" },
      imageHashes: ["h_pr17_4_qc"], bagStickerCode: "STK-PR17-4-QC", sealedPhotoFileId: "cloud://seal4.jpg", nowUtcMs: T0 + 20,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT,
    "cross-package QC reject cooldown TOCTOU must abort skip-QC direct seal",
  );
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wQc._id, () => true, (u) => ({ ...u, qcRejectCooldownOrders: 0, qcTier: "skip" }));
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_pr17_4_prior_rej", { targetId: pkgHead._id, weaverId: wQc._id, status: "rejected" }));
  const resubAfterRej = await submitFinishedWork(h.db, {
    packageId: pkgHead._id, weaverId: wQc._id,
    photoSlots: { frontOnScaleCard: "cloud://f4b.jpg", sidePlumpness: "cloud://s4b.jpg" },
    imageHashes: ["h_pr17_4_qcb"], bagStickerCode: "STK-PR17-4-QC", sealedPhotoFileId: "cloud://seal4b.jpg", nowUtcMs: T0 + 30,
  });
  assert.equal(resubAfterRej.nextStatus, "photo_review", "package with prior rejected QC must never skip re-QC even after cooldown clears");

  const wSm = mkWeaver("usr_pr17_4_sm", { weaverNo: "ZJ26732", pool: "mp", shippingMode: "auto_pickup", defaultSendAddrId: "addr_pr17_4_sm" });
  const pkgSm = mkPkg("pkg_pr17_4_sm", { channel: "mp_wechat", orderIds: ["ord_pr17_4_sm"], assignedWeaverId: wSm._id, status: "awaiting_seal" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wSm], [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_4_sm", wSm._id, "weaver_send")],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_4_b", "usr_buyer_default", "buyer_recv")],
    [COLLECTIONS.ORDERS, mkOrder("ord_pr17_4_sm", { receiverAddrId: "addr_pr17_4_b" })],
    [COLLECTIONS.ORDER_PACKAGES, pkgSm], [COLLECTIONS.BAG_STICKERS, mkSticker("STK-PR17-4-SM", wSm._id)],
  ]);
  let smSwitched = false;
  const smRaceDb = Object.create(h.db) as InMemoryDb;
  smRaceDb.transaction = async (fn) => {
    if (!smSwitched) {
      smSwitched = true;
      await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wSm._id, () => true, (u) => ({ ...u, shippingMode: "self_dropoff", updatedAt: T0 + 40 }));
    }
    return origTx(fn);
  };
  const pickupsBeforeSm = h.ports.logs.pickups.length;
  await assert.rejects(
    () => sealAndSubmitShipment(smRaceDb, { packageId: pkgSm._id, weaverId: wSm._id, bagStickerCode: "STK-PR17-4-SM", sealedPhotoFileId: "cloud://sm.jpg", logisticsPort: h.ports.logistics, nowUtcMs: T0 + 50 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT,
    "concurrent shippingMode switch must abort seal inside tx with zero pickup calls",
  );
  assert.equal(h.ports.logs.pickups.length, pickupsBeforeSm);

  const wHoq = mkWeaver("usr_pr17_4_hoq", { weaverNo: "ZJ26733", pool: "mp", defaultSendAddrId: "addr_pr17_4_hoq" });
  const pkgMk = mkPkg("pkg_pr17_4_mk", { channel: "mp_wechat", status: "offered", assignedWeaverId: wHoq._id, attemptCount: 1 });
  const pkgStk = mkPkg("pkg_pr17_4_stk", { channel: "mp_wechat", status: "offered", assignedWeaverId: wHoq._id, attemptCount: 1, isReadyStockReuse: true });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wHoq], [COLLECTIONS.ADDRESSES, mkAddr("addr_pr17_4_hoq", wHoq._id, "weaver_send")],
    [COLLECTIONS.ORDER_PACKAGES, pkgMk], [COLLECTIONS.ORDER_PACKAGES, pkgStk],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgMk._id, 1), pkgMk._id, wHoq._id, { expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgStk._id, 1), pkgStk._id, wHoq._id, { expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wHoq._id, "TZ-SASA-01", { availableQty: 1 })],
  ]);
  assert.equal((await respondDispatchOffer(h.db, { packageId: pkgMk._id, weaverId: wHoq._id, action: "accept", nowUtcMs: T0 + 60 })).queueSeq, 1);
  assert.equal((await respondDispatchOffer(h.db, { packageId: pkgStk._id, weaverId: wHoq._id, action: "accept", nowUtcMs: T0 + 70 })).status, "awaiting_seal");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgMk._id))?.queueSeq, 2, "ready-stock accept must compact making package down to queueSeq=2");

  const wAnti = mkWeaver("usr_pr17_4_anti", { weaverNo: "ZJ26734", pool: "mp", phone: "13800001111" });
  const antiAddr = mkAddr("addr_pr17_4_anti", wAnti._id, "weaver_send", { contactName: "李四", contactPhone: "13900002222", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路99号3栋501室" });
  const pkgAnti = mkPkg("pkg_pr17_4_anti", {
    channel: "mp_wechat", status: "offered", assignedWeaverId: wAnti._id, attemptCount: 1, buyerUserId: "usr_buyer_rel_4",
    buyerAntiSelfTokens: buildBuyerAntiSelfTokens({ buyerPhone: "13700003333", address: { contactName: "王五", contactPhone: "13700003333", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路99号3栋501室" } }),
  });
  const wLow = mkWeaver("usr_pr17_4_low", { weaverNo: "ZJ26735", pool: "mp", creditScore: 55 });
  const pkgLow = mkPkg("pkg_pr17_4_low", { channel: "mp_wechat", status: "offered", assignedWeaverId: wLow._id, attemptCount: 1 });
  await putMany(h.db, [
    [COLLECTIONS.USERS, wAnti], [COLLECTIONS.ADDRESSES, antiAddr], [COLLECTIONS.ORDER_PACKAGES, pkgAnti],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgAnti._id, 1), pkgAnti._id, wAnti._id, { expireAt: T0 + HOUR_MS })],
    [COLLECTIONS.USERS, wLow], [COLLECTIONS.ORDER_PACKAGES, pkgLow],
    [COLLECTIONS.DISPATCH_OFFERS, mkOffer(dispatchOfferId(pkgLow._id, 1), pkgLow._id, wLow._id, { expireAt: T0 + HOUR_MS })],
  ]);
  await assert.rejects(
    () => respondDispatchOffer(h.db, { packageId: pkgAnti._id, weaverId: wAnti._id, action: "accept", nowUtcMs: T0 + 80 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    "respondDispatchOffer must include weaver_send addresses in anti-self check",
  );
  await assert.rejects(
    () => respondDispatchOffer(h.db, { packageId: pkgLow._id, weaverId: wLow._id, action: "accept", nowUtcMs: T0 + 80 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    "respondDispatchOffer must block weaver with creditScore < 60",
  );

  const hCap = createHarness();
  await seedCatalog(hCap.db, { now: T0 });
  const wCap = mkWeaver("usr_pr17_4_cap", { weaverNo: "ZJ26736", pool: "mp", acceptingOrders: true, dailyCapacityMin: 120 });
  const pkgCap = mkPkg("pkg_pr17_4_cap", { channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, totalMin: 60 });
  await putMany(hCap.db, [[COLLECTIONS.USERS, wCap], [COLLECTIONS.ORDER_PACKAGES, pkgCap]]);
  const origCapTx = hCap.db.transaction.bind(hCap.db);
  let capZeroed = false;
  const capRaceDb = Object.create(hCap.db) as InMemoryDb;
  capRaceDb.transaction = async (fn) => {
    if (!capZeroed) {
      capZeroed = true;
      await hCap.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wCap._id, () => true, (u) => ({ ...u, dailyCapacityMin: 0, updatedAt: T0 + 1 }));
    }
    return origCapTx(fn);
  };
  assert.equal((await dispatchPoolTick(capRaceDb, { nowUtcMs: T0 })).dispatchedCount, 0, "in-tx capacity drop to 0 must abort MTO dispatch");

  const hRestStk = createHarness();
  await seedCatalog(hRestStk.db, { now: T0, styleOverrides: { requiresEnrollment: true, standardMin: 400 } });
  const wRestStk = mkWeaver("usr_pr17_4_rstk", { pool: "mp", acceptingOrders: true, dailyCapacityMin: 60, restDays: [formatCstYmd(T0)] });
  const pkgRestStk = mkPkg("pkg_pr17_4_rstk", {
    channel: "mp_wechat", status: "waiting_dispatch", dispatchableAt: T0 - MINUTE_MS, totalMin: 400,
    itemsSnapshot: [mkSnap({ skuCode: "TZ-SASA-01", standardMin: 400, saleType: "made_to_order" })],
  });
  await putMany(hRestStk.db, [
    [COLLECTIONS.USERS, wRestStk], [COLLECTIONS.WEAVER_STOCK, mkStock(wRestStk._id, "TZ-SASA-01", { availableQty: 1 })], [COLLECTIONS.ORDER_PACKAGES, pkgRestStk],
  ]);
  const restStkTick = await dispatchPoolTick(hRestStk.db, { nowUtcMs: T0 });
  assert.equal(restStkTick.movedToManualHold, 0, "resting ready-stock holder must not trigger false crafting-budget manual_hold");
  assert.equal((await hRestStk.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgRestStk._id))?.status, "waiting_dispatch");

  const pkgVoid = mkPkg("pkg_pr17_4_void", { channel: "mp_wechat", assignedWeaverId: wHoq._id, status: "ready_to_ship" });
  const shipVoid = mkShipment(pkgVoid._id, {
    fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", kuaidi100TaskId: "kd_v1", trackingNo: undefined, voidedTrackingNos: ["SF_VOIDED_999"],
  });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgVoid], [COLLECTIONS.SHIPMENTS, shipVoid]]);
  await assert.rejects(
    () => weaverReportTrackingNo(h.db, { packageId: pkgVoid._id, weaverId: wHoq._id, trackingNo: "SF_VOIDED_999", nowUtcMs: T0 + 90 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR,
    "weaverReportTrackingNo must reject already-voided tracking number",
  );
});

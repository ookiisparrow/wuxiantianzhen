import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, AppError, asNotificationId, asOrderId, asTicketId,
  type DispatchOfferDoc, type NotificationDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc, type UserDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import { InMemoryDb, assertUniversalSingleDocInvariant, matchesDbFilter, type DbFilter } from "../kit/db.ts";
import { WxCloudDbAdapter, type WxCloudDatabase, type WxCloudQuery } from "../runtime/wxCloudAdapter.ts";
import { revertPendingOffersAndAlertDirtyAddress } from "../kit/doudian.ts";
import { generateBagStickerBatch } from "../services/catalogAdmin.ts";
import {
  dispatchPoolTick, respondDispatchOffer, sweepOffersAndStalledPackages,
} from "../services/dispatch.ts";
import { setWeaverOrderAcceptance } from "../services/governance.ts";
import {
  commitDouyinImport, getDoudianCopilotStateSnapshot, resetCancelledDouyinPickup,
} from "../services/douyinCsv.ts";
import { resolvePoolMergeMin } from "../services/douyinCsv/mergeBudget.ts";
import { dispatchOfferId, shipmentId, weaverStockId } from "../kit/ids.ts";
import {
  T0, createHarness, mkOffer, mkPkg, mkShipment, mkStock, mkWeaver, putMany, seedCatalog,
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

import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, DAY_MS, HOUR_MS, MINUTE_MS, asAddressId, asFen, asOrderId, asNotificationId, asPackageId, asSkuCode, asTicketId, asTrackingNo, asUserId, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type ShipmentDoc, type TicketDoc, type UserDoc } from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  commitDouyinImport,
  dispatchPoolTick,
  getDoudianCopilotStateSnapshot,
  listTickets,
  paymentId,
  shipmentId,
  sweepExpiredUnpaidOrders,
  sweepOverdueMpPickups,
  sweepOverdueSelfShipAutoConfirm,
  sweepPendingWeChatShippingUploads,
  sweepRestockWatchNotifications,
  sweepSettleEligiblePackages,
  type WxCloudDatabase,
  type WxCloudQuery,
} from "../index.ts";
import { T0, createHarness, mkAddr, mkOrder, mkPkg, mkShipment, mkSnap, mkStyle, mkWeaver, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

test("getDoudianCopilotStateSnapshot finds cancelled pickup_scheduled shipment beyond 100 newer cancelled packages", async () => {
  const db = new InMemoryDb();
  const oldPkg = mkPkg("pkg_old_cancel_pickup", {
    channel: "douyin_online",
    poolTarget: "live",
    doudianShopId: "shop_a",
    externalOrderIds: ["DY_OLD_001"],
    status: "cancelled_full",
    aftersaleState: "cancel_pickup_pending",
    updatedAt: T0,
  });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, oldPkg);
  await db.insert(
    COLLECTIONS.SHIPMENTS,
    mkShipment(oldPkg._id, {
      fulfillMode: "douyin_online",
      status: "pickup_scheduled",
      trackingNo: "YT_OLD_CANCEL_001",
      updatedAt: T0,
    }),
  );

  const otherShopPkg = mkPkg("pkg_other_shop_cancel_pickup", {
    channel: "douyin_online",
    poolTarget: "live",
    doudianShopId: "shop_b",
    externalOrderIds: ["DY_OTHER_001"],
    status: "cancelled_made",
    aftersaleState: "cancel_pickup_pending",
    updatedAt: T0 + 1,
  });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, otherShopPkg);
  await db.insert(
    COLLECTIONS.SHIPMENTS,
    mkShipment(otherShopPkg._id, {
      fulfillMode: "douyin_online",
      status: "pickup_scheduled",
      trackingNo: "YT_OTHER_SHOP_001",
      updatedAt: T0 + 1,
    }),
  );

  for (let i = 1; i <= 110; i++) {
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg(`pkg_newer_cancel_${i}`, {
        channel: "douyin_online",
        poolTarget: "live",
        doudianShopId: "shop_a",
        externalOrderIds: [`DY_NEW_${i}`],
        status: "cancelled_full",
        updatedAt: T0 + 1000 + i,
      }),
    );
  }

  const snapShopA = await getDoudianCopilotStateSnapshot(db, { shopId: "shop_a", nowUtcMs: T0 + 20_000 });
  assert.equal(snapShopA.urgentCancelShipments.length, 1);
  assert.equal(snapShopA.urgentCancelShipments[0]?.packageId, oldPkg._id);
  assert.equal(snapShopA.urgentCancelShipments[0]?.trackingNo, "YT_OLD_CANCEL_001");
});

test("admin.overview returns oldest inTransitPackages first (updatedAt asc) beyond 30 items", async () => {
  const h = createHarness({ now: T0 + 100_000 });
  for (let i = 0; i < 35; i++) {
    const pkgId = `pkg_ship_${String(i).padStart(2, "0")}`;
    await putMany(h.db, [
      [
        COLLECTIONS.ORDER_PACKAGES,
        mkPkg(pkgId, {
          status: "shipped",
          externalOrderIds: [`EXT_${i}`],
          shippedAt: T0 + i * 1000,
          updatedAt: T0 + i * 1000,
        }),
      ],
      [
        COLLECTIONS.SHIPMENTS,
        mkShipment(pkgId, {
          status: "in_transit",
          trackingNo: `ZT_SHIP_${String(i).padStart(2, "0")}`,
          pickedUpAt: T0 + i * 1000,
          updatedAt: T0 + i * 1000,
        }),
      ],
    ]);
  }

  const ov = await h.admin("admin.overview");
  assert.equal(ov.inTransitPackages.length, 35);
  assert.equal(ov.inTransitPackages[0]?.packageId, "pkg_ship_00");
  assert.equal(ov.inTransitPackages[34]?.packageId, "pkg_ship_34");
});

test("listTickets without status filter surfaces open/processing tickets ahead of >100 newer resolved tickets", async () => {
  const db = new InMemoryDb();
  const oldOpen: TicketDoc = {
    _id: asTicketId("tkt_old_open"),
    userId: asUserId("usr_b_1"),
    role: "buyer",
    type: "order_issue",
    content: "很久以前的未处理工单",
    photoFileIds: [],
    status: "open",
    version: 1,
    createdAt: T0,
    updatedAt: T0,
  };
  await db.insert(COLLECTIONS.TICKETS, oldOpen);

  for (let i = 1; i <= 105; i++) {
    const tkt: TicketDoc = {
      _id: asTicketId(`tkt_res_${i}`),
      userId: asUserId("usr_b_2"),
      role: "buyer",
      type: "other",
      content: `已完结工单 ${i}`,
      photoFileIds: [],
      status: "resolved",
      reply: "已处理",
      handlerId: "usr_admin",
      version: 2,
      createdAt: T0 + i * 1000,
      updatedAt: T0 + i * 1000,
    };
    await db.insert(COLLECTIONS.TICKETS, tkt);
  }

  const rows = await listTickets(db);
  assert.equal(rows.length, 100);
  assert.equal(rows[0]?._id, "tkt_old_open");
  assert.equal(rows[0]?.status, "open");
});

test("dispatchPoolTick dispatches matchable package behind >maxWaiting unmatchable waiting_dispatch packages", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0 });
  await db.put(COLLECTIONS.STYLES, mkStyle("TZ-LOCKED-01", { requiresEnrollment: true }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_match_1", { pool: "mp", dailyCapacityMin: 300 }));

  for (let i = 1; i <= 5; i++) {
    await seedDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      mkPkg(`pkg_unmatch_${i}`, {
        status: "waiting_dispatch",
        attemptCount: 0,
        itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-LOCKED-01"), skuName: "需认证款式" })],
        dispatchableAt: T0 + i * 1000,
        updatedAt: T0 + i * 1000,
      }),
    );
  }
  await seedDoc(
    db,
    COLLECTIONS.ORDER_PACKAGES,
    mkPkg("pkg_match_tail", {
      status: "waiting_dispatch",
      attemptCount: 0,
      itemsSnapshot: [mkSnap({ skuCode: asSkuCode("TZ-SASA-01") })],
      dispatchableAt: T0 + 99_000,
      updatedAt: T0 + 99_000,
    }),
  );

  const res = await dispatchPoolTick(db, { nowUtcMs: T0 + 120_000, maxWaitingPerTick: 3 });
  assert.equal(res.dispatchedCount, 1);
  const tailPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_match_tail"));
  assert.equal(tailPkg?.status, "offered");
  assert.equal(tailPkg?.assignedWeaverId, "usr_w_match_1");
});

test("sweepRestockWatchNotifications rotates failed delivery behind newer valid subscribers on next tick", async () => {
  const runRotationScenario = async (passSkuFilter: boolean) => {
    const db = new InMemoryDb();
    await seedCatalog(db, { now: T0 });
    await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_cap_1", { pool: "mp", dailyCapacityMin: 240 }));

    const badBuyer: UserDoc = {
      ...mkWeaver("usr_buyer_bad", { roles: ["buyer"], buyerOpenid: "oid_bad", funnelStage: "none", acceptingOrders: false }),
    };
    const goodBuyer: UserDoc = {
      ...mkWeaver("usr_buyer_good", { roles: ["buyer"], buyerOpenid: "oid_good", funnelStage: "none", acceptingOrders: false }),
    };
    await db.put(COLLECTIONS.USERS, badBuyer);
    await db.put(COLLECTIONS.USERS, goodBuyer);

    const wBad: NotificationDoc = {
      _id: asNotificationId("ntf_restock_bad"),
      userId: badBuyer._id,
      channel: "restock_watch",
      scene: "restock_reminder",
      skuCode: asSkuCode("TZ-SASA-01"),
      status: "watching",
      payload: { title: "小萨萨" },
      createdAt: T0,
      updatedAt: T0,
    };
    const wGood: NotificationDoc = {
      _id: asNotificationId("ntf_restock_good"),
      userId: goodBuyer._id,
      channel: "restock_watch",
      scene: "restock_reminder",
      skuCode: asSkuCode("TZ-SASA-01"),
      status: "watching",
      payload: { title: "小萨萨" },
      createdAt: T0 + 1000,
      updatedAt: T0 + 1000,
    };
    await db.put(COLLECTIONS.NOTIFICATIONS, wBad);
    await db.put(COLLECTIONS.NOTIFICATIONS, wGood);

    const sentTo: string[] = [];
    const notifyPort = {
      async sendMiniProgramSubscribe(req: { openid: string }) {
        sentTo.push(req.openid);
        return { delivered: req.openid === "oid_good" };
      },
    };

    const tick1 = await sweepRestockWatchNotifications(db, {
      ...(passSkuFilter ? { skuCode: "TZ-SASA-01" } : {}),
      notifyPort,
      limit: 1,
      now: T0 + 5000,
    });
    assert.deepEqual([tick1.checkedCount, tick1.notifiedCount, tick1.failedCount], [1, 0, 1]);
    assert.deepEqual(sentTo, ["oid_bad"]);

    const tick2 = await sweepRestockWatchNotifications(db, {
      ...(passSkuFilter ? { skuCode: "TZ-SASA-01" } : {}),
      notifyPort,
      limit: 1,
      now: T0 + 10_000,
    });
    assert.deepEqual([tick2.checkedCount, tick2.notifiedCount, tick2.failedCount], [1, 1, 0]);
    assert.deepEqual(sentTo, ["oid_bad", "oid_good"]);
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, wGood._id))?.status, "notified");
    assert.equal((await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, wBad._id))?.status, "watching");
  };

  await runRotationScenario(true);
  await runRotationScenario(false);
});

test("BP14-D11 (W1): sweepExpiredUnpaidOrders scans past equal-timestamp unpaid orders even when rows are unsorted or blocked by USERPAYING", async () => {
  const db = new InMemoryDb();
  const baseCreatedAt = T0;
  const ids = ["ord_eq_5", "ord_eq_1", "ord_eq_4", "ord_eq_0", "ord_eq_3", "ord_eq_2"];
  for (const id of ids) {
    await db.insert(
      COLLECTIONS.ORDERS,
      mkOrder(id, { channel: "mp_wechat", status: "unpaid", createdAt: baseCreatedAt }),
    );
  }
  await db.insert(
    COLLECTIONS.ORDERS,
    mkOrder("ord_newer_6", { channel: "mp_wechat", status: "unpaid", createdAt: baseCreatedAt + 1000 }),
  );
  const queried: string[] = [];
  const res = await sweepExpiredUnpaidOrders(db, baseCreatedAt + 60 * MINUTE_MS, {
    limit: 3,
    paymentPort: {
      async queryOrder(req) {
        queried.push(req.outTradeNo);
        return { tradeState: req.outTradeNo === "ord_newer_6" ? "NOTPAY" : "USERPAYING" };
      },
    },
  });
  assert.equal(new Set(queried).size, 7, `expected all 7 orders scanned without early exit, got ${JSON.stringify(queried)}`);
  assert.equal(res.closedOrders, 1);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_newer_6")))?.status, "closed");
});

test("BP14-D11 (W2): sweepOverdueSelfShipAutoConfirm loops past frozen/skipped packages and equal timestamps without starving healthy shipments", async () => {
  const db = new InMemoryDb();
  const cutoffBase = T0;
  const sweepNow = cutoffBase + 15 * DAY_MS;
  for (let i = 0; i < 52; i++) {
    const pid = `pkg_self_frz_${String(i).padStart(2, "0")}`;
    await putMany(db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { status: "shipped", aftersaleState: "pending_review", shippedAt: cutoffBase, updatedAt: cutoffBase })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "weaver_self_ship", status: "in_transit", pickedUpAt: cutoffBase, updatedAt: cutoffBase })],
    ]);
  }
  await putMany(db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_self_ok_eq", { status: "shipped", shippedAt: cutoffBase, updatedAt: cutoffBase })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_self_ok_eq", { fulfillMode: "weaver_self_ship", status: "in_transit", pickedUpAt: cutoffBase, updatedAt: cutoffBase })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_self_ok_later", { status: "shipped", shippedAt: cutoffBase, updatedAt: sweepNow })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_self_ok_later", { fulfillMode: "weaver_self_ship", status: "in_transit", pickedUpAt: cutoffBase, updatedAt: sweepNow })],
  ]);

  const res = await sweepOverdueSelfShipAutoConfirm(db, sweepNow, { limit: 2 });
  assert.equal(res.confirmedCount, 2);
  assert.equal(res.skippedCount, 52);
  assert.equal(res.checkedCount, 54);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_self_ok_eq")))?.status, "signed");
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_self_ok_later")))?.status, "signed");
});

test("BP14-D11 (W3/#239): sweepOverdueMpPickups does not skip eligible shipments sharing the exact same updatedAt beyond pageSize=50", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const weaver = mkWeaver("usr_w_d11_mp", { pool: "mp", weaverNo: "ZJ26911", defaultSendAddrId: "addr_w_d11_mp" });
  const buyerAddr = mkAddr("addr_b_d11_mp", asUserId("usr_b_d11_mp"), "buyer_recv");
  const weaverAddr = mkAddr("addr_w_d11_mp", weaver._id, "weaver_send");
  await putMany(h.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ADDRESSES, buyerAddr],
    [COLLECTIONS.ADDRESSES, weaverAddr],
  ]);
  const cst1500 = Date.parse("2026-12-15T15:00:00+08:00");
  const sameTs = cst1500 - 8 * HOUR_MS;
  for (let i = 0; i < 50; i++) {
    const pid = `pkg_d11_frz_${String(i).padStart(2, "0")}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: weaver._id, status: "ready_to_ship", aftersaleState: "pending_review", updatedAt: sameTs })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", senderAddrId: weaverAddr._id, receiverAddrId: buyerAddr._id, kuaidi100TaskId: `kd_frz_${i}`, trackingNo: asTrackingNo(`YD_FRZ_${i}`), pickupScheduledAt: sameTs, updatedAt: sameTs })],
    ]);
  }
  for (let i = 0; i < 5; i++) {
    const pid = `pkg_d11_ok_${i}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", poolTarget: "mp", assignedWeaverId: weaver._id, status: "ready_to_ship", updatedAt: sameTs })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", senderAddrId: weaverAddr._id, receiverAddrId: buyerAddr._id, kuaidi100TaskId: `kd_ok_${i}`, trackingNo: asTrackingNo(`YD_OK_${i}`), pickupScheduledAt: sameTs, updatedAt: sameTs })],
    ]);
  }
  const ovRes = await sweepOverdueMpPickups(h.db, h.ports.logistics, cst1500);
  assert.equal(ovRes.reshippedCount, 5);
  assert.equal(ovRes.skippedCount, 50);
  assert.equal(ovRes.checkedCount, 55);
});

test("BP14-D11 (W6): WxCloudDbAdapter appends secondary orderBy('_id','asc') and tie-breaks client sorts", async () => {
  const orderByCalls: Array<[string, "asc" | "desc"]> = [];
  const mkQuery = (): WxCloudQuery => ({
    orderBy(field, order) {
      orderByCalls.push([field, order]);
      return mkQuery();
    },
    skip() { return mkQuery(); },
    limit() { return { get: async () => ({ data: [] }) }; },
  });
  const nativeWx: WxCloudDatabase = {
    collection: () => ({
      doc: () => ({ get: async () => ({}), set: async () => ({}), remove: async () => ({ stats: { removed: 0 } }) }),
      add: async () => ({}),
      where: () => mkQuery(),
    }),
    runTransaction: async (fn) => fn(nativeWx),
  };
  const nativeAdapter = new WxCloudDbAdapter(nativeWx);
  await nativeAdapter.findWhere(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }, undefined, { orderBy: { field: "updatedAt", direction: "asc" }, limit: 10 });
  assert.deepEqual(orderByCalls, [["updatedAt", "asc"], ["_id", "asc"]]);

  orderByCalls.length = 0;
  await nativeAdapter.findWhere(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }, undefined, { orderBy: { field: "_id", direction: "desc" }, limit: 10 });
  assert.deepEqual(orderByCalls, [["_id", "desc"]]);

  const rows = [
    { _id: "ord_c", channel: "mp_wechat", status: "unpaid", createdAt: T0 },
    { _id: "ord_a", channel: "mp_wechat", status: "unpaid", createdAt: T0 },
    { _id: "ord_b", channel: "mp_wechat", status: "unpaid", createdAt: T0 },
  ];
  const noOrderWx: WxCloudDatabase = {
    collection: () => ({
      doc: () => ({ get: async () => ({}), set: async () => ({}), remove: async () => ({ stats: { removed: 0 } }) }),
      add: async () => ({}),
      where: () => ({ limit: () => ({ get: async () => ({ data: structuredClone(rows) }) }) }),
    }),
    runTransaction: async (fn) => fn(noOrderWx),
  };
  const noOrderAdapter = new WxCloudDbAdapter(noOrderWx);
  const sorted = await noOrderAdapter.findWhere<OrderDoc>(COLLECTIONS.ORDERS, { status: "unpaid" }, undefined, { orderBy: { field: "createdAt", direction: "asc" } });
  assert.deepEqual(sorted.map((d) => d._id), ["ord_a", "ord_b", "ord_c"]);

  const chunkedRows = Array.from({ length: 205 }, (_, i) => ({
    _id: `cfg_${String(204 - i).padStart(3, "0")}`,
    updatedAt: T0,
  }));
  const chunkWx: WxCloudDatabase = {
    collection: () => ({
      doc: () => ({ get: async () => ({}), set: async () => ({}), remove: async () => ({ stats: { removed: 0 } }) }),
      add: async () => ({}),
      where: (q) => {
        const ids = ((q._id as { $in?: string[] })?.$in ?? []);
        return { limit: () => ({ get: async () => ({ data: chunkedRows.filter((r) => ids.includes(r._id)) }) }) };
      },
    }),
    runTransaction: async (fn) => fn(chunkWx),
  };
  const chunkAdapter = new WxCloudDbAdapter(chunkWx);
  const chunkTop = await chunkAdapter.findWhere<{ _id: string; updatedAt: number }>(
    COLLECTIONS.CONFIG,
    { _id: { $in: chunkedRows.map((r) => r._id) } },
    undefined,
    { orderBy: { field: "updatedAt", direction: "desc" }, limit: 3 },
  );
  assert.deepEqual(chunkTop.map((d) => d._id), ["cfg_000", "cfg_001", "cfg_002"]);
});

test("BP14-D11: sweepPendingWeChatShippingUploads, sweepSettleEligiblePackages, and commitDouyinImport avoid equal-ts and >limit starvation", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w_d11_s", { pool: "mp", weaverNo: "ZJ26912" });
  const buyer: UserDoc = {
    ...mkWeaver("usr_b_d11_s", { roles: ["buyer"], buyerOpenid: "oid_b_d11_s", funnelStage: "none", acceptingOrders: false }),
  };
  await putMany(h.db, [[COLLECTIONS.USERS, w], [COLLECTIONS.USERS, buyer]]);

  // 1) sweepPendingWeChatShippingUploads skips 30 non-mp_wechat shipments at same updatedAt and still uploads/alerts mp_wechat behind them
  for (let i = 0; i < 30; i++) {
    const pid = `pkg_wx_dy_${String(i).padStart(2, "0")}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "douyin_online", status: "shipped", updatedAt: T0 })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: asTrackingNo(`YD_DY_${i}`), carrierCode: "yunda", wxShippingSyncStatus: "pending", updatedAt: T0 })],
    ]);
    const upid = `pkg_wx_dy_unres_${String(i).padStart(2, "0")}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(upid, { channel: "douyin_online", status: "shipped", updatedAt: T0 })],
      [COLLECTIONS.SHIPMENTS, mkShipment(upid, { fulfillMode: "kuaidi100_pickup", status: "in_transit", carrierCode: "auto", wxShippingSyncStatus: "pending", pickedUpAt: T0, updatedAt: T0 })],
    ]);
  }
  const mpOrd = mkOrder("ord_wx_mp_ok", { channel: "mp_wechat", buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) });
  const mpPay: PaymentDoc = {
    _id: paymentId(mpOrd._id), orderId: mpOrd._id, buyerUserId: buyer._id, mchId: "MCH1",
    outTradeNo: mpOrd._id, wxTransactionId: "WX_D11_MP_OK", amountFen: asFen(5800), status: "paid", paidAt: T0,
  };
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mpOrd],
    [COLLECTIONS.PAYMENTS, mpPay],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_mp_ok", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, orderIds: [mpOrd._id], status: "shipped", updatedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_mp_ok", { fulfillMode: "kuaidi100_pickup", status: "in_transit", trackingNo: asTrackingNo("YD_MP_UPLOAD"), carrierCode: "yunda", wxShippingSyncStatus: "pending", updatedAt: T0 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_mp_unres", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyer._id, status: "shipped", updatedAt: T0 })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_mp_unres", { fulfillMode: "kuaidi100_pickup", status: "in_transit", carrierCode: "auto", wxShippingSyncStatus: "pending", pickedUpAt: T0, updatedAt: T0 })],
  ]);
  const uploaded: string[] = [];
  const syncRes = await sweepPendingWeChatShippingUploads(h.db, {
    uploadMiniProgramShippingInfo: async (req) => { uploaded.push(req.trackingNo); return { uploaded: true }; },
  }, T0 + 3 * HOUR_MS);
  assert.equal(syncRes.uploadedCount, 1);
  assert.deepEqual(uploaded, ["YD_MP_UPLOAD"]);
  assert.ok(await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("ntf_wx_ship_unresolved_pkg_wx_mp_unres")));

  // 2) sweepSettleEligiblePackages drains 510 packages sharing exact same settleEligibleAt
  const settleItems = [];
  const settleAt = T0 - DAY_MS;
  for (let i = 0; i < 510; i++) {
    const pid = `pkg_d11_settle_${String(i).padStart(3, "0")}`;
    settleItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: w._id, status: "signed", shippedAt: T0 - 9 * DAY_MS, signedAt: T0 - 8 * DAY_MS, settleEligibleAt: settleAt })] as const,
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", pickedUpAt: T0 - 9 * DAY_MS })] as const,
    );
  }
  await putMany(h.db, settleItems);
  const settleRes = await sweepSettleEligiblePackages(h.db, T0);
  assert.equal(settleRes.settledReadyCount, 510);

  // 3) commitDouyinImport finds cancel_pickup_pending past 200 and orphan cancelled pickup_scheduled past 200 normal active pickups
  const dyDb = new InMemoryDb({ enforceWorldInvariants: false });
  const dyItems = [];
  for (let i = 0; i < 205; i++) {
    const pid = `pkg_dy_act_${String(i).padStart(3, "0")}`;
    dyItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "douyin_online", poolTarget: "live", doudianShopId: "shop_d11", status: "ready_to_ship" })] as const,
      [COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: asTrackingNo(`YT_ACT_${i}`) })] as const,
    );
    const cppId = `pkg_dy_cpp_${String(i).padStart(3, "0")}`;
    dyItems.push(
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(cppId, { channel: "douyin_online", poolTarget: "live", doudianShopId: "shop_d11", status: "cancelled_full", aftersaleState: "cancel_pickup_pending" })] as const,
    );
  }
  dyItems.push(
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_z_orphan", { channel: "douyin_online", poolTarget: "live", doudianShopId: "shop_d11", status: "cancelled_full" })] as const,
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_dy_z_orphan", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: asTrackingNo("YT_ORPHAN_Z") })] as const,
  );
  await putMany(dyDb, dyItems);
  const impRes = await commitDouyinImport(dyDb, { orderRows: [], confirmZeroRefundsToday: true, doudianShopId: "shop_d11", dispatchableAtMs: T0, nowUtcMs: T0 });
  assert.ok(impRes.cancelPickupPendingPackageIds.includes(asPackageId("pkg_dy_cpp_204")));
  assert.ok(impRes.cancelPickupPendingPackageIds.includes(asPackageId("pkg_dy_z_orphan")));
});

test("BP14-D11 /interrogate: sweepExpiredUnpaidOrders continues paging when pageLimit shrinks below targetLimit and WxCloudDbAdapter does not skip equal-ts rows on concurrent removal", async () => {
  // 1) REPRO 1: limit=5, 10 orders; ord_0 closes in page 1 (shrinking pageLimit to 4), ord_1..8 return USERPAYING, ord_9 MUST still be scanned and closed
  const db = new InMemoryDb();
  for (let i = 0; i < 10; i++) {
    await db.insert(COLLECTIONS.ORDERS, mkOrder(`ord_p1_${i}`, { channel: "mp_wechat", status: "unpaid", createdAt: T0 + i }));
  }
  const seen: string[] = [];
  const res = await sweepExpiredUnpaidOrders(db, T0 + 60 * MINUTE_MS, {
    limit: 5,
    paymentPort: {
      async queryOrder(req) {
        seen.push(req.outTradeNo);
        return { tradeState: req.outTradeNo === "ord_p1_0" || req.outTradeNo === "ord_p1_9" ? "NOTPAY" : "USERPAYING" };
      },
    },
  });
  assert.equal(seen.length, 10, `expected all 10 orders scanned after pageLimit shrank, got ${seen.length}`);
  assert.equal(res.closedOrders, 2);
  assert.equal((await db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_p1_9")))?.status, "closed");

  // 2) REPRO 2: 101 equal-ts unpaid orders on WxCloudDbAdapter; ord_000 exits filter after batch 1 -> ord_100 MUST NOT be skipped
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...mkOrder(`ord_cm_${String(i).padStart(3, "0")}`, { channel: "mp_wechat", status: "unpaid", createdAt: T0 }),
  })) as Array<Record<string, unknown>>;
  type CondFn = { __pred: (v: unknown) => boolean; and?: (o: CondFn) => CondFn };
  const mkCond = (pred: (v: unknown) => boolean): CondFn => ({
    __pred: pred,
    and(o) { return mkCond((v) => pred(v) && o.__pred(v)); },
  });
  let mutated = false;
  const cmd = {
    in: (vals: unknown[]) => mkCond((v) => vals.includes(v)),
    gt: (x: number | string) => mkCond((v) => (typeof v === typeof x ? (v as number | string) > x : false)),
    gte: (x: number) => mkCond((v) => typeof v === "number" && v >= x),
    lt: (x: number) => mkCond((v) => typeof v === "number" && v < x),
    lte: (x: number) => mkCond((v) => typeof v === "number" && v <= x),
    and: (...cs: unknown[]) => mkCond((v) => cs.every((c) => (c as CondFn).__pred(v))),
  };
  const matches = (doc: Record<string, unknown>, q: Record<string, unknown>) =>
    Object.entries(q).every(([k, c]) => (c && typeof c === "object" && "__pred" in c ? (c as CondFn).__pred(doc[k]) : doc[k] === c));
  const mkQuery = (qObj: Record<string, unknown>, sorts: Array<[string, "asc" | "desc"]> = [], offset = 0): WxCloudQuery => ({
    orderBy: (field, order) => mkQuery(qObj, [...sorts, [field, order]], offset),
    skip: (n) => mkQuery(qObj, sorts, n),
    limit: (lim) => ({
      get: async () => {
        const filtered = rows.filter((d) => matches(d, qObj));
        filtered.sort((a, b) => {
          for (const [f, dir] of sorts) {
            const av = a[f] as number | string, bv = b[f] as number | string;
            const cmp = av < bv ? -1 : av > bv ? 1 : 0;
            if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
          }
          return 0;
        });
        const data = filtered.slice(offset, offset + lim).map((d) => structuredClone(d));
        if (!mutated && data.length === 100) {
          mutated = true;
          const first = rows.find((d) => d._id === "ord_cm_000");
          if (first) first.status = "paid";
        }
        return { data };
      },
    }),
  });
  const wxDb: WxCloudDatabase = {
    command: cmd,
    collection: () => ({
      doc: (id) => ({
        get: async () => { const f = rows.find((r) => r._id === id); return f ? { data: structuredClone(f) } : {}; },
        set: async () => ({}),
        remove: async () => ({ stats: { removed: 0 } }),
      }),
      add: async () => ({}),
      where: (q) => mkQuery(q),
    }),
    runTransaction: async (fn) => fn(wxDb),
  };
  const wxAdapter = new WxCloudDbAdapter(wxDb);
  const found = await wxAdapter.findWhere<OrderDoc>(
    COLLECTIONS.ORDERS,
    { channel: "mp_wechat", status: "unpaid", createdAt: { $gte: T0, $lte: T0 + 1000 } },
    (o) => o._id === "ord_cm_100",
    { orderBy: { field: "createdAt", direction: "asc" }, limit: 1 },
  );
  assert.equal(mutated, true);
  assert.deepEqual(found.map((d) => d._id), ["ord_cm_100"]);
});

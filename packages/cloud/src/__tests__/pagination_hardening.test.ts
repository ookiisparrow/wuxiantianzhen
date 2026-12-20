import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, asNotificationId, asPackageId, asSkuCode, asTicketId, type NotificationDoc, type OrderPackageDoc, type TicketDoc, type UserDoc, asUserId } from "@wxtz/shared";
import {
  InMemoryDb,
  dispatchPoolTick,
  getDoudianCopilotStateSnapshot,
  listTickets,
  sweepRestockWatchNotifications,
} from "../index.ts";
import { T0, createHarness, mkPkg, mkShipment, mkSnap, mkStyle, mkWeaver, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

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

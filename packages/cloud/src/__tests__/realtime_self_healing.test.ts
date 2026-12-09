import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  HOUR_MS,
  MINUTE_MS,
  asFen,
  type BagStickerDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  bagStickerId,
  commitDouyinImport,
  createMockExternalPorts,
  dispatchCloudAction,
  dispatchPoolTick,
  getDoudianCopilotStateSnapshot,
  importDouyinLogisticsCsv,
  loginOrMergeUser,
  recordAutoReshipOutcome,
  recordSyncedDoudianFlags,
  respondDispatchOffer,
  sealAndSubmitShipment,
  shipmentId,
  signAdminJwt,
  upsertPattern,
  upsertStyleWithBom,
  upsertYarnCatalogItem,
  weaverReportCourierNoShow,
  weaverResolveEarlyRefundChoice,
} from "../index.ts";

async function seedBasicStyle(db: InMemoryDb) {
  await upsertYarnCatalogItem(db, {
    _id: "YARN-WHITE-01",
    name: "奶白",
    brand: "天真",
    itemType: "yarn",
    isBase12: true,
    isMaterialPack: false,
    unitWeightG: 50,
    unitCostFen: asFen(500),
    supplierId: "sup_1",
    supplierSkuCode: "SUP-W1",
    status: "active",
  });
  await upsertPattern(db, {
    _id: "pat_1",
    skuCode: "TZ-SASA-01",
    version: 1,
    parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6 短针" }] }],
    authorUserId: "usr_admin",
    status: "approved",
  });
  await upsertStyleWithBom(db, {
    _id: "TZ-SASA-01",
    name: "小花挂件",
    riskClass: "core",
    standardMin: 120,
    patternId: "pat_1",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    wasteRateBp: 1000,
    extraAccessoryCostFen: asFen(0),
    yarnPoolAccrualFen: asFen(400),
    craftFeeFen: asFen(2200),
    weaverShipShareFen: asFen(0),
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: asFen(0),
    creatorQcFeeFen: asFen(0),
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
}

async function seedLiveWeaver(
  db: InMemoryDb,
  p: { openid: string; phone: string; weaverNo: string; regionCode: UserDoc["regionCode"]; cityQuotaKey: string; dailyCapacityMin: number; now: number },
): Promise<UserDoc> {
  const { user } = await loginOrMergeUser(db, { app: "mp-weaver", openid: p.openid, phone: p.phone, nowUtcMs: p.now });
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, user._id, () => true, (u) => ({
    ...u,
    weaverNo: p.weaverNo,
    regionCode: p.regionCode,
    cityQuotaKey: p.cityQuotaKey,
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    doudianAddressAlias: `D1-${p.weaverNo}-织女`,
    shippingMode: "auto_pickup",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: p.dailyCapacityMin,
    speedFactor: 1,
    creditScore: 105,
    updatedAt: p.now,
  }));
  return upd.doc!;
}

test("2-hour region protection window holds normal orders for busy local weaver and breaks immediately for urgent orders", async () => {
  const db = new InMemoryDb();
  // 2026-12-07 10:00 CST (02:00 UTC)
  const t0 = Date.UTC(2026, 11, 7, 2, 0, 0);
  await seedBasicStyle(db);

  // Local Zhejiang weaver has tight capacity (120 min/day -> busy after 1st package of 120 min on 5-day horizon? Give 35 min/day so 5d*35*0.7=122.5 -> holds 1 pkg, busy for 2nd!)
  const wZj = await seedLiveWeaver(db, {
    openid: "oid_zj", phone: "13800001111", weaverNo: "ZJ26101", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 35, now: t0,
  });
  const wSc = await seedLiveWeaver(db, {
    openid: "oid_sc", phone: "13800002222", weaverNo: "SC26101", regionCode: "sw_ygc", cityQuotaKey: "四川省-成都市", dailyCapacityMin: 240, now: t0,
  });

  // Occupy ZJ weaver with 1st order
  await commitDouyinImport(db, {
    orderRows: [{ externalOrderId: "6932000000000000001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "130****0001" }],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: t0,
    nowUtcMs: t0,
  });
  await dispatchPoolTick(db, { nowUtcMs: t0 });
  const [pkg1] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000001"));
  assert.equal(pkg1?.assignedWeaverId, wZj._id);

  // Import 2nd Zhejiang normal order (72h deadline -> gets 2h region protection) AND 3rd urgent order (催发货 -> breaks immediately!)
  await commitDouyinImport(db, {
    orderRows: [
      {
        externalOrderId: "6932000000000000002", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900,
        province: "浙江省", city: "宁波市", maskedName: "李*", maskedPhone: "130****0002",
        promisedShipDeadlineAt: t0 + 72 * HOUR_MS,
      },
      {
        externalOrderId: "6932000000000000003", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900,
        province: "浙江省", city: "温州市", maskedName: "王*", maskedPhone: "130****0003",
        doudianRiskTags: ["催发货"],
        promisedShipDeadlineAt: t0 + 72 * HOUR_MS,
      },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: t0,
    nowUtcMs: t0,
  });

  await dispatchPoolTick(db, { nowUtcMs: t0 });
  const [pkgNormal] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000002"));
  const [pkgUrgent] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000003"));

  // Normal order stays waiting for local ZJ weaver during 2h protection window; urgent order breaks immediately to Sichuan weaver!
  assert.equal(pkgNormal?.status, "waiting_dispatch");
  assert.equal(pkgUrgent?.status, "offered");
  assert.equal(pkgUrgent?.assignedWeaverId, wSc._id);

  // Still protected at +1h
  await dispatchPoolTick(db, { nowUtcMs: t0 + HOUR_MS });
  const pkgNormalAt1h = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgNormal!._id);
  assert.equal(pkgNormalAt1h?.status, "waiting_dispatch");

  // At +2h protection expires -> expands to Sichuan weaver!
  await dispatchPoolTick(db, { nowUtcMs: t0 + 2 * HOUR_MS });
  const pkgNormalAt2h = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgNormal!._id);
  assert.equal(pkgNormalAt2h?.status, "offered");
  assert.equal(pkgNormalAt2h?.assignedWeaverId, wSc._id);
});

test("Pre-dispatch buyerNote holds package in manual_hold and post-16:45 seal defers normal dispatch with weaver ETA", async () => {
  const db = new InMemoryDb();
  // 2026-12-07 17:10 CST (09:10 UTC)
  const tEvening = Date.UTC(2026, 11, 7, 9, 10, 0);
  await seedBasicStyle(db);
  const w = await seedLiveWeaver(db, {
    openid: "oid_eta", phone: "13800003333", weaverNo: "ZJ26102", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 240, now: tEvening,
  });

  const imp = await commitDouyinImport(db, {
    orderRows: [
      {
        externalOrderId: "6932000000000000010", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900,
        province: "浙江省", city: "杭州市", maskedName: "赵*", maskedPhone: "130****0010",
        buyerNote: "请帮我换粉色挂绳",
      },
      {
        externalOrderId: "6932000000000000011", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900,
        province: "浙江省", city: "杭州市", maskedName: "钱*", maskedPhone: "130****0011",
        promisedShipDeadlineAt: tEvening + 48 * HOUR_MS,
      },
      {
        externalOrderId: "6932000000000000012", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900,
        province: "浙江省", city: "杭州市", maskedName: "孙*", maskedPhone: "130****0012",
        promisedShipDeadlineAt: tEvening + 10 * HOUR_MS,
      },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: tEvening,
    nowUtcMs: tEvening,
  });

  assert.equal(imp.heldForRiskReview, 1);
  const [heldPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000010"));
  assert.equal(heldPkg?.status, "manual_hold");
  const alertTickets = await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === heldPkg?._id);
  assert.equal(alertTickets.length, 1);

  // Move normal & urgent orders straight to awaiting_seal and seal both at 17:10 CST
  const [normPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000011"));
  const [urgPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000012"));
  for (const [pkg, code] of [[normPkg!, "BAG-N1"], [urgPkg!, "BAG-U1"]] as const) {
    await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id, () => true, (c) => ({ ...c, status: "awaiting_seal", assignedWeaverId: w._id }));
    await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
      _id: bagStickerId(code), code, weaverId: w._id, batchId: "b1", status: "unused", version: 1,
    });
  }

  const sealNorm = await sealAndSubmitShipment(db, { packageId: normPkg!._id, weaverId: w._id, bagStickerCode: "BAG-N1", sealedPhotoFileId: "f1", nowUtcMs: tEvening });
  const sealUrg = await sealAndSubmitShipment(db, { packageId: urgPkg!._id, weaverId: w._id, bagStickerCode: "BAG-U1", sealedPhotoFileId: "f2", nowUtcMs: tEvening });

  assert.match(sealNorm.expectedPickupText ?? "", /明天上午/);
  assert.match(sealUrg.expectedPickupText ?? "", /京东/);

  const snapEvening = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: tEvening });
  // Only the urgent JD-relay package is eligible at 17:10; the normal package is deferred to 08:30 next morning
  assert.equal(snapEvening.deferredDispatchCount, 1);
  assert.equal(snapEvening.readyDispatchGroups.length, 1);
  assert.equal(snapEvening.readyDispatchGroups[0]!.unscheduledCommaOrderIds, "6932000000000000012");
  assert.equal(snapEvening.readyDispatchGroups[0]!.preferJdUrgentRelay, true);
});

test("Early-make refund (<30min) lets weaver choose release_new vs keep_as_stock cleanly", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 11, 7, 3, 0, 0);
  await seedBasicStyle(db);
  const w = await seedLiveWeaver(db, {
    openid: "oid_ref", phone: "13800004444", weaverNo: "ZJ26103", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 480, now: t0,
  });

  await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6932000000000000021", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "周*", maskedPhone: "130****0021" },
      { externalOrderId: "6932000000000000022", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "吴*", maskedPhone: "130****0022" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: t0,
    nowUtcMs: t0,
  });
  await dispatchPoolTick(db, { nowUtcMs: t0 });
  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  for (const p of pkgs) await respondDispatchOffer(db, { packageId: p._id, weaverId: w._id, action: "accept", nowUtcMs: t0 + 1000 });

  // Buyer refunds both 10 minutes after accept with enableEarlyMakeRefundChoice=true
  const refRes = await commitDouyinImport(db, {
    orderRows: [],
    refundRows: [
      { externalOrderId: "6932000000000000021", refundStatus: "refunded" },
      { externalOrderId: "6932000000000000022", refundStatus: "refunded" },
    ],
    enableEarlyMakeRefundChoice: true,
    dispatchableAtMs: t0 + 10 * MINUTE_MS,
    nowUtcMs: t0 + 10 * MINUTE_MS,
  });
  assert.equal(refRes.earlyRefundChoiceQueued, 2);

  const [p1] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000021"));
  const [p2] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000022"));
  assert.equal(p1?.status, "making");
  assert.ok(p1?.earlyRefundPendingAt);

  const r1 = await weaverResolveEarlyRefundChoice(db, { packageId: p1!._id, weaverId: w._id, choice: "release_new", nowUtcMs: t0 + 12 * MINUTE_MS });
  assert.equal(r1.status, "cancelled_full");
  assert.equal(r1.stockRegistered, false);

  const r2 = await weaverResolveEarlyRefundChoice(db, { packageId: p2!._id, weaverId: w._id, choice: "keep_as_stock", nowUtcMs: t0 + 13 * MINUTE_MS });
  assert.equal(r2.status, "cancelled_made");
  assert.equal(r2.stockRegistered, false);
  assert.equal(r2.pendingQcForStock, true);

  const stocks = await db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, (s) => s.weaverId === w._id);
  assert.equal(stocks.length, 0);
});

test("Courier no-show triggers zero-human auto-reship, pushes courier phone to weaver dashboard, and auto-blocks carrier on 2nd no-show", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 11, 7, 3, 0, 0); // 11:00 CST
  await seedBasicStyle(db);
  const w = await seedLiveWeaver(db, {
    openid: "oid_reship", phone: "13800005555", weaverNo: "ZJ26105", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 480, now: t0,
  });

  await commitDouyinImport(db, {
    orderRows: [
      { externalOrderId: "6932000000000000031", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "郑*", maskedPhone: "130****0031" },
      { externalOrderId: "6932000000000000032", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "王*", maskedPhone: "130****0032" },
    ],
    confirmZeroRefundsToday: true,
    dispatchableAtMs: t0,
    nowUtcMs: t0,
  });
  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  for (let i = 0; i < pkgs.length; i++) {
    const pkg = pkgs[i]!;
    const code = `BAG-R${i + 1}`;
    await db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id, () => true, (c) => ({ ...c, status: "awaiting_seal", assignedWeaverId: w._id }));
    await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId(code), code, weaverId: w._id, batchId: "b1", status: "unused", version: 1 });
    await sealAndSubmitShipment(db, { packageId: pkg._id, weaverId: w._id, bagStickerCode: code, sealedPhotoFileId: `f_${i}`, nowUtcMs: t0 });
  }

  // Simulate copilot submitting both orders via YUNDA with courier phone
  await importDouyinLogisticsCsv(db, {
    rows: [
      { externalOrderId: "6932000000000000031", trackingNo: "321510017570620", carrierCode: "YUNDA", courierName: "陆宣红", courierPhone: "15758841339", stationPhone: "0571-28218472" },
      { externalOrderId: "6932000000000000032", trackingNo: "321510017570621", carrierCode: "YUNDA", courierName: "陆宣红", courierPhone: "15758841339" },
    ],
    nowUtcMs: t0 + 10_000,
  });

  // Weaver reports no-show on package 1 -> enters snapshot.autoReshipTasks
  const rep1 = await weaverReportCourierNoShow(db, { packageId: pkgs[0]!._id, weaverId: w._id, nowUtcMs: t0 + HOUR_MS });
  assert.equal(rep1.mode, "auto_reship_queued");

  const snap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: t0 + HOUR_MS + 1000 });
  assert.equal(snap.autoReshipTasks.length, 1);
  assert.equal(snap.autoReshipTasks[0]!.failedCarrierCode, "YUNDA");

  // Plugin executes cancel+reship to JITU -> 1st no-show does not block YUNDA yet
  const out1 = await recordAutoReshipOutcome(db, {
    packageId: pkgs[0]!._id, failedCarrierCode: "YUNDA", newTrackingNo: "JT999000111222", newCarrierCode: "JITU",
    courierName: "陈师傅", courierPhone: "13900009999", nowUtcMs: t0 + HOUR_MS + 5000,
  });
  assert.equal(out1.carrierAutoBlocked, undefined);

  // Trying to auto-reship the SAME package a 2nd time escalates to admin
  const repAgain = await weaverReportCourierNoShow(db, { packageId: pkgs[0]!._id, weaverId: w._id, nowUtcMs: t0 + 2 * HOUR_MS });
  assert.equal(repAgain.mode, "escalated_to_admin");

  // 2nd consecutive YUNDA no-show on package 2 -> auto-blocks YUNDA on weaver!
  const out2 = await recordAutoReshipOutcome(db, {
    packageId: pkgs[1]!._id, failedCarrierCode: "YUNDA", newTrackingNo: "JT999000111333", newCarrierCode: "JITU",
    courierName: "陈师傅", courierPhone: "13900009999", nowUtcMs: t0 + 2 * HOUR_MS + 5000,
  });
  assert.equal(out2.carrierAutoBlocked, "YUNDA");
  const updatedWeaver = await db.get<UserDoc>(COLLECTIONS.USERS, w._id);
  assert.deepEqual(updatedWeaver?.blockedCarriers, ["YUNDA"]);

  // Verify flag sync, courier info exposure & new routes through real routeCloudRequest
  const ports = createMockExternalPorts();
  const token = signAdminJwt({ sub: "admin_1", role: "admin", exp: t0 + 12 * HOUR_MS }, "secret_test_key_01");

  const dashRes = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_reship", adminJwtSecret: "secret_test_key_01", nowUtcMs: t0 + 2 * HOUR_MS + 6000 },
    "weaver.dashboard",
    {},
  );
  assert.equal(dashRes.ok, true);
  const firstPkgView = (dashRes.data as { packages: Array<{ shipmentPreview?: { courierName?: string; courierPhone?: string } }> }).packages[0];
  assert.equal(firstPkgView?.shipmentPreview?.courierName, "陈师傅");
  assert.equal(firstPkgView?.shipmentPreview?.courierPhone, "13900009999");

  const snapViaRoute = await dispatchCloudAction(
    { db, ports, adminToken: token, adminJwtSecret: "secret_test_key_01", nowUtcMs: t0 + 2 * HOUR_MS + 7000 },
    "admin.getCopilotStateSnapshot",
    { doudianShopId: "D1" },
  );
  assert.equal(snapViaRoute.ok, true);

  const syncFlagViaRoute = await dispatchCloudAction(
    { db, ports, adminToken: token, adminJwtSecret: "secret_test_key_01", nowUtcMs: t0 + 2 * HOUR_MS + 8000 },
    "admin.recordSyncedDoudianFlags",
    { items: [{ packageId: pkgs[0]!._id, flagColor: "green" }] },
  );
  assert.equal(syncFlagViaRoute.ok, true);
  assert.equal((syncFlagViaRoute.data as { updatedCount: number }).updatedCount, 1);

  const ship0 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgs[0]!._id));
  assert.equal(ship0?.trackingNo, "JT999000111222");
});

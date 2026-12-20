import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, HOUR_MS, MINUTE_MS, type BagStickerDoc, type OrderPackageDoc, type ShipmentDoc, type TicketDoc, type UserDoc, type WeaverStockDoc, asBagStickerBatchId } from "@wxtz/shared";
import { InMemoryDb, bagStickerId, commitDouyinImport, createMockExternalPorts, dispatchCloudAction, dispatchPoolTick, getDoudianCopilotStateSnapshot, importDouyinLogisticsCsv, loginOrMergeUser, recordAutoReshipOutcome, respondDispatchOffer, sealAndSubmitShipment, shipmentId, signAdminJwt, weaverReportCourierNoShow, weaverResolveEarlyRefundChoice } from "../index.ts";
import { mkDyRow, seedCatalog , patchDoc } from "./_helpers.ts";

async function seedLiveWeaver(db: InMemoryDb, p: { openid: string; phone: string; weaverNo: string; regionCode: UserDoc["regionCode"]; cityQuotaKey: string; dailyCapacityMin: number; now: number }): Promise<UserDoc> {
  const { user } = await loginOrMergeUser(db, { app: "mp-weaver", openid: p.openid, phone: p.phone, nowUtcMs: p.now });
  return (await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, user._id, () => true, (u) => ({
    ...u, weaverNo: p.weaverNo, regionCode: p.regionCode, cityQuotaKey: p.cityQuotaKey, pool: "live", doudianShopId: "D1",
    doudianAddrSyncState: "synced", doudianAddressAlias: `D1-${p.weaverNo}-织女`, shippingMode: "auto_pickup", funnelStage: "approved",
    acceptingOrders: true, dailyCapacityMin: p.dailyCapacityMin, speedFactor: 1, creditScore: 105, updatedAt: p.now,
  }))).doc!;
}

test("2-hour region protection window holds normal orders for busy local weaver and breaks immediately for urgent orders", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 11, 7, 2, 0, 0);
  await seedCatalog(db, { now: t0, styleOverrides: { standardMin: 120 } });
  const wZj = await seedLiveWeaver(db, { openid: "oid_zj", phone: "13800001111", weaverNo: "ZJ26101", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 35, now: t0 });
  const wSc = await seedLiveWeaver(db, { openid: "oid_sc", phone: "13800002222", weaverNo: "SC26101", regionCode: "sw_ygc", cityQuotaKey: "四川省-成都市", dailyCapacityMin: 240, now: t0 });
  await commitDouyinImport(db, { orderRows: [mkDyRow("6932000000000000001", { paidFen: 4900, maskedPhone: "130****0001" })], confirmZeroRefundsToday: true, dispatchableAtMs: t0, nowUtcMs: t0 });
  await dispatchPoolTick(db, { nowUtcMs: t0 });
  const [pkg1] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000001"));
  assert.equal(pkg1?.assignedWeaverId, wZj._id);
  await commitDouyinImport(db, {
    orderRows: [
      mkDyRow("6932000000000000002", { paidFen: 4900, city: "宁波市", maskedName: "李*", maskedPhone: "130****0002", promisedShipDeadlineAt: t0 + 72 * HOUR_MS }),
      mkDyRow("6932000000000000003", { paidFen: 4900, city: "温州市", maskedName: "王*", maskedPhone: "130****0003", doudianRiskTags: ["催发货"], promisedShipDeadlineAt: t0 + 72 * HOUR_MS }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: t0, nowUtcMs: t0,
  });
  await dispatchPoolTick(db, { nowUtcMs: t0 });
  const [pkgNormal] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000002"));
  const [pkgUrgent] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000003"));
  assert.deepEqual([pkgNormal?.status, pkgUrgent?.status, pkgUrgent?.assignedWeaverId], ["waiting_dispatch", "offered", wSc._id]);
  await dispatchPoolTick(db, { nowUtcMs: t0 + HOUR_MS });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgNormal!._id))?.status, "waiting_dispatch");
  await dispatchPoolTick(db, { nowUtcMs: t0 + 2 * HOUR_MS });
  const pkgNormalAt2h = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgNormal!._id);
  assert.deepEqual([pkgNormalAt2h?.status, pkgNormalAt2h?.assignedWeaverId], ["offered", wSc._id]);
});

test("Pre-dispatch buyerNote holds package in manual_hold and post-16:45 seal defers normal dispatch with weaver ETA", async () => {
  const db = new InMemoryDb();
  const tEvening = Date.UTC(2026, 11, 7, 9, 10, 0);
  await seedCatalog(db, { now: tEvening, styleOverrides: { standardMin: 120 } });
  const w = await seedLiveWeaver(db, { openid: "oid_eta", phone: "13800003333", weaverNo: "ZJ26102", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 240, now: tEvening });
  const imp = await commitDouyinImport(db, {
    orderRows: [
      mkDyRow("6932000000000000010", { paidFen: 4900, maskedName: "赵*", maskedPhone: "130****0010", buyerNote: "请帮我换粉色挂绳" }),
      mkDyRow("6932000000000000011", { paidFen: 4900, maskedName: "钱*", maskedPhone: "130****0011", promisedShipDeadlineAt: tEvening + 48 * HOUR_MS }),
      mkDyRow("6932000000000000012", { paidFen: 4900, maskedName: "孙*", maskedPhone: "130****0012", promisedShipDeadlineAt: tEvening + 10 * HOUR_MS }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: tEvening, nowUtcMs: tEvening,
  });
  const [heldPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000010"));
  assert.deepEqual([imp.heldForRiskReview, heldPkg?.status, (await db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.relatedId === heldPkg?._id)).length], [1, "manual_hold", 1]);
  const [normPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000011"));
  const [urgPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000012"));
  for (const [pkg, code] of [[normPkg!, "BAG-N1"], [urgPkg!, "BAG-U1"]] as const) {
    await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg._id, (c) => ({ ...c, status: "awaiting_seal", assignedWeaverId: w._id }));
    await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId(code), code, weaverId: w._id, batchId: asBagStickerBatchId("b1"), status: "unused", version: 1 });
  }
  const sealNorm = await sealAndSubmitShipment(db, { packageId: normPkg!._id, weaverId: w._id, bagStickerCode: "BAG-N1", sealedPhotoFileId: "f1", nowUtcMs: tEvening });
  const sealUrg = await sealAndSubmitShipment(db, { packageId: urgPkg!._id, weaverId: w._id, bagStickerCode: "BAG-U1", sealedPhotoFileId: "f2", nowUtcMs: tEvening });
  assert.match(sealNorm.expectedPickupText ?? "", /明天上午/);
  assert.match(sealUrg.expectedPickupText ?? "", /京东/);
  const snapEvening = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: tEvening });
  assert.deepEqual([snapEvening.deferredDispatchCount, snapEvening.readyDispatchGroups.length, snapEvening.readyDispatchGroups[0]!.unscheduledCommaOrderIds, snapEvening.readyDispatchGroups[0]!.preferJdUrgentRelay], [1, 1, "6932000000000000012", true]);
});

test("Early-make refund (<30min) lets weaver choose release_new vs keep_as_stock cleanly", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 11, 7, 3, 0, 0);
  await seedCatalog(db, { now: t0, styleOverrides: { standardMin: 120 } });
  const w = await seedLiveWeaver(db, { openid: "oid_ref", phone: "13800004444", weaverNo: "ZJ26103", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 480, now: t0 });
  await commitDouyinImport(db, {
    orderRows: [
      mkDyRow("6932000000000000021", { paidFen: 4900, maskedName: "周*", maskedPhone: "130****0021" }),
      mkDyRow("6932000000000000022", { paidFen: 4900, maskedName: "吴*", maskedPhone: "130****0022" }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: t0, nowUtcMs: t0,
  });
  await dispatchPoolTick(db, { nowUtcMs: t0 });
  for (const p of await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true)) await respondDispatchOffer(db, { packageId: p._id, weaverId: w._id, action: "accept", nowUtcMs: t0 + 1000 });
  const refRes = await commitDouyinImport(db, {
    orderRows: [], refundRows: [{ externalOrderId: "6932000000000000021", refundStatus: "refunded" }, { externalOrderId: "6932000000000000022", refundStatus: "refunded" }],
    enableEarlyMakeRefundChoice: true, dispatchableAtMs: t0 + 10 * MINUTE_MS, nowUtcMs: t0 + 10 * MINUTE_MS,
  });
  assert.equal(refRes.earlyRefundChoiceQueued, 2);
  const [p1] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000021"));
  const [p2] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("6932000000000000022"));
  assert.ok(p1?.status === "making" && Boolean(p1?.earlyRefundPendingAt));
  const r1 = await weaverResolveEarlyRefundChoice(db, { packageId: p1!._id, weaverId: w._id, choice: "release_new", nowUtcMs: t0 + 12 * MINUTE_MS });
  assert.deepEqual([r1.status, r1.stockRegistered], ["cancelled_full", false]);
  const r2 = await weaverResolveEarlyRefundChoice(db, { packageId: p2!._id, weaverId: w._id, choice: "keep_as_stock", nowUtcMs: t0 + 13 * MINUTE_MS });
  assert.deepEqual([r2.status, r2.stockRegistered, r2.pendingQcForStock, (await db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, (s) => s.weaverId === w._id)).length], ["cancelled_made", false, true, 0]);
});

test("Courier no-show triggers zero-human auto-reship, pushes courier phone to weaver dashboard, and auto-blocks carrier on 2nd no-show", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 11, 7, 3, 0, 0);
  await seedCatalog(db, { now: t0, styleOverrides: { standardMin: 120 } });
  const w = await seedLiveWeaver(db, { openid: "oid_reship", phone: "13800005555", weaverNo: "ZJ26105", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", dailyCapacityMin: 480, now: t0 });
  await commitDouyinImport(db, {
    orderRows: [
      mkDyRow("6932000000000000031", { paidFen: 4900, maskedName: "郑*", maskedPhone: "130****0031" }),
      mkDyRow("6932000000000000032", { paidFen: 4900, maskedName: "王*", maskedPhone: "130****0032" }),
    ],
    confirmZeroRefundsToday: true, dispatchableAtMs: t0, nowUtcMs: t0,
  });
  const pkgs = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true);
  for (let i = 0; i < pkgs.length; i++) {
    const pkg = pkgs[i]!; const code = `BAG-R${i + 1}`;
    await patchDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg._id, (c) => ({ ...c, status: "awaiting_seal", assignedWeaverId: w._id }));
    await db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId(code), code, weaverId: w._id, batchId: asBagStickerBatchId("b1"), status: "unused", version: 1 });
    await sealAndSubmitShipment(db, { packageId: pkg._id, weaverId: w._id, bagStickerCode: code, sealedPhotoFileId: `f_${i}`, nowUtcMs: t0 });
  }
  await importDouyinLogisticsCsv(db, {
    rows: [
      { externalOrderId: "6932000000000000031", trackingNo: "321510017570620", carrierCode: "YUNDA", courierName: "陆宣红", courierPhone: "15758841339", stationPhone: "0571-28218472" },
      { externalOrderId: "6932000000000000032", trackingNo: "321510017570621", carrierCode: "YUNDA", courierName: "陆宣红", courierPhone: "15758841339" },
    ],
    nowUtcMs: t0 + 10_000,
  });
  assert.equal((await weaverReportCourierNoShow(db, { packageId: pkgs[0]!._id, weaverId: w._id, nowUtcMs: t0 + HOUR_MS })).mode, "auto_reship_queued");
  const snap = await getDoudianCopilotStateSnapshot(db, { shopId: "D1", nowUtcMs: t0 + HOUR_MS + 1000 });
  assert.deepEqual([snap.autoReshipTasks.length, snap.autoReshipTasks[0]!.failedCarrierCode], [1, "YUNDA"]);
  assert.equal((await recordAutoReshipOutcome(db, { packageId: pkgs[0]!._id, failedCarrierCode: "YUNDA", newTrackingNo: "JT999000111222", newCarrierCode: "JITU", courierName: "陈师傅", courierPhone: "13900009999", nowUtcMs: t0 + HOUR_MS + 5000 })).carrierAutoBlocked, undefined);
  // D8c / AUTO_RESHIP_MAX_COUNT = 2: 2nd no-show queues 2nd reship, 3rd escalates to admin
  assert.equal((await weaverReportCourierNoShow(db, { packageId: pkgs[0]!._id, weaverId: w._id, nowUtcMs: t0 + 2 * HOUR_MS })).mode, "auto_reship_queued");
  assert.equal((await recordAutoReshipOutcome(db, { packageId: pkgs[0]!._id, failedCarrierCode: "JITU", newTrackingNo: "YT999000111222", newCarrierCode: "YUANTONG", courierName: "陈师傅", courierPhone: "13900009999", nowUtcMs: t0 + 2 * HOUR_MS + 2000 })).carrierAutoBlocked, undefined);
  assert.equal((await weaverReportCourierNoShow(db, { packageId: pkgs[0]!._id, weaverId: w._id, nowUtcMs: t0 + 2 * HOUR_MS + 3000 })).mode, "escalated_to_admin");
  assert.equal((await recordAutoReshipOutcome(db, { packageId: pkgs[1]!._id, failedCarrierCode: "YUNDA", newTrackingNo: "JT999000111333", newCarrierCode: "JITU", courierName: "陈师傅", courierPhone: "13900009999", nowUtcMs: t0 + 2 * HOUR_MS + 5000 })).carrierAutoBlocked, "YUNDA");
  assert.deepEqual((await db.get<UserDoc>(COLLECTIONS.USERS, w._id))?.blockedCarriers, ["YUNDA"]);
  const ports = createMockExternalPorts();
  const token = signAdminJwt({ sub: "admin_1", role: "admin", exp: t0 + 12 * HOUR_MS }, "secret_test_key_01");
  const dashRes = await dispatchCloudAction({ db, ports, app: "mp-weaver", openid: "oid_reship", adminJwtSecret: "secret_test_key_01", nowUtcMs: t0 + 2 * HOUR_MS + 6000 }, "weaver.dashboard", {});
  assert.equal(dashRes.ok, true);
  const firstPkgView = (dashRes.data as { packages: Array<{ shipmentPreview?: { courierName?: string; courierPhone?: string } }> }).packages[0];
  assert.deepEqual([firstPkgView?.shipmentPreview?.courierName, firstPkgView?.shipmentPreview?.courierPhone], ["陈师傅", "13900009999"]);
  assert.equal((await dispatchCloudAction({ db, ports, adminToken: token, adminJwtSecret: "secret_test_key_01", nowUtcMs: t0 + 2 * HOUR_MS + 7000 }, "admin.getCopilotStateSnapshot", { doudianShopId: "D1" })).ok, true);
  const syncFlagViaRoute = await dispatchCloudAction({ db, ports, adminToken: token, adminJwtSecret: "secret_test_key_01", nowUtcMs: t0 + 2 * HOUR_MS + 8000 }, "admin.recordSyncedDoudianFlags", { items: [{ packageId: pkgs[0]!._id, flagColor: "green" }] });
  assert.deepEqual([syncFlagViaRoute.ok, syncFlagViaRoute.ok && (syncFlagViaRoute.data as { updatedCount: number }).updatedCount, (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgs[0]!._id)))?.trackingNo], [true, 1, "YT999000111222"]);
});
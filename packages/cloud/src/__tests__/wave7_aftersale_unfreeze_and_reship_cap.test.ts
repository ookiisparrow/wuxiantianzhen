import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTO_RESHIP_MAX_COUNT, AppError, COLLECTIONS, ERROR_CODES, HOUR_MS, asAddressId, asFen, asOrderId, asPackageId, asSkuCode, asUserId,
  type AddressDoc, type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import { commitDouyinImport, getDoudianCopilotStateSnapshot } from "../services/douyinCsv.ts";
import { sweepOffersAndStalledPackages } from "../services/dispatch.ts";
import { confirmDouyinPickupCancelled, releaseAftersaleHold } from "../services/buyerMall/douyinAftersaleOps.ts";
import { partitionPackageForPartialReturn, resolvePendingRefundByAdmin } from "../services/buyerMall/helpers.ts";
import { requestMpBuyerRefund } from "../services/buyerMall.ts";
import { externalOrderIndexId, shipmentId, weaverStockId } from "../kit/ids.ts";
import { T0, createHarness, mkOrder, mkPayment, mkPkg, mkShipment, mkWeaver, putMany, seedBuyerWithAddr, seedCatalog } from "./_helpers.ts";

test("Wave 7 [M5-06]: closed aftersale unfreezing making package resets lastProgressAt and clears stallPromptedAt", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_w7_m506", { weaverNo: "ZJ26711", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const pkg = mkPkg("pkg_w7_m506", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_506"],
    assignedWeaverId: w._id, status: "making", queueSeq: 1,
    acceptedAt: T0 - 48 * HOUR_MS, lastProgressAt: T0 - 48 * HOUR_MS, stallPromptedAt: T0 - 10 * HOUR_MS,
    aftersaleState: "pending_review", aftersaleOrderIds: ["DY_W7_506"], orderAftersaleMap: { DY_W7_506: "pending_review" },
  });
  const idx: ExternalOrderIndexDoc = { _id: externalOrderIndexId("douyin_online", "DY_W7_506"), orderId: asOrderId("ord_w7_506"), packageId: pkg._id, createdAt: T0 - 48 * HOUR_MS };
  await putMany(h.db, [[COLLECTIONS.USERS, w], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.EXTERNAL_ORDER_INDEX, idx]]);

  const imp = await commitDouyinImport(h.db, {
    orderRows: [], refundRows: [], closedRefundExternalIds: ["DY_W7_506"],
    dispatchableAtMs: T0, nowUtcMs: T0,
  });
  assert.equal(imp.autoUnfrozenCount, 1);
  const afterUnfreeze = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
  assert.equal(afterUnfreeze?.aftersaleState, undefined);
  assert.equal(afterUnfreeze?.lastProgressAt, T0, "unfreezing making package must reset lastProgressAt to now");
  assert.equal(afterUnfreeze?.stallPromptedAt, undefined, "unfreezing making package must clear stallPromptedAt");

  // 5 minutes later, watchdog must NOT reclaim this freshly unfrozen package!
  const sw = await sweepOffersAndStalledPackages(h.db, T0 + 5 * 60_000);
  assert.equal(sw.reclaimedStalls, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))?.status, "making");
});

test("Wave 7 [M4-06 & M5-07 cloud]: autoReshipTasks includes expectedSenderAddress & respects AUTO_RESHIP_MAX_COUNT=2, and heartbeat returns pendingCancelPickupPackageIds", async () => {
  assert.equal(AUTO_RESHIP_MAX_COUNT, 2);
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const addr: AddressDoc = {
    _id: asAddressId("addr_w7_send"), ownerUserId: asUserId("usr_w7_reship"), type: "weaver_send",
    contactName: "林姨", contactPhone: "13800137701", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路7号",
    isDefault: true, createdAt: T0, updatedAt: T0,
  };
  const w = mkWeaver("usr_w7_reship", {
    weaverNo: "ZJ26721", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    doudianAddressAlias: "D1-ZJ26721-林姨", defaultSendAddrId: addr._id,
  });
  // autoReshipCount=1 should STILL qualify (< 2), while autoReshipCount=2 must NOT qualify
  const pkgCanReship2 = mkPkg("pkg_w7_r2", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_R2"],
    assignedWeaverId: w._id, status: "ready_to_ship",
  });
  const shipCanReship2 = mkShipment(pkgCanReship2._id, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "ZT_W7_R2",
    carrierCode: "zhongtong", autoReshipCount: 1, reshipRequestedAt: T0 - HOUR_MS,
  });
  const pkgCapped = mkPkg("pkg_w7_cap", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_CAP"],
    assignedWeaverId: w._id, status: "ready_to_ship",
  });
  const shipCapped = mkShipment(pkgCapped._id, {
    fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "JT_W7_CAP",
    carrierCode: "jtexpress", autoReshipCount: 2, reshipRequestedAt: T0 - HOUR_MS,
  });
  const pkgCancel = mkPkg("pkg_w7_canc", {
    channel: "douyin_online", doudianShopId: "D1", externalOrderIds: ["DY_W7_CANC"],
    assignedWeaverId: w._id, status: "ready_to_ship", aftersaleState: "cancel_pickup_pending",
  });
  await putMany(h.db, [
    [COLLECTIONS.ADDRESSES, addr], [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDER_PACKAGES, pkgCanReship2], [COLLECTIONS.SHIPMENTS, shipCanReship2],
    [COLLECTIONS.ORDER_PACKAGES, pkgCapped], [COLLECTIONS.SHIPMENTS, shipCapped],
    [COLLECTIONS.ORDER_PACKAGES, pkgCancel],
  ]);

  const snap = await getDoudianCopilotStateSnapshot(h.db, { shopId: "D1", nowUtcMs: T0 });
  const t2 = snap.autoReshipTasks.find((t) => t.packageId === pkgCanReship2._id);
  assert.ok(t2, "autoReshipCount=1 must qualify when AUTO_RESHIP_MAX_COUNT=2");
  assert.deepEqual(t2?.expectedSenderAddress, { province: "浙江省", city: "杭州市", contactPhoneLast4: "7701" });
  assert.equal(snap.autoReshipTasks.find((t) => t.packageId === pkgCapped._id), undefined, "autoReshipCount=2 must NOT qualify");

  const hb = await h.admin("admin.workstationHeartbeat", { shopId: "D1", autopilotEnabled: true });
  assert.ok(Array.isArray(hb.pendingCancelPickupPackageIds) && hb.pendingCancelPickupPackageIds.includes(pkgCancel._id));
});

test("PR-18a.5: pickup cancellation channel separation (Douyin workstation vs MP kuaidi100 cancel+CAS retry) & releaseAftersaleHold", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_18a_w7_b", "13900018007");
  const wDy = mkWeaver("usr_18a_w7_dy", { pool: "live", creditScore: 130, qcTier: "skip", doudianAddrSyncState: "synced" });
  const wMp = mkWeaver("usr_18a_w7_mp", { pool: "mp", creditScore: 130, qcTier: "skip" });

  let kuaidiCancelCalls = 0;
  let wxInitCalls = 0;
  const countedLogistics = {
    ...h.ports.logistics,
    async cancelPickup(taskId: string, reason: string, orderId?: string, billingMode?: "platform_prepaid" | "sender_cod") {
      kuaidiCancelCalls++;
      return h.ports.logistics.cancelPickup(taskId, reason, orderId, billingMode);
    },
  };
  const countedPayment = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) {
      wxInitCalls++;
      return { wxRefundId: `wx_w7_${p.outRefundNo}`, status: "SUCCESS" as const };
    },
  };

  await putMany(h.db, [
    [COLLECTIONS.USERS, wDy], [COLLECTIONS.USERS, wMp],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_dy_hold", {
      channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: wDy._id,
      aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: ["DY_HOLD_1"],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_dy_hold", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "SF_KEEP_1" })],
  ]);
  const dyHoldAfter = await releaseAftersaleHold(h.db, {
    packageId: "pkg_18a_dy_hold", adminUserId: "usr_admin", logisticsPort: countedLogistics, nowUtcMs: T0,
  });
  assert.equal(dyHoldAfter.aftersaleState, undefined);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_18a_dy_hold")))?.trackingNo, "SF_KEEP_1");
  assert.equal(kuaidiCancelCalls, 0, "Douyin releaseAftersaleHold must not call kuaidi100 cancelPickup");

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_mp_hold", { channel: "mp_wechat", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_18a_mp_hold", { buyerUserId: buyerId, amountFen: asFen(5900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_mp_hold", {
      channel: "mp_wechat", status: "ready_to_ship", buyerUserId: buyerId, assignedWeaverId: wMp._id,
      orderIds: ["ord_18a_mp_hold"], aftersaleState: "cancel_pickup_pending",
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_mp_hold", {
      fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", trackingNo: "KD_HOLD_1", kuaidi100TaskId: "kd_t_hold_1", kuaidi100OrderId: "kd_o_hold_1",
    })],
  ]);
  await assert.rejects(
    () => confirmDouyinPickupCancelled(h.db, { packageId: "pkg_18a_mp_hold", outcome: "cancelled", adminUserId: "usr_admin", nowUtcMs: T0 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const mpHoldAfter = await releaseAftersaleHold(h.db, {
    packageId: "pkg_18a_mp_hold", adminUserId: "usr_admin", logisticsPort: countedLogistics, nowUtcMs: T0 + 100,
  });
  assert.equal(mpHoldAfter.aftersaleState, undefined);
  assert.equal(kuaidiCancelCalls, 1);
  const mpHoldShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_18a_mp_hold"));
  assert.equal(mpHoldShip?.status, "ready_to_ship");
  assert.equal(mpHoldShip?.pickupRetryCount, 1, "releaseAftersaleHold must bump pickupRetryCount for _rN fence");
  assert.ok(mpHoldShip?.voidedTrackingNos?.includes("KD_HOLD_1"));

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_18a_mp_mk", { channel: "mp_wechat", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5900) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_18a_mp_mk", { buyerUserId: buyerId, amountFen: asFen(5900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_mp_mk", {
      channel: "mp_wechat", status: "ready_to_ship", buyerUserId: buyerId, assignedWeaverId: wMp._id,
      orderIds: ["ord_18a_mp_mk"], bagQrCode: "BAG_18A_MP_1",
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_mp_mk", {
      fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", trackingNo: "KD_MK_1", kuaidi100TaskId: "kd_t_mk_1", kuaidi100OrderId: "kd_o_mk_1",
    })],
  ]);
  const mkRef = await requestMpBuyerRefund(h.db, { orderId: "ord_18a_mp_mk", buyerUserId: buyerId, reason: "不想要了", nowUtcMs: T0 + 200 });
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_18a_mp_mk")))?.status, "pickup_scheduled");
  const mkDone = await resolvePendingRefundByAdmin(h.db, {
    refundId: mkRef._id, adminUserId: "usr_admin", approve: true,
    paymentPort: countedPayment, logisticsPort: countedLogistics, nowUtcMs: T0 + 300,
  });
  assert.equal(mkDone.status, "succeeded");
  const mkDup = await resolvePendingRefundByAdmin(h.db, {
    refundId: mkRef._id, adminUserId: "wxpay_refund_webhook", approve: true,
    paymentPort: countedPayment, logisticsPort: countedLogistics, confirmedFromWebhook: true, nowUtcMs: T0 + 350,
  });
  assert.equal(mkDup.status, "succeeded");
  assert.equal(kuaidiCancelCalls, 2);
  assert.equal(wxInitCalls, 1);
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wMp._id, "TZ-SASA-01")))?.availableQty, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_18a_mp_mk")))?.status, "cancelled_made");

  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_18a_mp_cas", {
      channel: "mp_wechat", status: "ready_to_ship", buyerUserId: buyerId, assignedWeaverId: wMp._id,
      aftersaleState: "cancel_pickup_pending",
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_18a_mp_cas", {
      fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", trackingNo: "KD_CAS_1", kuaidi100TaskId: "kd_t_cas_1", kuaidi100OrderId: "kd_o_cas_1",
    })],
  ]);
  let injectedCasOnce = false;
  const origTx = h.db.transaction.bind(h.db);
  const casDb = Object.assign(Object.create(Object.getPrototypeOf(h.db)), h.db, {
    async transaction<T>(fn: Parameters<typeof h.db.transaction<T>>[0]): Promise<T> {
      if (!injectedCasOnce) {
        injectedCasOnce = true;
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "simulated transient conflict after pickup cancel");
      }
      return origTx(fn);
    },
  });
  const casRel = await releaseAftersaleHold(casDb, {
    packageId: "pkg_18a_mp_cas", adminUserId: "usr_admin", logisticsPort: countedLogistics, nowUtcMs: T0 + 400,
  });
  assert.equal(casRel.aftersaleState, undefined);
  assert.equal(kuaidiCancelCalls, 3, "CAS retry after cancelPickup must not invoke cancelPickup a second time");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_18a_mp_cas")))?.status, "ready_to_ship");
});

test("PR-18a.6 (#73): partitionPackageForPartialReturn recomputes returnedPaidTotalFen consistently when returnedOrderIds has empty intersection", () => {
  const o1 = mkOrder("ord_p73_1", { channel: "douyin_online", externalOrderId: "DY_P73_1", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(4200) });
  const o2 = mkOrder("ord_p73_2", { channel: "douyin_online", externalOrderId: "DY_P73_2", skuCode: "TZ-SASA-01", qty: 1, totalPaidFen: asFen(5800) });
  const pkg = mkPkg("pkg_p73", {
    channel: "douyin_online",
    orderIds: [o1._id, o2._id],
    externalOrderIds: ["DY_P73_1", "DY_P73_2"],
    itemsSnapshot: [{ ...mkPkg("t_p73").itemsSnapshot[0]!, skuCode: asSkuCode("TZ-SASA-01"), qty: 2 }],
    totalMin: 120,
  });
  const orderMap = new Map<string, OrderDoc>([[o1._id, o1], [o2._id, o2]]);

  const emptyHit = partitionPackageForPartialReturn(pkg, ["ord_non_existent"], orderMap);
  assert.equal(emptyHit.isSplit, false);
  assert.deepEqual(emptyHit.returnedOrderIds, [o1._id, o2._id]);
  assert.equal(emptyHit.returnedPaidTotalFen, asFen(10000));

  const partial = partitionPackageForPartialReturn(pkg, [o1._id], orderMap);
  assert.equal(partial.isSplit, true);
  assert.equal(partial.returnedPaidTotalFen, asFen(4200));

  const missingMapHit = partitionPackageForPartialReturn(pkg, [o1._id], new Map<string, OrderDoc>([[o2._id, o2]]));
  assert.equal(missingMapHit.isSplit, false);
  assert.deepEqual(missingMapHit.returnedOrderIds, [o1._id, o2._id]);
  assert.equal(missingMapHit.returnedPaidTotalFen, asFen(5800));
});

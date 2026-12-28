import test from "node:test";
import assert from "node:assert/strict";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, asFen, asPackageId, asTicketId,
  type LedgerEntryDoc, type OrderPackageDoc, type PackageItemSnapshot, type ShipmentDoc, type TicketDoc, asSkuCode,
} from "@wxtz/shared";
import {
  InMemoryDb,
  WxCloudDbAdapter,
  applyTaxBrakeToPlanEntry,
  checkWeaverAddressDeletePreflight,
  commitDouyinImport,
  confirmDouyinPickupCancelled,
  createWeChatOpenApiPorts,
  dispatchOfferId,
  fetchWithTimeoutAndRetry,
  handleKuaidi100Webhook,
  importDouyinLogisticsCsv,
  mapCarrierToWeChatExpressCompany,
  normalizeKuaidi100WebhookPayload,
  parsePickupWindow,
  transitionDoc,
  reconcileDouyinShippingBills,
  resolveCloudAlertWebhookUrl,
  resolveInTransitReturn,
  resolvePendingRefundByAdmin,
  respondDispatchOffer,
  saveCloudAlertWebhookConfig,
  shipmentId,
  sweepPendingWeChatShippingUploads,
  weaverReportCourierNoShow,
  weaverReportTrackingNo,
  weaverStockId,
} from "../index.ts";
import {
  T0, createHarness, makeMockWxDb, mkAddr, mkOffer, mkOrder, mkPayment, mkPkg, mkShipment, mkWeaver, putMany, seedCatalog, seedDoc } from "./_helpers.ts";

const mkItem = (skuCode: string, skuName: string): PackageItemSnapshot => ({
  skuCode: asSkuCode(skuCode),
  skuName,
  qty: 1,
  standardMin: 60,
  craftFeeFen: asFen(1500),
  materialCostFen: asFen(300),
  yarnPoolAccrualFen: asFen(200),
  weaverShipShareFen: asFen(0),
  saleType: "made_to_order",
  yarnBomSnapshot: [],
});

test("R4-M1 & M5-01 & M5-02 & M5-03: synthetic partial refund in pickup_scheduled stays manual_hold, cancel_failed guards shipped, manual_hold already_picked_up escalates", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });

  // M5-01: 2 synthetic slots under parent P in ready_to_ship + pickup_scheduled; 1 real child confirmed refund
  const parent = "6962000000000010001";
  const s1 = `${parent}_1`;
  const s2 = `${parent}_2`;
  const w = mkWeaver("usr_r4_w1", { weaverNo: "ZJ26501", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26501-林姨" });
  const o1 = mkOrder("ord_r4_1", { channel: "douyin_online", externalOrderId: s1, skuCode: "TZ-SASA-01" });
  const o2 = mkOrder("ord_r4_2", { channel: "douyin_online", externalOrderId: s2, skuCode: "TZ-MOMO-01" });
  const pkg = mkPkg("pkg_r4_synth", {
    channel: "douyin_online",
    status: "ready_to_ship",
    assignedWeaverId: w._id,
    orderIds: [o1._id, o2._id],
    externalOrderIds: [s1, s2],
    itemsSnapshot: [mkItem("TZ-SASA-01", "萨萨"), mkItem("TZ-MOMO-01", "沫沫")],
  });
  const ship = mkShipment("pkg_r4_synth", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_SYNTH_01", carrierCode: "yunda" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w],
    [COLLECTIONS.ORDERS, o1],
    [COLLECTIONS.ORDERS, o2],
    [COLLECTIONS.ORDER_PACKAGES, pkg],
    [COLLECTIONS.SHIPMENTS, ship],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: `douyin_online:${s1}`, channel: "douyin_online", externalOrderId: s1, parentExternalOrderId: parent, orderId: o1._id, packageId: pkg._id, createdAt: T0, updatedAt: T0, version: 1 }],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: `douyin_online:${s2}`, channel: "douyin_online", externalOrderId: s2, parentExternalOrderId: parent, orderId: o2._id, packageId: pkg._id, createdAt: T0, updatedAt: T0, version: 1 }],
  ]);

  await commitDouyinImport(h.db, {
    orderRows: [],
    refundRows: [{ externalOrderId: "6962000000000010091", parentExternalOrderId: parent, refundStatus: "refunded", stage: "confirmed" }],
    dispatchableAtMs: T0 + 2 * HOUR_MS,
    nowUtcMs: T0 + 1000,
  });
  const pkgAfterImp = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
  assert.equal(pkgAfterImp.aftersaleState, "cancel_pickup_pending");
  assert.equal(pkgAfterImp.confirmedRefundOrderIds?.length ?? 0, 0, "ambiguous partial refund must NOT mark all synthetic slots confirmed");

  await confirmDouyinPickupCancelled(h.db, { packageId: pkg._id, outcome: "cancelled", adminUserId: "adm_1", nowUtcMs: T0 + 2000 });
  const pkgAfterCancel = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
  assert.equal(pkgAfterCancel.status, "manual_hold", "ambiguous partial cancel must park in manual_hold, NOT kill all orders");
  assert.equal(pkgAfterCancel.aftersaleState, "pending_review");
  assert.equal((await h.db.get<any>(COLLECTIONS.ORDERS, o1._id))?.status, "paid");
  assert.equal((await h.db.get<any>(COLLECTIONS.ORDERS, o2._id))?.status, "paid");

  // M5-02: cancel_failed must NOT downgrade a shipped/in_transit_intercept package to cancel_pickup_pending
  const pkgShipped = mkPkg("pkg_r4_shipped", { channel: "douyin_online", status: "shipped", aftersaleState: "in_transit_intercept", assignedWeaverId: w._id });
  const shipTransit = mkShipment("pkg_r4_shipped", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YD_SHIP_02", pickedUpAt: T0 });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgShipped], [COLLECTIONS.SHIPMENTS, shipTransit]]);
  await confirmDouyinPickupCancelled(h.db, { packageId: pkgShipped._id, outcome: "cancel_failed", adminUserId: "adm_1", nowUtcMs: T0 + 3000 });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgShipped._id))?.aftersaleState, "in_transit_intercept");

  // M5-03: manual_hold + pickup_scheduled -> already_picked_up escalates cleanly to shipped + in_transit_intercept
  const pkgHold = mkPkg("pkg_r4_hold", { channel: "douyin_online", status: "manual_hold", aftersaleState: "cancel_pickup_pending", assignedWeaverId: w._id });
  const shipHold = mkShipment("pkg_r4_hold", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_HOLD_03" });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgHold], [COLLECTIONS.SHIPMENTS, shipHold]]);
  await confirmDouyinPickupCancelled(h.db, { packageId: pkgHold._id, outcome: "already_picked_up", adminUserId: "adm_1", nowUtcMs: T0 + 4000 });
  const pkgHoldAfter = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgHold._id))!;
  assert.equal(pkgHoldAfter.status, "shipped");
  assert.equal(pkgHoldAfter.aftersaleState, "in_transit_intercept");
});

test("R4-M2: dirty_addr_changed preflight requires allowDirtyAddressReplace and paused weaver can still accept already-offered order", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_r4_m2", { weaverNo: "ZJ26502", acceptingOrders: false, doudianAddrSyncState: "dirty_addr_changed" });
  const wPaused = mkWeaver("usr_r4_m2_paused", { weaverNo: "ZJ26509", pool: "live", acceptingOrders: false, doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26509-林姨" });
  const pkg = mkPkg("pkg_r4_m2", { channel: "douyin_online", status: "offered", attemptCount: 1, assignedWeaverId: w._id, doudianShopId: "D1" });
  const pkgPaused = mkPkg("pkg_r4_m2_p", { channel: "douyin_online", status: "offered", attemptCount: 1, assignedWeaverId: wPaused._id, doudianShopId: "D1" });
  const offPaused = mkOffer(dispatchOfferId("pkg_r4_m2_p", 1), "pkg_r4_m2_p", wPaused._id, { expireAt: T0 + 2 * HOUR_MS });
  await putMany(h.db, [[COLLECTIONS.USERS, w], [COLLECTIONS.USERS, wPaused], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.ORDER_PACKAGES, pkgPaused], [COLLECTIONS.DISPATCH_OFFERS, offPaused]]);

  const blockedPre = await checkWeaverAddressDeletePreflight(h.db, { userId: w._id, doudianShopId: "D1" });
  assert.equal(blockedPre.canDelete, false);
  const allowedPre = await checkWeaverAddressDeletePreflight(h.db, { userId: w._id, doudianShopId: "D1", allowDirtyAddressReplace: true });
  assert.equal(allowedPre.canDelete, true);

  // Paused weaver accepting an already-offered package succeeds
  const res = await respondDispatchOffer(h.db, { weaverId: wPaused._id, packageId: pkgPaused._id, action: "accept", nowUtcMs: T0 + 1000 });
  assert.equal(res.status, "making");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgPaused._id))?.status, "making");
});

test("R4-M3 & M5-04: WeChat carrier normalization/deferral, Kuaidi100 past window rollover & thirdOrderId, Law 5 escalation, sweep starvation fix, and no-show guards", async () => {
  // M3-01: WeChat never fabricates ZTO and normalizes Chinese carrier names
  assert.equal(mapCarrierToWeChatExpressCompany("顺丰速运"), "SF");
  assert.throws(() => mapCarrierToWeChatExpressCompany(""), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  const wxPorts = createWeChatOpenApiPorts(
    { buyer: { appId: "wx_test", appSecret: "sec_test" } },
    { fetchImpl: (async () => new Response(JSON.stringify({ errcode: 0, access_token: "tok", expires_in: 7200 }), { status: 200 })) as typeof fetch },
  );
  const deferred = await wxPorts.shipping.uploadMiniProgramShippingInfo({
    wxTransactionId: "4200001",
    buyerOpenid: "oid_b1",
    trackingNo: "998877665544",
    carrierCode: undefined,
    itemDesc: "手工挂件",
  });
  assert.equal(deferred.uploaded, false);
  assert.equal(deferred.deferredReason, "unresolved_carrier_auto");

  // M3-02 & M3-09: Kuaidi100 past "今天 14:00-16:00" at 19:00 CST rolls forward to 明天, and normalizer extracts thirdOrderId/pickupCode/courier
  const eveningUtcMs = Date.parse("2026-12-12T19:00:00+08:00");
  const rolled = parsePickupWindow("今天 14:00-16:00", eveningUtcMs);
  assert.equal(rolled.dayType, "明天");
  assert.equal(rolled.pickupStartTime, "09:00");
  const normWh = normalizeKuaidi100WebhookPayload({
    taskId: "T_AMB_1",
    status: "1",
    thirdOrderId: "pkg_ambig_r0",
    courierName: "张师傅",
    courierMobile: "13800138000",
    pickupCode: "4321",
  });
  assert.equal(normWh.packageId, "pkg_ambig");
  assert.equal(normWh.courierName, "张师傅");
  assert.equal(normWh.courierPhone, "13800138000");
  assert.equal(normWh.pickupCode, "4321");

  // M3-04 + M3-05 + M3-07 + M3-08: Law 5 escalation, 60-unresolved sweep starvation fix, unscheduled reportTrackingNo guard, frozen no-show guard
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_r4_m3", { weaverNo: "ZJ26503" });
  const addr = mkAddr("addr_r4_m3", w._id);
  w.defaultSendAddrId = addr._id;
  await putMany(h.db, [[COLLECTIONS.USERS, w], [COLLECTIONS.ADDRESSES, addr]]);

  // M3-04: cancel_pickup_pending + picked_up escalates cleanly to in_transit_intercept
  const pkgL5 = mkPkg("pkg_r4_law5", { channel: "mp_wechat", status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", assignedWeaverId: w._id });
  const shipL5 = mkShipment("pkg_r4_law5", { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", kuaidi100TaskId: "T_LAW5_R4" });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgL5], [COLLECTIONS.SHIPMENTS, shipL5]]);
  await handleKuaidi100Webhook(h.db, { taskId: "T_LAW5_R4", state: "picked_up", trackingNo: "ZT555555551234", carrierCode: "zhongtong", shippingPort: h.ports.shipping, nowUtcMs: T0 + 1000 });
  const pkgL5After = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgL5._id))!;
  assert.equal(pkgL5After.status, "shipped");
  assert.equal(pkgL5After.aftersaleState, "in_transit_intercept");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_mp_intercept_${pkgL5._id}`)))?.alertSeverity, "critical");

  // M3-05: 60 older unresolved auto shipments must NOT starve a newer healthy shipment
  for (let i = 0; i < 60; i++) {
    const pid = `pkg_stuck_${i}`;
    await h.db.seedBatch(async () => {
      await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", status: "shipped", assignedWeaverId: w._id, updatedAt: T0 + i }));
      await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pid, { fulfillMode: "kuaidi100_pickup", status: "in_transit", carrierCode: "auto", trackingNo: `AUTO${i}`, wxShippingSyncStatus: "pending", updatedAt: T0 + i }));
    });
  }
  const buyerM305 = mkWeaver("usr_buyer_1", { roles: ["buyer"], buyerOpenid: "oid_buyer_m305" });
  const healthyOrd = mkOrder("ord_healthy_m305", { channel: "mp_wechat", buyerUserId: buyerM305._id, externalOrderId: "420000999" });
  const healthyPay = mkPayment(healthyOrd._id, { buyerUserId: buyerM305._id, status: "paid", wxTransactionId: "420000999" });
  const healthyPkg = mkPkg("pkg_healthy_m305", { channel: "mp_wechat", status: "shipped", buyerUserId: buyerM305._id, assignedWeaverId: w._id, orderIds: [healthyOrd._id], updatedAt: T0 + 9999 });
  const healthyShip = mkShipment("pkg_healthy_m305", { fulfillMode: "weaver_self_ship", status: "in_transit", carrierCode: "zhongtong", trackingNo: "ZT780000000012", wxShippingSyncStatus: "pending", updatedAt: T0 + 9999 });
  await putMany(h.db, [[COLLECTIONS.USERS, buyerM305], [COLLECTIONS.ORDERS, healthyOrd], [COLLECTIONS.PAYMENTS, healthyPay], [COLLECTIONS.ORDER_PACKAGES, healthyPkg], [COLLECTIONS.SHIPMENTS, healthyShip]]);
  const sweepRes = await sweepPendingWeChatShippingUploads(h.db, h.ports.shipping, T0 + 10_000);
  assert.equal(sweepRes.uploadedCount, 1);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(healthyPkg._id)))?.wxShippingSyncStatus, "uploaded");

  // M3-07: weaverReportTrackingNo rejects unscheduled kuaidi100_pickup
  const pkgUnsched = mkPkg("pkg_r4_unsched", { channel: "mp_wechat", status: "ready_to_ship", assignedWeaverId: w._id });
  const shipUnsched = mkShipment("pkg_r4_unsched", { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgUnsched], [COLLECTIONS.SHIPMENTS, shipUnsched]]);
  await assert.rejects(
    () => weaverReportTrackingNo(h.db, { weaverId: w._id, packageId: pkgUnsched._id, trackingNo: "YT99999999999", nowUtcMs: T0 + 2000 }),
    /尚未完成预约上门取件下单/,
  );

  // M3-08: weaverReportCourierNoShow blocks aftersale-frozen package
  const pkgFrz = mkPkg("pkg_r4_frz", { channel: "mp_wechat", status: "ready_to_ship", aftersaleState: "pending_review", assignedWeaverId: w._id });
  const shipFrz = mkShipment("pkg_r4_frz", { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", kuaidi100TaskId: "T_FRZ" });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgFrz], [COLLECTIONS.SHIPMENTS, shipFrz]]);
  await assert.rejects(
    () => weaverReportCourierNoShow(h.db, { weaverId: w._id, packageId: pkgFrz._id, logisticsPort: h.ports.logistics, nowUtcMs: T0 + 3000 }),
    /售后审核冻结/,
  );

  // M5-04: WxCloudDbAdapter transaction enforces Package×Shipment invariant
  const backingDb = new InMemoryDb({ enforceWorldInvariants: false });
  const mockWx = makeMockWxDb(backingDb);
  const wxAdapter = new WxCloudDbAdapter(mockWx);
  await seedDoc(wxAdapter, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_wx_inv", { status: "ready_to_ship", aftersaleState: "cancel_pickup_pending" }));
  await backingDb.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_wx_inv", { status: "in_transit" }));
  await assert.rejects(
    () => wxAdapter.transaction(async (tx) => {
      const p = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_wx_inv")))!;
      await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, p, "shipped");
    }),
    /Law5/,
  );
});

test("R4-M4-04 & M5-07 & M7-07 & M8-01..05 & M8-09: cancel-only demotion, refund rejection unfreeze, DB-first webhook, bill reconcile, and ltd tax brake", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const w = mkWeaver("usr_r4_m8", { weaverNo: "ZJ26508" });
  await h.db.put(COLLECTIONS.USERS, w);

  // M4-04: admin.recordAutoReshipCancelOnly demotes pickup_scheduled -> ready_to_ship
  const pkgReship = mkPkg("pkg_r4_reship", { channel: "douyin_online", status: "ready_to_ship", assignedWeaverId: w._id });
  const shipReship = mkShipment("pkg_r4_reship", { fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "YD_OLD_1", carrierCode: "yunda", reshipRequestedAt: T0 });
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgReship], [COLLECTIONS.SHIPMENTS, shipReship]]);
  const cancelOnlyRes = await h.admin("admin.recordAutoReshipCancelOnly", {
    packageId: pkgReship._id,
    failedCarrierCode: "yunda",
    reason: "重约未通过安全锁",
  });
  assert.equal(cancelOnlyRes.shipment.status, "ready_to_ship");
  const shipDemoted = (await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgReship._id)))!;
  assert.equal(shipDemoted.status, "ready_to_ship");
  assert.equal(shipDemoted.trackingNo, undefined);
  assert.ok(shipDemoted.excludedCarriers?.includes("yunda"));

  // M5-07: rejecting signed refund clears signed_return_pending
  const pkgSigned = mkPkg("pkg_r4_signed", {
    channel: "mp_wechat", status: "signed", aftersaleState: "signed_return_pending",
    orderIds: ["ord_signed_1"], orderAftersaleMap: { ord_signed_1: "pending_review" }, assignedWeaverId: w._id,
  });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgSigned],
    [COLLECTIONS.SHIPMENTS, mkShipment(pkgSigned._id, { fulfillMode: "kuaidi100_pickup", status: "signed", carrierCode: "zhongtong", trackingNo: "ZT_R4_SIGNED", pickedUpAt: T0 - DAY_MS })],
    [COLLECTIONS.REFUNDS, { _id: "ref_r4_signed", orderId: "ord_signed_1", packageId: pkgSigned._id, channel: "mp_wechat", buyerId: "usr_b1", reasonCode: "buyer_return_7d", amountFen: asFen(5800), status: "pending_review", createdAt: T0, updatedAt: T0, version: 1 }],
  ]);
  await resolvePendingRefundByAdmin(h.db, { refundId: "ref_r4_signed", approve: false, adminUserId: "adm_1", nowUtcMs: T0 + 1000 });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgSigned._id))?.aftersaleState, undefined);

  // M7-07: DB alertWebhook takes precedence over WXTZ_ALERT_WEBHOOK_URL env fallback
  const prevEnv = process.env.WXTZ_ALERT_WEBHOOK_URL;
  process.env.WXTZ_ALERT_WEBHOOK_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/old-env-hook";
  try {
    await saveCloudAlertWebhookConfig(h.db, { url: "https://open.feishu.cn/open-apis/bot/v2/hook/new-db-hook", enabled: false }, T0, "adm_1");
    assert.equal(await resolveCloudAlertWebhookUrl(h.db), "");
    await saveCloudAlertWebhookConfig(h.db, { enabled: true }, T0 + 1000, "adm_1");
    assert.equal(await resolveCloudAlertWebhookUrl(h.db), "https://open.feishu.cn/open-apis/bot/v2/hook/new-db-hook");
  } finally {
    if (prevEnv === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL;
    else process.env.WXTZ_ALERT_WEBHOOK_URL = prevEnv;
  }

  // M8-01: resolved in_transit_intercept return is NOT resurrected by historical daily logistics reconcile
  const pkgRet = mkPkg("pkg_r4_ret", {
    channel: "douyin_online", status: "shipped", aftersaleState: "in_transit_intercept", assignedWeaverId: w._id,
    externalOrderIds: ["6969000000000010001"],
    itemsSnapshot: [mkItem("TZ-SASA-01", "萨萨")],
  });
  const shipRet = mkShipment("pkg_r4_ret", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT90000001", pickedUpAt: T0 });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgRet],
    [COLLECTIONS.SHIPMENTS, shipRet],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: "douyin_online:6969000000000010001", channel: "douyin_online", externalOrderId: "6969000000000010001", orderId: "ord_ret_1", packageId: pkgRet._id, createdAt: T0, updatedAt: T0, version: 1 }],
  ]);
  await resolveInTransitReturn(h.db, { packageId: pkgRet._id, outcome: "return_to_weaver_stock", adminUserId: "adm_1", nowUtcMs: T0 + 2000 });
  assert.equal((await h.db.get<any>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  await importDouyinLogisticsCsv(h.db, { rows: [{ externalOrderId: "6969000000000010001", trackingNo: "YT90000001", pickedUpAtMs: T0 }], nowUtcMs: T0 + DAY_MS });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgRet._id))?.aftersaleState, "resolved");
  assert.equal((await h.db.get<any>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);

  // M8-02 + M8-03 + M8-04 + M8-05: shared trackingNo single ledger debit, intercept_fee excluded, JSON vs CSV dedupe
  const pkgB1 = mkPkg("pkg_bill_1", { channel: "douyin_online", status: "shipped", assignedWeaverId: w._id });
  const pkgB2 = mkPkg("pkg_bill_2", { channel: "douyin_online", status: "shipped", assignedWeaverId: w._id });
  const shipB1 = mkShipment("pkg_bill_1", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_SHARED_01" });
  const shipB2 = mkShipment("pkg_bill_2", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "YT_SHARED_01" });
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, pkgB1], [COLLECTIONS.ORDER_PACKAGES, pkgB2],
    [COLLECTIONS.SHIPMENTS, shipB1], [COLLECTIONS.SHIPMENTS, shipB2],
    [COLLECTIONS.LEDGER_ENTRIES, {
      _id: `intercept_fee:${pkgB1._id}`, eventType: "ship_fee", bizId: pkgB1._id, idempotencyKey: `intercept_fee:${pkgB1._id}`,
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, debitFen: asFen(800), creditFen: asFen(0) },
        { accountCode: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, debitFen: asFen(0), creditFen: asFen(800) },
      ],
      createdAt: T0, updatedAt: T0, version: 1,
    }],
  ]);
  await reconcileDouyinShippingBills(h.db, {
    bills: [
      { trackingNo: "YT_SHARED_01", totalCostFen: 500, billKey: "YT_SHARED_01|首重运费|500|2026-12-12 10:00:00" },
      { trackingNo: "YT_SHARED_01", totalCostFen: 500, billKey: "csv:YT_SHARED_01|首重运费|2026-12-12 10:00:00|500#1" },
    ],
    nowUtcMs: T0 + 5000,
  });
  const ledgerAll = await h.db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee" });
  let douyinArCredit = 0;
  for (const e of ledgerAll) {
    if (e._id.startsWith("ship_fee:")) {
      for (const l of e.lines) if (l.accountCode === LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR) douyinArCredit += l.creditFen - l.debitFen;
    }
  }
  assert.equal(douyinArCredit, 500, "shared trackingNo + JSON/CSV duplicate + intercept_fee must net to exactly 500 fen on ASSET_DOUYIN_AR");

  // M8-09: legalEntityId === "ltd" bypasses sole-prop default ¥95,000 hard-stop
  const ltdPlan = applyTaxBrakeToPlanEntry(
    { readyStock: 2, craftCapacity: 11, totalSafeQty: 13 },
    12_000_000,
    5800,
    { legalEntityId: "ltd", taxBrakeFen: 9_500_000 },
  );
  assert.equal(ltdPlan.totalSafeQty, 13);
  assert.equal(ltdPlan.taxBrake?.brakeLevel, "normal");
});

test("BP10-02: fetchWithTimeoutAndRetry short-circuits aborted callerSignal and throws TimeoutError via AbortSignal.timeout", async () => {
  let called = 0;
  const aborted = AbortSignal.abort(new DOMException("caller cancelled", "AbortError"));
  await assert.rejects(
    () =>
      fetchWithTimeoutAndRetry(
        (async () => {
          called += 1;
          return new Response("ok", { status: 200 });
        }) as typeof fetch,
        "https://example.invalid/ping",
        { signal: aborted },
        { idempotent: true, maxRetries: 2, timeoutMs: 200 },
      ),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
  );
  assert.equal(called, 0, "must not call fetchImpl when callerSignal is already aborted");

  await assert.rejects(
    () =>
      fetchWithTimeoutAndRetry(
        ((_url: string | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          })) as typeof fetch,
        "https://example.invalid/slow",
        {},
        { timeoutMs: 25, idempotent: false },
      ),
    (err: unknown) => err instanceof Error && err.name === "TimeoutError",
  );
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, asFen,
  type OrderPackageDoc, type PhotoReviewDoc, type ShipmentDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb, commitDouyinImport, createKuaidi100LogisticsPort, createMockExternalPorts,
  dispatchCloudAction, dispatchPoolTick, listOpenDeadLetters, loginOrMergeUser,
  normalizeKuaidi100WebhookPayload, paymentId, recordDouyinReturnAtStation,
  recruitFunnelId, requestMpBuyerRefund, resolveInTransitReturn, resolvePendingRefundByAdmin,
  respondDispatchOffer, shipmentId, signContractAndApproveWeaver, submitFinishedWork,
  sweepPhotoReviewSla, sweepSettleEligiblePackages, sweepUnscheduledMpPickups,
  weaverAccountId, weaverResolveEarlyRefundChoice, weaverStockId,
} from "../index.ts";
import { ensureIdempotentAlertTicket } from "../kit/alerts.ts";

const T0 = Date.UTC(2026, 6, 1, 2, 0, 0);

test("Wave 10 [F06, F09, F11, F12]: kept-stock SLA escalation, ready_stock hold, pickupRetryCount++ & per-parent poison alerts", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.STYLES, {
    _id: "SKU_CAT", name: "小猫挂件", status: "active", riskClass: "core", standardMin: 60, patternId: "pat_cat", yarnBom: [], wasteRateBp: 1000,
    extraAccessoryCostFen: asFen(0), materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0),
    ownerType: "platform", qcOwner: "platform", royaltyFen: asFen(0), requiresEnrollment: false, createdAt: T0, updatedAt: T0,
  });
  await db.insert(COLLECTIONS.USERS, { _id: "usr_w1", roles: ["weaver"], funnelStage: "approved", pool: "live", acceptingOrders: true, dailyCapacityMin: 240, creditScore: 100, consecutiveTimeouts: 0, weaverNo: "ZJ26101", createdAt: T0, updatedAt: T0 });
  await db.insert(COLLECTIONS.USERS, { _id: "usr_w2", roles: ["weaver"], funnelStage: "approved", pool: "mp", acceptingOrders: true, dailyCapacityMin: 240, creditScore: 100, consecutiveTimeouts: 0, weaverNo: "ZJ26102", createdAt: T0, updatedAt: T0 });

  // F06: kept-stock QC review stays pending & escalates on SLA timeout
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_kept_f06", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
    orderIds: ["ord_f06"], externalOrderIds: ["DY_F06"], buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [{ skuCode: "SKU_CAT", skuName: "小猫挂件", qty: 1, saleType: "made_to_order", craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(500) }],
    totalMin: 60, status: "making", assignedWeaverId: "usr_w1", queueSeq: 1, isReadyStockReuse: false, attemptCount: 1, reviewMode: "required",
    dispatchableAt: T0, dueAt: T0 + 72 * HOUR_MS, earlyRefundPendingAt: T0, aftersaleState: "pending_review", version: 1, updatedAt: T0,
  });
  await weaverResolveEarlyRefundChoice(db, { packageId: "pkg_kept_f06", weaverId: "usr_w1", choice: "keep_as_stock", nowUtcMs: T0 + 1000 });
  const sub = await submitFinishedWork(db, { packageId: "pkg_kept_f06", weaverId: "usr_w1", photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["h1"], reviewSlaHours: 2, nowUtcMs: T0 + 2000 });
  const sla = await sweepPhotoReviewSla(db, T0 + 3 * HOUR_MS);
  assert.equal(sla.escalatedToAdmin, 1);
  assert.equal(sla.autoClosedCancelled, 0);
  assert.equal((await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, sub.reviewId!))?.status, "pending");

  // F09: rejected ready_stock-only package escalates to manual_hold
  await db.insert(COLLECTIONS.WEAVER_STOCK, {
    _id: weaverStockId("usr_w1", "SKU_CAT"), weaverId: "usr_w1", skuCode: "SKU_CAT", availableQty: 0, reservedQty: 1,
    reservations: [{ orderId: "ord_rs_f09", packageId: "pkg_rs_f09", qty: 1, paid: true, expiresAt: T0 + DAY_MS, createdAt: T0 }],
    oldestCreatedAt: T0, version: 1, updatedAt: T0,
  });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_rs_f09", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_rs_f09"], externalOrderIds: [], buyerUserId: "usr_b1",
    buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [{ skuCode: "SKU_CAT", skuName: "小猫挂件", qty: 1, saleType: "ready_stock", craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(500) }],
    totalMin: 60, status: "waiting_dispatch", isReadyStockReuse: true, reservedStockDocId: weaverStockId("usr_w1", "SKU_CAT"),
    attemptCount: 0, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
  });
  await dispatchPoolTick(db, { nowUtcMs: T0 + 1000 });
  await respondDispatchOffer(db, { packageId: "pkg_rs_f09", weaverId: "usr_w1", action: "reject", nowUtcMs: T0 + 2000 });
  const tick2 = await dispatchPoolTick(db, { nowUtcMs: T0 + 3000 });
  assert.equal(tick2.movedToManualHold, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_rs_f09"))?.status, "manual_hold");

  // F11: refund cancel increments pickupRetryCount so rejected refund rebooks cleanly
  const seenThird = new Set(["pkg_f11_r0"]);
  const logisticsPort: any = {
    async scheduleDoorstepPickup(p: any) {
      if (seenThird.has(p.thirdOrderId)) throw new Error(`DUPLICATE: ${p.thirdOrderId}`);
      seenThird.add(p.thirdOrderId);
      return { taskId: `t_${p.thirdOrderId}`, orderId: `o_${p.thirdOrderId}`, carrierCode: "zhongtong", trackingNo: "ZT888" };
    },
    async cancelPickup() {},
  };
  await db.insert(COLLECTIONS.ADDRESSES, { _id: "addr_f11_w", ownerUserId: "usr_w1", type: "weaver_send", contactName: "王", contactPhone: "13800138001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, updatedAt: T0 });
  await db.insert(COLLECTIONS.ADDRESSES, { _id: "addr_f11_b", ownerUserId: "usr_b1", type: "buyer_recv", contactName: "买", contactPhone: "13900139001", province: "上海市", city: "上海市", district: "徐汇区", detail: "2号", isDefault: true, updatedAt: T0 });
  await db.insert(COLLECTIONS.ORDERS, { _id: "ord_f11", channel: "mp_wechat", buyerUserId: "usr_b1", receiverAddrId: "addr_f11_b", skuCode: "SKU_CAT", qty: 1, totalPaidFen: asFen(8800), buyerShipFeeFen: asFen(0), paymentId: "pay_ord_f11", status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0 });
  await db.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_f11", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_f11"], externalOrderIds: [], buyerUserId: "usr_b1", buyerProvince: "上海市", buyerCity: "上海市",
    itemsSnapshot: [{ skuCode: "SKU_CAT", skuName: "小猫挂件", qty: 1, saleType: "made_to_order", standardMin: 60, craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
    totalMin: 60, status: "ready_to_ship", assignedWeaverId: "usr_w1", bagQrCode: "BAG_F11", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
  });
  await db.insert(COLLECTIONS.SHIPMENTS, { _id: shipmentId("pkg_f11"), packageId: "pkg_f11", fulfillMode: "kuaidi100_pickup", senderAddrId: "addr_f11_w", receiverAddrId: "addr_f11_b", status: "pickup_scheduled", kuaidi100TaskId: "t_pkg_f11_r0", trackingNo: "ZT100", carrierCode: "zhongtong", pickupRetryCount: 0, pickupScheduledAt: T0, version: 1, updatedAt: T0 });
  const refF11 = await requestMpBuyerRefund(db, { orderId: "ord_f11", buyerUserId: "usr_b1", reason: "误点", logisticsPort, nowUtcMs: T0 + 1000 });
  await resolvePendingRefundByAdmin(db, { refundId: refF11._id, adminUserId: "admin_1", approve: false, nowUtcMs: T0 + 2000 });
  await sweepUnscheduledMpPickups(db, logisticsPort, T0 + 120_000);
  const shipF11 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_f11"));
  assert.equal(shipF11?.status, "pickup_scheduled");
  assert.equal(shipF11?.pickupRetryCount, 1);

  // F12: per-parent poison-SKU alerts & tickets
  await commitDouyinImport(db, { orderRows: [{ externalOrderId: "DY_P_A", skuCode: "MISSING_A", qty: 1, paidFen: 5000, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****0001" }], refundRows: [], dispatchableAtMs: T0, nowUtcMs: T0 });
  await commitDouyinImport(db, { orderRows: [{ externalOrderId: "DY_P_A", skuCode: "MISSING_A", qty: 1, paidFen: 5000, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****0001" }, { externalOrderId: "DY_P_B", skuCode: "MISSING_B", qty: 1, paidFen: 5000, province: "浙江省", city: "杭州市", maskedName: "李*", maskedPhone: "138****0002" }], refundRows: [], dispatchableAtMs: T0, nowUtcMs: T0 + 60_000 });
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, "tkt_dy_poison_sku_DY_P_A"));
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, "tkt_dy_poison_sku_DY_P_B"));
});

test("Wave 10-11 [F08, F10, F13, F14, F17, F18, F19, F21, F23]: Lock-1 evict, paid-order heal DLQ, partial return split, 08:00 CST stale clamp, /poll webhook, prepay refresh, alert upgrade & circuit-open stock rollback", async () => {
  // F10: D1 cold eviction skips weaver holding manual_hold package
  const db10 = new InMemoryDb();
  for (let i = 1; i <= 499; i++) {
    await db10.insert(COLLECTIONS.USERS, { _id: `usr_l_${i}`, roles: ["weaver"], funnelStage: "approved", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: true, dailyCapacityMin: 240, creditScore: 100, consecutiveTimeouts: 0, weaverNo: `ZJ26${100 + i}`, createdAt: T0, updatedAt: T0 });
  }
  await db10.insert(COLLECTIONS.USERS, { _id: "usr_vic", roles: ["weaver"], funnelStage: "approved", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: false, dailyCapacityMin: 240, creditScore: 100, consecutiveTimeouts: 0, weaverNo: "ZJ26101", defaultSendAddrId: "addr_vic", createdAt: T0, updatedAt: T0 - DAY_MS });
  await db10.insert(COLLECTIONS.ORDER_PACKAGES, { _id: "pkg_mh", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", orderIds: ["ord_mh"], externalOrderIds: ["DY_MH"], buyerProvince: "上海市", buyerCity: "上海市", itemsSnapshot: [], totalMin: 60, status: "manual_hold", assignedWeaverId: "usr_vic", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + DAY_MS, version: 1, updatedAt: T0 });
  await db10.insert(COLLECTIONS.USERS, { _id: "usr_new", roles: ["weaver"], funnelStage: "pending_contract", acceptingOrders: false, dailyCapacityMin: 240, creditScore: 100, consecutiveTimeouts: 0, defaultSendAddrId: "addr_new", createdAt: T0, updatedAt: T0 });
  await db10.insert(COLLECTIONS.ADDRESSES, { _id: "addr_new", ownerUserId: "usr_new", type: "weaver_send", contactName: "李", contactPhone: "13900139002", province: "浙江省", city: "杭州市", district: "滨江区", detail: "2号", isDefault: true, updatedAt: T0 });
  await db10.insert(COLLECTIONS.RECRUIT_FUNNEL, { _id: recruitFunnelId("usr_new"), userId: "usr_new", stage: "pending_contract", sampleShippingMode: "auto_pickup", version: 1, createdAt: T0, updatedAt: T0 });
  const approved = await signContractAndApproveWeaver(db10, { userId: "usr_new", nowUtcMs: T0 + 1000 });
  assert.equal(approved.pool, "mp");
  assert.equal((await db10.get<UserDoc>(COLLECTIONS.USERS, "usr_vic"))?.doudianAddrSyncState, "synced");

  // F14: partial return on merged Douyin package splits refund & settles surviving sibling at D+7
  const db14 = new InMemoryDb();
  await db14.insert(COLLECTIONS.USERS, { _id: "usr_w14", roles: ["weaver"], funnelStage: "approved", pool: "live", acceptingOrders: true, dailyCapacityMin: 240, creditScore: 100, consecutiveTimeouts: 0, weaverNo: "ZJ26101", createdAt: T0, updatedAt: T0 });
  await db14.insert(COLLECTIONS.ORDERS, { _id: "ord_14a", channel: "douyin_online", doudianShopId: "D1", externalOrderId: "DY_14A", skuCode: "SKU_A", qty: 1, totalPaidFen: asFen(10000), buyerShipFeeFen: asFen(0), status: "fulfilled", paidAt: T0, createdAt: T0, updatedAt: T0 });
  await db14.insert(COLLECTIONS.ORDERS, { _id: "ord_14b", channel: "douyin_online", doudianShopId: "D1", externalOrderId: "DY_14B", skuCode: "SKU_B", qty: 1, totalPaidFen: asFen(10000), buyerShipFeeFen: asFen(0), status: "fulfilled", paidAt: T0, createdAt: T0, updatedAt: T0 });
  await db14.insert(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_14m", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", orderIds: ["ord_14a", "ord_14b"], externalOrderIds: ["DY_14A", "DY_14B"],
    buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [
      { skuCode: "SKU_A", skuName: "小猫", qty: 1, saleType: "made_to_order", standardMin: 60, craftFeeFen: asFen(3000), weaverShipShareFen: asFen(0), materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(500) },
      { skuCode: "SKU_B", skuName: "小狗", qty: 1, saleType: "made_to_order", standardMin: 60, craftFeeFen: asFen(3000), weaverShipShareFen: asFen(0), materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(500) },
    ],
    totalMin: 120, status: "signed", assignedWeaverId: "usr_w14", signedAt: T0, settleEligibleAt: T0 + 7 * DAY_MS,
    aftersaleState: "signed_return_pending", aftersaleOrderIds: ["DY_14A"], confirmedRefundOrderIds: ["DY_14A"], orderAftersaleMap: { DY_14A: "confirmed" },
    isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
  });
  const ret14 = await recordDouyinReturnAtStation(db14, { packageId: "pkg_14m", adminUserId: "admin_1", advanceRatioBp: 5000, nowUtcMs: T0 + DAY_MS });
  assert.equal(ret14.refund.amountFen, 10000);
  assert.equal(ret14.advanceFen, 1500);
  assert.equal(ret14.remainingBalanceFen, 1500);
  const settle14 = await sweepSettleEligiblePackages(db14, T0 + 8 * DAY_MS);
  assert.equal(settle14.settledReadyCount, 1);
  assert.equal((await db14.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_w14")))?.payableBalanceFen, 4500);

  // F18: Kuaidi100 /poll subscribe rejects result:false & normalizer handles /poll push
  const kdPort = createKuaidi100LogisticsPort(
    { key: "k", secret: "s", callbackUrl: "https://example.com/wh", webhookSalt: "salt" },
    { fetchImpl: async () => new Response(JSON.stringify({ result: false, message: "key无效" }), { status: 200, headers: { "Content-Type": "application/json" } }) },
  );
  assert.equal((await kdPort.subscribeTracking!({ packageId: "p", trackingNo: "SF1", carrierCode: "shunfeng" })).subscribed, false);
  const normPoll = normalizeKuaidi100WebhookPayload({ status: "shutdown", lastResult: { nu: "SF123", com: "shunfeng", ischeck: "1", state: "3" } });
  assert.equal(normPoll.state, "signed");
  assert.equal(normPoll.trackingNo, "SF123");

  // F13 + F17 + F21: paid heal failure writes DLQ/ticket; 08:00 CST emits 0 stale alarm; warn->critical reopens processing ticket
  const dbSys = new InMemoryDb();
  const ports = createMockExternalPorts();
  await dbSys.put(COLLECTIONS.CONFIG, { _id: "alertWebhook", value: { enabled: true, url: "http://127.0.0.1:1/hook" }, updatedAt: 1 });
  await ensureIdempotentAlertTicket(dbSys, { _id: "tkt_f21", userId: "admin", role: "weaver", type: "order_issue", relatedId: "pkg_1", content: "warn", nowUtcMs: T0, alertSeverity: "warn" });
  await dbSys.atomicUpdate<TicketDoc>(COLLECTIONS.TICKETS, "tkt_f21", () => true, (t) => ({ ...t, status: "processing", updatedAt: T0 }));
  await ensureIdempotentAlertTicket(dbSys, { _id: "tkt_f21", userId: "admin", role: "weaver", type: "order_issue", relatedId: "pkg_1", content: "crit", nowUtcMs: T0 + HOUR_MS, alertSeverity: "critical" });
  assert.equal((await dbSys.get<TicketDoc>(COLLECTIONS.TICKETS, "tkt_f21"))?.status, "open");

  const webhooks: any[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_u: any, init: any) => { webhooks.push(JSON.parse(String(init?.body ?? "{}"))); return new Response(JSON.stringify({ code: 0 }), { status: 200 }); }) as any;
  try {
    const T_2155_CST = Date.UTC(2026, 11, 16, 13, 55, 0);
    await dispatchCloudAction({ db: dbSys, ports, invocationSource: "timer", envStage: "prod", adminJwtSecret: "s_1234567890", nowUtcMs: T_2155_CST }, "cron.dispatchTick", {});
    const T_0800_CST = Date.UTC(2026, 11, 17, 0, 0, 0);
    await dispatchCloudAction({ db: dbSys, ports, invocationSource: "timer", envStage: "prod", adminJwtSecret: "s_1234567890", nowUtcMs: T_0800_CST }, "cron.fiveMinuteWatchdog", {});
    assert.equal(webhooks.some((w) => w.event === "dispatch_tick_stale"), false);

    // F13 Part A
    const dbHeal = new InMemoryDb();
    const pHeal = createMockExternalPorts();
    pHeal.payment.queryOrder = async () => ({ tradeState: "SUCCESS", wxTransactionId: "tx_heal", paidFen: asFen(3900) });
    await dbHeal.insert(COLLECTIONS.ORDERS, { _id: "ord_heal_fail", channel: "mp_wechat", buyerUserId: "usr_b1", skuCode: "MISSING", qty: 1, totalPaidFen: asFen(3900), buyerShipFeeFen: asFen(0), paymentId: paymentId("ord_heal_fail"), status: "unpaid", createdAt: T_0800_CST - 30 * MINUTE_MS, updatedAt: T_0800_CST - 30 * MINUTE_MS });
    await dbHeal.insert(COLLECTIONS.PAYMENTS, { _id: paymentId("ord_heal_fail"), orderId: "ord_heal_fail", buyerUserId: "usr_b1", mchId: "MCH_1", outTradeNo: "WXTZ_ord_heal_fail", amountFen: asFen(3900), status: "init" });
    await dispatchCloudAction({ db: dbHeal, ports: pHeal, invocationSource: "timer", envStage: "prod", adminJwtSecret: "s_1234567890", nowUtcMs: T_0800_CST }, "cron.fiveMinuteWatchdog", {});
    assert.equal((await listOpenDeadLetters(dbHeal, 20)).length, 1);
    assert.ok(await dbHeal.get<TicketDoc>(COLLECTIONS.TICKETS, "tkt_paid_order_heal_fail_ord_heal_fail"));
  } finally {
    globalThis.fetch = origFetch;
  }

  // F19 & F23: prepay refresh sends future timeExpireIso; circuit-open rolls back ready-stock
  const dbBuy = new InMemoryDb();
  const pBuy = createMockExternalPorts();
  const expires: string[] = [];
  const origPrepay = pBuy.payment.createJsapiPrepay.bind(pBuy.payment);
  pBuy.payment.createJsapiPrepay = async (p: any) => { expires.push(p.timeExpireIso); return origPrepay(p); };
  await dbBuy.insert(COLLECTIONS.STYLES, { _id: "SKU_B", name: "测试", patternId: "pat", standardMin: 30, craftFeeFen: asFen(1500), materialCostFen: asFen(300), yarnPoolAccrualFen: asFen(300), yarnBom: [], status: "active", version: 1, updatedAt: T0 } as any);
  await dbBuy.insert(COLLECTIONS.PRODUCTS, { _id: "prod_b", skuCode: "SKU_B", title: "测试", priceFen: asFen(3900), buyerShipFeeFen: asFen(0), saleType: "made_to_order", isOnSale: true, sortOrder: 1, version: 1, updatedAt: T0 } as any);
  await dbBuy.insert(COLLECTIONS.PRODUCTS, { _id: "prod_rs", skuCode: "SKU_B", title: "现货", priceFen: asFen(3900), buyerShipFeeFen: asFen(0), saleType: "ready_stock", isOnSale: true, sortOrder: 2, version: 1, updatedAt: T0 } as any);
  const wBuy = (await loginOrMergeUser(dbBuy, { app: "mp-weaver", openid: "oid_wb", phone: "13900001111", nowUtcMs: T0 })).user;
  await dbBuy.atomicUpdate<UserDoc>(COLLECTIONS.USERS, wBuy._id, () => true, (u) => ({ ...u, funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 240, creditScore: 100 }));
  await dbBuy.insert(COLLECTIONS.WEAVER_STOCK, { _id: weaverStockId(wBuy._id, "SKU_B"), weaverId: wBuy._id, skuCode: "SKU_B", availableQty: 1, reservedQty: 0, reservations: [], oldestCreatedAt: T0, version: 1, updatedAt: T0 });
  const bBuy = (await loginOrMergeUser(dbBuy, { app: "mp-buyer", openid: "oid_bb", phone: "13900002222", nowUtcMs: T0 })).user;
  await dbBuy.insert(COLLECTIONS.ADDRESSES, { _id: "addr_bb", ownerUserId: bBuy._id, type: "buyer_recv", contactName: "买", contactPhone: "13900002222", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, updatedAt: T0 });
  await dispatchCloudAction({ db: dbBuy, ports: pBuy, app: "mp-buyer", openid: "oid_bb", adminJwtSecret: "s", nowUtcMs: T0 }, "buyer.createOrder", { productId: "prod_b", receiverAddrId: "addr_bb", qty: 1, idempotencyKey: "k_f19" });
  await dispatchCloudAction({ db: dbBuy, ports: pBuy, app: "mp-buyer", openid: "oid_bb", adminJwtSecret: "s", nowUtcMs: T0 + 16 * MINUTE_MS }, "buyer.createOrder", { productId: "prod_b", receiverAddrId: "addr_bb", qty: 1, idempotencyKey: "k_f19" });
  assert.ok(Date.parse(expires[1]!) > T0 + 16 * MINUTE_MS, "refreshed prepay timeExpireIso must be in the future");

  pBuy.payment.createJsapiPrepay = async () => { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "open", { state: "open" }); };
  const rsFail = await dispatchCloudAction({ db: dbBuy, ports: pBuy, app: "mp-buyer", openid: "oid_bb", adminJwtSecret: "s", nowUtcMs: T0 + 17 * MINUTE_MS }, "buyer.createOrder", { productId: "prod_rs", receiverAddrId: "addr_bb", qty: 1 });
  assert.equal(rsFail.ok, false);
  const stockAfter = await dbBuy.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wBuy._id, "SKU_B"));
  assert.equal(stockAfter?.availableQty, 1);
  assert.equal(stockAfter?.reservedQty, 0);

  // F08: resolveInTransitReturn without paymentPort keeps MP refund in refunding (never succeeded without WxPay)
  const db08 = new InMemoryDb();
  await db08.insert(COLLECTIONS.ORDER_PACKAGES, { _id: "pkg_08", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_08"], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [{ skuCode: "SKU_B", skuName: "测试", qty: 1, craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(300) }], totalMin: 30, status: "shipped", assignedWeaverId: wBuy._id, shippedAt: T0, aftersaleState: "in_transit_intercept", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + DAY_MS, version: 1, updatedAt: T0 });
  await db08.insert(COLLECTIONS.ORDERS, { _id: "ord_08", channel: "mp_wechat", buyerUserId: bBuy._id, skuCode: "SKU_B", qty: 1, totalPaidFen: asFen(3900), buyerShipFeeFen: asFen(0), status: "paid", createdAt: T0, updatedAt: T0 });
  const r08 = await resolveInTransitReturn(db08, { packageId: "pkg_08", outcome: "return_to_weaver_stock", adminUserId: "adm", nowUtcMs: T0 + 1000 });
  assert.equal(r08.refund?.status, "refunding");
});

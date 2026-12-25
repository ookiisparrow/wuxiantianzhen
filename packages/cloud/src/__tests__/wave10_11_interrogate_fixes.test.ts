import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS, asAddressId, asFen, asOrderId, asPackageId, asPaymentId, asPhotoReviewId, asRefundId, asSkuCode, asTicketId, asUserId,
  type OrderPackageDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc, asPatternId, asTrackingNo,
} from "@wxtz/shared";
import {
  InMemoryDb, commitDouyinImport, createKuaidi100LogisticsPort, createMockExternalPorts,
  dispatchCloudAction, dispatchPoolTick, listOpenDeadLetters, loginOrMergeUser,
  normalizeKuaidi100WebhookPayload, paymentId, recordDouyinReturnAtStation,
  recruitFunnelId, requestMpBuyerRefund, requestWeaverExit, resolveInTransitReturn, resolvePendingRefundByAdmin,
  respondDispatchOffer, scheduleMpPickupForShipment, shipmentId, signContractAndApproveWeaver, submitFinishedWork,
  sweepPhotoReviewSla, sweepSettleEligiblePackages, sweepUnscheduledMpPickups,
  weaverAccountId, weaverReportCourierNoShow, weaverResolveEarlyRefundChoice, weaverStockId,
} from "../index.ts";
import { ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { mkOrder, mkShipment, patchDoc, putMany, seedDoc } from "./_helpers.ts";

const T0 = Date.UTC(2026, 6, 1, 2, 0, 0);

test("Wave 10 [F06, F09, F11, F12]: kept-stock SLA escalation, ready_stock hold, pickupRetryCount++ & per-parent poison alerts", async () => {
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.STYLES, {
    _id: asSkuCode("SKU_CAT"), name: "小猫挂件", status: "active", riskClass: "core", standardMin: 60, patternId: asPatternId("pat_cat"), yarnBom: [], wasteRateBp: 1000,
    extraAccessoryCostFen: asFen(0), materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0),
    ownerType: "platform", qcOwner: "reviewer_or_admin", royaltyFen: asFen(0), creatorQcFeeFen: asFen(0), trafficCommissionBp: 0, requiresEnrollment: false,
  });
  await db.insert(COLLECTIONS.USERS, { _id: asUserId("usr_w1"), phone: "13800000001", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "live", acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, weaverNo: "ZJ26101", createdAt: T0, updatedAt: T0 });
  await db.insert(COLLECTIONS.USERS, { _id: asUserId("usr_w2"), phone: "13800000002", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "mp", acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, weaverNo: "ZJ26102", createdAt: T0, updatedAt: T0 });

  // F06: kept-stock QC review stays pending & escalates on SLA timeout
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_kept_f06", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
    orderIds: ["ord_f06"], externalOrderIds: ["DY_F06"], buyerProvince: "浙江省", buyerCity: "杭州市",
    itemsSnapshot: [{ skuCode: asSkuCode("SKU_CAT"), skuName: "小猫挂件", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
    totalMin: 60, status: "making", assignedWeaverId: "usr_w1", queueSeq: 1, isReadyStockReuse: false, attemptCount: 1, reviewMode: "required",
    dispatchableAt: T0, dueAt: T0 + 72 * HOUR_MS, earlyRefundPendingAt: T0, aftersaleState: "pending_review", version: 1, updatedAt: T0,
  });
  await weaverResolveEarlyRefundChoice(db, { packageId: "pkg_kept_f06", weaverId: "usr_w1", choice: "keep_as_stock", nowUtcMs: T0 + 1000 });
  const sub = await submitFinishedWork(db, { packageId: "pkg_kept_f06", weaverId: "usr_w1", photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["h1"], reviewSlaHours: 2, nowUtcMs: T0 + 2000 });
  const sla = await sweepPhotoReviewSla(db, T0 + 3 * HOUR_MS);
  assert.equal(sla.escalatedToAdmin, 1);
  assert.equal(sla.autoClosedCancelled, 0);
  assert.equal((await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(sub.reviewId!)))?.status, "pending");

  // F09: rejected ready_stock-only package escalates to manual_hold
  await putMany(db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_rs_f09", {
      channel: "mp_wechat", buyerUserId: "usr_b1", skuCode: "SKU_CAT", qty: 1,
      totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0),
      reservedStockDocId: weaverStockId("usr_w1", "SKU_CAT"),
      status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0,
    })],
    [COLLECTIONS.WEAVER_STOCK, {
      _id: weaverStockId("usr_w1", "SKU_CAT"), weaverId: asUserId("usr_w1"), skuCode: "SKU_CAT", availableQty: 0, reservedQty: 1,
      reservations: [{ orderId: "ord_rs_f09", packageId: "pkg_rs_f09", qty: 1, paid: true, expireAt: T0 + DAY_MS }],
      items: [{ sourceType: "premade_quota", createdAt: T0 }],
      oldestCreatedAt: T0, version: 1, updatedAt: T0,
    }],
    [COLLECTIONS.ORDER_PACKAGES, {
      _id: "pkg_rs_f09", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_rs_f09"], externalOrderIds: [], buyerUserId: "usr_b1",
      buyerProvince: "浙江省", buyerCity: "杭州市",
      itemsSnapshot: [{ skuCode: "SKU_CAT", skuName: "小猫挂件", qty: 1, saleType: "ready_stock", standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
      totalMin: 60, status: "waiting_dispatch", isReadyStockReuse: true, reservedStockDocId: weaverStockId("usr_w1", "SKU_CAT"),
      attemptCount: 0, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
    }],
  ]);
  await dispatchPoolTick(db, { nowUtcMs: T0 + 1000 });
  await respondDispatchOffer(db, { packageId: "pkg_rs_f09", weaverId: "usr_w1", action: "reject", nowUtcMs: T0 + 2000 });
  const tick2 = await dispatchPoolTick(db, { nowUtcMs: T0 + 3000 });
  assert.equal(tick2.movedToManualHold, 1);
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_rs_f09")))?.status, "manual_hold");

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
  await db.insert(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_f11_w"), ownerUserId: asUserId("usr_w1"), type: "weaver_send", contactName: "王", contactPhone: "13800138001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, createdAt: T0, updatedAt: T0 });
  await db.insert(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_f11_b"), ownerUserId: asUserId("usr_b1"), type: "buyer_recv", contactName: "买", contactPhone: "13900139001", province: "上海市", city: "上海市", district: "徐汇区", detail: "2号", isDefault: true, createdAt: T0, updatedAt: T0 });
  await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_f11"), channel: "mp_wechat", buyerUserId: asUserId("usr_b1"), receiverAddrId: asAddressId("addr_f11_b"), skuCode: asSkuCode("SKU_CAT"), qty: 1, totalPaidFen: asFen(8800), buyerShipFeeFen: asFen(0), paymentId: asPaymentId("pay_ord_f11"), status: "paid", paidAt: T0, createdAt: T0, updatedAt: T0 });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_f11", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_f11"], externalOrderIds: [], buyerUserId: "usr_b1", buyerProvince: "上海市", buyerCity: "上海市",
    itemsSnapshot: [{ skuCode: asSkuCode("SKU_CAT"), skuName: "小猫挂件", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
    totalMin: 60, status: "ready_to_ship", assignedWeaverId: "usr_w1", bagQrCode: "BAG_F11", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
  });
  await db.insert(COLLECTIONS.SHIPMENTS, { _id: shipmentId("pkg_f11"), packageId: asPackageId("pkg_f11"), fulfillMode: "kuaidi100_pickup", senderAddrId: asAddressId("addr_f11_w"), receiverAddrId: asAddressId("addr_f11_b"), status: "pickup_scheduled", kuaidi100TaskId: "t_pkg_f11_r0", trackingNo: asTrackingNo("ZT100"), carrierCode: "zhongtong", pickupRetryCount: 0, pickupScheduledAt: T0, version: 1, updatedAt: T0 });
  const refF11 = await requestMpBuyerRefund(db, { orderId: "ord_f11", buyerUserId: "usr_b1", reason: "误点", logisticsPort, nowUtcMs: T0 + 1000 });
  await resolvePendingRefundByAdmin(db, { refundId: refF11._id, adminUserId: "admin_1", approve: false, nowUtcMs: T0 + 2000 });
  await sweepUnscheduledMpPickups(db, logisticsPort, T0 + 120_000);
  const shipF11 = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_f11"));
  assert.equal(shipF11?.status, "pickup_scheduled");
  assert.equal(shipF11?.pickupRetryCount, 1);

  // F12: per-parent poison-SKU alerts & tickets
  await commitDouyinImport(db, { orderRows: [{ externalOrderId: "DY_P_A", skuCode: "MISSING_A", qty: 1, paidFen: 5000, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****0001" }], refundRows: [], dispatchableAtMs: T0, nowUtcMs: T0 });
  await commitDouyinImport(db, { orderRows: [{ externalOrderId: "DY_P_A", skuCode: "MISSING_A", qty: 1, paidFen: 5000, province: "浙江省", city: "杭州市", maskedName: "张*", maskedPhone: "138****0001" }, { externalOrderId: "DY_P_B", skuCode: "MISSING_B", qty: 1, paidFen: 5000, province: "浙江省", city: "杭州市", maskedName: "李*", maskedPhone: "138****0002" }], refundRows: [], dispatchableAtMs: T0, nowUtcMs: T0 + 60_000 });
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_poison_sku_DY_P_A")));
  assert.ok(await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_dy_poison_sku_DY_P_B")));
});

test("Wave 10-11 [F08, F10, F13, F14, F17, F18, F19, F21, F23]: Lock-1 evict, paid-order heal DLQ, partial return split, 08:00 CST stale clamp, /poll webhook, prepay refresh, alert upgrade & circuit-open stock rollback", async () => {
  // F10: D1 cold eviction skips weaver holding manual_hold package
  const db10 = new InMemoryDb();
  for (let i = 1; i <= 499; i++) {
    await db10.insert(COLLECTIONS.USERS, { _id: asUserId(`usr_l_${i}`), phone: `137${String(i).padStart(8, "0")}`, roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, weaverNo: `ZJ26${100 + i}`, createdAt: T0, updatedAt: T0 });
  }
  await db10.insert(COLLECTIONS.USERS, { _id: asUserId("usr_vic"), phone: "13799990001", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: false, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, weaverNo: "ZJ26101", defaultSendAddrId: asAddressId("addr_vic"), createdAt: T0, updatedAt: T0 - DAY_MS });
  await seedDoc(db10, COLLECTIONS.ORDER_PACKAGES, { _id: "pkg_mh", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", orderIds: ["ord_mh"], externalOrderIds: ["DY_MH"], buyerProvince: "上海市", buyerCity: "上海市", itemsSnapshot: [], totalMin: 60, status: "manual_hold", assignedWeaverId: "usr_vic", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + DAY_MS, version: 1, updatedAt: T0 });
  await db10.insert(COLLECTIONS.USERS, { _id: asUserId("usr_new"), phone: "13799990002", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "pending_contract", acceptingOrders: false, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, defaultSendAddrId: asAddressId("addr_new"), createdAt: T0, updatedAt: T0 });
  await db10.insert(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_new"), ownerUserId: asUserId("usr_new"), type: "weaver_send", contactName: "李", contactPhone: "13900139002", province: "浙江省", city: "杭州市", district: "滨江区", detail: "2号", isDefault: true, createdAt: T0, updatedAt: T0 });
  await db10.insert(COLLECTIONS.RECRUIT_FUNNEL, { _id: recruitFunnelId("usr_new"), userId: asUserId("usr_new"), stage: "pending_contract", regionCheckPassed: true, quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1, sampleShippingMode: "auto_pickup", version: 1, updatedAt: T0 });
  const approved = await signContractAndApproveWeaver(db10, { userId: "usr_new", nowUtcMs: T0 + 1000 });
  assert.equal(approved.pool, "mp");
  assert.equal((await db10.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_vic")))?.doudianAddrSyncState, "synced");

  // F14: partial return on merged Douyin package splits refund & settles surviving sibling at D+7
  const db14 = new InMemoryDb();
  await db14.insert(COLLECTIONS.USERS, { _id: asUserId("usr_w14"), phone: "13799990014", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "live", acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0, weaverNo: "ZJ26101", createdAt: T0, updatedAt: T0 });
  await db14.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_14a"), channel: "douyin_online", doudianShopId: "D1", externalOrderId: "DY_14A", skuCode: asSkuCode("SKU_A"), qty: 1, totalPaidFen: asFen(10000), buyerShipFeeFen: asFen(0), status: "fulfilled", paidAt: T0, createdAt: T0, updatedAt: T0 });
  await db14.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_14b"), channel: "douyin_online", doudianShopId: "D1", externalOrderId: "DY_14B", skuCode: asSkuCode("SKU_B"), qty: 1, totalPaidFen: asFen(10000), buyerShipFeeFen: asFen(0), status: "fulfilled", paidAt: T0, createdAt: T0, updatedAt: T0 });
  await putMany(db14, [
    [COLLECTIONS.ORDER_PACKAGES, {
      _id: "pkg_14m", channel: "douyin_online", doudianShopId: "D1", poolTarget: "live", orderIds: ["ord_14a", "ord_14b"], externalOrderIds: ["DY_14A", "DY_14B"],
      buyerProvince: "浙江省", buyerCity: "杭州市",
      itemsSnapshot: [
        { skuCode: "SKU_A", skuName: "小猫", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], craftFeeFen: asFen(3000), weaverShipShareFen: asFen(0), materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(500) },
        { skuCode: "SKU_B", skuName: "小狗", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], craftFeeFen: asFen(3000), weaverShipShareFen: asFen(0), materialCostFen: asFen(500), yarnPoolAccrualFen: asFen(500) },
      ],
      totalMin: 120, status: "signed", assignedWeaverId: "usr_w14", shippedAt: T0 - DAY_MS, signedAt: T0, settleEligibleAt: T0 + 7 * DAY_MS,
      aftersaleState: "signed_return_pending", aftersaleOrderIds: ["DY_14A"], confirmedRefundOrderIds: ["DY_14A"], orderAftersaleMap: { DY_14A: "confirmed" },
      isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
    }],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_14m", { fulfillMode: "douyin_online", status: "signed", pickedUpAt: T0 - DAY_MS, updatedAt: T0 })],
  ]);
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
  await patchDoc(dbSys, COLLECTIONS.TICKETS, "tkt_f21", (t) => ({ ...t, status: "processing", updatedAt: T0 }));
  await ensureIdempotentAlertTicket(dbSys, { _id: "tkt_f21", userId: "admin", role: "weaver", type: "order_issue", relatedId: "pkg_1", content: "crit", nowUtcMs: T0 + HOUR_MS, alertSeverity: "critical" });
  assert.equal((await dbSys.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_f21")))?.status, "open");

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
    await dbHeal.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_heal_fail"), channel: "mp_wechat", buyerUserId: asUserId("usr_b1"), skuCode: asSkuCode("MISSING"), qty: 1, totalPaidFen: asFen(3900), buyerShipFeeFen: asFen(0), paymentId: paymentId("ord_heal_fail"), status: "unpaid", createdAt: T_0800_CST - 30 * MINUTE_MS, updatedAt: T_0800_CST - 30 * MINUTE_MS });
    await dbHeal.insert(COLLECTIONS.PAYMENTS, { _id: paymentId("ord_heal_fail"), orderId: asOrderId("ord_heal_fail"), buyerUserId: asUserId("usr_b1"), mchId: "MCH_1", outTradeNo: "WXTZ_ord_heal_fail", amountFen: asFen(3900), status: "init" });
    await dispatchCloudAction({ db: dbHeal, ports: pHeal, invocationSource: "timer", envStage: "prod", adminJwtSecret: "s_1234567890", nowUtcMs: T_0800_CST }, "cron.fiveMinuteWatchdog", {});
    assert.equal((await listOpenDeadLetters(dbHeal, 20)).length, 1);
    assert.ok(await dbHeal.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_paid_order_heal_fail_ord_heal_fail")));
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
  await dbBuy.insert(COLLECTIONS.WEAVER_STOCK, { _id: weaverStockId(wBuy._id, "SKU_B"), weaverId: wBuy._id, skuCode: asSkuCode("SKU_B"), availableQty: 1, reservedQty: 0, reservations: [], items: [{ sourceType: "premade_quota", createdAt: T0 }], oldestCreatedAt: T0, version: 1, updatedAt: T0 });
  const bBuy = (await loginOrMergeUser(dbBuy, { app: "mp-buyer", openid: "oid_bb", phone: "13900002222", nowUtcMs: T0 })).user;
  await dbBuy.insert(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_bb"), ownerUserId: bBuy._id, type: "buyer_recv", contactName: "买", contactPhone: "13900002222", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, createdAt: T0, updatedAt: T0 });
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
  await putMany(db08, [
    [COLLECTIONS.ORDERS, { _id: asOrderId("ord_08"), channel: "mp_wechat", buyerUserId: bBuy._id, skuCode: "SKU_B", qty: 1, totalPaidFen: asFen(3900), buyerShipFeeFen: asFen(0), status: "paid", createdAt: T0, updatedAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, { _id: "pkg_08", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_08"], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [{ skuCode: "SKU_B", skuName: "测试", qty: 1, saleType: "made_to_order", standardMin: 30, yarnBomSnapshot: [], materialCostFen: asFen(300), craftFeeFen: asFen(1500), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(300) }], totalMin: 30, status: "shipped", assignedWeaverId: wBuy._id, shippedAt: T0, aftersaleState: "in_transit_intercept", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + DAY_MS, version: 1, updatedAt: T0 }],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_08", { fulfillMode: "kuaidi100_pickup", status: "in_transit", pickedUpAt: T0, updatedAt: T0 })],
  ]);
  const r08 = await resolveInTransitReturn(db08, { packageId: "pkg_08", outcome: "return_to_weaver_stock", adminUserId: "adm", nowUtcMs: T0 + 1000 });
  assert.equal(r08.refund?.status, "refunding");
});

test("Wave 10-11 Group 1 regression: local circuit_open is separated from external failed across pickup, noshow, and deposit exit refund", async (t) => {
  const breakerOpenErr = new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "外部通道熔断保护中", { state: "open", remainingCooldownMs: 30_000 });
  const halfOpenProbeErr = new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "外部通道半开探测中", { state: "half_open", probeInFlight: true });

  await t.test("scheduleMpPickupForShipment preserves status and counters on breaker open, but escalates on external rejection after prior ambiguous retry", async () => {
    const dbA = new InMemoryDb();
    await dbA.insert(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_w"), ownerUserId: asUserId("usr_w1"), type: "weaver_send", contactName: "王", contactPhone: "13800138001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "1号", isDefault: true, createdAt: T0, updatedAt: T0 });
    await dbA.insert(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_b"), ownerUserId: asUserId("usr_b1"), type: "buyer_recv", contactName: "李", contactPhone: "13900139001", province: "上海市", city: "上海市", district: "徐汇区", detail: "2号", isDefault: true, createdAt: T0, updatedAt: T0 });
    await seedDoc(dbA, COLLECTIONS.ORDER_PACKAGES, {
      _id: "pkg_cb_pickup", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_cb_1"], externalOrderIds: [],
      buyerUserId: "usr_b1", buyerProvince: "上海市", buyerCity: "上海市",
      itemsSnapshot: [{ skuCode: asSkuCode("SKU_1"), skuName: "小猫", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
      totalMin: 60, status: "ready_to_ship", assignedWeaverId: "usr_w1", bagQrCode: "BAG_1",
      isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
    });
    await dbA.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_cb_pickup"), packageId: asPackageId("pkg_cb_pickup"), fulfillMode: "kuaidi100_pickup",
      senderAddrId: asAddressId("addr_w"), receiverAddrId: asAddressId("addr_b"), status: "ready_to_ship",
      pickupRetryCount: 0, pickupAmbiguousRetryCount: 1, version: 1, updatedAt: T0,
    });
    const res1A = await scheduleMpPickupForShipment(dbA, "pkg_cb_pickup", {
      async scheduleDoorstepPickup() { throw breakerOpenErr; },
      async cancelPickup() {},
    }, T0 + 10_000);
    assert.deepEqual(res1A, { scheduled: false, retries: 0, movedToManualHold: false });
    assert.equal((await dbA.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cb_pickup")))?.status, "ready_to_ship");
    const ship1A = await dbA.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_cb_pickup"));
    assert.equal(ship1A?.status, "ready_to_ship");
    assert.equal(ship1A?.pickupRetryCount, 0);
    assert.equal(ship1A?.pickupAmbiguousRetryCount, 1);
    assert.equal(ship1A?.pickupSchedulingLockAt, undefined);
    assert.equal(await dbA.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_mp_pickup_hold_pkg_cb_pickup")), null);

    await seedDoc(dbA, COLLECTIONS.ORDER_PACKAGES, {
      _id: "pkg_cb_pickup2", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_cb_1b"], externalOrderIds: [],
      buyerUserId: "usr_b1", buyerProvince: "上海市", buyerCity: "上海市",
      itemsSnapshot: [{ skuCode: asSkuCode("SKU_1"), skuName: "小猫", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
      totalMin: 60, status: "ready_to_ship", assignedWeaverId: "usr_w1", bagQrCode: "BAG_1B",
      isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
    });
    await dbA.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_cb_pickup2"), packageId: asPackageId("pkg_cb_pickup2"), fulfillMode: "kuaidi100_pickup",
      senderAddrId: asAddressId("addr_w"), receiverAddrId: asAddressId("addr_b"), status: "ready_to_ship",
      pickupRetryCount: 2, pickupAmbiguousRetryCount: 0, version: 1, updatedAt: T0,
    });
    const res1ABis = await scheduleMpPickupForShipment(dbA, "pkg_cb_pickup2", {
      async scheduleDoorstepPickup() { throw halfOpenProbeErr; },
      async cancelPickup() {},
    }, T0 + 15_000);
    assert.deepEqual(res1ABis, { scheduled: false, retries: 2, movedToManualHold: false });
    const ship1ABis = await dbA.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_cb_pickup2"));
    assert.equal(ship1ABis?.status, "ready_to_ship");
    assert.equal(ship1ABis?.pickupRetryCount, 2);
    assert.equal(ship1ABis?.pickupAmbiguousRetryCount, 0);

    const res1AFail = await scheduleMpPickupForShipment(dbA, "pkg_cb_pickup", {
      async scheduleDoorstepPickup() { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "duplicate thirdOrderId", { provider: "kuaidi100", returnCode: "400" }); },
      async cancelPickup() {},
    }, T0 + 20_000);
    assert.equal(res1AFail.movedToManualHold, true);
    assert.equal((await dbA.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cb_pickup")))?.status, "manual_hold");
  });

  await t.test("weaverReportCourierNoShow queues auto_reship_queued on breaker open, but escalates on external rejection", async () => {
    const dbB = new InMemoryDb();
    await seedDoc(dbB, COLLECTIONS.ORDER_PACKAGES, {
      _id: "pkg_cb_noshow", channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_cb_2"], externalOrderIds: [],
      buyerUserId: "usr_b1", buyerProvince: "上海市", buyerCity: "上海市",
      itemsSnapshot: [{ skuCode: asSkuCode("SKU_1"), skuName: "小猫", qty: 1, saleType: "made_to_order", standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(500), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0), yarnPoolAccrualFen: asFen(500) }],
      totalMin: 60, status: "ready_to_ship", assignedWeaverId: "usr_w1", bagQrCode: "BAG_2",
      isReadyStockReuse: false, attemptCount: 1, reviewMode: "required", dispatchableAt: T0, dueAt: T0 + 5 * DAY_MS, version: 1, updatedAt: T0,
    });
    await dbB.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_cb_noshow"), packageId: asPackageId("pkg_cb_noshow"), fulfillMode: "kuaidi100_pickup",
      senderAddrId: asAddressId("addr_w"), receiverAddrId: asAddressId("addr_b"), status: "pickup_scheduled",
      kuaidi100TaskId: "kd_task_noshow", trackingNo: asTrackingNo("ZT99999"), carrierCode: "zhongtong",
      pickupRetryCount: 0, pickupScheduledAt: T0 - 4 * HOUR_MS, version: 1, updatedAt: T0 - 4 * HOUR_MS,
    });
    const res1B = await weaverReportCourierNoShow(dbB, {
      packageId: "pkg_cb_noshow", weaverId: "usr_w1", reason: "快递员未上门",
      logisticsPort: {
        async scheduleDoorstepPickup() { throw new Error("not expected"); },
        async cancelPickup() { throw breakerOpenErr; },
      },
      nowUtcMs: T0,
    });
    assert.equal(res1B.mode, "auto_reship_queued");
    assert.equal((await dbB.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cb_noshow")))?.status, "ready_to_ship");
    assert.equal(await dbB.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_mp_pickup_hold_pkg_cb_noshow")), null);

    const res1BFail = await weaverReportCourierNoShow(dbB, {
      packageId: "pkg_cb_noshow", weaverId: "usr_w1", reason: "快递员未上门",
      logisticsPort: {
        async scheduleDoorstepPickup() { throw new Error("not expected"); },
        async cancelPickup() { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "已揽收无法取消", { provider: "kuaidi100", returnCode: "400" }); },
      },
      nowUtcMs: T0 + 1000,
    });
    assert.equal(res1BFail.mode, "escalated_to_admin");
    assert.equal((await dbB.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cb_noshow")))?.status, "manual_hold");
  });

  await t.test("requestWeaverExit keeps deposit RefundDoc in refunding on breaker open, but marks failed on external rejection", async () => {
    const dbC = new InMemoryDb();
    await dbC.insert(COLLECTIONS.USERS, {
      _id: asUserId("usr_w_exit"), phone: "13799990099", roles: ["weaver"], tags: [], verifyLevel: "none", funnelStage: "approved", pool: "mp",
      acceptingOrders: true, acceptsTrial: false, restDays: [], dailyCapacityMin: 240, speedFactor: 1.0, creditScore: 100, stockQuota: {}, consecutiveTimeouts: 0,
      weaverNo: "ZJ26999", createdAt: T0 - 30 * DAY_MS, updatedAt: T0 - DAY_MS,
    });
    await seedDoc(dbC, COLLECTIONS.WEAVER_ACCOUNTS, {
      _id: weaverAccountId("usr_w_exit"), userId: "usr_w_exit", payableBalanceFen: asFen(0),
      yarnPoolBalanceFen: asFen(0), depositFen: asFen(20000), version: 1, updatedAt: T0 - DAY_MS,
    });
    await dbC.insert(COLLECTIONS.RECRUIT_FUNNEL, {
      _id: recruitFunnelId("usr_w_exit"), userId: asUserId("usr_w_exit"), stage: "approved",
      regionCheckPassed: true, quizAttempts: 1, portfolioAttempts: 1, trialAttempts: 1, sampleAttempts: 1,
      depositStatus: "paid", depositAmountFen: asFen(20000), depositRefId: "DEP_usr_w_exit",
      sampleShippingMode: "auto_pickup", version: 1, updatedAt: T0 - DAY_MS,
    });
    await dbC.insert(COLLECTIONS.PAYMENTS, {
      _id: paymentId("DEP_usr_w_exit"), orderId: asOrderId("DEP_usr_w_exit"), buyerUserId: asUserId("usr_w_exit"),
      mchId: "MCH_1", outTradeNo: "WXTZ_DEP_usr_w_exit", amountFen: asFen(20000),
      status: "paid", wxTransactionId: "wx_tx_dep_1", paidAt: T0 - 30 * DAY_MS,
    });
    await assert.rejects(
      () => requestWeaverExit(dbC, {
        weaverId: "usr_w_exit",
        paymentPort: {
          async initiateRefund() { throw breakerOpenErr; },
        },
        nowUtcMs: T0,
      }),
      /外部通道熔断保护中/,
    );
    const depRefId = `REF_DEP_${paymentId("DEP_usr_w_exit")}`;
    assert.equal((await dbC.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(depRefId)))?.status, "refunding");
    assert.equal(await dbC.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_wx_refund_failed_${depRefId}`)), null);

    await assert.rejects(
      () => requestWeaverExit(dbC, {
        weaverId: "usr_w_exit",
        paymentPort: {
          async initiateRefund() { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "商户余额不足", { httpStatus: 403, wxCode: "NOT_ENOUGH" }); },
        },
        nowUtcMs: T0 + 1000,
      }),
      /商户余额不足/,
    );
    assert.equal((await dbC.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(depRefId)))?.status, "failed");
    assert.equal((await dbC.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_wx_refund_failed_${depRefId}`)))?.alertSeverity, "critical");
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS, DAY_MS, HOUR_MS, MINUTE_MS, AppError, ERROR_CODES, asAddressId, asFen, asNotificationId, asPhotoReviewId, asRefundId, classifyGatewayError,
  type BagStickerDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type UserDoc, type WeaverDashboardPackageView, type WeaverDashboardResponse, asBagStickerBatchId, asPackageId, asTrackingNo,
} from "@wxtz/shared";
import {
  CircuitBreaker, adminArbitratePhotoReview, applyShippedWeaverStatsBatch, bagStickerId, handleKuaidi100Webhook, listPendingReviewsForReviewer, mapCarrierToWeChatExpressCompany,
  paymentId, recruitFunnelId, registerCancelledPackageToWeaverStock, requestMpBuyerRefund, resolveInTransitReturn, resolvePendingRefundByAdmin, reverseCancelledPackageWeaverStock, scheduleMpPickupForShipment,
  sealAndSubmitShipment, shipmentId, signContractAndApproveWeaver, submitFinishedWork, submitReviewerDecision, sweepExpiredUnpaidOrders,
  sweepOverdueMpPickups, sweepOverdueSelfShipAutoConfirm, sweepPendingWeChatShippingUploads, sweepPhotoReviewSla,
  upsertReviewerAccount, weaverReportCourierNoShow, type DbAdapter, type NotificationPort,
} from "../index.ts";
import { listBuyerOrders } from "../services/buyerMall/helpers.ts";
import { cancelShipmentAndEscalateManualHold } from "../services/fulfillment/pickupOps.ts";
import { createHarness, mkOrder, mkPkg, mkWeaver, patchDoc, putMany, seedBuyerWithAddr, seedCatalog, T0 } from "./_helpers.ts";

test("Wave 4 [M3-01 & M3-02]: wechat carrier aliases, auto prefix inference, 4xx non-trip circuit, and circuit-open refund retryability", async () => {
  // M3-01 carrier aliases
  assert.equal(mapCarrierToWeChatExpressCompany("kuayuesuyun"), "KYE");
  assert.equal(mapCarrierToWeChatExpressCompany("cainiaosudi"), "DNWL");

  // M3-02: 4xx via details.httpStatus MUST NOT trip global circuit breaker
  const cb = new CircuitBreaker({ name: "wxpay_test", failureThreshold: 2, cooldownMs: 30_000 });
  for (let i = 0; i < 4; i++) {
    await assert.rejects(() => cb.execute(async () => {
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "bad param", { httpStatus: 400, wxCode: "PARAM_ERROR" });
    }));
  }
  assert.equal(cb.getState().state, "closed", "4xx details.httpStatus must never trip circuit breaker");

  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "breaker open", { state: "open" })), "circuit_open");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "half open", { state: "half_open", probeInFlight: true })), "circuit_open");

  const hCb = createHarness();
  await seedCatalog(hCb.db, { now: T0 });
  const { buyerId: cbBuyerId } = await seedBuyerWithAddr(hCb, "oid_b_cb_ref", "13900040199");
  const ordCb = mkOrder("ord_cb_ref", { buyerUserId: cbBuyerId, status: "paid", totalPaidFen: 5800 as any });
  const pkgCb = mkPkg("pkg_cb_ref", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: cbBuyerId, orderIds: [ordCb._id], status: "making", assignedWeaverId: "usr_w_cb" });
  const refCb: RefundDoc = { _id: asRefundId("ref_cb_open"), orderId: ordCb._id, packageId: pkgCb._id, channel: "mp_wechat", trigger: "buyer_in_making", autoApproved: false, amountFen: 5800 as any, weaverCraftPolicy: "keep_as_stock", status: "pending_review", reason: "熔断重试测试", version: 1, createdAt: T0 };
  await putMany(hCb.db, [[COLLECTIONS.ORDERS, ordCb], [COLLECTIONS.ORDER_PACKAGES, pkgCb], [COLLECTIONS.REFUNDS, refCb]]);
  await assert.rejects(
    () => resolvePendingRefundByAdmin(hCb.db, {
      refundId: refCb._id, adminUserId: "usr_admin", approve: true, nowUtcMs: T0 + 500,
      paymentPort: { initiateRefund: async () => { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "熔断器打开", { state: "open" }); } } as any,
    }),
    /熔断器打开/,
  );
  assert.equal((await hCb.db.get<RefundDoc>(COLLECTIONS.REFUNDS, refCb._id))?.status, "refunding", "circuit-open during refund must keep RefundDoc in refunding for automatic retry");

  // M3-01: carrierCode="auto" infers carrier from trackingNo prefix on WeChat shipping upload
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_b_w4_m301", "13900040101");
  const ord = mkOrder("ord_w4_m301", { buyerUserId: buyerId, status: "paid", totalPaidFen: 5800 as any });
  const pkg = mkPkg("pkg_w4_m301", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, orderIds: [ord._id], status: "shipped", shippedAt: T0 });
  const pay: PaymentDoc = { _id: paymentId(ord._id), orderId: ord._id, buyerUserId: buyerId, mchId: "MCH1", outTradeNo: ord._id, wxTransactionId: "WX_M301", amountFen: 5800 as any, status: "paid", paidAt: T0 };
  const ship: ShipmentDoc = { _id: shipmentId(pkg._id), packageId: pkg._id, fulfillMode: "kuaidi100_pickup", carrierCode: "auto", trackingNo: asTrackingNo("SF1234567890123"), wxShippingSyncStatus: "pending", pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.PAYMENTS, pay], [COLLECTIONS.SHIPMENTS, ship]]);

  const uploadedCarriers: Array<string | undefined> = [];
  const res = await sweepPendingWeChatShippingUploads(h.db, {
    uploadMiniProgramShippingInfo: async (p) => { uploadedCarriers.push(p.carrierCode); return { uploaded: true }; },
  }, T0 + 1000);
  assert.equal(res.uploadedCount, 1);
  assert.equal(uploadedCarriers[0], "shunfeng", "auto carrier must infer carrierCode from SF prefix before upload");
});

test("Wave 4 [M5-02 & anti-P0-1#2]: MP refund validates trigger BEFORE cancelling Kuaidi100 pickup, and shipped+in_transit_intercept MP package can settle via resolveInTransitReturn", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_b_w4_m502", "13900040201");
  const weaver = mkWeaver("usr_w_w4_m502", { pool: "mp", weaverNo: "ZJ26402" });
  const ord1 = mkOrder("ord_w4_m502_1", { buyerUserId: buyerId, status: "paid", totalPaidFen: 5800 as any });
  const pkg1 = mkPkg("pkg_w4_m502_1", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ord1._id], status: "ready_to_ship" });
  const ship1: ShipmentDoc = { _id: shipmentId(pkg1._id), packageId: pkg1._id, fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_task_502_1", trackingNo: asTrackingNo("YT5020001"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, ord1], [COLLECTIONS.ORDER_PACKAGES, pkg1], [COLLECTIONS.SHIPMENTS, ship1]]);

  const cancelledTasks: string[] = [];
  const logPort = { cancelPickup: async (taskId: string) => { cancelledTasks.push(taskId); } };

  // Anti-P0-1 #2: illegal trigger on ready_to_ship MUST fail BEFORE calling cancelPickup!
  await assert.rejects(
    () => requestMpBuyerRefund(h.db, { orderId: ord1._id, buyerUserId: buyerId, trigger: "logistics_loss", reason: "非法触发", logisticsPort: logPort, nowUtcMs: T0 + 100 } as any),
    (err: any) => err?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.deepEqual(cancelledTasks, [], "P0-1 #2 guard: invalid refund trigger MUST NOT cancel Kuaidi100 pickup");

  // Valid refund on ready_to_ship MUST cancel Kuaidi100 pickup and reset shipment to ready_to_ship
  const validRef = await requestMpBuyerRefund(h.db, { orderId: ord1._id, buyerUserId: buyerId, reason: "不想要了", logisticsPort: logPort, nowUtcMs: T0 + 200 } as any);
  assert.equal(validRef.status, "pending_review");
  assert.deepEqual(cancelledTasks, ["kd_task_502_1"]);
  const ship1After = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship1._id);
  assert.equal(ship1After?.status, "ready_to_ship");
  assert.ok(ship1After?.voidedTrackingNos?.includes("YT5020001"));

  // M5-02 3-way deadlock exit: MP package already shipped + in_transit_intercept + open pending_review refund can settle via resolveInTransitReturn
  const ord2 = mkOrder("ord_w4_m502_2", { buyerUserId: buyerId, status: "paid", totalPaidFen: 5800 as any });
  const pkg2 = mkPkg("pkg_w4_m502_2", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ord2._id], status: "shipped", shippedAt: T0, aftersaleState: "in_transit_intercept" });
  const ship2: ShipmentDoc = { _id: shipmentId(pkg2._id), packageId: pkg2._id, fulfillMode: "kuaidi100_pickup", trackingNo: asTrackingNo("YT5020002"), pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0 };
  const ref2: RefundDoc = { _id: asRefundId("ref_w4_m502_2"), orderId: ord2._id, packageId: pkg2._id, channel: "mp_wechat", trigger: "buyer_in_making", autoApproved: false, amountFen: 5800 as any, weaverCraftPolicy: "keep_as_stock", status: "pending_review", reason: "在途申请拦截", version: 1, createdAt: T0 + 300 };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord2], [COLLECTIONS.ORDER_PACKAGES, pkg2], [COLLECTIONS.SHIPMENTS, ship2], [COLLECTIONS.REFUNDS, ref2]]);

  const resolved = await resolveInTransitReturn(h.db, { packageId: pkg2._id, outcome: "return_to_weaver_stock", adminUserId: "usr_admin", paymentPort: h.ports.payment, nowUtcMs: T0 + 400 });
  assert.equal(resolved.packageStatus, "cancelled_made");
  const ref2After = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, ref2._id);
  assert.equal(ref2After?.status, "succeeded", "existing open MP refund must execute WxPay refund and transition cleanly");
  assert.equal(h.ports.logs.refunds.length, 1, "MP resolveInTransitReturn must invoke WxPay initiateRefund");
  assert.ok(ref2After?.wxRefundId, "MP resolveInTransitReturn must persist wxRefundId");
});

test("Wave 4 [M3-03 & M3-04]: self-ship subscribes tracking & 10d fallback confirms; unpaid sweep queries WxPay first; cancelPickup timeout avoids immediate manual_hold", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_w4_m304", "13900040401");
  const weaver = mkWeaver("usr_w_w4_m304", { pool: "mp", weaverNo: "ZJ26404", shippingMode: "self_dropoff", defaultSendAddrId: "addr_w_m304" });
  await h.db.put(COLLECTIONS.ADDRESSES, { _id: asAddressId("addr_w_m304"), ownerUserId: weaver._id, type: "weaver_send", contactName: "张织女", contactPhone: "13800040404", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路1号", isDefault: true, createdAt: T0, updatedAt: T0 });

  // M3-03: weaver_self_ship calls subscribeTracking on seal
  const ordSelf = mkOrder("ord_w4_self", { buyerUserId: buyerId, status: "paid", totalPaidFen: 5800 as any });
  const pkgSelf = mkPkg("pkg_w4_self", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ordSelf._id], status: "awaiting_seal" });
  const stk: BagStickerDoc = { _id: bagStickerId("BAG-SELF-01"), code: "BAG-SELF-01", weaverId: weaver._id, batchId: asBagStickerBatchId("B1"), status: "unused", version: 1 };
  await putMany(h.db, [[COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, ordSelf], [COLLECTIONS.ORDER_PACKAGES, pkgSelf], [COLLECTIONS.BAG_STICKERS, stk]]);
  const subscribed: string[] = [];
  await sealAndSubmitShipment(h.db, {
    packageId: pkgSelf._id, weaverId: weaver._id, bagStickerCode: "BAG-SELF-01", sealedPhotoFileId: "cloud://seal.jpg",
    selfDropoffTrackingNo: "SF999000111222",
    logisticsPort: {
      ...h.ports.logistics,
      subscribeTracking: async (p: { trackingNo: string }) => { subscribed.push(p.trackingNo); return { subscribed: true }; },
    } as any,
    nowUtcMs: T0,
  });
  assert.deepEqual(subscribed, ["SF999000111222"], "M3-03: weaver_self_ship must subscribe Kuaidi100 tracking");
  // M3-03: 10-day fallback auto-confirm signs overdue self-ship package
  const selfAuto = await sweepOverdueSelfShipAutoConfirm(h.db, T0 + 11 * DAY_MS);
  assert.equal(selfAuto.confirmedCount, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgSelf._id))?.status, "signed");

  // M3-04b: >6h overdue MP pickup auto-reships during CST daytime
  const cst1500 = Date.parse("2026-12-15T15:00:00+08:00");
  const ordOverdue = mkOrder("ord_ov", { buyerUserId: buyerId, receiverAddrId: addrId, status: "paid", totalPaidFen: 5800 as any });
  const pkgOverdue = mkPkg("pkg_w4_overdue_mp", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ordOverdue._id], status: "ready_to_ship" });
  const shipOverdue: ShipmentDoc = { _id: shipmentId(pkgOverdue._id), packageId: pkgOverdue._id, fulfillMode: "kuaidi100_pickup", senderAddrId: asAddressId("addr_w_m304"), receiverAddrId: asAddressId(addrId), kuaidi100TaskId: "kd_ov_1", trackingNo: asTrackingNo("YD9090"), pickupRetryCount: 0, pickupScheduledAt: cst1500 - 7 * HOUR_MS, status: "pickup_scheduled", version: 1, updatedAt: cst1500 - 7 * HOUR_MS };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ordOverdue], [COLLECTIONS.ORDER_PACKAGES, pkgOverdue], [COLLECTIONS.SHIPMENTS, shipOverdue]]);
  const ovRes = await sweepOverdueMpPickups(h.db, h.ports.logistics, cst1500);
  assert.equal(ovRes.reshippedCount, 1);

  // M3-04a: sweepExpiredUnpaidOrders queries WxPay first and heals SUCCESS instead of closing!
  const ordUnpaid = mkOrder("ord_w4_unpaid_heal", { buyerUserId: buyerId, status: "unpaid", totalPaidFen: 5800 as any, createdAt: T0 - 40 * MINUTE_MS });
  const payUnpaid: PaymentDoc = { _id: paymentId(ordUnpaid._id), orderId: ordUnpaid._id, buyerUserId: buyerId, mchId: "MCH1", outTradeNo: ordUnpaid._id, amountFen: 5800 as any, status: "init" };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ordUnpaid], [COLLECTIONS.PAYMENTS, payUnpaid]]);
  const unpaidRes = await sweepExpiredUnpaidOrders(h.db, T0, {
    paymentPort: { queryOrder: async () => ({ tradeState: "SUCCESS" as const, wxTransactionId: "WX_HEALED_304", paidFen: 5800 as any }) },
  } as any);
  assert.equal(unpaidRes.closedOrders, 0, "paid order discovered via queryOrder must NOT be closed");
  const healedOrd = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordUnpaid._id);
  assert.equal(healedOrd?.status, "paid", "missed WxPay callback must be healed into paid status");

  // M3-04c: weaverReportCourierNoShow timeout keeps ready_to_ship/pickup_scheduled for retry instead of immediate manual_hold
  const pkgNoShow = mkPkg("pkg_w4_noshow", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: ["ord_ns"], status: "ready_to_ship" });
  const shipNoShow: ShipmentDoc = { _id: shipmentId(pkgNoShow._id), packageId: pkgNoShow._id, fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_ns_1", trackingNo: asTrackingNo("YD4041"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, pkgNoShow], [COLLECTIONS.SHIPMENTS, shipNoShow]]);
  const nsRes = await weaverReportCourierNoShow(h.db, {
    packageId: pkgNoShow._id, weaverId: weaver._id, reason: "超时未取",
    logisticsPort: {
      ...h.ports.logistics,
      cancelPickup: async () => { throw new Error("ETIMEDOUT network timeout"); },
    },
    nowUtcMs: T0 + 1000,
  });
  assert.equal(nsRes.mode, "auto_reship_queued", "transient cancelPickup timeout must queue retry rather than escalating to manual_hold");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgNoShow._id))?.status, "ready_to_ship");
});

test("Wave 4 [M3-05 D4 & anti-P0-4#1 & M3-06 D9b]: SLA alert keeps pending unblocked for reviewers, qcTier progresses at 20 orders, approval provisions 50 stickers & emergency EMG code works", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const reviewer = await upsertReviewerAccount(h.db, { username: "rev_w4", displayName: "审图员", password: "Password123!", nowUtcMs: T0 });
  const weaver = mkWeaver("usr_w_w4_qc", { pool: "live", weaverNo: "ZJ26405", creditScore: 110, completedOrderCount: 19, qcTier: "required" });
  const pkg = mkPkg("pkg_w4_qc", { assignedWeaverId: weaver._id, status: "making", queueSeq: 1 });
  const revDup: PhotoReviewDoc = { _id: asPhotoReviewId("rev_w4_dup"), scene: "shipment_qc", targetId: asPackageId("pkg_other"), weaverId: weaver._id, photoFileIds: ["f1", "f2"], imageHashes: ["H_DUP"], duplicateFlag: true, isCalibrationSample: false, requiredVotes: 1, slaDeadlineAt: T0, voteCount: 0, status: "needs_admin", version: 1, createdAt: T0 };
  await putMany(h.db, [[COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDER_PACKAGES, pkg], [COLLECTIONS.PHOTO_REVIEWS, revDup]]);

  // Submit work -> pending review
  const sub = await submitFinishedWork(h.db, {
    packageId: pkg._id, weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f2" }, imageHashes: ["H_OK_1", "H_OK_2"], nowUtcMs: T0,
  });
  // >2h SLA sweep: alerts operator WITHOUT flipping status to needs_admin!
  const slaRes = await sweepPhotoReviewSla(h.db, T0 + 3 * HOUR_MS);
  assert.equal(slaRes.escalatedToAdmin, 1);
  const revAfterSla = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(sub.reviewId!));
  assert.equal(revAfterSla?.status, "pending", "D4: normal >2h SLA must stay pending so reviewers stay unblocked");
  const pendingList = await listPendingReviewsForReviewer(h.db, { reviewerId: reviewer._id, nowUtcMs: T0 + 3 * HOUR_MS });
  assert.equal(pendingList.pendingReviews.length, 1, "reviewer must see normal overdue pending review and NEVER needs_admin duplicate review");
  assert.equal(pendingList.pendingReviews[0]!._id, sub.reviewId);

  // Anti-P0-4 #1: reviewer MUST STILL be blocked from deciding needs_admin duplicate review
  await assert.rejects(() => submitReviewerDecision(h.db, { reviewId: revDup._id, reviewerId: reviewer._id, verdict: "pass", dwellMs: 3000, nowUtcMs: T0 + 3 * HOUR_MS }));

  // Reviewer approves -> does NOT double-increment completedOrderCount (canonical increment happens on shipment)
  await submitReviewerDecision(h.db, { reviewId: sub.reviewId!, reviewerId: reviewer._id, verdict: "pass", dwellMs: 3000, nowUtcMs: T0 + 3 * HOUR_MS + 1000 });
  const weaverAfterQc = await h.db.get<UserDoc>(COLLECTIONS.USERS, weaver._id);
  assert.equal(weaverAfterQc?.completedOrderCount, 19, "#29: QC approval must not double-increment completedOrderCount");
  assert.equal(weaverAfterQc?.qcTier, "sampled", "19 completed orders must map to sampled QC tier");

  // M3-06 D9b: emergency handwritten bag code EMG-... works on seal without 403
  const sealRes = await sealAndSubmitShipment(h.db, {
    packageId: pkg._id, weaverId: weaver._id, bagStickerCode: "EMG-ZJ26405-001", sealedPhotoFileId: "cloud://seal_emg.jpg", nowUtcMs: T0 + 3 * HOUR_MS + 2000,
  });
  assert.equal(sealRes.status, "ready_to_ship");
  const emgSticker = await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("EMG-ZJ26405-001"));
  assert.equal(emgSticker?.status, "bound");

  // Shipment completion increments completedOrderCount to 20 -> upgrades to skip even with creditScore < 120
  const pkgSealed = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id))!;
  await applyShippedWeaverStatsBatch(h.db, [{ pkg: pkgSealed, shippedAtMs: T0 + 3 * HOUR_MS + 3000 }]);
  const weaverAfterShip = await h.db.get<UserDoc>(COLLECTIONS.USERS, weaver._id);
  assert.equal(weaverAfterShip?.completedOrderCount, 20);
  assert.equal(weaverAfterShip?.qcTier, "skip", "#29: 20 shipped orders must upgrade qcTier to skip without creditScore>=120 gate");

  // M3-06 D9b: signContractAndApproveWeaver auto-provisions 50 digital bag stickers
  const uNew = mkWeaver("usr_w_w4_new", { roles: ["buyer"], funnelStage: "pending_contract", weaverNo: undefined, acceptingOrders: false });
  await putMany(h.db, [
    [COLLECTIONS.USERS, uNew],
    [COLLECTIONS.RECRUIT_FUNNEL, { _id: recruitFunnelId(uNew._id), userId: uNew._id, stage: "pending_contract", version: 1, createdAt: T0, updatedAt: T0 }],
  ]);
  await signContractAndApproveWeaver(h.db, { userId: uNew._id, contractVersion: "v2", nowUtcMs: T0 + DAY_MS });
  const provisioned = await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: uNew._id });
  assert.equal(provisioned.length, 50, "D9b: weaver approval must auto-provision 50 digital bag stickers");
});

test("PR-16b.3: Douyin packages never trigger MP pickup/hold/WeChat sync; MP pickup recovery, fast-webhook non-cancel, and pkg-CAS hold retry all succeed", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_pr16b_3", "13900050301");
  const weaver = mkWeaver("usr_w_pr16b_3", { pool: "live", weaverNo: "ZJ26163", defaultSendAddrId: "addr_w_pr16b_3" });
  await h.db.put(COLLECTIONS.ADDRESSES, {
    _id: asAddressId("addr_w_pr16b_3"), ownerUserId: weaver._id, type: "weaver_send",
    contactName: "张织女", contactPhone: "13800050301", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路16号",
    isDefault: true, createdAt: T0, updatedAt: T0,
  });

  const dyOrd = mkOrder("ord_dy_pickup_16b", { channel: "douyin_online", status: "paid", totalPaidFen: asFen(5800) });
  const dyPkg = mkPkg("pkg_dy_pickup_16b", {
    channel: "douyin_online", poolTarget: "live", orderIds: [dyOrd._id], externalOrderIds: ["DY_PK_16B_1"],
    assignedWeaverId: weaver._id, status: "ready_to_ship",
  });
  const dyShip: ShipmentDoc = {
    _id: shipmentId(dyPkg._id), packageId: dyPkg._id, fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_pr16b_3"), receiverAddrId: addrId,
    pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: T0,
  };
  await putMany(h.db, [[COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, dyOrd], [COLLECTIONS.ORDER_PACKAGES, dyPkg], [COLLECTIONS.SHIPMENTS, dyShip]]);

  let pickupCalls = 0;
  const trackingPort = {
    ...h.ports.logistics,
    scheduleDoorstepPickup: async (p: Parameters<typeof h.ports.logistics.scheduleDoorstepPickup>[0]) => {
      pickupCalls++;
      return h.ports.logistics.scheduleDoorstepPickup(p);
    },
  };
  const dySched = await scheduleMpPickupForShipment(h.db, dyPkg._id, trackingPort, T0 + 100);
  assert.equal(dySched.scheduled, false);
  assert.equal(pickupCalls, 0, "Douyin package must NEVER invoke Kuaidi100 scheduleDoorstepPickup");
  const dyHold = await cancelShipmentAndEscalateManualHold(h.db, {
    ship: dyShip, pkg: dyPkg, expectedShipStatus: "ready_to_ship", nextRetry: 3, requireShipMoved: true, now: T0 + 200,
  });
  assert.equal(dyHold.movedHold, false);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, dyPkg._id))?.status, "ready_to_ship");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, dyShip._id))?.status, "ready_to_ship");
  assert.equal((await h.db.find(COLLECTIONS.NOTIFICATIONS, (n) => (n as { scene?: string }).scene === "mp_pickup_manual_hold")).length, 0);

  const mpOrd = mkOrder("ord_mp_pickup_16b", { channel: "mp_wechat", buyerUserId: buyerId, receiverAddrId: addrId, status: "paid", totalPaidFen: asFen(5800) });
  const mpPkg = mkPkg("pkg_mp_pickup_16b", {
    channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, orderIds: [mpOrd._id],
    assignedWeaverId: weaver._id, status: "ready_to_ship",
  });
  const mpShip: ShipmentDoc = {
    _id: shipmentId(mpPkg._id), packageId: mpPkg._id, fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_pr16b_3"), receiverAddrId: addrId,
    pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: T0,
  };
  await putMany(h.db, [[COLLECTIONS.ORDERS, mpOrd], [COLLECTIONS.ORDER_PACKAGES, mpPkg], [COLLECTIONS.SHIPMENTS, mpShip]]);
  const failOnceRes = await scheduleMpPickupForShipment(h.db, mpPkg._id, {
    ...h.ports.logistics,
    scheduleDoorstepPickup: async () => { throw new Error("ETIMEDOUT temporary gateway timeout"); },
  }, T0 + 300);
  assert.equal(failOnceRes.scheduled, false);
  assert.equal(failOnceRes.movedToManualHold, false);
  const afterTimeoutShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, mpShip._id);
  assert.equal(afterTimeoutShip?.pickupAmbiguousRetryCount, 1);
  assert.equal(afterTimeoutShip?.pickupSchedulingLockAt, undefined);

  const recoveredRes = await scheduleMpPickupForShipment(h.db, mpPkg._id, h.ports.logistics, T0 + 400);
  assert.equal(recoveredRes.scheduled, true);
  const afterRecoverShip = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, mpShip._id);
  assert.equal(afterRecoverShip?.status, "pickup_scheduled");
  assert.equal(afterRecoverShip?.pickupAmbiguousRetryCount, 0);
  assert.ok(afterRecoverShip?.kuaidi100TaskId);

  const fastOrd = mkOrder("ord_mp_fast_wh_16b", { channel: "mp_wechat", buyerUserId: buyerId, receiverAddrId: addrId, status: "paid", totalPaidFen: asFen(5800) });
  const fastPkg = mkPkg("pkg_mp_fast_wh_16b", {
    channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, orderIds: [fastOrd._id],
    assignedWeaverId: weaver._id, status: "ready_to_ship",
  });
  const fastShip: ShipmentDoc = {
    _id: shipmentId(fastPkg._id), packageId: fastPkg._id, fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_pr16b_3"), receiverAddrId: addrId,
    pickupRetryCount: 0, status: "ready_to_ship", version: 1, updatedAt: T0,
  };
  await putMany(h.db, [[COLLECTIONS.ORDERS, fastOrd], [COLLECTIONS.ORDER_PACKAGES, fastPkg], [COLLECTIONS.SHIPMENTS, fastShip]]);
  let fastCancelCalls = 0;
  const fastRes = await scheduleMpPickupForShipment(h.db, fastPkg._id, {
    scheduleDoorstepPickup: async () => {
      await handleKuaidi100Webhook(h.db, {
        packageId: fastPkg._id, taskId: "KD_FAST_16B", orderId: "KD_ORD_FAST_16B",
        thirdOrderId: `${fastPkg._id}_r0`, state: "picked_up", trackingNo: "SF1600000000099", carrierCode: "shunfeng", nowUtcMs: T0 + 420,
      });
      return { taskId: "KD_FAST_16B", orderId: "KD_ORD_FAST_16B", pickupCode: "8888", carrierCode: "shunfeng", trackingNo: "SF1600000000099" };
    },
    cancelPickup: async () => { fastCancelCalls++; },
  }, T0 + 410);
  assert.equal(fastRes.scheduled, true);
  assert.equal(fastCancelCalls, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, fastPkg._id))?.status, "shipped");

  const casOrd = mkOrder("ord_mp_pkgcas_16b", { channel: "mp_wechat", buyerUserId: buyerId, receiverAddrId: addrId, status: "paid", totalPaidFen: asFen(5800) });
  const casPkg = mkPkg("pkg_mp_pkgcas_16b", {
    channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, orderIds: [casOrd._id],
    assignedWeaverId: weaver._id, status: "ready_to_ship",
  });
  const casShip: ShipmentDoc = {
    _id: shipmentId(casPkg._id), packageId: casPkg._id, fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_pr16b_3"), receiverAddrId: addrId,
    pickupRetryCount: 2, status: "ready_to_ship", version: 1, updatedAt: T0,
  };
  await putMany(h.db, [[COLLECTIONS.ORDERS, casOrd], [COLLECTIONS.ORDER_PACKAGES, casPkg], [COLLECTIONS.SHIPMENTS, casShip]]);
  let bumpedPkgOnce = false;
  const pkgCasDb: DbAdapter = new Proxy(h.db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: Parameters<Parameters<DbAdapter["transaction"]>[0]>[0]) => Promise<T>): Promise<T> => {
          return target.transaction<T>(async (tx) => {
            const wrappedTx = new Proxy(tx, {
              get(t2, p2, r2) {
                if (p2 === "get") {
                  return async (col: Parameters<typeof tx.get>[0], id: Parameters<typeof tx.get>[1]) => {
                    const doc = await t2.get(col, id);
                    if (!bumpedPkgOnce && col === COLLECTIONS.ORDER_PACKAGES && id === casPkg._id) {
                      bumpedPkgOnce = true;
                      await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, casPkg._id, (cur) => ({ ...cur, version: cur.version + 1 }));
                    }
                    return doc;
                  };
                }
                const v2 = Reflect.get(t2, p2, r2);
                return typeof v2 === "function" ? v2.bind(t2) : v2;
              },
            });
            return fn(wrappedTx);
          });
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const casHoldRes = await scheduleMpPickupForShipment(pkgCasDb, casPkg._id, {
    scheduleDoorstepPickup: async () => { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "bad addr", { httpStatus: 400 }); },
    cancelPickup: async () => {},
  }, T0 + 450);
  assert.equal(casHoldRes.movedToManualHold, true);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, casPkg._id))?.status, "manual_hold");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, casShip._id))?.pickupSchedulingLockAt, undefined);

  const hSync = createHarness();
  await seedCatalog(hSync.db, { now: T0 });
  const { buyerId: syncBuyerId } = await seedBuyerWithAddr(hSync, "oid_b_pr16b_sync", "13900050309");
  const dyShipInTransit: ShipmentDoc = {
    _id: shipmentId(asPackageId("pkg_dy_wx_skip_16b")), packageId: asPackageId("pkg_dy_wx_skip_16b"),
    fulfillMode: "kuaidi100_pickup", trackingNo: asTrackingNo("SF1600000000001"), carrierCode: "shunfeng",
    wxShippingSyncStatus: "pending", pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0,
  };
  const dyPkgInTransit = mkPkg("pkg_dy_wx_skip_16b", {
    channel: "douyin_online", poolTarget: "live", orderIds: ["ord_dy_wx_skip_16b"], externalOrderIds: ["DY_WX_16B"],
    assignedWeaverId: weaver._id, status: "shipped", shippedAt: T0,
  });
  const mpOrdSync = mkOrder("ord_mp_wx_sync_16b", { channel: "mp_wechat", buyerUserId: syncBuyerId, status: "paid", totalPaidFen: asFen(5800) });
  const mpPkgSync = mkPkg("pkg_mp_wx_sync_16b", {
    channel: "mp_wechat", poolTarget: "mp", buyerUserId: syncBuyerId, orderIds: [mpOrdSync._id],
    assignedWeaverId: weaver._id, status: "shipped", shippedAt: T0,
  });
  const mpPaySync: PaymentDoc = {
    _id: paymentId(mpOrdSync._id), orderId: mpOrdSync._id, buyerUserId: syncBuyerId,
    mchId: "MCH_16B", outTradeNo: mpOrdSync._id, wxTransactionId: "WX_SYNC_16B", amountFen: asFen(5800), status: "paid", paidAt: T0,
  };
  const mpShipSync: ShipmentDoc = {
    _id: shipmentId(mpPkgSync._id), packageId: mpPkgSync._id, fulfillMode: "kuaidi100_pickup",
    trackingNo: asTrackingNo("SF1600000000002"), carrierCode: "shunfeng",
    wxShippingSyncStatus: "failed", wxShippingRetryCount: 1, pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0,
  };
  await putMany(hSync.db, [
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ORDER_PACKAGES, dyPkgInTransit], [COLLECTIONS.SHIPMENTS, dyShipInTransit],
    [COLLECTIONS.ORDERS, mpOrdSync], [COLLECTIONS.ORDER_PACKAGES, mpPkgSync], [COLLECTIONS.PAYMENTS, mpPaySync], [COLLECTIONS.SHIPMENTS, mpShipSync],
  ]);
  const uploadedTrackings: string[] = [];
  const syncRes = await sweepPendingWeChatShippingUploads(hSync.db, {
    uploadMiniProgramShippingInfo: async (p) => { uploadedTrackings.push(p.trackingNo); return { uploaded: true }; },
  }, T0 + 500);
  assert.equal(syncRes.checkedCount, 1);
  assert.equal(syncRes.uploadedCount, 1);
  assert.deepEqual(uploadedTrackings, ["SF1600000000002"], "WeChat shipping retry must upload MP shipment and skip Douyin");
  assert.equal((await hSync.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, mpShipSync._id))?.wxShippingSyncStatus, "uploaded");
});

test("BP11-06 (#121): unpaid sweep, overdue MP pickup sweep, and courier no-show enforce strict mp_wechat channel isolation", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_bp11_06_121", "13900061211");
  const weaver = mkWeaver("usr_w_bp11_06_121", { pool: "live", weaverNo: "ZJ26121", defaultSendAddrId: "addr_w_bp11_06_121" });
  await h.db.put(COLLECTIONS.ADDRESSES, {
    _id: asAddressId("addr_w_bp11_06_121"), ownerUserId: weaver._id, type: "weaver_send",
    contactName: "张织女", contactPhone: "13800061211", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路121号",
    isDefault: true, createdAt: T0, updatedAt: T0,
  });

  // 1) sweepExpiredUnpaidOrders ignores unpaid douyin_online orders (never calls WeChat queryOrder or escalates heal failure)
  const dyUnpaid = mkOrder("ord_dy_unpaid_121", { channel: "douyin_online", buyerUserId: buyerId, status: "unpaid", totalPaidFen: asFen(5800), createdAt: T0 - 40 * MINUTE_MS });
  const mpUnpaid = mkOrder("ord_mp_unpaid_121", { channel: "mp_wechat", buyerUserId: buyerId, status: "unpaid", totalPaidFen: asFen(5800), createdAt: T0 - 40 * MINUTE_MS });
  const mpPay: PaymentDoc = { _id: paymentId(mpUnpaid._id), orderId: mpUnpaid._id, buyerUserId: buyerId, mchId: "MCH_121", outTradeNo: mpUnpaid._id, amountFen: asFen(5800), status: "init" };
  await putMany(h.db, [[COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, dyUnpaid], [COLLECTIONS.ORDERS, mpUnpaid], [COLLECTIONS.PAYMENTS, mpPay]]);

  const queriedTradeNos: string[] = [];
  const unpaidSweepRes = await sweepExpiredUnpaidOrders(h.db, T0, {
    paymentPort: {
      queryOrder: async ({ outTradeNo }: { outTradeNo: string }) => {
        queriedTradeNos.push(outTradeNo);
        return { tradeState: "SUCCESS" as const, wxTransactionId: `WX_${outTradeNo}`, paidFen: asFen(5800) };
      },
    },
  });
  assert.deepEqual(queriedTradeNos, [mpUnpaid._id], "sweepExpiredUnpaidOrders must query WeChat Pay strictly for mp_wechat orders");
  assert.equal(unpaidSweepRes.healedPaidOrders, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, dyUnpaid._id))?.status, "unpaid");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, mpUnpaid._id))?.status, "paid");

  // 2) sweepOverdueMpPickups skips mismatched douyin_online package with fulfillMode="kuaidi100_pickup"
  const cst1500 = Date.parse("2026-12-15T15:00:00+08:00");
  const dyOvOrd = mkOrder("ord_dy_ov_121", { channel: "douyin_online", status: "paid", totalPaidFen: asFen(5800) });
  const dyOvPkg = mkPkg("pkg_dy_ov_121", {
    channel: "douyin_online", poolTarget: "live", orderIds: [dyOvOrd._id], externalOrderIds: ["DY_OV_121"],
    assignedWeaverId: weaver._id, status: "ready_to_ship",
  });
  const dyOvShip: ShipmentDoc = {
    _id: shipmentId(dyOvPkg._id), packageId: dyOvPkg._id, fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_bp11_06_121"), receiverAddrId: addrId,
    kuaidi100TaskId: "kd_dy_ov_121", trackingNo: asTrackingNo("YD1210001"),
    pickupRetryCount: 0, pickupScheduledAt: cst1500 - 7 * HOUR_MS, status: "pickup_scheduled", version: 1, updatedAt: cst1500 - 7 * HOUR_MS,
  };
  await putMany(h.db, [[COLLECTIONS.ORDERS, dyOvOrd], [COLLECTIONS.ORDER_PACKAGES, dyOvPkg], [COLLECTIONS.SHIPMENTS, dyOvShip]]);

  let cancelCalls = 0;
  const ovRes = await sweepOverdueMpPickups(h.db, {
    ...h.ports.logistics,
    cancelPickup: async () => { cancelCalls++; },
  }, cst1500);
  assert.equal(ovRes.reshippedCount, 0);
  assert.equal(ovRes.escalatedCount, 0);
  assert.equal(ovRes.skippedCount, 1);
  assert.equal(cancelCalls, 0);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, dyOvShip._id))?.trackingNo, "YD1210001");

  // 3) weaverReportCourierNoShow rejects mismatched channel/fulfillMode and weaver_self_ship even when autoReshipCount >= max
  await patchDoc<ShipmentDoc>(h.db, COLLECTIONS.SHIPMENTS, dyOvShip._id, { autoReshipCount: 2 });
  await assert.rejects(
    () => weaverReportCourierNoShow(h.db, { packageId: dyOvPkg._id, weaverId: weaver._id, reason: "测试越权", logisticsPort: h.ports.logistics, nowUtcMs: cst1500 + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, dyOvShip._id))?.reshipRequestedAt, undefined);
  await patchDoc<ShipmentDoc>(h.db, COLLECTIONS.SHIPMENTS, dyOvShip._id, { fulfillMode: "weaver_self_ship" });
  await assert.rejects(
    () => weaverReportCourierNoShow(h.db, { packageId: dyOvPkg._id, weaverId: weaver._id, reason: "自寄越权", logisticsPort: h.ports.logistics, nowUtcMs: cst1500 + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, dyOvPkg._id, { channel: "mp_wechat" });
  await patchDoc<ShipmentDoc>(h.db, COLLECTIONS.SHIPMENTS, dyOvShip._id, { fulfillMode: "douyin_online" });
  await assert.rejects(
    () => weaverReportCourierNoShow(h.db, { packageId: dyOvPkg._id, weaverId: weaver._id, reason: "混渠越权", logisticsPort: h.ports.logistics, nowUtcMs: cst1500 + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, dyOvShip._id))?.reshipRequestedAt, undefined);
});

test("BP12-D3 (#204 & #89): sweepOverdueMpPickups avoids limit=50 starvation, listBuyerOrders isolates refunds & malformed orderIds, and requestMpBuyerRefund guards concurrent transitions", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_d3_204_89", "13900090204");
  const weaver = mkWeaver("usr_w_d3_204_89", { pool: "mp", weaverNo: "ZJ26204", defaultSendAddrId: "addr_w_d3_204_89" });
  await h.db.put(COLLECTIONS.ADDRESSES, {
    _id: asAddressId("addr_w_d3_204_89"), ownerUserId: weaver._id, type: "weaver_send",
    contactName: "张织女", contactPhone: "13800090204", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路204号",
    isDefault: true, createdAt: T0, updatedAt: T0,
  });

  // 1) #204: 50 older mismatched douyin_online + kuaidi100_pickup shipments must NOT starve 1 newer overdue MP pickup
  const cst1500 = Date.parse("2026-12-15T15:00:00+08:00");
  for (let i = 0; i < 50; i++) {
    const dyPkg = mkPkg(`pkg_dy_starve_${i}`, {
      channel: "douyin_online", poolTarget: "live", orderIds: [`ord_dy_s_${i}`], externalOrderIds: [`DY_S_${i}`],
      assignedWeaverId: weaver._id, status: "ready_to_ship",
    });
    const dyShip: ShipmentDoc = {
      _id: shipmentId(dyPkg._id), packageId: dyPkg._id, fulfillMode: "kuaidi100_pickup",
      senderAddrId: asAddressId("addr_w_d3_204_89"), receiverAddrId: addrId,
      kuaidi100TaskId: `kd_dy_s_${i}`, trackingNo: asTrackingNo(`YD_S_${i}`),
      pickupRetryCount: 0, pickupScheduledAt: cst1500 - 10 * HOUR_MS + i, status: "pickup_scheduled", version: 1, updatedAt: cst1500 - 10 * HOUR_MS + i,
    };
    await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, dyPkg], [COLLECTIONS.SHIPMENTS, dyShip]]);
  }
  const mpOvOrd = mkOrder("ord_mp_starve_ok", { channel: "mp_wechat", buyerUserId: buyerId, receiverAddrId: addrId, status: "paid", totalPaidFen: asFen(5800) });
  const mpOvPkg = mkPkg("pkg_mp_starve_ok", {
    channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, orderIds: [mpOvOrd._id],
    assignedWeaverId: weaver._id, status: "ready_to_ship",
  });
  const mpOvShip: ShipmentDoc = {
    _id: shipmentId(mpOvPkg._id), packageId: mpOvPkg._id, fulfillMode: "kuaidi100_pickup",
    senderAddrId: asAddressId("addr_w_d3_204_89"), receiverAddrId: addrId,
    kuaidi100TaskId: "kd_mp_starve_ok", trackingNo: asTrackingNo("YD_MP_OK"),
    pickupRetryCount: 0, pickupScheduledAt: cst1500 - 7 * HOUR_MS, status: "pickup_scheduled", version: 1, updatedAt: cst1500 - 7 * HOUR_MS,
  };
  await putMany(h.db, [[COLLECTIONS.USERS, weaver], [COLLECTIONS.ORDERS, mpOvOrd], [COLLECTIONS.ORDER_PACKAGES, mpOvPkg], [COLLECTIONS.SHIPMENTS, mpOvShip]]);
  const ovRes = await sweepOverdueMpPickups(h.db, h.ports.logistics, cst1500);
  assert.equal(ovRes.reshippedCount, 1);
  assert.equal(ovRes.skippedCount, 50);

  // 2) #204: listBuyerOrders ignores douyin_online RefundDoc and tolerates corrupted orderIds: undefined
  const dyRef: RefundDoc = {
    _id: asRefundId("ref_dy_cross_204"), orderId: mpOvOrd._id, packageId: mpOvPkg._id, channel: "douyin_online",
    trigger: "buyer_in_making", autoApproved: false, amountFen: asFen(5800), weaverCraftPolicy: "keep_as_stock",
    status: "pending_review", reason: "跨渠道退款串单", version: 1, createdAt: cst1500 + 1000,
  };
  const corruptPkg = {
    ...mkPkg("pkg_corrupt_order_ids", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, status: "ready_to_ship" }),
    orderIds: undefined,
  } as unknown as OrderPackageDoc;
  await putMany(h.db, [[COLLECTIONS.REFUNDS, dyRef]]);
  const corruptReadDb = new Proxy(h.db, {
    get(target, prop, recv) {
      if (prop === "findWhere") {
        return async (...args: Parameters<DbAdapter["findWhere"]>) => {
          const rows = await target.findWhere(...args);
          return args[0] === COLLECTIONS.ORDER_PACKAGES ? [...rows, corruptPkg] : rows;
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  const listed = await listBuyerOrders(corruptReadDb, buyerId, 50, cst1500 + 2000);
  const hit = listed.find((it) => it.order._id === mpOvOrd._id);
  assert.ok(hit);
  assert.equal(hit.latestRefund, undefined);

  // 3) #89: concurrent ready_to_ship(pickup_scheduled) -> shipped with explicit buyer_in_making rejects BEFORE calling cancelPickup
  const ord89a = mkOrder("ord_89_exp", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) });
  const pkg89a = mkPkg("pkg_89_exp", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ord89a._id], status: "ready_to_ship" });
  const ship89a: ShipmentDoc = { _id: shipmentId(pkg89a._id), packageId: pkg89a._id, fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_89_a", trackingNo: asTrackingNo("YT89001"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord89a], [COLLECTIONS.ORDER_PACKAGES, pkg89a], [COLLECTIONS.SHIPMENTS, ship89a]]);
  const cancelCalls89a: string[] = [];
  let raced89a = false;
  const raceDb89a = new Proxy(h.db, {
    get(target, prop, recv) {
      if (prop === "get") {
        return async (col: Parameters<DbAdapter["get"]>[0], id: Parameters<DbAdapter["get"]>[1]) => {
          if (!raced89a && col === COLLECTIONS.REFUNDS && String(id).toLowerCase().includes("ord_89_exp")) {
            raced89a = true;
            await handleKuaidi100Webhook(h.db, { packageId: pkg89a._id, taskId: "kd_89_a", state: "picked_up", trackingNo: "YT89001", nowUtcMs: T0 + 10 });
          }
          return target.get(col, id);
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  await assert.rejects(
    () => requestMpBuyerRefund(raceDb89a, {
      orderId: ord89a._id, buyerUserId: buyerId, trigger: "buyer_in_making", reason: "并发已发货",
      logisticsPort: { cancelPickup: async (tid: string) => { cancelCalls89a.push(tid); } }, nowUtcMs: T0 + 50,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal(raced89a, true);
  assert.deepEqual(cancelCalls89a, []);
  const ship89aAfter = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship89a._id);
  assert.equal(ship89aAfter?.kuaidi100TaskId, "kd_89_a");
  assert.equal(ship89aAfter?.pickupRetryCount, 0);

  // 4) #89: concurrent ready_to_ship -> shipped with omitted trigger skips cancelPickup and creates in_transit_intercept
  const ord89b = mkOrder("ord_89_omit", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) });
  const pkg89b = mkPkg("pkg_89_omit", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ord89b._id], status: "ready_to_ship" });
  const ship89b: ShipmentDoc = { _id: shipmentId(pkg89b._id), packageId: pkg89b._id, fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_89_b", trackingNo: asTrackingNo("YT89002"), pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord89b], [COLLECTIONS.ORDER_PACKAGES, pkg89b], [COLLECTIONS.SHIPMENTS, ship89b]]);
  const cancelCalls89b: string[] = [];
  let raced89b = false;
  const raceDb89b = new Proxy(h.db, {
    get(target, prop, recv) {
      if (prop === "get") {
        return async (col: Parameters<DbAdapter["get"]>[0], id: Parameters<DbAdapter["get"]>[1]) => {
          if (!raced89b && col === COLLECTIONS.REFUNDS && String(id).toLowerCase().includes("ord_89_omit")) {
            raced89b = true;
            await handleKuaidi100Webhook(h.db, { packageId: pkg89b._id, taskId: "kd_89_b", state: "picked_up", trackingNo: "YT89002", nowUtcMs: T0 + 10 });
          }
          return target.get(col, id);
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  const ref89b = await requestMpBuyerRefund(raceDb89b, {
    orderId: ord89b._id, buyerUserId: buyerId, reason: "并发已揽收",
    logisticsPort: { cancelPickup: async (tid: string) => { cancelCalls89b.push(tid); } }, nowUtcMs: T0 + 50,
  });
  assert.equal(raced89b, true);
  assert.equal(ref89b.trigger, "in_transit_intercept");
  assert.deepEqual(cancelCalls89b, []);

  // 5) #89: concurrent shipped -> signed returns/alerts quality_defect, and past settleEligibleAt rejects inside tx
  const ord89c = mkOrder("ord_89_sign", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) });
  const pkg89c = mkPkg("pkg_89_sign", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ord89c._id], status: "shipped", shippedAt: T0 });
  const ship89c: ShipmentDoc = { _id: shipmentId(pkg89c._id), packageId: pkg89c._id, fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_89_c", trackingNo: asTrackingNo("YT89003"), pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord89c], [COLLECTIONS.ORDER_PACKAGES, pkg89c], [COLLECTIONS.SHIPMENTS, ship89c]]);
  let raced89c = false;
  const raceDb89c = new Proxy(h.db, {
    get(target, prop, recv) {
      if (prop === "transaction") {
        return async <T>(fn: Parameters<DbAdapter["transaction"]>[0]) => {
          if (!raced89c) {
            raced89c = true;
            await handleKuaidi100Webhook(h.db, { packageId: pkg89c._id, taskId: "kd_89_c", state: "signed", trackingNo: "YT89003", nowUtcMs: T0 + 10 });
          }
          return target.transaction<T>(fn as Parameters<typeof target.transaction<T>>[0]);
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  const ref89c = await requestMpBuyerRefund(raceDb89c, { orderId: ord89c._id, buyerUserId: buyerId, reason: "质量问题", nowUtcMs: T0 + 50 });
  assert.equal(raced89c, true);
  assert.equal(ref89c.trigger, "quality_defect");
  assert.equal(ref89c.weaverCraftPolicy, "forfeit_craft_only");
  const ntf89c = await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(`alert_mp_refund_req_${ref89c._id}`));
  assert.equal(ntf89c?.payload?.pkgStatus, "signed");
  assert.equal(ntf89c?.payload?.trigger, "quality_defect");

  const ord89d = mkOrder("ord_89_win", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) });
  const pkg89d = mkPkg("pkg_89_win", { channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaver._id, orderIds: [ord89d._id], status: "shipped", shippedAt: T0 });
  const ship89d: ShipmentDoc = { _id: shipmentId(pkg89d._id), packageId: pkg89d._id, fulfillMode: "kuaidi100_pickup", kuaidi100TaskId: "kd_89_d", trackingNo: asTrackingNo("YT89004"), pickupRetryCount: 0, pickedUpAt: T0, status: "in_transit", version: 1, updatedAt: T0 };
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord89d], [COLLECTIONS.ORDER_PACKAGES, pkg89d], [COLLECTIONS.SHIPMENTS, ship89d]]);
  let raced89d = false;
  const raceDb89d = new Proxy(h.db, {
    get(target, prop, recv) {
      if (prop === "transaction") {
        return async <T>(fn: Parameters<DbAdapter["transaction"]>[0]) => {
          if (!raced89d) {
            raced89d = true;
            await handleKuaidi100Webhook(h.db, { packageId: pkg89d._id, taskId: "kd_89_d", state: "signed", trackingNo: "YT89004", nowUtcMs: T0 + 10 });
          }
          return target.transaction<T>(fn as Parameters<typeof target.transaction<T>>[0]);
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as DbAdapter;
  await assert.rejects(
    () => requestMpBuyerRefund(raceDb89d, { orderId: ord89d._id, buyerUserId: buyerId, reason: "超期退款", nowUtcMs: T0 + 10 + 7 * DAY_MS }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.equal(raced89d, true);
});

test("BP16-06 (#377): kept-stock QC subscribe notifications and weaver.dashboard polymorphic stockQc status + recentCompletedStockQc", async () => {
  const prevTmpl = process.env.WXTZ_WX_TMPL_QC_RESULT;
  process.env.WXTZ_WX_TMPL_QC_RESULT = "TMPL_QC_RESULT_377";
  try {
    const h = createHarness({ now: T0 });
    await seedCatalog(h.db, { now: T0 });
    const reviewer = await upsertReviewerAccount(h.db, { username: "rev_377", displayName: "审照员377", password: "Password123!", nowUtcMs: T0 });
    const weaver = mkWeaver("usr_w_377", {
      weaverOpenid: "oid_w_377",
      pool: "live",
      weaverNo: "ZJ26377",
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
    });
    const otherWeaver = mkWeaver("usr_w_377_other", { weaverOpenid: "oid_w_377_other", pool: "live", weaverNo: "ZJ26378" });
    const pkgRevApprove = mkPkg("pkg_377_rev_approve", { assignedWeaverId: weaver._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "required" });
    const pkgRevReject = mkPkg("pkg_377_rev_reject", { assignedWeaverId: weaver._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "required" });
    const pkgAdminFlow = mkPkg("pkg_377_admin_flow", { assignedWeaverId: weaver._id, status: "cancelled_made", pendingStockQcAt: T0, reviewMode: "required" });
    const pkgNormal = mkPkg("pkg_377_normal", { assignedWeaverId: weaver._id, status: "making", queueSeq: 1, reviewMode: "required" });
    const priorDupRev: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_prior_dup"),
      scene: "shipment_qc",
      targetId: asPackageId("pkg_377_other_target"),
      weaverId: otherWeaver._id,
      photoFileIds: ["cloud://other-f.jpg", "cloud://other-s.jpg"],
      imageHashes: ["hash_377_dup_front"],
      duplicateFlag: false,
      isCalibrationSample: false,
      requiredVotes: 1,
      slaDeadlineAt: T0 + 2 * HOUR_MS,
      voteCount: 0,
      status: "approved",
      version: 1,
      createdAt: T0 - HOUR_MS,
      decidedAt: T0 - 30 * MINUTE_MS,
    };
    await putMany(h.db, [
      [COLLECTIONS.USERS, weaver],
      [COLLECTIONS.USERS, otherWeaver],
      [COLLECTIONS.ORDER_PACKAGES, pkgRevApprove],
      [COLLECTIONS.ORDER_PACKAGES, pkgRevReject],
      [COLLECTIONS.ORDER_PACKAGES, pkgAdminFlow],
      [COLLECTIONS.ORDER_PACKAGES, pkgNormal],
      [COLLECTIONS.PHOTO_REVIEWS, priorDupRev],
    ]);

    const sentSubscribes: Array<{ page?: string; data: Record<string, { value: string }> }> = [];
    const notifyPort: NotificationPort = {
      sendMiniProgramSubscribe: async (msg) => {
        sentSubscribes.push({ page: msg.page, data: msg.data });
        return { delivered: true };
      },
      sendUrgentSms: async () => ({ messageId: "sms_377", delivered: true }),
    };
    const FORBIDDEN_SHIP_RE = /装袋|封签|贴袋码|封袋|寄出|发货/;

    // 1) Reviewer approve kept-stock -> pending on dashboard, then approved notification + recentCompletedStockQc
    const subApprove = await submitFinishedWork(h.db, {
      packageId: pkgRevApprove._id,
      weaverId: weaver._id,
      photoSlots: { frontOnScaleCard: "cloud://377/a-f.jpg", sidePlumpness: "cloud://377/a-s.jpg" },
      imageHashes: ["h_377_a_f", "h_377_a_s"],
      nowUtcMs: T0 + 1000,
    });
    const dashPending = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, T0 + 1500);
    const pendingView = dashPending.packages.find((p: WeaverDashboardPackageView) => p._id === pkgRevApprove._id);
    assert.equal(pendingView?.stockQcReviewStatus, "pending");
    assert.equal(pendingView?.photoManualCheck, undefined);
    assert.deepEqual(dashPending.recentCompletedStockQc, []);

    await submitReviewerDecision(h.db, {
      reviewId: subApprove.reviewId!,
      reviewerId: reviewer._id,
      verdict: "pass",
      dwellMs: 2500,
      notifyPort,
      nowUtcMs: T0 + 2000,
    });
    const notifRevApprove = sentSubscribes.at(-1);
    assert.ok(notifRevApprove);
    assert.equal(notifRevApprove.page, "pages/work/index");
    assert.equal(notifRevApprove.data.thing1?.value, "成品审核已通过，已入成品库");
    assert.equal(notifRevApprove.data.thing2?.value, "后续有同款新单将优先直接复用");
    assert.ok(notifRevApprove.data.thing1!.value.length <= 20 && notifRevApprove.data.thing2!.value.length <= 20);
    assert.doesNotMatch(`${notifRevApprove.data.thing1!.value}${notifRevApprove.data.thing2!.value}`, FORBIDDEN_SHIP_RE);

    const dashAfterRevApprove = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, T0 + 2500);
    assert.equal(dashAfterRevApprove.packages.some((p) => p._id === pkgRevApprove._id), false);
    assert.equal(dashAfterRevApprove.recentCompletedStockQc.length, 1);
    assert.equal(dashAfterRevApprove.recentCompletedStockQc[0]?.packageId, pkgRevApprove._id);
    assert.equal(dashAfterRevApprove.recentCompletedStockQc[0]?.approvedAt, T0 + 2000);

    // 2) Reviewer reject kept-stock -> no shipping words in subscribe + rejected status/reason/tags on dashboard
    const subReject = await submitFinishedWork(h.db, {
      packageId: pkgRevReject._id,
      weaverId: weaver._id,
      photoSlots: { frontOnScaleCard: "cloud://377/r-f.jpg", sidePlumpness: "cloud://377/r-s.jpg" },
      imageHashes: ["h_377_r_f", "h_377_r_s"],
      nowUtcMs: T0 + 3000,
    });
    await submitReviewerDecision(h.db, {
      reviewId: subReject.reviewId!,
      reviewerId: reviewer._id,
      verdict: "reject",
      partTags: ["五官歪斜"],
      dwellMs: 2500,
      notifyPort,
      nowUtcMs: T0 + 4000,
    });
    const notifRevReject = sentSubscribes.at(-1);
    assert.ok(notifRevReject);
    assert.ok((notifRevReject.data.thing1?.value.length ?? 0) > 0 && notifRevReject.data.thing1!.value.length <= 20);
    assert.ok((notifRevReject.data.thing2?.value.length ?? 0) > 0 && notifRevReject.data.thing2!.value.length <= 20);
    assert.doesNotMatch(`${notifRevReject.data.thing1!.value}${notifRevReject.data.thing2!.value}`, FORBIDDEN_SHIP_RE);

    const dashAfterRevReject = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, T0 + 4500);
    const rejView = dashAfterRevReject.packages.find((p) => p._id === pkgRevReject._id);
    assert.equal(rejView?.stockQcReviewStatus, "rejected");
    assert.deepEqual(rejView?.stockQcRejectPartTags, ["五官歪斜"]);
    assert.equal(rejView?.stockQcRejectReason, "五官歪斜");

    // 3) Admin arbitration flow on kept-stock: duplicate -> needs_admin -> admin reject -> retake -> admin approve
    const subDup = await submitFinishedWork(h.db, {
      packageId: pkgAdminFlow._id,
      weaverId: weaver._id,
      photoSlots: { frontOnScaleCard: "cloud://377/d-f.jpg", sidePlumpness: "cloud://377/d-s.jpg" },
      imageHashes: ["hash_377_dup_front", "h_377_d_s"],
      nowUtcMs: T0 + 5000,
    });
    assert.equal(subDup.duplicateFlagged, true);
    const dashNeedsAdmin = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, T0 + 5500);
    const naView = dashNeedsAdmin.packages.find((p) => p._id === pkgAdminFlow._id);
    assert.equal(naView?.stockQcReviewStatus, "needs_admin");
    assert.equal(naView?.photoManualCheck, true);

    await adminArbitratePhotoReview(h.db, {
      reviewId: subDup.reviewId!,
      adminUserId: "usr_admin",
      approve: false,
      rejectPartTags: ["瘪塌露棉"],
      rejectReason: "充棉偏少请调整重拍",
      notifyPort,
      nowUtcMs: T0 + 6000,
    });
    const notifAdminReject = sentSubscribes.at(-1);
    assert.ok(notifAdminReject);
    assert.doesNotMatch(`${notifAdminReject.data.thing1!.value}${notifAdminReject.data.thing2!.value}`, FORBIDDEN_SHIP_RE);

    const dashAdminReject = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, T0 + 6500);
    const adminRejView = dashAdminReject.packages.find((p) => p._id === pkgAdminFlow._id);
    assert.equal(adminRejView?.stockQcReviewStatus, "rejected");
    assert.equal(adminRejView?.photoManualCheck, undefined);
    assert.deepEqual(adminRejView?.stockQcRejectPartTags, ["瘪塌露棉"]);
    assert.equal(adminRejView?.stockQcRejectReason, "充棉偏少请调整重拍");

    const subRetake = await submitFinishedWork(h.db, {
      packageId: pkgAdminFlow._id,
      weaverId: weaver._id,
      photoSlots: { frontOnScaleCard: "cloud://377/d2-f.jpg", sidePlumpness: "cloud://377/d2-s.jpg" },
      imageHashes: ["h_377_d2_f", "h_377_d2_s"],
      nowUtcMs: T0 + 7000,
    });
    const dashRetake = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, T0 + 7500);
    const retakeView = dashRetake.packages.find((p) => p._id === pkgAdminFlow._id);
    assert.equal(retakeView?.stockQcReviewStatus, "pending");
    assert.equal(retakeView?.stockQcRejectReason, undefined);
    assert.equal(retakeView?.stockQcRejectPartTags, undefined);

    await adminArbitratePhotoReview(h.db, {
      reviewId: subRetake.reviewId!,
      adminUserId: "usr_admin",
      approve: true,
      notifyPort,
      nowUtcMs: T0 + 8000,
    });
    const notifAdminApprove = sentSubscribes.at(-1);
    assert.ok(notifAdminApprove);
    assert.equal(notifAdminApprove.page, "pages/work/index");
    assert.equal(notifAdminApprove.data.thing1?.value, "成品审核已通过，已入成品库");
    assert.equal(notifAdminApprove.data.thing2?.value, "后续有同款新单将优先直接复用");
    assert.doesNotMatch(`${notifAdminApprove.data.thing1!.value}${notifAdminApprove.data.thing2!.value}`, FORBIDDEN_SHIP_RE);

    // 4) Normal package approval keeps shipping subscribe message intact
    const subNorm = await submitFinishedWork(h.db, {
      packageId: pkgNormal._id,
      weaverId: weaver._id,
      photoSlots: { frontOnScaleCard: "cloud://377/n-f.jpg", sidePlumpness: "cloud://377/n-s.jpg" },
      imageHashes: ["h_377_n_f", "h_377_n_s"],
      nowUtcMs: T0 + 9000,
    });
    await submitReviewerDecision(h.db, {
      reviewId: subNorm.reviewId!,
      reviewerId: reviewer._id,
      verdict: "pass",
      dwellMs: 2500,
      notifyPort,
      nowUtcMs: T0 + 10_000,
    });
    const notifNorm = sentSubscribes.at(-1);
    assert.equal(notifNorm?.page, `pages/submit/index?packageId=${encodeURIComponent(pkgNormal._id)}`);
    assert.equal(notifNorm?.data.thing1?.value, "成品审核已通过，请装袋封签");

    // 5) recentCompletedStockQc 7-day window, net WEAVER_STOCK guard (F1), and max-10 cap without polluting active packages
    const nowCap = T0 + 10 * DAY_MS;
    for (let i = 0; i < 12; i++) {
      const ts = nowCap - (i + 1) * HOUR_MS;
      const p = mkPkg(`pkg_377_cap_${String(i).padStart(2, "0")}`, {
        assignedWeaverId: weaver._id,
        status: "cancelled_made",
        updatedAt: ts,
      });
      const r: PhotoReviewDoc = {
        _id: asPhotoReviewId(`rev_377_cap_${String(i).padStart(2, "0")}`),
        scene: "shipment_qc",
        targetId: p._id,
        weaverId: weaver._id,
        photoFileIds: ["f", "s"],
        imageHashes: [`hc_${i}`],
        duplicateFlag: false,
        isCalibrationSample: false,
        requiredVotes: 1,
        slaDeadlineAt: ts,
        voteCount: 1,
        status: "approved",
        version: 2,
        createdAt: ts - 1000,
        decidedAt: ts,
      };
      await putMany(h.db, [[COLLECTIONS.ORDER_PACKAGES, p], [COLLECTIONS.PHOTO_REVIEWS, r]]);
      await registerCancelledPackageToWeaverStock(h.db, p, ts);
    }
    // Non-restocked (0 units in WEAVER_STOCK) & clawed-back packages must NEVER appear in recentCompletedStockQc
    const nonRestockPkg = mkPkg("pkg_377_non_restock", { assignedWeaverId: weaver._id, status: "cancelled_made", updatedAt: nowCap - 10 * MINUTE_MS });
    const nonRestockRev: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_non_restock"), scene: "shipment_qc", targetId: nonRestockPkg._id, weaverId: weaver._id,
      photoFileIds: ["f", "s"], imageHashes: ["hc_nr"], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1,
      slaDeadlineAt: nowCap, voteCount: 1, status: "approved", version: 2, createdAt: nowCap - 15 * MINUTE_MS, decidedAt: nowCap - 10 * MINUTE_MS,
    };
    const clawedPkg = mkPkg("pkg_377_clawed", { assignedWeaverId: weaver._id, status: "cancelled_made", aftersaleState: "resolved", updatedAt: nowCap - 5 * MINUTE_MS });
    const clawedRev: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_clawed"), scene: "shipment_qc", targetId: clawedPkg._id, weaverId: weaver._id,
      photoFileIds: ["f", "s"], imageHashes: ["hc_cl"], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1,
      slaDeadlineAt: nowCap, voteCount: 1, status: "approved", version: 2, createdAt: nowCap - 15 * MINUTE_MS, decidedAt: nowCap - 5 * MINUTE_MS,
    };
    const oldTs = nowCap - 8 * DAY_MS;
    const oldPkg = mkPkg("pkg_377_cap_old", { assignedWeaverId: weaver._id, status: "cancelled_made", updatedAt: oldTs });
    const oldRev: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_cap_old"),
      scene: "shipment_qc",
      targetId: oldPkg._id,
      weaverId: weaver._id,
      photoFileIds: ["f", "s"],
      imageHashes: ["hc_old"],
      duplicateFlag: false,
      isCalibrationSample: false,
      requiredVotes: 1,
      slaDeadlineAt: oldTs,
      voteCount: 1,
      status: "approved",
      version: 2,
      createdAt: oldTs - 1000,
      decidedAt: oldTs,
    };
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, nonRestockPkg], [COLLECTIONS.PHOTO_REVIEWS, nonRestockRev],
      [COLLECTIONS.ORDER_PACKAGES, clawedPkg], [COLLECTIONS.PHOTO_REVIEWS, clawedRev],
      [COLLECTIONS.ORDER_PACKAGES, oldPkg], [COLLECTIONS.PHOTO_REVIEWS, oldRev],
    ]);
    await registerCancelledPackageToWeaverStock(h.db, clawedPkg, nowCap - 8 * MINUTE_MS);
    await reverseCancelledPackageWeaverStock(h.db, clawedPkg, nowCap - 5 * MINUTE_MS);
    await registerCancelledPackageToWeaverStock(h.db, oldPkg, oldTs);

    const dashCap = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, nowCap);
    assert.equal(dashCap.recentCompletedStockQc.length, 10, "recentCompletedStockQc must cap at 10 entries");
    assert.equal(dashCap.recentCompletedStockQc[0]?.packageId, "pkg_377_cap_00");
    assert.equal(dashCap.recentCompletedStockQc.at(-1)?.packageId, "pkg_377_cap_09");
    assert.equal(dashCap.recentCompletedStockQc.some((e) => e.packageId === "pkg_377_non_restock"), false, "non-restocked package with 0 WEAVER_STOCK must be excluded");
    assert.equal(dashCap.recentCompletedStockQc.some((e) => e.packageId === "pkg_377_clawed"), false, "clawed-back cancelled package must be excluded");
    assert.equal(dashCap.recentCompletedStockQc.some((e) => e.packageId === "pkg_377_cap_old"), false, "entries older than 7 days must be excluded");
    assert.equal(dashCap.packages.some((p) => p._id.startsWith("pkg_377_cap_")), false, "completed stock QC packages must not pollute active packages");

    // 6) Interrogate F2 & F3: refund-closed pre-cancel reviews never leak as rejected; unclosed pre-cancel review rejected after pendingStockQcAt surfaces as rejected
    const pkgRefundClosedDy = mkPkg("pkg_377_f2_dy", { assignedWeaverId: weaver._id, status: "cancelled_made", pendingStockQcAt: nowCap, reviewMode: "required" });
    const revRefundClosedDy: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_f2_dy"), scene: "shipment_qc", targetId: pkgRefundClosedDy._id, weaverId: weaver._id,
      photoFileIds: ["f", "s"], imageHashes: ["h_f2_dy"], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1,
      slaDeadlineAt: nowCap + 2 * HOUR_MS, voteCount: 0, status: "rejected", finalDecisionBy: "system_douyin_refund", rejectReason: "抖店退单取消",
      version: 2, createdAt: nowCap, decidedAt: nowCap,
    };
    const pkgRefundClosedMp = mkPkg("pkg_377_f2_mp", { assignedWeaverId: weaver._id, status: "cancelled_made", pendingStockQcAt: nowCap, reviewMode: "required" });
    const revRefundClosedMp: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_f2_mp"), scene: "shipment_qc", targetId: pkgRefundClosedMp._id, weaverId: weaver._id,
      photoFileIds: ["f", "s"], imageHashes: ["h_f2_mp"], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1,
      slaDeadlineAt: nowCap + 2 * HOUR_MS, voteCount: 0, status: "rejected", finalDecisionBy: "usr_admin", rejectReason: "买家退款取消订单",
      version: 2, createdAt: nowCap, decidedAt: nowCap,
    };
    const pkgCarriedOpen = mkPkg("pkg_377_f3_carried", { assignedWeaverId: weaver._id, status: "cancelled_made", pendingStockQcAt: nowCap, reviewMode: "required" });
    const revCarriedOpen: PhotoReviewDoc = {
      _id: asPhotoReviewId("rev_377_f3_carried"), scene: "shipment_qc", targetId: pkgCarriedOpen._id, weaverId: weaver._id,
      photoFileIds: ["f", "s"], imageHashes: ["h_f3_car"], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1,
      slaDeadlineAt: nowCap + 2 * HOUR_MS, voteCount: 0, status: "pending", version: 1, createdAt: nowCap - 2000,
    };
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, pkgRefundClosedDy], [COLLECTIONS.PHOTO_REVIEWS, revRefundClosedDy],
      [COLLECTIONS.ORDER_PACKAGES, pkgRefundClosedMp], [COLLECTIONS.PHOTO_REVIEWS, revRefundClosedMp],
      [COLLECTIONS.ORDER_PACKAGES, pkgCarriedOpen], [COLLECTIONS.PHOTO_REVIEWS, revCarriedOpen],
    ]);
    await submitReviewerDecision(h.db, {
      reviewId: revCarriedOpen._id, reviewerId: reviewer._id, verdict: "reject", partTags: ["五官歪斜"], dwellMs: 2500, notifyPort, nowUtcMs: nowCap + 2000,
    });
    const dashEdge = await h.weaver<WeaverDashboardResponse>("oid_w_377", "weaver.dashboard", {}, nowCap + 3000);
    const dyF2View = dashEdge.packages.find((p) => p._id === pkgRefundClosedDy._id);
    const mpF2View = dashEdge.packages.find((p) => p._id === pkgRefundClosedMp._id);
    const f3View = dashEdge.packages.find((p) => p._id === pkgCarriedOpen._id);
    assert.deepEqual([dyF2View?.stockQcReviewStatus, dyF2View?.stockQcRejectReason], [undefined, undefined]);
    assert.deepEqual([mpF2View?.stockQcReviewStatus, mpF2View?.stockQcRejectReason], [undefined, undefined]);
    assert.deepEqual([f3View?.stockQcReviewStatus, f3View?.stockQcRejectReason, f3View?.stockQcRejectPartTags], ["rejected", "五官歪斜", ["五官歪斜"]]);
  } finally {
    if (prevTmpl === undefined) delete process.env.WXTZ_WX_TMPL_QC_RESULT;
    else process.env.WXTZ_WX_TMPL_QC_RESULT = prevTmpl;
  }
});


import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  asAddressId,
  asBagStickerBatchId,
  asFen,
  asOrderId,
  asPackageId,
  asPatternId,
  asProductId,
  asRefundId,
  asSkuCode,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PatternDoc,
  type PaymentDoc,
  type RefundDoc,
  type ShipmentDoc,
  type StyleEnrollmentDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  REGISTERED_CLOUD_ACTIONS,
  bagStickerId,
  claimBuyerPassport,
  closeUnpaidOrderWithStockRelease,
  createCloudMainHandler,
  createMockExternalPorts,
  createMpBuyerOrder,
  dispatchCloudAction,
  dispatchOfferId,
  handleWxPaySuccessWebhook,
  listBuyerOrders,
  paymentId,
  reconcileStuckRefundingDocs,
  reconcileWeaverAccount,
  requestMpBuyerRefund,
  shipmentId,
  styleEnrollmentId,
  weaverStockId,
  type CloudBaseSdkLike,
  type DbAdapter,
} from "../index.ts";
import { createBuyerOrderWithPrepay } from "../services/buyerPortalService.ts";
import {
  T0,
  TEST_SECRET,
  createHarness,
  makeTcbDatabaseFromMemory,
  mkAddr,
  mkOrder,
  mkPattern,
  mkPkg,
  mkProduct,
  mkRefund,
  mkShipment,
  mkSticker,
  mkStock,
  mkStyle,
  onboardWeaver,
  patchDoc,
  putMany,
  seedBuyerWithAddr,
  seedCatalog,
  seedDoc,
} from "./_helpers.ts";

test("PR-10 #39a: buyer.claimPassport claims bag-card passport & buyer.listOrders projects double-blind province + 7-char weaverNo with zero PII leakage", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: h.now, products: true });
  assert.ok(
    (REGISTERED_CLOUD_ACTIONS as readonly string[]).includes("buyer.claimPassport"),
    "buyer.claimPassport must be registered in REGISTERED_CLOUD_ACTIONS",
  );
  assert.equal(REGISTERED_CLOUD_ACTIONS.length, 133, "Action count must advance from 132 to 133");

  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_w_p10_a",
    phone: "13800010001",
    weaverNo: "ZJ26101",
    province: "浙江省",
    city: "杭州市",
    realName: "张织女真名",
    creditScore: 120,
    setBankCard: true,
  });
  await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, wId, { completedOrderCount: 25, qcTier: "skip" });
  await h.admin("admin.generateBagStickers", {
    weaverId: wId,
    batchId: "B_P10",
    codes: ["ZJ26101-B261220-001", "ZJ26101-B261220-002", "ZJ26101-B261220-003"],
  });

  const { buyerId: bAId } = await seedBuyerWithAddr(h, "oid_b_p10_a", "13900010001", h.now);
  const addrA = asAddressId((await h.buyer<{ _id: string }>("oid_b_p10_a", "buyer.saveAddress", {
    contactName: "陈买家A", contactPhone: "13900010001", province: "广东省", city: "深圳市", district: "南山区", detail: "南山大道88号", isDefault: true,
  }, h.now))._id);
  await seedBuyerWithAddr(h, "oid_b_p10_b", "13900010002", h.now);

  const created = await h.buyer("oid_b_p10_a", "buyer.createOrder", {
    productId: "prod_mto_01",
    receiverAddrId: addrA,
    qty: 1,
  }, h.now + 100);
  const paid = await h.internal("webhook.wxpay", {
    orderId: created.order._id,
    wxTransactionId: "WX_P10_A1",
  }, h.now + 200);
  await h.cron("cron.dispatchTick", {}, h.now + 300);
  await h.weaver("oid_w_p10_a", "weaver.respondOffer", { packageId: paid.packageId, decision: "accept" }, h.now + 400);
  const subRes = await h.weaver<{ nextStatus: string; reviewId?: string }>("oid_w_p10_a", "weaver.submitFinishedWork", {
    packageId: paid.packageId,
    photoSlots: { frontOnScaleCard: "front_p10", sidePlumpness: "side_p10" },
    imageHashes: ["h_p10_a", "h_p10_b"],
    bagStickerCode: "ZJ26101-B261220-001",
    sealedPhotoFileId: "seal_p10",
    pickupWindow: "14:00-16:00",
  }, h.now + 500);
  if (subRes.nextStatus === "photo_review" && subRes.reviewId) {
    await h.admin("admin.arbitratePhotoReview", { reviewId: subRes.reviewId, approve: true }, h.now + 520);
  }
  const curPkgSt = (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paid.packageId)))?.status;
  if (curPkgSt === "awaiting_seal") {
    await h.weaver("oid_w_p10_a", "weaver.sealAndSubmit", {
      packageId: paid.packageId,
      bagStickerCode: "ZJ26101-B261220-001",
      sealedPhotoFileId: "seal_p10",
      pickupWindow: "14:00-16:00",
    }, h.now + 550);
  }
  await h.internal("webhook.kuaidi100", {
    packageId: paid.packageId,
    state: "picked_up",
    trackingNo: "ZT_P10_0001",
    carrierCode: "zhongtong",
  }, h.now + 600);

  const listRes = await h.buyer<{ orders: Array<Record<string, unknown>> }>("oid_b_p10_a", "buyer.listOrders", {}, h.now + 700);
  assert.equal(listRes.orders.length, 1);
  const firstOrd = listRes.orders[0]!;
  assert.equal(firstOrd.weaverProvince, "浙江");
  assert.equal(firstOrd.weaverShortCode, "ZJ26101");
  assert.equal(firstOrd.weaverDisplayLabel, "浙江 · ZJ26101");

  const listJson = JSON.stringify(listRes);
  for (const forbidden of ["杭州", "余杭", "良渚", "张织女真名", "13800010001", String(wId)]) {
    assert.ok(!listJson.includes(forbidden), `buyer.listOrders must NOT leak weaver PII (${forbidden})`);
  }

  // First passport claim by owning buyer
  const claim1 = await h.buyer<Record<string, unknown>>("oid_b_p10_a", "buyer.claimPassport", {
    bagQrCode: "ZJ26101-B261220-001",
  }, h.now + 800);
  assert.equal(claim1.bagQrCode, "ZJ26101-B261220-001");
  assert.equal(claim1.packageId, paid.packageId);
  assert.equal(claim1.alreadyClaimed, false);
  assert.equal(claim1.weaverProvince, "浙江");
  assert.equal(claim1.weaverShortCode, "ZJ26101");
  assert.equal(claim1.weaverDisplayLabel, "浙江 · ZJ26101");
  assert.equal(claim1.canRepeatOrder, true);
  assert.ok(Array.isArray(claim1.items) && claim1.items.length === 1);

  const claimJson = JSON.stringify(claim1);
  for (const forbidden of ["杭州", "余杭", "良渚", "张织女真名", "13800010001", String(wId)]) {
    assert.ok(!claimJson.includes(forbidden), `buyer.claimPassport must NOT leak weaver PII (${forbidden})`);
  }

  // Idempotent re-claim via full QR URL format
  const claim2 = await h.buyer<Record<string, unknown>>("oid_b_p10_a", "buyer.claimPassport", {
    bagQrCode: "https://wxtz.example/passport?code=ZJ26101-B261220-001",
  }, h.now + 900);
  assert.equal(claim2.alreadyClaimed, true);
  assert.equal(claim2.claimedAt, claim1.claimedAt);

  // Another buyer cannot claim buyer A's MP passport
  const hijackErr = await h.buyerErr("oid_b_p10_b", "buyer.claimPassport", {
    bagQrCode: "ZJ26101-B261220-001",
  }, h.now + 950);
  assert.equal(hijackErr.code, ERROR_CODES.FORBIDDEN);

  // Unused bag sticker cannot be claimed
  const unusedErr = await h.buyerErr("oid_b_p10_a", "buyer.claimPassport", {
    bagQrCode: "ZJ26101-B261220-003",
  }, h.now + 960);
  assert.equal(unusedErr.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  // Douyin package (no buyerUserId initially) can be claimed once by buyer B, then locked to buyer B
  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_pass_1", {
      channel: "douyin_online",
      poolTarget: "live",
      orderIds: ["ord_dy_pass_1"],
      externalOrderIds: ["DY_PASS_001"],
      assignedWeaverId: wId,
      bagQrCode: "ZJ26101-B261220-002",
      status: "shipped",
      shippedAt: h.now + 600,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_dy_pass_1", {
      fulfillMode: "douyin_online",
      status: "in_transit",
      trackingNo: "ZT_DY_PASS_001",
      pickedUpAt: h.now + 600,
    })],
  ]);
  await patchDoc<BagStickerDoc>(h.db, COLLECTIONS.BAG_STICKERS, bagStickerId("ZJ26101-B261220-002"), {
    status: "bound",
    boundPackageId: asPackageId("pkg_dy_pass_1"),
    boundAt: h.now + 550,
  });

  const dyClaim = await h.buyer<Record<string, unknown>>("oid_b_p10_b", "buyer.claimPassport", {
    bagQrCode: "ZJ26101-B261220-002",
  }, h.now + 1000);
  assert.equal(dyClaim.alreadyClaimed, false);
  assert.equal(dyClaim.weaverDisplayLabel, "浙江 · ZJ26101");

  const dyHijack = await h.buyerErr("oid_b_p10_a", "buyer.claimPassport", {
    bagQrCode: "ZJ26101-B261220-002",
  }, h.now + 1050);
  assert.equal(dyHijack.code, ERROR_CODES.FORBIDDEN);
  assert.equal(
    (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(paid.packageId)))?.passportClaimedByUserId,
    bAId,
  );
});

test("PR-10 #39b: preferredWeaverShortCode resolves preferredWeaverId, isolates mergeKey, dispatches with matchTier='repeat', and falls back cleanly", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.db.put(COLLECTIONS.STYLES, mkStyle("TZ-ENROLL-01", { requiresEnrollment: true, standardMin: 90 }));
  await h.db.put(COLLECTIONS.PRODUCTS, mkProduct("prod_enroll_01", { skuCode: "TZ-ENROLL-01", saleType: "made_to_order", priceFen: asFen(9900) }));

  const { userId: wPref } = await onboardWeaver(h, {
    openid: "oid_w_pref",
    phone: "13800020001",
    weaverNo: "JS26102",
    province: "江苏省",
    city: "苏州市",
    creditScore: 95,
  });
  const { userId: wLocal } = await onboardWeaver(h, {
    openid: "oid_w_local",
    phone: "13800020002",
    weaverNo: "ZJ26103",
    province: "浙江省",
    city: "杭州市",
    creditScore: 105,
  });

  await seedBuyerWithAddr(h, "oid_b_rep_1", "13900020001", h.now);
  const buyerAddrId = asAddressId((await h.buyer<{ _id: string }>("oid_b_rep_1", "buyer.saveAddress", {
    contactName: "复购买家", contactPhone: "13900020001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "西湖大道18号", isDefault: true,
  }, h.now))._id);

  // 1) Order WITH preferredWeaverShortCode="JS26102" vs order WITHOUT preferredWeaverShortCode
  const prefOrd = await h.buyer("oid_b_rep_1", "buyer.createOrder", {
    productId: "prod_mto_01",
    receiverAddrId: buyerAddrId,
    qty: 1,
    preferredWeaverShortCode: "JS26102",
  }, h.now + 100);
  const plainOrd = await h.buyer("oid_b_rep_1", "buyer.createOrder", {
    productId: "prod_mto_01",
    receiverAddrId: buyerAddrId,
    qty: 1,
  }, h.now + 110);

  const prefPay = await h.internal("webhook.wxpay", { orderId: prefOrd.order._id, wxTransactionId: "WX_REP_1" }, h.now + 200);
  const plainPay = await h.internal("webhook.wxpay", { orderId: plainOrd.order._id, wxTransactionId: "WX_REP_2" }, h.now + 210);

  const prefPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(prefPay.packageId));
  const plainPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(plainPay.packageId));
  assert.equal(prefPkg?.preferredWeaverId, wPref);
  assert.equal(plainPkg?.preferredWeaverId, undefined);
  assert.ok(prefPkg?.mergeKey, "Preferred-weaver package must carry mergeKey");
  assert.notEqual(prefPkg?.mergeKey, plainPkg?.mergeKey, "Preferred-weaver order mergeKey must be isolated from non-preferred order");

  await h.cron("cron.dispatchTick", {}, h.now + 300);
  const prefPkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(prefPay.packageId));
  const prefOffer = await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(prefPay.packageId, 1));
  assert.equal(prefPkgAfter?.assignedWeaverId, wPref, "Repeat weaver must beat same-province weaver when eligible");
  assert.equal(prefOffer?.matchTier, "repeat");

  // Clean up plainPkg & prefPkg via pre-dispatch refund so offers & packages close cleanly
  await h.buyer("oid_b_rep_1", "buyer.requestRefund", { orderId: prefOrd.order._id, reason: "cleanup" }, h.now + 350);
  await h.buyer("oid_b_rep_1", "buyer.requestRefund", { orderId: plainOrd.order._id, reason: "cleanup" }, h.now + 360);

  // 2a) Fallback when preferred weaver is NOT accepting orders
  await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, wPref, { acceptingOrders: false });
  const fb1Ord = await h.buyer("oid_b_rep_1", "buyer.createOrder", {
    productId: "prod_mto_01",
    receiverAddrId: buyerAddrId,
    qty: 1,
    preferredWeaverShortCode: "JS26102",
  }, h.now + 400);
  const fb1Pay = await h.internal("webhook.wxpay", { orderId: fb1Ord.order._id, wxTransactionId: "WX_FB_1" }, h.now + 410);
  await h.cron("cron.dispatchTick", {}, h.now + 420);
  const fb1Offer = await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(fb1Pay.packageId, 1));
  assert.equal(fb1Offer?.weaverId, wLocal, "Must fall back to local weaver when preferred weaver is not accepting orders");
  assert.equal(fb1Offer?.matchTier, "same_province");
  await h.buyer("oid_b_rep_1", "buyer.requestRefund", { orderId: fb1Ord.order._id, reason: "cleanup" }, h.now + 430);

  // 2b) Fallback when preferred weaver is NOT certified for enrollment-required SKU
  await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, wPref, { acceptingOrders: true });
  await h.db.put<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, {
    _id: styleEnrollmentId("TZ-ENROLL-01", wLocal),
    skuCode: asSkuCode("TZ-ENROLL-01"),
    weaverId: wLocal,
    creatorUserId: "usr_admin",
    status: "certified",
    certifiedBy: "usr_admin",
    certifiedAt: h.now,
    createdAt: h.now,
  });
  const fb2Ord = await h.buyer("oid_b_rep_1", "buyer.createOrder", {
    productId: "prod_enroll_01",
    receiverAddrId: buyerAddrId,
    qty: 1,
    preferredWeaverShortCode: "JS26102",
  }, h.now + 500);
  const fb2Pay = await h.internal("webhook.wxpay", { orderId: fb2Ord.order._id, wxTransactionId: "WX_FB_2" }, h.now + 510);
  await h.cron("cron.dispatchTick", {}, h.now + 520);
  const fb2Offer = await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(fb2Pay.packageId, 1));
  assert.equal(fb2Offer?.weaverId, wLocal, "Must fall back when preferred weaver is not certified for SKU");
  assert.equal(fb2Offer?.matchTier, "same_province");
  await h.buyer("oid_b_rep_1", "buyer.requestRefund", { orderId: fb2Ord.order._id, reason: "cleanup" }, h.now + 530);

  // 2c) Fallback when preferred weaver is at capacity
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cap_fill", {
    assignedWeaverId: wPref,
    status: "making",
    queueSeq: 1,
    totalMin: 2000,
  }));
  const fb3Ord = await h.buyer("oid_b_rep_1", "buyer.createOrder", {
    productId: "prod_mto_01",
    receiverAddrId: buyerAddrId,
    qty: 1,
    preferredWeaverShortCode: "JS26102",
  }, h.now + 600);
  const fb3Pay = await h.internal("webhook.wxpay", { orderId: fb3Ord.order._id, wxTransactionId: "WX_FB_3" }, h.now + 610);
  await h.cron("cron.dispatchTick", {}, h.now + 620);
  const fb3Offer = await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(fb3Pay.packageId, 1));
  assert.equal(fb3Offer?.weaverId, wLocal, "Must fall back when preferred weaver is at capacity");
  assert.equal(fb3Offer?.matchTier, "same_province");
  await h.buyer("oid_b_rep_1", "buyer.requestRefund", { orderId: fb3Ord.order._id, reason: "cleanup" }, h.now + 630);
  await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_cap_fill"), { status: "cancelled_made", queueSeq: undefined });

  // 2d) Fallback when preferred weaver is blocked by anti-self (buyer shares phone with wPref)
  await seedBuyerWithAddr(h, "oid_b_antiself", "13800020001", h.now);
  const selfBuyerAddr = asAddressId((await h.buyer<{ _id: string }>("oid_b_antiself", "buyer.saveAddress", {
    contactName: "同号买家", contactPhone: "13800020001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路100号", isDefault: true,
  }, h.now))._id);
  const fb4Ord = await h.buyer("oid_b_antiself", "buyer.createOrder", {
    productId: "prod_mto_01",
    receiverAddrId: selfBuyerAddr,
    qty: 1,
    preferredWeaverShortCode: "JS26102",
  }, h.now + 700);
  const fb4Pay = await h.internal("webhook.wxpay", { orderId: fb4Ord.order._id, wxTransactionId: "WX_FB_4" }, h.now + 710);
  await h.cron("cron.dispatchTick", {}, h.now + 720);
  const fb4Offer = await h.db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(fb4Pay.packageId, 1));
  assert.equal(fb4Offer?.weaverId, wLocal, "Must fall back when preferred weaver is blocked by anti-self");
  assert.equal(fb4Offer?.matchTier, "same_province");
});

test("PR-10 #41: buyer refund on shipped package routes to in_transit_intercept (0 EXP_LOSS_COMP) while admin.recordPackageLogisticsLoss still works", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_w_p41",
    phone: "13800030001",
    weaverNo: "ZJ26105",
    creditScore: 110,
    setBankCard: true,
  });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_b_p41", "13900030001");

  // Seed 2 shipped MP packages
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_p41_int", { buyerUserId: buyerId, totalPaidFen: asFen(7900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p41_int", {
      orderIds: ["ord_p41_int"], buyerUserId: buyerId, assignedWeaverId: wId, status: "shipped", shippedAt: h.now - DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p41_int", { status: "in_transit", trackingNo: "ZT_P41_INT_1", pickedUpAt: h.now - DAY_MS })],
    [COLLECTIONS.ORDERS, mkOrder("ord_p41_loss", { buyerUserId: buyerId, totalPaidFen: asFen(7900), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p41_loss", {
      orderIds: ["ord_p41_loss"], buyerUserId: buyerId, assignedWeaverId: wId, status: "shipped", shippedAt: h.now - DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p41_loss", { status: "in_transit", trackingNo: "ZT_P41_LOSS_1", pickedUpAt: h.now - DAY_MS })],
  ]);

  // Buyer attempting explicit trigger="logistics_loss" is rejected via API & service
  const apiLossErr = await h.buyerErr("oid_b_p41", "buyer.requestRefund", {
    orderId: "ord_p41_int",
    reason: "快递丢了",
    trigger: "logistics_loss",
  }, h.now + 100);
  assert.ok(
    apiLossErr.code === ERROR_CODES.VALIDATION_ERROR || apiLossErr.code === ERROR_CODES.INVALID_STATE_TRANSITION,
    `Buyer logistics_loss must be rejected, got ${apiLossErr.code}`,
  );
  await assert.rejects(
    () => requestMpBuyerRefund(h.db, {
      orderId: "ord_p41_int",
      buyerUserId: buyerId,
      reason: "直接调服务冒充丢件",
      // @ts-expect-error PR-16a: logistics_loss is rejected at compile time
      trigger: "logistics_loss",
      nowUtcMs: h.now + 110,
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // Normal buyer refund on shipped package routes to in_transit_intercept
  const interceptRef = await h.buyer<Record<string, unknown>>("oid_b_p41", "buyer.requestRefund", {
    orderId: "ord_p41_int",
    reason: "不想要了申请在途拦截",
  }, h.now + 200);
  assert.equal(interceptRef.trigger, "in_transit_intercept");
  assert.equal(interceptRef.status, "pending_review");
  assert.equal("weaverCraftPolicy" in interceptRef, false);
  assert.notEqual((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, interceptRef._id as RefundDoc["_id"]))?.weaverCraftPolicy, "keep_paid");
  assert.equal(
    (await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p41_int")))?.aftersaleState,
    "in_transit_intercept",
  );

  // Admin approves the in_transit_intercept refund: 0 EXP_LOSS_COMP, 0 full weaver loss payout, station status ready
  const approvedInt = await h.admin<RefundDoc>("admin.resolveRefund", {
    refundId: interceptRef._id,
    approve: true,
  }, h.now + 300);
  assert.equal(approvedInt.status, "succeeded");
  assert.equal(approvedInt.trigger, "in_transit_intercept");
  assert.equal(approvedInt.returnStationStatus, "received_at_station");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p41_int")))?.status, "cancelled_made");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_p41_int")))?.status, "cancelled");

  const ledgerBeforeLoss = await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true);
  assert.equal(
    ledgerBeforeLoss.filter((e) => e.lines.some((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP)).length,
    0,
    "in_transit_intercept refund must produce ZERO EXP_LOSS_COMP ledger entries",
  );
  assert.equal((await reconcileWeaverAccount(h.db, wId)).computed.payableBalanceFen, 0);

  // Admin-verified courier loss via admin.recordPackageLogisticsLoss still books EXP_LOSS_COMP and pays weaver craft fee
  const lossRef = await h.admin<RefundDoc>("admin.recordPackageLogisticsLoss", {
    packageId: "pkg_p41_loss",
    reason: "快递公司确认在途遗失",
  }, h.now + 400);
  assert.equal(lossRef.trigger, "logistics_loss");
  assert.equal(lossRef.status, "succeeded");
  const ledgerAfterLoss = await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true);
  assert.equal(
    ledgerAfterLoss.filter((e) => e.lines.some((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP)).length,
    1,
    "admin.recordPackageLogisticsLoss must book EXP_LOSS_COMP",
  );
  assert.ok((await reconcileWeaverAccount(h.db, wId)).computed.payableBalanceFen > 0);
});

test("PR-10 #34: pattern media uses maxAge=300 temp URLs, strips all cloud:// IDs, returns urlExpiresAt, and mp-weaver pattern page re-verifies onShow & expiry", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const fakeTcbDb = makeTcbDatabaseFromMemory(db);
  const capturedCalls: Array<Array<string | { fileID: string; maxAge?: number }>> = [];
  const fakeWxCloud: CloudBaseSdkLike = {
    DYNAMIC_CURRENT_ENV: "wxtz-p34-test",
    init() {},
    database: () => fakeTcbDb,
    getWXContext: () => ({ OPENID: "oid_w_p34", APPID: "wx_weaver_app" }),
    async getTempFileURL({ fileList }) {
      capturedCalls.push([...fileList]);
      return {
        fileList: fileList.map((entry) => {
          const fid = typeof entry === "string" ? entry : entry.fileID;
          const maxAge = typeof entry === "string" ? undefined : entry.maxAge;
          const safePath = fid.replace(/^cloud:\/\//, "");
          return {
            fileID: fid,
            tempFileURL: `https://cdn.tcb-temp.example/${safePath}?maxAge=${maxAge ?? 0}`,
          };
        }),
      };
    },
  };

  const main = createCloudMainHandler({
    wxCloud: fakeWxCloud,
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: TEST_SECRET,
    appByAppId: { wx_weaver_app: "mp-weaver" },
  });

  await seedCatalog(db, { now: T0, products: false });
  await db.put<PatternDoc>(COLLECTIONS.PATTERNS, mkPattern("pat_sasa_01", "TZ-SASA-01", {
    parts: [
      {
        partName: "头部",
        steps: [
          { rowNo: 1, text: "R1: 环形起针 6X", imageFileId: "cloud://prod-env/patterns/sasa_r1.png" },
          { rowNo: 2, text: "R2: 6V = 12X", imageFileId: "cloud://prod-env/patterns/sasa_r2.png" },
        ],
      },
    ],
  }));
  await db.put<UserDoc>(COLLECTIONS.USERS, {
    _id: "usr_w_p34" as UserDoc["_id"],
    weaverOpenid: "oid_w_p34",
    phone: "13800040001",
    roles: ["weaver"],
    tags: [],
    verifyLevel: "full",
    weaverNo: "ZJ26108",
    funnelStage: "approved",
    acceptingOrders: true,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 240,
    speedFactor: 1,
    stockQuota: {},
    creditScore: 100,
    consecutiveTimeouts: 0,
    createdAt: T0,
    updatedAt: T0,
  });
  await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p34_head", {
    assignedWeaverId: "usr_w_p34",
    status: "making",
    queueSeq: 1,
  }));

  const beforeCall = Date.now();
  const res = await main({ action: "weaver.getHeadPattern", app: "mp-weaver", payload: { packageId: "pkg_p34_head" } });
  const afterCall = Date.now();
  assert.equal(res.ok, true);
  if (!res.ok) throw new Error("unreachable");
  const data = res.data as { pattern: PatternDoc; patterns: PatternDoc[]; watermarkText: string; urlExpiresAt: number };

  assert.equal(capturedCalls.length, 1, "getTempFileURL must be called once for pattern media");
  assert.deepEqual(capturedCalls[0], [
    { fileID: "cloud://prod-env/patterns/sasa_r1.png", maxAge: 300 },
    { fileID: "cloud://prod-env/patterns/sasa_r2.png", maxAge: 300 },
  ]);
  assert.ok(
    data.urlExpiresAt >= beforeCall + 5 * MINUTE_MS && data.urlExpiresAt <= afterCall + 5 * MINUTE_MS,
    `urlExpiresAt must be now + 300_000, got ${data.urlExpiresAt}`,
  );
  assert.ok(!JSON.stringify(data).includes("cloud://"), "weaver.getHeadPattern response must contain ZERO cloud:// IDs");
  assert.equal(data.pattern.parts[0]!.steps[0]!.imageFileId, undefined);
  assert.equal(
    (data.pattern.parts[0]!.steps[0]! as { imageUrl?: string }).imageUrl,
    "https://cdn.tcb-temp.example/prod-env/patterns/sasa_r1.png?maxAge=300",
  );

  // Aftersale freeze immediately blocks re-check
  await patchDoc<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p34_head"), {
    aftersaleState: "pending_review",
  });
  const frozenRes = await main({ action: "weaver.getHeadPattern", app: "mp-weaver", payload: { packageId: "pkg_p34_head" } });
  assert.equal(frozenRes.ok, false);
  if (frozenRes.ok) throw new Error("unreachable");
  assert.equal(frozenRes.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  // Test mp-weaver/pages/pattern/index.ts onShow & expired-step re-verification in Page harness
  await patchDoc<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p34_head"), {
    aftersaleState: undefined,
  });
  const prevGlobal = globalThis as Record<string, unknown>;
  const savedPage = prevGlobal.Page, savedGetApp = prevGlobal.getApp, savedWx = prevGlobal.wx;
  let capturedPageDef: Record<string, unknown> | null = null;
  let cloudCallCount = 0;
  let mockNow = T0 + 10_000;
  registerHooks({
    resolve(spec, ctx, next) {
      const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
        ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
        : "";
      return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
    },
  });
  try {
    prevGlobal.Page = (def: Record<string, unknown>) => { capturedPageDef = def; };
    prevGlobal.getApp = () => ({ globalData: { localDev: { enabled: false } } });
    prevGlobal.wx = {
      setKeepScreenOn() {},
      setVisualEffectOnCapture() {},
      vibrateShort() {},
      showToast() {},
      cloud: {
        callFunction: async ({ data: reqData }: { data: { action: string; app: "mp-weaver"; payload: Record<string, unknown> } }) => {
          cloudCallCount++;
          return {
            result: await dispatchCloudAction({
              db,
              ports,
              app: reqData.app,
              openid: "oid_w_p34",
              adminJwtSecret: TEST_SECRET,
              nowUtcMs: mockNow,
              resolveMediaUrls: async (ids, opts) => Object.fromEntries(ids.map((id) => [id, `https://cdn.test/${id.replace(/^cloud:\/\//, "")}?maxAge=${opts?.maxAge ?? 0}`])),
            }, reqData.action, reqData.payload),
          };
        },
      },
    };
    const modPath = new URL("../../../mp-weaver/pages/pattern/index.ts", import.meta.url).href + `?t=${Date.now()}`;
    await import(modPath);
    const pageDef = capturedPageDef as Record<string, unknown> | null;
    assert.ok(pageDef, "Page() must register pattern page");
    const pageInst: Record<string, unknown> = {
      ...pageDef,
      data: structuredClone((pageDef as { data: Record<string, unknown> }).data),
      setData(patch: Record<string, unknown>) {
        Object.assign(this.data as Record<string, unknown>, patch);
      },
    };
    (pageInst.onLoad as (q: Record<string, string>) => void)({ packageId: "pkg_p34_head" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cloudCallCount, 1);
    assert.equal((pageInst.data as { loadError: string }).loadError, "");
    assert.ok((pageInst.data as { currStep: unknown }).currStep, "Pattern step should be loaded");

    // Step delta after urlExpiresAt triggers re-verification
    const origDateNow = Date.now;
    try {
      Date.now = () => mockNow + 301_000;
      (pageInst.onStepDelta as (e: { currentTarget: { dataset: { delta: number } } }) => void)({ currentTarget: { dataset: { delta: 1 } } });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(cloudCallCount, 2, "Navigating step past urlExpiresAt must re-verify via weaver.getHeadPattern");
      assert.equal((pageInst.data as { stepIdx: number }).stepIdx, 1);

      // Freeze package, then trigger onShow -> must re-verify and lock immediately
      await patchDoc<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p34_head"), {
        aftersaleState: "pending_review",
      });
      (pageInst.onShow as () => void)();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(cloudCallCount, 3, "onShow must re-verify via weaver.getHeadPattern");
      assert.ok((pageInst.data as { loadError: string }).loadError.length > 0, "Frozen package must immediately lock pattern screen with loadError");
      assert.equal((pageInst.data as { currStep: unknown }).currStep, null, "Frozen package must clear currStep");
    } finally {
      Date.now = origDateNow;
    }
  } finally {
    prevGlobal.Page = savedPage;
    prevGlobal.getApp = savedGetApp;
    prevGlobal.wx = savedWx;
  }
});

test("PR-16b.1: Douyin orders, packages, and refunds never trigger WeChat-exclusive orchestration (wxpay webhook, prepay, refund, confirmReceipt, stuck refund reconcile)", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_w_pr16b_iso",
    phone: "13800050001",
    weaverNo: "ZJ26161",
    creditScore: 110,
    setBankCard: true,
  });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_pr16b_iso", "13900050001", h.now);

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_dy_unpaid_16b", { channel: "douyin_online", buyerUserId: buyerId, status: "unpaid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDERS, mkOrder("ord_dy_paid_16b", { channel: "douyin_online", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_16b", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_dy_paid_16b"], externalOrderIds: ["DY_ISO_16B_1"],
      buyerUserId: buyerId, assignedWeaverId: wId, status: "shipped", shippedAt: h.now - DAY_MS,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_dy_16b", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_DY_16B_1", pickedUpAt: h.now - DAY_MS })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_dy_stuck_16b", "ord_dy_paid_16b", "pkg_dy_16b", {
      channel: "douyin_online", status: "refunding", createdAt: h.now - 20 * MINUTE_MS,
    })],
    [COLLECTIONS.ORDERS, mkOrder("ord_mp_mismatch_16b", { channel: "mp_wechat", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_dy_mismatch_16b", {
      channel: "douyin_online", poolTarget: "live", orderIds: ["ord_mp_mismatch_16b"], buyerUserId: buyerId, assignedWeaverId: wId, status: "making",
    })],
  ]);

  for (const dyOrdId of ["ord_dy_unpaid_16b", "ord_dy_paid_16b"]) {
    await assert.rejects(
      () => handleWxPaySuccessWebhook(h.db, { orderId: dyOrdId, wxTransactionId: `WX_DY_${dyOrdId}`, nowUtcMs: h.now + 100 }),
      (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
    );
  }
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_dy_unpaid_16b")))?.status, "unpaid");
  assert.equal(await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_mp_ord_dy_unpaid_16b")), null);
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "mp_pay")).length, 0);

  let prepayCalls = 0;
  await assert.rejects(
    () => createBuyerOrderWithPrepay(
      h.db,
      {
        createJsapiPrepay: async () => {
          prepayCalls++;
          return { prepayId: "should_not_run", payParams: {} };
        },
      },
      {
        buyerUserId: buyerId,
        buyerOpenid: "oid_b_pr16b_iso",
        productId: "prod_mto_01",
        receiverAddrId: addrId,
        qty: 1,
        nowUtcMs: h.now + 150,
        createOrder: async () => ({
          reused: false,
          timeExpireIso: new Date(h.now + 15 * MINUTE_MS).toISOString(),
          order: { _id: "ord_dy_unpaid_16b", channel: "douyin_online" as const, skuCode: "TZ-SASA-01", createdAt: h.now },
          payment: { _id: paymentId("ord_dy_unpaid_16b"), mchId: "MCH_1", outTradeNo: "WXTZ_DY", amountFen: asFen(5800), status: "init" as const },
        }),
      },
    ),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.equal(prepayCalls, 0, "Douyin order must NEVER call WeChat JSAPI prepay");

  let wxRefundCalls = 0;
  let cancelPickupCalls = 0;
  for (const oid of ["ord_dy_paid_16b", "ord_mp_mismatch_16b"]) {
    await assert.rejects(
      () => requestMpBuyerRefund(h.db, {
        orderId: oid,
        buyerUserId: buyerId,
        reason: "跨渠道退单测试",
        paymentPort: { initiateRefund: async () => { wxRefundCalls++; return { wxRefundId: "NO", status: "SUCCESS" }; } },
        logisticsPort: { cancelPickup: async () => { cancelPickupCalls++; } },
        nowUtcMs: h.now + 200,
      }),
      (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.VALIDATION_ERROR,
    );
  }
  assert.equal(wxRefundCalls, 0);
  assert.equal(cancelPickupCalls, 0);

  const confirmErr = await h.buyerErr("oid_b_pr16b_iso", "buyer.confirmReceipt", { packageId: "pkg_dy_16b" }, h.now + 250);
  assert.equal(confirmErr.code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_dy_16b")))?.status, "shipped");

  const buyerList = await h.buyer<{ orders: Array<{ order: { _id: string; channel?: string } }> }>("oid_b_pr16b_iso", "buyer.listOrders", {}, h.now + 260);
  assert.ok(buyerList.orders.every((item) => item.order.channel === "mp_wechat"), "buyer.listOrders must exclude Douyin orders");

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_mp_stuck_16b", { channel: "mp_wechat", buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mp_stuck_16b", {
      channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_mp_stuck_16b"], buyerUserId: buyerId, assignedWeaverId: wId, status: "cancelled_made",
    })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_mp_stuck_16b", "ord_mp_stuck_16b", "pkg_mp_stuck_16b", {
      channel: "mp_wechat", trigger: "buyer_in_making", status: "refunding", createdAt: h.now - 20 * MINUTE_MS,
    })],
  ]);
  const recRes = await reconcileStuckRefundingDocs(h.db, {
    initiateRefund: async () => ({ wxRefundId: "WX_REC_16B", status: "SUCCESS" }),
    queryRefund: async () => ({ wxRefundId: "WX_REC_16B", status: "SUCCESS" }),
  }, h.now + 300);
  assert.equal(recRes.checked, 1);
  assert.equal(recRes.completed, 1);
  assert.deepEqual(recRes.processedIds, ["ref_mp_stuck_16b"]);
  assert.equal(recRes.errors.length, 0);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_dy_stuck_16b")))?.status, "refunding");
  assert.equal((await h.db.find(COLLECTIONS.NOTIFICATIONS, (n) => (n as { scene?: string }).scene === "wx_refund_reconcile_error")).length, 0);
});

test("PR-16b.2: passport TOCTOU/split-owner guards, concurrent refund/pickup CAS, closed-order reopen cleanup, tx.insert idempotency rollback, and post-prepay CAS", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: wId } = await onboardWeaver(h, {
    openid: "oid_w_pr16b_2",
    phone: "13800050002",
    weaverNo: "ZJ26162",
    creditScore: 110,
    setBankCard: true,
  });
  const { userId: wId2 } = await onboardWeaver(h, {
    openid: "oid_w_pr16b_2b",
    phone: "13800050009",
    weaverNo: "ZJ26169",
    creditScore: 110,
    setBankCard: true,
  });
  const { buyerId: bAId, addrId: addrA } = await seedBuyerWithAddr(h, "oid_b_pr16b_2a", "13900050002", h.now);
  const { buyerId: bBId } = await seedBuyerWithAddr(h, "oid_b_pr16b_2b", "13900050003", h.now);

  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_split_pass_16b", {
      channel: "douyin_online", poolTarget: "live", assignedWeaverId: wId, bagQrCode: "ZJ26162-B261220-001",
      status: "shipped", shippedAt: h.now, passportClaimedByUserId: bBId, passportClaimedAt: h.now,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_split_pass_16b", { fulfillMode: "douyin_online", status: "in_transit", trackingNo: "ZT_SPLIT_16B", pickedUpAt: h.now })],
    [COLLECTIONS.BAG_STICKERS, mkSticker("ZJ26162-B261220-001", wId, {
      status: "bound", boundPackageId: asPackageId("pkg_split_pass_16b"), boundAt: h.now,
      passportClaimedByUserId: bAId, passportClaimedAt: h.now,
    })],
  ]);
  await assert.rejects(
    () => claimBuyerPassport(h.db, { buyerUserId: bAId, bagQrCode: "ZJ26162-B261220-001", nowUtcMs: h.now + 100 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.FORBIDDEN,
  );

  await putMany(h.db, [
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_toctou_pass_16b", {
      channel: "mp_wechat", poolTarget: "mp", buyerUserId: bAId, assignedWeaverId: wId,
      bagQrCode: "ZJ26162-B261220-002", status: "shipped", shippedAt: h.now,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_toctou_pass_16b", { status: "in_transit", trackingNo: "ZT_TOCTOU_16B", pickedUpAt: h.now })],
    [COLLECTIONS.BAG_STICKERS, mkSticker("ZJ26162-B261220-002", wId, {
      status: "bound", boundPackageId: asPackageId("pkg_toctou_pass_16b"), boundAt: h.now,
    })],
  ]);
  let injectedCancel = false;
  const wrappedDb: DbAdapter = new Proxy(h.db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: Parameters<Parameters<DbAdapter["transaction"]>[0]>[0]) => Promise<T>): Promise<T> => {
          if (!injectedCancel) {
            injectedCancel = true;
            await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, "pkg_toctou_pass_16b", { status: "cancelled_made" });
          }
          return target.transaction<T>(fn);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  await assert.rejects(
    () => claimBuyerPassport(wrappedDb, { buyerUserId: bAId, bagQrCode: "ZJ26162-B261220-002", nowUtcMs: h.now + 200 }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  assert.equal((await h.db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId("ZJ26162-B261220-002")))?.passportClaimedByUserId, undefined);

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_race_ref_16b", { channel: "mp_wechat", buyerUserId: bAId, status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_race_ref_16b", {
      channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_race_ref_16b"], buyerUserId: bAId, assignedWeaverId: wId, status: "making",
    })],
  ]);
  let injectedShip = false;
  const raceRefundDb: DbAdapter = new Proxy(h.db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: Parameters<Parameters<DbAdapter["transaction"]>[0]>[0]) => Promise<T>): Promise<T> => {
          if (!injectedShip) {
            injectedShip = true;
            await putMany(h.db, [
              [COLLECTIONS.SHIPMENTS, mkShipment("pkg_race_ref_16b", { status: "in_transit", trackingNo: "ZT_RACE_16B", pickedUpAt: h.now + 250 })],
              [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_race_ref_16b", {
                channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_race_ref_16b"], buyerUserId: bAId, assignedWeaverId: wId,
                status: "shipped", shippedAt: h.now + 250,
              })],
            ]);
          }
          return target.transaction<T>(fn);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const committedRef = await requestMpBuyerRefund(raceRefundDb, {
    orderId: "ord_race_ref_16b",
    buyerUserId: bAId,
    reason: "刚发出就不想要了",
    nowUtcMs: h.now + 300,
  });
  assert.equal(committedRef.trigger, "in_transit_intercept");
  assert.equal(committedRef.weaverCraftPolicy, "none");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_race_ref_16b")))?.aftersaleState, "in_transit_intercept");

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_race_pick_16b", { channel: "mp_wechat", buyerUserId: bAId, status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_race_pick_16b", {
      channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_race_pick_16b"], buyerUserId: bAId, assignedWeaverId: wId, status: "making",
    })],
  ]);
  let injectedPickup = false;
  const racePickupRefundDb: DbAdapter = new Proxy(h.db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: Parameters<Parameters<DbAdapter["transaction"]>[0]>[0]) => Promise<T>): Promise<T> => {
          if (!injectedPickup) {
            injectedPickup = true;
            await putMany(h.db, [
              [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_race_pick_16b", {
                channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_race_pick_16b"], buyerUserId: bAId, assignedWeaverId: wId, status: "ready_to_ship",
              })],
              [COLLECTIONS.SHIPMENTS, mkShipment("pkg_race_pick_16b", { status: "pickup_scheduled", kuaidi100TaskId: "kd_live_16b" })],
            ]);
          }
          return target.transaction<T>(fn);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const cancelledRacePickTasks: string[] = [];
  const racePickRef = await requestMpBuyerRefund(racePickupRefundDb, {
    orderId: "ord_race_pick_16b",
    buyerUserId: bAId,
    reason: "封袋并发退款",
    logisticsPort: { cancelPickup: async (taskId: string) => { cancelledRacePickTasks.push(taskId); } },
    nowUtcMs: h.now + 350,
  });
  assert.equal(racePickRef.status, "pending_review");
  assert.equal(racePickRef.trigger, "buyer_in_making");
  assert.deepEqual(cancelledRacePickTasks, ["kd_live_16b"]);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_race_pick_16b")))?.aftersaleState, "pending_review");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(asPackageId("pkg_race_pick_16b"))))?.status, "ready_to_ship");

  const created = await createMpBuyerOrder(h.db, {
    buyerUserId: bAId,
    productId: "prod_mto_01",
    receiverAddrId: addrA,
    qty: 1,
    mchId: "MCH_16B",
    preferredWeaverShortCode: "ZJ26162",
    idempotencyKey: "idem_pay_status_16b",
    nowUtcMs: h.now + 400,
  });
  await patchDoc<PaymentDoc>(h.db, COLLECTIONS.PAYMENTS, created.payment._id, { status: "paid", paidAt: h.now + 410 });
  await assert.rejects(
    () => createMpBuyerOrder(h.db, {
      buyerUserId: bAId,
      productId: "prod_mto_01",
      receiverAddrId: addrA,
      qty: 1,
      mchId: "MCH_16B",
      idempotencyKey: "idem_pay_status_16b",
      nowUtcMs: h.now + 420,
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );
  await patchDoc<PaymentDoc>(h.db, COLLECTIONS.PAYMENTS, created.payment._id, { status: "closed" });
  await assert.rejects(
    () => createMpBuyerOrder(h.db, {
      buyerUserId: bAId,
      productId: "prod_mto_01",
      receiverAddrId: addrA,
      qty: 1,
      mchId: "MCH_16B",
      idempotencyKey: "idem_pay_status_16b",
      nowUtcMs: h.now + 430,
    }),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.CAS_CONFLICT,
  );

  await patchDoc<OrderDoc>(h.db, COLLECTIONS.ORDERS, created.order._id, { status: "closed" });
  const reopened = await createMpBuyerOrder(h.db, {
    buyerUserId: bAId,
    productId: "prod_mto_01",
    receiverAddrId: addrA,
    qty: 1,
    mchId: "MCH_16B",
    idempotencyKey: "idem_pay_status_16b",
    nowUtcMs: h.now + 440,
  });
  const reopenedDbOrd = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, reopened.order._id);
  assert.equal(reopenedDbOrd?.preferredWeaverShortCode, undefined);
  assert.equal(reopenedDbOrd?.preferredWeaverId, undefined);

  await putMany(h.db, [
    [COLLECTIONS.WEAVER_STOCK, mkStock(wId, "TZ-SASA-01", { availableQty: 1, reservedQty: 0, oldestCreatedAt: h.now })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wId2, "TZ-SASA-01", { availableQty: 1, reservedQty: 0, oldestCreatedAt: h.now + 10 })],
  ]);
  const winnerRs = await createMpBuyerOrder(h.db, {
    buyerUserId: bAId,
    productId: "prod_rs_01",
    receiverAddrId: addrA,
    qty: 1,
    mchId: "MCH_16B",
    idempotencyKey: "idem_rs_race_16b",
    nowUtcMs: h.now + 500,
  });
  let skipFirstOrdGet = true;
  const idemRaceDb: DbAdapter = new Proxy(h.db, {
    get(target, prop, receiver) {
      if (prop === "get") {
        return async (col: Parameters<DbAdapter["get"]>[0], id: Parameters<DbAdapter["get"]>[1]) => {
          if (skipFirstOrdGet && col === COLLECTIONS.ORDERS && id === winnerRs.order._id) {
            skipFirstOrdGet = false;
            return null;
          }
          return target.get(col, id);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const racedRs = await createMpBuyerOrder(idemRaceDb, {
    buyerUserId: bAId,
    productId: "prod_rs_01",
    receiverAddrId: addrA,
    qty: 1,
    mchId: "MCH_16B",
    idempotencyKey: "idem_rs_race_16b",
    nowUtcMs: h.now + 510,
  });
  assert.equal(racedRs.reused, true);
  assert.equal(racedRs.reservedStockDocId, winnerRs.reservedStockDocId);
  const w2StockAfterRace = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wId2, "TZ-SASA-01"));
  assert.deepEqual([w2StockAfterRace?.availableQty, w2StockAfterRace?.reservedQty], [1, 0]);

  const paidMidFlightOrd = await createMpBuyerOrder(h.db, {
    buyerUserId: bAId,
    productId: "prod_mto_01",
    receiverAddrId: addrA,
    qty: 1,
    mchId: "MCH_16B",
    idempotencyKey: "idem_midflight_paid_16b",
    nowUtcMs: h.now + 550,
  });
  await assert.rejects(
    () => createBuyerOrderWithPrepay(
      h.db,
      {
        createJsapiPrepay: async () => {
          await handleWxPaySuccessWebhook(h.db, { orderId: paidMidFlightOrd.order._id, wxTransactionId: "WX_MID_16B", nowUtcMs: h.now + 560 });
          return { prepayId: "stale_prepay_mid_16b", payParams: { package: "prepay_id=stale_prepay_mid_16b" } };
        },
      },
      {
        buyerUserId: bAId,
        buyerOpenid: "oid_b_pr16b_2a",
        productId: "prod_mto_01",
        receiverAddrId: addrA,
        qty: 1,
        nowUtcMs: h.now + 555,
        createOrder: async () => ({ ...paidMidFlightOrd, reused: true }),
      },
    ),
    (err: unknown) => (err as { code?: string })?.code === ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
  );

  const splitBrainOrd = await createMpBuyerOrder(h.db, {
    buyerUserId: bAId,
    productId: "prod_mto_01",
    receiverAddrId: addrA,
    qty: 1,
    mchId: "MCH_16B",
    idempotencyKey: "idem_split_prepay_16b",
    nowUtcMs: h.now + 580,
  });
  const splitRes = await createBuyerOrderWithPrepay(
    h.db,
    {
      createJsapiPrepay: async () => {
        await patchDoc<PaymentDoc>(h.db, COLLECTIONS.PAYMENTS, splitBrainOrd.payment._id, {
          prepayId: "PREPAY_WIN_16B",
          prepayPayParams: { package: "prepay_id=PREPAY_WIN_16B" },
          prepayCreatedAt: h.now + 585,
        });
        return { prepayId: "PREPAY_LOSE_16B", payParams: { package: "prepay_id=PREPAY_LOSE_16B" } };
      },
    },
    {
      buyerUserId: bAId,
      buyerOpenid: "oid_b_pr16b_2a",
      productId: "prod_mto_01",
      receiverAddrId: addrA,
      qty: 1,
      nowUtcMs: h.now + 590,
      createOrder: async () => ({ ...splitBrainOrd, reused: true }),
    },
  );
  assert.equal(splitRes.payment.prepayId, "PREPAY_WIN_16B");
  assert.equal(splitRes.prepay.prepayId, "PREPAY_WIN_16B");

  await closeUnpaidOrderWithStockRelease(h.db, {
    orderId: winnerRs.order._id,
    paymentId: winnerRs.payment._id,
    reservedStockDocId: winnerRs.reservedStockDocId,
    nowUtcMs: h.now + 600,
  });
  let reopenedInsideWxPay = false;
  const wxPayReopenDb: DbAdapter = new Proxy(h.db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: Parameters<Parameters<DbAdapter["transaction"]>[0]>[0]) => Promise<T>): Promise<T> => {
          if (!reopenedInsideWxPay) {
            reopenedInsideWxPay = true;
            await createMpBuyerOrder(h.db, {
              buyerUserId: bAId,
              productId: "prod_rs_01",
              receiverAddrId: addrA,
              qty: 1,
              mchId: "MCH_16B",
              idempotencyKey: "idem_rs_race_16b",
              nowUtcMs: h.now + 610,
            });
          }
          return target.transaction<T>(fn);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const reopenedPayRes = await handleWxPaySuccessWebhook(wxPayReopenDb, {
    orderId: winnerRs.order._id,
    wxTransactionId: "WX_REOPEN_RS_16B",
    nowUtcMs: h.now + 620,
  });
  assert.equal(reopenedPayRes.manualHoldReason, undefined);
  const reopenedPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(reopenedPayRes.packageId));
  assert.equal(reopenedPkg?.status, "waiting_dispatch");
  assert.equal(reopenedPkg?.isReadyStockReuse, true);
});

test("BP11-06 (#121): direct listBuyerOrders excludes douyin_online orders/packages and strips reservedStockDocId and preferredWeaverId", async () => {
  const h = createHarness({ now: T0 });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_b_bp11_06_list", "13900061219", h.now);
  const stkId = weaverStockId("usr_w_secret_121", "TZ-SASA-01");
  const mpOrd = mkOrder("ord_mp_list_121", {
    channel: "mp_wechat",
    buyerUserId: buyerId,
    status: "paid",
    preferredWeaverId: "usr_w_secret_121" as UserDoc["_id"],
    reservedStockDocId: stkId,
  });
  const stk = mkStock("usr_w_secret_121", "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: mpOrd._id, qty: 1, expireAt: h.now + DAY_MS, paid: true }],
  });
  const dyOrd = mkOrder("ord_dy_list_121", {
    channel: "douyin_online",
    buyerUserId: buyerId,
    status: "paid",
  });
  const dyPkgCross = mkPkg("pkg_dy_cross_121", {
    channel: "douyin_online",
    poolTarget: "live",
    buyerUserId: buyerId,
    orderIds: [mpOrd._id],
    externalOrderIds: ["DY_CROSS_121"],
    status: "shipped",
    shippedAt: h.now,
  });
  const dyShipCross = mkShipment("pkg_dy_cross_121", {
    fulfillMode: "douyin_online",
    status: "in_transit",
    trackingNo: "ZT_DY_CROSS_121",
    pickedUpAt: h.now,
  });
  await putMany(h.db, [
    [COLLECTIONS.WEAVER_STOCK, stk],
    [COLLECTIONS.ORDERS, mpOrd],
    [COLLECTIONS.ORDERS, dyOrd],
    [COLLECTIONS.ORDER_PACKAGES, dyPkgCross],
    [COLLECTIONS.SHIPMENTS, dyShipCross],
  ]);

  const items = await listBuyerOrders(h.db, buyerId, 50, h.now + 100);
  assert.equal(items.length, 1, "listBuyerOrders must return only mp_wechat orders");
  assert.equal(items[0]!.order._id, mpOrd._id);
  assert.equal(items[0]!.packageId, undefined, "listBuyerOrders must not attach douyin_online packages");
  assert.equal("reservedStockDocId" in items[0]!.order, false, "listBuyerOrders must strip reservedStockDocId");
  assert.equal("preferredWeaverId" in items[0]!.order, false, "listBuyerOrders must strip preferredWeaverId");
  assert.equal(items[0]!.order.reservedStockDocId, undefined);
  assert.equal(items[0]!.order.preferredWeaverId, undefined);
});


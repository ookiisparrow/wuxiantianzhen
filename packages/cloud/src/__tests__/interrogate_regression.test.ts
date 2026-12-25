import test from "node:test";
import assert from "node:assert/strict";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, ZERO_FEN, asFen, asLedgerEntryId, asOrderId, asPackageId, asPhotoReviewId, asShipmentId, asSkuCode, asStyleEnrollmentId, asUserId, computeSafeLiveStockPlan, computeWeaverStyleUnits, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc, type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc, asPatternId, asTrackingNo, asYarnCode } from "@wxtz/shared";
import { CircuitBreaker, InMemoryDb, WxCloudDbAdapter, accrueSettledPackage, cancelWeeklyYarnClaim, checkProductSellability, commitDouyinImport, confirmSettlementBatchPaid, confirmYarnClaimReceived, createCloudMainHandler, createMockExternalPorts, createMpBuyerOrder, createSettlementBatchAndExportBankCsv, dispatchPoolTick, exportSupplierCsvAndMarkDispatched, getAnalyticsSummaryFast, getBlindReviewCardForReviewer, getHeadPatternForWeaver, handleWxPaySuccessWebhook, ledgerKeyShipFee, listPendingReviewsForReviewer, loginOrMergeUser, passPortfolioAndUnlockExamSample, passTrialPhotosToSampleInspect, previewDouyinImport, reconcileAllWeaverAccounts, reconcileWeaverAccount, recordDeadLetter, recordPackageLogisticsLoss, recordPhysicalSampleInspection, recordWeaverDeposit, refundWeaverDeposit, releaseExpiredReservations, releaseMakingOrderVoluntarily, releaseWaitCapacityToContract, requestMpBuyerRefund, resolvePendingRefundByAdmin, respondDispatchOffer, shipmentId, styleEnrollmentId, submitFinishedWork, submitFunnelEntryStep1, submitReviewerDecision, submitWeeklyYarnClaim, sweepOffersAndStalledPackages, sweepPhotoReviewSla, sweepSettleEligiblePackages, updateWeaverSpeedFactorOnShipped, upsertReviewerAccount, verifyAdminJwt, weaverAccountId, weaverStockId, type WxCloudCollection, type WxCloudDatabase } from "../index.ts";
import { T0, TEST_SECRET, createHarness, makeMockWxCloud, mkAddr, mkDyRow, mkOrder, mkPayment, mkPkg, mkProduct, mkReview, mkShipment, mkSnap, mkSticker, mkStock, mkStyle, mkWeaver, mkYarn, onboardWeaver, patchDoc, putMany, seedBuyerWithAddr, seedCatalog, type TestHarness, seedDoc } from "./_helpers.ts";

async function shipOneMpOrder(h: TestHarness, o: { wOpenid: string; bOpenid: string; bPhone: string; sticker: string; productId: string; t0: number; beforeSubmit?: () => void }) {
  const { addrId } = await seedBuyerWithAddr(h, o.bOpenid, o.bPhone, o.t0);
  const orderId = (await h.buyer(o.bOpenid, "buyer.createOrder", { productId: o.productId, receiverAddrId: addrId, qty: 1 }, o.t0 + 100)).order._id as string;
  const pkgId = (await h.internal("webhook.wxpay", { orderId, wxTransactionId: `WX_${o.sticker}` }, o.t0 + 200)).packageId as string;
  await h.cron("cron.dispatchTick", {}, o.t0 + 300);
  await h.weaver(o.wOpenid, "weaver.respondOffer", { packageId: pkgId, decision: "accept" }, o.t0 + 400);
  o.beforeSubmit?.();
  await h.weaver(o.wOpenid, "weaver.submitFinishedWork", { packageId: pkgId, photoSlots: { frontOnScaleCard: "f", sidePlumpness: "s" }, imageHashes: [`h_${o.sticker}`], bagStickerCode: o.sticker, sealedPhotoFileId: `seal_${o.sticker}` }, o.t0 + HOUR_MS);
  return { orderId, pkgId };
}

test("R01-R03 + Bug 5: CloudBase trigger boundary, caller-app isolation, phoneCode exchange, takeover block, and JWT secret floor", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts();
  let wxCtx: { OPENID?: string; UNIONID?: string; APPID?: string } = { OPENID: "oid_alice_weaver", UNIONID: "uid_alice", APPID: "wx_weaver_app" };
  const main = createCloudMainHandler({ wxCloud: makeMockWxCloud(db, () => wxCtx), ports, adminJwtSecret: TEST_SECRET, appByAppId: { wx_weaver_app: "mp-weaver", wx_buyer_app: "mp-buyer" } });
  for (const payload of [{ phone: "13800138000" }, { phoneCode: "tampered_invalid_code" }]) {
    const r = await main({ action: "auth.login", payload });
    assert.equal(r.ok, false); if (!r.ok) assert.equal(r.code, ERROR_CODES.FORBIDDEN);
  }
  const alice = await main({ action: "auth.login", payload: { phoneCode: "wx_phone_13800138000" } });
  assert.equal(alice.ok, true); assert.equal(ports.logs.phoneResolves.length, 2);
  assert.equal((alice as any).data.user.phone, "13800138000"); assert.match((alice as any).data.user._id, /^usr_/);
  const relogin = await main({ action: "auth.login", payload: {} });
  assert.equal(relogin.ok, true); assert.equal((relogin as any).data.user._id, (alice as any).data.user._id);
  assert.equal((await main({ action: "webhook.wxpay", payload: { orderId: "ord_1", wxTransactionId: "TX" } })).ok, false);
  assert.equal((await main({ action: "cron.dispatchTick", payload: {} })).ok, false);
  wxCtx = { OPENID: "oid_attacker", UNIONID: "uid_attacker", APPID: "wx_buyer_app" };
  assert.equal((await main({ action: "auth.login", app: "mp-weaver", payload: { phoneCode: "wx_phone_13800138000", unionid: "uid_forged" } })).ok, false);
  wxCtx = { OPENID: "oid_alice_weaver", UNIONID: "uid_alice", APPID: "wx_weaver_app" };
  assert.equal((await main({ action: "weaver.dashboard" })).ok, true);
  wxCtx = {};
  assert.equal((await main({ Type: "Timer", TriggerName: "dispatchTickEveryMinute" } as any)).ok, true);
  assert.throws(() => verifyAdminJwt("a.b.c", "short", Date.now()), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
});

test("R04-R07: Server-controlled self-ship tariff & EXP_SHIPPING_PLATFORM split, ledger overdraft atomicity, and versioned yarn claim resubmission", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, styleOverrides: { yarnPoolAccrualFen: asFen(400) } });
  await assert.rejects(() => refundWeaverDeposit(h.db, "usr_r06", LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, h.now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INSUFFICIENT_ACCOUNT_BALANCE);
  const rec0 = await reconcileWeaverAccount(h.db, "usr_r06");
  assert.equal(rec0.ok, true); assert.equal(rec0.computed.depositFen, 0);
  await recordWeaverDeposit(h.db, "usr_r06", LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, h.now + 10);
  assert.equal((await refundWeaverDeposit(h.db, "usr_r06", LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, h.now + 20)).posted, true);
  assert.equal((await reconcileWeaverAccount(h.db, "usr_r06")).ok, true);
  const wId = (await h.weaver("oid_w_r04", "auth.login", { phone: "13600000407" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(wId), () => true, (u) => ({ ...u, funnelStage: "approved", shippingMode: "self_dropoff", creditScore: 130, acceptingOrders: true, dailyCapacityMin: 300 }));
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_w_r07", wId, "weaver_send", { contactPhone: "13600000407" }));
  await accrueSettledPackage(h.db, { packageId: "pkg_seed_r07", weaverId: wId, craftFeeFen: asFen(2800), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(1500), nowUtcMs: h.now });
  const c1 = await submitWeeklyYarnClaim(h.db, { weaverId: wId, sendAddrId: "addr_w_r07", items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], shippingFeeFen: asFen(250), nowUtcMs: h.now + 100 });
  await cancelWeeklyYarnClaim(h.db, { claimId: c1._id, weaverId: asUserId(wId), nowUtcMs: h.now + 200 });
  await assert.rejects(() => submitWeeklyYarnClaim(h.db, { weaverId: wId, sendAddrId: "addr_w_r07", items: [{ yarnCode: "YARN-WHITE-01", qty: 20 }], shippingFeeFen: asFen(250), nowUtcMs: h.now + 300 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INSUFFICIENT_YARN_POOL);
  for (const code of ["BAG_R04_A", "BAG_R04_B"]) await h.db.insert(COLLECTIONS.BAG_STICKERS, mkSticker(code, wId));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r04_seal", { assignedWeaverId: wId, queueSeq: 1, status: "awaiting_seal", itemsSnapshot: [mkSnap({ materialCostFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN })] }));
  assert.equal((await h.weaverErr("oid_w_r04", "weaver.sealAndSubmit", { packageId: "pkg_r04_seal", bagStickerCode: "BAG_R04_A", sealedPhotoFileId: "cloud://seal.jpg", selfDropoffTrackingNo: "ZT_SELF_1", standardSelfShipReimbFen: 9_999_900 }, h.now + 399)).code, ERROR_CODES.VALIDATION_ERROR);
  await h.weaver("oid_w_r04", "weaver.sealAndSubmit", { packageId: "pkg_r04_seal", bagStickerCode: "BAG_R04_A", sealedPhotoFileId: "cloud://seal.jpg", selfDropoffTrackingNo: "ZT_SELF_1" }, h.now + 400);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_r04_seal")))?.selfShipReimbFen, 500);
  await h.db.seedBatch(async () => {
    await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, "pkg_r04_seal", (p) => ({ ...p, status: "signed", signedAt: h.now + 500, settleEligibleAt: h.now + 500 + 7 * DAY_MS }));
    await patchDoc(h.db, COLLECTIONS.SHIPMENTS, shipmentId("pkg_r04_seal"), (s) => ({ ...s, status: "signed", pickedUpAt: s.pickedUpAt ?? h.now + 400, updatedAt: h.now + 500 }));
  });
  await sweepSettleEligiblePackages(h.db, h.now + 8 * DAY_MS);
  const accrue = await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("accrue:pkg_r04_seal"));
  assert.equal(accrue?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST)?.debitFen, 2800);
  assert.equal(accrue?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM)?.debitFen, 500);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_r04_skip", { assignedWeaverId: wId, queueSeq: 1, status: "making", reviewMode: "skip", itemsSnapshot: [] }));
  await h.weaver("oid_w_r04", "weaver.submitFinishedWork", { packageId: "pkg_r04_skip", photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f3" }, imageHashes: ["h_r04_1", "h_r04_2"], bagStickerCode: "BAG_R04_B", sealedPhotoFileId: "cloud://seal_b.jpg", selfDropoffTrackingNo: "ZT_SKIP_2" }, h.now + 600);
  const shipB = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_r04_skip"));
  assert.equal(shipB?.trackingNo, "ZT_SKIP_2"); assert.equal(shipB?.selfShipReimbFen, 500);
});

test("R08-R10: Paid ready-stock lock commit, stock CAS guard, duplicate/7d/loss refunds, and qty>0 validation", async () => {
  const h = createHarness();
  const { mtoProductId, readyStockProductId } = await seedCatalog(h.db, { now: h.now, products: true, styleOverrides: { yarnPoolAccrualFen: asFen(400) } });
  const b1 = (await loginOrMergeUser(h.db, { app: "mp-buyer", openid: "oid_b1_r08", phone: "13900000801", nowUtcMs: h.now })).user;
  const b2 = (await loginOrMergeUser(h.db, { app: "mp-buyer", openid: "oid_b2_r08", phone: "13900000802", nowUtcMs: h.now })).user;
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_r08_0", b1._id, "buyer_recv"));
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_r08_1", b2._id, "buyer_recv"));
  await h.buyerErr("oid_b1_r08", "buyer.createOrder", { productId: mtoProductId, receiverAddrId: "addr_r08_0", qty: -1 });
  const w = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_w_r08", phone: "13600000800", nowUtcMs: h.now })).user;
  await h.db.put(COLLECTIONS.USERS, { ...w, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 400, realName: "陈织女", bankCardEncrypted: "622200008888" });
  await h.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(w._id, "TZ-SASA-01"));
  const ord1 = await createMpBuyerOrder(h.db, { buyerUserId: b1._id, productId: readyStockProductId, receiverAddrId: "addr_r08_0", mchId: "M1", nowUtcMs: h.now });
  await handleWxPaySuccessWebhook(h.db, { orderId: ord1.order._id, wxTransactionId: "WX_R08_1", nowUtcMs: h.now + 100 });
  assert.equal((await dispatchPoolTick(h.db, { nowUtcMs: h.now + MINUTE_MS })).dispatchedCount, 1);
  assert.equal((await releaseExpiredReservations(h.db, h.now + 16 * MINUTE_MS)).releasedUnits, 0);
  await assert.rejects(() => createMpBuyerOrder(h.db, { buyerUserId: b2._id, productId: readyStockProductId, receiverAddrId: "addr_r08_1", mchId: "M1", nowUtcMs: h.now + 17 * MINUTE_MS }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INSUFFICIENT_STOCK);
  await h.buyer("oid_b1_r08", "buyer.requestRefund", { orderId: ord1.order._id, reason: "取消" }, h.now + 18 * MINUTE_MS);
  assert.equal(h.ports.logs.refunds.length, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1.order._id))?.status, "refunded");
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w._id, "TZ-SASA-01")))?.availableQty, 1);
  await h.buyerErr("oid_b1_r08", "buyer.requestRefund", { orderId: ord1.order._id, reason: "重复申请" }, h.now + 19 * MINUTE_MS);
  assert.equal((await sweepOffersAndStalledPackages(h.db, h.now + 2 * HOUR_MS)).timedOutOffers, 0);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, w._id))?.consecutiveTimeouts, 0);
  const ordLoss = await createMpBuyerOrder(h.db, { buyerUserId: b2._id, productId: mtoProductId, receiverAddrId: "addr_r08_1", qty: 3, mchId: "M1", nowUtcMs: h.now + 3 * HOUR_MS });
  const whLoss = await handleWxPaySuccessWebhook(h.db, { orderId: ordLoss.order._id, wxTransactionId: "WX_LOSS_3", nowUtcMs: h.now + 3 * HOUR_MS + 100 });
  await dispatchPoolTick(h.db, { nowUtcMs: h.now + 3 * HOUR_MS + 200 });
  await respondDispatchOffer(h.db, { packageId: whLoss.packageId, weaverId: w._id, action: "accept", nowUtcMs: h.now + 3 * HOUR_MS + 300 });
  await h.db.seedBatch(async () => {
    await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, whLoss.packageId, (p) => ({ ...p, status: "shipped", shippedAt: h.now + 3 * HOUR_MS + 350 }));
    await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(whLoss.packageId, { status: "in_transit", trackingNo: "ZT_LOSS_R08", pickedUpAt: h.now + 3 * HOUR_MS + 350, updatedAt: h.now + 3 * HOUR_MS + 350 }));
  });
  await assert.rejects(
    () => requestMpBuyerRefund(h.db, {
      orderId: ordLoss.order._id, buyerUserId: b2._id, reason: "快递丢件",
      // @ts-expect-error PR-16a: logistics_loss is rejected at compile time
      trigger: "logistics_loss", paymentPort: h.ports.payment, nowUtcMs: h.now + 3 * HOUR_MS + 400,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await recordPackageLogisticsLoss(h.db, { packageId: whLoss.packageId, adminUserId: "usr_admin", reason: "快递丢件", paymentPort: h.ports.payment, nowUtcMs: h.now + 3 * HOUR_MS + 500 });
  const recLoss = await reconcileWeaverAccount(h.db, w._id);
  assert.equal(recLoss.computed.payableBalanceFen, 8400); assert.equal(recLoss.computed.yarnPoolBalanceFen, 1200);
  const batch = await createSettlementBatchAndExportBankCsv(h.db, h.now + 4 * HOUR_MS);
  await confirmSettlementBatchPaid(h.db, batch.batchId, h.now + 4 * HOUR_MS + 100);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(whLoss.packageId)))?.status, "settled");
});

test("R11-R14: Material-pack claim receipt, cross-style time capacity slicing, dispatch rotation, merged patterns, and queue promotion", async () => {
  const db = new InMemoryDb();
  await seedCatalog(db, { now: T0, styleOverrides: { yarnPoolAccrualFen: asFen(400) } });
  const w1 = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w1_r11", phone: "13600001101", nowUtcMs: T0 })).user;
  const w2 = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w2_r11", phone: "13600001102", nowUtcMs: T0 })).user;
  await db.put(COLLECTIONS.USERS, { ...w1, pool: "live", doudianAddrSyncState: "synced", regionCode: "jzh", cityQuotaKey: "浙江省-杭州市", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300, creditScore: 130, completedOrderCount: 20, qcTier: "skip" });
  await db.put(COLLECTIONS.USERS, { ...w2, pool: "live", doudianAddrSyncState: "synced", regionCode: "jzh", cityQuotaKey: "浙江省-宁波市", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300, creditScore: 100 });
  await db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("PACK-SASA-01", { name: "材料包", itemType: "material_pack", isBase12: false, isMaterialPack: true, packItems: [{ yarnCode: asYarnCode("YARN-PINK-02"), qty: 2 }], unitWeightG: 100, unitCostFen: asFen(800), supplierSkuCode: "JZH-PACK-01" }));
  await db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_w1_r11", w1._id, "weaver_send", { contactPhone: w1.phone }));
  await accrueSettledPackage(db, { packageId: "pkg_seed_r11", weaverId: w1._id, craftFeeFen: asFen(2800), weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: asFen(2000), nowUtcMs: T0 });
  const packClaim = await submitWeeklyYarnClaim(db, { weaverId: w1._id, sendAddrId: "addr_w1_r11", items: [{ yarnCode: "PACK-SASA-01", qty: 1 }], shippingFeeFen: asFen(200), nowUtcMs: T0 + 10 });
  await exportSupplierCsvAndMarkDispatched(db, { weekKey: packClaim.weekKey, nowUtcMs: T0 + 20 });
  assert.equal((await confirmYarnClaimReceived(db, { claimId: packClaim._id, weaverId: w1._id, nowUtcMs: T0 + 30 })).status, "received");
  const bounded = { userId: "usr_cap", acceptingOrders: true, restDays: [], dailyCapacityMin: 120, speedFactor: 1.0, backlogMin: 300 };
  const livePlan = computeSafeLiveStockPlan([bounded], [{ style: { skuCode: "A", standardMin: 60 }, shareWeight: 50, availableReadyStock: 0 }, { style: { skuCode: "B", standardMin: 60 }, shareWeight: 50, availableReadyStock: 0 }], { nowUtcMs: T0, horizonDays: 5, responseRate: 1.0 });
  assert.equal(livePlan.A!.craftCapacity + livePlan.B!.craftCapacity, 2);
  assert.equal(computeWeaverStyleUnits(bounded, { skuCode: "ENROLL-ONLY", standardMin: 60, requiresEnrollment: true }, undefined, { nowUtcMs: T0, horizonDays: 5 }).units, 0);
  await db.insert(COLLECTIONS.STYLES, mkStyle("KOL-STYLE-01", { ownerType: "creator", creatorUserId: "usr_kol", qcOwner: "creator_led", requiresEnrollment: true, craftFeeFen: asFen(3000), materialCostFen: ZERO_FEN, yarnPoolAccrualFen: ZERO_FEN, weaverShipShareFen: ZERO_FEN }));
  await db.insert(COLLECTIONS.PRODUCTS, mkProduct("prod_kol_r12", { skuCode: asSkuCode("KOL-STYLE-01"), title: "联名款", priceFen: asFen(8800) }));
  await db.insert<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { _id: styleEnrollmentId("KOL-STYLE-01", w2._id), skuCode: asSkuCode("KOL-STYLE-01"), weaverId: w2._id, creatorUserId: "usr_kol", status: "certified", createdAt: T0 });
  assert.equal((await checkProductSellability(db, { productId: "prod_kol_r12", nowUtcMs: T0 })).sellable, true);
  await commitDouyinImport(db, { orderRows: [mkDyRow("DY_ROT_1", { province: "浙江", maskedName: "周*", maskedPhone: "138****0001" })], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 100, nowUtcMs: T0 + 100 });
  await dispatchPoolTick(db, { nowUtcMs: T0 + 100 });
  const [rotPkg] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_ROT_1"));
  assert.equal(rotPkg?.assignedWeaverId, w1._id);
  await respondDispatchOffer(db, { packageId: rotPkg!._id, weaverId: w1._id, action: "reject", nowUtcMs: T0 + 150 });
  await dispatchPoolTick(db, { nowUtcMs: T0 + 200 });
  assert.equal((await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, rotPkg!._id))?.assignedWeaverId, w2._id);
  await respondDispatchOffer(db, { packageId: rotPkg!._id, weaverId: w2._id, action: "accept", nowUtcMs: T0 + 250 });
  assert.equal((await releaseMakingOrderVoluntarily(db, { packageId: rotPkg!._id, weaverId: w2._id, nowUtcMs: T0 + 300 })).penaltyApplied, 0);
  await db.insert(COLLECTIONS.BAG_STICKERS, mkSticker("BAG_R14", w1._id));
  await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w2._id, () => true, (u) => ({ ...u, acceptingOrders: false }));
  await commitDouyinImport(db, { orderRows: [mkDyRow("DY_Q1", { maskedName: "甲*", maskedPhone: "138****1001" }), mkDyRow("DY_Q2", { city: "宁波市", maskedName: "乙*", maskedPhone: "138****1002" })], confirmZeroRefundsToday: true, dispatchableAtMs: T0 + 500, nowUtcMs: T0 + 500 });
  await commitDouyinImport(db, { orderRows: [], refundRows: [{ externalOrderId: "DY_ROT_1", refundStatus: "refunded" }], dispatchableAtMs: T0 + 500, nowUtcMs: T0 + 500 });
  await dispatchPoolTick(db, { nowUtcMs: T0 + 500 });
  const [q1, q2] = await db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.assignedWeaverId === w1._id && p.status === "offered");
  await respondDispatchOffer(db, { packageId: q1!._id, weaverId: w1._id, action: "accept", nowUtcMs: T0 + 600 });
  await respondDispatchOffer(db, { packageId: q2!._id, weaverId: w1._id, action: "accept", nowUtcMs: T0 + 700 });
  await getHeadPatternForWeaver(db, { packageId: q1!._id, weaverId: w1._id, nowUtcMs: T0 + 15 * HOUR_MS });
  await submitFinishedWork(db, { packageId: q1!._id, weaverId: w1._id, photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "f3" }, imageHashes: ["h_r14"], bagStickerCode: "BAG_R14", sealedPhotoFileId: "seal_r14", nowUtcMs: T0 + 25 * HOUR_MS });
  assert.equal((await sweepOffersAndStalledPackages(db, T0 + 25 * HOUR_MS + MINUTE_MS)).promptedStalls, 0);
  assert.equal((await getHeadPatternForWeaver(db, { packageId: q2!._id, weaverId: w1._id, nowUtcMs: T0 + 25 * HOUR_MS + 2 * MINUTE_MS })).patterns.length, 1);
});

test("R15-R17: Douyin partial-merge refund, funnel region spoof/self-unlock block, reviewer SLA/disabled/self-review, and >1000 pagination", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now });
  assert.equal((await previewDouyinImport(h.db, { orderRows: [], refundRows: [{ externalOrderId: "6.91E+18", refundStatus: "refunded" }] })).valid, false);
  await commitDouyinImport(h.db, { orderRows: [mkDyRow("DY_MERGE_KEEP", { maskedName: "王*", maskedPhone: "138****5555" }), mkDyRow("DY_MERGE_REF", { maskedName: "王*", maskedPhone: "138****5555" })], confirmZeroRefundsToday: true, dispatchableAtMs: h.now + HOUR_MS, nowUtcMs: h.now });
  await commitDouyinImport(h.db, { orderRows: [], refundRows: [{ externalOrderId: "DY_MERGE_REF", refundStatus: "refunded" }], dispatchableAtMs: h.now + HOUR_MS, nowUtcMs: h.now + 100 });
  const kept = await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_MERGE_KEEP") && p.status !== "cancelled_full");
  assert.equal(kept.length, 1); assert.equal(kept[0]!.itemsSnapshot[0]!.qty, 1);
  const scUserId = (await h.weaver("oid_sc", "auth.login", { phone: "13500001601" })).user._id as string;
  assert.equal((await h.weaverErr("oid_sc", "weaver.funnelStep1", { province: "四川省", city: "成都市", activeRecruitRegions: ["sw_ygc"], quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"] })).code, ERROR_CODES.VALIDATION_ERROR);
  await h.weaver("oid_sc", "weaver.funnelStep1", { province: "四川省", city: "成都市", quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"] });
  await h.weaverErr("oid_sc", "weaver.unlockExamSample", {}, h.now + 10);
  const hzId = (await h.weaver("oid_hz", "auth.login", { phone: "13500001602" })).user._id as string;
  await h.weaver("oid_hz", "weaver.funnelStep1", { province: "浙江省", city: "杭州市", quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"] });
  await h.weaverErr("oid_hz", "weaver.unlockExamSample", {}, h.now + 10);
  await h.admin("admin.funnelPassPortfolio", { userId: hzId }, h.now + 20);
  await h.weaver("oid_hz", "weaver.unlockExamSample", {}, h.now + 30);
  const boundRev = await upsertReviewerAccount(h.db, { username: "rev_r16_bound", displayName: "绑定审照员", password: "password123", boundUserId: scUserId, nowUtcMs: h.now });
  const disabledRev = await upsertReviewerAccount(h.db, { username: "rev_r16_disabled", displayName: "停用审照员", password: "password123", status: "disabled", nowUtcMs: h.now });
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_r16", { targetId: "pkg_dummy", weaverId: scUserId }));
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_r16_other", { targetId: "pkg_dummy_2", weaverId: hzId }));
  await assert.rejects(() => getBlindReviewCardForReviewer(h.db, { reviewId: "rev_r16", reviewerId: boundRev._id }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => submitReviewerDecision(h.db, { reviewId: "rev_r16", reviewerId: boundRev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: h.now + 100 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => submitReviewerDecision(h.db, { reviewId: "rev_r16_other", reviewerId: disabledRev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: h.now + 150 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  const sla = await sweepPhotoReviewSla(h.db, h.now + 2 * HOUR_MS + 1000);
  assert.equal(sla.autoApproved, 0); assert.equal(sla.escalatedToAdmin, 3);
  const colData = new Map<string, Record<string, unknown>>();
  const paginatedDb: WxCloudDatabase = {
    collection: (): WxCloudCollection => ({
      doc: (id: string) => ({
        get: async () => { if (id === "THROW_TIMEOUT") throw new Error("ETIMEDOUT"); return colData.has(id) ? { data: structuredClone(colData.get(id)) } : {}; },
        set: async ({ data }) => { colData.set(id, structuredClone(data)); },
        remove: async () => ({ stats: { removed: colData.delete(id) ? 1 : 0 } }),
      }),
      add: async ({ data }) => { const cp = structuredClone(data); const id = String(data._id ?? ""); delete cp._id; colData.set(id, cp); },
      where: () => { const mkQ = (offset: number) => ({ skip: (s: number) => mkQ(s), limit: (n: number) => ({ get: async () => ({ data: [...colData.entries()].slice(offset, offset + Math.min(n, 100)).map(([id, doc]) => ({ ...structuredClone(doc), _id: id })) }) }) }); return mkQ(0); },
    }),
    runTransaction: async (fn) => fn(paginatedDb),
  };
  const adapter = new WxCloudDbAdapter(paginatedDb);
  for (let i = 0; i < 1005; i++) {
    await adapter.insert<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { _id: asLedgerEntryId(`le_${i}`), eventType: "mp_pay", bizId: `ord_${i}`, lines: [{ accountCode: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, debitFen: asFen(100), creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, debitFen: ZERO_FEN, creditFen: asFen(100) }], memo: "seed", createdAt: i });
  }
  assert.equal((await adapter.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, 1005);
  await assert.rejects(() => adapter.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("THROW_TIMEOUT")), /ETIMEDOUT/);
});

test("F01-F03: Kuaidi100 7d post-signoff window, in_transit lost guard, and moved===true side-effect gate", async () => {
  const h = createHarness();
  const { mtoProductId } = await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: w1 } = await onboardWeaver(h, { openid: "oid_w_f123a", phone: "13810000001", creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(h.db, COLLECTIONS.USERS, w1, { completedOrderCount: 20, qcTier: "skip" });
  const { userId: w2 } = await onboardWeaver(h, { openid: "oid_w_f123b", phone: "13810000004", creditScore: 100, setBankCard: true });
  await h.admin("admin.generateBagStickers", { weaverId: w1, batchId: "BF123", codes: ["BAG-F01", "BAG-F02", "BAG-F03A"] });
  await h.admin("admin.generateBagStickers", { weaverId: w2, batchId: "BF123B", codes: ["BAG-F03B"] });
  const o1 = await shipOneMpOrder(h, { wOpenid: "oid_w_f123a", bOpenid: "oid_b_f01", bPhone: "13910000001", sticker: "BAG-F01", productId: mtoProductId, t0: h.now });
  await h.internal("webhook.kuaidi100", { packageId: o1.pkgId, state: "picked_up", trackingNo: "ZT_F01", shippingCostFen: 600 }, h.now + 2 * HOUR_MS);
  const tSigned = h.now + DAY_MS;
  await h.internal("webhook.kuaidi100", { packageId: o1.pkgId, state: "signed", trackingNo: "ZT_F01" }, tSigned);
  const ref1 = await h.buyer("oid_b_f01", "buyer.requestRefund", { orderId: o1.orderId, trigger: "buyer_return_7d", reason: "签收后7天内无理由退货" }, tSigned + DAY_MS);
  assert.equal(ref1.status, "pending_review");
  await h.admin("admin.resolveRefund", { refundId: ref1._id, approve: false }, tSigned + 2 * DAY_MS);
  await h.buyerErr("oid_b_f01", "buyer.requestRefund", { orderId: o1.orderId, trigger: "buyer_return_7d", reason: "超7天试图退货" }, tSigned + 8 * DAY_MS);
  const o2 = await shipOneMpOrder(h, { wOpenid: "oid_w_f123a", bOpenid: "oid_b_f02", bPhone: "13910000002", sticker: "BAG-F02", productId: mtoProductId, t0: h.now + 2 * DAY_MS });
  await h.internal("webhook.kuaidi100", { packageId: o2.pkgId, state: "picked_up", trackingNo: "ZT_F02", shippingCostFen: 600 }, h.now + 2 * DAY_MS + 2 * HOUR_MS);
  await h.internal("webhook.kuaidi100", { packageId: o2.pkgId, state: "in_transit", trackingNo: "ZT_F02" }, h.now + 2 * DAY_MS + 5 * HOUR_MS);
  assert.notEqual((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(o2.pkgId)))?.status, "lost_or_damaged");
  await h.internal("webhook.kuaidi100", { packageId: o2.pkgId, state: "signed", trackingNo: "ZT_F02" }, h.now + 3 * DAY_MS);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(o2.pkgId)))?.status, "signed");
  const t3 = h.now + 4 * DAY_MS;
  const o3 = await shipOneMpOrder(h, { wOpenid: "oid_w_f123a", bOpenid: "oid_b_f03", bPhone: "13910000003", sticker: "BAG-F03A", productId: mtoProductId, t0: t3 });
  for (let i = 1; i <= 3; i++) await h.internal("webhook.kuaidi100", { packageId: o3.pkgId, state: "pickup_failed" }, t3 + HOUR_MS + i * 1000);
  await h.admin("admin.reassignManualHold", { packageId: o3.pkgId, targetWeaverId: w2 }, t3 + 2 * HOUR_MS);
  await h.weaver("oid_w_f123b", "weaver.respondOffer", { packageId: o3.pkgId, decision: "accept" }, t3 + 2 * HOUR_MS + 1000);
  await h.call("webhook.kuaidi100", { packageId: o3.pkgId, state: "picked_up", shippingCostFen: 600 }, { invocationSource: "internal", nowUtcMs: t3 + 2 * HOUR_MS + 2000 });
  await h.call("webhook.kuaidi100", { packageId: o3.pkgId, state: "signed" }, { invocationSource: "internal", nowUtcMs: t3 + 2 * HOUR_MS + 3000 });
  assert.equal(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyShipFee(o3.pkgId)), null);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(o3.orderId)))?.status, "paid");
});

test("F04-F06: Pickup retry escalation to manual_hold, pool-reset attempt budget, and ready-stock release on reassign", async () => {
  const h4 = createHarness();
  const { mtoProductId } = await seedCatalog(h4.db, { now: h4.now, products: true });
  const { userId: w4 } = await onboardWeaver(h4, { openid: "oid_w_f04", phone: "13810000005", creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(h4.db, COLLECTIONS.USERS, w4, { completedOrderCount: 20, qcTier: "skip" });
  await h4.admin("admin.generateBagStickers", { weaverId: w4, batchId: "BF04", codes: ["BAG-F04"] });
  const o4 = await shipOneMpOrder(h4, { wOpenid: "oid_w_f04", bOpenid: "oid_b_f04", bPhone: "13910000005", sticker: "BAG-F04", productId: mtoProductId, t0: h4.now, beforeSubmit: () => { h4.ports.logistics.scheduleDoorstepPickup = async () => { throw new Error("KUAIDI100_HTTP_503"); }; } });
  for (let m = 1; m <= 6; m++) await h4.cron("cron.fiveMinuteWatchdog", {}, h4.now + HOUR_MS + m * 5 * MINUTE_MS);
  assert.equal((await h4.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(o4.pkgId)))?.status, "manual_hold");
  const h5 = createHarness();
  const { mtoProductId: p5 } = await seedCatalog(h5.db, { now: h5.now, products: true });
  const { userId: w5a } = await onboardWeaver(h5, { openid: "oid_w1_f05", phone: "13810000006", creditScore: 130, setBankCard: true });
  await patchDoc<UserDoc>(h5.db, COLLECTIONS.USERS, w5a, { completedOrderCount: 20, qcTier: "skip" });
  await h5.admin("admin.generateBagStickers", { weaverId: w5a, batchId: "BF05A", codes: ["BAG-F05A"] });
  const o5 = await shipOneMpOrder(h5, { wOpenid: "oid_w1_f05", bOpenid: "oid_b_f05", bPhone: "13910000006", sticker: "BAG-F05A", productId: p5, t0: h5.now });
  for (let i = 1; i <= 3; i++) await h5.internal("webhook.kuaidi100", { packageId: o5.pkgId, state: "pickup_failed" }, h5.now + HOUR_MS + i * 1000);
  await h5.weaver("oid_w1_f05", "weaver.setAcceptingOrders", { acceptingOrders: false }, h5.now + 2 * HOUR_MS);
  const { userId: w5b } = await onboardWeaver(h5, { openid: "oid_w2_f05", phone: "13810000007", creditScore: 130, setBankCard: true, now: h5.now + 2 * HOUR_MS });
  await h5.admin("admin.reassignManualHold", { packageId: o5.pkgId }, h5.now + 2 * HOUR_MS + 100);
  assert.equal((await h5.cron("cron.dispatchTick", {}, h5.now + 2 * HOUR_MS + 200)).dispatchedCount, 1);
  const pkg5 = await h5.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(o5.pkgId));
  assert.equal(pkg5?.status, "offered"); assert.equal(pkg5?.assignedWeaverId, w5b);
  const h6 = createHarness();
  const { readyStockProductId } = await seedCatalog(h6.db, { now: h6.now, products: true });
  const { userId: w6a } = await onboardWeaver(h6, { openid: "oid_w1_f06", phone: "13810000008", creditScore: 130, setBankCard: true });
  const { userId: w6b } = await onboardWeaver(h6, { openid: "oid_w2_f06", phone: "13810000009", creditScore: 130, setBankCard: true });
  await h6.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(w6a, "TZ-SASA-01"));
  const { addrId } = await seedBuyerWithAddr(h6, "oid_b_f06", "13910000008");
  const ord6 = await h6.buyer("oid_b_f06", "buyer.createOrder", { productId: readyStockProductId, receiverAddrId: addrId, qty: 1 }, h6.now + 100);
  const pay6 = await h6.internal("webhook.wxpay", { orderId: ord6.order._id, wxTransactionId: "WX_F06" }, h6.now + 200);
  await patchDoc(h6.db, COLLECTIONS.ORDER_PACKAGES, pay6.packageId, (p) => ({ ...p, status: "manual_hold", attemptCount: 5, version: p.version + 1 }));
  await h6.admin("admin.reassignManualHold", { packageId: pay6.packageId, targetWeaverId: w6b }, h6.now + 300);
  assert.equal((await h6.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(w6a, "TZ-SASA-01")))?.reservedQty, 0);
  await h6.weaver("oid_w1_f06", "weaver.requestExit", {}, h6.now + 400);
});

test("F07-F12: 7d suspension immutability, legacy deposit & zero-deposit re-onboarding, Douyin unmade guard, orphan patternId, and cron gate", async () => {
  const h = createHarness();
  const { mtoProductId } = await seedCatalog(h.db, { now: h.now, products: true });
  const { userId: w7 } = await onboardWeaver(h, { openid: "oid_w_f07", phone: "13810000010", creditScore: 130, setBankCard: true });
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w7, () => true, (u) => ({ ...u, consecutiveTimeouts: 2 }));
  const { addrId } = await seedBuyerWithAddr(h, "oid_b_f07", "13910000010");
  const ord7 = await h.buyer("oid_b_f07", "buyer.createOrder", { productId: mtoProductId, receiverAddrId: addrId, qty: 1 }, h.now + 100);
  await h.internal("webhook.wxpay", { orderId: ord7.order._id, wxTransactionId: "WX_F07" }, h.now + 200);
  await h.cron("cron.dispatchTick", {}, h.now + 300);
  const tSweep = h.now + 2 * HOUR_MS;
  await h.cron("cron.fiveMinuteWatchdog", {}, tSweep);
  // D5b/M2-04: 3 timeouts no longer impose a 7-day auto-ban (per docs/07), while admin-issued penaltyPauseUntil remains immutable by weaver
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, w7))?.consecutiveTimeouts, 3);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, w7))?.pauseUntil, undefined);
  await h.admin("admin.manageWeaverStatus", { userId: w7, penaltyPauseUntil: tSweep + 7 * DAY_MS }, tSweep + 1000);
  await h.weaver("oid_w_f07", "weaver.setAcceptingOrders", { acceptingOrders: true, pauseUntil: 0 }, tSweep + MINUTE_MS);
  assert.ok(((await h.db.get<UserDoc>(COLLECTIONS.USERS, w7))?.pauseUntil ?? 0) >= tSweep + 7 * DAY_MS);
  const w8Id = (await h.weaver("oid_w_f08", "auth.login", { phone: "13810000011", nickname: "织女F08" })).user._id as string;
  const depOrd = `DEP_${w8Id}_pilot`;
  await h.db.insert(COLLECTIONS.PAYMENTS, mkPayment(depOrd, { buyerUserId: w8Id, mchId: "MCH_PILOT", outTradeNo: depOrd, wxTransactionId: "WX_DEP_PILOT_1", amountFen: asFen(20000), status: "paid", paidAt: h.now + 100 }));
  await recordWeaverDeposit(h.db, w8Id, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, h.now + 100);
  const exit8 = await h.weaver("oid_w_f08", "weaver.requestExit", {}, h.now + 300);
  assert.equal(exit8.refundedFen, 20000); assert.equal(h.ports.logs.refunds.length, 1); assert.ok(exit8.wxRefundId);
  const { userId: w9 } = await onboardWeaver(h, { openid: "oid_w_f09", phone: "13810000012", creditScore: 130, setBankCard: true });
  assert.equal((await h.weaver("oid_w_f09", "weaver.requestExit", {}, h.now + 1000)).refundedFen, 0);
  const tRe = h.now + DAY_MS;
  await h.weaver("oid_w_f09", "weaver.funnelStep1", { province: "浙江省", city: "杭州市", quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"] }, tRe);
  await h.admin("admin.funnelPassPortfolio", { userId: w9 }, tRe + 10);
  await h.weaver("oid_w_f09", "weaver.unlockExamSample", {}, tRe + 20);
  await h.admin("admin.funnelPassTrialPhotos", { userId: w9 }, tRe + 30);
  assert.equal((await h.admin("admin.funnelSampleInspect", { userId: w9, trackingNo: "SF_F09_2", passed: true }, tRe + 40)).stage, "wait_capacity");
  await h.admin("admin.funnelReleaseWaitCapacity", { userId: w9 }, tRe + 45);
  const sign9 = await h.weaver("oid_w_f09", "weaver.signContract", { contractVersion: "v2026.11", dailyCapacityMin: 300 }, tRe + 50);
  assert.equal(sign9.funnelStage, "approved");
  assert.equal((await h.db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(w9)))?.depositFen ?? 0, 0);
  const h10 = createHarness();
  await seedCatalog(h10.db, { now: h10.now });
  await h10.admin("admin.commitDouyinCsv", {
    dispatchableAtMs: h10.now + HOUR_MS,
    orderRows: [mkDyRow("6900000000000000001", { maskedName: "张*", maskedPhone: "138****0001" }), mkDyRow("6900000000000000002", { city: "宁波市", maskedName: "李*", maskedPhone: "138****0002" })],
    refundRows: [{ externalOrderId: "6900000000000000002", refundStatus: "refunded" }],
  }, h10.now + 100);
  await h10.admin("admin.importDouyinLogistics", { rows: [{ externalOrderId: "6900000000000000001", trackingNo: "ZT_EARLY_1" }, { externalOrderId: "6900000000000000002", trackingNo: "ZT_CANCELLED_2" }] }, h10.now + 200);
  const f10Ships = await h10.db.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, () => true);
  assert.equal(f10Ships.length, 1);
  assert.equal(f10Ships[0]?.trackingNo, "ZT_CANCELLED_2");
  assert.equal((await h10.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, f10Ships[0]!.packageId))?.aftersaleState, "cancel_pickup_pending");
  await h10.adminErr("admin.upsertStyle", { _id: "TZ-ORPHAN-PAT-01", name: "悬空图解款", standardMin: 90, patternId: "pat_does_not_exist_999", yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: 100, yarnPoolAccrualFen: 400, craftFeeFen: 2800, weaverShipShareFen: 300 });
  await h10.callErr("cron.weeklyGovernance", {}, { invocationSource: "http_gateway" });
  await h10.cron("cron.weeklyGovernance");
  await h10.admin("cron.weeklyGovernance", {}, { invocationSource: "http_gateway" });
});

test("PR-5A: 7d return never creates weaverStock, blind reviewer self-review via boundUserId & openid, 2-photo QC + 2s dwell + rework, wait_capacity gate, and +1 creditScore", async () => {
  const h = createHarness();
  const wP01 = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_w_p01", phone: "13900000001", nowUtcMs: h.now })).user;
  const bP01 = (await loginOrMergeUser(h.db, { app: "mp-buyer", openid: "oid_b_p01", phone: "13900000002", nowUtcMs: h.now })).user;
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_p01", { buyerUserId: bP01._id, status: "fulfilled" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_p01", { orderIds: ["ord_p01"], buyerUserId: bP01._id, assignedWeaverId: wP01._id, status: "signed", signedAt: h.now - DAY_MS, settleEligibleAt: h.now + 6 * DAY_MS })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_p01", { status: "signed", trackingNo: "ZT_P01", pickedUpAt: h.now - 2 * DAY_MS, updatedAt: h.now - DAY_MS })],
  ]);
  const refP01 = await requestMpBuyerRefund(h.db, { orderId: "ord_p01", buyerUserId: bP01._id, trigger: "buyer_return_7d", reason: "7天无理由退货", nowUtcMs: h.now });
  assert.equal((await resolvePendingRefundByAdmin(h.db, { refundId: refP01._id, adminUserId: "usr_admin", approve: true, paymentPort: h.ports.payment, nowUtcMs: h.now + 1000 })).status, "succeeded");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_p01")))?.status, "returned");
  assert.equal((await h.db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true)).length, 0);
  const wSelf = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_weaver_self", phone: "13900000010", nowUtcMs: h.now })).user;
  const wOther = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_weaver_other", phone: "13900000011", nowUtcMs: h.now })).user;
  const boundRev = await upsertReviewerAccount(h.db, { username: "rev_bound_01", displayName: "绑定审照员", password: "password123", boundUserId: wSelf._id, nowUtcMs: h.now });
  const unboundRev = await upsertReviewerAccount(h.db, { username: "rev_unbound_02", displayName: "独立审照员", password: "password456", nowUtcMs: h.now });
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_self_guard", { targetId: "pkg_self_guard", weaverId: wSelf._id, photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "s1" } }));
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_other_guard", { targetId: "pkg_other_guard", weaverId: wOther._id, photoSlots: { frontOnScaleCard: "f2", sidePlumpness: "s2" }, createdAt: h.now + 100 }));
  assert.deepEqual((await listPendingReviewsForReviewer(h.db, { reviewerId: boundRev._id, nowUtcMs: h.now + 1000 })).pendingReviews.map((r) => r._id), ["rev_other_guard"]);
  await assert.rejects(() => getBlindReviewCardForReviewer(h.db, { reviewId: "rev_self_guard", reviewerId: boundRev._id }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  await assert.rejects(() => submitReviewerDecision(h.db, { reviewId: "rev_self_guard", reviewerId: boundRev._id, verdict: "pass", dwellMs: 2500, nowUtcMs: h.now + 2000 }), (e: any) => e?.code === ERROR_CODES.FORBIDDEN);
  const revTok = (await h.weaver("oid_weaver_self", "reviewer.login", { username: unboundRev.username, password: "password456" }, h.now + 2000)).token as string;
  assert.deepEqual((await h.reviewer("oid_weaver_self", revTok, "reviewer.listPending", {}, h.now + 2100)).pendingReviews.map((r: { _id: string }) => r._id), ["rev_other_guard"]);
  assert.equal((await h.reviewerErr("oid_weaver_self", revTok, "reviewer.getCard", { reviewId: "rev_self_guard" }, h.now + 2200)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_weaver_self", revTok, "reviewer.decide", { reviewId: "rev_self_guard", verdict: "pass", dwellMs: 2500 }, h.now + 2300)).code, ERROR_CODES.FORBIDDEN);
  assert.equal("weaverId" in (await h.reviewer("oid_weaver_self", revTok, "reviewer.getCard", { reviewId: "rev_other_guard" }, h.now + 2400)), false);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_2p", { assignedWeaverId: wSelf._id, queueSeq: 1 }));
  await assert.rejects(() => submitFinishedWork(h.db, { packageId: "pkg_2p", weaverId: wSelf._id, photoSlots: { frontOnScaleCard: "f_front", sidePlumpness: "" }, imageHashes: [], nowUtcMs: h.now + 1000 }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  const sub = await submitFinishedWork(h.db, { packageId: "pkg_2p", weaverId: wSelf._id, photoSlots: { frontOnScaleCard: "f_front", sidePlumpness: "f_side" }, imageHashes: ["h1", "h2"], nowUtcMs: h.now + 2000 });
  assert.equal(sub.nextStatus, "photo_review");
  const rev2p = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(sub.reviewId!));
  assert.deepEqual(rev2p?.photoFileIds, ["f_front", "f_side"]); assert.equal(rev2p?.requiredVotes, 1);
  for (const bad of [{ verdict: "pass" as const, dwellMs: 1500 }, { verdict: "reject" as const, partTags: [], dwellMs: 2200 }, { verdict: "reject" as const, partTags: ["随意瞎编的标签"], dwellMs: 2200 }]) {
    await assert.rejects(() => submitReviewerDecision(h.db, { reviewId: sub.reviewId!, reviewerId: unboundRev._id, ...bad, nowUtcMs: h.now + 3500 }), (e: any) => e?.code === ERROR_CODES.VALIDATION_ERROR);
  }
  assert.equal((await submitReviewerDecision(h.db, { reviewId: sub.reviewId!, reviewerId: unboundRev._id, verdict: "reject", partTags: ["尺寸超差", "收口线头"], dwellMs: 2200, nowUtcMs: h.now + 4000 })).reviewStatus, "rejected");
  const afterRej = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_2p"));
  assert.equal(afterRej?.status, "making"); assert.equal(afterRej?.queueSeq, 1);
  const sub2 = await submitFinishedWork(h.db, { packageId: "pkg_2p", weaverId: wSelf._id, photoSlots: { frontOnScaleCard: "f_front_2", sidePlumpness: "f_side_2" }, imageHashes: ["h3", "h4"], nowUtcMs: h.now + 5000 });
  assert.equal((await submitReviewerDecision(h.db, { reviewId: sub2.reviewId!, reviewerId: unboundRev._id, verdict: "pass", dwellMs: 2200, nowUtcMs: h.now + 7500 })).reviewStatus, "approved");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_2p")))?.status, "awaiting_seal");
  const scU = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_sc_wait", phone: "13900000030", nowUtcMs: h.now })).user;
  const scStep = await submitFunnelEntryStep1(h.db, { userId: scU._id, province: "四川省", city: "成都市", activeRecruitRegions: ["jzh"], quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: h.now });
  assert.equal(scStep.stage, "apply_entry"); assert.equal(scStep.silentPool, "reserve");
  await passPortfolioAndUnlockExamSample(h.db, { userId: scU._id, nowUtcMs: h.now + 100 });
  await passTrialPhotosToSampleInspect(h.db, scU._id, h.now + 200);
  assert.equal((await recordPhysicalSampleInspection(h.db, { userId: scU._id, trackingNo: "SF_SC_01", passed: true, nowUtcMs: h.now + 300 })).stage, "wait_capacity");
  assert.equal((await h.admin("admin.funnelReleaseWaitCapacity", { userId: scU._id }, h.now + 400)).stage, "pending_contract");
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "recruitGate", recommendOpenRecruitment: false, value: { recommendOpenRecruitment: false }, updatedBy: "cron.weeklyGovernance", updatedAt: h.now });
  const hzU = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_hz_wait", phone: "13900000031", nowUtcMs: h.now })).user;
  assert.equal((await submitFunnelEntryStep1(h.db, { userId: hzU._id, province: "浙江省", city: "杭州市", activeRecruitRegions: ["jzh"], quizCorrectCount: 8, portfolioPhotoFileIds: ["p1", "p2", "p3"], nowUtcMs: h.now })).silentPool, "priority");
  await passPortfolioAndUnlockExamSample(h.db, { userId: hzU._id, nowUtcMs: h.now + 100 });
  await passTrialPhotosToSampleInspect(h.db, hzU._id, h.now + 200);
  assert.equal((await recordPhysicalSampleInspection(h.db, { userId: hzU._id, trackingNo: "SF_HZ_01", passed: true, nowUtcMs: h.now + 300 })).stage, "wait_capacity");
  assert.equal((await releaseWaitCapacityToContract(h.db, { userId: hzU._id, nowUtcMs: h.now + 400 })).stage, "pending_contract");
  const wCs = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_w_cs", phone: "13900000040", nowUtcMs: h.now })).user;
  assert.equal(wCs.creditScore, 100);
  for (const id of ["pkg_clean", "pkg_reworked"]) {
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(id, { assignedWeaverId: wCs._id, status: "signed", dispatchableAt: h.now - 10 * DAY_MS, signedAt: h.now - 8 * DAY_MS, settleEligibleAt: h.now - DAY_MS })],
      [COLLECTIONS.SHIPMENTS, mkShipment(id, { status: "signed", trackingNo: `ZT_${id.toUpperCase()}`, pickedUpAt: h.now - 9 * DAY_MS, updatedAt: h.now - 8 * DAY_MS })],
    ]);
  }
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_reworked_1", { targetId: "pkg_reworked", weaverId: wCs._id, status: "rejected", voteCount: 1, version: 2 }));
  assert.equal((await sweepSettleEligiblePackages(h.db, h.now)).settledReadyCount, 2);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, wCs._id))?.creditScore, 101);
  assert.equal((await sweepSettleEligiblePackages(h.db, h.now + 1000)).settledReadyCount, 0);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, wCs._id))?.creditScore, 101);
});

test("Track A Bugs 1-4: 100% net craftFeeFen, skip-mode photo archive & dup intercept, real supplier bill variance, and speedFactor normalization", async () => {
  const db = new InMemoryDb();
  await accrueSettledPackage(db, { packageId: "pkg_b1", weaverId: "usr_w_b1", craftFeeFen: asFen(6500), weaverShipShareFen: asFen(300), yarnPoolAccrualFen: asFen(510), nowUtcMs: T0 });
  const recB1 = await reconcileWeaverAccount(db, "usr_w_b1");
  assert.equal(recB1.ok, true); assert.equal(recB1.computed.payableBalanceFen, 6500); assert.equal(recB1.computed.yarnPoolBalanceFen, 510);
  assert.equal((await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("accrue:pkg_b1")))?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM && l.creditFen > 0), undefined);
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_b2", { dailyCapacityMin: 180, creditScore: 130 }));
  for (const n of [1, 2]) {
    await db.insert(COLLECTIONS.BAG_STICKERS, mkSticker(`BAG-B2-${n}`, "usr_w_b2"));
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_b2_${n}`, { assignedWeaverId: "usr_w_b2", queueSeq: 1, reviewMode: "skip", acceptedAt: T0 - HOUR_MS }));
  }
  const first = await submitFinishedWork(db, { packageId: "pkg_b2_1", weaverId: "usr_w_b2", photoSlots: { frontOnScaleCard: "cloud://front_1", sidePlumpness: "cloud://side_1" }, imageHashes: ["phash_front_unique_1", "phash_side_unique_1"], bagStickerCode: "BAG-B2-1", sealedPhotoFileId: "cloud://seal_1", nowUtcMs: T0 });
  assert.equal(first.nextStatus, "ready_to_ship");
  const archived = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(first.reviewId!));
  assert.equal(archived?.status, "archived_skip"); assert.deepEqual(archived?.imageHashes, ["phash_front_unique_1", "phash_side_unique_1"]); assert.deepEqual(archived?.photoFileIds, ["cloud://front_1", "cloud://side_1"]);
  const second = await submitFinishedWork(db, { packageId: "pkg_b2_2", weaverId: "usr_w_b2", photoSlots: { frontOnScaleCard: "cloud://front_1_copy", sidePlumpness: "cloud://side_2" }, imageHashes: ["phash_front_unique_1", "phash_side_unique_2"], bagStickerCode: "BAG-B2-2", sealedPhotoFileId: "cloud://seal_2", nowUtcMs: T0 + 1000 });
  assert.equal(second.nextStatus, "photo_review");
  const flagged = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(second.reviewId!));
  assert.equal(flagged?.duplicateFlag, true); assert.equal(flagged?.status, "needs_admin");
  for (const s of ["a", "b"]) {
    await db.insert(COLLECTIONS.USERS, mkWeaver(`usr_w_b3${s}`, { dailyCapacityMin: 180 }));
    await db.insert(COLLECTIONS.ADDRESSES, mkAddr(`addr_b3${s}`, `usr_w_b3${s}`, "weaver_send"));
  }
  await db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-CHEAP", { unitCostFen: asFen(400) }));
  await db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-PRICY", { unitCostFen: asFen(500), supplierSkuCode: "JZH-02" }));
  await accrueSettledPackage(db, { packageId: "pkg_b3a", weaverId: "usr_w_b3a", craftFeeFen: asFen(5000), yarnPoolAccrualFen: asFen(5100), nowUtcMs: T0 });
  const claimA = await submitWeeklyYarnClaim(db, { weaverId: "usr_w_b3a", sendAddrId: "addr_b3a", items: [{ yarnCode: "YARN-CHEAP", qty: 10 }], shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: T0 + 1000 });
  assert.equal(claimA.materialsCostFen, 4000); assert.equal(claimA.shippingFeeFen, 250); assert.equal(claimA.poolDebitFen, 5100);
  const entryA = (await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === claimA._id))[0]!;
  assert.equal(entryA.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE)?.creditFen, 4250);
  assert.equal(entryA.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST)?.creditFen, 850);
  await cancelWeeklyYarnClaim(db, { claimId: claimA._id, weaverId: asUserId("usr_w_b3a"), nowUtcMs: T0 + 2000 });
  assert.equal((await reconcileWeaverAccount(db, "usr_w_b3a")).computed.yarnPoolBalanceFen, 5100);
  let netSup = 0, netVar = 0;
  for (const e of await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (x) => x.bizId === claimA._id)) {
    for (const l of e.lines) {
      if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE) netSup += l.creditFen - l.debitFen;
      if (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST) netVar += l.debitFen - l.creditFen;
    }
  }
  assert.equal(netSup, 0); assert.equal(netVar, 0);
  await accrueSettledPackage(db, { packageId: "pkg_b3b", weaverId: "usr_w_b3b", craftFeeFen: asFen(5000), yarnPoolAccrualFen: asFen(1530), nowUtcMs: T0 });
  const claimB = await submitWeeklyYarnClaim(db, { weaverId: "usr_w_b3b", sendAddrId: "addr_b3b", items: [{ yarnCode: "YARN-PRICY", qty: 3 }], shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: T0 + 1000 });
  assert.equal(claimB.poolDebitFen, 1530);
  const entryB = (await db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === claimB._id))[0]!;
  assert.equal(entryB.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_SUPPLIER_PAYABLE)?.creditFen, 1750);
  assert.equal(entryB.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST)?.debitFen, 220);
  assert.equal((await reconcileWeaverAccount(db, "usr_w_b3b")).computed.yarnPoolBalanceFen, 0);
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_b4", { dailyCapacityMin: 120 }));
  const pkgOnTime = mkPkg("pkg_b4_ontime", { assignedWeaverId: "usr_w_b4", totalMin: 120, acceptedAt: T0 });
  assert.equal(await updateWeaverSpeedFactorOnShipped(db, pkgOnTime, T0 + 24 * HOUR_MS), 1.0);
  assert.equal(await updateWeaverSpeedFactorOnShipped(db, pkgOnTime, T0 + 12 * HOUR_MS), 1.03);
  assert.equal(await updateWeaverSpeedFactorOnShipped(db, pkgOnTime, T0 + 48 * HOUR_MS), 0.987);
});

test("Stress-test Round 1 P0/P1 regressions: bindStyleDoudianProduct, toggleStyleEnrollment ID, skip-review 2-step awaiting_seal, and >100 dispatch drain", async () => {
  const h = createHarness();
  await putMany(h.db, [[COLLECTIONS.YARN_CATALOG, mkYarn("YARN-W1", { unitCostFen: asFen(400) })], [COLLECTIONS.STYLES, mkStyle("SKU-HARD-01", { patternId: asPatternId("pat_hard"), requiresEnrollment: true })], [COLLECTIONS.USERS, mkWeaver("usr_w_enr", { weaverNo: "ZJ26801", pool: "live", doudianAddrSyncState: "synced", creditScore: 125 })], [COLLECTIONS.ADDRESSES, mkAddr("addr_w_enr", "usr_w_enr", "weaver_send")]]);
  const bound = await h.admin<{ _id: string; doudianProductId?: string; autoSyncDoudianStock?: boolean }>("admin.bindStyleDoudianProduct", { skuCode: "SKU-HARD-01", doudianProductId: "385899990001", autoSyncDoudianStock: true });
  assert.equal(bound.doudianProductId, "385899990001"); assert.equal(bound.autoSyncDoudianStock, true);
  await h.db.put(COLLECTIONS.STYLE_ENROLLMENTS, { _id: asStyleEnrollmentId("enr_usr_w_enr_SKU-HARD-01"), skuCode: asSkuCode("SKU-HARD-01"), weaverId: asUserId("usr_w_enr"), creatorUserId: "usr_admin", status: "certified", certifiedBy: "usr_admin", certifiedAt: T0, createdAt: T0 });
  const enrolled = await h.admin<{ _id: string; status: string }>("admin.toggleStyleEnrollment", { weaverId: "usr_w_enr", skuCode: "SKU-HARD-01", certified: true });
  assert.equal(enrolled._id, "enroll_SKU-HARD-01_usr_w_enr"); assert.equal(enrolled.status, "certified");
  assert.equal((await h.db.get<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, asStyleEnrollmentId("enr_usr_w_enr_SKU-HARD-01")))?.status, "revoked");
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_skip_2step", { assignedWeaverId: "usr_w_enr", status: "making", queueSeq: 1, reviewMode: "skip" }));
  assert.equal((await submitFinishedWork(h.db, { packageId: "pkg_skip_2step", weaverId: "usr_w_enr", photoSlots: { frontOnScaleCard: "f1.jpg", sidePlumpness: "s1.jpg" }, imageHashes: ["h_skip_2step_1", "h_skip_2step_2"], nowUtcMs: T0 + 1000 })).nextStatus, "awaiting_seal");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_skip_2step")))?.status, "awaiting_seal");
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_skip_partial", { assignedWeaverId: "usr_w_enr", status: "making", queueSeq: 1, reviewMode: "skip" }));
  await assert.rejects(() => submitFinishedWork(h.db, { packageId: "pkg_skip_partial", weaverId: "usr_w_enr", photoSlots: { frontOnScaleCard: "f2.jpg", sidePlumpness: "s2.jpg" }, imageHashes: ["h_skip_p1", "h_skip_p2"], bagStickerCode: "BAG-ONLY-NO-PHOTO", nowUtcMs: T0 + 2000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  const hBulk = createHarness();
  await hBulk.db.insert(COLLECTIONS.YARN_CATALOG, mkYarn("YARN-B1", { unitCostFen: asFen(400) }));
  await hBulk.db.insert(COLLECTIONS.STYLES, mkStyle("SKU-B1", { patternId: asPatternId("pat_b1"), standardMin: 30 }));
  for (let i = 1; i <= 50; i++) await hBulk.db.insert(COLLECTIONS.USERS, mkWeaver(`usr_wb_${i}`, { weaverNo: `ZJ26${500 + i}`, pool: "live", doudianAddrSyncState: "synced", dailyCapacityMin: 480 }));
  for (let i = 1; i <= 125; i++) await seedDoc(hBulk.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_bulk_${i}`, { channel: "douyin_online", poolTarget: "live", status: "waiting_dispatch", totalMin: 30, itemsSnapshot: [mkSnap({ skuCode: asSkuCode("SKU-B1"), standardMin: 30, yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-B1"), consumedG: 10 }], materialCostFen: asFen(200), craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(300) })], dispatchableAt: T0 - 1000 }));
  const bulkTick = await hBulk.call("cron.dispatchTick", {}, { invocationSource: "internal" });
  assert.equal(bulkTick.ok, true); assert.equal((bulkTick.data as { dispatchedCount?: number })?.dispatchedCount, 125);
});

test("Campaign 1 & 4 regression: incremental ledger checkpoint, completedOrderCount, analytics cache, CircuitBreaker, DLQ, and health canary", async () => {
  const h = createHarness({ db: new InMemoryDb({ worldInvariantOptions: { skipLedgerReplay: true } }) });
  await putMany(h.db, [[COLLECTIONS.YARN_CATALOG, mkYarn("YARN-C1", { unitCostFen: asFen(500) })], [COLLECTIONS.STYLES, mkStyle("SKU-C1", { patternId: asPatternId("pat_c1"), standardMin: 60 })], [COLLECTIONS.USERS, mkWeaver("usr_w_c1", { weaverNo: "ZJ26901", pool: "live", doudianAddrSyncState: "synced" })]]);
  await recordWeaverDeposit(h.db, "usr_w_c1", LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0);
  const rec1 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: T0 + 1000 });
  assert.equal(rec1.ok, true); assert.equal(rec1.mode, "full_scan"); assert.equal(rec1.entriesScanned, 1);
  await accrueSettledPackage(h.db, { packageId: "pkg_c1_accrue", weaverId: "usr_w_c1", craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(400), weaverShipShareFen: asFen(300), nowUtcMs: T0 + 5000 });
  const rec2 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: T0 + 6000 });
  assert.equal(rec2.ok, true); assert.equal(rec2.mode, "incremental_checkpoint"); assert.equal(rec2.entriesScanned, 2);
  const accBefore = (await h.db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { userId: "usr_w_c1" }))[0]!;
  await h.db.put(COLLECTIONS.WEAVER_ACCOUNTS, { ...accBefore, depositFen: asFen(1), updatedAt: T0 + 7000 });
  const recMismatch = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: T0 + 8000 });
  assert.equal(recMismatch.ok, false); assert.deepEqual(recMismatch.mismatches, ["usr_w_c1"]);
  await h.db.put(COLLECTIONS.WEAVER_ACCOUNTS, accBefore);
  const pkgShipped = mkPkg("pkg_c1_ship", { assignedWeaverId: "usr_w_c1", status: "shipped", totalMin: 60, acceptedAt: T0 });
  await updateWeaverSpeedFactorOnShipped(h.db, pkgShipped, T0 + 60 * MINUTE_MS);
  await updateWeaverSpeedFactorOnShipped(h.db, { ...pkgShipped, _id: asPackageId("pkg_c1_zero"), acceptedAt: T0 }, T0);
  assert.equal((await h.admin<{ weavers: Array<{ userId: string; completedCount: number }> }>("admin.listWeavers", {})).weavers.find((w) => w.userId === "usr_w_c1")?.completedCount, 2);
  const a1 = await getAnalyticsSummaryFast(h.db, T0 + 10_000);
  assert.equal((await getAnalyticsSummaryFast(h.db, T0 + 60_000)).computedAt, a1.computedAt);
  assert.equal((await getAnalyticsSummaryFast(h.db, T0 + 120_000, { forceRefresh: true })).computedAt, T0 + 120_000);
  let clock = T0;
  const cb = new CircuitBreaker({ name: "wxpay_test", failureThreshold: 2, cooldownMs: 5000, now: () => clock });
  await assert.rejects(() => cb.execute(async () => { throw new Error("timeout-1"); }), /timeout-1/);
  assert.equal(cb.getState().state, "closed");
  await assert.rejects(() => cb.execute(async () => { throw new Error("timeout-2"); }), /timeout-2/);
  assert.equal(cb.getState().state, "open");
  await assert.rejects(() => cb.execute(async () => "should_not_run"), (err: any) => err?.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR && err?.details?.state === "open");
  clock += 5001;
  assert.equal(await cb.execute(async () => "ok_probe"), "ok_probe"); assert.equal(cb.getState().state, "closed");
  const healthGreen = await h.admin<{ healthy: boolean; status: string }>("admin.systemHealthCheck", {});
  assert.equal(healthGreen.healthy, true); assert.equal(healthGreen.status, "green");
  const dlq1 = await recordDeadLetter(h.db, { service: "kuaidi100", operation: "schedulePickup", targetId: "pkg_dlq_1", errorMessage: "upstream 503", nowUtcMs: T0 + 1000 });
  const dlq2 = await recordDeadLetter(h.db, { service: "kuaidi100", operation: "schedulePickup", targetId: "pkg_dlq_1", errorMessage: "upstream 503 again", nowUtcMs: T0 + 2000 });
  assert.equal(dlq1.id, dlq2.id); assert.equal(dlq2.retryCount, 2);
  const dlqList = await h.admin<{ count: number; items: Array<{ id: string; retryCount: number }> }>("admin.listDeadLetters", {});
  assert.equal(dlqList.count, 1); assert.equal(dlqList.items[0]?.retryCount, 2);
  const healthYellow = await h.admin<{ healthy: boolean; status: string }>("admin.systemHealthCheck", {});
  assert.equal(healthYellow.healthy, true); assert.equal(healthYellow.status, "yellow");
  await h.admin("admin.resolveDeadLetter", { id: dlq1.id, note: "manual retry succeeded" });
  assert.equal((await h.admin<{ count: number }>("admin.listDeadLetters", {})).count, 0);
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: "dailyReconcile", value: { ok: false, mismatchCount: 1, reconciledAt: T0 }, updatedAt: T0 });
  const healthRed = await h.admin<{ healthy: boolean; status: string }>("admin.systemHealthCheck", {});
  assert.equal(healthRed.healthy, false); assert.equal(healthRed.status, "red");
});

test("Wave-1 P0 regression: logistics-loss 2-phase CAS prevents double wxpay refund, atomic refreshSession vs revoke, checkpoint self-heal, and config key guard", async () => {
  const h = createHarness();
  await putMany(h.db, [
    [COLLECTIONS.YARN_CATALOG, mkYarn("YARN-W1", { unitCostFen: asFen(500) })], [COLLECTIONS.STYLES, mkStyle("SKU-W1", { patternId: asPatternId("pat_w1"), standardMin: 60 })],
    [COLLECTIONS.USERS, mkWeaver("usr_w_p0", { weaverNo: "ZJ26991", pool: "mp" })], [COLLECTIONS.ORDERS, mkOrder("ord_loss_p0", { channel: "mp_wechat", status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_loss_p0", { status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_loss_p0", { channel: "mp_wechat", poolTarget: "mp", orderIds: ["ord_loss_p0"], assignedWeaverId: "usr_w_p0", status: "shipped" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_loss_p0", { status: "in_transit" })],
  ]);
  let wxRefundCalls = 0;
  const origRefund = h.ports.payment.initiateRefund.bind(h.ports.payment);
  h.ports.payment.initiateRefund = async (req) => { wxRefundCalls++; await new Promise((r) => setTimeout(r, 15)); return origRefund(req); };
  const [lossA, lossB] = await Promise.all([
    h.call("admin.recordPackageLogisticsLoss", { packageId: "pkg_loss_p0", reason: "中转丢件" }, { adminToken: h.adminToken }),
    h.call("admin.recordPackageLogisticsLoss", { packageId: "pkg_loss_p0", reason: "并发重复点" }, { adminToken: h.adminToken }),
  ]);
  assert.equal([lossA, lossB].filter((r) => r.ok).length, 1); assert.equal(wxRefundCalls, 1);
  assert.equal((await reconcileAllWeaverAccounts(h.db, ["usr_w_p0"], { incremental: false, nowUtcMs: T0 + 1000 })).ok, true);
  const issued = await h.admin<{ deviceId: string; refreshToken: string }>("admin.issueDeviceSession", { deviceLabel: "test-dev", deviceType: "win11_helper" });
  const winners = (await Promise.all(Array.from({ length: 5 }, () => h.call("admin.refreshSession", { deviceId: issued.deviceId, refreshToken: issued.refreshToken }, { invocationSource: "http_gateway" })))).filter((r) => r.ok);
  assert.equal(winners.length, 1);
  await h.admin("admin.revokeDeviceSession", { deviceId: issued.deviceId });
  const afterRevoke = await h.call("admin.refreshSession", { deviceId: issued.deviceId, refreshToken: (winners[0]!.data as { refreshToken: string }).refreshToken }, { invocationSource: "http_gateway" });
  assert.equal(afterRevoke.ok, false); assert.equal(afterRevoke.code, ERROR_CODES.FORBIDDEN);
  for (const key of ["ledgerReconcileCheckpoint", "analyticsSnapshot", "dailyReconcile", "weaverNo_ZJ26001"]) {
    const res = await h.call("admin.setConfig", { key, value: { hacked: true } }, { adminToken: h.adminToken });
    assert.equal(res.ok, false); assert.equal(res.code, ERROR_CODES.FORBIDDEN);
  }
  await recordWeaverDeposit(h.db, "usr_w_p0", LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, T0 + 5000);
  assert.equal((await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: T0 + 6000 })).ok, true);
  await accrueSettledPackage(h.db, { packageId: "pkg_backdated_p0", weaverId: "usr_w_p0", craftFeeFen: asFen(1500), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(200), nowUtcMs: T0 + 2000 });
  const cp2 = await reconcileAllWeaverAccounts(h.db, undefined, { incremental: true, nowUtcMs: T0 + 7000 });
  assert.equal(cp2.ok, true);
  const cpDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint");
  assert.equal((cpDoc?.value?.balancesByUser as Record<string, { payable: number }> | undefined)?.["usr_w_p0"]?.payable, cp2.details["usr_w_p0"]?.computed.payableBalanceFen);
});

test("Wave-2 P1 regression: upsertWeaverProfileService preserves live stock reservations & openid, Product Studio 6 fields persist, and buyer catalog caches cleanly", async () => {
  const h = createHarness();
  await h.db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_keep", { weaverOpenid: "oid_live_keep_01", weaverNo: "ZJ26999", realName: "林原名", completedOrderCount: 17, speedFactor: 1.15, consecutiveTimeouts: 1, verifyLevel: "none", pool: "live", createdAt: T0 - 50_000, updatedAt: T0 - 10_000 }));
  const keepStock = mkStock("usr_w_keep", "TZ-SASA-01", { availableQty: 1, reservedQty: 2, reservations: [{ orderId: asOrderId("ord_live_res_1"), qty: 2, expireAt: T0 + 600_000 }], items: [{ sourceType: "cancelled_order", createdAt: T0 - 20_000 }, { sourceType: "cancelled_order", createdAt: T0 - 15_000 }, { sourceType: "cancelled_order", createdAt: T0 - 10_000 }], oldestCreatedAt: T0 - 20_000, version: 3, updatedAt: T0 - 10_000 });
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_live_res_1", { skuCode: "TZ-SASA-01", qty: 2, totalPaidFen: asFen(11600), status: "unpaid", reservedStockDocId: keepStock._id, createdAt: T0 - 20_000, updatedAt: T0 - 10_000 })],
    [COLLECTIONS.WEAVER_STOCK, keepStock],
  ]);
  await h.admin("admin.upsertWeaverProfile", { userId: "usr_w_keep", phone: "13800138999", realName: "林更新名", weaverNo: "ZJ26999", regionCode: "jzh", pool: "live", sendAddress: { province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 1 号" }, stockBySku: { "TZ-SASA-01": 3 } });
  const afterUser = await h.db.get<UserDoc>(COLLECTIONS.USERS, asUserId("usr_w_keep"));
  assert.equal(afterUser?.realName, "林更新名"); assert.equal(afterUser?.weaverOpenid, "oid_live_keep_01"); assert.equal(afterUser?.completedOrderCount, 17);
  const afterStock = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId("usr_w_keep", "TZ-SASA-01"));
  assert.equal(afterStock?.availableQty, 3); assert.equal(afterStock?.reservedQty, 2); assert.equal(afterStock?.reservations.length, 1);
  await h.admin("admin.upsertYarn", { _id: "YARN-W2-01", name: "纯棉白", brand: "测试厂", itemType: "yarn", isBase12: true, isMaterialPack: false, unitWeightG: 50, unitCostFen: 400, supplierId: "SUP_1", supplierSkuCode: "S1", status: "active" });
  await h.admin("admin.upsertPattern", { _id: "pat_w2_01", skuCode: "TZ-W2-01", version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "6X", stitchCount: 6, note: "拉紧" }] }] });
  const pubRes = await h.admin<{ style: { _id: string } }>("admin.publishUnifiedCatalogItem", { skuCode: "TZ-W2-01", title: "测试联名无利润专款手工挂件", name: "测试联名专款", patternId: "pat_w2_01", saleType: "made_to_order", shipMode: { kind: "presale", days: 5 }, standardMin: 90, yarnBom: [{ yarnCode: "YARN-W2-01", netWeightG: 20 }], wasteRateBp: 1000, extraAccessoryCostFen: 100, craftFeeFen: 2800, yarnPoolAccrualFen: 400, weaverShipShareFen: 300, priceFen: 4700, enableCustomEmbroiderySku: true, customEmbroideryExtraFen: 750, customCraftBonusFen: 650, isZeroProfitSku: true, isCreatorCollab: true, creatorName: "usr_creator_lin", royaltyFen: 500, trafficCommissionBp: 800 });
  const savedStyle = await h.db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode(pubRes.style._id));
  assert.equal(savedStyle?.isZeroProfitSku, true); assert.equal(savedStyle?.customCraftBonusFen, 650); assert.equal(savedStyle?.ownerType, "creator");
  assert.equal(savedStyle?.creatorUserId, "usr_creator_lin"); assert.equal(savedStyle?.royaltyFen, 500); assert.equal(savedStyle?.trafficCommissionBp, 800);
  const cat1Res = await h.call("buyer.listCatalog", { includeSellability: true }, { app: "mp-buyer", openid: "oid_anon_1", nowUtcMs: T0 });
  const cat2Res = await h.call("buyer.listCatalog", { includeSellability: true }, { app: "mp-buyer", openid: "oid_anon_2", nowUtcMs: T0 + 1000 });
  assert.equal(cat1Res.ok, true); assert.equal(cat2Res.ok, true);
  const cat1 = (cat1Res as { data: { products: Array<{ skuCode: string }> } }).data, cat2 = (cat2Res as { data: { products: Array<{ skuCode: string }> } }).data;
  assert.equal(cat1.products.length, cat2.products.length); assert.equal(cat1.products.some((p) => p.skuCode === "TZ-W2-01"), true);
});

test("5-stage Aftersale & Return Closed Loop: pending_review freeze/unfreeze, pickup cancel/escalate, in-transit 3-way resolution, signed 7d freeze, and ledger parity", async () => {
  const h = createHarness();
  await putMany(h.db, [
    [COLLECTIONS.YARN_CATALOG, mkYarn("YARN-AF-01", { unitCostFen: asFen(400) })], [COLLECTIONS.STYLES, mkStyle("SKU-AF-01", { patternId: asPatternId("pat_af_01"), standardMin: 60, craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400) })],
    [COLLECTIONS.USERS, mkWeaver("usr_w_af1", { weaverNo: "ZJ26701", pool: "live", doudianAddrSyncState: "synced", dailyCapacityMin: 360 })], [COLLECTIONS.ADDRESSES, mkAddr("addr_w_af1", "usr_w_af1", "weaver_send")],
    [COLLECTIONS.LEDGER_ACCOUNTS, { _id: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, name: "对公银行户", category: "asset", balanceFen: asFen(500_000), updatedAt: T0 }],
  ]);
  const afSnap = [mkSnap({ skuCode: asSkuCode("SKU-AF-01"), standardMin: 60, yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-AF-01"), consumedG: 15 }], materialCostFen: asFen(300), yarnPoolAccrualFen: asFen(400) })];
  const seedAfPkg = (tag: string, ext: string, status: OrderPackageDoc["status"], shipStatus: ShipmentDoc["status"], extraPkg?: Partial<OrderPackageDoc>, extraShip?: Partial<ShipmentDoc>) => putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder(`ord_af_${tag}`, { channel: "douyin_online", externalOrderId: ext, status: "paid" })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: `douyin_online:${ext}`, orderId: `ord_af_${tag}`, packageId: `pkg_af_${tag}`, createdAt: T0 }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_af_${tag}`, { channel: "douyin_online", poolTarget: "live", orderIds: [`ord_af_${tag}`], externalOrderIds: [ext], assignedWeaverId: "usr_w_af1", status, itemsSnapshot: afSnap, ...extraPkg })],
    [COLLECTIONS.SHIPMENTS, mkShipment(`pkg_af_${tag}`, { status: shipStatus, trackingNo: `ZT_AF_${tag.toUpperCase()}`, ...extraShip })],
  ]);
  const imp1 = await h.admin<{ createdPackages: number; pendingReviewHeld: number }>("admin.commitDouyinCsv", { orderRows: [mkDyRow("DY_AF_PEND_01", { skuCode: "SKU-AF-01", maskedName: "陈*", maskedPhone: "138****7001" })], refundRows: [{ externalOrderId: "DY_AF_PEND_01", refundStatus: "refunding", stage: "pending_review", reason: "买家申请退款待审" }], dispatchableAtMs: T0 - 1000 });
  assert.equal(imp1.createdPackages, 1); assert.equal(imp1.pendingReviewHeld, 1);
  const pendPkg = (await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.externalOrderIds.includes("DY_AF_PEND_01")))[0]!;
  assert.equal(pendPkg.aftersaleState, "pending_review");
  assert.equal((await h.call("cron.dispatchTick", {}, { invocationSource: "internal", nowUtcMs: T0 + 1000 })).ok, true);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pendPkg._id))?.status, "confirming");
  assert.equal((await h.admin<{ autoUnfrozenCount: number }>("admin.commitDouyinCsv", { orderRows: [], refundRows: [], closedRefundExternalIds: ["DY_AF_PEND_01"], confirmZeroRefundsToday: true })).autoUnfrozenCount, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pendPkg._id))?.aftersaleState, undefined);
  await seedAfPkg("pk1", "DY_AF_PK_01", "ready_to_ship", "pickup_scheduled", {}, { trackingNo: asTrackingNo("ZT_AF_PK_01"), courierName: "张师傅", courierPhone: "13800001111" });
  assert.deepEqual((await h.admin<{ cancelPickupPendingPackageIds: string[] }>("admin.commitDouyinCsv", { orderRows: [], refundRows: [{ externalOrderId: "DY_AF_PK_01", refundStatus: "refunded", stage: "confirmed", reason: "已同意退款" }] })).cancelPickupPendingPackageIds, ["pkg_af_pk1"]);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_af_pk1")))?.aftersaleState, "cancel_pickup_pending");
  const pkCase = (await h.admin<{ aftersaleCases: Array<{ packageId: string; aftersaleState: string; trackingNo?: string; courierPhone?: string }> }>("admin.overview", {})).aftersaleCases.find((c) => c.packageId === "pkg_af_pk1");
  assert.equal(pkCase?.aftersaleState, "cancel_pickup_pending"); assert.equal(pkCase?.trackingNo, "ZT_AF_PK_01"); assert.equal(pkCase?.courierPhone, "13800001111");
  const cancelRes = await h.admin<{ outcome: string; package: OrderPackageDoc }>("admin.confirmDouyinPickupCancelled", { packageId: "pkg_af_pk1", outcome: "cancelled" });
  assert.equal(cancelRes.outcome, "cancelled"); assert.equal(cancelRes.package.status, "cancelled_made");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, asShipmentId("ship_pkg_af_pk1")))?.status, "cancelled");
  assert.equal((await h.db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, (s) => s.weaverId === "usr_w_af1" && s.skuCode === "SKU-AF-01"))[0]?.availableQty, 1);
  await seedAfPkg("tr1", "DY_AF_TR_01", "ready_to_ship", "pickup_scheduled", { aftersaleState: "cancel_pickup_pending" });
  const escRes = await h.admin<{ outcome: string; package: OrderPackageDoc }>("admin.confirmDouyinPickupCancelled", { packageId: "pkg_af_tr1", outcome: "already_picked_up" });
  assert.equal(escRes.outcome, "already_picked_up"); assert.equal(escRes.package.status, "shipped");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_af_tr1")))?.aftersaleState, "in_transit_intercept");
  const trWeaverRes = await h.admin<{ outcome: string; packageStatus: string; interceptFeeFen?: number }>("admin.resolveInTransitReturn", { packageId: "pkg_af_tr1", outcome: "return_to_weaver_stock", interceptFeeFen: 800, returnTrackingNo: "ZT_RET_01" });
  assert.equal(trWeaverRes.outcome, "return_to_weaver_stock"); assert.equal(trWeaverRes.packageStatus, "cancelled_made"); assert.equal(trWeaverRes.interceptFeeFen, 800);
  assert.equal((await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, asLedgerEntryId("intercept_fee:pkg_af_tr1")))?.lines.find((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM)?.debitFen, 800);
  assert.equal((await h.db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, (s) => s.weaverId === "usr_w_af1" && s.skuCode === "SKU-AF-01"))[0]?.availableQty, 2);
  await seedAfPkg("st1", "DY_AF_ST_01", "shipped", "in_transit", { aftersaleState: "in_transit_intercept" });
  const trStationRes = await h.admin<{ outcome: string; packageStatus: string }>("admin.resolveInTransitReturn", { packageId: "pkg_af_st1", outcome: "return_to_station" });
  assert.equal(trStationRes.outcome, "return_to_station"); assert.equal(trStationRes.packageStatus, "returned");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_af_st1")))?.aftersaleState, "resolved");
  const recStation = await reconcileWeaverAccount(h.db, "usr_w_af1");
  assert.equal(recStation.ok, true); assert.equal(recStation.computed.payableBalanceFen, 1400);
  await seedAfPkg("sg1", "DY_AF_SG_01", "shipped", "in_transit", { aftersaleState: "in_transit_intercept" });
  const failToSigned = await h.admin<{ outcome: string; packageStatus: string }>("admin.resolveInTransitReturn", { packageId: "pkg_af_sg1", outcome: "failed_to_signed_return", returnTrackingNo: "SF_BUYER_RET_99" });
  assert.equal(failToSigned.outcome, "failed_to_signed_return"); assert.equal(failToSigned.packageStatus, "signed");
  const signedFrozenPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_af_sg1"));
  assert.equal(signedFrozenPkg?.aftersaleState, "signed_return_pending"); assert.equal(signedFrozenPkg?.aftersaleReturnTrackingNo, "SF_BUYER_RET_99");
  assert.equal((await sweepSettleEligiblePackages(h.db, T0 + 15 * DAY_MS)).settledReadyCount, 0);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_af_sg1")))?.status, "signed");
  assert.equal((await h.admin<OrderPackageDoc>("admin.updateAftersaleReturnTracking", { packageId: "pkg_af_sg1", returnTrackingNo: "SF_BUYER_RET_100" })).aftersaleReturnTrackingNo, "SF_BUYER_RET_100");
  await h.admin("admin.releaseAftersaleHold", { packageId: "pkg_af_sg1", reason: "买家取消退货确认收货" });
  assert.equal((await sweepSettleEligiblePackages(h.db, T0 + 15 * DAY_MS)).settledReadyCount, 1);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_af_sg1")))?.status, "settled_ready");
});

test("Code-health P0/P1 regression: upsertWeaverProfile rejects invalid regionCode via requireEnum", async () => {
  const h = createHarness();
  assert.equal((await h.adminErr("admin.upsertWeaverProfile", { userId: "usr_invalid_region_01", weaverNo: "ZJ99901", realName: "测试织女", phone: "13800138999", regionCode: "mars_invalid_region" })).code, ERROR_CODES.VALIDATION_ERROR);
});

test("Interrogate regression: previewDouyinImport still flags duplicate externalOrderId when first row fails qty validation", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: T0 });
  const res = await previewDouyinImport(h.db, {
    orderRows: [
      mkDyRow("6912345678901234567", { qty: 0 }),
      mkDyRow("6912345678901234567", { qty: 1 }),
    ],
    confirmZeroRefundsToday: true,
  });
  assert.equal(res.valid, false);
  assert.equal(res.newOrderCount, 0);
  assert.equal(res.blockingErrors.some((e) => e.includes("重复：6912345678901234567")), true);
});
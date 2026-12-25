import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, ZERO_FEN, asFen, asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asRefundId, asSettlementBatchId, asSkuCode, asUserId, formatCstYmd, type BagStickerDoc, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type SettlementBatchDoc, type ShipmentDoc, type StyleDoc, type SystemConfigDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc } from "@wxtz/shared";
import { InMemoryDb, accrueSettledPackage, adminManageWeaverStatus, bagStickerId, commitDouyinImport, commitPaidStockReservationStrict, confirmSettlementBatchPaid, createCloudMainHandler, createMockExternalPorts, createSettlementBatchAndExportBankCsv, createTcbCloudAdapter, dispatchCloudAction, encryptBankCard, getDefaultSampleWarehouseAddress, handleWxPaySuccessWebhook, ledgerKeyPay, paymentId, postLedgerPair, reassignManualHoldPackage, reconcileAllWeaverAccounts, recordDouyinReturnAtStation, recordPackageLogisticsLoss, releaseAftersaleHold, requestContextStorage, requestMpBuyerRefund, reserveReadyStock, resolvePendingRefundByAdmin, sealAndSubmitShipment, shipmentId, signAdminJwt, submitFinishedWork, submitWeeklyYarnClaim, sweepExpiredUnpaidOrders, sweepRestockWatchNotifications, sweepSettleEligiblePackages, upsertWeaverProfileService, voidSettlementBatch, weaverAccountId, weaverReportTrackingNo, weaverStockId, type CloudBaseSdkLike, type TcbSdkLike } from "../index.ts";
import { T0, TEST_BANK_KEY, TEST_SECRET, createHarness, createWxPayTestCrypto, makeSignedWxPayEvent, makeTcbDatabaseFromMemory, mkDyRow, mkOrder, mkPayment, mkPkg, mkProduct, mkRefund, mkShipment, mkSnap, mkSticker, mkStock, mkStyle, mkWeaver, mkYarn, onboardWeaver, patchDoc, putMany, seedBuyerWithAddr, seedCatalog, seedDoc } from "./_helpers.ts";

test("A-02: Shared CloudBase FROM_OPENID / WX_FROM_OPENID priority, forced mp_client isolation, and prod app non-spoofing", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), fakeTcbDb = makeTcbDatabaseFromMemory(db);
  const mockTcbSdk: TcbSdkLike = { SYMBOL_CURRENT_ENV: "env-shared", init: () => ({ database: () => fakeTcbDb }), getCloudbaseContext: (c) => (c as Record<string, unknown> | undefined) ?? {} };
  const resolvedCtx = requestContextStorage.run({ WX_OPENID: "oid_host", WX_APPID: "wx_host", WX_UNIONID: "uid_host", WX_FROM_OPENID: "oid_shared_buyer", WX_FROM_APPID: "wx_buyer_shared", WX_FROM_UNIONID: "uid_shared" }, () => createTcbCloudAdapter(mockTcbSdk).getWXContext());
  assert.equal(resolvedCtx.OPENID, "oid_shared_buyer"); assert.equal(resolvedCtx.APPID, "wx_buyer_shared"); assert.equal(resolvedCtx.UNIONID, "uid_shared");
  const mkProdHandler = (wxCtx: Record<string, string>) => createCloudMainHandler({
    wxCloud: { DYNAMIC_CURRENT_ENV: "env-shared", init() {}, database: () => fakeTcbDb, getWXContext: () => wxCtx } as CloudBaseSdkLike,
    sdkFlavor: "tcb", ports, adminJwtSecret: TEST_SECRET, appByAppId: { wx_buyer_app: "mp-buyer", wx_weaver_app: "mp-weaver" }, env: { NODE_ENV: "production", WXTZ_ALLOW_MOCK_PORTS: "true" },
  });
  for (const [ctx, ev] of [
    [{ FROM_OPENID: "oid_secondary_mp", FROM_APPID: "wx_buyer_app" }, { action: "cron.dispatchTick", payload: {} }],
    [{ FROM_APPID: "wx_buyer_app" }, { action: "webhook.wxpay", payload: { orderId: "o1", wxTransactionId: "tx1" } }],
    [{ OPENID: "oid_no_appid" }, { action: "auth.login", app: "mp-weaver" as const, payload: { phone: "13800001111" } }],
  ] as const) {
    const r = await mkProdHandler(ctx)(ev);
    assert.equal(r.ok, false); assert.equal(r.code, ERROR_CODES.FORBIDDEN);
  }
});

test("A-04 & A-05: Global login rate-limit, locked bucket preservation, web-login no-leak, JWT device/passcode revocation, and refresh fail-closed", async () => {
  const baseNow = Date.UTC(2035, 5, 1, 0, 0, 0);
  const h = createHarness({ now: baseNow, extra: { adminPasscode: "PasscodeWave3#2026", invocationSource: "http_gateway" } });
  const webLogin = await h.callOk("admin.login", { passcode: "PasscodeWave3#2026", deviceLabel: "admin-web-f3b3" }, { nowUtcMs: baseNow });
  assert.equal(typeof webLogin.token, "string"); assert.equal(webLogin.deviceId, undefined); assert.equal(webLogin.refreshToken, undefined);
  assert.deepEqual(await h.callOk("admin.listDeviceSessions", {}, { adminToken: webLogin.token, nowUtcMs: baseNow + 100 }), []);
  const statelessLogin = await h.callOk("admin.login", { passcode: "PasscodeWave3#2026", issueRefreshToken: false }, { nowUtcMs: baseNow + 200 });
  assert.equal(statelessLogin.deviceId, undefined);
  assert.deepEqual(await h.callOk("admin.listDeviceSessions", {}, { adminToken: statelessLogin.token, nowUtcMs: baseNow + 300 }), []);
  const paired = await h.callOk("admin.login", { passcode: "PasscodeWave3#2026", issueRefreshToken: true, deviceType: "chrome_ext", deviceName: "主控插件" }, { nowUtcMs: baseNow + 400 });
  assert.ok(String(paired.deviceId).startsWith("dev_")); assert.ok(String(paired.refreshToken).startsWith("wxtzrt_"));
  assert.equal((await h.callOk("admin.listDeviceSessions", {}, { adminToken: webLogin.token, nowUtcMs: baseNow + 500 })).length, 1);
  await h.callOk("admin.revokeDeviceSession", { deviceId: paired.deviceId }, { adminToken: webLogin.token, nowUtcMs: baseNow + 600 });
  for (const act of ["admin.overview", "admin.systemHealthCheck"]) assert.equal((await h.callErr(act, {}, { adminToken: paired.token, nowUtcMs: baseNow + 700 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: webLogin.token, adminPasscode: "RotatedPass#2027", nowUtcMs: baseNow + 800 })).code, ERROR_CODES.FORBIDDEN);
  const paired2 = await h.callOk("admin.login", { passcode: "PasscodeWave3#2026", persistDevice: true, deviceLabel: "doudian-copilot" }, { nowUtcMs: baseNow + 900 });
  for (const badPass of ["", "short"]) assert.equal((await h.callErr("admin.refreshSession", { deviceId: paired2.deviceId, refreshToken: paired2.refreshToken }, { adminPasscode: badPass, nowUtcMs: baseNow + 1000 })).code, ERROR_CODES.FORBIDDEN);
  const rlNow = baseNow + 2 * HOUR_MS;
  for (let i = 0; i < 50; i++) assert.equal((await h.callErr("admin.login", { passcode: "wrong-pass", operatorId: `rot_op_${i}` }, { nowUtcMs: rlNow + i })).code, ERROR_CODES.FORBIDDEN);
  const blockedValid = await h.callErr("admin.login", { passcode: "PasscodeWave3#2026", operatorId: "rot_op_fresh" }, { nowUtcMs: rlNow + 100 });
  assert.equal(blockedValid.code, ERROR_CODES.FORBIDDEN); assert.match(blockedValid.message, /次数过多/);
  const evictNow = rlNow + 2 * HOUR_MS;
  for (let i = 0; i < 20; i++) await h.callErr("admin.login", { passcode: "wrong", operatorId: "locked_victim" }, { nowUtcMs: evictNow + i });
  for (let i = 0; i < 2100; i++) await h.callErr("reviewer.login", { username: `noise_rev_${i}`, password: "wrong" }, { app: "mp-weaver", openid: "oid_noise", nowUtcMs: evictNow + 100 + i });
  const stillLocked = await h.callErr("admin.login", { passcode: "PasscodeWave3#2026", operatorId: "locked_victim" }, { nowUtcMs: evictNow + 3000 });
  assert.equal(stillLocked.code, ERROR_CODES.FORBIDDEN); assert.match(stillLocked.message, /次数过多/);
});

test("F-01, F-02 & F-03: -CUST StyleDoc sync, liveSafeStockPlan weaver filter + tax brake, and zero fake warehouse poisoning", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const basePub = { skuCode: "TZ-BEAR-01", title: "手工钩织原创小熊挂件礼盒装", patternId: "pat_sasa_01", standardMin: 120, yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }], craftFeeFen: 2000, yarnPoolAccrualFen: 300, priceFen: 5800 };
  const pubCust = await h.admin("admin.publishUnifiedCatalogItem", { ...basePub, customCraftBonusFen: 500, enableCustomEmbroiderySku: true, customEmbroideryExtraFen: 1000 });
  const custStyle = await h.db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-BEAR-01-CUST"));
  assert.ok(custStyle); assert.equal(custStyle.craftFeeFen, asFen(2500)); assert.equal(custStyle.standardMin, 120); assert.equal(custStyle.status, "active"); assert.equal(pubCust.customStyle?._id, "TZ-BEAR-01-CUST");
  await h.admin("admin.publishUnifiedCatalogItem", { ...basePub, enableCustomEmbroiderySku: false });
  assert.equal((await h.db.get<StyleDoc>(COLLECTIONS.STYLES, asSkuCode("TZ-BEAR-01-CUST")))?.status, "archived");
  const todayYmd = formatCstYmd(h.now);
  for (const [id, uo, qty] of [
    ["usr_w_live_ok", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", restDays: [] }, 2],
    ["usr_w_live_rest", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", restDays: [todayYmd] }, 4],
    ["usr_w_mp_only", { pool: "mp" }, 7],
    ["usr_w_live_off", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", acceptingOrders: false }, 5],
  ] as Array<[string, Partial<UserDoc>, number]>) {
    await h.db.put(COLLECTIONS.USERS, mkWeaver(id, { shippingMode: "auto_pickup", acceptingOrders: true, dailyCapacityMin: 240, ...uo }));
    await h.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(id, "TZ-SASA-01", { availableQty: qty }));
  }
  const planNormal = await h.admin("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" });
  assert.equal(planNormal["TZ-SASA-01"].readyStock, 2); assert.ok(planNormal["TZ-SASA-01"].craftCapacity > 0); assert.equal(planNormal["TZ-SASA-01"].taxBrake.brakeLevel, "normal");
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_tax_brake_95k", { legalEntityId: "sole_prop", status: "paid", totalPaidFen: asFen(9_600_000), paidAt: h.now, createdAt: h.now }));
  const planHardStop = await h.admin("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" });
  assert.equal(planHardStop["TZ-SASA-01"].readyStock, 2); assert.equal(planHardStop["TZ-SASA-01"].craftCapacity, 0);
  assert.equal(planHardStop["TZ-SASA-01"].totalSafeQty, 2); assert.equal(planHardStop["TZ-SASA-01"].taxBrake.brakeLevel, "hard_stop");
  const prevEnv = process.env.NODE_ENV; process.env.NODE_ENV = "production";
  try {
    await h.admin("admin.updateSettings", { warehouse: { returnAddr: "广东省深圳市南山区粤海街道真实退货仓 8 号" } });
    const whDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "warehouse");
    assert.ok(whDoc); assert.equal((whDoc.value as Record<string, unknown>).contactPhone, undefined); assert.equal((whDoc.value as Record<string, unknown>).city, undefined);
    assert.equal((whDoc.value as Record<string, unknown>).fullAddress, "广东省深圳市南山区粤海街道真实退货仓 8 号");
    await assert.rejects(() => getDefaultSampleWarehouseAddress(h.db, "production"), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR);
  } finally { process.env.NODE_ENV = prevEnv; }
});

test("F-05: WxPay PROCESSING async refund, 25m unpaid grace + late-pay recovery, confirming deadlock recovery, and entity-scoped settlement incl. return_advance", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_f05", "13900005555");
  const { privateKey: platformPrivPem, publicKey: platformPubPem, apiV3Key } = createWxPayTestCrypto();
  const ord1 = mkOrder("ord_async_ref_1", { buyerUserId: buyerId, status: "paid", paidAt: h.now });
  await putMany(h.db, [[COLLECTIONS.ORDERS, ord1], [COLLECTIONS.PAYMENTS, mkPayment(ord1._id, { buyerUserId: buyerId, status: "paid", paidAt: h.now })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_async_ref_1", { orderIds: [ord1._id], buyerUserId: buyerId, status: "waiting_dispatch" })]]);
  const procRef = await requestMpBuyerRefund(h.db, { orderId: ord1._id, buyerUserId: buyerId, reason: "拍错了", paymentPort: { ...h.ports.payment, initiateRefund: async (p) => ({ wxRefundId: `wx_proc_${p.outRefundNo}`, status: "PROCESSING" as const }) }, nowUtcMs: h.now + 1000 });
  assert.equal(procRef.status, "refunding"); assert.equal(procRef.wxRefundId, `wx_proc_${procRef._id}`);
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === procRef._id)).length, 0);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1._id))?.status, "paid");
  const whSecrets = { wxpayPlatformPublicKeyPem: platformPubPem, wxpayApiV3Key: apiV3Key };
  const successEnv = makeSignedWxPayEvent({ platformPrivateKeyPem: platformPrivPem, apiV3Key, eventType: "REFUND.SUCCESS", nowUtcMs: h.now + 2000, payload: { out_refund_no: procRef._id, out_trade_no: `WXTZ_${ord1._id}`, refund_id: "wx_final_001", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } } });
  const whOk = await h.callOk("webhook.wxpay", successEnv, { invocationSource: "http_gateway", webhookSecrets: whSecrets, nowUtcMs: h.now + 2000 });
  assert.equal(whOk.refundHandled?.refundStatus, "succeeded");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, procRef._id))?.status, "succeeded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1._id))?.status, "refunded");
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === procRef._id)).length, 1);
  await h.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_abn_1", "ord_abn_1", "pkg_abn_1", { status: "refunding", createdAt: h.now }));
  const abnEnv = makeSignedWxPayEvent({ platformPrivateKeyPem: platformPrivPem, apiV3Key, eventType: "REFUND.ABNORMAL", nowUtcMs: h.now + 3000, payload: { out_refund_no: "ref_abn_1", refund_status: "ABNORMAL" } });
  const whAbn = await h.callOk("webhook.wxpay", abnEnv, { invocationSource: "http_gateway", webhookSecrets: whSecrets, nowUtcMs: h.now + 3000 });
  assert.equal(whAbn.refundHandled?.refundStatus, "failed"); assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_abn_1")))?.status, "failed");
  const ordLate = mkOrder("ord_late_grace", { buyerUserId: buyerId, receiverAddrId: addrId, productId: "prod_mto_01", status: "unpaid", createdAt: h.now, updatedAt: h.now });
  await h.db.insert(COLLECTIONS.ORDERS, ordLate); await h.db.insert(COLLECTIONS.PAYMENTS, mkPayment(ordLate._id, { buyerUserId: buyerId, status: "init" }));
  assert.equal((await sweepExpiredUnpaidOrders(h.db, h.now + 18 * MINUTE_MS)).closedOrders, 0);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordLate._id))?.status, "unpaid");
  assert.equal((await sweepExpiredUnpaidOrders(h.db, h.now + 26 * MINUTE_MS)).closedOrders, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordLate._id))?.status, "closed");
  const lateRec = await handleWxPaySuccessWebhook(h.db, { orderId: ordLate._id, wxTransactionId: "WX_LATE_REC_1", nowUtcMs: h.now + 27 * MINUTE_MS });
  assert.equal(lateRec.alreadyProcessed, false); assert.equal(lateRec.manualHoldReason, "late_pay_after_close");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordLate._id))?.status, "paid");
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ordLate._id)))?.status, "paid");
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPay(ordLate._id)));
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(lateRec.packageId)))?.status, "manual_hold");
  assert.equal((await handleWxPaySuccessWebhook(h.db, { orderId: ordLate._id, wxTransactionId: "WX_LATE_REC_1", nowUtcMs: h.now + 28 * MINUTE_MS })).alreadyProcessed, true);
  const dbS = new InMemoryDb(), card = encryptBankCard("6214830012349988", TEST_BANK_KEY);
  await dbS.put(COLLECTIONS.USERS, mkWeaver("usr_s_w1", { realName: "林一", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await dbS.put(COLLECTIONS.USERS, mkWeaver("usr_s_w2", { realName: "陈二", bankName: "工行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await dbS.seedBatch(async () => {
    await seedDoc(dbS, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sp_ret", { channel: "douyin_online", legalEntityId: "sole_prop", assignedWeaverId: "usr_s_w1", status: "signed", itemsSnapshot: [mkSnap({ standardMin: 120, craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300) })] }));
    await dbS.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_sp_ret", { fulfillMode: "douyin_online", status: "signed", carrierCode: "yuantong", trackingNo: "YT_SP_RET_01", pickedUpAt: T0 - DAY_MS }));
  });
  await recordDouyinReturnAtStation(dbS, { packageId: "pkg_sp_ret", adminUserId: "usr_admin", advanceFen: asFen(1000), nowUtcMs: T0 });
  await dbS.seedBatch(async () => {
    await seedDoc(dbS, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ltd_1", { legalEntityId: "ltd", assignedWeaverId: "usr_s_w2", status: "settled_ready" }));
    await dbS.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ltd_1", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_LTD_1", pickedUpAt: T0 - DAY_MS }));
  });
  await accrueSettledPackage(dbS, { packageId: "pkg_ltd_1", weaverId: "usr_s_w2", legalEntityId: "ltd", craftFeeFen: asFen(2400), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 100 });
  const ltdBatch = await createSettlementBatchAndExportBankCsv(dbS, T0 + 200, TEST_BANK_KEY, "ltd");
  assert.equal(ltdBatch.payeeCount, 1); assert.equal(ltdBatch.totalAmountFen, asFen(2400));
  await dbS.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(ltdBatch.batchId), () => true, (b) => ({ ...b, status: "confirming", confirmingAt: T0 + 250 }));
  assert.equal((await voidSettlementBatch(dbS, { batchId: ltdBatch.batchId, reason: "核销进程异常中止重开", now: T0 + 250 + 6 * MINUTE_MS })).status, "voided");
  const spBatch = await createSettlementBatchAndExportBankCsv(dbS, T0 + 10 * MINUTE_MS, TEST_BANK_KEY, "sole_prop");
  assert.equal(spBatch.payeeCount, 1); assert.equal(spBatch.totalAmountFen, asFen(1000));
  assert.equal((await confirmSettlementBatchPaid(dbS, spBatch.batchId, T0 + 11 * MINUTE_MS)).paidPayees, 1);
  await dbS.seedBatch(async () => {
    await seedDoc(dbS, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ltd_w1", { legalEntityId: "ltd", assignedWeaverId: "usr_s_w1", status: "settled_ready" }));
    await dbS.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ltd_w1", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_LTD_W1", pickedUpAt: T0 - DAY_MS }));
  });
  await accrueSettledPackage(dbS, { packageId: "pkg_ltd_w1", weaverId: "usr_s_w1", legalEntityId: "ltd", craftFeeFen: asFen(1500), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 12 * MINUTE_MS });
  const ltdBatch2 = await createSettlementBatchAndExportBankCsv(dbS, T0 + 13 * MINUTE_MS, TEST_BANK_KEY, "ltd");
  assert.equal(ltdBatch2.payeeCount, 2);
  await dbS.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(ltdBatch2.batchId), () => true, (b) => ({ ...b, status: "confirming", confirmingAt: T0 + 14 * MINUTE_MS }));
  const resumed = await confirmSettlementBatchPaid(dbS, ltdBatch2.batchId, T0 + 15 * MINUTE_MS, { failedWeaverIds: [asUserId("usr_s_w2")], failReasons: { usr_s_w2: "银行卡户名不符退票" } });
  assert.equal(resumed.paidPayees, 1); assert.equal(resumed.failedPayees, 1);
  assert.equal((await dbS.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(ltdBatch2.batchId)))?.status, "paid");
  assert.equal((await dbS.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_s_w2")))?.payableBalanceFen, asFen(2400));
  assert.equal((await reconcileAllWeaverAccounts(dbS)).ok, true);
});

test("F-06 & F-07: MP manual_hold refund, pending_review seal freeze, strict cancelPickup, multi-order loss retry, releaseAftersaleHold & reassignManualHold restock", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_b_f06", "13900006666");
  const { userId: wId } = await onboardWeaver(h, { openid: "oid_w_f06", phone: "13800006666", weaverNo: "ZJ26606" });
  await putMany(h.db, [
    [COLLECTIONS.BAG_STICKERS, mkSticker("BAG-F06-1", wId, { batchId: "B_F06" })], [COLLECTIONS.ORDERS, mkOrder("ord_mh_pre", { buyerUserId: buyerId })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_pre", { orderIds: ["ord_mh_pre"], buyerUserId: buyerId, status: "manual_hold" })],
  ]);
  assert.equal((await requestMpBuyerRefund(h.db, { orderId: "ord_mh_pre", buyerUserId: buyerId, reason: "现货失效取消", paymentPort: h.ports.payment, nowUtcMs: h.now })).status, "succeeded");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_mh_pre")))?.status, "cancelled_full");
  await putMany(h.db, [[COLLECTIONS.ORDERS, mkOrder("ord_mh_post", { buyerUserId: buyerId })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_post", { orderIds: ["ord_mh_post"], buyerUserId: buyerId, assignedWeaverId: wId, status: "manual_hold" })]]);
  const refMhPost = await requestMpBuyerRefund(h.db, { orderId: "ord_mh_post", buyerUserId: buyerId, reason: "多次取件失败申请退款", nowUtcMs: h.now + 100 });
  assert.equal(refMhPost.status, "pending_review"); assert.equal(refMhPost.trigger, "buyer_in_making");
  assert.equal((await resolvePendingRefundByAdmin(h.db, { refundId: refMhPost._id, adminUserId: "usr_admin", approve: true, paymentPort: h.ports.payment, nowUtcMs: h.now + 200 })).status, "succeeded");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_mh_post")))?.status, "cancelled_made");
  await putMany(h.db, [[COLLECTIONS.ORDERS, mkOrder("ord_seal_freeze", { buyerUserId: buyerId })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_seal_freeze", { orderIds: ["ord_seal_freeze"], buyerUserId: buyerId, assignedWeaverId: wId, status: "awaiting_seal" })]]);
  const refFreeze = await requestMpBuyerRefund(h.db, { orderId: "ord_seal_freeze", buyerUserId: buyerId, reason: "想改颜色", nowUtcMs: h.now + 300 });
  const frozenPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_seal_freeze"));
  assert.equal(frozenPkg?.aftersaleState, "pending_review"); assert.deepEqual(frozenPkg?.aftersaleOrderIds, ["ord_seal_freeze"]);
  assert.equal((await h.weaverErr("oid_w_f06", "weaver.sealAndSubmit", { packageId: "pkg_seal_freeze", bagStickerCode: "BAG-F06-1", sealedPhotoFileId: "cloud://sealed_1.jpg" })).code, ERROR_CODES.INVALID_STATE_TRANSITION);
  await resolvePendingRefundByAdmin(h.db, { refundId: refFreeze._id, adminUserId: "usr_admin", approve: false, nowUtcMs: h.now + 400 });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_seal_freeze")))?.aftersaleState, undefined);
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_strict_cancel", { buyerUserId: buyerId })], [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_strict_cancel", { orderIds: ["ord_strict_cancel"], buyerUserId: buyerId, assignedWeaverId: wId, status: "ready_to_ship" })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_strict_cancel", { status: "pickup_scheduled", kuaidi100TaskId: "kd_task_fail", kuaidi100OrderId: "kd_ord_fail" })],
  ]);
  const refStrict = await requestMpBuyerRefund(h.db, { orderId: "ord_strict_cancel", buyerUserId: buyerId, reason: "退单", nowUtcMs: h.now + 500 });
  await assert.rejects(() => resolvePendingRefundByAdmin(h.db, { refundId: refStrict._id, adminUserId: "usr_admin", approve: true, paymentPort: h.ports.payment, logisticsPort: { ...h.ports.logistics, cancelPickup: async () => { throw new Error("Kuaidi100 cancel failed: courier already en route"); } }, nowUtcMs: h.now + 600 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  assert.deepEqual([(await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_strict_cancel")))?.status, (await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_strict_cancel")))?.status, (await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, refStrict._id))?.status, await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wId, "TZ-SASA-01"))], ["ready_to_ship", "pickup_scheduled", "pending_review", null]);
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_ml_1", { buyerUserId: buyerId, status: "fulfilled", totalPaidFen: asFen(4000) })], [COLLECTIONS.ORDERS, mkOrder("ord_ml_2", { buyerUserId: buyerId, status: "fulfilled", totalPaidFen: asFen(6000) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_ml_1", { buyerUserId: buyerId, amountFen: asFen(4000), status: "paid" })], [COLLECTIONS.PAYMENTS, mkPayment("ord_ml_2", { buyerUserId: buyerId, amountFen: asFen(6000), status: "paid" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ml_loss", { orderIds: ["ord_ml_1", "ord_ml_2"], buyerUserId: buyerId, assignedWeaverId: wId, status: "shipped" })], [COLLECTIONS.SHIPMENTS, mkShipment("pkg_ml_loss", { status: "in_transit" })],
  ]);
  let callNo = 0;
  const flakyPort = { ...h.ports.payment, async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) { callNo++; assert.ok(p.refundFen <= p.totalFen); if (callNo === 2) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "Transient 2nd refund timeout"); return { wxRefundId: `wx_ml_${p.outRefundNo}`, status: "SUCCESS" as const }; } };
  await assert.rejects(() => recordPackageLogisticsLoss(h.db, { packageId: "pkg_ml_loss", adminUserId: "usr_admin", paymentPort: flakyPort, nowUtcMs: h.now + 700 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR);
  const lossRef1 = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_loss_pkg_ml_loss")), lossRef2 = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_loss_pkg_ml_loss_1"));
  assert.equal(lossRef1?.status, "succeeded"); assert.equal(lossRef1?.amountFen, asFen(4000));
  assert.equal(lossRef2?.status, "refunding"); assert.equal(lossRef2?.amountFen, asFen(6000)); assert.equal(lossRef2?.orderId, "ord_ml_2");
  assert.equal((await resolvePendingRefundByAdmin(h.db, { refundId: "ref_loss_pkg_ml_loss_1", adminUserId: "usr_admin", approve: true, paymentPort: flakyPort, nowUtcMs: h.now + 800 })).status, "succeeded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_ml_2")))?.status, "refunded");
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_hold", { status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: ["DY_REL_1"] }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rel_hold", { status: "pickup_scheduled", trackingNo: "STALE_YT_999", carrierCode: "yuantong", kuaidi100TaskId: "kd_stale" }));
  assert.equal((await releaseAftersaleHold(h.db, { packageId: "pkg_rel_hold", adminUserId: "usr_admin", nowUtcMs: h.now + 900 })).aftersaleState, undefined);
  const shipAfterRel = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_rel_hold"));
  assert.equal(shipAfterRel?.status, "ready_to_ship"); assert.equal(shipAfterRel?.trackingNo, undefined);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_restock", { status: "manual_hold", assignedWeaverId: wId, bagQrCode: "BAG-F06-1", isReadyStockReuse: false }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_mh_restock", { status: "ready_to_ship" }));
  await reassignManualHoldPackage(h.db, { packageId: asPackageId("pkg_mh_restock"), nowUtcMs: h.now + 1000 });
  assert.equal((await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wId, "TZ-SASA-01")))?.availableQty, 1);
});

test("F-08: Sellability weaver filter (resting/inactive/low-credit) and upsertWeaverProfile phone norm, Lock-1 & reservedQty preservation", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver("usr_w_rest_mp", { restDays: [formatCstYmd(h.now)] })], [COLLECTIONS.USERS, mkWeaver("usr_w_low_mp", { creditScore: 40 })],
    [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_rest_mp", "TZ-SASA-01", { availableQty: 3 })], [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_low_mp", "TZ-SASA-01", { availableQty: 2 })],
  ]);
  const sellOut = await h.callOk("buyer.checkSellability", { productId: "prod_rs_01", qty: 1 });
  assert.equal(sellOut.sellable, false); assert.equal(sellOut.availableReadyUnits, 0);
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_good_mp"));
  await h.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_good_mp", "TZ-SASA-01", { availableQty: 1 }));
  const sellOk = await h.callOk("buyer.checkSellability", { productId: "prod_rs_01", qty: 1 });
  assert.equal(sellOk.sellable, true); assert.equal(sellOk.availableReadyUnits, 1);
  const baseProf = { userId: asUserId("usr_prof_f08"), realName: "周织女", weaverNo: "ZJ26808", pool: "live" as const, doudianShopId: "D1", doudianAddrSyncState: "synced" as const, sendAddress: { contactPhone: "+86 138 0099 8877", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚 1 号" } };
  const created = await upsertWeaverProfileService(h.db, { ...baseProf, phone: "+86 138-0099-8877", stockBySku: { "TZ-SASA-01": 2 } }, { now: h.now });
  assert.equal(created.user.phone, "13800998877"); assert.equal(created.address.contactPhone, "13800998877");
  const sid = weaverStockId("usr_prof_f08", "TZ-SASA-01");
  await h.db.seedBatch(async () => {
    await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_res_keep", { status: "paid", reservedStockDocId: sid }));
    await reserveReadyStock(h.db, { weaverId: asUserId("usr_prof_f08"), skuCode: asSkuCode("TZ-SASA-01"), orderId: asOrderId("ord_res_keep"), qty: 1, nowUtcMs: h.now });
    await commitPaidStockReservationStrict(h.db, { orderId: asOrderId("ord_res_keep"), packageId: asPackageId("pkg_res_keep"), stockDocId: sid, qty: 1, nowUtcMs: h.now });
  });
  await upsertWeaverProfileService(h.db, { ...baseProf, phone: "13800998877", stockBySku: { "TZ-SASA-01": 3 } }, { now: h.now + 100 });
  const stkAfter = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid);
  assert.equal(stkAfter?.availableQty, 3); assert.equal(stkAfter?.reservedQty, 1); assert.equal(stkAfter?.reservations.length, 1); assert.equal(stkAfter?.items.length, 4);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_lock1_f08", { channel: "douyin_online", assignedWeaverId: "usr_prof_f08", status: "making" }));
  await assert.rejects(() => upsertWeaverProfileService(h.db, { ...baseProf, phone: "13800998877", pool: "mp", sendAddress: { province: "浙江省", city: "杭州市", district: "余杭区", detail: "新地址 99 号" } }, { now: h.now + 200 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
});

test("C-03, C-05, C-07, C-08 & C-09: recruitPolicy region sync, weaverNo preflight fallback, overview funnel filter, bag replenish idempotency, mixed yarn freight", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.admin("admin.setConfig", { key: "recruitPolicy", value: { passPercentile: 30, regionGates: [{ key: "jzh", name: "江浙沪", open: true }, { key: "south_central", name: "次圈", open: false }, { key: "national", name: "全国", open: true }] } });
  const activeRegions = ((await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruit"))?.value as { activeRecruitRegions?: string[] })?.activeRecruitRegions ?? [];
  assert.deepEqual([...activeRegions].sort(), ["jzh", "north", "nw", "sw_ygc"]);
  await h.weaver("oid_bj_c03", "auth.login", { phone: "13800003333", nickname: "北京织女" });
  assert.equal((await h.weaver("oid_bj_c03", "weaver.funnelStep1", { province: "北京市", city: "北京市", quizCorrectCount: 8, portfolioPhotoFileIds: ["cloud://p1.jpg", "cloud://p2.jpg", "cloud://p3.jpg"] })).silentPool, "priority");
  const { userId: wPrefId } = await onboardWeaver(h, { openid: "oid_w_c05", phone: "13800005505", weaverNo: "ZJ26505", pool: "live", markSynced: true });
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c05_dy", { channel: "douyin_online", assignedWeaverId: wPrefId, status: "making" }));
  const preflight = await h.admin("admin.checkWeaverAddressDeletePreflight", { weaverNo: "ZJ26505" });
  assert.equal(preflight.userId, wPrefId); assert.equal(preflight.canDelete, false); assert.deepEqual(preflight.inFlightPackageIds, ["pkg_c05_dy"]);
  const bjUser = (await h.db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverOpenid: "oid_bj_c03" }))[0]!;
  assert.ok((await h.admin("admin.overview")).funnelCandidates.some((f: RecruitFunnelDoc) => f.userId === bjUser._id));
  await h.admin("admin.funnelPassPortfolio", { userId: bjUser._id });
  assert.equal((await h.admin("admin.overview")).funnelCandidates.some((f: RecruitFunnelDoc) => f.userId === bjUser._id), false);
  const rep1 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wPrefId, mode: "solo", qty: 30, idempotencyKey: "idem_bag_1" });
  const rep2 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wPrefId, mode: "solo", qty: 30, idempotencyKey: "idem_bag_1" });
  assert.equal(rep1.batchId, rep2.batchId); assert.equal(rep2.idempotentReplay, true);
  assert.equal((await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: wPrefId, status: "unused" })).length, 80);
  const { userId: wDupId } = await onboardWeaver(h, { openid: "oid_w_c08b", phone: "13800005508", weaverNo: "ZJ26508" });
  const rFast1 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wDupId, mode: "yarn", qty: 30 }, h.now + 10_000);
  const rFast2 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wDupId, mode: "yarn", qty: 30 }, h.now + 15_000);
  assert.equal(rFast1.batchId, rFast2.batchId); assert.equal(rFast2.idempotentReplay, true);
  assert.equal((await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: wDupId, status: "unused" })).length, 80);
  await h.db.put(COLLECTIONS.YARN_CATALOG, mkYarn("ACC-MIX-01", { itemType: "accessory_kit", isBase12: false, isMaterialPack: false, unitCostFen: asFen(300) }));
  await seedDoc(h.db, COLLECTIONS.WEAVER_ACCOUNTS, { _id: weaverAccountId(wPrefId), userId: wPrefId, depositFen: ZERO_FEN, payableBalanceFen: ZERO_FEN, yarnPoolBalanceFen: asFen(5000), version: 1, updatedAt: h.now });
  const addrW = (await h.db.findWhere(COLLECTIONS.ADDRESSES, { ownerUserId: wPrefId, type: "weaver_send" }))[0]!;
  const mixedClaim = await submitWeeklyYarnClaim(h.db, { weaverId: wPrefId, sendAddrId: addrW._id, items: [{ yarnCode: "YARN-WHITE-01", qty: 1 }, { yarnCode: "ACC-MIX-01", qty: 1 }], shippingFeeFen: asFen(250), skeinRedeemUnitFen: asFen(510), nowUtcMs: h.now });
  assert.equal(mixedClaim.poolDebitFen, asFen(1060));
});

test("Q-04 & Q-06: Starvation fixes (restock watch, cancel_pickup_pending, monthEarnedFen, catalog/cache) and main.ts breaker error classification", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  await putMany(h.db, [[COLLECTIONS.STYLES, mkStyle("SKU-OOS-OLD", { status: "archived" })], [COLLECTIONS.STYLES, mkStyle("SKU-RESTOCKED", { status: "active" })], [COLLECTIONS.USERS, mkWeaver("usr_w_restock")], [COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_restock", "SKU-RESTOCKED", { availableQty: 2, items: [{ sourceType: "cancelled_order", createdAt: T0 }, { sourceType: "cancelled_order", createdAt: T0 }] })]]);
  for (let i = 0; i < 110; i++) await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: asNotificationId(`ntf_oos_${i}`), userId: asUserId(`usr_b_oos_${i}`), channel: "restock_watch", scene: "restock_reminder", skuCode: asSkuCode("SKU-OOS-OLD"), status: "watching", payload: { title: "旧缺货款" }, createdAt: h.now - 10_000 + i, updatedAt: h.now - 10_000 + i });
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_b_lucky", { buyerOpenid: "oid_b_lucky", roles: ["buyer"], funnelStage: "none", acceptingOrders: false }));
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: asNotificationId("ntf_restocked_1"), userId: asUserId("usr_b_lucky"), channel: "restock_watch", scene: "restock_reminder", skuCode: asSkuCode("SKU-RESTOCKED"), status: "watching", payload: { title: "新补货款" }, createdAt: h.now, updatedAt: h.now });
  assert.equal((await sweepRestockWatchNotifications(h.db, { notifyPort: h.ports.notify, now: h.now + 100 })).notifiedCount, 1);
  assert.equal((await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId("ntf_restocked_1")))?.status, "notified");
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_urgent_cancel", { status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", updatedAt: h.now - DAY_MS }));
  for (let i = 0; i < 65; i++) await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_pr_${i}`, { status: "making", aftersaleState: "pending_review", updatedAt: h.now + i }));
  assert.ok((await h.admin("admin.overview")).aftersaleCases.some((c: { packageId: string }) => c.packageId === "pkg_urgent_cancel"));
  const { userId: wEarnId } = await onboardWeaver(h, { openid: "oid_w_earn", phone: "13800009901", weaverNo: "ZJ26901" });
  await h.db.seedBatch(async () => {
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cur_month", { assignedWeaverId: wEarnId, status: "settled", signedAt: h.now - DAY_MS, updatedAt: h.now - DAY_MS }));
    await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_cur_month", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_CUR_MONTH", pickedUpAt: h.now - 2 * DAY_MS }));
    for (let i = 0; i < 110; i++) {
      const pid = `pkg_prev_month_${i}`;
      await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { assignedWeaverId: wEarnId, status: "settled", signedAt: h.now - 40 * DAY_MS, updatedAt: h.now + 1000 + i }));
      await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pid, { status: "signed", carrierCode: "yuantong", trackingNo: `YT_PREV_MONTH_${i}`, pickedUpAt: h.now - 41 * DAY_MS }));
    }
  });
  assert.equal((await h.weaver("oid_w_earn", "weaver.dashboard")).account.monthEarnedFen, asFen(2800));
  const catH = createHarness();
  await seedCatalog(catH.db, { now: catH.now, products: false });
  await catH.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_cat"));
  for (let i = 0; i < 510; i++) await catH.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock(`usr_w_dead_${i}`, `SKU_DEAD_${i}`));
  await catH.db.insert(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_cat", "TZ-SASA-01", { availableQty: 3 }));
  for (let i = 0; i < 205; i++) await catH.db.put<ProductDoc>(COLLECTIONS.PRODUCTS, mkProduct(`prod_bulk_${i}`, { title: `挂件 ${i}`, coverFileIds: [], detailFileIds: [], etaText: "3天", sortOrder: 300 - i, updatedAt: catH.now }));
  const cat1 = await catH.callOk("buyer.listCatalog", { includeSellability: true }, { nowUtcMs: catH.now });
  assert.equal(cat1.products.length, 205); assert.equal(cat1.products[0]._id, "prod_bulk_204"); assert.equal(cat1.readyStockBySku["TZ-SASA-01"], 3);
  await catH.admin("admin.upsertProduct", { _id: "prod_bulk_204", skuCode: "TZ-SASA-01", saleType: "made_to_order", title: "刚刚改名的新品", priceFen: 5800, sortOrder: 1, isOnSale: true }, catH.now + 500);
  assert.equal((await catH.callOk("buyer.listCatalog", { includeSellability: true }, { nowUtcMs: catH.now + 1000 })).products[0].title, "刚刚改名的新品");
  const { privateKey: mchPrivPem } = createWxPayTestCrypto();
  const dbQ6 = new InMemoryDb(), fakeTcbQ6 = makeTcbDatabaseFromMemory(dbQ6);
  let wxFetchHits = 0;
  const mainQ6 = createCloudMainHandler({
    wxCloud: { DYNAMIC_CURRENT_ENV: "env-q6", init() {}, database: () => fakeTcbQ6, getWXContext: () => ({}) }, sdkFlavor: "tcb", adminJwtSecret: TEST_SECRET,
    env: { NODE_ENV: "test", WXTZ_WXPAY_MCH_ID: "1600000001", WXTZ_WXPAY_APP_ID: "wx_buyer_q6", WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL001", WXTZ_WXPAY_PRIVATE_KEY_PEM: mchPrivPem, WXTZ_WXPAY_NOTIFY_URL: "https://example.com/webhook/wxpay" },
    fetchImpl: (async () => { wxFetchHits++; return { ok: true, status: 200, text: async () => JSON.stringify({ refund_id: "wx_ok_after_val", status: "SUCCESS" }) } as Response; }) as typeof fetch,
  });
  assert.equal((await mainQ6({ httpMethod: "POST", path: "/wxtz-api", body: JSON.stringify({ action: "admin.overview", payload: {} }) })).statusCode, 200);
  const directJwt = signAdminJwt({ sub: "usr_admin", role: "admin", exp: Date.now() + HOUR_MS }, TEST_SECRET);
  const seedRef = async (tag: string, paid: number, refAmt: number) => {
    await putMany(dbQ6, [[COLLECTIONS.ORDERS, mkOrder(`ord_${tag}`, { status: "paid", totalPaidFen: asFen(paid) })], [COLLECTIONS.PAYMENTS, mkPayment(`ord_${tag}`, { mchId: "1600000001", amountFen: asFen(paid), status: "paid" })], [COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_${tag}`, { orderIds: [`ord_${tag}`], status: "signed" })], [COLLECTIONS.SHIPMENTS, mkShipment(`pkg_${tag}`, { status: "signed", carrierCode: "yuantong", trackingNo: `YT_${tag}`, pickedUpAt: T0 - DAY_MS })], [COLLECTIONS.REFUNDS, mkRefund(`ref_${tag}`, `ord_${tag}`, `pkg_${tag}`, { trigger: "quality_defect", amountFen: asFen(refAmt), status: "pending_review" })]]);
    return JSON.parse((await mainQ6({ httpMethod: "POST", path: "/wxtz-api", headers: { Authorization: `Bearer ${directJwt}` }, body: JSON.stringify({ action: "admin.resolveRefund", payload: { refundId: `ref_${tag}`, approve: true } }) })).body);
  };
  for (let i = 0; i < 6; i++) { const p = await seedRef(`q6_bad_${i}`, 1000, 9999); assert.equal(p.ok, false); assert.equal(p.code, ERROR_CODES.VALIDATION_ERROR); }
  assert.equal(wxFetchHits, 0);
  assert.equal((await seedRef("q6_ok", 5000, 5000)).ok, true); assert.equal(wxFetchHits, 1);
});

test("Wave1 P1-3/P1-4/P1-5: HMAC passcodeFp, revoked device blocked on cron/health, protected config blocked, and settlement lease", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = Date.UTC(2035, 6, 1, 0, 0, 0);
  const passcode = "Wave1Pass#2026", secret = "wave1_jwt_secret_min32_characters_long";
  const ctx = (extra: Record<string, unknown> = {}) => ({ db, ports, adminJwtSecret: secret, adminPasscode: passcode, invocationSource: "http_gateway" as const, nowUtcMs: now, ...extra });
  const loginRes = (await dispatchCloudAction(ctx(), "admin.login", { passcode, issueRefreshToken: true, deviceType: "chrome_ext" })) as any;
  assert.equal(loginRes.ok, true);
  const { token, deviceId } = loginRes.data;
  const payload = JSON.parse(Buffer.from(String(token).split(".")[1]!, "base64url").toString("utf8"));
  assert.ok(typeof payload.passcodeFp === "string" && payload.passcodeFp.length === 64);
  assert.notEqual(payload.passcodeFp, crypto.createHash("sha256").update(passcode, "utf8").digest("hex"));
  const readSess = await dispatchCloudAction(ctx({ adminToken: token, nowUtcMs: now + 10 }), "admin.getConfig", { key: `admin_device_session:${deviceId}` });
  assert.equal(readSess.ok, false); assert.equal(readSess.code, ERROR_CODES.FORBIDDEN);
  const opLogin = (await dispatchCloudAction(ctx({ nowUtcMs: now + 15 }), "admin.login", { passcode, issueRefreshToken: false })) as any;
  assert.equal(opLogin.ok, true);
  await dispatchCloudAction(ctx({ adminToken: opLogin.data.token, nowUtcMs: now + 20 }), "admin.revokeDeviceSession", { deviceId });
  const cronAfter = await dispatchCloudAction(ctx({ adminToken: token, nowUtcMs: now + 30 }), "cron.dailySettleAndReconcile", {});
  assert.equal(cronAfter.ok, false); assert.equal(cronAfter.code, ERROR_CODES.FORBIDDEN);
  const card = encryptBankCard("6214830012349901", "wave1-bank-key-32-chars-minimum-x");
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_lease", { realName: "陈织", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await db.seedBatch(async () => {
    await seedDoc(db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_lease_1", { assignedWeaverId: "usr_w_lease", status: "settled_ready" }));
    await db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_lease_1", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_LEASE_1", pickedUpAt: now - DAY_MS }));
  });
  await accrueSettledPackage(db, { packageId: "pkg_lease_1", weaverId: "usr_w_lease", craftFeeFen: asFen(2800), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: now });
  const batch = await createSettlementBatchAndExportBankCsv(db, now + 100, "wave1-bank-key-32-chars-minimum-x");
  await db.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, asSettlementBatchId(batch.batchId), () => true, (b) => ({ ...b, status: "confirming", confirmingAt: now + 200, confirmLeaseOwner: "lease_inflight", confirmLeaseExpiresAt: now + 7 * MINUTE_MS }));
  await assert.rejects(() => confirmSettlementBatchPaid(db, batch.batchId, now + 300), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.CAS_CONFLICT);
  await assert.rejects(() => voidSettlementBatch(db, { batchId: batch.batchId, reason: "租约期内禁止作废", now: now + 6 * MINUTE_MS }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
});

test("Wave2 P0-6 & P1-12..P1-19: freeze guards, wxpay refund verification, ledger >500 overflow checkpoint, releaseAftersaleHold & signed freeze", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_w2_b", "13900008811");
  const wId = "usr_w_w2_1";
  await h.db.put(COLLECTIONS.USERS, mkWeaver(wId, { weaverNo: "ZJ26911", pool: "mp" }));
  await h.db.insert(COLLECTIONS.BAG_STICKERS, mkSticker("BAG-W2-001", wId, { batchId: "batch_w2" }));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_skip_frz", { assignedWeaverId: wId, status: "making", reviewMode: "skip", aftersaleState: "pending_review" }));
  await assert.rejects(() => submitFinishedWork(h.db, { packageId: "pkg_w2_skip_frz", weaverId: wId, photoSlots: { frontOnScaleCard: "c://f.jpg", sidePlumpness: "c://s.jpg" }, imageHashes: ["hf1", "hs1"], bagStickerCode: "BAG-W2-001", sealedPhotoFileId: "c://seal.jpg", nowUtcMs: h.now + 100 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_seal_frz", { assignedWeaverId: wId, status: "awaiting_seal", aftersaleState: "pending_review" }));
  await assert.rejects(() => sealAndSubmitShipment(h.db, { packageId: "pkg_w2_seal_frz", weaverId: wId, bagStickerCode: "BAG-W2-001", sealedPhotoFileId: "c://seal.jpg", nowUtcMs: h.now + 100 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_rts_frz", { channel: "douyin_online", assignedWeaverId: wId, status: "ready_to_ship", aftersaleState: "cancel_pickup_pending" }));
  await assert.rejects(() => weaverReportTrackingNo(h.db, { packageId: "pkg_w2_rts_frz", weaverId: wId, trackingNo: "YD1234567890", nowUtcMs: h.now + 100 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  const { privateKey: platformPrivPem, publicKey: platformPubPem } = createWxPayTestCrypto(), apiV3Key = "fedcba9876543210fedcba9876543210";
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_w2_ref", { buyerUserId: buyerId, status: "paid", paidAt: h.now }));
  await h.db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_w2_ref", { buyerUserId: buyerId, status: "paid", paidAt: h.now }));
  await h.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_w2_bad_amt", "ord_w2_ref", "pkg_w2_rts_frz", { status: "refunding" }));
  const badAmtEnv = makeSignedWxPayEvent({ platformPrivateKeyPem: platformPrivPem, apiV3Key, eventType: "REFUND.SUCCESS", nowUtcMs: h.now + 500, payload: { out_refund_no: "ref_w2_bad_amt", out_trade_no: "WXTZ_ord_w2_ref", refund_id: "wx_bad_1", refund_status: "SUCCESS", amount: { total: 5800, refund: 1 } } });
  const badWh = await dispatchCloudAction({ db: h.db, ports: h.ports, adminJwtSecret: TEST_SECRET, invocationSource: "http_gateway", webhookSecrets: { wxpayPlatformPublicKeyPem: platformPubPem, wxpayApiV3Key: apiV3Key }, nowUtcMs: h.now + 500 }, "webhook.wxpay", badAmtEnv);
  assert.equal(badWh.ok, false); assert.equal(badWh.code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_w2_bad_amt")))?.status, "refunding");
  const dbL = new InMemoryDb(), wA = "usr_w_ld_a", wB = "usr_w_ld_b", tSat = h.now + 10_000;
  await dbL.put(COLLECTIONS.USERS, mkWeaver(wA, { weaverNo: "ZJ26912" })); await dbL.put(COLLECTIONS.USERS, mkWeaver(wB, { weaverNo: "ZJ26913" }));
  for (let i = 0; i < 505; i++) {
    const uid = i % 2 === 0 ? wA : wB;
    await postLedgerPair(dbL, { _id: asLedgerEntryId(`ld_sat_${i}`), eventType: "pkg_accrue", bizId: `biz_${i}`, payeeId: uid, debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: uid, amountFen: asFen(100), memo: "batch", createdAt: tSat });
  }
  assert.equal((await reconcileAllWeaverAccounts(dbL, [wA], { incremental: true, nowUtcMs: tSat + 10 })).ok, true);
  assert.equal(await dbL.get(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint"), null);
  assert.equal((await reconcileAllWeaverAccounts(dbL, undefined, { incremental: true, nowUtcMs: tSat + 20 })).ok, true);
  const cpVal = (await dbL.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint"))?.value as any;
  assert.equal(cpVal.upToCreatedAt, tSat); assert.equal(cpVal.boundaryEntryIds.length, 0); assert.equal(cpVal.balancesByUser[wA], undefined);
  await postLedgerPair(dbL, { _id: asLedgerEntryId("ld_after_sat"), eventType: "pkg_accrue", bizId: "biz_after", payeeId: wA, debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: wA, amountFen: asFen(200), memo: "after", createdAt: tSat + 50 });
  const incRec2 = await reconcileAllWeaverAccounts(dbL, undefined, { incremental: true, nowUtcMs: tSat + 60 });
  assert.equal(incRec2.ok, true); assert.equal(incRec2.mismatches.length, 0);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_term", { status: "cancelled_made", aftersaleState: "resolved" }));
  await assert.rejects(() => releaseAftersaleHold(h.db, { packageId: "pkg_rel_term", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_openref", { status: "ready_to_ship", orderIds: ["ord_w2_openref"], aftersaleState: "pending_review", bagQrCode: "BAG-OR-1" }));
  await h.db.insert(COLLECTIONS.REFUNDS, mkRefund("ref_w2_open", "ord_w2_openref", "pkg_rel_openref", { status: "pending_review" }));
  await assert.rejects(() => releaseAftersaleHold(h.db, { packageId: "pkg_rel_openref", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 }), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION);
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_cship", { status: "ready_to_ship", orderIds: ["ord_w2_cship"], aftersaleState: "cancel_pickup_pending", bagQrCode: "BAG-CS-1" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rel_cship", { status: "cancelled", trackingNo: "OLD_TRK" }));
  const relCship = await releaseAftersaleHold(h.db, { packageId: "pkg_rel_cship", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 });
  assert.equal(relCship.status, "manual_hold"); assert.equal(relCship.bagQrCode, undefined);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_rel_cship")))?.status, "cancelled");
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_clear_p", { weaverNo: "ZJ26914", consecutiveTimeouts: 0, pauseUntil: h.now + 10 * DAY_MS, penaltyPauseUntil: h.now + 10 * DAY_MS }));
  const clearedW = await adminManageWeaverStatus(h.db, { userId: "usr_w_clear_p", clearPenaltyPause: true, now: h.now + 100 });
  assert.equal(clearedW.pauseUntil, undefined); assert.equal(clearedW.penaltyPauseUntil, undefined);
  await h.db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01"));
  const impFrozen = await commitDouyinImport(h.db, {
    orderRows: [mkDyRow("6943000000000001001", { paidFen: 5900, maskedName: "李*" }), mkDyRow("6943000000000001002", { paidFen: 5900, maskedName: "李*" })],
    refundRows: [{ externalOrderId: "6943000000000001001", refundStatus: "refunding", stage: "pending_review", reason: "仅退款待审" }],
    dispatchableAtMs: h.now + 4 * HOUR_MS, nowUtcMs: h.now + 100,
  });
  assert.equal(impFrozen.createdPackages, 2); assert.equal(impFrozen.mergedOrders, 0);
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_w2_sgn", { buyerUserId: buyerId, status: "fulfilled", paidAt: h.now - 3 * DAY_MS }));
  await h.db.seedBatch(async () => {
    await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_sgn", { buyerUserId: buyerId, assignedWeaverId: wId, orderIds: ["ord_w2_sgn"], status: "signed", signedAt: h.now - 2 * DAY_MS, settleEligibleAt: h.now + 5 * DAY_MS }));
    await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_w2_sgn", { status: "signed", carrierCode: "yuantong", trackingNo: "YT_W2_SGN", pickedUpAt: h.now - 3 * DAY_MS }));
  });
  await requestMpBuyerRefund(h.db, { orderId: "ord_w2_sgn", buyerUserId: buyerId, trigger: "buyer_return_7d", reason: "尺码偏小退货", nowUtcMs: h.now + 50 });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_w2_sgn")))?.aftersaleState, "signed_return_pending");
  const settleBlocked = await sweepSettleEligiblePackages(h.db, h.now + 10 * DAY_MS);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_w2_sgn")))?.status, "signed");
  assert.ok((settleBlocked.skippedOpenRefundCount ?? 0) >= 1);
});
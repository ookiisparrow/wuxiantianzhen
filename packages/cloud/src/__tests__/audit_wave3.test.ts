import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  ZERO_FEN,
  asFen,
  formatCstYmd,
  type BagStickerDoc,
  type LedgerEntryDoc,
  type NotificationDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  accrueSettledPackage,
  adminManageWeaverStatus,
  bagStickerId,
  commitDouyinImport,
  confirmSettlementBatchPaid,
  createCloudMainHandler,
  createMockExternalPorts,
  createSettlementBatchAndExportBankCsv,
  createTcbCloudAdapter,
  dispatchCloudAction,
  encryptBankCard,
  getDefaultSampleWarehouseAddress,
  handleWxPaySuccessWebhook,
  ledgerKeyPay,
  paymentId,
  postLedgerPair,
  reassignManualHoldPackage,
  reconcileAllWeaverAccounts,
  recordDouyinReturnAtStation,
  recordPackageLogisticsLoss,
  recruitFunnelId,
  releaseAftersaleHold,
  requestContextStorage,
  requestMpBuyerRefund,
  resolvePendingRefundByAdmin,
  sealAndSubmitShipment,
  shipmentId,
  submitFinishedWork,
  submitWeeklyYarnClaim,
  sweepExpiredUnpaidOrders,
  sweepRestockWatchNotifications,
  sweepSettleEligiblePackages,
  upsertWeaverProfileService,
  voidSettlementBatch,
  weaverAccountId,
  weaverReportTrackingNo,
  weaverStockId,
  type CloudBaseSdkLike,
  type TcbSdkLike,
} from "../index.ts";
import {
  T0,
  TEST_BANK_KEY,
  TEST_SECRET,
  makeSignedWxPayEvent,
  createHarness,
  makeTcbDatabaseFromMemory,
  mkAddr,
  mkFunnel,
  mkOrder,
  mkPayment,
  mkPkg,
  mkRefund,
  mkShipment,
  mkStock,
  mkStyle,
  mkWeaver,
  mkYarn,
  onboardWeaver,
  seedBuyerWithAddr,
  seedCatalog,
} from "./_helpers.ts";

test("A-02: Shared CloudBase FROM_OPENID / WX_FROM_OPENID priority, forced mp_client isolation, and prod app non-spoofing", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const fakeTcbDb = makeTcbDatabaseFromMemory(db);

  // 1) createTcbCloudAdapter prioritizes WX_FROM_* > FROM_* > WX_* > *
  const mockTcbSdk: TcbSdkLike = {
    SYMBOL_CURRENT_ENV: "env-shared",
    init: () => ({ database: () => fakeTcbDb }),
    getCloudbaseContext: (ctx) => (ctx as Record<string, unknown> | undefined) ?? {},
  };
  const tcbAdapter = createTcbCloudAdapter(mockTcbSdk);
  const resolvedCtx = requestContextStorage.run(
    {
      WX_OPENID: "oid_host",
      WX_APPID: "wx_host",
      WX_UNIONID: "uid_host",
      WX_FROM_OPENID: "oid_shared_buyer",
      WX_FROM_APPID: "wx_buyer_shared",
      WX_FROM_UNIONID: "uid_shared",
    },
    () => tcbAdapter.getWXContext(),
  );
  assert.equal(resolvedCtx.OPENID, "oid_shared_buyer");
  assert.equal(resolvedCtx.APPID, "wx_buyer_shared");
  assert.equal(resolvedCtx.UNIONID, "uid_shared");

  // 2) Presence of FROM_OPENID or FROM_APPID forces invocationSource="mp_client", blocking cron/webhook/admin
  const sharedFromWxCloud: CloudBaseSdkLike = {
    DYNAMIC_CURRENT_ENV: "env-shared",
    init() {},
    database: () => fakeTcbDb,
    getWXContext: () => ({ FROM_OPENID: "oid_secondary_mp", FROM_APPID: "wx_buyer_app" }),
  };
  const handler = createCloudMainHandler({
    wxCloud: sharedFromWxCloud,
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: TEST_SECRET,
    appByAppId: { wx_buyer_app: "mp-buyer", wx_weaver_app: "mp-weaver" },
    env: { NODE_ENV: "production", WXTZ_ALLOW_MOCK_PORTS: "true" },
  });
  const cronAttempt = await handler({ action: "cron.dispatchTick", payload: {} });
  assert.equal(cronAttempt.ok, false);
  assert.equal(cronAttempt.code, ERROR_CODES.FORBIDDEN);

  // Even when only FROM_APPID is present (no OPENID), mp_client is forced so HTTP/timer spoof fails closed
  const fromAppOnlyHandler = createCloudMainHandler({
    wxCloud: { ...sharedFromWxCloud, getWXContext: () => ({ FROM_APPID: "wx_buyer_app" }) },
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: TEST_SECRET,
    env: { NODE_ENV: "production", WXTZ_ALLOW_MOCK_PORTS: "true" },
  });
  const webhookSpoof = await fromAppOnlyHandler({ action: "webhook.wxpay", payload: { orderId: "o1", wxTransactionId: "tx1" } });
  assert.equal(webhookSpoof.ok, false);
  assert.equal(webhookSpoof.code, ERROR_CODES.FORBIDDEN);

  // 3) In production, NEVER fall back to caller-supplied event.app when appid is missing or unmapped
  const prodNoAppIdHandler = createCloudMainHandler({
    wxCloud: { ...sharedFromWxCloud, getWXContext: () => ({ OPENID: "oid_no_appid" }) },
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: TEST_SECRET,
    env: { NODE_ENV: "production", WXTZ_ALLOW_MOCK_PORTS: "true" },
  });
  const spoofedAppRes = await prodNoAppIdHandler({
    action: "auth.login",
    app: "mp-weaver",
    payload: { phone: "13800001111" },
  });
  assert.equal(spoofedAppRes.ok, false);
  assert.equal(spoofedAppRes.code, ERROR_CODES.FORBIDDEN);
});

test("A-04 & A-05: Global login rate-limit, locked bucket preservation, web-login no-leak, JWT device/passcode revocation, and refresh fail-closed", async () => {
  // Use a far-future isolated timestamp window so rate-limit buckets never collide with other tests.
  const baseNow = Date.UTC(2035, 5, 1, 0, 0, 0);
  const h = createHarness({
    now: baseNow,
    extra: { adminPasscode: "PasscodeWave3#2026", invocationSource: "http_gateway" },
  });

  // 1) Web console login (deviceLabel "admin-web-f3b3" or issueRefreshToken:false) must NOT persist a 30d device row
  const webLogin = await h.callOk("admin.login", { passcode: "PasscodeWave3#2026", deviceLabel: "admin-web-f3b3" }, { nowUtcMs: baseNow });
  assert.equal(typeof webLogin.token, "string");
  assert.equal(webLogin.deviceId, undefined);
  assert.equal(webLogin.refreshToken, undefined);
  assert.deepEqual(await h.callOk("admin.listDeviceSessions", {}, { adminToken: webLogin.token, nowUtcMs: baseNow + 100 }), []);

  const statelessLogin = await h.callOk("admin.login", { passcode: "PasscodeWave3#2026", issueRefreshToken: false }, { nowUtcMs: baseNow + 200 });
  assert.equal(statelessLogin.deviceId, undefined);
  assert.deepEqual(await h.callOk("admin.listDeviceSessions", {}, { adminToken: statelessLogin.token, nowUtcMs: baseNow + 300 }), []);

  // 2) Explicit device pairing persists a 30d device session and embeds deviceId + passcodeFp in JWT
  const paired = await h.callOk(
    "admin.login",
    { passcode: "PasscodeWave3#2026", issueRefreshToken: true, deviceType: "chrome_ext", deviceName: "主控插件" },
    { nowUtcMs: baseNow + 400 },
  );
  assert.ok(String(paired.deviceId).startsWith("dev_"));
  assert.ok(String(paired.refreshToken).startsWith("wxtzrt_"));
  assert.equal((await h.callOk("admin.listDeviceSessions", {}, { adminToken: paired.token, nowUtcMs: baseNow + 500 })).length, 1);

  // 3) Revoking a paired device immediately invalidates its live JWT (even before 12h expiry)
  await h.callOk("admin.revokeDeviceSession", { deviceId: paired.deviceId }, { adminToken: webLogin.token, nowUtcMs: baseNow + 600 });
  const afterRevokeOverview = await h.callErr("admin.overview", {}, { adminToken: paired.token, nowUtcMs: baseNow + 700 });
  assert.equal(afterRevokeOverview.code, ERROR_CODES.FORBIDDEN);
  const afterRevokeHealth = await h.callErr("admin.systemHealthCheck", {}, { adminToken: paired.token, nowUtcMs: baseNow + 700 });
  assert.equal(afterRevokeHealth.code, ERROR_CODES.FORBIDDEN);

  // 4) Rotating or clearing WXTZ_ADMIN_PASSCODE immediately invalidates passcode-bound JWTs and fails closed on refreshSession
  const rotatedRes = await h.callErr("admin.overview", {}, {
    adminToken: webLogin.token,
    adminPasscode: "RotatedPass#2027",
    nowUtcMs: baseNow + 800,
  });
  assert.equal(rotatedRes.code, ERROR_CODES.FORBIDDEN);

  const paired2 = await h.callOk(
    "admin.login",
    { passcode: "PasscodeWave3#2026", persistDevice: true, deviceLabel: "doudian-copilot" },
    { nowUtcMs: baseNow + 900 },
  );
  const refreshWithClearedPass = await h.callErr(
    "admin.refreshSession",
    { deviceId: paired2.deviceId, refreshToken: paired2.refreshToken },
    { adminPasscode: "", nowUtcMs: baseNow + 1000 },
  );
  assert.equal(refreshWithClearedPass.code, ERROR_CODES.FORBIDDEN);

  const refreshWithShortPass = await h.callErr(
    "admin.refreshSession",
    { deviceId: paired2.deviceId, refreshToken: paired2.refreshToken },
    { adminPasscode: "short", nowUtcMs: baseNow + 1100 },
  );
  assert.equal(refreshWithShortPass.code, ERROR_CODES.FORBIDDEN);

  // 5) Rotating operatorId across 50 failed attempts trips global bucket "admin:__global__" and locks out new operatorIds
  const rlNow = baseNow + 2 * HOUR_MS;
  for (let i = 0; i < 50; i++) {
    const failRes = await h.callErr("admin.login", { passcode: "wrong-pass", operatorId: `rot_op_${i}` }, { nowUtcMs: rlNow + i });
    assert.equal(failRes.code, ERROR_CODES.FORBIDDEN);
  }
  const blockedValid = await h.callErr(
    "admin.login",
    { passcode: "PasscodeWave3#2026", operatorId: "rot_op_fresh" },
    { nowUtcMs: rlNow + 100 },
  );
  assert.equal(blockedValid.code, ERROR_CODES.FORBIDDEN);
  assert.match(blockedValid.message, /次数过多/);

  // 6) Eviction cap (2048): filling noise keys in a fresh window never evicts an active locked operator bucket
  const evictNow = rlNow + 2 * HOUR_MS;
  for (let i = 0; i < 20; i++) {
    await h.callErr("admin.login", { passcode: "wrong", operatorId: "locked_victim" }, { nowUtcMs: evictNow + i });
  }
  // Use reviewer scope to fill >2048 unlocked noise buckets without tripping admin global cap
  for (let i = 0; i < 2100; i++) {
    await h.callErr(
      "reviewer.login",
      { username: `noise_rev_${i}`, password: "wrong" },
      { app: "mp-weaver", openid: "oid_noise", nowUtcMs: evictNow + 100 + i },
    );
  }
  const stillLocked = await h.callErr(
    "admin.login",
    { passcode: "PasscodeWave3#2026", operatorId: "locked_victim" },
    { nowUtcMs: evictNow + 3000 },
  );
  assert.equal(stillLocked.code, ERROR_CODES.FORBIDDEN);
  assert.match(stillLocked.message, /次数过多/);
});

test("F-01, F-02 & F-03: -CUST StyleDoc sync, liveSafeStockPlan weaver filter + tax brake, and zero fake warehouse poisoning", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });

  // F-01: publishUnifiedCatalogItem with enableCustomEmbroiderySku atomically creates & syncs `${skuCode}-CUST`
  const pubCust = await h.admin("admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-BEAR-01",
    title: "手工钩织原创小熊挂件礼盒装",
    patternId: "pat_sasa_01",
    standardMin: 120,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2000,
    customCraftBonusFen: 500,
    yarnPoolAccrualFen: 300,
    priceFen: 5800,
    enableCustomEmbroiderySku: true,
    customEmbroideryExtraFen: 1000,
  });
  const custStyle = await h.db.get<StyleDoc>(COLLECTIONS.STYLES, "TZ-BEAR-01-CUST");
  assert.ok(custStyle, "Expected TZ-BEAR-01-CUST StyleDoc to be created atomically");
  assert.equal(custStyle.craftFeeFen, asFen(2500));
  assert.equal(custStyle.standardMin, 120);
  assert.equal(custStyle.status, "active");
  assert.equal(pubCust.customStyle?._id, "TZ-BEAR-01-CUST");

  // Disabling custom embroidery archives the -CUST StyleDoc
  await h.admin("admin.publishUnifiedCatalogItem", {
    skuCode: "TZ-BEAR-01",
    title: "手工钩织原创小熊挂件礼盒装",
    patternId: "pat_sasa_01",
    standardMin: 120,
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 20 }],
    craftFeeFen: 2000,
    yarnPoolAccrualFen: 300,
    priceFen: 5800,
    enableCustomEmbroiderySku: false,
  });
  assert.equal((await h.db.get<StyleDoc>(COLLECTIONS.STYLES, "TZ-BEAR-01-CUST"))?.status, "archived");

  // F-02: liveSafeStockPlan excludes mp pool, non-accepting, and resting-today weavers' stock, and applies tax brake
  const todayYmd = formatCstYmd(h.now);
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_live_ok", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: true, dailyCapacityMin: 240, restDays: [] }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_live_rest", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: true, dailyCapacityMin: 240, restDays: [todayYmd] }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_mp_only", { pool: "mp", acceptingOrders: true, dailyCapacityMin: 240 }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_live_off", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup", acceptingOrders: false, dailyCapacityMin: 240 }));

  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_live_ok", "TZ-SASA-01", { availableQty: 2 }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_live_rest", "TZ-SASA-01", { availableQty: 4 }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_mp_only", "TZ-SASA-01", { availableQty: 7 }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_live_off", "TZ-SASA-01", { availableQty: 5 }));

  const planNormal = await h.admin("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" });
  assert.equal(planNormal["TZ-SASA-01"].readyStock, 2, "Only eligible live non-resting accepting weaver stock should count");
  assert.ok(planNormal["TZ-SASA-01"].craftCapacity > 0);
  assert.equal(planNormal["TZ-SASA-01"].taxBrake.brakeLevel, "normal");

  // Trigger ¥95k hard-stop tax brake for sole_prop
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_tax_brake_95k", {
    legalEntityId: "sole_prop", status: "paid", totalPaidFen: asFen(9_600_000), paidAt: h.now, createdAt: h.now,
  }));
  const planHardStop = await h.admin("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" });
  assert.equal(planHardStop["TZ-SASA-01"].readyStock, 2);
  assert.equal(planHardStop["TZ-SASA-01"].craftCapacity, 0, "Hard-stop tax brake must cap new craft capacity to 0");
  assert.equal(planHardStop["TZ-SASA-01"].totalSafeQty, 2);
  assert.equal(planHardStop["TZ-SASA-01"].taxBrake.brakeLevel, "hard_stop");

  // F-03: Saving warehouse.returnAddr in NODE_ENV=production never poisons config/warehouse with DEV_DEFAULT_SAMPLE_WAREHOUSE_ADDRESS
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    await h.admin("admin.updateSettings", {
      warehouse: { returnAddr: "广东省深圳市南山区粤海街道真实退货仓 8 号" },
    });
    const whDoc = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "warehouse");
    assert.ok(whDoc);
    assert.equal((whDoc.value as Record<string, unknown>).contactPhone, undefined);
    assert.equal((whDoc.value as Record<string, unknown>).city, undefined);
    assert.equal((whDoc.value as Record<string, unknown>).fullAddress, "广东省深圳市南山区粤海街道真实退货仓 8 号");
    await assert.rejects(
      () => getDefaultSampleWarehouseAddress(h.db, "production"),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
    );
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

test("F-05: WxPay PROCESSING async refund, 25m unpaid grace + late-pay recovery, confirming deadlock recovery, and entity-scoped settlement incl. return_advance", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId, addrId } = await seedBuyerWithAddr(h, "oid_b_f05", "13900005555");

  // 1) WxPay v3 async PROCESSING refund stays "refunding" with 0 cash credit until signed REFUND.SUCCESS webhook
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const platformPrivPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const platformPubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const apiV3Key = "0123456789abcdef0123456789abcdef";

  const ord1 = mkOrder("ord_async_ref_1", { buyerUserId: buyerId, totalPaidFen: asFen(5800), status: "paid", paidAt: h.now });
  await h.db.put(COLLECTIONS.ORDERS, ord1);
  await h.db.put(COLLECTIONS.PAYMENTS, mkPayment(ord1._id, { buyerUserId: buyerId, amountFen: asFen(5800), status: "paid", paidAt: h.now }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_async_ref_1", {
    channel: "mp_wechat", orderIds: [ord1._id], buyerUserId: buyerId, status: "waiting_dispatch",
  }));

  const processingPort = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) {
      return { wxRefundId: `wx_proc_${p.outRefundNo}`, status: "PROCESSING" as const };
    },
  };
  const procRef = await requestMpBuyerRefund(h.db, {
    orderId: ord1._id, buyerUserId: buyerId, reason: "拍错了", paymentPort: processingPort, nowUtcMs: h.now + 1000,
  });
  assert.equal(procRef.status, "refunding");
  assert.equal(procRef.wxRefundId, `wx_proc_${procRef._id}`);
  // Must NOT post ASSET_WXPAY_CASH refund credit yet
  const ledgersBeforeWebhook = await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === procRef._id);
  assert.equal(ledgersBeforeWebhook.length, 0);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1._id))?.status, "paid");

  // Verified REFUND.SUCCESS webhook finalizes refunding -> succeeded and posts cash refund credit
  const successEnv = makeSignedWxPayEvent({
    platformPrivateKeyPem: platformPrivPem,
    apiV3Key,
    eventType: "REFUND.SUCCESS",
    nowUtcMs: h.now + 2000,
    payload: { out_refund_no: procRef._id, out_trade_no: `WXTZ_${ord1._id}`, refund_id: "wx_final_001", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } },
  });
  const whOk = await h.callOk(
    "webhook.wxpay",
    { headers: successEnv.headers, rawBody: successEnv.rawBody },
    {
      invocationSource: "http_gateway",
      webhookSecrets: { wxpayPlatformPublicKeyPem: platformPubPem, wxpayApiV3Key: apiV3Key },
      nowUtcMs: h.now + 2000,
    },
  );
  assert.equal(whOk.refundHandled?.refundStatus, "succeeded");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, procRef._id))?.status, "succeeded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ord1._id))?.status, "refunded");
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === procRef._id)).length, 1);

  // Verified REFUND.ABNORMAL transitions "refunding" -> "failed"
  await h.db.put(COLLECTIONS.REFUNDS, mkRefund("ref_abn_1", "ord_abn_1", "pkg_abn_1", { status: "refunding", createdAt: h.now }));
  const abnEnv = makeSignedWxPayEvent({
    platformPrivateKeyPem: platformPrivPem,
    apiV3Key,
    eventType: "REFUND.ABNORMAL",
    nowUtcMs: h.now + 3000,
    payload: { out_refund_no: "ref_abn_1", refund_status: "ABNORMAL" },
  });
  const whAbn = await h.callOk(
    "webhook.wxpay",
    { headers: abnEnv.headers, rawBody: abnEnv.rawBody },
    {
      invocationSource: "http_gateway",
      webhookSecrets: { wxpayPlatformPublicKeyPem: platformPubPem, wxpayApiV3Key: apiV3Key },
      nowUtcMs: h.now + 3000,
    },
  );
  assert.equal(whAbn.refundHandled?.refundStatus, "failed");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, "ref_abn_1"))?.status, "failed");

  // 2) 15m + 10m = 25m grace window before closing unpaid orders, AND late payment recovery on already-closed order
  const ordLate = mkOrder("ord_late_grace", {
    buyerUserId: buyerId, receiverAddrId: addrId, productId: "prod_mto_01", skuCode: "TZ-SASA-01",
    totalPaidFen: asFen(5800), status: "unpaid", createdAt: h.now, updatedAt: h.now,
  });
  await h.db.put(COLLECTIONS.ORDERS, ordLate);
  await h.db.put(COLLECTIONS.PAYMENTS, mkPayment(ordLate._id, { buyerUserId: buyerId, amountFen: asFen(5800), status: "init" }));

  // At 18 minutes (< 25m grace), order stays unpaid
  const sweep18m = await sweepExpiredUnpaidOrders(h.db, h.now + 18 * MINUTE_MS);
  assert.equal(sweep18m.closedOrders, 0);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordLate._id))?.status, "unpaid");

  // At 26 minutes (> 25m grace), order closes cleanly
  const sweep26m = await sweepExpiredUnpaidOrders(h.db, h.now + 26 * MINUTE_MS);
  assert.equal(sweep26m.closedOrders, 1);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordLate._id))?.status, "closed");

  // Late verified TRANSACTION.SUCCESS on closed order recovers idempotently -> paid + ledger + manual_hold
  const lateRec = await handleWxPaySuccessWebhook(h.db, {
    orderId: ordLate._id, wxTransactionId: "WX_LATE_REC_1", nowUtcMs: h.now + 27 * MINUTE_MS,
  });
  assert.equal(lateRec.alreadyProcessed, false);
  assert.equal(lateRec.manualHoldReason, "late_pay_after_close");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, ordLate._id))?.status, "paid");
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ordLate._id)))?.status, "paid");
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPay(ordLate._id)));
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, lateRec.packageId))?.status, "manual_hold");

  // Idempotent duplicate late webhook returns alreadyProcessed: true
  const lateRecDup = await handleWxPaySuccessWebhook(h.db, {
    orderId: ordLate._id, wxTransactionId: "WX_LATE_REC_1", nowUtcMs: h.now + 28 * MINUTE_MS,
  });
  assert.equal(lateRecDup.alreadyProcessed, true);

  // 3) Settlement batch confirming deadlock recovery + stale confirming void + cross-entity return_advance isolation
  const dbS = new InMemoryDb();
  const card = encryptBankCard("6214830012349988", TEST_BANK_KEY);
  await dbS.put(COLLECTIONS.USERS, mkWeaver("usr_s_w1", { realName: "林一", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await dbS.put(COLLECTIONS.USERS, mkWeaver("usr_s_w2", { realName: "陈二", bankName: "工行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));

  // w1 has sole_prop returned package with return_advance (1000 Fen), w2 has ltd settled_ready package (2400 Fen)
  await dbS.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_sp_ret", {
    channel: "douyin_online", legalEntityId: "sole_prop", assignedWeaverId: "usr_s_w1", status: "signed",
    itemsSnapshot: [{
      skuCode: "TZ-SASA-01", skuName: "sasa", qty: 1, saleType: "made_to_order", standardMin: 120,
      yarnBomSnapshot: [], materialCostFen: asFen(176), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(300),
    }],
  }));
  await recordDouyinReturnAtStation(dbS, { packageId: "pkg_sp_ret", adminUserId: "usr_admin", advanceFen: asFen(1000), nowUtcMs: T0 });

  await dbS.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ltd_1", {
    legalEntityId: "ltd", assignedWeaverId: "usr_s_w2", status: "settled_ready",
  }));
  await accrueSettledPackage(dbS, {
    packageId: "pkg_ltd_1", weaverId: "usr_s_w2", legalEntityId: "ltd",
    craftFeeFen: asFen(2400), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 100,
  });

  // Export ltd batch: MUST include ONLY w2 (2400) and NEVER leak w1's sole_prop return_advance (1000)
  const ltdBatch = await createSettlementBatchAndExportBankCsv(dbS, T0 + 200, TEST_BANK_KEY, "ltd");
  assert.equal(ltdBatch.payeeCount, 1);
  assert.equal(ltdBatch.totalAmountFen, asFen(2400));

  // Simulate stuck confirming batch with 0 paid items -> voidable after 5m stale window
  await dbS.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, ltdBatch.batchId, () => true, (b) => ({
    ...b, status: "confirming", confirmingAt: T0 + 250,
  }));
  const voidedStale = await voidSettlementBatch(dbS, { batchId: ltdBatch.batchId, reason: "核销进程异常中止重开", now: T0 + 250 + 6 * MINUTE_MS });
  assert.equal(voidedStale.status, "voided");

  // Re-export sole_prop batch: MUST pay w1's return_advance (1000) and exclude w2's ltd payable
  const spBatch = await createSettlementBatchAndExportBankCsv(dbS, T0 + 10 * MINUTE_MS, TEST_BANK_KEY, "sole_prop");
  assert.equal(spBatch.payeeCount, 1);
  assert.equal(spBatch.totalAmountFen, asFen(1000));
  const spConfirm = await confirmSettlementBatchPaid(dbS, spBatch.batchId, T0 + 11 * MINUTE_MS);
  assert.equal(spConfirm.paidPayees, 1);

  // Simulate confirming deadlock with 2 payees where w1 is already paid and w2 is still pending -> re-enter marking w2 failed
  await dbS.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ltd_w1", { legalEntityId: "ltd", assignedWeaverId: "usr_s_w1", status: "settled_ready" }));
  await accrueSettledPackage(dbS, {
    packageId: "pkg_ltd_w1", weaverId: "usr_s_w1", legalEntityId: "ltd",
    craftFeeFen: asFen(1500), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: T0 + 12 * MINUTE_MS,
  });
  const ltdBatch2 = await createSettlementBatchAndExportBankCsv(dbS, T0 + 13 * MINUTE_MS, TEST_BANK_KEY, "ltd");
  assert.equal(ltdBatch2.payeeCount, 2);
  // Put batch in confirming with usr_s_w1 still pending and usr_s_w2 still pending, then re-enter marking usr_s_w2 failed
  await dbS.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, ltdBatch2.batchId, () => true, (b) => ({
    ...b, status: "confirming", confirmingAt: T0 + 14 * MINUTE_MS,
  }));
  const resumed = await confirmSettlementBatchPaid(dbS, ltdBatch2.batchId, T0 + 15 * MINUTE_MS, {
    failedWeaverIds: ["usr_s_w2"],
    failReasons: { usr_s_w2: "银行卡户名不符退票" },
  });
  assert.equal(resumed.paidPayees, 1);
  assert.equal(resumed.failedPayees, 1);
  assert.equal((await dbS.get<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, ltdBatch2.batchId))?.status, "paid");
  assert.equal((await dbS.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId("usr_s_w2")))?.payableBalanceFen, asFen(2400));
  assert.equal((await reconcileAllWeaverAccounts(dbS)).ok, true);
});

test("F-06 & F-07: MP manual_hold refund, pending_review seal freeze, strict cancelPickup, multi-order loss retry, releaseAftersaleHold & reassignManualHold restock", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_b_f06", "13900006666");
  const { userId: wId } = await onboardWeaver(h, { openid: "oid_w_f06", phone: "13800006666", weaverNo: "ZJ26606" });
  await h.db.put<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG-F06-1"), code: "BAG-F06-1", weaverId: wId, batchId: "B_F06", status: "unused", version: 1,
  });

  // 1) Unassigned MP manual_hold auto-refunds cleanly (manual_hold -> cancelled_full)
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_mh_pre", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_pre", { channel: "mp_wechat", orderIds: ["ord_mh_pre"], buyerUserId: buyerId, status: "manual_hold" }));
  const refMhPre = await requestMpBuyerRefund(h.db, { orderId: "ord_mh_pre", buyerUserId: buyerId, reason: "现货失效取消", paymentPort: h.ports.payment, nowUtcMs: h.now });
  assert.equal(refMhPre.status, "succeeded");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_mh_pre"))?.status, "cancelled_full");

  // 2) Weaver-assigned MP manual_hold enters pending_review and approves to cancelled_made
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_mh_post", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_post", {
    channel: "mp_wechat", orderIds: ["ord_mh_post"], buyerUserId: buyerId, assignedWeaverId: wId, status: "manual_hold",
  }));
  const refMhPost = await requestMpBuyerRefund(h.db, { orderId: "ord_mh_post", buyerUserId: buyerId, reason: "多次取件失败申请退款", nowUtcMs: h.now + 100 });
  assert.equal(refMhPost.status, "pending_review");
  assert.equal(refMhPost.trigger, "buyer_in_making");
  const resolvedMhPost = await resolvePendingRefundByAdmin(h.db, {
    refundId: refMhPost._id, adminUserId: "usr_admin", approve: true, paymentPort: h.ports.payment, nowUtcMs: h.now + 200,
  });
  assert.equal(resolvedMhPost.status, "succeeded");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_mh_post"))?.status, "cancelled_made");

  // 3) MP refund on awaiting_seal sets aftersaleState="pending_review" and blocks weaver.sealAndSubmit until rejected
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_seal_freeze", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_seal_freeze", {
    channel: "mp_wechat", orderIds: ["ord_seal_freeze"], buyerUserId: buyerId, assignedWeaverId: wId, status: "awaiting_seal",
  }));
  const refFreeze = await requestMpBuyerRefund(h.db, { orderId: "ord_seal_freeze", buyerUserId: buyerId, reason: "想改颜色", nowUtcMs: h.now + 300 });
  const frozenPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_seal_freeze");
  assert.equal(frozenPkg?.aftersaleState, "pending_review");
  assert.deepEqual(frozenPkg?.aftersaleOrderIds, ["ord_seal_freeze"]);

  const sealBlocked = await h.weaverErr("oid_w_f06", "weaver.sealAndSubmit", {
    packageId: "pkg_seal_freeze", bagStickerCode: "BAG-F06-1", sealedPhotoFileId: "cloud://sealed_1.jpg",
  });
  assert.equal(sealBlocked.code, ERROR_CODES.INVALID_STATE_TRANSITION);

  // Rejecting refund clears pending_review freeze
  await resolvePendingRefundByAdmin(h.db, { refundId: refFreeze._id, adminUserId: "usr_admin", approve: false, nowUtcMs: h.now + 400 });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_seal_freeze"))?.aftersaleState, undefined);

  // 4) Strict cancelPickup BEFORE mutating local shipment / refund / weaverStock
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_strict_cancel", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800) }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_strict_cancel", {
    channel: "mp_wechat", orderIds: ["ord_strict_cancel"], buyerUserId: buyerId, assignedWeaverId: wId, status: "ready_to_ship",
  }));
  await h.db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_strict_cancel", {
    status: "pickup_scheduled", kuaidi100TaskId: "kd_task_fail", kuaidi100OrderId: "kd_ord_fail",
  }));
  const refStrict = await requestMpBuyerRefund(h.db, { orderId: "ord_strict_cancel", buyerUserId: buyerId, reason: "退单", nowUtcMs: h.now + 500 });
  const failingLogistics = {
    ...h.ports.logistics,
    async cancelPickup() { throw new Error("Kuaidi100 cancel failed: courier already en route"); },
  };
  await assert.rejects(
    () => resolvePendingRefundByAdmin(h.db, {
      refundId: refStrict._id, adminUserId: "usr_admin", approve: true,
      paymentPort: h.ports.payment, logisticsPort: failingLogistics, nowUtcMs: h.now + 600,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
  );
  // Local state MUST remain untouched: package still ready_to_ship, shipment still pickup_scheduled, refund still pending_review, 0 restock
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_strict_cancel"))?.status, "ready_to_ship");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_strict_cancel")))?.status, "pickup_scheduled");
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, refStrict._id))?.status, "pending_review");
  assert.equal(await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wId, "TZ-SASA-01")), null);

  // 5) Multi-order MP courier loss creates per-order RefundDocs and retries without refundFen > order.totalPaidFen error
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_ml_1", { buyerUserId: buyerId, status: "fulfilled", totalPaidFen: asFen(4000) }));
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_ml_2", { buyerUserId: buyerId, status: "fulfilled", totalPaidFen: asFen(6000) }));
  await h.db.put(COLLECTIONS.PAYMENTS, mkPayment("ord_ml_1", { buyerUserId: buyerId, amountFen: asFen(4000), status: "paid" }));
  await h.db.put(COLLECTIONS.PAYMENTS, mkPayment("ord_ml_2", { buyerUserId: buyerId, amountFen: asFen(6000), status: "paid" }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ml_loss", {
    channel: "mp_wechat", orderIds: ["ord_ml_1", "ord_ml_2"], buyerUserId: buyerId, assignedWeaverId: wId, status: "shipped",
  }));
  await h.db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_ml_loss", { status: "in_transit" }));

  let callNo = 0;
  const flakySecondPort = {
    ...h.ports.payment,
    async initiateRefund(p: Parameters<typeof h.ports.payment.initiateRefund>[0]) {
      callNo++;
      assert.ok(p.refundFen <= p.totalFen, `refundFen (${p.refundFen}) must never exceed order totalFen (${p.totalFen})`);
      if (callNo === 2) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "Transient 2nd refund timeout");
      return { wxRefundId: `wx_ml_${p.outRefundNo}`, status: "SUCCESS" as const };
    },
  };
  await assert.rejects(
    () => recordPackageLogisticsLoss(h.db, {
      packageId: "pkg_ml_loss", adminUserId: "usr_admin", paymentPort: flakySecondPort, nowUtcMs: h.now + 700,
    }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
  );
  const lossRef1 = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, "ref_loss_pkg_ml_loss");
  const lossRef2 = await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, "ref_loss_pkg_ml_loss_1");
  assert.equal(lossRef1?.status, "succeeded");
  assert.equal(lossRef1?.amountFen, asFen(4000));
  assert.equal(lossRef2?.status, "failed");
  assert.equal(lossRef2?.amountFen, asFen(6000));
  assert.equal(lossRef2?.orderId, "ord_ml_2");

  // Retry 2nd order's RefundDoc cleanly
  const retriedLoss2 = await resolvePendingRefundByAdmin(h.db, {
    refundId: "ref_loss_pkg_ml_loss_1", adminUserId: "usr_admin", approve: true, paymentPort: flakySecondPort, nowUtcMs: h.now + 800,
  });
  assert.equal(retriedLoss2.status, "succeeded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_ml_2"))?.status, "refunded");

  // 6) F-07 releaseAftersaleHold clears stale cancelled trackingNo and resets shipment to ready_to_ship
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_hold", {
    status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", aftersaleOrderIds: ["DY_REL_1"],
  }));
  await h.db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rel_hold", {
    status: "pickup_scheduled", trackingNo: "STALE_YT_999", carrierCode: "yuantong", kuaidi100TaskId: "kd_stale",
  }));
  const released = await releaseAftersaleHold(h.db, { packageId: "pkg_rel_hold", adminUserId: "usr_admin", nowUtcMs: h.now + 900 });
  assert.equal(released.aftersaleState, undefined);
  const shipAfterRel = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_rel_hold"));
  assert.equal(shipAfterRel?.status, "ready_to_ship");
  assert.equal(shipAfterRel?.trackingNo, undefined);

  // 7) F-07 reassignManualHold on QC-passed / sealed manual_hold package returns physical item to previous weaver's weaverStock
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_mh_restock", {
    status: "manual_hold", assignedWeaverId: wId, bagQrCode: "BAG-F06-1", isReadyStockReuse: false,
  }));
  await h.db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_mh_restock", { status: "ready_to_ship" }));
  await reassignManualHoldPackage(h.db, { packageId: "pkg_mh_restock", nowUtcMs: h.now + 1000 });
  const restocked = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, weaverStockId(wId, "TZ-SASA-01"));
  assert.equal(restocked?.availableQty, 1, "Physical finished item must be returned to previous weaver's weaverStock");
});

test("F-08: Sellability weaver filter (resting/inactive/low-credit) and upsertWeaverProfile phone norm, Lock-1 & reservedQty preservation", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const todayYmd = formatCstYmd(h.now);

  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_rest_mp", { acceptingOrders: true, restDays: [todayYmd], creditScore: 100 }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_low_mp", { acceptingOrders: true, restDays: [], creditScore: 40 }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_rest_mp", "TZ-SASA-01", { availableQty: 3 }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_low_mp", "TZ-SASA-01", { availableQty: 2 }));

  const sellOut = await h.callOk("buyer.checkSellability", { productId: "prod_rs_01", qty: 1 });
  assert.equal(sellOut.sellable, false);
  assert.equal(sellOut.availableReadyUnits, 0);

  // Add eligible weaver stock -> becomes sellable
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_good_mp", { acceptingOrders: true, restDays: [], creditScore: 100 }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_good_mp", "TZ-SASA-01", { availableQty: 1 }));
  const sellOk = await h.callOk("buyer.checkSellability", { productId: "prod_rs_01", qty: 1 });
  assert.equal(sellOk.sellable, true);
  assert.equal(sellOk.availableReadyUnits, 1);

  // upsertWeaverProfile: normalizes phone, preserves reservedQty & reserved items, enforces Lock 1
  const created = await upsertWeaverProfileService(h.db, {
    userId: "usr_prof_f08",
    phone: "+86 138-0099-8877",
    realName: "周织女",
    weaverNo: "ZJ26808",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    sendAddress: { contactPhone: "+86 138 0099 8877", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚 1 号" },
    stockBySku: { "TZ-SASA-01": 2 },
  }, { now: h.now });
  assert.equal(created.user.phone, "13800998877");
  assert.equal(created.address.contactPhone, "13800998877");

  // Simulate 1 active reservation on weaverStock
  const sid = weaverStockId("usr_prof_f08", "TZ-SASA-01");
  await h.db.atomicUpdate<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid, () => true, (cur) => ({
    ...cur,
    availableQty: 1,
    reservedQty: 1,
    reservations: [{ orderId: "ord_res_keep", qty: 1, expireAt: h.now + 15 * MINUTE_MS, paid: true }],
  }));

  // Updating stockBySku to availableQty=3 must keep reservedQty=1 and items.length = 4
  await upsertWeaverProfileService(h.db, {
    userId: "usr_prof_f08",
    phone: "13800998877",
    realName: "周织女",
    weaverNo: "ZJ26808",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
    sendAddress: { province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚 1 号" },
    stockBySku: { "TZ-SASA-01": 3 },
  }, { now: h.now + 100 });
  const stkAfter = await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, sid);
  assert.equal(stkAfter?.availableQty, 3);
  assert.equal(stkAfter?.reservedQty, 1);
  assert.equal(stkAfter?.reservations.length, 1);
  assert.equal(stkAfter?.items.length, 4);

  // Lock 1: when weaver has an in-flight Douyin package, changing address / demoting pool via upsertWeaverProfile throws
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_lock1_f08", {
    channel: "douyin_online", assignedWeaverId: "usr_prof_f08", status: "making",
  }));
  await assert.rejects(
    () => upsertWeaverProfileService(h.db, {
      userId: "usr_prof_f08",
      phone: "13800998877",
      realName: "周织女",
      weaverNo: "ZJ26808",
      pool: "mp",
      sendAddress: { province: "浙江省", city: "杭州市", district: "余杭区", detail: "新地址 99 号" },
    }, { now: h.now + 200 }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
});

test("C-03, C-05, C-07, C-08 & C-09: recruitPolicy region sync, weaverNo preflight fallback, overview funnel filter, bag replenish idempotency, mixed yarn freight", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });

  // C-03: updating recruitPolicy.regionGates with national=true syncs config/recruit.activeRecruitRegions -> ["jzh", "north", "sw_ygc", "nw"]
  await h.admin("admin.setConfig", {
    key: "recruitPolicy",
    value: {
      passPercentile: 30,
      regionGates: [
        { key: "jzh", name: "江浙沪", open: true },
        { key: "south_central", name: "次圈", open: false },
        { key: "national", name: "全国", open: true },
      ],
    },
  });
  const recruitCfg = await h.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruit");
  const activeRegions = (recruitCfg?.value as { activeRecruitRegions?: string[] })?.activeRecruitRegions ?? [];
  assert.deepEqual([...activeRegions].sort(), ["jzh", "north", "nw", "sw_ygc"]);

  // A Beijing weaver ("north") now passes funnelStep1 into priority pool instead of silent_hold
  await h.weaver("oid_bj_c03", "auth.login", { phone: "13800003333", nickname: "北京织女" });
  const step1Res = await h.weaver("oid_bj_c03", "weaver.funnelStep1", {
    province: "北京市", city: "北京市", quizCorrectCount: 8,
    portfolioPhotoFileIds: ["cloud://p1.jpg", "cloud://p2.jpg", "cloud://p3.jpg"],
  });
  assert.equal(step1Res.silentPool, "priority");

  // C-05: checkWeaverAddressDeletePreflight accepts weaverNo when userId is omitted
  const { userId: wPrefId } = await onboardWeaver(h, { openid: "oid_w_c05", phone: "13800005505", weaverNo: "ZJ26505", pool: "live", markSynced: true });
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c05_dy", { channel: "douyin_online", assignedWeaverId: wPrefId, status: "making" }));
  const preflightByNo = await h.admin("admin.checkWeaverAddressDeletePreflight", { weaverNo: "ZJ26505" });
  assert.equal(preflightByNo.userId, wPrefId);
  assert.equal(preflightByNo.canDelete, false);
  assert.deepEqual(preflightByNo.inFlightPackageIds, ["pkg_c05_dy"]);

  // C-07: admin.overview.funnelCandidates excludes apply_entry candidates whose portfolio review is already approved
  const bjUser = (await h.db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverOpenid: "oid_bj_c03" }))[0]!;
  const ovBeforePass = await h.admin("admin.overview");
  assert.ok(ovBeforePass.funnelCandidates.some((f: RecruitFunnelDoc) => f.userId === bjUser._id));
  await h.admin("admin.funnelPassPortfolio", { userId: bjUser._id });
  const ovAfterPass = await h.admin("admin.overview");
  assert.equal(ovAfterPass.funnelCandidates.some((f: RecruitFunnelDoc) => f.userId === bjUser._id), false);

  // C-08: recordBagStickerReplenish idempotency (idempotencyKey + rapid double-click) never double-mints 30 stickers
  const rep1 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wPrefId, mode: "solo", qty: 30, idempotencyKey: "idem_bag_1" });
  const rep2 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wPrefId, mode: "solo", qty: 30, idempotencyKey: "idem_bag_1" });
  assert.equal(rep1.batchId, rep2.batchId);
  assert.equal(rep2.idempotentReplay, true);
  assert.equal((await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: wPrefId, status: "unused" })).length, 30);

  // Rapid double-click without explicit idempotencyKey within 30s also replays instead of double-minting
  const { userId: wDupId } = await onboardWeaver(h, { openid: "oid_w_c08b", phone: "13800005508", weaverNo: "ZJ26508" });
  const rFast1 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wDupId, mode: "yarn", qty: 30 }, h.now + 10_000);
  const rFast2 = await h.admin("admin.recordBagStickerReplenish", { weaverId: wDupId, mode: "yarn", qty: 30 }, h.now + 15_000);
  assert.equal(rFast1.batchId, rFast2.batchId);
  assert.equal(rFast2.idempotentReplay, true);
  assert.equal((await h.db.findWhere<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { weaverId: wDupId, status: "unused" })).length, 30);

  // C-09: Mixed claim (1 skein + 1 accessory_kit, non-material-pack, minShipSkeins=3) charges shipping fee consistently
  await h.db.put(COLLECTIONS.YARN_CATALOG, mkYarn("ACC-MIX-01", { itemType: "accessory_kit", isBase12: false, isMaterialPack: false, unitCostFen: asFen(300) }));
  await h.db.put<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
    _id: weaverAccountId(wPrefId), userId: wPrefId, depositFen: ZERO_FEN, payableBalanceFen: ZERO_FEN,
    yarnPoolBalanceFen: asFen(5000), version: 1, updatedAt: h.now,
  });
  const addrW = (await h.db.findWhere(COLLECTIONS.ADDRESSES, { ownerUserId: wPrefId, type: "weaver_send" }))[0]!;
  const mixedClaim = await submitWeeklyYarnClaim(h.db, {
    weaverId: wPrefId,
    sendAddrId: addrW._id,
    items: [{ yarnCode: "YARN-WHITE-01", qty: 1 }, { yarnCode: "ACC-MIX-01", qty: 1 }],
    shippingFeeFen: asFen(250),
    skeinRedeemUnitFen: asFen(510),
    nowUtcMs: h.now,
  });
  // 1 * 510 + 300 + 250 shipping = 1060 Fen (cannot dodge 250 shipping via 1 skein)
  assert.equal(mixedClaim.poolDebitFen, asFen(1060));
});

test("Q-04 & Q-06: Starvation fixes (restock watch, cancel_pickup_pending, monthEarnedFen, catalog/cache) and main.ts breaker error classification", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });

  // Q-04a: 110 old OOS watches must NOT starve a newly restocked SKU watch
  await h.db.put(COLLECTIONS.STYLES, mkStyle("SKU-OOS-OLD", { status: "archived" }));
  await h.db.put(COLLECTIONS.STYLES, mkStyle("SKU-RESTOCKED", { status: "active" }));
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_restock", { acceptingOrders: true }));
  await h.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_restock", "SKU-RESTOCKED", { availableQty: 2 }));
  for (let i = 0; i < 110; i++) {
    await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: `ntf_oos_${i}`, userId: `usr_b_oos_${i}`, channel: "restock_watch", scene: "restock_reminder",
      skuCode: "SKU-OOS-OLD", status: "watching", payload: { title: "旧缺货款" },
      createdAt: h.now - 10_000 + i, updatedAt: h.now - 10_000 + i,
    });
  }
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_b_lucky", { buyerOpenid: "oid_b_lucky", roles: ["buyer"], funnelStage: "none", acceptingOrders: false }));
  await h.db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: "ntf_restocked_1", userId: "usr_b_lucky", channel: "restock_watch", scene: "restock_reminder",
    skuCode: "SKU-RESTOCKED", status: "watching", payload: { title: "新补货款" },
    createdAt: h.now, updatedAt: h.now,
  });
  const watchSweep = await sweepRestockWatchNotifications(h.db, { notifyPort: h.ports.notify, now: h.now + 100 });
  assert.equal(watchSweep.notifiedCount, 1);
  assert.equal((await h.db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, "ntf_restocked_1"))?.status, "notified");

  // Q-04b: 65 pending_review packages must NOT push an urgent cancel_pickup_pending package out of admin.overview.aftersaleCases
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_urgent_cancel", {
    status: "ready_to_ship", aftersaleState: "cancel_pickup_pending", updatedAt: h.now - DAY_MS,
  }));
  for (let i = 0; i < 65; i++) {
    await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_pr_${i}`, {
      status: "making", aftersaleState: "pending_review", updatedAt: h.now + i,
    }));
  }
  const ovAs = await h.admin("admin.overview");
  assert.ok(ovAs.aftersaleCases.some((c: { packageId: string }) => c.packageId === "pkg_urgent_cancel"));

  // Q-04c: 110 prior-month settled packages with newer updatedAt must NOT zero out weaver.dashboard.account.monthEarnedFen
  const { userId: wEarnId } = await onboardWeaver(h, { openid: "oid_w_earn", phone: "13800009901", weaverNo: "ZJ26901" });
  const prevMonthSignedAt = h.now - 40 * DAY_MS;
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_cur_month", {
    assignedWeaverId: wEarnId, status: "settled", signedAt: h.now - DAY_MS, updatedAt: h.now - DAY_MS,
  }));
  for (let i = 0; i < 110; i++) {
    await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_prev_month_${i}`, {
      assignedWeaverId: wEarnId, status: "settled", signedAt: prevMonthSignedAt, updatedAt: h.now + 1000 + i,
    }));
  }
  const dash = await h.weaver("oid_w_earn", "weaver.dashboard");
  assert.equal(dash.account.monthEarnedFen, asFen(2800));

  // Q-04d: buyer.listCatalog doesn't truncate >200 products or >500 dead-SKU stocks, and invalidates 15s anon cache on admin update
  const catH = createHarness();
  await seedCatalog(catH.db, { now: catH.now, products: false });
  await catH.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_cat", { acceptingOrders: true }));
  for (let i = 0; i < 510; i++) {
    await catH.db.put(COLLECTIONS.WEAVER_STOCK, mkStock(`usr_w_dead_${i}`, `SKU_DEAD_${i}`, { availableQty: 1 }));
  }
  await catH.db.put(COLLECTIONS.WEAVER_STOCK, mkStock("usr_w_cat", "TZ-SASA-01", { availableQty: 3 }));
  for (let i = 0; i < 205; i++) {
    await catH.db.put<ProductDoc>(COLLECTIONS.PRODUCTS, {
      _id: `prod_bulk_${i}`, skuCode: "TZ-SASA-01", saleType: "made_to_order", title: `挂件 ${i}`,
      coverFileIds: [], detailFileIds: [], priceFen: asFen(5800), buyerShipFeeFen: ZERO_FEN,
      etaText: "3天", sortOrder: 300 - i, isOnSale: true, updatedAt: catH.now,
    });
  }
  const cat1 = await catH.callOk("buyer.listCatalog", { includeSellability: true }, { nowUtcMs: catH.now });
  assert.equal(cat1.products.length, 205);
  assert.equal(cat1.products[0]._id, "prod_bulk_204", "Sort order must run across all >200 products");
  assert.equal(cat1.readyStockBySku["TZ-SASA-01"], 3, "Active SKU stock must not be starved by 510 dead-SKU stock docs");

  // Mutate a product via admin.upsertProduct -> immediately invalidates 15s anon cache (same timestamp + 1000ms)
  await catH.admin("admin.upsertProduct", {
    _id: "prod_bulk_204", skuCode: "TZ-SASA-01", saleType: "made_to_order",
    title: "刚刚改名的新品", priceFen: 6800, sortOrder: 1, isOnSale: true,
  }, catH.now + 500);
  const cat2 = await catH.callOk("buyer.listCatalog", { includeSellability: true }, { nowUtcMs: catH.now + 1000 });
  assert.equal(cat2.products[0].title, "刚刚改名的新品");

  // Q-06: main.ts wxpay_v3 CircuitBreaker does NOT trip on repeated VALIDATION_ERROR (e.g. refundFen > totalFen)
  const { privateKey: mchPriv } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const mchPrivPem = mchPriv.export({ type: "pkcs8", format: "pem" }).toString();
  const dbQ6 = new InMemoryDb();
  const fakeTcbQ6 = makeTcbDatabaseFromMemory(dbQ6);
  let wxFetchHits = 0;
  const mainQ6 = createCloudMainHandler({
    wxCloud: { DYNAMIC_CURRENT_ENV: "env-q6", init() {}, database: () => fakeTcbQ6, getWXContext: () => ({}) },
    sdkFlavor: "tcb",
    adminJwtSecret: TEST_SECRET,
    env: {
      NODE_ENV: "test",
      WXTZ_WXPAY_MCH_ID: "1600000001",
      WXTZ_WXPAY_APP_ID: "wx_buyer_q6",
      WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL001",
      WXTZ_WXPAY_PRIVATE_KEY_PEM: mchPrivPem,
      WXTZ_WXPAY_NOTIFY_URL: "https://example.com/webhook/wxpay",
    },
    fetchImpl: (async () => {
      wxFetchHits++;
      return {
        ok: true, status: 200,
        text: async () => JSON.stringify({ refund_id: "wx_ok_after_val", status: "SUCCESS" }),
      } as Response;
    }) as typeof fetch,
  });

  // Seed 6 orders where RefundDoc.amountFen > OrderDoc.totalPaidFen to trigger VALIDATION_ERROR inside wxpay.initiateRefund
  const adminTokQ6 = (await mainQ6({
    httpMethod: "POST", path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.overview", payload: {} }),
  }));
  assert.equal(adminTokQ6.statusCode, 200);
  const directJwt = (await import("../index.ts")).signAdminJwt({ sub: "usr_admin", role: "admin", exp: Date.now() + HOUR_MS }, TEST_SECRET);

  for (let i = 0; i < 6; i++) {
    const oid = `ord_q6_bad_${i}`;
    const pid = `pkg_q6_bad_${i}`;
    const rid = `ref_q6_bad_${i}`;
    await dbQ6.put(COLLECTIONS.ORDERS, mkOrder(oid, { status: "paid", totalPaidFen: asFen(1000) }));
    await dbQ6.put(COLLECTIONS.PAYMENTS, mkPayment(oid, { mchId: "1600000001", amountFen: asFen(1000), status: "paid" }));
    await dbQ6.put(COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, { channel: "mp_wechat", orderIds: [oid], status: "signed" }));
    await dbQ6.put(COLLECTIONS.REFUNDS, mkRefund(rid, oid, pid, { trigger: "quality_defect", amountFen: asFen(9999), status: "pending_review" }));
    const res = await mainQ6({
      httpMethod: "POST", path: "/wxtz-api",
      headers: { Authorization: `Bearer ${directJwt}` },
      body: JSON.stringify({ action: "admin.resolveRefund", payload: { refundId: rid, approve: true } }),
    });
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, ERROR_CODES.VALIDATION_ERROR);
  }
  assert.equal(wxFetchHits, 0);

  // 7th valid refund MUST succeed through wxpay_v3 (circuit breaker remained closed!)
  await dbQ6.put(COLLECTIONS.ORDERS, mkOrder("ord_q6_ok", { status: "paid", totalPaidFen: asFen(5000) }));
  await dbQ6.put(COLLECTIONS.PAYMENTS, mkPayment("ord_q6_ok", { mchId: "1600000001", amountFen: asFen(5000), status: "paid" }));
  await dbQ6.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_q6_ok", { channel: "mp_wechat", orderIds: ["ord_q6_ok"], status: "signed" }));
  await dbQ6.put(COLLECTIONS.REFUNDS, mkRefund("ref_q6_ok", "ord_q6_ok", "pkg_q6_ok", { trigger: "quality_defect", amountFen: asFen(5000), status: "pending_review" }));
  const okRes = await mainQ6({
    httpMethod: "POST", path: "/wxtz-api",
    headers: { Authorization: `Bearer ${directJwt}` },
    body: JSON.stringify({ action: "admin.resolveRefund", payload: { refundId: "ref_q6_ok", approve: true } }),
  });
  const okParsed = JSON.parse(okRes.body);
  assert.equal(okParsed.ok, true, `Expected breaker to stay closed after VALIDATION_ERRORs, got: ${okRes.body}`);
  assert.equal(wxFetchHits, 1);
});

test("Wave1 P1-3/P1-4/P1-5: HMAC passcodeFp, revoked device blocked on cron/health, protected config blocked, and settlement lease", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2035, 6, 1, 0, 0, 0);
  const passcode = "Wave1Pass#2026";
  const secret = "wave1_jwt_secret_min32_characters_long";
  const loginRes = (await dispatchCloudAction(
    { db, ports, adminJwtSecret: secret, adminPasscode: passcode, invocationSource: "http_gateway", nowUtcMs: now },
    "admin.login",
    { passcode, issueRefreshToken: true, deviceType: "chrome_ext" },
  )) as any;
  assert.equal(loginRes.ok, true);
  const { token, deviceId } = loginRes.data;

  // P1-3: JWT passcodeFp MUST NOT equal raw unsalted sha256(passcode)
  const payload = JSON.parse(Buffer.from(String(token).split(".")[1]!, "base64url").toString("utf8"));
  const rawSha = crypto.createHash("sha256").update(passcode, "utf8").digest("hex");
  assert.ok(typeof payload.passcodeFp === "string" && payload.passcodeFp.length === 64);
  assert.notEqual(payload.passcodeFp, rawSha);

  // P1-3: admin.getConfig rejects reading admin_device_session:*
  const readSess = await dispatchCloudAction(
    { db, ports, adminJwtSecret: secret, adminPasscode: passcode, adminToken: token, invocationSource: "http_gateway", nowUtcMs: now + 10 },
    "admin.getConfig",
    { key: `admin_device_session:${deviceId}` },
  );
  assert.equal(readSess.ok, false);
  assert.equal(readSess.code, ERROR_CODES.FORBIDDEN);

  // P1-4: revoke device then call cron.* and admin.systemHealthCheck from a fresh process view (same db, no WeakMap hit)
  await dispatchCloudAction(
    { db, ports, adminJwtSecret: secret, adminPasscode: passcode, adminToken: token, invocationSource: "http_gateway", nowUtcMs: now + 20 },
    "admin.revokeDeviceSession",
    { deviceId },
  );
  const cronAfterRevoke = await dispatchCloudAction(
    { db, ports, adminJwtSecret: secret, adminPasscode: passcode, adminToken: token, invocationSource: "http_gateway", nowUtcMs: now + 30 },
    "cron.dailySettleAndReconcile",
    {},
  );
  assert.equal(cronAfterRevoke.ok, false);
  assert.equal(cronAfterRevoke.code, ERROR_CODES.FORBIDDEN);

  // P1-5: active confirmLeaseOwner blocks concurrent confirmSettlementBatchPaid & voidSettlementBatch
  const card = encryptBankCard("6214830012349901", "wave1-bank-key-32-chars-minimum-x");
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_w_lease", { realName: "陈织", bankName: "招行", bankCardEncrypted: card.encrypted, bankCardLast4: card.last4 }));
  await db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_lease_1", { assignedWeaverId: "usr_w_lease", status: "settled_ready" }));
  await accrueSettledPackage(db, { packageId: "pkg_lease_1", weaverId: "usr_w_lease", craftFeeFen: asFen(2800), yarnPoolAccrualFen: ZERO_FEN, nowUtcMs: now });
  const batch = await createSettlementBatchAndExportBankCsv(db, now + 100, "wave1-bank-key-32-chars-minimum-x");
  await db.atomicUpdate<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, batch.batchId, () => true, (b) => ({
    ...b,
    status: "confirming",
    confirmingAt: now + 200,
    confirmLeaseOwner: "lease_inflight",
    confirmLeaseExpiresAt: now + 7 * MINUTE_MS,
  }));
  await assert.rejects(
    () => confirmSettlementBatchPaid(db, batch.batchId, now + 300),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT,
  );
  await assert.rejects(
    () => voidSettlementBatch(db, { batchId: batch.batchId, reason: "租约期内禁止作废", now: now + 6 * MINUTE_MS }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
});

test("Wave2 P0-6 & P1-12..P1-19: freeze guards, wxpay refund verification, ledger >500 overflow checkpoint, releaseAftersaleHold & signed freeze", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const { buyerId } = await seedBuyerWithAddr(h, "oid_w2_b", "13900008811");
  const wId = "usr_w_w2_1";
  await h.db.put(COLLECTIONS.USERS, mkWeaver(wId, { weaverNo: "ZJ26911", acceptingOrders: true, pool: "mp" }));
  await h.db.put(COLLECTIONS.BAG_STICKERS, {
    _id: bagStickerId("BAG-W2-001"), batchId: "batch_w2", code: "BAG-W2-001", weaverId: wId, status: "unused", version: 1, createdAt: h.now, updatedAt: h.now,
  });

  // P0-6: frozen making (skip review) & awaiting_seal & ready_to_ship cannot bypass via submit/seal/reportTrackingNo
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_skip_frz", {
    assignedWeaverId: wId, status: "making", reviewMode: "skip", aftersaleState: "pending_review",
  }));
  await assert.rejects(
    () => submitFinishedWork(h.db, {
      packageId: "pkg_w2_skip_frz",
      weaverId: wId,
      photoSlots: { frontOnScaleCard: "c://f.jpg", sidePlumpness: "c://s.jpg" },
      imageHashes: ["hf1", "hs1"],
      bagStickerCode: "BAG-W2-001",
      sealedPhotoFileId: "c://seal.jpg",
      nowUtcMs: h.now + 100,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_seal_frz", {
    assignedWeaverId: wId, status: "awaiting_seal", aftersaleState: "pending_review",
  }));
  await assert.rejects(
    () => sealAndSubmitShipment(h.db, {
      packageId: "pkg_w2_seal_frz", weaverId: wId, bagStickerCode: "BAG-W2-001", sealedPhotoFileId: "c://seal.jpg", nowUtcMs: h.now + 100,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_rts_frz", {
    channel: "douyin_online", assignedWeaverId: wId, status: "ready_to_ship", aftersaleState: "cancel_pickup_pending",
  }));
  await assert.rejects(
    () => weaverReportTrackingNo(h.db, { packageId: "pkg_w2_rts_frz", weaverId: wId, trackingNo: "YD1234567890", nowUtcMs: h.now + 100 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );

  // P1-12: WxPay REFUND.SUCCESS with mismatched amount.refund is rejected and keeps refund in "refunding"
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const platformPrivPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const platformPubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const apiV3Key = "fedcba9876543210fedcba9876543210";
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_w2_ref", { buyerUserId: buyerId, totalPaidFen: asFen(5800), status: "paid", paidAt: h.now }));
  await h.db.put(COLLECTIONS.PAYMENTS, mkPayment("ord_w2_ref", { buyerUserId: buyerId, amountFen: asFen(5800), status: "paid", paidAt: h.now }));
  await h.db.put(COLLECTIONS.REFUNDS, mkRefund("ref_w2_bad_amt", "ord_w2_ref", "pkg_w2_rts_frz", { status: "refunding", amountFen: asFen(5800) }));
  const badAmtEnv = makeSignedWxPayEvent({
    platformPrivateKeyPem: platformPrivPem, apiV3Key, eventType: "REFUND.SUCCESS", nowUtcMs: h.now + 500,
    payload: { out_refund_no: "ref_w2_bad_amt", out_trade_no: "WXTZ_ord_w2_ref", refund_id: "wx_bad_1", refund_status: "SUCCESS", amount: { total: 5800, refund: 1 } },
  });
  const badWh = await dispatchCloudAction(
    {
      db: h.db, ports: h.ports, adminJwtSecret: TEST_SECRET, invocationSource: "http_gateway",
      webhookSecrets: { wxpayPlatformPublicKeyPem: platformPubPem, wxpayApiV3Key: apiV3Key }, nowUtcMs: h.now + 500,
    },
    "webhook.wxpay",
    { headers: badAmtEnv.headers, rawBody: badAmtEnv.rawBody },
  );
  assert.equal(badWh.ok, false);
  assert.equal(badWh.code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, "ref_w2_bad_amt"))?.status, "refunding");

  // P1-13: partial-weaver scan does NOT write global checkpoint; >500 same-millisecond entries stay lossless on next incremental scan
  const dbL = new InMemoryDb();
  const wA = "usr_w_ld_a";
  const wB = "usr_w_ld_b";
  await dbL.put(COLLECTIONS.USERS, mkWeaver(wA, { weaverNo: "ZJ26912" }));
  await dbL.put(COLLECTIONS.USERS, mkWeaver(wB, { weaverNo: "ZJ26913" }));
  const tSat = h.now + 10_000;
  for (let i = 0; i < 505; i++) {
    const uid = i % 2 === 0 ? wA : wB;
    await postLedgerPair(dbL, {
      _id: `ld_sat_${i}`, eventType: "pkg_accrue", bizId: `biz_${i}`, payeeId: uid,
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
      creditSubAccountId: uid, amountFen: asFen(100), memo: "batch", createdAt: tSat,
    });
  }
  const partRec = await reconcileAllWeaverAccounts(dbL, [wA], { incremental: true, nowUtcMs: tSat + 10 });
  assert.equal(partRec.ok, true);
  assert.equal(await dbL.get(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint"), null, "Partial weaverIds must never persist global checkpoint");

  const fullRec1 = await reconcileAllWeaverAccounts(dbL, undefined, { incremental: true, nowUtcMs: tSat + 20 });
  assert.equal(fullRec1.ok, true);
  const cpAfterOverflow = await dbL.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint");
  const cpVal = cpAfterOverflow?.value as any;
  assert.equal(cpVal.upToCreatedAt, tSat);
  assert.equal(cpVal.boundaryEntryIds.length, 0);
  assert.equal(cpVal.balancesByUser[wA], undefined, "Checkpoint balances must exclude tSat entries so replay at >= tSat is exact");

  await postLedgerPair(dbL, {
    _id: "ld_after_sat", eventType: "pkg_accrue", bizId: "biz_after", payeeId: wA,
    debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
    creditSubAccountId: wA, amountFen: asFen(200), memo: "after", createdAt: tSat + 50,
  });
  const incRec2 = await reconcileAllWeaverAccounts(dbL, undefined, { incremental: true, nowUtcMs: tSat + 60 });
  assert.equal(incRec2.ok, true);
  assert.equal(incRec2.mismatches.length, 0);

  // P1-15: releaseAftersaleHold rejects terminal pkg & open refund; keeps cancelled shipment immutable and moves ready_to_ship -> manual_hold clearing bagQrCode
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_term", { status: "cancelled_made", aftersaleState: "resolved" }));
  await assert.rejects(
    () => releaseAftersaleHold(h.db, { packageId: "pkg_rel_term", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_openref", {
    status: "ready_to_ship", orderIds: ["ord_w2_openref"], aftersaleState: "pending_review", bagQrCode: "BAG-OR-1",
  }));
  await h.db.put(COLLECTIONS.REFUNDS, mkRefund("ref_w2_open", "ord_w2_openref", "pkg_rel_openref", { status: "pending_review" }));
  await assert.rejects(
    () => releaseAftersaleHold(h.db, { packageId: "pkg_rel_openref", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.INVALID_STATE_TRANSITION,
  );
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_rel_cship", {
    status: "ready_to_ship", orderIds: ["ord_w2_cship"], aftersaleState: "cancel_pickup_pending", bagQrCode: "BAG-CS-1",
  }));
  await h.db.put(COLLECTIONS.SHIPMENTS, mkShipment("pkg_rel_cship", { status: "cancelled", trackingNo: "OLD_TRK" }));
  const relCship = await releaseAftersaleHold(h.db, { packageId: "pkg_rel_cship", adminUserId: "usr_admin", nowUtcMs: h.now + 1000 });
  assert.equal(relCship.status, "manual_hold");
  assert.equal(relCship.bagQrCode, undefined);
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_rel_cship")))?.status, "cancelled");

  // P1-16: clearPenaltyPause clears pauseUntil even when consecutiveTimeouts === 0
  await h.db.put(COLLECTIONS.USERS, mkWeaver("usr_w_clear_p", { weaverNo: "ZJ26914", consecutiveTimeouts: 0, pauseUntil: h.now + 10 * DAY_MS, penaltyPauseUntil: h.now + 10 * DAY_MS }));
  const clearedW = await adminManageWeaverStatus(h.db, { userId: "usr_w_clear_p", clearPenaltyPause: true, now: h.now + 100 });
  assert.equal(clearedW.pauseUntil, undefined);
  assert.equal(clearedW.penaltyPauseUntil, undefined);

  // P1-18: commitDouyinImport does NOT merge a second order into a frozen confirming package
  await h.db.put(COLLECTIONS.STYLES, mkStyle("TZ-SASA-01"));
  const impFrozen = await commitDouyinImport(h.db, {
    orderRows: [
      { externalOrderId: "6943000000000001001", skuCode: "TZ-SASA-01", qty: 1, paidFen: asFen(5900), province: "浙江省", city: "杭州市", maskedName: "李*", maskedPhone: "138****8888" },
      { externalOrderId: "6943000000000001002", skuCode: "TZ-SASA-01", qty: 1, paidFen: asFen(5900), province: "浙江省", city: "杭州市", maskedName: "李*", maskedPhone: "138****8888" },
    ],
    refundRows: [{ externalOrderId: "6943000000000001001", refundStatus: "refunding", stage: "pending_review", reason: "仅退款待审" }],
    dispatchableAtMs: h.now + 4 * HOUR_MS,
    nowUtcMs: h.now + 100,
  });
  assert.equal(impFrozen.createdPackages, 2);
  assert.equal(impFrozen.mergedOrders, 0);

  // P1-19: requestMpBuyerRefund on signed package stamps aftersaleState="signed_return_pending" & blocks 7d settlement sweep
  await h.db.put(COLLECTIONS.ORDERS, mkOrder("ord_w2_sgn", { buyerUserId: buyerId, totalPaidFen: asFen(5800), status: "fulfilled", paidAt: h.now - 3 * DAY_MS }));
  await h.db.put(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_w2_sgn", {
    channel: "mp_wechat", buyerUserId: buyerId, assignedWeaverId: wId, orderIds: ["ord_w2_sgn"],
    status: "signed", signedAt: h.now - 2 * DAY_MS, settleEligibleAt: h.now + 5 * DAY_MS,
  }));
  await requestMpBuyerRefund(h.db, {
    orderId: "ord_w2_sgn", buyerUserId: buyerId, trigger: "buyer_return_7d", reason: "尺码偏小退货", nowUtcMs: h.now + 50,
  });
  const frozenSgnPkg = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_w2_sgn");
  assert.equal(frozenSgnPkg?.aftersaleState, "signed_return_pending");
  const settleBlocked = await sweepSettleEligiblePackages(h.db, h.now + 10 * DAY_MS);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_w2_sgn"))?.status, "signed");
  assert.ok((settleBlocked.skippedOpenRefundCount ?? 0) >= 1);
});

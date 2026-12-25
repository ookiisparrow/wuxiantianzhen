import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, ERROR_CODES, HOUR_MS, MINUTE_MS, asFen, asOrderId, asPackageId, asPaymentId, asRefundId, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type RefundDoc, type TicketDoc, type WeaverStockDoc } from "@wxtz/shared";
import {
  InMemoryDb,
  createCloudEntryMain,
  createCloudMainHandler,
  createMockExternalPorts,
  createMpBuyerOrder,
  createTcbCloudAdapter,
  getTypedConfig,
  ledgerKeyPay,
  loadWxPayV3LegacyMerchantsFromEnv,
  paymentId,
  requestContextStorage,
  sweepExpiredUnpaidOrders,
  type CloudBaseSdkLike,
  type TcbSdkLike,
} from "../index.ts";
import { REFRESH_TOKEN_GRACE_MS } from "../services/adminSessionService.ts";
import { TEST_SECRET, createHarness, createWxPayTestCrypto, generateRsaKeyPair, makeMockWxCloud, makeSignedWxPayEvent, makeTcbDatabaseFromMemory, mkAddr, mkOrder, mkPayment, mkPkg, mkRefund, mkStock, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

function makeTcbSdk(db: InMemoryDb): TcbSdkLike {
  return {
    SYMBOL_CURRENT_ENV: Symbol("CURRENT_ENV"),
    init: () => ({ database: () => makeTcbDatabaseFromMemory(db) }),
    getCloudbaseContext: (ctx) => {
      const rec = (ctx && typeof ctx === "object" ? ctx : {}) as Record<string, unknown>;
      const envStr = typeof rec.environ === "string" ? rec.environ : "";
      const out: Record<string, unknown> = {};
      for (const part of envStr.split(";")) {
        const idx = part.indexOf("=");
        if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
      }
      return { ...out, ...rec };
    },
  };
}

test("#42: Native SCF Timer triggers work in prod for both tcb and wx flavors, ignore generic TCB_SOURCE=scf, reject forged/HTTP/MP timers, and throw VerifiedTimerFailureError on failure", async () => {
  const dbTcb = new InMemoryDb();
  const prodTcbEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "tcb", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadTcbSdk: async () => makeTcbSdk(dbTcb),
  });

  const nativeScfCtx = {
    request_id: "scf-req-001",
    function_name: "wxtz-api",
    namespace: "cloud1-prod",
    tencentcloud_appid: "1250000001",
    environ: "TCB_SOURCE=scf;TCB_ENV=cloud1-prod;SCF_NAMESPACE=cloud1-prod",
  };

  for (const triggerName of [
    "dispatchHourly",
    "fiveMinWatchdog",
    "dailySettle0200",
    "dueAndStockAlertDaily9am",
    "weeklyGovernanceMonday9am",
  ] as const) {
    const res = await prodTcbEntry(
      { Type: "Timer", TriggerName: triggerName, Time: "2026-12-20T09:00:00Z", Message: "" },
      nativeScfCtx,
    );
    assert.equal("ok" in res && res.ok, true, `TCB native SCF timer ${triggerName} must succeed, got: ${JSON.stringify(res)}`);
  }

  // Generic TCB_SOURCE=scf must NOT populate SOURCE when no explicit WX_SOURCE/SOURCE exists
  const tcbAdapter = createTcbCloudAdapter(makeTcbSdk(dbTcb));
  const ctxPlainScf = requestContextStorage.run(nativeScfCtx, () => tcbAdapter.getWXContext());
  assert.equal(ctxPlainScf.SOURCE, undefined, "generic TCB_SOURCE=scf must be ignored as SOURCE");

  // WX flavor native SCF Timer with environ TCB_SOURCE=scf and camelCase SCF metadata
  const dbWx = new InMemoryDb();
  const prodWxEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "wx", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadWxSdk: async () => makeMockWxCloud(dbWx, () => ({})),
  });
  const wxRes = await prodWxEntry(
    { Type: "timer", TriggerName: "dispatchHourly", Time: "2026-12-20T10:00:00Z" },
    { requestId: "scf-req-wx-01", functionName: "wxtz-api", environ: "TCB_SOURCE=scf" },
  );
  assert.equal("ok" in wxRes && wxRes.ok, true, `WX native SCF timer must succeed, got: ${JSON.stringify(wxRes)}`);

  // WX flavor with MP identity in base wxCtx must NOT be promoted to verified native SCF timer
  const prodWxWithBaseMp = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "wx", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadWxSdk: async () => makeMockWxCloud(new InMemoryDb(), () => ({ OPENID: "oid_base_mp_caller" })),
  });
  const wxMpForged = await prodWxWithBaseMp(
    { Type: "Timer", TriggerName: "dispatchHourly" },
    { requestId: "scf-req-wx-02", functionName: "wxtz-api" },
  );
  assert.equal("ok" in wxMpForged && wxMpForged.ok, false, "WX timer with OPENID in base wxCtx must be rejected");

  // Forged timers MUST be rejected in production
  const forgedCases: Array<{ label: string; event: Record<string, unknown>; ctx: Record<string, unknown> }> = [
    { label: "empty context", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: {} },
    { label: "missing request_id", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { function_name: "wxtz-api", environ: "TCB_SOURCE=scf" } },
    { label: "missing function metadata", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { request_id: "req_only", environ: "TCB_SOURCE=scf" } },
    { label: "event has headers", event: { Type: "Timer", TriggerName: "dispatchHourly", headers: { host: "evil.test" } }, ctx: nativeScfCtx },
    { label: "event has requestContext", event: { Type: "Timer", TriggerName: "dispatchHourly", requestContext: { httpMethod: "POST" } }, ctx: nativeScfCtx },
    { label: "event has httpMethod", event: { Type: "Timer", TriggerName: "dispatchHourly", httpMethod: "POST" }, ctx: nativeScfCtx },
    { label: "event has isBase64Encoded", event: { Type: "Timer", TriggerName: "dispatchHourly", isBase64Encoded: false }, ctx: nativeScfCtx },
    { label: "MP identity in environ", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, environ: "TCB_SOURCE=scf;WX_OPENID=oid_attacker" } },
    { label: "MP APPID in reqCtx", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, APPID: "wx_mp_attacker" } },
    { label: "untrusted WX_SOURCE=wx_http", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, environ: "TCB_SOURCE=scf;WX_SOURCE=wx_http" } },
    { label: "untrusted TRIGGER_SRC=http", event: { Type: "Timer", TriggerName: "dispatchHourly" }, ctx: { ...nativeScfCtx, TRIGGER_SRC: "http" } },
  ];
  for (const fc of forgedCases) {
    const r = await prodTcbEntry(fc.event, fc.ctx);
    assert.equal("ok" in r && r.ok, false, `Forged timer (${fc.label}) must NOT succeed`);
  }

  // main.ts directly rejects timer shape when headers/requestContext/httpMethod exist even with TRIGGER_SRC=timer
  const directHandler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(new InMemoryDb(), () => ({ TRIGGER_SRC: "timer" })),
    ports: createMockExternalPorts(),
    env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });
  for (const extra of [{ headers: {} }, { requestContext: {} }, { httpMethod: "POST" }] as const) {
    const r = await directHandler({ Type: "Timer", TriggerName: "dispatchHourly", ...extra } as never);
    assert.equal("ok" in r && r.ok, false, `Timer shape with ${Object.keys(extra)[0]} must not execute cron`);
  }

  // Verified native SCF Timer throws VerifiedTimerFailureError on DB failure / subtask error
  const failingDb = new InMemoryDb();
  const origFindWhere = failingDb.findWhere.bind(failingDb);
  failingDb.findWhere = (async (...args: Parameters<typeof origFindWhere>) => {
    if (args[0] === COLLECTIONS.DISPATCH_OFFERS) throw new Error("SIMULATED_SCF_TIMER_SUBTASK_ERR");
    return origFindWhere(...args);
  }) as typeof failingDb.findWhere;
  const failingEntry = createCloudEntryMain({
    env: { NODE_ENV: "production", WXTZ_ENV_STAGE: "prod", WXTZ_CLOUD_SDK: "tcb", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
    loadTcbSdk: async () => makeTcbSdk(failingDb),
  });
  await assert.rejects(
    () => failingEntry({ Type: "Timer", TriggerName: "fiveMinWatchdog", Time: "2026-12-20T09:05:00Z" }, nativeScfCtx),
    (err: unknown) =>
      err instanceof Error &&
      err.name === "VerifiedTimerFailureError" &&
      err.message.includes("[CRON_FAILED] cron.fiveMinuteWatchdog") &&
      err.message.includes("SIMULATED_SCF_TIMER_SUBTASK_ERR"),
  );
});

test("#37: Upgrading legalEntityId to ltd with empty newMchId clears config/payment.mchId and never exposes sole-prop oldMchId as activeMchId", async () => {
  const h = createHarness({ extra: { wxpayMchId: "1678012345" } });

  // 1. Seed sole_prop with oldMchId
  await h.admin("admin.updateSettings", {
    finance: { legalEntityId: "sole_prop" },
    payment: { oldMchId: "1678012345", newMchId: "", selfShipReimbFen: 650 },
  });
  const solePayCfg = await getTypedConfig(h.db, "payment");
  assert.equal(solePayCfg.mchId, "1678012345");
  const soleSnap = await h.admin("admin.getSettingsSnapshot");
  assert.equal(soleSnap.entity.activeMchId, "1678012345");

  // 2. Upgrade to ltd with empty newMchId: must CLEAR config/payment.mchId and NOT fall back to oldMchId
  const upgraded = await h.admin("admin.updateSettings", {
    finance: { legalEntityId: "ltd" },
    payment: { oldMchId: "1678012345", newMchId: "" },
  });
  const ltdPayCfg = await getTypedConfig(h.db, "payment");
  assert.equal(ltdPayCfg.mchId, undefined, "config/payment.mchId must be cleared on ltd upgrade with empty newMchId");
  assert.equal(ltdPayCfg.oldMchId, "1678012345", "sole-prop mchId must be preserved in oldMchId");
  assert.equal(ltdPayCfg.newMchId, "");
  assert.equal(upgraded.snapshot.entity.legalEntityId, "ltd");
  assert.notEqual(upgraded.snapshot.entity.activeMchId, "1678012345", "buildSettingsSnapshot must not report sole-prop oldMchId as activeMchId");
  assert.equal(upgraded.snapshot.entity.activeMchId, "");

  // 3. Re-reading snapshot with sole-prop ctx.wxpayMchId still must NOT report oldMchId as activeMchId
  const ltdSnap = await h.admin("admin.getSettingsSnapshot");
  assert.equal(ltdSnap.entity.legalEntityId, "ltd");
  assert.equal(ltdSnap.entity.oldMchId, "1678012345");
  assert.equal(ltdSnap.entity.newMchId, "");
  assert.equal(ltdSnap.entity.activeMchId, "");

  // 4. Filling in newMchId sets active mchId to newMchId
  const withNewMch = await h.admin("admin.updateSettings", {
    payment: { newMchId: "1900009999" },
  });
  assert.equal((await getTypedConfig(h.db, "payment")).mchId, "1900009999");
  assert.equal(withNewMch.snapshot.entity.activeMchId, "1900009999");

  // 5. Clearing newMchId while ltd clears mchId again
  const clearedAgain = await h.admin("admin.updateSettings", {
    payment: { newMchId: "" },
  });
  assert.equal((await getTypedConfig(h.db, "payment")).mchId, undefined);
  assert.equal(clearedAgain.snapshot.entity.activeMchId, "");

  // 6. Upgrading via finance-only patch when payment only had sole-prop mchId (no oldMchId) preserves oldMchId and clears mchId
  const h2 = createHarness();
  await h2.db.put(COLLECTIONS.CONFIG, {
    _id: "payment",
    mchId: "1678099999",
    selfShipReimbFen: 500,
    value: { mchId: "1678099999", selfShipReimbFen: 500 },
    updatedAt: h2.now,
  });
  const finOnlyRes = await h2.admin("admin.updateSettings", { finance: { legalEntityId: "ltd" } });
  const pay2 = await getTypedConfig(h2.db, "payment");
  assert.equal(pay2.mchId, undefined);
  assert.equal(pay2.oldMchId, "1678099999");
  assert.equal(finOnlyRes.snapshot.entity.activeMchId, "");
});

test("#37: Production legacy WxPay V3 credentials fail-closed at startup when apiV3Key or platformPublicKeyPem is missing", () => {
  const soleKp = generateRsaKeyPair();
  const baseEntry = { mchId: "1900000111", serialNo: "SOLE_SER_1", privateKeyPem: soleKp.privateKey.replace(/\n/g, "\\n") };

  const missingBoth = JSON.stringify([baseEntry]);
  const missingV3Key = JSON.stringify([{ ...baseEntry, platformPublicKeyPem: soleKp.publicKey.replace(/\n/g, "\\n") }]);
  const missingPubPem = JSON.stringify([{ ...baseEntry, apiV3Key: "abcdefghijklmnopqrstuvwxyz123456" }]);
  const complete = JSON.stringify([{ ...baseEntry, platformPublicKeyPem: soleKp.publicKey.replace(/\n/g, "\\n"), apiV3Key: "abcdefghijklmnopqrstuvwxyz123456" }]);

  for (const prodEnv of [{ NODE_ENV: "production" }, { WXTZ_ENV_STAGE: "prod" }] as const) {
    for (const raw of [missingBoth, missingV3Key, missingPubPem]) {
      assert.throws(
        () => loadWxPayV3LegacyMerchantsFromEnv({ ...prodEnv, WXTZ_WXPAY_LEGACY_MCHS_JSON: raw }),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === ERROR_CODES.VALIDATION_ERROR,
      );
      assert.throws(
        () =>
          createCloudMainHandler({
            wxCloud: makeMockWxCloud(new InMemoryDb()) as CloudBaseSdkLike,
            ports: createMockExternalPorts(),
            env: { ...prodEnv, WXTZ_ADMIN_JWT_SECRET: TEST_SECRET, WXTZ_WXPAY_LEGACY_MCHS_JSON: raw },
          }),
        (err: unknown) => typeof err === "object" && err !== null && (err as { code?: string }).code === ERROR_CODES.VALIDATION_ERROR,
      );
    }
    const okList = loadWxPayV3LegacyMerchantsFromEnv({ ...prodEnv, WXTZ_WXPAY_LEGACY_MCHS_JSON: complete });
    assert.equal(okList.length, 1);
    assert.equal(okList[0]?.mchId, "1900000111");
    assert.doesNotThrow(() =>
      createCloudMainHandler({
        wxCloud: makeMockWxCloud(new InMemoryDb()) as CloudBaseSdkLike,
        ports: createMockExternalPorts(),
        env: { ...prodEnv, WXTZ_ADMIN_JWT_SECRET: TEST_SECRET, WXTZ_WXPAY_LEGACY_MCHS_JSON: complete },
      }),
    );
  }
});

test("#21: Cloud adminSessionService widens prevTokenHash replay grace window so dropped refresh responses recover hours later", async () => {
  assert.ok(REFRESH_TOKEN_GRACE_MS >= 12 * HOUR_MS, `Expected REFRESH_TOKEN_GRACE_MS >= 12h, got ${REFRESH_TOKEN_GRACE_MS}`);
  const h = createHarness({ extra: { adminPasscode: "WxtzAdmin2026!" } });
  const dev = await h.admin("admin.issueDeviceSession", { deviceLabel: "win11-primary", deviceType: "win11_helper" }, h.now);
  const rt0 = dev.refreshToken as string;

  // First refresh rotates rt0 -> rt1, simulating dropped HTTP response
  const r1 = await h.callOk("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: rt0 }, { nowUtcMs: h.now + HOUR_MS });
  assert.notEqual(r1.refreshToken, rt0);

  // Client replays rt0 2 hours later (well beyond old 5m window, within widened 24h grace window)
  const r2 = await h.callOk("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: rt0 }, { nowUtcMs: h.now + 3 * HOUR_MS });
  assert.notEqual(r2.refreshToken, r1.refreshToken);

  // Once client uses the new r2.refreshToken, rt0 is immediately invalidated
  const r3 = await h.callOk("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: r2.refreshToken }, { nowUtcMs: h.now + 4 * HOUR_MS });
  assert.notEqual(r3.refreshToken, r2.refreshToken);
  const oldReplay = await h.callErr("admin.refreshSession", { deviceId: dev.deviceId, refreshToken: rt0 }, { nowUtcMs: h.now + 4 * HOUR_MS + 1000 });
  assert.equal(oldReplay.code, ERROR_CODES.FORBIDDEN);
});

test("PR-12a: Real webhook.wxpay (TRANSACTION.SUCCESS & REFUND.SUCCESS) handles legacy orders, custom paymentId, duplicate replays, and guarded reopen without over-unlock or over-refund", async () => {
  const h = createHarness();
  const wxCrypto = createWxPayTestCrypto();
  const webhookSecrets = { wxpayPlatformPublicKeyPem: wxCrypto.publicKey, wxpayApiV3Key: wxCrypto.apiV3Key };
  const gwCtx = { invocationSource: "http_gateway" as const, wxpayMchId: "1600000001", webhookSecrets, nowUtcMs: h.now + 1000 };
  const signEvt = (payload: Record<string, unknown>, eventType?: string) =>
    makeSignedWxPayEvent({ eventType, platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, payload, nowUtcMs: h.now + 1000 });

  await seedCatalog(h.db, { now: h.now, products: true });
  const buyer = mkWeaver("usr_b_pr12a", { roles: ["buyer"], phone: "13970000001", buyerOpenid: "oid_b_pr12a" });
  const weaver = mkWeaver("usr_w_pr12a", { phone: "13970000002", pool: "mp", acceptingOrders: true, dailyCapacityMin: 300 });
  await putMany(h.db, [
    [COLLECTIONS.USERS, buyer],
    [COLLECTIONS.USERS, weaver],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_pr12a", buyer._id, "buyer_recv")],
  ]);

  // 1) Legacy order WITHOUT PaymentDoc and WITHOUT reservedStockDocId (reservation exists only on WEAVER_STOCK)
  const stockLegacy = mkStock(weaver._id, "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: asOrderId("ord_legacy_nopay"), qty: 1, expireAt: h.now + 15 * MINUTE_MS }],
    items: [{ sourceType: "premade_quota", createdAt: h.now - HOUR_MS }],
  });
  await putMany(h.db, [
    [COLLECTIONS.WEAVER_STOCK, stockLegacy],
    [COLLECTIONS.ORDERS, mkOrder("ord_legacy_nopay", { buyerUserId: buyer._id, receiverAddrId: "addr_b_pr12a", productId: "prod_rs_01", status: "unpaid", paymentId: undefined, reservedStockDocId: undefined, totalPaidFen: asFen(5800), createdAt: h.now })],
  ]);

  // Amount mismatch on legacy order without PaymentDoc must still be rejected via OrderDoc.totalPaidFen
  const badAmtEvt = signEvt({ out_trade_no: "ord_legacy_nopay", transaction_id: "WX_LEG_BAD", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 1 } });
  assert.equal((await h.callErr("webhook.wxpay", badAmtEvt, gwCtx)).code, ERROR_CODES.FORBIDDEN);

  // Valid signed webhook succeeds and duplicate replay is strictly idempotent
  const okLegacyEvt = signEvt({ out_trade_no: "ord_legacy_nopay", transaction_id: "WX_LEG_OK_1", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } });
  const leg1 = await h.callOk<{ packageId: string; alreadyProcessed: boolean }>("webhook.wxpay", okLegacyEvt, gwCtx);
  const leg2 = await h.callOk<{ packageId: string; alreadyProcessed: boolean }>("webhook.wxpay", okLegacyEvt, gwCtx);
  assert.deepEqual([leg1.alreadyProcessed, leg2.alreadyProcessed, leg1.packageId === leg2.packageId], [false, true, true]);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_legacy_nopay")))?.status, "paid");
  assert.ok(await h.db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyPay("ord_legacy_nopay")));
  assert.equal((await h.db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, (p) => p.orderIds.includes(asOrderId("ord_legacy_nopay")))).length, 1);
  const stkAfterLeg = (await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockLegacy._id))!;
  assert.deepEqual([stkAfterLeg.availableQty, stkAfterLeg.reservedQty, stkAfterLeg.reservations[0]?.paid], [0, 1, true]);

  // 2) Legacy order with CUSTOM ord.paymentId: webhook transitions custom PaymentDoc & duplicate replay keeps first wxTransactionId
  const customPayId = asPaymentId("pay_legacy_custom_01");
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_legacy_custom_pay", { buyerUserId: buyer._id, receiverAddrId: "addr_b_pr12a", productId: "prod_mto_01", status: "unpaid", paymentId: customPayId, totalPaidFen: asFen(5800), createdAt: h.now })],
    [COLLECTIONS.PAYMENTS, { ...mkPayment("ord_legacy_custom_pay", { buyerUserId: buyer._id, mchId: "1600000001", amountFen: asFen(5800), status: "init" }), _id: customPayId, outTradeNo: "WXTZ_ord_legacy_custom_pay" }],
  ]);
  const custEvt1 = signEvt({ out_trade_no: "WXTZ_ord_legacy_custom_pay", transaction_id: "WX_CUST_FIRST", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } });
  const custEvt2 = signEvt({ out_trade_no: "WXTZ_ord_legacy_custom_pay", transaction_id: "WX_CUST_REPLAY", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } });
  await h.callOk("webhook.wxpay", custEvt1, gwCtx);
  const custReplay = await h.callOk<{ alreadyProcessed: boolean }>("webhook.wxpay", custEvt2, gwCtx);
  assert.equal(custReplay.alreadyProcessed, true);
  const customPayAfter = (await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, customPayId))!;
  assert.deepEqual([customPayAfter.status, customPayAfter.wxTransactionId], ["paid", "WX_CUST_FIRST"]);

  // 3) Legacy unpaid order timeout close with custom paymentId + missing reservedStockDocId closes payment, clears stock once, and second sweep does not over-unlock
  const customClosePayId = asPaymentId("pay_legacy_close_01");
  const stockClose = mkStock("usr_w_pr12a_close", "TZ-SASA-01", {
    availableQty: 0,
    reservedQty: 1,
    reservations: [{ orderId: asOrderId("ord_legacy_close_1"), qty: 1, expireAt: h.now - 20 * MINUTE_MS }],
    items: [{ sourceType: "premade_quota", createdAt: h.now - HOUR_MS }],
  });
  await putMany(h.db, [
    [COLLECTIONS.WEAVER_STOCK, stockClose],
    [COLLECTIONS.ORDERS, mkOrder("ord_legacy_close_1", { buyerUserId: buyer._id, status: "unpaid", paymentId: customClosePayId, reservedStockDocId: undefined, createdAt: h.now - 40 * MINUTE_MS })],
    [COLLECTIONS.PAYMENTS, { ...mkPayment("ord_legacy_close_1", { buyerUserId: buyer._id, mchId: "1600000001", status: "init" }), _id: customClosePayId }],
  ]);
  const sw1 = await sweepExpiredUnpaidOrders(h.db, h.now);
  const sw2 = await sweepExpiredUnpaidOrders(h.db, h.now + MINUTE_MS);
  assert.deepEqual([sw1.closedOrders, sw1.releasedStockUnits, sw2.closedOrders, sw2.releasedStockUnits], [1, 1, 0, 0]);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_legacy_close_1")))?.status, "closed");
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, customClosePayId))?.status, "closed");
  const stkCloseAfter = (await h.db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockClose._id))!;
  assert.deepEqual([stkCloseAfter.availableQty, stkCloseAfter.reservedQty, stkCloseAfter.reservations.length], [1, 0, 0]);

  // 4) Reopening closed idempotent order transitions PaymentDoc closed->init, handles missing PaymentDoc, and refuses overwriting paid PaymentDoc
  const created = await createMpBuyerOrder(h.db, { buyerUserId: buyer._id, productId: "prod_mto_01", receiverAddrId: "addr_b_pr12a", qty: 1, idempotencyKey: "idem_pr12a_reopen", mchId: "1600000001", nowUtcMs: h.now - 40 * MINUTE_MS });
  await sweepExpiredUnpaidOrders(h.db, h.now);
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, created.payment._id))?.status, "closed");
  const reopened = await createMpBuyerOrder(h.db, { buyerUserId: buyer._id, productId: "prod_mto_01", receiverAddrId: "addr_b_pr12a", qty: 1, idempotencyKey: "idem_pr12a_reopen", mchId: "1600000001", nowUtcMs: h.now + 5000 });
  assert.deepEqual([reopened.order.status, reopened.payment.status], ["unpaid", "init"]);
  // Drifted state: closed order whose PaymentDoc is already paid must NEVER be overwritten back to init
  const paidBlocked = await createMpBuyerOrder(h.db, { buyerUserId: buyer._id, productId: "prod_mto_01", receiverAddrId: "addr_b_pr12a", qty: 1, idempotencyKey: "idem_pr12a_paid_guard", mchId: "1600000001", nowUtcMs: h.now - 40 * MINUTE_MS });
  await sweepExpiredUnpaidOrders(h.db, h.now);
  const { transitionPaymentStatus } = await import("../index.ts");
  await transitionPaymentStatus(h.db, paidBlocked.payment._id, "paid", (c) => c.status === "closed", () => ({ wxTransactionId: "WX_ALREADY_PAID", paidAt: h.now + 100 }));
  await assert.rejects(
    () => createMpBuyerOrder(h.db, { buyerUserId: buyer._id, productId: "prod_mto_01", receiverAddrId: "addr_b_pr12a", qty: 1, idempotencyKey: "idem_pr12a_paid_guard", mchId: "1600000001", nowUtcMs: h.now + 6000 }),
    (e: any) => e?.code === ERROR_CODES.CAS_CONFLICT,
  );
  assert.equal((await h.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paidBlocked.payment._id))?.status, "paid");

  // 5) Concurrent duplicate signed REFUND.SUCCESS webhooks converge to succeeded once with zero DLQ or failure alerts
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_ref_wh_dup", { buyerUserId: buyer._id, status: "paid", totalPaidFen: asFen(5800) })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_ref_wh_dup", { buyerUserId: buyer._id, mchId: "1600000001", amountFen: asFen(5800), status: "paid", paidAt: h.now - HOUR_MS })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_ref_wh_dup", { orderIds: ["ord_ref_wh_dup"], buyerUserId: buyer._id, status: "cancelled_full" })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_ord_ref_wh_dup_1", "ord_ref_wh_dup", "pkg_ref_wh_dup", { trigger: "buyer_pre_dispatch", autoApproved: true, weaverCraftPolicy: "none", amountFen: asFen(5800), status: "refunding", createdAt: h.now - 10 * MINUTE_MS })],
  ]);
  const refOkEvt = signEvt({ mchid: "1600000001", out_trade_no: "WXTZ_ord_ref_wh_dup", out_refund_no: "ref_ord_ref_wh_dup_1", refund_id: "WX_REF_DUP_OK", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } }, "REFUND.SUCCESS");
  const refWhResults = await Promise.all([
    h.callOk("webhook.wxpay", refOkEvt, gwCtx),
    h.callOk("webhook.wxpay", refOkEvt, gwCtx),
    h.callOk("webhook.wxpay", refOkEvt, gwCtx),
  ]);
  assert.equal(refWhResults.length, 3);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId("ref_ord_ref_wh_dup_1")))?.status, "succeeded");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_ref_wh_dup")))?.status, "refunded");
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.bizId === "ref_ord_ref_wh_dup_1")).length, 1);
  assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, `tkt_wx_refund_failed_ref_ord_ref_wh_dup_1` as never), null);
  assert.equal((await h.db.find(COLLECTIONS.CONFIG, (d) => d._id.startsWith("dlq:"))).length, 0);
});

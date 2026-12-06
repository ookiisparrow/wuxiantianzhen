import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  ZERO_FEN,
  asFen,
  type AddressDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type ProductDoc,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  commitDouyinImport,
  computeCurrentMonthSalesFen,
  createMockExternalPorts,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  dispatchCloudAction,
  formatRfc3339Cst,
  handleKuaidi100Webhook,
  loadWxPayV3ConfigFromEnv,
  loadWxPayV3LegacyMerchantsFromEnv,
  mapCarrierToWeChatExpressCompany,
  maskPhoneForWeChatShipping,
  runDailyDueAndStockAlerts,
  signAdminJwt,
  sweepPendingWeChatShippingUploads,
  verifyAndDecryptWxPayV3NotificationWithKeys,
} from "../index.ts";
import { initBuyerCloudRuntime } from "../../../mp-buyer/utils/cloud.ts";
import { initWeaverCloudRuntime } from "../../../mp-weaver/utils/cloud.ts";

const ADMIN_SECRET = "test_admin_secret_at_least_16_chars";
const BANK_SECRET = "test_bank_crypto_secret_32_bytes!";

function generateRsaKeyPair() {
  return crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function buildSignedWxPayWebhook(params: {
  platformPrivateKeyPem: string;
  apiV3Key: string;
  payload: Record<string, unknown>;
  nowUtcMs: number;
}): { headers: Record<string, string>; rawBody: string } {
  const nonce = "nonce1234567"; // 12 bytes for AES-256-GCM
  const associatedData = "transaction";
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(params.apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(associatedData, "utf8"));
  const plaintext = Buffer.from(JSON.stringify(params.payload), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const rawBody = JSON.stringify({
    event_type: "TRANSACTION.SUCCESS",
    resource: {
      algorithm: "AEAD_AES_256_GCM",
      ciphertext: encrypted.toString("base64"),
      nonce,
      associated_data: associatedData,
    },
  });
  const ts = String(Math.floor(params.nowUtcMs / 1000));
  const hdrNonce = "hdr_nonce_001";
  const signMsg = `${ts}\n${hdrNonce}\n${rawBody}\n`;
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(signMsg, "utf8");
  signer.end();
  const sig = signer.sign(params.platformPrivateKeyPem, "base64");
  return {
    headers: {
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": hdrNonce,
      "Wechatpay-Signature": sig,
    },
    rawBody,
  };
}

test("wxpay v3 routes transition refunds to legacy sole-prop merchant while new prepays require primary ltd merchant", async () => {
  const ltdKp = generateRsaKeyPair();
  const soleKp = generateRsaKeyPair();

  assert.throws(
    () => loadWxPayV3LegacyMerchantsFromEnv({ WXTZ_WXPAY_LEGACY_MCHS_JSON: "{bad" }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  assert.throws(
    () => loadWxPayV3LegacyMerchantsFromEnv({ WXTZ_WXPAY_LEGACY_MCHS_JSON: JSON.stringify([{ mchId: "19001" }]) }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const cfg = loadWxPayV3ConfigFromEnv({
    WXTZ_WXPAY_MCH_ID: "1900000222",
    WXTZ_WXPAY_APP_ID: "wxbuyer_prod_01",
    WXTZ_WXPAY_CERT_SERIAL_NO: "LTD_SERIAL_222",
    WXTZ_WXPAY_PRIVATE_KEY_PEM: ltdKp.privateKey.replace(/\n/g, "\\n"),
    WXTZ_WXPAY_NOTIFY_URL: "https://api.example.com/webhook/wxpay",
    WXTZ_WXPAY_LEGACY_MCHS_JSON: JSON.stringify([
      {
        mchId: "1900000111",
        serialNo: "SOLE_SERIAL_111",
        privateKeyPem: soleKp.privateKey.replace(/\n/g, "\\n"),
      },
    ]),
  });
  assert.ok(cfg);
  assert.equal(cfg.legacyMerchants?.length, 1);

  const calls: Array<{ url: string; auth: string; body: string }> = [];
  const port = createWxPayV3PaymentPort(cfg, {
    nowUtcMs: () => 1_765_000_000_000,
    nonceGenerator: () => "fixednonce01",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, auth: headers.Authorization ?? "", body: String(init?.body ?? "") });
      if (url.endsWith("/v3/pay/transactions/jsapi")) {
        return makeJsonResponse({ prepay_id: "wx_prepay_ltd_1" });
      }
      return makeJsonResponse({ refund_id: "wx_ref_ok_1", status: "SUCCESS" });
    }) as typeof fetch,
  });

  // Primary ltd merchant accepts new prepays
  const prepay = await port.createJsapiPrepay({
    mchId: "1900000222",
    outTradeNo: "WXTZ_ord_new_1",
    buyerOpenid: "oid_b_1",
    amountFen: asFen(4900),
    description: "天真挂件",
  });
  assert.equal(prepay.prepayId, "wx_prepay_ltd_1");
  assert.match(calls[0]!.auth, /mchid="1900000222".*serial_no="LTD_SERIAL_222"/);

  // Legacy sole-prop merchant MUST NOT accept new prepays
  await assert.rejects(
    () =>
      port.createJsapiPrepay({
        mchId: "1900000111",
        outTradeNo: "WXTZ_ord_bad_legacy",
        buyerOpenid: "oid_b_1",
        amountFen: asFen(4900),
        description: "不允许旧商户收新单",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // Legacy sole-prop merchant DOES route historical order refunds and signs with legacy key!
  const ref = await port.initiateRefund({
    mchId: "1900000111",
    outTradeNo: "WXTZ_ord_old_sole",
    outRefundNo: "ref_old_sole_1",
    refundFen: asFen(4900),
    totalFen: asFen(4900),
    reason: "7天无理由退货",
  });
  assert.equal(ref.wxRefundId, "wx_ref_ok_1");
  const refCall = calls[1]!;
  assert.match(refCall.auth, /mchid="1900000111".*serial_no="SOLE_SERIAL_111"/);
  const sigMatch = /signature="([^"]+)"/.exec(refCall.auth);
  assert.ok(sigMatch?.[1]);
  const verifyMsg = `POST\n/v3/refund/domestic/refunds\n1765000000\nfixednonce01\n${refCall.body}\n`;
  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(verifyMsg, "utf8");
  verifier.end();
  assert.equal(verifier.verify(soleKp.publicKey, Buffer.from(sigMatch[1], "base64")), true);

  // Unknown merchant still fails closed
  await assert.rejects(
    () =>
      port.initiateRefund({
        mchId: "9999999999",
        outTradeNo: "WXTZ_x",
        outRefundNo: "ref_x",
        refundFen: asFen(100),
        totalFen: asFen(100),
        reason: "unknown",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );
});

test("verifyAndDecryptWxPayV3NotificationWithKeys verifies both primary and legacy keys and fails closed on forgery", () => {
  const now = 1_765_000_000_000;
  const ltdPlatformKp = generateRsaKeyPair();
  const solePlatformKp = generateRsaKeyPair();
  const ltdKey = "12345678901234567890123456789012";
  const soleKey = "abcdefghijklmnopqrstuvwxyz123456";

  const keys = [
    { mchId: "1900000222", platformPublicKeyPem: ltdPlatformKp.publicKey, apiV3Key: ltdKey },
    { mchId: "1900000111", platformPublicKeyPem: solePlatformKp.publicKey, apiV3Key: soleKey },
  ];

  const legacyHook = buildSignedWxPayWebhook({
    platformPrivateKeyPem: solePlatformKp.privateKey,
    apiV3Key: soleKey,
    payload: {
      out_trade_no: "WXTZ_ord_legacy_01",
      transaction_id: "4200000111222333",
      trade_state: "SUCCESS",
      mchid: "1900000111",
    },
    nowUtcMs: now,
  });
  const dec = verifyAndDecryptWxPayV3NotificationWithKeys({
    headers: legacyHook.headers,
    rawBody: legacyHook.rawBody,
    keys,
    nowUtcMs: now,
  });
  assert.equal(dec.out_trade_no, "WXTZ_ord_legacy_01");
  assert.equal(dec.mchid, "1900000111");

  // Tampered body must fail closed
  assert.throws(
    () =>
      verifyAndDecryptWxPayV3NotificationWithKeys({
        headers: legacyHook.headers,
        rawBody: `${legacyHook.rawBody} `,
        keys,
        nowUtcMs: now,
      }),
    (err: any) => err?.code === ERROR_CODES.FORBIDDEN,
  );
});

test("WeChat upload_shipping_info adapter builds official payload, refreshes expired token, and Kuaidi100 webhook uploads once + retries failures", async () => {
  assert.equal(mapCarrierToWeChatExpressCompany("zhongtong"), "ZTO");
  assert.equal(mapCarrierToWeChatExpressCompany("shunfeng"), "SF");
  assert.equal(mapCarrierToWeChatExpressCompany("jtexpress"), "JTSD");
  assert.equal(maskPhoneForWeChatShipping("13805716611"), "138****6611");
  assert.equal(formatRfc3339Cst(Date.UTC(2026, 11, 5, 9, 5, 3)), "2026-12-05T17:05:03+08:00");

  // 1. Real HTTP adapter test with expired-token retry
  const httpCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let shippingAttempt = 0;
  const wxPorts = createWeChatOpenApiPorts(
    {
      buyer: { appId: "wx_buyer_01", appSecret: "sec_buyer_01" },
      baseUrl: "https://api.weixin.qq.com",
    },
    {
      nowUtcMs: () => Date.UTC(2026, 11, 5, 9, 0, 0),
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        httpCalls.push({ url, body });
        if (url.includes("/cgi-bin/stable_token")) {
          return makeJsonResponse({ access_token: `tok_${httpCalls.length}`, expires_in: 7200 });
        }
        shippingAttempt++;
        if (shippingAttempt === 1) {
          return makeJsonResponse({ errcode: 40001, errmsg: "invalid credential" });
        }
        return makeJsonResponse({ errcode: 0, errmsg: "ok" });
      }) as typeof fetch,
    },
  );

  const upRes = await wxPorts.shipping.uploadMiniProgramShippingInfo({
    wxTransactionId: "420000999888",
    trackingNo: "SF100200300400",
    carrierCode: "shunfeng",
    itemDesc: "天真挂件×1",
    buyerOpenid: "oid_buyer_real",
    receiverContactPhone: "13900008899",
    uploadTimeMs: Date.UTC(2026, 11, 5, 9, 0, 0),
  });
  assert.equal(upRes.uploaded, true);
  assert.equal(shippingAttempt, 2);
  const lastShipCall = httpCalls[httpCalls.length - 1]!;
  assert.ok(lastShipCall.url.includes("/wxa/sec/order/upload_shipping_info"));
  assert.deepEqual(lastShipCall.body.order_key, { order_number_type: 2, transaction_id: "420000999888" });
  assert.equal(lastShipCall.body.logistics_type, 1);
  assert.equal(lastShipCall.body.delivery_mode, 1);
  assert.equal(lastShipCall.body.upload_time, "2026-12-05T17:00:00+08:00");
  const shipList = lastShipCall.body.shipping_list as Array<Record<string, any>>;
  assert.equal(shipList[0]!.express_company, "SF");
  assert.equal(shipList[0]!.tracking_no, "SF100200300400");
  assert.deepEqual(shipList[0]!.contact, { receiver_contact: "139****8899" });

  // 2. End-to-end Kuaidi100 webhook -> best-effort failure -> 5-min watchdog retry -> uploaded once
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 11, 5, 9, 0, 0);
  await db.insert<UserDoc>(COLLECTIONS.USERS, {
    _id: "usr_b_01",
    buyerOpenid: "oid_b_01",
    phone: "13800001111",
    roles: ["buyer"],
    tags: [],
    verifyLevel: "phone",
    funnelStage: "none",
    acceptingOrders: false,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 0,
    speedFactor: 1,
    stockQuota: {},
    creditScore: 100,
    consecutiveTimeouts: 0,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert<AddressDoc>(COLLECTIONS.ADDRESSES, {
    _id: "addr_b_01",
    ownerUserId: "usr_b_01",
    type: "buyer_recv",
    contactName: "李女士",
    contactPhone: "13800001111",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路 88 号",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  await db.insert<PaymentDoc>(COLLECTIONS.PAYMENTS, {
    _id: "pay_ord_wx_01",
    orderId: "ord_wx_01",
    buyerUserId: "usr_b_01",
    legalEntityId: "sole_prop",
    mchId: "1900000111",
    outTradeNo: "WXTZ_ord_wx_01",
    wxTransactionId: "420000123456",
    amountFen: asFen(4900),
    status: "paid",
    paidAt: now,
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_wx_01",
    channel: "mp_wechat",
    legalEntityId: "sole_prop",
    poolTarget: "mp",
    orderIds: ["ord_wx_01"],
    externalOrderIds: [],
    buyerUserId: "usr_b_01",
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        skuName: "天真挂件",
        qty: 1,
        standardMin: 120,
        yarnBomSnapshot: [],
        materialCostFen: asFen(500),
        craftFeeFen: asFen(2500),
        yarnPoolAccrualFen: asFen(510),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 120,
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_01",
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: now,
    acceptedAt: now,
    version: 1,
    updatedAt: now,
  });
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_wx_01",
    packageId: "pkg_wx_01",
    fulfillMode: "kuaidi100_pickup",
    receiverAddrId: "addr_b_01",
    kuaidi100TaskId: "kd_task_01",
    carrierCode: "zhongtong",
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 1,
    updatedAt: now,
  });

  // First attempt fails transiently: webhook MUST STILL advance to shipped without throwing!
  let failOnce = true;
  const mockPorts = createMockExternalPorts();
  const flakyShipping = {
    async uploadMiniProgramShippingInfo(p: Parameters<NonNullable<typeof mockPorts.shipping>["uploadMiniProgramShippingInfo"]>[0]) {
      if (failOnce) {
        failOnce = false;
        throw new Error("WeChat 502 temporary outage");
      }
      return mockPorts.shipping!.uploadMiniProgramShippingInfo(p);
    },
  };

  const hookRes = await handleKuaidi100Webhook(db, {
    taskId: "kd_task_01",
    state: "picked_up",
    trackingNo: "ZT7788990011",
    carrierCode: "zhongtong",
    shippingCostFen: 650,
    shippingPort: flakyShipping,
    nowUtcMs: now + 1000,
  });
  assert.equal(hookRes.packageStatus, "shipped");
  assert.equal(hookRes.wxShippingSyncStatus, "failed");

  // Ship fee ledger entry carries legalEntityId
  const shipFeeEntry = await db.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, "ship_fee:pkg_wx_01");
  assert.equal(shipFeeEntry?.legalEntityId, "sole_prop");

  // 5-minute watchdog retries and succeeds
  const sweep1 = await sweepPendingWeChatShippingUploads(db, flakyShipping, now + 5 * 60_000);
  assert.equal(sweep1.uploadedCount, 1);
  assert.equal(mockPorts.logs.shippingUploads.length, 1);
  assert.equal(mockPorts.logs.shippingUploads[0]!.trackingNo, "ZT7788990011");

  // Second sweep is strictly idempotent (0 duplicate uploads)
  const sweep2 = await sweepPendingWeChatShippingUploads(db, flakyShipping, now + 10 * 60_000);
  assert.equal(sweep2.checkedCount, 0);
  assert.equal(mockPorts.logs.shippingUploads.length, 1);
});

test("legalEntityId isolates monthly tax cap across sole_prop -> ltd upgrade and doudianShopId prevents cross-shop merging", async () => {
  const db = new InMemoryDb();
  const now = Date.UTC(2026, 11, 5, 4, 0, 0);
  const style: StyleDoc = {
    _id: "TZ-SASA-01",
    name: "萨萨挂件",
    riskClass: "core",
    standardMin: 120,
    patternId: "pat_1",
    yarnBom: [],
    wasteRateBp: 1000,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(500),
    yarnPoolAccrualFen: asFen(510),
    craftFeeFen: asFen(2500),
    weaverShipShareFen: asFen(300),
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  };
  await db.insert(COLLECTIONS.STYLES, style);

  // Import two orders from the SAME customer across two different Douyin shops (D1 sole_prop vs D2 ltd)
  const res1 = await commitDouyinImport(db, {
    orderRows: [
      {
        externalOrderId: "DY_SHOP1_001",
        skuCode: "TZ-SASA-01",
        qty: 1,
        paidFen: 5_000_000, // ¥50,000
        province: "浙江省",
        city: "杭州市",
        maskedName: "张*",
        maskedPhone: "138****0001",
      },
    ],
    confirmZeroRefundsToday: true,
    legalEntityId: "sole_prop",
    doudianShopId: "D1",
    dispatchableAtMs: now + DAY_MS,
    nowUtcMs: now,
  });
  const res2 = await commitDouyinImport(db, {
    orderRows: [
      {
        externalOrderId: "DY_SHOP2_001",
        skuCode: "TZ-SASA-01",
        qty: 1,
        paidFen: 4_500_000, // ¥45,000
        province: "浙江省",
        city: "杭州市",
        maskedName: "张*",
        maskedPhone: "138****0001",
      },
    ],
    confirmZeroRefundsToday: true,
    legalEntityId: "ltd",
    doudianShopId: "D2",
    dispatchableAtMs: now + DAY_MS,
    nowUtcMs: now + 1000,
  });
  assert.equal(res1.createdPackages, 1);
  assert.equal(res2.createdPackages, 1);
  assert.equal(res2.mergedOrders, 0);

  // Legacy order with undefined legalEntityId counts under sole_prop (backward compatibility)
  await db.insert<OrderDoc>(COLLECTIONS.ORDERS, {
    _id: "ord_legacy_no_entity",
    channel: "mp_wechat",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(1_000_000), // ¥10,000
    buyerShipFeeFen: ZERO_FEN,
    status: "paid",
    paidAt: now,
    createdAt: now,
    updatedAt: now,
  });

  assert.equal(await computeCurrentMonthSalesFen(db, now, "sole_prop"), asFen(6_000_000));
  assert.equal(await computeCurrentMonthSalesFen(db, now, "ltd"), asFen(4_500_000));
  assert.equal(await computeCurrentMonthSalesFen(db, now), asFen(10_500_000));

  // When config/finance sets legalEntityId = "ltd", daily alert scopes strictly to ltd (¥45,000 < ¥80,000 threshold)
  await db.put(COLLECTIONS.CONFIG, {
    _id: "finance",
    value: { legalEntityId: "ltd", monthlyRevenueTaxAlertFen: 8_000_000 },
    legalEntityId: "ltd",
    monthlyRevenueTaxAlertFen: 8_000_000,
    updatedAt: now,
  });
  const alert = await runDailyDueAndStockAlerts(db, now);
  assert.equal(alert.legalEntityId, "ltd");
  assert.equal(alert.currentMonthSalesFen, asFen(4_500_000));
  assert.equal(alert.taxAlertTriggered, false);
});

test("auth.login blocks openid/unionid rebind by default and archives legacy identifiers when authMigration window is enabled", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 11, 5, 10, 0, 0);

  // Initial login with sole-prop AppID & unionid
  const first = await dispatchCloudAction(
    {
      db,
      ports,
      app: "mp-weaver",
      openid: "oid_w_old",
      unionid: "uid_old",
      invocationSource: "mp_client",
      adminJwtSecret: ADMIN_SECRET,
      nowUtcMs: now,
    },
    "auth.login",
    { phoneCode: "wx_phone_13911112222" },
  );
  assert.equal(first.ok, true);
  const originalUserId = (first as any).data.user._id as string;

  // By default, different openid on same phone is blocked (fail-closed anti-takeover)
  const blocked = await dispatchCloudAction(
    {
      db,
      ports,
      app: "mp-weaver",
      openid: "oid_w_new",
      unionid: "uid_new",
      invocationSource: "mp_client",
      adminJwtSecret: ADMIN_SECRET,
      nowUtcMs: now + 1000,
    },
    "auth.login",
    { phoneCode: "wx_phone_13911112222" },
  );
  assert.equal(blocked.ok, false);
  assert.equal((blocked as any).code, ERROR_CODES.FORBIDDEN);

  // Admin enables controlled migration window via config/authMigration
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: now + 3600_000 }, ADMIN_SECRET);
  const setCfg = await dispatchCloudAction(
    {
      db,
      ports,
      invocationSource: "http_gateway",
      adminJwtSecret: ADMIN_SECRET,
      adminToken,
      nowUtcMs: now + 2000,
    },
    "admin.setConfig",
    { key: "authMigration", value: { allowOpenidRebind: true, allowUnionidRebind: true } },
  );
  assert.equal(setCfg.ok, true);

  // Server-verified getPhoneNumber rebind succeeds and preserves same usr_<id> while archiving legacy IDs
  const rebound = await dispatchCloudAction(
    {
      db,
      ports,
      app: "mp-weaver",
      openid: "oid_w_new",
      unionid: "uid_new",
      invocationSource: "mp_client",
      adminJwtSecret: ADMIN_SECRET,
      nowUtcMs: now + 3000,
    },
    "auth.login",
    { phoneCode: "wx_phone_13911112222" },
  );
  assert.equal(rebound.ok, true);
  const user = (rebound as any).data.user as UserDoc;
  assert.equal(user._id, originalUserId);
  assert.equal(user.weaverOpenid, "oid_w_new");
  assert.equal(user.unionid, "uid_new");
  assert.deepEqual(user.legacyWeaverOpenids, ["oid_w_old"]);
  assert.deepEqual(user.legacyUnionids, ["uid_old"]);
});

test("dual mini-programs support shared wx.cloud.Cloud initialization and mp-weaver drops obsolete buyerCashierAppId", async () => {
  const initCalls: unknown[] = [];
  const sharedCtors: unknown[] = [];
  let sharedInitCount = 0;

  class FakeSharedCloud {
    opts: unknown;
    constructor(opts: unknown) {
      this.opts = opts;
      sharedCtors.push(opts);
    }
    async init() {
      sharedInitCount++;
    }
  }

  const prevWx = (globalThis as any).wx;
  try {
    (globalThis as any).wx = {
      cloud: {
        init(opts: unknown) {
          initCalls.push(opts);
        },
        Cloud: FakeSharedCloud,
      },
    };

    // Host mini-program (no cloudResourceAppid) -> native wx.cloud.init
    const hostData: Record<string, any> = { cloudEnvId: "prod-env-01", cloudResourceAppid: "" };
    initWeaverCloudRuntime(hostData);
    assert.deepEqual(initCalls, [{ env: "prod-env-01", traceUser: true }]);
    assert.equal(sharedCtors.length, 0);

    // Secondary mini-program (with cloudResourceAppid) -> shared wx.cloud.Cloud
    const secondaryData: Record<string, any> = {
      cloudEnvId: "prod-env-01",
      cloudResourceAppid: "wx_host_appid_01",
    };
    initBuyerCloudRuntime(secondaryData);
    assert.deepEqual(sharedCtors, [{ resourceAppid: "wx_host_appid_01", resourceEnv: "prod-env-01" }]);
    const resolved = await secondaryData._cloudInitPromise;
    assert.equal(sharedInitCount, 1);
    assert.equal(resolved, secondaryData._cloudInstance);
  } finally {
    if (prevWx === undefined) delete (globalThis as any).wx;
    else (globalThis as any).wx = prevWx;
  }

  const weaverAppSrc = fs.readFileSync(
    path.resolve(process.cwd(), "packages/mp-weaver/app.ts"),
    "utf8",
  );
  assert.equal(weaverAppSrc.includes("buyerCashierAppId"), false);
});

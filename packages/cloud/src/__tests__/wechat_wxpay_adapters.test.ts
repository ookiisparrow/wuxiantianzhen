import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { COLLECTIONS, ERROR_CODES, ZERO_FEN, asFen, type OrderDoc, type PaymentDoc, type StyleDoc, type UserDoc } from "@wxtz/shared";
import {
  InMemoryDb,
  buildAppByAppIdFromEnv,
  buildWxPayMiniProgramPayParams,
  computeWxPayV3AuthHeader,
  createCloudMainHandler,
  createWeChatOpenApiPorts,
  createWxPayV3PaymentPort,
  loadWeChatMiniAppConfigFromEnv,
  loadWxPayV3ConfigFromEnv,
  normalizePemEnv,
  type CloudBaseSdkLike,
  type WxCloudCollection,
  type WxCloudDatabase,
} from "../index.ts";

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

function makeMockWxCloud(db: InMemoryDb, wxContext: { OPENID?: string; UNIONID?: string; APPID?: string } = {}): CloudBaseSdkLike {
  const mkCol = (name: string): WxCloudCollection => ({
    doc(id: string) {
      return {
        async get() {
          const doc = await db.get(name as any, id);
          return doc ? { data: structuredClone(doc) } : {};
        },
        async set({ data }: { data: Record<string, unknown> }) {
          await db.put(name as any, { ...structuredClone(data), _id: id } as any);
          return { stats: { updated: 1 } };
        },
        async remove() {
          return { stats: { removed: 0 } };
        },
      };
    },
    async add({ data }: { data: Record<string, unknown> }) {
      const id = String(data._id ?? `auto_${Date.now()}_${Math.random()}`);
      const res = await db.insert(name as any, { ...structuredClone(data), _id: id } as any);
      if (!res.inserted) throw new Error(`errCode: -502001 duplicate key _id=${id}`);
      return { _id: id };
    },
    where(query: Record<string, unknown>) {
      return {
        limit(n: number) {
          return {
            async get() {
              const rows = await db.findWhere(name as any, query as any);
              return { data: rows.slice(0, n).map((r) => structuredClone(r)) };
            },
          };
        },
      };
    },
  });
  const wxDb: WxCloudDatabase = {
    collection: (name: string) => mkCol(name),
    async runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T> {
      return fn(wxDb);
    },
  };
  return {
    DYNAMIC_CURRENT_ENV: Symbol("DYNAMIC_CURRENT_ENV"),
    init() {},
    database: () => wxDb,
    getWXContext: () => wxContext,
  };
}

test("loadWxPayV3ConfigFromEnv returns null when unconfigured, supports buyer AppID fallback & escaped PEM, and fails closed on partial env", () => {
  assert.equal(loadWxPayV3ConfigFromEnv({}), null);
  // Setting only MCH_ID for webhook/db config does not force outbound payment adapter
  assert.equal(loadWxPayV3ConfigFromEnv({ WXTZ_WXPAY_MCH_ID: "1600000001" }), null);

  assert.throws(
    () =>
      loadWxPayV3ConfigFromEnv({
        WXTZ_WXPAY_MCH_ID: "1600000001",
        WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL01",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const kp = generateRsaKeyPair();
  const singleLinePem = kp.privateKey.replace(/\n/g, "\\n");
  const cfg = loadWxPayV3ConfigFromEnv({
    WXTZ_WXPAY_MCH_ID: "1600000001",
    WXTZ_WX_BUYER_APP_ID: "wxbuyer0001",
    WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL01",
    WXTZ_WXPAY_PRIVATE_KEY_PEM: singleLinePem,
    WXTZ_WXPAY_NOTIFY_URL: "https://example.com/webhook/wxpay",
  });
  assert.ok(cfg);
  assert.equal(cfg.appId, "wxbuyer0001");
  assert.equal(cfg.privateKeyPem, kp.privateKey.trim());
  assert.equal(normalizePemEnv(singleLinePem), kp.privateKey.trim());
});

test("createWxPayV3PaymentPort signs JSAPI prepay & wx.requestPayment paySign with RSA-SHA256 and submits domestic refunds", async () => {
  const kp = generateRsaKeyPair();
  const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = String(init?.body ?? "");
    calls.push({ url, method: init?.method ?? "GET", headers, body });

    if (url.endsWith("/v3/pay/transactions/jsapi")) {
      return makeJsonResponse({ prepay_id: "wx20261130_prepay_001" });
    }
    if (url.endsWith("/v3/refund/domestic/refunds")) {
      return makeJsonResponse({ refund_id: "503011223344", status: "PROCESSING" });
    }
    return makeJsonResponse({ code: "NOT_FOUND", message: "unexpected url" }, 404);
  }) as typeof fetch;

  let nonceSeq = 0;
  const fixedNow = 1796025600_000; // 1796025600 sec
  const port = createWxPayV3PaymentPort(
    {
      mchId: "1600000001",
      appId: "wxbuyer0001",
      serialNo: "CERT_SERIAL_99",
      privateKeyPem: kp.privateKey,
      notifyUrl: "https://api.wxtz.example/webhook/wxpay",
    },
    {
      fetchImpl: mockFetch,
      nowUtcMs: () => fixedNow,
      nonceGenerator: () => `nonce_fixed_${++nonceSeq}`,
    },
  );

  // 1. JSAPI prepay
  const prepay = await port.createJsapiPrepay({
    mchId: "MCH_DEFAULT",
    outTradeNo: "WXTZ_ord_1001",
    buyerOpenid: "oid_buyer_1001",
    amountFen: asFen(5800),
    description: "无限天真手作·小萨萨",
  });
  assert.equal(prepay.prepayId, "wx20261130_prepay_001");
  assert.equal(prepay.payParams.package, "prepay_id=wx20261130_prepay_001");
  assert.equal(prepay.payParams.signType, "RSA");

  // Verify outbound Authorization header signature against public key
  assert.equal(calls.length, 1);
  const authHeader = calls[0]!.headers.authorization!;
  const sigMatch = /signature="([^"]+)"/.exec(authHeader);
  assert.ok(sigMatch, "Authorization header must contain RSA signature");
  const expectedAuthMsg = `POST\n/v3/pay/transactions/jsapi\n1796025600\nnonce_fixed_1\n${calls[0]!.body}\n`;
  const authVerifier = crypto.createVerify("RSA-SHA256");
  authVerifier.update(expectedAuthMsg, "utf8");
  assert.equal(authVerifier.verify(kp.publicKey, Buffer.from(sigMatch[1]!, "base64")), true);

  // Verify wx.requestPayment paySign against public key
  const paySignMsg = `wxbuyer0001\n${prepay.payParams.timeStamp}\n${prepay.payParams.nonceStr}\n${prepay.payParams.package}\n`;
  const payVerifier = crypto.createVerify("RSA-SHA256");
  payVerifier.update(paySignMsg, "utf8");
  assert.equal(payVerifier.verify(kp.publicKey, Buffer.from(prepay.payParams.paySign!, "base64")), true);

  // Also check exported pure helpers produce identical deterministic values
  assert.equal(
    computeWxPayV3AuthHeader({
      method: "POST",
      canonicalPath: "/v3/pay/transactions/jsapi",
      timestampSec: "1796025600",
      nonceStr: "nonce_fixed_1",
      bodyText: calls[0]!.body,
      mchId: "1600000001",
      serialNo: "CERT_SERIAL_99",
      privateKeyPem: kp.privateKey,
    }),
    authHeader,
  );
  assert.deepEqual(
    buildWxPayMiniProgramPayParams({
      appId: "wxbuyer0001",
      prepayId: "wx20261130_prepay_001",
      timestampSec: "1796025600",
      nonceStr: "nonce_fixed_2",
      privateKeyPem: kp.privateKey,
    }),
    prepay.payParams,
  );

  // 2. Domestic refund
  const ref = await port.initiateRefund({
    mchId: "1600000001",
    outTradeNo: "WXTZ_ord_1001",
    outRefundNo: "REF_ord_1001",
    refundFen: asFen(5800),
    totalFen: asFen(5800),
    reason: "未制作取消订单",
  });
  assert.equal(ref.wxRefundId, "503011223344");
  const refBody = JSON.parse(calls[1]!.body);
  assert.equal(refBody.amount.refund, 5800);
  assert.equal(refBody.amount.total, 5800);

  // 3. Rejects mismatched mchId & over-refund
  await assert.rejects(
    () =>
      port.initiateRefund({
        mchId: "1699999999",
        outTradeNo: "WXTZ_ord_1001",
        outRefundNo: "REF_bad_mch",
        refundFen: asFen(100),
        totalFen: asFen(5800),
        reason: "bad mch",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  await assert.rejects(
    () =>
      port.initiateRefund({
        mchId: "1600000001",
        outTradeNo: "WXTZ_ord_1001",
        outRefundNo: "REF_over",
        refundFen: asFen(6000),
        totalFen: asFen(5800),
        reason: "over refund",
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );
});

test("loadWeChatMiniAppConfigFromEnv & createWeChatOpenApiPorts cover stable_token caching, 40001 retry, phone, mediaCheck, msgSecCheck, and subscribeMessage", async () => {
  assert.equal(loadWeChatMiniAppConfigFromEnv({}), null);
  assert.throws(
    () => loadWeChatMiniAppConfigFromEnv({ WXTZ_WX_BUYER_APP_ID: "wxbuyer_only" }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const env = {
    WXTZ_WX_BUYER_APP_ID: "wxbuyer0001",
    WXTZ_WX_BUYER_APP_SECRET: "sec_buyer",
    WXTZ_WX_WEAVER_APP_ID: "wxweaver0002",
    WXTZ_WX_WEAVER_APP_SECRET: "sec_weaver",
    WXTZ_WX_MINIPROGRAM_STATE: "trial",
  };
  const cfg = loadWeChatMiniAppConfigFromEnv(env)!;
  assert.deepEqual(buildAppByAppIdFromEnv(env), {
    wxbuyer0001: "mp-buyer",
    wxweaver0002: "mp-weaver",
  });

  let tokenFetchCount = 0;
  let phoneAttempts = 0;
  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const body = JSON.parse(String(init?.body ?? "{}"));

    if (url.endsWith("/cgi-bin/stable_token")) {
      tokenFetchCount++;
      const tag = body.appid === "wxbuyer0001" ? "buyer" : "weaver";
      const suffix = body.force_refresh ? "refreshed" : "v1";
      return makeJsonResponse({ access_token: `tok_${tag}_${suffix}`, expires_in: 7200 });
    }
    if (url.includes("/wxa/business/getuserphonenumber")) {
      phoneAttempts++;
      // Simulate expired token on first buyer call -> forces 1x auto-refresh retry
      if (phoneAttempts === 1) {
        return makeJsonResponse({ errcode: 40001, errmsg: "invalid credential" });
      }
      assert.ok(url.includes("access_token=tok_buyer_refreshed") || url.includes("access_token=tok_weaver_v1"));
      return makeJsonResponse({
        errcode: 0,
        errmsg: "ok",
        phone_info: { phoneNumber: "+8613800138000", purePhoneNumber: "13800138000", countryCode: "86" },
      });
    }
    if (url.includes("/wxa/media_check_async")) {
      assert.ok(url.includes("access_token=tok_weaver_v1"));
      assert.equal(body.media_type, 2);
      assert.equal(body.version, 2);
      return makeJsonResponse({ errcode: 0, errmsg: "ok", trace_id: "trace_img_77" });
    }
    if (url.includes("/wxa/msg_sec_check")) {
      if (body.content.includes("违规词")) {
        return makeJsonResponse({ errcode: 0, errmsg: "ok", result: { suggest: "risky", label: 20001 } });
      }
      if (body.content.includes("敏感87014")) {
        return makeJsonResponse({ errcode: 87014, errmsg: "risky content" });
      }
      return makeJsonResponse({ errcode: 0, errmsg: "ok", result: { suggest: "pass", label: 100 } });
    }
    if (url.includes("/cgi-bin/message/subscribe/send")) {
      assert.equal(body.miniprogram_state, "trial");
      if (body.touser === "oid_refused") {
        return makeJsonResponse({ errcode: 43101, errmsg: "user refuse to accept the msg" });
      }
      return makeJsonResponse({ errcode: 0, errmsg: "ok" });
    }
    return makeJsonResponse({ errcode: 404, errmsg: "unknown" }, 404);
  }) as typeof fetch;

  const ports = createWeChatOpenApiPorts(cfg, { fetchImpl: mockFetch });

  // Phone resolve with 40001 auto-refresh retry (2 token fetches for buyer: v1 + force_refresh)
  const buyerPhone = await ports.identity.resolvePhoneByCode({ app: "mp-buyer", code: "code_b1" });
  assert.equal(buyerPhone.phone, "13800138000");
  assert.equal(phoneAttempts, 2);
  assert.equal(tokenFetchCount, 2);

  // Weaver calls reuse cached weaver token across media_check, msg_sec_check, and subscribe
  const img = await ports.contentSec.submitImageCheckAsync({
    app: "mp-weaver",
    openid: "oid_w1",
    mediaUrl: "https://cdn.example/p1.jpg",
    scene: 2,
  });
  assert.equal(img.traceId, "trace_img_77");
  assert.equal(tokenFetchCount, 3);

  assert.deepEqual(
    await ports.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_w1", content: "毛线颜色很漂亮" }),
    { pass: true },
  );
  assert.deepEqual(
    await ports.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_w1", content: "含违规词内容" }),
    { pass: false },
  );
  assert.deepEqual(
    await ports.contentSec.checkTextSafe({ app: "mp-weaver", openid: "oid_w1", content: "含敏感87014内容" }),
    { pass: false },
  );

  // Subscribe message: ok -> delivered: true; 43101 -> delivered: false (no throw)
  assert.deepEqual(
    await ports.notify.sendMiniProgramSubscribe({
      app: "mp-weaver",
      openid: "oid_w1",
      templateId: "tpl_001",
      page: "pages/index/index",
      data: { thing1: { value: "有新订单待接单" } },
    }),
    { delivered: true },
  );
  assert.deepEqual(
    await ports.notify.sendMiniProgramSubscribe({
      app: "mp-weaver",
      openid: "oid_refused",
      templateId: "tpl_001",
      page: "pages/index/index",
      data: { thing1: { value: "有新订单待接单" } },
    }),
    { delivered: false },
  );
  // Weaver token was fetched only ONCE for all 6 weaver calls
  assert.equal(tokenFetchCount, 3);
});

test("createCloudMainHandler auto-wires WeChat env ports, derives appByAppId, and handles HTTP POST /webhook/wxpay", async () => {
  const platformKp = generateRsaKeyPair();
  const merchantKp = generateRsaKeyPair();
  const apiV3Key = "0123456789abcdef0123456789abcdef"; // 32 bytes
  const db = new InMemoryDb();
  const now = Date.now();

  const order: OrderDoc = {
    _id: "ord_http_wxpay_1",
    channel: "mp_wechat",
    buyerUserId: "usr_b_http",
    receiverAddrId: "addr_b_http",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    buyerShipFeeFen: asFen(0),
    status: "unpaid",
    createdAt: now - 60_000,
    updatedAt: now - 60_000,
  };
  const payment: PaymentDoc = {
    _id: "pay_ord_http_wxpay_1",
    orderId: order._id,
    buyerUserId: "usr_b_http",
    mchId: "1600000001",
    outTradeNo: `WXTZ_${order._id}`,
    amountFen: asFen(5800),
    status: "init",
  };
  const buyerUser: UserDoc = {
    _id: "usr_b_http",
    roles: ["buyer"],
    buyerOpenid: "oid_b_http",
    phone: "13900008888",
    regionCode: "jzh",
    pool: "mp",
    funnelStage: "apply_entry",
    verifyLevel: "none",
    tags: [],
    acceptingOrders: false,
    acceptsTrial: false,
    restDays: [],
    dailyCapacityMin: 0,
    speedFactor: 1,
    creditScore: 0,
    stockQuota: {},
    consecutiveTimeouts: 0,
    shippingMode: "auto_pickup",
    createdAt: now,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.USERS, buyerUser);
  await db.put(COLLECTIONS.ADDRESSES, {
    _id: "addr_b_http",
    ownerUserId: "usr_b_http",
    type: "buyer_recv",
    contactName: "林买家",
    contactPhone: "13900008888",
    province: "浙江省",
    city: "杭州市",
    district: "西湖区",
    detail: "文三路 1 号",
    isDefault: true,
    createdAt: now,
    updatedAt: now,
  });
  const styleDoc: StyleDoc = {
    _id: "TZ-SASA-01",
    name: "小萨萨",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_sasa_01",
    yarnBom: [],
    wasteRateBp: 1000,
    extraAccessoryCostFen: ZERO_FEN,
    materialCostFen: asFen(500),
    yarnPoolAccrualFen: asFen(550),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: ZERO_FEN,
    ownerType: "platform",
    qcOwner: "volunteer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  };
  await db.put(COLLECTIONS.STYLES, styleDoc);
  await db.put(COLLECTIONS.ORDERS, order);
  await db.put(COLLECTIONS.PAYMENTS, payment);

  const handler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, {}),
    env: {
      WXTZ_ADMIN_JWT_SECRET: "wxtz-test-admin-jwt-secret-min32chars",
      WXTZ_WX_BUYER_APP_ID: "wxbuyer0001",
      WXTZ_WX_BUYER_APP_SECRET: "sec_buyer",
      WXTZ_WXPAY_MCH_ID: "1600000001",
      WXTZ_WXPAY_CERT_SERIAL_NO: "SERIAL_01",
      WXTZ_WXPAY_PRIVATE_KEY_PEM: merchantKp.privateKey.replace(/\n/g, "\\n"),
      WXTZ_WXPAY_NOTIFY_URL: "https://api.wxtz.example/webhook/wxpay",
      WXTZ_WXPAY_PLATFORM_PUB_PEM: platformKp.publicKey.replace(/\n/g, "\\n"),
      WXTZ_WXPAY_API_V3_KEY: apiV3Key,
    },
  });

  // Build real AEAD_AES_256_GCM encrypted & RSA-SHA256 signed WeChat Pay v3 webhook
  const plaintext = JSON.stringify({
    out_trade_no: `WXTZ_${order._id}`,
    transaction_id: "420000999888777",
    trade_state: "SUCCESS",
    mchid: "1600000001",
    amount: { total: 5800, payer_total: 5800, currency: "CNY" },
  });
  const nonce = "1234567890ab";
  const aad = "transaction";
  const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(apiV3Key, "utf8"), Buffer.from(nonce, "utf8"));
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
  const rawBody = JSON.stringify({
    id: "EV-20261130-01",
    event_type: "TRANSACTION.SUCCESS",
    resource: { algorithm: "AEAD_AES_256_GCM", ciphertext, nonce, associated_data: aad },
  });
  const ts = String(Math.floor(Date.now() / 1000));
  const hdrNonce = "hdr_nonce_12345";
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(`${ts}\n${hdrNonce}\n${rawBody}\n`, "utf8");
  const signature = signer.sign(platformKp.privateKey, "base64");

  const httpRes = await handler({
    httpMethod: "POST",
    path: "/webhook/wxpay",
    headers: {
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": hdrNonce,
      "Wechatpay-Signature": signature,
    },
    body: rawBody,
  });

  assert.equal(httpRes.statusCode, 200);
  assert.deepEqual(JSON.parse(httpRes.body), { code: "SUCCESS", message: "成功" });
  const updatedOrder = await db.get<OrderDoc>(COLLECTIONS.ORDERS, order._id);
  assert.equal(updatedOrder?.status, "paid");

  // Bad signature must return 403 + FAIL ack
  const badRes = await handler({
    httpMethod: "POST",
    path: "/webhook/wxpay",
    headers: {
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": hdrNonce,
      "Wechatpay-Signature": "invalid-base64-sig",
    },
    body: rawBody,
  });
  assert.equal(badRes.statusCode, 403);
  assert.equal(JSON.parse(badRes.body).code, "FAIL");

  // Server-verified wxCtx.APPID resolves to mp-buyer automatically from WXTZ_WX_BUYER_APP_ID even if client lies
  const mpHandler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, { OPENID: "oid_b_http", APPID: "wxbuyer0001" }),
    env: {
      WXTZ_ADMIN_JWT_SECRET: "wxtz-test-admin-jwt-secret-min32chars",
      WXTZ_WX_BUYER_APP_ID: "wxbuyer0001",
      WXTZ_WX_BUYER_APP_SECRET: "sec_buyer",
    },
  });
  const blockedRes = await mpHandler({
    action: "weaver.dashboard",
    app: "mp-weaver",
    payload: {},
  });
  assert.equal(blockedRes.ok, false);
  if (!blockedRes.ok) {
    assert.equal(blockedRes.code, ERROR_CODES.FORBIDDEN);
  }
});

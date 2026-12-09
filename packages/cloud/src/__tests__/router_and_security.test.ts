import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  asFen,
  type OrderDoc,
  type OrderPackageDoc,
  type ShipmentDoc,
  type SystemConfigDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  REGISTERED_CLOUD_ACTIONS,
  WxCloudDbAdapter,
  computeKuaidi100Signature,
  createCloudEntryMain,
  createCloudMainHandler,
  createMockExternalPorts,
  createTcbCloudAdapter,
  dispatchCloudAction,
  encryptBankCard,
  loginOrMergeUser,
  requestContextStorage,
  shipmentId,
  signAdminJwt,
  signReviewerJwt,
  upsertReviewerAccount,
  verifyAdminJwt,
  verifyReviewerJwt,
  type AuditLogDoc,
  type CloudBaseSdkLike,
  type DbAdapter,
  type TcbSdkLike,
} from "../index.ts";
import {
  T0,
  TEST_BANK_KEY,
  TEST_SECRET,
  createHarness,
  createWxPayTestCrypto,
  makeMockWxCloud,
  makeMockWxDb,
  makeSignedWxPayEvent,
  makeTcbDatabaseFromMemory,
  mkAddr,
  mkFunnel,
  mkOrder,
  mkPattern,
  mkPayment,
  mkPkg,
  mkReview,
  mkShipment,
  mkWeaver,
  seedCatalog,
} from "./_helpers.ts";

test("JWT verification enforces expiry, tampering, missing token, and HMAC check before malformed header JSON parse", () => {
  const now = 1_760_000_000_000;
  const token = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 3600_000 }, TEST_SECRET);
  const verified = verifyAdminJwt(token, TEST_SECRET, now + 10_000);
  assert.equal(verified.sub, "usr_admin_01");
  assert.equal(verified.role, "admin");

  assert.throws(() => verifyAdminJwt(token, TEST_SECRET, now + 3600_001), /过期/);
  assert.throws(() => verifyAdminJwt(`${token.slice(0, -2)}xx`, TEST_SECRET, now), /签名无效/);
  assert.throws(() => verifyAdminJwt(undefined, TEST_SECRET, now), /缺少运营后台登录凭证/);

  // Tampered signature over malformed non-JSON header fails HMAC before JSON.parse
  const badHeader = Buffer.from("<<<NOT_VALID_JSON>>>", "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub: "usr_admin", role: "admin", exp: now + HOUR_MS }), "utf8").toString("base64url");
  assert.throws(() => verifyAdminJwt(`${badHeader}.${body}.tampered_sig`, TEST_SECRET, now), (e: any) => e?.code === ERROR_CODES.FORBIDDEN && /签名无效/.test(e.message));
  assert.throws(() => verifyReviewerJwt(`${badHeader}.${body}.tampered_sig`, TEST_SECRET, now), (e: any) => e?.code === ERROR_CODES.FORBIDDEN && /签名无效/.test(e.message));

  // Paired control: valid HMAC over malformed header DOES reach header parse error
  const validSig = crypto.createHmac("sha256", TEST_SECRET).update(`${badHeader}.${body}`).digest("base64url");
  assert.throws(() => verifyAdminJwt(`${badHeader}.${body}.${validSig}`, TEST_SECRET, now), (e: any) => e?.code === ERROR_CODES.FORBIDDEN && /头部非法/.test(e.message));
});

test("WxCloudDbAdapter + createCloudMainHandler RPC integration and reviewerToken forwarding", async () => {
  const db = new InMemoryDb();
  const wxDb = makeMockWxDb(db);
  const adapter = new WxCloudDbAdapter(wxDb);
  assert.equal((await adapter.insert(COLLECTIONS.SYSTEM_CONFIG, { _id: "cfg_1", val: 1 })).inserted, true);
  assert.equal((await adapter.insert(COLLECTIONS.SYSTEM_CONFIG, { _id: "cfg_1", val: 2 })).inserted, false);
  const cas = await adapter.atomicUpdate<{ _id: string; val: number }>(COLLECTIONS.SYSTEM_CONFIG, "cfg_1", (c) => c.val === 1, (c) => ({ ...c, val: 42 }));
  assert.equal(cas.updated, true);
  assert.equal(cas.doc?.val, 42);

  let wxCtx: { OPENID?: string; APPID?: string } = { OPENID: "oid_mp_buyer_1", APPID: "wxtz-mp-buyer-placeholder" };
  const main = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, () => wxCtx),
    adminJwtSecret: TEST_SECRET,
    appByAppId: { "wxtz-mp-buyer-placeholder": "mp-buyer", "wxtz-mp-weaver-placeholder": "mp-weaver" },
  });

  const loginRes = await main({ action: "auth.login", payload: { phoneCode: "wx_phone_13900008888", nickname: "测试买家" } });
  assert.equal(loginRes.ok, true);

  const adminToken = signAdminJwt({ sub: "usr_admin_rpc", role: "admin", exp: Date.now() + HOUR_MS }, TEST_SECRET);
  wxCtx = {};
  assert.equal((await main({ action: "admin.upsertReviewer", adminToken, payload: { username: "rev_rpc_01", displayName: "RPC审照员", password: "password123" } })).ok, true);

  wxCtx = { OPENID: "oid_rpc_staff", APPID: "wxtz-mp-weaver-placeholder" };
  const revLogin = await main({ action: "reviewer.login", payload: { username: "rev_rpc_01", password: "password123" } });
  assert.equal(revLogin.ok, true);
  const reviewerToken = (revLogin as any).data.token as string;
  assert.equal(typeof signReviewerJwt({ sub: "revacc_rev_rpc_01", username: "rev_rpc_01", displayName: "RPC审照员", role: "reviewer", exp: Date.now() + HOUR_MS }, TEST_SECRET), "string");

  const pending = await main({ action: "reviewer.listPending", reviewerToken, payload: {} });
  assert.equal(pending.ok, true);
  assert.equal((pending as any).data.stats.pendingCount, 0);
});

test("Unified router: cross-app merge, zero-deposit funnel + audits, UGC imageChecks, SLA escalation, and arbitration", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 24, 1, 0, 0) });
  await seedCatalog(h.db, { now: h.now, styleOverrides: { yarnPoolAccrualFen: asFen(300) } });

  const wLogin = await h.weaver("oid_w_01", "auth.login", { phone: "13812345678", nickname: "苏杭巧手" });
  const weaverId = wLogin.user._id as string;
  const bLogin = await h.buyer("oid_b_01", "auth.login", { phone: "13812345678" }, h.now + 100);
  assert.equal(bLogin.user._id, weaverId);

  const depCashier = await h.buyerErr("oid_b_01", "buyer.payWeaverDeposit", {}, h.now + 200);
  assert.equal(depCashier.code, ERROR_CODES.NOT_FOUND);
  assert.equal(h.ports.logs.prepays.length, 0);

  assert.equal((await h.callErr("admin.liveSafeStockPlan")).code, ERROR_CODES.FORBIDDEN);

  await h.weaver("oid_w_01", "weaver.funnelStep1", { province: "浙江省", city: "嘉兴市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["f1", "f2", "f3"] });
  await h.admin("admin.funnelPassPortfolio", { userId: weaverId }, h.now + 500);
  await h.weaver("oid_w_01", "weaver.unlockExamSample", {}, h.now + 1000);
  await h.admin("admin.funnelPassTrialPhotos", { userId: weaverId }, h.now + 2000);
  await h.admin("admin.funnelSampleInspect", { userId: weaverId, trackingNo: "SF1001", passed: true, shippingModeConfirmed: "auto_pickup" }, h.now + 3000);
  const approved = await h.admin("admin.funnelApproveContract", { userId: weaverId, weaverNo: "ZJ26101", contractVersion: "v2026.11" }, h.now + 4000);
  assert.equal(approved.contractVersion, "v2026.11");

  await h.weaver("oid_w_01", "weaver.saveAddress", {
    contactName: "林织女", contactPhone: "13600001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文一西路 88 号", isDefault: true,
  }, h.now + 4200);
  await h.admin("admin.promoteWeaverPool", { userId: weaverId, pool: "live", markSynced: true }, h.now + 4500);

  const plan = await h.admin("admin.liveSafeStockPlan", { horizonDays: 5 }, h.now + 5000);
  assert.ok(plan["TZ-SASA-01"].totalSafeQty > 0);
  const csv = await h.admin("admin.commitDouyinCsv", {
    confirmZeroRefundsToday: true,
    dispatchableAtMs: h.now + 6000,
    orderRows: [{ externalOrderId: "DY99001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "137****9999" }],
  }, h.now + 6000);
  assert.equal(csv.createdPackages, 1);
  assert.equal((await h.db.find<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, () => true)).length, 6);

  await h.cron("cron.dispatchTick", {}, h.now + 7000);
  const dash = await h.weaver("oid_w_01", "weaver.dashboard", {}, h.now + 7500);
  assert.equal("yarnPoolBalanceFen" in dash.account, false);
  const pkgId = dash.packages[0]._id as string;

  await h.weaver("oid_w_01", "weaver.respondOffer", { packageId: pkgId, decision: "accept" }, h.now + 8000);
  const sub = await h.weaver("oid_w_01", "weaver.submitFinishedWork", {
    packageId: pkgId,
    photoSlots: { frontOnScaleCard: "cloud://front.jpg", sidePlumpness: "cloud://side.jpg" },
    imageHashes: ["h1", "h2", "h3"],
  }, h.now + 9000);
  assert.equal(h.ports.logs.imageChecks.length, 5); // 3 portfolio + 2 finished-work photos

  const wd = await h.cron("cron.fiveMinuteWatchdog", {}, h.now + 9000 + 2 * HOUR_MS + 1000);
  assert.equal(wd.sla.escalatedToAdmin, 1);
  const arb = await h.admin("admin.arbitratePhotoReview", { reviewId: sub.reviewId, approve: true }, h.now + 9000 + 2 * HOUR_MS + 5000);
  assert.equal(arb.reviewStatus, "approved");
});

test("Reviewer router contract: CRUD, cross-role JWT isolation, password-rotation tv revocation, disable, and legacy volunteer.* removal", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 28, 2, 0, 0) });

  const created = await h.admin("admin.upsertReviewer", { username: "Rev_Staff_01", displayName: "审照员A", password: "secret_01" });
  assert.equal(created._id, "revacc_rev_staff_01");
  assert.equal(created.username, "rev_staff_01");
  assert.equal("passwordHash" in created, false);

  const list = await h.admin("admin.listReviewers", {}, h.now + 10);
  assert.equal(list.length, 1);
  assert.equal("passwordHash" in list[0], false);

  // Login works on mp-weaver even for unregistered openid; blocked on mp-buyer or wrong password
  const login = await h.weaver("oid_unregistered_staff", "reviewer.login", { username: "REV_STAFF_01", password: "secret_01" }, h.now + 100);
  const token1 = login.token as string;
  const claims = verifyReviewerJwt(token1, h.secret, h.now + 200);
  assert.equal(claims.sub, "revacc_rev_staff_01");
  assert.equal(claims.role, "reviewer");

  assert.equal((await h.buyerErr("oid_buyer_try", "reviewer.login", { username: "rev_staff_01", password: "secret_01" }, h.now + 100)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "wrong_pwd" }, h.now + 100)).code, ERROR_CODES.FORBIDDEN);

  // Cross-role JWT isolation
  assert.equal((await h.reviewerErr("oid_unregistered_staff", h.adminToken, "reviewer.listPending", {}, h.now + 200)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.listReviewers", {}, { adminToken: token1, nowUtcMs: h.now + 200 })).code, ERROR_CODES.FORBIDDEN);

  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_rt_01", { scene: "funnel_portfolio", targetId: "funnel_usr_x", weaverId: "usr_x", skuCode: "TZ-SASA-01", createdAt: h.now, slaDeadlineAt: h.now + 2 * HOUR_MS }));
  await h.reviewer("oid_unregistered_staff", token1, "reviewer.decide", { reviewId: "rev_rt_01", verdict: "pass", dwellMs: 2100 }, h.now + 500);

  // Updating displayName without password preserves counters & existing password
  const updated = await h.admin("admin.upsertReviewer", { username: "rev_staff_01", displayName: "审照员A-改名" }, h.now + 600);
  assert.equal(updated.totalCount, 1);
  assert.equal(updated.passCount, 1);
  await h.weaver("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "secret_01" }, h.now + 700);

  // Password rotation bumps tokenVersion -> immediately revokes old JWT on listPending & decide
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_rt_02", { targetId: "pkg_rt_02", weaverId: "usr_w_other", createdAt: h.now, slaDeadlineAt: h.now + 2 * HOUR_MS }));
  await h.admin("admin.upsertReviewer", { username: "rev_staff_01", displayName: "审照员A-改名", password: "newPassword456" }, h.now + 750);
  assert.equal((await h.reviewerErr("oid_unregistered_staff", token1, "reviewer.listPending", {}, { invocationSource: "mp_client", nowUtcMs: h.now + 800 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_unregistered_staff", token1, "reviewer.decide", { reviewId: "rev_rt_02", verdict: "pass", dwellMs: 3000 }, { invocationSource: "mp_client", nowUtcMs: h.now + 800 })).code, ERROR_CODES.FORBIDDEN);

  const login2 = await h.weaver("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "newPassword456" }, { invocationSource: "mp_client", nowUtcMs: h.now + 850 });
  const token2 = login2.token as string;
  await h.reviewer("oid_unregistered_staff", token2, "reviewer.listPending", {}, { invocationSource: "mp_client", nowUtcMs: h.now + 900 });

  // Disabling reviewer immediately blocks both login and existing JWT
  await h.admin("admin.upsertReviewer", { username: "rev_staff_01", displayName: "审照员A-改名", status: "disabled" }, h.now + 950);
  assert.equal((await h.weaverErr("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "newPassword456" }, h.now + 1000)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_unregistered_staff", token2, "reviewer.listPending", {}, h.now + 1000)).code, ERROR_CODES.FORBIDDEN);

  for (const legacy of ["volunteer.getExam", "volunteer.passExam", "volunteer.listPending", "volunteer.getCard", "volunteer.vote"]) {
    assert.equal((await h.buyerErr("oid_buyer_try", legacy, {}, h.now + 1000)).code, ERROR_CODES.NOT_FOUND);
  }
});

test("Webhook security: fail-closed missing secrets, no unsigned field bleed, RSA+GCM/MD5 verifiers, REFUND.SUCCESS ack, amount/mchid guards", async () => {
  const h = createHarness({ now: Date.now() });
  await seedCatalog(h.db, { now: h.now });

  // Missing secrets fail closed (both http_gateway and omitted invocationSource)
  assert.equal((await h.callErr("webhook.wxpay", { orderId: "ord_forged", wxTransactionId: "TX" }, { invocationSource: "http_gateway" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("webhook.wxpay", { orderId: "ord_forged", wxTransactionId: "TX" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("webhook.kuaidi100", { packageId: "pkg_forged", state: "signed" }, { invocationSource: "http_gateway" })).code, ERROR_CODES.FORBIDDEN);

  // Signed Kuaidi100 never inherits unsigned top-level state / shippingCostFen / trackingNo
  await h.db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_kd_bleed", { status: "ready_to_ship", assignedWeaverId: "usr_w_kd", reviewMode: "skip" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_kd_bleed", { status: "pickup_scheduled" }));
  const salt = "kd100_test_salt_2026";
  const paramRaw = JSON.stringify({ packageId: "pkg_kd_bleed", state: "in_transit", trackingNo: "ZT_REAL_01" });
  await h.callOk("webhook.kuaidi100", { paramRaw, sign: computeKuaidi100Signature(paramRaw, salt), state: "signed", shippingCostFen: 999999, trackingNo: "ZT_SPOOFED" }, {
    invocationSource: "http_gateway",
    webhookSecrets: { kuaidi100Salt: salt },
  });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_kd_bleed"))?.status, "ready_to_ship");
  const shipAfter = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_kd_bleed"));
  assert.equal(shipAfter?.trackingNo, "ZT_REAL_01");
  assert.equal(shipAfter?.shippingCostFen, undefined);

  // WeChat Pay v3 RSA-SHA256 + AES-256-GCM verifier + REFUND.SUCCESS + amount/mchid/missing amount.total checks
  const wxCrypto = createWxPayTestCrypto();
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_wxv3_1", { status: "unpaid", paymentId: "pay_ord_wxv3_1" }));
  await h.db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_wxv3_1", { mchId: "1600000001" }));
  const webhookSecrets = { wxpayPlatformPublicKeyPem: wxCrypto.publicKey, wxpayApiV3Key: wxCrypto.apiV3Key, kuaidi100Salt: salt };
  const gwCtx = { invocationSource: "http_gateway" as const, wxpayMchId: "1600000001", webhookSecrets };

  const okEvt = makeSignedWxPayEvent({
    platformPrivateKeyPem: wxCrypto.privateKey,
    apiV3Key: wxCrypto.apiV3Key,
    payload: { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000202611280001", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } },
    nowUtcMs: h.now,
  });

  // 1) Forged signature rejected
  assert.equal((await h.callErr("webhook.wxpay", {
    headers: { ...okEvt.headers, "Wechatpay-Signature": Buffer.from("forged-signature").toString("base64") },
    rawBody: okEvt.rawBody,
  }, gwCtx)).code, ERROR_CODES.FORBIDDEN);

  // 2) Signed REFUND.SUCCESS acks cleanly (RPC ok:true + HTTP 200 SUCCESS) without marking order paid
  const refundEvt = makeSignedWxPayEvent({
    eventType: "REFUND.SUCCESS",
    platformPrivateKeyPem: wxCrypto.privateKey,
    apiV3Key: wxCrypto.apiV3Key,
    payload: { mchid: "1600000001", out_trade_no: "WXTZ_ord_wxv3_1", out_refund_no: "ref_done", refund_id: "5030998877", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } },
    nowUtcMs: h.now,
  });
  const refRpc = await h.callOk("webhook.wxpay", refundEvt, gwCtx);
  assert.equal(refRpc.ignoredEventType, "REFUND.SUCCESS");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_wxv3_1"))?.status, "unpaid");

  const httpHandler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(h.db),
    ports: h.ports,
    adminJwtSecret: h.secret,
    wxpayMchId: "1600000001",
    webhookSecrets,
  });
  const httpRefund = await httpHandler({ httpMethod: "POST", path: "/webhook/wxpay", headers: refundEvt.headers, body: refundEvt.rawBody });
  assert.equal(httpRefund.statusCode, 200);
  assert.equal(JSON.parse(httpRefund.body).code, "SUCCESS");

  // 3) Amount mismatch, missing amount.total (RPC FORBIDDEN + HTTP 403), and mchid mismatch rejected
  for (const badPayload of [
    { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000222", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 1 } },
    { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000223", trade_state: "SUCCESS", mchid: "1600000001" },
    { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000333", trade_state: "SUCCESS", mchid: "1900000999", amount: { total: 5800 } },
  ]) {
    const evt = makeSignedWxPayEvent({ platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, payload: badPayload, nowUtcMs: h.now });
    assert.equal((await h.callErr("webhook.wxpay", evt, gwCtx)).code, ERROR_CODES.FORBIDDEN);
    const httpBad = await httpHandler({ httpMethod: "POST", path: "/webhook/wxpay", headers: evt.headers, body: evt.rawBody });
    assert.equal(httpBad.statusCode, 403);
  }
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, "ord_wxv3_1"))?.status, "unpaid");

  // 4) Valid lowercase headers succeed and create package -> Kuaidi100 forged rejected, valid ships
  const okWx = await h.callOk("webhook.wxpay", {
    headers: {
      "wechatpay-timestamp": okEvt.headers["Wechatpay-Timestamp"]!,
      "wechatpay-nonce": okEvt.headers["Wechatpay-Nonce"]!,
      "wechatpay-signature": okEvt.headers["Wechatpay-Signature"]!,
    },
    rawBody: okEvt.rawBody,
  }, gwCtx);
  const pkgId = okWx.packageId as string;
  assert.ok(pkgId.startsWith("pkg_"));

  await h.db.atomicUpdate<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId, () => true, (p) => ({ ...p, status: "ready_to_ship" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { kuaidi100TaskId: "kd_task_pr4", status: "pickup_scheduled" }));
  const kdRaw = JSON.stringify({ taskId: "kd_task_pr4", state: "picked_up", trackingNo: "ZT_PR4_888", shippingCostFen: 550 });
  assert.equal((await h.callErr("webhook.kuaidi100", { paramRaw: kdRaw, sign: "00000000000000000000000000000000" }, gwCtx)).code, ERROR_CODES.FORBIDDEN);
  const okKd = await h.callOk("webhook.kuaidi100", { paramRaw: kdRaw, sign: computeKuaidi100Signature(kdRaw, salt) }, gwCtx);
  assert.equal(okKd.packageStatus, "shipped");
});

test("Router boundary parsers, server-derived mchId, credential sanitization, dashboard pendingConfirmFen, and signed pattern URLs", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, { _id: "payment", mchId: "MCH_SERVER_PROD_888", value: { mchId: "MCH_SERVER_PROD_888" }, updatedBy: "usr_admin", updatedAt: h.now });

  // Boundary parser rejections
  const w1 = (await loginOrMergeUser(h.db, { app: "mp-weaver", openid: "oid_w_parse", phone: "13911110001", nowUtcMs: h.now })).user;
  await loginOrMergeUser(h.db, { app: "mp-buyer", openid: "oid_b_parse", phone: "13911110002", nowUtcMs: h.now });

  assert.equal((await h.weaverErr("oid_w_parse", "weaver.sealAndSubmit", { packageId: "pkg_1", bagStickerCode: "BAG_1" })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal(h.ports.logs.imageChecks.length, 0);
  const revAcc = await upsertReviewerAccount(h.db, { username: "rev_parse_01", displayName: "解析审照员", password: "password123", nowUtcMs: h.now });
  const revTok = signReviewerJwt({ sub: revAcc._id, username: revAcc.username, displayName: revAcc.displayName, role: "reviewer", exp: h.now + DAY_MS }, h.secret);
  assert.equal((await h.reviewerErr("oid_rev_parse", revTok, "reviewer.decide", { reviewId: "rev_1" })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.weaverErr("oid_w_parse", "weaver.respondOffer", { packageId: "pkg_1", decision: "maybe" })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.adminErr("admin.listTickets", { status: { $in: ["open"] } })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.adminErr("admin.importDouyinLogistics", { rows: "not-an-array" })).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.weaverErr("oid_w_parse", "weaver.submitTicket", { content: "反馈", photoFileIds: Array.from({ length: 12 }, (_, i) => `f_${i}`) })).code, ERROR_CODES.VALIDATION_ERROR);

  // Cross-type address overwrite blocked; empty & placeholder addresses rejected; server mchId enforced
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_shared_1", w1._id, "buyer_recv"));
  assert.equal((await h.weaverErr("oid_w_parse", "weaver.saveAddress", {
    addressId: "addr_shared_1", contactName: "改织女", contactPhone: "13911110001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 2 号",
  })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_parse", "buyer.saveAddress", {})).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.buyerErr("oid_b_parse", "buyer.saveAddress", {
    contactName: "默认收件人", contactPhone: "13800000000", province: "浙江省", city: "杭州市", district: "西湖区", detail: "默认详细地址",
  })).code, ERROR_CODES.VALIDATION_ERROR);
  const realAddr = await h.buyer("oid_b_parse", "buyer.saveAddress", {
    contactName: "林真名", contactPhone: "13911110002", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 100 号",
  });

  // Credential sanitization across auth.login, weaver.setAcceptingOrders, admin.promoteWeaverPool
  const enc = encryptBankCard("6222021234567890123", TEST_BANK_KEY);
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1._id, () => true, (u) => ({
    ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300,
    realName: "陈织女", idCardHash: "sha256_secret_idcard", bankCardEncrypted: enc.encrypted, bankCardLast4: enc.last4, weaverNo: "ZJ26101",
  }));

  const ordRes = await h.buyer("oid_b_parse", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: realAddr._id, qty: 1, mchId: "MCH_ATTACKER_SPOOFED" });
  assert.equal(ordRes.payment.mchId, "MCH_SERVER_PROD_888");
  assert.equal(h.ports.logs.prepays[0]?.mchId, "MCH_SERVER_PROD_888");

  const loginSan = await h.weaver("oid_w_parse", "auth.login");
  assert.equal(loginSan.user.bankCardEncrypted, undefined);
  assert.equal(loginSan.user.idCardHash, undefined);
  assert.equal(loginSan.user.hasBankCard, true);
  assert.equal(loginSan.user.bankCardMasked, "**** **** **** 0123");

  const accSan = await h.weaver("oid_w_parse", "weaver.setAcceptingOrders", { acceptingOrders: true });
  assert.equal(accSan.bankCardEncrypted, undefined);
  assert.equal(accSan.idCardHash, undefined);

  await h.weaver("oid_w_parse", "weaver.saveAddress", {
    contactName: "陈织女", contactPhone: "13911110001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 99 号", isDefault: true,
  });
  const promSan = await h.admin("admin.promoteWeaverPool", { userId: w1._id, pool: "live" });
  assert.equal(promSan.bankCardEncrypted, undefined);
  assert.equal(promSan.idCardHash, undefined);
  assert.equal(promSan.pool, "live");

  // weaver.dashboard exact pendingConfirmFen across 15 signed (>12 slice) + trialRejected + signed pattern URLs
  for (let i = 0; i < 15; i++) {
    await h.db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_signed_${i}`, {
      channel: "douyin_online", poolTarget: "live", status: "signed", assignedWeaverId: w1._id, reviewMode: "skip",
      itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(400), craftFeeFen: asFen(1000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), saleType: "made_to_order" }],
      signedAt: h.now - (20 - i) * 1000, updatedAt: h.now - (20 - i) * 1000,
    }));
  }
  for (let i = 0; i < 5; i++) {
    await h.db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_settled_${i}`, {
      channel: "douyin_online", poolTarget: "live", status: "settled", assignedWeaverId: w1._id, reviewMode: "skip", updatedAt: h.now + (i + 1) * 1000,
    }));
  }
  await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(w1._id, { stage: "trial_make", trialAttempts: 1, trialReviewId: "rev_trial_rej_1", sampleAttempts: 0 }));
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_trial_rej_1", {
    scene: "funnel_trial", targetId: `funnel_${w1._id}`, weaverId: w1._id, status: "rejected", verdict: "reject", voteCount: 1, rejectPartTags: ["尺寸超差"], rejectReason: "尺寸超差", version: 2, decidedAt: h.now,
  }));

  const dash = await h.weaver("oid_w_parse", "weaver.dashboard");
  assert.equal(dash.account.pendingConfirmFen, 15000);
  assert.equal(dash.incomeEntries.length, 12);
  assert.equal(dash.funnel.trialReviewStatus, "rejected");
  assert.equal(dash.funnel.trialRejected, true);
  assert.equal(dash.funnel.trialRejectReason, "尺寸超差");

  await h.db.put(COLLECTIONS.PATTERNS, mkPattern("pat_sasa_01", "TZ-SASA-01", { parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1", imageFileId: "cloud://env/pat/r1.png" }] }] }));
  await h.db.insert(COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_making_head", { assignedWeaverId: w1._id, queueSeq: 1, status: "making", reviewMode: "skip" }));
  const patRes = await h.weaver("oid_w_parse", "weaver.getPatternSignedUrl", { packageId: "pkg_making_head" }, {
    resolveMediaUrls: async (ids) => Object.fromEntries(ids.map((id) => [id, `https://cdn.cloudbase.real/${encodeURIComponent(id)}`])),
  });
  assert.match(patRes.signedUrls["cloud://env/pat/r1.png"], /^https:\/\/cdn\.cloudbase\.real\//);
});

test("CloudBase HTTP Gateway (/wxtz-api, admin.login + rate-limit, Bearer auth) and cloud:// media URL exchange", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const fakeTcbDb = makeTcbDatabaseFromMemory(db);
  const fakeWxCloud: CloudBaseSdkLike = {
    DYNAMIC_CURRENT_ENV: "gengduomi-test",
    init() {},
    database: () => fakeTcbDb,
    getWXContext: () => ({}),
    async getTempFileURL({ fileList }) {
      return { fileList: fileList.map((fileID) => ({ fileID, tempFileURL: `https://cdn.example.com/${encodeURIComponent(fileID)}` })) };
    },
  };
  const main = createCloudMainHandler({
    wxCloud: fakeWxCloud,
    sdkFlavor: "tcb",
    ports,
    adminJwtSecret: TEST_SECRET,
    adminPasscode: "WxtzTestPass2026!",
  });

  const opt = await main({ httpMethod: "OPTIONS", path: "/wxtz-api" });
  assert.equal(opt.statusCode, 204);
  assert.equal("Access-Control-Allow-Origin" in opt.headers, false);

  const health = await main({ httpMethod: "GET", path: "/wxtz-api/health" });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, service: "wxtz-api" });

  // Wrong passcode fails closed; 20 consecutive failures trigger rate-limit even for valid passcode
  const badLogin = await main({ httpMethod: "POST", path: "/wxtz-api", body: JSON.stringify({ action: "admin.login", payload: { passcode: "wrong-pass", operatorId: "usr_rl_test" } }) });
  assert.equal(badLogin.statusCode, 200);
  assert.equal(JSON.parse(badLogin.body).code, "FORBIDDEN");
  for (let i = 0; i < 19; i++) {
    await main({ httpMethod: "POST", path: "/wxtz-api", body: JSON.stringify({ action: "admin.login", payload: { passcode: "wrong-pass", operatorId: "usr_rl_test" } }) });
  }
  const rateLimited = await main({ httpMethod: "POST", path: "/wxtz-api", body: JSON.stringify({ action: "admin.login", payload: { passcode: "WxtzTestPass2026!", operatorId: "usr_rl_test" } }) });
  assert.equal(JSON.parse(rateLimited.body).ok, false);
  assert.match(JSON.parse(rateLimited.body).message, /次数过多/);

  // Distinct operator succeeds with valid passcode, receives rolling 30d device refresh token & Bearer JWT
  const okLogin = await main({ httpMethod: "POST", path: "/wxtz-api", body: JSON.stringify({ action: "admin.login", payload: { passcode: "WxtzTestPass2026!", operatorId: "usr_gw_ok" } }) });
  const loginJson = JSON.parse(okLogin.body) as { ok: boolean; data: { token: string; deviceId: string; refreshToken: string; refreshExpiresAt: number } };
  assert.equal(loginJson.ok, true);
  assert.equal(loginJson.data.token.split(".").length, 3);
  assert.ok(loginJson.data.deviceId.startsWith("dev_"));
  assert.ok(loginJson.data.refreshToken.startsWith("wxtzrt_"));

  // Silent rolling refresh rotates token & rejects replay of old refreshToken
  const refreshed = await main({
    httpMethod: "POST", path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: loginJson.data.refreshToken } }),
  });
  const refJson = JSON.parse(refreshed.body) as { ok: boolean; data: { token: string; refreshToken: string } };
  assert.equal(refJson.ok, true);
  assert.notEqual(refJson.data.refreshToken, loginJson.data.refreshToken);
  const replayed = await main({
    httpMethod: "POST", path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: loginJson.data.refreshToken } }),
  });
  assert.equal(JSON.parse(replayed.body).ok, false);

  // Admin can mint a pairing device session & revoke it immediately
  const paired = await main({
    httpMethod: "POST", path: "/wxtz-api", headers: { Authorization: `Bearer ${refJson.data.token}` },
    body: JSON.stringify({ action: "admin.issueDeviceSession", payload: { deviceLabel: "office-chrome" } }),
  });
  const pairJson = JSON.parse(paired.body) as { ok: boolean; data: { deviceId: string; refreshToken: string } };
  assert.equal(pairJson.ok, true);
  const revoked = await main({
    httpMethod: "POST", path: "/wxtz-api", headers: { Authorization: `Bearer ${refJson.data.token}` },
    body: JSON.stringify({ action: "admin.revokeDeviceSession", payload: { deviceId: pairJson.data.deviceId } }),
  });
  assert.equal(JSON.parse(revoked.body).data.revoked, true);
  const afterRevoke = await main({
    httpMethod: "POST", path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.refreshSession", payload: { deviceId: pairJson.data.deviceId, refreshToken: pairJson.data.refreshToken } }),
  });
  assert.equal(JSON.parse(afterRevoke.body).ok, false);

  // Changing admin passcode immediately invalidates existing device refresh sessions
  const rotatedPassMain = createCloudMainHandler({
    wxCloud: fakeWxCloud, sdkFlavor: "tcb", ports, adminJwtSecret: TEST_SECRET, adminPasscode: "NewPasscode2027!",
  });
  const afterPassChange = await rotatedPassMain({
    httpMethod: "POST", path: "/wxtz-api",
    body: JSON.stringify({ action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: refJson.data.refreshToken } }),
  });
  assert.equal(JSON.parse(afterPassChange.body).ok, false);
  assert.match(JSON.parse(afterPassChange.body).message, /口令已变更/);

  const ovRes = await main({ httpMethod: "POST", path: "/wxtz-api", headers: { Authorization: `Bearer ${loginJson.data.token}` }, body: JSON.stringify({ action: "admin.overview", payload: {} }) });
  assert.equal(JSON.parse(ovRes.body).data.readyToShipCount, 0);

  // cloud:// fileID is exchanged to HTTPS tempFileURL before WeChat media_check_async
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_cloud_url", { weaverOpenid: "oid_w_cloud_url", funnelStage: "apply_entry", acceptingOrders: false, dailyCapacityMin: 0 }));
  const mpMain = createCloudMainHandler({ wxCloud: { ...fakeWxCloud, getWXContext: () => ({ OPENID: "oid_w_cloud_url" }) }, sdkFlavor: "tcb", ports, adminJwtSecret: TEST_SECRET });
  const step1 = await mpMain({
    action: "weaver.funnelStep1",
    app: "mp-weaver",
    payload: { province: "浙江省", city: "杭州市", quizCorrectCount: 8, portfolioPhotoFileIds: ["cloud://env/a.jpg", "cloud://env/b.jpg", "cloud://env/c.jpg"] },
  });
  assert.equal(step1.ok, true);
  assert.equal(ports.logs.imageChecks.length, 3);
  assert.ok(ports.logs.imageChecks.every((c) => c.mediaUrl.startsWith("https://cdn.example.com/")));
});

test("Production entry hardening: ALS context isolation, fail-closed ports, TCB timer gate, __doctor block, 101 routes & DB throw sanitization", async () => {
  // 1. AsyncLocalStorage isolation across overlapping invocations
  const db = new InMemoryDb();
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_als_a", { weaverOpenid: "oid_als_a", unionid: "uid_als_a", nickname: "并发织女A" }));
  await db.put(COLLECTIONS.USERS, mkWeaver("usr_als_b", { weaverOpenid: "oid_als_b", unionid: "uid_als_b", nickname: "并发织女B" }));

  let firstGateOpen!: () => void;
  const firstGate = new Promise<void>((r) => { firstGateOpen = r; });
  let notifyEntered!: () => void;
  const waitEntered = new Promise<void>((r) => { notifyEntered = r; });
  const observed: Array<{ openid: string; unionid: string }> = [];

  const mockTcbSdk: TcbSdkLike = {
    SYMBOL_CURRENT_ENV: Symbol("CURRENT_ENV"),
    init: () => ({
      database: () => makeTcbDatabaseFromMemory(db, {
        async onWhereGet(col, query) {
          if (col === COLLECTIONS.USERS && query.weaverOpenid === "oid_als_a") { notifyEntered(); await firstGate; }
          const st = requestContextStorage.getStore();
          if (st) observed.push({ openid: String(st.WX_OPENID ?? ""), unionid: String(st.WX_UNIONID ?? "") });
        },
      }),
    }),
    getCloudbaseContext: (ctx) => (ctx as Record<string, unknown> | undefined) ?? {},
  };

  const tcbAdapter = createTcbCloudAdapter(mockTcbSdk);
  const [ctxA, ctxB] = await Promise.all([
    requestContextStorage.run({ WX_OPENID: "oid_als_a", WX_APPID: "wx_weaver_als", WX_UNIONID: "uid_als_a", TRIGGER_SRC: "wx_client" }, async () => {
      await new Promise((r) => setTimeout(r, 15));
      return tcbAdapter.getWXContext();
    }),
    requestContextStorage.run({ WX_OPENID: "oid_als_b", WX_APPID: "wx_buyer_als", WX_UNIONID: "uid_als_b", TRIGGER_SRC: "timer" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return tcbAdapter.getWXContext();
    }),
  ]);
  assert.deepEqual(ctxA, { OPENID: "oid_als_a", APPID: "wx_weaver_als", UNIONID: "uid_als_a", SOURCE: undefined, TRIGGER_SRC: "wx_client" });
  assert.deepEqual(ctxB, { OPENID: "oid_als_b", APPID: "wx_buyer_als", UNIONID: "uid_als_b", SOURCE: undefined, TRIGGER_SRC: "timer" });

  const entryMain = createCloudEntryMain({
    env: { NODE_ENV: "test", WXTZ_CLOUD_SDK: "tcb", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET, WXTZ_WX_WEAVER_APP_ID: "wx_weaver_als", WXTZ_WX_WEAVER_APP_SECRET: "sec_weaver_als" },
    loadTcbSdk: async () => mockTcbSdk,
  });
  const pA = entryMain({ action: "weaver.dashboard", payload: {} }, { WX_OPENID: "oid_als_a", WX_APPID: "wx_weaver_als", WX_UNIONID: "uid_als_a", TRIGGER_SRC: "wx_client" });
  await waitEntered;
  const resB = await entryMain({ action: "weaver.dashboard", payload: {} }, { WX_OPENID: "oid_als_b", WX_APPID: "wx_weaver_als", WX_UNIONID: "uid_als_b", TRIGGER_SRC: "wx_client" });
  firstGateOpen();
  const resA = await pA;
  assert.equal("ok" in resA && resA.ok && (resA.data as any).user._id, "usr_als_a");
  assert.equal("ok" in resB && resB.ok && (resB.data as any).user._id, "usr_als_b");
  assert.ok(observed.some((x) => x.openid === "oid_als_a" && x.unionid === "uid_als_a"));
  assert.ok(observed.some((x) => x.openid === "oid_als_b" && x.unionid === "uid_als_b"));

  // 2. Production fail-closed ports, TCB timer TRIGGER_SRC gate, prototype TriggerName block, __doctor block, cloudbaserc.prod.json
  const prodDb = new InMemoryDb();
  let wxCtx: { OPENID?: string; APPID?: string; TRIGGER_SRC?: string } = { OPENID: "oid_prod_attacker", APPID: "wx_weaver_prod" };
  const prodHandler = createCloudMainHandler({
    wxCloud: makeMockWxCloud(prodDb, () => wxCtx),
    sdkFlavor: "tcb",
    appByAppId: { wx_weaver_prod: "mp-weaver" },
    env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });
  const failLogin = await prodHandler({ action: "auth.login", payload: { phoneCode: "wx_phone_13800138000" } });
  assert.equal(failLogin.ok, false);
  if (!failLogin.ok) assert.equal(failLogin.code, ERROR_CODES.FORBIDDEN);
  assert.equal((await prodDb.find(COLLECTIONS.USERS, () => true)).length, 0);

  wxCtx = {};
  const forgedTimer = await prodHandler({ Type: "Timer", TriggerName: "dispatchHourly" });
  assert.equal(forgedTimer.ok, false);
  if (!forgedTimer.ok) assert.equal(forgedTimer.code, ERROR_CODES.FORBIDDEN);

  wxCtx = { TRIGGER_SRC: "timer" };
  assert.equal((await prodHandler({ Type: "Timer", TriggerName: "dispatchHourly" })).ok, true);
  for (const bad of ["__proto__", "constructor", "toString", "unknownTrigger"]) {
    const r = await prodHandler({ Type: "Timer", TriggerName: bad });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, ERROR_CODES.NOT_FOUND);
  }

  const prodEntry = createCloudEntryMain({ env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET }, loadWxSdk: async () => makeMockWxCloud(prodDb) });
  const docBlocked = await prodEntry({ action: "__doctor" });
  assert.equal("ok" in docBlocked && docBlocked.ok, false);
  if ("ok" in docBlocked && !docBlocked.ok) assert.equal(docBlocked.code, ERROR_CODES.NOT_FOUND);

  const manifest = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../cloudbaserc.prod.json"), "utf8")) as {
    functions: Array<{ name: string; envVariables?: Record<string, string>; triggers?: Array<{ name: string; type: string }> }>;
  };
  const apiFn = manifest.functions.find((f) => f.name === "wxtz-api");
  assert.equal(apiFn?.envVariables?.NODE_ENV, "production");
  const triggers = new Set((apiFn?.triggers ?? []).filter((t) => t.type === "timer").map((t) => t.name));
  for (const name of ["dispatchHourly", "fiveMinWatchdog", "dailySettle0200", "dueAndStockAlertDaily9am", "weeklyGovernanceMonday9am"]) {
    assert.ok(triggers.has(name), `Missing trigger ${name}`);
  }

  // 3. All 121 REGISTERED_CLOUD_ACTIONS dispatch without Unknown action, horizonDays bound, and raw DB error sanitization
  const h = createHarness();
  assert.equal(REGISTERED_CLOUD_ACTIONS.length, 121);
  for (const action of REGISTERED_CLOUD_ACTIONS) {
    const res = await h.call(action, {}, { invocationSource: "http_gateway" });
    if (!res.ok) assert.equal(res.code === ERROR_CODES.NOT_FOUND && /Unknown cloud action/i.test(res.message), false, `Action ${action} fell through`);
  }
  const unknown = await h.callErr("nonexistent.fakeAction", {}, { invocationSource: "http_gateway" });
  assert.equal(unknown.code, ERROR_CODES.NOT_FOUND);
  assert.match(unknown.message, /Unknown cloud action/);

  assert.equal((await h.adminErr("admin.liveSafeStockPlan", { horizonDays: 100_000_000 }, { invocationSource: "http_gateway" })).code, ERROR_CODES.VALIDATION_ERROR);

  const crashingDb: DbAdapter = {
    get: async () => { throw new Error("FATAL: relation secret_tokens does not exist"); },
    find: async () => { throw new Error("FATAL: relation secret_tokens does not exist"); },
    findWhere: async () => { throw new Error("FATAL: password authentication failed for postgres://admin:topsecret@10.0.0.1"); },
    insert: async () => { throw new Error("FATAL"); },
    put: async () => { throw new Error("FATAL"); },
    atomicUpdate: async () => { throw new Error("FATAL"); },
    remove: async () => { throw new Error("FATAL"); },
    transaction: async () => { throw new Error("FATAL"); },
  };
  const crash = await dispatchCloudAction({ db: crashingDb, ports: h.ports, app: "mp-buyer", openid: "oid_b_crash", adminJwtSecret: TEST_SECRET, nowUtcMs: T0 }, "buyer.listCatalog", {});
  assert.equal(crash.ok, false);
  if (!crash.ok) {
    assert.equal(crash.code, "INTERNAL_ERROR");
    assert.equal(crash.message, "系统繁忙，请稍后重试");
    assert.ok(typeof crash.requestId === "string" && crash.requestId.startsWith("req_"));
    assert.ok(!crash.message.includes("FATAL") && !crash.message.includes("postgres"));
  }
});

test("Defect #4 regression: production Timer triggers require verified SCF timer context for both wx and tcb flavors", async () => {
  const db = new InMemoryDb();
  let wxCtx: { OPENID?: string; APPID?: string; SOURCE?: string; TRIGGER_SRC?: string } = {};

  const wxProd = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, () => wxCtx),
    sdkFlavor: "wx",
    ports: createMockExternalPorts(),
    env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });

  // Forged Timer-shaped events without verified timer source must fail closed
  for (const ctx of [{}, { SOURCE: "wx_http" }, { TRIGGER_SRC: "http", SOURCE: "wx_trigger" }] as const) {
    wxCtx = ctx;
    const res = await wxProd({ Type: "Timer", TriggerName: "dailySettle0200" });
    assert.equal(res.ok, false, `Expected FORBIDDEN for wx ctx ${JSON.stringify(ctx)}`);
    if (!res.ok) assert.equal(res.code, ERROR_CODES.FORBIDDEN);
  }

  // Real wx timer trigger contexts succeed
  for (const ctx of [{ SOURCE: "wx_trigger" }, { TRIGGER_SRC: "timer" }] as const) {
    wxCtx = ctx;
    const res = await wxProd({ Type: "Timer", TriggerName: "dailySettle0200" });
    assert.equal(res.ok, true, `Expected ok for wx ctx ${JSON.stringify(ctx)}`);
  }

  // tcb flavor rejects wx_trigger without TRIGGER_SRC === "timer"
  const tcbProd = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, () => wxCtx),
    sdkFlavor: "tcb",
    ports: createMockExternalPorts(),
    env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET },
  });
  wxCtx = { SOURCE: "wx_trigger" };
  const tcbSpoof = await tcbProd({ Type: "Timer", TriggerName: "dailySettle0200" });
  assert.equal(tcbSpoof.ok, false);
  if (!tcbSpoof.ok) assert.equal(tcbSpoof.code, ERROR_CODES.FORBIDDEN);
});

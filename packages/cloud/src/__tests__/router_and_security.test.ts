import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AppError, BUYER_REFUND_TRIGGERS, CLOUD_ACTION_META, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, asAddressId, asBagStickerBatchId, asBagStickerId, asExternalOrderIndexId, asFen, asNotificationId, asOrderId, asPackageId, asProductId, asReviewerAccountId, asSettlementBatchId, asSkuCode, asTicketId, asUserId, asYarnClaimId, asYarnCode, type BagStickerDoc, type BuyerRefundTrigger, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PatternDoc, type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type ReviewerAccountDoc, type SettlementBatchDoc, type ShipmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type WeaverAccountDoc, type YarnCatalogDoc, type YarnClaimDoc,
} from "@wxtz/shared";
import { ADMIN_DEVICE_SESSION_PREFIX, InMemoryDb, REGISTERED_CLOUD_ACTIONS, WxCloudDbAdapter, computeKuaidi100Signature, createCloudEntryMain, createCloudMainHandler, createMockExternalPorts, createTcbCloudAdapter, dispatchCloudAction, encryptBankCard, listTickets, loginOrMergeUser, reconcileWeaverAccount, recordDeadLetter, requestContextStorage, requestMpBuyerRefund, shipmentId, signAdminJwt, signReviewerJwt, upsertReviewerAccount, verifyAdminJwt, verifyReviewerJwt, weaverAccountId, type AuditLogDoc, type CloudBaseSdkLike, type DbAdapter, type TcbSdkLike } from "../index.ts";
import { assertAdminDeviceSessionActive } from "../kit/routeAuth.ts";
import { verifyAndDecryptWxPayV3NotificationWithKeys } from "../ports/webhooks.ts";
import { pickNumRecord, pickObjRecord, pickStrRecord, sanitizeErrorDetails } from "../runtime/projection.ts";
import { projectSafeTicket } from "../runtime/routes/helpers.ts";
import { T0, TEST_BANK_KEY, TEST_SECRET, createHarness, createWxPayTestCrypto, makeMockWxCloud, makeMockWxDb, makeSignedWxPayEvent, makeTcbDatabaseFromMemory, mkAddr, mkDyRow, mkFunnel, mkOrder, mkPattern, mkPayment, mkPkg, mkProduct, mkReview, mkShipment, mkStock, mkWeaver, mkYarn, putMany, seedCatalog, seedDoc , patchDoc } from "./_helpers.ts";

test("JWT verification enforces expiry, tampering, missing token, and HMAC check before malformed header JSON parse", () => {
  const now = 1_760_000_000_000;
  const tok = signAdminJwt({ sub: "usr_admin_01", role: "admin", exp: now + 3600_000 }, TEST_SECRET);
  const v = verifyAdminJwt(tok, TEST_SECRET, now + 10_000);
  assert.deepEqual([v.sub, v.role], ["usr_admin_01", "admin"]);
  assert.throws(() => verifyAdminJwt(tok, TEST_SECRET, now + 3600_001), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  assert.throws(() => verifyAdminJwt(`${tok.slice(0, -2)}xx`, TEST_SECRET, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  assert.throws(() => verifyAdminJwt(undefined, TEST_SECRET, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN);
  const badH = Buffer.from("<<<NOT_VALID_JSON>>>", "utf8").toString("base64url");
  const body = Buffer.from(JSON.stringify({ sub: "usr_admin", role: "admin", exp: now + HOUR_MS }), "utf8").toString("base64url");
  const isBadSig = (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN && /签名无效/.test(e.message);
  assert.throws(() => verifyAdminJwt(`${badH}.${body}.tampered_sig`, TEST_SECRET, now), isBadSig);
  assert.throws(() => verifyReviewerJwt(`${badH}.${body}.tampered_sig`, TEST_SECRET, now), isBadSig);
  const sig = crypto.createHmac("sha256", TEST_SECRET).update(`${badH}.${body}`).digest("base64url");
  assert.throws(() => verifyAdminJwt(`${badH}.${body}.${sig}`, TEST_SECRET, now), (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN && /头部非法/.test(e.message));
});

test("WxCloudDbAdapter + createCloudMainHandler RPC integration and reviewerToken forwarding", async () => {
  const db = new InMemoryDb();
  const adapter = new WxCloudDbAdapter(makeMockWxDb(db));
  assert.equal((await adapter.insert(COLLECTIONS.SYSTEM_CONFIG, { _id: "cfg_1", val: 1 })).inserted, true);
  assert.equal((await adapter.insert(COLLECTIONS.SYSTEM_CONFIG, { _id: "cfg_1", val: 2 })).inserted, false);
  const cas = await adapter.atomicUpdate<{ _id: string; val: number }>(COLLECTIONS.SYSTEM_CONFIG, "cfg_1", (c) => c.val === 1, (c) => ({ ...c, val: 42 }));
  assert.deepEqual([cas.updated, cas.doc?.val], [true, 42]);
  let wxCtx: { OPENID?: string; APPID?: string } = { OPENID: "oid_mp_buyer_1", APPID: "wxtz-mp-buyer-placeholder" };
  const main = createCloudMainHandler({
    wxCloud: makeMockWxCloud(db, () => wxCtx),
    ports: createMockExternalPorts(),
    adminJwtSecret: TEST_SECRET,
    appByAppId: { "wxtz-mp-buyer-placeholder": "mp-buyer", "wxtz-mp-weaver-placeholder": "mp-weaver" },
  });
  assert.equal((await main({ action: "auth.login", payload: { phoneCode: "wx_phone_13900008888", nickname: "测试买家" } })).ok, true);
  const adminToken = signAdminJwt({ sub: "usr_admin_rpc", role: "admin", exp: Date.now() + HOUR_MS }, TEST_SECRET);
  wxCtx = {};
  assert.equal((await main({ action: "admin.upsertReviewer", adminToken, payload: { username: "rev_rpc_01", displayName: "RPC审照员", password: "password123" } })).ok, true);
  wxCtx = { OPENID: "oid_rpc_staff", APPID: "wxtz-mp-weaver-placeholder" };
  const revLogin = await main({ action: "reviewer.login", payload: { username: "rev_rpc_01", password: "password123" } });
  assert.equal(revLogin.ok, true);
  assert.equal(typeof signReviewerJwt({ sub: "revacc_rev_rpc_01", username: "rev_rpc_01", displayName: "RPC审照员", role: "reviewer", exp: Date.now() + HOUR_MS }, TEST_SECRET), "string");
  const pending = await main({ action: "reviewer.listPending", reviewerToken: (revLogin as any).data.token, payload: {} });
  assert.deepEqual([pending.ok, (pending as any).data.stats.pendingCount], [true, 0]);
});

test("Unified router: cross-app merge, zero-deposit funnel + audits, UGC imageChecks, SLA escalation, and arbitration", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 24, 1, 0, 0) });
  await seedCatalog(h.db, { now: h.now, styleOverrides: { yarnPoolAccrualFen: asFen(300) } });
  const weaverId = (await h.weaver("oid_w_01", "auth.login", { phone: "13812345678", nickname: "苏杭巧手" })).user._id as string;
  assert.equal((await h.buyer("oid_b_01", "auth.login", { phone: "13812345678" }, h.now + 100)).user._id, weaverId);
  assert.equal((await h.buyerErr("oid_b_01", "buyer.payWeaverDeposit", {}, h.now + 200)).code, ERROR_CODES.NOT_FOUND);
  assert.equal(h.ports.logs.prepays.length, 0);
  assert.equal((await h.callErr("admin.liveSafeStockPlan")).code, ERROR_CODES.FORBIDDEN);
  await h.weaver("oid_w_01", "weaver.funnelStep1", { province: "浙江省", city: "嘉兴市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["f1", "f2", "f3"] });
  await h.admin("admin.funnelPassPortfolio", { userId: weaverId }, h.now + 500);
  await h.weaver("oid_w_01", "weaver.unlockExamSample", {}, h.now + 1000);
  await h.admin("admin.funnelPassTrialPhotos", { userId: weaverId }, h.now + 2000);
  assert.equal((await h.admin("admin.funnelSampleInspect", { userId: weaverId, trackingNo: "SF1001", passed: true, shippingModeConfirmed: "auto_pickup" }, h.now + 3000)).stage, "wait_capacity");
  await h.admin("admin.funnelReleaseWaitCapacity", { userId: weaverId }, h.now + 3500);
  assert.equal((await h.admin("admin.funnelApproveContract", { userId: weaverId, weaverNo: "ZJ26101", contractVersion: "v2026.11" }, h.now + 4000)).contractVersion, "v2026.11");
  await h.weaver("oid_w_01", "weaver.saveAddress", { contactName: "林织女", contactPhone: "13600001111", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文一西路 88 号", isDefault: true }, h.now + 4200);
  await h.admin("admin.promoteWeaverPool", { userId: weaverId, pool: "live", markSynced: true }, h.now + 4500);
  assert.ok((await h.admin("admin.liveSafeStockPlan", { horizonDays: 5 }, h.now + 5000))["TZ-SASA-01"].totalSafeQty > 0);
  assert.equal((await h.admin("admin.commitDouyinCsv", { confirmZeroRefundsToday: true, dispatchableAtMs: h.now + 6000, orderRows: [mkDyRow("DY99001", { paidFen: 4900, maskedName: "林*", maskedPhone: "137****9999" })] }, h.now + 6000)).createdPackages, 1);
  assert.equal((await h.db.find<AuditLogDoc>(COLLECTIONS.AUDIT_LOG, () => true)).length, 7);
  await h.cron("cron.dispatchTick", {}, h.now + 7000);
  const dash = await h.weaver("oid_w_01", "weaver.dashboard", {}, h.now + 7500);
  assert.equal("yarnPoolBalanceFen" in dash.account, false);
  const pkgId = dash.packages[0]._id as string;
  await h.weaver("oid_w_01", "weaver.respondOffer", { packageId: pkgId, decision: "accept" }, h.now + 8000);
  const sub = await h.weaver("oid_w_01", "weaver.submitFinishedWork", { packageId: pkgId, photoSlots: { frontOnScaleCard: "cloud://front.jpg", sidePlumpness: "cloud://side.jpg" }, imageHashes: ["h1", "h2", "h3"] }, h.now + 9000);
  assert.equal(h.ports.logs.imageChecks.length, 5);
  assert.equal((await h.cron("cron.fiveMinuteWatchdog", {}, h.now + 9000 + 2 * HOUR_MS + 1000)).sla.escalatedToAdmin, 1);
  assert.equal((await h.admin("admin.arbitratePhotoReview", { reviewId: sub.reviewId, approve: true }, h.now + 9000 + 2 * HOUR_MS + 5000)).reviewStatus, "approved");
});

test("Reviewer router contract: CRUD, cross-role JWT isolation, password-rotation tv revocation, disable, and legacy volunteer.* removal", async () => {
  const h = createHarness({ now: Date.UTC(2026, 10, 28, 2, 0, 0) });
  const created = await h.admin("admin.upsertReviewer", { username: "Rev_Staff_01", displayName: "审照员A", password: "secret_01" });
  assert.deepEqual([created._id, created.username, "passwordHash" in created], ["revacc_rev_staff_01", "rev_staff_01", false]);
  const list = await h.admin("admin.listReviewers", {}, h.now + 10);
  assert.deepEqual([list.length, "passwordHash" in list[0]], [1, false]);
  const token1 = (await h.weaver("oid_unregistered_staff", "reviewer.login", { username: "REV_STAFF_01", password: "secret_01" }, h.now + 100)).token as string;
  const claims = verifyReviewerJwt(token1, h.secret, h.now + 200);
  assert.deepEqual([claims.sub, claims.role], ["revacc_rev_staff_01", "reviewer"]);
  assert.equal((await h.buyerErr("oid_buyer_try", "reviewer.login", { username: "rev_staff_01", password: "secret_01" }, h.now + 100)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "wrong_pwd" }, h.now + 100)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_unregistered_staff", h.adminToken, "reviewer.listPending", {}, h.now + 200)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.listReviewers", {}, { adminToken: token1, nowUtcMs: h.now + 200 })).code, ERROR_CODES.FORBIDDEN);
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_rt_01", { scene: "funnel_portfolio", targetId: "funnel_usr_x", weaverId: "usr_x", skuCode: "TZ-SASA-01", createdAt: h.now, slaDeadlineAt: h.now + 2 * HOUR_MS }));
  await h.reviewer("oid_unregistered_staff", token1, "reviewer.decide", { reviewId: "rev_rt_01", verdict: "pass", dwellMs: 2100 }, h.now + 500);
  const updated = await h.admin("admin.upsertReviewer", { username: "rev_staff_01", displayName: "审照员A-改名" }, h.now + 600);
  assert.deepEqual([updated.totalCount, updated.passCount], [1, 1]);
  await h.weaver("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "secret_01" }, h.now + 700);
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_rt_02", { targetId: "pkg_rt_02", weaverId: "usr_w_other", createdAt: h.now, slaDeadlineAt: h.now + 2 * HOUR_MS }));
  await h.admin("admin.upsertReviewer", { username: "rev_staff_01", displayName: "审照员A-改名", password: "newPassword456" }, h.now + 750);
  assert.equal((await h.reviewerErr("oid_unregistered_staff", token1, "reviewer.listPending", {}, { invocationSource: "mp_client", nowUtcMs: h.now + 800 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_unregistered_staff", token1, "reviewer.decide", { reviewId: "rev_rt_02", verdict: "pass", dwellMs: 3000 }, { invocationSource: "mp_client", nowUtcMs: h.now + 800 })).code, ERROR_CODES.FORBIDDEN);
  const token2 = (await h.weaver("oid_unregistered_staff", "reviewer.login", { username: "rev_staff_01", password: "newPassword456" }, { invocationSource: "mp_client", nowUtcMs: h.now + 850 })).token as string;
  await h.reviewer("oid_unregistered_staff", token2, "reviewer.listPending", {}, { invocationSource: "mp_client", nowUtcMs: h.now + 900 });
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
  for (const [act, pl, src] of [
    ["webhook.wxpay", { orderId: "ord_forged", wxTransactionId: "TX" }, "http_gateway"],
    ["webhook.wxpay", { orderId: "ord_forged", wxTransactionId: "TX" }, undefined],
    ["webhook.kuaidi100", { packageId: "pkg_forged", state: "signed" }, "http_gateway"],
  ] as const) {
    assert.equal((await h.callErr(act, pl, src ? { invocationSource: src } : {})).code, ERROR_CODES.FORBIDDEN);
  }
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_kd_bleed", { status: "ready_to_ship", assignedWeaverId: "usr_w_kd", reviewMode: "skip" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_kd_bleed", { status: "pickup_scheduled" }));
  const salt = "kd100_test_salt_2026";
  const paramRaw = JSON.stringify({ packageId: "pkg_kd_bleed", state: "in_transit", trackingNo: "ZT_REAL_01" });
  await h.callOk("webhook.kuaidi100", { paramRaw, sign: computeKuaidi100Signature(paramRaw, salt), state: "signed", shippingCostFen: 999999, trackingNo: "ZT_SPOOFED" }, { invocationSource: "http_gateway", webhookSecrets: { kuaidi100Salt: salt } });
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_kd_bleed")))?.status, "shipped");
  const shipAfter = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_kd_bleed"));
  assert.deepEqual([shipAfter?.trackingNo, shipAfter?.shippingCostFen], ["ZT_REAL_01", undefined]);
  const wxCrypto = createWxPayTestCrypto();
  await h.db.insert(COLLECTIONS.ORDERS, mkOrder("ord_wxv3_1", { status: "unpaid", paymentId: "pay_ord_wxv3_1" }));
  await h.db.insert(COLLECTIONS.PAYMENTS, mkPayment("ord_wxv3_1", { mchId: "1600000001" }));
  const webhookSecrets = { wxpayPlatformPublicKeyPem: wxCrypto.publicKey, wxpayApiV3Key: wxCrypto.apiV3Key, kuaidi100Salt: salt };
  const gwCtx = { invocationSource: "http_gateway" as const, wxpayMchId: "1600000001", webhookSecrets };
  const signEvt = (payload: Record<string, unknown>, eventType?: string) => makeSignedWxPayEvent({ eventType, platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, payload, nowUtcMs: h.now });
  const okEvt = signEvt({ out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000202611280001", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 5800 } });
  assert.equal((await h.callErr("webhook.wxpay", { headers: { ...okEvt.headers, "Wechatpay-Signature": Buffer.from("forged-signature").toString("base64") }, rawBody: okEvt.rawBody }, gwCtx)).code, ERROR_CODES.FORBIDDEN);
  const refundEvt = signEvt({ mchid: "1600000001", out_trade_no: "WXTZ_ord_wxv3_1", out_refund_no: "ref_done", refund_id: "5030998877", refund_status: "SUCCESS", amount: { total: 5800, refund: 5800 } }, "REFUND.SUCCESS");
  assert.equal((await h.callOk("webhook.wxpay", refundEvt, gwCtx)).ignoredEventType, "REFUND.SUCCESS");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_wxv3_1")))?.status, "unpaid");
  const httpHandler = createCloudMainHandler({ wxCloud: makeMockWxCloud(h.db), ports: h.ports, adminJwtSecret: h.secret, wxpayMchId: "1600000001", webhookSecrets });
  const httpRefund = await httpHandler({ httpMethod: "POST", path: "/webhook/wxpay", headers: refundEvt.headers, body: refundEvt.rawBody });
  assert.deepEqual([httpRefund.statusCode, JSON.parse(httpRefund.body).code], [200, "SUCCESS"]);
  for (const bad of [
    { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000222", trade_state: "SUCCESS", mchid: "1600000001", amount: { total: 1 } },
    { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000223", trade_state: "SUCCESS", mchid: "1600000001" },
    { out_trade_no: "WXTZ_ord_wxv3_1", transaction_id: "420000333", trade_state: "SUCCESS", mchid: "1900000999", amount: { total: 5800 } },
  ]) {
    const evt = signEvt(bad);
    assert.equal((await h.callErr("webhook.wxpay", evt, gwCtx)).code, ERROR_CODES.FORBIDDEN);
    assert.equal((await httpHandler({ httpMethod: "POST", path: "/webhook/wxpay", headers: evt.headers, body: evt.rawBody })).statusCode, 403);
  }
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_wxv3_1")))?.status, "unpaid");
  const pkgId = (await h.callOk("webhook.wxpay", {
    headers: { "wechatpay-timestamp": okEvt.headers["Wechatpay-Timestamp"]!, "wechatpay-nonce": okEvt.headers["Wechatpay-Nonce"]!, "wechatpay-signature": okEvt.headers["Wechatpay-Signature"]! },
    rawBody: okEvt.rawBody,
  }, gwCtx)).packageId as string;
  assert.ok(pkgId.startsWith("pkg_"));
  await patchDoc(h.db, COLLECTIONS.ORDER_PACKAGES, pkgId, (p) => ({ ...p, status: "ready_to_ship" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { kuaidi100TaskId: "kd_task_pr4", status: "pickup_scheduled" }));
  const kdRaw = JSON.stringify({ taskId: "kd_task_pr4", state: "picked_up", trackingNo: "ZT_PR4_888", shippingCostFen: 550 });
  assert.equal((await h.callErr("webhook.kuaidi100", { paramRaw: kdRaw, sign: "0".repeat(32) }, gwCtx)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callOk("webhook.kuaidi100", { paramRaw: kdRaw, sign: computeKuaidi100Signature(kdRaw, salt) }, gwCtx)).packageStatus, "shipped");
});

test("Router boundary parsers, server-derived mchId, credential sanitization, dashboard pendingConfirmFen, and signed pattern URLs", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  await h.db.put<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, { _id: "payment", mchId: "MCH_SERVER_PROD_888", value: { mchId: "MCH_SERVER_PROD_888" }, updatedBy: "usr_admin", updatedAt: h.now });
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
  await h.db.insert(COLLECTIONS.ADDRESSES, mkAddr("addr_shared_1", w1._id, "buyer_recv"));
  assert.equal((await h.weaverErr("oid_w_parse", "weaver.saveAddress", { addressId: "addr_shared_1", contactName: "改织女", contactPhone: "13911110001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 2 号" })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_parse", "buyer.saveAddress", {})).code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal((await h.buyerErr("oid_b_parse", "buyer.saveAddress", { contactName: "默认收件人", contactPhone: "13800000000", province: "浙江省", city: "杭州市", district: "西湖区", detail: "默认详细地址" })).code, ERROR_CODES.VALIDATION_ERROR);
  const realAddr = await h.buyer("oid_b_parse", "buyer.saveAddress", { contactName: "林真名", contactPhone: "13911110002", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 100 号" });
  const enc = encryptBankCard("6222021234567890123", TEST_BANK_KEY);
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1._id, () => true, (u) => ({
    ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300,
    realName: "陈织女", idCardHash: "sha256_secret_idcard", bankCardEncrypted: enc.encrypted, bankCardLast4: enc.last4, weaverNo: "ZJ26101",
  }));
  assert.equal((await h.buyerErr("oid_b_parse", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: realAddr._id, qty: 1, mchId: "MCH_ATTACKER_SPOOFED" })).code, ERROR_CODES.VALIDATION_ERROR);
  const ordRes = await h.buyer("oid_b_parse", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: realAddr._id, qty: 1 });
  assert.deepEqual([ordRes.payment.mchId, h.ports.logs.prepays[0]?.mchId], ["MCH_SERVER_PROD_888", "MCH_SERVER_PROD_888"]);
  const loginSan = await h.weaver("oid_w_parse", "auth.login");
  assert.deepEqual([loginSan.user.bankCardEncrypted, loginSan.user.idCardHash, loginSan.user.hasBankCard, loginSan.user.bankCardMasked], [undefined, undefined, true, "**** **** **** 0123"]);
  const accSan = await h.weaver("oid_w_parse", "weaver.setAcceptingOrders", { acceptingOrders: true });
  assert.deepEqual([accSan.bankCardEncrypted, accSan.idCardHash], [undefined, undefined]);
  await h.weaver("oid_w_parse", "weaver.saveAddress", { contactName: "陈织女", contactPhone: "13911110001", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路 99 号", isDefault: true });
  const promSan = await h.admin("admin.promoteWeaverPool", { userId: w1._id, pool: "live" });
  assert.deepEqual([promSan.bankCardEncrypted, promSan.idCardHash, promSan.pool], [undefined, undefined, "live"]);
  for (let i = 0; i < 15; i++) {
    const pkgId = `pkg_signed_${i}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, {
        channel: "douyin_online", poolTarget: "live", status: "signed", assignedWeaverId: w1._id, reviewMode: "skip",
        itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(400), craftFeeFen: asFen(1000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300), saleType: "made_to_order" }],
        signedAt: h.now - (20 - i) * 1000, updatedAt: h.now - (20 - i) * 1000,
      })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "signed", trackingNo: `ZT_SIGNED_${i}`, pickedUpAt: h.now - HOUR_MS - (20 - i) * 1000, updatedAt: h.now - (20 - i) * 1000 })],
    ]);
  }
  for (let i = 0; i < 5; i++) {
    const pkgId = `pkg_settled_${i}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pkgId, { channel: "douyin_online", poolTarget: "live", status: "settled", assignedWeaverId: w1._id, reviewMode: "skip", updatedAt: h.now + (i + 1) * 1000 })],
      [COLLECTIONS.SHIPMENTS, mkShipment(pkgId, { fulfillMode: "douyin_online", status: "signed", trackingNo: `ZT_SETTLED_${i}`, pickedUpAt: h.now - HOUR_MS + (i + 1) * 1000, updatedAt: h.now + (i + 1) * 1000 })],
    ]);
  }
  await h.db.insert(COLLECTIONS.RECRUIT_FUNNEL, mkFunnel(w1._id, { stage: "trial_make", trialAttempts: 1, trialReviewId: "rev_trial_rej_1", sampleAttempts: 0 }));
  await h.db.insert(COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_trial_rej_1", { scene: "funnel_trial", targetId: `funnel_${w1._id}`, weaverId: w1._id, status: "rejected", verdict: "reject", voteCount: 1, rejectPartTags: ["尺寸超差"], rejectReason: "尺寸超差", version: 2, decidedAt: h.now }));
  const dash = await h.weaver("oid_w_parse", "weaver.dashboard");
  assert.deepEqual([dash.account.pendingConfirmFen, dash.incomeEntries.length, dash.funnel.trialReviewStatus, dash.funnel.trialRejected, dash.funnel.trialRejectReason], [15000, 12, "rejected", true, "尺寸超差"]);
  await h.db.put(COLLECTIONS.PATTERNS, mkPattern("pat_sasa_01", "TZ-SASA-01", { parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1", imageFileId: "cloud://env/pat/r1.png" }] }] }));
  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_making_head", { assignedWeaverId: w1._id, queueSeq: 1, status: "making", reviewMode: "skip" }));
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
    DYNAMIC_CURRENT_ENV: "gengduomi-test", init() {}, database: () => fakeTcbDb, getWXContext: () => ({}),
    async getTempFileURL({ fileList }) { return { fileList: fileList.map((entry) => { const fileID = typeof entry === "string" ? entry : entry.fileID; return { fileID, tempFileURL: `https://cdn.example.com/${encodeURIComponent(fileID)}` }; }) }; },
  };
  const main = createCloudMainHandler({ wxCloud: fakeWxCloud, sdkFlavor: "tcb", ports, adminJwtSecret: TEST_SECRET, adminPasscode: "WxtzTestPass2026!" });
  const postApi = async (m: typeof main, body: Record<string, unknown>, headers?: Record<string, string>) => JSON.parse((await m({ httpMethod: "POST", path: "/wxtz-api", headers, body: JSON.stringify(body) })).body);
  const opt = await main({ httpMethod: "OPTIONS", path: "/wxtz-api" });
  assert.deepEqual([opt.statusCode, "Access-Control-Allow-Origin" in opt.headers], [204, false]);
  const health = await main({ httpMethod: "GET", path: "/wxtz-api/health" });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, service: "wxtz-api", envStage: "local", envId: "local-dev", collections: 30 });
  assert.equal((await postApi(main, { action: "admin.login", payload: { passcode: "wrong-pass", operatorId: "usr_rl_test" } })).code, "FORBIDDEN");
  for (let i = 0; i < 19; i++) await postApi(main, { action: "admin.login", payload: { passcode: "wrong-pass", operatorId: "usr_rl_test" } });
  const rl = await postApi(main, { action: "admin.login", payload: { passcode: "WxtzTestPass2026!", operatorId: "usr_rl_test" } });
  assert.equal(rl.ok, false);
  assert.equal(rl.code, ERROR_CODES.FORBIDDEN);
  assert.match(rl.message, /次数过多/);
  const loginJson = await postApi(main, { action: "admin.login", payload: { passcode: "WxtzTestPass2026!", operatorId: "usr_gw_ok" } });
  assert.equal(loginJson.ok, true);
  assert.equal(loginJson.data.token.split(".").length, 3);
  assert.ok(loginJson.data.deviceId.startsWith("dev_") && loginJson.data.refreshToken.startsWith("wxtzrt_"));
  const refJson = await postApi(main, { action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: loginJson.data.refreshToken } });
  assert.equal(refJson.ok, true);
  assert.notEqual(refJson.data.refreshToken, loginJson.data.refreshToken);
  const graceRetryJson = await postApi(main, { action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: loginJson.data.refreshToken } });
  assert.equal(graceRetryJson.ok, true);
  assert.notEqual(graceRetryJson.data.refreshToken, refJson.data.refreshToken);
  const afterNewUseJson = await postApi(main, { action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: graceRetryJson.data.refreshToken } });
  assert.equal(afterNewUseJson.ok, true);
  assert.equal((await postApi(main, { action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: loginJson.data.refreshToken } })).ok, false);
  const webOpJson = await postApi(main, { action: "admin.login", payload: { passcode: "WxtzTestPass2026!", operatorId: "usr_gw_ok", issueRefreshToken: false } });
  assert.equal(webOpJson.ok, true);
  const pairJson = await postApi(main, { action: "admin.issueDeviceSession", payload: { deviceLabel: "office-chrome" } }, { Authorization: `Bearer ${webOpJson.data.token}` });
  assert.equal(pairJson.ok, true);
  assert.equal((await postApi(main, { action: "admin.revokeDeviceSession", payload: { deviceId: pairJson.data.deviceId } }, { Authorization: `Bearer ${webOpJson.data.token}` })).data.revoked, true);
  assert.equal((await postApi(main, { action: "admin.refreshSession", payload: { deviceId: pairJson.data.deviceId, refreshToken: pairJson.data.refreshToken } })).ok, false);
  const rotatedPassMain = createCloudMainHandler({ wxCloud: fakeWxCloud, sdkFlavor: "tcb", ports, adminJwtSecret: TEST_SECRET, adminPasscode: "NewPasscode2027!" });
  const afterPass = await postApi(rotatedPassMain, { action: "admin.refreshSession", payload: { deviceId: loginJson.data.deviceId, refreshToken: afterNewUseJson.data.refreshToken } });
  assert.equal(afterPass.ok, false);
  assert.equal(afterPass.code, ERROR_CODES.FORBIDDEN);
  assert.match(afterPass.message, /口令已变更/);
  assert.equal((await postApi(main, { action: "admin.overview", payload: {} }, { Authorization: `Bearer ${loginJson.data.token}` })).data.readyToShipCount, 0);
  await db.insert(COLLECTIONS.USERS, mkWeaver("usr_w_cloud_url", { weaverOpenid: "oid_w_cloud_url", funnelStage: "apply_entry", acceptingOrders: false, dailyCapacityMin: 0 }));
  const mpMain = createCloudMainHandler({ wxCloud: { ...fakeWxCloud, getWXContext: () => ({ OPENID: "oid_w_cloud_url" }) }, sdkFlavor: "tcb", ports, adminJwtSecret: TEST_SECRET });
  assert.equal((await mpMain({ action: "weaver.funnelStep1", app: "mp-weaver", payload: { province: "浙江省", city: "杭州市", quizCorrectCount: 8, portfolioPhotoFileIds: ["cloud://env/a.jpg", "cloud://env/b.jpg", "cloud://env/c.jpg"] } })).ok, true);
  assert.equal(ports.logs.imageChecks.length, 3);
  assert.ok(ports.logs.imageChecks.every((c) => c.mediaUrl.startsWith("https://cdn.example.com/")));
});

test("Production entry hardening: ALS context isolation, fail-closed ports, TCB timer gate, __doctor block, 101 routes & DB throw sanitization", async () => {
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
    requestContextStorage.run({ WX_OPENID: "oid_als_a", WX_APPID: "wx_weaver_als", WX_UNIONID: "uid_als_a", TRIGGER_SRC: "wx_client" }, async () => { await new Promise((r) => setTimeout(r, 15)); return tcbAdapter.getWXContext(); }),
    requestContextStorage.run({ WX_OPENID: "oid_als_b", WX_APPID: "wx_buyer_als", WX_UNIONID: "uid_als_b", TRIGGER_SRC: "timer" }, async () => { await new Promise((r) => setTimeout(r, 5)); return tcbAdapter.getWXContext(); }),
  ]);
  assert.deepEqual(ctxA, { OPENID: "oid_als_a", APPID: "wx_weaver_als", UNIONID: "uid_als_a", SOURCE: undefined, TRIGGER_SRC: "wx_client" });
  assert.deepEqual(ctxB, { OPENID: "oid_als_b", APPID: "wx_buyer_als", UNIONID: "uid_als_b", SOURCE: undefined, TRIGGER_SRC: "timer" });
  const entryMain = createCloudEntryMain({ env: { NODE_ENV: "test", WXTZ_CLOUD_SDK: "tcb", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET, WXTZ_WX_WEAVER_APP_ID: "wx_weaver_als", WXTZ_WX_WEAVER_APP_SECRET: "sec_weaver_als" }, loadTcbSdk: async () => mockTcbSdk });
  const pA = entryMain({ action: "weaver.dashboard", payload: {} }, { WX_OPENID: "oid_als_a", WX_APPID: "wx_weaver_als", WX_UNIONID: "uid_als_a", TRIGGER_SRC: "wx_client" });
  await waitEntered;
  const resB = await entryMain({ action: "weaver.dashboard", payload: {} }, { WX_OPENID: "oid_als_b", WX_APPID: "wx_weaver_als", WX_UNIONID: "uid_als_b", TRIGGER_SRC: "wx_client" });
  firstGateOpen();
  const resA = await pA;
  assert.equal("ok" in resA && resA.ok && (resA.data as any).user._id, "usr_als_a");
  assert.equal("ok" in resB && resB.ok && (resB.data as any).user._id, "usr_als_b");
  assert.ok(observed.some((x) => x.openid === "oid_als_a" && x.unionid === "uid_als_a") && observed.some((x) => x.openid === "oid_als_b" && x.unionid === "uid_als_b"));
  const prodDb = new InMemoryDb();
  let wxCtx: { OPENID?: string; APPID?: string; TRIGGER_SRC?: string } = { OPENID: "oid_prod_attacker", APPID: "wx_weaver_prod" };
  const prodHandler = createCloudMainHandler({ wxCloud: makeMockWxCloud(prodDb, () => wxCtx, { database: () => makeTcbDatabaseFromMemory(prodDb) as any }), sdkFlavor: "tcb", appByAppId: { wx_weaver_prod: "mp-weaver" }, env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET } });
  const failLogin = await prodHandler({ action: "auth.login", payload: { phoneCode: "wx_phone_13800138000" } });
  assert.equal(failLogin.ok, false);
  if (!failLogin.ok) assert.equal(failLogin.code, ERROR_CODES.FORBIDDEN);
  assert.equal((await prodDb.find(COLLECTIONS.USERS, () => true)).length, 0);
  wxCtx = {};
  const forgedTimer = await prodHandler({ Type: "Timer", TriggerName: "dispatchHourly" });
  assert.equal(!forgedTimer.ok && forgedTimer.code, ERROR_CODES.FORBIDDEN);
  wxCtx = { TRIGGER_SRC: "timer" };
  assert.equal((await prodHandler({ Type: "Timer", TriggerName: "dispatchHourly" })).ok, true);
  for (const bad of ["__proto__", "constructor", "toString", "unknownTrigger"]) {
    const r = await prodHandler({ Type: "Timer", TriggerName: bad });
    assert.equal(!r.ok && r.code, ERROR_CODES.NOT_FOUND);
  }
  const prodEntry = createCloudEntryMain({ env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET }, loadWxSdk: async () => makeMockWxCloud(prodDb) });
  const docBlocked = await prodEntry({ action: "__doctor" });
  assert.equal("ok" in docBlocked && !docBlocked.ok && docBlocked.code, ERROR_CODES.NOT_FOUND);
  const manifest = JSON.parse(fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../cloudbaserc.prod.json"), "utf8")) as { functions: Array<{ name: string; envVariables?: Record<string, string>; triggers?: Array<{ name: string; type: string }> }> };
  const apiFn = manifest.functions.find((f) => f.name === "wxtz-api");
  assert.equal(apiFn?.envVariables?.NODE_ENV, "production");
  const triggers = new Set((apiFn?.triggers ?? []).filter((t) => t.type === "timer").map((t) => t.name));
  for (const name of ["dispatchHourly", "fiveMinWatchdog", "dailySettle0200", "dueAndStockAlertDaily9am", "weeklyGovernanceMonday9am"]) assert.ok(triggers.has(name), `Missing trigger ${name}`);
  const h = createHarness();
  assert.ok(REGISTERED_CLOUD_ACTIONS.length >= 100);
  assert.deepEqual([...REGISTERED_CLOUD_ACTIONS].sort(), Object.keys(CLOUD_ACTION_META).sort());
  for (const action of REGISTERED_CLOUD_ACTIONS) {
    const res = await h.call(action, {}, { invocationSource: "http_gateway" });
    if (!res.ok) assert.equal(res.code === ERROR_CODES.NOT_FOUND && /Unknown cloud action/i.test(res.message), false, `Action ${action} fell through`);
  }
  const unknown = await h.callErr("nonexistent.fakeAction", {}, { invocationSource: "http_gateway" });
  assert.equal(unknown.code, ERROR_CODES.NOT_FOUND);
  assert.match(unknown.message, /Unknown cloud action/);
  assert.equal((await h.adminErr("admin.liveSafeStockPlan", { horizonDays: 100_000_000 }, { invocationSource: "http_gateway" })).code, ERROR_CODES.VALIDATION_ERROR);
  const boom = async () => { throw new Error("FATAL: password authentication failed for postgres://admin:topsecret@10.0.0.1"); };
  const crashingDb: DbAdapter = { get: boom, find: boom, findWhere: boom, insert: boom, put: boom, atomicUpdate: boom, remove: boom, transaction: boom };
  const crash = await dispatchCloudAction({ db: crashingDb, ports: h.ports, app: "mp-buyer", openid: "oid_b_crash", adminJwtSecret: TEST_SECRET, nowUtcMs: T0 }, "buyer.listCatalog", {});
  assert.equal(crash.ok, false);
  if (!crash.ok) {
    assert.deepEqual([crash.code, crash.message, typeof crash.requestId === "string" && crash.requestId.startsWith("req_")], ["INTERNAL_ERROR", "系统繁忙，请稍后重试", true]);
    assert.ok(!crash.message.includes("FATAL") && !crash.message.includes("postgres"));
  }
});

test("Defect #4 regression: production Timer triggers require verified SCF timer context for both wx and tcb flavors", async () => {
  const db = new InMemoryDb();
  let wxCtx: { OPENID?: string; APPID?: string; SOURCE?: string; TRIGGER_SRC?: string } = {};
  const mkHandler = (sdkFlavor: "wx" | "tcb") => createCloudMainHandler({ wxCloud: makeMockWxCloud(db, () => wxCtx), sdkFlavor, ports: createMockExternalPorts(), env: { NODE_ENV: "production", WXTZ_ADMIN_JWT_SECRET: TEST_SECRET } });
  const wxProd = mkHandler("wx");
  for (const ctx of [{}, { SOURCE: "wx_http" }, { TRIGGER_SRC: "http", SOURCE: "wx_trigger" }] as const) {
    wxCtx = ctx;
    const res = await wxProd({ Type: "Timer", TriggerName: "dailySettle0200" });
    assert.equal(!res.ok && res.code, ERROR_CODES.FORBIDDEN, `Expected FORBIDDEN for wx ctx ${JSON.stringify(ctx)}`);
  }
  for (const ctx of [{ SOURCE: "wx_trigger" }, { TRIGGER_SRC: "timer" }] as const) {
    wxCtx = ctx;
    assert.equal((await wxProd({ Type: "Timer", TriggerName: "dailySettle0200" })).ok, true, `Expected ok for wx ctx ${JSON.stringify(ctx)}`);
  }
  const tcbProd = mkHandler("tcb");
  wxCtx = { SOURCE: "wx_trigger" };
  const tcbSpoof = await tcbProd({ Type: "Timer", TriggerName: "dailySettle0200" });
  assert.equal(!tcbSpoof.ok && tcbSpoof.code, ERROR_CODES.FORBIDDEN);
});

test("Privacy boundary guard: weaver.* routes never leak buyer plaintext phone, name, or street address", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, products: true });
  const buyerSentinels = ["13987654321", "隐私买家林某", "隐私门牌999号808室"] as const;
  const forbiddenKeys = new Set(["buyerUserId", "mergeKey", "receiverPhone", "receiverName", "receiverDetail"]);
  const assertNoBuyerPiiLeak = (payload: unknown, label: string): void => {
    const serialized = JSON.stringify(payload);
    for (const s of buyerSentinels) {
      assert.equal(serialized.includes(s), false, `${label}: leaked buyer PII sentinel "${s}"`);
    }
    const visit = (node: unknown, pathStr: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach((v, i) => visit(v, `${pathStr}[${i}]`)); return; }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        assert.equal(forbiddenKeys.has(k), false, `${label}: leaked forbidden key "${pathStr}.${k}"`);
        visit(v, `${pathStr}.${k}`);
      }
    };
    visit(payload, "$");
  };

  // Self-test that real PII or forbidden keys fail closed
  assert.throws(() => assertNoBuyerPiiLeak({ packages: [{ buyerUserId: "usr_b" }] }, "self-test-key"));
  assert.throws(() => assertNoBuyerPiiLeak({ packages: [{ note: "电话13987654321" }] }, "self-test-phone"));

  const wId = (await h.weaver("oid_w_pii", "auth.login", { phone: "13600008881", nickname: "织女隐私测" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(wId), () => true, (u) => ({
    ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300, weaverNo: "ZJ26881",
  }));
  await h.weaver("oid_w_pii", "weaver.saveAddress", {
    contactName: "织女本人", contactPhone: "13600008881", province: "浙江省", city: "杭州市", district: "余杭区", detail: "织女自家地址1号", isDefault: true,
  });

  await h.buyer("oid_b_pii", "auth.login", { phone: "13987654321" });
  const buyerAddr = await h.buyer("oid_b_pii", "buyer.saveAddress", {
    contactName: "隐私买家林某", contactPhone: "13987654321", province: "上海市", city: "上海市", district: "徐汇区", detail: "隐私门牌999号808室",
  });
  const ord = await h.buyer("oid_b_pii", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: buyerAddr._id, qty: 1 });
  const wxCrypto = createWxPayTestCrypto();
  const signedEvt = makeSignedWxPayEvent({
    payload: { out_trade_no: ord.payment.outTradeNo, transaction_id: "wx_tx_pii_01", trade_state: "SUCCESS", mchid: ord.payment.mchId, amount: { total: ord.payment.amountFen } },
    platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, nowUtcMs: h.now + 1000,
  });
  const wxData = await h.callOk("webhook.wxpay", signedEvt, {
    nowUtcMs: h.now + 1000,
    invocationSource: "http_gateway",
    wxpayMchId: ord.payment.mchId,
    webhookSecrets: { wxpayPlatformPublicKeyPem: wxCrypto.publicKey, wxpayApiV3Key: wxCrypto.apiV3Key },
  });
  const pkgId = wxData.packageId as string;
  assert.ok(pkgId.startsWith("pkg_"));
  await h.admin("admin.releaseCoolingPackage", { packageId: pkgId }, h.now + 1500);
  await h.cron("cron.dispatchTick", {}, h.now + 2000);

  const dashOffered = await h.weaver("oid_w_pii", "weaver.dashboard", {}, h.now + 3000);
  assert.ok(dashOffered.packages.some((p: { _id: string }) => p._id === pkgId));
  assertNoBuyerPiiLeak(dashOffered, "weaver.dashboard(offered)");

  const accepted = await h.weaver("oid_w_pii", "weaver.respondOffer", { packageId: pkgId, decision: "accept" }, h.now + 4000);
  assertNoBuyerPiiLeak(accepted, "weaver.respondOffer(accept)");

  const dashMaking = await h.weaver("oid_w_pii", "weaver.dashboard", {}, h.now + 5000);
  assertNoBuyerPiiLeak(dashMaking, "weaver.dashboard(making)");
});

test("PR-16a: buyer refund contract blocks logistics_loss/pilot_deposit/invalid triggers pre-dispatch and post-ship with zero side effects, while normal refunds and admin logistics loss succeed", async () => {
  const h = createHarness();
  await seedCatalog(h.db, { now: h.now, styleOverrides: { craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400) } });
  const buyerId = (await h.buyer("oid_b_pr16a", "auth.login", { phone: "13900160001" })).user._id as string;
  const weaverId = (await h.weaver("oid_w_pr16a", "auth.login", { phone: "13600160001", nickname: "织女16a" })).user._id as string;
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(weaverId), () => true, (u) => ({
    ...u, pool: "mp", funnelStage: "approved", acceptingOrders: true, dailyCapacityMin: 300, weaverNo: "ZJ26161",
  }));

  const preStatuses = ["waiting_dispatch", "offered", "manual_hold"] as const;
  const invalidDirectCases: ReadonlyArray<[unknown, string]> = [
    ["logistics_loss", ERROR_CODES.INVALID_STATE_TRANSITION],
    ["pilot_deposit", ERROR_CODES.VALIDATION_ERROR],
    ["bogus_trigger", ERROR_CODES.VALIDATION_ERROR],
    ["", ERROR_CODES.VALIDATION_ERROR],
    [null, ERROR_CODES.VALIDATION_ERROR],
    [123, ERROR_CODES.VALIDATION_ERROR],
    [Object.create(null), ERROR_CODES.VALIDATION_ERROR],
  ];

  for (const st of preStatuses) {
    const oid = `ord_16a_${st}`;
    const pid = `pkg_16a_${st}`;
    await putMany(h.db, [
      [COLLECTIONS.ORDERS, mkOrder(oid, { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800), paymentId: `pay_${oid}` })],
      [COLLECTIONS.PAYMENTS, mkPayment(oid, { buyerUserId: buyerId, status: "paid", amountFen: asFen(5800) })],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(pid, {
        channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, orderIds: [oid], status: st, version: 1,
        ...(st === "offered" ? { attemptCount: 1 } : {}),
      })],
    ]);

    for (const badRouteTrigger of ["logistics_loss", "pilot_deposit", "bogus_trigger", ""]) {
      const routeErr = await h.buyerErr("oid_b_pr16a", "buyer.requestRefund", {
        orderId: oid, reason: "路由越权试探", trigger: badRouteTrigger,
      }, h.now + 100);
      assert.equal(routeErr.code, ERROR_CODES.VALIDATION_ERROR, `route must reject ${badRouteTrigger} on ${st}`);
    }
    for (const [badVal, expectedCode] of invalidDirectCases) {
      await assert.rejects(
        () => requestMpBuyerRefund(h.db, {
          orderId: oid, buyerUserId: buyerId, reason: "直调绕过试探",
          trigger: badVal as BuyerRefundTrigger, paymentPort: h.ports.payment, logisticsPort: h.ports.logistics, nowUtcMs: h.now + 200,
        }),
        (err: unknown) => err instanceof AppError && err.code === expectedCode,
        `direct service must reject ${typeof badVal === "string" ? badVal : typeof badVal} on ${st}`,
      );
    }

    const ordAfter = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(oid));
    const pkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(pid));
    assert.deepEqual([ordAfter?.status, pkgAfter?.status, pkgAfter?.version], ["paid", st, 1]);
  }

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_16a_ship", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800), paymentId: "pay_ord_16a_ship" })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_16a_ship", { buyerUserId: buyerId, status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_16a_ship", {
      channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaverId, orderIds: ["ord_16a_ship"],
      status: "shipped", shippedAt: h.now - HOUR_MS, version: 1,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_16a_ship", { status: "in_transit", trackingNo: "ZT16A0001", pickedUpAt: h.now - HOUR_MS })],
  ]);

  for (const badRouteTrigger of ["logistics_loss", "pilot_deposit", "bogus_trigger"]) {
    assert.equal(
      (await h.buyerErr("oid_b_pr16a", "buyer.requestRefund", { orderId: "ord_16a_ship", reason: "在途伪造", trigger: badRouteTrigger }, h.now + 300)).code,
      ERROR_CODES.VALIDATION_ERROR,
    );
  }
  for (const [badVal, expectedCode] of invalidDirectCases) {
    await assert.rejects(
      () => requestMpBuyerRefund(h.db, {
        orderId: "ord_16a_ship", buyerUserId: buyerId, reason: "在途直调伪造",
        trigger: badVal as BuyerRefundTrigger, paymentPort: h.ports.payment, logisticsPort: h.ports.logistics, nowUtcMs: h.now + 310,
      }),
      (err: unknown) => err instanceof AppError && err.code === expectedCode,
    );
  }
  const shipOrdAfter = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_16a_ship"));
  const shipPkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_16a_ship"));
  const shipDocAfter = await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_16a_ship"));
  assert.deepEqual([shipOrdAfter?.status, shipPkgAfter?.status, shipPkgAfter?.aftersaleState, shipDocAfter?.status], ["paid", "shipped", undefined, "in_transit"]);
  assert.equal((await h.db.find<RefundDoc>(COLLECTIONS.REFUNDS, () => true)).length, 0);
  assert.equal((await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true)).length, 0);
  assert.equal(h.ports.logs.refunds.length, 0);

  assert.ok(BUYER_REFUND_TRIGGERS.includes("buyer_pre_dispatch") && BUYER_REFUND_TRIGGERS.includes("in_transit_intercept"));
  const preOkRef = await h.buyer<RefundDoc>("oid_b_pr16a", "buyer.requestRefund", {
    orderId: "ord_16a_waiting_dispatch", reason: "拍错了", trigger: "buyer_pre_dispatch",
  }, h.now + 400);
  assert.deepEqual([preOkRef.trigger, preOkRef.status], ["buyer_pre_dispatch", "succeeded"]);
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_16a_waiting_dispatch")))?.status, "refunded");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_16a_waiting_dispatch")))?.status, "cancelled_full");
  assert.equal(h.ports.logs.refunds.length, 1);

  const intOkRef = await h.buyer<Record<string, unknown>>("oid_b_pr16a", "buyer.requestRefund", {
    orderId: "ord_16a_ship", reason: "在途申请拦截", trigger: "in_transit_intercept",
  }, h.now + 500);
  assert.deepEqual([intOkRef.trigger, intOkRef.status, "weaverCraftPolicy" in intOkRef], ["in_transit_intercept", "pending_review", false]);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, intOkRef._id as RefundDoc["_id"]))?.weaverCraftPolicy, "none");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_16a_ship")))?.aftersaleState, "in_transit_intercept");
  assert.equal(h.ports.logs.refunds.length, 1);

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_16a_getter", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800), paymentId: "pay_ord_16a_getter" })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_16a_getter", { buyerUserId: buyerId, status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_16a_getter", {
      channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaverId, orderIds: ["ord_16a_getter"],
      status: "shipped", shippedAt: h.now - HOUR_MS, version: 1,
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_16a_getter", { status: "in_transit", trackingNo: "ZT16A0003", pickedUpAt: h.now - HOUR_MS })],
  ]);
  let getterReads = 0;
  const getterParams = {
    orderId: "ord_16a_getter",
    buyerUserId: buyerId,
    reason: "TOCTOU getter probe",
    paymentPort: h.ports.payment,
    nowUtcMs: h.now + 550,
    get trigger(): BuyerRefundTrigger {
      getterReads += 1;
      return (getterReads === 1 ? "in_transit_intercept" : "logistics_loss") as BuyerRefundTrigger;
    },
  };
  const getterRef = await requestMpBuyerRefund(h.db, getterParams);
  assert.deepEqual([getterReads, getterRef.trigger], [1, "in_transit_intercept"]);
  assert.equal((await h.db.get<RefundDoc>(COLLECTIONS.REFUNDS, getterRef._id))?.trigger, "in_transit_intercept");

  await putMany(h.db, [
    [COLLECTIONS.ORDERS, mkOrder("ord_16a_loss", { buyerUserId: buyerId, status: "paid", totalPaidFen: asFen(5800), paymentId: "pay_ord_16a_loss" })],
    [COLLECTIONS.PAYMENTS, mkPayment("ord_16a_loss", { buyerUserId: buyerId, status: "paid", amountFen: asFen(5800) })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_16a_loss", {
      channel: "mp_wechat", poolTarget: "mp", buyerUserId: buyerId, assignedWeaverId: weaverId, orderIds: ["ord_16a_loss"],
      status: "shipped", shippedAt: h.now - HOUR_MS, version: 1,
      itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(400), craftFeeFen: asFen(2800), yarnPoolAccrualFen: asFen(400), weaverShipShareFen: asFen(300), saleType: "made_to_order" }],
    })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_16a_loss", { status: "in_transit", trackingNo: "ZT16A0002", pickedUpAt: h.now - HOUR_MS })],
  ]);
  const lossRef = await h.admin<RefundDoc>("admin.recordPackageLogisticsLoss", {
    packageId: "pkg_16a_loss", reason: "运营核实中通遗失",
  }, h.now + 600);
  assert.deepEqual([lossRef.trigger, lossRef.status, lossRef.weaverCraftPolicy, lossRef.courierClaimStatus], ["logistics_loss", "succeeded", "keep_paid", "pending"]);
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_16a_loss")))?.status, "lost_compensated");
  assert.equal((await h.db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_16a_loss")))?.status, "lost_or_damaged");
  assert.equal((await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId("ord_16a_loss")))?.status, "refunded");
  assert.equal(h.ports.logs.refunds.length, 2);
  const lossLedgers = await h.db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, (e) => e.eventType === "loss_comp");
  assert.equal(lossLedgers.length, 1);
  assert.equal(lossLedgers[0]!.lines.some((l) => l.accountCode === LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP && l.debitFen === 5800), true);
  const weaverRec = await reconcileWeaverAccount(h.db, weaverId);
  assert.deepEqual([weaverRec.ok, weaverRec.computed.payableBalanceFen, weaverRec.computed.yarnPoolBalanceFen], [true, 2800, 400]);
});

test("PR-07a: single-device and bulk revocation immediately invalidate old JWT/refresh/grace tokens without affecting other devices", async () => {
  const passcode = "WxtzAdmin2026!";
  const h = createHarness({ extra: { adminPasscode: passcode } });
  const devA = await h.admin<{ deviceId: string; token: string; refreshToken: string }>(
    "admin.issueDeviceSession",
    { deviceLabel: "杭州主控机-A", deviceType: "win11_helper", replaceExisting: false },
    h.now,
  );
  const devB = await h.admin<{ deviceId: string; token: string; refreshToken: string }>(
    "admin.issueDeviceSession",
    { deviceLabel: "杭州主控机-B", deviceType: "win11_helper", replaceExisting: false },
    h.now + 1000,
  );
  const devC = await h.admin<{ deviceId: string; token: string; refreshToken: string }>(
    "admin.issueDeviceSession",
    { deviceLabel: "备用插件-C", deviceType: "chrome_ext", replaceExisting: false },
    h.now + 2000,
  );

  const rtA0 = devA.refreshToken;
  const rotA = await h.callOk<{ token: string; refreshToken: string }>(
    "admin.refreshSession",
    { deviceId: devA.deviceId, refreshToken: rtA0 },
    { nowUtcMs: h.now + 3000 },
  );
  const rtA1 = rotA.refreshToken;

  const revSingle = await h.admin<{ revoked: boolean; deviceId: string }>(
    "admin.revokeDeviceSession",
    { deviceId: devA.deviceId },
    h.now + 4000,
  );
  assert.deepEqual(revSingle, { revoked: true, deviceId: devA.deviceId });
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: devA.token, nowUtcMs: h.now + 4100 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.overview", {}, { adminToken: rotA.token, nowUtcMs: h.now + 4100 })).code, ERROR_CODES.FORBIDDEN);
  await assert.rejects(
    () => assertAdminDeviceSessionActive(h.db, devA.deviceId, h.now + 4100),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  assert.equal((await h.callErr("admin.refreshSession", { deviceId: devA.deviceId, refreshToken: rtA1 }, { nowUtcMs: h.now + 4200 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.refreshSession", { deviceId: devA.deviceId, refreshToken: rtA0 }, { nowUtcMs: h.now + 4300 })).code, ERROR_CODES.FORBIDDEN);

  assert.ok(await h.callOk("admin.overview", {}, { adminToken: devB.token, nowUtcMs: h.now + 4400 }));
  assert.ok(await h.callOk("admin.overview", {}, { adminToken: devC.token, nowUtcMs: h.now + 4400 }));
  const rotB = await h.callOk<{ token: string; refreshToken: string }>(
    "admin.refreshSession",
    { deviceId: devB.deviceId, refreshToken: devB.refreshToken },
    { nowUtcMs: h.now + 4500 },
  );
  assert.notEqual(rotB.refreshToken, devB.refreshToken);

  const legacyNoExpId = "dev_legacy0001";
  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}${legacyNoExpId}`,
    value: { sub: "usr_admin_legacy", deviceLabel: "legacy-no-exp", deviceType: "win11_helper", revoked: false, createdAt: h.now - 10_000 },
    updatedAt: h.now - 10_000,
  });
  await assertAdminDeviceSessionActive(h.db, legacyNoExpId, h.now + 5000);

  const revBulk = await h.admin<{ revoked: boolean; revokedCount: number; revokedDeviceIds: string[]; keptDeviceId: string }>(
    "admin.revokeDeviceSession",
    { revokeAll: true, keepDeviceId: devB.deviceId },
    h.now + 5500,
  );
  assert.equal(revBulk.revoked, true);
  assert.equal(revBulk.keptDeviceId, devB.deviceId);
  assert.deepEqual(new Set(revBulk.revokedDeviceIds), new Set([devC.deviceId, legacyNoExpId]));
  assert.equal(revBulk.revokedCount, 2);

  assert.equal((await h.callErr("admin.overview", {}, { adminToken: devC.token, nowUtcMs: h.now + 5600 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.refreshSession", { deviceId: devC.deviceId, refreshToken: devC.refreshToken }, { nowUtcMs: h.now + 5600 })).code, ERROR_CODES.FORBIDDEN);
  await assert.rejects(
    () => assertAdminDeviceSessionActive(h.db, legacyNoExpId, h.now + 5600),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
  );
  assert.ok(await h.callOk("admin.overview", {}, { adminToken: rotB.token, nowUtcMs: h.now + 5700 }));
  const rotB2 = await h.callOk<{ refreshToken: string }>(
    "admin.refreshSession",
    { deviceId: devB.deviceId, refreshToken: rotB.refreshToken },
    { nowUtcMs: h.now + 5800 },
  );
  assert.notEqual(rotB2.refreshToken, rotB.refreshToken);

  const [c1, c2] = await Promise.all([
    h.admin<{ deviceId: string; token: string }>("admin.issueDeviceSession", { deviceLabel: "并发配对机", deviceType: "win11_helper", replaceExisting: true }, h.now + 6000),
    h.admin<{ deviceId: string; token: string }>("admin.issueDeviceSession", { deviceLabel: "并发配对机", deviceType: "win11_helper", replaceExisting: true }, h.now + 6000),
  ]);
  const [r1, r2] = await Promise.all([
    h.call("admin.overview", {}, { adminToken: c1.token, nowUtcMs: h.now + 6100 }),
    h.call("admin.overview", {}, { adminToken: c2.token, nowUtcMs: h.now + 6100 }),
  ]);
  assert.equal([r1.ok, r2.ok].filter(Boolean).length, 1);

  await h.db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: `${ADMIN_DEVICE_SESSION_PREFIX}dev_legacy_indexed_noexp`,
    kind: "admin_device_session",
    value: { sub: "usr_admin_legacy", deviceLabel: "indexed-no-exp", deviceType: "win11_helper", revoked: false, createdAt: h.now + 6200 },
    updatedAt: h.now + 6200,
  });
  const listedNoExp = (await h.admin<Array<{ deviceId: string; active: boolean }>>("admin.listDeviceSessions", {}, h.now + 6300)).find((d) => d.deviceId === "dev_legacy_indexed_noexp");
  assert.equal(listedNoExp?.active, true);
});

test("PR-20a: weaver.* routes project explicit DTO allowlists across nested objects/arrays, preserve authorized fields & signed media URLs, and reject unauthorized callers", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 20, 2, 0, 0) });
  await seedCatalog(h.db, { now: h.now, products: true });

  const encCard = encryptBankCard("6222021234567890456", TEST_BANK_KEY);
  const injectedPii = {
    bankCardEncrypted: encCard.encrypted,
    idCardHash: "sha256_pr20a_secret_idcard",
    antiSelfTokens: ["as1_pr20a_secret_tok"],
    buyerAntiSelfTokens: ["as1_pr20a_buyer_tok"],
    buyerOpenid: "oid_pr20a_secret_buyer",
    weaverOpenid: "oid_pr20a_secret_weaver_leak",
    unionid: "uid_pr20a_secret_union",
    legacyBuyerOpenids: ["oid_pr20a_legacy_b"],
    legacyWeaverOpenids: ["oid_pr20a_legacy_w"],
    legacyUnionids: ["uid_pr20a_legacy_u"],
    poolTier: "priority",
    payoutDraft: { bankCardNo: "6222021234567890456" },
    receiverPhone: "13987654321",
    receiverName: "隐私买家陈某",
    receiverDetail: "隐私小区88栋808室",
    buyerAddress: "上海市徐汇区隐私路88号",
    buyerPhone: "13987654321",
    extraInjectedLeak: "LEAK_SENTINEL_PR20A",
  };
  const secretSentinels = [
    encCard.encrypted,
    "6222021234567890456",
    "sha256_pr20a_secret_idcard",
    "as1_pr20a_secret_tok",
    "as1_pr20a_buyer_tok",
    "oid_pr20a_secret_buyer",
    "oid_pr20a_secret_weaver_leak",
    "uid_pr20a_secret_union",
    "oid_pr20a_legacy_b",
    "oid_pr20a_legacy_w",
    "uid_pr20a_legacy_u",
    "13987654321",
    "隐私买家陈某",
    "隐私小区88栋808室",
    "上海市徐汇区隐私路88号",
    "LEAK_SENTINEL_PR20A",
    "SUP_SECRET_SKU_PR20A",
    "usr_secret_author_pr20a",
    "usr_secret_handler_pr20a",
    "addr_secret_buyer_recv_pr20a",
    "kd_secret_task_pr20a",
  ] as const;
  const forbiddenKeys = new Set([
    "bankCardEncrypted", "idCardHash", "antiSelfTokens", "buyerAntiSelfTokens", "buyerOpenid", "weaverOpenid", "unionid",
    "legacyBuyerOpenids", "legacyWeaverOpenids", "legacyUnionids", "poolTier", "payoutDraft", "savedYarnDraftKeyLeak",
    "receiverPhone", "receiverName", "receiverDetail", "buyerAddress", "buyerPhone", "extraInjectedLeak",
    "supplierId", "supplierSkuCode", "unitCostFen", "materialsCostFen", "poolDebitFen", "materialCostFen", "yarnPoolAccrualFen",
    "weaverShipShareFen", "receiverAddrId", "shippingCostFen", "kuaidi100TaskId", "kuaidi100OrderId", "wxShippingSyncStatus",
    "authorUserId", "copyrightDocId", "imageFileId", "starterKitCostFen", "samplePickupTaskId", "samplePickupOrderId",
    "handlerId", "alertSeverity", "buyerUserId", "mergeKey", "externalOrderIds", "buyerNote",
  ]);
  const assertCleanWeaverDto = (payload: unknown, label: string): void => {
    const raw = JSON.stringify(payload);
    for (const s of secretSentinels) {
      assert.equal(raw.includes(s), false, `${label} leaked sentinel "${s}"`);
    }
    const walk = (node: unknown, p: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach((it, i) => walk(it, `${p}[${i}]`)); return; }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (v !== undefined) {
          assert.equal(forbiddenKeys.has(k), false, `${label} leaked forbidden key "${p}.${k}"`);
        }
        walk(v, `${p}.${k}`);
      }
    };
    walk(payload, "$");
  };

  const wId = asUserId("usr_w_pr20a_1");
  const wOtherId = asUserId("usr_w_pr20a_2");
  const wUnapprovedId = asUserId("usr_w_pr20a_unapproved");
  await putMany(h.db, [
    [COLLECTIONS.USERS, {
      ...mkWeaver(wId, {
        weaverOpenid: "oid_w_pr20a_1",
        buyerOpenid: "oid_pr20a_secret_buyer",
        unionid: "uid_pr20a_secret_union",
        legacyBuyerOpenids: ["oid_pr20a_legacy_b"],
        legacyWeaverOpenids: ["oid_pr20a_legacy_w"],
        legacyUnionids: ["uid_pr20a_legacy_u"],
        poolTier: "priority",
        weaverNo: "ZJ26901",
        realName: "周巧手",
        bankName: "招商银行",
        bankCardEncrypted: encCard.encrypted,
        bankCardLast4: encCard.last4,
        idCardHash: "sha256_pr20a_secret_idcard",
        defaultSendAddrId: "addr_w_pr20a_1",
        stockQuota: { "TZ-SASA-01": 2, "TZ-PHONE-01": 3, "TZ-PASTEL": 1, ...({ bankCardEncrypted: encCard.encrypted, buyerPhone: 13987654321 } as Record<string, unknown>) } as Record<string, number>,
        carrierNoShowCounts: { zhongtong: 1, ...({ buyerOpenid: "oid_pr20a_secret_buyer" } as Record<string, unknown>) } as Record<string, number>,
        savedYarnDraft: { "YARN-WHITE-01": 2, "YARN-PASTEL": 4, "YARN-PHONE-CORD": 1, ...({ buyerPhone: "13987654321", bankCardEncrypted: encCard.encrypted } as Record<string, unknown>) } as Record<string, number>,
      }),
      ...injectedPii,
      weaverOpenid: "oid_w_pr20a_1",
    } as UserDoc],
    [COLLECTIONS.USERS, mkWeaver(wOtherId, { weaverOpenid: "oid_w_pr20a_2", weaverNo: "ZJ26902", phone: "13800002022" })],
    [COLLECTIONS.USERS, mkWeaver(wUnapprovedId, { weaverOpenid: "oid_w_pr20a_unapp", funnelStage: "apply_entry", acceptingOrders: false, weaverNo: undefined, phone: "13800002023" })],
    [COLLECTIONS.USERS, { ...mkWeaver("usr_b_pr20a", { buyerOpenid: "oid_b_pr20a", roles: ["buyer"], funnelStage: "none", acceptingOrders: false, phone: "13987654321" }) }],
    [COLLECTIONS.ADDRESSES, { ...mkAddr("addr_w_pr20a_1", wId, "weaver_send", { contactName: "周巧手", contactPhone: "13800002021", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路 20 号" }), ...injectedPii }],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b_pr20a", "usr_b_pr20a", "buyer_recv", { contactName: "隐私买家陈某", contactPhone: "13987654321", detail: "隐私小区88栋808室" })],
    [COLLECTIONS.CONFIG, { _id: "warehouse", value: { contactName: "天真仓", contactPhone: "13805718899", province: "浙江省", city: "杭州市", district: "余杭区", detail: "良渚仓 1 号", ...injectedPii }, updatedAt: h.now } as SystemConfigDoc],
    [COLLECTIONS.WEAVER_ACCOUNTS, { _id: weaverAccountId(wId), userId: wId, yarnPoolBalanceFen: asFen(5000), payableBalanceFen: asFen(3200), depositFen: asFen(0), version: 1, updatedAt: h.now } as WeaverAccountDoc],
    [COLLECTIONS.YARN_CATALOG, {
      ...mkYarn("YARN-WHITE-01", { supplierId: "SUP_SECRET_01", supplierSkuCode: "SUP_SECRET_SKU_PR20A", unitCostFen: asFen(400), isMaterialPack: true, packItems: [{ yarnCode: asYarnCode("YARN-WHITE-01"), qty: 1, ...injectedPii } as { yarnCode: ReturnType<typeof asYarnCode>; qty: number }] }),
      ...injectedPii,
    } as YarnCatalogDoc],
    [COLLECTIONS.YARN_CLAIMS, {
      _id: asYarnClaimId("ycl_pr20a_disp"), weaverId: wId, weekKey: "2026-W50", sendAddrId: asAddressId("addr_w_pr20a_1"),
      items: [{ yarnCode: asYarnCode("YARN-WHITE-01"), supplierSkuCode: "SUP_SECRET_SKU_PR20A", qty: 3, unitWeightG: 50, unitCostFen: asFen(400), ...injectedPii }],
      totalQty: 3, materialsCostFen: asFen(1200), shippingFeeFen: asFen(250), poolDebitFen: asFen(1500), status: "dispatched", exportBatchId: "BATCH_SECRET", version: 1, createdAt: h.now - DAY_MS,
      ...injectedPii,
    } as YarnClaimDoc],
    [COLLECTIONS.RECRUIT_FUNNEL, {
      ...mkFunnel(wId, { stage: "approved", starterKitStatus: "shipped", starterKitTrackingNo: "ZT_KIT_20A", starterKitCarrier: "zhongtong", starterKitCostFen: asFen(999), samplePickupTaskId: "kd_secret_task_pr20a", samplePickupOrderId: "kd_ord_secret" }),
      ...injectedPii,
    } as RecruitFunnelDoc],
    [COLLECTIONS.PATTERNS, {
      ...mkPattern("pat_sasa_01", "TZ-SASA-01", {
        authorUserId: "usr_secret_author_pr20a", copyrightDocId: "copy_secret_pr20a",
        parts: [{
          partName: "主体",
          steps: [
            { rowNo: 1, text: "环起6短针", stitchCount: 6, imageFileId: "cloud://env/pat/phone_strap_r1.png", ...injectedPii },
            { rowNo: 2, text: "加针", stitchCount: 12, imageUrl: "cloud://env/pat/direct_raw.png", videoId: "CLOUD://env/pat/raw_vid.mp4" },
          ],
          ...injectedPii,
        } as PatternDoc["parts"][number]],
      }),
      ...injectedPii,
    } as PatternDoc],
    [COLLECTIONS.ORDER_PACKAGES, {
      ...mkPkg("pkg_pr20a_head", {
        assignedWeaverId: wId, status: "making", queueSeq: 1, buyerUserId: "usr_b_pr20a", buyerAntiSelfTokens: ["as1_pr20a_buyer_tok"],
        buyerNote: "隐私买家陈某 13987654321", externalOrderIds: ["DY_SECRET_20A"], mergeKey: "mk_secret_20a",
        itemsSnapshot: [{
          skuCode: asSkuCode("TZ-SASA-01"), skuName: "小兔挂件", qty: 1, standardMin: 90,
          yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN-WHITE-01"), consumedG: 20, ...injectedPii } as { yarnCode: ReturnType<typeof asYarnCode>; consumedG: number }],
          materialCostFen: asFen(400), craftFeeFen: asFen(2000), yarnPoolAccrualFen: asFen(500), weaverShipShareFen: asFen(300),
          customSpec: { text: "A", yarnCode: asYarnCode("YARN-WHITE-01"), customCraftBonusFen: asFen(200), ...injectedPii } as OrderPackageDoc["itemsSnapshot"][number]["customSpec"],
          saleType: "made_to_order",
          ...injectedPii,
        }, {
          skuCode: asSkuCode("TZ-SASA-01"), skuName: "无定制款", qty: 1, standardMin: 60,
          yarnBomSnapshot: [], materialCostFen: asFen(200), craftFeeFen: asFen(1000), yarnPoolAccrualFen: asFen(200), weaverShipShareFen: asFen(100),
          customSpec: null as unknown as OrderPackageDoc["itemsSnapshot"][number]["customSpec"],
          saleType: "made_to_order",
        }],
      }),
      ...injectedPii,
    } as OrderPackageDoc],
    [COLLECTIONS.ORDER_PACKAGES, {
      ...mkPkg("pkg_pr20a_ship", {
        channel: "douyin_online", poolTarget: "live", assignedWeaverId: wId, status: "ready_to_ship", bagQrCode: "BAG-PR20A-01",
        buyerUserId: "usr_b_pr20a", buyerAntiSelfTokens: ["as1_pr20a_buyer_tok"], externalOrderIds: ["DY_SECRET_SHIP_20A"],
      }),
      ...injectedPii,
    } as OrderPackageDoc],
    [COLLECTIONS.SHIPMENTS, {
      ...mkShipment("pkg_pr20a_ship", {
        fulfillMode: "douyin_online", status: "pickup_scheduled", trackingNo: "ZT20A998877", carrierCode: "zhongtong",
        receiverAddrId: "addr_secret_buyer_recv_pr20a", kuaidi100TaskId: "kd_secret_task_pr20a", kuaidi100OrderId: "kd_ord_20a",
        shippingCostFen: asFen(450), wxShippingSyncStatus: "pending",
      }),
      ...injectedPii,
    } as ShipmentDoc],
    [COLLECTIONS.TICKETS, {
      _id: asTicketId("tkt_pr20a_1"), userId: wId, role: "weaver", type: "yarn_issue", content: "补发线材测试",
      photoFileIds: ["cloud://env/tkt/1.jpg"], status: "open", handlerId: "usr_secret_handler_pr20a",
      version: 1, createdAt: h.now - 1000, updatedAt: h.now - 1000, ...injectedPii,
    } as TicketDoc],
    [COLLECTIONS.TICKETS, {
      _id: asTicketId("tkt_pr20a_alert"), userId: wId, role: "weaver", type: "order_issue", content: "内部告警：kuaidi100TaskId=kd_secret_task_pr20a",
      photoFileIds: [], status: "open", handlerId: "usr_secret_handler_pr20a", alertSeverity: "warn",
      version: 1, createdAt: h.now - 500, updatedAt: h.now - 500, ...injectedPii,
    } as TicketDoc],
    [COLLECTIONS.BAG_STICKERS, {
      _id: asBagStickerId("stk_BAG-PR20A-SEAL"), code: "BAG-PR20A-SEAL", weaverId: wId, batchId: asBagStickerBatchId("B_20A"), status: "unused", version: 1,
    } as BagStickerDoc],
  ]);

  const mediaResolver = {
    resolveMediaUrls: async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, `https://cdn.wxtz.test/${encodeURIComponent(id)}?sig=ok`])),
  };

  const dash = await h.weaver<Record<string, unknown>>("oid_w_pr20a_1", "weaver.dashboard", {}, h.now + 10);
  assertCleanWeaverDto(dash, "weaver.dashboard");
  assert.deepEqual([(dash.user as Record<string, unknown>).hasBankCard, (dash.user as Record<string, unknown>).bankCardMasked], [true, "**** **** **** 0456"]);
  assert.deepEqual((dash.user as Record<string, unknown>).stockQuota, { "TZ-SASA-01": 2, "TZ-PHONE-01": 3, "TZ-PASTEL": 1 });
  assert.deepEqual((dash.yarnSummary as Record<string, unknown>).savedYarnDraft, { "YARN-WHITE-01": 2, "YARN-PASTEL": 4, "YARN-PHONE-CORD": 1 });
  assert.equal((dash.defaultAddress as Record<string, unknown>).contactName, "周巧手");
  assert.equal(((dash.packages as Array<Record<string, unknown>>).find((p) => p._id === "pkg_pr20a_head")?.itemsSnapshot as Array<Record<string, unknown>>)?.[0]?.skuName, "小兔挂件");

  const patHead = await h.weaver<{ pattern: { parts: Array<{ steps: Array<{ imageUrl?: string; videoId?: string }> }> }; watermarkText: string }>("oid_w_pr20a_1", "weaver.getHeadPattern", { packageId: "pkg_pr20a_head" }, { ...mediaResolver, nowUtcMs: h.now + 20 });
  assertCleanWeaverDto(patHead, "weaver.getHeadPattern");
  assert.match(patHead.pattern.parts[0]!.steps[0]!.imageUrl!, /^https:\/\/cdn\.wxtz\.test\//);
  assert.deepEqual([patHead.pattern.parts[0]!.steps[1]!.imageUrl, patHead.pattern.parts[0]!.steps[1]!.videoId], [undefined, undefined]);
  assert.equal(JSON.stringify(patHead).toLowerCase().includes("cloud://"), false);

  const patSigned = await h.weaver<{ signedUrls: Record<string, string>; pattern: { parts: Array<{ steps: Array<{ imageUrl?: string }> }> } }>("oid_w_pr20a_1", "weaver.getPatternSignedUrl", { packageId: "pkg_pr20a_head" }, { ...mediaResolver, nowUtcMs: h.now + 30 });
  assertCleanWeaverDto(patSigned, "weaver.getPatternSignedUrl");
  assert.match(patSigned.signedUrls["cloud://env/pat/phone_strap_r1.png"]!, /^https:\/\/cdn\.wxtz\.test\//);

  const repTrack = await h.weaver<{ shipment: { trackingNo?: string; status: string }; labelVerifiedAt: number }>("oid_w_pr20a_1", "weaver.reportTrackingNo", { packageId: "pkg_pr20a_ship", trackingNo: "ZT20A998877" }, h.now + 40);
  assertCleanWeaverDto(repTrack, "weaver.reportTrackingNo");
  assert.deepEqual([repTrack.shipment.trackingNo, repTrack.shipment.status], ["ZT20A998877", "pickup_scheduled"]);

  const verWaybill = await h.weaver<{ packageId: string; bagQrCode?: string; shipment: { trackingNo?: string } }>("oid_w_pr20a_1", "weaver.verifyWaybillByTrackingNo", { trackingNo: "ZT20A998877" }, h.now + 50);
  assertCleanWeaverDto(verWaybill, "weaver.verifyWaybillByTrackingNo");
  assert.deepEqual([verWaybill.packageId, verWaybill.bagQrCode, verWaybill.shipment.trackingNo], ["pkg_pr20a_ship", "BAG-PR20A-01", "ZT20A998877"]);

  const accResp = await h.weaver<Record<string, unknown>>("oid_w_pr20a_1", "weaver.setAcceptingOrders", { acceptingOrders: true }, h.now + 60);
  assertCleanWeaverDto(accResp, "weaver.setAcceptingOrders");
  assert.deepEqual([accResp.acceptingOrders, accResp.hasBankCard], [true, true]);

  const savedAddr = await h.weaver<Record<string, unknown>>("oid_w_pr20a_1", "weaver.saveAddress", { addressId: "addr_w_pr20a_1", contactName: "周巧手", contactPhone: "13800002021", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路 22 号", isDefault: true }, h.now + 70);
  assertCleanWeaverDto(savedAddr, "weaver.saveAddress");
  assert.equal(savedAddr.detail, "学院路 22 号");

  const kitResp = await h.weaver<Record<string, unknown>>("oid_w_pr20a_1", "weaver.confirmStarterKitReceived", {}, h.now + 80);
  assertCleanWeaverDto(kitResp, "weaver.confirmStarterKitReceived");
  assert.equal(kitResp.starterKitStatus, "received");

  const recvClaim = await h.weaver<{ status: string; items: Array<{ yarnCode: string; qty: number }> }>("oid_w_pr20a_1", "weaver.confirmYarnReceived", { claimId: "ycl_pr20a_disp" }, h.now + 90);
  assertCleanWeaverDto(recvClaim, "weaver.confirmYarnReceived");
  assert.deepEqual([recvClaim.status, recvClaim.items[0]?.yarnCode, recvClaim.items[0]?.qty], ["received", "YARN-WHITE-01", 3]);

  const newClaim = await h.weaver<{ _id: string; totalQty: number; shippingFeeFen: number; redeemableSkeins: number }>("oid_w_pr20a_1", "weaver.submitYarnClaim", { sendAddrId: "addr_w_pr20a_1", items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }] }, h.now + 100);
  assertCleanWeaverDto(newClaim, "weaver.submitYarnClaim");
  assert.equal(newClaim.totalQty, 3);

  const cancelledClaim = await h.weaver<{ status: string }>("oid_w_pr20a_1", "weaver.cancelYarnClaim", { claimId: newClaim._id }, h.now + 110);
  assertCleanWeaverDto(cancelledClaim, "weaver.cancelYarnClaim");
  assert.equal(cancelledClaim.status, "cancelled");

  const tickets = await h.weaver<Array<{ _id: string; content: string; photoFileIds: string[] }>>("oid_w_pr20a_1", "weaver.myTickets", {}, h.now + 120);
  assertCleanWeaverDto(tickets, "weaver.myTickets");
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0]?.content, "补发线材测试");

  const submittedTkt = await h.weaver<{ _id: string; content: string }>("oid_w_pr20a_1", "weaver.submitTicket", { type: "yarn_issue", content: "新增反馈工单", photoFileIds: ["cloud://env/tkt/2.jpg"] }, h.now + 130);
  assertCleanWeaverDto(submittedTkt, "weaver.submitTicket");
  assert.equal(submittedTkt.content, "新增反馈工单");

  assert.equal((await h.buyerErr("oid_b_pr20a", "weaver.dashboard", {}, h.now + 140)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_pr20a_unapp", "weaver.getHeadPattern", { packageId: "pkg_pr20a_head" }, h.now + 140)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_pr20a_2", "weaver.getHeadPattern", { packageId: "pkg_pr20a_head" }, h.now + 140)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_pr20a_2", "weaver.reportTrackingNo", { packageId: "pkg_pr20a_ship", trackingNo: "ZT20A998877" }, h.now + 140)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_pr20a_2", "weaver.cancelYarnClaim", { claimId: newClaim._id }, h.now + 140)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_pr20a_1", "weaver.saveAddress", { addressId: "addr_b_pr20a", contactName: "越权改买家", contactPhone: "13800002021", province: "浙江省", city: "杭州市", district: "西湖区", detail: "测试路 1 号" }, h.now + 140)).code, ERROR_CODES.FORBIDDEN);
});

test("PR-20a: unified router AppError exit redacts sensitive privacy fields from error details while preserving safe diagnostics", async () => {
  const h = createHarness();
  const enc = encryptBankCard("6222021234567890789", TEST_BANK_KEY);
  const leakyDetails: Record<string, unknown> = {
    bankCardEncrypted: enc.encrypted,
    idCardHash: "sha256_err_detail_idcard",
    antiSelfTokens: ["as1_err_detail_tok"],
    buyerAntiSelfTokens: ["as1_err_buyer_tok"],
    buyerOpenid: "oid_err_buyer_secret",
    weaverOpenid: "oid_err_weaver_secret",
    unionid: "uid_err_secret",
    receiverPhone: "13912349876",
    receiver_detail: "隐私门牌蛇形88号",
    buyerStreet: "隐私街道99号",
    addressLine1: "隐私地址行1",
    telNo1: "0571-88889999",
    bankAccount: "6222021234567890789",
    wxSessionKey: "sess_secret_20a",
    authorization: "Bearer secret_jwt_hdr",
    receiverName: "报错买家隐私名",
    buyerAddress: { detail: "隐私门牌777号", contactPhone: "13912349876" },
    errors: [
      "手机号 13912349876 校验失败",
      "银行卡 6222021234567890789 不合法",
      "命中 as1_abcdef123456",
      "身份证 33010619900101123X 异常",
      "ENC:V1:UPPER:TAG:CT",
      "SCRYPT$deadbeef$0123456789abcdef",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature12345",
      "-----BEGIN PRIVATE KEY-----abc",
      "普通诊断提示",
    ],
    nested: [
      { packageId: "pkg_diag_ok", bankCardNo: "6222021234567890789", rawCipher: enc.encrypted, rawHash: "scrypt$aa$bb" },
      { buyerPhone: "13912349876" },
    ],
    extId: "6900123456789012345",
    blockingPackageIds: ["pkg_blk_1"],
    state: "open",
  };
  Object.defineProperty(leakyDetails, "explodingProp", {
    enumerable: true,
    get() { throw new Error("INTERNAL_DB_CONN_STRING=postgres://root:pw@10.0.0.1"); },
  });
  leakyDetails.selfCycle = leakyDetails;

  const throwLeakyDb = (): DbAdapter => {
    const boom = async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "业务校验失败", leakyDetails); };
    return { get: boom, find: boom, findWhere: boom, insert: boom, put: boom, atomicUpdate: boom, remove: boom, transaction: boom };
  };

  const res = await dispatchCloudAction(
    { db: throwLeakyDb(), ports: h.ports, app: "mp-weaver", openid: "oid_w_err_1", adminJwtSecret: TEST_SECRET, nowUtcMs: T0 },
    "weaver.dashboard",
    {},
  );
  assert.equal(res.ok, false);
  if (!res.ok) {
    const raw = JSON.stringify(res);
    for (const secret of [enc.encrypted, "6222021234567890789", "sha256_err_detail_idcard", "as1_err_detail_tok", "as1_err_buyer_tok", "as1_abcdef123456", "oid_err_buyer_secret", "oid_err_weaver_secret", "uid_err_secret", "13912349876", "33010619900101123X", "报错买家隐私名", "隐私门牌777号", "隐私门牌蛇形88号", "隐私街道99号", "隐私地址行1", "0571-88889999", "sess_secret_20a", "secret_jwt_hdr", "scrypt$aa$bb", "ENC:V1:", "SCRYPT$", "eyJhbGci", "PRIVATE KEY", "INTERNAL_DB_CONN_STRING"]) {
      assert.equal(raw.includes(secret), false, `AppError response leaked "${secret}"`);
    }
    assert.deepEqual(res.details, {
      errors: ["普通诊断提示"],
      nested: [{ packageId: "pkg_diag_ok" }],
      extId: "6900123456789012345",
      blockingPackageIds: ["pkg_blk_1"],
      state: "open",
    });
  }

  const allSensitiveDb = (): DbAdapter => {
    const boom = async () => { throw new AppError(ERROR_CODES.FORBIDDEN, "拒绝访问", { bankCardEncrypted: enc.encrypted, idCardHash: "sha256_only", buyerOpenid: "oid_only" }); };
    return { get: boom, find: boom, findWhere: boom, insert: boom, put: boom, atomicUpdate: boom, remove: boom, transaction: boom };
  };
  const resOnlySensitive = await dispatchCloudAction(
    { db: allSensitiveDb(), ports: h.ports, app: "mp-weaver", openid: "oid_w_err_2", adminJwtSecret: TEST_SECRET, nowUtcMs: T0 },
    "weaver.dashboard",
    {},
  );
  assert.equal(resOnlySensitive.ok, false);
  if (!resOnlySensitive.ok) {
    assert.equal("details" in resOnlySensitive, false, "all-sensitive AppError.details must collapse to omitted details");
  }
});

test("PR-20b: buyer.* routes project explicit DTO allowlists across nested objects/arrays/maps, preserve authorized fields, and reject unauthorized callers", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 20, 4, 0, 0) });
  await seedCatalog(h.db, { now: h.now, products: true });

  const encCard = encryptBankCard("6222021234567890987", TEST_BANK_KEY);
  const wId = asUserId("usr_w_pr20b_1");
  const b1Id = asUserId("usr_b_pr20b_1");
  const b2Id = asUserId("usr_b_pr20b_2");
  const injectedPii = {
    bankCardEncrypted: encCard.encrypted,
    idCardHash: "sha256_pr20b_secret_idcard",
    antiSelfTokens: ["as1_pr20b_secret_tok"],
    buyerAntiSelfTokens: ["as1_pr20b_buyer_tok"],
    buyerOpenid: "oid_pr20b_secret_buyer",
    weaverOpenid: "oid_pr20b_secret_weaver",
    unionid: "uid_pr20b_secret_union",
    preferredWeaverId: wId,
    assignedWeaverId: wId,
    reservedStockWeaverId: wId,
    reservedStockDocId: `stk_${wId}_TZ-SASA-01`,
    weaverId: wId,
    legalEntityId: "sole_prop_secret_20b",
    doudianShopId: "D_SECRET_20B",
    externalOrderId: "DY_SECRET_EXT_20B",
    wxFeeFen: asFen(35),
    rawNotifyAt: h.now - 500,
    weaverCraftPolicy: "keep_as_stock",
    operatorId: "usr_admin_secret_20b",
    restockQcPassed: true,
    returnStationStatus: "received_at_station",
    courierClaimStatus: "pending",
    handlerId: "usr_handler_secret_20b",
    alertSeverity: "critical",
    injectedExtra: "SHOULD_NEVER_SERIALIZE_20B",
  };
  const forbiddenKeys = new Set([
    "bankCardEncrypted", "idCardHash", "antiSelfTokens", "buyerAntiSelfTokens", "buyerOpenid", "weaverOpenid", "unionid",
    "preferredWeaverId", "assignedWeaverId", "reservedStockWeaverId", "reservedStockDocId", "weaverId",
    "legalEntityId", "doudianShopId", "externalOrderId", "wxFeeFen", "rawNotifyAt",
    "weaverCraftPolicy", "operatorId", "restockQcPassed", "returnStationStatus", "returnAdvanceFen", "returnBalanceFen",
    "resaleOrderId", "resalePriceFen", "courierClaimStatus", "courierClaimedFen", "courierClaimRefNo",
    "handlerId", "alertSeverity", "pushClaimedAt", "pushedAt", "injectedExtra",
  ]);
  const forbiddenValues = [
    encCard.encrypted, "sha256_pr20b_secret_idcard", "as1_pr20b_secret_tok", "as1_pr20b_buyer_tok",
    "oid_pr20b_secret_buyer", "oid_pr20b_secret_weaver", "uid_pr20b_secret_union",
    wId, "织女隐私真名林某", "13800009021", "织女隐私门牌99号",
    "他人买家隐私名赵某", "13900009022", "他人买家隐私门牌77号",
    "sole_prop_secret_20b", "D_SECRET_20B", "DY_SECRET_EXT_20B", "usr_admin_secret_20b", "usr_handler_secret_20b",
    "SHOULD_NEVER_SERIALIZE_20B",
  ];
  const assertCleanBuyerDto = (data: unknown, label: string): void => {
    const raw = JSON.stringify(data);
    for (const secret of forbiddenValues) assert.equal(raw.includes(secret), false, `${label} leaked value "${secret}"`);
    const visit = (node: unknown, p: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach((item, idx) => visit(item, `${p}[${idx}]`)); return; }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (v !== undefined) assert.equal(forbiddenKeys.has(k), false, `${label} leaked key "${p}.${k}"`);
        visit(v, `${p}.${k}`);
      }
    };
    visit(data, "$");
  };

  await putMany(h.db, [
    [COLLECTIONS.STYLES, {
      _id: asSkuCode("COOKIE-BEAR-01"), name: "曲奇小熊", riskClass: "core", standardMin: 60, patternId: "pat_cookie_1",
      yarnBom: [], wasteRateBp: 0, extraAccessoryCostFen: asFen(0), materialCostFen: asFen(500),
      yarnPoolAccrualFen: asFen(200), craftFeeFen: asFen(2000), weaverShipShareFen: asFen(0),
      ownerType: "platform", qcOwner: "reviewer_or_admin", royaltyFen: asFen(0), creatorQcFeeFen: asFen(0),
      trafficCommissionBp: 0, requiresEnrollment: false, status: "active",
    }],
    [COLLECTIONS.PRODUCTS, {
      ...injectedPii,
      ...mkProduct("prod_ready_20b", {
        skuCode: "TZ-SASA-01", saleType: "ready_stock", title: "现货小萨萨", sortOrder: 2,
        coverFileIds: ["cloud://env/prod/cover_1.jpg", 123 as unknown as string],
        detailFileIds: ["cloud://env/prod/detail_1.jpg", null as unknown as string],
      }),
    } as ProductDoc],
    [COLLECTIONS.PRODUCTS, {
      ...injectedPii,
      ...mkProduct("prod_tz_token_01_ready", { skuCode: "COOKIE-BEAR-01", saleType: "ready_stock", title: "曲奇信物小熊", sortOrder: 3 }),
    } as ProductDoc],
    [COLLECTIONS.USERS, {
      ...injectedPii,
      ...mkWeaver(wId, {
        weaverOpenid: "oid_w_pr20b_1", weaverNo: "ZJ26801", realName: "织女隐私真名林某", phone: "13800009021",
        cityQuotaKey: "浙江省-杭州市", bankCardEncrypted: encCard.encrypted, idCardHash: "sha256_pr20b_secret_idcard",
      }),
    } as UserDoc],
    [COLLECTIONS.USERS, mkWeaver(b1Id, { buyerOpenid: "oid_b_pr20b_1", roles: ["buyer"], funnelStage: "none", acceptingOrders: false, phone: "13900009021", weaverNo: undefined })],
    [COLLECTIONS.USERS, mkWeaver(b2Id, { buyerOpenid: "oid_b_pr20b_2", roles: ["buyer"], funnelStage: "none", acceptingOrders: false, phone: "13900009022", weaverNo: undefined })],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_w_pr20b_1", wId, "weaver_send", { contactName: "织女隐私真名林某", contactPhone: "13800009021", detail: "织女隐私门牌99号" })],
    [COLLECTIONS.ADDRESSES, { ...injectedPii, ...mkAddr("addr_b1_pr20b", b1Id, "buyer_recv", { contactName: "买家甲", contactPhone: "13900009021", province: "上海市", city: "上海市", district: "徐汇区", detail: "安福路 20 号" }) }],
    [COLLECTIONS.ADDRESSES, mkAddr("addr_b2_pr20b", b2Id, "buyer_recv", { contactName: "他人买家隐私名赵某", contactPhone: "13900009022", detail: "他人买家隐私门牌77号" })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wId, "TZ-SASA-01", { availableQty: 2, oldestCreatedAt: h.now, updatedAt: h.now })],
    [COLLECTIONS.WEAVER_STOCK, mkStock(wId, "COOKIE-BEAR-01", { availableQty: 3, oldestCreatedAt: h.now, updatedAt: h.now })],
    [COLLECTIONS.TICKETS, {
      ...(() => { const { alertSeverity: _omit, ...rest } = injectedPii; return rest; })(),
      _id: asTicketId("tkt_pr20b_1"), userId: b1Id, role: "buyer", type: "after_sale", content: "咨询包装盒",
      photoFileIds: ["cloud://env/b_tkt/1.jpg", 99 as unknown as string], status: "open",
      handlerId: "usr_handler_secret_20b", version: 1, createdAt: h.now - 1000, updatedAt: h.now - 1000,
    } as TicketDoc],
    [COLLECTIONS.TICKETS, {
      ...injectedPii,
      _id: asTicketId("tkt_pr20b_alert"), userId: b1Id, role: "buyer", type: "order_issue", content: "内部告警：kuaidi100TaskId=kd_secret_task_pr20b",
      photoFileIds: [], status: "open",
      handlerId: "usr_handler_secret_20b", alertSeverity: "critical", version: 1, createdAt: h.now - 500, updatedAt: h.now - 500,
    } as TicketDoc],
  ]);

  const origPrepay = h.ports.payment.createJsapiPrepay.bind(h.ports.payment);
  h.ports.payment.createJsapiPrepay = async (req) => {
    const base = await origPrepay(req);
    return {
      prepayId: base.prepayId,
      payParams: {
        ...base.payParams,
        appId: "wx_buyer_app_20b",
        timeStamp: "1798000000",
        nonceStr: "nonce20b",
        signType: "RSA",
        paySign: "BASE64SIG==",
        ...({ buyerOpenid: "oid_pr20b_secret_buyer", bankCardEncrypted: encCard.encrypted, injectedExtra: "SHOULD_NEVER_SERIALIZE_20B" } as Record<string, string>),
      },
      ...({ weaverId: wId, injectedExtra: "SHOULD_NEVER_SERIALIZE_20B" } as Record<string, unknown>),
    };
  };

  const catalog = await h.buyer<{ products: Array<{ _id: string; coverFileIds: string[]; detailFileIds: string[] }>; readyStockBySku: Record<string, number>; sellabilityByProductId: Record<string, { sellable: boolean; availableReadyUnits: number }> }>(
    "oid_b_pr20b_1", "buyer.listCatalog", { includeSellability: true }, h.now + 10,
  );
  assertCleanBuyerDto(catalog, "buyer.listCatalog");
  const readyProd = catalog.products.find((p) => p._id === "prod_ready_20b");
  assert.deepEqual(readyProd?.coverFileIds, ["cloud://env/prod/cover_1.jpg"]);
  assert.deepEqual(readyProd?.detailFileIds, ["cloud://env/prod/detail_1.jpg"]);
  assert.deepEqual([catalog.readyStockBySku["TZ-SASA-01"], catalog.readyStockBySku["COOKIE-BEAR-01"]], [2, 3]);
  assert.deepEqual([catalog.sellabilityByProductId.prod_tz_token_01_ready?.sellable, catalog.sellabilityByProductId.prod_tz_token_01_ready?.availableReadyUnits], [true, 3]);

  const sell = await h.buyer<{ sellable: boolean; availableReadyUnits: number }>(
    "oid_b_pr20b_1", "buyer.checkSellability", { productId: "prod_ready_20b", qty: 1 }, h.now + 20,
  );
  assertCleanBuyerDto(sell, "buyer.checkSellability");
  assert.deepEqual([sell.sellable, sell.availableReadyUnits], [true, 2]);

  const savedAddr = await h.buyer<Record<string, unknown>>(
    "oid_b_pr20b_1", "buyer.saveAddress",
    { addressId: "addr_b1_pr20b", contactName: "买家甲", contactPhone: "13900009021", province: "上海市", city: "上海市", district: "徐汇区", detail: "安福路 21 号", isDefault: true },
    h.now + 30,
  );
  assertCleanBuyerDto(savedAddr, "buyer.saveAddress");
  assert.equal(savedAddr.detail, "安福路 21 号");

  const created = await h.buyer<{ order: Record<string, unknown>; payment: Record<string, unknown>; prepay: { prepayId: string; payParams: Record<string, string> }; reused: boolean }>(
    "oid_b_pr20b_1", "buyer.createOrder",
    { productId: "prod_ready_20b", receiverAddrId: "addr_b1_pr20b", qty: 1, preferredWeaverShortCode: "ZJ26801", idempotencyKey: "idem_20b_1" },
    h.now + 40,
  );
  assertCleanBuyerDto(created, "buyer.createOrder");
  assert.deepEqual([created.order.preferredWeaverShortCode, created.order.status, created.payment.status, created.reused], ["ZJ26801", "unpaid", "init", false]);
  assert.deepEqual(Object.keys(created.prepay.payParams).sort(), ["appId", "nonceStr", "package", "paySign", "signType", "timeStamp"]);
  const reused = await h.buyer<{ order: Record<string, unknown>; payment: Record<string, unknown>; prepay: { prepayId: string; payParams: Record<string, string> }; reused: boolean }>(
    "oid_b_pr20b_1", "buyer.createOrder",
    { productId: "prod_ready_20b", receiverAddrId: "addr_b1_pr20b", qty: 1, preferredWeaverShortCode: "ZJ26801", idempotencyKey: "idem_20b_1" },
    h.now + 50,
  );
  assertCleanBuyerDto(reused, "buyer.createOrder(reused)");
  assert.equal(reused.reused, true);

  const createdDbOrd = await h.db.get<OrderDoc>(COLLECTIONS.ORDERS, asOrderId(String(created.order._id)));
  assert.ok(createdDbOrd?.reservedStockDocId && createdDbOrd.preferredWeaverId === wId, "DB order must hold real reservedStockDocId and preferredWeaverId for projection test");

  const { reservedStockDocId: _omitStockRefForPaidSeed, ...injectedPaidOrderPii } = injectedPii;
  const shippedOrdId = asOrderId("ord_pr20b_shipped");
  const shippedPkgId = asPackageId("pkg_pr20b_shipped");
  const refundOrdId = asOrderId("ord_pr20b_ref");
  const refundPkgId = asPackageId("pkg_pr20b_ref");
  await putMany(h.db, [
    [COLLECTIONS.ORDERS, { ...injectedPaidOrderPii, ...mkOrder(shippedOrdId, { buyerUserId: b1Id, receiverAddrId: asAddressId("addr_b1_pr20b"), productId: asProductId("prod_mto_01"), status: "paid", preferredWeaverId: wId, preferredWeaverShortCode: "ZJ26801", legalEntityId: "sole_prop_secret_20b", doudianShopId: "D_SECRET_20B", externalOrderId: "DY_SECRET_EXT_20B" }) } as OrderDoc],
    [COLLECTIONS.ORDER_PACKAGES, {
      ...injectedPaidOrderPii,
      ...mkPkg(shippedPkgId, {
        channel: "mp_wechat", poolTarget: "mp", buyerUserId: b1Id, assignedWeaverId: wId, orderIds: [shippedOrdId],
        status: "shipped", shippedAt: h.now - HOUR_MS, bagQrCode: "ZJ26801-B261220-001",
        itemsSnapshot: [{ ...injectedPii, ...mkPkg(shippedPkgId).itemsSnapshot[0]!, skuName: "小萨萨" } as OrderPackageDoc["itemsSnapshot"][number]],
      }),
    } as OrderPackageDoc],
    [COLLECTIONS.SHIPMENTS, { ...injectedPii, ...mkShipment(shippedPkgId, { status: "in_transit", trackingNo: "ZT20B0001", carrierCode: "zhongtong", pickedUpAt: h.now - HOUR_MS }) } as ShipmentDoc],
    [COLLECTIONS.BAG_STICKERS, { ...injectedPii, _id: asBagStickerId("stk_ZJ26801-B261220-001"), code: "ZJ26801-B261220-001", weaverId: wId, batchId: asBagStickerBatchId("B_20B"), status: "bound", boundPackageId: shippedPkgId, version: 1 } as BagStickerDoc],
    [COLLECTIONS.ORDERS, { ...injectedPaidOrderPii, ...mkOrder(refundOrdId, { buyerUserId: b1Id, status: "paid", totalPaidFen: asFen(5800), paymentId: "pay_ord_pr20b_ref", legalEntityId: "sole_prop_secret_20b" }) } as OrderDoc],
    [COLLECTIONS.PAYMENTS, { ...injectedPii, ...mkPayment(refundOrdId, { buyerUserId: b1Id, status: "paid", amountFen: asFen(5800), wxFeeFen: asFen(35), rawNotifyAt: h.now - 100 }) }],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg(refundPkgId, { channel: "mp_wechat", poolTarget: "mp", buyerUserId: b1Id, assignedWeaverId: wId, orderIds: [refundOrdId], status: "shipped", shippedAt: h.now - HOUR_MS })],
    [COLLECTIONS.SHIPMENTS, mkShipment(refundPkgId, { status: "in_transit", trackingNo: "ZT20B0002", pickedUpAt: h.now - HOUR_MS })],
  ]);

  const refRes = await h.buyer<Record<string, unknown>>(
    "oid_b_pr20b_1", "buyer.requestRefund", { orderId: refundOrdId, reason: "在途申请拦截", trigger: "in_transit_intercept" }, h.now + 60,
  );
  assertCleanBuyerDto(refRes, "buyer.requestRefund");
  assert.deepEqual([refRes.orderId, refRes.trigger, refRes.status, "version" in refRes], [refundOrdId, "in_transit_intercept", "pending_review", false]);

  const ordersRes = await h.buyer<{ orders: Array<Record<string, unknown>>; defaultAddress: Record<string, unknown> | null }>(
    "oid_b_pr20b_1", "buyer.listOrders", { limit: 20 }, h.now + 70,
  );
  assertCleanBuyerDto(ordersRes, "buyer.listOrders");
  assert.equal(ordersRes.defaultAddress?._id, "addr_b1_pr20b");
  const shippedItem = ordersRes.orders.find((it) => (it.order as Record<string, unknown>)._id === shippedOrdId);
  assert.deepEqual([shippedItem?.weaverProvince, shippedItem?.weaverShortCode, shippedItem?.weaverDisplayLabel, shippedItem?.trackingNo], ["浙江", "ZJ26801", "浙江 · ZJ26801", "ZT20B0001"]);
  const refundedItem = ordersRes.orders.find((it) => (it.order as Record<string, unknown>)._id === refundOrdId);
  assert.equal((refundedItem?.latestRefund as Record<string, unknown>)?.status, "pending_review");

  const receipt = await h.buyer<Record<string, unknown>>(
    "oid_b_pr20b_1", "buyer.confirmReceipt", { packageId: shippedPkgId }, h.now + 80,
  );
  assertCleanBuyerDto(receipt, "buyer.confirmReceipt");
  assert.deepEqual([receipt.packageId, receipt.packageStatus, receipt.fulfilledOrders], [shippedPkgId, "signed", 1]);

  const passport = await h.buyer<{ bagQrCode: string; weaverProvince: string; weaverShortCode: string; items: Array<Record<string, unknown>>; canRepeatOrder: boolean }>(
    "oid_b_pr20b_1", "buyer.claimPassport", { bagQrCode: "ZJ26801-B261220-001" }, h.now + 90,
  );
  assertCleanBuyerDto(passport, "buyer.claimPassport");
  assert.deepEqual([passport.bagQrCode, passport.weaverProvince, passport.weaverShortCode, passport.canRepeatOrder, passport.items.length], ["ZJ26801-B261220-001", "浙江", "ZJ26801", true, 1]);

  await h.db.put(COLLECTIONS.NOTIFICATIONS, {
    ...injectedPii,
    _id: asNotificationId(`ntf_restock_${b1Id}_TZ-SASA-01`), userId: b1Id, channel: "restock_watch", scene: "restock_reminder",
    skuCode: asSkuCode("TZ-SASA-01"), status: "watching", payload: { productId: "prod_ready_20b", title: "现货小萨萨", ...injectedPii },
    createdAt: h.now - 500, updatedAt: h.now - 500,
  } as NotificationDoc);
  const restock = await h.buyer<Record<string, unknown>>(
    "oid_b_pr20b_1", "buyer.subscribeRestock", { productId: "prod_ready_20b" }, h.now + 100,
  );
  assertCleanBuyerDto(restock, "buyer.subscribeRestock");
  assert.deepEqual([restock.status, "userId" in restock, (restock.payload as Record<string, unknown>)?.productId], ["watching", false, "prod_ready_20b"]);

  const myTickets = await h.buyer<Array<Record<string, unknown>>>("oid_b_pr20b_1", "buyer.myTickets", {}, h.now + 110);
  assertCleanBuyerDto(myTickets, "buyer.myTickets");
  const seededTkt = myTickets.find((t) => t._id === "tkt_pr20b_1");
  assert.ok(seededTkt, "seeded buyer ticket must be present");
  assert.equal(myTickets.some((t) => t._id === "tkt_pr20b_alert"), false, "internal alertSeverity ticket must be excluded from buyer.myTickets");
  assert.deepEqual([seededTkt.content, "userId" in seededTkt, "role" in seededTkt, seededTkt.photoFileIds], ["咨询包装盒", false, false, ["cloud://env/b_tkt/1.jpg"]]);
  const newTicket = await h.buyer<Record<string, unknown>>(
    "oid_b_pr20b_1", "buyer.submitTicket", { type: "after_sale", content: "新增买家工单", photoFileIds: ["cloud://env/b_tkt/2.jpg"] }, h.now + 120,
  );
  assertCleanBuyerDto(newTicket, "buyer.submitTicket");
  assert.deepEqual([newTicket.content, "userId" in newTicket, "role" in newTicket], ["新增买家工单", false, false]);

  assert.equal((await h.weaverErr("oid_w_pr20b_1", "buyer.listOrders", {}, h.now + 130)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_pr20b_2", "buyer.saveAddress", { addressId: "addr_b1_pr20b", contactName: "越权", contactPhone: "13900009022", province: "上海市", city: "上海市", district: "徐汇区", detail: "越权路" }, h.now + 130)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_pr20b_2", "buyer.createOrder", { productId: "prod_ready_20b", receiverAddrId: "addr_b1_pr20b", qty: 1 }, h.now + 130)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_pr20b_2", "buyer.confirmReceipt", { packageId: shippedPkgId }, h.now + 130)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_pr20b_2", "buyer.requestRefund", { orderId: shippedOrdId, reason: "越权退款" }, h.now + 130)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.buyerErr("oid_b_pr20b_2", "buyer.claimPassport", { bagQrCode: "ZJ26801-B261220-001" }, h.now + 130)).code, ERROR_CODES.FORBIDDEN);

  const leakyBuyerDb = (): DbAdapter => {
    const boom = async () => {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "买家错误脱敏", {
        orderId: "ord_ok_20b", weaverId: wId, weaver: { _id: wId, realName: "织女隐私真名林某" },
        stockDocId: `stk_${wId}_TZ-SASA-01`, reservedStockDocId: `stk_${wId}_TZ-SASA-01`, assignedWeaverId: wId,
        preferredWeaverId: wId, reservedStockWeaverId: wId, weaverCraftPolicy: "keep_as_stock", craftFeeFen: 2000,
        wxFeeFen: 35, rawNotifyAt: h.now, legalEntityId: "sole_prop_secret_20b", doudianShopId: "D_SECRET_20B",
        externalOrderId: "DY_SECRET_EXT_20B", operatorId: "usr_admin_secret_20b", handlerId: "usr_handler_secret_20b",
        returnAdvanceFen: 1000, returnStationStatus: "received_at_station", courierClaimStatus: "pending",
        alertSeverity: "critical", contact: 13800009021, rawCloudUri: "cloud://env-prod/private/p.png",
        bankCardEncrypted: encCard.encrypted,
      });
    };
    return { get: boom, find: boom, findWhere: boom, insert: boom, put: boom, atomicUpdate: boom, remove: boom, transaction: boom };
  };
  const errRes = await dispatchCloudAction({ db: leakyBuyerDb(), ports: h.ports, app: "mp-buyer", openid: "oid_b_pr20b_1", adminJwtSecret: TEST_SECRET, nowUtcMs: h.now + 140 }, "buyer.listCatalog", {});
  assert.equal(errRes.ok, false);
  if (!errRes.ok) {
    assertCleanBuyerDto(errRes, "buyer.listCatalog(error)");
    assert.deepEqual(errRes.details, { orderId: "ord_ok_20b" });
  }
});

test("PR-20c: reviewer.* routes project explicit DTO allowlists, preserve signed media URLs & double-blind isolation, and reject unauthorized/self-review callers", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 21, 4, 0, 0) });
  await seedCatalog(h.db, { now: h.now });

  const encCard = encryptBankCard("6222021234567890321", TEST_BANK_KEY);
  const w1Id = asUserId("usr_w_pr20c_1");
  const w2Id = asUserId("usr_w_pr20c_2");
  const injectedPii = {
    passwordHash: "scrypt$deadbeef$0123456789abcdef",
    bankCardEncrypted: encCard.encrypted,
    idCardHash: "sha256_pr20c_secret_idcard",
    antiSelfTokens: ["as1_pr20c_secret_tok"],
    buyerOpenid: "oid_pr20c_secret_buyer",
    weaverOpenid: "oid_pr20c_secret_weaver",
    unionid: "uid_pr20c_secret_union",
    receiverPhone: "13900009031",
    receiverDetail: "买家隐私门牌20C",
    injectedExtra: "SHOULD_NEVER_SERIALIZE_20C",
  };
  const forbiddenKeys = new Set([
    "passwordHash", "boundUserId", "tokenVersion", "weaverId", "finalDecisionBy", "exifMeta", "imageHashes",
    "duplicateFlag", "isCalibrationSample", "isPublicStandard", "requiredVotes", "voteCount", "avgScore",
    "scoreSpread", "slaAlertedAt", "claimedBy", "claimedAt", "claimExpireAt", "version",
    "bankCardEncrypted", "idCardHash", "antiSelfTokens", "buyerOpenid", "weaverOpenid", "unionid",
    "receiverPhone", "receiverDetail", "injectedExtra",
  ]);
  const forbiddenValues = [
    encCard.encrypted, "sha256_pr20c_secret_idcard", "as1_pr20c_secret_tok", "oid_pr20c_secret_buyer",
    "oid_pr20c_secret_weaver", "uid_pr20c_secret_union", "13900009031", "买家隐私门牌20C",
    w1Id, w2Id, "盲审织女真名陈某", "EXIF_GPS_120E_SECRET", "phash_secret_20c_1", "usr_admin_arb_20c",
    "revacc_other_claim_20c", "SHOULD_NEVER_SERIALIZE_20C",
  ];
  const assertCleanReviewerDto = (data: unknown, label: string): void => {
    const raw = JSON.stringify(data);
    for (const secret of forbiddenValues) assert.equal(raw.includes(secret), false, `${label} leaked value "${secret}"`);
    const visit = (node: unknown, p: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach((item, idx) => visit(item, `${p}[${idx}]`)); return; }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (v !== undefined) assert.equal(forbiddenKeys.has(k), false, `${label} leaked key "${p}.${k}"`);
        visit(v, `${p}.${k}`);
      }
    };
    visit(data, "$");
  };

  await putMany(h.db, [
    [COLLECTIONS.USERS, mkWeaver(w1Id, { weaverOpenid: "oid_w_pr20c_1", realName: "盲审织女真名陈某", weaverNo: "ZJ26901" })],
    [COLLECTIONS.USERS, mkWeaver(w2Id, { weaverOpenid: "oid_w_pr20c_2", weaverNo: "ZJ26902" })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_pr20c_1", { assignedWeaverId: w1Id, status: "photo_review" })],
  ]);

  const revCreated = await h.admin<{ _id: string }>("admin.upsertReviewer", {
    username: "rev_pr20c_01", displayName: "盲审员20C", password: "Rev20cPassword!", boundUserId: w2Id,
  }, h.now + 10);
  const rawRevDoc = await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, asReviewerAccountId(revCreated._id));
  await h.db.put(COLLECTIONS.REVIEWERS, { ...rawRevDoc!, ...injectedPii, passwordHash: rawRevDoc!.passwordHash, tokenVersion: 3, boundUserId: w2Id });

  const leakyPhotoSlots = {
    frontOnScaleCard: "cloud://env/qc_20c_front.jpg",
    sidePlumpness: "CLOUD://env/qc_20c_side.jpg",
    weaverId: w1Id,
    exifMeta: { gps: "EXIF_GPS_120E_SECRET" },
    injectedExtra: "SHOULD_NEVER_SERIALIZE_20C",
  } as unknown as { frontOnScaleCard: string; sidePlumpness: string };
  await putMany(h.db, [
    [COLLECTIONS.PHOTO_REVIEWS, {
      ...injectedPii,
      ...mkReview("rev_pr20c_qc", {
        scene: "shipment_qc", targetId: "pkg_pr20c_1", weaverId: w1Id, skuCode: "TZ-SASA-01",
        itemsSummary: "小萨萨 × 1", customEmbroideryText: "AB",
        photoSlots: leakyPhotoSlots,
        photoFileIds: ["cloud://env/qc_20c_front.jpg", "CLOUD://env/qc_20c_side.jpg", 99 as unknown as string, null as unknown as string],
        imageHashes: ["phash_secret_20c_1"], duplicateFlag: false, isCalibrationSample: true, isPublicStandard: true,
        exifMeta: { cameraOwner: "EXIF_GPS_120E_SECRET" }, slaAlertedAt: h.now - 100, avgScore: 95, scoreSpread: 2,
        claimedBy: "revacc_other_claim_20c", claimedAt: h.now - 50, claimExpireAt: h.now + 50, finalDecisionBy: "usr_admin_arb_20c",
        createdAt: h.now + 1, slaDeadlineAt: h.now + 2 * HOUR_MS,
      }),
    }],
    [COLLECTIONS.PHOTO_REVIEWS, {
      ...injectedPii,
      ...mkReview("rev_pr20c_funnel", {
        scene: "funnel_portfolio", targetId: `funnel_${w1Id}`, weaverId: w1Id, skuCode: "TZ-SASA-01",
        photoSlots: undefined,
        photoFileIds: ["cloud://env/port_20c_1.jpg", "toString", 123 as unknown as string],
        exifMeta: { cameraOwner: "EXIF_GPS_120E_SECRET" },
        createdAt: h.now + 2, slaDeadlineAt: h.now + 2 * HOUR_MS,
      }),
    }],
    [COLLECTIONS.PHOTO_REVIEWS, {
      ...injectedPii,
      ...mkReview("rev_pr20c_stk", {
        scene: "shipment_qc", targetId: `stock_${w1Id}_TZ-SASA-01`, weaverId: w1Id, skuCode: "TZ-SASA-01",
        itemsSummary: { weaverId: w1Id, bankCardEncrypted: encCard.encrypted } as unknown as string,
        customEmbroideryText: encCard.encrypted,
        photoSlots: { frontOnScaleCard: "cloud://env/qc_20c_front.jpg", sidePlumpness: "" },
        photoFileIds: ["cloud://env/qc_20c_front.jpg", "javascript:alert(1)", "   ", encCard.encrypted, "__proto__"],
        createdAt: h.now + 3, slaDeadlineAt: h.now + 2 * HOUR_MS,
      }),
    }],
    [COLLECTIONS.PHOTO_REVIEWS, mkReview("rev_pr20c_self_bound", {
      scene: "shipment_qc", targetId: "pkg_pr20c_self", weaverId: w2Id, skuCode: "TZ-SASA-01",
      createdAt: h.now + 4, slaDeadlineAt: h.now + 2 * HOUR_MS,
    })],
    [COLLECTIONS.REVIEW_DECISIONS, {
      ...injectedPii,
      _id: "rdec_pr20c_seed", reviewId: "rev_pr20c_old", reviewerId: revCreated._id, reviewerName: "盲审员20C",
      skuCode: "TZ-SASA-01", verdict: "reject", partTags: ["收口线头", 42 as unknown as string], dwellMs: 3200,
      weaverId: w1Id, createdAt: h.now - 1000,
    }],
  ]);

  const batchMedia = {
    resolveMediaUrls: async (ids: readonly string[]) =>
      Object.fromEntries(ids.filter((id) => /^cloud:\/\//i.test(id)).map((id) => [id, `https://cdn.wxtz.test/signed/${encodeURIComponent(id)}?sig=20c`])),
  };
  const singleMedia = {
    resolveMediaUrl: async (fid: string) => `https://cdn.wxtz.test/single/${encodeURIComponent(fid)}?sig=20c`,
  };

  const login = await h.weaver<{ token: string; expiresAt: number; reviewer: Record<string, unknown> }>(
    "oid_rev_staff_20c", "reviewer.login", { username: "rev_pr20c_01", password: "Rev20cPassword!" }, h.now + 20,
  );
  assertCleanReviewerDto(login, "reviewer.login");
  assert.deepEqual([login.reviewer._id, login.reviewer.username, login.reviewer.displayName], [revCreated._id, "rev_pr20c_01", "盲审员20C"]);

  const pending = await h.reviewer<{ reviewer: Record<string, unknown>; stats: Record<string, number>; pendingReviews: Array<{ _id: string; itemsSummary?: string; customEmbroideryText?: string; photoFileIds: string[]; photoSlots?: { frontOnScaleCard: string; sidePlumpness: string } }> }>(
    "oid_rev_staff_20c", login.token, "reviewer.listPending", { limit: 20 }, { ...batchMedia, nowUtcMs: h.now + 30 },
  );
  assertCleanReviewerDto(pending, "reviewer.listPending");
  assert.deepEqual(pending.pendingReviews.map((r) => r._id), ["rev_pr20c_qc", "rev_pr20c_funnel", "rev_pr20c_stk"]);
  assert.equal(pending.stats.pendingCount, 3);
  const qcItem = pending.pendingReviews[0]!;
  assert.deepEqual([qcItem.itemsSummary, qcItem.customEmbroideryText], ["小萨萨 × 1", "AB"]);
  assert.match(qcItem.photoSlots!.frontOnScaleCard, /^https:\/\/cdn\.wxtz\.test\/signed\/cloud/);
  assert.match(qcItem.photoSlots!.sidePlumpness, /^https:\/\/cdn\.wxtz\.test\/signed\/CLOUD/);
  assert.equal(qcItem.photoFileIds.length, 2);
  assert.deepEqual(pending.pendingReviews[1]!.photoFileIds, [`https://cdn.wxtz.test/signed/${encodeURIComponent("cloud://env/port_20c_1.jpg")}?sig=20c`, "toString"]);

  const pendingNoResolver = await h.reviewer<{ pendingReviews: Array<{ _id: string; photoSlots?: Record<string, unknown>; photoFileIds: string[] }> }>(
    "oid_rev_staff_20c", login.token, "reviewer.listPending", { limit: 20 }, h.now + 35,
  );
  assertCleanReviewerDto(pendingNoResolver, "reviewer.listPending(noResolver)");
  assert.deepEqual(Object.keys(pendingNoResolver.pendingReviews[0]!.photoSlots!).sort(), ["frontOnScaleCard", "sidePlumpness"]);

  const qcCard = await h.reviewer<{ _id: string; targetId: string; status: string; skuName?: string; itemsSummary?: string; customEmbroideryText?: string; photoSlots?: { frontOnScaleCard: string; sidePlumpness: string }; photoFileIds: string[] }>(
    "oid_rev_staff_20c", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_qc" }, { ...singleMedia, nowUtcMs: h.now + 40 },
  );
  assertCleanReviewerDto(qcCard, "reviewer.getCard(shipment_qc)");
  assert.deepEqual([qcCard._id, qcCard.targetId, qcCard.status, qcCard.itemsSummary, qcCard.customEmbroideryText], ["rev_pr20c_qc", "pkg_pr20c_1", "pending", "小萨萨 × 1", "AB"]);
  assert.match(qcCard.photoSlots!.frontOnScaleCard, /^https:\/\/cdn\.wxtz\.test\/single\/cloud/);
  assert.match(qcCard.photoSlots!.sidePlumpness, /^https:\/\/cdn\.wxtz\.test\/single\/CLOUD/);

  const funnelCard = await h.reviewer<{ _id: string; targetId: string; photoFileIds: string[] }>(
    "oid_rev_staff_20c", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_funnel" }, { ...batchMedia, nowUtcMs: h.now + 45 },
  );
  assertCleanReviewerDto(funnelCard, "reviewer.getCard(funnel_portfolio)");
  assert.equal(funnelCard.targetId, "funnel_redacted");
  assert.match(funnelCard.photoFileIds[0]!, /^https:\/\/cdn\.wxtz\.test\/signed\/cloud/);

  const stkCard = await h.reviewer<{ _id: string; targetId: string; itemsSummary?: unknown; customEmbroideryText?: unknown; photoSlots?: unknown; photoFileIds: string[] }>(
    "oid_rev_staff_20c", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_stk" }, { ...batchMedia, nowUtcMs: h.now + 48 },
  );
  assertCleanReviewerDto(stkCard, "reviewer.getCard(stk_redacted)");
  assert.deepEqual([stkCard.targetId, stkCard.itemsSummary, stkCard.customEmbroideryText, stkCard.photoSlots], ["funnel_redacted", undefined, undefined, undefined]);
  assert.equal(stkCard.photoFileIds.length, 1);
  assert.match(stkCard.photoFileIds[0]!, /^https:\/\/cdn\.wxtz\.test\/signed\/cloud/);

  let toctouReads = 0;
  const toctouMedia = {
    resolveMediaUrls: async () => {
      const m: Record<string, string> = {};
      Object.defineProperty(m, "cloud://env/qc_20c_front.jpg", {
        enumerable: true,
        get: () => (++toctouReads === 1 ? "https://cdn.wxtz.test/once.jpg" : ({ weaverId: w1Id } as unknown as string)),
      });
      return m;
    },
  };
  const toctouCard = await h.reviewer<{ photoFileIds: string[]; photoSlots?: unknown }>(
    "oid_rev_staff_20c", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_qc" }, { ...toctouMedia, nowUtcMs: h.now + 49 },
  );
  assertCleanReviewerDto(toctouCard, "reviewer.getCard(toctou_and_failed_cloud)");
  assert.deepEqual(toctouCard.photoFileIds, ["https://cdn.wxtz.test/once.jpg"]);
  assert.equal(toctouCard.photoSlots, undefined);
  assert.equal(JSON.stringify(toctouCard).toLowerCase().includes("cloud://"), false);

  const nullMapCard = await h.reviewer<{ photoFileIds: string[]; photoSlots?: unknown }>(
    "oid_rev_staff_20c", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_qc" },
    { resolveMediaUrls: async () => null as unknown as Record<string, string>, nowUtcMs: h.now + 50 },
  );
  assertCleanReviewerDto(nullMapCard, "reviewer.getCard(null_urlMap)");
  assert.deepEqual([nullMapCard.photoFileIds, nullMapCard.photoSlots], [[], undefined]);

  assert.equal((await h.reviewerErr("oid_rev_staff_20c", login.token, "reviewer.listPending", { limit: 0 }, h.now + 51)).code, ERROR_CODES.VALIDATION_ERROR);

  const decide = await h.reviewer<Record<string, unknown>>(
    "oid_rev_staff_20c", login.token, "reviewer.decide", { reviewId: "rev_pr20c_qc", verdict: "exquisite", dwellMs: 2500 }, h.now + 60,
  );
  assertCleanReviewerDto(decide, "reviewer.decide");
  assert.deepEqual(Object.keys(decide).sort(), ["decisionId", "reviewStatus", "verdict"]);
  assert.deepEqual([decide.reviewStatus, decide.verdict], ["approved", "exquisite"]);

  const history = await h.reviewer<{ reviewer: Record<string, unknown>; stats: Record<string, number>; decisions: Array<{ _id: string; partTags: string[] }> }>(
    "oid_rev_staff_20c", login.token, "reviewer.listHistory", { limit: 20 }, h.now + 70,
  );
  assertCleanReviewerDto(history, "reviewer.listHistory");
  assert.deepEqual([history.stats.totalDone, history.stats.exquisiteCount, history.decisions.length], [1, 1, 2]);
  const seedDec = history.decisions.find((d) => d._id === "rdec_pr20c_seed");
  assert.deepEqual(seedDec?.partTags, ["收口线头"]);

  assert.equal((await h.buyerErr("oid_b_pr20c", "reviewer.login", { username: "rev_pr20c_01", password: "Rev20cPassword!" }, h.now + 80)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_rev_staff_20c", h.adminToken, "reviewer.listPending", {}, h.now + 80)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_rev_staff_20c", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_self_bound" }, h.now + 80)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_w_pr20c_1", login.token, "reviewer.getCard", { reviewId: "rev_pr20c_funnel" }, h.now + 80)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.reviewerErr("oid_w_pr20c_1", login.token, "reviewer.decide", { reviewId: "rev_pr20c_funnel", verdict: "pass", dwellMs: 2500 }, h.now + 80)).code, ERROR_CODES.FORBIDDEN);

  const leakyRevDb = (): DbAdapter => {
    const boom = async () => {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "盲审错误脱敏", {
        reviewId: "rev_diag_ok_20c", weaverId: w1Id, targetWeaverId: w1Id, callerWeaverUserId: w2Id, weaverNo: "ZJ26901",
        boundUserId: w2Id, exifMeta: { gps: "EXIF_GPS_120E_SECRET" }, exif: { gps: "EXIF_GPS_120E_SECRET" },
        finalDecisionBy: "usr_admin_arb_20c", imageHashes: ["phash_secret_20c_1"], claimedBy: "revacc_other_claim_20c",
        claimedAt: h.now, claimExpireAt: h.now + 100, duplicateFlag: true, isCalibrationSample: true, isPublicStandard: true,
        slaAlertedAt: h.now, avgScore: 95, scoreSpread: 2, targetId: `funnel_${w1Id}`,
        passwordHash: "scrypt$aa$bb", tokenVersion: 3, bankCardEncrypted: encCard.encrypted, rawUri: "cloud://env/raw.jpg",
      });
    };
    return { get: boom, find: boom, findWhere: boom, insert: boom, put: boom, atomicUpdate: boom, remove: boom, transaction: boom };
  };
  const errRes = await dispatchCloudAction(
    { db: leakyRevDb(), ports: h.ports, app: "mp-weaver", openid: "oid_rev_staff_20c", reviewerToken: login.token, adminJwtSecret: TEST_SECRET, nowUtcMs: h.now + 90 },
    "reviewer.login",
    { username: "rev_pr20c_01", password: "Rev20cPassword!" },
  );
  assert.equal(errRes.ok, false);
  if (!errRes.ok) {
    assertCleanReviewerDto(errRes, "reviewer.login(error)");
    assert.deepEqual(errRes.details, { reviewId: "rev_diag_ok_20c" });
  }
});

test("PR-20d: admin.* routes project explicit DTO allowlists, preserve authorized CSV downloads/decryption/signed media, and reject unauthorized callers", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 22, 4, 0, 0) });
  await seedCatalog(h.db, { now: h.now, products: true });

  const plainCard = "6222021234567890654";
  const encCard = encryptBankCard(plainCard, TEST_BANK_KEY);
  const wId = asUserId("usr_w_pr20d_1");
  const injectedSecrets = {
    bankCardEncrypted: encCard.encrypted,
    idCardHash: "sha256_pr20d_secret_idcard",
    passwordHash: "scrypt$deadbeef$0123456789abcdef",
    tokenHash: "tokhash_pr20d_secret",
    prevTokenHash: "prevhash_pr20d_secret",
    passcodeFingerprint: "fp_pr20d_secret",
    webhookUrl: "https://oapi.dingtalk.com/robot/send?access_token=pr20d_secret_hook",
    resolveClaimToken: "claim_tok_pr20d_secret",
    savedYarnDraft: { "YARN-WHITE-01": 9 },
    buyerAntiSelfTokens: ["as1_pr20d_antiself_secret"],
    mergeKey: "mk_pr20d_secret_merge",
    exifMeta: { cameraOwner: "EXIF_GPS_PR20D_SECRET" },
    injectedExtra: "SHOULD_NEVER_SERIALIZE_20D",
  };
  const forbiddenKeys = new Set([
    "bankCardEncrypted", "idCardHash", "passwordHash", "tokenHash", "prevTokenHash", "passcodeFingerprint",
    "webhookUrl", "resolveClaimToken", "savedYarnDraft", "buyerAntiSelfTokens", "mergeKey", "exifMeta", "injectedExtra",
  ]);
  const forbiddenValues = [
    encCard.encrypted, "sha256_pr20d_secret_idcard", "scrypt$deadbeef$0123456789abcdef",
    "tokhash_pr20d_secret", "prevhash_pr20d_secret", "fp_pr20d_secret",
    "pr20d_secret_hook", "claim_tok_pr20d_secret", "as1_pr20d_antiself_secret",
    "mk_pr20d_secret_merge", "EXIF_GPS_PR20D_SECRET", "SHOULD_NEVER_SERIALIZE_20D",
  ];
  const assertCleanAdminDto = (data: unknown, label: string, opts?: { allowPlainCard?: boolean }): void => {
    const raw = JSON.stringify(data);
    for (const secret of forbiddenValues) assert.equal(raw.includes(secret), false, `${label} leaked value "${secret}"`);
    if (!opts?.allowPlainCard) assert.equal(raw.includes(plainCard), false, `${label} leaked raw bank card`);
    const visit = (node: unknown, p: string): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) { node.forEach((item, idx) => visit(item, `${p}[${idx}]`)); return; }
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (v !== undefined) assert.equal(forbiddenKeys.has(k), false, `${label} leaked key "${p}.${k}"`);
        visit(v, `${p}.${k}`);
      }
    };
    visit(data, "$");
  };

  await putMany(h.db, [
    [COLLECTIONS.USERS, {
      ...injectedSecrets,
      ...mkWeaver(wId, {
        weaverOpenid: "oid_w_pr20d_1", weaverNo: "ZJ26920", realName: "运营投影织女", phone: "13800009041",
        pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", doudianAddressAlias: "D1-ZJ26920-运营投影织女",
        bankName: "工商银行", bankCardEncrypted: encCard.encrypted, bankCardLast4: encCard.last4,
        idCardHash: "sha256_pr20d_secret_idcard", savedYarnDraft: { "YARN-WHITE-01": 9 },
        stockQuota: { "TZ-SASA-01": 2, ...({ bankCardEncrypted: encCard.encrypted, buyerPhone: 13900001111 } as Record<string, unknown>) } as Record<string, number>,
      }),
    } as UserDoc],
    [COLLECTIONS.ADDRESSES, { ...injectedSecrets, ...mkAddr("addr_w_pr20d_1", wId, "weaver_send", { contactName: "运营投影织女", contactPhone: "13800009041", province: "浙江省", city: "杭州市", district: "西湖区", detail: "学院路 88 号" }) }],
    [COLLECTIONS.WEAVER_ACCOUNTS, { _id: weaverAccountId(wId), userId: wId, yarnPoolBalanceFen: asFen(3000), payableBalanceFen: asFen(4500), depositFen: asFen(0), version: 1, updatedAt: h.now } as WeaverAccountDoc],
    [COLLECTIONS.ORDER_PACKAGES, {
      ...injectedSecrets,
      ...mkPkg("pkg_pr20d_ready", {
        channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", status: "ready_to_ship",
        assignedWeaverId: wId, externalOrderIds: ["DY20D001"], buyerAntiSelfTokens: ["as1_pr20d_antiself_secret"], mergeKey: "mk_pr20d_secret_merge",
      }),
    } as OrderPackageDoc],
    [COLLECTIONS.ORDER_PACKAGES, {
      ...injectedSecrets,
      ...mkPkg("pkg_pr20d_settle", {
        channel: "douyin_online", poolTarget: "live", doudianShopId: "D1", status: "settled",
        assignedWeaverId: wId, externalOrderIds: ["DY20D002"], settleEligibleAt: h.now - DAY_MS,
        itemsSnapshot: [{ skuCode: asSkuCode("TZ-SASA-01"), qty: 1, standardMin: 60, yarnBomSnapshot: [], materialCostFen: asFen(400), craftFeeFen: asFen(4500), yarnPoolAccrualFen: asFen(300), weaverShipShareFen: asFen(0), saleType: "made_to_order" }],
      }),
    } as OrderPackageDoc],
    [COLLECTIONS.SHIPMENTS, { ...injectedSecrets, ...mkShipment("pkg_pr20d_ready", { fulfillMode: "douyin_online", status: "ready_to_ship", sealedPhotoFileId: "cloud://env/seal_20d.jpg" }) } as ShipmentDoc],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_pr20d_settle", { fulfillMode: "douyin_online", status: "signed", trackingNo: "ZT20DSET01", pickedUpAt: h.now - 2 * DAY_MS })],
    [COLLECTIONS.EXTERNAL_ORDER_INDEX, { _id: asExternalOrderIndexId("douyin_online:DY20D001"), orderId: asOrderId("ord_dy_20d_1"), packageId: asPackageId("pkg_pr20d_ready"), indexPurpose: "fulfillment", createdAt: h.now }],
    [COLLECTIONS.PHOTO_REVIEWS, {
      ...injectedSecrets,
      ...mkReview("rev_pr20d_esc", {
        scene: "shipment_qc", targetId: "pkg_pr20d_ready", weaverId: wId, status: "needs_admin",
        photoSlots: { frontOnScaleCard: "cloud://env/esc_front.jpg", sidePlumpness: "cloud://env/esc_side.jpg", ...injectedSecrets } as unknown as { frontOnScaleCard: string; sidePlumpness: string },
        photoFileIds: ["cloud://env/esc_front.jpg", "cloud://env/esc_side.jpg"],
        exifMeta: { cameraOwner: "EXIF_GPS_PR20D_SECRET" },
      }),
    }],
    [COLLECTIONS.RECRUIT_FUNNEL, { ...injectedSecrets, ...mkFunnel("usr_w_pr20d_cand", { stage: "sample_inspect" }) } as RecruitFunnelDoc],
    [COLLECTIONS.TICKETS, { ...injectedSecrets, _id: asTicketId("tkt_pr20d_1"), userId: wId, role: "weaver", type: "order_issue", content: "运营工单投影测试", photoFileIds: ["cloud://env/tkt_20d.jpg"], status: "open", version: 1, createdAt: h.now, updatedAt: h.now } as TicketDoc],
    [COLLECTIONS.SETTLEMENT_BATCHES, {
      ...injectedSecrets,
      _id: asSettlementBatchId("settle_20d_seed"), batchDate: "2026-12-22", legalEntityId: "sole_prop", payeeCount: 2, totalAmountFen: asFen(5000), status: "paid", createdAt: h.now - DAY_MS, paidAt: h.now - 1000,
      items: [
        { ...injectedSecrets, weaverId: wId, weaverNo: "ZJ26920", realName: "运营投影织女", bankCard: "**** **** **** 0654", amountFen: asFen(2500), packageIds: [asPackageId("pkg_pr20d_p1")], status: "paid" },
        { ...injectedSecrets, weaverId: wId, weaverNo: "ZJ26920", realName: "运营投影织女", bankCard: plainCard, amountFen: asFen(2500), packageIds: [asPackageId("pkg_pr20d_p2")], status: "paid" },
      ],
    } as SettlementBatchDoc],
    [COLLECTIONS.YARN_CLAIMS, {
      ...injectedSecrets,
      _id: asYarnClaimId("ycl_pr20d_1"), weaverId: wId, weekKey: "2026-W52", sendAddrId: asAddressId("addr_w_pr20d_1"),
      items: [{ yarnCode: asYarnCode("YARN-WHITE-01"), supplierSkuCode: "SUP-W01", qty: 3, unitWeightG: 50, unitCostFen: asFen(400) }],
      totalQty: 3, materialsCostFen: asFen(1200), shippingFeeFen: asFen(250), poolDebitFen: asFen(1500), status: "confirmed", version: 1, createdAt: h.now,
    } as YarnClaimDoc],
    [COLLECTIONS.CONFIG, { _id: "dailyReconcile", value: { ok: true, mismatchCount: 0, reconciledAt: h.now, ...injectedSecrets }, ...injectedSecrets, updatedAt: h.now } as SystemConfigDoc],
    [COLLECTIONS.CONFIG, { _id: "authMigration", value: { allowOpenidRebind: true, allowUnionidRebind: false, ...injectedSecrets }, ...injectedSecrets, updatedAt: h.now } as SystemConfigDoc],
    [COLLECTIONS.CONFIG, { _id: "warehouse", value: { contactName: "天真仓", contactPhone: "13805718899", province: "浙江省", city: "杭州市", district: "滨江区", detail: "江南大道 3 号", ...injectedSecrets }, ...injectedSecrets, updatedAt: h.now } as SystemConfigDoc],
    [COLLECTIONS.CONFIG, { _id: "recruitPolicy", value: { passPercentile: 30, regionGates: [{ key: "jzh", name: "江浙沪", open: true, ...injectedSecrets }], quizBank: [{ no: 1, title: "审美题", ...injectedSecrets }] }, updatedAt: h.now } as SystemConfigDoc],
  ]);

  const { injectedExtra: _omitNonSecretDebugKey, ...dlqSecretBag } = injectedSecrets;
  const dlqCreated = await recordDeadLetter(h.db, {
    service: "kuaidi100", operation: "cancel_orphan_pickup", targetId: "tk_pr20d_1", errorMessage: "upstream 503",
    payload: { packageId: "pkg_pr20d_ready", ...dlqSecretBag }, nowUtcMs: h.now,
  });

  const mediaResolver = {
    resolveMediaUrls: async (ids: readonly string[]) => Object.fromEntries(ids.map((id) => [id, `https://cdn.wxtz.test/${encodeURIComponent(id)}?sig=20d`])),
  };

  // 1) admin.overview preserves signed media URLs, masks raw SettlementBatchItem.bankCard, strips injected secrets
  const ov = await h.admin<Record<string, unknown>>("admin.overview", {}, { ...mediaResolver, nowUtcMs: h.now + 10 });
  assertCleanAdminDto(ov, "admin.overview");
  const escRev = (ov.escalatedReviews as Array<{ photoFileIds: string[]; photoSlots?: { frontOnScaleCard: string; sidePlumpness: string } }>)[0]!;
  assert.match(escRev.photoFileIds[0]!, /^https:\/\/cdn\.wxtz\.test\//);
  assert.match(escRev.photoSlots!.frontOnScaleCard, /^https:\/\/cdn\.wxtz\.test\//);
  const settledBatch = (ov.settledBatches as Array<{ items: Array<{ bankCard: string }> }>)[0]!;
  assert.deepEqual(settledBatch.items.map((x) => x.bankCard), ["**** **** **** 0654", "****"]);
  assert.equal((ov.latestReconcileStatus as Record<string, unknown>).ok, true);

  // 2) Reviewer CRUD strips passwordHash & injectedExtra
  const revUpsert = await h.admin<Record<string, unknown>>("admin.upsertReviewer", { username: "rev_pr20d_01", displayName: "运营审照员", password: "Rev20dPassword!" }, h.now + 20);
  assertCleanAdminDto(revUpsert, "admin.upsertReviewer");
  const rawRev = await h.db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, asReviewerAccountId(String(revUpsert._id)));
  await h.db.put(COLLECTIONS.REVIEWERS, { ...rawRev!, ...injectedSecrets, passwordHash: rawRev!.passwordHash });
  const revList = await h.admin<Array<Record<string, unknown>>>("admin.listReviewers", {}, h.now + 25);
  assertCleanAdminDto(revList, "admin.listReviewers");
  assert.equal(revList.length, 1);

  // 3) Weaver status/pool/address/profile routes strip secrets while preserving masked card & stockQuota
  const managed = await h.admin<Record<string, unknown>>("admin.manageWeaverStatus", { userId: wId, creditScore: 105 }, h.now + 30);
  assertCleanAdminDto(managed, "admin.manageWeaverStatus");
  assert.deepEqual([managed.hasBankCard, managed.bankCardMasked, managed.stockQuota], [true, "**** **** **** 0654", { "TZ-SASA-01": 2 }]);
  assertCleanAdminDto(await h.admin("admin.promoteWeaverPool", { userId: wId, pool: "live" }, h.now + 35), "admin.promoteWeaverPool");
  assertCleanAdminDto(await h.admin("admin.syncWeaverDoudianAddress", { userId: wId, state: "synced" }, h.now + 40), "admin.syncWeaverDoudianAddress");

  // 4) Config & Settings preserve operational keys (allowOpenidRebind, warehouse.contactPhone) and strip injected secrets
  const authCfg = await h.admin<SystemConfigDoc>("admin.getConfig", { key: "authMigration" }, h.now + 45);
  assertCleanAdminDto(authCfg, "admin.getConfig(authMigration)");
  assert.deepEqual(authCfg.value, { allowOpenidRebind: true, allowUnionidRebind: false });
  const whCfg = await h.admin<SystemConfigDoc>("admin.getConfig", { key: "warehouse" }, h.now + 46);
  assertCleanAdminDto(whCfg, "admin.getConfig(warehouse)");
  assert.equal(whCfg.value.contactPhone, "13805718899");
  assert.equal((await h.adminErr("admin.getConfig", { key: "alertWebhook" }, h.now + 47)).code, ERROR_CODES.FORBIDDEN);
  const settingsSnap = await h.admin<Record<string, unknown>>("admin.getSettingsSnapshot", {}, h.now + 48);
  assertCleanAdminDto(settingsSnap, "admin.getSettingsSnapshot");
  assert.equal((settingsSnap.warehouse as Record<string, unknown>).contactPhone, "13805718899");

  // 5) Catalog, weavers, recruit state, tickets, analytics, stock plan
  assertCleanAdminDto(await h.admin("admin.listTickets", {}, h.now + 50), "admin.listTickets");
  assertCleanAdminDto(await h.admin("admin.listCatalogStudioAssets", {}, h.now + 52), "admin.listCatalogStudioAssets");
  assertCleanAdminDto(await h.admin("admin.listWeavers", {}, h.now + 54), "admin.listWeavers");
  assertCleanAdminDto(await h.admin("admin.getRecruitAdminState", {}, h.now + 56), "admin.getRecruitAdminState");
  assertCleanAdminDto(await h.admin("admin.getAnalyticsSummary", { refresh: true }, h.now + 58), "admin.getAnalyticsSummary");
  assertCleanAdminDto(await h.admin("admin.liveSafeStockPlan", { horizonDays: 5 }, h.now + 60), "admin.liveSafeStockPlan");

  // 6) Authorized downloads & decryption: Bank payout CSV, Supplier yarn CSV, Bag stickers
  const payoutExp = await h.admin<{ batchId: string; csvContent: string; excelSafeCsvContent: string; payeeCount: number }>("admin.exportBankPayoutCsv", {}, h.now + 70);
  assertCleanAdminDto(payoutExp, "admin.exportBankPayoutCsv", { allowPlainCard: true });
  assert.equal(payoutExp.payeeCount, 1);
  assert.equal(payoutExp.csvContent.includes(plainCard), true, "authorized admin bank payout CSV must preserve decrypted bank card");
  const payoutRedl = await h.admin<{ batchId: string; csvContent: string; status: string }>("admin.redownloadBankPayoutCsv", { batchId: payoutExp.batchId }, h.now + 72);
  assertCleanAdminDto(payoutRedl, "admin.redownloadBankPayoutCsv", { allowPlainCard: true });
  assert.equal(payoutRedl.csvContent.includes(plainCard), true);
  assertCleanAdminDto(await h.admin("admin.voidSettlementBatch", { batchId: payoutExp.batchId, reason: "测试作废投影" }, h.now + 74), "admin.voidSettlementBatch");

  const yarnExp = await h.admin<{ exportBatchId: string; exportedClaimCount: number; csvContent: string }>("admin.exportSupplierYarnCsv", { weekKey: "2026-W52" }, h.now + 76);
  assertCleanAdminDto(yarnExp, "admin.exportSupplierYarnCsv");
  assert.equal(yarnExp.exportedClaimCount, 1);
  assert.equal(yarnExp.csvContent.includes("学院路 88 号"), true, "authorized supplier yarn CSV must preserve weaver address");
  assertCleanAdminDto(await h.admin("admin.redownloadSupplierYarnCsv", { exportBatchId: yarnExp.exportBatchId }, h.now + 78), "admin.redownloadSupplierYarnCsv");

  const stickers = await h.admin<{ batchId: string; codes: string[]; csvContent: string }>("admin.generateBagStickers", { weaverId: wId, qty: 2 }, h.now + 80);
  assertCleanAdminDto(stickers, "admin.generateBagStickers");
  assert.equal(stickers.codes.length, 2);

  // 7) adminDispatch routes: dispatch queue, copilot snapshot, fulfillment cards, hold/release
  assertCleanAdminDto(await h.admin("admin.listDoudianDispatchQueue", { doudianShopId: "D1" }, h.now + 82), "admin.listDoudianDispatchQueue");
  assertCleanAdminDto(await h.admin("admin.getCopilotStateSnapshot", { doudianShopId: "D1" }, h.now + 84), "admin.getCopilotStateSnapshot");
  const card = await h.admin<{ found: boolean; sealedPhotoFileId?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: "DY20D001" }, h.now + 86);
  assertCleanAdminDto(card, "admin.lookupOrderFulfillmentCard");
  assert.deepEqual([card.found, card.sealedPhotoFileId], [true, "cloud://env/seal_20d.jpg"]);
  const batchCards = await h.admin<{ cards: Record<string, { found: boolean }> }>("admin.batchLookupOrderFulfillmentCards", { externalOrderIds: ["DY20D001"] }, h.now + 88);
  assertCleanAdminDto(batchCards, "admin.batchLookupOrderFulfillmentCards");
  assert.deepEqual(Object.keys(batchCards.cards), ["DY20D001"]);
  assertCleanAdminDto(await h.admin("admin.holdPackage", { packageId: "pkg_pr20d_ready", reason: "投影核验" }, h.now + 90), "admin.holdPackage");
  assertCleanAdminDto(await h.admin("admin.releaseManualHold", { packageId: "pkg_pr20d_ready", reason: "恢复" }, h.now + 92), "admin.releaseManualHold");

  // 8) adminHealth routes: systemHealthCheck, workstationHeartbeat, listDeadLetters, resolveDeadLetter
  assertCleanAdminDto(await h.admin("admin.systemHealthCheck", {}, h.now + 94), "admin.systemHealthCheck");
  const hb = await h.admin<{ ok: true; cloudCron: { fiveMinuteWatchdogLastOkAt: number | null; dispatchTickLastOkAt: number | null } }>("admin.workstationHeartbeat", { shopId: "D1", phase: "idle" }, h.now + 96);
  assertCleanAdminDto(hb, "admin.workstationHeartbeat");
  assert.equal(hb.ok, true);
  const dlqs = await h.admin<{ count: number; items: Array<{ id: string; payload?: Record<string, unknown> }> }>("admin.listDeadLetters", {}, h.now + 98);
  assertCleanAdminDto(dlqs, "admin.listDeadLetters");
  assert.deepEqual([dlqs.count, dlqs.items[0]?.payload], [1, { packageId: "pkg_pr20d_ready" }]);
  const dlqResolved = await h.admin<Record<string, unknown>>("admin.resolveDeadLetter", { id: dlqCreated.id, note: "确认终态" }, h.now + 100);
  assertCleanAdminDto(dlqResolved, "admin.resolveDeadLetter");

  // 9) Unauthorized callers & workstation device token isolation on admin_only routes
  assert.equal((await h.buyerErr("oid_b_pr20d", "admin.overview", {}, h.now + 110)).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.weaverErr("oid_w_pr20d_1", "admin.exportBankPayoutCsv", {}, h.now + 110)).code, ERROR_CODES.FORBIDDEN);
  const devSession = await h.admin<{ token: string }>("admin.issueDeviceSession", { deviceLabel: "ws-pr20d" }, h.now + 112);
  assertCleanAdminDto(devSession, "admin.issueDeviceSession");
  assert.equal((await h.callErr("admin.exportBankPayoutCsv", {}, { adminToken: devSession.token, nowUtcMs: h.now + 114 })).code, ERROR_CODES.FORBIDDEN);
  assert.equal((await h.callErr("admin.setConfig", { key: "dispatch", value: { reviewSlaHours: 3 } }, { adminToken: devSession.token, nowUtcMs: h.now + 114 })).code, ERROR_CODES.FORBIDDEN);

  // 10) Admin AppError.details redacts secrets while keeping admin decrypt diagnostics
  const leakyAdminDb = (): DbAdapter => {
    const boom = async () => {
      throw new AppError(ERROR_CODES.FORBIDDEN, "运营错误脱敏", {
        decryptFailedWeavers: [{ weaverId: wId, reason: "密钥不匹配" }],
        bankCardEncrypted: encCard.encrypted,
        idCardHash: "sha256_pr20d_secret_idcard",
        receiverPhone: "13900001111",
      });
    };
    return { get: boom, find: boom, findWhere: boom, insert: boom, put: boom, atomicUpdate: boom, remove: boom, transaction: boom };
  };
  const admErr = await dispatchCloudAction(
    { db: leakyAdminDb(), ports: h.ports, adminJwtSecret: TEST_SECRET, adminToken: h.adminToken, nowUtcMs: h.now + 120 },
    "admin.listTickets",
    {},
  );
  assert.equal(admErr.ok, false);
  if (!admErr.ok) {
    assertCleanAdminDto(admErr, "admin.listTickets(error)");
    assert.deepEqual(admErr.details, { decryptFailedWeavers: [{ weaverId: wId, reason: "密钥不匹配" }] });
  }
});

test("BP11-05 (#105): projection scrubs PII value patterns and card-digit runs in dynamic map and error-detail keys while preserving valid IDs", async () => {
  const phoneKey = "13912349876";
  const prefixedPhoneKey = "u_13912349876";
  const idCardKey = "33010619900101123X";
  const jwtKey = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature12345";
  const cardKey = "6222021234567890123";
  const asTokenKey = "as1_secret_tok99";
  const pemKey = "-----BEGIN PRIVATE KEY-----";

  const dirtyDetails = {
    contactMap: { [phoneKey]: 2, [prefixedPhoneKey]: 1 },
    idMap: { [idCardKey]: 1, [jwtKey]: 1, [cardKey]: 1, [asTokenKey]: 1, [pemKey]: 1 },
    okMap: { [phoneKey]: 9, [cardKey]: 8, "TZ-SASA-01": 2, SKU_OK: 3 },
    orderId: "ord_ok_105",
    externalOrderId: "6900123456789012345",
  };
  for (const redactNonAdmin of [true, false]) {
    assert.deepEqual(
      sanitizeErrorDetails(dirtyDetails, redactNonAdmin),
      redactNonAdmin
        ? { okMap: { "TZ-SASA-01": 2, SKU_OK: 3 }, orderId: "ord_ok_105" }
        : { okMap: { "TZ-SASA-01": 2, SKU_OK: 3 }, orderId: "ord_ok_105", externalOrderId: "6900123456789012345" },
    );
  }

  assert.deepEqual(
    pickNumRecord({
      [phoneKey]: 2,
      [prefixedPhoneKey]: 1,
      [idCardKey]: 1,
      [jwtKey]: 1,
      [asTokenKey]: 1,
      [pemKey]: 1,
      "TZ-SASA-01": 2,
      "SKU-1": 4,
      "wb:7881234567890123456": 280,
    }),
    { "TZ-SASA-01": 2, "SKU-1": 4, "wb:7881234567890123456": 280 },
  );

  assert.deepEqual(
    pickObjRecord(
      { [phoneKey]: { count: 2 }, [idCardKey]: { count: 1 }, "TZ-SASA-01": { count: 3 } },
      (v: { count: number }) => v,
    ),
    { "TZ-SASA-01": { count: 3 } },
  );

  assert.deepEqual(
    pickStrRecord({
      [phoneKey]: "https://cdn.example.com/a.png",
      [`https://cdn.example.com/${phoneKey}.png`]: "https://cdn.example.com/signed-a.png",
      [`cloud://env/pat/${asTokenKey}.png`]: "https://cdn.example.com/signed-b.png",
      [`https://cdn.example.com/${jwtKey}`]: "https://cdn.example.com/signed-c.png",
      [`cloud://env/${idCardKey}.jpg`]: "https://cdn.example.com/signed-d.png",
      "cloud://env/pat/1760000000000.png": "https://cdn.example.com/signed-ts.png",
      "https://cdn.example.com/ok.png": "https://cdn.example.com/signed-ok.png",
      "SKU-1": "ok",
    }),
    {
      "cloud://env/pat/1760000000000.png": "https://cdn.example.com/signed-ts.png",
      "https://cdn.example.com/ok.png": "https://cdn.example.com/signed-ok.png",
      "SKU-1": "ok",
    },
  );

  const h = createHarness();
  const boomDb: DbAdapter = {
    get: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    find: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    findWhere: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    insert: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    put: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    atomicUpdate: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    remove: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
    transaction: async () => { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "动态键脱敏", dirtyDetails); },
  };
  const buyerErr = await dispatchCloudAction(
    { db: boomDb, ports: h.ports, app: "mp-buyer", openid: "oid_b_bp1105_k", adminJwtSecret: TEST_SECRET, nowUtcMs: h.now },
    "buyer.listCatalog",
    {},
  );
  assert.equal(buyerErr.ok, false);
  if (!buyerErr.ok) {
    assert.deepEqual(buyerErr.details, { okMap: { "TZ-SASA-01": 2, SKU_OK: 3 }, orderId: "ord_ok_105" });
    for (const secret of [phoneKey, idCardKey, jwtKey, cardKey, asTokenKey, pemKey]) {
      assert.equal(JSON.stringify(buyerErr).includes(secret), false, `buyer error leaked key ${secret}`);
    }
  }
  const adminErr = await dispatchCloudAction(
    { db: boomDb, ports: h.ports, adminJwtSecret: TEST_SECRET, adminToken: h.adminToken, nowUtcMs: h.now },
    "admin.listTickets",
    {},
  );
  assert.equal(adminErr.ok, false);
  if (!adminErr.ok) {
    assert.deepEqual(adminErr.details, { okMap: { "TZ-SASA-01": 2, SKU_OK: 3 }, orderId: "ord_ok_105", externalOrderId: "6900123456789012345" });
  }
});

test("BP12-C1 (#203): admin.listTickets retains alertSeverity ops tickets under role filters, listTickets fails closed without includeInternalAlerts, and projectSafeTicket strips alertSeverity directly", async () => {
  const h = createHarness({ now: T0 });
  const wId = (await h.weaver("oid_w_bp12c1_tkt", "auth.login", { phone: "13600002031", nickname: "工单权限织女" })).user._id as string;
  const bId = (await h.buyer("oid_b_bp12c1_tkt", "auth.login", { phone: "13900002032" }, T0 + 100)).user._id as string;

  const wOwn = await h.weaver<{ _id: string }>("oid_w_bp12c1_tkt", "weaver.submitTicket", { type: "yarn_issue", content: "织女普通工单" }, T0 + 200);
  const bOwn = await h.buyer<{ _id: string }>("oid_b_bp12c1_tkt", "buyer.submitTicket", { type: "after_sale", content: "买家普通工单" }, T0 + 300);

  const weaverAlert: TicketDoc = {
    _id: asTicketId("tkt_bp12c1_w_alert"),
    userId: asUserId(wId),
    role: "weaver",
    type: "order_issue",
    relatedId: "pkg_bp12c1_w",
    content: "内部高危告警：织女取件异常",
    photoFileIds: ["cloud://env/tkt/alert.jpg"],
    voiceFileId: "cloud://env/tkt/alert.mp3",
    status: "open",
    reply: "内部跟进中",
    handlerId: "usr_handler_bp12c1",
    alertSeverity: "critical",
    pushClaimedAt: T0 + 500,
    pushedAt: T0 + 600,
    version: 1,
    createdAt: T0 + 1000,
    updatedAt: T0 + 1000,
  };
  const buyerAlert: TicketDoc = {
    ...weaverAlert,
    _id: asTicketId("tkt_bp12c1_b_alert"),
    userId: asUserId(bId),
    role: "buyer",
    relatedId: "pkg_bp12c1_b",
    content: "内部告警：买家退款异常",
    alertSeverity: "warn",
  };
  await putMany(h.db, [
    [COLLECTIONS.TICKETS, weaverAlert],
    [COLLECTIONS.TICKETS, buyerAlert],
  ]);

  // Admin role-scoped queries must retain internal ops alert tickets.
  const adminWeaverIds = (await h.admin<Array<{ _id: string }>>("admin.listTickets", { role: "weaver" }, T0 + 2000)).map((t) => t._id);
  const adminWeaverOpenIds = (await h.admin<Array<{ _id: string }>>("admin.listTickets", { role: "weaver", status: "open" }, T0 + 2000)).map((t) => t._id);
  const adminBuyerIds = (await h.admin<Array<{ _id: string }>>("admin.listTickets", { role: "buyer" }, T0 + 2000)).map((t) => t._id);
  assert.deepEqual([...adminWeaverIds].sort(), [weaverAlert._id, wOwn._id].sort());
  assert.deepEqual([...adminWeaverOpenIds].sort(), [weaverAlert._id, wOwn._id].sort());
  assert.deepEqual([...adminBuyerIds].sort(), [buyerAlert._id, bOwn._id].sort());

  // Non-admin listTickets without role or includeInternalAlerts must fail closed and exclude alerts.
  const defaultUserIds = (await listTickets(h.db, { userId: wId })).map((t) => t._id);
  assert.deepEqual(defaultUserIds, [wOwn._id]);
  assert.deepEqual((await listTickets(h.db, { userId: wId, includeInternalAlerts: false })).map((t) => t._id), [wOwn._id]);
  assert.deepEqual((await listTickets(h.db, { userId: wId, includeInternalAlerts: true })).map((t) => t._id).sort(), [weaverAlert._id, wOwn._id].sort());
  await assert.rejects(
    () => listTickets(h.db, { includeInternalAlerts: "true" as unknown as boolean }),
    (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // Mini-program ticket lists must still exclude internal alerts.
  assert.deepEqual((await h.weaver<Array<{ _id: string }>>("oid_w_bp12c1_tkt", "weaver.myTickets", {}, T0 + 2000)).map((t) => t._id), [wOwn._id]);
  assert.deepEqual((await h.buyer<Array<{ _id: string }>>("oid_b_bp12c1_tkt", "buyer.myTickets", {}, T0 + 2000)).map((t) => t._id), [bOwn._id]);

  // Direct DTO strip test: even if an alertSeverity ticket reaches projectSafeTicket, internal fields are removed.
  const safe = projectSafeTicket(weaverAlert) as unknown as Record<string, unknown>;
  for (const forbidden of ["alertSeverity", "handlerId", "userId", "role", "pushClaimedAt", "pushedAt", "version"]) {
    assert.equal(forbidden in safe, false, `projectSafeTicket must strip ${forbidden}`);
    assert.equal(safe[forbidden], undefined);
  }
  assert.deepEqual(
    [safe._id, safe.type, safe.relatedId, safe.content, safe.voiceFileId, safe.status, safe.reply, safe.photoFileIds],
    [weaverAlert._id, weaverAlert.type, weaverAlert.relatedId, weaverAlert.content, weaverAlert.voiceFileId, weaverAlert.status, weaverAlert.reply, weaverAlert.photoFileIds],
  );
});

test("BP14-C6: WxPayV3 notification validates fields before narrowing and CloudMainHandler handles { param, sign } cleanly", async () => {
  const h = createHarness({ now: Date.UTC(2026, 11, 20, 8, 0, 0) });
  const wxCrypto = createWxPayTestCrypto();
  const keys = [{ mchId: "1600000001", platformPublicKeyPem: wxCrypto.publicKey, apiV3Key: wxCrypto.apiV3Key }];
  const sign = (payload: Record<string, unknown>, eventType?: string) =>
    makeSignedWxPayEvent({ eventType, platformPrivateKeyPem: wxCrypto.privateKey, apiV3Key: wxCrypto.apiV3Key, payload, nowUtcMs: h.now });

  for (const [payload, eventType] of [
    [{ out_trade_no: "WXTZ_1", mchid: "1600000001" }, "REFUND.SUCCESS"],
    [{ out_trade_no: "WXTZ_1", transaction_id: "tx_1", mchid: "1600000001", trade_state: 123 }, undefined],
    [{ out_trade_no: "WXTZ_1", transaction_id: "tx_1", mchid: "1600000001", amount: "bad" }, undefined],
    [{ out_trade_no: "WXTZ_1", transaction_id: "tx_1", mchid: "1600000001", amount: { total: "5800" } }, undefined],
    [{ out_trade_no: "WXTZ_1", transaction_id: "tx_1", mchid: "1600000001", amount: { currency: 156 } }, undefined],
  ] as const) {
    const evt = sign(payload, eventType);
    assert.throws(
      () => verifyAndDecryptWxPayV3NotificationWithKeys({ headers: evt.headers, rawBody: evt.rawBody, keys, nowUtcMs: h.now }),
      (e: unknown) => e instanceof AppError && e.code === ERROR_CODES.FORBIDDEN,
    );
  }
  const okEvt = sign({ out_trade_no: "WXTZ_OK", transaction_id: "tx_ok", mchid: "1600000001", amount: { total: 5800, currency: "CNY" } });
  const dec = verifyAndDecryptWxPayV3NotificationWithKeys({ headers: okEvt.headers, rawBody: okEvt.rawBody, keys, nowUtcMs: h.now });
  assert.deepEqual([dec.out_trade_no, dec.transaction_id, dec.amount], ["WXTZ_OK", "tx_ok", { total: 5800, currency: "CNY" }]);

  await seedDoc(h.db, COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_c6_rpc", { status: "ready_to_ship", assignedWeaverId: "usr_w_c6", reviewMode: "skip" }));
  await h.db.insert(COLLECTIONS.SHIPMENTS, mkShipment("pkg_c6_rpc", { status: "pickup_scheduled" }));
  const salt = "kd100_c6_salt";
  const main = createCloudMainHandler({ wxCloud: makeMockWxCloud(h.db), ports: h.ports, adminJwtSecret: h.secret, webhookSecrets: { kuaidi100Salt: salt } });
  const param = JSON.stringify({ packageId: "pkg_c6_rpc", state: "in_transit", trackingNo: "ZT_C6" });
  const ack = await main({ param, sign: computeKuaidi100Signature(param, salt) });
  assert.deepEqual([ack.result, ack.returnCode], [true, "200"]);
  const badRpc = await main({ action: "auth.login", payload: ["not-an-object"] as unknown as Record<string, unknown> });
  assert.equal(badRpc.ok, false);
});
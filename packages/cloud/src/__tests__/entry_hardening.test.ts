import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  asFen,
  type OrderPackageDoc,
  type ShipmentDoc,
  type SystemConfigDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  createMockExternalPorts,
  dispatchCloudAction,
  loginOrMergeUser,
  signReviewerJwt,
  upsertReviewerAccount,
} from "../index.ts";

const SECRET = "wxtz-entry-hardening-secret-2026";

test("#1 & #2: webhook.wxpay and webhook.kuaidi100 fail closed when secrets are missing and never merge unsigned top-level fields", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 8, 0, 0);

  // #1: http_gateway webhook.wxpay without configured secrets MUST fail closed
  const wxNoSecretHttp = await dispatchCloudAction(
    { db, ports, invocationSource: "http_gateway", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "webhook.wxpay",
    { orderId: "ord_forged", wxTransactionId: "TX_FORGED" },
  );
  assert.equal(wxNoSecretHttp.ok, false);
  if (!wxNoSecretHttp.ok) assert.equal(wxNoSecretHttp.code, ERROR_CODES.FORBIDDEN);

  // #1b: Omitted invocationSource also fails closed (only explicit 'internal' may bypass crypto verify)
  const wxOmittedSource = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, nowUtcMs: t0 },
    "webhook.wxpay",
    { orderId: "ord_forged", wxTransactionId: "TX_FORGED" },
  );
  assert.equal(wxOmittedSource.ok, false);
  if (!wxOmittedSource.ok) assert.equal(wxOmittedSource.code, ERROR_CODES.FORBIDDEN);

  // #2: http_gateway webhook.kuaidi100 without salt MUST fail closed
  const kdNoSecret = await dispatchCloudAction(
    { db, ports, invocationSource: "http_gateway", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "webhook.kuaidi100",
    { packageId: "pkg_forged", state: "signed" },
  );
  assert.equal(kdNoSecret.ok, false);
  if (!kdNoSecret.ok) assert.equal(kdNoSecret.code, ERROR_CODES.FORBIDDEN);

  // #2b: Signed Kuaidi100 payload must NEVER inherit unsigned top-level `state` or `shippingCostFen`
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_kd_bleed",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_kd_bleed"],
    externalOrderIds: ["EXT_KD_BLEED"],
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    itemsSnapshot: [
      {
        skuCode: "TZ-SASA-01",
        qty: 1,
        standardMin: 90,
        yarnBomSnapshot: [],
        craftFeeFen: asFen(2800),
        materialCostFen: asFen(500),
        yarnPoolAccrualFen: asFen(600),
        weaverShipShareFen: asFen(300),
        saleType: "made_to_order",
      },
    ],
    totalMin: 90,
    status: "ready_to_ship",
    assignedWeaverId: "usr_w_kd",
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "skip",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
  });
  await db.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, {
    _id: "ship_pkg_kd_bleed",
    packageId: "pkg_kd_bleed",
    fulfillMode: "kuaidi100_pickup",
    pickupRetryCount: 0,
    status: "pickup_scheduled",
    version: 1,
    updatedAt: t0,
  });

  const salt = "kd100_test_salt_2026";
  const signedParamObj = { packageId: "pkg_kd_bleed", state: "in_transit", trackingNo: "ZT_REAL_01" };
  const paramRaw = JSON.stringify(signedParamObj);
  const sign = crypto.createHash("md5").update(paramRaw + salt).digest("hex").toUpperCase();

  const kdRes = await dispatchCloudAction(
    {
      db,
      ports,
      invocationSource: "http_gateway",
      adminJwtSecret: SECRET,
      webhookSecrets: { kuaidi100Salt: salt },
      nowUtcMs: t0 + 1000,
    },
    "webhook.kuaidi100",
    {
      paramRaw,
      sign,
      // Attacker injects unsigned top-level fields trying to hijack state & shipping cost
      state: "signed",
      shippingCostFen: 999999,
      trackingNo: "ZT_SPOOFED",
    },
  );
  assert.equal(kdRes.ok, true);
  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_kd_bleed");
  const shipAfter = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, "ship_pkg_kd_bleed");
  assert.equal(pkgAfter?.status, "ready_to_ship", "Unsigned top-level state='signed' MUST NOT bleed into signed payload");
  assert.equal(shipAfter?.trackingNo, "ZT_REAL_01");
  assert.equal(shipAfter?.shippingCostFen, undefined, "Unsigned top-level shippingCostFen MUST be ignored");
});

test("#3: Router boundary parsers reject undefined/malformed inputs instead of coercing to 'undefined' or NaN", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 9, 0, 0);

  await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_parse", phone: "13911110001", nowUtcMs: t0 });
  await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_parse", phone: "13911110002", nowUtcMs: t0 });

  // Missing sealedPhotoFileId MUST fail validation (not coerce to "undefined")
  const badSeal = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_parse", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "weaver.sealAndSubmit",
    { packageId: "pkg_1", bagStickerCode: "BAG_1" },
  );
  assert.equal(badSeal.ok, false);
  if (!badSeal.ok) assert.equal(badSeal.code, ERROR_CODES.VALIDATION_ERROR);
  assert.equal(ports.logs.imageChecks.length, 0, "Missing sealedPhotoFileId must fail before calling contentSec");

  // Missing verdict / dwellMs in reviewer.decide MUST fail validation (not coerce to NaN)
  const revAcc = await upsertReviewerAccount(db, {
    username: "rev_parse_01",
    displayName: "解析测试审照员",
    password: "password123",
    nowUtcMs: t0,
  });
  const reviewerToken = signReviewerJwt(
    { sub: revAcc._id, username: revAcc.username, displayName: revAcc.displayName, role: "reviewer", exp: t0 + DAY_MS },
    SECRET,
  );
  const badDecide = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_rev_parse", adminJwtSecret: SECRET, reviewerToken, nowUtcMs: t0 },
    "reviewer.decide",
    { reviewId: "rev_1" },
  );
  assert.equal(badDecide.ok, false);
  if (!badDecide.ok) assert.equal(badDecide.code, ERROR_CODES.VALIDATION_ERROR);

  // Legacy volunteer.vote route is removed and returns NOT_FOUND
  const legacyVote = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_parse", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "volunteer.vote",
    { reviewId: "rev_1" },
  );
  assert.equal(legacyVote.ok, false);
  if (!legacyVote.ok) assert.equal(legacyVote.code, ERROR_CODES.NOT_FOUND);

  // Missing decision or invalid decision in weaver.respondOffer MUST fail validation
  const badOffer = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_w_parse", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "weaver.respondOffer",
    { packageId: "pkg_1", decision: "maybe" },
  );
  assert.equal(badOffer.ok, false);
  if (!badOffer.ok) assert.equal(badOffer.code, ERROR_CODES.VALIDATION_ERROR);
});

test("#4 & #15: mchId is strictly server-determined and fake/incomplete addresses are rejected", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 10, 0, 0);

  // Configure authoritative server payment mchId
  await db.put<SystemConfigDoc>(COLLECTIONS.SYSTEM_CONFIG, {
    _id: "payment",
    mchId: "MCH_SERVER_PROD_888",
    value: { mchId: "MCH_SERVER_PROD_888" },
    updatedBy: "usr_admin",
    updatedAt: t0,
  });

  await db.insert(COLLECTIONS.STYLES, {
    _id: "TZ-SASA-01",
    name: "天真宝宝",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_1",
    yarnBom: [],
    wasteRateBp: 0,
    materialCostFen: asFen(500),
    yarnPoolAccrualFen: asFen(600),
    craftFeeFen: asFen(2800),
    weaverShipShareFen: asFen(300),
    qcOwner: "reviewer_or_admin",
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  });
  await db.insert(COLLECTIONS.PRODUCTS, {
    _id: "prod_mch_test",
    skuCode: "TZ-SASA-01",
    saleType: "made_to_order",
    title: "天真宝宝",
    coverFileIds: ["c1"],
    detailFileIds: ["d1"],
    priceFen: asFen(5800),
    buyerShipFeeFen: asFen(0),
    etaText: "3-5天",
    sortOrder: 1,
    isOnSale: true,
    updatedAt: t0,
  });

  // Seed an active MP weaver so product is sellable
  const w = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_mch", phone: "13922220001", nowUtcMs: t0 })).user;
  await db.atomicUpdate(COLLECTIONS.USERS, w._id, () => true, (u: any) => ({
    ...u,
    pool: "mp",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: 300,
  }));

  await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_mch", phone: "13922220002", nowUtcMs: t0 });

  // #15: Incomplete address -> rejected
  const emptyAddr = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_mch", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "buyer.saveAddress",
    {},
  );
  assert.equal(emptyAddr.ok, false);
  if (!emptyAddr.ok) assert.equal(emptyAddr.code, ERROR_CODES.VALIDATION_ERROR);

  // #15b: Fake placeholder address -> rejected
  const fakeAddr = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_mch", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "buyer.saveAddress",
    {
      contactName: "默认收件人",
      contactPhone: "13800000000",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "默认详细地址",
    },
  );
  assert.equal(fakeAddr.ok, false);
  if (!fakeAddr.ok) assert.equal(fakeAddr.code, ERROR_CODES.VALIDATION_ERROR);

  // Real address -> succeeds
  const realAddr = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_mch", adminJwtSecret: SECRET, nowUtcMs: t0 },
    "buyer.saveAddress",
    {
      contactName: "林真名",
      contactPhone: "13922220002",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "文三路 100 号",
    },
  );
  assert.equal(realAddr.ok, true);

  // #4: Client attempts to spoof mchId -> server ignores it and uses MCH_SERVER_PROD_888
  const ordRes = await dispatchCloudAction(
    { db, ports, app: "mp-buyer", openid: "oid_b_mch", adminJwtSecret: SECRET, nowUtcMs: t0 + 100 },
    "buyer.createOrder",
    {
      productId: "prod_mch_test",
      receiverAddrId: (realAddr as any).data._id,
      qty: 1,
      mchId: "MCH_ATTACKER_SPOOFED",
    },
  );
  assert.equal(ordRes.ok, true);
  assert.equal((ordRes as any).data.payment.mchId, "MCH_SERVER_PROD_888");
  assert.equal(ports.logs.prepays[0]?.mchId, "MCH_SERVER_PROD_888");
});

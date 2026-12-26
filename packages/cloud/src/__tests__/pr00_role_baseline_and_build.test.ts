import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  COLLECTIONS,
  ERROR_CODES,
  HOUR_MS,
  asAddressId,
  asBagStickerBatchId,
  asBagStickerId,
  asPackageId,
  asProductId,
  asSkuCode,
  asUserId,
  type BagStickerDoc,
  type OrderPackageDoc,
  type UserDoc,
} from "@wxtz/shared";
import { encryptBankCard, signAdminJwt } from "../index.ts";
import { assertNoUndeclaredBareImports, buildCloudArtifact, collectBarrelNamedImports, pruneUnreachableCloudModules } from "../../../../scripts/build-cloud.mjs";
import {
  TEST_BANK_KEY,
  TEST_SECRET,
  createHarness,
  makeSignedWxPayEvent,
  createWxPayTestCrypto,
  mkPattern,
  mkProduct,
  mkReview,
  mkStock,
  patchDoc,
  seedCatalog,
} from "./_helpers.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const FIXED_NOW = Date.UTC(2026, 10, 24, 1, 0, 0);

const GLOBAL_FORBIDDEN_KEYS = new Set([
  "bankCardEncrypted",
  "idCardHash",
  "passwordHash",
  "tokenHash",
  "prevTokenHash",
  "passcodeFingerprint",
]);

const BUYER_FORBIDDEN_KEYS = new Set([
  ...GLOBAL_FORBIDDEN_KEYS,
  "reservedStockWeaverId",
  "reservedStockDocId",
  "preferredWeaverId",
  "assignedWeaverId",
]);

const WEAVER_FORBIDDEN_KEYS = new Set([
  ...GLOBAL_FORBIDDEN_KEYS,
  "buyerUserId",
  "mergeKey",
  "receiverName",
  "receiverPhone",
  "receiverDetail",
  "yarnPoolBalanceFen",
]);

const REVIEWER_FORBIDDEN_KEYS = new Set([
  ...GLOBAL_FORBIDDEN_KEYS,
  "weaverId",
  "buyerUserId",
  "mergeKey",
  "receiverName",
  "receiverPhone",
  "receiverDetail",
]);

function assertNoSensitiveLeak(
  payload: unknown,
  opts: { forbiddenKeys: ReadonlySet<string>; forbiddenValues: readonly string[]; label: string },
): void {
  const serialized = JSON.stringify(payload);
  for (const secret of opts.forbiddenValues) {
    assert.equal(
      serialized.includes(secret),
      false,
      `${opts.label}: leaked sensitive value "${secret.slice(0, 24)}"`,
    );
  }
  const visit = (node: unknown, pathStr: string): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => visit(item, `${pathStr}[${idx}]`));
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (v !== undefined) {
        assert.equal(opts.forbiddenKeys.has(k), false, `${opts.label}: leaked forbidden key "${pathStr}.${k}"`);
      }
      visit(v, `${pathStr}.${k}`);
    }
  };
  visit(payload, "$");
}

async function seedFourRoleBaselineFixture() {
  const h = createHarness({ now: FIXED_NOW });
  await seedCatalog(h.db, { now: FIXED_NOW, products: true });
  await h.db.put(
    COLLECTIONS.PRODUCTS,
    mkProduct("prod_ready_01", { skuCode: "TZ-SASA-01", saleType: "ready_stock", sortOrder: 2 }),
  );
  await h.db.put(
    COLLECTIONS.PATTERNS,
    mkPattern("pat_sasa_01", "TZ-SASA-01", {
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1: 6X", imageFileId: "cloud://env/pat/r1.png" }] }],
    }),
  );

  const plainBankCard = "6222021234567890123";
  const encBank = encryptBankCard(plainBankCard, TEST_BANK_KEY);
  const idCardHashSentinel = "sha256_sentinel_idcard_hash_999";
  const reviewerPassword = "RevPass2026!";

  const w1Login = await h.weaver<{ user: { _id: string } }>(
    "oid_w1_base",
    "auth.login",
    { phone: "13600001111", nickname: "织女基线甲" },
    FIXED_NOW,
  );
  const w1Id = asUserId(w1Login.user._id);
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w1Id, () => true, (u) => ({
    ...u,
    pool: "mp",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: 300,
    cityQuotaKey: "浙江省-杭州市",
    regionCode: "jzh",
    weaverNo: "ZJ26101",
    realName: "陈密织女",
    bankName: "工商银行",
    bankCardEncrypted: encBank.encrypted,
    bankCardLast4: encBank.last4,
    idCardHash: idCardHashSentinel,
  }));
  const w1Addr = await h.weaver<{ _id: string }>(
    "oid_w1_base",
    "weaver.saveAddress",
    {
      contactName: "陈密织女",
      contactPhone: "13600001111",
      province: "浙江省",
      city: "杭州市",
      district: "西湖区",
      detail: "织女私密门牌55号",
      isDefault: true,
    },
    FIXED_NOW + 10,
  );

  const w2Login = await h.weaver<{ user: { _id: string } }>(
    "oid_w2_base",
    "auth.login",
    { phone: "13600002222", nickname: "织女基线乙" },
    FIXED_NOW + 20,
  );
  const w2Id = asUserId(w2Login.user._id);
  await h.db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, w2Id, () => true, (u) => ({
    ...u,
    pool: "mp",
    funnelStage: "approved",
    acceptingOrders: true,
    dailyCapacityMin: 300,
    cityQuotaKey: "江苏省-苏州市",
    regionCode: "jzh",
    weaverNo: "JS26202",
    realName: "周二织女",
  }));
  const w2Addr = await h.weaver<{ _id: string }>(
    "oid_w2_base",
    "weaver.saveAddress",
    {
      contactName: "周二织女",
      contactPhone: "13600002222",
      province: "江苏省",
      city: "苏州市",
      district: "姑苏区",
      detail: "织女乙私密地址66号",
      isDefault: true,
    },
    FIXED_NOW + 30,
  );

  await h.db.insert(
    COLLECTIONS.WEAVER_STOCK,
    mkStock(w1Id, "TZ-SASA-01", { availableQty: 1, oldestCreatedAt: FIXED_NOW, updatedAt: FIXED_NOW }),
  );

  const b1Login = await h.buyer<{ user: { _id: string } }>(
    "oid_b1_base",
    "auth.login",
    { phone: "13911119999", nickname: "买家基线甲" },
    FIXED_NOW + 40,
  );
  const b1Id = asUserId(b1Login.user._id);
  const b1Addr = await h.buyer<{ _id: string }>(
    "oid_b1_base",
    "buyer.saveAddress",
    {
      contactName: "买家隐私姓名林甲",
      contactPhone: "13911119999",
      province: "上海市",
      city: "上海市",
      district: "徐汇区",
      detail: "徐汇区隐私门牌888号",
      isDefault: true,
    },
    FIXED_NOW + 50,
  );

  const b2Login = await h.buyer<{ user: { _id: string } }>(
    "oid_b2_base",
    "auth.login",
    { phone: "13922228888", nickname: "买家基线乙" },
    FIXED_NOW + 60,
  );
  const b2Id = asUserId(b2Login.user._id);
  const b2Addr = await h.buyer<{ _id: string }>(
    "oid_b2_base",
    "buyer.saveAddress",
    {
      contactName: "他人买家姓名王乙",
      contactPhone: "13922228888",
      province: "北京市",
      city: "北京市",
      district: "朝阳区",
      detail: "他人买家地址777号",
      isDefault: true,
    },
    FIXED_NOW + 70,
  );

  await h.admin(
    "admin.upsertReviewer",
    { username: "rev_base_01", displayName: "基线盲审员", password: reviewerPassword },
    FIXED_NOW + 80,
  );
  const revLogin = await h.weaver<{ token: string; reviewer: Record<string, unknown> }>(
    "oid_rev_base",
    "reviewer.login",
    { username: "rev_base_01", password: reviewerPassword },
    FIXED_NOW + 90,
  );

  await h.admin(
    "admin.upsertReviewer",
    { username: "rev_self_w1", displayName: "绑定织女一审照员", password: reviewerPassword, boundUserId: w1Id },
    FIXED_NOW + 95,
  );
  const selfRevLogin = await h.weaver<{ token: string }>(
    "oid_w1_base",
    "reviewer.login",
    { username: "rev_self_w1", password: reviewerPassword },
    FIXED_NOW + 96,
  );

  const wsSession = await h.admin<{ deviceId: string; refreshToken: string }>(
    "admin.issueDeviceSession",
    { deviceLabel: "baseline-workstation" },
    FIXED_NOW + 100,
  );
  const wsRefresh = await h.callOk<{ token: string }>(
    "admin.refreshSession",
    { deviceId: wsSession.deviceId, refreshToken: wsSession.refreshToken },
    { invocationSource: "http_gateway", nowUtcMs: FIXED_NOW + 110 },
  );

  return {
    h,
    w1Id,
    w2Id,
    w1AddrId: asAddressId(w1Addr._id),
    w2AddrId: asAddressId(w2Addr._id),
    b1Id,
    b2Id,
    b1AddrId: asAddressId(b1Addr._id),
    b2AddrId: asAddressId(b2Addr._id),
    revToken: revLogin.token,
    revLogin,
    selfRevToken: selfRevLogin.token,
    workstationToken: wsRefresh.token,
    sentinels: {
      plainBankCard,
      encryptedBankCard: encBank.encrypted,
      idCardHash: idCardHashSentinel,
      reviewerPassword,
      w1Name: "陈密织女",
      w1Phone: "13600001111",
      w1Addr: "织女私密门牌55号",
      w2Addr: "织女乙私密地址66号",
      b1Name: "买家隐私姓名林甲",
      b1Phone: "13911119999",
      b1Addr: "徐汇区隐私门牌888号",
      b2Name: "他人买家姓名王乙",
      b2Phone: "13922228888",
      b2Addr: "他人买家地址777号",
    },
  };
}

test("PR-00 baseline: 4-role typical authorized responses and sensitive-output non-leakage (fixed clock)", async () => {
  const f = await seedFourRoleBaselineFixture();
  const { h, sentinels } = f;
  const globalSecrets = [
    sentinels.plainBankCard,
    sentinels.encryptedBankCard,
    sentinels.idCardHash,
    sentinels.reviewerPassword,
    "scrypt$",
  ];
  const buyerSecrets = [
    ...globalSecrets,
    f.w1Id,
    f.w2Id,
    sentinels.w1Name,
    sentinels.w1Phone,
    sentinels.w1Addr,
    sentinels.w2Addr,
    sentinels.b2Name,
    sentinels.b2Phone,
    sentinels.b2Addr,
  ];
  const weaverSecrets = [
    ...globalSecrets,
    f.b1Id,
    f.b2Id,
    sentinels.b1Name,
    sentinels.b1Phone,
    sentinels.b1Addr,
    sentinels.b2Name,
    sentinels.b2Phone,
    sentinels.b2Addr,
    sentinels.w2Addr,
  ];
  const reviewerSecrets = [
    ...globalSecrets,
    f.w1Id,
    f.w2Id,
    f.b1Id,
    f.b2Id,
    sentinels.w1Name,
    sentinels.w1Phone,
    sentinels.w1Addr,
    sentinels.b1Name,
    sentinels.b1Phone,
    sentinels.b1Addr,
  ];

  // 1) Buyer role: catalog, sellability, ready-stock order, repeat order (double-blind), listOrders, passport, ticket
  const catalog = await h.buyer<{ products: Array<{ _id: string }>; readyStockBySku: Record<string, number>; sellabilityByProductId: Record<string, { sellable: boolean }> }>(
    "oid_b1_base",
    "buyer.listCatalog",
    { includeSellability: true },
    FIXED_NOW + 200,
  );
  assert.equal(catalog.products.length, 3);
  assert.equal(catalog.readyStockBySku["TZ-SASA-01"], 1);
  assert.equal(catalog.sellabilityByProductId.prod_mto_01?.sellable, true);
  assertNoSensitiveLeak(catalog, { forbiddenKeys: BUYER_FORBIDDEN_KEYS, forbiddenValues: buyerSecrets, label: "buyer.listCatalog" });

  const sellability = await h.buyer<{ sellable: boolean; availableReadyUnits: number }>(
    "oid_b1_base",
    "buyer.checkSellability",
    { productId: asProductId("prod_ready_01"), qty: 1 },
    FIXED_NOW + 210,
  );
  assert.deepEqual([sellability.sellable, sellability.availableReadyUnits], [true, 1]);
  assertNoSensitiveLeak(sellability, { forbiddenKeys: BUYER_FORBIDDEN_KEYS, forbiddenValues: buyerSecrets, label: "buyer.checkSellability" });

  const readyOrder = await h.buyer<{ order: { _id: string; status: string }; payment: { status: string }; prepay: { prepayId: string } }>(
    "oid_b1_base",
    "buyer.createOrder",
    { productId: "prod_ready_01", receiverAddrId: f.b1AddrId, qty: 1 },
    FIXED_NOW + 220,
  );
  assert.deepEqual([readyOrder.order.status, readyOrder.payment.status, Boolean(readyOrder.prepay.prepayId)], ["unpaid", "init", true]);
  assertNoSensitiveLeak(readyOrder, { forbiddenKeys: BUYER_FORBIDDEN_KEYS, forbiddenValues: buyerSecrets, label: "buyer.createOrder(ready_stock)" });

  const repeatOrder = await h.buyer<{ order: { _id: string; preferredWeaverShortCode?: string }; payment: { mchId: string } }>(
    "oid_b1_base",
    "buyer.createOrder",
    { productId: "prod_mto_01", receiverAddrId: f.b1AddrId, qty: 1, preferredWeaverShortCode: "ZJ26101" },
    FIXED_NOW + 230,
  );
  assert.equal(repeatOrder.order.preferredWeaverShortCode, "ZJ26101");
  assertNoSensitiveLeak(repeatOrder, { forbiddenKeys: BUYER_FORBIDDEN_KEYS, forbiddenValues: buyerSecrets, label: "buyer.createOrder(repeat)" });

  // Pay repeatOrder & dispatch to w1 so weaver + reviewer + buyer passport flows run deterministically
  const wxCrypto = createWxPayTestCrypto();
  const signedPay = makeSignedWxPayEvent({
    payload: {
      out_trade_no: `WXTZ_${repeatOrder.order._id}`,
      transaction_id: "wx_tx_pr00_01",
      trade_state: "SUCCESS",
      mchid: repeatOrder.payment.mchId,
      amount: { total: 5800 },
    },
    platformPrivateKeyPem: wxCrypto.privateKey,
    apiV3Key: wxCrypto.apiV3Key,
    nowUtcMs: FIXED_NOW + 300,
  });
  const payRes = await h.callOk<{ packageId: string }>("webhook.wxpay", signedPay, {
    nowUtcMs: FIXED_NOW + 300,
    invocationSource: "http_gateway",
    wxpayMchId: repeatOrder.payment.mchId,
    webhookSecrets: { wxpayPlatformPublicKeyPem: wxCrypto.publicKey, wxpayApiV3Key: wxCrypto.apiV3Key },
  });
  const pkgId = asPackageId(payRes.packageId);
  await h.admin("admin.releaseCoolingPackage", { packageId: pkgId }, FIXED_NOW + 350);
  await h.cron("cron.dispatchTick", {}, FIXED_NOW + 400);

  const buyerOrders = await h.buyer<{ orders: Array<{ order: { _id: string }; weaverShortCode?: string; weaverProvince?: string }>; defaultAddress: { _id: string } | null }>(
    "oid_b1_base",
    "buyer.listOrders",
    { limit: 20 },
    FIXED_NOW + 450,
  );
  assert.equal(buyerOrders.orders.length, 2);
  assert.equal(buyerOrders.defaultAddress?._id, f.b1AddrId);
  const paidItem = buyerOrders.orders.find((it) => it.order._id === repeatOrder.order._id);
  assert.deepEqual([paidItem?.weaverProvince, paidItem?.weaverShortCode], ["浙江", "ZJ26101"]);
  assertNoSensitiveLeak(buyerOrders, { forbiddenKeys: BUYER_FORBIDDEN_KEYS, forbiddenValues: buyerSecrets, label: "buyer.listOrders" });

  // 2) Weaver role: login, dashboard, saveBankCard, setAcceptingOrders, respondOffer, getHeadPattern, submitFinishedWork, tickets
  const wLogin = await h.weaver<{ user: { _id: string; hasBankCard: boolean; bankCardMasked?: string } }>(
    "oid_w1_base",
    "auth.login",
    {},
    FIXED_NOW + 460,
  );
  assert.deepEqual([wLogin.user._id, wLogin.user.hasBankCard, wLogin.user.bankCardMasked], [f.w1Id, true, "**** **** **** 0123"]);
  assertNoSensitiveLeak(wLogin, { forbiddenKeys: WEAVER_FORBIDDEN_KEYS, forbiddenValues: weaverSecrets, label: "weaver auth.login" });

  const wDash = await h.weaver<{ user: { _id: string; hasBankCard: boolean }; packages: Array<{ _id: string; status: string }>; account: { payableBalanceFen: number } }>(
    "oid_w1_base",
    "weaver.dashboard",
    {},
    FIXED_NOW + 500,
  );
  assert.equal(wDash.user._id, f.w1Id);
  assert.equal(wDash.packages.some((p) => p._id === pkgId && p.status === "offered"), true);
  assertNoSensitiveLeak(wDash, { forbiddenKeys: WEAVER_FORBIDDEN_KEYS, forbiddenValues: weaverSecrets, label: "weaver.dashboard" });

  const wBank = await h.weaver<{ weaverId: string; bankCardMasked: string; bankCardLast4: string }>(
    "oid_w1_base",
    "weaver.saveBankCard",
    { realName: "陈密织女", bankName: "工商银行", bankCardNo: sentinels.plainBankCard },
    FIXED_NOW + 510,
  );
  assert.deepEqual([wBank.weaverId, wBank.bankCardLast4, wBank.bankCardMasked], [f.w1Id, "0123", "**** **** **** 0123"]);
  assertNoSensitiveLeak(wBank, { forbiddenKeys: WEAVER_FORBIDDEN_KEYS, forbiddenValues: weaverSecrets, label: "weaver.saveBankCard" });

  const wAccept = await h.weaver<{ status: string; queueSeq?: number }>(
    "oid_w1_base",
    "weaver.respondOffer",
    { packageId: pkgId, decision: "accept" },
    FIXED_NOW + 520,
  );
  assert.deepEqual([wAccept.status, wAccept.queueSeq], ["making", 1]);
  assertNoSensitiveLeak(wAccept, { forbiddenKeys: WEAVER_FORBIDDEN_KEYS, forbiddenValues: weaverSecrets, label: "weaver.respondOffer" });

  const wPattern = await h.weaver<{ pattern: { skuCode: string }; watermarkText: string }>(
    "oid_w1_base",
    "weaver.getHeadPattern",
    { packageId: pkgId },
    FIXED_NOW + 530,
  );
  assert.equal(wPattern.pattern.skuCode, asSkuCode("TZ-SASA-01"));
  assert.match(wPattern.watermarkText, /ZJ26101/);
  assertNoSensitiveLeak(wPattern, { forbiddenKeys: WEAVER_FORBIDDEN_KEYS, forbiddenValues: weaverSecrets, label: "weaver.getHeadPattern" });

  const wSubmit = await h.weaver<{ reviewId: string }>(
    "oid_w1_base",
    "weaver.submitFinishedWork",
    {
      packageId: pkgId,
      photoSlots: { frontOnScaleCard: "cloud://env/qc/front.jpg", sidePlumpness: "cloud://env/qc/side.jpg" },
      imageHashes: ["hash_f1", "hash_s1"],
    },
    FIXED_NOW + 600,
  );
  assert.ok(wSubmit.reviewId.startsWith("rev_"));
  assertNoSensitiveLeak(wSubmit, { forbiddenKeys: WEAVER_FORBIDDEN_KEYS, forbiddenValues: weaverSecrets, label: "weaver.submitFinishedWork" });

  // 3) Reviewer role: login, listPending, getCard (shipment_qc + funnel_portfolio redaction), decide, listHistory
  await h.db.insert(
    COLLECTIONS.PHOTO_REVIEWS,
    mkReview("rev_funnel_pr00", {
      scene: "funnel_portfolio",
      targetId: `funnel_${f.w2Id}`,
      weaverId: f.w2Id,
      skuCode: "TZ-SASA-01",
      createdAt: FIXED_NOW + 610,
      slaDeadlineAt: FIXED_NOW + 610 + 2 * HOUR_MS,
    }),
  );
  assertNoSensitiveLeak(f.revLogin, { forbiddenKeys: REVIEWER_FORBIDDEN_KEYS, forbiddenValues: reviewerSecrets, label: "reviewer.login" });

  const revPending = await h.reviewer<{ stats: { pendingCount: number }; pendingReviews: Array<{ _id: string; scene: string }> }>(
    "oid_rev_base",
    f.revToken,
    "reviewer.listPending",
    { limit: 20 },
    FIXED_NOW + 650,
  );
  assert.equal(revPending.stats.pendingCount, 2);
  assertNoSensitiveLeak(revPending, { forbiddenKeys: REVIEWER_FORBIDDEN_KEYS, forbiddenValues: reviewerSecrets, label: "reviewer.listPending" });

  const qcCard = await h.reviewer<{ _id: string; scene: string; targetId: string }>(
    "oid_rev_base",
    f.revToken,
    "reviewer.getCard",
    { reviewId: wSubmit.reviewId },
    FIXED_NOW + 660,
  );
  assert.deepEqual([qcCard._id, qcCard.scene], [wSubmit.reviewId, "shipment_qc"]);
  assertNoSensitiveLeak(qcCard, { forbiddenKeys: REVIEWER_FORBIDDEN_KEYS, forbiddenValues: reviewerSecrets, label: "reviewer.getCard(shipment_qc)" });

  const funnelCard = await h.reviewer<{ _id: string; targetId: string }>(
    "oid_rev_base",
    f.revToken,
    "reviewer.getCard",
    { reviewId: "rev_funnel_pr00" },
    FIXED_NOW + 665,
  );
  assert.equal(funnelCard.targetId, "funnel_redacted");
  assertNoSensitiveLeak(funnelCard, { forbiddenKeys: REVIEWER_FORBIDDEN_KEYS, forbiddenValues: reviewerSecrets, label: "reviewer.getCard(funnel)" });

  const revDecide = await h.reviewer<{ reviewStatus: string; verdict: string }>(
    "oid_rev_base",
    f.revToken,
    "reviewer.decide",
    { reviewId: wSubmit.reviewId, verdict: "pass", dwellMs: 2500 },
    FIXED_NOW + 700,
  );
  assert.deepEqual([revDecide.reviewStatus, revDecide.verdict], ["approved", "pass"]);
  assertNoSensitiveLeak(revDecide, { forbiddenKeys: REVIEWER_FORBIDDEN_KEYS, forbiddenValues: reviewerSecrets, label: "reviewer.decide" });

  const revHistory = await h.reviewer<{ stats: { totalDone: number; passCount: number }; decisions: Array<{ reviewId: string }> }>(
    "oid_rev_base",
    f.revToken,
    "reviewer.listHistory",
    { limit: 20 },
    FIXED_NOW + 710,
  );
  assert.deepEqual([revHistory.stats.totalDone, revHistory.stats.passCount, revHistory.decisions.length], [1, 1, 1]);
  assertNoSensitiveLeak(revHistory, { forbiddenKeys: REVIEWER_FORBIDDEN_KEYS, forbiddenValues: reviewerSecrets, label: "reviewer.listHistory" });

  // Bind bag sticker & verify buyer.claimPassport double-blind response
  await h.db.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
    _id: asBagStickerId("stk_BAG-PR00-01"),
    code: "BAG-PR00-01",
    weaverId: f.w1Id,
    batchId: asBagStickerBatchId("B_PR00"),
    status: "bound",
    boundPackageId: pkgId,
    version: 1,
  });
  await patchDoc<OrderPackageDoc>(h.db, COLLECTIONS.ORDER_PACKAGES, pkgId, (p) => ({
    ...p,
    bagQrCode: "BAG-PR00-01",
  }));
  const passport = await h.buyer<{ bagQrCode: string; weaverProvince: string; weaverShortCode: string; canRepeatOrder: boolean }>(
    "oid_b1_base",
    "buyer.claimPassport",
    { bagQrCode: "BAG-PR00-01" },
    FIXED_NOW + 750,
  );
  assert.deepEqual([passport.bagQrCode, passport.weaverProvince, passport.weaverShortCode, passport.canRepeatOrder], ["BAG-PR00-01", "浙江", "ZJ26101", true]);
  assertNoSensitiveLeak(passport, { forbiddenKeys: BUYER_FORBIDDEN_KEYS, forbiddenValues: buyerSecrets, label: "buyer.claimPassport" });

  // 4) Admin role: overview, listWeavers, listReviewers, getSettingsSnapshot, listDeviceSessions, liveSafeStockPlan, system.health
  const adminOverview = await h.admin<{ envStage: string; readyToShipCount: number }>("admin.overview", {}, FIXED_NOW + 800);
  assert.equal(typeof adminOverview.readyToShipCount, "number");
  assertNoSensitiveLeak(adminOverview, { forbiddenKeys: GLOBAL_FORBIDDEN_KEYS, forbiddenValues: globalSecrets, label: "admin.overview" });

  const adminWeavers = await h.admin<{ weavers: Array<{ userId: string; weaverNo: string }> }>("admin.listWeavers", {}, FIXED_NOW + 810);
  assert.equal(adminWeavers.weavers.length, 2);
  assertNoSensitiveLeak(adminWeavers, { forbiddenKeys: GLOBAL_FORBIDDEN_KEYS, forbiddenValues: globalSecrets, label: "admin.listWeavers" });

  const adminReviewers = await h.admin<Array<{ username: string }>>("admin.listReviewers", {}, FIXED_NOW + 820);
  assert.equal(adminReviewers.length, 2);
  assertNoSensitiveLeak(adminReviewers, { forbiddenKeys: GLOBAL_FORBIDDEN_KEYS, forbiddenValues: globalSecrets, label: "admin.listReviewers" });

  const adminSettings = await h.admin<{ devices: unknown[] }>("admin.getSettingsSnapshot", {}, FIXED_NOW + 830);
  assert.equal(adminSettings.devices.length, 1);
  assertNoSensitiveLeak(adminSettings, { forbiddenKeys: GLOBAL_FORBIDDEN_KEYS, forbiddenValues: globalSecrets, label: "admin.getSettingsSnapshot" });

  const adminDevices = await h.admin<unknown[]>("admin.listDeviceSessions", {}, FIXED_NOW + 840);
  assert.equal(adminDevices.length, 1);
  assertNoSensitiveLeak(adminDevices, { forbiddenKeys: GLOBAL_FORBIDDEN_KEYS, forbiddenValues: globalSecrets, label: "admin.listDeviceSessions" });

  const health = await h.callOk<{ ok: boolean; service: string; collections: number }>("system.health", {}, { nowUtcMs: FIXED_NOW + 850 });
  assert.deepEqual([health.ok, health.service, health.collections], [true, "wxtz-api", 30]);
});

test("PR-00 baseline: cross-role, unauthenticated, workstation-scope, and IDOR/address-isolation rejection matrix", async () => {
  const f = await seedFourRoleBaselineFixture();
  const { h } = f;

  // Unauthenticated calls must fail closed across all protected role endpoints
  for (const action of [
    "weaver.dashboard",
    "buyer.listOrders",
    "buyer.createOrder",
    "reviewer.listPending",
    "admin.overview",
    "admin.listWeavers",
    "cron.dispatchTick",
    "webhook.wxpay",
  ] as const) {
    const err = await h.callErr(action, {}, { nowUtcMs: FIXED_NOW + 100 });
    assert.equal(err.code, ERROR_CODES.FORBIDDEN, `unauthenticated ${action} must return FORBIDDEN`);
  }

  // Buyer cannot call weaver, reviewer, admin, or cron actions
  for (const action of ["weaver.dashboard", "weaver.setAcceptingOrders", "reviewer.listPending", "admin.overview", "admin.listWeavers", "cron.dispatchTick"] as const) {
    const err = await h.buyerErr("oid_b1_base", action, {}, FIXED_NOW + 120);
    assert.equal(err.code, ERROR_CODES.FORBIDDEN, `buyer calling ${action} must return FORBIDDEN`);
  }
  assert.equal(
    (await h.buyerErr("oid_b1_base", "reviewer.login", { username: "rev_base_01", password: f.sentinels.reviewerPassword }, FIXED_NOW + 122)).code,
    ERROR_CODES.FORBIDDEN,
    "buyer calling reviewer.login with valid credentials must return FORBIDDEN",
  );

  // Weaver cannot call buyer, reviewer (without reviewerToken), admin, or cron actions
  for (const action of ["buyer.listOrders", "buyer.createOrder", "buyer.saveAddress", "reviewer.listPending", "admin.overview", "admin.listWeavers", "cron.dispatchTick"] as const) {
    const err = await h.weaverErr("oid_w1_base", action, {}, FIXED_NOW + 130);
    assert.equal(err.code, ERROR_CODES.FORBIDDEN, `weaver calling ${action} must return FORBIDDEN`);
  }

  // Reviewer token cannot escalate to admin or access buyer endpoints
  assert.equal(
    (await h.callErr("admin.overview", {}, { adminToken: f.revToken, nowUtcMs: FIXED_NOW + 140 })).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.callErr("admin.listReviewers", {}, { adminToken: f.revToken, nowUtcMs: FIXED_NOW + 140 })).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.callErr("buyer.listOrders", {}, { app: "mp-weaver", openid: "oid_rev_base", reviewerToken: f.revToken, nowUtcMs: FIXED_NOW + 140 })).code,
    ERROR_CODES.FORBIDDEN,
  );

  // Admin token cannot impersonate weaver, buyer, or reviewer
  for (const action of ["weaver.dashboard", "buyer.listOrders", "reviewer.listPending"] as const) {
    const err = await h.callErr(action, {}, { adminToken: h.adminToken, nowUtcMs: FIXED_NOW + 150 });
    assert.equal(err.code, ERROR_CODES.FORBIDDEN, `admin calling ${action} must return FORBIDDEN`);
  }
  assert.equal(
    (await h.reviewerErr("oid_rev_base", h.adminToken, "reviewer.listPending", {}, FIXED_NOW + 155)).code,
    ERROR_CODES.FORBIDDEN,
  );

  // Workstation device token is blocked from admin_only endpoints while permitted on admin_or_workstation
  const expiredAdmin = signAdminJwt({ sub: "usr_admin_exp", role: "admin", exp: FIXED_NOW - 1000 }, TEST_SECRET);
  assert.equal(
    (await h.callErr("admin.overview", {}, { adminToken: expiredAdmin, nowUtcMs: FIXED_NOW + 160 })).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.callOk<{ groups: unknown[] }>("admin.listDoudianDispatchQueue", {}, { adminToken: f.workstationToken, invocationSource: "http_gateway", nowUtcMs: FIXED_NOW + 165 })).groups.length,
    0,
  );
  assert.equal(
    (await h.callErr("admin.updateSettings", { dispatch: { reviewSlaHours: 3 } }, { adminToken: f.workstationToken, invocationSource: "http_gateway", nowUtcMs: FIXED_NOW + 166 })).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.callErr("cron.dispatchTick", {}, { adminToken: f.workstationToken, invocationSource: "http_gateway", nowUtcMs: FIXED_NOW + 167 })).code,
    ERROR_CODES.FORBIDDEN,
  );

  // Cross-user address and resource IDOR isolation
  assert.equal(
    (await h.buyerErr("oid_b1_base", "buyer.createOrder", { productId: "prod_mto_01", receiverAddrId: f.b2AddrId, qty: 1 }, FIXED_NOW + 170)).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.buyerErr("oid_b1_base", "buyer.saveAddress", {
      addressId: f.b2AddrId,
      contactName: "越权改地址",
      contactPhone: "13911119999",
      province: "上海市",
      city: "上海市",
      district: "徐汇区",
      detail: "非法覆盖地址1号",
    }, FIXED_NOW + 172)).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.weaverErr("oid_w2_base", "weaver.saveAddress", {
      addressId: f.w1AddrId,
      contactName: "越权改织女地址",
      contactPhone: "13600002222",
      province: "江苏省",
      city: "苏州市",
      district: "姑苏区",
      detail: "非法覆盖织女地址1号",
    }, FIXED_NOW + 174)).code,
    ERROR_CODES.FORBIDDEN,
  );

  // Anti-self-review: reviewer bound to w1 must not inspect or vote on w1's own submission
  await h.db.insert(
    COLLECTIONS.PHOTO_REVIEWS,
    mkReview("rev_self_guard_01", {
      scene: "shipment_qc",
      targetId: "pkg_self_guard_01",
      weaverId: f.w1Id,
      skuCode: "TZ-SASA-01",
      createdAt: FIXED_NOW + 180,
      slaDeadlineAt: FIXED_NOW + 180 + 2 * HOUR_MS,
    }),
  );
  assert.equal(
    (await h.reviewerErr("oid_w1_base", f.selfRevToken, "reviewer.getCard", { reviewId: "rev_self_guard_01" }, FIXED_NOW + 185)).code,
    ERROR_CODES.FORBIDDEN,
  );
  assert.equal(
    (await h.reviewerErr("oid_w1_base", f.selfRevToken, "reviewer.decide", { reviewId: "rev_self_guard_01", verdict: "pass", dwellMs: 2500 }, FIXED_NOW + 186)).code,
    ERROR_CODES.FORBIDDEN,
  );
});

test("PR-00 build & smoke: cloud bundle stays under 1536 KiB, prunes unreachable non-runtime modules, and loads all dynamic routes", async () => {
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr00-build-"));
  try {
    const bundle = buildCloudArtifact({ outDir: tmpOutDir, maxColdStartMs: 500 });
    const maxBytes = Math.floor(1.5 * 1024 * 1024);
    assert.equal(bundle.ok, true);
    assert.equal(bundle.collections, 30);
    assert.equal(bundle.maxBytes, maxBytes);
    assert.ok(bundle.totalBytes <= maxBytes, `totalBytes ${bundle.totalBytes} exceeded ${maxBytes}`);
    assert.equal(bundle.headroomBytes, maxBytes - bundle.totalBytes);

    const sumDirBytes = bundle.dirBreakdown.reduce((acc: number, row: { bytes: number }) => acc + row.bytes, 0);
    assert.equal(sumDirBytes, bundle.totalBytes);

    for (const prunedRel of [
      "shared/worktreePorts.mjs",
      "shared/doudian/csvParsers.mjs",
      "shared/doudian/endpoints.mjs",
      "cloud/index.mjs",
      "cloud/cloudSdk.d.mjs",
    ]) {
      assert.equal(
        fs.existsSync(path.join(bundle.outDir, prunedRel)),
        false,
        `non-runtime file ${prunedRel} should be pruned from dist/cloud/wxtz-api`,
      );
    }

    for (const routeRel of [
      "cloud/runtime/routes/auth.mjs",
      "cloud/runtime/routes/weaver.mjs",
      "cloud/runtime/routes/reviewer.mjs",
      "cloud/runtime/routes/buyer.mjs",
      "cloud/runtime/routes/admin.mjs",
      "cloud/runtime/routes/adminDispatch.mjs",
      "cloud/runtime/routes/system.mjs",
    ]) {
      assert.equal(fs.existsSync(path.join(bundle.outDir, routeRel)), true, `missing route chunk ${routeRel}`);
    }

    const smokeMod = (await import(pathToFileURL(path.join(ROOT, "scripts/smoke-cloud-artifact.mjs")).href)) as {
      smokeCloudArtifact: (outDir?: string, opts?: { maxColdStartMs?: number }) => Promise<{
        ok: boolean;
        mjsCount: number;
        coldStartMs: number;
        collections: number | null;
      }>;
    };
    const smoke = await smokeMod.smokeCloudArtifact(bundle.outDir, { maxColdStartMs: 500 });
    assert.equal(smoke.ok, true);
    assert.equal(smoke.collections, 30);
    assert.ok(smoke.mjsCount > 0 && smoke.coldStartMs <= 500);

    // Negative check: smoke rejects a broken relative dynamic import target
    fs.writeFileSync(
      path.join(tmpOutDir, "broken_dyn.mjs"),
      'export async function load() { return import("./routes/does_not_exist.mjs"); }\n',
      "utf8",
    );
    await assert.rejects(() => smokeMod.smokeCloudArtifact(tmpOutDir, { maxColdStartMs: 500 }), /dynamic import target missing/);
  } finally {
    fs.rmSync(tmpOutDir, { recursive: true, force: true });
  }
});

test("PR-00 review regression: barrel import collector handles semicolon-less imports, direct cloudContracts/intra-shared imports, and fails closed", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr00-barrel-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "shared/contracts"), { recursive: true });
    const sharedIdx = path.join(tmpDir, "shared/index.mjs");
    const contractsIdx = path.join(tmpDir, "shared/contracts/cloudContracts.mjs");
    const sharedHelper = path.join(tmpDir, "shared/helper.mjs");
    const cloudConsumer = path.join(tmpDir, "cloud/consumer.mjs");

    const sharedRel = ["..", "shared"].join("/");
    fs.writeFileSync(sharedIdx, 'export * from "./contracts/cloudContracts.mjs"\n', "utf8");
    fs.writeFileSync(contractsIdx, 'export const CONTRACT_A = 1;\n', "utf8");
    fs.writeFileSync(sharedHelper, 'import { CONTRACT_A } from "./contracts/cloudContracts.mjs"\nexport const H = CONTRACT_A;\n', "utf8");
    fs.writeFileSync(
      cloudConsumer,
      `import { localA } from "./local.mjs"\nimport { FOO, BAR as B } from "${sharedRel}/index.mjs"\nimport { DIRECT_C } from "${sharedRel}/contracts/cloudContracts.mjs"\n`,
      "utf8",
    );

    const collected = collectBarrelNamedImports(tmpDir, [sharedIdx, contractsIdx, sharedHelper, cloudConsumer]);
    assert.ok(collected instanceof Set);
    assert.deepEqual([...collected].sort(), ["BAR", "CONTRACT_A", "DIRECT_C", "FOO"]);

    // Fail closed on namespace import, 2nd-arg dynamic import, template dynamic import, and query-string static import
    fs.writeFileSync(cloudConsumer, `import * as contracts from "${sharedRel}/contracts/cloudContracts.mjs";\n`, "utf8");
    assert.equal(collectBarrelNamedImports(tmpDir, [sharedIdx, contractsIdx, cloudConsumer]), null);

    fs.writeFileSync(cloudConsumer, `export async function f() { return import("${sharedRel}/index.mjs", {}); }\n`, "utf8");
    assert.equal(collectBarrelNamedImports(tmpDir, [sharedIdx, contractsIdx, cloudConsumer]), null);

    fs.writeFileSync(cloudConsumer, "export async function f() { return import(`" + sharedRel + "/index.mjs`); }\n", "utf8");
    assert.equal(collectBarrelNamedImports(tmpDir, [sharedIdx, contractsIdx, cloudConsumer]), null);

    fs.writeFileSync(cloudConsumer, `import { FOO } from "${sharedRel}/index.mjs?cache=1";\nexport const x = FOO;\n`, "utf8");
    assert.equal(collectBarrelNamedImports(tmpDir, [sharedIdx, contractsIdx, cloudConsumer]), null);

    for (const [label, code] of [
      ["static-esc", `import { ONLY } from "${sharedRel}/index\\u002emjs";\nexport async function load() { return ONLY; }\n`],
      ["dynamic-esc", `export async function load() { return (await import("${sharedRel}/index\\u002emjs")).ONLY; }\n`],
      ["line-cont-esc", `import { ONLY } from "${sharedRel}/\\\nindex.mjs";\nexport async function load() { return ONLY; }\n`],
      ["dowhile-asi-esc", `do {} while (false) import "${sharedRel}/index\\u002emjs";\nexport async function load() { return globalThis.__pr31SideEffect ?? 0; }\n`],
      ["u2028-asi-esc", `export const ok = 1\u2028import "${sharedRel}/index\\u002emjs";\nexport async function load() { return globalThis.__pr31SideEffect ?? 0; }\n`],
      ["spread-dyn", `export async function load() { const arr = [...[await import("${sharedRel}/index.mjs")]]; const obj = { ...await import("${sharedRel}/index.mjs") }; return obj.ONLY ?? arr[0].ONLY; }\n`],
      ["spread-direct-dyn", `export async function load() { const p = { ...import("${sharedRel}/index.mjs") }; void p; return await globalThis.__pr31Ready; }\n`],
      ["spread-esc-dyn", `export async function load() { const p = { ...import("${sharedRel}/index\\u002emjs") }; void p; return await globalThis.__pr31Ready; }\n`],
      ["concat-dyn", `export async function load() { return (await import("${sharedRel}/" + "index.mjs")).ONLY; }\n`],
    ] as const) {
      const caseDir = path.join(tmpDir, label);
      fs.mkdirSync(path.join(caseDir, "cloud"), { recursive: true });
      fs.mkdirSync(path.join(caseDir, "shared"), { recursive: true });
      const caseEntry = path.join(caseDir, "entry.mjs");
      const caseConsumer = path.join(caseDir, "cloud/consumer.mjs");
      const caseShared = path.join(caseDir, "shared/index.mjs");
      const caseOnly = path.join(caseDir, "shared/only.mjs");
      fs.writeFileSync(caseEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
      fs.writeFileSync(caseConsumer, code, "utf8");
      fs.writeFileSync(caseShared, 'export * from "./only.mjs";\n', "utf8");
      fs.writeFileSync(caseOnly, "globalThis.__pr31SideEffect = 42;\nglobalThis.__pr31Resolve?.(42);\nexport const ONLY = 42;\n", "utf8");

      assert.equal(collectBarrelNamedImports(caseDir, [caseEntry, caseConsumer]), null, `${label} must fail closed in collector`);
      assert.deepEqual(pruneUnreachableCloudModules(caseDir, caseEntry), [], `${label} must prune 0 files`);
      assert.equal(fs.existsSync(caseShared), true);
      assert.equal(fs.existsSync(caseOnly), true);
      assert.equal(await loadWithPr31Ready(caseEntry, label), 42, `${label} must still load and execute after pruning`);
    }

    const strCaseDir = path.join(tmpDir, "string-literal-no-false-positive");
    fs.mkdirSync(path.join(strCaseDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(strCaseDir, "shared"), { recursive: true });
    const strEntry = path.join(strCaseDir, "entry.mjs");
    const strConsumer = path.join(strCaseDir, "cloud/consumer.mjs");
    const strShared = path.join(strCaseDir, "shared/index.mjs");
    const strUsed = path.join(strCaseDir, "shared/used.mjs");
    const strDead = path.join(strCaseDir, "shared/dead.mjs");
    fs.writeFileSync(strEntry, 'export { msg, USED } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(
      strConsumer,
      `import { USED } from "${sharedRel}/index.mjs";\nexport const msg = 'read from "C:\\\\Users\\\\demo\\\\file.txt"';\nexport { USED };\n`,
      "utf8",
    );
    fs.writeFileSync(strShared, 'export * from "./used.mjs";\nexport * from "./dead.mjs";\n', "utf8");
    fs.writeFileSync(strUsed, "export const USED = 7;\n", "utf8");
    fs.writeFileSync(strDead, "export const DEAD = 99;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(strCaseDir, strEntry), ["shared/dead.mjs"]);
    assert.equal(fs.existsSync(strUsed), true);
    assert.equal(fs.existsSync(strDead), false);
    const strLoaded = (await import(pathToFileURL(strEntry).href)) as { USED: number; msg: string };
    assert.equal(strLoaded.USED, 7);
    assert.ok(strLoaded.msg.includes("C:\\Users\\demo\\file.txt"));
  } finally {
    delete (globalThis as Record<string, unknown>).__pr31SideEffect;
    delete (globalThis as Record<string, unknown>).__pr31Ready;
    delete (globalThis as Record<string, unknown>).__pr31Resolve;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

async function loadWithPr31Ready(entryPath: string, label: string): Promise<number> {
  const g = globalThis as Record<string, unknown>;
  g.__pr31SideEffect = 0;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  g.__pr31Ready = new Promise<number>((resolve, reject) => {
    timerId = setTimeout(() => reject(new Error(`${label} dynamic import side effect timed out`)), 5000);
    g.__pr31Resolve = (v: number) => {
      if (timerId) clearTimeout(timerId);
      resolve(v);
    };
  });
  try {
    const loaded = (await import(pathToFileURL(entryPath).href)) as { load: () => Promise<number> };
    return await loaded.load();
  } finally {
    if (timerId) clearTimeout(timerId);
  }
}

test("PR-31 adversarial regression: division after keyword property, trailing numeric dot, and control-flow regex literals never prune live dependencies", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-pr31-lex-"));
  const sharedRel = ["..", "shared"].join("/");
  try {
    for (const [label, code] of [
      [
        "div-after-default-prop",
        'export async function load() { const cfg = { default: 84 }; return cfg.default / (await import("./" + "dep.mjs")).ONLY; }\n',
      ],
      [
        "div-after-optchain-default",
        'export async function load() { const cfg = { default: 84 }; return cfg?.default / (await import("./" + "dep.mjs")).ONLY; }\n',
      ],
      [
        "div-after-private-default",
        'class C { #default = 84; async run() { return this.#default / (await import("./" + "dep.mjs")).ONLY; } }\nexport async function load() { return new C().run(); }\n',
      ],
      [
        "div-after-object-literal",
        'export async function load() { return { valueOf() { return 84; } } / (await import("./" + "dep.mjs")).ONLY; }\n',
      ],
      [
        "div-after-func-expr",
        'export async function load() { const r = function() {} / (await import("./" + "dep.mjs")).ONLY; return Number.isNaN(r) ? 42 : 0; }\n',
      ],
      [
        "div-after-of-ident",
        'export async function load() { const of = 84; return of / (await import("./" + "dep.mjs")).ONLY; }\n',
      ],
    ] as const) {
      const caseDir = path.join(tmpDir, label);
      fs.mkdirSync(path.join(caseDir, "cloud"), { recursive: true });
      const caseEntry = path.join(caseDir, "entry.mjs");
      const caseConsumer = path.join(caseDir, "cloud/consumer.mjs");
      const caseDep = path.join(caseDir, "cloud/dep.mjs");
      fs.writeFileSync(caseEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
      fs.writeFileSync(caseConsumer, code, "utf8");
      fs.writeFileSync(caseDep, "export const ONLY = 2;\n", "utf8");

      assert.equal(collectBarrelNamedImports(caseDir, [caseEntry, caseConsumer]), null, `${label} must fail closed in collector`);
      assert.deepEqual(pruneUnreachableCloudModules(caseDir, caseEntry), [], `${label} must prune 0 files`);
      assert.equal(fs.existsSync(caseDep), true, `${label} must keep dep.mjs`);
      const loaded = (await import(pathToFileURL(caseEntry).href)) as { load: () => Promise<number> };
      assert.equal(await loaded.load(), 42, `${label} runtime load must succeed`);
    }

    for (const [label, code, expectPruned, expectSideEffect] of [
      [
        "num-dot-side-effect",
        'const n = 1.\nimport "./dep.mjs";\nexport async function load() { return n + (globalThis.__pr31SideEffect ?? 0); }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "num-dot-dynamic",
        'const n = 1.\nimport("./dep.mjs");\nexport async function load() { return n + (await globalThis.__pr31Ready); }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "num-dot-escaped",
        'const n = 1.\nimport "./dep\\u002emjs";\nexport async function load() { return n + (globalThis.__pr31SideEffect ?? 0); }\n',
        [],
        41,
      ],
      [
        "if-regex-quote-import",
        'if (true) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "while-regex-quote-import",
        'while (false) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "for-regex-quote-import",
        'for (; false; ) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "for-of-regex-quote-import",
        'for (const x of /[\']/.exec("\'") ?? []) void x; import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "for-await-regex-quote-import",
        'export async function load() { for await (const x of [/[\']/]) void x; return ONLY + 1; }\nimport { ONLY } from "./dep.mjs";\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "dowhile-regex-quote-import",
        'do {} while (false) /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "fn-decl-regex-quote-import",
        'function f() {} /[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { f(); return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "arrow-asi-regex-quote-import",
        'const f = () => {}\n/[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { f(); return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "import-asi-regex-quote-import",
        'import "./side.mjs"\n/[\']/.test("ok"); import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "u2028-line-comment-import",
        '// comment with line separator\u2028import { ONLY } from "./dep.mjs";\nexport async function load() { return ONLY + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
      [
        "import-from-ident",
        'import from from "./dep.mjs";\nexport async function load() { return from + 1; }\n',
        ["cloud/dead.mjs"],
        41,
      ],
    ] as const) {
      const caseDir = path.join(tmpDir, label);
      fs.mkdirSync(path.join(caseDir, "cloud"), { recursive: true });
      const caseEntry = path.join(caseDir, "entry.mjs");
      const caseConsumer = path.join(caseDir, "cloud/consumer.mjs");
      const caseDep = path.join(caseDir, "cloud/dep.mjs");
      const caseSide = path.join(caseDir, "cloud/side.mjs");
      const caseDead = path.join(caseDir, "cloud/dead.mjs");
      fs.writeFileSync(caseEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
      fs.writeFileSync(caseConsumer, code, "utf8");
      fs.writeFileSync(
        caseDep,
        `globalThis.__pr31SideEffect = ${expectSideEffect};\nglobalThis.__pr31Resolve?.(${expectSideEffect});\nexport const ONLY = ${expectSideEffect};\nexport default ${expectSideEffect};\n`,
        "utf8",
      );
      if (label === "import-asi-regex-quote-import") {
        fs.writeFileSync(caseSide, "export const SIDE = 1;\n", "utf8");
      }
      fs.writeFileSync(caseDead, "export const DEAD = 0;\n", "utf8");

      assert.deepEqual(pruneUnreachableCloudModules(caseDir, caseEntry), expectPruned, `${label} unexpected prune list`);
      assert.equal(fs.existsSync(caseDep), true, `${label} must keep dep.mjs`);
      assert.equal(await loadWithPr31Ready(caseEntry, label), 42, `${label} runtime load must succeed`);
    }

    for (const [label, code] of [
      [
        "num-dot-barrel-named",
        `const n = 1.\nimport { ONLY } from "${sharedRel}/index.mjs";\nexport async function load() { return n + ONLY; }\n`,
      ],
      [
        "paired-regex-quotes-barrel-named",
        `if (true) /[']/.test("ok");\nimport { ONLY } from "${sharedRel}/index.mjs";\nif (true) /[']/.test("ok");\nexport async function load() { return ONLY + 1; }\n`,
      ],
    ] as const) {
      const caseDir = path.join(tmpDir, label);
      fs.mkdirSync(path.join(caseDir, "cloud"), { recursive: true });
      fs.mkdirSync(path.join(caseDir, "shared"), { recursive: true });
      const caseEntry = path.join(caseDir, "entry.mjs");
      const caseConsumer = path.join(caseDir, "cloud/consumer.mjs");
      const caseShared = path.join(caseDir, "shared/index.mjs");
      const caseOnly = path.join(caseDir, "shared/only.mjs");
      const caseDead = path.join(caseDir, "shared/dead.mjs");
      fs.writeFileSync(caseEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
      fs.writeFileSync(caseConsumer, code, "utf8");
      fs.writeFileSync(caseShared, 'export * from "./only.mjs";\nexport * from "./dead.mjs";\n', "utf8");
      fs.writeFileSync(caseOnly, "export const ONLY = 41;\n", "utf8");
      fs.writeFileSync(caseDead, "export const DEAD = 0;\n", "utf8");

      const collected = collectBarrelNamedImports(caseDir, [caseEntry, caseConsumer]);
      assert.ok(collected instanceof Set, `${label} should collect named barrel imports`);
      assert.deepEqual([...collected], ["ONLY"]);
      assert.deepEqual(pruneUnreachableCloudModules(caseDir, caseEntry), ["shared/dead.mjs"]);
      assert.equal(fs.existsSync(caseOnly), true);
      assert.equal(fs.existsSync(caseDead), false);
      const loaded = (await import(pathToFileURL(caseEntry).href)) as { load: () => Promise<number> };
      assert.equal(await loaded.load(), 42);
    }

    const memberDir = path.join(tmpDir, "member-ident-ending-digit");
    fs.mkdirSync(path.join(memberDir, "cloud"), { recursive: true });
    const memberEntry = path.join(memberDir, "entry.mjs");
    const memberConsumer = path.join(memberDir, "cloud/consumer.mjs");
    const memberDead = path.join(memberDir, "cloud/dead.mjs");
    fs.writeFileSync(memberEntry, 'export { v } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(memberConsumer, 'const obj1 = { import: (s) => s };\nexport const v = obj1.\nimport("./dead.mjs");\n', "utf8");
    fs.writeFileSync(memberDead, "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(memberDir, memberEntry), ["cloud/dead.mjs"]);
    assert.equal(fs.existsSync(memberDead), false);
    const memberLoaded = (await import(pathToFileURL(memberEntry).href)) as { v: string };
    assert.equal(memberLoaded.v, "./dead.mjs");

    for (const [label, code] of [
      ["dyn-import-newline-block", 'export function load() { import("./" + "dep.mjs")\n{ console.log("block ran"); } return 42; }\n'],
      ["let-asi-regex-quote", 'export async function load() { let a\n/\'/.test("s"); const v = await import("./" + "dep.mjs"); /\'/.test("s"); return v.ONLY * 21; }\n'],
      ["non-bmp-unicode-div", 'export async function load() { const \u{10400} = 84; const name = "./dep.mjs"; return \u{10400} / (await import(name)).ONLY; }\n'],
    ] as const) {
      const caseDir = path.join(tmpDir, label);
      fs.mkdirSync(path.join(caseDir, "cloud"), { recursive: true });
      const caseEntry = path.join(caseDir, "entry.mjs");
      const caseConsumer = path.join(caseDir, "cloud/consumer.mjs");
      const caseDep = path.join(caseDir, "cloud/dep.mjs");
      fs.writeFileSync(caseEntry, 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
      fs.writeFileSync(caseConsumer, code, "utf8");
      fs.writeFileSync(caseDep, "export const ONLY = 2;\n", "utf8");
      assert.deepEqual(pruneUnreachableCloudModules(caseDir, caseEntry), [], `${label} must fail closed`);
      assert.equal(fs.existsSync(caseDep), true, `${label} must keep dep.mjs`);
      const loaded = (await import(pathToFileURL(caseEntry).href)) as { load: () => Promise<number> | number };
      assert.equal(await loaded.load(), 42);
    }

    const methodDir = path.join(tmpDir, "real-method-named-import");
    fs.mkdirSync(path.join(methodDir, "cloud"), { recursive: true });
    fs.writeFileSync(path.join(methodDir, "entry.mjs"), 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(path.join(methodDir, "cloud/consumer.mjs"), 'const o = { import(x) { return x; } };\nclass C { async import(x) { return x; } }\nexport function load() { return o.import(42) + (new C() ? 0 : 1); }\n', "utf8");
    fs.writeFileSync(path.join(methodDir, "cloud/dead.mjs"), "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(methodDir, path.join(methodDir, "entry.mjs")), ["cloud/dead.mjs"]);

    const barrelDir = path.join(tmpDir, "barrel-semicolonless-async-fn");
    fs.mkdirSync(path.join(barrelDir, "cloud"), { recursive: true });
    fs.mkdirSync(path.join(barrelDir, "shared"), { recursive: true });
    fs.writeFileSync(path.join(barrelDir, "entry.mjs"), 'export { load } from "./cloud/consumer.mjs";\n', "utf8");
    fs.writeFileSync(path.join(barrelDir, "cloud/consumer.mjs"), `import { B } from "${sharedRel}/index.mjs";\nexport function load() { return B; }\n`, "utf8");
    fs.writeFileSync(path.join(barrelDir, "shared/index.mjs"), 'export * from "./example.mjs";\nexport * from "./dead.mjs";\n', "utf8");
    fs.writeFileSync(path.join(barrelDir, "shared/example.mjs"), "export const A = 1\nasync function init() {} export const B = 42;\n", "utf8");
    fs.writeFileSync(path.join(barrelDir, "shared/dead.mjs"), "export const DEAD = 0;\n", "utf8");
    assert.deepEqual(pruneUnreachableCloudModules(barrelDir, path.join(barrelDir, "entry.mjs")), ["shared/dead.mjs"]);
    assert.equal(fs.existsSync(path.join(barrelDir, "shared/example.mjs")), true);
    const barrelMod = (await import(pathToFileURL(path.join(barrelDir, "entry.mjs")).href)) as { load: () => number };
    assert.equal(barrelMod.load(), 42);

    const bareDir = path.join(tmpDir, "bare-escaped-and-template");
    fs.mkdirSync(path.join(bareDir, "cloud"), { recursive: true });
    for (const [label, src] of [
      ["esc-dyn", 'export function load() { return import("missing\\u002dpkg"); }\n'],
      ["tpl-dyn", "export function load() { return import(`missing-pkg`); }\n"],
      ["opts-dyn", 'export function load() { return import("missing-pkg", {}); }\n'],
      ["esc-side", 'import "missing\\u002dpkg";\nexport const x = 1;\n'],
    ] as const) {
      const d = path.join(bareDir, label);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "entry.mjs"), src, "utf8");
      assert.throws(() => assertNoUndeclaredBareImports(d, {}), /missing-pkg/, `${label} must reject undeclared bare pkg`);
    }
    const builtinDir = path.join(bareDir, "esc-builtin");
    fs.mkdirSync(builtinDir, { recursive: true });
    fs.writeFileSync(path.join(builtinDir, "entry.mjs"), 'export function load() { return import("node\\u003afs"); }\n', "utf8");
    assert.doesNotThrow(() => assertNoUndeclaredBareImports(builtinDir, {}));

    const smokeMod = (await import(pathToFileURL(path.join(ROOT, "scripts/smoke-cloud-artifact.mjs")).href)) as {
      smokeCloudArtifact: (outDir?: string, opts?: { maxColdStartMs?: number }) => Promise<{ ok: boolean }>;
    };
    const smokeDir = path.join(tmpDir, "smoke-esc-and-comment");
    fs.mkdirSync(smokeDir, { recursive: true });
    fs.writeFileSync(path.join(smokeDir, "package.json"), '{"name":"t","private":true}\n', "utf8");
    fs.writeFileSync(path.join(smokeDir, "entry.mjs"), 'export const doctor = async () => ({ ok: true });\nexport const main = async () => ({ ok: true, data: { ok: true, collections: 1 } });\n', "utf8");
    fs.writeFileSync(path.join(smokeDir, "index.js"), '"use strict";\nexports.main = async () => ({ ok: true, data: { ok: true, collections: 1 } });\n', "utf8");
    fs.writeFileSync(path.join(smokeDir, "comment_only.mjs"), '// import("./routes/missing.mjs")\nexport const ok = 1;\n', "utf8");
    assert.equal((await smokeMod.smokeCloudArtifact(smokeDir, { maxColdStartMs: 500 })).ok, true);
    fs.writeFileSync(path.join(smokeDir, "esc_missing.mjs"), 'export const load = () => import("./routes/does_not_exist\\u002emjs");\n', "utf8");
    await assert.rejects(() => smokeMod.smokeCloudArtifact(smokeDir, { maxColdStartMs: 500 }), /dynamic import target missing.*does_not_exist\.mjs/s);
  } finally {
    delete (globalThis as Record<string, unknown>).__pr31SideEffect;
    delete (globalThis as Record<string, unknown>).__pr31Ready;
    delete (globalThis as Record<string, unknown>).__pr31Resolve;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

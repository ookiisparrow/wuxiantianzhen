import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, asPackageId, isValidWeaverShortCode, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";
import { reconcileWeaverAccount } from "../index.ts";
import { SEED, seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { makeSimWeavers } from "../../../../scripts/sim/_lib/twinFixtures.ts";
import { createHarness } from "./_helpers.ts";

test("Dev seed drives every admin workspace and the core mini-program flows without errors", async () => {
  const now = Date.UTC(2026, 10, 30, 6, 0, 0);
  const h = createHarness({ now, extra: { allowPlaintextPhoneLogin: true } });
  await seedDevBaseline(h.db, { nowUtcMs: now, bankCryptoSecret: h.bankKey });
  for (const w of [SEED.weaverLive.userId, SEED.weaverMp.userId]) assert.equal((await reconcileWeaverAccount(h.db, w)).ok, true);
  assert.ok((await h.admin("admin.liveSafeStockPlan", { horizonDays: 5 }))["TZ-SASA-01"].totalSafeQty > 0);
  const ov = await h.admin("admin.overview");
  assert.deepEqual([ov.readyToShipCount, ov.manualHoldPackages.length, ov.escalatedReviews[0]._id, ov.funnelCandidates[0].userId], [1, 1, SEED.reviews.escalated, SEED.candidate.userId]);
  assert.equal((await h.admin("admin.exportSupplierYarnCsv", { weekKey: SEED.yarnWeekKey })).exportedClaimCount, 1);
  assert.match((await h.admin("admin.exportBankPayoutCsv")).csvContent, /6214830012348821/);
  await h.admin("admin.arbitratePhotoReview", { reviewId: SEED.reviews.escalated, approve: true });
  await h.admin("admin.reassignManualHold", { packageId: SEED.packages.manualHold });
  await h.admin("admin.funnelApproveContract", { userId: SEED.candidate.userId, weaverNo: SEED.candidate.weaverNo });
  await h.admin("admin.shipStarterKit", { userId: SEED.candidate.userId, trackingNo: "ZT_KIT_TEST" });
  const mpRev = { invocationSource: "mp_client" as const };
  await h.weaver(SEED.candidate.openid, "weaver.confirmStarterKitReceived", {}, mpRev);
  assert.ok((await h.weaver(SEED.weaverLive.openid, "weaver.getHeadPattern", { packageId: SEED.packages.making }, mpRev)).pattern.parts.length > 0);
  const dash = await h.weaver(SEED.weaverLive.openid, "weaver.dashboard", {}, mpRev);
  assert.deepEqual([dash.user.bankCardEncrypted, dash.user.bankCardMasked], [undefined, "**** **** **** 8821"]);
  const revLogin = await h.weaver("oid_seed_reviewer_guest", "reviewer.login", { username: SEED.reviewer.username, password: SEED.reviewer.password }, mpRev);
  const reviewerToken = revLogin.token as string;
  assert.equal("passwordHash" in revLogin.reviewer, false);
  const pendingData = await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.listPending", {}, mpRev);
  const seededItem = pendingData.pendingReviews.find((r: { _id: string }) => r._id === SEED.reviews.reviewerPending);
  assert.ok(pendingData.pendingReviews.length >= 3 && seededItem);
  assert.deepEqual(["weaverId" in seededItem, seededItem.customEmbroideryText, seededItem.skuName], [false, "L.M", "天真宝宝·sasa 挂件"]);
  assert.equal("weaverId" in (await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.getCard", { reviewId: SEED.reviews.reviewerPending }, mpRev)), false);
  assert.equal((await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.decide", { reviewId: SEED.reviews.reviewerPending, verdict: "exquisite", dwellMs: 2500 }, mpRev)).reviewStatus, "approved");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(SEED.packages.reviewerPending)))?.status, "awaiting_seal");
  const histData = await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.listHistory", {}, mpRev);
  assert.deepEqual([histData.decisions.length, histData.stats.todayDone, histData.stats.exquisiteCount], [3, 3, 11]);
  const order = await h.buyer(SEED.buyer.openid, "buyer.createOrder", { productId: "prod_sasa_mto", receiverAddrId: "addr_b_demo_01", qty: 1 }, mpRev);
  await h.internal("webhook.wxpay", { orderId: order.order._id, wxTransactionId: "WX_SEED_TEST" });
  assert.ok((await h.cron<{ dispatchedCount: number }>("cron.dispatchTick")).dispatchedCount >= 1);
  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, SEED.candidate.userId))?.funnelStage, "approved");
});

test("makeSimWeavers generates non-4 short codes accepted by admin.upsertWeaverProfile", async () => {
  const now = Date.UTC(2026, 11, 12, 3, 0, 0);
  const h = createHarness({ now });
  const batchA = makeSimWeavers({ idPrefix: "sim", noBase: 26100, phonePrefix: "1381100", addrPrefix: "addr_twin", streetBase: 100 });
  const batchB = makeSimWeavers({ idPrefix: "simd", noBase: 26200, phonePrefix: "1382200", addrPrefix: "addr_simd", streetBase: 200 });
  assert.deepEqual(batchA.map((w) => w.weaverNo), ["ZJ26101", "ZJ26102", "ZJ26103", "ZJ26105", "ZJ26106"]);
  assert.deepEqual(batchB.map((w) => w.weaverNo), ["ZJ26201", "ZJ26202", "ZJ26203", "ZJ26205", "ZJ26206"]);
  for (const w of [...batchA, ...batchB]) {
    assert.equal(isValidWeaverShortCode(w.weaverNo), true, `invalid weaverNo: ${w.weaverNo}`);
  }
  for (const w of batchA) {
    const res = await h.admin<{ user: UserDoc }>("admin.upsertWeaverProfile", {
      userId: w.userId,
      phone: w.phone,
      realName: w.realName,
      nickname: w.realName,
      weaverNo: w.weaverNo,
      regionCode: "jzh",
      pool: "live",
      shippingMode: "auto_pickup",
      doudianShopId: "D1",
      doudianAddrSyncState: "synced",
      acceptingOrders: true,
      dailyCapacityMin: 480,
      creditScore: 120,
      sendAddress: { province: w.province, city: w.city, district: w.district, detail: w.detail, contactName: w.realName, contactPhone: w.phone },
    });
    assert.equal(res.user.weaverNo, w.weaverNo);
  }
});
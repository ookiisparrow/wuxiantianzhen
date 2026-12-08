import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, type UserDoc } from "@wxtz/shared";
import { reconcileWeaverAccount } from "../index.ts";
import { SEED, seedDevBaseline } from "../../../../scripts/dev/seed.ts";
import { createHarness } from "./_helpers.ts";

/**
 * The dev/verify seed is what humans click through. If a schema or service change
 * makes the seed unusable, this test fails before anyone opens the admin console.
 */
test("Dev seed drives every admin workspace and the core mini-program flows without errors", async () => {
  const now = Date.UTC(2026, 10, 30, 6, 0, 0);
  const h = createHarness({ now, extra: { allowPlaintextPhoneLogin: true } });
  await seedDevBaseline(h.db, { nowUtcMs: now, bankCryptoSecret: h.bankKey });

  for (const w of [SEED.weaverLive.userId, SEED.weaverMp.userId]) {
    assert.equal((await reconcileWeaverAccount(h.db, w)).ok, true);
  }

  // Workspace 1-6 read paths.
  const plan = await h.admin("admin.liveSafeStockPlan", { horizonDays: 5 });
  assert.ok(plan["TZ-SASA-01"].totalSafeQty > 0);
  const overview = await h.admin("admin.overview");
  assert.equal(overview.readyToShipCount, 1);
  assert.equal(overview.manualHoldPackages.length, 1);
  assert.equal(overview.escalatedReviews[0]._id, SEED.reviews.escalated);
  assert.equal(overview.funnelCandidates[0].userId, SEED.candidate.userId);
  const yarnCsv = await h.admin("admin.exportSupplierYarnCsv", { weekKey: SEED.yarnWeekKey });
  assert.equal(yarnCsv.exportedClaimCount, 1);
  const bankCsv = await h.admin("admin.exportBankPayoutCsv");
  assert.match(bankCsv.csvContent, /6214830012348821/);

  // Write paths seeded for manual testing.
  await h.admin("admin.arbitratePhotoReview", { reviewId: SEED.reviews.escalated, approve: true });
  await h.admin("admin.reassignManualHold", { packageId: SEED.packages.manualHold });
  await h.admin("admin.funnelApproveContract", { userId: SEED.candidate.userId, weaverNo: SEED.candidate.weaverNo });
  await h.admin("admin.shipStarterKit", { userId: SEED.candidate.userId, trackingNo: "ZT_KIT_TEST" });
  await h.weaver(SEED.candidate.openid, "weaver.confirmStarterKitReceived", {}, { invocationSource: "mp_client" });

  // Weaver head-of-queue pattern and dashboard masking.
  const pattern = await h.weaver(SEED.weaverLive.openid, "weaver.getHeadPattern", { packageId: SEED.packages.making }, { invocationSource: "mp_client" });
  assert.ok(pattern.pattern.parts.length > 0);
  const dash = await h.weaver(SEED.weaverLive.openid, "weaver.dashboard", {}, { invocationSource: "mp_client" });
  assert.equal(dash.user.bankCardEncrypted, undefined);
  assert.equal(dash.user.bankCardMasked, "**** **** **** 8821");

  // Seeded reviewer account logs in on mp-weaver (no users record needed) and approves pending review in 1 decision.
  const mpRev = { invocationSource: "mp_client" as const };
  const revLogin = await h.weaver("oid_seed_reviewer_guest", "reviewer.login", {
    username: SEED.reviewer.username,
    password: SEED.reviewer.password,
  }, mpRev);
  const reviewerToken = revLogin.token as string;
  assert.equal("passwordHash" in revLogin.reviewer, false);

  const pendingData = await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.listPending", {}, mpRev);
  assert.ok(pendingData.pendingReviews.length >= 3);
  const seededItem = pendingData.pendingReviews.find((r: { _id: string }) => r._id === SEED.reviews.reviewerPending);
  assert.ok(seededItem);
  assert.equal("weaverId" in seededItem, false);
  assert.equal(seededItem.customEmbroideryText, "L.M");
  assert.equal(seededItem.skuName, "天真宝宝·sasa 挂件");

  const cardData = await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.getCard", { reviewId: SEED.reviews.reviewerPending }, mpRev);
  assert.equal("weaverId" in cardData, false);

  const decideData = await h.reviewer(
    "oid_seed_reviewer_guest",
    reviewerToken,
    "reviewer.decide",
    { reviewId: SEED.reviews.reviewerPending, verdict: "exquisite", dwellMs: 2500 },
    mpRev,
  );
  assert.equal(decideData.reviewStatus, "approved");
  assert.equal((await h.db.get<{ _id: string; status: string }>(COLLECTIONS.ORDER_PACKAGES, SEED.packages.reviewerPending))?.status, "awaiting_seal");

  const histData = await h.reviewer("oid_seed_reviewer_guest", reviewerToken, "reviewer.listHistory", {}, mpRev);
  assert.equal(histData.decisions.length, 3);
  assert.equal(histData.stats.todayDone, 3);
  assert.equal(histData.stats.exquisiteCount, 11);

  // Buyer order -> pay -> dispatch lands on a seeded weaver.
  const order = await h.buyer(SEED.buyer.openid, "buyer.createOrder", {
    productId: "prod_sasa_mto",
    receiverAddrId: "addr_b_demo_01",
    qty: 1,
  }, mpRev);
  await h.internal("webhook.wxpay", { orderId: order.order._id, wxTransactionId: "WX_SEED_TEST" });
  const tick = await h.cron<{ dispatchedCount: number }>("cron.dispatchTick");
  assert.equal(tick.dispatchedCount >= 1, true);

  assert.equal((await h.db.get<UserDoc>(COLLECTIONS.USERS, SEED.candidate.userId))?.funnelStage, "approved");
});

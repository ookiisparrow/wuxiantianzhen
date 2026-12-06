import test from "node:test";
import assert from "node:assert/strict";
import { COLLECTIONS, DAY_MS, type UserDoc } from "@wxtz/shared";
import {
  InMemoryDb,
  createMockExternalPorts,
  dispatchCloudAction,
  reconcileWeaverAccount,
  signAdminJwt,
  type CloudRequestContext,
} from "../index.ts";
import { SEED, seedDevBaseline } from "../../../../scripts/dev/seed.ts";

const JWT = "wxtz-dev-seed-test-jwt-secret-min32chars";
const BANK = "wxtz-dev-seed-test-bank-secret-min32chars";

/**
 * The dev/verify seed is what humans click through. If a schema or service change
 * makes the seed unusable, this test fails before anyone opens the admin console.
 */
test("Dev seed drives every admin workspace and the core mini-program flows without errors", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const now = Date.UTC(2026, 10, 30, 6, 0, 0);
  await seedDevBaseline(db, { nowUtcMs: now, bankCryptoSecret: BANK });

  const adminToken = signAdminJwt({ sub: "usr_admin_test", role: "admin", exp: now + DAY_MS }, JWT);
  const ctx = (extra: Partial<CloudRequestContext> = {}): CloudRequestContext => ({
    db,
    ports,
    adminJwtSecret: JWT,
    bankCryptoSecret: BANK,
    allowPlaintextPhoneLogin: true,
    nowUtcMs: now,
    ...extra,
  });
  const admin = async (action: string, payload: Record<string, unknown> = {}) => {
    const res = await dispatchCloudAction(ctx({ adminToken }), action, payload);
    assert.equal(res.ok, true, `${action}: ${JSON.stringify(res)}`);
    return (res as { data: any }).data;
  };
  const mp = async (app: "mp-buyer" | "mp-weaver", openid: string, action: string, payload: Record<string, unknown> = {}) => {
    const res = await dispatchCloudAction(ctx({ app, openid, invocationSource: "mp_client" }), action, payload);
    assert.equal(res.ok, true, `${action}: ${JSON.stringify(res)}`);
    return (res as { data: any }).data;
  };

  // Ledger is consistent straight out of the seed.
  for (const w of [SEED.weaverLive.userId, SEED.weaverMp.userId]) {
    assert.equal((await reconcileWeaverAccount(db, w)).ok, true);
  }

  // Workspace 1-6 read paths.
  const plan = await admin("admin.liveSafeStockPlan", { horizonDays: 5 });
  assert.ok(plan["TZ-SASA-01"].totalSafeQty > 0);
  const overview = await admin("admin.overview");
  assert.equal(overview.readyToShipCount, 1);
  assert.equal(overview.manualHoldPackages.length, 1);
  assert.equal(overview.escalatedReviews[0]._id, SEED.reviews.escalated);
  assert.equal(overview.funnelCandidates[0].userId, SEED.candidate.userId);
  const yarnCsv = await admin("admin.exportSupplierYarnCsv", { weekKey: SEED.yarnWeekKey });
  assert.equal(yarnCsv.exportedClaimCount, 1);
  const bankCsv = await admin("admin.exportBankPayoutCsv");
  assert.match(bankCsv.csvContent, /6214830012348821/);

  // Write paths seeded for manual testing.
  await admin("admin.arbitratePhotoReview", { reviewId: SEED.reviews.escalated, approve: true });
  await admin("admin.reassignManualHold", { packageId: SEED.packages.manualHold });
  await admin("admin.funnelApproveContract", { userId: SEED.candidate.userId, weaverNo: SEED.candidate.weaverNo });
  await admin("admin.shipStarterKit", { userId: SEED.candidate.userId, trackingNo: "ZT_KIT_TEST" });
  await mp("mp-weaver", SEED.candidate.openid, "weaver.confirmStarterKitReceived");

  // Weaver head-of-queue pattern and dashboard masking.
  const pattern = await mp("mp-weaver", SEED.weaverLive.openid, "weaver.getHeadPattern", { packageId: SEED.packages.making });
  assert.ok(pattern.pattern.parts.length > 0);
  const dash = await mp("mp-weaver", SEED.weaverLive.openid, "weaver.dashboard");
  assert.equal(dash.user.bankCardEncrypted, undefined);
  assert.equal(dash.user.bankCardMasked, "**** **** **** 8821");

  // Seeded reviewer account logs in on mp-weaver (no users record needed) and approves pending review in 1 decision.
  const revLogin = await mp("mp-weaver", "oid_seed_reviewer_guest", "reviewer.login", {
    username: SEED.reviewer.username,
    password: SEED.reviewer.password,
  });
  const reviewerToken = revLogin.token as string;
  assert.equal("passwordHash" in revLogin.reviewer, false);

  const pendingRes = await dispatchCloudAction(
    ctx({ app: "mp-weaver", openid: "oid_seed_reviewer_guest", invocationSource: "mp_client", reviewerToken }),
    "reviewer.listPending",
    {},
  );
  assert.equal(pendingRes.ok, true);
  const pendingData = (pendingRes as { data: any }).data;
  assert.ok(pendingData.pendingReviews.length >= 3);
  const seededItem = pendingData.pendingReviews.find((r: { _id: string }) => r._id === SEED.reviews.reviewerPending);
  assert.ok(seededItem);
  assert.equal("weaverId" in seededItem, false);
  assert.equal(seededItem.customEmbroideryText, "L.M");
  assert.equal(seededItem.skuName, "天真宝宝·sasa 挂件");

  const cardRes = await dispatchCloudAction(
    ctx({ app: "mp-weaver", openid: "oid_seed_reviewer_guest", invocationSource: "mp_client", reviewerToken }),
    "reviewer.getCard",
    { reviewId: SEED.reviews.reviewerPending },
  );
  assert.equal(cardRes.ok, true);
  assert.equal("weaverId" in (cardRes as { data: any }).data, false);

  const decideRes = await dispatchCloudAction(
    ctx({ app: "mp-weaver", openid: "oid_seed_reviewer_guest", invocationSource: "mp_client", reviewerToken }),
    "reviewer.decide",
    { reviewId: SEED.reviews.reviewerPending, verdict: "exquisite", dwellMs: 2500 },
  );
  assert.equal(decideRes.ok, true);
  assert.equal((decideRes as { data: any }).data.reviewStatus, "approved");

  const revPkg = await db.get<{ _id: string; status: string }>(COLLECTIONS.ORDER_PACKAGES, SEED.packages.reviewerPending);
  assert.equal(revPkg?.status, "awaiting_seal");

  const histRes = await dispatchCloudAction(
    ctx({ app: "mp-weaver", openid: "oid_seed_reviewer_guest", invocationSource: "mp_client", reviewerToken }),
    "reviewer.listHistory",
    {},
  );
  assert.equal(histRes.ok, true);
  assert.equal((histRes as { data: any }).data.decisions.length, 3);
  assert.equal((histRes as { data: any }).data.stats.todayDone, 3);
  assert.equal((histRes as { data: any }).data.stats.exquisiteCount, 11);

  // Buyer order -> pay -> dispatch lands on a seeded weaver.
  const order = await mp("mp-buyer", SEED.buyer.openid, "buyer.createOrder", {
    productId: "prod_sasa_mto",
    receiverAddrId: "addr_b_demo_01",
    qty: 1,
  });
  const pay = await dispatchCloudAction(ctx({ invocationSource: "internal" }), "webhook.wxpay", {
    orderId: order.order._id,
    wxTransactionId: "WX_SEED_TEST",
  });
  assert.equal(pay.ok, true);
  const tick = await dispatchCloudAction(ctx({ invocationSource: "timer" }), "cron.dispatchTick", {});
  assert.equal(tick.ok, true);
  assert.equal((tick as { data: { dispatchedCount: number } }).data.dispatchedCount >= 1, true);

  const candidate = await db.get<UserDoc>(COLLECTIONS.USERS, SEED.candidate.userId);
  assert.equal(candidate?.funnelStage, "approved");
});

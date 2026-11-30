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

  // Seeded volunteer review is reachable and closes with 3 unanimous votes.
  const answers = { q1: "B", q2: "A", q3: "A", q4: "B", q5: "A" };
  for (let i = 0; i < 3; i++) {
    const openid = i === 0 ? SEED.buyer.openid : `oid_seed_vol_${i}`;
    if (i > 0) await mp("mp-buyer", openid, "auth.login", { phone: `1397000000${i}` });
    await mp("mp-buyer", openid, "volunteer.passExam", { answers });
    const pending = await mp("mp-buyer", openid, "volunteer.listPending");
    assert.ok(pending.pendingReviews.some((r: { _id: string }) => r._id === SEED.reviews.volunteerPending));
    await mp("mp-buyer", openid, "volunteer.vote", { reviewId: SEED.reviews.volunteerPending, score: 5, tags: [], dwellMs: 2500 });
  }
  const volPkg = await db.get<{ _id: string; status: string }>(COLLECTIONS.ORDER_PACKAGES, SEED.packages.volunteerReview);
  assert.equal(volPkg?.status, "awaiting_seal");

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

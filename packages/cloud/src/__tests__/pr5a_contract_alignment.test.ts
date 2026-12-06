import test from "node:test";
import assert from "node:assert/strict";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  asFen,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  InMemoryDb,
  createMockExternalPorts,
  dispatchCloudAction,
  getBlindReviewCardForReviewer,
  listPendingReviewsForReviewer,
  loginOrMergeUser,
  passPortfolioAndUnlockExamSample,
  passTrialPhotosToSampleInspect,
  recordPhysicalSampleInspection,
  releaseWaitCapacityToContract,
  requestMpBuyerRefund,
  resolvePendingRefundByAdmin,
  signAdminJwt,
  submitFinishedWork,
  submitFunnelEntryStep1,
  submitReviewerDecision,
  sweepSettleEligiblePackages,
  upsertReviewerAccount,
} from "../index.ts";

const SECRET = "wxtz-pr5a-regression-secret-2026";

test("P0-1: 7-day no-reason return (buyer_return_7d) NEVER registers returned goods into weaverStock", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 2, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_p01", phone: "13900000001", nowUtcMs: t0 })).user;
  const buyer = (await loginOrMergeUser(db, { app: "mp-buyer", openid: "oid_b_p01", phone: "13900000002", nowUtcMs: t0 })).user;

  await db.insert(COLLECTIONS.ORDERS, {
    _id: "ord_p01",
    channel: "mp_wechat",
    externalOrderId: "MP_P01",
    buyerUserId: buyer._id,
    buyerProvince: "浙江省",
    buyerCity: "杭州市",
    skuCode: "TZ-SASA-01",
    qty: 1,
    totalPaidFen: asFen(5800),
    status: "fulfilled",
    packageId: "pkg_p01",
    createdAt: t0 - 2 * DAY_MS,
    updatedAt: t0 - DAY_MS,
  });
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_p01",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_p01"],
    externalOrderIds: ["MP_P01"],
    buyerUserId: buyer._id,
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
    status: "signed",
    assignedWeaverId: weaver._id,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0 - 3 * DAY_MS,
    signedAt: t0 - DAY_MS,
    settleEligibleAt: t0 + 6 * DAY_MS,
    version: 1,
    updatedAt: t0 - DAY_MS,
  });

  const refRes = await requestMpBuyerRefund(db, {
    orderId: "ord_p01",
    buyerUserId: buyer._id,
    trigger: "buyer_return_7d",
    reason: "7天无理由退货",
    nowUtcMs: t0,
  });
  const done = await resolvePendingRefundByAdmin(db, {
    refundId: refRes._id,
    adminUserId: "usr_admin",
    approve: true,
    paymentPort: ports.payment,
    nowUtcMs: t0 + 1000,
  });
  assert.equal(done.status, "succeeded");

  const pkgAfter = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_p01");
  assert.equal(pkgAfter?.status, "returned");

  const stocks = await db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true);
  assert.equal(stocks.length, 0, "7d return ships back to ops hub, MUST NOT create weaverStock");
});

test("P0-2 & P0-3: blind reviewer redacts weaverId and blocks self-review via both weaverOpenid and boundUserId", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 3, 0, 0);

  const weaver = (
    await loginOrMergeUser(db, {
      app: "mp-weaver",
      openid: "oid_weaver_self",
      phone: "13900000010",
      nowUtcMs: t0,
    })
  ).user;

  const otherWeaver = (
    await loginOrMergeUser(db, {
      app: "mp-weaver",
      openid: "oid_weaver_other",
      phone: "13900000011",
      nowUtcMs: t0,
    })
  ).user;

  const boundRev = await upsertReviewerAccount(db, {
    username: "rev_bound_01",
    displayName: "绑定审照员",
    password: "password123",
    boundUserId: weaver._id,
    nowUtcMs: t0,
  });
  const unboundRev = await upsertReviewerAccount(db, {
    username: "rev_unbound_02",
    displayName: "独立审照员",
    password: "password456",
    nowUtcMs: t0,
  });

  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_self_guard",
    scene: "shipment_qc",
    targetId: "pkg_self_guard",
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "s1" },
    photoFileIds: ["f1", "s1"],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: t0 + 2 * HOUR_MS,
    voteCount: 0,
    status: "pending",
    version: 1,
    createdAt: t0,
  });
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_other_guard",
    scene: "shipment_qc",
    targetId: "pkg_other_guard",
    weaverId: otherWeaver._id,
    photoSlots: { frontOnScaleCard: "f2", sidePlumpness: "s2" },
    photoFileIds: ["f2", "s2"],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: t0 + 2 * HOUR_MS,
    voteCount: 0,
    status: "pending",
    version: 1,
    createdAt: t0 + 100,
  });

  // 1. Self-review blocked via boundUserId (even from a completely different guest openid!)
  const boundPending = await listPendingReviewsForReviewer(db, {
    reviewerId: boundRev._id,
    nowUtcMs: t0 + 1000,
  });
  assert.deepEqual(
    boundPending.pendingReviews.map((r) => r._id),
    ["rev_other_guard"],
  );
  await assert.rejects(
    () => getBlindReviewCardForReviewer(db, { reviewId: "rev_self_guard", reviewerId: boundRev._id }),
    (err: any) => err?.code === ERROR_CODES.FORBIDDEN,
  );
  await assert.rejects(
    () =>
      submitReviewerDecision(db, {
        reviewId: "rev_self_guard",
        reviewerId: boundRev._id,
        verdict: "pass",
        dwellMs: 2500,
        nowUtcMs: t0 + 2000,
      }),
    (err: any) => err?.code === ERROR_CODES.FORBIDDEN,
  );

  // 2. Self-review blocked via callerWeaverUserId (when weaver logs into an unbound reviewer account on her own mp-weaver openid)
  const loginAsWeaverDevice = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_weaver_self", adminJwtSecret: SECRET, nowUtcMs: t0 + 2000 },
    "reviewer.login",
    { username: unboundRev.username, password: "password456" },
  );
  assert.equal(loginAsWeaverDevice.ok, true);
  const revToken = (loginAsWeaverDevice as any).data.token as string;

  const listViaWeaverDevice = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_weaver_self", adminJwtSecret: SECRET, reviewerToken: revToken, nowUtcMs: t0 + 2100 },
    "reviewer.listPending",
    {},
  );
  assert.equal(listViaWeaverDevice.ok, true);
  assert.deepEqual(
    (listViaWeaverDevice as any).data.pendingReviews.map((r: { _id: string }) => r._id),
    ["rev_other_guard"],
  );

  const selfCardViaRouter = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_weaver_self", adminJwtSecret: SECRET, reviewerToken: revToken, nowUtcMs: t0 + 2200 },
    "reviewer.getCard",
    { reviewId: "rev_self_guard" },
  );
  assert.equal(selfCardViaRouter.ok, false);
  if (!selfCardViaRouter.ok) assert.equal(selfCardViaRouter.code, ERROR_CODES.FORBIDDEN);

  const selfDecideViaRouter = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_weaver_self", adminJwtSecret: SECRET, reviewerToken: revToken, nowUtcMs: t0 + 2300 },
    "reviewer.decide",
    { reviewId: "rev_self_guard", verdict: "pass", dwellMs: 2500 },
  );
  assert.equal(selfDecideViaRouter.ok, false);
  if (!selfDecideViaRouter.ok) assert.equal(selfDecideViaRouter.code, ERROR_CODES.FORBIDDEN);

  // 3. Blind card redacts weaverId for eligible review
  const otherCard = await dispatchCloudAction(
    { db, ports, app: "mp-weaver", openid: "oid_weaver_self", adminJwtSecret: SECRET, reviewerToken: revToken, nowUtcMs: t0 + 2400 },
    "reviewer.getCard",
    { reviewId: "rev_other_guard" },
  );
  assert.equal(otherCard.ok, true);
  assert.equal("weaverId" in (otherCard as any).data, false);
});

test("#18 & #19: 2-photo shipment QC submission, ~2s reviewer dwell guard, reject partTags validation & rework queueSeq=1", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 4, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_2p", phone: "13900000020", nowUtcMs: t0 })).user;
  await db.insert<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    _id: "pkg_2p",
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: ["ord_2p"],
    externalOrderIds: ["MP_2P"],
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
    status: "making",
    assignedWeaverId: weaver._id,
    queueSeq: 1,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0,
    version: 1,
    updatedAt: t0,
  });

  // Missing sidePlumpness -> rejected
  await assert.rejects(
    () =>
      submitFinishedWork(db, {
        packageId: "pkg_2p",
        weaverId: weaver._id,
        photoSlots: { frontOnScaleCard: "f_front", sidePlumpness: "" },
        imageHashes: [],
        nowUtcMs: t0 + 1000,
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // 2 photos succeed with requiredVotes = 1
  const sub = await submitFinishedWork(db, {
    packageId: "pkg_2p",
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "f_front", sidePlumpness: "f_side" },
    imageHashes: ["h1", "h2"],
    nowUtcMs: t0 + 2000,
  });
  assert.equal(sub.nextStatus, "photo_review");
  const rev = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, sub.reviewId!);
  assert.deepEqual(rev?.photoFileIds, ["f_front", "f_side"]);
  assert.equal(rev?.requiredVotes, 1);

  const reviewer = await upsertReviewerAccount(db, {
    username: "rev_2s_guard",
    displayName: "两秒防误触审照员",
    password: "password123",
    nowUtcMs: t0,
  });

  // dwellMs < 2000 rejected
  await assert.rejects(
    () =>
      submitReviewerDecision(db, {
        reviewId: sub.reviewId!,
        reviewerId: reviewer._id,
        verdict: "pass",
        dwellMs: 1500,
        nowUtcMs: t0 + 3000,
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // reject without partTags or with invalid tag -> rejected
  await assert.rejects(
    () =>
      submitReviewerDecision(db, {
        reviewId: sub.reviewId!,
        reviewerId: reviewer._id,
        verdict: "reject",
        partTags: [],
        dwellMs: 2200,
        nowUtcMs: t0 + 3500,
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );
  await assert.rejects(
    () =>
      submitReviewerDecision(db, {
        reviewId: sub.reviewId!,
        reviewerId: reviewer._id,
        verdict: "reject",
        partTags: ["随意瞎编的标签"],
        dwellMs: 2200,
        nowUtcMs: t0 + 3600,
      }),
    (err: any) => err?.code === ERROR_CODES.VALIDATION_ERROR,
  );

  // reject with valid partTags at dwellMs = 2200 (no 8s lock!) moves package back to making at queueSeq = 1
  const rejected = await submitReviewerDecision(db, {
    reviewId: sub.reviewId!,
    reviewerId: reviewer._id,
    verdict: "reject",
    partTags: ["尺寸超差", "收口线头"],
    dwellMs: 2200,
    nowUtcMs: t0 + 4000,
  });
  assert.equal(rejected.reviewStatus, "rejected");
  assert.equal(rejected.verdict, "reject");
  const pkgAfterReject = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_2p");
  assert.equal(pkgAfterReject?.status, "making");
  assert.equal(pkgAfterReject?.queueSeq, 1);

  // Re-submit and pass at dwellMs = 2200 -> awaiting_seal
  const sub2 = await submitFinishedWork(db, {
    packageId: "pkg_2p",
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "f_front_2", sidePlumpness: "f_side_2" },
    imageHashes: ["h3", "h4"],
    nowUtcMs: t0 + 5000,
  });
  const approved = await submitReviewerDecision(db, {
    reviewId: sub2.reviewId!,
    reviewerId: reviewer._id,
    verdict: "pass",
    dwellMs: 2200,
    nowUtcMs: t0 + 7500,
  });
  assert.equal(approved.reviewStatus, "approved");
  const pkgAfterApprove = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, "pkg_2p");
  assert.equal(pkgAfterApprove?.status, "awaiting_seal");
});

test("#10 Supply-demand gate: national silent reserve pool & closed recruitGate route to wait_capacity, admin releases to pending_contract", async () => {
  const db = new InMemoryDb();
  const ports = createMockExternalPorts();
  const t0 = Date.UTC(2026, 10, 29, 5, 0, 0);
  const adminToken = signAdminJwt({ sub: "usr_admin", role: "admin", exp: t0 + HOUR_MS }, SECRET);

  // 1. Reserve-region applicant (Sichuan) enters apply_entry silently, then lands in wait_capacity after sample inspection
  const scUser = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_sc_wait", phone: "13900000030", nowUtcMs: t0 })).user;
  const scStep1 = await submitFunnelEntryStep1(db, {
    userId: scUser._id,
    province: "四川省",
    city: "成都市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8,
    portfolioPhotoFileIds: ["p1", "p2", "p3"],
    nowUtcMs: t0,
  });
  assert.equal(scStep1.stage, "apply_entry");
  assert.equal(scStep1.silentPool, "reserve");

  await passPortfolioAndUnlockExamSample(db, { userId: scUser._id, nowUtcMs: t0 + 100 });
  await passTrialPhotosToSampleInspect(db, scUser._id, t0 + 200);
  const scSample = await recordPhysicalSampleInspection(db, {
    userId: scUser._id,
    trackingNo: "SF_SC_01",
    passed: true,
    nowUtcMs: t0 + 300,
  });
  assert.equal(scSample.stage, "wait_capacity");

  // Admin releases wait_capacity -> pending_contract via router
  const relRes = await dispatchCloudAction(
    { db, ports, adminJwtSecret: SECRET, adminToken, nowUtcMs: t0 + 400 },
    "admin.funnelReleaseWaitCapacity",
    { userId: scUser._id },
  );
  assert.equal(relRes.ok, true);
  assert.equal((relRes as any).data.stage, "pending_contract");

  // 2. Priority-region applicant (Zhejiang) ALSO enters wait_capacity when config/recruitGate has recommendOpenRecruitment=false
  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: "recruitGate",
    recommendOpenRecruitment: false,
    value: { recommendOpenRecruitment: false },
    updatedBy: "cron.weeklyGovernance",
    updatedAt: t0,
  });
  const hzUser = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_hz_wait", phone: "13900000031", nowUtcMs: t0 })).user;
  const hzStep1 = await submitFunnelEntryStep1(db, {
    userId: hzUser._id,
    province: "浙江省",
    city: "杭州市",
    activeRecruitRegions: ["jzh"],
    quizCorrectCount: 8,
    portfolioPhotoFileIds: ["p1", "p2", "p3"],
    nowUtcMs: t0,
  });
  assert.equal(hzStep1.silentPool, "priority");
  await passPortfolioAndUnlockExamSample(db, { userId: hzUser._id, nowUtcMs: t0 + 100 });
  await passTrialPhotosToSampleInspect(db, hzUser._id, t0 + 200);
  const hzSample = await recordPhysicalSampleInspection(db, {
    userId: hzUser._id,
    trackingNo: "SF_HZ_01",
    passed: true,
    nowUtcMs: t0 + 300,
  });
  assert.equal(hzSample.stage, "wait_capacity");

  const hzRel = await releaseWaitCapacityToContract(db, { userId: hzUser._id, nowUtcMs: t0 + 400 });
  assert.equal(hzRel.stage, "pending_contract");
});

test("#10 Veteran skip-review progression: zero-rework settled package awards +1 creditScore, reworked package awards 0", async () => {
  const db = new InMemoryDb();
  const t0 = Date.UTC(2026, 10, 29, 6, 0, 0);

  const weaver = (await loginOrMergeUser(db, { app: "mp-weaver", openid: "oid_w_cs", phone: "13900000040", nowUtcMs: t0 })).user;
  assert.equal(weaver.creditScore, 100);

  const makeSignedPkg = (id: string): OrderPackageDoc => ({
    _id: id,
    channel: "mp_wechat",
    poolTarget: "mp",
    orderIds: [`ord_${id}`],
    externalOrderIds: [`EXT_${id}`],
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
    status: "signed",
    assignedWeaverId: weaver._id,
    isReadyStockReuse: false,
    attemptCount: 1,
    reviewMode: "required",
    dispatchableAt: t0 - 10 * DAY_MS,
    signedAt: t0 - 8 * DAY_MS,
    settleEligibleAt: t0 - DAY_MS,
    version: 1,
    updatedAt: t0 - 8 * DAY_MS,
  });

  // pkg_clean: zero rework -> +1 creditScore
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makeSignedPkg("pkg_clean"));
  // pkg_reworked: had a rejected shipment_qc review -> +0 creditScore
  await db.insert(COLLECTIONS.ORDER_PACKAGES, makeSignedPkg("pkg_reworked"));
  await db.insert<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    _id: "rev_reworked_1",
    scene: "shipment_qc",
    targetId: "pkg_reworked",
    weaverId: weaver._id,
    photoSlots: { frontOnScaleCard: "f1", sidePlumpness: "s1" },
    photoFileIds: ["f1", "s1"],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: t0 - 9 * DAY_MS,
    voteCount: 1,
    status: "rejected",
    version: 2,
    createdAt: t0 - 10 * DAY_MS,
  });

  const res = await sweepSettleEligiblePackages(db, t0);
  assert.equal(res.settledReadyCount, 2);

  const after1 = await db.get<UserDoc>(COLLECTIONS.USERS, weaver._id);
  assert.equal(after1?.creditScore, 101, "Only the zero-rework package should add +1 creditScore");

  // Re-running sweep is strictly idempotent
  const res2 = await sweepSettleEligiblePackages(db, t0 + 1000);
  assert.equal(res2.settledReadyCount, 0);
  const after2 = await db.get<UserDoc>(COLLECTIONS.USERS, weaver._id);
  assert.equal(after2?.creditScore, 101);
});

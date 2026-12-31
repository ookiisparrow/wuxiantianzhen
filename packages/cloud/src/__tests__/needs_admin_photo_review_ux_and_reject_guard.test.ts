import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, ERROR_CODES, asPackageId, asPhotoReviewId, asTicketId,
  type OrderPackageDoc, type PhotoReviewDoc, type TicketDoc, type WeaverDashboardPackageView, type WeaverDashboardResponse,
} from "@wxtz/shared";
import { adminArbitratePhotoReview } from "../index.ts";
import { T0, createHarness, mkPkg, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

test("#340: weaver.dashboard exposes photoManualCheck for needs_admin reviews without leaking internals, and adminArbitratePhotoReview requires non-empty reject reason or part tags", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });

  const wNormal = mkWeaver("usr_w_340_norm", {
    weaverOpenid: "oid_w_340_norm",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
  });
  const wDup = mkWeaver("usr_w_340_dup", {
    weaverOpenid: "oid_w_340_dup",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "synced",
  });

  await putMany(h.db, [
    [COLLECTIONS.USERS, wNormal],
    [COLLECTIONS.USERS, wDup],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_340_norm", { assignedWeaverId: wNormal._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_340_dup", { assignedWeaverId: wDup._id, status: "making", queueSeq: 1 })],
  ]);

  const normSub = await h.weaver("oid_w_340_norm", "weaver.submitFinishedWork", {
    packageId: "pkg_340_norm",
    photoSlots: { frontOnScaleCard: "cloud://340/norm-f.png", sidePlumpness: "cloud://340/norm-s.png" },
    imageHashes: ["hash_340_norm_f", "hash_340_norm_s"],
  }, T0);
  assert.equal(normSub.nextStatus, "photo_review");
  assert.equal(normSub.duplicateFlagged, false);

  const dupSub = await h.weaver("oid_w_340_dup", "weaver.submitFinishedWork", {
    packageId: "pkg_340_dup",
    photoSlots: { frontOnScaleCard: "cloud://340/dup-f.png", sidePlumpness: "cloud://340/dup-s.png" },
    imageHashes: ["hash_340_norm_f", "hash_340_dup_s"],
  }, T0 + 1000);
  assert.equal(dupSub.nextStatus, "photo_review");
  assert.equal(dupSub.duplicateFlagged, true);
  assert.ok(dupSub.reviewId);

  const normDash = (await h.weaver("oid_w_340_norm", "weaver.dashboard", {}, T0 + 2000)) as WeaverDashboardResponse;
  const normPkgView = normDash.packages.find((p: WeaverDashboardPackageView) => p._id === "pkg_340_norm");
  assert.ok(normPkgView);
  assert.equal(normPkgView.photoManualCheck, undefined);

  const dupDash = (await h.weaver("oid_w_340_dup", "weaver.dashboard", {}, T0 + 2000)) as WeaverDashboardResponse;
  const dupPkgView = dupDash.packages.find((p: WeaverDashboardPackageView) => p._id === "pkg_340_dup");
  assert.ok(dupPkgView);
  assert.equal(dupPkgView.photoManualCheck, true);

  const dupDashJson = JSON.stringify(dupDash);
  for (const forbidden of ["duplicateFlag", "imageHashes", "needs_admin", "tkt_qc_dup_"]) {
    assert.equal(dupDashJson.includes(forbidden), false, `weaver.dashboard leaked internal token "${forbidden}"`);
  }

  await assert.rejects(
    () => adminArbitratePhotoReview(h.db, {
      reviewId: dupSub.reviewId!,
      adminUserId: "usr_admin",
      approve: false,
      rejectReason: "   ",
      rejectPartTags: [],
      nowUtcMs: T0 + 3000,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const revStillNeedsAdmin = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(dupSub.reviewId!));
  assert.equal(revStillNeedsAdmin?.status, "needs_admin");
  const pkgStillReview = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_340_dup"));
  assert.equal(pkgStillReview?.status, "photo_review");

  const arbRes = await adminArbitratePhotoReview(h.db, {
    reviewId: dupSub.reviewId!,
    adminUserId: "usr_admin",
    approve: false,
    rejectPartTags: ["重拍照片"],
    rejectReason: "照片模糊或角度不全，请补拍清晰正面+侧面成品照",
    nowUtcMs: T0 + 4000,
  });
  assert.equal(arbRes.reviewStatus, "rejected");

  const dupTicketAfter = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_qc_dup_${dupSub.reviewId!}`));
  assert.equal(dupTicketAfter?.status, "resolved");

  await assert.rejects(
    () => adminArbitratePhotoReview(h.db, {
      reviewId: dupSub.reviewId!,
      adminUserId: "usr_admin",
      approve: false,
      nowUtcMs: T0 + 5000,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT,
  );

  const dupDashAfterReject = (await h.weaver("oid_w_340_dup", "weaver.dashboard", {}, T0 + 6000)) as WeaverDashboardResponse;
  const dupPkgAfterReject = dupDashAfterReject.packages.find((p: WeaverDashboardPackageView) => p._id === "pkg_340_dup");
  assert.ok(dupPkgAfterReject);
  assert.equal(dupPkgAfterReject.status, "making");
  assert.equal(dupPkgAfterReject.photoManualCheck, undefined);
  assert.deepEqual(dupPkgAfterReject.latestRejectPartTags, ["重拍照片"]);
  assert.equal(dupPkgAfterReject.latestRejectReason, "照片模糊或角度不全，请补拍清晰正面+侧面成品照");
});

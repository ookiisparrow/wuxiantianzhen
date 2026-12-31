import assert from "node:assert/strict";
import test from "node:test";
import {
  COLLECTIONS, HOUR_MS, asPackageId, asPhotoReviewId, asTicketId,
  type OrderPackageDoc, type PhotoReviewDoc, type TicketDoc,
} from "@wxtz/shared";
import {
  adminArbitratePhotoReview, submitFinishedWork, submitReviewerDecision, sweepPhotoReviewSla, upsertReviewerAccount,
} from "../index.ts";
import { closeOpenQcReviewsTx } from "../kit/orderLifecycle.ts";
import { sweepStaleStates } from "../kit/stateWatch.ts";
import { T0, createHarness, mkPkg, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

test("#350: terminal photo review decision auto-resolves per-review QC alert tickets across duplicate, SLA, needs_admin watch, and cancellation paths", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });

  const wBase = mkWeaver("usr_w_350_base", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wDup = mkWeaver("usr_w_350_dup", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wSla = mkWeaver("usr_w_350_sla", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wCancel = mkWeaver("usr_w_350_cancel", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const reviewer = await upsertReviewerAccount(h.db, {
    username: "rev_350",
    displayName: "盲审350",
    password: "Password123!",
    nowUtcMs: T0,
  });

  await putMany(h.db, [
    [COLLECTIONS.USERS, wBase],
    [COLLECTIONS.USERS, wDup],
    [COLLECTIONS.USERS, wSla],
    [COLLECTIONS.USERS, wCancel],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_350_base", { assignedWeaverId: wBase._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_350_dup", { assignedWeaverId: wDup._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_350_sla", { assignedWeaverId: wSla._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_350_cancel", { assignedWeaverId: wCancel._id, status: "making", queueSeq: 1 })],
  ]);

  const baseSub = await submitFinishedWork(h.db, {
    packageId: "pkg_350_base",
    weaverId: wBase._id,
    photoSlots: { frontOnScaleCard: "cloud://350/base-f.png", sidePlumpness: "cloud://350/base-s.png" },
    imageHashes: ["hash_350_shared_front", "hash_350_base_side"],
    nowUtcMs: T0,
  });
  assert.equal(baseSub.duplicateFlagged, false);

  const dupSub1 = await submitFinishedWork(h.db, {
    packageId: "pkg_350_dup",
    weaverId: wDup._id,
    photoSlots: { frontOnScaleCard: "cloud://350/dup1-f.png", sidePlumpness: "cloud://350/dup1-s.png" },
    imageHashes: ["hash_350_shared_front", "hash_350_dup1_side"],
    nowUtcMs: T0 + 1000,
  });
  assert.equal(dupSub1.duplicateFlagged, true);
  assert.ok(dupSub1.reviewId);

  const watchRes = await sweepStaleStates(h.db, T0 + 14 * HOUR_MS);
  assert.ok(watchRes.staleNeedsAdminQcAlerted >= 1);

  const dupTktId = asTicketId(`tkt_qc_dup_${dupSub1.reviewId}`);
  const watchTktId = asTicketId(`tkt_watch_qc_needs_admin_${dupSub1.reviewId}`);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, dupTktId))?.status, "open");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, watchTktId))?.status, "open");

  await adminArbitratePhotoReview(h.db, {
    reviewId: dupSub1.reviewId,
    adminUserId: "usr_admin_350",
    approve: false,
    rejectPartTags: ["重拍照片"],
    rejectReason: "请重新拍摄清晰正侧双图",
    nowUtcMs: T0 + 14 * HOUR_MS + 1000,
  });

  const dupTktAfter = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, dupTktId);
  const watchTktAfter = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, watchTktId);
  assert.equal(dupTktAfter?.status, "resolved");
  assert.equal(watchTktAfter?.status, "resolved");

  const ovAfterArb = await h.admin<{ openTickets: TicketDoc[]; escalatedReviews: PhotoReviewDoc[] }>(
    "admin.overview",
    {},
    T0 + 14 * HOUR_MS + 2000,
  );
  assert.equal(ovAfterArb.openTickets.some((t) => t._id === dupTktId || t._id === watchTktId), false);
  assert.equal(ovAfterArb.escalatedReviews.some((r) => r._id === dupSub1.reviewId), false);

  const dupSub2 = await submitFinishedWork(h.db, {
    packageId: "pkg_350_dup",
    weaverId: wDup._id,
    photoSlots: { frontOnScaleCard: "cloud://350/dup2-f.png", sidePlumpness: "cloud://350/dup2-s.png" },
    imageHashes: ["hash_350_shared_front", "hash_350_dup2_side"],
    nowUtcMs: T0 + 14 * HOUR_MS + 3000,
  });
  assert.equal(dupSub2.duplicateFlagged, true);
  assert.ok(dupSub2.reviewId && dupSub2.reviewId !== dupSub1.reviewId);
  const dupTkt2Id = asTicketId(`tkt_qc_dup_${dupSub2.reviewId}`);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, dupTkt2Id))?.status, "open");
  await adminArbitratePhotoReview(h.db, {
    reviewId: dupSub2.reviewId,
    adminUserId: "usr_admin_350",
    approve: true,
    nowUtcMs: T0 + 14 * HOUR_MS + 4000,
  });
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, dupTkt2Id))?.status, "resolved");

  const slaSub = await submitFinishedWork(h.db, {
    packageId: "pkg_350_sla",
    weaverId: wSla._id,
    photoSlots: { frontOnScaleCard: "cloud://350/sla-f.png", sidePlumpness: "cloud://350/sla-s.png" },
    imageHashes: ["hash_350_sla_f", "hash_350_sla_s"],
    nowUtcMs: T0 + 15 * HOUR_MS,
  });
  assert.ok(slaSub.reviewId);
  const slaRevDoc = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(slaSub.reviewId));
  assert.ok(slaRevDoc);
  const tAfterSla = slaRevDoc.slaDeadlineAt + HOUR_MS;
  await sweepPhotoReviewSla(h.db, tAfterSla);
  const slaTktId = asTicketId(`tkt_qc_sla_${slaSub.reviewId}`);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, slaTktId))?.status, "open");

  await submitReviewerDecision(h.db, {
    reviewId: slaSub.reviewId,
    reviewerId: reviewer._id,
    verdict: "pass",
    dwellMs: 2500,
    nowUtcMs: tAfterSla + 1000,
  });
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, slaTktId))?.status, "resolved");

  const cancelSub = await submitFinishedWork(h.db, {
    packageId: "pkg_350_cancel",
    weaverId: wCancel._id,
    photoSlots: { frontOnScaleCard: "cloud://350/can-f.png", sidePlumpness: "cloud://350/can-s.png" },
    imageHashes: ["hash_350_shared_front", "hash_350_can_s"],
    nowUtcMs: T0 + 19 * HOUR_MS,
  });
  assert.ok(cancelSub.reviewId);
  const cancelTktId = asTicketId(`tkt_qc_dup_${cancelSub.reviewId}`);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, cancelTktId))?.status, "open");

  const closedCount = await h.db.transaction((tx) =>
    closeOpenQcReviewsTx(tx, [cancelSub.reviewId!], {
      decidedBy: "system_douyin_refund",
      rejectReason: "抖店退单取消",
      expectedTargetId: "pkg_350_cancel",
      closingPreCancelReview: true,
      nowUtcMs: T0 + 19 * HOUR_MS + 1000,
    }),
  );
  assert.equal(closedCount, 1);
  assert.equal((await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(cancelSub.reviewId)))?.status, "rejected");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, cancelTktId))?.status, "resolved");
  const pkgCancel = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_350_cancel"));
  assert.ok(pkgCancel);
});

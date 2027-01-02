import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, asOrderId, asPackageId, asPhotoReviewId, asTicketId,
  type OrderPackageDoc, type PhotoReviewDoc, type TicketDoc,
} from "@wxtz/shared";
import {
  InMemoryDb, WxCloudDbAdapter, adminArbitratePhotoReview, ensureAlertTicketForOpenReview, ensureIdempotentAlertTicket,
  replyAndResolveTicket, submitFinishedWork, submitReviewerDecision, sweepPhotoReviewSla, upsertReviewerAccount,
} from "../index.ts";
import type { DbAdapter } from "../kit/db.ts";
import { closeOpenQcReviewsTx } from "../kit/orderLifecycle.ts";
import { sweepStaleStates } from "../kit/stateWatch.ts";
import { T0, createHarness, makeMockWxDb, mkOrder, mkPkg, mkRefund, mkShipment, mkWeaver, putMany, seedCatalog } from "./_helpers.ts";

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

async function assertPathADuplicateAlertRace(approve: boolean): Promise<void> {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });

  const wBase = mkWeaver("usr_w_375a_base", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wDup = mkWeaver("usr_w_375a_dup", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wSibling = mkWeaver("usr_w_375a_sib", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });

  await putMany(h.db, [
    [COLLECTIONS.USERS, wBase],
    [COLLECTIONS.USERS, wDup],
    [COLLECTIONS.USERS, wSibling],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375a_base", { assignedWeaverId: wBase._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375a_dup", { assignedWeaverId: wDup._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375a_sib", { assignedWeaverId: wSibling._id, status: "making", queueSeq: 1 })],
  ]);

  const baseSub = await submitFinishedWork(h.db, {
    packageId: "pkg_375a_base",
    weaverId: wBase._id,
    photoSlots: { frontOnScaleCard: "cloud://375a/base-f.png", sidePlumpness: "cloud://375a/base-s.png" },
    imageHashes: ["hash_375a_shared", "hash_375a_base_s"],
    nowUtcMs: T0,
  });
  assert.equal(baseSub.duplicateFlagged, false);

  const sibSub = await submitFinishedWork(h.db, {
    packageId: "pkg_375a_sib",
    weaverId: wSibling._id,
    photoSlots: { frontOnScaleCard: "cloud://375a/sib-f.png", sidePlumpness: "cloud://375a/sib-s.png" },
    imageHashes: ["hash_375a_shared", "hash_375a_sib_s"],
    nowUtcMs: T0 + 500,
  });
  assert.equal(sibSub.duplicateFlagged, true);
  assert.ok(sibSub.reviewId);
  const sibDupTktId = asTicketId(`tkt_qc_dup_${sibSub.reviewId}`);

  let arbitratedReviewId: string | undefined;
  let arbitratedDuringSubmit = false;
  const racingDb = new Proxy(h.db as DbAdapter, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: Parameters<DbAdapter["transaction"]>[0]): Promise<T> => {
          const res = await target.transaction(fn);
          if (!arbitratedDuringSubmit) {
            const dupReviews = await h.db.findWhere<PhotoReviewDoc>(
              COLLECTIONS.PHOTO_REVIEWS,
              { status: "needs_admin" },
              (r) => r.targetId === "pkg_375a_dup",
            );
            if (dupReviews.length === 1) {
              arbitratedDuringSubmit = true;
              arbitratedReviewId = dupReviews[0]!._id;
              const ov = await h.admin<{ escalatedReviews: PhotoReviewDoc[] }>("admin.overview", {}, T0 + 1100);
              assert.equal(ov.escalatedReviews.some((r) => r._id === arbitratedReviewId), true);
              await adminArbitratePhotoReview(h.db, {
                reviewId: arbitratedReviewId,
                adminUserId: "usr_admin_375a",
                approve,
                ...(approve ? {} : { rejectPartTags: ["重拍照片"], rejectReason: "并发退回重拍" }),
                nowUtcMs: T0 + 1200,
              });
            }
          }
          return res as T;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const dupSub = await submitFinishedWork(racingDb, {
    packageId: "pkg_375a_dup",
    weaverId: wDup._id,
    photoSlots: { frontOnScaleCard: "cloud://375a/dup-f.png", sidePlumpness: "cloud://375a/dup-s.png" },
    imageHashes: ["hash_375a_shared", "hash_375a_dup_s"],
    nowUtcMs: T0 + 1000,
  });
  assert.equal(arbitratedDuringSubmit, true);
  assert.equal(dupSub.duplicateFlagged, true);
  assert.equal(dupSub.reviewId, arbitratedReviewId);

  const dupTktId = asTicketId(`tkt_qc_dup_${dupSub.reviewId!}`);
  const dupTkt = await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, dupTktId);
  assert.notEqual(dupTkt?.status, "open", `tkt_qc_dup_${dupSub.reviewId} must not remain open after concurrent arbitration`);
  assert.notEqual(dupTkt?.status, "processing");

  await sweepStaleStates(h.db, T0 + HOUR_MS);
  const revAfter = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(dupSub.reviewId!));
  const pkgAfter = await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_375a_dup"));
  assert.equal(revAfter?.status, approve ? "approved" : "rejected");
  assert.equal(pkgAfter?.status, approve ? "awaiting_seal" : "making");

  const ovAfter = await h.admin<{ openTickets: TicketDoc[]; escalatedReviews: PhotoReviewDoc[] }>(
    "admin.overview",
    {},
    T0 + HOUR_MS + 1000,
  );
  assert.equal(ovAfter.escalatedReviews.some((r) => r._id === dupSub.reviewId), false);
  assert.equal(ovAfter.openTickets.some((t) => t._id === dupTktId), false);
  assert.equal(ovAfter.openTickets.some((t) => t._id === sibDupTktId), true, "unrelated review alert ticket must remain open");
}

async function assertPathBStateWatchAlertRace(approve: boolean): Promise<void> {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });

  const wBase = mkWeaver("usr_w_375b_base", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wTarget = mkWeaver("usr_w_375b_tgt", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wReopen = mkWeaver("usr_w_375b_reopen", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const wSibling = mkWeaver("usr_w_375b_sib", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });

  await putMany(h.db, [
    [COLLECTIONS.USERS, wBase],
    [COLLECTIONS.USERS, wTarget],
    [COLLECTIONS.USERS, wReopen],
    [COLLECTIONS.USERS, wSibling],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375b_base", { assignedWeaverId: wBase._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375b_tgt", { assignedWeaverId: wTarget._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375b_reopen", { assignedWeaverId: wReopen._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375b_sib", { assignedWeaverId: wSibling._id, status: "making", queueSeq: 1 })],
  ]);

  await submitFinishedWork(h.db, {
    packageId: "pkg_375b_base",
    weaverId: wBase._id,
    photoSlots: { frontOnScaleCard: "cloud://375b/base-f.png", sidePlumpness: "cloud://375b/base-s.png" },
    imageHashes: ["hash_375b_shared", "hash_375b_base_s"],
    nowUtcMs: T0,
  });
  const tgtSub = await submitFinishedWork(h.db, {
    packageId: "pkg_375b_tgt",
    weaverId: wTarget._id,
    photoSlots: { frontOnScaleCard: "cloud://375b/tgt-f.png", sidePlumpness: "cloud://375b/tgt-s.png" },
    imageHashes: ["hash_375b_shared", "hash_375b_tgt_s"],
    nowUtcMs: T0 + 1000,
  });
  const reopenSub = await submitFinishedWork(h.db, {
    packageId: "pkg_375b_reopen",
    weaverId: wReopen._id,
    photoSlots: { frontOnScaleCard: "cloud://375b/re-f.png", sidePlumpness: "cloud://375b/re-s.png" },
    imageHashes: ["hash_375b_shared", "hash_375b_re_s"],
    nowUtcMs: T0 + 2000,
  });
  const sibSub = await submitFinishedWork(h.db, {
    packageId: "pkg_375b_sib",
    weaverId: wSibling._id,
    photoSlots: { frontOnScaleCard: "cloud://375b/sib-f.png", sidePlumpness: "cloud://375b/sib-s.png" },
    imageHashes: ["hash_375b_shared", "hash_375b_sib_s"],
    nowUtcMs: T0 + 3000,
  });
  assert.ok(tgtSub.reviewId && reopenSub.reviewId && sibSub.reviewId);

  const tgtWatchTktId = asTicketId(`tkt_watch_qc_needs_admin_${tgtSub.reviewId}`);
  const reopenWatchTktId = asTicketId(`tkt_watch_qc_needs_admin_${reopenSub.reviewId}`);
  const sibWatchTktId = asTicketId(`tkt_watch_qc_needs_admin_${sibSub.reviewId}`);
  const sibDupTktId = asTicketId(`tkt_qc_dup_${sibSub.reviewId}`);

  const t14h = T0 + 14 * HOUR_MS + 5000;
  let arbitratedBeforeWatchWrite = false;
  const racingSweepDb1 = new Proxy(h.db as DbAdapter, {
    get(target, prop, receiver) {
      if (prop === "findWhere") {
        return async (...args: Parameters<DbAdapter["findWhere"]>) => {
          const rows = await target.findWhere(...args);
          const [col, filter] = args;
          if (!arbitratedBeforeWatchWrite && col === COLLECTIONS.PHOTO_REVIEWS && (filter as Record<string, unknown>)?.status === "needs_admin") {
            arbitratedBeforeWatchWrite = true;
            const ov = await h.admin<{ escalatedReviews: PhotoReviewDoc[] }>("admin.overview", {}, t14h);
            assert.equal(ov.escalatedReviews.some((r) => r._id === tgtSub.reviewId), true);
            await adminArbitratePhotoReview(h.db, {
              reviewId: tgtSub.reviewId!,
              adminUserId: "usr_admin_375b",
              approve,
              ...(approve ? {} : { rejectPartTags: ["重拍照片"], rejectReason: "超时前已仲裁退回" }),
              nowUtcMs: t14h + 100,
            });
          }
          return rows;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  const sweepRes1 = await sweepStaleStates(racingSweepDb1, t14h);
  assert.equal(arbitratedBeforeWatchWrite, true);
  assert.equal(sweepRes1.staleNeedsAdminQcAlerted, 2, "only reopenSub and sibSub should be alerted, not already-arbitrated tgtSub");
  assert.equal(await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, tgtWatchTktId), null);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, reopenWatchTktId))?.status, "open");
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, sibWatchTktId))?.status, "open");

  const t30h = T0 + 30 * HOUR_MS + 5000;
  let arbitratedBeforeReopen = false;
  const racingSweepDb2 = new Proxy(h.db as DbAdapter, {
    get(target, prop, receiver) {
      if (prop === "findWhere") {
        return async (...args: Parameters<DbAdapter["findWhere"]>) => {
          const rows = await target.findWhere(...args);
          const [col, filter] = args;
          if (!arbitratedBeforeReopen && col === COLLECTIONS.PHOTO_REVIEWS && (filter as Record<string, unknown>)?.status === "needs_admin") {
            arbitratedBeforeReopen = true;
            await adminArbitratePhotoReview(h.db, {
              reviewId: reopenSub.reviewId!,
              adminUserId: "usr_admin_375b",
              approve,
              ...(approve ? {} : { rejectPartTags: ["重拍照片"], rejectReason: "防重开仲裁退回" }),
              nowUtcMs: t14h + 2000,
            });
          }
          return rows;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });

  await sweepStaleStates(racingSweepDb2, t30h);
  assert.equal(arbitratedBeforeReopen, true);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, reopenWatchTktId))?.status, "resolved", "resolved watch ticket must never be reopened after arbitration");

  await sweepStaleStates(h.db, t30h + HOUR_MS);
  const ovAfter = await h.admin<{ openTickets: TicketDoc[]; escalatedReviews: PhotoReviewDoc[] }>(
    "admin.overview",
    {},
    t30h + HOUR_MS + 1000,
  );
  assert.equal(ovAfter.escalatedReviews.some((r) => r._id === tgtSub.reviewId || r._id === reopenSub.reviewId), false);
  assert.equal(ovAfter.openTickets.some((t) => t._id === tgtWatchTktId || t._id === reopenWatchTktId), false);
  assert.equal(ovAfter.openTickets.some((t) => t._id === sibWatchTktId), true, "sibling watch alert must remain open");
  assert.equal(ovAfter.openTickets.some((t) => t._id === sibDupTktId), true, "sibling dup alert must remain open");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_375b_tgt")))?.status, approve ? "awaiting_seal" : "making");
  assert.equal((await h.db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId("pkg_375b_reopen")))?.status, approve ? "awaiting_seal" : "making");
}

test("#375 path A (approve=true): submitFinishedWork duplicate photo raced with adminArbitratePhotoReview leaves no orphan tkt_qc_dup_", () =>
  assertPathADuplicateAlertRace(true));

test("#375 path A (approve=false): submitFinishedWork duplicate photo raced with adminArbitratePhotoReview leaves no orphan tkt_qc_dup_", () =>
  assertPathADuplicateAlertRace(false));

test("#375 path B (approve=true): sweepStaleStates 14h needs_admin raced with adminArbitratePhotoReview never creates or reopens tkt_watch_qc_needs_admin_", () =>
  assertPathBStateWatchAlertRace(true));

test("#375 path B (approve=false): sweepStaleStates 14h needs_admin raced with adminArbitratePhotoReview never creates or reopens tkt_watch_qc_needs_admin_", () =>
  assertPathBStateWatchAlertRace(false));

test("#375 structural guard: non-tx ensureIdempotentAlertTicket rejects QC alert prefixes and ensureAlertTicketForOpenReview enforces review status", async () => {
  const h = createHarness({ now: T0 });
  await seedCatalog(h.db, { now: T0 });
  const w1 = mkWeaver("usr_w_375c_1", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  const w2 = mkWeaver("usr_w_375c_2", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  await putMany(h.db, [
    [COLLECTIONS.USERS, w1],
    [COLLECTIONS.USERS, w2],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375c_1", { assignedWeaverId: w1._id, status: "making", queueSeq: 1 })],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375c_2", { assignedWeaverId: w2._id, status: "making", queueSeq: 1 })],
  ]);
  await submitFinishedWork(h.db, {
    packageId: "pkg_375c_1",
    weaverId: w1._id,
    photoSlots: { frontOnScaleCard: "cloud://375c/1-f.png", sidePlumpness: "cloud://375c/1-s.png" },
    imageHashes: ["hash_375c_shared", "hash_375c_1_s"],
    nowUtcMs: T0,
  });
  const dupSub = await submitFinishedWork(h.db, {
    packageId: "pkg_375c_2",
    weaverId: w2._id,
    photoSlots: { frontOnScaleCard: "cloud://375c/2-f.png", sidePlumpness: "cloud://375c/2-s.png" },
    imageHashes: ["hash_375c_shared", "hash_375c_2_s"],
    nowUtcMs: T0 + 1000,
  });
  assert.ok(dupSub.reviewId);

  for (const prefix of ["tkt_qc_dup_", "tkt_qc_sla_", "tkt_watch_qc_needs_admin_", " tkt_qc_dup_", " tkt_watch_qc_needs_admin_"]) {
    await assert.rejects(
      () => ensureIdempotentAlertTicket(h.db, {
        _id: `${prefix}${dupSub.reviewId}`,
        userId: w2._id,
        role: "weaver",
        type: "order_issue",
        relatedId: "pkg_375c_2",
        content: "must fail outside tx",
        nowUtcMs: T0 + 2000,
      }),
      (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.FORBIDDEN,
    );
  }

  await assert.rejects(
    () => ensureAlertTicketForOpenReview(h.db, {
      reviewId: dupSub.reviewId!,
      _id: "tkt_watch_qc_needs_admin_rev_other_closed",
      userId: w2._id,
      role: "weaver",
      type: "order_issue",
      relatedId: "pkg_375c_2",
      content: "mismatched review id",
      nowUtcMs: T0 + 14 * HOUR_MS,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  await assert.rejects(
    () => ensureAlertTicketForOpenReview(h.db, {
      reviewId: dupSub.reviewId!,
      allowedStatuses: ["approved" as never],
      _id: `tkt_qc_sla_${dupSub.reviewId}`,
      userId: w2._id,
      role: "weaver",
      type: "order_issue",
      relatedId: "pkg_375c_2",
      content: "terminal status disallowed",
      nowUtcMs: T0 + 14 * HOUR_MS,
    }),
    (err: unknown) => err instanceof AppError && err.code === ERROR_CODES.VALIDATION_ERROR,
  );

  const createdWhileOpen = await ensureAlertTicketForOpenReview(h.db, {
    reviewId: dupSub.reviewId,
    _id: `tkt_watch_qc_needs_admin_${dupSub.reviewId}`,
    userId: w2._id,
    role: "weaver",
    type: "order_issue",
    relatedId: "pkg_375c_2",
    content: "open review watch alert",
    nowUtcMs: T0 + 14 * HOUR_MS,
  });
  assert.equal(createdWhileOpen, true);
  const revBeforeArb = await h.db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(dupSub.reviewId));
  assert.equal(revBeforeArb?.version, 1, "write-set fence must not bump PhotoReviewDoc.version");

  await adminArbitratePhotoReview(h.db, {
    reviewId: dupSub.reviewId,
    adminUserId: "usr_admin_375c",
    approve: true,
    nowUtcMs: T0 + 14 * HOUR_MS + 1000,
  });
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_qc_needs_admin_${dupSub.reviewId}`)))?.status, "resolved");

  const createdAfterArb = await ensureAlertTicketForOpenReview(h.db, {
    reviewId: dupSub.reviewId,
    _id: `tkt_watch_qc_needs_admin_${dupSub.reviewId}`,
    userId: w2._id,
    role: "weaver",
    type: "order_issue",
    relatedId: "pkg_375c_2",
    content: "stale reopen attempt",
    nowUtcMs: T0 + 30 * HOUR_MS,
    reopenOnlyAfterMs: T0 + 16 * HOUR_MS,
  });
  assert.equal(createdAfterArb, false);
  assert.equal((await h.db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_qc_needs_admin_${dupSub.reviewId}`)))?.status, "resolved");
});

test("#375 interrogate regression: concurrent CAS_CONFLICT on one needs_admin review never aborts sweepStaleStates or drops sibling and downstream alerts", async () => {
  const backing = new InMemoryDb();
  await seedCatalog(backing, { now: T0 });
  const wBase = mkWeaver("usr_w_375d_base", { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
  await putMany(backing, [
    [COLLECTIONS.USERS, wBase],
    [COLLECTIONS.ORDERS, mkOrder("ord_pkg_375d_base")],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375d_base", { assignedWeaverId: wBase._id, status: "making", queueSeq: 1 })],
  ]);
  await submitFinishedWork(backing, {
    packageId: "pkg_375d_base",
    weaverId: wBase._id,
    photoSlots: { frontOnScaleCard: "cloud://375d/b-f.png", sidePlumpness: "cloud://375d/b-s.png" },
    imageHashes: ["hash_375d_shared", "hash_375d_b_s"],
    nowUtcMs: T0,
  });

  const reviewIds: string[] = [];
  for (let i = 0; i < 10; i++) {
    const w = mkWeaver(`usr_w_375d_${i}`, { pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced" });
    await putMany(backing, [
      [COLLECTIONS.USERS, w],
      [COLLECTIONS.ORDERS, mkOrder(`ord_pkg_375d_${i}`)],
      [COLLECTIONS.ORDER_PACKAGES, mkPkg(`pkg_375d_${i}`, { assignedWeaverId: w._id, status: "making", queueSeq: 1 })],
    ]);
    const sub = await submitFinishedWork(backing, {
      packageId: `pkg_375d_${i}`,
      weaverId: w._id,
      photoSlots: { frontOnScaleCard: `cloud://375d/f_${i}.png`, sidePlumpness: `cloud://375d/s_${i}.png` },
      imageHashes: ["hash_375d_shared", `hash_375d_s_${i}`],
      nowUtcMs: T0 + 1000 + i,
    });
    assert.ok(sub.reviewId);
    reviewIds.push(sub.reviewId);
  }
  await putMany(backing, [
    [COLLECTIONS.ORDERS, mkOrder("ord_pkg_375d_ready")],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375d_ready", { assignedWeaverId: wBase._id, status: "ready_to_ship", updatedAt: T0 - 48 * HOUR_MS })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_375d_ready", { status: "ready_to_ship" })],
    [COLLECTIONS.ORDERS, mkOrder("ord_pkg_375d_signed")],
    [COLLECTIONS.ORDER_PACKAGES, mkPkg("pkg_375d_signed", { assignedWeaverId: wBase._id, status: "signed", signedAt: T0 - 30 * DAY_MS, updatedAt: T0 - 30 * DAY_MS })],
    [COLLECTIONS.SHIPMENTS, mkShipment("pkg_375d_signed", { status: "signed" })],
    [COLLECTIONS.REFUNDS, mkRefund("ref_375d_signed", asOrderId("ord_pkg_375d_signed"), asPackageId("pkg_375d_signed"), { status: "pending_review" })],
  ]);

  const rawWx = makeMockWxDb(backing);
  const t14h = T0 + 14 * HOUR_MS + 5000;
  let injected = false;
  const concurrentWx = {
    command: rawWx.command,
    collection: rawWx.collection.bind(rawWx),
    async runTransaction<T>(fn: (tx: typeof rawWx) => Promise<T>): Promise<T> {
      const staged = new Map<string, Record<string, unknown> | null>();
      const txDb = {
        command: rawWx.command,
        collection(name: string) {
          const realCol = rawWx.collection(name);
          return {
            doc(id: string) {
              const k = `${name}/${id}`;
              return {
                async get() { return staged.has(k) ? { data: structuredClone(staged.get(k)) } : realCol.doc(id).get(); },
                async set(arg: { data: Record<string, unknown> }) { staged.set(k, { ...structuredClone(arg.data), _id: id }); return { stats: { updated: 1 } }; },
                async remove() { staged.set(k, null); return { stats: { removed: 1 } }; },
              };
            },
            async add(arg: { data: Record<string, unknown> }) {
              const doc = structuredClone(arg.data);
              const docId = String(doc._id);
              staged.set(`${name}/${docId}`, doc);
              if (!injected && name === COLLECTIONS.TICKETS && docId === `tkt_watch_qc_needs_admin_${reviewIds[0]}`) {
                injected = true;
                await adminArbitratePhotoReview(backing, { reviewId: reviewIds[0]!, adminUserId: "usr_admin_375d", approve: true, nowUtcMs: t14h + 100 });
              }
              return { _id: docId };
            },
            where: realCol.where.bind(realCol),
          };
        },
        runTransaction: <U>(inner: (t: typeof rawWx) => Promise<U>) => inner(txDb as unknown as typeof rawWx),
      };
      const res = await fn(txDb as unknown as typeof rawWx);
      for (const [k, val] of staged) {
        const [col, id] = k.split("/") as [keyof typeof COLLECTIONS extends never ? never : string, string];
        if (val === null) await rawWx.collection(col).doc(id).remove();
        else {
          const cur = await backing.get(col as never, id as never);
          if (!cur) await rawWx.collection(col).add({ data: val });
          else {
            const { _id: _omit, ...rest } = val;
            await rawWx.collection(col).doc(id).set({ data: rest });
          }
        }
      }
      return res;
    },
  };

  const wxDb = new WxCloudDbAdapter(concurrentWx as unknown as ConstructorParameters<typeof WxCloudDbAdapter>[0]);
  const res = await sweepStaleStates(wxDb, t14h);
  assert.equal(injected, true);
  assert.equal(res.staleNeedsAdminQcAlerted, 9);
  assert.equal(await backing.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_qc_needs_admin_${reviewIds[0]}`)), null);
  assert.equal((await backing.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_qc_needs_admin_${reviewIds[8]}`)))?.status, "open");
  assert.equal((await backing.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`tkt_watch_qc_needs_admin_${reviewIds[9]}`)))?.status, "open");
  assert.equal((await backing.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_watch_ready_to_ship_pkg_375d_ready")))?.status, "open");
  assert.equal((await backing.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId("tkt_watch_signed_refund_pkg_375d_signed")))?.status, "open");

  const tkt1 = asTicketId(`tkt_watch_qc_needs_admin_${reviewIds[1]}`);
  await replyAndResolveTicket(backing, { ticketId: tkt1, handlerId: "usr_admin_375d", reply: "处理中", nextStatus: "processing", nowUtcMs: t14h + 1000 });
  const t20h = T0 + 20 * HOUR_MS;
  const [sweepRes, resolveRes] = await Promise.allSettled([
    sweepStaleStates(backing, t20h),
    replyAndResolveTicket(backing, { ticketId: tkt1, handlerId: "usr_admin_375d", reply: "已处理", nextStatus: "resolved", nowUtcMs: t20h + 10 }),
  ]);
  assert.equal(sweepRes.status, "fulfilled");
  assert.equal(resolveRes.status, "fulfilled");
});

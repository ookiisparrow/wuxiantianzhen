import { HOUR_MS, asPhotoReviewId } from "@wxtz/shared";
import type { ReviewDecisionDoc, ReviewerAccountDoc, ReviewerBlindCardView, ReviewerPendingReviewItemView, ReviewerSelfView } from "@wxtz/shared";
import { optionalBoundedInt, optionalStringArray, requireBoundedInt, requireEnum, requireString } from "../../kit/parse.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import { signReviewerJwt } from "../adminJwt.ts";
import { mapObjects, pickOrNull, pickScalars, pickStrArr } from "../projection.ts";
import { assertLoginNotRateLimited, assertReviewerChannel, clearLoginFailures, recordLoginFailure, requireReviewerSession } from "./guards.ts";
import type { VerifiedReviewerSession } from "./guards.ts";
import { resolveReviewPhotos } from "./helpers.ts";
import { defineRoutes } from "./types.ts";
import type { RouteContext } from "./types.ts";

type RC = RouteContext;
type P = Record<string, unknown>;
type VS = VerifiedReviewerSession;
const withReviewer = <R, Pay extends { readonly reviewerToken?: unknown } = P>(fn: (rc: RC, p: Pay, s: VS) => Promise<R>) =>
  async (rc: RC, p: Pay) => fn(rc, p, await requireReviewerSession(rc.ctx, p, rc.now));

const REVIEWER_SPEC = "_id username displayName status todayCount todayDate totalCount exquisiteCount passCount rejectCount createdAt updatedAt";
const STATS_SPEC = "todayDone totalDone exquisiteCount passCount rejectCount";
const PENDING_SPEC = "_id scene skuCode skuName itemsSummary customEmbroideryText createdAt slaDeadlineAt";
const revAuth = (s: VS) => ({ reviewerId: s.reviewerId, callerWeaverUserId: s.callerWeaverUserId, tokenVersion: s.claims.tv });
const reqReviewId = (p: Readonly<{ reviewId?: unknown }>) => asPhotoReviewId(requireString(p.reviewId, "reviewId", 80));
const optLimit = (p: Readonly<{ limit?: unknown }>) => optionalBoundedInt(p.limit, "limit", 1, 100) ?? 50;
const projectReviewer = (r: Omit<ReviewerAccountDoc, "passwordHash">): ReviewerSelfView => pickScalars(r, REVIEWER_SPEC);
const projectReviewItem = (it: ReviewerPendingReviewItemView): ReviewerPendingReviewItemView => {
  const photoSlots = pickOrNull(it.photoSlots, "frontOnScaleCard sidePlumpness");
  return { ...pickScalars(it, PENDING_SPEC), ...(photoSlots ? { photoSlots } : {}), photoFileIds: pickStrArr(it.photoFileIds) };
};
const projectBlindCard = (card: ReviewerBlindCardView): ReviewerBlindCardView => ({
  ...projectReviewItem(card),
  targetId: card.scene === "shipment_qc" && typeof card.targetId === "string" && /^pkg_[A-Za-z0-9_-]+$/.test(card.targetId) && !/usr_/i.test(card.targetId) ? card.targetId : "funnel_redacted",
  status: card.status,
});

export const routes = defineRoutes({
  "reviewer.login": async ({ ctx, now }, payload) => {
    assertReviewerChannel(ctx);
    const username = requireString(payload.username, "username", 64), password = requireString(payload.password, "password", 128);
    assertLoginNotRateLimited(ctx, "reviewer", username, now);
    let acc;
    try { acc = await fulfillment.authenticateReviewerAccount(ctx.db, { username, password }); }
    catch (err) { recordLoginFailure(ctx, "reviewer", username, now); throw err; }
    clearLoginFailures("reviewer", username);
    const expiresAt = now + 7 * 24 * HOUR_MS;
    return {
      token: signReviewerJwt({ sub: acc._id, username: acc.username, displayName: acc.displayName, role: "reviewer", exp: expiresAt, tv: acc.tokenVersion ?? 1 }, ctx.adminJwtSecret),
      expiresAt, reviewer: projectReviewer(acc),
    };
  },
  "reviewer.listPending": withReviewer(async ({ ctx, now }, p, s) => {
    const limit = optLimit(p), res = await fulfillment.listPendingReviewsForReviewer(ctx.db, { ...revAuth(s), nowUtcMs: now });
    return { reviewer: projectReviewer(res.reviewer), stats: pickScalars(res.stats, `pendingCount ${STATS_SPEC}`), pendingReviews: await resolveReviewPhotos(ctx, mapObjects(res.pendingReviews, projectReviewItem).slice(0, limit)) };
  }),
  "reviewer.getCard": withReviewer(async ({ ctx }, p, s) =>
    (await resolveReviewPhotos(ctx, [projectBlindCard(await fulfillment.getBlindReviewCardForReviewer(ctx.db, { reviewId: reqReviewId(p), ...revAuth(s) }))]))[0]!,
  ),
  "reviewer.decide": withReviewer(async ({ ctx, now }, p, s) => pickScalars(await fulfillment.submitReviewerDecision(ctx.db, {
    reviewId: reqReviewId(p), ...revAuth(s), verdict: requireEnum(p.verdict, "verdict", ["exquisite", "pass", "reject"] as const),
    partTags: p.partTags !== undefined ? optionalStringArray(p.partTags, "partTags", 10, 64) : undefined,
    dwellMs: requireBoundedInt(p.dwellMs, "dwellMs", 0, 86_400_000), notifyPort: ctx.ports.notify, nowUtcMs: now,
  }), "reviewStatus verdict decisionId")),
  "reviewer.listHistory": withReviewer(async ({ ctx, now }, p, s) => {
    const limit = optLimit(p), res = await fulfillment.listReviewerHistory(ctx.db, { reviewerId: s.reviewerId, tokenVersion: s.claims.tv, limit, nowUtcMs: now });
    return { reviewer: projectReviewer(res.reviewer), stats: pickScalars(res.stats, STATS_SPEC), decisions: mapObjects(res.decisions, (d: ReviewDecisionDoc) => ({ ...pickScalars(d, "_id reviewId reviewerId reviewerName skuCode verdict dwellMs createdAt"), partTags: pickStrArr(d.partTags) })) };
  }),
});

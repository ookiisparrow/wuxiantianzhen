import { HOUR_MS, type ReviewVerdict } from "@wxtz/shared";
import { sanitizeReviewerForClient } from "../../kit/crypto.ts";
import { optionalBoundedInt, optionalStringArray, requireBoundedInt, requireEnum, requireString } from "../../kit/parse.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import { signReviewerJwt } from "../adminJwt.ts";
import {
  assertLoginNotRateLimited, assertReviewerChannel, clearLoginFailures,
  recordLoginFailure, requireReviewerSession, type VerifiedReviewerSession,
} from "./guards.ts";
import { resolveReviewPhotos } from "./helpers.ts";
import type { RouteContext, RouteHandler, RouteMap } from "./types.ts";

const withReviewer = (fn: (rc: RouteContext, p: Record<string, unknown>, s: VerifiedReviewerSession) => Promise<unknown>): RouteHandler =>
  async (rc, p) => fn(rc, p, await requireReviewerSession(rc.ctx, p, rc.now));

export const routes: RouteMap = {
  "reviewer.login": async ({ ctx, now }, payload) => {
    assertReviewerChannel(ctx);
    const username = requireString(payload.username, "username", 64);
    const password = requireString(payload.password, "password", 128);
    assertLoginNotRateLimited(ctx, "reviewer", username, now);

    let acc;
    try {
      acc = await fulfillment.authenticateReviewerAccount(ctx.db, { username, password });
    } catch (err: unknown) {
      recordLoginFailure(ctx, "reviewer", username, now);
      throw err;
    }
    clearLoginFailures("reviewer", username);

    const expiresAt = now + 7 * 24 * HOUR_MS;
    const token = signReviewerJwt(
      { sub: acc._id, username: acc.username, displayName: acc.displayName, role: "reviewer", exp: expiresAt, tv: acc.tokenVersion ?? 1 },
      ctx.adminJwtSecret,
    );
    return { token, expiresAt, reviewer: sanitizeReviewerForClient(acc) };
  },

  "reviewer.listPending": withReviewer(async ({ ctx, now }, p, s) => {
    const limit = optionalBoundedInt(p.limit, "limit", 1, 100) ?? 50;
    const res = await fulfillment.listPendingReviewsForReviewer(ctx.db, {
      reviewerId: s.reviewerId, callerWeaverUserId: s.callerWeaverUserId, tokenVersion: s.claims.tv, nowUtcMs: now,
    });
    return { ...res, pendingReviews: await resolveReviewPhotos(ctx, res.pendingReviews.slice(0, limit)) };
  }),

  "reviewer.getCard": withReviewer(async ({ ctx }, p, s) => {
    const card = await fulfillment.getBlindReviewCardForReviewer(ctx.db, {
      reviewId: requireString(p.reviewId, "reviewId", 80),
      reviewerId: s.reviewerId, callerWeaverUserId: s.callerWeaverUserId, tokenVersion: s.claims.tv,
    });
    return (await resolveReviewPhotos(ctx, [card]))[0]!;
  }),

  "reviewer.decide": withReviewer(async ({ ctx, now }, p, s) =>
    fulfillment.submitReviewerDecision(ctx.db, {
      reviewId: requireString(p.reviewId, "reviewId", 80),
      reviewerId: s.reviewerId, callerWeaverUserId: s.callerWeaverUserId, tokenVersion: s.claims.tv,
      verdict: requireEnum(p.verdict, "verdict", ["exquisite", "pass", "reject"] as const) as ReviewVerdict,
      partTags: p.partTags !== undefined ? optionalStringArray(p.partTags, "partTags", 10, 64) : undefined,
      dwellMs: requireBoundedInt(p.dwellMs, "dwellMs", 0, 86_400_000),
      nowUtcMs: now,
    }),
  ),

  "reviewer.listHistory": withReviewer(async ({ ctx, now }, p, s) =>
    fulfillment.listReviewerHistory(ctx.db, {
      reviewerId: s.reviewerId, tokenVersion: s.claims.tv,
      limit: optionalBoundedInt(p.limit, "limit", 1, 100) ?? 50, nowUtcMs: now,
    }),
  ),
};

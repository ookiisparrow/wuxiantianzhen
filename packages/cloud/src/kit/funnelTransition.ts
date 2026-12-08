import {
  COLLECTIONS,
  DAY_MS,
  RECRUIT_FUNNEL_SPEC,
  canTransition,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type UserDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

export interface FunnelReviewOutcome {
  approved: boolean;
  rejectReason?: string;
  now: number;
}

export interface FunnelTransitionResult {
  updated: boolean;
  nextStage?: RecruitFunnelDoc["stage"];
  funnel?: RecruitFunnelDoc;
}

/**
 * Atomically transitions `RECRUIT_FUNNEL` (with version+stage CAS) and mirrors stage/patch onto `USERS`
 * inside the caller's existing transaction.
 */
export async function advanceFunnelStageTx(
  tx: DbAdapter,
  funnel: Pick<RecruitFunnelDoc, "_id" | "userId" | "stage" | "version">,
  toStage: RecruitFunnelDoc["stage"],
  now: number,
  funnelPatch?: (cur: RecruitFunnelDoc) => Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version">>,
  userPatch?: (cur: UserDoc) => Partial<Omit<UserDoc, "_id">>,
): Promise<FunnelTransitionResult> {
  if (!canTransition(RECRUIT_FUNNEL_SPEC, funnel.stage, toStage)) {
    return { updated: false };
  }
  const upd = await tx.atomicUpdate<RecruitFunnelDoc>(
    COLLECTIONS.RECRUIT_FUNNEL,
    funnel._id,
    (cur) => cur.version === funnel.version && cur.stage === funnel.stage,
    (cur) => ({
      ...cur,
      ...(funnelPatch ? funnelPatch(cur) : {}),
      stage: toStage,
      version: cur.version + 1,
      updatedAt: now,
    }),
  );
  if (upd.updated && (toStage !== funnel.stage || userPatch)) {
    await tx.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      funnel.userId,
      () => true,
      (u) => ({ ...u, funnelStage: toStage, ...(userPatch ? userPatch(u) : {}), updatedAt: now }),
    );
  }
  return { updated: upd.updated, nextStage: upd.doc?.stage, funnel: upd.doc ?? undefined };
}

export async function applyFunnelReviewOutcomeTx(
  tx: DbAdapter,
  review: Pick<PhotoReviewDoc, "_id" | "scene" | "targetId" | "weaverId">,
  outcome: FunnelReviewOutcome,
): Promise<FunnelTransitionResult> {
  if (review.scene !== "funnel_portfolio" && review.scene !== "funnel_trial") return { updated: false };
  const funnel = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, review.targetId);
  if (!funnel) return { updated: false };

  if (review.scene === "funnel_portfolio") {
    if (funnel.stage !== "apply_entry" || (funnel.portfolioReviewId && funnel.portfolioReviewId !== review._id)) {
      return { updated: false };
    }
    const reasonText = outcome.rejectReason?.trim() || "作品集未达标，请重新上传清晰作品照";
    return advanceFunnelStageTx(tx, funnel, "apply_entry", outcome.now, () => ({
      portfolioRejected: !outcome.approved,
      portfolioRejectReason: outcome.approved ? undefined : reasonText,
    }));
  }

  if (funnel.stage !== "trial_make" || (funnel.trialReviewId && funnel.trialReviewId !== review._id)) {
    return { updated: false };
  }
  if (outcome.approved) {
    return advanceFunnelStageTx(tx, funnel, "sample_inspect", outcome.now, () => ({ trialPassedAt: outcome.now }));
  }
  if (funnel.trialAttempts >= 2) {
    return advanceFunnelStageTx(tx, funnel, "rejected", outcome.now, () => ({
      cooldownUntil: outcome.now + 30 * DAY_MS,
    }));
  }
  return advanceFunnelStageTx(tx, funnel, "trial_make", outcome.now);
}

import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, RECRUIT_FUNNEL_SPEC, asPhotoReviewId, asRecruitFunnelId, canTransition, type PhotoReviewDoc, type PhotoReviewId, type RecruitFunnelDoc, type RecruitFunnelId, type UserDoc, type UserId } from "@wxtz/shared";
import { atomicTransitionStateDoc, claimTransitionCapability, type DbReadWrite, type TxDbAdapter } from "./db.ts";
import { insertPhotoReviewTx, transitionPhotoReviewTx } from "./transition.ts";

const FUNNEL_TRANSITION_CAP = claimTransitionCapability("funnelTransition");

export const resolvePortfolioReviewId = (f: { userId: string; portfolioReviewId?: PhotoReviewId; portfolioAttempts: number }): PhotoReviewId | undefined =>
  f.portfolioReviewId ?? (f.portfolioAttempts > 0 ? asPhotoReviewId(`rev_portfolio_${f.userId}_${f.portfolioAttempts}`) : undefined);
export const insertFunnelPhotoReviewTx = (
  tx: TxDbAdapter,
  p: { _id: PhotoReviewId; scene: "funnel_portfolio" | "funnel_trial"; targetId: RecruitFunnelId; weaverId: UserId; photoFileIds: string[]; photoSlots?: PhotoReviewDoc["photoSlots"]; now: number; conflictMsg: string },
): Promise<void> =>
  insertPhotoReviewTx(tx, {
    _id: p._id, scene: p.scene, targetId: p.targetId, weaverId: p.weaverId, ...(p.photoSlots ? { photoSlots: p.photoSlots } : {}),
    photoFileIds: p.photoFileIds, imageHashes: [], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1, slaDeadlineAt: p.now + 2 * HOUR_MS, voteCount: 0, status: "pending", version: 1, createdAt: p.now,
  }, p.conflictMsg);
export async function approveFunnelReviewTx(
  tx: TxDbAdapter, reviewId: PhotoReviewId, decidedBy: string, now: number, opts?: { conflictMsg?: string; applyOutcome?: boolean },
): Promise<boolean> {
  const rev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, reviewId);
  if (!rev || (rev.scene !== "funnel_portfolio" && rev.scene !== "funnel_trial") || (rev.status !== "pending" && rev.status !== "needs_admin")) return false;
  const tr = await transitionPhotoReviewTx(tx, rev, "approved", { finalDecisionBy: decidedBy, decidedAt: now }, now, opts?.conflictMsg);
  if (tr.moved && opts?.applyOutcome) await applyFunnelReviewOutcomeTx(tx, rev, { approved: true, now });
  return tr.moved;
}

export interface FunnelReviewOutcome { approved: boolean; rejectReason?: string; now: number }
export interface FunnelTransitionResult { updated: boolean; nextStage?: RecruitFunnelDoc["stage"]; funnel?: RecruitFunnelDoc }
export async function advanceFunnelStageTx(
  tx: DbReadWrite, funnel: Pick<RecruitFunnelDoc, "_id" | "userId" | "stage" | "version">, toStage: RecruitFunnelDoc["stage"], now: number,
  funnelPatch?: (cur: RecruitFunnelDoc) => Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version">>,
  userPatch?: (cur: UserDoc) => Partial<Omit<UserDoc, "_id">>,
): Promise<FunnelTransitionResult> {
  if (!canTransition(RECRUIT_FUNNEL_SPEC, funnel.stage, toStage)) return { updated: false };
  const upd = await atomicTransitionStateDoc(
    FUNNEL_TRANSITION_CAP,
    tx,
    COLLECTIONS.RECRUIT_FUNNEL, funnel._id,
    (cur) => cur.version === funnel.version && cur.stage === funnel.stage,
    (cur) => ({ ...cur, ...(funnelPatch ? funnelPatch(cur) : {}), stage: toStage, version: cur.version + 1, updatedAt: now }),
  );
  if (upd.updated && (toStage !== funnel.stage || userPatch)) {
    const userUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, funnel.userId, () => true, (u) => ({ ...u, funnelStage: toStage, ...(userPatch ? userPatch(u) : {}), updatedAt: now }));
    if (!userUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `漏斗关联用户不存在 (${funnel.userId})`);
  }
  return { updated: upd.updated, nextStage: upd.doc?.stage, funnel: upd.doc ?? undefined };
}
export async function applyFunnelReviewOutcomeTx(
  tx: DbReadWrite, review: Pick<PhotoReviewDoc, "_id" | "scene" | "targetId" | "weaverId">, outcome: FunnelReviewOutcome,
): Promise<FunnelTransitionResult> {
  if (review.scene !== "funnel_portfolio" && review.scene !== "funnel_trial") return { updated: false };
  const rawTargetId: string = review.targetId;
  const funnel = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, asRecruitFunnelId(rawTargetId));
  if (!funnel) return { updated: false };
  if (review.scene === "funnel_portfolio") {
    if (funnel.stage !== "apply_entry" || (funnel.portfolioReviewId && funnel.portfolioReviewId !== review._id)) return { updated: false };
    const reasonText = outcome.rejectReason?.trim() || "作品集未达标，请重新上传清晰作品照";
    return advanceFunnelStageTx(tx, funnel, "apply_entry", outcome.now, () => ({ portfolioRejected: !outcome.approved, portfolioRejectReason: outcome.approved ? undefined : reasonText }));
  }
  if (funnel.stage !== "trial_make" || (funnel.trialReviewId && funnel.trialReviewId !== review._id)) return { updated: false };
  if (outcome.approved) return advanceFunnelStageTx(tx, funnel, "sample_inspect", outcome.now, () => ({ trialPassedAt: outcome.now }));
  if (funnel.trialAttempts >= 2) return advanceFunnelStageTx(tx, funnel, "rejected", outcome.now, () => ({ cooldownUntil: outcome.now + 30 * DAY_MS }));
  return advanceFunnelStageTx(tx, funnel, "trial_make", outcome.now);
}
export async function replaceFunnelQuizStateTx(
  tx: DbReadWrite,
  existing: Pick<RecruitFunnelDoc, "_id" | "stage" | "version" | "exitedAt" | "depositStatus">,
  nextDoc: RecruitFunnelDoc,
  isStartingNewCycle: boolean,
  isReapplyingAfterExit: boolean,
): Promise<{ updated: boolean; doc: RecruitFunnelDoc | null }> {
  if (!isStartingNewCycle && !canTransition(RECRUIT_FUNNEL_SPEC, existing.stage, nextDoc.stage)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Illegal funnel transition: ${existing.stage} -> ${nextDoc.stage}`);
  }
  if (isStartingNewCycle && existing.stage !== "rejected" && !isReapplyingAfterExit) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Cannot start new funnel cycle from stage: ${existing.stage}`);
  }
  if (nextDoc._id !== existing._id || nextDoc.version !== existing.version + 1) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid funnel quiz state update for ${existing._id}`);
  }
  return atomicTransitionStateDoc(
    FUNNEL_TRANSITION_CAP,
    tx,
    COLLECTIONS.RECRUIT_FUNNEL,
    existing._id,
    (cur) => cur.version === existing.version && cur.stage === existing.stage,
    () => nextDoc,
  );
}
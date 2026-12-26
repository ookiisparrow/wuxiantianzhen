import { AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, RECRUIT_FUNNEL_SPEC, asPhotoReviewId, asRecruitFunnelId, canTransition, type PhotoReviewDoc, type PhotoReviewId, type RecruitFunnelDoc, type RecruitFunnelId, type ShipmentDoc, type UserDoc, type UserId } from "@wxtz/shared";
import { atomicPatchStateDoc, atomicTransitionStateDoc, claimTransitionCapability, findFirst, type DbAdapter, type DbReadWrite, type TxDbAdapter } from "./db.ts";
import { insertPhotoReviewTx, transitionPhotoReviewTx } from "./transition.ts";

const FUNNEL_TRANSITION_CAP = claimTransitionCapability("funnelTransition");
const FUNNEL_SAMPLE_THIRD_ID_RE = /^(funnel_[^\s/?#%\\\x00-\x1f\x7f]+)_sample(?:_r\d+)?$/;
export const CLEAR_SAMPLE_SHIPMENT_PATCH = {
  sampleTrackingNo: undefined, sampleShippedAt: undefined, samplePickedUpAt: undefined, sampleReceivedAt: undefined,
  samplePickupTaskId: undefined, samplePickupOrderId: undefined, samplePickupCode: undefined, samplePickupWindow: undefined,
} as const;
export const parseFunnelSampleThirdOrderId = (thirdOrderId?: string): RecruitFunnelId | undefined => {
  const matched = FUNNEL_SAMPLE_THIRD_ID_RE.exec(thirdOrderId?.trim() ?? "")?.[1];
  return matched && matched.length <= 256 && !matched.includes("..") ? asRecruitFunnelId(matched) : undefined;
};
export async function patchFunnelCas(
  db: DbReadWrite, cur: RecruitFunnelDoc, extraGuard: (doc: RecruitFunnelDoc) => boolean,
  patch: Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version" | "updatedAt">> & { readonly stage?: never }, conflictMsg: string, now: number,
): Promise<RecruitFunnelDoc> {
  const upd = await atomicPatchStateDoc(db, COLLECTIONS.RECRUIT_FUNNEL, cur._id, (doc) => doc.version === cur.version && extraGuard(doc), (doc) => ({ ...patch, version: doc.version + 1, updatedAt: now }));
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  return upd.doc;
}
export async function handleFunnelSampleLogisticsWebhook(
  db: DbAdapter, params: { thirdOrderId?: string; taskId?: string; orderId?: string; state: string; trackingNo?: string }, now: number,
): Promise<{ handled: boolean; scene: "funnel_sample"; funnelId: RecruitFunnelId; packageId: RecruitFunnelId; shipmentStatus: ShipmentDoc["status"]; packageStatus: "ready_to_ship" } | null> {
  const taskId = params.taskId?.trim() || undefined, orderId = params.orderId?.trim() || undefined;
  const trackingNo = params.trackingNo?.trim() || undefined, cleanThird = params.thirdOrderId?.trim() || undefined;
  const thirdFunnelId = parseFunnelSampleThirdOrderId(cleanThird);
  const found = (taskId ? await findFirst<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, { samplePickupTaskId: taskId }) : null)
    ?? (orderId ? await findFirst<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, { samplePickupOrderId: orderId }) : null)
    ?? (thirdFunnelId ? await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, thirdFunnelId) : null);
  if (!found) return null;
  const isCancelOrFail = params.state === "cancelled" || params.state === "pickup_failed";
  const isPickedOrTransit = params.state === "picked_up" || params.state === "in_transit";
  const isProgress = isPickedOrTransit || params.state === "signed" || params.state === "in_progress";
  const matchesActive = (d: RecruitFunnelDoc): boolean =>
    d.stage === "sample_inspect" && d.sampleShippingMode !== "self_dropoff" && !d.sampleReceivedAt
    && (!isCancelOrFail || !d.samplePickedUpAt)
    && (!cleanThird || thirdFunnelId === d._id)
    && (taskId ? d.samplePickupTaskId === taskId : Boolean(orderId && d.samplePickupOrderId === orderId))
    && (!orderId || !d.samplePickupOrderId || d.samplePickupOrderId === orderId);
  const mkRes = (handled: boolean, f: RecruitFunnelDoc, st?: string): { handled: boolean; scene: "funnel_sample"; funnelId: RecruitFunnelId; packageId: RecruitFunnelId; shipmentStatus: ShipmentDoc["status"]; packageStatus: "ready_to_ship" } => ({
    handled, scene: "funnel_sample", funnelId: f._id, packageId: f._id, packageStatus: "ready_to_ship",
    shipmentStatus: f.sampleReceivedAt ? "signed" : st === "cancelled" ? "cancelled" : st === "pickup_failed" ? "ready_to_ship" : f.samplePickedUpAt || st === "picked_up" || st === "in_transit" ? "in_transit" : f.samplePickupTaskId ? "pickup_scheduled" : "ready_to_ship",
  });
  if (!isCancelOrFail && !isProgress) return mkRes(false, found);
  let cur = found;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (!matchesActive(cur)) return mkRes(false, cur);
    const nextTrack = trackingNo || cur.sampleTrackingNo, nextOrderId = cur.samplePickupOrderId ?? orderId;
    const nextShippedAt = isPickedOrTransit || params.state === "signed" ? (cur.sampleShippedAt ?? now) : cur.sampleShippedAt;
    const nextPickedUpAt = isPickedOrTransit || params.state === "signed" ? (cur.samplePickedUpAt ?? now) : cur.samplePickedUpAt;
    const nextReceivedAt = params.state === "signed" ? now : cur.sampleReceivedAt;
    if (!isCancelOrFail && nextTrack === cur.sampleTrackingNo && nextOrderId === cur.samplePickupOrderId && nextShippedAt === cur.sampleShippedAt && nextPickedUpAt === cur.samplePickedUpAt && nextReceivedAt === cur.sampleReceivedAt) {
      return mkRes(false, cur, params.state);
    }
    const patch = isCancelOrFail ? CLEAR_SAMPLE_SHIPMENT_PATCH : { sampleTrackingNo: nextTrack, samplePickupOrderId: nextOrderId, sampleShippedAt: nextShippedAt, samplePickedUpAt: nextPickedUpAt, sampleReceivedAt: nextReceivedAt };
    const upd = await atomicPatchStateDoc(db, COLLECTIONS.RECRUIT_FUNNEL, cur._id, (d) => d.version === cur.version && matchesActive(d), (d) => ({ ...patch, version: d.version + 1, updatedAt: now }));
    if (upd.updated && upd.doc) return mkRes(true, upd.doc, params.state);
    const reloaded = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, cur._id);
    if (!reloaded || !matchesActive(reloaded)) return mkRes(false, reloaded ?? cur);
    cur = reloaded;
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "寄样物流回调并发冲突超过重试上限");
}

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
  const funnel = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, asRecruitFunnelId(String(review.targetId)));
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
import crypto from "node:crypto";
import {
  COLLECTIONS, CST_OFFSET_MS, DAY_MS, HOUR_MS, AppError, ERROR_CODES, RECRUIT_FUNNEL_SPEC, asBagStickerBatchId, asNonNegativeFen, asPhotoReviewId, asUserId, canTransition, formatDoudianAddressAlias,
  formatWeaverShortCode, inferProvinceShortCode, inferRegionFromProvince, isValidWeaverShortCode, nextNonFourShortSeq, normalizeDoudianShopId, type AcceptEntityId, type AddressDoc,
  type BagStickerDoc, type CollectionIdBrandMap, type Fen, type OrderPackageDoc, type PhotoReviewDoc, type PhotoReviewId, type ProvinceShortCode, type RecruitFunnelDoc, type RecruitFunnelId, type RegionCode, type ShipmentDoc, type ShippingMode,
  type SilentPoolTier, type SystemConfigDoc, type UserDoc, type UserId
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { evaluateLiveRecruitGate, getTypedConfig, readConfigValue } from "../kit/config.ts";
import { atomicPatchStateDoc, type CollectionDocMap, type DbAdapter, type DbDocInput, type DbReadWrite, type PuttableCollectionName } from "../kit/db.ts";
import { countOccupiedDoudianShopSlots } from "../kit/doudian.ts";
import { advanceFunnelStageTx, replaceFunnelQuizStateTx } from "../kit/funnelTransition.ts";
import { bagStickerId, recruitFunnelId, shipmentId } from "../kit/ids.ts";
import { LOCK1_IN_FLIGHT_DOUYIN_STATUSES } from "../kit/orderLifecycle.ts";
import { optionalBoundedInt, requireArray, requireNonNegativeInt, requireString } from "../kit/parse.ts";
import { recordDeadLetter } from "../kit/resilience.ts";
import { mustTransitionDoc } from "../kit/transition.ts";
import type { LogisticsPort } from "../ports/index.ts";
import { KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS } from "../ports/kuaidi100.ts";

const MAX_SAMPLE_PICKUP_RESCHEDULES = 3, MAX_WEAVER_NO_ALLOC_RETRIES = 64, MAX_D1_AUTO_SLOTS = 495, MAX_D1_PHYSICAL_SLOTS = 499, SOLE_PROP_EVICT_MIN_REST_MS = 30 * DAY_MS;
const SAMPLE_COD_ALLOWED_CARRIERS: ReadonlySet<string> = new Set(KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS);
const WEAVER_NO_COLLISION_SENTINEL = "WXTZ_WEAVER_NO_COLLISION_RETRY";
const formatFunnelReviewId = (kind: "portfolio" | "trial", userId: string, cycleNo: number, attemptNo: number): PhotoReviewId => {
  const digest = crypto.createHash("sha256").update(`wxtz-blind-rev:${kind}:${userId}:c${cycleNo}:a${attemptNo}`).digest("hex").slice(0, 18);
  return asPhotoReviewId(`rev_${kind}_${digest}`);
};
const weaverNoReservationId = (code: string): string => `weaverNo_${code}`;
const weaverSeqConfigId = (provCode: string, yearTwo: number): string => `weaverSeq_${provCode}${String(Math.abs(Math.trunc(yearTwo)) % 100).padStart(2, "0")}`;
const samplePickupReschedConfigId = (funnelId: string, cycleNo: number, sampleAttempts: number): string => `samplePickupResched_${funnelId}_c${cycleNo}_a${sampleAttempts}`;
const weaverSeqExhaustedError = (provCode: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, `省份 ${provCode} 年度织女短编号序列已耗尽（超过 999），请联系研发扩容`);
async function upsertCasDocTx<C extends PuttableCollectionName>(tx: DbReadWrite, col: C, existing: CollectionDocMap[C] | null, guard: (cur: CollectionDocMap[C]) => boolean, nextDoc: CollectionDocMap[C], onConflict: () => never): Promise<void> {
  const ok = existing
    ? (await tx.atomicUpdate<never, C>(col, nextDoc._id as AcceptEntityId<CollectionIdBrandMap[C]>, guard, () => nextDoc)).updated
    : (await tx.insert<never, C>(col, nextDoc as DbDocInput<CollectionDocMap[C]>)).inserted;
  if (!ok) onConflict();
}
async function updateFunnelCas(
  db: DbReadWrite, cur: RecruitFunnelDoc, extraGuard: (doc: RecruitFunnelDoc) => boolean,
  patch: Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version" | "updatedAt">> & { readonly stage?: never }, conflictMsg: string, now: number,
): Promise<RecruitFunnelDoc> {
  const upd = await atomicPatchStateDoc(db, COLLECTIONS.RECRUIT_FUNNEL, cur._id, (doc) => doc.version === cur.version && extraGuard(doc), (doc) => ({ ...patch, version: doc.version + 1, updatedAt: now }));
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  return upd.doc;
}
async function mustAdvanceFunnelStageTx(
  tx: DbReadWrite, funnel: Pick<RecruitFunnelDoc, "_id" | "userId" | "stage" | "version">, toStage: RecruitFunnelDoc["stage"], now: number, conflictMsg: string,
  funnelPatch?: (cur: RecruitFunnelDoc) => Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version">>, userPatch?: (cur: UserDoc) => Partial<Omit<UserDoc, "_id">>,
): Promise<RecruitFunnelDoc> {
  const res = await advanceFunnelStageTx(tx, funnel, toStage, now, funnelPatch, userPatch);
  if (!res.updated || !res.funnel) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  return res.funnel;
}
const buildFunnelPhotoReview = (p: { _id: PhotoReviewId; scene: "funnel_portfolio" | "funnel_trial"; targetId: RecruitFunnelId; weaverId: UserId; photoFileIds: string[]; photoSlots?: PhotoReviewDoc["photoSlots"]; now: number }): PhotoReviewDoc => ({
  _id: p._id, scene: p.scene, targetId: p.targetId, weaverId: p.weaverId, ...(p.photoSlots ? { photoSlots: p.photoSlots } : {}),
  photoFileIds: p.photoFileIds, imageHashes: [], duplicateFlag: false, isCalibrationSample: false, requiredVotes: 1, slaDeadlineAt: p.now + 2 * HOUR_MS, voteCount: 0, status: "pending", version: 1, createdAt: p.now,
});
async function assertNoBlockingReviewTx(tx: DbReadWrite, reviewId: string | undefined, pendingMsg: string, approvedMsg: string): Promise<void> {
  if (!reviewId) return;
  const prevRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(reviewId));
  if (prevRev && (prevRev.status === "pending" || prevRev.status === "needs_admin")) throw new AppError(ERROR_CODES.CAS_CONFLICT, pendingMsg);
  if (prevRev?.status === "approved") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, approvedMsg);
}
async function cancelSamplePickupWithAlert(
  db: DbAdapter, logistics: LogisticsPort,
  p: { taskId: string; reason: string; orderId?: string; funnelId: string; userId: UserId; nowUtcMs: number },
): Promise<void> {
  try {
    await logistics.cancelPickup(p.taskId, p.reason, p.orderId, "sender_cod");
  } catch (cancelErr: unknown) {
    const msg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
    await recordDeadLetter(db, {
      service: "kuaidi100", operation: "cancel_sample_pickup", targetId: p.taskId,
      errorMessage: msg, payload: { funnelId: p.funnelId, userId: p.userId, orderId: p.orderId, reason: p.reason }, nowUtcMs: p.nowUtcMs,
    });
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_kd100_sample_cancel_${p.funnelId}_${p.taskId}`, userId: p.userId, role: "weaver", type: "order_issue", relatedId: p.funnelId,
      nowUtcMs: p.nowUtcMs, alertSeverity: "critical",
      content: `考级寄样快递单（任务 ${p.taskId}，漏斗 ${p.funnelId}，原因 ${p.reason}）自动取消失败：${msg}，请人工核实避免快递员空跑`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_kd100_sample_cancel_${p.funnelId}_${p.taskId}`, scene: "kuaidi100_sample_cancel_failed", nowUtcMs: p.nowUtcMs,
      payload: { funnelId: p.funnelId, userId: p.userId, taskId: p.taskId, orderId: p.orderId, reason: p.reason, error: msg },
    });
  }
}
export async function submitFunnelEntryStep1(
  db: DbAdapter,
  params: { userId: string; province: string; city: string; activeRecruitRegions: readonly RegionCode[]; ageConfirmed?: boolean; quizCorrectCount: number; portfolioPhotoFileIds: string[]; nowUtcMs?: number },
): Promise<{ passedQuizAndRegion: boolean; stage: RecruitFunnelDoc["stage"]; silentPool?: SilentPoolTier; reason?: string }> {
  const now = params.nowUtcMs ?? Date.now();
  if (params.ageConfirmed === false) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "报名接单须年满 18 周岁");
  const province = requireString(params.province, "province"), city = requireString(params.city, "city");
  requireNonNegativeInt(params.quizCorrectCount, "quizCorrectCount");
  if (requireArray(params.portfolioPhotoFileIds, "portfolioPhotoFileIds").length < 3) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请至少上传 3 张历史钩织作品照");
  const uid = asUserId(params.userId), fId = recruitFunnelId(uid), region = inferRegionFromProvince(province);
  const regionOk = params.activeRecruitRegions.includes(region), silentPool: SilentPoolTier = regionOk ? "priority" : "reserve", quizOk = params.quizCorrectCount >= 7;
  return db.transaction(async (tx) => {
    const [existing, userDoc] = await Promise.all([tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId), tx.get<UserDoc>(COLLECTIONS.USERS, uid)]);
    if (existing?.stage === "rejected" && existing.cooldownUntil && now < existing.cooldownUntil) throw new AppError(ERROR_CODES.FORBIDDEN, "当前处于 30 天冷却期内，期满后可重新申请");
    const isReapplyingAfterExit = Boolean(existing?.exitedAt) || existing?.depositStatus === "refunded" || userDoc?.exitStatus === "exited";
    if (existing && existing.stage !== "apply_entry" && existing.stage !== "rejected" && !isReapplyingAfterExit) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前漏斗阶段 (${existing.stage}) 不可重复提交报名入口`);
    if (!existing && userDoc?.funnelStage && !["none", "apply_entry", "rejected"].includes(userDoc.funnelStage)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前账号状态 (${userDoc.funnelStage}) 不可重复提交报名入口`);
    if (existing?.stage === "apply_entry" && !isReapplyingAfterExit) {
      await assertNoBlockingReviewTx(tx, existing.portfolioReviewId, "历史作品集正在审核中，请等待审核结果", "历史作品集已通过审核，请直接解锁考级小样");
    }
    const isStartingNewCycle = Boolean(existing && (existing.stage === "rejected" || isReapplyingAfterExit));
    const nextCycleNo = isStartingNewCycle ? (existing!.cycleNo ?? 1) + 1 : (existing?.cycleNo ?? 1);
    const nextAttempts = (existing && !isStartingNewCycle ? existing.quizAttempts : 0) + 1;
    const exceeded = !quizOk && nextAttempts > 2;
    const portfolioAttemptNo = quizOk ? (isStartingNewCycle ? 1 : (existing?.portfolioAttempts ?? 0) + 1) : (isStartingNewCycle ? 0 : (existing?.portfolioAttempts ?? 0));
    const reviewId = quizOk ? formatFunnelReviewId("portfolio", uid, nextCycleNo, portfolioAttemptNo) : undefined;
    const doc: RecruitFunnelDoc = {
      _id: fId, userId: uid, stage: exceeded ? "rejected" : "apply_entry", cycleNo: nextCycleNo, silentPool, regionCheckPassed: regionOk, ageConfirmed: true,
      quizAttempts: nextAttempts, portfolioAttempts: portfolioAttemptNo, ...(reviewId ? { portfolioReviewId: reviewId } : {}), portfolioRejected: false, trialAttempts: 0,
      sampleAttempts: 0, depositStatus: "abolished", cooldownUntil: exceeded ? now + 30 * DAY_MS : undefined, version: (existing?.version ?? 0) + 1, updatedAt: now,
    };
    if (quizOk) {
      const uUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, uid, () => true, (u) => ({ ...u, regionCode: region, poolTier: silentPool, cityQuotaKey: `${province}-${city}`, ageConfirmedAt: u.ageConfirmedAt ?? now, funnelStage: "apply_entry", updatedAt: now }));
      if (!uUpd.updated && userDoc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "用户信息并发变更，请重试");
    }
    if (existing) {
      if (!isStartingNewCycle && !canTransition(RECRUIT_FUNNEL_SPEC, existing.stage, doc.stage)) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Illegal funnel transition: ${existing.stage} -> ${doc.stage}`);
      }
      const fUpd = await replaceFunnelQuizStateTx(tx, existing, doc, isStartingNewCycle, isReapplyingAfterExit);
      if (!fUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "报名状态并发冲突，请重试");
    } else if (!(await tx.insert(COLLECTIONS.RECRUIT_FUNNEL, doc)).inserted) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "报名状态并发冲突，请重试");
    }
    if (!quizOk) {
      if (exceeded) {
        const uUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, uid, () => true, (u) => ({ ...u, funnelStage: "rejected", updatedAt: now }));
        if (!uUpd.updated && userDoc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "用户信息并发变更，请重试");
      }
      return { passedQuizAndRegion: false, stage: doc.stage, silentPool, reason: exceeded ? "基础常识测验超过 2 次未通过，进入 30 天冷却期" : "基础常识测验未达标，请重答" };
    }
    const reviewIns = await tx.insert(COLLECTIONS.PHOTO_REVIEWS, buildFunnelPhotoReview({ _id: reviewId!, scene: "funnel_portfolio", targetId: fId, weaverId: uid, photoFileIds: [...params.portfolioPhotoFileIds], now }));
    if (!reviewIns.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, "历史作品集审核单生成冲突，请重试");
    return { passedQuizAndRegion: true, stage: "apply_entry", silentPool };
  });
}
export async function passPortfolioAndUnlockExamSample(
  db: DbAdapter, params: { userId: string; examSampleCode?: string; requireApprovedPortfolio?: boolean; nowUtcMs?: number },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now(), fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || !canTransition(RECRUIT_FUNNEL_SPEC, cur.stage, "trial_make")) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前漏斗阶段不可解锁考级小样");
  if (params.requireApprovedPortfolio) {
    const expectedReviewId = cur.portfolioReviewId ?? (cur.portfolioAttempts > 0 ? `rev_portfolio_${params.userId}_${cur.portfolioAttempts}` : undefined);
    const portfolioApproved = expectedReviewId
      ? await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(expectedReviewId)).then((rev) => Boolean(rev && rev.scene === "funnel_portfolio" && rev.targetId === fId && rev.status === "approved"))
      : (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "funnel_portfolio", targetId: fId, status: "approved" }, undefined, { limit: 1 })).length > 0;
    if (!portfolioApproved) throw new AppError(ERROR_CODES.FORBIDDEN, "历史作品集盲审通过后方可解锁考级小样");
  }
  return db.transaction((tx) => mustAdvanceFunnelStageTx(tx, cur, "trial_make", now, "漏斗状态并发冲突，请刷新重试", () => ({ examSampleCode: params.examSampleCode ?? "EXAM-SAMPLE-NON-SALE-01" })));
}
export async function submitFunnelTrialPhotos(
  db: DbAdapter, params: { userId: string; frontPhotoFileId: string; sidePhotoFileId: string; nowUtcMs?: number },
): Promise<{ funnel: RecruitFunnelDoc; reviewId: string }> {
  const now = params.nowUtcMs ?? Date.now(), front = requireString(params.frontPhotoFileId, "frontPhotoFileId"), side = requireString(params.sidePhotoFileId, "sidePhotoFileId"), fId = recruitFunnelId(params.userId);
  return db.transaction(async (tx) => {
    const cur = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
    if (!cur || cur.stage !== "trial_make") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在考级小样试钩阶段");
    await assertNoBlockingReviewTx(tx, cur.trialReviewId, "当前试钩照片正在审核中，请等待审核结果", "试钩照片已审核通过，无需重复提交");
    if (cur.trialAttempts >= 2) throw new AppError(ERROR_CODES.FORBIDDEN, "试钩照片提交次数已达上限（最多 2 次）");
    const attemptNo = cur.trialAttempts + 1, reviewId = formatFunnelReviewId("trial", params.userId, cur.cycleNo ?? 1, attemptNo);
    const funnel = await updateFunnelCas(tx, cur, (d) => d.stage === "trial_make" && d.trialAttempts < 2, { trialAttempts: attemptNo, trialReviewId: reviewId }, "试钩照片提交并发冲突，请刷新重试", now);
    const reviewIns = await tx.insert(COLLECTIONS.PHOTO_REVIEWS, buildFunnelPhotoReview({ _id: reviewId, scene: "funnel_trial", targetId: fId, weaverId: asUserId(params.userId), photoSlots: { frontOnScaleCard: front, sidePlumpness: side }, photoFileIds: [front, side], now }));
    if (!reviewIns.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, "试钩照片审核单生成冲突，请重试");
    return { funnel, reviewId };
  });
}
export async function scheduleFunnelSampleShipment(
  db: DbAdapter, logistics: LogisticsPort,
  params: { userId: string; mode: ShippingMode; senderAddress?: AddressDoc; receiverAddress?: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">; pickupWindow?: string; trackingNo?: string; carrierCode?: string; nowUtcMs?: number },
): Promise<{ funnel: RecruitFunnelDoc; trackingNo?: string; pickupCode?: string; taskId?: string; carrierCode?: string }> {
  const now = params.nowUtcMs ?? Date.now(), fId = recruitFunnelId(params.userId);
  const [cur, existingUser] = await Promise.all([db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId), db.get<UserDoc>(COLLECTIONS.USERS, asUserId(params.userId))]);
  if (!cur || cur.stage !== "sample_inspect") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在实物小样寄送阶段");
  const reschedCfgId = samplePickupReschedConfigId(fId, cur.cycleNo ?? 1, cur.sampleAttempts);
  const commitShipmentTx = (conflictMsg: string, funnelPatch: (doc: RecruitFunnelDoc) => Partial<Omit<RecruitFunnelDoc, "_id" | "stage" | "version">>, userPatch: Partial<Omit<UserDoc, "_id">>, nextReschedCount = 0) =>
    db.transaction(async (tx) => {
      const next = await mustAdvanceFunnelStageTx(tx, cur, "sample_inspect", now, conflictMsg, funnelPatch, () => userPatch);
      if (nextReschedCount > 0) await tx.put<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: reschedCfgId, count: nextReschedCount, value: { count: nextReschedCount }, updatedAt: now });
      return next;
    });
  if (params.mode === "auto_pickup") {
    if (!params.senderAddress) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件须先填写取件家庭住址");
    if (!params.receiverAddress) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未配置实物样品收件仓地址");
    const pickupWindow = params.pickupWindow?.trim() || "今天 14:00-16:00";
    if (cur.samplePickupTaskId && cur.sampleShippingMode === "auto_pickup" && cur.samplePickupWindow === pickupWindow && existingUser?.defaultSendAddrId === params.senderAddress._id && params.senderAddress.updatedAt <= (cur.sampleShippedAt ?? 0)) {
      return { funnel: cur, trackingNo: cur.sampleTrackingNo, pickupCode: cur.samplePickupCode, taskId: cur.samplePickupTaskId };
    }
    let nextReschedCount = 0;
    const prevTaskId = cur.samplePickupTaskId, prevOrderId = cur.samplePickupOrderId;
    if (prevTaskId) {
      const prevCount = readConfigValue<number>(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, reschedCfgId), "count", 0);
      if (prevCount >= MAX_SAMPLE_PICKUP_RESCHEDULES) throw new AppError(ERROR_CODES.FORBIDDEN, `单次实物寄样改约次数已达上限（最多 ${MAX_SAMPLE_PICKUP_RESCHEDULES} 次），请联系运营协助`);
      nextReschedCount = prevCount + 1;
    }
    const rawCarrier = params.carrierCode?.trim().toLowerCase();
    if (rawCarrier && !SAMPLE_COD_ALLOWED_CARRIERS.has(rawCarrier)) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `考级寄样到付仅支持零手续费快递白名单 (${KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS.join("/")})，不支持：${params.carrierCode}`,
        { carrierCode: params.carrierCode, allowedCarriers: [...KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS] },
      );
    }
    const sampleCarrierCode = rawCarrier || KUAIDI100_SENDER_COD_ZERO_FEE_CARRIERS[0];
    const pickup = await logistics.scheduleDoorstepPickup({
      packageId: nextReschedCount > 0 ? `${fId}_sample_r${nextReschedCount}` : `${fId}_sample`, sender: params.senderAddress, receiver: params.receiverAddress,
      pickupWindow, privacyWaybill: false, billingMode: "sender_cod", carrierCode: sampleCarrierCode, cargoName: "手工钩织考级小样", weightKg: "0.2",
    });
    let next: RecruitFunnelDoc;
    try {
      next = await commitShipmentTx("寄样预约状态并发冲突，请刷新重试", (doc) => ({
        sampleShippingMode: "auto_pickup", sampleTrackingNo: pickup.trackingNo ?? doc.sampleTrackingNo, samplePickupWindow: pickupWindow,
        samplePickupTaskId: pickup.taskId, samplePickupOrderId: pickup.orderId, samplePickupCode: pickup.pickupCode, sampleShippedAt: now,
      }), { shippingMode: "auto_pickup", defaultSendAddrId: params.senderAddress._id }, nextReschedCount);
    } catch (err) {
      await cancelSamplePickupWithAlert(db, logistics, { taskId: pickup.taskId, reason: "duplicate_sample_pickup", orderId: pickup.orderId, funnelId: fId, userId: asUserId(params.userId), nowUtcMs: now });
      throw err;
    }
    if (prevTaskId && prevTaskId !== pickup.taskId) {
      await cancelSamplePickupWithAlert(db, logistics, { taskId: prevTaskId, reason: "reschedule_sample_pickup", orderId: prevOrderId, funnelId: fId, userId: asUserId(params.userId), nowUtcMs: now });
    }
    return { funnel: next, trackingNo: pickup.trackingNo, pickupCode: pickup.pickupCode, taskId: pickup.taskId, carrierCode: pickup.carrierCode };
  }
  const trackingNo = String(params.trackingNo ?? "").trim();
  if (trackingNo.length < 6) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写完整的快递单号（至少 6 位）");
  const next = await commitShipmentTx("寄样单号保存并发冲突，请刷新重试", () => ({
    sampleShippingMode: "self_dropoff", sampleTrackingNo: trackingNo, samplePickupTaskId: undefined, samplePickupOrderId: undefined, samplePickupCode: undefined, samplePickupWindow: undefined, sampleShippedAt: now,
  }), { shippingMode: "self_dropoff" });
  if (cur.samplePickupTaskId) {
    await cancelSamplePickupWithAlert(db, logistics, { taskId: cur.samplePickupTaskId, reason: "switch_to_self_dropoff", orderId: cur.samplePickupOrderId, funnelId: fId, userId: asUserId(params.userId), nowUtcMs: now });
  }
  return { funnel: next, trackingNo };
}
export async function passTrialPhotosToSampleInspect(db: DbAdapter, userId: string, nowUtcMs: number = Date.now()): Promise<RecruitFunnelDoc> {
  const fId = recruitFunnelId(userId);
  return db.transaction(async (tx) => {
    const cur = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
    if (!cur || !canTransition(RECRUIT_FUNNEL_SPEC, cur.stage, "sample_inspect")) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前阶段不可进入实物寄验");
    const next = await mustAdvanceFunnelStageTx(tx, cur, "sample_inspect", nowUtcMs, "试钩审核状态并发冲突", () => ({ trialPassedAt: nowUtcMs }));
    if (cur.trialReviewId) {
      const trialRev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, cur.trialReviewId);
      if (trialRev && (trialRev.status === "pending" || trialRev.status === "needs_admin")) {
        await mustTransitionDoc(tx, COLLECTIONS.PHOTO_REVIEWS, trialRev, "approved", { finalDecisionBy: "admin_override", decidedAt: nowUtcMs }, nowUtcMs, "试钩审照状态并发冲突");
      }
    }
    return next;
  });
}
export async function recordPhysicalSampleInspection(
  db: DbAdapter, params: { userId: string; trackingNo: string; passed: boolean; shippingModeConfirmed?: ShippingMode; nowUtcMs?: number },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  let confirmedMode: ShippingMode | undefined;
  if (params.shippingModeConfirmed !== undefined) {
    const rawMode = String(params.shippingModeConfirmed);
    if (rawMode === "pickup" || rawMode === "auto_pickup") confirmedMode = "auto_pickup";
    else if (rawMode === "self_dropoff") confirmedMode = "self_dropoff";
    else throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法发货模式：${rawMode}`);
  }
  const fId = recruitFunnelId(params.userId);
  const liveGate = params.passed ? await evaluateLiveRecruitGate(db, now) : undefined;
  return db.transaction(async (tx) => {
    const cur = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
    if (!cur || cur.stage !== "sample_inspect") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在实物样品验收阶段");
    const attempts = cur.sampleAttempts + 1;
    let nextStage: RecruitFunnelDoc["stage"] = "sample_inspect", cooldownUntil: number | undefined;
    if (params.passed) {
      const storedGateDoc = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate");
      const storedClosed = storedGateDoc !== null && readConfigValue<boolean>(storedGateDoc, "recommendOpenRecruitment", false) === false;
      const gateClosed = storedClosed || !liveGate!.recommendOpenRecruitment;
      nextStage = cur.silentPool === "reserve" || cur.silentPool === "silent_hold" || gateClosed ? "wait_capacity" : "pending_contract";
    } else if (attempts >= 2) { nextStage = "rejected"; cooldownUntil = now + 30 * DAY_MS; }
    const isRetryableFail = !params.passed && nextStage === "sample_inspect";
    return mustAdvanceFunnelStageTx(tx, cur, nextStage, now, "实物验收状态并发冲突", (doc) => ({
      sampleAttempts: attempts, sampleShippingMode: confirmedMode ?? doc.sampleShippingMode,
      sampleTrackingNo: isRetryableFail ? undefined : params.trackingNo,
      sampleShippedAt: isRetryableFail ? undefined : doc.sampleShippedAt, samplePickupTaskId: isRetryableFail ? undefined : doc.samplePickupTaskId,
      samplePickupOrderId: isRetryableFail ? undefined : doc.samplePickupOrderId, samplePickupCode: isRetryableFail ? undefined : doc.samplePickupCode,
      samplePickupWindow: isRetryableFail ? undefined : doc.samplePickupWindow, sampleReceivedAt: now, sampleInspectResult: params.passed ? "pass" : "fail", cooldownUntil,
    }), (u) => ({ shippingMode: confirmedMode ?? u.shippingMode ?? "auto_pickup" }));
  });
}
export async function releaseWaitCapacityToContract(db: DbAdapter, params: { userId: string; nowUtcMs?: number }): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now(), fId = recruitFunnelId(params.userId);
  return db.transaction(async (tx) => {
    const cur = await tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
    if (!cur || !canTransition(RECRUIT_FUNNEL_SPEC, cur.stage, "pending_contract") || cur.stage !== "wait_capacity") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前织女不在供需等候池 (wait_capacity)");
    return mustAdvanceFunnelStageTx(tx, cur, "pending_contract", now, "放行状态并发冲突");
  });
}
async function probeNextAvailableWeaverNo(db: DbAdapter, userId: string, provCode: ProvinceShortCode, yearTwo: number, seqKey: string, minCandidateSeq: number): Promise<{ weaverNo: string; seq: number }> {
  const storedLastSeq = readConfigValue<number>(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, seqKey), "lastSeq", 100);
  let seq = nextNonFourShortSeq(Math.max(minCandidateSeq, storedLastSeq + 1));
  while (seq <= 999) {
    let formatted: string;
    try { formatted = formatWeaverShortCode(provCode, yearTwo, seq); } catch { throw weaverSeqExhaustedError(provCode); }
    const [resDoc, userHit] = await Promise.all([db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, weaverNoReservationId(formatted)), db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo: formatted }, undefined, { limit: 1 })]);
    const reservedByOther = resDoc !== null && readConfigValue<string | undefined>(resDoc, "ownerUserId", undefined) !== userId;
    if (!reservedByOther && !(userHit[0] && userHit[0]._id !== userId)) return { weaverNo: formatted, seq };
    seq = nextNonFourShortSeq(seq + 1);
  }
  throw weaverSeqExhaustedError(provCode);
}
async function reserveWeaverNoTx(tx: DbReadWrite, p: { userId: string; weaverNo: string; isFixed: boolean; seqKey: string; allocatedSeq?: number; now: number }): Promise<void> {
  const failOccupied = (): never => { if (p.isFixed) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${p.weaverNo} 已被占用`); throw new Error(WEAVER_NO_COLLISION_SENTINEL); };
  const resKey = weaverNoReservationId(p.weaverNo), existingRes = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, resKey);
  if (existingRes) {
    const owner = readConfigValue<string | undefined>(existingRes, "ownerUserId", undefined);
    if (owner && owner !== p.userId) failOccupied();
  } else if (!(await tx.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, { _id: resKey, ownerUserId: p.userId, weaverNo: p.weaverNo, value: { ownerUserId: p.userId, weaverNo: p.weaverNo }, updatedAt: p.now })).inserted) failOccupied();
  if (p.allocatedSeq !== undefined) {
    const txSeqDoc = await tx.get<SystemConfigDoc>(COLLECTIONS.CONFIG, p.seqKey), txLastSeq = readConfigValue<number>(txSeqDoc, "lastSeq", 100);
    if (txLastSeq >= p.allocatedSeq) throw new Error(WEAVER_NO_COLLISION_SENTINEL);
    await upsertCasDocTx(tx, COLLECTIONS.CONFIG, txSeqDoc, (c) => readConfigValue<number>(c, "lastSeq", 100) === txLastSeq, { _id: p.seqKey, lastSeq: p.allocatedSeq, value: { lastSeq: p.allocatedSeq }, updatedAt: p.now }, () => { throw new Error(WEAVER_NO_COLLISION_SENTINEL); });
  }
}
export async function signContractAndApproveWeaver(
  db: DbAdapter, params: { userId: string; weaverNo?: string; contractVersion?: string; dailyCapacityMin?: number; nowUtcMs?: number },
): Promise<UserDoc> {
  const now = params.nowUtcMs ?? Date.now(), dailyCapacityMin = optionalBoundedInt(params.dailyCapacityMin, "dailyCapacityMin", 1, 1440), fId = recruitFunnelId(params.userId);
  const [cur, existingUser] = await Promise.all([db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId), db.get<UserDoc>(COLLECTIONS.USERS, asUserId(params.userId))]);
  if (!cur || cur.stage !== "pending_contract") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "需先通过实物验收进入待签署合作协议阶段");
  if (!existingUser) throw new AppError(ERROR_CODES.NOT_FOUND, "User not found");
  const contractVersion = String(params.contractVersion ?? "v2026.11").trim() || "v2026.11";
  const primaryAddr = await resolveDefaultWeaverSendAddress(db, existingUser);
  const explicitNo = String(params.weaverNo ?? "").trim().toUpperCase();
  const isReapplying = existingUser.exitStatus === "exited" || existingUser.funnelStage === "none" || existingUser.doudianAddrSyncState === "retired";
  const resolvedShippingMode: ShippingMode = isReapplying ? (cur.sampleShippingMode ?? "auto_pickup") : (existingUser.shippingMode ?? cur.sampleShippingMode ?? "auto_pickup");
  let resolvedPool = isReapplying ? undefined : existingUser.pool, resolvedShopId = isReapplying ? undefined : existingUser.doudianShopId, resolvedSyncState = isReapplying ? undefined : existingUser.doudianAddrSyncState;
  if (!resolvedPool) {
    let canJoinD1 = false;
    if (primaryAddr && resolvedShippingMode === "auto_pickup") {
      const occupied = await countOccupiedDoudianShopSlots(db, "D1", params.userId);
      if (occupied < MAX_D1_AUTO_SLOTS) {
        canJoinD1 = true;
      } else {
        const finCfg = await getTypedConfig(db, "finance");
        const isSoleProp = (finCfg.legalEntityId ?? "sole_prop") === "sole_prop";
        const pausedLive = (await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved", acceptingOrders: false }))
          .filter((u) =>
            u._id !== params.userId
            && normalizeDoudianShopId(u.doudianShopId) === "D1"
            && u.doudianAddrSyncState === "synced"
            && (!isSoleProp || now - (u.updatedAt ?? 0) >= SOLE_PROP_EVICT_MIN_REST_MS),
          )
          .sort((a, b) => a.updatedAt - b.updatedAt);
        let evictedId: string | undefined;
        const lock1Set = new Set<string>(LOCK1_IN_FLIGHT_DOUYIN_STATUSES);
        for (const cand of pausedLive.slice(0, 10)) {
          const candDyPkgs = await db.findWhere<OrderPackageDoc>(
            COLLECTIONS.ORDER_PACKAGES,
            { assignedWeaverId: cand._id, channel: "douyin_online" },
            (p) => lock1Set.has(p.status) || p.status === "cancelled_full" || p.status === "cancelled_made",
            { limit: 60 },
          );
          if (candDyPkgs.some((p) => lock1Set.has(p.status))) continue;
          if (candDyPkgs.length > 0) {
            const ships = await Promise.all(candDyPkgs.map((p) => db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(p._id))));
            if (ships.some((s) => s?.status === "pickup_scheduled")) continue;
          }
          const ev = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, cand._id, (u) => u.pool === "live" && !u.acceptingOrders && u.doudianAddrSyncState === "synced", (u) => ({ ...u, pool: "mp", doudianAddrSyncState: "cold_evicted", updatedAt: now }));
          if (ev.updated) { evictedId = cand._id; break; }
        }
        if (evictedId) {
          canJoinD1 = occupied < MAX_D1_PHYSICAL_SLOTS;
          await emitAdminSystemAlert(db, { alertId: `alert_d1_cold_evict_${evictedId}_${now}`, scene: "doudian_slot_cold_evicted", payload: { evictedUserId: evictedId, incomingUserId: params.userId, shopId: "D1" }, nowUtcMs: now });
        } else {
          await ensureIdempotentAlertTicket(db, { _id: `tkt_d1_slots_full_${params.userId}`, userId: "admin", role: "weaver", type: "order_issue", relatedId: params.userId, content: `D1 抖店地址槽位已满 ${MAX_D1_AUTO_SLOTS} 且无满足条件可冷淘汰织女，新签约织女 ${params.userId} 已暂入小程序池`, nowUtcMs: now, alertSeverity: "critical" });
        }
      }
    }
    resolvedPool = canJoinD1 ? "live" : "mp"; resolvedShopId = canJoinD1 ? "D1" : undefined; resolvedSyncState = canJoinD1 ? "pending_sync" : undefined;
  }
  const resolvedRealName = existingUser.realName || primaryAddr?.contactName || existingUser.nickname || "织女";
  const resolvedCapMin = dailyCapacityMin ?? (existingUser.dailyCapacityMin > 0 ? existingUser.dailyCapacityMin : 240);
  const provCode = inferProvinceShortCode(primaryAddr?.province || existingUser.cityQuotaKey?.split("-")[0], existingUser.regionCode ?? "jzh");
  if (explicitNo) {
    if (!isValidWeaverShortCode(explicitNo)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `织女短码格式非法（须为 7 位省码且末尾 3 位序号 101-999 避开数字 4，如 ${provCode}26101）：${explicitNo}`);
    if (!explicitNo.startsWith(provCode)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `织女短码省码前缀 (${explicitNo.slice(0, 2)}) 与该织女所属省份 (${provCode}) 不一致`);
  }
  const fixedWeaverNo = explicitNo || existingUser.weaverNo || "";
  if (explicitNo && explicitNo !== existingUser.weaverNo) {
    const existingOwner = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { weaverNo: explicitNo }, undefined, { limit: 1 });
    if (existingOwner[0] && existingOwner[0]._id !== params.userId) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `织女编号 ${explicitNo} 已被占用`);
  }
  const yearTwo = new Date(now + CST_OFFSET_MS).getUTCFullYear() % 100, seqKey = weaverSeqConfigId(provCode, yearTwo);
  let minCandidateSeq = 101;
  for (let attempt = 0; attempt < MAX_WEAVER_NO_ALLOC_RETRIES; attempt++) {
    const allocated = fixedWeaverNo ? undefined : await probeNextAvailableWeaverNo(db, params.userId, provCode, yearTwo, seqKey, minCandidateSeq);
    const candidateWeaverNo = fixedWeaverNo || allocated!.weaverNo, allocatedSeq = allocated?.seq;
    const resolvedAlias = !isReapplying && existingUser.doudianAddressAlias ? existingUser.doudianAddressAlias
      : resolvedPool === "live" ? formatDoudianAddressAlias({ shopId: resolvedShopId ?? "D1", weaverNo: candidateWeaverNo, realName: resolvedRealName, fallbackCarrierTag: existingUser.fallbackCarrierTag }) : undefined;
    try {
      return await db.transaction(async (tx) => {
        await reserveWeaverNoTx(tx, { userId: params.userId, weaverNo: candidateWeaverNo, isFixed: Boolean(fixedWeaverNo), seqKey, allocatedSeq, now });
        await mustAdvanceFunnelStageTx(tx, cur, "approved", now, "签约状态并发冲突，请刷新重试", () => ({ contractSignedAt: now, contractVersion, starterKitStatus: cur.starterKitStatus ?? "pending_pack", depositStatus: "abolished", exitedAt: undefined }));
        const upd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, existingUser._id, () => true, (u) => ({
          ...u, roles: u.roles.includes("weaver") ? u.roles : [...u.roles, "weaver"], weaverNo: candidateWeaverNo, pool: resolvedPool, shippingMode: resolvedShippingMode,
          doudianShopId: resolvedShopId, doudianAddrSyncState: resolvedSyncState, doudianAddressAlias: resolvedAlias, funnelStage: "approved", exitStatus: "active",
          contractSignedAt: now, contractVersion, acceptingOrders: true, dailyCapacityMin: resolvedCapMin, updatedAt: now,
        }));
        if (!upd.doc) throw new AppError(ERROR_CODES.NOT_FOUND, "User not found");
        const starterBatchId = asBagStickerBatchId(`BAG_START_${crypto.randomBytes(3).toString("hex").toUpperCase()}`);
        const prefix = candidateWeaverNo.toUpperCase().replace(/[^A-Z0-9_-]/g, "") || "WVR";
        for (let seq = 1; seq <= 50; seq++) {
          const code = `${prefix}-${starterBatchId}-${String(seq).padStart(3, "0")}`;
          await tx.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId(code), code, weaverId: existingUser._id, batchId: starterBatchId, status: "unused", version: 1 });
        }
        return upd.doc;
      });
    } catch (err: unknown) {
      if (err instanceof Error && err.message === WEAVER_NO_COLLISION_SENTINEL && allocatedSeq !== undefined) { minCandidateSeq = nextNonFourShortSeq(allocatedSeq + 1); continue; }
      throw err;
    }
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "织女编号并发分配冲突次数过多，请稍后重试");
}
export async function shipStarterKitToWeaver(
  db: DbAdapter, params: { userId: string; trackingNo: string; carrier?: string; costFen?: number; nowUtcMs?: number },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now(), trackingNo = requireString(params.trackingNo, "trackingNo");
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(params.userId));
  if (!cur || cur.stage !== "approved") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅已签约开通的织女可寄发开工套装");
  if (cur.starterKitStatus === "shipped" || cur.starterKitStatus === "received") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该织女开工套装已处于 ${cur.starterKitStatus} 状态`);
  const costFen: Fen | undefined = params.costFen !== undefined ? asNonNegativeFen(params.costFen) : cur.starterKitCostFen;
  return updateFunnelCas(db, cur, (doc) => doc.stage === "approved", { starterKitStatus: "shipped", starterKitTrackingNo: trackingNo, starterKitCarrier: params.carrier?.trim() || "zhongtong", starterKitCostFen: costFen, starterKitShippedAt: now }, "开工套装发货状态冲突", now);
}
export async function confirmStarterKitReceived(db: DbAdapter, params: { userId: string; nowUtcMs?: number }): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(params.userId));
  if (!cur || cur.stage !== "approved" || cur.starterKitStatus !== "shipped") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前没有待签收的开工套装");
  return updateFunnelCas(db, cur, (doc) => doc.starterKitStatus === "shipped", { starterKitStatus: "received", starterKitReceivedAt: now }, "开工套装签收状态冲突", now);
}
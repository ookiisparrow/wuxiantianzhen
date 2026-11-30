import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  AppError,
  ERROR_CODES,
  RECRUIT_FUNNEL_SPEC,
  asNonNegativeFen,
  canTransition,
  inferRegionFromProvince,
  type AddressDoc,
  type Fen,
  type PhotoReviewDoc,
  type RecruitFunnelDoc,
  type RegionCode,
  type ShippingMode,
  type SilentPoolTier,
  type SystemConfigDoc,
  type UserDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "../kit/db.ts";
import { recruitFunnelId } from "../kit/ids.ts";
import type { LogisticsPort } from "../ports/index.ts";

/**
 * Finalized zero-deposit weaver onboarding funnel with national zero-intercept silent pooling (docs/07 §4.2):
 *   Step 1 (`apply_entry`): national signup with silent pool assignment (`priority` vs `reserve`) + 18+ age declaration + quiz + 3 portfolio photos
 *   Step 2 (`trial_make`): non-commercial exam sample photo review (<=2 tries, zero deposit)
 *   Step 3 (`sample_inspect`): self-paid physical sample inspection (<=1 retry) -> reads `config/recruitGate` -> `wait_capacity` or `pending_contract`
 *   Step 4 (`pending_contract` -> `approved`): sign online cooperation contract (`weaver.signContract` / `admin.funnelApproveContract`)
 */
export async function submitFunnelEntryStep1(
  db: DbAdapter,
  params: {
    userId: string;
    province: string;
    city: string;
    activeRecruitRegions: readonly RegionCode[]; // default ['jzh'] priority region
    ageConfirmed?: boolean;
    quizCorrectCount: number; // out of 8, pass >= 7
    portfolioPhotoFileIds: string[];
    nowUtcMs?: number;
  },
): Promise<{
  passedQuizAndRegion: boolean;
  stage: RecruitFunnelDoc["stage"];
  silentPool?: SilentPoolTier;
  reason?: string;
}> {
  const now = params.nowUtcMs ?? Date.now();
  if (params.ageConfirmed === false) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "报名接单须年满 18 周岁");
  }
  const fId = recruitFunnelId(params.userId);
  const existing = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);

  if (existing?.stage === "rejected" && existing.cooldownUntil && now < existing.cooldownUntil) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "当前处于 30 天冷却期内，期满后可重新申请");
  }
  if (params.portfolioPhotoFileIds.length < 3) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请至少上传 3 张历史钩织作品照");
  }

  const region = inferRegionFromProvince(params.province);
  const regionOk = params.activeRecruitRegions.includes(region);
  const silentPool: SilentPoolTier = regionOk ? "priority" : "reserve";

  const isReapplyingAfterExit = Boolean(existing?.exitedAt) || existing?.depositStatus === "refunded";
  const prevAttempts =
    existing && existing.stage !== "rejected" && !isReapplyingAfterExit ? existing.quizAttempts : 0;
  const nextAttempts = prevAttempts + 1;
  const quizOk = params.quizCorrectCount >= 7;

  if (!quizOk) {
    const exceeded = nextAttempts > 2;
    const doc: RecruitFunnelDoc = {
      _id: fId,
      userId: params.userId,
      stage: exceeded ? "rejected" : "apply_entry",
      silentPool,
      regionCheckPassed: regionOk,
      ageConfirmed: true,
      quizAttempts: nextAttempts,
      portfolioAttempts: existing?.portfolioAttempts ?? 0,
      trialAttempts: 0,
      sampleAttempts: 0,
      depositStatus: "abolished",
      cooldownUntil: exceeded ? now + 30 * DAY_MS : undefined,
      version: (existing?.version ?? 0) + 1,
      updatedAt: now,
    };
    await db.put(COLLECTIONS.RECRUIT_FUNNEL, doc);
    return {
      passedQuizAndRegion: false,
      stage: doc.stage,
      silentPool,
      reason: exceeded ? "基础常识测验超过 2 次未通过，进入 30 天冷却期" : "基础常识测验未达标，请重答",
    };
  }

  // Save region, silent pool & city onto user doc, enter apply_entry awaiting portfolio review
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.userId,
    () => true,
    (u) => ({
      ...u,
      regionCode: region,
      poolTier: silentPool,
      cityQuotaKey: `${params.province.trim()}-${params.city.trim()}`,
      ageConfirmedAt: u.ageConfirmedAt ?? now,
      funnelStage: "apply_entry",
      updatedAt: now,
    }),
  );

  const portfolioAttemptNo = (existing?.portfolioAttempts ?? 0) + 1;
  const reviewId = `rev_portfolio_${params.userId}_${portfolioAttemptNo}`;
  const doc: RecruitFunnelDoc = {
    _id: fId,
    userId: params.userId,
    stage: "apply_entry",
    silentPool,
    regionCheckPassed: regionOk,
    ageConfirmed: true,
    quizAttempts: nextAttempts,
    portfolioAttempts: portfolioAttemptNo,
    portfolioReviewId: reviewId,
    trialAttempts: 0,
    sampleAttempts: 0,
    depositStatus: "abolished",
    version: (existing?.version ?? 0) + 1,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, doc);

  const reviewDoc: PhotoReviewDoc = {
    _id: reviewId,
    scene: "funnel_portfolio",
    targetId: fId,
    weaverId: params.userId,
    photoFileIds: [...params.portfolioPhotoFileIds],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 3,
    slaDeadlineAt: now + 2 * HOUR_MS,
    voteCount: 0,
    status: "pending",
    version: 1,
    createdAt: now,
  };
  await db.put(COLLECTIONS.PHOTO_REVIEWS, reviewDoc);

  return { passedQuizAndRegion: true, stage: "apply_entry", silentPool };
}

/**
 * Portfolio review passed -> unlocks Step 2 non-commercial exam sample (zero deposit).
 */
export async function passPortfolioAndUnlockExamSample(
  db: DbAdapter,
  params: {
    userId: string;
    examSampleCode?: string; // e.g. "EXAM-MINI-MUSHROOM-01" (non-commercial!)
    requireApprovedPortfolio?: boolean;
    nowUtcMs?: number;
  },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || !canTransition(RECRUIT_FUNNEL_SPEC, cur.stage, "trial_make")) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前漏斗阶段不可解锁考级小样");
  }

  if (params.requireApprovedPortfolio) {
    const expectedReviewId =
      cur.portfolioAttempts > 0 ? `rev_portfolio_${params.userId}_${cur.portfolioAttempts}` : undefined;
    const approvedPortfolio = await db.findWhere<PhotoReviewDoc>(
      COLLECTIONS.PHOTO_REVIEWS,
      { scene: "funnel_portfolio", targetId: fId, status: "approved" },
      (r) => (expectedReviewId ? r._id === expectedReviewId : true),
    );
    if (approvedPortfolio.length === 0) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "历史作品集盲审通过后方可解锁考级小样");
    }
  }

  const next: RecruitFunnelDoc = {
    ...cur,
    stage: "trial_make",
    examSampleCode: params.examSampleCode ?? "EXAM-SAMPLE-NON-SALE-01",
    version: cur.version + 1,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.userId,
    () => true,
    (u) => ({ ...u, funnelStage: "trial_make", updatedAt: now }),
  );
  return next;
}

export async function submitFunnelTrialPhotos(
  db: DbAdapter,
  params: {
    userId: string;
    frontPhotoFileId: string;
    sidePhotoFileId: string;
    nowUtcMs?: number;
  },
): Promise<{ funnel: RecruitFunnelDoc; reviewId: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const front = params.frontPhotoFileId.trim();
  const side = params.sidePhotoFileId.trim();
  if (!front || !side) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请上传小样正面与侧面共 2 张照片");
  }
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || cur.stage !== "trial_make") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在考级小样试钩阶段");
  }
  if (cur.trialAttempts >= 2) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "试钩照片提交次数已达上限（最多 2 次）");
  }
  const attemptNo = cur.trialAttempts + 1;
  const reviewId = `rev_trial_${params.userId}_${attemptNo}`;

  const reviewDoc: PhotoReviewDoc = {
    _id: reviewId,
    scene: "funnel_trial",
    targetId: fId,
    weaverId: params.userId,
    photoSlots: { frontOnScaleCard: front, sidePlumpness: side },
    photoFileIds: [front, side],
    imageHashes: [],
    duplicateFlag: false,
    isCalibrationSample: false,
    requiredVotes: 3,
    slaDeadlineAt: now + 2 * HOUR_MS,
    voteCount: 0,
    status: "pending",
    version: 1,
    createdAt: now,
  };
  await db.put(COLLECTIONS.PHOTO_REVIEWS, reviewDoc);

  const next: RecruitFunnelDoc = {
    ...cur,
    trialAttempts: attemptNo,
    trialReviewId: reviewId,
    version: cur.version + 1,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);
  return { funnel: next, reviewId };
}

export async function scheduleFunnelSampleShipment(
  db: DbAdapter,
  logistics: LogisticsPort,
  params: {
    userId: string;
    mode: ShippingMode;
    senderAddress?: AddressDoc;
    receiverAddress?: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">;
    pickupWindow?: string;
    trackingNo?: string;
    nowUtcMs?: number;
  },
): Promise<{
  funnel: RecruitFunnelDoc;
  trackingNo?: string;
  pickupCode?: string;
  taskId?: string;
  carrierCode?: string;
}> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || cur.stage !== "sample_inspect") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在实物小样寄送阶段");
  }

  if (params.mode === "auto_pickup") {
    if (!params.senderAddress) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "预约上门取件须先填写取件家庭住址");
    }
    if (!params.receiverAddress) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "未配置实物样品收件仓地址");
    }
    const pickupWindow = params.pickupWindow?.trim() || "今天 14:00-16:00";
    const pickup = await logistics.scheduleDoorstepPickup({
      packageId: `${fId}_sample`,
      sender: params.senderAddress,
      receiver: params.receiverAddress,
      pickupWindow,
      privacyWaybill: false,
      billingMode: "sender_cod",
      cargoName: "手工钩织考级小样",
      weightKg: "0.2",
    });

    const next: RecruitFunnelDoc = {
      ...cur,
      sampleShippingMode: "auto_pickup",
      sampleTrackingNo: pickup.trackingNo ?? cur.sampleTrackingNo,
      samplePickupWindow: pickupWindow,
      samplePickupTaskId: pickup.taskId,
      samplePickupCode: pickup.pickupCode,
      sampleShippedAt: now,
      version: cur.version + 1,
      updatedAt: now,
    };
    await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);
    await db.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      params.userId,
      () => true,
      (u) => ({
        ...u,
        shippingMode: "auto_pickup",
        defaultSendAddrId: params.senderAddress!._id,
        updatedAt: now,
      }),
    );
    return {
      funnel: next,
      trackingNo: pickup.trackingNo,
      pickupCode: pickup.pickupCode,
      taskId: pickup.taskId,
      carrierCode: pickup.carrierCode,
    };
  }

  const trackingNo = String(params.trackingNo ?? "").trim();
  if (trackingNo.length < 6) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请填写完整的快递单号（至少 6 位）");
  }
  const next: RecruitFunnelDoc = {
    ...cur,
    sampleShippingMode: "self_dropoff",
    sampleTrackingNo: trackingNo,
    sampleShippedAt: now,
    version: cur.version + 1,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.userId,
    () => true,
    (u) => ({ ...u, shippingMode: "self_dropoff", updatedAt: now }),
  );
  return { funnel: next, trackingNo };
}

export async function passTrialPhotosToSampleInspect(
  db: DbAdapter,
  userId: string,
  nowUtcMs: number = Date.now(),
): Promise<RecruitFunnelDoc> {
  const fId = recruitFunnelId(userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || !canTransition(RECRUIT_FUNNEL_SPEC, cur.stage, "sample_inspect")) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前阶段不可进入实物寄验");
  }
  const next: RecruitFunnelDoc = {
    ...cur,
    stage: "sample_inspect",
    trialPassedAt: nowUtcMs,
    version: cur.version + 1,
    updatedAt: nowUtcMs,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    userId,
    () => true,
    (u) => ({ ...u, funnelStage: "sample_inspect", updatedAt: nowUtcMs }),
  );
  return next;
}

/**
 * Step 3 physical sample inspection (self-paid shipping, max 1 re-shipment on failure).
 * Passing transitions directly to `pending_contract` (zero deposit).
 */
export async function recordPhysicalSampleInspection(
  db: DbAdapter,
  params: {
    userId: string;
    trackingNo: string;
    passed: boolean;
    shippingModeConfirmed?: ShippingMode;
    nowUtcMs?: number;
  },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || cur.stage !== "sample_inspect") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前不在实物样品验收阶段");
  }

  const attempts = cur.sampleAttempts + 1;
  let nextStage: RecruitFunnelDoc["stage"] = "sample_inspect";
  let cooldownUntil: number | undefined;

  if (params.passed) {
    const gateCfg = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate");
    const gateRecommendRaw =
      gateCfg?.recommendOpenRecruitment ??
      (gateCfg?.value as Record<string, unknown> | undefined)?.recommendOpenRecruitment;
    const gateClosed = gateRecommendRaw === false;
    const isReserveOrHold = cur.silentPool === "reserve" || cur.silentPool === "silent_hold";
    nextStage = isReserveOrHold || gateClosed ? "wait_capacity" : "pending_contract";
  } else if (attempts >= 2) {
    // Initial + 1 retry exhausted -> rejected with 30-day cooldown
    nextStage = "rejected";
    cooldownUntil = now + 30 * DAY_MS;
  }

  const next: RecruitFunnelDoc = {
    ...cur,
    stage: nextStage,
    sampleAttempts: attempts,
    sampleTrackingNo: params.trackingNo,
    sampleReceivedAt: now,
    sampleInspectResult: params.passed ? "pass" : "fail",
    cooldownUntil,
    version: cur.version + 1,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);

  let confirmedMode: ShippingMode | undefined;
  if (params.shippingModeConfirmed !== undefined) {
    const rawMode = String(params.shippingModeConfirmed);
    if (rawMode === "pickup" || rawMode === "auto_pickup") confirmedMode = "auto_pickup";
    else if (rawMode === "self_dropoff") confirmedMode = "self_dropoff";
    else {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法发货模式：${rawMode}`);
    }
  }

  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.userId,
    () => true,
    (u) => ({
      ...u,
      funnelStage: nextStage,
      shippingMode: confirmedMode ?? u.shippingMode ?? "auto_pickup",
      updatedAt: now,
    }),
  );
  return next;
}

/**
 * Admin / capacity-gate release: moves a waiting weaver from `wait_capacity` -> `pending_contract`.
 */
export async function releaseWaitCapacityToContract(
  db: DbAdapter,
  params: {
    userId: string;
    nowUtcMs?: number;
  },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || !canTransition(RECRUIT_FUNNEL_SPEC, cur.stage, "pending_contract") || cur.stage !== "wait_capacity") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前织女不在供需等候池 (wait_capacity)");
  }
  const next: RecruitFunnelDoc = {
    ...cur,
    stage: "pending_contract",
    version: cur.version + 1,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.RECRUIT_FUNNEL, next);
  await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.userId,
    () => true,
    (u) => ({ ...u, funnelStage: "pending_contract", updatedAt: now }),
  );
  return next;
}

/**
 * Step 4: Online cooperation contract signing (`pending_contract -> approved`, zero deposit).
 * Records `contractVersion` and `contractSignedAt`, assigns `pool = 'mp'` and `weaverNo`,
 * and activates order acceptance without posting any deposit liability.
 */
export async function signContractAndApproveWeaver(
  db: DbAdapter,
  params: {
    userId: string;
    weaverNo?: string;
    contractVersion?: string;
    dailyCapacityMin?: number;
    nowUtcMs?: number;
  },
): Promise<UserDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || cur.stage !== "pending_contract") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "需先通过实物验收进入待签署合作协议阶段");
  }

  const existingUser = await db.get<UserDoc>(COLLECTIONS.USERS, params.userId);
  if (!existingUser) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "User not found");
  }

  const contractVersion = String(params.contractVersion ?? "v2026.11").trim() || "v2026.11";
  const fallbackNo = `WV-${(existingUser.regionCode ?? "jzh").toUpperCase()}-${params.userId.slice(-4).toUpperCase()}`;
  const resolvedWeaverNo = String(params.weaverNo ?? "").trim() || existingUser.weaverNo || fallbackNo;
  const resolvedCapMin =
    params.dailyCapacityMin && params.dailyCapacityMin > 0
      ? params.dailyCapacityMin
      : existingUser.dailyCapacityMin > 0
        ? existingUser.dailyCapacityMin
        : 240;

  await db.put<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, {
    ...cur,
    stage: "approved",
    contractSignedAt: now,
    contractVersion,
    starterKitStatus: cur.starterKitStatus ?? "pending_pack",
    depositStatus: "abolished",
    exitedAt: undefined,
    version: cur.version + 1,
    updatedAt: now,
  });

  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.userId,
    () => true,
    (u) => ({
      ...u,
      roles: u.roles.includes("weaver") ? u.roles : [...u.roles, "weaver"],
      weaverNo: resolvedWeaverNo,
      pool: u.pool ?? "mp",
      shippingMode: u.shippingMode ?? "auto_pickup",
      funnelStage: "approved",
      contractSignedAt: now,
      contractVersion,
      acceptingOrders: true,
      dailyCapacityMin: resolvedCapMin,
      updatedAt: now,
    }),
  );

  if (!upd.doc) throw new AppError(ERROR_CODES.NOT_FOUND, "User not found");
  return upd.doc;
}

/**
 * Records outbound shipment of the platform-prepared starter kit (initial yarn + QR bag stickers + tamper seals)
 * for a newly contracted weaver (2026-11-30 Issue 3).
 */
export async function shipStarterKitToWeaver(
  db: DbAdapter,
  params: {
    userId: string;
    trackingNo: string;
    carrier?: string;
    costFen?: number;
    nowUtcMs?: number;
  },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const trackingNo = params.trackingNo.trim();
  if (!trackingNo) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "寄出开工套装须填写快递单号 trackingNo");
  }
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || cur.stage !== "approved") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅已签约开通的织女可寄发开工套装");
  }
  if (cur.starterKitStatus === "shipped" || cur.starterKitStatus === "received") {
    throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该织女开工套装已处于 ${cur.starterKitStatus} 状态`);
  }

  const costFen: Fen | undefined =
    params.costFen !== undefined ? asNonNegativeFen(params.costFen) : cur.starterKitCostFen;
  const upd = await db.atomicUpdate<RecruitFunnelDoc>(
    COLLECTIONS.RECRUIT_FUNNEL,
    fId,
    (doc) => doc.version === cur.version && doc.stage === "approved",
    (doc) => ({
      ...doc,
      starterKitStatus: "shipped",
      starterKitTrackingNo: trackingNo,
      starterKitCarrier: params.carrier?.trim() || "zhongtong",
      starterKitCostFen: costFen,
      starterKitShippedAt: now,
      version: doc.version + 1,
      updatedAt: now,
    }),
  );
  if (!upd.updated || !upd.doc) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "开工套装发货状态冲突");
  }
  return upd.doc;
}

/**
 * Weaver confirms receipt of the platform starter kit (`shipped -> received`).
 */
export async function confirmStarterKitReceived(
  db: DbAdapter,
  params: {
    userId: string;
    nowUtcMs?: number;
  },
): Promise<RecruitFunnelDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.userId);
  const cur = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (!cur || cur.stage !== "approved" || cur.starterKitStatus !== "shipped") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前没有待签收的开工套装");
  }
  const upd = await db.atomicUpdate<RecruitFunnelDoc>(
    COLLECTIONS.RECRUIT_FUNNEL,
    fId,
    (doc) => doc.version === cur.version && doc.starterKitStatus === "shipped",
    (doc) => ({
      ...doc,
      starterKitStatus: "received",
      starterKitReceivedAt: now,
      version: doc.version + 1,
      updatedAt: now,
    }),
  );
  if (!upd.updated || !upd.doc) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "开工套装签收状态冲突");
  }
  return upd.doc;
}

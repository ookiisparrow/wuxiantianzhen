import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, AppError, ERROR_CODES, LEDGER_ACCOUNT_CODES,
  REVIEW_REJECT_PART_TAGS, ZERO_FEN, asNonNegativeFen, asPositiveFen, computeDoudianPickupSchedule, formatCstYmd,
  type AddressDoc, type Fen, type BagStickerDoc, type CollectionName, type LedgerEntryDoc,
  type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc,
  type PhotoReviewDoc, type RecruitFunnelDoc, type RefundDoc, type ReviewDecisionDoc,
  type ReviewerAccountDoc, type ReviewVerdict, type ShipmentDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBounded, runBoundedSettled } from "../kit/concurrency.ts";
import {
  hashReviewerPassword, sanitizeReviewerForClient, verifyReviewerPasswordAsync,
  type ClientSafeReviewerDoc,
} from "../kit/crypto.ts";
import { findWhereChunked, getManyByIds, type BaseDoc, type DbAdapter, type DbFilter } from "../kit/db.ts";
import { applyFunnelReviewOutcomeTx } from "../kit/funnelTransition.ts";
import {
  bagStickerId, ledgerKeyShipFee, newReviewId, paymentId,
  reviewDecisionId, reviewerAccountId, shipmentId,
} from "../kit/ids.ts";
import { accrueSettledPackage, postLedgerPair } from "../kit/ledger.ts";
import { markPackageOrdersFulfilledTx, sumPackageCraftAndYarn } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { recordDeadLetter } from "../kit/resilience.ts";
import { updateWeaverSpeedFactorOnShipped } from "../kit/speed.ts";
import { registerCancelledPackageToWeaverStock } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import type { LogisticsPort, WeChatShippingPort } from "../ports/index.ts";

export const MIN_REVIEWER_DWELL_MS = 2000;

const REVIEWER_USERNAME_RE = /^[a-z0-9_-]{3,32}$/;
const ALLOWED_REVIEW_VERDICTS: ReadonlySet<string> = new Set<ReviewVerdict>(["exquisite", "pass", "reject"]);
const ALLOWED_REJECT_PART_TAGS: ReadonlySet<string> = new Set<string>(REVIEW_REJECT_PART_TAGS);
const BATCH_CONCURRENCY = 16;
const PICKUP_SCHEDULING_LOCK_TTL_MS = 60_000;
const MAX_WX_SHIPPING_RETRIES = 5;
const MAX_WX_SHIPPING_SWEEP_BATCH = 30;
const DEFAULT_SETTLE_SWEEP_LIMIT = 500;
const MAX_WEAVER_CREDIT_SCORE = 130;

const CLEAR_PICKUP_TASK_PATCH = {
  kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined, pickupSchedulingLockAt: undefined,
} as const;

export interface BlindPendingReviewItem {
  _id: string;
  scene: PhotoReviewDoc["scene"];
  skuCode?: string;
  skuName?: string;
  customEmbroideryText?: string;
  photoSlots?: PhotoReviewDoc["photoSlots"];
  photoFileIds: string[];
  createdAt: number;
  slaDeadlineAt: number;
}

const findFirst = async <T extends BaseDoc>(db: DbAdapter, col: CollectionName, filter: DbFilter): Promise<T | null> =>
  (await db.findWhere<T>(col, filter, undefined, { limit: 1 }))[0] ?? null;

const isSelfReview = (reviewer: ReviewerAccountDoc, targetWeaverId: string | undefined, callerWeaverUserId?: string): boolean =>
  Boolean(targetWeaverId && ((callerWeaverUserId && targetWeaverId === callerWeaverUserId) || (reviewer.boundUserId && targetWeaverId === reviewer.boundUserId)));

async function assertReviewerActiveAndNoSelfReview(
  db: DbAdapter,
  reviewerId: string,
  targetWeaverId?: string,
  callerWeaverUserId?: string,
  tokenVersion?: number,
): Promise<ReviewerAccountDoc> {
  const reviewer = await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerId);
  if (!reviewer || reviewer.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号无效或已停用");
  if (tokenVersion !== undefined && reviewer.tokenVersion !== undefined && reviewer.tokenVersion !== tokenVersion) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "登录状态已失效，请重新登录");
  }
  if (isSelfReview(reviewer, targetWeaverId, callerWeaverUserId)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  }
  return reviewer;
}

async function loadPendingReviewForReviewer(
  db: DbAdapter,
  p: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; distinguishNotFound?: boolean },
): Promise<{ reviewer: ReviewerAccountDoc; rev: PhotoReviewDoc }> {
  const [reviewer, rev] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, p.reviewerId, undefined, undefined, p.tokenVersion),
    db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, p.reviewId),
  ]);
  if (p.distinguishNotFound) {
    if (!rev) throw new AppError(ERROR_CODES.NOT_FOUND, "Review not found");
    if (rev.status !== "pending") throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审核单已处理");
  } else if (!rev || rev.status !== "pending") {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "Review is no longer pending");
  }
  if (isSelfReview(reviewer, rev.weaverId, p.callerWeaverUserId)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  }
  return { reviewer, rev };
}

const buildReviewerStats = (reviewer: ReviewerAccountDoc, nowUtcMs: number) => ({
  todayDone: reviewer.todayDate === formatCstYmd(nowUtcMs) ? reviewer.todayCount : 0,
  totalDone: reviewer.totalCount,
  exquisiteCount: reviewer.exquisiteCount,
  passCount: reviewer.passCount,
  rejectCount: reviewer.rejectCount,
});

async function prepareReadyShipmentDoc(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  weaverId: string,
  sealedPhotoFileId: string,
  pickupWindow: string | undefined,
  nowUtcMs: number,
  selfDropoffTrackingNo?: string,
  standardSelfShipReimbFen?: Fen,
): Promise<{ shipDoc: ShipmentDoc; isSelfShipped: boolean }> {
  const [weaver, primaryOrder] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
    pkg.channel === "mp_wechat" && pkg.orderIds[0] ? db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]) : Promise.resolve(null),
  ]);

  let fulfillMode: ShipmentDoc["fulfillMode"] = pkg.channel === "douyin_online" ? "douyin_online" : "kuaidi100_pickup";
  if (pkg.channel === "mp_wechat" && weaver?.shippingMode === "self_dropoff") fulfillMode = "weaver_self_ship";

  const senderAddr = await resolveDefaultWeaverSendAddress(db, { _id: weaverId, defaultSendAddrId: weaver?.defaultSendAddrId });
  const cleanSelfTrack = selfDropoffTrackingNo?.trim() || undefined;
  const isSelfShipped = fulfillMode === "weaver_self_ship" && Boolean(cleanSelfTrack);
  const douyinSched = pkg.channel === "douyin_online"
    ? computeDoudianPickupSchedule({ nowUtcMs, promisedShipDeadlineAt: pkg.promisedShipDeadlineAt })
    : undefined;

  return {
    isSelfShipped,
    shipDoc: {
      _id: shipmentId(pkg._id), packageId: pkg._id, fulfillMode, pickupWindow, sealedPhotoFileId,
      doudianAddressAlias: weaver?.doudianAddressAlias, senderAddrId: senderAddr?._id,
      receiverAddrId: pkg.channel === "mp_wechat" ? primaryOrder?.receiverAddrId : undefined,
      trackingNo: isSelfShipped ? cleanSelfTrack : undefined,
      selfShipReimbFen: fulfillMode === "weaver_self_ship" ? standardSelfShipReimbFen : undefined,
      ...(douyinSched
        ? {
            expectedPickupText: douyinSched.expectedPickupText,
            dispatchEligibleAt: douyinSched.dispatchEligibleAt,
            preferJdUrgentRelay: douyinSched.preferJdUrgentRelay,
          }
        : {}),
      pickupRetryCount: 0,
      ...(pkg.channel === "mp_wechat" && isSelfShipped ? { wxShippingSyncStatus: "pending" as const } : {}),
      status: isSelfShipped ? "in_transit" : "ready_to_ship", version: 1, updatedAt: nowUtcMs,
    },
  };
}

function hasActiveAftersaleFreeze(pkg: Pick<OrderPackageDoc, "aftersaleState" | "earlyRefundPendingAt">): boolean {
  return Boolean((pkg.aftersaleState && pkg.aftersaleState !== "resolved") || pkg.earlyRefundPendingAt);
}

async function bindBagStickerToPackage(db: DbAdapter, weaverId: string, code: string, packageId: string, nowUtcMs: number): Promise<void> {
  const stk = await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(code));
  if (!stk || stk.weaverId !== weaverId || stk.status !== "unused") {
    throw new AppError(ERROR_CODES.FORBIDDEN, `袋码贴纸不可用或不属于当前织女：${code}`);
  }
  await mustTransitionDoc(db, COLLECTIONS.BAG_STICKERS, stk, "bound", { boundPackageId: packageId, boundAt: nowUtcMs }, nowUtcMs, `袋码贴纸已被并发绑定：${code}`);
}

async function finalizeSealAndDispatchShipment(
  db: DbAdapter,
  p: {
    pkg: OrderPackageDoc;
    weaverId: string;
    bagStickerCode: string;
    sealedPhotoFileId: string;
    pickupWindow?: string;
    selfDropoffTrackingNo?: string;
    standardSelfShipReimbFen?: Fen;
    logisticsPort?: LogisticsPort;
    extraPkgPatch?: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>;
    conflictMsg: string;
    archivedReview?: PhotoReviewDoc;
    now: number;
  },
): Promise<{ status: OrderPackageDoc["status"]; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  if (hasActiveAftersaleFreeze(p.pkg)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  }
  const { shipDoc, isSelfShipped } = await prepareReadyShipmentDoc(
    db, p.pkg, p.weaverId, p.sealedPhotoFileId, p.pickupWindow, p.now, p.selfDropoffTrackingNo, p.standardSelfShipReimbFen,
  );

  let finalStatus: OrderPackageDoc["status"] = await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id);
    if (!freshPkg || freshPkg.assignedWeaverId !== p.weaverId || freshPkg.status !== p.pkg.status) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    }
    if (hasActiveAftersaleFreeze(freshPkg)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
    }
    const readyPkg = await mustTransitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "ready_to_ship",
      { bagQrCode: p.bagStickerCode, queueSeq: undefined, ...p.extraPkgPatch }, p.now, p.conflictMsg,
    );
    await bindBagStickerToPackage(tx, p.weaverId, p.bagStickerCode, p.pkg._id, p.now);
    await tx.put(COLLECTIONS.SHIPMENTS, shipDoc);
    if (p.archivedReview) await tx.insert(COLLECTIONS.PHOTO_REVIEWS, p.archivedReview);
    if (isSelfShipped && (await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, readyPkg, "shipped", { shippedAt: p.now }, p.now)).moved) {
      return "shipped";
    }
    return "ready_to_ship";
  });

  if (finalStatus === "shipped") {
    await updateWeaverSpeedFactorOnShipped(db, p.pkg, p.now);
  } else if (p.pkg.channel === "mp_wechat" && shipDoc.fulfillMode === "kuaidi100_pickup" && p.logisticsPort) {
    if ((await scheduleMpPickupForShipment(db, p.pkg._id, p.logisticsPort, p.now)).movedToManualHold) finalStatus = "manual_hold";
  }

  await compactWeaverQueue(db, p.weaverId, p.now);
  return { status: finalStatus, expectedPickupText: shipDoc.expectedPickupText, dispatchEligibleAt: shipDoc.dispatchEligibleAt };
}

/** Weaver submits finished work from `making` (high-credit skip seal OR 2-slot blind QC review with pHash dedup). */
export async function submitFinishedWork(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    photoSlots: { frontOnScaleCard: string; sidePlumpness: string };
    imageHashes: string[];
    bagStickerCode?: string;
    sealedPhotoFileId?: string;
    pickupWindow?: string;
    selfDropoffTrackingNo?: string;
    standardSelfShipReimbFen?: Fen;
    reviewSlaHours?: number;
    logisticsPort?: LogisticsPort;
    nowUtcMs?: number;
  },
): Promise<{ nextStatus: OrderPackageDoc["status"]; reviewId?: string; duplicateFlagged?: boolean; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not in making state for this weaver");
  }
  if (hasActiveAftersaleFreeze(pkg)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      pkg.earlyRefundPendingAt ? "该订单已收到买家退单，请先确认退单去向，暂不可提交成品" : "该订单当前处于买家退款售后审核冻结中，暂不可提交成品",
    );
  }
  if (!params.photoSlots?.frontOnScaleCard || !params.photoSlots?.sidePlumpness) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "必须上传齐 2 张标准机位照（正面压刻度比对卡 / 侧面饱满度）");
  }

  const cleanHashes = (Array.isArray(params.imageHashes) ? params.imageHashes : []).map((h) => String(h ?? "").trim()).filter(Boolean);
  const priorReviews = cleanHashes.length > 0
    ? await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { imageHashes: { $in: cleanHashes } }, (r) => r.targetId !== pkg._id)
    : [];
  const duplicateFlag = priorReviews.length > 0;

  const baseReview = {
    scene: "shipment_qc" as const, targetId: pkg._id, weaverId: params.weaverId, skuCode: pkg.itemsSnapshot[0]?.skuCode,
    photoSlots: { frontOnScaleCard: params.photoSlots.frontOnScaleCard, sidePlumpness: params.photoSlots.sidePlumpness },
    photoFileIds: [params.photoSlots.frontOnScaleCard, params.photoSlots.sidePlumpness],
    imageHashes: cleanHashes, isCalibrationSample: false, voteCount: 0, version: 1, createdAt: now,
  };

  if (pkg.reviewMode === "skip" && !duplicateFlag) {
    const hasSticker = Boolean(params.bagStickerCode);
    const hasSealPhoto = Boolean(params.sealedPhotoFileId);
    if (hasSticker !== hasSealPhoto) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "免审直发需同时扫袋码贴纸并上传封签留底照");
    }
    const archivedReviewId = newReviewId();
    const archivedReview: PhotoReviewDoc = {
      ...baseReview, _id: archivedReviewId, duplicateFlag: false, requiredVotes: 0, slaDeadlineAt: now,
      status: "archived_skip", finalDecisionBy: "system_skip_archive", decidedAt: now,
    };
    if (hasSticker && hasSealPhoto) {
      const res = await finalizeSealAndDispatchShipment(db, {
        pkg, weaverId: params.weaverId, bagStickerCode: params.bagStickerCode!, sealedPhotoFileId: params.sealedPhotoFileId!,
        pickupWindow: params.pickupWindow, selfDropoffTrackingNo: params.selfDropoffTrackingNo,
        standardSelfShipReimbFen: params.standardSelfShipReimbFen, logisticsPort: params.logisticsPort,
        extraPkgPatch: { stallPromptedAt: undefined, lastProgressAt: now }, conflictMsg: "包裹状态已变更，无法重复提交成品",
        archivedReview,
        now,
      });
      return {
        reviewId: archivedReviewId,
        nextStatus: res.status,
        ...(res.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}),
        ...(res.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: res.dispatchEligibleAt } : {}),
      };
    }
    // High-credit exempt weaver submitted 2-angle photos first without bag seal yet -> skip human QC directly to awaiting_seal
    await db.transaction(async (tx) => {
      await mustTransitionDoc(
        tx, COLLECTIONS.ORDER_PACKAGES, pkg, "awaiting_seal",
        { queueSeq: undefined, stallPromptedAt: undefined, lastProgressAt: now }, now, "包裹状态已变更，无法重复提交成品",
      );
      await tx.insert(COLLECTIONS.PHOTO_REVIEWS, archivedReview);
    });
    await compactWeaverQueue(db, params.weaverId, now);
    return { reviewId: archivedReviewId, nextStatus: "awaiting_seal", duplicateFlagged: false };
  }

  const revId = newReviewId();
  const reviewSlaHours =
    typeof params.reviewSlaHours === "number" && Number.isSafeInteger(params.reviewSlaHours) && params.reviewSlaHours >= 1 && params.reviewSlaHours <= 12
      ? params.reviewSlaHours
      : 2;
  const reviewDoc: PhotoReviewDoc = {
    ...baseReview, _id: revId, duplicateFlag, requiredVotes: 1, slaDeadlineAt: now + reviewSlaHours * HOUR_MS,
    status: duplicateFlag ? "needs_admin" : "pending",
  };
  await db.transaction(async (tx) => {
    await mustTransitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, pkg, "photo_review",
      { queueSeq: undefined, stallPromptedAt: undefined, lastProgressAt: now }, now, "包裹状态已变更，请勿重复提交审核",
    );
    await tx.insert(COLLECTIONS.PHOTO_REVIEWS, reviewDoc);
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { nextStatus: "photo_review", reviewId: revId, duplicateFlagged: duplicateFlag };
}

/** Admin creates or updates a platform reviewer account, preserving counters and bumping `tokenVersion` on disable/reset. */
export async function upsertReviewerAccount(
  db: DbAdapter,
  params: { username: string; displayName: string; password?: string; status?: "active" | "disabled"; boundUserId?: string; nowUtcMs?: number },
): Promise<ClientSafeReviewerDoc> {
  const username = String(params.username ?? "").trim().toLowerCase();
  if (!REVIEWER_USERNAME_RE.test(username)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员账号须为 3–32 位小写字母、数字、下划线或短横线");
  const displayName = String(params.displayName ?? "").trim();
  if (!displayName) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员显示名称不能为空");
  if (params.status !== undefined && params.status !== "active" && params.status !== "disabled") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员状态须为 active 或 disabled");
  }

  const now = params.nowUtcMs ?? Date.now();
  const id = reviewerAccountId(username);
  const existing = await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, id);
  if (!existing && !params.password) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "新建审核员账号须设置至少 6 位密码");

  const nextPasswordHash = params.password !== undefined ? hashReviewerPassword(params.password) : undefined;
  const hasBoundOverride = params.boundUserId !== undefined;
  const nextBoundUserId = hasBoundOverride ? params.boundUserId!.trim() || undefined : undefined;

  if (!existing) {
    const freshDoc: ReviewerAccountDoc = {
      _id: id, username, displayName, passwordHash: nextPasswordHash!, status: params.status ?? "active",
      tokenVersion: 1, boundUserId: nextBoundUserId, todayCount: 0, todayDate: "", totalCount: 0,
      exquisiteCount: 0, passCount: 0, rejectCount: 0, createdAt: now, updatedAt: now,
    };
    if ((await db.insert(COLLECTIONS.REVIEWERS, freshDoc)).inserted) return sanitizeReviewerForClient(freshDoc);
  }

  const bumpToken = nextPasswordHash !== undefined || params.status === "disabled";
  const upd = await db.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, id, () => true, (cur) => ({
    ...cur, username, displayName, passwordHash: nextPasswordHash ?? cur.passwordHash,
    status: params.status ?? cur.status, tokenVersion: bumpToken ? (cur.tokenVersion ?? 0) + 1 : (cur.tokenVersion ?? 1),
    boundUserId: hasBoundOverride ? nextBoundUserId : cur.boundUserId, updatedAt: now,
  }));
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "审核员账号并发更新失败");
  return sanitizeReviewerForClient(upd.doc);
}

export async function authenticateReviewerAccount(db: DbAdapter, params: { username: string; password: string }): Promise<ReviewerAccountDoc> {
  const username = String(params.username ?? "").trim().toLowerCase();
  const doc = username ? await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerAccountId(username)) : null;
  if (!doc || !(await verifyReviewerPasswordAsync(params.password, doc.passwordHash))) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号或密码错误");
  }
  if (doc.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "该审核账号已停用");
  return doc;
}

/** Lists pending blind photo reviews eligible for the active reviewer (redacting `weaverId` & excluding self). */
export async function listPendingReviewsForReviewer(
  db: DbAdapter,
  params: { reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; nowUtcMs?: number },
): Promise<{
  reviewer: ClientSafeReviewerDoc;
  stats: { pendingCount: number; todayDone: number; totalDone: number; exquisiteCount: number; passCount: number; rejectCount: number };
  pendingReviews: BlindPendingReviewItem[];
}> {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, allPending] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId, undefined, undefined, params.tokenVersion),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending" }),
  ]);
  const eligible = allPending
    .filter((rev) => !isSelfReview(reviewer, rev.weaverId, params.callerWeaverUserId))
    .sort((a, b) => a.createdAt - b.createdAt);

  const styleMap = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, eligible.map((r) => r.skuCode).filter((c): c is string => Boolean(c)));
  const pendingReviews: BlindPendingReviewItem[] = eligible.map((rev) => ({
    _id: rev._id, scene: rev.scene, skuCode: rev.skuCode, skuName: rev.skuCode ? styleMap.get(rev.skuCode)?.name : undefined,
    customEmbroideryText: rev.customEmbroideryText, photoSlots: rev.photoSlots, photoFileIds: rev.photoFileIds,
    createdAt: rev.createdAt, slaDeadlineAt: rev.slaDeadlineAt,
  }));
  return { reviewer: sanitizeReviewerForClient(reviewer), stats: { pendingCount: pendingReviews.length, ...buildReviewerStats(reviewer, now) }, pendingReviews };
}

/** Fetches a single pending blind review card stripped of `weaverId`, `finalDecisionBy`, `exifMeta`, masking funnel `targetId`. */
export async function getBlindReviewCardForReviewer(
  db: DbAdapter,
  params: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number },
): Promise<Omit<PhotoReviewDoc, "weaverId" | "finalDecisionBy" | "exifMeta"> & { skuName?: string }> {
  const { rev } = await loadPendingReviewForReviewer(db, { ...params, distinguishNotFound: true });
  const style = rev.skuCode ? await db.get<StyleDoc>(COLLECTIONS.STYLES, rev.skuCode) : null;
  const { weaverId: _w, finalDecisionBy: _d, exifMeta: _e, ...safeCard } = rev;
  const maskedTargetId = rev.scene === "funnel_portfolio" || rev.scene === "funnel_trial" ? "funnel_redacted" : rev.targetId;
  return { ...safeCard, targetId: maskedTargetId, skuName: style?.name };
}

async function dispatchReviewOutcomeTx(
  tx: DbAdapter,
  rev: PhotoReviewDoc,
  approved: boolean,
  rejectReason: string | undefined,
  now: number,
): Promise<string | undefined> {
  if (rev.scene === "shipment_qc") {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, rev.targetId);
    if (!pkg || pkg.status !== "photo_review") return undefined;
    const tr = await transitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, pkg, approved ? "awaiting_seal" : "making",
      approved ? { lastProgressAt: now } : { queueSeq: 0, stallPromptedAt: undefined, lastProgressAt: now }, now,
    );
    return tr.moved && !approved && pkg.assignedWeaverId ? pkg.assignedWeaverId : undefined;
  }
  if (rev.scene === "funnel_portfolio" || rev.scene === "funnel_trial") {
    await applyFunnelReviewOutcomeTx(tx, rev, { approved, rejectReason, now });
  }
  return undefined;
}

/** Records a 3-tier blind reviewer decision (`exquisite` | `pass` | `reject`) with >= 2000ms dwell & self-review guards. */
export async function submitReviewerDecision(
  db: DbAdapter,
  params: {
    reviewId: string;
    reviewerId: string;
    callerWeaverUserId?: string;
    tokenVersion?: number;
    verdict: ReviewVerdict;
    partTags?: string[];
    dwellMs: number;
    nowUtcMs?: number;
  },
): Promise<{ reviewStatus: PhotoReviewDoc["status"]; verdict: ReviewVerdict; decisionId: string }> {
  if (!Number.isFinite(params.dwellMs) || params.dwellMs < MIN_REVIEWER_DWELL_MS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请先查看正侧两张成品图（约 2 秒）后再提交");
  }
  if (!ALLOWED_REVIEW_VERDICTS.has(params.verdict)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核结论须为 exquisite、pass 或 reject");

  let validTags: string[] = [];
  if (params.verdict === "reject") {
    if (!Array.isArray(params.partTags) || params.partTags.length === 0 || !params.partTags.every((t) => typeof t === "string" && ALLOWED_REJECT_PART_TAGS.has(t))) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退回返工请至少勾选 1 项问题部位");
    }
    validTags = [...new Set(params.partTags)];
  }

  const now = params.nowUtcMs ?? Date.now();
  const { reviewer, rev } = await loadPendingReviewForReviewer(db, params);
  const decisionId = reviewDecisionId(rev._id, reviewer._id);
  const nextStatus: PhotoReviewDoc["status"] = params.verdict === "reject" ? "rejected" : "approved";
  const rejectReason = params.verdict === "reject" ? validTags.join("、") : undefined;
  const todayYmd = formatCstYmd(now);

  const compactWeaverId = await db.transaction(async (tx) => {
    await mustTransitionDoc(
      tx, COLLECTIONS.PHOTO_REVIEWS, rev, nextStatus,
      { voteCount: 1, verdict: params.verdict, rejectPartTags: params.verdict === "reject" ? validTags : undefined, rejectReason, finalDecisionBy: reviewer._id, decidedAt: now },
      now, "该审照单已被其他审核员处理",
    );
    await tx.insert<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, {
      _id: decisionId, reviewId: rev._id, reviewerId: reviewer._id, reviewerName: reviewer.displayName,
      skuCode: rev.skuCode, verdict: params.verdict, partTags: validTags, dwellMs: params.dwellMs, createdAt: now,
    });
    await tx.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewer._id, () => true, (cur) => ({
      ...cur, todayDate: todayYmd, todayCount: (cur.todayDate === todayYmd ? cur.todayCount : 0) + 1,
      totalCount: cur.totalCount + 1,
      exquisiteCount: cur.exquisiteCount + (params.verdict === "exquisite" ? 1 : 0),
      passCount: cur.passCount + (params.verdict === "pass" ? 1 : 0),
      rejectCount: cur.rejectCount + (params.verdict === "reject" ? 1 : 0),
      updatedAt: now,
    }));
    return dispatchReviewOutcomeTx(tx, rev, nextStatus === "approved", rejectReason, now);
  });

  if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  return { reviewStatus: nextStatus, verdict: params.verdict, decisionId };
}

export async function listReviewerHistory(
  db: DbAdapter,
  params: { reviewerId: string; tokenVersion?: number; limit?: number; nowUtcMs?: number },
): Promise<{
  reviewer: ClientSafeReviewerDoc;
  stats: { todayDone: number; totalDone: number; exquisiteCount: number; passCount: number; rejectCount: number };
  decisions: ReviewDecisionDoc[];
}> {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, decisions] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId, undefined, undefined, params.tokenVersion),
    db.findWhere<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, { reviewerId: params.reviewerId }, undefined, {
      orderBy: { field: "createdAt", direction: "desc" }, limit: Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100),
    }),
  ]);
  return { reviewer: sanitizeReviewerForClient(reviewer), stats: buildReviewerStats(reviewer, now), decisions };
}

/** Review SLA watchdog: closes reviews for cancelled packages or escalates overdue reviews to `needs_admin`. */
export async function sweepPhotoReviewSla(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{ autoApproved: number; escalatedToAdmin: number; autoClosedCancelled?: number }> {
  const overdue = await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending", slaDeadlineAt: { $lte: nowUtcMs } });
  if (overdue.length === 0) return { autoApproved: 0, escalatedToAdmin: 0, autoClosedCancelled: 0 };

  const shipmentPkgIds = overdue.filter((r) => r.scene === "shipment_qc").map((r) => r.targetId);
  const pkgMap = shipmentPkgIds.length > 0
    ? await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, shipmentPkgIds)
    : new Map<string, OrderPackageDoc>();

  let escalatedToAdmin = 0;
  let autoClosedCancelled = 0;
  await runBounded(overdue, BATCH_CONCURRENCY, async (rev) => {
    const targetPkg = rev.scene === "shipment_qc" ? pkgMap.get(rev.targetId) : undefined;
    if (targetPkg && (targetPkg.status === "cancelled_full" || targetPkg.status === "cancelled_made")) {
      if ((await transitionDoc(db, COLLECTIONS.PHOTO_REVIEWS, rev, "rejected", { finalDecisionBy: "system_pkg_cancelled", rejectReason: "关联订单包已取消", decidedAt: nowUtcMs }, nowUtcMs)).moved) {
        autoClosedCancelled++;
      }
      return;
    }
    if ((await transitionDoc(db, COLLECTIONS.PHOTO_REVIEWS, rev, "needs_admin", undefined, nowUtcMs)).moved) escalatedToAdmin++;
  });
  return { autoApproved: 0, escalatedToAdmin, autoClosedCancelled };
}

export async function adminArbitratePhotoReview(
  db: DbAdapter,
  params: { reviewId: string; adminUserId: string; approve: boolean; rejectPartTags?: string[]; rejectReason?: string; nowUtcMs?: number },
): Promise<{ reviewStatus: PhotoReviewDoc["status"] }> {
  const now = params.nowUtcMs ?? Date.now();
  const rev = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, params.reviewId);
  if (!rev || rev.status !== "needs_admin") throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单不在待仲裁状态");

  const nextStatus: PhotoReviewDoc["status"] = params.approve ? "approved" : "rejected";
  const cleanRejectTags = !params.approve && Array.isArray(params.rejectPartTags)
    ? [...new Set(params.rejectPartTags.map((t) => String(t ?? "").trim()).filter(Boolean))]
    : undefined;
  const cleanRejectReason = !params.approve ? params.rejectReason?.trim() || (cleanRejectTags?.length ? cleanRejectTags.join("、") : undefined) : undefined;

  const compactWeaverId = await db.transaction(async (tx) => {
    await mustTransitionDoc(
      tx, COLLECTIONS.PHOTO_REVIEWS, rev, nextStatus,
      {
        finalDecisionBy: params.adminUserId, decidedAt: now,
        ...(cleanRejectTags?.length ? { rejectPartTags: cleanRejectTags } : {}),
        ...(cleanRejectReason ? { rejectReason: cleanRejectReason } : {}),
      },
      now, "该审照单已被其他运营人员仲裁",
    );
    return dispatchReviewOutcomeTx(tx, rev, params.approve, cleanRejectReason, now);
  });

  if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  return { reviewStatus: nextStatus };
}

export async function sealAndSubmitShipment(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    bagStickerCode: string;
    sealedPhotoFileId: string;
    pickupWindow?: string;
    selfDropoffTrackingNo?: string;
    standardSelfShipReimbFen?: Fen;
    logisticsPort?: LogisticsPort;
    nowUtcMs?: number;
  },
): Promise<{ status: OrderPackageDoc["status"]; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "awaiting_seal") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not awaiting seal for this weaver");
  }
  if (hasActiveAftersaleFreeze(pkg)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  }
  const res = await finalizeSealAndDispatchShipment(db, {
    pkg, weaverId: params.weaverId, bagStickerCode: params.bagStickerCode, sealedPhotoFileId: params.sealedPhotoFileId,
    pickupWindow: params.pickupWindow, selfDropoffTrackingNo: params.selfDropoffTrackingNo,
    standardSelfShipReimbFen: params.standardSelfShipReimbFen, logisticsPort: params.logisticsPort,
    conflictMsg: "包裹状态已变更，无法重复封袋提交", now,
  });
  return {
    status: res.status,
    ...(res.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}),
    ...(res.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: res.dispatchEligibleAt } : {}),
  };
}

const postShipFeeTx = (tx: DbAdapter, pkg: OrderPackageDoc, costFen: Fen, memo: string, nowUtcMs: number) =>
  postLedgerPair(tx, {
    _id: ledgerKeyShipFee(pkg._id), eventType: "ship_fee", bizId: pkg._id, legalEntityId: pkg.legalEntityId,
    debitAccount: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID,
    amountFen: costFen, memo, createdAt: nowUtcMs,
  });

function isAmbiguousPickupNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown; details?: Record<string, unknown> };
  if (err instanceof AppError) {
    if (err.code === ERROR_CODES.VALIDATION_ERROR || err.code === ERROR_CODES.FORBIDDEN) return false;
    const details = (err.details && typeof err.details === "object" ? err.details : undefined) as Record<string, unknown> | undefined;
    if (details?.returnCode !== undefined) return false;
    if (details?.state === "open") return false;
    if (typeof details?.httpStatus === "number") return details.httpStatus === 504 || details.httpStatus === 408;
  }
  const name = typeof e.name === "string" ? e.name : "";
  if (name === "AbortError" || name === "TimeoutError") return true;
  const sysCode = typeof e.code === "string" ? e.code.toUpperCase() : "";
  if (
    sysCode === "ETIMEDOUT" ||
    sysCode === "ECONNRESET" ||
    sysCode === "EPIPE" ||
    sysCode === "UND_ERR_HEADERS_TIMEOUT" ||
    sysCode === "UND_ERR_BODY_TIMEOUT" ||
    sysCode === "UND_ERR_SOCKET" ||
    sysCode === "ERR_SOCKET_CLOSED"
  ) {
    return true;
  }
  const msg = typeof e.message === "string" ? e.message : "";
  return /timeout|timed?\s*out|aborted|aborterror|econnreset|epipe|socket hang up|network\s*error|fetch failed|请求失败/i.test(msg);
}

async function syncShipFeeLedgerTx(
  tx: DbAdapter,
  p: { pkg: OrderPackageDoc; targetFen: Fen; existingEntryIds: readonly string[]; baseMemo: string; nowUtcMs: number },
): Promise<void> {
  const baseKey = ledgerKeyShipFee(p.pkg._id);
  const adjKey = `ship_fee_adj:${p.pkg._id}:${p.targetFen}`;
  const idsToRead = [...new Set([baseKey, adjKey, ...p.existingEntryIds])];
  const entries: LedgerEntryDoc[] = [];
  let hasBaseEntry = false;
  for (const id of idsToRead) {
    const entry = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, id);
    if (!entry) continue;
    if (entry._id === baseKey) hasBaseEntry = true;
    entries.push(entry);
  }

  let postedFen = 0;
  for (const entry of entries) {
    for (const l of entry.lines) {
      if (l.accountCode === LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM) {
        postedFen += (l.debitFen as number) - (l.creditFen as number);
      }
    }
  }

  const delta = (p.targetFen as number) - postedFen;
  if (delta === 0) return;

  if (!hasBaseEntry && postedFen === 0) {
    await postShipFeeTx(tx, p.pkg, p.targetFen, p.baseMemo, p.nowUtcMs);
    return;
  }

  await postLedgerPair(tx, {
    _id: adjKey,
    eventType: "ship_fee",
    bizId: p.pkg._id,
    legalEntityId: p.pkg.legalEntityId,
    debitAccount: delta > 0 ? LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM : LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID,
    creditAccount: delta > 0 ? LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID : LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM,
    amountFen: asPositiveFen(Math.abs(delta)),
    memo: `小程序包裹 ${p.pkg._id} 快递100运费差额调整 (${postedFen} -> ${p.targetFen} 分)`,
    createdAt: p.nowUtcMs,
  });
}

async function cancelShipmentAndEscalateManualHold(
  db: DbAdapter,
  p: {
    ship: ShipmentDoc;
    pkg: OrderPackageDoc;
    expectedShipStatus: "ready_to_ship" | "pickup_scheduled";
    nextRetry: number | ((cur: ShipmentDoc) => number);
    requireShipMoved?: boolean;
    useExactShipVersion?: boolean;
    now: number;
  },
): Promise<{ latestShip: ShipmentDoc; latestPkg: OrderPackageDoc; movedHold: boolean }> {
  return db.transaction(async (tx) => {
    let curShip = p.useExactShipVersion ? p.ship : ((await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, p.ship._id)) ?? p.ship);
    let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id)) ?? p.pkg;

    let shipMoved = false;
    if (curShip.status === p.expectedShipStatus) {
      const retryVal = typeof p.nextRetry === "function" ? p.nextRetry(curShip) : p.nextRetry;
      const sTr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "cancelled", { pickupRetryCount: retryVal, ...CLEAR_PICKUP_TASK_PATCH }, p.now);
      shipMoved = sTr.moved;
      if (sTr.doc) curShip = sTr.doc;
    }
    if (p.requireShipMoved && !shipMoved) return { latestShip: curShip, latestPkg: curPkg, movedHold: false };

    let movedHold = false;
    if (curPkg.status === "ready_to_ship") {
      const pTr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "manual_hold", undefined, p.now);
      movedHold = pTr.moved;
      if (pTr.doc) curPkg = pTr.doc;
    }
    return { latestShip: curShip, latestPkg: curPkg, movedHold };
  });
}

/** Schedules doorstep courier pickup via Kuaidi100 (`privacyWaybill: true`); retries <= 2 then escalates to `manual_hold`. */
export async function scheduleMpPickupForShipment(
  db: DbAdapter,
  packageId: string,
  logisticsPort: LogisticsPort,
  nowUtcMs: number = Date.now(),
  hints?: { pkg?: OrderPackageDoc; ship?: ShipmentDoc; skipRetryIncrementOnError?: boolean },
): Promise<{
  scheduled: boolean;
  taskId?: string;
  orderId?: string;
  pickupCode?: string;
  carrierCode?: string;
  trackingNo?: string;
  retries?: number;
  movedToManualHold?: boolean;
}> {
  const [pkg, ship] = await Promise.all([
    hints?.pkg ? Promise.resolve(hints.pkg) : db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId),
    hints?.ship ? Promise.resolve(hints.ship) : db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(packageId)),
  ]);
  if (!pkg || !ship || ship.status !== "ready_to_ship" || hasActiveAftersaleFreeze(pkg)) return { scheduled: false };

  let [senderAddr, receiverAddr] = await Promise.all([
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
  ]);
  if (!senderAddr && pkg.assignedWeaverId) {
    const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId);
    senderAddr = await resolveDefaultWeaverSendAddress(db, { _id: pkg.assignedWeaverId, defaultSendAddrId: weaver?.defaultSendAddrId });
  }
  if (!receiverAddr && pkg.orderIds[0]) {
    const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]);
    if (ord?.receiverAddrId) receiverAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ord.receiverAddrId);
  }

  if (!senderAddr || !receiverAddr) {
    const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
      ship, pkg, expectedShipStatus: "ready_to_ship", nextRetry: (s) => Math.max(3, s.pickupRetryCount), requireShipMoved: true, now: nowUtcMs,
    });
    return { scheduled: false, retries: 3, movedToManualHold: movedHold };
  }

  const lockUpd = await db.atomicUpdate<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS, ship._id,
    (cur) => cur.status === "ready_to_ship" && cur.version === ship.version &&
      (cur.pickupSchedulingLockAt === undefined || nowUtcMs - cur.pickupSchedulingLockAt >= PICKUP_SCHEDULING_LOCK_TTL_MS),
    (cur) => ({ ...cur, pickupSchedulingLockAt: nowUtcMs, version: cur.version + 1, updatedAt: nowUtcMs }),
  );
  if (!lockUpd.updated || !lockUpd.doc) return { scheduled: false, retries: ship.pickupRetryCount, movedToManualHold: false };
  const lockedShip = lockUpd.doc;

  const toPortAddr = ({ contactName, contactPhone, province, city, district, detail }: AddressDoc) =>
    ({ contactName, contactPhone, province, city, district, detail });

  let gw: Awaited<ReturnType<LogisticsPort["scheduleDoorstepPickup"]>>;
  try {
    gw = await logisticsPort.scheduleDoorstepPickup({
      packageId: pkg._id, thirdOrderId: `${pkg._id}_r${lockedShip.pickupRetryCount}`,
      sender: toPortAddr(senderAddr), receiver: toPortAddr(receiverAddr),
      pickupWindow: lockedShip.pickupWindow, privacyWaybill: true, billingMode: "platform_prepaid",
    });
  } catch (err: unknown) {
    const keepSameIdempotencyKey = Boolean(hints?.skipRetryIncrementOnError) || isAmbiguousPickupNetworkError(err);
    const nextRetry = keepSameIdempotencyKey ? lockedShip.pickupRetryCount : lockedShip.pickupRetryCount + 1;
    if (nextRetry > 2) {
      const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
        ship: lockedShip, pkg, expectedShipStatus: "ready_to_ship", nextRetry, requireShipMoved: true, useExactShipVersion: true, now: nowUtcMs,
      });
      return { scheduled: false, retries: nextRetry, movedToManualHold: movedHold };
    }
    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS, lockedShip._id, (cur) => cur.version === lockedShip.version,
      (cur) => ({ ...cur, pickupRetryCount: nextRetry, pickupSchedulingLockAt: undefined, version: cur.version + 1, updatedAt: nowUtcMs }),
    );
    return { scheduled: false, retries: nextRetry, movedToManualHold: false };
  }

  let tr: { moved: boolean; doc: ShipmentDoc | null };
  try {
    tr = await transitionDoc(
      db, COLLECTIONS.SHIPMENTS, lockedShip, "pickup_scheduled",
      {
        senderAddrId: senderAddr._id, receiverAddrId: receiverAddr._id, kuaidi100TaskId: gw.taskId,
        kuaidi100OrderId: gw.orderId, pickupCode: gw.pickupCode, carrierCode: gw.carrierCode,
        trackingNo: gw.trackingNo ?? lockedShip.trackingNo, pickupSchedulingLockAt: undefined,
      },
      nowUtcMs,
    );
  } catch (dbErr) {
    await logisticsPort.cancelPickup(gw.taskId, "db_commit_failed_orphan_cleanup", gw.orderId, "platform_prepaid").catch(async (cancelErr: unknown) => {
      await recordDeadLetter(db, {
        service: "kuaidi100",
        operation: "cancel_orphan_pickup",
        targetId: gw.taskId,
        errorMessage: cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
        payload: { packageId: pkg._id, orderId: gw.orderId },
        nowUtcMs,
      }).catch(() => {});
    });
    throw dbErr;
  }

  if (!tr.moved) await logisticsPort.cancelPickup(gw.taskId, "duplicate_concurrent_pickup", gw.orderId, "platform_prepaid").catch(() => {});
  return {
    scheduled: tr.moved, taskId: gw.taskId, orderId: gw.orderId, pickupCode: gw.pickupCode,
    carrierCode: gw.carrierCode, trackingNo: gw.trackingNo, retries: lockedShip.pickupRetryCount, movedToManualHold: false,
  };
}

async function syncWeChatShippingInfoBestEffort(
  db: DbAdapter,
  params: { pkg: OrderPackageDoc; ship: ShipmentDoc; shippingPort?: WeChatShippingPort; nowUtcMs: number },
): Promise<"uploaded" | "skipped" | "failed"> {
  const { pkg, ship, shippingPort, nowUtcMs } = params;
  if (!shippingPort || pkg.channel !== "mp_wechat" || ship.wxShippingSyncStatus === "uploaded") return "skipped";
  if ((ship.wxShippingRetryCount ?? 0) >= MAX_WX_SHIPPING_RETRIES) return "skipped";

  const patchSync = (patch: Partial<ShipmentDoc>, allowOverwriteUploaded = false) =>
    db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS, ship._id, (cur) => allowOverwriteUploaded || cur.wxShippingSyncStatus !== "uploaded",
      (cur) => ({ ...cur, ...patch, updatedAt: nowUtcMs }),
    );

  const trackingNo = ship.trackingNo?.trim() ?? "";
  if (!trackingNo) { await patchSync({ wxShippingSyncStatus: "pending" }); return "skipped"; }

  const distinctOrderIds = [...new Set(pkg.orderIds.filter(Boolean))];
  const [payDocsMap, buyerDoc, recvAddr, sendAddr] = await Promise.all([
    distinctOrderIds.length > 0
      ? getManyByIds<PaymentDoc>(db, COLLECTIONS.PAYMENTS, distinctOrderIds.map((id) => paymentId(id)))
      : Promise.resolve(new Map<string, PaymentDoc>()),
    pkg.buyerUserId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.buyerUserId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
  ]);

  const buyerOpenid = buyerDoc?.buyerOpenid?.trim() ?? "";
  const validPayDocs = distinctOrderIds
    .map((oid) => payDocsMap.get(paymentId(oid)))
    .filter((p): p is PaymentDoc => Boolean(p && (p.wxTransactionId?.trim() || (p.mchId?.trim() && p.outTradeNo?.trim()))));

  if (!buyerOpenid || validPayDocs.length === 0) {
    await patchSync({ wxShippingSyncStatus: "skipped", wxShippingLastError: !buyerOpenid ? "缺少买家 buyerOpenid" : "缺少微信支付单号或商户订单号" });
    return "skipped";
  }

  const itemDesc = pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode}×${i.qty}`).join("、").slice(0, 120) || "手工钩织作品";

  try {
    let deferredReason: string | undefined;
    for (const payDoc of validPayDocs) {
      const uploadRes = await shippingPort.uploadMiniProgramShippingInfo({
        app: "mp-buyer", wxTransactionId: payDoc.wxTransactionId, mchId: payDoc.mchId, outTradeNo: payDoc.outTradeNo,
        trackingNo, carrierCode: ship.carrierCode, itemDesc, buyerOpenid,
        receiverContactPhone: recvAddr?.contactPhone, consignorContactPhone: sendAddr?.contactPhone, uploadTimeMs: nowUtcMs,
      });
      if (!uploadRes.uploaded && !uploadRes.alreadyUploaded) { deferredReason = uploadRes.deferredReason ?? "deferred"; break; }
    }

    if (deferredReason === "unresolved_carrier_auto") {
      await patchSync({ wxShippingSyncStatus: "pending", wxShippingLastError: deferredReason });
      return "skipped";
    }
    if (deferredReason) throw new Error(`微信发货信息录入未完成：${deferredReason}`);

    await patchSync({ wxShippingSyncStatus: "uploaded", wxShippingUploadedAt: nowUtcMs, wxShippingLastError: undefined }, true);
    return "uploaded";
  } catch (err: unknown) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 240);
    let capped = false;
    await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.wxShippingSyncStatus !== "uploaded", (cur) => {
      const nextRetries = (cur.wxShippingRetryCount ?? 0) + 1;
      capped = nextRetries >= MAX_WX_SHIPPING_RETRIES;
      return { ...cur, wxShippingSyncStatus: capped ? "skipped" : "failed", wxShippingRetryCount: nextRetries, wxShippingLastError: msg, updatedAt: nowUtcMs };
    });
    if (capped) {
      const alertId = `ntf_wx_ship_fail_${pkg._id}`;
      if (!(await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, alertId))) {
        await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
          _id: alertId, userId: "admin", channel: "system_alert", scene: "wx_shipping_upload_exhausted", status: "queued",
          payload: { packageId: pkg._id, shipmentId: ship._id, trackingNo, error: msg }, createdAt: nowUtcMs, updatedAt: nowUtcMs,
        });
      }
      await recordDeadLetter(db, {
        service: "wechat_shipping",
        operation: "upload_shipping_info",
        targetId: pkg._id,
        errorMessage: msg,
        payload: { shipmentId: ship._id, trackingNo },
        nowUtcMs,
      }).catch(() => {});
    }
    return "failed";
  }
}

async function handleFunnelSampleWebhookFallback(
  db: DbAdapter,
  params: { taskId?: string; orderId?: string; state: string; trackingNo?: string },
  now: number,
) {
  const funnel =
    (params.taskId ? await findFirst<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, { samplePickupTaskId: params.taskId }) : null) ??
    (params.orderId ? await findFirst<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, { samplePickupOrderId: params.orderId }) : null);
  if (!funnel) return null;

  const clearTask = params.state === "cancelled" || params.state === "pickup_failed";
  await db.atomicUpdate<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, funnel._id, (cur) => cur.version === funnel.version, (cur) => ({
    ...cur,
    sampleTrackingNo: params.trackingNo?.trim() || cur.sampleTrackingNo,
    samplePickupOrderId: params.orderId?.trim() || cur.samplePickupOrderId,
    ...(params.state === "picked_up" && !cur.sampleShippedAt ? { sampleShippedAt: now } : {}),
    ...(params.state === "signed" && !cur.sampleReceivedAt ? { sampleReceivedAt: now } : {}),
    ...(clearTask ? { samplePickupTaskId: undefined } : {}),
    version: cur.version + 1, updatedAt: now,
  }));
  const shipmentStatus: ShipmentDoc["status"] =
    params.state === "signed" ? "signed" : params.state === "picked_up" ? "in_transit" : params.state === "cancelled" ? "cancelled" : "pickup_scheduled";
  return { handled: true as const, scene: "funnel_sample" as const, funnelId: funnel._id, packageId: funnel._id, shipmentStatus, packageStatus: "ready_to_ship" as const };
}

export async function handleKuaidi100Webhook(
  db: DbAdapter,
  params: {
    packageId?: string;
    taskId?: string;
    orderId?: string;
    state: "picked_up" | "signed" | "pickup_failed" | "cancelled" | "transit_alert" | "lost" | "settled_fee" | (string & {});
    trackingNo?: string;
    carrierCode?: string;
    shippingCostFen?: number;
    logisticsPort?: LogisticsPort;
    shippingPort?: WeChatShippingPort;
    nowUtcMs?: number;
  },
): Promise<{
  packageId: string;
  shipmentStatus: ShipmentDoc["status"];
  packageStatus: OrderPackageDoc["status"];
  handled?: boolean;
  scene?: "shipment" | "funnel_sample";
  funnelId?: string;
  retries?: number;
  movedToManualHold?: boolean;
  wxShippingSyncStatus?: ShipmentDoc["wxShippingSyncStatus"];
}> {
  const now = params.nowUtcMs ?? Date.now();
  const ship =
    (params.packageId ? await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId)) : null) ??
    (params.taskId ? await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { kuaidi100TaskId: params.taskId }) : null) ??
    (params.orderId ? await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { kuaidi100OrderId: params.orderId }) : null);

  if (!ship && (params.taskId || params.orderId)) {
    const sampleRes = await handleFunnelSampleWebhookFallback(db, params, now);
    if (sampleRes) return sampleRes;
  }
  if (!ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应的快递100发货单");

  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ship.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到关联履约订单包");

  const taskMatchesCurrent = !params.taskId || !ship.kuaidi100TaskId || params.taskId === ship.kuaidi100TaskId;
  if (!taskMatchesCurrent) {
    return {
      packageId: pkg._id,
      shipmentStatus: ship.status,
      packageStatus: pkg.status,
      handled: false,
      retries: ship.pickupRetryCount,
      movedToManualHold: pkg.status === "manual_hold",
    };
  }

  if (params.state === "pickup_failed" || params.state === "cancelled") {
    if (ship.status !== "pickup_scheduled") {
      return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status, retries: ship.pickupRetryCount, movedToManualHold: pkg.status === "manual_hold" };
    }
    const nextRetry = ship.pickupRetryCount + 1;
    if (nextRetry <= 2) {
      const sTr = await transitionDoc(db, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", { pickupRetryCount: nextRetry, ...CLEAR_PICKUP_TASK_PATCH }, now);
      if (params.state === "pickup_failed" && sTr.moved && params.logisticsPort) {
        const reSched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now, { pkg, ship: sTr.doc ?? undefined, skipRetryIncrementOnError: true });
        const [latestShip, latestPkg] = await Promise.all([db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)]);
        return {
          packageId: pkg._id, shipmentStatus: latestShip?.status ?? ship.status, packageStatus: latestPkg?.status ?? pkg.status,
          retries: latestShip?.pickupRetryCount ?? nextRetry, movedToManualHold: Boolean(reSched.movedToManualHold),
        };
      }
      const latestShip = sTr.doc ?? (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship;
      return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status, retries: latestShip.pickupRetryCount, movedToManualHold: false };
    }
    const holdRes = await cancelShipmentAndEscalateManualHold(db, { ship, pkg, expectedShipStatus: "pickup_scheduled", nextRetry, now });
    return { packageId: pkg._id, shipmentStatus: holdRes.latestShip.status, packageStatus: holdRes.latestPkg.status, retries: nextRetry, movedToManualHold: holdRes.movedHold };
  }

  if (params.state === "transit_alert") {
    let latestShip = ship;
    if (ship.status !== "cancelled") {
      const upd = await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.version === ship.version, (cur) => ({
        ...cur, trackingNo: params.trackingNo ?? cur.trackingNo, carrierCode: params.carrierCode ?? cur.carrierCode,
        anomalyTypes: [...new Set([...(cur.anomalyTypes ?? []), "transit_alert"])], version: cur.version + 1, updatedAt: now,
      }));
      if (upd.doc) latestShip = upd.doc;
    }
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_transit_alert_${pkg._id}`, userId: pkg.assignedWeaverId ?? pkg.buyerUserId ?? "system",
      role: pkg.assignedWeaverId ? "weaver" : "buyer", type: "order_issue", relatedId: pkg._id,
      content: `快递100物流异常告警（包裹 ${pkg._id}，运单号 ${params.trackingNo ?? latestShip.trackingNo ?? "未知"}，请及时核实退回或异常签收）`,
      nowUtcMs: now,
    });
    return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status };
  }

  if (params.state === "picked_up" || params.state === "signed") {
    const isSigned = params.state === "signed";
    if (ship.status === "cancelled" || ship.status === "lost_or_damaged" || (!isSigned && ship.status === "signed")) {
      return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status };
    }
    const costFen = params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;
    const existingShipFeeIds = costFen && costFen > 0
      ? (await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkg._id })).map((e) => e._id)
      : [];

    const txRes = await db.transaction(async (tx) => {
      let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship;
      let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)) ?? pkg;
      const wxPatch = (s: ShipmentDoc) =>
        curPkg.channel === "mp_wechat" && s.wxShippingSyncStatus !== "uploaded" ? { wxShippingSyncStatus: "pending" as const } : {};

      let shipUpdatedByTransition = false;
      if (curShip.status === "ready_to_ship" || curShip.status === "pickup_scheduled") {
        const sTr1 = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "in_transit", {
          trackingNo: params.trackingNo ?? curShip.trackingNo, carrierCode: params.carrierCode ?? curShip.carrierCode,
          shippingCostFen: costFen, pickedUpAt: curShip.pickedUpAt ?? now, pickupSchedulingLockAt: undefined, ...wxPatch(curShip),
        }, now);
        if (sTr1.doc) curShip = sTr1.doc;
        if (sTr1.moved) shipUpdatedByTransition = true;
      }
      if (isSigned && curShip.status === "in_transit") {
        const sTr2 = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "signed", {
          trackingNo: params.trackingNo ?? curShip.trackingNo, carrierCode: params.carrierCode ?? curShip.carrierCode,
          shippingCostFen: costFen, ...wxPatch(curShip),
        }, now);
        if (sTr2.doc) curShip = sTr2.doc;
        if (sTr2.moved) shipUpdatedByTransition = true;
      }
      if (!shipUpdatedByTransition && (curShip.status === "in_transit" || curShip.status === "signed")) {
        const nextTrack = params.trackingNo ?? curShip.trackingNo;
        const nextCarrier = params.carrierCode ?? curShip.carrierCode;
        const nextCost = costFen ?? curShip.shippingCostFen;
        if (nextTrack !== curShip.trackingNo || nextCarrier !== curShip.carrierCode || nextCost !== curShip.shippingCostFen) {
          const upd = await tx.atomicUpdate<ShipmentDoc>(
            COLLECTIONS.SHIPMENTS,
            curShip._id,
            (cur) => cur.version === curShip.version,
            (cur) => ({
              ...cur,
              trackingNo: nextTrack,
              carrierCode: nextCarrier,
              shippingCostFen: nextCost,
              version: cur.version + 1,
              updatedAt: now,
            }),
          );
          if (upd.doc) curShip = upd.doc;
        }
      }

      let pkgShippedMoved = false;
      if ((isSigned ? curShip.status === "signed" : curShip.status === "in_transit") && curPkg.status === "ready_to_ship") {
        const pTr1 = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "shipped", { shippedAt: now }, now);
        pkgShippedMoved = pTr1.moved;
        if (pTr1.doc) curPkg = pTr1.doc;
      }

      let pkgSignedMoved = false;
      if (isSigned && curPkg.status === "shipped") {
        const pTr2 = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "signed", { signedAt: now, settleEligibleAt: now + 7 * DAY_MS }, now);
        pkgSignedMoved = pTr2.moved;
        if (pTr2.doc) curPkg = pTr2.doc;
      }

      const pkgEligibleForShipFee =
        curPkg.status === "shipped" || curPkg.status === "signed" || curPkg.status === "settled_ready" || curPkg.status === "settled";
      if ((curShip.status === "in_transit" || curShip.status === "signed") && pkgEligibleForShipFee && costFen && costFen > 0) {
        const memo = isSigned ? `小程序包裹 ${curPkg._id} 快递100签收补记运费扣减预充` : `小程序包裹 ${curPkg._id} 快递100取件运费扣减预充`;
        await syncShipFeeLedgerTx(tx, { pkg: curPkg, targetFen: costFen, existingEntryIds: existingShipFeeIds, baseMemo: memo, nowUtcMs: now });
      }
      if (pkgSignedMoved) await markPackageOrdersFulfilledTx(tx, curPkg, now);

      return { latestShip: curShip, latestPkg: curPkg, pkgShippedMoved };
    });

    let wxStatus = txRes.latestShip.wxShippingSyncStatus;
    if (txRes.pkgShippedMoved) await updateWeaverSpeedFactorOnShipped(db, txRes.latestPkg, now);
    if (params.shippingPort && txRes.latestPkg.channel === "mp_wechat" && (txRes.pkgShippedMoved || txRes.latestShip.wxShippingSyncStatus === "pending")) {
      const syncOutcome = await syncWeChatShippingInfoBestEffort(db, {
        pkg: txRes.latestPkg, ship: txRes.latestShip, shippingPort: params.shippingPort, nowUtcMs: now,
      });
      wxStatus = syncOutcome === "uploaded" || syncOutcome === "failed"
        ? syncOutcome
        : (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))?.wxShippingSyncStatus;
    }

    return {
      packageId: pkg._id, shipmentStatus: txRes.latestShip.status, packageStatus: txRes.latestPkg.status,
      ...(wxStatus ? { wxShippingSyncStatus: wxStatus } : {}),
    };
  }

  if (params.state === "settled_fee") {
    const costFen = params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;
    let latestShip = ship;
    if ((ship.status === "in_transit" || ship.status === "signed") && costFen && costFen > 0) {
      const existingShipFeeIds = (
        await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkg._id })
      ).map((e) => e._id);
      latestShip = await db.transaction(async (tx) => {
        const freshShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship;
        const upd = await tx.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, freshShip._id, (cur) => cur.version === freshShip.version, (cur) => ({
          ...cur, shippingCostFen: costFen, trackingNo: params.trackingNo ?? cur.trackingNo,
          carrierCode: params.carrierCode ?? cur.carrierCode, version: cur.version + 1, updatedAt: now,
        }));
        if (!upd.updated) return freshShip;

        await syncShipFeeLedgerTx(tx, {
          pkg,
          targetFen: costFen,
          existingEntryIds: existingShipFeeIds,
          baseMemo: `小程序包裹 ${pkg._id} 快递100结算回调(status=15)运费扣减预充`,
          nowUtcMs: now,
        });
        return upd.doc ?? freshShip;
      });
    }
    return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status };
  }

  if (params.state === "lost") {
    const latestShip = ship.status === "in_transit"
      ? (await transitionDoc(db, COLLECTIONS.SHIPMENTS, ship, "lost_or_damaged", undefined, now)).doc ?? ship
      : ship;
    return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status };
  }

  if (ship.status !== "cancelled" && ((params.trackingNo && !ship.trackingNo) || (params.carrierCode && !ship.carrierCode))) {
    await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.version === ship.version, (cur) => ({
      ...cur, trackingNo: params.trackingNo ?? cur.trackingNo, carrierCode: params.carrierCode ?? cur.carrierCode, version: cur.version + 1, updatedAt: now,
    }));
  }
  return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status };
}

export async function sweepUnscheduledMpPickups(
  db: DbAdapter,
  logisticsPort: LogisticsPort,
  nowUtcMs: number = Date.now(),
): Promise<{ retriedCount: number; scheduledCount: number; escalatedToManualHold: number }> {
  const pendingShips = await db.findWhere<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" }, (s) => !s.kuaidi100TaskId,
  );
  if (pendingShips.length === 0) return { retriedCount: 0, scheduledCount: 0, escalatedToManualHold: 0 };

  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pendingShips.map((s) => s.packageId));
  let retriedCount = 0;
  let scheduledCount = 0;
  let escalatedToManualHold = 0;
  for (const s of pendingShips) {
    const pkg = pkgMap.get(s.packageId);
    if (!pkg || pkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(pkg)) continue;
    retriedCount++;
    const res = await scheduleMpPickupForShipment(db, s.packageId, logisticsPort, nowUtcMs, { pkg, ship: s });
    if (res.scheduled) scheduledCount++;
    if (res.movedToManualHold) escalatedToManualHold++;
  }
  return { retriedCount, scheduledCount, escalatedToManualHold };
}

export async function sweepPendingWeChatShippingUploads(
  db: DbAdapter,
  shippingPort?: WeChatShippingPort,
  nowUtcMs: number = Date.now(),
): Promise<{ checkedCount: number; uploadedCount: number; failedCount: number }> {
  if (!shippingPort) return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };

  const candidates = await db.findWhere<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS,
    { wxShippingSyncStatus: { $in: ["pending", "failed"] }, status: { $in: ["in_transit", "signed"] } },
    (s) =>
      Boolean(s.trackingNo) &&
      s.carrierCode?.trim().toLowerCase() !== "auto" &&
      s.fulfillMode !== "douyin_online" &&
      s.fulfillMode !== "douyin_erp" &&
      (s.wxShippingRetryCount ?? 0) < MAX_WX_SHIPPING_RETRIES,
    { orderBy: { field: "updatedAt", direction: "asc" }, limit: MAX_WX_SHIPPING_SWEEP_BATCH },
  );
  if (candidates.length === 0) return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };

  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, candidates.map((s) => s.packageId));
  const mpItems = candidates
    .map((ship) => ({ pkg: pkgMap.get(ship.packageId), ship }))
    .filter((item): item is { pkg: OrderPackageDoc; ship: ShipmentDoc } => item.pkg?.channel === "mp_wechat");

  const settled = await runBoundedSettled(mpItems, 6, ({ pkg, ship }) =>
    syncWeChatShippingInfoBestEffort(db, { pkg, ship, shippingPort, nowUtcMs }),
  );
  let uploadedCount = 0;
  let failedCount = settled.rejected.length;
  for (const ok of settled.fulfilled) {
    if (ok.value === "uploaded") uploadedCount++;
    else if (ok.value === "failed") failedCount++;
  }
  return { checkedCount: mpItems.length, uploadedCount, failedCount };
}

/** Admin/buyer receipt confirmation path: `shipped -> signed` (`+7d` settlement), `shipments -> signed`, `orders -> fulfilled`. */
export async function confirmPackageSigned(
  db: DbAdapter,
  params: { packageId: string; signedAtMs?: number; operatorId?: string; now?: number },
): Promise<{
  packageId: string;
  packageStatus: OrderPackageDoc["status"];
  shipmentStatus?: ShipmentDoc["status"];
  signedAt: number;
  settleEligibleAt: number;
  fulfilledOrders: number;
}> {
  const now = params.now ?? Date.now();
  const signedAt = params.signedAtMs ?? now;
  if (!Number.isSafeInteger(signedAt) || signedAt <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "签收时间戳 signedAtMs 非法");
  const settleEligibleAt = signedAt + 7 * DAY_MS;

  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
    if (pkg.status !== "shipped") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅在途包裹 (shipped) 可确认签收，当前状态为 ${pkg.status}`);

    const signedPkg = await mustTransitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, pkg, "signed", { signedAt, settleEligibleAt }, now, "包裹签收状态竞争冲突，请重试",
    );
    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    let shipStatus = ship?.status;
    if (ship?.status === "in_transit") {
      const sTr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "signed", undefined, now);
      if (sTr.doc) shipStatus = sTr.doc.status;
    }
    const fulfilledOrders = await markPackageOrdersFulfilledTx(tx, pkg, now);
    return { packageId: pkg._id, packageStatus: signedPkg.status, ...(shipStatus ? { shipmentStatus: shipStatus } : {}), signedAt, settleEligibleAt, fulfilledOrders };
  });
}

/** Daily 02:00 sweep: transitions packages signed >= 7d ago to `settled_ready`, accrues wages + yarn pool, skips open refunds. */
export async function sweepSettleEligiblePackages(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  params: { limit?: number } = {},
): Promise<{
  settledReadyCount: number;
  failedCount: number;
  failedPackages: Array<{ packageId: string; error: string }>;
  skippedOpenRefundCount?: number;
}> {
  const openRefunds = await db.findWhere<RefundDoc>(
    COLLECTIONS.REFUNDS,
    { status: { $in: ["pending_review", "refunding"] } },
  );
  const openRefundPkgIds = new Set(openRefunds.map((r) => r.packageId));
  const seenSkippedIds = new Set<string>();
  const targetLimit = Math.max(1, Math.trunc(params.limit ?? DEFAULT_SETTLE_SWEEP_LIMIT));

  const eligible = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { status: "signed", settleEligibleAt: { $lte: nowUtcMs } },
    (p) => {
      if (!p.assignedWeaverId) return false;
      if (openRefundPkgIds.has(p._id) || hasActiveAftersaleFreeze(p)) {
        seenSkippedIds.add(p._id);
        return false;
      }
      return true;
    },
    { orderBy: { field: "settleEligibleAt", direction: "asc" }, limit: targetLimit },
  );
  const skippedOpenRefundCount = seenSkippedIds.size;
  if (eligible.length === 0) return { settledReadyCount: 0, failedCount: 0, failedPackages: [], skippedOpenRefundCount };

  const eligiblePkgIds = eligible.map((p) => p._id);
  const [shipMap, rejectedReviews] = await Promise.all([
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, eligiblePkgIds.map((id) => shipmentId(id))),
    findWhereChunked<PhotoReviewDoc>(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", eligiblePkgIds, { scene: "shipment_qc", status: "rejected" }),
  ]);
  const reworkedPkgIds = new Set(rejectedReviews.map((r) => r.targetId));

  let settledReadyCount = 0;
  const failedPackages: Array<{ packageId: string; error: string }> = [];

  for (const pkg of eligible) {
    const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
    const shipDoc = shipMap.get(shipmentId(pkg._id));
    const selfShipReimb = shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen ? shipDoc.selfShipReimbFen : ZERO_FEN;
    const hadRework = reworkedPkgIds.has(pkg._id);

    try {
      const moved = await db.transaction(async (tx) => {
        const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
        if (!freshPkg || freshPkg.status !== "signed" || hasActiveAftersaleFreeze(freshPkg)) return false;
        if (!(await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "settled_ready", undefined, nowUtcMs)).moved) return false;
        await accrueSettledPackage(tx, {
          packageId: pkg._id, weaverId: pkg.assignedWeaverId!, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
          craftFeeFen: craftTotal, weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: yarnAccrualTotal, selfShipReimbFen: selfShipReimb, nowUtcMs,
        });
        if (!hadRework) {
          await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId!, () => true, (u) => ({
            ...u, creditScore: Math.min(MAX_WEAVER_CREDIT_SCORE, (u.creditScore ?? 100) + 1), updatedAt: nowUtcMs,
          }));
        }
        return true;
      });
      if (moved) settledReadyCount++;
    } catch (err: unknown) {
      failedPackages.push({ packageId: pkg._id, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { settledReadyCount, failedCount: failedPackages.length, failedPackages, skippedOpenRefundCount };
}

/** Weaver scans on-site waybill barcode to bind/verify `trackingNo` as `pickup_scheduled` without prematurely shipping. */
export async function weaverReportTrackingNo(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; trackingNo: string; carrierCode?: string; nowUtcMs?: number },
): Promise<{ shipment: ShipmentDoc; labelVerifiedAt: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanTrack = String(params.trackingNo ?? "").trim();
  if (cleanTrack.length < 6 || cleanTrack.length > 40) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递单号格式非法（长度须为 6-40 位）");
  const cleanCarrier = params.carrierCode?.trim() || undefined;

  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg || pkg.assignedWeaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹运单号");
    if (hasActiveAftersaleFreeze(pkg)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可上报面单号");
    }
    if (pkg.status !== "ready_to_ship") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许上报面单号`);

    const sId = shipmentId(pkg._id);
    let ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
    if (!ship) {
      const fresh: ShipmentDoc = {
        _id: sId, packageId: pkg._id, fulfillMode: pkg.channel === "douyin_online" ? "douyin_online" : "kuaidi100_pickup",
        trackingNo: cleanTrack, carrierCode: cleanCarrier, labelVerifiedAt: now, pickupRetryCount: 0,
        status: "pickup_scheduled", version: 1, updatedAt: now,
      };
      const { inserted } = await tx.insert(COLLECTIONS.SHIPMENTS, fresh);
      if (inserted) return { shipment: fresh, labelVerifiedAt: now };
      ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
      if (!ship) throw new AppError(ERROR_CODES.CAS_CONFLICT, "面单号写入冲突，请重试");
    }

    if (ship.status === "ready_to_ship") {
      const shipment = await mustTransitionDoc(
        tx, COLLECTIONS.SHIPMENTS, ship, "pickup_scheduled",
        { trackingNo: cleanTrack, carrierCode: cleanCarrier ?? ship.carrierCode, labelVerifiedAt: now }, now, "面单号绑定状态冲突，请重试",
      );
      return { shipment, labelVerifiedAt: now };
    }

    if (ship.status === "pickup_scheduled") {
      if (ship.trackingNo && ship.trackingNo !== cleanTrack) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `扫到的面单号 ${cleanTrack} 与系统已绑定单号 ${ship.trackingNo} 不一致，请停手核对防贴错！`);
      }
      const upd = await tx.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (s) => s.version === ship.version, (s) => ({
        ...s, trackingNo: s.trackingNo ?? cleanTrack, carrierCode: cleanCarrier ?? s.carrierCode, labelVerifiedAt: now, version: s.version + 1, updatedAt: now,
      }));
      if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "面单核验写入冲突，请重试");
      return { shipment: upd.doc, labelVerifiedAt: now };
    }

    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前运单状态 ${ship.status} 无需重复上报单号`);
  });
}

/**
 * Weaver reports courier no-show on a scheduled unpicked package: queues zero-human auto cancel+reship
 * when under `AUTO_RESHIP_MAX_COUNT`, otherwise escalates to an admin alert ticket.
 */
export async function weaverReportCourierNoShow(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; reason?: string; nowUtcMs?: number },
): Promise<{ mode: "auto_reship_queued" | "escalated_to_admin"; expectedPickupText: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const [pkg, ship] = await Promise.all([
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId),
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId)),
  ]);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹");
  }
  if (pkg.status !== "ready_to_ship" || !ship || ship.status !== "pickup_scheduled") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前包裹不在待上门取件状态，无法自动换快递");
  }
  const cleanReason = (params.reason ?? "").trim() || "快递员未按时上门";

  if ((ship.autoReshipCount ?? 0) >= AUTO_RESHIP_MAX_COUNT) {
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_reship_escalate_${pkg._id}`,
      userId: params.weaverId,
      role: "weaver",
      type: "order_issue",
      relatedId: pkg._id,
      nowUtcMs: now,
      content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）已自动换过快递仍未上门：${cleanReason}，请运营人工跟进`,
    });
    return { mode: "escalated_to_admin", expectedPickupText: "已通知客服为您加急处理，请留意电话" };
  }

  const nextEta = "已收到反馈，系统正在自动为您换另一家快递上门";
  const upd = await db.atomicUpdate<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS,
    ship._id,
    (cur) => cur.version === ship.version && cur.status === "pickup_scheduled",
    (cur) => ({
      ...cur,
      reshipRequestedAt: cur.reshipRequestedAt ?? now,
      reshipReason: cleanReason,
      expectedPickupText: nextEta,
      version: cur.version + 1,
      updatedAt: now,
    }),
  );
  if (!upd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单状态已变更，请刷新后重试");
  return { mode: "auto_reship_queued", expectedPickupText: nextEta };
}

/**
 * Weaver resolves a buyer refund that occurred within `< 30 min` of accepting a making order:
 * - `release_new`: cancels immediately (`cancelled_full`), zero penalty, frees weaver slot for next order;
 * - `keep_as_stock`: converts to `cancelled_made` and registers ready stock for priority resale.
 */
export async function weaverResolveEarlyRefundChoice(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; choice: "release_new" | "keep_as_stock"; nowUtcMs?: number },
): Promise<{ status: "cancelled_full" | "cancelled_made"; stockRegistered: boolean; pendingQcForStock?: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹");
  }
  if (pkg.status !== "making" || !pkg.earlyRefundPendingAt) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前无需确认退单去向");
  }

  const targetStatus: "cancelled_full" | "cancelled_made" = params.choice === "release_new" ? "cancelled_full" : "cancelled_made";
  let approvedQcReviews: PhotoReviewDoc[] = [];
  let coreItems: OrderPackageDoc["itemsSnapshot"] = [];
  if (targetStatus === "cancelled_made") {
    const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
    const [qcRevs, styleMap] = await Promise.all([
      db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "shipment_qc", targetId: pkg._id, status: "approved" }, undefined, { limit: 1 }),
      uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
    ]);
    approvedQcReviews = qcRevs;
    coreItems = pkg.itemsSnapshot.filter((it) => styleMap.get(it.skuCode)?.riskClass !== "trial");
  }

  let stockRegistered = false;
  await db.transaction(async (tx) => {
    const patch =
      targetStatus === "cancelled_full"
        ? { assignedWeaverId: undefined, queueSeq: undefined, stallPromptedAt: undefined, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const }
        : { queueSeq: undefined, stallPromptedAt: undefined, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const };
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, targetStatus, patch, now, "订单状态已变更，请刷新");
    if (targetStatus === "cancelled_made" && approvedQcReviews.length > 0 && coreItems.length > 0) {
      await registerCancelledPackageToWeaverStock(tx, { ...pkg, itemsSnapshot: coreItems }, now);
      stockRegistered = true;
    }
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { status: targetStatus, stockRegistered, ...(targetStatus === "cancelled_made" && !stockRegistered ? { pendingQcForStock: true } : {}) };
}

import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  AppError,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  REVIEW_REJECT_PART_TAGS,
  ZERO_FEN,
  addFen,
  asNonNegativeFen,
  formatCstYmd,
  mulFen,
  BAG_STICKER_STATUS_SPEC,
  ORDER_PACKAGE_STATUS_SPEC,
  PHOTO_REVIEW_STATUS_SPEC,
  SHIPMENT_STATUS_SPEC,
  type AddressDoc,
  type Fen,
  type BagStickerDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type ReviewDecisionDoc,
  type ReviewerAccountDoc,
  type ReviewVerdict,
  type ShipmentDoc,
  type StyleDoc,
  type UserDoc,
} from "@wxtz/shared";
import {
  hashReviewerPassword,
  sanitizeReviewerForClient,
  verifyReviewerPasswordAsync,
  type ClientSafeReviewerDoc,
} from "../kit/crypto.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import {
  bagStickerId,
  ledgerKeyShipFee,
  newReviewId,
  paymentId,
  reviewDecisionId,
  reviewerAccountId,
  shipmentId,
} from "../kit/ids.ts";
import { accrueSettledPackage, postLedgerEntry } from "../kit/ledger.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { updateWeaverSpeedFactorOnShipped } from "../kit/speed.ts";
import { transitionStatus } from "../kit/transition.ts";
import type { LogisticsPort, WeChatShippingPort } from "../ports/index.ts";

export const MIN_REVIEWER_DWELL_MS = 2000;

const REVIEWER_USERNAME_RE = /^[a-z0-9_-]{3,32}$/;
const ALLOWED_REVIEW_VERDICTS: ReadonlySet<string> = new Set<ReviewVerdict>(["exquisite", "pass", "reject"]);
const ALLOWED_REJECT_PART_TAGS: ReadonlySet<string> = new Set<string>(REVIEW_REJECT_PART_TAGS);
const BATCH_CONCURRENCY = 16;

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const limit = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx]!);
      }
    }),
  );
}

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
    pkg.channel === "mp_wechat" && pkg.orderIds[0]
      ? db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0])
      : Promise.resolve(null),
  ]);

  // Douyin orders MUST NEVER downgrade to weaver_self_ship (`docs/07` §3.3 #15)
  let fulfillMode: ShipmentDoc["fulfillMode"] =
    pkg.channel === "douyin_online" ? "douyin_online" : "kuaidi100_pickup";
  if (pkg.channel === "mp_wechat" && weaver?.shippingMode === "self_dropoff") {
    fulfillMode = "weaver_self_ship";
  }

  let senderAddrId = weaver?.defaultSendAddrId;
  if (!senderAddrId) {
    // Indexed lookup via idx_owner_type (eliminates full-table ADDRESSES scan)
    const addrs = await db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, {
      ownerUserId: weaverId,
      type: "weaver_send",
    });
    addrs.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    senderAddrId = addrs[0]?._id;
  }

  const receiverAddrId = pkg.channel === "mp_wechat" ? primaryOrder?.receiverAddrId : undefined;
  const cleanSelfTrack = selfDropoffTrackingNo?.trim() || undefined;
  // Only honor selfDropoffTrackingNo / in_transit when fulfillMode is actually weaver_self_ship
  const isSelfShipped = fulfillMode === "weaver_self_ship" && Boolean(cleanSelfTrack);

  const shipDoc: ShipmentDoc = {
    _id: shipmentId(pkg._id),
    packageId: pkg._id,
    fulfillMode,
    pickupWindow,
    sealedPhotoFileId,
    doudianAddressAlias: weaver?.doudianAddressAlias,
    senderAddrId,
    receiverAddrId,
    trackingNo: isSelfShipped ? cleanSelfTrack : undefined,
    selfShipReimbFen: fulfillMode === "weaver_self_ship" ? standardSelfShipReimbFen : undefined,
    pickupRetryCount: 0,
    ...(pkg.channel === "mp_wechat" && isSelfShipped ? { wxShippingSyncStatus: "pending" as const } : {}),
    status: isSelfShipped ? "in_transit" : "ready_to_ship",
    version: 1,
    updatedAt: nowUtcMs,
  };
  return { shipDoc, isSelfShipped };
}

/**
 * Weaver submits finished work from `making`:
 *  - High-credit skip (`pkg.reviewMode === 'skip'`): 1-step merged submission (photos + bag sticker + seal photo) -> `ready_to_ship`.
 *  - Standard/new weaver (`required`/`sampled`): requires 2 fixed camera angles (frontOnScaleCard, sidePlumpness),
 *    checks pHash duplicate fraud across orders, creates 2h SLA review -> `photo_review` (bag sticker NOT bound yet!).
 */
export async function submitFinishedWork(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    photoSlots: { frontOnScaleCard: string; sidePlumpness: string };
    imageHashes: string[];
    bagStickerCode?: string; // required only when reviewMode === 'skip'
    sealedPhotoFileId?: string; // required only when reviewMode === 'skip'
    pickupWindow?: string;
    selfDropoffTrackingNo?: string;
    standardSelfShipReimbFen?: Fen;
    logisticsPort?: LogisticsPort;
    nowUtcMs?: number;
  },
): Promise<{ nextStatus: OrderPackageDoc["status"]; reviewId?: string; duplicateFlagged?: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not in making state for this weaver");
  }
  if (!params.photoSlots?.frontOnScaleCard || !params.photoSlots?.sidePlumpness) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "必须上传齐 2 张标准机位照（正面压刻度比对卡 / 侧面饱满度）",
    );
  }

  const cleanHashes = (Array.isArray(params.imageHashes) ? params.imageHashes : [])
    .map((h) => String(h ?? "").trim())
    .filter(Boolean);

  // pHash cross-package duplicate check (uses idx_imageHashes)
  const priorReviews =
    cleanHashes.length > 0
      ? await db.findWhere<PhotoReviewDoc>(
          COLLECTIONS.PHOTO_REVIEWS,
          { imageHashes: { $in: cleanHashes } },
          (r) => r.targetId !== pkg._id,
        )
      : [];
  const duplicateFlag = priorReviews.length > 0;

  // High-credit merged 1-step direct ship (ONLY if no duplicate image hash hit!)
  if (pkg.reviewMode === "skip" && !duplicateFlag) {
    if (!params.bagStickerCode || !params.sealedPhotoFileId) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "免审直发需同时扫袋码贴纸并上传封签留底照");
    }

    // Pre-read weaver/addresses/order outside transaction (CloudBase tx forbids findWhere)
    const { shipDoc, isSelfShipped } = await prepareReadyShipmentDoc(
      db,
      pkg,
      params.weaverId,
      params.sealedPhotoFileId,
      params.pickupWindow,
      now,
      params.selfDropoffTrackingNo,
      params.standardSelfShipReimbFen,
    );

    const sku = pkg.itemsSnapshot[0]?.skuCode;
    const archivedReviewId = newReviewId();
    const archivedReview: PhotoReviewDoc = {
      _id: archivedReviewId,
      scene: "shipment_qc",
      targetId: pkg._id,
      weaverId: params.weaverId,
      skuCode: sku,
      photoSlots: {
        frontOnScaleCard: params.photoSlots.frontOnScaleCard,
        sidePlumpness: params.photoSlots.sidePlumpness,
      },
      photoFileIds: [params.photoSlots.frontOnScaleCard, params.photoSlots.sidePlumpness],
      imageHashes: cleanHashes,
      duplicateFlag: false,
      isCalibrationSample: false,
      requiredVotes: 0,
      slaDeadlineAt: now,
      voteCount: 0,
      status: "archived_skip",
      finalDecisionBy: "system_skip_archive",
      version: 1,
      createdAt: now,
      decidedAt: now,
    };

    // Atomic transaction: package CAS + bag sticker bind + shipment write + archived review (zero sticker burn on CAS loss!)
    let finalStatus: OrderPackageDoc["status"] = await db.transaction(async (tx) => {
      const tr = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "making",
        "ready_to_ship",
        pkg.version,
        () => ({ bagQrCode: params.bagStickerCode, queueSeq: undefined, lastProgressAt: now }),
        now,
      );
      if (!tr.moved || !tr.doc) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变更，无法重复提交成品");
      }

      await bindBagStickerToPackage(tx, params.weaverId, params.bagStickerCode!, pkg._id, now);
      await tx.put(COLLECTIONS.SHIPMENTS, shipDoc);
      await tx.insert(COLLECTIONS.PHOTO_REVIEWS, archivedReview);

      if (isSelfShipped) {
        const trShip = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "ready_to_ship",
          "shipped",
          tr.doc.version,
          () => ({ shippedAt: now }),
          now,
        );
        if (trShip.moved) return "shipped";
      }
      return "ready_to_ship";
    });

    if (finalStatus === "shipped") {
      await updateWeaverSpeedFactorOnShipped(db, pkg, now);
    } else if (
      pkg.channel === "mp_wechat" &&
      shipDoc.fulfillMode === "kuaidi100_pickup" &&
      params.logisticsPort
    ) {
      const sched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now);
      if (sched.movedToManualHold) {
        finalStatus = "manual_hold";
      }
    }
    await compactWeaverQueue(db, params.weaverId, now);
    return { reviewId: archivedReviewId, nextStatus: finalStatus };
  }

  // Standard 2-slot photo review path (front + side); single trusted platform reviewer decides
  const sku = pkg.itemsSnapshot[0]?.skuCode;
  const revId = newReviewId();
  const reviewDoc: PhotoReviewDoc = {
    _id: revId,
    scene: "shipment_qc",
    targetId: pkg._id,
    weaverId: params.weaverId,
    skuCode: sku,
    photoSlots: {
      frontOnScaleCard: params.photoSlots.frontOnScaleCard,
      sidePlumpness: params.photoSlots.sidePlumpness,
    },
    photoFileIds: [params.photoSlots.frontOnScaleCard, params.photoSlots.sidePlumpness],
    imageHashes: cleanHashes,
    duplicateFlag,
    isCalibrationSample: false,
    requiredVotes: 1,
    slaDeadlineAt: now + 2 * HOUR_MS,
    voteCount: 0,
    status: duplicateFlag ? "needs_admin" : "pending",
    version: 1,
    createdAt: now,
  };

  // Atomic transaction: package CAS + photo review insert (zero orphan duplicate review on double-tap!)
  await db.transaction(async (tx) => {
    const trReview = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "making",
      "photo_review",
      pkg.version,
      () => ({ queueSeq: undefined, stallPromptedAt: undefined, lastProgressAt: now }),
      now,
    );
    if (!trReview.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变更，请勿重复提交审核");
    }
    await tx.insert(COLLECTIONS.PHOTO_REVIEWS, reviewDoc);
  });

  await compactWeaverQueue(db, params.weaverId, now);
  return { nextStatus: "photo_review", reviewId: revId, duplicateFlagged: duplicateFlag };
}

function isSelfReview(
  reviewer: ReviewerAccountDoc,
  targetWeaverId: string | undefined,
  callerWeaverUserId?: string,
): boolean {
  if (!targetWeaverId) return false;
  if (callerWeaverUserId && targetWeaverId === callerWeaverUserId) return true;
  if (reviewer.boundUserId && targetWeaverId === reviewer.boundUserId) return true;
  return false;
}

async function assertReviewerActiveAndNoSelfReview(
  db: DbAdapter,
  reviewerId: string,
  targetWeaverId?: string,
  callerWeaverUserId?: string,
): Promise<ReviewerAccountDoc> {
  const reviewer = await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerId);
  if (!reviewer || reviewer.status !== "active") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号无效或已停用");
  }
  if (isSelfReview(reviewer, targetWeaverId, callerWeaverUserId)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  }
  return reviewer;
}

function buildReviewerStats(reviewer: ReviewerAccountDoc, nowUtcMs: number): {
  todayDone: number;
  totalDone: number;
  exquisiteCount: number;
  passCount: number;
  rejectCount: number;
} {
  const todayYmd = formatCstYmd(nowUtcMs);
  return {
    todayDone: reviewer.todayDate === todayYmd ? reviewer.todayCount : 0,
    totalDone: reviewer.totalCount,
    exquisiteCount: reviewer.exquisiteCount,
    passCount: reviewer.passCount,
    rejectCount: reviewer.rejectCount,
  };
}

/**
 * Admin creates or updates a platform reviewer account (`COLLECTIONS.REVIEWERS`).
 * Preserves cumulative verdict counters atomically on update and strips `passwordHash` from the returned doc.
 */
export async function upsertReviewerAccount(
  db: DbAdapter,
  params: {
    username: string;
    displayName: string;
    password?: string;
    status?: "active" | "disabled";
    boundUserId?: string;
    nowUtcMs?: number;
  },
): Promise<ClientSafeReviewerDoc> {
  const username = String(params.username ?? "").trim().toLowerCase();
  if (!REVIEWER_USERNAME_RE.test(username)) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "审核员账号须为 3–32 位小写字母、数字、下划线或短横线",
    );
  }
  const displayName = String(params.displayName ?? "").trim();
  if (!displayName) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员显示名称不能为空");
  }
  if (params.status !== undefined && params.status !== "active" && params.status !== "disabled") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员状态须为 active 或 disabled");
  }

  const now = params.nowUtcMs ?? Date.now();
  const id = reviewerAccountId(username);
  const existing = await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, id);
  if (!existing && !params.password) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "新建审核员账号须设置至少 6 位密码");
  }

  const nextPasswordHash = params.password !== undefined ? hashReviewerPassword(params.password) : undefined;
  const hasBoundOverride = params.boundUserId !== undefined;
  const nextBoundUserId = hasBoundOverride ? params.boundUserId!.trim() || undefined : undefined;

  if (!existing) {
    const freshDoc: ReviewerAccountDoc = {
      _id: id,
      username,
      displayName,
      passwordHash: nextPasswordHash!,
      status: params.status ?? "active",
      boundUserId: nextBoundUserId,
      todayCount: 0,
      todayDate: "",
      totalCount: 0,
      exquisiteCount: 0,
      passCount: 0,
      rejectCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const ins = await db.insert(COLLECTIONS.REVIEWERS, freshDoc);
    if (ins.inserted) {
      return sanitizeReviewerForClient(freshDoc);
    }
  }

  // Atomic update preserves live decision counters incremented concurrently by submitReviewerDecision
  const upd = await db.atomicUpdate<ReviewerAccountDoc>(
    COLLECTIONS.REVIEWERS,
    id,
    () => true,
    (cur) => ({
      ...cur,
      username,
      displayName,
      passwordHash: nextPasswordHash ?? cur.passwordHash,
      status: params.status ?? cur.status,
      boundUserId: hasBoundOverride ? nextBoundUserId : cur.boundUserId,
      updatedAt: now,
    }),
  );
  if (!upd.updated || !upd.doc) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "审核员账号并发更新失败");
  }
  return sanitizeReviewerForClient(upd.doc);
}

/**
 * Verifies reviewer credentials against `COLLECTIONS.REVIEWERS` and ensures the account is active.
 */
export async function authenticateReviewerAccount(
  db: DbAdapter,
  params: { username: string; password: string },
): Promise<ReviewerAccountDoc> {
  const username = String(params.username ?? "").trim().toLowerCase();
  const doc = username ? await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerAccountId(username)) : null;
  if (!doc || !(await verifyReviewerPasswordAsync(params.password, doc.passwordHash))) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号或密码错误");
  }
  if (doc.status !== "active") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "该审核账号已停用");
  }
  return doc;
}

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

/**
 * Lists all pending blind photo reviews eligible for the active reviewer (redacting `weaverId`
 * and excluding any submission made by the reviewer themselves).
 */
export async function listPendingReviewsForReviewer(
  db: DbAdapter,
  params: { reviewerId: string; callerWeaverUserId?: string; nowUtcMs?: number },
): Promise<{
  reviewer: ClientSafeReviewerDoc;
  stats: {
    pendingCount: number;
    todayDone: number;
    totalDone: number;
    exquisiteCount: number;
    passCount: number;
    rejectCount: number;
  };
  pendingReviews: BlindPendingReviewItem[];
}> {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, allPending] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending" }),
  ]);
  const eligible = allPending
    .filter((rev) => !isSelfReview(reviewer, rev.weaverId, params.callerWeaverUserId))
    .sort((a, b) => a.createdAt - b.createdAt);

  // Batch-load all distinct style names in ONE chunked query (eliminates N+1 db.get(STYLES))
  const skuCodes: string[] = [];
  for (const rev of eligible) {
    if (rev.skuCode) skuCodes.push(rev.skuCode);
  }
  const styleMap = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, skuCodes);

  const pendingReviews: BlindPendingReviewItem[] = eligible.map((rev) => ({
    _id: rev._id,
    scene: rev.scene,
    skuCode: rev.skuCode,
    skuName: rev.skuCode ? styleMap.get(rev.skuCode)?.name : undefined,
    customEmbroideryText: rev.customEmbroideryText,
    photoSlots: rev.photoSlots,
    photoFileIds: rev.photoFileIds,
    createdAt: rev.createdAt,
    slaDeadlineAt: rev.slaDeadlineAt,
  }));

  return {
    reviewer: sanitizeReviewerForClient(reviewer),
    stats: {
      pendingCount: pendingReviews.length,
      ...buildReviewerStats(reviewer, now),
    },
    pendingReviews,
  };
}

/**
 * Fetches a single blind review card stripped of `weaverId` with optional `skuName` enrichment.
 */
export async function getBlindReviewCardForReviewer(
  db: DbAdapter,
  params: { reviewId: string; reviewerId: string; callerWeaverUserId?: string },
): Promise<Omit<PhotoReviewDoc, "weaverId"> & { skuName?: string }> {
  const [reviewer, rev] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId),
    db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, params.reviewId),
  ]);
  if (!rev) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "Review not found");
  }
  if (isSelfReview(reviewer, rev.weaverId, params.callerWeaverUserId)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  }
  const style = rev.skuCode ? await db.get<StyleDoc>(COLLECTIONS.STYLES, rev.skuCode) : null;
  const { weaverId: _redacted, ...safeCard } = rev;
  return { ...safeCard, skuName: style?.name };
}

/**
 * Records a single trusted platform reviewer decision (`exquisite` | `pass` | `reject`),
 * enforcing the >= 2000ms invisible browse guard, mandatory part tags on reject, and self-review isolation.
 */
export async function submitReviewerDecision(
  db: DbAdapter,
  params: {
    reviewId: string;
    reviewerId: string;
    callerWeaverUserId?: string;
    verdict: ReviewVerdict;
    partTags?: string[];
    dwellMs: number;
    nowUtcMs?: number;
  },
): Promise<{ reviewStatus: PhotoReviewDoc["status"]; verdict: ReviewVerdict; decisionId: string }> {
  if (!Number.isFinite(params.dwellMs) || params.dwellMs < MIN_REVIEWER_DWELL_MS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请先查看正侧两张成品图（约 2 秒）后再提交");
  }
  if (!ALLOWED_REVIEW_VERDICTS.has(params.verdict)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核结论须为 exquisite、pass 或 reject");
  }

  let validTags: string[] = [];
  if (params.verdict === "reject") {
    if (
      !Array.isArray(params.partTags) ||
      params.partTags.length === 0 ||
      !params.partTags.every((t) => typeof t === "string" && ALLOWED_REJECT_PART_TAGS.has(t))
    ) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退回返工请至少勾选 1 项问题部位");
    }
    validTags = [...new Set(params.partTags)];
  }

  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, rev] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId),
    db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, params.reviewId),
  ]);
  if (!rev || rev.status !== "pending") {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "Review is no longer pending");
  }
  if (isSelfReview(reviewer, rev.weaverId, params.callerWeaverUserId)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  }

  const decisionId = reviewDecisionId(rev._id, reviewer._id);
  const nextStatus: PhotoReviewDoc["status"] = params.verdict === "reject" ? "rejected" : "approved";
  const todayYmd = formatCstYmd(now);

  // Atomic 4-doc transaction: PHOTO_REVIEWS CAS + REVIEW_DECISIONS + REVIEWERS counters + ORDER_PACKAGES QC transition
  const compactWeaverId = await db.transaction(async (tx): Promise<string | undefined> => {
    const tr = await transitionStatus(
      tx,
      COLLECTIONS.PHOTO_REVIEWS,
      rev._id,
      PHOTO_REVIEW_STATUS_SPEC,
      "pending",
      nextStatus,
      rev.version,
      () => ({
        voteCount: 1,
        verdict: params.verdict,
        rejectPartTags: params.verdict === "reject" ? validTags : undefined,
        rejectReason: params.verdict === "reject" ? validTags.join("、") : undefined,
        finalDecisionBy: reviewer._id,
        decidedAt: now,
      }),
      now,
    );
    if (!tr.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单已被其他审核员处理");
    }

    await tx.insert<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, {
      _id: decisionId,
      reviewId: rev._id,
      reviewerId: reviewer._id,
      reviewerName: reviewer.displayName,
      skuCode: rev.skuCode,
      verdict: params.verdict,
      partTags: validTags,
      dwellMs: params.dwellMs,
      createdAt: now,
    });

    await tx.atomicUpdate<ReviewerAccountDoc>(
      COLLECTIONS.REVIEWERS,
      reviewer._id,
      () => true,
      (cur) => {
        const baseToday = cur.todayDate === todayYmd ? cur.todayCount : 0;
        return {
          ...cur,
          todayDate: todayYmd,
          todayCount: baseToday + 1,
          totalCount: cur.totalCount + 1,
          exquisiteCount: cur.exquisiteCount + (params.verdict === "exquisite" ? 1 : 0),
          passCount: cur.passCount + (params.verdict === "pass" ? 1 : 0),
          rejectCount: cur.rejectCount + (params.verdict === "reject" ? 1 : 0),
          updatedAt: now,
        };
      },
    );

    if (rev.scene === "shipment_qc") {
      return applyShipmentQcDecisionTx(tx, rev.targetId, nextStatus === "approved", now);
    }
    return undefined;
  });

  if (compactWeaverId) {
    // Rejected rework jumps back to head of making queue (queueSeq=1) so weaver can view pattern immediately
    await compactWeaverQueue(db, compactWeaverId, now);
  }

  return { reviewStatus: nextStatus, verdict: params.verdict, decisionId };
}

/**
 * Lists recent immutable decisions submitted by the active reviewer along with counter stats.
 */
export async function listReviewerHistory(
  db: DbAdapter,
  params: { reviewerId: string; limit?: number; nowUtcMs?: number },
): Promise<{
  reviewer: ClientSafeReviewerDoc;
  stats: {
    todayDone: number;
    totalDone: number;
    exquisiteCount: number;
    passCount: number;
    rejectCount: number;
  };
  decisions: ReviewDecisionDoc[];
}> {
  const now = params.nowUtcMs ?? Date.now();
  const maxItems = Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100);
  // Push orderBy + limit directly to idx_reviewer_createdAt to avoid pulling full decision history
  const [reviewer, decisions] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId),
    db.findWhere<ReviewDecisionDoc>(
      COLLECTIONS.REVIEW_DECISIONS,
      { reviewerId: params.reviewerId },
      undefined,
      { orderBy: { field: "createdAt", direction: "desc" }, limit: maxItems },
    ),
  ]);
  return {
    reviewer: sanitizeReviewerForClient(reviewer),
    stats: buildReviewerStats(reviewer, now),
    decisions,
  };
}

/**
 * 2-hour SLA watchdog:
 * If `now >= slaDeadlineAt` and review is still `pending`, escalate via CAS to `needs_admin`
 * for 10-second admin decision so same-day dispatch isn't delayed.
 */
export async function sweepPhotoReviewSla(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{ autoApproved: number; escalatedToAdmin: number }> {
  const overdue = await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, {
    status: "pending",
    slaDeadlineAt: { $lte: nowUtcMs },
  });
  let escalatedToAdmin = 0;

  await runBounded(overdue, BATCH_CONCURRENCY, async (rev) => {
    const tr = await transitionStatus(
      db,
      COLLECTIONS.PHOTO_REVIEWS,
      rev._id,
      PHOTO_REVIEW_STATUS_SPEC,
      "pending",
      "needs_admin",
      rev.version,
      undefined,
      nowUtcMs,
    );
    if (tr.moved) escalatedToAdmin++;
  });
  return { autoApproved: 0, escalatedToAdmin };
}

/**
 * 10-second admin arbitration for escalated (`needs_admin`) photo reviews.
 */
export async function adminArbitratePhotoReview(
  db: DbAdapter,
  params: {
    reviewId: string;
    adminUserId: string;
    approve: boolean;
    nowUtcMs?: number;
  },
): Promise<{ reviewStatus: PhotoReviewDoc["status"] }> {
  const now = params.nowUtcMs ?? Date.now();
  const rev = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, params.reviewId);
  if (!rev || rev.status !== "needs_admin") {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单不在待仲裁状态");
  }
  const nextStatus: PhotoReviewDoc["status"] = params.approve ? "approved" : "rejected";

  const compactWeaverId = await db.transaction(async (tx): Promise<string | undefined> => {
    const tr = await transitionStatus(
      tx,
      COLLECTIONS.PHOTO_REVIEWS,
      rev._id,
      PHOTO_REVIEW_STATUS_SPEC,
      "needs_admin",
      nextStatus,
      rev.version,
      () => ({ finalDecisionBy: params.adminUserId, decidedAt: now }),
      now,
    );
    if (!tr.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单已被其他运营人员仲裁");
    }
    if (rev.scene === "shipment_qc") {
      return applyShipmentQcDecisionTx(tx, rev.targetId, params.approve, now);
    }
    return undefined;
  });

  if (compactWeaverId) {
    await compactWeaverQueue(db, compactWeaverId, now);
  }
  return { reviewStatus: nextStatus };
}

async function applyShipmentQcDecisionTx(
  tx: DbAdapter,
  packageId: string,
  approved: boolean,
  nowUtcMs: number,
): Promise<string | undefined> {
  const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId);
  if (!pkg || pkg.status !== "photo_review") return undefined;
  const tr = await transitionStatus(
    tx,
    COLLECTIONS.ORDER_PACKAGES,
    pkg._id,
    ORDER_PACKAGE_STATUS_SPEC,
    "photo_review",
    approved ? "awaiting_seal" : "making",
    pkg.version,
    () => (approved ? { lastProgressAt: nowUtcMs } : { queueSeq: 0, stallPromptedAt: undefined, lastProgressAt: nowUtcMs }),
    nowUtcMs,
  );
  if (tr.moved && !approved && pkg.assignedWeaverId) {
    return pkg.assignedWeaverId;
  }
  return undefined;
}

/**
 * After `awaiting_seal` (either post-review OR ready-stock direct seal),
 * weaver binds bag sticker + uploads tamper-evident seal photo -> `ready_to_ship`,
 * and promotes next queued package to `queueSeq = 1`.
 */
export async function sealAndSubmitShipment(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    bagStickerCode: string;
    sealedPhotoFileId: string;
    pickupWindow?: string;
    selfDropoffTrackingNo?: string; // if weaver is in township self_dropoff mode
    standardSelfShipReimbFen?: Fen;
    logisticsPort?: LogisticsPort;
    nowUtcMs?: number;
  },
): Promise<{ status: OrderPackageDoc["status"] }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "awaiting_seal") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not awaiting seal for this weaver");
  }

  const { shipDoc, isSelfShipped } = await prepareReadyShipmentDoc(
    db,
    pkg,
    params.weaverId,
    params.sealedPhotoFileId,
    params.pickupWindow,
    now,
    params.selfDropoffTrackingNo,
    params.standardSelfShipReimbFen,
  );

  let finalStatus: OrderPackageDoc["status"] = await db.transaction(async (tx) => {
    const tr1 = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "awaiting_seal",
      "ready_to_ship",
      pkg.version,
      () => ({ bagQrCode: params.bagStickerCode, queueSeq: undefined }),
      now,
    );
    if (!tr1.moved || !tr1.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变更，无法重复封袋提交");
    }

    await bindBagStickerToPackage(tx, params.weaverId, params.bagStickerCode, pkg._id, now);
    await tx.put(COLLECTIONS.SHIPMENTS, shipDoc);

    if (isSelfShipped) {
      const tr2 = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "ready_to_ship",
        "shipped",
        tr1.doc.version,
        () => ({ shippedAt: now }),
        now,
      );
      if (tr2.moved) return "shipped";
    }
    return "ready_to_ship";
  });

  if (finalStatus === "shipped") {
    await updateWeaverSpeedFactorOnShipped(db, pkg, now);
  } else if (
    pkg.channel === "mp_wechat" &&
    shipDoc.fulfillMode === "kuaidi100_pickup" &&
    params.logisticsPort
  ) {
    const sched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now);
    if (sched.movedToManualHold) {
      finalStatus = "manual_hold";
    }
  }

  await compactWeaverQueue(db, params.weaverId, now);
  return { status: finalStatus };
}

async function bindBagStickerToPackage(
  db: DbAdapter,
  weaverId: string,
  code: string,
  packageId: string,
  nowUtcMs: number,
): Promise<void> {
  const id = bagStickerId(code);
  const stk = await db.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, id);
  if (!stk || stk.weaverId !== weaverId || stk.status !== "unused") {
    throw new AppError(ERROR_CODES.FORBIDDEN, `袋码贴纸不可用或不属于当前织女：${code}`);
  }
  const tr = await transitionStatus(
    db,
    COLLECTIONS.BAG_STICKERS,
    id,
    BAG_STICKER_STATUS_SPEC,
    "unused",
    "bound",
    stk.version,
    () => ({ boundPackageId: packageId, boundAt: nowUtcMs }),
    nowUtcMs,
  );
  if (!tr.moved) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `袋码贴纸已被并发绑定：${code}`);
  }
}

async function postShipFeeTx(
  tx: DbAdapter,
  pkg: OrderPackageDoc,
  costFen: Fen,
  memo: string,
  nowUtcMs: number,
): Promise<void> {
  await postLedgerEntry(tx, {
    _id: ledgerKeyShipFee(pkg._id),
    eventType: "ship_fee",
    bizId: pkg._id,
    ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, debitFen: costFen, creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID, debitFen: ZERO_FEN, creditFen: costFen },
    ],
    memo,
    createdAt: nowUtcMs,
  });
}

/**
 * Schedules doorstep courier pickup via Kuaidi100 (`privacyWaybill: true`) for MP packages in `ready_to_ship`.
 * On failure, increments `pickupRetryCount`; once retries exceed 2 (>2), moves shipment to `cancelled`
 * and escalates package `ready_to_ship -> manual_hold` (docs/07 §4.1).
 */
export async function scheduleMpPickupForShipment(
  db: DbAdapter,
  packageId: string,
  logisticsPort: LogisticsPort,
  nowUtcMs: number = Date.now(),
  hints?: { pkg?: OrderPackageDoc; ship?: ShipmentDoc },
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
  if (!pkg || !ship || ship.status !== "ready_to_ship") {
    return { scheduled: false };
  }

  let [senderAddr, receiverAddr] = await Promise.all([
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
  ]);

  if (!senderAddr && pkg.assignedWeaverId) {
    // Indexed lookup via idx_owner_type (eliminates full-table ADDRESSES scan)
    const addrs = await db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, {
      ownerUserId: pkg.assignedWeaverId,
      type: "weaver_send",
    });
    addrs.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    senderAddr = addrs[0] ?? null;
  }

  if (!receiverAddr && pkg.orderIds[0]) {
    const ord = await db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]);
    if (ord?.receiverAddrId) {
      receiverAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ord.receiverAddrId);
    }
  }

  if (!senderAddr || !receiverAddr) {
    return { scheduled: false };
  }

  try {
    const gw = await logisticsPort.scheduleDoorstepPickup({
      packageId: pkg._id,
      sender: {
        contactName: senderAddr.contactName,
        contactPhone: senderAddr.contactPhone,
        province: senderAddr.province,
        city: senderAddr.city,
        district: senderAddr.district,
        detail: senderAddr.detail,
      },
      receiver: {
        contactName: receiverAddr.contactName,
        contactPhone: receiverAddr.contactPhone,
        province: receiverAddr.province,
        city: receiverAddr.city,
        district: receiverAddr.district,
        detail: receiverAddr.detail,
      },
      pickupWindow: ship.pickupWindow,
      privacyWaybill: true,
      billingMode: "platform_prepaid",
    });

    const tr = await transitionStatus(
      db,
      COLLECTIONS.SHIPMENTS,
      ship._id,
      SHIPMENT_STATUS_SPEC,
      "ready_to_ship",
      "pickup_scheduled",
      ship.version,
      () => ({
        senderAddrId: senderAddr!._id,
        receiverAddrId: receiverAddr!._id,
        kuaidi100TaskId: gw.taskId,
        kuaidi100OrderId: gw.orderId,
        pickupCode: gw.pickupCode,
        carrierCode: gw.carrierCode,
        trackingNo: gw.trackingNo ?? ship.trackingNo,
      }),
      nowUtcMs,
    );
    if (!tr.moved) {
      // Best-effort cancel duplicate booking if another worker/cron concurrently scheduled this shipment
      await logisticsPort
        .cancelPickup(gw.taskId, "duplicate_concurrent_pickup", gw.orderId, "platform_prepaid")
        .catch(() => {});
    }
    return {
      scheduled: tr.moved,
      taskId: gw.taskId,
      orderId: gw.orderId,
      pickupCode: gw.pickupCode,
      carrierCode: gw.carrierCode,
      trackingNo: gw.trackingNo,
      retries: ship.pickupRetryCount,
      movedToManualHold: false,
    };
  } catch {
    const nextRetry = ship.pickupRetryCount + 1;
    if (nextRetry > 2) {
      const movedHold = await db.transaction(async (tx) => {
        const sTr = await transitionStatus(
          tx,
          COLLECTIONS.SHIPMENTS,
          ship._id,
          SHIPMENT_STATUS_SPEC,
          "ready_to_ship",
          "cancelled",
          ship.version,
          () => ({ pickupRetryCount: nextRetry, kuaidi100TaskId: undefined, kuaidi100OrderId: undefined }),
          nowUtcMs,
        );
        if (!sTr.moved) return false;
        const curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
        if (curPkg && curPkg.status === "ready_to_ship") {
          const pTr = await transitionStatus(
            tx,
            COLLECTIONS.ORDER_PACKAGES,
            curPkg._id,
            ORDER_PACKAGE_STATUS_SPEC,
            "ready_to_ship",
            "manual_hold",
            curPkg.version,
            undefined,
            nowUtcMs,
          );
          return pTr.moved;
        }
        return false;
      });
      return { scheduled: false, retries: nextRetry, movedToManualHold: movedHold };
    }

    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      (cur) => cur.version === ship.version,
      (cur) => ({ ...cur, pickupRetryCount: nextRetry, version: cur.version + 1, updatedAt: nowUtcMs }),
    );
    return { scheduled: false, retries: nextRetry, movedToManualHold: false };
  }
}

/**
 * Best-effort idempotent upload to WeChat Mini-Program Shipping Info Management API
 * (`POST /wxa/sec/order/upload_shipping_info`) when an `mp_wechat` package enters `shipped`.
 * Never throws so Kuaidi100 webhook acknowledgement and state transitions are never rolled back.
 */
async function syncWeChatShippingInfoBestEffort(
  db: DbAdapter,
  params: {
    pkg: OrderPackageDoc;
    ship: ShipmentDoc;
    shippingPort?: WeChatShippingPort;
    nowUtcMs: number;
  },
): Promise<"uploaded" | "skipped" | "failed"> {
  const { pkg, ship, shippingPort, nowUtcMs } = params;
  if (!shippingPort || pkg.channel !== "mp_wechat" || ship.wxShippingSyncStatus === "uploaded") {
    return "skipped";
  }
  const trackingNo = ship.trackingNo?.trim() ?? "";
  if (!trackingNo) {
    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      (cur) => cur.wxShippingSyncStatus !== "uploaded",
      (cur) => ({ ...cur, wxShippingSyncStatus: "pending", updatedAt: nowUtcMs }),
    );
    return "skipped";
  }

  const primaryOrderId = pkg.orderIds[0];
  const [payDoc, buyerDoc, recvAddr, sendAddr] = await Promise.all([
    primaryOrderId ? db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(primaryOrderId)) : Promise.resolve(null),
    pkg.buyerUserId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.buyerUserId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
  ]);

  const buyerOpenid = buyerDoc?.buyerOpenid?.trim() ?? "";
  const hasOrderKey = Boolean(
    payDoc?.wxTransactionId?.trim() || (payDoc?.mchId?.trim() && payDoc?.outTradeNo?.trim()),
  );
  if (!buyerOpenid || !hasOrderKey || !payDoc) {
    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      (cur) => cur.wxShippingSyncStatus !== "uploaded",
      (cur) => ({
        ...cur,
        wxShippingSyncStatus: "skipped",
        wxShippingLastError: !buyerOpenid ? "缺少买家 buyerOpenid" : "缺少微信支付单号或商户订单号",
        updatedAt: nowUtcMs,
      }),
    );
    return "skipped";
  }

  const itemDesc =
    pkg.itemsSnapshot
      .map((i) => `${i.skuName || i.skuCode}×${i.qty}`)
      .join("、")
      .slice(0, 120) || "手工钩织作品";

  try {
    await shippingPort.uploadMiniProgramShippingInfo({
      app: "mp-buyer",
      wxTransactionId: payDoc.wxTransactionId,
      mchId: payDoc.mchId,
      outTradeNo: payDoc.outTradeNo,
      trackingNo,
      carrierCode: ship.carrierCode,
      itemDesc,
      buyerOpenid,
      receiverContactPhone: recvAddr?.contactPhone,
      consignorContactPhone: sendAddr?.contactPhone,
      uploadTimeMs: nowUtcMs,
    });
    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      () => true,
      (cur) => ({
        ...cur,
        wxShippingSyncStatus: "uploaded",
        wxShippingUploadedAt: nowUtcMs,
        wxShippingLastError: undefined,
        updatedAt: nowUtcMs,
      }),
    );
    return "uploaded";
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      (cur) => cur.wxShippingSyncStatus !== "uploaded",
      (cur) => ({
        ...cur,
        wxShippingSyncStatus: "failed",
        wxShippingLastError: msg.slice(0, 240),
        updatedAt: nowUtcMs,
      }),
    );
    return "failed";
  }
}

/**
 * Handles Kuaidi100 webhook state callbacks (`picked_up`, `signed`, `pickup_failed`, `lost`, `settled_fee`).
 */
export async function handleKuaidi100Webhook(
  db: DbAdapter,
  params: {
    packageId?: string;
    taskId?: string;
    orderId?: string;
    state: "picked_up" | "signed" | "pickup_failed" | "lost" | (string & {});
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
  retries?: number;
  movedToManualHold?: boolean;
  wxShippingSyncStatus?: ShipmentDoc["wxShippingSyncStatus"];
}> {
  const now = params.nowUtcMs ?? Date.now();
  let ship: ShipmentDoc | null = null;
  if (params.packageId) {
    ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId));
  }
  if (!ship && params.taskId) {
    const found = await db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { kuaidi100TaskId: params.taskId },
      undefined,
      { limit: 1 },
    );
    ship = found[0] ?? null;
  }
  if (!ship && params.orderId) {
    const found = await db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { kuaidi100OrderId: params.orderId },
      undefined,
      { limit: 1 },
    );
    ship = found[0] ?? null;
  }
  if (!ship) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应的快递100发货单");
  }

  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ship.packageId);
  if (!pkg) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "未找到关联履约订单包");
  }

  if (params.state === "pickup_failed") {
    if (ship.status === "cancelled") {
      return {
        packageId: pkg._id,
        shipmentStatus: ship.status,
        packageStatus: pkg.status,
        retries: ship.pickupRetryCount,
        movedToManualHold: pkg.status === "manual_hold",
      };
    }

    const nextRetry = ship.pickupRetryCount + 1;
    if (nextRetry <= 2) {
      let claimedShip: ShipmentDoc | null = null;
      let claimed = false;
      if (ship.status === "pickup_scheduled") {
        const sTr = await transitionStatus(
          db,
          COLLECTIONS.SHIPMENTS,
          ship._id,
          SHIPMENT_STATUS_SPEC,
          "pickup_scheduled",
          "ready_to_ship",
          ship.version,
          () => ({ pickupRetryCount: nextRetry }),
          now,
        );
        claimed = sTr.moved;
        claimedShip = sTr.doc;
      } else {
        const upd = await db.atomicUpdate<ShipmentDoc>(
          COLLECTIONS.SHIPMENTS,
          ship._id,
          (cur) => cur.version === ship!.version,
          (cur) => ({ ...cur, pickupRetryCount: nextRetry, version: cur.version + 1, updatedAt: now }),
        );
        claimed = upd.updated;
        claimedShip = upd.doc;
      }
      if (claimed && params.logisticsPort) {
        const reSched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now, {
          pkg,
          ship: claimedShip ?? undefined,
        });
        const [latestShip, latestPkg] = await Promise.all([
          db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id),
          db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id),
        ]);
        return {
          packageId: pkg._id,
          shipmentStatus: latestShip?.status ?? ship.status,
          packageStatus: latestPkg?.status ?? pkg.status,
          retries: latestShip?.pickupRetryCount ?? nextRetry,
          movedToManualHold: Boolean(reSched.movedToManualHold),
        };
      }
      const latestShip = claimedShip ?? (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))!;
      return {
        packageId: pkg._id,
        shipmentStatus: latestShip.status,
        packageStatus: pkg.status,
        retries: latestShip.pickupRetryCount,
        movedToManualHold: false,
      };
    }

    // Retries exhausted (nextRetry > 2) -> atomically cancel shipment & escalate package to manual_hold
    const holdRes = await db.transaction(async (tx) => {
      let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship!._id)) ?? ship!;
      let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)) ?? pkg;
      if (curShip.status === "pickup_scheduled" || curShip.status === "ready_to_ship") {
        const sTr = await transitionStatus(
          tx,
          COLLECTIONS.SHIPMENTS,
          curShip._id,
          SHIPMENT_STATUS_SPEC,
          curShip.status,
          "cancelled",
          curShip.version,
          () => ({ pickupRetryCount: nextRetry, kuaidi100TaskId: undefined, kuaidi100OrderId: undefined }),
          now,
        );
        if (sTr.doc) curShip = sTr.doc;
      }
      let movedHold = false;
      if (curPkg.status === "ready_to_ship") {
        const pTr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          curPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "ready_to_ship",
          "manual_hold",
          curPkg.version,
          undefined,
          now,
        );
        movedHold = pTr.moved;
        if (pTr.doc) curPkg = pTr.doc;
      }
      return { latestShip: curShip, latestPkg: curPkg, movedHold };
    });
    return {
      packageId: pkg._id,
      shipmentStatus: holdRes.latestShip.status,
      packageStatus: holdRes.latestPkg.status,
      retries: nextRetry,
      movedToManualHold: holdRes.movedHold,
    };
  }

  if (params.state === "picked_up") {
    if (ship.status === "cancelled" || ship.status === "signed" || ship.status === "lost_or_damaged") {
      return {
        packageId: pkg._id,
        shipmentStatus: ship.status,
        packageStatus: pkg.status,
      };
    }

    const costFen =
      params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;

    // Atomic transaction: SHIPMENT -> in_transit + PACKAGE -> shipped + ship_fee ledger
    const pickRes = await db.transaction(async (tx) => {
      let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship!._id)) ?? ship!;
      let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)) ?? pkg;
      let shipMoved = false;

      if (curShip.status === "ready_to_ship" || curShip.status === "pickup_scheduled") {
        const sTr = await transitionStatus(
          tx,
          COLLECTIONS.SHIPMENTS,
          curShip._id,
          SHIPMENT_STATUS_SPEC,
          curShip.status,
          "in_transit",
          curShip.version,
          () => ({
            trackingNo: params.trackingNo ?? curShip.trackingNo,
            carrierCode: params.carrierCode ?? curShip.carrierCode,
            shippingCostFen: costFen,
          }),
          now,
        );
        shipMoved = sTr.moved;
        if (sTr.doc) curShip = sTr.doc;
      }

      let pkgMoved = false;
      if ((shipMoved || curShip.status === "in_transit") && curPkg.status === "ready_to_ship") {
        const pTr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          curPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "ready_to_ship",
          "shipped",
          curPkg.version,
          () => ({ shippedAt: now }),
          now,
        );
        pkgMoved = pTr.moved;
        if (pTr.doc) curPkg = pTr.doc;
      }

      if (pkgMoved && costFen && costFen > 0) {
        await postShipFeeTx(tx, curPkg, costFen, `小程序包裹 ${curPkg._id} 快递100取件运费扣减预充`, now);
      }

      return { latestShip: curShip, latestPkg: curPkg, pkgMoved };
    });

    let wxStatus = pickRes.latestShip.wxShippingSyncStatus;
    if (pickRes.pkgMoved) {
      await updateWeaverSpeedFactorOnShipped(db, pickRes.latestPkg, now);
      if (params.shippingPort && pickRes.latestPkg.channel === "mp_wechat") {
        const syncOutcome = await syncWeChatShippingInfoBestEffort(db, {
          pkg: pickRes.latestPkg,
          ship: pickRes.latestShip,
          shippingPort: params.shippingPort,
          nowUtcMs: now,
        });
        if (syncOutcome === "uploaded" || syncOutcome === "failed") {
          wxStatus = syncOutcome;
        } else {
          wxStatus = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))?.wxShippingSyncStatus;
        }
      }
    }

    return {
      packageId: pkg._id,
      shipmentStatus: pickRes.latestShip.status,
      packageStatus: pickRes.latestPkg.status,
      ...(wxStatus ? { wxShippingSyncStatus: wxStatus } : {}),
    };
  }

  if (params.state === "signed") {
    if (ship.status === "cancelled" || ship.status === "lost_or_damaged") {
      return {
        packageId: pkg._id,
        shipmentStatus: ship.status,
        packageStatus: pkg.status,
      };
    }

    const costFen =
      params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;

    // Atomic transaction: SHIPMENT (-> in_transit) -> signed + PACKAGE (-> shipped) -> signed + ship_fee + ORDERS fulfilled
    const signRes = await db.transaction(async (tx) => {
      let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship!._id)) ?? ship!;
      let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)) ?? pkg;

      if (curShip.status === "ready_to_ship" || curShip.status === "pickup_scheduled") {
        const sTr1 = await transitionStatus(
          tx,
          COLLECTIONS.SHIPMENTS,
          curShip._id,
          SHIPMENT_STATUS_SPEC,
          curShip.status,
          "in_transit",
          curShip.version,
          () => ({
            trackingNo: params.trackingNo ?? curShip.trackingNo,
            carrierCode: params.carrierCode ?? curShip.carrierCode,
            shippingCostFen: costFen,
          }),
          now,
        );
        if (sTr1.doc) curShip = sTr1.doc;
      }

      let shipSignedMoved = false;
      if (curShip.status === "in_transit") {
        const sTr2 = await transitionStatus(
          tx,
          COLLECTIONS.SHIPMENTS,
          curShip._id,
          SHIPMENT_STATUS_SPEC,
          "in_transit",
          "signed",
          curShip.version,
          () => ({
            trackingNo: params.trackingNo ?? curShip.trackingNo,
            carrierCode: params.carrierCode ?? curShip.carrierCode,
            shippingCostFen: costFen,
          }),
          now,
        );
        shipSignedMoved = sTr2.moved;
        if (sTr2.doc) curShip = sTr2.doc;
      }

      let pkgShippedMoved = false;
      if ((shipSignedMoved || curShip.status === "signed") && curPkg.status === "ready_to_ship") {
        const pTr1 = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          curPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "ready_to_ship",
          "shipped",
          curPkg.version,
          () => ({ shippedAt: now }),
          now,
        );
        pkgShippedMoved = pTr1.moved;
        if (pTr1.doc) curPkg = pTr1.doc;
      }

      let pkgSignedMoved = false;
      if (curPkg.status === "shipped") {
        const pTr2 = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          curPkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "shipped",
          "signed",
          curPkg.version,
          () => ({ signedAt: now, settleEligibleAt: now + 7 * DAY_MS }),
          now,
        );
        pkgSignedMoved = pTr2.moved;
        if (pTr2.doc) curPkg = pTr2.doc;
      }

      if ((pkgShippedMoved || pkgSignedMoved) && costFen && costFen > 0) {
        await postShipFeeTx(tx, curPkg, costFen, `小程序包裹 ${curPkg._id} 快递100签收补记运费扣减预充`, now);
      }

      if (pkgSignedMoved) {
        for (const ordId of curPkg.orderIds) {
          await tx.atomicUpdate<OrderDoc>(
            COLLECTIONS.ORDERS,
            ordId,
            (o) => o.status === "paid",
            (o) => ({ ...o, status: "fulfilled", updatedAt: now }),
          );
        }
      }

      return { latestShip: curShip, latestPkg: curPkg, pkgShippedMoved };
    });

    let wxStatus = signRes.latestShip.wxShippingSyncStatus;
    if (signRes.pkgShippedMoved) {
      await updateWeaverSpeedFactorOnShipped(db, signRes.latestPkg, now);
      if (params.shippingPort && signRes.latestPkg.channel === "mp_wechat") {
        const syncOutcome = await syncWeChatShippingInfoBestEffort(db, {
          pkg: signRes.latestPkg,
          ship: signRes.latestShip,
          shippingPort: params.shippingPort,
          nowUtcMs: now,
        });
        if (syncOutcome === "uploaded" || syncOutcome === "failed") {
          wxStatus = syncOutcome;
        } else {
          wxStatus = (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))?.wxShippingSyncStatus;
        }
      }
    }

    return {
      packageId: pkg._id,
      shipmentStatus: signRes.latestShip.status,
      packageStatus: signRes.latestPkg.status,
      ...(wxStatus ? { wxShippingSyncStatus: wxStatus } : {}),
    };
  }

  if (params.state === "settled_fee") {
    const costFen =
      params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;
    const eligibleShip = ship.status === "in_transit" || ship.status === "signed";
    let latestShip = ship;
    if (eligibleShip && costFen && costFen > 0) {
      latestShip = await db.transaction(async (tx) => {
        const upd = await tx.atomicUpdate<ShipmentDoc>(
          COLLECTIONS.SHIPMENTS,
          ship!._id,
          (cur) => cur.version === ship!.version,
          (cur) => ({
            ...cur,
            shippingCostFen: costFen,
            trackingNo: params.trackingNo ?? cur.trackingNo,
            carrierCode: params.carrierCode ?? cur.carrierCode,
            version: cur.version + 1,
            updatedAt: now,
          }),
        );
        await postShipFeeTx(tx, pkg, costFen, `小程序包裹 ${pkg._id} 快递100结算回调(status=15)运费扣减预充`, now);
        return upd.doc ?? ship!;
      });
    }
    return {
      packageId: pkg._id,
      shipmentStatus: latestShip.status,
      packageStatus: pkg.status,
    };
  }

  if (params.state === "lost") {
    let latestShip = ship;
    if (ship.status === "in_transit") {
      const sTr = await transitionStatus(
        db,
        COLLECTIONS.SHIPMENTS,
        ship._id,
        SHIPMENT_STATUS_SPEC,
        "in_transit",
        "lost_or_damaged",
        ship.version,
        undefined,
        now,
      );
      if (sTr.doc) latestShip = sTr.doc;
    }
    return {
      packageId: pkg._id,
      shipmentStatus: latestShip.status,
      packageStatus: pkg.status,
    };
  }

  // Intermediate carrier trajectory push (e.g., "in_progress", "in_transit", "delivering") -> harmless metadata refresh
  const needsTrack = Boolean(params.trackingNo && !ship.trackingNo);
  const needsCarrier = Boolean(params.carrierCode && !ship.carrierCode);
  if (ship.status !== "cancelled" && (needsTrack || needsCarrier)) {
    await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      (cur) => cur.version === ship!.version,
      (cur) => ({
        ...cur,
        trackingNo: params.trackingNo ?? cur.trackingNo,
        carrierCode: params.carrierCode ?? cur.carrierCode,
        version: cur.version + 1,
        updatedAt: now,
      }),
    );
  }
  return {
    packageId: pkg._id,
    shipmentStatus: ship.status,
    packageStatus: pkg.status,
  };
}

/**
 * 5-minute watchdog sweep for MP shipments stranded in `ready_to_ship` without a scheduled Kuaidi100 task
 * (e.g., transient Kuaidi100 HTTP timeout during weaver seal). Retries <= 2 times then escalates to `manual_hold`.
 */
export async function sweepUnscheduledMpPickups(
  db: DbAdapter,
  logisticsPort: LogisticsPort,
  nowUtcMs: number = Date.now(),
): Promise<{ retriedCount: number; scheduledCount: number; escalatedToManualHold: number }> {
  const pendingShips = await db.findWhere<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS,
    { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" },
    (s) => !s.kuaidi100TaskId,
  );
  if (pendingShips.length === 0) {
    return { retriedCount: 0, scheduledCount: 0, escalatedToManualHold: 0 };
  }

  const pkgMap = await getManyByIds<OrderPackageDoc>(
    db,
    COLLECTIONS.ORDER_PACKAGES,
    pendingShips.map((s) => s.packageId),
  );

  let retriedCount = 0;
  let scheduledCount = 0;
  let escalatedToManualHold = 0;
  for (const s of pendingShips) {
    const pkg = pkgMap.get(s.packageId);
    if (!pkg || pkg.status !== "ready_to_ship") continue;
    retriedCount++;
    const res = await scheduleMpPickupForShipment(db, s.packageId, logisticsPort, nowUtcMs, { pkg, ship: s });
    if (res.scheduled) scheduledCount++;
    if (res.movedToManualHold) escalatedToManualHold++;
  }
  return { retriedCount, scheduledCount, escalatedToManualHold };
}

/**
 * 5-minute watchdog retry sweep for `mp_wechat` shipments whose WeChat `upload_shipping_info`
 * sync previously failed or waited on trackingNo.
 */
export async function sweepPendingWeChatShippingUploads(
  db: DbAdapter,
  shippingPort?: WeChatShippingPort,
  nowUtcMs: number = Date.now(),
): Promise<{ checkedCount: number; uploadedCount: number; failedCount: number }> {
  if (!shippingPort) {
    return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };
  }
  // Uses sparse compound index idx_wxShippingSyncStatus_status (0 historical signed shipments scanned!)
  const candidates = await db.findWhere<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS,
    {
      wxShippingSyncStatus: { $in: ["pending", "failed"] },
      status: { $in: ["in_transit", "signed"] },
    },
    (s) => Boolean(s.trackingNo),
  );
  if (candidates.length === 0) {
    return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };
  }

  const pkgMap = await getManyByIds<OrderPackageDoc>(
    db,
    COLLECTIONS.ORDER_PACKAGES,
    candidates.map((s) => s.packageId),
  );

  let checkedCount = 0;
  let uploadedCount = 0;
  let failedCount = 0;
  for (const s of candidates) {
    const pkg = pkgMap.get(s.packageId);
    if (!pkg || pkg.channel !== "mp_wechat") continue;
    checkedCount++;
    const res = await syncWeChatShippingInfoBestEffort(db, {
      pkg,
      ship: s,
      shippingPort,
      nowUtcMs,
    });
    if (res === "uploaded") uploadedCount++;
    else if (res === "failed") failedCount++;
  }
  return { checkedCount, uploadedCount, failedCount };
}

/**
 * Daily 02:00 sweep: transitions packages signed >= 7 days ago to `settled_ready`
 * and posts separated craft labor + BOM material ledger entries.
 */
export async function sweepSettleEligiblePackages(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{
  settledReadyCount: number;
  failedCount: number;
  failedPackages: Array<{ packageId: string; error: string }>;
}> {
  const due = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    status: "signed",
    settleEligibleAt: { $lte: nowUtcMs },
  });
  const eligible = due.filter((p) => Boolean(p.assignedWeaverId));
  if (eligible.length === 0) {
    return { settledReadyCount: 0, failedCount: 0, failedPackages: [] };
  }

  // Batch-preload all shipments & rejected QC reviews upfront (collapses 2N sequential queries to 2!)
  const eligiblePkgIds = eligible.map((p) => p._id);
  const [shipMap, rejectedReviews] = await Promise.all([
    getManyByIds<ShipmentDoc>(
      db,
      COLLECTIONS.SHIPMENTS,
      eligiblePkgIds.map((id) => shipmentId(id)),
    ),
    findWhereChunked<PhotoReviewDoc>(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", eligiblePkgIds, {
      scene: "shipment_qc",
      status: "rejected",
    }),
  ]);
  const reworkedPkgIds = new Set(rejectedReviews.map((r) => r.targetId));

  let settledReadyCount = 0;
  const failedPackages: Array<{ packageId: string; error: string }> = [];
  for (const pkg of eligible) {
    let craftTotal = ZERO_FEN;
    let yarnAccrualTotal = ZERO_FEN;
    for (const item of pkg.itemsSnapshot) {
      craftTotal = addFen(craftTotal, mulFen(item.craftFeeFen, item.qty));
      yarnAccrualTotal = addFen(yarnAccrualTotal, mulFen(item.yarnPoolAccrualFen, item.qty));
    }

    const shipDoc = shipMap.get(shipmentId(pkg._id));
    let selfShipReimb = ZERO_FEN;
    if (shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen) {
      selfShipReimb = shipDoc.selfShipReimbFen;
    }
    const hadRework = reworkedPkgIds.has(pkg._id);

    // Per-package error isolation + atomic rollback: one bad package rolls back cleanly without starving others!
    try {
      const moved = await db.transaction(async (tx) => {
        const tr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "signed",
          "settled_ready",
          pkg.version,
          undefined,
          nowUtcMs,
        );
        if (!tr.moved) return false;

        await accrueSettledPackage(tx, {
          packageId: pkg._id,
          weaverId: pkg.assignedWeaverId!,
          ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
          craftFeeFen: craftTotal,
          weaverShipShareFen: ZERO_FEN,
          yarnPoolAccrualFen: yarnAccrualTotal,
          selfShipReimbFen: selfShipReimb,
          nowUtcMs,
        });

        // Zero-rework completed package awards +1 creditScore (reaching 120 unlocks reviewMode='skip')
        if (!hadRework) {
          await tx.atomicUpdate<UserDoc>(
            COLLECTIONS.USERS,
            pkg.assignedWeaverId!,
            () => true,
            (u) => ({ ...u, creditScore: u.creditScore + 1, updatedAt: nowUtcMs }),
          );
        }
        return true;
      });

      if (moved) settledReadyCount++;
    } catch (err: unknown) {
      failedPackages.push({
        packageId: pkg._id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { settledReadyCount, failedCount: failedPackages.length, failedPackages };
}

/**
 * Plan 1 zero-downtime fallback (`docs/06` §1.5 & `docs/07` §3.3 #15):
 * Weaver scans the courier's on-site printed waybill barcode to bind `trackingNo` back to `shipments`
 * as `pickup_scheduled` (recording `labelVerifiedAt`) without prematurely transitioning `orderPackages`
 * to `shipped` before real pickup confirmation.
 */
export async function weaverReportTrackingNo(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    trackingNo: string;
    carrierCode?: string;
    nowUtcMs?: number;
  },
): Promise<{ shipment: ShipmentDoc; labelVerifiedAt: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanTrack = String(params.trackingNo ?? "").trim();
  if (cleanTrack.length < 6 || cleanTrack.length > 40) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递单号格式非法（长度须为 6-40 位）");
  }
  const cleanCarrier = params.carrierCode?.trim() || undefined;

  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹运单号");
  }
  if (pkg.status !== "ready_to_ship") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许上报面单号`);
  }

  const sId = shipmentId(pkg._id);
  const ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
  if (!ship) {
    const fresh: ShipmentDoc = {
      _id: sId,
      packageId: pkg._id,
      fulfillMode: pkg.channel === "douyin_online" ? "douyin_online" : "kuaidi100_pickup",
      trackingNo: cleanTrack,
      carrierCode: cleanCarrier,
      labelVerifiedAt: now,
      pickupRetryCount: 0,
      status: "pickup_scheduled",
      version: 1,
      updatedAt: now,
    };
    await db.insert(COLLECTIONS.SHIPMENTS, fresh);
    return { shipment: fresh, labelVerifiedAt: now };
  }

  if (ship.status === "ready_to_ship") {
    const tr = await transitionStatus(
      db,
      COLLECTIONS.SHIPMENTS,
      ship._id,
      SHIPMENT_STATUS_SPEC,
      "ready_to_ship",
      "pickup_scheduled",
      ship.version,
      () => ({
        trackingNo: cleanTrack,
        carrierCode: cleanCarrier ?? ship.carrierCode,
        labelVerifiedAt: now,
      }),
      now,
    );
    if (!tr.moved || !tr.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "面单号绑定状态冲突，请重试");
    }
    return { shipment: tr.doc, labelVerifiedAt: now };
  }

  if (ship.status === "pickup_scheduled") {
    if (ship.trackingNo && ship.trackingNo !== cleanTrack) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `扫到的面单号 ${cleanTrack} 与系统已绑定单号 ${ship.trackingNo} 不一致，请停手核对防贴错！`,
      );
    }
    const upd = await db.atomicUpdate<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      ship._id,
      (s) => s.version === ship.version,
      (s) => ({
        ...s,
        trackingNo: s.trackingNo ?? cleanTrack,
        carrierCode: cleanCarrier ?? s.carrierCode,
        labelVerifiedAt: now,
        version: s.version + 1,
        updatedAt: now,
      }),
    );
    if (!upd.updated || !upd.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "面单核验写入冲突，请重试");
    }
    return { shipment: upd.doc, labelVerifiedAt: now };
  }

  throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前运单状态 ${ship.status} 无需重复上报单号`);
}

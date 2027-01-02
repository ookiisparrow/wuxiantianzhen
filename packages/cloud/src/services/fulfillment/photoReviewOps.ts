import {
  COLLECTIONS, AppError, ERROR_CODES, REVIEW_REJECT_PART_TAGS, addAwakeHoursCst, asPackageId, asPhotoReviewId, asReviewerAccountId, formatCstYmd,
  type OrderPackageDoc, type PackageId, type PhotoReviewDoc, type RecruitFunnelId, type ReviewDecisionDoc, type ReviewerAccountDoc,
  type ReviewVerdict, type StyleDoc, type UserDoc, type UserId,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { runBounded } from "../../kit/concurrency.ts";
import { hashReviewerPassword, sanitizeReviewerForClient, verifyReviewerPasswordAsync, type ClientSafeReviewerDoc } from "../../kit/crypto.ts";
import { getManyByIds, isRetryableTxConflictError, type DbAdapter, type DbReadWrite } from "../../kit/db.ts";
import { applyFunnelReviewOutcomeTx, approveFunnelReviewTx } from "../../kit/funnelTransition.ts";
import { newReviewId, recruitFunnelId, reviewDecisionId, reviewerAccountId } from "../../kit/ids.ts";
import { casPatchDoc, closeOpenQcReviewsTx, formatPackageItemsSummary, hasActiveAftersaleFreeze, isCancelledNonKeptStockPkg, isKeptStockQcPkg, mustCasPatchDoc } from "../../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../../kit/queue.ts";
import { BatchSystemicFaultTracker, runQuarantinedEntityStep } from "../../kit/resilience.ts";
import { applyQcOutcomeToWeaverUser } from "../../kit/speed.ts";
import { mustTransitionDoc, transitionPhotoReviewTx } from "../../kit/transition.ts";
import type { NotificationPort } from "../../ports/index.ts";
import { finalizeKeptStockQcApprovalTx } from "./keptStock.ts";

export const MIN_REVIEWER_DWELL_MS = 2000;
const REVIEWER_USERNAME_RE = /^[a-z0-9_-]{3,32}$/;
const ALLOWED_REVIEW_VERDICTS: ReadonlySet<string> = new Set<ReviewVerdict>(["exquisite", "pass", "reject"]);
const ALLOWED_REJECT_PART_TAGS: ReadonlySet<string> = new Set<string>(REVIEW_REJECT_PART_TAGS);
const BATCH_CONCURRENCY = 16;

export type BlindPendingReviewItem = Pick<
  PhotoReviewDoc,
  "_id" | "scene" | "skuCode" | "itemsSummary" | "customEmbroideryText" | "photoSlots" | "photoFileIds" | "createdAt" | "slaDeadlineAt"
> & { skuName?: string };

export function buildShipmentPhotoReviewDoc(opts: {
  pkg: OrderPackageDoc; weaverId: UserId; photoSlots: { frontOnScaleCard: string; sidePlumpness: string };
  imageHashes: string[]; canSkipReview: boolean; duplicateFlag: boolean; reviewSlaHours?: number; now: number;
}): PhotoReviewDoc {
  const { pkg, weaverId, photoSlots, imageHashes, canSkipReview, duplicateFlag, now } = opts;
  const customEmbroideryText = pkg.itemsSnapshot.map((i) => i.customSpec?.text?.trim()).filter(Boolean).join(" / ") || undefined;
  const itemsSummary = formatPackageItemsSummary(pkg);
  const slaH = typeof opts.reviewSlaHours === "number" && Number.isSafeInteger(opts.reviewSlaHours) && opts.reviewSlaHours >= 1 && opts.reviewSlaHours <= 12 ? opts.reviewSlaHours : 2;
  const base = {
    _id: newReviewId(), scene: "shipment_qc" as const, targetId: pkg._id, weaverId, skuCode: pkg.itemsSnapshot[0]?.skuCode,
    ...(itemsSummary ? { itemsSummary } : {}), ...(customEmbroideryText ? { customEmbroideryText } : {}),
    photoSlots: { frontOnScaleCard: photoSlots.frontOnScaleCard, sidePlumpness: photoSlots.sidePlumpness },
    photoFileIds: [photoSlots.frontOnScaleCard, photoSlots.sidePlumpness], imageHashes, isCalibrationSample: false, voteCount: 0, version: 1, createdAt: now,
  };
  return canSkipReview && !duplicateFlag
    ? { ...base, duplicateFlag: false, requiredVotes: 0, slaDeadlineAt: now, status: "archived_skip", finalDecisionBy: "system_skip_archive", decidedAt: now }
    : { ...base, duplicateFlag, requiredVotes: 1, slaDeadlineAt: addAwakeHoursCst(now, slaH), status: duplicateFlag ? "needs_admin" : "pending" };
}

export async function approveFunnelPortfolioReviews(db: DbAdapter, opts: { userId: string; adminSub: string; now: number }): Promise<{ approvedCount: number; funnelId: RecruitFunnelId }> {
  const funnelId = recruitFunnelId(opts.userId);
  const reviews = await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "funnel_portfolio", targetId: funnelId }, (r) => r.status === "pending" || r.status === "needs_admin");
  let approvedCount = 0;
  for (const rev of reviews) {
    if (await db.transaction((tx) => approveFunnelReviewTx(tx, rev._id, opts.adminSub, opts.now, { applyOutcome: true }))) approvedCount++;
  }
  return { approvedCount, funnelId };
}

const isSelfReview = (reviewer: ReviewerAccountDoc, targetWeaverId: string | undefined, callerWeaverUserId?: string): boolean =>
  Boolean(targetWeaverId && ((callerWeaverUserId && targetWeaverId === callerWeaverUserId) || (reviewer.boundUserId && targetWeaverId === reviewer.boundUserId)));

const assertReviewerSessionActive = (reviewer: ReviewerAccountDoc | null, targetWeaverId?: string, callerWeaverUserId?: string, tokenVersion?: number): ReviewerAccountDoc => {
  if (!reviewer || reviewer.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号无效或已停用");
  if (tokenVersion !== undefined && reviewer.tokenVersion !== undefined && reviewer.tokenVersion !== tokenVersion) throw new AppError(ERROR_CODES.FORBIDDEN, "登录状态已失效，请重新登录");
  if (isSelfReview(reviewer, targetWeaverId, callerWeaverUserId)) throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  return reviewer;
};

const loadActiveReviewer = async (db: DbAdapter, reviewerId: string, tokenVersion?: number): Promise<ReviewerAccountDoc> =>
  assertReviewerSessionActive(await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, asReviewerAccountId(reviewerId)), undefined, undefined, tokenVersion);

async function loadPendingReviewForReviewer(
  db: DbAdapter, p: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; distinguishNotFound?: boolean },
) {
  const [reviewer, rev] = await Promise.all([
    loadActiveReviewer(db, p.reviewerId, p.tokenVersion),
    db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(p.reviewId)),
  ]);
  if (!rev) throw new AppError(p.distinguishNotFound ? ERROR_CODES.NOT_FOUND : ERROR_CODES.CAS_CONFLICT, p.distinguishNotFound ? "Review not found" : "Review is no longer pending");
  if (rev.status !== "pending") throw new AppError(ERROR_CODES.CAS_CONFLICT, p.distinguishNotFound ? "该审核单已处理" : "Review is no longer pending");
  assertReviewerSessionActive(reviewer, rev.weaverId, p.callerWeaverUserId, p.tokenVersion);
  return { reviewer, rev };
}

const buildReviewerStats = (r: ReviewerAccountDoc, nowUtcMs: number) => ({
  todayDone: r.todayDate === formatCstYmd(nowUtcMs) ? r.todayCount : 0,
  totalDone: r.totalCount, exquisiteCount: r.exquisiteCount, passCount: r.passCount, rejectCount: r.rejectCount,
});

export async function upsertReviewerAccount(
  db: DbAdapter, params: { username: string; displayName: string; password?: string; status?: "active" | "disabled"; boundUserId?: string; nowUtcMs?: number },
): Promise<ClientSafeReviewerDoc> {
  const username = String(params.username ?? "").trim().toLowerCase(), displayName = String(params.displayName ?? "").trim();
  if (!REVIEWER_USERNAME_RE.test(username)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员账号须为 3–32 位小写字母、数字、下划线或短横线");
  if (!displayName) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员显示名称不能为空");
  if (params.status !== undefined && params.status !== "active" && params.status !== "disabled") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核员状态须为 active 或 disabled");
  const now = params.nowUtcMs ?? Date.now(), id = reviewerAccountId(username), existing = await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, id);
  if (!existing && !params.password) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "新建审核员账号须设置至少 6 位密码");
  const nextPasswordHash = params.password !== undefined ? hashReviewerPassword(params.password) : undefined;
  const hasBoundOverride = params.boundUserId !== undefined, nextBoundUserId = hasBoundOverride ? params.boundUserId!.trim() || undefined : undefined;
  if (!existing) {
    const freshDoc: ReviewerAccountDoc = {
      _id: id, username, displayName, passwordHash: nextPasswordHash!, status: params.status ?? "active", tokenVersion: 1,
      boundUserId: nextBoundUserId, todayCount: 0, todayDate: "", totalCount: 0, exquisiteCount: 0, passCount: 0, rejectCount: 0, createdAt: now, updatedAt: now,
    };
    if ((await db.insert(COLLECTIONS.REVIEWERS, freshDoc)).inserted) return sanitizeReviewerForClient(freshDoc);
  }
  const bumpToken = nextPasswordHash !== undefined || params.status === "disabled";
  const upd = await db.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, id, () => true, (cur) => ({
    ...cur, username, displayName, passwordHash: nextPasswordHash ?? cur.passwordHash, status: params.status ?? cur.status,
    tokenVersion: bumpToken ? (cur.tokenVersion ?? 0) + 1 : (cur.tokenVersion ?? 1), boundUserId: hasBoundOverride ? nextBoundUserId : cur.boundUserId, updatedAt: now,
  }));
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "审核员账号并发更新失败");
  return sanitizeReviewerForClient(upd.doc);
}

export async function authenticateReviewerAccount(db: DbAdapter, params: { username: string; password: string }): Promise<ReviewerAccountDoc> {
  const username = String(params.username ?? "").trim().toLowerCase();
  const doc = username ? await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerAccountId(username)) : null;
  if (!doc || !(await verifyReviewerPasswordAsync(params.password, doc.passwordHash))) throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号或密码错误");
  if (doc.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "该审核账号已停用");
  return doc;
}

export async function listPendingReviewsForReviewer(
  db: DbAdapter, params: { reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; nowUtcMs?: number },
) {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, allPending] = await Promise.all([
    loadActiveReviewer(db, params.reviewerId, params.tokenVersion),
    db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending" }),
  ]);
  const eligible = allPending.filter((rev) => !isSelfReview(reviewer, rev.weaverId, params.callerWeaverUserId)).sort((a, b) => a.createdAt - b.createdAt);
  const missingSummaryPkgIds = eligible.filter((r) => r.scene === "shipment_qc" && !r.itemsSummary).map((r) => asPackageId(String(r.targetId)));
  const [styleMap, pkgMap] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, eligible.flatMap((r) => (r.skuCode ? [r.skuCode] : []))),
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, missingSummaryPkgIds),
  ]);
  const pendingReviews: BlindPendingReviewItem[] = eligible.map((rev) => {
    const pkg = rev.scene === "shipment_qc" && !rev.itemsSummary ? pkgMap.get(rev.targetId) : undefined;
    const itemsSummary = rev.itemsSummary ?? (pkg ? formatPackageItemsSummary(pkg) : undefined);
    return {
      _id: rev._id, scene: rev.scene, skuCode: rev.skuCode, skuName: rev.skuCode ? styleMap.get(rev.skuCode)?.name : undefined,
      ...(itemsSummary ? { itemsSummary } : {}), customEmbroideryText: rev.customEmbroideryText, photoSlots: rev.photoSlots, photoFileIds: rev.photoFileIds, createdAt: rev.createdAt, slaDeadlineAt: rev.slaDeadlineAt,
    };
  });
  return { reviewer: sanitizeReviewerForClient(reviewer), stats: { pendingCount: pendingReviews.length, ...buildReviewerStats(reviewer, now) }, pendingReviews };
}

export async function getBlindReviewCardForReviewer(
  db: DbAdapter, params: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number },
) {
  const { rev } = await loadPendingReviewForReviewer(db, { ...params, distinguishNotFound: true });
  const [style, pkg] = await Promise.all([
    rev.skuCode ? db.get<StyleDoc>(COLLECTIONS.STYLES, rev.skuCode) : Promise.resolve(null),
    !rev.itemsSummary && rev.scene === "shipment_qc" ? db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(String(rev.targetId))) : Promise.resolve(null),
  ]);
  const itemsSummary = rev.itemsSummary ?? (pkg ? formatPackageItemsSummary(pkg) : undefined);
  const { weaverId: _w, finalDecisionBy: _d, exifMeta: _e, ...safeCard } = rev;
  return {
    ...safeCard, ...(itemsSummary ? { itemsSummary } : {}),
    targetId: rev.scene === "funnel_portfolio" || rev.scene === "funnel_trial" ? ("funnel_redacted" as const) : rev.targetId,
    skuName: style?.name,
  };
}

interface ReviewOutcome {
  compactWeaverId?: string;
  isKeptStock: boolean;
}

async function dispatchReviewOutcomeTx(
  tx: DbReadWrite, rev: PhotoReviewDoc, approved: boolean, rejectReason: string | undefined, now: number, blockCancelled: boolean,
): Promise<ReviewOutcome> {
  if (rev.scene === "shipment_qc") {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(String(rev.targetId)));
    if (isKeptStockQcPkg(pkg)) {
      if (approved) {
        await finalizeKeptStockQcApprovalTx(tx, pkg!, now, undefined, rev._id);
      } else if (!pkg!.pendingStockQcReviewId || pkg!.pendingStockQcReviewId === rev._id) {
        await mustCasPatchDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkg!,
          { pendingStockQcReviewId: undefined },
          now,
          "入库审核状态并发变更，请重试",
          (cur) => isKeptStockQcPkg(cur) && cur.pendingStockQcReviewId === pkg!.pendingStockQcReviewId,
        );
      }
      return { isKeptStock: true };
    }
    if (isCancelledNonKeptStockPkg(pkg)) {
      if (blockCancelled) throw new AppError(ERROR_CODES.CAS_CONFLICT, "关联订单包已取消，该审照单不可继续提交审核");
      return { isKeptStock: false };
    }
    if (!pkg || pkg.status !== "photo_review") return { isKeptStock: false };
    const rejectPatch = { queueSeq: hasActiveAftersaleFreeze(pkg) ? undefined : 0, stallPromptedAt: undefined, lastProgressAt: now };
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, approved ? "awaiting_seal" : "making", approved ? { lastProgressAt: now } : rejectPatch, now, "包裹状态并发变更，请重试审核提交");
    if (pkg.assignedWeaverId) {
      const uUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => applyQcOutcomeToWeaverUser(u, approved, now));
      if (!uUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "dispatchReviewOutcomeTx.weaverMissing", weaverId: pkg.assignedWeaverId }));
    }
    return { compactWeaverId: !approved && pkg.assignedWeaverId ? pkg.assignedWeaverId : undefined, isKeptStock: false };
  }
  if (rev.scene === "funnel_portfolio" || rev.scene === "funnel_trial") await applyFunnelReviewOutcomeTx(tx, rev, { approved, rejectReason, now });
  return { isKeptStock: false };
}

async function runReviewPostEffects(
  db: DbAdapter, notifyPort: NotificationPort | undefined, rev: PhotoReviewDoc, approved: boolean, rejectReason: string | undefined, outcome: ReviewOutcome, now: number,
): Promise<void> {
  if (outcome.compactWeaverId) await compactWeaverQueue(db, outcome.compactWeaverId, now);
  if (!notifyPort || rev.scene !== "shipment_qc" || !rev.weaverId) return;
  const templateId = String(process.env.WXTZ_WX_TMPL_QC_RESULT ?? "").trim();
  if (!templateId) return;
  try {
    const openid = (await db.get<UserDoc>(COLLECTIONS.USERS, rev.weaverId))?.weaverOpenid?.trim();
    if (!openid) return;
    const encodedTargetId = encodeURIComponent(rev.targetId);
    const msg = outcome.isKeptStock
      ? approved
        ? {
            page: "pages/work/index",
            thing1: "成品审核已通过，已入成品库",
            thing2: "后续有同款新单将优先直接复用",
          }
        : {
            page: `pages/submit/index?packageId=${encodedTargetId}&status=cancelled_made&step=photo_wait`,
            thing1: "留存成品需调整重拍",
            thing2: (rejectReason || "请按审核意见调整重拍").slice(0, 20),
          }
      : approved
        ? {
            page: `pages/submit/index?packageId=${encodedTargetId}`,
            thing1: "成品审核已通过，请装袋封签",
            thing2: "请尽快贴袋码封袋寄出",
          }
        : {
            page: `pages/work/index?packageId=${encodedTargetId}`,
            thing1: "成品需微调返工",
            thing2: (rejectReason || "请按审核意见调整").slice(0, 20),
          };
    await notifyPort.sendMiniProgramSubscribe({
      app: "mp-weaver", openid, templateId,
      page: msg.page,
      data: {
        thing1: { value: msg.thing1 },
        thing2: { value: msg.thing2 },
      },
    });
  } catch (err) {
    console.warn("[fulfillment] subscribe notification failed:", err);
  }
}

export async function submitReviewerDecision(
  db: DbAdapter, params: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; verdict: ReviewVerdict; partTags?: string[]; dwellMs: number; notifyPort?: NotificationPort; nowUtcMs?: number },
): Promise<{ reviewStatus: PhotoReviewDoc["status"]; verdict: ReviewVerdict; decisionId: string }> {
  if (!Number.isFinite(params.dwellMs) || params.dwellMs < MIN_REVIEWER_DWELL_MS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请先查看正侧两张成品图（约 2 秒）后再提交");
  if (!ALLOWED_REVIEW_VERDICTS.has(params.verdict)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "审核结论须为 exquisite、pass 或 reject");
  let validTags: string[] = [];
  if (params.verdict === "reject") {
    if (!Array.isArray(params.partTags) || params.partTags.length === 0 || !params.partTags.every((t) => typeof t === "string" && ALLOWED_REJECT_PART_TAGS.has(t))) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退回返工请至少勾选 1 项问题部位");
    validTags = [...new Set(params.partTags)];
  }
  const now = params.nowUtcMs ?? Date.now(), { reviewer, rev } = await loadPendingReviewForReviewer(db, params);
  const decisionId = reviewDecisionId(rev._id, reviewer._id), approved = params.verdict !== "reject";
  const nextStatus: PhotoReviewDoc["status"] = approved ? "approved" : "rejected";
  const rejectReason = approved ? undefined : validTags.join("、"), todayYmd = formatCstYmd(now);
  const outcome = await db.transaction(async (tx) => {
    await transitionPhotoReviewTx(tx, rev, nextStatus, {
      voteCount: 1, verdict: params.verdict, rejectPartTags: approved ? undefined : validTags, rejectReason, finalDecisionBy: reviewer._id, decidedAt: now,
    }, now, "该审照单已被其他审核员处理");
    if (!(await tx.insert<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, {
      _id: decisionId, reviewId: rev._id, reviewerId: reviewer._id, reviewerName: reviewer.displayName, skuCode: rev.skuCode, verdict: params.verdict, partTags: validTags, dwellMs: params.dwellMs, createdAt: now,
    })).inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单已被该审核员处理");
    const revUpd = await tx.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewer._id, () => true, (cur) => {
      assertReviewerSessionActive(cur, rev.weaverId, params.callerWeaverUserId, params.tokenVersion);
      return {
        ...cur, todayDate: todayYmd, todayCount: (cur.todayDate === todayYmd ? cur.todayCount : 0) + 1, totalCount: cur.totalCount + 1,
        exquisiteCount: cur.exquisiteCount + (params.verdict === "exquisite" ? 1 : 0), passCount: cur.passCount + (params.verdict === "pass" ? 1 : 0), rejectCount: cur.rejectCount + (params.verdict === "reject" ? 1 : 0), updatedAt: now,
      };
    });
    if (!revUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `审核员账号不存在：${reviewer._id}`);
    return dispatchReviewOutcomeTx(tx, rev, approved, rejectReason, now, true);
  });
  await runReviewPostEffects(db, params.notifyPort, rev, approved, rejectReason, outcome, now);
  return { reviewStatus: nextStatus, verdict: params.verdict, decisionId };
}

export async function listReviewerHistory(db: DbAdapter, params: { reviewerId: string; tokenVersion?: number; limit?: number; nowUtcMs?: number }) {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, decisions] = await Promise.all([
    loadActiveReviewer(db, params.reviewerId, params.tokenVersion),
    db.findWhere<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, { reviewerId: params.reviewerId }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100) }),
  ]);
  return { reviewer: sanitizeReviewerForClient(reviewer), stats: buildReviewerStats(reviewer, now), decisions };
}

export async function sweepPhotoReviewSla(
  db: DbAdapter, nowUtcMs: number = Date.now(),
): Promise<{ autoApproved: number; escalatedToAdmin: number; autoClosedCancelled?: number }> {
  const overdue = await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending", slaDeadlineAt: { $lte: nowUtcMs } });
  if (overdue.length === 0) return { autoApproved: 0, escalatedToAdmin: 0, autoClosedCancelled: 0 };
  const validPkgIds: PackageId[] = [];
  const invalidTargetReviewIds = new Set<string>();
  for (const r of overdue) {
    if (r.scene !== "shipment_qc") continue;
    try { validPkgIds.push(asPackageId(String(r.targetId))); }
    catch (err: unknown) {
      invalidTargetReviewIds.add(r._id);
      console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sweepPhotoReviewSla.invalidTargetId", reviewId: r._id, targetId: r.targetId, message: err instanceof Error ? err.message : String(err) }));
    }
  }
  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, validPkgIds);
  let escalatedToAdmin = 0, autoClosedCancelled = 0;
  const faultTracker = new BatchSystemicFaultTracker();
  await runBounded(overdue, BATCH_CONCURRENCY, async (rev) => {
    const isInvalidTarget = invalidTargetReviewIds.has(rev._id);
    const isCancelledCandidate = !isInvalidTarget && rev.scene === "shipment_qc" && isCancelledNonKeptStockPkg(pkgMap.get(rev.targetId));
    if (!isInvalidTarget && !isCancelledCandidate && rev.slaAlertedAt) return;
    const step = await runQuarantinedEntityStep({
      db, service: "fulfillment_qc", operation: "sweep_photo_review_sla", entityId: rev._id,
      ...(rev.scene === "shipment_qc" ? { packageId: rev.targetId } : {}), nowUtcMs, tracker: faultTracker,
    }, async () => {
      try {
        if (isInvalidTarget) {
          asPackageId(String(rev.targetId));
          return { kind: "none" as const };
        }
        if (isCancelledCandidate) {
          const closed = await db.transaction((tx) =>
            closeOpenQcReviewsTx(tx, [rev._id], { decidedBy: "system_pkg_cancelled", rejectReason: "关联订单包已取消", nowUtcMs, expectedTargetId: rev.targetId, requireCancelledPending: true }),
          );
          return { kind: "closed" as const, closed };
        }
        return await db.transaction(async (tx) => {
          if (rev.scene === "shipment_qc") {
            const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(String(rev.targetId)));
            if (isCancelledNonKeptStockPkg(freshPkg)) {
              const closed = await closeOpenQcReviewsTx(tx, [rev._id], { decidedBy: "system_pkg_cancelled", rejectReason: "关联订单包已取消", nowUtcMs, expectedTargetId: rev.targetId, requireCancelledPending: true });
              return { kind: "closed" as const, closed };
            }
          }
          const upd = await casPatchDoc(tx, COLLECTIONS.PHOTO_REVIEWS, rev, { slaAlertedAt: nowUtcMs }, nowUtcMs, (cur) => cur.status === "pending" && !cur.slaAlertedAt);
          if (!upd.updated) return { kind: "none" as const };
          await ensureIdempotentAlertTicket(tx, {
            _id: `tkt_qc_sla_${rev._id}`, userId: rev.weaverId || "admin", role: "weaver", type: "order_issue", relatedId: rev.targetId, nowUtcMs, alertSeverity: "critical",
            content: `审照单 ${rev._id}（目标 ${rev.targetId}，场景 ${rev.scene}）超过审核 SLA 未完成，已强告警运营并保留审核员队列开放，请尽快跟进`,
          });
          await emitAdminSystemAlert(tx, {
            alertId: `alert_qc_sla_${rev._id}`, scene: "photo_review_sla_escalated", nowUtcMs,
            payload: { reviewId: rev._id, targetId: rev.targetId, scene: rev.scene, weaverId: rev.weaverId },
          });
          return { kind: "escalated" as const };
        });
      } catch (err: unknown) {
        if (isRetryableTxConflictError(err)) throw new AppError(ERROR_CODES.CAS_CONFLICT, "审照单 SLA 巡检事务并发冲突");
        throw err;
      }
    });
    if (step.status !== "ok") return;
    if (step.value.kind === "closed") autoClosedCancelled += step.value.closed;
    else if (step.value.kind === "escalated") escalatedToAdmin++;
  });
  return { autoApproved: 0, escalatedToAdmin, autoClosedCancelled };
}

export async function adminArbitratePhotoReview(
  db: DbAdapter, params: { reviewId: string; adminUserId: string; approve: boolean; rejectPartTags?: string[]; rejectReason?: string; notifyPort?: NotificationPort; nowUtcMs?: number },
): Promise<{ reviewStatus: PhotoReviewDoc["status"] }> {
  const now = params.nowUtcMs ?? Date.now(), rev = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, asPhotoReviewId(params.reviewId));
  if (!rev || (rev.status !== "needs_admin" && rev.status !== "pending")) throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单不在待审/待仲裁状态");
  const nextStatus: PhotoReviewDoc["status"] = params.approve ? "approved" : "rejected";
  const cleanRejectTags = !params.approve && Array.isArray(params.rejectPartTags) ? [...new Set(params.rejectPartTags.map((t) => String(t ?? "").trim()).filter(Boolean))] : undefined;
  const cleanRejectReason = !params.approve ? params.rejectReason?.trim() || (cleanRejectTags?.length ? cleanRejectTags.join("、") : undefined) : undefined;
  if (!params.approve && !cleanRejectReason) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退回重拍须填写具体原因或勾选问题部位");
  const outcome = await db.transaction(async (tx) => {
    await transitionPhotoReviewTx(tx, rev, nextStatus, {
      finalDecisionBy: params.adminUserId, decidedAt: now, ...(cleanRejectTags?.length ? { rejectPartTags: cleanRejectTags } : {}), ...(cleanRejectReason ? { rejectReason: cleanRejectReason } : {}),
    }, now, "该审照单已被其他运营人员仲裁");
    return dispatchReviewOutcomeTx(tx, rev, params.approve, cleanRejectReason, now, params.approve);
  });
  await runReviewPostEffects(db, params.notifyPort, rev, params.approve, cleanRejectReason, outcome, now);
  return { reviewStatus: nextStatus };
}

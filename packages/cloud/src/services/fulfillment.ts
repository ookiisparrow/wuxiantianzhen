import crypto from "node:crypto";
import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, PACKAGE_STATUS_GROUPS, AppError, ERROR_CODES, LEDGER_ACCOUNT_CODES, REVIEW_REJECT_PART_TAGS, ZERO_FEN, addAwakeHoursCst, asNonNegativeFen,
  classifyGatewayError, computeDoudianPickupSchedule, formatCstYmd, inferCarrierCodeFromTrackingNo, normalizeCarrierCode, type AddressDoc, type Fen, type BagStickerDoc, type LedgerEntryDoc,
  type OrderDoc, type OrderPackageDoc, type PaymentDoc, type PhotoReviewDoc, type RecruitFunnelDoc, type RefundDoc,
  type ReviewDecisionDoc, type ReviewerAccountDoc, type ReviewVerdict, type ShipmentDoc, type StyleDoc, type UserDoc
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBounded, runBoundedSettled } from "../kit/concurrency.ts";
import { hashReviewerPassword, sanitizeReviewerForClient, verifyReviewerPasswordAsync, type ClientSafeReviewerDoc } from "../kit/crypto.ts";
import { findFirst, findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite } from "../kit/db.ts";
import { applyFunnelReviewOutcomeTx } from "../kit/funnelTransition.ts";
import { bagStickerId, newReviewId, paymentId, reviewDecisionId, reviewerAccountId, shipmentId } from "../kit/ids.ts";
import { accrueSettledPackage, accrueYarnOnShippedTx, syncShipFeeLedgerTx } from "../kit/ledger.ts";
import {
  advanceShipmentToSignedTx, casPatchDoc, escalateAftersaleOnLogisticsAdvance, hasActiveAftersaleFreeze,
  markPackageOrdersFulfilledTx, mustCasPatchDoc, sumPackageCraftAndYarn
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { recordDeadLetter } from "../kit/resilience.ts";
import { updateWeaverSpeedFactorOnShipped } from "../kit/speed.ts";
import { isRestockablePackageItem, restockFilteredItemsTx, reverseCancelledPackageWeaverStock } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import type { LogisticsPort, NotificationPort, WeChatShippingPort } from "../ports/index.ts";
import { finalizeKeptStockQcApprovalTx, submitKeptStockQcWork } from "./fulfillment/keptStock.ts";

export const MIN_REVIEWER_DWELL_MS = 2000;
const REVIEWER_USERNAME_RE = /^[a-z0-9_-]{3,32}$/;
const ALLOWED_REVIEW_VERDICTS: ReadonlySet<string> = new Set<ReviewVerdict>(["exquisite", "pass", "reject"]);
const ALLOWED_REJECT_PART_TAGS: ReadonlySet<string> = new Set<string>(REVIEW_REJECT_PART_TAGS);
const BATCH_CONCURRENCY = 16, PICKUP_SCHEDULING_LOCK_TTL_MS = 60_000, MAX_AMBIGUOUS_PICKUP_RETRIES = 5, MAX_WX_SHIPPING_RETRIES = 5, MAX_WX_SHIPPING_SWEEP_BATCH = 30, WX_SHIPPING_UNRESOLVED_ALERT_MS = 2 * HOUR_MS, DEFAULT_SETTLE_SWEEP_LIMIT = 500, MAX_WEAVER_CREDIT_SCORE = 130;
const PLACEHOLDER_CARRIERS = new Set(["auto", "unknown", "未知", "待定", "其他"]);
const isAutoPlaceholderCarrier = (code?: string): boolean => {
  const t = code?.trim() ?? "";
  return !t || PLACEHOLDER_CARRIERS.has(t.toLowerCase()) || PLACEHOLDER_CARRIERS.has(t);
};
const isSampledForFullQc = (pkgId: string): boolean => {
  const hex = crypto.createHash("sha256").update(pkgId).digest("hex").slice(0, 8);
  return (Number.parseInt(hex, 16) % 100) < 20;
};
const normalizeTrackCmp = (t?: string): string => String(t ?? "").trim().toUpperCase();
const isUnresolvedCarrierCode = (code?: string, trackingNo?: string): boolean => {
  if (!isAutoPlaceholderCarrier(code)) return false;
  return !inferCarrierCodeFromTrackingNo(trackingNo);
};
const normalizeCarrierOrKeep = (code?: string): string | undefined => {
  const t = code?.trim();
  if (!t) return undefined;
  if (t.toLowerCase() === "auto") return "auto";
  return normalizeCarrierCode(t) ?? t;
};
const mergeCarrierCode = (incoming?: string, existing?: string): string | undefined => {
  const inc = normalizeCarrierOrKeep(incoming);
  const cur = normalizeCarrierOrKeep(existing);
  if (!inc) return cur;
  if (isAutoPlaceholderCarrier(inc)) return cur && !isAutoPlaceholderCarrier(cur) ? cur : inc;
  return inc;
};
const CLEAR_PICKUP_TASK_PATCH = {
  kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined, pickupSchedulingLockAt: undefined,
  trackingNo: undefined, carrierCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
  labelVerifiedAt: undefined, pickupScheduledAt: undefined,
} as const;
export interface BlindPendingReviewItem {
  _id: string; scene: PhotoReviewDoc["scene"]; skuCode?: string; skuName?: string; customEmbroideryText?: string;
  photoSlots?: PhotoReviewDoc["photoSlots"]; photoFileIds: string[]; createdAt: number; slaDeadlineAt: number;
}
const isSelfReview = (reviewer: ReviewerAccountDoc, targetWeaverId: string | undefined, callerWeaverUserId?: string): boolean =>
  Boolean(targetWeaverId && ((callerWeaverUserId && targetWeaverId === callerWeaverUserId) || (reviewer.boundUserId && targetWeaverId === reviewer.boundUserId)));
async function assertReviewerActiveAndNoSelfReview(db: DbAdapter, reviewerId: string, targetWeaverId?: string, callerWeaverUserId?: string, tokenVersion?: number): Promise<ReviewerAccountDoc> {
  const reviewer = await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerId);
  if (!reviewer || reviewer.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号无效或已停用");
  if (tokenVersion !== undefined && reviewer.tokenVersion !== undefined && reviewer.tokenVersion !== tokenVersion) throw new AppError(ERROR_CODES.FORBIDDEN, "登录状态已失效，请重新登录");
  if (isSelfReview(reviewer, targetWeaverId, callerWeaverUserId)) throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  return reviewer;
}
async function loadPendingReviewForReviewer(db: DbAdapter, p: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; distinguishNotFound?: boolean }) {
  const [reviewer, rev] = await Promise.all([assertReviewerActiveAndNoSelfReview(db, p.reviewerId, undefined, undefined, p.tokenVersion), db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, p.reviewId)]);
  if (p.distinguishNotFound) { if (!rev) throw new AppError(ERROR_CODES.NOT_FOUND, "Review not found"); if (rev.status !== "pending") throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审核单已处理"); }
  else if (!rev || rev.status !== "pending") throw new AppError(ERROR_CODES.CAS_CONFLICT, "Review is no longer pending");
  if (isSelfReview(reviewer, rev.weaverId, p.callerWeaverUserId)) throw new AppError(ERROR_CODES.FORBIDDEN, "不能审核本人提交的成品照片");
  return { reviewer, rev };
}
const buildReviewerStats = (r: ReviewerAccountDoc, nowUtcMs: number) => ({
  todayDone: r.todayDate === formatCstYmd(nowUtcMs) ? r.todayCount : 0, totalDone: r.totalCount, exquisiteCount: r.exquisiteCount, passCount: r.passCount, rejectCount: r.rejectCount,
});
async function prepareReadyShipmentDoc(
  db: DbAdapter, pkg: OrderPackageDoc, weaverId: string, sealedPhotoFileId: string, pickupWindow: string | undefined, nowUtcMs: number, selfDropoffTrackingNo?: string, standardSelfShipReimbFen?: Fen, selfDropoffCarrierCode?: string,
): Promise<{ shipDoc: ShipmentDoc; isSelfShipped: boolean }> {
  const [weaver, primaryOrder] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
    pkg.channel === "mp_wechat" && pkg.orderIds[0] ? db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]) : Promise.resolve(null),
  ]);
  const fulfillMode: ShipmentDoc["fulfillMode"] = pkg.channel === "douyin_online" ? "douyin_online" : weaver?.shippingMode === "self_dropoff" ? "weaver_self_ship" : "kuaidi100_pickup";
  const senderAddr = await resolveDefaultWeaverSendAddress(db, { _id: weaverId, defaultSendAddrId: weaver?.defaultSendAddrId });
  const cleanSelfTrack = selfDropoffTrackingNo?.trim() || undefined, isSelfShipped = fulfillMode === "weaver_self_ship" && Boolean(cleanSelfTrack);
  if (fulfillMode === "weaver_self_ship" && !cleanSelfTrack) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "自寄模式封袋发货必须填写快递单号");
  }
  const resolvedSelfCarrier = isSelfShipped
    ? (normalizeCarrierOrKeep(selfDropoffCarrierCode) ?? inferCarrierCodeFromTrackingNo(cleanSelfTrack))
    : undefined;
  const douyinSched = pkg.channel === "douyin_online" ? computeDoudianPickupSchedule({ nowUtcMs, promisedShipDeadlineAt: pkg.promisedShipDeadlineAt, doudianRiskTags: pkg.doudianRiskTags }) : undefined;
  return {
    isSelfShipped,
    shipDoc: {
      _id: shipmentId(pkg._id), packageId: pkg._id, fulfillMode, pickupWindow, sealedPhotoFileId, doudianAddressAlias: weaver?.doudianAddressAlias,
      senderAddrId: senderAddr?._id, receiverAddrId: pkg.channel === "mp_wechat" ? primaryOrder?.receiverAddrId : undefined,
      trackingNo: isSelfShipped ? cleanSelfTrack : undefined,
      carrierCode: resolvedSelfCarrier,
      ...(isSelfShipped ? { pickedUpAt: nowUtcMs } : {}),
      selfShipReimbFen: fulfillMode === "weaver_self_ship" ? standardSelfShipReimbFen : undefined,
      ...(douyinSched ? { expectedPickupText: douyinSched.expectedPickupText, dispatchEligibleAt: douyinSched.dispatchEligibleAt, preferJdUrgentRelay: douyinSched.preferJdUrgentRelay } : {}),
      pickupRetryCount: 0, ...(pkg.channel === "mp_wechat" && isSelfShipped ? { wxShippingSyncStatus: "pending" as const } : {}), status: isSelfShipped ? "in_transit" : "ready_to_ship", version: 1, updatedAt: nowUtcMs,
    },
  };
}
async function finalizeSealAndDispatchShipment(
  db: DbAdapter,
  p: { pkg: OrderPackageDoc; weaverId: string; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; extraPkgPatch?: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>; conflictMsg: string; archivedReview?: PhotoReviewDoc; now: number },
): Promise<{ status: OrderPackageDoc["status"]; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  if (hasActiveAftersaleFreeze(p.pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  const { shipDoc, isSelfShipped } = await prepareReadyShipmentDoc(db, p.pkg, p.weaverId, p.sealedPhotoFileId, p.pickupWindow, p.now, p.selfDropoffTrackingNo, p.standardSelfShipReimbFen, p.selfDropoffCarrierCode);
  const txOutcome = await db.transaction(async (tx): Promise<{ status: OrderPackageDoc["status"]; heldRiskReason?: string; latestPkg: OrderPackageDoc; latestShip: ShipmentDoc; usedEmergencyBagCode?: boolean }> => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id);
    if (!freshPkg || freshPkg.assignedWeaverId !== p.weaverId || freshPkg.status !== p.pkg.status) throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    if (hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
    const readyPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "ready_to_ship", { bagQrCode: p.bagStickerCode, queueSeq: undefined, ...p.extraPkgPatch }, p.now, p.conflictMsg);
    const stk = await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(p.bagStickerCode));
    const isEmergencyBagCode = /^EMG-[A-Z0-9_-]{4,40}$/i.test(p.bagStickerCode.trim());
    let usedEmergencyBagCode = false;
    if (stk) {
      if (stk.weaverId !== p.weaverId || stk.status !== "unused") throw new AppError(ERROR_CODES.FORBIDDEN, `袋码贴纸不可用或不属于当前织女：${p.bagStickerCode}`);
      await mustTransitionDoc(tx, COLLECTIONS.BAG_STICKERS, stk, "bound", { boundPackageId: p.pkg._id, boundAt: p.now }, p.now, `袋码贴纸已被并发绑定：${p.bagStickerCode}`);
    } else if (isEmergencyBagCode) {
      await tx.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, { _id: bagStickerId(p.bagStickerCode), code: p.bagStickerCode.trim(), weaverId: p.weaverId, batchId: "EMERGENCY_HANDWRITTEN", status: "bound", boundPackageId: p.pkg._id, boundAt: p.now, version: 1 });
      usedEmergencyBagCode = true;
    } else {
      throw new AppError(ERROR_CODES.FORBIDDEN, `袋码贴纸不可用或不属于当前织女：${p.bagStickerCode}`);
    }
    if (p.archivedReview) await tx.insert(COLLECTIONS.PHOTO_REVIEWS, p.archivedReview);
    const prevShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipDoc._id);
    const mergedVoided = [...new Set([...(prevShip?.voidedTrackingNos ?? []), ...(prevShip?.trackingNo && prevShip.trackingNo !== shipDoc.trackingNo ? [prevShip.trackingNo] : []), ...(shipDoc.voidedTrackingNos ?? [])])];
    const finalShipDoc: ShipmentDoc = mergedVoided.length > 0 ? { ...shipDoc, voidedTrackingNos: mergedVoided } : shipDoc;
    const targetShipDoc: ShipmentDoc = freshPkg.pendingRiskHoldReason && isSelfShipped ? { ...finalShipDoc, status: "ready_to_ship", pickedUpAt: undefined, wxShippingSyncStatus: undefined } : finalShipDoc;
    const shipOk = prevShip
      ? await tx.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, targetShipDoc._id, (c) => c.version === prevShip.version, () => ({ ...targetShipDoc, version: prevShip.version + 1 }))
      : (await tx.insert(COLLECTIONS.SHIPMENTS, targetShipDoc)).inserted ? { updated: true, doc: targetShipDoc } : { updated: false, doc: null };
    if (!shipOk.updated || !shipOk.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    if (freshPkg.pendingRiskHoldReason) return { status: "manual_hold", heldRiskReason: freshPkg.pendingRiskHoldReason, latestPkg: await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, readyPkg, "manual_hold", { preHoldStatus: "ready_to_ship" }, p.now, p.conflictMsg), latestShip: shipOk.doc };
    if (isSelfShipped) {
      const shippedPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, readyPkg, "shipped", { shippedAt: p.now }, p.now, p.conflictMsg);
      const { yarnAccrualTotal } = sumPackageCraftAndYarn(shippedPkg);
      if (yarnAccrualTotal > 0) await accrueYarnOnShippedTx(tx, { packageId: shippedPkg._id, weaverId: p.weaverId, legalEntityId: shippedPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: shippedPkg.isReadyStockReuse, nowUtcMs: p.now });
      return { status: "shipped", latestPkg: shippedPkg, latestShip: shipOk.doc, usedEmergencyBagCode };
    }
    return { status: "ready_to_ship", latestPkg: readyPkg, latestShip: shipOk.doc, usedEmergencyBagCode };
  });
  let finalStatus: OrderPackageDoc["status"] = txOutcome.status;
  if (txOutcome.usedEmergencyBagCode) {
    await ensureIdempotentAlertTicket(db, { _id: `tkt_emg_bag_${p.pkg._id}`, userId: p.weaverId, role: "weaver", type: "order_issue", relatedId: p.pkg._id, nowUtcMs: p.now, alertSeverity: "warn", content: `织女在包裹 ${p.pkg._id} 使用应急手写袋码 ${p.bagStickerCode} 封袋，请运营复核并及时补寄袋码贴纸` });
  }
  if (txOutcome.heldRiskReason) {
    await ensureIdempotentAlertTicket(db, { _id: `tkt_seal_risk_hold_${p.pkg._id}`, userId: p.weaverId, role: "weaver", type: "order_issue", relatedId: p.pkg._id, nowUtcMs: p.now, alertSeverity: "critical", content: `包裹 ${p.pkg._id} 已封袋但制作期间存在未核销风险变更（${txOutcome.heldRiskReason}），已自动拦截并挂起为 manual_hold，请客服核实后再放行发件` });
    await emitAdminSystemAlert(db, { alertId: `alert_seal_risk_hold_${p.pkg._id}`, scene: "seal_pending_risk_hold", nowUtcMs: p.now, payload: { packageId: p.pkg._id, weaverId: p.weaverId, reason: txOutcome.heldRiskReason } });
  } else if (finalStatus === "shipped") {
    await updateWeaverSpeedFactorOnShipped(db, txOutcome.latestPkg, p.now);
    if (isSelfShipped && p.logisticsPort?.subscribeTracking && txOutcome.latestShip.trackingNo) {
      try { await p.logisticsPort.subscribeTracking({ packageId: txOutcome.latestPkg._id, trackingNo: txOutcome.latestShip.trackingNo, carrierCode: txOutcome.latestShip.carrierCode }); }
      catch (subErr: unknown) { console.warn("[fulfillment] self-ship subscribeTracking failed:", txOutcome.latestPkg._id, subErr instanceof Error ? subErr.message : String(subErr)); }
    }
    if (p.shippingPort && txOutcome.latestPkg.channel === "mp_wechat") {
      await syncWeChatShippingInfoBestEffort(db, { pkg: txOutcome.latestPkg, ship: txOutcome.latestShip, shippingPort: p.shippingPort, nowUtcMs: p.now });
    }
  } else if (p.pkg.channel === "mp_wechat" && shipDoc.fulfillMode === "kuaidi100_pickup" && p.logisticsPort && (await scheduleMpPickupForShipment(db, p.pkg._id, p.logisticsPort, p.now)).movedToManualHold) {
    finalStatus = "manual_hold";
  }
  await compactWeaverQueue(db, p.weaverId, p.now);
  return { status: finalStatus, expectedPickupText: shipDoc.expectedPickupText, dispatchEligibleAt: shipDoc.dispatchEligibleAt };
}
export async function submitFinishedWork(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; photoSlots: { frontOnScaleCard: string; sidePlumpness: string }; imageHashes: string[]; bagStickerCode?: string; sealedPhotoFileId?: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; reviewSlaHours?: number; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ nextStatus: OrderPackageDoc["status"]; reviewId?: string; duplicateFlagged?: boolean; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now();
  let pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  const isKeptStockQc = Boolean(pkg && pkg.assignedWeaverId === params.weaverId && pkg.status === "cancelled_made" && pkg.pendingStockQcAt);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || (!isKeptStockQc && pkg.status !== "making")) throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not in making state for this weaver");
  if (!isKeptStockQc && hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, pkg.earlyRefundPendingAt ? "该订单已收到买家退单，请先确认退单去向，暂不可提交成品" : "该订单当前处于买家退款售后审核冻结中，暂不可提交成品");
  if (!isKeptStockQc && pkg.queueSeq !== 1) {
    await compactWeaverQueue(db, params.weaverId, now);
    pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making" || pkg.queueSeq !== 1) throw new AppError(ERROR_CODES.FORBIDDEN, "请先完成队首（第 1 单）制作并提交成品，再推进后续订单");
  }
  if (!params.photoSlots?.frontOnScaleCard || !params.photoSlots?.sidePlumpness) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "必须上传齐 2 张标准机位照（正面压刻度比对卡 / 侧面饱满度）");
  const cleanHashes = (Array.isArray(params.imageHashes) ? params.imageHashes : []).map((h) => String(h ?? "").trim()).filter(Boolean);
  const duplicateFlag = cleanHashes.length > 0 && (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { imageHashes: { $in: cleanHashes } }, (r) => r.targetId !== pkg!._id)).length > 0;
  const customEmbroideryText = pkg.itemsSnapshot.map((i) => i.customSpec?.text?.trim()).filter(Boolean).join(" / ") || undefined;
  const baseReview = {
    scene: "shipment_qc" as const, targetId: pkg._id, weaverId: params.weaverId, skuCode: pkg.itemsSnapshot[0]?.skuCode,
    ...(customEmbroideryText ? { customEmbroideryText } : {}),
    photoSlots: { frontOnScaleCard: params.photoSlots.frontOnScaleCard, sidePlumpness: params.photoSlots.sidePlumpness },
    photoFileIds: [params.photoSlots.frontOnScaleCard, params.photoSlots.sidePlumpness], imageHashes: cleanHashes, isCalibrationSample: false, voteCount: 0, version: 1, createdAt: now,
  };
  const canSkipReview = cleanHashes.length > 0 && (pkg.reviewMode === "skip" || (pkg.reviewMode === "sampled" && !isSampledForFullQc(pkg._id)));
  if (isKeptStockQc) return submitKeptStockQcWork(db, { pkg, baseReview, canSkipReview, duplicateFlag, reviewSlaHours: params.reviewSlaHours, now });
  if (canSkipReview && !duplicateFlag) {
    const hasSticker = Boolean(params.bagStickerCode), hasSealPhoto = Boolean(params.sealedPhotoFileId);
    if (hasSticker !== hasSealPhoto) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "免审直发需同时扫袋码贴纸并上传封签留底照");
    const archivedReviewId = newReviewId();
    const archivedReview: PhotoReviewDoc = { ...baseReview, _id: archivedReviewId, duplicateFlag: false, requiredVotes: 0, slaDeadlineAt: now, status: "archived_skip", finalDecisionBy: "system_skip_archive", decidedAt: now };
    if (hasSticker && hasSealPhoto) {
      const res = await finalizeSealAndDispatchShipment(db, {
        pkg, weaverId: params.weaverId, bagStickerCode: params.bagStickerCode!, sealedPhotoFileId: params.sealedPhotoFileId!, pickupWindow: params.pickupWindow,
        selfDropoffTrackingNo: params.selfDropoffTrackingNo, selfDropoffCarrierCode: params.selfDropoffCarrierCode, standardSelfShipReimbFen: params.standardSelfShipReimbFen, logisticsPort: params.logisticsPort, shippingPort: params.shippingPort,
        extraPkgPatch: { stallPromptedAt: undefined, lastProgressAt: now }, conflictMsg: "包裹状态已变更，无法重复提交成品", archivedReview, now,
      });
      return { reviewId: archivedReviewId, nextStatus: res.status, ...(res.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}), ...(res.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: res.dispatchEligibleAt } : {}) };
    }
    await db.transaction(async (tx) => {
      await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg!, "awaiting_seal", { queueSeq: undefined, stallPromptedAt: undefined, lastProgressAt: now }, now, "包裹状态已变更，无法重复提交成品");
      await tx.insert(COLLECTIONS.PHOTO_REVIEWS, archivedReview);
    });
    await compactWeaverQueue(db, params.weaverId, now);
    return { reviewId: archivedReviewId, nextStatus: "awaiting_seal", duplicateFlagged: false };
  }
  const revId = newReviewId(), slaH = typeof params.reviewSlaHours === "number" && Number.isSafeInteger(params.reviewSlaHours) && params.reviewSlaHours >= 1 && params.reviewSlaHours <= 12 ? params.reviewSlaHours : 2;
  await db.transaction(async (tx) => {
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "photo_review", { queueSeq: undefined, stallPromptedAt: undefined, lastProgressAt: now }, now, "包裹状态已变更，请勿重复提交审核");
    await tx.insert(COLLECTIONS.PHOTO_REVIEWS, { ...baseReview, _id: revId, duplicateFlag, requiredVotes: 1, slaDeadlineAt: addAwakeHoursCst(now, slaH), status: duplicateFlag ? "needs_admin" : "pending" });
  });
  if (duplicateFlag) {
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_qc_dup_${revId}`, userId: params.weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
      content: `包裹 ${pkg._id} 成品照触发重复图哈希拦截（审照单 ${revId}），已直转管理员仲裁（needs_admin），请尽快核实`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_qc_dup_${revId}`, scene: "photo_review_duplicate_flagged", nowUtcMs: now,
      payload: { reviewId: revId, packageId: pkg._id, weaverId: params.weaverId },
    });
  }
  await compactWeaverQueue(db, params.weaverId, now);
  return { nextStatus: "photo_review", reviewId: revId, duplicateFlagged: duplicateFlag };
}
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
    const freshDoc: ReviewerAccountDoc = { _id: id, username, displayName, passwordHash: nextPasswordHash!, status: params.status ?? "active", tokenVersion: 1, boundUserId: nextBoundUserId, todayCount: 0, todayDate: "", totalCount: 0, exquisiteCount: 0, passCount: 0, rejectCount: 0, createdAt: now, updatedAt: now };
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
  const username = String(params.username ?? "").trim().toLowerCase(), doc = username ? await db.get<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewerAccountId(username)) : null;
  if (!doc || !(await verifyReviewerPasswordAsync(params.password, doc.passwordHash))) throw new AppError(ERROR_CODES.FORBIDDEN, "审核账号或密码错误");
  if (doc.status !== "active") throw new AppError(ERROR_CODES.FORBIDDEN, "该审核账号已停用");
  return doc;
}
export async function listPendingReviewsForReviewer(db: DbAdapter, params: { reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number; nowUtcMs?: number }) {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, allPending] = await Promise.all([assertReviewerActiveAndNoSelfReview(db, params.reviewerId, undefined, undefined, params.tokenVersion), db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending" })]);
  const eligible = allPending.filter((rev) => !isSelfReview(reviewer, rev.weaverId, params.callerWeaverUserId)).sort((a, b) => a.createdAt - b.createdAt);
  const styleMap = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, eligible.map((r) => r.skuCode).filter((c): c is string => Boolean(c)));
  const pendingReviews: BlindPendingReviewItem[] = eligible.map((rev) => ({
    _id: rev._id, scene: rev.scene, skuCode: rev.skuCode, skuName: rev.skuCode ? styleMap.get(rev.skuCode)?.name : undefined,
    customEmbroideryText: rev.customEmbroideryText, photoSlots: rev.photoSlots, photoFileIds: rev.photoFileIds, createdAt: rev.createdAt, slaDeadlineAt: rev.slaDeadlineAt,
  }));
  return { reviewer: sanitizeReviewerForClient(reviewer), stats: { pendingCount: pendingReviews.length, ...buildReviewerStats(reviewer, now) }, pendingReviews };
}
export async function getBlindReviewCardForReviewer(db: DbAdapter, params: { reviewId: string; reviewerId: string; callerWeaverUserId?: string; tokenVersion?: number }) {
  const { rev } = await loadPendingReviewForReviewer(db, { ...params, distinguishNotFound: true });
  const style = rev.skuCode ? await db.get<StyleDoc>(COLLECTIONS.STYLES, rev.skuCode) : null;
  const { weaverId: _w, finalDecisionBy: _d, exifMeta: _e, ...safeCard } = rev;
  return { ...safeCard, targetId: rev.scene === "funnel_portfolio" || rev.scene === "funnel_trial" ? "funnel_redacted" : rev.targetId, skuName: style?.name };
}
async function dispatchReviewOutcomeTx(tx: DbReadWrite, rev: PhotoReviewDoc, approved: boolean, rejectReason: string | undefined, now: number): Promise<string | undefined> {
  if (rev.scene === "shipment_qc") {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, rev.targetId);
    if (pkg && pkg.status === "cancelled_made" && pkg.pendingStockQcAt) {
      if (approved) await finalizeKeptStockQcApprovalTx(tx, pkg, now);
      return undefined;
    }
    if (!pkg || pkg.status !== "photo_review") return undefined;
    const rejectPatch = { queueSeq: hasActiveAftersaleFreeze(pkg) ? undefined : 0, stallPromptedAt: undefined, lastProgressAt: now };
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, approved ? "awaiting_seal" : "making", approved ? { lastProgressAt: now } : rejectPatch, now, "包裹状态并发变更，请重试审核提交");
    if (pkg.assignedWeaverId) {
      const uUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => {
        if (!approved) return { ...u, qcTier: "required", updatedAt: now };
        const nextCount = (u.completedOrderCount ?? 0) + 1;
        return { ...u, completedOrderCount: nextCount, qcTier: nextCount >= 20 ? (u.creditScore >= 120 ? "skip" : "sampled") : (u.qcTier ?? "required"), updatedAt: now };
      });
      if (!uUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "dispatchReviewOutcomeTx.weaverMissing", weaverId: pkg.assignedWeaverId }));
    }
    return !approved && pkg.assignedWeaverId ? pkg.assignedWeaverId : undefined;
  }
  if (rev.scene === "funnel_portfolio" || rev.scene === "funnel_trial") await applyFunnelReviewOutcomeTx(tx, rev, { approved, rejectReason, now });
  return undefined;
}
async function notifyWeaverQcResultBestEffort(
  db: DbAdapter,
  notifyPort: NotificationPort | undefined,
  rev: PhotoReviewDoc,
  approved: boolean,
  rejectReason?: string,
): Promise<void> {
  if (!notifyPort || rev.scene !== "shipment_qc" || !rev.weaverId) return;
  const templateId = String(process.env.WXTZ_WX_TMPL_QC_RESULT ?? "").trim();
  if (!templateId) return;
  try {
    const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, rev.weaverId);
    const openid = weaver?.weaverOpenid?.trim();
    if (!openid) return;
    await notifyPort.sendMiniProgramSubscribe({
      app: "mp-weaver",
      openid,
      templateId,
      page: approved ? `pages/submit/index?packageId=${encodeURIComponent(rev.targetId)}` : `pages/work/index?packageId=${encodeURIComponent(rev.targetId)}`,
      data: {
        thing1: { value: approved ? "成品审核已通过，请装袋封签" : "成品需微调返工" },
        thing2: { value: (approved ? "请尽快贴袋码封袋寄出" : (rejectReason || "请按审核意见调整")).slice(0, 20) },
      },
    });
  } catch (err) { console.warn("[fulfillment] subscribe notification failed:", err); }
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
  const decisionId = reviewDecisionId(rev._id, reviewer._id), nextStatus: PhotoReviewDoc["status"] = params.verdict === "reject" ? "rejected" : "approved";
  const rejectReason = params.verdict === "reject" ? validTags.join("、") : undefined, todayYmd = formatCstYmd(now);
  const compactWeaverId = await db.transaction(async (tx) => {
    await mustTransitionDoc(tx, COLLECTIONS.PHOTO_REVIEWS, rev, nextStatus, { voteCount: 1, verdict: params.verdict, rejectPartTags: params.verdict === "reject" ? validTags : undefined, rejectReason, finalDecisionBy: reviewer._id, decidedAt: now }, now, "该审照单已被其他审核员处理");
    await tx.insert<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, { _id: decisionId, reviewId: rev._id, reviewerId: reviewer._id, reviewerName: reviewer.displayName, skuCode: rev.skuCode, verdict: params.verdict, partTags: validTags, dwellMs: params.dwellMs, createdAt: now });
    const revUpd = await tx.atomicUpdate<ReviewerAccountDoc>(COLLECTIONS.REVIEWERS, reviewer._id, () => true, (cur) => ({
      ...cur, todayDate: todayYmd, todayCount: (cur.todayDate === todayYmd ? cur.todayCount : 0) + 1, totalCount: cur.totalCount + 1,
      exquisiteCount: cur.exquisiteCount + (params.verdict === "exquisite" ? 1 : 0), passCount: cur.passCount + (params.verdict === "pass" ? 1 : 0), rejectCount: cur.rejectCount + (params.verdict === "reject" ? 1 : 0), updatedAt: now,
    }));
    if (!revUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `审核员账号不存在：${reviewer._id}`);
    return dispatchReviewOutcomeTx(tx, rev, nextStatus === "approved", rejectReason, now);
  });
  if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  await notifyWeaverQcResultBestEffort(db, params.notifyPort, rev, nextStatus === "approved", rejectReason);
  return { reviewStatus: nextStatus, verdict: params.verdict, decisionId };
}
export async function listReviewerHistory(db: DbAdapter, params: { reviewerId: string; tokenVersion?: number; limit?: number; nowUtcMs?: number }) {
  const now = params.nowUtcMs ?? Date.now();
  const [reviewer, decisions] = await Promise.all([
    assertReviewerActiveAndNoSelfReview(db, params.reviewerId, undefined, undefined, params.tokenVersion),
    db.findWhere<ReviewDecisionDoc>(COLLECTIONS.REVIEW_DECISIONS, { reviewerId: params.reviewerId }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100) }),
  ]);
  return { reviewer: sanitizeReviewerForClient(reviewer), stats: buildReviewerStats(reviewer, now), decisions };
}
export async function sweepPhotoReviewSla(db: DbAdapter, nowUtcMs: number = Date.now()): Promise<{ autoApproved: number; escalatedToAdmin: number; autoClosedCancelled?: number }> {
  const overdue = await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { status: "pending", slaDeadlineAt: { $lte: nowUtcMs } });
  if (overdue.length === 0) return { autoApproved: 0, escalatedToAdmin: 0, autoClosedCancelled: 0 };
  const shipmentPkgIds = overdue.filter((r) => r.scene === "shipment_qc").map((r) => r.targetId);
  const pkgMap = shipmentPkgIds.length > 0 ? await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, shipmentPkgIds) : new Map<string, OrderPackageDoc>();
  let escalatedToAdmin = 0, autoClosedCancelled = 0;
  await runBounded(overdue, BATCH_CONCURRENCY, async (rev) => {
    const targetPkg = rev.scene === "shipment_qc" ? pkgMap.get(rev.targetId) : undefined;
    if (targetPkg && (targetPkg.status === "cancelled_full" || (targetPkg.status === "cancelled_made" && !targetPkg.pendingStockQcAt))) {
      if ((await transitionDoc(db, COLLECTIONS.PHOTO_REVIEWS, rev, "rejected", { finalDecisionBy: "system_pkg_cancelled", rejectReason: "关联订单包已取消", decidedAt: nowUtcMs }, nowUtcMs)).moved) autoClosedCancelled++;
    } else if (!rev.slaAlertedAt && (await casPatchDoc(db, COLLECTIONS.PHOTO_REVIEWS, rev, { slaAlertedAt: nowUtcMs }, nowUtcMs, (cur) => cur.status === "pending" && !cur.slaAlertedAt)).updated) {
      escalatedToAdmin++;
      await ensureIdempotentAlertTicket(db, { _id: `tkt_qc_sla_${rev._id}`, userId: rev.weaverId || "admin", role: "weaver", type: "order_issue", relatedId: rev.targetId, nowUtcMs, alertSeverity: "critical", content: `审照单 ${rev._id}（目标 ${rev.targetId}，场景 ${rev.scene}）超过审核 SLA 未完成，已强告警运营并保留审核员队列开放，请尽快跟进` });
      await emitAdminSystemAlert(db, { alertId: `alert_qc_sla_${rev._id}`, scene: "photo_review_sla_escalated", nowUtcMs, payload: { reviewId: rev._id, targetId: rev.targetId, scene: rev.scene, weaverId: rev.weaverId } });
    }
  });
  return { autoApproved: 0, escalatedToAdmin, autoClosedCancelled };
}
export async function adminArbitratePhotoReview(
  db: DbAdapter, params: { reviewId: string; adminUserId: string; approve: boolean; rejectPartTags?: string[]; rejectReason?: string; notifyPort?: NotificationPort; nowUtcMs?: number },
): Promise<{ reviewStatus: PhotoReviewDoc["status"] }> {
  const now = params.nowUtcMs ?? Date.now(), rev = await db.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, params.reviewId);
  if (!rev || (rev.status !== "needs_admin" && rev.status !== "pending")) throw new AppError(ERROR_CODES.CAS_CONFLICT, "该审照单不在待审/待仲裁状态");
  const nextStatus: PhotoReviewDoc["status"] = params.approve ? "approved" : "rejected";
  const cleanRejectTags = !params.approve && Array.isArray(params.rejectPartTags) ? [...new Set(params.rejectPartTags.map((t) => String(t ?? "").trim()).filter(Boolean))] : undefined;
  const cleanRejectReason = !params.approve ? params.rejectReason?.trim() || (cleanRejectTags?.length ? cleanRejectTags.join("、") : undefined) : undefined;
  const compactWeaverId = await db.transaction(async (tx) => {
    await mustTransitionDoc(tx, COLLECTIONS.PHOTO_REVIEWS, rev, nextStatus, { finalDecisionBy: params.adminUserId, decidedAt: now, ...(cleanRejectTags?.length ? { rejectPartTags: cleanRejectTags } : {}), ...(cleanRejectReason ? { rejectReason: cleanRejectReason } : {}) }, now, "该审照单已被其他运营人员仲裁");
    return dispatchReviewOutcomeTx(tx, rev, params.approve, cleanRejectReason, now);
  });
  if (compactWeaverId) await compactWeaverQueue(db, compactWeaverId, now);
  await notifyWeaverQcResultBestEffort(db, params.notifyPort, rev, params.approve, cleanRejectReason);
  return { reviewStatus: nextStatus };
}
export async function sealAndSubmitShipment(
  db: DbAdapter, params: { packageId: string; weaverId: string; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ status: OrderPackageDoc["status"]; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "awaiting_seal") throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not awaiting seal for this weaver");
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  const res = await finalizeSealAndDispatchShipment(db, {
    pkg, weaverId: params.weaverId, bagStickerCode: params.bagStickerCode, sealedPhotoFileId: params.sealedPhotoFileId, pickupWindow: params.pickupWindow,
    selfDropoffTrackingNo: params.selfDropoffTrackingNo, selfDropoffCarrierCode: params.selfDropoffCarrierCode, standardSelfShipReimbFen: params.standardSelfShipReimbFen, logisticsPort: params.logisticsPort, shippingPort: params.shippingPort, conflictMsg: "包裹状态已变更，无法重复封袋提交", now,
  });
  return { status: res.status, ...(res.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}), ...(res.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: res.dispatchEligibleAt } : {}) };
}
async function alertOrphanPickupCancelFailure(
  db: DbAdapter,
  p: { pkg: OrderPackageDoc; taskId: string; orderId?: string; reason: string; errorMessage: string; nowUtcMs: number },
): Promise<void> {
  await recordDeadLetter(db, {
    service: "kuaidi100", operation: "cancel_orphan_pickup", targetId: p.taskId,
    errorMessage: p.errorMessage, payload: { packageId: p.pkg._id, orderId: p.orderId, reason: p.reason }, nowUtcMs: p.nowUtcMs,
  });
  await ensureIdempotentAlertTicket(db, {
    _id: `tkt_kd100_orphan_cancel_${p.pkg._id}_${p.taskId}`,
    userId: p.pkg.assignedWeaverId ?? p.pkg.buyerUserId ?? "admin",
    role: p.pkg.assignedWeaverId ? "weaver" : "buyer",
    type: "order_issue",
    relatedId: p.pkg._id,
    nowUtcMs: p.nowUtcMs,
    alertSeverity: "critical",
    content: `包裹 ${p.pkg._id} 快递100孤儿预约单（任务 ${p.taskId}，原因 ${p.reason}）自动取消失败：${p.errorMessage}，请人工取消以防快递员误揽收`,
  });
  await emitAdminSystemAlert(db, {
    alertId: `alert_kd100_orphan_cancel_${p.pkg._id}_${p.taskId}`,
    scene: "kuaidi100_orphan_cancel_failed",
    nowUtcMs: p.nowUtcMs,
    payload: { packageId: p.pkg._id, taskId: p.taskId, orderId: p.orderId, reason: p.reason, error: p.errorMessage },
  });
}
async function cancelShipmentAndEscalateManualHold(
  db: DbAdapter,
  p: {
    ship: ShipmentDoc; pkg: OrderPackageDoc; expectedShipStatus: "ready_to_ship" | "pickup_scheduled";
    nextRetry: number | ((cur: ShipmentDoc) => number); extraShipPatch?: Partial<Omit<ShipmentDoc, "_id" | "status" | "version">>;
    requireShipMoved?: boolean; useExactShipVersion?: boolean; reason?: string; now: number;
  },
) {
  let res: { latestShip: ShipmentDoc; latestPkg: OrderPackageDoc; movedHold: boolean } | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await db.transaction(async (tx) => {
        let curShip = (p.useExactShipVersion && attempt === 0) ? p.ship : ((await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, p.ship._id)) ?? p.ship);
        let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id)) ?? p.pkg, shipMoved = false, movedHold = false;
        if (curShip.status === p.expectedShipStatus) {
          curShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "cancelled", { pickupRetryCount: typeof p.nextRetry === "function" ? p.nextRetry(curShip) : p.nextRetry, ...CLEAR_PICKUP_TASK_PATCH, ...p.extraShipPatch }, p.now, "取消运单并转人工挂起并发冲突");
          shipMoved = true;
        }
        if (p.requireShipMoved && !shipMoved) return { latestShip: curShip, latestPkg: curPkg, movedHold: false };
        if (curPkg.status === "ready_to_ship") {
          curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "manual_hold", { preHoldStatus: "ready_to_ship" }, p.now, "包裹转人工挂起并发冲突");
          movedHold = true;
        }
        return { latestShip: curShip, latestPkg: curPkg, movedHold };
      });
      break;
    } catch (err: unknown) {
      if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3 && !p.useExactShipVersion) continue;
      if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && p.useExactShipVersion) {
        const [latestShip, latestPkg] = await Promise.all([db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, p.ship._id), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id)]);
        return { latestShip: latestShip ?? p.ship, latestPkg: latestPkg ?? p.pkg, movedHold: false };
      }
      throw err;
    }
  }
  if (!res) {
    const [latestShip, latestPkg] = await Promise.all([db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, p.ship._id), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id)]);
    res = { latestShip: latestShip ?? p.ship, latestPkg: latestPkg ?? p.pkg, movedHold: false };
  }
  if (res.movedHold) {
    const why = p.reason?.trim() || "小程序预约上门取件连续失败，已自动转人工挂起（manual_hold）";
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_mp_pickup_hold_${p.pkg._id}`, userId: p.pkg.assignedWeaverId ?? p.pkg.buyerUserId ?? "admin",
      role: p.pkg.assignedWeaverId ? "weaver" : "buyer", type: "order_issue", relatedId: p.pkg._id, nowUtcMs: p.now, alertSeverity: "critical",
      content: `包裹 ${p.pkg._id} 自动预约快递失败转人工处理（manual_hold）：${why}`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_mp_pickup_hold_${p.pkg._id}`, scene: "mp_pickup_manual_hold", nowUtcMs: p.now,
      payload: { packageId: p.pkg._id, shipmentId: p.ship._id, reason: why },
    });
  }
  return res;
}
export async function scheduleMpPickupForShipment(
  db: DbAdapter, packageId: string, logisticsPort: LogisticsPort, nowUtcMs: number = Date.now(), hints?: { pkg?: OrderPackageDoc; ship?: ShipmentDoc; skipRetryIncrementOnError?: boolean },
): Promise<{ scheduled: boolean; taskId?: string; orderId?: string; pickupCode?: string; carrierCode?: string; trackingNo?: string; retries?: number; movedToManualHold?: boolean }> {
  const [pkg, ship] = await Promise.all([
    hints?.pkg ? Promise.resolve(hints.pkg) : db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, packageId),
    hints?.ship ? Promise.resolve(hints.ship) : db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(packageId)),
  ]);
  if (!pkg || !ship || pkg.status !== "ready_to_ship" || ship.fulfillMode !== "kuaidi100_pickup" || ship.status !== "ready_to_ship" || hasActiveAftersaleFreeze(pkg)) return { scheduled: false };
  let [senderAddr, receiverAddr] = await Promise.all([
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
  ]);
  if (!senderAddr && pkg.assignedWeaverId) senderAddr = await resolveDefaultWeaverSendAddress(db, { _id: pkg.assignedWeaverId, defaultSendAddrId: (await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId))?.defaultSendAddrId });
  if (!receiverAddr && pkg.orderIds[0]) { const rId = (await db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]))?.receiverAddrId; if (rId) receiverAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, rId); }
  if (!senderAddr || !receiverAddr) {
    const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
      ship, pkg, expectedShipStatus: "ready_to_ship", nextRetry: (s) => Math.max(3, s.pickupRetryCount), requireShipMoved: true,
      reason: !senderAddr ? "缺少织女默认发件地址" : "缺少买家收件地址", now: nowUtcMs,
    });
    return { scheduled: false, retries: 3, movedToManualHold: movedHold };
  }
  const lockUpd = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, { pickupSchedulingLockAt: nowUtcMs }, nowUtcMs, (cur) => cur.status === "ready_to_ship" && (cur.pickupSchedulingLockAt === undefined || nowUtcMs - cur.pickupSchedulingLockAt >= PICKUP_SCHEDULING_LOCK_TTL_MS));
  if (!lockUpd.updated || !lockUpd.doc) return { scheduled: false, retries: ship.pickupRetryCount, movedToManualHold: false };
  const lockedShip = lockUpd.doc;
  const toPortAddr = ({ contactName, contactPhone, province, city, district, detail }: AddressDoc) => ({ contactName, contactPhone, province, city, district, detail });
  let gw: Awaited<ReturnType<LogisticsPort["scheduleDoorstepPickup"]>>;
  try {
    gw = await logisticsPort.scheduleDoorstepPickup({ packageId: pkg._id, thirdOrderId: `${pkg._id}_r${lockedShip.pickupRetryCount}`, sender: toPortAddr(senderAddr), receiver: toPortAddr(receiverAddr), pickupWindow: lockedShip.pickupWindow, privacyWaybill: true, billingMode: "platform_prepaid" });
  } catch (err: unknown) {
    const errClass = classifyGatewayError(err);
    const prevAmbiguous = lockedShip.pickupAmbiguousRetryCount ?? 0;
    const errText = err instanceof Error ? err.message : String(err);
    if (errClass === "failed" && prevAmbiguous > 0) {
      const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
        ship: lockedShip, pkg, expectedShipStatus: "ready_to_ship", nextRetry: lockedShip.pickupRetryCount, extraShipPatch: { pickupAmbiguousRetryCount: prevAmbiguous },
        requireShipMoved: true, useExactShipVersion: true,
        reason: `此前存在 ${prevAmbiguous} 次超时/模糊约件尝试，重试返回业务拒绝（${errText}），疑似原约件已生效，禁止换单重约，已转人工核实防双单`,
        now: nowUtcMs,
      });
      return { scheduled: false, retries: lockedShip.pickupRetryCount, movedToManualHold: movedHold };
    }
    const nextRetry = Boolean(hints?.skipRetryIncrementOnError) || errClass !== "failed" ? lockedShip.pickupRetryCount : lockedShip.pickupRetryCount + 1;
    const nextAmbiguous = errClass === "unknown" && !hints?.skipRetryIncrementOnError ? prevAmbiguous + 1 : prevAmbiguous;
    if (errClass !== "circuit_open" && (nextRetry > 2 || nextAmbiguous >= MAX_AMBIGUOUS_PICKUP_RETRIES)) {
      const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
        ship: lockedShip, pkg, expectedShipStatus: "ready_to_ship", nextRetry, extraShipPatch: { pickupAmbiguousRetryCount: nextAmbiguous },
        requireShipMoved: true, useExactShipVersion: true,
        reason: nextAmbiguous >= MAX_AMBIGUOUS_PICKUP_RETRIES ? `快递100接口连续 ${nextAmbiguous} 次网络超时/模糊失败（${errText}）` : `快递100接口连续失败 ${nextRetry} 次（${errText}）`,
        now: nowUtcMs,
      });
      return { scheduled: false, retries: nextRetry, movedToManualHold: movedHold };
    }
    const unlockErrRes = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, lockedShip, { pickupRetryCount: nextRetry, pickupAmbiguousRetryCount: nextAmbiguous, pickupSchedulingLockAt: undefined }, nowUtcMs);
    if (!unlockErrRes.updated) {
      // Best-effort lock release on error path; concurrent state transition already advanced the shipment.
    }
    return { scheduled: false, retries: nextRetry, movedToManualHold: false };
  }
  let tr: { moved: boolean; doc: ShipmentDoc | null; blockedByAftersale?: boolean };
  try {
    tr = await db.transaction(async (tx) => {
      const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!freshPkg || freshPkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(freshPkg)) {
        const curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, lockedShip._id);
        if (curShip && curShip.status === "ready_to_ship" && curShip.pickupSchedulingLockAt !== undefined) {
          await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, curShip, { pickupSchedulingLockAt: undefined }, nowUtcMs, "释放约件锁并发冲突");
        }
        return { moved: false, doc: curShip ?? lockedShip, blockedByAftersale: true };
      }
      const sTr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, lockedShip, "pickup_scheduled", {
        senderAddrId: senderAddr._id, receiverAddrId: receiverAddr._id, kuaidi100TaskId: gw.taskId, kuaidi100OrderId: gw.orderId,
        pickupCode: gw.pickupCode, carrierCode: mergeCarrierCode(gw.carrierCode, lockedShip.carrierCode), trackingNo: gw.trackingNo ?? lockedShip.trackingNo,
        pickupScheduledAt: nowUtcMs, reshipRequestedAt: undefined, reshipReason: undefined,
        pickupSchedulingLockAt: undefined, pickupAmbiguousRetryCount: 0,
      }, nowUtcMs);
      return { moved: sTr.moved, doc: sTr.doc };
    });
  } catch (dbErr) {
    try {
      await logisticsPort.cancelPickup(gw.taskId, "db_commit_failed_orphan_cleanup", gw.orderId, "platform_prepaid");
    } catch (cancelErr: unknown) {
      await alertOrphanPickupCancelFailure(db, {
        pkg, taskId: gw.taskId, orderId: gw.orderId, reason: "db_commit_failed_orphan_cleanup",
        errorMessage: cancelErr instanceof Error ? cancelErr.message : String(cancelErr), nowUtcMs,
      });
    }
    throw dbErr;
  }
  if (!tr.moved) {
    const cancelReason = tr.blockedByAftersale ? "aftersale_frozen_concurrent_pickup" : "duplicate_concurrent_pickup";
    try {
      await logisticsPort.cancelPickup(gw.taskId, cancelReason, gw.orderId, "platform_prepaid");
    } catch (cancelErr: unknown) {
      await alertOrphanPickupCancelFailure(db, {
        pkg, taskId: gw.taskId, orderId: gw.orderId, reason: cancelReason,
        errorMessage: cancelErr instanceof Error ? cancelErr.message : String(cancelErr), nowUtcMs,
      });
    }
  }
  return { scheduled: tr.moved, taskId: gw.taskId, orderId: gw.orderId, pickupCode: gw.pickupCode, carrierCode: gw.carrierCode, trackingNo: gw.trackingNo, retries: lockedShip.pickupRetryCount, movedToManualHold: false };
}
async function syncWeChatShippingInfoBestEffort(db: DbAdapter, { pkg, ship, shippingPort, nowUtcMs }: { pkg: OrderPackageDoc; ship: ShipmentDoc; shippingPort?: WeChatShippingPort; nowUtcMs: number }): Promise<"uploaded" | "skipped" | "failed"> {
  if (!shippingPort || pkg.channel !== "mp_wechat" || ship.wxShippingSyncStatus === "uploaded" || (ship.wxShippingRetryCount ?? 0) >= MAX_WX_SHIPPING_RETRIES) return "skipped";
  const patchSync = async (patch: Partial<ShipmentDoc>, allowOverwrite = false): Promise<void> => {
    const upd = await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (cur) => allowOverwrite || cur.wxShippingSyncStatus !== "uploaded", (cur) => ({ ...cur, ...patch, updatedAt: nowUtcMs }));
    if (!upd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "syncWeChatShippingInfo.patchSkipped", shipmentId: ship._id }));
  };
  const trackingNo = ship.trackingNo?.trim() ?? "";
  if (!trackingNo) { await patchSync({ wxShippingSyncStatus: "pending" }); return "skipped"; }
  const distinctOrderIds = [...new Set(pkg.orderIds.filter(Boolean))];
  let [payDocsMap, buyerDoc, recvAddr, sendAddr] = await Promise.all([
    distinctOrderIds.length > 0 ? getManyByIds<PaymentDoc>(db, COLLECTIONS.PAYMENTS, distinctOrderIds.map((id) => paymentId(id))) : Promise.resolve(new Map<string, PaymentDoc>()),
    pkg.buyerUserId ? db.get<UserDoc>(COLLECTIONS.USERS, pkg.buyerUserId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
  ]);
  if (!recvAddr && distinctOrderIds[0]) {
    const primaryOrder = await db.get<OrderDoc>(COLLECTIONS.ORDERS, distinctOrderIds[0]);
    if (primaryOrder?.receiverAddrId) recvAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, primaryOrder.receiverAddrId);
  }
  if (!sendAddr && pkg.assignedWeaverId) {
    const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId);
    sendAddr = await resolveDefaultWeaverSendAddress(db, { _id: pkg.assignedWeaverId, defaultSendAddrId: weaver?.defaultSendAddrId });
  }
  const buyerOpenid = buyerDoc?.buyerOpenid?.trim() ?? "";
  const validPayDocs = distinctOrderIds.map((oid) => payDocsMap.get(paymentId(oid))).filter((p): p is PaymentDoc => Boolean(p && (p.wxTransactionId?.trim() || (p.mchId?.trim() && p.outTradeNo?.trim()))));
  if (!buyerOpenid || validPayDocs.length === 0) {
    const missReason = !buyerOpenid ? "缺少买家 buyerOpenid" : "缺少微信支付单号或商户订单号";
    await patchSync({ wxShippingSyncStatus: "skipped", wxShippingLastError: missReason });
    await ensureIdempotentAlertTicket(db, { _id: `tkt_wx_ship_skip_${pkg._id}`, userId: pkg.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical", content: `小程序包裹 ${pkg._id}（运单 ${trackingNo}）无法回传微信发货信息（${missReason}），存在商户号资金冻结风险，请立即人工核实` });
    await emitAdminSystemAlert(db, { alertId: `ntf_wx_ship_skip_${pkg._id}`, scene: "wx_shipping_upload_skipped", nowUtcMs, payload: { packageId: pkg._id, shipmentId: ship._id, trackingNo, reason: missReason } });
    return "skipped";
  }
  if (validPayDocs.length < distinctOrderIds.length) {
    const missingOrders = distinctOrderIds.filter((oid) => !validPayDocs.some((p) => p.orderId === oid));
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_wx_ship_partial_${pkg._id}`, userId: pkg.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical",
      content: `小程序合包 ${pkg._id}（运单 ${trackingNo}）缺少部分子单支付凭证（缺失：${missingOrders.join(", ")}），存在商户号部分资金冻结风险，请人工核查补录`,
    });
  }
  const inferredCarrier = isAutoPlaceholderCarrier(ship.carrierCode) ? inferCarrierCodeFromTrackingNo(trackingNo) : undefined;
  const effectiveCarrierCode = inferredCarrier ?? ship.carrierCode;
  const itemDesc = pkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode}×${i.qty}`).join("、").slice(0, 120) || "手工钩织作品";
  try {
    let deferredReason: string | undefined;
    for (const payDoc of validPayDocs) {
      const uploadRes = await shippingPort.uploadMiniProgramShippingInfo({
        app: "mp-buyer", wxTransactionId: payDoc.wxTransactionId, mchId: payDoc.mchId, outTradeNo: payDoc.outTradeNo, trackingNo, carrierCode: effectiveCarrierCode, itemDesc, buyerOpenid,
        receiverContactPhone: recvAddr?.contactPhone, consignorContactPhone: sendAddr?.contactPhone, uploadTimeMs: nowUtcMs,
      });
      if (!uploadRes.uploaded && !uploadRes.alreadyUploaded) { deferredReason = uploadRes.deferredReason ?? "deferred"; break; }
    }
    if (deferredReason === "unresolved_carrier_auto") {
      const pendUpd = await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.wxShippingSyncStatus !== "uploaded", (cur) => ({ ...cur, wxShippingSyncStatus: "pending", wxShippingRetryCount: (cur.wxShippingRetryCount ?? 0) + 1, wxShippingLastError: deferredReason, updatedAt: nowUtcMs }));
      if (!pendUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "syncWeChatShippingInfo.pendingSkipped", shipmentId: ship._id }));
      return "skipped";
    }
    if (deferredReason) throw new Error(`微信发货信息录入未完成：${deferredReason}`);
    await patchSync({ wxShippingSyncStatus: "uploaded", wxShippingUploadedAt: nowUtcMs, wxShippingLastError: undefined, ...(inferredCarrier ? { carrierCode: inferredCarrier } : {}) }, true);
    return "uploaded";
  } catch (err: unknown) {
    const msg = (err instanceof Error ? err.message : String(err)).slice(0, 240);
    let capped = false;
    const failUpd = await db.atomicUpdate<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id, (cur) => cur.wxShippingSyncStatus !== "uploaded", (cur) => {
      const nextRetries = (cur.wxShippingRetryCount ?? 0) + 1; capped = nextRetries >= MAX_WX_SHIPPING_RETRIES;
      return { ...cur, wxShippingSyncStatus: capped ? "skipped" : "failed", wxShippingRetryCount: nextRetries, wxShippingLastError: msg, updatedAt: nowUtcMs };
    });
    if (failUpd.updated && capped) {
      await ensureIdempotentAlertTicket(db, { _id: `tkt_wx_ship_fail_${pkg._id}`, userId: pkg.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical", content: `小程序包裹 ${pkg._id}（运单 ${trackingNo}）微信发货信息回传连续失败 ${MAX_WX_SHIPPING_RETRIES} 次（${msg}），存在资金冻结风险，请立即人工补录` });
      await emitAdminSystemAlert(db, { alertId: `ntf_wx_ship_fail_${pkg._id}`, scene: "wx_shipping_upload_exhausted", nowUtcMs, payload: { packageId: pkg._id, shipmentId: ship._id, trackingNo, error: msg } });
      await recordDeadLetter(db, { service: "wechat_shipping", operation: "upload_shipping_info", targetId: pkg._id, errorMessage: msg, payload: { shipmentId: ship._id, trackingNo }, nowUtcMs }).catch(() => {});
    }
    return "failed";
  }
}
async function handleFunnelSampleWebhookFallback(db: DbAdapter, params: { taskId?: string; orderId?: string; state: string; trackingNo?: string }, now: number) {
  const funnel = (params.taskId ? await findFirst<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, { samplePickupTaskId: params.taskId }) : null)
    ?? (params.orderId ? await findFirst<RecruitFunnelDoc>(db, COLLECTIONS.RECRUIT_FUNNEL, { samplePickupOrderId: params.orderId }) : null);
  if (!funnel) return null;
  let curFunnel = funnel;
  let patched = false;
  for (let attempt = 0; attempt < 5; attempt++) {
    const upd = await casPatchDoc(db, COLLECTIONS.RECRUIT_FUNNEL, curFunnel, {
      sampleTrackingNo: params.trackingNo?.trim() || curFunnel.sampleTrackingNo, samplePickupOrderId: params.orderId?.trim() || curFunnel.samplePickupOrderId,
      ...(params.state === "picked_up" && !curFunnel.sampleShippedAt ? { sampleShippedAt: now } : {}), ...(params.state === "signed" && !curFunnel.sampleReceivedAt ? { sampleReceivedAt: now } : {}),
      ...(params.state === "cancelled" || params.state === "pickup_failed" ? { samplePickupTaskId: undefined } : {}),
    }, now);
    if (upd.updated) { patched = true; break; }
    const reloaded = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, curFunnel._id);
    if (!reloaded) break;
    curFunnel = reloaded;
  }
  if (!patched) throw new AppError(ERROR_CODES.CAS_CONFLICT, "寄样物流回调并发冲突超过重试上限");
  const shipmentStatus: ShipmentDoc["status"] = params.state === "signed" ? "signed" : params.state === "picked_up" ? "in_transit" : params.state === "cancelled" ? "cancelled" : "pickup_scheduled";
  return { handled: true as const, scene: "funnel_sample" as const, funnelId: curFunnel._id, packageId: curFunnel._id, shipmentStatus, packageStatus: "ready_to_ship" as const };
}
export async function handleKuaidi100Webhook(
  db: DbAdapter,
  params: { packageId?: string; thirdOrderId?: string; taskId?: string; orderId?: string; state: "picked_up" | "in_transit" | "signed" | "pickup_failed" | "cancelled" | "transit_alert" | "lost" | "settled_fee" | (string & {}); trackingNo?: string; carrierCode?: string; courierName?: string; courierPhone?: string; pickupCode?: string; shippingCostFen?: number; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ packageId: string; shipmentStatus: ShipmentDoc["status"]; packageStatus: OrderPackageDoc["status"]; handled?: boolean; scene?: "shipment" | "funnel_sample"; funnelId?: string; retries?: number; movedToManualHold?: boolean; wxShippingSyncStatus?: ShipmentDoc["wxShippingSyncStatus"] }> {
  const now = params.nowUtcMs ?? Date.now();
  const cleanThirdOrderId = params.thirdOrderId?.trim() || undefined;
  const derivedPkgIdFromThird = cleanThirdOrderId ? cleanThirdOrderId.replace(/_r\d+$/, "") : undefined;
  const lookupPkgId = params.packageId?.trim() || (derivedPkgIdFromThird && derivedPkgIdFromThird.startsWith("pkg_") ? derivedPkgIdFromThird : undefined);
  const ship = (lookupPkgId ? await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(lookupPkgId)) : null)
    ?? (params.taskId ? await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { kuaidi100TaskId: params.taskId }) : null)
    ?? (params.orderId ? await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { kuaidi100OrderId: params.orderId }) : null)
    ?? (params.trackingNo ? await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { trackingNo: params.trackingNo.trim() }) : null);
  if (!ship && (params.taskId || params.orderId)) { const sampleRes = await handleFunnelSampleWebhookFallback(db, params, now); if (sampleRes) return sampleRes; }
  if (!ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应的快递100发货单");
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ship.packageId);
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到关联履约订单包");
  if (params.taskId && ship.kuaidi100TaskId && params.taskId !== ship.kuaidi100TaskId) {
    return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status, handled: false, retries: ship.pickupRetryCount, movedToManualHold: pkg.status === "manual_hold" };
  }
  if (params.orderId && ship.kuaidi100OrderId && params.orderId !== ship.kuaidi100OrderId) {
    return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status, handled: false, retries: ship.pickupRetryCount, movedToManualHold: pkg.status === "manual_hold" };
  }
  if (cleanThirdOrderId) {
    const genMatch = /_r(\d+)$/.exec(cleanThirdOrderId);
    if (genMatch?.[1]) {
      const cbGen = Number(genMatch[1]);
      if (Number.isInteger(cbGen) && cbGen < ship.pickupRetryCount && (ship.status === "ready_to_ship" || (ship.status === "pickup_scheduled" && !params.taskId))) {
        return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status, handled: false, retries: ship.pickupRetryCount, movedToManualHold: pkg.status === "manual_hold" };
      }
    }
  }
  const computeWxPatch = (curPkg: OrderPackageDoc, s: ShipmentDoc): Partial<Pick<ShipmentDoc, "wxShippingSyncStatus" | "wxShippingRetryCount" | "wxShippingLastError">> => {
    if (curPkg.channel !== "mp_wechat" || s.wxShippingSyncStatus === "uploaded") return {};
    const nextTrack = params.trackingNo ?? s.trackingNo;
    const nextCarrier = mergeCarrierCode(params.carrierCode, s.carrierCode);
    const improved = (!s.trackingNo?.trim() && Boolean(nextTrack?.trim())) || (isUnresolvedCarrierCode(s.carrierCode, s.trackingNo) && !isUnresolvedCarrierCode(nextCarrier, nextTrack));
    if (s.wxShippingSyncStatus === "skipped" || (s.wxShippingRetryCount ?? 0) >= MAX_WX_SHIPPING_RETRIES) {
      return improved ? { wxShippingSyncStatus: "pending" as const, wxShippingRetryCount: 0, wxShippingLastError: undefined } : {};
    }
    return { wxShippingSyncStatus: "pending" as const };
  };
  if (params.state === "pickup_failed" || params.state === "cancelled") {
    let curFailShip = ship;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (curFailShip.status !== "pickup_scheduled") {
        return { packageId: pkg._id, shipmentStatus: curFailShip.status, packageStatus: pkg.status, retries: curFailShip.pickupRetryCount, movedToManualHold: pkg.status === "manual_hold" };
      }
      const nextRetry = curFailShip.pickupRetryCount + 1;
      if (nextRetry <= 2) {
        const sTr = await transitionDoc(db, COLLECTIONS.SHIPMENTS, curFailShip, "ready_to_ship", { pickupRetryCount: nextRetry, ...CLEAR_PICKUP_TASK_PATCH }, now);
        if (sTr.moved && sTr.doc) {
          if (params.state === "pickup_failed" && params.logisticsPort && pkg.status === "ready_to_ship" && curFailShip.fulfillMode === "kuaidi100_pickup" && !hasActiveAftersaleFreeze(pkg)) {
            const reSched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now, { pkg, ship: sTr.doc, skipRetryIncrementOnError: true });
            const [latestShip, latestPkg] = await Promise.all([db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)]);
            return { packageId: pkg._id, shipmentStatus: latestShip?.status ?? curFailShip.status, packageStatus: latestPkg?.status ?? pkg.status, retries: latestShip?.pickupRetryCount ?? nextRetry, movedToManualHold: Boolean(reSched.movedToManualHold) };
          }
          return { packageId: pkg._id, shipmentStatus: sTr.doc.status, packageStatus: pkg.status, retries: sTr.doc.pickupRetryCount, movedToManualHold: false };
        }
        const reloaded = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
        if (!reloaded) break;
        curFailShip = reloaded;
        if (attempt === 4) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递取消/取件失败回调并发冲突超过重试上限");
        continue;
      }
      const holdRes = await cancelShipmentAndEscalateManualHold(db, { ship: curFailShip, pkg, expectedShipStatus: "pickup_scheduled", nextRetry, reason: `快递100回推 ${params.state} 超过最大重试次数`, now });
      return { packageId: pkg._id, shipmentStatus: holdRes.latestShip.status, packageStatus: holdRes.latestPkg.status, retries: nextRetry, movedToManualHold: holdRes.movedHold };
    }
    return { packageId: pkg._id, shipmentStatus: curFailShip.status, packageStatus: pkg.status, retries: curFailShip.pickupRetryCount, movedToManualHold: pkg.status === "manual_hold" };
  }
  if (params.state === "transit_alert") {
    let latestShip = ship;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (latestShip.status === "cancelled") break;
      const upd = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, latestShip, {
        trackingNo: params.trackingNo ?? latestShip.trackingNo,
        carrierCode: mergeCarrierCode(params.carrierCode, latestShip.carrierCode),
        courierName: params.courierName ?? latestShip.courierName,
        courierPhone: params.courierPhone ?? latestShip.courierPhone,
        anomalyTypes: [...new Set([...(latestShip.anomalyTypes ?? []), "transit_alert"])],
      }, now);
      if (upd.updated && upd.doc) { latestShip = upd.doc; break; }
      const reloaded = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
      if (!reloaded) break;
      latestShip = reloaded;
      if (attempt === 4) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递异常告警回调并发冲突超过重试上限");
    }
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_transit_alert_${pkg._id}`, userId: pkg.assignedWeaverId ?? pkg.buyerUserId ?? "system", role: pkg.assignedWeaverId ? "weaver" : "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
      content: `快递100物流异常告警（包裹 ${pkg._id}，运单号 ${params.trackingNo ?? latestShip.trackingNo ?? "未知"}，请及时核实退回或异常签收）`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_transit_alert_${pkg._id}`, scene: "kuaidi100_transit_alert", nowUtcMs: now,
      payload: { packageId: pkg._id, shipmentId: latestShip._id, trackingNo: params.trackingNo ?? latestShip.trackingNo },
    });
    return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status };
  }
  if (params.state === "picked_up" || params.state === "in_transit" || params.state === "signed") {
    const isSigned = params.state === "signed";
    const allowCancelledReconcile = params.state === "picked_up" || params.state === "signed";
    if (ship.status === "lost_or_damaged" || (!isSigned && ship.status === "signed") || (ship.status === "cancelled" && !allowCancelledReconcile)) return { packageId: pkg._id, shipmentStatus: ship.status, packageStatus: pkg.status };
    const costFen = params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;
    const legacyEntries = costFen && costFen > 0 && ship.shipFeeLedgerNetFen === undefined
      ? await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkg._id })
      : undefined;
    type PickupTxRes = { latestShip: ShipmentDoc; latestPkg: OrderPackageDoc; pkgShippedMoved: boolean; cancelledInterceptEscalated: boolean; phantomStockShortage: number; wasCancelledShip: boolean };
    let txRes: PickupTxRes | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        txRes = await db.transaction(async (tx): Promise<PickupTxRes> => {
          let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship, curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)) ?? pkg, shipUpdated = false;
          if (curShip.status === "lost_or_damaged" || (curShip.status === "cancelled" && !allowCancelledReconcile)) {
            return { latestShip: curShip, latestPkg: curPkg, pkgShippedMoved: false, cancelledInterceptEscalated: false, phantomStockShortage: 0, wasCancelledShip: false };
          }
          const wasCancelledShip = curShip.status === "cancelled";
          const metaPatch = (s: ShipmentDoc) => ({
            trackingNo: params.trackingNo ?? s.trackingNo,
            carrierCode: mergeCarrierCode(params.carrierCode, s.carrierCode),
            courierName: params.courierName ?? s.courierName,
            courierPhone: params.courierPhone ?? s.courierPhone,
            pickupCode: params.pickupCode ?? s.pickupCode,
            kuaidi100TaskId: params.taskId ?? s.kuaidi100TaskId,
            kuaidi100OrderId: params.orderId ?? s.kuaidi100OrderId,
            shippingCostFen: costFen ?? s.shippingCostFen,
          });
          if (wasCancelledShip) {
            const targetShipStatus: ShipmentDoc["status"] = isSigned ? "signed" : "in_transit";
            const reconciled = await tx.atomicUpdate<ShipmentDoc>(
              COLLECTIONS.SHIPMENTS,
              curShip._id,
              (c) => c.version === curShip.version && c.status === "cancelled",
              (c) => ({
                ...c,
                ...metaPatch(c),
                ...computeWxPatch(curPkg, c),
                status: targetShipStatus,
                pickedUpAt: c.pickedUpAt ?? now,
                pickupSchedulingLockAt: undefined,
                anomalyTypes: [...new Set([...(c.anomalyTypes ?? []), "picked_up_after_cancelled"])],
                version: c.version + 1,
                updatedAt: now,
              }),
            );
            if (!reconciled.updated || !reconciled.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "已取消运单实测揽收/签收对账并发冲突");
            curShip = reconciled.doc;
            shipUpdated = true;
          }
          if (curShip.status === "ready_to_ship" || curShip.status === "pickup_scheduled") {
            curShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "in_transit", { ...metaPatch(curShip), pickedUpAt: curShip.pickedUpAt ?? now, pickupSchedulingLockAt: undefined, ...computeWxPatch(curPkg, curShip) }, now, "快递揽收运单流转并发冲突");
            shipUpdated = true;
          }
          if (isSigned && curShip.status === "in_transit") {
            curShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "signed", { ...metaPatch(curShip), pickedUpAt: curShip.pickedUpAt ?? now, ...computeWxPatch(curPkg, curShip) }, now, "快递签收运单流转并发冲突");
            shipUpdated = true;
          }
          if (!shipUpdated && (curShip.status === "in_transit" || curShip.status === "signed")) {
            const nextMeta = metaPatch(curShip);
            const nextWx = computeWxPatch(curPkg, curShip);
            if (
              nextMeta.trackingNo !== curShip.trackingNo ||
              nextMeta.carrierCode !== curShip.carrierCode ||
              nextMeta.courierName !== curShip.courierName ||
              nextMeta.courierPhone !== curShip.courierPhone ||
              nextMeta.pickupCode !== curShip.pickupCode ||
              nextMeta.shippingCostFen !== curShip.shippingCostFen ||
              Object.keys(nextWx).length > 0
            ) {
              curShip = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, curShip, { ...nextMeta, ...nextWx }, now, "快递运单信息回写并发冲突");
            }
          }
          let pkgShippedMoved = false, pkgSignedMoved = false, cancelledInterceptEscalated = false, phantomStockShortage = 0;
          if ((isSigned ? curShip.status === "signed" : curShip.status === "in_transit") && (curPkg.status === "ready_to_ship" || curPkg.status === "manual_hold")) {
            const esc = escalateAftersaleOnLogisticsAdvance(curPkg, "shipped", "快递100回推已揽收");
            curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "shipped", { shippedAt: curPkg.shippedAt ?? now, ...esc }, now, "包裹揽收状态流转并发冲突");
            pkgShippedMoved = true;
          }
          if (isSigned && curPkg.status === "shipped") {
            const esc = escalateAftersaleOnLogisticsAdvance(curPkg, "signed", "快递100回推已签收");
            curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "signed", { signedAt: now, settleEligibleAt: now + 7 * DAY_MS, ...esc }, now, "包裹签收状态流转并发冲突");
            pkgSignedMoved = true;
          }
          if ((pkgShippedMoved || pkgSignedMoved) && curPkg.assignedWeaverId) {
            const { yarnAccrualTotal } = sumPackageCraftAndYarn(curPkg);
            if (yarnAccrualTotal > 0) {
              await accrueYarnOnShippedTx(tx, {
                packageId: curPkg._id, weaverId: curPkg.assignedWeaverId,
                legalEntityId: curPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: curPkg.isReadyStockReuse, nowUtcMs: now,
              });
            }
          }
          if (curPkg.status === "cancelled_made" || curPkg.status === "cancelled_full") {
            if (curPkg.status === "cancelled_made" && curPkg.assignedWeaverId) {
              const rev = await reverseCancelledPackageWeaverStock(tx, curPkg, now);
              phantomStockShortage = rev.shortageQty;
            }
            const esc = escalateAftersaleOnLogisticsAdvance(curPkg, isSigned ? "signed" : "shipped", `已取消包裹被快递100实测${isSigned ? "签收" : "揽收"}`);
            if (esc.aftersaleState && esc.aftersaleState !== curPkg.aftersaleState) {
              curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, esc, now, "取消包裹实测揽收升格并发冲突");
              cancelledInterceptEscalated = true;
            }
          }
          const effectiveCostFen = costFen ?? curShip.shippingCostFen;
          if ((curShip.status === "in_transit" || curShip.status === "signed") && (curPkg.status === "shipped" || curPkg.status === "signed" || curPkg.status === "settled_ready" || curPkg.status === "settled") && effectiveCostFen && effectiveCostFen > 0) {
            const led = await syncShipFeeLedgerTx(tx, {
              packageId: curPkg._id, legalEntityId: curPkg.legalEntityId,
              shipFeeLedgerSeq: curShip.shipFeeLedgerSeq, shipFeeLedgerNetFen: curShip.shipFeeLedgerNetFen,
              targetFen: effectiveCostFen, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID,
              memoBase: `小程序包裹 ${curPkg._id} 快递100${isSigned ? "签收补记" : "取件"}运费扣减预充`, nowUtcMs: now, legacyEntries,
            });
            if (led.posted || curShip.shipFeeLedgerSeq !== led.nextSeq || curShip.shipFeeLedgerNetFen !== led.nextNetFen) {
              curShip = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, curShip, { shipFeeLedgerSeq: led.nextSeq, shipFeeLedgerNetFen: led.nextNetFen }, now, "运费账本状态并发冲突");
            }
          }
          if (pkgSignedMoved) await markPackageOrdersFulfilledTx(tx, curPkg, now);
          return { latestShip: curShip, latestPkg: curPkg, pkgShippedMoved, cancelledInterceptEscalated, phantomStockShortage, wasCancelledShip };
        });
        break;
      } catch (err: unknown) {
        if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 4) continue;
        throw err;
      }
    }
    if (!txRes) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递100揽收/签收回调并发冲突超过重试上限");
    if (txRes.wasCancelledShip) {
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_kd100_cancelled_ship_reconciled_${pkg._id}`,
        userId: txRes.latestPkg.assignedWeaverId ?? txRes.latestPkg.buyerUserId ?? "admin",
        role: txRes.latestPkg.assignedWeaverId ? "weaver" : "buyer",
        type: "order_issue",
        relatedId: pkg._id,
        nowUtcMs: now,
        alertSeverity: "critical",
        content: `原已取消运单（包裹 ${pkg._id}，运单 ${txRes.latestShip.trackingNo ?? "-"}，任务 ${txRes.latestShip.kuaidi100TaskId ?? "-"}）实测收到快递100 ${isSigned ? "签收" : "揽收"}回调，已自动恢复并同步包裹状态 (${txRes.latestPkg.status})，请人工核实履约与防重发`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_kd100_cancelled_ship_reconciled_${pkg._id}`,
        scene: "cancelled_shipment_picked_up_reconciled",
        nowUtcMs: now,
        payload: { packageId: pkg._id, shipmentId: txRes.latestShip._id, trackingNo: txRes.latestShip.trackingNo, taskId: txRes.latestShip.kuaidi100TaskId, state: params.state, packageStatus: txRes.latestPkg.status },
      });
    }
    if (txRes.cancelledInterceptEscalated || txRes.phantomStockShortage > 0) {
      const shortageHint = txRes.phantomStockShortage > 0 ? `；原回库现货已有 ${txRes.phantomStockShortage} 件被占用，请立即核销防超卖` : "";
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_kd100_cancel_shipped_${pkg._id}`, userId: txRes.latestPkg.assignedWeaverId ?? txRes.latestPkg.buyerUserId ?? "admin",
        role: txRes.latestPkg.assignedWeaverId ? "weaver" : "buyer", type: "after_sale", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
        content: `已取消包裹 ${pkg._id}（运单 ${txRes.latestShip.trackingNo ?? "-"}）实测被快递100${isSigned ? "签收" : "揽收"}，已自动升格售后拦截状态 (${txRes.latestPkg.aftersaleState})，请立即联系拦截或追回！${shortageHint}`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_kd100_cancel_shipped_${pkg._id}`, scene: "cancelled_package_picked_up", nowUtcMs: now,
        payload: { packageId: pkg._id, shipmentId: txRes.latestShip._id, trackingNo: txRes.latestShip.trackingNo, aftersaleState: txRes.latestPkg.aftersaleState, phantomStockShortage: txRes.phantomStockShortage },
      });
    } else if (txRes.pkgShippedMoved && txRes.latestPkg.aftersaleState === "in_transit_intercept") {
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_mp_intercept_${pkg._id}`, userId: txRes.latestPkg.assignedWeaverId ?? txRes.latestPkg.buyerUserId ?? "admin",
        role: txRes.latestPkg.assignedWeaverId ? "weaver" : "buyer", type: "after_sale", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
        content: `包裹 ${pkg._id}（运单 ${txRes.latestShip.trackingNo ?? "-"}）处于售后撤件期间被快递100实测揽收，已自动升格在途拦截，请立即联系拦截或追回！`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_mp_intercept_${pkg._id}`, scene: "mp_package_picked_up_during_aftersale", nowUtcMs: now,
        payload: { packageId: pkg._id, shipmentId: txRes.latestShip._id, trackingNo: txRes.latestShip.trackingNo },
      });
    }
    let wxStatus = txRes.latestShip.wxShippingSyncStatus;
    if (txRes.pkgShippedMoved) await updateWeaverSpeedFactorOnShipped(db, txRes.latestPkg, now);
    if (params.shippingPort && txRes.latestPkg.channel === "mp_wechat" && (txRes.pkgShippedMoved || txRes.latestShip.wxShippingSyncStatus === "pending")) {
      const syncOutcome = await syncWeChatShippingInfoBestEffort(db, { pkg: txRes.latestPkg, ship: txRes.latestShip, shippingPort: params.shippingPort, nowUtcMs: now });
      wxStatus = syncOutcome === "uploaded" || syncOutcome === "failed" ? syncOutcome : (await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id))?.wxShippingSyncStatus;
    }
    return { packageId: pkg._id, shipmentStatus: txRes.latestShip.status, packageStatus: txRes.latestPkg.status, ...(wxStatus ? { wxShippingSyncStatus: wxStatus } : {}) };
  }
  if (params.state === "settled_fee") {
    const costFen = params.shippingCostFen !== undefined ? asNonNegativeFen(params.shippingCostFen) : ship.shippingCostFen;
    let latestShip = ship;
    if (costFen !== undefined && costFen > 0) {
      let committed = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const legacyEntries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkg._id });
        const step = await db.transaction(async (tx) => {
          const freshShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship;
          if (freshShip.status === "cancelled" || freshShip.status === "lost_or_damaged") return { done: true as const, doc: freshShip };
          const wxPatch = computeWxPatch(pkg, freshShip);
          if (freshShip.status === "in_transit" || freshShip.status === "signed") {
            const led = await syncShipFeeLedgerTx(tx, {
              packageId: pkg._id, legalEntityId: pkg.legalEntityId,
              shipFeeLedgerSeq: freshShip.shipFeeLedgerSeq, shipFeeLedgerNetFen: freshShip.shipFeeLedgerNetFen,
              targetFen: costFen, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID,
              memoBase: `小程序包裹 ${pkg._id} 快递100结算回调(status=15)运费扣减预充`, nowUtcMs: now, legacyEntries,
            });
            const updated = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
              shippingCostFen: costFen, trackingNo: params.trackingNo ?? freshShip.trackingNo,
              carrierCode: mergeCarrierCode(params.carrierCode, freshShip.carrierCode),
              shipFeeLedgerSeq: led.nextSeq, shipFeeLedgerNetFen: led.nextNetFen,
              ...wxPatch,
            }, now, "settled_fee 并发冲突，触发重试");
            return { done: true as const, doc: updated };
          }
          const updated = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
            shippingCostFen: costFen, trackingNo: params.trackingNo ?? freshShip.trackingNo,
            carrierCode: mergeCarrierCode(params.carrierCode, freshShip.carrierCode),
            ...wxPatch,
          }, now, "settled_fee 预写入并发冲突，触发重试");
          return { done: true as const, doc: updated };
        }).catch((err: unknown) => {
          if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 4) return { done: false as const, doc: ship };
          throw err;
        });
        if (step.done) { latestShip = step.doc; committed = true; break; }
      }
      if (!committed) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递100结算回调并发冲突超过重试上限");
    }
    return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status };
  }
  if (params.state === "lost") {
    let latest = ship;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (latest.status !== "in_transit") break;
      const tr = await transitionDoc(db, COLLECTIONS.SHIPMENTS, latest, "lost_or_damaged", undefined, now);
      if (tr.moved && tr.doc) { latest = tr.doc; break; }
      const reloaded = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
      if (!reloaded) break;
      latest = reloaded;
      if (attempt === 4 && latest.status === "in_transit") {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递丢件状态回写并发冲突超过重试上限");
      }
    }
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_logistics_lost_${pkg._id}`, userId: pkg.assignedWeaverId ?? pkg.buyerUserId ?? "admin", role: pkg.assignedWeaverId ? "weaver" : "buyer", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
      content: `快递100回推在途丢件/损毁（包裹 ${pkg._id}，运单号 ${params.trackingNo ?? latest.trackingNo ?? "未知"}），请尽快发起丢件赔付并向快递理赔`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_logistics_lost_${pkg._id}`, scene: "kuaidi100_logistics_lost", nowUtcMs: now,
      payload: { packageId: pkg._id, shipmentId: latest._id, trackingNo: params.trackingNo ?? latest.trackingNo },
    });
    return { packageId: pkg._id, shipmentStatus: latest.status, packageStatus: pkg.status };
  }
  let curMetaShip = ship;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (curMetaShip.status === "cancelled") break;
    const nextCarrier = mergeCarrierCode(params.carrierCode, curMetaShip.carrierCode);
    const isPrePickup = curMetaShip.status === "ready_to_ship" || curMetaShip.status === "pickup_scheduled";
    const nextTrack = params.trackingNo && (isPrePickup || !curMetaShip.trackingNo) ? params.trackingNo : curMetaShip.trackingNo;
    const nextTaskId = params.taskId ?? curMetaShip.kuaidi100TaskId;
    const nextOrderId = params.orderId ?? curMetaShip.kuaidi100OrderId;
    const nextCourierName = params.courierName ?? curMetaShip.courierName;
    const nextCourierPhone = params.courierPhone ?? curMetaShip.courierPhone;
    const nextPickupCode = params.pickupCode ?? curMetaShip.pickupCode;
    const nextWx = !isPrePickup ? computeWxPatch(pkg, curMetaShip) : {};
    const shouldPromoteToScheduled = curMetaShip.status === "ready_to_ship" && Boolean(nextTaskId);
    const changed =
      shouldPromoteToScheduled ||
      nextTrack !== curMetaShip.trackingNo ||
      nextCarrier !== curMetaShip.carrierCode ||
      nextTaskId !== curMetaShip.kuaidi100TaskId ||
      nextOrderId !== curMetaShip.kuaidi100OrderId ||
      nextCourierName !== curMetaShip.courierName ||
      nextCourierPhone !== curMetaShip.courierPhone ||
      nextPickupCode !== curMetaShip.pickupCode ||
      Object.keys(nextWx).length > 0;
    if (!changed) break;
    const metaPatch = {
      trackingNo: nextTrack,
      carrierCode: nextCarrier,
      kuaidi100TaskId: nextTaskId,
      kuaidi100OrderId: nextOrderId,
      courierName: nextCourierName,
      courierPhone: nextCourierPhone,
      pickupCode: nextPickupCode,
      ...(nextTrack !== curMetaShip.trackingNo ? { labelVerifiedAt: undefined } : {}),
      ...nextWx,
    };
    const upd = shouldPromoteToScheduled
      ? await transitionDoc(db, COLLECTIONS.SHIPMENTS, curMetaShip, "pickup_scheduled", {
          ...metaPatch,
          pickupScheduledAt: curMetaShip.pickupScheduledAt ?? now,
          pickupSchedulingLockAt: undefined,
          pickupAmbiguousRetryCount: 0,
        }, now).then((tr) => ({ updated: tr.moved, doc: tr.doc }))
      : await casPatchDoc(db, COLLECTIONS.SHIPMENTS, curMetaShip, metaPatch, now);
    if (upd.updated && upd.doc) { curMetaShip = upd.doc; break; }
    const reloaded = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
    if (!reloaded) break;
    curMetaShip = reloaded;
    if (attempt === 4) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递元数据回调并发冲突超过重试上限");
    }
  }
  return { packageId: pkg._id, shipmentStatus: curMetaShip.status, packageStatus: pkg.status };
}
export async function sweepUnscheduledMpPickups(db: DbAdapter, logisticsPort: LogisticsPort, nowUtcMs: number = Date.now()) {
  const pendingShips = await db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" }, (s) => !s.kuaidi100TaskId);
  if (pendingShips.length === 0) return { retriedCount: 0, scheduledCount: 0, escalatedToManualHold: 0, errors: [] as Array<{ packageId: string; error: string }> };
  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pendingShips.map((s) => s.packageId));
  let retriedCount = 0, scheduledCount = 0, escalatedToManualHold = 0;
  const errors: Array<{ packageId: string; error: string }> = [];
  for (const s of pendingShips) {
    const pkg = pkgMap.get(s.packageId);
    if (!pkg || pkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(pkg)) continue;
    retriedCount++;
    try {
      const res = await scheduleMpPickupForShipment(db, s.packageId, logisticsPort, nowUtcMs, { pkg, ship: s });
      if (res.scheduled) scheduledCount++; if (res.movedToManualHold) escalatedToManualHold++;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ packageId: s.packageId, error: msg });
      await recordDeadLetter(db, {
        service: "kuaidi100", operation: "sweep_schedule_mp_pickup", targetId: s.packageId,
        errorMessage: msg, payload: { shipmentId: s._id }, nowUtcMs,
      });
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_kd100_sweep_err_${s.packageId}`,
        userId: pkg.assignedWeaverId ?? pkg.buyerUserId ?? "admin",
        role: pkg.assignedWeaverId ? "weaver" : "buyer",
        type: "order_issue",
        relatedId: s.packageId,
        nowUtcMs,
        alertSeverity: "critical",
        content: `小程序包裹 ${s.packageId} 定时补约快递100发生异常：${msg}，请及时核实发件状态`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_kd100_sweep_err_${s.packageId}`,
        scene: "kuaidi100_sweep_schedule_error",
        nowUtcMs,
        payload: { packageId: s.packageId, shipmentId: s._id, error: msg },
      });
    }
  }
  return { retriedCount, scheduledCount, escalatedToManualHold, errors };
}
export async function sweepPendingWeChatShippingUploads(db: DbAdapter, shippingPort?: WeChatShippingPort, nowUtcMs: number = Date.now()) {
  if (!shippingPort) return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };
  const [candidates, stuckUnresolved] = await Promise.all([
    db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { wxShippingSyncStatus: { $in: ["pending", "failed"] }, status: { $in: ["in_transit", "signed"] } },
      (s) =>
        s.fulfillMode !== "douyin_online" &&
        s.fulfillMode !== "douyin_erp" &&
        (s.wxShippingRetryCount ?? 0) < MAX_WX_SHIPPING_RETRIES &&
        Boolean(s.trackingNo?.trim()) &&
        !isUnresolvedCarrierCode(s.carrierCode, s.trackingNo),
      { orderBy: { field: "updatedAt", direction: "asc" }, limit: MAX_WX_SHIPPING_SWEEP_BATCH },
    ),
    db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { wxShippingSyncStatus: { $in: ["pending", "failed"] }, status: { $in: ["in_transit", "signed"] } },
      (s) => s.fulfillMode !== "douyin_online" && s.fulfillMode !== "douyin_erp" && (!s.trackingNo?.trim() || isUnresolvedCarrierCode(s.carrierCode, s.trackingNo)) && nowUtcMs - (s.pickedUpAt ?? s.updatedAt) >= WX_SHIPPING_UNRESOLVED_ALERT_MS,
      { orderBy: { field: "updatedAt", direction: "asc" }, limit: MAX_WX_SHIPPING_SWEEP_BATCH },
    ),
  ]);
  if (stuckUnresolved.length > 0) {
    const stuckPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, stuckUnresolved.map((s) => s.packageId));
    for (const s of stuckUnresolved) {
      const p = stuckPkgMap.get(s.packageId);
      if (p?.channel !== "mp_wechat") continue;
      const why = !s.trackingNo?.trim() ? "缺少运单号" : `承运商长期未解析（${s.carrierCode ?? "auto"}）`;
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_wx_ship_unresolved_${p._id}`, userId: p.buyerUserId ?? "admin", role: "buyer", type: "order_issue", relatedId: p._id, nowUtcMs, alertSeverity: "critical",
        reopenOnlyAfterMs: s.pickedUpAt ?? s.updatedAt,
        content: `小程序已发包裹 ${p._id} 超过 2 小时仍无法回传微信发货信息（${why}），请立即核查快递100回传并人工补录`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `ntf_wx_ship_unresolved_${p._id}`, scene: "wx_shipping_unresolved_carrier", nowUtcMs,
        payload: { packageId: p._id, shipmentId: s._id, trackingNo: s.trackingNo, carrierCode: s.carrierCode, reason: why },
      });
    }
  }
  if (candidates.length === 0) return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };
  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, candidates.map((s) => s.packageId));
  const mpItems = candidates.map((ship) => ({ pkg: pkgMap.get(ship.packageId), ship })).filter((item): item is { pkg: OrderPackageDoc; ship: ShipmentDoc } => item.pkg?.channel === "mp_wechat");
  const settled = await runBoundedSettled(mpItems, 6, ({ pkg, ship }) => syncWeChatShippingInfoBestEffort(db, { pkg, ship, shippingPort, nowUtcMs }));
  let uploadedCount = 0, failedCount = settled.rejected.length;
  for (const ok of settled.fulfilled) { if (ok.value === "uploaded") uploadedCount++; else if (ok.value === "failed") failedCount++; }
  return { checkedCount: mpItems.length, uploadedCount, failedCount };
}
export async function confirmPackageSigned(db: DbAdapter, params: { packageId: string; signedAtMs?: number; operatorId?: string; now?: number }) {
  const now = params.now ?? Date.now(), signedAt = params.signedAtMs ?? now;
  if (!Number.isSafeInteger(signedAt) || signedAt <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "签收时间戳 signedAtMs 非法");
  const settleEligibleAt = signedAt + 7 * DAY_MS;
  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
    if (pkg.status !== "shipped") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `仅在途包裹 (shipped) 可确认签收，当前状态为 ${pkg.status}`);
    const esc = escalateAftersaleOnLogisticsAdvance(pkg, "signed", "确认签收自动升级售后状态");
    const signedPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "signed", { signedAt, settleEligibleAt, ...esc }, now, "包裹签收状态竞争冲突，请重试");
    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    const finalShip = await advanceShipmentToSignedTx(tx, ship, now);
    const shipStatus = finalShip?.status ?? ship?.status;
    return { packageId: pkg._id, packageStatus: signedPkg.status, ...(shipStatus ? { shipmentStatus: shipStatus } : {}), signedAt, settleEligibleAt, fulfilledOrders: await markPackageOrdersFulfilledTx(tx, pkg, now) };
  });
}
export async function sweepSettleEligiblePackages(db: DbAdapter, nowUtcMs: number = Date.now(), params: { limit?: number } = {}) {
  const openRefundPkgIds = new Set((await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: { $in: ["pending_review", "refunding"] } })).map((r) => r.packageId)), seenSkippedIds = new Set<string>(), attemptedFailIds = new Set<string>();
  const batchLimit = Math.max(1, Math.trunc(params.limit ?? DEFAULT_SETTLE_SWEEP_LIMIT)), maxBatches = params.limit !== undefined ? 1 : 20;
  const failedPackages: Array<{ packageId: string; error: string }> = [];
  let settledReadyCount = 0;
  for (let batch = 0; batch < maxBatches; batch++) {
    const eligible = await db.findWhere<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES, { status: "signed", settleEligibleAt: { $lte: nowUtcMs } },
      (p) => { if (!p.assignedWeaverId || attemptedFailIds.has(p._id)) return false; if (openRefundPkgIds.has(p._id) || hasActiveAftersaleFreeze(p)) { seenSkippedIds.add(p._id); return false; } return true; },
      { orderBy: { field: "settleEligibleAt", direction: "asc" }, limit: batchLimit },
    );
    if (eligible.length === 0) break;
    const eligiblePkgIds = eligible.map((p) => p._id);
    const [shipMap, rejectedReviews] = await Promise.all([getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, eligiblePkgIds.map((id) => shipmentId(id))), findWhereChunked<PhotoReviewDoc>(db, COLLECTIONS.PHOTO_REVIEWS, "targetId", eligiblePkgIds, { scene: "shipment_qc", status: "rejected" })]);
    const reworkedPkgIds = new Set(rejectedReviews.map((r) => r.targetId));
    let batchSettled = 0;
    for (const pkg of eligible) {
      const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg), shipDoc = shipMap.get(shipmentId(pkg._id));
      const selfShipReimb = shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen ? shipDoc.selfShipReimbFen : ZERO_FEN;
      try {
        const moved = await db.transaction(async (tx) => {
          const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
          if (!freshPkg || freshPkg.status !== "signed" || hasActiveAftersaleFreeze(freshPkg) || !(await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "settled_ready", undefined, nowUtcMs)).moved) return false;
          await accrueSettledPackage(tx, { packageId: pkg._id, weaverId: pkg.assignedWeaverId!, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}), craftFeeFen: craftTotal, weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: yarnAccrualTotal, selfShipReimbFen: selfShipReimb, isReadyStockReuse: freshPkg.isReadyStockReuse, nowUtcMs });
          if (!reworkedPkgIds.has(pkg._id)) {
            const crUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId!, () => true, (u) => ({ ...u, creditScore: Math.min(MAX_WEAVER_CREDIT_SCORE, (u.creditScore ?? 100) + 1), updatedAt: nowUtcMs }));
            if (!crUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sweepSignedPackages.weaverMissing", weaverId: pkg.assignedWeaverId }));
          }
          return true;
        });
        if (moved) { settledReadyCount++; batchSettled++; }
      } catch (err: unknown) { attemptedFailIds.add(pkg._id); failedPackages.push({ packageId: pkg._id, error: err instanceof Error ? err.message : String(err) }); }
    }
    if (eligible.length < batchLimit || batchSettled === 0) break;
  }
  return { settledReadyCount, failedCount: failedPackages.length, failedPackages, skippedOpenRefundCount: seenSkippedIds.size };
}
export async function weaverReportTrackingNo(db: DbAdapter, params: { packageId: string; weaverId: string; trackingNo: string; carrierCode?: string; nowUtcMs?: number }): Promise<{ shipment: ShipmentDoc; labelVerifiedAt: number }> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrack = String(params.trackingNo ?? "").trim(), cleanCarrier = params.carrierCode?.trim() || undefined;
  if (cleanTrack.length < 6 || cleanTrack.length > 40) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递单号格式非法（长度须为 6-40 位）");
  return db.transaction(async (tx) => {
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    if (!pkg || pkg.assignedWeaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹运单号");
    if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可上报面单号");
    if (pkg.status !== "ready_to_ship") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许上报面单号`);
    const sId = shipmentId(pkg._id);
    let ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
    if (pkg.channel === "douyin_online" || ship?.fulfillMode === "douyin_online") {
      if (!ship || ship.status === "ready_to_ship" || (ship.status === "pickup_scheduled" && !ship.trackingNo)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "系统尚未完成抖店叫快递下单，请等待运单回传后再核对");
      if (ship.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前运单状态 ${ship.status} 无需重复上报单号`);
      if (normalizeTrackCmp(ship.trackingNo) !== normalizeTrackCmp(cleanTrack)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `扫到的面单号 ${cleanTrack} 与系统已绑定单号 ${ship.trackingNo} 不一致，请停手核对防贴错！`);
      return { shipment: await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, { carrierCode: mergeCarrierCode(cleanCarrier, ship.carrierCode), labelVerifiedAt: now }, now, "面单核验写入冲突，请重试"), labelVerifiedAt: now };
    }
    if (!ship || ship.status === "ready_to_ship" || (ship.fulfillMode === "kuaidi100_pickup" && !ship.kuaidi100TaskId)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "系统尚未完成预约上门取件下单，请等待运单回传后再核对");
    }
    if (ship.status === "pickup_scheduled") {
      if (ship.trackingNo && normalizeTrackCmp(ship.trackingNo) !== normalizeTrackCmp(cleanTrack)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `扫到的面单号 ${cleanTrack} 与系统已绑定单号 ${ship.trackingNo} 不一致，请停手核对防贴错！`);
      return { shipment: await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, { trackingNo: ship.trackingNo ?? cleanTrack, carrierCode: mergeCarrierCode(cleanCarrier, ship.carrierCode), labelVerifiedAt: now }, now, "面单核验写入冲突，请重试"), labelVerifiedAt: now };
    }
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前运单状态 ${ship.status} 无需重复上报单号`);
  });
}
export async function weaverVerifyWaybillByTrackingNo(
  db: DbAdapter,
  params: { weaverId: string; trackingNo: string; carrierCode?: string; nowUtcMs?: number },
): Promise<{ packageId: string; bagQrCode?: string; skuSummary: string; shipment: ShipmentDoc; labelVerifiedAt: number }> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrack = String(params.trackingNo ?? "").trim(), cleanCarrier = params.carrierCode?.trim() || undefined;
  if (cleanTrack.length < 6 || cleanTrack.length > 40) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "快递单号格式非法（长度须为 6-40 位）");
  const normTrack = normalizeTrackCmp(cleanTrack);
  const candidatePkgs = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    assignedWeaverId: params.weaverId,
    status: { $in: PACKAGE_STATUS_GROUPS.SEALED_VERIFY_CANDIDATES },
  });
  if (candidatePkgs.length === 0) throw new AppError(ERROR_CODES.NOT_FOUND, "当前没有待核对的已封袋包裹");
  const shipMap = await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, candidatePkgs.map((p) => shipmentId(p._id)));
  const matchedPkg = candidatePkgs.find((p) => normalizeTrackCmp(shipMap.get(shipmentId(p._id))?.trackingNo) === normTrack);
  if (!matchedPkg) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `未找到与面单号 ${cleanTrack} 匹配的待取件包裹，请核对面单或等待系统同步单号`);
  }
  if (matchedPkg.status === "cancelled_full" || matchedPkg.status === "cancelled_made" || hasActiveAftersaleFreeze(matchedPkg)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `停手！该面单 ${cleanTrack}（袋码 ${matchedPkg.bagQrCode ?? "未知"}）对应订单正在退款或已取消，请立即撤下包裹，切勿交给快递员！`);
  }
  if (matchedPkg.status !== "ready_to_ship") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `该面单 ${cleanTrack}（袋码 ${matchedPkg.bagQrCode ?? "未知"}）已被人工挂起核查，请暂缓交付快递员并联系客服！`);
  }
  const verified = await weaverReportTrackingNo(db, { packageId: matchedPkg._id, weaverId: params.weaverId, trackingNo: cleanTrack, carrierCode: cleanCarrier, nowUtcMs: now });
  const skuSummary = matchedPkg.itemsSnapshot.map((i) => `${i.skuName || i.skuCode}×${i.qty}`).join("、");
  return { packageId: matchedPkg._id, bagQrCode: matchedPkg.bagQrCode, skuSummary, shipment: verified.shipment, labelVerifiedAt: verified.labelVerifiedAt };
}
export async function weaverReportCourierNoShow(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; reason?: string; logisticsPort?: LogisticsPort; nowUtcMs?: number },
): Promise<{ mode: "auto_reship_queued" | "escalated_to_admin"; expectedPickupText: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const [pkg, ship] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId), db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId))]);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹");
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可自动换快递");
  if (pkg.status !== "ready_to_ship" || !ship || ship.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "当前包裹不在待上门取件状态，无法自动换快递");
  const cleanReason = (params.reason ?? "").trim() || "快递员未按时上门";
  if ((ship.autoReshipCount ?? 0) >= AUTO_RESHIP_MAX_COUNT) {
    const escalatedPatch = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, {
      reshipRequestedAt: ship.reshipRequestedAt ?? now,
      reshipReason: cleanReason,
      expectedPickupText: "已通知客服为您加急处理，请留意电话",
    }, now);
    if (!escalatedPatch.updated) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单状态已变更，请刷新后重试");
    }
    await ensureIdempotentAlertTicket(db, { _id: `tkt_reship_escalate_${pkg._id}`, userId: params.weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）已自动换过快递仍未上门：${cleanReason}，请运营人工跟进` });
    await emitAdminSystemAlert(db, { alertId: `alert_reship_escalate_${pkg._id}`, scene: "courier_noshow_escalated", nowUtcMs: now, payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: ship.trackingNo, reason: cleanReason } });
    return { mode: "escalated_to_admin", expectedPickupText: "已通知客服为您加急处理，请留意电话" };
  }
  if (ship.fulfillMode === "kuaidi100_pickup") {
    const nextRetry = ship.pickupRetryCount + 1;
    if (nextRetry > 2) {
      await cancelShipmentAndEscalateManualHold(db, { ship, pkg, expectedShipStatus: "pickup_scheduled", nextRetry, reason: `织女反馈快递爽约且已达重试上限：${cleanReason}`, now });
      return { mode: "escalated_to_admin", expectedPickupText: "已通知客服为您加急处理，请留意电话" };
    }
    const prevTaskId = ship.kuaidi100TaskId;
    const prevOrderId = ship.kuaidi100OrderId;
    const prevTrackingNo = ship.trackingNo;
    if (params.logisticsPort && prevTaskId) {
      try {
        await params.logisticsPort.cancelPickup(prevTaskId, `weaver_courier_noshow:${cleanReason}`, prevOrderId, "platform_prepaid");
      } catch (cancelErr: unknown) {
        const cancelMsg = cancelErr instanceof Error ? cancelErr.message : String(cancelErr);
        const cancelErrClass = classifyGatewayError(cancelErr), isTransientCancelErr = cancelErrClass !== "failed";
        await recordDeadLetter(db, { service: "kuaidi100", operation: "cancel_noshow_pickup", targetId: prevTaskId, errorMessage: cancelMsg, payload: { packageId: pkg._id, reason: cleanReason, transient: isTransientCancelErr }, nowUtcMs: now }).catch((dlErr) => console.warn("[fulfillment] dlq write failed:", dlErr));
        if (isTransientCancelErr) {
          const patchRes = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, { reshipRequestedAt: ship.reshipRequestedAt ?? now, reshipReason: `${cancelErrClass === "circuit_open" ? "取消原单熔断暂缓待重试" : "取消原单超时待重试"}：${cancelMsg}`, expectedPickupText: "正在为您重新安排快递上门，请稍候" }, now);
          if (!patchRes.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "更新爽约运单并发冲突");
          return { mode: "auto_reship_queued", expectedPickupText: "正在为您重新安排快递上门，请稍候" };
        }
        await db.transaction(async (tx) => {
          const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
          const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
          if (freshShip && freshShip.status === "pickup_scheduled") await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, { reshipRequestedAt: freshShip.reshipRequestedAt ?? now, reshipReason: `取消原单失败：${cancelMsg}`, expectedPickupText: "已通知客服为您加急处理，请留意电话" }, now, "更新爽约运单并发冲突");
          if (freshPkg && freshPkg.status === "ready_to_ship") await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "manual_hold", { preHoldStatus: "ready_to_ship" }, now, "包裹转人工挂起并发冲突");
        });
        await ensureIdempotentAlertTicket(db, { _id: `tkt_mp_pickup_hold_${pkg._id}`, userId: params.weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `包裹 ${pkg._id}（原运单 ${prevTrackingNo ?? "-"}，任务 ${prevTaskId}）取消爽约原单失败（${cancelMsg}），已保留原运单并挂起人工处理防双单` });
        await emitAdminSystemAlert(db, { alertId: `alert_mp_pickup_hold_${pkg._id}`, scene: "mp_pickup_manual_hold", nowUtcMs: now, payload: { packageId: pkg._id, shipmentId: ship._id, taskId: prevTaskId, reason: cancelMsg } });
        return { mode: "escalated_to_admin", expectedPickupText: "已通知客服为您加急处理，请留意电话" };
      }
    }
    let resetShipDoc: ShipmentDoc | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const curShip = attempt === 0 ? ship : await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
      if (!curShip) throw new AppError(ERROR_CODES.NOT_FOUND, "运单不存在");
      if (curShip.status === "ready_to_ship" && !curShip.kuaidi100TaskId) {
        resetShipDoc = curShip;
        break;
      }
      if (curShip.status !== "pickup_scheduled") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `运单状态已变更为 ${curShip.status}，无法重新安排上门取件`);
      }
      if (prevTaskId && curShip.kuaidi100TaskId && curShip.kuaidi100TaskId !== prevTaskId) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单任务已更新，请刷新后重试");
      }
      const trackToVoid = curShip.trackingNo ?? prevTrackingNo;
      const sTr = await transitionDoc(db, COLLECTIONS.SHIPMENTS, curShip, "ready_to_ship", {
        pickupRetryCount: curShip.pickupRetryCount + 1, autoReshipCount: (curShip.autoReshipCount ?? 0) + 1,
        reshipRequestedAt: now, reshipReason: cleanReason, ...CLEAR_PICKUP_TASK_PATCH,
        ...(trackToVoid ? { voidedTrackingNos: [...new Set([...(curShip.voidedTrackingNos ?? []), trackToVoid])] } : {}),
        expectedPickupText: "已为您取消原约件并重新安排上门取件",
      }, now);
      if (sTr.moved && sTr.doc) {
        resetShipDoc = sTr.doc;
        break;
      }
    }
    if (!resetShipDoc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单状态已并发变更，请刷新后重试");
    }
    let escalated = false;
    if (params.logisticsPort) {
      const reSched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now, { pkg, ship: resetShipDoc, skipRetryIncrementOnError: true });
      if (reSched.movedToManualHold) escalated = true;
    }
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, userId: params.weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
      content: `小程序包裹 ${pkg._id}（原运单 ${prevTrackingNo ?? "-"}）织女反馈快递员未上门取件（${cleanReason}），${escalated ? "自动重约失败已升级人工挂起" : "已自动取消原单并触发重约"}`,
    });
    await emitAdminSystemAlert(db, { alertId: `alert_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, scene: "courier_noshow_reship", nowUtcMs: now, payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: prevTrackingNo, reason: cleanReason, escalated } });
    return escalated
      ? { mode: "escalated_to_admin", expectedPickupText: "已通知客服为您加急处理，请留意电话" }
      : { mode: "auto_reship_queued", expectedPickupText: "已为您取消原约件并重新安排上门取件" };
  }
  const nextEta = "已通知客服为您加急处理，请留意电话";
  await mustCasPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, { reshipRequestedAt: ship.reshipRequestedAt ?? now, reshipReason: cleanReason, expectedPickupText: nextEta }, now, "运单状态已变更，请刷新后重试", (cur) => cur.status === "pickup_scheduled");
  await ensureIdempotentAlertTicket(db, { _id: `tkt_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, userId: params.weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）织女反馈快递员未上门取件：${cleanReason}，已排队自动换快递并同步告警客服` });
  await emitAdminSystemAlert(db, { alertId: `alert_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, scene: "courier_noshow_reship", nowUtcMs: now, payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: ship.trackingNo, reason: cleanReason } });
  return { mode: "auto_reship_queued", expectedPickupText: nextEta };
}
export async function weaverResolveEarlyRefundChoice(
  db: DbAdapter, params: { packageId: string; weaverId: string; choice: "release_new" | "keep_as_stock"; nowUtcMs?: number },
): Promise<{ status: "cancelled_full" | "cancelled_made"; stockRegistered: boolean; pendingQcForStock?: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹");
  if (pkg.status !== "making" || !pkg.earlyRefundPendingAt) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前无需确认退单去向");
  const targetStatus: "cancelled_full" | "cancelled_made" = params.choice === "release_new" ? "cancelled_full" : "cancelled_made";
  let approvedQcReviews: PhotoReviewDoc[] = [], styleMap = new Map<string, StyleDoc>();
  if (targetStatus === "cancelled_made") {
    const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
    [approvedQcReviews, styleMap] = await Promise.all([
      db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "shipment_qc", targetId: pkg._id, status: "approved" }, undefined, { limit: 1 }),
      uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
    ]);
  }
  const hasRestockable = targetStatus === "cancelled_made" && pkg.itemsSnapshot.some((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
  let stockRegistered = false;
  await db.transaction(async (tx) => {
    const keptQcPatch = targetStatus === "cancelled_made" && approvedQcReviews.length === 0 && hasRestockable ? { pendingStockQcAt: now } : {};
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, targetStatus, { ...(targetStatus === "cancelled_full" ? { assignedWeaverId: undefined } : {}), queueSeq: undefined, stallPromptedAt: undefined, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const, ...keptQcPatch }, now, "订单状态已变更，请刷新");
    if (targetStatus === "cancelled_made" && approvedQcReviews.length > 0) stockRegistered = await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { status: targetStatus, stockRegistered, ...(targetStatus === "cancelled_made" && !stockRegistered ? { pendingQcForStock: true } : {}) };
}
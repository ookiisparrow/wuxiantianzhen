import crypto from "node:crypto";
import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, PACKAGE_STATUS_GROUPS, AppError, ERROR_CODES, ZERO_FEN, addAwakeHoursCst,
  asDispatchOfferId, asPackageId, asBagStickerBatchId, asTrackingNo, asUserId, classifyGatewayError, computeDoudianPickupSchedule, inferCarrierCodeFromTrackingNo,
  type BagStickerDoc, type DispatchOfferDoc, type Fen, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type StyleDoc, type UserDoc, type UserId,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBoundedSettled } from "../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { bagStickerId, dispatchOfferId, newReviewId, shipmentId } from "../kit/ids.ts";
import { accrueSettledPackage, accrueYarnOnShippedTx } from "../kit/ledger.ts";
import {
  advanceShipmentToSignedTx, casPatchDoc, escalateAftersaleOnLogisticsAdvance, hasActiveAftersaleFreeze,
  markPackageOrdersFulfilledTx, mustCasPatchDoc, sumPackageCraftAndYarn,
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { recordDeadLetter } from "../kit/resilience.ts";
import { updateWeaverSpeedFactorOnShipped } from "../kit/speed.ts";
import { isRestockablePackageItem, restockFilteredItemsTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, replaceShipmentOnResealTx, revokeActiveDispatchOfferTx, transitionDoc } from "../kit/transition.ts";
import type { LogisticsPort, WeChatShippingPort } from "../ports/index.ts";
import { submitKeptStockQcWork } from "./fulfillment/keptStock.ts";
import { handleKuaidi100Webhook } from "./fulfillment/kuaidi100Webhook.ts";
import {
  MIN_REVIEWER_DWELL_MS, adminArbitratePhotoReview, authenticateReviewerAccount,
  formatPackageItemsSummary, getBlindReviewCardForReviewer, listPendingReviewsForReviewer, listReviewerHistory,
  submitReviewerDecision, sweepPhotoReviewSla, upsertReviewerAccount,
  type BlindPendingReviewItem,
} from "./fulfillment/photoReviewOps.ts";
import { cancelShipmentAndEscalateManualHold, scheduleMpPickupForShipment } from "./fulfillment/pickupOps.ts";
import {
  CLEAR_PICKUP_TASK_PATCH, MAX_WX_SHIPPING_RETRIES, isUnresolvedCarrierCode,
  mergeCarrierCode, normalizeCarrierOrKeep, syncWeChatShippingInfoBestEffort,
} from "./fulfillment/sharedHelpers.ts";

export {
  MIN_REVIEWER_DWELL_MS, adminArbitratePhotoReview, authenticateReviewerAccount,
  getBlindReviewCardForReviewer, handleKuaidi100Webhook, listPendingReviewsForReviewer,
  listReviewerHistory, scheduleMpPickupForShipment, submitReviewerDecision,
  sweepPhotoReviewSla, upsertReviewerAccount, type BlindPendingReviewItem,
};

const MAX_WX_SHIPPING_SWEEP_BATCH = 30;
const WX_SHIPPING_UNRESOLVED_ALERT_MS = 2 * HOUR_MS;
const DEFAULT_SETTLE_SWEEP_LIMIT = 500;
const MAX_WEAVER_CREDIT_SCORE = 130;

const isSampledForFullQc = (pkgId: string): boolean => {
  const hex = crypto.createHash("sha256").update(pkgId).digest("hex").slice(0, 8);
  return (Number.parseInt(hex, 16) % 100) < 20;
};
const normalizeTrackCmp = (t?: string): string => String(t ?? "").trim().toUpperCase();
const HANDWRITTEN_BAG_CODE_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EMERGENCY_BAG_CODE_RE = /^EMG-[A-Za-z0-9_-]{4,48}$/i;
function resolveWeaverShortCode(weaver: Pick<UserDoc, "_id" | "weaverNo"> | null | undefined, weaverId: UserId): string {
  const rawNo = String(weaver?.weaverNo ?? "").trim();
  if (/^[A-Z]{2}\d{5}$/i.test(rawNo)) return rawNo.toUpperCase();
  const alnumNo = rawNo.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (alnumNo) return alnumNo.slice(0, 12);
  return String(weaverId).replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(-8) || "WEAVER";
}

async function prepareReadyShipmentDoc(
  db: DbAdapter, pkg: OrderPackageDoc, weaverId: UserId, sealedPhotoFileId: string, pickupWindow: string | undefined, nowUtcMs: number, selfDropoffTrackingNo?: string, standardSelfShipReimbFen?: Fen, selfDropoffCarrierCode?: string,
): Promise<{ shipDoc: ShipmentDoc; isSelfShipped: boolean; weaver: UserDoc | null }> {
  const [weaver, primaryOrder] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
    pkg.channel === "mp_wechat" && pkg.orderIds[0] ? db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]) : Promise.resolve(null),
  ]);
  const fulfillMode: ShipmentDoc["fulfillMode"] = pkg.channel === "douyin_online" ? "douyin_online" : weaver?.shippingMode === "self_dropoff" ? "weaver_self_ship" : "kuaidi100_pickup";
  const senderAddr = await resolveDefaultWeaverSendAddress(db, { _id: weaverId, defaultSendAddrId: weaver?.defaultSendAddrId });
  const cleanSelfTrackRaw = selfDropoffTrackingNo?.trim() || undefined;
  const cleanSelfTrack = cleanSelfTrackRaw ? asTrackingNo(cleanSelfTrackRaw) : undefined;
  const isSelfShipped = fulfillMode === "weaver_self_ship" && Boolean(cleanSelfTrack);
  if (fulfillMode === "weaver_self_ship" && !cleanSelfTrack) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "自寄模式封袋发货必须填写快递单号");
  }
  const resolvedSelfCarrier = isSelfShipped
    ? (normalizeCarrierOrKeep(selfDropoffCarrierCode) ?? inferCarrierCodeFromTrackingNo(cleanSelfTrack))
    : undefined;
  const douyinSched = pkg.channel === "douyin_online" ? computeDoudianPickupSchedule({ nowUtcMs, promisedShipDeadlineAt: pkg.promisedShipDeadlineAt, doudianRiskTags: pkg.doudianRiskTags }) : undefined;
  return {
    isSelfShipped,
    weaver: weaver ?? null,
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
  p: { pkg: OrderPackageDoc; weaverId: UserId; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; extraPkgPatch?: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>; conflictMsg: string; archivedReview?: PhotoReviewDoc; now: number },
): Promise<{ status: OrderPackageDoc["status"]; bagQrCode: string; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  if (hasActiveAftersaleFreeze(p.pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  const rawBagCode = p.bagStickerCode.trim();
  const isAlreadyEmg = EMERGENCY_BAG_CODE_RE.test(rawBagCode);
  if (!isAlreadyEmg && !HANDWRITTEN_BAG_CODE_RE.test(rawBagCode)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "袋码格式非法，请输入 1-40 位字母、数字、短横线或下划线");
  const { shipDoc, isSelfShipped, weaver } = await prepareReadyShipmentDoc(db, p.pkg, p.weaverId, p.sealedPhotoFileId, p.pickupWindow, p.now, p.selfDropoffTrackingNo, p.standardSelfShipReimbFen, p.selfDropoffCarrierCode);
  const candidateEmgCode = isAlreadyEmg ? rawBagCode.toUpperCase() : `EMG-${resolveWeaverShortCode(weaver, p.weaverId)}-${rawBagCode.toUpperCase()}`;
  const collidingPkgs = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { assignedWeaverId: p.weaverId },
    (other) => other._id !== p.pkg._id && (other.bagQrCode === rawBagCode || other.bagQrCode === candidateEmgCode),
    { limit: 1 },
  );
  const txOutcome = await db.transaction(async (tx): Promise<{ status: OrderPackageDoc["status"]; bagQrCode: string; heldRiskReason?: string; latestPkg: OrderPackageDoc; latestShip: ShipmentDoc; usedEmergencyBagCode?: boolean }> => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id);
    if (!freshPkg || freshPkg.assignedWeaverId !== p.weaverId || freshPkg.status !== p.pkg.status) throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    if (hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
    const stk = await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(rawBagCode));
    let finalBagCode = rawBagCode;
    let usedEmergencyBagCode = false;
    if (stk) {
      if (stk.weaverId !== p.weaverId || stk.status !== "unused") throw new AppError(ERROR_CODES.FORBIDDEN, `袋码贴纸不可用或不属于当前织女：${rawBagCode}`);
      await mustTransitionDoc(tx, COLLECTIONS.BAG_STICKERS, stk, "bound", { boundPackageId: p.pkg._id, boundAt: p.now }, p.now, `袋码贴纸已被并发绑定：${rawBagCode}`);
    } else {
      finalBagCode = candidateEmgCode;
      if (collidingPkgs.some((other) => other.bagQrCode === finalBagCode)) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `手写袋码 ${finalBagCode} 已被其他包裹使用，请换一个新编号`);
      }
      const existingEmgStk = finalBagCode === rawBagCode ? null : await tx.get<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, bagStickerId(finalBagCode));
      if (existingEmgStk) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `手写袋码 ${finalBagCode} 已被使用，请换一个新编号`);
      }
      const insertedEmg = await tx.insert<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, {
        _id: bagStickerId(finalBagCode), code: finalBagCode, weaverId: p.weaverId, batchId: asBagStickerBatchId("EMERGENCY_HANDWRITTEN"), status: "bound", boundPackageId: p.pkg._id, boundAt: p.now, version: 1,
      });
      if (!insertedEmg.inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `手写袋码 ${finalBagCode} 已被并发绑定，请换一个新编号`);
      usedEmergencyBagCode = true;
    }
    const readyPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "ready_to_ship", { bagQrCode: finalBagCode, queueSeq: undefined, ...p.extraPkgPatch }, p.now, p.conflictMsg);
    if (p.archivedReview) await tx.insert(COLLECTIONS.PHOTO_REVIEWS, p.archivedReview);
    const prevShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipDoc._id);
    const mergedVoided = [...new Set([...(prevShip?.voidedTrackingNos ?? []), ...(prevShip?.trackingNo && prevShip.trackingNo !== shipDoc.trackingNo ? [prevShip.trackingNo] : []), ...(shipDoc.voidedTrackingNos ?? [])])];
    const finalShipDoc: ShipmentDoc = mergedVoided.length > 0 ? { ...shipDoc, voidedTrackingNos: mergedVoided } : shipDoc;
    const targetShipDoc: ShipmentDoc = freshPkg.pendingRiskHoldReason && isSelfShipped ? { ...finalShipDoc, status: "ready_to_ship", pickedUpAt: undefined, wxShippingSyncStatus: undefined } : finalShipDoc;
    const shipOk = prevShip
      ? await replaceShipmentOnResealTx(tx, prevShip.version, targetShipDoc)
      : (await tx.insert(COLLECTIONS.SHIPMENTS, targetShipDoc)).inserted ? { updated: true, doc: targetShipDoc } : { updated: false, doc: null };
    if (!shipOk.updated || !shipOk.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    if (freshPkg.pendingRiskHoldReason) return { status: "manual_hold", bagQrCode: finalBagCode, heldRiskReason: freshPkg.pendingRiskHoldReason, latestPkg: await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, readyPkg, "manual_hold", { preHoldStatus: "ready_to_ship" }, p.now, p.conflictMsg), latestShip: shipOk.doc, usedEmergencyBagCode };
    if (isSelfShipped) {
      const shippedPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, readyPkg, "shipped", { shippedAt: p.now }, p.now, p.conflictMsg);
      const { yarnAccrualTotal } = sumPackageCraftAndYarn(shippedPkg);
      if (yarnAccrualTotal > 0) await accrueYarnOnShippedTx(tx, { packageId: shippedPkg._id, weaverId: p.weaverId, legalEntityId: shippedPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: shippedPkg.isReadyStockReuse, nowUtcMs: p.now });
      return { status: "shipped", bagQrCode: finalBagCode, latestPkg: shippedPkg, latestShip: shipOk.doc, usedEmergencyBagCode };
    }
    return { status: "ready_to_ship", bagQrCode: finalBagCode, latestPkg: readyPkg, latestShip: shipOk.doc, usedEmergencyBagCode };
  });
  let finalStatus: OrderPackageDoc["status"] = txOutcome.status;
  if (txOutcome.usedEmergencyBagCode) {
    await ensureIdempotentAlertTicket(db, { _id: `tkt_emg_bag_${p.pkg._id}`, userId: "admin", role: "admin", type: "order_issue", relatedId: p.pkg._id, nowUtcMs: p.now, alertSeverity: "warn", content: `织女在包裹 ${p.pkg._id} 使用应急手写袋码 ${txOutcome.bagQrCode} 封袋，请运营复核并及时补寄袋码贴纸` });
  }
  if (txOutcome.heldRiskReason) {
    await ensureIdempotentAlertTicket(db, { _id: `tkt_seal_risk_hold_${p.pkg._id}`, userId: "admin", role: "admin", type: "order_issue", relatedId: p.pkg._id, nowUtcMs: p.now, alertSeverity: "critical", content: `包裹 ${p.pkg._id} 已封袋但制作期间存在未核销风险变更（${txOutcome.heldRiskReason}），已自动拦截并挂起为 manual_hold，请客服核实后再放行发件` });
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
  return { status: finalStatus, bagQrCode: txOutcome.bagQrCode, expectedPickupText: shipDoc.expectedPickupText, dispatchEligibleAt: shipDoc.dispatchEligibleAt };
}

export async function submitFinishedWork(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; photoSlots: { frontOnScaleCard: string; sidePlumpness: string }; imageHashes: string[]; bagStickerCode?: string; sealedPhotoFileId?: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; reviewSlaHours?: number; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ nextStatus: OrderPackageDoc["status"]; reviewId?: string; duplicateFlagged?: boolean; bagQrCode?: string; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkgId = asPackageId(params.packageId), weaverId = asUserId(params.weaverId);
  let pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
  const isKeptStockQc = Boolean(pkg && pkg.assignedWeaverId === weaverId && pkg.status === "cancelled_made" && pkg.pendingStockQcAt);
  if (!pkg || pkg.assignedWeaverId !== weaverId || (!isKeptStockQc && pkg.status !== "making")) throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not in making state for this weaver");
  if (!isKeptStockQc && hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, pkg.earlyRefundPendingAt ? "该订单已收到买家退单，请先确认退单去向，暂不可提交成品" : "该订单当前处于买家退款售后审核冻结中，暂不可提交成品");
  if (!isKeptStockQc && pkg.queueSeq !== 1) {
    await compactWeaverQueue(db, weaverId, now);
    pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
    if (!pkg || pkg.assignedWeaverId !== weaverId || pkg.status !== "making" || pkg.queueSeq !== 1) throw new AppError(ERROR_CODES.FORBIDDEN, "请先完成队首（第 1 单）制作并提交成品，再推进后续订单");
  }
  if (!params.photoSlots?.frontOnScaleCard || !params.photoSlots?.sidePlumpness) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "必须上传齐 2 张标准机位照（正面压刻度比对卡 / 侧面饱满度）");
  const cleanHashes = (Array.isArray(params.imageHashes) ? params.imageHashes : []).map((h) => String(h ?? "").trim()).filter(Boolean);
  const duplicateFlag = cleanHashes.length > 0 && (await db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { imageHashes: { $in: cleanHashes } }, (r) => r.targetId !== pkg!._id)).length > 0;
  const customEmbroideryText = pkg.itemsSnapshot.map((i) => i.customSpec?.text?.trim()).filter(Boolean).join(" / ") || undefined;
  const itemsSummary = formatPackageItemsSummary(pkg);
  const baseReview = {
    scene: "shipment_qc" as const, targetId: pkg._id, weaverId, skuCode: pkg.itemsSnapshot[0]?.skuCode,
    ...(itemsSummary ? { itemsSummary } : {}),
    ...(customEmbroideryText ? { customEmbroideryText } : {}),
    photoSlots: { frontOnScaleCard: params.photoSlots.frontOnScaleCard, sidePlumpness: params.photoSlots.sidePlumpness },
    photoFileIds: [params.photoSlots.frontOnScaleCard, params.photoSlots.sidePlumpness], imageHashes: cleanHashes, isCalibrationSample: false, voteCount: 0, version: 1, createdAt: now,
  };
  const weaverDoc = pkg.reviewMode !== "required" && cleanHashes.length > 0 ? await db.get<UserDoc>(COLLECTIONS.USERS, weaverId) : null;
  const effectiveReviewMode: OrderPackageDoc["reviewMode"] = (weaverDoc?.qcRejectCooldownOrders ?? 0) > 0 ? "required" : pkg.reviewMode;
  const canSkipReview = cleanHashes.length > 0 && (effectiveReviewMode === "skip" || (effectiveReviewMode === "sampled" && !isSampledForFullQc(pkg._id)));
  if (isKeptStockQc) return submitKeptStockQcWork(db, { pkg, baseReview, canSkipReview, duplicateFlag, reviewSlaHours: params.reviewSlaHours, now });
  if (canSkipReview && !duplicateFlag) {
    const hasSticker = Boolean(params.bagStickerCode), hasSealPhoto = Boolean(params.sealedPhotoFileId);
    if (hasSticker !== hasSealPhoto) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "免审直发需同时扫袋码贴纸并上传封签留底照");
    const archivedReviewId = newReviewId();
    const archivedReview: PhotoReviewDoc = { ...baseReview, _id: archivedReviewId, duplicateFlag: false, requiredVotes: 0, slaDeadlineAt: now, status: "archived_skip", finalDecisionBy: "system_skip_archive", decidedAt: now };
    if (hasSticker && hasSealPhoto) {
      const res = await finalizeSealAndDispatchShipment(db, {
        pkg, weaverId, bagStickerCode: params.bagStickerCode!, sealedPhotoFileId: params.sealedPhotoFileId!, pickupWindow: params.pickupWindow,
        selfDropoffTrackingNo: params.selfDropoffTrackingNo, selfDropoffCarrierCode: params.selfDropoffCarrierCode, standardSelfShipReimbFen: params.standardSelfShipReimbFen, logisticsPort: params.logisticsPort, shippingPort: params.shippingPort,
        extraPkgPatch: { stallPromptedAt: undefined, lastProgressAt: now }, conflictMsg: "包裹状态已变更，无法重复提交成品", archivedReview, now,
      });
      return { reviewId: archivedReviewId, nextStatus: res.status, bagQrCode: res.bagQrCode, ...(res.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}), ...(res.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: res.dispatchEligibleAt } : {}) };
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
      _id: `tkt_qc_dup_${revId}`, userId: weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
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

export async function sealAndSubmitShipment(
  db: DbAdapter, params: { packageId: string; weaverId: string; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ status: OrderPackageDoc["status"]; bagQrCode?: string; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId)), weaverId = asUserId(params.weaverId);
  if (!pkg || pkg.assignedWeaverId !== weaverId || pkg.status !== "awaiting_seal") throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not awaiting seal for this weaver");
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  const res = await finalizeSealAndDispatchShipment(db, {
    pkg, weaverId, bagStickerCode: params.bagStickerCode, sealedPhotoFileId: params.sealedPhotoFileId, pickupWindow: params.pickupWindow,
    selfDropoffTrackingNo: params.selfDropoffTrackingNo, selfDropoffCarrierCode: params.selfDropoffCarrierCode, standardSelfShipReimbFen: params.standardSelfShipReimbFen, logisticsPort: params.logisticsPort, shippingPort: params.shippingPort, conflictMsg: "包裹状态已变更，无法重复封袋提交", now,
  });
  return { status: res.status, bagQrCode: res.bagQrCode, ...(res.expectedPickupText ? { expectedPickupText: res.expectedPickupText } : {}), ...(res.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: res.dispatchEligibleAt } : {}) };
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
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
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
    const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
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
      return { shipment: await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, { trackingNo: ship.trackingNo ?? asTrackingNo(cleanTrack), carrierCode: mergeCarrierCode(cleanCarrier, ship.carrierCode), labelVerifiedAt: now }, now, "面单核验写入冲突，请重试"), labelVerifiedAt: now };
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
  const now = params.nowUtcMs ?? Date.now(), weaverId = asUserId(params.weaverId);
  const [pkg, ship] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId)), db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(params.packageId))]);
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
    await ensureIdempotentAlertTicket(db, { _id: `tkt_reship_escalate_${pkg._id}`, userId: weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）已自动换过快递仍未上门：${cleanReason}，请运营人工跟进` });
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
        await ensureIdempotentAlertTicket(db, { _id: `tkt_mp_pickup_hold_${pkg._id}`, userId: weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `包裹 ${pkg._id}（原运单 ${prevTrackingNo ?? "-"}，任务 ${prevTaskId}）取消爽约原单失败（${cancelMsg}），已保留原运单并挂起人工处理防双单` });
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
      _id: `tkt_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, userId: weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical",
      content: `小程序包裹 ${pkg._id}（原运单 ${prevTrackingNo ?? "-"}）织女反馈快递员未上门取件（${cleanReason}），${escalated ? "自动重约失败已升级人工挂起" : "已自动取消原单并触发重约"}`,
    });
    await emitAdminSystemAlert(db, { alertId: `alert_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, scene: "courier_noshow_reship", nowUtcMs: now, payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: prevTrackingNo, reason: cleanReason, escalated } });
    return escalated
      ? { mode: "escalated_to_admin", expectedPickupText: "已通知客服为您加急处理，请留意电话" }
      : { mode: "auto_reship_queued", expectedPickupText: "已为您取消原约件并重新安排上门取件" };
  }
  const nextEta = "已通知客服为您加急处理，请留意电话";
  await mustCasPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, { reshipRequestedAt: ship.reshipRequestedAt ?? now, reshipReason: cleanReason, expectedPickupText: nextEta }, now, "运单状态已变更，请刷新后重试", (cur) => cur.status === "pickup_scheduled");
  await ensureIdempotentAlertTicket(db, { _id: `tkt_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, userId: weaverId, role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: now, alertSeverity: "critical", content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）织女反馈快递员未上门取件：${cleanReason}，已排队自动换快递并同步告警客服` });
  await emitAdminSystemAlert(db, { alertId: `alert_reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, scene: "courier_noshow_reship", nowUtcMs: now, payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: ship.trackingNo, reason: cleanReason } });
  return { mode: "auto_reship_queued", expectedPickupText: nextEta };
}

export async function weaverResolveEarlyRefundChoice(
  db: DbAdapter, params: { packageId: string; weaverId: string; choice: "release_new" | "keep_as_stock"; nowUtcMs?: number },
): Promise<{ status: "cancelled_full" | "cancelled_made"; stockRegistered: boolean; pendingQcForStock?: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "无权操作该包裹");
  if (pkg.status !== "making" || !pkg.earlyRefundPendingAt) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前无需确认退单去向");
  const targetStatus: "cancelled_full" | "cancelled_made" = params.choice === "release_new" ? "cancelled_full" : "cancelled_made";
  let approvedQcReviews: PhotoReviewDoc[] = [], styleMap = new Map<string, StyleDoc>(), activeOffers: DispatchOfferDoc[] = [];
  if (targetStatus === "cancelled_full") {
    activeOffers = await db.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, { packageId: pkg._id }, (o) => o.status === "accepted" || o.status === "pending");
  }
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
    if (targetStatus === "cancelled_full") {
      const offerIds = new Set<string>(activeOffers.map((o) => o._id));
      if (pkg.attemptCount >= 1) offerIds.add(dispatchOfferId(pkg._id, pkg.attemptCount));
      for (const offId of offerIds) {
        await revokeActiveDispatchOfferTx(tx, asDispatchOfferId(offId), "cancelled", now, { allowPending: true });
      }
    }
    if (targetStatus === "cancelled_made" && approvedQcReviews.length > 0) stockRegistered = await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { status: targetStatus, stockRegistered, ...(targetStatus === "cancelled_made" && !stockRegistered ? { pendingQcForStock: true } : {}) };
}

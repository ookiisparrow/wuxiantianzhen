import crypto from "node:crypto";
import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, PACKAGE_STATUS_GROUPS, AppError, ERROR_CODES, ZERO_FEN,
  asPackageId, asBagStickerBatchId, asTrackingNo, asUserId, classifyGatewayError, computeDoudianPickupSchedule, inferCarrierCodeFromTrackingNo,
  type BagStickerDoc, type Fen, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type StyleDoc, type UserDoc, type UserId,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { runBoundedSettled } from "../kit/concurrency.ts";
import { findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite } from "../kit/db.ts";
import { bagStickerId, shipmentId } from "../kit/ids.ts";
import { accrueSettledPackage, accrueYarnOnShippedTx } from "../kit/ledger.ts";
import {
  advanceShipmentToSignedTx, casPatchDoc, escalateAftersaleOnLogisticsAdvance, getPickupGeneration, hasActiveAftersaleFreeze, isKeptStockQcPkg,
  isVoidedTrackingNo, markPackageOrdersFulfilledTx, mustCasPatchDoc, reversePackageInTx, sumPackageCraftAndYarn, voidedTrackingPatch,
} from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { BatchSystemicFaultTracker, isSystemicDbIoError, recordDeadLetter } from "../kit/resilience.ts";
import { applyShippedWeaverStatsBatch } from "../kit/speed.ts";
import { isRestockablePackageItem, restockFilteredItemsTx } from "../kit/stockLock.ts";
import { insertPhotoReviewTx, mustTransitionDoc, replaceShipmentOnResealTx, transitionDoc } from "../kit/transition.ts";
import type { LogisticsPort, WeChatShippingPort } from "../ports/index.ts";
import { submitKeptStockQcWork } from "./fulfillment/keptStock.ts";
import { handleKuaidi100Webhook } from "./fulfillment/kuaidi100Webhook.ts";
import { buildShipmentPhotoReviewDoc } from "./fulfillment/photoReviewOps.ts";
import { cancelShipmentAndEscalateManualHold, scheduleMpPickupForShipment } from "./fulfillment/pickupOps.ts";
import {
  CLEAR_PICKUP_TASK_PATCH, MAX_WX_SHIPPING_RETRIES, isUnresolvedCarrierCode,
  mergeCarrierCode, normalizeCarrierOrKeep, syncWeChatShippingInfoBestEffort,
} from "./fulfillment/sharedHelpers.ts";

export { handleKuaidi100Webhook, scheduleMpPickupForShipment };
export * from "./fulfillment/photoReviewOps.ts";

const MAX_WX_SHIPPING_SWEEP_BATCH = 30;
const WX_SHIPPING_UNRESOLVED_ALERT_MS = 2 * HOUR_MS;
const DEFAULT_SETTLE_SWEEP_LIMIT = 500;
const COURIER_NOSHOW_ADMIN_TEXT = "已通知客服为您加急处理，请留意电话";
async function emitFulfillmentAlert(
  db: DbReadWrite,
  p: { key: string; alertId?: string; userId: UserId | "admin"; role: "weaver" | "buyer" | "admin"; relatedId: string; scene: string; content: string; payload: Record<string, unknown>; nowUtcMs: number; alertSeverity?: "warn" | "critical"; reopenOnlyAfterMs?: number },
): Promise<void> {
  await ensureIdempotentAlertTicket(db, {
    _id: `tkt_${p.key}`, userId: p.userId, role: p.role, type: "order_issue", relatedId: p.relatedId,
    nowUtcMs: p.nowUtcMs, alertSeverity: p.alertSeverity ?? "critical",
    ...(p.reopenOnlyAfterMs !== undefined ? { reopenOnlyAfterMs: p.reopenOnlyAfterMs } : {}),
    content: p.content,
  });
  await emitAdminSystemAlert(db, { alertId: p.alertId ?? `alert_${p.key}`, scene: p.scene, nowUtcMs: p.nowUtcMs, payload: p.payload });
}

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

type SealChannelSpec =
  | { readonly channel: "douyin_online"; readonly fulfillMode: "douyin_online"; readonly isSelfShipped: false; readonly needsReceiverAddr: false; readonly computeDouyinSchedule: true; readonly postSealAction: "none" }
  | { readonly channel: "mp_wechat"; readonly fulfillMode: "weaver_self_ship"; readonly isSelfShipped: true; readonly needsReceiverAddr: true; readonly computeDouyinSchedule: false; readonly postSealAction: "wx_self_ship_sync" }
  | { readonly channel: "mp_wechat"; readonly fulfillMode: "kuaidi100_pickup"; readonly isSelfShipped: false; readonly needsReceiverAddr: true; readonly computeDouyinSchedule: false; readonly postSealAction: "schedule_mp_pickup" };

function resolveSealChannelSpec(channel: OrderPackageDoc["channel"], shippingMode: UserDoc["shippingMode"]): SealChannelSpec {
  switch (channel) {
    case "douyin_online":
      return { channel: "douyin_online", fulfillMode: "douyin_online", isSelfShipped: false, needsReceiverAddr: false, computeDouyinSchedule: true, postSealAction: "none" };
    case "mp_wechat":
      return shippingMode === "self_dropoff"
        ? { channel: "mp_wechat", fulfillMode: "weaver_self_ship", isSelfShipped: true, needsReceiverAddr: true, computeDouyinSchedule: false, postSealAction: "wx_self_ship_sync" }
        : { channel: "mp_wechat", fulfillMode: "kuaidi100_pickup", isSelfShipped: false, needsReceiverAddr: true, computeDouyinSchedule: false, postSealAction: "schedule_mp_pickup" };
    default: {
      const _exhaustive: never = channel;
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `不支持的封袋渠道：${String(_exhaustive)}`);
    }
  }
}

async function prepareReadyShipmentDoc(
  db: DbAdapter,
  p: { pkg: OrderPackageDoc; weaverId: UserId; sealedPhotoFileId: string; pickupWindow?: string; nowUtcMs: number; selfDropoffTrackingNo?: string; standardSelfShipReimbFen?: Fen; selfDropoffCarrierCode?: string; preloadedWeaver?: UserDoc | null },
): Promise<{ shipDoc: ShipmentDoc; spec: SealChannelSpec; weaver: UserDoc | null }> {
  const weaver = p.preloadedWeaver !== undefined ? p.preloadedWeaver : await db.get<UserDoc>(COLLECTIONS.USERS, p.weaverId);
  const spec = resolveSealChannelSpec(p.pkg.channel, weaver?.shippingMode);
  const cleanSelfTrackRaw = p.selfDropoffTrackingNo?.trim() || undefined;
  const cleanSelfTrack = cleanSelfTrackRaw ? asTrackingNo(cleanSelfTrackRaw) : undefined;
  if (spec.isSelfShipped && !cleanSelfTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "自寄模式封袋发货必须填写快递单号");
  const [senderAddr, primaryOrder] = await Promise.all([
    resolveDefaultWeaverSendAddress(db, { _id: p.weaverId, defaultSendAddrId: weaver?.defaultSendAddrId }),
    spec.needsReceiverAddr && p.pkg.orderIds[0] ? db.get<OrderDoc>(COLLECTIONS.ORDERS, p.pkg.orderIds[0]) : Promise.resolve(null),
  ]);
  const resolvedSelfCarrier = spec.isSelfShipped ? (normalizeCarrierOrKeep(p.selfDropoffCarrierCode) ?? inferCarrierCodeFromTrackingNo(cleanSelfTrack)) : undefined;
  const douyinSched = spec.computeDouyinSchedule ? computeDoudianPickupSchedule({ nowUtcMs: p.nowUtcMs, promisedShipDeadlineAt: p.pkg.promisedShipDeadlineAt, doudianRiskTags: p.pkg.doudianRiskTags }) : undefined;
  return {
    spec,
    weaver: weaver ?? null,
    shipDoc: {
      _id: shipmentId(p.pkg._id), packageId: p.pkg._id, fulfillMode: spec.fulfillMode, pickupWindow: p.pickupWindow, sealedPhotoFileId: p.sealedPhotoFileId,
      doudianAddressAlias: spec.computeDouyinSchedule ? weaver?.doudianAddressAlias : undefined,
      senderAddrId: senderAddr?._id, receiverAddrId: spec.needsReceiverAddr ? primaryOrder?.receiverAddrId : undefined,
      trackingNo: spec.isSelfShipped ? cleanSelfTrack : undefined,
      carrierCode: resolvedSelfCarrier,
      ...(spec.isSelfShipped ? { pickedUpAt: p.nowUtcMs } : {}),
      selfShipReimbFen: spec.isSelfShipped ? p.standardSelfShipReimbFen : undefined,
      ...(douyinSched ? { expectedPickupText: douyinSched.expectedPickupText, dispatchEligibleAt: douyinSched.dispatchEligibleAt, preferJdUrgentRelay: douyinSched.preferJdUrgentRelay } : {}),
      pickupRetryCount: 0, ...(spec.postSealAction === "wx_self_ship_sync" ? { wxShippingSyncStatus: "pending" as const } : {}), status: spec.isSelfShipped ? "in_transit" : "ready_to_ship", version: 1, updatedAt: p.nowUtcMs,
    },
  };
}

async function finalizeSealAndDispatchShipment(
  db: DbAdapter,
  p: { pkg: OrderPackageDoc; weaverId: UserId; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; extraPkgPatch?: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>; conflictMsg: string; archivedReview?: PhotoReviewDoc; requireHeadQueueSeq?: boolean; preloadedWeaver?: UserDoc | null; now: number },
): Promise<{ status: OrderPackageDoc["status"]; bagQrCode: string; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  if (hasActiveAftersaleFreeze(p.pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  const rawBagCode = p.bagStickerCode.trim();
  const isAlreadyEmg = EMERGENCY_BAG_CODE_RE.test(rawBagCode);
  if (!isAlreadyEmg && !HANDWRITTEN_BAG_CODE_RE.test(rawBagCode)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "袋码格式非法，请输入 1-40 位字母、数字、短横线或下划线");
  const { shipDoc, spec, weaver } = await prepareReadyShipmentDoc(db, {
    pkg: p.pkg, weaverId: p.weaverId, sealedPhotoFileId: p.sealedPhotoFileId, pickupWindow: p.pickupWindow, nowUtcMs: p.now,
    selfDropoffTrackingNo: p.selfDropoffTrackingNo, standardSelfShipReimbFen: p.standardSelfShipReimbFen, selfDropoffCarrierCode: p.selfDropoffCarrierCode, preloadedWeaver: p.preloadedWeaver,
  });
  const candidateEmgCode = isAlreadyEmg ? rawBagCode.toUpperCase() : `EMG-${resolveWeaverShortCode(weaver, p.weaverId)}-${rawBagCode.toUpperCase()}`;
  const collidingPkgs = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { assignedWeaverId: p.weaverId },
    (other) => other._id !== p.pkg._id && (other.bagQrCode === rawBagCode || other.bagQrCode === candidateEmgCode),
    { limit: 1 },
  );
  const txOutcome = await db.transaction(async (tx): Promise<{ status: OrderPackageDoc["status"]; bagQrCode: string; heldRiskReason?: string; latestPkg: OrderPackageDoc; latestShip: ShipmentDoc; usedEmergencyBagCode?: boolean }> => {
    const [freshPkg, freshWeaver] = await Promise.all([
      tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id),
      tx.get<UserDoc>(COLLECTIONS.USERS, p.weaverId),
    ]);
    if (
      !freshPkg
      || freshPkg.assignedWeaverId !== p.weaverId
      || freshPkg.status !== p.pkg.status
      || freshPkg.version !== p.pkg.version
      || freshPkg.channel !== p.pkg.channel
      || (p.requireHeadQueueSeq && freshPkg.queueSeq !== 1)
      || (p.archivedReview?.status === "archived_skip" && (freshWeaver?.qcRejectCooldownOrders ?? 0) > 0)
      || resolveSealChannelSpec(freshPkg.channel, freshWeaver?.shippingMode).fulfillMode !== spec.fulfillMode
    ) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    }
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
    if (p.archivedReview) await insertPhotoReviewTx(tx, p.archivedReview, p.conflictMsg);
    const prevShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipDoc._id);
    const finalShipDoc: ShipmentDoc = {
      ...shipDoc,
      ...(prevShip ? { pickupGenerationOffset: getPickupGeneration(prevShip) + 1 } : {}),
      ...voidedTrackingPatch(prevShip, { activeTrackingNo: shipDoc.trackingNo, extraVoided: shipDoc.voidedTrackingNos }),
    };
    const targetShipDoc: ShipmentDoc = freshPkg.pendingRiskHoldReason && spec.isSelfShipped ? { ...finalShipDoc, status: "ready_to_ship", pickedUpAt: undefined, wxShippingSyncStatus: undefined } : finalShipDoc;
    const shipOk = prevShip
      ? await replaceShipmentOnResealTx(tx, prevShip.version, targetShipDoc)
      : (await tx.insert(COLLECTIONS.SHIPMENTS, targetShipDoc)).inserted ? { updated: true, doc: targetShipDoc } : { updated: false, doc: null };
    if (!shipOk.updated || !shipOk.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, p.conflictMsg);
    if (freshPkg.pendingRiskHoldReason) return { status: "manual_hold", bagQrCode: finalBagCode, heldRiskReason: freshPkg.pendingRiskHoldReason, latestPkg: await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, readyPkg, "manual_hold", { preHoldStatus: "ready_to_ship" }, p.now, p.conflictMsg), latestShip: shipOk.doc, usedEmergencyBagCode };
    if (spec.isSelfShipped) {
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
    await emitFulfillmentAlert(db, {
      key: `seal_risk_hold_${p.pkg._id}`, userId: "admin", role: "admin", relatedId: p.pkg._id, scene: "seal_pending_risk_hold", nowUtcMs: p.now,
      content: `包裹 ${p.pkg._id} 已封袋但制作期间存在未核销风险变更（${txOutcome.heldRiskReason}），已自动拦截并挂起为 manual_hold，请客服核实后再放行发件`,
      payload: { packageId: p.pkg._id, weaverId: p.weaverId, reason: txOutcome.heldRiskReason },
    });
  } else if (spec.postSealAction === "wx_self_ship_sync" && finalStatus === "shipped") {
    await applyShippedWeaverStatsBatch(db, [{ pkg: txOutcome.latestPkg, shippedAtMs: p.now }]);
    if (p.logisticsPort?.subscribeTracking && txOutcome.latestShip.trackingNo) {
      try { await p.logisticsPort.subscribeTracking({ packageId: txOutcome.latestPkg._id, trackingNo: txOutcome.latestShip.trackingNo, carrierCode: txOutcome.latestShip.carrierCode }); }
      catch (subErr: unknown) { console.warn("[fulfillment] self-ship subscribeTracking failed:", txOutcome.latestPkg._id, subErr instanceof Error ? subErr.message : String(subErr)); }
    }
    if (p.shippingPort) await syncWeChatShippingInfoBestEffort(db, { pkg: txOutcome.latestPkg, ship: txOutcome.latestShip, shippingPort: p.shippingPort, nowUtcMs: p.now });
  } else if (spec.postSealAction === "schedule_mp_pickup" && p.logisticsPort && (await scheduleMpPickupForShipment(db, p.pkg._id, p.logisticsPort, p.now)).movedToManualHold) {
    finalStatus = "manual_hold";
  }
  await compactWeaverQueue(db, p.weaverId, p.now);
  return {
    status: finalStatus, bagQrCode: txOutcome.bagQrCode,
    ...(shipDoc.expectedPickupText ? { expectedPickupText: shipDoc.expectedPickupText } : {}),
    ...(shipDoc.dispatchEligibleAt !== undefined ? { dispatchEligibleAt: shipDoc.dispatchEligibleAt } : {}),
  };
}

export async function submitFinishedWork(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; photoSlots: { frontOnScaleCard: string; sidePlumpness: string }; imageHashes: string[]; bagStickerCode?: string; sealedPhotoFileId?: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; reviewSlaHours?: number; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ nextStatus: OrderPackageDoc["status"]; reviewId?: string; duplicateFlagged?: boolean; bagQrCode?: string; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkgId = asPackageId(params.packageId), weaverId = asUserId(params.weaverId);
  let pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
  const isKeptStockQc = Boolean(pkg && pkg.assignedWeaverId === weaverId && isKeptStockQcPkg(pkg));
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
  const [weaverDoc, priorRejectedQc] = pkg.reviewMode !== "required" && cleanHashes.length > 0
    ? await Promise.all([
      db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
      db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { scene: "shipment_qc", targetId: pkg._id, status: "rejected" }, undefined, { limit: 1 }),
    ])
    : [null, [] as PhotoReviewDoc[]];
  const effectiveReviewMode: OrderPackageDoc["reviewMode"] = (weaverDoc?.qcRejectCooldownOrders ?? 0) > 0 || priorRejectedQc.length > 0 ? "required" : pkg.reviewMode;
  const canSkipReview = cleanHashes.length > 0 && (effectiveReviewMode === "skip" || (effectiveReviewMode === "sampled" && !isSampledForFullQc(pkg._id)));
  const reviewDoc = buildShipmentPhotoReviewDoc({ pkg, weaverId, photoSlots: params.photoSlots, imageHashes: cleanHashes, canSkipReview, duplicateFlag, reviewSlaHours: params.reviewSlaHours, now });
  if (isKeptStockQc) return submitKeptStockQcWork(db, { pkg, reviewDoc, now });
  if (reviewDoc.status === "archived_skip") {
    const hasSticker = Boolean(params.bagStickerCode), hasSealPhoto = Boolean(params.sealedPhotoFileId);
    if (hasSticker !== hasSealPhoto) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "免审直发需同时扫袋码贴纸并上传封签留底照");
    if (hasSticker && hasSealPhoto) {
      const { status: nextStatus, ...sealRest } = await finalizeSealAndDispatchShipment(db, {
        ...params, pkg, weaverId, bagStickerCode: params.bagStickerCode!, sealedPhotoFileId: params.sealedPhotoFileId!,
        extraPkgPatch: { stallPromptedAt: undefined, lastProgressAt: now }, conflictMsg: "包裹状态已变更，无法重复提交成品", archivedReview: reviewDoc, requireHeadQueueSeq: true, preloadedWeaver: weaverDoc ?? undefined, now,
      });
      return { reviewId: reviewDoc._id, nextStatus, ...sealRest };
    }
  }
  const nextStatus = reviewDoc.status === "archived_skip" ? "awaiting_seal" : "photo_review";
  const conflictMsg = nextStatus === "awaiting_seal" ? "包裹状态已变更，无法重复提交成品" : "包裹状态已变更，请勿重复提交审核";
  await db.transaction(async (tx) => {
    if (reviewDoc.status === "archived_skip") {
      const freshWeaver = await tx.get<UserDoc>(COLLECTIONS.USERS, weaverId);
      if ((freshWeaver?.qcRejectCooldownOrders ?? 0) > 0) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
    }
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg!, nextStatus, { queueSeq: undefined, stallPromptedAt: undefined, lastProgressAt: now }, now, conflictMsg);
    await insertPhotoReviewTx(tx, reviewDoc, conflictMsg);
    if (duplicateFlag) {
      await emitFulfillmentAlert(tx, {
        key: `qc_dup_${reviewDoc._id}`, userId: weaverId, role: "weaver", relatedId: pkg._id, scene: "photo_review_duplicate_flagged", nowUtcMs: now,
        content: `包裹 ${pkg._id} 成品照触发重复图哈希拦截（审照单 ${reviewDoc._id}），已直转管理员仲裁（needs_admin），请尽快核实`,
        payload: { reviewId: reviewDoc._id, packageId: pkg._id, weaverId: params.weaverId },
      });
    }
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { nextStatus, reviewId: reviewDoc._id, duplicateFlagged: duplicateFlag };
}

export async function sealAndSubmitShipment(
  db: DbAdapter, params: { packageId: string; weaverId: string; bagStickerCode: string; sealedPhotoFileId: string; pickupWindow?: string; selfDropoffTrackingNo?: string; selfDropoffCarrierCode?: string; standardSelfShipReimbFen?: Fen; logisticsPort?: LogisticsPort; shippingPort?: WeChatShippingPort; nowUtcMs?: number },
): Promise<{ status: OrderPackageDoc["status"]; bagQrCode?: string; expectedPickupText?: string; dispatchEligibleAt?: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId)), weaverId = asUserId(params.weaverId);
  if (!pkg || pkg.assignedWeaverId !== weaverId || pkg.status !== "awaiting_seal") throw new AppError(ERROR_CODES.FORBIDDEN, "Package is not awaiting seal for this weaver");
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可封袋发货");
  return finalizeSealAndDispatchShipment(db, { ...params, pkg, weaverId, conflictMsg: "包裹状态已变更，无法重复封袋提交", now });
}

export async function sweepUnscheduledMpPickups(db: DbAdapter, logisticsPort: LogisticsPort, nowUtcMs: number = Date.now()) {
  const pendingShips = await db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { fulfillMode: "kuaidi100_pickup", status: "ready_to_ship" }, (s) => !s.kuaidi100TaskId);
  if (pendingShips.length === 0) return { retriedCount: 0, scheduledCount: 0, escalatedToManualHold: 0, errors: [] as Array<{ packageId: string; error: string }> };
  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pendingShips.map((s) => s.packageId));
  let retriedCount = 0, scheduledCount = 0, escalatedToManualHold = 0;
  const errors: Array<{ packageId: string; error: string }> = [];
  const faultTracker = new BatchSystemicFaultTracker();
  for (const s of pendingShips) {
    const pkg = pkgMap.get(s.packageId);
    if (!pkg || pkg.channel !== "mp_wechat" || pkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(pkg)) continue;
    retriedCount++;
    try {
      const res = await scheduleMpPickupForShipment(db, s.packageId, logisticsPort, nowUtcMs, { pkg, ship: s });
      faultTracker.recordSuccess();
      if (res.scheduled) scheduledCount++; if (res.movedToManualHold) escalatedToManualHold++;
    } catch (err: unknown) {
      const isSysIo = isSystemicDbIoError(err);
      if (isSysIo) faultTracker.recordDbIoFailure(err);
      else if (!(err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT)) faultTracker.recordSuccess();
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ packageId: s.packageId, error: msg });
      try {
        await recordDeadLetter(db, {
          service: "kuaidi100", operation: "sweep_schedule_mp_pickup", targetId: s.packageId,
          errorMessage: msg, payload: { shipmentId: s._id }, nowUtcMs,
        });
        await emitFulfillmentAlert(db, {
          key: `kd100_sweep_err_${s.packageId}`, userId: pkg.assignedWeaverId ?? pkg.buyerUserId ?? "admin", role: pkg.assignedWeaverId ? "weaver" : "buyer",
          relatedId: s.packageId, scene: "kuaidi100_sweep_schedule_error", nowUtcMs,
          content: `小程序包裹 ${s.packageId} 定时补约快递100发生异常：${msg}，请及时核实发件状态`,
          payload: { packageId: s.packageId, shipmentId: s._id, error: msg },
        });
      } catch (alertErr: unknown) {
        if (!isSysIo || !isSystemicDbIoError(alertErr)) throw alertErr;
        console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sweepUnscheduledMpPickups.alertWriteSkippedOnDbIo", packageId: s.packageId, message: alertErr instanceof Error ? alertErr.message : String(alertErr) }));
      }
    }
  }
  return { retriedCount, scheduledCount, escalatedToManualHold, errors };
}

export interface AscKeysetCursor {
  value: number;
  seenAtValue: Set<string>;
}
export const isAfterAscKeysetCursor = (cursor: AscKeysetCursor | undefined, value: number, id: string): boolean =>
  !cursor || value > cursor.value || (value === cursor.value && !cursor.seenAtValue.has(id));
export function advanceAscKeysetCursor<T extends { _id: string }>(
  prev: AscKeysetCursor | undefined,
  page: readonly T[],
  readValue: (doc: T) => number,
): AscKeysetCursor | undefined {
  let maxVal = prev?.value;
  let seenAtValue = prev ? new Set(prev.seenAtValue) : new Set<string>();
  let advanced = false;
  for (const doc of page) {
    const val = readValue(doc);
    if (!Number.isFinite(val)) continue;
    if (maxVal === undefined || val > maxVal) {
      maxVal = val;
      seenAtValue = new Set([doc._id]);
      advanced = true;
    } else if (val === maxVal) seenAtValue.add(doc._id);
  }
  return maxVal === undefined ? prev : advanced || !prev ? { value: maxVal, seenAtValue } : { value: prev.value, seenAtValue };
}

async function collectMpWxShippingShipments(
  db: DbAdapter,
  predicate: (s: ShipmentDoc) => boolean,
  targetLimit: number,
): Promise<Array<{ pkg: OrderPackageDoc; ship: ShipmentDoc }>> {
  const pageSize = Math.max(targetLimit, MAX_WX_SHIPPING_SWEEP_BATCH);
  const maxScan = Math.min(Math.max(targetLimit * 5, 150), 600);
  const items: Array<{ pkg: OrderPackageDoc; ship: ShipmentDoc }> = [];
  const seenShipIds = new Set<string>();
  let cursor: AscKeysetCursor | undefined, totalScanned = 0;
  while (totalScanned < maxScan && items.length < targetLimit) {
    const curCursor = cursor;
    const page = await db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { wxShippingSyncStatus: { $in: ["pending", "failed"] }, status: { $in: ["in_transit", "signed"] }, ...(curCursor ? { updatedAt: { $gte: curCursor.value } } : {}) },
      (s) => isAfterAscKeysetCursor(curCursor, s.updatedAt, s._id) && !seenShipIds.has(s._id) && s.fulfillMode !== "douyin_online" && s.fulfillMode !== "douyin_erp" && predicate(s),
      { orderBy: { field: "updatedAt", direction: "asc" }, limit: pageSize },
    );
    if (page.length === 0) break;
    const remaining = maxScan - totalScanned;
    const batch = page.length > remaining ? page.slice(0, remaining) : page;
    cursor = advanceAscKeysetCursor(curCursor, batch, (s) => s.updatedAt);
    for (const s of batch) seenShipIds.add(s._id);
    totalScanned += batch.length;
    const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, batch.map((s) => s.packageId));
    for (const ship of batch) {
      const pkg = pkgMap.get(ship.packageId);
      if (pkg?.channel === "mp_wechat") {
        items.push({ pkg, ship });
        if (items.length >= targetLimit) break;
      }
    }
    if (page.length < pageSize) break;
  }
  return items;
}

export async function sweepPendingWeChatShippingUploads(db: DbAdapter, shippingPort?: WeChatShippingPort, nowUtcMs: number = Date.now()) {
  if (!shippingPort) return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };
  const [mpItems, stuckUnresolved] = await Promise.all([
    collectMpWxShippingShipments(
      db,
      (s) => (s.wxShippingRetryCount ?? 0) < MAX_WX_SHIPPING_RETRIES && Boolean(s.trackingNo?.trim()) && !isUnresolvedCarrierCode(s.carrierCode, s.trackingNo),
      MAX_WX_SHIPPING_SWEEP_BATCH,
    ),
    collectMpWxShippingShipments(
      db,
      (s) => (!s.trackingNo?.trim() || isUnresolvedCarrierCode(s.carrierCode, s.trackingNo)) && nowUtcMs - (s.pickedUpAt ?? s.updatedAt) >= WX_SHIPPING_UNRESOLVED_ALERT_MS,
      MAX_WX_SHIPPING_SWEEP_BATCH,
    ),
  ]);
  for (const { pkg: p, ship: s } of stuckUnresolved) {
    const why = !s.trackingNo?.trim() ? "缺少运单号" : `承运商长期未解析（${s.carrierCode ?? "auto"}）`;
    await emitFulfillmentAlert(db, {
      key: `wx_ship_unresolved_${p._id}`, alertId: `ntf_wx_ship_unresolved_${p._id}`, userId: p.buyerUserId ?? "admin", role: "buyer",
      relatedId: p._id, scene: "wx_shipping_unresolved_carrier", nowUtcMs, reopenOnlyAfterMs: s.pickedUpAt ?? s.updatedAt,
      content: `小程序已发包裹 ${p._id} 超过 2 小时仍无法回传微信发货信息（${why}），请立即核查快递100回传并人工补录`,
      payload: { packageId: p._id, shipmentId: s._id, trackingNo: s.trackingNo, carrierCode: s.carrierCode, reason: why },
    });
  }
  if (mpItems.length === 0) return { checkedCount: 0, uploadedCount: 0, failedCount: 0 };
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
  let cursor: AscKeysetCursor | undefined;
  for (let batch = 0; batch < maxBatches; batch++) {
    const curCursor = cursor;
    const eligible = await db.findWhere<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES, { status: "signed", settleEligibleAt: curCursor ? { $gte: curCursor.value, $lte: nowUtcMs } : { $lte: nowUtcMs } },
      (p) => { if (!isAfterAscKeysetCursor(curCursor, p.settleEligibleAt ?? Number.NaN, p._id) || !p.assignedWeaverId || attemptedFailIds.has(p._id)) return false; if (openRefundPkgIds.has(p._id) || hasActiveAftersaleFreeze(p)) { seenSkippedIds.add(p._id); return false; } return true; },
      { orderBy: { field: "settleEligibleAt", direction: "asc" }, limit: batchLimit },
    );
    if (eligible.length === 0) break;
    cursor = advanceAscKeysetCursor(curCursor, eligible, (p) => p.settleEligibleAt ?? Number.NaN);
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
            const crUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId!, () => true, (u) => ({ ...u, creditScore: Math.min(130, (u.creditScore ?? 100) + 1), updatedAt: nowUtcMs }));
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
    const sId = shipmentId(pkg._id), ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
    const isDouyinWaybill = pkg.channel === "douyin_online" || ship?.fulfillMode === "douyin_online";
    if (!ship || ship.status === "ready_to_ship" || (isDouyinWaybill ? ship.status === "pickup_scheduled" && !ship.trackingNo : ship.fulfillMode === "kuaidi100_pickup" && !ship.kuaidi100TaskId)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, isDouyinWaybill ? "系统尚未完成抖店叫快递下单，请等待运单回传后再核对" : "系统尚未完成预约上门取件下单，请等待运单回传后再核对");
    }
    if (ship.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前运单状态 ${ship.status} 无需重复上报单号`);
    if (isVoidedTrackingNo(ship, cleanTrack)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `扫到的面单号 ${cleanTrack} 已作废，请核对最新面单防贴错！`);
    if (ship.trackingNo && normalizeTrackCmp(ship.trackingNo) !== normalizeTrackCmp(cleanTrack)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `扫到的面单号 ${cleanTrack} 与系统已绑定单号 ${ship.trackingNo} 不一致，请停手核对防贴错！`);
    }
    const patch = { ...(isDouyinWaybill ? {} : { trackingNo: ship.trackingNo ?? asTrackingNo(cleanTrack) }), carrierCode: mergeCarrierCode(cleanCarrier, ship.carrierCode), labelVerifiedAt: now };
    return { shipment: await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, patch, now, "面单核验写入冲突，请重试"), labelVerifiedAt: now };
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
  if (ship.fulfillMode === "weaver_self_ship") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "自寄运单不支持上门取件爽约重约");
  if (ship.fulfillMode === "kuaidi100_pickup" ? pkg.channel !== "mp_wechat" : ship.fulfillMode !== "douyin_online" || pkg.channel !== "douyin_online") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, ship.fulfillMode === "kuaidi100_pickup" ? "非小程序包裹不支持快递100爽约重约" : "当前渠道或运单模式不支持抖店自动换快递");
  }
  const cleanReason = (params.reason ?? "").trim() || "快递员未按时上门";
  if ((ship.autoReshipCount ?? 0) >= AUTO_RESHIP_MAX_COUNT) {
    const escalatedPatch = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, { reshipRequestedAt: ship.reshipRequestedAt ?? now, reshipReason: cleanReason, expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT }, now);
    if (!escalatedPatch.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单状态已变更，请刷新后重试");
    await emitFulfillmentAlert(db, {
      key: `reship_escalate_${pkg._id}`, userId: weaverId, role: "weaver", relatedId: pkg._id, scene: "courier_noshow_escalated", nowUtcMs: now,
      content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）已自动换过快递仍未上门：${cleanReason}，请运营人工跟进`,
      payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: ship.trackingNo, reason: cleanReason },
    });
    return { mode: "escalated_to_admin", expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT };
  }
  if (ship.fulfillMode === "kuaidi100_pickup") {
    const nextRetry = ship.pickupRetryCount + 1;
    if (nextRetry > 2) {
      await cancelShipmentAndEscalateManualHold(db, { ship, pkg, expectedShipStatus: "pickup_scheduled", nextRetry, reason: `织女反馈快递爽约且已达重试上限：${cleanReason}`, now });
      return { mode: "escalated_to_admin", expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT };
    }
    const prevTaskId = ship.kuaidi100TaskId, prevOrderId = ship.kuaidi100OrderId, prevTrackingNo = ship.trackingNo;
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
          if (!freshShip || freshShip.status !== "pickup_scheduled" || (prevTaskId && freshShip.kuaidi100TaskId !== prevTaskId)) {
            throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单任务已更新，请刷新后重试");
          }
          await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, { reshipRequestedAt: freshShip.reshipRequestedAt ?? now, reshipReason: `取消原单失败：${cancelMsg}`, expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT }, now, "更新爽约运单并发冲突");
          if (freshPkg && freshPkg.status === "ready_to_ship") await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "manual_hold", { preHoldStatus: "ready_to_ship" }, now, "包裹转人工挂起并发冲突");
        });
        await emitFulfillmentAlert(db, {
          key: `mp_pickup_hold_${pkg._id}`, userId: weaverId, role: "weaver", relatedId: pkg._id, scene: "mp_pickup_manual_hold", nowUtcMs: now,
          content: `包裹 ${pkg._id}（原运单 ${prevTrackingNo ?? "-"}，任务 ${prevTaskId}）取消爽约原单失败（${cancelMsg}），已保留原运单并挂起人工处理防双单`,
          payload: { packageId: pkg._id, shipmentId: ship._id, taskId: prevTaskId, reason: cancelMsg },
        });
        return { mode: "escalated_to_admin", expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT };
      }
    }
    let resetShipDoc: ShipmentDoc | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const curShip = attempt === 0 ? ship : await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
      if (!curShip) throw new AppError(ERROR_CODES.NOT_FOUND, "运单不存在");
      if (curShip.status === "ready_to_ship" && !curShip.kuaidi100TaskId) { resetShipDoc = curShip; break; }
      if (curShip.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `运单状态已变更为 ${curShip.status}，无法重新安排上门取件`);
      if (prevTaskId && curShip.kuaidi100TaskId && curShip.kuaidi100TaskId !== prevTaskId) throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单任务已更新，请刷新后重试");
      const sTr = await transitionDoc(db, COLLECTIONS.SHIPMENTS, curShip, "ready_to_ship", {
        pickupRetryCount: curShip.pickupRetryCount + 1, autoReshipCount: (curShip.autoReshipCount ?? 0) + 1,
        reshipRequestedAt: now, reshipReason: cleanReason, ...CLEAR_PICKUP_TASK_PATCH,
        ...voidedTrackingPatch(curShip, { extraVoided: [prevTrackingNo] }),
        expectedPickupText: "已为您取消原约件并重新安排上门取件",
      }, now);
      if (sTr.moved && sTr.doc) { resetShipDoc = sTr.doc; break; }
    }
    if (!resetShipDoc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "运单状态已并发变更，请刷新后重试");
    let escalated = false;
    if (params.logisticsPort) {
      const reSched = await scheduleMpPickupForShipment(db, pkg._id, params.logisticsPort, now, { ship: resetShipDoc });
      if (reSched.movedToManualHold) escalated = true;
    }
    await emitFulfillmentAlert(db, {
      key: `reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, userId: weaverId, role: "weaver", relatedId: pkg._id, scene: "courier_noshow_reship", nowUtcMs: now,
      content: `小程序包裹 ${pkg._id}（原运单 ${prevTrackingNo ?? "-"}）织女反馈快递员未上门取件（${cleanReason}），${escalated ? "自动重约失败已升级人工挂起" : "已自动取消原单并触发重约"}`,
      payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: prevTrackingNo, reason: cleanReason, escalated },
    });
    return escalated
      ? { mode: "escalated_to_admin", expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT }
      : { mode: "auto_reship_queued", expectedPickupText: "已为您取消原约件并重新安排上门取件" };
  }
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || freshPkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(freshPkg)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于售后冻结或状态已变更，暂不可自动换快递");
    }
    await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, { reshipRequestedAt: ship.reshipRequestedAt ?? now, reshipReason: cleanReason, expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT }, now, "运单状态已变更，请刷新后重试", (cur) => cur.status === "pickup_scheduled");
  });
  await emitFulfillmentAlert(db, {
    key: `reship_noshow_${pkg._id}_${ship.autoReshipCount ?? 0}`, userId: weaverId, role: "weaver", relatedId: pkg._id, scene: "courier_noshow_reship", nowUtcMs: now,
    content: `包裹 ${pkg._id}（运单 ${ship.trackingNo ?? "-"}）织女反馈快递员未上门取件：${cleanReason}，已排队自动换快递并同步告警客服`,
    payload: { packageId: pkg._id, weaverId: params.weaverId, trackingNo: ship.trackingNo, reason: cleanReason },
  });
  return { mode: "auto_reship_queued", expectedPickupText: COURIER_NOSHOW_ADMIN_TEXT };
}

export async function weaverResolveEarlyRefundChoice(
  db: DbAdapter, params: { packageId: string; weaverId: string; choice: "release_new" | "keep_as_stock"; nowUtcMs?: number },
): Promise<{ status: "cancelled_full" | "cancelled_made"; stockRegistered: boolean; pendingQcForStock?: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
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
    await reversePackageInTx(tx, pkg, {
      toStatus: targetStatus,
      patch: { ...(targetStatus === "cancelled_full" ? { assignedWeaverId: undefined } : {}), queueSeq: undefined, stallPromptedAt: undefined, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const, ...keptQcPatch },
      ...(targetStatus === "cancelled_full" ? { revokeOffer: { includeAccepted: true, expectedWeaverId: params.weaverId } } : {}),
      nowUtcMs: now, conflictMsg: "订单状态已变更，请刷新",
    });
    if (targetStatus === "cancelled_made" && approvedQcReviews.length > 0) stockRegistered = await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { status: targetStatus, stockRegistered, ...(targetStatus === "cancelled_made" && !stockRegistered ? { pendingQcForStock: true } : {}) };
}

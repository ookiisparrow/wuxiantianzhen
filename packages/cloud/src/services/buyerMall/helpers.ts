import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, ERROR_CODES, LEDGER_ACCOUNT_CODES, MINUTE_MS, REFUND_STATUS_SPEC, SHIPMENT_STATUS_SPEC, ZERO_FEN,
  addFen, asLedgerEntryId, asNotificationId, asOrderId, asPackageId, asPaymentId, asPositiveFen, asRefundId,
  buildNormalizedPackageAftersalePatch, canTransition, classifyGatewayError, projectDoubleBlindWeaverIdentity,
  type DoubleBlindWeaverProjection, type Fen, type OrderDoc, type OrderId, type OrderPackageDoc, type PackageItemSnapshot,
  type PaymentDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite, type TxDbAdapter } from "../../kit/db.ts";
import { ledgerKeyLossComp, ledgerKeyQualityRefund, paymentId, refundId, shipmentId } from "../../kit/ids.ts";
import { accrueSettledPackage, postLedgerPair } from "../../kit/ledger.ts";
import {
  callWxInitiateRefund, classifyExternalOrderIndex, detachOrderFromItems, getExternalOrderIndices, markPackageOrdersRefundedTx, mustCasPatchDoc, raiseRefundFailedAlert, reversePackageInTx,
  saveRefundingWxIdIfPresent, settlePilotDepositRefundTx, splitPackageForPartialReturnTx, sumItemsMin, sumPackageCraftAndYarn, voidedTrackingPatch,
} from "../../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../../kit/queue.ts";
import { settleVerifiedDeadLetter } from "../../kit/resilience.ts";
import { isRestockablePackageItem, releaseStockReservationForOrderOrPackage, restockFilteredItemsTx } from "../../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../../kit/transition.ts";
import type { LogisticsPort, PaymentPort } from "../../ports/index.ts";

export interface PartialReturnPartition {
  isSplit: boolean;
  returnedOrderIds: OrderId[]; survivingOrderIds: OrderId[];
  returnedExternalIds: string[]; survivingExternalIds: string[];
  returnedItems: PackageItemSnapshot[]; survivingItems: PackageItemSnapshot[];
  returnedMin: number; survivingMin: number; returnedPaidTotalFen: Fen;
}

export const IN_MAKING_STATUSES: readonly OrderPackageDoc["status"][] = ["making", "photo_review", "awaiting_seal", "ready_to_ship"];
export const REFUND_TRIGGER_RULES = {
  quality_defect: { allowedFrom: ["signed"], toStatus: "quality_refunded" },
  logistics_loss: { allowedFrom: ["shipped"], toStatus: "lost_compensated" },
  in_transit_intercept: { allowedFrom: ["shipped"], toStatus: "cancelled_made" },
  buyer_in_making: { allowedFrom: [...IN_MAKING_STATUSES, "manual_hold"], toStatus: "cancelled_made" },
  buyer_return_7d: { allowedFrom: ["signed"], toStatus: "returned" },
} as const satisfies Record<Exclude<RefundDoc["trigger"], "buyer_pre_dispatch" | "pilot_deposit">, { allowedFrom: readonly OrderPackageDoc["status"][]; toStatus: OrderPackageDoc["status"] }>;

export function assertRefundTriggerAllowed(trigger: RefundDoc["trigger"], pkgStatus: OrderPackageDoc["status"]): void {
  const rule = trigger === "buyer_pre_dispatch" || trigger === "pilot_deposit" ? undefined : REFUND_TRIGGER_RULES[trigger];
  if (!rule || !(rule.allowedFrom as readonly OrderPackageDoc["status"][]).includes(pkgStatus)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkgStatus}) 不支持退款类型 (${trigger})`);
}

export async function loadPackageChecked(
  db: DbReadWrite,
  packageId: string,
  opts?: { douyinOnlyMsg?: string; statuses?: readonly OrderPackageDoc["status"][]; statusErr?: (s: string) => string; requireWeaver?: boolean },
): Promise<OrderPackageDoc> {
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(packageId));
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${packageId}`);
  if (opts?.douyinOnlyMsg && pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, opts.douyinOnlyMsg.replace("{ch}", pkg.channel));
  if (opts?.statuses && !opts.statuses.includes(pkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, opts.statusErr ? opts.statusErr(pkg.status) : `当前包裹状态 (${pkg.status}) 不支持此操作`);
  if (opts?.requireWeaver && !pkg.assignedWeaverId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "包裹缺少承接织女记录");
  return pkg;
}

async function queryWxRefundOutcome(
  queryRefund: NonNullable<PaymentPort["queryRefund"]>,
  mchId: string, outRefundNo: string, fallbackWxRefundId: string | undefined, label: string,
): Promise<{ wxRefundId?: string; stillProcessing?: boolean } | null> {
  let q: Awaited<ReturnType<NonNullable<PaymentPort["queryRefund"]>>>;
  try { q = await queryRefund({ mchId, outRefundNo }); }
  catch (qErr: unknown) { throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `查询${label}失败：${qErr instanceof Error ? qErr.message : String(qErr)}`, { parseError: true }); }
  const wxRefundId = q.wxRefundId ?? q.refundId ?? fallbackWxRefundId;
  if (q.status === "SUCCESS") return { wxRefundId };
  if (q.status === "PROCESSING") return { wxRefundId, stillProcessing: true };
  if (q.status === "ABNORMAL" || q.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${label}查询返回异常状态：${q.status}`, { status: q.status, definitiveFailure: true });
  return null;
}

export async function executeWxRefundWithRevert<T>(db: DbAdapter, refDoc: RefundDoc, now: number, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (gwErr: unknown) {
    if (classifyGatewayError(gwErr) === "failed") {
      let latest = (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id)) ?? refDoc;
      if (latest.status === "refunding") {
        const tr = await transitionDoc(db, COLLECTIONS.REFUNDS, latest, "failed", { completedAt: now }, now);
        if (tr.moved && tr.doc) latest = tr.doc;
      }
      await raiseRefundFailedAlert(db, latest, gwErr instanceof Error ? gwErr.message : String(gwErr), now);
    }
    throw gwErr;
  }
}

export async function transitionShipmentIfAllowedTx(
  tx: DbReadWrite, pkgId: string, toStatus: ShipmentDoc["status"], now: number, patch?: Partial<ShipmentDoc>,
): Promise<void> {
  const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
  if (sh && canTransition(SHIPMENT_STATUS_SPEC, sh.status, toStatus)) {
    await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, toStatus, { ...(toStatus === "cancelled" ? voidedTrackingPatch(sh) : {}), ...patch }, now, "运单状态流转并发冲突");
  }
}

export async function accrueLostPackageForWeaverTx(
  tx: DbReadWrite, pkg: OrderPackageDoc, now: number, shipHint?: ShipmentDoc | null,
): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn(pkg);
  const shipDoc = shipHint !== undefined ? shipHint : await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  await accrueSettledPackage(tx, {
    packageId: pkg._id, weaverId: pkg.assignedWeaverId, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}),
    craftFeeFen: craftTotal, weaverShipShareFen: ZERO_FEN, yarnPoolAccrualFen: yarnAccrualTotal,
    selfShipReimbFen: shipDoc?.fulfillMode === "weaver_self_ship" && shipDoc.selfShipReimbFen ? shipDoc.selfShipReimbFen : ZERO_FEN,
    isReadyStockReuse: pkg.isReadyStockReuse, nowUtcMs: now,
  });
}

export const CLEAR_SCHEDULED_SHIPMENT_FIELDS = {
  trackingNo: undefined, carrierCode: undefined, kuaidi100TaskId: undefined, kuaidi100OrderId: undefined,
  pickupCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
} as const;

export const isCancelledPkgStatus = (s: OrderPackageDoc["status"]): boolean => s === "cancelled_made" || s === "cancelled_full";

export const sumOrdersPaidFen = (orderIds: readonly string[], orderMap: ReadonlyMap<string, OrderDoc>): Fen =>
  orderIds.reduce<Fen>((t, oid) => { const ord = orderMap.get(oid); return ord ? addFen(t, ord.totalPaidFen) : t; }, ZERO_FEN);

export const lossCompLedgerEntryId = (pkgId: OrderPackageDoc["_id"], refId: RefundDoc["_id"]) =>
  refId === `ref_loss_${pkgId}` ? ledgerKeyLossComp(pkgId) : asLedgerEntryId(`${ledgerKeyLossComp(pkgId)}:${refId}`);

export async function loadPartialReturnPlan(db: DbAdapter, pkg: OrderPackageDoc, allowSplit: boolean = true) {
  const primaryOrderId: OrderId = pkg.orderIds[0] ?? asOrderId(String(pkg._id));
  const orderMap = pkg.orderIds.length > 0 ? await getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : new Map<string, OrderDoc>();
  const refundedOrderIds = await selectReturnedPackageOrderIds(db, pkg, orderMap);
  const part = partitionPackageForPartialReturn(pkg, refundedOrderIds, orderMap);
  const isStrictSubsetRequest = allowSplit && !isCancelledPkgStatus(pkg.status) && pkg.orderIds.length > 1 && refundedOrderIds.length > 0 && refundedOrderIds.length < pkg.orderIds.length;
  if (isStrictSubsetRequest && !part.isSplit) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `合单部分退货 (${pkg._id}) 明细或外部单号无法精确拆分，已中止以防误退健康子单`);
  }
  const willSplit = allowSplit && !isCancelledPkgStatus(pkg.status) && part.isSplit;
  const refOrderId = willSplit ? (part.returnedOrderIds[0] ?? primaryOrderId) : primaryOrderId;
  const priorRefs = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: refOrderId });
  return {
    rId: refundId(refOrderId, priorRefs.length + 1), refundedOrderIds, part, willSplit,
    effectivePaidTotalFen: willSplit ? part.returnedPaidTotalFen : sumOrdersPaidFen(pkg.orderIds, orderMap),
    refOrderId,
  };
}

export async function cancelPickupAndRunTx<T>(
  db: DbAdapter,
  opts: { logisticsPort?: Pick<LogisticsPort, "cancelPickup">; ship: ShipmentDoc | null | undefined; shouldCancel: boolean; cancelReason: string; cancelFailPrefix: string; casConflictMsg: string },
  runTx: (tx: TxDbAdapter, cancelledTaskId: string | undefined) => Promise<T>,
): Promise<T> {
  let cancelledTaskId: string | undefined;
  if (opts.shouldCancel && opts.ship?.kuaidi100TaskId && opts.logisticsPort) {
    try {
      await opts.logisticsPort.cancelPickup(opts.ship.kuaidi100TaskId, opts.cancelReason, opts.ship.kuaidi100OrderId, "platform_prepaid");
      cancelledTaskId = opts.ship.kuaidi100TaskId;
    } catch (err: unknown) {
      if (err instanceof AppError) throw err;
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${opts.cancelFailPrefix}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try { return await db.transaction((tx) => runTx(tx, cancelledTaskId)); }
    catch (err: unknown) { if (cancelledTaskId && err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue; throw err; }
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, opts.casConflictMsg);
}

export async function applyPackagePartialOrWholeReversalTx(
  tx: TxDbAdapter, pkg: OrderPackageDoc, part: PartialReturnPartition,
  opts: {
    allowSplit: boolean; splitStatus: "cancelled_made" | "returned"; survivingStatus?: "manual_hold";
    survivingPatch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>; splitAftersaleNote: string;
    wholePatch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>;
    cancelShipmentAndSticker?: boolean; cancelWholeShipment?: boolean;
    wholeRefundOrderIds?: readonly OrderId[]; nowUtcMs: number; conflictMsg: string;
  },
): Promise<{ targetPkg: OrderPackageDoc; survivingPkg?: OrderPackageDoc; isSplit: boolean }> {
  const alreadyCancelled = isCancelledPkgStatus(pkg.status);
  if (!alreadyCancelled && opts.allowSplit && part.isSplit) {
    const splitRes = await splitPackageForPartialReturnTx(tx, pkg, part, {
      splitStatus: opts.splitStatus, survivingStatus: opts.survivingStatus,
      survivingPatch: opts.survivingPatch, splitAftersaleNote: opts.splitAftersaleNote,
      cancelShipmentAndSticker: opts.cancelShipmentAndSticker,
      markDetachedOrdersRefunded: true, nowUtcMs: opts.nowUtcMs, conflictMsg: opts.conflictMsg,
    });
    return { targetPkg: splitRes.splitPkg!, survivingPkg: splitRes.survivingPkg!, isSplit: true };
  }
  const targetPkg = alreadyCancelled
    ? await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, opts.wholePatch, opts.nowUtcMs, opts.conflictMsg)
    : (await reversePackageInTx(tx, pkg, {
        toStatus: opts.splitStatus,
        ...(opts.splitStatus === "cancelled_made" ? { cancelShipmentAndSticker: opts.cancelShipmentAndSticker } : {}),
        refundOrderIds: opts.wholeRefundOrderIds,
        patch: opts.wholePatch, nowUtcMs: opts.nowUtcMs, conflictMsg: opts.conflictMsg,
      })).doc!;
  if (opts.cancelWholeShipment) await transitionShipmentIfAllowedTx(tx, pkg._id, "cancelled", opts.nowUtcMs);
  if (opts.wholeRefundOrderIds?.length && alreadyCancelled) {
    await markPackageOrdersRefundedTx(tx, opts.wholeRefundOrderIds, opts.nowUtcMs);
  }
  return { targetPkg, isSplit: false };
}

export const PKG_CAS_ERR = "包裹状态竞争冲突";
const REFUND_CAS_ERR = "退款单状态竞争冲突";
const SHIPPED_REFUND_BLOCK_ERR = "该包裹已被快递员揽收发出，禁止按未发货退单处理，请改走拦截或退货流程";
const hasRestockQcProof = (st: OrderPackageDoc["status"], p: Pick<OrderPackageDoc, "isReadyStockReuse" | "bagQrCode">, ship: ShipmentDoc | null, hadQc: boolean) =>
  st === "awaiting_seal" || st === "ready_to_ship" || p.isReadyStockReuse || (st === "manual_hold" && Boolean(p.bagQrCode || ship || hadQc));

export async function resolvePendingRefundByAdmin(
  db: DbAdapter,
  params: { refundId: string; adminUserId: string; approve: boolean; paymentPort?: Pick<PaymentPort, "initiateRefund" | "queryRefund">; logisticsPort?: LogisticsPort; confirmedFromWebhook?: boolean; wxRefundIdHint?: string; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now(), ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(params.refundId));
  if (ref && ref.channel !== "mp_wechat") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信退款审核仅支持小程序渠道退款单（当前渠道：${ref.channel}）`);
  if (params.confirmedFromWebhook && ref?.status === "succeeded") return ref;
  const isRetryFromFailed = ref?.status === "failed", isRecoverFromRefunding = ref?.status === "refunding";
  const skipGw = (isRecoverFromRefunding || isRetryFromFailed) && params.confirmedFromWebhook;
  if (!ref || (ref.status !== "pending_review" && !isRetryFromFailed && !isRecoverFromRefunding)) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单不在待审核或待重试状态");
  if (!params.approve) {
    if (isRetryFromFailed || isRecoverFromRefunding) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已触发打款的退款单不可驳回，请重试或核销退款");
    if (ref.trigger !== "pilot_deposit") {
      const rejPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
      if (rejPkg && rejPkg.channel !== "mp_wechat") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信退款审核仅支持小程序渠道包裹（当前渠道：${rejPkg.channel}）`);
    }
    const otherOpenRefsForPkg = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { packageId: ref.packageId }, (r) => r._id !== ref._id && (r.status === "pending_review" || r.status === "refunding"));
    const otherOpenOrderIds = new Set(otherOpenRefsForPkg.map((r) => r.orderId));
    const rejectedRef = await db.transaction(async (tx) => {
      const rejected = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, ref, "rejected", { operatorId: params.adminUserId, completedAt: now }, now, REFUND_CAS_ERR);
      if (!otherOpenOrderIds.has(ref.orderId)) {
        const pkgUpd = await atomicPatchStateDoc(
          tx,
          COLLECTIONS.ORDER_PACKAGES, ref.packageId,
          (cur) => cur.aftersaleState === "pending_review" || cur.aftersaleState === "in_transit_intercept" || cur.aftersaleState === "signed_return_pending",
          (cur) => ({ ...buildNormalizedPackageAftersalePatch({ pkg: cur, mutateMap: (m) => { for (const openOid of otherOpenOrderIds) m[openOid] = "pending_review"; delete m[ref.orderId]; }, now, note: `退款单 ${ref._id} 已被驳回，恢复正常履约` }), version: cur.version + 1, updatedAt: now }),
        );
        if (!pkgUpd.updated && pkgUpd.doc?.aftersaleState && pkgUpd.doc.aftersaleState !== "resolved") throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹售后状态并发变更，请重试");
      }
      return rejected;
    });
    if (ref.trigger === "buyer_in_making") {
      await settleRefundCancelDlqSafely(db, refundCancelDlqId(ref._id), `退款单 ${ref._id} 已驳回，保留原取件任务不再自动撤件`, now, params.adminUserId);
    }
    return rejectedRef;
  }
  const loadRefInTx = async (tx: DbReadWrite, id: RefundDoc["_id"]): Promise<RefundDoc> => {
    const c = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, id);
    if (!c) throw new AppError(ERROR_CODES.NOT_FOUND, `退款单不存在：${id}`);
    return c;
  };
  const toGwResult = (initRes: { wxRefundId?: string; status?: string }, fallbackId: string | undefined) =>
    ({ wxRefundId: initRes.wxRefundId ?? fallbackId, ...(initRes.status !== "SUCCESS" ? { stillProcessing: true } : {}) });
  if (ref.trigger === "pilot_deposit") {
    const depPayId = ref._id.startsWith("REF_DEP_") ? asPaymentId(ref._id.slice("REF_DEP_".length)) : paymentId(ref.orderId);
    const depPay = (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, depPayId)) ?? (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ref.orderId)));
    let tr1DepDoc: RefundDoc = ref;
    if (!isRecoverFromRefunding) {
      tr1DepDoc = await mustTransitionDoc(db, COLLECTIONS.REFUNDS, ref, "refunding", { operatorId: params.adminUserId }, now, "保证金退款单状态竞争冲突");
    }
    let depWxRefundId: string | undefined = params.wxRefundIdHint ?? tr1DepDoc.wxRefundId;
    if (!skipGw && params.paymentPort) {
      const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1DepDoc, now, async () => {
        if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
          const queried = await queryWxRefundOutcome(params.paymentPort!.queryRefund, depPay?.mchId ?? "MCH_DEFAULT", ref._id, depWxRefundId, "微信保证金退款");
          if (queried) return queried;
        }
        return toGwResult(await callWxInitiateRefund(db, params.paymentPort!, { orderId: ref.orderId, outRefundNo: ref._id, refundFen: asPositiveFen(ref.amountFen), totalFen: depPay ? depPay.amountFen : asPositiveFen(ref.amountFen), reason: ref.reason || "历史试跑期保证金退还", paymentDoc: depPay }), depWxRefundId);
      });
      if (gwOut.stillProcessing) return saveRefundingWxIdIfPresent(db, tr1DepDoc, gwOut.wxRefundId);
      depWxRefundId = gwOut.wxRefundId;
    }
    return db.transaction(async (tx) => {
      const curRef = await loadRefInTx(tx, tr1DepDoc._id);
      if (curRef.status === "succeeded") return curRef;
      const weaverId = depPay?.buyerUserId ?? ref.operatorId ?? "";
      if (weaverId && depPay) {
        await settlePilotDepositRefundTx(tx, { weaverId, depPayId: depPay._id, funnelId: ref.packageId ? String(ref.packageId) : undefined, now });
      }
      return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { wxRefundId: depWxRefundId, completedAt: now }, now, "保证金退款单状态竞争冲突");
    });
  }
  const [ord, pkg] = await Promise.all([db.get<OrderDoc>(COLLECTIONS.ORDERS, ref.orderId), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId)]);
  if (ord?.status === "refunded" && !isRecoverFromRefunding && !isRetryFromFailed) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "关联订单已退款");
  const missingPkgErr = `关联包裹不存在：${ref.packageId}`;
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, missingPkgErr);
  if (pkg.channel !== "mp_wechat") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `微信退款审核仅支持小程序渠道包裹（当前渠道：${pkg.channel}）`);
  const amt = asPositiveFen(ref.amountFen), isFreshApproval = !isRetryFromFailed && !isRecoverFromRefunding;
  if (isFreshApproval) assertRefundTriggerAllowed(ref.trigger, pkg.status);
  const [pkgReviews, existingShipPre, styleMap] = ref.trigger === "buyer_in_making"
    ? await Promise.all([
        db.findWhere<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, { targetId: pkg._id, scene: "shipment_qc" }),
        db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
        getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, pkg.itemsSnapshot.map((i) => i.skuCode)),
      ])
    : [[] as PhotoReviewDoc[], null as ShipmentDoc | null, new Map<string, StyleDoc>()];
  const openQcReviewIds = pkgReviews.filter((r) => r.status === "pending" || r.status === "needs_admin").map((r) => r._id);
  const hadApprovedQcReview = pkgReviews.some((r) => r.status === "approved" || r.status === "archived_skip");
  if (isFreshApproval && ref.trigger === "buyer_in_making" && existingShipPre && (existingShipPre.status === "in_transit" || existingShipPre.status === "signed")) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, SHIPPED_REFUND_BLOCK_ERR);
  }
  let tr1Doc: RefundDoc = ref, prevPkgStatus: OrderPackageDoc["status"] = pkg.status;
  if (!isRecoverFromRefunding) {
    const phase1 = await cancelPickupAndRunTx(db, {
      logisticsPort: params.logisticsPort, ship: existingShipPre,
      shouldCancel: isFreshApproval && ref.trigger === "buyer_in_making" && existingShipPre?.status === "pickup_scheduled",
      cancelReason: "buyer_refund_cancelled", cancelFailPrefix: "取消快递上门取件失败，已中止退款与余货回库以防重复发货", casConflictMsg: REFUND_CAS_ERR,
    }, async (tx, cancelledPickupTaskId) => {
      const freshRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, ref._id);
      if (!freshRef || (freshRef.status !== "pending_review" && freshRef.status !== "failed")) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, REFUND_CAS_ERR);
      }
      let localPrevStatus: OrderPackageDoc["status"] = pkg.status, localQcPassed: boolean | undefined;
      if (isFreshApproval) {
        const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
        if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, missingPkgErr);
        localPrevStatus = freshPkg.status;
        assertRefundTriggerAllowed(ref.trigger, freshPkg.status);
        if (cancelledPickupTaskId) {
          const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(freshPkg._id));
          if (freshShip && (freshShip.status === "in_transit" || freshShip.status === "signed")) {
            throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, SHIPPED_REFUND_BLOCK_ERR);
          }
          if (freshShip?.kuaidi100TaskId && freshShip.kuaidi100TaskId !== cancelledPickupTaskId) {
            throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹运单任务已更新，请刷新重试");
          }
        }
        const rule = REFUND_TRIGGER_RULES[ref.trigger as Exclude<RefundDoc["trigger"], "buyer_pre_dispatch" | "pilot_deposit">];
        const qcPassedInTx = hasRestockQcProof(freshPkg.status, freshPkg, existingShipPre, hadApprovedQcReview);
        if (ref.trigger === "buyer_in_making") localQcPassed = qcPassedInTx;
        const hasRestockable = ref.trigger === "buyer_in_making" && freshPkg.itemsSnapshot.some((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
        const needsPendingStockQc = ref.trigger === "buyer_in_making" && !qcPassedInTx && hasRestockable && Boolean(freshPkg.assignedWeaverId) && freshRef.weaverCraftPolicy === "keep_as_stock";
        if (rule.toStatus === "cancelled_made") {
          await reversePackageInTx(tx, freshPkg, {
            toStatus: "cancelled_made", ...(needsPendingStockQc ? { patch: { pendingStockQcAt: now } } : {}),
            ...(ref.trigger === "buyer_in_making" ? { cancelShipmentAndSticker: true, closeQcReviews: { reviewIds: openQcReviewIds, decidedBy: params.adminUserId, rejectReason: "买家退款取消订单" } } : {}),
            nowUtcMs: now, conflictMsg: PKG_CAS_ERR,
          });
          if (ref.trigger === "in_transit_intercept") await transitionShipmentIfAllowedTx(tx, freshPkg._id, "cancelled", now);
        } else {
          await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, rule.toStatus, { aftersaleState: "resolved" }, now, PKG_CAS_ERR);
          if (ref.trigger === "logistics_loss") await transitionShipmentIfAllowedTx(tx, freshPkg._id, "lost_or_damaged", now);
        }
      }
      return {
        doc: await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, freshRef, "refunding", {
          operatorId: params.adminUserId, ...(localQcPassed !== undefined ? { restockQcPassed: localQcPassed } : {}),
        }, now, REFUND_CAS_ERR),
        prevStatus: localPrevStatus,
      };
    });
    tr1Doc = phase1.doc; prevPkgStatus = phase1.prevStatus;
    if (isFreshApproval && ref.trigger === "buyer_in_making") {
      await settleRefundCancelDlqSafely(db, refundCancelDlqId(ref._id), `管理员审核通过退款单 ${ref._id}，已完成包裹取消与撤件闭环`, now, params.adminUserId);
    }
  }
  if (ref.trigger === "buyer_pre_dispatch") await releaseStockReservationForOrderOrPackage(db, { orderIds: [ref.orderId], packageId: ref.packageId, nowUtcMs: now });
  let wxRefundId: string | undefined = params.wxRefundIdHint ?? tr1Doc.wxRefundId;
  if (!skipGw && params.paymentPort && ord) {
    const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1Doc, now, async () => {
      const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, ord.paymentId ?? paymentId(ord._id));
      if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
        const queried = await queryWxRefundOutcome(params.paymentPort!.queryRefund, payDoc?.mchId ?? "MCH_DEFAULT", ref._id, wxRefundId, "微信退款");
        if (queried) return queried;
      }
      return toGwResult(await callWxInitiateRefund(db, params.paymentPort!, { orderId: ord._id, outRefundNo: ref._id, refundFen: amt, totalFen: ord.totalPaidFen, reason: ref.reason || ref.trigger, paymentDoc: payDoc }), wxRefundId);
    });
    if (gwOut.stillProcessing) return saveRefundingWxIdIfPresent(db, tr1Doc, gwOut.wxRefundId);
    wxRefundId = gwOut.wxRefundId;
  }
  const qcPassedForStock = tr1Doc.restockQcPassed !== undefined
    ? tr1Doc.restockQcPassed
    : isFreshApproval
      ? hasRestockQcProof(prevPkgStatus, pkg, existingShipPre, hadApprovedQcReview)
      : !pkg.pendingStockQcAt && Boolean(pkg.isReadyStockReuse || pkg.bagQrCode || (existingShipPre && existingShipPre.status !== "cancelled") || hadApprovedQcReview);
  const ledgerSpec = ({
    buyer_pre_dispatch: { _id: `pre_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: `派单前顾客自动秒退重试完成 ${ref.orderId}` },
    quality_defect: { _id: ledgerKeyQualityRefund(ref._id), eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "质量瑕疵全额退买家（不结该单工价，不倒扣织女其他应得）" },
    logistics_loss: { _id: lossCompLedgerEntryId(pkg._id, ref._id), eventType: "loss_comp", bizId: pkg._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "快递丢损平台兜底赔买家（照常给织女结全量工价）" },
    buyer_in_making: { _id: `cancel_made_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "开工后买家取消退款，已审固定款转入余货专区" },
    buyer_return_7d: { _id: `ret7d_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "签收7天无理由退货退款（寄回运营收件点验收，不计入织女居家现货）" },
    in_transit_intercept: { _id: `intercept_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "在途包裹拦截退回退款" },
  } as const)[ref.trigger];
  const completedRef = await db.transaction(async (tx) => {
    const curRef = await loadRefInTx(tx, tr1Doc._id);
    if (curRef.status === "succeeded") return curRef;
    if (!canTransition(REFUND_STATUS_SPEC, curRef.status, "succeeded")) throw new AppError(ERROR_CODES.CAS_CONFLICT, REFUND_CAS_ERR);
    tr1Doc = curRef;
    if (ref.trigger === "buyer_in_making" && qcPassedForStock) await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
    await postLedgerPair(tx, { _id: asLedgerEntryId(ledgerSpec._id), eventType: ledgerSpec.eventType, bizId: ledgerSpec.bizId, legalEntityId: pkg.legalEntityId, debitAccount: ledgerSpec.debit, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: amt, memo: ledgerSpec.memo, createdAt: now });
    if (ref.trigger === "quality_defect" && pkg.assignedWeaverId) {
      const crUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => ({ ...u, creditScore: Math.max(0, Math.min(105, (u.creditScore ?? 100) - 15)), updatedAt: now }));
      if (!crUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "reviewRefund.weaverMissing", weaverId: pkg.assignedWeaverId }));
    } else if (ref.trigger === "logistics_loss") await accrueLostPackageForWeaverTx(tx, pkg, now);
    if (ord) await markPackageOrdersRefundedTx(tx, [ord._id], now);
    return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, tr1Doc, "succeeded", {
      wxRefundId, completedAt: now, ...(ref.trigger === "logistics_loss" ? { courierClaimStatus: "pending" as const } : {}), ...(ref.trigger === "buyer_return_7d" || (ref.trigger === "in_transit_intercept" && ref.weaverCraftPolicy !== "keep_as_stock") ? { returnStationStatus: "received_at_station" as const } : {}),
    }, now, REFUND_CAS_ERR);
  });
  if (ref.trigger === "buyer_in_making" && pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return completedRef;
}

export function partitionPackageForPartialReturn(
  pkg: OrderPackageDoc,
  refundedOrderIds: readonly string[],
  orderMap: ReadonlyMap<string, OrderDoc>,
): PartialReturnPartition {
  const uniquePkgOrderIds = [...new Set(pkg.orderIds)];
  const trimmedPkgExts = pkg.externalOrderIds.map((s) => s.trim());
  const pkgExtSet = new Set(trimmedPkgExts.filter(Boolean));
  const noSplit = (rIds: OrderId[]): PartialReturnPartition => ({
    isSplit: false, returnedOrderIds: rIds, survivingOrderIds: [],
    returnedExternalIds: [...pkg.externalOrderIds], survivingExternalIds: [],
    returnedItems: [...pkg.itemsSnapshot], survivingItems: [],
    returnedMin: pkg.totalMin, survivingMin: 0, returnedPaidTotalFen: sumOrdersPaidFen(rIds, orderMap),
  });
  if (uniquePkgOrderIds.length !== pkg.orderIds.length || pkgExtSet.size !== pkg.externalOrderIds.length) return noSplit(uniquePkgOrderIds);
  const retOrderSet = new Set(refundedOrderIds);
  const returnedOrderIds = uniquePkgOrderIds.filter((oid) => retOrderSet.has(oid));
  const survivingOrderIds = uniquePkgOrderIds.filter((oid) => !retOrderSet.has(oid));
  if (returnedOrderIds.length === 0 || survivingOrderIds.length === 0) return noSplit(uniquePkgOrderIds);
  let curItems = [...pkg.itemsSnapshot];
  const returnedItems: PackageItemSnapshot[] = [];
  const retExtSet = new Set<string>();
  for (const oid of returnedOrderIds) {
    const ord = orderMap.get(oid);
    if (!ord || !Number.isSafeInteger(ord.qty) || ord.qty <= 0) return noSplit(uniquePkgOrderIds);
    const ordExt = ord.externalOrderId?.trim();
    if (pkg.externalOrderIds.length > 0) {
      if (!ordExt || !pkgExtSet.has(ordExt)) return noSplit(uniquePkgOrderIds);
      retExtSet.add(ordExt);
    } else if (ordExt) {
      retExtSet.add(ordExt);
    }
    const det = detachOrderFromItems(curItems, ord.skuCode, ord.qty);
    if (det.shortageQty > 0) return noSplit(uniquePkgOrderIds);
    curItems = det.nextItems;
    returnedItems.push(...det.detachedItems);
  }
  const survivingItems = curItems;
  const returnedExternalIds = pkg.externalOrderIds.filter((ext) => retExtSet.has(ext.trim()));
  const survivingExternalIds = pkg.externalOrderIds.filter((ext) => !retExtSet.has(ext.trim()));
  const extPartitionOk = pkg.externalOrderIds.length === 0 || (returnedExternalIds.length === retExtSet.size && survivingExternalIds.length > 0 && survivingOrderIds.every((oid) => {
    const sExt = orderMap.get(oid)?.externalOrderId?.trim();
    return !sExt || !retExtSet.has(sExt);
  }));
  const canSplit = returnedItems.length > 0 && survivingItems.length > 0;
  return canSplit && extPartitionOk
    ? {
        isSplit: true, returnedOrderIds, survivingOrderIds, returnedExternalIds, survivingExternalIds,
        returnedItems, survivingItems, returnedMin: sumItemsMin(returnedItems), survivingMin: sumItemsMin(survivingItems), returnedPaidTotalFen: sumOrdersPaidFen(returnedOrderIds, orderMap),
      }
    : noSplit(uniquePkgOrderIds);
}

export function refundCancelDlqId(rId: RefundDoc["_id"]): ReturnType<typeof asNotificationId> {
  const safe = rId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const suffix = safe === rId && safe.length <= 64
    ? safe
    : `${safe.slice(0, 48)}_${crypto.createHash("sha256").update(rId).digest("hex").slice(0, 12)}`;
  return asNotificationId(`dlq_kuaidi100_cancel_refund_pickup_${suffix}`);
}

export async function settleRefundCancelDlqSafely(
  db: DbAdapter, dlqId: ReturnType<typeof asNotificationId>, detail: string, nowUtcMs: number, resolvedBy = "system_refund_reconciler",
): Promise<void> {
  try {
    await settleVerifiedDeadLetter(db, { id: dlqId, resolvedBy, detail, nowUtcMs });
  } catch (settleErr: unknown) {
    console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "cancelLockedRefundPickup.settleFailed", dlqId, message: settleErr instanceof Error ? settleErr.message : String(settleErr) }));
  }
}

export type CancelMpPickupResult =
  | { status: "cancelled"; taskId: string; orderId?: string }
  | { status: "already_cleared"; taskId?: string; orderId?: string }
  | { status: "rejected_after_cancel"; taskId: string; orderId?: string }
  | { status: "skipped" };

function classifyCurrentRefundPickupState(
  freshPkg: OrderPackageDoc | null,
  freshShip: ShipmentDoc | null,
  freshRef: RefundDoc | null,
  opts: { expectedTaskId?: string; requirePendingFreeze?: boolean; refundId?: RefundDoc["_id"] },
): CancelMpPickupResult | "proceed" {
  if (freshPkg && isCancelledPkgStatus(freshPkg.status) && (!freshShip || freshShip.status === "cancelled")) {
    return { status: "already_cleared", ...(opts.expectedTaskId ? { taskId: opts.expectedTaskId } : {}) };
  }
  if (freshShip?.status === "cancelled" || (freshShip?.status === "ready_to_ship" && !freshShip.kuaidi100TaskId)) {
    return { status: "already_cleared", ...(opts.expectedTaskId ? { taskId: opts.expectedTaskId } : {}) };
  }
  if (
    !freshPkg || freshPkg.channel !== "mp_wechat" ||
    freshPkg.status === "shipped" || freshPkg.status === "signed" ||
    freshShip?.status === "in_transit" || freshShip?.status === "signed"
  ) {
    return { status: "skipped" };
  }
  if (freshPkg.status !== "ready_to_ship" && freshPkg.status !== "manual_hold") return { status: "skipped" };
  if (opts.requirePendingFreeze) {
    if ((opts.refundId && (!freshRef || freshRef.status !== "pending_review")) || freshPkg.aftersaleState !== "pending_review") {
      return { status: "skipped" };
    }
  }
  if (!freshShip || freshShip.status !== "pickup_scheduled" || !freshShip.kuaidi100TaskId || freshShip.fulfillMode !== "kuaidi100_pickup") {
    return { status: "skipped" };
  }
  if (opts.expectedTaskId && freshShip.kuaidi100TaskId !== opts.expectedTaskId) return { status: "skipped" };
  return "proceed";
}

function buildGatewayCancelError(err: unknown, taskId: string, orderId: string | undefined, cls: ReturnType<typeof classifyGatewayError>): AppError {
  const origDetails = err instanceof AppError && err.details && typeof err.details === "object" && !Array.isArray(err.details)
    ? Object.fromEntries(Object.entries(err.details))
    : undefined;
  const preserveDefinitive = cls === "failed" && !origDetails?.httpStatus && origDetails?.returnCode === undefined && !origDetails?.status && origDetails?.definitiveFailure !== true;
  return new AppError(
    ERROR_CODES.EXTERNAL_GATEWAY_ERROR,
    `自动取消已预约上门取件失败：${err instanceof Error ? err.message : String(err)}`,
    { ...origDetails, ...(preserveDefinitive ? { definitiveFailure: true } : {}), taskId, orderId },
  );
}

export async function cancelScheduledMpPickupForRefund(
  db: DbAdapter, pkg: OrderPackageDoc, logisticsPort: Pick<LogisticsPort, "cancelPickup"> | undefined, now: number,
  trigger?: RefundDoc["trigger"],
  opts?: { refundId?: RefundDoc["_id"]; requirePendingFreeze?: boolean; maxAttempts?: number },
): Promise<CancelMpPickupResult> {
  if ((pkg.status !== "ready_to_ship" && pkg.status !== "manual_hold") || !logisticsPort) return { status: "skipped" };
  const readState = () => Promise.all([
    db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id),
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    opts?.refundId ? db.get<RefundDoc>(COLLECTIONS.REFUNDS, opts.refundId) : Promise.resolve(null),
  ]);
  const [freshPkg, ship, freshRef] = await readState();
  if (!opts?.requirePendingFreeze) {
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (trigger) assertRefundTriggerAllowed(trigger, freshPkg.status);
  }
  const initialGate = classifyCurrentRefundPickupState(freshPkg, ship, freshRef, { requirePendingFreeze: opts?.requirePendingFreeze, refundId: opts?.refundId });
  if (initialGate !== "proceed" || !ship?.kuaidi100TaskId) return initialGate === "proceed" ? { status: "skipped" } : initialGate;
  const taskId = ship.kuaidi100TaskId;
  const orderId = ship.kuaidi100OrderId;
  const maxAttempts = Math.max(1, Math.min(3, Math.trunc(opts?.maxAttempts ?? 3)));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) {
      const [pNow, sNow, rNow] = await readState();
      const gate = classifyCurrentRefundPickupState(pNow, sNow, rNow, { expectedTaskId: taskId, requirePendingFreeze: opts?.requirePendingFreeze, refundId: opts?.refundId });
      if (gate !== "proceed") return gate;
    }
    try {
      await logisticsPort.cancelPickup(taskId, "buyer_refund_requested_auto_cancel", orderId, "platform_prepaid");
      break;
    } catch (err: unknown) {
      const [pErr, sErr, rErr] = await readState();
      const errGate = classifyCurrentRefundPickupState(pErr, sErr, rErr, { expectedTaskId: taskId, requirePendingFreeze: opts?.requirePendingFreeze, refundId: opts?.refundId });
      if (errGate !== "proceed") return errGate;
      const cls = classifyGatewayError(err);
      if (attempt === maxAttempts - 1 || cls === "circuit_open" || cls === "failed") {
        throw buildGatewayCancelError(err, taskId, orderId, cls);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  for (let casAttempt = 0; casAttempt < 3; casAttempt++) {
    const [freshPkgAfter, freshShip, freshRefAfter] = await readState();
    if (freshPkgAfter && isCancelledPkgStatus(freshPkgAfter.status) && (!freshShip || freshShip.status === "cancelled")) {
      return { status: "already_cleared", taskId, orderId };
    }
    if (freshShip?.status === "ready_to_ship" && !freshShip.kuaidi100TaskId) {
      return { status: "already_cleared", taskId, orderId };
    }
    if (freshPkgAfter && (freshPkgAfter.status === "shipped" || freshPkgAfter.status === "signed")) {
      return { status: "skipped" };
    }
    if (freshShip && (freshShip.status === "in_transit" || freshShip.status === "signed")) {
      return { status: "skipped" };
    }
    if (freshShip?.status === "pickup_scheduled" && freshShip.kuaidi100TaskId && freshShip.kuaidi100TaskId !== taskId) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "取消取件后运单已切换为新预约任务，请核实新任务", { taskId: freshShip.kuaidi100TaskId, orderId: freshShip.kuaidi100OrderId });
    }
    if (!freshPkgAfter || (freshPkgAfter.status !== "ready_to_ship" && freshPkgAfter.status !== "manual_hold")) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "取消取件期间包裹状态并发变更，请刷新后重试", { taskId, orderId });
    }
    if (!freshShip || freshShip.status !== "pickup_scheduled" || freshShip.kuaidi100TaskId !== taskId) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "取消取件后运单状态并发变更，请刷新后重试", { taskId, orderId });
    }
    const reset = await transitionDoc(db, COLLECTIONS.SHIPMENTS, freshShip, "ready_to_ship", (cur) => ({
      ...CLEAR_SCHEDULED_SHIPMENT_FIELDS,
      pickupScheduledAt: undefined, expectedPickupText: "买家申请退款，已自动取消上门取件",
      pickupRetryCount: (cur.pickupRetryCount ?? 0) + 1, ...voidedTrackingPatch(cur),
    }), now);
    if (reset.moved) {
      return opts?.requirePendingFreeze && opts.refundId && freshRefAfter?.status === "rejected"
        ? { status: "rejected_after_cancel", taskId, orderId }
        : { status: "cancelled", taskId, orderId };
    }
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "取消取件后运单状态并发变更，请刷新后重试", { taskId, orderId });
}

async function selectReturnedPackageOrderIds(
  db: DbAdapter, pkg: OrderPackageDoc, orderMap: ReadonlyMap<string, OrderDoc>,
): Promise<OrderId[]> {
  const existingOrderIds = pkg.orderIds.filter((oid) => orderMap.has(oid));
  if (existingOrderIds.length <= 1) return existingOrderIds;
  const targetKeys = new Set<string>([...(pkg.confirmedRefundOrderIds ?? []), ...(pkg.aftersaleOrderIds ?? [])].map((s) => s.trim()).filter(Boolean));
  if (targetKeys.size === 0) return existingOrderIds;
  const matched = new Set<string>();
  for (const oid of existingOrderIds) {
    if (targetKeys.has(oid)) matched.add(oid);
    const ext = orderMap.get(oid)?.externalOrderId?.trim();
    if (ext && targetKeys.has(ext)) matched.add(oid);
  }
  if (matched.size === 0 && pkg.channel === "douyin_online") {
    const dedupMap = await getExternalOrderIndices(db, [...targetKeys], "dedup");
    let sawNonFulfillment = false;
    for (const idx of dedupMap.values()) {
      const cls = classifyExternalOrderIndex(idx);
      if (cls.kind === "fulfillment" && idx.packageId === pkg._id && idx.orderId && orderMap.has(idx.orderId)) matched.add(idx.orderId);
      else if (cls.kind !== "fulfillment") sawNonFulfillment = true;
    }
    if (matched.size === 0 && sawNonFulfillment) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "退货售后目标单号命中非履约或歧义外部索引，已中止整包兜底退款以防误伤同包健康子单");
    }
  }
  return matched.size > 0 ? existingOrderIds.filter((oid) => matched.has(oid)) : existingOrderIds;
}

export { projectDoubleBlindWeaverIdentity, type DoubleBlindWeaverProjection };

export interface BuyerOrderHistoryItem {
  order: OrderDoc; packageId?: string; packageStatus?: OrderPackageDoc["status"]; dueAt?: number; shippedAt?: number; signedAt?: number;
  trackingNo?: string; carrierCode?: string; shipmentStatus?: ShipmentDoc["status"];
  bagQrCode?: string; passportClaimedAt?: number;
  weaverProvince?: string; weaverShortCode?: string; weaverDisplayLabel?: string; preferredWeaverShortCode?: string;
  prepayPayParams?: Record<string, string>; prepayCreatedAt?: number;
  latestRefund?: Pick<RefundDoc, "_id" | "status" | "trigger" | "amountFen" | "createdAt" | "completedAt">;
}

export async function listBuyerOrders(db: DbAdapter, buyerUserId: string, limit: number = 50, nowUtcMs: number = Date.now()): Promise<BuyerOrderHistoryItem[]> {
  const cleanBuyerId = String(buyerUserId ?? "").trim();
  if (!cleanBuyerId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "buyerUserId 不能为空");
  const orders = await db.findWhere<OrderDoc>(COLLECTIONS.ORDERS, { buyerUserId: cleanBuyerId, channel: "mp_wechat" }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: Math.min(Math.max(Math.trunc(limit), 1), 100) });
  if (orders.length === 0) return [];
  const unpaidPayIds = orders.filter((o) => o.status === "unpaid").map((o) => o.paymentId ?? paymentId(o._id));
  const [pkgs, refunds, unpaidPayMap] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { buyerUserId: cleanBuyerId }),
    findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "orderId", orders.map((o) => o._id)),
    unpaidPayIds.length > 0 ? getManyByIds<PaymentDoc>(db, COLLECTIONS.PAYMENTS, unpaidPayIds) : Promise.resolve(new Map<string, PaymentDoc>()),
  ]);
  const pkgByOrderId = new Map<string, OrderPackageDoc>(), latestRefundByOrderId = new Map<string, RefundDoc>();
  for (const pkg of pkgs) if (pkg.channel === "mp_wechat" && Array.isArray(pkg.orderIds)) for (const oid of pkg.orderIds) if (!pkgByOrderId.has(oid)) pkgByOrderId.set(oid, pkg);
  const relevantPkgs = [...new Set(pkgByOrderId.values())];
  const relevantPkgIds = relevantPkgs.map((p) => p._id);
  const weaverIds = [...new Set(relevantPkgs.map((p) => p.assignedWeaverId).filter((id): id is NonNullable<OrderPackageDoc["assignedWeaverId"]> => Boolean(id)))];
  const [shipMap, weaverMap] = await Promise.all([
    relevantPkgIds.length > 0 ? getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, relevantPkgIds.map((id) => shipmentId(id))) : Promise.resolve(new Map<string, ShipmentDoc>()),
    weaverIds.length > 0 ? getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds) : Promise.resolve(new Map<string, UserDoc>()),
  ]);
  for (const r of refunds) if (r.channel === "mp_wechat") { const prev = latestRefundByOrderId.get(r.orderId); if (!prev || r.createdAt > prev.createdAt) latestRefundByOrderId.set(r.orderId, r); }
  return orders.map((order) => {
    const pkg = pkgByOrderId.get(order._id), ship = pkg ? shipMap.get(shipmentId(pkg._id)) : undefined, latestRef = latestRefundByOrderId.get(order._id);
    const weaverProj = pkg?.assignedWeaverId ? projectDoubleBlindWeaverIdentity(weaverMap.get(pkg.assignedWeaverId)) : {};
    const payDoc = order.status === "unpaid" ? unpaidPayMap.get(order.paymentId ?? paymentId(order._id)) : undefined;
    const payTs = payDoc?.prepayCreatedAt ?? order.createdAt;
    const validPrepay = payDoc?.status === "init" && payDoc.prepayPayParams && nowUtcMs - payTs < 15 * MINUTE_MS;
    let safeOrder: OrderDoc = order;
    if ("preferredWeaverId" in order || "reservedStockDocId" in order) {
      safeOrder = { ...order };
      delete safeOrder.preferredWeaverId;
      delete safeOrder.reservedStockDocId;
    }
    return {
      order: safeOrder,
      ...(pkg ? { packageId: pkg._id, packageStatus: pkg.status, dueAt: pkg.dueAt, shippedAt: pkg.shippedAt, signedAt: pkg.signedAt, ...(pkg.bagQrCode ? { bagQrCode: pkg.bagQrCode } : {}), ...(pkg.passportClaimedAt ? { passportClaimedAt: pkg.passportClaimedAt } : {}) } : {}),
      ...weaverProj,
      ...(order.preferredWeaverShortCode ? { preferredWeaverShortCode: order.preferredWeaverShortCode } : {}),
      ...(ship ? { trackingNo: ship.trackingNo, carrierCode: ship.carrierCode, shipmentStatus: ship.status } : {}),
      ...(validPrepay ? { prepayPayParams: payDoc!.prepayPayParams, prepayCreatedAt: payTs } : {}),
      ...(latestRef ? { latestRefund: { _id: latestRef._id, status: latestRef.status, trigger: latestRef.trigger, amountFen: latestRef.amountFen, createdAt: latestRef.createdAt, completedAt: latestRef.completedAt } } : {}),
    };
  });
}

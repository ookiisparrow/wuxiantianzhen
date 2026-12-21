import {
  AppError, COLLECTIONS, ERROR_CODES, LEDGER_ACCOUNT_CODES, MINUTE_MS, PROVINCE_SHORT_CODES, SHIPMENT_STATUS_SPEC, ZERO_FEN,
  addFen, asLedgerEntryId, asOrderId, asPackageId, asPaymentId, asPositiveFen, asRecruitFunnelId, asRefundId, asUserId,
  buildNormalizedPackageAftersalePatch, canTransition, classifyGatewayError, normalizeProvinceBase,
  type ExternalOrderIndexDoc, type Fen, type OrderDoc, type OrderId, type OrderPackageDoc, type PackageItemSnapshot,
  type PaymentDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type StyleDoc, type UserDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite } from "../../kit/db.ts";
import { externalOrderIndexId, ledgerKeyLossComp, ledgerKeyQualityRefund, paymentId, refundId, shipmentId } from "../../kit/ids.ts";
import { accrueSettledPackage, postLedgerPair, refundWeaverDeposit } from "../../kit/ledger.ts";
import {
  cancelPackageShipmentAndStickerTx, closeOpenQcReviewsTx, detachOrderFromItems, markPackageOrdersRefundedTx, sumItemsMin, sumPackageCraftAndYarn,
} from "../../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../../kit/queue.ts";
import { isRestockablePackageItem, releaseStockReservationForOrderOrPackage, restockFilteredItemsTx } from "../../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../../kit/transition.ts";
import type { LogisticsPort, PaymentPort, PaymentRefundStatus } from "../../ports/index.ts";

export interface PartialReturnPartition {
  isSplit: boolean;
  returnedOrderIds: OrderId[];
  survivingOrderIds: OrderId[];
  returnedExternalIds: string[];
  survivingExternalIds: string[];
  returnedItems: PackageItemSnapshot[];
  survivingItems: PackageItemSnapshot[];
  returnedMin: number;
  survivingMin: number;
  returnedPaidTotalFen: Fen;
}

export const IN_MAKING_STATUSES: readonly OrderPackageDoc["status"][] = ["making", "photo_review", "awaiting_seal", "ready_to_ship"];
export const REFUND_TRIGGER_RULES: Record<Exclude<RefundDoc["trigger"], "buyer_pre_dispatch" | "pilot_deposit">, { allowedFrom: readonly OrderPackageDoc["status"][]; toStatus: OrderPackageDoc["status"] }> = {
  quality_defect: { allowedFrom: ["signed"], toStatus: "quality_refunded" },
  logistics_loss: { allowedFrom: ["shipped"], toStatus: "lost_compensated" },
  in_transit_intercept: { allowedFrom: ["shipped"], toStatus: "cancelled_made" },
  buyer_in_making: { allowedFrom: [...IN_MAKING_STATUSES, "manual_hold"], toStatus: "cancelled_made" },
  buyer_return_7d: { allowedFrom: ["signed"], toStatus: "returned" },
};

export function assertRefundTriggerAllowed(trigger: RefundDoc["trigger"], pkgStatus: OrderPackageDoc["status"]): void {
  const rule = trigger === "buyer_pre_dispatch" || trigger === "pilot_deposit" ? undefined : REFUND_TRIGGER_RULES[trigger];
  if (!rule || !rule.allowedFrom.includes(pkgStatus)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkgStatus}) 不支持退款类型 (${trigger})`);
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

export async function raiseRefundFailedAlert(db: DbAdapter, refDoc: RefundDoc, reason: string, nowUtcMs: number): Promise<void> {
  const isDeposit = refDoc.trigger === "pilot_deposit";
  await ensureIdempotentAlertTicket(db, {
    _id: `tkt_wx_refund_failed_${refDoc._id}`,
    userId: refDoc.operatorId?.startsWith("usr_") ? asUserId(refDoc.operatorId) : "admin",
    role: isDeposit ? "weaver" : "buyer",
    type: "after_sale",
    relatedId: refDoc.packageId,
    nowUtcMs,
    alertSeverity: "critical",
    content: `微信退款单 ${refDoc._id}（订单 ${refDoc.orderId}，包裹 ${refDoc.packageId}，金额 ${(refDoc.amountFen / 100).toFixed(2)} 元）退款失败：${reason}，请立即核实并人工补退`,
  });
  await emitAdminSystemAlert(db, {
    alertId: `alert_wx_refund_failed_${refDoc._id}`,
    scene: "wx_refund_failed",
    nowUtcMs,
    payload: { refundId: refDoc._id, orderId: refDoc.orderId, packageId: refDoc.packageId, amountFen: refDoc.amountFen, reason },
  });
}

export async function callWxInitiateRefund(
  db: DbAdapter,
  paymentPort: Pick<PaymentPort, "initiateRefund">,
  p: { orderId: string; outRefundNo: string; refundFen: Fen; totalFen: Fen; reason: string; errorPrefix?: string; paymentDoc?: PaymentDoc | null },
): Promise<{ wxRefundId?: string; status?: PaymentRefundStatus }> {
  const payDoc = p.paymentDoc !== undefined ? p.paymentDoc : await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(p.orderId));
  const gw = await paymentPort.initiateRefund({ mchId: payDoc?.mchId ?? "MCH_DEFAULT", outTradeNo: payDoc?.outTradeNo ?? `WXTZ_${p.orderId}`, outRefundNo: p.outRefundNo, refundFen: p.refundFen, totalFen: p.totalFen, reason: p.reason });
  if (gw.status === "ABNORMAL" || gw.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${p.errorPrefix ?? "微信退款网关返回异常状态"}：${gw.status}`, { status: gw.status, definitiveFailure: true });
  return { wxRefundId: gw.wxRefundId ?? gw.refundId, status: gw.status };
}

export async function saveRefundingWxIdIfPresent(db: DbAdapter, refDoc: RefundDoc, wxRefundId: string | undefined): Promise<RefundDoc> {
  if (!wxRefundId || wxRefundId === refDoc.wxRefundId) return refDoc;
  const upd = await atomicPatchStateDoc(db, COLLECTIONS.REFUNDS, refDoc._id, (cur) => cur.status === "refunding", (cur) => ({ wxRefundId, version: cur.version + 1 }));
  return upd.updated && upd.doc ? upd.doc : { ...refDoc, wxRefundId };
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
    const voidPatch = toStatus === "cancelled" && sh.trackingNo
      ? { voidedTrackingNos: [...new Set([...(sh.voidedTrackingNos ?? []), sh.trackingNo])] }
      : {};
    await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, toStatus, { ...voidPatch, ...patch }, now, "运单状态流转并发冲突");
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

export const sumOrdersPaidFen = (orderIds: readonly string[], orderMap: ReadonlyMap<string, OrderDoc>): Fen =>
  orderIds.reduce<Fen>((t, oid) => { const ord = orderMap.get(oid); return ord ? addFen(t, ord.totalPaidFen) : t; }, ZERO_FEN);

export async function loadPkgRefundContext(db: DbAdapter, pkg: OrderPackageDoc) {
  const primaryOrderId: OrderId = pkg.orderIds[0] ?? asOrderId(String(pkg._id));
  const [priorRefs, orderMap] = await Promise.all([
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { orderId: primaryOrderId }),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);
  return { primaryOrderId, orderMap, orderPaidTotalFen: sumOrdersPaidFen(pkg.orderIds, orderMap), rId: refundId(primaryOrderId, priorRefs.length + 1) };
}

export async function resolvePendingRefundByAdmin(
  db: DbAdapter,
  params: { refundId: string; adminUserId: string; approve: boolean; paymentPort?: Pick<PaymentPort, "initiateRefund" | "queryRefund">; logisticsPort?: LogisticsPort; confirmedFromWebhook?: boolean; wxRefundIdHint?: string; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now(), ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(params.refundId));
  const isRetryFromFailed = ref?.status === "failed", isRecoverFromRefunding = ref?.status === "refunding";
  if (!ref || (ref.status !== "pending_review" && !isRetryFromFailed && !isRecoverFromRefunding)) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单不在待审核或待重试状态");
  if (!params.approve) {
    if (isRetryFromFailed || isRecoverFromRefunding) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "已触发打款的退款单不可驳回，请重试或核销退款");
    const otherOpenRefsForPkg = await db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { packageId: ref.packageId }, (r) => r._id !== ref._id && (r.status === "pending_review" || r.status === "refunding"));
    const otherOpenOrderIds = new Set(otherOpenRefsForPkg.map((r) => r.orderId));
    return db.transaction(async (tx) => {
      const rejected = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, ref, "rejected", { operatorId: params.adminUserId, completedAt: now }, now, "退款单状态竞争冲突");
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
  }
  if (ref.trigger === "pilot_deposit") {
    const depPayId = ref._id.startsWith("REF_DEP_") ? asPaymentId(ref._id.slice("REF_DEP_".length)) : paymentId(ref.orderId);
    const depPay = (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, depPayId)) ?? (await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ref.orderId)));
    let tr1DepDoc: RefundDoc = ref;
    if (!isRecoverFromRefunding) {
      tr1DepDoc = await mustTransitionDoc(db, COLLECTIONS.REFUNDS, ref, "refunding", { operatorId: params.adminUserId }, now, "保证金退款单状态竞争冲突");
    }
    let depWxRefundId: string | undefined = params.wxRefundIdHint ?? tr1DepDoc.wxRefundId;
    if (!((isRecoverFromRefunding || isRetryFromFailed) && params.confirmedFromWebhook) && params.paymentPort) {
      const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1DepDoc, now, async () => {
        if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
          let q: Awaited<ReturnType<NonNullable<PaymentPort["queryRefund"]>>>;
          try {
            q = await params.paymentPort!.queryRefund({ mchId: depPay?.mchId ?? "MCH_DEFAULT", outRefundNo: ref._id });
          } catch (qErr: unknown) {
            throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `查询微信保证金退款失败：${qErr instanceof Error ? qErr.message : String(qErr)}`, { parseError: true });
          }
          if (q.status === "SUCCESS") return { wxRefundId: q.wxRefundId ?? q.refundId ?? depWxRefundId };
          if (q.status === "PROCESSING") return { wxRefundId: q.wxRefundId ?? q.refundId ?? depWxRefundId, stillProcessing: true };
          if (q.status === "ABNORMAL" || q.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信保证金退款查询返回异常状态：${q.status}`, { status: q.status, definitiveFailure: true });
        }
        const initRes = await callWxInitiateRefund(db, params.paymentPort!, { orderId: ref.orderId, outRefundNo: ref._id, refundFen: asPositiveFen(ref.amountFen), totalFen: depPay ? depPay.amountFen : asPositiveFen(ref.amountFen), reason: ref.reason || "历史试跑期保证金退还", paymentDoc: depPay });
        return { wxRefundId: initRes.wxRefundId ?? depWxRefundId, ...(initRes.status !== "SUCCESS" ? { stillProcessing: true } : {}) };
      });
      if (gwOut.stillProcessing) return saveRefundingWxIdIfPresent(db, tr1DepDoc, gwOut.wxRefundId);
      depWxRefundId = gwOut.wxRefundId;
    }
    return db.transaction(async (tx) => {
      const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, tr1DepDoc._id);
      if (!curRef) throw new AppError(ERROR_CODES.NOT_FOUND, `退款单不存在：${tr1DepDoc._id}`);
      if (curRef.status === "succeeded") return curRef;
      const weaverId = depPay?.buyerUserId ?? ref.operatorId ?? "";
      if (weaverId && depPay) {
        const res = await refundWeaverDeposit(tx, weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, now, `deposit_out:${depPay._id}`);
        const payUpd = await tx.atomicUpdate<PaymentDoc>(COLLECTIONS.PAYMENTS, depPay._id, (p) => p.status === "paid", (p) => ({ ...p, status: "closed" }));
        if (!payUpd.updated && payUpd.doc?.status === "paid") throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金支付单状态并发变更");
        if (res.posted && ref.packageId) {
          const fUpd = await atomicPatchStateDoc(tx, COLLECTIONS.RECRUIT_FUNNEL, asRecruitFunnelId(String(ref.packageId)), () => true, (f) => ({ depositStatus: "refunded" as const, version: f.version + 1, updatedAt: now }));
          if (!fUpd.updated && fUpd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "漏斗保证金状态并发变更");
        }
      }
      return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { wxRefundId: depWxRefundId, completedAt: now }, now, "保证金退款单状态竞争冲突");
    });
  }
  const [ord, pkg] = await Promise.all([db.get<OrderDoc>(COLLECTIONS.ORDERS, ref.orderId), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId)]);
  if (ord?.status === "refunded" && !isRecoverFromRefunding && !isRetryFromFailed) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, "关联订单已退款");
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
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
  let cancelledPickupTaskId: string | undefined;
  if (isFreshApproval && ref.trigger === "buyer_in_making" && existingShipPre) {
    if (existingShipPre.status === "in_transit" || existingShipPre.status === "signed") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹已被快递员揽收发出，禁止按未发货退单处理，请改走拦截或退货流程");
    if (existingShipPre.status === "pickup_scheduled" && existingShipPre.kuaidi100TaskId && params.logisticsPort) {
      try {
        await params.logisticsPort.cancelPickup(existingShipPre.kuaidi100TaskId, "buyer_refund_cancelled", existingShipPre.kuaidi100OrderId, "platform_prepaid");
        cancelledPickupTaskId = existingShipPre.kuaidi100TaskId;
      } catch (err: unknown) { if (err instanceof AppError) throw err; throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `取消快递上门取件失败，已中止退款与余货回库以防重复发货：${err instanceof Error ? err.message : String(err)}`); }
    }
  }
  let tr1Doc: RefundDoc = ref, prevPkgStatus: OrderPackageDoc["status"] = pkg.status;
  if (!isRecoverFromRefunding) {
    let phase1: { doc: RefundDoc; prevStatus: OrderPackageDoc["status"] } | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        phase1 = await db.transaction(async (tx) => {
          const freshRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, ref._id);
          if (!freshRef || (freshRef.status !== "pending_review" && freshRef.status !== "failed")) {
            throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
          }
          let localPrevStatus: OrderPackageDoc["status"] = pkg.status;
          if (isFreshApproval) {
            const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
            if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `关联包裹不存在：${ref.packageId}`);
            localPrevStatus = freshPkg.status;
            assertRefundTriggerAllowed(ref.trigger, freshPkg.status);
            if (cancelledPickupTaskId) {
              const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(freshPkg._id));
              if (freshShip && (freshShip.status === "in_transit" || freshShip.status === "signed")) {
                throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹已被快递员揽收发出，禁止按未发货退单处理，请改走拦截或退货流程");
              }
              if (freshShip?.kuaidi100TaskId && freshShip.kuaidi100TaskId !== cancelledPickupTaskId) {
                throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹运单任务已更新，请刷新重试");
              }
            }
            const rule = REFUND_TRIGGER_RULES[ref.trigger as Exclude<RefundDoc["trigger"], "buyer_pre_dispatch" | "pilot_deposit">];
            const qcPassedInTx = freshPkg.status === "awaiting_seal" || freshPkg.status === "ready_to_ship" || freshPkg.isReadyStockReuse || (freshPkg.status === "manual_hold" && Boolean(freshPkg.bagQrCode || existingShipPre || hadApprovedQcReview));
            const hasRestockable = ref.trigger === "buyer_in_making" && freshPkg.itemsSnapshot.some((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
            const needsPendingStockQc = ref.trigger === "buyer_in_making" && !qcPassedInTx && hasRestockable && Boolean(freshPkg.assignedWeaverId) && freshRef.weaverCraftPolicy === "keep_as_stock";
            await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, rule.toStatus, ref.trigger === "buyer_in_making" ? { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved", ...(needsPendingStockQc ? { pendingStockQcAt: now } : {}) } : { aftersaleState: "resolved" }, now, "包裹状态竞争冲突");
            if (ref.trigger === "logistics_loss") await transitionShipmentIfAllowedTx(tx, freshPkg._id, "lost_or_damaged", now);
            else if (ref.trigger === "in_transit_intercept") await transitionShipmentIfAllowedTx(tx, freshPkg._id, "cancelled", now);
            else if (ref.trigger === "buyer_in_making") {
              await cancelPackageShipmentAndStickerTx(tx, freshPkg, now);
              await closeOpenQcReviewsTx(tx, openQcReviewIds, { decidedBy: params.adminUserId, rejectReason: "买家退款取消订单", nowUtcMs: now });
            }
          }
          return { doc: await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, freshRef, "refunding", { operatorId: params.adminUserId }, now, "退款单状态竞争冲突"), prevStatus: localPrevStatus };
        });
        break;
      } catch (err: unknown) {
        if (cancelledPickupTaskId && err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue;
        throw err;
      }
    }
    if (!phase1) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退款单状态竞争冲突");
    tr1Doc = phase1.doc; prevPkgStatus = phase1.prevStatus;
  }
  if (ref.trigger === "buyer_pre_dispatch") await releaseStockReservationForOrderOrPackage(db, { orderIds: [ref.orderId], packageId: ref.packageId, nowUtcMs: now });
  let wxRefundId: string | undefined = params.wxRefundIdHint ?? tr1Doc.wxRefundId;
  if (!((isRecoverFromRefunding || isRetryFromFailed) && params.confirmedFromWebhook) && params.paymentPort && ord) {
    const gwOut = await executeWxRefundWithRevert<{ wxRefundId?: string; stillProcessing?: boolean }>(db, tr1Doc, now, async () => {
      if (isRecoverFromRefunding && params.paymentPort!.queryRefund) {
        const payDoc = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(ord._id));
        let q: Awaited<ReturnType<NonNullable<PaymentPort["queryRefund"]>>>;
        try {
          q = await params.paymentPort!.queryRefund({ mchId: payDoc?.mchId ?? "MCH_DEFAULT", outRefundNo: ref._id });
        } catch (qErr: unknown) {
          throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `查询微信退款状态失败：${qErr instanceof Error ? qErr.message : String(qErr)}`, { parseError: true });
        }
        if (q.status === "SUCCESS") return { wxRefundId: q.wxRefundId ?? q.refundId ?? wxRefundId };
        if (q.status === "PROCESSING") return { wxRefundId: q.wxRefundId ?? q.refundId ?? wxRefundId, stillProcessing: true };
        if (q.status === "ABNORMAL" || q.status === "CLOSED") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `微信退款查询返回异常状态：${q.status}`, { status: q.status, definitiveFailure: true });
      }
      const initRes = await callWxInitiateRefund(db, params.paymentPort!, { orderId: ord._id, outRefundNo: ref._id, refundFen: amt, totalFen: ord.totalPaidFen, reason: ref.reason || ref.trigger });
      return { wxRefundId: initRes.wxRefundId ?? wxRefundId, ...(initRes.status !== "SUCCESS" ? { stillProcessing: true } : {}) };
    });
    if (gwOut.stillProcessing) return saveRefundingWxIdIfPresent(db, tr1Doc, gwOut.wxRefundId);
    wxRefundId = gwOut.wxRefundId;
  }
  const qcPassedForStock = isFreshApproval
    ? prevPkgStatus === "awaiting_seal" || prevPkgStatus === "ready_to_ship" || pkg.isReadyStockReuse || (prevPkgStatus === "manual_hold" && Boolean(pkg.bagQrCode || existingShipPre || hadApprovedQcReview))
    : Boolean(pkg.isReadyStockReuse || pkg.bagQrCode || existingShipPre || hadApprovedQcReview);
  const lossLedgerId = ref._id === `ref_loss_${pkg._id}` ? ledgerKeyLossComp(pkg._id) : `${ledgerKeyLossComp(pkg._id)}:${ref._id}`;
  const ledgerSpec = ({
    buyer_pre_dispatch: { _id: `pre_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: `派单前顾客自动秒退重试完成 ${ref.orderId}` },
    quality_defect: { _id: ledgerKeyQualityRefund(ref._id), eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "质量瑕疵全额退买家（不结该单工价，不倒扣织女其他应得）" },
    logistics_loss: { _id: lossLedgerId, eventType: "loss_comp", bizId: pkg._id, debit: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, memo: "快递丢损平台兜底赔买家（照常给织女结全量工价）" },
    buyer_in_making: { _id: `cancel_made_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "开工后买家取消退款，已审固定款转入余货专区" },
    buyer_return_7d: { _id: `ret7d_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "签收7天无理由退货退款（寄回运营收件点验收，不计入织女居家现货）" },
    in_transit_intercept: { _id: `intercept_ref:${ref._id}`, eventType: "quality_refund", bizId: ref._id, debit: LEDGER_ACCOUNT_CODES.REV_PRODUCT_SALES, memo: "在途包裹拦截退回退款" },
  } as const)[ref.trigger];
  const completedRef = await db.transaction(async (tx) => {
    if (ref.trigger === "buyer_in_making" && qcPassedForStock) await restockFilteredItemsTx(tx, pkg, (it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)), now);
    await postLedgerPair(tx, { _id: asLedgerEntryId(ledgerSpec._id), eventType: ledgerSpec.eventType, bizId: ledgerSpec.bizId, legalEntityId: pkg.legalEntityId, debitAccount: ledgerSpec.debit, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: amt, memo: ledgerSpec.memo, createdAt: now });
    if (ref.trigger === "quality_defect" && pkg.assignedWeaverId) {
      const crUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => ({ ...u, creditScore: Math.max(0, Math.min(105, (u.creditScore ?? 100) - 15)), updatedAt: now }));
      if (!crUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "reviewRefund.weaverMissing", weaverId: pkg.assignedWeaverId }));
    } else if (ref.trigger === "logistics_loss") await accrueLostPackageForWeaverTx(tx, pkg, now);
    if (ord) await markPackageOrdersRefundedTx(tx, [ord._id], now);
    return mustTransitionDoc(tx, COLLECTIONS.REFUNDS, tr1Doc, "succeeded", {
      wxRefundId, completedAt: now, ...(ref.trigger === "logistics_loss" ? { courierClaimStatus: "pending" as const } : {}), ...(ref.trigger === "buyer_return_7d" || (ref.trigger === "in_transit_intercept" && ref.weaverCraftPolicy !== "keep_as_stock") ? { returnStationStatus: "received_at_station" as const } : {}),
    }, now, "退款单状态竞争冲突");
  });
  if (ref.trigger === "buyer_in_making" && pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return completedRef;
}

export function partitionPackageForPartialReturn(
  pkg: OrderPackageDoc,
  refundedOrderIds: readonly string[],
  orderMap: ReadonlyMap<string, OrderDoc>,
): PartialReturnPartition {
  const retOrderSet = new Set(refundedOrderIds);
  const returnedOrderIds = pkg.orderIds.filter((oid) => retOrderSet.has(oid));
  const survivingOrderIds = pkg.orderIds.filter((oid) => !retOrderSet.has(oid));
  const returnedPaidTotalFen = returnedOrderIds.reduce<Fen>((s, oid) => addFen(s, orderMap.get(oid)?.totalPaidFen ?? ZERO_FEN), ZERO_FEN);
  if (returnedOrderIds.length === 0 || survivingOrderIds.length === 0) {
    return {
      isSplit: false, returnedOrderIds: [...pkg.orderIds], survivingOrderIds: [],
      returnedExternalIds: [...pkg.externalOrderIds], survivingExternalIds: [],
      returnedItems: [...pkg.itemsSnapshot], survivingItems: [],
      returnedMin: pkg.totalMin, survivingMin: 0, returnedPaidTotalFen,
    };
  }
  let curItems = [...pkg.itemsSnapshot];
  const returnedItems: PackageItemSnapshot[] = [];
  const retExtSet = new Set<string>();
  for (const oid of returnedOrderIds) {
    const ord = orderMap.get(oid);
    if (ord?.externalOrderId?.trim()) retExtSet.add(ord.externalOrderId.trim());
    if (!ord) continue;
    const det = detachOrderFromItems(curItems, ord.skuCode, ord.qty);
    curItems = det.nextItems;
    returnedItems.push(...det.detachedItems);
  }
  const survivingItems = curItems;
  const returnedExternalIds = pkg.externalOrderIds.filter((ext) => retExtSet.has(ext.trim()));
  const survivingExternalIds = pkg.externalOrderIds.filter((ext) => !retExtSet.has(ext.trim()));
  const canSplit = returnedItems.length > 0 && survivingItems.length > 0;
  return canSplit
    ? {
        isSplit: true, returnedOrderIds, survivingOrderIds, returnedExternalIds, survivingExternalIds,
        returnedItems, survivingItems, returnedMin: sumItemsMin(returnedItems), survivingMin: sumItemsMin(survivingItems), returnedPaidTotalFen,
      }
    : {
        isSplit: false, returnedOrderIds, survivingOrderIds: [],
        returnedExternalIds: [...pkg.externalOrderIds], survivingExternalIds: [],
        returnedItems: [...pkg.itemsSnapshot], survivingItems: [],
        returnedMin: pkg.totalMin, survivingMin: 0, returnedPaidTotalFen,
      };
}

export async function cancelScheduledMpPickupForRefund(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  logisticsPort: Pick<LogisticsPort, "cancelPickup"> | undefined,
  now: number,
): Promise<void> {
  if ((pkg.status !== "ready_to_ship" && pkg.status !== "manual_hold") || !logisticsPort) return;
  const ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  if (!ship || ship.status !== "pickup_scheduled" || !ship.kuaidi100TaskId) return;
  let cancelSucceeded = false;
  let cancelError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await logisticsPort.cancelPickup(ship.kuaidi100TaskId, "buyer_refund_requested_auto_cancel", ship.kuaidi100OrderId, "platform_prepaid");
      cancelSucceeded = true;
      break;
    } catch (err: unknown) {
      cancelError = err instanceof Error ? err.message : String(err);
      if (attempt < 2) await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (!cancelSucceeded) {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `自动取消已预约上门取件失败，暂不创建退款单以免包裹被揽收后死锁：${cancelError}`);
  }
  const freshShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
  const reset = freshShip && freshShip.status === "pickup_scheduled" && freshShip.kuaidi100TaskId === ship.kuaidi100TaskId
    ? await transitionDoc(
      db,
      COLLECTIONS.SHIPMENTS,
      freshShip,
      "ready_to_ship",
      (cur) => ({
        kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined,
        trackingNo: undefined, carrierCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
        pickupScheduledAt: undefined, expectedPickupText: "买家申请退款，已自动取消上门取件",
        pickupRetryCount: (cur.pickupRetryCount ?? 0) + 1,
        ...(cur.trackingNo ? { voidedTrackingNos: [...new Set([...(cur.voidedTrackingNos ?? []), cur.trackingNo])] } : {}),
      }),
      now,
    )
    : { moved: false, doc: freshShip };
  if (!reset.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, "取消取件后运单状态并发变更，请刷新后重试");
}

export async function selectReturnedPackageOrderIds(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  orderMap: ReadonlyMap<string, OrderDoc>,
): Promise<OrderId[]> {
  const existingOrderIds = pkg.orderIds.filter((oid) => orderMap.has(oid));
  if (existingOrderIds.length <= 1) return existingOrderIds;
  const targetKeys = new Set<string>([
    ...(pkg.confirmedRefundOrderIds ?? []),
    ...(pkg.aftersaleOrderIds ?? []),
  ].map((s) => s.trim()).filter(Boolean));
  if (targetKeys.size === 0) return existingOrderIds;

  const matched = new Set<string>();
  for (const oid of existingOrderIds) {
    if (targetKeys.has(oid)) matched.add(oid);
    const ext = orderMap.get(oid)?.externalOrderId?.trim();
    if (ext && targetKeys.has(ext)) matched.add(oid);
  }
  if (matched.size === 0 && pkg.channel === "douyin_online") {
    const idxKeys = [...targetKeys].map((extId) => externalOrderIndexId("douyin_online", extId));
    const idxMap = await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKeys);
    for (const idx of idxMap.values()) {
      if (idx.orderId && orderMap.has(idx.orderId)) matched.add(idx.orderId);
    }
  }
  return matched.size > 0 ? existingOrderIds.filter((oid) => matched.has(oid)) : existingOrderIds;
}

const PROVINCE_BY_SHORT_CODE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(PROVINCE_SHORT_CODES).map(([prov, code]) => [code, prov]),
);

export interface DoubleBlindWeaverProjection {
  weaverProvince?: string;
  weaverShortCode?: string;
  weaverDisplayLabel?: string;
}

export function projectDoubleBlindWeaverIdentity(weaver: UserDoc | undefined): DoubleBlindWeaverProjection {
  if (!weaver) return {};
  const weaverShortCode = weaver.weaverNo?.trim().toUpperCase() || undefined;
  const fromQuota = normalizeProvinceBase(weaver.cityQuotaKey?.split("-")[0] ?? "");
  const fromCode = weaverShortCode && weaverShortCode.length >= 2 ? PROVINCE_BY_SHORT_CODE[weaverShortCode.slice(0, 2)] : undefined;
  const weaverProvince = fromQuota || fromCode || undefined;
  const weaverDisplayLabel = weaverProvince && weaverShortCode ? `${weaverProvince} · ${weaverShortCode}` : (weaverShortCode ?? weaverProvince);
  return {
    ...(weaverProvince ? { weaverProvince } : {}),
    ...(weaverShortCode ? { weaverShortCode } : {}),
    ...(weaverDisplayLabel ? { weaverDisplayLabel } : {}),
  };
}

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
  const orders = await db.findWhere<OrderDoc>(COLLECTIONS.ORDERS, { buyerUserId: cleanBuyerId }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: Math.min(Math.max(Math.trunc(limit), 1), 100) });
  if (orders.length === 0) return [];
  const unpaidPayIds = orders.filter((o) => o.status === "unpaid").map((o) => o.paymentId ?? paymentId(o._id));
  const [pkgs, refunds, unpaidPayMap] = await Promise.all([
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { buyerUserId: cleanBuyerId }),
    findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "orderId", orders.map((o) => o._id)),
    unpaidPayIds.length > 0 ? getManyByIds<PaymentDoc>(db, COLLECTIONS.PAYMENTS, unpaidPayIds) : Promise.resolve(new Map<string, PaymentDoc>()),
  ]);
  const pkgByOrderId = new Map<string, OrderPackageDoc>(), latestRefundByOrderId = new Map<string, RefundDoc>();
  for (const pkg of pkgs) for (const oid of pkg.orderIds) if (!pkgByOrderId.has(oid)) pkgByOrderId.set(oid, pkg);
  const relevantPkgs = [...new Set(pkgByOrderId.values())];
  const relevantPkgIds = relevantPkgs.map((p) => p._id);
  const weaverIds = [...new Set(relevantPkgs.map((p) => p.assignedWeaverId).filter((id): id is NonNullable<OrderPackageDoc["assignedWeaverId"]> => Boolean(id)))];
  const [shipMap, weaverMap] = await Promise.all([
    relevantPkgIds.length > 0 ? getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, relevantPkgIds.map((id) => shipmentId(id))) : Promise.resolve(new Map<string, ShipmentDoc>()),
    weaverIds.length > 0 ? getManyByIds<UserDoc>(db, COLLECTIONS.USERS, weaverIds) : Promise.resolve(new Map<string, UserDoc>()),
  ]);
  for (const r of refunds) { const prev = latestRefundByOrderId.get(r.orderId); if (!prev || r.createdAt > prev.createdAt) latestRefundByOrderId.set(r.orderId, r); }
  return orders.map((order) => {
    const pkg = pkgByOrderId.get(order._id), ship = pkg ? shipMap.get(shipmentId(pkg._id)) : undefined, latestRef = latestRefundByOrderId.get(order._id);
    const weaverProj = pkg?.assignedWeaverId ? projectDoubleBlindWeaverIdentity(weaverMap.get(pkg.assignedWeaverId)) : {};
    const payDoc = order.status === "unpaid" ? unpaidPayMap.get(order.paymentId ?? paymentId(order._id)) : undefined;
    const payTs = payDoc?.prepayCreatedAt ?? order.createdAt;
    const validPrepay = payDoc?.status === "init" && payDoc.prepayPayParams && nowUtcMs - payTs < 15 * MINUTE_MS;
    const safeOrder: OrderDoc = order.preferredWeaverId ? { ...order, preferredWeaverId: undefined } : order;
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

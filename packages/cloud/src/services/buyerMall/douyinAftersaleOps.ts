import {
  COLLECTIONS, DAY_MS, AppError, ERROR_CODES, ZERO_FEN, asLedgerEntryId, asNonNegativeFen, asOrderId, asPackageId, asPositiveFen, asRefundId,
  buildNormalizedPackageAftersalePatch, mulFen, subFen,
  SHIPMENT_STATUS_SPEC, LEDGER_ACCOUNT_CODES, canTransition,
  type ExternalOrderIndexDoc, type Fen, type LedgerEntryDoc, type LedgerLine, type OrderDoc, type OrderId,
  type OrderPackageDoc, type PackageItemSnapshot, type RefundDoc, type ShipmentDoc, type StyleDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { readConfigValue } from "../../kit/config.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import {
  externalOrderIndexId, ledgerKeyAccrueYarn, ledgerKeyCourierClaim, ledgerKeyLossComp,
  ledgerKeyReturnAdvance, ledgerKeyReturnResaleBalance, shipmentId,
} from "../../kit/ids.ts";
import { accrueYarnOnShippedTx, postLedgerEntry, postLedgerPair } from "../../kit/ledger.ts";
import {
  CLEAR_AFTERSALE_PATCH, TERMINAL_PACKAGE_STATUSES, advanceShipmentToSignedTx,
  cancelPackageShipmentAndStickerTx, detachOrderFromItems, hasActiveAftersaleFreeze,
  insertSplitCancelledPackageTx, markPackageOrdersRefundedTx, mustCasPatchDoc, sumItemsMin, sumPackageCraftAndYarn,
} from "../../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../../kit/queue.ts";
import { isRestockablePackageItem, releaseReservationsByDocIdsTx, restockFilteredItemsTx, restoreClawedBackWeaverStockTx, reverseCancelledPackageWeaverStock } from "../../kit/stockLock.ts";
import { mustTransitionDoc, transitionOrderStatus } from "../../kit/transition.ts";
import type { LogisticsPort, PaymentPort, PaymentRefundStatus } from "../../ports/index.ts";
import {
  accrueLostPackageForWeaverTx, callWxInitiateRefund, executeWxRefundWithRevert,
  loadPackageChecked, loadPkgRefundContext, partitionPackageForPartialReturn,
  resolvePendingRefundByAdmin, saveRefundingWxIdIfPresent, selectReturnedPackageOrderIds,
  sumOrdersPaidFen, transitionShipmentIfAllowedTx,
} from "./helpers.ts";

const DEFAULT_DOUYIN_RETURN_ADVANCE_BP = 5000;

export async function recordDouyinReturnAtStation(
  db: DbAdapter, params: { packageId: string; adminUserId: string; advanceRatioBp?: number; advanceFen?: number; reason?: string; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; advanceFen: Fen; remainingBalanceFen: Fen; yarnAccrualFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { douyinOnlyMsg: "仅抖店渠道包裹适用退货站点二段结款登记", statuses: ["signed", "shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `当前包裹状态 (${s}) 不可登记退回平台退货站点`, requireWeaver: true });
  const isCancelledIntercept = pkg.status === "cancelled_made" || pkg.status === "cancelled_full";
  if (isCancelledIntercept && pkg.aftersaleState !== "in_transit_intercept" && pkg.aftersaleState !== "signed_return_pending") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不可登记退回平台退货站点`);
  }
  const { primaryOrderId, orderMap, orderPaidTotalFen, rId } = await loadPkgRefundContext(db, pkg);
  const refundedOrderIds = await selectReturnedPackageOrderIds(db, pkg, orderMap);
  const part = partitionPackageForPartialReturn(pkg, refundedOrderIds, orderMap);
  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn({ itemsSnapshot: part.returnedItems }), safeCraftTotal = asPositiveFen(craftTotal);
  let advanceFen: Fen;
  if (params.advanceFen !== undefined) {
    advanceFen = asPositiveFen(params.advanceFen);
    if (advanceFen > safeCraftTotal) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货首期先付金额不得超过该包纯工价总额");
  } else {
    let ratioBp = params.advanceRatioBp;
    if (ratioBp === undefined) {
      const rawCfgBp = readConfigValue<unknown>(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "settlementPolicy"), "douyinReturnAdvanceBp", undefined);
      ratioBp = typeof rawCfgBp === "number" && Number.isInteger(rawCfgBp) && rawCfgBp >= 1 && rawCfgBp <= 10000 ? rawCfgBp : DEFAULT_DOUYIN_RETURN_ADVANCE_BP;
    }
    if (!Number.isInteger(ratioBp) || ratioBp < 1 || ratioBp > 10000) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "advanceRatioBp 须为 1-10000 之间的整数万分比");
    advanceFen = asPositiveFen(Math.max(1, Math.min(safeCraftTotal, Math.floor((safeCraftTotal * ratioBp) / 10000))));
  }
  const remainingBalanceFen = subFen(safeCraftTotal, advanceFen), weaverId = pkg.assignedWeaverId!;
  const effectivePaidTotal = part.isSplit ? part.returnedPaidTotalFen : orderPaidTotalFen;
  const refOrderId = part.isSplit ? (part.returnedOrderIds[0] ?? primaryOrderId) : primaryOrderId;
  let refDoc: RefundDoc = {
    _id: rId, orderId: refOrderId, packageId: pkg._id, channel: "douyin_online", trigger: "buyer_return_7d", autoApproved: false,
    amountFen: effectivePaidTotal > 0 ? effectivePaidTotal : safeCraftTotal, weaverCraftPolicy: "keep_paid", status: "succeeded", operatorId: params.adminUserId,
    reason: params.reason?.trim() || "抖店 7 天无理由退回平台退货站点", returnStationStatus: "received_at_station", returnAdvanceFen: advanceFen, returnBalanceFen: remainingBalanceFen, version: 1, createdAt: now, completedAt: now,
  };
  await db.transaction(async (tx) => {
    let targetPkgId = pkg._id;
    if (part.isSplit) {
      const splitPkg = await insertSplitCancelledPackageTx(tx, pkg, { orderIds: part.returnedOrderIds, externalOrderIds: part.returnedExternalIds, itemsSnapshot: part.returnedItems, totalMin: part.returnedMin, status: "returned", aftersaleNote: params.reason?.trim() || "合单部分退货拆分至平台退货站点并先付预付工价", now });
      targetPkgId = splitPkg._id;
      refDoc = { ...refDoc, packageId: targetPkgId };
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { ...CLEAR_AFTERSALE_PATCH, orderIds: part.survivingOrderIds, externalOrderIds: part.survivingExternalIds, itemsSnapshot: part.survivingItems, totalMin: part.survivingMin, aftersaleNote: `合单部分退货已拆分 ${part.returnedOrderIds.length} 单，留存单正常结算` }, now, "包裹状态已变更，退货登记冲突");
      for (const extId of part.returnedExternalIds) { const idxKey = externalOrderIndexId("douyin_online", extId), idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey); if (idx) await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: targetPkgId }); }
    } else if (isCancelledIntercept) {
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, { aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "并发在途退单已退回平台退货站点并先付预付工价" }, now, "包裹状态已变更，退货登记冲突");
      await transitionShipmentIfAllowedTx(tx, pkg._id, "cancelled", now);
    } else {
      await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "returned", { aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "已退回平台退货站点并先付预付工价" }, now, "包裹状态已变更，退货登记冲突");
      if (pkg.status === "shipped") await transitionShipmentIfAllowedTx(tx, pkg._id, "cancelled", now);
    }
    await markPackageOrdersRefundedTx(tx, refundedOrderIds, now);
    if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在退货单：${rId}`);
    const yarnAlreadyAccrued = yarnAccrualTotal > 0 && Boolean(await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn(pkg._id)));
    const lines: LedgerLine[] = [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: advanceFen, creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: advanceFen },
      ...(yarnAccrualTotal > 0 && !yarnAlreadyAccrued ? [{ accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnAccrualTotal, creditFen: ZERO_FEN }, { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: weaverId, debitFen: ZERO_FEN, creditFen: yarnAccrualTotal }] : []),
    ];
    await postLedgerEntry(tx, { _id: ledgerKeyReturnAdvance(targetPkgId), eventType: "return_advance", bizId: targetPkgId, ...(pkg.legalEntityId ? { legalEntityId: pkg.legalEntityId } : {}), payeeId: weaverId, lines, memo: yarnAlreadyAccrued ? `抖店7天退回平台站点 ${targetPkgId} 先付织女部分工价（线材池已于发货时计提）` : `抖店7天退回平台站点 ${targetPkgId} 先付织女部分工价与毛线额度`, createdAt: now });
  });
  return { refund: refDoc, advanceFen, remainingBalanceFen, yarnAccrualFen: yarnAccrualTotal };
}

export async function completeReturnStationResale(
  db: DbAdapter, params: { refundId: string; adminUserId: string; resaleOrderId: string; resalePriceFen?: number; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; paidBalanceFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now(), resaleOrderId = params.resaleOrderId.trim();
  if (!resaleOrderId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "重售补付尾款须提供新订单号 resaleOrderId");
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(params.refundId));
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `退货记录不存在：${params.refundId}`);
  if (ref.trigger !== "buyer_return_7d" || ref.returnStationStatus !== "received_at_station") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `退货单当前状态 (${ref.returnStationStatus ?? "none"}) 不可执行重售补尾款`);
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
  if (!pkg || !pkg.assignedWeaverId) throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);
  if (pkg.externalOrderIds.includes(resaleOrderId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${resaleOrderId} 不得与原退货订单号相同`);
  }
  const resalePriceFen = params.resalePriceFen !== undefined ? asNonNegativeFen(params.resalePriceFen) : undefined, balanceFen = ref.returnBalanceFen ? asNonNegativeFen(ref.returnBalanceFen) : ZERO_FEN;
  const updatedRef = await db.transaction(async (tx) => {
    const upd = await atomicPatchStateDoc(tx, COLLECTIONS.REFUNDS, ref._id, (cur) => cur.version === ref.version && cur.returnStationStatus === "received_at_station", (cur) => ({ returnStationStatus: "resold" as const, resaleOrderId, resalePriceFen, resoldAt: now, operatorId: params.adminUserId, version: cur.version + 1 }));
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点状态竞争冲突，请刷新重试");
    const resaleIdxKey = externalOrderIndexId("douyin_online", resaleOrderId);
    const existingResaleIdx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, resaleIdxKey);
    if (!existingResaleIdx) {
      const ins = await tx.insert<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
        _id: resaleIdxKey, orderId: ref.orderId, packageId: pkg._id, returnStationResale: true, resaleRefundId: ref._id, createdAt: now,
      });
      if (!ins.inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `重售订单号 ${resaleOrderId} 已被并发登记，请刷新重试`);
    } else {
      if (existingResaleIdx.returnStationResale && existingResaleIdx.resaleRefundId !== ref._id) {
        throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `重售订单号 ${resaleOrderId} 已被其他退货重售单占用`);
      }
      if (!existingResaleIdx.returnStationResale) {
        const dupPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, existingResaleIdx.packageId);
        const dupOrd = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, existingResaleIdx.orderId);
        if (dupPkg && dupPkg._id === pkg._id) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${resaleOrderId} 属于原退货包裹 ${pkg._id}，不可重复核销为重售单`);
        }
        if (dupPkg && dupPkg._id !== pkg._id) {
          if (dupPkg.status === "confirming" || dupPkg.status === "waiting_dispatch") {
            if (dupPkg.orderIds.length <= 1) {
              await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, dupPkg, "cancelled_full", {
                assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined,
                aftersaleState: "resolved", aftersaleNote: `该订单 ${resaleOrderId} 已由平台退货站点重售履约（退货单 ${ref._id}），自动关闭重复待派包裹防重做重付`,
              }, now, "关联重复包裹状态竞争冲突，请刷新重试");
              if (dupPkg.reservedStockDocId) {
                const orderSet = new Set<string>([...dupPkg.orderIds, dupPkg._id]);
                await releaseReservationsByDocIdsTx(tx, [dupPkg.reservedStockDocId], (r) => orderSet.has(r.orderId) || r.packageId === dupPkg._id, now);
              }
            } else if (dupOrd && dupPkg.orderIds.includes(dupOrd._id)) {
              const { nextItems, nextMin } = detachOrderFromItems(dupPkg.itemsSnapshot, dupOrd.skuCode, dupOrd.qty);
              await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, dupPkg, {
                orderIds: dupPkg.orderIds.filter((id) => id !== dupOrd._id),
                externalOrderIds: dupPkg.externalOrderIds.filter((id) => id !== resaleOrderId),
                itemsSnapshot: nextItems, totalMin: nextMin,
                aftersaleNote: `合单中 ${resaleOrderId} 已由平台退货站点重售履约（退货单 ${ref._id}），已自动拆出防重派`,
              }, now, "关联重复包裹状态竞争冲突，请刷新重试");
              if (dupPkg.reservedStockDocId) {
                await releaseReservationsByDocIdsTx(tx, [dupPkg.reservedStockDocId], (r) => r.orderId === dupOrd._id, now);
              }
            }
            if (dupOrd && dupOrd.status === "paid") {
              const ordRes = await transitionOrderStatus(tx, dupOrd._id, "fulfilled", (cur) => cur.status === "paid", undefined, now);
              if (!ordRes.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "关联重复订单状态竞争冲突，请刷新重试");
            }
          } else if (dupPkg.status !== "cancelled_full" && dupPkg.status !== "cancelled_made" && dupPkg.status !== "returned") {
            throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `重售订单号 ${resaleOrderId} 已进入履约包裹 ${dupPkg._id}（当前状态 ${dupPkg.status}），请先拦截或取消原包裹后再登记重售`);
          }
        }
      }
      await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, {
        ...existingResaleIdx, packageId: pkg._id, returnStationResale: true, resaleRefundId: ref._id,
      });
    }
    if (balanceFen > 0) {
      await postLedgerPair(tx, { _id: ledgerKeyReturnResaleBalance(pkg._id), eventType: "return_resale_balance", bizId: pkg._id, legalEntityId: pkg.legalEntityId, payeeId: pkg.assignedWeaverId!, debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: pkg.assignedWeaverId!, amountFen: balanceFen, memo: `退货站点二次售出 (${resaleOrderId}) 补付织女剩余工价尾款`, createdAt: now });
    }
    return upd.doc;
  });
  return { refund: updatedRef, paidBalanceFen: balanceFen };
}

export async function releaseAftersaleHold(
  db: DbAdapter,
  params: { packageId: string; adminUserId: string; reason?: string; resetScheduledWaybill?: boolean; logisticsPort?: Pick<LogisticsPort, "cancelPickup">; nowUtcMs?: number },
): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now(), prePkg = await loadPackageChecked(db, params.packageId);
  if (TERMINAL_PACKAGE_STATUSES.has(prePkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${prePkg.status})，不可解除售后冻结`);
  const openRefunds = await findWhereChunked<RefundDoc>(db, COLLECTIONS.REFUNDS, "orderId", prePkg.orderIds, { status: { $in: ["pending_review", "refunding"] } });
  if (openRefunds.length > 0) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹关联退款单 ${openRefunds[0]!._id} 尚在处理中 (${openRefunds[0]!.status})，请先审核/处理退款单后再解除冻结`);
  const preShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(prePkg._id));
  const shouldResetScheduledShip = Boolean(
    preShip && prePkg.aftersaleState === "cancel_pickup_pending" && preShip.status === "pickup_scheduled" && (
      params.resetScheduledWaybill === true ||
      !(prePkg.channel === "douyin_online" && preShip.fulfillMode === "douyin_online" && Boolean(preShip.trackingNo))
    ),
  );
  let cancelledTaskId: string | undefined;
  if (shouldResetScheduledShip && preShip?.kuaidi100TaskId && params.logisticsPort) {
    try {
      await params.logisticsPort.cancelPickup(preShip.kuaidi100TaskId, "release_aftersale_hold_reset", preShip.kuaidi100OrderId, "platform_prepaid");
      cancelledTaskId = preShip.kuaidi100TaskId;
    } catch (err: unknown) {
      if (err instanceof AppError) throw err;
      throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `取消原快递上门取件失败，已中止重置运单以防双单：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        const pkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
        if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${params.packageId}`);
        if (!cancelledTaskId && pkg.version !== prePkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突，请刷新重试");
        if (TERMINAL_PACKAGE_STATUSES.has(pkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${pkg.status})，不可解除售后冻结`);
        const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
        if (cancelledTaskId && ship?.kuaidi100TaskId && ship.kuaidi100TaskId !== cancelledTaskId) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹运单任务已变更，请刷新重试");
        }
        let clearedBagPatch: { bagQrCode: undefined } | undefined;
        if (ship) {
          const canResetShip =
            pkg.aftersaleState === "cancel_pickup_pending" &&
            ship.status === "pickup_scheduled" &&
            (params.resetScheduledWaybill === true || !(pkg.channel === "douyin_online" && ship.fulfillMode === "douyin_online" && Boolean(ship.trackingNo)));
          if (canResetShip) {
            await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", { trackingNo: undefined, carrierCode: undefined, kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined, expectedPickupText: undefined, labelVerifiedAt: undefined, pickupSchedulingLockAt: undefined, ...(ship.trackingNo ? { voidedTrackingNos: [...new Set([...(ship.voidedTrackingNos ?? []), ship.trackingNo])] } : {}) }, now, "运单状态竞争冲突，请刷新重试");
          } else if (ship.status === "cancelled") clearedBagPatch = { bagQrCode: undefined };
        }
        const patch = { ...CLEAR_AFTERSALE_PATCH, pendingRiskHoldReason: undefined, aftersaleNote: params.reason?.trim() || `已由 ${params.adminUserId} 解除售后冻结`, ...clearedBagPatch };
        return ship?.status === "cancelled" && pkg.status === "ready_to_ship"
          ? mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", { ...patch, preHoldStatus: "awaiting_seal" as const }, now, "包裹状态竞争冲突，请刷新重试")
          : mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, patch, now, "包裹状态竞争冲突，请刷新重试");
      });
    } catch (err: unknown) {
      if (cancelledTaskId && err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue;
      throw err;
    }
  }
  throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态竞争冲突，请刷新重试");
}

export async function confirmDouyinPickupCancelled(
  db: DbAdapter, params: { packageId: string; outcome: "cancelled" | "already_picked_up" | "cancel_failed"; adminUserId: string; reason?: string; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc; outcome: "cancelled" | "already_picked_up" | "cancel_failed" }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { douyinOnlyMsg: "仅抖店渠道包裹支持取消寄件收口（当前渠道：{ch}）" });
  if (params.outcome === "cancel_failed") {
    const updated = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id);
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      const isCancelledOrphanScheduled = (fresh.status === "cancelled_full" || fresh.status === "cancelled_made") && sh?.status === "pickup_scheduled";
      if (
        fresh.status === "shipped" ||
        fresh.status === "signed" ||
        fresh.status === "settled_ready" ||
        fresh.status === "settled" ||
        (!isCancelledOrphanScheduled && (fresh.aftersaleState === "resolved" || !fresh.aftersaleState))
      ) {
        return fresh;
      }
      if (fresh.aftersaleState === "in_transit_intercept" || fresh.aftersaleState === "signed_return_pending") {
        return fresh;
      }
      return mustCasPatchDoc(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        fresh,
        { aftersaleState: "cancel_pickup_pending", aftersaleNote: params.reason?.trim() || "自动取消抖店寄件单失败，请运营手动去抖店取消并提醒织女勿交快递员" },
        now,
        "包裹状态竞争冲突",
      );
    });
    return { package: updated, outcome: "cancel_failed" };
  }
  if (params.outcome === "already_picked_up") {
    let phantomStockShortage = 0;
    const updated = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id, {
        statuses: ["ready_to_ship", "manual_hold", "shipped", "signed", "cancelled_full", "cancelled_made"],
        statusErr: (s) => `包裹已流转至 ${s}，无法升格在途拦截`,
      });
      if (fresh.status === "signed") {
        if (fresh.aftersaleState === "signed_return_pending") return fresh;
        return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
          aftersaleState: "signed_return_pending", aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now,
          aftersaleNote: params.reason?.trim() || "取消寄件时发现包裹已被买家签收，已自动转入签收退货跟进",
        }, now, "包裹状态竞争冲突");
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      if (!sh || sh.status === "cancelled" || sh.status === "lost_or_damaged") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "运单缺失或已取消，不可按已揽收升格在途拦截");
      }
      if ((fresh.status === "cancelled_full" || fresh.status === "cancelled_made") && fresh.aftersaleState !== "cancel_pickup_pending" && sh.status !== "pickup_scheduled") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已流转至 ${fresh.status}，无法升格在途拦截`);
      }
      if (fresh.status === "shipped" && fresh.aftersaleState === "in_transit_intercept") throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹已升格为在途拦截");
      if (canTransition(SHIPMENT_STATUS_SPEC, sh.status, "in_transit")) {
        await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "in_transit", { pickedUpAt: sh.pickedUpAt ?? now }, now, "运单状态竞争冲突");
      }
      if (fresh.status === "cancelled_made" && fresh.assignedWeaverId) {
        const rev = await reverseCancelledPackageWeaverStock(tx, fresh, now);
        phantomStockShortage = rev.shortageQty;
      }
      const isCancelledPkg = fresh.status === "cancelled_full" || fresh.status === "cancelled_made";
      const hasFreeze = isCancelledPkg || hasActiveAftersaleFreeze(fresh);
      const patch = hasFreeze
        ? { aftersaleState: "in_transit_intercept" as const, aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now, aftersaleNote: params.reason?.trim() || "取消寄件时发现快递已揽收，已自动升格为在途拦截", shippedAt: fresh.shippedAt ?? now }
        : { shippedAt: fresh.shippedAt ?? now };
      const nextPkg = fresh.status === "ready_to_ship" || fresh.status === "manual_hold"
        ? await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "shipped", patch, now, "包裹状态竞争冲突")
        : await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, patch, now, "包裹状态竞争冲突");
      if ((fresh.status === "ready_to_ship" || fresh.status === "manual_hold") && nextPkg.assignedWeaverId) {
        const { yarnAccrualTotal } = sumPackageCraftAndYarn(nextPkg);
        if (yarnAccrualTotal > 0) {
          await accrueYarnOnShippedTx(tx, {
            packageId: nextPkg._id, weaverId: nextPkg.assignedWeaverId,
            legalEntityId: nextPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: nextPkg.isReadyStockReuse, nowUtcMs: now,
          });
        }
      }
      return nextPkg;
    });
    if (phantomStockShortage > 0) {
      await ensureIdempotentAlertTicket(db, {
        _id: `tkt_phantom_stock_${updated._id}`, userId: updated.assignedWeaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: updated._id, nowUtcMs: now, alertSeverity: "critical",
        content: `已取消包裹 ${updated._id} 实测已被快递揽走，但原回库现货已被占用（缺口 ${phantomStockShortage} 件），请运营立即核销现货库存防超卖`,
      });
      await emitAdminSystemAlert(db, {
        alertId: `alert_phantom_stock_${updated._id}`, scene: "phantom_stock_shortage", nowUtcMs: now,
        payload: { packageId: updated._id, weaverId: updated.assignedWeaverId, shortageQty: phantomStockShortage },
      });
    }
    return { package: updated, outcome: "already_picked_up" };
  }
  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
  const [orderMap, extIdxMap, styleMap] = await Promise.all([
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
    pkg.externalOrderIds.length > 0 ? getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, pkg.externalOrderIds.map((id) => externalOrderIndexId("douyin_online", id))) : Promise.resolve(new Map<string, ExternalOrderIndexDoc>()),
    uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
  ]);
  const isRestockableItem = (it: PackageItemSnapshot) => isRestockablePackageItem(it, styleMap.get(it.skuCode));
  let splitManualHoldPkgId: string | undefined;
  const updated = await db.transaction(async (tx) => {
    const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["ready_to_ship", "manual_hold", "cancelled_full", "cancelled_made"], statusErr: (s) => `包裹状态已变为 ${s}，无法重复确认取消寄件` });
    const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
    if (fresh.status === "cancelled_full" || fresh.status === "cancelled_made") {
      if (fresh.aftersaleState !== "cancel_pickup_pending" && freshShip?.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status}，无法重复确认取消寄件`);
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
        aftersaleState: "resolved", aftersaleNote: params.reason?.trim() || "已取消包裹的抖店预约快递单已撤件收口",
      }, now, "包裹状态竞争冲突");
    }
    if (!hasActiveAftersaleFreeze(fresh)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹当前无进行中的售后冻结，禁止按退单取消收口");
    }
    if (!(fresh.confirmedRefundOrderIds?.length) && Boolean(fresh.pendingAftersaleOrderIds?.length)) {
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      const holdPatch = {
        bagQrCode: undefined,
        ...(fresh.status === "ready_to_ship" ? { preHoldStatus: "awaiting_seal" as const } : {}),
        aftersaleState: "pending_review" as const,
        aftersaleNote: params.reason?.trim() || "抖店预约快递单已撤件止损，当前仅存在待审核退款申请，保留包裹于人工挂起待退款终态确认",
      };
      return fresh.status === "manual_hold"
        ? mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, holdPatch, now, "包裹状态竞争冲突")
        : mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "manual_hold", holdPatch, now, "包裹状态竞争冲突");
    }
    const targetRefundIds = fresh.confirmedRefundOrderIds?.length ? fresh.confirmedRefundOrderIds : (fresh.aftersaleOrderIds ?? []);
    const aftersaleExtSet = new Set(targetRefundIds.map((s) => s.trim()).filter(Boolean));
    const refundedOrderIds: OrderId[] = [], survivingOrderIds: OrderId[] = [];
    for (const oid of fresh.orderIds) {
      const extId = orderMap.get(oid)?.externalOrderId?.trim(), idx = extId ? extIdxMap.get(externalOrderIndexId("douyin_online", extId)) : undefined;
      (aftersaleExtSet.size === 0 || (Boolean(extId) && (aftersaleExtSet.has(extId!) || Boolean(idx?.parentExternalOrderId && aftersaleExtSet.has(idx.parentExternalOrderId)))) ? refundedOrderIds : survivingOrderIds).push(oid);
    }
    if (aftersaleExtSet.size > 0 && refundedOrderIds.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "无法匹配本次确认退单对应的子订单，已中止取消收口以防误删正常订单");
    }
    if (refundedOrderIds.length > 0 && survivingOrderIds.length > 0) {
      const refundedOrderSet = new Set(refundedOrderIds), refundedExtIds: string[] = [], survivingExtIds: string[] = [];
      for (const extId of fresh.externalOrderIds) {
        const idx = extIdxMap.get(externalOrderIndexId("douyin_online", extId));
        ((idx && refundedOrderSet.has(idx.orderId)) || aftersaleExtSet.has(extId) || Boolean(idx?.parentExternalOrderId && aftersaleExtSet.has(idx.parentExternalOrderId)) ? refundedExtIds : survivingExtIds).push(extId);
      }
      let nextItems: PackageItemSnapshot[] = fresh.itemsSnapshot;
      const detachedItems: PackageItemSnapshot[] = [];
      for (const oid of refundedOrderIds) { const ord = orderMap.get(oid); if (ord) { const det = detachOrderFromItems(nextItems, ord.skuCode, ord.qty); nextItems = det.nextItems; detachedItems.push(...det.detachedItems); } }
      const survivingKeys = new Set([...survivingOrderIds, ...survivingExtIds]);
      const normalizedSurviving = buildNormalizedPackageAftersalePatch({
        pkg: fresh,
        mutateMap: (m) => {
          for (const k of Object.keys(m)) {
            if (m[k] === "confirmed" || !survivingKeys.has(k)) delete m[k];
          }
        },
        survivingKeys,
        now,
      });
      const survivingAftersalePatch = normalizedSurviving.aftersaleState
        ? {
            ...normalizedSurviving,
            aftersaleState: "pending_review" as const,
            confirmedRefundOrderIds: undefined,
            aftersaleNote: params.reason?.trim() || "合并包裹已拆出退单，留存子单仍有待审核退款（保留冻结）",
          }
        : {
            ...CLEAR_AFTERSALE_PATCH,
            aftersaleNote: params.reason?.trim() || "合并包裹部分订单已取消寄件并拆单退款，余单已转人工处理",
          };
      const survivingPatch = {
        orderIds: survivingOrderIds, externalOrderIds: survivingExtIds, itemsSnapshot: nextItems, totalMin: sumItemsMin(nextItems), bagQrCode: undefined,
        ...(fresh.status === "ready_to_ship" ? { preHoldStatus: "awaiting_seal" as const } : {}),
        ...survivingAftersalePatch,
      };
      const survivingPkg = fresh.status === "manual_hold"
        ? await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, survivingPatch, now, "包裹状态竞争冲突")
        : await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "manual_hold", survivingPatch, now, "包裹状态竞争冲突");
      splitManualHoldPkgId = survivingPkg._id;
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      const splitPkg = await insertSplitCancelledPackageTx(tx, fresh, {
        orderIds: refundedOrderIds, externalOrderIds: refundedExtIds, itemsSnapshot: detachedItems, totalMin: sumItemsMin(detachedItems), status: "cancelled_made",
        aftersaleNote: params.reason?.trim() || "抖店预约快递单已取消，拆出退款成品已转入织女现货余货池", now,
      });
      for (const extId of refundedExtIds) { const idx = extIdxMap.get(externalOrderIndexId("douyin_online", extId)); if (idx) await tx.put<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkg._id }); }
      if (fresh.assignedWeaverId) await restockFilteredItemsTx(tx, splitPkg, isRestockableItem, now);
      await markPackageOrdersRefundedTx(tx, refundedOrderIds.filter((oid) => orderMap.has(oid)), now);
      return survivingPkg;
    }
    const moved = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "cancelled_made", {
      queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved", orderAftersaleMap: undefined, confirmedRefundOrderIds: undefined, pendingAftersaleOrderIds: undefined, aftersaleNote: params.reason?.trim() || "抖店预约快递单已取消，成品已转入织女现货余货池",
    }, now, "包裹状态竞争冲突");
    await cancelPackageShipmentAndStickerTx(tx, fresh, now);
    if (fresh.assignedWeaverId) await restockFilteredItemsTx(tx, moved, isRestockableItem, now);
    await markPackageOrdersRefundedTx(tx, fresh.orderIds.filter((oid) => orderMap.has(oid)), now);
    return moved;
  });
  if (splitManualHoldPkgId) {
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_dy_split_cancel_hold_${splitManualHoldPkgId}`, userId: "admin", role: "admin", type: "after_sale", relatedId: splitManualHoldPkgId, nowUtcMs: now, alertSeverity: "critical",
      content: `合并包裹 ${splitManualHoldPkgId} 部分子单已取消寄件并拆出退款，剩余未退商品已置为 manual_hold 并作废原封袋码，请通知织女拆袋重新贴码后放行`,
    });
  }
  if (pkg.assignedWeaverId) await compactWeaverQueue(db, pkg.assignedWeaverId, now);
  return { package: updated, outcome: "cancelled" };
}

export async function resolveInTransitReturn(
  db: DbAdapter,
  params: { packageId: string; outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return"; adminUserId: string; interceptFeeFen?: number; returnTrackingNo?: string; advanceRatioBp?: number; advanceFen?: number; reason?: string; paymentPort?: Pick<PaymentPort, "initiateRefund" | "queryRefund">; nowUtcMs?: number },
): Promise<{ outcome: "return_to_weaver_stock" | "return_to_station" | "failed_to_signed_return"; packageId: string; packageStatus: OrderPackageDoc["status"]; refund?: RefundDoc; interceptFeeFen?: Fen }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `仅在途包裹 (shipped) 或并发拦截取消包裹可执行在途拦截收口，当前为 ${s}` });
  const isCancelledIntercept = pkg.status === "cancelled_made" || pkg.status === "cancelled_full";
  if (isCancelledIntercept && pkg.aftersaleState !== "in_transit_intercept") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不在在途拦截状态，不可执行在途拦截收口`);
  }
  if (params.outcome === "return_to_station") {
    if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `仅抖店渠道包裹支持退回平台退货站点（当前渠道：${pkg.channel}）`);
    const res = await recordDouyinReturnAtStation(db, { packageId: pkg._id, adminUserId: params.adminUserId, advanceRatioBp: params.advanceRatioBp, advanceFen: params.advanceFen, reason: params.reason?.trim() || "在途拦截改退平台退货站点，先付部分工价待重售补尾款", nowUtcMs: now });
    return { outcome: "return_to_station", packageId: pkg._id, packageStatus: isCancelledIntercept ? pkg.status : "returned", refund: res.refund };
  }
  const cleanRetTrack = params.returnTrackingNo?.trim() || undefined;
  if (params.outcome === "failed_to_signed_return") {
    const moved = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `包裹状态已变为 ${s}，无法转签收退货` });
      if (fresh.version !== pkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已并发变更，请刷新重试");
      if ((fresh.status === "cancelled_made" || fresh.status === "cancelled_full") && fresh.aftersaleState !== "in_transit_intercept") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status} (${fresh.aftersaleState ?? "none"})，无法转签收退货`);
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      await advanceShipmentToSignedTx(tx, sh, now);
      const patch = {
        signedAt: fresh.signedAt ?? now, settleEligibleAt: (fresh.signedAt ?? now) + 7 * DAY_MS, aftersaleState: "signed_return_pending" as const,
        ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), aftersaleNote: params.reason?.trim() || "在途拦截未成功已被买家签收，已转入签收 7 天退货跟进（7 天结算已冻结）",
      };
      return fresh.status === "shipped"
        ? mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "signed", patch, now, "包裹状态竞争冲突")
        : mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, patch, now, "包裹状态竞争冲突");
    });
    return { outcome: "failed_to_signed_return", packageId: moved._id, packageStatus: moved.status };
  }
  const interceptFeeFen = params.interceptFeeFen !== undefined ? asNonNegativeFen(params.interceptFeeFen) : ZERO_FEN;
  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((it) => it.skuCode).filter(Boolean))];
  const [{ primaryOrderId, orderMap, orderPaidTotalFen, rId }, styleMap, openMpRefsPre] = await Promise.all([
    loadPkgRefundContext(db, pkg),
    uniqueSkus.length > 0 ? getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus) : Promise.resolve(new Map<string, StyleDoc>()),
    pkg.channel === "mp_wechat" ? db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { packageId: pkg._id }, (r) => r.status === "pending_review" || r.status === "failed") : Promise.resolve([] as RefundDoc[]),
  ]);
  const openMpRefId = openMpRefsPre[0]?._id;
  const refundedOrderIds = await selectReturnedPackageOrderIds(db, pkg, orderMap);
  const part = partitionPackageForPartialReturn(pkg, refundedOrderIds, orderMap);
  const isMpChannel = pkg.channel === "mp_wechat", effPaid = part.isSplit ? part.returnedPaidTotalFen : orderPaidTotalFen;
  let refDoc: RefundDoc = {
    _id: rId, orderId: part.isSplit ? (part.returnedOrderIds[0] ?? primaryOrderId) : primaryOrderId, packageId: pkg._id, channel: pkg.channel, trigger: "in_transit_intercept", autoApproved: false,
    amountFen: effPaid > 0 ? effPaid : sumPackageCraftAndYarn({ itemsSnapshot: part.returnedItems }).craftTotal, weaverCraftPolicy: "keep_as_stock",
    status: isMpChannel ? "refunding" : "succeeded", operatorId: params.adminUserId, reason: params.reason?.trim() || "在途拦截原路退回织女家，成品转入现货余货池", version: 1, createdAt: now,
    ...(isMpChannel ? {} : { completedAt: now }),
  };
  let mpRefundDocForExecution: RefundDoc | undefined;
  await db.transaction(async (tx) => {
    const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `包裹状态已变为 ${s}，无法重复执行在途拦截收口` });
    if (fresh.version !== pkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已并发变更，请刷新重试");
    if ((fresh.status === "cancelled_made" || fresh.status === "cancelled_full") && fresh.aftersaleState !== "in_transit_intercept") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status} (${fresh.aftersaleState ?? "none"})，无法重复执行在途拦截收口`);
    }
    const patch = { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" as const, ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), ...(interceptFeeFen > 0 ? { aftersaleInterceptFeeFen: interceptFeeFen } : {}), aftersaleNote: refDoc.reason };
    let restockTargetPkg: OrderPackageDoc;
    if (part.isSplit && !isMpChannel) {
      const splitPkg = await insertSplitCancelledPackageTx(tx, fresh, { orderIds: part.returnedOrderIds, externalOrderIds: part.returnedExternalIds, itemsSnapshot: part.returnedItems, totalMin: part.returnedMin, status: "cancelled_made", aftersaleNote: refDoc.reason, now });
      refDoc = { ...refDoc, packageId: splitPkg._id }; restockTargetPkg = splitPkg;
      await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, { ...CLEAR_AFTERSALE_PATCH, orderIds: part.survivingOrderIds, externalOrderIds: part.survivingExternalIds, itemsSnapshot: part.survivingItems, totalMin: part.survivingMin, ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), ...(interceptFeeFen > 0 ? { aftersaleInterceptFeeFen: interceptFeeFen } : {}), aftersaleNote: `合单在途部分退货已拆分 ${part.returnedOrderIds.length} 单，留存单继续履约` }, now, "包裹状态竞争冲突");
      for (const extId of part.returnedExternalIds) { const idxKey = externalOrderIndexId("douyin_online", extId), idx = await tx.get<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, idxKey); if (idx) await tx.put(COLLECTIONS.EXTERNAL_ORDER_INDEX, { ...idx, packageId: splitPkg._id }); }
    } else {
      restockTargetPkg = fresh.status === "shipped" ? await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "cancelled_made", patch, now, "包裹状态竞争冲突") : await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, patch, now, "包裹状态竞争冲突");
      await transitionShipmentIfAllowedTx(tx, fresh._id, "cancelled", now);
    }
    if (fresh.assignedWeaverId) {
      const restockItems = restockTargetPkg.itemsSnapshot.filter((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
      if (restockItems.length > 0) {
        await restoreClawedBackWeaverStockTx(tx, { ...restockTargetPkg, itemsSnapshot: restockItems }, now);
        const priorYarnEntry = await tx.get<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, ledgerKeyAccrueYarn(fresh._id));
        const priorLedgerYarnFen = (priorYarnEntry?.lines ?? []).reduce((sum, line) => (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL && line.subAccountId === fresh.assignedWeaverId ? sum + (line.creditFen as number) - (line.debitFen as number) : sum), 0);
        const priorUsedDoc = await tx.get<{ _id: string; value?: { usedFen?: number } }>(COLLECTIONS.CONFIG, `yarn_prepaid_used:${fresh._id}`);
        const priorUsedFen = Math.max(0, Math.floor(Number(priorUsedDoc?.value?.usedFen ?? 0)));
        const restockYarnCapFen = restockItems.reduce((sum, it) => sum + (mulFen(it.yarnPoolAccrualFen, it.qty) as number), 0);
        const priorYarnFen = Math.min(priorLedgerYarnFen + priorUsedFen, restockYarnCapFen);
        if (priorYarnFen > 0) {
          const retKey = `yarn_prepaid_ret:${restockTargetPkg._id}`;
          if (!(await tx.get(COLLECTIONS.CONFIG, retKey))) {
            await tx.put(COLLECTIONS.CONFIG, { _id: retKey, value: { packageId: restockTargetPkg._id, weaverId: fresh.assignedWeaverId, amountFen: priorYarnFen }, updatedAt: now });
            const balKey = `yarn_prepaid_bal:${fresh.assignedWeaverId}`, curBalDoc = await tx.get<{ _id: string; value?: { balanceFen?: number } }>(COLLECTIONS.CONFIG, balKey);
            await tx.put(COLLECTIONS.CONFIG, { _id: balKey, value: { weaverId: fresh.assignedWeaverId, balanceFen: Math.max(0, Math.floor(Number(curBalDoc?.value?.balanceFen ?? 0))) + priorYarnFen }, updatedAt: now });
          }
        }
      }
    }
    if (!isMpChannel) await markPackageOrdersRefundedTx(tx, refundedOrderIds, now);
    const openRef = openMpRefId ? await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, openMpRefId) : null;
    if (isMpChannel) {
      if (openRef && (openRef.status === "pending_review" || openRef.status === "failed")) {
        mpRefundDocForExecution = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, openRef, "refunding", { trigger: "in_transit_intercept", weaverCraftPolicy: "keep_as_stock", operatorId: params.adminUserId, reason: refDoc.reason }, now, "关联退款单并发冲突");
      } else {
        if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在在途拦截退款单：${rId}`);
        mpRefundDocForExecution = refDoc;
      }
    } else if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在在途拦截退款单：${rId}`);
    if (interceptFeeFen > 0) await postLedgerPair(tx, { _id: asLedgerEntryId(`intercept_fee:${pkg._id}`), eventType: "ship_fee", bizId: pkg._id, legalEntityId: pkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, amountFen: interceptFeeFen, memo: `在途包裹拦截退回运费 ${pkg._id}`, createdAt: now });
  });
  let finalRefund: RefundDoc = mpRefundDocForExecution ?? refDoc;
  if (isMpChannel && mpRefundDocForExecution && params.paymentPort) {
    finalRefund = await resolvePendingRefundByAdmin(db, { refundId: mpRefundDocForExecution._id, adminUserId: params.adminUserId, approve: true, paymentPort: params.paymentPort, nowUtcMs: now });
  }
  return { outcome: "return_to_weaver_stock", packageId: pkg._id, packageStatus: part.isSplit && !isMpChannel ? pkg.status : (isCancelledIntercept ? pkg.status : "cancelled_made"), refund: finalRefund, interceptFeeFen };
}

export async function updateAftersaleReturnTracking(db: DbAdapter, params: { packageId: string; returnTrackingNo: string; note?: string; nowUtcMs?: number }): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrack = params.returnTrackingNo.trim();
  if (!cleanTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货物流单号不能为空");
  return mustCasPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, await loadPackageChecked(db, params.packageId), { aftersaleReturnTrackingNo: cleanTrack, ...(params.note?.trim() ? { aftersaleNote: params.note.trim() } : {}) }, now, "包裹状态竞争冲突");
}

export async function recordPackageLogisticsLoss(
  db: DbAdapter,
  params: { packageId: string; adminUserId: string; buyerRefundFen?: number; reason?: string; paymentPort?: Pick<PaymentPort, "initiateRefund">; requirePaymentPort?: boolean; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await loadPackageChecked(db, params.packageId, { statuses: ["shipped"], statusErr: (s) => `仅在途包裹 (shipped) 可登记快递丢件，当前为 ${s}`, requireWeaver: true });
  const { craftTotal } = sumPackageCraftAndYarn(pkg), primaryOrderId: OrderId = pkg.orderIds[0] ?? asOrderId(String(pkg._id));
  const [shipDoc, orderMap] = await Promise.all([
    db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id)),
    pkg.orderIds.length > 0 ? getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds) : Promise.resolve(new Map<string, OrderDoc>()),
  ]);
  const totalOrderPaidFen = sumOrdersPaidFen(pkg.orderIds, orderMap);
  const buyerRefundFen = params.buyerRefundFen !== undefined ? asNonNegativeFen(params.buyerRefundFen) : totalOrderPaidFen;
  if (params.buyerRefundFen !== undefined && orderMap.size > 0 && buyerRefundFen > totalOrderPaidFen) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `丢件买家赔付金额 (${buyerRefundFen}) 不得超过关联订单实付总额 (${totalOrderPaidFen})`);
  }
  const rId = asRefundId(`ref_loss_${pkg._id}`), needsWxRefund = pkg.channel === "mp_wechat" && buyerRefundFen > 0;
  if (needsWxRefund && !params.paymentPort && params.requirePaymentPort) throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "小程序渠道丢件赔付必须配置微信支付网关 paymentPort");
  const shouldCallWxGateway = needsWxRefund && Boolean(params.paymentPort);
  const baseLossRef = {
    packageId: pkg._id, channel: pkg.channel, trigger: "logistics_loss" as const, autoApproved: false, weaverCraftPolicy: "keep_paid" as const,
    operatorId: params.adminUserId, reason: params.reason?.trim() || "快递在途丢件：先结织女全额工价，平台向快递公司理赔", courierClaimStatus: "pending" as const, version: 1, createdAt: now,
  };
  const plannedRefDocs: RefundDoc[] = [];
  if (shouldCallWxGateway) {
    let remaining = buyerRefundFen as number;
    const targets: readonly OrderId[] = pkg.orderIds.length > 0 ? pkg.orderIds : [primaryOrderId];
    for (let idx = 0; idx < targets.length && remaining > 0; idx++) {
      const oid = targets[idx]!, ord = orderMap.get(oid), sliceFen = asPositiveFen(Math.min(remaining, ord ? (ord.totalPaidFen as number) : remaining));
      plannedRefDocs.push({ ...baseLossRef, _id: idx === 0 ? rId : asRefundId(`${rId}_${idx}`), orderId: oid, amountFen: sliceFen, status: "refunding" });
      remaining -= sliceFen as number;
    }
  } else plannedRefDocs.push({ ...baseLossRef, _id: rId, orderId: primaryOrderId, amountFen: buyerRefundFen > 0 ? buyerRefundFen : craftTotal, status: "succeeded", completedAt: now });
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (freshPkg.status !== "shipped") throw new AppError(ERROR_CODES.CAS_CONFLICT, `包裹状态已变更 (${freshPkg.status})，拒绝重复丢件赔付`);
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "lost_compensated", undefined, now, "包裹状态竞争冲突");
    await transitionShipmentIfAllowedTx(tx, freshPkg._id, "lost_or_damaged", now);
    for (const doc of plannedRefDocs) if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, doc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `丢件理赔单已存在：${doc._id}`);
    if (!shouldCallWxGateway) {
      await markPackageOrdersRefundedTx(tx, freshPkg.orderIds.filter((oid) => orderMap.has(oid)), now);
      if (buyerRefundFen > 0) {
        await postLedgerPair(tx, { _id: ledgerKeyLossComp(freshPkg._id), eventType: "loss_comp", bizId: freshPkg._id, legalEntityId: freshPkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, creditAccount: freshPkg.channel === "mp_wechat" ? LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH : LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR, amountFen: buyerRefundFen, memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）", createdAt: now });
      }
    }
    await accrueLostPackageForWeaverTx(tx, freshPkg, now, shipDoc);
  });
  if (!shouldCallWxGateway) return plannedRefDocs[0]!;
  const finalizedDocs: RefundDoc[] = [];
  for (let idx = 0; idx < plannedRefDocs.length; idx++) {
    const refDoc = plannedRefDocs[idx]!, ord = orderMap.get(refDoc.orderId);
    const gwRes = await executeWxRefundWithRevert<{ wxRefundId?: string; status?: PaymentRefundStatus }>(db, refDoc, now, () =>
      callWxInitiateRefund(db, params.paymentPort!, { orderId: refDoc.orderId, outRefundNo: refDoc._id, refundFen: refDoc.amountFen, totalFen: ord ? ord.totalPaidFen : refDoc.amountFen, reason: params.reason?.trim() || "快递在途丢件全额赔付", errorPrefix: "微信丢件退款网关返回异常状态" }),
    );
    if (gwRes.status !== "SUCCESS") { finalizedDocs.push(await saveRefundingWxIdIfPresent(db, refDoc, gwRes.wxRefundId)); continue; }
    let finalizedDoc: RefundDoc = { ...refDoc, status: "succeeded", ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}), completedAt: now };
    await db.transaction(async (tx) => {
      const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, refDoc._id);
      if (!curRef) throw new AppError(ERROR_CODES.NOT_FOUND, `丢件理赔单不存在：${refDoc._id}`);
      finalizedDoc = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}), completedAt: now }, now, "丢件理赔单状态竞争冲突");
      if (orderMap.has(refDoc.orderId)) await markPackageOrdersRefundedTx(tx, [refDoc.orderId], now);
      await postLedgerPair(tx, { _id: idx === 0 ? ledgerKeyLossComp(pkg._id) : asLedgerEntryId(`${ledgerKeyLossComp(pkg._id)}:${refDoc._id}`), eventType: "loss_comp", bizId: pkg._id, legalEntityId: pkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, amountFen: refDoc.amountFen, memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）", createdAt: now });
    });
    finalizedDocs.push(finalizedDoc);
  }
  return finalizedDocs[0]!;
}

export async function recordCourierClaimRecovery(
  db: DbAdapter, params: { refundId: string; adminUserId: string; claimedFen?: number; claimRefNo?: string; writeOff?: boolean; nowUtcMs?: number },
): Promise<RefundDoc> {
  const now = params.nowUtcMs ?? Date.now(), ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(params.refundId));
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `理赔关联退款单不存在：${params.refundId}`);
  if (ref.trigger !== "logistics_loss" || ref.status !== "succeeded") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅已生效的快递丢件单支持登记快递理赔");
  if (ref.courierClaimStatus === "claimed" || ref.courierClaimStatus === "written_off") throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该丢件单已完成快递理赔结案 (${ref.courierClaimStatus})`);
  const isWriteOff = Boolean(params.writeOff), claimedFen = isWriteOff ? ZERO_FEN : asPositiveFen(params.claimedFen ?? 0);
  const claimRefNo = isWriteOff ? params.claimRefNo?.trim() || "WRITTEN_OFF" : params.claimRefNo?.trim() ?? "";
  if (!isWriteOff && !claimRefNo) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "登记快递理赔到账须填写理赔单号 claimRefNo");
  return db.transaction(async (tx) => {
    const pkg = isWriteOff ? null : await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
    const upd = await atomicPatchStateDoc(tx, COLLECTIONS.REFUNDS, ref._id, (cur) => cur.version === ref.version && cur.courierClaimStatus !== "claimed" && cur.courierClaimStatus !== "written_off", (cur) => ({ courierClaimStatus: isWriteOff ? ("written_off" as const) : ("claimed" as const), courierClaimedFen: claimedFen, courierClaimRefNo: claimRefNo, courierClaimUpdatedAt: now, operatorId: params.adminUserId, version: cur.version + 1 }));
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递理赔状态冲突");
    if (!isWriteOff) {
      await postLedgerPair(tx, { _id: ledgerKeyCourierClaim(ref._id), eventType: "courier_claim", bizId: ref._id, legalEntityId: pkg?.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, creditAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP, amountFen: claimedFen, memo: `快递公司丢件理赔到账 (${claimRefNo}) 冲减平台丢件垫付`, createdAt: now });
    }
    return upd.doc;
  });
}

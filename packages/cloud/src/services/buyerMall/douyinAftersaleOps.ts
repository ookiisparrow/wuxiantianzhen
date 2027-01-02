import {
  COLLECTIONS, DAY_MS, AppError, ERROR_CODES, ZERO_FEN, asLedgerEntryId, asNonNegativeFen, asOrderId, asPositiveFen, asRefundId,
  buildNormalizedPackageAftersalePatch, subFen,
  SHIPMENT_STATUS_SPEC, LEDGER_ACCOUNT_CODES, canTransition,
  type ExternalOrderIndexDoc, type Fen, type LedgerEntryDoc, type LedgerLine, type OrderDoc, type OrderId,
  type OrderPackageDoc, type PackageItemSnapshot, type RefundDoc, type RefundId, type ShipmentDoc, type StyleDoc, type SystemConfigDoc, type TicketDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { readConfigValue } from "../../kit/config.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite, type TxDbAdapter } from "../../kit/db.ts";
import {
  ledgerKeyAccrueYarn, ledgerKeyCourierClaim, ledgerKeyLossComp,
  ledgerKeyReturnAdvance, ledgerKeyReturnResaleBalance, shipmentId,
} from "../../kit/ids.ts";
import { postLedgerEntry, postLedgerPair, recordPrepaidYarnReturnTx } from "../../kit/ledger.ts";
import {
  CLEAR_AFTERSALE_PATCH, TERMINAL_PACKAGE_STATUSES, accruePackageYarnOnShippedTx, advanceShipmentToSignedTx,
  assertReturnedItemsMatchResaleOrder, callWxInitiateRefund, cancelPackageShipmentAndStickerTx, claimResaleDedupExternalOrderIndexTx, detachOrCancelPreDispatchResaleOrderTx,
  findExternalOrderIndicesByParent, getExternalOrderIndices, hasActiveAftersaleFreeze,
  markPackageOrdersRefundedTx, mustCasPatchDoc, releaseResaleDedupExternalOrderIndexTx, resaleMismatchTicketId,
  saveRefundingWxIdIfPresent, sumPackageCraftAndYarn, summarizeSingleSkuPackageItems, verifyResaleDedupExternalOrderIndexTx, voidedTrackingPatch,
} from "../../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../../kit/queue.ts";
import { isRestockablePackageItem, restockFilteredItemsTx, restoreClawedBackWeaverStockTx, reverseCancelledPackageWeaverStock } from "../../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../../kit/transition.ts";
import type { LogisticsPort, PaymentPort, PaymentRefundStatus } from "../../ports/index.ts";
import {
  CLEAR_SCHEDULED_SHIPMENT_FIELDS, PKG_CAS_ERR, accrueLostPackageForWeaverTx, applyPackagePartialOrWholeReversalTx, cancelPickupAndRunTx,
  executeWxRefundWithRevert, isCancelledPkgStatus, loadPackageChecked, loadPartialReturnPlan, lossCompLedgerEntryId,
  partitionPackageForPartialReturn, resolvePendingRefundByAdmin, sumOrdersPaidFen, transitionShipmentIfAllowedTx,
} from "./helpers.ts";

const DEFAULT_DOUYIN_RETURN_ADVANCE_BP = 5000;
const PKG_CAS_ERR_RETRY = `${PKG_CAS_ERR}，请刷新重试`;
const transitionOrPatchPkgTx = (
  tx: DbReadWrite, pkg: OrderPackageDoc, toStatus: "manual_hold" | "shipped" | "signed" | undefined,
  patch: Partial<Omit<OrderPackageDoc, "_id" | "status" | "version">>, now: number, msg: string,
): Promise<OrderPackageDoc> =>
  toStatus ? mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, toStatus, patch, now, msg) : mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, patch, now, msg);

export async function recordDouyinReturnAtStation(
  db: DbAdapter, params: { packageId: string; adminUserId: string; advanceRatioBp?: number; advanceFen?: number; reason?: string; nowUtcMs?: number },
): Promise<{ refund: RefundDoc; advanceFen: Fen; remainingBalanceFen: Fen; yarnAccrualFen: Fen }> {
  const now = params.nowUtcMs ?? Date.now(), note = params.reason?.trim();
  const stationErr = (s: string) => `当前包裹状态 (${s}) 不可登记退回平台退货站点`;
  const pkg = await loadPackageChecked(db, params.packageId, { douyinOnlyMsg: "仅抖店渠道包裹适用退货站点二段结款登记", statuses: ["signed", "shipped", "cancelled_made", "cancelled_full"], statusErr: stationErr, requireWeaver: true });
  const isCancelledIntercept = isCancelledPkgStatus(pkg.status);
  if (isCancelledIntercept && pkg.aftersaleState !== "in_transit_intercept" && pkg.aftersaleState !== "signed_return_pending") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, stationErr(pkg.status));
  }
  const { rId, refundedOrderIds, part, willSplit, effectivePaidTotalFen, refOrderId } = await loadPartialReturnPlan(db, pkg);
  const { craftTotal, yarnAccrualTotal } = sumPackageCraftAndYarn({ itemsSnapshot: willSplit ? part.returnedItems : pkg.itemsSnapshot }), safeCraftTotal = asPositiveFen(craftTotal);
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
  let refDoc: RefundDoc = {
    _id: rId, orderId: refOrderId, packageId: pkg._id, channel: "douyin_online", trigger: "buyer_return_7d", autoApproved: false,
    amountFen: effectivePaidTotalFen > 0 ? effectivePaidTotalFen : safeCraftTotal, weaverCraftPolicy: "keep_paid", status: "succeeded", operatorId: params.adminUserId,
    reason: note || "抖店 7 天无理由退回平台退货站点", returnStationStatus: "received_at_station", returnAdvanceFen: advanceFen, returnBalanceFen: remainingBalanceFen, version: 1, createdAt: now, completedAt: now,
  };
  await db.transaction(async (tx) => {
    const rev = await applyPackagePartialOrWholeReversalTx(tx, pkg, part, {
      allowSplit: true, splitStatus: "returned", nowUtcMs: now, conflictMsg: "包裹状态已变更，退货登记冲突",
      survivingPatch: { ...CLEAR_AFTERSALE_PATCH, aftersaleNote: `合单部分退货已拆分 ${part.returnedOrderIds.length} 单，留存单正常结算` },
      splitAftersaleNote: note || "合单部分退货拆分至平台退货站点并先付预付工价",
      wholePatch: { aftersaleState: "resolved", aftersaleNote: note || (isCancelledIntercept ? "并发在途退单已退回平台退货站点并先付预付工价" : "已退回平台退货站点并先付预付工价") },
      cancelWholeShipment: isCancelledIntercept || pkg.status === "shipped",
      wholeRefundOrderIds: refundedOrderIds,
    });
    const targetPkgId = rev.targetPkg._id;
    if (rev.isSplit) refDoc = { ...refDoc, packageId: targetPkgId };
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

async function resolveResaleMismatchTicketTx(
  tx: TxDbAdapter, wrongExtId: string, newResaleOrderId: string, refundId: RefundId, adminUserId: string, reason: string | undefined, nowUtcMs: number,
): Promise<void> {
  const tkt = await tx.get<TicketDoc>(COLLECTIONS.TICKETS, resaleMismatchTicketId(wrongExtId));
  if (!tkt || (tkt.status !== "open" && tkt.status !== "processing")) return;
  const contentRefundMatch = /退货单\s+([^\s）]+)/.exec(tkt.content);
  const activeOwner = contentRefundMatch?.[1] || tkt.relatedId;
  if (activeOwner && activeOwner !== refundId) return;
  const reply = `退货单 ${refundId} 已由 ${adminUserId} 人工纠错改绑重售单号（${wrongExtId} -> ${newResaleOrderId}）${reason ? `，原因：${reason}` : ""}，旧错单已释放恢复履约`;
  const tr = await transitionDoc(tx, COLLECTIONS.TICKETS, tkt, "resolved", { reply, handlerId: adminUserId }, nowUtcMs);
  if (!tr.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, `重售冲突告警工单 ${tkt._id} 自动办结并发冲突`);
}

async function handleExistingFulfillmentOnResaleTx(
  tx: TxDbAdapter, existingResaleIdx: ExternalOrderIndexDoc, freshPkg: OrderPackageDoc, resaleOrderId: string, refundId: RefundId, nowUtcMs: number, dupConflict: string,
): Promise<void> {
  const dupPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, existingResaleIdx.packageId);
  const dupOrd = await tx.get<OrderDoc>(COLLECTIONS.ORDERS, existingResaleIdx.orderId);
  if (dupPkg && dupPkg._id === freshPkg._id) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${resaleOrderId} 属于原退货包裹 ${freshPkg._id}，不可重复核销为重售单`);
  }
  if (dupPkg && dupPkg._id !== freshPkg._id) {
    if (dupPkg.status === "confirming" || dupPkg.status === "waiting_dispatch") {
      await detachOrCancelPreDispatchResaleOrderTx(tx, {
        dupPkg, dupOrd, expectedOrderId: existingResaleIdx.orderId, externalOrderId: resaleOrderId,
        returnedItems: freshPkg.itemsSnapshot, refundId, nowUtcMs, conflictMsg: dupConflict,
      });
    } else if (dupPkg.status !== "cancelled_full" && dupPkg.status !== "cancelled_made" && dupPkg.status !== "returned") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `重售订单号 ${resaleOrderId} 已进入履约包裹 ${dupPkg._id}（当前状态 ${dupPkg.status}），请先拦截或取消原包裹后再登记重售`);
    } else if (dupOrd) {
      assertReturnedItemsMatchResaleOrder(freshPkg.itemsSnapshot, dupOrd, resaleOrderId);
    }
  } else if (dupOrd) {
    assertReturnedItemsMatchResaleOrder(freshPkg.itemsSnapshot, dupOrd, resaleOrderId);
  }
}

export async function completeReturnStationResale(
  db: DbAdapter,
  params: {
    refundId: string; adminUserId: string; resaleOrderId: string; resalePriceFen?: number;
    correctFromResaleOrderId?: string; reason?: string; nowUtcMs?: number;
  },
): Promise<{ refund: RefundDoc; paidBalanceFen: Fen; correctedFromResaleOrderId?: string; idempotent?: boolean }> {
  const now = params.nowUtcMs ?? Date.now(), resaleOrderId = params.resaleOrderId.trim();
  if (!resaleOrderId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "重售补付尾款须提供新订单号 resaleOrderId");
  const hasCorrectFrom = params.correctFromResaleOrderId !== undefined;
  const correctFrom = hasCorrectFrom ? params.correctFromResaleOrderId!.trim() : undefined;
  if (hasCorrectFrom && !correctFrom) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "纠错原单号 correctFromResaleOrderId 不能为空");
  if (correctFrom && correctFrom === resaleOrderId) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `纠错新重售订单号 ${resaleOrderId} 不得与原错误单号相同`);
  const note = params.reason?.trim() || undefined;
  const ref = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, asRefundId(params.refundId));
  if (!ref) throw new AppError(ERROR_CODES.NOT_FOUND, `退货记录不存在：${params.refundId}`);
  if (ref.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `退货站点重售仅支持抖店渠道退货单（当前渠道：${ref.channel}）`);
  const expectedStationStatus = correctFrom ? "resold" : "received_at_station";
  if (ref.trigger !== "buyer_return_7d" || ref.returnStationStatus !== expectedStationStatus) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      correctFrom
        ? `退货单当前状态 (${ref.returnStationStatus ?? "none"}) 不可执行重售纠错改绑`
        : `退货单当前状态 (${ref.returnStationStatus ?? "none"}) 不可执行重售补尾款`,
    );
  }
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ref.packageId);
  if (!pkg || !pkg.assignedWeaverId) throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);
  if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `退货站点重售仅支持抖店渠道包裹（当前渠道：${pkg.channel}）`);
  if (pkg.externalOrderIds.includes(resaleOrderId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${resaleOrderId} 不得与原退货订单号相同`);
  }
  const origIdxMap = await getExternalOrderIndices(db, pkg.externalOrderIds, "fulfillment");
  if ([...origIdxMap.values()].some((idx) => idx.parentExternalOrderId?.trim() === resaleOrderId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `重售订单号 ${resaleOrderId} 不得与原退货包裹的主订单号相同`);
  }
  if ((await findExternalOrderIndicesByParent(db, [resaleOrderId], "non_resale")).length > 0) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `重售订单号 ${resaleOrderId} 为已入库多SKU主订单号，请使用具体子单号登记重售，避免遮蔽活跃子单`);
  }
  const resalePriceFen = params.resalePriceFen !== undefined ? asNonNegativeFen(params.resalePriceFen) : undefined;
  const dupConflict = `关联重复${PKG_CAS_ERR_RETRY}`;

  if (correctFrom) {
    const out = await db.transaction(async (tx): Promise<{ refund: RefundDoc; idempotent: boolean }> => {
      const freshRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, ref._id);
      if (!freshRef || freshRef.trigger !== "buyer_return_7d" || freshRef.returnStationStatus !== "resold") {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点重售状态竞争冲突，请刷新重试");
      }
      const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!freshPkg || !freshPkg.assignedWeaverId) throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);
      if (freshPkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `退货站点重售仅支持抖店渠道包裹（当前渠道：${freshPkg.channel}）`);
      if (freshRef.resaleOrderId === resaleOrderId) {
        if (freshRef.resaleCorrectedFromOrderId !== correctFrom) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, `退货单 ${freshRef._id} 当前已绑定 ${resaleOrderId}，但原纠错来源（${freshRef.resaleCorrectedFromOrderId ?? "无"}）与 ${correctFrom} 不符，拒绝伪造幂等纠错`);
        }
        await verifyResaleDedupExternalOrderIndexTx(tx, {
          externalOrderId: resaleOrderId, expectedRefundId: freshRef._id, expectedPackageId: freshPkg._id, releasedExternalOrderId: correctFrom,
        });
        await resolveResaleMismatchTicketTx(tx, correctFrom, resaleOrderId, freshRef._id, params.adminUserId, note, now);
        return { refund: freshRef, idempotent: true };
      }
      if (!freshRef.resaleOrderId) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `退货单 ${freshRef._id} 缺少原重售单号，不可执行重售纠错改绑`);
      }
      if (freshRef.resaleOrderId !== correctFrom) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, `退货单 ${freshRef._id} 当前重售单号为 ${freshRef.resaleOrderId}，与待纠错原单号 ${correctFrom} 不符，请刷新重试`);
      }
      await releaseResaleDedupExternalOrderIndexTx(tx, {
        externalOrderId: correctFrom, expectedRefundId: freshRef._id, expectedPackageId: freshPkg._id, nowUtcMs: now,
      });
      const expectedItem = summarizeSingleSkuPackageItems(freshPkg.itemsSnapshot);
      await claimResaleDedupExternalOrderIndexTx(tx, {
        externalOrderId: resaleOrderId, orderId: freshRef.orderId, packageId: freshPkg._id, resaleRefundId: freshRef._id,
        ...(expectedItem ? { resaleExpectedSkuCode: expectedItem.skuCode, resaleExpectedQty: expectedItem.qty } : {}),
        createdAt: now,
        onExistingFulfillment: (existingResaleIdx) => handleExistingFulfillmentOnResaleTx(tx, existingResaleIdx, freshPkg, resaleOrderId, freshRef._id, now, dupConflict),
      });
      const upd = await atomicPatchStateDoc(
        tx, COLLECTIONS.REFUNDS, freshRef._id,
        (cur) => cur.version === freshRef.version && cur.returnStationStatus === "resold" && cur.resaleOrderId === correctFrom,
        (cur) => ({
          resaleOrderId,
          resaleCorrectedFromOrderId: correctFrom,
          ...(resalePriceFen !== undefined ? { resalePriceFen } : {}),
          operatorId: params.adminUserId,
          ...(note ? { reason: cur.reason ? `${cur.reason}；[重售纠错 ${correctFrom}->${resaleOrderId}] ${note}` : `[重售纠错 ${correctFrom}->${resaleOrderId}] ${note}` } : {}),
          version: cur.version + 1,
        }),
      );
      if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点重售纠错状态竞争冲突，请刷新重试");
      await resolveResaleMismatchTicketTx(tx, correctFrom, resaleOrderId, freshRef._id, params.adminUserId, note, now);
      return { refund: upd.doc, idempotent: false };
    });
    return { refund: out.refund, paidBalanceFen: ZERO_FEN, correctedFromResaleOrderId: correctFrom, idempotent: out.idempotent };
  }

  const balanceFen = ref.returnBalanceFen ? asNonNegativeFen(ref.returnBalanceFen) : ZERO_FEN;
  const updatedRef = await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || !freshPkg.assignedWeaverId) throw new AppError(ERROR_CODES.NOT_FOUND, `关联订单包或织女不存在：${ref.packageId}`);
    if (freshPkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `退货站点重售仅支持抖店渠道包裹（当前渠道：${freshPkg.channel}）`);
    const upd = await atomicPatchStateDoc(tx, COLLECTIONS.REFUNDS, ref._id, (cur) => cur.version === ref.version && cur.returnStationStatus === "received_at_station", (cur) => ({ returnStationStatus: "resold" as const, resaleOrderId, resalePriceFen, resoldAt: now, operatorId: params.adminUserId, version: cur.version + 1 }));
    if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退货站点状态竞争冲突，请刷新重试");
    const expectedItem = summarizeSingleSkuPackageItems(freshPkg.itemsSnapshot);
    await claimResaleDedupExternalOrderIndexTx(tx, {
      externalOrderId: resaleOrderId, orderId: ref.orderId, packageId: freshPkg._id, resaleRefundId: ref._id,
      ...(expectedItem ? { resaleExpectedSkuCode: expectedItem.skuCode, resaleExpectedQty: expectedItem.qty } : {}),
      createdAt: now,
      onExistingFulfillment: (existingResaleIdx) => handleExistingFulfillmentOnResaleTx(tx, existingResaleIdx, freshPkg, resaleOrderId, ref._id, now, dupConflict),
    });
    if (balanceFen > 0) {
      await postLedgerPair(tx, { _id: ledgerKeyReturnResaleBalance(freshPkg._id), eventType: "return_resale_balance", bizId: freshPkg._id, legalEntityId: freshPkg.legalEntityId, payeeId: freshPkg.assignedWeaverId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, creditAccount: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, creditSubAccountId: freshPkg.assignedWeaverId, amountFen: balanceFen, memo: `退货站点二次售出 (${resaleOrderId}) 补付织女剩余工价尾款`, createdAt: now });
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
  const canResetScheduled = (p: OrderPackageDoc, s: ShipmentDoc | null | undefined) =>
    Boolean(s && p.aftersaleState === "cancel_pickup_pending" && s.status === "pickup_scheduled" && (params.resetScheduledWaybill === true || !(p.channel === "douyin_online" && s.fulfillMode === "douyin_online" && Boolean(s.trackingNo))));
  const preShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(prePkg._id));
  return cancelPickupAndRunTx(db, {
    logisticsPort: params.logisticsPort, ship: preShip, shouldCancel: canResetScheduled(prePkg, preShip),
    cancelReason: "release_aftersale_hold_reset", cancelFailPrefix: "取消原快递上门取件失败，已中止重置运单以防双单", casConflictMsg: PKG_CAS_ERR_RETRY,
  }, async (tx, cancelledTaskId) => {
    const pkg = await loadPackageChecked(tx, params.packageId);
    if ((!cancelledTaskId && pkg.version !== prePkg.version) || pkg.aftersaleState !== prePkg.aftersaleState) throw new AppError(ERROR_CODES.CAS_CONFLICT, PKG_CAS_ERR_RETRY);
    if (TERMINAL_PACKAGE_STATUSES.has(pkg.status)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹已进入终态 (${pkg.status})，不可解除售后冻结`);
    const ship = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
    if (cancelledTaskId && (pkg.status === "shipped" || pkg.status === "signed" || ship?.status === "in_transit" || ship?.status === "signed" || (ship?.kuaidi100TaskId && ship.kuaidi100TaskId !== cancelledTaskId))) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹运单任务已变更，请刷新重试");
    }
    let clearedBagPatch: { bagQrCode: undefined } | undefined;
    if (ship) {
      if (canResetScheduled(pkg, ship)) {
        await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, "ready_to_ship", { ...CLEAR_SCHEDULED_SHIPMENT_FIELDS, expectedPickupText: undefined, labelVerifiedAt: undefined, pickupSchedulingLockAt: undefined, pickupRetryCount: (ship.pickupRetryCount ?? 0) + 1, ...voidedTrackingPatch(ship) }, now, "运单状态竞争冲突，请刷新重试");
      } else if (ship.status === "cancelled") clearedBagPatch = { bagQrCode: undefined };
    }
    const patch = { ...CLEAR_AFTERSALE_PATCH, pendingRiskHoldReason: undefined, aftersaleNote: params.reason?.trim() || `已由 ${params.adminUserId} 解除售后冻结`, ...clearedBagPatch };
    const toHold = ship?.status === "cancelled" && pkg.status === "ready_to_ship";
    return transitionOrPatchPkgTx(tx, pkg, toHold ? "manual_hold" : undefined, { ...patch, ...(toHold ? { preHoldStatus: "awaiting_seal" as const } : {}) }, now, PKG_CAS_ERR_RETRY);
  });
}

export async function confirmDouyinPickupCancelled(
  db: DbAdapter, params: { packageId: string; outcome: "cancelled" | "already_picked_up" | "cancel_failed"; adminUserId: string; reason?: string; nowUtcMs?: number },
): Promise<{ package: OrderPackageDoc; outcome: "cancelled" | "already_picked_up" | "cancel_failed" }> {
  const now = params.nowUtcMs ?? Date.now(), note = params.reason?.trim();
  const pkg = await loadPackageChecked(db, params.packageId, { douyinOnlyMsg: "仅抖店渠道包裹支持取消寄件收口（当前渠道：{ch}）" });
  if (params.outcome === "cancel_failed") {
    const updated = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id);
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      const isCancelledOrphanScheduled = isCancelledPkgStatus(fresh.status) && sh?.status === "pickup_scheduled";
      if (
        fresh.status === "shipped" || fresh.status === "signed" || fresh.status === "settled_ready" || fresh.status === "settled" ||
        fresh.aftersaleState === "in_transit_intercept" || fresh.aftersaleState === "signed_return_pending" ||
        (!isCancelledOrphanScheduled && (fresh.aftersaleState === "resolved" || !fresh.aftersaleState))
      ) return fresh;
      return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
        aftersaleState: "cancel_pickup_pending",
        aftersaleNote: note || "自动取消抖店寄件单失败，请运营手动去抖店取消并提醒织女勿交快递员",
      }, now, PKG_CAS_ERR);
    });
    return { package: updated, outcome: "cancel_failed" };
  }
  if (params.outcome === "already_picked_up") {
    let phantomStockShortage = 0;
    const escalateErr = (s: string) => `包裹已流转至 ${s}，无法升格在途拦截`;
    const updated = await db.transaction(async (tx) => {
      const fresh = await loadPackageChecked(tx, pkg._id, {
        statuses: ["ready_to_ship", "manual_hold", "shipped", "signed", "cancelled_full", "cancelled_made"],
        statusErr: escalateErr,
      });
      if (fresh.status === "signed") {
        if (fresh.aftersaleState === "signed_return_pending") return fresh;
        return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
          aftersaleState: "signed_return_pending", aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now,
          aftersaleNote: note || "取消寄件时发现包裹已被买家签收，已自动转入签收退货跟进",
        }, now, PKG_CAS_ERR);
      }
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      if (!sh || sh.status === "cancelled" || sh.status === "lost_or_damaged") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "运单缺失或已取消，不可按已揽收升格在途拦截");
      }
      if (isCancelledPkgStatus(fresh.status) && fresh.aftersaleState !== "cancel_pickup_pending" && sh.status !== "pickup_scheduled") {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, escalateErr(fresh.status));
      }
      if (fresh.status === "shipped" && fresh.aftersaleState === "in_transit_intercept") throw new AppError(ERROR_CODES.CAS_CONFLICT, "该包裹已升格为在途拦截");
      if (canTransition(SHIPMENT_STATUS_SPEC, sh.status, "in_transit")) {
        await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, sh, "in_transit", { pickedUpAt: sh.pickedUpAt ?? now }, now, "运单状态竞争冲突");
      }
      if (fresh.status === "cancelled_made" && fresh.assignedWeaverId) {
        const rev = await reverseCancelledPackageWeaverStock(tx, fresh, now);
        phantomStockShortage = rev.shortageQty;
      }
      const hasFreeze = isCancelledPkgStatus(fresh.status) || hasActiveAftersaleFreeze(fresh);
      const patch = hasFreeze
        ? { aftersaleState: "in_transit_intercept" as const, aftersaleRequestedAt: fresh.aftersaleRequestedAt ?? now, aftersaleNote: note || "取消寄件时发现快递已揽收，已自动升格为在途拦截", shippedAt: fresh.shippedAt ?? now }
        : { shippedAt: fresh.shippedAt ?? now };
      const nextPkg = await transitionOrPatchPkgTx(tx, fresh, fresh.status === "ready_to_ship" || fresh.status === "manual_hold" ? "shipped" : undefined, patch, now, PKG_CAS_ERR);
      if (fresh.status === "ready_to_ship" || fresh.status === "manual_hold") await accruePackageYarnOnShippedTx(tx, nextPkg, now);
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
  const [orderMap, extIdxMap, styleMap] = await Promise.all([
    getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds),
    getExternalOrderIndices(db, pkg.externalOrderIds, "fulfillment"),
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, pkg.itemsSnapshot.map((it) => it.skuCode)),
  ]);
  const isRestockableItem = (it: PackageItemSnapshot) => isRestockablePackageItem(it, styleMap.get(it.skuCode));
  let splitManualHoldPkgId: string | undefined;
  const updated = await db.transaction(async (tx) => {
    const cancelDupErr = (s: string) => `包裹状态已变为 ${s}，无法重复确认取消寄件`;
    const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["ready_to_ship", "manual_hold", "cancelled_full", "cancelled_made"], statusErr: cancelDupErr });
    const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
    if (isCancelledPkgStatus(fresh.status)) {
      if (fresh.aftersaleState !== "cancel_pickup_pending" && freshShip?.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, cancelDupErr(fresh.status));
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      return mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, {
        aftersaleState: "resolved", aftersaleNote: note || "已取消包裹的抖店预约快递单已撤件收口",
      }, now, PKG_CAS_ERR);
    }
    if (!hasActiveAftersaleFreeze(fresh)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹当前无进行中的售后冻结，禁止按退单取消收口");
    }
    const confirmedSet = new Set<string>(
      (fresh.confirmedRefundOrderIds ?? []).map((id) => id.trim()).filter(Boolean),
    );
    let hasPending = Boolean(fresh.pendingAftersaleOrderIds?.some((id) => id.trim().length > 0));
    if (fresh.orderAftersaleMap && typeof fresh.orderAftersaleMap === "object" && !Array.isArray(fresh.orderAftersaleMap)) {
      for (const [k, st] of Object.entries(fresh.orderAftersaleMap)) {
        const id = k.trim();
        if (!id) continue;
        if (st === "confirmed") confirmedSet.add(id);
        else if (st === "pending_review") hasPending = true;
      }
    }
    if (confirmedSet.size === 0 && !hasPending && fresh.aftersaleState === "pending_review" && fresh.aftersaleOrderIds?.length) {
      hasPending = true;
    }
    if (confirmedSet.size === 0 && hasPending) {
      await cancelPackageShipmentAndStickerTx(tx, fresh, now);
      const holdPatch = {
        bagQrCode: undefined,
        ...(fresh.status === "ready_to_ship" ? { preHoldStatus: "awaiting_seal" as const } : {}),
        aftersaleState: "pending_review" as const,
        aftersaleNote: note || "抖店预约快递单已撤件止损，当前仅存在待审核退款申请，保留包裹于人工挂起待退款终态确认",
      };
      return transitionOrPatchPkgTx(tx, fresh, fresh.status === "manual_hold" ? undefined : "manual_hold", holdPatch, now, PKG_CAS_ERR);
    }
    const targetRefundIds = confirmedSet.size > 0 ? [...confirmedSet] : (fresh.aftersaleOrderIds ?? []);
    const aftersaleExtSet = new Set(targetRefundIds.map((s) => s.trim()).filter(Boolean));
    const refundedOrderIds = fresh.orderIds.filter((oid) => {
      const extId = orderMap.get(oid)?.externalOrderId?.trim(), idx = extId ? extIdxMap.get(extId) : undefined;
      return aftersaleExtSet.size === 0 || (Boolean(extId) && (aftersaleExtSet.has(extId!) || Boolean(idx?.parentExternalOrderId && aftersaleExtSet.has(idx.parentExternalOrderId))));
    });
    if (aftersaleExtSet.size > 0 && refundedOrderIds.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "无法匹配本次确认退单对应的子订单，已中止取消收口以防误删正常订单");
    }
    const part = partitionPackageForPartialReturn(fresh, refundedOrderIds, orderMap);
    const survivingKeys = new Set([...part.survivingOrderIds, ...part.survivingExternalIds]);
    const normalizedSurviving = part.isSplit
      ? buildNormalizedPackageAftersalePatch({
          pkg: fresh, mutateMap: (m) => { for (const k of Object.keys(m)) if (m[k] === "confirmed" || !survivingKeys.has(k)) delete m[k]; }, survivingKeys, now,
        })
      : undefined;
    const rev = await applyPackagePartialOrWholeReversalTx(tx, fresh, part, {
      allowSplit: true, splitStatus: "cancelled_made", survivingStatus: "manual_hold",
      survivingPatch: {
        bagQrCode: undefined, ...(fresh.status === "ready_to_ship" ? { preHoldStatus: "awaiting_seal" as const } : {}),
        ...(normalizedSurviving?.aftersaleState
          ? { ...normalizedSurviving, aftersaleState: "pending_review" as const, confirmedRefundOrderIds: undefined, aftersaleNote: note || "合并包裹已拆出退单，留存子单仍有待审核退款（保留冻结）" }
          : { ...CLEAR_AFTERSALE_PATCH, aftersaleNote: note || "合并包裹部分订单已取消寄件并拆单退款，余单已转人工处理" }),
      },
      splitAftersaleNote: note || "抖店预约快递单已取消，拆出退款成品已转入织女现货余货池",
      wholePatch: { orderAftersaleMap: undefined, confirmedRefundOrderIds: undefined, pendingAftersaleOrderIds: undefined, aftersaleNote: note || "抖店预约快递单已取消，成品已转入织女现货余货池" },
      cancelShipmentAndSticker: true,
      wholeRefundOrderIds: fresh.orderIds.filter((oid) => orderMap.has(oid)),
      nowUtcMs: now, conflictMsg: PKG_CAS_ERR,
    });
    if (rev.survivingPkg) splitManualHoldPkgId = rev.survivingPkg._id;
    if (fresh.assignedWeaverId) await restockFilteredItemsTx(tx, rev.targetPkg, isRestockableItem, now);
    return rev.survivingPkg ?? rev.targetPkg;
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
  const isCancelledIntercept = isCancelledPkgStatus(pkg.status);
  if (isCancelledIntercept && pkg.aftersaleState !== "in_transit_intercept") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 (${pkg.status}) 不在在途拦截状态，不可执行在途拦截收口`);
  }
  if (params.outcome === "return_to_station") {
    if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.VALIDATION_ERROR, `仅抖店渠道包裹支持退回平台退货站点（当前渠道：${pkg.channel}）`);
    const res = await recordDouyinReturnAtStation(db, { packageId: pkg._id, adminUserId: params.adminUserId, advanceRatioBp: params.advanceRatioBp, advanceFen: params.advanceFen, reason: params.reason?.trim() || "在途拦截改退平台退货站点，先付部分工价待重售补尾款", nowUtcMs: now });
    return { outcome: "return_to_station", packageId: pkg._id, packageStatus: isCancelledIntercept || res.refund.packageId !== pkg._id ? pkg.status : "returned", refund: res.refund };
  }
  const loadInTransitPkgTx = async (tx: DbReadWrite, failLabel: string): Promise<OrderPackageDoc> => {
    const fresh = await loadPackageChecked(tx, pkg._id, { statuses: ["shipped", "cancelled_made", "cancelled_full"], statusErr: (s) => `包裹状态已变为 ${s}，${failLabel}` });
    if (fresh.version !== pkg.version) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已并发变更，请刷新重试");
    if (isCancelledPkgStatus(fresh.status) && fresh.aftersaleState !== "in_transit_intercept") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹状态已变为 ${fresh.status} (${fresh.aftersaleState ?? "none"})，${failLabel}`);
    }
    return fresh;
  };
  const cleanRetTrack = params.returnTrackingNo?.trim() || undefined;
  if (params.outcome === "failed_to_signed_return") {
    const moved = await db.transaction(async (tx) => {
      const fresh = await loadInTransitPkgTx(tx, "无法转签收退货");
      const sh = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(fresh._id));
      await advanceShipmentToSignedTx(tx, sh, now);
      const patch = {
        signedAt: fresh.signedAt ?? now, settleEligibleAt: (fresh.signedAt ?? now) + 7 * DAY_MS, aftersaleState: "signed_return_pending" as const,
        ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), aftersaleNote: params.reason?.trim() || "在途拦截未成功已被买家签收，已转入签收 7 天退货跟进（7 天结算已冻结）",
      };
      return transitionOrPatchPkgTx(tx, fresh, fresh.status === "shipped" ? "signed" : undefined, patch, now, PKG_CAS_ERR);
    });
    return { outcome: "failed_to_signed_return", packageId: moved._id, packageStatus: moved.status };
  }
  const interceptFeeFen = params.interceptFeeFen !== undefined ? asNonNegativeFen(params.interceptFeeFen) : ZERO_FEN;
  const isMpChannel = pkg.channel === "mp_wechat";
  const [{ rId, refundedOrderIds, part, willSplit, effectivePaidTotalFen, refOrderId }, styleMap, mpRefsPre] = await Promise.all([
    loadPartialReturnPlan(db, pkg, !isMpChannel),
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, pkg.itemsSnapshot.map((it) => it.skuCode)),
    isMpChannel ? db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { packageId: pkg._id }, (r) => r.status !== "rejected") : Promise.resolve([] as RefundDoc[]),
  ]);
  const scopedMpRefs = mpRefsPre.filter((r) => r.orderId === refOrderId && (r.status === "pending_review" || r.status === "failed" || isCancelledIntercept || r.trigger === "in_transit_intercept"));
  const existingMpRefPre = scopedMpRefs.find((r) => r.status === "succeeded") ?? scopedMpRefs.find((r) => r.status === "refunding") ?? scopedMpRefs[0];
  let refDoc: RefundDoc = {
    _id: rId, orderId: refOrderId, packageId: pkg._id, channel: pkg.channel, trigger: "in_transit_intercept", autoApproved: false,
    amountFen: effectivePaidTotalFen > 0 ? effectivePaidTotalFen : sumPackageCraftAndYarn({ itemsSnapshot: willSplit ? part.returnedItems : pkg.itemsSnapshot }).craftTotal, weaverCraftPolicy: "keep_as_stock",
    status: isMpChannel ? "refunding" : "succeeded", operatorId: params.adminUserId, reason: params.reason?.trim() || "在途拦截原路退回织女家，成品转入现货余货池", version: 1, createdAt: now,
    ...(isMpChannel ? {} : { completedAt: now }),
  };
  let mpRefundDocForExecution: RefundDoc | undefined;
  await db.transaction(async (tx) => {
    const fresh = await loadInTransitPkgTx(tx, "无法重复执行在途拦截收口");
    const extraTrackAndFee = { ...(cleanRetTrack ? { aftersaleReturnTrackingNo: cleanRetTrack } : {}), ...(interceptFeeFen > 0 ? { aftersaleInterceptFeeFen: interceptFeeFen } : {}) };
    const rev = await applyPackagePartialOrWholeReversalTx(tx, fresh, part, {
      allowSplit: !isMpChannel, splitStatus: "cancelled_made", nowUtcMs: now, conflictMsg: PKG_CAS_ERR,
      survivingPatch: { ...CLEAR_AFTERSALE_PATCH, ...extraTrackAndFee, aftersaleNote: `合单在途部分退货已拆分 ${part.returnedOrderIds.length} 单，留存单继续履约` },
      splitAftersaleNote: refDoc.reason,
      wholePatch: { queueSeq: undefined, stallPromptedAt: undefined, aftersaleState: "resolved" as const, ...extraTrackAndFee, aftersaleNote: refDoc.reason },
      cancelWholeShipment: true,
      wholeRefundOrderIds: isMpChannel ? undefined : refundedOrderIds,
    });
    const restockTargetPkg = rev.targetPkg;
    if (rev.isSplit) refDoc = { ...refDoc, packageId: restockTargetPkg._id };
    if (fresh.assignedWeaverId) {
      const restockItems = restockTargetPkg.itemsSnapshot.filter((it) => isRestockablePackageItem(it, styleMap.get(it.skuCode)));
      if (restockItems.length > 0) {
        await restoreClawedBackWeaverStockTx(tx, { ...restockTargetPkg, itemsSnapshot: restockItems }, now);
        const restockYarnCapFen = sumPackageCraftAndYarn({ itemsSnapshot: restockItems }).yarnAccrualTotal;
        await recordPrepaidYarnReturnTx(tx, {
          sourcePackageId: fresh._id, targetPackageId: restockTargetPkg._id, weaverId: fresh.assignedWeaverId,
          legalEntityId: fresh.legalEntityId, restockYarnCapFen, nowUtcMs: now,
        });
      }
    }
    const existingRef = existingMpRefPre ? await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, existingMpRefPre._id) : null;
    if (existingRef?.status === "succeeded") refDoc = existingRef;
    else if (existingRef?.status === "refunding") mpRefundDocForExecution = existingRef;
    else if (existingRef && (existingRef.status === "pending_review" || existingRef.status === "failed")) {
      mpRefundDocForExecution = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, existingRef, "refunding", { trigger: "in_transit_intercept", weaverCraftPolicy: "keep_as_stock", operatorId: params.adminUserId, reason: refDoc.reason }, now, "关联退款单并发冲突");
    } else {
      if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, refDoc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `该订单包已存在在途拦截退款单：${rId}`);
      if (isMpChannel) mpRefundDocForExecution = refDoc;
    }
    if (interceptFeeFen > 0) await postLedgerPair(tx, { _id: asLedgerEntryId(`intercept_fee:${restockTargetPkg._id}`), eventType: "ship_fee", bizId: restockTargetPkg._id, legalEntityId: pkg.legalEntityId, debitAccount: LEDGER_ACCOUNT_CODES.EXP_SHIPPING_PLATFORM, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, amountFen: interceptFeeFen, memo: `在途包裹拦截退回运费 ${restockTargetPkg._id}`, createdAt: now });
  });
  let finalRefund: RefundDoc = mpRefundDocForExecution ?? refDoc;
  if (isMpChannel && mpRefundDocForExecution && params.paymentPort) {
    finalRefund = await resolvePendingRefundByAdmin(db, { refundId: mpRefundDocForExecution._id, adminUserId: params.adminUserId, approve: true, paymentPort: params.paymentPort, nowUtcMs: now });
  }
  return { outcome: "return_to_weaver_stock", packageId: pkg._id, packageStatus: willSplit ? pkg.status : (isCancelledIntercept ? pkg.status : "cancelled_made"), refund: finalRefund, interceptFeeFen };
}

export async function updateAftersaleReturnTracking(db: DbAdapter, params: { packageId: string; returnTrackingNo: string; note?: string; nowUtcMs?: number }): Promise<OrderPackageDoc> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrack = params.returnTrackingNo.trim();
  if (!cleanTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "退货物流单号不能为空");
  return mustCasPatchDoc(db, COLLECTIONS.ORDER_PACKAGES, await loadPackageChecked(db, params.packageId), { aftersaleReturnTrackingNo: cleanTrack, ...(params.note?.trim() ? { aftersaleNote: params.note.trim() } : {}) }, now, PKG_CAS_ERR);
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
    getManyByIds<OrderDoc>(db, COLLECTIONS.ORDERS, pkg.orderIds),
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
  const postLossCompLedgerTx = (tx: DbReadWrite, id: ReturnType<typeof asLedgerEntryId>, p: OrderPackageDoc, amountFen: Fen) =>
    postLedgerPair(tx, {
      _id: id, eventType: "loss_comp", bizId: p._id, legalEntityId: p.legalEntityId,
      debitAccount: LEDGER_ACCOUNT_CODES.EXP_LOSS_COMP,
      creditAccount: p.channel === "mp_wechat" ? LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH : LEDGER_ACCOUNT_CODES.ASSET_DOUYIN_AR,
      amountFen, memo: "快递丢件赔付买家（照常给织女结全额工价，待快递理赔）", createdAt: now,
    });
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg) throw new AppError(ERROR_CODES.NOT_FOUND, `订单包不存在：${pkg._id}`);
    if (freshPkg.status !== "shipped") throw new AppError(ERROR_CODES.CAS_CONFLICT, `包裹状态已变更 (${freshPkg.status})，拒绝重复丢件赔付`);
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "lost_compensated", undefined, now, PKG_CAS_ERR);
    await transitionShipmentIfAllowedTx(tx, freshPkg._id, "lost_or_damaged", now);
    for (const doc of plannedRefDocs) if (!(await tx.insert<RefundDoc>(COLLECTIONS.REFUNDS, doc)).inserted) throw new AppError(ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY, `丢件理赔单已存在：${doc._id}`);
    if (!shouldCallWxGateway) {
      await markPackageOrdersRefundedTx(tx, freshPkg.orderIds.filter((oid) => orderMap.has(oid)), now);
      if (buyerRefundFen > 0) await postLossCompLedgerTx(tx, ledgerKeyLossComp(freshPkg._id), freshPkg, buyerRefundFen);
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
      if (curRef.status === "succeeded") { finalizedDoc = curRef; return; }
      finalizedDoc = await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { ...(gwRes.wxRefundId ? { wxRefundId: gwRes.wxRefundId } : {}), completedAt: now }, now, "丢件理赔单状态竞争冲突");
      if (orderMap.has(refDoc.orderId)) await markPackageOrdersRefundedTx(tx, [refDoc.orderId], now);
      await postLossCompLedgerTx(tx, lossCompLedgerEntryId(pkg._id, refDoc._id), pkg, refDoc.amountFen);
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

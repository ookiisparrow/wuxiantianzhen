import {
  COLLECTIONS, DAY_MS, AppError, ERROR_CODES, LEDGER_ACCOUNT_CODES, asNonNegativeFen, asTrackingNo,
  type LedgerEntryDoc, type OrderPackageDoc, type RecruitFunnelDoc, type ShipmentDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { findFirst, type DbAdapter } from "../../kit/db.ts";
import { shipmentId } from "../../kit/ids.ts";
import { accrueYarnOnShippedTx, syncShipFeeLedgerTx } from "../../kit/ledger.ts";
import {
  casPatchDoc, escalateAftersaleOnLogisticsAdvance, hasActiveAftersaleFreeze,
  markPackageOrdersFulfilledTx, mustCasPatchDoc, sumPackageCraftAndYarn,
} from "../../kit/orderLifecycle.ts";
import { updateWeaverSpeedFactorOnShipped } from "../../kit/speed.ts";
import { reverseCancelledPackageWeaverStock } from "../../kit/stockLock.ts";
import { mustTransitionDoc, reconcileCancelledShipmentPickupTx, transitionDoc } from "../../kit/transition.ts";
import type { LogisticsPort, WeChatShippingPort } from "../../ports/index.ts";
import { cancelShipmentAndEscalateManualHold, scheduleMpPickupForShipment } from "./pickupOps.ts";
import {
  CLEAR_PICKUP_TASK_PATCH, MAX_WX_SHIPPING_RETRIES, isUnresolvedCarrierCode,
  mergeCarrierCode, syncWeChatShippingInfoBestEffort,
} from "./sharedHelpers.ts";

export async function handleFunnelSampleWebhookFallback(
  db: DbAdapter, params: { taskId?: string; orderId?: string; state: string; trackingNo?: string }, now: number,
) {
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

export function isStaleCourierCallback(
  ship: Pick<ShipmentDoc, "status" | "kuaidi100TaskId" | "kuaidi100OrderId" | "pickupRetryCount" | "anomalyTypes">,
  params: { thirdOrderId?: string; taskId?: string; orderId?: string; state: string },
): boolean {
  const allowCancelledReconcile = ship.status === "cancelled" && (params.state === "picked_up" || params.state === "signed");
  if (allowCancelledReconcile) return false;
  if (params.taskId && ship.kuaidi100TaskId && params.taskId !== ship.kuaidi100TaskId) return true;
  if (params.orderId && ship.kuaidi100OrderId && params.orderId !== ship.kuaidi100OrderId) return true;
  const cleanThirdOrderId = params.thirdOrderId?.trim();
  if (cleanThirdOrderId) {
    const genMatch = /_r(\d+)$/.exec(cleanThirdOrderId);
    if (genMatch?.[1]) {
      const cbGen = Number(genMatch[1]);
      if (Number.isInteger(cbGen) && cbGen < ship.pickupRetryCount) {
        const isReconciledTaskMatch =
          (ship.status === "in_transit" || ship.status === "signed") &&
          Boolean(ship.anomalyTypes?.includes("picked_up_after_cancelled")) &&
          Boolean(
            (params.taskId && ship.kuaidi100TaskId && params.taskId === ship.kuaidi100TaskId) ||
            (params.orderId && ship.kuaidi100OrderId && params.orderId === ship.kuaidi100OrderId),
          );
        if (!isReconciledTaskMatch) return true;
      }
    }
  }
  return false;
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
  const staleMeta = { thirdOrderId: cleanThirdOrderId, taskId: params.taskId, orderId: params.orderId, state: params.state };
  const staleResult = (s: ShipmentDoc, p: OrderPackageDoc) => ({ packageId: p._id, shipmentStatus: s.status, packageStatus: p.status, handled: false, retries: s.pickupRetryCount, movedToManualHold: p.status === "manual_hold" });
  if (isStaleCourierCallback(ship, staleMeta)) return staleResult(ship, pkg);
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
      if (isStaleCourierCallback(curFailShip, staleMeta)) return staleResult(curFailShip, pkg);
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
      if (isStaleCourierCallback(latestShip, staleMeta)) return staleResult(latestShip, pkg);
      if (latestShip.status === "cancelled") break;
      const upd = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, latestShip, {
        trackingNo: params.trackingNo?.trim() ? asTrackingNo(params.trackingNo) : latestShip.trackingNo,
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
    type PickupTxRes = { latestShip: ShipmentDoc; latestPkg: OrderPackageDoc; pkgShippedMoved: boolean; cancelledInterceptEscalated: boolean; phantomStockShortage: number; wasCancelledShip: boolean; staleIgnored?: boolean };
    let txRes: PickupTxRes | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        txRes = await db.transaction(async (tx): Promise<PickupTxRes> => {
          let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship, curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id)) ?? pkg, shipUpdated = false;
          if (isStaleCourierCallback(curShip, staleMeta)) {
            return { latestShip: curShip, latestPkg: curPkg, pkgShippedMoved: false, cancelledInterceptEscalated: false, phantomStockShortage: 0, wasCancelledShip: false, staleIgnored: true };
          }
          if (curShip.status === "lost_or_damaged" || (curShip.status === "cancelled" && !allowCancelledReconcile)) {
            return { latestShip: curShip, latestPkg: curPkg, pkgShippedMoved: false, cancelledInterceptEscalated: false, phantomStockShortage: 0, wasCancelledShip: false };
          }
          const wasCancelledShip = curShip.status === "cancelled";
          const parsedTrack = params.trackingNo?.trim() ? asTrackingNo(params.trackingNo) : undefined;
          const metaPatch = (s: ShipmentDoc) => {
            const switchingReconciledTask =
              wasCancelledShip &&
              Boolean(
                (params.taskId && s.kuaidi100TaskId && params.taskId !== s.kuaidi100TaskId) ||
                (params.orderId && s.kuaidi100OrderId && params.orderId !== s.kuaidi100OrderId),
              );
            return {
              trackingNo: parsedTrack ?? s.trackingNo,
              carrierCode: mergeCarrierCode(params.carrierCode, s.carrierCode),
              courierName: params.courierName ?? s.courierName,
              courierPhone: params.courierPhone ?? s.courierPhone,
              pickupCode: params.pickupCode ?? s.pickupCode,
              kuaidi100TaskId: switchingReconciledTask ? params.taskId : (s.kuaidi100TaskId ?? params.taskId),
              kuaidi100OrderId: switchingReconciledTask ? params.orderId : (s.kuaidi100OrderId ?? params.orderId),
              shippingCostFen: costFen ?? s.shippingCostFen,
            };
          };
          if (wasCancelledShip) {
            const targetShipStatus: ShipmentDoc["status"] = isSigned ? "signed" : "in_transit";
            const reconciled = await reconcileCancelledShipmentPickupTx(
              tx,
              curShip._id,
              (c) => c.version === curShip.version && c.status === "cancelled",
              targetShipStatus,
              (c) => ({
                ...metaPatch(c),
                ...computeWxPatch(curPkg, c),
                pickedUpAt: c.pickedUpAt ?? now,
                pickupSchedulingLockAt: undefined,
                anomalyTypes: [...new Set([...(c.anomalyTypes ?? []), "picked_up_after_cancelled"])],
              }),
              now,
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
    if (txRes.staleIgnored) return staleResult(txRes.latestShip, txRes.latestPkg);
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
      let committed = false, staleFee = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const legacyEntries = await db.findWhere<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, { eventType: "ship_fee", bizId: pkg._id });
        const step = await db.transaction(async (tx) => {
          const freshShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id)) ?? ship;
          if (isStaleCourierCallback(freshShip, staleMeta)) return { done: true as const, stale: true as const, doc: freshShip };
          if (freshShip.status === "cancelled" || freshShip.status === "lost_or_damaged") return { done: true as const, stale: false as const, doc: freshShip };
          const wxPatch = computeWxPatch(pkg, freshShip);
          if (freshShip.status === "in_transit" || freshShip.status === "signed") {
            const led = await syncShipFeeLedgerTx(tx, {
              packageId: pkg._id, legalEntityId: pkg.legalEntityId,
              shipFeeLedgerSeq: freshShip.shipFeeLedgerSeq, shipFeeLedgerNetFen: freshShip.shipFeeLedgerNetFen,
              targetFen: costFen, creditAccount: LEDGER_ACCOUNT_CODES.ASSET_KD100_PREPAID,
              memoBase: `小程序包裹 ${pkg._id} 快递100结算回调(status=15)运费扣减预充`, nowUtcMs: now, legacyEntries,
            });
            const parsedTrack = params.trackingNo?.trim() ? asTrackingNo(params.trackingNo) : undefined;
            const updated = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
              shippingCostFen: costFen, trackingNo: parsedTrack ?? freshShip.trackingNo,
              carrierCode: mergeCarrierCode(params.carrierCode, freshShip.carrierCode),
              shipFeeLedgerSeq: led.nextSeq, shipFeeLedgerNetFen: led.nextNetFen,
              ...wxPatch,
            }, now, "settled_fee 并发冲突，触发重试");
            return { done: true as const, stale: false as const, doc: updated };
          }
          const parsedTrack = params.trackingNo?.trim() ? asTrackingNo(params.trackingNo) : undefined;
          const updated = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, {
            shippingCostFen: costFen, trackingNo: parsedTrack ?? freshShip.trackingNo,
            carrierCode: mergeCarrierCode(params.carrierCode, freshShip.carrierCode),
            ...wxPatch,
          }, now, "settled_fee 预写入并发冲突，触发重试");
          return { done: true as const, stale: false as const, doc: updated };
        }).catch((err: unknown) => {
          if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 4) return { done: false as const, stale: false as const, doc: ship };
          throw err;
        });
        if (step.done) { latestShip = step.doc; staleFee = step.stale; committed = true; break; }
      }
      if (!committed) throw new AppError(ERROR_CODES.CAS_CONFLICT, "快递100结算回调并发冲突超过重试上限");
      if (staleFee) return staleResult(latestShip, pkg);
    }
    return { packageId: pkg._id, shipmentStatus: latestShip.status, packageStatus: pkg.status };
  }
  if (params.state === "lost") {
    let latest = ship;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (isStaleCourierCallback(latest, staleMeta)) return staleResult(latest, pkg);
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
    if (isStaleCourierCallback(curMetaShip, staleMeta)) return staleResult(curMetaShip, pkg);
    if (curMetaShip.status === "cancelled") break;
    const nextCarrier = mergeCarrierCode(params.carrierCode, curMetaShip.carrierCode);
    const isPrePickup = curMetaShip.status === "ready_to_ship" || curMetaShip.status === "pickup_scheduled";
    const parsedTrack = params.trackingNo?.trim() ? asTrackingNo(params.trackingNo) : undefined;
    const nextTrack = parsedTrack && (isPrePickup || !curMetaShip.trackingNo) ? parsedTrack : curMetaShip.trackingNo;
    const nextTaskId = curMetaShip.kuaidi100TaskId ?? params.taskId;
    const nextOrderId = curMetaShip.kuaidi100OrderId ?? params.orderId;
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

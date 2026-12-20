import {
  COLLECTIONS, DAY_MS, AppError, ERROR_CODES, SHIPMENT_STATUS_SPEC, asNonNegativeFen, asPackageId, asTrackingNo, canTransition,
  isCancelledShippedWaybillText, isCorruptedExcelOrderId, type DouyinLogisticsCsvRow, type OrderPackageDoc, type ShipmentDoc,
} from "@wxtz/shared";
import { runBounded } from "../../kit/concurrency.ts";
import { getManyByIds, type DbAdapter, type DbReadWrite } from "../../kit/db.ts";
import { shipmentId } from "../../kit/ids.ts";
import { accrueYarnOnShippedTx } from "../../kit/ledger.ts";
import {
  advanceShipmentToSignedTx, escalateAftersaleOnLogisticsAdvance, markPackageOrdersFulfilledTx,
  mustCasPatchDoc, pushToMapList, sumPackageCraftAndYarn,
} from "../../kit/orderLifecycle.ts";
import { applyShippedWeaverStatsBatch } from "../../kit/speed.ts";
import { reverseCancelledPackageWeaverStock } from "../../kit/stockLock.ts";
import { mustTransitionDoc, reconcileCancelledShipmentPickupTx } from "../../kit/transition.ts";
import {
  assertBatchArray, ensureCriticalAlertTicket, isPlainRowObject, mergeAnomalyTypes,
  resolveDouyinExternalOrderIndices, safeTrimStr, sameStringList, validateLogisticsTimestamps,
  type LogisticsUpdateCounts, type ShipmentMetaInput,
} from "./shared.ts";

function hasCancelledLogisticsRowStatus(row: unknown): boolean {
  if (!isPlainRowObject(row)) return false;
  for (const k of ["parcelStatus", "packageStateDesc", "waybillStatus", "shipmentStatusText"]) {
    const v = row[k];
    if (typeof v === "string" && isCancelledShippedWaybillText(v)) return true;
  }
  return false;
}

function shouldSkipVoidedTrackOnActive(
  pkgStatus: OrderPackageDoc["status"],
  ship: ShipmentDoc | undefined,
  trackingNo: string | undefined,
  pickedUpAtMs: number | undefined,
): boolean {
  if (!trackingNo || !ship?.voidedTrackingNos?.includes(trackingNo) || ship.trackingNo === trackingNo) return false;
  if (!pickedUpAtMs) return true;
  return pkgStatus === "shipped" || pkgStatus === "signed" || ship.status === "in_transit" || ship.status === "signed";
}

function computeShipmentPatch(
  ship: ShipmentDoc | null,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen"> & { now?: number },
  overwriteTracking: boolean, targetStatus?: "pickup_scheduled" | "in_transit" | "signed",
) {
  const incomingIsVoided = Boolean(ship && meta.trackingNo && meta.trackingNo !== ship.trackingNo && ship.voidedTrackingNos?.includes(meta.trackingNo));
  const allowOverwrite = overwriteTracking && !incomingIsVoided;
  const trackingNo = allowOverwrite ? meta.trackingNo ?? ship?.trackingNo : ship?.trackingNo ?? meta.trackingNo;
  const carrierCode = allowOverwrite ? meta.carrierCode ?? ship?.carrierCode : ship?.carrierCode ?? meta.carrierCode;
  const courierName = meta.courierName || ship?.courierName, courierPhone = meta.courierPhone || ship?.courierPhone, stationPhone = meta.stationPhone || ship?.stationPhone;
  const trackingChanged = Boolean(ship && trackingNo && trackingNo !== ship.trackingNo);
  const isReplaced = Boolean(ship && ship.reshipRequestedAt !== undefined && trackingChanged);
  const mergedAnomalies = isReplaced ? mergeAnomalyTypes(undefined, meta.anomalyTypes) : mergeAnomalyTypes(ship?.anomalyTypes, meta.anomalyTypes);
  const effectiveShippingCostFen = ship?.reconciledBillKeys?.length ? undefined : meta.shippingCostFen;
  const voidedTrackingNosPatch = trackingChanged && ship?.trackingNo
    ? { voidedTrackingNos: [...new Set([...(ship.voidedTrackingNos ?? []), ship.trackingNo])] }
    : {};
  const pickupScheduledAtPatch =
    targetStatus === "pickup_scheduled" || (trackingChanged && ship?.status === "pickup_scheduled")
      ? { pickupScheduledAt: !trackingChanged && ship?.pickupScheduledAt ? ship.pickupScheduledAt : meta.now }
      : {};
  const commonPatch = {
    trackingNo, carrierCode, ...(courierName ? { courierName } : {}), ...(courierPhone ? { courierPhone } : {}), ...(stationPhone ? { stationPhone } : {}),
    ...(isReplaced ? { anomalyTypes: mergedAnomalies } : mergedAnomalies ? { anomalyTypes: mergedAnomalies } : {}),
    ...(effectiveShippingCostFen !== undefined ? { shippingCostFen: effectiveShippingCostFen } : {}),
    ...(trackingChanged ? { labelVerifiedAt: undefined } : {}),
    ...voidedTrackingNosPatch,
    ...pickupScheduledAtPatch,
    ...(targetStatus === "in_transit" || targetStatus === "signed" || isReplaced ? { reshipRequestedAt: undefined, reshipReason: undefined } : {}),
    ...(isReplaced ? { autoReshipCount: (ship!.autoReshipCount ?? 0) + 1 } : {}),
  };
  const changed = !ship || trackingNo !== ship.trackingNo || carrierCode !== ship.carrierCode || courierName !== ship.courierName ||
    courierPhone !== ship.courierPhone || stationPhone !== ship.stationPhone || (effectiveShippingCostFen !== undefined && ship.shippingCostFen !== effectiveShippingCostFen) ||
    !sameStringList(mergedAnomalies, ship.anomalyTypes);
  return { commonPatch, changed };
}

async function upsertOrAdvanceShipmentTx(
  tx: DbReadWrite, ship: ShipmentDoc | null, meta: ShipmentMetaInput,
  opts: { targetStatus?: "pickup_scheduled" | "in_transit" | "signed"; createIfMissing?: boolean; onlyFromStatus?: ShipmentDoc["status"]; patchIfAtTarget?: boolean; overwriteTracking?: boolean; pickedUpAt?: number; preservePickedUpAt?: boolean },
): Promise<{ ship: ShipmentDoc | null; moved: boolean }> {
  const { commonPatch, changed } = computeShipmentPatch(ship, meta, Boolean(opts.overwriteTracking), opts.targetStatus);
  if (!ship) {
    if (!opts.createIfMissing || !opts.targetStatus) return { ship: null, moved: false };
    const fresh: ShipmentDoc = { _id: meta.shipId, packageId: asPackageId(meta.packageId), fulfillMode: "douyin_online", ...commonPatch, ...(opts.pickedUpAt !== undefined ? { pickedUpAt: opts.pickedUpAt } : {}), pickupRetryCount: 0, status: opts.targetStatus, version: 1, updatedAt: meta.now };
    const ins = await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, fresh);
    if (!ins.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单创建并发冲突 (${meta.shipId})`);
    return { ship: fresh, moved: true };
  }
  if (opts.targetStatus && (!opts.onlyFromStatus || ship.status === opts.onlyFromStatus) && canTransition(SHIPMENT_STATUS_SPEC, ship.status, opts.targetStatus)) {
    const setPickedUp = opts.pickedUpAt !== undefined && (!opts.preservePickedUpAt || !ship.pickedUpAt);
    const updated = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, ship, opts.targetStatus, { ...commonPatch, ...(setPickedUp ? { pickedUpAt: opts.pickedUpAt } : {}) }, meta.now, `运单状态流转并发冲突 (${meta.shipId})`);
    return { ship: updated, moved: true };
  }
  if ((opts.targetStatus && !(opts.patchIfAtTarget && ship.status === opts.targetStatus)) || !changed) return { ship, moved: false };
  const patched = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, ship, commonPatch, meta.now, `运单元数据更新并发冲突 (${meta.shipId})`);
  return { ship: patched, moved: false };
}

function isLogisticsSyncNoOp(
  pkg: OrderPackageDoc, ship: ShipmentDoc | undefined,
  meta: Pick<ShipmentMetaInput, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "anomalyTypes" | "shippingCostFen">,
  pickedUpAtMs: number | undefined, signedAtMs: number | undefined,
): boolean {
  const hasRealPickup = Boolean(pickedUpAtMs || signedAtMs), st = pkg.status;
  if (st === "cancelled_full" || st === "cancelled_made") {
    if (!meta.trackingNo) return true;
    if (ship?.voidedTrackingNos?.includes(meta.trackingNo)) return true;
    if (ship && ship.trackingNo === meta.trackingNo && pkg.aftersaleState === "resolved" && (ship.status === "cancelled" || ship.status === "signed") && (!hasRealPickup || Boolean(ship.pickedUpAt))) return true;
    if (ship && ship.trackingNo === meta.trackingNo && !hasRealPickup && ship.status === "pickup_scheduled" && pkg.aftersaleState === "cancel_pickup_pending") return true;
    return false;
  }
  if (shouldSkipVoidedTrackOnActive(st, ship, meta.trackingNo, pickedUpAtMs)) return true;
  const isManualHoldPickup = st === "manual_hold" && hasRealPickup && ship?.status === "pickup_scheduled";
  if ((!isManualHoldPickup && st !== "ready_to_ship" && st !== "shipped" && st !== "signed") || (ship && (ship.status === "cancelled" || ship.status === "lost_or_damaged"))) return true;
  if (isManualHoldPickup) return false;
  if ((st === "shipped" && (pkg.aftersaleState === "cancel_pickup_pending" || pkg.aftersaleState === "pending_review")) || (st === "signed" && (pkg.aftersaleState === "cancel_pickup_pending" || pkg.aftersaleState === "pending_review" || pkg.aftersaleState === "in_transit_intercept"))) return false;
  if ((hasRealPickup && st === "ready_to_ship") || (signedAtMs && st === "shipped")) return false;
  if (meta.trackingNo && !hasRealPickup && st === "ready_to_ship") {
    if (!ship || ship.status === "ready_to_ship") return false;
    if (ship.status === "pickup_scheduled") return !computeShipmentPatch(ship, meta, true).changed;
  }
  return !ship || !computeShipmentPatch(ship, meta, false).changed;
}

export async function syncDouyinPackageLogistics(
  db: DbAdapter, pkgCache: Map<string, OrderPackageDoc>, packageId: string,
  row: Pick<DouyinLogisticsCsvRow, "trackingNo" | "carrierCode" | "courierName" | "courierPhone" | "stationPhone" | "pickedUpAtMs" | "signedAtMs" | "anomalyTypes" | "shippingCostFen">,
  now: number, counts: LogisticsUpdateCounts, shipCache?: Map<string, ShipmentDoc>,
  deferredWeaverStats?: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>,
): Promise<{ casConflict: boolean }> {
  if (hasCancelledLogisticsRowStatus(row)) return { casConflict: false };
  const cleanTracking = row.trackingNo?.trim() ? asTrackingNo(row.trackingNo) : undefined, cleanCarrier = row.carrierCode?.trim() || undefined;
  const cleanCourierName = row.courierName?.trim() || undefined, cleanCourierPhone = row.courierPhone?.trim() || undefined, cleanStationPhone = row.stationPhone?.trim() || undefined;
  const { pickedUpAtMs, signedAtMs } = row, hasRealPickup = Boolean(pickedUpAtMs || signedAtMs);
  const cleanCostFen = row.shippingCostFen !== undefined ? asNonNegativeFen(row.shippingCostFen) : undefined;
  const hasMeta = cleanCostFen !== undefined || Boolean(row.anomalyTypes?.length || cleanTracking || cleanCarrier || cleanCourierName || cleanCourierPhone || cleanStationPhone);
  if (!hasRealPickup && !hasMeta) return { casConflict: false };
  const sId = shipmentId(packageId);
  const meta: ShipmentMetaInput = { shipId: sId, packageId, trackingNo: cleanTracking, carrierCode: cleanCarrier, courierName: cleanCourierName, courierPhone: cleanCourierPhone, stationPhone: cleanStationPhone, anomalyTypes: row.anomalyTypes, shippingCostFen: cleanCostFen, now };
  const pkgHint = pkgCache.get(packageId);
  if (pkgHint) {
    if (shipCache !== undefined) { if (isLogisticsSyncNoOp(pkgHint, shipCache.get(sId), meta, pickedUpAtMs, signedAtMs)) return { casConflict: false }; }
    else {
      const st = pkgHint.status;
      const isCancelledWithTrack = (st === "cancelled_full" || st === "cancelled_made") && Boolean(cleanTracking);
      const canAdvance = ((st === "ready_to_ship" || st === "manual_hold") && (Boolean(cleanTracking) || hasRealPickup)) || (Boolean(signedAtMs) && st === "shipped");
      const needsAftersaleUpgrade = (st === "shipped" && (pkgHint.aftersaleState === "cancel_pickup_pending" || pkgHint.aftersaleState === "pending_review")) || (st === "signed" && (pkgHint.aftersaleState === "cancel_pickup_pending" || pkgHint.aftersaleState === "pending_review" || pkgHint.aftersaleState === "in_transit_intercept"));
      if (!isCancelledWithTrack && !canAdvance && !needsAftersaleUpgrade && !((st === "ready_to_ship" || st === "shipped" || st === "signed") && hasMeta)) return { casConflict: false };
    }
  }
  type SyncTxResult = {
    pickupScheduledMoved: boolean; shippedMoved: boolean; signedMoved: boolean;
    latestPkg: OrderPackageDoc | undefined; latestShip: ShipmentDoc | undefined;
    cancelledLiveTrackAlert: { trackingNo: string; pkgStatus: OrderPackageDoc["status"]; weaverId?: OrderPackageDoc["assignedWeaverId"]; phantomStockShortage?: number } | undefined;
  };
  let res: SyncTxResult | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await db.transaction(async (tx): Promise<SyncTxResult> => {
        const typedPkgId = asPackageId(packageId);
        let curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, typedPkgId);
        if (!curPkg) return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: undefined, latestShip: undefined, cancelledLiveTrackAlert: undefined };
        let curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, sId);
        if ((curPkg.status === "cancelled_full" || curPkg.status === "cancelled_made") && cleanTracking) {
          if (curShip?.voidedTrackingNos?.includes(cleanTracking)) {
            return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip, cancelledLiveTrackAlert: undefined };
          }
          if (curShip && curShip.trackingNo === cleanTracking && curPkg.aftersaleState === "resolved" && (curShip.status === "cancelled" || curShip.status === "signed") && (!hasRealPickup || Boolean(curShip.pickedUpAt))) {
            return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip, cancelledLiveTrackAlert: undefined };
          }
          const shipTarget: ShipmentDoc["status"] = signedAtMs ? "signed" : hasRealPickup ? "in_transit" : "pickup_scheduled";
          const pkgAftersale: NonNullable<OrderPackageDoc["aftersaleState"]> = signedAtMs ? "signed_return_pending" : hasRealPickup ? "in_transit_intercept" : "cancel_pickup_pending";
          const { commonPatch } = computeShipmentPatch(curShip, meta, true, shipTarget);
          if (!curShip) {
            const freshShip: ShipmentDoc = {
              _id: sId, packageId: typedPkgId, fulfillMode: "douyin_online", ...commonPatch,
              ...(hasRealPickup ? { pickedUpAt: pickedUpAtMs ?? signedAtMs ?? now } : {}),
              pickupRetryCount: 0, status: shipTarget, version: 1, updatedAt: now,
            };
            const ins = await tx.insert<ShipmentDoc>(COLLECTIONS.SHIPMENTS, freshShip);
            if (!ins.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, `取消包裹补建运单并发冲突 (${sId})`);
            curShip = freshShip;
          } else {
            const pickupMetaPatch = {
              ...commonPatch,
              ...(hasRealPickup ? { pickedUpAt: curShip.pickedUpAt ?? pickedUpAtMs ?? signedAtMs ?? now } : {}),
            };
            if (curShip.status === shipTarget) {
              curShip = await mustCasPatchDoc(tx, COLLECTIONS.SHIPMENTS, curShip, pickupMetaPatch, now, `取消包裹更新运单并发冲突 (${sId})`);
            } else if (canTransition(SHIPMENT_STATUS_SPEC, curShip.status, shipTarget)) {
              curShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, shipTarget, pickupMetaPatch, now, `取消包裹流转运单并发冲突 (${sId})`);
            } else if (curShip.status === "pickup_scheduled" && shipTarget === "signed") {
              const midShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "in_transit", pickupMetaPatch, now, `取消包裹流转运单并发冲突 (${sId})`);
              curShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, midShip, "signed", pickupMetaPatch, now, `取消包裹流转运单并发冲突 (${sId})`);
            } else {
              const shipConflict = await reconcileCancelledShipmentPickupTx(
                tx,
                curShip._id,
                (c) => c.version === curShip!.version && c.status === curShip!.status,
                shipTarget,
                () => pickupMetaPatch,
                now,
              );
              if (!shipConflict.updated || !shipConflict.doc) {
                throw new AppError(ERROR_CODES.CAS_CONFLICT, `取消包裹更新运单并发冲突 (${sId})`);
              }
              curShip = shipConflict.doc;
            }
          }
          let phantomStockShortage = 0;
          if (hasRealPickup && curPkg.status === "cancelled_made" && curPkg.assignedWeaverId) {
            const rev = await reverseCancelledPackageWeaverStock(tx, curPkg, now);
            phantomStockShortage = rev.shortageQty;
          }
          curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, {
            aftersaleState: pkgAftersale,
            aftersaleOrderIds: curPkg.aftersaleOrderIds?.length ? curPkg.aftersaleOrderIds : curPkg.externalOrderIds,
            aftersaleRequestedAt: curPkg.aftersaleRequestedAt ?? now,
            aftersaleNote: `已取消包裹收到抖店活跃运单 ${cleanTracking}，已置为待撤件/拦截告警，请立即处理`,
          }, now, `取消包裹更新告警状态并发冲突 (${packageId})`);
          return {
            pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip ?? undefined,
            cancelledLiveTrackAlert: { trackingNo: cleanTracking, pkgStatus: curPkg.status, weaverId: curPkg.assignedWeaverId, phantomStockShortage },
          };
        }
        if (shouldSkipVoidedTrackOnActive(curPkg.status, curShip ?? undefined, cleanTracking, pickedUpAtMs)) {
          return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip ?? undefined, cancelledLiveTrackAlert: undefined };
        }
        if (curShip && (curShip.status === "cancelled" || curShip.status === "lost_or_damaged")) {
          return { pickupScheduledMoved: false, shippedMoved: false, signedMoved: false, latestPkg: curPkg, latestShip: curShip, cancelledLiveTrackAlert: undefined };
        }
        let pickupScheduledMoved = false, shippedMoved = false, signedMoved = false;
        if (cleanTracking && !hasRealPickup && curPkg.status === "ready_to_ship") {
          const r = await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "pickup_scheduled", createIfMissing: true, onlyFromStatus: "ready_to_ship", patchIfAtTarget: true, overwriteTracking: true });
          curShip = r.ship; pickupScheduledMoved = r.moved;
        }
        if (hasRealPickup && (curPkg.status === "ready_to_ship" || (curPkg.status === "manual_hold" && curShip?.status === "pickup_scheduled"))) {
          const effectivePickupMs = pickedUpAtMs ?? signedAtMs ?? now;
          const shipAftersalePatch = escalateAftersaleOnLogisticsAdvance(curPkg, "shipped", "物流回导检测到快递已揽收，已自动升格为在途拦截");
          curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "shipped", { shippedAt: effectivePickupMs, ...shipAftersalePatch }, now, `包裹揽收流转并发冲突 (${packageId})`);
          shippedMoved = true;
          curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "in_transit", createIfMissing: true, overwriteTracking: true, pickedUpAt: effectivePickupMs })).ship;
          if (curPkg.assignedWeaverId) {
            const { yarnAccrualTotal } = sumPackageCraftAndYarn(curPkg);
            if (yarnAccrualTotal > 0) {
              await accrueYarnOnShippedTx(tx, {
                packageId: curPkg._id, weaverId: curPkg.assignedWeaverId,
                legalEntityId: curPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: curPkg.isReadyStockReuse, nowUtcMs: now,
              });
            }
          }
        }
        if (signedAtMs && curPkg.status === "shipped") {
          const signAftersalePatch = escalateAftersaleOnLogisticsAdvance(curPkg, "signed", "物流回导检测到包裹已签收，已自动升格为签收退货待处理");
          curPkg = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, "signed", { signedAt: signedAtMs, settleEligibleAt: signedAtMs + 7 * DAY_MS, ...signAftersalePatch }, now, `包裹签收流转并发冲突 (${packageId})`);
          signedMoved = true;
          if (curShip && curShip.status !== "signed") {
            const { commonPatch } = computeShipmentPatch(curShip, meta, true, "signed");
            curShip = await advanceShipmentToSignedTx(tx, curShip, now, {
              ...commonPatch,
              ...(pickedUpAtMs !== undefined && !curShip.pickedUpAt ? { pickedUpAt: pickedUpAtMs } : {}),
            });
          } else {
            curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { targetStatus: "signed", overwriteTracking: true, pickedUpAt: pickedUpAtMs, preservePickedUpAt: true })).ship;
          }
          if (curPkg.assignedWeaverId) {
            const { yarnAccrualTotal } = sumPackageCraftAndYarn(curPkg);
            if (yarnAccrualTotal > 0) {
              await accrueYarnOnShippedTx(tx, {
                packageId: curPkg._id, weaverId: curPkg.assignedWeaverId,
                legalEntityId: curPkg.legalEntityId, yarnPoolAccrualFen: yarnAccrualTotal, isReadyStockReuse: curPkg.isReadyStockReuse, nowUtcMs: now,
              });
            }
          }
          await markPackageOrdersFulfilledTx(tx, curPkg, now);
        }
        if (curPkg.status === "shipped" && (curPkg.aftersaleState === "cancel_pickup_pending" || curPkg.aftersaleState === "pending_review")) {
          curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, escalateAftersaleOnLogisticsAdvance(curPkg, "shipped", "物流回导检测到快递已揽收，已自动升格为在途拦截"), now, `包裹售后升格并发冲突 (${packageId})`);
        } else if (curPkg.status === "signed" && (curPkg.aftersaleState === "cancel_pickup_pending" || curPkg.aftersaleState === "pending_review" || curPkg.aftersaleState === "in_transit_intercept")) {
          curPkg = await mustCasPatchDoc(tx, COLLECTIONS.ORDER_PACKAGES, curPkg, escalateAftersaleOnLogisticsAdvance(curPkg, "signed", "物流回导检测到包裹已签收，已自动升格为签收退货待处理"), now, `包裹售后升格并发冲突 (${packageId})`);
        }
        if (!pickupScheduledMoved && !shippedMoved && !signedMoved && hasMeta && (curPkg.status === "ready_to_ship" || curPkg.status === "shipped" || curPkg.status === "signed")) {
          curShip = (await upsertOrAdvanceShipmentTx(tx, curShip, meta, { overwriteTracking: false })).ship;
        }
        return { pickupScheduledMoved, shippedMoved, signedMoved, latestPkg: curPkg, latestShip: curShip ?? undefined, cancelledLiveTrackAlert: undefined };
      });
      break;
    } catch (err: unknown) {
      if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT) {
        if (attempt < 3) continue;
        return { casConflict: true };
      }
      throw err;
    }
  }
  if (!res) return { casConflict: true };
  if (res.cancelledLiveTrackAlert) {
    const shortageHint = (res.cancelledLiveTrackAlert.phantomStockShortage ?? 0) > 0 ? `；原回库现货已部分被占用（缺口 ${res.cancelledLiveTrackAlert.phantomStockShortage} 件），请核销防超卖` : "";
    await ensureCriticalAlertTicket(db, {
      _id: `tkt_dy_cancelled_live_track_${packageId}_${res.cancelledLiveTrackAlert.trackingNo}`,
      userId: res.cancelledLiveTrackAlert.weaverId ?? "admin", role: "weaver", type: "after_sale", relatedId: packageId, nowUtcMs: now,
      content: `已取消包裹 ${packageId}（状态 ${res.cancelledLiveTrackAlert.pkgStatus}）收到抖店活跃运单 ${res.cancelledLiveTrackAlert.trackingNo}，已置为待撤件/拦截告警，请立即处理并提醒织女勿交快递员${shortageHint}`,
    });
  }
  if (res.shippedMoved && res.latestPkg) {
    const stat = { pkg: res.latestPkg, shippedAtMs: now, ...(cleanCarrier ? { resetCarrier: cleanCarrier } : {}) };
    if (deferredWeaverStats) deferredWeaverStats.push(stat); else await applyShippedWeaverStatsBatch(db, [stat]);
  }
  if (res.latestPkg) pkgCache.set(packageId, res.latestPkg);
  if (res.latestShip && shipCache) shipCache.set(sId, res.latestShip);
  if (res.pickupScheduledMoved) counts.pickupScheduledUpdated++;
  if (res.shippedMoved) counts.shippedUpdated++;
  if (res.signedMoved) counts.signedUpdated++;
  return { casConflict: false };
}

export function deduplicateDouyinLogisticsRows(rows: readonly DouyinLogisticsCsvRow[]): { rows: DouyinLogisticsCsvRow[]; mergedDuplicatesCount: number } {
  const byKey = new Map<string, DouyinLogisticsCsvRow>();
  let mergedDuplicatesCount = 0;
  for (const raw of rows) {
    const extId = safeTrimStr(raw.externalOrderId), parentExtId = safeTrimStr(raw.parentExternalOrderId), track = safeTrimStr(raw.trackingNo), key = `${extId}::${track}`, ex = byKey.get(key);
    const carrier = safeTrimStr(raw.carrierCode), courierName = safeTrimStr(raw.courierName), courierPhone = safeTrimStr(raw.courierPhone), stationPhone = safeTrimStr(raw.stationPhone);
    if (!ex) {
      byKey.set(key, {
        externalOrderId: extId, ...(parentExtId ? { parentExternalOrderId: parentExtId } : {}), ...(track ? { trackingNo: track } : {}), ...(carrier ? { carrierCode: carrier } : {}),
        ...(courierName ? { courierName } : {}), ...(courierPhone ? { courierPhone } : {}), ...(stationPhone ? { stationPhone } : {}),
        ...(raw.pickedUpAtMs !== undefined ? { pickedUpAtMs: raw.pickedUpAtMs } : {}), ...(raw.signedAtMs !== undefined ? { signedAtMs: raw.signedAtMs } : {}),
        ...(raw.anomalyTypes?.length ? { anomalyTypes: mergeAnomalyTypes(undefined, raw.anomalyTypes) } : {}),
        ...(raw.shippingCostFen !== undefined ? { shippingCostFen: raw.shippingCostFen } : {}),
      });
      continue;
    }
    mergedDuplicatesCount++;
    if (!ex.parentExternalOrderId && parentExtId) ex.parentExternalOrderId = parentExtId;
    ex.carrierCode = ex.carrierCode || carrier || undefined; ex.courierName = ex.courierName || courierName || undefined;
    ex.courierPhone = ex.courierPhone || courierPhone || undefined; ex.stationPhone = ex.stationPhone || stationPhone || undefined;
    if (raw.pickedUpAtMs !== undefined) ex.pickedUpAtMs = ex.pickedUpAtMs !== undefined ? Math.min(ex.pickedUpAtMs, raw.pickedUpAtMs) : raw.pickedUpAtMs;
    if (raw.signedAtMs !== undefined) ex.signedAtMs = ex.signedAtMs !== undefined ? Math.max(ex.signedAtMs, raw.signedAtMs) : raw.signedAtMs;
    const merged = mergeAnomalyTypes(ex.anomalyTypes, raw.anomalyTypes); if (merged) ex.anomalyTypes = merged;
    if (raw.shippingCostFen !== undefined) ex.shippingCostFen = ex.shippingCostFen !== undefined ? Math.max(ex.shippingCostFen, raw.shippingCostFen) : raw.shippingCostFen;
  }
  return { rows: [...byKey.values()], mergedDuplicatesCount };
}

export async function importDouyinLogisticsCsv(
  db: DbAdapter, params: { rows: readonly DouyinLogisticsCsvRow[]; nowUtcMs?: number },
): Promise<{ pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number; mergedDuplicatesCount: number; notFoundIds: string[]; casConflictIds: string[]; casConflictExternalOrderIds: string[] }> {
  assertBatchArray(params.rows, "物流回导表 rows", "物流回导");
  const now = params.nowUtcMs ?? Date.now(), blockingErrors: string[] = [];
  for (let i = 0; i < params.rows.length; i++) {
    const r = params.rows[i], label = `物流回导表第 ${i + 1} 行`;
    if (!isPlainRowObject(r)) { blockingErrors.push(`${label}格式非法`); continue; }
    if (isCorruptedExcelOrderId(safeTrimStr(r.externalOrderId))) blockingErrors.push(`${label}订单号疑似科学计数法或为空：${String(r.externalOrderId ?? "")}`);
    const parentId = safeTrimStr(r.parentExternalOrderId);
    if (parentId && isCorruptedExcelOrderId(parentId)) blockingErrors.push(`${label}主订单号疑似科学计数法或截断：${String(r.parentExternalOrderId ?? "")}`);
    validateLogisticsTimestamps(r, label, blockingErrors, false);
    if (r.shippingCostFen !== undefined && (typeof r.shippingCostFen !== "number" || !Number.isSafeInteger(r.shippingCostFen) || r.shippingCostFen < 0)) {
      blockingErrors.push(`${label}运费金额非法：${String(r.shippingCostFen)}`);
    }
  }
  if (blockingErrors.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, blockingErrors.join("；"), { errors: blockingErrors });
  const activeRows = params.rows.filter((r) => !hasCancelledLogisticsRowStatus(r));
  if (activeRows.length === 0) return { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0, mergedDuplicatesCount: 0, notFoundIds: [], casConflictIds: [], casConflictExternalOrderIds: [] };
  const { rows: dedupedRows, mergedDuplicatesCount } = deduplicateDouyinLogisticsRows(activeRows);
  const lookupIds = dedupedRows.flatMap((r) => (r.parentExternalOrderId ? [r.externalOrderId, r.parentExternalOrderId] : [r.externalOrderId]));
  const resolvedIdxMap = await resolveDouyinExternalOrderIndices(db, lookupIds);
  const allTargetPkgIds = [...new Set([...resolvedIdxMap.values()].flat().map((idx) => idx.packageId).filter(Boolean))];
  const [pkgCache, shipCache] = await Promise.all([
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, allTargetPkgIds),
    getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, allTargetPkgIds.map((pid) => shipmentId(pid))),
  ]);
  const counts: LogisticsUpdateCounts = { pickupScheduledUpdated: 0, shippedUpdated: 0, signedUpdated: 0 }, notFoundIds: string[] = [], casConflictIds: string[] = [], casConflictExternalOrderIds: string[] = [], rowsByPkgId = new Map<string, DouyinLogisticsCsvRow[]>();
  for (const r of dedupedRows) {
    const directMatches = resolvedIdxMap.get(r.externalOrderId) ?? [];
    const matchedIndices = directMatches.length > 0 ? directMatches : (r.parentExternalOrderId ? (resolvedIdxMap.get(r.parentExternalOrderId) ?? []) : []);
    const targetPkgIds = [...new Set(matchedIndices.map((idx) => idx.packageId).filter((pid) => pkgCache.has(pid)))];
    if (targetPkgIds.length === 0) { notFoundIds.push(r.externalOrderId); continue; }
    for (const pid of targetPkgIds) pushToMapList(rowsByPkgId, pid, r);
  }
  const deferredWeaverStats: Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }> = [];
  await runBounded([...rowsByPkgId.entries()], 16, async ([pid, pkgRows]) => {
    for (const r of pkgRows) {
      const outcome = await syncDouyinPackageLogistics(db, pkgCache, pid, r, now, counts, shipCache, deferredWeaverStats);
      if (outcome.casConflict) {
        if (!casConflictIds.includes(pid)) casConflictIds.push(pid);
        if (r.externalOrderId && !casConflictExternalOrderIds.includes(r.externalOrderId)) casConflictExternalOrderIds.push(r.externalOrderId);
      }
    }
  });
  if (deferredWeaverStats.length > 0) await applyShippedWeaverStatsBatch(db, deferredWeaverStats);
  return { ...counts, mergedDuplicatesCount, notFoundIds, casConflictIds, casConflictExternalOrderIds };
}

import {
  CARRIER_AUTO_BLOCK_THRESHOLD, COLLECTIONS, AppError, ERROR_CODES, asPackageId, asTrackingNo,
  type OrderPackageDoc, type ShipmentDoc, type UserDoc,
} from "@wxtz/shared";
import { findFirst, type DbAdapter } from "../../kit/db.ts";
import { shipmentId } from "../../kit/ids.ts";
import { hasActiveAftersaleFreeze } from "../../kit/orderLifecycle.ts";
import { mustTransitionDoc } from "../../kit/transition.ts";
import { safeTrimStr } from "./shared.ts";

export async function recordAutoReshipOutcome(
  db: DbAdapter,
  params: { packageId: string; failedCarrierCode?: string; newTrackingNo: string; newCarrierCode?: string; courierName?: string; courierPhone?: string; stationPhone?: string; nowUtcMs?: number },
): Promise<{ shipment: ShipmentDoc; carrierAutoBlocked?: string }> {
  const now = params.nowUtcMs ?? Date.now(), cleanTrackRaw = safeTrimStr(params.newTrackingNo);
  if (cleanTrackRaw.length < 6) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "新运单号格式非法");
  const cleanTrack = asTrackingNo(cleanTrackRaw);
  const failedCarrier = safeTrimStr(params.failedCarrierCode) || undefined, nextCarrier = safeTrimStr(params.newCarrierCode) || undefined;
  const pkgId = asPackageId(params.packageId);
  const [pkg, ship] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId), db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId))]);
  if (!pkg || !ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应包裹或运单");
  if (hasActiveAftersaleFreeze(pkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该包裹存在进行中的售后或退单，禁止自动换发新快递");
  if (pkg.status !== "ready_to_ship") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许自动换发新快递`);
  if (ship.status === "pickup_scheduled" && ship.trackingNo === cleanTrack) {
    return { shipment: ship };
  }
  const { shipment: updatedShip, transitioned } = await db.transaction(async (tx) => {
    const [freshPkg, freshShip] = await Promise.all([
      tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id),
      tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id),
    ]);
    if (!freshPkg || freshPkg.status !== "ready_to_ship" || hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "包裹状态已变更或存在进行中售后，禁止自动换发新快递");
    if (!freshShip) throw new AppError(ERROR_CODES.NOT_FOUND, "运单不存在");
    if (freshShip.status === "pickup_scheduled" && freshShip.trackingNo === cleanTrack) {
      return { shipment: freshShip, transitioned: false };
    }
    const reshipPatch = {
      trackingNo: cleanTrack, carrierCode: nextCarrier ?? freshShip.carrierCode, courierName: safeTrimStr(params.courierName) || undefined,
      courierPhone: safeTrimStr(params.courierPhone) || undefined, stationPhone: safeTrimStr(params.stationPhone) || undefined,
      labelVerifiedAt: undefined, anomalyTypes: undefined, pickupScheduledAt: now,
      ...(freshShip.trackingNo && freshShip.trackingNo !== cleanTrack ? { voidedTrackingNos: [...new Set([...(freshShip.voidedTrackingNos ?? []), freshShip.trackingNo])] } : {}),
      expectedPickupText: params.courierName ? `已换发${nextCarrier || "快递"}，预计今日上门（${params.courierName}）` : "已自动换发另一家快递，预计今日上门取件",
      excludedCarriers: [...new Set([...(freshShip.excludedCarriers ?? []), ...(failedCarrier ? [failedCarrier] : [])])],
      autoReshipCount: (freshShip.autoReshipCount ?? 0) + 1, reshipRequestedAt: undefined, reshipReason: undefined,
    };
    const baseShip = freshShip.status === "pickup_scheduled" ? await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, "ready_to_ship", undefined, now, "更新换发运单发生并发冲突") : freshShip;
    return { shipment: await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, baseShip, "pickup_scheduled", reshipPatch, now, "更新换发运单发生并发冲突"), transitioned: true };
  });
  let carrierAutoBlocked: string | undefined;
  if (transitioned && failedCarrier && pkg.assignedWeaverId) {
    const updUser = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => {
      const nextCount = (u.carrierNoShowCounts?.[failedCarrier] ?? 0) + 1, prevBlocked = u.blockedCarriers ?? [];
      const shouldBlock = nextCount >= CARRIER_AUTO_BLOCK_THRESHOLD && !prevBlocked.includes(failedCarrier);
      if (shouldBlock) carrierAutoBlocked = failedCarrier;
      return { ...u, carrierNoShowCounts: { ...(u.carrierNoShowCounts ?? {}), [failedCarrier]: nextCount }, ...(shouldBlock ? { blockedCarriers: [...prevBlocked, failedCarrier] } : {}), updatedAt: now };
    });
    if (!updUser.updated) carrierAutoBlocked = undefined;
  }
  return { shipment: updatedShip, ...(carrierAutoBlocked ? { carrierAutoBlocked } : {}) };
}

export async function recordAutoReshipCancelOnly(
  db: DbAdapter,
  params: { packageId: string; failedCarrierCode?: string; expectedTrackingNo?: string; reason?: string; nowUtcMs?: number },
): Promise<{ shipment: ShipmentDoc; carrierAutoBlocked?: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const failedCarrier = safeTrimStr(params.failedCarrierCode) || undefined;
  const expectedTrackingNo = safeTrimStr(params.expectedTrackingNo) || undefined;
  const pkgId = asPackageId(params.packageId);
  const [pkg, ship] = await Promise.all([db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId), db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkgId))]);
  if (!pkg || !ship) throw new AppError(ERROR_CODES.NOT_FOUND, "未找到对应包裹或运单");
  if (pkg.status !== "ready_to_ship" && pkg.status !== "manual_hold") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前包裹状态 ${pkg.status} 不允许释放已撤件运单`);
  const { shipment: updatedShip, transitioned, effectiveFailedCarrier } = await db.transaction(async (tx) => {
    const freshShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship._id);
    if (!freshShip) throw new AppError(ERROR_CODES.NOT_FOUND, "运单不存在");
    if (expectedTrackingNo && safeTrimStr(freshShip.trackingNo) !== expectedTrackingNo) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `当前绑定运单 ${freshShip.trackingNo ?? "空"} 与待释放原运单 ${expectedTrackingNo} 不一致，禁止释放新运单`);
    }
    if (freshShip.status === "ready_to_ship" && !freshShip.trackingNo) return { shipment: freshShip, transitioned: false, effectiveFailedCarrier: failedCarrier };
    if (freshShip.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `运单当前状态 ${freshShip.status} 不可释放为待重发`);
    const effCarrier = failedCarrier ?? freshShip.carrierCode;
    const resetPatch = {
      trackingNo: undefined, carrierCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
      labelVerifiedAt: undefined, anomalyTypes: undefined, pickupScheduledAt: undefined, reshipRequestedAt: undefined, reshipReason: undefined,
      ...(freshShip.trackingNo ? { voidedTrackingNos: [...new Set([...(freshShip.voidedTrackingNos ?? []), freshShip.trackingNo])] } : {}),
      expectedPickupText: safeTrimStr(params.reason) || "原快递已取消，等待重新安排上门取件",
      excludedCarriers: [...new Set([...(freshShip.excludedCarriers ?? []), ...(effCarrier ? [effCarrier] : [])])],
      autoReshipCount: (freshShip.autoReshipCount ?? 0) + 1,
    };
    return { shipment: await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, freshShip, "ready_to_ship", resetPatch, now, "释放换发运单发生并发冲突"), transitioned: true, effectiveFailedCarrier: effCarrier };
  });
  let carrierAutoBlocked: string | undefined;
  if (transitioned && effectiveFailedCarrier && pkg.assignedWeaverId) {
    const updUser = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => {
      const nextCount = (u.carrierNoShowCounts?.[effectiveFailedCarrier] ?? 0) + 1, prevBlocked = u.blockedCarriers ?? [];
      const shouldBlock = nextCount >= CARRIER_AUTO_BLOCK_THRESHOLD && !prevBlocked.includes(effectiveFailedCarrier);
      if (shouldBlock) carrierAutoBlocked = effectiveFailedCarrier;
      return { ...u, carrierNoShowCounts: { ...(u.carrierNoShowCounts ?? {}), [effectiveFailedCarrier]: nextCount }, ...(shouldBlock ? { blockedCarriers: [...prevBlocked, effectiveFailedCarrier] } : {}), updatedAt: now };
    });
    if (!updUser.updated) carrierAutoBlocked = undefined;
  }
  return { shipment: updatedShip, ...(carrierAutoBlocked ? { carrierAutoBlocked } : {}) };
}

export async function resetCancelledDouyinPickup(
  db: DbAdapter,
  params: { packageId?: string; trackingNo?: string; reason?: string; nowUtcMs?: number },
): Promise<{ reset: boolean; alreadyReset: boolean; packageId: string; voidedTrackingNo?: string; shipment: ShipmentDoc }> {
  const now = params.nowUtcMs ?? Date.now();
  const reqPkgId = safeTrimStr(params.packageId), reqTrack = safeTrimStr(params.trackingNo);
  if (!reqPkgId && !reqTrack) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "请提供 packageId 或 trackingNo");
  let ship: ShipmentDoc | null = reqPkgId ? await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(reqPkgId)) : null;
  if (!ship && reqTrack) {
    ship = await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { trackingNo: reqTrack });
    if (!ship) ship = await findFirst<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, { voidedTrackingNos: reqTrack });
  }
  const targetPkgId = reqPkgId || ship?.packageId || "";
  if (!targetPkgId) throw new AppError(ERROR_CODES.NOT_FOUND, `未找到对应运单或包裹（${reqTrack || reqPkgId}）`);
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(targetPkgId));
  if (!pkg) throw new AppError(ERROR_CODES.NOT_FOUND, `包裹不存在 (${targetPkgId})`);
  if (pkg.channel !== "douyin_online") throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "仅支持抖店在线寄件包裹重置已取消运单");
  if (!ship) ship = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, shipmentId(pkg._id));
  if (!ship) throw new AppError(ERROR_CODES.NOT_FOUND, `运单不存在 (${pkg._id})`);
  if (ship.status === "ready_to_ship" && !ship.trackingNo) {
    return { reset: false, alreadyReset: true, packageId: pkg._id, ...(reqTrack ? { voidedTrackingNo: reqTrack } : {}), shipment: ship };
  }
  if ((pkg.status !== "ready_to_ship" && pkg.status !== "manual_hold") || ship.status !== "pickup_scheduled") {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `当前状态不可重置待重发（包裹 ${pkg.status} / 运单 ${ship.status}）`);
  }
  if (reqTrack && ship.trackingNo && ship.trackingNo !== reqTrack) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `当前绑定运单 ${ship.trackingNo} 与待重置运单 ${reqTrack} 不一致`);
  }
  const updated = await db.transaction(async (tx) => {
    const curShip = await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, ship!._id);
    if (!curShip) throw new AppError(ERROR_CODES.NOT_FOUND, `运单不存在 (${ship!._id})`);
    if (curShip.status === "ready_to_ship" && !curShip.trackingNo) return { reset: false, ship: curShip, voidedTrack: reqTrack || undefined };
    if (curShip.status !== "pickup_scheduled") throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单状态已变更为 ${curShip.status}`);
    if (reqTrack && curShip.trackingNo && curShip.trackingNo !== reqTrack) throw new AppError(ERROR_CODES.CAS_CONFLICT, `运单号已更新为 ${curShip.trackingNo}`);
    const txVoidedTrack = curShip.trackingNo?.trim() || reqTrack || undefined;
    const txNextVoided = txVoidedTrack ? [...new Set([...(curShip.voidedTrackingNos ?? []), txVoidedTrack])] : curShip.voidedTrackingNos;
    const moved = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "ready_to_ship", {
      trackingNo: undefined,
      carrierCode: undefined,
      courierName: undefined,
      courierPhone: undefined,
      stationPhone: undefined,
      anomalyTypes: undefined,
      expectedPickupText: undefined,
      pickupScheduledAt: undefined,
      labelVerifiedAt: undefined,
      reshipRequestedAt: undefined,
      reshipReason: undefined,
      ...(txNextVoided ? { voidedTrackingNos: txNextVoided } : {}),
    }, now);
    return { reset: true, ship: moved, voidedTrack: txVoidedTrack };
  });
  return { reset: updated.reset, alreadyReset: !updated.reset, packageId: pkg._id, ...(updated.voidedTrack ? { voidedTrackingNo: updated.voidedTrack } : {}), shipment: updated.ship };
}

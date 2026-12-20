import {
  COLLECTIONS, AppError, ERROR_CODES, asPackageId, asTrackingNo, classifyGatewayError,
  type AddressDoc, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, type UserDoc,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { shipmentId } from "../../kit/ids.ts";
import { casPatchDoc, hasActiveAftersaleFreeze, mustCasPatchDoc } from "../../kit/orderLifecycle.ts";
import { recordDeadLetter } from "../../kit/resilience.ts";
import { mustTransitionDoc, transitionDoc } from "../../kit/transition.ts";
import type { LogisticsPort } from "../../ports/index.ts";
import { CLEAR_PICKUP_TASK_PATCH, mergeCarrierCode } from "./sharedHelpers.ts";

const PICKUP_SCHEDULING_LOCK_TTL_MS = 60_000;
const MAX_AMBIGUOUS_PICKUP_RETRIES = 5;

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

export async function cancelShipmentAndEscalateManualHold(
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
    hints?.pkg ? Promise.resolve(hints.pkg) : db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(packageId)),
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
        pickupCode: gw.pickupCode, carrierCode: mergeCarrierCode(gw.carrierCode, lockedShip.carrierCode), trackingNo: gw.trackingNo?.trim() ? asTrackingNo(gw.trackingNo) : lockedShip.trackingNo,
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

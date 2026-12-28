import {
  COLLECTIONS, AppError, ERROR_CODES, asPackageId, asTrackingNo, okOutcome, outcomeFromGatewayError, readErrorMessage,
  type AddressDoc, type OrderDoc, type OrderPackageDoc, type Outcome, type ShipmentDoc, type UserDoc,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "../../kit/address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { shipmentId } from "../../kit/ids.ts";
import { casPatchDoc, formatPickupThirdOrderId, getPickupGeneration, hasActiveAftersaleFreeze, voidedTrackingPatch } from "../../kit/orderLifecycle.ts";
import { consumeOutboundBlastBudget, recordDeadLetter } from "../../kit/resilience.ts";
import { mustTransitionDoc, transitionDoc } from "../../kit/transition.ts";
import type { LogisticsPort } from "../../ports/index.ts";
import { CLEAR_PICKUP_TASK_PATCH, mergeCarrierCode } from "./sharedHelpers.ts";

const PICKUP_SCHEDULING_LOCK_TTL_MS = 60_000;
const MAX_AMBIGUOUS_PICKUP_RETRIES = 5;
const isMpKuaidiPickup = (pkg: Pick<OrderPackageDoc, "channel">, ship: Pick<ShipmentDoc, "fulfillMode">): boolean =>
  pkg.channel === "mp_wechat" && ship.fulfillMode === "kuaidi100_pickup";

async function emitPickupCriticalAlert(
  db: DbAdapter,
  p: { pkg: OrderPackageDoc; key: string; scene: string; content: string; payload: Record<string, unknown>; nowUtcMs: number },
): Promise<void> {
  await ensureIdempotentAlertTicket(db, {
    _id: `tkt_${p.key}`, userId: p.pkg.assignedWeaverId ?? p.pkg.buyerUserId ?? "admin",
    role: p.pkg.assignedWeaverId ? "weaver" : "buyer", type: "order_issue", relatedId: p.pkg._id,
    nowUtcMs: p.nowUtcMs, alertSeverity: "critical", content: p.content,
  });
  await emitAdminSystemAlert(db, { alertId: `alert_${p.key}`, scene: p.scene, nowUtcMs: p.nowUtcMs, payload: p.payload });
}

export async function cancelShipmentAndEscalateManualHold(
  db: DbAdapter,
  p: {
    ship: ShipmentDoc; pkg: OrderPackageDoc; expectedShipStatus: "ready_to_ship" | "pickup_scheduled";
    nextRetry: number | ((cur: ShipmentDoc) => number); extraShipPatch?: Partial<Omit<ShipmentDoc, "_id" | "status" | "version">>;
    requireShipMoved?: boolean; useExactShipVersion?: boolean; reason?: string; now: number;
  },
) {
  if (!isMpKuaidiPickup(p.pkg, p.ship)) return { latestShip: p.ship, latestPkg: p.pkg, movedHold: false };
  let res: { latestShip: ShipmentDoc; latestPkg: OrderPackageDoc; movedHold: boolean } | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      res = await db.transaction(async (tx) => {
        let curShip = (await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, p.ship._id)) ?? p.ship;
        let curPkg = (await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id)) ?? p.pkg, shipMoved = false, movedHold = false;
        if (!isMpKuaidiPickup(curPkg, curShip) || (p.useExactShipVersion && curShip.version !== p.ship.version)) return { latestShip: curShip, latestPkg: curPkg, movedHold: false };
        if (curShip.status === p.expectedShipStatus) {
          curShip = await mustTransitionDoc(tx, COLLECTIONS.SHIPMENTS, curShip, "cancelled", { pickupRetryCount: typeof p.nextRetry === "function" ? p.nextRetry(curShip) : p.nextRetry, ...CLEAR_PICKUP_TASK_PATCH, ...voidedTrackingPatch(curShip), ...p.extraShipPatch }, p.now, "取消运单并转人工挂起并发冲突");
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
      if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue;
      throw err;
    }
  }
  if (!res) {
    const [latestShip, latestPkg] = await Promise.all([db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, p.ship._id), db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, p.pkg._id)]);
    res = { latestShip: latestShip ?? p.ship, latestPkg: latestPkg ?? p.pkg, movedHold: false };
  }
  if (res.movedHold) {
    const why = p.reason?.trim() || "小程序预约上门取件连续失败，已自动转人工挂起（manual_hold）";
    await emitPickupCriticalAlert(db, {
      pkg: p.pkg, key: `mp_pickup_hold_${p.pkg._id}`,
      scene: "mp_pickup_manual_hold", nowUtcMs: p.now,
      content: `包裹 ${p.pkg._id} 自动预约快递失败转人工处理（manual_hold）：${why}`,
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
  if (!pkg || !ship || !isMpKuaidiPickup(pkg, ship) || pkg.status !== "ready_to_ship" || ship.status !== "ready_to_ship" || hasActiveAftersaleFreeze(pkg)) return { scheduled: false };
  let [senderAddr, receiverAddr] = await Promise.all([
    ship.senderAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.senderAddrId) : Promise.resolve(null),
    ship.receiverAddrId ? db.get<AddressDoc>(COLLECTIONS.ADDRESSES, ship.receiverAddrId) : Promise.resolve(null),
  ]);
  if (!senderAddr && pkg.assignedWeaverId) senderAddr = await resolveDefaultWeaverSendAddress(db, { _id: pkg.assignedWeaverId, defaultSendAddrId: (await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId))?.defaultSendAddrId });
  if (!receiverAddr && pkg.orderIds[0]) { const rId = (await db.get<OrderDoc>(COLLECTIONS.ORDERS, pkg.orderIds[0]))?.receiverAddrId; if (rId) receiverAddr = await db.get<AddressDoc>(COLLECTIONS.ADDRESSES, rId); }
  const failRes = (retries: number, movedToManualHold = false) => ({ scheduled: false, retries, movedToManualHold });
  if (!senderAddr || !receiverAddr) {
    const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
      ship, pkg, expectedShipStatus: "ready_to_ship", nextRetry: (s) => Math.max(3, s.pickupRetryCount), requireShipMoved: true,
      reason: !senderAddr ? "缺少织女默认发件地址" : "缺少买家收件地址", now: nowUtcMs,
    });
    return failRes(3, movedHold);
  }
  const lockUpd = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, ship, { pickupSchedulingLockAt: nowUtcMs }, nowUtcMs, (cur) => cur.status === "ready_to_ship" && (cur.pickupSchedulingLockAt === undefined || nowUtcMs - cur.pickupSchedulingLockAt >= PICKUP_SCHEDULING_LOCK_TTL_MS));
  if (!lockUpd.updated || !lockUpd.doc) return failRes(ship.pickupRetryCount);
  const lockedShip = lockUpd.doc;
  const toPortAddr = ({ contactName, contactPhone, province, city, district, detail }: AddressDoc) => ({ contactName, contactPhone, province, city, district, detail });
  const thirdOrderId = formatPickupThirdOrderId(pkg._id, getPickupGeneration(lockedShip));
  try {
    await consumeOutboundBlastBudget(db, { channel: "kuaidi100_pickup_auto", dedupKey: thirdOrderId, nowUtcMs });
  } catch (blastErr: unknown) {
    const unlockOnBlast = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, lockedShip, { pickupSchedulingLockAt: undefined }, nowUtcMs);
    if (!unlockOnBlast.updated) console.warn("[pickupOps] unlockOnBlast: concurrent change");
    throw blastErr;
  }
  let outcome: Outcome<Awaited<ReturnType<LogisticsPort["scheduleDoorstepPickup"]>>>;
  try {
    outcome = okOutcome(await logisticsPort.scheduleDoorstepPickup({ packageId: pkg._id, thirdOrderId, sender: toPortAddr(senderAddr), receiver: toPortAddr(receiverAddr), pickupWindow: lockedShip.pickupWindow, privacyWaybill: true, billingMode: "platform_prepaid" }));
  } catch (err: unknown) {
    outcome = outcomeFromGatewayError(err);
  }
  if (outcome.status !== "ok") {
    const isCircuitOpen = outcome.status === "failed" && outcome.retryable;
    const isDefinitiveFail = outcome.status === "failed" && !outcome.retryable;
    const prevAmbiguous = lockedShip.pickupAmbiguousRetryCount ?? 0;
    const nextRetry = isDefinitiveFail && !hints?.skipRetryIncrementOnError && prevAmbiguous === 0 ? lockedShip.pickupRetryCount + 1 : lockedShip.pickupRetryCount;
    const nextAmbiguous = outcome.status === "unknown" ? prevAmbiguous + 1 : prevAmbiguous;
    const holdReason = isCircuitOpen ? undefined
      : isDefinitiveFail && prevAmbiguous > 0
        ? `此前存在 ${prevAmbiguous} 次超时/模糊约件尝试，重试返回业务拒绝（${outcome.reason}），疑似原约件已生效，禁止换单重约，已转人工核实防双单`
        : nextAmbiguous >= MAX_AMBIGUOUS_PICKUP_RETRIES
          ? `快递100接口连续 ${nextAmbiguous} 次网络超时/模糊失败（${outcome.reason}）`
          : nextRetry > 2
            ? `快递100接口连续失败 ${nextRetry} 次（${outcome.reason}）`
            : undefined;
    if (holdReason) {
      const { movedHold } = await cancelShipmentAndEscalateManualHold(db, {
        ship: lockedShip, pkg, expectedShipStatus: "ready_to_ship", nextRetry, extraShipPatch: { pickupAmbiguousRetryCount: nextAmbiguous },
        requireShipMoved: true, useExactShipVersion: true, reason: holdReason, now: nowUtcMs,
      });
      return failRes(nextRetry, movedHold);
    }
    const unlockUpd = await casPatchDoc(db, COLLECTIONS.SHIPMENTS, lockedShip, { pickupRetryCount: nextRetry, pickupAmbiguousRetryCount: nextAmbiguous, pickupSchedulingLockAt: undefined }, nowUtcMs);
    if (!unlockUpd.updated) console.warn("[pickupOps] unlockOnErr: concurrent change");
    return failRes(nextRetry);
  }
  const gw = outcome.value;
  const { taskId, orderId } = gw;
  const gwRes = (scheduled: boolean) => ({ scheduled, ...gw, retries: lockedShip.pickupRetryCount, movedToManualHold: false });
  const isCommitted = (s: ShipmentDoc | null | undefined) => Boolean(s && s.status !== "cancelled" && s.kuaidi100TaskId === taskId);
  const runBestEffort = async <T>(tag: string, fn: () => Promise<T>): Promise<T | null> => {
    try { return await fn(); }
    catch (err: unknown) { console.warn(`[pickupOps] ${tag}:`, readErrorMessage(err, String(err))); return null; }
  };
  const cleanupUncommittedPickup = async (reason: string): Promise<void> => {
    let cancelled = false;
    try { await logisticsPort.cancelPickup(taskId, reason, orderId, "platform_prepaid"); cancelled = true; }
    catch (cancelErr: unknown) {
      const errorMessage = readErrorMessage(cancelErr, String(cancelErr));
      await runBestEffort("orphanAlertFailed", async () => {
        await recordDeadLetter(db, { service: "kuaidi100", operation: "cancel_orphan_pickup", targetId: taskId, errorMessage, payload: { packageId: pkg._id, orderId, reason }, nowUtcMs });
        await emitPickupCriticalAlert(db, {
          pkg, key: `kd100_orphan_cancel_${pkg._id}_${taskId}`,
          scene: "kuaidi100_orphan_cancel_failed", nowUtcMs,
          content: `包裹 ${pkg._id} 快递100孤儿预约单（任务 ${taskId}，原因 ${reason}）自动取消失败：${errorMessage}，请人工取消以防快递员误揽收`,
          payload: { packageId: pkg._id, taskId, orderId, reason, error: errorMessage },
        });
      });
    }
    await runBestEffort("cleanupAfterOrphan", async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const latest = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, lockedShip._id);
        if (!latest || latest.status !== "ready_to_ship") return;
        const patch: Partial<Omit<ShipmentDoc, "_id" | "status" | "version">> = {
          ...(latest.pickupSchedulingLockAt === nowUtcMs ? { pickupSchedulingLockAt: undefined } : {}),
          ...(!cancelled ? { pickupAmbiguousRetryCount: (latest.pickupAmbiguousRetryCount ?? 0) + 1 } : {}),
        };
        if (Object.keys(patch).length === 0) return;
        if ((await casPatchDoc(db, COLLECTIONS.SHIPMENTS, latest, patch, nowUtcMs)).updated) return;
      }
      console.warn("[pickupOps] cleanupAfterOrphan: cas exhausted");
    });
  };
  let tr: { moved: boolean; doc: ShipmentDoc | null; blockedByAftersale?: boolean };
  try {
    tr = await db.transaction(async (tx) => {
      const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!freshPkg || !isMpKuaidiPickup(freshPkg, lockedShip) || hasActiveAftersaleFreeze(freshPkg)) {
        return { moved: false, doc: await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, lockedShip._id), blockedByAftersale: true };
      }
      if (freshPkg.status !== "ready_to_ship") {
        return { moved: false, doc: await tx.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, lockedShip._id), blockedByAftersale: false };
      }
      const sTr = await transitionDoc(tx, COLLECTIONS.SHIPMENTS, lockedShip, "pickup_scheduled", {
        senderAddrId: senderAddr._id, receiverAddrId: receiverAddr._id, kuaidi100TaskId: taskId, kuaidi100OrderId: orderId,
        pickupCode: gw.pickupCode, carrierCode: mergeCarrierCode(gw.carrierCode, lockedShip.carrierCode), trackingNo: gw.trackingNo?.trim() ? asTrackingNo(gw.trackingNo) : lockedShip.trackingNo,
        pickupScheduledAt: nowUtcMs, reshipRequestedAt: undefined, reshipReason: undefined,
        pickupSchedulingLockAt: undefined, pickupAmbiguousRetryCount: 0,
      }, nowUtcMs);
      return { moved: sTr.moved, doc: sTr.doc };
    });
  } catch (dbErr: unknown) {
    let curShip: ShipmentDoc | null;
    try { curShip = await db.get<ShipmentDoc>(COLLECTIONS.SHIPMENTS, lockedShip._id); }
    catch (readErr: unknown) { console.warn("[pickupOps] postCommitCheck:", readErrorMessage(readErr, String(readErr))); throw dbErr; }
    if (isCommitted(curShip)) return gwRes(true);
    await cleanupUncommittedPickup("db_commit_failed_orphan_cleanup");
    throw dbErr;
  }
  if (!tr.moved) {
    if (!tr.blockedByAftersale && isCommitted(tr.doc)) return gwRes(true);
    await cleanupUncommittedPickup(tr.blockedByAftersale ? "aftersale_frozen_concurrent_pickup" : "duplicate_concurrent_pickup");
  }
  return gwRes(tr.moved);
}

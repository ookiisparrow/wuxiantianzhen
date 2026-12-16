import { AppError, COLLECTIONS, ERROR_CODES, type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc, type ShipmentDoc } from "@wxtz/shared";
import { getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { externalOrderIndexId, shipmentId } from "../../kit/ids.ts";
import type { LogisticsPort } from "../../ports/index.ts";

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
  const reset = await db.atomicUpdate<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS,
    ship._id,
    (cur) => cur.status === "pickup_scheduled" && cur.kuaidi100TaskId === ship.kuaidi100TaskId,
    (cur) => ({
      ...cur,
      status: "ready_to_ship",
      kuaidi100TaskId: undefined, kuaidi100OrderId: undefined, pickupCode: undefined,
      trackingNo: undefined, carrierCode: undefined, courierName: undefined, courierPhone: undefined, stationPhone: undefined,
      pickupScheduledAt: undefined, expectedPickupText: "买家申请退款，已自动取消上门取件",
      ...(cur.trackingNo ? { voidedTrackingNos: [...new Set([...(cur.voidedTrackingNos ?? []), cur.trackingNo])] } : {}),
      version: cur.version + 1,
      updatedAt: now,
    }),
  );
  if (!reset.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "取消取件后运单状态并发变更，请刷新后重试");
}

export async function selectReturnedPackageOrderIds(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  orderMap: ReadonlyMap<string, OrderDoc>,
): Promise<string[]> {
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

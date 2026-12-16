import { AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, ZERO_FEN, addFen, type ExternalOrderIndexDoc, type Fen, type OrderDoc, type OrderPackageDoc, type PackageItemSnapshot, type PaymentDoc, type RefundDoc, type ShipmentDoc } from "@wxtz/shared";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { externalOrderIndexId, paymentId, shipmentId } from "../../kit/ids.ts";
import { detachOrderFromItems, sumItemsMin } from "../../kit/orderLifecycle.ts";
import type { LogisticsPort } from "../../ports/index.ts";

export function isLocalCircuitOpenError(err: unknown): boolean {
  if (!(err instanceof AppError)) return false;
  const d = err.details && typeof err.details === "object" && !Array.isArray(err.details)
    ? (err.details as Record<string, unknown>)
    : undefined;
  return Boolean(d && (d.state === "open" || d.state === "half_open" || d.probeInFlight === true));
}

export interface PartialReturnPartition {
  isSplit: boolean;
  returnedOrderIds: string[];
  survivingOrderIds: string[];
  returnedExternalIds: string[];
  survivingExternalIds: string[];
  returnedItems: PackageItemSnapshot[];
  survivingItems: PackageItemSnapshot[];
  returnedMin: number;
  survivingMin: number;
  returnedPaidTotalFen: Fen;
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
      pickupRetryCount: (cur.pickupRetryCount ?? 0) + 1,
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

export interface BuyerOrderHistoryItem {
  order: OrderDoc; packageId?: string; packageStatus?: OrderPackageDoc["status"]; dueAt?: number; shippedAt?: number; signedAt?: number;
  trackingNo?: string; carrierCode?: string; shipmentStatus?: ShipmentDoc["status"];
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
  const relevantPkgIds = [...new Set([...pkgByOrderId.values()].map((p) => p._id))];
  const shipMap = relevantPkgIds.length > 0 ? await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, relevantPkgIds.map((id) => shipmentId(id))) : new Map<string, ShipmentDoc>();
  for (const r of refunds) { const prev = latestRefundByOrderId.get(r.orderId); if (!prev || r.createdAt > prev.createdAt) latestRefundByOrderId.set(r.orderId, r); }
  return orders.map((order) => {
    const pkg = pkgByOrderId.get(order._id), ship = pkg ? shipMap.get(shipmentId(pkg._id)) : undefined, latestRef = latestRefundByOrderId.get(order._id);
    const payDoc = order.status === "unpaid" ? unpaidPayMap.get(order.paymentId ?? paymentId(order._id)) : undefined;
    const payTs = payDoc?.prepayCreatedAt ?? order.createdAt;
    const validPrepay = payDoc?.status === "init" && payDoc.prepayPayParams && nowUtcMs - payTs < 15 * MINUTE_MS;
    return {
      order,
      ...(pkg ? { packageId: pkg._id, packageStatus: pkg.status, dueAt: pkg.dueAt, shippedAt: pkg.shippedAt, signedAt: pkg.signedAt } : {}),
      ...(ship ? { trackingNo: ship.trackingNo, carrierCode: ship.carrierCode, shipmentStatus: ship.status } : {}),
      ...(validPrepay ? { prepayPayParams: payDoc!.prepayPayParams, prepayCreatedAt: payTs } : {}),
      ...(latestRef ? { latestRefund: { _id: latestRef._id, status: latestRef.status, trigger: latestRef.trigger, amountFen: latestRef.amountFen, createdAt: latestRef.createdAt, completedAt: latestRef.completedAt } } : {}),
    };
  });
}

import {
  COLLECTIONS,
  MINUTE_MS,
  AppError,
  ERROR_CODES,
  type OrderPackageDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import { weaverStockId } from "./ids.ts";

export const STOCK_RESERVE_TTL_MS = 15 * MINUTE_MS;

function computeOldestCreatedAt(items: readonly WeaverStockDoc["items"][number][], fallbackMs: number): number {
  if (items.length === 0) return fallbackMs;
  let minTs = items[0]!.createdAt;
  for (let i = 1; i < items.length; i++) {
    if (items[i]!.createdAt < minTs) minTs = items[i]!.createdAt;
  }
  return minTs;
}

/**
 * Registers items from a mid-making cancelled core package into `weaverStock` for priority reuse.
 */
export async function registerCancelledPackageToWeaverStock(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  nowUtcMs: number,
): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  for (const item of pkg.itemsSnapshot) {
    if (!Number.isInteger(item.qty) || item.qty <= 0) continue;
    const id = weaverStockId(pkg.assignedWeaverId, item.skuCode);
    const newItems: WeaverStockDoc["items"] = Array.from({ length: item.qty }, () => ({
      sourceType: "cancelled_order" as const,
      sourcePkgId: pkg._id,
      createdAt: nowUtcMs,
    }));

    const existing = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, id);
    if (!existing) {
      const ins = await db.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
        _id: id,
        weaverId: pkg.assignedWeaverId,
        skuCode: item.skuCode,
        availableQty: item.qty,
        reservedQty: 0,
        reservations: [],
        items: newItems,
        oldestCreatedAt: nowUtcMs,
        version: 1,
        updatedAt: nowUtcMs,
      });
      if (ins.inserted) continue;
    }

    await db.atomicUpdate<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK,
      id,
      () => true,
      (cur) => {
        const mergedItems = [...cur.items, ...newItems];
        const wasEmpty = cur.availableQty + cur.reservedQty === 0 || cur.items.length === 0;
        return {
          ...cur,
          availableQty: cur.availableQty + item.qty,
          items: mergedItems,
          oldestCreatedAt: wasEmpty ? nowUtcMs : computeOldestCreatedAt(mergedItems, nowUtcMs),
          version: cur.version + 1,
          updatedAt: nowUtcMs,
        };
      },
    );
  }
}

/**
 * Atomic 15-minute reservation lock on ready stock (`weaverStock`), preventing concurrent oversell.
 */
export async function reserveReadyStock(
  db: DbAdapter,
  params: {
    weaverId: string;
    skuCode: string;
    orderId: string;
    qty: number;
    nowUtcMs?: number;
  },
): Promise<{ reserved: boolean; doc: WeaverStockDoc | null }> {
  if (!Number.isInteger(params.qty) || params.qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid reserve qty: ${params.qty}`);
  }
  const now = params.nowUtcMs ?? Date.now();
  const id = weaverStockId(params.weaverId, params.skuCode);

  const res = await db.atomicUpdate<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    id,
    (cur) => {
      if (cur.reservations.some((r) => r.orderId === params.orderId)) return false;
      return cur.availableQty >= params.qty;
    },
    (cur) => ({
      ...cur,
      availableQty: cur.availableQty - params.qty,
      reservedQty: cur.reservedQty + params.qty,
      reservations: [
        ...cur.reservations,
        { orderId: params.orderId, qty: params.qty, expireAt: now + STOCK_RESERVE_TTL_MS },
      ],
      version: cur.version + 1,
      updatedAt: now,
    }),
  );

  return { reserved: res.updated, doc: res.doc };
}

export async function findStockDocIdForOrderReservation(
  db: DbAdapter,
  orderId: string,
): Promise<string | undefined> {
  const docs = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    { reservedQty: { $gt: 0 } },
    (d) => d.reservations.some((r) => r.orderId === orderId),
  );
  return docs[0]?._id;
}

/**
 * Marks a 15-min reservation as paid and binds it to the created fulfillment `packageId`,
 * so `releaseExpiredReservations` never releases already-paid stock back to `availableQty`.
 * Pass `stockDocId` when calling inside a CloudBase `db.transaction()` to avoid `findWhere()`.
 */
export async function commitPaidStockReservation(
  db: DbAdapter,
  params: { orderId: string; packageId: string; stockDocId?: string; nowUtcMs?: number },
): Promise<string | undefined> {
  const now = params.nowUtcMs ?? Date.now();
  const targetId = params.stockDocId ?? (await findStockDocIdForOrderReservation(db, params.orderId));
  if (!targetId) return undefined;

  const res = await db.atomicUpdate<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    targetId,
    (cur) => cur.reservations.some((r) => r.orderId === params.orderId),
    (cur) => ({
      ...cur,
      reservations: cur.reservations.map((r) =>
        r.orderId === params.orderId ? { ...r, paid: true, packageId: params.packageId } : r,
      ),
      version: cur.version + 1,
      updatedAt: now,
    }),
  );
  return res.updated ? res.doc?.weaverId : undefined;
}

/**
 * Immediately releases any active reservation held by a cancelled order or package back into `availableQty`.
 */
export async function releaseStockReservationForOrderOrPackage(
  db: DbAdapter,
  params: { orderIds: readonly string[]; packageId?: string; nowUtcMs?: number },
): Promise<number> {
  const now = params.nowUtcMs ?? Date.now();
  const orderSet = new Set(params.orderIds);
  const matches = (r: WeaverStockDoc["reservations"][number]) =>
    orderSet.has(r.orderId) || (params.packageId !== undefined && r.packageId === params.packageId);

  const docs = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    { reservedQty: { $gt: 0 } },
    (d) => d.reservations.some(matches),
  );
  let totalFreed = 0;

  for (const doc of docs) {
    let freed = 0;
    const res = await db.atomicUpdate<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK,
      doc._id,
      (cur) => cur.reservations.some(matches),
      (cur) => {
        const keep: WeaverStockDoc["reservations"] = [];
        let local = 0;
        for (const r of cur.reservations) {
          if (matches(r)) local += r.qty;
          else keep.push(r);
        }
        freed = local;
        return {
          ...cur,
          availableQty: cur.availableQty + local,
          reservedQty: Math.max(0, cur.reservedQty - local),
          reservations: keep,
          version: cur.version + 1,
          updatedAt: now,
        };
      },
    );
    if (res.updated) totalFreed += freed;
  }
  return totalFreed;
}

/**
 * Atomically consumes ready stock upon weaver accepting a `stock`-tier offer:
 *  - If a reservation already exists for this order/package, consumes `reservedQty`;
 *  - Otherwise consumes free `availableQty >= qty`.
 * Returns `{ consumed: false }` on race loss so caller NEVER double-assigns 1 physical stock unit.
 */
export async function consumeReadyStockForAcceptedOffer(
  db: DbAdapter,
  params: {
    weaverId: string;
    skuCode: string;
    qty: number;
    orderIds: readonly string[];
    packageId: string;
    nowUtcMs?: number;
  },
): Promise<{ consumed: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const id = weaverStockId(params.weaverId, params.skuCode);
  const orderSet = new Set(params.orderIds);
  const isOurs = (r: WeaverStockDoc["reservations"][number]) =>
    orderSet.has(r.orderId) || r.packageId === params.packageId || r.orderId === params.packageId;

  const res = await db.atomicUpdate<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    id,
    (cur) => {
      const reservedForUs = cur.reservations.filter(isOurs).reduce((s, r) => s + r.qty, 0);
      return reservedForUs + cur.availableQty >= params.qty;
    },
    (cur) => {
      const reservedForUs = cur.reservations.filter(isOurs).reduce((s, r) => s + r.qty, 0);
      const remainingItems = cur.items.slice(params.qty);
      const nextOldest = computeOldestCreatedAt(remainingItems, now);
      if (reservedForUs > 0) {
        const fromReserved = Math.min(reservedForUs, params.qty);
        const excessReserved = reservedForUs - fromReserved;
        const fromAvailable = params.qty - fromReserved;
        return {
          ...cur,
          reservedQty: Math.max(0, cur.reservedQty - reservedForUs),
          availableQty: cur.availableQty + excessReserved - fromAvailable,
          reservations: cur.reservations.filter((r) => !isOurs(r)),
          items: remainingItems,
          oldestCreatedAt: nextOldest,
          version: cur.version + 1,
          updatedAt: now,
        };
      }
      return {
        ...cur,
        availableQty: cur.availableQty - params.qty,
        items: remainingItems,
        oldestCreatedAt: nextOldest,
        version: cur.version + 1,
        updatedAt: now,
      };
    },
  );
  return { consumed: res.updated };
}

/**
 * Releases expired UNPAID reservations back into `availableQty`. Invoked every 5 min by cron.
 */
export async function releaseExpiredReservations(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{ releasedUnits: number; touchedDocs: number }> {
  const isExpiredUnpaid = (r: WeaverStockDoc["reservations"][number]) => !r.paid && r.expireAt <= nowUtcMs;

  const docs = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    { reservedQty: { $gt: 0 } },
    (d) => d.reservations.some(isExpiredUnpaid),
  );

  let releasedUnits = 0;
  let touchedDocs = 0;

  for (const doc of docs) {
    let localReleased = 0;
    const res = await db.atomicUpdate<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK,
      doc._id,
      (cur) => cur.reservations.some(isExpiredUnpaid),
      (cur) => {
        const keep: WeaverStockDoc["reservations"] = [];
        let freed = 0;
        for (const r of cur.reservations) {
          if (isExpiredUnpaid(r)) freed += r.qty;
          else keep.push(r);
        }
        localReleased = freed;
        return {
          ...cur,
          availableQty: cur.availableQty + freed,
          reservedQty: Math.max(0, cur.reservedQty - freed),
          reservations: keep,
          version: cur.version + 1,
          updatedAt: nowUtcMs,
        };
      },
    );
    if (res.updated && localReleased > 0) {
      releasedUnits += localReleased;
      touchedDocs++;
    }
  }
  return { releasedUnits, touchedDocs };
}

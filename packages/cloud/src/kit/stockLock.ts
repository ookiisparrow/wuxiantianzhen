import { COLLECTIONS, MINUTE_MS, AppError, ERROR_CODES, type OrderPackageDoc, type WeaverStockDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";
import { weaverStockId } from "./ids.ts";

export const STOCK_RESERVE_TTL_MS = 15 * MINUTE_MS;
type Reservation = WeaverStockDoc["reservations"][number];

function computeOldestCreatedAt(items: readonly WeaverStockDoc["items"][number][], fallbackMs: number): number {
  let minTs = items[0]?.createdAt ?? fallbackMs;
  for (let i = 1; i < items.length; i++) if (items[i]!.createdAt < minTs) minTs = items[i]!.createdAt;
  return minTs;
}

function partitionReservations(
  reservations: readonly Reservation[],
  pred: (r: Reservation) => boolean,
): { keep: Reservation[]; matchedQty: number } {
  const keep: Reservation[] = [];
  let matchedQty = 0;
  for (const r of reservations) {
    if (pred(r)) matchedQty += r.qty;
    else keep.push(r);
  }
  return { keep, matchedQty };
}

const isExpiredUnpaidAt = (now: number, excludeOrderId?: string) => (r: Reservation) =>
  !r.paid && r.expireAt <= now && r.orderId !== excludeOrderId;

function applyReclaimAndReserve(
  cur: WeaverStockDoc,
  expired: (r: Reservation) => boolean,
  newRes: Reservation,
  now: number,
): WeaverStockDoc {
  const { keep, matchedQty: freed } = partitionReservations(cur.reservations, expired);
  return {
    ...cur,
    availableQty: cur.availableQty + freed - newRes.qty,
    reservedQty: Math.max(0, cur.reservedQty - freed) + newRes.qty,
    reservations: [...keep, newRes],
    version: cur.version + 1,
    updatedAt: now,
  };
}

export async function registerCancelledPackageToWeaverStock(db: DbAdapter, pkg: OrderPackageDoc, nowUtcMs: number): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  for (const item of pkg.itemsSnapshot) {
    if (!Number.isInteger(item.qty) || item.qty <= 0) continue;
    const id = weaverStockId(pkg.assignedWeaverId, item.skuCode);
    const newItems: WeaverStockDoc["items"] = Array.from({ length: item.qty }, () => ({
      sourceType: "cancelled_order" as const,
      sourcePkgId: pkg._id,
      createdAt: nowUtcMs,
    }));

    if (!(await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, id))) {
      const ins = await db.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
        _id: id, weaverId: pkg.assignedWeaverId, skuCode: item.skuCode, availableQty: item.qty,
        reservedQty: 0, reservations: [], items: newItems, oldestCreatedAt: nowUtcMs, version: 1, updatedAt: nowUtcMs,
      });
      if (ins.inserted) continue;
    }

    await db.atomicUpdate<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK,
      id,
      (cur) => !cur.items.some((i) => i.sourcePkgId === pkg._id),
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

/** Atomic 15-minute reservation lock on ready stock (`weaverStock`), preventing concurrent oversell. */
export async function reserveReadyStock(
  db: DbAdapter,
  params: { weaverId: string; skuCode: string; orderId: string; qty: number; nowUtcMs?: number },
): Promise<{ reserved: boolean; doc: WeaverStockDoc | null }> {
  if (!Number.isInteger(params.qty) || params.qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid reserve qty: ${params.qty}`);
  }
  const now = params.nowUtcMs ?? Date.now();
  const expired = isExpiredUnpaidAt(now);
  const res = await db.atomicUpdate<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    weaverStockId(params.weaverId, params.skuCode),
    (cur) =>
      !cur.reservations.some((r) => r.orderId === params.orderId) &&
      cur.availableQty + partitionReservations(cur.reservations, expired).matchedQty >= params.qty,
    (cur) => applyReclaimAndReserve(cur, expired, { orderId: params.orderId, qty: params.qty, expireAt: now + STOCK_RESERVE_TTL_MS }, now),
  );
  return { reserved: res.updated, doc: res.doc };
}

export async function findStockDocIdForOrderReservation(db: DbAdapter, orderId: string): Promise<string | undefined> {
  return (await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => d.reservations.some((r) => r.orderId === orderId)))[0]?._id;
}

export interface CommitPaidStockReservationStrictResult {
  status: "committed" | "reclaimed" | "exhausted";
  stockDocId?: string;
  weaverId?: string;
}

/** Marks an unpaid reservation paid+bound (`committed`) or reclaims free/expired stock atomically (`reclaimed`). */
export async function commitPaidStockReservationStrict(
  db: DbAdapter,
  params: { orderId: string; packageId: string; stockDocId?: string; qty?: number; nowUtcMs?: number },
): Promise<CommitPaidStockReservationStrictResult> {
  const now = params.nowUtcMs ?? Date.now();
  const targetId = params.stockDocId ?? (await findStockDocIdForOrderReservation(db, params.orderId));
  if (!targetId) return { status: "exhausted" };

  const fallbackQty = params.qty !== undefined && Number.isInteger(params.qty) && params.qty > 0 ? params.qty : undefined;
  const expired = isExpiredUnpaidAt(now, params.orderId);
  let outcome: "committed" | "reclaimed" | "exhausted" = "exhausted";

  const res = await db.atomicUpdate<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    targetId,
    (cur) =>
      cur.reservations.some((r) => r.orderId === params.orderId) ||
      (fallbackQty !== undefined && cur.availableQty + partitionReservations(cur.reservations, expired).matchedQty >= fallbackQty),
    (cur) => {
      if (cur.reservations.some((r) => r.orderId === params.orderId)) {
        outcome = "committed";
        return {
          ...cur,
          reservations: cur.reservations.map((r) => (r.orderId === params.orderId ? { ...r, paid: true, packageId: params.packageId } : r)),
          version: cur.version + 1,
          updatedAt: now,
        };
      }
      outcome = "reclaimed";
      return applyReclaimAndReserve(
        cur,
        expired,
        { orderId: params.orderId, qty: fallbackQty!, expireAt: now + STOCK_RESERVE_TTL_MS, paid: true, packageId: params.packageId },
        now,
      );
    },
  );
  return !res.updated || !res.doc
    ? { status: "exhausted", stockDocId: targetId }
    : { status: outcome, stockDocId: targetId, weaverId: res.doc.weaverId };
}

export async function commitPaidStockReservation(
  db: DbAdapter,
  params: { orderId: string; packageId: string; stockDocId?: string; qty?: number; nowUtcMs?: number },
): Promise<string | undefined> {
  const strict = await commitPaidStockReservationStrict(db, params);
  return strict.status === "committed" || strict.status === "reclaimed" ? strict.weaverId : undefined;
}

/** Transaction-safe release of matching reservations across pre-known stock doc IDs (`atomicUpdate` only). */
export async function releaseReservationsByDocIdsTx(
  db: DbAdapter,
  docIds: readonly string[],
  matches: (r: Reservation) => boolean,
  nowUtcMs: number,
): Promise<{ releasedUnits: number; touchedDocs: number }> {
  let releasedUnits = 0;
  let touchedDocs = 0;
  for (const id of docIds) {
    let freed = 0;
    const res = await db.atomicUpdate<WeaverStockDoc>(
      COLLECTIONS.WEAVER_STOCK,
      id,
      (cur) => cur.reservations.some(matches),
      (cur) => {
        const { keep, matchedQty } = partitionReservations(cur.reservations, matches);
        freed = matchedQty;
        return {
          ...cur, availableQty: cur.availableQty + matchedQty, reservedQty: Math.max(0, cur.reservedQty - matchedQty),
          reservations: keep, version: cur.version + 1, updatedAt: nowUtcMs,
        };
      },
    );
    if (res.updated && freed > 0) {
      releasedUnits += freed;
      touchedDocs++;
    }
  }
  return { releasedUnits, touchedDocs };
}

async function releaseReservationsMatching(
  db: DbAdapter,
  matches: (r: Reservation) => boolean,
  nowUtcMs: number,
  excludeStockDocIds?: readonly string[],
): Promise<{ releasedUnits: number; touchedDocs: number }> {
  const excluded = excludeStockDocIds?.length ? new Set(excludeStockDocIds) : undefined;
  const docs = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    { reservedQty: { $gt: 0 } },
    (d) => (!excluded || !excluded.has(d._id)) && d.reservations.some(matches),
  );
  return releaseReservationsByDocIdsTx(db, docs.map((d) => d._id), matches, nowUtcMs);
}

export async function releaseStockReservationForOrderOrPackage(
  db: DbAdapter,
  params: { orderIds: readonly string[]; packageId?: string; excludeStockDocIds?: readonly string[]; nowUtcMs?: number },
): Promise<number> {
  const orderSet = new Set(params.orderIds);
  return (
    await releaseReservationsMatching(
      db,
      (r) => orderSet.has(r.orderId) || (params.packageId !== undefined && r.packageId === params.packageId),
      params.nowUtcMs ?? Date.now(),
      params.excludeStockDocIds,
    )
  ).releasedUnits;
}

/** Releases expired UNPAID reservations back into `availableQty`. Invoked every 5 min by cron. */
export function releaseExpiredReservations(db: DbAdapter, nowUtcMs: number = Date.now()): Promise<{ releasedUnits: number; touchedDocs: number }> {
  return releaseReservationsMatching(db, isExpiredUnpaidAt(nowUtcMs), nowUtcMs);
}

/** Atomically consumes ready stock upon weaver accepting a `stock`-tier offer (reservation first, then available). */
export async function consumeReadyStockForAcceptedOffer(
  db: DbAdapter,
  params: { weaverId: string; skuCode: string; qty: number; orderIds: readonly string[]; packageId: string; nowUtcMs?: number },
): Promise<{ consumed: boolean }> {
  if (!Number.isInteger(params.qty) || params.qty <= 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid consume qty: ${params.qty}`);
  }
  const now = params.nowUtcMs ?? Date.now();
  const orderSet = new Set(params.orderIds);
  const isOurs = (r: Reservation) => orderSet.has(r.orderId) || r.packageId === params.packageId || r.orderId === params.packageId;

  const res = await db.atomicUpdate<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    weaverStockId(params.weaverId, params.skuCode),
    (cur) => partitionReservations(cur.reservations, isOurs).matchedQty + cur.availableQty >= params.qty,
    (cur) => {
      const { keep, matchedQty: reservedForUs } = partitionReservations(cur.reservations, isOurs);
      const remainingItems = cur.items.slice(params.qty);
      const fromReserved = Math.min(reservedForUs, params.qty);
      return {
        ...cur,
        reservedQty: reservedForUs > 0 ? Math.max(0, cur.reservedQty - reservedForUs) : cur.reservedQty,
        availableQty: cur.availableQty + (reservedForUs - fromReserved) - (params.qty - fromReserved),
        reservations: reservedForUs > 0 ? keep : cur.reservations,
        items: remainingItems,
        oldestCreatedAt: computeOldestCreatedAt(remainingItems, now),
        version: cur.version + 1,
        updatedAt: now,
      };
    },
  );
  return { consumed: res.updated };
}

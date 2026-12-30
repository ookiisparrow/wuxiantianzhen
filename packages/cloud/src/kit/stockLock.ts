import { COLLECTIONS, DAY_MS, MINUTE_MS, AppError, ERROR_CODES, asOrderId, asWeaverStockId, type OrderDoc, type OrderId, type OrderPackageDoc, type PackageId, type SkuCode, type StyleDoc, type UserId, type WeaverStockDoc, type WeaverStockId } from "@wxtz/shared";
import { TX_QUERY_FORBIDDEN_MSG, atomicMutateWeaverStockDoc, atomicPatchStateDoc, claimStockLockCapability, type DbAdapter, type DbReadWrite, type TxDbAdapter } from "./db.ts";
import { weaverStockId } from "./ids.ts";

const stockCap = claimStockLockCapability();

export const STOCK_RESERVE_TTL_MS = 15 * MINUTE_MS;
export function isRestockableStyle(style?: Pick<StyleDoc, "riskClass"> | null): boolean {
  return Boolean(style) && style!.riskClass !== "trial";
}
export function isRestockablePackageItem(
  item: Pick<OrderPackageDoc["itemsSnapshot"][number], "skuCode" | "customSpec">,
  style?: Pick<StyleDoc, "riskClass"> | null,
): boolean {
  if (!isRestockableStyle(style)) return false;
  if (item.customSpec?.text && item.customSpec.text.trim().length > 0) return false;
  if (/-CUST$/i.test(String(item.skuCode || "").trim())) return false;
  return true;
}
type Reservation = WeaverStockDoc["reservations"][number];
const computeOldestCreatedAt = (items: readonly WeaverStockDoc["items"][number][], fallbackMs: number): number =>
  items.reduce((m, it) => (it.createdAt < m ? it.createdAt : m), items[0]?.createdAt ?? fallbackMs);
function partitionReservations(reservations: readonly Reservation[], pred: (r: Reservation) => boolean): { keep: Reservation[]; matchedQty: number; removedOrderIds: string[] } {
  const keep: Reservation[] = [];
  const removedOrderIds: string[] = [];
  let matchedQty = 0;
  for (const r of reservations) {
    if (pred(r)) { matchedQty += r.qty; removedOrderIds.push(r.orderId); }
    else keep.push(r);
  }
  return { keep, matchedQty, removedOrderIds };
}
function runInTxIfTopLevel<T>(db: DbReadWrite, fn: (tx: DbReadWrite) => Promise<T>): Promise<T> {
  return db.isTransaction ? fn(db) : db.transaction((tx) => fn(tx));
}
async function clearOrderReservedStockRefsTx(tx: DbReadWrite, stockDocId: WeaverStockId, removedOrderIds: readonly string[]): Promise<void> {
  const seen = new Set<string>();
  const needsClear = (o: OrderDoc) => (o.status === "unpaid" || o.status === "closed" || o.status === "paid" || o.status === "refunding") && o.reservedStockDocId === stockDocId;
  for (const rawOrderId of removedOrderIds) {
    if (!rawOrderId.startsWith("ord_") || seen.has(rawOrderId)) continue;
    seen.add(rawOrderId);
    const patchRes = await atomicPatchStateDoc(tx, COLLECTIONS.ORDERS, asOrderId(rawOrderId), needsClear, () => ({ reservedStockDocId: undefined }));
    if (!patchRes.updated && patchRes.doc && needsClear(patchRes.doc)) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `订单库存引用清理并发冲突 (${rawOrderId})`);
    }
  }
}
const isExpiredUnpaidAt = (now: number, excludeOrderId?: string) => (r: Reservation) => !r.paid && r.expireAt <= now && r.orderId !== excludeOrderId;
function aggregatePackageSkuQty(pkg: Pick<OrderPackageDoc, "itemsSnapshot">): Map<SkuCode, number> {
  const qtyBySku = new Map<SkuCode, number>();
  for (const item of pkg.itemsSnapshot) {
    if (Number.isInteger(item.qty) && item.qty > 0) qtyBySku.set(item.skuCode, (qtyBySku.get(item.skuCode) ?? 0) + item.qty);
  }
  return qtyBySku;
}
function matchesReservationOwner(r: Reservation, orderSet: ReadonlySet<string>, packageId?: string): boolean {
  if (orderSet.has(r.orderId)) return true;
  if (!packageId || (r.packageId !== packageId && r.orderId !== packageId)) return false;
  return orderSet.size === 0 || !r.orderId.startsWith("ord_");
}
function totalClawbackDebt(cur: WeaverStockDoc): number {
  let sum = 0;
  for (const v of Object.values(cur.clawbackDebtByPkg ?? {})) {
    if (typeof v === "number" && v > 0) sum += v;
  }
  return sum;
}
function absorbFreedIntoClawbackDebt(
  cur: WeaverStockDoc,
  freedQty: number,
): { netAvailableGain: number; nextClawedBackByPkg?: Record<string, number>; nextClawbackDebtByPkg?: Record<string, number>; absorbedQty: number } {
  if (freedQty <= 0 || !cur.clawbackDebtByPkg) {
    return { netAvailableGain: freedQty, nextClawedBackByPkg: cur.clawedBackByPkg, nextClawbackDebtByPkg: cur.clawbackDebtByPkg, absorbedQty: 0 };
  }
  const debtMap: Record<string, number> = { ...cur.clawbackDebtByPkg };
  const clawedMap: Record<string, number> = { ...(cur.clawedBackByPkg ?? {}) };
  let rem = freedQty;
  let absorbedQty = 0;
  for (const [pkgId, debt] of Object.entries(debtMap)) {
    if (rem <= 0) break;
    if (typeof debt !== "number" || debt <= 0) { delete debtMap[pkgId]; continue; }
    const take = Math.min(rem, debt);
    rem -= take;
    absorbedQty += take;
    clawedMap[pkgId] = (clawedMap[pkgId] ?? 0) + take;
    const left = debt - take;
    if (left > 0) debtMap[pkgId] = left;
    else delete debtMap[pkgId];
  }
  return {
    netAvailableGain: rem,
    nextClawedBackByPkg: Object.keys(clawedMap).length > 0 ? clawedMap : undefined,
    nextClawbackDebtByPkg: Object.keys(debtMap).length > 0 ? debtMap : undefined,
    absorbedQty,
  };
}
function applyReclaimAndReserve(cur: WeaverStockDoc, expired: (r: Reservation) => boolean, newRes: Reservation, now: number): { next: WeaverStockDoc; removedOrderIds: string[] } {
  const { keep, matchedQty: freed, removedOrderIds } = partitionReservations(cur.reservations, expired);
  const { netAvailableGain, nextClawedBackByPkg, nextClawbackDebtByPkg } = absorbFreedIntoClawbackDebt(cur, freed);
  return {
    next: {
      ...cur,
      availableQty: cur.availableQty + netAvailableGain - newRes.qty,
      reservedQty: Math.max(0, cur.reservedQty - freed) + newRes.qty,
      reservations: [...keep, newRes],
      ...(nextClawedBackByPkg ? { clawedBackByPkg: nextClawedBackByPkg } : { clawedBackByPkg: undefined }),
      ...(nextClawbackDebtByPkg ? { clawbackDebtByPkg: nextClawbackDebtByPkg } : { clawbackDebtByPkg: undefined }),
      version: cur.version + 1, updatedAt: now,
    },
    removedOrderIds,
  };
}
export async function registerCancelledPackageToWeaverStock(db: DbReadWrite, pkg: OrderPackageDoc, nowUtcMs: number): Promise<void> {
  if (!pkg.assignedWeaverId) return;
  for (const [skuCode, totalQty] of aggregatePackageSkuQty(pkg).entries()) {
    const id = weaverStockId(pkg.assignedWeaverId, skuCode);
    const newItems: WeaverStockDoc["items"] = Array.from({ length: totalQty }, () => ({ sourceType: "cancelled_order" as const, sourcePkgId: pkg._id, createdAt: nowUtcMs }));
    if (!(await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, id))) {
      if ((await db.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
        _id: id, weaverId: pkg.assignedWeaverId, skuCode, availableQty: totalQty, reservedQty: 0, reservations: [], items: newItems,
        creditedByPkg: { [pkg._id]: totalQty }, oldestCreatedAt: nowUtcMs, version: 1, updatedAt: nowUtcMs,
      })).inserted) continue;
    }
    const stockUpd = await atomicMutateWeaverStockDoc(
      stockCap, db, id,
      (cur) => !cur.items.some((i) => i.sourcePkgId === pkg._id) && !(cur.creditedByPkg && (cur.creditedByPkg[pkg._id] ?? 0) > 0),
      (cur) => {
        const mergedItems = [...cur.items, ...newItems], wasEmpty = cur.availableQty + cur.reservedQty === 0 || cur.items.length === 0;
        return {
          ...cur,
          availableQty: cur.availableQty + totalQty,
          items: mergedItems,
          creditedByPkg: { ...(cur.creditedByPkg ?? {}), [pkg._id]: totalQty },
          oldestCreatedAt: wasEmpty ? nowUtcMs : computeOldestCreatedAt(mergedItems, nowUtcMs),
          version: cur.version + 1, updatedAt: nowUtcMs,
        };
      },
    );
    if (!stockUpd.updated && !stockUpd.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `余货入库并发冲突 (${id})`);
  }
}
function pkgStockCounters(cur: WeaverStockDoc, pkgId: PackageId): { credited: number; clawed: number; debt: number } {
  return {
    credited: cur.creditedByPkg?.[pkgId] ?? cur.items.filter((i) => i.sourcePkgId === pkgId).length,
    clawed: cur.clawedBackByPkg?.[pkgId] ?? 0,
    debt: cur.clawbackDebtByPkg?.[pkgId] ?? 0,
  };
}
export async function reverseCancelledPackageWeaverStock(
  db: DbReadWrite, pkg: OrderPackageDoc, nowUtcMs: number,
): Promise<{ reversedQty: number; shortageQty: number }> {
  if (!pkg.assignedWeaverId) return { reversedQty: 0, shortageQty: 0 };
  let reversedQty = 0, shortageQty = 0;
  for (const [skuCode] of aggregatePackageSkuQty(pkg).entries()) {
    const id = weaverStockId(pkg.assignedWeaverId, skuCode);
    let skuReversed = 0, skuShortage = 0;
    const revUpd = await atomicMutateWeaverStockDoc(
      stockCap, db, id,
      (cur) => { const { credited, clawed, debt } = pkgStockCounters(cur, pkg._id); return credited > clawed + debt; },
      (cur) => {
        const { credited, clawed: alreadyClawed, debt: alreadyDebt } = pkgStockCounters(cur, pkg._id);
        const remainingToClaw = Math.max(0, credited - alreadyClawed - alreadyDebt);
        const canRemove = Math.min(cur.availableQty, remainingToClaw);
        skuReversed = canRemove;
        skuShortage = remainingToClaw - canRemove;
        let toDrop = canRemove;
        const remainingItems = cur.items.filter((i) => {
          if (i.sourcePkgId === pkg._id && toDrop > 0) { toDrop--; return false; }
          return true;
        });
        const nextClawed = { ...(cur.clawedBackByPkg ?? {}), [pkg._id]: alreadyClawed + canRemove };
        const nextDebt = skuShortage > 0
          ? { ...(cur.clawbackDebtByPkg ?? {}), [pkg._id]: alreadyDebt + skuShortage }
          : cur.clawbackDebtByPkg;
        return {
          ...cur,
          availableQty: Math.max(0, cur.availableQty - canRemove),
          items: remainingItems,
          clawedBackByPkg: nextClawed,
          ...(nextDebt && Object.keys(nextDebt).length > 0 ? { clawbackDebtByPkg: nextDebt } : {}),
          oldestCreatedAt: computeOldestCreatedAt(remainingItems, nowUtcMs),
          version: cur.version + 1,
          updatedAt: nowUtcMs,
        };
      },
    );
    if (revUpd.updated) {
      reversedQty += skuReversed;
      shortageQty += skuShortage;
    }
  }
  return { reversedQty, shortageQty };
}
export async function restoreClawedBackWeaverStockTx(db: DbReadWrite, pkg: OrderPackageDoc, nowUtcMs: number): Promise<number> {
  if (!pkg.assignedWeaverId) return 0;
  let restoredTotal = 0;
  for (const [skuCode, totalQty] of aggregatePackageSkuQty(pkg).entries()) {
    const id = weaverStockId(pkg.assignedWeaverId, skuCode);
    const existing = await db.get<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, id);
    if (!existing) {
      await registerCancelledPackageToWeaverStock(db, { ...pkg, itemsSnapshot: pkg.itemsSnapshot.filter((i) => i.skuCode === skuCode) }, nowUtcMs);
      restoredTotal += totalQty;
      continue;
    }
    let skuRestored = 0;
    const res = await atomicMutateWeaverStockDoc(
      stockCap, db, id,
      (cur) => { const { credited, clawed, debt } = pkgStockCounters(cur, pkg._id); return clawed > 0 || debt > 0 || credited === 0; },
      (cur) => {
        const { credited, clawed } = pkgStockCounters(cur, pkg._id);
        const toAdd = credited === 0 ? totalQty : clawed;
        skuRestored = toAdd;
        const newItems: WeaverStockDoc["items"] = Array.from({ length: toAdd }, () => ({ sourceType: "cancelled_order" as const, sourcePkgId: pkg._id, createdAt: nowUtcMs }));
        const mergedItems = [...cur.items, ...newItems];
        const wasEmpty = cur.availableQty + cur.reservedQty === 0 || cur.items.length === 0;
        const nextClawed = { ...(cur.clawedBackByPkg ?? {}) }; delete nextClawed[pkg._id];
        const nextDebt = { ...(cur.clawbackDebtByPkg ?? {}) }; delete nextDebt[pkg._id];
        return {
          ...cur,
          availableQty: cur.availableQty + toAdd,
          items: mergedItems,
          creditedByPkg: { ...(cur.creditedByPkg ?? {}), [pkg._id]: credited === 0 ? totalQty : credited },
          clawedBackByPkg: Object.keys(nextClawed).length > 0 ? nextClawed : undefined,
          clawbackDebtByPkg: Object.keys(nextDebt).length > 0 ? nextDebt : undefined,
          oldestCreatedAt: wasEmpty ? nowUtcMs : computeOldestCreatedAt(mergedItems, nowUtcMs),
          version: cur.version + 1,
          updatedAt: nowUtcMs,
        };
      },
    );
    if (res.updated) restoredTotal += skuRestored;
  }
  return restoredTotal;
}
export async function clearWeaverAvailableStockOnExitTx(tx: DbReadWrite, stockIds: readonly WeaverStockId[], nowUtcMs: number): Promise<void> {
  for (const stockId of stockIds) {
    if (!(await atomicMutateWeaverStockDoc(stockCap, tx, stockId, (cur) => cur.reservedQty === 0, (cur) => ({ ...cur, availableQty: 0, items: cur.items.map((it) => (it.clearedAt ? it : { ...it, clearedAt: nowUtcMs })), version: cur.version + 1, updatedAt: nowUtcMs }))).updated) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退出期间有买家刚刚锁定了在售余货，请刷新状态后重试");
    }
  }
}
export async function setWeaverPremadeStockTx(tx: DbReadWrite, params: { weaverId: UserId; skuCode: SkuCode; qty: number; nowUtcMs: number }): Promise<void> {
  const { weaverId, skuCode, qty, nowUtcMs: now } = params;
  if (!Number.isInteger(qty) || qty < 0 || qty > 500) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid premade stock qty: ${qty}`);
  const sid = weaverStockId(weaverId, skuCode);
  const mkPremade = (n: number) => Array.from({ length: n }, (_, i) => ({ sourceType: "premade_quota" as const, createdAt: now - (i + 1) * DAY_MS }));
  const mutate = (cur: WeaverStockDoc): WeaverStockDoc => {
    const rCnt = Math.max(0, cur.reservedQty), cleared = cur.items.filter((it) => Boolean(it.clearedAt)), active = cur.items.filter((it) => !it.clearedAt);
    const keptRes = active.slice(0, rCnt);
    while (keptRes.length < rCnt) keptRes.push({ sourceType: "premade_quota" as const, createdAt: now });
    const keptAvail = active.slice(rCnt, rCnt + qty), activeMerged = [...keptRes, ...keptAvail, ...mkPremade(Math.max(0, qty - keptAvail.length))];
    return { ...cur, availableQty: qty, items: [...cleared, ...activeMerged], oldestCreatedAt: activeMerged.length > 0 ? computeOldestCreatedAt(activeMerged, now) : now, version: cur.version + 1, updatedAt: now };
  };
  if ((await atomicMutateWeaverStockDoc(stockCap, tx, sid, () => true, mutate)).updated) return;
  const items = mkPremade(qty);
  if (!(await tx.insert<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { _id: sid, weaverId, skuCode, availableQty: qty, reservedQty: 0, reservations: [], items, oldestCreatedAt: items.length > 0 ? items[items.length - 1]!.createdAt : now, version: 1, updatedAt: now })).inserted) {
    if (!(await atomicMutateWeaverStockDoc(stockCap, tx, sid, () => true, mutate)).updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, `余货配额更新并发冲突 (${sid})`);
  }
}
export async function restockFilteredItemsTx(
  db: DbReadWrite, pkg: OrderPackageDoc, pred: (item: OrderPackageDoc["itemsSnapshot"][number]) => boolean, nowUtcMs: number,
): Promise<boolean> {
  const items = pkg.itemsSnapshot.filter(pred);
  if (items.length === 0) return false;
  await registerCancelledPackageToWeaverStock(db, { ...pkg, itemsSnapshot: items }, nowUtcMs);
  return true;
}
export async function reserveReadyStock(db: DbReadWrite, params: { weaverId: UserId; skuCode: SkuCode; orderId: OrderId; qty: number; nowUtcMs?: number }): Promise<{ reserved: boolean; doc: WeaverStockDoc | null }> {
  if (!Number.isInteger(params.qty) || params.qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid reserve qty: ${params.qty}`);
  const now = params.nowUtcMs ?? Date.now(), expired = isExpiredUnpaidAt(now);
  const stockId = weaverStockId(params.weaverId, params.skuCode);
  return runInTxIfTopLevel(db, async (tx) => {
    let reclaimedOrderIds: string[] = [];
    const res = await atomicMutateWeaverStockDoc(
      stockCap, tx, stockId,
      (cur) => {
        const freed = partitionReservations(cur.reservations, expired).matchedQty;
        const netGain = Math.max(0, freed - totalClawbackDebt(cur));
        return !cur.reservations.some((r) => r.orderId === params.orderId) && cur.availableQty + netGain >= params.qty;
      },
      (cur) => {
        const out = applyReclaimAndReserve(cur, expired, { orderId: params.orderId, qty: params.qty, expireAt: now + STOCK_RESERVE_TTL_MS }, now);
        reclaimedOrderIds = out.removedOrderIds;
        return out.next;
      },
    );
    if (res.updated && reclaimedOrderIds.length > 0) await clearOrderReservedStockRefsTx(tx, stockId, reclaimedOrderIds);
    return { reserved: res.updated, doc: res.doc };
  });
}
export const findStockDocIdForOrderReservation = async (db: DbAdapter, orderId: string): Promise<WeaverStockId | undefined> =>
  (await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => d.reservations.some((r) => r.orderId === orderId)))[0]?._id;
export const findStockDocIdsForOrderReservation = async (db: DbAdapter, orderId: string): Promise<WeaverStockId[]> =>
  (await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => d.reservations.some((r) => r.orderId === orderId))).map((d) => d._id);
export interface CommitPaidStockReservationStrictResult { status: "committed" | "reclaimed" | "exhausted"; stockDocId?: WeaverStockId; weaverId?: UserId }
export async function commitPaidStockReservationStrict(
  db: DbReadWrite, params: { orderId: OrderId; packageId: PackageId; stockDocId?: WeaverStockId; qty?: number; nowUtcMs?: number },
): Promise<CommitPaidStockReservationStrictResult> {
  let targetId = params.stockDocId;
  if (!targetId) {
    if (db.isTransaction || !("findWhere" in db)) {
      if ("stockDocId" in params && params.stockDocId === undefined) return { status: "exhausted" };
      throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
    }
    targetId = await findStockDocIdForOrderReservation(db as DbAdapter, params.orderId);
  }
  const now = params.nowUtcMs ?? Date.now();
  if (!targetId) return { status: "exhausted" };
  const targetStockId = targetId;
  const fallbackQty = params.qty !== undefined && Number.isInteger(params.qty) && params.qty > 0 ? params.qty : undefined;
  const expired = isExpiredUnpaidAt(now, params.orderId);
  return runInTxIfTopLevel(db, async (tx) => {
    const state: { outcome: "committed" | "reclaimed" | "exhausted"; reclaimedOrderIds: string[] } = { outcome: "exhausted", reclaimedOrderIds: [] };
    const res = await atomicMutateWeaverStockDoc(
      stockCap, tx, targetStockId,
      (cur) => {
        if (cur.reservations.some((r) => r.orderId === params.orderId)) return true;
        if (fallbackQty === undefined) return false;
        const freed = partitionReservations(cur.reservations, expired).matchedQty;
        const netGain = Math.max(0, freed - totalClawbackDebt(cur));
        return cur.availableQty + netGain >= fallbackQty;
      },
      (cur) => {
        if (cur.reservations.some((r) => r.orderId === params.orderId)) {
          state.outcome = "committed";
          state.reclaimedOrderIds = [];
          return { ...cur, reservations: cur.reservations.map((r) => (r.orderId === params.orderId ? { ...r, paid: true, packageId: params.packageId } : r)), version: cur.version + 1, updatedAt: now };
        }
        state.outcome = "reclaimed";
        const out = applyReclaimAndReserve(cur, expired, { orderId: params.orderId, qty: fallbackQty!, expireAt: now + STOCK_RESERVE_TTL_MS, paid: true, packageId: params.packageId }, now);
        state.reclaimedOrderIds = out.removedOrderIds;
        return out.next;
      },
    );
    if (res.updated && state.outcome === "reclaimed" && state.reclaimedOrderIds.length > 0) {
      await clearOrderReservedStockRefsTx(tx, targetStockId, state.reclaimedOrderIds);
    }
    if (!res.updated && !res.doc?.reservations.some((r) => r.orderId === params.orderId)) {
      await clearOrderReservedStockRefsTx(tx, targetStockId, [params.orderId]);
    }
    return !res.updated || !res.doc ? { status: "exhausted", stockDocId: targetId } : { status: state.outcome, stockDocId: targetId, weaverId: res.doc.weaverId };
  });
}
export async function commitPaidStockReservation(db: DbReadWrite, params: { orderId: OrderId; packageId: PackageId; stockDocId?: WeaverStockId; qty?: number; nowUtcMs?: number }): Promise<UserId | undefined> {
  const s = await commitPaidStockReservationStrict(db, params);
  return s.status === "committed" || s.status === "reclaimed" ? s.weaverId : undefined;
}
export async function releaseReservationsByDocIdsTx(db: DbReadWrite, docIds: readonly string[], matches: (r: Reservation) => boolean, nowUtcMs: number): Promise<{ releasedUnits: number; touchedDocs: number }> {
  if (docIds.length === 0) return { releasedUnits: 0, touchedDocs: 0 };
  return runInTxIfTopLevel(db, async (tx) => {
    let releasedUnits = 0, touchedDocs = 0;
    for (const id of docIds) {
      const stockId = asWeaverStockId(id);
      let freed = 0;
      let removedOrderIds: string[] = [];
      const res = await atomicMutateWeaverStockDoc(stockCap, tx, stockId, (cur) => cur.reservations.some(matches), (cur) => {
        const { keep, matchedQty, removedOrderIds: removed } = partitionReservations(cur.reservations, matches);
        freed = matchedQty;
        removedOrderIds = removed;
        const { netAvailableGain, nextClawedBackByPkg, nextClawbackDebtByPkg } = absorbFreedIntoClawbackDebt(cur, matchedQty);
        return {
          ...cur,
          availableQty: cur.availableQty + netAvailableGain,
          reservedQty: Math.max(0, cur.reservedQty - matchedQty),
          reservations: keep,
          clawedBackByPkg: nextClawedBackByPkg,
          clawbackDebtByPkg: nextClawbackDebtByPkg,
          version: cur.version + 1, updatedAt: nowUtcMs,
        };
      });
      if (res.updated) {
        if (freed > 0) { releasedUnits += freed; touchedDocs++; }
        if (removedOrderIds.length > 0) await clearOrderReservedStockRefsTx(tx, stockId, removedOrderIds);
      }
    }
    return { releasedUnits, touchedDocs };
  });
}
const normalizeOwnerFilter = (orderIds: readonly unknown[], packageId?: string) => ({
  orderSet: new Set(orderIds.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim())),
  cleanPkgId: typeof packageId === "string" && packageId.trim().length > 0 ? packageId.trim() : undefined,
});
export async function findStockDocIdsForOrderOrPackage(
  db: DbAdapter,
  params: { orderIds: readonly string[]; packageId?: string; excludeStockDocIds?: readonly string[] },
): Promise<WeaverStockId[]> {
  const { orderSet, cleanPkgId } = normalizeOwnerFilter(params.orderIds, params.packageId);
  if (orderSet.size === 0 && !cleanPkgId) return [];
  const excluded = params.excludeStockDocIds?.length ? new Set(params.excludeStockDocIds) : undefined;
  const docs = await db.findWhere<WeaverStockDoc>(
    COLLECTIONS.WEAVER_STOCK,
    { reservedQty: { $gt: 0 } },
    (d) => (!excluded || !excluded.has(d._id)) && d.reservations.some((r) => matchesReservationOwner(r, orderSet, cleanPkgId)),
  );
  return docs.map((d) => d._id);
}
export async function releaseStockReservationByIdsTx(
  tx: TxDbAdapter,
  params: { stockDocIds: readonly string[]; orderIds: readonly string[]; packageId?: string; nowUtcMs: number },
): Promise<number> {
  const { orderSet, cleanPkgId } = normalizeOwnerFilter(params.orderIds, params.packageId);
  if (params.stockDocIds.length === 0 || (orderSet.size === 0 && !cleanPkgId)) return 0;
  return (await releaseReservationsByDocIdsTx(tx, [...new Set(params.stockDocIds)], (r) => matchesReservationOwner(r, orderSet, cleanPkgId), params.nowUtcMs)).releasedUnits;
}
async function releaseReservationsMatching(db: DbAdapter, matches: (r: Reservation) => boolean, nowUtcMs: number, excludeStockDocIds?: readonly string[]) {
  const excluded = excludeStockDocIds?.length ? new Set(excludeStockDocIds) : undefined;
  const docs = await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { reservedQty: { $gt: 0 } }, (d) => (!excluded || !excluded.has(d._id)) && d.reservations.some(matches));
  return releaseReservationsByDocIdsTx(db, docs.map((d) => d._id), matches, nowUtcMs);
}
export async function releaseStockReservationForOrderOrPackage(db: DbAdapter, params: { orderIds: readonly string[]; packageId?: string; excludeStockDocIds?: readonly string[]; nowUtcMs?: number }): Promise<number> {
  const { orderSet, cleanPkgId } = normalizeOwnerFilter(params.orderIds, params.packageId);
  if (orderSet.size === 0 && !cleanPkgId) return 0;
  return (await releaseReservationsMatching(db, (r) => matchesReservationOwner(r, orderSet, cleanPkgId), params.nowUtcMs ?? Date.now(), params.excludeStockDocIds)).releasedUnits;
}
export async function releasePackageStockReservationsTx(
  tx: DbReadWrite,
  pkg: Pick<OrderPackageDoc, "_id" | "orderIds" | "itemsSnapshot" | "assignedWeaverId" | "isReadyStockReuse" | "reservedStockDocId">,
  nowUtcMs: number,
  weaverIdOverride?: UserId,
): Promise<{ releasedUnits: number; touchedDocs: number }> {
  if (!pkg.reservedStockDocId && !pkg.isReadyStockReuse) return { releasedUnits: 0, touchedDocs: 0 };
  const stockDocIds = new Set<string>(pkg.reservedStockDocId ? [pkg.reservedStockDocId] : []);
  const ownerWeaverId = weaverIdOverride ?? pkg.assignedWeaverId;
  if (pkg.isReadyStockReuse && ownerWeaverId) for (const item of pkg.itemsSnapshot) stockDocIds.add(weaverStockId(ownerWeaverId, item.skuCode));
  if (stockDocIds.size === 0) return { releasedUnits: 0, touchedDocs: 0 };
  const orderSet = new Set<string>(pkg.orderIds.filter((id) => id.length > 0));
  return releaseReservationsByDocIdsTx(tx, [...stockDocIds], (rv) => matchesReservationOwner(rv, orderSet, pkg._id), nowUtcMs);
}
export const releaseExpiredReservations = (db: DbAdapter, nowUtcMs: number = Date.now()) => releaseReservationsMatching(db, isExpiredUnpaidAt(nowUtcMs), nowUtcMs);
export async function consumeReadyStockForAcceptedOffer(
  db: DbReadWrite, params: { weaverId: string; skuCode: string; qty: number; orderIds: readonly string[]; packageId: string; nowUtcMs?: number },
): Promise<{ consumed: boolean }> {
  if (!Number.isInteger(params.qty) || params.qty <= 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid consume qty: ${params.qty}`);
  const now = params.nowUtcMs ?? Date.now(), orderSet = new Set(params.orderIds.filter((id) => id.length > 0));
  const stockId = weaverStockId(params.weaverId, params.skuCode);
  const isOurs = (r: Reservation) => matchesReservationOwner(r, orderSet, params.packageId);
  return runInTxIfTopLevel(db, async (tx) => {
    let removedOrderIds: string[] = [];
    const res = await atomicMutateWeaverStockDoc(
      stockCap, tx, stockId,
      (cur) => partitionReservations(cur.reservations, isOurs).matchedQty + cur.availableQty >= params.qty,
      (cur) => {
        const { keep, matchedQty: reservedForUs, removedOrderIds: removed } = partitionReservations(cur.reservations, isOurs);
        removedOrderIds = removed;
        const remainingItems = cur.items.slice(params.qty), fromReserved = Math.min(reservedForUs, params.qty);
        return {
          ...cur, reservedQty: reservedForUs > 0 ? Math.max(0, cur.reservedQty - reservedForUs) : cur.reservedQty,
          availableQty: cur.availableQty + (reservedForUs - fromReserved) - (params.qty - fromReserved),
          reservations: reservedForUs > 0 ? keep : cur.reservations, items: remainingItems,
          oldestCreatedAt: computeOldestCreatedAt(remainingItems, now), version: cur.version + 1, updatedAt: now,
        };
      },
    );
    if (res.updated) await clearOrderReservedStockRefsTx(tx, stockId, [...removedOrderIds, ...params.orderIds]);
    return { consumed: res.updated };
  });
}
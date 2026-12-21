import { COLLECTIONS, PACKAGE_STATUS_GROUPS, formatDoudianAddressAlias, normalizeDoudianShopId, type AddressDoc, type DoudianAddrSyncState, type OrderPackageDoc, type ShipmentDoc, type UserDoc, type UserId } from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "./address.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "./alerts.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "./db.ts";
import { shipmentId, weaverStockId } from "./ids.ts";
import { cancelPendingDispatchOfferTx } from "./orderLifecycle.ts";
import { releaseReservationsByDocIdsTx } from "./stockLock.ts";
import { transitionDoc } from "./transition.ts";

export const PENDING_ADDR_SYNC_STATES: ReadonlySet<DoudianAddrSyncState> = new Set(["pending_sync", "dirty_addr_changed"]);
export async function resumeExpiredTimedPauses(db: DbAdapter, nowUtcMs: number): Promise<number> {
  const paused = await db.findWhere<UserDoc>(
    COLLECTIONS.USERS,
    { funnelStage: "approved", acceptingOrders: false },
    (u) => typeof u.pauseUntil === "number" && u.pauseUntil <= nowUtcMs && u.exitStatus !== "exiting" && u.exitStatus !== "exited",
  );
  let resumed = 0;
  for (const w of paused) {
    const upd = await db.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      w._id,
      (cur) => !cur.acceptingOrders && typeof cur.pauseUntil === "number" && cur.pauseUntil <= nowUtcMs && cur.exitStatus !== "exiting" && cur.exitStatus !== "exited",
      (cur) => {
        const next: UserDoc = { ...cur, acceptingOrders: true, updatedAt: nowUtcMs };
        delete next.pauseUntil;
        return next;
      },
    );
    if (upd.updated) resumed++;
  }
  return resumed;
}
export async function revertPendingOffersAndAlertDirtyAddress(
  db: DbAdapter,
  weaverId: UserId,
  reasonLabel: string,
  nowUtcMs: number,
): Promise<{ revertedOfferCount: number; inFlightDouyinCount: number }> {
  const offeredDouyin = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { assignedWeaverId: weaverId, channel: "douyin_online", status: "offered" },
  );
  let revertedOfferCount = 0;
  for (const offeredPkg of offeredDouyin) {
    const reverted = await db.transaction(async (tx) => {
      const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, offeredPkg._id);
      if (!fresh || fresh.status !== "offered" || fresh.assignedWeaverId !== weaverId) return false;
      const tr = await transitionDoc(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        fresh,
        "waiting_dispatch",
        { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined },
        nowUtcMs,
      );
      if (!tr.moved) return false;
      if (fresh.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, fresh._id, nowUtcMs, fresh.attemptCount);
      if (fresh.reservedStockDocId || fresh.isReadyStockReuse) {
        const stockDocIds = new Set<string>();
        if (fresh.reservedStockDocId) stockDocIds.add(fresh.reservedStockDocId);
        if (fresh.isReadyStockReuse) for (const item of fresh.itemsSnapshot) stockDocIds.add(weaverStockId(weaverId, item.skuCode));
        if (stockDocIds.size > 0) {
          const orderSet = new Set<string>([...fresh.orderIds, fresh._id]);
          await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (rv) => orderSet.has(rv.orderId) || rv.packageId === fresh._id, nowUtcMs);
        }
      }
      return true;
    });
    if (reverted) revertedOfferCount++;
  }
  const inFlightDouyin = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    { assignedWeaverId: weaverId, channel: "douyin_online", status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_ACCEPTED_PRE_SHIP } },
  );
  if (inFlightDouyin.length > 0) {
    const ships = await getManyByIds<ShipmentDoc>(db, COLLECTIONS.SHIPMENTS, inFlightDouyin.map((pkg) => shipmentId(pkg._id)));
    const scheduledIds = inFlightDouyin.filter((pkg) => ships.get(shipmentId(pkg._id))?.status === "pickup_scheduled").map((pkg) => pkg._id);
    const sampleIds = inFlightDouyin.map((p) => p._id).slice(0, 5).join("、");
    await ensureIdempotentAlertTicket(db, {
      _id: `tkt_weaver_addr_dirty_${weaverId}`,
      userId: weaverId,
      role: "weaver",
      type: "order_issue",
      relatedId: scheduledIds[0] ?? inFlightDouyin[0]!._id,
      content: `抖店织女 ${weaverId} ${reasonLabel}（已标为 dirty_addr_changed），当前仍有 ${inFlightDouyin.length} 个在途/待发抖店包裹${scheduledIds.length > 0 ? `（其中 ${scheduledIds.length} 个已预约取件：${scheduledIds.join("、")}，请核实旧地址取件风险）` : `（示例：${sampleIds}）`}，请尽快同步抖店新地址`,
      nowUtcMs,
      alertSeverity: "critical",
    });
    await emitAdminSystemAlert(db, {
      alertId: `alert_weaver_addr_dirty_${weaverId}_${nowUtcMs}`,
      scene: "weaver_doudian_address_dirty_inflight",
      payload: { weaverId, reasonLabel, revertedOfferCount, inFlightCount: inFlightDouyin.length, scheduledPackageIds: scheduledIds, inFlightPkgIds: inFlightDouyin.map((p) => p._id) },
      nowUtcMs,
    });
  }
  return { revertedOfferCount, inFlightDouyinCount: inFlightDouyin.length };
}
export interface DoudianAddressTodoItem {
  userId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string; doudianAddrSyncState: DoudianAddrSyncState;
}
export interface DoudianAddressTodoDetailed extends DoudianAddressTodoItem {
  smartFillLine: string; address?: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">;
}
export function countOccupiedSlotsFromWeavers(weavers: readonly UserDoc[], shopId: string, excludeUserId?: string): number {
  const normalizedShop = normalizeDoudianShopId(shopId);
  return weavers.filter((u) => {
    if (u._id === excludeUserId) return false;
    if (normalizeDoudianShopId(u.doudianShopId) !== normalizedShop) return false;
    if (u.doudianAddrSyncState === "cold_evicted" || u.doudianAddrSyncState === "retired") {
      return !u.doudianAddressDeletedAt;
    }
    return u.pool === "live" && u.funnelStage === "approved";
  }).length;
}
export async function countOccupiedDoudianShopSlots(db: DbAdapter, shopId: string, excludeUserId?: string): Promise<number> {
  const [liveApproved, pendingDelete] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" }),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { doudianAddrSyncState: { $in: ["cold_evicted", "retired"] } }, (u) => !u.doudianAddressDeletedAt),
  ]);
  const byId = new Map<string, UserDoc>();
  for (const u of liveApproved) byId.set(u._id, u);
  for (const u of pendingDelete) byId.set(u._id, u);
  return countOccupiedSlotsFromWeavers([...byId.values()], shopId, excludeUserId);
}
const pendingSyncWeavers = (liveWeavers: readonly UserDoc[], shopId?: string): UserDoc[] => {
  const normalizedShop = shopId ? normalizeDoudianShopId(shopId) : undefined;
  return liveWeavers.filter((w) =>
    (!normalizedShop || normalizeDoudianShopId(w.doudianShopId) === normalizedShop)
    && PENDING_ADDR_SYNC_STATES.has(w.doudianAddrSyncState ?? "pending_sync"),
  );
};
function formatTodoBase(w: UserDoc, fallbackName?: string): DoudianAddressTodoItem {
  const doudianShopId = w.doudianShopId ?? "D1", weaverNo = w.weaverNo ?? w._id;
  return {
    userId: w._id, weaverNo, doudianShopId,
    doudianAddressAlias: w.doudianAddressAlias ?? formatDoudianAddressAlias({ shopId: doudianShopId, weaverNo, realName: w.realName || fallbackName || w.nickname || "织女", fallbackCarrierTag: w.fallbackCarrierTag }),
    doudianAddrSyncState: w.doudianAddrSyncState ?? "pending_sync",
  };
}
export const buildDoudianAddressTodos = (liveWeavers: readonly UserDoc[], shopId?: string): DoudianAddressTodoItem[] =>
  pendingSyncWeavers(liveWeavers, shopId).map((w) => formatTodoBase(w));
export const buildDoudianAddressDeletionTodos = (weavers: readonly UserDoc[], shopId?: string): DoudianAddressTodoItem[] => {
  const normalizedShop = shopId ? normalizeDoudianShopId(shopId) : undefined;
  return weavers
    .filter((w) =>
      (w.doudianAddrSyncState === "cold_evicted" || w.doudianAddrSyncState === "retired")
      && !w.doudianAddressDeletedAt
      && (!normalizedShop || normalizeDoudianShopId(w.doudianShopId) === normalizedShop),
    )
    .map((w) => formatTodoBase(w));
};
export async function buildDoudianAddressTodosDetailed(db: DbAdapter, liveWeavers: readonly UserDoc[], shopId?: string): Promise<DoudianAddressTodoDetailed[]> {
  const todoWeavers = pendingSyncWeavers(liveWeavers, shopId);
  if (todoWeavers.length === 0) return [];
  const allAddrs = await findWhereChunked<AddressDoc>(db, COLLECTIONS.ADDRESSES, "ownerUserId", todoWeavers.map((w) => w._id), { type: "weaver_send" });
  const byOwner = new Map<string, AddressDoc[]>();
  for (const a of allAddrs) (byOwner.get(a.ownerUserId) ?? byOwner.set(a.ownerUserId, []).get(a.ownerUserId)!).push(a);
  return Promise.all(todoWeavers.map(async (w) => {
    const a = await resolveDefaultWeaverSendAddress(db, w, byOwner.get(w._id) ?? []);
    const base = formatTodoBase(w, a?.contactName);
    if (!a) return { ...base, smartFillLine: `${base.doudianAddressAlias}（尚未登记家庭发件地址）` };
    const { contactName, contactPhone, province, city, district, detail } = a;
    return { ...base, smartFillLine: `${base.doudianAddressAlias} ${contactPhone} ${province}${city}${district}${detail}`, address: { contactName, contactPhone, province, city, district, detail } };
  }));
}
export function matchesLegalEntityScope(docEntityId: string | undefined, scopeEntity: string | undefined): boolean {
  const scope = scopeEntity?.trim();
  if (!scope) return true;
  return scope === "sole_prop" ? docEntityId === "sole_prop" || docEntityId === undefined : docEntityId === scope;
}
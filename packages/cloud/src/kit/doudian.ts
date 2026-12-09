import {
  COLLECTIONS, formatDoudianAddressAlias, normalizeDoudianShopId,
  type AddressDoc, type DoudianAddrSyncState, type UserDoc,
} from "@wxtz/shared";
import { resolveDefaultWeaverSendAddress } from "./address.ts";
import { findWhereChunked, type DbAdapter } from "./db.ts";

export const PENDING_ADDR_SYNC_STATES: ReadonlySet<DoudianAddrSyncState> = new Set(["pending_sync", "dirty_addr_changed"]);

export interface DoudianAddressTodoItem {
  userId: string;
  weaverNo: string;
  doudianShopId: string;
  doudianAddressAlias: string;
  doudianAddrSyncState: DoudianAddrSyncState;
}

export interface DoudianAddressTodoDetailed extends DoudianAddressTodoItem {
  smartFillLine: string;
  address?: Pick<AddressDoc, "contactName" | "contactPhone" | "province" | "city" | "district" | "detail">;
}

export function countOccupiedSlotsFromWeavers(
  weavers: readonly UserDoc[],
  shopId: string,
  excludeUserId?: string,
): number {
  const normalizedShop = normalizeDoudianShopId(shopId);
  return weavers.filter(
    (u) =>
      u._id !== excludeUserId &&
      u.pool === "live" &&
      u.funnelStage === "approved" &&
      normalizeDoudianShopId(u.doudianShopId) === normalizedShop &&
      u.doudianAddrSyncState !== "cold_evicted" &&
      u.doudianAddrSyncState !== "retired",
  ).length;
}

export async function countOccupiedDoudianShopSlots(db: DbAdapter, shopId: string, excludeUserId?: string): Promise<number> {
  const liveWeavers = await db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved" });
  return countOccupiedSlotsFromWeavers(liveWeavers, shopId, excludeUserId);
}

function pendingSyncWeavers(liveWeavers: readonly UserDoc[], shopId?: string): UserDoc[] {
  return liveWeavers.filter(
    (w) => (!shopId || (w.doudianShopId ?? "D1") === shopId) && Boolean(w.doudianAddrSyncState && PENDING_ADDR_SYNC_STATES.has(w.doudianAddrSyncState)),
  );
}

function formatTodoBase(w: UserDoc, fallbackName?: string): DoudianAddressTodoItem {
  const doudianShopId = w.doudianShopId ?? "D1";
  const weaverNo = w.weaverNo ?? w._id;
  return {
    userId: w._id,
    weaverNo,
    doudianShopId,
    doudianAddressAlias:
      w.doudianAddressAlias ??
      formatDoudianAddressAlias({
        shopId: doudianShopId,
        weaverNo,
        realName: w.realName || fallbackName || w.nickname || "织女",
        fallbackCarrierTag: w.fallbackCarrierTag,
      }),
    doudianAddrSyncState: w.doudianAddrSyncState ?? "pending_sync",
  };
}

export function buildDoudianAddressTodos(liveWeavers: readonly UserDoc[], shopId?: string): DoudianAddressTodoItem[] {
  return pendingSyncWeavers(liveWeavers, shopId).map((w) => formatTodoBase(w));
}

export async function buildDoudianAddressTodosDetailed(
  db: DbAdapter,
  liveWeavers: readonly UserDoc[],
  shopId?: string,
): Promise<DoudianAddressTodoDetailed[]> {
  const todoWeavers = pendingSyncWeavers(liveWeavers, shopId);
  if (todoWeavers.length === 0) return [];
  const allAddrs = await findWhereChunked<AddressDoc>(
    db, COLLECTIONS.ADDRESSES, "ownerUserId", todoWeavers.map((w) => w._id), { type: "weaver_send" },
  );
  const byOwner = new Map<string, AddressDoc[]>();
  for (const a of allAddrs) (byOwner.get(a.ownerUserId) ?? byOwner.set(a.ownerUserId, []).get(a.ownerUserId)!).push(a);

  return Promise.all(
    todoWeavers.map(async (w) => {
      const a = await resolveDefaultWeaverSendAddress(db, w, byOwner.get(w._id) ?? []);
      const base = formatTodoBase(w, a?.contactName);
      if (!a) return { ...base, smartFillLine: `${base.doudianAddressAlias}（尚未登记家庭发件地址）` };
      const { contactName, contactPhone, province, city, district, detail } = a;
      return {
        ...base,
        smartFillLine: `${base.doudianAddressAlias} ${contactPhone} ${province}${city}${district}${detail}`,
        address: { contactName, contactPhone, province, city, district, detail },
      };
    }),
  );
}

/** Matches a document's `legalEntityId` against a reporting/payout scope (`sole_prop` includes legacy undefined docs). */
export function matchesLegalEntityScope(docEntityId: string | undefined, scopeEntity: string | undefined): boolean {
  const scope = scopeEntity?.trim();
  if (!scope) return true;
  return scope === "sole_prop" ? docEntityId === "sole_prop" || docEntityId === undefined : docEntityId === scope;
}

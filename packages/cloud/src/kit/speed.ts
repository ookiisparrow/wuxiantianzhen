import { COLLECTIONS, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";
import { runBounded } from "./concurrency.ts";
import type { DbAdapter } from "./db.ts";

const MINUTES_PER_DAY = 24 * 60;
const DEFAULT_DAILY_CAPACITY_MIN = 180;
const MIN_DAILY_CAPACITY_MIN = 60;
const MAX_DAILY_CAPACITY_MIN = 720;
const WEAVER_STATS_CONCURRENCY = 16;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

function applySingleShippedStatToUser(
  u: UserDoc,
  pkg: OrderPackageDoc,
  shippedAtMs: number,
  resetCarrier?: string,
): UserDoc {
  const canSmoothSpeed =
    !pkg.isReadyStockReuse &&
    Boolean(pkg.acceptedAt) &&
    Number.isFinite(pkg.acceptedAt) &&
    Number.isFinite(pkg.totalMin) &&
    pkg.totalMin > 0;

  let nextSpeed = u.speedFactor;
  if (canSmoothSpeed) {
    const rawElapsedMs = shippedAtMs - pkg.acceptedAt!;
    if (Number.isFinite(rawElapsedMs) && rawElapsedMs > 0) {
      const elapsedMin = Math.max(15, Math.round(rawElapsedMs / 60_000));
      const dailyCapMin = clamp(
        u.dailyCapacityMin > 0 ? u.dailyCapacityMin : DEFAULT_DAILY_CAPACITY_MIN,
        MIN_DAILY_CAPACITY_MIN,
        MAX_DAILY_CAPACITY_MIN,
      );
      const expectedWallMin = Math.max(pkg.totalMin, Math.round((pkg.totalMin / dailyCapMin) * MINUTES_PER_DAY));
      const sampleFactor = clamp(expectedWallMin / elapsedMin, 0.6, 1.3);
      const blended = (u.speedFactor || 1.0) * 0.9 + sampleFactor * 0.1;
      nextSpeed = Math.round(clamp(blended, 0.6, 1.3) * 1000) / 1000;
    }
  }

  const shouldClearNoShow = Boolean(resetCarrier && u.carrierNoShowCounts?.[resetCarrier]);
  return {
    ...u,
    ...(nextSpeed !== u.speedFactor ? { speedFactor: nextSpeed } : {}),
    completedOrderCount: (u.completedOrderCount ?? 0) + 1,
    ...(shouldClearNoShow
      ? { carrierNoShowCounts: { ...u.carrierNoShowCounts, [resetCarrier!]: 0 } }
      : {}),
    updatedAt: shippedAtMs,
  };
}

/**
 * Coalesces per-weaver shipment stat updates (`completedOrderCount`, `speedFactor`, and
 * `carrierNoShowCounts` reset) into ONE `atomicUpdate` per distinct weaver with bounded concurrency.
 */
export async function applyShippedWeaverStatsBatch(
  db: DbAdapter,
  items: readonly Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>[number][],
): Promise<void> {
  if (items.length === 0) return;
  const byWeaver = new Map<string, Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>>();
  for (const item of items) {
    const wid = item.pkg.assignedWeaverId;
    if (!wid || !Number.isFinite(item.shippedAtMs)) continue;
    const list = byWeaver.get(wid) ?? byWeaver.set(wid, []).get(wid)!;
    list.push(item);
  }
  if (byWeaver.size === 0) return;
  await runBounded([...byWeaver.entries()], WEAVER_STATS_CONCURRENCY, async ([weaverId, weaverItems]) => {
    await db.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      weaverId,
      () => true,
      (u) => {
        let cur = u;
        for (const it of weaverItems) {
          cur = applySingleShippedStatToUser(cur, it.pkg, it.shippedAtMs, it.resetCarrier);
        }
        return cur;
      },
    );
  });
}

/**
 * Exponentially smooths a weaver's delivery speed factor within [0.6, 1.3] upon shipment,
 * and increments `completedOrderCount` atomically so admin queries never scan historical packages.
 * Skips speedFactor smoothing on ready-stock reuse packages while still incrementing completedOrderCount.
 */
export async function updateWeaverSpeedFactorOnShipped(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  shippedAtMs: number,
): Promise<number | null> {
  if (!pkg.assignedWeaverId || !Number.isFinite(shippedAtMs)) {
    return null;
  }

  const canSmoothSpeed =
    !pkg.isReadyStockReuse &&
    Boolean(pkg.acceptedAt) &&
    Number.isFinite(pkg.acceptedAt) &&
    Number.isFinite(pkg.totalMin) &&
    pkg.totalMin > 0;

  if (!canSmoothSpeed) {
    await db.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      pkg.assignedWeaverId,
      () => true,
      (u) => ({ ...u, completedOrderCount: (u.completedOrderCount ?? 0) + 1, updatedAt: shippedAtMs }),
    );
    return null;
  }

  const rawElapsedMs = shippedAtMs - pkg.acceptedAt!;
  if (!Number.isFinite(rawElapsedMs) || rawElapsedMs <= 0) {
    const upd = await db.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      pkg.assignedWeaverId,
      () => true,
      (u) => ({ ...u, completedOrderCount: (u.completedOrderCount ?? 0) + 1, updatedAt: shippedAtMs }),
    );
    const existing = upd.doc ?? (await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId));
    return !existing ? null : Number.isFinite(existing.speedFactor) && existing.speedFactor > 0 ? existing.speedFactor : 1.0;
  }

  const elapsedMin = Math.max(15, Math.round(rawElapsedMs / 60_000));
  const res = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    pkg.assignedWeaverId,
    () => true,
    (u) => {
      const dailyCapMin = clamp(u.dailyCapacityMin > 0 ? u.dailyCapacityMin : DEFAULT_DAILY_CAPACITY_MIN, MIN_DAILY_CAPACITY_MIN, MAX_DAILY_CAPACITY_MIN);
      const expectedWallMin = Math.max(pkg.totalMin, Math.round((pkg.totalMin / dailyCapMin) * MINUTES_PER_DAY));
      const sampleFactor = clamp(expectedWallMin / elapsedMin, 0.6, 1.3);
      const blended = (u.speedFactor || 1.0) * 0.9 + sampleFactor * 0.1;
      return {
        ...u,
        speedFactor: Math.round(clamp(blended, 0.6, 1.3) * 1000) / 1000,
        completedOrderCount: (u.completedOrderCount ?? 0) + 1,
        updatedAt: shippedAtMs,
      };
    },
  );
  return res.updated && res.doc ? res.doc.speedFactor : null;
}

import { COLLECTIONS, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

const MINUTES_PER_DAY = 24 * 60;
const DEFAULT_DAILY_CAPACITY_MIN = 180;
const MIN_DAILY_CAPACITY_MIN = 60;
const MAX_DAILY_CAPACITY_MIN = 720;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * Exponentially smooths a weaver's delivery speed factor within [0.6, 1.3] upon shipment.
 * Skips ready-stock reuse packages; preserves existing speedFactor on non-positive elapsed duration.
 */
export async function updateWeaverSpeedFactorOnShipped(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  shippedAtMs: number,
): Promise<number | null> {
  if (
    pkg.isReadyStockReuse ||
    !pkg.assignedWeaverId ||
    !pkg.acceptedAt ||
    !Number.isFinite(pkg.acceptedAt) ||
    !Number.isFinite(shippedAtMs) ||
    !Number.isFinite(pkg.totalMin) ||
    pkg.totalMin <= 0
  ) {
    return null;
  }

  const rawElapsedMs = shippedAtMs - pkg.acceptedAt;
  if (!Number.isFinite(rawElapsedMs) || rawElapsedMs <= 0) {
    const existing = await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId);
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
      return { ...u, speedFactor: Math.round(clamp(blended, 0.6, 1.3) * 1000) / 1000, updatedAt: shippedAtMs };
    },
  );
  return res.updated && res.doc ? res.doc.speedFactor : null;
}

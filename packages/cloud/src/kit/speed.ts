import { COLLECTIONS, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

const MINUTES_PER_DAY = 24 * 60;
const DEFAULT_DAILY_CAPACITY_MIN = 180;
const MIN_DAILY_CAPACITY_MIN = 60;
const MAX_DAILY_CAPACITY_MIN = 720;

/**
 * Exponentially smooths a weaver's delivery speed factor within [0.6, 1.3] upon shipment
 * (docs/07 §3.1 users.speedFactor & §4.3).
 * Compares wall-clock delivery duration against the weaver's expected wall-clock window derived
 * from `dailyCapacityMin` (so sleep and normal daily breaks do not crush every weaver to 0.6).
 * Skips ready-stock reuse packages so premade stock never distorts crafting speed.
 */
export async function updateWeaverSpeedFactorOnShipped(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  shippedAtMs: number,
): Promise<number | null> {
  if (pkg.isReadyStockReuse || !pkg.assignedWeaverId || !pkg.acceptedAt || pkg.totalMin <= 0) {
    return null;
  }

  const elapsedMin = Math.max(15, Math.round((shippedAtMs - pkg.acceptedAt) / 60_000));

  const res = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    pkg.assignedWeaverId,
    () => true,
    (u) => {
      const rawCap = u.dailyCapacityMin > 0 ? u.dailyCapacityMin : DEFAULT_DAILY_CAPACITY_MIN;
      const dailyCapMin = Math.min(MAX_DAILY_CAPACITY_MIN, Math.max(MIN_DAILY_CAPACITY_MIN, rawCap));
      const expectedWallMin = Math.max(pkg.totalMin, Math.round((pkg.totalMin / dailyCapMin) * MINUTES_PER_DAY));
      const sampleFactor = Math.min(1.3, Math.max(0.6, expectedWallMin / elapsedMin));
      const curSpeed = u.speedFactor || 1.0;
      const blended = curSpeed * 0.9 + sampleFactor * 0.1;
      const nextSpeed = Math.round(Math.min(1.3, Math.max(0.6, blended)) * 1000) / 1000;
      return {
        ...u,
        speedFactor: nextSpeed,
        updatedAt: shippedAtMs,
      };
    },
  );

  return res.updated && res.doc ? res.doc.speedFactor : null;
}

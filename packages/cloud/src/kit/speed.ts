import { COLLECTIONS, type OrderPackageDoc, type UserDoc, type UserId } from "@wxtz/shared";
import { runBounded } from "./concurrency.ts";
import type { DbAdapter } from "./db.ts";

export type WeaverQcTier = NonNullable<UserDoc["qcTier"]>;
export const QC_SAMPLED_MIN_ORDERS = 10;
export const QC_SKIP_MIN_ORDERS = 20;
export const QC_REJECT_RECOVERY_CLEAN_ORDERS = 3;

export function computeQcTierForCompletedCount(completedOrderCount?: number): WeaverQcTier {
  const count = typeof completedOrderCount === "number" && Number.isFinite(completedOrderCount) ? completedOrderCount : 0;
  if (count >= QC_SKIP_MIN_ORDERS) return "skip";
  if (count >= QC_SAMPLED_MIN_ORDERS) return "sampled";
  return "required";
}

export function resolveEffectiveQcTier(
  user: Pick<UserDoc, "completedOrderCount" | "qcTier" | "qcRejectCooldownOrders">,
): WeaverQcTier {
  if ((user.qcRejectCooldownOrders ?? 0) > 0) return "required";
  if (user.qcTier) return user.qcTier;
  return computeQcTierForCompletedCount(user.completedOrderCount);
}
export function applyQcOutcomeToWeaverUser(u: UserDoc, approved: boolean, nowUtcMs: number): UserDoc {
  if (!approved) return { ...u, qcTier: "required", qcRejectCooldownOrders: QC_REJECT_RECOVERY_CLEAN_ORDERS, updatedAt: nowUtcMs };
  if ((u.qcRejectCooldownOrders ?? 0) > 0) return u;
  const syncedTier = computeQcTierForCompletedCount(u.completedOrderCount);
  return u.qcTier === syncedTier ? u : { ...u, qcTier: syncedTier, updatedAt: nowUtcMs };
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const canSmooth = (pkg: OrderPackageDoc) =>
  !pkg.isReadyStockReuse && Boolean(pkg.acceptedAt) && Number.isFinite(pkg.acceptedAt) && Number.isFinite(pkg.totalMin) && pkg.totalMin > 0;
function applySingleShippedStatToUser(u: UserDoc, pkg: OrderPackageDoc, shippedAtMs: number, resetCarrier?: string): UserDoc {
  let nextSpeed = u.speedFactor;
  if (canSmooth(pkg)) {
    const rawElapsedMs = shippedAtMs - pkg.acceptedAt!;
    if (Number.isFinite(rawElapsedMs) && rawElapsedMs > 0) {
      const elapsedMin = Math.max(15, Math.round(rawElapsedMs / 60_000));
      const dailyCapMin = clamp(u.dailyCapacityMin > 0 ? u.dailyCapacityMin : 180, 60, 720);
      const expectedWallMin = Math.max(pkg.totalMin, Math.round((pkg.totalMin / dailyCapMin) * 1440));
      nextSpeed = Math.round(clamp((u.speedFactor || 1.0) * 0.9 + clamp(expectedWallMin / elapsedMin, 0.6, 1.3) * 0.1, 0.6, 1.3) * 1000) / 1000;
    }
  }
  const nextCount = (u.completedOrderCount ?? 0) + 1;
  const prevCooldown = u.qcRejectCooldownOrders ?? 0;
  const nextCooldown = prevCooldown > 0 ? prevCooldown - 1 : 0;
  const nextQcTier: WeaverQcTier = nextCooldown > 0 ? "required" : computeQcTierForCompletedCount(nextCount);
  return {
    ...u, ...(nextSpeed !== u.speedFactor ? { speedFactor: nextSpeed } : {}),
    completedOrderCount: nextCount,
    qcTier: nextQcTier,
    ...(nextCooldown > 0 ? { qcRejectCooldownOrders: nextCooldown } : { qcRejectCooldownOrders: undefined }),
    ...(resetCarrier && u.carrierNoShowCounts?.[resetCarrier] ? { carrierNoShowCounts: { ...u.carrierNoShowCounts, [resetCarrier]: 0 } } : {}),
    updatedAt: shippedAtMs,
  };
}
export async function applyShippedWeaverStatsBatch(
  db: DbAdapter, items: readonly Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>[number][],
): Promise<void> {
  if (items.length === 0) return;
  const byWeaver = new Map<UserId, Array<{ pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }>>();
  for (const item of items) {
    const wid = item.pkg.assignedWeaverId;
    if (!wid || !Number.isFinite(item.shippedAtMs)) continue;
    (byWeaver.get(wid) ?? byWeaver.set(wid, []).get(wid)!).push(item);
  }
  if (byWeaver.size === 0) return;
  await runBounded([...byWeaver.entries()], 16, async ([weaverId, weaverItems]) => {
    const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaverId, () => true, (u) => weaverItems.reduce((cur, it) => applySingleShippedStatToUser(cur, it.pkg, it.shippedAtMs, it.resetCarrier), u));
    if (!upd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "applyShippedWeaverStatsBatch.userMissing", weaverId }));
  });
}
export async function updateWeaverSpeedFactorOnShipped(db: DbAdapter, pkg: OrderPackageDoc, shippedAtMs: number): Promise<number | null> {
  if (!pkg.assignedWeaverId || !Number.isFinite(shippedAtMs)) return null;
  const smoothable = canSmooth(pkg);
  const res = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId, () => true, (u) => applySingleShippedStatToUser(u, pkg, shippedAtMs));
  if (!smoothable) return null;
  const rawElapsedMs = shippedAtMs - pkg.acceptedAt!;
  if (!Number.isFinite(rawElapsedMs) || rawElapsedMs <= 0) {
    const existing = res.doc ?? (await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId));
    return !existing ? null : Number.isFinite(existing.speedFactor) && existing.speedFactor > 0 ? existing.speedFactor : 1.0;
  }
  return res.updated && res.doc ? res.doc.speedFactor : null;
}
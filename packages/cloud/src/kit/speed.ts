import { AppError, COLLECTIONS, ERROR_CODES, type OrderPackageDoc, type UserDoc, type UserId } from "@wxtz/shared";
import { patchUserFieldsAtomic, type UserFieldPatch } from "./auth.ts";
import { runBounded } from "./concurrency.ts";
import { atomicPatchStateDoc, type DbAdapter } from "./db.ts";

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
export function resolveEffectiveQcTier(user: Pick<UserDoc, "completedOrderCount" | "qcTier" | "qcRejectCooldownOrders">): WeaverQcTier {
  if ((user.qcRejectCooldownOrders ?? 0) > 0) return "required";
  return user.qcTier ?? computeQcTierForCompletedCount(user.completedOrderCount);
}
export function applyQcOutcomeToWeaverUser(u: UserDoc, approved: boolean, nowUtcMs: number): UserDoc {
  const updatedAt = Math.max(u.updatedAt, nowUtcMs);
  if (!approved) return { ...u, qcTier: "required", qcRejectCooldownOrders: QC_REJECT_RECOVERY_CLEAN_ORDERS, updatedAt };
  if ((u.qcRejectCooldownOrders ?? 0) > 0) return u;
  const syncedTier = computeQcTierForCompletedCount(u.completedOrderCount);
  return u.qcTier === syncedTier ? u : { ...u, qcTier: syncedTier, updatedAt };
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const canSmooth = (pkg: OrderPackageDoc) =>
  !pkg.isReadyStockReuse && Boolean(pkg.acceptedAt) && Number.isFinite(pkg.acceptedAt) && Number.isFinite(pkg.totalMin) && pkg.totalMin > 0;
function buildShippedStatsPatch(u: UserDoc, items: readonly ShippedWeaverStatInput[]): UserFieldPatch {
  let speedFactor = u.speedFactor, completedOrderCount = u.completedOrderCount ?? 0, cooldown = u.qcRejectCooldownOrders ?? 0;
  let updatedAt = u.updatedAt, noShowCounts = u.carrierNoShowCounts, noShowCloned = false;
  const dailyCapMin = clamp(u.dailyCapacityMin > 0 ? u.dailyCapacityMin : 180, 60, 720);
  for (const { pkg, shippedAtMs, resetCarrier } of items) {
    if (canSmooth(pkg)) {
      const rawElapsedMs = shippedAtMs - pkg.acceptedAt!;
      if (Number.isFinite(rawElapsedMs) && rawElapsedMs > 0) {
        const elapsedMin = Math.max(15, Math.round(rawElapsedMs / 60_000));
        const expectedWallMin = Math.max(pkg.totalMin, Math.round((pkg.totalMin / dailyCapMin) * 1440));
        speedFactor = Math.round(clamp((speedFactor || 1.0) * 0.9 + clamp(expectedWallMin / elapsedMin, 0.6, 1.3) * 0.1, 0.6, 1.3) * 1000) / 1000;
      }
    }
    completedOrderCount += 1;
    if (cooldown > 0) cooldown -= 1;
    if (resetCarrier && noShowCounts?.[resetCarrier]) {
      if (!noShowCloned) { noShowCounts = { ...noShowCounts }; noShowCloned = true; }
      noShowCounts[resetCarrier] = 0;
    }
    if (shippedAtMs > updatedAt) updatedAt = shippedAtMs;
  }
  const qcTier: WeaverQcTier = cooldown > 0 ? "required" : computeQcTierForCompletedCount(completedOrderCount);
  return {
    ...(speedFactor !== u.speedFactor ? { speedFactor } : {}),
    completedOrderCount,
    qcTier,
    qcRejectCooldownOrders: cooldown > 0 ? cooldown : undefined,
    ...(noShowCloned ? { carrierNoShowCounts: noShowCounts } : {}),
    updatedAt,
  };
}
const COUNTABLE_PKG_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set([
  "ready_to_ship", "shipped", "signed", "settled_ready", "settled",
]);
export interface ShippedWeaverStatInput { pkg: OrderPackageDoc; shippedAtMs: number; resetCarrier?: string }
export async function applyShippedWeaverStatsBatch(
  db: DbAdapter, items: readonly ShippedWeaverStatInput[],
): Promise<void> {
  if (items.length === 0) return;
  const byWeaver = new Map<UserId, ShippedWeaverStatInput[]>(), seenPkgIds = new Set<string>();
  for (const item of items) {
    const wid = item.pkg.assignedWeaverId;
    if (!wid || !Number.isFinite(item.shippedAtMs) || seenPkgIds.has(item.pkg._id)) continue;
    seenPkgIds.add(item.pkg._id);
    (byWeaver.get(wid) ?? byWeaver.set(wid, []).get(wid)!).push(item);
  }
  if (byWeaver.size === 0) return;
  await runBounded([...byWeaver.entries()], 16, async ([weaverId, weaverItems]) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await db.transaction(async (tx) => {
          if (!(await tx.get<UserDoc>(COLLECTIONS.USERS, weaverId))) {
            console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "applyShippedWeaverStatsBatch.userMissing", weaverId }));
            return;
          }
          const toApply: ShippedWeaverStatInput[] = [];
          for (const it of weaverItems) {
            const existingPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, it.pkg._id);
            if (existingPkg) {
              if (existingPkg.weaverStatCountedAt !== undefined || existingPkg.assignedWeaverId !== weaverId || !COUNTABLE_PKG_STATUSES.has(existingPkg.status)) continue;
              const latched = await atomicPatchStateDoc(
                tx, COLLECTIONS.ORDER_PACKAGES, existingPkg._id,
                (cur) => cur.version === existingPkg.version && cur.weaverStatCountedAt === undefined && cur.assignedWeaverId === weaverId && COUNTABLE_PKG_STATUSES.has(cur.status),
                (cur) => ({ weaverStatCountedAt: it.shippedAtMs, version: cur.version + 1, updatedAt: Math.max(cur.updatedAt, it.shippedAtMs) }),
              );
              if (!latched.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "织女完单计数并发冲突");
            }
            toApply.push(it);
          }
          if (toApply.length === 0) return;
          const upd = await patchUserFieldsAtomic(tx, weaverId, (u) => buildShippedStatsPatch(u, toApply));
          if (!upd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "织女完单统计更新并发冲突");
        });
        return;
      } catch (err: unknown) {
        if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT && attempt < 3) continue;
        throw err;
      }
    }
  });
}
export async function updateWeaverSpeedFactorOnShipped(db: DbAdapter, pkg: OrderPackageDoc, shippedAtMs: number): Promise<number | null> {
  if (!pkg.assignedWeaverId || !Number.isFinite(shippedAtMs)) return null;
  await applyShippedWeaverStatsBatch(db, [{ pkg, shippedAtMs }]);
  if (!canSmooth(pkg)) return null;
  const user = await db.get<UserDoc>(COLLECTIONS.USERS, pkg.assignedWeaverId);
  if (!user) return null;
  const rawElapsedMs = shippedAtMs - pkg.acceptedAt!;
  return !Number.isFinite(rawElapsedMs) || rawElapsedMs <= 0 ? (Number.isFinite(user.speedFactor) && user.speedFactor > 0 ? user.speedFactor : 1.0) : user.speedFactor;
}
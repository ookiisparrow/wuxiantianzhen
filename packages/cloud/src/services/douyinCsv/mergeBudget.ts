import { COLLECTIONS, buildHorizonDateSet, computeWeaverFreeMin, normalizeDoudianShopId, type UserDoc } from "@wxtz/shared";
import { isCapacityEligibleWeaver, toCapacityWeaverInput } from "../../kit/capacity.ts";
import { getTypedConfig } from "../../kit/config.ts";
import type { DbAdapter } from "../../kit/db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "../../kit/eligibility.ts";

// M2-05 (anti-P0-2 #3): dynamically cap Douyin package merge minutes to strictly synced live weavers only.
export async function resolvePoolMergeMin(db: DbAdapter, now: number, fallbackMin: number, shopId?: string): Promise<number> {
  const [dispatchCfg, weavers] = await Promise.all([
    getTypedConfig(db, "dispatch"),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", pool: "live" }),
  ]);
  const targetShop = shopId?.trim() ? normalizeDoudianShopId(shopId) : undefined;
  const configuredHorizon = dispatchCfg?.douyinHorizonDays;
  const horizonDays = typeof configuredHorizon === "number" && Number.isSafeInteger(configuredHorizon) && configuredHorizon >= 1 && configuredHorizon <= 20 ? configuredHorizon : 5;
  const horizonDates = buildHorizonDateSet(now, horizonDays);
  let maxBudget = 0;
  for (const weaver of weavers) {
    if (!isCapacityEligibleWeaver(weaver, now)) continue;
    if ((weaver.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) continue;
    if ((weaver.shippingMode ?? "auto_pickup") !== "auto_pickup") continue;
    if (weaver.doudianAddrSyncState !== "synced") continue;
    if (targetShop && normalizeDoudianShopId(weaver.doudianShopId) !== targetShop) continue;
    const cap = { ...toCapacityWeaverInput(weaver, 0), acceptingOrders: true, pauseUntil: undefined, restDays: [] };
    maxBudget = Math.max(maxBudget, computeWeaverFreeMin(cap, { nowUtcMs: now, horizonDays, precomputedHorizonDates: horizonDates }));
  }
  return maxBudget > 0 ? Math.min(fallbackMin, maxBudget) : fallbackMin;
}

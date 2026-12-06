import { DAY_MS, formatCstYmd } from "./cst.ts";

/**
 * Pure time-horizon weaver capacity & safe sellable inventory algorithm.
 * Mirrors docs/07 §4.3 (CAPACITY_SPEC): slices net free minutes across styles + ready stock,
 * with `styleEnrollments` gating for limited special-material styles.
 */

export interface CapacityWeaverInput {
  userId: string;
  acceptingOrders: boolean;
  pauseUntil?: number;
  isStalledHead?: boolean;
  restDays: readonly string[];
  dailyCapacityMin: number;
  speedFactor: number; // clamped to [0.6, 1.3]
  backlogMin: number; // sum of totalMin for offered + making + photo_review
  certifiedStyleCodes?: readonly string[] | ReadonlySet<string>; // used when style.requiresEnrollment=true
}

export interface CapacityStyleInput {
  skuCode: string;
  standardMin: number;
  requiresEnrollment?: boolean;
}

export interface CapacityOptions {
  nowUtcMs: number;
  horizonDays: number; // e.g., 3 for mp_wechat (3-5 day ETA), custom for douyin_online
  safetyRatio?: number; // default 0.70
  responseRate?: number; // default 0.85 for static live stock recommendations
  /** Optional precomputed CST YYYY-MM-DD set for `[0, horizonDays)` to avoid repeated date formatting across many weavers. */
  precomputedHorizonDates?: ReadonlySet<string>;
}

export function clampSpeedFactor(v: number): number {
  if (!Number.isFinite(v)) return 1.0;
  return Math.min(1.3, Math.max(0.6, v));
}

export function buildHorizonDateSet(nowUtcMs: number, horizonDays: number): ReadonlySet<string> {
  const dates = new Set<string>();
  if (!Number.isFinite(nowUtcMs) || !Number.isFinite(horizonDays) || horizonDays <= 0) {
    return dates;
  }
  const days = Math.floor(horizonDays);
  for (let d = 0; d < days; d++) {
    dates.add(formatCstYmd(nowUtcMs + d * DAY_MS));
  }
  return dates;
}

export function countRestDaysInHorizon(
  restDays: readonly string[] | undefined,
  nowUtcMs: number,
  horizonDays: number,
  precomputedHorizonDates?: ReadonlySet<string>,
): number {
  if (!Number.isFinite(horizonDays) || horizonDays <= 0 || !restDays || restDays.length === 0) return 0;
  if (precomputedHorizonDates) {
    if (precomputedHorizonDates.size === 0) return 0;
    const seen = new Set<string>();
    let count = 0;
    for (const day of restDays) {
      if (precomputedHorizonDates.has(day) && !seen.has(day)) {
        seen.add(day);
        count++;
      }
    }
    return count;
  }
  const set = new Set(restDays);
  let count = 0;
  for (let d = 0; d < horizonDays; d++) {
    const ymd = formatCstYmd(nowUtcMs + d * DAY_MS);
    if (set.has(ymd)) count++;
  }
  return count;
}

export function computeWeaverFreeMin(w: CapacityWeaverInput, opts: CapacityOptions): number {
  if (!w.acceptingOrders) return 0;
  if (w.pauseUntil && w.pauseUntil > opts.nowUtcMs) return 0;
  if (w.isStalledHead) return 0;
  if (!Number.isFinite(w.dailyCapacityMin) || w.dailyCapacityMin <= 0) return 0;
  if (!Number.isFinite(opts.horizonDays) || opts.horizonDays <= 0) return 0;

  const restCount = countRestDaysInHorizon(
    w.restDays,
    opts.nowUtcMs,
    opts.horizonDays,
    opts.precomputedHorizonDates,
  );
  const activeDays = Math.max(0, opts.horizonDays - restCount);
  if (activeDays === 0) return 0;

  const safety = opts.safetyRatio !== undefined && Number.isFinite(opts.safetyRatio) ? Math.max(0, opts.safetyRatio) : 0.7;
  const speed = clampSpeedFactor(w.speedFactor);
  const backlog = Number.isFinite(w.backlogMin) ? Math.max(0, w.backlogMin) : 0;
  const grossBudgetMin = Math.floor(activeDays * w.dailyCapacityMin * speed * safety);
  return Math.max(0, grossBudgetMin - backlog);
}

export function computeWeaverStyleUnits(
  w: CapacityWeaverInput,
  style: CapacityStyleInput,
  freeMinOverride?: number,
  opts?: CapacityOptions,
): { timeUnits: number; units: number } {
  if (!Number.isFinite(style.standardMin) || style.standardMin <= 0) return { timeUnits: 0, units: 0 };
  if (style.requiresEnrollment) {
    const certs = w.certifiedStyleCodes;
    const isCertified = certs instanceof Set ? certs.has(style.skuCode) : Array.isArray(certs) && certs.includes(style.skuCode);
    if (!isCertified) {
      return { timeUnits: 0, units: 0 };
    }
  }

  const rawFree = freeMinOverride ?? (opts ? computeWeaverFreeMin(w, opts) : 0);
  const freeMin = Number.isFinite(rawFree) ? Math.max(0, rawFree) : 0;
  const timeUnits = Math.max(0, Math.floor(freeMin / style.standardMin));
  return { timeUnits, units: timeUnits };
}

function safeNonNegativeWeight(v: number): number {
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Computes safe sellable quantities for one or multiple styles sharing the same weaver pool
 * (e.g., Douyin live broadcast with split ratios like 70% Style A + 30% Style B),
 * guaranteeing a weaver's free minutes are never double-sold across styles.
 */
export function computeSafeLiveStockPlan(
  weavers: readonly CapacityWeaverInput[],
  allocations: ReadonlyArray<{
    style: CapacityStyleInput;
    shareWeight: number; // e.g. 70 for 70%, 30 for 30%
    availableReadyStock: number;
  }>,
  opts: CapacityOptions,
): Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }> {
  const totalWeight = allocations.reduce((acc, a) => acc + safeNonNegativeWeight(a.shareWeight), 0);
  const responseRate =
    opts.responseRate !== undefined && Number.isFinite(opts.responseRate) && opts.responseRate >= 0
      ? opts.responseRate
      : 0.85;
  const result: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }> = {};

  const rawUnitsBySku: Record<string, number> = {};
  for (const alloc of allocations) rawUnitsBySku[alloc.style.skuCode] = 0;

  if (totalWeight > 0 && weavers.length > 0) {
    const horizonDates = opts.precomputedHorizonDates ?? buildHorizonDateSet(opts.nowUtcMs, opts.horizonDays);
    const sharedOpts: CapacityOptions = { ...opts, precomputedHorizonDates: horizonDates };

    for (const w of weavers) {
      const totalFree = computeWeaverFreeMin(w, sharedOpts);
      if (totalFree <= 0) continue;

      for (const alloc of allocations) {
        const wgt = safeNonNegativeWeight(alloc.shareWeight);
        if (wgt <= 0) continue;
        const sliceMin = Math.floor((totalFree * wgt) / totalWeight);
        const { units } = computeWeaverStyleUnits(w, alloc.style, sliceMin);
        if (units > 0) {
          rawUnitsBySku[alloc.style.skuCode] = (rawUnitsBySku[alloc.style.skuCode] ?? 0) + units;
        }
      }
    }
  }

  for (const alloc of allocations) {
    const sku = alloc.style.skuCode;
    const readyStock = Number.isFinite(alloc.availableReadyStock)
      ? Math.max(0, Math.floor(alloc.availableReadyStock))
      : 0;
    const craftCapacity = Math.floor((rawUnitsBySku[sku] ?? 0) * responseRate);
    result[sku] = {
      readyStock,
      craftCapacity,
      totalSafeQty: readyStock + craftCapacity,
    };
  }
  return result;
}

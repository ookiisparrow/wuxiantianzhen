import { DAY_MS, formatCstYmd } from "./cst.ts";
import { AppError, ERROR_CODES } from "./errors.ts";
const MAX_HORIZON_DAYS = 365;
function normalizeHorizonDays(horizonDays: number): number {
  const floored = Math.floor(horizonDays);
  if (!Number.isFinite(horizonDays) || floored < 1 || horizonDays > MAX_HORIZON_DAYS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `horizonDays must be a finite number in [1, ${MAX_HORIZON_DAYS}], got: ${horizonDays}`);
  }
  return floored;
}
export interface CapacityWeaverInput {
  userId: string;
  acceptingOrders: boolean;
  pauseUntil?: number;
  isStalledHead?: boolean;
  restDays: readonly string[];
  dailyCapacityMin: number;
  speedFactor: number;
  backlogMin: number;
  certifiedStyleCodes?: readonly string[] | ReadonlySet<string>;
}
export interface CapacityStyleInput { skuCode: string; standardMin: number; requiresEnrollment?: boolean }
export interface CapacityOptions {
  nowUtcMs: number;
  horizonDays: number;
  safetyRatio?: number;
  responseRate?: number;
  precomputedHorizonDates?: ReadonlySet<string>;
}
export const clampSpeedFactor = (v: number): number => (Number.isFinite(v) ? Math.min(1.3, Math.max(0.6, v)) : 1.0);
export function buildHorizonDateSet(nowUtcMs: number, horizonDays: number): ReadonlySet<string> {
  const days = normalizeHorizonDays(horizonDays);
  const dates = new Set<string>();
  if (Number.isFinite(nowUtcMs)) {
    for (let d = 0; d < days; d++) dates.add(formatCstYmd(nowUtcMs + d * DAY_MS));
  }
  return dates;
}
export function countRestDaysInHorizon(
  restDays: readonly string[] | undefined,
  nowUtcMs: number,
  horizonDays: number,
  precomputedHorizonDates?: ReadonlySet<string>,
): number {
  const days = normalizeHorizonDays(horizonDays);
  if (!restDays?.length) return 0;
  const horizon = precomputedHorizonDates ?? buildHorizonDateSet(nowUtcMs, days);
  if (horizon.size === 0) return 0;
  const seen = new Set<string>();
  for (const day of restDays) if (horizon.has(day)) seen.add(day);
  return seen.size;
}
export function computeWeaverFreeMin(w: CapacityWeaverInput, opts: CapacityOptions): number {
  const days = normalizeHorizonDays(opts.horizonDays);
  if (!w.acceptingOrders || (w.pauseUntil && w.pauseUntil > opts.nowUtcMs) || w.isStalledHead || !Number.isFinite(w.dailyCapacityMin) || w.dailyCapacityMin <= 0) {
    return 0;
  }
  const activeDays = Math.max(0, days - countRestDaysInHorizon(w.restDays, opts.nowUtcMs, days, opts.precomputedHorizonDates));
  if (activeDays === 0) return 0;
  const safety = opts.safetyRatio !== undefined && Number.isFinite(opts.safetyRatio) ? Math.max(0, opts.safetyRatio) : 0.7;
  const backlog = Number.isFinite(w.backlogMin) ? Math.max(0, w.backlogMin) : 0;
  return Math.max(0, Math.floor(activeDays * w.dailyCapacityMin * clampSpeedFactor(w.speedFactor) * safety) - backlog);
}
export function computeWeaverStyleUnits(
  w: CapacityWeaverInput,
  style: CapacityStyleInput,
  freeMinOverride?: number,
  opts?: CapacityOptions,
): { units: number } {
  if (!Number.isFinite(style.standardMin) || style.standardMin <= 0) return { units: 0 };
  if (style.requiresEnrollment) {
    const c = w.certifiedStyleCodes;
    if (!(c instanceof Set ? c.has(style.skuCode) : Array.isArray(c) && c.includes(style.skuCode))) return { units: 0 };
  }
  const rawFree = freeMinOverride ?? (opts ? computeWeaverFreeMin(w, opts) : 0);
  return { units: Math.max(0, Math.floor((Number.isFinite(rawFree) ? Math.max(0, rawFree) : 0) / style.standardMin)) };
}
export function computeSafeLiveStockPlan(
  weavers: readonly CapacityWeaverInput[],
  allocations: ReadonlyArray<{ style: CapacityStyleInput; shareWeight: number; availableReadyStock: number }>,
  opts: CapacityOptions,
): Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }> {
  const days = normalizeHorizonDays(opts.horizonDays);
  const posWeight = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const responseRate = opts.responseRate !== undefined && Number.isFinite(opts.responseRate) && opts.responseRate >= 0 ? opts.responseRate : 0.85;
  const poolMinBySku: Record<string, number> = Object.fromEntries(allocations.map((a) => [a.style.skuCode, 0]));
  const maxFeasibleUnitsBySku: Record<string, number> = Object.fromEntries(allocations.map((a) => [a.style.skuCode, 0]));

  const totalWeight = allocations.reduce((acc, a) => acc + posWeight(a.shareWeight), 0);

  if (weavers.length > 0 && allocations.length > 0 && totalWeight > 0) {
    const sharedOpts: CapacityOptions = { ...opts, horizonDays: days, precomputedHorizonDates: opts.precomputedHorizonDates ?? buildHorizonDateSet(opts.nowUtcMs, days) };
    for (const w of weavers) {
      const totalFree = computeWeaverFreeMin(w, sharedOpts);
      if (totalFree <= 0) continue;
      for (const alloc of allocations) {
        const wgt = posWeight(alloc.shareWeight);
        if (wgt <= 0 || !Number.isFinite(alloc.style.standardMin) || alloc.style.standardMin <= 0) continue;
        const { units: maxUnits } = computeWeaverStyleUnits(w, alloc.style, totalFree);
        if (maxUnits <= 0) continue;
        const allocatedMin = Math.min((totalFree * wgt) / totalWeight, maxUnits * alloc.style.standardMin);
        poolMinBySku[alloc.style.skuCode] = (poolMinBySku[alloc.style.skuCode] ?? 0) + allocatedMin;
        maxFeasibleUnitsBySku[alloc.style.skuCode] = (maxFeasibleUnitsBySku[alloc.style.skuCode] ?? 0) + maxUnits;
      }
    }
  }

  const result: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }> = {};
  for (const alloc of allocations) {
    const sku = alloc.style.skuCode;
    const readyStock = Number.isFinite(alloc.availableReadyStock) ? Math.max(0, Math.floor(alloc.availableReadyStock)) : 0;
    const rawUnits = Number.isFinite(alloc.style.standardMin) && alloc.style.standardMin > 0
      ? Math.min(maxFeasibleUnitsBySku[sku] ?? 0, Math.floor((poolMinBySku[sku] ?? 0) / alloc.style.standardMin))
      : 0;
    const craftCapacity = Math.floor(rawUnits * responseRate);
    result[sku] = { readyStock, craftCapacity, totalSafeQty: readyStock + craftCapacity };
  }
  return result;
}
export interface UnassignedBacklogDemand {
  totalMin: number;
  requiredEnrollmentSkus?: readonly string[];
}
export function allocateUnassignedBacklogToWeavers(
  weavers: readonly CapacityWeaverInput[],
  demands: readonly UnassignedBacklogDemand[],
  opts: CapacityOptions,
): CapacityWeaverInput[] {
  if (weavers.length === 0 || demands.length === 0) return [...weavers];
  const days = normalizeHorizonDays(opts.horizonDays);
  const sharedOpts: CapacityOptions = { ...opts, horizonDays: days, precomputedHorizonDates: opts.precomputedHorizonDates ?? buildHorizonDateSet(opts.nowUtcMs, days) };
  const slots = weavers.map((w) => {
    const certSet = w.certifiedStyleCodes instanceof Set
      ? w.certifiedStyleCodes
      : Array.isArray(w.certifiedStyleCodes)
        ? new Set(w.certifiedStyleCodes)
        : null;
    return {
      input: w,
      certSet,
      freeMin: computeWeaverFreeMin(w, sharedOpts),
      extraBacklog: 0,
    };
  });
  const ordered = demands
    .filter((d) => Number.isFinite(d.totalMin) && d.totalMin > 0)
    .map((d) => ({
      totalMin: Math.ceil(d.totalMin),
      reqSkus: d.requiredEnrollmentSkus?.filter(Boolean) ?? [],
    }))
    .sort((a, b) => (b.reqSkus.length > 0 ? 1 : 0) - (a.reqSkus.length > 0 ? 1 : 0) || b.totalMin - a.totalMin);

  for (const item of ordered) {
    let remaining = item.totalMin;
    while (remaining > 0) {
      let bestIdx = -1;
      let bestFree = 0;
      for (let i = 0; i < slots.length; i++) {
        const s = slots[i]!;
        if (s.freeMin <= 0) continue;
        if (item.reqSkus.length > 0 && (!s.certSet || item.reqSkus.some((sku) => !s.certSet!.has(sku)))) continue;
        if (s.freeMin > bestFree) {
          bestFree = s.freeMin;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) break;
      const chosen = slots[bestIdx]!;
      const take = Math.min(chosen.freeMin, remaining);
      chosen.freeMin -= take;
      chosen.extraBacklog += take;
      remaining -= take;
    }
  }

  return slots.map((s) => (s.extraBacklog > 0 ? { ...s.input, backlogMin: s.input.backlogMin + s.extraBacklog } : s.input));
}

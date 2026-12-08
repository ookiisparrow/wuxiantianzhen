import { DAY_MS, formatCstYmd } from "./cst.ts";
import { AppError, ERROR_CODES } from "./errors.ts";

const MAX_HORIZON_DAYS = 365;

function normalizeHorizonDays(horizonDays: number): number {
  const floored = Math.floor(horizonDays);
  if (!Number.isFinite(horizonDays) || floored < 1 || horizonDays > MAX_HORIZON_DAYS) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `horizonDays must be a finite number in [1, ${MAX_HORIZON_DAYS}], got: ${horizonDays}`,
    );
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

export interface CapacityStyleInput {
  skuCode: string;
  standardMin: number;
  requiresEnrollment?: boolean;
}

export interface CapacityOptions {
  nowUtcMs: number;
  horizonDays: number;
  safetyRatio?: number;
  responseRate?: number;
  precomputedHorizonDates?: ReadonlySet<string>;
}

export function clampSpeedFactor(v: number): number {
  return Number.isFinite(v) ? Math.min(1.3, Math.max(0.6, v)) : 1.0;
}

export function buildHorizonDateSet(nowUtcMs: number, horizonDays: number): ReadonlySet<string> {
  const days = normalizeHorizonDays(horizonDays);
  const dates = new Set<string>();
  if (!Number.isFinite(nowUtcMs)) return dates;
  for (let d = 0; d < days; d++) dates.add(formatCstYmd(nowUtcMs + d * DAY_MS));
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
  for (const day of restDays) {
    if (horizon.has(day)) seen.add(day);
  }
  return seen.size;
}

export function computeWeaverFreeMin(w: CapacityWeaverInput, opts: CapacityOptions): number {
  const days = normalizeHorizonDays(opts.horizonDays);
  if (
    !w.acceptingOrders ||
    (w.pauseUntil && w.pauseUntil > opts.nowUtcMs) ||
    w.isStalledHead ||
    !Number.isFinite(w.dailyCapacityMin) ||
    w.dailyCapacityMin <= 0
  ) {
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
    const certs = w.certifiedStyleCodes;
    const ok = certs instanceof Set ? certs.has(style.skuCode) : Array.isArray(certs) && certs.includes(style.skuCode);
    if (!ok) return { units: 0 };
  }
  const rawFree = freeMinOverride ?? (opts ? computeWeaverFreeMin(w, opts) : 0);
  const freeMin = Number.isFinite(rawFree) ? Math.max(0, rawFree) : 0;
  return { units: Math.max(0, Math.floor(freeMin / style.standardMin)) };
}

export function computeSafeLiveStockPlan(
  weavers: readonly CapacityWeaverInput[],
  allocations: ReadonlyArray<{
    style: CapacityStyleInput;
    shareWeight: number;
    availableReadyStock: number;
  }>,
  opts: CapacityOptions,
): Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }> {
  const days = normalizeHorizonDays(opts.horizonDays);
  const posWeight = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const totalWeight = allocations.reduce((acc, a) => acc + posWeight(a.shareWeight), 0);
  const responseRate =
    opts.responseRate !== undefined && Number.isFinite(opts.responseRate) && opts.responseRate >= 0
      ? opts.responseRate
      : 0.85;

  const rawUnitsBySku: Record<string, number> = {};
  for (const alloc of allocations) rawUnitsBySku[alloc.style.skuCode] = 0;

  if (totalWeight > 0 && weavers.length > 0) {
    const sharedOpts: CapacityOptions = {
      ...opts,
      horizonDays: days,
      precomputedHorizonDates: opts.precomputedHorizonDates ?? buildHorizonDateSet(opts.nowUtcMs, days),
    };
    for (const w of weavers) {
      const totalFree = computeWeaverFreeMin(w, sharedOpts);
      if (totalFree <= 0) continue;
      for (const alloc of allocations) {
        const wgt = posWeight(alloc.shareWeight);
        if (wgt <= 0) continue;
        const { units } = computeWeaverStyleUnits(w, alloc.style, Math.floor((totalFree * wgt) / totalWeight));
        if (units > 0) rawUnitsBySku[alloc.style.skuCode] = (rawUnitsBySku[alloc.style.skuCode] ?? 0) + units;
      }
    }
  }

  const result: Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number }> = {};
  for (const alloc of allocations) {
    const sku = alloc.style.skuCode;
    const readyStock = Number.isFinite(alloc.availableReadyStock) ? Math.max(0, Math.floor(alloc.availableReadyStock)) : 0;
    const craftCapacity = Math.floor((rawUnitsBySku[sku] ?? 0) * responseRate);
    result[sku] = { readyStock, craftCapacity, totalSafeQty: readyStock + craftCapacity };
  }
  return result;
}

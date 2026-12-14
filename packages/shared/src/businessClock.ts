import { CST_OFFSET_MS, DAY_MS, HOUR_MS, MINUTE_MS, addAwakeHoursCst, toCstDate } from "./cst.ts";

export { addAwakeHoursCst };

export const HHMM_CST_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const PICKUP_OPEN_HOUR_CST = 8;
export const PICKUP_OPEN_MINUTE_CST = 30;
export const PICKUP_OPEN_MINUTE_OF_DAY_CST = PICKUP_OPEN_HOUR_CST * 60 + PICKUP_OPEN_MINUTE_CST;
export const PICKUP_OPEN_HHMM_CST = "08:30";

export const PICKUP_CLOSE_HOUR_CST = 17;
export const PICKUP_CLOSE_MINUTE_CST = 30;
export const PICKUP_CLOSE_MINUTE_OF_DAY_CST = PICKUP_CLOSE_HOUR_CST * 60 + PICKUP_CLOSE_MINUTE_CST;
export const PICKUP_CLOSE_HHMM_CST = "17:30";

export const PICKUP_DAILY_DURATION_MS =
  (PICKUP_CLOSE_MINUTE_OF_DAY_CST - PICKUP_OPEN_MINUTE_OF_DAY_CST) * MINUTE_MS;

export const PICKUP_BUSINESS_HOURS_CST = Object.freeze({
  start: PICKUP_OPEN_HHMM_CST,
  end: PICKUP_CLOSE_HHMM_CST,
  openHour: PICKUP_OPEN_HOUR_CST,
  openMinute: PICKUP_OPEN_MINUTE_CST,
  openMinuteOfDay: PICKUP_OPEN_MINUTE_OF_DAY_CST,
  closeHour: PICKUP_CLOSE_HOUR_CST,
  closeMinute: PICKUP_CLOSE_MINUTE_CST,
  closeMinuteOfDay: PICKUP_CLOSE_MINUTE_OF_DAY_CST,
});

export const DEFAULT_DISPATCH_WINDOW_START_CST = "08:00";
export const DEFAULT_DISPATCH_WINDOW_END_CST = "21:00";

export const DEFAULT_RECONCILE_TIME_CST = "09:30";
export const DEFAULT_MORNING_DISPATCH_WAVE_CST = "10:30";
export const DEFAULT_FINAL_DISPATCH_WAVE_CST = "15:30";

export const DEFAULT_DISPATCH_WAVE_TIMES_CST = Object.freeze({
  reconcile: DEFAULT_RECONCILE_TIME_CST,
  morningDispatch: DEFAULT_MORNING_DISPATCH_WAVE_CST,
  finalDispatch: DEFAULT_FINAL_DISPATCH_WAVE_CST,
});

export const STANDARD_PICKUP_CUTOFF_HOUR_CST = 15;
export const STANDARD_PICKUP_CUTOFF_MINUTE_CST = 25;
export const STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST =
  STANDARD_PICKUP_CUTOFF_HOUR_CST * 60 + STANDARD_PICKUP_CUTOFF_MINUTE_CST;
export const STANDARD_PICKUP_CUTOFF_HHMM_CST = "15:25";
export const STANDARD_PICKUP_ETA_HOUR_CST = 17;
export const STANDARD_PICKUP_ETA_MINUTE_CST = 0;

export const JD_URGENT_CUTOFF_HOUR_CST = 18;
export const JD_URGENT_CUTOFF_MINUTE_CST = 0;
export const JD_URGENT_CUTOFF_LEAD_MINUTES = 10;

export const AUTO_RESHIP_OVERDUE_PICKUP_HOURS = 6;

export function parseCstHmToMinutes(hm: string): number | null {
  if (typeof hm !== "string" || !HHMM_CST_RE.test(hm)) return null;
  const [h, m] = hm.split(":").map(Number) as [number, number];
  return h * 60 + m;
}

export function isWithinDispatchWindowInclusiveCst(
  nowUtcMs: number,
  startHHMM: string = DEFAULT_DISPATCH_WINDOW_START_CST,
  endHHMM: string = DEFAULT_DISPATCH_WINDOW_END_CST,
): boolean {
  const s = parseCstHmToMinutes(startHHMM);
  const e = parseCstHmToMinutes(endHHMM);
  if (s === null || e === null || s >= e) return true;
  if (!Number.isFinite(nowUtcMs)) return false;
  const cst = toCstDate(nowUtcMs);
  const cur = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  return cur >= s && cur <= e;
}

export function isWithinPickupHoursCst(nowMs: number): boolean {
  return isWithinDispatchWindowInclusiveCst(nowMs, PICKUP_OPEN_HHMM_CST, PICKUP_CLOSE_HHMM_CST);
}

function cstDayStartUtcMs(utcMs: number): number {
  const c = toCstDate(utcMs);
  return Date.UTC(c.getUTCFullYear(), c.getUTCMonth(), c.getUTCDate()) - CST_OFFSET_MS;
}

function pickupOverlapMsForCstDay(dayStartUtcMs: number, fromMs: number, toMs: number): number {
  const winStart = dayStartUtcMs + PICKUP_OPEN_MINUTE_OF_DAY_CST * MINUTE_MS;
  const winEnd = dayStartUtcMs + PICKUP_CLOSE_MINUTE_OF_DAY_CST * MINUTE_MS;
  const lo = Math.max(fromMs, winStart);
  const hi = Math.min(toMs, winEnd);
  return hi > lo ? hi - lo : 0;
}

export function elapsedPickupHoursCst(fromMs: number, toMs: number): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return 0;
  const startDay = cstDayStartUtcMs(fromMs);
  const endDay = cstDayStartUtcMs(toMs);
  if (startDay === endDay) {
    return pickupOverlapMsForCstDay(startDay, fromMs, toMs) / HOUR_MS;
  }
  const fullMiddleDays = Math.max(0, Math.round((endDay - startDay) / DAY_MS) - 1);
  const totalMs =
    pickupOverlapMsForCstDay(startDay, fromMs, toMs) +
    fullMiddleDays * PICKUP_DAILY_DURATION_MS +
    pickupOverlapMsForCstDay(endDay, fromMs, toMs);
  return totalMs / HOUR_MS;
}

export function isUrgentRelayAllowed(nowMs: number, eligibleAtMs: number): boolean {
  if (!Number.isFinite(nowMs) || !Number.isFinite(eligibleAtMs)) return false;
  return eligibleAtMs <= nowMs;
}

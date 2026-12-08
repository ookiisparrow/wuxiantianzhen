import { AppError, ERROR_CODES } from "./errors.ts";

export const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;

export const toCstDate = (utcMs: number): Date => new Date(utcMs + CST_OFFSET_MS);

export function formatCstYmd(utcMs: number): string {
  const d = toCstDate(utcMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

export const formatCstCompactYmd = (utcMs: number): string => formatCstYmd(utcMs).replace(/-/g, "");

export function cstMonthBounds(utcMs: number): { startUtcMs: number; endUtcMs: number } {
  const cst = toCstDate(utcMs);
  return {
    startUtcMs: Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), 1) - CST_OFFSET_MS,
    endUtcMs: Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth() + 1, 1) - CST_OFFSET_MS,
  };
}

export function formatCstWeekKey(utcMs: number): string {
  const d = toCstDate(utcMs);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  target.setUTCDate(target.getUTCDate() + 4 - (target.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((target.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${target.getUTCFullYear()}W${String(weekNo).padStart(2, "0")}`;
}

export function addAwakeHoursCst(startUtcMs: number, awakeHours: number): number {
  if (!Number.isFinite(startUtcMs) || !Number.isFinite(awakeHours)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "addAwakeHoursCst requires finite startUtcMs and awakeHours");
  }
  if (awakeHours <= 0) return startUtcMs;
  let remainingMs = awakeHours * HOUR_MS;
  let cursor = startUtcMs;

  while (remainingMs > 0) {
    const cst = toCstDate(cursor);
    if (cst.getUTCHours() < 8) {
      cursor = Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate(), 8) - CST_OFFSET_MS;
      continue;
    }
    const nextMidnight = Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() + 1) - CST_OFFSET_MS;
    const msUntilSleep = nextMidnight - cursor;
    if (remainingMs <= msUntilSleep) return cursor + remainingMs;
    remainingMs -= msUntilSleep;
    cursor = nextMidnight;
  }
  return cursor;
}

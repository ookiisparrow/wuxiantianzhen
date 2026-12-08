import { CST_OFFSET_MS, HOUR_MS, MINUTE_MS, toCstDate } from "./cst.ts";
import type { OrderPackageDoc } from "./schemas.ts";

export const REGION_PROTECT_WINDOW_MS = 2 * HOUR_MS;
export const EARLY_MAKE_REFUND_WINDOW_MS = 30 * MINUTE_MS;
export const URGENT_BREAK_PROTECT_HORIZON_MS = 48 * HOUR_MS;
export const URGENT_JD_RELAY_HORIZON_MS = 18 * HOUR_MS;
export const AUTO_RESHIP_MAX_COUNT = 1;
export const CARRIER_AUTO_BLOCK_THRESHOLD = 2;

export type DoudianInternalFlagColor = "none" | "yellow" | "red" | "green";

export interface DoudianPickupSchedule {
  dispatchEligibleAt: number;
  preferJdUrgentRelay: boolean;
  expectedPickupText: string;
  isDeferredToTomorrow: boolean;
  cutoffMinuteOfDayCst: number;
}

const URGENT_RISK_TAG_RE = /催发货|明日达|优先发货|超时未发货|客服承诺早发货/;
const PRE_DISPATCH_HOLD_TAG_RE = /双地址|地址不详|已改地址/;
const DEFER_DISPATCH_TAG_RE = /推迟发货|预约发货/;

function cstDayStartUtcMs(utcMs: number): number {
  const cst = toCstDate(utcMs);
  return Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate()) - CST_OFFSET_MS;
}

function formatCstClockLabel(hour: number, minute: number): string {
  const period = hour >= 18 ? "今晚" : hour >= 12 ? "今天下午" : "今天上午";
  const displayHour = hour > 12 ? hour - 12 : hour;
  if (minute === 30) return `${period} ${displayHour} 点半前`;
  if (minute === 0) return `${period} ${displayHour} 点前`;
  return `${period} ${displayHour}:${String(minute).padStart(2, "0")} 前`;
}

/**
 * Computes the deterministic auto-dispatch eligibility time and plain-language weaver ETA
 * given Doudian's 17:00 standard cutoff (08:30-16:45 live window) and dynamic JD evening cutoff.
 */
export function computeDoudianPickupSchedule(params: {
  nowUtcMs: number;
  promisedShipDeadlineAt?: number;
  standardCutoffHourCst?: number;
  standardCutoffMinuteCst?: number;
  jdCutoffHourCst?: number;
  jdCutoffMinuteCst?: number;
}): DoudianPickupSchedule {
  const now = params.nowUtcMs;
  const cst = toCstDate(now);
  const minuteOfDay = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  const dayStart = cstDayStartUtcMs(now);

  const openMinute = 8 * 60 + 30; // 08:30 CST
  const stdCutoffHour = params.standardCutoffHourCst ?? 17;
  const stdCutoffMin = params.standardCutoffMinuteCst ?? 0;
  const stdOrderStopMinute = stdCutoffHour * 60 + stdCutoffMin - 15; // 16:45 CST default

  const jdCutoffHour = params.jdCutoffHourCst ?? 18;
  const jdCutoffMin = params.jdCutoffMinuteCst ?? 0;
  const jdOrderStopMinute = jdCutoffHour * 60 + jdCutoffMin - 10; // 10 min safety buffer

  if (minuteOfDay < openMinute) {
    return {
      dispatchEligibleAt: dayStart + openMinute * MINUTE_MS,
      preferJdUrgentRelay: false,
      expectedPickupText: "预计今天上午 9 点后快递员上门取件",
      isDeferredToTomorrow: false,
      cutoffMinuteOfDayCst: stdOrderStopMinute,
    };
  }

  if (minuteOfDay <= stdOrderStopMinute) {
    return {
      dispatchEligibleAt: now,
      preferJdUrgentRelay: false,
      expectedPickupText: `预计${formatCstClockLabel(stdCutoffHour, stdCutoffMin)}快递员上门取件`,
      isDeferredToTomorrow: false,
      cutoffMinuteOfDayCst: stdOrderStopMinute,
    };
  }

  const isUrgentEvening =
    typeof params.promisedShipDeadlineAt === "number" &&
    Number.isFinite(params.promisedShipDeadlineAt) &&
    params.promisedShipDeadlineAt - now < URGENT_JD_RELAY_HORIZON_MS;

  if (isUrgentEvening && minuteOfDay <= jdOrderStopMinute) {
    return {
      dispatchEligibleAt: now,
      preferJdUrgentRelay: true,
      expectedPickupText: `加急单，预计${formatCstClockLabel(jdCutoffHour, jdCutoffMin)}京东快递员上门取件`,
      isDeferredToTomorrow: false,
      cutoffMinuteOfDayCst: jdOrderStopMinute,
    };
  }

  return {
    dispatchEligibleAt: dayStart + (24 * 60 + openMinute) * MINUTE_MS,
    preferJdUrgentRelay: false,
    expectedPickupText: "今天快递已下班，已为您约好明天上午上门取件",
    isDeferredToTomorrow: true,
    cutoffMinuteOfDayCst: stdOrderStopMinute,
  };
}

export function isUrgentBreakRegionProtect(
  pkg: Pick<OrderPackageDoc, "promisedShipDeadlineAt" | "doudianRiskTags">,
  nowUtcMs: number,
): boolean {
  if (pkg.doudianRiskTags?.some((t) => URGENT_RISK_TAG_RE.test(t))) return true;
  if (typeof pkg.promisedShipDeadlineAt === "number" && Number.isFinite(pkg.promisedShipDeadlineAt)) {
    return pkg.promisedShipDeadlineAt - nowUtcMs <= URGENT_BREAK_PROTECT_HORIZON_MS;
  }
  return false;
}

export function classifyDoudianPreDispatchAction(params: {
  buyerNote?: string;
  doudianRiskTags?: readonly string[];
}): "hold_for_review" | "defer_dispatch" | "dispatch_now" {
  const note = (params.buyerNote ?? "").trim();
  const tags = params.doudianRiskTags ?? [];
  if (note.length > 0 || tags.some((t) => PRE_DISPATCH_HOLD_TAG_RE.test(t))) return "hold_for_review";
  if (tags.some((t) => DEFER_DISPATCH_TAG_RE.test(t))) return "defer_dispatch";
  return "dispatch_now";
}

/**
 * Pure internal 4-color Doudian flag (never prints on buyer paper labels, syncs to Feige & mobile app):
 * - none: not yet started making
 * - yellow: standard order in making / QC
 * - red: customized (non-7d-returnable) order in making / QC
 * - green: sealed / ready for courier pickup
 */
export function computeDesiredDoudianFlagColor(
  pkg: Pick<OrderPackageDoc, "status" | "doudianRiskTags">,
  isCustomized = false,
): DoudianInternalFlagColor {
  if (pkg.status === "awaiting_seal" || pkg.status === "ready_to_ship") return "green";
  if (pkg.status === "making" || pkg.status === "photo_review") {
    const customFlag = isCustomized || Boolean(pkg.doudianRiskTags?.some((t) => /定制|直绣/.test(t)));
    return customFlag ? "red" : "yellow";
  }
  return "none";
}

export function formatTrackingLast4(trackingNo?: string): string {
  const clean = (trackingNo ?? "").trim();
  if (!clean) return "";
  return clean.length >= 4 ? clean.slice(-4) : clean;
}

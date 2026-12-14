import {
  JD_URGENT_CUTOFF_HOUR_CST,
  JD_URGENT_CUTOFF_LEAD_MINUTES,
  JD_URGENT_CUTOFF_MINUTE_CST,
  PICKUP_OPEN_MINUTE_OF_DAY_CST,
  STANDARD_PICKUP_CUTOFF_HOUR_CST,
  STANDARD_PICKUP_CUTOFF_MINUTE_CST,
  STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST,
  STANDARD_PICKUP_ETA_HOUR_CST,
  STANDARD_PICKUP_ETA_MINUTE_CST,
} from "./businessClock.ts";
import { CST_OFFSET_MS, HOUR_MS, MINUTE_MS, toCstDate } from "./cst.ts";
import type { OrderPackageDoc } from "./schemas.ts";
export const REGION_PROTECT_WINDOW_MS = 2 * HOUR_MS;
export const EARLY_MAKE_REFUND_WINDOW_MS = 30 * MINUTE_MS;
export const URGENT_BREAK_PROTECT_HORIZON_MS = 48 * HOUR_MS;
export const URGENT_JD_RELAY_HORIZON_MS = 18 * HOUR_MS;
export const OPEN_PICKUP_URGENT_BUFFER_MS = 3 * HOUR_MS;
export const AUTO_RESHIP_NEAR_DEADLINE_MIN_WAIT_MS = 90 * MINUTE_MS;
export const AUTO_RESHIP_JD_NEAR_DEADLINE_MIN_WAIT_MS = 3 * HOUR_MS;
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
const PRE_DISPATCH_HOLD_TAG_RE = /双地址|地址不详|改址|改地址|已改地址|修改地址|地址修改|地址变更|转寄|换地址|地址异常|超区|停发|不可达|平台风控|拦截|modify_addr|address_modify/i;
const DEFER_DISPATCH_TAG_RE = /推迟发货|预约发货/;
export function hasUrgentDoudianRiskTag(tags?: readonly string[]): boolean {
  return Boolean(tags?.some((t) => URGENT_RISK_TAG_RE.test(String(t ?? ""))));
}
function formatCstClockLabel(hour: number, minute: number): string {
  const period = hour >= 18 ? "今晚" : hour >= 12 ? "今天下午" : "今天上午";
  const displayHour = hour > 12 ? hour - 12 : hour;
  return minute === 30 ? `${period} ${displayHour} 点半前`
    : minute === 0 ? `${period} ${displayHour} 点前`
    : `${period} ${displayHour}:${String(minute).padStart(2, "0")} 前`;
}
export function computeDoudianPickupSchedule(params: {
  nowUtcMs: number;
  promisedShipDeadlineAt?: number;
  doudianRiskTags?: readonly string[];
  standardCutoffHourCst?: number;
  standardCutoffMinuteCst?: number;
  jdCutoffHourCst?: number;
  jdCutoffMinuteCst?: number;
}): DoudianPickupSchedule {
  const now = params.nowUtcMs;
  const cst = toCstDate(now);
  const minuteOfDay = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  const dayStart = Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate()) - CST_OFFSET_MS;
  const openMinute = PICKUP_OPEN_MINUTE_OF_DAY_CST;
  const hasCustomStdCutoff = params.standardCutoffHourCst !== undefined || params.standardCutoffMinuteCst !== undefined;
  const stdStop = hasCustomStdCutoff
    ? (params.standardCutoffHourCst ?? STANDARD_PICKUP_CUTOFF_HOUR_CST) * 60 + (params.standardCutoffMinuteCst ?? STANDARD_PICKUP_CUTOFF_MINUTE_CST)
    : STANDARD_PICKUP_CUTOFF_MINUTE_OF_DAY_CST;
  const etaH = hasCustomStdCutoff
    ? Math.max(params.standardCutoffHourCst ?? STANDARD_PICKUP_CUTOFF_HOUR_CST, STANDARD_PICKUP_ETA_HOUR_CST)
    : STANDARD_PICKUP_ETA_HOUR_CST;
  const etaM = hasCustomStdCutoff && etaH === params.standardCutoffHourCst
    ? (params.standardCutoffMinuteCst ?? STANDARD_PICKUP_ETA_MINUTE_CST)
    : STANDARD_PICKUP_ETA_MINUTE_CST;
  const jdH = params.jdCutoffHourCst ?? JD_URGENT_CUTOFF_HOUR_CST;
  const jdM = params.jdCutoffMinuteCst ?? JD_URGENT_CUTOFF_MINUTE_CST;
  const jdStop = jdH * 60 + jdM - JD_URGENT_CUTOFF_LEAD_MINUTES;

  const hasDeadline = typeof params.promisedShipDeadlineAt === "number" && Number.isFinite(params.promisedShipDeadlineAt);
  const urgentByTag = hasUrgentDoudianRiskTag(params.doudianRiskTags);
  const todayOpenAt = dayStart + openMinute * MINUTE_MS;
  const tomorrowOpenAt = dayStart + (24 * 60 + openMinute) * MINUTE_MS;

  if (minuteOfDay < openMinute) {
    if (hasDeadline && params.promisedShipDeadlineAt! <= todayOpenAt + OPEN_PICKUP_URGENT_BUFFER_MS) {
      return { dispatchEligibleAt: now, preferJdUrgentRelay: true, expectedPickupText: "临期加急单，将立即为您安排京东/最快快递上门取件", isDeferredToTomorrow: false, cutoffMinuteOfDayCst: stdStop };
    }
    const preferJd = urgentByTag || (hasDeadline && params.promisedShipDeadlineAt! - todayOpenAt < URGENT_JD_RELAY_HORIZON_MS);
    return { dispatchEligibleAt: todayOpenAt, preferJdUrgentRelay: preferJd, expectedPickupText: preferJd ? "加急单，预计今天上午 9 点后京东/最快快递上门取件" : "预计今天上午 9 点后快递员上门取件", isDeferredToTomorrow: false, cutoffMinuteOfDayCst: stdStop };
  }
  if (minuteOfDay <= stdStop) {
    const preferJd = urgentByTag || (hasDeadline && params.promisedShipDeadlineAt! - now < URGENT_JD_RELAY_HORIZON_MS);
    return { dispatchEligibleAt: now, preferJdUrgentRelay: preferJd, expectedPickupText: `预计${formatCstClockLabel(etaH, etaM)}快递员上门取件`, isDeferredToTomorrow: false, cutoffMinuteOfDayCst: stdStop };
  }
  const isUrgent = urgentByTag || (hasDeadline && params.promisedShipDeadlineAt! - now < URGENT_JD_RELAY_HORIZON_MS);
  if (isUrgent && minuteOfDay <= jdStop) {
    return { dispatchEligibleAt: now, preferJdUrgentRelay: true, expectedPickupText: `加急单，预计${formatCstClockLabel(jdH, jdM)}京东快递员上门取件`, isDeferredToTomorrow: false, cutoffMinuteOfDayCst: jdStop };
  }
  if (hasDeadline && params.promisedShipDeadlineAt! <= tomorrowOpenAt + OPEN_PICKUP_URGENT_BUFFER_MS) {
    return { dispatchEligibleAt: now, preferJdUrgentRelay: true, expectedPickupText: "临期加急单，已跳过次日延期并立即开放加急发件", isDeferredToTomorrow: false, cutoffMinuteOfDayCst: jdStop };
  }
  const tomorrowPreferJd = urgentByTag || (hasDeadline && params.promisedShipDeadlineAt! - tomorrowOpenAt < URGENT_JD_RELAY_HORIZON_MS);
  return { dispatchEligibleAt: tomorrowOpenAt, preferJdUrgentRelay: tomorrowPreferJd, expectedPickupText: "今天快递已下班，已为您约好明天上午上门取件", isDeferredToTomorrow: true, cutoffMinuteOfDayCst: stdStop };
}
export function isUrgentBreakRegionProtect(pkg: Pick<OrderPackageDoc, "promisedShipDeadlineAt" | "doudianRiskTags">, nowUtcMs: number): boolean {
  if (pkg.doudianRiskTags?.some((t) => URGENT_RISK_TAG_RE.test(t))) return true;
  return typeof pkg.promisedShipDeadlineAt === "number" && Number.isFinite(pkg.promisedShipDeadlineAt) && pkg.promisedShipDeadlineAt - nowUtcMs <= URGENT_BREAK_PROTECT_HORIZON_MS;
}
export function classifyDoudianPreDispatchAction(params: { buyerNote?: string; doudianRiskTags?: readonly string[] }): "hold_for_review" | "defer_dispatch" | "dispatch_now" {
  const tags = params.doudianRiskTags ?? [];
  if ((params.buyerNote ?? "").trim().length > 0 || tags.some((t) => PRE_DISPATCH_HOLD_TAG_RE.test(t))) return "hold_for_review";
  return tags.some((t) => DEFER_DISPATCH_TAG_RE.test(t)) ? "defer_dispatch" : "dispatch_now";
}
export function computeDesiredDoudianFlagColor(pkg: Pick<OrderPackageDoc, "status" | "doudianRiskTags">, isCustomized = false): DoudianInternalFlagColor {
  if (pkg.status === "awaiting_seal" || pkg.status === "ready_to_ship") return "green";
  if (pkg.status === "making" || pkg.status === "photo_review") {
    return isCustomized || Boolean(pkg.doudianRiskTags?.some((t) => /定制|直绣/.test(t))) ? "red" : "yellow";
  }
  return "none";
}
export function formatTrackingLast4(trackingNo?: string): string {
  const clean = (trackingNo ?? "").trim();
  return clean.length >= 4 ? clean.slice(-4) : clean;
}

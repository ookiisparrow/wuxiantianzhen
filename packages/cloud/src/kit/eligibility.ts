import { isDoudianDispatchEligibleWeaver, normalizeDoudianShopId, type OrderPackageDoc, type UserDoc } from "@wxtz/shared";
import { hasAntiSelfTokenOverlap } from "./auth.ts";

export type WeaverIneligibilityReason =
  | "not_approved" | "exiting_or_exited" | "not_accepting_orders" | "paused" | "penalty_paused"
  | "stalled_head" | "low_credit_score" | "self_order" | "doudian_ineligible" | "missing_enrollment";
export interface WeaverEligibilityOptions {
  nowUtcMs?: number; minCreditScore?: number; certifiedStyleCodes?: ReadonlySet<string> | readonly string[];
  requiredEnrollmentSkus?: readonly string[]; skipEnrollmentCheck?: boolean; isStalledHead?: boolean; ignoreAcceptingOrders?: boolean;
  weaverAntiSelfTokens?: ReadonlySet<string> | readonly string[];
}
export interface WeaverEligibilityResult { eligible: boolean; reason?: WeaverIneligibilityReason }
export type EligibleWeaverCandidate = Pick<UserDoc, "_id" | "funnelStage" | "acceptingOrders" | "pauseUntil" | "penaltyPauseUntil" | "exitStatus" | "creditScore" | "pool" | "shippingMode" | "doudianAddrSyncState" | "doudianShopId">;
export type DispatchablePackageTarget = Pick<OrderPackageDoc, "channel" | "buyerUserId" | "doudianShopId" | "buyerAntiSelfTokens">;
export const DEFAULT_DISPATCH_MIN_CREDIT_SCORE = 60;
export function resolveWeaverOfferWindowMin(consecutiveTimeouts: number | undefined, baseOfferWindowMin = 60): number {
  const base = Number.isSafeInteger(baseOfferWindowMin) && baseOfferWindowMin >= 15 && baseOfferWindowMin <= 60 ? baseOfferWindowMin : 60;
  const timeouts = typeof consecutiveTimeouts === "number" && Number.isFinite(consecutiveTimeouts) ? consecutiveTimeouts : 0;
  if (timeouts >= 3) return Math.min(base, 15);
  if (timeouts === 2) return Math.min(base, 30);
  return base;
}
const deny = (reason: WeaverIneligibilityReason): WeaverEligibilityResult => ({ eligible: false, reason });
export function evaluateWeaverPackageEligibility(weaver: EligibleWeaverCandidate, pkg: DispatchablePackageTarget, opts: WeaverEligibilityOptions = {}): WeaverEligibilityResult {
  const now = opts.nowUtcMs ?? Date.now();
  if (weaver.funnelStage !== "approved") return deny("not_approved");
  if (weaver.exitStatus === "exiting" || weaver.exitStatus === "exited") return deny("exiting_or_exited");
  if (!opts.ignoreAcceptingOrders && !weaver.acceptingOrders) return deny("not_accepting_orders");
  if (weaver.pauseUntil !== undefined && weaver.pauseUntil > now) return deny("paused");
  if (weaver.penaltyPauseUntil !== undefined && weaver.penaltyPauseUntil > now) return deny("penalty_paused");
  if (opts.isStalledHead) return deny("stalled_head");
  if (weaver.creditScore < (opts.minCreditScore ?? DEFAULT_DISPATCH_MIN_CREDIT_SCORE)) return deny("low_credit_score");
  if (pkg.buyerUserId && pkg.buyerUserId === weaver._id) return deny("self_order");
  if (hasAntiSelfTokenOverlap(opts.weaverAntiSelfTokens, pkg.buyerAntiSelfTokens)) return deny("self_order");
  if (
    pkg.channel === "douyin_online" &&
    !isDoudianDispatchEligibleWeaver(weaver, normalizeDoudianShopId(pkg.doudianShopId), { ignoreAcceptingOrders: Boolean(opts.ignoreAcceptingOrders) })
  ) return deny("doudian_ineligible");
  if (!opts.skipEnrollmentCheck && opts.requiredEnrollmentSkus?.length) {
    const c = opts.certifiedStyleCodes;
    const has = (sku: string) => (c instanceof Set ? c.has(sku) : Array.isArray(c) && c.includes(sku));
    if (!c || opts.requiredEnrollmentSkus.some((sku) => !has(sku))) return deny("missing_enrollment");
  }
  return { eligible: true };
}
export const isWeaverReadyForPackage = (weaver: EligibleWeaverCandidate, pkg: DispatchablePackageTarget, opts: WeaverEligibilityOptions = {}): boolean =>
  evaluateWeaverPackageEligibility(weaver, pkg, opts).eligible;
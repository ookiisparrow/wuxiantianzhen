import {
  isDoudianDispatchEligibleWeaver,
  normalizeDoudianShopId,
  type OrderPackageDoc,
  type UserDoc,
} from "@wxtz/shared";

export type WeaverIneligibilityReason =
  | "not_approved"
  | "exiting_or_exited"
  | "not_accepting_orders"
  | "paused"
  | "penalty_paused"
  | "stalled_head"
  | "low_credit_score"
  | "self_order"
  | "doudian_ineligible"
  | "missing_enrollment";

export interface WeaverEligibilityOptions {
  nowUtcMs?: number;
  minCreditScore?: number;
  certifiedStyleCodes?: ReadonlySet<string> | readonly string[];
  requiredEnrollmentSkus?: readonly string[];
  skipEnrollmentCheck?: boolean;
  isStalledHead?: boolean;
  ignoreAcceptingOrders?: boolean;
}

export interface WeaverEligibilityResult {
  eligible: boolean;
  reason?: WeaverIneligibilityReason;
}

export type EligibleWeaverCandidate = Pick<
  UserDoc,
  | "_id"
  | "funnelStage"
  | "acceptingOrders"
  | "pauseUntil"
  | "penaltyPauseUntil"
  | "exitStatus"
  | "creditScore"
  | "pool"
  | "shippingMode"
  | "doudianAddrSyncState"
  | "doudianShopId"
>;

export type DispatchablePackageTarget = Pick<OrderPackageDoc, "channel" | "buyerUserId" | "doudianShopId">;

export const DEFAULT_DISPATCH_MIN_CREDIT_SCORE = 60;

const deny = (reason: WeaverIneligibilityReason): WeaverEligibilityResult => ({ eligible: false, reason });

export function evaluateWeaverPackageEligibility(
  weaver: EligibleWeaverCandidate,
  pkg: DispatchablePackageTarget,
  opts: WeaverEligibilityOptions = {},
): WeaverEligibilityResult {
  const now = opts.nowUtcMs ?? Date.now();
  if (weaver.funnelStage !== "approved") return deny("not_approved");
  if (weaver.exitStatus === "exiting" || weaver.exitStatus === "exited") return deny("exiting_or_exited");
  if (!opts.ignoreAcceptingOrders && !weaver.acceptingOrders) return deny("not_accepting_orders");
  if (weaver.pauseUntil !== undefined && weaver.pauseUntil > now) return deny("paused");
  if (weaver.penaltyPauseUntil !== undefined && weaver.penaltyPauseUntil > now) return deny("penalty_paused");
  if (opts.isStalledHead) return deny("stalled_head");
  if (weaver.creditScore < (opts.minCreditScore ?? DEFAULT_DISPATCH_MIN_CREDIT_SCORE)) return deny("low_credit_score");
  if (pkg.buyerUserId && pkg.buyerUserId === weaver._id) return deny("self_order");
  if (pkg.channel === "douyin_online" && !isDoudianDispatchEligibleWeaver(weaver, normalizeDoudianShopId(pkg.doudianShopId))) {
    return deny("doudian_ineligible");
  }
  if (!opts.skipEnrollmentCheck && opts.requiredEnrollmentSkus?.length) {
    const certs = opts.certifiedStyleCodes;
    const has = (sku: string) => (certs instanceof Set ? certs.has(sku) : Array.isArray(certs) && certs.includes(sku));
    if (!certs || opts.requiredEnrollmentSkus.some((sku) => !has(sku))) return deny("missing_enrollment");
  }
  return { eligible: true };
}

export function isWeaverReadyForPackage(
  weaver: EligibleWeaverCandidate,
  pkg: DispatchablePackageTarget,
  opts: WeaverEligibilityOptions = {},
): boolean {
  return evaluateWeaverPackageEligibility(weaver, pkg, opts).eligible;
}

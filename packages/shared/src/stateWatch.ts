import { COLLECTIONS, type CollectionName } from "./collections.ts";
import { DAY_MS, HOUR_MS } from "./cst.ts";
import type { OrderPackageDoc, PackageAftersaleState, PhotoReviewDoc, SettlementBatchDoc, TicketDoc } from "./schemas.ts";
import type { OrderPackageStatus, PhotoReviewStatus, ShipmentStatus } from "./status.ts";

export type StateWatchOwnerRole = "system" | "weaver" | "reviewer" | "admin";
export type StateWatchSeverity = "warn" | "critical";
export type StateWatchTicketKind =
  | "stale_confirming"
  | "stale_waiting_dispatch"
  | "stale_offered"
  | "stale_making"
  | "stale_photo_review"
  | "stale_awaiting_seal"
  | "stale_ready_to_ship"
  | "stale_shipped"
  | "stale_signed"
  | "stale_settled_ready"
  | "stale_lost_compensated"
  | "stale_manual_hold"
  | "stale_aftersale_pending_review"
  | "stale_aftersale_cancel_pickup_pending"
  | "stale_aftersale_in_transit_intercept"
  | "stale_aftersale_signed_return_pending"
  | "stale_pickup_scheduled"
  | "stale_settlement_batch"
  | "stale_photo_review_pending"
  | "stale_photo_review_needs_admin";

export type StateWatchRule = {
  readonly collection: CollectionName;
  readonly field: "status" | "aftersaleState";
  readonly state: string;
  readonly ownerRole: StateWatchOwnerRole;
  readonly alertSeverity: StateWatchSeverity;
  readonly ticketKind: StateWatchTicketKind;
  readonly ticketType: TicketDoc["type"];
  readonly sweptBy: "stateWatch" | "dispatch" | "fulfillment" | "payout";
} & (
  | { readonly slaMs: number; readonly awakeSlaHours?: undefined }
  | { readonly awakeSlaHours: number; readonly slaMs?: undefined }
);

export type NonTerminalOrderPackageStatus = Exclude<
  OrderPackageStatus,
  "settled" | "cancelled_full" | "cancelled_made" | "returned" | "quality_refunded"
>;
export type OpenPackageAftersaleState = Exclude<PackageAftersaleState, "resolved">;
export type OpenSettlementBatchStatus = Extract<SettlementBatchDoc["status"], "exported" | "confirming">;

export type StateWatchKey =
  | `${typeof COLLECTIONS.ORDER_PACKAGES}:status:${NonTerminalOrderPackageStatus}`
  | `${typeof COLLECTIONS.ORDER_PACKAGES}:aftersaleState:${OpenPackageAftersaleState}`
  | `${typeof COLLECTIONS.SHIPMENTS}:status:${Extract<ShipmentStatus, "pickup_scheduled">}`
  | `${typeof COLLECTIONS.SETTLEMENT_BATCHES}:status:${OpenSettlementBatchStatus}`
  | `${typeof COLLECTIONS.PHOTO_REVIEWS}:status:${Extract<PhotoReviewStatus, "pending" | "needs_admin">}`;

export function stateWatchKey(
  collection: CollectionName,
  state: string,
  field: "status" | "aftersaleState" = "status",
): string {
  return `${collection}:${field}:${state}`;
}

export const MANUAL_HOLD_NEAR_DUE_WINDOW_MS = 24 * HOUR_MS;
export const PICKUP_SCHEDULED_RESHIP_GRACE_MS = 2 * HOUR_MS;
export const PICKUP_SCHEDULED_NEAR_DEADLINE_MS = 6 * HOUR_MS;

export const ACTIVE_PRE_SHIP: readonly OrderPackageStatus[] = [
  "confirming",
  "waiting_dispatch",
  "offered",
  "making",
  "photo_review",
  "awaiting_seal",
  "ready_to_ship",
] as const;

export const NEAR_DUE_WATCHED: readonly OrderPackageStatus[] = [
  ...ACTIVE_PRE_SHIP,
  "manual_hold",
] as const;

export const UNSETTLED: readonly OrderPackageStatus[] = [
  "offered",
  "making",
  "photo_review",
  "awaiting_seal",
  "ready_to_ship",
  "shipped",
  "signed",
  "settled_ready",
  "lost_compensated",
  "manual_hold",
] as const;

export const PACKAGE_STATUS_GROUPS = Object.freeze({
  UNASSIGNED_BACKLOG: Object.freeze(["confirming", "waiting_dispatch"] as const satisfies readonly OrderPackageStatus[]),
  CAPACITY_ACTIVE_WORKLOAD: Object.freeze(["offered", "making", "photo_review"] as const satisfies readonly OrderPackageStatus[]),
  PRE_SEAL_CAPACITY_PIPELINE: Object.freeze(["confirming", "waiting_dispatch", "offered", "making", "photo_review"] as const satisfies readonly OrderPackageStatus[]),
  DISPATCH_WEAVER_IN_HAND: Object.freeze(["offered", "making", "photo_review", "awaiting_seal"] as const satisfies readonly OrderPackageStatus[]),
  WEAVER_PRE_SHIP_ACTIVE: Object.freeze(["offered", "making", "photo_review", "awaiting_seal", "ready_to_ship"] as const satisfies readonly OrderPackageStatus[]),
  WEAVER_ACCEPTED_PRE_SHIP: Object.freeze(["making", "photo_review", "awaiting_seal", "ready_to_ship"] as const satisfies readonly OrderPackageStatus[]),
  MERGEABLE_CONFIRMING: Object.freeze(["confirming", "manual_hold"] as const satisfies readonly OrderPackageStatus[]),
  SEALED_VERIFY_CANDIDATES: Object.freeze(["ready_to_ship", "manual_hold", "cancelled_full", "cancelled_made"] as const satisfies readonly OrderPackageStatus[]),
  CANCELLED: Object.freeze(["cancelled_full", "cancelled_made"] as const satisfies readonly OrderPackageStatus[]),
  GOVERNANCE_IN_FLIGHT: Object.freeze(["making", "photo_review", "awaiting_seal", "ready_to_ship", "shipped", "signed"] as const satisfies readonly OrderPackageStatus[]),
  SETTLED_OR_READY: Object.freeze(["settled_ready", "settled"] as const satisfies readonly OrderPackageStatus[]),
  PAYOUT_ELIGIBLE: Object.freeze(["settled_ready", "lost_compensated"] as const satisfies readonly OrderPackageStatus[]),
  WEAVER_INCOME_HISTORY: Object.freeze(["signed", "settled_ready", "settled", "lost_compensated", "returned"] as const satisfies readonly OrderPackageStatus[]),
}) satisfies Readonly<Record<string, readonly OrderPackageStatus[]>>;

export const OPEN_AFTERSALE_STATES: readonly OpenPackageAftersaleState[] = [
  "pending_review",
  "cancel_pickup_pending",
  "in_transit_intercept",
  "signed_return_pending",
] as const;

export const PACKAGE_AFTERSALE_STATES: readonly PackageAftersaleState[] = [
  ...OPEN_AFTERSALE_STATES,
  "resolved",
] as const;

export const OPEN_SETTLEMENT_BATCH_STATUSES: readonly OpenSettlementBatchStatus[] = [
  "exported",
  "confirming",
] as const;

export const STATE_WATCH_RULES: Readonly<Record<StateWatchKey, StateWatchRule>> = {
  "orderPackages:status:confirming": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "confirming",
    ownerRole: "system", slaMs: 4 * HOUR_MS, alertSeverity: "warn",
    ticketKind: "stale_confirming", ticketType: "order_issue", sweptBy: "dispatch",
  },
  "orderPackages:status:waiting_dispatch": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "waiting_dispatch",
    ownerRole: "system", slaMs: 24 * HOUR_MS, alertSeverity: "warn",
    ticketKind: "stale_waiting_dispatch", ticketType: "order_issue", sweptBy: "dispatch",
  },
  "orderPackages:status:offered": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "offered",
    ownerRole: "weaver", slaMs: 2 * HOUR_MS, alertSeverity: "warn",
    ticketKind: "stale_offered", ticketType: "order_issue", sweptBy: "dispatch",
  },
  "orderPackages:status:making": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "making",
    ownerRole: "weaver", awakeSlaHours: 24, alertSeverity: "warn",
    ticketKind: "stale_making", ticketType: "order_issue", sweptBy: "dispatch",
  },
  "orderPackages:status:photo_review": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "photo_review",
    ownerRole: "reviewer", slaMs: 2 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_photo_review", ticketType: "order_issue", sweptBy: "fulfillment",
  },
  "orderPackages:status:awaiting_seal": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "awaiting_seal",
    ownerRole: "weaver", slaMs: 24 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_awaiting_seal", ticketType: "order_issue", sweptBy: "dispatch",
  },
  "orderPackages:status:ready_to_ship": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "ready_to_ship",
    ownerRole: "admin", slaMs: 24 * HOUR_MS, alertSeverity: "warn",
    ticketKind: "stale_ready_to_ship", ticketType: "order_issue", sweptBy: "fulfillment",
  },
  "orderPackages:status:shipped": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "shipped",
    ownerRole: "admin", slaMs: 10 * DAY_MS, alertSeverity: "critical",
    ticketKind: "stale_shipped", ticketType: "order_issue", sweptBy: "stateWatch",
  },
  "orderPackages:status:signed": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "signed",
    ownerRole: "system", slaMs: 8 * DAY_MS, alertSeverity: "warn",
    ticketKind: "stale_signed", ticketType: "order_issue", sweptBy: "fulfillment",
  },
  "orderPackages:status:settled_ready": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "settled_ready",
    ownerRole: "admin", slaMs: 16 * DAY_MS, alertSeverity: "warn",
    ticketKind: "stale_settled_ready", ticketType: "order_issue", sweptBy: "payout",
  },
  "orderPackages:status:lost_compensated": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "lost_compensated",
    ownerRole: "admin", slaMs: 16 * DAY_MS, alertSeverity: "warn",
    ticketKind: "stale_lost_compensated", ticketType: "order_issue", sweptBy: "payout",
  },
  "orderPackages:status:manual_hold": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "status", state: "manual_hold",
    ownerRole: "admin", slaMs: 24 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_manual_hold", ticketType: "order_issue", sweptBy: "stateWatch",
  },
  "orderPackages:aftersaleState:pending_review": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "aftersaleState", state: "pending_review",
    ownerRole: "admin", slaMs: 12 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_aftersale_pending_review", ticketType: "after_sale", sweptBy: "stateWatch",
  },
  "orderPackages:aftersaleState:cancel_pickup_pending": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "aftersaleState", state: "cancel_pickup_pending",
    ownerRole: "admin", slaMs: 2 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_aftersale_cancel_pickup_pending", ticketType: "after_sale", sweptBy: "stateWatch",
  },
  "orderPackages:aftersaleState:in_transit_intercept": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "aftersaleState", state: "in_transit_intercept",
    ownerRole: "admin", slaMs: 24 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_aftersale_in_transit_intercept", ticketType: "after_sale", sweptBy: "stateWatch",
  },
  "orderPackages:aftersaleState:signed_return_pending": {
    collection: COLLECTIONS.ORDER_PACKAGES, field: "aftersaleState", state: "signed_return_pending",
    ownerRole: "admin", slaMs: 72 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_aftersale_signed_return_pending", ticketType: "after_sale", sweptBy: "stateWatch",
  },
  "shipments:status:pickup_scheduled": {
    collection: COLLECTIONS.SHIPMENTS, field: "status", state: "pickup_scheduled",
    ownerRole: "admin", slaMs: 6 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_pickup_scheduled", ticketType: "order_issue", sweptBy: "stateWatch",
  },
  "settlementBatches:status:exported": {
    collection: COLLECTIONS.SETTLEMENT_BATCHES, field: "status", state: "exported",
    ownerRole: "admin", slaMs: 24 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_settlement_batch", ticketType: "order_issue", sweptBy: "stateWatch",
  },
  "settlementBatches:status:confirming": {
    collection: COLLECTIONS.SETTLEMENT_BATCHES, field: "status", state: "confirming",
    ownerRole: "admin", slaMs: 24 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_settlement_batch", ticketType: "order_issue", sweptBy: "stateWatch",
  },
  "photoReviews:status:pending": {
    collection: COLLECTIONS.PHOTO_REVIEWS, field: "status", state: "pending",
    ownerRole: "reviewer", slaMs: 2 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_photo_review_pending", ticketType: "order_issue", sweptBy: "fulfillment",
  },
  "photoReviews:status:needs_admin": {
    collection: COLLECTIONS.PHOTO_REVIEWS, field: "status", state: "needs_admin",
    ownerRole: "admin", slaMs: 12 * HOUR_MS, alertSeverity: "critical",
    ticketKind: "stale_photo_review_needs_admin", ticketType: "order_issue", sweptBy: "stateWatch",
  },
};

export function getStateWatchRule(
  collection: CollectionName,
  state: string,
  field: "status" | "aftersaleState" = "status",
): StateWatchRule | undefined {
  return (STATE_WATCH_RULES as Record<string, StateWatchRule | undefined>)[stateWatchKey(collection, state, field)];
}

export function resolvePackageDeadlineMs(
  pkg: Pick<OrderPackageDoc, "dueAt" | "promisedShipDeadlineAt">,
): number | undefined {
  const candidates: number[] = [];
  if (typeof pkg.dueAt === "number" && Number.isFinite(pkg.dueAt)) candidates.push(pkg.dueAt);
  if (typeof pkg.promisedShipDeadlineAt === "number" && Number.isFinite(pkg.promisedShipDeadlineAt)) {
    candidates.push(pkg.promisedShipDeadlineAt);
  }
  return candidates.length > 0 ? Math.min(...candidates) : undefined;
}

export function checkManualHoldOverdue(
  pkg: Pick<OrderPackageDoc, "updatedAt" | "dueAt" | "promisedShipDeadlineAt">,
  nowUtcMs: number,
): { overdue: boolean; aged: boolean; nearDue: boolean; ageMs: number; deadlineMs?: number } {
  const rule = STATE_WATCH_RULES["orderPackages:status:manual_hold"];
  const ageMs = Math.max(0, nowUtcMs - pkg.updatedAt);
  const aged = typeof rule.slaMs === "number" && ageMs >= rule.slaMs;
  const deadlineMs = resolvePackageDeadlineMs(pkg);
  const nearDue = deadlineMs !== undefined && deadlineMs <= nowUtcMs + MANUAL_HOLD_NEAR_DUE_WINDOW_MS;
  return { overdue: aged || nearDue, aged, nearDue, ageMs, ...(deadlineMs !== undefined ? { deadlineMs } : {}) };
}

export function resolveNeedsAdminSinceMs(
  rev: Pick<PhotoReviewDoc, "createdAt"> & { updatedAt?: number },
): number {
  return typeof rev.updatedAt === "number" && Number.isFinite(rev.updatedAt) ? rev.updatedAt : rev.createdAt;
}

export function isNeedsAdminReviewOverdue(
  rev: Pick<PhotoReviewDoc, "createdAt"> & { updatedAt?: number },
  nowUtcMs: number,
): boolean {
  const rule = STATE_WATCH_RULES["photoReviews:status:needs_admin"];
  return typeof rule.slaMs === "number" && Math.max(0, nowUtcMs - resolveNeedsAdminSinceMs(rev)) >= rule.slaMs;
}

export function isSettlementBatchOverdue(
  batch: Pick<SettlementBatchDoc, "status" | "createdAt" | "confirmingAt">,
  nowUtcMs: number,
): boolean {
  if (batch.status !== "exported" && batch.status !== "confirming") return false;
  const rule = getStateWatchRule(COLLECTIONS.SETTLEMENT_BATCHES, batch.status);
  if (!rule || typeof rule.slaMs !== "number") return false;
  const since = batch.status === "confirming" ? (batch.confirmingAt ?? batch.createdAt) : batch.createdAt;
  return Math.max(0, nowUtcMs - since) >= rule.slaMs;
}

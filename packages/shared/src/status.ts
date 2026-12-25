export type StateSpec<S extends string> = Readonly<Record<S, readonly S[]>>;

export function canTransition<S extends string>(spec: StateSpec<S>, from: S, to: S): boolean {
  const allowed = spec[from];
  return Array.isArray(allowed) && allowed.includes(to);
}
export const ORDER_PACKAGE_STATUS_SPEC = {
  confirming: ["waiting_dispatch", "cancelled_full", "manual_hold"],
  waiting_dispatch: ["offered", "cancelled_full", "manual_hold"],
  offered: ["making", "awaiting_seal", "waiting_dispatch", "cancelled_full", "manual_hold"],
  making: ["photo_review", "awaiting_seal", "ready_to_ship", "waiting_dispatch", "cancelled_made", "cancelled_full", "manual_hold"],
  photo_review: ["awaiting_seal", "making", "cancelled_made", "manual_hold"],
  awaiting_seal: ["ready_to_ship", "manual_hold", "cancelled_made"],
  ready_to_ship: ["shipped", "manual_hold", "cancelled_made"],
  shipped: ["signed", "lost_compensated", "cancelled_made", "returned"],
  signed: ["settled_ready", "returned", "quality_refunded"],
  settled_ready: ["settled"],
  lost_compensated: ["settled"],
  manual_hold: ["waiting_dispatch", "making", "photo_review", "awaiting_seal", "ready_to_ship", "shipped", "cancelled_full", "cancelled_made"],
  settled: [], cancelled_full: [], cancelled_made: [], returned: [], quality_refunded: [],
} as const;
export type OrderPackageStatus = keyof typeof ORDER_PACKAGE_STATUS_SPEC;
export const RECRUIT_FUNNEL_SPEC = {
  apply_entry: ["apply_entry", "trial_make", "rejected"],
  trial_make: ["trial_make", "sample_inspect", "rejected"],
  sample_inspect: ["sample_inspect", "wait_capacity", "pending_contract", "rejected"],
  wait_capacity: ["pending_contract", "rejected"],
  pending_contract: ["approved", "rejected"],
  approved: [], rejected: ["apply_entry"],
} as const;
export type RecruitFunnelStage = keyof typeof RECRUIT_FUNNEL_SPEC;
export const PHOTO_REVIEW_STATUS_SPEC = {
  pending: ["needs_admin", "approved", "rejected"],
  needs_admin: ["approved", "rejected"],
  approved: [], rejected: [], archived_skip: [],
} as const;
export type PhotoReviewStatus = keyof typeof PHOTO_REVIEW_STATUS_SPEC;
export const YARN_CLAIM_STATUS_SPEC = {
  reserved: ["confirmed", "cancelled"], confirmed: ["dispatched", "cancelled"],
  dispatched: ["received"], received: [], cancelled: [],
} as const;
export type YarnClaimStatus = keyof typeof YARN_CLAIM_STATUS_SPEC;
export const REFUND_STATUS_SPEC = {
  pending_review: ["refunding", "rejected"], refunding: ["succeeded", "failed"],
  failed: ["refunding"], succeeded: [], rejected: [],
} as const;
export type RefundStatus = keyof typeof REFUND_STATUS_SPEC;
export const DISPATCH_OFFER_STATUS_SPEC = {
  pending: ["accepted", "rejected", "timeout", "cancelled"],
  accepted: [], rejected: [], timeout: [], cancelled: [],
} as const;
export type DispatchOfferStatus = keyof typeof DISPATCH_OFFER_STATUS_SPEC;
export const BAG_STICKER_STATUS_SPEC = { unused: ["bound", "void"], bound: ["void"], void: [] } as const;
export type BagStickerStatus = keyof typeof BAG_STICKER_STATUS_SPEC;
export const SHIPMENT_STATUS_SPEC = {
  awaiting_seal: ["ready_to_ship", "in_transit", "cancelled"],
  ready_to_ship: ["pickup_scheduled", "in_transit", "cancelled"],
  pickup_scheduled: ["in_transit", "ready_to_ship", "cancelled"],
  in_transit: ["signed", "lost_or_damaged", "cancelled"],
  signed: [], lost_or_damaged: [], cancelled: [],
} as const;
export type ShipmentStatus = keyof typeof SHIPMENT_STATUS_SPEC;
export const TICKET_STATUS_SPEC = { open: ["processing", "resolved"], processing: ["processing", "resolved"], resolved: [] } as const;
export type TicketStatus = keyof typeof TICKET_STATUS_SPEC;
export const ORDER_STATUS_SPEC = {
  unpaid: ["paid", "closed"],
  closed: ["unpaid", "paid"],
  paid: ["fulfilled", "refunding", "refunded"],
  fulfilled: ["refunding", "refunded"],
  refunding: ["refunded", "paid", "fulfilled"],
  refunded: [],
} as const;
export type OrderStatus = keyof typeof ORDER_STATUS_SPEC;
export const PAYMENT_STATUS_SPEC = { init: ["paid", "closed"], paid: ["closed"], closed: ["init", "paid"] } as const;
export type PaymentStatus = keyof typeof PAYMENT_STATUS_SPEC;
export const SETTLEMENT_BATCH_STATUS_SPEC = { exported: ["confirming", "voided"], confirming: ["paid", "voided"], paid: [], voided: [] } as const;
export type SettlementBatchStatus = keyof typeof SETTLEMENT_BATCH_STATUS_SPEC;

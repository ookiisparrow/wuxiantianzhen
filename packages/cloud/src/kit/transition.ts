import { AsyncLocalStorage } from "node:async_hooks";
import {
  AppError, BAG_STICKER_STATUS_SPEC, COLLECTIONS, DISPATCH_OFFER_STATUS_SPEC, ERROR_CODES, ORDER_PACKAGE_STATUS_SPEC,
  ORDER_STATUS_SPEC, PAYMENT_STATUS_SPEC, PHOTO_REVIEW_STATUS_SPEC, RECRUIT_FUNNEL_SPEC, REFUND_STATUS_SPEC, SETTLEMENT_BATCH_STATUS_SPEC, SHIPMENT_STATUS_SPEC,
  TICKET_STATUS_SPEC, YARN_CLAIM_STATUS_SPEC, asTicketId, canTransition, type AcceptEntityId, type BagStickerDoc,
  type CollectionIdBrandMap, type DispatchOfferDoc, type DispatchOfferId, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type PhotoReviewDoc,
  type RefundDoc, type SettlementBatchDoc, type ShipmentDoc, type StateSpec, type TicketDoc, type YarnClaimDoc
} from "@wxtz/shared";
import { atomicTransitionStateDoc, claimTransitionCapability, type BaseDoc, type CollectionDocMap, type DbReadWrite, type TxDbAdapter } from "./db.ts";
import { dispatchOfferId } from "./ids.ts";

const TRANSITION_CAP = claimTransitionCapability("transition");
export type PackageCancelStatus = "cancelled_full" | "cancelled_made";
const PACKAGE_CANCEL_TARGETS: ReadonlySet<OrderPackageDoc["status"]> = new Set(["cancelled_full", "cancelled_made"]);
const authorizedPackageCancel = new AsyncLocalStorage<{ tx: TxDbAdapter; packageId: string; toStatus: PackageCancelStatus }>();
const authorizedPhotoReviewTx = new AsyncLocalStorage<TxDbAdapter>();
export interface PackageReversalCapability { readonly __packageReversalCap: unique symbol }
let claimedPackageReversalCap: PackageReversalCapability | null = null;
export function claimPackageReversalCapability(): PackageReversalCapability {
  if (claimedPackageReversalCap) throw new AppError(ERROR_CODES.FORBIDDEN, "PackageReversalCapability 已被认领");
  return (claimedPackageReversalCap = Object.freeze({}) as PackageReversalCapability);
}
function transitionDispatchOfferTx(
  tx: TxDbAdapter,
  offerId: AcceptEntityId<"DispatchOfferId">,
  toStatus: DispatchOfferDoc["status"],
  nowUtcMs: number,
  guard: (cur: DispatchOfferDoc) => boolean,
  extra?: Partial<Omit<DispatchOfferDoc, "_id" | "status" | "version" | "respondedAt">>,
): Promise<{ updated: boolean; doc: DispatchOfferDoc | null }> {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "DISPATCH_OFFERS 状态流转必须在事务内执行");
  return atomicTransitionStateDoc(TRANSITION_CAP, tx, COLLECTIONS.DISPATCH_OFFERS, offerId, guard, (cur) => ({
    ...cur, ...extra, status: toStatus, respondedAt: nowUtcMs, version: cur.version + 1,
  }));
}

export interface VersionedStatusDoc<S extends string> extends BaseDoc { status: S; version: number; updatedAt?: number }
export interface StatusCollectionDocMap {
  orderPackages: OrderPackageDoc; dispatchOffers: DispatchOfferDoc; photoReviews: PhotoReviewDoc; shipments: ShipmentDoc;
  refunds: RefundDoc; tickets: TicketDoc; yarnClaims: YarnClaimDoc; bagStickers: BagStickerDoc;
}
export type StatusCollectionName = keyof StatusCollectionDocMap;
export type GenericStatusCollectionName = Exclude<StatusCollectionName, typeof COLLECTIONS.DISPATCH_OFFERS | typeof COLLECTIONS.PHOTO_REVIEWS>;
export type DirectTransitionTarget<C extends GenericStatusCollectionName> =
  C extends typeof COLLECTIONS.ORDER_PACKAGES ? Exclude<OrderPackageDoc["status"], PackageCancelStatus> : StatusCollectionDocMap[C]["status"];
export interface TransitionResult<T> { moved: boolean; doc: T | null }
type StatusSpecMap = { readonly [K in StatusCollectionName]: StateSpec<StatusCollectionDocMap[K]["status"]> };
export const SPEC_BY_COLLECTION: StatusSpecMap & { readonly recruitFunnel: typeof RECRUIT_FUNNEL_SPEC } = {
  orderPackages: ORDER_PACKAGE_STATUS_SPEC, dispatchOffers: DISPATCH_OFFER_STATUS_SPEC, photoReviews: PHOTO_REVIEW_STATUS_SPEC,
  shipments: SHIPMENT_STATUS_SPEC, refunds: REFUND_STATUS_SPEC, tickets: TICKET_STATUS_SPEC,
  yarnClaims: YARN_CLAIM_STATUS_SPEC, bagStickers: BAG_STICKER_STATUS_SPEC, recruitFunnel: RECRUIT_FUNNEL_SPEC,
};
export type StatusPatchInput<C extends StatusCollectionName> =
  | Partial<Omit<StatusCollectionDocMap[C], "_id" | "status" | "version">>
  | ((current: StatusCollectionDocMap[C]) => Partial<Omit<StatusCollectionDocMap[C], "_id" | "status" | "version">>);
function assertSpecCollection(col: string, id: string): void {
  if (!Object.hasOwn(SPEC_BY_COLLECTION, col)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `${col} 状态流转必须经 kit/transition.ts 专用入口`, { col, id });
  }
}
export async function transitionStatus<C extends GenericStatusCollectionName>(
  db: DbReadWrite, col: C, id: AcceptEntityId<CollectionIdBrandMap[NoInfer<C>]>, spec: StateSpec<StatusCollectionDocMap[C]["status"]>,
  from: StatusCollectionDocMap[C]["status"], to: DirectTransitionTarget<C>, expectedVersion: number,
  patch?: (current: StatusCollectionDocMap[C]) => Partial<Omit<StatusCollectionDocMap[C], "_id" | "status" | "version">>,
  nowUtcMs: number = Date.now(),
): Promise<TransitionResult<StatusCollectionDocMap[C]>> {
  assertSpecCollection(col, id);
  if ((col as string) === COLLECTIONS.DISPATCH_OFFERS) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "DISPATCH_OFFERS 状态流转必须经 kit/transition.ts 专用事务入口", { col, id, from, to });
  }
  if ((col as string) === COLLECTIONS.PHOTO_REVIEWS && (!db.isTransaction || authorizedPhotoReviewTx.getStore() !== db)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "PHOTO_REVIEWS 状态流转必须经 kit/transition.ts 专用事务入口", { col, id, from, to });
  }
  if ((col as string) === COLLECTIONS.ORDER_PACKAGES && PACKAGE_CANCEL_TARGETS.has(to as OrderPackageDoc["status"])) {
    const auth = authorizedPackageCancel.getStore();
    if (!db.isTransaction || !auth || auth.tx !== db || auth.packageId !== id || auth.toStatus !== to) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "ORDER_PACKAGES 取消状态流转必须经 kit/orderLifecycle.ts 事务逆向入口", { col, id, from, to });
    }
  }
  if (!canTransition(spec, from, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Illegal state transition on ${col}/${id}: ${from} -> ${to}`, { col, id, from, to });
  const res = await atomicTransitionStateDoc(
    TRANSITION_CAP, db, col, id, (cur) => (cur as StatusCollectionDocMap[C]).status === from && (cur as StatusCollectionDocMap[C]).version === expectedVersion,
    (cur) => {
      const typed = cur as StatusCollectionDocMap[C];
      return { ...typed, ...(patch ? patch(typed) : {}), status: to, version: typed.version + 1, updatedAt: nowUtcMs } as CollectionDocMap[C];
    },
  );
  return { moved: res.updated, doc: res.doc as StatusCollectionDocMap[C] | null };
}
export async function transitionOrderStatus(
  db: DbReadWrite,
  id: AcceptEntityId<"OrderId">,
  to: OrderDoc["status"],
  guard: (cur: OrderDoc) => boolean,
  patch?: (cur: OrderDoc) => Partial<Omit<OrderDoc, "_id" | "status">>,
  nowUtcMs: number = Date.now(),
): Promise<{ updated: boolean; doc: OrderDoc | null }> {
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.ORDERS,
    id,
    (cur) => {
      if (!guard(cur)) return false;
      if (!canTransition(ORDER_STATUS_SPEC, cur.status, to)) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Illegal state transition on orders/${id}: ${cur.status} -> ${to}`, { col: COLLECTIONS.ORDERS, id, from: cur.status, to });
      }
      return true;
    },
    (cur) => ({ ...cur, ...(patch ? patch(cur) : {}), status: to, updatedAt: nowUtcMs }),
  );
}
async function transitionSimpleStatus<C extends typeof COLLECTIONS.PAYMENTS | typeof COLLECTIONS.SETTLEMENT_BATCHES>(
  db: DbReadWrite, col: C, id: AcceptEntityId<CollectionIdBrandMap[NoInfer<C>]>, spec: StateSpec<CollectionDocMap[C]["status"]>,
  to: CollectionDocMap[C]["status"], guard: (cur: CollectionDocMap[C]) => boolean,
  patch?: (cur: CollectionDocMap[C]) => Partial<Omit<CollectionDocMap[C], "_id" | "status">>,
): Promise<{ updated: boolean; doc: CollectionDocMap[C] | null }> {
  return atomicTransitionStateDoc(TRANSITION_CAP, db, col, id, (cur) => {
    if (!guard(cur)) return false;
    if (!canTransition(spec, cur.status, to)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Illegal state transition on ${col}/${id}: ${cur.status} -> ${to}`, { col, id, from: cur.status, to });
    return true;
  }, (cur) => ({ ...cur, ...(patch ? patch(cur) : {}), status: to }));
}
export function transitionPaymentStatus(
  db: DbReadWrite, id: AcceptEntityId<"PaymentId">, to: PaymentDoc["status"],
  guard: (cur: PaymentDoc) => boolean, patch?: (cur: PaymentDoc) => Partial<Omit<PaymentDoc, "_id" | "status">>,
): Promise<{ updated: boolean; doc: PaymentDoc | null }> {
  return transitionSimpleStatus(db, COLLECTIONS.PAYMENTS, id, PAYMENT_STATUS_SPEC, to, guard, patch);
}
export function transitionSettlementBatchStatus(
  tx: TxDbAdapter, id: AcceptEntityId<"SettlementBatchId">, to: SettlementBatchDoc["status"],
  guard: (cur: SettlementBatchDoc) => boolean, patch?: (cur: SettlementBatchDoc) => Partial<Omit<SettlementBatchDoc, "_id" | "status">>,
): Promise<{ updated: boolean; doc: SettlementBatchDoc | null }> {
  if (!tx.isTransaction) return Promise.reject(new AppError(ERROR_CODES.FORBIDDEN, "SETTLEMENT_BATCHES 状态流转必须在事务内执行"));
  return transitionSimpleStatus(tx, COLLECTIONS.SETTLEMENT_BATCHES, id, SETTLEMENT_BATCH_STATUS_SPEC, to, guard, patch);
}
export interface RevokePackageOfferOptions {
  expectedAttemptNo?: number; includeAccepted?: boolean; expectedWeaverId?: string; expectedVersion?: number; strictConflictMsg?: string;
}
export async function revokePackageActiveOfferTx(
  tx: TxDbAdapter, pkgId: AcceptEntityId<"PackageId">, toStatus: "cancelled" | "timeout" | "rejected", nowUtcMs: number, opts?: RevokePackageOfferOptions,
): Promise<{ revoked: boolean; doc: DispatchOfferDoc | null; offerId?: DispatchOfferId }> {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "revokePackageActiveOfferTx 必须在事务内执行");
  const curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
  if (!curPkg || curPkg.attemptCount <= 0) return { revoked: false, doc: null };
  if (opts?.expectedAttemptNo !== undefined && curPkg.attemptCount !== opts.expectedAttemptNo) {
    if (opts.strictConflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, opts.strictConflictMsg);
    return { revoked: false, doc: null };
  }
  const offerId = dispatchOfferId(curPkg._id, curPkg.attemptCount);
  const isRevocable = (cur: DispatchOfferDoc): boolean =>
    cur.status === "pending" || (opts?.includeAccepted === true && toStatus !== "rejected" && cur.status === "accepted");
  const res = await transitionDispatchOfferTx(tx, offerId, toStatus, nowUtcMs, (cur) =>
    cur.packageId === curPkg._id && cur.attemptNo === curPkg.attemptCount && isRevocable(cur) &&
    (opts?.expectedWeaverId === undefined || cur.weaverId === opts.expectedWeaverId) &&
    (opts?.expectedVersion === undefined || cur.version === opts.expectedVersion),
  );
  if (!res.updated && opts?.strictConflictMsg && res.doc && isRevocable(res.doc)) throw new AppError(ERROR_CODES.CAS_CONFLICT, opts.strictConflictMsg);
  return res.updated ? { revoked: true, doc: res.doc, offerId } : { revoked: false, doc: res.doc };
}
export async function acceptPackageDispatchOfferTx(
  tx: TxDbAdapter, pkg: Pick<OrderPackageDoc, "_id" | "status" | "assignedWeaverId" | "attemptCount">,
  weaverId: AcceptEntityId<"UserId">, nowUtcMs: number, opts?: { expectedVersion?: number },
): Promise<DispatchOfferDoc> {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "acceptPackageDispatchOfferTx 必须在事务内执行");
  if (pkg.status !== "offered" || pkg.assignedWeaverId !== weaverId || pkg.attemptCount <= 0) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变化，无法接单");
  }
  const res = await transitionDispatchOfferTx(tx, dispatchOfferId(pkg._id, pkg.attemptCount), "accepted", nowUtcMs, (cur) => {
    if (cur.packageId !== pkg._id || cur.attemptNo !== pkg.attemptCount || cur.weaverId !== weaverId || cur.status !== "pending") return false;
    if (opts?.expectedVersion !== undefined && cur.version !== opts.expectedVersion) return false;
    if (nowUtcMs > cur.expireAt) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已超时失效，无法操作");
    return true;
  }, { yarnAvailabilityConfirmed: true });
  if (!res.updated || !res.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
  return res.doc;
}
export async function cancelStalePendingOfferTx(
  tx: TxDbAdapter, offerId: AcceptEntityId<"DispatchOfferId">, nowUtcMs: number,
): Promise<{ cancelled: boolean; doc: DispatchOfferDoc | null }> {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "cancelStalePendingOfferTx 必须在事务内执行");
  const offer = await tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offerId);
  if (!offer || offer.status !== "pending") return { cancelled: false, doc: offer };
  const curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, offer.packageId);
  if (curPkg && curPkg.status === "offered" && curPkg.assignedWeaverId === offer.weaverId && curPkg.attemptCount === offer.attemptNo) {
    return { cancelled: false, doc: offer };
  }
  const res = await transitionDispatchOfferTx(tx, offerId, "cancelled", nowUtcMs, (cur) =>
    cur.status === "pending" && cur.version === offer.version && cur.packageId === offer.packageId && cur.attemptNo === offer.attemptNo,
  );
  return { cancelled: res.updated, doc: res.doc };
}
const RESEAL_SOURCE_STATUSES: ReadonlySet<ShipmentDoc["status"]> = new Set([
  "awaiting_seal",
  "ready_to_ship",
  "pickup_scheduled",
  "cancelled",
]);
const RESEAL_TARGET_STATUSES: ReadonlySet<ShipmentDoc["status"]> = new Set([
  "ready_to_ship",
  "in_transit",
]);
const RECONCILE_CANCELLED_TARGET_STATUSES: ReadonlySet<ShipmentDoc["status"]> = new Set([
  "pickup_scheduled",
  "in_transit",
  "signed",
]);
export async function replaceShipmentOnResealTx(
  db: DbReadWrite,
  expectedVersion: number,
  targetShipDoc: ShipmentDoc,
): Promise<{ updated: boolean; doc: ShipmentDoc | null }> {
  if (!RESEAL_TARGET_STATUSES.has(targetShipDoc.status)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Illegal reseal target status on shipments/${targetShipDoc._id}: ${targetShipDoc.status}`,
      { col: COLLECTIONS.SHIPMENTS, id: targetShipDoc._id, to: targetShipDoc.status },
    );
  }
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.SHIPMENTS,
    targetShipDoc._id,
    (cur) => {
      if (cur.version !== expectedVersion) return false;
      if (!RESEAL_SOURCE_STATUSES.has(cur.status)) {
        throw new AppError(
          ERROR_CODES.INVALID_STATE_TRANSITION,
          `Illegal reseal source status on shipments/${targetShipDoc._id}: ${cur.status} -> ${targetShipDoc.status}`,
          { col: COLLECTIONS.SHIPMENTS, id: targetShipDoc._id, from: cur.status, to: targetShipDoc.status },
        );
      }
      if (
        cur.status !== targetShipDoc.status &&
        cur.status !== "cancelled" &&
        !canTransition(SHIPMENT_STATUS_SPEC, cur.status, targetShipDoc.status)
      ) {
        throw new AppError(
          ERROR_CODES.INVALID_STATE_TRANSITION,
          `Illegal reseal transition on shipments/${targetShipDoc._id}: ${cur.status} -> ${targetShipDoc.status}`,
          { col: COLLECTIONS.SHIPMENTS, id: targetShipDoc._id, from: cur.status, to: targetShipDoc.status },
        );
      }
      return true;
    },
    () => ({ ...targetShipDoc, version: expectedVersion + 1 }),
  );
}
export async function reopenAlertTicketDoc<T extends TicketDoc = TicketDoc>(
  db: DbReadWrite,
  id: AcceptEntityId<"TicketId">,
  guard: (cur: T) => boolean,
  mutate: (cur: T) => T,
): Promise<{ updated: boolean; doc: T | null }> {
  const res = await atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.TICKETS,
    id,
    (cur) => guard(cur as T),
    (cur) => {
      const typed = cur as T;
      const next = mutate(typed);
      if (next.status !== "open" || next.version !== typed.version + 1) {
        throw new AppError(
          ERROR_CODES.INVALID_STATE_TRANSITION,
          `reopenAlertTicketDoc requires status="open" and version=${typed.version + 1} on tickets/${id}, got status="${String(next.status)}" version=${String(next.version)}`,
          { col: COLLECTIONS.TICKETS, id, from: typed.status, to: next.status, fromVersion: typed.version, toVersion: next.version },
        );
      }
      return next;
    },
  );
  return { updated: res.updated, doc: res.doc as T | null };
}
export async function atomicSpecValidatedTransition<C extends StatusCollectionName>(
  db: DbReadWrite,
  col: C,
  id: AcceptEntityId<CollectionIdBrandMap[NoInfer<C>]>,
  guard: (cur: StatusCollectionDocMap[C]) => boolean,
  mutate: (cur: StatusCollectionDocMap[C]) => StatusCollectionDocMap[C],
): Promise<{ updated: boolean; doc: StatusCollectionDocMap[C] | null }> {
  assertSpecCollection(col, id);
  const spec = SPEC_BY_COLLECTION[col] as StateSpec<StatusCollectionDocMap[C]["status"]>;
  return atomicTransitionStateDoc(TRANSITION_CAP, db, col, id, (cur) => guard(cur as StatusCollectionDocMap[C]), (cur) => {
    const typed = cur as StatusCollectionDocMap[C];
    const next = mutate(typed);
    if ((col as string) === COLLECTIONS.ORDER_PACKAGES && next.status !== typed.status && PACKAGE_CANCEL_TARGETS.has(next.status as OrderPackageDoc["status"])) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "ORDER_PACKAGES 取消状态流转必须经 kit/orderLifecycle.ts 事务逆向入口", { col, id, from: typed.status, to: next.status });
    }
    if (next.status !== typed.status && !canTransition(spec, typed.status, next.status)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Illegal state transition on ${col}/${id}: ${typed.status} -> ${next.status}`, { col, id, from: typed.status, to: next.status });
    }
    return next as CollectionDocMap[C];
  }) as Promise<{ updated: boolean; doc: StatusCollectionDocMap[C] | null }>;
}
export async function reconcileCancelledShipmentPickupTx(
  db: DbReadWrite,
  id: AcceptEntityId<"ShipmentId">,
  guard: (cur: ShipmentDoc) => boolean,
  toStatus: "pickup_scheduled" | "in_transit" | "signed",
  patch: (cur: ShipmentDoc) => Partial<Omit<ShipmentDoc, "_id" | "status" | "version">>,
  nowUtcMs: number,
): Promise<{ updated: boolean; doc: ShipmentDoc | null }> {
  if (!RECONCILE_CANCELLED_TARGET_STATUSES.has(toStatus)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Illegal reconcile target status on shipments/${id}: ${String(toStatus)}`,
      { col: COLLECTIONS.SHIPMENTS, id, to: toStatus },
    );
  }
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.SHIPMENTS,
    id,
    (cur) => {
      if (cur.status !== "cancelled") {
        throw new AppError(
          ERROR_CODES.INVALID_STATE_TRANSITION,
          `reconcileCancelledShipmentPickupTx requires source status "cancelled" on shipments/${id}, got "${cur.status}"`,
          { col: COLLECTIONS.SHIPMENTS, id, from: cur.status, to: toStatus },
        );
      }
      return guard(cur);
    },
    (cur) => ({ ...cur, ...patch(cur), status: toStatus, version: cur.version + 1, updatedAt: nowUtcMs }),
  );
}
export async function reopenCancelledYarnClaimTx(
  db: DbReadWrite,
  id: AcceptEntityId<"YarnClaimId">,
  expectedVersion: number,
  nextDoc: YarnClaimDoc,
): Promise<{ updated: boolean; doc: YarnClaimDoc | null }> {
  if (nextDoc.status !== "confirmed" || nextDoc.version !== expectedVersion + 1) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `reopenCancelledYarnClaimTx requires status="confirmed" and version=${expectedVersion + 1} on yarnClaims/${id}, got status="${String(nextDoc.status)}" version=${String(nextDoc.version)}`,
      { col: COLLECTIONS.YARN_CLAIMS, id, to: nextDoc.status, expectedVersion, toVersion: nextDoc.version },
    );
  }
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.YARN_CLAIMS,
    id,
    (cur) => cur.status === "cancelled" && cur.version === expectedVersion,
    () => nextDoc,
  );
}
export async function insertPhotoReviewTx(tx: TxDbAdapter, doc: PhotoReviewDoc, conflictMsg = "审照单生成冲突，请重试"): Promise<void> {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "PHOTO_REVIEWS 创建必须在事务内执行");
  if (!(await tx.insert(COLLECTIONS.PHOTO_REVIEWS, doc)).inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
}
export const QC_REVIEW_ALERT_TICKET_PREFIXES = ["tkt_qc_dup_", "tkt_qc_sla_", "tkt_watch_qc_needs_admin_"] as const;
export function extractQcReviewIdFromAlertTicketId(ticketId: string): string | null {
  for (const prefix of QC_REVIEW_ALERT_TICKET_PREFIXES) {
    if (ticketId.startsWith(prefix)) return ticketId.slice(prefix.length);
  }
  return null;
}
export const isQcReviewAlertTicketId = (ticketId: string): boolean => extractQcReviewIdFromAlertTicketId(ticketId) !== null;

async function resolveQcReviewAlertTicketsTx(
  tx: TxDbAdapter,
  reviewId: string,
  to: "approved" | "rejected",
  nowUtcMs: number,
): Promise<void> {
  const reply = to === "approved" ? "关联审照单已审核通过，系统自动办结告警工单" : "关联审照单已退回或关闭，系统自动办结告警工单";
  for (const prefix of QC_REVIEW_ALERT_TICKET_PREFIXES) {
    const tkt = await tx.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(`${prefix}${reviewId}`));
    if (!tkt || (tkt.status !== "open" && tkt.status !== "processing")) continue;
    const res = await transitionDoc(tx, COLLECTIONS.TICKETS, tkt, "resolved", { reply, handlerId: "system_qc_decision" }, nowUtcMs);
    if (!res.moved) throw new AppError(ERROR_CODES.CAS_CONFLICT, `审照告警工单 ${tkt._id} 自动办结并发冲突`);
  }
}

export async function transitionPhotoReviewTx(
  tx: TxDbAdapter, rev: Pick<PhotoReviewDoc, "_id" | "status" | "version">, to: PhotoReviewDoc["status"],
  patch: StatusPatchInput<typeof COLLECTIONS.PHOTO_REVIEWS> | undefined, nowUtcMs: number, conflictMsg?: string,
): Promise<TransitionResult<PhotoReviewDoc>> {
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "PHOTO_REVIEWS 状态流转必须在事务内执行");
  const tr = await authorizedPhotoReviewTx.run(tx, () =>
    transitionStatus(tx, COLLECTIONS.PHOTO_REVIEWS as never, rev._id as never, PHOTO_REVIEW_STATUS_SPEC as never, rev.status as never, to as never, rev.version, (patch === undefined ? undefined : typeof patch === "function" ? patch : () => patch) as never, nowUtcMs),
  );
  if (!tr.moved && conflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
  if (tr.moved && (to === "approved" || to === "rejected")) {
    await resolveQcReviewAlertTicketsTx(tx, rev._id, to, nowUtcMs);
  }
  return tr as TransitionResult<PhotoReviewDoc>;
}
export async function transitionPackageCancellationTx(
  cap: PackageReversalCapability, tx: TxDbAdapter, pkg: Pick<OrderPackageDoc, "_id" | "status" | "version">,
  to: PackageCancelStatus, patch?: StatusPatchInput<typeof COLLECTIONS.ORDER_PACKAGES>, nowUtcMs: number = Date.now(),
): Promise<TransitionResult<OrderPackageDoc>> {
  if (!claimedPackageReversalCap || cap !== claimedPackageReversalCap) throw new AppError(ERROR_CODES.FORBIDDEN, "未授权的包裹取消状态流转能力令牌");
  if (!tx.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, "ORDER_PACKAGES 取消状态流转必须在事务内执行");
  return authorizedPackageCancel.run({ tx, packageId: pkg._id, toStatus: to }, () =>
    transitionStatus(tx, COLLECTIONS.ORDER_PACKAGES, pkg._id, ORDER_PACKAGE_STATUS_SPEC, pkg.status, to as DirectTransitionTarget<typeof COLLECTIONS.ORDER_PACKAGES>, pkg.version, patch === undefined ? undefined : typeof patch === "function" ? patch : () => patch, nowUtcMs),
  );
}
export const transitionDoc = <C extends GenericStatusCollectionName>(
  db: DbReadWrite, col: C, doc: Pick<StatusCollectionDocMap[C], "_id" | "status" | "version">,
  to: DirectTransitionTarget<C>, patch?: StatusPatchInput<C>, nowUtcMs?: number,
): Promise<TransitionResult<StatusCollectionDocMap[C]>> =>
  transitionStatus(db, col, doc._id as AcceptEntityId<CollectionIdBrandMap[C]>, SPEC_BY_COLLECTION[col] as StateSpec<StatusCollectionDocMap[C]["status"]>, doc.status, to, doc.version, patch === undefined ? undefined : typeof patch === "function" ? patch : () => patch, nowUtcMs);
export async function mustTransitionDoc<C extends GenericStatusCollectionName>(
  db: DbReadWrite, col: C, doc: Pick<StatusCollectionDocMap[C], "_id" | "status" | "version">,
  to: DirectTransitionTarget<C>, patch?: StatusPatchInput<C>, nowUtcMs?: number, conflictMsg?: string,
): Promise<StatusCollectionDocMap[C]> {
  const tr = await transitionDoc(db, col, doc, to, patch, nowUtcMs);
  if (!tr.moved || !tr.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg ?? `状态流转并发冲突 (${col}/${doc._id})`, { col, id: doc._id, from: doc.status, to });
  return tr.doc;
}
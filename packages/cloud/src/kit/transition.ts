import {
  AppError, BAG_STICKER_STATUS_SPEC, COLLECTIONS, DISPATCH_OFFER_STATUS_SPEC, ERROR_CODES, ORDER_PACKAGE_STATUS_SPEC,
  ORDER_STATUS_SPEC, PHOTO_REVIEW_STATUS_SPEC, RECRUIT_FUNNEL_SPEC, REFUND_STATUS_SPEC, SHIPMENT_STATUS_SPEC,
  TICKET_STATUS_SPEC, YARN_CLAIM_STATUS_SPEC, canTransition, type AcceptEntityId, type BagStickerDoc,
  type CollectionIdBrandMap, type DispatchOfferDoc, type OrderDoc, type OrderPackageDoc, type PhotoReviewDoc,
  type RefundDoc, type ShipmentDoc, type StateSpec, type TicketDoc, type YarnClaimDoc
} from "@wxtz/shared";
import { atomicTransitionStateDoc, claimTransitionCapability, type BaseDoc, type CollectionDocMap, type DbReadWrite } from "./db.ts";

const TRANSITION_CAP = claimTransitionCapability("transition");

export interface VersionedStatusDoc<S extends string> extends BaseDoc { status: S; version: number; updatedAt?: number }
export interface StatusCollectionDocMap {
  orderPackages: OrderPackageDoc; dispatchOffers: DispatchOfferDoc; photoReviews: PhotoReviewDoc; shipments: ShipmentDoc;
  refunds: RefundDoc; tickets: TicketDoc; yarnClaims: YarnClaimDoc; bagStickers: BagStickerDoc;
}
export type StatusCollectionName = keyof StatusCollectionDocMap;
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
export async function transitionStatus<C extends StatusCollectionName>(
  db: DbReadWrite, col: C, id: AcceptEntityId<CollectionIdBrandMap[NoInfer<C>]>, spec: StateSpec<StatusCollectionDocMap[C]["status"]>,
  from: StatusCollectionDocMap[C]["status"], to: StatusCollectionDocMap[C]["status"], expectedVersion: number,
  patch?: (current: StatusCollectionDocMap[C]) => Partial<Omit<StatusCollectionDocMap[C], "_id" | "status" | "version">>,
  nowUtcMs: number = Date.now(),
): Promise<TransitionResult<StatusCollectionDocMap[C]>> {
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
export async function revokeActiveDispatchOfferTx(
  db: DbReadWrite,
  id: AcceptEntityId<"DispatchOfferId">,
  toStatus: "cancelled" | "timeout",
  nowUtcMs: number,
  opts?: { allowPending?: boolean; expectedWeaverId?: string },
): Promise<{ updated: boolean; doc: DispatchOfferDoc | null }> {
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.DISPATCH_OFFERS,
    id,
    (cur) =>
      (cur.status === "accepted" || (opts?.allowPending === true && cur.status === "pending")) &&
      (opts?.expectedWeaverId === undefined || cur.weaverId === opts.expectedWeaverId),
    (cur) => ({ ...cur, status: toStatus, respondedAt: nowUtcMs, version: cur.version + 1 }),
  );
}
export async function replaceShipmentOnResealTx(
  db: DbReadWrite,
  expectedVersion: number,
  targetShipDoc: ShipmentDoc,
): Promise<{ updated: boolean; doc: ShipmentDoc | null }> {
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.SHIPMENTS,
    targetShipDoc._id,
    (cur) => cur.version === expectedVersion,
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
    (cur) => mutate(cur as T),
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
  const spec = SPEC_BY_COLLECTION[col] as StateSpec<StatusCollectionDocMap[C]["status"]>;
  return atomicTransitionStateDoc(TRANSITION_CAP, db, col, id, (cur) => guard(cur as StatusCollectionDocMap[C]), (cur) => {
    const typed = cur as StatusCollectionDocMap[C];
    const next = mutate(typed);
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
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.SHIPMENTS,
    id,
    guard,
    (cur) => ({ ...cur, ...patch(cur), status: toStatus, version: cur.version + 1, updatedAt: nowUtcMs }),
  );
}
export async function reopenCancelledYarnClaimTx(
  db: DbReadWrite,
  id: AcceptEntityId<"YarnClaimId">,
  expectedVersion: number,
  nextDoc: YarnClaimDoc,
): Promise<{ updated: boolean; doc: YarnClaimDoc | null }> {
  return atomicTransitionStateDoc(
    TRANSITION_CAP,
    db,
    COLLECTIONS.YARN_CLAIMS,
    id,
    (cur) => cur.status === "cancelled" && cur.version === expectedVersion,
    () => nextDoc,
  );
}
export const transitionDoc = <C extends StatusCollectionName>(
  db: DbReadWrite, col: C, doc: Pick<StatusCollectionDocMap[C], "_id" | "status" | "version">,
  to: StatusCollectionDocMap[C]["status"], patch?: StatusPatchInput<C>, nowUtcMs?: number,
): Promise<TransitionResult<StatusCollectionDocMap[C]>> =>
  transitionStatus(db, col, doc._id as AcceptEntityId<CollectionIdBrandMap[C]>, SPEC_BY_COLLECTION[col] as StateSpec<StatusCollectionDocMap[C]["status"]>, doc.status, to, doc.version, patch === undefined ? undefined : typeof patch === "function" ? patch : () => patch, nowUtcMs);
export async function mustTransitionDoc<C extends StatusCollectionName>(
  db: DbReadWrite, col: C, doc: Pick<StatusCollectionDocMap[C], "_id" | "status" | "version">,
  to: StatusCollectionDocMap[C]["status"], patch?: StatusPatchInput<C>, nowUtcMs?: number, conflictMsg?: string,
): Promise<StatusCollectionDocMap[C]> {
  const tr = await transitionDoc(db, col, doc, to, patch, nowUtcMs);
  if (!tr.moved || !tr.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg ?? `状态流转并发冲突 (${col}/${doc._id})`, { col, id: doc._id, from: doc.status, to });
  return tr.doc;
}
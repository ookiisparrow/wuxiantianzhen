import {
  AppError, BAG_STICKER_STATUS_SPEC, DISPATCH_OFFER_STATUS_SPEC, ERROR_CODES, ORDER_PACKAGE_STATUS_SPEC, PHOTO_REVIEW_STATUS_SPEC, RECRUIT_FUNNEL_SPEC,
  REFUND_STATUS_SPEC, SHIPMENT_STATUS_SPEC, TICKET_STATUS_SPEC, YARN_CLAIM_STATUS_SPEC, canTransition, type AcceptEntityId, type BagStickerDoc,
  type CollectionIdBrandMap, type DispatchOfferDoc, type OrderPackageDoc, type PhotoReviewDoc, type RefundDoc, type ShipmentDoc, type StateSpec,
  type TicketDoc, type YarnClaimDoc
} from "@wxtz/shared";
import type { BaseDoc, CollectionDocMap, DbReadWrite } from "./db.ts";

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
  const res = await db.atomicUpdate<never, C>(
    col, id, (cur) => (cur as StatusCollectionDocMap[C]).status === from && (cur as StatusCollectionDocMap[C]).version === expectedVersion,
    (cur) => {
      const typed = cur as StatusCollectionDocMap[C];
      return { ...typed, ...(patch ? patch(typed) : {}), status: to, version: typed.version + 1, updatedAt: nowUtcMs } as CollectionDocMap[C];
    },
  );
  return { moved: res.updated, doc: res.doc as StatusCollectionDocMap[C] | null };
}
export const transitionDoc = <C extends StatusCollectionName>(
  db: DbReadWrite, col: C, doc: Pick<StatusCollectionDocMap[C], "_id" | "status" | "version">,
  to: StatusCollectionDocMap[C]["status"], patch?: StatusPatchInput<C>, nowUtcMs?: number,
): Promise<TransitionResult<StatusCollectionDocMap[C]>> =>
  transitionStatus(db, col, doc._id, SPEC_BY_COLLECTION[col] as StateSpec<StatusCollectionDocMap[C]["status"]>, doc.status, to, doc.version, patch === undefined ? undefined : typeof patch === "function" ? patch : () => patch, nowUtcMs);
export async function mustTransitionDoc<C extends StatusCollectionName>(
  db: DbReadWrite, col: C, doc: Pick<StatusCollectionDocMap[C], "_id" | "status" | "version">,
  to: StatusCollectionDocMap[C]["status"], patch?: StatusPatchInput<C>, nowUtcMs?: number, conflictMsg?: string,
): Promise<StatusCollectionDocMap[C]> {
  const tr = await transitionDoc(db, col, doc, to, patch, nowUtcMs);
  if (!tr.moved || !tr.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg ?? `状态流转并发冲突 (${col}/${doc._id})`, { col, id: doc._id, from: doc.status, to });
  return tr.doc;
}
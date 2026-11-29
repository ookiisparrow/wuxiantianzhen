import {
  AppError,
  ERROR_CODES,
  canTransition,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type RefundDoc,
  type ShipmentDoc,
  type StateSpec,
  type TicketDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import type { BaseDoc, DbAdapter } from "./db.ts";

export interface VersionedStatusDoc<S extends string> extends BaseDoc {
  status: S;
  version: number;
  updatedAt?: number;
}

export interface StatusCollectionDocMap {
  orderPackages: OrderPackageDoc;
  dispatchOffers: DispatchOfferDoc;
  photoReviews: PhotoReviewDoc;
  shipments: ShipmentDoc;
  refunds: RefundDoc;
  tickets: TicketDoc;
  yarnClaims: YarnClaimDoc;
  bagStickers: BagStickerDoc;
}

export type StatusCollectionName = keyof StatusCollectionDocMap;

export interface TransitionResult<T> {
  moved: boolean;
  doc: T | null;
}

/**
 * Single authoritative CAS state transition engine (docs/07 §1.3 #3).
 * All one-time side effects MUST be strictly gated on `result.moved === true`.
 */
export async function transitionStatus<C extends StatusCollectionName>(
  db: DbAdapter,
  col: C,
  id: string,
  spec: StateSpec<StatusCollectionDocMap[C]["status"]>,
  from: StatusCollectionDocMap[C]["status"],
  to: StatusCollectionDocMap[C]["status"],
  expectedVersion: number,
  patch?: (
    current: StatusCollectionDocMap[C],
  ) => Partial<Omit<StatusCollectionDocMap[C], "_id" | "status" | "version">>,
  nowUtcMs: number = Date.now(),
): Promise<TransitionResult<StatusCollectionDocMap[C]>> {
  if (!canTransition(spec, from, to)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Illegal state transition on ${col}/${id}: ${from} -> ${to}`,
      { col, id, from, to },
    );
  }

  const res = await db.atomicUpdate<StatusCollectionDocMap[C]>(
    col,
    id,
    (cur) => cur.status === from && cur.version === expectedVersion,
    (cur) => {
      const extra = patch ? patch(cur) : {};
      return {
        ...cur,
        ...extra,
        status: to,
        version: cur.version + 1,
        updatedAt: nowUtcMs,
      };
    },
  );

  return { moved: res.updated, doc: res.doc };
}

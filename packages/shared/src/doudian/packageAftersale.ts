import type { OrderPackageDoc, PackageAftersaleState } from "../schemas.ts";
import type { OrderPackageStatus, ShipmentStatus } from "../status.ts";

export type PackageOrderAftersaleStage = "pending_review" | "confirmed";

export type PackageAftersaleProjection = Pick<
  OrderPackageDoc,
  | "aftersaleState"
  | "aftersaleOrderIds"
  | "pendingAftersaleOrderIds"
  | "confirmedRefundOrderIds"
  | "orderAftersaleMap"
  | "aftersaleRequestedAt"
  | "aftersaleNote"
  | "aftersaleReturnTrackingNo"
>;

export function extractOrderAftersaleMap(
  pkg: Pick<
    OrderPackageDoc,
    "aftersaleState" | "aftersaleOrderIds" | "pendingAftersaleOrderIds" | "confirmedRefundOrderIds" | "orderAftersaleMap"
  >,
): Record<string, PackageOrderAftersaleStage> {
  const out: Record<string, PackageOrderAftersaleStage> = {};
  if (pkg.orderAftersaleMap && typeof pkg.orderAftersaleMap === "object") {
    for (const [k, v] of Object.entries(pkg.orderAftersaleMap)) {
      const clean = k.trim();
      if (clean && (v === "pending_review" || v === "confirmed")) out[clean] = v;
    }
  }
  for (const id of pkg.pendingAftersaleOrderIds ?? []) {
    const clean = id.trim();
    if (clean && !out[clean]) out[clean] = "pending_review";
  }
  for (const id of pkg.confirmedRefundOrderIds ?? []) {
    const clean = id.trim();
    if (clean && !out[clean]) out[clean] = "confirmed";
  }
  if (pkg.aftersaleOrderIds?.length) {
    const fallbackStage: PackageOrderAftersaleStage =
      pkg.aftersaleState === "cancel_pickup_pending" ? "confirmed" : "pending_review";
    for (const id of pkg.aftersaleOrderIds) {
      const clean = id.trim();
      if (clean && !out[clean]) out[clean] = fallbackStage;
    }
  }
  return out;
}

export function buildNormalizedPackageAftersalePatch(params: {
  pkg: Pick<
    OrderPackageDoc,
    | "status"
    | "orderIds"
    | "externalOrderIds"
    | "aftersaleState"
    | "aftersaleOrderIds"
    | "pendingAftersaleOrderIds"
    | "confirmedRefundOrderIds"
    | "orderAftersaleMap"
    | "aftersaleRequestedAt"
  >;
  mutateMap: (current: Record<string, PackageOrderAftersaleStage>) => void;
  survivingKeys?: ReadonlySet<string>;
  forcedState?: PackageAftersaleState;
  shipStatus?: ShipmentStatus;
  now: number;
  note?: string;
  returnTrackingNo?: string;
}): PackageAftersaleProjection {
  const map = extractOrderAftersaleMap(params.pkg);
  params.mutateMap(map);

  const allowed =
    params.survivingKeys ??
    new Set([...(params.pkg.externalOrderIds ?? []), ...(params.pkg.orderIds ?? [])].map((s) => s.trim()).filter(Boolean));
  const filtered: Record<string, PackageOrderAftersaleStage> = {};
  for (const [k, v] of Object.entries(map)) {
    const clean = k.trim();
    if (!clean) continue;
    if (allowed.size === 0 || allowed.has(clean)) filtered[clean] = v;
  }

  const allIds = Object.keys(filtered);
  if (allIds.length === 0) {
    return {
      aftersaleState: undefined,
      aftersaleOrderIds: undefined,
      pendingAftersaleOrderIds: undefined,
      confirmedRefundOrderIds: undefined,
      orderAftersaleMap: undefined,
      aftersaleRequestedAt: undefined,
      ...(params.note !== undefined ? { aftersaleNote: params.note } : {}),
    };
  }

  const pendingIds = allIds.filter((id) => filtered[id] === "pending_review");
  const confirmedIds = allIds.filter((id) => filtered[id] === "confirmed");

  let nextState: PackageAftersaleState;
  if (params.forcedState) {
    nextState = params.forcedState;
  } else if (params.pkg.status === "signed") {
    nextState = "signed_return_pending";
  } else if (params.pkg.status === "shipped") {
    nextState = "in_transit_intercept";
  } else if (confirmedIds.length > 0 && (params.shipStatus === "pickup_scheduled" || params.pkg.aftersaleState === "cancel_pickup_pending")) {
    nextState = "cancel_pickup_pending";
  } else if (params.pkg.aftersaleState === "cancel_pickup_pending" && confirmedIds.length > 0) {
    nextState = "cancel_pickup_pending";
  } else {
    nextState = "pending_review";
  }

  return {
    aftersaleState: nextState,
    orderAftersaleMap: filtered,
    aftersaleOrderIds: allIds,
    pendingAftersaleOrderIds: pendingIds.length > 0 ? pendingIds : undefined,
    confirmedRefundOrderIds: confirmedIds.length > 0 ? confirmedIds : undefined,
    aftersaleRequestedAt: params.pkg.aftersaleRequestedAt ?? params.now,
    ...(params.note !== undefined ? { aftersaleNote: params.note } : {}),
    ...(params.returnTrackingNo ? { aftersaleReturnTrackingNo: params.returnTrackingNo } : {}),
  };
}

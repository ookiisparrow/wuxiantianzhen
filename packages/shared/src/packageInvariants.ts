import { AppError, ERROR_CODES } from "./errors.ts";
import type { OrderPackageDoc, ShipmentDoc } from "./schemas.ts";
import type { OrderPackageStatus, ShipmentStatus } from "./status.ts";

const PRE_SHIP_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "confirming",
  "waiting_dispatch",
  "offered",
  "making",
  "photo_review",
  "awaiting_seal",
]);

const ACTIVE_OR_POST_PICKUP_SHIPMENT_STATUSES: ReadonlySet<ShipmentStatus> = new Set([
  "pickup_scheduled",
  "in_transit",
  "signed",
]);

const POST_PICKUP_SHIPMENT_STATUSES: ReadonlySet<ShipmentStatus> = new Set([
  "in_transit",
  "signed",
]);

const POST_PICKUP_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "shipped",
  "signed",
  "settled_ready",
  "settled",
]);

const PRE_PICKUP_OR_CANCELLED_SHIPMENT_STATUSES: ReadonlySet<ShipmentStatus> = new Set([
  "awaiting_seal",
  "ready_to_ship",
  "pickup_scheduled",
  "cancelled",
]);

const TERMINAL_CANCELLED_OR_RETURNED_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "cancelled_full",
  "cancelled_made",
  "returned",
  "quality_refunded",
]);

export function checkOrderPackageDisjointAftersaleSets(
  pkg: Pick<OrderPackageDoc, "_id" | "confirmedRefundOrderIds" | "pendingAftersaleOrderIds">,
): string[] {
  const confirmed = pkg.confirmedRefundOrderIds;
  const pending = pkg.pendingAftersaleOrderIds;
  if (!confirmed?.length || !pending?.length) return [];
  const confirmedSet = new Set(confirmed.map((id) => id.trim()).filter(Boolean));
  const overlap = [...new Set(pending.map((id) => id.trim()).filter((id) => id.length > 0 && confirmedSet.has(id)))];
  if (overlap.length === 0) return [];
  return [
    `Law6: package ${pkg._id} confirmedRefundOrderIds and pendingAftersaleOrderIds overlap on order ID(s): ${overlap.join(", ")}`,
  ];
}

export function checkPackageShipmentInvariant(
  pkg: OrderPackageDoc,
  ship: ShipmentDoc | null | undefined,
): string[] {
  const violations: string[] = [];

  if (PRE_SHIP_PACKAGE_STATUSES.has(pkg.status) && ship && ACTIVE_OR_POST_PICKUP_SHIPMENT_STATUSES.has(ship.status)) {
    violations.push(
      `Law1: package ${pkg._id} in pre-ship status "${pkg.status}" cannot pair with active shipment status "${ship.status}"`,
    );
  }
  if ((pkg.status === "ready_to_ship" || pkg.status === "manual_hold") && ship && POST_PICKUP_SHIPMENT_STATUSES.has(ship.status)) {
    violations.push(
      `Law1: package ${pkg._id} in "${pkg.status}" cannot pair with post-pickup shipment status "${ship.status}"`,
    );
  }

  if (pkg.status === "cancelled_full" || pkg.status === "cancelled_made") {
    if (ship?.status === "pickup_scheduled" && pkg.aftersaleState !== "cancel_pickup_pending") {
      violations.push(
        `Law2: cancelled package ${pkg._id} (${pkg.status}) with pickup_scheduled shipment must carry aftersaleState="cancel_pickup_pending" (got ${String(pkg.aftersaleState)})`,
      );
    }
    if (ship?.status === "in_transit" && pkg.aftersaleState !== "in_transit_intercept") {
      violations.push(
        `Law2: cancelled package ${pkg._id} (${pkg.status}) with in_transit shipment must carry aftersaleState="in_transit_intercept" (got ${String(pkg.aftersaleState)})`,
      );
    }
    if (ship?.status === "signed" && pkg.aftersaleState !== "signed_return_pending" && pkg.aftersaleState !== "resolved") {
      violations.push(
        `Law2: cancelled package ${pkg._id} (${pkg.status}) with signed shipment must carry aftersaleState="signed_return_pending" or "resolved" (got ${String(pkg.aftersaleState)})`,
      );
    }
  }

  if (POST_PICKUP_PACKAGE_STATUSES.has(pkg.status)) {
    if (!ship) {
      violations.push(
        `Law3: post-pickup package ${pkg._id} ("${pkg.status}") requires a ShipmentDoc`,
      );
    } else if (PRE_PICKUP_OR_CANCELLED_SHIPMENT_STATUSES.has(ship.status)) {
      violations.push(
        `Law3: post-pickup package ${pkg._id} ("${pkg.status}") cannot pair with pre-pickup/cancelled shipment status "${ship.status}"`,
      );
    }
  }
  if ((pkg.status === "shipped" || ship?.status === "in_transit") && typeof ship?.pickedUpAt !== "number") {
    violations.push(
      `Law3: package ${pkg._id} ("${pkg.status}") with shipment "${ship?.status}" must record numeric pickedUpAt`,
    );
  }

  if (!TERMINAL_CANCELLED_OR_RETURNED_STATUSES.has(pkg.status)) {
    const validKeys = new Set(
      [...(pkg.externalOrderIds ?? []), ...(pkg.orderIds ?? [])].map((s) => s.trim()).filter(Boolean),
    );
    if (validKeys.size > 0) {
      const checkIds = (label: string, ids: readonly string[] | undefined) => {
        if (!ids?.length) return;
        const dangling = ids.filter((id) => !validKeys.has(id.trim()));
        if (dangling.length > 0) {
          violations.push(`Law4: package ${pkg._id} ${label} contains dangling order ID(s) not in package: ${dangling.join(", ")}`);
        }
      };
      if (pkg.orderAftersaleMap) checkIds("orderAftersaleMap", Object.keys(pkg.orderAftersaleMap));
      checkIds("pendingAftersaleOrderIds", pkg.pendingAftersaleOrderIds);
      checkIds("confirmedRefundOrderIds", pkg.confirmedRefundOrderIds);
    }
  }

  if (pkg.aftersaleState === "cancel_pickup_pending" && (pkg.status === "shipped" || pkg.status === "signed")) {
    violations.push(
      `Law5: package ${pkg._id} in "${pkg.status}" cannot remain in aftersaleState="cancel_pickup_pending" (must escalate to in_transit_intercept or signed_return_pending)`,
    );
  }

  violations.push(...checkOrderPackageDisjointAftersaleSets(pkg));

  return violations;
}

export function assertPackageShipmentInvariant(
  pkg: OrderPackageDoc,
  ship: ShipmentDoc | null | undefined,
): void {
  const violations = checkPackageShipmentInvariant(pkg, ship);
  if (violations.length > 0) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `包裹与运单乘积状态不变量违背 (${pkg._id})：${violations.join("；")}`,
      { packageId: pkg._id, violations },
    );
  }
}

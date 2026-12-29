import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, toCstDate,
  type OrderPackageDoc, type ShipmentDoc,
} from "@wxtz/shared";
import { runBounded } from "../../kit/concurrency.ts";
import { getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { hasActiveAftersaleFreeze, tryHoldUnpickedPackageForQuarantine } from "../../kit/orderLifecycle.ts";
import { BatchSystemicFaultTracker, runQuarantinedEntityStep } from "../../kit/resilience.ts";
import type { LogisticsPort } from "../../ports/index.ts";
import { confirmPackageSigned, weaverReportCourierNoShow } from "../fulfillment.ts";

const SELF_SHIP_AUTO_CONFIRM_MS = 10 * DAY_MS;
const OVERDUE_MP_PICKUP_MS = 6 * HOUR_MS;
const SWEEP_BATCH_LIMIT = 50;

export async function sweepOverdueSelfShipAutoConfirm(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts: { autoConfirmAfterMs?: number; limit?: number } = {},
): Promise<{ checkedCount: number; confirmedCount: number; skippedCount: number }> {
  const cutoff = nowUtcMs - (opts.autoConfirmAfterMs ?? SELF_SHIP_AUTO_CONFIRM_MS);
  const candidates = await db.findWhere<ShipmentDoc>(
    COLLECTIONS.SHIPMENTS,
    { fulfillMode: "weaver_self_ship", status: "in_transit" },
    (s) => (s.pickedUpAt ?? s.updatedAt) <= cutoff,
    { orderBy: { field: "updatedAt", direction: "asc" }, limit: Math.max(1, Math.trunc(opts.limit ?? SWEEP_BATCH_LIMIT)) },
  );
  if (candidates.length === 0) return { checkedCount: 0, confirmedCount: 0, skippedCount: 0 };
  const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, candidates.map((s) => s.packageId));
  let confirmedCount = 0, skippedCount = 0;
  const faultTracker = new BatchSystemicFaultTracker();
  await runBounded(candidates, 8, async (ship) => {
    const pkg = pkgMap.get(ship.packageId);
    if (!pkg || pkg.status !== "shipped" || hasActiveAftersaleFreeze(pkg) || (pkg.shippedAt ?? nowUtcMs) > cutoff) {
      skippedCount++;
      return;
    }
    const step = await runQuarantinedEntityStep(
      { db, service: "fulfillment_sweep", operation: "self_ship_auto_confirm", entityId: pkg._id, packageId: pkg._id, nowUtcMs, tracker: faultTracker },
      () => confirmPackageSigned(db, { packageId: pkg._id, signedAtMs: nowUtcMs, operatorId: "system_self_ship_10d_fallback", now: nowUtcMs }),
    );
    if (step.status === "ok") confirmedCount++;
    else skippedCount++;
  });
  return { checkedCount: candidates.length, confirmedCount, skippedCount };
}

export async function sweepOverdueMpPickups(
  db: DbAdapter,
  logisticsPort?: LogisticsPort,
  nowUtcMs: number = Date.now(),
  opts: { overdueMs?: number; limit?: number } = {},
): Promise<{ checkedCount: number; reshippedCount: number; escalatedCount: number; skippedCount: number }> {
  if (!logisticsPort) return { checkedCount: 0, reshippedCount: 0, escalatedCount: 0, skippedCount: 0 };
  const cst = toCstDate(nowUtcMs);
  const cstMinutes = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  if (cstMinutes < 8 * 60 + 30 || cstMinutes > 18 * 60) {
    return { checkedCount: 0, reshippedCount: 0, escalatedCount: 0, skippedCount: 0 };
  }
  const cutoff = nowUtcMs - (opts.overdueMs ?? OVERDUE_MP_PICKUP_MS);
  const targetLimit = Math.max(1, Math.trunc(opts.limit ?? SWEEP_BATCH_LIMIT));
  const pageSize = Math.max(targetLimit, SWEEP_BATCH_LIMIT);
  const maxScan = Math.min(Math.max(targetLimit * 5, 200), 1000);
  const eligible: Array<{ ship: ShipmentDoc; weaverId: NonNullable<OrderPackageDoc["assignedWeaverId"]> }> = [];
  const seenShipIds = new Set<string>();
  let cursorUpdatedAt: number | undefined, totalScanned = 0, checkedCount = 0, reshippedCount = 0, escalatedCount = 0, skippedCount = 0;
  while (totalScanned < maxScan && eligible.length < targetLimit) {
    const page = await db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled", ...(cursorUpdatedAt !== undefined ? { updatedAt: { $gte: cursorUpdatedAt } } : {}) },
      (s) => !s.pickedUpAt && (s.pickupScheduledAt ?? s.updatedAt) <= cutoff && (s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT,
      { orderBy: { field: "updatedAt", direction: "asc" }, limit: pageSize },
    );
    const freshBatch = page.filter((s) => !seenShipIds.has(s._id));
    if (freshBatch.length === 0) break;
    for (const s of freshBatch) seenShipIds.add(s._id);
    totalScanned += freshBatch.length;
    const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, freshBatch.map((s) => s.packageId));
    for (const ship of freshBatch) {
      checkedCount++;
      const pkg = pkgMap.get(ship.packageId);
      if (!pkg || pkg.channel !== "mp_wechat" || pkg.status !== "ready_to_ship" || !pkg.assignedWeaverId || hasActiveAftersaleFreeze(pkg)) {
        skippedCount++;
        continue;
      }
      eligible.push({ ship, weaverId: pkg.assignedWeaverId });
      if (eligible.length >= targetLimit) break;
    }
    if (page.length < pageSize) break;
    const lastUpdatedAt = page[page.length - 1]!.updatedAt;
    cursorUpdatedAt = lastUpdatedAt === cursorUpdatedAt || page[0]!.updatedAt === lastUpdatedAt ? lastUpdatedAt + 1 : lastUpdatedAt;
  }
  if (eligible.length === 0) return { checkedCount, reshippedCount, escalatedCount, skippedCount };
  const faultTracker = new BatchSystemicFaultTracker();
  await runBounded(eligible, 4, async ({ ship, weaverId }) => {
    const pkgId = ship.packageId;
    const step = await runQuarantinedEntityStep(
      {
        db, service: "fulfillment_sweep", operation: "overdue_mp_pickup_reship", entityId: pkgId, packageId: pkgId, nowUtcMs, tracker: faultTracker,
        onHoldPackage: (reason) => tryHoldUnpickedPackageForQuarantine(db, pkgId, reason, nowUtcMs),
      },
      () => weaverReportCourierNoShow(db, {
        packageId: pkgId,
        weaverId,
        reason: "超过6小时未揽收自动换约快递100上门",
        logisticsPort,
        nowUtcMs,
      }),
    );
    if (step.status !== "ok") skippedCount++;
    else if (step.value.mode === "auto_reship_queued") reshippedCount++;
    else escalatedCount++;
  });
  return { checkedCount, reshippedCount, escalatedCount, skippedCount };
}

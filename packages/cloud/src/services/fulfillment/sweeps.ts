import {
  AUTO_RESHIP_MAX_COUNT, COLLECTIONS, DAY_MS, HOUR_MS, toCstDate,
  type OrderPackageDoc, type ShipmentDoc,
} from "@wxtz/shared";
import { runBounded } from "../../kit/concurrency.ts";
import { getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { hasActiveAftersaleFreeze, tryHoldUnpickedPackageForQuarantine } from "../../kit/orderLifecycle.ts";
import { BatchSystemicFaultTracker, runQuarantinedEntityStep } from "../../kit/resilience.ts";
import type { LogisticsPort } from "../../ports/index.ts";
import { type AscKeysetCursor, advanceAscKeysetCursor, confirmPackageSigned, isAfterAscKeysetCursor, weaverReportCourierNoShow } from "../fulfillment.ts";

const SELF_SHIP_AUTO_CONFIRM_MS = 10 * DAY_MS;
const OVERDUE_MP_PICKUP_MS = 6 * HOUR_MS;
const SWEEP_BATCH_LIMIT = 50;
const safeLimit = (raw: number | undefined, fallback: number): number =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.max(1, Math.trunc(raw)) : fallback;

async function scanShipmentsByUpdatedAt<T>(
  db: DbAdapter,
  baseFilter: { fulfillMode: ShipmentDoc["fulfillMode"]; status: ShipmentDoc["status"] },
  shipRefine: (s: ShipmentDoc) => boolean,
  targetLimit: number,
  matchPkg: (ship: ShipmentDoc, pkg: OrderPackageDoc | undefined) => T | null,
): Promise<{ matched: T[]; checkedCount: number; skippedCount: number }> {
  const pageSize = Math.max(targetLimit, SWEEP_BATCH_LIMIT);
  const maxScan = Math.min(Math.max(targetLimit * 5, 200), 1000);
  const matched: T[] = [];
  const seenShipIds = new Set<string>();
  let cursor: AscKeysetCursor | undefined, totalScanned = 0, checkedCount = 0, skippedCount = 0;
  while (totalScanned < maxScan && matched.length < targetLimit) {
    const curCursor = cursor;
    const page = await db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { ...baseFilter, ...(curCursor ? { updatedAt: { $gte: curCursor.value } } : {}) },
      (s) => isAfterAscKeysetCursor(curCursor, s.updatedAt, s._id) && !seenShipIds.has(s._id) && shipRefine(s),
      { orderBy: { field: "updatedAt", direction: "asc" }, limit: pageSize },
    );
    if (page.length === 0) break;
    const remaining = maxScan - totalScanned;
    const batch = page.length > remaining ? page.slice(0, remaining) : page;
    cursor = advanceAscKeysetCursor(curCursor, batch, (s) => s.updatedAt);
    for (const s of batch) seenShipIds.add(s._id);
    totalScanned += batch.length;
    const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, batch.map((s) => s.packageId));
    for (const ship of batch) {
      checkedCount++;
      const hit = matchPkg(ship, pkgMap.get(ship.packageId));
      if (hit === null) {
        skippedCount++;
        continue;
      }
      matched.push(hit);
      if (matched.length >= targetLimit) break;
    }
    if (page.length < pageSize) break;
  }
  return { matched, checkedCount, skippedCount };
}

export async function sweepOverdueSelfShipAutoConfirm(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts: { autoConfirmAfterMs?: number; limit?: number } = {},
): Promise<{ checkedCount: number; confirmedCount: number; skippedCount: number }> {
  const cutoff = nowUtcMs - (opts.autoConfirmAfterMs ?? SELF_SHIP_AUTO_CONFIRM_MS);
  const targetLimit = safeLimit(opts.limit, SWEEP_BATCH_LIMIT);
  const { matched: eligible, checkedCount, skippedCount: initialSkipped } = await scanShipmentsByUpdatedAt(
    db,
    { fulfillMode: "weaver_self_ship", status: "in_transit" },
    (s) => (s.pickedUpAt ?? s.updatedAt) <= cutoff,
    targetLimit,
    (_ship, pkg) => (!pkg || pkg.status !== "shipped" || hasActiveAftersaleFreeze(pkg) || (pkg.shippedAt ?? nowUtcMs) > cutoff ? null : pkg),
  );
  if (eligible.length === 0) return { checkedCount, confirmedCount: 0, skippedCount: initialSkipped };
  let confirmedCount = 0, skippedCount = initialSkipped;
  const faultTracker = new BatchSystemicFaultTracker();
  await runBounded(eligible, 8, async (pkg) => {
    const step = await runQuarantinedEntityStep(
      { db, service: "fulfillment_sweep", operation: "self_ship_auto_confirm", entityId: pkg._id, packageId: pkg._id, nowUtcMs, tracker: faultTracker },
      () => confirmPackageSigned(db, { packageId: pkg._id, signedAtMs: nowUtcMs, operatorId: "system_self_ship_10d_fallback", now: nowUtcMs }),
    );
    if (step.status === "ok") confirmedCount++;
    else skippedCount++;
  });
  return { checkedCount, confirmedCount, skippedCount };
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
  const targetLimit = safeLimit(opts.limit, SWEEP_BATCH_LIMIT);
  const { matched: eligible, checkedCount, skippedCount: initialSkipped } = await scanShipmentsByUpdatedAt(
    db,
    { fulfillMode: "kuaidi100_pickup", status: "pickup_scheduled" },
    (s) => !s.pickedUpAt && (s.pickupScheduledAt ?? s.updatedAt) <= cutoff && (s.autoReshipCount ?? 0) < AUTO_RESHIP_MAX_COUNT,
    targetLimit,
    (ship, pkg) => (!pkg || pkg.channel !== "mp_wechat" || pkg.status !== "ready_to_ship" || !pkg.assignedWeaverId || hasActiveAftersaleFreeze(pkg) ? null : { ship, weaverId: pkg.assignedWeaverId }),
  );
  if (eligible.length === 0) return { checkedCount, reshippedCount: 0, escalatedCount: 0, skippedCount: initialSkipped };
  let reshippedCount = 0, escalatedCount = 0, skippedCount = initialSkipped;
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

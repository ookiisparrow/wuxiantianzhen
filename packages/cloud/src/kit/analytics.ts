import {
  COLLECTIONS, DAY_MS,
  type OrderPackageDoc, type RefundDoc, type StyleDoc, type SystemConfigDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

export interface AnalyticsStyleMetric {
  skuCode: string;
  name: string;
  riskClass: StyleDoc["riskClass"];
  soldQty: number;
  reworkRatePct: number;
  unitCostFen: number;
  craftFeeFen: number;
}

export interface AnalyticsSnapshotValue {
  computedAt: number;
  windowDays: number;
  sampledPackages: number;
  styleMetrics: AnalyticsStyleMetric[];
  excessStock: {
    weaverExcessQty: number;
    returnStationQty: number;
    totalQty: number;
  };
}

const ANALYTICS_SNAPSHOT_DOC_ID = "analyticsSnapshot";
const DEFAULT_WINDOW_DAYS = 90;
const MAX_SAMPLED_PACKAGES = 2000;
const SNAPSHOT_TTL_MS = 15 * 60 * 1000;

/**
 * Computes bounded 90-day style metrics & excess-stock snapshot without full-collection historical scans,
 * persisting the materialized view into `config/analyticsSnapshot`.
 */
export async function computeAndPersistAnalyticsSnapshot(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts?: { windowDays?: number },
): Promise<AnalyticsSnapshotValue> {
  const windowDays = opts?.windowDays ?? DEFAULT_WINDOW_DAYS;
  const sinceMs = nowUtcMs - windowDays * DAY_MS;

  const [styles, recentPkgs, stocks, stationReturns] = await Promise.all([
    db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
    db.findWhere<OrderPackageDoc>(
      COLLECTIONS.ORDER_PACKAGES,
      { updatedAt: { $gte: sinceMs } },
      undefined,
      { orderBy: { field: "updatedAt", direction: "desc" }, limit: MAX_SAMPLED_PACKAGES },
    ),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
    db.findWhere<RefundDoc>(COLLECTIONS.REFUNDS, { status: "succeeded", returnStationStatus: "received_at_station" }),
  ]);

  const soldBySku = new Map<string, number>();
  const reworkBySku = new Map<string, number>();
  for (const p of recentPkgs) {
    if (p.status === "cancelled_full") continue;
    for (const it of p.itemsSnapshot) {
      soldBySku.set(it.skuCode, (soldBySku.get(it.skuCode) ?? 0) + it.qty);
      if ((p.attemptCount ?? 0) > 1) reworkBySku.set(it.skuCode, (reworkBySku.get(it.skuCode) ?? 0) + it.qty);
    }
  }

  const styleMetrics: AnalyticsStyleMetric[] = styles.map((st) => {
    const soldQty = soldBySku.get(st._id) ?? 0;
    const reworkQty = reworkBySku.get(st._id) ?? 0;
    const costFen =
      Number(st.craftFeeFen) +
      Number(st.yarnPoolAccrualFen) +
      Number(st.weaverShipShareFen) +
      Number(st.extraAccessoryCostFen ?? 0);
    return {
      skuCode: st._id,
      name: st.name,
      riskClass: st.riskClass,
      soldQty,
      reworkRatePct: soldQty > 0 ? Number(((reworkQty / soldQty) * 100).toFixed(1)) : 0,
      unitCostFen: costFen,
      craftFeeFen: Number(st.craftFeeFen),
    };
  });

  const weaverExcessQty = stocks.reduce((s, x) => s + x.availableQty, 0);
  const returnStationQty = stationReturns.length;
  const snapshot: AnalyticsSnapshotValue = {
    computedAt: nowUtcMs,
    windowDays,
    sampledPackages: recentPkgs.length,
    styleMetrics,
    excessStock: { weaverExcessQty, returnStationQty, totalQty: weaverExcessQty + returnStationQty },
  };

  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    _id: ANALYTICS_SNAPSHOT_DOC_ID,
    value: { ...snapshot },
    updatedBy: "system_analytics",
    updatedAt: nowUtcMs,
  });

  return snapshot;
}

/** O(1) read of materialized analytics snapshot (auto-refreshes if missing or older than 15 min) + latest 30 audit logs. */
export async function getAnalyticsSummaryFast(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts?: { forceRefresh?: boolean },
) {
  const [cachedDoc, auditLogs] = await Promise.all([
    opts?.forceRefresh ? Promise.resolve(null) : db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, ANALYTICS_SNAPSHOT_DOC_ID),
    db.findWhere<{ _id: string; actorUserId: string; action: string; targetId?: string; summary: string; createdAt: number }>(
      COLLECTIONS.AUDIT_LOG,
      {},
      undefined,
      { orderBy: { field: "createdAt", direction: "desc" }, limit: 30 },
    ),
  ]);

  const raw = cachedDoc?.value as Partial<AnalyticsSnapshotValue> | undefined;
  const isFresh =
    Boolean(raw && Array.isArray(raw.styleMetrics) && raw.excessStock && typeof raw.computedAt === "number") &&
    nowUtcMs - Number(raw!.computedAt) <= SNAPSHOT_TTL_MS &&
    Number(raw!.computedAt) <= nowUtcMs + 60_000;

  const snap: AnalyticsSnapshotValue = isFresh
    ? (raw as AnalyticsSnapshotValue)
    : await computeAndPersistAnalyticsSnapshot(db, nowUtcMs);

  return {
    styleMetrics: snap.styleMetrics,
    excessStock: snap.excessStock,
    computedAt: snap.computedAt,
    windowDays: snap.windowDays,
    auditLogs,
  };
}

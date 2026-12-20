import {
  COLLECTIONS, AppError, ERROR_CODES,
  type DoudianInternalFlagColor, type DouyinLogisticsCsvRow, type DouyinOrderCsvRow,
  type DouyinRefundCsvRow, type DouyinShippingBillInputRow, type ExpectedSenderAddress,
  type ExternalOrderIndexDoc, type Fen, type ShipmentDoc, type ShipmentId, type TicketDoc, type TrackingNo, type UserDoc,
} from "@wxtz/shared";
import { ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../../kit/db.ts";
import { externalOrderIndexId } from "../../kit/ids.ts";
import { pushToMapList } from "../../kit/orderLifecycle.ts";

export type { DouyinLogisticsCsvRow, DouyinOrderCsvRow, DouyinRefundCsvRow, DouyinShippingBillInputRow };

export interface DouyinSkippedOrderError {
  externalOrderId: string;
  parentExternalOrderId?: string;
  reason: string;
}
export interface DouyinImportPreview {
  valid: boolean; blockingErrors: string[]; newOrderCount: number;
  mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number;
  skippedOrderErrors?: DouyinSkippedOrderError[];
}
export type MultiPackageRiskLevel = "single" | "same_sku" | "mixed_sku" | "collision_high_risk";
export interface DoudianDispatchGroup {
  weaverId: string; weaverNo: string; doudianShopId: string; doudianAddressAlias: string;
  doudianAddrSyncState: NonNullable<UserDoc["doudianAddrSyncState"]>;
  expectedSenderAddress?: ExpectedSenderAddress;
  blockedReason?: "dirty_addr_changed" | "not_synced"; blockedCarriers?: string[];
  preferJdUrgentRelay?: boolean; earliestDeadlineAt?: number;
  packageCount: number; pickupScheduledCount: number; unscheduledPackageCount: number; deferredPackageCount?: number;
  riskLevel: MultiPackageRiskLevel; commaOrderIds: string; unscheduledCommaOrderIds: string;
  packages: Array<{
    packageId: string; externalOrderIds: string[]; parentExternalOrderIds?: string[]; bagQrCode?: string; skuSummary: string;
    buyerCity: string; trackingNo?: string; shipmentStatus?: ShipmentDoc["status"];
    dispatchEligibleAt?: number; expectedPickupText?: string; preferJdUrgentRelay?: boolean;
    excludedCarriers?: string[]; reshipRequestedAt?: number; promisedShipDeadlineAt?: number;
    buyerNote?: string; doudianRiskTags?: string[]; courierName?: string; courierPhone?: string;
  }>;
}
export interface AutoReshipTaskItem {
  packageId: string; externalOrderIds: string[]; parentExternalOrderIds?: string[]; weaverId: string; weaverNo: string; doudianAddressAlias: string;
  expectedSenderAddress?: ExpectedSenderAddress;
  trackingNo: string; failedCarrierCode?: string; excludedCarriers: string[]; blockedCarriers: string[];
  preferJdUrgentRelay: boolean; cancelOnly?: boolean; reason: string;
}
export interface UrgentCancelShipmentTaskItem { packageId: string; externalOrderIds: string[]; trackingNo: string; reason: string }
export interface FlagSyncTaskItem { packageId: string; externalOrderIds: string[]; flagColor: DoudianInternalFlagColor }
export interface LogisticsUpdateCounts { pickupScheduledUpdated: number; shippedUpdated: number; signedUpdated: number }
export interface ShipmentMetaInput {
  shipId: ShipmentId; packageId: string; trackingNo?: TrackingNo; carrierCode?: string;
  courierName?: string; courierPhone?: string; stationPhone?: string;
  anomalyTypes?: readonly string[]; shippingCostFen?: Fen; now: number;
}

export const MAX_CSV_BATCH_ROWS = 10_000;
export const MIN_VALID_EPOCH_MS = Date.UTC(2020, 0, 1);
export const BILL_RECONCILE_CONCURRENCY = 16;
export const DOUYIN_INDEX_PREFIX = "douyin_online:";

export const isPlainRowObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const safeTrimStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
export const isValidEpochMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= MIN_VALID_EPOCH_MS;
export const sameStringList = (a?: readonly string[], b?: readonly string[]): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i]);
export const extractDouyinExtIdFromIndex = (idx: Pick<ExternalOrderIndexDoc, "_id">): string =>
  idx._id.startsWith(DOUYIN_INDEX_PREFIX) ? idx._id.slice(DOUYIN_INDEX_PREFIX.length) : idx._id;

export async function resolveDouyinExternalOrderIndices(
  db: DbAdapter, extIds: readonly string[], directIdxMap?: ReadonlyMap<string, ExternalOrderIndexDoc>,
): Promise<Map<string, ExternalOrderIndexDoc[]>> {
  const uniqueIds = [...new Set(extIds.map(safeTrimStr).filter(Boolean))], resolved = new Map<string, ExternalOrderIndexDoc[]>();
  if (uniqueIds.length === 0) return resolved;
  const directMap = directIdxMap ?? await getManyByIds<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, uniqueIds.map((id) => externalOrderIndexId("douyin_online", id)));
  const missedIds: string[] = [];
  for (const extId of uniqueIds) {
    const direct = directMap.get(externalOrderIndexId("douyin_online", extId));
    if (direct) resolved.set(extId, [direct]); else missedIds.push(extId);
  }
  if (missedIds.length > 0) {
    for (const doc of await findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", missedIds)) {
      const parentId = safeTrimStr(doc.parentExternalOrderId);
      if (parentId) pushToMapList(resolved, parentId, doc);
    }
  }
  return resolved;
}

export function assertBatchArray<T>(rows: readonly T[], fieldLabel: string, countLabel: string): void {
  if (!Array.isArray(rows)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${fieldLabel} 必须为数组`);
  if (rows.length > MAX_CSV_BATCH_ROWS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `单次${countLabel}行数不得超过 ${MAX_CSV_BATCH_ROWS} 行`);
}

export function validateLogisticsTimestamps(r: Record<string, unknown>, label: string, errors: string[], stopOnFirst: boolean): boolean {
  let ok = true;
  for (const [k, name] of [["pickedUpAtMs", "揽件"], ["signedAtMs", "签收"]] as const) {
    if (r[k] !== undefined && !isValidEpochMs(r[k])) {
      errors.push(`${label}${name}时间戳非法（须为 2020 年后的毫秒时间戳）：${String(r[k])}`);
      if (stopOnFirst) return false;
      ok = false;
    }
  }
  if (typeof r.pickedUpAtMs === "number" && typeof r.signedAtMs === "number" && r.signedAtMs < r.pickedUpAtMs) {
    errors.push(`${label}签收时间戳早于揽件时间戳：${r.signedAtMs} < ${r.pickedUpAtMs}`);
    return false;
  }
  return ok;
}

export function mergeAnomalyTypes(existing?: readonly string[], incoming?: readonly string[]): string[] | undefined {
  const merged = new Set<string>();
  for (const a of [...(existing ?? []), ...(incoming ?? [])]) { const t = safeTrimStr(a); if (t) merged.add(t); }
  return merged.size > 0 ? [...merged] : undefined;
}

export const ensureCriticalAlertTicket = (
  db: DbAdapter,
  p: { _id: string; userId: TicketDoc["userId"]; role: TicketDoc["role"]; type: TicketDoc["type"]; relatedId: string; content: string; nowUtcMs: number },
): Promise<boolean> => ensureIdempotentAlertTicket(db, { ...p, alertSeverity: "critical" });

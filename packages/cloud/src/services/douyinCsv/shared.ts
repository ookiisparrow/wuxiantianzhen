import {
  COLLECTIONS, AppError, ERROR_CODES,
  type DoudianInternalFlagColor, type DouyinLogisticsCsvRow, type DouyinOrderCsvRow,
  type DouyinRefundCsvRow, type DouyinShippingBillInputRow, type ExpectedSenderAddress,
  type ExternalOrderIndexDoc, type Fen, type ShipmentDoc, type ShipmentId, type TicketDoc, type TrackingNo, type UserDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../../kit/alerts.ts";
import { runBounded } from "../../kit/concurrency.ts";
import { findWhereChunked, type DbAdapter } from "../../kit/db.ts";
import {
  classifyExternalOrderIndex, extractDouyinExternalOrderId, getExternalOrderIndices, pushToMapList,
  resaleMismatchDlqId, resaleMismatchTicketId, type ResaleDedupMatchOutcome,
} from "../../kit/orderLifecycle.ts";
import { recordDeadLetter } from "../../kit/resilience.ts";

export type { DouyinLogisticsCsvRow, DouyinOrderCsvRow, DouyinRefundCsvRow, DouyinShippingBillInputRow };

export interface DouyinSkippedOrderError {
  externalOrderId: string;
  parentExternalOrderId?: string;
  reason: string;
}
export interface DouyinResaleConflictError {
  externalOrderId: string;
  parentExternalOrderId?: string;
  resaleRefundId: string;
  expectedSkuCode?: string;
  expectedQty?: number;
  actualSkuCode: string;
  actualQty: number;
  reason: string;
}
export interface DouyinImportPreview {
  valid: boolean; blockingErrors: string[]; newOrderCount: number;
  mergedIntoExistingPkgCount: number; refundSignalsCount: number; logisticsUpdatesCount: number;
  skippedOrderErrors?: DouyinSkippedOrderError[];
  resaleConflictErrors?: DouyinResaleConflictError[];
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

export const isPlainRowObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
export const safeTrimStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
export const isValidEpochMs = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= MIN_VALID_EPOCH_MS;
export const sameStringList = (a?: readonly string[], b?: readonly string[]): boolean =>
  (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i]);
export interface ResolvedDouyinExternalIndices {
  readonly byId: Map<string, ExternalOrderIndexDoc[]>;
  readonly resaleIds: Set<string>;
  readonly ambiguous: Map<string, { readonly doc: ExternalOrderIndexDoc; readonly reason: string }>;
}

export const collectDouyinLookupIds = (rows: ReadonlyArray<{ externalOrderId: string; parentExternalOrderId?: string }>): string[] =>
  rows.flatMap((r) => {
    const id = safeTrimStr(r.externalOrderId), pid = safeTrimStr(r.parentExternalOrderId);
    return pid ? [id, pid] : [id];
  });

export async function resolveDouyinExternalOrderIndices(
  db: DbAdapter, extIds: readonly string[], directIdxMap?: ReadonlyMap<string, ExternalOrderIndexDoc>,
): Promise<ResolvedDouyinExternalIndices> {
  const uniqueIds = [...new Set(extIds.map(safeTrimStr).filter(Boolean))], resolved = new Map<string, ExternalOrderIndexDoc[]>();
  const resaleIds = new Set<string>(), parentResaleHits = new Set<string>(), parentAmbigHits = new Set<string>(), ambiguous = new Map<string, { readonly doc: ExternalOrderIndexDoc; readonly reason: string }>();
  if (uniqueIds.length === 0) return { byId: resolved, resaleIds, ambiguous };
  const directMap = directIdxMap ?? await getExternalOrderIndices(db, uniqueIds, "dedup");
  const missedIds: string[] = [];
  for (const extId of uniqueIds) {
    const direct = directMap.get(extId);
    if (!direct) { missedIds.push(extId); continue; }
    const cls = classifyExternalOrderIndex(direct);
    if (cls.kind === "fulfillment") resolved.set(extId, [direct]);
    else if (cls.kind === "resale_dedup") resaleIds.add(extId);
    else ambiguous.set(extId, { doc: direct, reason: cls.reason });
  }
  if (missedIds.length > 0) {
    for (const doc of await findWhereChunked<ExternalOrderIndexDoc>(db, COLLECTIONS.EXTERNAL_ORDER_INDEX, "parentExternalOrderId", missedIds)) {
      const parentId = safeTrimStr(doc.parentExternalOrderId);
      if (!parentId) continue;
      const cls = classifyExternalOrderIndex(doc);
      if (cls.kind === "fulfillment") pushToMapList(resolved, parentId, doc);
      else if (cls.kind === "resale_dedup") parentResaleHits.add(parentId);
      else {
        parentAmbigHits.add(parentId);
        const entry = { doc, reason: cls.reason };
        ambiguous.set(extractDouyinExternalOrderId(doc), entry);
        if (!ambiguous.has(parentId)) ambiguous.set(parentId, entry);
      }
    }
    for (const pid of parentResaleHits) if (!resolved.has(pid) && !parentAmbigHits.has(pid)) resaleIds.add(pid);
  }
  return { byId: resolved, resaleIds, ambiguous };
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

export function buildResaleConflictError(
  p: { externalOrderId: string; parentExternalOrderId?: string; actualSkuCode: string; actualQty: number },
  mismatch: Extract<ResaleDedupMatchOutcome, { readonly matched: false }>,
): DouyinResaleConflictError {
  return {
    externalOrderId: p.externalOrderId,
    ...(p.parentExternalOrderId ? { parentExternalOrderId: p.parentExternalOrderId } : {}),
    resaleRefundId: mismatch.resaleRefundId,
    ...(mismatch.expectedSkuCode ? { expectedSkuCode: mismatch.expectedSkuCode } : {}),
    ...(mismatch.expectedQty !== undefined ? { expectedQty: mismatch.expectedQty } : {}),
    actualSkuCode: p.actualSkuCode,
    actualQty: p.actualQty,
    reason: mismatch.reason,
  };
}

export async function recordDouyinResaleMismatchAlerts(
  db: DbAdapter,
  conflicts: readonly DouyinResaleConflictError[],
  nowUtcMs: number,
): Promise<void> {
  if (conflicts.length === 0) return;
  await runBounded(conflicts.slice(0, 100), 8, async (c) => {
    const metaPayload: Record<string, unknown> = {
      externalOrderId: c.externalOrderId,
      ...(c.parentExternalOrderId ? { parentExternalOrderId: c.parentExternalOrderId } : {}),
      resaleRefundId: c.resaleRefundId,
      ...(c.expectedSkuCode ? { expectedSkuCode: c.expectedSkuCode } : {}),
      ...(c.expectedQty !== undefined ? { expectedQty: c.expectedQty } : {}),
      actualSkuCode: c.actualSkuCode,
      actualQty: c.actualQty,
    };
    await recordDeadLetter(db, {
      id: resaleMismatchDlqId(c.externalOrderId),
      service: "douyin_csv",
      operation: "douyin_resale_mismatch",
      targetId: c.externalOrderId,
      errorMessage: c.reason,
      payload: metaPayload,
      nowUtcMs,
    });
    await ensureCriticalAlertTicket(db, {
      _id: resaleMismatchTicketId(c.externalOrderId),
      userId: "admin",
      role: "admin",
      type: "after_sale",
      relatedId: c.resaleRefundId || c.externalOrderId,
      nowUtcMs,
      content: `抖店重售占号明细冲突（订单 ${c.externalOrderId}，退货单 ${c.resaleRefundId}）：${c.reason}，已隔离进死信队列 douyin_resale_mismatch，请人工核对并通过重售纠错改绑释放错单`,
    });
    await emitAdminSystemAlert(db, {
      alertId: `alrt_dy_resale_mismatch_${c.externalOrderId}`,
      scene: "douyin_resale_mismatch",
      payload: { ...metaPayload, reason: c.reason },
      nowUtcMs,
    });
  });
}

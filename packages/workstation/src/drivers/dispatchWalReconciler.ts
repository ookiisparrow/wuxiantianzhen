import { classifyWorkstationFault } from "@wxtz/shared";
import type { PassiveCaptureResult } from "../egoDriver.ts";
import { chunkArray } from "../fsUtils.ts";
import { mergeDoudianParcelResponses } from "../jsonParsers.ts";
import {
  buildWalReconciliationPlan,
  decidePostReconcileWalState,
  filterRemainingWalAfterParcelsImport,
  isReshipWalCheckpoint,
  matchParcelRowsForWalReconciliation,
  planPostParcelsImportWalUpdate,
  resolveReshipWalPackageId,
} from "../kernel/dispatchReship.kernel.ts";
import {
  DispatchWalStuckError,
  deriveDispatchCheckpointKey,
  hasSubmittingDispatchCheckpoint,
  isPendingDispatchCheckpoint,
  loadDispatchCheckpoints,
  loadPendingDispatchCheckpoints,
  saveDispatchCheckpoints,
  type DispatchWalStuckEntry,
  type DispatchWeaverCheckpoint,
} from "../stateStore.ts";

export interface DouyinLogisticsImportResponse {
  pickupScheduledUpdated?: number;
  shippedUpdated?: number;
  signedUpdated?: number;
  notFoundIds?: string[];
  casConflictIds?: string[];
  casConflictExternalOrderIds?: string[];
}

export interface LogisticsImportFailureSummary {
  failedExternalOrderIds: Set<string>;
  hasAnyCasConflict: boolean;
  casConflictCount: number;
  notFoundCount: number;
}

/**
 * L4-01 Fail-Closed extractor for `admin.importDouyinLogistics` responses.
 * Uses `casConflictExternalOrderIds` (A1 contract) for per-order matching, and
 * falls back to marking the entire chunk conflicted whenever `casConflictIds`
 * is non-empty without `casConflictExternalOrderIds` so ID-domain mismatches
 * (`packageId` vs `externalOrderId`) can never falsely clear a WAL entry.
 */
export function extractFailedLogisticsImportIds(
  res: DouyinLogisticsImportResponse | undefined,
  chunkExternalOrderIds: readonly string[],
): LogisticsImportFailureSummary {
  const notFound = (Array.isArray(res?.notFoundIds) ? res.notFoundIds : [])
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);
  const casExternal = (Array.isArray(res?.casConflictExternalOrderIds) ? res.casConflictExternalOrderIds : [])
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);
  const casPkgIds = (Array.isArray(res?.casConflictIds) ? res.casConflictIds : [])
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);

  const failedExternalOrderIds = new Set<string>([...notFound, ...casExternal, ...casPkgIds]);
  const hasAnyCasConflict = casExternal.length > 0 || casPkgIds.length > 0;
  if (casPkgIds.length > 0 && casExternal.length === 0) {
    for (const oid of chunkExternalOrderIds) {
      const clean = String(oid ?? "").trim();
      if (clean) failedExternalOrderIds.add(clean);
    }
  }
  const casConflictCount = Math.max(casExternal.length, casPkgIds.length);
  return {
    failedExternalOrderIds,
    hasAnyCasConflict,
    casConflictCount,
    notFoundCount: notFound.length,
  };
}

export function isReshipCheckpoint(cp: Pick<DispatchWeaverCheckpoint, "checkpointKey" | "packageId">): boolean {
  return isReshipWalCheckpoint(cp);
}

export function resolveReshipPackageId(cp: Pick<DispatchWeaverCheckpoint, "checkpointKey" | "packageId">): string {
  return resolveReshipWalPackageId(cp);
}

export function collectPendingReshipWalEntries(walPath?: string | null): DispatchWalStuckEntry[] {
  if (!walPath) return [];
  const pending = loadPendingDispatchCheckpoints(walPath).filter(isReshipCheckpoint);
  return pending.map((cp) => ({
    checkpointKey: deriveDispatchCheckpointKey(cp),
    weaverId: cp.weaverId,
    weaverNo: cp.weaverNo,
    orderIds: [...cp.targetOrderIds],
  }));
}

export function buildWalStuckExceptionPayloads(entries: readonly DispatchWalStuckEntry[]): Array<{
  kind: "dispatch_wal_stuck";
  severity: "critical";
  title: string;
  detail: string;
  weaverId: string;
  weaverNo?: string;
  checkpointKey?: string;
  orderIds: string[];
  evidenceCopy: string;
}> {
  return entries.map((entry) => {
    const label = entry.weaverNo || entry.weaverId;
    const oids = [...entry.orderIds];
    const cpKey = typeof entry.checkpointKey === "string" ? entry.checkpointKey.trim() : "";
    return {
      kind: "dispatch_wal_stuck" as const,
      severity: "critical" as const,
      title: `发件 WAL 卡单阻断：${label}（${oids.length} 笔未确认）`,
      detail: `${label} 仍有 ${oids.length} 笔订单在崩恢复对账后未确认运单（${oids.join("、")}），已 Fail-Closed 锁止全站发件防重发；请核实抖店实际发货后解除卡点。`,
      weaverId: entry.weaverId,
      ...(entry.weaverNo ? { weaverNo: entry.weaverNo } : {}),
      ...(cpKey ? { checkpointKey: cpKey } : {}),
      orderIds: oids,
      evidenceCopy: `weaverId=${entry.weaverId}\nweaverNo=${entry.weaverNo}\norderIds=${oids.join(",")}`,
    };
  });
}

function isFatalAuthOrRiskFault(err: unknown): boolean {
  const fc = classifyWorkstationFault(err).code;
  return (
    fc === "DOUDIAN_AUTH_EXPIRED" ||
    fc === "CLOUD_AUTH_EXPIRED" ||
    fc === "DOUDIAN_RISK_CHALLENGE" ||
    fc === "DOUDIAN_RATE_LIMITED"
  );
}

export async function reconcilePendingDispatchWalCore(deps: {
  walPath: string | null | undefined;
  forceReconcile: boolean;
  nowFn: () => number;
  cloud: { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> };
  captureParcelCenter: (stopBeforeEpochSec: number) => Promise<PassiveCaptureResult>;
  assertMatchedParcelJson: (cap: PassiveCaptureResult) => PassiveCaptureResult["responses"];
}): Promise<void> {
  const { walPath, forceReconcile, nowFn, cloud } = deps;
  if (!forceReconcile && !hasSubmittingDispatchCheckpoint(walPath)) return;
  const loadedCps = walPath ? loadDispatchCheckpoints(walPath) : [];
  const pendingCps = loadedCps.filter(isPendingDispatchCheckpoint);
  const plan = buildWalReconciliationPlan({
    allCheckpoints: loadedCps,
    forceReconcile,
    nowUtcMs: nowFn(),
  });
  if (plan.kind === "noop") return;

  const replayedOrderIds = new Set<string>();

  // Phase A1: Replay saved waybills for `reship:` checkpoints via `admin.recordAutoReship` (L2-06, L4-07).
  for (const replay of plan.reshipReplays) {
    try {
      await cloud.invoke("admin.recordAutoReship", {
        packageId: replay.packageId,
        ...(replay.failedCarrierCode ? { failedCarrierCode: replay.failedCarrierCode } : {}),
        newTrackingNo: replay.trackingNo,
        ...(replay.carrierCode ? { newCarrierCode: replay.carrierCode } : {}),
      });
      for (const oid of replay.targetOrderIds) replayedOrderIds.add(oid);
    } catch (err) {
      if (isFatalAuthOrRiskFault(err)) throw err;
    }
  }

  // Phase A2: Replay saved waybills for normal `dispatch:` checkpoints via `admin.importDouyinLogistics` (L4-01).
  if (plan.dispatchSavedRows.length > 0) {
    const failedIds = new Set<string>();
    for (const chunk of chunkArray(plan.dispatchSavedRows, 250)) {
      const r = await cloud.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: chunk });
      const parsed = extractFailedLogisticsImportIds(r, chunk.map((w) => w.externalOrderId));
      for (const id of parsed.failedExternalOrderIds) failedIds.add(id);
    }
    for (const w of plan.dispatchSavedRows) {
      if (!failedIds.has(w.externalOrderId)) replayedOrderIds.add(w.externalOrderId);
    }
  }

  const unresolved = new Set(pendingCps.flatMap((cp) => cp.targetOrderIds).filter((oid) => !replayedOrderIds.has(oid)));

  // Phase B: ParcelCenter fallback recovery for remaining unresolved orders.
  if (forceReconcile || unresolved.size > 0) {
    for (const delayMs of unresolved.size > 0 ? [0, 600, 1200] : [0]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const cap = await deps.captureParcelCenter(plan.recoveryStopSec);
      const listResps = deps.assertMatchedParcelJson(cap);
      if (cap.truncated) {
        throw new Error("崩恢复包裹对账抓取不完整或超时（Fail-Closed），禁止清空发件 WAL 检查点，请重试对账");
      }
      const merged = mergeDoudianParcelResponses(listResps);
      if (merged.logisticsRows.length > 0) {
        const matchDecision = matchParcelRowsForWalReconciliation({
          logisticsRows: merged.logisticsRows,
          unresolvedOrderIds: unresolved,
          walParentByTarget: plan.walParentByTarget,
          reshipCheckpointsByOrderId: plan.reshipCheckpointsByOrderId,
          forceReconcile,
        });

        for (const match of matchDecision.reshipMatches) {
          try {
            await cloud.invoke("admin.recordAutoReship", {
              packageId: match.packageId,
              ...(match.failedCarrierCode ? { failedCarrierCode: match.failedCarrierCode } : {}),
              newTrackingNo: match.trackingNo,
              ...(match.carrierCode ? { newCarrierCode: match.carrierCode } : {}),
            });
            for (const oid of match.targetOrderIds) unresolved.delete(oid);
          } catch (err) {
            if (isFatalAuthOrRiskFault(err)) throw err;
          }
        }

        if (matchDecision.fallbackDispatchRows.length > 0) {
          const failedIds = new Set<string>();
          for (const chunk of chunkArray(matchDecision.fallbackDispatchRows, 250)) {
            const r = await cloud.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: chunk });
            const parsed = extractFailedLogisticsImportIds(r, chunk.map((x) => x.externalOrderId));
            for (const id of parsed.failedExternalOrderIds) failedIds.add(id);
          }
          for (const oid of matchDecision.matchedDispatchTargetIds) {
            if (!failedIds.has(oid)) unresolved.delete(oid);
          }
        }
      }
      if (unresolved.size === 0) break;
    }
  }

  const latestCps = walPath ? loadDispatchCheckpoints(walPath) : [];
  const postDecision = decidePostReconcileWalState({
    allCheckpoints: latestCps,
    pendingCheckpoints: pendingCps,
    unresolvedOrderIds: unresolved,
  });
  if (walPath) {
    saveDispatchCheckpoints(walPath, postDecision.remainingCheckpoints);
  }
  if (postDecision.kind === "stuck") {
    throw new DispatchWalStuckError(postDecision.stuckEntries);
  }
}

export async function reconcileWalAfterParcelsImport(params: {
  walPath: string | null | undefined;
  logisticsRows: ReadonlyArray<{ externalOrderId: string; parentExternalOrderId?: string; trackingNo?: string; carrierCode?: string }>;
  failedLogisticsOrderIds: ReadonlySet<string>;
  cloud: { invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> };
}): Promise<void> {
  const { walPath, logisticsRows, failedLogisticsOrderIds, cloud } = params;
  if (!walPath || logisticsRows.length === 0) return;

  const existingCps = loadDispatchCheckpoints(walPath);
  const walPlan = planPostParcelsImportWalUpdate({
    existingCheckpoints: existingCps,
    logisticsRows,
    failedLogisticsOrderIds,
  });
  if (walPlan.confirmedOrderIds.size === 0 && walPlan.reshipReplays.length === 0) return;

  const replayedReshipKeys = new Set<string>();
  for (const replay of walPlan.reshipReplays) {
    try {
      await cloud.invoke("admin.recordAutoReship", {
        packageId: replay.packageId,
        ...(replay.failedCarrierCode ? { failedCarrierCode: replay.failedCarrierCode } : {}),
        newTrackingNo: replay.trackingNo,
        ...(replay.carrierCode ? { newCarrierCode: replay.carrierCode } : {}),
      });
      replayedReshipKeys.add(replay.checkpointKey);
    } catch (err) {
      if (isFatalAuthOrRiskFault(err)) throw err;
    }
  }

  const remainingCps = filterRemainingWalAfterParcelsImport({
    existingCheckpoints: existingCps,
    confirmedOrderIds: walPlan.confirmedOrderIds,
    replayedReshipKeys,
  });
  if (remainingCps.length !== existingCps.length) {
    saveDispatchCheckpoints(walPath, remainingCps);
  }
}

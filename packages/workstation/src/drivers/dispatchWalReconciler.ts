import { classifyWorkstationFault } from "@wxtz/shared";
import type { PassiveCaptureResult } from "../egoDriver.ts";
import { chunkArray } from "../fsUtils.ts";
import { mergeDoudianParcelResponses } from "../jsonParsers.ts";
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
  return Boolean(cp.packageId?.trim() || cp.checkpointKey?.trim().startsWith("reship:"));
}

export function resolveReshipPackageId(cp: Pick<DispatchWeaverCheckpoint, "checkpointKey" | "packageId">): string {
  const explicit = cp.packageId?.trim();
  if (explicit) return explicit;
  const key = cp.checkpointKey?.trim() ?? "";
  return key.startsWith("reship:") ? key.slice("reship:".length).trim() : "";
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

function stripSyntheticChildSuffix(orderId: string): string {
  return orderId.replace(/_\d+$/, "");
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
  const nowSec = Math.floor(nowFn() / 1000);
  const pendingCps = walPath ? loadDispatchCheckpoints(walPath).filter(isPendingDispatchCheckpoint) : [];
  const replayedOrderIds = new Set<string>();
  const walParentByTarget = new Map<string, string>();
  for (const cp of pendingCps) {
    for (const [childId, parentId] of Object.entries(cp.parentOrderIdByTarget ?? {})) {
      const c = childId.trim();
      const p = String(parentId ?? "").trim();
      if (c && p && c !== p) walParentByTarget.set(c, p);
    }
  }

  const reshipCps = pendingCps.filter(isReshipCheckpoint);
  const dispatchCps = pendingCps.filter((cp) => !isReshipCheckpoint(cp));

  const reshipCpByOrderId = new Map<string, DispatchWeaverCheckpoint>();
  for (const cp of reshipCps) {
    for (const oid of cp.targetOrderIds) {
      const clean = oid.trim();
      if (clean) reshipCpByOrderId.set(clean, cp);
    }
  }

  // Phase A1: Replay saved waybills for `reship:` checkpoints via `admin.recordAutoReship` (L2-06, L4-07).
  for (const cp of reshipCps) {
    const pkgId = resolveReshipPackageId(cp);
    const savedWaybill = (cp.waybills ?? []).find((w) => Boolean(w.trackingNo?.trim()));
    const savedTrack = savedWaybill?.trackingNo?.trim() || (cp.trackingNos ?? []).map((t) => t.trim()).find(Boolean);
    if (!pkgId || !savedTrack) continue;
    const savedCarrier = savedWaybill?.carrierCode?.trim();
    try {
      await cloud.invoke("admin.recordAutoReship", {
        packageId: pkgId,
        ...(cp.failedCarrierCode?.trim() ? { failedCarrierCode: cp.failedCarrierCode.trim() } : {}),
        newTrackingNo: savedTrack,
        ...(savedCarrier ? { newCarrierCode: savedCarrier } : {}),
      });
      for (const oid of cp.targetOrderIds) {
        if (oid.trim()) replayedOrderIds.add(oid.trim());
      }
    } catch (err) {
      if (isFatalAuthOrRiskFault(err)) throw err;
      // Fail-Closed: leave reship checkpoint unresolved so WAL stays pending and raises DispatchWalStuckError.
    }
  }

  // Phase A2: Replay saved waybills for normal `dispatch:` checkpoints via `admin.importDouyinLogistics` (L4-01).
  const savedRows = dispatchCps.flatMap((cp) =>
    (cp.waybills ?? [])
      .filter((w) => w.externalOrderId && w.trackingNo)
      .map((w) => {
        const extId = w.externalOrderId.trim();
        const mappedParent = walParentByTarget.get(extId);
        return {
          externalOrderId: extId,
          ...(mappedParent ? { parentExternalOrderId: mappedParent } : {}),
          trackingNo: w.trackingNo.trim(),
          ...(w.carrierCode?.trim() ? { carrierCode: w.carrierCode.trim() } : {}),
        };
      }),
  );
  if (savedRows.length > 0) {
    const failedIds = new Set<string>();
    for (const chunk of chunkArray(savedRows, 250)) {
      const r = await cloud.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: chunk });
      const parsed = extractFailedLogisticsImportIds(r, chunk.map((w) => w.externalOrderId));
      for (const id of parsed.failedExternalOrderIds) failedIds.add(id);
    }
    for (const w of savedRows) {
      if (!failedIds.has(w.externalOrderId)) replayedOrderIds.add(w.externalOrderId);
    }
  }

  const unresolved = new Set(pendingCps.flatMap((cp) => cp.targetOrderIds).filter((oid) => !replayedOrderIds.has(oid)));

  // Phase B: ParcelCenter fallback recovery for remaining unresolved orders.
  if (forceReconcile || unresolved.size > 0) {
    const earliestUpdatedMs = pendingCps.reduce(
      (min, cp) => (cp.updatedAt > 0 && cp.updatedAt < min ? cp.updatedAt : min),
      Number.POSITIVE_INFINITY,
    );
    const recoveryStopSec = Number.isFinite(earliestUpdatedMs)
      ? Math.max(nowSec - 29 * 86400, Math.min(nowSec - 24 * 3600, Math.floor(earliestUpdatedMs / 1000) - 3600))
      : nowSec - 24 * 3600;
    for (const delayMs of unresolved.size > 0 ? [0, 600, 1200] : [0]) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      const cap = await deps.captureParcelCenter(recoveryStopSec);
      const listResps = deps.assertMatchedParcelJson(cap);
      if (cap.truncated) {
        throw new Error("崩恢复包裹对账抓取不完整或超时（Fail-Closed），禁止清空发件 WAL 检查点，请重试对账");
      }
      const merged = mergeDoudianParcelResponses(listResps);
      if (merged.logisticsRows.length > 0) {
        const targetedDispatchRows: Array<{
          externalOrderId: string;
          parentExternalOrderId?: string;
          trackingNo: string;
          carrierCode?: string;
          pickedUpAtMs?: number;
          signedAtMs?: number;
          anomalyTypes?: string[];
        }> = [];
        const matchedDispatchTargetIds = new Set<string>();
        const consumedRowIndices = new Set<number>();
        const reshipMatches = new Map<string, { cp: DispatchWeaverCheckpoint; trackingNo: string; carrierCode?: string }>();

        for (let ri = 0; ri < merged.logisticsRows.length; ri++) {
          const row = merged.logisticsRows[ri]!;
          const track = row.trackingNo?.trim();
          if (!track) continue;
          const rowIds = new Set([row.externalOrderId, row.parentExternalOrderId].filter((id): id is string => Boolean(id)));
          const hitTargets = [...unresolved].filter((oid) => {
            const parentId = walParentByTarget.get(oid);
            return rowIds.has(oid) || rowIds.has(stripSyntheticChildSuffix(oid)) || Boolean(parentId && rowIds.has(parentId));
          });
          if (hitTargets.length > 0) {
            consumedRowIndices.add(ri);
            for (const oid of hitTargets) {
              const reshipCp = reshipCpByOrderId.get(oid);
              if (reshipCp) {
                const cpKey = deriveDispatchCheckpointKey(reshipCp);
                if (!reshipMatches.has(cpKey)) {
                  reshipMatches.set(cpKey, {
                    cp: reshipCp,
                    trackingNo: track,
                    ...(row.carrierCode?.trim() ? { carrierCode: row.carrierCode.trim() } : {}),
                  });
                }
                continue;
              }
              const parentId = walParentByTarget.get(oid);
              targetedDispatchRows.push({
                ...row,
                externalOrderId: oid,
                ...(parentId && !row.parentExternalOrderId ? { parentExternalOrderId: parentId } : {}),
                trackingNo: track,
              });
              matchedDispatchTargetIds.add(oid);
            }
          }
        }

        // Replay matched `reship:` checkpoints via `admin.recordAutoReship`.
        for (const match of reshipMatches.values()) {
          const pkgId = resolveReshipPackageId(match.cp);
          if (!pkgId) continue;
          try {
            await cloud.invoke("admin.recordAutoReship", {
              packageId: pkgId,
              ...(match.cp.failedCarrierCode?.trim() ? { failedCarrierCode: match.cp.failedCarrierCode.trim() } : {}),
              newTrackingNo: match.trackingNo,
              ...(match.carrierCode ? { newCarrierCode: match.carrierCode } : {}),
            });
            for (const oid of match.cp.targetOrderIds) unresolved.delete(oid);
          } catch (err) {
            if (isFatalAuthOrRiskFault(err)) throw err;
          }
        }

        const fallbackRows = forceReconcile
          ? [...targetedDispatchRows, ...merged.logisticsRows.filter((_r, ri) => !consumedRowIndices.has(ri))]
          : (targetedDispatchRows.length > 0 ? targetedDispatchRows : (reshipMatches.size === 0 ? merged.logisticsRows : []));
        if (fallbackRows.length > 0) {
          const failedIds = new Set<string>();
          for (const chunk of chunkArray(fallbackRows, 250)) {
            const r = await cloud.invoke<DouyinLogisticsImportResponse>("admin.importDouyinLogistics", { rows: chunk });
            const parsed = extractFailedLogisticsImportIds(r, chunk.map((x) => x.externalOrderId));
            for (const id of parsed.failedExternalOrderIds) failedIds.add(id);
          }
          for (const oid of matchedDispatchTargetIds) {
            if (!failedIds.has(oid)) unresolved.delete(oid);
          }
        }
      }
      if (unresolved.size === 0) break;
    }
  }

  if (walPath) {
    const isResolvedCp = (c: DispatchWeaverCheckpoint) => c.targetOrderIds.every((oid) => !unresolved.has(oid));
    saveDispatchCheckpoints(
      walPath,
      loadDispatchCheckpoints(walPath).filter((c) => !isPendingDispatchCheckpoint(c) || !isResolvedCp(c)),
    );
  }
  if (unresolved.size > 0) {
    const byCheckpoint = new Map<string, { weaverId: string; weaverNo: string; checkpointKey: string; orderIds: Set<string> }>();
    for (const cp of pendingCps) {
      const stuckIds = cp.targetOrderIds.filter((oid) => unresolved.has(oid));
      if (stuckIds.length === 0) continue;
      const cpKey = deriveDispatchCheckpointKey(cp);
      const cur = byCheckpoint.get(cpKey) ?? { weaverId: cp.weaverId, weaverNo: cp.weaverNo, checkpointKey: cpKey, orderIds: new Set<string>() };
      for (const oid of stuckIds) cur.orderIds.add(oid);
      byCheckpoint.set(cpKey, cur);
    }
    const entries: DispatchWalStuckEntry[] = [...byCheckpoint.values()].map((e) => ({
      weaverId: e.weaverId,
      weaverNo: e.weaverNo,
      orderIds: [...e.orderIds],
      checkpointKey: e.checkpointKey,
    }));
    throw new DispatchWalStuckError(entries);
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

  const confirmedOrderIds = new Set<string>();
  const reshipRowByOrderId = new Map<string, { trackingNo: string; carrierCode?: string }>();
  for (const row of logisticsRows) {
    const extId = String(row.externalOrderId ?? "").trim();
    const parentId = String(row.parentExternalOrderId ?? "").trim();
    const track = String(row.trackingNo ?? "").trim();
    if (!track || !extId) continue;
    const rowInfo = { trackingNo: track, ...(row.carrierCode?.trim() ? { carrierCode: row.carrierCode.trim() } : {}) };
    if (!reshipRowByOrderId.has(extId)) reshipRowByOrderId.set(extId, rowInfo);
    if (parentId && !reshipRowByOrderId.has(parentId)) reshipRowByOrderId.set(parentId, rowInfo);
    if (failedLogisticsOrderIds.has(extId) || (parentId && failedLogisticsOrderIds.has(parentId))) continue;
    confirmedOrderIds.add(extId);
    if (parentId) confirmedOrderIds.add(parentId);
  }
  if (confirmedOrderIds.size === 0 && reshipRowByOrderId.size === 0) return;

  const existingCps = loadDispatchCheckpoints(walPath);
  const replayedReshipKeys = new Set<string>();
  for (const cp of existingCps) {
    if (!isPendingDispatchCheckpoint(cp) || !isReshipCheckpoint(cp) || cp.targetOrderIds.length === 0) continue;
    const pkgId = resolveReshipPackageId(cp);
    if (!pkgId) continue;
    const matchedRow = cp.targetOrderIds
      .map((oid) =>
        reshipRowByOrderId.get(oid)
        ?? reshipRowByOrderId.get(stripSyntheticChildSuffix(oid))
        ?? (cp.parentOrderIdByTarget?.[oid] ? reshipRowByOrderId.get(cp.parentOrderIdByTarget[oid]!.trim()) : undefined))
      .find((r): r is { trackingNo: string; carrierCode?: string } => Boolean(r));
    if (!matchedRow) continue;
    try {
      await cloud.invoke("admin.recordAutoReship", {
        packageId: pkgId,
        ...(cp.failedCarrierCode?.trim() ? { failedCarrierCode: cp.failedCarrierCode.trim() } : {}),
        newTrackingNo: matchedRow.trackingNo,
        ...(matchedRow.carrierCode ? { newCarrierCode: matchedRow.carrierCode } : {}),
      });
      replayedReshipKeys.add(deriveDispatchCheckpointKey(cp));
    } catch (err) {
      if (isFatalAuthOrRiskFault(err)) throw err;
    }
  }

  const remainingCps = existingCps.filter((c) => {
    if (!isPendingDispatchCheckpoint(c)) return true;
    if (c.targetOrderIds.length === 0) return true;
    if (isReshipCheckpoint(c)) {
      return !replayedReshipKeys.has(deriveDispatchCheckpointKey(c));
    }
    return !c.targetOrderIds.every((oid) => {
      const parentId = c.parentOrderIdByTarget?.[oid]?.trim();
      return confirmedOrderIds.has(oid) || Boolean(parentId && confirmedOrderIds.has(parentId));
    });
  });
  if (remainingCps.length !== existingCps.length) {
    saveDispatchCheckpoints(walPath, remainingCps);
  }
}

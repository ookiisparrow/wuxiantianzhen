import { classifyWorkstationFault, normalizeDoudianShopId, type EnvStage } from "@wxtz/shared";
import type { PassiveCaptureResult } from "../egoDriver.ts";
import { chunkArray } from "../fsUtils.ts";
import { mergeDoudianParcelResponses } from "../jsonParsers.ts";
import {
  buildReshipFallbackLogisticsRows,
  buildWalReconciliationPlan,
  decidePostReconcileWalState,
  filterRemainingWalAfterParcelsImport,
  getWalCheckpointFingerprint,
  isReshipInvalidStateTransitionError,
  isReshipWalCheckpoint,
  matchParcelRowsForWalReconciliation,
  planPostParcelsImportWalUpdate,
  resolveReshipCancelTargetOrderId,
  resolveReshipWalPackageId,
  type ReshipFallbackLogisticsRow,
  type ReshipReplayAction,
} from "../kernel/dispatchReship.kernel.ts";
import {
  DispatchWalStuckError,
  deriveDispatchCheckpointKey,
  hasSubmittingDispatchCheckpoint,
  isPendingDispatchCheckpoint,
  loadDispatchCheckpoints,
  loadPendingDispatchCheckpoints,
  normalizeDispatchWalPath,
  saveDispatchCheckpoints,
  type DispatchWalStuckEntry,
  type DispatchWeaverCheckpoint,
} from "../stateStore.ts";
import type { WorkstationCloudClient } from "./cdpDriverTypes.ts";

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

// L4-01: if casConflictIds arrives without casConflictExternalOrderIds, mark whole chunk conflicted.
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

export type WalReshipCancelPickupFn = (params: {
  externalOrderId: string;
  trackingNo: string;
  weaverNo?: string;
}) => Promise<{ outcome: "cancelled" | "already_picked_up" | "cancel_failed"; detail?: string }>;

function extractCloudErrorCode(err: unknown): { code?: string; msg: string } {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const objCode = err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
  const prefixCode = msg.trimStart().match(/^\[([A-Z0-9_]+)\]/)?.[1];
  return { code: objCode || prefixCode, msg };
}

function isIgnorableReshipCancelOnlyError(err: unknown): boolean {
  const { code, msg } = extractCloudErrorCode(err);
  if (code) {
    if (code === "INVALID_STATE_TRANSITION") return true;
    if (code === "NOT_FOUND") {
      return /(未找到对应包裹或运单|运单不存在|包裹不存在)/.test(msg);
    }
    if (code === "CAS_CONFLICT") {
      return msg.includes("与待释放原运单") || msg.includes("不一致，禁止释放新运单");
    }
    return false;
  }
  return false;
}

function markCheckpointCancelOnlyPendingSync(
  walPath: string | null | undefined,
  cpKey: string,
  targetFp?: string,
): void {
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return;
  const latest = loadDispatchCheckpoints(cleanWalPath);
  let changed = false;
  const next = latest.map((cp) => {
    if (!isPendingDispatchCheckpoint(cp) || deriveDispatchCheckpointKey(cp) !== cpKey) return cp;
    if (targetFp && getWalCheckpointFingerprint(cp) !== targetFp) return cp;
    if (cp.cancelOnlyPendingSync === true) return cp;
    changed = true;
    return { ...cp, cancelOnlyPendingSync: true };
  });
  if (changed) saveDispatchCheckpoints(cleanWalPath, next);
}

async function invokeRecordAutoReshipCancelOnlyWithPolicy(params: {
  packageId: string;
  failedCarrierCode?: string;
  previousTrackingNo?: string;
  trackingNoLabel: string;
  cloud: WorkstationCloudClient;
}): Promise<{ kind: "cancelled" } | { kind: "cancel_only_failed" }> {
  const expectedTrackingNo = params.previousTrackingNo?.trim() || undefined;
  try {
    await params.cloud.invoke("admin.recordAutoReshipCancelOnly", {
      packageId: params.packageId,
      ...(params.failedCarrierCode ? { failedCarrierCode: params.failedCarrierCode } : {}),
      ...(expectedTrackingNo ? { expectedTrackingNo } : {}),
      reason: "发件 WAL 恢复期间遇并发售后/状态变更，已回滚取消换发新运单",
    });
    return { kind: "cancelled" };
  } catch (cancelOnlyErr) {
    if (isFatalAuthOrRiskFault(cancelOnlyErr)) throw cancelOnlyErr;
    const errDetail = cancelOnlyErr instanceof Error ? cancelOnlyErr.message : String(cancelOnlyErr);
    if (isIgnorableReshipCancelOnlyError(cancelOnlyErr)) {
      console.warn(
        `[wal] recordAutoReshipCancelOnly 忽略终态/运单不匹配错误（pkg=${params.packageId}，新单 ${params.trackingNoLabel} 已取消）：${errDetail}`,
      );
      return { kind: "cancelled" };
    }
    console.warn(
      `[wal] recordAutoReshipCancelOnly 失败，保留 WAL Fail-Closed（pkg=${params.packageId}，新单 ${params.trackingNoLabel} 已取消）：${errDetail}`,
    );
    return { kind: "cancel_only_failed" };
  }
}

async function resolveReshipInvalidStateViaCancelOrPlanFallback(params: {
  replay: ReshipReplayAction;
  weaverNo?: string;
  walParentByTarget?: Readonly<Record<string, string>>;
  nowFn: () => number;
  cloud: WorkstationCloudClient;
  cancelScheduledPickup?: WalReshipCancelPickupFn;
}): Promise<
  | { kind: "cancelled" }
  | { kind: "cancel_only_failed"; markCancelOnlyPendingSync: boolean }
  | { kind: "import_fallback"; rows: ReshipFallbackLogisticsRow[] }
> {
  let alreadyPickedUp = false;
  let cancelOutcome: "cancelled" | "already_picked_up" | "cancel_failed" | "skipped" | "threw" = "skipped";
  if (params.cancelScheduledPickup) {
    const cancelTargetOrderId = resolveReshipCancelTargetOrderId(params.replay, params.walParentByTarget);
    if (cancelTargetOrderId) {
      try {
        const cleanWeaverNo = params.weaverNo?.trim();
        const cancelRes = await params.cancelScheduledPickup({
          externalOrderId: cancelTargetOrderId,
          trackingNo: params.replay.trackingNo,
          ...(cleanWeaverNo ? { weaverNo: cleanWeaverNo } : {}),
        });
        cancelOutcome = cancelRes.outcome;
        if (cancelRes.outcome === "already_picked_up") {
          alreadyPickedUp = true;
        }
      } catch (cancelErr) {
        if (isFatalAuthOrRiskFault(cancelErr)) throw cancelErr;
        cancelOutcome = "threw";
      }
    }
  }
  if (cancelOutcome === "threw") {
    return { kind: "cancel_only_failed", markCancelOnlyPendingSync: false };
  }
  if (cancelOutcome === "cancelled") {
    const cancelOnlyRes = await invokeRecordAutoReshipCancelOnlyWithPolicy({
      packageId: params.replay.packageId,
      failedCarrierCode: params.replay.failedCarrierCode,
      previousTrackingNo: params.replay.previousTrackingNo,
      trackingNoLabel: params.replay.trackingNo,
      cloud: params.cloud,
    });
    return cancelOnlyRes.kind === "cancelled"
      ? { kind: "cancelled" }
      : { kind: "cancel_only_failed", markCancelOnlyPendingSync: true };
  }
  return {
    kind: "import_fallback",
    rows: buildReshipFallbackLogisticsRows({
      replay: params.replay,
      walParentByTarget: params.walParentByTarget,
      ...(alreadyPickedUp ? { pickedUpAtMs: params.nowFn() } : {}),
    }),
  };
}

function isWalScopeMismatched(
  cp: Pick<DispatchWeaverCheckpoint, "doudianShopId" | "cloudEnvStage">,
  currentShopId?: string,
  currentEnvStage?: EnvStage,
): boolean {
  const cpShop = cp.doudianShopId?.trim();
  const curShop = currentShopId?.trim();
  if (cpShop && curShop && normalizeDoudianShopId(cpShop) !== normalizeDoudianShopId(curShop)) {
    return true;
  }
  if (cp.cloudEnvStage && currentEnvStage && cp.cloudEnvStage !== currentEnvStage) {
    return true;
  }
  return false;
}

export async function reconcilePendingDispatchWalCore(deps: {
  walPath: string | null | undefined;
  forceReconcile: boolean;
  nowFn: () => number;
  cloud: WorkstationCloudClient;
  captureParcelCenter: (stopBeforeEpochSec: number) => Promise<PassiveCaptureResult>;
  assertMatchedParcelJson: (cap: PassiveCaptureResult) => PassiveCaptureResult["responses"];
  cancelScheduledPickup?: WalReshipCancelPickupFn;
  currentShopId?: string;
  currentEnvStage?: EnvStage;
}): Promise<void> {
  const { walPath, forceReconcile, nowFn, cloud } = deps;
  if (!forceReconcile && !hasSubmittingDispatchCheckpoint(walPath)) return;
  const loadedCps = walPath ? loadDispatchCheckpoints(walPath) : [];
  const pendingCps = loadedCps.filter(isPendingDispatchCheckpoint);
  const initialPendingKeys = new Set(pendingCps.map(deriveDispatchCheckpointKey));
  const initialPendingFingerprints = new Set(pendingCps.map(getWalCheckpointFingerprint));
  const scopeMismatched = pendingCps.filter((cp) => isWalScopeMismatched(cp, deps.currentShopId, deps.currentEnvStage));
  if (scopeMismatched.length > 0) {
    const scopeLabels = [...new Set(scopeMismatched.map((cp) => `${cp.doudianShopId ?? "*"}/${cp.cloudEnvStage ?? "*"}`))].join("、");
    throw new DispatchWalStuckError(
      scopeMismatched.map((cp) => ({
        checkpointKey: deriveDispatchCheckpointKey(cp),
        weaverId: cp.weaverId,
        weaverNo: cp.weaverNo,
        orderIds: [...cp.targetOrderIds],
      })),
      `WAL_SCOPE_MISMATCH: 发件 WAL 检查点归属（${scopeLabels}）与当前运行上下文（${deps.currentShopId ?? "*"}/${deps.currentEnvStage ?? "*"}）不一致，已按 Fail-Closed 阻断防串单，请切回原店铺与环境查证恢复`,
    );
  }
  const plan = buildWalReconciliationPlan({
    allCheckpoints: loadedCps,
    forceReconcile,
    nowUtcMs: nowFn(),
  });
  if (plan.kind === "noop") return;

  const reshipCpsByKey = new Map<string, DispatchWeaverCheckpoint[]>();
  for (const cp of pendingCps) {
    if (!isReshipWalCheckpoint(cp)) continue;
    const k = deriveDispatchCheckpointKey(cp);
    const list = reshipCpsByKey.get(k) ?? [];
    list.push(cp);
    reshipCpsByKey.set(k, list);
  }
  const replayedOrderIds = new Set<string>();
  const failedPendingFingerprints = new Set<string>();
  const blockedPhaseBOrderIds = new Set<string>();
  const markKeyFailed = (cpKey: string, blockPhaseB: boolean, markCancelSync: boolean) => {
    for (const cp of reshipCpsByKey.get(cpKey) ?? []) {
      const fp = getWalCheckpointFingerprint(cp);
      failedPendingFingerprints.add(fp);
      if (blockPhaseB) {
        for (const oid of cp.targetOrderIds) blockedPhaseBOrderIds.add(oid);
      }
      if (markCancelSync) markCheckpointCancelOnlyPendingSync(walPath, cpKey, fp);
    }
  };

  for (const cp of pendingCps) {
    if (!isReshipWalCheckpoint(cp) || !cp.cancelOnlyPendingSync) continue;
    const cpKey = deriveDispatchCheckpointKey(cp);
    const pkgId = resolveReshipWalPackageId(cp);
    if (!pkgId) {
      markKeyFailed(cpKey, true, false);
      continue;
    }
    const label = cp.trackingNos?.[0] ?? cp.waybills?.[0]?.trackingNo ?? "(cancelled)";
    const retryRes = await invokeRecordAutoReshipCancelOnlyWithPolicy({
      packageId: pkgId,
      failedCarrierCode: cp.failedCarrierCode,
      previousTrackingNo: cp.previousTrackingNo,
      trackingNoLabel: label,
      cloud,
    });
    if (retryRes.kind === "cancelled") {
      for (const oid of cp.targetOrderIds) replayedOrderIds.add(oid);
    } else {
      markKeyFailed(cpKey, true, false);
    }
  }

  const phaseA1ReshipFallbacks: Array<{ targetOrderIds: string[]; rows: ReshipFallbackLogisticsRow[]; cpKey: string }> = [];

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
      if (isReshipInvalidStateTransitionError(err)) {
        const replayWeaverNo = replay.targetOrderIds
          .map((oid) => plan.reshipCheckpointsByOrderId[oid]?.weaverNo?.trim())
          .find(Boolean);
        const healed = await resolveReshipInvalidStateViaCancelOrPlanFallback({
          replay,
          ...(replayWeaverNo ? { weaverNo: replayWeaverNo } : {}),
          walParentByTarget: plan.walParentByTarget,
          nowFn,
          cloud,
          cancelScheduledPickup: deps.cancelScheduledPickup,
        });
        if (healed.kind === "cancelled") {
          for (const oid of replay.targetOrderIds) replayedOrderIds.add(oid);
        } else if (healed.kind === "cancel_only_failed") {
          markKeyFailed(replay.checkpointKey, true, healed.markCancelOnlyPendingSync);
        } else if (healed.rows.length > 0) {
          phaseA1ReshipFallbacks.push({ targetOrderIds: replay.targetOrderIds, rows: healed.rows, cpKey: replay.checkpointKey });
        }
      } else {
        markKeyFailed(replay.checkpointKey, false, false);
      }
    }
  }

  const phaseA2Rows = [...plan.dispatchSavedRows, ...phaseA1ReshipFallbacks.flatMap((fb) => fb.rows)];
  if (phaseA2Rows.length > 0) {
    const failedIds = new Set<string>();
    for (const chunk of chunkArray(phaseA2Rows, 250)) {
      const r = await cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
      const parsed = extractFailedLogisticsImportIds(r, chunk.map((w) => w.externalOrderId));
      for (const id of parsed.failedExternalOrderIds) failedIds.add(id);
    }
    for (const w of plan.dispatchSavedRows) {
      if (!failedIds.has(w.externalOrderId)) replayedOrderIds.add(w.externalOrderId);
    }
    for (const fb of phaseA1ReshipFallbacks) {
      if (fb.targetOrderIds.every((oid) => !failedIds.has(oid))) {
        for (const oid of fb.targetOrderIds) replayedOrderIds.add(oid);
      } else {
        markKeyFailed(fb.cpKey, false, false);
      }
    }
  }

  const unresolved = new Set(pendingCps.flatMap((cp) => cp.targetOrderIds).filter((oid) => !replayedOrderIds.has(oid)));
  const phaseBUnresolved = new Set([...unresolved].filter((oid) => !blockedPhaseBOrderIds.has(oid)));

  if (forceReconcile || phaseBUnresolved.size > 0) {
    for (const delayMs of phaseBUnresolved.size > 0 ? [0, 600, 1200] : [0]) {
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
          unresolvedOrderIds: phaseBUnresolved,
          walParentByTarget: plan.walParentByTarget,
          reshipCheckpointsByOrderId: plan.reshipCheckpointsByOrderId,
          forceReconcile,
        });

        const phaseBReshipFallbacks: Array<{ targetOrderIds: string[]; rows: ReshipFallbackLogisticsRow[]; cpKey: string }> = [];
        const clearKeyFailed = (cpKey: string) => {
          for (const cp of reshipCpsByKey.get(cpKey) ?? []) {
            failedPendingFingerprints.delete(getWalCheckpointFingerprint(cp));
          }
        };
        for (const match of matchDecision.reshipMatches) {
          try {
            await cloud.invoke("admin.recordAutoReship", {
              packageId: match.packageId,
              ...(match.failedCarrierCode ? { failedCarrierCode: match.failedCarrierCode } : {}),
              newTrackingNo: match.trackingNo,
              ...(match.carrierCode ? { newCarrierCode: match.carrierCode } : {}),
            });
            clearKeyFailed(match.checkpointKey);
            for (const oid of match.targetOrderIds) {
              unresolved.delete(oid);
              phaseBUnresolved.delete(oid);
            }
          } catch (err) {
            if (isFatalAuthOrRiskFault(err)) throw err;
            if (isReshipInvalidStateTransitionError(err)) {
              const matchWeaverNo = match.targetOrderIds
                .map((oid) => plan.reshipCheckpointsByOrderId[oid]?.weaverNo?.trim())
                .find(Boolean);
              const healed = await resolveReshipInvalidStateViaCancelOrPlanFallback({
                replay: match,
                ...(matchWeaverNo ? { weaverNo: matchWeaverNo } : {}),
                walParentByTarget: plan.walParentByTarget,
                nowFn,
                cloud,
                cancelScheduledPickup: deps.cancelScheduledPickup,
              });
              if (healed.kind === "cancelled") {
                clearKeyFailed(match.checkpointKey);
                for (const oid of match.targetOrderIds) {
                  unresolved.delete(oid);
                  phaseBUnresolved.delete(oid);
                }
              } else if (healed.kind === "cancel_only_failed") {
                markKeyFailed(match.checkpointKey, true, healed.markCancelOnlyPendingSync);
                for (const oid of match.targetOrderIds) phaseBUnresolved.delete(oid);
              } else if (healed.rows.length > 0) {
                phaseBReshipFallbacks.push({ targetOrderIds: match.targetOrderIds, rows: healed.rows, cpKey: match.checkpointKey });
              }
            } else {
              markKeyFailed(match.checkpointKey, false, false);
            }
          }
        }

        const phaseBImportRows = [
          ...matchDecision.fallbackDispatchRows,
          ...phaseBReshipFallbacks.flatMap((fb) => fb.rows),
        ];
        if (phaseBImportRows.length > 0) {
          const failedIds = new Set<string>();
          for (const chunk of chunkArray(phaseBImportRows, 250)) {
            const r = await cloud.invoke("admin.importDouyinLogistics", { rows: chunk });
            const parsed = extractFailedLogisticsImportIds(r, chunk.map((x) => x.externalOrderId));
            for (const id of parsed.failedExternalOrderIds) failedIds.add(id);
          }
          for (const oid of matchDecision.matchedDispatchTargetIds) {
            if (!failedIds.has(oid)) {
              unresolved.delete(oid);
              phaseBUnresolved.delete(oid);
            }
          }
          for (const fb of phaseBReshipFallbacks) {
            if (fb.targetOrderIds.every((oid) => !failedIds.has(oid))) {
              clearKeyFailed(fb.cpKey);
              for (const oid of fb.targetOrderIds) {
                unresolved.delete(oid);
                phaseBUnresolved.delete(oid);
              }
            } else {
              markKeyFailed(fb.cpKey, false, false);
            }
          }
        }
      }
      if (phaseBUnresolved.size === 0) break;
    }
  }

  const latestCps = walPath ? loadDispatchCheckpoints(walPath) : [];
  const postDecision = decidePostReconcileWalState({
    allCheckpoints: latestCps,
    pendingCheckpoints: pendingCps,
    unresolvedOrderIds: unresolved,
    initialPendingKeys,
    initialPendingFingerprints,
    failedPendingFingerprints,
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
  logisticsRows: ReadonlyArray<{
    externalOrderId: string;
    parentExternalOrderId?: string;
    trackingNo?: string;
    carrierCode?: string;
    pickedUpAtMs?: number;
    signedAtMs?: number;
  }>;
  failedLogisticsOrderIds: ReadonlySet<string>;
  cloud: WorkstationCloudClient;
  cancelScheduledPickup?: WalReshipCancelPickupFn;
  nowFn?: () => number;
  currentShopId?: string;
  currentEnvStage?: EnvStage;
}): Promise<void> {
  const { walPath, logisticsRows, failedLogisticsOrderIds, cloud } = params;
  const cleanWalPath = normalizeDispatchWalPath(walPath);
  if (!cleanWalPath) return;

  const existingCps = loadDispatchCheckpoints(cleanWalPath);
  if (logisticsRows.length === 0) return;
  const scopedExistingCps = existingCps.filter(
    (cp) => !isPendingDispatchCheckpoint(cp) || !isWalScopeMismatched(cp, params.currentShopId, params.currentEnvStage),
  );
  const initialPendingCps = scopedExistingCps.filter(isPendingDispatchCheckpoint);
  const initialPendingKeys = new Set(initialPendingCps.map(deriveDispatchCheckpointKey));
  const initialPendingFingerprints = new Set(initialPendingCps.map(getWalCheckpointFingerprint));
  const initialReshipFpsByKey = new Map<string, string[]>();
  for (const cp of initialPendingCps) {
    if (!isReshipWalCheckpoint(cp)) continue;
    const k = deriveDispatchCheckpointKey(cp);
    const list = initialReshipFpsByKey.get(k) ?? [];
    list.push(getWalCheckpointFingerprint(cp));
    initialReshipFpsByKey.set(k, list);
  }
  const cancelOnlyPendingCps = initialPendingCps.filter((cp) => isReshipWalCheckpoint(cp) && cp.cancelOnlyPendingSync);
  const walPlan = planPostParcelsImportWalUpdate({
    existingCheckpoints: scopedExistingCps,
    logisticsRows,
    failedLogisticsOrderIds,
  });
  if (walPlan.confirmedOrderIds.size === 0 && walPlan.reshipReplays.length === 0 && cancelOnlyPendingCps.length === 0) return;

  const walParentByTarget: Record<string, string> = {};
  const weaverNoByCheckpointKey = new Map<string, string>();
  for (const cp of scopedExistingCps) {
    const wNo = cp.weaverNo?.trim();
    if (wNo) weaverNoByCheckpointKey.set(deriveDispatchCheckpointKey(cp), wNo);
    for (const [childId, parentId] of Object.entries(cp.parentOrderIdByTarget ?? {})) {
      const c = childId.trim();
      const p = String(parentId ?? "").trim();
      if (c && p && c !== p) walParentByTarget[c] = p;
    }
  }
  const nowFn = params.nowFn ?? Date.now;
  const replayedReshipKeys = new Set<string>();
  const failedReshipKeys = new Set<string>();
  for (const cp of cancelOnlyPendingCps) {
    const cpKey = deriveDispatchCheckpointKey(cp);
    const pkgId = resolveReshipWalPackageId(cp);
    if (!pkgId) {
      failedReshipKeys.add(cpKey);
      continue;
    }
    const label = cp.trackingNos?.[0] ?? cp.waybills?.[0]?.trackingNo ?? "(cancelled)";
    const retryRes = await invokeRecordAutoReshipCancelOnlyWithPolicy({
      packageId: pkgId,
      failedCarrierCode: cp.failedCarrierCode,
      previousTrackingNo: cp.previousTrackingNo,
      trackingNoLabel: label,
      cloud,
    });
    if (retryRes.kind === "cancelled") {
      replayedReshipKeys.add(cpKey);
    } else {
      failedReshipKeys.add(cpKey);
    }
  }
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
      if (isReshipInvalidStateTransitionError(err)) {
        const replayWeaverNo = weaverNoByCheckpointKey.get(replay.checkpointKey);
        const healed = await resolveReshipInvalidStateViaCancelOrPlanFallback({
          replay,
          ...(replayWeaverNo ? { weaverNo: replayWeaverNo } : {}),
          walParentByTarget,
          nowFn,
          cloud,
          cancelScheduledPickup: params.cancelScheduledPickup,
        });
        if (healed.kind === "cancelled") {
          replayedReshipKeys.add(replay.checkpointKey);
        } else if (healed.kind === "cancel_only_failed") {
          failedReshipKeys.add(replay.checkpointKey);
          if (healed.markCancelOnlyPendingSync) {
            for (const fp of initialReshipFpsByKey.get(replay.checkpointKey) ?? []) {
              markCheckpointCancelOnlyPendingSync(cleanWalPath, replay.checkpointKey, fp);
            }
          }
        } else if (healed.rows.length > 0) {
          try {
            const r = await cloud.invoke("admin.importDouyinLogistics", { rows: healed.rows });
            const parsed = extractFailedLogisticsImportIds(r, healed.rows.map((row) => row.externalOrderId));
            if (replay.targetOrderIds.every((oid) => !parsed.failedExternalOrderIds.has(oid))) {
              replayedReshipKeys.add(replay.checkpointKey);
            } else {
              failedReshipKeys.add(replay.checkpointKey);
            }
          } catch (importErr) {
            if (isFatalAuthOrRiskFault(importErr)) throw importErr;
            failedReshipKeys.add(replay.checkpointKey);
          }
        } else {
          failedReshipKeys.add(replay.checkpointKey);
        }
      } else {
        failedReshipKeys.add(replay.checkpointKey);
      }
    }
  }

  const latestCps = loadDispatchCheckpoints(cleanWalPath);
  const latestScopedCps = latestCps.filter(
    (cp) => !isPendingDispatchCheckpoint(cp) || !isWalScopeMismatched(cp, params.currentShopId, params.currentEnvStage),
  );
  const latestMismatchedPendingCps = latestCps.filter(
    (cp) => isPendingDispatchCheckpoint(cp) && isWalScopeMismatched(cp, params.currentShopId, params.currentEnvStage),
  );
  const remainingScopedCps = filterRemainingWalAfterParcelsImport({
    existingCheckpoints: latestScopedCps,
    confirmedOrderIds: walPlan.confirmedOrderIds,
    replayedReshipKeys,
    initialPendingKeys,
    initialPendingFingerprints,
    failedReshipKeys,
  });
  const remainingCps =
    latestMismatchedPendingCps.length > 0 ? [...remainingScopedCps, ...latestMismatchedPendingCps] : remainingScopedCps;
  if (remainingCps.length !== latestCps.length) {
    saveDispatchCheckpoints(walPath, remainingCps);
  }
}

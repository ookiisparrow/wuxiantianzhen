import {
  isWithinPickupHoursCst,
  stripSyntheticChildSuffix,
  toOutboundDoudianOrderId,
  type DoudianOutboundOrderId,
} from "@wxtz/shared";

export const AUTO_CANCEL_COOLDOWN_MS = 30 * 60_000;

export interface WalCheckpointSnapshot {
  readonly checkpointKey?: string;
  readonly weaverId: string;
  readonly weaverNo: string;
  readonly targetOrderIds: readonly string[];
  readonly parentOrderIdByTarget?: Readonly<Record<string, string>>;
  readonly status: "submitting" | "pending_waybill_upload" | "submitted";
  readonly trackingNos?: readonly string[];
  readonly waybills?: ReadonlyArray<{
    readonly externalOrderId: string;
    readonly trackingNo: string;
    readonly carrierCode?: string;
  }>;
  readonly packageId?: string;
  readonly failedCarrierCode?: string;
  readonly previousTrackingNo?: string;
  readonly cancelOnlyPendingSync?: boolean;
  readonly updatedAt: number;
}

export interface WalStuckEntrySnapshot {
  readonly weaverId: string;
  readonly weaverNo: string;
  readonly orderIds: string[];
  readonly checkpointKey: string;
}

export interface ParcelLogisticsRowSnapshot {
  readonly externalOrderId: string;
  readonly parentExternalOrderId?: string;
  readonly trackingNo?: string;
  readonly carrierCode?: string;
  readonly pickedUpAtMs?: number;
  readonly signedAtMs?: number;
  readonly anomalyTypes?: string[];
}

export interface ReshipReplayAction {
  readonly checkpointKey: string;
  readonly packageId: string;
  readonly failedCarrierCode?: string;
  readonly previousTrackingNo?: string;
  readonly trackingNo: string;
  readonly carrierCode?: string;
  readonly pickedUpAtMs?: number;
  readonly signedAtMs?: number;
  readonly targetOrderIds: string[];
}

export interface ReshipFallbackLogisticsRow {
  readonly externalOrderId: string;
  readonly parentExternalOrderId?: string;
  readonly trackingNo: string;
  readonly carrierCode?: string;
  readonly pickedUpAtMs?: number;
  readonly signedAtMs?: number;
}

export interface DispatchSavedWaybillRow {
  readonly externalOrderId: string;
  readonly parentExternalOrderId?: string;
  readonly trackingNo: string;
  readonly carrierCode?: string;
}

export type WalReconciliationPlan =
  | { readonly kind: "noop" }
  | {
      readonly kind: "reconcile";
      readonly reshipReplays: ReshipReplayAction[];
      readonly dispatchSavedRows: DispatchSavedWaybillRow[];
      readonly walParentByTarget: Record<string, string>;
      readonly reshipCheckpointsByOrderId: Record<string, WalCheckpointSnapshot>;
      readonly recoveryStopSec: number;
    };

export interface ParcelWalMatchDecision<TRow extends ParcelLogisticsRowSnapshot> {
  readonly reshipMatches: ReshipReplayAction[];
  readonly targetedDispatchRows: Array<TRow & { externalOrderId: string; trackingNo: string }>;
  readonly matchedDispatchTargetIds: string[];
  readonly fallbackDispatchRows: Array<TRow & { externalOrderId: string }>;
}

export type WalPostReconcileDecision<TCp extends WalCheckpointSnapshot> =
  | { readonly kind: "clear"; readonly remainingCheckpoints: TCp[] }
  | {
      readonly kind: "stuck";
      readonly remainingCheckpoints: TCp[];
      readonly stuckEntries: WalStuckEntrySnapshot[];
    };

export interface PostParcelsImportWalPlan {
  readonly confirmedOrderIds: Set<string>;
  readonly reshipReplays: ReshipReplayAction[];
}

export type AutoReshipEligibilityDecision =
  | { readonly kind: "block_experimental_openapi"; readonly title: string; readonly detail: string }
  | {
      readonly kind: "skip";
      readonly reason:
        | "mode_not_full_auto"
        | "driver_not_ego_cdp"
        | "paused_or_stopped"
        | "outside_schedule_window";
    }
  | { readonly kind: "eligible" };

export type AutoReshipPreCancelDecision =
  | { readonly kind: "proceed_to_cancel" }
  | { readonly kind: "abort_risk"; readonly reason: string }
  | { readonly kind: "block_before_cancel"; readonly reason: string; readonly syncRefunds: boolean };

export type AutoReshipPostCancelDecision =
  | { readonly kind: "sync_already_picked_up" }
  | { readonly kind: "fail_cancel"; readonly reason: string }
  | { readonly kind: "reset_cancel_only_pickup" }
  | {
      readonly kind: "abort_after_cancel_record_cancel_only";
      readonly reason: string;
      readonly isEnvMismatch: boolean;
    }
  | { readonly kind: "proceed_to_rebook" };

export type AutoReshipPostBookDecision =
  | {
      readonly kind: "abort_risk";
      readonly shouldClearWalAndRecordCancelOnly: boolean;
      readonly error: string;
    }
  | { readonly kind: "needs_parcel_backfill" }
  | { readonly kind: "record_reship"; readonly newTrackingNo: string; readonly newCarrierCode?: string }
  | {
      readonly kind: "fail_rebook";
      readonly shouldClearWalAndRecordCancelOnly: boolean;
      readonly isUncertain: boolean;
      readonly baseReason: string;
      readonly cancelOnlyReason: string;
    };

export type AutoCancelItemDecision =
  | { readonly kind: "halt_loop" }
  | { readonly kind: "skip_cooldown" }
  | { readonly kind: "skip_empty_targets" }
  | {
      readonly kind: "reuse_cancelled_tracking";
      readonly trackingNo: string;
      readonly previousDetail: string;
      readonly targetOrderIds: DoudianOutboundOrderId[];
    }
  | { readonly kind: "cancel_in_browser"; readonly targetOrderIds: DoudianOutboundOrderId[] };

export type AutoCancelCooldownDecision =
  | { readonly kind: "clear_cooldown"; readonly needsRetry: false }
  | { readonly kind: "set_cooldown"; readonly retryAfterUtcMs: number; readonly needsRetry: true };

export function deriveWalCheckpointKey(
  entry: Pick<WalCheckpointSnapshot, "weaverId" | "targetOrderIds" | "checkpointKey">,
): string {
  const explicit = typeof entry.checkpointKey === "string" ? entry.checkpointKey.trim() : "";
  if (explicit && explicit.length <= 256) return explicit;
  const sortedIds = [...entry.targetOrderIds]
    .map((s) => String(s).trim())
    .filter(Boolean)
    .sort()
    .join(",");
  return `dispatch:${String(entry.weaverId).trim()}:${sortedIds}`;
}

export function isPendingWalCheckpoint(entry: Pick<WalCheckpointSnapshot, "status">): boolean {
  return entry.status === "submitting" || entry.status === "pending_waybill_upload";
}

export function isReshipWalCheckpoint(
  cp: Pick<WalCheckpointSnapshot, "checkpointKey" | "packageId">,
): boolean {
  return Boolean(cp.packageId?.trim() || cp.checkpointKey?.trim().startsWith("reship:"));
}

export function resolveReshipWalPackageId(
  cp: Pick<WalCheckpointSnapshot, "checkpointKey" | "packageId">,
): string {
  const explicit = cp.packageId?.trim();
  if (explicit) return explicit;
  const key = cp.checkpointKey?.trim() ?? "";
  return key.startsWith("reship:") ? key.slice("reship:".length).trim() : "";
}

export function computeWalRecoveryStopEpochSec(params: {
  pendingCheckpoints: ReadonlyArray<Pick<WalCheckpointSnapshot, "updatedAt">>;
  nowUtcMs: number;
}): number {
  const nowSec = Math.floor(params.nowUtcMs / 1000);
  const earliestUpdatedMs = params.pendingCheckpoints.reduce(
    (min, cp) => (cp.updatedAt > 0 && cp.updatedAt < min ? cp.updatedAt : min),
    Number.POSITIVE_INFINITY,
  );
  return Number.isFinite(earliestUpdatedMs)
    ? Math.max(nowSec - 29 * 86400, Math.min(nowSec - 24 * 3600, Math.floor(earliestUpdatedMs / 1000) - 3600))
    : nowSec - 24 * 3600;
}

export function buildWalReconciliationPlan(params: {
  allCheckpoints: readonly WalCheckpointSnapshot[];
  forceReconcile: boolean;
  nowUtcMs: number;
}): WalReconciliationPlan {
  const pendingCps = params.allCheckpoints.filter(isPendingWalCheckpoint);
  if (!params.forceReconcile && pendingCps.length === 0) {
    return { kind: "noop" };
  }

  const walParentByTarget: Record<string, string> = {};
  for (const cp of pendingCps) {
    for (const [childId, parentId] of Object.entries(cp.parentOrderIdByTarget ?? {})) {
      const c = childId.trim();
      const p = String(parentId ?? "").trim();
      if (c && p && c !== p) walParentByTarget[c] = p;
    }
  }

  const reshipCps = pendingCps.filter(isReshipWalCheckpoint);
  const dispatchCps = pendingCps.filter((cp) => !isReshipWalCheckpoint(cp));

  const reshipCheckpointsByOrderId: Record<string, WalCheckpointSnapshot> = {};
  for (const cp of reshipCps) {
    for (const oid of cp.targetOrderIds) {
      const clean = oid.trim();
      if (clean) reshipCheckpointsByOrderId[clean] = cp;
    }
  }

  const reshipReplays: ReshipReplayAction[] = [];
  for (const cp of reshipCps) {
    if (cp.cancelOnlyPendingSync) continue;
    const pkgId = resolveReshipWalPackageId(cp);
    const savedWaybill = (cp.waybills ?? []).find((w) => Boolean(w.trackingNo?.trim()));
    const savedTrack = savedWaybill?.trackingNo?.trim() || (cp.trackingNos ?? []).map((t) => t.trim()).find(Boolean);
    if (!pkgId || !savedTrack) continue;
    const savedCarrier = savedWaybill?.carrierCode?.trim();
    const failedCarrier = cp.failedCarrierCode?.trim();
    const previousTrackingNo = cp.previousTrackingNo?.trim();
    reshipReplays.push({
      checkpointKey: deriveWalCheckpointKey(cp),
      packageId: pkgId,
      ...(failedCarrier ? { failedCarrierCode: failedCarrier } : {}),
      ...(previousTrackingNo ? { previousTrackingNo } : {}),
      trackingNo: savedTrack,
      ...(savedCarrier ? { carrierCode: savedCarrier } : {}),
      targetOrderIds: cp.targetOrderIds.map((oid) => oid.trim()).filter(Boolean),
    });
  }

  const dispatchSavedRows: DispatchSavedWaybillRow[] = dispatchCps.flatMap((cp) =>
    (cp.waybills ?? [])
      .filter((w) => w.externalOrderId && w.trackingNo)
      .map((w) => {
        const extId = w.externalOrderId.trim();
        const mappedParent = walParentByTarget[extId];
        const carrierCode = w.carrierCode?.trim();
        return {
          externalOrderId: extId,
          ...(mappedParent ? { parentExternalOrderId: mappedParent } : {}),
          trackingNo: w.trackingNo.trim(),
          ...(carrierCode ? { carrierCode } : {}),
        };
      }),
  );

  return {
    kind: "reconcile",
    reshipReplays,
    dispatchSavedRows,
    walParentByTarget,
    reshipCheckpointsByOrderId,
    recoveryStopSec: computeWalRecoveryStopEpochSec({
      pendingCheckpoints: pendingCps,
      nowUtcMs: params.nowUtcMs,
    }),
  };
}

export function matchParcelRowsForWalReconciliation<TRow extends ParcelLogisticsRowSnapshot>(params: {
  logisticsRows: readonly TRow[];
  unresolvedOrderIds: ReadonlySet<string>;
  walParentByTarget: Readonly<Record<string, string>>;
  reshipCheckpointsByOrderId: Readonly<Record<string, WalCheckpointSnapshot>>;
  forceReconcile: boolean;
}): ParcelWalMatchDecision<TRow> {
  const targetedDispatchRows: Array<TRow & { externalOrderId: string; trackingNo: string }> = [];
  const matchedDispatchTargetIds = new Set<string>();
  const consumedRowIndices = new Set<number>();
  const reshipMatches = new Map<string, ReshipReplayAction>();

  for (let ri = 0; ri < params.logisticsRows.length; ri++) {
    const row = params.logisticsRows[ri]!;
    const track = row.trackingNo?.trim();
    if (!track) continue;
    const rowIds = new Set(
      [row.externalOrderId, row.parentExternalOrderId].filter((id): id is string => Boolean(id)),
    );
    const hitTargets = [...params.unresolvedOrderIds].filter((oid) => {
      const parentId = params.walParentByTarget[oid];
      return rowIds.has(oid) || rowIds.has(stripSyntheticChildSuffix(oid)) || Boolean(parentId && rowIds.has(parentId));
    });
    if (hitTargets.length === 0) continue;

    consumedRowIndices.add(ri);
    for (const oid of hitTargets) {
      const reshipCp = params.reshipCheckpointsByOrderId[oid];
      if (reshipCp) {
        if (reshipCp.cancelOnlyPendingSync) continue;
        const cpKey = deriveWalCheckpointKey(reshipCp);
        const pkgId = resolveReshipWalPackageId(reshipCp);
        if (pkgId && !reshipMatches.has(cpKey)) {
          const failedCarrier = reshipCp.failedCarrierCode?.trim();
          const previousTrackingNo = reshipCp.previousTrackingNo?.trim();
          const carrierCode = row.carrierCode?.trim();
          reshipMatches.set(cpKey, {
            checkpointKey: cpKey,
            packageId: pkgId,
            ...(failedCarrier ? { failedCarrierCode: failedCarrier } : {}),
            ...(previousTrackingNo ? { previousTrackingNo } : {}),
            trackingNo: track,
            ...(carrierCode ? { carrierCode } : {}),
            ...(typeof row.pickedUpAtMs === "number" ? { pickedUpAtMs: row.pickedUpAtMs } : {}),
            ...(typeof row.signedAtMs === "number" ? { signedAtMs: row.signedAtMs } : {}),
            targetOrderIds: [...reshipCp.targetOrderIds],
          });
        }
        continue;
      }
      const parentId = params.walParentByTarget[oid];
      targetedDispatchRows.push({
        ...row,
        externalOrderId: oid,
        ...(parentId && !row.parentExternalOrderId ? { parentExternalOrderId: parentId } : {}),
        trackingNo: track,
      });
      matchedDispatchTargetIds.add(oid);
    }
  }

  const fallbackDispatchRows = params.forceReconcile
    ? [...targetedDispatchRows, ...params.logisticsRows.filter((_r, ri) => !consumedRowIndices.has(ri))]
    : targetedDispatchRows.length > 0
      ? targetedDispatchRows
      : reshipMatches.size === 0
        ? params.logisticsRows.filter((_r, ri) => !consumedRowIndices.has(ri))
        : [];

  return {
    reshipMatches: [...reshipMatches.values()],
    targetedDispatchRows,
    matchedDispatchTargetIds: [...matchedDispatchTargetIds],
    fallbackDispatchRows,
  };
}

export function getWalCheckpointFingerprint(cp: WalCheckpointSnapshot): string {
  const waybills = (cp.waybills ?? [])
    .map((w) => [w.externalOrderId.trim(), w.trackingNo.trim(), w.carrierCode?.trim() ?? ""])
    .sort((a, b) => a[0]!.localeCompare(b[0]!) || a[1]!.localeCompare(b[1]!) || a[2]!.localeCompare(b[2]!));
  return JSON.stringify([
    deriveWalCheckpointKey(cp),
    cp.status,
    cp.updatedAt,
    [...cp.targetOrderIds].map((s) => s.trim()).sort(),
    [...(cp.trackingNos ?? [])].map((s) => s.trim()).sort(),
    cp.previousTrackingNo?.trim() ?? "",
    cp.packageId?.trim() ?? "",
    cp.failedCarrierCode?.trim() ?? "",
    waybills,
  ]);
}

export function decidePostReconcileWalState<TCp extends WalCheckpointSnapshot>(params: {
  allCheckpoints: readonly TCp[];
  pendingCheckpoints: readonly TCp[];
  unresolvedOrderIds: ReadonlySet<string>;
  initialPendingKeys?: ReadonlySet<string>;
  initialPendingFingerprints?: ReadonlySet<string>;
  failedPendingFingerprints?: ReadonlySet<string>;
}): WalPostReconcileDecision<TCp> {
  const scopedPendingKeys = params.initialPendingKeys ?? new Set(params.pendingCheckpoints.map(deriveWalCheckpointKey));
  const isResolvedCp = (c: TCp) => c.targetOrderIds.every((oid) => !params.unresolvedOrderIds.has(oid));
  const remainingCheckpoints = params.allCheckpoints.filter((c) => {
    if (!isPendingWalCheckpoint(c)) return true;
    const fp = getWalCheckpointFingerprint(c);
    if (params.failedPendingFingerprints?.has(fp)) return true;
    if (params.initialPendingFingerprints && !params.initialPendingFingerprints.has(fp)) return true;
    if (!scopedPendingKeys.has(deriveWalCheckpointKey(c))) return true;
    return !isResolvedCp(c);
  });

  const byCheckpoint = new Map<
    string,
    { weaverId: string; weaverNo: string; checkpointKey: string; orderIds: Set<string> }
  >();
  for (const cp of params.pendingCheckpoints) {
    const fp = getWalCheckpointFingerprint(cp);
    const isFailedCp = Boolean(params.failedPendingFingerprints?.has(fp));
    const stuckIds = isFailedCp
      ? [...cp.targetOrderIds]
      : cp.targetOrderIds.filter((oid) => params.unresolvedOrderIds.has(oid));
    if (stuckIds.length === 0) continue;
    const cpKey = deriveWalCheckpointKey(cp);
    const cur = byCheckpoint.get(cpKey) ?? {
      weaverId: cp.weaverId,
      weaverNo: cp.weaverNo,
      checkpointKey: cpKey,
      orderIds: new Set<string>(),
    };
    for (const oid of stuckIds) cur.orderIds.add(oid);
    byCheckpoint.set(cpKey, cur);
  }
  if (params.unresolvedOrderIds.size === 0 && byCheckpoint.size === 0) {
    return { kind: "clear", remainingCheckpoints };
  }
  const stuckEntries: WalStuckEntrySnapshot[] = [...byCheckpoint.values()].map((e) => ({
    weaverId: e.weaverId,
    weaverNo: e.weaverNo,
    orderIds: [...e.orderIds],
    checkpointKey: e.checkpointKey,
  }));
  return { kind: "stuck", remainingCheckpoints, stuckEntries };
}

export function planPostParcelsImportWalUpdate(params: {
  existingCheckpoints: readonly WalCheckpointSnapshot[];
  logisticsRows: ReadonlyArray<Pick<ParcelLogisticsRowSnapshot, "externalOrderId" | "parentExternalOrderId" | "trackingNo" | "carrierCode" | "pickedUpAtMs" | "signedAtMs">>;
  failedLogisticsOrderIds: ReadonlySet<string>;
}): PostParcelsImportWalPlan {
  const confirmedOrderIds = new Set<string>();
  const reshipRowByOrderId = new Map<string, { trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number }>();
  for (const row of params.logisticsRows) {
    const extId = String(row.externalOrderId ?? "").trim();
    const parentId = String(row.parentExternalOrderId ?? "").trim();
    const track = String(row.trackingNo ?? "").trim();
    if (!track || !extId) continue;
    const carrierCode = row.carrierCode?.trim();
    const rowInfo = {
      trackingNo: track,
      ...(carrierCode ? { carrierCode } : {}),
      ...(typeof row.pickedUpAtMs === "number" ? { pickedUpAtMs: row.pickedUpAtMs } : {}),
      ...(typeof row.signedAtMs === "number" ? { signedAtMs: row.signedAtMs } : {}),
    };
    if (!reshipRowByOrderId.has(extId)) reshipRowByOrderId.set(extId, rowInfo);
    if (parentId && !reshipRowByOrderId.has(parentId)) reshipRowByOrderId.set(parentId, rowInfo);
    if (params.failedLogisticsOrderIds.has(extId) || (parentId && params.failedLogisticsOrderIds.has(parentId))) {
      continue;
    }
    confirmedOrderIds.add(extId);
    if (parentId) confirmedOrderIds.add(parentId);
  }

  const reshipReplays: ReshipReplayAction[] = [];
  if (confirmedOrderIds.size === 0 && reshipRowByOrderId.size === 0) {
    return { confirmedOrderIds, reshipReplays };
  }

  for (const cp of params.existingCheckpoints) {
    if (!isPendingWalCheckpoint(cp) || !isReshipWalCheckpoint(cp) || cp.targetOrderIds.length === 0) continue;
    if (cp.cancelOnlyPendingSync) continue;
    const pkgId = resolveReshipWalPackageId(cp);
    if (!pkgId) continue;
    const matchedRow = cp.targetOrderIds
      .map(
        (oid) =>
          reshipRowByOrderId.get(oid) ??
          reshipRowByOrderId.get(stripSyntheticChildSuffix(oid)) ??
          (cp.parentOrderIdByTarget?.[oid] ? reshipRowByOrderId.get(cp.parentOrderIdByTarget[oid]!.trim()) : undefined),
      )
      .find((r): r is { trackingNo: string; carrierCode?: string; pickedUpAtMs?: number; signedAtMs?: number } => Boolean(r));
    if (!matchedRow) continue;
    const failedCarrier = cp.failedCarrierCode?.trim();
    const previousTrackingNo = cp.previousTrackingNo?.trim();
    reshipReplays.push({
      checkpointKey: deriveWalCheckpointKey(cp),
      packageId: pkgId,
      ...(failedCarrier ? { failedCarrierCode: failedCarrier } : {}),
      ...(previousTrackingNo ? { previousTrackingNo } : {}),
      trackingNo: matchedRow.trackingNo,
      ...(matchedRow.carrierCode ? { carrierCode: matchedRow.carrierCode } : {}),
      ...(typeof matchedRow.pickedUpAtMs === "number" ? { pickedUpAtMs: matchedRow.pickedUpAtMs } : {}),
      ...(typeof matchedRow.signedAtMs === "number" ? { signedAtMs: matchedRow.signedAtMs } : {}),
      targetOrderIds: [...cp.targetOrderIds],
    });
  }

  return { confirmedOrderIds, reshipReplays };
}

export function isReshipInvalidStateTransitionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const objCode = err && typeof err === "object" && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
  const prefixCode = msg.trimStart().match(/^\[([A-Z0-9_]+)\]/)?.[1];
  const explicitCode = objCode || prefixCode;
  if (explicitCode) {
    return explicitCode === "INVALID_STATE_TRANSITION";
  }
  return /(?:^|[^\w])INVALID_STATE_TRANSITION(?:$|[^\w])|状态已变更|存在进行中的?售后|不允许自动换发|不允许释放已撤件运单/.test(msg);
}

export function resolveReshipCancelTargetOrderId(
  replay: Pick<ReshipReplayAction, "targetOrderIds">,
  walParentByTarget?: Readonly<Record<string, string>>,
): DoudianOutboundOrderId | undefined {
  const firstTarget = replay.targetOrderIds.map((oid) => oid.trim()).find(Boolean);
  if (!firstTarget) return undefined;
  const parentId = walParentByTarget?.[firstTarget]?.trim();
  return toOutboundDoudianOrderId(parentId || firstTarget, parentId);
}

export function buildReshipFallbackLogisticsRows(params: {
  replay: ReshipReplayAction;
  walParentByTarget?: Readonly<Record<string, string>>;
  pickedUpAtMs?: number;
}): ReshipFallbackLogisticsRow[] {
  const effectivePickedUpAtMs =
    typeof params.pickedUpAtMs === "number" ? params.pickedUpAtMs : params.replay.pickedUpAtMs;
  return params.replay.targetOrderIds
    .map((oid) => oid.trim())
    .filter(Boolean)
    .map((externalOrderId) => {
      const parentExternalOrderId = params.walParentByTarget?.[externalOrderId]?.trim();
      return {
        externalOrderId,
        ...(parentExternalOrderId ? { parentExternalOrderId } : {}),
        trackingNo: params.replay.trackingNo,
        ...(params.replay.carrierCode ? { carrierCode: params.replay.carrierCode } : {}),
        ...(typeof effectivePickedUpAtMs === "number" ? { pickedUpAtMs: effectivePickedUpAtMs } : {}),
        ...(typeof params.replay.signedAtMs === "number" ? { signedAtMs: params.replay.signedAtMs } : {}),
      };
    });
}

export function filterRemainingWalAfterParcelsImport<TCp extends WalCheckpointSnapshot>(params: {
  existingCheckpoints: readonly TCp[];
  confirmedOrderIds: ReadonlySet<string>;
  replayedReshipKeys: ReadonlySet<string>;
  initialPendingKeys?: ReadonlySet<string>;
  initialPendingFingerprints?: ReadonlySet<string>;
  failedReshipKeys?: ReadonlySet<string>;
}): TCp[] {
  return params.existingCheckpoints.filter((c) => {
    if (!isPendingWalCheckpoint(c)) return true;
    if (c.targetOrderIds.length === 0) return true;
    const fp = getWalCheckpointFingerprint(c);
    if (params.initialPendingFingerprints && !params.initialPendingFingerprints.has(fp)) return true;
    const cpKey = deriveWalCheckpointKey(c);
    if (params.initialPendingKeys && !params.initialPendingKeys.has(cpKey)) return true;
    if (isReshipWalCheckpoint(c)) {
      if (params.failedReshipKeys?.has(cpKey)) return true;
      return !params.replayedReshipKeys.has(cpKey);
    }
    return !c.targetOrderIds.every((oid) => {
      const parentId = c.parentOrderIdByTarget?.[oid]?.trim();
      return params.confirmedOrderIds.has(oid) || Boolean(parentId && params.confirmedOrderIds.has(parentId));
    });
  });
}

export function decideAutoReshipEligibility(params: {
  effectiveMode: string;
  channelDriver: string;
  riskPaused: boolean;
  aborting: boolean;
  manualStopped: boolean;
  nowUtcMs: number;
}): AutoReshipEligibilityDecision {
  if (params.effectiveMode === "full_auto" && params.channelDriver === "doudian_openapi") {
    return {
      kind: "block_experimental_openapi",
      title: "企业 OpenAPI 通道处于实验态，全自动换发已按 Fail-Closed 保护",
      detail:
        "doudian_openapi 通道尚未完成企业真凭证联调（实验态），无人值守自动换发已拦截，请切回 ego_cdp 或改用确认档位。",
    };
  }
  if (params.effectiveMode !== "full_auto") return { kind: "skip", reason: "mode_not_full_auto" };
  if (params.channelDriver !== "ego_cdp") return { kind: "skip", reason: "driver_not_ego_cdp" };
  if (params.riskPaused || params.aborting || params.manualStopped) {
    return { kind: "skip", reason: "paused_or_stopped" };
  }
  if (!isWithinPickupHoursCst(params.nowUtcMs)) {
    return { kind: "skip", reason: "outside_schedule_window" };
  }
  return { kind: "eligible" };
}

export function decideAutoReshipPreCancelGate(params: {
  targetOrderIds: readonly string[];
  oldTrackingNo: string;
  unrecognizedAftersaleStatusCount: number;
  usedFallbackAftersaleScan: boolean;
  matchedActiveRefundCount: number;
  cancelOnly: boolean;
  prequoteVerdict?: "proceed" | "block" | "risk";
  prequoteReason?: string;
}): AutoReshipPreCancelDecision {
  if (params.targetOrderIds.length === 0 || !params.oldTrackingNo.trim()) {
    return { kind: "block_before_cancel", reason: "自动换发任务缺少订单号或原运单号", syncRefunds: false };
  }
  if (params.unrecognizedAftersaleStatusCount > 0) {
    const label = params.usedFallbackAftersaleScan ? "售后巡检" : "退单核对";
    return {
      kind: "block_before_cancel",
      reason: `换发取消前${label}含 ${params.unrecognizedAftersaleStatusCount} 条未识别售后状态，按 Fail-Closed 中止`,
      syncRefunds: false,
    };
  }
  if (params.matchedActiveRefundCount > 0) {
    return {
      kind: "block_before_cancel",
      reason: "换发取消前实时退单核对命中活跃售后，已阻止取消重约并同步售后状态",
      syncRefunds: true,
    };
  }
  if (!params.cancelOnly && params.prequoteVerdict === "risk") {
    return {
      kind: "abort_risk",
      reason: params.prequoteReason || "CAPTCHA_REQUIRED: 自动换发报价预检触发风控",
    };
  }
  if (!params.cancelOnly && params.prequoteVerdict === "block") {
    return {
      kind: "block_before_cancel",
      reason: `自动换发报价预检拦截（未取消原运单）：${params.prequoteReason || "无合规替补快递"}`,
      syncRefunds: false,
    };
  }
  return { kind: "proceed_to_cancel" };
}

export function decideAutoReshipPostCancelStep(params: {
  cancelOutcome: "cancelled" | "already_picked_up" | "cancel_failed";
  cancelDetail?: string;
  cancelOnly: boolean;
  shouldAbort: boolean;
  sameCloudEnv: boolean;
}): AutoReshipPostCancelDecision {
  if (params.cancelOutcome === "already_picked_up") {
    return { kind: "sync_already_picked_up" };
  }
  if (params.cancelOutcome !== "cancelled") {
    return { kind: "fail_cancel", reason: params.cancelDetail || "取消原运单失败" };
  }
  if (params.cancelOnly) {
    return { kind: "reset_cancel_only_pickup" };
  }
  if (params.shouldAbort) {
    return {
      kind: "abort_after_cancel_record_cancel_only",
      reason: "收到停止指令，取消原运单后未执行重约",
      isEnvMismatch: false,
    };
  }
  if (!params.sameCloudEnv) {
    return {
      kind: "abort_after_cancel_record_cancel_only",
      reason: "云端环境切换，取消原运单后未执行重约",
      isEnvMismatch: true,
    };
  }
  return { kind: "proceed_to_rebook" };
}

export function decideAutoReshipPostBookOutcome(params: {
  submitted: boolean;
  ok: boolean;
  ambiguous: boolean;
  failedOrderIds?: readonly string[];
  error?: string;
  newTrackingNo?: string;
  newCarrierCode?: string;
  authRedirected?: boolean;
  captchaDetected?: boolean;
  backfillAttempted?: boolean;
}): AutoReshipPostBookDecision {
  if (params.authRedirected || params.captchaDetected) {
    return {
      kind: "abort_risk",
      shouldClearWalAndRecordCancelOnly: !params.submitted && !params.ambiguous,
      error:
        params.error ||
        (params.authRedirected
          ? "AUTH_EXPIRED: 自动换发重约期间抖店登录已失效"
          : "CAPTCHA_REQUIRED: 自动换发重约期间触发抖店安全验证"),
    };
  }
  const hasPartialFailure =
    !params.ok || params.ambiguous || Boolean(params.failedOrderIds && params.failedOrderIds.length > 0);
  const cleanTrack = String(params.newTrackingNo ?? "").trim();
  const cleanCarrier = String(params.newCarrierCode ?? "").trim();

  if (params.submitted && !hasPartialFailure && !cleanTrack && !params.backfillAttempted) {
    return { kind: "needs_parcel_backfill" };
  }
  if (params.submitted && !hasPartialFailure && cleanTrack) {
    return {
      kind: "record_reship",
      newTrackingNo: cleanTrack,
      ...(cleanCarrier ? { newCarrierCode: cleanCarrier } : {}),
    };
  }

  const baseReason = hasPartialFailure
    ? params.failedOrderIds?.length
      ? `换发重约部分订单失败（${params.failedOrderIds.join(",")}），已阻断换发落库，请人工核对`
      : params.error || "换发重约结果未确认或部分失败，已阻断落库"
    : params.error ||
      (params.submitted ? "换发重约已提交但未回读到新运单号，请人工核对" : "换发重约未通过安全锁或下单失败，已降级待重约");

  return {
    kind: "fail_rebook",
    shouldClearWalAndRecordCancelOnly: !params.submitted && !params.ambiguous,
    isUncertain: params.ambiguous || params.submitted,
    baseReason,
    cancelOnlyReason: params.error || "换发重约未通过安全锁或下单失败",
  };
}

export function collectExpiredCooldownKeys(
  cooldownUntil: ReadonlyMap<string, number>,
  nowUtcMs: number,
): string[] {
  const expired: string[] = [];
  for (const [key, untilMs] of cooldownUntil.entries()) {
    if (untilMs <= nowUtcMs) expired.push(key);
  }
  return expired;
}

export function decideAutoCancelItemAction(params: {
  cooldownUntilMs: number | undefined;
  nowUtcMs: number;
  abortRequested: boolean;
  riskPaused: boolean;
  trackingNo: string;
  alreadyCancelledTrackingNos: ReadonlyMap<string, string>;
  confirmedRefundOrderIds?: readonly string[];
  aftersaleOrderIds?: readonly string[];
  primaryOrderId?: string;
  externalOrderIds?: readonly string[];
  parentOrderIdByExtId?: Readonly<Record<string, string>>;
}): AutoCancelItemDecision {
  if (params.abortRequested || params.riskPaused) {
    return { kind: "halt_loop" };
  }
  if ((params.cooldownUntilMs ?? 0) > params.nowUtcMs) {
    return { kind: "skip_cooldown" };
  }
  const cleanList = (arr?: readonly string[]) =>
    [...new Set((arr ?? []).map((s) => String(s ?? "").trim()).filter(Boolean))];
  const confirmedOids = cleanList(params.confirmedRefundOrderIds);
  const aftersaleOids = cleanList(params.aftersaleOrderIds);
  const primaryOid = String(params.primaryOrderId ?? "").trim();
  const rawTargetOids =
    confirmedOids.length > 0
      ? confirmedOids
      : aftersaleOids.length > 0
        ? aftersaleOids
        : primaryOid
          ? [primaryOid]
          : cleanList(params.externalOrderIds);

  const seen = new Set<DoudianOutboundOrderId>();
  const targetOrderIds: DoudianOutboundOrderId[] = [];
  for (const rawId of rawTargetOids) {
    const mappedParent = String(params.parentOrderIdByExtId?.[rawId] ?? "").trim();
    const outbound = mappedParent
      ? toOutboundDoudianOrderId(mappedParent)
      : toOutboundDoudianOrderId(rawId);
    if (!seen.has(outbound)) {
      seen.add(outbound);
      targetOrderIds.push(outbound);
    }
  }
  if (targetOrderIds.length === 0) {
    return { kind: "skip_empty_targets" };
  }
  const cleanTrackingNo = String(params.trackingNo ?? "").trim();
  if (cleanTrackingNo && params.alreadyCancelledTrackingNos.has(cleanTrackingNo)) {
    return {
      kind: "reuse_cancelled_tracking",
      trackingNo: cleanTrackingNo,
      previousDetail: params.alreadyCancelledTrackingNos.get(cleanTrackingNo) || "cancelled",
      targetOrderIds,
    };
  }
  return { kind: "cancel_in_browser", targetOrderIds };
}

export function decideAutoCancelPostConfirmCooldown(params: {
  outcome: "cancelled" | "already_picked_up" | "cancel_failed";
  nowUtcMs: number;
  cooldownMs?: number;
}): AutoCancelCooldownDecision {
  if (params.outcome === "cancelled" || params.outcome === "already_picked_up") {
    return { kind: "clear_cooldown", needsRetry: false };
  }
  return {
    kind: "set_cooldown",
    retryAfterUtcMs: params.nowUtcMs + (params.cooldownMs ?? AUTO_CANCEL_COOLDOWN_MS),
    needsRetry: true,
  };
}

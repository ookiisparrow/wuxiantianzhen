import {
  decideDispatchRecovery,
  evaluateFourDispatchGates,
  validateDoubleSnapshotEqual,
  type DispatchWaveOptions,
  type DispatchWaveResult,
  type DoudianDispatchGroupItem,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { EgoBrowserTransport } from "../egoDriver.ts";

export interface WorkstationDispatchWaveOptions extends DispatchWaveOptions {
  urgentOnly?: boolean;
  weaverIds?: string[];
  reconcileBeforeDispatch?: boolean;
  shouldAbort?: () => boolean;
  /** Gentle inter-weaver pacing delay in ms (default 800; pass 0 to disable). */
  interWeaverDelayMs?: number;
}

export interface DispatchWriterOptions {
  transport: EgoBrowserTransport;
  locators: DoudianLocatorsConfig;
  groups: readonly DoudianDispatchGroupItem[];
  liveRefundedOrderIds: readonly string[];
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  l1MinConfidence?: number;
  nowFn?: () => number;
  /** Gentle inter-weaver pacing delay in ms (default 800; pass 0 to disable). */
  interWeaverDelayMs?: number;
  /** S-09: Emergency stop callback checked before each weaver. */
  shouldAbort?: () => boolean;
  /** S-08: Persists atomic WAL `submitting` checkpoint immediately before clicking submit. */
  onBeforeWeaverSubmit?: (info: {
    weaverId: string;
    weaverNo: string;
    targetOrderIds: string[];
    mode: "assist_fill" | "confirm_once" | "full_auto";
  }) => Promise<void> | void;
  /** Optional 1-stage pipeline hook checked right before Phase 3 clicks submit (e.g. await prior weaver's upload). */
  onBeforeSubmitClick?: (info: {
    weaverId: string;
    weaverNo: string;
    targetOrderIds: string[];
    mode: "assist_fill" | "confirm_once" | "full_auto";
  }) => Promise<void> | void;
  /** S-08: Immediately uploads waybills & advances checkpoint to `submitted` per weaver. */
  onAfterWeaverSubmitted?: (info: {
    weaverId: string;
    weaverNo: string;
    targetOrderIds: string[];
    trackingNos: string[];
    /** Authoritative per-order waybill pairs captured directly from Doudian RPC/readback. */
    capturedWaybills?: Array<{ externalOrderId: string; trackingNo: string }>;
    warning?: string;
  }) => Promise<void> | void;
  /** Always invoked in finally when the wave loop exits (e.g. flush pending pipelined uploads). */
  onWaveFinally?: () => Promise<void>;
}

const URGENT_TAG_RE = /催发货|明日达|优先发货|超时未发货/;

export function isUrgentDispatchGroup(group: DoudianDispatchGroupItem, nowMs: number = Date.now()): boolean {
  const rawRisk = String(group.riskLevel ?? "");
  if (rawRisk === "urgent" || rawRisk === "deadline_urgent") return true;
  if (group.preferJdUrgentRelay) return true;
  if (typeof group.earliestDeadlineAt === "number" && group.earliestDeadlineAt <= nowMs + 12 * 3600_000) return true;
  return (group.packages ?? []).some(
    (p) =>
      Boolean(p.preferJdUrgentRelay) ||
      (typeof p.promisedShipDeadlineAt === "number" && p.promisedShipDeadlineAt <= nowMs + 12 * 3600_000) ||
      (p.doudianRiskTags ?? []).some((t) => URGENT_TAG_RE.test(t)),
  );
}

/**
 * 5 重数学硬锁 + 500ms 双快照一致发件执行器：
 * 100% 复用 `evaluateFourDispatchGates` 与 `validateDoubleSnapshotEqual`，
 * 发前现扫 `/after_sale/pc/list` 退单集合，发现退货/退款、重复地址、超运费或同城异款高危一律 Fail-Closed 拦停。
 */
export async function runDispatchWaveWriter(
  opts: DispatchWriterOptions,
  waveOpts: WorkstationDispatchWaveOptions = {},
): Promise<DispatchWaveResult> {
  const mode = waveOpts.mode ?? "confirm_once";
  const maxFreightFen = waveOpts.overrideMaxFreightFen ?? opts.maxFreightFen;
  const nowMs = opts.nowFn ? opts.nowFn() : Date.now();
  const shouldAbort = waveOpts.shouldAbort ?? opts.shouldAbort;
  const interWeaverDelayMs = Math.max(0, waveOpts.interWeaverDelayMs ?? opts.interWeaverDelayMs ?? 800);

  let filteredGroups = waveOpts.singleWeaverId
    ? opts.groups.filter((g) => g.weaverId === waveOpts.singleWeaverId)
    : [...opts.groups];
  if (Array.isArray(waveOpts.weaverIds) && waveOpts.weaverIds.length > 0) {
    const idSet = new Set(waveOpts.weaverIds.map((s) => s.trim()).filter(Boolean));
    filteredGroups = filteredGroups.filter((g) => idSet.has(g.weaverId));
  }
  if (waveOpts.urgentOnly) {
    filteredGroups = filteredGroups.filter((g) => isUrgentDispatchGroup(g, nowMs));
  }

  let dispatchedWeavers = 0;
  let capturedWaybills = 0;
  let blockedExceptions = 0;
  let awaitingConfirmWeaverId: string | undefined;
  let onlinePostAttempts = 0;
  const details: NonNullable<DispatchWaveResult["details"]> = [];
  const pipelinedSubmit = Boolean(opts.transport.supportsPipelinedSubmitHook);

  let hasLoopError = false;
  try {
    for (const group of filteredGroups) {
      if (shouldAbort?.()) break;

      if (group.blockedReason) {
        blockedExceptions++;
        details.push({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          outcome: "blocked",
          reason: group.blockedReason === "dirty_addr_changed" ? "织女改址待同步，已熔断" : "织女地址尚未同步到抖店",
        });
        continue;
      }

      const targetOrderIds = (group.unscheduledCommaOrderIds || group.commaOrderIds || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (targetOrderIds.length === 0) {
        details.push({ weaverId: group.weaverId, weaverNo: group.weaverNo, outcome: "skipped", reason: "无待约取件订单" });
        continue;
      }

      // High-risk same-city mixed-SKU collision downgrades full_auto to confirm_once
      const effectiveMode =
        mode === "full_auto" && group.riskLevel === "collision_high_risk" ? "confirm_once" : mode;

      const groupExcludedCarriers = [...new Set((group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];

      // S-08: For non-pipelined transports, persist atomic WAL `submitting` BEFORE executeOnlinePostGroup.
      // For pipelined transports (`supportsPipelinedSubmitHook: true`), defer prior-upload flush + WAL `submitting`
      // to `beforeSubmitClick` right before Phase 3 clicks submit so Phase 1 overlaps with prior weaver's upload.
      if (effectiveMode === "full_auto" && !pipelinedSubmit) {
        await opts.onBeforeWeaverSubmit?.({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          targetOrderIds,
          mode: effectiveMode,
        });
      }

      const shouldReusePage = onlinePostAttempts > 0;
      if (onlinePostAttempts > 0 && interWeaverDelayMs > 0) {
        await new Promise((r) => setTimeout(r, interWeaverDelayMs));
        if (shouldAbort?.()) break;
      }
      onlinePostAttempts++;
      const exec = await opts.transport.executeOnlinePostGroup({
        input: {
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          doudianAddressAlias: group.doudianAddressAlias,
          targetOrderIds,
          primaryCarrier: opts.primaryCarrier,
          fallbackCarrier: opts.fallbackCarrier,
          blockedCarriers: group.blockedCarriers,
          ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
          preferJdUrgentRelay: group.preferJdUrgentRelay,
          maxFreightFen,
          knownRefundedOrderIds: [...opts.liveRefundedOrderIds],
          mode: effectiveMode,
          reuseCurrentPage: shouldReusePage,
        },
        locators: opts.locators.writers.onlinePost,
        ...(effectiveMode === "full_auto" && pipelinedSubmit
          ? {
              beforeSubmitClick: async () => {
                await opts.onBeforeSubmitClick?.({
                  weaverId: group.weaverId,
                  weaverNo: group.weaverNo,
                  targetOrderIds,
                  mode: effectiveMode,
                });
                await opts.onBeforeWeaverSubmit?.({
                  weaverId: group.weaverId,
                  weaverNo: group.weaverNo,
                  targetOrderIds,
                  mode: effectiveMode,
                });
              },
            }
          : {}),
      });

      const gate1 = evaluateFourDispatchGates({
        targetOrderIds,
        selectedOrderIds: exec.firstSnapshot.selectedOrderIds,
        weaverNo: group.weaverNo,
        matchedAddressOptions: exec.firstSnapshot.matchedAddressOptions,
        duplicateAddressDetected: exec.firstSnapshot.duplicateAddressDetected,
        verifiedUniqueCount: exec.firstSnapshot.verifiedUniqueAddressCount,
        selectedAddressText: exec.firstSnapshot.selectedAddressText,
        selectedCarrierText: exec.firstSnapshot.selectedCarrierText,
        primaryCarrier: opts.primaryCarrier,
        fallbackCarrier: opts.fallbackCarrier,
        blockedCarriers: group.blockedCarriers,
        ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
        preferJdUrgentRelay: group.preferJdUrgentRelay,
        estimatedFreightFen: exec.firstSnapshot.estimatedFreightFen,
        perPackageFreightFen: exec.firstSnapshot.perPackageFreightFen,
        maxFreightFen,
        blockingAlerts: exec.firstSnapshot.blockingAlerts,
        knownRefundedOrderIds: opts.liveRefundedOrderIds,
        rowRefundedOrderIds: exec.firstSnapshot.rowRefundedOrderIds,
      });

      let doubleSnapshotFailReason: string | undefined;
      if (gate1.allGreen && exec.secondSnapshot) {
        const gate2 = evaluateFourDispatchGates({
          targetOrderIds,
          selectedOrderIds: exec.secondSnapshot.selectedOrderIds,
          weaverNo: group.weaverNo,
          matchedAddressOptions: exec.secondSnapshot.matchedAddressOptions,
          duplicateAddressDetected: exec.secondSnapshot.duplicateAddressDetected,
          verifiedUniqueCount: exec.secondSnapshot.verifiedUniqueAddressCount,
          selectedAddressText: exec.secondSnapshot.selectedAddressText,
          selectedCarrierText: exec.secondSnapshot.selectedCarrierText,
          primaryCarrier: opts.primaryCarrier,
          fallbackCarrier: opts.fallbackCarrier,
          blockedCarriers: group.blockedCarriers,
          ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
          preferJdUrgentRelay: group.preferJdUrgentRelay,
          estimatedFreightFen: exec.secondSnapshot.estimatedFreightFen,
          perPackageFreightFen: exec.secondSnapshot.perPackageFreightFen,
          maxFreightFen,
          blockingAlerts: exec.secondSnapshot.blockingAlerts,
          knownRefundedOrderIds: opts.liveRefundedOrderIds,
          rowRefundedOrderIds: exec.secondSnapshot.rowRefundedOrderIds,
        });
        const dbl = validateDoubleSnapshotEqual(gate1, gate2);
        if (!dbl.valid) doubleSnapshotFailReason = dbl.reason;
      }

      // S-07: If submit was ACTUALLY clicked (`exec.submitted === true`), NEVER discard captured waybills
      // or rewrite outcome to "blocked"! Always preserve/upload captured waybills & surface post-submit warnings separately.
      if (exec.submitted) {
        const postWarnings: string[] = [];
        if (!gate1.allGreen) {
          const firstFail = gate1.gates.find((g) => !g.passed);
          postWarnings.push(`发后校验告警：${firstFail ? `${firstFail.label}（${firstFail.detail}）` : "快照告警"}`);
        }
        if (doubleSnapshotFailReason) postWarnings.push(`双快照告警：${doubleSnapshotFailReason}`);
        if (exec.error) postWarnings.push(exec.error);
        const warningText = postWarnings.length > 0 ? postWarnings.join("；") : undefined;

        dispatchedWeavers++;
        capturedWaybills += exec.capturedTrackingNos.length;
        const trackingCopy = [...exec.capturedTrackingNos];
        details.push({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          outcome: "submitted",
          trackingNos: trackingCopy,
          ...(warningText ? { reason: warningText } : {}),
        });
        // S-08: Immediately flush waybills & advance WAL checkpoint to `submitted` for this weaver
        await opts.onAfterWeaverSubmitted?.({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          targetOrderIds,
          trackingNos: trackingCopy,
          ...(exec.capturedWaybills && exec.capturedWaybills.length > 0 ? { capturedWaybills: exec.capturedWaybills } : {}),
          ...(warningText ? { warning: warningText } : {}),
        });
        if (shouldAbort?.()) break;
        continue;
      }

      if (!gate1.allGreen) {
        const esc = decideDispatchRecovery({
          report: gate1,
          weaverAlias: group.doudianAddressAlias,
          primaryCarrier: opts.primaryCarrier,
          fallbackCarrier: opts.fallbackCarrier,
          maxFreightFen,
          l1MinConfidence: opts.l1MinConfidence ?? 0.95,
        });
        blockedExceptions++;
        details.push({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          outcome: "blocked",
          reason: esc.route === "escalate_l3" ? `${esc.title}：${esc.detail}` : "未通过 5 重数学硬锁",
        });
        if (esc.route === "escalate_l3" && esc.pauseWave) break;
        continue;
      }

      if (doubleSnapshotFailReason) {
        blockedExceptions++;
        details.push({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          outcome: "blocked",
          reason: doubleSnapshotFailReason,
        });
        continue;
      }

      if (exec.ambiguous || (!exec.ok && exec.error)) {
        blockedExceptions++;
        details.push({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          outcome: "blocked",
          reason: exec.error ?? "下单结果未确认，已 Fail-Closed 暂停本波防重发",
        });
        break;
      }

      if (effectiveMode === "assist_fill") {
        details.push({ weaverId: group.weaverId, weaverNo: group.weaverNo, outcome: "assist_filled" });
        continue;
      }
      if (effectiveMode === "confirm_once") {
        awaitingConfirmWeaverId = group.weaverId;
        details.push({ weaverId: group.weaverId, weaverNo: group.weaverNo, outcome: "awaiting_confirm" });
        break;
      }
    }
  } catch (err) {
    hasLoopError = true;
    throw err;
  } finally {
    if (opts.onWaveFinally) {
      try {
        await opts.onWaveFinally();
      } catch (finErr) {
        if (!hasLoopError) {
          throw finErr;
        }
      }
    }
  }

  return {
    driver: "ego_cdp",
    dispatchedWeavers,
    capturedWaybills,
    blockedExceptions,
    ...(awaitingConfirmWeaverId ? { awaitingConfirmWeaverId } : {}),
    details,
  };
}

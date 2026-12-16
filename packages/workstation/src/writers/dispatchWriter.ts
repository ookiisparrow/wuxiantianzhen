import {
  classifyWorkstationFault,
  decideDispatchRecovery,
  normalizeCarrierCode,
  type DispatchWaveOptions,
  type DispatchWaveResult,
  type DoudianDispatchGroupItem,
  type FourGateAssertionReport,
  type SafeModelRecoveryProposal,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import { assertBrowserLockToken, type BrowserLockToken } from "../browserSession.ts";
import {
  buildParentOrderIdByTarget,
  evaluateDispatchSnapshots,
  filterDispatchGroups,
  isUrgentDispatchGroup,
  parseGroupOrderIds,
} from "../domainHelpers.ts";
import { toDispatchExecutionOutcome } from "../ego/bookingOutcome.ts";
import { AbortedBeforeSubmitError, type EgoBrowserTransport } from "../egoDriver.ts";
import { errMsg } from "../fsUtils.ts";
import { outcomeFromPostSubmitError } from "../outcome.ts";
import { formatDoudianRiskError } from "../rules/doudianRiskRules.ts";

export { isUrgentDispatchGroup };

function detectDispatchRiskError(
  execError?: string,
  doubleSnapshotFailReason?: string,
  firstAlerts?: readonly string[],
  secondAlerts?: readonly string[],
  execFlags?: { authRedirected?: boolean; captchaDetected?: boolean },
): string | null {
  for (const raw of [execError, doubleSnapshotFailReason, ...(firstAlerts ?? []), ...(secondAlerts ?? [])]) {
    const riskErr = formatDoudianRiskError(raw);
    if (riskErr) return riskErr;
  }
  if (execFlags?.authRedirected) return formatDoudianRiskError(execError) ?? `AUTH_EXPIRED: ${execError || "抖店登录已失效"}`;
  if (execFlags?.captchaDetected) return formatDoudianRiskError(execError) ?? `CAPTCHA_REQUIRED: ${execError || "触发抖店安全验证"}`;
  return null;
}

export interface WorkstationDispatchWaveOptions extends DispatchWaveOptions {
  urgentOnly?: boolean; weaverIds?: string[]; reconcileBeforeDispatch?: boolean;
  shouldAbort?: () => boolean; interWeaverDelayMs?: number; dryRunReset?: boolean;
  humanConfirmed?: boolean; maxConsecutiveFailures?: number;
  lockToken?: BrowserLockToken;
}

export interface WeaverSubmitHookInfo {
  weaverId: string; weaverNo: string; targetOrderIds: string[]; mode: "assist_fill" | "confirm_once" | "full_auto";
  parentOrderIdByTarget?: Record<string, string>;
}

export interface DispatchWriterOptions {
  transport: EgoBrowserTransport; locators: DoudianLocatorsConfig;
  lockToken: BrowserLockToken;
  groups: readonly DoudianDispatchGroupItem[]; liveRefundedOrderIds: readonly string[];
  primaryCarrier: string; fallbackCarrier: string; maxFreightFen: number;
  l1MinConfidence?: number; nowFn?: () => number; interWeaverDelayMs?: number; shouldAbort?: () => boolean;
  proposeL1Recovery?: (ctx: { report: FourGateAssertionReport; weaverAlias: string }) => SafeModelRecoveryProposal | null;
  onBeforeWeaverSubmit?: (info: WeaverSubmitHookInfo) => Promise<void> | void;
  onWeaverNotSubmitted?: (info: WeaverSubmitHookInfo) => Promise<void> | void;
  onBeforeSubmitClick?: (info: WeaverSubmitHookInfo) => Promise<void> | void;
  onAfterWeaverSubmitted?: (info: {
    weaverId: string; weaverNo: string; targetOrderIds: string[]; trackingNos: string[];
    selectedCarrierCode?: string;
    parentOrderIdByTarget?: Record<string, string>;
    capturedWaybills?: Array<{ externalOrderId: string; trackingNo: string; carrierCode?: string }>;
    failedOrderIds?: string[]; warning?: string;
  }) => Promise<void> | void;
  onWaveFinally?: () => Promise<void>;
}

export async function runDispatchWaveWriter(
  opts: DispatchWriterOptions,
  waveOpts: WorkstationDispatchWaveOptions = {},
): Promise<DispatchWaveResult> {
  assertBrowserLockToken(opts.lockToken, "runDispatchWaveWriter");
  const mode = waveOpts.mode ?? "confirm_once";
  const maxFreightFen = waveOpts.overrideMaxFreightFen ?? opts.maxFreightFen;
  const shouldAbort = waveOpts.shouldAbort ?? opts.shouldAbort;
  const interWeaverDelayMs = Math.max(0, waveOpts.interWeaverDelayMs ?? opts.interWeaverDelayMs ?? 800);
  const maxConsecutiveFailures = Math.max(1, Math.floor(waveOpts.maxConsecutiveFailures ?? 2));
  const filteredGroups = filterDispatchGroups(opts.groups, waveOpts, opts.nowFn ? opts.nowFn() : Date.now());

  let dispatchedWeavers = 0, capturedWaybills = 0, blockedExceptions = 0, onlinePostAttempts = 0;
  let consecutiveNonRiskFailures = 0;
  let haltedEarly = false;
  const awaitingConfirmWeaverIds: string[] = [];
  const details: NonNullable<DispatchWaveResult["details"]> = [];
  const pipelinedSubmit = Boolean(opts.transport.supportsPipelinedSubmitHook);

  let hasLoopError = false;
  try {
    for (const group of filteredGroups) {
      if (shouldAbort?.()) { haltedEarly = true; break; }
      const pushDetail = (
        outcome: NonNullable<DispatchWaveResult["details"]>[number]["outcome"],
        extra?: { reason?: string; trackingNos?: string[]; failedOrderIds?: string[]; suggestedFreightFen?: number; blockKind?: string },
      ) => {
        details.push({ weaverId: group.weaverId, weaverNo: group.weaverNo, outcome, ...extra });
      };
      const block = (
        reason: string,
        extra?: { failedOrderIds?: string[]; suggestedFreightFen?: number; blockKind?: string },
      ) => {
        blockedExceptions++;
        pushDetail("blocked", { reason, ...extra });
      };

      if (group.blockedReason) {
        block(group.blockedReason === "dirty_addr_changed" ? "织女改址待同步，已熔断" : "织女地址尚未同步到抖店");
        continue;
      }
      const rawTargetOrderIds = parseGroupOrderIds(group);
      if (rawTargetOrderIds.length === 0) { pushDetail("skipped", { reason: "无待约取件订单" }); continue; }

      const rawTargetSet = new Set(rawTargetOrderIds);
      const allUnscheduledPkgs = (group.packages ?? []).filter((p) => (p.externalOrderIds ?? []).some((id) => rawTargetSet.has(String(id).trim())));
      let targetOrderIds = rawTargetOrderIds;
      let effectiveMode = waveOpts.dryRunReset
        ? "assist_fill"
        : (mode === "full_auto" && group.riskLevel === "collision_high_risk" && !waveOpts.humanConfirmed ? "confirm_once" : mode);
      if (!waveOpts.dryRunReset && mode === "full_auto" && group.riskLevel === "collision_high_risk" && !waveOpts.humanConfirmed && allUnscheduledPkgs.length > 0) {
        const citySkuSets = new Map<string, Set<string>>();
        for (const p of allUnscheduledPkgs) {
          const cityKey = String(p.buyerCity ?? "").trim();
          const skuKey = String(p.skuSummary ?? "").trim();
          if (!cityKey) continue;
          const set = citySkuSets.get(cityKey) ?? new Set<string>();
          set.add(skuKey);
          citySkuSets.set(cityKey, set);
        }
        const collidingOrderIds: string[] = [];
        const cleanOrderIds: string[] = [];
        for (const p of allUnscheduledPkgs) {
          const cityKey = String(p.buyerCity ?? "").trim();
          const isColliding = cityKey && (citySkuSets.get(cityKey)?.size ?? 0) > 1;
          for (const oid of p.externalOrderIds ?? []) {
            const clean = String(oid).trim();
            if (!clean || !rawTargetSet.has(clean)) continue;
            if (isColliding) collidingOrderIds.push(clean);
            else cleanOrderIds.push(clean);
          }
        }
        if (cleanOrderIds.length > 0 && collidingOrderIds.length > 0) {
          targetOrderIds = [...new Set(cleanOrderIds)];
          effectiveMode = "full_auto";
          awaitingConfirmWeaverIds.push(group.weaverId);
          pushDetail("awaiting_confirm", {
            reason: `同城异款撞单高危包裹已隔离待人工确认（${collidingOrderIds.slice(0, 4).join("、")}），其余 ${targetOrderIds.length} 笔无冲突订单继续自动发件`,
            failedOrderIds: collidingOrderIds,
          });
        }
      }
      const targetOrderSet = new Set(targetOrderIds);
      const unscheduledPkgs = (group.packages ?? []).filter((p) => (p.externalOrderIds ?? []).some((id) => targetOrderSet.has(String(id).trim())));
      const groupExcludedCarriers = [...new Set((unscheduledPkgs.length > 0 ? unscheduledPkgs : (group.packages ?? [])).flatMap((p) => p.excludedCarriers ?? []))];
      const parentOrderIdByTarget = buildParentOrderIdByTarget(group);
      const hasParentOrderMap = Object.keys(parentOrderIdByTarget).length > 0;
      const submitHookInfo: WeaverSubmitHookInfo = {
        weaverId: group.weaverId, weaverNo: group.weaverNo, targetOrderIds, mode: effectiveMode,
        ...(hasParentOrderMap ? { parentOrderIdByTarget } : {}),
      };

      const shouldReusePage = onlinePostAttempts > 0;
      if (shouldReusePage && interWeaverDelayMs > 0) {
        await new Promise((r) => setTimeout(r, interWeaverDelayMs));
        if (shouldAbort?.()) { haltedEarly = true; break; }
      }

      let beforeSubmitCalled = false;
      if (effectiveMode === "full_auto" && !pipelinedSubmit) {
        if (shouldAbort?.()) { haltedEarly = true; break; }
        await opts.onBeforeWeaverSubmit?.(submitHookInfo);
        beforeSubmitCalled = true;
      }
      onlinePostAttempts++;

      const runGroupExec = (execPrimaryCarrier: string, reusePage: boolean) =>
        opts.transport.executeOnlinePostGroup({
          input: {
            weaverId: group.weaverId, weaverNo: group.weaverNo, doudianAddressAlias: group.doudianAddressAlias,
            targetOrderIds,
            ...(hasParentOrderMap ? { parentOrderIdByTarget } : {}),
            ...(group.expectedSenderAddress ? { expectedSenderAddress: group.expectedSenderAddress } : {}),
            primaryCarrier: execPrimaryCarrier, fallbackCarrier: opts.fallbackCarrier,
            blockedCarriers: group.blockedCarriers,
            ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
            preferJdUrgentRelay: group.preferJdUrgentRelay, maxFreightFen,
            knownRefundedOrderIds: [...opts.liveRefundedOrderIds], mode: effectiveMode,
            ...(waveOpts.dryRunReset ? { dryRunReset: true } : {}),
            reuseCurrentPage: reusePage,
          },
          locators: opts.locators.writers.onlinePost,
          lockToken: opts.lockToken,
          ...(shouldAbort ? { shouldAbort } : {}),
          ...(effectiveMode === "full_auto" && pipelinedSubmit
            ? {
                beforeSubmitClick: async () => {
                  if (shouldAbort?.()) throw new AbortedBeforeSubmitError();
                  await opts.onBeforeSubmitClick?.(submitHookInfo);
                  if (shouldAbort?.()) throw new AbortedBeforeSubmitError();
                  await opts.onBeforeWeaverSubmit?.(submitHookInfo);
                  beforeSubmitCalled = true;
                },
              }
            : {}),
        });
      let exec: Awaited<ReturnType<EgoBrowserTransport["executeOnlinePostGroup"]>>;
      try {
        exec = await runGroupExec(opts.primaryCarrier, shouldReusePage);
      } catch (err) {
        if (err instanceof AbortedBeforeSubmitError) {
          if (beforeSubmitCalled) await opts.onWeaverNotSubmitted?.(submitHookInfo);
          haltedEarly = true;
          break;
        }
        const msg = errMsg(err);
        if (/LIVE_DOUDIAN_WRITE_BLOCKED/.test(msg) || Boolean(detectDispatchRiskError(msg))) {
          throw err;
        }
        const faultCode = classifyWorkstationFault(err).code;
        const isPhase3OrPostBooking = /Phase\s*3|after\s+booking/i.test(msg);
        const isUncertainPostSubmit =
          isPhase3OrPostBooking
          || (beforeSubmitCalled && (
            faultCode === "CDP_EVAL_TIMEOUT"
            || faultCode === "CDP_BROWSER_DISCONNECTED"
            || /CDP_EVAL_TIMEOUT|CDP_BROWSER_DISCONNECTED/i.test(msg)
          ));
        if (!isUncertainPostSubmit) {
          throw err;
        }
        const out = outcomeFromPostSubmitError(err);
        block(`下单结果未确认（${out.reason}），已按不确定态 Fail-Closed 暂停本波防重发`);
        haltedEarly = true;
        break;
      }

      const { gate1, doubleSnapshotFailReason } = evaluateDispatchSnapshots({
        targetOrderIds, group, primaryCarrier: opts.primaryCarrier, fallbackCarrier: opts.fallbackCarrier,
        maxFreightFen, liveRefundedOrderIds: opts.liveRefundedOrderIds, excludedCarriers: groupExcludedCarriers,
        ...(hasParentOrderMap ? { parentOrderIdByTarget } : {}),
        firstSnapshot: exec.firstSnapshot, secondSnapshot: exec.secondSnapshot,
      });

      if (exec.submitted) {
        consecutiveNonRiskFailures = 0;
        const firstFail = gate1.allGreen ? undefined : gate1.gates.find((g) => !g.passed);
        const warningText = [
          !gate1.allGreen ? `发后校验告警：${firstFail ? `${firstFail.label}（${firstFail.detail}）` : "快照告警"}` : "",
          doubleSnapshotFailReason ? `双快照告警：${doubleSnapshotFailReason}` : "",
          exec.error ?? "",
        ].filter(Boolean).join("；") || undefined;

        dispatchedWeavers++;
        capturedWaybills += exec.capturedTrackingNos.length;
        const trackingCopy = [...exec.capturedTrackingNos];
        pushDetail("submitted", { trackingNos: trackingCopy, ...(warningText ? { reason: warningText } : {}) });
        if (!exec.ok) {
          block(exec.error || "部分下单失败", {
            ...(exec.failedOrderIds?.length ? { failedOrderIds: [...exec.failedOrderIds] } : {}),
            blockKind: "partial_dispatch_failed",
          });
        }
        const selectedCarrierCode = normalizeCarrierCode(exec.secondSnapshot?.selectedCarrierText || exec.firstSnapshot?.selectedCarrierText);
        await opts.onAfterWeaverSubmitted?.({
          weaverId: group.weaverId, weaverNo: group.weaverNo, targetOrderIds, trackingNos: trackingCopy,
          ...(selectedCarrierCode ? { selectedCarrierCode } : {}),
          ...(hasParentOrderMap ? { parentOrderIdByTarget } : {}),
          ...(exec.capturedWaybills?.length ? { capturedWaybills: exec.capturedWaybills } : {}),
          ...(exec.failedOrderIds?.length ? { failedOrderIds: [...exec.failedOrderIds] } : {}),
          ...(warningText ? { warning: warningText } : {}),
        });
        const postSubmitRiskErr = detectDispatchRiskError(
          exec.error,
          doubleSnapshotFailReason,
          exec.firstSnapshot?.blockingAlerts,
          exec.secondSnapshot?.blockingAlerts,
          { authRedirected: exec.authRedirected, captchaDetected: exec.captchaDetected },
        );
        if (postSubmitRiskErr) throw new Error(postSubmitRiskErr);
        if (shouldAbort?.()) { haltedEarly = true; break; }
        continue;
      }

      const execOutcome = toDispatchExecutionOutcome(exec);
      const isAmbiguous = Boolean(exec.ambiguous) || execOutcome.status === "unknown";
      const pipelinedSubmitReached = pipelinedSubmit && beforeSubmitCalled;
      if (beforeSubmitCalled && !isAmbiguous) {
        await opts.onWeaverNotSubmitted?.(submitHookInfo);
        beforeSubmitCalled = false;
      }

      const riskErr = detectDispatchRiskError(
        exec.error,
        doubleSnapshotFailReason,
        exec.firstSnapshot?.blockingAlerts,
        exec.secondSnapshot?.blockingAlerts,
        { authRedirected: exec.authRedirected, captchaDetected: exec.captchaDetected },
      );
      if (riskErr) throw new Error(riskErr);
      if (exec.ok && !isAmbiguous && shouldAbort?.()) { haltedEarly = true; break; }

      if (!gate1.allGreen) {
        const esc = decideDispatchRecovery({
          report: gate1, weaverAlias: group.doudianAddressAlias, primaryCarrier: opts.primaryCarrier,
          fallbackCarrier: opts.fallbackCarrier, maxFreightFen, l1MinConfidence: opts.l1MinConfidence ?? 0.95,
          modelProposal: opts.proposeL1Recovery?.({ report: gate1, weaverAlias: group.doudianAddressAlias }) ?? null,
        });
        if (esc.route === "retry_after_l0_action" && !pipelinedSubmitReached && !isAmbiguous && !waveOpts.dryRunReset && !shouldAbort?.()) {
          const retryCarrier = esc.action === "switch_carrier" ? esc.value : opts.primaryCarrier;
          if (effectiveMode === "full_auto" && !pipelinedSubmit) {
            await opts.onBeforeWeaverSubmit?.(submitHookInfo);
            beforeSubmitCalled = true;
          }
          const retryExec = await runGroupExec(retryCarrier, false);
          if (retryExec.submitted) {
            consecutiveNonRiskFailures = 0;
            dispatchedWeavers++;
            capturedWaybills += retryExec.capturedTrackingNos.length;
            pushDetail("submitted", { trackingNos: [...retryExec.capturedTrackingNos] });
            const retryCarrierCode = normalizeCarrierCode(retryExec.secondSnapshot?.selectedCarrierText || retryExec.firstSnapshot?.selectedCarrierText);
            await opts.onAfterWeaverSubmitted?.({
              weaverId: group.weaverId, weaverNo: group.weaverNo, targetOrderIds, trackingNos: [...retryExec.capturedTrackingNos],
              ...(retryCarrierCode ? { selectedCarrierCode: retryCarrierCode } : {}),
              ...(hasParentOrderMap ? { parentOrderIdByTarget } : {}),
              ...(retryExec.capturedWaybills?.length ? { capturedWaybills: retryExec.capturedWaybills } : {}),
            });
            continue;
          }
          if (beforeSubmitCalled && !retryExec.ambiguous) {
            await opts.onWeaverNotSubmitted?.(submitHookInfo);
            beforeSubmitCalled = false;
          }
        }
        const isNonSystemicSingleGroupBlock =
          esc.route === "escalate_l3" && (esc.kind === "refund_blocked" || esc.kind === "freight_over_limit");
        if (!isNonSystemicSingleGroupBlock) consecutiveNonRiskFailures++;
        block(
          esc.route === "escalate_l3" ? `${esc.title}：${esc.detail}` : "未通过 5 重数学硬锁",
          esc.route === "escalate_l3"
            ? {
                blockKind: esc.kind,
                ...(esc.suggestedFreightFen !== undefined ? { suggestedFreightFen: esc.suggestedFreightFen } : {}),
              }
            : undefined,
        );
        if (!isNonSystemicSingleGroupBlock && ((esc.route === "escalate_l3" && esc.pauseWave) || consecutiveNonRiskFailures >= maxConsecutiveFailures)) { haltedEarly = true; break; }
        continue;
      }
      if (doubleSnapshotFailReason) {
        consecutiveNonRiskFailures++;
        block(doubleSnapshotFailReason);
        if (consecutiveNonRiskFailures >= maxConsecutiveFailures) { haltedEarly = true; break; }
        continue;
      }
      if (isAmbiguous) {
        block(exec.error ?? (execOutcome.status === "unknown" ? execOutcome.reason : "下单结果未确认，已 Fail-Closed 暂停本波防重发"));
        haltedEarly = true;
        break;
      }
      if (!exec.ok && exec.error) {
        consecutiveNonRiskFailures++;
        block(exec.error, exec.failedOrderIds?.length ? { failedOrderIds: [...exec.failedOrderIds] } : undefined);
        if (consecutiveNonRiskFailures >= maxConsecutiveFailures) { haltedEarly = true; break; }
        continue;
      }
      if (effectiveMode === "assist_fill") {
        consecutiveNonRiskFailures = 0;
        pushDetail("assist_filled");
        break;
      }
      if (effectiveMode === "confirm_once") {
        consecutiveNonRiskFailures = 0;
        awaitingConfirmWeaverIds.push(group.weaverId);
        pushDetail("awaiting_confirm");
        continue;
      }
      consecutiveNonRiskFailures++;
      block(exec.error || "全自动模式 5 锁已通过但未确认提交下单，已按 Fail-Closed 拦截");
      if (consecutiveNonRiskFailures >= maxConsecutiveFailures) { haltedEarly = true; break; }
    }
  } catch (err) {
    hasLoopError = true;
    throw err;
  } finally {
    if (opts.onWaveFinally) {
      try { await opts.onWaveFinally(); } catch (finErr) { if (!hasLoopError) throw finErr; }
    }
  }

  const awaitingConfirmWeaverId = awaitingConfirmWeaverIds[0];
  return {
    driver: "ego_cdp", dispatchedWeavers, capturedWaybills, blockedExceptions,
    ...(awaitingConfirmWeaverId ? { awaitingConfirmWeaverId } : {}),
    ...(awaitingConfirmWeaverIds.length > 0 ? { awaitingConfirmWeaverIds } : {}),
    ...(haltedEarly ? { haltedEarly: true } : {}),
    details,
  };
}

import {
  decideDispatchRecovery,
  type DispatchWaveOptions,
  type DispatchWaveResult,
  type DoudianDispatchGroupItem,
} from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import {
  evaluateDispatchSnapshots,
  filterDispatchGroups,
  isUrgentDispatchGroup,
  parseGroupOrderIds,
} from "../domainHelpers.ts";
import { AbortedBeforeSubmitError, type EgoBrowserTransport } from "../egoDriver.ts";

export { isUrgentDispatchGroup };

const AUTH_SIGNAL_RE = /AUTH_EXPIRED|登录已失效|登录失效|登录已过期|重新扫码登录/i;
const CAPTCHA_SIGNAL_RE = /CAPTCHA_REQUIRED|CAPTCHA|滑块|安全验证|人机验证|请完成验证|bdturing|verify_center|\b400012\b|\bHTTP[_ ]?429\b|\bHTTP[_ ]?403\b/i;

function detectDispatchRiskError(
  execError?: string,
  doubleSnapshotFailReason?: string,
  firstAlerts?: readonly string[],
  secondAlerts?: readonly string[],
): string | null {
  for (const raw of [execError, doubleSnapshotFailReason, ...(firstAlerts ?? []), ...(secondAlerts ?? [])]) {
    const text = String(raw ?? "").trim();
    if (!text) continue;
    if (AUTH_SIGNAL_RE.test(text)) return /AUTH_EXPIRED/i.test(text) ? text : `AUTH_EXPIRED: ${text}`;
    if (CAPTCHA_SIGNAL_RE.test(text)) return /CAPTCHA_REQUIRED/i.test(text) ? text : `CAPTCHA_REQUIRED: ${text}`;
  }
  return null;
}

export interface WorkstationDispatchWaveOptions extends DispatchWaveOptions {
  urgentOnly?: boolean; weaverIds?: string[]; reconcileBeforeDispatch?: boolean;
  shouldAbort?: () => boolean; interWeaverDelayMs?: number; dryRunReset?: boolean;
  humanConfirmed?: boolean;
}

export interface WeaverSubmitHookInfo {
  weaverId: string; weaverNo: string; targetOrderIds: string[]; mode: "assist_fill" | "confirm_once" | "full_auto";
}

export interface DispatchWriterOptions {
  transport: EgoBrowserTransport; locators: DoudianLocatorsConfig;
  groups: readonly DoudianDispatchGroupItem[]; liveRefundedOrderIds: readonly string[];
  primaryCarrier: string; fallbackCarrier: string; maxFreightFen: number;
  l1MinConfidence?: number; nowFn?: () => number; interWeaverDelayMs?: number; shouldAbort?: () => boolean;
  onBeforeWeaverSubmit?: (info: WeaverSubmitHookInfo) => Promise<void> | void;
  onBeforeSubmitClick?: (info: WeaverSubmitHookInfo) => Promise<void> | void;
  onAfterWeaverSubmitted?: (info: {
    weaverId: string; weaverNo: string; targetOrderIds: string[]; trackingNos: string[];
    capturedWaybills?: Array<{ externalOrderId: string; trackingNo: string }>; warning?: string;
  }) => Promise<void> | void;
  onWaveFinally?: () => Promise<void>;
}

export async function runDispatchWaveWriter(
  opts: DispatchWriterOptions,
  waveOpts: WorkstationDispatchWaveOptions = {},
): Promise<DispatchWaveResult> {
  const mode = waveOpts.mode ?? "confirm_once";
  const maxFreightFen = waveOpts.overrideMaxFreightFen ?? opts.maxFreightFen;
  const shouldAbort = waveOpts.shouldAbort ?? opts.shouldAbort;
  const interWeaverDelayMs = Math.max(0, waveOpts.interWeaverDelayMs ?? opts.interWeaverDelayMs ?? 800);
  const filteredGroups = filterDispatchGroups(opts.groups, waveOpts, opts.nowFn ? opts.nowFn() : Date.now());

  let dispatchedWeavers = 0, capturedWaybills = 0, blockedExceptions = 0, onlinePostAttempts = 0;
  let awaitingConfirmWeaverId: string | undefined;
  const details: NonNullable<DispatchWaveResult["details"]> = [];
  const pipelinedSubmit = Boolean(opts.transport.supportsPipelinedSubmitHook);

  let hasLoopError = false;
  try {
    for (const group of filteredGroups) {
      if (shouldAbort?.()) break;
      const pushDetail = (outcome: NonNullable<DispatchWaveResult["details"]>[number]["outcome"], extra?: { reason?: string; trackingNos?: string[] }) => {
        details.push({ weaverId: group.weaverId, weaverNo: group.weaverNo, outcome, ...extra });
      };
      const block = (reason: string) => { blockedExceptions++; pushDetail("blocked", { reason }); };

      if (group.blockedReason) {
        block(group.blockedReason === "dirty_addr_changed" ? "织女改址待同步，已熔断" : "织女地址尚未同步到抖店");
        continue;
      }
      const targetOrderIds = parseGroupOrderIds(group);
      if (targetOrderIds.length === 0) { pushDetail("skipped", { reason: "无待约取件订单" }); continue; }

      const effectiveMode = waveOpts.dryRunReset
        ? "assist_fill"
        : (mode === "full_auto" && group.riskLevel === "collision_high_risk" ? "confirm_once" : mode);
      const groupExcludedCarriers = [...new Set((group.packages ?? []).flatMap((p) => p.excludedCarriers ?? []))];
      const submitHookInfo: WeaverSubmitHookInfo = { weaverId: group.weaverId, weaverNo: group.weaverNo, targetOrderIds, mode: effectiveMode };

      if (effectiveMode === "full_auto" && !pipelinedSubmit) await opts.onBeforeWeaverSubmit?.(submitHookInfo);
      const shouldReusePage = onlinePostAttempts > 0;
      if (shouldReusePage && interWeaverDelayMs > 0) {
        await new Promise((r) => setTimeout(r, interWeaverDelayMs));
        if (shouldAbort?.()) break;
      }
      onlinePostAttempts++;

      let exec: Awaited<ReturnType<EgoBrowserTransport["executeOnlinePostGroup"]>>;
      try {
        exec = await opts.transport.executeOnlinePostGroup({
          input: {
            weaverId: group.weaverId, weaverNo: group.weaverNo, doudianAddressAlias: group.doudianAddressAlias,
            targetOrderIds, primaryCarrier: opts.primaryCarrier, fallbackCarrier: opts.fallbackCarrier,
            blockedCarriers: group.blockedCarriers,
            ...(groupExcludedCarriers.length > 0 ? { excludedCarriers: groupExcludedCarriers } : {}),
            preferJdUrgentRelay: group.preferJdUrgentRelay, maxFreightFen,
            knownRefundedOrderIds: [...opts.liveRefundedOrderIds], mode: effectiveMode,
            ...(waveOpts.dryRunReset ? { dryRunReset: true } : {}),
            reuseCurrentPage: shouldReusePage,
          },
          locators: opts.locators.writers.onlinePost,
          ...(shouldAbort ? { shouldAbort } : {}),
          ...(effectiveMode === "full_auto" && pipelinedSubmit
            ? {
                beforeSubmitClick: async () => {
                  if (shouldAbort?.()) throw new AbortedBeforeSubmitError();
                  await opts.onBeforeSubmitClick?.(submitHookInfo);
                  if (shouldAbort?.()) throw new AbortedBeforeSubmitError();
                  await opts.onBeforeWeaverSubmit?.(submitHookInfo);
                },
              }
            : {}),
        });
      } catch (err) {
        if (err instanceof AbortedBeforeSubmitError) break;
        throw err;
      }

      const { gate1, doubleSnapshotFailReason } = evaluateDispatchSnapshots({
        targetOrderIds, group, primaryCarrier: opts.primaryCarrier, fallbackCarrier: opts.fallbackCarrier,
        maxFreightFen, liveRefundedOrderIds: opts.liveRefundedOrderIds, excludedCarriers: groupExcludedCarriers,
        firstSnapshot: exec.firstSnapshot, secondSnapshot: exec.secondSnapshot,
      });

      if (exec.submitted) {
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
        await opts.onAfterWeaverSubmitted?.({
          weaverId: group.weaverId, weaverNo: group.weaverNo, targetOrderIds, trackingNos: trackingCopy,
          ...(exec.capturedWaybills?.length ? { capturedWaybills: exec.capturedWaybills } : {}),
          ...(warningText ? { warning: warningText } : {}),
        });
        const postSubmitRiskErr = detectDispatchRiskError(
          exec.error,
          doubleSnapshotFailReason,
          exec.firstSnapshot?.blockingAlerts,
          exec.secondSnapshot?.blockingAlerts,
        );
        if (postSubmitRiskErr) throw new Error(postSubmitRiskErr);
        if (shouldAbort?.()) break;
        continue;
      }

      const riskErr = detectDispatchRiskError(
        exec.error,
        doubleSnapshotFailReason,
        exec.firstSnapshot?.blockingAlerts,
        exec.secondSnapshot?.blockingAlerts,
      );
      if (riskErr) throw new Error(riskErr);
      if (exec.ok && !exec.ambiguous && shouldAbort?.()) break;

      if (!gate1.allGreen) {
        const esc = decideDispatchRecovery({
          report: gate1, weaverAlias: group.doudianAddressAlias, primaryCarrier: opts.primaryCarrier,
          fallbackCarrier: opts.fallbackCarrier, maxFreightFen, l1MinConfidence: opts.l1MinConfidence ?? 0.95,
        });
        block(esc.route === "escalate_l3" ? `${esc.title}：${esc.detail}` : "未通过 5 重数学硬锁");
        if (esc.route === "escalate_l3" && esc.pauseWave) break;
        continue;
      }
      if (doubleSnapshotFailReason) { block(doubleSnapshotFailReason); continue; }
      if (exec.ambiguous || (!exec.ok && exec.error)) {
        block(exec.error ?? "下单结果未确认，已 Fail-Closed 暂停本波防重发");
        break;
      }
      if (effectiveMode === "assist_fill") pushDetail("assist_filled");
      else if (effectiveMode === "confirm_once") { awaitingConfirmWeaverId = group.weaverId; pushDetail("awaiting_confirm"); break; }
    }
  } catch (err) {
    hasLoopError = true;
    throw err;
  } finally {
    if (opts.onWaveFinally) {
      try { await opts.onWaveFinally(); } catch (finErr) { if (!hasLoopError) throw finErr; }
    }
  }

  return {
    driver: "ego_cdp", dispatchedWeavers, capturedWaybills, blockedExceptions,
    ...(awaitingConfirmWeaverId ? { awaitingConfirmWeaverId } : {}), details,
  };
}

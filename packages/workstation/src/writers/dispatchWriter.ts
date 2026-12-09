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

export interface DispatchWriterOptions {
  transport: EgoBrowserTransport;
  locators: DoudianLocatorsConfig;
  groups: readonly DoudianDispatchGroupItem[];
  liveRefundedOrderIds: readonly string[];
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  l1MinConfidence?: number;
}

/**
 * 5 重数学硬锁 + 500ms 双快照一致发件执行器：
 * 100% 复用 `evaluateFourDispatchGates` 与 `validateDoubleSnapshotEqual`，
 * 发前现扫 `/after_sale/pc/list` 退单集合，发现退货/退款、重复地址、超运费或同城异款高危一律 Fail-Closed 拦停。
 */
export async function runDispatchWaveWriter(
  opts: DispatchWriterOptions,
  waveOpts: DispatchWaveOptions = {},
): Promise<DispatchWaveResult> {
  const mode = waveOpts.mode ?? "confirm_once";
  const maxFreightFen = waveOpts.overrideMaxFreightFen ?? opts.maxFreightFen;
  const filteredGroups = waveOpts.singleWeaverId
    ? opts.groups.filter((g) => g.weaverId === waveOpts.singleWeaverId)
    : [...opts.groups];

  let dispatchedWeavers = 0;
  let capturedWaybills = 0;
  let blockedExceptions = 0;
  let awaitingConfirmWeaverId: string | undefined;
  const details: NonNullable<DispatchWaveResult["details"]> = [];

  for (const group of filteredGroups) {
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
      },
      locators: opts.locators.writers.onlinePost,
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

    if (exec.secondSnapshot) {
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
      if (!dbl.valid) {
        blockedExceptions++;
        details.push({
          weaverId: group.weaverId,
          weaverNo: group.weaverNo,
          outcome: "blocked",
          reason: dbl.reason,
        });
        continue;
      }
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
    if (effectiveMode === "confirm_once" && !exec.submitted) {
      awaitingConfirmWeaverId = group.weaverId;
      details.push({ weaverId: group.weaverId, weaverNo: group.weaverNo, outcome: "awaiting_confirm" });
      break;
    }

    if (exec.submitted) {
      dispatchedWeavers++;
      capturedWaybills += exec.capturedTrackingNos.length;
      details.push({
        weaverId: group.weaverId,
        weaverNo: group.weaverNo,
        outcome: "submitted",
        trackingNos: exec.capturedTrackingNos,
      });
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

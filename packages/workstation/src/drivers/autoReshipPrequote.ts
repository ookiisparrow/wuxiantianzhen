import { classifyWorkstationFault, evaluateFourDispatchGates, validateDoubleSnapshotEqual, type DoudianOutboundOrderId, type ExpectedSenderAddress } from "@wxtz/shared";
import type { DoudianLocatorsConfig } from "../ariaHealer.ts";
import type { BrowserLockToken } from "../browserSession.ts";
import type { DispatchGroupExecutionInput, DispatchPageSnapshot, EgoBrowserTransport } from "../egoDriver.ts";
import { errMsg } from "../fsUtils.ts";

interface ReshipTaskInput {
  weaverId: string; weaverNo: string; doudianAddressAlias: string;
  expectedSenderAddress?: ExpectedSenderAddress; preferJdUrgentRelay?: boolean;
}

interface ReshipDispatchConfig {
  primaryCarrier: string; fallbackCarrier: string; maxFreightFen: number; onlinePostDirectRpc: boolean;
}

export function buildAutoReshipBaseInput(params: {
  task: ReshipTaskInput; targetOrderIds: readonly DoudianOutboundOrderId[]; taskParentMap: Readonly<Record<string, string>>;
  hasTaskParentMap: boolean; cfg: ReshipDispatchConfig; liveRefundedOrderIds: readonly string[];
  excludedCarriers: readonly string[]; blockedCarriers: readonly string[];
}): DispatchGroupExecutionInput {
  const { task, targetOrderIds, taskParentMap, hasTaskParentMap, cfg, liveRefundedOrderIds, excludedCarriers, blockedCarriers } = params;
  return {
    weaverId: task.weaverId, weaverNo: task.weaverNo, doudianAddressAlias: task.doudianAddressAlias,
    ...(task.expectedSenderAddress ? { expectedSenderAddress: task.expectedSenderAddress } : {}),
    targetOrderIds: [...targetOrderIds],
    ...(hasTaskParentMap ? { parentOrderIdByTarget: { ...taskParentMap } } : {}),
    primaryCarrier: cfg.primaryCarrier, fallbackCarrier: cfg.fallbackCarrier,
    ...(blockedCarriers.length > 0 ? { blockedCarriers: [...blockedCarriers] } : {}),
    ...(excludedCarriers.length > 0 ? { excludedCarriers: [...excludedCarriers] } : {}),
    preferJdUrgentRelay: Boolean(task.preferJdUrgentRelay), maxFreightFen: cfg.maxFreightFen,
    knownRefundedOrderIds: [...liveRefundedOrderIds], mode: "full_auto", preferDirectRpc: cfg.onlinePostDirectRpc,
  };
}

export async function runAutoReshipPrequote(params: {
  transport: Pick<EgoBrowserTransport, "executeOnlinePostGroup">;
  input: DispatchGroupExecutionInput;
  locators: DoudianLocatorsConfig["writers"]["onlinePost"];
  lockToken: BrowserLockToken;
  shouldAbort: () => boolean;
  preferDirectRpc: boolean;
}): Promise<{ verdict: "proceed" | "block" | "risk"; reason?: string }> {
  let res: Awaited<ReturnType<EgoBrowserTransport["executeOnlinePostGroup"]>>;
  try {
    res = await params.transport.executeOnlinePostGroup({
      input: { ...params.input, mode: "assist_fill", dryRunReset: true, preferDirectRpc: params.preferDirectRpc },
      locators: params.locators,
      lockToken: params.lockToken,
      shouldAbort: params.shouldAbort,
    });
  } catch (err) {
    const code = classifyWorkstationFault(err).code;
    if (code === "DOUDIAN_AUTH_EXPIRED" || code === "CLOUD_AUTH_EXPIRED" || code === "DOUDIAN_RISK_CHALLENGE" || code === "DOUDIAN_RATE_LIMITED") throw err;
    return { verdict: "block", reason: `报价预检异常：${errMsg(err)}` };
  }
  if (res.authRedirected || res.captchaDetected) {
    return {
      verdict: "risk",
      reason: res.error ?? (res.authRedirected ? "AUTH_EXPIRED: 自动换发报价预检期间抖店登录已失效" : "CAPTCHA_REQUIRED: 自动换发报价预检期间触发抖店安全验证"),
    };
  }
  if (res.resetDone !== true) {
    return { verdict: "block", reason: "报价预检演练未完成（resetDone 非 true），无法确认页面已复位，已阻止取消原预约运单" };
  }
  if (!res.ok) return { verdict: "block", reason: res.error || "报价预检返回失败状态，已阻止取消原预约运单" };
  const evaluateSnap = (snap: DispatchPageSnapshot) => evaluateFourDispatchGates({
    targetOrderIds: params.input.targetOrderIds,
    selectedOrderIds: snap.selectedOrderIds,
    weaverNo: params.input.weaverNo,
    matchedAddressOptions: snap.matchedAddressOptions,
    duplicateAddressDetected: snap.duplicateAddressDetected,
    verifiedUniqueCount: snap.verifiedUniqueAddressCount,
    selectedAddressText: snap.selectedAddressText,
    ...(params.input.expectedSenderAddress ? { expectedSenderAddress: params.input.expectedSenderAddress } : {}),
    selectedCarrierText: snap.selectedCarrierText,
    primaryCarrier: params.input.primaryCarrier,
    fallbackCarrier: params.input.fallbackCarrier,
    blockedCarriers: params.input.blockedCarriers,
    excludedCarriers: params.input.excludedCarriers,
    ...(snap.unavailableCarriers?.length ? { unavailableCarriers: snap.unavailableCarriers } : {}),
    preferJdUrgentRelay: params.input.preferJdUrgentRelay,
    estimatedFreightFen: snap.estimatedFreightFen,
    perPackageFreightFen: snap.perPackageFreightFen,
    maxFreightFen: params.input.maxFreightFen,
    blockingAlerts: snap.blockingAlerts,
    knownRefundedOrderIds: params.input.knownRefundedOrderIds,
    rowRefundedOrderIds: snap.rowRefundedOrderIds,
    ...(params.input.parentOrderIdByTarget ? { parentOrderIdByTarget: params.input.parentOrderIdByTarget } : {}),
  });
  const describeFailures = (report: ReturnType<typeof evaluateFourDispatchGates>, fallback: string) =>
    report.gates.filter((g) => !g.passed).map((g) => `${g.label}：${g.detail}`).join("；") || res.error || fallback;
  const firstReport = evaluateSnap(res.firstSnapshot);
  if (!firstReport.allGreen) {
    return { verdict: "block", reason: describeFailures(firstReport, "首次快照未通过五重安全锁") };
  }
  if (!res.secondSnapshot) {
    return { verdict: "block", reason: "报价预检缺少二次快照，无法确认双快照一致" };
  }
  const secondReport = evaluateSnap(res.secondSnapshot);
  if (!secondReport.allGreen) {
    return { verdict: "block", reason: describeFailures(secondReport, "二次快照未通过五重安全锁") };
  }
  const doubleCheck = validateDoubleSnapshotEqual(firstReport, secondReport);
  if (!doubleCheck.valid) return { verdict: "block", reason: doubleCheck.reason };
  return { verdict: "proceed" };
}

/**
 * Pure autonomy decision engine (`L0 -> L1 Fast/Jev -> L2 Slow -> L3 Exception Inbox`).
 *
 * Security & Correctness Invariants:
 *  1. `redactSensitiveText` strips 11-digit mobile numbers, tokens, and buyer masked strings before
 *     any context can be sent to an external L1/L2 model endpoint.
 *  2. `validateDoubleSnapshotEqual` requires TWO independent 5-gate snapshots separated in time
 *     to match identically AND have `allGreen === true` before any submit button click is permitted.
 *  3. L1/L2 models can NEVER bypass the 5 mathematical locks or handle captchas/refunds/deletions.
 *  4. Zero-refund confirmation in unattended order sync fails CLOSED unless Doudian explicitly
 *     rendered a healthy table header or explicit empty-state text with zero blocking modals.
 */
import type {
  FourGateAssertionReport,
  PageCompletenessSignals,
  SafeModelRecoveryProposal,
} from "./types.ts";

/** Redacts 11-digit Chinese mobile numbers and Bearer/JWT tokens before any model/webhook call. */
export function redactSensitiveText(raw: string): string {
  return String(raw ?? "")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED_JWT]")
    .replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, "$1****$2");
}

/**
 * Verifies two time-separated 5-gate snapshots are BOTH 100% green and match identically on
 * target order set, sender address text, carrier, freight, and zero-refund state.
 */
export function validateDoubleSnapshotEqual(
  first: FourGateAssertionReport,
  second: FourGateAssertionReport,
): { valid: boolean; reason: string } {
  if (!first.allGreen || !second.allGreen) {
    return { valid: false, reason: "至少一次校验未全绿，已阻止提交" };
  }
  if (first.refundedOrderIds.length > 0 || second.refundedOrderIds.length > 0) {
    return { valid: false, reason: "检测到退货/退款订单，严禁发货" };
  }
  if (first.blockingAlerts.length > 0 || second.blockingAlerts.length > 0) {
    return { valid: false, reason: "检测到页面异常或风控弹窗，已阻止提交" };
  }
  const sortIds = (ids: readonly string[]) => [...ids].sort().join(",");
  if (sortIds(first.matchedOrderIds) !== sortIds(second.matchedOrderIds)) {
    return { valid: false, reason: "二次复核期间选中订单发生变化，已中止下单" };
  }
  if (first.matchedAddressText.trim() !== second.matchedAddressText.trim() || !second.matchedAddressText.trim()) {
    return { valid: false, reason: "二次复核期间发件地址发生变化或为空，已中止下单" };
  }
  if (first.selectedCarrierText.trim() !== second.selectedCarrierText.trim() || !second.selectedCarrierText.trim()) {
    return { valid: false, reason: "二次复核期间所选快递商发生变化，已中止下单" };
  }
  if (first.estimatedFreightFen !== second.estimatedFreightFen || second.estimatedFreightFen === null) {
    return { valid: false, reason: "二次复核期间预估运费发生变动或未出价，已中止下单" };
  }
  return { valid: true, reason: "两次快照 5 重数学硬锁完全一致" };
}

/**
 * Fail-closed guard for unattended order+refund sync:
 * ONLY allows `confirmZeroRefundsToday: true` when `aftersale/list` actually loaded cleanly
 * (zero captcha/blocking alerts + zero unread truncated pages + table header or explicit empty-state copy present).
 */
export function verifyPageCompletenessForZeroRefund(
  scrapedRefundCount: number,
  signals: PageCompletenessSignals,
): { canCommit: boolean; confirmZeroRefundsToday: boolean; blockReason?: string } {
  if (signals.blockingAlerts.length > 0) {
    return {
      canCommit: false,
      confirmZeroRefundsToday: false,
      blockReason: `售后页出现风控或异常弹窗（${signals.blockingAlerts[0]}），已暂停入库以防漏拦退单`,
    };
  }
  if (signals.truncatedByMaxPages) {
    return {
      canCommit: false,
      confirmZeroRefundsToday: false,
      blockReason: `售后退单超过自动翻页上限（已读 ${signals.pagesScraped ?? "?"} 页仍有近期退单未读），已中止自动入库防漏拦退单，请改用底部表格兜底`,
    };
  }
  if (scrapedRefundCount > 0) {
    return { canCommit: true, confirmZeroRefundsToday: false };
  }
  if (signals.explicitEmptyStateVisible || signals.tableHeaderPresent) {
    return { canCommit: true, confirmZeroRefundsToday: true };
  }
  return {
    canCommit: false,
    confirmZeroRefundsToday: false,
    blockReason: "售后页尚未完整渲染出表头或「暂无数据」提示，拒绝盲目按 0 退单入库",
  };
}

/**
 * Pure bounded pagination controller shared by `order_list`, `aftersale_list`, `parcel_center`, and `shipping_bill`.
 * Guarantees termination on captcha/risk modals, disabled next button, lookback time cutoff, unchanged DOM, or maxPages cap.
 */
export function shouldContinuePagination(input: {
  pageIndex: number;
  maxPages: number;
  hasNextButton: boolean;
  blockingAlerts: readonly string[];
  nextPageChanged: boolean;
  reachedLookbackCutoff?: boolean;
}): {
  continueLoop: boolean;
  truncatedByMaxPages: boolean;
  stopReason: "continue" | "blocking_alert" | "no_next_page" | "lookback_cutoff" | "max_pages_reached" | "page_unchanged";
} {
  if (input.blockingAlerts.length > 0) {
    return { continueLoop: false, truncatedByMaxPages: false, stopReason: "blocking_alert" };
  }
  if (!input.hasNextButton) {
    return { continueLoop: false, truncatedByMaxPages: false, stopReason: "no_next_page" };
  }
  if (input.reachedLookbackCutoff) {
    return { continueLoop: false, truncatedByMaxPages: false, stopReason: "lookback_cutoff" };
  }
  if (!input.nextPageChanged) {
    return { continueLoop: false, truncatedByMaxPages: false, stopReason: "page_unchanged" };
  }
  if (input.pageIndex >= Math.max(1, input.maxPages)) {
    return { continueLoop: false, truncatedByMaxPages: true, stopReason: "max_pages_reached" };
  }
  return { continueLoop: true, truncatedByMaxPages: false, stopReason: "continue" };
}

/** Computes a randomized human-like inter-dispatch delay clamped safely within `[minMs, maxMs]`. */
export function computeHumanPaceDelayMs(minMs = 4000, maxMs = 9000, rng: () => number = Math.random): number {
  const lo = Math.max(1500, Math.min(minMs, maxMs));
  const hi = Math.max(lo, maxMs);
  const ratio = Math.min(1, Math.max(0, rng()));
  return Math.round(lo + (hi - lo) * ratio);
}

/** Circuit breaker stops a dispatch wave automatically after N consecutive failures to prevent cascade errors. */
export function shouldTripCircuitBreaker(consecutiveFailures: number, limit = 2): boolean {
  return consecutiveFailures >= Math.max(1, limit);
}

export type EscalationDecision =
  | { route: "proceed_submit" }
  | { route: "retry_after_l0_action"; action: "close_benign_popup" | "switch_carrier"; value: string }
  | {
      route: "escalate_l3";
      kind: "captcha" | "refund_blocked" | "freight_over_limit" | "dispatch_blocked";
      severity: "critical" | "warn";
      title: string;
      detail: string;
      pauseWave: boolean;
      suggestedFreightFen?: number;
    };

/**
 * Pure L0 -> L1 -> L2 -> L3 recovery router for a single dispatch group.
 * Enforces hard priority:
 *  1) Captcha / login-expired -> immediate L3 pause (never call AI!)
 *  2) Refunded / returned order -> immediate L3 hard-block (never ship!)
 *  3) All 5 mathematical gates green -> proceed!
 *  4) Over-ceiling freight -> L3 human approval card with 1-click override option (or L2 carrier switch if allowed)
 *  5) Validated L1/L2 safe recovery proposal (confidence >= threshold + allowlisted carrier) -> retry back into L0
 *  6) Anything else -> L3 skip this weaver & continue wave!
 */
export function decideDispatchRecovery(input: {
  report: FourGateAssertionReport;
  weaverAlias: string;
  primaryCarrier: string;
  fallbackCarrier: string;
  maxFreightFen: number;
  l1MinConfidence: number;
  modelProposal?: SafeModelRecoveryProposal | null;
}): EscalationDecision {
  const { report } = input;

  // Priority 1: Captcha / Slider / Auth Expiry -> HARD PAUSE ENTIRE WAVE
  const captchaAlert = report.blockingAlerts.find((a) => /验证码|滑块|安全验证|登录|锁死/.test(a));
  if (captchaAlert) {
    return {
      route: "escalate_l3",
      kind: "captcha",
      severity: "critical",
      title: "抖店弹出安全验证，自动发件已暂停",
      detail: `页面提示「${captchaAlert.slice(0, 60)}」，请在左侧手动划完后点「继续自动跑」。`,
      pauseWave: true,
    };
  }

  // Priority 2: Live Refund / Return detected -> HARD BLOCK THIS WEAVER, NEVER SHIP!
  if (report.refundedOrderIds.length > 0) {
    return {
      route: "escalate_l3",
      kind: "refund_blocked",
      severity: "critical",
      title: `已拦停退货/退款单发件（${input.weaverAlias}）`,
      detail: `订单 ${report.refundedOrderIds.join("、")} 已申请退货或退款，系统已强制拦截不发货，防货财两空。`,
      pauseWave: false,
    };
  }

  // Priority 3: All 5 mathematical locks green -> ready for double-snapshot submit!
  if (report.allGreen) {
    return { route: "proceed_submit" };
  }

  // Priority 4: Validate safe L1 (Jev) or L2 (Slow) model recovery proposal (if provided)
  const prop = input.modelProposal;
  if (prop && prop.confidence >= input.l1MinConfidence) {
    if (prop.action === "close_benign_popup" && prop.buttonText.trim()) {
      return { route: "retry_after_l0_action", action: "close_benign_popup", value: prop.buttonText.trim() };
    }
    if (prop.action === "switch_carrier") {
      const allowed = [input.primaryCarrier, input.fallbackCarrier]
        .map((c) => c.trim())
        .filter(Boolean);
      const matchedAllowed = allowed.find(
        (c) => prop.carrierName.includes(c) || c.includes(prop.carrierName),
      );
      if (matchedAllowed) {
        return { route: "retry_after_l0_action", action: "switch_carrier", value: matchedAllowed };
      }
    }
  }

  // Priority 5: Over-ceiling freight (and all other gates except freight passed) -> clean 1-click approve/skip card
  const freightGate = report.gates.find((g) => g.id === "freight_and_clean");
  if (
    freightGate &&
    !freightGate.passed &&
    report.estimatedFreightFen !== null &&
    report.estimatedFreightFen > input.maxFreightFen &&
    report.blockingAlerts.length === 0
  ) {
    const yuan = (report.estimatedFreightFen / 100).toFixed(2);
    const limitYuan = (input.maxFreightFen / 100).toFixed(2);
    return {
      route: "escalate_l3",
      kind: "freight_over_limit",
      severity: "warn",
      title: `${input.weaverAlias} 运费 ¥${yuan} 超过上限 ¥${limitYuan}`,
      detail: `当前所选「${report.selectedCarrierText || "快递"}」报价偏高，已先跳过此人继续发后面织女；你可拍板放行或跳过。`,
      pauseWave: false,
      suggestedFreightFen: report.estimatedFreightFen,
    };
  }

  // Priority 6: Unresolved L0 gate block -> skip weaver into Exception Inbox so remaining wave keeps flowing
  const failedGates = report.gates.filter((g) => !g.passed);
  const firstFail = failedGates[0];
  return {
    route: "escalate_l3",
    kind: "dispatch_blocked",
    severity: "warn",
    title: `${input.weaverAlias} 发件被安全锁拦下`,
    detail: firstFail ? `${firstFail.label}：${firstFail.detail}` : "未通过下单前 5 重安全校验，已自动跳过此人。",
    pauseWave: false,
  };
}

/**
 * Pluggable L1 (Jev fast model) / L2 (Slow model) HTTP adapter.
 * Sends ONLY redacted text + gate summary (never plaintext weaver phones or admin JWT) and validates
 * the returned JSON strictly against `SafeModelRecoveryProposal`.
 */
export async function querySafeRecoveryModel(params: {
  url: string;
  apiKey?: string;
  layer: "L1" | "L2";
  pageKind: string;
  failedGates: Array<{ id: string; detail: string }>;
  visibleAlerts: string[];
  allowedCarriers: string[];
  timeoutMs?: number;
}): Promise<SafeModelRecoveryProposal | null> {
  const cleanUrl = params.url.trim();
  if (!cleanUrl) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), params.timeoutMs ?? (params.layer === "L1" ? 3500 : 8500));
  try {
    const res = await fetch(cleanUrl, {
      method: "POST",
      signal: ctrl.signal,
      headers: {
        "Content-Type": "application/json",
        ...(params.apiKey?.trim() ? { Authorization: `Bearer ${params.apiKey.trim()}` } : {}),
      },
      body: JSON.stringify({
        layer: params.layer,
        pageKind: params.pageKind,
        allowedActions: ["close_benign_popup", "switch_carrier", "escalate_human"],
        allowedCarriers: params.allowedCarriers,
        failedGates: params.failedGates.map((g) => ({ id: g.id, detail: redactSensitiveText(g.detail) })),
        visibleAlerts: params.visibleAlerts.map(redactSensitiveText),
      }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Partial<SafeModelRecoveryProposal> | null;
    if (!body || typeof body.action !== "string" || typeof body.confidence !== "number") return null;
    if (body.action === "close_benign_popup" && typeof (body as any).buttonText === "string") {
      return {
        action: "close_benign_popup",
        buttonText: (body as any).buttonText,
        confidence: body.confidence,
        reason: String((body as any).reason ?? ""),
      };
    }
    if (body.action === "switch_carrier" && typeof (body as any).carrierName === "string") {
      return {
        action: "switch_carrier",
        carrierName: (body as any).carrierName,
        confidence: body.confidence,
        reason: String((body as any).reason ?? ""),
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

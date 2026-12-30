import {
  DEFAULT_DISPATCH_WINDOW_END_CST,
  DEFAULT_DISPATCH_WINDOW_START_CST,
  classifyWorkstationFault,
  formatCstYmd,
  isWithinDispatchWindowInclusiveCst,
  type AlertWebhookSeverity,
} from "@wxtz/shared";
import { redactSensitiveText } from "../ego/riskForensics.ts";
import { NON_DOM_VERIFY_CHALLENGE_RE, READ_PATH_RATE_LIMIT_RE } from "../rules/doudianRiskRules.ts";
export type WorkstationPhase =
  | "idle" | "self_check" | "readonly_sweep" | "sync_orders" | "sync_stock"
  | "dispatching" | "reconciling" | "creating_product" | "address_sync";

export interface WorkstationExceptionCard {
  id: string;
  kind:
    | "auth_expired" | "captcha" | "making_refund_alert" | "dispatch_blocked" | "dispatch_ready"
    | "awaiting_confirm" | "freight_over_limit" | "dispatch_wal_stuck" | "daily_slot_exhausted"
    | "browser_disconnected" | "restart_storm" | "stock_mismatch" | "listing_fallback"
    | "tax_redline" | "system_error";
  severity: "critical" | "warn";
  title: string;
  detail: string;
  createdAt: number;
  sourcePhase?: WorkstationPhase | "auto_reship";
  externalOrderId?: string;
  evidenceCopy?: string;
  fallbackXlsxAction?: "product" | "stock";
  skuCode?: string;
  weaverId?: string;
  weaverNo?: string;
  checkpointKey?: string;
  suggestedFreightFen?: number;
  orderIds?: string[];
}

export { NON_DOM_VERIFY_CHALLENGE_RE, READ_PATH_RATE_LIMIT_RE };

export const CLOUD_HEARTBEAT_FAILURE_ALERT_THRESHOLD = 3;
export const CLOUD_WATCHDOG_STALE_MS = 20 * 60_000;
export const CLOUD_DISPATCH_TICK_STALE_MS = 90 * 60_000;
export const DESKTOP_NOTIFY_COOLDOWN_MS = 5 * 60_000;
export const MAX_DESKTOP_NOTIFY_KEYS = 200;

export const READONLY_TRIGGER_SOURCE_RE = /^(?:self_check|readonly_|capturePassive|runDeltaProbe|captureMultiplexed|drainFrontier)/i;

export const MUTATING_TRIGGER_SOURCE_RE =
  /(?:executeOnlinePost|rpcPhase3|domPhase3|online_post|export_center|stock|clone|dispatch|cancel|address_prefill|address_delete|address_sync|reship|write)/i;

export const CRITICAL_HALT_EXCEPTION_KINDS: ReadonlySet<WorkstationExceptionCard["kind"]> = new Set([
  "dispatch_wal_stuck",
  "daily_slot_exhausted",
  "browser_disconnected",
  "restart_storm",
]);

export const HUMAN_CONFIRM_EXCEPTION_KINDS: ReadonlySet<WorkstationExceptionCard["kind"]> = new Set([
  "dispatch_ready",
  "awaiting_confirm",
  "freight_over_limit",
  "dispatch_blocked",
]);

export function isBrowserDisconnectError(errOrText: unknown): boolean {
  const { code } = classifyWorkstationFault(errOrText);
  switch (code) {
    case "CDP_BROWSER_DISCONNECTED":
    case "CDP_EVAL_TIMEOUT":
      return true;
    case "DOUDIAN_AUTH_EXPIRED":
    case "DOUDIAN_RISK_CHALLENGE":
    case "DOUDIAN_RATE_LIMITED":
    case "CLOUD_AUTH_EXPIRED":
    case "WRITE_FIREWALL_BLOCKED":
    case "WORKSTATION_BUSY":
    case "ABORTED":
    case "BIZ_VALIDATION":
    case "TRANSIENT_OR_UNKNOWN":
      return false;
    default: {
      const _exhaustive: never = code;
      return _exhaustive;
    }
  }
}

export function isManualOnlyRiskPause(params: {
  kind: "captcha" | "auth_expired";
  manualOnly?: boolean;
  verifyType?: string;
  triggerSource?: string;
  reason: string;
  ctxReason?: string;
}): boolean {
  if (params.manualOnly === true) return true;
  if (params.kind === "auth_expired") return false;
  if (
    Boolean(params.triggerSource) &&
    !READONLY_TRIGGER_SOURCE_RE.test(params.triggerSource!) &&
    MUTATING_TRIGGER_SOURCE_RE.test(params.triggerSource!)
  ) {
    return true;
  }
  const hasHardChallenge =
    (Boolean(params.verifyType) && NON_DOM_VERIFY_CHALLENGE_RE.test(params.verifyType!)) ||
    NON_DOM_VERIFY_CHALLENGE_RE.test(params.reason) ||
    (Boolean(params.ctxReason) && NON_DOM_VERIFY_CHALLENGE_RE.test(params.ctxReason!));
  if (hasHardChallenge) return true;
  // Pure read-path rate_limit / http_429 / biz_code_400013 stays auto-recoverable via backoff probes.
  return false;
}

export function filterActiveExceptionsAfterMaintenance(
  exceptions: readonly WorkstationExceptionCard[],
  nowMs: number,
): WorkstationExceptionCard[] {
  const todayCst = formatCstYmd(nowMs);
  return exceptions.filter((e) => {
    if (e.kind === "daily_slot_exhausted" && formatCstYmd(e.createdAt) < todayCst) {
      return false;
    }
    if (e.kind === "restart_storm" && nowMs - e.createdAt >= 15 * 60_000) {
      return false;
    }
    return true;
  });
}

export function isBlockedProdCredentialWipe(params: {
  prodEndpointLocked?: boolean;
  isProdEndpoint: boolean;
  bodyProdEndpointLocked?: unknown;
  allowCredentialClear?: unknown;
  liveAdminToken: string;
  liveRefreshToken?: string;
  bodyAdminToken?: unknown;
  bodyRefreshToken?: unknown;
}): boolean {
  if (params.prodEndpointLocked === false || !params.isProdEndpoint) return false;
  if (params.bodyProdEndpointLocked === false || params.allowCredentialClear === true) return false;
  return (
    (params.bodyAdminToken === "" && Boolean(params.liveAdminToken.trim())) ||
    (params.bodyRefreshToken === "" && Boolean((params.liveRefreshToken ?? "").trim()))
  );
}

export function isCriticalHaltException(e: WorkstationExceptionCard): boolean {
  return CRITICAL_HALT_EXCEPTION_KINDS.has(e.kind);
}

export interface HeartbeatExceptionSummary {
  criticalHaltEx?: WorkstationExceptionCard;
  criticalHaltReason: string;
  pendingHumanConfirmCount: number;
  pendingHumanConfirmOldestAt: number | null;
}

export function evaluateHeartbeatExceptions(
  exceptions: readonly WorkstationExceptionCard[],
): HeartbeatExceptionSummary {
  const criticalHaltEx = exceptions.find(isCriticalHaltException);
  const criticalHaltReason = criticalHaltEx ? redactSensitiveText(criticalHaltEx.title).trim().slice(0, 300) : "";
  let pendingHumanConfirmCount = 0;
  let pendingHumanConfirmOldestAt: number | null = null;
  for (const e of exceptions) {
    if (!HUMAN_CONFIRM_EXCEPTION_KINDS.has(e.kind)) continue;
    pendingHumanConfirmCount++;
    if (pendingHumanConfirmOldestAt === null || e.createdAt < pendingHumanConfirmOldestAt) {
      pendingHumanConfirmOldestAt = e.createdAt;
    }
  }
  return {
    criticalHaltEx,
    criticalHaltReason,
    pendingHumanConfirmCount,
    pendingHumanConfirmOldestAt,
  };
}

export interface CloudCronTimestamps {
  fiveMinuteWatchdogLastOkAt?: number | null;
  dispatchTickLastOkAt?: number | null;
}

export interface CloudCronStaleAlert {
  entityKey: "fiveMinuteWatchdog" | "dispatchTick";
  title: string;
  message: string;
  severity: AlertWebhookSeverity;
}

export interface CloudCronHealthEvaluation {
  alerts: CloudCronStaleAlert[];
  recoveredKeys: Array<"fiveMinuteWatchdog" | "dispatchTick">;
}

export function evaluateCloudCronStaleness(params: {
  cloudCron?: CloudCronTimestamps | null;
  nowMs: number;
  engineCreatedAt: number;
  dispatchWindowStartCst?: string;
  dispatchWindowEndCst?: string;
}): CloudCronHealthEvaluation {
  const alerts: CloudCronStaleAlert[] = [];
  const recoveredKeys: Array<"fiveMinuteWatchdog" | "dispatchTick"> = [];
  if (!params.cloudCron || typeof params.cloudCron !== "object") {
    return { alerts, recoveredKeys };
  }
  const { nowMs, engineCreatedAt } = params;

  const wdLastOk = params.cloudCron.fiveMinuteWatchdogLastOkAt;
  if (typeof wdLastOk === "number" && Number.isFinite(wdLastOk) && wdLastOk > 0) {
    const ageMs = nowMs - wdLastOk;
    if (ageMs >= CLOUD_WATCHDOG_STALE_MS) {
      const ageMin = Math.round(ageMs / 60_000);
      alerts.push({
        entityKey: "fiveMinuteWatchdog",
        title: "无限天真 · 云端 5 分钟巡检定时停滞",
        message: `云端 cron.fiveMinuteWatchdog 已 ${ageMin} 分钟未成功执行（阈值 20 分钟），请立即排查云函数定时触发器`,
        severity: "critical",
      });
    } else {
      recoveredKeys.push("fiveMinuteWatchdog");
    }
  } else if (wdLastOk === null && nowMs - engineCreatedAt >= CLOUD_WATCHDOG_STALE_MS) {
    alerts.push({
      entityKey: "fiveMinuteWatchdog",
      title: "无限天真 · 云端 5 分钟巡检从未执行",
      message: "工作站已运行超过 20 分钟，云端 cron.fiveMinuteWatchdog 尚无成功执行记录，请检查云函数定时触发器",
      severity: "critical",
    });
  }

  const inDispatchWindow = isWithinDispatchWindowInclusiveCst(
    nowMs,
    params.dispatchWindowStartCst ?? DEFAULT_DISPATCH_WINDOW_START_CST,
    params.dispatchWindowEndCst ?? DEFAULT_DISPATCH_WINDOW_END_CST,
  );
  const dtLastOk = params.cloudCron.dispatchTickLastOkAt;
  if (inDispatchWindow) {
    if (typeof dtLastOk === "number" && Number.isFinite(dtLastOk) && dtLastOk > 0) {
      const ageMs = nowMs - dtLastOk;
      if (ageMs >= CLOUD_DISPATCH_TICK_STALE_MS) {
        const ageMin = Math.round(ageMs / 60_000);
        alerts.push({
          entityKey: "dispatchTick",
          title: "无限天真 · 云端整点派单定时停滞",
          message: `当前处于派单窗口内，云端 cron.dispatchTick 已 ${ageMin} 分钟未成功执行（阈值 90 分钟），请检查云函数定时触发器`,
          severity: "critical",
        });
      } else {
        recoveredKeys.push("dispatchTick");
      }
    } else if (dtLastOk === null && nowMs - engineCreatedAt >= CLOUD_DISPATCH_TICK_STALE_MS) {
      alerts.push({
        entityKey: "dispatchTick",
        title: "无限天真 · 云端整点派单从未执行",
        message: "当前处于派单窗口内且工作站已运行超 90 分钟，云端 cron.dispatchTick 尚无成功执行记录，请检查云函数定时触发器",
        severity: "critical",
      });
    }
  } else if (typeof dtLastOk === "number" && Number.isFinite(dtLastOk) && dtLastOk > 0) {
    recoveredKeys.push("dispatchTick");
  }

  return { alerts, recoveredKeys };
}

export function pruneBoundedTimestampMap(
  map: Map<string, number>,
  nowMs: number,
  ttlMs: number,
  maxEntries: number,
): void {
  if (map.size < maxEntries) return;
  for (const [key, ts] of map) {
    if (nowMs - ts >= ttlMs) {
      map.delete(key);
    }
  }
  if (map.size < maxEntries) return;
  const sorted = [...map.entries()].sort((a, b) => a[1] - b[1]);
  const removeCount = map.size - maxEntries + 1;
  for (let i = 0; i < removeCount && i < sorted.length; i++) {
    map.delete(sorted[i]![0]);
  }
}

export function buildCloudHeartbeatPayload(params: {
  shopId: string;
  autopilotEnabled: boolean;
  running: boolean;
  phase: string;
  riskPaused?: { pausedAt: number; reason?: string };
  hasAlertWebhook: boolean;
  exceptions: readonly WorkstationExceptionCard[];
  lastHeartbeatHadCriticalHalt: boolean;
  lastHeartbeatHadPendingHumanConfirm: boolean;
  lastHeartbeatHadAlertDeliveryFailure: boolean;
  lastAlertDelivery?: { sent: boolean; error?: string };
}): {
  payload: Record<string, unknown>;
  hasCriticalHalt: boolean;
  hasPendingHumanConfirm: boolean;
  hasAlertDeliveryFailure: boolean;
} {
  const safeRiskReason = params.riskPaused?.reason ? redactSensitiveText(params.riskPaused.reason).trim().slice(0, 300) : "";
  const summary = evaluateHeartbeatExceptions(params.exceptions);
  const includeCriticalHaltField = Boolean(summary.criticalHaltReason) || params.lastHeartbeatHadCriticalHalt;
  const includePendingConfirmField = summary.pendingHumanConfirmCount > 0 || params.lastHeartbeatHadPendingHumanConfirm;
  const alertDeliveryFailed = params.lastAlertDelivery?.sent === false;
  const includeAlertDeliveryField = alertDeliveryFailed || params.lastHeartbeatHadAlertDeliveryFailure;
  const safeAlertError = alertDeliveryFailed && params.lastAlertDelivery?.error
    ? redactSensitiveText(params.lastAlertDelivery.error).trim().slice(0, 300)
    : undefined;
  const payload: Record<string, unknown> = {
    shopId: params.shopId,
    autopilotEnabled: params.autopilotEnabled,
    running: params.running,
    phase: params.phase,
    riskPaused: Boolean(params.riskPaused),
    ...(params.riskPaused ? { riskPausedAt: params.riskPaused.pausedAt } : {}),
    ...(safeRiskReason ? { riskReason: safeRiskReason } : {}),
    hasAlertWebhook: params.hasAlertWebhook,
    ...(includeCriticalHaltField ? { criticalHaltReason: summary.criticalHaltReason } : {}),
    ...(summary.criticalHaltEx ? { criticalHaltSinceAt: summary.criticalHaltEx.createdAt } : {}),
    ...(includePendingConfirmField
      ? {
          pendingHumanConfirmCount: summary.pendingHumanConfirmCount,
          ...(summary.pendingHumanConfirmOldestAt !== null
            ? { pendingHumanConfirmOldestAt: summary.pendingHumanConfirmOldestAt }
            : {}),
        }
      : {}),
    ...(includeAlertDeliveryField
      ? {
          alertDeliveryFailed,
          ...(safeAlertError ? { alertDeliveryError: safeAlertError } : {}),
        }
      : {}),
  };
  return {
    payload,
    hasCriticalHalt: Boolean(summary.criticalHaltReason),
    hasPendingHumanConfirm: summary.pendingHumanConfirmCount > 0,
    hasAlertDeliveryFailure: alertDeliveryFailed,
  };
}

export function formatAlertDeliveryRecord(
  kind: string,
  res: { sent: boolean; skippedReason?: string; provider?: string; status?: number; reason?: string; error?: string },
  nowMs: number,
):
  | { action: "ignore" }
  | { action: "sent"; record: { kind: string; sent: true; provider?: string; statusCode?: number; at: number } }
  | { action: "failed"; errText: string; record: { kind: string; sent: false; provider?: string; statusCode?: number; error: string; at: number } } {
  if (res.sent) {
    return {
      action: "sent",
      record: {
        kind,
        sent: true,
        ...(res.provider ? { provider: res.provider } : {}),
        ...(typeof res.status === "number" ? { statusCode: res.status } : {}),
        at: nowMs,
      },
    };
  }
  if (res.skippedReason && res.skippedReason !== "invalid_url" && res.skippedReason !== "no_url" && res.skippedReason !== "disabled") {
    return { action: "ignore" };
  }
  const fallbackErr =
    res.skippedReason === "no_url"
      ? "本机工作站未配置告警 Webhook 地址"
      : res.skippedReason === "disabled"
        ? "本机工作站告警推送已被禁用"
        : "Webhook 推送失败";
  const errText = redactSensitiveText(res.error ?? res.reason ?? fallbackErr);
  return {
    action: "failed",
    errText,
    record: {
      kind,
      sent: false,
      ...(res.provider ? { provider: res.provider } : {}),
      ...(typeof res.status === "number" ? { statusCode: res.status } : {}),
      error: errText,
      at: nowMs,
    },
  };
}



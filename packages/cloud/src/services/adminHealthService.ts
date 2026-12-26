import { COLLECTIONS, normalizeDoudianShopId, redactSensitiveText, resolveEnvStageFromEnv } from "@wxtz/shared";
import type { AdminHealthCheckResponse, EnvStage, SystemConfigDoc } from "@wxtz/shared";
import { isAlertOutboxDeadLetter, replayOrClearAlertOutboxDeadLetter } from "../kit/alertExit.ts";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig, mergeSystemConfig, readConfigValue } from "../kit/config.ts";
import { getManyByIds } from "../kit/db.ts";
import type { DbAdapter } from "../kit/db.ts";
import { optionalBoundedInt, optionalString } from "../kit/parse.ts";
import { resolveDeadLetter, runSystemHealthCheck, verifyGenericDeadLetterTerminalState, type DeadLetterRecord, type DeadLetterResolveOutcome } from "../kit/resilience.ts";

type Db = DbAdapter;
type P = Record<string, unknown>;
type Cfg = SystemConfigDoc | P | null;
const readVal = (doc: Cfg, key: string): unknown => readConfigValue<unknown>(doc, key, undefined);
const posNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
const redact300 = (v: unknown) => (typeof v === "string" ? redactSensitiveText(v).trim().slice(0, 300) : "");
export async function runAdminSystemHealthCheck(db: Db, opts: { nowUtcMs: number; ctxEnvStage?: EnvStage; ctxEnvId?: string; ctxLegalEntityId?: string; computeMonthSalesFen: (id: string) => Promise<number> }): Promise<AdminHealthCheckResponse> {
  const finCfg = await getTypedConfig(db, "finance");
  const legalEntityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || opts.ctxLegalEntityId?.trim() || DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
  const envStage = opts.ctxEnvStage ?? resolveEnvStageFromEnv(process.env);
  const report = await runSystemHealthCheck(db, { nowUtcMs: opts.nowUtcMs, currentMonthSalesFen: await opts.computeMonthSalesFen(legalEntityId), envStage });
  return { ...report, envStage, ...(opts.ctxEnvId ? { envId: opts.ctxEnvId } : {}) };
}
export async function recordAdminWorkstationHeartbeat(db: Db, p: P, now: number) {
  const shopId = optionalString(p.shopId, "shopId", 32) ?? "D1", phase = optionalString(p.phase, "phase", 48) ?? "idle";
  const autopilotEnabled = p.autopilotEnabled === true, running = p.running === true, riskPaused = p.riskPaused === true;
  const riskReason = redact300(p.riskReason), criticalHaltReason = redact300(p.criticalHaltReason);
  const hasAlertWebhook = p.hasAlertWebhook === true, hasPendingConfirmFields = p.pendingHumanConfirmCount !== undefined || p.pendingHumanConfirmOldestAt !== undefined;
  const pendingHumanConfirmCount = optionalBoundedInt(p.pendingHumanConfirmCount, "pendingHumanConfirmCount", 0, 10_000) ?? 0;
  const rawConfirmOldest = posNum(p.pendingHumanConfirmOldestAt);
  const pendingHumanConfirmOldestAt = pendingHumanConfirmCount > 0 && rawConfirmOldest !== null ? Math.floor(rawConfirmOldest) : null;
  const hasAlertDeliveryFields = p.alertDeliveryFailed !== undefined || p.alertDeliveryError !== undefined, alertDeliveryFailed = p.alertDeliveryFailed === true;
  const alertDeliveryError = alertDeliveryFailed && typeof p.alertDeliveryError === "string" ? redact300(p.alertDeliveryError) : null;
  const normalizedShop = normalizeDoudianShopId(shopId);
  const [prevHbDoc, pendingCancelPkgs, scheduledShips, watchdogCronDoc, dispatchCronDoc] = await Promise.all([
    db.get(COLLECTIONS.CONFIG, "workstationHeartbeat"),
    db.findWhere(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", aftersaleState: "cancel_pickup_pending" }),
    db.findWhere(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
    db.get(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog"),
    db.get(COLLECTIONS.CONFIG, "cronJob_dispatchTick"),
  ]);
  const matchedCancelIds = new Set<string>(pendingCancelPkgs.filter((pkg) => pkg.channel === "douyin_online" && normalizeDoudianShopId(pkg.doudianShopId) === normalizedShop).map((pkg) => pkg._id));
  const extraShipPkgIds = [...new Set(scheduledShips.map((s) => s.packageId).filter((pid) => Boolean(pid) && !matchedCancelIds.has(pid)))];
  if (extraShipPkgIds.length > 0) {
    for (const pkg of (await getManyByIds(db, COLLECTIONS.ORDER_PACKAGES, extraShipPkgIds)).values()) {
      if (pkg.channel === "douyin_online" && normalizeDoudianShopId(pkg.doudianShopId) === normalizedShop && (pkg.status === "cancelled_full" || pkg.status === "cancelled_made" || Boolean(pkg.earlyRefundPendingAt))) matchedCancelIds.add(pkg._id);
    }
  }
  const prevRiskPaused = readConfigValue(prevHbDoc, "riskPaused", false), prevRiskPausedSinceAt = posNum(readVal(prevHbDoc, "riskPausedSinceAt"));
  const riskPausedSinceAt = riskPaused ? (prevRiskPaused && prevRiskPausedSinceAt !== null ? prevRiskPausedSinceAt : now) : null;
  const prevCriticalHaltReason = readConfigValue(prevHbDoc, "criticalHaltReason", "");
  const prevCriticalHaltAt = posNum(readVal(prevHbDoc, "criticalHaltAt") ?? readVal(prevHbDoc, "criticalHaltSinceAt"));
  const criticalHaltAt = criticalHaltReason ? (criticalHaltReason === prevCriticalHaltReason && prevCriticalHaltAt !== null ? prevCriticalHaltAt : now) : null;
  const prevAutopilotEnabled = readVal(prevHbDoc, "autopilotEnabled"), prevAutopilotDisabledSinceAt = posNum(readVal(prevHbDoc, "autopilotDisabledSinceAt"));
  const autopilotDisabledSinceAt = autopilotEnabled ? null : (prevAutopilotEnabled === false && prevAutopilotDisabledSinceAt !== null ? prevAutopilotDisabledSinceAt : now);
  await mergeSystemConfig(db, "workstationHeartbeat", {
    shopId, phase, autopilotEnabled, autopilotDisabledSinceAt, running, riskPaused, riskPausedSinceAt,
    ...(!riskPaused || riskPausedSinceAt !== prevRiskPausedSinceAt ? { riskPauseAlertedSinceAt: null, riskPauseSmsAlertedSinceAt: null, riskPauseWebhookAlertedSinceAt: null, riskPauseSmsLastAlertedAt: null, riskPauseWebhookLastAlertedAt: null } : {}),
    riskReason, criticalHaltReason: criticalHaltReason || null, criticalHaltAt, criticalHaltSinceAt: criticalHaltAt,
    ...(!criticalHaltReason || criticalHaltAt !== prevCriticalHaltAt ? { criticalHaltAlertedAt: null, criticalHaltSmsAlertedAt: null, criticalHaltWebhookAlertedAt: null, criticalHaltSmsLastAlertedAt: null, criticalHaltWebhookLastAlertedAt: null } : {}),
    hasAlertWebhook, ...(hasPendingConfirmFields ? { pendingHumanConfirmCount, pendingHumanConfirmOldestAt } : {}), ...(hasAlertDeliveryFields ? { alertDeliveryFailed, alertDeliveryError } : {}), lastHeartbeatAt: now, updatedAt: now,
  }, now, undefined, "workstation");
  return { ok: true as const, shopId, lastHeartbeatAt: now, pendingCancelPickupCount: matchedCancelIds.size, pendingCancelPickupPackageIds: [...matchedCancelIds].slice(0, 50), cloudCron: { fiveMinuteWatchdogLastOkAt: posNum(readVal(watchdogCronDoc, "lastSucceededAt")), dispatchTickLastOkAt: posNum(readVal(dispatchCronDoc, "lastSucceededAt")) } };
}
export function resolveAdminDeadLetter(
  db: Db,
  p: {
    id: string;
    resolvedBy: string;
    note?: string;
    nowUtcMs: number;
    replayWeChatShipping: (rec: DeadLetterRecord) => Promise<DeadLetterResolveOutcome>;
  },
): Promise<DeadLetterRecord> {
  return resolveDeadLetter(db, {
    id: p.id,
    resolvedBy: p.resolvedBy,
    note: p.note,
    nowUtcMs: p.nowUtcMs,
    onResolve: (rec) => {
      if (rec.service === "wechat_shipping" || rec.operation === "upload_shipping_info") return p.replayWeChatShipping(rec);
      if (isAlertOutboxDeadLetter(rec)) {
        return replayOrClearAlertOutboxDeadLetter(db, { dlqId: rec.id, operation: rec.operation, targetId: rec.targetId, payload: rec.payload, resolvedBy: p.resolvedBy, note: p.note, nowUtcMs: p.nowUtcMs });
      }
      return verifyGenericDeadLetterTerminalState(db, rec);
    },
  });
}

import { COLLECTIONS, normalizeDoudianShopId, redactSensitiveText, resolveEnvStageFromEnv, type OrderPackageDoc, type ShipmentDoc, type SystemConfigDoc } from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig, mergeSystemConfig, readConfigValue } from "../../kit/config.ts";
import { getManyByIds } from "../../kit/db.ts";
import { optionalBoundedInt, optionalString, requireString } from "../../kit/parse.ts";
import { listOpenDeadLetters, resolveDeadLetter, runSystemHealthCheck } from "../../kit/resilience.ts";
import * as governance from "../../services/governance.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import type { RouteMap } from "./types.ts";

export const adminHealthRoutes = {
  "admin.systemHealthCheck": async ({ ctx, now }) => {
    await requireAdminSession(ctx, now);
    const finCfg = await getTypedConfig(ctx.db, "finance");
    const legalEntityId = (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) || ctx.legalEntityId?.trim() || DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
    const envStage = ctx.envStage ?? resolveEnvStageFromEnv(process.env);
    const report = await runSystemHealthCheck(ctx.db, { nowUtcMs: now, currentMonthSalesFen: await governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId), envStage });
    return {
      ...report,
      envStage,
      ...(ctx.envId ? { envId: ctx.envId } : {}),
    };
  },
  "admin.workstationHeartbeat": async ({ ctx, now }, p) => {
    await requireAdminSession(ctx, now);
    const shopId = optionalString(p.shopId, "shopId", 32) ?? "D1";
    const phase = optionalString(p.phase, "phase", 48) ?? "idle";
    const autopilotEnabled = p.autopilotEnabled === true;
    const running = p.running === true;
    const riskPaused = p.riskPaused === true;
    const riskReason = typeof p.riskReason === "string" ? redactSensitiveText(p.riskReason).trim().slice(0, 300) : "";
    const criticalHaltReason = typeof p.criticalHaltReason === "string" ? redactSensitiveText(p.criticalHaltReason).trim().slice(0, 300) : "";
    const hasAlertWebhook = p.hasAlertWebhook === true;
    const hasPendingConfirmFields = p.pendingHumanConfirmCount !== undefined || p.pendingHumanConfirmOldestAt !== undefined;
    const pendingHumanConfirmCount = optionalBoundedInt(p.pendingHumanConfirmCount, "pendingHumanConfirmCount", 0, 10_000) ?? 0;
    const rawConfirmOldest = p.pendingHumanConfirmOldestAt;
    const pendingHumanConfirmOldestAt =
      pendingHumanConfirmCount > 0 && typeof rawConfirmOldest === "number" && Number.isFinite(rawConfirmOldest) && rawConfirmOldest > 0
        ? Math.floor(rawConfirmOldest)
        : null;
    const hasAlertDeliveryFields = p.alertDeliveryFailed !== undefined || p.alertDeliveryError !== undefined;
    const alertDeliveryFailed = p.alertDeliveryFailed === true;
    const alertDeliveryError =
      alertDeliveryFailed && typeof p.alertDeliveryError === "string"
        ? redactSensitiveText(p.alertDeliveryError).trim().slice(0, 300)
        : null;
    const normalizedShop = normalizeDoudianShopId(shopId);
    const [prevHbDoc, pendingCancelPkgs, scheduledShips, watchdogCronDoc, dispatchCronDoc] = await Promise.all([
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat"),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", aftersaleState: "cancel_pickup_pending" }),
      ctx.db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_fiveMinuteWatchdog"),
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick"),
    ]);
    const matchedCancelIds = new Set<string>(
      pendingCancelPkgs
        .filter((p) => p.channel === "douyin_online" && normalizeDoudianShopId(p.doudianShopId) === normalizedShop)
        .map((p) => p._id),
    );
    const extraShipPkgIds = [...new Set(scheduledShips.map((s) => s.packageId).filter((pid): pid is string => Boolean(pid) && !matchedCancelIds.has(pid)))];
    if (extraShipPkgIds.length > 0) {
      const extraPkgs = await getManyByIds<OrderPackageDoc>(ctx.db, COLLECTIONS.ORDER_PACKAGES, extraShipPkgIds);
      for (const p of extraPkgs.values()) {
        if (p.channel === "douyin_online" && normalizeDoudianShopId(p.doudianShopId) === normalizedShop && (p.status === "cancelled_full" || p.status === "cancelled_made" || Boolean(p.earlyRefundPendingAt))) {
          matchedCancelIds.add(p._id);
        }
      }
    }
    const prevRiskPaused = readConfigValue<boolean>(prevHbDoc, "riskPaused", false);
    const prevRiskPausedSinceAt = readConfigValue<unknown>(prevHbDoc, "riskPausedSinceAt", undefined);
    // Anchor riskPausedSinceAt exclusively to cloud server `now` on state transition (ignore client wall clock).
    const riskPausedSinceAt = riskPaused
      ? (prevRiskPaused && typeof prevRiskPausedSinceAt === "number" && Number.isFinite(prevRiskPausedSinceAt) && prevRiskPausedSinceAt > 0
          ? prevRiskPausedSinceAt
          : now)
      : null;
    const prevCriticalHaltReason = readConfigValue<string>(prevHbDoc, "criticalHaltReason", "");
    const prevCriticalHaltAt = readConfigValue<unknown>(prevHbDoc, "criticalHaltAt", undefined) ?? readConfigValue<unknown>(prevHbDoc, "criticalHaltSinceAt", undefined);
    // Anchor criticalHaltAt exclusively to cloud server `now` on state transition or reason escalation (ignore client wall clock).
    const sameCriticalHaltReason = Boolean(criticalHaltReason) && criticalHaltReason === prevCriticalHaltReason;
    const criticalHaltAt = criticalHaltReason
      ? (sameCriticalHaltReason && typeof prevCriticalHaltAt === "number" && Number.isFinite(prevCriticalHaltAt) && prevCriticalHaltAt > 0
          ? prevCriticalHaltAt
          : now)
      : null;
    const prevAutopilotEnabled = readConfigValue<unknown>(prevHbDoc, "autopilotEnabled", undefined);
    const prevAutopilotDisabledSinceAt = readConfigValue<unknown>(prevHbDoc, "autopilotDisabledSinceAt", undefined);
    const autopilotDisabledSinceAt = autopilotEnabled
      ? null
      : (prevAutopilotEnabled === false && typeof prevAutopilotDisabledSinceAt === "number" && Number.isFinite(prevAutopilotDisabledSinceAt) && prevAutopilotDisabledSinceAt > 0
          ? prevAutopilotDisabledSinceAt
          : now);
    await mergeSystemConfig(
      ctx.db,
      "workstationHeartbeat",
      {
        shopId,
        phase,
        autopilotEnabled,
        autopilotDisabledSinceAt,
        running,
        riskPaused,
        riskPausedSinceAt,
        ...(!riskPaused || riskPausedSinceAt !== prevRiskPausedSinceAt
          ? {
              riskPauseAlertedSinceAt: null,
              riskPauseSmsAlertedSinceAt: null,
              riskPauseWebhookAlertedSinceAt: null,
              riskPauseSmsLastAlertedAt: null,
              riskPauseWebhookLastAlertedAt: null,
            }
          : {}),
        riskReason,
        criticalHaltReason: criticalHaltReason || null,
        criticalHaltAt,
        criticalHaltSinceAt: criticalHaltAt,
        ...(!criticalHaltReason || criticalHaltAt !== prevCriticalHaltAt
          ? {
              criticalHaltAlertedAt: null,
              criticalHaltSmsAlertedAt: null,
              criticalHaltWebhookAlertedAt: null,
              criticalHaltSmsLastAlertedAt: null,
              criticalHaltWebhookLastAlertedAt: null,
            }
          : {}),
        hasAlertWebhook,
        ...(hasPendingConfirmFields ? { pendingHumanConfirmCount, pendingHumanConfirmOldestAt } : {}),
        ...(hasAlertDeliveryFields ? { alertDeliveryFailed, alertDeliveryError } : {}),
        lastHeartbeatAt: now,
        updatedAt: now,
      },
      now,
      undefined,
      "workstation",
    );
    const readLastOkAt = (doc: SystemConfigDoc | null): number | null => {
      const raw = readConfigValue<unknown>(doc, "lastSucceededAt", null);
      return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : null;
    };
    const cloudCron = {
      fiveMinuteWatchdogLastOkAt: readLastOkAt(watchdogCronDoc),
      dispatchTickLastOkAt: readLastOkAt(dispatchCronDoc),
    };
    return { ok: true, shopId, lastHeartbeatAt: now, pendingCancelPickupCount: matchedCancelIds.size, pendingCancelPickupPackageIds: [...matchedCancelIds].slice(0, 50), cloudCron };
  },
  "admin.listDeadLetters": async ({ ctx, now }, p) => {
    await requireAdminSession(ctx, now);
    const items = await listOpenDeadLetters(ctx.db, optionalBoundedInt(p.limit, "limit", 1, 200) ?? 50);
    return { items, count: items.length };
  },
  "admin.resolveDeadLetter": auditedAdmin("admin.resolveDeadLetter", async ({ ctx, now }, p, adm) => {
    const id = requireString(p.id, "id", 120);
    return { data: await resolveDeadLetter(ctx.db, { id, resolvedBy: adm.sub, note: optionalString(p.note, "note", 300), nowUtcMs: now }), targetId: id, summary: `归档外部死信 ${id}` };
  }),
} satisfies RouteMap;
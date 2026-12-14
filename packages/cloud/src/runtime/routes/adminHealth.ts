import { COLLECTIONS, normalizeDoudianShopId, redactSensitiveText, resolveEnvStageFromEnv, type OrderPackageDoc, type ShipmentDoc, type SystemConfigDoc } from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig, mergeSystemConfig, readConfigValue } from "../../kit/config.ts";
import { getManyByIds } from "../../kit/db.ts";
import { optionalBoundedInt, optionalString, requireString } from "../../kit/parse.ts";
import { listOpenDeadLetters, resolveDeadLetter, runSystemHealthCheck } from "../../kit/resilience.ts";
import * as governance from "../../services/governance.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import type { RouteMap } from "./types.ts";

export const adminHealthRoutes: RouteMap = {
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
    const normalizedShop = normalizeDoudianShopId(shopId);
    const [prevHbDoc, pendingCancelPkgs, scheduledShips] = await Promise.all([
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat"),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", aftersaleState: "cancel_pickup_pending" }),
      ctx.db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { status: "pickup_scheduled" }),
    ]);
    const matchedCancelIds = new Set(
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
    const incomingRiskPausedAt = typeof p.riskPausedAt === "number" && Number.isSafeInteger(p.riskPausedAt) && p.riskPausedAt > 0
      ? Math.min(p.riskPausedAt, now)
      : undefined;
    const riskPausedSinceAt = riskPaused
      ? (incomingRiskPausedAt ?? (prevRiskPaused && typeof prevRiskPausedSinceAt === "number" ? prevRiskPausedSinceAt : now))
      : null;
    const prevCriticalHaltReason = readConfigValue<string>(prevHbDoc, "criticalHaltReason", "");
    const prevCriticalHaltAt = readConfigValue<unknown>(prevHbDoc, "criticalHaltAt", undefined) ?? readConfigValue<unknown>(prevHbDoc, "criticalHaltSinceAt", undefined);
    const rawIncomingHaltAt = p.criticalHaltSinceAt ?? p.criticalHaltAt;
    const incomingCriticalHaltAt = typeof rawIncomingHaltAt === "number" && Number.isSafeInteger(rawIncomingHaltAt) && rawIncomingHaltAt > 0
      ? Math.min(rawIncomingHaltAt, now)
      : undefined;
    const criticalHaltAt = criticalHaltReason
      ? (incomingCriticalHaltAt ?? (prevCriticalHaltReason && typeof prevCriticalHaltAt === "number" ? prevCriticalHaltAt : now))
      : null;
    await mergeSystemConfig(
      ctx.db,
      "workstationHeartbeat",
      {
        shopId,
        phase,
        autopilotEnabled,
        running,
        riskPaused,
        riskPausedSinceAt,
        ...(!riskPaused || riskPausedSinceAt !== prevRiskPausedSinceAt ? { riskPauseAlertedSinceAt: null, riskPauseSmsAlertedSinceAt: null, riskPauseWebhookAlertedSinceAt: null } : {}),
        riskReason,
        criticalHaltReason: criticalHaltReason || null,
        criticalHaltAt,
        criticalHaltSinceAt: criticalHaltAt,
        ...(!criticalHaltReason || criticalHaltAt !== prevCriticalHaltAt ? { criticalHaltAlertedAt: null, criticalHaltSmsAlertedAt: null, criticalHaltWebhookAlertedAt: null } : {}),
        hasAlertWebhook,
        lastHeartbeatAt: now,
        updatedAt: now,
      },
      now,
      undefined,
      "workstation",
    );
    return { ok: true, shopId, lastHeartbeatAt: now, pendingCancelPickupCount: matchedCancelIds.size };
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
};
import { COLLECTIONS, redactSensitiveText, resolveEnvStageFromEnv, type OrderPackageDoc, type SystemConfigDoc } from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig, mergeSystemConfig, readConfigValue } from "../../kit/config.ts";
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
    const report = await runSystemHealthCheck(ctx.db, { nowUtcMs: now, currentMonthSalesFen: await governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId) });
    return {
      ...report,
      envStage: ctx.envStage ?? resolveEnvStageFromEnv(process.env),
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
    const hasAlertWebhook = p.hasAlertWebhook === true;
    const [prevHbDoc, pendingCancelPkgs] = await Promise.all([
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat"),
      ctx.db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { aftersaleState: "cancel_pickup_pending" }),
    ]);
    const prevRiskPaused = readConfigValue<boolean>(prevHbDoc, "riskPaused", false);
    const prevRiskPausedSinceAt = readConfigValue<unknown>(prevHbDoc, "riskPausedSinceAt", undefined);
    const riskPausedSinceAt = riskPaused
      ? (prevRiskPaused && typeof prevRiskPausedSinceAt === "number" ? prevRiskPausedSinceAt : now)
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
        ...(!riskPaused ? { riskPauseAlertedSinceAt: null } : {}),
        riskReason,
        hasAlertWebhook,
        lastHeartbeatAt: now,
        updatedAt: now,
      },
      now,
      undefined,
      "workstation",
    );
    return { ok: true, shopId, lastHeartbeatAt: now, pendingCancelPickupCount: pendingCancelPkgs.length };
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
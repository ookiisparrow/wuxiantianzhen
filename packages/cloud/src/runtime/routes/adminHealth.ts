import type { AdminHealthCheckResponse, DeadLetterItemView, HealthCheckItemView } from "@wxtz/shared";
import { optionalBoundedInt, optionalString, requireString } from "../../kit/parse.ts";
import { listOpenDeadLetters } from "../../kit/resilience.ts";
import { recordAdminWorkstationHeartbeat, resolveAdminDeadLetter, runAdminSystemHealthCheck } from "../../services/adminHealthService.ts";
import { replayWeChatShippingDeadLetter } from "../../services/fulfillment/sharedHelpers.ts";
import { computeCurrentMonthSalesFen } from "../../services/governance.ts";
import { mapObjects, pickScalars, pickStrArr, sanitizeAdminBag } from "../projection.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import { defineRoutes } from "./types.ts";

const finiteOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const projectHealthItem = (it: HealthCheckItemView): HealthCheckItemView => ({
  ...pickScalars(it, "status summary"),
  metrics: sanitizeAdminBag(it.metrics),
});
const projectHealthCheck = (r: AdminHealthCheckResponse): AdminHealthCheckResponse => ({
  ...pickScalars(r, "healthy status checkedAt envStage envId"),
  checks: {
    ledgerReconcile: projectHealthItem(r.checks.ledgerReconcile),
    cloudCrons: projectHealthItem(r.checks.cloudCrons),
    deadLetters: projectHealthItem(r.checks.deadLetters),
    manualBacklog: projectHealthItem(r.checks.manualBacklog),
    analyticsFreshness: projectHealthItem(r.checks.analyticsFreshness),
    doudianSlots: projectHealthItem(r.checks.doudianSlots),
    taxHeadroom: projectHealthItem(r.checks.taxHeadroom),
    workstationHeartbeat: projectHealthItem(r.checks.workstationHeartbeat),
  },
});
const projectDeadLetter = (it: DeadLetterItemView): DeadLetterItemView => ({
  ...pickScalars(it, "id service operation targetId errorMessage retryCount status createdAt updatedAt resolvedBy resolvedAt resolutionNote"),
  ...(it.payload !== undefined ? { payload: sanitizeAdminBag(it.payload) } : {}),
});

export const adminHealthRoutes = defineRoutes({
  "admin.systemHealthCheck": async ({ ctx, now }) => {
    await requireAdminSession(ctx, now);
    return projectHealthCheck(await runAdminSystemHealthCheck(ctx.db, { nowUtcMs: now, ctxEnvStage: ctx.envStage, ctxEnvId: ctx.envId, ctxLegalEntityId: ctx.legalEntityId, computeMonthSalesFen: (id) => computeCurrentMonthSalesFen(ctx.db, now, id) }));
  },
  "admin.workstationHeartbeat": async ({ ctx, now }, p) => {
    await requireAdminSession(ctx, now);
    const res = await recordAdminWorkstationHeartbeat(ctx.db, p, now);
    return {
      ok: true as const,
      ...pickScalars(res, "shopId lastHeartbeatAt pendingCancelPickupCount"),
      pendingCancelPickupPackageIds: pickStrArr(res.pendingCancelPickupPackageIds),
      cloudCron: { fiveMinuteWatchdogLastOkAt: finiteOrNull(res.cloudCron.fiveMinuteWatchdogLastOkAt), dispatchTickLastOkAt: finiteOrNull(res.cloudCron.dispatchTickLastOkAt) },
    };
  },
  "admin.listDeadLetters": async ({ ctx, now }, p) => {
    await requireAdminSession(ctx, now);
    const items = mapObjects(await listOpenDeadLetters(ctx.db, optionalBoundedInt(p.limit, "limit", 1, 200) ?? 50), projectDeadLetter);
    return { items, count: items.length };
  },
  "admin.resolveDeadLetter": auditedAdmin("admin.resolveDeadLetter", async ({ ctx, now }, p, adm) => {
    const id = requireString(p.id, "id", 120), note = optionalString(p.note, "note", 300);
    const data = projectDeadLetter(await resolveAdminDeadLetter(ctx.db, {
      id, resolvedBy: adm.sub, note, nowUtcMs: now,
      replayWeChatShipping: (rec) => replayWeChatShippingDeadLetter(ctx.db, { targetId: rec.targetId, payload: rec.payload, shippingPort: ctx.ports.shipping, nowUtcMs: now }),
    }));
    return { data, targetId: id, summary: `重放并处理外部死信 ${id}${data.resolutionNote ? `（${data.resolutionNote}）` : ""}` };
  }),
});

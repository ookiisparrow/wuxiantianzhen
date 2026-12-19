import { optionalBoundedInt, optionalString, requireString } from "../../kit/parse.ts";
import { listAdminDeadLetters, recordAdminWorkstationHeartbeat, resolveAdminDeadLetter, runAdminSystemHealthCheck } from "../../services/adminHealthService.ts";
import { computeCurrentMonthSalesFen } from "../../services/governance.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import { defineRoutes } from "./types.ts";

export const adminHealthRoutes = defineRoutes({
  "admin.systemHealthCheck": async ({ ctx, now }) => { await requireAdminSession(ctx, now); return runAdminSystemHealthCheck(ctx.db, { nowUtcMs: now, ctxEnvStage: ctx.envStage, ctxEnvId: ctx.envId, ctxLegalEntityId: ctx.legalEntityId, computeMonthSalesFen: (id) => computeCurrentMonthSalesFen(ctx.db, now, id) }); },
  "admin.workstationHeartbeat": async ({ ctx, now }, p) => { await requireAdminSession(ctx, now); return recordAdminWorkstationHeartbeat(ctx.db, p, now); },
  "admin.listDeadLetters": async ({ ctx, now }, p) => { await requireAdminSession(ctx, now); const items = await listAdminDeadLetters(ctx.db, optionalBoundedInt(p.limit, "limit", 1, 200) ?? 50); return { items, count: items.length }; },
  "admin.resolveDeadLetter": auditedAdmin("admin.resolveDeadLetter", async ({ ctx, now }, p, adm) => { const id = requireString(p.id, "id", 120); return { data: await resolveAdminDeadLetter(ctx.db, { id, resolvedBy: adm.sub, note: optionalString(p.note, "note", 300), nowUtcMs: now }), targetId: id, summary: `归档外部死信 ${id}` }; }),
});

import { isAlertOutboxDeadLetter, replayOrClearAlertOutboxDeadLetter } from "../../kit/alertExit.ts";
import { optionalBoundedInt, optionalString, requireString } from "../../kit/parse.ts";
import { resolveDeadLetter, verifyGenericDeadLetterTerminalState } from "../../kit/resilience.ts";
import { listAdminDeadLetters, recordAdminWorkstationHeartbeat, runAdminSystemHealthCheck } from "../../services/adminHealthService.ts";
import { replayWeChatShippingDeadLetter } from "../../services/fulfillment/sharedHelpers.ts";
import { computeCurrentMonthSalesFen } from "../../services/governance.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import { defineRoutes } from "./types.ts";

export const adminHealthRoutes = defineRoutes({
  "admin.systemHealthCheck": async ({ ctx, now }) => { await requireAdminSession(ctx, now); return runAdminSystemHealthCheck(ctx.db, { nowUtcMs: now, ctxEnvStage: ctx.envStage, ctxEnvId: ctx.envId, ctxLegalEntityId: ctx.legalEntityId, computeMonthSalesFen: (id) => computeCurrentMonthSalesFen(ctx.db, now, id) }); },
  "admin.workstationHeartbeat": async ({ ctx, now }, p) => { await requireAdminSession(ctx, now); return recordAdminWorkstationHeartbeat(ctx.db, p, now); },
  "admin.listDeadLetters": async ({ ctx, now }, p) => { await requireAdminSession(ctx, now); const items = await listAdminDeadLetters(ctx.db, optionalBoundedInt(p.limit, "limit", 1, 200) ?? 50); return { items, count: items.length }; },
  "admin.resolveDeadLetter": auditedAdmin("admin.resolveDeadLetter", async ({ ctx, now }, p, adm) => {
    const id = requireString(p.id, "id", 120);
    const note = optionalString(p.note, "note", 300);
    const data = await resolveDeadLetter(ctx.db, {
      id,
      resolvedBy: adm.sub,
      note,
      nowUtcMs: now,
      onResolve: async (rec) => {
        if (rec.service === "wechat_shipping" || rec.operation === "upload_shipping_info") {
          return replayWeChatShippingDeadLetter(ctx.db, {
            targetId: rec.targetId,
            payload: rec.payload,
            shippingPort: ctx.ports.shipping,
            nowUtcMs: now,
          });
        }
        if (isAlertOutboxDeadLetter(rec)) {
          return replayOrClearAlertOutboxDeadLetter(ctx.db, {
            dlqId: rec.id,
            operation: rec.operation,
            targetId: rec.targetId,
            payload: rec.payload,
            resolvedBy: adm.sub,
            note,
            nowUtcMs: now,
          });
        }
        return verifyGenericDeadLetterTerminalState(ctx.db, rec);
      },
    });
    return { data, targetId: id, summary: `重放并处理外部死信 ${id}${data.resolutionNote ? `（${data.resolutionNote}）` : ""}` };
  }),
});

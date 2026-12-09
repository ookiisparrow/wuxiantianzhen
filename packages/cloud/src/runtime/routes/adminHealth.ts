import { DEFAULT_SETTINGS_VALUES, getTypedConfig } from "../../kit/config.ts";
import { optionalBoundedInt, optionalString, requireString } from "../../kit/parse.ts";
import { listOpenDeadLetters, resolveDeadLetter, runSystemHealthCheck } from "../../kit/resilience.ts";
import * as governance from "../../services/governance.ts";
import { auditedAdmin, requireAdminSession } from "./guards.ts";
import type { RouteMap } from "./types.ts";

export const adminHealthRoutes: RouteMap = {
  "admin.systemHealthCheck": async ({ ctx, now }) => {
    await requireAdminSession(ctx, now);
    const finCfg = await getTypedConfig(ctx.db, "finance");
    const legalEntityId =
      (typeof finCfg.legalEntityId === "string" && finCfg.legalEntityId.trim()) ||
      ctx.legalEntityId?.trim() ||
      DEFAULT_SETTINGS_VALUES.finance.legalEntityId;
    const currentMonthSalesFen = await governance.computeCurrentMonthSalesFen(ctx.db, now, legalEntityId);
    return runSystemHealthCheck(ctx.db, { nowUtcMs: now, currentMonthSalesFen });
  },

  "admin.listDeadLetters": async ({ ctx, now }, p) => {
    await requireAdminSession(ctx, now);
    const limit = optionalBoundedInt(p.limit, "limit", 1, 200) ?? 50;
    const items = await listOpenDeadLetters(ctx.db, limit);
    return { items, count: items.length };
  },

  "admin.resolveDeadLetter": auditedAdmin("admin.resolveDeadLetter", async ({ ctx, now }, p, adm) => {
    const id = requireString(p.id, "id", 120);
    const note = optionalString(p.note, "note", 300);
    const record = await resolveDeadLetter(ctx.db, { id, resolvedBy: adm.sub, note, nowUtcMs: now });
    return { data: record, targetId: id, summary: `归档外部死信 ${id}` };
  }),
};

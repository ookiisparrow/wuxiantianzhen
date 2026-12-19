import { reconcileStuckRefundingDocs } from "../../services/buyerMall.ts";
import { deliverWorkstationIncidentAlert, deliverWorkstationPulseAttention, runStuckRefundDrain as runStuckRefundDrainCore, type WorkstationIncidentAlertSpec } from "../../services/workstationPulseService.ts";
import type { CloudRequestContext } from "./types.ts";

export { deliverWorkstationIncidentAlert, deliverWorkstationPulseAttention, type WorkstationIncidentAlertSpec };
export const runStuckRefundDrain = (ctx: CloudRequestContext, now: number, maxDurationMs = 25_000) =>
  runStuckRefundDrainCore(ctx, now, reconcileStuckRefundingDocs, maxDurationMs);

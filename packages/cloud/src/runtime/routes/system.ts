import { ALL_COLLECTION_NAMES, formatCstCompactYmd, resolveEnvStageFromEnv } from "@wxtz/shared";
import { optionalBoundedInt } from "../../kit/parse.ts";
import * as mall from "../../services/buyerMall.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as fulfillmentSweeps from "../../services/fulfillment/sweeps.ts";
import * as governance from "../../services/governance.ts";
import * as systemOps from "../../services/systemOpsService.ts";
import { assertCronCaller, assertNotMiniProgramClient } from "./guards.ts";
import { deliverWorkstationIncidentAlert, deliverWorkstationPulseAttention, runStuckRefundDrain } from "./workstationPulse.ts";
import type { CloudRequestContext, RouteContext } from "./types.ts";
import { defineRoutes } from "./types.ts";

const cronRoute = <R>(fn: (rc: RouteContext, p: Record<string, unknown>) => Promise<R>) =>
  async (rc: RouteContext, p: Record<string, unknown>): Promise<R> => { await assertCronCaller(rc.ctx, rc.now); return fn(rc, p); };
const runDailySettle = (ctx: CloudRequestContext, now: number, forceFullScan: boolean) =>
  systemOps.executeDailySettleAndReconcile(ctx.db, { now, notifyPort: ctx.ports.notify, forceFullScan, sweepSettle: () => fulfillment.sweepSettleEligiblePackages(ctx.db, now) });
const runDailyDue = (ctx: CloudRequestContext, now: number) =>
  systemOps.executeDailyDueAndStockAlert(ctx.db, { now, fallbackLegalEntityId: ctx.legalEntityId, runDailyDueAndStockAlerts: (a) => governance.runDailyDueAndStockAlerts(ctx.db, now, { ...a, notifyPort: ctx.ports.notify }), sweepRestockWatch: () => governance.sweepRestockWatchNotifications(ctx.db, { notifyPort: ctx.ports.notify, now }) });

export const routes = defineRoutes({
  "system.health": async ({ ctx }) => ({
    ok: true, service: "wxtz-api", envStage: ctx.envStage ?? resolveEnvStageFromEnv(process.env),
    ...(ctx.envId ? { envId: ctx.envId } : {}), collections: ALL_COLLECTION_NAMES.length,
  }),
  "webhook.wxpay": async ({ ctx, now }, payload) => {
    assertNotMiniProgramClient(ctx);
    return systemOps.handleWxPayWebhookRoute(ctx.db, {
      now, invocationSource: ctx.invocationSource, webhookSecrets: ctx.webhookSecrets, wxpayMchId: ctx.wxpayMchId, payload,
      resolvePendingRefund: ({ refundId, wxRefundIdHint }) => mall.resolvePendingRefundByAdmin(ctx.db, { refundId, adminUserId: "wxpay_refund_webhook", approve: true, paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics, confirmedFromWebhook: true, wxRefundIdHint, nowUtcMs: now }),
      raiseRefundFailedAlert: (refDoc, msg) => mall.raiseRefundFailedAlert(ctx.db, refDoc, msg, now),
      handleWxPaySuccess: ({ orderId, wxTransactionId }) => mall.handleWxPaySuccessWebhook(ctx.db, { orderId, wxTransactionId, nowUtcMs: now }),
    });
  },
  "webhook.kuaidi100": async ({ ctx, now }, payload) => {
    assertNotMiniProgramClient(ctx);
    const n = systemOps.verifyAndNormalizeKuaidi100Webhook({ invocationSource: ctx.invocationSource, kuaidi100Salt: ctx.webhookSecrets?.kuaidi100Salt, payload });
    return fulfillment.handleKuaidi100Webhook(ctx.db, { ...n, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now });
  },
  "cron.dispatchTick": cronRoute(({ ctx, now }, p) =>
    systemOps.runDispatchTickCron(ctx.db, { now, maxWaitingPerTick: optionalBoundedInt(p.maxWaitingPerTick, "maxWaitingPerTick", 1, 500), notifyPort: ctx.ports.notify, dispatchTick: (params) => dispatch.dispatchPoolTick(ctx.db, params) }),
  ),
  "cron.fiveMinuteWatchdog": cronRoute(({ ctx, now, requestId }) =>
    systemOps.runFiveMinuteWatchdog(ctx.db, {
      now, requestId, envStage: ctx.envStage, isProdEnv: ctx.envStage === "prod" || process.env.NODE_ENV === "production", notifyPort: ctx.ports.notify,
      runOffers: (dc) => dispatch.sweepOffersAndStalledPackages(ctx.db, now, { notifyPort: ctx.ports.notify, ...(typeof dc.stallPingHours === "number" ? { stallPingHours: dc.stallPingHours } : {}), ...(typeof dc.stallReclaimHours === "number" ? { stallReclaimHours: dc.stallReclaimHours } : {}) }),
      runSla: () => fulfillment.sweepPhotoReviewSla(ctx.db, now),
      runUnpaidOrders: () => mall.sweepExpiredUnpaidOrders(ctx.db, now, { paymentPort: ctx.ports.payment }),
      runSmsReminders: () => governance.sweepOfferPreExpirySmsReminders(ctx.db, ctx.ports.notify, now),
      runPickupRetries: () => fulfillment.sweepUnscheduledMpPickups(ctx.db, ctx.ports.logistics, now),
      runOverdueMpPickups: () => fulfillmentSweeps.sweepOverdueMpPickups(ctx.db, ctx.ports.logistics, now),
      runSelfShipAutoConfirm: () => fulfillmentSweeps.sweepOverdueSelfShipAutoConfirm(ctx.db, now),
      runWxShippingRetries: () => fulfillment.sweepPendingWeChatShippingUploads(ctx.db, ctx.ports.shipping, now),
      runStuckRefunds: () => runStuckRefundDrain(ctx, now, 25_000),
      deliverIncidentAlert: (input) => deliverWorkstationIncidentAlert({ ctx, now, ...input }),
      deliverPulseAttention: (params) => deliverWorkstationPulseAttention({ ctx, now, ...params }),
      runDispatchTick: (dc, dispatchWindow) => dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, notifyPort: ctx.ports.notify, ...(typeof dc.miniappHorizonDays === "number" ? { mpHorizonDays: dc.miniappHorizonDays } : {}), ...(typeof dc.douyinHorizonDays === "number" ? { liveHorizonDays: dc.douyinHorizonDays } : {}), ...(typeof dc.offerWindowMin === "number" ? { offerWindowMin: dc.offerWindowMin } : {}), dispatchWindow }),
      runDailySettle: () => runDailySettle(ctx, now, false),
      runDailyDue: () => runDailyDue(ctx, now),
      runWeeklyGovernance: () => governance.runWeeklyGovernance(ctx.db, now),
    }),
  ),
  "cron.dailySettleAndReconcile": cronRoute(({ ctx, now }, p) =>
    systemOps.runTrackedCronJob(ctx.db, {
      now, notifyPort: ctx.ports.notify, jobKey: "dailySettleAndReconcile", periodKey: formatCstCompactYmd(now),
      partialFailureReason: (r) => r.failedCount > 0 ? `settle_failed:${r.failedCount}` : r.mismatches.length > 0 ? `reconcile_mismatch:${r.mismatches.length}` : r.analyticsError ? `analytics_error:${r.analyticsError}` : undefined,
    }, () => runDailySettle(ctx, now, p.forceFullScan === true)),
  ),
  "cron.dailyDueAndStockAlert": cronRoute(({ ctx, now }) =>
    systemOps.runTrackedCronJob(ctx.db, {
      now, notifyPort: ctx.ports.notify, jobKey: "dailyDueAndStockAlert", periodKey: formatCstCompactYmd(now),
      partialFailureReason: (r) => (r.restockWatch.failedCount > 0 ? `restock_watch_failed:${r.restockWatch.failedCount}` : undefined),
    }, () => runDailyDue(ctx, now)),
  ),
  "cron.weeklyGovernance": cronRoute(({ ctx, now }) =>
    systemOps.runTrackedCronJob(ctx.db, { now, notifyPort: ctx.ports.notify, jobKey: "weeklyGovernance", periodKey: systemOps.currentCstMondayCompactYmd(now) }, () => governance.runWeeklyGovernance(ctx.db, now)),
  ),
});

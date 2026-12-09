import {
  AppError, COLLECTIONS, ERROR_CODES, formatCstCompactYmd,
  type PaymentDoc, type RefundDoc, type SystemConfigDoc, type UserDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, sendDedupAdminUrgentSms } from "../../kit/alerts.ts";
import { computeAndPersistAnalyticsSnapshot } from "../../kit/analytics.ts";
import { getTypedConfig, mergeSystemConfig, readConfigValue } from "../../kit/config.ts";
import { paymentId } from "../../kit/ids.ts";
import { reconcileAllWeaverAccounts } from "../../kit/ledger.ts";
import { optionalBoundedInt, requirePlainObject, requireString } from "../../kit/parse.ts";
import { recordDeadLetter } from "../../kit/resilience.ts";
import { releaseExpiredReservations } from "../../kit/stockLock.ts";
import { transitionDoc } from "../../kit/transition.ts";
import {
  normalizeKuaidi100WebhookPayload, verifyAndDecryptWxPayV3EnvelopeWithKeys,
  verifyKuaidi100Signature, type WxPayWebhookVerifierKey,
} from "../../ports/index.ts";
import * as mall from "../../services/buyerMall.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as governance from "../../services/governance.ts";
import { assertCronCaller, assertNotMiniProgramClient } from "./guards.ts";
import { getConfigString } from "./helpers.ts";
import type { RouteHandler, RouteMap } from "./types.ts";

const errMsgOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason));
const trimmedStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const cronRoute = (fn: RouteHandler): RouteHandler => async (rc, p) => { await assertCronCaller(rc.ctx, rc.now); return fn(rc, p); };

export const routes: RouteMap = {
  "webhook.wxpay": async ({ ctx, now }, payload) => {
    assertNotMiniProgramClient(ctx);
    const legacyKeys = ctx.webhookSecrets?.wxpayLegacyKeys ?? [];
    const mustVerify =
      ctx.invocationSource !== "internal" || Boolean(ctx.webhookSecrets?.wxpayPlatformPublicKeyPem) ||
      Boolean(ctx.webhookSecrets?.wxpayApiV3Key) || legacyKeys.length > 0 ||
      payload.rawBody !== undefined || payload.headers !== undefined;

    let orderId: string;
    let wxTransactionId: string;
    if (mustVerify) {
      const pubPem = ctx.webhookSecrets?.wxpayPlatformPublicKeyPem ?? "";
      const apiV3Key = ctx.webhookSecrets?.wxpayApiV3Key ?? "";
      const verifierKeys: WxPayWebhookVerifierKey[] = [
        ...(pubPem && apiV3Key ? [{ ...(ctx.wxpayMchId ? { mchId: ctx.wxpayMchId } : {}), platformPublicKeyPem: pubPem, apiV3Key }] : []),
        ...legacyKeys.filter((lk) => lk.platformPublicKeyPem && lk.apiV3Key),
      ];
      if (verifierKeys.length === 0) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");

      const { eventType, decrypted: dec } = verifyAndDecryptWxPayV3EnvelopeWithKeys({
        headers: (payload.headers as Record<string, string | undefined>) ?? {},
        rawBody: typeof payload.rawBody === "string" ? payload.rawBody : "",
        keys: verifierKeys, nowUtcMs: now,
      });

      if (eventType?.startsWith("REFUND.")) {
        const outRefundNo = trimmedStr(dec.out_refund_no);
        const refundStatus = trimmedStr(dec.refund_status);
        let handled: { refundId: string; refundStatus: RefundDoc["status"] } | undefined;
        const refDoc = outRefundNo ? await ctx.db.get<RefundDoc>(COLLECTIONS.REFUNDS, outRefundNo) : null;
        if (refDoc?.status === "refunding") {
          if (eventType === "REFUND.SUCCESS" || refundStatus === "SUCCESS") {
            const amt = dec.amount && typeof dec.amount === "object" && !Array.isArray(dec.amount) ? (dec.amount as Record<string, unknown>) : undefined;
            const refundFen = typeof amt?.refund === "number" && Number.isSafeInteger(amt.refund) ? amt.refund : undefined;
            if (refundFen !== refDoc.amountFen) {
              throw new AppError(
                ERROR_CODES.FORBIDDEN,
                `微信退款回调金额不匹配 (回调 ${refundFen ?? "missing"} 分 != 退款单 ${refDoc.amountFen} 分)`,
              );
            }
            const decOutTradeNo = trimmedStr(dec.out_trade_no);
            const payDoc = await ctx.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(refDoc.orderId));
            if (decOutTradeNo) {
              const matchesOrder = (payDoc?.outTradeNo && decOutTradeNo === payDoc.outTradeNo) || decOutTradeNo.replace(/^WXTZ_/, "") === refDoc.orderId;
              if (!matchesOrder) {
                throw new AppError(ERROR_CODES.FORBIDDEN, `微信退款回调原商户订单号不匹配 (${decOutTradeNo} != ${refDoc.orderId})`);
              }
            }
            const decMchId = trimmedStr(dec.mchid);
            if (decMchId && payDoc?.mchId && payDoc.mchId !== "MCH_DEFAULT" && decMchId !== payDoc.mchId) {
              throw new AppError(ERROR_CODES.FORBIDDEN, `微信退款回调商户号与支付单不匹配 (${decMchId} != ${payDoc.mchId})`);
            }
            const upd = await mall.resolvePendingRefundByAdmin(ctx.db, {
              refundId: refDoc._id,
              adminUserId: "wxpay_refund_webhook",
              approve: true,
              paymentPort: ctx.ports.payment,
              logisticsPort: ctx.ports.logistics,
              confirmedFromWebhook: true,
              wxRefundIdHint: trimmedStr(dec.refund_id) || undefined,
              nowUtcMs: now,
            }).catch(async (err: unknown) => {
              await recordDeadLetter(ctx.db, {
                service: "wxpay",
                operation: "refund_webhook_resolve",
                targetId: refDoc._id,
                errorMessage: errMsgOf(err),
                nowUtcMs: now,
              }).catch(() => {});
              return null;
            });
            if (upd) handled = { refundId: upd._id, refundStatus: upd.status };
          } else if (eventType === "REFUND.ABNORMAL" || eventType === "REFUND.CLOSED" || refundStatus === "ABNORMAL" || refundStatus === "CLOSED") {
            const tr = await transitionDoc(ctx.db, COLLECTIONS.REFUNDS, refDoc, "failed", { completedAt: now }, now);
            if (tr.moved && tr.doc) handled = { refundId: tr.doc._id, refundStatus: tr.doc.status };
          }
        }
        return { ignoredEventType: eventType, ...(handled ? { refundHandled: handled } : {}) };
      }

      if (eventType && eventType !== "TRANSACTION.SUCCESS") return { ignoredEventType: eventType };

      const outTradeNo = trimmedStr(dec.out_trade_no);
      const transactionId = trimmedStr(dec.transaction_id);
      const tradeState = typeof dec.trade_state === "string" ? dec.trade_state.trim() : undefined;
      if (!outTradeNo || !transactionId) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调缺少交易单号 out_trade_no 或 transaction_id");
      if (tradeState !== "SUCCESS") return { ignoredTradeState: tradeState ?? "UNKNOWN" };

      orderId = outTradeNo.replace(/^WXTZ_/, "");
      wxTransactionId = transactionId;
      const payDoc = await ctx.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(orderId));
      if (payDoc) {
        const amt = dec.amount && typeof dec.amount === "object" && !Array.isArray(dec.amount) ? (dec.amount as Record<string, unknown>) : undefined;
        const paidTotal = typeof amt?.total === "number" && Number.isSafeInteger(amt.total) ? amt.total : undefined;
        if (paidTotal === undefined) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付交易回调缺少实付金额 amount.total");
        if (paidTotal !== payDoc.amountFen) throw new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调实付金额不匹配 (回调 ${paidTotal} 分 != 订单 ${payDoc.amountFen} 分)`);
        const decMchId = trimmedStr(dec.mchid);
        if (decMchId && payDoc.mchId && payDoc.mchId !== "MCH_DEFAULT" && decMchId !== payDoc.mchId) {
          throw new AppError(ERROR_CODES.FORBIDDEN, `微信支付回调商户号与支付单不匹配 (${decMchId} != ${payDoc.mchId})`);
        }
      }
    } else {
      orderId = requireString(payload.orderId, "orderId", 80);
      wxTransactionId = requireString(payload.wxTransactionId, "wxTransactionId", 128);
    }
    return mall.handleWxPaySuccessWebhook(ctx.db, { orderId, wxTransactionId, nowUtcMs: now });
  },

  "webhook.kuaidi100": async ({ ctx, now }, payload) => {
    assertNotMiniProgramClient(ctx);
    const mustVerify = ctx.invocationSource !== "internal" || Boolean(ctx.webhookSecrets?.kuaidi100Salt) || payload.sign !== undefined || payload.paramRaw !== undefined;
    let effectivePayload: Record<string, unknown>;
    if (mustVerify) {
      const salt = ctx.webhookSecrets?.kuaidi100Salt ?? "";
      if (!salt) throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调验签盐值未配置，拒绝未验签请求");
      const paramRaw = typeof payload.paramRaw === "string" ? payload.paramRaw : typeof payload.param === "string" ? payload.param : "";
      verifyKuaidi100Signature({ paramRaw, sign: typeof payload.sign === "string" ? payload.sign : "", salt });
      try {
        effectivePayload = requirePlainObject(JSON.parse(paramRaw) as unknown, "param");
      } catch (err: unknown) {
        if (err instanceof AppError) throw err;
        throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调报文 param 非法 JSON");
      }
    } else {
      effectivePayload = payload;
    }
    const n = normalizeKuaidi100WebhookPayload(effectivePayload);
    return fulfillment.handleKuaidi100Webhook(ctx.db, {
      packageId: n.packageId, taskId: n.taskId, orderId: n.orderId, state: n.state, trackingNo: n.trackingNo,
      carrierCode: n.carrierCode, shippingCostFen: n.shippingCostFen,
      logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now,
    });
  },

  "cron.dispatchTick": cronRoute(async ({ ctx, now }, p) => {
    const dispCfg = await getTypedConfig(ctx.db, "dispatch");
    const mpHorizonDays = typeof dispCfg.miniappHorizonDays === "number" ? dispCfg.miniappHorizonDays : undefined;
    const liveHorizonDays = typeof dispCfg.douyinHorizonDays === "number" ? dispCfg.douyinHorizonDays : undefined;
    const maxWaitingPerTick = optionalBoundedInt(p.maxWaitingPerTick, "maxWaitingPerTick", 1, 500);
    const dispatchWindow =
      typeof dispCfg.dispatchStart === "string" && dispCfg.dispatchStart && typeof dispCfg.dispatchEnd === "string" && dispCfg.dispatchEnd
        ? { start: dispCfg.dispatchStart, end: dispCfg.dispatchEnd }
        : undefined;
    return dispatch.dispatchPoolTick(ctx.db, {
      nowUtcMs: now,
      ...(mpHorizonDays !== undefined ? { mpHorizonDays } : {}),
      ...(liveHorizonDays !== undefined ? { liveHorizonDays } : {}),
      ...(maxWaitingPerTick !== undefined ? { maxWaitingPerTick } : {}),
      ...(dispatchWindow ? { dispatchWindow } : {}),
    });
  }),

  "cron.fiveMinuteWatchdog": cronRoute(async ({ ctx, now, requestId }) => {
    const dispCfg = await getTypedConfig(ctx.db, "dispatch");
    const tasks = [
      ["offers", () => dispatch.sweepOffersAndStalledPackages(ctx.db, now, {
        ...(typeof dispCfg.stallPingHours === "number" ? { stallPingHours: dispCfg.stallPingHours } : {}),
        ...(typeof dispCfg.stallReclaimHours === "number" ? { stallReclaimHours: dispCfg.stallReclaimHours } : {}),
      })],
      ["stock", () => releaseExpiredReservations(ctx.db, now)],
      ["sla", () => fulfillment.sweepPhotoReviewSla(ctx.db, now)],
      ["unpaidOrders", () => mall.sweepExpiredUnpaidOrders(ctx.db, now)],
      ["smsReminders", () => governance.sweepOfferPreExpirySmsReminders(ctx.db, ctx.ports.notify, now)],
      ["pickupRetries", () => fulfillment.sweepUnscheduledMpPickups(ctx.db, ctx.ports.logistics, now)],
      ["wxShippingRetries", () => fulfillment.sweepPendingWeChatShippingUploads(ctx.db, ctx.ports.shipping, now)],
      ["stuckRefunds", () => mall.reconcileStuckRefundingDocs(ctx.db, ctx.ports.payment, now, { logisticsPort: ctx.ports.logistics })],
    ] as const;

    const settled = await Promise.allSettled(tasks.map(([, fn]) => fn()));
    const out: Record<string, unknown> = {};
    const errors: Record<string, string> = {};
    for (let i = 0; i < tasks.length; i++) {
      const name = tasks[i]![0];
      const res = settled[i]!;
      if (res.status === "fulfilled") { out[name] = res.value; continue; }
      const message = errMsgOf(res.reason);
      errors[name] = message;
      out[name] = { error: message };
      console.error(JSON.stringify({
        level: "error", service: "wxtz-api", requestId, action: "cron.fiveMinuteWatchdog", subtask: name, message,
        ...(res.reason instanceof Error && res.reason.stack ? { stack: res.reason.stack } : {}),
      }));
    }
    if (Object.keys(errors).length > 0) out.errors = errors;
    return out;
  }),

  "cron.dailySettleAndReconcile": cronRoute(async ({ ctx, now }, p) => {
    const settle = await fulfillment.sweepSettleEligiblePackages(ctx.db, now);
    const rec = await reconcileAllWeaverAccounts(
      ctx.db,
      undefined,
      { incremental: true, nowUtcMs: now, forceFullScan: p.forceFullScan === true },
    );
    await computeAndPersistAnalyticsSnapshot(ctx.db, now).catch(() => null);
    const ymd = formatCstCompactYmd(now);

    await mergeSystemConfig(ctx.db, "dailyReconcile", {
      ymd, reconciledAt: now, ok: rec.ok, settledReadyCount: settle.settledReadyCount, failedCount: settle.failedCount,
      reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches,
    }, now, undefined, "system_cron");

    let alertNotificationId: string | undefined;
    let alertSmsSent = false;
    if (!rec.ok || rec.mismatches.length > 0) {
      alertNotificationId = await emitAdminSystemAlert(ctx.db, {
        alertId: `alert_reconcile_${ymd}`, scene: "daily_reconcile_mismatch", nowUtcMs: now,
        payload: { ymd, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches },
      });
      const finCfg = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "finance");
      const alertPhone = trimmedStr(
        readConfigValue<unknown>(finCfg, "reconcileAlertPhone", undefined) ??
        readConfigValue<unknown>(finCfg, "taxAlertPhone", undefined) ??
        process.env.WXTZ_ALERT_PHONE,
      );
      if (alertPhone) {
        alertSmsSent = await sendDedupAdminUrgentSms(ctx.db, {
          dedupId: `alert_reconcile_sms_${ymd}`, scene: "daily_reconcile_mismatch_sms",
          payload: { ymd, mismatchCount: rec.mismatches.length }, phone: alertPhone,
          templateCode: "SMS_LEDGER_RECONCILE_MISMATCH", smsParams: { ymd, mismatchCount: String(rec.mismatches.length) },
          notifyPort: ctx.ports.notify, nowUtcMs: now,
        });
      }
    }
    return {
      ...settle, reconciledWeavers: rec.reconciledWeavers, mismatches: rec.mismatches,
      ...(alertNotificationId ? { alertNotificationId } : {}), ...(alertSmsSent ? { alertSmsSent } : {}),
    };
  }),

  "cron.dailyDueAndStockAlert": cronRoute(async ({ ctx, now }) => {
    const legalEntityId = await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId);
    const alertPhone = process.env.WXTZ_ALERT_PHONE?.trim() || undefined;
    const [alerts, restockWatch] = await Promise.all([
      governance.runDailyDueAndStockAlerts(ctx.db, now, { legalEntityId, notifyPort: ctx.ports.notify, alertPhone }),
      governance.sweepRestockWatchNotifications(ctx.db, { notifyPort: ctx.ports.notify, now }).catch((err: unknown) => ({
        checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 1, error: errMsgOf(err),
      })),
    ]);
    return { ...alerts, restockWatch };
  }),

  "cron.weeklyGovernance": cronRoute(({ ctx, now }) => governance.runWeeklyGovernance(ctx.db, now)),
};

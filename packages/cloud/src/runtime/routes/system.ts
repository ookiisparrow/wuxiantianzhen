import { ALL_COLLECTION_NAMES, AppError, COLLECTIONS, DAY_MS, ERROR_CODES, MINUTE_MS, formatAlertWebhookRequest, formatCstCompactYmd, isAllowedExternalEndpointUrl, isLocalhostEndpointUrl, parseAlertWebhookResponse, resolveEnvStageFromEnv, toCstDate, type AlertWebhookPayloadInput, type PaymentDoc, type RefundDoc, type SystemConfigDoc } from "@wxtz/shared";
import { emitAdminSystemAlert, sendDedupAdminUrgentSms, type AlertTicketDoc } from "../../kit/alerts.ts";
import { computeAndPersistAnalyticsSnapshot } from "../../kit/analytics.ts";
import { runBounded } from "../../kit/concurrency.ts";
import { extractConfigPayload, getTypedConfig, mergeSystemConfig, readConfigValue, resolveCloudAlertWebhookUrl, resolveDispatchWindow } from "../../kit/config.ts";
import { paymentId } from "../../kit/ids.ts";
import { reconcileAllWeaverAccounts } from "../../kit/ledger.ts";
import { optionalBoundedInt, requirePlainObject, requireString } from "../../kit/parse.ts";
import { recordDeadLetter, resolveDeadLetter, WORKSTATION_HEARTBEAT_STALE_MS } from "../../kit/resilience.ts";
import { sweepStaleStates } from "../../kit/stateWatch.ts";
import { releaseExpiredReservations } from "../../kit/stockLock.ts";
import { transitionDoc } from "../../kit/transition.ts";
import { normalizeKuaidi100WebhookPayload, verifyAndDecryptWxPayV3EnvelopeWithKeys, verifyKuaidi100Signature, type WxPayWebhookVerifierKey } from "../../ports/index.ts";
import * as mall from "../../services/buyerMall.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as governance from "../../services/governance.ts";
import { assertCronCaller, assertNotMiniProgramClient } from "./guards.ts";
import { getConfigString } from "./helpers.ts";
import type { CloudRequestContext, RouteHandler, RouteMap } from "./types.ts";

const errMsgOf = (r: unknown): string => (r instanceof Error ? r.message : String(r));
const trimmedStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const cronRoute = (fn: RouteHandler): RouteHandler => async (rc, p) => { await assertCronCaller(rc.ctx, rc.now); return fn(rc, p); };
type TrackedCronJobKey = "dailySettleAndReconcile" | "dailyDueAndStockAlert" | "weeklyGovernance";
function currentCstMondayCompactYmd(nowUtcMs: number): string {
  const cst = toCstDate(nowUtcMs);
  const dow = cst.getUTCDay();
  const diffToMon = dow === 0 ? 6 : dow - 1;
  const mon = new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() - diffToMon));
  return `${mon.getUTCFullYear()}${String(mon.getUTCMonth() + 1).padStart(2, "0")}${String(mon.getUTCDate()).padStart(2, "0")}`;
}
async function resolveAdminAlertPhone(db: CloudRequestContext["db"]): Promise<string> {
  const finCfg = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "finance");
  return trimmedStr(readConfigValue<unknown>(finCfg, "reconcileAlertPhone", undefined) ?? readConfigValue<unknown>(finCfg, "taxAlertPhone", undefined) ?? process.env.WXTZ_ALERT_PHONE);
}
function isActiveAdminDeviceSession(doc: SystemConfigDoc, now: number): boolean {
  if (!doc._id.startsWith("admin_device_session:")) return false;
  const raw = doc as unknown as Record<string, unknown>;
  const val = (doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : {}) as Record<string, unknown>;
  if (val.revoked === true || raw.revoked === true) return false;
  if (val.revokedAt || raw.revokedAt) return false;
  const expiresAt = typeof val.expiresAt === "number" ? val.expiresAt : (typeof raw.expiresAt === "number" ? raw.expiresAt : undefined);
  if (expiresAt !== undefined && expiresAt <= now) return false;
  return true;
}
function readDeviceSessionCreatedAt(doc: SystemConfigDoc): number | undefined {
  const raw = doc as unknown as Record<string, unknown>;
  const val = (doc.value && typeof doc.value === "object" && !Array.isArray(doc.value) ? doc.value : {}) as Record<string, unknown>;
  if (typeof val.createdAt === "number" && Number.isFinite(val.createdAt)) return val.createdAt;
  if (typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)) return raw.createdAt;
  if (typeof doc.updatedAt === "number" && Number.isFinite(doc.updatedAt)) return doc.updatedAt;
  return undefined;
}
function isAlertWebhookActive(rawUrl: string): boolean {
  const cleanUrl = trimmedStr(rawUrl);
  if (!cleanUrl) return false;
  if (process.env.WXTZ_SIM_ONLY === "1" && !isLocalhostEndpointUrl(cleanUrl)) return false;
  const allowHttpLoopback = resolveEnvStageFromEnv(process.env) !== "prod" && process.env.NODE_ENV !== "production";
  return isAllowedExternalEndpointUrl(cleanUrl, { allowHttpLoopback });
}
async function postAlertWebhook(rawUrl: string, input: AlertWebhookPayloadInput): Promise<{ active: boolean; sent: boolean; reason?: string }> {
  const cleanUrl = trimmedStr(rawUrl);
  if (!isAlertWebhookActive(cleanUrl)) return { active: false, sent: false };
  try {
    const req = formatAlertWebhookRequest(cleanUrl, input);
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: JSON.stringify(req.body),
      redirect: "error",
      signal: AbortSignal.timeout(6_000),
    });
    const rawText = await res.text();
    const parsed = parseAlertWebhookResponse(req.url, res.status, rawText);
    return { active: true, sent: parsed.ok, ...(parsed.reason ? { reason: parsed.reason } : {}) };
  } catch (err: unknown) {
    return { active: true, sent: false, reason: errMsgOf(err) };
  }
}
const CRON_JOB_LEASE_TTL_MS = 3 * MINUTE_MS;
function parseStoredAlertWebhookPayload(raw: unknown): AlertWebhookPayloadInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const kind = trimmedStr(obj.kind);
  const title = trimmedStr(obj.title);
  const message = trimmedStr(obj.message);
  const severity = obj.severity;
  if (!kind || !title || !message) return null;
  if (severity !== "critical" && severity !== "warn" && severity !== "info") return null;
  const ts = typeof obj.ts === "number" && Number.isFinite(obj.ts) ? obj.ts : undefined;
  const shopId = trimmedStr(obj.shopId) || undefined;
  return { kind, severity, title, message, ...(ts !== undefined ? { ts } : {}), ...(shopId ? { shopId } : {}) };
}
async function deliverDailyAlertWebhookWithOutbox(
  ctx: CloudRequestContext,
  now: number,
  dedupKey: string,
  ymd: string,
  webhookPayload: AlertWebhookPayloadInput,
): Promise<boolean> {
  const existingDedup = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dedupKey);
  if (readConfigValue<boolean>(existingDedup, "sent", false)) return false;
  const prevAttemptsRaw = readConfigValue<unknown>(existingDedup, "attempts", 0);
  const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
  const prevFirstFailedRaw = readConfigValue<unknown>(existingDedup, "firstFailedAt", 0);
  const prevFirstFailedAt = typeof prevFirstFailedRaw === "number" && Number.isFinite(prevFirstFailedRaw) && prevFirstFailedRaw > 0 ? prevFirstFailedRaw : 0;
  const webhookUrl = await resolveCloudAlertWebhookUrl(ctx.db);
  const whRes = await postAlertWebhook(webhookUrl, webhookPayload);
  if (whRes.sent) {
    await mergeSystemConfig(
      ctx.db,
      dedupKey,
      { sent: true, pending: false, sentAt: now, attempts: prevAttempts + 1, lastAttemptAt: now, lastError: null, payload: webhookPayload },
      now,
      undefined,
      "system_cron",
    );
    await resolveDeadLetter(ctx.db, {
      id: `dlq_${dedupKey}`,
      resolvedBy: "system_cron",
      note: "alert webhook delivered",
      nowUtcMs: now,
    }).catch(() => {});
    return true;
  }
  await mergeSystemConfig(
    ctx.db,
    dedupKey,
    {
      sent: false,
      pending: true,
      ymd,
      kind: webhookPayload.kind,
      payload: webhookPayload,
      attempts: prevAttempts + 1,
      firstFailedAt: prevFirstFailedAt || now,
      lastAttemptAt: now,
      lastError: whRes.reason ?? (whRes.active ? "WEBHOOK_SEND_FAILED" : "WEBHOOK_NOT_CONFIGURED"),
    },
    now,
    undefined,
    "system_cron",
  );
  return false;
}
async function runTrackedCronJob<T>(
  ctx: CloudRequestContext,
  now: number,
  opts: { jobKey: TrackedCronJobKey; periodKey: string },
  fn: () => Promise<T>,
): Promise<T> {
  const ledgerKey = `cronJob_${opts.jobKey}`;
  const leaseId = `lease_${now}_${Math.random().toString(36).slice(2, 10)}`;
  const canAcquireCronLease = (cur: SystemConfigDoc | null): boolean => {
    const status = trimmedStr(readConfigValue<unknown>(cur, "status", ""));
    if (status !== "running") return true;
    const leaseExpiresAt = readConfigValue<unknown>(cur, "leaseExpiresAt", 0);
    const startedAt = readConfigValue<unknown>(cur, "startedAt", 0);
    const effectiveExpiry =
      typeof leaseExpiresAt === "number" && Number.isFinite(leaseExpiresAt) && leaseExpiresAt > 0
        ? leaseExpiresAt
        : (typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt + CRON_JOB_LEASE_TTL_MS : 0);
    return effectiveExpiry <= now;
  };
  let acquiredAttempts = 1;
  const buildRunningDoc = (prevDoc: SystemConfigDoc | null): SystemConfigDoc => {
    const prevPayload = extractConfigPayload(prevDoc);
    const prevPeriod = trimmedStr(readConfigValue<unknown>(prevDoc, "periodKey", ""));
    const prevAttemptsRaw = readConfigValue<unknown>(prevDoc, "attempts", 0);
    const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
    const attempts = prevPeriod === opts.periodKey ? prevAttempts + 1 : 1;
    acquiredAttempts = attempts;
    const merged: Record<string, unknown> = {
      ...prevPayload,
      jobKey: opts.jobKey,
      periodKey: opts.periodKey,
      status: "running",
      holderId: leaseId,
      leaseExpiresAt: now + CRON_JOB_LEASE_TTL_MS,
      startedAt: now,
      attempts,
      lastError: null,
    };
    return { ...merged, _id: ledgerKey, value: merged, updatedBy: "system_cron", updatedAt: now };
  };
  let acquired = false;
  let acquiredDoc: SystemConfigDoc | null = null;
  const upd = await ctx.db.atomicUpdate<SystemConfigDoc>(
    COLLECTIONS.CONFIG,
    ledgerKey,
    (cur) => canAcquireCronLease(cur),
    buildRunningDoc,
  );
  if (upd.updated) {
    acquired = true;
    acquiredDoc = upd.doc;
  } else {
    const existing = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, ledgerKey);
    if (!existing) {
      const freshDoc = buildRunningDoc(null);
      const ins = await ctx.db.insert<SystemConfigDoc>(COLLECTIONS.CONFIG, freshDoc);
      if (ins.inserted) {
        acquired = true;
        acquiredDoc = freshDoc;
      } else {
        const retry = await ctx.db.atomicUpdate<SystemConfigDoc>(
          COLLECTIONS.CONFIG,
          ledgerKey,
          (cur) => canAcquireCronLease(cur),
          buildRunningDoc,
        );
        acquired = retry.updated;
        acquiredDoc = retry.doc;
      }
    }
  }
  if (!acquired) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, `定时任务 ${opts.jobKey} 正在执行中（租约未到期），拒绝并发重入`);
  }
  const attempts = readConfigValue<number>(acquiredDoc, "attempts", acquiredAttempts);
  const finalizeCronLease = async (patch: Record<string, unknown>): Promise<void> => {
    await ctx.db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      ledgerKey,
      (cur) => trimmedStr(readConfigValue<unknown>(cur, "holderId", "")) === leaseId,
      (prevDoc) => {
        const merged: Record<string, unknown> = {
          ...extractConfigPayload(prevDoc),
          ...patch,
          holderId: null,
          leaseExpiresAt: 0,
        };
        return { ...merged, _id: ledgerKey, value: merged, updatedBy: "system_cron", updatedAt: now };
      },
    );
  };
  try {
    const result = await fn();
    await finalizeCronLease({
      jobKey: opts.jobKey,
      periodKey: opts.periodKey,
      status: "succeeded",
      startedAt: now,
      finishedAt: now,
      attempts,
      lastSucceededPeriodKey: opts.periodKey,
      lastSucceededAt: now,
      lastError: null,
    });
    return result;
  } catch (err: unknown) {
    const errText = errMsgOf(err).slice(0, 500);
    await finalizeCronLease({
      jobKey: opts.jobKey,
      periodKey: opts.periodKey,
      status: "failed",
      startedAt: now,
      failedAt: now,
      attempts,
      lastError: errText,
    }).catch(() => {});
    await emitAdminSystemAlert(ctx.db, {
      alertId: `alert_cron_fail_${opts.jobKey}_${opts.periodKey}`,
      scene: "cron_job_failed",
      nowUtcMs: now,
      payload: { jobKey: opts.jobKey, periodKey: opts.periodKey, attempts, error: errText },
    }).catch(() => {});
    try {
      const webhookUrl = await resolveCloudAlertWebhookUrl(ctx.db);
      const dedupKey = `cronFailWebhook_${opts.jobKey}_${opts.periodKey}`;
      const existingDedup = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dedupKey);
      const sentAttempt = readConfigValue<number>(existingDedup, "sentAttempt", 0);
      if (sentAttempt < attempts) {
        const whRes = await postAlertWebhook(webhookUrl, {
          kind: "cron_job_failed",
          severity: "critical",
          title: `无限天真 · 定时任务执行失败（${opts.jobKey} / ${opts.periodKey}）`,
          message: `定时任务 ${opts.jobKey}（周期 ${opts.periodKey}，第 ${attempts} 次尝试）执行失败：${errText}`,
          ts: now,
        });
        if (whRes.sent) {
          await mergeSystemConfig(ctx.db, dedupKey, { sent: true, sentAttempt: attempts, sentAt: now }, now, undefined, "system_cron").catch(() => {});
        }
      }
    } catch {}
    try {
      const alertPhone = await resolveAdminAlertPhone(ctx.db);
      if (alertPhone) {
        await sendDedupAdminUrgentSms(ctx.db, {
          dedupId: `alert_cron_fail_sms_${opts.jobKey}_${opts.periodKey}`,
          scene: "cron_job_failed_sms",
          payload: { jobKey: opts.jobKey, periodKey: opts.periodKey, attempts, error: errText },
          phone: alertPhone,
          templateCode: "SMS_CRON_JOB_FAILED",
          smsParams: { jobKey: opts.jobKey, periodKey: opts.periodKey },
          notifyPort: ctx.ports.notify,
          nowUtcMs: now,
        });
      }
    } catch {}
    throw err;
  }
}
async function executeDailySettleAndReconcile(ctx: CloudRequestContext, now: number, p: Record<string, unknown> = {}) {
  const settle = await fulfillment.sweepSettleEligiblePackages(ctx.db, now);
  const rec = await reconcileAllWeaverAccounts(ctx.db, undefined, { incremental: true, nowUtcMs: now, forceFullScan: p.forceFullScan === true });
  await computeAndPersistAnalyticsSnapshot(ctx.db, now).catch(() => null);
  const ymd = formatCstCompactYmd(now);
  await mergeSystemConfig(ctx.db, "dailyReconcile", { ymd, reconciledAt: now, ok: rec.ok, settledReadyCount: settle.settledReadyCount, failedCount: settle.failedCount, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches }, now, undefined, "system_cron");
  let alertNotificationId: string | undefined, alertSmsSent = false, alertWebhookSent = false;
  if (!rec.ok || rec.mismatches.length > 0) {
    alertNotificationId = await emitAdminSystemAlert(ctx.db, { alertId: `alert_reconcile_${ymd}`, scene: "daily_reconcile_mismatch", nowUtcMs: now, payload: { ymd, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches } });
    const alertPhone = await resolveAdminAlertPhone(ctx.db);
    if (alertPhone) {
      alertSmsSent = await sendDedupAdminUrgentSms(ctx.db, { dedupId: `alert_reconcile_sms_${ymd}`, scene: "daily_reconcile_mismatch_sms", payload: { ymd, mismatchCount: rec.mismatches.length }, phone: alertPhone, templateCode: "SMS_LEDGER_RECONCILE_MISMATCH", smsParams: { ymd, mismatchCount: String(rec.mismatches.length) }, notifyPort: ctx.ports.notify, nowUtcMs: now });
    }
    const dedupKey = `dailyReconcileWebhook_${ymd}`;
    const webhookPayload: AlertWebhookPayloadInput = {
      kind: "daily_reconcile_mismatch",
      severity: "critical",
      title: `无限天真 · 每日复式账本对账差异告警（${ymd}）`,
      message: `检测到 ${rec.mismatches.length} 位织女账户复式账本存在差异（涉及：${rec.mismatches.slice(0, 5).join("、")}），请立即核查账本明细`,
      ts: now,
    };
    alertWebhookSent = await deliverDailyAlertWebhookWithOutbox(ctx, now, dedupKey, ymd, webhookPayload);
  }
  return { ...settle, reconciledWeavers: rec.reconciledWeavers, mismatches: rec.mismatches, ...(alertNotificationId ? { alertNotificationId } : {}), ...(alertSmsSent ? { alertSmsSent } : {}), ...(alertWebhookSent ? { alertWebhookSent } : {}) };
}
async function executeDailyDueAndStockAlert(ctx: CloudRequestContext, now: number) {
  const legalEntityId = await getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId);
  const [alerts, restockWatch] = await Promise.all([
    governance.runDailyDueAndStockAlerts(ctx.db, now, { legalEntityId, notifyPort: ctx.ports.notify, alertPhone: process.env.WXTZ_ALERT_PHONE?.trim() || undefined }),
    governance.sweepRestockWatchNotifications(ctx.db, { notifyPort: ctx.ports.notify, now }).catch((err: unknown) => ({ checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 1, error: errMsgOf(err) })),
  ]);
  let alertWebhookSent = false;
  if (alerts.taxAlertTriggered || alerts.nearDuePackageIds.length > 0 || alerts.staleStockDocIds.length > 0) {
    const ymd = formatCstCompactYmd(now);
    const dedupKey = `dailyDueWebhook_${ymd}`;
    const parts: string[] = [];
    if (alerts.taxAlertTriggered) parts.push("月度销售额已触发税务/额度预警红线");
    if (alerts.nearDuePackageIds.length > 0) parts.push(`有 ${alerts.nearDuePackageIds.length} 个包裹临近发货截止时间`);
    if (alerts.staleStockDocIds.length > 0) parts.push(`有 ${alerts.staleStockDocIds.length} 项织女在手库存超过 7 天滞留`);
    const webhookPayload: AlertWebhookPayloadInput = {
      kind: alerts.taxAlertTriggered ? "tax_redline" : "near_due_packages",
      severity: alerts.taxAlertTriggered ? "critical" : "warn",
      title: alerts.taxAlertTriggered ? "无限天真 · 税务红线与临期发货告警" : "无限天真 · 每日临期发货与滞留库存预警",
      message: parts.join("；"),
      ts: now,
    };
    alertWebhookSent = await deliverDailyAlertWebhookWithOutbox(ctx, now, dedupKey, ymd, webhookPayload);
  }
  return { ...alerts, restockWatch, ...(alertWebhookSent ? { alertWebhookSent } : {}) };
}
async function executeWeeklyGovernance(ctx: CloudRequestContext, now: number) {
  return governance.runWeeklyGovernance(ctx.db, now);
}
export const routes: RouteMap = {
  "system.health": async ({ ctx }) => ({
    ok: true,
    service: "wxtz-api",
    envStage: ctx.envStage ?? resolveEnvStageFromEnv(process.env),
    ...(ctx.envId ? { envId: ctx.envId } : {}),
    collections: ALL_COLLECTION_NAMES.length,
  }),
  "webhook.wxpay": async ({ ctx, now }, payload) => {
    assertNotMiniProgramClient(ctx);
    const legacyKeys = ctx.webhookSecrets?.wxpayLegacyKeys ?? [];
    const mustVerify = ctx.invocationSource !== "internal" || Boolean(ctx.webhookSecrets?.wxpayPlatformPublicKeyPem) || Boolean(ctx.webhookSecrets?.wxpayApiV3Key) || legacyKeys.length > 0 || payload.rawBody !== undefined || payload.headers !== undefined;
    let orderId: string, wxTransactionId: string;
    if (mustVerify) {
      const pubPem = ctx.webhookSecrets?.wxpayPlatformPublicKeyPem ?? "", apiV3Key = ctx.webhookSecrets?.wxpayApiV3Key ?? "";
      const verifierKeys: WxPayWebhookVerifierKey[] = [
        ...(pubPem && apiV3Key ? [{ ...(ctx.wxpayMchId ? { mchId: ctx.wxpayMchId } : {}), platformPublicKeyPem: pubPem, apiV3Key }] : []),
        ...legacyKeys.filter((lk) => lk.platformPublicKeyPem && lk.apiV3Key),
      ];
      if (verifierKeys.length === 0) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调验签密钥未配置，拒绝未验签请求");
      const { eventType, decrypted: dec } = verifyAndDecryptWxPayV3EnvelopeWithKeys({
        headers: (payload.headers as Record<string, string | undefined>) ?? {},
        rawBody: typeof payload.rawBody === "string" ? payload.rawBody : "", keys: verifierKeys, nowUtcMs: now,
      });
      if (eventType?.startsWith("REFUND.")) {
        const outRefundNo = trimmedStr(dec.out_refund_no), refundStatus = trimmedStr(dec.refund_status);
        let handled: { refundId: string; refundStatus: RefundDoc["status"] } | undefined;
        const refDoc = outRefundNo ? await ctx.db.get<RefundDoc>(COLLECTIONS.REFUNDS, outRefundNo) : null;
        if (refDoc && (refDoc.status === "refunding" || refDoc.status === "failed")) {
          if (eventType === "REFUND.SUCCESS" || refundStatus === "SUCCESS") {
            const amt = dec.amount && typeof dec.amount === "object" && !Array.isArray(dec.amount) ? (dec.amount as Record<string, unknown>) : undefined;
            const refundFen = typeof amt?.refund === "number" && Number.isSafeInteger(amt.refund) ? amt.refund : undefined;
            if (refundFen !== refDoc.amountFen) throw new AppError(ERROR_CODES.FORBIDDEN, `微信退款回调金额不匹配 (回调 ${refundFen ?? "missing"} 分 != 退款单 ${refDoc.amountFen} 分)`);
            const decOutTradeNo = trimmedStr(dec.out_trade_no);
            const depPayId = refDoc._id.startsWith("REF_DEP_") ? refDoc._id.slice("REF_DEP_".length) : "";
            const payDoc = (depPayId ? await ctx.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, depPayId) : null) ?? (await ctx.db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(refDoc.orderId)));
            if (decOutTradeNo && !((payDoc?.outTradeNo && decOutTradeNo === payDoc.outTradeNo) || decOutTradeNo.replace(/^WXTZ_/, "") === refDoc.orderId)) {
              throw new AppError(ERROR_CODES.FORBIDDEN, `微信退款回调原商户订单号不匹配 (${decOutTradeNo} != ${refDoc.orderId})`);
            }
            const decMchId = trimmedStr(dec.mchid);
            if (decMchId && payDoc?.mchId && payDoc.mchId !== "MCH_DEFAULT" && decMchId !== payDoc.mchId) {
              throw new AppError(ERROR_CODES.FORBIDDEN, `微信退款回调商户号与支付单不匹配 (${decMchId} != ${payDoc.mchId})`);
            }
            try {
              const upd = await mall.resolvePendingRefundByAdmin(ctx.db, {
                refundId: refDoc._id, adminUserId: "wxpay_refund_webhook", approve: true, paymentPort: ctx.ports.payment, logisticsPort: ctx.ports.logistics,
                confirmedFromWebhook: true, wxRefundIdHint: trimmedStr(dec.refund_id) || undefined, nowUtcMs: now,
              });
              handled = { refundId: upd._id, refundStatus: upd.status };
            } catch (err: unknown) {
              const msg = errMsgOf(err);
              await recordDeadLetter(ctx.db, { service: "wxpay", operation: "refund_webhook_resolve", targetId: refDoc._id, errorMessage: msg, nowUtcMs: now });
              await mall.raiseRefundFailedAlert(ctx.db, refDoc, `REFUND.SUCCESS 回调入账失败：${msg}`, now);
              throw err;
            }
          } else if (eventType === "REFUND.ABNORMAL" || eventType === "REFUND.CLOSED" || refundStatus === "ABNORMAL" || refundStatus === "CLOSED") {
            let finalDoc = refDoc;
            if (refDoc.status === "refunding") {
              const tr = await transitionDoc(ctx.db, COLLECTIONS.REFUNDS, refDoc, "failed", { completedAt: now }, now);
              if (tr.moved && tr.doc) finalDoc = tr.doc;
            }
            await mall.raiseRefundFailedAlert(ctx.db, finalDoc, `微信退款回调状态异常 (${eventType || refundStatus})`, now);
            handled = { refundId: finalDoc._id, refundStatus: finalDoc.status };
          }
        }
        return { ignoredEventType: eventType, ...(handled ? { refundHandled: handled } : {}) };
      }
      if (eventType && eventType !== "TRANSACTION.SUCCESS") return { ignoredEventType: eventType };
      const outTradeNo = trimmedStr(dec.out_trade_no), transactionId = trimmedStr(dec.transaction_id);
      const tradeState = typeof dec.trade_state === "string" ? dec.trade_state.trim() : undefined;
      if (!outTradeNo || !transactionId) throw new AppError(ERROR_CODES.FORBIDDEN, "微信支付回调缺少交易单号 out_trade_no 或 transaction_id");
      if (tradeState !== "SUCCESS") return { ignoredTradeState: tradeState ?? "UNKNOWN" };
      orderId = outTradeNo.replace(/^WXTZ_/, ""); wxTransactionId = transactionId;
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
      try { effectivePayload = requirePlainObject(JSON.parse(paramRaw) as unknown, "param"); }
      catch (err: unknown) { if (err instanceof AppError) throw err; throw new AppError(ERROR_CODES.FORBIDDEN, "快递100回调报文 param 非法 JSON"); }
    } else effectivePayload = payload;
    const n = normalizeKuaidi100WebhookPayload(effectivePayload);
    return fulfillment.handleKuaidi100Webhook(ctx.db, {
      packageId: n.packageId, thirdOrderId: n.thirdOrderId, taskId: n.taskId, orderId: n.orderId, state: n.state, trackingNo: n.trackingNo,
      carrierCode: n.carrierCode, courierName: n.courierName, courierPhone: n.courierPhone, pickupCode: n.pickupCode,
      shippingCostFen: n.shippingCostFen, logisticsPort: ctx.ports.logistics, shippingPort: ctx.ports.shipping, nowUtcMs: now,
    });
  },
  "cron.dispatchTick": cronRoute(async ({ ctx, now }, p) => {
    const dispCfg = await getTypedConfig(ctx.db, "dispatch"), dispatchWindow = resolveDispatchWindow(dispCfg);
    const maxWaitingPerTick = optionalBoundedInt(p.maxWaitingPerTick, "maxWaitingPerTick", 1, 500);
    return dispatch.dispatchPoolTick(ctx.db, {
      nowUtcMs: now,
      ...(typeof dispCfg.miniappHorizonDays === "number" ? { mpHorizonDays: dispCfg.miniappHorizonDays } : {}),
      ...(typeof dispCfg.douyinHorizonDays === "number" ? { liveHorizonDays: dispCfg.douyinHorizonDays } : {}),
      ...(maxWaitingPerTick !== undefined ? { maxWaitingPerTick } : {}), ...(dispatchWindow ? { dispatchWindow } : {}),
    });
  }),
  "cron.fiveMinuteWatchdog": cronRoute(async ({ ctx, now, requestId }) => {
    const dispCfg = await getTypedConfig(ctx.db, "dispatch");
    const tasks = [
      ["offers", () => dispatch.sweepOffersAndStalledPackages(ctx.db, now, { ...(typeof dispCfg.stallPingHours === "number" ? { stallPingHours: dispCfg.stallPingHours } : {}), ...(typeof dispCfg.stallReclaimHours === "number" ? { stallReclaimHours: dispCfg.stallReclaimHours } : {}) })],
      ["stock", () => releaseExpiredReservations(ctx.db, now)],
      ["sla", () => fulfillment.sweepPhotoReviewSla(ctx.db, now)],
      ["unpaidOrders", () => mall.sweepExpiredUnpaidOrders(ctx.db, now)],
      ["smsReminders", () => governance.sweepOfferPreExpirySmsReminders(ctx.db, ctx.ports.notify, now)],
      ["pickupRetries", () => fulfillment.sweepUnscheduledMpPickups(ctx.db, ctx.ports.logistics, now)],
      ["wxShippingRetries", () => fulfillment.sweepPendingWeChatShippingUploads(ctx.db, ctx.ports.shipping, now)],
      ["stuckRefunds", () => mall.reconcileStuckRefundingDocs(ctx.db, ctx.ports.payment, now, { logisticsPort: ctx.ports.logistics })],
      ["stateWatch", () => sweepStaleStates(ctx.db, now)],
      ["workstationHeartbeat", async () => {
        const hbDoc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
        const hb = (hbDoc?.value && typeof hbDoc.value === "object" && !Array.isArray(hbDoc.value) ? hbDoc.value : hbDoc ?? {}) as Record<string, unknown>;
        const lastHeartbeatAt = typeof hb.lastHeartbeatAt === "number" ? hb.lastHeartbeatAt : undefined;
        const shopId = trimmedStr(hb.shopId) || "D1";
        const resolveAlertPhone = () => resolveAdminAlertPhone(ctx.db);
        const webhookUrl = await resolveCloudAlertWebhookUrl(ctx.db);
        if (!hbDoc || lastHeartbeatAt === undefined) {
          if (hb.autopilotEnabled === false) {
            return { checked: true, stale: false, alerted: false };
          }
          const deviceDocs = await ctx.db.findWhere<SystemConfigDoc>(
            COLLECTIONS.CONFIG,
            {},
            (d) => d._id.startsWith("admin_device_session:"),
          );
          const activeDevices = deviceDocs.filter((d) => isActiveAdminDeviceSession(d, now));
          const expectHeartbeat = ctx.envStage === "prod" || activeDevices.length > 0 || hb.autopilotEnabled === true;
          if (!expectHeartbeat) {
            return { checked: true, stale: false, alerted: false };
          }
          let firstExpectedAt: number | undefined;
          for (const d of activeDevices) {
            const cAt = readDeviceSessionCreatedAt(d);
            if (cAt !== undefined && (firstExpectedAt === undefined || cAt < firstExpectedAt)) firstExpectedAt = cAt;
          }
          if (firstExpectedAt === undefined && typeof hb.neverSeenSinceAt === "number" && Number.isFinite(hb.neverSeenSinceAt)) {
            firstExpectedAt = hb.neverSeenSinceAt;
          }
          if (firstExpectedAt === undefined) {
            await mergeSystemConfig(ctx.db, "workstationHeartbeat", { neverSeenSinceAt: now }, now, undefined, "system_cron");
            return { checked: true, stale: false, neverSeen: true, alerted: false };
          }
          const ageMs = Math.max(0, now - firstExpectedAt);
          if (ageMs <= WORKSTATION_HEARTBEAT_STALE_MS) {
            return { checked: true, stale: false, neverSeen: true, alerted: false };
          }
          const ageMin = Number((ageMs / 60_000).toFixed(1));
          const alertPhone = await resolveAlertPhone();
          const webhookActive = isAlertWebhookActive(webhookUrl);
          const legacyNeverSeenAlerted = typeof hb.neverSeenAlertedAt === "number" && hb.neverSeenAlertedAt >= firstExpectedAt;
          const neverSeenSmsDone = legacyNeverSeenAlerted || (typeof hb.neverSeenSmsAlertedAt === "number" && hb.neverSeenSmsAlertedAt >= firstExpectedAt) || !alertPhone;
          const neverSeenWebhookDone = legacyNeverSeenAlerted || (typeof hb.neverSeenWebhookAlertedAt === "number" && hb.neverSeenWebhookAlertedAt >= firstExpectedAt) || !webhookActive;
          if (neverSeenSmsDone && neverSeenWebhookDone && (legacyNeverSeenAlerted || alertPhone || webhookActive)) {
            return { checked: true, stale: true, neverSeen: true, ageMin, alerted: false, deduped: true };
          }
          await emitAdminSystemAlert(ctx.db, {
            alertId: `alert_ws_never_seen_${firstExpectedAt}`,
            scene: "workstation_heartbeat_never_seen",
            nowUtcMs: now,
            payload: { shopId, firstExpectedAt, ageMin },
          });
          let smsSent = false;
          if (alertPhone && !neverSeenSmsDone) {
            smsSent = await sendDedupAdminUrgentSms(ctx.db, {
              dedupId: `alert_ws_never_seen_sms_${firstExpectedAt}`,
              scene: "workstation_heartbeat_never_seen_sms",
              payload: { shopId, firstExpectedAt, ageMin },
              phone: alertPhone,
              templateCode: "SMS_WORKSTATION_OFFLINE",
              smsParams: { shopId, ageMin: String(ageMin) },
              notifyPort: ctx.ports.notify,
              nowUtcMs: now,
            });
          }
          const webhookRes = webhookActive && !neverSeenWebhookDone
            ? await postAlertWebhook(webhookUrl, {
                kind: "heartbeat_never_seen",
                severity: "critical",
                title: "无限天真 · 发件工作站首次接入超时未上报心跳",
                message: `工作站（${shopId}）自部署接入起已超过 ${ageMin} 分钟未收到首次心跳，请检查常驻电脑与本机助手是否已正常启动`,
                ts: now,
                shopId,
              })
            : { active: webhookActive, sent: false };
          const neverSeenPatch: Record<string, unknown> = {};
          if (smsSent) neverSeenPatch.neverSeenSmsAlertedAt = firstExpectedAt;
          if (webhookRes.sent) neverSeenPatch.neverSeenWebhookAlertedAt = firstExpectedAt;
          if ((neverSeenSmsDone || smsSent) && (neverSeenWebhookDone || webhookRes.sent) && (smsSent || webhookRes.sent)) {
            neverSeenPatch.neverSeenAlertedAt = firstExpectedAt;
          }
          if (Object.keys(neverSeenPatch).length > 0) {
            await mergeSystemConfig(ctx.db, "workstationHeartbeat", neverSeenPatch, now, undefined, "system_cron");
          }
          return { checked: true, stale: true, neverSeen: true, alerted: true, smsSent, webhookSent: webhookRes.sent };
        }
        if (hb.autopilotEnabled === false) {
          return { checked: true, stale: false, alerted: false };
        }
        const ageMs = Math.max(0, now - lastHeartbeatAt);
        const ageMin = Number((ageMs / 60_000).toFixed(1));
        if (ageMs <= WORKSTATION_HEARTBEAT_STALE_MS) {
          const criticalHaltReason = trimmedStr(hb.criticalHaltReason);
          const criticalHaltAt = typeof hb.criticalHaltAt === "number" ? hb.criticalHaltAt : undefined;
          if (criticalHaltReason && criticalHaltAt !== undefined) {
            const alertPhone = await resolveAlertPhone();
            const webhookActive = isAlertWebhookActive(webhookUrl);
            const legacyHaltAlerted = typeof hb.criticalHaltAlertedAt === "number" && hb.criticalHaltAlertedAt >= criticalHaltAt;
            const haltSmsDone = legacyHaltAlerted || (typeof hb.criticalHaltSmsAlertedAt === "number" && hb.criticalHaltSmsAlertedAt >= criticalHaltAt) || !alertPhone;
            const haltWebhookDone = legacyHaltAlerted || (typeof hb.criticalHaltWebhookAlertedAt === "number" && hb.criticalHaltWebhookAlertedAt >= criticalHaltAt) || !webhookActive;
            if (!(haltSmsDone && haltWebhookDone && (legacyHaltAlerted || alertPhone || webhookActive))) {
              await emitAdminSystemAlert(ctx.db, {
                alertId: `alert_ws_critical_halt_${criticalHaltAt}`,
                scene: "workstation_critical_halt",
                nowUtcMs: now,
                payload: { shopId, criticalHaltAt, criticalHaltReason },
              });
              let smsSent = false;
              if (alertPhone && !haltSmsDone) {
                smsSent = await sendDedupAdminUrgentSms(ctx.db, {
                  dedupId: `alert_ws_critical_halt_sms_${criticalHaltAt}`,
                  scene: "workstation_critical_halt_sms",
                  payload: { shopId, criticalHaltAt, criticalHaltReason },
                  phone: alertPhone,
                  templateCode: "SMS_WORKSTATION_CRITICAL_HALT",
                  smsParams: { shopId, criticalHaltReason },
                  notifyPort: ctx.ports.notify,
                  nowUtcMs: now,
                });
              }
              const webhookRes = webhookActive && !haltWebhookDone
                ? await postAlertWebhook(webhookUrl, {
                    kind: "critical_halt",
                    severity: "critical",
                    title: "无限天真 · 工作站严重异常停机告警",
                    message: `工作站（${shopId}）触发严重异常熔断停机（原因：${criticalHaltReason}），自动化发货已停止，请立即核查`,
                    ts: now,
                    shopId,
                  })
                : { active: webhookActive, sent: false };
              const haltPatch: Record<string, unknown> = {};
              if (smsSent) haltPatch.criticalHaltSmsAlertedAt = criticalHaltAt;
              if (webhookRes.sent) haltPatch.criticalHaltWebhookAlertedAt = criticalHaltAt;
              if ((haltSmsDone || smsSent) && (haltWebhookDone || webhookRes.sent) && (smsSent || webhookRes.sent)) {
                haltPatch.criticalHaltAlertedAt = criticalHaltAt;
              }
              if (Object.keys(haltPatch).length > 0) {
                await mergeSystemConfig(ctx.db, "workstationHeartbeat", haltPatch, now, undefined, "system_cron");
              }
              return { checked: true, stale: false, ageMin, criticalHalt: true, alerted: true, smsSent, webhookSent: webhookRes.sent };
            }
          }
          const riskPausedSinceAt = typeof hb.riskPausedSinceAt === "number" ? hb.riskPausedSinceAt : undefined;
          if (hb.riskPaused === true && riskPausedSinceAt !== undefined && now - riskPausedSinceAt >= 30 * MINUTE_MS) {
            const alertPhone = await resolveAlertPhone();
            const webhookActive = isAlertWebhookActive(webhookUrl);
            const legacyAlerted = typeof hb.riskPauseAlertedSinceAt === "number" && hb.riskPauseAlertedSinceAt >= riskPausedSinceAt;
            const smsDone = legacyAlerted || (typeof hb.riskPauseSmsAlertedSinceAt === "number" && hb.riskPauseSmsAlertedSinceAt >= riskPausedSinceAt) || !alertPhone;
            const webhookDone = legacyAlerted || (typeof hb.riskPauseWebhookAlertedSinceAt === "number" && hb.riskPauseWebhookAlertedSinceAt >= riskPausedSinceAt) || !webhookActive;
            if (smsDone && webhookDone && (legacyAlerted || alertPhone || webhookActive)) {
              return { checked: true, stale: false, ageMin, riskPaused: true, alerted: false, deduped: true };
            }
            const pausedMin = Number((Math.max(0, now - riskPausedSinceAt) / 60_000).toFixed(1));
            const riskReason = trimmedStr(hb.riskReason) || "风控熔断";
            await emitAdminSystemAlert(ctx.db, {
              alertId: `alert_ws_risk_pause_${riskPausedSinceAt}`,
              scene: "workstation_risk_pause_prolonged",
              nowUtcMs: now,
              payload: { shopId, riskPausedSinceAt, pausedMin, riskReason },
            });
            let smsSent = false;
            if (alertPhone && !smsDone) {
              smsSent = await sendDedupAdminUrgentSms(ctx.db, {
                dedupId: `alert_ws_risk_pause_sms_${riskPausedSinceAt}`,
                scene: "workstation_risk_pause_prolonged_sms",
                payload: { shopId, riskPausedSinceAt, pausedMin, riskReason },
                phone: alertPhone,
                templateCode: "SMS_WORKSTATION_RISK_PAUSED",
                smsParams: { shopId, pausedMin: String(pausedMin), riskReason },
                notifyPort: ctx.ports.notify,
                nowUtcMs: now,
              });
            }
            const webhookRes = webhookActive && !webhookDone
              ? await postAlertWebhook(webhookUrl, {
                  kind: "risk_pause_prolonged",
                  severity: "critical",
                  title: "无限天真 · 工作站长期风控熔断告警",
                  message: `工作站（${shopId}）已持续风控熔断暂停 ${pausedMin} 分钟（原因：${riskReason}），请及时处理滑块验证或重新登录后恢复`,
                  ts: now,
                  shopId,
                })
              : { active: webhookActive, sent: false };
            const wmPatch: Record<string, unknown> = {};
            if (smsSent) wmPatch.riskPauseSmsAlertedSinceAt = riskPausedSinceAt;
            if (webhookRes.sent) wmPatch.riskPauseWebhookAlertedSinceAt = riskPausedSinceAt;
            if ((smsDone || smsSent) && (webhookDone || webhookRes.sent) && (smsSent || webhookRes.sent)) {
              wmPatch.riskPauseAlertedSinceAt = riskPausedSinceAt;
            }
            if (Object.keys(wmPatch).length > 0) {
              await mergeSystemConfig(ctx.db, "workstationHeartbeat", wmPatch, now, undefined, "system_cron");
            }
            return { checked: true, stale: false, ageMin, riskPaused: true, pausedMin, alerted: true, smsSent, webhookSent: webhookRes.sent };
          }
          if (hb.autopilotEnabled !== true) return { checked: true, stale: false, alerted: false };
          return { checked: true, stale: false, ageMin, alerted: false };
        }
        if (hb.autopilotEnabled !== true) {
          return { checked: true, stale: false, alerted: false };
        }
        const alertPhone = await resolveAlertPhone();
        const webhookActive = isAlertWebhookActive(webhookUrl);
        const legacyOutageAlerted = typeof hb.outageAlertedForHeartbeatAt === "number" && hb.outageAlertedForHeartbeatAt >= lastHeartbeatAt;
        const outageSmsDone = legacyOutageAlerted || (typeof hb.outageSmsAlertedAt === "number" && hb.outageSmsAlertedAt >= lastHeartbeatAt) || !alertPhone;
        const outageWebhookDone = legacyOutageAlerted || (typeof hb.outageWebhookAlertedAt === "number" && hb.outageWebhookAlertedAt >= lastHeartbeatAt) || !webhookActive;
        if (outageSmsDone && outageWebhookDone && (legacyOutageAlerted || alertPhone || webhookActive)) {
          return { checked: true, stale: true, ageMin, alerted: false, deduped: true };
        }
        await emitAdminSystemAlert(ctx.db, {
          alertId: `alert_ws_offline_${lastHeartbeatAt}`,
          scene: "workstation_heartbeat_stale",
          nowUtcMs: now,
          payload: { shopId, lastHeartbeatAt, ageMin },
        });
        let smsSent = false;
        if (alertPhone && !outageSmsDone) {
          smsSent = await sendDedupAdminUrgentSms(ctx.db, {
            dedupId: `alert_ws_offline_sms_${lastHeartbeatAt}`,
            scene: "workstation_heartbeat_stale_sms",
            payload: { shopId, lastHeartbeatAt, ageMin },
            phone: alertPhone,
            templateCode: "SMS_WORKSTATION_OFFLINE",
            smsParams: { shopId, ageMin: String(ageMin) },
            notifyPort: ctx.ports.notify,
            nowUtcMs: now,
          });
        }
        const webhookRes = webhookActive && !outageWebhookDone
          ? await postAlertWebhook(webhookUrl, {
              kind: "heartbeat_stale",
              severity: "critical",
              title: "无限天真 · 发件工作站失联告警",
              message: `工作站（${shopId}）已超过 ${ageMin} 分钟无心跳，请检查常驻电脑是否休眠、断网或进程退出`,
              ts: now,
              shopId,
            })
          : { active: webhookActive, sent: false };
        const outageWmPatch: Record<string, unknown> = {};
        if (smsSent) outageWmPatch.outageSmsAlertedAt = lastHeartbeatAt;
        if (webhookRes.sent) outageWmPatch.outageWebhookAlertedAt = lastHeartbeatAt;
        if ((outageSmsDone || smsSent) && (outageWebhookDone || webhookRes.sent) && (smsSent || webhookRes.sent)) {
          outageWmPatch.outageAlertedForHeartbeatAt = lastHeartbeatAt;
        }
        if (Object.keys(outageWmPatch).length > 0) {
          await mergeSystemConfig(ctx.db, "workstationHeartbeat", outageWmPatch, now, undefined, "system_cron");
        }
        return { checked: true, stale: true, ageMin, alerted: true, smsSent, webhookSent: webhookRes.sent };
      }],
      ["scheduledCronCatchup", async () => {
        const ymd = formatCstCompactYmd(now);
        const cst = toCstDate(now);
        const hm = `${String(cst.getUTCHours()).padStart(2, "0")}:${String(cst.getUTCMinutes()).padStart(2, "0")}`;
        const dow = cst.getUTCDay();
        const weekYmd = currentCstMondayCompactYmd(now);
        const dailyRecDoc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile");
        const dailyRecYmd = trimmedStr(readConfigValue<unknown>(dailyRecDoc, "ymd", ""));
        const specs: ReadonlyArray<{ jobKey: TrackedCronJobKey; periodKey: string; due: boolean; run: () => Promise<unknown> }> = [
          { jobKey: "dailySettleAndReconcile", periodKey: ymd, due: hm >= "02:15", run: () => executeDailySettleAndReconcile(ctx, now, {}) },
          { jobKey: "dailyDueAndStockAlert", periodKey: ymd, due: hm >= "09:15", run: () => executeDailyDueAndStockAlert(ctx, now) },
          { jobKey: "weeklyGovernance", periodKey: weekYmd, due: dow !== 1 || hm >= "09:15", run: () => executeWeeklyGovernance(ctx, now) },
        ];
        const caughtUp: string[] = [];
        const failed: Record<string, string> = {};
        const exhausted: string[] = [];
        const skippedBackoff: string[] = [];
        for (const spec of specs) {
          const jobDoc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `cronJob_${spec.jobKey}`);
          const docPeriod = trimmedStr(readConfigValue<unknown>(jobDoc, "periodKey", ""));
          const docStatus = trimmedStr(readConfigValue<unknown>(jobDoc, "status", ""));
          const startedAtRaw = readConfigValue<unknown>(jobDoc, "startedAt", undefined);
          const failedAtRaw = readConfigValue<unknown>(jobDoc, "failedAt", undefined);
          const startedAt = typeof startedAtRaw === "number" ? startedAtRaw : undefined;
          const failedAt = typeof failedAtRaw === "number" ? failedAtRaw : undefined;
          const attemptsRaw = readConfigValue<unknown>(jobDoc, "attempts", 0);
          const attempts = docPeriod === spec.periodKey && typeof attemptsRaw === "number" && Number.isSafeInteger(attemptsRaw) && attemptsRaw >= 0 ? attemptsRaw : 0;
          const lastSucceededPeriodKey = trimmedStr(readConfigValue<unknown>(jobDoc, "lastSucceededPeriodKey", ""));

          const isSucceededForPeriod = lastSucceededPeriodKey === spec.periodKey && (spec.jobKey !== "dailySettleAndReconcile" || dailyRecYmd === spec.periodKey);
          const isCurrentFailed = docPeriod === spec.periodKey && docStatus === "failed";
          const leaseExpiresAtRaw = readConfigValue<unknown>(jobDoc, "leaseExpiresAt", 0);
          const leaseExpiresAt = typeof leaseExpiresAtRaw === "number" && Number.isFinite(leaseExpiresAtRaw) && leaseExpiresAtRaw > 0 ? leaseExpiresAtRaw : undefined;
          const effectiveRunningExpiry = leaseExpiresAt ?? (startedAt !== undefined ? startedAt + CRON_JOB_LEASE_TTL_MS : undefined);
          const isCurrentStaleRunning = docPeriod === spec.periodKey && docStatus === "running" && effectiveRunningExpiry !== undefined && effectiveRunningExpiry <= now;
          const isCurrentFreshRunning = docPeriod === spec.periodKey && docStatus === "running" && (effectiveRunningExpiry === undefined || effectiveRunningExpiry > now);

          if (isCurrentFreshRunning) continue;

          const triggerByCurrentFailure = isCurrentFailed || isCurrentStaleRunning;
          const triggerByMissedSchedule = (ctx.envStage === "prod" || Boolean(lastSucceededPeriodKey)) && spec.due && !isSucceededForPeriod;
          if (!triggerByCurrentFailure && !triggerByMissedSchedule) continue;

          if (attempts >= 3) {
            exhausted.push(spec.jobKey);
            const lastError = trimmedStr(readConfigValue<unknown>(jobDoc, "lastError", "")) || "已达最大自动补跑次数";
            await emitAdminSystemAlert(ctx.db, {
              alertId: `alert_cron_exhausted_${spec.jobKey}_${spec.periodKey}`,
              scene: "cron_job_exhausted",
              nowUtcMs: now,
              payload: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, lastError },
            }).catch(() => {});
            try {
              const webhookUrl = await resolveCloudAlertWebhookUrl(ctx.db);
              const exDedupKey = `cronExhaustedWebhook_${spec.jobKey}_${spec.periodKey}`;
              const exExisting = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, exDedupKey);
              if (!readConfigValue<boolean>(exExisting, "sent", false)) {
                const whRes = await postAlertWebhook(webhookUrl, {
                  kind: "cron_job_exhausted",
                  severity: "critical",
                  title: `无限天真 · 定时任务补跑耗尽告警（${spec.jobKey} / ${spec.periodKey}）`,
                  message: `定时任务 ${spec.jobKey}（周期 ${spec.periodKey}）已连续失败 ${attempts} 次并停止自动补跑，最近错误：${lastError}`,
                  ts: now,
                });
                if (whRes.sent) {
                  await mergeSystemConfig(ctx.db, exDedupKey, { sent: true, sentAt: now }, now, undefined, "system_cron").catch(() => {});
                }
              }
            } catch {}
            try {
              const alertPhone = await resolveAdminAlertPhone(ctx.db);
              if (alertPhone) {
                await sendDedupAdminUrgentSms(ctx.db, {
                  dedupId: `alert_cron_exhausted_sms_${spec.jobKey}_${spec.periodKey}`,
                  scene: "cron_job_exhausted_sms",
                  payload: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, lastError },
                  phone: alertPhone,
                  templateCode: "SMS_CRON_JOB_EXHAUSTED",
                  smsParams: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts: String(attempts) },
                  notifyPort: ctx.ports.notify,
                  nowUtcMs: now,
                });
              }
            } catch {}
            continue;
          }

          if (docPeriod === spec.periodKey && docStatus === "failed" && failedAt !== undefined && now - failedAt < 5 * MINUTE_MS) {
            skippedBackoff.push(spec.jobKey);
            continue;
          }

          try {
            await runTrackedCronJob(ctx, now, { jobKey: spec.jobKey, periodKey: spec.periodKey }, spec.run);
            caughtUp.push(spec.jobKey);
          } catch (err: unknown) {
            if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT) {
              continue;
            }
            failed[spec.jobKey] = errMsgOf(err);
          }
        }
        return {
          checked: specs.length,
          caughtUp,
          ...(Object.keys(failed).length > 0 ? { failed } : {}),
          ...(exhausted.length > 0 ? { exhausted } : {}),
          ...(skippedBackoff.length > 0 ? { skippedBackoff } : {}),
        };
      }],
      ["pendingAlertWebhooks", async () => {
        const ymds = [...new Set([formatCstCompactYmd(now), formatCstCompactYmd(now - DAY_MS)])];
        const prefixes = ["dailyReconcileWebhook_", "dailyDueWebhook_"] as const;
        let checkedCount = 0;
        let retriedCount = 0;
        let deliveredCount = 0;
        let stillPendingCount = 0;
        for (const ymd of ymds) {
          for (const prefix of prefixes) {
            const dedupKey = `${prefix}${ymd}`;
            const doc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, dedupKey);
            if (!doc) continue;
            checkedCount += 1;
            if (readConfigValue<boolean>(doc, "sent", false) === true) continue;
            if (readConfigValue<boolean>(doc, "pending", false) !== true) continue;
            const prevAttemptsRaw = readConfigValue<unknown>(doc, "attempts", 0);
            const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
            if (prevAttempts >= 12) continue;
            const storedPayload = parseStoredAlertWebhookPayload(readConfigValue<unknown>(doc, "payload", null));
            if (!storedPayload) continue;
            const claimed = await ctx.db.atomicUpdate<SystemConfigDoc>(
              COLLECTIONS.CONFIG,
              dedupKey,
              (cur) => {
                if (readConfigValue<boolean>(cur, "sent", false) === true) return false;
                if (readConfigValue<boolean>(cur, "pending", false) !== true) return false;
                const curAttemptsRaw = readConfigValue<unknown>(cur, "attempts", 0);
                const curAttempts = typeof curAttemptsRaw === "number" && Number.isSafeInteger(curAttemptsRaw) && curAttemptsRaw >= 0 ? curAttemptsRaw : 0;
                if (curAttempts >= 12) return false;
                const claimedAtRaw = readConfigValue<unknown>(cur, "retryClaimedAt", 0);
                const claimedAt = typeof claimedAtRaw === "number" && Number.isFinite(claimedAtRaw) ? claimedAtRaw : 0;
                return now - claimedAt >= 2 * MINUTE_MS;
              },
              (cur) => {
                const merged: Record<string, unknown> = { ...extractConfigPayload(cur), retryClaimedAt: now };
                return { ...merged, _id: dedupKey, value: merged, updatedBy: "system_cron", updatedAt: now };
              },
            );
            if (!claimed.updated || !claimed.doc) continue;
            retriedCount += 1;
            const webhookUrl = await resolveCloudAlertWebhookUrl(ctx.db);
            const whRes = await postAlertWebhook(webhookUrl, storedPayload);
            const claimedAttemptsRaw = readConfigValue<unknown>(claimed.doc, "attempts", 0);
            const claimedAttempts = typeof claimedAttemptsRaw === "number" && Number.isSafeInteger(claimedAttemptsRaw) && claimedAttemptsRaw >= 0 ? claimedAttemptsRaw : 0;
            const nextAttempts = claimedAttempts + 1;
            if (whRes.sent) {
              await mergeSystemConfig(
                ctx.db,
                dedupKey,
                { sent: true, pending: false, sentAt: now, attempts: nextAttempts, lastAttemptAt: now, retryClaimedAt: 0, lastError: null },
                now,
                undefined,
                "system_cron",
              );
              await resolveDeadLetter(ctx.db, {
                id: `dlq_${dedupKey}`,
                resolvedBy: "system_cron",
                note: "alert webhook delivered",
                nowUtcMs: now,
              }).catch(() => {});
              deliveredCount += 1;
            } else {
              await mergeSystemConfig(
                ctx.db,
                dedupKey,
                {
                  sent: false,
                  pending: true,
                  attempts: nextAttempts,
                  lastAttemptAt: now,
                  retryClaimedAt: 0,
                  lastError: whRes.reason ?? (whRes.active ? "WEBHOOK_SEND_FAILED" : "WEBHOOK_NOT_CONFIGURED"),
                },
                now,
                undefined,
                "system_cron",
              );
              if (nextAttempts >= 3 && whRes.active) {
                await recordDeadLetter(ctx.db, {
                  id: `dlq_${dedupKey}`,
                  service: "alert_webhook",
                  operation: dedupKey,
                  targetId: dedupKey,
                  errorMessage: whRes.reason ?? "WEBHOOK_RETRY_EXHAUSTED",
                  payload: { dedupKey, kind: storedPayload.kind, attempts: nextAttempts },
                  nowUtcMs: now,
                }).catch(() => {});
              }
              stillPendingCount += 1;
            }
          }
        }
        return { checkedCount, retriedCount, deliveredCount, stillPendingCount };
      }],
    ] as const;
    const settled = await Promise.allSettled(tasks.map(([, fn]) => fn()));
    const out: Record<string, unknown> = {}, errors: Record<string, string> = {};
    tasks.forEach(([name], i) => {
      const res = settled[i]!;
      if (res.status === "fulfilled") { out[name] = res.value; return; }
      const message = errMsgOf(res.reason);
      errors[name] = message; out[name] = { error: message };
      console.error(JSON.stringify({ level: "error", service: "wxtz-api", requestId, action: "cron.fiveMinuteWatchdog", subtask: name, message, ...(res.reason instanceof Error && res.reason.stack ? { stack: res.reason.stack } : {}) }));
    });
    try {
      const PUSH_CLAIM_LEASE_MS = 2 * MINUTE_MS;
      const pendingCritical = await ctx.db.findWhere<AlertTicketDoc>(
        COLLECTIONS.TICKETS,
        { status: "open" },
        (t) => t.alertSeverity === "critical" && !t.pushedAt && (!t.pushClaimedAt || now - t.pushClaimedAt >= PUSH_CLAIM_LEASE_MS),
      );
      if (pendingCritical.length === 0) {
        out.criticalTicketAlerts = { scanned: 0, pushed: 0, failed: 0 };
      } else {
        const webhookUrl = await resolveCloudAlertWebhookUrl(ctx.db);
        if (!isAlertWebhookActive(webhookUrl)) {
          out.criticalTicketAlerts = { scanned: pendingCritical.length, pushed: 0, failed: 0, skippedNoWebhook: true };
        } else {
          const claimed: AlertTicketDoc[] = [];
          await runBounded(pendingCritical, 6, async (tkt) => {
            const claimRes = await ctx.db.atomicUpdate<AlertTicketDoc>(
              COLLECTIONS.TICKETS,
              tkt._id,
              (cur) => cur.status === "open" && !cur.pushedAt && (!cur.pushClaimedAt || now - cur.pushClaimedAt >= PUSH_CLAIM_LEASE_MS),
              (cur) => ({ ...cur, pushClaimedAt: now, updatedAt: now }),
            );
            if (claimRes.updated && claimRes.doc) claimed.push(claimRes.doc);
          });
          let pushed = 0, failed = 0;
          if (claimed.length > 5) {
            const lines = claimed.slice(0, 8).map((t, i) => `${i + 1}. [${t.relatedId ?? t._id}] ${t.content.slice(0, 120)}`);
            if (claimed.length > 8) lines.push(`... 其余 ${claimed.length - 8} 条高危工单请登录总控台查看`);
            const res = await postAlertWebhook(webhookUrl, {
              kind: "critical_ticket",
              severity: "critical",
              title: `无限天真 · 高危工单批量告警（共 ${claimed.length} 条）`,
              message: lines.join("\n"),
              ts: now,
            });
            if (res.sent) {
              await runBounded(claimed, 6, async (tkt) => {
                await ctx.db.atomicUpdate<AlertTicketDoc>(
                  COLLECTIONS.TICKETS,
                  tkt._id,
                  (cur) => cur.status === "open" && !cur.pushedAt,
                  (cur) => ({ ...cur, pushedAt: now, pushClaimedAt: undefined, updatedAt: now }),
                );
              });
              pushed = claimed.length;
            } else {
              await runBounded(claimed, 6, async (tkt) => {
                await ctx.db.atomicUpdate<AlertTicketDoc>(
                  COLLECTIONS.TICKETS,
                  tkt._id,
                  (cur) => cur.pushClaimedAt === now && !cur.pushedAt,
                  (cur) => ({ ...cur, pushClaimedAt: undefined, updatedAt: now }),
                );
              });
              failed = claimed.length;
            }
          } else {
            await runBounded(claimed, 6, async (tkt) => {
              const res = await postAlertWebhook(webhookUrl, {
                kind: "critical_ticket",
                severity: "critical",
                title: `无限天真 · 高危工单告警（${tkt.relatedId ?? tkt._id}）`,
                message: tkt.content,
                ts: now,
              });
              if (res.sent) {
                await ctx.db.atomicUpdate<AlertTicketDoc>(
                  COLLECTIONS.TICKETS,
                  tkt._id,
                  (cur) => cur.status === "open" && !cur.pushedAt,
                  (cur) => ({ ...cur, pushedAt: now, pushClaimedAt: undefined, updatedAt: now }),
                );
                pushed++;
              } else {
                await ctx.db.atomicUpdate<AlertTicketDoc>(
                  COLLECTIONS.TICKETS,
                  tkt._id,
                  (cur) => cur.pushClaimedAt === now && !cur.pushedAt,
                  (cur) => ({ ...cur, pushClaimedAt: undefined, updatedAt: now }),
                );
                failed++;
              }
            });
          }
          out.criticalTicketAlerts = { scanned: pendingCritical.length, pushed, failed, ...(claimed.length > 5 ? { batched: true } : {}) };
        }
      }
    } catch (err: unknown) {
      const message = errMsgOf(err);
      errors.criticalTicketAlerts = message;
      out.criticalTicketAlerts = { error: message };
      console.error(JSON.stringify({ level: "error", service: "wxtz-api", requestId, action: "cron.fiveMinuteWatchdog", subtask: "criticalTicketAlerts", message, ...(err instanceof Error && err.stack ? { stack: err.stack } : {}) }));
    }
    if (Object.keys(errors).length > 0) out.errors = errors;
    return out;
  }),
  "cron.dailySettleAndReconcile": cronRoute(({ ctx, now }, p) =>
    runTrackedCronJob(ctx, now, { jobKey: "dailySettleAndReconcile", periodKey: formatCstCompactYmd(now) }, () => executeDailySettleAndReconcile(ctx, now, p)),
  ),
  "cron.dailyDueAndStockAlert": cronRoute(({ ctx, now }) =>
    runTrackedCronJob(ctx, now, { jobKey: "dailyDueAndStockAlert", periodKey: formatCstCompactYmd(now) }, () => executeDailyDueAndStockAlert(ctx, now)),
  ),
  "cron.weeklyGovernance": cronRoute(({ ctx, now }) =>
    runTrackedCronJob(ctx, now, { jobKey: "weeklyGovernance", periodKey: currentCstMondayCompactYmd(now) }, () => executeWeeklyGovernance(ctx, now)),
  ),
};
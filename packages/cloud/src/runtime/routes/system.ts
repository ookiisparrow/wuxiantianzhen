import { ALL_COLLECTION_NAMES, AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, formatCstCompactYmd, resolveEnvStageFromEnv, toCstDate, type AlertWebhookPayloadInput, type NotificationDoc, type PaymentDoc, type RefundDoc, type SystemConfigDoc } from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket, sendDedupAdminUrgentSms, type AlertTicketDoc } from "../../kit/alerts.ts";
import { drainAlertOutbox, evaluateIncidentAlert, resolveAlertWebhookChannels, sendOperatorAlert } from "../../kit/alertExit.ts";
import { computeAndPersistAnalyticsSnapshot } from "../../kit/analytics.ts";
import { runBounded } from "../../kit/concurrency.ts";
import { DEFAULT_SETTINGS_VALUES, computeTodayDispatchWindowStartUtcMs, extractConfigPayload, getTypedConfig, isWithinDispatchWindowCst, mergeSystemConfig, readConfigValue, resolveDispatchWindow } from "../../kit/config.ts";
import { paymentId } from "../../kit/ids.ts";
import { reconcileAllWeaverAccounts } from "../../kit/ledger.ts";
import { optionalBoundedInt, requirePlainObject, requireString } from "../../kit/parse.ts";
import { DISPATCH_TICK_STALE_MS, DLQ_SCENE, WORKSTATION_HEARTBEAT_STALE_MS, WORKSTATION_PROD_STANDBY_MAX_MS, recordDeadLetter } from "../../kit/resilience.ts";
import { sweepStaleStates } from "../../kit/stateWatch.ts";
import { releaseExpiredReservations } from "../../kit/stockLock.ts";
import { transitionDoc } from "../../kit/transition.ts";
import { normalizeKuaidi100WebhookPayload, verifyAndDecryptWxPayV3EnvelopeWithKeys, verifyKuaidi100Signature, type WxPayWebhookVerifierKey } from "../../ports/index.ts";
import * as mall from "../../services/buyerMall.ts";
import * as dispatch from "../../services/dispatch.ts";
import * as fulfillment from "../../services/fulfillment.ts";
import * as fulfillmentSweeps from "../../services/fulfillment/sweeps.ts";
import * as governance from "../../services/governance.ts";
import { assertCronCaller, assertNotMiniProgramClient } from "./guards.ts";
import { getConfigString } from "./helpers.ts";
import { deliverWorkstationIncidentAlert, deliverWorkstationPulseAttention, runStuckRefundDrain } from "./workstationPulse.ts";
import type { CloudRequestContext, RouteHandler, RouteMap } from "./types.ts";

const errMsgOf = (r: unknown): string => (r instanceof Error ? r.message : String(r));
const trimmedStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const cronRoute = (fn: RouteHandler): RouteHandler => async (rc, p) => { await assertCronCaller(rc.ctx, rc.now); return fn(rc, p); };
type TrackedCronJobKey = "dailySettleAndReconcile" | "dailyDueAndStockAlert" | "weeklyGovernance" | "dispatchTick";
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
const CRON_JOB_LEASE_TTL_MS = 3 * MINUTE_MS;

function logSystemError(action: string, subtask: string, err: unknown, extra: Record<string, unknown> = {}): void {
  console.error(
    JSON.stringify({
      level: "error",
      service: "wxtz-api",
      action,
      subtask,
      message: errMsgOf(err),
      ...extra,
      ...(err instanceof Error && err.stack ? { stack: err.stack } : {}),
    }),
  );
}

async function runTrackedCronJob<T>(
  ctx: CloudRequestContext,
  now: number,
  opts: { jobKey: TrackedCronJobKey; periodKey: string; partialFailureReason?: (res: T) => string | undefined },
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
  const cronFailureWindowKey = (jobKey: TrackedCronJobKey, periodKey: string): string =>
    jobKey === "dispatchTick" ? periodKey.slice(0, 8) : periodKey;
  const cronAlertPeriodKey = (jobKey: TrackedCronJobKey, periodKey: string): string =>
    jobKey === "dispatchTick" ? periodKey.slice(0, 11) : periodKey;
  let acquiredAttempts = 1;
  let prevConsecutiveFailures = 0;
  const buildRunningDoc = (prevDoc: SystemConfigDoc | null): SystemConfigDoc => {
    const prevPayload = extractConfigPayload(prevDoc);
    const prevPeriod = trimmedStr(readConfigValue<unknown>(prevDoc, "periodKey", ""));
    const prevAttemptsRaw = readConfigValue<unknown>(prevDoc, "attempts", 0);
    const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
    const prevFailRaw = readConfigValue<unknown>(prevDoc, "consecutiveFailures", undefined);
    const prevStatus = trimmedStr(readConfigValue<unknown>(prevDoc, "status", ""));
    const sameFailWindow = Boolean(prevPeriod) && cronFailureWindowKey(opts.jobKey, prevPeriod) === cronFailureWindowKey(opts.jobKey, opts.periodKey);
    const prevFails = !sameFailWindow ? 0 : typeof prevFailRaw === "number" && Number.isSafeInteger(prevFailRaw) && prevFailRaw >= 0 ? prevFailRaw : (prevStatus === "failed" ? prevAttempts : 0);
    const attempts = prevPeriod === opts.periodKey ? prevAttempts + 1 : 1;
    acquiredAttempts = attempts;
    prevConsecutiveFailures = prevFails;
    const merged: Record<string, unknown> = {
      ...prevPayload, jobKey: opts.jobKey, periodKey: opts.periodKey, status: "running", holderId: leaseId,
      leaseExpiresAt: now + CRON_JOB_LEASE_TTL_MS, startedAt: now, attempts, consecutiveFailures: prevFails, lastError: null,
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
    const leaseUpd = await ctx.db.atomicUpdate<SystemConfigDoc>(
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
    if (!leaseUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "cron.finalizeLeaseMissed", ledgerKey, leaseId }));
  };
  try {
    const result = await fn();
    const partialReason = opts.partialFailureReason?.(result);
    if (partialReason) {
      await finalizeCronLease({ jobKey: opts.jobKey, periodKey: opts.periodKey, status: "failed", startedAt: now, failedAt: now, attempts, consecutiveFailures: prevConsecutiveFailures + 1, lastError: partialReason.slice(0, 500) });
      return result;
    }
    await finalizeCronLease({ jobKey: opts.jobKey, periodKey: opts.periodKey, status: "succeeded", startedAt: now, finishedAt: now, attempts, consecutiveFailures: 0, lastSucceededPeriodKey: opts.periodKey, lastSucceededAt: now, lastError: null });
    return result;
  } catch (err: unknown) {
    const errText = errMsgOf(err).slice(0, 500);
    await finalizeCronLease({ jobKey: opts.jobKey, periodKey: opts.periodKey, status: "failed", startedAt: now, failedAt: now, attempts, consecutiveFailures: prevConsecutiveFailures + 1, lastError: errText }).catch((finalizeErr: unknown) => {
      logSystemError("runTrackedCronJob", "finalizeCronLease", finalizeErr, { jobKey: opts.jobKey, periodKey: opts.periodKey });
    });
    const alertPeriod = cronAlertPeriodKey(opts.jobKey, opts.periodKey), nextConsecFails = prevConsecutiveFailures + 1;
    await emitAdminSystemAlert(ctx.db, { alertId: `alert_cron_fail_${opts.jobKey}_${alertPeriod}`, scene: "cron_job_failed", nowUtcMs: now, payload: { jobKey: opts.jobKey, periodKey: opts.periodKey, attempts, consecutiveFailures: nextConsecFails, error: errText } }).catch((e: unknown) => { logSystemError("runTrackedCronJob", "emitAdminSystemAlert", e, { jobKey: opts.jobKey, periodKey: opts.periodKey }); });
    try {
      const outboxKey = `cronFailWebhook_${opts.jobKey}_${alertPeriod}`;
      await sendOperatorAlert({
        db: ctx.db, nowUtcMs: now, dedupKey: opts.jobKey === "dispatchTick" ? outboxKey : `${outboxKey}_a${attempts}`, outboxConfigKey: outboxKey, persistOutbox: true,
        outboxExtra: { sentAttempt: attempts, jobKey: opts.jobKey, periodKey: opts.periodKey },
        payload: { kind: "cron_job_failed", severity: "critical", title: `无限天真 · 定时任务执行失败（${opts.jobKey} / ${alertPeriod}）`, message: `定时任务 ${opts.jobKey}（周期 ${opts.periodKey}，连续失败 ${nextConsecFails} 次）执行失败：${errText}`, ts: now },
        meta: { jobKey: opts.jobKey, periodKey: opts.periodKey, attempts, consecutiveFailures: nextConsecFails },
      });
    } catch (whErr: unknown) { logSystemError("runTrackedCronJob", "sendOperatorAlert", whErr, { jobKey: opts.jobKey, periodKey: opts.periodKey }); }
    try {
      const alertPhone = await resolveAdminAlertPhone(ctx.db);
      if (alertPhone) {
        await sendDedupAdminUrgentSms(ctx.db, { dedupId: `alert_cron_fail_sms_${opts.jobKey}_${alertPeriod}`, scene: "cron_job_failed_sms", payload: { jobKey: opts.jobKey, periodKey: opts.periodKey, attempts, consecutiveFailures: nextConsecFails, error: errText }, phone: alertPhone, templateCode: "SMS_CRON_JOB_FAILED", smsParams: { jobKey: opts.jobKey, periodKey: alertPeriod }, notifyPort: ctx.ports.notify, nowUtcMs: now });
      }
    } catch (smsErr: unknown) { logSystemError("runTrackedCronJob", "sendDedupAdminUrgentSms", smsErr, { jobKey: opts.jobKey, periodKey: opts.periodKey }); }
    throw err;
  }
}
async function executeDailySettleAndReconcile(ctx: CloudRequestContext, now: number, p: Record<string, unknown> = {}) {
  const ymd = formatCstCompactYmd(now);
  const settle = await fulfillment.sweepSettleEligiblePackages(ctx.db, now);
  const rec = await reconcileAllWeaverAccounts(ctx.db, undefined, { incremental: true, nowUtcMs: now, forceFullScan: p.forceFullScan === true });
  let analyticsError: string | undefined;
  try {
    await computeAndPersistAnalyticsSnapshot(ctx.db, now);
  } catch (err: unknown) {
    analyticsError = errMsgOf(err);
    logSystemError("cron.dailySettleAndReconcile", "computeAndPersistAnalyticsSnapshot", err, { ymd });
    await emitAdminSystemAlert(ctx.db, {
      alertId: `alert_analytics_snapshot_fail_${ymd}`,
      scene: "analytics_snapshot_failed",
      nowUtcMs: now,
      payload: { ymd, error: analyticsError },
    });
    await sendOperatorAlert({
      db: ctx.db,
      nowUtcMs: now,
      dedupKey: `analyticsSnapshotFail_${ymd}`,
      persistOutbox: true,
      payload: {
        kind: "analytics_snapshot_failed",
        severity: "warn",
        title: `无限天真 · 经营快照生成失败（${ymd}）`,
        message: `日终经营快照生成异常：${analyticsError}`,
        ts: now,
      },
      meta: { ymd },
    });
  }
  const hasReconcileIssue = !rec.ok || rec.mismatches.length > 0;
  const hasSettleFailure = settle.failedCount > 0;
  await mergeSystemConfig(ctx.db, "dailyReconcile", { ymd, reconciledAt: now, ok: rec.ok && !hasSettleFailure, settledReadyCount: settle.settledReadyCount, failedCount: settle.failedCount, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches }, now, undefined, "system_cron");
  let alertNotificationId: string | undefined, alertSmsSent = false, alertWebhookSent = false;
  if (hasReconcileIssue || hasSettleFailure) {
    const alertScene = hasReconcileIssue ? "daily_reconcile_mismatch" : "daily_settle_failed";
    alertNotificationId = await emitAdminSystemAlert(ctx.db, {
      alertId: `alert_reconcile_${ymd}`,
      scene: alertScene,
      nowUtcMs: now,
      payload: { ymd, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches, settleFailedCount: settle.failedCount },
    });
    if (hasSettleFailure) {
      await ensureIdempotentAlertTicket(ctx.db, {
        _id: `tkt_daily_settle_fail_${ymd}`,
        userId: "usr_admin",
        role: "weaver",
        type: "order_issue",
        relatedId: `dailySettle_${ymd}`,
        content: `日终结算（${ymd}）存在 ${settle.failedCount} 个签收包裹结算失败，请立即核查织女账户与包裹状态`,
        nowUtcMs: now,
        alertSeverity: "critical",
      });
    }
    const alertPhone = await resolveAdminAlertPhone(ctx.db);
    if (alertPhone) {
      alertSmsSent = await sendDedupAdminUrgentSms(ctx.db, {
        dedupId: `alert_reconcile_sms_${ymd}`,
        scene: hasReconcileIssue ? "daily_reconcile_mismatch_sms" : "daily_settle_failed_sms",
        payload: { ymd, mismatchCount: rec.mismatches.length, settleFailedCount: settle.failedCount },
        phone: alertPhone,
        templateCode: "SMS_LEDGER_RECONCILE_MISMATCH",
        smsParams: { ymd, mismatchCount: String(hasReconcileIssue ? rec.mismatches.length : settle.failedCount) },
        notifyPort: ctx.ports.notify,
        nowUtcMs: now,
      });
    }
    const dedupKey = `dailyReconcileWebhook_${ymd}`;
    const msgParts: string[] = [];
    if (hasReconcileIssue) msgParts.push(`检测到 ${rec.mismatches.length} 位织女账户复式账本存在差异（涉及：${rec.mismatches.slice(0, 5).join("、")}）`);
    if (hasSettleFailure) msgParts.push(`有 ${settle.failedCount} 个已签收包裹结算失败`);
    const webhookPayload: AlertWebhookPayloadInput = {
      kind: hasReconcileIssue ? "daily_reconcile_mismatch" : "daily_settle_failed",
      severity: "critical",
      title: hasReconcileIssue ? `无限天真 · 每日复式账本对账差异告警（${ymd}）` : `无限天真 · 每日织女结算失败告警（${ymd}）`,
      message: `${msgParts.join("；")}，请立即核查账本与结算明细`,
      ts: now,
    };
    const whRes = await sendOperatorAlert({
      db: ctx.db,
      nowUtcMs: now,
      dedupKey,
      outboxConfigKey: dedupKey,
      persistOutbox: true,
      outboxExtra: { ymd },
      payload: webhookPayload,
      meta: { ymd, mismatchCount: rec.mismatches.length, settleFailedCount: settle.failedCount },
    });
    alertWebhookSent = whRes.sent;
  }
  return { ...settle, reconciledWeavers: rec.reconciledWeavers, mismatches: rec.mismatches, ...(analyticsError ? { analyticsError } : {}), ...(alertNotificationId ? { alertNotificationId } : {}), ...(alertSmsSent ? { alertSmsSent } : {}), ...(alertWebhookSent ? { alertWebhookSent } : {}) };
}
async function executeDailyDueAndStockAlert(ctx: CloudRequestContext, now: number) {
  const ymd = formatCstCompactYmd(now);
  const [legalEntityId, resolvedAlertPhone] = await Promise.all([
    getConfigString(ctx.db, "finance", "legalEntityId", ctx.legalEntityId),
    resolveAdminAlertPhone(ctx.db),
  ]);
  let restockWatchError: string | undefined;
  const [alerts, restockWatch] = await Promise.all([
    governance.runDailyDueAndStockAlerts(ctx.db, now, { legalEntityId, notifyPort: ctx.ports.notify, alertPhone: resolvedAlertPhone || undefined }),
    governance.sweepRestockWatchNotifications(ctx.db, { notifyPort: ctx.ports.notify, now }).catch((err: unknown) => {
      restockWatchError = errMsgOf(err);
      logSystemError("cron.dailyDueAndStockAlert", "sweepRestockWatchNotifications", err, { ymd });
      return { checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 1, error: restockWatchError };
    }),
  ]);
  if (restockWatchError || restockWatch.failedCount > 0) {
    const errDetail = restockWatchError ?? `共 ${restockWatch.failedCount} 条补货提醒发送失败`;
    if (!restockWatchError) {
      logSystemError("cron.dailyDueAndStockAlert", "sweepRestockWatchNotifications", new Error(errDetail), { ymd, failedCount: restockWatch.failedCount });
    }
    await emitAdminSystemAlert(ctx.db, {
      alertId: `alert_restock_watch_fail_${ymd}`,
      scene: "restock_watch_failed",
      nowUtcMs: now,
      payload: { ymd, failedCount: restockWatch.failedCount, error: errDetail },
    });
    await sendOperatorAlert({
      db: ctx.db,
      nowUtcMs: now,
      dedupKey: `restockWatchFail_${ymd}`,
      persistOutbox: true,
      payload: {
        kind: "restock_watch_failed",
        severity: "warn",
        title: `无限天真 · 补货提醒发送异常（${ymd}）`,
        message: `每日补货提醒任务失败：${errDetail}`,
        ts: now,
      },
      meta: { ymd, failedCount: restockWatch.failedCount },
    });
  }
  let alertWebhookSent = false;
  if (alerts.taxAlertTriggered || alerts.nearDuePackageIds.length > 0 || alerts.staleStockDocIds.length > 0) {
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
    const whRes = await sendOperatorAlert({
      db: ctx.db,
      nowUtcMs: now,
      dedupKey,
      outboxConfigKey: dedupKey,
      persistOutbox: true,
      outboxExtra: { ymd },
      payload: webhookPayload,
      meta: { ymd },
    });
    alertWebhookSent = whRes.sent;
  }
  return { ...alerts, restockWatch, ...(alertWebhookSent ? { alertWebhookSent } : {}) };
}
async function executeWeeklyGovernance(ctx: CloudRequestContext, now: number) {
  return governance.runWeeklyGovernance(ctx.db, now);
}
export const routes = {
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
    const maxWaitingPerTick = optionalBoundedInt(p.maxWaitingPerTick, "maxWaitingPerTick", 1, 500);
    const cst = toCstDate(now);
    const periodKey = `${formatCstCompactYmd(now)}H${String(cst.getUTCHours()).padStart(2, "0")}M${String(Math.floor(cst.getUTCMinutes() / 5) * 5).padStart(2, "0")}`;
    return runTrackedCronJob(ctx, now, { jobKey: "dispatchTick", periodKey }, async () => {
      const dispCfg = await getTypedConfig(ctx.db, "dispatch"), dispatchWindow = resolveDispatchWindow(dispCfg);
      return dispatch.dispatchPoolTick(ctx.db, {
        nowUtcMs: now, notifyPort: ctx.ports.notify,
        ...(typeof dispCfg.miniappHorizonDays === "number" ? { mpHorizonDays: dispCfg.miniappHorizonDays } : {}),
        ...(typeof dispCfg.douyinHorizonDays === "number" ? { liveHorizonDays: dispCfg.douyinHorizonDays } : {}),
        ...(typeof dispCfg.offerWindowMin === "number" ? { offerWindowMin: dispCfg.offerWindowMin } : {}),
        ...(maxWaitingPerTick !== undefined ? { maxWaitingPerTick } : {}), ...(dispatchWindow ? { dispatchWindow } : {}),
      });
    });
  }),
  "cron.fiveMinuteWatchdog": cronRoute(async ({ ctx, now, requestId }) => {
    const [dispCfg, preWatchdogDtDoc] = await Promise.all([
      getTypedConfig(ctx.db, "dispatch"),
      ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "cronJob_dispatchTick"),
    ]);
    const preWatchdogDtLastOk = readConfigValue<unknown>(preWatchdogDtDoc, "lastSucceededAt", null);
    const alertDeliveryErrors: Record<string, string> = {};
    const tasks = [
      ["offers", () => dispatch.sweepOffersAndStalledPackages(ctx.db, now, { notifyPort: ctx.ports.notify, ...(typeof dispCfg.stallPingHours === "number" ? { stallPingHours: dispCfg.stallPingHours } : {}), ...(typeof dispCfg.stallReclaimHours === "number" ? { stallReclaimHours: dispCfg.stallReclaimHours } : {}) })],
      ["stock", () => releaseExpiredReservations(ctx.db, now)],
      ["sla", () => fulfillment.sweepPhotoReviewSla(ctx.db, now)],
      ["unpaidOrders", async () => {
        const res = await mall.sweepExpiredUnpaidOrders(ctx.db, now, { paymentPort: ctx.ports.payment });
        if ((res.healFailedOrders ?? 0) > 0) {
          throw new Error(`已支付订单自动补单失败 ${res.healFailedOrders} 笔：${(res.healErrors ?? []).slice(0, 3).join("；")}`);
        }
        return res;
      }],
      ["smsReminders", () => governance.sweepOfferPreExpirySmsReminders(ctx.db, ctx.ports.notify, now)],
      ["pickupRetries", () => fulfillment.sweepUnscheduledMpPickups(ctx.db, ctx.ports.logistics, now)],
      ["overdueMpPickups", () => fulfillmentSweeps.sweepOverdueMpPickups(ctx.db, ctx.ports.logistics, now)],
      ["selfShipAutoConfirm", () => fulfillmentSweeps.sweepOverdueSelfShipAutoConfirm(ctx.db, now)],
      ["wxShippingRetries", () => fulfillment.sweepPendingWeChatShippingUploads(ctx.db, ctx.ports.shipping, now)],
      ["stuckRefunds", () => runStuckRefundDrain(ctx, now, 25_000)],
      ["stateWatch", () => sweepStaleStates(ctx.db, now)],
      ["workstationHeartbeat", async () => {
        const hbDoc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "workstationHeartbeat");
        const hb = (hbDoc?.value && typeof hbDoc.value === "object" && !Array.isArray(hbDoc.value) ? hbDoc.value : hbDoc ?? {}) as Record<string, unknown>;
        const lastHeartbeatAt = typeof hb.lastHeartbeatAt === "number" ? hb.lastHeartbeatAt : undefined;
        const shopId = trimmedStr(hb.shopId) || "D1";
        const isProdEnv = ctx.envStage === "prod" || process.env.NODE_ENV === "production";
        if (!hbDoc || lastHeartbeatAt === undefined) {
          if (hb.autopilotEnabled === false && !isProdEnv) {
            return { checked: true, stale: false, alerted: false };
          }
          const deviceDocs = await ctx.db.findWhere<SystemConfigDoc>(
            COLLECTIONS.CONFIG,
            {},
            (d) => d._id.startsWith("admin_device_session:"),
          );
          const activeDevices = deviceDocs.filter((d) => isActiveAdminDeviceSession(d, now));
          const expectHeartbeat = isProdEnv || activeDevices.length > 0 || hb.autopilotEnabled === true;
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
          const res = await deliverWorkstationIncidentAlert({
            ctx,
            now,
            hb,
            anchorAt: firstExpectedAt,
            incidentKey: `ws_never_seen_${firstExpectedAt}`,
            legacyField: "neverSeenAlertedAt",
            smsField: "neverSeenSmsAlertedAt",
            webhookField: "neverSeenWebhookAlertedAt",
            smsLastField: "neverSeenSmsLastAlertedAt",
            webhookLastField: "neverSeenWebhookLastAlertedAt",
            alertIdPrefix: "alert_ws_never_seen",
            alertScene: "workstation_heartbeat_never_seen",
            smsScene: "workstation_heartbeat_never_seen_sms",
            smsTemplateCode: "SMS_WORKSTATION_OFFLINE",
            smsParams: { shopId, ageMin: String(ageMin) },
            webhookKind: "heartbeat_never_seen",
            webhookTitle: "无限天真 · 发件工作站首次接入超时未上报心跳",
            webhookMessage: `工作站（${shopId}）自部署接入起已超过 ${ageMin} 分钟未收到首次心跳，请检查常驻电脑与本机助手是否已正常启动`,
            shopId,
            alertPayload: { shopId, firstExpectedAt, ageMin },
          });
          if (res.alertError) alertDeliveryErrors.workstationHeartbeatAlert = res.alertError;
          if (res.deduped) return { checked: true, stale: true, neverSeen: true, ageMin, alerted: false, deduped: true };
          return { checked: true, stale: true, neverSeen: true, alerted: true, smsSent: res.smsSent, webhookSent: res.webhookSent };
        }
        const ageMs = Math.max(0, now - lastHeartbeatAt);
        const ageMin = Number((ageMs / 60_000).toFixed(1));
        const pulseRes = await deliverWorkstationPulseAttention({ ctx, now, hb, shopId });
        if (pulseRes.errors.length > 0) alertDeliveryErrors.workstationPulse = pulseRes.errors.join("; ").slice(0, 400);
        const criticalHaltReason = trimmedStr(hb.criticalHaltReason);
        const criticalHaltAt = typeof hb.criticalHaltAt === "number" ? hb.criticalHaltAt : undefined;
        let criticalHaltRes: { alerted: boolean; deduped: boolean; smsSent: boolean; webhookSent: boolean; alertError?: string } | undefined;
        if (criticalHaltReason && criticalHaltAt !== undefined) {
          criticalHaltRes = await deliverWorkstationIncidentAlert({
            ctx,
            now,
            hb,
            anchorAt: criticalHaltAt,
            incidentKey: `ws_critical_halt_${criticalHaltAt}`,
            legacyField: "criticalHaltAlertedAt",
            smsField: "criticalHaltSmsAlertedAt",
            webhookField: "criticalHaltWebhookAlertedAt",
            smsLastField: "criticalHaltSmsLastAlertedAt",
            webhookLastField: "criticalHaltWebhookLastAlertedAt",
            alertIdPrefix: "alert_ws_critical_halt",
            alertScene: "workstation_critical_halt",
            smsScene: "workstation_critical_halt_sms",
            smsTemplateCode: "SMS_WORKSTATION_CRITICAL_HALT",
            smsParams: { shopId, criticalHaltReason },
            webhookKind: "critical_halt",
            webhookTitle: "无限天真 · 工作站严重异常停机告警",
            webhookMessage: `工作站（${shopId}）触发严重异常熔断停机（原因：${criticalHaltReason}），自动化发货已停止，请立即核查`,
            shopId,
            alertPayload: { shopId, criticalHaltAt, criticalHaltReason },
          });
          if (criticalHaltRes.alertError) alertDeliveryErrors.workstationHeartbeatAlert = criticalHaltRes.alertError;
          // Only return early when heartbeat is still fresh; if workstation also went offline (stale), fall through to offline outage alerting.
          if (ageMs <= WORKSTATION_HEARTBEAT_STALE_MS) {
            if (criticalHaltRes.deduped) {
              return { checked: true, stale: false, ageMin, criticalHalt: true, alerted: pulseRes.alerted, deduped: !pulseRes.alerted };
            }
            return { checked: true, stale: false, ageMin, criticalHalt: true, alerted: true, smsSent: criticalHaltRes.smsSent, webhookSent: criticalHaltRes.webhookSent };
          }
        }
        const prodStandbyStale = hb.autopilotEnabled === false && isProdEnv && ageMs > WORKSTATION_PROD_STANDBY_MAX_MS;
        if (hb.autopilotEnabled === false && !prodStandbyStale && !criticalHaltRes) {
          return { checked: true, stale: false, alerted: pulseRes.alerted };
        }
        if (ageMs <= WORKSTATION_HEARTBEAT_STALE_MS) {
          const riskPausedSinceAt = typeof hb.riskPausedSinceAt === "number" ? hb.riskPausedSinceAt : undefined;
          if (hb.riskPaused === true && riskPausedSinceAt !== undefined && now - riskPausedSinceAt >= 30 * MINUTE_MS) {
            const pausedMin = Number((Math.max(0, now - riskPausedSinceAt) / 60_000).toFixed(1));
            const riskReason = trimmedStr(hb.riskReason) || "风控熔断";
            const res = await deliverWorkstationIncidentAlert({
              ctx,
              now,
              hb,
              anchorAt: riskPausedSinceAt,
              incidentKey: `ws_risk_pause_${riskPausedSinceAt}`,
              legacyField: "riskPauseAlertedSinceAt",
              smsField: "riskPauseSmsAlertedSinceAt",
              webhookField: "riskPauseWebhookAlertedSinceAt",
              smsLastField: "riskPauseSmsLastAlertedAt",
              webhookLastField: "riskPauseWebhookLastAlertedAt",
              alertIdPrefix: "alert_ws_risk_pause",
              alertScene: "workstation_risk_pause_prolonged",
              smsScene: "workstation_risk_pause_prolonged_sms",
              smsTemplateCode: "SMS_WORKSTATION_RISK_PAUSED",
              smsParams: { shopId, pausedMin: String(pausedMin), riskReason },
              webhookKind: "risk_pause_prolonged",
              webhookTitle: "无限天真 · 工作站长期风控熔断告警",
              webhookMessage: `工作站（${shopId}）已持续风控熔断暂停 ${pausedMin} 分钟（原因：${riskReason}），请及时处理滑块验证或重新登录后恢复`,
              shopId,
              alertPayload: { shopId, riskPausedSinceAt, pausedMin, riskReason },
            });
            if (res.alertError) alertDeliveryErrors.workstationHeartbeatAlert = res.alertError;
            if (res.deduped) return { checked: true, stale: false, ageMin, riskPaused: true, alerted: pulseRes.alerted, deduped: !pulseRes.alerted };
            return { checked: true, stale: false, ageMin, riskPaused: true, pausedMin, alerted: true, smsSent: res.smsSent, webhookSent: res.webhookSent };
          }
          if (hb.autopilotEnabled !== true) return { checked: true, stale: false, alerted: pulseRes.alerted };
          return { checked: true, stale: false, ageMin, alerted: pulseRes.alerted };
        }
        if (hb.autopilotEnabled !== true && !prodStandbyStale && !criticalHaltRes) {
          return { checked: true, stale: false, alerted: false };
        }
        const staleMsg = prodStandbyStale
          ? `生产环境工作站（${shopId}）处于停用待命状态且已超过 ${ageMin} 分钟无心跳（超 2 小时阈值），请立即核查常驻电脑与自动值守开关`
          : `工作站（${shopId}）已超过 ${ageMin} 分钟无心跳，请检查常驻电脑是否休眠、断网或进程退出`;
        const outageRes = await deliverWorkstationIncidentAlert({
          ctx,
          now,
          hb,
          anchorAt: lastHeartbeatAt,
          incidentKey: `ws_offline_${lastHeartbeatAt}`,
          legacyField: "outageAlertedForHeartbeatAt",
          smsField: "outageSmsAlertedAt",
          webhookField: "outageWebhookAlertedAt",
          smsLastField: "outageSmsLastAlertedAt",
          webhookLastField: "outageWebhookLastAlertedAt",
          alertIdPrefix: "alert_ws_offline",
          alertScene: "workstation_heartbeat_stale",
          smsScene: "workstation_heartbeat_stale_sms",
          smsTemplateCode: "SMS_WORKSTATION_OFFLINE",
          smsParams: { shopId, ageMin: String(ageMin) },
          webhookKind: "heartbeat_stale",
          webhookTitle: "无限天真 · 发件工作站失联告警",
          webhookMessage: staleMsg,
          shopId,
          alertPayload: { shopId, lastHeartbeatAt, ageMin, ...(prodStandbyStale ? { prodStandbyStale: true } : {}), ...(criticalHaltRes ? { criticalHaltReason } : {}) },
        });
        if (outageRes.alertError) alertDeliveryErrors.workstationHeartbeatAlert = outageRes.alertError;
        if (outageRes.deduped && !(criticalHaltRes && !criticalHaltRes.deduped)) {
          return { checked: true, stale: true, ageMin, ...(criticalHaltRes ? { criticalHalt: true } : {}), alerted: false, deduped: true };
        }
        return {
          checked: true,
          stale: true,
          ageMin,
          ...(criticalHaltRes ? { criticalHalt: true } : {}),
          alerted: true,
          smsSent: outageRes.smsSent || Boolean(criticalHaltRes?.smsSent),
          webhookSent: outageRes.webhookSent || Boolean(criticalHaltRes?.webhookSent),
        };
      }],
      ["scheduledCronCatchup", async () => {
        const ymd = formatCstCompactYmd(now);
        const cst = toCstDate(now);
        const hm = `${String(cst.getUTCHours()).padStart(2, "0")}:${String(cst.getUTCMinutes()).padStart(2, "0")}`;
        const dow = cst.getUTCDay();
        const weekYmd = currentCstMondayCompactYmd(now);
        const dailyRecDoc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile");
        const dailyRecYmd = trimmedStr(readConfigValue<unknown>(dailyRecDoc, "ymd", ""));
        const dispatchWindow = resolveDispatchWindow(dispCfg) ?? { start: DEFAULT_SETTINGS_VALUES.dispatch.dispatchStart, end: DEFAULT_SETTINGS_VALUES.dispatch.dispatchEnd };
        const inDispatchWin = isWithinDispatchWindowCst(now, dispatchWindow.start, dispatchWindow.end);
        const dtPeriodKey = `${ymd}H${String(cst.getUTCHours()).padStart(2, "0")}M${String(Math.floor(cst.getUTCMinutes() / 5) * 5).padStart(2, "0")}`;
        const dtPreStatus = trimmedStr(readConfigValue<unknown>(preWatchdogDtDoc, "status", ""));
        const dtDue = inDispatchWin && (
          dtPreStatus === "failed" ||
          (ctx.envStage === "prod" && typeof preWatchdogDtLastOk === "number" && Number.isFinite(preWatchdogDtLastOk) && now - preWatchdogDtLastOk >= 10 * MINUTE_MS)
        );
        const dailySettlePartialReason = (r: Awaited<ReturnType<typeof executeDailySettleAndReconcile>>) =>
          r.failedCount > 0 ? `settle_failed:${r.failedCount}` : r.mismatches.length > 0 ? `reconcile_mismatch:${r.mismatches.length}` : r.analyticsError ? `analytics_error:${r.analyticsError}` : undefined;
        const dailyDuePartialReason = (r: Awaited<ReturnType<typeof executeDailyDueAndStockAlert>>) =>
          r.restockWatch.failedCount > 0 ? `restock_watch_failed:${r.restockWatch.failedCount}` : undefined;
        const specs: ReadonlyArray<{ jobKey: TrackedCronJobKey; periodKey: string; due: boolean; run: () => Promise<unknown>; partialFailureReason?: (result: unknown) => string | undefined }> = [
          { jobKey: "dispatchTick", periodKey: dtPeriodKey, due: dtDue, run: () => dispatch.dispatchPoolTick(ctx.db, { nowUtcMs: now, notifyPort: ctx.ports.notify, ...(typeof dispCfg.miniappHorizonDays === "number" ? { mpHorizonDays: dispCfg.miniappHorizonDays } : {}), ...(typeof dispCfg.douyinHorizonDays === "number" ? { liveHorizonDays: dispCfg.douyinHorizonDays } : {}), ...(typeof dispCfg.offerWindowMin === "number" ? { offerWindowMin: dispCfg.offerWindowMin } : {}), dispatchWindow }) },
          { jobKey: "dailySettleAndReconcile", periodKey: ymd, due: hm >= "02:15", run: () => executeDailySettleAndReconcile(ctx, now, {}), partialFailureReason: (r) => dailySettlePartialReason(r as Awaited<ReturnType<typeof executeDailySettleAndReconcile>>) },
          { jobKey: "dailyDueAndStockAlert", periodKey: ymd, due: hm >= "09:15", run: () => executeDailyDueAndStockAlert(ctx, now), partialFailureReason: (r) => dailyDuePartialReason(r as Awaited<ReturnType<typeof executeDailyDueAndStockAlert>>) },
          { jobKey: "weeklyGovernance", periodKey: weekYmd, due: dow !== 1 || hm >= "09:15", run: () => executeWeeklyGovernance(ctx, now) },
        ];
        const caughtUp: string[] = [], failed: Record<string, string> = {}, exhausted: string[] = [], skippedBackoff: string[] = [];
        for (const spec of specs) {
          const jobDoc = await ctx.db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, `cronJob_${spec.jobKey}`);
          const docPeriod = trimmedStr(readConfigValue<unknown>(jobDoc, "periodKey", ""));
          const docStatus = trimmedStr(readConfigValue<unknown>(jobDoc, "status", ""));
          const startedAtRaw = readConfigValue<unknown>(jobDoc, "startedAt", undefined), failedAtRaw = readConfigValue<unknown>(jobDoc, "failedAt", undefined);
          const startedAt = typeof startedAtRaw === "number" ? startedAtRaw : undefined, failedAt = typeof failedAtRaw === "number" ? failedAtRaw : undefined;
          const attemptsRaw = readConfigValue<unknown>(jobDoc, "attempts", 0), failsRaw = readConfigValue<unknown>(jobDoc, "consecutiveFailures", undefined);
          const attempts = docPeriod === spec.periodKey && typeof attemptsRaw === "number" && Number.isSafeInteger(attemptsRaw) && attemptsRaw >= 0 ? attemptsRaw : 0;
          const sameFailWindow = Boolean(docPeriod) && (spec.jobKey === "dispatchTick" ? docPeriod.slice(0, 8) === spec.periodKey.slice(0, 8) : docPeriod === spec.periodKey);
          const consecutiveFailures = !sameFailWindow ? 0 : typeof failsRaw === "number" && Number.isSafeInteger(failsRaw) && failsRaw >= 0 ? failsRaw : (docStatus === "failed" ? attempts : 0);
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

          if (consecutiveFailures >= 3) {
            exhausted.push(spec.jobKey);
            const exAlertPeriod = spec.jobKey === "dispatchTick" ? spec.periodKey.slice(0, 11) : spec.periodKey;
            const lastError = trimmedStr(readConfigValue<unknown>(jobDoc, "lastError", "")) || "已达最大自动补跑次数";
            await emitAdminSystemAlert(ctx.db, { alertId: `alert_cron_exhausted_${spec.jobKey}_${exAlertPeriod}`, scene: "cron_job_exhausted", nowUtcMs: now, payload: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, consecutiveFailures, lastError } }).catch((e: unknown) => { logSystemError("cron.fiveMinuteWatchdog", "scheduledCronCatchup.emitAlert", e, { jobKey: spec.jobKey }); });
            try {
              const exDedupKey = `cronExhaustedWebhook_${spec.jobKey}_${exAlertPeriod}`;
              const whRes = await sendOperatorAlert({
                db: ctx.db, nowUtcMs: now, dedupKey: exDedupKey, outboxConfigKey: exDedupKey, persistOutbox: true, outboxExtra: { jobKey: spec.jobKey, periodKey: spec.periodKey },
                payload: { kind: "cron_job_exhausted", severity: "critical", title: `无限天真 · 定时任务补跑耗尽告警（${spec.jobKey} / ${exAlertPeriod}）`, message: `定时任务 ${spec.jobKey}（周期 ${spec.periodKey}）已连续失败 ${consecutiveFailures} 次并停止自动补跑，最近错误：${lastError}`, ts: now },
                meta: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, consecutiveFailures },
              });
              if (whRes.error) alertDeliveryErrors[`cronExhausted_${spec.jobKey}`] = whRes.error;
            } catch (whErr: unknown) { logSystemError("cron.fiveMinuteWatchdog", "scheduledCronCatchup.sendOperatorAlert", whErr, { jobKey: spec.jobKey }); alertDeliveryErrors[`cronExhausted_${spec.jobKey}`] = errMsgOf(whErr); }
            try {
              const alertPhone = await resolveAdminAlertPhone(ctx.db);
              if (alertPhone) {
                await sendDedupAdminUrgentSms(ctx.db, { dedupId: `alert_cron_exhausted_sms_${spec.jobKey}_${exAlertPeriod}`, scene: "cron_job_exhausted_sms", payload: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, consecutiveFailures, lastError }, phone: alertPhone, templateCode: "SMS_CRON_JOB_EXHAUSTED", smsParams: { jobKey: spec.jobKey, periodKey: exAlertPeriod, attempts: String(consecutiveFailures) }, notifyPort: ctx.ports.notify, nowUtcMs: now });
              }
            } catch (smsErr: unknown) { logSystemError("cron.fiveMinuteWatchdog", "scheduledCronCatchup.sendSms", smsErr, { jobKey: spec.jobKey }); }
            continue;
          }

          if (docPeriod === spec.periodKey && docStatus === "failed" && failedAt !== undefined && now - failedAt < 5 * MINUTE_MS) {
            skippedBackoff.push(spec.jobKey);
            continue;
          }

          try {
            const catchupRes = await runTrackedCronJob(ctx, now, {
              jobKey: spec.jobKey,
              periodKey: spec.periodKey,
              ...(spec.partialFailureReason ? { partialFailureReason: spec.partialFailureReason } : {}),
            }, spec.run);
            const partialFail = spec.partialFailureReason?.(catchupRes);
            if (partialFail) failed[spec.jobKey] = partialFail;
            else caughtUp.push(spec.jobKey);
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
        const drainRes = await drainAlertOutbox(ctx.db, now);
        if (drainRes.errors.length > 0) {
          alertDeliveryErrors.pendingAlertWebhooks = drainRes.errors.join("; ").slice(0, 500);
        }
        return {
          checkedCount: drainRes.checkedCount,
          retriedCount: drainRes.retriedCount,
          deliveredCount: drainRes.deliveredCount,
          stillPendingCount: drainRes.stillPendingCount,
          ...(drainRes.expiredCount > 0 ? { expiredCount: drainRes.expiredCount } : {}),
          ...(drainRes.backoffSkippedCount > 0 ? { backoffSkippedCount: drainRes.backoffSkippedCount } : {}),
        };
      }],
    ] as const;
    const settled = await Promise.allSettled(tasks.map(([, fn]) => fn()));
    const out: Record<string, unknown> = {}, subtaskErrors: Record<string, string> = {};
    tasks.forEach(([name], i) => {
      const res = settled[i]!;
      if (res.status === "fulfilled") { out[name] = res.value; return; }
      const message = errMsgOf(res.reason);
      subtaskErrors[name] = message; out[name] = { error: message };
      console.error(JSON.stringify({ level: "error", service: "wxtz-api", requestId, action: "cron.fiveMinuteWatchdog", subtask: name, message, ...(res.reason instanceof Error && res.reason.stack ? { stack: res.reason.stack } : {}) }));
    });
    try {
      const PUSH_CLAIM_LEASE_MS = 2 * MINUTE_MS;
      const openCritical = await ctx.db.findWhere<AlertTicketDoc>(
        COLLECTIONS.TICKETS,
        { status: "open" },
        (t) => {
          if (t.alertSeverity !== "critical") return false;
          if (t.pushClaimedAt && now - t.pushClaimedAt < PUSH_CLAIM_LEASE_MS) return false;
          const lastAt = t.lastAlertedAt ?? t.pushedAt;
          return evaluateIncidentAlert({ incidentKey: `critical_ticket_${t._id}`, lastAlertedAt: lastAt, nowUtcMs: now }).shouldAlert;
        },
      );
      if (openCritical.length === 0) {
        out.criticalTicketAlerts = { scanned: 0, pushed: 0, failed: 0 };
      } else {
        const channels = await resolveAlertWebhookChannels(ctx.db);
        if (!channels.hasActiveChannel) {
          out.criticalTicketAlerts = { scanned: openCritical.length, pushed: 0, failed: 0, skippedNoWebhook: true };
        } else {
          const claimed: AlertTicketDoc[] = [];
          await runBounded(openCritical, 6, async (tkt) => {
            const claimRes = await ctx.db.atomicUpdate<AlertTicketDoc>(
              COLLECTIONS.TICKETS,
              tkt._id,
              (cur) => {
                if (cur.status !== "open") return false;
                if (cur.pushClaimedAt && now - cur.pushClaimedAt < PUSH_CLAIM_LEASE_MS) return false;
                const lastAt = cur.lastAlertedAt ?? cur.pushedAt;
                return evaluateIncidentAlert({ incidentKey: `critical_ticket_${cur._id}`, lastAlertedAt: lastAt, nowUtcMs: now }).shouldAlert;
              },
              (cur) => ({ ...cur, pushClaimedAt: now, updatedAt: now }),
            );
            if (claimRes.updated && claimRes.doc) claimed.push(claimRes.doc);
          });
          let pushed = 0, failed = 0;
          const ticketAlertErrors: string[] = [];
          if (claimed.length > 5) {
            const lines = claimed.slice(0, 8).map((t, i) => `${i + 1}. [${t.relatedId ?? t._id}] ${t.content.slice(0, 120)}`);
            if (claimed.length > 8) lines.push(`... 其余 ${claimed.length - 8} 条高危工单请登录总控台查看`);
            const batchKey = `critical_ticket_batch_${claimed.map((t) => `${t._id}:${t.lastAlertedAt ?? t.pushedAt ?? 0}`).sort().join(",")}`;
            const res = await sendOperatorAlert({
              db: ctx.db,
              nowUtcMs: now,
              dedupKey: batchKey,
              persistOutbox: false,
              payload: {
                kind: "critical_ticket",
                severity: "critical",
                title: `无限天真 · 高危工单批量告警（共 ${claimed.length} 条）`,
                message: lines.join("\n"),
                ts: now,
              },
              meta: { count: claimed.length, ticketIds: claimed.map((t) => t._id).slice(0, 10) },
            });
            if (res.sent) {
              await runBounded(claimed, 6, async (tkt) => {
                const ack = await ctx.db.atomicUpdate<AlertTicketDoc>(COLLECTIONS.TICKETS, tkt._id, (cur) => cur.status === "open", (cur) => ({ ...cur, pushedAt: cur.pushedAt ?? now, lastAlertedAt: now, pushClaimedAt: undefined, updatedAt: now }));
                if (ack.updated) pushed++;
              });
            } else {
              await runBounded(claimed, 6, async (tkt) => {
                const rel = await ctx.db.atomicUpdate<AlertTicketDoc>(COLLECTIONS.TICKETS, tkt._id, (cur) => cur.pushClaimedAt === now, (cur) => ({ ...cur, pushClaimedAt: undefined, updatedAt: now }));
                if (!rel.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "criticalTicketAlerts.releaseClaimMissed", ticketId: tkt._id }));
              });
              if (!res.deduped) {
                failed = claimed.length;
                if (res.error) ticketAlertErrors.push(res.error);
              }
            }
          } else {
            await runBounded(claimed, 6, async (tkt) => {
              const lastAt = tkt.lastAlertedAt ?? tkt.pushedAt;
              const decision = evaluateIncidentAlert({ incidentKey: `critical_ticket_${tkt._id}`, lastAlertedAt: lastAt, nowUtcMs: now });
              const res = await sendOperatorAlert({
                db: ctx.db,
                nowUtcMs: now,
                dedupKey: decision.dedupKey,
                persistOutbox: false,
                payload: {
                  kind: "critical_ticket",
                  severity: "critical",
                  title: decision.isRealert
                    ? `无限天真 · 高危工单持续未处理提醒（${tkt.relatedId ?? tkt._id}）`
                    : `无限天真 · 高危工单告警（${tkt.relatedId ?? tkt._id}）`,
                  message: tkt.content,
                  ts: now,
                },
                meta: { ticketId: tkt._id, relatedId: tkt.relatedId, realert: decision.isRealert },
              });
              if (res.sent) {
                const ack = await ctx.db.atomicUpdate<AlertTicketDoc>(COLLECTIONS.TICKETS, tkt._id, (cur) => cur.status === "open", (cur) => ({ ...cur, pushedAt: cur.pushedAt ?? now, lastAlertedAt: now, pushClaimedAt: undefined, updatedAt: now }));
                if (ack.updated) pushed++;
              } else {
                const rel = await ctx.db.atomicUpdate<AlertTicketDoc>(COLLECTIONS.TICKETS, tkt._id, (cur) => cur.pushClaimedAt === now, (cur) => ({ ...cur, pushClaimedAt: undefined, updatedAt: now }));
                if (!rel.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "criticalTicketAlerts.releaseClaimMissed", ticketId: tkt._id }));
                if (!res.deduped) {
                  failed++;
                  if (res.error) ticketAlertErrors.push(`${tkt._id}: ${res.error}`);
                }
              }
            });
          }
          if (ticketAlertErrors.length > 0) {
            alertDeliveryErrors.criticalTicketAlerts = ticketAlertErrors.join("; ").slice(0, 500);
          }
          out.criticalTicketAlerts = { scanned: openCritical.length, pushed, failed, ...(claimed.length > 5 ? { batched: true } : {}) };
        }
      }
    } catch (err: unknown) {
      const message = errMsgOf(err);
      subtaskErrors.criticalTicketAlerts = message;
      out.criticalTicketAlerts = { error: message };
      console.error(JSON.stringify({ level: "error", service: "wxtz-api", requestId, action: "cron.fiveMinuteWatchdog", subtask: "criticalTicketAlerts", message, ...(err instanceof Error && err.stack ? { stack: err.stack } : {}) }));
    }
    // Watchdog check/alert for newly created dlq_external_call records (L3-06 / L4-11).
    try {
      const DLQ_CLAIM_LEASE_MS = 2 * MINUTE_MS;
      const openDlqDocs = await ctx.db.findWhere<NotificationDoc>(
        COLLECTIONS.NOTIFICATIONS,
        { channel: "system_alert", scene: DLQ_SCENE, status: "queued" },
        undefined,
        { orderBy: { field: "updatedAt", direction: "desc" }, limit: 100 },
      );
      const alertPhone = await resolveAdminAlertPhone(ctx.db);
      const channels = await resolveAlertWebhookChannels(ctx.db);
      let dlqAlerted = 0;
      let dlqSmsEscalated = 0;
      for (const doc of openDlqDocs) {
        const pl = (doc.payload ?? {}) as Record<string, unknown>;
        const service = trimmedStr(pl.service) || "unknown";
        const operation = trimmedStr(pl.operation) || "unknown";
        const errorMessage = trimmedStr(pl.errorMessage) || "未知外部调用异常";
        if (service === "alert_webhook") {
          // Escalate broken alert webhook DLQs via SMS only (avoid infinite webhook self-loop).
          if (alertPhone && !pl.smsEscalatedAt) {
            const smsOk = await sendDedupAdminUrgentSms(ctx.db, {
              dedupId: `alert_dlq_wh_sms_${doc._id}`,
              scene: "dlq_alert_webhook_sms",
              payload: { dlqId: doc._id, service, operation, errorMessage },
              phone: alertPhone,
              templateCode: "SMS_ALERT_WEBHOOK_DLQ",
              smsParams: { dlqId: doc._id, operation },
              notifyPort: ctx.ports.notify,
              nowUtcMs: now,
            });
            if (smsOk) {
              const escUpd = await ctx.db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, doc._id, (cur) => cur.status === "queued", (cur) => ({ ...cur, payload: { ...(cur.payload ?? {}), smsEscalatedAt: now }, updatedAt: now }));
              if (escUpd.updated) dlqSmsEscalated += 1;
            }
          }
          continue;
        }
        if (pl.alertedAt) continue;
        const claimedAt = typeof pl.alertClaimedAt === "number" ? pl.alertClaimedAt : 0;
        if (claimedAt > 0 && now - claimedAt < DLQ_CLAIM_LEASE_MS) continue;
        if (!channels.hasActiveChannel && !alertPhone) continue;
        const claimRes = await ctx.db.atomicUpdate<NotificationDoc>(
          COLLECTIONS.NOTIFICATIONS,
          doc._id,
          (cur) => {
            const cpl = (cur.payload ?? {}) as Record<string, unknown>;
            if (cur.status !== "queued" || cpl.alertedAt) return false;
            const cAt = typeof cpl.alertClaimedAt === "number" ? cpl.alertClaimedAt : 0;
            return cAt === 0 || now - cAt >= DLQ_CLAIM_LEASE_MS;
          },
          (cur) => ({ ...cur, payload: { ...(cur.payload ?? {}), alertClaimedAt: now }, updatedAt: now }),
        );
        if (!claimRes.updated) continue;
        let sentOrQueued = false;
        if (channels.hasActiveChannel) {
          const whRes = await sendOperatorAlert({
            db: ctx.db,
            nowUtcMs: now,
            dedupKey: `dlq_new_${doc._id}`,
            persistOutbox: true,
            payload: {
              kind: "dlq_external_call",
              severity: "critical",
              title: `无限天真 · 外部调用死信告警（${service} / ${operation}）`,
              message: `检测到新增外部调用死信 ${doc._id}（通道：${service}，操作：${operation}，错误：${errorMessage}），请及时核查并处理`,
              ts: now,
            },
            meta: { dlqId: doc._id, service, operation },
          });
          if (whRes.sent || whRes.queuedForRetry || whRes.deduped) sentOrQueued = true;
          if (whRes.error) alertDeliveryErrors[`dlqWatch_${doc._id}`] = whRes.error;
        }
        if (alertPhone) {
          const smsOk = await sendDedupAdminUrgentSms(ctx.db, {
            dedupId: `alert_dlq_sms_${doc._id}`,
            scene: "dlq_external_call_sms",
            payload: { dlqId: doc._id, service, operation, errorMessage },
            phone: alertPhone,
            templateCode: "SMS_DLQ_EXTERNAL_CALL",
            smsParams: { service, operation },
            notifyPort: ctx.ports.notify,
            nowUtcMs: now,
          });
          if (smsOk) {
            dlqSmsEscalated += 1;
            sentOrQueued = true;
          }
        }
        if (sentOrQueued) {
          const ack = await ctx.db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, doc._id, (cur) => cur.status === "queued", (cur) => ({ ...cur, payload: { ...(cur.payload ?? {}), alertedAt: now, alertClaimedAt: 0 }, updatedAt: now }));
          if (ack.updated) dlqAlerted += 1;
        } else {
          const rel = await ctx.db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, doc._id, (cur) => cur.status === "queued", (cur) => ({ ...cur, payload: { ...(cur.payload ?? {}), alertClaimedAt: 0 }, updatedAt: now }));
          if (!rel.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "dlqWatch.releaseClaimMissed", docId: doc._id }));
        }
      }
      out.dlqWatch = { scanned: openDlqDocs.length, alerted: dlqAlerted, smsEscalated: dlqSmsEscalated };
    } catch (err: unknown) {
      const message = errMsgOf(err);
      subtaskErrors.dlqWatch = message;
      out.dlqWatch = { error: message };
      logSystemError("cron.fiveMinuteWatchdog", "dlqWatch", err, { requestId });
    }
    // Check dispatchTick freshness during active dispatch window (L8-11).
    try {
      const dispatchWindow = resolveDispatchWindow(dispCfg) ?? { start: DEFAULT_SETTINGS_VALUES.dispatch.dispatchStart, end: DEFAULT_SETTINGS_VALUES.dispatch.dispatchEnd };
      if (isWithinDispatchWindowCst(now, dispatchWindow.start, dispatchWindow.end)) {
        const dtLastOk = preWatchdogDtLastOk;
        const effectiveLastOk = typeof dtLastOk === "number" && Number.isFinite(dtLastOk)
          ? Math.max(dtLastOk, computeTodayDispatchWindowStartUtcMs(now, dispatchWindow.start))
          : null;
        if (effectiveLastOk !== null && now - effectiveLastOk > DISPATCH_TICK_STALE_MS) {
          const staleMin = Number(((now - effectiveLastOk) / MINUTE_MS).toFixed(1));
          const bucket = Math.floor(now / (2 * 60 * MINUTE_MS));
          const whRes = await sendOperatorAlert({
            db: ctx.db, nowUtcMs: now, dedupKey: `dispatch_tick_stale_${dtLastOk}_${bucket}`, persistOutbox: true,
            payload: { kind: "dispatch_tick_stale", severity: "critical", title: "无限天真 · 云端整点派单任务停滞告警", message: `派单窗口（${dispatchWindow.start}-${dispatchWindow.end} CST）内 cron.dispatchTick 已超过 ${staleMin} 分钟未成功执行，请立即检查云函数定时触发器`, ts: now },
            meta: { lastSucceededAt: dtLastOk, staleMin },
          });
          if (whRes.error) alertDeliveryErrors.dispatchTickStaleAlert = whRes.error;
        }
      }
    } catch (err: unknown) {
      const message = errMsgOf(err);
      subtaskErrors.dispatchTickWatch = message;
      logSystemError("cron.fiveMinuteWatchdog", "dispatchTickWatch", err, { requestId });
    }
    // L3-01: Any non-empty fiveMinuteWatchdog subtask errors raise a deduplicated alert through alertExit.
    if (Object.keys(subtaskErrors).length > 0) {
      const failedKeys = Object.keys(subtaskErrors).sort();
      const errSummary = failedKeys.map((k) => `${k}: ${subtaskErrors[k]}`).join("；").slice(0, 400);
      const bucket = Math.floor(now / (30 * MINUTE_MS));
      const dedupKey = `watchdog_subtask_err_${formatCstCompactYmd(now)}_${bucket}_${failedKeys.join("_")}`;
      try {
        await emitAdminSystemAlert(ctx.db, {
          alertId: `alert_${dedupKey}`,
          scene: "watchdog_subtask_failed",
          nowUtcMs: now,
          payload: { failedSubtasks: failedKeys, errors: subtaskErrors },
        });
      } catch (alertErr: unknown) {
        logSystemError("cron.fiveMinuteWatchdog", "subtaskErrorAlert.emitAdmin", alertErr, { requestId });
      }
      try {
        const whRes = await sendOperatorAlert({
          db: ctx.db,
          nowUtcMs: now,
          dedupKey,
          persistOutbox: true,
          payload: {
            kind: "watchdog_subtask_failed",
            severity: "critical",
            title: `无限天真 · 云端 5 分钟巡检子任务异常（${failedKeys.join(", ")}）`,
            message: `cron.fiveMinuteWatchdog 出现子任务异常：${errSummary}`,
            ts: now,
          },
          meta: { failedSubtasks: failedKeys },
        });
        if (whRes.error) alertDeliveryErrors.watchdogSubtaskAlert = whRes.error;
      } catch (whErr: unknown) {
        logSystemError("cron.fiveMinuteWatchdog", "subtaskErrorAlert.sendOperatorAlert", whErr, { requestId });
        alertDeliveryErrors.watchdogSubtaskAlert = errMsgOf(whErr);
      }
    }
    const errors: Record<string, string> = { ...subtaskErrors, ...alertDeliveryErrors };
    // Persist cronJob_fiveMinuteWatchdog last-success / failure timestamp for B2 contract & resilience.ts.
    try {
      if (Object.keys(errors).length === 0) {
        await mergeSystemConfig(
          ctx.db,
          "cronJob_fiveMinuteWatchdog",
          { jobKey: "fiveMinuteWatchdog", status: "succeeded", lastSucceededAt: now, finishedAt: now, lastError: null },
          now,
          undefined,
          "system_cron",
        );
      } else {
        await mergeSystemConfig(ctx.db, "cronJob_fiveMinuteWatchdog", { jobKey: "fiveMinuteWatchdog", status: "failed", failedAt: now, lastError: JSON.stringify(errors).slice(0, 500) }, now, undefined, "system_cron");
      }
    } catch (persistErr: unknown) {
      logSystemError("cron.fiveMinuteWatchdog", "persistWatchdogTimestamp", persistErr, { requestId });
      errors.persistWatchdogTimestamp = errMsgOf(persistErr);
    }
    if (Object.keys(errors).length > 0) out.errors = errors;
    return out;
  }),
  "cron.dailySettleAndReconcile": cronRoute(({ ctx, now }, p) =>
    runTrackedCronJob(ctx, now, {
      jobKey: "dailySettleAndReconcile", periodKey: formatCstCompactYmd(now),
      partialFailureReason: (r) => r.failedCount > 0 ? `settle_failed:${r.failedCount}` : r.mismatches.length > 0 ? `reconcile_mismatch:${r.mismatches.length}` : r.analyticsError ? `analytics_error:${r.analyticsError}` : undefined,
    }, () => executeDailySettleAndReconcile(ctx, now, p)),
  ),
  "cron.dailyDueAndStockAlert": cronRoute(({ ctx, now }) =>
    runTrackedCronJob(ctx, now, {
      jobKey: "dailyDueAndStockAlert", periodKey: formatCstCompactYmd(now),
      partialFailureReason: (r) => r.restockWatch.failedCount > 0 ? `restock_watch_failed:${r.restockWatch.failedCount}` : undefined,
    }, () => executeDailyDueAndStockAlert(ctx, now)),
  ),
  "cron.weeklyGovernance": cronRoute(({ ctx, now }) =>
    runTrackedCronJob(ctx, now, { jobKey: "weeklyGovernance", periodKey: currentCstMondayCompactYmd(now) }, () => executeWeeklyGovernance(ctx, now)),
  ),
} satisfies RouteMap;
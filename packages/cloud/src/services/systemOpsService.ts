import {
  AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, asOrderId, asPaymentId, asRefundId, checkManualHoldOverdue, formatCstCompactYmd, toCstDate,
  type AlertWebhookPayloadInput, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc, type RefundDoc, type SystemConfigDoc,
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket, sendDedupAdminUrgentSms, type AlertTicketDoc } from "../kit/alerts.ts";
import { drainAlertOutbox, evaluateIncidentAlert, resolveAlertWebhookChannels, sendOperatorAlert } from "../kit/alertExit.ts";
import { computeAndPersistAnalyticsSnapshot } from "../kit/analytics.ts";
import { runBounded } from "../kit/concurrency.ts";
import {
  DEFAULT_SETTINGS_VALUES, computeTodayDispatchWindowStartUtcMs, extractConfigPayload, getTypedConfig,
  isWithinDispatchWindowCst, mergeSystemConfig, readConfigValue, resolveDispatchWindow, type KnownSystemConfigMap,
} from "../kit/config.ts";
import { acquireConfigLease, atomicPatchStateDoc, recordCronWatchdogStatus, releaseConfigLease, type DbAdapter, type ManagedConfigLeaseKey } from "../kit/db.ts";
import { paymentId } from "../kit/ids.ts";
import { reconcileAllWeaverAccounts } from "../kit/ledger.ts";
import { readPlainRecord, requirePlainObject, requireString } from "../kit/parse.ts";
import {
  DISPATCH_TICK_STALE_MS, DLQ_INVARIANT_QUARANTINE_SCENE, DLQ_SCENE, WORKSTATION_HEARTBEAT_STALE_MS, WORKSTATION_PROD_STANDBY_MAX_MS,
  findAdminDeviceSessionDocs, isActiveAdminDeviceSession, isDeadLetterReplayClaimActive, readDeviceSessionCreatedAt, recordDeadLetter,
} from "../kit/resilience.ts";
export { isActiveAdminDeviceSession, readDeviceSessionCreatedAt };
import { sweepStaleStates } from "../kit/stateWatch.ts";
import { releaseExpiredReservations } from "../kit/stockLock.ts";
import { transitionDoc } from "../kit/transition.ts";
import {
  normalizeKuaidi100WebhookPayload, verifyAndDecryptWxPayV3EnvelopeWithKeys, verifyKuaidi100Signature,
  type NotificationPort, type WxPayWebhookVerifierKey,
} from "../ports/index.ts";

export type TrackedCronJobKey = "dailySettleAndReconcile" | "dailyDueAndStockAlert" | "weeklyGovernance" | "dispatchTick";
type Obj = Record<string, unknown>;
type StrMap = Record<string, string>;
type HbAlertIn = {
  hb: Obj; anchorAt: number; incidentKey: string; legacyField: string; smsField: string; webhookField: string;
  smsLastField: string; webhookLastField: string; alertIdPrefix: string; alertScene: string; smsScene: string; smsTemplateCode: string;
  smsParams: StrMap; webhookKind: string; webhookTitle: string; webhookMessage: string; shopId: string; alertPayload: Obj;
};
type HbAlertOut = { alerted: boolean; deduped: boolean; smsSent: boolean; webhookSent: boolean; alertError?: string };
type SubOut<T> = T | { error: string };
type DispatchWin = { start: string; end: string };
type DispatchCfg = Partial<KnownSystemConfigMap["dispatch"]>;
type SettleRes = { settledReadyCount: number; failedCount: number };
type DueAlertsRes = { taxAlertTriggered: boolean; nearDuePackageIds: string[]; staleStockDocIds: string[] };
type SmsPort = Pick<NotificationPort, "sendUrgentSms">;

const CRON_LEASE_MS = 3 * MINUTE_MS, STALE_MS = WORKSTATION_HEARTBEAT_STALE_MS, C = COLLECTIONS, D = DEFAULT_SETTINGS_VALUES;
const errMsgOf = (r: unknown) => (r instanceof Error ? r.message : String(r));
const fErr = (msg: string) => new AppError(ERROR_CODES.FORBIDDEN, msg);
const tStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const finNum = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const nonNegInt = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const parseJson = (raw: string): unknown => JSON.parse(raw);
const warnLog = (action: string, extra: Obj) => console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action, ...extra }));
const cfgStr = (doc: SystemConfigDoc | null, k: string, fb = "") => tStr(readConfigValue(doc, k, fb));
const cfgFinNum = (doc: SystemConfigDoc | null, k: string) => finNum(readConfigValue(doc, k, undefined));
const cfgNonNegInt = (doc: SystemConfigDoc | null, k: string) => nonNegInt(readConfigValue(doc, k, undefined));
const mkCfgDoc = (id: string, m: Obj, now: number): SystemConfigDoc => ({ ...m, _id: id, value: m, updatedBy: "system_cron", updatedAt: now });

function readObj(val: unknown): Obj | undefined {
  return !val || typeof val !== "object" || Array.isArray(val) ? undefined : readPlainRecord(val);
}
function readOptStrMap(raw: unknown): Record<string, string | undefined> {
  const o = readObj(raw), out: Record<string, string | undefined> = {};
  if (o) for (const [k, v] of Object.entries(o)) if (typeof v === "string" || v === undefined) out[k] = v;
  return out;
}
export function currentCstMondayCompactYmd(nowUtcMs: number): string {
  const cst = toCstDate(nowUtcMs), dow = cst.getUTCDay();
  const mon = new Date(Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate() - (dow === 0 ? 6 : dow - 1)));
  return `${mon.getUTCFullYear()}${String(mon.getUTCMonth() + 1).padStart(2, "0")}${String(mon.getUTCDate()).padStart(2, "0")}`;
}
export async function resolveAdminAlertPhone(db: DbAdapter): Promise<string> {
  const finCfg = await db.get<SystemConfigDoc>(C.CONFIG, "finance");
  return tStr(readConfigValue(finCfg, "reconcileAlertPhone", undefined) ?? readConfigValue(finCfg, "taxAlertPhone", undefined) ?? process.env.WXTZ_ALERT_PHONE);
}
export function logSystemError(action: string, subtask: string, err: unknown, extra: Obj = {}): void {
  console.error(JSON.stringify({ level: "error", service: "wxtz-api", action, subtask, message: errMsgOf(err), ...extra, ...(err instanceof Error && err.stack ? { stack: err.stack } : {}) }));
}
const pad2 = (n: number) => String(n).padStart(2, "0");
const emitSysAlert = (db: DbAdapter, alertId: string, scene: string, nowUtcMs: number, payload: Obj) =>
  emitAdminSystemAlert(db, { alertId, scene, nowUtcMs, payload });
const sendSms = (db: DbAdapter, nowUtcMs: number, dedupId: string, scene: string, payload: Obj, phone: string, templateCode: string, smsParams: StrMap, notifyPort: SmsPort) =>
  sendDedupAdminUrgentSms(db, { dedupId, scene, payload, phone, templateCode, smsParams, notifyPort, nowUtcMs });
const sendWh = (
  db: DbAdapter,
  now: number,
  dedupKey: string,
  kind: string,
  severity: AlertWebhookPayloadInput["severity"],
  title: string,
  message: string,
  meta?: Obj,
  opts?: { persistOutbox?: boolean; outboxConfigKey?: string; outboxExtra?: Obj },
) => sendOperatorAlert({
  db, nowUtcMs: now, dedupKey, persistOutbox: opts?.persistOutbox ?? true,
  ...(opts?.outboxConfigKey ? { outboxConfigKey: opts.outboxConfigKey } : {}),
  ...(opts?.outboxExtra ? { outboxExtra: opts.outboxExtra } : {}),
  payload: { kind, severity, title, message, ts: now },
  ...(meta ? { meta } : {}),
});
const findOpenNotifsByScene = (db: DbAdapter, scene: string) =>
  db.findWhere<NotificationDoc>(C.NOTIFICATIONS, { channel: "system_alert", scene, status: "queued" }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 100 });
async function sendCronEscalationAlerts(
  db: DbAdapter,
  p: {
    now: number; notifyPort: SmsPort; action: string; subtaskPrefix: string; jobKey: TrackedCronJobKey; periodKey: string;
    alertId: string; scene: string; alertPayload: Obj; outboxDedupKey: string; outboxConfigKey: string; outboxExtra: Obj;
    webhookKind: string; webhookTitle: string; webhookMessage: string; meta: Obj;
    smsDedupId: string; smsScene: string; smsTemplateCode: string; smsParams: StrMap; onWebhookErr?: (msg: string) => void;
  },
) {
  await emitSysAlert(db, p.alertId, p.scene, p.now, p.alertPayload).catch((e: unknown) => logSystemError(p.action, `${p.subtaskPrefix}emitAdminSystemAlert`, e, { jobKey: p.jobKey }));
  try {
    const whRes = await sendWh(db, p.now, p.outboxDedupKey, p.webhookKind, "critical", p.webhookTitle, p.webhookMessage, p.meta, { outboxConfigKey: p.outboxConfigKey, outboxExtra: p.outboxExtra });
    if (whRes.error) p.onWebhookErr?.(whRes.error);
  } catch (e: unknown) { logSystemError(p.action, `${p.subtaskPrefix}sendOperatorAlert`, e, { jobKey: p.jobKey }); p.onWebhookErr?.(errMsgOf(e)); }
  try {
    const phone = await resolveAdminAlertPhone(db);
    if (phone) await sendSms(db, p.now, p.smsDedupId, p.smsScene, p.alertPayload, phone, p.smsTemplateCode, p.smsParams, p.notifyPort);
  } catch (e: unknown) { logSystemError(p.action, `${p.subtaskPrefix}sendDedupAdminUrgentSms`, e, { jobKey: p.jobKey }); }
}
export async function runTrackedCronJob<T>(
  db: DbAdapter, opts: { now: number; notifyPort: SmsPort; jobKey: TrackedCronJobKey; periodKey: string; partialFailureReason?: (res: T) => string | undefined }, fn: () => Promise<T>,
): Promise<T> {
  const { now, jobKey, periodKey } = opts;
  const ledgerKey: ManagedConfigLeaseKey = `cronJob_${jobKey}`;
  const leaseId = `lease_${now}_${Math.random().toString(36).slice(2, 10)}`;
  const winKey = (pk: string) => (jobKey === "dispatchTick" ? pk.slice(0, 8) : pk), alertPk = jobKey === "dispatchTick" ? periodKey.slice(0, 11) : periodKey;
  const acq = await acquireConfigLease<SystemConfigDoc>(db, {
    key: ledgerKey,
    holderId: leaseId,
    ttlMs: CRON_LEASE_MS,
    nowUtcMs: now,
    buildDoc: (prevDoc, { holderId, expiresAt }) => {
      const prevPeriod = cfgStr(prevDoc, "periodKey"), prevAtt = cfgNonNegInt(prevDoc, "attempts") ?? 0, prevFailN = cfgNonNegInt(prevDoc, "consecutiveFailures");
      const sameWin = Boolean(prevPeriod) && winKey(prevPeriod) === winKey(periodKey);
      const prevFails = !sameWin ? 0 : prevFailN ?? (cfgStr(prevDoc, "status") === "failed" ? prevAtt : 0);
      const nextAttempts = prevPeriod === periodKey ? prevAtt + 1 : 1;
      return mkCfgDoc(ledgerKey, { ...extractConfigPayload(prevDoc), jobKey, periodKey, status: "running", holderId, leaseExpiresAt: expiresAt, startedAt: now, attempts: nextAttempts, consecutiveFailures: prevFails, lastError: null }, now);
    },
  });
  if (!acq.acquired || !acq.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `定时任务 ${jobKey} 正在执行中（租约未到期），拒绝并发重入`);
  const attempts = cfgNonNegInt(acq.doc, "attempts") ?? 1;
  const prevFails = cfgNonNegInt(acq.doc, "consecutiveFailures") ?? 0;
  const finalize = async (patch: Record<string, unknown>) => {
    const res = await releaseConfigLease<SystemConfigDoc>(db, {
      key: ledgerKey,
      holderId: leaseId,
      nowUtcMs: now,
      buildDoc: (c) => mkCfgDoc(ledgerKey, { ...extractConfigPayload(c), ...patch, holderId: null, leaseExpiresAt: 0 }, now),
    });
    if (!res.released) warnLog("cron.finalizeLeaseMissed", { ledgerKey, leaseId });
  };
  try {
    const result = await fn(), partial = opts.partialFailureReason?.(result);
    if (partial) { await finalize({ jobKey, periodKey, status: "failed", startedAt: now, failedAt: now, attempts, consecutiveFailures: prevFails + 1, lastError: partial.slice(0, 500) }); return result; }
    await finalize({ jobKey, periodKey, status: "succeeded", startedAt: now, finishedAt: now, attempts, consecutiveFailures: 0, lastSucceededPeriodKey: periodKey, lastSucceededAt: now, lastError: null });
    return result;
  } catch (err: unknown) {
    const errText = errMsgOf(err).slice(0, 500), nextFails = prevFails + 1, outboxKey = `cronFailWebhook_${jobKey}_${alertPk}`;
    await finalize({ jobKey, periodKey, status: "failed", startedAt: now, failedAt: now, attempts, consecutiveFailures: nextFails, lastError: errText }).catch((fe: unknown) => logSystemError("runTrackedCronJob", "finalizeCronLease", fe, { jobKey, periodKey }));
    await sendCronEscalationAlerts(db, {
      now, notifyPort: opts.notifyPort, action: "runTrackedCronJob", subtaskPrefix: "", jobKey, periodKey,
      alertId: `alert_cron_fail_${jobKey}_${alertPk}`, scene: "cron_job_failed", alertPayload: { jobKey, periodKey, attempts, consecutiveFailures: nextFails, error: errText },
      outboxDedupKey: jobKey === "dispatchTick" ? outboxKey : `${outboxKey}_a${attempts}`, outboxConfigKey: outboxKey, outboxExtra: { sentAttempt: attempts, jobKey, periodKey },
      webhookKind: "cron_job_failed", webhookTitle: `无限天真 · 定时任务执行失败（${jobKey} / ${alertPk}）`,
      webhookMessage: `定时任务 ${jobKey}（周期 ${periodKey}，连续失败 ${nextFails} 次）执行失败：${errText}`,
      meta: { jobKey, periodKey, attempts, consecutiveFailures: nextFails },
      smsDedupId: `alert_cron_fail_sms_${jobKey}_${alertPk}`, smsScene: "cron_job_failed_sms", smsTemplateCode: "SMS_CRON_JOB_FAILED", smsParams: { jobKey, periodKey: alertPk },
    });
    throw err;
  }
}
export async function executeDailySettleAndReconcile<TSettle extends SettleRes>(
  db: DbAdapter, opts: { now: number; notifyPort: SmsPort; forceFullScan: boolean; sweepSettle: () => Promise<TSettle> },
) {
  const now = opts.now, ymd = formatCstCompactYmd(now), settle = await opts.sweepSettle();
  const rec = await reconcileAllWeaverAccounts(db, undefined, { incremental: true, nowUtcMs: now, forceFullScan: opts.forceFullScan });
  let analyticsError: string | undefined;
  try { await computeAndPersistAnalyticsSnapshot(db, now); }
  catch (err: unknown) {
    analyticsError = errMsgOf(err); logSystemError("cron.dailySettleAndReconcile", "computeAndPersistAnalyticsSnapshot", err, { ymd });
    await emitSysAlert(db, `alert_analytics_snapshot_fail_${ymd}`, "analytics_snapshot_failed", now, { ymd, error: analyticsError });
    await sendWh(db, now, `analyticsSnapshotFail_${ymd}`, "analytics_snapshot_failed", "warn", `无限天真 · 经营快照生成失败（${ymd}）`, `日终经营快照生成异常：${analyticsError}`, { ymd });
  }
  const hasRec = !rec.ok || rec.mismatches.length > 0, hasSettleFail = settle.failedCount > 0;
  await mergeSystemConfig(db, "dailyReconcile", { ymd, reconciledAt: now, ok: rec.ok && !hasSettleFail, settledReadyCount: settle.settledReadyCount, failedCount: settle.failedCount, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches }, now, undefined, "system_cron");
  let alertNotificationId: string | undefined, alertSmsSent = false, alertWebhookSent = false;
  if (hasRec || hasSettleFail) {
    alertNotificationId = await emitSysAlert(db, `alert_reconcile_${ymd}`, hasRec ? "daily_reconcile_mismatch" : "daily_settle_failed", now, { ymd, reconciledWeavers: rec.reconciledWeavers, mismatchCount: rec.mismatches.length, mismatches: rec.mismatches, settleFailedCount: settle.failedCount });
    if (hasSettleFail) await ensureIdempotentAlertTicket(db, { _id: `tkt_daily_settle_fail_${ymd}`, userId: "usr_admin", role: "weaver", type: "order_issue", relatedId: `dailySettle_${ymd}`, content: `日终结算（${ymd}）存在 ${settle.failedCount} 个签收包裹结算失败，请立即核查织女账户与包裹状态`, nowUtcMs: now, alertSeverity: "critical" });
    const phone = await resolveAdminAlertPhone(db);
    if (phone) alertSmsSent = await sendSms(db, now, `alert_reconcile_sms_${ymd}`, hasRec ? "daily_reconcile_mismatch_sms" : "daily_settle_failed_sms", { ymd, mismatchCount: rec.mismatches.length, settleFailedCount: settle.failedCount }, phone, "SMS_LEDGER_RECONCILE_MISMATCH", { ymd, mismatchCount: String(hasRec ? rec.mismatches.length : settle.failedCount) }, opts.notifyPort);
    const dedupKey = `dailyReconcileWebhook_${ymd}`, msgParts: string[] = [];
    if (hasRec) msgParts.push(`检测到 ${rec.mismatches.length} 位织女账户复式账本存在差异（涉及：${rec.mismatches.slice(0, 5).join("、")}）`);
    if (hasSettleFail) msgParts.push(`有 ${settle.failedCount} 个已签收包裹结算失败`);
    alertWebhookSent = (await sendWh(
      db, now, dedupKey,
      hasRec ? "daily_reconcile_mismatch" : "daily_settle_failed", "critical",
      hasRec ? `无限天真 · 每日复式账本对账差异告警（${ymd}）` : `无限天真 · 每日织女结算失败告警（${ymd}）`,
      `${msgParts.join("；")}，请立即核查账本与结算明细`,
      { ymd, mismatchCount: rec.mismatches.length, settleFailedCount: settle.failedCount },
      { outboxConfigKey: dedupKey, outboxExtra: { ymd } },
    )).sent;
  }
  return { ...settle, reconciledWeavers: rec.reconciledWeavers, mismatches: rec.mismatches, ...(analyticsError ? { analyticsError } : {}), ...(alertNotificationId ? { alertNotificationId } : {}), ...(alertSmsSent ? { alertSmsSent } : {}), ...(alertWebhookSent ? { alertWebhookSent } : {}) };
}
export async function executeDailyDueAndStockAlert<TAlerts extends DueAlertsRes, TRestock extends { failedCount: number }>(
  db: DbAdapter, opts: { now: number; fallbackLegalEntityId?: string; runDailyDueAndStockAlerts: (args: { legalEntityId?: string; alertPhone?: string }) => Promise<TAlerts>; sweepRestockWatch: () => Promise<TRestock> },
) {
  const now = opts.now, ymd = formatCstCompactYmd(now), [finCfg, alertPhone] = await Promise.all([getTypedConfig(db, "finance"), resolveAdminAlertPhone(db)]);
  const legalEntityId = tStr(finCfg.legalEntityId) || tStr(opts.fallbackLegalEntityId) || undefined;
  let rwErr: string | undefined;
  const [alerts, restockWatch] = await Promise.all([
    opts.runDailyDueAndStockAlerts({ legalEntityId, alertPhone: alertPhone || undefined }),
    opts.sweepRestockWatch().catch((e: unknown) => { rwErr = errMsgOf(e); logSystemError("cron.dailyDueAndStockAlert", "sweepRestockWatchNotifications", e, { ymd }); return { checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 1, error: rwErr }; }),
  ]);
  if (rwErr || restockWatch.failedCount > 0) {
    const errDetail = rwErr ?? `共 ${restockWatch.failedCount} 条补货提醒发送失败`;
    if (!rwErr) logSystemError("cron.dailyDueAndStockAlert", "sweepRestockWatchNotifications", new Error(errDetail), { ymd, failedCount: restockWatch.failedCount });
    await emitSysAlert(db, `alert_restock_watch_fail_${ymd}`, "restock_watch_failed", now, { ymd, failedCount: restockWatch.failedCount, error: errDetail });
    await sendWh(db, now, `restockWatchFail_${ymd}`, "restock_watch_failed", "warn", `无限天真 · 补货提醒发送异常（${ymd}）`, `每日补货提醒任务失败：${errDetail}`, { ymd, failedCount: restockWatch.failedCount });
  }
  let alertWebhookSent = false;
  if (alerts.taxAlertTriggered || alerts.nearDuePackageIds.length > 0 || alerts.staleStockDocIds.length > 0) {
    const dedupKey = `dailyDueWebhook_${ymd}`, parts: string[] = [];
    if (alerts.taxAlertTriggered) parts.push("月度销售额已触发税务/额度预警红线");
    if (alerts.nearDuePackageIds.length > 0) parts.push(`有 ${alerts.nearDuePackageIds.length} 个包裹临近发货截止时间`);
    if (alerts.staleStockDocIds.length > 0) parts.push(`有 ${alerts.staleStockDocIds.length} 项织女在手库存超过 7 天滞留`);
    const wpTitle = alerts.taxAlertTriggered ? "无限天真 · 税务红线与临期发货告警" : "无限天真 · 每日临期发货与滞留库存预警";
    alertWebhookSent = (await sendWh(db, now, dedupKey, alerts.taxAlertTriggered ? "tax_redline" : "near_due_packages", alerts.taxAlertTriggered ? "critical" : "warn", wpTitle, parts.join("；"), { ymd }, { outboxConfigKey: dedupKey, outboxExtra: { ymd } })).sent;
  }
  return { ...alerts, restockWatch, ...(alertWebhookSent ? { alertWebhookSent } : {}) };
}
function assertWxPayMchMatch(kind: string, decMchId: string, payDoc: PaymentDoc | null) {
  if (decMchId && payDoc?.mchId && payDoc.mchId !== "MCH_DEFAULT" && decMchId !== payDoc.mchId) throw fErr(`${kind} (${decMchId} != ${payDoc.mchId})`);
}
export async function handleWxPayWebhookRoute<TSuccess>(
  db: DbAdapter,
  opts: {
    now: number; invocationSource?: string; webhookSecrets?: { wxpayPlatformPublicKeyPem?: string; wxpayApiV3Key?: string; wxpayLegacyKeys?: readonly WxPayWebhookVerifierKey[] };
    wxpayMchId?: string; payload: Record<string, unknown>; resolvePendingRefund: (args: { refundId: string; wxRefundIdHint?: string }) => Promise<RefundDoc>;
    raiseRefundFailedAlert: (refDoc: RefundDoc, msg: string) => Promise<unknown>; handleWxPaySuccess: (args: { orderId: string; wxTransactionId: string }) => Promise<TSuccess>;
  },
): Promise<{ ignoredEventType: string; refundHandled?: { refundId: string; refundStatus: RefundDoc["status"] } } | { ignoredTradeState: string } | TSuccess> {
  const { now, payload } = opts, legacy = opts.webhookSecrets?.wxpayLegacyKeys ?? [];
  const mustVerify = opts.invocationSource !== "internal" || Boolean(opts.webhookSecrets?.wxpayPlatformPublicKeyPem) || Boolean(opts.webhookSecrets?.wxpayApiV3Key) || legacy.length > 0 || payload.rawBody !== undefined || payload.headers !== undefined;
  let orderId: string, wxTransactionId: string;
  if (mustVerify) {
    const pubPem = opts.webhookSecrets?.wxpayPlatformPublicKeyPem ?? "", apiV3Key = opts.webhookSecrets?.wxpayApiV3Key ?? "";
    const keys: WxPayWebhookVerifierKey[] = [...(pubPem && apiV3Key ? [{ ...(opts.wxpayMchId ? { mchId: opts.wxpayMchId } : {}), platformPublicKeyPem: pubPem, apiV3Key }] : []), ...legacy.filter((lk) => lk.platformPublicKeyPem && lk.apiV3Key)];
    if (keys.length === 0) throw fErr("微信支付回调验签密钥未配置，拒绝未验签请求");
    const { eventType, decrypted: dec } = verifyAndDecryptWxPayV3EnvelopeWithKeys({ headers: readOptStrMap(payload.headers), rawBody: typeof payload.rawBody === "string" ? payload.rawBody : "", keys, nowUtcMs: now });
    if (eventType?.startsWith("REFUND.")) {
      const outRefundNo = tStr(dec.out_refund_no), refundStatus = tStr(dec.refund_status), refDoc = outRefundNo ? await db.get<RefundDoc>(C.REFUNDS, asRefundId(outRefundNo)) : null;
      let handled: { refundId: string; refundStatus: RefundDoc["status"] } | undefined;
      if (refDoc && (refDoc.status === "refunding" || refDoc.status === "failed")) {
        if (eventType === "REFUND.SUCCESS" || refundStatus === "SUCCESS") {
          const refundFen = nonNegInt(readObj(dec.amount)?.refund);
          if (refundFen !== refDoc.amountFen) throw fErr(`微信退款回调金额不匹配 (回调 ${refundFen ?? "missing"} 分 != 退款单 ${refDoc.amountFen} 分)`);
          const decOutTradeNo = tStr(dec.out_trade_no), depId = refDoc._id.startsWith("REF_DEP_") ? refDoc._id.slice(8) : "";
          const ordDoc = depId ? null : await db.get<OrderDoc>(C.ORDERS, refDoc.orderId);
          const payDoc = (depId ? await db.get<PaymentDoc>(C.PAYMENTS, asPaymentId(depId)) : ordDoc?.paymentId ? await db.get<PaymentDoc>(C.PAYMENTS, ordDoc.paymentId) : null) ?? (await db.get<PaymentDoc>(C.PAYMENTS, paymentId(refDoc.orderId)));
          if (decOutTradeNo && !((payDoc?.outTradeNo && decOutTradeNo === payDoc.outTradeNo) || decOutTradeNo.replace(/^WXTZ_/, "") === refDoc.orderId)) throw fErr(`微信退款回调原商户订单号不匹配 (${decOutTradeNo} != ${refDoc.orderId})`);
          assertWxPayMchMatch("微信退款回调商户号与支付单不匹配", tStr(dec.mchid), payDoc);
          try { const upd = await opts.resolvePendingRefund({ refundId: refDoc._id, wxRefundIdHint: tStr(dec.refund_id) || undefined }); handled = { refundId: upd._id, refundStatus: upd.status }; }
          catch (err: unknown) {
            const msg = errMsgOf(err);
            await recordDeadLetter(db, { service: "wxpay", operation: "refund_webhook_resolve", targetId: refDoc._id, errorMessage: msg, nowUtcMs: now });
            await opts.raiseRefundFailedAlert(refDoc, `REFUND.SUCCESS 回调入账失败：${msg}`);
            throw err;
          }
        } else if (eventType === "REFUND.ABNORMAL" || eventType === "REFUND.CLOSED" || refundStatus === "ABNORMAL" || refundStatus === "CLOSED") {
          let finalDoc = refDoc;
          if (refDoc.status === "refunding") { const tr = await transitionDoc(db, C.REFUNDS, refDoc, "failed", { completedAt: now }, now); if (tr.moved && tr.doc) finalDoc = tr.doc; }
          await opts.raiseRefundFailedAlert(finalDoc, `微信退款回调状态异常 (${eventType || refundStatus})`);
          handled = { refundId: finalDoc._id, refundStatus: finalDoc.status };
        }
      }
      return { ignoredEventType: eventType, ...(handled ? { refundHandled: handled } : {}) };
    }
    if (eventType && eventType !== "TRANSACTION.SUCCESS") return { ignoredEventType: eventType };
    const outTradeNo = tStr(dec.out_trade_no), transactionId = tStr(dec.transaction_id), tradeState = typeof dec.trade_state === "string" ? dec.trade_state.trim() : undefined;
    if (!outTradeNo || !transactionId) throw fErr("微信支付回调缺少交易单号 out_trade_no 或 transaction_id");
    if (tradeState !== "SUCCESS") return { ignoredTradeState: tradeState ?? "UNKNOWN" };
    orderId = outTradeNo.replace(/^WXTZ_/, ""); wxTransactionId = transactionId;
    const ordDoc = await db.get<OrderDoc>(C.ORDERS, asOrderId(orderId));
    const payDoc = (ordDoc?.paymentId ? await db.get<PaymentDoc>(C.PAYMENTS, ordDoc.paymentId) : null) ?? (await db.get<PaymentDoc>(C.PAYMENTS, paymentId(orderId)));
    const expectedFen = payDoc?.amountFen ?? ordDoc?.totalPaidFen;
    if (expectedFen !== undefined) {
      const paidTotal = nonNegInt(readObj(dec.amount)?.total);
      if (paidTotal === undefined) throw fErr("微信支付交易回调缺少实付金额 amount.total");
      if (paidTotal !== expectedFen) throw fErr(`微信支付回调实付金额不匹配 (回调 ${paidTotal} 分 != 订单 ${expectedFen} 分)`);
      assertWxPayMchMatch("微信支付回调商户号与支付单不匹配", tStr(dec.mchid), payDoc);
    }
  } else {
    orderId = requireString(payload.orderId, "orderId", 80); wxTransactionId = requireString(payload.wxTransactionId, "wxTransactionId", 128);
  }
  return opts.handleWxPaySuccess({ orderId, wxTransactionId });
}
export function verifyAndNormalizeKuaidi100Webhook(opts: { invocationSource?: string; kuaidi100Salt?: string; payload: Record<string, unknown> }) {
  const { payload } = opts, mustVerify = opts.invocationSource !== "internal" || Boolean(opts.kuaidi100Salt) || payload.sign !== undefined || payload.paramRaw !== undefined;
  let effective: Record<string, unknown>;
  if (mustVerify) {
    const salt = opts.kuaidi100Salt ?? "";
    if (!salt) throw fErr("快递100回调验签盐值未配置，拒绝未验签请求");
    const paramRaw = typeof payload.paramRaw === "string" ? payload.paramRaw : typeof payload.param === "string" ? payload.param : "";
    verifyKuaidi100Signature({ paramRaw, sign: typeof payload.sign === "string" ? payload.sign : "", salt });
    try { effective = requirePlainObject(parseJson(paramRaw), "param"); }
    catch (err: unknown) { if (err instanceof AppError) throw err; throw fErr("快递100回调报文 param 非法 JSON"); }
  } else effective = payload;
  return normalizeKuaidi100WebhookPayload(effective);
}
export async function runDispatchTickCron<TTick>(
  db: DbAdapter, opts: { now: number; maxWaitingPerTick?: number; notifyPort: NotificationPort; dispatchTick: (params: { nowUtcMs: number; notifyPort: NotificationPort; mpHorizonDays?: number; liveHorizonDays?: number; offerWindowMin?: number; maxWaitingPerTick?: number; dispatchWindow?: DispatchWin }) => Promise<TTick> },
): Promise<TTick> {
  const cst = toCstDate(opts.now), periodKey = `${formatCstCompactYmd(opts.now)}H${pad2(cst.getUTCHours())}M${pad2(Math.floor(cst.getUTCMinutes() / 5) * 5)}`;
  return runTrackedCronJob(db, { now: opts.now, notifyPort: opts.notifyPort, jobKey: "dispatchTick", periodKey }, async () => {
    const dc = await getTypedConfig(db, "dispatch"), dw = resolveDispatchWindow(dc);
    return opts.dispatchTick({
      nowUtcMs: opts.now, notifyPort: opts.notifyPort, ...(typeof dc.miniappHorizonDays === "number" ? { mpHorizonDays: dc.miniappHorizonDays } : {}),
      ...(typeof dc.douyinHorizonDays === "number" ? { liveHorizonDays: dc.douyinHorizonDays } : {}), ...(typeof dc.offerWindowMin === "number" ? { offerWindowMin: dc.offerWindowMin } : {}),
      ...(opts.maxWaitingPerTick !== undefined ? { maxWaitingPerTick: opts.maxWaitingPerTick } : {}), ...(dw ? { dispatchWindow: dw } : {}),
    });
  });
}
const hbMeta = (p: string, idPrefix: string, scene: string, smsTpl: string, whKind: string, sfx = "AlertedAt") =>
  [p, `${p}${sfx}`, `${p}Sms${sfx}`, `${p}Webhook${sfx}`, idPrefix, scene, smsTpl, whKind] as const;
async function deliverHbAlert(
  opts: { deliverIncidentAlert: (i: HbAlertIn) => Promise<HbAlertOut>; alertErrs: Record<string, string> },
  meta: readonly [string, string, string, string, string, string, string, string],
  hb: Record<string, unknown>, anchorAt: number, incidentKey: string, shopId: string,
  webhookTitle: string, webhookMessage: string, alertPayload: Record<string, unknown>, smsParams: Record<string, string>,
) {
  const [p, legacyField, smsField, webhookField, alertIdPrefix, alertScene, smsTemplateCode, webhookKind] = meta;
  const res = await opts.deliverIncidentAlert({
    hb, anchorAt, incidentKey, legacyField, smsField, webhookField, smsLastField: `${p}SmsLastAlertedAt`, webhookLastField: `${p}WebhookLastAlertedAt`,
    alertIdPrefix, alertScene, smsScene: `${alertScene}_sms`, smsTemplateCode, smsParams, webhookKind, webhookTitle, webhookMessage, shopId, alertPayload,
  });
  if (res.alertError) opts.alertErrs.workstationHeartbeatAlert = res.alertError;
  return res;
}
async function runWorkstationHeartbeatWatchdog(
  db: DbAdapter, opts: { now: number; isProdEnv: boolean; alertErrs: Record<string, string>; deliverIncidentAlert: (i: HbAlertIn) => Promise<HbAlertOut>; deliverPulseAttention: (p: { hb: Record<string, unknown>; shopId: string }) => Promise<{ alerted: boolean; errors: string[] }> },
) {
  const { now, isProdEnv, alertErrs } = opts, hbDoc = await db.get<SystemConfigDoc>(C.CONFIG, "workstationHeartbeat"), hb = readObj(hbDoc?.value) ?? readObj(hbDoc) ?? {};
  const lastHbAt = typeof hb.lastHeartbeatAt === "number" ? hb.lastHeartbeatAt : undefined, shopId = tStr(hb.shopId) || "D1";
  if (!hbDoc || lastHbAt === undefined) {
    if (hb.autopilotEnabled === false && !isProdEnv) return { checked: true, stale: false, alerted: false };
    const activeDevs = (await findAdminDeviceSessionDocs(db)).filter((d) => isActiveAdminDeviceSession(d, now));
    if (!(isProdEnv || activeDevs.length > 0 || hb.autopilotEnabled === true)) return { checked: true, stale: false, alerted: false };
    let firstExp: number | undefined;
    for (const d of activeDevs) { const c = readDeviceSessionCreatedAt(d); if (c !== undefined && (firstExp === undefined || c < firstExp)) firstExp = c; }
    if (firstExp === undefined) firstExp = finNum(hb.neverSeenSinceAt);
    if (firstExp === undefined) { await mergeSystemConfig(db, "workstationHeartbeat", { neverSeenSinceAt: now }, now, undefined, "system_cron"); return { checked: true, stale: false, neverSeen: true, alerted: false }; }
    const ageMs = Math.max(0, now - firstExp);
    if (ageMs <= STALE_MS) return { checked: true, stale: false, neverSeen: true, alerted: false };
    const ageMin = Number((ageMs / 60_000).toFixed(1));
    const res = await deliverHbAlert(opts, hbMeta("neverSeen", "alert_ws_never_seen", "workstation_heartbeat_never_seen", "SMS_WORKSTATION_OFFLINE", "heartbeat_never_seen"),
      hb, firstExp, `ws_never_seen_${firstExp}`, shopId, "无限天真 · 发件工作站首次接入超时未上报心跳",
      `工作站（${shopId}）自部署接入起已超过 ${ageMin} 分钟未收到首次心跳，请检查常驻电脑与本机助手是否已正常启动`, { shopId, firstExpectedAt: firstExp, ageMin }, { shopId, ageMin: String(ageMin) });
    return res.deduped ? { checked: true, stale: true, neverSeen: true, ageMin, alerted: false, deduped: true } : { checked: true, stale: true, neverSeen: true, alerted: true, smsSent: res.smsSent, webhookSent: res.webhookSent };
  }
  const ageMs = Math.max(0, now - lastHbAt), ageMin = Number((ageMs / 60_000).toFixed(1)), pulseRes = await opts.deliverPulseAttention({ hb, shopId });
  if (pulseRes.errors.length > 0) alertErrs.workstationPulse = pulseRes.errors.join("; ").slice(0, 400);
  const critReason = tStr(hb.criticalHaltReason), critAt = typeof hb.criticalHaltAt === "number" ? hb.criticalHaltAt : undefined;
  let critRes: HbAlertOut | undefined;
  if (critReason && critAt !== undefined) {
    critRes = await deliverHbAlert(opts, hbMeta("criticalHalt", "alert_ws_critical_halt", "workstation_critical_halt", "SMS_WORKSTATION_CRITICAL_HALT", "critical_halt"),
      hb, critAt, `ws_critical_halt_${critAt}`, shopId, "无限天真 · 工作站严重异常停机告警",
      `工作站（${shopId}）触发严重异常熔断停机（原因：${critReason}），自动化发货已停止，请立即核查`, { shopId, criticalHaltAt: critAt, criticalHaltReason: critReason }, { shopId, criticalHaltReason: critReason });
    if (ageMs <= STALE_MS) return critRes.deduped ? { checked: true, stale: false, ageMin, criticalHalt: true, alerted: pulseRes.alerted, deduped: !pulseRes.alerted } : { checked: true, stale: false, ageMin, criticalHalt: true, alerted: true, smsSent: critRes.smsSent, webhookSent: critRes.webhookSent };
  }
  const prodStandbyStale = hb.autopilotEnabled === false && isProdEnv && ageMs > WORKSTATION_PROD_STANDBY_MAX_MS;
  if (hb.autopilotEnabled === false && !prodStandbyStale && !critRes) return { checked: true, stale: false, alerted: pulseRes.alerted };
  if (ageMs <= STALE_MS) {
    const rpAt = typeof hb.riskPausedSinceAt === "number" ? hb.riskPausedSinceAt : undefined;
    if (hb.riskPaused === true && rpAt !== undefined && now - rpAt >= 30 * MINUTE_MS) {
      const pausedMin = Number((Math.max(0, now - rpAt) / 60_000).toFixed(1)), riskReason = tStr(hb.riskReason) || "风控熔断";
      const res = await deliverHbAlert(opts, hbMeta("riskPause", "alert_ws_risk_pause", "workstation_risk_pause_prolonged", "SMS_WORKSTATION_RISK_PAUSED", "risk_pause_prolonged", "AlertedSinceAt"),
        hb, rpAt, `ws_risk_pause_${rpAt}`, shopId, "无限天真 · 工作站长期风控熔断告警",
        `工作站（${shopId}）已持续风控熔断暂停 ${pausedMin} 分钟（原因：${riskReason}），请及时处理滑块验证或重新登录后恢复`, { shopId, riskPausedSinceAt: rpAt, pausedMin, riskReason }, { shopId, pausedMin: String(pausedMin), riskReason });
      return res.deduped ? { checked: true, stale: false, ageMin, riskPaused: true, alerted: pulseRes.alerted, deduped: !pulseRes.alerted } : { checked: true, stale: false, ageMin, riskPaused: true, pausedMin, alerted: true, smsSent: res.smsSent, webhookSent: res.webhookSent };
    }
    return hb.autopilotEnabled !== true ? { checked: true, stale: false, alerted: pulseRes.alerted } : { checked: true, stale: false, ageMin, alerted: pulseRes.alerted };
  }
  if (hb.autopilotEnabled !== true && !prodStandbyStale && !critRes) return { checked: true, stale: false, alerted: false };
  const staleMsg = prodStandbyStale ? `生产环境工作站（${shopId}）处于停用待命状态且已超过 ${ageMin} 分钟无心跳（超 2 小时阈值），请立即核查常驻电脑与自动值守开关` : `工作站（${shopId}）已超过 ${ageMin} 分钟无心跳，请检查常驻电脑是否休眠、断网或进程退出`;
  const outageRes = await deliverHbAlert(opts, ["outage", "outageAlertedForHeartbeatAt", "outageSmsAlertedAt", "outageWebhookAlertedAt", "alert_ws_offline", "workstation_heartbeat_stale", "SMS_WORKSTATION_OFFLINE", "heartbeat_stale"],
    hb, lastHbAt, `ws_offline_${lastHbAt}`, shopId, "无限天真 · 发件工作站失联告警", staleMsg,
    { shopId, lastHeartbeatAt: lastHbAt, ageMin, ...(prodStandbyStale ? { prodStandbyStale: true } : {}), ...(critRes ? { criticalHaltReason: critReason } : {}) }, { shopId, ageMin: String(ageMin) });
  if (outageRes.deduped && !(critRes && !critRes.deduped)) return { checked: true, stale: true, ageMin, ...(critRes ? { criticalHalt: true } : {}), alerted: false, deduped: true };
  return { checked: true, stale: true, ageMin, ...(critRes ? { criticalHalt: true } : {}), alerted: true, smsSent: outageRes.smsSent || Boolean(critRes?.smsSent), webhookSent: outageRes.webhookSent || Boolean(critRes?.webhookSent) };
}
async function runScheduledCronCatchupWatchdog<TDt, TS extends SettleRes, TA extends DueAlertsRes, TR extends { failedCount: number }, TW>(
  db: DbAdapter,
  opts: {
    now: number; envStage?: string; notifyPort: NotificationPort; dispCfg: DispatchCfg; preDtDoc: SystemConfigDoc | null; preDtLastOk: unknown; alertErrs: Record<string, string>;
    runDispatchTick: (w: DispatchWin) => Promise<TDt>; runDailySettle: () => Promise<TS & { mismatches: string[]; analyticsError?: string }>;
    runDailyDue: () => Promise<TA & { restockWatch: TR }>; runWeeklyGovernance: () => Promise<TW>;
  },
) {
  const { now, dispCfg, preDtDoc, preDtLastOk, alertErrs } = opts;
  const ymd = formatCstCompactYmd(now), cst = toCstDate(now), cstMin = cst.getUTCHours() * 60 + cst.getUTCMinutes(), dow = cst.getUTCDay(), weekYmd = currentCstMondayCompactYmd(now);
  const dailyRecYmd = cfgStr(await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dailyReconcile"), "ymd");
  const dw = resolveDispatchWindow(dispCfg) ?? { start: D.dispatch.dispatchStart, end: D.dispatch.dispatchEnd };
  const dtPk = `${ymd}H${pad2(cst.getUTCHours())}M${pad2(Math.floor(cst.getUTCMinutes() / 5) * 5)}`;
  const dtDue = isWithinDispatchWindowCst(now, dw.start, dw.end) && (cfgStr(preDtDoc, "status") === "failed" || (opts.envStage === "prod" && typeof preDtLastOk === "number" && Number.isFinite(preDtLastOk) && now - preDtLastOk >= 10 * MINUTE_MS));
  const runSpec = async <T>(jobKey: TrackedCronJobKey, periodKey: string, run: () => Promise<T>, partialFailureReason?: (r: T) => string | undefined) => {
    const res = await runTrackedCronJob(db, { now, notifyPort: opts.notifyPort, jobKey, periodKey, ...(partialFailureReason ? { partialFailureReason } : {}) }, run);
    return partialFailureReason ? partialFailureReason(res) : undefined;
  };
  const specs: ReadonlyArray<{ jobKey: TrackedCronJobKey; periodKey: string; due: boolean; execute: () => Promise<string | undefined> }> = [
    { jobKey: "dispatchTick", periodKey: dtPk, due: dtDue, execute: () => runSpec("dispatchTick", dtPk, () => opts.runDispatchTick(dw)) },
    { jobKey: "dailySettleAndReconcile", periodKey: ymd, due: cstMin >= 2 * 60 + 15, execute: () => runSpec("dailySettleAndReconcile", ymd, opts.runDailySettle, (r) => r.failedCount > 0 ? `settle_failed:${r.failedCount}` : r.mismatches.length > 0 ? `reconcile_mismatch:${r.mismatches.length}` : r.analyticsError ? `analytics_error:${r.analyticsError}` : undefined) },
    { jobKey: "dailyDueAndStockAlert", periodKey: ymd, due: cstMin >= 9 * 60 + 15, execute: () => runSpec("dailyDueAndStockAlert", ymd, opts.runDailyDue, (r) => r.restockWatch.failedCount > 0 ? `restock_watch_failed:${r.restockWatch.failedCount}` : undefined) },
    { jobKey: "weeklyGovernance", periodKey: weekYmd, due: dow !== 1 || cstMin >= 9 * 60 + 15, execute: () => runSpec("weeklyGovernance", weekYmd, opts.runWeeklyGovernance) },
  ];
  const caughtUp: string[] = [], failed: Record<string, string> = {}, exhausted: string[] = [], skippedBackoff: string[] = [];
  for (const spec of specs) {
    const jDoc = await db.get<SystemConfigDoc>(C.CONFIG, `cronJob_${spec.jobKey}`), docPk = cfgStr(jDoc, "periodKey"), docSt = cfgStr(jDoc, "status");
    const startedAt = cfgFinNum(jDoc, "startedAt"), failedAt = cfgFinNum(jDoc, "failedAt");
    const attRaw = cfgNonNegInt(jDoc, "attempts") ?? 0, failRaw = cfgNonNegInt(jDoc, "consecutiveFailures");
    const attempts = docPk === spec.periodKey ? attRaw : 0;
    const sameWin = Boolean(docPk) && (spec.jobKey === "dispatchTick" ? docPk.slice(0, 8) === spec.periodKey.slice(0, 8) : docPk === spec.periodKey);
    const consecFails = !sameWin ? 0 : failRaw ?? (docSt === "failed" ? attempts : 0);
    const lastOkPk = cfgStr(jDoc, "lastSucceededPeriodKey"), isOk = lastOkPk === spec.periodKey && (spec.jobKey !== "dailySettleAndReconcile" || dailyRecYmd === spec.periodKey);
    const leaseExp = cfgFinNum(jDoc, "leaseExpiresAt"), runExp = leaseExp && leaseExp > 0 ? leaseExp : startedAt !== undefined ? startedAt + CRON_LEASE_MS : undefined;
    if (docPk === spec.periodKey && docSt === "running" && (runExp === undefined || runExp > now)) continue;
    const byCurFail = docPk === spec.periodKey && (docSt === "failed" || (docSt === "running" && runExp !== undefined && runExp <= now));
    if (!byCurFail && !((opts.envStage === "prod" || Boolean(lastOkPk)) && spec.due && !isOk)) continue;
    if (consecFails >= 3) {
      exhausted.push(spec.jobKey);
      const exPk = spec.jobKey === "dispatchTick" ? spec.periodKey.slice(0, 11) : spec.periodKey, lastErr = cfgStr(jDoc, "lastError") || "已达最大自动补跑次数", exDk = `cronExhaustedWebhook_${spec.jobKey}_${exPk}`;
      await sendCronEscalationAlerts(db, {
        now, notifyPort: opts.notifyPort, action: "cron.fiveMinuteWatchdog", subtaskPrefix: "scheduledCronCatchup.", jobKey: spec.jobKey, periodKey: spec.periodKey,
        alertId: `alert_cron_exhausted_${spec.jobKey}_${exPk}`, scene: "cron_job_exhausted", alertPayload: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, consecutiveFailures: consecFails, lastError: lastErr },
        outboxDedupKey: exDk, outboxConfigKey: exDk, outboxExtra: { jobKey: spec.jobKey, periodKey: spec.periodKey }, webhookKind: "cron_job_exhausted",
        webhookTitle: `无限天真 · 定时任务补跑耗尽告警（${spec.jobKey} / ${exPk}）`, webhookMessage: `定时任务 ${spec.jobKey}（周期 ${spec.periodKey}）已连续失败 ${consecFails} 次并停止自动补跑，最近错误：${lastErr}`,
        meta: { jobKey: spec.jobKey, periodKey: spec.periodKey, attempts, consecutiveFailures: consecFails },
        smsDedupId: `alert_cron_exhausted_sms_${spec.jobKey}_${exPk}`, smsScene: "cron_job_exhausted_sms", smsTemplateCode: "SMS_CRON_JOB_EXHAUSTED",
        smsParams: { jobKey: spec.jobKey, periodKey: exPk, attempts: String(consecFails) }, onWebhookErr: (msg) => { alertErrs[`cronExhausted_${spec.jobKey}`] = msg; },
      });
      continue;
    }
    if (docPk === spec.periodKey && docSt === "failed" && failedAt !== undefined && now - failedAt < 5 * MINUTE_MS) { skippedBackoff.push(spec.jobKey); continue; }
    try { const partial = await spec.execute(); if (partial) failed[spec.jobKey] = partial; else caughtUp.push(spec.jobKey); }
    catch (err: unknown) { if (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT) continue; failed[spec.jobKey] = errMsgOf(err); }
  }
  return { checked: specs.length, caughtUp, ...(Object.keys(failed).length > 0 ? { failed } : {}), ...(exhausted.length > 0 ? { exhausted } : {}), ...(skippedBackoff.length > 0 ? { skippedBackoff } : {}) };
}
async function ackOrReleaseTickets(db: DbAdapter, tickets: readonly AlertTicketDoc[], sent: boolean, now: number): Promise<number> {
  let pushed = 0;
  await runBounded(tickets, 6, async (tkt) => {
    if (sent) {
      if ((await atomicPatchStateDoc(db, C.TICKETS, tkt._id, (c) => c.status === "open", (c) => ({ pushedAt: c.pushedAt ?? now, lastAlertedAt: now, pushClaimedAt: undefined, updatedAt: now } as Record<string, unknown>))).updated) pushed++;
    } else if (!(await atomicPatchStateDoc(db, C.TICKETS, tkt._id, (c) => c.pushClaimedAt === now, () => ({ pushClaimedAt: undefined, updatedAt: now }))).updated) {
      warnLog("criticalTicketAlerts.releaseClaimMissed", { ticketId: tkt._id });
    }
  });
  return pushed;
}
async function runCriticalTicketAlertsWatchdog(db: DbAdapter, now: number, alertErrs: Record<string, string>) {
  const LEASE = 2 * MINUTE_MS;
  const shouldPush = (t: AlertTicketDoc) => t.alertSeverity === "critical" && !(t.pushClaimedAt && now - t.pushClaimedAt < LEASE) && evaluateIncidentAlert({ incidentKey: `critical_ticket_${t._id}`, lastAlertedAt: t.lastAlertedAt ?? t.pushedAt, nowUtcMs: now }).shouldAlert;
  const openCrit = await db.findWhere<AlertTicketDoc>(C.TICKETS, { status: "open" }, shouldPush);
  if (openCrit.length === 0) return { scanned: 0, pushed: 0, failed: 0 };
  if (!(await resolveAlertWebhookChannels(db)).hasActiveChannel) return { scanned: openCrit.length, pushed: 0, failed: 0, skippedNoWebhook: true as const };
  const claimed: AlertTicketDoc[] = [];
  await runBounded(openCrit, 6, async (t) => { const r = await atomicPatchStateDoc(db, C.TICKETS, t._id, (c) => c.status === "open" && shouldPush(c as AlertTicketDoc), () => ({ pushClaimedAt: now, updatedAt: now })); if (r.updated && r.doc) claimed.push(r.doc as AlertTicketDoc); });
  let pushed = 0, failed = 0;
  const errs: string[] = [];
  if (claimed.length > 5) {
    const lines = claimed.slice(0, 8).map((t, i) => `${i + 1}. [${t.relatedId ?? t._id}] ${t.content.slice(0, 120)}`);
    if (claimed.length > 8) lines.push(`... 其余 ${claimed.length - 8} 条高危工单请登录总控台查看`);
    const res = await sendWh(db, now, `critical_ticket_batch_${claimed.map((t) => `${t._id}:${t.lastAlertedAt ?? t.pushedAt ?? 0}`).sort().join(",")}`, "critical_ticket", "critical", `无限天真 · 高危工单批量告警（共 ${claimed.length} 条）`, lines.join("\n"), { count: claimed.length, ticketIds: claimed.map((t) => t._id).slice(0, 10) }, { persistOutbox: false });
    pushed = await ackOrReleaseTickets(db, claimed, res.sent, now);
    if (!res.sent && !res.deduped) { failed = claimed.length; if (res.error) errs.push(res.error); }
  } else {
    await runBounded(claimed, 6, async (tkt) => {
      const dec = evaluateIncidentAlert({ incidentKey: `critical_ticket_${tkt._id}`, lastAlertedAt: tkt.lastAlertedAt ?? tkt.pushedAt, nowUtcMs: now });
      const res = await sendWh(db, now, dec.dedupKey, "critical_ticket", "critical", dec.isRealert ? `无限天真 · 高危工单持续未处理提醒（${tkt.relatedId ?? tkt._id}）` : `无限天真 · 高危工单告警（${tkt.relatedId ?? tkt._id}）`, tkt.content, { ticketId: tkt._id, relatedId: tkt.relatedId, realert: dec.isRealert }, { persistOutbox: false });
      const n = await ackOrReleaseTickets(db, [tkt], res.sent, now);
      pushed += n;
      if (!res.sent && !res.deduped) { failed++; if (res.error) errs.push(`${tkt._id}: ${res.error}`); }
    });
  }
  if (errs.length > 0) alertErrs.criticalTicketAlerts = errs.join("; ").slice(0, 500);
  return { scanned: openCrit.length, pushed, failed, ...(claimed.length > 5 ? { batched: true as const } : {}) };
}
export const MORNING_DIGEST_HOUR_CST = 9;
export const MORNING_DIGEST_MINUTE_CST = 15;
export const MORNING_DIGEST_END_HOUR_CST = 12;
export const QUARANTINE_REALTIME_ALERT_THRESHOLD = 5;
const MORNING_DIGEST_STATE_KEY = "morningDigestState";

export interface DailyMorningDigestSummary {
  ymd: string;
  quarantineDlqCount: number;
  quarantineDlqIds: string[];
  nonOverdueManualHoldCount: number;
  nonOverdueManualHoldIds: string[];
  workstationDowngradedConfirmOnce: boolean;
  workstationDowngradeReason: string | null;
  itemCount: number;
}

export async function buildDailyMorningDigest(db: DbAdapter, nowUtcMs: number): Promise<DailyMorningDigestSummary> {
  const ymd = formatCstCompactYmd(nowUtcMs);
  const [quarantineDocs, manualHoldPkgs, hbDoc] = await Promise.all([
    findOpenNotifsByScene(db, DLQ_INVARIANT_QUARANTINE_SCENE),
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: "manual_hold" }, undefined, { limit: 100 }),
    db.get<SystemConfigDoc>(C.CONFIG, "workstationHeartbeat"),
  ]);
  const nonOverdueHolds = manualHoldPkgs.filter((pkg) => !checkManualHoldOverdue(pkg, nowUtcMs).overdue);
  const hb = readObj(hbDoc?.value) ?? readObj(hbDoc) ?? {};
  const autoDowngradedAt = finNum(hb.autoDowngradedAt);
  const downgradeReason = tStr(hb.downgradeReason) || tStr(hb.blastBreakerDowngradeReason);
  const downgraded = hb.autoDowngradedToConfirmOnce === true
    || (hb.autopilotMode === "confirm_once" && autoDowngradedAt !== undefined && autoDowngradedAt > 0)
    || Boolean(downgradeReason);
  const itemCount = quarantineDocs.length + nonOverdueHolds.length + (downgraded ? 1 : 0);
  return {
    ymd,
    quarantineDlqCount: quarantineDocs.length,
    quarantineDlqIds: quarantineDocs.slice(0, 10).map((d) => d._id),
    nonOverdueManualHoldCount: nonOverdueHolds.length,
    nonOverdueManualHoldIds: nonOverdueHolds.slice(0, 10).map((p) => p._id),
    workstationDowngradedConfirmOnce: downgraded,
    workstationDowngradeReason: downgraded ? (downgradeReason || "读回异常自动降档 confirm_once") : null,
    itemCount,
  };
}

export async function runDailyMorningDigest(db: DbAdapter, nowUtcMs: number, opts: { force?: boolean } = {}) {
  const cst = toCstDate(nowUtcMs);
  const cstMin = cst.getUTCHours() * 60 + cst.getUTCMinutes();
  const windowMin = MORNING_DIGEST_HOUR_CST * 60 + MORNING_DIGEST_MINUTE_CST;
  if (!opts.force && cstMin < windowMin) {
    return { sent: false, deduped: false, skippedBeforeWindow: true as const, itemCount: 0 };
  }
  if (!opts.force && cstMin >= MORNING_DIGEST_END_HOUR_CST * 60) {
    return { sent: false, deduped: false, skippedAfterWindow: true as const, itemCount: 0 };
  }
  const ymd = formatCstCompactYmd(nowUtcMs);
  if (!opts.force) {
    const stateDoc = await db.get<SystemConfigDoc>(C.CONFIG, MORNING_DIGEST_STATE_KEY);
    if (cfgStr(stateDoc, "ymd") === ymd) {
      return readConfigValue<boolean>(stateDoc, "empty", false)
        ? { sent: false, deduped: false, skippedEmpty: true as const, ymd, itemCount: 0 }
        : { sent: false, deduped: true, ymd, itemCount: 0 };
    }
  }
  const markDone = async (empty: boolean) => {
    const isBlocked = (c: SystemConfigDoc | null) =>
      Boolean(c && cfgStr(c, "ymd") === ymd && (empty || !readConfigValue<boolean>(c, "empty", false)));
    const canWrite = (c: SystemConfigDoc | null) => !isBlocked(c);
    const build = (c: SystemConfigDoc | null) =>
      c && isBlocked(c) ? c : mkCfgDoc(MORNING_DIGEST_STATE_KEY, { ymd, empty, completedAt: nowUtcMs }, nowUtcMs);
    const upd = await db.atomicUpdate<SystemConfigDoc>(C.CONFIG, MORNING_DIGEST_STATE_KEY, canWrite, build);
    if (!upd.updated && !upd.doc) {
      const ins = await db.insert<SystemConfigDoc>(C.CONFIG, build(null));
      if (!ins.inserted && !empty) {
        const retry = await db.atomicUpdate<SystemConfigDoc>(C.CONFIG, MORNING_DIGEST_STATE_KEY, canWrite, build);
        if (!retry.updated && canWrite(retry.doc)) warnLog("morningDigest.markDoneMissed", { ymd });
      }
    }
  };
  const summary = await buildDailyMorningDigest(db, nowUtcMs);
  if (summary.itemCount === 0) {
    if (!opts.force) await markDone(true);
    return { sent: false, deduped: false, skippedEmpty: true as const, ...summary };
  }
  const lines: string[] = [];
  if (summary.quarantineDlqCount > 0) {
    lines.push(`• 单单隔离死信：${summary.quarantineDlqCount} 条（示例：${summary.quarantineDlqIds.slice(0, 3).join("、")}）`);
  }
  if (summary.nonOverdueManualHoldCount > 0) {
    lines.push(`• 未超时人工滞留单：${summary.nonOverdueManualHoldCount} 笔（示例：${summary.nonOverdueManualHoldIds.slice(0, 3).join("、")}）`);
  }
  if (summary.workstationDowngradedConfirmOnce) {
    lines.push(`• 工作站自动降档 confirm_once：${summary.workstationDowngradeReason}`);
  }
  const res = await sendWh(
    db, nowUtcMs, `morning_digest_${summary.ymd}`, "morning_digest", "info",
    `无限天真 · 每日经营早报（${summary.ymd} 09:15）`, lines.join("\n"),
    { ymd: summary.ymd, quarantineDlqCount: summary.quarantineDlqCount, nonOverdueManualHoldCount: summary.nonOverdueManualHoldCount, workstationDowngradedConfirmOnce: summary.workstationDowngradedConfirmOnce },
  );
  if (res.sent || res.deduped || res.queuedForRetry) await markDone(false);
  return {
    sent: res.sent,
    deduped: res.deduped,
    ...(res.queuedForRetry ? { queuedForRetry: true } : {}),
    ...(res.error ? { error: res.error } : {}),
    ...summary,
  };
}

async function runDlqWatchdog(db: DbAdapter, now: number, notifyPort: SmsPort, alertErrs: Record<string, string>) {
  const LEASE = 2 * MINUTE_MS;
  const [openDlq, openQuarantine] = await Promise.all([
    findOpenNotifsByScene(db, DLQ_SCENE),
    findOpenNotifsByScene(db, DLQ_INVARIANT_QUARANTINE_SCENE),
  ]);
  const phone = await resolveAdminAlertPhone(db), channels = await resolveAlertWebhookChannels(db);
  const claimDlqAlert = (doc: NotificationDoc, doneKey: "smsEscalatedAt" | "alertedAt") => db.atomicUpdate<NotificationDoc>(
    C.NOTIFICATIONS,
    doc._id,
    (c) => {
      const cp = c.payload ?? {}, cAt = typeof cp.alertClaimedAt === "number" ? cp.alertClaimedAt : 0;
      return c.status === "queued" && !cp[doneKey] && !isDeadLetterReplayClaimActive(cp, now) && (cAt === 0 || now - cAt >= LEASE);
    },
    (c) => ({ ...c, payload: { ...(c.payload ?? {}), alertClaimedAt: now }, updatedAt: now }),
  );
  const finishDlqAlert = (doc: NotificationDoc, doneKey: "smsEscalatedAt" | "alertedAt", ok: boolean) => db.atomicUpdate<NotificationDoc>(
    C.NOTIFICATIONS,
    doc._id,
    (c) => c.status === "queued" && (ok || (c.payload ?? {}).alertClaimedAt === now),
    (c) => ({ ...c, payload: { ...(c.payload ?? {}), alertClaimedAt: 0, ...(ok ? { [doneKey]: now } : {}) }, updatedAt: now }),
  );
  let alerted = 0, smsEscalated = 0;
  for (const doc of openDlq) {
    const pl = doc.payload ?? {}, service = tStr(pl.service) || "unknown", operation = tStr(pl.operation) || "unknown", errorMessage = tStr(pl.errorMessage) || "未知外部调用异常";
    const claimedAt = typeof pl.alertClaimedAt === "number" ? pl.alertClaimedAt : 0;
    if (isDeadLetterReplayClaimActive(pl, now) || (claimedAt > 0 && now - claimedAt < LEASE)) continue;
    const sendDlqSms = (dedupId: string, scene: string, templateCode: string, smsParams: Record<string, string>) =>
      phone ? sendSms(db, now, dedupId, scene, { dlqId: doc._id, service, operation, errorMessage }, phone, templateCode, smsParams, notifyPort) : Promise.resolve(false);
    if (service === "alert_webhook") {
      if (pl.smsEscalatedAt || !phone || !(await claimDlqAlert(doc, "smsEscalatedAt")).updated) continue;
      const sent = await sendDlqSms(`alert_dlq_wh_sms_${doc._id}`, "dlq_alert_webhook_sms", "SMS_ALERT_WEBHOOK_DLQ", { dlqId: doc._id, operation });
      if ((await finishDlqAlert(doc, "smsEscalatedAt", sent)).updated && sent) smsEscalated += 1;
      continue;
    }
    if (pl.alertedAt || (!channels.hasActiveChannel && !phone) || !(await claimDlqAlert(doc, "alertedAt")).updated) continue;
    let ok = false;
    if (channels.hasActiveChannel) {
      const wh = await sendWh(db, now, `dlq_new_${doc._id}`, "dlq_external_call", "critical", `无限天真 · 外部调用死信告警（${service} / ${operation}）`, `检测到新增外部调用死信 ${doc._id}（通道：${service}，操作：${operation}，错误：${errorMessage}），请及时核查并处理`, { dlqId: doc._id, service, operation });
      if (wh.sent || wh.queuedForRetry || wh.deduped) ok = true;
      if (wh.error) alertErrs[`dlqWatch_${doc._id}`] = wh.error;
    }
    if (await sendDlqSms(`alert_dlq_sms_${doc._id}`, "dlq_external_call_sms", "SMS_DLQ_EXTERNAL_CALL", { service, operation })) { smsEscalated += 1; ok = true; }
    const upd = await finishDlqAlert(doc, "alertedAt", ok);
    if (ok && upd.updated) alerted += 1;
    else if (!ok && !upd.updated) warnLog("dlqWatch.releaseClaimMissed", { docId: doc._id });
  }
  const quarantineOpenCount = openQuarantine.length;
  let quarantineBurstAlerted = false;
  if (quarantineOpenCount >= QUARANTINE_REALTIME_ALERT_THRESHOLD && channels.hasActiveChannel) {
    const cstHour = pad2(toCstDate(now).getUTCHours());
    const wh = await sendWh(db, now, `dlq_quarantine_burst_${formatCstCompactYmd(now)}_${cstHour}`, "dlq_quarantine_burst", "critical", `无限天真 · 守恒隔离死信集中爆发（${quarantineOpenCount} 条）`, `当前待处理单单隔离死信已达 ${quarantineOpenCount} 条（阈值 ${QUARANTINE_REALTIME_ALERT_THRESHOLD} 条），请及时登录总控台排查。`, { quarantineOpenCount });
    if (wh.sent) { alerted += 1; quarantineBurstAlerted = true; }
    if (wh.error) alertErrs.dlqQuarantineBurst = wh.error;
  }
  const quarantineDeferredCount = quarantineOpenCount > 0 && quarantineOpenCount < QUARANTINE_REALTIME_ALERT_THRESHOLD ? quarantineOpenCount : 0;
  return {
    scanned: openDlq.length,
    alerted,
    smsEscalated,
    ...(quarantineOpenCount > 0 ? { quarantineOpenCount } : {}),
    ...(quarantineDeferredCount > 0 ? { quarantineDeferredCount } : {}),
    ...(quarantineBurstAlerted ? { quarantineBurstAlerted: true as const } : {}),
  };
}
export async function runFiveMinuteWatchdog<TO, TSla, TU extends { healFailedOrders?: number; healErrors?: string[] }, TSms, TP, TOv, TSc, TWx, TSt, TDt, TSet extends SettleRes, TAl extends DueAlertsRes, TR extends { failedCount: number }, TW>(
  db: DbAdapter,
  opts: {
    now: number; requestId: string; envStage?: string; isProdEnv: boolean; notifyPort: NotificationPort;
    runOffers: (c: DispatchCfg) => Promise<TO>; runSla: () => Promise<TSla>; runUnpaidOrders: () => Promise<TU>; runSmsReminders: () => Promise<TSms>;
    runPickupRetries: () => Promise<TP>; runOverdueMpPickups: () => Promise<TOv>; runSelfShipAutoConfirm: () => Promise<TSc>; runWxShippingRetries: () => Promise<TWx>;
    runStuckRefunds: () => Promise<TSt>; deliverIncidentAlert: (i: HbAlertIn) => Promise<HbAlertOut>;
    deliverPulseAttention: (p: { hb: Record<string, unknown>; shopId: string }) => Promise<{ alerted: boolean; errors: string[] }>;
    runDispatchTick: (c: DispatchCfg, w: DispatchWin) => Promise<TDt>;
    runDailySettle: () => Promise<TSet & { mismatches: string[]; analyticsError?: string }>;
    runDailyDue: () => Promise<TAl & { restockWatch: TR }>; runWeeklyGovernance: () => Promise<TW>;
  },
) {
  const { now, requestId } = opts, [dispCfg, preDtDoc] = await Promise.all([getTypedConfig(db, "dispatch"), db.get<SystemConfigDoc>(C.CONFIG, "cronJob_dispatchTick")]);
  const preDtLastOk = readConfigValue(preDtDoc, "lastSucceededAt", null), alertErrs: Record<string, string> = {}, subErrs: Record<string, string> = {};
  const sub = async <T>(name: string, fn: () => Promise<T>): Promise<SubOut<T>> => {
    try { return await fn(); }
    catch (err: unknown) { const message = errMsgOf(err); subErrs[name] = message; logSystemError("cron.fiveMinuteWatchdog", name, err, { requestId }); return { error: message }; }
  };
  const [offers, stock, sla, unpaidOrders, smsReminders, pickupRetries, overdueMpPickups, selfShipAutoConfirm, wxShippingRetries, stuckRefunds, stateWatch, workstationHeartbeat, scheduledCronCatchup, pendingAlertWebhooks] = await Promise.all([
    sub("offers", () => opts.runOffers(dispCfg)), sub("stock", () => releaseExpiredReservations(db, now)), sub("sla", opts.runSla),
    sub("unpaidOrders", async () => { const res = await opts.runUnpaidOrders(); if ((res.healFailedOrders ?? 0) > 0) throw new Error(`已支付订单自动补单失败 ${res.healFailedOrders} 笔：${(res.healErrors ?? []).slice(0, 3).join("；")}`); return res; }),
    sub("smsReminders", opts.runSmsReminders), sub("pickupRetries", opts.runPickupRetries), sub("overdueMpPickups", opts.runOverdueMpPickups),
    sub("selfShipAutoConfirm", opts.runSelfShipAutoConfirm), sub("wxShippingRetries", opts.runWxShippingRetries), sub("stuckRefunds", opts.runStuckRefunds),
    sub("stateWatch", () => sweepStaleStates(db, now)),
    sub("workstationHeartbeat", () => runWorkstationHeartbeatWatchdog(db, { now, isProdEnv: opts.isProdEnv, alertErrs, deliverIncidentAlert: opts.deliverIncidentAlert, deliverPulseAttention: opts.deliverPulseAttention })),
    sub("scheduledCronCatchup", () => runScheduledCronCatchupWatchdog(db, { now, envStage: opts.envStage, notifyPort: opts.notifyPort, dispCfg, preDtDoc, preDtLastOk, alertErrs, runDispatchTick: (w) => opts.runDispatchTick(dispCfg, w), runDailySettle: opts.runDailySettle, runDailyDue: opts.runDailyDue, runWeeklyGovernance: opts.runWeeklyGovernance })),
    sub("pendingAlertWebhooks", async () => {
      const dr = await drainAlertOutbox(db, now);
      if (dr.errors.length > 0) alertErrs.pendingAlertWebhooks = dr.errors.join("; ").slice(0, 500);
      return { checkedCount: dr.checkedCount, retriedCount: dr.retriedCount, deliveredCount: dr.deliveredCount, stillPendingCount: dr.stillPendingCount, ...(dr.migratedCount > 0 ? { migratedCount: dr.migratedCount } : {}), ...(dr.expiredCount > 0 ? { expiredCount: dr.expiredCount } : {}), ...(dr.backoffSkippedCount > 0 ? { backoffSkippedCount: dr.backoffSkippedCount } : {}) };
    }),
  ]);
  const criticalTicketAlerts = await sub("criticalTicketAlerts", () => runCriticalTicketAlertsWatchdog(db, now, alertErrs));
  const dlqWatch = await sub("dlqWatch", () => runDlqWatchdog(db, now, opts.notifyPort, alertErrs));
  const morningDigest = await sub("morningDigest", () => runDailyMorningDigest(db, now));
  try {
    const dw = resolveDispatchWindow(dispCfg) ?? { start: D.dispatch.dispatchStart, end: D.dispatch.dispatchEnd };
    if (isWithinDispatchWindowCst(now, dw.start, dw.end)) {
      const effLastOk = typeof preDtLastOk === "number" && Number.isFinite(preDtLastOk) ? Math.max(preDtLastOk, computeTodayDispatchWindowStartUtcMs(now, dw.start)) : null;
      if (effLastOk !== null && now - effLastOk > DISPATCH_TICK_STALE_MS) {
        const staleMin = Number(((now - effLastOk) / MINUTE_MS).toFixed(1));
        const wh = await sendWh(db, now, `dispatch_tick_stale_${preDtLastOk}_${Math.floor(now / (2 * 60 * MINUTE_MS))}`, "dispatch_tick_stale", "critical", "无限天真 · 云端整点派单任务停滞告警", `派单窗口（${dw.start}-${dw.end} CST）内 cron.dispatchTick 已超过 ${staleMin} 分钟未成功执行，请立即检查云函数定时触发器`, { lastSucceededAt: preDtLastOk, staleMin });
        if (wh.error) alertErrs.dispatchTickStaleAlert = wh.error;
      }
    }
  } catch (err: unknown) { subErrs.dispatchTickWatch = errMsgOf(err); logSystemError("cron.fiveMinuteWatchdog", "dispatchTickWatch", err, { requestId }); }
  if (Object.keys(subErrs).length > 0) {
    const failedKeys = Object.keys(subErrs).sort(), errSummary = failedKeys.map((k) => `${k}: ${subErrs[k]}`).join("；").slice(0, 400);
    const dedupKey = `watchdog_subtask_err_${formatCstCompactYmd(now)}_${Math.floor(now / (30 * MINUTE_MS))}_${failedKeys.join("_")}`;
    try { await emitSysAlert(db, `alert_${dedupKey}`, "watchdog_subtask_failed", now, { failedSubtasks: failedKeys, errors: subErrs }); }
    catch (e: unknown) { logSystemError("cron.fiveMinuteWatchdog", "subtaskErrorAlert.emitAdmin", e, { requestId }); }
    try {
      const wh = await sendWh(db, now, dedupKey, "watchdog_subtask_failed", "critical", `无限天真 · 云端 5 分钟巡检子任务异常（${failedKeys.join(", ")}）`, `cron.fiveMinuteWatchdog 出现子任务异常：${errSummary}`, { failedSubtasks: failedKeys });
      if (wh.error) alertErrs.watchdogSubtaskAlert = wh.error;
    } catch (e: unknown) { logSystemError("cron.fiveMinuteWatchdog", "subtaskErrorAlert.sendOperatorAlert", e, { requestId }); alertErrs.watchdogSubtaskAlert = errMsgOf(e); }
  }
  const errors: Record<string, string> = { ...subErrs, ...alertErrs };
  try {
    await recordCronWatchdogStatus(db, Object.keys(errors).length === 0 ? { jobKey: "fiveMinuteWatchdog", status: "succeeded", lastSucceededAt: now, finishedAt: now, lastError: null } : { jobKey: "fiveMinuteWatchdog", status: "failed", failedAt: now, lastError: JSON.stringify(errors).slice(0, 500) }, now);
  } catch (e: unknown) { logSystemError("cron.fiveMinuteWatchdog", "persistWatchdogTimestamp", e, { requestId }); errors.persistWatchdogTimestamp = errMsgOf(e); }
  return {
    offers, stock, sla, unpaidOrders, smsReminders, pickupRetries, overdueMpPickups, selfShipAutoConfirm, wxShippingRetries, stuckRefunds,
    stateWatch, workstationHeartbeat, scheduledCronCatchup, pendingAlertWebhooks, criticalTicketAlerts, dlqWatch, morningDigest, ...(Object.keys(errors).length > 0 ? { errors } : {}),
  };
}

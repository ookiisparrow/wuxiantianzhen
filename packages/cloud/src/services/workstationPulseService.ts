import { COLLECTIONS, MINUTE_MS } from "@wxtz/shared";
import { emitAdminSystemAlert, sendDedupAdminUrgentSms } from "../kit/alerts.ts";
import { evaluateIncidentAlert, resolveAlertWebhookChannels, sendOperatorAlert } from "../kit/alertExit.ts";
import { mergeSystemConfig, readConfigValue } from "../kit/config.ts";
import type { DbAdapter } from "../kit/db.ts";
import { WORKSTATION_HEARTBEAT_STALE_MS } from "../kit/resilience.ts";
import type { ExternalPorts } from "../ports/index.ts";

type Db = DbAdapter;
type P = Record<string, unknown>;
const trimmedStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const numField = (hb: P, k: string) => { const v = hb[k]; return typeof v === "number" ? v : undefined; };
async function resolveAdminAlertPhone(db: Db) {
  const finCfg = await db.get(COLLECTIONS.CONFIG, "finance");
  const readVal = (k: string) => readConfigValue<unknown>(finCfg, k, undefined);
  return trimmedStr(readVal("reconcileAlertPhone") ?? readVal("taxAlertPhone") ?? process.env.WXTZ_ALERT_PHONE);
}
export type WorkstationIncidentWebhookKind = "heartbeat_never_seen" | "critical_halt" | "risk_pause_prolonged" | "heartbeat_stale";
export interface WorkstationIncidentAlertSpec {
  ctx: { db: Db; ports: Pick<ExternalPorts, "notify"> }; now: number; hb: P; anchorAt: number;
  incidentKey: string; legacyField: string; smsField: string; webhookField: string; smsLastField: string; webhookLastField: string;
  alertIdPrefix: string; alertScene: string; smsScene: string; smsTemplateCode: string; smsParams: Record<string, string>;
  webhookKind: WorkstationIncidentWebhookKind | (string & {}); webhookTitle: string; webhookMessage: string; shopId: string; alertPayload: P;
}
export async function deliverWorkstationIncidentAlert(spec: WorkstationIncidentAlertSpec) {
  const { ctx, now, hb, anchorAt } = spec;
  const [alertPhone, channels] = await Promise.all([resolveAdminAlertPhone(ctx.db), resolveAlertWebhookChannels(ctx.db)]);
  const webhookActive = channels.hasActiveChannel;
  const legacyRaw = numField(hb, spec.legacyField), smsRaw = numField(hb, spec.smsField), whRaw = numField(hb, spec.webhookField);
  const legacyAlerted = legacyRaw !== undefined && legacyRaw >= anchorAt;
  const smsInitiallySent = legacyAlerted || (smsRaw !== undefined && smsRaw >= anchorAt);
  const webhookInitiallySent = legacyAlerted || (whRaw !== undefined && whRaw >= anchorAt);
  const readLastAt = (field: string, initiallySent: boolean) => {
    if (!initiallySent) return undefined;
    const raw = numField(hb, field);
    return raw !== undefined && Number.isFinite(raw) && raw >= anchorAt ? raw : anchorAt;
  };
  const smsLastAlertedAt = readLastAt(spec.smsLastField, smsInitiallySent), webhookLastAlertedAt = readLastAt(spec.webhookLastField, webhookInitiallySent);
  const smsDecision = evaluateIncidentAlert({ incidentKey: `${spec.incidentKey}_sms`, lastAlertedAt: smsLastAlertedAt, nowUtcMs: now });
  const webhookDecision = evaluateIncidentAlert({ incidentKey: `${spec.incidentKey}_wh`, lastAlertedAt: webhookLastAlertedAt, nowUtcMs: now });
  const smsDue = Boolean(alertPhone) && smsDecision.shouldAlert, webhookDue = webhookActive && webhookDecision.shouldAlert, noExternalChannels = !alertPhone && !webhookActive;
  if (!smsDue && !webhookDue && !noExternalChannels) return { alerted: false, deduped: true, smsSent: false, webhookSent: false };
  if (noExternalChannels && legacyAlerted && !evaluateIncidentAlert({ incidentKey: `${spec.incidentKey}_sys`, lastAlertedAt: readLastAt(spec.webhookLastField, true), nowUtcMs: now }).shouldAlert) {
    return { alerted: false, deduped: true, smsSent: false, webhookSent: false };
  }
  const isRealert = smsDecision.isRealert || webhookDecision.isRealert;
  const sysAlertId = isRealert ? `${spec.alertIdPrefix}_${anchorAt}_re_${webhookLastAlertedAt ?? smsLastAlertedAt ?? anchorAt}` : `${spec.alertIdPrefix}_${anchorAt}`;
  await emitAdminSystemAlert(ctx.db, { alertId: sysAlertId, scene: spec.alertScene, nowUtcMs: now, payload: { ...spec.alertPayload, ...(isRealert ? { realert: true } : {}) } });
  let smsSent = false;
  if (smsDue && alertPhone) {
    const smsDedupId = smsDecision.isRealert ? `${spec.alertIdPrefix}_sms_${anchorAt}_re_${smsLastAlertedAt}` : `${spec.alertIdPrefix}_sms_${anchorAt}`;
    smsSent = await sendDedupAdminUrgentSms(ctx.db, { dedupId: smsDedupId, scene: spec.smsScene, payload: spec.alertPayload, phone: alertPhone, templateCode: spec.smsTemplateCode, smsParams: spec.smsParams, notifyPort: ctx.ports.notify, nowUtcMs: now });
  }
  let webhookSent = false, webhookDeduped = false, alertError: string | undefined;
  if (webhookDue) {
    const whRes = await sendOperatorAlert({
      db: ctx.db, nowUtcMs: now, dedupKey: webhookDecision.dedupKey, persistOutbox: false,
      payload: { kind: spec.webhookKind, severity: "critical", title: webhookDecision.isRealert ? `${spec.webhookTitle}（持续未恢复提醒）` : spec.webhookTitle, message: spec.webhookMessage, ts: now, shopId: spec.shopId },
      meta: spec.alertPayload,
    });
    webhookSent = whRes.sent; webhookDeduped = whRes.deduped; alertError = whRes.error;
  }
  if (webhookDeduped && !smsSent && !smsDue) return { alerted: false, deduped: true, smsSent: false, webhookSent: false };
  const wmPatch: P = {};
  if (smsSent) { wmPatch[spec.smsField] = anchorAt; wmPatch[spec.smsLastField] = now; }
  if (webhookSent) { wmPatch[spec.webhookField] = anchorAt; wmPatch[spec.webhookLastField] = now; }
  if ((!alertPhone || smsInitiallySent || smsSent) && (!webhookActive || webhookInitiallySent || webhookSent) && (smsSent || webhookSent)) wmPatch[spec.legacyField] = anchorAt;
  if (Object.keys(wmPatch).length > 0) await mergeSystemConfig(ctx.db, "workstationHeartbeat", wmPatch, now, undefined, "system_cron");
  return { alerted: true, deduped: false, smsSent, webhookSent, ...(alertError ? { alertError } : {}) };
}
export async function deliverWorkstationPulseAttention(params: { ctx: { db: Db }; now: number; hb: P; shopId: string }) {
  const { ctx, now, hb, shopId } = params, errors: string[] = [];
  let alerted = false;
  const lastHeartbeatAt = numField(hb, "lastHeartbeatAt") ?? 0;
  if (!lastHeartbeatAt || now - lastHeartbeatAt > WORKSTATION_HEARTBEAT_STALE_MS) return { alerted, errors };
  if (hb.alertDeliveryFailed === true) {
    const dedupKey = `ws_alert_delivery_failed_${Math.floor(now / (30 * MINUTE_MS))}`, detail = trimmedStr(hb.alertDeliveryError) || "未知推送错误";
    await emitAdminSystemAlert(ctx.db, { alertId: `alert_${dedupKey}`, scene: "workstation_alert_delivery_failed", nowUtcMs: now, payload: { shopId, detail, lastHeartbeatAt } });
    const res = await sendOperatorAlert({
      db: ctx.db, nowUtcMs: now, dedupKey, persistOutbox: true, meta: { lastHeartbeatAt, detail },
      payload: { kind: "workstation_alert_delivery_failed", severity: "critical", title: "无限天真 · 工作站手机告警推送失败", message: `工作站（${shopId}）报告手机告警 Webhook 推送失败（${detail}），本机特有高危告警可能无法触达运营，请立即检查工作站告警地址与网络`, ts: now, shopId },
    });
    if (res.error) errors.push(`alertDeliveryFailed: ${res.error}`);
    if (!res.deduped) alerted = true;
  }
  const pendingCount = numField(hb, "pendingHumanConfirmCount") ?? 0, oldestPendingAt = numField(hb, "pendingHumanConfirmOldestAt") ?? 0;
  if (pendingCount > 0 && oldestPendingAt > 0 && now - oldestPendingAt >= 2 * 60 * MINUTE_MS) {
    const dedupKey = `ws_human_confirm_pending_${Math.floor(now / (4 * 60 * MINUTE_MS))}`, ageMin = Number(((now - oldestPendingAt) / MINUTE_MS).toFixed(1));
    await emitAdminSystemAlert(ctx.db, { alertId: `alert_${dedupKey}`, scene: "workstation_human_confirm_pending", nowUtcMs: now, payload: { shopId, pendingCount, oldestPendingAt, ageMin, lastHeartbeatAt } });
    const res = await sendOperatorAlert({
      db: ctx.db, nowUtcMs: now, dedupKey, persistOutbox: true, meta: { pendingCount, oldestPendingAt, ageMin },
      payload: { kind: "workstation_human_confirm_pending", severity: "critical", title: "无限天真 · 工作站人工确认卡片长期积压", message: `工作站（${shopId}）存在 ${pendingCount} 条待人工确认卡片，最早一条已积压 ${ageMin} 分钟；无人值守发件可能因此停在确认环节`, ts: now, shopId },
    });
    if (res.error) errors.push(`pendingHumanConfirm: ${res.error}`);
    if (!res.deduped) alerted = true;
  }
  return { alerted, errors };
}
type ReconcileStuckFn = (
  db: Db, paymentPort: ExternalPorts["payment"], nowUtcMs: number,
  opts: { limit: number; logisticsPort: ExternalPorts["logistics"]; excludeIds: ReadonlySet<string>; maxDurationMs: number },
) => Promise<{ checked: number; completed: number; failed: number; stillProcessing: number; errors: Array<{ refundId: string; error: string }>; processedIds: string[] }>;
export async function runStuckRefundDrain(
  ctx: { db: Db; ports: Pick<ExternalPorts, "payment" | "logistics"> },
  now: number,
  reconcilePage: ReconcileStuckFn,
  maxDurationMs = 25_000,
) {
  const seen = new Set<string>(), deadline = Date.now() + Math.max(1_000, maxDurationMs), errors: Array<{ refundId: string; error: string }> = [];
  let checked = 0, completed = 0, failed = 0, stillProcessing = 0;
  for (let page = 0; page < 4 && Date.now() < deadline; page++) {
    const res = await reconcilePage(ctx.db, ctx.ports.payment, now, { limit: 50, logisticsPort: ctx.ports.logistics, excludeIds: seen, maxDurationMs: Math.max(500, deadline - Date.now()) });
    checked += res.checked; completed += res.completed; failed += res.failed; stillProcessing += res.stillProcessing; errors.push(...res.errors);
    for (const id of res.processedIds) seen.add(id);
    if (res.processedIds.length < 50) break;
  }
  return { checked, completed, failed, stillProcessing, errors };
}

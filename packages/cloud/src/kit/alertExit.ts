import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, MINUTE_MS,
  asNotificationId, formatAlertWebhookRequest, isAllowedExternalEndpointUrl,
  isLocalhostEndpointUrl, parseAlertWebhookResponse, resolveEnvStageFromEnv, toCstDate,
  type AlertWebhookPayloadInput, type NotificationDoc, type NotificationId, type SystemConfigDoc,
} from "@wxtz/shared";
import { runBounded } from "./concurrency.ts";
import { LEGACY_OUTBOX_CONFIG_PREFIXES, extractConfigPayload, mergeSystemConfig, readConfigValue, resolveCloudAlertWebhookUrl } from "./config.ts";
import type { DbAdapter } from "./db.ts";
import { recordDeadLetter, settleVerifiedDeadLetter, type DeadLetterResolveOutcome } from "./resilience.ts";

export const ALERT_REALERT_INTERVAL_MS = 4 * HOUR_MS;
export const ALERT_REALERT_START_HOUR_CST = 8;
export const ALERT_REALERT_END_HOUR_CST = 22;
export const ALERT_OUTBOX_MAX_WINDOW_MS = DAY_MS;
export const ALERT_OUTBOX_CLAIM_LEASE_MS = 2 * MINUTE_MS;
export const ALERT_CLAIM_SCENE = "alert_webhook_claim";
export const ALERT_OUTBOX_SCENE = "alert_webhook_outbox";
export const ALERT_OUTBOX_LEGACY_SNAPSHOT_SCENE = "alert_webhook_legacy_snapshot";
export const ALERT_OUTBOX_LEGACY_STATE_DOC_ID = asNotificationId("alert_outbox_legacy_state");
export { LEGACY_OUTBOX_CONFIG_PREFIXES };

type Rec = Record<string, unknown>;
const C = COLLECTIONS.CONFIG, N = COLLECTIONS.NOTIFICATIONS, SNAP_SCENE = ALERT_OUTBOX_LEGACY_SNAPSHOT_SCENE;
const migMark = (outboxId: NotificationId, now: number) => ({ migratedToNotificationId: outboxId, migratedAt: now, retryClaimedAt: 0 });
const INTERNAL_KEYS = new Set([
  "alertOutbox", "eventKey", "dedupKey", "legacyConfigKey", "sent", "pending", "sentAt", "channel", "kind", "payload",
  "attempts", "firstFailedAt", "lastAttemptAt", "nextRetryAt", "retryClaimedAt", "lastError", "dlqId", "expired",
  "expiredAt", "clearedAt", "clearedBy", "clearNote", "resolvedBy", "migratedToNotificationId", "migratedAt", "mergedIntoNotificationId",
]);

const errMsgOf = (r: unknown) => (r instanceof Error ? r.message : String(r));
const tStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const nnInt = (v: unknown, fb = 0) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fb);
const posN = (v: unknown, fb = 0) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);
const finN = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const cv = <T>(doc: SystemConfigDoc | null | undefined, k: string, fb: T): T => readConfigValue<T>(doc, k, fb);
const warnLog = (action: string, extra: Rec) => console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action, ...extra }));
const mkNotif = (_id: NotificationId, scene: string, status: "queued" | "sent", payload: Rec, createdAt: number, updatedAt: number): NotificationDoc =>
  ({ _id, userId: "usr_admin", channel: "system_alert", scene, status, payload, createdAt, updatedAt });

function minPos(...vals: number[]): number {
  let b = 0;
  for (const v of vals) if (Number.isFinite(v) && v > 0 && (b === 0 || v < b)) b = v;
  return b;
}

function sanitizeKey(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean.length <= 48 ? clean : `${clean.slice(0, 39)}_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}

export const alertClaimDocId = (dedupKey: string): NotificationId => asNotificationId(`alert_claim_${sanitizeKey(dedupKey)}`);
export const alertOutboxDocId = (dedupKey: string): NotificationId => asNotificationId(`alert_outbox_${sanitizeKey(dedupKey)}`);
const alertDlqId = (dedupKey: string, legacyKey?: string) => (legacyKey ? `dlq_${legacyKey}` : `dlq_alert_${sanitizeKey(dedupKey)}`);
const recordAlertWebhookDlq = (
  db: DbAdapter,
  p: { dlqId: string; dedupKey: string; eventKey: string; legacyKey?: string; kind: string; reason: string; attempts: number; now: number; extra?: Rec },
) => recordDeadLetter(db, {
  id: p.dlqId, service: "alert_webhook", operation: p.legacyKey ?? p.kind, targetId: p.legacyKey ?? p.dedupKey, errorMessage: p.reason,
  payload: { dedupKey: p.dedupKey, eventKey: p.eventKey, ...(p.legacyKey ? { legacyConfigKey: p.legacyKey } : {}), kind: p.kind, attempts: p.attempts, ...(p.extra ?? {}) },
  nowUtcMs: p.now,
});

export function isAlertWebhookActive(rawUrl: string): boolean {
  const cleanUrl = tStr(rawUrl);
  if (!cleanUrl) return false;
  if (process.env.WXTZ_SIM_ONLY === "1" && !isLocalhostEndpointUrl(cleanUrl)) return false;
  return isAllowedExternalEndpointUrl(cleanUrl, { allowHttpLoopback: resolveEnvStageFromEnv(process.env) !== "prod" && process.env.NODE_ENV !== "production" });
}

export async function resolveAlertWebhookChannels(db: DbAdapter): Promise<{
  primaryUrl: string; backupUrl: string; primaryActive: boolean; backupActive: boolean; hasActiveChannel: boolean;
}> {
  const doc = await db.get<SystemConfigDoc>(C, "alertWebhook");
  if (doc && cv<boolean>(doc, "enabled", true) === false) {
    return { primaryUrl: "", backupUrl: "", primaryActive: false, backupActive: false, hasActiveChannel: false };
  }
  const primaryUrl = await resolveCloudAlertWebhookUrl(db);
  const rawBackup = tStr(process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP);
  const backupUrl = rawBackup && rawBackup !== primaryUrl ? rawBackup : "";
  const primaryActive = isAlertWebhookActive(primaryUrl), backupActive = isAlertWebhookActive(backupUrl);
  return { primaryUrl, backupUrl, primaryActive, backupActive, hasActiveChannel: primaryActive || backupActive };
}

export function isWithinAlertDaytimeCst(nowUtcMs: number): boolean {
  const h = toCstDate(nowUtcMs).getUTCHours();
  return h >= ALERT_REALERT_START_HOUR_CST && h < ALERT_REALERT_END_HOUR_CST;
}

export interface IncidentAlertDecision { shouldAlert: boolean; isRealert: boolean; dedupKey: string; }

export function evaluateIncidentAlert(params: { incidentKey: string; lastAlertedAt: number | undefined; nowUtcMs: number; intervalMs?: number }): IncidentAlertDecision {
  const intervalMs = params.intervalMs ?? ALERT_REALERT_INTERVAL_MS;
  if (typeof params.lastAlertedAt !== "number" || !Number.isFinite(params.lastAlertedAt) || params.lastAlertedAt <= 0) {
    return { shouldAlert: true, isRealert: false, dedupKey: `${params.incidentKey}_init` };
  }
  const ok = params.nowUtcMs - params.lastAlertedAt >= intervalMs && isWithinAlertDaytimeCst(params.nowUtcMs);
  return { shouldAlert: ok, isRealert: ok, dedupKey: `${params.incidentKey}_re_${params.lastAlertedAt}` };
}

export function computeAlertBackoffMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return (n <= 3 ? 5 : Math.min(240, 15 * 2 ** (n - 4))) * MINUTE_MS;
}

export function parseStoredAlertWebhookPayload(raw: unknown): AlertWebhookPayloadInput | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Rec, kind = tStr(o.kind), title = tStr(o.title), message = tStr(o.message), severity = o.severity;
  if (!kind || !title || !message || (severity !== "critical" && severity !== "warn" && severity !== "info")) return null;
  const ts = finN(o.ts), shopId = tStr(o.shopId) || undefined;
  return { kind, severity, title, message, ...(ts !== undefined ? { ts } : {}), ...(shopId ? { shopId } : {}) };
}

async function postSingleWebhook(cleanUrl: string, input: AlertWebhookPayloadInput): Promise<{ sent: boolean; reason?: string }> {
  try {
    const req = formatAlertWebhookRequest(cleanUrl, input);
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: JSON.stringify(req.body), redirect: "error", signal: AbortSignal.timeout(6_000) });
    const parsed = parseAlertWebhookResponse(req.url, res.status, await res.text());
    return { sent: parsed.ok, ...(parsed.reason ? { reason: parsed.reason } : {}) };
  } catch (err: unknown) {
    return { sent: false, reason: errMsgOf(err) };
  }
}

async function dispatchToChannels(db: DbAdapter, input: AlertWebhookPayloadInput): Promise<{ active: boolean; sent: boolean; channel?: "primary" | "backup"; reason?: string }> {
  const ch = await resolveAlertWebhookChannels(db);
  if (!ch.hasActiveChannel) return { active: false, sent: false };
  let primaryReason: string | undefined;
  if (ch.primaryActive) {
    const p = await postSingleWebhook(ch.primaryUrl, input);
    if (p.sent) return { active: true, sent: true, channel: "primary" };
    primaryReason = p.reason ?? "PRIMARY_WEBHOOK_FAILED";
    if (ch.backupActive) warnLog("alertExit.primaryFailedFallbackBackup", { kind: input.kind, primaryReason });
  }
  if (ch.backupActive) {
    const b = await postSingleWebhook(ch.backupUrl, input);
    if (b.sent) return { active: true, sent: true, channel: "backup" };
    const br = b.reason ?? "BACKUP_WEBHOOK_FAILED";
    return { active: true, sent: false, reason: primaryReason ? `primary: ${primaryReason}; backup: ${br}` : br };
  }
  return { active: true, sent: false, reason: primaryReason ?? "WEBHOOK_SEND_FAILED" };
}

async function resolveDlqIfOpen(db: DbAdapter, dlqId: string, nowUtcMs: number, detail: string): Promise<void> {
  await settleVerifiedDeadLetter(db, { id: dlqId, resolvedBy: "system_cron", detail, nowUtcMs });
}

const isAnyLegacyCfg = (doc: SystemConfigDoc) => cv<boolean>(doc, "alertOutbox", false) === true || LEGACY_OUTBOX_CONFIG_PREFIXES.some((p) => doc._id.startsWith(p));
const isPendingLegacyCfg = (doc: SystemConfigDoc) => cv<boolean>(doc, "sent", false) !== true && cv<boolean>(doc, "pending", false) === true && isAnyLegacyCfg(doc);
const isNotifDelivered = (doc: NotificationDoc | null | undefined) => {
  if (!doc || doc.scene !== ALERT_OUTBOX_SCENE) return false;
  const pl = (doc.payload ?? {}) as Rec;
  return pl.sent === true || (doc.status === "sent" && pl.expired !== true && !pl.clearedAt && posN(pl.sentAt) > 0);
};
const isReplayableExpiredOutbox = (doc: NotificationDoc | null | undefined): boolean => {
  if (!doc || doc.scene !== ALERT_OUTBOX_SCENE || doc.status !== "sent" || isNotifDelivered(doc)) return false;
  const pl = (doc.payload ?? {}) as Rec;
  return pl.expired === true && !pl.clearedAt;
};
const isDeliveredAt = (ok: boolean, prevAttempt: number, nextAttempt?: number) => ok && (nextAttempt === undefined || prevAttempt >= nextAttempt);
const isCfgDeliveredAt = (doc: SystemConfigDoc | null | undefined, next?: number) =>
  Boolean(doc) && isDeliveredAt(cv<boolean>(doc, "sent", false) === true, finN(cv<unknown>(doc, "sentAttempt", 0)) ?? 0, next);
const isNotifDeliveredAt = (doc: NotificationDoc | null | undefined, next?: number) =>
  Boolean(doc) && isDeliveredAt(isNotifDelivered(doc), finN((doc!.payload ?? {}).sentAttempt) ?? 0, next);

function extractLegacyExtra(doc: SystemConfigDoc): Rec {
  const out: Rec = {};
  for (const [k, v] of Object.entries(extractConfigPayload(doc))) if (!INTERNAL_KEYS.has(k) && v !== undefined) out[k] = v;
  return out;
}

async function upsertNotif(db: DbAdapter, id: NotificationId, scene: string, now: number, createdAt: number, status: "queued" | "sent", patch: Rec, warnAction: string) {
  const fn = (cur: NotificationDoc): NotificationDoc => ({ ...cur, status, payload: { ...(cur.payload ?? {}), ...patch }, updatedAt: now });
  if ((await db.atomicUpdate<NotificationDoc>(N, id, () => true, fn)).updated) return;
  const ins = await db.insert<NotificationDoc>(N, mkNotif(id, scene, status, patch, createdAt, now));
  if (!ins.inserted && !(await db.atomicUpdate<NotificationDoc>(N, id, () => true, fn)).updated) warnLog(warnAction, { docId: id });
}

const markClaimSent = (db: DbAdapter, dedupKey: string, eventKey: string, kind: string, now: number, channel: string) =>
  upsertNotif(db, alertClaimDocId(dedupKey), ALERT_CLAIM_SCENE, now, now, "sent", { dedupKey, eventKey, kind, sentAt: now, channel }, "alertExit.markSentMissed");

const mergeCronCfg = (db: DbAdapter, key: string, patch: Rec, now: number) => mergeSystemConfig(db, key, patch, now, undefined, "system_cron");
async function syncLegacyCfg(db: DbAdapter, key: string | undefined, patch: Rec, now: number) {
  if (key && await db.get<SystemConfigDoc>(C, key)) await mergeCronCfg(db, key, patch, now);
}

async function checkExternalSent(db: DbAdapter, dedupKey: string, legacyKey: string | undefined, targetAttempt: number | undefined, now: number) {
  const [claimDoc, cfgDoc] = await Promise.all([
    db.get<NotificationDoc>(N, alertClaimDocId(dedupKey)),
    legacyKey ? db.get<SystemConfigDoc>(C, legacyKey) : Promise.resolve(null),
  ]);
  return {
    alreadySent: claimDoc?.status === "sent" || isCfgDeliveredAt(cfgDoc, targetAttempt),
    channel: tStr(claimDoc?.payload?.channel) || tStr(cv<unknown>(cfgDoc, "channel", "")) || "primary",
    sentAt: posN(claimDoc?.payload?.sentAt) || posN(cv<unknown>(cfgDoc, "sentAt", 0)) || now,
  };
}

async function settleDelivered(
  db: DbAdapter,
  p: { outboxId: NotificationId; createdAt: number; dedupKey: string; eventKey: string; kind: string; legacyKey?: string; now: number; sentAt: number; channel: string; dlqId?: string; attempts?: number; resolvedBy?: string; extra?: Rec; payload?: AlertWebhookPayloadInput; markClaim?: boolean },
) {
  const patch: Rec = {
    ...(p.extra ?? {}), alertOutbox: true, eventKey: p.eventKey, dedupKey: p.dedupKey, ...(p.legacyKey ? { legacyConfigKey: p.legacyKey } : {}),
    sent: true, pending: false, expired: false, sentAt: p.sentAt, channel: p.channel, ...(p.attempts !== undefined ? { attempts: p.attempts } : {}),
    lastAttemptAt: p.now, nextRetryAt: 0, retryClaimedAt: 0, lastError: null,
    ...(p.payload ? { kind: p.kind, payload: p.payload } : {}), ...(p.dlqId ? { dlqId: p.dlqId } : {}), ...(p.resolvedBy ? { resolvedBy: p.resolvedBy } : {}),
  };
  await upsertNotif(db, p.outboxId, ALERT_OUTBOX_SCENE, p.now, p.createdAt, "sent", patch, "alertExit.outboxSentMissed");
  if (p.markClaim) await markClaimSent(db, p.dedupKey, p.eventKey, p.kind, p.now, p.channel);
  await syncLegacyCfg(db, p.legacyKey, { ...patch, migratedToNotificationId: p.outboxId, migratedAt: p.now }, p.now);
  if (p.dlqId) await resolveDlqIfOpen(db, p.dlqId, p.now, `alert webhook delivered via ${p.channel}`);
}

const isOutboxLeaseFree = (pl: Rec | undefined, now: number) => now - posN(pl?.retryClaimedAt, 0) >= ALERT_OUTBOX_CLAIM_LEASE_MS;
const acquireLease = (db: DbAdapter, id: NotificationId, now: number, opts?: { allowExpired?: boolean }) =>
  db.atomicUpdate<NotificationDoc>(
    N,
    id,
    (cur) => (cur.status === "queued" || (opts?.allowExpired === true && isReplayableExpiredOutbox(cur))) && isOutboxLeaseFree(cur.payload, now),
    (cur) => ({ ...cur, payload: { ...(cur.payload ?? {}), retryClaimedAt: now }, updatedAt: now }),
  );

const releaseOutboxLease = async (db: DbAdapter, id: NotificationId, now: number, action: string) => {
  const rel = await db.atomicUpdate<NotificationDoc>(N, id, (c) => posN((c.payload ?? {}).retryClaimedAt, 0) === now, (c) => ({ ...c, payload: { ...(c.payload ?? {}), retryClaimedAt: 0 }, updatedAt: Math.max(c.updatedAt, now) }));
  if (!rel.updated) warnLog(action, { docId: id });
};
const retryPatch = (now: number, attempts: number, reason: string, retryClaimedAt = 0): Rec =>
  ({ sent: false, pending: true, attempts, lastAttemptAt: now, nextRetryAt: now + computeAlertBackoffMs(attempts), retryClaimedAt, lastError: reason });

export interface OperatorAlertResult { active: boolean; sent: boolean; deduped: boolean; channel?: "primary" | "backup"; queuedForRetry?: boolean; dlqId?: string; error?: string; }
export interface SendOperatorAlertParams { db: DbAdapter; nowUtcMs: number; dedupKey: string; payload: AlertWebhookPayloadInput; outboxConfigKey?: string; persistOutbox?: boolean; dlqId?: string; outboxExtra?: Rec; meta?: Rec; }

export async function sendOperatorAlert(params: SendOperatorAlertParams): Promise<OperatorAlertResult> {
  const { db, nowUtcMs: now, dedupKey, payload, outboxExtra, meta } = params;
  const legacyKey = tStr(params.outboxConfigKey) || undefined;
  const eventKey = legacyKey ?? dedupKey, outboxId = alertOutboxDocId(eventKey);
  const persist = params.persistOutbox ?? Boolean(legacyKey);
  const dlqId = params.dlqId ?? alertDlqId(dedupKey, legacyKey);
  const nextAttempt = finN(outboxExtra?.sentAttempt);

  const [prevNotif, prevCfg] = await Promise.all([
    persist || legacyKey ? db.get<NotificationDoc>(N, outboxId) : Promise.resolve(null),
    legacyKey ? db.get<SystemConfigDoc>(C, legacyKey) : Promise.resolve(null),
  ]);

  const cfgSent = isCfgDeliveredAt(prevCfg, nextAttempt);
  if (isNotifDeliveredAt(prevNotif, nextAttempt) || cfgSent) {
    if (cfgSent && prevNotif?.status === "queued") {
      await settleDelivered(db, {
        outboxId, createdAt: prevNotif.createdAt, dedupKey, eventKey, kind: payload.kind, legacyKey, now,
        sentAt: posN(cv<unknown>(prevCfg, "sentAt", 0), now), channel: tStr(cv<unknown>(prevCfg, "channel", "")) || "primary", dlqId,
      });
    }
    return { active: true, sent: false, deduped: true };
  }

  const nPl = (prevNotif?.payload ?? {}) as Rec;
  const cfgPending = prevCfg ? isPendingLegacyCfg(prevCfg) : false;
  const hasLease = (claimedAt: number, dk: string) => dk === dedupKey && claimedAt > 0 && now - claimedAt < ALERT_OUTBOX_CLAIM_LEASE_MS;
  if ((prevNotif?.status === "queued" && hasLease(posN(nPl.retryClaimedAt), tStr(nPl.dedupKey)))
    || (cfgPending && hasLease(posN(cv<unknown>(prevCfg, "retryClaimedAt", 0)), tStr(cv<unknown>(prevCfg, "dedupKey", "")) || legacyKey || ""))) {
    return { active: true, sent: false, deduped: true };
  }

  const freshAfterSent = nextAttempt !== undefined && (isNotifDelivered(prevNotif) || cv<boolean>(prevCfg, "sent", false) === true);
  const prevAttempts = freshAfterSent ? 0 : Math.max(nnInt(nPl.attempts), prevCfg ? nnInt(cv<unknown>(prevCfg, "attempts", 0)) : 0);
  const prevFirstFailed = freshAfterSent ? 0 : minPos(posN(nPl.firstFailedAt), prevCfg ? posN(cv<unknown>(prevCfg, "firstFailedAt", 0)) : 0);
  const createdAt = prevNotif?.createdAt ?? (prevFirstFailed || now);
  const baseFields: Rec = { ...(outboxExtra ?? {}), alertOutbox: true, eventKey, dedupKey, ...(legacyKey ? { legacyConfigKey: legacyKey } : {}), kind: payload.kind, payload, dlqId };
  const markCfgMigrated = () => (prevCfg && legacyKey && cfgPending ? mergeCronCfg(db, legacyKey, { pending: false, ...migMark(outboxId, now) }, now) : Promise.resolve());

  const channels = await resolveAlertWebhookChannels(db);
  if (!channels.hasActiveChannel) {
    if (legacyKey && persist) {
      await upsertNotif(db, outboxId, ALERT_OUTBOX_SCENE, now, createdAt, "queued", { ...baseFields, ...retryPatch(now, prevAttempts + 1, "WEBHOOK_NOT_CONFIGURED"), firstFailedAt: prevFirstFailed || now }, "alertExit.upsertOutboxMissed");
      await markCfgMigrated();
      return { active: false, sent: false, deduped: false, queuedForRetry: true };
    }
    return { active: false, sent: false, deduped: false };
  }

  const claimId = alertClaimDocId(dedupKey);
  if (!(await db.insert<NotificationDoc>(N, mkNotif(claimId, ALERT_CLAIM_SCENE, "queued", { dedupKey, eventKey, kind: payload.kind, claimedAt: now }, now, now))).inserted) {
    const ex = await db.get<NotificationDoc>(N, claimId);
    if (ex?.status === "sent" && prevNotif?.status === "queued") {
      await settleDelivered(db, { outboxId, createdAt, dedupKey, eventKey, kind: payload.kind, legacyKey, now, sentAt: posN(ex.payload?.sentAt, now), channel: tStr(ex.payload?.channel) || "primary", dlqId });
    }
    return { active: true, sent: false, deduped: true };
  }

  if (persist) {
    await upsertNotif(db, outboxId, ALERT_OUTBOX_SCENE, now, createdAt, "queued", {
      ...baseFields, sent: false, pending: true, attempts: prevAttempts, firstFailedAt: prevFirstFailed || now, lastAttemptAt: now, nextRetryAt: 0, retryClaimedAt: now, lastError: null,
    }, "alertExit.prewriteOutboxMissed");
  }

  const delivery = await dispatchToChannels(db, payload);
  if (delivery.sent) {
    const ch = delivery.channel ?? "primary";
    if (persist) {
      await settleDelivered(db, { outboxId, createdAt, dedupKey, eventKey, kind: payload.kind, legacyKey, now, sentAt: now, channel: ch, attempts: prevAttempts + 1, dlqId, extra: outboxExtra, payload, markClaim: true });
    } else {
      await markClaimSent(db, dedupKey, eventKey, payload.kind, now, ch);
      await resolveDlqIfOpen(db, dlqId, now, `alert webhook delivered via ${ch}`);
    }
    return { active: true, sent: true, deduped: false, channel: delivery.channel };
  }

  const reason = delivery.reason ?? "WEBHOOK_SEND_FAILED", nextAttempts = prevAttempts + 1;
  console.error(JSON.stringify({ level: "error", service: "wxtz-api", action: "alertExit.sendFailed", dedupKey, kind: payload.kind, dlqId, reason, attempts: nextAttempts }));
  await recordAlertWebhookDlq(db, { dlqId, dedupKey, eventKey, legacyKey, kind: payload.kind, reason, attempts: nextAttempts, now, extra: meta });

  if (persist) {
    await upsertNotif(db, outboxId, ALERT_OUTBOX_SCENE, now, createdAt, "queued", { ...baseFields, ...retryPatch(now, nextAttempts, reason), firstFailedAt: prevFirstFailed || now }, "alertExit.upsertOutboxMissed");
    await markCfgMigrated();
    const qu = await db.atomicUpdate<NotificationDoc>(N, claimId, () => true, (c) => ({ ...c, status: "queued", payload: { ...(c.payload ?? {}), lastError: reason, queuedForRetry: true }, updatedAt: now }));
    if (!qu.updated) warnLog("alertExit.markQueuedMissed", { claimId, dedupKey });
    return { active: true, sent: false, deduped: false, queuedForRetry: true, dlqId, error: reason };
  }
  await db.remove(N, claimId);
  return { active: true, sent: false, deduped: false, dlqId, error: reason };
}

export interface MigrateLegacyAlertOutboxResult { scannedCount: number; migratedCount: number; reconciledDualCount: number; alreadySentSettledCount: number; skippedCount: number; }

async function reconcileLegacyDoc(db: DbAdapter, doc: SystemConfigDoc, now: number, skipResolveDlq = false): Promise<"migrated" | "reconciled_dual" | "settled_sent" | "skipped"> {
  const cfg = (k: string, fb: unknown = 0): unknown => cv<unknown>(doc, k, fb);
  const eventKey = doc._id, outboxId = alertOutboxDocId(eventKey), cfgDedup = tStr(cfg("dedupKey", "")) || eventKey;
  const cfgSent = cfg("sent", false) === true, cfgPending = cfg("pending", false) === true;
  const cfgSentAtt = finN(cfg("sentAttempt", undefined)), cfgDlqId = tStr(cfg("dlqId", "")) || `dlq_${eventKey}`;

  const [exNotif, altNotif, claimDoc, evClaim] = await Promise.all([
    db.get<NotificationDoc>(N, outboxId),
    cfgDedup !== eventKey ? db.get<NotificationDoc>(N, alertOutboxDocId(cfgDedup)) : Promise.resolve(null),
    db.get<NotificationDoc>(N, alertClaimDocId(cfgDedup)),
    cfgDedup !== eventKey ? db.get<NotificationDoc>(N, alertClaimDocId(eventKey)) : Promise.resolve(null),
  ]);

  if (cfgSent || isNotifDelivered(exNotif) || isNotifDelivered(altNotif) || claimDoc?.status === "sent" || evClaim?.status === "sent") {
    const channel = tStr(cfg("channel", "")) || tStr(exNotif?.payload?.channel) || tStr(claimDoc?.payload?.channel) || "primary";
    const sentAt = posN(cfg("sentAt", 0)) || posN(exNotif?.payload?.sentAt) || posN(claimDoc?.payload?.sentAt) || now;
    const nAtt = finN(exNotif?.payload?.sentAttempt);
    const newerAttemptUndelivered = Boolean(exNotif && !isNotifDelivered(exNotif) && cfgSent && nAtt !== undefined && (cfgSentAtt ?? 0) < nAtt);
    const donePatch: Rec = { sent: true, pending: false, sentAt, channel, nextRetryAt: 0, retryClaimedAt: 0, lastError: null };
    if (!exNotif) {
      const storedPayload = parseStoredAlertWebhookPayload(cfg("payload", null));
      const createdAt = posN(cfg("firstFailedAt", 0)) || doc.updatedAt || sentAt;
      await upsertNotif(db, outboxId, ALERT_OUTBOX_SCENE, now, createdAt, "sent", {
        ...extractLegacyExtra(doc), alertOutbox: true, eventKey, dedupKey: cfgDedup, legacyConfigKey: eventKey,
        kind: tStr(cfg("kind", "")) || storedPayload?.kind || "alert_webhook", ...(storedPayload ? { payload: storedPayload } : {}),
        attempts: nnInt(cfg("attempts", 0)) || 1, lastAttemptAt: posN(cfg("lastAttemptAt", 0)) || sentAt,
        ...(cfgSentAtt !== undefined ? { sentAttempt: cfgSentAtt } : {}), dlqId: cfgDlqId, ...donePatch,
      }, "alertExit.migrateSentMaterializeMissed");
    } else if (exNotif.status === "queued" && !newerAttemptUndelivered) {
      const mergedSentAtt = cfgSentAtt !== undefined || nAtt !== undefined ? Math.max(cfgSentAtt ?? 0, nAtt ?? 0) : undefined;
      await upsertNotif(db, outboxId, ALERT_OUTBOX_SCENE, now, exNotif.createdAt, "sent", { ...donePatch, ...(mergedSentAtt !== undefined ? { sentAttempt: mergedSentAtt } : {}), legacyConfigKey: eventKey }, "alertExit.migrateSettleMissed");
    }
    if (altNotif?.status === "queued" && !newerAttemptUndelivered) {
      await upsertNotif(db, altNotif._id, ALERT_OUTBOX_SCENE, now, altNotif.createdAt, "sent", { ...donePatch, mergedIntoNotificationId: outboxId }, "alertExit.migrateAltSettleMissed");
    }
    if (cfgPending || !tStr(cfg("migratedToNotificationId", ""))) {
      await mergeCronCfg(db, eventKey, { ...donePatch, migratedToNotificationId: outboxId, migratedAt: now }, now);
    }
    if (!newerAttemptUndelivered && !skipResolveDlq) await resolveDlqIfOpen(db, cfgDlqId, now, `alert webhook already delivered via ${channel}`);
    return "settled_sent";
  }

  if (!cfgPending) return "skipped";
  const storedPayload = parseStoredAlertWebhookPayload(cfg("payload", null));
  if (!storedPayload && !exNotif) return "skipped";

  const cfgAtt = nnInt(cfg("attempts", 0)), cfgFirst = posN(cfg("firstFailedAt", 0), doc.updatedAt || now);
  const cfgLast = posN(cfg("lastAttemptAt", 0));
  const cfgNext = posN(cfg("nextRetryAt", 0), cfgLast > 0 ? cfgLast + computeAlertBackoffMs(Math.max(1, cfgAtt)) : 0);
  const cfgClaimed = posN(cfg("retryClaimedAt", 0)), cfgErr = tStr(cfg("lastError", "")) || null;
  const extra = extractLegacyExtra(doc), altPl = (altNotif?.payload ?? {}) as Rec;

  const mergePayload = (pl: Rec, createdAt = 0): Rec => {
    const sa = finN(pl.sentAttempt) !== undefined || cfgSentAtt !== undefined ? Math.max(finN(pl.sentAttempt) ?? 0, cfgSentAtt ?? 0) : undefined;
    return {
      ...extra, ...pl, alertOutbox: true, eventKey, dedupKey: tStr(pl.dedupKey) || cfgDedup, legacyConfigKey: eventKey, sent: false, pending: true,
      kind: tStr(pl.kind) || storedPayload?.kind || "alert_webhook", payload: parseStoredAlertWebhookPayload(pl.payload) ?? storedPayload,
      attempts: Math.max(nnInt(pl.attempts), cfgAtt, nnInt(altPl.attempts)),
      firstFailedAt: minPos(posN(pl.firstFailedAt), cfgFirst, posN(altPl.firstFailedAt), createdAt) || now,
      lastAttemptAt: Math.max(posN(pl.lastAttemptAt), cfgLast, posN(altPl.lastAttemptAt)),
      nextRetryAt: Math.max(posN(pl.nextRetryAt), cfgNext, posN(altPl.nextRetryAt)),
      retryClaimedAt: Math.max(posN(pl.retryClaimedAt), cfgClaimed, posN(altPl.retryClaimedAt)),
      lastError: tStr(pl.lastError) || cfgErr || (tStr(altPl.lastError) || null),
      dlqId: tStr(pl.dlqId) || cfgDlqId, ...(sa !== undefined ? { sentAttempt: sa } : {}),
    };
  };

  const finishLegacy = async () => {
    if (altNotif?.status === "queued") await upsertNotif(db, altNotif._id, ALERT_OUTBOX_SCENE, now, altNotif.createdAt, "sent", { pending: false, mergedIntoNotificationId: outboxId, retryClaimedAt: 0 }, "alertExit.migrateAltCloseMissed");
    await mergeCronCfg(db, eventKey, { pending: false, ...migMark(outboxId, now) }, now);
  };

  if (exNotif) {
    if (exNotif.status === "sent") {
      const ep = (exNotif.payload ?? {}) as Rec;
      await mergeCronCfg(db, eventKey, {
        pending: false, ...(ep.expired === true ? { expired: true, expiredAt: posN(ep.expiredAt, now) } : {}),
        ...(posN(ep.clearedAt) > 0 ? { clearedAt: posN(ep.clearedAt) } : {}), ...migMark(outboxId, now),
      }, now);
      return "reconciled_dual";
    }
    const upd = await db.atomicUpdate<NotificationDoc>(N, outboxId, (c) => c.status === "queued", (c) => ({ ...c, payload: mergePayload((c.payload ?? {}) as Rec, c.createdAt), updatedAt: now }));
    if (!upd.updated) return reconcileLegacyDoc(db, doc, now, skipResolveDlq);
    await finishLegacy();
    return "reconciled_dual";
  }

  if (!(await db.insert<NotificationDoc>(N, mkNotif(outboxId, ALERT_OUTBOX_SCENE, "queued", mergePayload({}), cfgFirst || now, now))).inserted) {
    return reconcileLegacyDoc(db, doc, now, skipResolveDlq);
  }
  await finishLegacy();
  return "migrated";
}

export async function migrateLegacyConfigAlertOutbox(db: DbAdapter, nowUtcMs: number): Promise<MigrateLegacyAlertOutboxResult> {
  const allLegacyDocs = await db.findWhere<SystemConfigDoc>(C, {}, isAnyLegacyCfg);
  const legacyDocs: SystemConfigDoc[] = [];
  for (const doc of allLegacyDocs) {
    if (cv<boolean>(doc, "pending", false) === true || !tStr(cv<unknown>(doc, "migratedToNotificationId", ""))) {
      legacyDocs.push(doc);
    } else if (cv<boolean>(doc, "sent", false) === true && !(await db.get<NotificationDoc>(N, alertOutboxDocId(doc._id)))) {
      legacyDocs.push(doc);
    }
  }
  let migratedCount = 0, reconciledDualCount = 0, alreadySentSettledCount = 0, skippedCount = 0;
  for (const doc of legacyDocs) {
    const r = await reconcileLegacyDoc(db, doc, nowUtcMs);
    if (r === "migrated") migratedCount++; else if (r === "reconciled_dual") reconciledDualCount++; else if (r === "settled_sent") alreadySentSettledCount++; else skippedCount++;
  }
  return { scannedCount: legacyDocs.length, migratedCount, reconciledDualCount, alreadySentSettledCount, skippedCount };
}

export interface CleanupLegacyAlertOutboxResult { drained: boolean; snapshotId: NotificationId; deletedKeys: string[]; retainedCount: number; pendingConfigKeys: string[]; pendingNotificationIds: string[]; }

export async function cleanupLegacyConfigAlertOutbox(db: DbAdapter, nowUtcMs: number, opts: { dryRun?: boolean } = {}): Promise<CleanupLegacyAlertOutboxResult> {
  const legacyDocs = await db.findWhere<SystemConfigDoc>(C, {}, isAnyLegacyCfg);
  const pendingConfigKeys = legacyDocs.filter(isPendingLegacyCfg).map((d) => d._id);
  const keySet = new Set(legacyDocs.map((d) => d._id));
  const queuedNotifs = await db.findWhere<NotificationDoc>(N, { channel: "system_alert", scene: ALERT_OUTBOX_SCENE, status: "queued" }, (d) => {
    const pl = (d.payload ?? {}) as Rec;
    return keySet.has(tStr(pl.legacyConfigKey)) || keySet.has(tStr(pl.eventKey));
  }, { limit: 200 });
  const pendingNotificationIds = queuedNotifs.map((d) => d._id);
  const snapshotId = asNotificationId(`alert_outbox_legacy_snapshot_${nowUtcMs}`);

  const mkCleanup = (drained: boolean, deletedKeys: string[], retainedCount: number): CleanupLegacyAlertOutboxResult =>
    ({ drained, snapshotId, deletedKeys, retainedCount, pendingConfigKeys, pendingNotificationIds });
  if (pendingConfigKeys.length > 0 || pendingNotificationIds.length > 0) {
    if (opts.dryRun) return mkCleanup(false, [], legacyDocs.length);
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `旧 CONFIG 告警发件箱尚未排空（待迁 CONFIG ${pendingConfigKeys.length} 条 / 待发 NOTIFICATIONS ${pendingNotificationIds.length} 条），禁止清理`, { pendingConfigKeys, pendingNotificationIds });
  }
  if (opts.dryRun) return mkCleanup(true, legacyDocs.map((d) => d._id), 0);

  await migrateLegacyConfigAlertOutbox(db, nowUtcMs);
  const docs = legacyDocs.map((d) => ({ _id: d._id, value: extractConfigPayload(d), ...(d.updatedBy ? { updatedBy: d.updatedBy } : {}), updatedAt: d.updatedAt }));
  await db.put<NotificationDoc>(N, mkNotif(snapshotId, SNAP_SCENE, "sent", { snapshotVersion: 1, capturedAt: nowUtcMs, docCount: docs.length, legacyKeys: docs.map((d) => d._id), docs }, nowUtcMs, nowUtcMs));
  const verified = await db.get<NotificationDoc>(N, snapshotId);
  if (!verified || verified.scene !== SNAP_SCENE || !Array.isArray(verified.payload?.docs) || verified.payload.docs.length !== docs.length) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "旧告警发件箱恢复快照校验失败，已中止清理", { snapshotId });
  }

  const deletedKeys: string[] = [];
  for (const d of legacyDocs) { await db.remove(C, d._id); deletedKeys.push(d._id); }
  await db.put<NotificationDoc>(N, mkNotif(ALERT_OUTBOX_LEGACY_STATE_DOC_ID, SNAP_SCENE, "sent", { legacyScanDisabled: true, legacyDrainedAt: nowUtcMs, lastSnapshotId: snapshotId, cleanedKeysCount: deletedKeys.length }, nowUtcMs, nowUtcMs));
  return mkCleanup(true, deletedKeys, 0);
}

export async function restoreLegacyConfigAlertOutboxSnapshot(db: DbAdapter, snapshotId: string, nowUtcMs: number): Promise<{ restoredKeys: string[] }> {
  const snap = await db.get<NotificationDoc>(N, asNotificationId(snapshotId));
  if (!snap || snap.scene !== SNAP_SCENE || !Array.isArray(snap.payload?.docs)) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `告警发件箱恢复快照不存在：${snapshotId}`);
  }
  const restoredKeys: string[] = [];
  for (const item of snap.payload.docs) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Rec, key = tStr(r._id), val = r.value && typeof r.value === "object" && !Array.isArray(r.value) ? (r.value as Rec) : null;
    if (key && val) { await mergeCronCfg(db, key, val, nowUtcMs); restoredKeys.push(key); }
  }
  await db.put<NotificationDoc>(N, mkNotif(ALERT_OUTBOX_LEGACY_STATE_DOC_ID, SNAP_SCENE, "sent", { legacyScanDisabled: false, restoredFromSnapshotId: snapshotId, restoredAt: nowUtcMs, restoredKeysCount: restoredKeys.length }, nowUtcMs, nowUtcMs));
  return { restoredKeys };
}

export interface DrainAlertOutboxResult { checkedCount: number; retriedCount: number; deliveredCount: number; stillPendingCount: number; expiredCount: number; backoffSkippedCount: number; migratedCount: number; errors: string[]; }

function resolveSchedule(pl: Rec, createdAt: number) {
  const prevAttempts = nnInt(pl.attempts), firstFailedAt = posN(pl.firstFailedAt, createdAt), last = posN(pl.lastAttemptAt);
  return { prevAttempts, firstFailedAt, nextRetryAt: posN(pl.nextRetryAt, last > 0 ? last + computeAlertBackoffMs(Math.max(1, prevAttempts)) : 0) };
}

const isNotifDue = (doc: NotificationDoc, now: number) => {
  const s = resolveSchedule((doc.payload ?? {}) as Rec, doc.createdAt);
  return (s.firstFailedAt > 0 && now - s.firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) || s.nextRetryAt <= now;
};

export async function drainAlertOutbox(db: DbAdapter, nowUtcMs: number, opts: { maxDurationMs?: number; concurrency?: number; forceLegacyScan?: boolean } = {}): Promise<DrainAlertOutboxResult> {
  let checkedCount = 0, retriedCount = 0, deliveredCount = 0, stillPendingCount = 0, expiredCount = 0, backoffSkippedCount = 0, migratedCount = 0;
  const errors: string[] = [], deadline = Date.now() + Math.max(1_000, opts.maxDurationMs ?? 35_000), concurrency = Math.max(1, Math.min(8, Math.floor(opts.concurrency ?? 4)));

  const state = await db.get<NotificationDoc>(N, ALERT_OUTBOX_LEGACY_STATE_DOC_ID);
  if (opts.forceLegacyScan || state?.payload?.legacyScanDisabled !== true) {
    const mig = await migrateLegacyConfigAlertOutbox(db, nowUtcMs);
    migratedCount = mig.migratedCount + mig.reconciledDualCount;
  }

  const docs = await db.findWhere<NotificationDoc>(N, { channel: "system_alert", scene: ALERT_OUTBOX_SCENE, status: "queued" }, (d) => isNotifDue(d, nowUtcMs), { limit: 100 });
  await runBounded(docs, concurrency, async (doc) => {
    if (Date.now() >= deadline) return;
    checkedCount++;
    const pl = (doc.payload ?? {}) as Rec, legacyKey = tStr(pl.legacyConfigKey) || undefined;
    const eventKey = tStr(pl.eventKey) || legacyKey || tStr(pl.dedupKey) || doc._id, dedupKey = tStr(pl.dedupKey) || eventKey;
    const stored = parseStoredAlertWebhookPayload(pl.payload);
    if (!stored) return;

    const { prevAttempts, firstFailedAt, nextRetryAt } = resolveSchedule(pl, doc.createdAt);
    const dlqId = tStr(pl.dlqId) || alertDlqId(dedupKey, legacyKey);
    const ext = await checkExternalSent(db, dedupKey, legacyKey, finN(pl.sentAttempt), nowUtcMs);
    if (ext.alreadySent) {
      await settleDelivered(db, { outboxId: doc._id, createdAt: doc.createdAt, dedupKey, eventKey, kind: stored.kind, legacyKey, now: nowUtcMs, sentAt: ext.sentAt, channel: ext.channel, dlqId });
      return;
    }

    if (firstFailedAt > 0 && nowUtcMs - firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) {
      const ex = await db.atomicUpdate<NotificationDoc>(N, doc._id, (c) => c.status === "queued" && isOutboxLeaseFree(c.payload, nowUtcMs), (c) => ({ ...c, status: "sent", payload: { ...(c.payload ?? {}), sent: false, pending: false, expired: true, expiredAt: nowUtcMs, retryClaimedAt: nowUtcMs }, updatedAt: nowUtcMs }));
      if (!ex.updated) return;
      try {
        await syncLegacyCfg(db, legacyKey, { pending: false, expired: true, expiredAt: nowUtcMs, retryClaimedAt: 0, migratedToNotificationId: doc._id }, nowUtcMs);
        await recordAlertWebhookDlq(db, { dlqId, dedupKey, eventKey, legacyKey, kind: stored.kind, reason: tStr(pl.lastError) || "ALERT_OUTBOX_24H_EXPIRED", attempts: prevAttempts, now: nowUtcMs, extra: { expired24h: true } });
      } finally {
        await releaseOutboxLease(db, doc._id, nowUtcMs, "alertExit.expireLeaseReleaseMissed");
      }
      expiredCount++;
      return;
    }

    if (nextRetryAt > nowUtcMs) { backoffSkippedCount++; stillPendingCount++; return; }
    const claimed = await acquireLease(db, doc._id, nowUtcMs);
    if (!claimed.updated || !claimed.doc) return;

    retriedCount++;
    const wh = await dispatchToChannels(db, stored);
    const nextAttempts = nnInt((claimed.doc.payload ?? {}).attempts) + 1;
    if (wh.sent) {
      await settleDelivered(db, { outboxId: doc._id, createdAt: doc.createdAt, dedupKey, eventKey, kind: stored.kind, legacyKey, now: nowUtcMs, sentAt: nowUtcMs, channel: wh.channel ?? "primary", attempts: nextAttempts, dlqId, markClaim: true });
      deliveredCount++;
    } else {
      const reason = wh.reason ?? (wh.active ? "WEBHOOK_SEND_FAILED" : "WEBHOOK_NOT_CONFIGURED");
      const ru = await db.atomicUpdate<NotificationDoc>(N, doc._id, (c) => c.status === "queued" && posN((c.payload ?? {}).retryClaimedAt, 0) === nowUtcMs, (c) => ({ ...c, status: "queued", payload: { ...(c.payload ?? {}), ...retryPatch(nowUtcMs, nextAttempts, reason, wh.active ? nowUtcMs : 0) }, updatedAt: nowUtcMs }));
      if (!ru.updated) { warnLog("alertExit.outboxRetryMissed", { docId: doc._id, dedupKey }); return; }
      if (wh.active) {
        try {
          await recordAlertWebhookDlq(db, { dlqId, dedupKey, eventKey, legacyKey, kind: stored.kind, reason, attempts: nextAttempts, now: nowUtcMs });
        } finally {
          await releaseOutboxLease(db, doc._id, nowUtcMs, "alertExit.retryLeaseReleaseMissed");
        }
        errors.push(`${eventKey}: ${reason}`);
      }
      stillPendingCount++;
    }
  });

  return { checkedCount, retriedCount, deliveredCount, stillPendingCount, expiredCount, backoffSkippedCount, migratedCount, errors };
}

export function isAlertOutboxDeadLetter(rec: { service: string; operation: string }): boolean {
  const svc = rec.service.trim(), op = rec.operation.trim();
  return svc === "alert_webhook" || svc === "admin_alert" || op === "alertOutbox" || LEGACY_OUTBOX_CONFIG_PREFIXES.some((p) => op.startsWith(p));
}

export async function replayOrClearAlertOutboxDeadLetter(
  db: DbAdapter, p: { dlqId: string; operation: string; targetId?: string; payload?: Rec; resolvedBy: string; note?: string; nowUtcMs: number },
): Promise<DeadLetterResolveOutcome> {
  const now = p.nowUtcMs;
  const keys = new Set<string>([tStr(p.payload?.dedupKey), tStr(p.payload?.eventKey), tStr(p.payload?.legacyConfigKey), tStr(p.targetId), tStr(p.operation), p.dlqId.startsWith("dlq_") ? p.dlqId.slice(4) : ""].filter(Boolean));
  for (const cfgDoc of await Promise.all([...keys].map((k) => db.get<SystemConfigDoc>(C, k)))) {
    if (cfgDoc && isAnyLegacyCfg(cfgDoc)) await reconcileLegacyDoc(db, cfgDoc, now, true);
  }
  const [pointDocs, indexedDocs] = await Promise.all([
    Promise.all([...keys].map((k) => db.get<NotificationDoc>(N, alertOutboxDocId(k)))),
    db.findWhere<NotificationDoc>(N, { channel: "system_alert", scene: ALERT_OUTBOX_SCENE, status: "queued" }, (d) => {
      const pl = (d.payload ?? {}) as Rec;
      return tStr(pl.dlqId) === p.dlqId || keys.has(tStr(pl.dedupKey)) || keys.has(tStr(pl.eventKey)) || keys.has(tStr(pl.legacyConfigKey));
    }, { limit: 50 }),
  ]);
  const byId = new Map<string, NotificationDoc>();
  for (const d of [...pointDocs, ...indexedDocs]) {
    if (d && d.scene === ALERT_OUTBOX_SCENE && (d.status === "queued" || isReplayableExpiredOutbox(d))) byId.set(d._id, d);
  }
  const queued = [...byId.values()];
  if (queued.length === 0) return { mode: "verified_terminal", detail: "告警发件箱无待重试记录，已核验终态" };

  const channels = await resolveAlertWebhookChannels(db);
  const conflictOutbox = (outboxId: string) => new AppError(ERROR_CODES.CAS_CONFLICT, `告警推送（${outboxId}）正在发送中，外部结果尚未确认，请稍后核对或重放`, { dlqId: p.dlqId, outboxId });
  if (!channels.hasActiveChannel) {
    const busy = queued.find((d) => !isOutboxLeaseFree(d.payload, now));
    if (busy) throw conflictOutbox(busy._id);
  }
  let replayed = 0, cleared = 0;

  for (const doc of queued) {
    const pl = (doc.payload ?? {}) as Rec, legacyKey = tStr(pl.legacyConfigKey) || undefined;
    const eventKey = tStr(pl.eventKey) || legacyKey || tStr(pl.dedupKey) || doc._id, docDedup = tStr(pl.dedupKey) || eventKey;
    const stored = parseStoredAlertWebhookPayload(pl.payload), kind = stored?.kind ?? (tStr(pl.kind) || "alert_webhook");
    const ext = await checkExternalSent(db, docDedup, legacyKey, finN(pl.sentAttempt), now);
    if (ext.alreadySent) {
      await settleDelivered(db, { outboxId: doc._id, createdAt: doc.createdAt, dedupKey: docDedup, eventKey, kind, legacyKey, now, sentAt: ext.sentAt, channel: ext.channel, resolvedBy: p.resolvedBy });
      continue;
    }

    const isActionable = (c: NotificationDoc) => c.status === "queued" || isReplayableExpiredOutbox(c);
    if (channels.hasActiveChannel && stored) {
      const claimed = await acquireLease(db, doc._id, now, { allowExpired: true });
      if (!claimed.updated || !claimed.doc) {
        if (claimed.doc && !isActionable(claimed.doc)) continue;
        throw conflictOutbox(doc._id);
      }
      const nextAttempts = nnInt((claimed.doc.payload ?? {}).attempts) + 1;
      const wh = await dispatchToChannels(db, stored);
      if (!wh.sent) {
        const reason = wh.reason ?? "WEBHOOK_SEND_FAILED";
        const fu = await db.atomicUpdate<NotificationDoc>(
          N,
          doc._id,
          (c) => posN((c.payload ?? {}).retryClaimedAt, 0) === now && isActionable(c),
          (c) => (isReplayableExpiredOutbox(c)
            ? { ...c, status: "sent", payload: { ...(c.payload ?? {}), sent: false, pending: false, expired: true, attempts: nextAttempts, lastAttemptAt: now, retryClaimedAt: 0, lastError: reason }, updatedAt: now }
            : { ...c, status: "queued", payload: { ...(c.payload ?? {}), ...retryPatch(now, nextAttempts, reason) }, updatedAt: now }),
        );
        if (!fu.updated) warnLog("alertExit.dlqReplayFailUpdateMissed", { docId: doc._id });
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `重放告警推送失败（${doc._id}）：${reason}`, { dlqId: p.dlqId, outboxId: doc._id, reason });
      }
      await settleDelivered(db, { outboxId: doc._id, createdAt: doc.createdAt, dedupKey: docDedup, eventKey, kind: stored.kind, legacyKey, now, sentAt: now, channel: wh.channel ?? "primary", attempts: nextAttempts, resolvedBy: p.resolvedBy, markClaim: true });
      replayed++;
    } else {
      const cp = { pending: false, expired: false, nextRetryAt: 0, retryClaimedAt: 0, clearedAt: now, clearedBy: p.resolvedBy, clearNote: p.note || "dlq_resolved" };
      const cu = await db.atomicUpdate<NotificationDoc>(
        N,
        doc._id,
        (c) => isActionable(c) && isOutboxLeaseFree(c.payload, now),
        (c) => ({ ...c, status: "sent", payload: { ...(c.payload ?? {}), sent: false, ...cp }, updatedAt: now }),
      );
      if (!cu.updated) {
        if (cu.doc && !isActionable(cu.doc)) continue;
        throw conflictOutbox(doc._id);
      }
      await syncLegacyCfg(db, legacyKey, { ...cp, migratedToNotificationId: doc._id }, now);
      cleared++;
    }
  }
  if (replayed > 0) return { mode: "replayed", detail: `已重放告警推送 ${replayed} 条${cleared > 0 ? `并清理待发记录 ${cleared} 条` : ""}` };
  if (cleared > 0) return { mode: "cleared_outbox", detail: `已清理 alertOutbox 待发记录 ${cleared} 条` };
  return { mode: "verified_terminal", detail: "告警发件箱已核验为已送达终态" };
}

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
const WEBHOOK_FAILED = "WEBHOOK_SEND_FAILED", WEBHOOK_UNCFG = "WEBHOOK_NOT_CONFIGURED";
const ALERT_WH_KIND = "alert_webhook", VERIFIED_TERM = "verified_terminal";
const migMark = (outboxId: NotificationId, now: number) => ({ migratedToNotificationId: outboxId, migratedAt: now, retryClaimedAt: 0 });
const INTERNAL_KEYS = new Set([
  "alertOutbox", "eventKey", "dedupKey", "legacyConfigKey", "sent", "pending", "sentAt", "channel", "kind", "payload",
  "attempts", "firstFailedAt", "lastAttemptAt", "nextRetryAt", "retryClaimedAt", "lastError", "dlqId", "expired",
  "expiredAt", "clearedAt", "clearedBy", "clearNote", "resolvedBy", "migratedToNotificationId", "migratedAt", "mergedIntoNotificationId",
]);

const isObj = (v: unknown): v is Rec => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isValidSnap = (d: NotificationDoc | null | undefined): d is NotificationDoc =>
  Boolean(d && d.scene === SNAP_SCENE && Array.isArray(d.payload?.docs));
const plOf = (doc: NotificationDoc | null | undefined): Rec => (doc?.payload ?? {}) as Rec;
const patchNotifAtomic = (
  db: DbAdapter,
  id: NotificationId,
  now: number,
  pred: (c: NotificationDoc) => boolean,
  next: (c: NotificationDoc) => { status?: "queued" | "sent"; patch: Rec; updatedAt?: number },
) => db.atomicUpdate<NotificationDoc>(N, id, pred, (c) => {
  const r = next(c);
  return { ...c, ...(r.status ? { status: r.status } : {}), payload: { ...plOf(c), ...r.patch }, updatedAt: r.updatedAt ?? now };
});
const findQueuedOutbox = (db: DbAdapter, pred: (d: NotificationDoc) => boolean, limit: number) =>
  db.findWhere<NotificationDoc>(N, { channel: "system_alert", scene: ALERT_OUTBOX_SCENE, status: "queued" }, pred, { limit });
const putSnap = (db: DbAdapter, id: NotificationId, payload: Rec, now: number) =>
  db.put<NotificationDoc>(N, mkNotif(id, SNAP_SCENE, "sent", payload, now, now));
const resolveOutboxMeta = (doc: NotificationDoc) => {
  const pl = plOf(doc), legacyKey = tStr(pl.legacyConfigKey) || undefined;
  const eventKey = tStr(pl.eventKey) || legacyKey || tStr(pl.dedupKey) || doc._id;
  return { pl, legacyKey, eventKey, dedupKey: tStr(pl.dedupKey) || eventKey, stored: parseStoredAlertWebhookPayload(pl.payload) };
};
const errMsgOf = (r: unknown) => (r instanceof Error ? r.message : String(r));
const tStr = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const nnInt = (v: unknown, fb = 0) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fb);
const posN = (v: unknown, fb = 0) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fb);
const finN = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const cv = <T>(doc: SystemConfigDoc | null | undefined, k: string, fb: T): T => readConfigValue<T>(doc, k, fb);
const cfgStr = (doc: SystemConfigDoc | null | undefined, k: string) => tStr(cv<unknown>(doc, k, ""));
const cfgPos = (doc: SystemConfigDoc | null | undefined, k: string, fb = 0) => posN(cv<unknown>(doc, k, 0), fb);
const cfgInt = (doc: SystemConfigDoc | null | undefined, k: string) => nnInt(cv<unknown>(doc, k, 0));
const cfgBool = (doc: SystemConfigDoc | null | undefined, k: string, fb = false) => cv<boolean>(doc, k, fb) === true;
const cfgSentFlag = (doc: SystemConfigDoc | null | undefined) => cfgBool(doc, "sent");
const outboxHdr = (eventKey: string, dedupKey: string, legacyKey?: string): Rec =>
  ({ alertOutbox: true, eventKey, dedupKey, ...(legacyKey ? { legacyConfigKey: legacyKey } : {}) });
const deliveredDetail = (ch: string, prefix = "") => `alert webhook ${prefix}delivered via ${ch}`;
const alertWarn = (sub: string, extra: Rec) =>
  console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: `alertExit.${sub}`, ...extra }));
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
  if (doc && !cfgBool(doc, "enabled", true)) {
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
  if (!isObj(raw)) return null;
  const kind = tStr(raw.kind), title = tStr(raw.title), message = tStr(raw.message), severity = raw.severity;
  if (!kind || !title || !message || (severity !== "critical" && severity !== "warn" && severity !== "info")) return null;
  const ts = finN(raw.ts), shopId = tStr(raw.shopId) || undefined;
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
    if (ch.backupActive) alertWarn("primaryFailedFallbackBackup", { kind: input.kind, primaryReason });
  }
  if (ch.backupActive) {
    const b = await postSingleWebhook(ch.backupUrl, input);
    if (b.sent) return { active: true, sent: true, channel: "backup" };
    const br = b.reason ?? "BACKUP_WEBHOOK_FAILED";
    return { active: true, sent: false, reason: primaryReason ? `primary: ${primaryReason}; backup: ${br}` : br };
  }
  return { active: true, sent: false, reason: primaryReason ?? WEBHOOK_FAILED };
}

const resolveDlqIfOpen = (db: DbAdapter, dlqId: string, nowUtcMs: number, detail: string) =>
  settleVerifiedDeadLetter(db, { id: dlqId, resolvedBy: "system_cron", detail, nowUtcMs });
const maxSentAtt = (a?: number, b?: number) => (a !== undefined || b !== undefined ? Math.max(a ?? 0, b ?? 0) : undefined);
const writeLegacyState = (db: DbAdapter, legacyScanDisabled: boolean, now: number, extra: Rec) =>
  putSnap(db, ALERT_OUTBOX_LEGACY_STATE_DOC_ID, { legacyScanDisabled, ...extra }, now);

const isAnyLegacyCfg = (doc: SystemConfigDoc) => cfgBool(doc, "alertOutbox") || LEGACY_OUTBOX_CONFIG_PREFIXES.some((p) => doc._id.startsWith(p));
const isPendingLegacyCfg = (doc: SystemConfigDoc) => !cfgSentFlag(doc) && cfgBool(doc, "pending") && isAnyLegacyCfg(doc);
const isNotifDelivered = (doc: NotificationDoc | null | undefined) => {
  if (!doc || doc.scene !== ALERT_OUTBOX_SCENE) return false;
  const pl = plOf(doc);
  return pl.sent === true || (doc.status === "sent" && pl.expired !== true && !pl.clearedAt && posN(pl.sentAt) > 0);
};
const isReplayableExpiredOutbox = (doc: NotificationDoc | null | undefined): boolean => {
  if (!doc || doc.scene !== ALERT_OUTBOX_SCENE || doc.status !== "sent" || isNotifDelivered(doc)) return false;
  const pl = plOf(doc);
  return pl.expired === true && !pl.clearedAt;
};
const isActionableOutbox = (c: NotificationDoc) => c.status === "queued" || isReplayableExpiredOutbox(c);
const isDeliveredAt = (ok: boolean, prevAttempt: number, nextAttempt?: number) => ok && (nextAttempt === undefined || prevAttempt >= nextAttempt);
const isCfgDeliveredAt = (doc: SystemConfigDoc | null | undefined, next?: number) =>
  Boolean(doc) && isDeliveredAt(cfgSentFlag(doc), finN(cv<unknown>(doc, "sentAttempt", 0)) ?? 0, next);
const isNotifDeliveredAt = (doc: NotificationDoc | null | undefined, next?: number) =>
  Boolean(doc) && isDeliveredAt(isNotifDelivered(doc), finN(plOf(doc).sentAttempt) ?? 0, next);

function extractLegacyExtra(doc: SystemConfigDoc): Rec {
  const out: Rec = {};
  for (const [k, v] of Object.entries(extractConfigPayload(doc))) if (!INTERNAL_KEYS.has(k) && v !== undefined) out[k] = v;
  return out;
}

async function upsertNotif(db: DbAdapter, id: NotificationId, scene: string, now: number, createdAt: number, status: "queued" | "sent", patch: Rec, warnSub: string) {
  if ((await patchNotifAtomic(db, id, now, () => true, () => ({ status, patch }))).updated) return;
  const ins = await db.insert<NotificationDoc>(N, mkNotif(id, scene, status, patch, createdAt, now));
  if (!ins.inserted && !(await patchNotifAtomic(db, id, now, () => true, () => ({ status, patch }))).updated) alertWarn(warnSub, { docId: id });
}
const upsertOutbox = (db: DbAdapter, id: NotificationId, now: number, createdAt: number, status: "queued" | "sent", patch: Rec, warnSub: string) =>
  upsertNotif(db, id, ALERT_OUTBOX_SCENE, now, createdAt, status, patch, warnSub);

const markClaimSent = (db: DbAdapter, dedupKey: string, eventKey: string, kind: string, now: number, channel: string) =>
  upsertNotif(db, alertClaimDocId(dedupKey), ALERT_CLAIM_SCENE, now, now, "sent", { dedupKey, eventKey, kind, sentAt: now, channel }, "markSentMissed");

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
    channel: tStr(claimDoc?.payload?.channel) || cfgStr(cfgDoc, "channel") || "primary",
    sentAt: posN(claimDoc?.payload?.sentAt) || cfgPos(cfgDoc, "sentAt") || now,
  };
}

interface OutboxRef { outboxId: NotificationId; createdAt: number; dedupKey: string; eventKey: string; kind: string; legacyKey?: string; now: number; }
interface OutboxSettleExtra { sentAt: number; channel: string; dlqId?: string; attempts?: number; resolvedBy?: string; extra?: Rec; payload?: AlertWebhookPayloadInput; markClaim?: boolean; }
const recordRefDlq = (db: DbAdapter, ref: OutboxRef, dlqId: string, reason: string, attempts: number, extra?: Rec) =>
  recordAlertWebhookDlq(db, { dlqId, dedupKey: ref.dedupKey, eventKey: ref.eventKey, legacyKey: ref.legacyKey, kind: ref.kind, reason, attempts, now: ref.now, extra });
const deliveredPatch = (sentAt: number, channel: string): Rec => ({ sent: true, pending: false, sentAt, channel, nextRetryAt: 0, retryClaimedAt: 0, lastError: null });
async function settleDelivered(db: DbAdapter, ref: OutboxRef, ex: OutboxSettleExtra) {
  const patch: Rec = {
    ...(ex.extra ?? {}), ...outboxHdr(ref.eventKey, ref.dedupKey, ref.legacyKey),
    ...deliveredPatch(ex.sentAt, ex.channel), expired: false, ...(ex.attempts !== undefined ? { attempts: ex.attempts } : {}), lastAttemptAt: ref.now,
    ...(ex.payload ? { kind: ref.kind, payload: ex.payload } : {}), ...(ex.dlqId ? { dlqId: ex.dlqId } : {}), ...(ex.resolvedBy ? { resolvedBy: ex.resolvedBy } : {}),
  };
  await upsertOutbox(db, ref.outboxId, ref.now, ref.createdAt, "sent", patch, "outboxSentMissed");
  if (ex.markClaim) await markClaimSent(db, ref.dedupKey, ref.eventKey, ref.kind, ref.now, ex.channel);
  await syncLegacyCfg(db, ref.legacyKey, { ...patch, ...migMark(ref.outboxId, ref.now) }, ref.now);
  if (ex.dlqId) await resolveDlqIfOpen(db, ex.dlqId, ref.now, deliveredDetail(ex.channel));
}
async function settleIfExternalSent(db: DbAdapter, doc: NotificationDoc, pl: Rec, legacyKey: string | undefined, eventKey: string, dedupKey: string, kind: string, now: number, opts: { dlqId?: string; resolvedBy?: string }) {
  const ext = await checkExternalSent(db, dedupKey, legacyKey, finN(pl.sentAttempt), now);
  const ref: OutboxRef = { outboxId: doc._id, createdAt: doc.createdAt, dedupKey, eventKey, kind, legacyKey, now };
  if (ext.alreadySent) await settleDelivered(db, ref, { sentAt: ext.sentAt, channel: ext.channel, ...opts });
  return { settled: ext.alreadySent, ref };
}

const isOutboxLeaseFree = (pl: Rec | undefined, now: number) => now - posN(pl?.retryClaimedAt, 0) >= ALERT_OUTBOX_CLAIM_LEASE_MS;
const ownsLease = (c: NotificationDoc, now: number) => posN(plOf(c).retryClaimedAt, 0) === now;
const acquireLease = (db: DbAdapter, id: NotificationId, now: number, allowExpired = false) =>
  patchNotifAtomic(db, id, now, (c) => (allowExpired ? isActionableOutbox(c) : c.status === "queued") && isOutboxLeaseFree(c.payload, now), () => ({ patch: { retryClaimedAt: now } }));
const releaseOutboxLease = async (db: DbAdapter, id: NotificationId, now: number, warnSub: string) => {
  const rel = await patchNotifAtomic(db, id, now, (c) => ownsLease(c, now), (c) => ({ patch: { retryClaimedAt: 0 }, updatedAt: Math.max(c.updatedAt, now) }));
  if (!rel.updated) alertWarn(warnSub, { docId: id });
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
  const ref = (createdAt: number): OutboxRef => ({ outboxId, createdAt, dedupKey, eventKey, kind: payload.kind, legacyKey, now });
  if (isNotifDeliveredAt(prevNotif, nextAttempt) || cfgSent) {
    if (cfgSent && prevNotif?.status === "queued") {
      await settleDelivered(db, ref(prevNotif.createdAt), { sentAt: cfgPos(prevCfg, "sentAt", now), channel: cfgStr(prevCfg, "channel") || "primary", dlqId });
    }
    return { active: true, sent: false, deduped: true };
  }

  const nPl = plOf(prevNotif), cfgPending = prevCfg ? isPendingLegacyCfg(prevCfg) : false;
  const hasLease = (claimedAt: number, dk: string) => dk === dedupKey && claimedAt > 0 && now - claimedAt < ALERT_OUTBOX_CLAIM_LEASE_MS;
  if ((prevNotif?.status === "queued" && hasLease(posN(nPl.retryClaimedAt), tStr(nPl.dedupKey)))
    || (cfgPending && hasLease(cfgPos(prevCfg, "retryClaimedAt"), cfgStr(prevCfg, "dedupKey") || legacyKey || ""))) {
    return { active: true, sent: false, deduped: true };
  }

  const freshAfterSent = nextAttempt !== undefined && (isNotifDelivered(prevNotif) || cfgSentFlag(prevCfg));
  const prevAttempts = freshAfterSent ? 0 : Math.max(nnInt(nPl.attempts), prevCfg ? cfgInt(prevCfg, "attempts") : 0);
  const prevFirstFailed = freshAfterSent ? 0 : minPos(posN(nPl.firstFailedAt), prevCfg ? cfgPos(prevCfg, "firstFailedAt") : 0);
  const createdAt = prevNotif?.createdAt ?? (prevFirstFailed || now);
  const baseFields: Rec = { ...(outboxExtra ?? {}), ...outboxHdr(eventKey, dedupKey, legacyKey), kind: payload.kind, payload, dlqId };
  const queueRetry = async (attempts: number, reason: string) => {
    await upsertOutbox(db, outboxId, now, createdAt, "queued", { ...baseFields, ...retryPatch(now, attempts, reason), firstFailedAt: prevFirstFailed || now }, "upsertOutboxMissed");
    if (prevCfg && legacyKey && cfgPending) await mergeCronCfg(db, legacyKey, { pending: false, ...migMark(outboxId, now) }, now);
  };

  const channels = await resolveAlertWebhookChannels(db);
  if (!channels.hasActiveChannel) {
    if (legacyKey && persist) { await queueRetry(prevAttempts + 1, WEBHOOK_UNCFG); return { active: false, sent: false, deduped: false, queuedForRetry: true }; }
    return { active: false, sent: false, deduped: false };
  }

  const claimId = alertClaimDocId(dedupKey);
  if (!(await db.insert<NotificationDoc>(N, mkNotif(claimId, ALERT_CLAIM_SCENE, "queued", { dedupKey, eventKey, kind: payload.kind, claimedAt: now }, now, now))).inserted) {
    const ex = await db.get<NotificationDoc>(N, claimId);
    if (ex?.status === "sent" && prevNotif?.status === "queued") {
      await settleDelivered(db, ref(createdAt), { sentAt: posN(ex.payload?.sentAt, now), channel: tStr(ex.payload?.channel) || "primary", dlqId });
    }
    return { active: true, sent: false, deduped: true };
  }

  if (persist) {
    await upsertOutbox(db, outboxId, now, createdAt, "queued", {
      ...baseFields, sent: false, pending: true, attempts: prevAttempts, firstFailedAt: prevFirstFailed || now, lastAttemptAt: now, nextRetryAt: 0, retryClaimedAt: now, lastError: null,
    }, "prewriteOutboxMissed");
  }

  const delivery = await dispatchToChannels(db, payload);
  if (delivery.sent) {
    const ch = delivery.channel ?? "primary";
    if (persist) await settleDelivered(db, ref(createdAt), { sentAt: now, channel: ch, attempts: prevAttempts + 1, dlqId, extra: outboxExtra, payload, markClaim: true });
    else { await markClaimSent(db, dedupKey, eventKey, payload.kind, now, ch); await resolveDlqIfOpen(db, dlqId, now, deliveredDetail(ch)); }
    return { active: true, sent: true, deduped: false, channel: delivery.channel };
  }

  const reason = delivery.reason ?? WEBHOOK_FAILED, nextAttempts = prevAttempts + 1;
  console.error(JSON.stringify({ level: "error", service: "wxtz-api", action: "alertExit.sendFailed", dedupKey, kind: payload.kind, dlqId, reason, attempts: nextAttempts }));
  await recordAlertWebhookDlq(db, { dlqId, dedupKey, eventKey, legacyKey, kind: payload.kind, reason, attempts: nextAttempts, now, extra: meta });

  if (persist) {
    await queueRetry(nextAttempts, reason);
    const qu = await patchNotifAtomic(db, claimId, now, () => true, () => ({ status: "queued", patch: { lastError: reason, queuedForRetry: true } }));
    if (!qu.updated) alertWarn("markQueuedMissed", { claimId, dedupKey });
  } else {
    await db.remove(N, claimId);
  }
  return { active: true, sent: false, deduped: false, ...(persist ? { queuedForRetry: true } : {}), dlqId, error: reason };
}

export interface MigrateLegacyAlertOutboxResult { scannedCount: number; migratedCount: number; reconciledDualCount: number; alreadySentSettledCount: number; skippedCount: number; }

async function reconcileLegacyDoc(db: DbAdapter, doc: SystemConfigDoc, now: number, skipResolveDlq = false): Promise<"migrated" | "reconciled_dual" | "settled_sent" | "skipped"> {
  const eventKey = doc._id, outboxId = alertOutboxDocId(eventKey), cfgDedup = cfgStr(doc, "dedupKey") || eventKey;
  const cfgSent = cfgSentFlag(doc), cfgPending = cfgBool(doc, "pending");
  const cfgSentAtt = finN(cv<unknown>(doc, "sentAttempt", undefined)), cfgDlqId = cfgStr(doc, "dlqId") || `dlq_${eventKey}`;

  const [exNotif, altNotif, claimDoc, evClaim] = await Promise.all([
    db.get<NotificationDoc>(N, outboxId),
    cfgDedup !== eventKey ? db.get<NotificationDoc>(N, alertOutboxDocId(cfgDedup)) : Promise.resolve(null),
    db.get<NotificationDoc>(N, alertClaimDocId(cfgDedup)),
    cfgDedup !== eventKey ? db.get<NotificationDoc>(N, alertClaimDocId(eventKey)) : Promise.resolve(null),
  ]);
  const migCfg = (patch: Rec) => mergeCronCfg(db, eventKey, { ...patch, ...migMark(outboxId, now) }, now);
  const patchAltQueued = (patch: Rec, warnSub: string) =>
    altNotif?.status === "queued" ? upsertOutbox(db, altNotif._id, now, altNotif.createdAt, "sent", { ...patch, mergedIntoNotificationId: outboxId }, warnSub) : undefined;

  if (cfgSent || isNotifDelivered(exNotif) || isNotifDelivered(altNotif) || claimDoc?.status === "sent" || evClaim?.status === "sent") {
    const channel = cfgStr(doc, "channel") || tStr(exNotif?.payload?.channel) || tStr(claimDoc?.payload?.channel) || "primary";
    const sentAt = cfgPos(doc, "sentAt") || posN(exNotif?.payload?.sentAt) || posN(claimDoc?.payload?.sentAt) || now;
    const nAtt = finN(exNotif?.payload?.sentAttempt);
    const newerAttemptUndelivered = Boolean(exNotif && !isNotifDelivered(exNotif) && cfgSent && nAtt !== undefined && (cfgSentAtt ?? 0) < nAtt);
    const donePatch = deliveredPatch(sentAt, channel);
    if (!exNotif) {
      const storedPayload = parseStoredAlertWebhookPayload(cv<unknown>(doc, "payload", null));
      await upsertOutbox(db, outboxId, now, cfgPos(doc, "firstFailedAt") || doc.updatedAt || sentAt, "sent", {
        ...extractLegacyExtra(doc), ...outboxHdr(eventKey, cfgDedup, eventKey),
        kind: cfgStr(doc, "kind") || storedPayload?.kind || ALERT_WH_KIND, ...(storedPayload ? { payload: storedPayload } : {}),
        attempts: cfgInt(doc, "attempts") || 1, lastAttemptAt: cfgPos(doc, "lastAttemptAt") || sentAt,
        ...(cfgSentAtt !== undefined ? { sentAttempt: cfgSentAtt } : {}), dlqId: cfgDlqId, ...donePatch,
      }, "migrateSentMaterializeMissed");
    } else if (exNotif.status === "queued" && !newerAttemptUndelivered) {
      const mergedSentAtt = maxSentAtt(cfgSentAtt, nAtt);
      await upsertOutbox(db, outboxId, now, exNotif.createdAt, "sent", { ...donePatch, ...(mergedSentAtt !== undefined ? { sentAttempt: mergedSentAtt } : {}), legacyConfigKey: eventKey }, "migrateSettleMissed");
    }
    if (!newerAttemptUndelivered) await patchAltQueued(donePatch, "migrateAltSettleMissed");
    if (cfgPending || !cfgStr(doc, "migratedToNotificationId")) await migCfg(donePatch);
    if (!newerAttemptUndelivered && !skipResolveDlq) await resolveDlqIfOpen(db, cfgDlqId, now, deliveredDetail(channel, "already "));
    return "settled_sent";
  }

  if (!cfgPending) return "skipped";
  const storedPayload = parseStoredAlertWebhookPayload(cv<unknown>(doc, "payload", null));
  if (!storedPayload && !exNotif) return "skipped";

  const cfgAtt = cfgInt(doc, "attempts"), cfgFirst = cfgPos(doc, "firstFailedAt", doc.updatedAt || now);
  const cfgLast = cfgPos(doc, "lastAttemptAt"), cfgNext = cfgPos(doc, "nextRetryAt", cfgLast > 0 ? cfgLast + computeAlertBackoffMs(Math.max(1, cfgAtt)) : 0);
  const cfgClaimed = cfgPos(doc, "retryClaimedAt"), cfgErr = cfgStr(doc, "lastError") || null;
  const extra = extractLegacyExtra(doc), altPl = plOf(altNotif);

  const mergePayload = (pl: Rec, createdAt = 0): Rec => {
    const sa = maxSentAtt(finN(pl.sentAttempt), cfgSentAtt);
    const maxPos = (k: string, cfgVal: number) => Math.max(posN(pl[k]), cfgVal, posN(altPl[k]));
    return {
      ...extra, ...pl, ...outboxHdr(eventKey, tStr(pl.dedupKey) || cfgDedup, eventKey), sent: false, pending: true,
      kind: tStr(pl.kind) || storedPayload?.kind || ALERT_WH_KIND, payload: parseStoredAlertWebhookPayload(pl.payload) ?? storedPayload,
      attempts: Math.max(nnInt(pl.attempts), cfgAtt, nnInt(altPl.attempts)),
      firstFailedAt: minPos(posN(pl.firstFailedAt), cfgFirst, posN(altPl.firstFailedAt), createdAt) || now,
      lastAttemptAt: maxPos("lastAttemptAt", cfgLast),
      nextRetryAt: maxPos("nextRetryAt", cfgNext),
      retryClaimedAt: maxPos("retryClaimedAt", cfgClaimed),
      lastError: tStr(pl.lastError) || cfgErr || (tStr(altPl.lastError) || null),
      dlqId: tStr(pl.dlqId) || cfgDlqId, ...(sa !== undefined ? { sentAttempt: sa } : {}),
    };
  };

  const finishLegacy = async () => {
    await patchAltQueued({ pending: false, retryClaimedAt: 0 }, "migrateAltCloseMissed");
    await migCfg({ pending: false });
  };

  if (exNotif) {
    if (exNotif.status === "sent") {
      const ep = plOf(exNotif);
      await migCfg({
        pending: false, ...(ep.expired === true ? { expired: true, expiredAt: posN(ep.expiredAt, now) } : {}),
        ...(posN(ep.clearedAt) > 0 ? { clearedAt: posN(ep.clearedAt) } : {}),
      });
      return "reconciled_dual";
    }
    const upd = await patchNotifAtomic(db, outboxId, now, (c) => c.status === "queued", (c) => ({ patch: mergePayload(plOf(c), c.createdAt) }));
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
    if (cfgBool(doc, "pending") || !cfgStr(doc, "migratedToNotificationId")) legacyDocs.push(doc);
    else if (cfgSentFlag(doc) && !(await db.get<NotificationDoc>(N, alertOutboxDocId(doc._id)))) legacyDocs.push(doc);
  }
  const counts = { migrated: 0, reconciled_dual: 0, settled_sent: 0, skipped: 0 };
  for (const doc of legacyDocs) counts[await reconcileLegacyDoc(db, doc, nowUtcMs)]++;
  return { scannedCount: legacyDocs.length, migratedCount: counts.migrated, reconciledDualCount: counts.reconciled_dual, alreadySentSettledCount: counts.settled_sent, skippedCount: counts.skipped };
}

export interface CleanupLegacyAlertOutboxResult { drained: boolean; snapshotId: NotificationId; deletedKeys: string[]; retainedCount: number; pendingConfigKeys: string[]; pendingNotificationIds: string[]; }

export async function cleanupLegacyConfigAlertOutbox(db: DbAdapter, nowUtcMs: number, opts: { dryRun?: boolean } = {}): Promise<CleanupLegacyAlertOutboxResult> {
  const legacyDocs = await db.findWhere<SystemConfigDoc>(C, {}, isAnyLegacyCfg);
  const pendingConfigKeys = legacyDocs.filter(isPendingLegacyCfg).map((d) => d._id);
  const keySet = new Set(legacyDocs.map((d) => d._id));
  const pendingNotificationIds = (await findQueuedOutbox(db, (d) => {
    const pl = plOf(d);
    return keySet.has(tStr(pl.legacyConfigKey)) || keySet.has(tStr(pl.eventKey));
  }, 200)).map((d) => d._id);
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
  await putSnap(db, snapshotId, { snapshotVersion: 1, capturedAt: nowUtcMs, docCount: docs.length, legacyKeys: docs.map((d) => d._id), docs }, nowUtcMs);
  const verified = await db.get<NotificationDoc>(N, snapshotId);
  if (!isValidSnap(verified) || (verified.payload?.docs as unknown[]).length !== docs.length) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "旧告警发件箱恢复快照校验失败，已中止清理", { snapshotId });
  }

  const deletedKeys: string[] = [];
  for (const d of legacyDocs) { await db.remove(C, d._id); deletedKeys.push(d._id); }
  await writeLegacyState(db, true, nowUtcMs, { legacyDrainedAt: nowUtcMs, lastSnapshotId: snapshotId, cleanedKeysCount: deletedKeys.length });
  return mkCleanup(true, deletedKeys, 0);
}

export async function restoreLegacyConfigAlertOutboxSnapshot(db: DbAdapter, snapshotId: string, nowUtcMs: number): Promise<{ restoredKeys: string[] }> {
  const snap = await db.get<NotificationDoc>(N, asNotificationId(snapshotId));
  if (!isValidSnap(snap)) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `告警发件箱恢复快照不存在：${snapshotId}`);
  }
  const restoredKeys: string[] = [];
  for (const item of snap.payload?.docs as unknown[]) {
    if (!isObj(item)) continue;
    const key = tStr(item._id), val = isObj(item.value) ? item.value : null;
    if (key && val) { await mergeCronCfg(db, key, val, nowUtcMs); restoredKeys.push(key); }
  }
  await writeLegacyState(db, false, nowUtcMs, { restoredFromSnapshotId: snapshotId, restoredAt: nowUtcMs, restoredKeysCount: restoredKeys.length });
  return { restoredKeys };
}

export interface DrainAlertOutboxResult { checkedCount: number; retriedCount: number; deliveredCount: number; stillPendingCount: number; expiredCount: number; backoffSkippedCount: number; migratedCount: number; errors: string[]; }

function resolveSchedule(pl: Rec, createdAt: number) {
  const prevAttempts = nnInt(pl.attempts), firstFailedAt = posN(pl.firstFailedAt, createdAt), last = posN(pl.lastAttemptAt);
  return { prevAttempts, firstFailedAt, nextRetryAt: posN(pl.nextRetryAt, last > 0 ? last + computeAlertBackoffMs(Math.max(1, prevAttempts)) : 0) };
}

const isNotifDue = (doc: NotificationDoc, now: number) => {
  const s = resolveSchedule(plOf(doc), doc.createdAt);
  return (s.firstFailedAt > 0 && now - s.firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) || s.nextRetryAt <= now;
};

export async function drainAlertOutbox(db: DbAdapter, nowUtcMs: number, opts: { maxDurationMs?: number; concurrency?: number; forceLegacyScan?: boolean } = {}): Promise<DrainAlertOutboxResult> {
  const res: DrainAlertOutboxResult = { checkedCount: 0, retriedCount: 0, deliveredCount: 0, stillPendingCount: 0, expiredCount: 0, backoffSkippedCount: 0, migratedCount: 0, errors: [] };
  const deadline = Date.now() + Math.max(1_000, opts.maxDurationMs ?? 35_000), concurrency = Math.max(1, Math.min(8, Math.floor(opts.concurrency ?? 4)));

  const state = await db.get<NotificationDoc>(N, ALERT_OUTBOX_LEGACY_STATE_DOC_ID);
  if (opts.forceLegacyScan || state?.payload?.legacyScanDisabled !== true) {
    const mig = await migrateLegacyConfigAlertOutbox(db, nowUtcMs);
    res.migratedCount = mig.migratedCount + mig.reconciledDualCount;
  }

  const docs = await findQueuedOutbox(db, (d) => isNotifDue(d, nowUtcMs), 100);
  await runBounded(docs, concurrency, async (doc) => {
    if (Date.now() >= deadline) return;
    res.checkedCount++;
    const { pl, legacyKey, eventKey, dedupKey, stored } = resolveOutboxMeta(doc);
    if (!stored) return;

    const { prevAttempts, firstFailedAt, nextRetryAt } = resolveSchedule(pl, doc.createdAt);
    const dlqId = tStr(pl.dlqId) || alertDlqId(dedupKey, legacyKey);
    const { settled, ref } = await settleIfExternalSent(db, doc, pl, legacyKey, eventKey, dedupKey, stored.kind, nowUtcMs, { dlqId });
    if (settled) return;

    if (firstFailedAt > 0 && nowUtcMs - firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) {
      const ex = await patchNotifAtomic(db, doc._id, nowUtcMs, (c) => c.status === "queued" && isOutboxLeaseFree(c.payload, nowUtcMs), () => ({ status: "sent", patch: { sent: false, pending: false, expired: true, expiredAt: nowUtcMs, retryClaimedAt: nowUtcMs } }));
      if (!ex.updated) return;
      try {
        await syncLegacyCfg(db, legacyKey, { pending: false, expired: true, expiredAt: nowUtcMs, retryClaimedAt: 0, migratedToNotificationId: doc._id }, nowUtcMs);
        await recordRefDlq(db, ref, dlqId, tStr(pl.lastError) || "ALERT_OUTBOX_24H_EXPIRED", prevAttempts, { expired24h: true });
      } finally {
        await releaseOutboxLease(db, doc._id, nowUtcMs, "expireLeaseReleaseMissed");
      }
      res.expiredCount++;
      return;
    }

    if (nextRetryAt > nowUtcMs) { res.backoffSkippedCount++; res.stillPendingCount++; return; }
    const claimed = await acquireLease(db, doc._id, nowUtcMs);
    if (!claimed.updated || !claimed.doc) return;

    res.retriedCount++;
    const wh = await dispatchToChannels(db, stored);
    const nextAttempts = nnInt(plOf(claimed.doc).attempts) + 1;
    if (wh.sent) {
      await settleDelivered(db, ref, { sentAt: nowUtcMs, channel: wh.channel ?? "primary", attempts: nextAttempts, dlqId, markClaim: true });
      res.deliveredCount++;
    } else {
      const reason = wh.reason ?? (wh.active ? WEBHOOK_FAILED : WEBHOOK_UNCFG);
      const ru = await patchNotifAtomic(db, doc._id, nowUtcMs, (c) => c.status === "queued" && ownsLease(c, nowUtcMs), () => ({ status: "queued", patch: retryPatch(nowUtcMs, nextAttempts, reason, wh.active ? nowUtcMs : 0) }));
      if (!ru.updated) { alertWarn("outboxRetryMissed", { docId: doc._id, dedupKey }); return; }
      if (wh.active) {
        try { await recordRefDlq(db, ref, dlqId, reason, nextAttempts); }
        finally { await releaseOutboxLease(db, doc._id, nowUtcMs, "retryLeaseReleaseMissed"); }
        res.errors.push(`${eventKey}: ${reason}`);
      }
      res.stillPendingCount++;
    }
  });

  return res;
}

export function isAlertOutboxDeadLetter(rec: { service: string; operation: string }): boolean {
  const svc = rec.service.trim(), op = rec.operation.trim();
  return svc === ALERT_WH_KIND || svc === "admin_alert" || op === "alertOutbox" || LEGACY_OUTBOX_CONFIG_PREFIXES.some((p) => op.startsWith(p));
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
    findQueuedOutbox(db, (d) => {
      const pl = plOf(d);
      return tStr(pl.dlqId) === p.dlqId || keys.has(tStr(pl.dedupKey)) || keys.has(tStr(pl.eventKey)) || keys.has(tStr(pl.legacyConfigKey));
    }, 50),
  ]);
  const byId = new Map<string, NotificationDoc>();
  for (const d of [...pointDocs, ...indexedDocs]) {
    if (d && d.scene === ALERT_OUTBOX_SCENE && isActionableOutbox(d)) byId.set(d._id, d);
  }
  const queued = [...byId.values()];
  if (queued.length === 0) return { mode: VERIFIED_TERM, detail: "告警发件箱无待重试记录，已核验终态" };

  const channels = await resolveAlertWebhookChannels(db);
  const conflictOutbox = (outboxId: string) => new AppError(ERROR_CODES.CAS_CONFLICT, `告警推送（${outboxId}）正在发送中，外部结果尚未确认，请稍后核对或重放`, { dlqId: p.dlqId, outboxId });
  if (!channels.hasActiveChannel) {
    const busy = queued.find((d) => !isOutboxLeaseFree(d.payload, now));
    if (busy) throw conflictOutbox(busy._id);
  }
  let replayed = 0, cleared = 0;

  for (const doc of queued) {
    const { pl, legacyKey, eventKey, dedupKey: docDedup, stored } = resolveOutboxMeta(doc);
    const kind = stored?.kind ?? (tStr(pl.kind) || ALERT_WH_KIND);
    const { settled, ref } = await settleIfExternalSent(db, doc, pl, legacyKey, eventKey, docDedup, kind, now, { resolvedBy: p.resolvedBy });
    if (settled) continue;

    if (channels.hasActiveChannel && stored) {
      const claimed = await acquireLease(db, doc._id, now, true);
      if (!claimed.updated || !claimed.doc) {
        if (claimed.doc && !isActionableOutbox(claimed.doc)) continue;
        throw conflictOutbox(doc._id);
      }
      const nextAttempts = nnInt(plOf(claimed.doc).attempts) + 1;
      const wh = await dispatchToChannels(db, stored);
      if (!wh.sent) {
        const reason = wh.reason ?? WEBHOOK_FAILED;
        const fu = await patchNotifAtomic(db, doc._id, now, (c) => ownsLease(c, now) && isActionableOutbox(c), (c) => (
          isReplayableExpiredOutbox(c)
            ? { status: "sent", patch: { sent: false, pending: false, expired: true, attempts: nextAttempts, lastAttemptAt: now, retryClaimedAt: 0, lastError: reason } }
            : { status: "queued", patch: retryPatch(now, nextAttempts, reason) }
        ));
        if (!fu.updated) alertWarn("dlqReplayFailUpdateMissed", { docId: doc._id });
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `重放告警推送失败（${doc._id}）：${reason}`, { dlqId: p.dlqId, outboxId: doc._id, reason });
      }
      await settleDelivered(db, ref, { sentAt: now, channel: wh.channel ?? "primary", attempts: nextAttempts, resolvedBy: p.resolvedBy, markClaim: true });
      replayed++;
    } else {
      const cp = { pending: false, expired: false, nextRetryAt: 0, retryClaimedAt: 0, clearedAt: now, clearedBy: p.resolvedBy, clearNote: p.note || "dlq_resolved" };
      const cu = await patchNotifAtomic(db, doc._id, now, (c) => isActionableOutbox(c) && isOutboxLeaseFree(c.payload, now), () => ({ status: "sent", patch: { sent: false, ...cp } }));
      if (!cu.updated) {
        if (cu.doc && !isActionableOutbox(cu.doc)) continue;
        throw conflictOutbox(doc._id);
      }
      await syncLegacyCfg(db, legacyKey, { ...cp, migratedToNotificationId: doc._id }, now);
      cleared++;
    }
  }
  if (replayed > 0) return { mode: "replayed", detail: `已重放告警推送 ${replayed} 条${cleared > 0 ? `并清理待发记录 ${cleared} 条` : ""}` };
  if (cleared > 0) return { mode: "cleared_outbox", detail: `已清理 alertOutbox 待发记录 ${cleared} 条` };
  return { mode: VERIFIED_TERM, detail: "告警发件箱已核验为已送达终态" };
}

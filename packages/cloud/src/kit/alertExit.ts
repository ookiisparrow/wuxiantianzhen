import crypto from "node:crypto";
import {
  AppError,
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  MINUTE_MS,
  asNotificationId,
  formatAlertWebhookRequest,
  isAllowedExternalEndpointUrl,
  isLocalhostEndpointUrl,
  parseAlertWebhookResponse,
  resolveEnvStageFromEnv,
  toCstDate,
  type AlertWebhookPayloadInput,
  type NotificationDoc,
  type NotificationId,
  type SystemConfigDoc,
} from "@wxtz/shared";
import { runBounded } from "./concurrency.ts";
import { extractConfigPayload, mergeSystemConfig, readConfigValue, resolveCloudAlertWebhookUrl } from "./config.ts";
import type { DbAdapter } from "./db.ts";
import { recordDeadLetter, resolveDeadLetter, type DeadLetterResolveOutcome } from "./resilience.ts";

export const ALERT_REALERT_INTERVAL_MS = 4 * HOUR_MS;
export const ALERT_REALERT_START_HOUR_CST = 8;
export const ALERT_REALERT_END_HOUR_CST = 22;
export const ALERT_OUTBOX_MAX_WINDOW_MS = DAY_MS;
export const ALERT_OUTBOX_CLAIM_LEASE_MS = 2 * MINUTE_MS;
export const ALERT_CLAIM_SCENE = "alert_webhook_claim";
export const ALERT_OUTBOX_SCENE = "alert_webhook_outbox";

const LEGACY_OUTBOX_CONFIG_PREFIXES = [
  "dailyReconcileWebhook_",
  "dailyDueWebhook_",
  "cronFailWebhook_",
  "cronExhaustedWebhook_",
] as const;

const errMsgOf = (r: unknown): string => (r instanceof Error ? r.message : String(r));
const trimmedStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

function sanitizeKey(raw: string): string {
  const clean = raw.replace(/[^a-zA-Z0-9_-]/g, "_");
  return clean.length <= 48 ? clean : `${clean.slice(0, 39)}_${crypto.createHash("sha256").update(raw).digest("hex").slice(0, 8)}`;
}

export function alertClaimDocId(dedupKey: string): NotificationId {
  return asNotificationId(`alert_claim_${sanitizeKey(dedupKey)}`);
}

export function alertOutboxDocId(dedupKey: string): NotificationId {
  return asNotificationId(`alert_outbox_${sanitizeKey(dedupKey)}`);
}

export function isAlertWebhookActive(rawUrl: string): boolean {
  const cleanUrl = trimmedStr(rawUrl);
  if (!cleanUrl) return false;
  if (process.env.WXTZ_SIM_ONLY === "1" && !isLocalhostEndpointUrl(cleanUrl)) return false;
  const allowHttpLoopback = resolveEnvStageFromEnv(process.env) !== "prod" && process.env.NODE_ENV !== "production";
  return isAllowedExternalEndpointUrl(cleanUrl, { allowHttpLoopback });
}

export async function resolveAlertWebhookChannels(db: DbAdapter): Promise<{
  primaryUrl: string;
  backupUrl: string;
  primaryActive: boolean;
  backupActive: boolean;
  hasActiveChannel: boolean;
}> {
  const doc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "alertWebhook");
  if (doc && readConfigValue<boolean>(doc, "enabled", true) === false) {
    return { primaryUrl: "", backupUrl: "", primaryActive: false, backupActive: false, hasActiveChannel: false };
  }
  const primaryUrl = await resolveCloudAlertWebhookUrl(db);
  const rawBackup = trimmedStr(process.env.WXTZ_ALERT_WEBHOOK_URL_BACKUP);
  const backupUrl = rawBackup && rawBackup !== primaryUrl ? rawBackup : "";
  const primaryActive = isAlertWebhookActive(primaryUrl);
  const backupActive = isAlertWebhookActive(backupUrl);
  return {
    primaryUrl,
    backupUrl,
    primaryActive,
    backupActive,
    hasActiveChannel: primaryActive || backupActive,
  };
}

export function isWithinAlertDaytimeCst(nowUtcMs: number): boolean {
  const cstHour = toCstDate(nowUtcMs).getUTCHours();
  return cstHour >= ALERT_REALERT_START_HOUR_CST && cstHour < ALERT_REALERT_END_HOUR_CST;
}

export interface IncidentAlertDecision {
  shouldAlert: boolean;
  isRealert: boolean;
  dedupKey: string;
}

export function evaluateIncidentAlert(params: {
  incidentKey: string;
  lastAlertedAt: number | undefined;
  nowUtcMs: number;
  intervalMs?: number;
}): IncidentAlertDecision {
  const intervalMs = params.intervalMs ?? ALERT_REALERT_INTERVAL_MS;
  if (typeof params.lastAlertedAt !== "number" || !Number.isFinite(params.lastAlertedAt) || params.lastAlertedAt <= 0) {
    return {
      shouldAlert: true,
      isRealert: false,
      dedupKey: `${params.incidentKey}_init`,
    };
  }
  const elapsed = params.nowUtcMs - params.lastAlertedAt;
  if (elapsed >= intervalMs && isWithinAlertDaytimeCst(params.nowUtcMs)) {
    return {
      shouldAlert: true,
      isRealert: true,
      dedupKey: `${params.incidentKey}_re_${params.lastAlertedAt}`,
    };
  }
  return {
    shouldAlert: false,
    isRealert: false,
    dedupKey: `${params.incidentKey}_re_${params.lastAlertedAt}`,
  };
}

export function computeAlertBackoffMs(attempts: number): number {
  const safeAttempts = Math.max(1, Math.floor(attempts));
  if (safeAttempts <= 3) return 5 * MINUTE_MS;
  const expStep = safeAttempts - 3;
  const minutes = Math.min(240, 15 * 2 ** (expStep - 1));
  return minutes * MINUTE_MS;
}

export function parseStoredAlertWebhookPayload(raw: unknown): AlertWebhookPayloadInput | null {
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

async function postSingleWebhook(cleanUrl: string, input: AlertWebhookPayloadInput): Promise<{ sent: boolean; reason?: string }> {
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
    return { sent: parsed.ok, ...(parsed.reason ? { reason: parsed.reason } : {}) };
  } catch (err: unknown) {
    return { sent: false, reason: errMsgOf(err) };
  }
}

async function dispatchToChannels(
  db: DbAdapter,
  input: AlertWebhookPayloadInput,
): Promise<{ active: boolean; sent: boolean; channel?: "primary" | "backup"; reason?: string }> {
  const channels = await resolveAlertWebhookChannels(db);
  if (!channels.hasActiveChannel) return { active: false, sent: false };

  let primaryReason: string | undefined;
  if (channels.primaryActive) {
    const primaryRes = await postSingleWebhook(channels.primaryUrl, input);
    if (primaryRes.sent) return { active: true, sent: true, channel: "primary" };
    primaryReason = primaryRes.reason ?? "PRIMARY_WEBHOOK_FAILED";
    if (channels.backupActive) {
      console.warn(
        JSON.stringify({
          level: "warn",
          service: "wxtz-api",
          action: "alertExit.primaryFailedFallbackBackup",
          kind: input.kind,
          primaryReason,
        }),
      );
    }
  }

  if (channels.backupActive) {
    const backupRes = await postSingleWebhook(channels.backupUrl, input);
    if (backupRes.sent) return { active: true, sent: true, channel: "backup" };
    const backupReason = backupRes.reason ?? "BACKUP_WEBHOOK_FAILED";
    return {
      active: true,
      sent: false,
      reason: primaryReason ? `primary: ${primaryReason}; backup: ${backupReason}` : backupReason,
    };
  }

  return { active: true, sent: false, reason: primaryReason ?? "WEBHOOK_SEND_FAILED" };
}

async function resolveDlqIfOpen(db: DbAdapter, dlqId: string, nowUtcMs: number, note: string): Promise<void> {
  const existing = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, asNotificationId(dlqId));
  if (!existing || existing.status !== "queued") return;
  await resolveDeadLetter(db, { id: dlqId, resolvedBy: "system_cron", note, nowUtcMs });
}

export interface OperatorAlertResult {
  active: boolean;
  sent: boolean;
  deduped: boolean;
  channel?: "primary" | "backup";
  queuedForRetry?: boolean;
  dlqId?: string;
  error?: string;
}

export interface SendOperatorAlertParams {
  db: DbAdapter;
  nowUtcMs: number;
  dedupKey: string;
  payload: AlertWebhookPayloadInput;
  outboxConfigKey?: string;
  persistOutbox?: boolean;
  dlqId?: string;
  outboxExtra?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export async function sendOperatorAlert(params: SendOperatorAlertParams): Promise<OperatorAlertResult> {
  const { db, nowUtcMs: now, dedupKey, payload, outboxConfigKey, outboxExtra, meta } = params;
  const shouldPersistOutbox = params.persistOutbox ?? Boolean(outboxConfigKey);
  const effectiveDlqId = params.dlqId ?? (outboxConfigKey ? `dlq_${outboxConfigKey}` : `dlq_alert_${sanitizeKey(dedupKey)}`);

  let prevConfigDoc: SystemConfigDoc | null = null;
  if (outboxConfigKey) {
    prevConfigDoc = await db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, outboxConfigKey);
    if (readConfigValue<boolean>(prevConfigDoc, "sent", false) === true) {
      const prevSentAttempt = readConfigValue<number>(prevConfigDoc, "sentAttempt", 0);
      const nextAttemptMarker = typeof outboxExtra?.sentAttempt === "number" ? outboxExtra.sentAttempt : undefined;
      if (nextAttemptMarker === undefined || prevSentAttempt >= nextAttemptMarker) {
        return { active: true, sent: false, deduped: true };
      }
    }
  }

  const channels = await resolveAlertWebhookChannels(db);
  if (!channels.hasActiveChannel) {
    if (outboxConfigKey && shouldPersistOutbox) {
      const prevAttemptsRaw = readConfigValue<unknown>(prevConfigDoc, "attempts", 0);
      const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
      const prevFirstFailedRaw = readConfigValue<unknown>(prevConfigDoc, "firstFailedAt", 0);
      const prevFirstFailedAt = typeof prevFirstFailedRaw === "number" && Number.isFinite(prevFirstFailedRaw) && prevFirstFailedRaw > 0 ? prevFirstFailedRaw : 0;
      const nextAttempts = prevAttempts + 1;
      await mergeSystemConfig(
        db,
        outboxConfigKey,
        {
          ...(outboxExtra ?? {}),
          alertOutbox: true,
          dedupKey,
          sent: false,
          pending: true,
          kind: payload.kind,
          payload,
          attempts: nextAttempts,
          firstFailedAt: prevFirstFailedAt || now,
          lastAttemptAt: now,
          nextRetryAt: now + computeAlertBackoffMs(nextAttempts),
          lastError: "WEBHOOK_NOT_CONFIGURED",
          dlqId: effectiveDlqId,
        },
        now,
        undefined,
        "system_cron",
      );
      return { active: false, sent: false, deduped: false, queuedForRetry: true };
    }
    return { active: false, sent: false, deduped: false };
  }

  const claimId = alertClaimDocId(dedupKey);
  const claimIns = await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
    _id: claimId,
    userId: "usr_admin",
    channel: "system_alert",
    scene: ALERT_CLAIM_SCENE,
    status: "queued",
    payload: { dedupKey, kind: payload.kind, claimedAt: now },
    createdAt: now,
    updatedAt: now,
  });
  if (!claimIns.inserted) {
    return { active: true, sent: false, deduped: true };
  }

  const prevAttemptsRaw = outboxConfigKey ? readConfigValue<unknown>(prevConfigDoc, "attempts", 0) : 0;
  const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
  const prevFirstFailedRaw = outboxConfigKey ? readConfigValue<unknown>(prevConfigDoc, "firstFailedAt", 0) : 0;
  const prevFirstFailedAt = typeof prevFirstFailedRaw === "number" && Number.isFinite(prevFirstFailedRaw) && prevFirstFailedRaw > 0 ? prevFirstFailedRaw : 0;

  const delivery = await dispatchToChannels(db, payload);
  if (delivery.sent) {
    const sentUpd = await db.atomicUpdate<NotificationDoc>(
      COLLECTIONS.NOTIFICATIONS,
      claimId,
      () => true,
      (cur) => ({
        ...cur,
        status: "sent",
        payload: { ...(cur.payload ?? {}), sentAt: now, channel: delivery.channel ?? "primary" },
        updatedAt: now,
      }),
    );
    if (!sentUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "alertExit.markSentMissed", claimId, dedupKey }));
    if (outboxConfigKey) {
      await mergeSystemConfig(
        db,
        outboxConfigKey,
        {
          ...(outboxExtra ?? {}),
          alertOutbox: true,
          dedupKey,
          sent: true,
          pending: false,
          sentAt: now,
          channel: delivery.channel ?? "primary",
          attempts: prevAttempts + 1,
          lastAttemptAt: now,
          nextRetryAt: 0,
          lastError: null,
          payload,
          dlqId: effectiveDlqId,
        },
        now,
        undefined,
        "system_cron",
      );
    }
    await resolveDlqIfOpen(db, effectiveDlqId, now, `alert webhook delivered via ${delivery.channel ?? "primary"}`);
    return { active: true, sent: true, deduped: false, channel: delivery.channel };
  }

  const reason = delivery.reason ?? "WEBHOOK_SEND_FAILED";
  const nextAttempts = prevAttempts + 1;
  console.error(
    JSON.stringify({
      level: "error",
      service: "wxtz-api",
      action: "alertExit.sendFailed",
      dedupKey,
      kind: payload.kind,
      dlqId: effectiveDlqId,
      reason,
      attempts: nextAttempts,
    }),
  );

  await recordDeadLetter(db, {
    id: effectiveDlqId,
    service: "alert_webhook",
    operation: outboxConfigKey ?? payload.kind,
    targetId: outboxConfigKey ?? dedupKey,
    errorMessage: reason,
    payload: { dedupKey, kind: payload.kind, attempts: nextAttempts, ...(meta ?? {}) },
    nowUtcMs: now,
  });

  if (shouldPersistOutbox) {
    const nextRetryAt = now + computeAlertBackoffMs(nextAttempts);
    if (outboxConfigKey) {
      await mergeSystemConfig(
        db,
        outboxConfigKey,
        {
          ...(outboxExtra ?? {}),
          alertOutbox: true,
          dedupKey,
          sent: false,
          pending: true,
          kind: payload.kind,
          payload,
          attempts: nextAttempts,
          firstFailedAt: prevFirstFailedAt || now,
          lastAttemptAt: now,
          nextRetryAt,
          lastError: reason,
          dlqId: effectiveDlqId,
        },
        now,
        undefined,
        "system_cron",
      );
    } else {
      const outboxId = alertOutboxDocId(dedupKey);
      await db.put<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
        _id: outboxId,
        userId: "usr_admin",
        channel: "system_alert",
        scene: ALERT_OUTBOX_SCENE,
        status: "queued",
        payload: {
          dedupKey,
          kind: payload.kind,
          payload,
          attempts: nextAttempts,
          firstFailedAt: now,
          lastAttemptAt: now,
          nextRetryAt,
          retryClaimedAt: 0,
          lastError: reason,
          dlqId: effectiveDlqId,
        },
        createdAt: now,
        updatedAt: now,
      });
    }
    const queuedUpd = await db.atomicUpdate<NotificationDoc>(
      COLLECTIONS.NOTIFICATIONS,
      claimId,
      () => true,
      (cur) => ({
        ...cur,
        status: "queued",
        payload: { ...(cur.payload ?? {}), lastError: reason, queuedForRetry: true },
        updatedAt: now,
      }),
    );
    if (!queuedUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "alertExit.markQueuedMissed", claimId, dedupKey }));
    return { active: true, sent: false, deduped: false, queuedForRetry: true, dlqId: effectiveDlqId, error: reason };
  }

  // Non-outbox incident alert (re-evaluated every 5m tick): release claim so next tick retries cleanly.
  await db.remove(COLLECTIONS.NOTIFICATIONS, claimId);
  return { active: true, sent: false, deduped: false, dlqId: effectiveDlqId, error: reason };
}

function isOutboxConfigDoc(doc: SystemConfigDoc): boolean {
  if (readConfigValue<boolean>(doc, "sent", false) === true) return false;
  if (readConfigValue<boolean>(doc, "pending", false) !== true) return false;
  if (readConfigValue<boolean>(doc, "alertOutbox", false) === true) return true;
  return LEGACY_OUTBOX_CONFIG_PREFIXES.some((prefix) => doc._id.startsWith(prefix));
}

export interface DrainAlertOutboxResult {
  checkedCount: number;
  retriedCount: number;
  deliveredCount: number;
  stillPendingCount: number;
  expiredCount: number;
  backoffSkippedCount: number;
  errors: string[];
}

function resolveNotificationOutboxSchedule(pl: Record<string, unknown>, createdAt: number): {
  prevAttempts: number;
  firstFailedAt: number;
  nextRetryAt: number;
} {
  const prevAttempts = typeof pl.attempts === "number" && Number.isSafeInteger(pl.attempts) && pl.attempts >= 0 ? pl.attempts : 0;
  const firstFailedAt = typeof pl.firstFailedAt === "number" && Number.isFinite(pl.firstFailedAt) && pl.firstFailedAt > 0 ? pl.firstFailedAt : createdAt;
  const lastAttemptAt = typeof pl.lastAttemptAt === "number" && Number.isFinite(pl.lastAttemptAt) && pl.lastAttemptAt > 0 ? pl.lastAttemptAt : 0;
  const nextRetryAt =
    typeof pl.nextRetryAt === "number" && Number.isFinite(pl.nextRetryAt) && pl.nextRetryAt > 0
      ? pl.nextRetryAt
      : lastAttemptAt > 0
        ? lastAttemptAt + computeAlertBackoffMs(Math.max(1, prevAttempts))
        : 0;
  return { prevAttempts, firstFailedAt, nextRetryAt };
}

function isNotificationOutboxDue(doc: NotificationDoc, nowUtcMs: number): boolean {
  const pl = (doc.payload ?? {}) as Record<string, unknown>;
  const { firstFailedAt, nextRetryAt } = resolveNotificationOutboxSchedule(pl, doc.createdAt);
  if (firstFailedAt > 0 && nowUtcMs - firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) return true;
  return nextRetryAt <= nowUtcMs;
}

export async function drainAlertOutbox(
  db: DbAdapter,
  nowUtcMs: number,
  opts: { maxDurationMs?: number; concurrency?: number } = {},
): Promise<DrainAlertOutboxResult> {
  let checkedCount = 0;
  let retriedCount = 0;
  let deliveredCount = 0;
  let stillPendingCount = 0;
  let expiredCount = 0;
  let backoffSkippedCount = 0;
  const errors: string[] = [];
  const deadline = Date.now() + Math.max(1_000, opts.maxDurationMs ?? 35_000);
  const concurrency = Math.max(1, Math.min(8, Math.floor(opts.concurrency ?? 4)));

  const configOutboxDocs = await db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, {}, isOutboxConfigDoc);
  await runBounded(configOutboxDocs, concurrency, async (doc) => {
    if (Date.now() >= deadline) return;
    checkedCount += 1;
    const dedupKey = doc._id;
    const storedPayload = parseStoredAlertWebhookPayload(readConfigValue<unknown>(doc, "payload", null));
    if (!storedPayload) return;

    const prevAttemptsRaw = readConfigValue<unknown>(doc, "attempts", 0);
    const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
    const firstFailedRaw = readConfigValue<unknown>(doc, "firstFailedAt", 0);
    const firstFailedAt = typeof firstFailedRaw === "number" && Number.isFinite(firstFailedRaw) && firstFailedRaw > 0 ? firstFailedRaw : doc.updatedAt;
    const lastAttemptRaw = readConfigValue<unknown>(doc, "lastAttemptAt", 0);
    const lastAttemptAt = typeof lastAttemptRaw === "number" && Number.isFinite(lastAttemptRaw) && lastAttemptRaw > 0 ? lastAttemptRaw : 0;
    const storedNextRetryRaw = readConfigValue<unknown>(doc, "nextRetryAt", 0);
    const nextRetryAt =
      typeof storedNextRetryRaw === "number" && Number.isFinite(storedNextRetryRaw) && storedNextRetryRaw > 0
        ? storedNextRetryRaw
        : lastAttemptAt > 0
          ? lastAttemptAt + computeAlertBackoffMs(Math.max(1, prevAttempts))
          : 0;
    const effectiveDlqId = trimmedStr(readConfigValue<unknown>(doc, "dlqId", "")) || `dlq_${dedupKey}`;

    if (firstFailedAt > 0 && nowUtcMs - firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) {
      await mergeSystemConfig(
        db,
        dedupKey,
        { pending: false, expired: true, expiredAt: nowUtcMs, retryClaimedAt: 0 },
        nowUtcMs,
        undefined,
        "system_cron",
      );
      await recordDeadLetter(db, {
        id: effectiveDlqId,
        service: "alert_webhook",
        operation: dedupKey,
        targetId: dedupKey,
        errorMessage: trimmedStr(readConfigValue<unknown>(doc, "lastError", "")) || "ALERT_OUTBOX_24H_EXPIRED",
        payload: { dedupKey, kind: storedPayload.kind, attempts: prevAttempts, expired24h: true },
        nowUtcMs,
      });
      expiredCount += 1;
      return;
    }

    if (nextRetryAt > nowUtcMs) {
      backoffSkippedCount += 1;
      stillPendingCount += 1;
      return;
    }

    const claimed = await db.atomicUpdate<SystemConfigDoc>(
      COLLECTIONS.CONFIG,
      dedupKey,
      (cur) => {
        if (readConfigValue<boolean>(cur, "sent", false) === true) return false;
        if (readConfigValue<boolean>(cur, "pending", false) !== true) return false;
        const claimedAtRaw = readConfigValue<unknown>(cur, "retryClaimedAt", 0);
        const claimedAt = typeof claimedAtRaw === "number" && Number.isFinite(claimedAtRaw) ? claimedAtRaw : 0;
        return nowUtcMs - claimedAt >= ALERT_OUTBOX_CLAIM_LEASE_MS;
      },
      (cur) => {
        const merged: Record<string, unknown> = { ...extractConfigPayload(cur), retryClaimedAt: nowUtcMs };
        return { ...merged, _id: dedupKey, value: merged, updatedBy: "system_cron", updatedAt: nowUtcMs };
      },
    );
    if (!claimed.updated || !claimed.doc) return;

    retriedCount += 1;
    const whRes = await dispatchToChannels(db, storedPayload);
    const claimedAttemptsRaw = readConfigValue<unknown>(claimed.doc, "attempts", 0);
    const claimedAttempts = typeof claimedAttemptsRaw === "number" && Number.isSafeInteger(claimedAttemptsRaw) && claimedAttemptsRaw >= 0 ? claimedAttemptsRaw : 0;
    const nextAttempts = claimedAttempts + 1;

    if (whRes.sent) {
      await mergeSystemConfig(
        db,
        dedupKey,
        {
          sent: true,
          pending: false,
          sentAt: nowUtcMs,
          channel: whRes.channel ?? "primary",
          attempts: nextAttempts,
          lastAttemptAt: nowUtcMs,
          nextRetryAt: 0,
          retryClaimedAt: 0,
          lastError: null,
        },
        nowUtcMs,
        undefined,
        "system_cron",
      );
      await resolveDlqIfOpen(db, effectiveDlqId, nowUtcMs, `alert webhook delivered via ${whRes.channel ?? "primary"}`);
      deliveredCount += 1;
    } else {
      const reason = whRes.reason ?? (whRes.active ? "WEBHOOK_SEND_FAILED" : "WEBHOOK_NOT_CONFIGURED");
      const nextRetry = nowUtcMs + computeAlertBackoffMs(nextAttempts);
      await mergeSystemConfig(
        db,
        dedupKey,
        {
          sent: false,
          pending: true,
          attempts: nextAttempts,
          lastAttemptAt: nowUtcMs,
          nextRetryAt: nextRetry,
          retryClaimedAt: 0,
          lastError: reason,
        },
        nowUtcMs,
        undefined,
        "system_cron",
      );
      if (whRes.active) {
        await recordDeadLetter(db, {
          id: effectiveDlqId,
          service: "alert_webhook",
          operation: dedupKey,
          targetId: dedupKey,
          errorMessage: reason,
          payload: { dedupKey, kind: storedPayload.kind, attempts: nextAttempts },
          nowUtcMs,
        });
        errors.push(`${dedupKey}: ${reason}`);
      }
      stillPendingCount += 1;
    }
  });

  const notifOutboxDocs = await db.findWhere<NotificationDoc>(
    COLLECTIONS.NOTIFICATIONS,
    { channel: "system_alert", scene: ALERT_OUTBOX_SCENE, status: "queued" },
    (doc) => isNotificationOutboxDue(doc, nowUtcMs),
    { limit: 100 },
  );
  await runBounded(notifOutboxDocs, concurrency, async (doc) => {
    if (Date.now() >= deadline) return;
    checkedCount += 1;
    const pl = (doc.payload ?? {}) as Record<string, unknown>;
    const dedupKey = trimmedStr(pl.dedupKey) || doc._id;
    const storedPayload = parseStoredAlertWebhookPayload(pl.payload);
    if (!storedPayload) return;

    const { prevAttempts, firstFailedAt, nextRetryAt } = resolveNotificationOutboxSchedule(pl, doc.createdAt);
    const effectiveDlqId = trimmedStr(pl.dlqId) || `dlq_alert_${sanitizeKey(dedupKey)}`;

    if (firstFailedAt > 0 && nowUtcMs - firstFailedAt > ALERT_OUTBOX_MAX_WINDOW_MS) {
      const expiredUpd = await db.atomicUpdate<NotificationDoc>(
        COLLECTIONS.NOTIFICATIONS,
        doc._id,
        (cur) => cur.status === "queued",
        (cur) => ({
          ...cur,
          status: "sent",
          payload: { ...(cur.payload ?? {}), expired: true, expiredAt: nowUtcMs, retryClaimedAt: 0 },
          updatedAt: nowUtcMs,
        }),
      );
      if (!expiredUpd.updated) return;
      await recordDeadLetter(db, {
        id: effectiveDlqId,
        service: "alert_webhook",
        operation: storedPayload.kind,
        targetId: dedupKey,
        errorMessage: trimmedStr(pl.lastError) || "ALERT_OUTBOX_24H_EXPIRED",
        payload: { dedupKey, kind: storedPayload.kind, attempts: prevAttempts, expired24h: true },
        nowUtcMs,
      });
      expiredCount += 1;
      return;
    }

    if (nextRetryAt > nowUtcMs) {
      backoffSkippedCount += 1;
      stillPendingCount += 1;
      return;
    }

    const claimed = await db.atomicUpdate<NotificationDoc>(
      COLLECTIONS.NOTIFICATIONS,
      doc._id,
      (cur) => {
        if (cur.status !== "queued") return false;
        const curPl = (cur.payload ?? {}) as Record<string, unknown>;
        const claimedAt = typeof curPl.retryClaimedAt === "number" && Number.isFinite(curPl.retryClaimedAt) ? curPl.retryClaimedAt : 0;
        return nowUtcMs - claimedAt >= ALERT_OUTBOX_CLAIM_LEASE_MS;
      },
      (cur) => ({
        ...cur,
        payload: { ...(cur.payload ?? {}), retryClaimedAt: nowUtcMs },
        updatedAt: nowUtcMs,
      }),
    );
    if (!claimed.updated || !claimed.doc) return;

    retriedCount += 1;
    const whRes = await dispatchToChannels(db, storedPayload);
    const claimedPl = (claimed.doc.payload ?? {}) as Record<string, unknown>;
    const claimedAttempts = typeof claimedPl.attempts === "number" && Number.isSafeInteger(claimedPl.attempts) && claimedPl.attempts >= 0 ? claimedPl.attempts : 0;
    const nextAttempts = claimedAttempts + 1;

    if (whRes.sent) {
      const sentUpd = await db.atomicUpdate<NotificationDoc>(
        COLLECTIONS.NOTIFICATIONS,
        doc._id,
        () => true,
        (cur) => ({
          ...cur,
          status: "sent",
          payload: { ...(cur.payload ?? {}), sentAt: nowUtcMs, channel: whRes.channel ?? "primary", attempts: nextAttempts, lastAttemptAt: nowUtcMs, nextRetryAt: 0, retryClaimedAt: 0, lastError: null },
          updatedAt: nowUtcMs,
        }),
      );
      if (!sentUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "alertExit.outboxSentMissed", docId: doc._id, dedupKey }));
      await resolveDlqIfOpen(db, effectiveDlqId, nowUtcMs, `alert webhook delivered via ${whRes.channel ?? "primary"}`);
      deliveredCount += 1;
    } else {
      const reason = whRes.reason ?? (whRes.active ? "WEBHOOK_SEND_FAILED" : "WEBHOOK_NOT_CONFIGURED");
      const nextRetry = nowUtcMs + computeAlertBackoffMs(nextAttempts);
      const retryUpd = await db.atomicUpdate<NotificationDoc>(
        COLLECTIONS.NOTIFICATIONS,
        doc._id,
        () => true,
        (cur) => ({
          ...cur,
          status: "queued",
          payload: { ...(cur.payload ?? {}), attempts: nextAttempts, lastAttemptAt: nowUtcMs, nextRetryAt: nextRetry, retryClaimedAt: 0, lastError: reason },
          updatedAt: nowUtcMs,
        }),
      );
      if (!retryUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "alertExit.outboxRetryMissed", docId: doc._id, dedupKey }));
      if (whRes.active) {
        await recordDeadLetter(db, {
          id: effectiveDlqId,
          service: "alert_webhook",
          operation: storedPayload.kind,
          targetId: dedupKey,
          errorMessage: reason,
          payload: { dedupKey, kind: storedPayload.kind, attempts: nextAttempts },
          nowUtcMs,
        });
        errors.push(`${dedupKey}: ${reason}`);
      }
      stillPendingCount += 1;
    }
  });

  return { checkedCount, retriedCount, deliveredCount, stillPendingCount, expiredCount, backoffSkippedCount, errors };
}

export function isAlertOutboxDeadLetter(rec: { service: string; operation: string }): boolean {
  const svc = rec.service.trim();
  const op = rec.operation.trim();
  if (svc === "alert_webhook" || svc === "admin_alert" || op === "alertOutbox") return true;
  return LEGACY_OUTBOX_CONFIG_PREFIXES.some((prefix) => op.startsWith(prefix));
}

export async function replayOrClearAlertOutboxDeadLetter(
  db: DbAdapter,
  p: {
    dlqId: string;
    operation: string;
    targetId?: string;
    payload?: Record<string, unknown>;
    resolvedBy: string;
    note?: string;
    nowUtcMs: number;
  },
): Promise<DeadLetterResolveOutcome> {
  const now = p.nowUtcMs;
  const dedupKey = trimmedStr(p.payload?.dedupKey) || trimmedStr(p.targetId) || trimmedStr(p.operation);
  const candidateKeys = new Set<string>([dedupKey, trimmedStr(p.targetId), trimmedStr(p.operation)].filter(Boolean));
  const [pendingCfgDocs, queuedNotifDocs] = await Promise.all([
    db.findWhere<SystemConfigDoc>(COLLECTIONS.CONFIG, {}, (doc) => {
      if (!isOutboxConfigDoc(doc)) return false;
      const docDlqId = trimmedStr(readConfigValue<unknown>(doc, "dlqId", ""));
      const docDedup = trimmedStr(readConfigValue<unknown>(doc, "dedupKey", ""));
      return docDlqId === p.dlqId || candidateKeys.has(doc._id) || (Boolean(docDedup) && candidateKeys.has(docDedup));
    }),
    db.findWhere<NotificationDoc>(
      COLLECTIONS.NOTIFICATIONS,
      { channel: "system_alert", scene: ALERT_OUTBOX_SCENE, status: "queued" },
      (doc) => {
        const pl = (doc.payload ?? {}) as Record<string, unknown>;
        const docDlqId = trimmedStr(pl.dlqId);
        const docDedup = trimmedStr(pl.dedupKey);
        return (
          docDlqId === p.dlqId
          || (Boolean(dedupKey) && doc._id === alertOutboxDocId(dedupKey))
          || (Boolean(docDedup) && candidateKeys.has(docDedup))
        );
      },
      { limit: 50 },
    ),
  ]);

  if (pendingCfgDocs.length === 0 && queuedNotifDocs.length === 0) {
    return { mode: "verified_terminal", detail: "告警发件箱无待重试记录，已核验终态" };
  }

  const channels = await resolveAlertWebhookChannels(db);
  let replayedCount = 0;
  let clearedCount = 0;

  for (const doc of pendingCfgDocs) {
    const storedPayload = parseStoredAlertWebhookPayload(readConfigValue<unknown>(doc, "payload", null));
    const prevAttemptsRaw = readConfigValue<unknown>(doc, "attempts", 0);
    const prevAttempts = typeof prevAttemptsRaw === "number" && Number.isSafeInteger(prevAttemptsRaw) && prevAttemptsRaw >= 0 ? prevAttemptsRaw : 0;
    if (channels.hasActiveChannel && storedPayload) {
      const delivery = await dispatchToChannels(db, storedPayload);
      if (!delivery.sent) {
        const reason = delivery.reason ?? "WEBHOOK_SEND_FAILED";
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `重放告警推送失败（${doc._id}）：${reason}`, { dlqId: p.dlqId, outboxKey: doc._id, reason });
      }
      await mergeSystemConfig(
        db,
        doc._id,
        {
          sent: true,
          pending: false,
          sentAt: now,
          channel: delivery.channel ?? "primary",
          attempts: prevAttempts + 1,
          lastAttemptAt: now,
          nextRetryAt: 0,
          retryClaimedAt: 0,
          lastError: null,
          resolvedBy: p.resolvedBy,
        },
        now,
        undefined,
        "system_cron",
      );
      replayedCount += 1;
    } else {
      await mergeSystemConfig(
        db,
        doc._id,
        {
          pending: false,
          nextRetryAt: 0,
          retryClaimedAt: 0,
          clearedAt: now,
          clearedBy: p.resolvedBy,
          clearNote: p.note || "dlq_resolved",
        },
        now,
        undefined,
        "system_cron",
      );
      clearedCount += 1;
    }
  }

  for (const doc of queuedNotifDocs) {
    const pl = (doc.payload ?? {}) as Record<string, unknown>;
    const storedPayload = parseStoredAlertWebhookPayload(pl.payload);
    const prevAttempts = typeof pl.attempts === "number" && Number.isSafeInteger(pl.attempts) && pl.attempts >= 0 ? pl.attempts : 0;
    if (channels.hasActiveChannel && storedPayload) {
      const delivery = await dispatchToChannels(db, storedPayload);
      if (!delivery.sent) {
        const reason = delivery.reason ?? "WEBHOOK_SEND_FAILED";
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `重放告警推送失败（${doc._id}）：${reason}`, { dlqId: p.dlqId, outboxId: doc._id, reason });
      }
      const upd = await db.atomicUpdate<NotificationDoc>(
        COLLECTIONS.NOTIFICATIONS,
        doc._id,
        () => true,
        (cur) => ({
          ...cur,
          status: "sent",
          payload: {
            ...(cur.payload ?? {}),
            pending: false,
            sentAt: now,
            channel: delivery.channel ?? "primary",
            attempts: prevAttempts + 1,
            lastAttemptAt: now,
            nextRetryAt: 0,
            retryClaimedAt: 0,
            lastError: null,
            resolvedBy: p.resolvedBy,
          },
          updatedAt: now,
        }),
      );
      if (!upd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "alertExit.dlqReplayNotifMissed", docId: doc._id }));
      replayedCount += 1;
    } else {
      const upd = await db.atomicUpdate<NotificationDoc>(
        COLLECTIONS.NOTIFICATIONS,
        doc._id,
        () => true,
        (cur) => ({
          ...cur,
          status: "sent",
          payload: {
            ...(cur.payload ?? {}),
            pending: false,
            nextRetryAt: 0,
            retryClaimedAt: 0,
            clearedAt: now,
            clearedBy: p.resolvedBy,
            clearNote: p.note || "dlq_resolved",
          },
          updatedAt: now,
        }),
      );
      if (!upd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "alertExit.dlqClearNotifMissed", docId: doc._id }));
      clearedCount += 1;
    }
  }

  return replayedCount > 0
    ? { mode: "replayed", detail: `已重放告警推送 ${replayedCount} 条${clearedCount > 0 ? `并清理待发记录 ${clearedCount} 条` : ""}` }
    : { mode: "cleared_outbox", detail: `已清理 alertOutbox 待发记录 ${clearedCount} 条` };
}

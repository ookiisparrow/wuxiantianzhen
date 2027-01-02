import { AppError, COLLECTIONS, ERROR_CODES, HOUR_MS, asNotificationId, asPhotoReviewId, asTicketId, type NotificationDoc, type PhotoReviewDoc, type TicketDoc } from "@wxtz/shared";
import type { NotificationPort } from "../ports/index.ts";
import { atomicPatchStateDoc, type DbAdapter, type DbReadWrite } from "./db.ts";
import { consumeOutboundBlastBudget, runWithOutboundBlastChecked } from "./config.ts";
import { isQcReviewAlertTicketId, reopenAlertTicketDoc } from "./transition.ts";

const insertAdminNotice = (
  db: DbReadWrite, _id: string, channel: NotificationDoc["channel"], scene: string,
  status: NotificationDoc["status"], payload: Record<string, unknown>, now: number,
) => db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: asNotificationId(_id), userId: "usr_admin", channel, scene, status, payload, createdAt: now, updatedAt: now });
export async function emitAdminSystemAlert(db: DbReadWrite, p: { alertId: string; scene: string; payload: Record<string, unknown>; nowUtcMs: number }): Promise<string> {
  await insertAdminNotice(db, p.alertId, "system_alert", p.scene, "sent", p.payload, p.nowUtcMs);
  return p.alertId;
}
export type AlertTicketDoc = TicketDoc & { alertSeverity?: "warn" | "critical"; pushedAt?: number; lastAlertedAt?: number; pushClaimedAt?: number };
export interface AlertTicketParams {
  _id: string;
  userId: TicketDoc["userId"];
  role: TicketDoc["role"];
  type: TicketDoc["type"];
  relatedId: string;
  content: string;
  nowUtcMs: number;
  alertSeverity?: "warn" | "critical";
  reopenOnlyAfterMs?: number;
}

export async function ensureIdempotentAlertTicket(db: DbReadWrite, p: AlertTicketParams): Promise<boolean> {
  if (!db.isTransaction && isQcReviewAlertTicketId(p._id)) {
    throw new AppError(
      ERROR_CODES.FORBIDDEN,
      "审照告警工单必须在事务内结合 PHOTO_REVIEWS 状态写入，请使用 ensureAlertTicketForOpenReview 或事务内调用",
      { ticketId: p._id },
    );
  }
  const ticketId = asTicketId(p._id);
  const existing = await db.get<AlertTicketDoc>(COLLECTIONS.TICKETS, ticketId);
  if (!existing) {
    return (await db.insert<AlertTicketDoc>(COLLECTIONS.TICKETS, {
      _id: ticketId, userId: p.userId, role: p.role, type: p.type, relatedId: p.relatedId,
      content: p.content, photoFileIds: [], status: "open",
      ...(p.alertSeverity ? { alertSeverity: p.alertSeverity } : {}),
      version: 1, createdAt: p.nowUtcMs, updatedAt: p.nowUtcMs,
    })).inserted;
  }
  if (existing.status === "open" || existing.status === "processing") {
    const needsSeverityUpgrade = p.alertSeverity === "critical" && existing.alertSeverity !== "critical";
    const processingCriticalStale = existing.status === "processing" && p.alertSeverity === "critical" && p.nowUtcMs - existing.updatedAt >= 4 * HOUR_MS;
    if (needsSeverityUpgrade || processingCriticalStale) {
      const res = await reopenAlertTicketDoc<AlertTicketDoc>(
        db, ticketId,
        (cur) => (cur.status === "open" || cur.status === "processing") && (cur.alertSeverity !== "critical" || (cur.status === "processing" && p.nowUtcMs - cur.updatedAt >= 4 * HOUR_MS)),
        (cur) => {
          const next: AlertTicketDoc = { ...cur, status: "open", alertSeverity: "critical", content: p.content, version: cur.version + 1, updatedAt: p.nowUtcMs };
          delete next.pushedAt;
          delete next.lastAlertedAt;
          delete next.pushClaimedAt;
          return next;
        },
      );
      return res.updated;
    }
    return false;
  }
  if (existing.status === "resolved") {
    if (p.reopenOnlyAfterMs !== undefined && p.reopenOnlyAfterMs <= existing.updatedAt) return false;
    const res = await reopenAlertTicketDoc<AlertTicketDoc>(
      db, ticketId,
      (cur) => cur.status === "resolved" && (p.reopenOnlyAfterMs === undefined || p.reopenOnlyAfterMs > cur.updatedAt),
      (cur) => {
        const next: AlertTicketDoc = {
          ...cur, status: "open", content: p.content,
          ...(p.alertSeverity ? { alertSeverity: p.alertSeverity } : {}),
          version: cur.version + 1, updatedAt: p.nowUtcMs,
        };
        delete next.pushedAt;
        delete next.lastAlertedAt;
        delete next.pushClaimedAt;
        delete next.reply;
        delete next.handlerId;
        return next;
      },
    );
    return res.updated;
  }
  return false;
}
export async function ensureAlertTicketForOpenReview(
  db: DbReadWrite,
  p: AlertTicketParams & { reviewId: PhotoReviewDoc["_id"] | string; allowedStatuses?: readonly PhotoReviewDoc["status"][] },
): Promise<boolean> {
  const { reviewId: rawReviewId, allowedStatuses = ["needs_admin"], ...ticketParams } = p;
  const reviewId = asPhotoReviewId(rawReviewId);
  return db.transaction(async (tx) => {
    const rev = await tx.get<PhotoReviewDoc>(COLLECTIONS.PHOTO_REVIEWS, reviewId);
    if (!rev || !allowedStatuses.includes(rev.status)) return false;
    const createdOrReopened = await ensureIdempotentAlertTicket(tx, ticketParams);
    if (!createdOrReopened) return false;
    const fenced = await atomicPatchStateDoc(
      tx,
      COLLECTIONS.PHOTO_REVIEWS,
      reviewId,
      (cur) => cur.version === rev.version && allowedStatuses.includes(cur.status),
      () => ({}),
    );
    if (!fenced.updated) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, `审照单 ${reviewId} 状态已并发变更，中止写入告警工单`, { reviewId, ticketId: ticketParams._id });
    }
    return true;
  });
}
export async function sendDedupAdminUrgentSms(
  db: DbAdapter,
  p: {
    dedupId: string; scene: string; payload: Record<string, unknown>; phone: string;
    templateCode: string; smsParams: Record<string, string>; notifyPort: Pick<NotificationPort, "sendUrgentSms">; nowUtcMs: number;
  },
): Promise<boolean> {
  if (db.isTransaction) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "事务内禁止发送管理员紧急短信，请在事务提交后调用 sendDedupAdminUrgentSms", { dedupId: p.dedupId, scene: p.scene });
  }
  const dedupNotifId = asNotificationId(p.dedupId);
  if (!(await insertAdminNotice(db, dedupNotifId, "sms", p.scene, "queued", p.payload, p.nowUtcMs)).inserted) return false;
  try {
    const sendSms = () => p.notifyPort.sendUrgentSms({ phone: p.phone, templateCode: p.templateCode, params: p.smsParams });
    await consumeOutboundBlastBudget(db, { channel: "urgent_sms", dedupKey: p.dedupId, nowUtcMs: p.nowUtcMs });
    const res = await runWithOutboundBlastChecked("urgent_sms", sendSms);
    if (res.delivered !== false) {
      const upd = await db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, dedupNotifId, () => true, (n) => ({
        ...n, status: "sent", payload: { ...(n.payload ?? {}), messageId: res.messageId }, updatedAt: p.nowUtcMs,
      }));
      if (!upd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sendDedupAdminUrgentSms.markSentMissed", dedupId: p.dedupId }));
      return true;
    }
    await db.remove(COLLECTIONS.NOTIFICATIONS, dedupNotifId);
  } catch (err: unknown) {
    if (err instanceof AppError && err.code === ERROR_CODES.OUTBOUND_BLAST_BREAKER_OPEN) {
      console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sendDedupAdminUrgentSms.blastBreakerOpen", dedupId: p.dedupId, scene: p.scene, message: err.message }));
    } else {
      console.error(JSON.stringify({ level: "error", service: "wxtz-api", action: "sendDedupAdminUrgentSms", dedupId: p.dedupId, scene: p.scene, message: err instanceof Error ? err.message : String(err) }));
    }
    await db.remove(COLLECTIONS.NOTIFICATIONS, dedupNotifId);
  }
  return false;
}
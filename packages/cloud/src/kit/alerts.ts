import { COLLECTIONS, type NotificationDoc, type TicketDoc } from "@wxtz/shared";
import type { NotificationPort } from "../ports/index.ts";
import type { DbAdapter } from "./db.ts";

const insertAdminNotice = (
  db: DbAdapter, _id: string, channel: NotificationDoc["channel"], scene: string,
  status: NotificationDoc["status"], payload: Record<string, unknown>, now: number,
) => db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id, userId: "usr_admin", channel, scene, status, payload, createdAt: now, updatedAt: now });
export async function emitAdminSystemAlert(db: DbAdapter, p: { alertId: string; scene: string; payload: Record<string, unknown>; nowUtcMs: number }): Promise<string> {
  await insertAdminNotice(db, p.alertId, "system_alert", p.scene, "sent", p.payload, p.nowUtcMs);
  return p.alertId;
}
export type AlertTicketDoc = TicketDoc & { alertSeverity?: "warn" | "critical"; pushedAt?: number };

export async function ensureIdempotentAlertTicket(
  db: DbAdapter,
  p: { _id: string; userId: string; role: TicketDoc["role"]; type: TicketDoc["type"]; relatedId: string; content: string; nowUtcMs: number; alertSeverity?: "warn" | "critical" },
): Promise<boolean> {
  if (await db.get<AlertTicketDoc>(COLLECTIONS.TICKETS, p._id)) return false;
  return (await db.insert<AlertTicketDoc>(COLLECTIONS.TICKETS, {
    _id: p._id, userId: p.userId, role: p.role, type: p.type, relatedId: p.relatedId,
    content: p.content, photoFileIds: [], status: "open",
    ...(p.alertSeverity ? { alertSeverity: p.alertSeverity } : {}),
    version: 1, createdAt: p.nowUtcMs, updatedAt: p.nowUtcMs,
  })).inserted;
}
export async function sendDedupAdminUrgentSms(
  db: DbAdapter,
  p: {
    dedupId: string; scene: string; payload: Record<string, unknown>; phone: string;
    templateCode: string; smsParams: Record<string, string>; notifyPort: Pick<NotificationPort, "sendUrgentSms">; nowUtcMs: number;
  },
): Promise<boolean> {
  if (!(await insertAdminNotice(db, p.dedupId, "sms", p.scene, "queued", p.payload, p.nowUtcMs)).inserted) return false;
  try {
    const res = await p.notifyPort.sendUrgentSms({ phone: p.phone, templateCode: p.templateCode, params: p.smsParams });
    if (res.delivered !== false) {
      await db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, p.dedupId, () => true, (n) => ({
        ...n, status: "sent", payload: { ...(n.payload ?? {}), messageId: res.messageId }, updatedAt: p.nowUtcMs,
      }));
      return true;
    }
    await db.remove(COLLECTIONS.NOTIFICATIONS, p.dedupId);
  } catch { await db.remove(COLLECTIONS.NOTIFICATIONS, p.dedupId); }
  return false;
}
import crypto from "node:crypto";
import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, NEAR_DUE_WATCHED, UNSETTLED, WEAVER_DEPOSIT_FEN, ZERO_FEN, addFen, asNonNegativeFen, asPackageId, asProductId, asRecruitFunnelId, asRefundId, asSkuCode, asTicketId, asUserId,
  classifyGatewayError, cstMonthBounds, formatCstCompactYmd, type DispatchOfferDoc, type Fen, type LedgerEntryDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc,
  type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type TicketDoc, type TicketStatus, type UserDoc,
  type WeaverAccountDoc, type WeaverStockDoc, type YarnClaimDoc, type SkuCode, type UserId
} from "@wxtz/shared";
import { emitAdminSystemAlert, sendDedupAdminUrgentSms } from "../kit/alerts.ts";
import { indexCertifiedEnrollments, isCapacityEligibleWeaver } from "../kit/capacity.ts";
import { runBoundedSettled } from "../kit/concurrency.ts";
import { DEFAULT_SETTINGS_VALUES, evaluateLiveRecruitGate, mergeSystemConfig, readPositiveIntConfig, readTrimmedConfigString } from "../kit/config.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { matchesLegalEntityScope } from "../kit/doudian.ts";
import { ledgerKeyDepositOut, newNotificationId, newTicketId, paymentId, recruitFunnelId, restockReminderId, weaverAccountId } from "../kit/ids.ts";
import { refundWeaverDeposit } from "../kit/ledger.ts";
import { callWxInitiateRefund, raiseRefundFailedAlert, reversePackageInTx, saveRefundingWxIdIfPresent, settlePilotDepositRefundTx, sumPackageCraftFen } from "../kit/orderLifecycle.ts";
import { optionalBoundedInt, optionalFiniteNumber, optionalString, requireArray, requireEnum, requireString } from "../kit/parse.ts";
import { clearWeaverAvailableStockOnExitTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import type { NotificationPort, PaymentPort } from "../ports/index.ts";

const VALID_TICKET_TYPES: ReadonlySet<TicketDoc["type"]> = new Set(["order_issue", "after_sale", "yarn_issue", "pattern_bug", "other"]);
const TICKET_STATUSES = ["open", "processing", "resolved"] as const;
const TICKET_ROLES = ["buyer", "weaver"] as const;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TICKET_CONTENT_LEN = 5000, MAX_TICKET_PHOTOS = 20, MAX_REST_DAYS = 366, DEFAULT_LIST_LIMIT = 100, MAX_LIST_LIMIT = 500, SWEEP_CONCURRENCY = 8, MAX_CREDIT_SCORE = 10_000;
const C = COLLECTIONS, UNSETTLED_PACKAGE_STATUSES: readonly OrderPackageDoc["status"][] = UNSETTLED;
const warnLog = (action: string, extra: Record<string, unknown>) => console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action, ...extra }));
const valErr = (msg: string, details?: Record<string, unknown>) => new AppError(ERROR_CODES.VALIDATION_ERROR, msg, details);
const errMsgOf = (err: unknown) => (err instanceof Error ? err.message : String(err));
function isValidCalendarYmd(ymd: string): boolean {
  if (!YMD_RE.test(ymd)) return false;
  const [y, m, d] = ymd.split("-").map(Number) as [number, number, number];
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
const clampLimit = (limit: number | undefined, fallback = DEFAULT_LIST_LIMIT, max = MAX_LIST_LIMIT): number =>
  limit !== undefined && Number.isInteger(limit) && limit > 0 ? Math.min(limit, max) : fallback;
function parseNonNegativeTs(value: unknown, field: string): number | undefined {
  const n = optionalFiniteNumber(value, field);
  if (n !== undefined && n < 0) throw valErr(`${field} 须为非负有效时间戳`);
  return n;
}
export async function submitTicket(
  db: DbAdapter,
  params: { userId: TicketDoc["userId"]; role: "buyer" | "weaver"; type: TicketDoc["type"]; relatedId?: string; content: string; photoFileIds?: string[]; voiceFileId?: string; nowUtcMs?: number },
): Promise<TicketDoc> {
  const now = params.nowUtcMs ?? Date.now(), content = String(params.content ?? "").trim();
  if (!content) throw valErr("工单反馈内容不能为空");
  if (content.length > MAX_TICKET_CONTENT_LEN) throw valErr(`工单反馈内容不得超过 ${MAX_TICKET_CONTENT_LEN} 字`);
  const photos = Array.isArray(params.photoFileIds) ? params.photoFileIds.map((p) => String(p ?? "").trim()).filter(Boolean) : [];
  if (photos.length > MAX_TICKET_PHOTOS) throw valErr(`工单凭证图片不得超过 ${MAX_TICKET_PHOTOS} 张`);
  const voiceFileId = typeof params.voiceFileId === "string" && params.voiceFileId.trim() ? params.voiceFileId.trim() : undefined;
  const doc: TicketDoc = {
    _id: newTicketId(), userId: params.userId, role: params.role, type: VALID_TICKET_TYPES.has(params.type) ? params.type : "other",
    relatedId: params.relatedId ? String(params.relatedId).trim() : undefined, content, photoFileIds: photos,
    ...(voiceFileId ? { voiceFileId } : {}), status: "open", version: 1, createdAt: now, updatedAt: now,
  };
  await db.insert(C.TICKETS, doc);
  return doc;
}
export async function listTickets(
  db: DbAdapter, filter: { userId?: string; status?: TicketStatus; role?: "buyer" | "weaver"; includeInternalAlerts?: boolean; limit?: number } = {},
): Promise<TicketDoc[]> {
  const status = filter.status !== undefined ? requireEnum(filter.status, "status", TICKET_STATUSES) : undefined;
  const role = filter.role !== undefined ? requireEnum(filter.role, "role", TICKET_ROLES) : undefined;
  if (filter.userId !== undefined && typeof filter.userId !== "string") throw valErr("参数 userId 须为字符串");
  if (filter.includeInternalAlerts !== undefined && typeof filter.includeInternalAlerts !== "boolean") throw valErr("参数 includeInternalAlerts 须为布尔值");
  const max = clampLimit(filter.limit);
  const refine = filter.includeInternalAlerts === true ? undefined : (t: TicketDoc) => t.alertSeverity === undefined;
  const query = (q: Record<string, unknown>, limit: number) =>
    db.findWhere<TicketDoc>(C.TICKETS, q, refine, { orderBy: { field: "createdAt", direction: "desc" }, limit });
  if (status !== undefined) return query({ userId: filter.userId, status, role }, max);
  const active = await query({ userId: filter.userId, role, status: { $in: ["open", "processing"] } }, max);
  return active.length >= max ? active : [...active, ...(await query({ userId: filter.userId, role, status: "resolved" }, max - active.length))];
}
export async function replyAndResolveTicket(
  db: DbAdapter, params: { ticketId: string; handlerId: string; reply: string; nextStatus?: "processing" | "resolved"; nowUtcMs?: number },
): Promise<TicketDoc> {
  const now = params.nowUtcMs ?? Date.now(), reply = String(params.reply ?? "").trim();
  if (!reply) throw valErr("工单回复内容不能为空");
  const tkt = await db.get<TicketDoc>(C.TICKETS, asTicketId(params.ticketId));
  if (!tkt) throw new AppError(ERROR_CODES.NOT_FOUND, `工单不存在：${params.ticketId}`);
  return mustTransitionDoc(db, C.TICKETS, tkt, params.nextStatus === "processing" ? "processing" : "resolved", { reply, handlerId: params.handlerId }, now, "工单状态并发冲突");
}
export async function setWeaverOrderAcceptance(
  db: DbAdapter, params: { weaverId: string; acceptingOrders: boolean; pauseUntil?: number; restDays?: string[]; nowUtcMs?: number },
): Promise<UserDoc> {
  const now = params.nowUtcMs ?? Date.now(), pauseUntil = parseNonNegativeTs(params.pauseUntil, "pauseUntil");
  let cleanRestDays: string[] | undefined;
  if (params.restDays !== undefined) {
    const deduped = new Set<string>();
    for (const raw of requireArray(params.restDays, "restDays")) {
      const ymd = typeof raw === "string" ? raw.trim() : "";
      if (!isValidCalendarYmd(ymd)) throw valErr(`非法休息日日期格式（须为有效 YYYY-MM-DD）：${String(raw)}`);
      deduped.add(ymd);
    }
    if (deduped.size > MAX_REST_DAYS) throw valErr(`休息日设置不得超过 ${MAX_REST_DAYS} 天`);
    cleanRestDays = [...deduped];
  }
  const upd = await db.atomicUpdate<UserDoc>(
    C.USERS, asUserId(params.weaverId), (u) => u.funnelStage === "approved" && u.exitStatus !== "exiting" && u.exitStatus !== "exited",
    (u) => {
      const activePenaltyFloor = u.penaltyPauseUntil !== undefined && u.penaltyPauseUntil > now ? u.penaltyPauseUntil : undefined;
      let nextPause = u.pauseUntil;
      if (pauseUntil !== undefined) nextPause = activePenaltyFloor !== undefined ? Math.max(activePenaltyFloor, pauseUntil) : (pauseUntil > now ? pauseUntil : undefined);
      else if (Boolean(params.acceptingOrders) && activePenaltyFloor === undefined) nextPause = undefined;
      return {
        ...u, acceptingOrders: Boolean(params.acceptingOrders), pauseUntil: nextPause,
        ...(u.penaltyPauseUntil !== undefined ? { penaltyPauseUntil: u.penaltyPauseUntil } : {}), restDays: cleanRestDays ?? u.restDays, updatedAt: now,
      };
    },
  );
  if (!upd.updated || !upd.doc) throw valErr("织女尚未通过准入漏斗或处于退出状态，不可设置接单开关");
  const pausedNow = !upd.doc.acceptingOrders || (typeof upd.doc.pauseUntil === "number" && upd.doc.pauseUntil > now);
  if (pausedNow) {
    const pendingOffered = await db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { assignedWeaverId: params.weaverId, status: "offered" });
    for (const offeredPkg of pendingOffered) {
      await db.transaction(async (tx) => {
        const fresh = await tx.get<OrderPackageDoc>(C.ORDER_PACKAGES, offeredPkg._id);
        if (!fresh || fresh.status !== "offered" || fresh.assignedWeaverId !== params.weaverId) return;
        await reversePackageInTx(tx, fresh, {
          toStatus: "waiting_dispatch", revokeOffer: { expectedWeaverId: params.weaverId }, releaseStock: { weaverIdOverride: asUserId(params.weaverId) }, nowUtcMs: now,
        });
      });
    }
  }
  return upd.doc;
}
export async function adminManageWeaverStatus(
  db: DbAdapter, params: { userId: string; clearPenaltyPause?: boolean; penaltyPauseUntil?: number; creditScore?: number; acceptingOrders?: boolean; now?: number },
): Promise<UserDoc> {
  const now = params.now ?? Date.now(), userId = requireString(params.userId, "userId");
  const penaltyPauseUntil = parseNonNegativeTs(params.penaltyPauseUntil, "penaltyPauseUntil");
  const creditScore = optionalBoundedInt(params.creditScore, "creditScore", 0, MAX_CREDIT_SCORE);
  const upd = await db.atomicUpdate<UserDoc>(C.USERS, asUserId(userId), () => true, (u) => ({
    ...u,
    penaltyPauseUntil: params.clearPenaltyPause ? undefined : (penaltyPauseUntil !== undefined ? (penaltyPauseUntil > now ? penaltyPauseUntil : undefined) : u.penaltyPauseUntil),
    pauseUntil: params.clearPenaltyPause ? undefined : u.pauseUntil,
    consecutiveTimeouts: params.clearPenaltyPause ? 0 : u.consecutiveTimeouts,
    ...(creditScore !== undefined ? { creditScore } : {}),
    ...(params.acceptingOrders !== undefined ? { acceptingOrders: Boolean(params.acceptingOrders) } : {}), updatedAt: now,
  }));
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.NOT_FOUND, `织女账号不存在：${userId}`);
  return upd.doc;
}
async function assertExitPreconditions(db: DbAdapter, weaverId: string) {
  const [blocking, lockedStocks, inFlightClaims, acc, funnel, availableStocks] = await Promise.all([
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { assignedWeaverId: weaverId, status: { $in: UNSETTLED_PACKAGE_STATUSES } }),
    db.findWhere<WeaverStockDoc>(C.WEAVER_STOCK, { weaverId, reservedQty: { $gt: 0 } }),
    db.findWhere<YarnClaimDoc>(C.YARN_CLAIMS, { weaverId, status: { $in: ["reserved", "confirmed", "dispatched"] } }),
    db.get<WeaverAccountDoc>(C.WEAVER_ACCOUNTS, weaverAccountId(weaverId)),
    db.get<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, recruitFunnelId(weaverId)),
    db.findWhere<WeaverStockDoc>(C.WEAVER_STOCK, { weaverId, availableQty: { $gt: 0 }, reservedQty: 0 }),
  ]);
  if (blocking.length > 0) throw valErr("仍有在途或未满7天待结清包裹，暂不可申请退出合作", { blockingPackageIds: blocking.map((p) => p._id) });
  if (lockedStocks.length > 0) throw valErr("仍有买家已锁定的在售余货待发，请发完并结清后再申请退出");
  if (inFlightClaims.length > 0) throw valErr("仍有在途周度领线单未完结，请先确认收货或取消后再申请退出");
  if (acc && acc.payableBalanceFen > 0) throw valErr("仍有待汇出的已计提工价余额，请等待批次打款完成后再申请退出");
  return { acc, funnel, availableStocks };
}
async function refundLegacyPilotDeposit(
  db: DbAdapter, weaverId: string, fId: string, funnel: RecruitFunnelDoc | null, paymentPort: Pick<PaymentPort, "initiateRefund"> | undefined, now: number,
): Promise<{ refundedFen: Fen; wxRefundId?: string; refundId?: string; refundStatus?: RefundDoc["status"] }> {
  const acc = await db.get<WeaverAccountDoc>(C.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  if (!acc || acc.depositFen <= 0) return { refundedFen: ZERO_FEN };
  let depPay = funnel?.depositRefId ? await db.get<PaymentDoc>(C.PAYMENTS, paymentId(funnel.depositRefId)) : null;
  if (!depPay || (depPay.status !== "paid" && depPay.status !== "closed")) {
    const allDeps = await db.findWhere<PaymentDoc>(C.PAYMENTS, { buyerUserId: weaverId }, (p) => p.orderId.startsWith("DEP_") && (p.status === "paid" || p.status === "closed"));
    depPay = allDeps.sort((a, b) => (b.paidAt ?? 0) - (a.paidAt ?? 0))[0] ?? null;
  }
  let wxRefundId: string | undefined, depRes: { posted: boolean; alreadyExists: boolean };
  if (depPay) {
    if (depPay.status === "paid" && paymentPort) {
      const rId = asRefundId(`REF_DEP_${depPay._id}`), depReason = "历史试跑期保证金无违约原路退还", depCasErr = "保证金退款单状态并发冲突";
      let refDoc = await db.get<RefundDoc>(C.REFUNDS, rId);
      if (refDoc?.status === "succeeded") {
        return { refundedFen: ZERO_FEN, wxRefundId: refDoc.wxRefundId, refundId: rId, refundStatus: "succeeded" };
      }
      if (refDoc?.status === "failed") {
        refDoc = await mustTransitionDoc(db, C.REFUNDS, refDoc, "refunding", { operatorId: weaverId }, now, depCasErr);
      } else if (!refDoc) {
        const initRef: RefundDoc = {
          _id: rId, orderId: depPay.orderId, packageId: asPackageId(fId), channel: "mp_wechat",
          trigger: "pilot_deposit", autoApproved: true, amountFen: WEAVER_DEPOSIT_FEN,
          weaverCraftPolicy: "none", status: "refunding", operatorId: weaverId,
          reason: depReason, version: 1, createdAt: now,
        };
        const ins = await db.insert<RefundDoc>(C.REFUNDS, initRef);
        refDoc = ins.inserted ? initRef : await db.get<RefundDoc>(C.REFUNDS, rId);
        if (!refDoc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金退款单并发创建冲突");
      }
      let gw: Awaited<ReturnType<typeof callWxInitiateRefund>>;
      try {
        gw = await callWxInitiateRefund(db, paymentPort, { orderId: depPay.orderId, outRefundNo: rId, refundFen: WEAVER_DEPOSIT_FEN, totalFen: depPay.amountFen, reason: depReason, errorPrefix: "微信保证金退款网关返回异常状态", paymentDoc: depPay });
      } catch (gwErr: unknown) {
        if (classifyGatewayError(gwErr) === "failed") {
          let latestRef = (await db.get<RefundDoc>(C.REFUNDS, rId)) ?? refDoc!;
          if (latestRef.status === "refunding") { const tr = await transitionDoc(db, C.REFUNDS, latestRef, "failed", { completedAt: now }, now); if (tr.moved && tr.doc) latestRef = tr.doc; }
          await raiseRefundFailedAlert(db, latestRef, errMsgOf(gwErr), now);
        }
        throw gwErr;
      }
      wxRefundId = gw.wxRefundId;
      if (gw.status !== "SUCCESS") {
        await saveRefundingWxIdIfPresent(db, refDoc, wxRefundId);
        return { refundedFen: ZERO_FEN, wxRefundId, refundId: rId, refundStatus: "refunding" };
      }
      depRes = await db.transaction(async (tx) => {
        const res = await settlePilotDepositRefundTx(tx, { weaverId, depPayId: depPay!._id, funnelId: fId, now });
        const curRef = await tx.get<RefundDoc>(C.REFUNDS, rId);
        if (curRef && curRef.status === "refunding") {
          await mustTransitionDoc(tx, C.REFUNDS, curRef, "succeeded", { wxRefundId, completedAt: now }, now, depCasErr);
        }
        return res;
      });
      return { refundedFen: depRes.posted ? WEAVER_DEPOSIT_FEN : ZERO_FEN, wxRefundId, refundId: rId, refundStatus: "succeeded" };
    }
    depRes = await db.transaction((tx) => settlePilotDepositRefundTx(tx, { weaverId, depPayId: depPay!._id, funnelId: fId, now }));
  } else {
    const priorOuts = await db.findWhere<LedgerEntryDoc>(C.LEDGER_ENTRIES, { bizId: weaverId, eventType: "deposit_out" }, (e) => e.payeeId === weaverId);
    const baseCycle = priorOuts.length + 1;
    let lastRes: { posted: boolean; alreadyExists: boolean } | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const entryId = ledgerKeyDepositOut(weaverId, baseCycle + attempt);
      const res = await db.transaction(async (tx) => {
        const [liveAcc, liveFunnel] = await Promise.all([
          tx.get<WeaverAccountDoc>(C.WEAVER_ACCOUNTS, weaverAccountId(weaverId)),
          tx.get<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, asRecruitFunnelId(fId)),
        ]);
        if (!liveAcc || liveAcc.depositFen <= 0) return { posted: false, alreadyExists: priorOuts.length > 0 || attempt > 0, retry: false };
        const r = await refundWeaverDeposit(tx, weaverId, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, now, entryId);
        if (r.alreadyExists) return { ...r, retry: true };
        if (r.posted && liveFunnel) {
          const fUpd = await atomicPatchStateDoc(tx, C.RECRUIT_FUNNEL, asRecruitFunnelId(fId), () => true, (f) => ({ depositStatus: "refunded" as const, version: f.version + 1, updatedAt: now }));
          if (!fUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "漏斗保证金状态并发变更，请重试");
        }
        return { ...r, retry: false };
      });
      if (!res.retry) { lastRes = { posted: res.posted, alreadyExists: res.alreadyExists }; break; }
    }
    if (!lastRes) throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金退还账本序号并发冲突，请重试");
    depRes = lastRes;
  }
  return { refundedFen: depRes.posted ? WEAVER_DEPOSIT_FEN : ZERO_FEN, wxRefundId };
}
const WEAVER_EXIT_LOCK_TTL_MS = 5 * MINUTE_MS;
type ExitingUserDoc = UserDoc & { exitingAt?: number; exitLeaseHolderId?: string };
const isExitingLeaseExpired = (u: ExitingUserDoc, nowMs: number): boolean => {
  if (u.exitStatus !== "exiting") return false;
  const anchor = typeof u.exitingAt === "number" && Number.isFinite(u.exitingAt) && u.exitingAt > 0
    ? u.exitingAt
    : (typeof u.updatedAt === "number" && Number.isFinite(u.updatedAt) ? u.updatedAt : 0);
  return nowMs - anchor >= WEAVER_EXIT_LOCK_TTL_MS;
};
export async function requestWeaverExit(
  db: DbAdapter, params: { weaverId: string; paymentPort?: Pick<PaymentPort, "initiateRefund">; nowUtcMs?: number },
): Promise<{ refundedFen: Fen; wxRefundId?: string }> {
  const now = params.nowUtcMs ?? Date.now(), weaverId = asUserId(params.weaverId), fId = recruitFunnelId(weaverId);
  const user = await db.get<UserDoc>(C.USERS, weaverId);
  if (!user) throw new AppError(ERROR_CODES.NOT_FOUND, "织女账号不存在");
  let funnel = await db.get<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, fId);
  if (user.exitStatus !== "exited") {
    await assertExitPreconditions(db, weaverId);
    let prevExitStatus: UserDoc["exitStatus"] = user.exitStatus, prevAcceptingOrders = user.acceptingOrders;
    const leaseHolderId = crypto.randomBytes(6).toString("hex");
    const phase1 = await db.atomicUpdate<ExitingUserDoc>(
      C.USERS, weaverId,
      (u) => u.exitStatus !== "exited" && (u.exitStatus !== "exiting" || isExitingLeaseExpired(u, now)),
      (u) => {
        prevExitStatus = u.exitStatus;
        prevAcceptingOrders = u.acceptingOrders;
        return { ...u, acceptingOrders: false, exitStatus: "exiting", exitingAt: now, exitLeaseHolderId: leaseHolderId, updatedAt: now };
      },
    );
    if (!phase1.updated) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退团申请正在处理中或状态已并发变更，请刷新后重试");
    }
    try {
      const verified = await assertExitPreconditions(db, weaverId);
      funnel = verified.funnel;
      await db.transaction(async (tx) => {
        const [liveUser, liveAcc, liveFunnel] = await Promise.all([
          tx.get<ExitingUserDoc>(C.USERS, weaverId),
          tx.get<WeaverAccountDoc>(C.WEAVER_ACCOUNTS, weaverAccountId(weaverId)),
          tx.get<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, fId),
        ]);
        if (!liveUser) throw new AppError(ERROR_CODES.NOT_FOUND, "织女账号不存在");
        if (liveUser.exitStatus !== "exiting" || liveUser.exitLeaseHolderId !== leaseHolderId) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "退团申请租约已被其他请求接管，请刷新后重试");
        }
        if (liveAcc && liveAcc.payableBalanceFen > 0) throw valErr("仍有待汇出的已计提工价余额，请等待批次打款完成后再申请退出");
        await clearWeaverAvailableStockOnExitTx(tx, verified.availableStocks.map((st) => st._id), now);
        const userExitUpd = await tx.atomicUpdate<ExitingUserDoc>(C.USERS, weaverId, (u) => u.exitStatus === "exiting" && u.exitLeaseHolderId === leaseHolderId, (u) => ({
          ...u, acceptingOrders: false, funnelStage: "none", exitStatus: "exited", exitingAt: undefined, exitLeaseHolderId: undefined,
          ...(u.pool === "live" ? { doudianAddrSyncState: "retired" as const } : {}), updatedAt: now,
        }));
        if (!userExitUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "退团申请租约已被其他请求接管，请刷新后重试");
        if (liveFunnel) {
          const funnelExitUpd = await atomicPatchStateDoc(tx, C.RECRUIT_FUNNEL, fId, () => true, (f) => ({ exitedAt: f.exitedAt ?? now, depositStatus: f.depositStatus ?? "abolished", version: f.version + 1, updatedAt: now }));
          if (!funnelExitUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "漏斗退出状态并发变更，请重试");
        }
      });
    } catch (err) {
      if (phase1.updated) {
        const rb = await db.atomicUpdate<ExitingUserDoc>(
          C.USERS, weaverId,
          (u) => u.exitStatus === "exiting" && u.exitLeaseHolderId === leaseHolderId,
          (u) => ({
            ...u,
            acceptingOrders: prevExitStatus === "exiting" ? false : prevAcceptingOrders,
            exitStatus: prevExitStatus === "exiting" ? "active" : prevExitStatus,
            exitingAt: undefined,
            exitLeaseHolderId: undefined,
            updatedAt: now,
          }),
        );
        if (!rb.updated) warnLog("requestWeaverExit.rollbackMissed", { weaverId });
      }
      throw err;
    }
  }
  return refundLegacyPilotDeposit(db, weaverId, fId, funnel, params.paymentPort, now);
}
export async function subscribeProductRestockReminder(db: DbAdapter, params: { userId: UserId; productId: string; nowUtcMs?: number }): Promise<NotificationDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const prod = await db.get<ProductDoc>(C.PRODUCTS, asProductId(params.productId));
  if (!prod) throw new AppError(ERROR_CODES.NOT_FOUND, `商品不存在：${params.productId}`);
  const id = restockReminderId(params.userId, prod.skuCode);
  const existing = await db.get<NotificationDoc>(C.NOTIFICATIONS, id);
  const doc: NotificationDoc = { _id: id, userId: params.userId, channel: "restock_watch", scene: "restock_reminder", skuCode: prod.skuCode, status: "watching", payload: { productId: prod._id, title: prod.title }, createdAt: existing?.createdAt ?? now, updatedAt: now };
  await db.put(C.NOTIFICATIONS, doc);
  return doc;
}
export async function sweepRestockWatchNotifications(
  db: DbAdapter, params: { skuCode?: string; notifyPort?: Pick<NotificationPort, "sendMiniProgramSubscribe">; templateId?: string; limit?: number; now?: number } = {},
): Promise<{ checkedCount: number; notifiedCount: number; skippedNoCapacityCount: number; failedCount: number }> {
  const now = params.now ?? Date.now(), cleanSku = optionalString(params.skuCode, "skuCode"), maxWatches = clampLimit(params.limit);
  const [stocks, activeWeavers] = await Promise.all([
    db.findWhere<WeaverStockDoc>(C.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
    db.findWhere<UserDoc>(C.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }),
  ]);
  const readyStockSkus = new Set(stocks.map((s) => s.skuCode));
  const eligibleWeaverIds = new Set<string>(activeWeavers.filter((w) => isCapacityEligibleWeaver(w, now) && !(w.pauseUntil !== undefined && w.pauseUntil > now) && w.creditScore >= 60 && w.dailyCapacityMin > 0).map((w) => w._id));
  const emptyWatch = { checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 0 };
  let watches: NotificationDoc[], styleMap: Map<string, StyleDoc>, certifiedBySku: Map<string, Set<string>>;
  if (cleanSku) {
    watches = await db.findWhere<NotificationDoc>(C.NOTIFICATIONS, { channel: "restock_watch", status: "watching", skuCode: cleanSku }, undefined, { orderBy: { field: "updatedAt", direction: "asc" }, limit: maxWatches });
    if (watches.length === 0) return emptyWatch;
    styleMap = await getManyByIds<StyleDoc>(db, C.STYLES, [asSkuCode(cleanSku)]);
    certifiedBySku = styleMap.get(cleanSku)?.requiresEnrollment && eligibleWeaverIds.size > 0
      ? indexCertifiedEnrollments((await db.findWhere<StyleEnrollmentDoc>(C.STYLE_ENROLLMENTS, { skuCode: cleanSku, status: "certified" })).filter((e) => eligibleWeaverIds.has(e.weaverId))).bySku
      : new Map();
  } else {
    const activeStyles = await db.findWhere<StyleDoc>(C.STYLES, { status: "active" });
    styleMap = new Map(activeStyles.map((s) => [s._id, s]));
    const enrollmentSkus = activeStyles.filter((s) => s.requiresEnrollment).map((s) => s._id);
    certifiedBySku = enrollmentSkus.length > 0 && eligibleWeaverIds.size > 0
      ? indexCertifiedEnrollments((await findWhereChunked<StyleEnrollmentDoc>(db, C.STYLE_ENROLLMENTS, "skuCode", enrollmentSkus, { status: "certified" })).filter((e) => eligibleWeaverIds.has(e.weaverId))).bySku
      : new Map();
    const availableSkuSet = new Set<SkuCode>(readyStockSkus);
    for (const style of activeStyles) if (style.requiresEnrollment ? certifiedBySku.has(style._id) : eligibleWeaverIds.size > 0) availableSkuSet.add(style._id);
    if (availableSkuSet.size === 0) return emptyWatch;
    watches = (await findWhereChunked<NotificationDoc>(db, C.NOTIFICATIONS, "skuCode", [...availableSkuSet], { channel: "restock_watch", status: "watching" }))
      .sort((a, b) => (a.updatedAt ?? a.createdAt) - (b.updatedAt ?? b.createdAt) || a.createdAt - b.createdAt || a._id.localeCompare(b._id)).slice(0, maxWatches);
    if (watches.length === 0) return emptyWatch;
  }
  const buyerMap = await getManyByIds<UserDoc>(db, C.USERS, watches.map((w) => asUserId(w.userId)));
  const isSkuAvailable = (sku: SkuCode | undefined): boolean => {
    if (!sku) return false;
    if (readyStockSkus.has(sku)) return true;
    const style = styleMap.get(sku);
    return Boolean(style && style.status === "active" && (style.requiresEnrollment ? certifiedBySku.has(sku) : eligibleWeaverIds.size > 0));
  };
  let notifiedCount = 0, skippedNoCapacityCount = 0, failedCount = 0;
  await runBoundedSettled(watches, SWEEP_CONCURRENCY, async (watch) => {
    if (!isSkuAvailable(watch.skuCode)) { skippedNoCapacityCount++; return; }
    if (!(await db.atomicUpdate<NotificationDoc>(C.NOTIFICATIONS, watch._id, (cur) => cur.status === "watching", (cur) => ({ ...cur, status: "notified", updatedAt: now }))).updated) return;
    if (params.notifyPort) {
      const buyer = buyerMap.get(watch.userId);
      let delivered = false;
      if (buyer?.buyerOpenid) {
        try {
          delivered = Boolean((await params.notifyPort.sendMiniProgramSubscribe({
            app: "mp-buyer", openid: buyer.buyerOpenid, templateId: params.templateId ?? "TPL_RESTOCK_READY", page: "/pages/mall/index",
            data: { thing1: { value: String(watch.payload?.title ?? watch.skuCode ?? "手工挂件").slice(0, 20) }, thing2: { value: "已补货，可前往下单" } },
          })).delivered);
        } catch (err: unknown) {
          console.warn("[cloud:governance] restock subscribe send failed:", watch._id, errMsgOf(err));
          delivered = false;
        }
      }
      if (!delivered) {
        failedCount++;
        const revertUpd = await db.atomicUpdate<NotificationDoc>(C.NOTIFICATIONS, watch._id, (cur) => cur.status === "notified" && cur.updatedAt === now, (cur) => ({ ...cur, status: "watching", updatedAt: now }));
        if (!revertUpd.updated) warnLog("sweepRestockWatch.revertMissed", { watchId: watch._id });
        return;
      }
    }
    notifiedCount++;
  });
  return { checkedCount: watches.length, notifiedCount, skippedNoCapacityCount, failedCount };
}
export async function sweepOfferPreExpirySmsReminders(
  db: DbAdapter, notifyPort: NotificationPort, nowUtcMs: number = Date.now(), opts?: { requireExistingPackage?: boolean },
): Promise<{ smsSentCount: number; failedCount: number; skippedCount: number; logInsertFailedCount: number }> {
  const expiringSoon = await db.findWhere<DispatchOfferDoc>(C.DISPATCH_OFFERS, { status: "pending", expireAt: { $gt: nowUtcMs, $lte: nowUtcMs + 10 * MINUTE_MS } }, (o) => !o.smsReminderSentAt);
  if (expiringSoon.length === 0) return { smsSentCount: 0, failedCount: 0, skippedCount: 0, logInsertFailedCount: 0 };
  const [weaverMap, pkgMap] = await Promise.all([
    getManyByIds<UserDoc>(db, C.USERS, expiringSoon.map((o) => o.weaverId)),
    getManyByIds<OrderPackageDoc>(db, C.ORDER_PACKAGES, expiringSoon.map((o) => o.packageId)),
  ]);
  let smsSentCount = 0, failedCount = 0, skippedCount = 0, logInsertFailedCount = 0;
  const summary = await runBoundedSettled(expiringSoon, SWEEP_CONCURRENCY, async (off) => {
    const pkg = pkgMap.get(off.packageId);
    if ((opts?.requireExistingPackage && !pkg) || (pkg && (pkg.status !== "offered" || pkg.assignedWeaverId !== off.weaverId))) { skippedCount++; return; }
    const weaver = weaverMap.get(off.weaverId);
    if (!weaver?.phone) { skippedCount++; return; }
    const claimed = await atomicPatchStateDoc(db, C.DISPATCH_OFFERS, off._id, (cur) => cur.status === "pending" && !cur.smsReminderSentAt, (cur) => ({ smsReminderSentAt: nowUtcMs, version: cur.version + 1 }));
    if (!claimed.updated || !claimed.doc) { skippedCount++; return; }
    const minutesLeft = String(Math.max(1, Math.ceil((off.expireAt - nowUtcMs) / MINUTE_MS)));
    let smsRes: { messageId: string; delivered?: boolean; skippedReason?: string } | null = null;
    try { smsRes = await notifyPort.sendUrgentSms({ phone: weaver.phone, templateCode: "SMS_OFFER_EXPIRING_10M", params: { packageId: off.packageId, minutesLeft } }); }
    catch (err: unknown) {
      console.warn("[cloud:governance] sendUrgentSms failed:", off._id, errMsgOf(err));
      smsRes = null;
    }
    if (!smsRes || smsRes.delivered === false) {
      failedCount++;
      const clearUpd = await atomicPatchStateDoc(db, C.DISPATCH_OFFERS, off._id, (cur) => cur.version === claimed.doc!.version && cur.smsReminderSentAt === nowUtcMs, (cur) => ({ smsReminderSentAt: undefined, version: cur.version + 1 }));
      if (!clearUpd.updated) warnLog("sweepOfferSms.revertMissed", { offerId: off._id });
      return;
    }
    smsSentCount++;
    try {
      await db.insert<NotificationDoc>(C.NOTIFICATIONS, { _id: newNotificationId(), userId: off.weaverId, channel: "sms", scene: "offer_10m_reminder", status: "sent", payload: { offerId: off._id, packageId: off.packageId, minutesLeft, messageId: smsRes.messageId }, createdAt: nowUtcMs, updatedAt: nowUtcMs });
    } catch { logInsertFailedCount++; }
  });
  return { smsSentCount, failedCount: failedCount + summary.rejected.length + summary.timedOutCount, skippedCount, logInsertFailedCount };
}
export async function computeCurrentMonthSalesFen(db: DbAdapter, nowUtcMs: number = Date.now(), legalEntityId?: string): Promise<Fen> {
  const { startUtcMs, endUtcMs } = cstMonthBounds(nowUtcMs), scopeEntity = legalEntityId?.trim() || undefined;
  const [paidByPaidAt, paidByCreatedAt] = await Promise.all([
    db.findWhere<OrderDoc>(
      C.ORDERS, { status: { $in: ["paid", "fulfilled", "refunding"] }, paidAt: { $gte: startUtcMs, $lt: endUtcMs } },
      (o) => typeof o.paidAt === "number" && o.paidAt >= startUtcMs && o.paidAt < endUtcMs && matchesLegalEntityScope(o.legalEntityId, scopeEntity),
    ),
    db.findWhere<OrderDoc>(
      C.ORDERS, { status: { $in: ["paid", "fulfilled", "refunding"] }, createdAt: { $gte: startUtcMs, $lt: endUtcMs } },
      (o) => o.paidAt === undefined && o.createdAt >= startUtcMs && o.createdAt < endUtcMs && matchesLegalEntityScope(o.legalEntityId, scopeEntity),
    ),
  ]);
  const dedup = new Map<string, OrderDoc>();
  for (const ord of paidByPaidAt) dedup.set(ord._id, ord);
  for (const ord of paidByCreatedAt) dedup.set(ord._id, ord);
  let total = ZERO_FEN;
  for (const ord of dedup.values()) total = addFen(total, ord.totalPaidFen);
  return total;
}
export async function runDailyDueAndStockAlerts(
  db: DbAdapter, nowUtcMs: number = Date.now(), opts?: { legalEntityId?: string; notifyPort?: Pick<NotificationPort, "sendUrgentSms">; alertPhone?: string },
): Promise<{
  nearDuePackageIds: string[]; staleStockDocIds: string[]; currentMonthSalesFen: Fen; legalEntityId?: string;
  taxAlertThresholdFen: Fen; solePropMonthlyCeilingFen: Fen; taxAlertTriggered: boolean; alertNotificationId?: string; taxAlertSmsSent?: boolean;
}> {
  const [nearDuePkgs, finCfg, dispCfg] = await Promise.all([
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: { $in: NEAR_DUE_WATCHED }, dueAt: { $lte: nowUtcMs + 48 * HOUR_MS } }),
    db.get<SystemConfigDoc>(C.CONFIG, "finance"),
    db.get<SystemConfigDoc>(C.CONFIG, "dispatch"),
  ]);
  const staleStocks = await db.findWhere<WeaverStockDoc>(C.WEAVER_STOCK, { availableQty: { $gt: 0 }, oldestCreatedAt: { $lte: nowUtcMs - readPositiveIntConfig(dispCfg, "stockClearDays", 7) * DAY_MS } });
  const activeEntityId = readTrimmedConfigString(finCfg, "legalEntityId") ?? (opts?.legalEntityId?.trim() || undefined);
  const currentMonthSalesFen = await computeCurrentMonthSalesFen(db, nowUtcMs, activeEntityId);
  const taxAlertThresholdFen = asNonNegativeFen(readPositiveIntConfig(finCfg, "monthlyRevenueTaxAlertFen", 8_000_000));
  const solePropMonthlyCeilingFen = asNonNegativeFen(readPositiveIntConfig(finCfg, "solePropMonthlyCeilingFen", 10_000_000));
  const rawTaxBrakeFen = typeof finCfg?.value?.taxBrakeFen === "number" ? finCfg.value.taxBrakeFen : undefined;
  const isLtdDefaultTaxExempt = activeEntityId === "ltd" && (rawTaxBrakeFen === undefined || rawTaxBrakeFen === DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen);
  const taxAlertTriggered = !isLtdDefaultTaxExempt && currentMonthSalesFen >= taxAlertThresholdFen;
  const nearDuePackageIds = nearDuePkgs.map((p) => p._id), staleStockDocIds = staleStocks.map((s) => s._id), ymd = formatCstCompactYmd(nowUtcMs);
  const alertNotificationId = taxAlertTriggered || nearDuePackageIds.length > 0 || staleStockDocIds.length > 0
    ? await emitAdminSystemAlert(db, {
        alertId: `alert_daily_${ymd}`, scene: "daily_due_and_stock_alert", nowUtcMs,
        payload: { ymd, legalEntityId: activeEntityId ?? "sole_prop", nearDueCount: nearDuePackageIds.length, nearDuePackageIds, staleStockCount: staleStockDocIds.length, staleStockDocIds, currentMonthSalesFen, taxAlertThresholdFen, solePropMonthlyCeilingFen, taxAlertTriggered },
      })
    : undefined;
  const alertPhone = opts?.alertPhone?.trim() || readTrimmedConfigString(finCfg, "taxAlertPhone") || "";
  const taxAlertSmsSent = taxAlertTriggered && (activeEntityId === undefined || activeEntityId === "sole_prop") && opts?.notifyPort && alertPhone
    ? await sendDedupAdminUrgentSms(db, {
        dedupId: `alert_tax_sms_${ymd}`, scene: "daily_tax_ceiling_alert", phone: alertPhone, templateCode: "SMS_TAX_THRESHOLD_ALERT", notifyPort: opts.notifyPort, nowUtcMs,
        payload: { ymd, currentMonthSalesFen, taxAlertThresholdFen },
        smsParams: { ymd, salesYuan: String(Math.floor((currentMonthSalesFen as number) / 100)), thresholdYuan: String(Math.floor((taxAlertThresholdFen as number) / 100)) },
      })
    : false;
  return {
    nearDuePackageIds, staleStockDocIds, currentMonthSalesFen, ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
    taxAlertThresholdFen, solePropMonthlyCeilingFen, taxAlertTriggered, ...(alertNotificationId ? { alertNotificationId } : {}), ...(taxAlertSmsSent ? { taxAlertSmsSent } : {}),
  };
}
export async function runWeeklyGovernance(db: DbAdapter, nowUtcMs: number = Date.now()): Promise<{
  activeWeaverCount: number; recent4WeekPackages: number; avgWeeklyOrdersPerWeaver: number;
  recommendOpenRecruitment: boolean; accruedPayableFen: Fen; unaccruedInFlightCraftFen: Fen; projected14dCashOutflowFen: Fen;
}> {
  const [liveGate, accounts] = await Promise.all([
    evaluateLiveRecruitGate(db, nowUtcMs),
    db.findWhere<WeaverAccountDoc>(C.WEAVER_ACCOUNTS, { payableBalanceFen: { $gt: 0 } }),
  ]);
  let unaccruedInFlightCraftFen = ZERO_FEN;
  for (const p of liveGate.inFlightPkgs) unaccruedInFlightCraftFen = addFen(unaccruedInFlightCraftFen, sumPackageCraftFen(p));
  const accruedPayableFen = accounts.reduce<Fen>((sum, acc) => addFen(sum, acc.payableBalanceFen), ZERO_FEN);
  const result = {
    activeWeaverCount: liveGate.activeWeaverCount,
    recent4WeekPackages: liveGate.recent4WeekPackages,
    avgWeeklyOrdersPerWeaver: liveGate.avgWeeklyOrdersPerWeaver,
    recommendOpenRecruitment: liveGate.recommendOpenRecruitment,
    accruedPayableFen, unaccruedInFlightCraftFen, projected14dCashOutflowFen: addFen(accruedPayableFen, unaccruedInFlightCraftFen),
  };
  await mergeSystemConfig(db, "recruitGate", { ...result, minWeeklyOrdersPerWeaver: liveGate.minWeeklyOrdersPerWeaver }, nowUtcMs, undefined, "system_cron");
  return result;
}
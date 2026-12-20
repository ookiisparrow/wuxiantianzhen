import {
  AppError, COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, NEAR_DUE_WATCHED, PACKAGE_STATUS_GROUPS, UNSETTLED, WEAVER_DEPOSIT_FEN, ZERO_FEN, addFen, asNonNegativeFen, asPackageId, asProductId, asRecruitFunnelId, asRefundId, asSkuCode, asTicketId, asUserId,
  classifyGatewayError, cstMonthBounds, formatCstCompactYmd, type DispatchOfferDoc, type Fen, type NotificationDoc, type OrderDoc, type OrderPackageDoc, type PaymentDoc,
  type ProductDoc, type RecruitFunnelDoc, type RefundDoc, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type TicketDoc, type TicketStatus, type UserDoc,
  type WeaverAccountDoc, type WeaverStockDoc, type YarnClaimDoc, type SkuCode, type UserId
} from "@wxtz/shared";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket, sendDedupAdminUrgentSms } from "../kit/alerts.ts";
import { indexCertifiedEnrollments, isCapacityEligibleWeaver } from "../kit/capacity.ts";
import { runBoundedSettled } from "../kit/concurrency.ts";
import { DEFAULT_SETTINGS_VALUES, mergeSystemConfig, readConfigValue, readPositiveIntConfig, readTrimmedConfigString } from "../kit/config.ts";
import { atomicPatchStateDoc, findWhereChunked, getManyByIds, type DbAdapter, type DbReadWrite } from "../kit/db.ts";
import { matchesLegalEntityScope } from "../kit/doudian.ts";
import { newNotificationId, newTicketId, paymentId, recruitFunnelId, restockReminderId, weaverAccountId, weaverStockId } from "../kit/ids.ts";
import { refundWeaverDeposit } from "../kit/ledger.ts";
import { cancelPendingDispatchOfferTx, sumPackageCraftFen } from "../kit/orderLifecycle.ts";
import { optionalBoundedInt, optionalFiniteNumber, optionalString, requireArray, requireEnum, requireString } from "../kit/parse.ts";
import { releaseReservationsByDocIdsTx } from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";
import type { NotificationPort, PaymentPort } from "../ports/index.ts";

const VALID_TICKET_TYPES: ReadonlySet<TicketDoc["type"]> = new Set(["order_issue", "after_sale", "yarn_issue", "pattern_bug", "other"]);
const TICKET_STATUSES = ["open", "processing", "resolved"] as const;
const TICKET_ROLES = ["buyer", "weaver"] as const;
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TICKET_CONTENT_LEN = 5000, MAX_TICKET_PHOTOS = 20, MAX_REST_DAYS = 366, DEFAULT_LIST_LIMIT = 100, MAX_LIST_LIMIT = 500, SWEEP_CONCURRENCY = 8, MAX_CREDIT_SCORE = 10_000;
const UNSETTLED_PACKAGE_STATUSES: readonly OrderPackageDoc["status"][] = UNSETTLED;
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
  if (n !== undefined && n < 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${field} 须为非负有效时间戳`);
  return n;
}
export async function submitTicket(
  db: DbAdapter,
  params: { userId: TicketDoc["userId"]; role: "buyer" | "weaver"; type: TicketDoc["type"]; relatedId?: string; content: string; photoFileIds?: string[]; voiceFileId?: string; nowUtcMs?: number },
): Promise<TicketDoc> {
  const now = params.nowUtcMs ?? Date.now(), content = String(params.content ?? "").trim();
  if (!content) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "工单反馈内容不能为空");
  if (content.length > MAX_TICKET_CONTENT_LEN) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `工单反馈内容不得超过 ${MAX_TICKET_CONTENT_LEN} 字`);
  const photos = Array.isArray(params.photoFileIds) ? params.photoFileIds.map((p) => String(p ?? "").trim()).filter(Boolean) : [];
  if (photos.length > MAX_TICKET_PHOTOS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `工单凭证图片不得超过 ${MAX_TICKET_PHOTOS} 张`);
  const voiceFileId = typeof params.voiceFileId === "string" && params.voiceFileId.trim() ? params.voiceFileId.trim() : undefined;
  const doc: TicketDoc = {
    _id: newTicketId(), userId: params.userId, role: params.role, type: VALID_TICKET_TYPES.has(params.type) ? params.type : "other",
    relatedId: params.relatedId ? String(params.relatedId).trim() : undefined, content, photoFileIds: photos,
    ...(voiceFileId ? { voiceFileId } : {}), status: "open", version: 1, createdAt: now, updatedAt: now,
  };
  await db.insert(COLLECTIONS.TICKETS, doc);
  return doc;
}
export async function listTickets(
  db: DbAdapter, filter: { userId?: string; status?: TicketStatus; role?: "buyer" | "weaver"; limit?: number } = {},
): Promise<TicketDoc[]> {
  const status = filter.status !== undefined ? requireEnum(filter.status, "status", TICKET_STATUSES) : undefined;
  const role = filter.role !== undefined ? requireEnum(filter.role, "role", TICKET_ROLES) : undefined;
  if (filter.userId !== undefined && typeof filter.userId !== "string") throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 userId 须为字符串");
  const max = clampLimit(filter.limit);
  if (status !== undefined) {
    return db.findWhere<TicketDoc>(COLLECTIONS.TICKETS, { userId: filter.userId, status, role }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: max });
  }
  const active = await db.findWhere<TicketDoc>(
    COLLECTIONS.TICKETS, { userId: filter.userId, role, status: { $in: ["open", "processing"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: max },
  );
  if (active.length >= max) return active;
  const resolved = await db.findWhere<TicketDoc>(
    COLLECTIONS.TICKETS, { userId: filter.userId, role, status: "resolved" }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: max - active.length },
  );
  return [...active, ...resolved];
}
export async function replyAndResolveTicket(
  db: DbAdapter, params: { ticketId: string; handlerId: string; reply: string; nextStatus?: "processing" | "resolved"; nowUtcMs?: number },
): Promise<TicketDoc> {
  const now = params.nowUtcMs ?? Date.now(), reply = String(params.reply ?? "").trim();
  if (!reply) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "工单回复内容不能为空");
  const tkt = await db.get<TicketDoc>(COLLECTIONS.TICKETS, asTicketId(params.ticketId));
  if (!tkt) throw new AppError(ERROR_CODES.NOT_FOUND, `工单不存在：${params.ticketId}`);
  return mustTransitionDoc(db, COLLECTIONS.TICKETS, tkt, params.nextStatus === "processing" ? "processing" : "resolved", { reply, handlerId: params.handlerId }, now, "工单状态并发冲突");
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
      if (!isValidCalendarYmd(ymd)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法休息日日期格式（须为有效 YYYY-MM-DD）：${String(raw)}`);
      deduped.add(ymd);
    }
    if (deduped.size > MAX_REST_DAYS) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `休息日设置不得超过 ${MAX_REST_DAYS} 天`);
    cleanRestDays = [...deduped];
  }
  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS, asUserId(params.weaverId), (u) => u.funnelStage === "approved" && u.exitStatus !== "exiting" && u.exitStatus !== "exited",
    (u) => {
      const activePenaltyFloor = u.penaltyPauseUntil !== undefined && u.penaltyPauseUntil > now
        ? u.penaltyPauseUntil : (u.consecutiveTimeouts >= 3 && u.pauseUntil !== undefined && u.pauseUntil > now ? u.pauseUntil : undefined);
      let nextPause = u.pauseUntil;
      if (pauseUntil !== undefined) nextPause = activePenaltyFloor !== undefined ? Math.max(activePenaltyFloor, pauseUntil) : (pauseUntil > now ? pauseUntil : undefined);
      else if (Boolean(params.acceptingOrders) && activePenaltyFloor === undefined) nextPause = undefined;
      return {
        ...u, acceptingOrders: Boolean(params.acceptingOrders), pauseUntil: nextPause,
        ...(u.penaltyPauseUntil !== undefined ? { penaltyPauseUntil: u.penaltyPauseUntil } : {}), restDays: cleanRestDays ?? u.restDays, updatedAt: now,
      };
    },
  );
  if (!upd.updated || !upd.doc) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女尚未通过准入漏斗或处于退出状态，不可设置接单开关");
  const pausedNow = !upd.doc.acceptingOrders || (typeof upd.doc.pauseUntil === "number" && upd.doc.pauseUntil > now);
  if (pausedNow) {
    const pendingOffered = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: params.weaverId, status: "offered" });
    for (const offeredPkg of pendingOffered) {
      await db.transaction(async (tx) => {
        const fresh = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, offeredPkg._id);
        if (!fresh || fresh.status !== "offered" || fresh.assignedWeaverId !== params.weaverId) return;
        const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, fresh, "waiting_dispatch", { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined }, now);
        if (!tr.moved) return;
        if (fresh.attemptCount > 0) await cancelPendingDispatchOfferTx(tx, fresh._id, now, fresh.attemptCount);
        if (fresh.reservedStockDocId || fresh.isReadyStockReuse) {
          const stockDocIds = new Set<string>();
          if (fresh.reservedStockDocId) stockDocIds.add(fresh.reservedStockDocId);
          if (fresh.isReadyStockReuse) for (const item of fresh.itemsSnapshot) stockDocIds.add(weaverStockId(params.weaverId, item.skuCode));
          if (stockDocIds.size > 0) {
            const orderSet = new Set<string>([...fresh.orderIds, fresh._id]);
            await releaseReservationsByDocIdsTx(tx, [...stockDocIds], (rv) => orderSet.has(rv.orderId) || rv.packageId === fresh._id, now);
          }
        }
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
  const upd = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, asUserId(userId), () => true, (u) => ({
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
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: weaverId, status: { $in: UNSETTLED_PACKAGE_STATUSES } }),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { weaverId, reservedQty: { $gt: 0 } }),
    db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, { weaverId, status: { $in: ["reserved", "confirmed", "dispatched"] } }),
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId)),
    db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, recruitFunnelId(weaverId)),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { weaverId, availableQty: { $gt: 0 }, reservedQty: 0 }),
  ]);
  if (blocking.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有在途或未满7天待结清包裹，暂不可申请退出合作", { blockingPackageIds: blocking.map((p) => p._id) });
  if (lockedStocks.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有买家已锁定的在售余货待发，请发完并结清后再申请退出");
  if (inFlightClaims.length > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有在途周度领线单未完结，请先确认收货或取消后再申请退出");
  if (acc && acc.payableBalanceFen > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有待汇出的已计提工价余额，请等待批次打款完成后再申请退出");
  return { acc, funnel, availableStocks };
}
async function refundLegacyPilotDeposit(
  db: DbAdapter, weaverId: string, fId: string, funnel: RecruitFunnelDoc | null, paymentPort: Pick<PaymentPort, "initiateRefund"> | undefined, now: number,
): Promise<{ refundedFen: Fen; wxRefundId?: string; refundId?: string; refundStatus?: RefundDoc["status"] }> {
  const acc = await db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId));
  if (!acc || acc.depositFen <= 0) return { refundedFen: ZERO_FEN };
  let depPay = funnel?.depositRefId ? await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(funnel.depositRefId)) : null;
  if (!depPay || (depPay.status !== "paid" && depPay.status !== "closed")) {
    const allDeps = await db.findWhere<PaymentDoc>(COLLECTIONS.PAYMENTS, { buyerUserId: weaverId }, (p) => p.orderId.startsWith("DEP_") && (p.status === "paid" || p.status === "closed"));
    depPay = allDeps.sort((a, b) => (b.paidAt ?? 0) - (a.paidAt ?? 0))[0] ?? null;
  }
  const markFunnelRefunded = async (target: DbReadWrite): Promise<void> => {
    if (!funnel) return;
    const fUpd = await atomicPatchStateDoc(target, COLLECTIONS.RECRUIT_FUNNEL, asRecruitFunnelId(fId), () => true, (f) => ({ depositStatus: "refunded" as const, version: f.version + 1, updatedAt: now }));
    if (!fUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "refundLegacyPilotDeposit.markFunnelMissed", fId }));
  };
  let wxRefundId: string | undefined, depRes: { posted: boolean; alreadyExists: boolean };
  if (depPay) {
    if (depPay.status === "paid" && paymentPort) {
      const rId = asRefundId(`REF_DEP_${depPay._id}`);
      let refDoc = await db.get<RefundDoc>(COLLECTIONS.REFUNDS, rId);
      if (refDoc?.status === "succeeded") {
        return { refundedFen: ZERO_FEN, wxRefundId: refDoc.wxRefundId, refundId: rId, refundStatus: "succeeded" };
      }
      if (refDoc?.status === "failed") {
        refDoc = await mustTransitionDoc(db, COLLECTIONS.REFUNDS, refDoc, "refunding", { operatorId: weaverId }, now, "保证金退款单状态并发冲突");
      } else if (!refDoc) {
        const initRef: RefundDoc = {
          _id: rId, orderId: depPay.orderId, packageId: asPackageId(fId), channel: "mp_wechat",
          trigger: "pilot_deposit", autoApproved: true, amountFen: WEAVER_DEPOSIT_FEN,
          weaverCraftPolicy: "none", status: "refunding", operatorId: weaverId,
          reason: "历史试跑期保证金无违约原路退还", version: 1, createdAt: now,
        };
        const ins = await db.insert<RefundDoc>(COLLECTIONS.REFUNDS, initRef);
        refDoc = ins.inserted ? initRef : await db.get<RefundDoc>(COLLECTIONS.REFUNDS, rId);
        if (!refDoc) throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金退款单并发创建冲突");
      }
      const markDepositRefundFailed = async (reason: string) => {
        let latestRef = (await db.get<RefundDoc>(COLLECTIONS.REFUNDS, rId)) ?? refDoc!;
        if (latestRef.status === "refunding") {
          const tr = await transitionDoc(db, COLLECTIONS.REFUNDS, latestRef, "failed", { completedAt: now }, now);
          if (tr.moved && tr.doc) latestRef = tr.doc;
        }
        await ensureIdempotentAlertTicket(db, {
          _id: `tkt_wx_refund_failed_${rId}`, userId: asUserId(weaverId), role: "weaver", type: "after_sale", relatedId: fId,
          nowUtcMs: now, alertSeverity: "critical",
          content: `历史保证金微信退款单 ${rId}（织女 ${weaverId}，金额 ${(WEAVER_DEPOSIT_FEN / 100).toFixed(2)} 元）退款失败：${reason}，请人工核实补退`,
        });
        await emitAdminSystemAlert(db, {
          alertId: `alert_wx_refund_failed_${rId}`, scene: "wx_refund_failed", nowUtcMs: now,
          payload: { refundId: rId, orderId: depPay._id, weaverId, amountFen: WEAVER_DEPOSIT_FEN, reason },
        });
      };
      let gw: Awaited<ReturnType<Pick<PaymentPort, "initiateRefund">["initiateRefund"]>>;
      try {
        gw = await paymentPort.initiateRefund({ mchId: depPay.mchId, outTradeNo: depPay.outTradeNo, outRefundNo: rId, refundFen: WEAVER_DEPOSIT_FEN, totalFen: depPay.amountFen, reason: "历史试跑期保证金无违约原路退还" });
      } catch (gwErr: unknown) {
        if (classifyGatewayError(gwErr) === "failed") {
          await markDepositRefundFailed(gwErr instanceof Error ? gwErr.message : String(gwErr));
        }
        throw gwErr;
      }
      if (gw.status === "ABNORMAL" || gw.status === "CLOSED") {
        const msg = `微信保证金退款网关返回异常状态：${gw.status}`;
        await markDepositRefundFailed(msg);
        throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, msg, { status: gw.status, definitiveFailure: true });
      }
      wxRefundId = gw.wxRefundId ?? gw.refundId;
      if (gw.status !== "SUCCESS") {
        if (wxRefundId && wxRefundId !== refDoc.wxRefundId) {
          const refUpd = await atomicPatchStateDoc(db, COLLECTIONS.REFUNDS, rId, (c) => c.status === "refunding", (c) => ({ wxRefundId, version: c.version + 1 }));
          if (!refUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "refundLegacyPilotDeposit.saveWxIdMissed", refundId: rId }));
        }
        return { refundedFen: ZERO_FEN, wxRefundId, refundId: rId, refundStatus: "refunding" };
      }
      depRes = await db.transaction(async (tx) => {
        const res = await refundWeaverDeposit(tx, weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, now, `deposit_out:${depPay!._id}`);
        const payUpd = await tx.atomicUpdate<PaymentDoc>(COLLECTIONS.PAYMENTS, depPay!._id, (p) => p.status === "paid", (p) => ({ ...p, status: "closed" }));
        if (!payUpd.updated && payUpd.doc && payUpd.doc.status !== "closed") throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金支付单状态并发变更");
        if (res.posted) await markFunnelRefunded(tx);
        const curRef = await tx.get<RefundDoc>(COLLECTIONS.REFUNDS, rId);
        if (curRef && curRef.status === "refunding") {
          await mustTransitionDoc(tx, COLLECTIONS.REFUNDS, curRef, "succeeded", { wxRefundId, completedAt: now }, now, "保证金退款单状态并发冲突");
        }
        return res;
      });
      return { refundedFen: depRes.posted ? WEAVER_DEPOSIT_FEN : ZERO_FEN, wxRefundId, refundId: rId, refundStatus: "succeeded" };
    }
    depRes = await db.transaction(async (tx) => {
      const res = await refundWeaverDeposit(tx, weaverId, LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH, now, `deposit_out:${depPay!._id}`);
      const payUpd = await tx.atomicUpdate<PaymentDoc>(COLLECTIONS.PAYMENTS, depPay!._id, (p) => p.status === "paid", (p) => ({ ...p, status: "closed" }));
      if (!payUpd.updated && payUpd.doc && payUpd.doc.status !== "closed") throw new AppError(ERROR_CODES.CAS_CONFLICT, "保证金支付单状态并发变更");
      if (res.posted) await markFunnelRefunded(tx);
      return res;
    });
  } else {
    depRes = await refundWeaverDeposit(db, weaverId, LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH, now);
    if (depRes.posted) await markFunnelRefunded(db);
  }
  return { refundedFen: depRes.posted ? WEAVER_DEPOSIT_FEN : ZERO_FEN, wxRefundId };
}
export async function requestWeaverExit(
  db: DbAdapter, params: { weaverId: string; paymentPort?: Pick<PaymentPort, "initiateRefund">; nowUtcMs?: number },
): Promise<{ refundedFen: Fen; wxRefundId?: string }> {
  const now = params.nowUtcMs ?? Date.now(), weaverId = asUserId(params.weaverId), fId = recruitFunnelId(weaverId);
  const user = await db.get<UserDoc>(COLLECTIONS.USERS, weaverId);
  if (!user) throw new AppError(ERROR_CODES.NOT_FOUND, "织女账号不存在");
  let funnel = await db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId);
  if (user.exitStatus !== "exited") {
    await assertExitPreconditions(db, weaverId);
    const prevExitStatus = user.exitStatus, prevAcceptingOrders = user.acceptingOrders;
    const phase1 = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaverId, (u) => u.exitStatus !== "exiting" && u.exitStatus !== "exited", (u) => ({ ...u, acceptingOrders: false, exitStatus: "exiting", updatedAt: now }));
    if (!phase1.updated) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "退团申请正在处理中或状态已并发变更，请刷新后重试");
    }
    try {
      const verified = await assertExitPreconditions(db, weaverId);
      funnel = verified.funnel;
      await db.transaction(async (tx) => {
        const [liveUser, liveAcc, liveFunnel] = await Promise.all([
          tx.get<UserDoc>(COLLECTIONS.USERS, weaverId),
          tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(weaverId)),
          tx.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId),
        ]);
        if (!liveUser) throw new AppError(ERROR_CODES.NOT_FOUND, "织女账号不存在");
        if (liveUser.exitStatus === "exited") return;
        if (liveAcc && liveAcc.payableBalanceFen > 0) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有待汇出的已计提工价余额，请等待批次打款完成后再申请退出");
        for (const st of verified.availableStocks) {
          if (!(await tx.atomicUpdate<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, st._id, (cur) => cur.reservedQty === 0, (cur) => ({ ...cur, availableQty: 0, items: cur.items.map((it) => (it.clearedAt ? it : { ...it, clearedAt: now })), version: cur.version + 1, updatedAt: now }))).updated) {
            throw new AppError(ERROR_CODES.CAS_CONFLICT, "退出期间有买家刚刚锁定了在售余货，请刷新状态后重试");
          }
        }
        const userExitUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaverId, () => true, (u) => ({
          ...u, acceptingOrders: false, funnelStage: "none", exitStatus: "exited", ...(u.pool === "live" ? { doudianAddrSyncState: "retired" as const } : {}), updatedAt: now,
        }));
        if (!userExitUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, "织女账号不存在");
        if (liveFunnel) {
          const funnelExitUpd = await atomicPatchStateDoc(tx, COLLECTIONS.RECRUIT_FUNNEL, fId, () => true, (f) => ({ exitedAt: f.exitedAt ?? now, depositStatus: f.depositStatus ?? "abolished", version: f.version + 1, updatedAt: now }));
          if (!funnelExitUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "漏斗退出状态并发变更，请重试");
        }
      });
    } catch (err) {
      if (phase1.updated) {
        const rb = await db.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaverId, (u) => u.exitStatus === "exiting", (u) => ({ ...u, acceptingOrders: prevAcceptingOrders, exitStatus: prevExitStatus, updatedAt: now }));
        if (!rb.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "requestWeaverExit.rollbackMissed", weaverId }));
      }
      throw err;
    }
  }
  return refundLegacyPilotDeposit(db, weaverId, fId, funnel, params.paymentPort, now);
}
export async function subscribeProductRestockReminder(db: DbAdapter, params: { userId: UserId; productId: string; nowUtcMs?: number }): Promise<NotificationDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const prod = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, asProductId(params.productId));
  if (!prod) throw new AppError(ERROR_CODES.NOT_FOUND, `商品不存在：${params.productId}`);
  const id = restockReminderId(params.userId, prod.skuCode);
  const existing = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, id);
  const doc: NotificationDoc = { _id: id, userId: params.userId, channel: "restock_watch", scene: "restock_reminder", skuCode: prod.skuCode, status: "watching", payload: { productId: prod._id, title: prod.title }, createdAt: existing?.createdAt ?? now, updatedAt: now };
  await db.put(COLLECTIONS.NOTIFICATIONS, doc);
  return doc;
}
export async function sweepRestockWatchNotifications(
  db: DbAdapter, params: { skuCode?: string; notifyPort?: Pick<NotificationPort, "sendMiniProgramSubscribe">; templateId?: string; limit?: number; now?: number } = {},
): Promise<{ checkedCount: number; notifiedCount: number; skippedNoCapacityCount: number; failedCount: number }> {
  const now = params.now ?? Date.now(), cleanSku = optionalString(params.skuCode, "skuCode"), maxWatches = clampLimit(params.limit);
  const [stocks, activeWeavers] = await Promise.all([
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }),
  ]);
  const readyStockSkus = new Set(stocks.map((s) => s.skuCode));
  const eligibleWeaverIds = new Set<string>(activeWeavers.filter((w) => isCapacityEligibleWeaver(w, now) && !(w.pauseUntil !== undefined && w.pauseUntil > now) && w.creditScore >= 60 && w.dailyCapacityMin > 0).map((w) => w._id));
  let watches: NotificationDoc[], styleMap: Map<string, StyleDoc>, certifiedBySku: Map<string, Set<string>>;
  if (cleanSku) {
    watches = await db.findWhere<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { channel: "restock_watch", status: "watching", skuCode: cleanSku }, undefined, { orderBy: { field: "updatedAt", direction: "asc" }, limit: maxWatches });
    if (watches.length === 0) return { checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 0 };
    styleMap = await getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, [asSkuCode(cleanSku)]);
    certifiedBySku = styleMap.get(cleanSku)?.requiresEnrollment && eligibleWeaverIds.size > 0
      ? indexCertifiedEnrollments((await db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { skuCode: cleanSku, status: "certified" })).filter((e) => eligibleWeaverIds.has(e.weaverId))).bySku
      : new Map();
  } else {
    const activeStyles = await db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" });
    styleMap = new Map(activeStyles.map((s) => [s._id, s]));
    const enrollmentSkus = activeStyles.filter((s) => s.requiresEnrollment).map((s) => s._id);
    certifiedBySku = enrollmentSkus.length > 0 && eligibleWeaverIds.size > 0
      ? indexCertifiedEnrollments((await findWhereChunked<StyleEnrollmentDoc>(db, COLLECTIONS.STYLE_ENROLLMENTS, "skuCode", enrollmentSkus, { status: "certified" })).filter((e) => eligibleWeaverIds.has(e.weaverId))).bySku
      : new Map();
    const availableSkuSet = new Set<SkuCode>(readyStockSkus);
    for (const style of activeStyles) if (style.requiresEnrollment ? certifiedBySku.has(style._id) : eligibleWeaverIds.size > 0) availableSkuSet.add(style._id);
    if (availableSkuSet.size === 0) return { checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 0 };
    watches = (await findWhereChunked<NotificationDoc>(db, COLLECTIONS.NOTIFICATIONS, "skuCode", [...availableSkuSet], { channel: "restock_watch", status: "watching" }))
      .sort((a, b) => (a.updatedAt ?? a.createdAt) - (b.updatedAt ?? b.createdAt) || a.createdAt - b.createdAt || a._id.localeCompare(b._id)).slice(0, maxWatches);
    if (watches.length === 0) return { checkedCount: 0, notifiedCount: 0, skippedNoCapacityCount: 0, failedCount: 0 };
  }
  const buyerMap = await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, watches.map((w) => asUserId(w.userId)));
  const isSkuAvailable = (sku: SkuCode | undefined): boolean => {
    if (!sku) return false;
    if (readyStockSkus.has(sku)) return true;
    const style = styleMap.get(sku);
    return Boolean(style && style.status === "active" && (style.requiresEnrollment ? certifiedBySku.has(sku) : eligibleWeaverIds.size > 0));
  };
  let notifiedCount = 0, skippedNoCapacityCount = 0, failedCount = 0;
  await runBoundedSettled(watches, SWEEP_CONCURRENCY, async (watch) => {
    if (!isSkuAvailable(watch.skuCode)) { skippedNoCapacityCount++; return; }
    if (!(await db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, watch._id, (cur) => cur.status === "watching", (cur) => ({ ...cur, status: "notified", updatedAt: now }))).updated) return;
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
          console.warn("[cloud:governance] restock subscribe send failed:", watch._id, err instanceof Error ? err.message : String(err));
          delivered = false;
        }
      }
      if (!delivered) {
        failedCount++;
        const revertUpd = await db.atomicUpdate<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, watch._id, (cur) => cur.status === "notified" && cur.updatedAt === now, (cur) => ({ ...cur, status: "watching", updatedAt: now }));
        if (!revertUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sweepRestockWatch.revertMissed", watchId: watch._id }));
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
  const expiringSoon = await db.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, { status: "pending", expireAt: { $gt: nowUtcMs, $lte: nowUtcMs + 10 * MINUTE_MS } }, (o) => !o.smsReminderSentAt);
  if (expiringSoon.length === 0) return { smsSentCount: 0, failedCount: 0, skippedCount: 0, logInsertFailedCount: 0 };
  const [weaverMap, pkgMap] = await Promise.all([
    getManyByIds<UserDoc>(db, COLLECTIONS.USERS, expiringSoon.map((o) => o.weaverId)),
    getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, expiringSoon.map((o) => o.packageId)),
  ]);
  let smsSentCount = 0, failedCount = 0, skippedCount = 0, logInsertFailedCount = 0;
  const summary = await runBoundedSettled(expiringSoon, SWEEP_CONCURRENCY, async (off) => {
    const pkg = pkgMap.get(off.packageId);
    if ((opts?.requireExistingPackage && !pkg) || (pkg && (pkg.status !== "offered" || pkg.assignedWeaverId !== off.weaverId))) { skippedCount++; return; }
    const weaver = weaverMap.get(off.weaverId);
    if (!weaver?.phone) { skippedCount++; return; }
    const claimed = await atomicPatchStateDoc(db, COLLECTIONS.DISPATCH_OFFERS, off._id, (cur) => cur.status === "pending" && !cur.smsReminderSentAt, (cur) => ({ smsReminderSentAt: nowUtcMs, version: cur.version + 1 }));
    if (!claimed.updated || !claimed.doc) { skippedCount++; return; }
    const minutesLeft = String(Math.max(1, Math.ceil((off.expireAt - nowUtcMs) / MINUTE_MS)));
    let smsRes: { messageId: string; delivered?: boolean; skippedReason?: string } | null = null;
    try { smsRes = await notifyPort.sendUrgentSms({ phone: weaver.phone, templateCode: "SMS_OFFER_EXPIRING_10M", params: { packageId: off.packageId, minutesLeft } }); }
    catch (err: unknown) {
      console.warn("[cloud:governance] sendUrgentSms failed:", off._id, err instanceof Error ? err.message : String(err));
      smsRes = null;
    }
    if (!smsRes || smsRes.delivered === false) {
      failedCount++;
      const clearUpd = await atomicPatchStateDoc(db, COLLECTIONS.DISPATCH_OFFERS, off._id, (cur) => cur.version === claimed.doc!.version && cur.smsReminderSentAt === nowUtcMs, (cur) => ({ smsReminderSentAt: undefined, version: cur.version + 1 }));
      if (!clearUpd.updated) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sweepOfferSms.revertMissed", offerId: off._id }));
      return;
    }
    smsSentCount++;
    try {
      await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, { _id: newNotificationId(), userId: off.weaverId, channel: "sms", scene: "offer_10m_reminder", status: "sent", payload: { offerId: off._id, packageId: off.packageId, minutesLeft, messageId: smsRes.messageId }, createdAt: nowUtcMs, updatedAt: nowUtcMs });
    } catch { logInsertFailedCount++; }
  });
  return { smsSentCount, failedCount: failedCount + summary.rejected.length + summary.timedOutCount, skippedCount, logInsertFailedCount };
}
export async function computeCurrentMonthSalesFen(db: DbAdapter, nowUtcMs: number = Date.now(), legalEntityId?: string): Promise<Fen> {
  const { startUtcMs, endUtcMs } = cstMonthBounds(nowUtcMs), scopeEntity = legalEntityId?.trim() || undefined;
  const [paidByPaidAt, paidByCreatedAt] = await Promise.all([
    db.findWhere<OrderDoc>(
      COLLECTIONS.ORDERS, { status: { $in: ["paid", "fulfilled", "refunding"] }, paidAt: { $gte: startUtcMs, $lt: endUtcMs } },
      (o) => typeof o.paidAt === "number" && o.paidAt >= startUtcMs && o.paidAt < endUtcMs && matchesLegalEntityScope(o.legalEntityId, scopeEntity),
    ),
    db.findWhere<OrderDoc>(
      COLLECTIONS.ORDERS, { status: { $in: ["paid", "fulfilled", "refunding"] }, createdAt: { $gte: startUtcMs, $lt: endUtcMs } },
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
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: NEAR_DUE_WATCHED }, dueAt: { $lte: nowUtcMs + 48 * HOUR_MS } }),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "finance"),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "dispatch"),
  ]);
  const staleStocks = await db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 }, oldestCreatedAt: { $lte: nowUtcMs - readPositiveIntConfig(dispCfg, "stockClearDays", 7) * DAY_MS } });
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
  const windowStart = nowUtcMs - 28 * DAY_MS;
  const [activeWeavers, inFlightPkgs, recentSettledPkgs, accounts, existingGateCfg] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.GOVERNANCE_IN_FLIGHT } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.SETTLED_OR_READY }, updatedAt: { $gte: windowStart } }),
    db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, { payableBalanceFen: { $gt: 0 } }),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate"),
  ]);
  const completedInWindow = (p: OrderPackageDoc) => (p.shippedAt ?? p.signedAt ?? p.updatedAt) >= windowStart;
  let recent4WeekPackages = 0, unaccruedInFlightCraftFen = ZERO_FEN;
  for (const p of inFlightPkgs) {
    if ((p.status === "shipped" || p.status === "signed") && completedInWindow(p)) recent4WeekPackages++;
    unaccruedInFlightCraftFen = addFen(unaccruedInFlightCraftFen, sumPackageCraftFen(p));
  }
  for (const p of recentSettledPkgs) if (completedInWindow(p)) recent4WeekPackages++;
  const accruedPayableFen = accounts.reduce<Fen>((sum, acc) => addFen(sum, acc.payableBalanceFen), ZERO_FEN);
  const activeWeaverCount = activeWeavers.length;
  const rawMinWeekly = readConfigValue<unknown>(existingGateCfg, "minWeeklyOrdersPerWeaver", 4);
  const minWeeklyOrdersPerWeaver = typeof rawMinWeekly === "number" && rawMinWeekly > 0 ? rawMinWeekly : 4;
  const avgWeeklyOrdersPerWeaver = activeWeaverCount > 0 ? Number((recent4WeekPackages / activeWeaverCount / 4).toFixed(2)) : 0;
  const result = {
    activeWeaverCount, recent4WeekPackages, avgWeeklyOrdersPerWeaver,
    recommendOpenRecruitment: activeWeaverCount === 0 || avgWeeklyOrdersPerWeaver >= minWeeklyOrdersPerWeaver,
    accruedPayableFen, unaccruedInFlightCraftFen, projected14dCashOutflowFen: addFen(accruedPayableFen, unaccruedInFlightCraftFen),
  };
  await mergeSystemConfig(db, "recruitGate", { ...result, minWeeklyOrdersPerWeaver }, nowUtcMs, undefined, "cron.weeklyGovernance");
  return result;
}
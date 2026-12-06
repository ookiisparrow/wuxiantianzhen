import {
  AppError,
  COLLECTIONS,
  CST_OFFSET_MS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  TICKET_STATUS_SPEC,
  WEAVER_DEPOSIT_FEN,
  ZERO_FEN,
  addFen,
  asFen,
  asNonNegativeFen,
  mulFen,
  toCstDate,
  type DispatchOfferDoc,
  type Fen,
  type NotificationDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PaymentDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type SystemConfigDoc,
  type TicketDoc,
  type TicketStatus,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import { getManyByIds, type DbAdapter } from "../kit/db.ts";
import {
  newNotificationId,
  newTicketId,
  paymentId,
  recruitFunnelId,
  restockReminderId,
  weaverAccountId,
} from "../kit/ids.ts";
import { refundWeaverDeposit } from "../kit/ledger.ts";
import { transitionStatus } from "../kit/transition.ts";
import type { NotificationPort, PaymentPort } from "../ports/index.ts";

const VALID_TICKET_TYPES: ReadonlySet<TicketDoc["type"]> = new Set([
  "order_issue",
  "after_sale",
  "yarn_issue",
  "pattern_bug",
  "other",
]);
const VALID_TICKET_STATUSES: ReadonlySet<TicketStatus> = new Set(["open", "processing", "resolved"]);
const VALID_TICKET_ROLES: ReadonlySet<"buyer" | "weaver"> = new Set(["buyer", "weaver"]);
const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TICKET_CONTENT_LEN = 5000;
const MAX_TICKET_PHOTOS = 20;
const MAX_REST_DAYS = 366;

const UNSETTLED_PACKAGE_STATUSES: ReadonlySet<OrderPackageDoc["status"]> = new Set([
  "offered",
  "making",
  "photo_review",
  "awaiting_seal",
  "ready_to_ship",
  "shipped",
  "signed",
  "settled_ready",
  "lost_compensated",
  "manual_hold",
]);

export async function submitTicket(
  db: DbAdapter,
  params: {
    userId: string;
    role: "buyer" | "weaver";
    type: TicketDoc["type"];
    relatedId?: string;
    content: string;
    photoFileIds?: string[];
    nowUtcMs?: number;
  },
): Promise<TicketDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const content = String(params.content ?? "").trim();
  if (!content) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "工单反馈内容不能为空");
  }
  if (content.length > MAX_TICKET_CONTENT_LEN) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `工单反馈内容不得超过 ${MAX_TICKET_CONTENT_LEN} 字`);
  }
  const photos = Array.isArray(params.photoFileIds)
    ? params.photoFileIds.map((p) => String(p ?? "").trim()).filter(Boolean)
    : [];
  if (photos.length > MAX_TICKET_PHOTOS) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `工单凭证图片不得超过 ${MAX_TICKET_PHOTOS} 张`);
  }
  const type: TicketDoc["type"] = VALID_TICKET_TYPES.has(params.type) ? params.type : "other";

  const doc: TicketDoc = {
    _id: newTicketId(),
    userId: params.userId,
    role: params.role,
    type,
    relatedId: params.relatedId ? String(params.relatedId).trim() : undefined,
    content,
    photoFileIds: photos,
    status: "open",
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  await db.insert(COLLECTIONS.TICKETS, doc);
  return doc;
}

export async function listTickets(
  db: DbAdapter,
  filter: { userId?: string; status?: TicketStatus; role?: "buyer" | "weaver"; limit?: number } = {},
): Promise<TicketDoc[]> {
  if (filter.status !== undefined && (typeof filter.status !== "string" || !VALID_TICKET_STATUSES.has(filter.status))) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的工单状态筛选值：${String(filter.status)}`);
  }
  if (filter.role !== undefined && (typeof filter.role !== "string" || !VALID_TICKET_ROLES.has(filter.role))) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法的工单角色筛选值：${String(filter.role)}`);
  }
  if (filter.userId !== undefined && typeof filter.userId !== "string") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "参数 userId 须为字符串");
  }

  const opts =
    filter.limit !== undefined && Number.isInteger(filter.limit) && filter.limit > 0
      ? { orderBy: { field: "createdAt", direction: "desc" as const }, limit: Math.min(filter.limit, 500) }
      : { orderBy: { field: "createdAt", direction: "desc" as const } };

  return db.findWhere<TicketDoc>(
    COLLECTIONS.TICKETS,
    {
      userId: filter.userId,
      status: filter.status,
      role: filter.role,
    },
    undefined,
    opts,
  );
}

export async function replyAndResolveTicket(
  db: DbAdapter,
  params: {
    ticketId: string;
    handlerId: string;
    reply: string;
    nextStatus?: "processing" | "resolved";
    nowUtcMs?: number;
  },
): Promise<TicketDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const reply = String(params.reply ?? "").trim();
  if (!reply) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "工单回复内容不能为空");
  }
  const tkt = await db.get<TicketDoc>(COLLECTIONS.TICKETS, params.ticketId);
  if (!tkt) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `工单不存在：${params.ticketId}`);
  }
  const nextStatus: TicketStatus = params.nextStatus === "processing" ? "processing" : "resolved";

  const tr = await transitionStatus(
    db,
    COLLECTIONS.TICKETS,
    tkt._id,
    TICKET_STATUS_SPEC,
    tkt.status,
    nextStatus,
    tkt.version,
    () => ({ reply, handlerId: params.handlerId }),
    now,
  );
  if (!tr.moved || !tr.doc) {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "工单状态并发冲突");
  }
  return tr.doc;
}

export async function setWeaverOrderAcceptance(
  db: DbAdapter,
  params: {
    weaverId: string;
    acceptingOrders: boolean;
    pauseUntil?: number;
    restDays?: string[];
    nowUtcMs?: number;
  },
): Promise<UserDoc> {
  const now = params.nowUtcMs ?? Date.now();

  let cleanRestDays: string[] | undefined;
  if (params.restDays !== undefined) {
    if (!Array.isArray(params.restDays)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "休息日列表 restDays 须为日期字符串数组");
    }
    const deduped = new Set<string>();
    for (const raw of params.restDays) {
      const ymd = typeof raw === "string" ? raw.trim() : "";
      if (!YMD_RE.test(ymd)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `非法休息日日期格式（须为 YYYY-MM-DD）：${String(raw)}`);
      }
      deduped.add(ymd);
    }
    if (deduped.size > MAX_REST_DAYS) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `休息日设置不得超过 ${MAX_REST_DAYS} 天`);
    }
    cleanRestDays = [...deduped];
  }

  const upd = await db.atomicUpdate<UserDoc>(
    COLLECTIONS.USERS,
    params.weaverId,
    (u) => u.funnelStage === "approved",
    (u) => {
      const activePenalty = u.pauseUntil && u.pauseUntil > now ? u.pauseUntil : undefined;
      let nextPause = u.pauseUntil;
      if (params.pauseUntil !== undefined && Number.isFinite(params.pauseUntil)) {
        if (activePenalty !== undefined) {
          nextPause = Math.max(activePenalty, params.pauseUntil);
        } else {
          nextPause = params.pauseUntil > now ? params.pauseUntil : undefined;
        }
      }
      return {
        ...u,
        acceptingOrders: Boolean(params.acceptingOrders),
        pauseUntil: nextPause,
        restDays: cleanRestDays ?? u.restDays,
        updatedAt: now,
      };
    },
  );
  if (!upd.updated || !upd.doc) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "织女尚未通过准入漏斗，不可设置接单开关");
  }
  return upd.doc;
}

/**
 * Processes a weaver's cooperative exit (`docs/07` §4.2 & §6 #4).
 * Strictly requires zero unsettled packages (`signed` must wait 7d + payout settlement),
 * zero buyer-reserved ready stock, zero in-flight yarn claims, and zero unpaid craft fee balance.
 * Exits cleanly with `refundedFen: 0` for standard zero-deposit weavers while preserving
 * full refund compatibility if a legacy early-pilot account still holds `depositFen > 0`.
 */
export async function requestWeaverExit(
  db: DbAdapter,
  params: { weaverId: string; paymentPort?: Pick<PaymentPort, "initiateRefund">; nowUtcMs?: number },
): Promise<{ refundedFen: Fen; wxRefundId?: string }> {
  const now = params.nowUtcMs ?? Date.now();
  const fId = recruitFunnelId(params.weaverId);

  // Run all precondition & snapshot reads in parallel (1 round-trip vs 6 sequential)
  const [user, blocking, lockedStocks, inFlightClaims, acc, funnel, availableStocks] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, params.weaverId),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      assignedWeaverId: params.weaverId,
      status: { $in: [...UNSETTLED_PACKAGE_STATUSES] },
    }),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
      weaverId: params.weaverId,
      reservedQty: { $gt: 0 },
    }),
    db.findWhere<YarnClaimDoc>(COLLECTIONS.YARN_CLAIMS, {
      weaverId: params.weaverId,
      status: { $in: ["reserved", "confirmed", "dispatched"] },
    }),
    db.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId)),
    db.get<RecruitFunnelDoc>(COLLECTIONS.RECRUIT_FUNNEL, fId),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
      weaverId: params.weaverId,
      availableQty: { $gt: 0 },
      reservedQty: 0,
    }),
  ]);

  if (!user) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "织女账号不存在");
  }
  if (blocking.length > 0) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "仍有在途或未满7天待结清包裹，暂不可申请退出合作",
      { blockingPackageIds: blocking.map((p) => p._id) },
    );
  }
  if (lockedStocks.length > 0) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "仍有买家已锁定的在售余货待发，请发完并结清后再申请退出",
    );
  }
  if (inFlightClaims.length > 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有在途周度领线单未完结，请先确认收货或取消后再申请退出");
  }
  if (acc && acc.payableBalanceFen > 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有待汇出的已计提工价余额，请等待批次打款完成后再申请退出");
  }

  let refundedFen: Fen = ZERO_FEN;
  let wxRefundId: string | undefined;

  if (acc && acc.depositFen > 0) {
    let cashAccount: typeof LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH | typeof LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH =
      LEDGER_ACCOUNT_CODES.ASSET_BANK_CASH;

    let depPay: PaymentDoc | null = null;
    if (funnel?.depositRefId) {
      depPay = await db.get<PaymentDoc>(COLLECTIONS.PAYMENTS, paymentId(funnel.depositRefId));
    }
    if (!depPay || (depPay.status !== "paid" && depPay.status !== "closed")) {
      // Include `closed` deposit payment so retry after gateway success still attributes ledger to ASSET_WXPAY_CASH!
      const allDeps = await db.findWhere<PaymentDoc>(
        COLLECTIONS.PAYMENTS,
        { buyerUserId: params.weaverId },
        (p) => p.orderId.startsWith("DEP_") && (p.status === "paid" || p.status === "closed"),
      );
      allDeps.sort((a, b) => (b.paidAt ?? 0) - (a.paidAt ?? 0));
      depPay = allDeps[0] ?? null;
    }

    if (depPay) {
      cashAccount = LEDGER_ACCOUNT_CODES.ASSET_WXPAY_CASH;
      // Only call WeChat Pay if still `paid`, always with deterministic outRefundNo (NO timestamp!)
      if (depPay.status === "paid" && params.paymentPort) {
        const gw = await params.paymentPort.initiateRefund({
          mchId: depPay.mchId,
          outTradeNo: depPay.outTradeNo,
          outRefundNo: `REF_DEP_${depPay._id}`,
          refundFen: WEAVER_DEPOSIT_FEN,
          totalFen: depPay.amountFen,
          reason: "历史试跑期保证金无违约原路退还",
        });
        wxRefundId = gw.wxRefundId;
      }
      // Atomically post deposit_out ledger AND close depPay in one transaction (idempotent under concurrency/retry!)
      const depEntryId = `deposit_out:${depPay._id}`;
      const depRes = await db.transaction(async (tx) => {
        const res = await refundWeaverDeposit(tx, params.weaverId, cashAccount, now, depEntryId);
        await tx.atomicUpdate<PaymentDoc>(
          COLLECTIONS.PAYMENTS,
          depPay!._id,
          (p) => p.status === "paid",
          (p) => ({ ...p, status: "closed" }),
        );
        return res;
      });
      if (depRes.posted) refundedFen = WEAVER_DEPOSIT_FEN;
    } else {
      const depRes = await refundWeaverDeposit(db, params.weaverId, cashAccount, now);
      if (depRes.posted) refundedFen = WEAVER_DEPOSIT_FEN;
    }
  }

  // Atomic exit transaction: disable weaver + record funnel exit + zero unreserved stock (rejecting concurrent stock locks!)
  await db.transaction(async (tx) => {
    const liveAcc = await tx.get<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(params.weaverId));
    if (liveAcc && liveAcc.payableBalanceFen > 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, "仍有待汇出的已计提工价余额，请等待批次打款完成后再申请退出");
    }

    for (const st of availableStocks) {
      const upd = await tx.atomicUpdate<WeaverStockDoc>(
        COLLECTIONS.WEAVER_STOCK,
        st._id,
        (cur) => cur.reservedQty === 0,
        (cur) => ({ ...cur, availableQty: 0, version: cur.version + 1, updatedAt: now }),
      );
      if (!upd.updated) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "退出期间有买家刚刚锁定了在售余货，请刷新状态后重试");
      }
    }

    await tx.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      params.weaverId,
      () => true,
      (u) => ({
        ...u,
        acceptingOrders: false,
        funnelStage: "none",
        updatedAt: now,
      }),
    );

    if (funnel) {
      await tx.atomicUpdate<RecruitFunnelDoc>(
        COLLECTIONS.RECRUIT_FUNNEL,
        fId,
        () => true,
        (f) => ({
          ...f,
          exitedAt: now,
          depositStatus: refundedFen > 0 ? "refunded" : (f.depositStatus ?? "abolished"),
          version: f.version + 1,
          updatedAt: now,
        }),
      );
    }
  });

  return { refundedFen, wxRefundId };
}

export async function subscribeProductRestockReminder(
  db: DbAdapter,
  params: { userId: string; productId: string; nowUtcMs?: number },
): Promise<NotificationDoc> {
  const now = params.nowUtcMs ?? Date.now();
  const prod = await db.get<ProductDoc>(COLLECTIONS.PRODUCTS, params.productId);
  if (!prod) {
    throw new AppError(ERROR_CODES.NOT_FOUND, `商品不存在：${params.productId}`);
  }
  const id = restockReminderId(params.userId, prod.skuCode);
  const existing = await db.get<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, id);
  const doc: NotificationDoc = {
    _id: id,
    userId: params.userId,
    channel: "restock_watch",
    scene: "restock_reminder",
    skuCode: prod.skuCode,
    status: "watching",
    payload: { productId: prod._id, title: prod.title },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await db.put(COLLECTIONS.NOTIFICATIONS, doc);
  return doc;
}

/**
 * 5-minute watchdog sub-task: sends one-time urgent SMS reminder when a pending dispatch offer
 * has <= 10 minutes remaining before its 60-minute expiry (`docs/07` §3.3 #12 & §5.2).
 */
export async function sweepOfferPreExpirySmsReminders(
  db: DbAdapter,
  notifyPort: NotificationPort,
  nowUtcMs: number = Date.now(),
): Promise<{ smsSentCount: number }> {
  const expiringSoon = await db.findWhere<DispatchOfferDoc>(
    COLLECTIONS.DISPATCH_OFFERS,
    {
      status: "pending",
      expireAt: { $gt: nowUtcMs, $lte: nowUtcMs + 10 * MINUTE_MS },
    },
    (o) => !o.smsReminderSentAt,
  );
  if (expiringSoon.length === 0) {
    return { smsSentCount: 0 };
  }

  // Batch-preload weavers & packages to eliminate N+1 db.get and skip already-cancelled packages!
  const [weaverMap, pkgMap] = await Promise.all([
    getManyByIds<UserDoc>(
      db,
      COLLECTIONS.USERS,
      expiringSoon.map((o) => o.weaverId),
    ),
    getManyByIds<OrderPackageDoc>(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      expiringSoon.map((o) => o.packageId),
    ),
  ]);

  let smsSentCount = 0;
  for (const off of expiringSoon) {
    const pkg = pkgMap.get(off.packageId);
    // Do not send urgent SMS for an offer whose package is already cancelled or moved out of `offered`
    if (pkg && (pkg.status !== "offered" || pkg.assignedWeaverId !== off.weaverId)) {
      continue;
    }

    const weaver = weaverMap.get(off.weaverId);
    if (!weaver?.phone) continue;

    const claimed = await db.atomicUpdate<DispatchOfferDoc>(
      COLLECTIONS.DISPATCH_OFFERS,
      off._id,
      (cur) => cur.status === "pending" && !cur.smsReminderSentAt,
      (cur) => ({ ...cur, smsReminderSentAt: nowUtcMs, version: cur.version + 1 }),
    );
    if (!claimed.updated || !claimed.doc) continue;

    const minutesLeft = String(Math.max(1, Math.ceil((off.expireAt - nowUtcMs) / MINUTE_MS)));
    try {
      await notifyPort.sendUrgentSms({
        phone: weaver.phone,
        templateCode: "SMS_OFFER_EXPIRING_10M",
        params: { packageId: off.packageId, minutesLeft },
      });

      await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
        _id: newNotificationId(),
        userId: off.weaverId,
        channel: "sms",
        scene: "offer_10m_reminder",
        status: "sent",
        payload: { offerId: off._id, packageId: off.packageId, minutesLeft },
        createdAt: nowUtcMs,
        updatedAt: nowUtcMs,
      });
      smsSentCount++;
    } catch {
      // Revert smsReminderSentAt on transient SMS gateway failure so next tick can retry cleanly without aborting other offers
      await db.atomicUpdate<DispatchOfferDoc>(
        COLLECTIONS.DISPATCH_OFFERS,
        off._id,
        (cur) => cur.version === claimed.doc!.version && cur.smsReminderSentAt === nowUtcMs,
        (cur) => ({ ...cur, smsReminderSentAt: undefined, version: cur.version + 1 }),
      );
    }
  }

  return { smsSentCount };
}

export async function computeCurrentMonthSalesFen(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  legalEntityId?: string,
): Promise<Fen> {
  const cst = toCstDate(nowUtcMs);
  const year = cst.getUTCFullYear();
  const month = cst.getUTCMonth();
  const monthStartUtcMs = Date.UTC(year, month, 1, 0, 0, 0, 0) - CST_OFFSET_MS;
  const nextMonthStartUtcMs = Date.UTC(year, month + 1, 1, 0, 0, 0, 0) - CST_OFFSET_MS;

  const scopeEntity = legalEntityId?.trim() || undefined;
  // Bounded query using idx_status_createdAt (avoids full-history ORDERS scan on every admin.overview!)
  const paidOrders = await db.findWhere<OrderDoc>(
    COLLECTIONS.ORDERS,
    {
      status: { $in: ["paid", "fulfilled"] },
      createdAt: { $gte: monthStartUtcMs - 7 * DAY_MS, $lt: nextMonthStartUtcMs },
    },
    (o) => {
      const ts = o.paidAt ?? o.createdAt;
      if (ts < monthStartUtcMs || ts >= nextMonthStartUtcMs) return false;
      if (!scopeEntity) return true;
      if (scopeEntity === "sole_prop") {
        return o.legalEntityId === "sole_prop" || o.legalEntityId === undefined;
      }
      return o.legalEntityId === scopeEntity;
    },
  );
  let total = ZERO_FEN;
  for (const ord of paidOrders) {
    total = addFen(total, ord.totalPaidFen);
  }
  return total;
}

/**
 * Daily 09:00 CST cron (`dueAndStockAlert`, `docs/07` §5.2):
 *  1. Active packages within 48h of `dueAt`;
 *  2. Ready-stock items (`weaverStock`) sitting unsold >= 7 days;
 *  3. Sole-proprietor monthly sales tax threshold alert (default ¥80,000 warning toward ¥100,000 exemption cap).
 */
export async function runDailyDueAndStockAlerts(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{
  nearDuePackageIds: string[];
  staleStockDocIds: string[];
  currentMonthSalesFen: Fen;
  legalEntityId?: string;
  taxAlertThresholdFen: Fen;
  solePropMonthlyCeilingFen: Fen;
  taxAlertTriggered: boolean;
}> {
  const [nearDuePkgs, staleStocks, finCfg] = await Promise.all([
    // Push dueAt upper bound directly into DbFilter (uses idx_status_dueAt)
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: { $in: ["making", "photo_review", "awaiting_seal", "ready_to_ship"] },
      dueAt: { $lte: nowUtcMs + 48 * HOUR_MS },
    }),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, {
      availableQty: { $gt: 0 },
      oldestCreatedAt: { $lte: nowUtcMs - 7 * DAY_MS },
    }),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "finance"),
  ]);
  const rawEntity = finCfg?.legalEntityId ?? (finCfg?.value as Record<string, unknown> | undefined)?.legalEntityId;
  const activeEntityId = typeof rawEntity === "string" && rawEntity.trim() ? rawEntity.trim() : undefined;
  const currentMonthSalesFen = await computeCurrentMonthSalesFen(db, nowUtcMs, activeEntityId);

  const rawThreshold =
    finCfg?.monthlyRevenueTaxAlertFen ??
    (finCfg?.value as Record<string, unknown> | undefined)?.monthlyRevenueTaxAlertFen;
  const taxAlertThresholdFen =
    typeof rawThreshold === "number" && Number.isSafeInteger(rawThreshold) && rawThreshold > 0
      ? asNonNegativeFen(rawThreshold)
      : asFen(8_000_000); // Default ¥80,000.00 alert line
  const solePropMonthlyCeilingFen = asFen(10_000_000); // ¥100,000.00 monthly VAT exemption ceiling
  const taxAlertTriggered = currentMonthSalesFen >= taxAlertThresholdFen;

  return {
    nearDuePackageIds: nearDuePkgs.map((p) => p._id),
    staleStockDocIds: staleStocks.map((s) => s._id),
    currentMonthSalesFen,
    ...(activeEntityId ? { legalEntityId: activeEntityId } : {}),
    taxAlertThresholdFen,
    solePropMonthlyCeilingFen,
    taxAlertTriggered,
  };
}

/**
 * Monday 09:00 CST cron (`weeklyGovernance`, `docs/07` §5.2):
 *  1. Computes `recruitGate` (average weekly completed packages per active weaver over trailing 4 weeks);
 *  2. Computes 14-day projected cashflow (`accruedPayableFen` + `unaccruedInFlightCraftFen`);
 *  3. Persists snapshot to `config/recruitGate`.
 */
export async function runWeeklyGovernance(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{
  activeWeaverCount: number;
  recent4WeekPackages: number;
  avgWeeklyOrdersPerWeaver: number;
  recommendOpenRecruitment: boolean;
  accruedPayableFen: Fen;
  unaccruedInFlightCraftFen: Fen;
  projected14dCashOutflowFen: Fen;
}> {
  const windowStart = nowUtcMs - 28 * DAY_MS;
  // Zero full-table db.find() scans: all 4 queries hit dedicated indexes!
  const [activeWeavers, inFlightPkgs, recentSettledPkgs, accounts, existingGateCfg] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, {
      roles: "weaver",
      funnelStage: "approved",
      acceptingOrders: true,
    }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: { $in: ["making", "photo_review", "awaiting_seal", "ready_to_ship", "shipped", "signed"] },
    }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: { $in: ["settled_ready", "settled"] },
      updatedAt: { $gte: windowStart },
    }),
    db.findWhere<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, {
      payableBalanceFen: { $gt: 0 },
    }),
    db.get<SystemConfigDoc>(COLLECTIONS.CONFIG, "recruitGate"),
  ]);

  const activeWeaverCount = activeWeavers.length;
  let recent4WeekPackages = 0;
  let unaccruedInFlightCraftFen = ZERO_FEN;

  for (const p of inFlightPkgs) {
    if (p.status === "shipped" || p.status === "signed") {
      const completedTs = p.shippedAt ?? p.signedAt ?? p.updatedAt;
      if (completedTs >= windowStart) {
        recent4WeekPackages++;
      }
    }
    for (const item of p.itemsSnapshot) {
      unaccruedInFlightCraftFen = addFen(unaccruedInFlightCraftFen, mulFen(item.craftFeeFen, item.qty));
    }
  }

  for (const p of recentSettledPkgs) {
    const completedTs = p.shippedAt ?? p.signedAt ?? p.updatedAt;
    if (completedTs >= windowStart) {
      recent4WeekPackages++;
    }
  }

  let accruedPayableFen = ZERO_FEN;
  for (const acc of accounts) {
    accruedPayableFen = addFen(accruedPayableFen, acc.payableBalanceFen);
  }
  const projected14dCashOutflowFen = addFen(accruedPayableFen, unaccruedInFlightCraftFen);

  const rawMinWeekly =
    existingGateCfg?.minWeeklyOrdersPerWeaver ??
    (existingGateCfg?.value as Record<string, unknown> | undefined)?.minWeeklyOrdersPerWeaver;
  const minWeeklyThreshold =
    typeof rawMinWeekly === "number" && rawMinWeekly > 0 ? rawMinWeekly : 4;

  const avgWeeklyOrdersPerWeaver =
    activeWeaverCount > 0 ? Number((recent4WeekPackages / activeWeaverCount / 4).toFixed(2)) : 0;
  const recommendOpenRecruitment = avgWeeklyOrdersPerWeaver >= minWeeklyThreshold;

  const summary = {
    activeWeaverCount,
    recent4WeekPackages,
    avgWeeklyOrdersPerWeaver,
    minWeeklyOrdersPerWeaver: minWeeklyThreshold,
    recommendOpenRecruitment,
    accruedPayableFen,
    unaccruedInFlightCraftFen,
    projected14dCashOutflowFen,
  };

  await db.put<SystemConfigDoc>(COLLECTIONS.CONFIG, {
    ...summary,
    _id: "recruitGate",
    value: summary,
    updatedBy: "cron.weeklyGovernance",
    updatedAt: nowUtcMs,
  });

  return {
    activeWeaverCount,
    recent4WeekPackages,
    avgWeeklyOrdersPerWeaver,
    recommendOpenRecruitment,
    accruedPayableFen,
    unaccruedInFlightCraftFen,
    projected14dCashOutflowFen,
  };
}

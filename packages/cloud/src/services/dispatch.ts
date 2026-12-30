import crypto from "node:crypto";
import {
  COLLECTIONS, CST_OFFSET_MS, HOUR_MS, MINUTE_MS, PACKAGE_STATUS_GROUPS, AppError, ERROR_CODES, addAwakeHoursCst, asOrderId, asPackageId, asSkuCode, asUserId, buildHorizonDateSet, computeWeaverFreeMin, formatCstYmd,
  isDoudianDispatchEligibleWeaver, isUrgentBreakRegionProtect, normalizeDoudianShopId, normalizeProvinceBase, toCstDate, tryInferRegionFromProvince, type AddressDoc, type DispatchOfferDoc, type NotificationDoc, type OrderDoc, type OrderPackageDoc,
  type PatternDoc, type ShipmentDoc, type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type UserDoc, type UserId, type WeaverStockDoc, type WeaverStockId
} from "@wxtz/shared";
import { assertNotSelfOrder, buildWeaverAntiSelfTokens, hasAntiSelfTokenOverlap } from "../kit/auth.ts";
import { emitAdminSystemAlert, ensureIdempotentAlertTicket } from "../kit/alerts.ts";
import { indexCertifiedEnrollments, isCapacityEligibleWeaver, summarizeWeaverBacklog, toCapacityWeaverInput } from "../kit/capacity.ts";
import { runBounded } from "../kit/concurrency.ts";
import { isWithinDispatchWindowCst } from "../kit/config.ts";
import { acquireConfigLease, atomicPatchStateDoc, findWhereChunked, getManyByIds, isRetryableTxConflictError, releaseConfigLease, type DbAdapter, type TxDbAdapter } from "../kit/db.ts";
import { resumeExpiredTimedPauses } from "../kit/doudian.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE, isWeaverReadyForPackage, resolveWeaverOfferWindowMin } from "../kit/eligibility.ts";
import { dispatchOfferId, newNotificationId, weaverStockId } from "../kit/ids.ts";
import { addToMapSet, hasActiveAftersaleFreeze, pushToMapList, reversePackageInTx, tryHoldUnpickedPackageForQuarantine } from "../kit/orderLifecycle.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import { BatchSystemicFaultTracker, runQuarantinedEntityStep } from "../kit/resilience.ts";
import { resolveEffectiveQcTier } from "../kit/speed.ts";
import { commitPaidStockReservationStrict, consumeReadyStockForAcceptedOffer, findStockDocIdsForOrderOrPackage, releasePackageStockReservationsTx, releaseReservationsByDocIdsTx, releaseStockReservationByIdsTx } from "../kit/stockLock.ts";
import { acceptPackageDispatchOfferTx, cancelStalePendingOfferTx, mustTransitionDoc, revokePackageActiveOfferTx, transitionDoc } from "../kit/transition.ts";
import { PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC, type MediaUrlBatchResolver, type MediaUrlResolver, type NotificationPort } from "../ports/index.ts";

const BATCH_CONCURRENCY = 16;
const DEFAULT_MAX_WAITING_PER_TICK = 300;
const DISPATCH_TICK_LOCK_ID = "dispatchTickLock";
const DISPATCH_TICK_LOCK_TTL_MS = 180_000;
const UNASSIGN_OFFERED_PATCH = { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined } as const;
const RECLAIM_MAKING_PATCH = { assignedWeaverId: undefined, queueSeq: undefined, stallPromptedAt: undefined, acceptedAt: undefined, lastProgressAt: undefined } as const;
class TxAbortSentinel extends Error { constructor() { super("TX_ABORT_SENTINEL"); } }
interface DispatchTickLockDoc extends SystemConfigDoc { holderId?: string; expiresAt?: number }
interface PreparedWeaver {
  weaver: UserDoc; provinceNorm: string; grossBudgetMp: number; grossBudgetLive: number;
  maxNoRestBudgetMp: number; maxNoRestBudgetLive: number; certifiedSet?: ReadonlySet<string>;
  antiSelfTokens: ReadonlySet<string>;
}
export type DispatchCandidateRankTuple = readonly [
  priorAccepted: 0 | 1,
  baseTier: -1 | 0 | 1 | 2 | 4,
  livePoolPenalty: 0 | 1,
  affinityRank: 0 | 1 | 2,
  freightTieBreak: number,
  negCreditScore: number,
];
export function computeDispatchCandidateRankTuple(input: {
  tier: DispatchOfferDoc["matchTier"];
  holdsReadyStock: boolean;
  sameBuyer: boolean;
  sameSku: boolean;
  isMpLivePool: boolean;
  priorAccepted: boolean;
  freightTieBreak: number;
  creditScore: number;
}): DispatchCandidateRankTuple {
  const baseTier: -1 | 0 | 1 | 2 | 4 =
    input.tier === "repeat" ? -1
    : input.tier === "stock" ? 0
    : input.tier === "same_province" ? 1
    : input.tier === "same_region" ? 2
    : 4;
  const livePoolPenalty: 0 | 1 = !input.holdsReadyStock && input.tier !== "repeat" && input.isMpLivePool ? 1 : 0;
  const affinityRank: 0 | 1 | 2 = input.holdsReadyStock
    ? 2
    : input.sameBuyer ? 0
    : input.sameSku ? 1
    : 2;
  return [
    input.priorAccepted ? 1 : 0,
    baseTier,
    livePoolPenalty,
    affinityRank,
    input.freightTieBreak,
    -input.creditScore,
  ];
}
export function compareDispatchRankTuples(a: DispatchCandidateRankTuple, b: DispatchCandidateRankTuple): number {
  for (let i = 0; i < 6; i++) {
    const diff = a[i]! - b[i]!;
    if (diff !== 0) return diff;
  }
  return 0;
}
interface ScoredCandidate {
  weaver: UserDoc; tier: DispatchOfferDoc["matchTier"]; rankTuple: DispatchCandidateRankTuple;
  isStockReuse: boolean; usesPaidReservation: boolean; stockDocId?: WeaverStockId;
}
interface ChannelDispatchPolicy {
  readonly channel: OrderPackageDoc["channel"];
  readonly horizonDays: number;
  readonly horizonDates: ReadonlySet<string>;
  readonly candidates: readonly PreparedWeaver[];
  readonly grossBudgetOf: (c: PreparedWeaver) => number;
  readonly maxNoRestBudgetOf: (c: PreparedWeaver) => number;
  readonly hasLivePoolPenalty: (w: UserDoc) => boolean;
  readonly isPotentialWeaver: (w: UserDoc, pkg: OrderPackageDoc) => boolean;
  readonly isTheoreticalChannelReady: (w: UserDoc, pkg: OrderPackageDoc) => boolean;
  readonly isPendingSyncWeaver: (w: UserDoc, pkg: OrderPackageDoc) => boolean;
}
const isLiveAutoPickupForShop = (w: UserDoc, pkg: Pick<OrderPackageDoc, "doudianShopId">): boolean =>
  w.pool === "live"
  && (w.shippingMode ?? "auto_pickup") === "auto_pickup"
  && normalizeDoudianShopId(w.doudianShopId) === normalizeDoudianShopId(pkg.doudianShopId);
const isChannelOfferEligible = (w: UserDoc, p: Pick<OrderPackageDoc, "channel" | "doudianShopId">): boolean =>
  p.channel === "mp_wechat" ? true
    : p.channel === "douyin_online" ? isDoudianDispatchEligibleWeaver(w, normalizeDoudianShopId(p.doudianShopId), { ignoreAcceptingOrders: true })
    : false;
const isCasAbort = (err: unknown): boolean => err instanceof TxAbortSentinel || (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT);
async function acquireDispatchTickLock(db: DbAdapter, holderId: string, now: number): Promise<boolean> {
  const res = await acquireConfigLease<DispatchTickLockDoc>(db, {
    key: DISPATCH_TICK_LOCK_ID,
    holderId,
    ttlMs: DISPATCH_TICK_LOCK_TTL_MS,
    nowUtcMs: now,
    buildDoc: (_prev, { holderId: h, expiresAt }) => ({ _id: DISPATCH_TICK_LOCK_ID, holderId: h, expiresAt, value: { holderId: h, expiresAt }, updatedBy: "dispatch_tick", updatedAt: now }),
  });
  return res.acquired;
}
async function releaseDispatchTickLock(db: DbAdapter, holderId: string, now: number): Promise<void> {
  let released = false;
  let releaseErr: string | undefined;
  try {
    released = (await releaseConfigLease<DispatchTickLockDoc>(db, {
      key: DISPATCH_TICK_LOCK_ID,
      holderId,
      nowUtcMs: now,
      buildDoc: () => ({ _id: DISPATCH_TICK_LOCK_ID, holderId: "", expiresAt: 0, value: { holderId: "", expiresAt: 0 }, updatedBy: "dispatch_tick", updatedAt: now }),
    })).released;
  } catch (err: unknown) {
    releaseErr = err instanceof Error ? err.message : String(err);
  }
  if (!released) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "releaseDispatchTickLock.missed", holderId, ...(releaseErr ? { error: releaseErr } : {}) }));
}
const EMPTY_ORDER_IDS_HOLD_REASON = "包裹关联子订单列表为空（orderIds 为空），已拦截自动派单并转人工核查";
const normalizeOrderIdList = (ids: unknown): string[] =>
  Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim()) : [];
const hasEmptyOrderIds = (pkg: OrderPackageDoc): boolean => normalizeOrderIdList(pkg.orderIds).length === 0;
async function emitDispatchPkgAlert(db: DbAdapter, pkg: OrderPackageDoc, p: { ticketId: string; alertId: string; scene: string; reason: string; contentPrefix: string; contentSuffix: string; now: number }): Promise<void> {
  const safeExternalOrderIds = Array.isArray(pkg.externalOrderIds) ? pkg.externalOrderIds : [];
  const label = safeExternalOrderIds.join("/") || normalizeOrderIdList(pkg.orderIds).join("/") || "无关联订单号";
  await ensureIdempotentAlertTicket(db, { _id: p.ticketId, userId: "admin", role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs: p.now, alertSeverity: "critical", content: `包裹 ${pkg._id}（订单 ${label}）${p.contentPrefix}${p.reason}${p.contentSuffix}` });
  await emitAdminSystemAlert(db, { alertId: p.alertId, scene: p.scene, nowUtcMs: p.now, payload: { packageId: pkg._id, externalOrderIds: safeExternalOrderIds, reason: p.reason } });
}
const emitDispatchHoldAlert = (db: DbAdapter, pkg: OrderPackageDoc, reason: string, now: number) => emitDispatchPkgAlert(db, pkg, {
  ticketId: pkg.lastManualResetAttempt ? `tkt_dispatch_hold_${pkg._id}_r${pkg.lastManualResetAttempt}` : `tkt_dispatch_hold_${pkg._id}`,
  alertId: `alert_dispatch_hold_${pkg._id}_${pkg.attemptCount}`, scene: "dispatch_manual_hold", reason,
  contentPrefix: "无法自动匹配织女已转人工挂起：", contentSuffix: "，请运营人工拆单或改派", now,
});
function resolveDispatchWindowStartUtcMs(nowUtcMs: number, startHHMM: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(startHHMM.trim());
  if (!m) return 0;
  const hh = Number(m[1]), mm = Number(m[2]);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) return 0;
  const cst = toCstDate(nowUtcMs);
  const dayStartUtc = Date.UTC(cst.getUTCFullYear(), cst.getUTCMonth(), cst.getUTCDate()) - CST_OFFSET_MS;
  return dayStartUtc + (hh * 60 + mm) * MINUTE_MS;
}
const isStaleOffer = (pkg: OrderPackageDoc | null | undefined, off: DispatchOfferDoc): boolean =>
  !pkg || pkg.status !== "offered" || pkg.assignedWeaverId !== off.weaverId || pkg.attemptCount !== off.attemptNo;
const sumReservedForPkg = (st: WeaverStockDoc, orderSet: ReadonlySet<string>, pkgId: string): number =>
  st.reservations.reduce((s, r) => s + (orderSet.has(r.orderId) || r.packageId === pkgId ? r.qty : 0), 0);
async function revertOfferedPackageToWaiting(
  tx: TxDbAdapter, offer: DispatchOfferDoc, pkg: OrderPackageDoc, offerTo: "rejected" | "cancelled" | "timeout", now: number, strictPkgConflictMsg?: string,
): Promise<OrderPackageDoc | null> {
  if (!(await revokePackageActiveOfferTx(tx, pkg._id, offerTo, now, { expectedAttemptNo: pkg.attemptCount, expectedWeaverId: offer.weaverId, expectedVersion: offer.version })).revoked) {
    if (strictPkgConflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
    return null;
  }
  const pTr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", UNASSIGN_OFFERED_PATCH, now);
  if (!pTr.moved || !pTr.doc) {
    if (strictPkgConflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, strictPkgConflictMsg);
    throw new TxAbortSentinel();
  }
  await releasePackageStockReservationsTx(tx, pkg, now, offer.weaverId);
  return pTr.doc;
}
async function holdPackageAndReleaseStockTx(
  db: DbAdapter,
  pkg: OrderPackageDoc,
  opts: { expectedStatus: "confirming" | "waiting_dispatch"; requireSameVersion: boolean; requireEmptyOrderIds?: boolean; now: number },
): Promise<boolean> {
  const preStockIds = await findStockDocIdsForOrderOrPackage(db, { orderIds: normalizeOrderIdList(pkg.orderIds), packageId: pkg._id });
  let heldOrderIds: string[] | null = null;
  try {
    heldOrderIds = await db.transaction(async (tx) => {
      const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!freshPkg || freshPkg.status !== opts.expectedStatus || hasActiveAftersaleFreeze(freshPkg)) return null;
      if (opts.requireSameVersion && freshPkg.version !== pkg.version) return null;
      if (opts.requireEmptyOrderIds && !hasEmptyOrderIds(freshPkg)) return null;
      const freshOrderIds = normalizeOrderIdList(freshPkg.orderIds);
      const stockDocIds = new Set<WeaverStockId>(preStockIds);
      if (freshPkg.reservedStockDocId) stockDocIds.add(freshPkg.reservedStockDocId);
      if (freshPkg.isReadyStockReuse && freshPkg.assignedWeaverId) {
        for (const item of freshPkg.itemsSnapshot) stockDocIds.add(weaverStockId(freshPkg.assignedWeaverId, item.skuCode));
      }
      if (freshOrderIds.length > 0) {
        for (const ord of (await getManyByIds<OrderDoc>(tx, COLLECTIONS.ORDERS, freshOrderIds.map((id) => asOrderId(id)))).values()) {
          if (ord.reservedStockDocId) stockDocIds.add(ord.reservedStockDocId);
        }
      }
      await releaseStockReservationByIdsTx(tx, { stockDocIds: [...stockDocIds], orderIds: freshOrderIds, packageId: freshPkg._id, nowUtcMs: opts.now });
      const hasStockPtr = Boolean(freshPkg.isReadyStockReuse || freshPkg.reservedStockDocId);
      const hasRemaining = hasStockPtr && stockDocIds.size > 0 && [...(await getManyByIds<WeaverStockDoc>(tx, COLLECTIONS.WEAVER_STOCK, [...stockDocIds])).values()]
        .some((st) => st.reservations.some((r) => r.packageId === freshPkg._id || String(r.orderId) === freshPkg._id));
      const clearStockPatch = {
        ...(hasStockPtr && !hasRemaining ? { isReadyStockReuse: false, reservedStockDocId: undefined } : {}),
        ...(Array.isArray(freshPkg.orderIds) ? {} : { orderIds: [] }),
      };
      if (!(await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, "manual_hold", clearStockPatch, opts.now)).moved) throw new TxAbortSentinel();
      return freshOrderIds;
    });
  } catch (err: unknown) {
    if (isCasAbort(err)) return false;
    throw err;
  }
  if (!heldOrderIds) return false;
  const leftoverIds = await findStockDocIdsForOrderOrPackage(db, { orderIds: heldOrderIds, packageId: pkg._id });
  if (leftoverIds.length > 0) {
    await db.transaction(async (tx) => {
      const live = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (!live || live.status !== "manual_hold") return;
      await releaseStockReservationByIdsTx(tx, { stockDocIds: leftoverIds, orderIds: heldOrderIds!, packageId: pkg._id, nowUtcMs: opts.now });
    });
  }
  return true;
}
async function notifyWeaverEvent(
  db: DbAdapter,
  notifyPort: NotificationPort | undefined,
  opts: {
    weaver: UserDoc | null | undefined; scene: string; packageId: string;
    subscribeTemplateId?: string; page: string; subscribeData: Record<string, { value: string }>;
    smsTemplateCode: string; smsParams: Record<string, string>; nowUtcMs: number;
  },
): Promise<{ delivered: boolean; error?: string }> {
  if (!notifyPort || !opts.weaver) return { delivered: false };
  let delivered = false;
  let channel: "subscribe" | "sms" = "subscribe";
  let lastError: string | undefined;
  const tplId = opts.subscribeTemplateId?.trim() || "";
  if (opts.weaver.weaverOpenid && tplId && !tplId.includes("PLACEHOLDER")) {
    try {
      delivered = Boolean((await notifyPort.sendMiniProgramSubscribe({ app: "mp-weaver", openid: opts.weaver.weaverOpenid, templateId: tplId, page: opts.page, data: opts.subscribeData })).delivered);
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  if (!delivered && opts.weaver.phone) {
    channel = "sms";
    try {
      const smsRes = await notifyPort.sendUrgentSms({ phone: opts.weaver.phone, templateCode: opts.smsTemplateCode, params: opts.smsParams });
      delivered = smsRes.delivered !== false;
    } catch (err: unknown) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  if (delivered) {
    await db.insert<NotificationDoc>(COLLECTIONS.NOTIFICATIONS, {
      _id: newNotificationId(), userId: opts.weaver._id, channel, scene: opts.scene, status: "sent",
      payload: { packageId: opts.packageId }, createdAt: opts.nowUtcMs, updatedAt: opts.nowUtcMs,
    });
  }
  return { delivered, ...(lastError ? { error: lastError } : {}) };
}
interface DispatchPoolTickParams {
  nowUtcMs?: number; mpHorizonDays?: number; liveHorizonDays?: number; dispatchWindow?: { start: string; end: string };
  maxSimultaneousOffersPerWeaver?: number; maxDispatchAttempts?: number; maxWaitingPerTick?: number; offerWindowMin?: number;
  notifyPort?: NotificationPort;
}
interface DispatchPoolTickResult {
  promotedConfirming: number; dispatchedCount: number; movedToManualHold: number; outsideDispatchWindow?: boolean; lockContended?: boolean;
}
export async function dispatchPoolTick(db: DbAdapter, params: DispatchPoolTickParams = {}): Promise<DispatchPoolTickResult> {
  const now = params.nowUtcMs ?? Date.now();
  const lockHolderId = `dtl_${now}_${crypto.randomBytes(4).toString("hex")}`;
  if (!(await acquireDispatchTickLock(db, lockHolderId, now))) {
    return { promotedConfirming: 0, dispatchedCount: 0, movedToManualHold: 0, lockContended: true };
  }
  try {
    return await dispatchPoolTickLocked(db, params, now);
  } finally {
    await releaseDispatchTickLock(db, lockHolderId, now);
  }
}
async function dispatchPoolTickLocked(db: DbAdapter, params: DispatchPoolTickParams, now: number): Promise<DispatchPoolTickResult> {
  const mpHorizon = params.mpHorizonDays ?? 3, liveHorizon = params.liveHorizonDays ?? 5;
  const maxOffersPerWeaver = params.maxSimultaneousOffersPerWeaver ?? 3, maxAttempts = params.maxDispatchAttempts ?? 5, maxWaiting = params.maxWaitingPerTick ?? DEFAULT_MAX_WAITING_PER_TICK;
  const baseOfferWindowMin = typeof params.offerWindowMin === "number" && Number.isSafeInteger(params.offerWindowMin) && params.offerWindowMin >= 15 && params.offerWindowMin <= 60 ? params.offerWindowMin : 60;
  const todayCstYmd = formatCstYmd(now);
  const faultTracker = new BatchSystemicFaultTracker();
  let promotedConfirming = 0, dispatchedCount = 0, movedToManualHold = 0;
  await resumeExpiredTimedPauses(db, now);
  const isDispatchEligiblePkg = (pkg: OrderPackageDoc): boolean => !hasActiveAftersaleFreeze(pkg);
  const confirming = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "confirming", dispatchableAt: { $lte: now } }, isDispatchEligiblePkg, { orderBy: { field: "dispatchableAt", direction: "asc" }, limit: maxWaiting });
  await runBounded(confirming, BATCH_CONCURRENCY, async (pkg) => {
    const step = await runQuarantinedEntityStep({
      db, service: "dispatch", operation: "promote_confirming", entityId: pkg._id, packageId: pkg._id, nowUtcMs: now, tracker: faultTracker,
      onHoldPackage: (reason) => tryHoldUnpickedPackageForQuarantine(db, pkg._id, reason, now),
    }, async () => {
      if (!isDispatchEligiblePkg(pkg)) return;
      if (hasEmptyOrderIds(pkg)) {
        if (await holdPackageAndReleaseStockTx(db, pkg, { expectedStatus: "confirming", requireSameVersion: true, requireEmptyOrderIds: true, now })) {
          movedToManualHold++;
          await emitDispatchHoldAlert(db, pkg, EMPTY_ORDER_IDS_HOLD_REASON, now);
        }
        return;
      }
      if ((await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", undefined, now)).moved) promotedConfirming++;
    });
    if (step.status === "quarantined" && step.heldPackage) movedToManualHold++;
  });
  if (params.dispatchWindow && !isWithinDispatchWindowCst(now, params.dispatchWindow.start, params.dispatchWindow.end)) {
    return { promotedConfirming, dispatchedCount: 0, movedToManualHold, outsideDispatchWindow: true };
  }
  const waiting = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "waiting_dispatch", dispatchableAt: { $lte: now } }, isDispatchEligiblePkg);
  if (waiting.length === 0) return { promotedConfirming, dispatchedCount: 0, movedToManualHold };
  const exhausted: OrderPackageDoc[] = [], allDispatchable: OrderPackageDoc[] = [];
  for (const pkg of waiting) if (isDispatchEligiblePkg(pkg)) (pkg.attemptCount - (pkg.lastManualResetAttempt ?? 0) >= maxAttempts ? exhausted : allDispatchable).push(pkg);
  await runBounded(exhausted, BATCH_CONCURRENCY, async (pkg) => {
    const step = await runQuarantinedEntityStep({
      db, service: "dispatch", operation: "hold_exhausted", entityId: pkg._id, packageId: pkg._id, nowUtcMs: now, tracker: faultTracker,
      onHoldPackage: (reason) => tryHoldUnpickedPackageForQuarantine(db, pkg._id, reason, now),
    }, async () => {
      if (await holdPackageAndReleaseStockTx(db, pkg, { expectedStatus: "waiting_dispatch", requireSameVersion: true, now })) {
        movedToManualHold++;
        await emitDispatchHoldAlert(db, pkg, `连续 ${pkg.attemptCount - (pkg.lastManualResetAttempt ?? 0)} 次派单均未成单（已达上限 ${maxAttempts} 次）`, now);
      }
    });
    if (step.status === "quarantined" && step.heldPackage) movedToManualHold++;
  });
  if (allDispatchable.length === 0) return { promotedConfirming, dispatchedCount: 0, movedToManualHold };
  allDispatchable.sort((a, b) =>
    (isUrgentBreakRegionProtect(a, now) ? 0 : 1) - (isUrgentBreakRegionProtect(b, now) ? 0 : 1) ||
    (a.promisedShipDeadlineAt ?? Number.MAX_SAFE_INTEGER) - (b.promisedShipDeadlineAt ?? Number.MAX_SAFE_INTEGER) ||
    a.dispatchableAt - b.dispatchableAt,
  );
  const waitingSkus = [...new Set(allDispatchable.flatMap((p) => p.itemsSnapshot.map((i) => i.skuCode)))];
  const retryPkgIds = allDispatchable.filter((p) => p.attemptCount > 0).map((p) => p._id);
  const [allApprovedWeavers, activePkgs, styleMap, relevantOffers, relevantStocks, recentShipments] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.DISPATCH_WEAVER_IN_HAND } }),
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, waitingSkus.map((s) => asSkuCode(s))),
    retryPkgIds.length > 0 ? findWhereChunked<DispatchOfferDoc>(db, COLLECTIONS.DISPATCH_OFFERS, "packageId", retryPkgIds) : Promise.resolve([] as DispatchOfferDoc[]),
    findWhereChunked<WeaverStockDoc>(db, COLLECTIONS.WEAVER_STOCK, "skuCode", waitingSkus),
    db.findWhere<ShipmentDoc>(COLLECTIONS.SHIPMENTS, { fulfillMode: "douyin_online", shippingCostFen: { $gt: 0 } }, (s) => s.status !== "cancelled", { orderBy: { field: "updatedAt", direction: "desc" }, limit: 500 }),
  ]);
  const weavers = allApprovedWeavers.filter((w) => w.acceptingOrders);
  const weaverSendAddrs = allApprovedWeavers.length > 0
    ? await findWhereChunked<AddressDoc>(db, COLLECTIONS.ADDRESSES, "ownerUserId", allApprovedWeavers.map((w) => w._id), { type: "weaver_send" })
    : [];
  const addrsByWeaver = new Map<string, AddressDoc[]>();
  for (const a of weaverSendAddrs) pushToMapList(addrsByWeaver, a.ownerUserId, a);
  const antiSelfTokensByWeaver = new Map<string, ReadonlySet<string>>();
  for (const w of allApprovedWeavers) antiSelfTokensByWeaver.set(w._id, buildWeaverAntiSelfTokens(w, addrsByWeaver.get(w._id) ?? []));
  const enrollmentSkus = allApprovedWeavers.length > 0 ? waitingSkus.filter((sku) => styleMap.get(sku)?.requiresEnrollment) : [];
  const enrollments = enrollmentSkus.length > 0 ? await findWhereChunked<StyleEnrollmentDoc>(db, COLLECTIONS.STYLE_ENROLLMENTS, "skuCode", enrollmentSkus, { status: "certified" }) : [];
  const { byWeaver: certifiedByWeaver } = indexCertifiedEnrollments(enrollments);
  const { backlogByWeaver, stalledWeavers, pendingOfferCountByWeaver } = summarizeWeaverBacklog(activePkgs.filter((p) => p.status === "offered" || p.status === "making" || p.status === "photo_review"));
  const activeWeaversByMergeKey = new Map<string, Set<string>>(), activeSkusByWeaver = new Map<string, Set<string>>();
  for (const ap of activePkgs) {
    if (!ap.assignedWeaverId) continue;
    if (ap.mergeKey) addToMapSet(activeWeaversByMergeKey, ap.mergeKey, ap.assignedWeaverId);
    for (const item of ap.itemsSnapshot) addToMapSet(activeSkusByWeaver, ap.assignedWeaverId, item.skuCode);
  }
  const freightAvgByWeaverProv = new Map<string, number>();
  const pricedShips = recentShipments.filter((s) => s.status !== "cancelled" && typeof s.shippingCostFen === "number" && s.shippingCostFen > 0);
  if (pricedShips.length > 0) {
    const shipPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pricedShips.map((s) => s.packageId));
    const accum = new Map<string, { sum: number; cnt: number }>();
    for (const s of pricedShips) {
      const sp = shipPkgMap.get(s.packageId);
      if (!sp?.assignedWeaverId || !sp.buyerProvince) continue;
      const key = `${sp.assignedWeaverId}::${normalizeProvinceBase(sp.buyerProvince)}`, prev = accum.get(key) ?? { sum: 0, cnt: 0 };
      prev.sum += s.shippingCostFen!; prev.cnt += 1; accum.set(key, prev);
    }
    for (const [k, v] of accum.entries()) freightAvgByWeaverProv.set(k, Math.round(v.sum / v.cnt));
  }
  const offersByPkg = new Map<string, DispatchOfferDoc[]>();
  for (const off of relevantOffers) pushToMapList(offersByPkg, off.packageId, off);
  const stockBySkuAndWeaver = new Map<string, Map<string, WeaverStockDoc>>(), freeStockByDocId = new Map<string, number>(), paidReservedStocksBySku = new Map<string, WeaverStockDoc[]>();
  for (const s of relevantStocks) {
    (stockBySkuAndWeaver.get(s.skuCode) ?? stockBySkuAndWeaver.set(s.skuCode, new Map()).get(s.skuCode)!).set(s.weaverId, s);
    freeStockByDocId.set(s._id, s.availableQty);
    if (s.reservedQty > 0 && s.reservations.some((r) => r.paid)) pushToMapList(paidReservedStocksBySku, s.skuCode, s);
  }
  for (const ap of activePkgs) {
    if (ap.status !== "offered" || !ap.isReadyStockReuse || !ap.assignedWeaverId) continue;
    const apOrderSet = new Set(ap.orderIds);
    for (const item of ap.itemsSnapshot) {
      const st = stockBySkuAndWeaver.get(item.skuCode)?.get(ap.assignedWeaverId);
      if (!st) continue;
      const unreserved = Math.max(0, item.qty - sumReservedForPkg(st, apOrderSet, ap._id));
      if (unreserved > 0) freeStockByDocId.set(st._id, Math.max(0, (freeStockByDocId.get(st._id) ?? 0) - unreserved));
    }
  }
  const mpHorizonDates = buildHorizonDateSet(now, mpHorizon);
  const liveHorizonDates = mpHorizon === liveHorizon ? mpHorizonDates : buildHorizonDateSet(now, liveHorizon);
  const allPrepared: PreparedWeaver[] = [], livePrepared: PreparedWeaver[] = [];
  for (const w of weavers) {
    if (!isCapacityEligibleWeaver(w, now) || (w.pauseUntil && w.pauseUntil > now) || stalledWeavers.has(w._id) || (w.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) continue;
    const capInput = toCapacityWeaverInput(w, 0);
    const noRestCapInput = { ...capInput, restDays: [] };
    const grossBudgetMp = computeWeaverFreeMin(capInput, { nowUtcMs: now, horizonDays: mpHorizon, precomputedHorizonDates: mpHorizonDates });
    const grossBudgetLive = mpHorizon === liveHorizon ? grossBudgetMp : computeWeaverFreeMin(capInput, { nowUtcMs: now, horizonDays: liveHorizon, precomputedHorizonDates: liveHorizonDates });
    const maxNoRestBudgetMp = computeWeaverFreeMin(noRestCapInput, { nowUtcMs: now, horizonDays: mpHorizon, precomputedHorizonDates: mpHorizonDates });
    const maxNoRestBudgetLive = mpHorizon === liveHorizon ? maxNoRestBudgetMp : computeWeaverFreeMin(noRestCapInput, { nowUtcMs: now, horizonDays: liveHorizon, precomputedHorizonDates: liveHorizonDates });
    const provinceNorm = normalizeProvinceBase(w.cityQuotaKey?.split("-")[0] ?? "");
    const prepared: PreparedWeaver = { weaver: w, provinceNorm, grossBudgetMp, grossBudgetLive, maxNoRestBudgetMp, maxNoRestBudgetLive, certifiedSet: certifiedByWeaver.get(w._id), antiSelfTokens: antiSelfTokensByWeaver.get(w._id) ?? new Set() };
    allPrepared.push(prepared);
    if (isDoudianDispatchEligibleWeaver(w)) livePrepared.push(prepared);
  }
  const channelPolicies: Record<OrderPackageDoc["channel"], ChannelDispatchPolicy> = {
    mp_wechat: {
      channel: "mp_wechat", horizonDays: mpHorizon, horizonDates: mpHorizonDates, candidates: allPrepared,
      grossBudgetOf: (c) => c.grossBudgetMp, maxNoRestBudgetOf: (c) => c.maxNoRestBudgetMp,
      hasLivePoolPenalty: (w) => w.pool === "live",
      isPotentialWeaver: () => true, isTheoreticalChannelReady: () => true, isPendingSyncWeaver: () => false,
    },
    douyin_online: {
      channel: "douyin_online", horizonDays: liveHorizon, horizonDates: liveHorizonDates, candidates: livePrepared,
      grossBudgetOf: (c) => c.grossBudgetLive, maxNoRestBudgetOf: (c) => c.maxNoRestBudgetLive,
      hasLivePoolPenalty: () => false,
      isPotentialWeaver: isLiveAutoPickupForShop,
      isTheoreticalChannelReady: (w, p) => isLiveAutoPickupForShop(w, p) && (w.doudianAddrSyncState === "synced" || w.doudianAddrSyncState === "dirty_addr_changed"),
      isPendingSyncWeaver: (w, p) => isLiveAutoPickupForShop(w, p) && w.doudianAddrSyncState === "pending_sync",
    },
  };
  interface PlannedDispatch {
    pkg: OrderPackageDoc; pkgOrderSet: Set<string>; singleItem: OrderPackageDoc["itemsSnapshot"][number] | null;
    channelPolicy: ChannelDispatchPolicy; requiredEnrollmentSkus: readonly string[]; plannedBacklogAfter: number;
    chosen: { weaver: UserDoc; tier: DispatchOfferDoc["matchTier"]; isStockReuse: boolean; usesPaidReservation: boolean; stockDocId?: WeaverStockId };
    nextAttempt: number; offerDoc: DispatchOfferDoc;
  }
  const windowStartMs = params.dispatchWindow ? resolveDispatchWindowStartUtcMs(now, params.dispatchWindow.start) : 0;
  const plannedDispatches: PlannedDispatch[] = [];
  const holdPlans: Array<{ pkg: OrderPackageDoc; reason: string }> = [];
  const waitAlertPlans: Array<{ pkg: OrderPackageDoc; reason: string }> = [];
  const checkReadyStock = (
    wId: string, pkg: OrderPackageDoc, pkgOrderSet: ReadonlySet<string>,
    singleItem: OrderPackageDoc["itemsSnapshot"][number] | null,
    skuStockByWeaver: Map<string, WeaverStockDoc> | undefined,
  ) => {
    const st = skuStockByWeaver?.get(wId);
    if (st && singleItem) {
      const reserved = st.reservedQty > 0 && st.reservations.length > 0 ? sumReservedForPkg(st, pkgOrderSet, pkg._id) : 0;
      if (reserved >= singleItem.qty) return { holdsReadyStock: true, usesPaidReservation: true, stockDocId: st._id };
      if ((freeStockByDocId.get(st._id) ?? 0) >= singleItem.qty) return { holdsReadyStock: true, usesPaidReservation: false, stockDocId: st._id };
    }
    return { holdsReadyStock: false, usesPaidReservation: false, stockDocId: undefined };
  };
  for (const pkg of allDispatchable) {
    if (hasEmptyOrderIds(pkg)) {
      holdPlans.push({ pkg, reason: EMPTY_ORDER_IDS_HOLD_REASON });
      continue;
    }
    if (plannedDispatches.length >= maxWaiting) break;
    const resetBaseline = pkg.lastManualResetAttempt ?? 0, channelPolicy = channelPolicies[pkg.channel];
    if (!channelPolicy) {
      holdPlans.push({ pkg, reason: `未知派单渠道 (${String(pkg.channel)})` });
      continue;
    }
    const buyerRegion = tryInferRegionFromProvince(pkg.buyerProvince), buyerProvNorm = normalizeProvinceBase(pkg.buyerProvince), pkgOrderSet = new Set(pkg.orderIds);
    const rejectedOrExpired = new Set<string>(), priorAccepted = new Set<string>();
    for (const off of offersByPkg.get(pkg._id) ?? []) {
      if (off.attemptNo <= resetBaseline) continue;
      if (off.status === "rejected" || off.status === "timeout") rejectedOrExpired.add(off.weaverId);
      else if (off.status === "accepted") priorAccepted.add(off.weaverId);
    }
    const requiredEnrollmentSkus = pkg.itemsSnapshot.filter((i) => styleMap.get(i.skuCode)?.requiresEnrollment).map((i) => i.skuCode);
    const singleItem = pkg.itemsSnapshot.length === 1 ? pkg.itemsSnapshot[0]! : null;
    const skuStockByWeaver = singleItem ? stockBySkuAndWeaver.get(singleItem.skuCode) : undefined;
    const isReadyStockOnly = pkg.isReadyStockReuse || (pkg.itemsSnapshot.length > 0 && pkg.itemsSnapshot.every((i) => i.saleType === "ready_stock"));
    const sameBuyerWeavers = pkg.mergeKey ? activeWeaversByMergeKey.get(pkg.mergeKey) : undefined;
    const pkgSkus = pkg.itemsSnapshot.map((i) => i.skuCode);
    const hasAllEnrollments = (wId: string): boolean => {
      if (requiredEnrollmentSkus.length === 0) return true;
      const c = certifiedByWeaver.get(wId);
      return Boolean(c && requiredEnrollmentSkus.every((sku) => c.has(sku)));
    };
    const eligibleForPkg: Array<{ cand: PreparedWeaver; holdsReadyStock: boolean; usesPaidReservation: boolean; stockDocId?: WeaverStockId }> = [];
    for (const cand of channelPolicy.candidates) {
      const restingToday = Array.isArray(cand.weaver.restDays) && cand.weaver.restDays.includes(todayCstYmd);
      const rawStockInfo = checkReadyStock(cand.weaver._id, pkg, pkgOrderSet, singleItem, skuStockByWeaver);
      const stockInfo = restingToday ? { holdsReadyStock: false, usesPaidReservation: false, stockDocId: undefined } : rawStockInfo;
      if (isReadyStockOnly && !stockInfo.holdsReadyStock) continue;
      if (!isWeaverReadyForPackage(cand.weaver, pkg, {
        nowUtcMs: now, isStalledHead: false, certifiedStyleCodes: cand.certifiedSet,
        requiredEnrollmentSkus: requiredEnrollmentSkus.length > 0 ? requiredEnrollmentSkus : undefined, skipEnrollmentCheck: stockInfo.holdsReadyStock,
        weaverAntiSelfTokens: cand.antiSelfTokens,
      })) continue;
      eligibleForPkg.push({ cand, ...stockInfo });
    }
    const remainingEligible = eligibleForPkg.filter(({ cand }) => !rejectedOrExpired.has(cand.weaver._id));
    const hasEligibleLocalOrRegion = remainingEligible.some(({ cand, holdsReadyStock }) => {
      const isLocalOrRegion = Boolean(cand.provinceNorm && buyerProvNorm && cand.provinceNorm === buyerProvNorm) || (buyerRegion !== undefined && cand.weaver.regionCode === buyerRegion);
      if (!isLocalOrRegion) return false;
      return holdsReadyStock || (pkg.totalMin > 0 && channelPolicy.grossBudgetOf(cand) >= pkg.totalMin);
    });
    const inRegionProtectWindow = Boolean(pkg.regionProtectUntilAt && now < pkg.regionProtectUntilAt && !isUrgentBreakRegionProtect(pkg, now)) && hasEligibleLocalOrRegion;
    let chosen: ScoredCandidate | null = null;
    for (const { cand, holdsReadyStock, usesPaidReservation, stockDocId } of remainingEligible) {
      const w = cand.weaver;
      if ((pendingOfferCountByWeaver.get(w._id) ?? 0) >= maxOffersPerWeaver) continue;
      if (!holdsReadyStock && (pkg.totalMin <= 0 || Math.max(0, channelPolicy.grossBudgetOf(cand) - (backlogByWeaver.get(w._id) ?? 0)) < pkg.totalMin)) continue;
      let tier: DispatchOfferDoc["matchTier"] = "national";
      if (pkg.preferredWeaverId && w._id === pkg.preferredWeaverId) tier = "repeat";
      else if (holdsReadyStock) tier = "stock";
      else if (cand.provinceNorm && buyerProvNorm && buyerProvNorm === cand.provinceNorm) tier = "same_province";
      else if (buyerRegion !== undefined && w.regionCode === buyerRegion) tier = "same_region";
      if (inRegionProtectWindow && tier === "national") continue;
      const freightTieBreak = buyerProvNorm ? (freightAvgByWeaverProv.get(`${w._id}::${buyerProvNorm}`) ?? Number.MAX_SAFE_INTEGER) : Number.MAX_SAFE_INTEGER;
      const rankTuple = computeDispatchCandidateRankTuple({
        tier,
        holdsReadyStock,
        sameBuyer: Boolean(!holdsReadyStock && sameBuyerWeavers?.has(w._id)),
        sameSku: Boolean(!holdsReadyStock && pkgSkus.some((sku) => activeSkusByWeaver.get(w._id)?.has(sku))),
        isMpLivePool: channelPolicy.hasLivePoolPenalty(w),
        priorAccepted: priorAccepted.has(w._id),
        freightTieBreak,
        creditScore: w.creditScore,
      });
      if (!chosen || compareDispatchRankTuples(rankTuple, chosen.rankTuple) < 0) {
        chosen = { weaver: w, tier, rankTuple, isStockReuse: holdsReadyStock, usesPaidReservation, stockDocId };
      }
    }
    if (!chosen) {
      let hasTheoreticalReadyStock = false;
      const theoreticalPool = allApprovedWeavers.filter((w) => {
        if (rejectedOrExpired.has(w._id) || !channelPolicy.isTheoreticalChannelReady(w, pkg)) return false;
        const holdsStock = checkReadyStock(w._id, pkg, pkgOrderSet, singleItem, skuStockByWeaver).holdsReadyStock;
        if (isReadyStockOnly && !holdsStock) return false;
        if (!isCapacityEligibleWeaver(w, now, pkg.buyerUserId) || (w.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) return false;
        if (hasAntiSelfTokenOverlap(antiSelfTokensByWeaver.get(w._id), pkg.buyerAntiSelfTokens)) return false;
        if (!holdsStock && !hasAllEnrollments(w._id)) return false;
        if (holdsStock) hasTheoreticalReadyStock = true;
        return true;
      });
      const hasEligibleReadyStock = hasTheoreticalReadyStock
        || remainingEligible.some(({ holdsReadyStock }) => holdsReadyStock)
        || Boolean(pkg.isReadyStockReuse && pkg.reservedStockDocId && relevantStocks.some((s) =>
          s._id === pkg.reservedStockDocId && !rejectedOrExpired.has(s.weaverId) && sumReservedForPkg(s, pkgOrderSet, pkg._id) > 0,
        ));
      const hasPotentialChannelWeaver = allApprovedWeavers.some((w) => channelPolicy.isPotentialWeaver(w, pkg));
      const hasPendingSyncChannelWeaver = allApprovedWeavers.some((w) => channelPolicy.isPendingSyncWeaver(w, pkg) && hasAllEnrollments(w._id));
      if (
        remainingEligible.length === 0
        && theoreticalPool.length === 0
        && !hasEligibleReadyStock
        && !hasPendingSyncChannelWeaver
        && (rejectedOrExpired.size > 0 || requiredEnrollmentSkus.length > 0 || hasPotentialChannelWeaver)
      ) {
        const reason = rejectedOrExpired.size > 0
          ? `合格织女候选池已耗尽（${eligibleForPkg.length} 位合格织女均已拒单或超时）`
          : requiredEnrollmentSkus.length > 0
            ? `暂无已认证织女可接单（需认证款式：${requiredEnrollmentSkus.join("、")}）`
            : "当前全池无符合条件的候选织女，已转人工改派处理";
        holdPlans.push({ pkg, reason });
        continue;
      }
      if (!hasEligibleReadyStock) {
        if (pkg.totalMin <= 0) {
          holdPlans.push({ pkg, reason: `包裹标准工时非法 (${pkg.totalMin})` });
          continue;
        }
        if (remainingEligible.length > 0 || theoreticalPool.length > 0) {
          const maxNoRestBudget = Math.max(
            0,
            ...remainingEligible.map(({ cand }) => channelPolicy.maxNoRestBudgetOf(cand)),
            ...theoreticalPool.map((w) => computeWeaverFreeMin(
              { ...toCapacityWeaverInput(w, 0), acceptingOrders: true, pauseUntil: undefined, restDays: [] },
              { nowUtcMs: now, horizonDays: channelPolicy.horizonDays, precomputedHorizonDates: channelPolicy.horizonDates },
            )),
          );
          if (pkg.totalMin > maxNoRestBudget) {
            holdPlans.push({ pkg, reason: `工时 ${pkg.totalMin} 分钟超出当前池内织女最高预算 ${maxNoRestBudget} 分钟` });
            continue;
          }
        }
      }
      const rawWaitAnchor = pkg.dispatchableAt > 0 ? pkg.dispatchableAt : pkg.updatedAt;
      const waitAnchorMs = windowStartMs > 0 ? Math.max(rawWaitAnchor, windowStartMs) : rawWaitAnchor;
      const waitedOverTwoHours = now - waitAnchorMs >= 2 * HOUR_MS;
      const nearShipDeadline = pkg.promisedShipDeadlineAt !== undefined && pkg.promisedShipDeadlineAt - now < 24 * HOUR_MS;
      if (waitedOverTwoHours || nearShipDeadline) {
        const reasons: string[] = [];
        if (waitedOverTwoHours) reasons.push("待派单滞留已满 2 小时");
        if (nearShipDeadline) reasons.push("距承诺发货截止不足 24 小时");
        waitAlertPlans.push({ pkg, reason: reasons.join("；") });
      }
      continue;
    }
    assertNotSelfOrder(pkg.buyerUserId, chosen.weaver._id, pkg.buyerAntiSelfTokens, antiSelfTokensByWeaver.get(chosen.weaver._id));
    const nextAttempt = pkg.attemptCount + 1;
    const chosenOfferWindowMin = resolveWeaverOfferWindowMin(chosen.weaver.consecutiveTimeouts, baseOfferWindowMin);
    const offerDoc: DispatchOfferDoc = {
      _id: dispatchOfferId(pkg._id, nextAttempt), packageId: pkg._id, attemptNo: nextAttempt, weaverId: chosen.weaver._id,
      matchTier: chosen.tier, status: "pending", offeredAt: now, expireAt: now + chosenOfferWindowMin * MINUTE_MS, yarnAvailabilityConfirmed: false, version: 1,
    };
    pendingOfferCountByWeaver.set(chosen.weaver._id, (pendingOfferCountByWeaver.get(chosen.weaver._id) ?? 0) + 1);
    if (chosen.isStockReuse) {
      if (!chosen.usesPaidReservation && chosen.stockDocId && singleItem) freeStockByDocId.set(chosen.stockDocId, Math.max(0, (freeStockByDocId.get(chosen.stockDocId) ?? 0) - singleItem.qty));
    } else backlogByWeaver.set(chosen.weaver._id, (backlogByWeaver.get(chosen.weaver._id) ?? 0) + pkg.totalMin);
    const plannedBacklogAfter = backlogByWeaver.get(chosen.weaver._id) ?? 0;
    plannedDispatches.push({
      pkg, pkgOrderSet, singleItem, channelPolicy, requiredEnrollmentSkus, plannedBacklogAfter, nextAttempt, offerDoc,
      chosen: { weaver: chosen.weaver, tier: chosen.tier, isStockReuse: chosen.isStockReuse, usesPaidReservation: chosen.usesPaidReservation, ...(chosen.stockDocId ? { stockDocId: chosen.stockDocId } : {}) },
    });
  }
  const dispatchWriteGroups = new Map<string, PlannedDispatch[]>();
  for (const plan of plannedDispatches) pushToMapList(dispatchWriteGroups, plan.chosen.isStockReuse && plan.chosen.stockDocId ? `stock:${plan.chosen.stockDocId}` : `pkg:${plan.pkg._id}`, plan);
  await runBounded([...dispatchWriteGroups.values()], 16, async (group) => {
    for (const { pkg, pkgOrderSet, singleItem, channelPolicy, requiredEnrollmentSkus, plannedBacklogAfter, chosen, nextAttempt, offerDoc } of group) {
      const step = await runQuarantinedEntityStep({
        db, service: "dispatch", operation: "assign_offer", entityId: pkg._id, packageId: pkg._id, nowUtcMs: now, tracker: faultTracker,
        onHoldPackage: (reason) => tryHoldUnpickedPackageForQuarantine(db, pkg._id, reason, now),
      }, async () => {
        try {
          return await db.transaction(async (tx) => {
            const freshWeaver = await tx.get<UserDoc>(COLLECTIONS.USERS, chosen.weaver._id);
            const freshRestingToday = Boolean(freshWeaver && Array.isArray(freshWeaver.restDays) && freshWeaver.restDays.includes(todayCstYmd));
            const freshBudget = freshWeaver && !chosen.isStockReuse
              ? computeWeaverFreeMin(toCapacityWeaverInput(freshWeaver, 0), { nowUtcMs: now, horizonDays: channelPolicy.horizonDays, precomputedHorizonDates: channelPolicy.horizonDates })
              : 0;
            if (
              !freshWeaver
              || (chosen.isStockReuse ? freshRestingToday : freshBudget < plannedBacklogAfter)
              || !isWeaverReadyForPackage(freshWeaver, pkg, {
                nowUtcMs: now, isStalledHead: false,
                certifiedStyleCodes: certifiedByWeaver.get(freshWeaver._id),
                requiredEnrollmentSkus: requiredEnrollmentSkus.length > 0 ? requiredEnrollmentSkus : undefined,
                skipEnrollmentCheck: chosen.isStockReuse,
                weaverAntiSelfTokens: buildWeaverAntiSelfTokens(freshWeaver, addrsByWeaver.get(freshWeaver._id) ?? []),
              })
            ) {
              return false;
            }
            if (singleItem) {
              const staleStockDocIds = (paidReservedStocksBySku.get(singleItem.skuCode) ?? [])
                .filter((s) => s.weaverId !== chosen.weaver._id && s._id !== chosen.stockDocId && s.reservations.some((r) => r.paid && (pkgOrderSet.has(r.orderId) || r.packageId === pkg._id)))
                .map((s) => s._id);
              if (staleStockDocIds.length > 0) {
                await releaseReservationsByDocIdsTx(tx, staleStockDocIds, (r) => pkgOrderSet.has(r.orderId) || r.packageId === pkg._id, now);
              }
            }
            if (chosen.isStockReuse && !chosen.usesPaidReservation && chosen.stockDocId && singleItem) {
              const primaryOrderId = pkg.orderIds[0];
              if (!primaryOrderId) throw new TxAbortSentinel();
              if ((await commitPaidStockReservationStrict(tx, { orderId: primaryOrderId, packageId: pkg._id, stockDocId: chosen.stockDocId, qty: singleItem.qty, nowUtcMs: now })).status === "exhausted") throw new TxAbortSentinel();
            }
            const tr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "offered", {
              assignedWeaverId: chosen.weaver._id, attemptCount: nextAttempt, isReadyStockReuse: chosen.isStockReuse,
              reservedStockDocId: chosen.isStockReuse ? chosen.stockDocId : undefined, reviewMode: resolveEffectiveQcTier(freshWeaver),
            }, now);
            if (!tr.moved || !(await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc)).inserted) throw new TxAbortSentinel();
            return true;
          });
        } catch (err: unknown) {
          if (isCasAbort(err)) return false;
          throw err;
        }
      });
      if (step.status === "quarantined" && step.heldPackage) movedToManualHold++;
      if (step.status !== "ok" || !step.value) continue;
      dispatchedCount++;
      if (params.notifyPort) {
        const skuTitle = pkg.itemsSnapshot[0]?.skuName || pkg.itemsSnapshot[0]?.skuCode || "手工挂件";
          const winMin = Math.max(15, Math.round((offerDoc.expireAt - offerDoc.offeredAt) / MINUTE_MS));
          await notifyWeaverEvent(db, params.notifyPort, {
          weaver: chosen.weaver, scene: "dispatch_offer_assigned", packageId: pkg._id,
          subscribeTemplateId: process.env.WXTZ_WEAVER_OFFER_TPL_ID,
          page: "pages/workbench/index",
          subscribeData: { thing1: { value: skuTitle.slice(0, 20) }, thing2: { value: winMin >= 60 ? "请在1小时内确认接单" : `请在${winMin}分钟内确认接单` } },
          smsTemplateCode: "SMS_WEAVER_DISPATCH_OFFER",
          smsParams: { packageId: pkg._id, skuName: skuTitle.slice(0, 20) },
          nowUtcMs: now,
        });
      }
    }
  });
  await runBounded(holdPlans, BATCH_CONCURRENCY, async ({ pkg, reason }) => {
    const step = await runQuarantinedEntityStep({
      db, service: "dispatch", operation: "apply_hold_plan", entityId: pkg._id, packageId: pkg._id, nowUtcMs: now, tracker: faultTracker,
      onHoldPackage: (qReason) => tryHoldUnpickedPackageForQuarantine(db, pkg._id, qReason, now),
    }, async () => {
      if (!(await holdPackageAndReleaseStockTx(db, pkg, { expectedStatus: "waiting_dispatch", requireSameVersion: false, now }))) return;
      movedToManualHold++;
      await emitDispatchHoldAlert(db, pkg, reason, now);
    });
    if (step.status === "quarantined" && step.heldPackage) movedToManualHold++;
  });
  await runBounded(waitAlertPlans, BATCH_CONCURRENCY, ({ pkg, reason }) => emitDispatchPkgAlert(db, pkg, {
    ticketId: `tkt_dispatch_wait_${pkg._id}`, alertId: `alert_dispatch_wait_${pkg._id}`, scene: "dispatch_wait_alert",
    reason, contentPrefix: "待派预警：", contentSuffix: "，系统仍保留在待派池自动重试派单", now,
  }));
  return { promotedConfirming, dispatchedCount, movedToManualHold };
}
export async function respondDispatchOffer(
  db: DbAdapter, params: { packageId: string; weaverId: string; action: "accept" | "reject"; nowUtcMs?: number },
): Promise<{ status: OrderPackageDoc["status"]; queueSeq?: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkgId = asPackageId(params.packageId), weaverId = asUserId(params.weaverId);
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
  if (!pkg || pkg.status !== "offered" || pkg.assignedWeaverId !== weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "Offer is not currently assigned to this weaver");
  const loadFreshOfferTx = async (tx: TxDbAdapter, conflictMsg: string) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (!freshPkg || freshPkg.status !== "offered" || freshPkg.assignedWeaverId !== weaverId || freshPkg.attemptCount !== pkg.attemptCount) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
    }
    const freshOffer = await tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(freshPkg._id, freshPkg.attemptCount));
    if (!freshOffer || freshOffer.status !== "pending" || freshOffer.weaverId !== weaverId) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
    if (now > freshOffer.expireAt) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已超时失效，无法操作");
    return { freshPkg, freshOffer };
  };
  if (params.action === "reject") {
    return db.transaction(async (tx) => {
      const { freshPkg, freshOffer } = await loadFreshOfferTx(tx, "包裹状态已变化，无法拒单");
      return { status: (await revertOfferedPackageToWaiting(tx, freshOffer, freshPkg, "rejected", now, "包裹状态已变化，无法拒单"))!.status };
    });
  }
  const [preWeaver, weaverSendAddrs] = await Promise.all([
    db.get<UserDoc>(COLLECTIONS.USERS, weaverId),
    pkg.buyerAntiSelfTokens?.length ? db.findWhere<AddressDoc>(COLLECTIONS.ADDRESSES, { ownerUserId: weaverId, type: "weaver_send" }) : Promise.resolve([] as AddressDoc[]),
  ]);
  const assertCanAccept = (w: UserDoc | null, p: OrderPackageDoc, inTx: boolean) => {
    if (hasActiveAftersaleFreeze(p)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可接单");
    if (!w || w.funnelStage !== "approved" || w.exitStatus === "exiting" || w.exitStatus === "exited") {
      throw new AppError(ERROR_CODES.FORBIDDEN, inTx ? "当前织女账号状态已变更，暂不可接单" : w?.funnelStage === "approved" ? "退出中或已退出账号无法接单" : "当前织女账号未处于正式接单状态，无法接单");
    }
    if (w.penaltyPauseUntil !== undefined && w.penaltyPauseUntil > now) throw new AppError(ERROR_CODES.FORBIDDEN, "当前织女账号处于处罚暂停期，暂不可接单");
    if ((w.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) throw new AppError(ERROR_CODES.FORBIDDEN, "当前信用分低于接单门槛，暂不可接单");
    if ((p.buyerUserId && p.buyerUserId === w._id) || hasAntiSelfTokenOverlap(buildWeaverAntiSelfTokens(w, weaverSendAddrs), p.buyerAntiSelfTokens)) {
      throw new AppError(ERROR_CODES.FORBIDDEN, "不能接取本人购买的订单");
    }
    if (!isChannelOfferEligible(w, p)) throw new AppError(ERROR_CODES.FORBIDDEN, "抖店发货地址未同步、地址变更待重登或店铺归属不匹配，暂不可接此单");
  };
  assertCanAccept(preWeaver, pkg, false);
  const result = await db.transaction(async (tx) => {
    const { freshPkg, freshOffer } = await loadFreshOfferTx(tx, "包裹状态已变化（可能已被买家取消），无法接单");
    assertCanAccept(await tx.get<UserDoc>(COLLECTIONS.USERS, weaverId), freshPkg, true);
    if (freshPkg.isReadyStockReuse) {
      const only = freshPkg.itemsSnapshot[0];
      const stockRes = only ? await consumeReadyStockForAcceptedOffer(tx, { weaverId, skuCode: only.skuCode, qty: only.qty, orderIds: freshPkg.orderIds, packageId: freshPkg._id, nowUtcMs: now }) : { consumed: false };
      if (!stockRes.consumed) {
        await revertOfferedPackageToWaiting(tx, freshOffer, freshPkg, "cancelled", now, "包裹状态已变化（可能已被买家取消），无法接单");
        return { status: "waiting_dispatch" as OrderPackageDoc["status"] };
      }
    }
    await acceptPackageDispatchOfferTx(tx, freshPkg, weaverId, now, { expectedVersion: freshOffer.version });
    const pkgTr = await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, freshPkg, freshPkg.isReadyStockReuse ? "awaiting_seal" : "making", { acceptedAt: now, lastProgressAt: now }, now, "包裹状态已变化（可能已被买家取消），无法接单");
    const weaverUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, weaverId, () => true, (u) => ({ ...u, consecutiveTimeouts: 0, updatedAt: now }));
    if (!weaverUpd.updated) throw new AppError(ERROR_CODES.NOT_FOUND, `织女账号不存在：${weaverId}`);
    return { status: pkgTr.status };
  });
  if (result.status === "making" || result.status === "awaiting_seal") {
    await compactWeaverQueue(db, weaverId, now);
    if (result.status === "making") {
      const updatedPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
      if (updatedPkg?.queueSeq !== undefined) return { status: result.status, queueSeq: updatedPkg.queueSeq };
    }
  }
  return result;
}
interface HeadPatternParams {
  packageId: string; weaverId: string; skuCode?: string; resolveMediaUrls?: MediaUrlBatchResolver; resolveMediaUrl?: MediaUrlResolver; nowUtcMs?: number;
}
async function resolveHeadPatternCore(
  db: DbAdapter, params: HeadPatternParams,
): Promise<{ pattern: PatternDoc; patterns: PatternDoc[]; signedUrls: Record<string, string>; watermarkText: string; urlExpiresAt: number }> {
  const now = params.nowUtcMs ?? Date.now(), pkgId = asPackageId(params.packageId), weaverId = asUserId(params.weaverId);
  let pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
  if (!pkg || pkg.assignedWeaverId !== weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "Package does not belong to this weaver");
  if (pkg.status === "making" && pkg.queueSeq !== 1) {
    const activeMaking = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { assignedWeaverId: weaverId, status: "making" });
    const head = activeMaking.find((p) => p.queueSeq === 1);
    if (activeMaking.length > 0 && (!head || hasActiveAftersaleFreeze(head))) {
      await compactWeaverQueue(db, weaverId, now);
      pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
    }
  }
  if (!pkg || pkg.assignedWeaverId !== weaverId || pkg.status !== "making" || pkg.queueSeq !== 1) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Pattern is locked: only the head-of-queue (queueSeq=1) package in making state can view pattern");
  }
  if (hasActiveAftersaleFreeze(pkg)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后冻结中，暂不可查看图解制作");
  }
  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode))];
  const [styleMap, weaver] = await Promise.all([getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus), db.get<UserDoc>(COLLECTIONS.USERS, weaverId)]);
  const patternMap = await getManyByIds<PatternDoc>(db, COLLECTIONS.PATTERNS, uniqueSkus.flatMap((sku) => { const pid = styleMap.get(sku)?.patternId; return pid ? [pid] : []; }));
  const rawPatterns = uniqueSkus.map((sku) => { const st = styleMap.get(sku); return st ? patternMap.get(st.patternId) : undefined; }).filter((p): p is PatternDoc => Boolean(p));
  const rawPrimary = (params.skuCode ? rawPatterns.find((p) => p.skuCode === params.skuCode) : undefined) ?? rawPatterns[0];
  if (!rawPrimary) throw new AppError(ERROR_CODES.NOT_FOUND, "Pattern not found for style");
  const progUpd = await atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg._id, (cur) => cur.status === "making" && cur.assignedWeaverId === params.weaverId && cur.queueSeq === 1 && !hasActiveAftersaleFreeze(cur), (cur) => ({
    lastProgressAt: now, stallPromptedAt: undefined, version: cur.version + 1, updatedAt: now,
  }));
  if (!progUpd.updated) throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态或排队顺序已变更，请刷新后重试");
  const watermarkText = `${weaver?.weaverNo ?? params.weaverId} · 无限天真严禁外传`;
  const urlExpiresAt = now + PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC * 1000;
  const imageIds = [...new Set(rawPatterns.flatMap((pat) => pat.parts.flatMap((part) => part.steps.flatMap((s) => (s.imageFileId ? [s.imageFileId] : [])))))];
  const cloudIds = imageIds.filter((fid) => fid.startsWith("cloud://"));
  const resolvedMap: Record<string, string> = cloudIds.length === 0 ? {}
    : params.resolveMediaUrls ? await params.resolveMediaUrls(cloudIds, { maxAge: PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC })
    : params.resolveMediaUrl ? Object.fromEntries(await Promise.all(cloudIds.map(async (fid) => [fid, await params.resolveMediaUrl!(fid, { maxAge: PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC })] as const)))
    : {};
  const toSafeTempUrl = (fid: string): string => {
    if (!fid.startsWith("cloud://")) return fid;
    const candidate = resolvedMap[fid]?.trim();
    if (candidate && !candidate.startsWith("cloud://")) return candidate;
    return `https://tcb-ephemeral.wxtz.local/${encodeURIComponent(fid.replace(/^cloud:\/\//, ""))}?exp=${urlExpiresAt}&maxAge=${PATTERN_MEDIA_TEMP_URL_MAX_AGE_SEC}&wm=${encodeURIComponent(watermarkText)}`;
  };
  const signedUrls = Object.fromEntries(imageIds.map((fid) => [fid, toSafeTempUrl(fid)]));
  const sanitizePattern = (pat: PatternDoc): PatternDoc => ({
    ...pat,
    parts: pat.parts.map((part) => ({
      ...part,
      steps: part.steps.map(({ imageFileId, ...rest }) => (imageFileId ? { ...rest, imageUrl: signedUrls[imageFileId] ?? toSafeTempUrl(imageFileId) } : rest)),
    })),
  });
  const patterns = rawPatterns.map(sanitizePattern);
  const primary = patterns.find((p) => p._id === rawPrimary._id) ?? patterns[0]!;
  return { pattern: primary, patterns, signedUrls, watermarkText, urlExpiresAt };
}
export async function getHeadPatternForWeaver(
  db: DbAdapter, params: HeadPatternParams,
): Promise<{ pattern: PatternDoc; patterns: PatternDoc[]; watermarkText: string; urlExpiresAt: number }> {
  const { pattern, patterns, watermarkText, urlExpiresAt } = await resolveHeadPatternCore(db, params);
  return { pattern, patterns, watermarkText, urlExpiresAt };
}
export async function getHeadPatternWithSignedUrlsForWeaver(
  db: DbAdapter, params: HeadPatternParams,
): Promise<{ pattern: PatternDoc; patterns: PatternDoc[]; signedUrls: Record<string, string>; watermarkText: string; urlExpiresAt: number }> {
  return resolveHeadPatternCore(db, params);
}
export async function releaseMakingOrderVoluntarily(
  db: DbAdapter, params: { packageId: string; weaverId: string; cancelFreeHours?: number; nowUtcMs?: number },
): Promise<{ penaltyApplied: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, asPackageId(params.packageId));
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making") throw new AppError(ERROR_CODES.FORBIDDEN, "Cannot release package");
  if (!pkg.earlyRefundPendingAt && hasActiveAftersaleFreeze(pkg)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可主动退回派单池");
  }
  await db.transaction(async (tx) => {
    const freshPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    const isEarly = Boolean(freshPkg?.earlyRefundPendingAt);
    const conflictMsg = isEarly ? "包裹状态已变更，无法重复退单释放" : "包裹状态已变更，无法重复转单";
    if (!freshPkg || freshPkg.assignedWeaverId !== params.weaverId || freshPkg.status !== "making") throw new AppError(ERROR_CODES.CAS_CONFLICT, conflictMsg);
    if (!isEarly && hasActiveAftersaleFreeze(freshPkg)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, "该订单当前处于买家退款售后审核冻结中，暂不可主动退回派单池");
    await reversePackageInTx(tx, freshPkg, {
      toStatus: isEarly ? "cancelled_full" : "waiting_dispatch",
      patch: isEarly ? { ...RECLAIM_MAKING_PATCH, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const } : RECLAIM_MAKING_PATCH,
      revokeOffer: { includeAccepted: true, expectedWeaverId: params.weaverId, strictConflictMsg: "派单邀约关闭并发冲突" },
      nowUtcMs: now, conflictMsg,
    });
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { penaltyApplied: 0 };
}
export async function sweepOffersAndStalledPackages(
  db: DbAdapter, nowUtcMs: number = Date.now(), opts?: { stallPingHours?: number; stallReclaimHours?: number; notifyPort?: NotificationPort },
): Promise<{ timedOutOffers: number; promptedStalls: number; reclaimedStalls: number; awaitingSealAlerts: number }> {
  const stallPingHours = typeof opts?.stallPingHours === "number" && Number.isSafeInteger(opts.stallPingHours) && opts.stallPingHours >= 1 ? opts.stallPingHours : 24;
  const stallReclaimHours = typeof opts?.stallReclaimHours === "number" && Number.isSafeInteger(opts.stallReclaimHours) && opts.stallReclaimHours >= 1 ? opts.stallReclaimHours : 6;
  let timedOutOffers = 0, promptedStalls = 0, reclaimedStalls = 0, awaitingSealAlerts = 0;
  const [expiredOffers, headMaking, allMaking, awaitingSeal] = await Promise.all([
    db.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, { status: "pending", expireAt: { $lte: nowUtcMs } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making", queueSeq: 1 }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making" }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "awaiting_seal" }),
  ]);
  const makingByWeaver = new Map<string, OrderPackageDoc[]>();
  for (const mp of allMaking) if (mp.assignedWeaverId) pushToMapList(makingByWeaver, mp.assignedWeaverId, mp);
  const headlessWeaverIds = [...makingByWeaver.entries()]
    .filter(([, list]) => {
      if (list.length === 0) return false;
      const head = list.find((p) => p.queueSeq === 1);
      return !head || (hasActiveAftersaleFreeze(head) && list.some((p) => !hasActiveAftersaleFreeze(p)));
    })
    .map(([wid]) => wid);
  if (headlessWeaverIds.length > 0) await runBounded(headlessWeaverIds, BATCH_CONCURRENCY, (wid) => compactWeaverQueue(db, wid, nowUtcMs));
  const freshHeadMaking = headlessWeaverIds.length > 0
    ? await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making", queueSeq: 1 })
    : headMaking;
  const earlyRefundMaking = (headlessWeaverIds.length > 0
    ? await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making" }, (p) => Boolean(p.earlyRefundPendingAt))
    : allMaking.filter((p) => Boolean(p.earlyRefundPendingAt)));
  const stallCandidatesById = new Map<string, OrderPackageDoc>();
  for (const p of freshHeadMaking) stallCandidatesById.set(p._id, p);
  for (const p of earlyRefundMaking) stallCandidatesById.set(p._id, p);
  const stallCandidates = [...stallCandidatesById.values()];
  const faultTracker = new BatchSystemicFaultTracker();
  for (const off of expiredOffers) {
    const step = await runQuarantinedEntityStep({
      db, service: "dispatch", operation: "sweep_expired_offer", entityId: off._id, packageId: off.packageId, nowUtcMs, tracker: faultTracker,
    }, async () => {
      try {
        return await db.transaction(async (tx) => {
          const [curPkg, freshOff] = await Promise.all([
            tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, off.packageId),
            tx.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, off._id),
          ]);
          if (!freshOff || freshOff.status !== "pending" || freshOff.expireAt > nowUtcMs) return false;
          if (isStaleOffer(curPkg, freshOff)) {
            const { cancelled } = await cancelStalePendingOfferTx(tx, freshOff._id, nowUtcMs);
            if (!cancelled) console.warn(JSON.stringify({ level: "warn", service: "wxtz-api", action: "sweepOffers.txStaleCancelMissed", offerId: freshOff._id }));
            return false;
          }
          const frozen = hasActiveAftersaleFreeze(curPkg!);
          const weaverDoc = await tx.get<UserDoc>(COLLECTIONS.USERS, freshOff.weaverId);
          const channelBlocked = Boolean(weaverDoc && !isChannelOfferEligible(weaverDoc, curPkg!));
          const skipPenalty = frozen || channelBlocked;
          if (!(await revertOfferedPackageToWaiting(tx, freshOff, curPkg!, skipPenalty ? "cancelled" : "timeout", nowUtcMs))) return false;
          if (!skipPenalty) {
            let hitTimeoutStreak = false;
            const userUpd = await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, freshOff.weaverId, () => true, (u) => {
              const nextTo = u.consecutiveTimeouts + 1;
              if (nextTo >= 3) hitTimeoutStreak = true;
              return { ...u, consecutiveTimeouts: nextTo, updatedAt: nowUtcMs };
            });
            if (userUpd.updated && hitTimeoutStreak) {
              await emitAdminSystemAlert(tx, {
                alertId: `alert_weaver_timeout_streak_${freshOff.weaverId}_${nowUtcMs}`,
                scene: "weaver_consecutive_timeouts",
                payload: { weaverId: freshOff.weaverId, packageId: freshOff.packageId },
                nowUtcMs,
              });
            }
          }
          return true;
        });
      } catch (err: unknown) {
        if (err instanceof TxAbortSentinel || isRetryableTxConflictError(err)) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约超时回退并发冲突");
        }
        throw err;
      }
    });
    if (step.status === "ok" && step.value) timedOutOffers++;
  }
  const stallWeaverMap = opts?.notifyPort && stallCandidates.length > 0
    ? await getManyByIds<UserDoc>(db, COLLECTIONS.USERS, stallCandidates.map((p) => p.assignedWeaverId).filter((v): v is UserId => Boolean(v)))
    : new Map<string, UserDoc>();
  await runBounded(stallCandidates, BATCH_CONCURRENCY, async (pkg) => {
    if (hasActiveAftersaleFreeze(pkg) && !pkg.earlyRefundPendingAt) return;
    const lastActive = pkg.earlyRefundPendingAt ?? pkg.lastProgressAt ?? pkg.acceptedAt ?? pkg.updatedAt;
    if (!pkg.stallPromptedAt && nowUtcMs - lastActive >= stallPingHours * HOUR_MS) {
      if ((await atomicPatchStateDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg._id, (cur) => cur.status === "making" && !cur.stallPromptedAt && cur.version === pkg.version && (!hasActiveAftersaleFreeze(cur) || Boolean(cur.earlyRefundPendingAt)), (cur) => ({ stallPromptedAt: nowUtcMs, version: cur.version + 1, updatedAt: nowUtcMs }))).updated) {
        promptedStalls++;
        if (opts?.notifyPort && pkg.assignedWeaverId) {
          const skuTitle = pkg.itemsSnapshot[0]?.skuName || pkg.itemsSnapshot[0]?.skuCode || "手工挂件";
          await notifyWeaverEvent(db, opts.notifyPort, {
            weaver: stallWeaverMap.get(pkg.assignedWeaverId), scene: "making_stall_prompt", packageId: pkg._id,
            subscribeTemplateId: process.env.WXTZ_WEAVER_OFFER_TPL_ID,
            page: "pages/work/index",
            subscribeData: { thing1: { value: skuTitle.slice(0, 20) }, thing2: { value: "请点开图解确认制作进度" } },
            smsTemplateCode: "SMS_WEAVER_STALL_PROMPT",
            smsParams: { packageId: pkg._id, skuName: skuTitle.slice(0, 20) },
            nowUtcMs,
          });
        }
      }
    } else if (pkg.stallPromptedAt && nowUtcMs >= addAwakeHoursCst(pkg.stallPromptedAt, stallReclaimHours)) {
      const weaverId = pkg.assignedWeaverId;
      const effectiveAttempt = Math.max(1, pkg.attemptCount);
      const patch = pkg.earlyRefundPendingAt
        ? { ...RECLAIM_MAKING_PATCH, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const }
        : { ...RECLAIM_MAKING_PATCH, ...(pkg.attemptCount < 1 ? { attemptCount: effectiveAttempt } : {}) };
      let moved = false;
      try {
        moved = await db.transaction(async (tx) => {
          if (pkg.earlyRefundPendingAt) {
            return (await reversePackageInTx(tx, pkg, {
              toStatus: "cancelled_full", patch,
              ...(weaverId ? { revokeOffer: { includeAccepted: true, expectedWeaverId: weaverId } } : {}), nowUtcMs,
            })).moved;
          }
          const pTr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", patch, nowUtcMs);
          if (!pTr.moved) return false;
          if (weaverId) {
            const rev = await revokePackageActiveOfferTx(tx, pkg._id, "timeout", nowUtcMs, { expectedAttemptNo: effectiveAttempt, includeAccepted: true, expectedWeaverId: weaverId });
            if (!rev.revoked && !rev.doc) {
              await tx.insert<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, {
                _id: dispatchOfferId(pkg._id, effectiveAttempt), packageId: pkg._id, attemptNo: effectiveAttempt, weaverId, matchTier: "national",
                status: "timeout", offeredAt: pkg.acceptedAt ?? nowUtcMs, expireAt: nowUtcMs, respondedAt: nowUtcMs, yarnAvailabilityConfirmed: false, version: 1,
              });
            }
          }
          return true;
        });
      } catch (err: unknown) { if (!isCasAbort(err)) throw err; }
      if (moved) {
        reclaimedStalls++;
        if (weaverId) {
          if (!pkg.earlyRefundPendingAt) {
            await emitAdminSystemAlert(db, {
              alertId: `alert_stall_reclaim_${pkg._id}_${effectiveAttempt}`,
              scene: "making_stall_reclaimed",
              nowUtcMs,
              payload: { packageId: pkg._id, weaverId, externalOrderIds: pkg.externalOrderIds },
            });
          }
          await compactWeaverQueue(db, weaverId, nowUtcMs);
        }
      }
    }
  });
  await runBounded(awaitingSeal, BATCH_CONCURRENCY, async (pkg) => {
    if (hasActiveAftersaleFreeze(pkg)) return;
    const awaitingSince = pkg.lastProgressAt ?? pkg.updatedAt ?? pkg.acceptedAt;
    if (nowUtcMs - awaitingSince >= stallPingHours * HOUR_MS) {
      if (await ensureIdempotentAlertTicket(db, {
        _id: `tkt_awaiting_seal_stall_${pkg._id}`, userId: pkg.assignedWeaverId ?? "admin", role: "weaver", type: "order_issue", relatedId: pkg._id, nowUtcMs, alertSeverity: "critical",
        reopenOnlyAfterMs: pkg.updatedAt,
        content: `包裹 ${pkg._id} 待封袋发件已滞留超过 ${stallPingHours} 小时，请客服提醒织女（${pkg.assignedWeaverId ?? "未知"}）尽快装袋封签`,
      })) {
        awaitingSealAlerts++;
        await emitAdminSystemAlert(db, {
          alertId: `alert_awaiting_seal_stall_${pkg._id}`,
          scene: "awaiting_seal_stalled",
          nowUtcMs,
          payload: { packageId: pkg._id, weaverId: pkg.assignedWeaverId, stallPingHours },
        });
      }
    }
  });
  return { timedOutOffers, promptedStalls, reclaimedStalls, awaitingSealAlerts };
}
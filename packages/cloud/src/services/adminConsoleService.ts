import {
  AppError, COLLECTIONS, ERROR_CODES, MINUTE_MS, PACKAGE_STATUS_GROUPS, asPackageId, asSettlementBatchId, asUserId,
  classifyDoudianPreDispatchAction, hasSyntheticChildSuffix, normalizeDoudianShopId, resolveEnvStageFromEnv,
  type AddressDoc, type DouyinLogisticsCsvRow, type DouyinOrderCsvRow, type DouyinRefundCsvRow,
  type DouyinShippingBillInputRow, type EnvStage, type Fen,
  type OrderPackageDoc, type PackageId, type PhotoReviewDoc, type PhotoReviewId, type ProductDoc, type RecruitFunnelDoc,
  type RefundDoc, type ReviewerAccountDoc, type SettlementBatchDoc, type ShipmentDoc,
  type StyleDoc, type StyleEnrollmentDoc, type SystemConfigDoc, type TicketDoc, type UserDoc, type UserId,
} from "@wxtz/shared";
import { formatSmartAddress, indexDefaultAddressesByOwner } from "../kit/address.ts";
import { applyTaxBrakeToPlanEntry, computeLiveSafeStockSnapshot } from "../kit/capacity.ts";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig, resolveDispatchWindow, resolveDoudianSettings, type KnownSystemConfigMap } from "../kit/config.ts";
import { sanitizeReviewerForClient, sanitizeUserForClient } from "../kit/crypto.ts";
import { atomicPatchStateDoc, findFirst, findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { buildDoudianAddressDeletionTodos, buildDoudianAddressTodosDetailed, countOccupiedSlotsFromWeavers } from "../kit/doudian.ts";
import { resolvePortfolioReviewId } from "../kit/funnelTransition.ts";
import {
  CLEAR_AFTERSALE_PATCH, classifyExternalOrderIndex, extractDouyinExternalOrderId, findExternalOrderIndicesByParent, formatPackageItemsSummary, getExternalOrderIndex, getExternalOrderIndices,
  hasActiveAftersaleFreeze, insertFulfillmentExternalOrderIndex, isFulfillmentExternalOrderIndex,
} from "../kit/orderLifecycle.ts";
import { compactObject, optionalBoolean, optionalBoundedInt, optionalString, optionalStringArray, requireArray, requireFiniteNumber, requirePlainObject, requireRecordArray, requireString } from "../kit/parse.ts";
import { transitionDoc } from "../kit/transition.ts";

type Obj = Record<string, unknown>;
type MonthSalesFn = (id: string) => Promise<number>;
type PubCatalogRes = { style: { _id: string; customCraftBonusFen?: Fen }; product: { priceFen: Fen }; doudianDraftSpec: { skus: ReadonlyArray<{ skuCode: string; priceFen: number; initialSafeStock: number; specLabel?: string }> } };

const RESOLVED_DESC_RE = /^(?:已完结|已处理|已忽略|已解决|已关闭|resolved|handled|processed|closed|ignored)$/i;
const C = COLLECTIONS, D = DEFAULT_SETTINGS_VALUES, vErr = (m: string) => new AppError(ERROR_CODES.VALIDATION_ERROR, m);
const nfErr = (m: string) => new AppError(ERROR_CODES.NOT_FOUND, m);
const reqS = requireString, optS = optionalString, optB = optionalBoolean, optSA = optionalStringArray, reqO = requirePlainObject, reqA = requireArray, reqRA = requireRecordArray;
const isResolvedDesc = (d?: string) => { const p = String(d ?? "").split(/[；;,，]/).map((s) => s.trim()).filter(Boolean); return p.length > 0 && p.every((x) => RESOLVED_DESC_RE.test(x)); };
const compact = compactObject;
const pickStr = <const K extends string>(r: Obj, ks: readonly K[]): Partial<Record<K, string>> => { const o: Partial<Record<K, string>> = {}; for (const k of ks) if (typeof r[k] === "string") o[k] = r[k]; return o; };
const pickNum = <const K extends string>(r: Obj, ks: readonly K[]): Partial<Record<K, number>> => { const o: Partial<Record<K, number>> = {}; for (const k of ks) if (r[k] !== undefined) o[k] = typeof r[k] === "number" ? r[k] : -1; return o; };
const str0 = (v: unknown) => (typeof v === "string" ? v : "");
const numM1 = (v: unknown) => (typeof v === "number" ? v : -1);
const strArr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined);
const cfgInt = (c: Obj, k: string, fb: number, min: number, max: number) => (typeof c[k] === "number" && Number.isSafeInteger(c[k]) && c[k] >= min && c[k] <= max ? c[k] : fb);
const cfgStr = (c: Obj, k: string, fb?: string) => (typeof c[k] === "string" && c[k].trim() ? c[k].trim() : typeof fb === "string" && fb.trim() ? fb.trim() : undefined);
const skuSum = (p: OrderPackageDoc) => p.itemsSnapshot.map((it) => `${it.skuCode} × ${it.qty}`).join("、");

export function parseDouyinOrderRows(raw: unknown): DouyinOrderCsvRow[] {
  return reqRA(raw, "orderRows", 5000).map((r) => compact({
    externalOrderId: str0(r.externalOrderId), skuCode: str0(r.skuCode), qty: numM1(r.qty), paidFen: numM1(r.paidFen), province: str0(r.province), city: str0(r.city), maskedName: str0(r.maskedName), maskedPhone: str0(r.maskedPhone),
    anomalyTypes: strArr(r.anomalyTypes), doudianRiskTags: strArr(r.doudianRiskTags), saleMode: r.saleMode === "presale" || r.saleMode === "spot" ? r.saleMode : undefined,
    parentTotalSkuCount: typeof r.parentTotalSkuCount === "number" ? r.parentTotalSkuCount : undefined, aftersaleHoldStage: r.aftersaleHoldStage === "pending_review" || r.aftersaleHoldStage === "confirmed" ? r.aftersaleHoldStage : undefined,
    ...pickStr(r, ["parentExternalOrderId", "doudianShopId", "trackingNo", "buyerNote", "courierName", "courierPhone", "stationPhone"] as const),
    ...pickNum(r, ["pickedUpAtMs", "signedAtMs", "shippingCostFen", "promisedShipDeadlineAt"] as const),
  }));
}
export function parseDouyinRefundRows(raw: unknown): DouyinRefundCsvRow[] {
  return reqRA(raw, "refundRows", 5000).map((r) => compact({
    externalOrderId: str0(r.externalOrderId), refundStatus: r.refundStatus === "refunding" ? ("refunding" as const) : ("refunded" as const),
    stage: r.stage === "pending_review" ? ("pending_review" as const) : r.stage === "confirmed" ? ("confirmed" as const) : undefined, ...pickStr(r, ["parentExternalOrderId", "returnTrackingNo", "reason"] as const),
  }));
}
export const parseDouyinCsvImportArgs = (p: Obj) => ({
  orderRows: parseDouyinOrderRows(p.orderRows), refundRows: p.refundRows !== undefined && p.refundRows !== null ? parseDouyinRefundRows(p.refundRows) : undefined,
  confirmZeroRefundsToday: optB(p.confirmZeroRefundsToday, "confirmZeroRefundsToday") ?? false,
});
export function parseClosedRefundEntries(raw: unknown) {
  if (raw === undefined || raw === null) return undefined;
  return reqA(raw, "closedRefundEntries", 500).map((it, i) => { const o = reqO(it, `closedRefundEntries[${i}]`); return compact({ externalOrderId: reqS(o.externalOrderId, "externalOrderId", 64), parentExternalOrderId: optS(o.parentExternalOrderId, "parentExternalOrderId", 64) || undefined }); });
}
export function parseDouyinLogisticsRows(raw: unknown): DouyinLogisticsCsvRow[] {
  if (raw === undefined) return [];
  return reqRA(raw, "rows", 5000).map((r) => compact({
    externalOrderId: str0(r.externalOrderId), anomalyTypes: strArr(r.anomalyTypes),
    ...pickStr(r, ["parentExternalOrderId", "trackingNo", "carrierCode", "courierName", "courierPhone", "stationPhone"] as const),
    ...pickNum(r, ["pickedUpAtMs", "signedAtMs", "shippingCostFen"] as const),
  }));
}
export function parseDouyinShippingBillRows(raw: unknown): DouyinShippingBillInputRow[] {
  return reqRA(raw, "bills", 5000).map((r) => compact({ trackingNo: str0(r.trackingNo), totalCostFen: typeof r.totalCostFen === "number" ? r.totalCostFen : Number.NaN, billKey: typeof r.billKey === "string" ? r.billKey : undefined }));
}
export function parseConfirmBankPayoutPaidArgs(p: Obj) {
  const batchId = asSettlementBatchId(reqS(p.batchId, "batchId", 80)), failedWeaverIds = p.failedWeaverIds !== undefined ? optSA(p.failedWeaverIds, "failedWeaverIds", 500, 80)?.map((id) => asUserId(id)) : undefined;
  const failReasons = p.failReasons !== undefined && p.failReasons !== null ? Object.fromEntries(Object.entries(reqO(p.failReasons, "failReasons")).flatMap(([w, v]) => { const c = optS(v, `failReasons.${w}`, 300); return c ? [[w, c] as const] : []; })) : undefined;
  return compact({ batchId, failedWeaverIds, failReasons });
}
export function parseGenerateBagStickersArgs(p: Obj, now: number) {
  const weaverId = asUserId(reqS(p.weaverId, "weaverId", 80));
  if (p.codes !== undefined && p.codes !== null) return { weaverId, batchId: reqS(p.batchId, "batchId", 80), codes: reqA(p.codes, "codes", 1000).map((c, i) => reqS(c, `codes[${i}]`, 64)), nowUtcMs: now };
  return { weaverId, qty: optionalBoundedInt(p.qty, "qty", 1, 1000), batchId: optS(p.batchId, "batchId", 80), nowUtcMs: now };
}
export async function getAdminOverviewData<TDG>(
  db: DbAdapter, opts: { now: number; envStage?: EnvStage; envId?: string; legalEntityId?: string; loadDoudianDispatchGroups: () => Promise<TDG[]>; computeMonthSalesFen: (id?: string) => Promise<number>; resolveReviewPhotos: (r: PhotoReviewDoc[]) => Promise<PhotoReviewDoc[]> },
) {
  const finCfg = await getTypedConfig(db, "finance");
  const [readyPackages, doudianDispatchGroups, liveWeavers, manualHoldPackages, needsAdminReviews, slaOverduePendingReviews, rawFunnel, pendingKits, pendingRefunds, returnStationItems, pendingCourierClaims, openTickets, currentMonthSalesFen, openSettlementBatches, settledBatches, latestRecDoc, coolingPkgs, inTransitPkgs, cancelPendingPkgs, otherAftersalePkgs, pickupShips] = await Promise.all([
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: "ready_to_ship" }), opts.loadDoudianDispatchGroups(),
    db.findWhere<UserDoc>(C.USERS, { pool: "live", funnelStage: "approved" }), db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: "manual_hold" }),
    db.findWhere<PhotoReviewDoc>(C.PHOTO_REVIEWS, { status: "needs_admin" }),
    db.findWhere<PhotoReviewDoc>(C.PHOTO_REVIEWS, { status: "pending" }, (r) => typeof r.slaAlertedAt === "number" && r.slaAlertedAt > 0),
    db.findWhere<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, { stage: { $in: ["apply_entry", "trial_make", "sample_inspect", "wait_capacity", "pending_contract"] } }),
    db.findWhere<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, { stage: "approved", starterKitStatus: "pending_pack" }),
    db.findWhere<RefundDoc>(C.REFUNDS, { status: { $in: ["pending_review", "failed"] } }),
    db.findWhere<RefundDoc>(C.REFUNDS, { status: "succeeded", returnStationStatus: "received_at_station" }),
    db.findWhere<RefundDoc>(C.REFUNDS, { status: "succeeded", courierClaimStatus: "pending" }),
    db.findWhere<TicketDoc>(C.TICKETS, { status: { $in: ["open", "processing"] } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 100 }),
    opts.computeMonthSalesFen(finCfg.legalEntityId ?? opts.legalEntityId),
    db.findWhere<SettlementBatchDoc>(C.SETTLEMENT_BATCHES, { status: { $in: ["exported", "confirming"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 20 }),
    db.findWhere<SettlementBatchDoc>(C.SETTLEMENT_BATCHES, { status: { $in: ["paid", "voided"] } }, undefined, { orderBy: { field: "createdAt", direction: "desc" }, limit: 50 }),
    db.get<SystemConfigDoc>(C.CONFIG, "dailyReconcile"), db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: "confirming" }),
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: "shipped" }, undefined, { orderBy: { field: "updatedAt", direction: "asc" }, limit: 100 }),
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { aftersaleState: "cancel_pickup_pending" }),
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { aftersaleState: { $in: ["pending_review", "in_transit_intercept", "signed_return_pending"] } }, undefined, { orderBy: { field: "updatedAt", direction: "desc" }, limit: 150 }),
    db.findWhere<ShipmentDoc>(C.SHIPMENTS, { status: "pickup_scheduled" }),
  ]);
  const asMap = new Map<string, OrderPackageDoc>([...cancelPendingPkgs, ...otherAftersalePkgs].map((p) => [p._id, p]));
  const orphanIds = [...new Set(pickupShips.map((s) => s.packageId).filter((pid): pid is PackageId => Boolean(pid) && !asMap.has(pid)))];
  if (orphanIds.length > 0) {
    for (const p of (await getManyByIds<OrderPackageDoc>(db, C.ORDER_PACKAGES, orphanIds)).values()) {
      if (p.channel === "douyin_online" && (p.status === "cancelled_full" || p.status === "cancelled_made" || Boolean(p.earlyRefundPendingAt))) {
        asMap.set(p._id, { ...p, aftersaleState: "cancel_pickup_pending", aftersaleNote: p.aftersaleNote || "包裹已取消但抖店运单仍处于待揽收，需取消寄件退回预扣" });
      }
    }
  }
  const escalatedReviews = [...new Map([...needsAdminReviews, ...slaOverduePendingReviews].map((r) => [r._id, r])).values()].sort((a, b) => a.createdAt - b.createdAt);
  const missingEscSummaryPkgIds = escalatedReviews.filter((r) => r.scene === "shipment_qc" && !r.itemsSummary).map((r) => asPackageId(String(r.targetId)));
  const activeAs = [...asMap.values()], portRevIds: PhotoReviewId[] = [], applyNoRev: string[] = [];
  for (const f of rawFunnel) {
    if (f.stage !== "apply_entry") continue;
    const revId = resolvePortfolioReviewId(f);
    if (revId) portRevIds.push(revId); else applyNoRev.push(f._id);
  }
  const shipPkgIds = [...new Set([...inTransitPkgs.map((p) => p._id), ...activeAs.map((p) => p._id)])];
  const asWeaverIds = [...new Set(activeAs.map((p) => p.assignedWeaverId).filter((v): v is UserId => Boolean(v)))];
  const kitUids = pendingKits.map((k) => k.userId), asExtIds = [...new Set(activeAs.flatMap((p) => p.externalOrderIds ?? []).filter(Boolean))];
  const [portRevMap, fbApproved, relShips, asWeaverMap, doudianAddressTodos, kitUsers, kitAddrs, extIdxMap, escPkgMap, resolvedEscalatedReviewsRaw] = await Promise.all([
    getManyByIds<PhotoReviewDoc>(db, C.PHOTO_REVIEWS, portRevIds),
    findWhereChunked<PhotoReviewDoc>(db, C.PHOTO_REVIEWS, "targetId", applyNoRev, { scene: "funnel_portfolio", status: "approved" }),
    findWhereChunked<ShipmentDoc>(db, C.SHIPMENTS, "packageId", shipPkgIds),
    getManyByIds<UserDoc>(db, C.USERS, asWeaverIds),
    buildDoudianAddressTodosDetailed(db, liveWeavers),
    findWhereChunked<UserDoc>(db, C.USERS, "_id", kitUids),
    findWhereChunked<AddressDoc>(db, C.ADDRESSES, "ownerUserId", kitUids, { type: "weaver_send" }),
    getExternalOrderIndices(db, asExtIds, "fulfillment"),
    getManyByIds<OrderPackageDoc>(db, C.ORDER_PACKAGES, missingEscSummaryPkgIds),
    opts.resolveReviewPhotos(escalatedReviews),
  ]);
  const resolvedEscalatedReviews = resolvedEscalatedReviewsRaw.map((rev) => {
    const pkg = !rev.itemsSummary && rev.scene === "shipment_qc" ? escPkgMap.get(rev.targetId) : undefined;
    const itemsSummary = pkg ? formatPackageItemsSummary(pkg) : undefined;
    return itemsSummary ? { ...rev, itemsSummary } : rev;
  });
  const fbApprovedSet = new Set(fbApproved.map((r) => r.targetId));
  const funnelCandidates = rawFunnel.filter((f) => {
    if (f.stage !== "apply_entry") return true;
    if ("portfolioPassedAt" in f && f.portfolioPassedAt) return false;
    const revId = resolvePortfolioReviewId(f);
    return revId ? portRevMap.get(revId)?.status !== "approved" : !fbApprovedSet.has(f._id);
  });
  const shipByPkg = new Map<string, ShipmentDoc>();
  for (const s of relShips) if (s.packageId && !shipByPkg.has(s.packageId)) shipByPkg.set(s.packageId, s);
  const kitUserMap = new Map<string, UserDoc>(kitUsers.map((u) => [u._id, u])), kitAddrMap = indexDefaultAddressesByOwner(kitAddrs);
  return {
    envStage: opts.envStage ?? resolveEnvStageFromEnv(process.env), ...(opts.envId ? { envId: opts.envId } : {}),
    readyToShipCount: readyPackages.length, readyPackages, doudianDispatchGroups, doudianAddressTodos,
    aftersaleCases: activeAs.map((p) => {
      const sh = shipByPkg.get(p._id), w = p.assignedWeaverId ? asWeaverMap.get(p.assignedWeaverId) : undefined;
      const extOrderId = p.aftersaleOrderIds?.[0] ?? p.externalOrderIds[0] ?? p.orderIds[0] ?? p._id, sum = skuSum(p);
      const safeProofText = ["making", "photo_review", "awaiting_seal", "ready_to_ship"].includes(p.status)
        ? `您好，您的手工定制订单 ${extOrderId}（${sum}）手艺人已投入手工制作，纯手工定制件不支持中途随意取消；如确实不再需要，烦请先和我们沟通确认。`
        : `您好，订单 ${extOrderId}（${sum}）当前状态 ${p.status}${sh?.trackingNo ? `，运单号 ${sh.trackingNo}` : ""}，我们正在为您优先跟进售后处理。`;
      const state = p.aftersaleState ?? "cancel_pickup_pending";
      const parentEntries = (p.externalOrderIds ?? []).flatMap((eid) => { const pid = extIdxMap.get(eid.trim())?.parentExternalOrderId; return pid ? [[eid, pid] as const] : []; });
      return {
        packageId: p._id, channel: p.channel, ...(p.channel === "douyin_online" ? { doudianShopId: normalizeDoudianShopId(p.doudianShopId) } : {}),
        aftersaleState: state, stage: state, status: p.status, pkgStatus: p.status, craftFeeFen: p.itemsSnapshot.reduce((s, it) => s + Number(it.craftFeeFen || 0) * Number(it.qty || 1), 0),
        orderIds: p.orderIds, externalOrderIds: p.externalOrderIds, aftersaleOrderIds: p.aftersaleOrderIds ?? p.externalOrderIds,
        parentExternalOrderIds: [...new Set(parentEntries.map(([, pid]) => pid))],
        parentOrderIdByExtId: Object.fromEntries(parentEntries),
        confirmedRefundOrderIds: p.confirmedRefundOrderIds ?? [], pendingAftersaleOrderIds: p.pendingAftersaleOrderIds ?? [],
        primaryOrderId: extOrderId, skuSummary: sum, weaverId: p.assignedWeaverId ?? "", weaverNo: w?.weaverNo ?? p.assignedWeaverId ?? "", weaverName: w?.realName || w?.nickname || w?.weaverNo || "",
        trackingNo: sh?.trackingNo ?? "", carrierCode: sh?.carrierCode ?? "", shipmentStatus: sh?.status ?? "", courierName: sh?.courierName ?? "", courierPhone: sh?.courierPhone ?? "", stationPhone: sh?.stationPhone ?? "",
        aftersaleReturnTrackingNo: p.aftersaleReturnTrackingNo ?? "", aftersaleNote: p.aftersaleNote ?? "", aftersaleRequestedAt: p.aftersaleRequestedAt ?? p.updatedAt, safeProofText,
      };
    }),
    manualHoldPackages, escalatedReviews: resolvedEscalatedReviews, funnelCandidates,
    pendingStarterKits: pendingKits.map((k) => { const u = kitUserMap.get(k.userId); return { ...k, weaverNo: u?.weaverNo ?? k.userId, realName: u?.realName || u?.nickname || u?.weaverNo || k.userId, smartAddr: formatSmartAddress(kitAddrMap.get(k.userId)) }; }),
    pendingRefunds, returnStationItems, pendingCourierClaims, openTicketsCount: openTickets.length, openTickets, currentMonthSalesFen,
    taxPolicy: { monthlyRevenueTaxAlertFen: finCfg.monthlyRevenueTaxAlertFen ?? D.finance.monthlyRevenueTaxAlertFen, taxBrakeFen: finCfg.taxBrakeFen ?? D.finance.taxBrakeFen, solePropMonthlyCeilingFen: finCfg.solePropMonthlyCeilingFen ?? D.finance.solePropMonthlyCeilingFen },
    d1SlotsUsed: countOccupiedSlotsFromWeavers(liveWeavers, "D1"), d2SlotsUsed: countOccupiedSlotsFromWeavers(liveWeavers, "D2"),
    coolingOrders: coolingPkgs.map((p) => ({ packageId: p._id, channel: p.channel, orderIds: p.orderIds, externalOrderIds: p.externalOrderIds, skuSummary: skuSum(p), dispatchableAt: p.dispatchableAt ?? opts.now, remainMin: Math.max(0, Math.ceil(((p.dispatchableAt ?? opts.now) - opts.now) / MINUTE_MS)) })),
    inTransitPackages: inTransitPkgs.map((p) => { const sh = shipByPkg.get(p._id); return { packageId: p._id, orderId: p.externalOrderIds[0] ?? p.orderIds[0] ?? p._id, weaverId: p.assignedWeaverId ?? "", trackingNo: sh?.trackingNo ?? "", pickedUpAt: sh?.pickedUpAt ?? p.shippedAt ?? p.updatedAt, status: p.status }; }),
    openSettlementBatches, settledBatches, latestReconcileStatus: latestRecDoc ? (latestRecDoc.value ?? latestRecDoc) : null,
  };
}
export async function listReviewerAccounts(db: DbAdapter, limit = 100) {
  return (await db.findWhere<ReviewerAccountDoc>(C.REVIEWERS, { status: { $in: ["active", "disabled"] } }, undefined, { orderBy: { field: "createdAt", direction: "asc" }, limit })).map(sanitizeReviewerForClient);
}
export async function releaseCoolingPackageForDispatch<TTick>(db: DbAdapter, opts: { packageId: string; now: number; runDispatchTick: (c: Partial<KnownSystemConfigMap["dispatch"]>) => Promise<TTick> }): Promise<TTick> {
  const pkgId = asPackageId(opts.packageId);
  const checkPkg = (p: OrderPackageDoc | null) => {
    if (p && hasActiveAftersaleFreeze(p)) throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `包裹 ${opts.packageId} 当前处于售后/退单冻结中，禁止提前放行派单`);
    if (!p || (p.status !== "confirming" && p.status !== "waiting_dispatch")) throw nfErr(`待派包裹 ${opts.packageId} 不存在或已派发`);
  };
  checkPkg(await db.get<OrderPackageDoc>(C.ORDER_PACKAGES, pkgId));
  const upd = await atomicPatchStateDoc(db, C.ORDER_PACKAGES, pkgId, (c) => (c.status === "confirming" || c.status === "waiting_dispatch") && !hasActiveAftersaleFreeze(c), () => ({ dispatchableAt: 0, updatedAt: opts.now }));
  if (!upd.updated || !upd.doc) {
    checkPkg(await db.get<OrderPackageDoc>(C.ORDER_PACKAGES, pkgId));
    throw nfErr(`待派包裹 ${opts.packageId} 不存在或已派发`);
  }
  return opts.runDispatchTick(await getTypedConfig(db, "dispatch"));
}
export async function listDoudianDispatchQueueWithTodos<TGroup>(db: DbAdapter, opts: { shopId?: string; loadGroups: () => Promise<TGroup[]> }) {
  const [groups, liveWeavers] = await Promise.all([opts.loadGroups(), db.findWhere<UserDoc>(C.USERS, { pool: "live", funnelStage: "approved" })]);
  return { groups, addressTodos: await buildDoudianAddressTodosDetailed(db, liveWeavers, opts.shopId) };
}
export async function buildCopilotStateSnapshotWithTodos<TSnap extends object>(db: DbAdapter, opts: { shopId?: string; loadSnapshot: () => Promise<TSnap> }) {
  const [snap, liveWeavers, evictedWeavers, doudianCfg] = await Promise.all([opts.loadSnapshot(), db.findWhere<UserDoc>(C.USERS, { pool: "live", funnelStage: "approved" }), db.findWhere<UserDoc>(C.USERS, { doudianAddrSyncState: { $in: ["cold_evicted", "retired"] } }), getTypedConfig(db, "doudian")]);
  return { ...snap, addressTodos: await buildDoudianAddressTodosDetailed(db, liveWeavers, opts.shopId), addressDeletionTodos: buildDoudianAddressDeletionTodos(evictedWeavers, opts.shopId), doudianSettings: resolveDoudianSettings(doudianCfg) };
}
export async function reportDoudianAnomaliesWorkflow(db: DbAdapter, opts: { rawItems: unknown; importLogistics: (r: DouyinLogisticsCsvRow[]) => Promise<{ pickupScheduledUpdated: number; shippedUpdated: number }>; createTicket: (a: { relatedId: string; content: string }) => Promise<unknown> }) {
  const rawItems = reqA(opts.rawItems, "items", 200);
  if (rawItems.length === 0) return { ticketsCreated: 0, ticketsSkippedExisting: 0, logisticsSynced: 0 };
  const normalized = rawItems.map((it, i) => {
    if (!it || typeof it !== "object" || Array.isArray(it)) throw vErr(`异常项第 ${i + 1} 条格式非法`);
    const o = reqO(it, `items[${i}]`), anomalyTypes = optSA(o.anomalyTypes, "anomalyTypes", 10, 64);
    if (anomalyTypes.length === 0) throw vErr(`异常项第 ${i + 1} 条缺少 anomalyTypes`);
    return { externalOrderId: reqS(o.externalOrderId, "externalOrderId", 64), parentExternalOrderId: optS(o.parentExternalOrderId, "parentExternalOrderId", 64), trackingNo: optS(o.trackingNo, "trackingNo", 64), carrierCode: optS(o.carrierCode, "carrierCode", 32), anomalyTypes, anomalyDesc: optS(o.anomalyDesc, "anomalyDesc", 300) };
  });
  const activeItems = normalized.filter((item) => !isResolvedDesc(item.anomalyDesc)), skippedResolved = normalized.length - activeItems.length;
  const logRes = activeItems.length > 0 ? await opts.importLogistics(activeItems.map(({ externalOrderId, parentExternalOrderId, trackingNo, carrierCode, anomalyTypes }) => ({ externalOrderId, ...(parentExternalOrderId ? { parentExternalOrderId } : {}), trackingNo, carrierCode, anomalyTypes }))) : { pickupScheduledUpdated: 0, shippedUpdated: 0 };
  const activeRel = new Set((await db.findWhere<TicketDoc>(C.TICKETS, { status: { $in: ["open", "processing"] } })).map((t) => t.relatedId).filter((v): v is string => Boolean(v)));
  let ticketsCreated = 0, ticketsSkippedExisting = skippedResolved;
  for (const item of activeItems) {
    const key = item.trackingNo || item.externalOrderId;
    if (activeRel.has(key)) { ticketsSkippedExisting++; continue; }
    await opts.createTicket({ relatedId: key, content: [`[抖店包裹异常] 订单 ${item.externalOrderId}`, item.trackingNo ? `运单 ${item.trackingNo}` : "", `异常：${item.anomalyTypes.join(" / ")}`, item.anomalyDesc ? `说明：${item.anomalyDesc}` : ""].filter(Boolean).join(" | ") });
    activeRel.add(key); ticketsCreated++;
  }
  return { ticketsCreated, ticketsSkippedExisting, logisticsSynced: logRes.pickupScheduledUpdated + logRes.shippedUpdated };
}
export async function findWeaverUserIdByNo(db: DbAdapter, weaverNo: string): Promise<UserId | undefined> { return (await findFirst<UserDoc>(db, C.USERS, { weaverNo }))?._id; }
export async function confirmPendingAftersaleRefundWorkflow<TRes>(db: DbAdapter, opts: { packageId: string; confirmedExternalOrderIds?: string[]; resolvedRealRefundIds: string[]; reason?: string; now: number; commitRefunds: (ids: string[], r: string) => Promise<TRes> }): Promise<TRes> {
  const pkgId = asPackageId(opts.packageId);
  const pkg = await db.get<OrderPackageDoc>(C.ORDER_PACKAGES, pkgId);
  if (!pkg) throw nfErr(`订单包不存在：${opts.packageId}`);
  if (pkg.channel !== "douyin_online") throw vErr("该操作仅适用于抖店渠道包裹，小程序退款请走 admin.resolveRefund");
  const noteRealIds = typeof pkg.aftersaleNote === "string" ? [...pkg.aftersaleNote.matchAll(/真实退单\s*([A-Za-z0-9_-]+)/g)].map((m) => m[1]!).filter(Boolean) : [];
  const realIds = [...new Set([...opts.resolvedRealRefundIds.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean), ...noteRealIds])].filter((id) => !pkg.externalOrderIds.includes(id));
  const hasSynthNote = typeof pkg.aftersaleNote === "string" && pkg.aftersaleNote.includes("多SKU合成子单");
  const isAmbigSynth = pkg.externalOrderIds.length > 1 && pkg.externalOrderIds.some((id) => hasSyntheticChildSuffix(id)) && (hasSynthNote || (pkg.aftersaleOrderIds !== undefined && pkg.aftersaleOrderIds.length === pkg.externalOrderIds.length));
  const isSingleSynthHeld = pkg.externalOrderIds.length === 1 && hasSynthNote && hasSyntheticChildSuffix(pkg.externalOrderIds[0]!);
  if ((!opts.confirmedExternalOrderIds || opts.confirmedExternalOrderIds.length === 0) && (isAmbigSynth || isSingleSynthHeld)) {
    throw vErr("多SKU合成子单局部退单必须通过 confirmedExternalOrderIds 指定要确认退单的子单号，防止误杀健康子单");
  }
  let extIds: string[];
  let alreadySplitIds: string[] = [];
  if (opts.confirmedExternalOrderIds && opts.confirmedExternalOrderIds.length > 0) {
    const trimmed = opts.confirmedExternalOrderIds.map((id) => (typeof id === "string" ? id.trim() : ""));
    if (trimmed.some((id) => !id)) throw vErr("confirmedExternalOrderIds 包含空外部单号");
    const deduped = [...new Set(trimmed)];
    const allowed = new Set(pkg.externalOrderIds), invalid = deduped.filter((id) => !allowed.has(id));
    if (invalid.length > 0) {
      const survIdxMap = await getExternalOrderIndices(db, pkg.externalOrderIds, "fulfillment");
      const survParents = new Set([...survIdxMap.values()].map((idx) => idx.parentExternalOrderId?.trim()).filter((p): p is string => Boolean(p)));
      const parentIdxs = survParents.size > 0 ? await findExternalOrderIndicesByParent(db, [...survParents], "fulfillment") : [];
      const aliasSet = new Set(realIds);
      const rejected: string[] = [];
      for (const id of invalid) {
        const rawIdx = await getExternalOrderIndex(db, id, "dedup");
        const splitPkg = rawIdx && classifyExternalOrderIndex(rawIdx).kind === "fulfillment" && rawIdx.packageId !== pkg._id
          ? await db.get<OrderPackageDoc>(C.ORDER_PACKAGES, rawIdx.packageId)
          : null;
        const parentMatch = Boolean(rawIdx?.parentExternalOrderId?.trim() && survParents.has(rawIdx.parentExternalOrderId.trim()));
        const isCancelledSibling = Boolean(splitPkg && splitPkg.channel === "douyin_online" && (splitPkg.status === "cancelled_full" || splitPkg.status === "cancelled_made" || splitPkg.status === "returned") && splitPkg.externalOrderIds.includes(id) && parentMatch);
        if (!isCancelledSibling) { rejected.push(id); continue; }
        if (parentIdxs.some((d) => d.packageId === splitPkg!._id && !splitPkg!.externalOrderIds.includes(extractDouyinExternalOrderId(d)) && !aliasSet.has(extractDouyinExternalOrderId(d)))) rejected.push(id);
      }
      if (rejected.length > 0) throw vErr(`指定退单外部单号不属于该包裹：${rejected.join("、")}`);
      if (invalid.length < deduped.length) throw vErr("不可混传已拆出的退单号与当前包裹有效子单号");
      alreadySplitIds = invalid;
    }
    extIds = deduped;
  } else if (pkg.aftersaleOrderIds && pkg.aftersaleOrderIds.length > 0) extIds = pkg.aftersaleOrderIds;
  else if (pkg.externalOrderIds.length === 1) extIds = pkg.externalOrderIds;
  else if (pkg.externalOrderIds.length > 1) throw vErr("合单包裹缺少明确售后子单记录，请通过 confirmedExternalOrderIds 指定要确认退单的子单号");
  else extIds = [];
  if (!extIds.length) throw vErr("该包裹缺少关联抖店外部订单号");
  for (const id of extIds) {
    const rawIdx = await getExternalOrderIndex(db, id, "dedup");
    if (rawIdx && classifyExternalOrderIndex(rawIdx).kind !== "fulfillment") {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `外部单号 ${id} 的索引为非履约或歧义状态，已隔离禁止自动确认退单`);
    }
  }
  const res = await opts.commitRefunds(extIds, opts.reason ?? "运营后台确认已退单");
  const shouldCheckUnfreeze = isAmbigSynth || (alreadySplitIds.length > 0 && hasSynthNote);
  if (realIds.length > 0 || shouldCheckUnfreeze) {
    await db.transaction(async (tx) => {
      const raw0 = await getExternalOrderIndex(tx, extIds[0]!, "dedup");
      const cIdx = isFulfillmentExternalOrderIndex(raw0) ? raw0 : null;
      if (realIds.length > 0) {
        const allowFallback = !raw0 && pkg.orderIds.length === 1 && alreadySplitIds.length === 0 && !isAmbigSynth && pkg.externalOrderIds.length === 1 && pkg.externalOrderIds[0] === extIds[0];
        const resolvedOrderId = cIdx?.orderId ?? (allowFallback ? pkg.orderIds[0] : undefined);
        const resolvedPkgId = cIdx?.packageId ?? (allowFallback ? pkg._id : undefined);
        if (resolvedOrderId && resolvedPkgId) {
          for (const rid of realIds) {
            const exReal = await getExternalOrderIndex(tx, rid, "dedup");
            if (exReal) {
              if (classifyExternalOrderIndex(exReal).kind !== "fulfillment" || exReal.orderId !== resolvedOrderId || exReal.packageId !== resolvedPkgId) {
                throw new AppError(ERROR_CODES.CAS_CONFLICT, `真实退单号 ${rid} 索引已存在且归属不一致，请人工核查`);
              }
              continue;
            }
            const ins = await insertFulfillmentExternalOrderIndex(tx, {
              externalOrderId: rid, orderId: resolvedOrderId, packageId: resolvedPkgId,
              parentExternalOrderId: cIdx?.parentExternalOrderId, createdAt: opts.now,
            });
            if (!ins.inserted) throw new AppError(ERROR_CODES.CAS_CONFLICT, `真实退单号 ${rid} 索引写入并发冲突，请重试`);
          }
        }
      }
      if (shouldCheckUnfreeze) {
        const surv = await tx.get<OrderPackageDoc>(C.ORDER_PACKAGES, pkgId);
        const survExtId = surv?.externalOrderIds.length === 1 ? surv.externalOrderIds[0]! : "";
        const hasSurvSynthNote = typeof surv?.aftersaleNote === "string" && surv.aftersaleNote.includes("多SKU合成子单");
        const onlySurvPending = Boolean(survExtId) && (surv?.pendingAftersaleOrderIds ?? []).every((id) => id === survExtId) && Object.entries(surv?.orderAftersaleMap ?? {}).every(([k, v]) => v !== "pending_review" || k === survExtId);
        if (surv && surv.aftersaleState === "pending_review" && hasSurvSynthNote && onlySurvPending && hasSyntheticChildSuffix(survExtId) && extIds.every((id) => id !== survExtId)) {
          const survIdx = cIdx?.parentExternalOrderId?.trim() ? await getExternalOrderIndex(tx, survExtId, "fulfillment") : null;
          if (!cIdx?.parentExternalOrderId?.trim() || survIdx?.parentExternalOrderId?.trim() === cIdx.parentExternalOrderId.trim()) {
            const clearPatch = { ...CLEAR_AFTERSALE_PATCH, aftersaleNote: undefined, aftersaleReturnTrackingNo: undefined };
            const shouldReleaseHold = surv.status === "manual_hold" && !surv.assignedWeaverId && !surv.pendingRiskHoldReason && classifyDoudianPreDispatchAction({ buyerNote: surv.buyerNote, doudianRiskTags: surv.doudianRiskTags }) !== "hold_for_review";
            const ok = shouldReleaseHold
              ? (await transitionDoc(tx, C.ORDER_PACKAGES, surv, "waiting_dispatch", clearPatch, opts.now)).moved
              : (await atomicPatchStateDoc(tx, C.ORDER_PACKAGES, pkgId, (c) => c.aftersaleState === "pending_review", (c) => ({ ...clearPatch, version: c.version + 1, updatedAt: opts.now }))).updated;
            if (!ok) throw new AppError(ERROR_CODES.CAS_CONFLICT, "解冻合成子单健康兄弟包发生并发冲突，请重试");
          }
        }
      }
    });
  }
  return res;
}
export async function listWeaversOverview(db: DbAdapter) {
  const [users, enrollments, activePkgs, addrs] = await Promise.all([
    db.findWhere<UserDoc>(C.USERS, { funnelStage: "approved" }), db.findWhere<StyleEnrollmentDoc>(C.STYLE_ENROLLMENTS, { status: "certified" }),
    db.findWhere<OrderPackageDoc>(C.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.WEAVER_PRE_SHIP_ACTIVE } }), db.findWhere<AddressDoc>(C.ADDRESSES, { type: "weaver_send" }),
  ]);
  const stylesByW = new Map<string, string[]>(), inHandByW = new Map<string, number>(), addrByU = indexDefaultAddressesByOwner(addrs);
  for (const e of enrollments) { const a = stylesByW.get(e.weaverId) ?? []; if (!a.includes(e.skuCode)) a.push(e.skuCode); stylesByW.set(e.weaverId, a); }
  for (const p of activePkgs) if (p.assignedWeaverId) inHandByW.set(p.assignedWeaverId, (inHandByW.get(p.assignedWeaverId) ?? 0) + 1);
  return {
    weavers: users.map((u) => {
      const c = sanitizeUserForClient(u);
      return {
        userId: c._id, weaverNo: c.weaverNo ?? c._id, name: c.realName || c.nickname || c.weaverNo || c._id, region: c.cityQuotaKey || c.regionCode || "未分区",
        pool: c.pool ?? "mp", shippingMode: c.shippingMode ?? "auto_pickup", doudianShopId: c.doudianShopId ?? "D1", doudianAddrSyncState: c.doudianAddrSyncState ?? "pending_sync",
        doudianAddressAlias: c.doudianAddressAlias ?? `${c.doudianShopId ?? "D1"}-${c.weaverNo ?? c._id}-${c.realName || c.nickname || ""}`,
        creditScore: c.creditScore ?? 100, acceptingOrders: Boolean(c.acceptingOrders), inHandCount: inHandByW.get(c._id) ?? 0,
        completedCount: c.completedOrderCount ?? 0, certifiedStyles: stylesByW.get(c._id) ?? [], smartAddr: formatSmartAddress(addrByU.get(u._id)),
      };
    }).sort((a, b) => a.weaverNo.localeCompare(b.weaverNo)),
    d1SlotsUsed: countOccupiedSlotsFromWeavers(users, "D1"), d2SlotsUsed: countOccupiedSlotsFromWeavers(users, "D2"), doudianSlotLimit: 500,
  };
}
export async function getRecruitAdminStateSnapshot(db: DbAdapter) {
  const [cfgDoc, waitFunnels] = await Promise.all([db.get<SystemConfigDoc>(C.CONFIG, "recruitPolicy"), db.findWhere<RecruitFunnelDoc>(C.RECRUIT_FUNNEL, { stage: "wait_capacity" })]);
  const userById = await getManyByIds<UserDoc>(db, C.USERS, waitFunnels.map((f) => f.userId));
  const waitingByRegion: Record<string, string[]> = { jzh: [], south_central: [], national: [] };
  for (const f of waitFunnels) { const r = userById.get(f.userId)?.regionCode ?? "national"; waitingByRegion[r === "jzh" || r === "south_central" ? r : "national"]!.push(f.userId); }
  const raw = cfgDoc?.value ?? {};
  return {
    passPercentile: typeof raw.passPercentile === "number" ? raw.passPercentile : 30,
    regionGates: Array.isArray(raw.regionGates) ? raw.regionGates : [{ key: "jzh", name: "江浙沪核心区（浙 / 苏 / 沪）", open: true }, { key: "south_central", name: "次圈省市（皖 / 鲁 / 闽 / 粤）", open: false }, { key: "national", name: "全国其余省份（候补静默排队）", open: false }],
    quizBank: Array.isArray(raw.quizBank) ? raw.quizBank : [{ no: 1, title: "两张小熊挂件对比，你更愿意送闺蜜哪一只？", tag: "审美判断", weight: 15 }, { no: 2, title: "收到新图解遇到陌生针法，你平时怎么处理？", tag: "学习习惯", weight: 12 }, { no: 3, title: "家里每天大约有几小时安静的空闲时间？", tag: "工时稳定", weight: 10 }, { no: 4, title: "发现钩错两圈，通常会拆掉重来还是凑合藏线？", tag: "返工底线", weight: 18 }],
    waitingByRegion,
  };
}
function apportionByLargestRemainder(total: number, items: ReadonlyArray<{ key: string; weight: number }>): Map<string, number> {
  const out = new Map<string, number>();
  const cleanTotal = Math.max(0, Math.floor(total));
  const valid = items.map((it) => ({ key: it.key, w: Number.isFinite(it.weight) && it.weight > 0 ? it.weight : 0 }));
  const sumW = valid.reduce((s, it) => s + it.w, 0);
  if (cleanTotal === 0 || sumW <= 0) {
    for (const it of valid) out.set(it.key, 0);
    return out;
  }
  const scored = valid.map((it, idx) => {
    const exact = (cleanTotal * it.w) / sumW;
    const base = Math.floor(exact);
    return { key: it.key, base, rem: exact - base, idx };
  });
  let leftover = cleanTotal - scored.reduce((s, it) => s + it.base, 0);
  const byRem = [...scored].sort((a, b) => b.rem - a.rem || a.idx - b.idx);
  for (let i = 0; i < leftover && i < byRem.length; i++) byRem[i]!.base += 1;
  for (const s of scored) out.set(s.key, s.base);
  return out;
}
async function loadStockSnapCtx(db: DbAdapter, opts: { horizonDays?: number; doudianShopId?: string; shareWeights?: Record<string, number>; fallbackLegalEntityId?: string; now: number; computeMonthSalesFen: MonthSalesFn }) {
  if (opts.horizonDays !== undefined && (!Number.isSafeInteger(opts.horizonDays) || opts.horizonDays < 1 || opts.horizonDays > 14)) {
    throw vErr(`参数 horizonDays 须为 1–14 天的整数（预留 24 小时揽收缓冲，当前：${opts.horizonDays}）`);
  }
  const dispCfg = await getTypedConfig(db, "dispatch"), horizonDays = opts.horizonDays ?? cfgInt(dispCfg, "douyinHorizonDays", 5, 1, 14);
  const { basePlan, finCfg } = await computeLiveSafeStockSnapshot(db, { nowUtcMs: opts.now, horizonDays, shopFilter: opts.doudianShopId, ...(opts.shareWeights ? { shareWeights: opts.shareWeights } : {}) });
  const effId = cfgStr(finCfg, "legalEntityId", opts.fallbackLegalEntityId) ?? D.finance.legalEntityId;
  return { basePlan, finCfg, effId, finCfgWithEntity: { ...finCfg, legalEntityId: effId }, currentMonthSalesFen: await opts.computeMonthSalesFen(effId) };
}
function computeTaxBrakeBudgetMap(
  finCfg: KnownSystemConfigMap["finance"], effId: string, currentMonthSalesFen: number,
  weightedSkus: ReadonlyArray<{ key: string; weight: number }>, minItems: number,
): Map<string, number> | null {
  const warnFen = typeof finCfg.monthlyRevenueTaxAlertFen === "number" ? finCfg.monthlyRevenueTaxAlertFen : D.finance.monthlyRevenueTaxAlertFen;
  const hardStopFen = typeof finCfg.taxBrakeFen === "number" ? finCfg.taxBrakeFen : D.finance.taxBrakeFen;
  const isLtdDefault = effId === "ltd" && (finCfg.taxBrakeFen === undefined || finCfg.taxBrakeFen === D.finance.taxBrakeFen);
  if (isLtdDefault || currentMonthSalesFen < warnFen || weightedSkus.length < minItems) return null;
  return apportionByLargestRemainder(Math.max(0, hardStopFen - currentMonthSalesFen), weightedSkus);
}
export async function computeLiveSafeStockPlanSnapshot(db: DbAdapter, opts: { horizonDays?: number; doudianShopId?: string; shareWeights?: unknown; fallbackLegalEntityId?: string; now: number; computeMonthSalesFen: MonthSalesFn }) {
  const rawW = opts.shareWeights !== undefined && opts.shareWeights !== null ? reqO(opts.shareWeights, "shareWeights") : {}, weights: Record<string, number> = {};
  for (const [k, v] of Object.entries(rawW)) { const num = requireFiniteNumber(v, `shareWeights.${k}`); if (num < 0) throw vErr(`参数 shareWeights.${k} 不能为负数`); weights[k] = num; }
  const [{ basePlan, finCfg, effId, finCfgWithEntity, currentMonthSalesFen }, products, styles] = await Promise.all([
    loadStockSnapCtx(db, { ...opts, shareWeights: weights }), db.findWhere<ProductDoc>(C.PRODUCTS, {}), db.findWhere<StyleDoc>(C.STYLES, { status: "active" }),
  ]);
  const priceBySku = new Map<string, number>(), styleBySku = new Map<string, StyleDoc>(styles.map((s) => [s._id, s]));
  for (const prod of products) if (prod.skuCode && Number(prod.priceFen) > 0 && (!priceBySku.has(prod.skuCode) || prod.isOnSale)) priceBySku.set(prod.skuCode, Number(prod.priceFen));
  const resolvePrice = (skuCode: string) => {
    const direct = priceBySku.get(skuCode);
    if (direct && direct > 0) return direct;
    const st = styleBySku.get(skuCode), costFloor = st ? Number(st.craftFeeFen ?? 0) + Number(st.yarnPoolAccrualFen ?? 0) : 0;
    if (skuCode.endsWith("-CUST")) {
      const baseSku = skuCode.slice(0, -5), basePrice = priceBySku.get(baseSku), baseSt = st ?? styleBySku.get(baseSku);
      if (basePrice && basePrice > 0) return Math.max(costFloor, basePrice + Number(baseSt?.customCraftBonusFen ?? 0));
    }
    return Math.max(5800, costFloor);
  };
  const entries = Object.entries(basePlan);
  const budgetBySku = computeTaxBrakeBudgetMap(
    finCfg, effId, currentMonthSalesFen,
    entries.filter(([, e]) => e.craftCapacity > 0).map(([sku]) => ({ key: sku, weight: typeof weights[sku] === "number" && weights[sku]! > 0 ? weights[sku]! : 1 })),
    2,
  );
  return Object.fromEntries(entries.map(([skuCode, entry]) => {
    const bo = budgetBySku && entry.craftCapacity > 0 ? budgetBySku.get(skuCode) : undefined;
    return [skuCode, applyTaxBrakeToPlanEntry(entry, currentMonthSalesFen, resolvePrice(skuCode), finCfgWithEntity, bo !== undefined ? { remainingBudgetOverrideFen: bo } : undefined)];
  }));
}
export async function computePublishedCatalogStockAllocation<TPub extends PubCatalogRes>(
  db: DbAdapter, opts: { now: number; horizonDays?: number; doudianShopId?: string; fallbackLegalEntityId?: string; published: TPub; computeMonthSalesFen: MonthSalesFn },
) {
  const { basePlan, finCfg, effId, finCfgWithEntity, currentMonthSalesFen } = await loadStockSnapCtx(db, opts);
  const skuPlan = basePlan[opts.published.style._id] ?? { readyStock: 0, craftCapacity: 0, totalSafeQty: 0 };
  const baseBrakeRes = applyTaxBrakeToPlanEntry(skuPlan, currentMonthSalesFen, Number(opts.published.product.priceFen), finCfgWithEntity);
  const draftSkus = opts.published.doudianDraftSpec.skus;
  let allocatedSkus: Array<(typeof draftSkus)[number] & { initialSafeStock: number }>;
  let initialSafeStock = baseBrakeRes.taxBrake.adjustedSafeQty, baseSafeStock = skuPlan.totalSafeQty, readyStock = skuPlan.readyStock, craftCapacity = skuPlan.craftCapacity, taxBrake = baseBrakeRes.taxBrake;
  if (draftSkus.length <= 1) {
    allocatedSkus = draftSkus.map((s) => ({ ...s, initialSafeStock }));
  } else if (draftSkus.every((s) => Boolean(basePlan[s.skuCode]))) {
    const budgetBySku = computeTaxBrakeBudgetMap(
      finCfg, effId, currentMonthSalesFen,
      draftSkus.filter((s) => (basePlan[s.skuCode]?.craftCapacity ?? 0) > 0).map((s) => ({ key: s.skuCode, weight: basePlan[s.skuCode]!.craftCapacity })),
      1,
    );
    let sumSafe = 0, sumBase = 0, sumReady = 0, sumCraft = 0;
    allocatedSkus = draftSkus.map((s) => {
      const perEntry = basePlan[s.skuCode]!;
      const perPrice = s.priceFen > 0 ? s.priceFen : Number(opts.published.product.priceFen);
      const bo = budgetBySku && perEntry.craftCapacity > 0 ? budgetBySku.get(s.skuCode) : undefined;
      const perRes = applyTaxBrakeToPlanEntry(perEntry, currentMonthSalesFen, perPrice, finCfgWithEntity, bo !== undefined ? { remainingBudgetOverrideFen: bo } : undefined);
      sumSafe += perRes.taxBrake.adjustedSafeQty; sumBase += perEntry.totalSafeQty; sumReady += perEntry.readyStock; sumCraft += perRes.craftCapacity;
      if (perRes.taxBrake.brakeLevel === "hard_stop" || (perRes.taxBrake.brakeLevel === "throttle" && taxBrake.brakeLevel === "normal")) taxBrake = perRes.taxBrake;
      return { ...s, initialSafeStock: perRes.taxBrake.adjustedSafeQty };
    });
    initialSafeStock = sumSafe; baseSafeStock = sumBase; readyStock = sumReady; craftCapacity = sumCraft;
    taxBrake = { ...taxBrake, adjustedSafeQty: sumSafe, craftCapQty: sumCraft, readyStockQty: sumReady };
  } else {
    const split = apportionByLargestRemainder(initialSafeStock, draftSkus.map((s) => ({ key: s.skuCode, weight: 1 })));
    allocatedSkus = draftSkus.map((s) => ({ ...s, initialSafeStock: split.get(s.skuCode) ?? 0 }));
  }
  return { ...opts.published, initialSafeStock, baseSafeStock, readyStock, craftCapacity, currentMonthSalesFen, taxBrake, doudianDraftSpec: { ...opts.published.doudianDraftSpec, skus: allocatedSkus } };
}
export async function prepareCommitDouyinCsvContext(db: DbAdapter, opts: { now: number; skipCoolingOff: boolean; explicitDispatchableAt?: number; saleMode: "presale" | "spot"; fallbackLegalEntityId?: string; autoDispatchNow: boolean }) {
  let dispatchableAtMs = opts.explicitDispatchableAt ?? opts.now, spotDispatchableAtMs: number | undefined;
  if (opts.explicitDispatchableAt === undefined) {
    if (opts.skipCoolingOff) { dispatchableAtMs = opts.now; spotDispatchableAtMs = opts.now; }
    else {
      const cfg = await getTypedConfig(db, "doudian"), coolMin = opts.saleMode === "spot" ? cfg.spotCoolMin : cfg.presaleCoolMin;
      if (typeof coolMin === "number" && Number.isSafeInteger(coolMin) && coolMin >= 0) dispatchableAtMs = opts.now + coolMin * MINUTE_MS;
      if (typeof cfg.spotCoolMin === "number" && Number.isSafeInteger(cfg.spotCoolMin) && cfg.spotCoolMin >= 0) spotDispatchableAtMs = opts.now + cfg.spotCoolMin * MINUTE_MS;
    }
  }
  const [finCfg, dispCfg] = await Promise.all([getTypedConfig(db, "finance"), opts.autoDispatchNow ? getTypedConfig(db, "dispatch") : Promise.resolve(null)]);
  return {
    dispatchableAtMs, ...(spotDispatchableAtMs !== undefined ? { spotDispatchableAtMs } : {}), legalEntityId: cfgStr(finCfg, "legalEntityId", opts.fallbackLegalEntityId),
    dispatchTickCfg: dispCfg ? compact({ mpHorizonDays: typeof dispCfg.miniappHorizonDays === "number" ? dispCfg.miniappHorizonDays : undefined, liveHorizonDays: typeof dispCfg.douyinHorizonDays === "number" ? dispCfg.douyinHorizonDays : undefined, dispatchWindow: resolveDispatchWindow(dispCfg) }) : null,
  };
}

import {
  COLLECTIONS, PACKAGE_STATUS_GROUPS, allocateUnassignedBacklogToWeavers, buildHorizonDateSet, computeSafeLiveStockPlan, computeTaxBrakeSafeStock, computeWeaverFreeMin, formatCstYmd,
  isDoudianDispatchEligibleWeaver, normalizeDoudianShopId, type CapacityWeaverInput, type OrderPackageDoc, type ProductDoc, type StyleDoc, type StyleEnrollmentDoc,
  type TaxBrakeStockResult, type UserDoc, type WeaverStockDoc
} from "@wxtz/shared";
import { DEFAULT_SETTINGS_VALUES, getTypedConfig } from "./config.ts";
import type { DbAdapter } from "./db.ts";
import { DEFAULT_DISPATCH_MIN_CREDIT_SCORE } from "./eligibility.ts";

export interface WeaverBacklogSummary {
  backlogByWeaver: Map<string, number>; stalledWeavers: Set<string>; pendingOfferCountByWeaver: Map<string, number>;
  mpUnassignedAllMin: number; mpUnassignedBySkuMin: Map<string, number>;
}
export interface ProductSellabilityResult {
  sellable: boolean; availableReadyUnits: number; reason?: "temporarily_sold_out" | "off_sale";
  stocks: WeaverStockDoc[]; requiresReadyStockReserve: boolean;
}
export function summarizeWeaverBacklog(
  packages: readonly Pick<OrderPackageDoc, "assignedWeaverId" | "status" | "isReadyStockReuse" | "totalMin" | "queueSeq" | "stallPromptedAt" | "channel" | "itemsSnapshot" | "earlyRefundPendingAt">[],
): WeaverBacklogSummary {
  const backlogByWeaver = new Map<string, number>(), stalledWeavers = new Set<string>();
  const pendingOfferCountByWeaver = new Map<string, number>(), mpUnassignedBySkuMin = new Map<string, number>();
  let mpUnassignedAllMin = 0;
  for (const p of packages) {
    if (p.assignedWeaverId) {
      if (p.status === "offered") pendingOfferCountByWeaver.set(p.assignedWeaverId, (pendingOfferCountByWeaver.get(p.assignedWeaverId) ?? 0) + 1);
      if (!p.isReadyStockReuse && !p.earlyRefundPendingAt) backlogByWeaver.set(p.assignedWeaverId, (backlogByWeaver.get(p.assignedWeaverId) ?? 0) + p.totalMin);
      if (p.status === "making" && p.queueSeq === 1 && p.stallPromptedAt && !p.earlyRefundPendingAt) stalledWeavers.add(p.assignedWeaverId);
    } else if ((p.status === "waiting_dispatch" || p.status === "confirming") && !p.isReadyStockReuse && p.channel === "mp_wechat") {
      mpUnassignedAllMin += p.totalMin;
      for (const sku of new Set(p.itemsSnapshot.map((it) => it.skuCode))) mpUnassignedBySkuMin.set(sku, (mpUnassignedBySkuMin.get(sku) ?? 0) + p.totalMin);
    }
  }
  return { backlogByWeaver, stalledWeavers, pendingOfferCountByWeaver, mpUnassignedAllMin, mpUnassignedBySkuMin };
}
export function indexCertifiedEnrollments(enrollments: readonly Pick<StyleEnrollmentDoc, "weaverId" | "skuCode">[]) {
  const byWeaver = new Map<string, Set<string>>(), bySku = new Map<string, Set<string>>();
  for (const e of enrollments) {
    (byWeaver.get(e.weaverId) ?? byWeaver.set(e.weaverId, new Set()).get(e.weaverId)!).add(e.skuCode);
    (bySku.get(e.skuCode) ?? bySku.set(e.skuCode, new Set()).get(e.skuCode)!).add(e.weaverId);
  }
  return { byWeaver, bySku };
}
export const isCapacityEligibleWeaver = (w: Pick<UserDoc, "_id" | "exitStatus" | "penaltyPauseUntil">, nowUtcMs: number, excludeUserId?: string): boolean =>
  w._id !== excludeUserId && w.exitStatus !== "exiting" && w.exitStatus !== "exited" && !(w.penaltyPauseUntil && w.penaltyPauseUntil > nowUtcMs);
export const toCapacityWeaverInput = (
  w: Pick<UserDoc, "_id" | "acceptingOrders" | "pauseUntil" | "restDays" | "dailyCapacityMin" | "speedFactor">,
  backlogMin: number, isStalledHead = false, certifiedStyleCodes?: readonly string[] | ReadonlySet<string>,
): CapacityWeaverInput => ({
  userId: w._id, acceptingOrders: w.acceptingOrders, pauseUntil: w.pauseUntil, restDays: w.restDays ?? [],
  dailyCapacityMin: w.dailyCapacityMin, speedFactor: w.speedFactor, backlogMin, isStalledHead,
  ...(certifiedStyleCodes !== undefined ? { certifiedStyleCodes } : {}),
});
export function isLiveCapacityEligibleWeaver(w: UserDoc, nowUtcMs: number, shopFilter?: string): boolean {
  if (w.exitStatus === "exiting" || w.exitStatus === "exited") return false;
  if ((w.pauseUntil !== undefined && w.pauseUntil > nowUtcMs) || (w.penaltyPauseUntil !== undefined && w.penaltyPauseUntil > nowUtcMs)) return false;
  return (w.creditScore ?? 100) >= DEFAULT_DISPATCH_MIN_CREDIT_SCORE && isDoudianDispatchEligibleWeaver(w, shopFilter);
}
function isExpiredTimedPauseWeaver(
  w: Pick<UserDoc, "acceptingOrders" | "pauseUntil" | "exitStatus">,
  nowUtcMs: number,
): boolean {
  return !w.acceptingOrders
    && typeof w.pauseUntil === "number"
    && w.pauseUntil <= nowUtcMs
    && w.exitStatus !== "exiting"
    && w.exitStatus !== "exited";
}
function withEffectiveTimedPauseResumed(w: UserDoc): UserDoc {
  const next: UserDoc = { ...w, acceptingOrders: true };
  delete next.pauseUntil;
  return next;
}
export async function computeLiveSafeStockSnapshot(
  db: DbAdapter,
  opts: { nowUtcMs: number; horizonDays: number; shopFilter?: string; shareWeights?: Readonly<Record<string, number>> },
) {
  const [styles, acceptingLiveWeavers, expiredPausedLiveWeavers, activePkgs, unassignedBacklogPkgs, stocks, enrollments, finCfg] = await Promise.all([
    db.findWhere<StyleDoc>(COLLECTIONS.STYLES, { status: "active" }),
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { pool: "live", funnelStage: "approved", acceptingOrders: true }),
    db.findWhere<UserDoc>(
      COLLECTIONS.USERS,
      { pool: "live", funnelStage: "approved", acceptingOrders: false },
      (u) => isExpiredTimedPauseWeaver(u, opts.nowUtcMs),
    ),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: PACKAGE_STATUS_GROUPS.CAPACITY_ACTIVE_WORKLOAD } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { channel: "douyin_online", status: { $in: PACKAGE_STATUS_GROUPS.UNASSIGNED_BACKLOG } }),
    db.findWhere<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, { availableQty: { $gt: 0 } }),
    db.findWhere<StyleEnrollmentDoc>(COLLECTIONS.STYLE_ENROLLMENTS, { status: "certified" }),
    getTypedConfig(db, "finance"),
  ]);
  const liveById = new Map<string, UserDoc>();
  for (const w of acceptingLiveWeavers) liveById.set(w._id, w);
  for (const w of expiredPausedLiveWeavers) {
    if (!liveById.has(w._id)) liveById.set(w._id, withEffectiveTimedPauseResumed(w));
  }
  const todayYmd = formatCstYmd(opts.nowUtcMs);
  const liveWeavers = [...liveById.values()]
    .filter((w) => isLiveCapacityEligibleWeaver(w, opts.nowUtcMs, opts.shopFilter))
    .sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
  const { byWeaver } = indexCertifiedEnrollments(enrollments);
  const { backlogByWeaver, stalledWeavers } = summarizeWeaverBacklog(activePkgs);
  const eligibleStockIds = new Set<string>(liveWeavers.filter((w) => !stalledWeavers.has(w._id) && !(w.restDays ?? []).includes(todayYmd)).map((w) => w._id));
  const styleMap = new Map<string, StyleDoc>(styles.map((st) => [st._id, st]));
  const sharedCapOpts = {
    nowUtcMs: opts.nowUtcMs,
    horizonDays: opts.horizonDays,
    precomputedHorizonDates: buildHorizonDateSet(opts.nowUtcMs, opts.horizonDays),
  };
  const stockBySku = new Map<string, number>();
  for (const s of stocks) if (eligibleStockIds.has(s.weaverId)) stockBySku.set(s.skuCode, (stockBySku.get(s.skuCode) ?? 0) + s.availableQty);
  const targetShop = opts.shopFilter ? normalizeDoudianShopId(opts.shopFilter) : undefined;
  const unassignedDemands: Array<{ totalMin: number; requiredEnrollmentSkus?: string[] }> = [];
  for (const p of unassignedBacklogPkgs) {
    if (p.isReadyStockReuse || p.totalMin <= 0) continue;
    if (targetShop && normalizeDoudianShopId(p.doudianShopId) !== targetShop) continue;
    let remainingMin = 0;
    const reqSkusSet = new Set<string>();
    for (const it of p.itemsSnapshot) {
      if (!Number.isInteger(it.qty) || it.qty <= 0) continue;
      const availStock = stockBySku.get(it.skuCode) ?? 0;
      const coveredByStock = Math.min(availStock, it.qty);
      if (coveredByStock > 0) stockBySku.set(it.skuCode, availStock - coveredByStock);
      const unbackedQty = it.qty - coveredByStock;
      if (unbackedQty > 0) {
        remainingMin += it.standardMin * unbackedQty;
        if (styleMap.get(it.skuCode)?.requiresEnrollment) reqSkusSet.add(it.skuCode);
      }
    }
    if (remainingMin > 0) {
      const reqSkus = [...reqSkusSet];
      unassignedDemands.push({ totalMin: remainingMin, ...(reqSkus.length > 0 ? { requiredEnrollmentSkus: reqSkus } : {}) });
    }
  }
  const baseWeaverInputs = liveWeavers.map((w) => toCapacityWeaverInput(w, backlogByWeaver.get(w._id) ?? 0, stalledWeavers.has(w._id), byWeaver.get(w._id) ?? []));
  const adjustedWeaverInputs = allocateUnassignedBacklogToWeavers(baseWeaverInputs, unassignedDemands, sharedCapOpts);
  const basePlan = computeSafeLiveStockPlan(
    adjustedWeaverInputs,
    styles.map((st) => ({
      style: { skuCode: st._id, standardMin: st.standardMin, requiresEnrollment: st.requiresEnrollment },
      shareWeight: opts.shareWeights?.[st._id] ?? 1,
      availableReadyStock: stockBySku.get(st._id) ?? 0,
    })),
    sharedCapOpts,
  );
  return { basePlan, finCfg };
}
export function applyTaxBrakeToPlanEntry(
  entry: { readyStock: number; craftCapacity: number; totalSafeQty: number },
  currentMonthSalesFen: number,
  unitPriceFen: number,
  finCfg: { legalEntityId?: string; monthlyRevenueTaxAlertFen?: number; taxBrakeFen?: number },
  opts?: { remainingBudgetOverrideFen?: number },
): { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: TaxBrakeStockResult } {
  if (finCfg.legalEntityId === "ltd" && (finCfg.taxBrakeFen === undefined || finCfg.taxBrakeFen === DEFAULT_SETTINGS_VALUES.finance.taxBrakeFen)) {
    return {
      readyStock: entry.readyStock,
      craftCapacity: entry.craftCapacity,
      totalSafeQty: entry.totalSafeQty,
      taxBrake: {
        adjustedSafeQty: entry.totalSafeQty,
        craftCapQty: entry.craftCapacity,
        readyStockQty: entry.readyStock,
        brakeLevel: "normal",
      },
    };
  }
  const effectiveHardStop = typeof finCfg.taxBrakeFen === "number" ? finCfg.taxBrakeFen : 9_500_000;
  const taxBrake = computeTaxBrakeSafeStock({
    baseSafeQty: entry.totalSafeQty, readyStockQty: entry.readyStock, currentMonthSalesFen: Number(currentMonthSalesFen), unitPriceFen,
    ...(typeof finCfg.monthlyRevenueTaxAlertFen === "number" ? { warnThresholdFen: finCfg.monthlyRevenueTaxAlertFen } : {}),
    hardStopFen: effectiveHardStop,
    ...(opts?.remainingBudgetOverrideFen !== undefined ? { remainingBudgetOverrideFen: opts.remainingBudgetOverrideFen } : {}),
  });
  return { readyStock: entry.readyStock, craftCapacity: taxBrake.craftCapQty, totalSafeQty: taxBrake.adjustedSafeQty, taxBrake };
}
export function evaluateStyleSellabilityBatch(params: {
  products: readonly ProductDoc[]; styleMap: ReadonlyMap<string, StyleDoc>; weavers: readonly UserDoc[];
  inFlightPkgs: readonly OrderPackageDoc[]; stocks: readonly WeaverStockDoc[]; enrollments: readonly StyleEnrollmentDoc[];
  buyerUserId?: string; qty?: number; horizonDays?: number; nowUtcMs: number;
}): Record<string, ProductSellabilityResult> {
  const qty = params.qty ?? 1, horizonDays = params.horizonDays ?? 3;
  const sharedOpts = { nowUtcMs: params.nowUtcMs, horizonDays, precomputedHorizonDates: buildHorizonDateSet(params.nowUtcMs, horizonDays) };
  const { bySku: certifiedBySku } = indexCertifiedEnrollments(params.enrollments);
  const backlog = summarizeWeaverBacklog(params.inFlightPkgs);
  const weaverById = new Map<string, UserDoc>(params.weavers.map((w) => [w._id, w]));
  const eligibleWeaverIds = new Set<string>();
  const freeMinByWeaver = new Map<string, number>();
  for (const w of params.weavers) {
    if (!isCapacityEligibleWeaver(w, params.nowUtcMs, params.buyerUserId)) continue;
    if (!w.acceptingOrders || (w.pauseUntil !== undefined && w.pauseUntil > params.nowUtcMs) || backlog.stalledWeavers.has(w._id)) continue;
    if ((w.creditScore ?? 100) < DEFAULT_DISPATCH_MIN_CREDIT_SCORE) continue;
    eligibleWeaverIds.add(w._id);
    const free = computeWeaverFreeMin(toCapacityWeaverInput(w, backlog.backlogByWeaver.get(w._id) ?? 0, false), sharedOpts);
    if (free > 0) freeMinByWeaver.set(w._id, free);
  }
  const stocksBySku = new Map<string, WeaverStockDoc[]>();
  for (const s of params.stocks) {
    if (s.availableQty <= 0) continue;
    if (params.buyerUserId && s.weaverId === params.buyerUserId) continue;
    if (backlog.stalledWeavers.has(s.weaverId)) continue;
    if (weaverById.has(s.weaverId) && !eligibleWeaverIds.has(s.weaverId)) continue;
    (stocksBySku.get(s.skuCode) ?? stocksBySku.set(s.skuCode, []).get(s.skuCode)!).push(s);
  }
  const out: Record<string, ProductSellabilityResult> = {};
  for (const prod of params.products) {
    const skuStocks = stocksBySku.get(prod.skuCode) ?? [];
    let availableReadyUnits = 0, maxSingleReady = 0;
    for (const s of skuStocks) { availableReadyUnits += s.availableQty; if (s.availableQty > maxSingleReady) maxSingleReady = s.availableQty; }
    const makeRes = (sellable: boolean, requiresReadyStockReserve: boolean, reason?: "temporarily_sold_out" | "off_sale"): ProductSellabilityResult =>
      ({ sellable, availableReadyUnits, ...(reason ? { reason } : {}), stocks: skuStocks, requiresReadyStockReserve });
    if (prod.saleType === "ready_stock") { out[prod._id] = maxSingleReady >= qty ? makeRes(true, true) : makeRes(false, true, "temporarily_sold_out"); continue; }
    const style = params.styleMap.get(prod.skuCode);
    if (!style || style.status !== "active") { out[prod._id] = makeRes(false, false, "off_sale"); continue; }
    const requiredMin = style.standardMin * qty;
    if (!Number.isSafeInteger(requiredMin) || requiredMin <= 0) { out[prod._id] = makeRes(false, false, "temporarily_sold_out"); continue; }
    const certSet = style.requiresEnrollment ? (certifiedBySku.get(style._id) ?? new Set<string>()) : null;
    let maxSingleUnits = 0, totalPoolFreeMin = 0;
    for (const [wid, freeMin] of freeMinByWeaver) {
      if (certSet && !certSet.has(wid)) continue;
      const units = Math.floor(freeMin / style.standardMin);
      if (units > maxSingleUnits) maxSingleUnits = units;
      if (units > 0) totalPoolFreeMin += freeMin;
    }
    const unassignedMin = style.requiresEnrollment ? (backlog.mpUnassignedBySkuMin.get(style._id) ?? 0) : backlog.mpUnassignedAllMin;
    out[prod._id] = maxSingleUnits >= qty && totalPoolFreeMin - unassignedMin >= requiredMin ? makeRes(true, false) : maxSingleReady >= qty ? makeRes(true, true) : makeRes(false, false, "temporarily_sold_out");
  }
  return out;
}
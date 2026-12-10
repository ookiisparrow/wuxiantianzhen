import {
  COLLECTIONS, DAY_MS, HOUR_MS, AppError, ERROR_CODES, addAwakeHoursCst,
  buildHorizonDateSet, computeWeaverFreeMin, inferRegionFromProvince,
  isDoudianDispatchEligibleWeaver, isUrgentBreakRegionProtect, normalizeDoudianShopId, normalizeProvinceBase,
  type DispatchOfferDoc, type OrderPackageDoc, type PatternDoc, type ShipmentDoc, type StyleDoc,
  type StyleEnrollmentDoc, type UserDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import { assertNotSelfOrder } from "../kit/auth.ts";
import {
  indexCertifiedEnrollments, isCapacityEligibleWeaver,
  summarizeWeaverBacklog, toCapacityWeaverInput,
} from "../kit/capacity.ts";
import { runBounded } from "../kit/concurrency.ts";
import { isWithinDispatchWindowCst } from "../kit/config.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { isWeaverReadyForPackage } from "../kit/eligibility.ts";
import { dispatchOfferId, weaverStockId } from "../kit/ids.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import {
  commitPaidStockReservationStrict, consumeReadyStockForAcceptedOffer,
  releaseReservationsByDocIdsTx, releaseStockReservationForOrderOrPackage,
} from "../kit/stockLock.ts";
import { mustTransitionDoc, transitionDoc } from "../kit/transition.ts";

const BATCH_CONCURRENCY = 16;
const DEFAULT_MAX_WAITING_PER_TICK = 300;
const UNASSIGN_OFFERED_PATCH = { assignedWeaverId: undefined, isReadyStockReuse: false, reservedStockDocId: undefined } as const;
const RECLAIM_MAKING_PATCH = { assignedWeaverId: undefined, queueSeq: undefined, stallPromptedAt: undefined } as const;

class TxAbortSentinel extends Error {
  constructor() { super("TX_ABORT_SENTINEL"); }
}

interface PreparedWeaver {
  weaver: UserDoc;
  provinceNorm: string;
  grossBudgetMp: number;
  grossBudgetLive: number;
  certifiedSet?: ReadonlySet<string>;
}

interface ScoredCandidate {
  weaver: UserDoc;
  tier: DispatchOfferDoc["matchTier"];
  tierRank: number;
  isStockReuse: boolean;
  usesPaidReservation: boolean;
  stockDocId?: string;
}

const isCasAbort = (err: unknown): boolean =>
  err instanceof TxAbortSentinel || (err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT);

const isStaleOffer = (pkg: OrderPackageDoc | null | undefined, off: DispatchOfferDoc): boolean =>
  !pkg || pkg.status !== "offered" || pkg.assignedWeaverId !== off.weaverId || pkg.attemptCount !== off.attemptNo;

function sumReservedForPkg(st: WeaverStockDoc, orderSet: ReadonlySet<string>, pkgId: string): number {
  let sum = 0;
  for (const r of st.reservations) if (orderSet.has(r.orderId) || r.packageId === pkgId) sum += r.qty;
  return sum;
}

async function revertOfferedPackageToWaiting(
  tx: DbAdapter,
  offer: DispatchOfferDoc,
  pkg: OrderPackageDoc,
  offerTo: "rejected" | "cancelled" | "timeout",
  now: number,
  strictPkgConflictMsg?: string,
): Promise<OrderPackageDoc | null> {
  const oTr = await transitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, offer, offerTo, { respondedAt: now }, now);
  if (!oTr.moved) {
    if (strictPkgConflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
    return null;
  }
  const pTr = await transitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", UNASSIGN_OFFERED_PATCH, now);
  if (!pTr.moved || !pTr.doc) {
    if (strictPkgConflictMsg) throw new AppError(ERROR_CODES.CAS_CONFLICT, strictPkgConflictMsg);
    throw new TxAbortSentinel();
  }
  const stockDocIds = new Set<string>();
  if (pkg.reservedStockDocId) stockDocIds.add(pkg.reservedStockDocId);
  if (pkg.isReadyStockReuse && pkg.itemsSnapshot.length === 1) {
    stockDocIds.add(weaverStockId(offer.weaverId, pkg.itemsSnapshot[0]!.skuCode));
  }
  if (stockDocIds.size > 0) {
    const orderSet = new Set(pkg.orderIds);
    await releaseReservationsByDocIdsTx(
      tx,
      [...stockDocIds],
      (r) => orderSet.has(r.orderId) || r.packageId === pkg._id || r.orderId === pkg._id,
      now,
    );
  }
  return pTr.doc;
}

/**
 * Promotes matured `confirming` packages into `waiting_dispatch`, then dispatches `waiting_dispatch`
 * packages by priority tier (`stock -> same_province -> same_region -> national`) within channel horizons.
 */
export async function dispatchPoolTick(
  db: DbAdapter,
  params: {
    nowUtcMs?: number;
    mpHorizonDays?: number;
    liveHorizonDays?: number;
    dispatchWindow?: { start: string; end: string };
    maxSimultaneousOffersPerWeaver?: number;
    maxDispatchAttempts?: number;
    maxWaitingPerTick?: number;
  } = {},
): Promise<{ promotedConfirming: number; dispatchedCount: number; movedToManualHold: number; outsideDispatchWindow?: boolean }> {
  const now = params.nowUtcMs ?? Date.now();
  const mpHorizon = params.mpHorizonDays ?? 3;
  const liveHorizon = params.liveHorizonDays ?? 5;
  const maxOffersPerWeaver = params.maxSimultaneousOffersPerWeaver ?? 3;
  const maxAttempts = params.maxDispatchAttempts ?? 5;
  const maxWaiting = params.maxWaitingPerTick ?? DEFAULT_MAX_WAITING_PER_TICK;

  let promotedConfirming = 0;
  let dispatchedCount = 0;
  let movedToManualHold = 0;

  const isDispatchEligiblePkg = (pkg: OrderPackageDoc): boolean =>
    (!pkg.aftersaleState || pkg.aftersaleState === "resolved") && !pkg.earlyRefundPendingAt;

  const confirming = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES, { status: "confirming", dispatchableAt: { $lte: now } }, isDispatchEligiblePkg,
    { orderBy: { field: "dispatchableAt", direction: "asc" }, limit: maxWaiting },
  );
  await runBounded(confirming, BATCH_CONCURRENCY, async (pkg) => {
    if (!isDispatchEligiblePkg(pkg)) return;
    if ((await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", undefined, now)).moved) promotedConfirming++;
  });

  if (params.dispatchWindow && !isWithinDispatchWindowCst(now, params.dispatchWindow.start, params.dispatchWindow.end)) {
    return { promotedConfirming, dispatchedCount: 0, movedToManualHold: 0, outsideDispatchWindow: true };
  }

  const waiting = await db.findWhere<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES, { status: "waiting_dispatch", dispatchableAt: { $lte: now } }, isDispatchEligiblePkg,
  );
  if (waiting.length === 0) return { promotedConfirming, dispatchedCount: 0, movedToManualHold: 0 };

  const exhausted: OrderPackageDoc[] = [];
  const allDispatchable: OrderPackageDoc[] = [];
  for (const pkg of waiting) {
    if (!isDispatchEligiblePkg(pkg)) continue;
    (pkg.attemptCount - (pkg.lastManualResetAttempt ?? 0) >= maxAttempts ? exhausted : allDispatchable).push(pkg);
  }
  await runBounded(exhausted, BATCH_CONCURRENCY, async (pkg) => {
    if ((await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, "manual_hold", undefined, now)).moved) {
      movedToManualHold++;
      await releaseStockReservationForOrderOrPackage(db, { orderIds: pkg.orderIds, packageId: pkg._id, nowUtcMs: now });
    }
  });
  if (allDispatchable.length === 0) return { promotedConfirming, dispatchedCount: 0, movedToManualHold };

  allDispatchable.sort((a, b) => {
    const aUrgent = isUrgentBreakRegionProtect(a, now) ? 0 : 1;
    const bUrgent = isUrgentBreakRegionProtect(b, now) ? 0 : 1;
    if (aUrgent !== bUrgent) return aUrgent - bUrgent;
    const aDue = a.promisedShipDeadlineAt ?? Number.MAX_SAFE_INTEGER;
    const bDue = b.promisedShipDeadlineAt ?? Number.MAX_SAFE_INTEGER;
    if (aDue !== bDue) return aDue - bDue;
    return a.dispatchableAt - b.dispatchableAt;
  });
  const dispatchable = allDispatchable.slice(0, maxWaiting);
  const waitingSkus = [...new Set(dispatchable.flatMap((p) => p.itemsSnapshot.map((i) => i.skuCode)))];
  const retryPkgIds = dispatchable.filter((p) => p.attemptCount > 0).map((p) => p._id);

  const [weavers, activePkgs, styleMap, relevantOffers, relevantStocks, recentShipments] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, { roles: "weaver", funnelStage: "approved", acceptingOrders: true }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: { $in: ["offered", "making", "photo_review", "awaiting_seal"] } }),
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, waitingSkus),
    retryPkgIds.length > 0
      ? findWhereChunked<DispatchOfferDoc>(db, COLLECTIONS.DISPATCH_OFFERS, "packageId", retryPkgIds)
      : Promise.resolve([] as DispatchOfferDoc[]),
    findWhereChunked<WeaverStockDoc>(db, COLLECTIONS.WEAVER_STOCK, "skuCode", waitingSkus),
    db.findWhere<ShipmentDoc>(
      COLLECTIONS.SHIPMENTS,
      { fulfillMode: "douyin_online", shippingCostFen: { $gt: 0 } },
      undefined,
      { orderBy: { field: "updatedAt", direction: "desc" }, limit: 500 },
    ),
  ]);
  if (weavers.length === 0) return { promotedConfirming, dispatchedCount: 0, movedToManualHold };

  const enrollmentSkus = waitingSkus.filter((sku) => styleMap.get(sku)?.requiresEnrollment);
  const enrollments = enrollmentSkus.length > 0
    ? await findWhereChunked<StyleEnrollmentDoc>(db, COLLECTIONS.STYLE_ENROLLMENTS, "skuCode", enrollmentSkus, { status: "certified" })
    : [];
  const { byWeaver: certifiedByWeaver } = indexCertifiedEnrollments(enrollments);
  const { backlogByWeaver, stalledWeavers, pendingOfferCountByWeaver } = summarizeWeaverBacklog(
    activePkgs.filter((p) => p.status === "offered" || p.status === "making" || p.status === "photo_review"),
  );

  // Build follow-up buyer continuity (mergeKey -> weavers) and same-SKU continuity (weaver -> active SKUs)
  const activeWeaversByMergeKey = new Map<string, Set<string>>();
  const activeSkusByWeaver = new Map<string, Set<string>>();
  for (const ap of activePkgs) {
    if (!ap.assignedWeaverId) continue;
    if (ap.mergeKey) {
      (activeWeaversByMergeKey.get(ap.mergeKey) ?? activeWeaversByMergeKey.set(ap.mergeKey, new Set()).get(ap.mergeKey)!).add(ap.assignedWeaverId);
    }
    const skuSet = activeSkusByWeaver.get(ap.assignedWeaverId) ?? activeSkusByWeaver.set(ap.assignedWeaverId, new Set()).get(ap.assignedWeaverId)!;
    for (const item of ap.itemsSnapshot) skuSet.add(item.skuCode);
  }

  // Build observed average shipping cost per (weaverId -> buyerProvince) from recent reconciled bills
  const freightAvgByWeaverProv = new Map<string, number>();
  const pricedShips = recentShipments.filter((s) => typeof s.shippingCostFen === "number" && s.shippingCostFen > 0);
  if (pricedShips.length > 0) {
    const shipPkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, pricedShips.map((s) => s.packageId));
    const accum = new Map<string, { sum: number; cnt: number }>();
    for (const s of pricedShips) {
      const sp = shipPkgMap.get(s.packageId);
      if (!sp?.assignedWeaverId || !sp.buyerProvince) continue;
      const key = `${sp.assignedWeaverId}::${normalizeProvinceBase(sp.buyerProvince)}`;
      const prev = accum.get(key) ?? { sum: 0, cnt: 0 };
      prev.sum += s.shippingCostFen!;
      prev.cnt += 1;
      accum.set(key, prev);
    }
    for (const [k, v] of accum.entries()) freightAvgByWeaverProv.set(k, Math.round(v.sum / v.cnt));
  }

  const offersByPkg = new Map<string, DispatchOfferDoc[]>();
  for (const off of relevantOffers) {
    (offersByPkg.get(off.packageId) ?? offersByPkg.set(off.packageId, []).get(off.packageId)!).push(off);
  }

  const stockBySkuAndWeaver = new Map<string, Map<string, WeaverStockDoc>>();
  const freeStockByDocId = new Map<string, number>();
  const paidReservedStocksBySku = new Map<string, WeaverStockDoc[]>();
  for (const s of relevantStocks) {
    (stockBySkuAndWeaver.get(s.skuCode) ?? stockBySkuAndWeaver.set(s.skuCode, new Map()).get(s.skuCode)!).set(s.weaverId, s);
    freeStockByDocId.set(s._id, s.availableQty);
    if (s.reservedQty > 0 && s.reservations.some((r) => r.paid)) {
      (paidReservedStocksBySku.get(s.skuCode) ?? paidReservedStocksBySku.set(s.skuCode, []).get(s.skuCode)!).push(s);
    }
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
  const allPrepared: PreparedWeaver[] = [];
  const livePrepared: PreparedWeaver[] = [];
  const allProvSet = new Set<string>();
  const allRegionSet = new Set<string>();
  const liveProvSet = new Set<string>();
  const liveRegionSet = new Set<string>();

  for (const w of weavers) {
    if (!isCapacityEligibleWeaver(w, now) || (w.pauseUntil && w.pauseUntil > now) || stalledWeavers.has(w._id)) continue;
    const capInput = toCapacityWeaverInput(w, 0);
    const grossBudgetMp = computeWeaverFreeMin(capInput, { nowUtcMs: now, horizonDays: mpHorizon, precomputedHorizonDates: mpHorizonDates });
    const grossBudgetLive = mpHorizon === liveHorizon
      ? grossBudgetMp
      : computeWeaverFreeMin(capInput, { nowUtcMs: now, horizonDays: liveHorizon, precomputedHorizonDates: liveHorizonDates });

    const provinceNorm = normalizeProvinceBase(w.cityQuotaKey?.split("-")[0] ?? "");
    const prepared: PreparedWeaver = {
      weaver: w,
      provinceNorm,
      grossBudgetMp,
      grossBudgetLive,
      certifiedSet: certifiedByWeaver.get(w._id),
    };
    allPrepared.push(prepared);
    if (provinceNorm) allProvSet.add(provinceNorm);
    if (w.regionCode) allRegionSet.add(w.regionCode);
    if (isDoudianDispatchEligibleWeaver(w)) {
      livePrepared.push(prepared);
      if (provinceNorm) liveProvSet.add(provinceNorm);
      if (w.regionCode) liveRegionSet.add(w.regionCode);
    }
  }

  interface PlannedDispatch {
    pkg: OrderPackageDoc;
    pkgOrderSet: Set<string>;
    singleItem: OrderPackageDoc["itemsSnapshot"][number] | null;
    chosen: {
      weaver: UserDoc;
      tier: DispatchOfferDoc["matchTier"];
      isStockReuse: boolean;
      usesPaidReservation: boolean;
      stockDocId?: string;
    };
    nextAttempt: number;
    offerDoc: DispatchOfferDoc;
    reviewMode: OrderPackageDoc["reviewMode"];
  }
  const plannedDispatches: PlannedDispatch[] = [];

  for (const pkg of dispatchable) {
    const resetBaseline = pkg.lastManualResetAttempt ?? 0;
    const isMp = pkg.channel === "mp_wechat";
    const buyerRegion = inferRegionFromProvince(pkg.buyerProvince);
    const buyerProvNorm = normalizeProvinceBase(pkg.buyerProvince);
    const pkgOrderSet = new Set(pkg.orderIds);

    const rejectedOrExpired = new Set<string>();
    const priorAccepted = new Set<string>();
    for (const off of offersByPkg.get(pkg._id) ?? []) {
      if (off.attemptNo <= resetBaseline) continue;
      if (off.status === "rejected" || off.status === "timeout") rejectedOrExpired.add(off.weaverId);
      else if (off.status === "accepted") priorAccepted.add(off.weaverId);
    }

    const requiredEnrollmentSkus = pkg.itemsSnapshot
      .filter((i) => styleMap.get(i.skuCode)?.requiresEnrollment)
      .map((i) => i.skuCode);
    const singleItem = pkg.itemsSnapshot.length === 1 ? pkg.itemsSnapshot[0]! : null;
    const skuStockByWeaver = singleItem ? stockBySkuAndWeaver.get(singleItem.skuCode) : undefined;
    const candidates = isMp ? allPrepared : livePrepared;
    const sameBuyerWeavers = pkg.mergeKey ? activeWeaversByMergeKey.get(pkg.mergeKey) : undefined;
    const pkgSkus = pkg.itemsSnapshot.map((i) => i.skuCode);

    // 2-hour local province/region protection window: hold from national expansion ONLY if at least one
    // eligible weaver in the pool lives in the buyer's province or region and the order is not urgent.
    const provSet = isMp ? allProvSet : liveProvSet;
    const regionSet = isMp ? allRegionSet : liveRegionSet;
    const inRegionProtectWindow =
      Boolean(pkg.regionProtectUntilAt && now < pkg.regionProtectUntilAt && !isUrgentBreakRegionProtect(pkg, now)) &&
      (Boolean(buyerProvNorm && provSet.has(buyerProvNorm)) || regionSet.has(buyerRegion));

    let chosen: (ScoredCandidate & { freightTieBreak: number }) | null = null;
    for (const cand of candidates) {
      const w = cand.weaver;
      if (rejectedOrExpired.has(w._id) || (pendingOfferCountByWeaver.get(w._id) ?? 0) >= maxOffersPerWeaver) continue;

      let holdsReadyStock = false;
      let usesPaidReservation = false;
      let stockDocId: string | undefined;
      const st = skuStockByWeaver?.get(w._id);
      if (st && singleItem) {
        const reserved = st.reservedQty > 0 && st.reservations.length > 0 ? sumReservedForPkg(st, pkgOrderSet, pkg._id) : 0;
        if (reserved >= singleItem.qty) {
          holdsReadyStock = true;
          usesPaidReservation = true;
          stockDocId = st._id;
        } else if ((freeStockByDocId.get(st._id) ?? 0) >= singleItem.qty) {
          holdsReadyStock = true;
          stockDocId = st._id;
        }
      }

      if (!isWeaverReadyForPackage(w, pkg, {
        nowUtcMs: now,
        isStalledHead: false,
        certifiedStyleCodes: cand.certifiedSet,
        requiredEnrollmentSkus: requiredEnrollmentSkus.length > 0 ? requiredEnrollmentSkus : undefined,
        skipEnrollmentCheck: holdsReadyStock,
      })) continue;

      if (!holdsReadyStock) {
        const freeMin = Math.max(0, (isMp ? cand.grossBudgetMp : cand.grossBudgetLive) - (backlogByWeaver.get(w._id) ?? 0));
        if (pkg.totalMin <= 0 || freeMin < pkg.totalMin) continue;
      }

      let tier: DispatchOfferDoc["matchTier"] = "national";
      let tierRank = 4;
      if (holdsReadyStock) { tier = "stock"; tierRank = 0; }
      else if (cand.provinceNorm && buyerProvNorm && buyerProvNorm === cand.provinceNorm) { tier = "same_province"; tierRank = 1; }
      else if (w.regionCode === buyerRegion) { tier = "same_region"; tierRank = 2; }

      if (inRegionProtectWindow && tier === "national") continue;

      if (!holdsReadyStock) {
        // Piggyback continuity: same-buyer follow-up order & same-SKU continuity
        if (sameBuyerWeavers?.has(w._id)) tierRank -= 0.4;
        else if (pkgSkus.some((sku) => activeSkusByWeaver.get(w._id)?.has(sku))) tierRank -= 0.2;
      }
      if (isMp && w.pool === "live" && !holdsReadyStock) tierRank += 0.5;
      if (priorAccepted.has(w._id)) tierRank += 10;

      const freightTieBreak = buyerProvNorm
        ? (freightAvgByWeaverProv.get(`${w._id}::${buyerProvNorm}`) ?? Number.MAX_SAFE_INTEGER)
        : Number.MAX_SAFE_INTEGER;

      const isBetter =
        !chosen ||
        tierRank < chosen.tierRank ||
        (tierRank === chosen.tierRank && freightTieBreak < chosen.freightTieBreak) ||
        (tierRank === chosen.tierRank && freightTieBreak === chosen.freightTieBreak && w.creditScore > chosen.weaver.creditScore);

      if (isBetter) {
        chosen = { weaver: w, tier, tierRank, isStockReuse: holdsReadyStock, usesPaidReservation, stockDocId, freightTieBreak };
      }
    }
    if (!chosen) continue;

    assertNotSelfOrder(pkg.buyerUserId, chosen.weaver._id);
    const nextAttempt = pkg.attemptCount + 1;
    const offerDoc: DispatchOfferDoc = {
      _id: dispatchOfferId(pkg._id, nextAttempt),
      packageId: pkg._id,
      attemptNo: nextAttempt,
      weaverId: chosen.weaver._id,
      matchTier: chosen.tier,
      status: "pending",
      offeredAt: now,
      expireAt: now + HOUR_MS,
      yarnAvailabilityConfirmed: false,
      version: 1,
    };
    const reviewMode: OrderPackageDoc["reviewMode"] = chosen.weaver.creditScore >= 120 ? "skip" : "required";

    pendingOfferCountByWeaver.set(chosen.weaver._id, (pendingOfferCountByWeaver.get(chosen.weaver._id) ?? 0) + 1);
    if (chosen.isStockReuse) {
      if (!chosen.usesPaidReservation && chosen.stockDocId && singleItem) {
        freeStockByDocId.set(chosen.stockDocId, Math.max(0, (freeStockByDocId.get(chosen.stockDocId) ?? 0) - singleItem.qty));
      }
    } else {
      backlogByWeaver.set(chosen.weaver._id, (backlogByWeaver.get(chosen.weaver._id) ?? 0) + pkg.totalMin);
    }

    plannedDispatches.push({
      pkg,
      pkgOrderSet,
      singleItem,
      chosen: {
        weaver: chosen.weaver,
        tier: chosen.tier,
        isStockReuse: chosen.isStockReuse,
        usesPaidReservation: chosen.usesPaidReservation,
        ...(chosen.stockDocId ? { stockDocId: chosen.stockDocId } : {}),
      },
      nextAttempt,
      offerDoc,
      reviewMode,
    });
  }

  // Group planned DB writes by shared `stockDocId` (ready-stock reuse) or disjoint `pkg._id` (MTO)
  // so up to 16 independent package transactions commit concurrently within the 20s CloudBase SCF timeout.
  const dispatchWriteGroups = new Map<string, PlannedDispatch[]>();
  for (const plan of plannedDispatches) {
    const key = plan.chosen.isStockReuse && plan.chosen.stockDocId ? `stock:${plan.chosen.stockDocId}` : `pkg:${plan.pkg._id}`;
    const list = dispatchWriteGroups.get(key) ?? dispatchWriteGroups.set(key, []).get(key)!;
    list.push(plan);
  }

  await runBounded([...dispatchWriteGroups.values()], 16, async (group) => {
    for (const plan of group) {
      const { pkg, pkgOrderSet, singleItem, chosen, nextAttempt, offerDoc, reviewMode } = plan;
      let moved = false;
      try {
        moved = await db.transaction(async (tx) => {
          if (chosen.isStockReuse && !chosen.usesPaidReservation && chosen.stockDocId && singleItem) {
            const reserveRes = await commitPaidStockReservationStrict(tx, {
              orderId: pkg.orderIds[0] ?? pkg._id,
              packageId: pkg._id,
              stockDocId: chosen.stockDocId,
              qty: singleItem.qty,
              nowUtcMs: now,
            });
            if (reserveRes.status === "exhausted") return false;
          }
          const tr = await transitionDoc(
            tx, COLLECTIONS.ORDER_PACKAGES, pkg, "offered",
            {
              assignedWeaverId: chosen.weaver._id,
              attemptCount: nextAttempt,
              isReadyStockReuse: chosen.isStockReuse,
              ...(chosen.isStockReuse && chosen.stockDocId ? { reservedStockDocId: chosen.stockDocId } : {}),
              reviewMode,
            },
            now,
          );
          if (!tr.moved) throw new TxAbortSentinel();
          if (!(await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc)).inserted) throw new TxAbortSentinel();
          return true;
        });
      } catch (err: unknown) {
        if (!isCasAbort(err)) throw err;
      }

      if (!moved) continue;
      dispatchedCount++;

      if (
        singleItem &&
        paidReservedStocksBySku.get(singleItem.skuCode)?.some(
          (s) => s.weaverId !== chosen.weaver._id && s.reservations.some((r) => r.paid && (pkgOrderSet.has(r.orderId) || r.packageId === pkg._id)),
        )
      ) {
        await releaseStockReservationForOrderOrPackage(db, {
          orderIds: pkg.orderIds,
          packageId: pkg._id,
          ...(chosen.stockDocId ? { excludeStockDocIds: [chosen.stockDocId] } : {}),
          nowUtcMs: now,
        });
      }
    }
  });

  return { promotedConfirming, dispatchedCount, movedToManualHold };
}

/** Weaver accepts or rejects an offered order package (`ready_stock -> awaiting_seal`, MTO -> `making`). */
export async function respondDispatchOffer(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; action: "accept" | "reject"; nowUtcMs?: number },
): Promise<{ status: OrderPackageDoc["status"]; queueSeq?: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.status !== "offered" || pkg.assignedWeaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Offer is not currently assigned to this weaver");
  }

  const offer = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkg._id, pkg.attemptCount));
  if (!offer || offer.status !== "pending") throw new AppError(ERROR_CODES.CAS_CONFLICT, "Dispatch offer is no longer pending");
  if (now > offer.expireAt) throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已超时失效，无法操作");

  if (params.action === "reject") {
    return db.transaction(async (tx) => ({
      status: (await revertOfferedPackageToWaiting(tx, offer, pkg, "rejected", now, "包裹状态已变化，无法拒单"))!.status,
    }));
  }

  const weaver = await db.get<UserDoc>(COLLECTIONS.USERS, params.weaverId);
  if (!weaver || weaver.funnelStage !== "approved") throw new AppError(ERROR_CODES.FORBIDDEN, "当前织女账号未处于正式接单状态，无法接单");
  if (weaver.exitStatus === "exiting" || weaver.exitStatus === "exited") throw new AppError(ERROR_CODES.FORBIDDEN, "退出中或已退出账号无法接单");
  if (pkg.channel === "douyin_online" && !isDoudianDispatchEligibleWeaver(weaver, normalizeDoudianShopId(pkg.doudianShopId))) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "抖店发货地址未同步、地址变更待重登或店铺归属不匹配，暂不可接此单");
  }

  let nextSeq = 1;
  if (!pkg.isReadyStockReuse) {
    const existingQueue = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      assignedWeaverId: params.weaverId, status: "making",
    });
    nextSeq = existingQueue.reduce((m, p) => Math.max(m, p.queueSeq ?? 0), 0) + 1;
  }

  const result = await db.transaction(async (tx) => {
    if (pkg.isReadyStockReuse) {
      const only = pkg.itemsSnapshot[0];
      const stockRes = only
        ? await consumeReadyStockForAcceptedOffer(tx, {
            weaverId: params.weaverId, skuCode: only.skuCode, qty: only.qty, orderIds: pkg.orderIds, packageId: pkg._id, nowUtcMs: now,
          })
        : { consumed: false };
      if (!stockRes.consumed) {
        await revertOfferedPackageToWaiting(tx, offer, pkg, "cancelled", now, "包裹状态已变化（可能已被买家取消），无法接单");
        return { status: "waiting_dispatch" as OrderPackageDoc["status"] };
      }
    }

    await mustTransitionDoc(
      tx, COLLECTIONS.DISPATCH_OFFERS, offer, "accepted", { respondedAt: now, yarnAvailabilityConfirmed: true }, now, "派单邀约已被处理或取消",
    );
    const pkgTr = await mustTransitionDoc(
      tx, COLLECTIONS.ORDER_PACKAGES, pkg, pkg.isReadyStockReuse ? "awaiting_seal" : "making",
      pkg.isReadyStockReuse ? { acceptedAt: now, lastProgressAt: now } : { queueSeq: nextSeq, acceptedAt: now, lastProgressAt: now },
      now, "包裹状态已变化（可能已被买家取消），无法接单",
    );
    await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, params.weaverId, () => true, (u) => ({
      ...u, consecutiveTimeouts: 0, updatedAt: now,
    }));
    return pkg.isReadyStockReuse ? { status: pkgTr.status } : { status: pkgTr.status, queueSeq: nextSeq };
  });

  if (result.status === "making") {
    await compactWeaverQueue(db, params.weaverId, now);
    const updatedPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (updatedPkg?.queueSeq !== undefined) return { status: result.status, queueSeq: updatedPkg.queueSeq };
  }
  return result;
}

/** Unlocks structured lyric-style pattern(s) ONLY for the weaver's head-of-queue (`queueSeq === 1`) package. */
export async function getHeadPatternForWeaver(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; skuCode?: string; nowUtcMs?: number },
): Promise<{ pattern: PatternDoc; patterns: PatternDoc[]; watermarkText: string; urlExpiresAt: number }> {
  const now = params.nowUtcMs ?? Date.now();
  let pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) throw new AppError(ERROR_CODES.FORBIDDEN, "Package does not belong to this weaver");
  if (pkg.status === "making" && pkg.queueSeq !== 1) {
    const activeMaking = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      assignedWeaverId: params.weaverId,
      status: "making",
    });
    if (activeMaking.length > 0 && !activeMaking.some((p) => p.queueSeq === 1)) {
      await compactWeaverQueue(db, params.weaverId, now);
      pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
    }
  }
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making" || pkg.queueSeq !== 1) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Pattern is locked: only the head-of-queue (queueSeq=1) package in making state can view pattern");
  }

  const uniqueSkus = [...new Set(pkg.itemsSnapshot.map((i) => i.skuCode))];
  const [styleMap, weaver] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus),
    db.get<UserDoc>(COLLECTIONS.USERS, params.weaverId),
  ]);
  const patternIds = uniqueSkus.map((sku) => styleMap.get(sku)?.patternId).filter((id): id is string => Boolean(id));
  const patternMap = await getManyByIds<PatternDoc>(db, COLLECTIONS.PATTERNS, patternIds);
  const patterns = uniqueSkus
    .map((sku) => { const st = styleMap.get(sku); return st ? patternMap.get(st.patternId) : undefined; })
    .filter((p): p is PatternDoc => Boolean(p));

  const primary = params.skuCode ? patterns.find((p) => p.skuCode === params.skuCode) ?? patterns[0] : patterns[0];
  if (!primary) throw new AppError(ERROR_CODES.NOT_FOUND, "Pattern not found for style");

  await db.atomicUpdate<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES, pkg._id,
    (cur) => cur.status === "making" && cur.assignedWeaverId === params.weaverId && cur.queueSeq === 1,
    (cur) => { const next: OrderPackageDoc = { ...cur, lastProgressAt: now, version: cur.version + 1, updatedAt: now }; delete next.stallPromptedAt; return next; },
  );

  return { pattern: primary, patterns, watermarkText: `${weaver?.weaverNo ?? params.weaverId} · 无限天真严禁外传`, urlExpiresAt: now + 5 * 60 * 1000 };
}

/** Voluntary release: <=cancelFreeHours (default 12h) after accept = 0 credit penalty; >cancelFreeHours = -5 credit penalty. */
export async function releaseMakingOrderVoluntarily(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; cancelFreeHours?: number; nowUtcMs?: number },
): Promise<{ penaltyApplied: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const freeHours =
    typeof params.cancelFreeHours === "number" && Number.isSafeInteger(params.cancelFreeHours) && params.cancelFreeHours >= 1
      ? params.cancelFreeHours
      : 12;
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Cannot release package");
  }
  if (pkg.earlyRefundPendingAt) {
    await mustTransitionDoc(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      pkg,
      "cancelled_full",
      { ...RECLAIM_MAKING_PATCH, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const },
      now,
      "包裹状态已变更，无法重复退单释放",
    );
    await compactWeaverQueue(db, params.weaverId, now);
    return { penaltyApplied: 0 };
  }
  const penalty = now - (pkg.acceptedAt ?? now) <= freeHours * HOUR_MS ? 0 : 5;
  await db.transaction(async (tx) => {
    await mustTransitionDoc(tx, COLLECTIONS.ORDER_PACKAGES, pkg, "waiting_dispatch", RECLAIM_MAKING_PATCH, now, "包裹状态已变更，无法重复转单");
    if (penalty > 0) {
      await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, params.weaverId, () => true, (u) => ({
        ...u, creditScore: Math.max(0, u.creditScore - penalty), updatedAt: now,
      }));
    }
  });
  await compactWeaverQueue(db, params.weaverId, now);
  return { penaltyApplied: penalty };
}

/** Sweeps expired 1h dispatch offers (3 consecutive timeouts -> 7d pause) and head-of-queue stalls (configurable prompt -> awake reclaim). */
export async function sweepOffersAndStalledPackages(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
  opts?: { stallPingHours?: number; stallReclaimHours?: number },
): Promise<{ timedOutOffers: number; promptedStalls: number; reclaimedStalls: number }> {
  const stallPingHours =
    typeof opts?.stallPingHours === "number" && Number.isSafeInteger(opts.stallPingHours) && opts.stallPingHours >= 1
      ? opts.stallPingHours
      : 24;
  const stallReclaimHours =
    typeof opts?.stallReclaimHours === "number" && Number.isSafeInteger(opts.stallReclaimHours) && opts.stallReclaimHours >= 1
      ? opts.stallReclaimHours
      : 6;
  let timedOutOffers = 0;
  let promptedStalls = 0;
  let reclaimedStalls = 0;

  const [expiredOffers, headMaking, allMaking] = await Promise.all([
    db.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, { status: "pending", expireAt: { $lte: nowUtcMs } }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making", queueSeq: 1 }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, { status: "making" }),
  ]);

  // Self-heal any weaver who has active `making` packages but none at `queueSeq === 1`
  const makingByWeaver = new Map<string, OrderPackageDoc[]>();
  for (const mp of allMaking) {
    if (!mp.assignedWeaverId) continue;
    (makingByWeaver.get(mp.assignedWeaverId) ?? makingByWeaver.set(mp.assignedWeaverId, []).get(mp.assignedWeaverId)!).push(mp);
  }
  const headlessWeaverIds = [...makingByWeaver.entries()]
    .filter(([, list]) => list.length > 0 && !list.some((p) => p.queueSeq === 1))
    .map(([wid]) => wid);
  if (headlessWeaverIds.length > 0) {
    await runBounded(headlessWeaverIds, BATCH_CONCURRENCY, (wid) => compactWeaverQueue(db, wid, nowUtcMs));
  }

  if (expiredOffers.length > 0) {
    const pkgMap = await getManyByIds<OrderPackageDoc>(db, COLLECTIONS.ORDER_PACKAGES, expiredOffers.map((o) => o.packageId));
    for (const off of expiredOffers) {
      if (isStaleOffer(pkgMap.get(off.packageId), off)) {
        await transitionDoc(db, COLLECTIONS.DISPATCH_OFFERS, off, "cancelled", { respondedAt: nowUtcMs }, nowUtcMs);
        continue;
      }
      try {
        const timedOut = await db.transaction(async (tx) => {
          const curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, off.packageId);
          if (isStaleOffer(curPkg, off)) {
            await transitionDoc(tx, COLLECTIONS.DISPATCH_OFFERS, off, "cancelled", { respondedAt: nowUtcMs }, nowUtcMs);
            return false;
          }
          if (!(await revertOfferedPackageToWaiting(tx, off, curPkg!, "timeout", nowUtcMs))) return false;
          await tx.atomicUpdate<UserDoc>(COLLECTIONS.USERS, off.weaverId, () => true, (u) => {
            const nextTo = u.consecutiveTimeouts + 1;
            if (nextTo >= 3) {
              const suspendUntil = nowUtcMs + 7 * DAY_MS;
              return {
                ...u, consecutiveTimeouts: 0,
                pauseUntil: Math.max(u.pauseUntil ?? 0, suspendUntil),
                penaltyPauseUntil: Math.max(u.penaltyPauseUntil ?? 0, suspendUntil),
                updatedAt: nowUtcMs,
              };
            }
            return { ...u, consecutiveTimeouts: nextTo, updatedAt: nowUtcMs };
          });
          return true;
        });
        if (timedOut) timedOutOffers++;
      } catch (err: unknown) {
        if (!isCasAbort(err)) throw err;
      }
    }
  }

  await runBounded(headMaking, BATCH_CONCURRENCY, async (pkg) => {
    const lastActive = pkg.lastProgressAt ?? pkg.acceptedAt ?? pkg.updatedAt;
    if (!pkg.stallPromptedAt && nowUtcMs - lastActive >= stallPingHours * HOUR_MS) {
      const upd = await db.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES, pkg._id,
        (cur) => cur.status === "making" && !cur.stallPromptedAt && cur.version === pkg.version,
        (cur) => ({ ...cur, stallPromptedAt: nowUtcMs, version: cur.version + 1, updatedAt: nowUtcMs }),
      );
      if (upd.updated) promptedStalls++;
    } else if (pkg.stallPromptedAt && nowUtcMs >= addAwakeHoursCst(pkg.stallPromptedAt, stallReclaimHours)) {
      const weaverId = pkg.assignedWeaverId;
      const targetStatus = pkg.earlyRefundPendingAt ? "cancelled_full" : "waiting_dispatch";
      const patch = pkg.earlyRefundPendingAt
        ? { ...RECLAIM_MAKING_PATCH, earlyRefundPendingAt: undefined, aftersaleState: "resolved" as const }
        : RECLAIM_MAKING_PATCH;
      if ((await transitionDoc(db, COLLECTIONS.ORDER_PACKAGES, pkg, targetStatus, patch, nowUtcMs)).moved) {
        reclaimedStalls++;
        if (weaverId) await compactWeaverQueue(db, weaverId, nowUtcMs);
      }
    }
  });

  return { timedOutOffers, promptedStalls, reclaimedStalls };
}

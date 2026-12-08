import {
  buildHorizonDateSet, computeWeaverFreeMin,
  type CapacityWeaverInput, type OrderPackageDoc, type ProductDoc,
  type StyleDoc, type StyleEnrollmentDoc, type UserDoc, type WeaverStockDoc,
} from "@wxtz/shared";

export interface WeaverBacklogSummary {
  backlogByWeaver: Map<string, number>;
  stalledWeavers: Set<string>;
  pendingOfferCountByWeaver: Map<string, number>;
  mpUnassignedAllMin: number;
  mpUnassignedBySkuMin: Map<string, number>;
}

export interface ProductSellabilityResult {
  sellable: boolean;
  availableReadyUnits: number;
  reason?: "temporarily_sold_out" | "off_sale";
  stocks: WeaverStockDoc[];
  requiresReadyStockReserve: boolean;
}

export function summarizeWeaverBacklog(
  packages: readonly Pick<
    OrderPackageDoc,
    "assignedWeaverId" | "status" | "isReadyStockReuse" | "totalMin" | "queueSeq" | "stallPromptedAt" | "channel" | "itemsSnapshot"
  >[],
): WeaverBacklogSummary {
  const backlogByWeaver = new Map<string, number>();
  const stalledWeavers = new Set<string>();
  const pendingOfferCountByWeaver = new Map<string, number>();
  const mpUnassignedBySkuMin = new Map<string, number>();
  let mpUnassignedAllMin = 0;

  for (const p of packages) {
    if (p.assignedWeaverId) {
      if (p.status === "offered") {
        pendingOfferCountByWeaver.set(p.assignedWeaverId, (pendingOfferCountByWeaver.get(p.assignedWeaverId) ?? 0) + 1);
      }
      if (!p.isReadyStockReuse) {
        backlogByWeaver.set(p.assignedWeaverId, (backlogByWeaver.get(p.assignedWeaverId) ?? 0) + p.totalMin);
      }
      if (p.status === "making" && p.queueSeq === 1 && p.stallPromptedAt) stalledWeavers.add(p.assignedWeaverId);
    } else if ((p.status === "waiting_dispatch" || p.status === "confirming") && !p.isReadyStockReuse && p.channel === "mp_wechat") {
      mpUnassignedAllMin += p.totalMin;
      for (const sku of new Set(p.itemsSnapshot.map((it) => it.skuCode))) {
        mpUnassignedBySkuMin.set(sku, (mpUnassignedBySkuMin.get(sku) ?? 0) + p.totalMin);
      }
    }
  }
  return { backlogByWeaver, stalledWeavers, pendingOfferCountByWeaver, mpUnassignedAllMin, mpUnassignedBySkuMin };
}

export function indexCertifiedEnrollments(enrollments: readonly Pick<StyleEnrollmentDoc, "weaverId" | "skuCode">[]): {
  byWeaver: Map<string, Set<string>>;
  bySku: Map<string, Set<string>>;
} {
  const byWeaver = new Map<string, Set<string>>();
  const bySku = new Map<string, Set<string>>();
  for (const e of enrollments) {
    (byWeaver.get(e.weaverId) ?? byWeaver.set(e.weaverId, new Set()).get(e.weaverId)!).add(e.skuCode);
    (bySku.get(e.skuCode) ?? bySku.set(e.skuCode, new Set()).get(e.skuCode)!).add(e.weaverId);
  }
  return { byWeaver, bySku };
}

export function isCapacityEligibleWeaver(
  w: Pick<UserDoc, "_id" | "exitStatus" | "penaltyPauseUntil">,
  nowUtcMs: number,
  excludeUserId?: string,
): boolean {
  return (
    w._id !== excludeUserId &&
    w.exitStatus !== "exiting" &&
    w.exitStatus !== "exited" &&
    !(w.penaltyPauseUntil && w.penaltyPauseUntil > nowUtcMs)
  );
}

export function toCapacityWeaverInput(
  w: Pick<UserDoc, "_id" | "acceptingOrders" | "pauseUntil" | "restDays" | "dailyCapacityMin" | "speedFactor">,
  backlogMin: number,
  isStalledHead = false,
  certifiedStyleCodes?: readonly string[] | ReadonlySet<string>,
): CapacityWeaverInput {
  return {
    userId: w._id,
    acceptingOrders: w.acceptingOrders,
    pauseUntil: w.pauseUntil,
    restDays: w.restDays ?? [],
    dailyCapacityMin: w.dailyCapacityMin,
    speedFactor: w.speedFactor,
    backlogMin,
    isStalledHead,
    ...(certifiedStyleCodes !== undefined ? { certifiedStyleCodes } : {}),
  };
}

export function evaluateStyleSellabilityBatch(params: {
  products: readonly ProductDoc[];
  styleMap: ReadonlyMap<string, StyleDoc>;
  weavers: readonly UserDoc[];
  inFlightPkgs: readonly OrderPackageDoc[];
  stocks: readonly WeaverStockDoc[];
  enrollments: readonly StyleEnrollmentDoc[];
  buyerUserId?: string;
  qty?: number;
  horizonDays?: number;
  nowUtcMs: number;
}): Record<string, ProductSellabilityResult> {
  const qty = params.qty ?? 1;
  const horizonDays = params.horizonDays ?? 3;
  const sharedOpts = {
    nowUtcMs: params.nowUtcMs,
    horizonDays,
    precomputedHorizonDates: buildHorizonDateSet(params.nowUtcMs, horizonDays),
  };

  const stocksBySku = new Map<string, WeaverStockDoc[]>();
  for (const s of params.stocks) {
    if (params.buyerUserId && s.weaverId === params.buyerUserId) continue;
    (stocksBySku.get(s.skuCode) ?? stocksBySku.set(s.skuCode, []).get(s.skuCode)!).push(s);
  }

  const { bySku: certifiedBySku } = indexCertifiedEnrollments(params.enrollments);
  const backlog = summarizeWeaverBacklog(params.inFlightPkgs);
  const freeMinByWeaver = new Map<string, number>();
  for (const w of params.weavers) {
    if (!isCapacityEligibleWeaver(w, params.nowUtcMs, params.buyerUserId)) continue;
    const free = computeWeaverFreeMin(
      toCapacityWeaverInput(w, backlog.backlogByWeaver.get(w._id) ?? 0, backlog.stalledWeavers.has(w._id)),
      sharedOpts,
    );
    if (free > 0) freeMinByWeaver.set(w._id, free);
  }

  const out: Record<string, ProductSellabilityResult> = {};
  for (const prod of params.products) {
    const skuStocks = stocksBySku.get(prod.skuCode) ?? [];
    let availableReadyUnits = 0;
    let maxSingleReady = 0;
    for (const s of skuStocks) {
      availableReadyUnits += s.availableQty;
      if (s.availableQty > maxSingleReady) maxSingleReady = s.availableQty;
    }
    const makeRes = (
      sellable: boolean,
      requiresReadyStockReserve: boolean,
      reason?: "temporarily_sold_out" | "off_sale",
    ): ProductSellabilityResult => ({
      sellable,
      availableReadyUnits,
      ...(reason ? { reason } : {}),
      stocks: skuStocks,
      requiresReadyStockReserve,
    });

    if (prod.saleType === "ready_stock") {
      out[prod._id] = maxSingleReady >= qty ? makeRes(true, true) : makeRes(false, true, "temporarily_sold_out");
      continue;
    }
    const style = params.styleMap.get(prod.skuCode);
    if (!style || style.status !== "active") {
      out[prod._id] = makeRes(false, false, "off_sale");
      continue;
    }
    const requiredMin = style.standardMin * qty;
    if (!Number.isSafeInteger(requiredMin) || requiredMin <= 0) {
      out[prod._id] = makeRes(false, false, "temporarily_sold_out");
      continue;
    }

    const certSet = style.requiresEnrollment ? (certifiedBySku.get(style._id) ?? new Set<string>()) : null;
    let maxSingleUnits = 0;
    let totalPoolFreeMin = 0;
    for (const [weaverId, freeMin] of freeMinByWeaver) {
      if (certSet && !certSet.has(weaverId)) continue;
      const units = Math.floor(freeMin / style.standardMin);
      if (units > maxSingleUnits) maxSingleUnits = units;
      if (units > 0) totalPoolFreeMin += freeMin;
    }
    const unassignedMin = style.requiresEnrollment
      ? (backlog.mpUnassignedBySkuMin.get(style._id) ?? 0)
      : backlog.mpUnassignedAllMin;

    out[prod._id] =
      maxSingleUnits >= qty && totalPoolFreeMin - unassignedMin >= requiredMin
        ? makeRes(true, false)
        : maxSingleReady >= qty
          ? makeRes(true, true)
          : makeRes(false, false, "temporarily_sold_out");
  }
  return out;
}

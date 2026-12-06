import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  addAwakeHoursCst,
  AppError,
  ERROR_CODES,
  DISPATCH_OFFER_STATUS_SPEC,
  ORDER_PACKAGE_STATUS_SPEC,
  buildHorizonDateSet,
  computeWeaverFreeMin,
  inferRegionFromProvince,
  isDoudianDispatchEligibleWeaver,
  type DispatchOfferDoc,
  type OrderPackageDoc,
  type PatternDoc,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type UserDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import { assertNotSelfOrder } from "../kit/auth.ts";
import { findWhereChunked, getManyByIds, type DbAdapter } from "../kit/db.ts";
import { dispatchOfferId } from "../kit/ids.ts";
import { compactWeaverQueue } from "../kit/queue.ts";
import {
  consumeReadyStockForAcceptedOffer,
  releaseStockReservationForOrderOrPackage,
} from "../kit/stockLock.ts";
import { transitionStatus } from "../kit/transition.ts";

const BATCH_CONCURRENCY = 16;

async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const limit = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        await worker(items[idx]!);
      }
    }),
  );
}

class TxAbortSentinel extends Error {
  constructor() {
    super("TX_ABORT_SENTINEL");
  }
}

function normProvince(p: string): string {
  return p.trim().replace(/(壮族自治区|回族自治区|维吾尔自治区|自治区|省|市)$/, "");
}

/**
 * Promotes `confirming` Douyin packages whose merge window has elapsed into `waiting_dispatch`,
 * then dispatches `waiting_dispatch` packages by priority tier:
 *   stock (ready stock reuse) -> same_province -> same_region -> national.
 * Enforces channel-specific queue horizon (`mp_wechat: 3` days vs `douyin_online: 5` days),
 * blocks self-orders, and enforces `styleEnrollments` when `requiresEnrollment === true`.
 */
export async function dispatchPoolTick(
  db: DbAdapter,
  params: {
    nowUtcMs?: number;
    mpHorizonDays?: number;
    liveHorizonDays?: number;
    maxSimultaneousOffersPerWeaver?: number;
    maxDispatchAttempts?: number;
  } = {},
): Promise<{ promotedConfirming: number; dispatchedCount: number; movedToManualHold: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const mpHorizon = params.mpHorizonDays ?? 3;
  const liveHorizon = params.liveHorizonDays ?? 5;
  const maxOffersPerWeaver = params.maxSimultaneousOffersPerWeaver ?? 3;
  const maxAttempts = params.maxDispatchAttempts ?? 5;

  let promotedConfirming = 0;
  let dispatchedCount = 0;
  let movedToManualHold = 0;

  // 1. Promote matured confirming packages (uses idx_status_dispatchableAt)
  const confirming = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    status: "confirming",
    dispatchableAt: { $lte: now },
  });
  await runBounded(confirming, BATCH_CONCURRENCY, async (pkg) => {
    const tr = await transitionStatus(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "confirming",
      "waiting_dispatch",
      pkg.version,
      undefined,
      now,
    );
    if (tr.moved) promotedConfirming++;
  });

  // 2. Query waiting packages FIRST so idle ticks skip all heavy weaver/backlog/stock loads
  const waiting = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
    status: "waiting_dispatch",
    dispatchableAt: { $lte: now },
  });
  if (waiting.length === 0) {
    return { promotedConfirming, dispatchedCount: 0, movedToManualHold: 0 };
  }

  const exhausted: OrderPackageDoc[] = [];
  const dispatchable: OrderPackageDoc[] = [];
  for (const pkg of waiting) {
    const resetBaseline = pkg.lastManualResetAttempt ?? 0;
    if (pkg.attemptCount - resetBaseline >= maxAttempts) {
      exhausted.push(pkg);
    } else {
      dispatchable.push(pkg);
    }
  }

  if (exhausted.length > 0) {
    await runBounded(exhausted, BATCH_CONCURRENCY, async (pkg) => {
      const tr = await transitionStatus(
        db,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "waiting_dispatch",
        "manual_hold",
        pkg.version,
        undefined,
        now,
      );
      if (tr.moved) movedToManualHold++;
    });
  }

  if (dispatchable.length === 0) {
    return { promotedConfirming, dispatchedCount: 0, movedToManualHold };
  }

  dispatchable.sort((a, b) => a.dispatchableAt - b.dispatchableAt);

  const waitingIds = dispatchable.map((p) => p._id);
  const waitingSkus = [...new Set(dispatchable.flatMap((p) => p.itemsSnapshot.map((i) => i.skuCode)))];

  // 3. Load weavers, active packages, waiting styles, prior offers, and waiting ready stock in parallel
  const [weavers, activePkgs, styleMap, relevantOffers, relevantStocks] = await Promise.all([
    db.findWhere<UserDoc>(COLLECTIONS.USERS, {
      roles: "weaver",
      funnelStage: "approved",
      acceptingOrders: true,
    }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: { $in: ["offered", "making", "photo_review", "awaiting_seal"] },
    }),
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, waitingSkus),
    findWhereChunked<DispatchOfferDoc>(db, COLLECTIONS.DISPATCH_OFFERS, "packageId", waitingIds),
    findWhereChunked<WeaverStockDoc>(db, COLLECTIONS.WEAVER_STOCK, "skuCode", waitingSkus),
  ]);

  if (weavers.length === 0) {
    return { promotedConfirming, dispatchedCount: 0, movedToManualHold };
  }

  // Only query certified enrollments for SKUs in this tick that actually require enrollment (uses idx_skuCode_status)
  const enrollmentSkus = waitingSkus.filter((sku) => styleMap.get(sku)?.requiresEnrollment);
  const certifiedByWeaver = new Map<string, Set<string>>();
  if (enrollmentSkus.length > 0) {
    const enrollments = await findWhereChunked<StyleEnrollmentDoc>(
      db,
      COLLECTIONS.STYLE_ENROLLMENTS,
      "skuCode",
      enrollmentSkus,
      { status: "certified" },
    );
    for (const e of enrollments) {
      let set = certifiedByWeaver.get(e.weaverId);
      if (!set) {
        set = new Set<string>();
        certifiedByWeaver.set(e.weaverId, set);
      }
      set.add(e.skuCode);
    }
  }

  const backlogByWeaver = new Map<string, number>();
  const pendingOfferCountByWeaver = new Map<string, number>();
  const stalledWeavers = new Set<string>();

  for (const ap of activePkgs) {
    if (!ap.assignedWeaverId) continue;
    if (ap.status === "offered") {
      pendingOfferCountByWeaver.set(ap.assignedWeaverId, (pendingOfferCountByWeaver.get(ap.assignedWeaverId) ?? 0) + 1);
    }
    if ((ap.status === "offered" || ap.status === "making" || ap.status === "photo_review") && !ap.isReadyStockReuse) {
      backlogByWeaver.set(ap.assignedWeaverId, (backlogByWeaver.get(ap.assignedWeaverId) ?? 0) + ap.totalMin);
    }
    if (ap.status === "making" && ap.queueSeq === 1 && ap.stallPromptedAt) {
      stalledWeavers.add(ap.assignedWeaverId);
    }
  }

  const offersByPkg = new Map<string, DispatchOfferDoc[]>();
  for (const off of relevantOffers) {
    let list = offersByPkg.get(off.packageId);
    if (!list) {
      list = [];
      offersByPkg.set(off.packageId, list);
    }
    list.push(off);
  }

  const stockBySkuAndWeaver = new Map<string, Map<string, WeaverStockDoc>>();
  const freeStockByDocId = new Map<string, number>();
  const paidReservedStocksBySku = new Map<string, WeaverStockDoc[]>();
  for (const s of relevantStocks) {
    let byWeaver = stockBySkuAndWeaver.get(s.skuCode);
    if (!byWeaver) {
      byWeaver = new Map<string, WeaverStockDoc>();
      stockBySkuAndWeaver.set(s.skuCode, byWeaver);
    }
    byWeaver.set(s.weaverId, s);
    freeStockByDocId.set(s._id, s.availableQty);
    if (s.reservedQty > 0 && s.reservations.some((r) => r.paid)) {
      let list = paidReservedStocksBySku.get(s.skuCode);
      if (!list) {
        list = [];
        paidReservedStocksBySku.set(s.skuCode, list);
      }
      list.push(s);
    }
  }

  // 4. Precompute weaver capacity budgets & normalized provinces ONCE in O(W) instead of O(P * W)
  const mpHorizonDates = buildHorizonDateSet(now, mpHorizon);
  const liveHorizonDates = mpHorizon === liveHorizon ? mpHorizonDates : buildHorizonDateSet(now, liveHorizon);

  interface PreparedWeaver {
    weaver: UserDoc;
    provinceNorm: string;
    grossBudgetMp: number;
    grossBudgetLive: number;
    certifiedSet?: ReadonlySet<string>;
  }

  const allPrepared: PreparedWeaver[] = [];
  const livePrepared: PreparedWeaver[] = [];
  for (const w of weavers) {
    if (w.pauseUntil && w.pauseUntil > now) continue;
    if (stalledWeavers.has(w._id)) continue;

    const baseInput = {
      userId: w._id,
      acceptingOrders: w.acceptingOrders,
      pauseUntil: w.pauseUntil,
      restDays: w.restDays,
      dailyCapacityMin: w.dailyCapacityMin,
      speedFactor: w.speedFactor,
      backlogMin: 0,
    };
    const grossBudgetMp = computeWeaverFreeMin(baseInput, {
      nowUtcMs: now,
      horizonDays: mpHorizon,
      precomputedHorizonDates: mpHorizonDates,
    });
    const grossBudgetLive =
      mpHorizon === liveHorizon
        ? grossBudgetMp
        : computeWeaverFreeMin(baseInput, {
            nowUtcMs: now,
            horizonDays: liveHorizon,
            precomputedHorizonDates: liveHorizonDates,
          });

    const prepared: PreparedWeaver = {
      weaver: w,
      provinceNorm: normProvince(w.cityQuotaKey?.split("-")[0] ?? ""),
      grossBudgetMp,
      grossBudgetLive,
      certifiedSet: certifiedByWeaver.get(w._id),
    };
    allPrepared.push(prepared);
    // Doudian primary pool hard gate (docs/07 §3.1): requires pool==='live' && auto_pickup && doudianAddrSyncState==='synced'
    if (isDoudianDispatchEligibleWeaver(w)) livePrepared.push(prepared);
  }

  for (const pkg of dispatchable) {
    const resetBaseline = pkg.lastManualResetAttempt ?? 0;
    const isMp = pkg.channel === "mp_wechat";
    const buyerRegion = inferRegionFromProvince(pkg.buyerProvince);
    const buyerProvNorm = normProvince(pkg.buyerProvince);

    const rejectedOrExpired = new Set<string>();
    const priorAccepted = new Set<string>();
    for (const off of offersByPkg.get(pkg._id) ?? []) {
      if (off.attemptNo <= resetBaseline) continue;
      if (off.status === "rejected" || off.status === "timeout") {
        rejectedOrExpired.add(off.weaverId);
      } else if (off.status === "accepted") {
        priorAccepted.add(off.weaverId);
      }
    }
    const pkgOrderSet = new Set(pkg.orderIds);

    // Pre-identify required-enrollment SKUs for this package once
    let requiredEnrollmentSkus: string[] | null = null;
    for (const item of pkg.itemsSnapshot) {
      if (styleMap.get(item.skuCode)?.requiresEnrollment) {
        if (!requiredEnrollmentSkus) requiredEnrollmentSkus = [];
        requiredEnrollmentSkus.push(item.skuCode);
      }
    }
    const singleItem = pkg.itemsSnapshot.length === 1 ? pkg.itemsSnapshot[0]! : null;
    const skuStockByWeaver = singleItem ? stockBySkuAndWeaver.get(singleItem.skuCode) : undefined;

    // Candidate pool rule (docs/07 §16): douyin_online ONLY live pool; mp_wechat allows mp (priority) + live (overflow)
    const poolCandidates = isMp ? allPrepared : livePrepared;

    type ScoredCandidate = {
      weaver: UserDoc;
      tier: DispatchOfferDoc["matchTier"];
      tierRank: number;
      isStockReuse: boolean;
      usesPaidReservation: boolean;
      stockDocId?: string;
    };
    let chosen: ScoredCandidate | null = null;

    for (let i = 0; i < poolCandidates.length; i++) {
      const cand = poolCandidates[i]!;
      const w = cand.weaver;
      if (pkg.buyerUserId && pkg.buyerUserId === w._id) continue; // Hard anti-self-order
      if (!isMp && pkg.doudianShopId && w.doudianShopId && w.doudianShopId !== pkg.doudianShopId) continue; // Multi-shop isolation
      if (rejectedOrExpired.size > 0 && rejectedOrExpired.has(w._id)) continue;
      if ((pendingOfferCountByWeaver.get(w._id) ?? 0) >= maxOffersPerWeaver) continue;

      let holdsReadyStock = false;
      let usesPaidReservation = false;
      let stockDocId: string | undefined;

      if (skuStockByWeaver) {
        const st = skuStockByWeaver.get(w._id);
        if (st) {
          let reservedForPkg = 0;
          if (st.reservedQty > 0 && st.reservations.length > 0) {
            for (const r of st.reservations) {
              if (pkgOrderSet.has(r.orderId) || r.packageId === pkg._id) {
                reservedForPkg += r.qty;
              }
            }
          }
          if (reservedForPkg >= singleItem!.qty) {
            holdsReadyStock = true;
            usesPaidReservation = true;
            stockDocId = st._id;
          } else if ((freeStockByDocId.get(st._id) ?? 0) >= singleItem!.qty) {
            holdsReadyStock = true;
            stockDocId = st._id;
          }
        }
      }

      if (!holdsReadyStock) {
        if (requiredEnrollmentSkus) {
          const certs = cand.certifiedSet;
          if (!certs) continue;
          let enrolledAll = true;
          for (let j = 0; j < requiredEnrollmentSkus.length; j++) {
            if (!certs.has(requiredEnrollmentSkus[j]!)) {
              enrolledAll = false;
              break;
            }
          }
          if (!enrolledAll) continue;
        }

        const gross = isMp ? cand.grossBudgetMp : cand.grossBudgetLive;
        const backlog = backlogByWeaver.get(w._id) ?? 0;
        const freeMin = Math.max(0, gross - backlog);
        if (pkg.totalMin <= 0 || freeMin < pkg.totalMin) continue;
      }

      let tier: DispatchOfferDoc["matchTier"] = "national";
      let tierRank = 4;
      if (holdsReadyStock) {
        tier = "stock";
        tierRank = 0;
      } else if (cand.provinceNorm && buyerProvNorm && buyerProvNorm === cand.provinceNorm) {
        tier = "same_province";
        tierRank = 1;
      } else if (w.regionCode === buyerRegion) {
        tier = "same_region";
        tierRank = 2;
      }
      if (isMp && w.pool === "live" && !holdsReadyStock) {
        tierRank += 0.5;
      }
      if (priorAccepted.size > 0 && priorAccepted.has(w._id)) {
        tierRank += 10; // Prefer any untried weaver before falling back to a prior releaser
      }

      if (
        chosen === null ||
        tierRank < chosen.tierRank ||
        (tierRank === chosen.tierRank && w.creditScore > chosen.weaver.creditScore)
      ) {
        chosen = {
          weaver: w,
          tier,
          tierRank,
          isStockReuse: holdsReadyStock,
          usesPaidReservation,
          stockDocId,
        };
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
    const reviewMode: OrderPackageDoc["reviewMode"] =
      chosen.weaver.creditScore >= 120 ? "skip" : "required";

    // Atomic package CAS + offer insert inside ONE transaction so CAS loss NEVER creates orphan offers / ghost SMS!
    let moved = false;
    try {
      moved = await db.transaction(async (tx) => {
        const tr = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "waiting_dispatch",
          "offered",
          pkg.version,
          () => ({
            assignedWeaverId: chosen!.weaver._id,
            attemptCount: nextAttempt,
            isReadyStockReuse: chosen!.isStockReuse,
            reviewMode,
          }),
          now,
        );
        if (!tr.moved) return false;

        const ins = await tx.insert(COLLECTIONS.DISPATCH_OFFERS, offerDoc);
        if (!ins.inserted) {
          throw new TxAbortSentinel();
        }
        return true;
      });
    } catch (err: unknown) {
      if (!(err instanceof TxAbortSentinel) && !(err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT)) {
        throw err;
      }
      moved = false;
    }

    if (moved) {
      dispatchedCount++;
      pendingOfferCountByWeaver.set(
        chosen.weaver._id,
        (pendingOfferCountByWeaver.get(chosen.weaver._id) ?? 0) + 1,
      );
      if (chosen.isStockReuse) {
        if (!chosen.usesPaidReservation && chosen.stockDocId && singleItem) {
          freeStockByDocId.set(
            chosen.stockDocId,
            Math.max(0, (freeStockByDocId.get(chosen.stockDocId) ?? 0) - singleItem.qty),
          );
        }
      } else {
        backlogByWeaver.set(chosen.weaver._id, (backlogByWeaver.get(chosen.weaver._id) ?? 0) + pkg.totalMin);
        // If package switched away from a paid ready-stock holder (e.g. holder paused/stalled), release stranded reservation
        if (singleItem) {
          const skuReserved = paidReservedStocksBySku.get(singleItem.skuCode);
          if (
            skuReserved &&
            skuReserved.some(
              (s) =>
                s.weaverId !== chosen!.weaver._id &&
                s.reservations.some((r) => r.paid && (pkgOrderSet.has(r.orderId) || r.packageId === pkg._id)),
            )
          ) {
            await releaseStockReservationForOrderOrPackage(db, {
              orderIds: pkg.orderIds,
              packageId: pkg._id,
              nowUtcMs: now,
            });
          }
        }
      }
    }
  }

  return { promotedConfirming, dispatchedCount, movedToManualHold };
}

/**
 * Weaver accepts or rejects an offered order package.
 * - Ready-stock reuse (`isReadyStockReuse === true`) jumps directly `offered -> awaiting_seal`
 *   and deducts `weaverStock.availableQty` via CAS.
 * - Normal order moves `offered -> making` and appends to weaver's linear queue (`queueSeq`).
 */
export async function respondDispatchOffer(
  db: DbAdapter,
  params: {
    packageId: string;
    weaverId: string;
    action: "accept" | "reject";
    nowUtcMs?: number;
  },
): Promise<{ status: OrderPackageDoc["status"]; queueSeq?: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.status !== "offered" || pkg.assignedWeaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Offer is not currently assigned to this weaver");
  }

  const offerKey = dispatchOfferId(pkg._id, pkg.attemptCount);
  const offer = await db.get<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, offerKey);
  if (!offer || offer.status !== "pending") {
    throw new AppError(ERROR_CODES.CAS_CONFLICT, "Dispatch offer is no longer pending");
  }

  if (params.action === "reject") {
    return db.transaction(async (tx) => {
      const offTr = await transitionStatus(
        tx,
        COLLECTIONS.DISPATCH_OFFERS,
        offer._id,
        DISPATCH_OFFER_STATUS_SPEC,
        "pending",
        "rejected",
        offer.version,
        () => ({ respondedAt: now }),
        now,
      );
      if (!offTr.moved) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
      }
      const tr = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "offered",
        "waiting_dispatch",
        pkg.version,
        () => ({ assignedWeaverId: undefined, isReadyStockReuse: false }),
        now,
      );
      if (!tr.moved || !tr.doc) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变化，无法拒单");
      }
      return { status: tr.doc.status };
    });
  }

  // Compute linear queueSeq outside transaction for MTO path (CloudBase tx forbids findWhere)
  let nextSeq = 1;
  if (!pkg.isReadyStockReuse) {
    const existingQueue = await db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      assignedWeaverId: params.weaverId,
      status: "making",
    });
    nextSeq = existingQueue.reduce((m, p) => Math.max(m, p.queueSeq ?? 0), 0) + 1;
  }

  // Atomic Accept path: claim offer + package (+ consume ready stock if ready_stock) inside ONE transaction!
  const result = await db.transaction(async (tx) => {
    if (pkg.isReadyStockReuse) {
      const only = pkg.itemsSnapshot[0];
      const stockRes = only
        ? await consumeReadyStockForAcceptedOffer(tx, {
            weaverId: params.weaverId,
            skuCode: only.skuCode,
            qty: only.qty,
            orderIds: pkg.orderIds,
            packageId: pkg._id,
            nowUtcMs: now,
          })
        : { consumed: false };

      if (!stockRes.consumed) {
        // Stock was consumed concurrently: cleanly cancel offer & return package to waiting_dispatch via transitionStatus()
        const offCancel = await transitionStatus(
          tx,
          COLLECTIONS.DISPATCH_OFFERS,
          offer._id,
          DISPATCH_OFFER_STATUS_SPEC,
          "pending",
          "cancelled",
          offer.version,
          () => ({ respondedAt: now }),
          now,
        );
        if (!offCancel.moved) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
        }
        const pkgBack = await transitionStatus(
          tx,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "offered",
          "waiting_dispatch",
          pkg.version,
          () => ({ assignedWeaverId: undefined, isReadyStockReuse: false }),
          now,
        );
        if (!pkgBack.moved) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变化（可能已被买家取消），无法接单");
        }
        return { status: "waiting_dispatch" as OrderPackageDoc["status"] };
      }

      const offTr = await transitionStatus(
        tx,
        COLLECTIONS.DISPATCH_OFFERS,
        offer._id,
        DISPATCH_OFFER_STATUS_SPEC,
        "pending",
        "accepted",
        offer.version,
        () => ({ respondedAt: now, yarnAvailabilityConfirmed: true }),
        now,
      );
      if (!offTr.moved) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
      }

      const pkgTr = await transitionStatus(
        tx,
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        ORDER_PACKAGE_STATUS_SPEC,
        "offered",
        "awaiting_seal",
        pkg.version,
        () => ({ acceptedAt: now, lastProgressAt: now }),
        now,
      );
      if (!pkgTr.moved || !pkgTr.doc) {
        throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变化（可能已被买家取消），无法接单");
      }

      await tx.atomicUpdate<UserDoc>(
        COLLECTIONS.USERS,
        params.weaverId,
        () => true,
        (u) => ({ ...u, consecutiveTimeouts: 0, updatedAt: now }),
      );
      return { status: pkgTr.doc.status };
    }

    const offTr = await transitionStatus(
      tx,
      COLLECTIONS.DISPATCH_OFFERS,
      offer._id,
      DISPATCH_OFFER_STATUS_SPEC,
      "pending",
      "accepted",
      offer.version,
      () => ({ respondedAt: now, yarnAvailabilityConfirmed: true }),
      now,
    );
    if (!offTr.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "派单邀约已被处理或取消");
    }

    const tr = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "offered",
      "making",
      pkg.version,
      () => ({ queueSeq: nextSeq, acceptedAt: now, lastProgressAt: now }),
      now,
    );
    if (!tr.moved || !tr.doc) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变化（可能已被买家取消），无法接单");
    }

    await tx.atomicUpdate<UserDoc>(
      COLLECTIONS.USERS,
      params.weaverId,
      () => true,
      (u) => ({ ...u, consecutiveTimeouts: 0, updatedAt: now }),
    );
    return { status: tr.doc.status, queueSeq: nextSeq };
  });

  // Heal duplicate queueSeq if two MTO offers were accepted concurrently by the same weaver
  if (result.status === "making") {
    await compactWeaverQueue(db, params.weaverId, now);
    const updatedPkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkg._id);
    if (updatedPkg?.queueSeq !== undefined) {
      return { status: result.status, queueSeq: updatedPkg.queueSeq };
    }
  }
  return result;
}

/**
 * Unlocks structured lyric-style pattern(s) ONLY for the weaver's head-of-queue (`queueSeq === 1`) package.
 */
export async function getHeadPatternForWeaver(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; skuCode?: string; nowUtcMs?: number },
): Promise<{
  pattern: PatternDoc;
  patterns: PatternDoc[];
  watermarkText: string;
  urlExpiresAt: number;
}> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId) {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Package does not belong to this weaver");
  }
  if (pkg.status !== "making" || pkg.queueSeq !== 1) {
    throw new AppError(
      ERROR_CODES.FORBIDDEN,
      "Pattern is locked: only the head-of-queue (queueSeq=1) package in making state can view pattern",
    );
  }

  const uniqueSkus: string[] = [];
  const seenSku = new Set<string>();
  for (const item of pkg.itemsSnapshot) {
    if (!seenSku.has(item.skuCode)) {
      seenSku.add(item.skuCode);
      uniqueSkus.push(item.skuCode);
    }
  }

  const [styleMap, weaver] = await Promise.all([
    getManyByIds<StyleDoc>(db, COLLECTIONS.STYLES, uniqueSkus),
    db.get<UserDoc>(COLLECTIONS.USERS, params.weaverId),
  ]);
  const patternIds = uniqueSkus
    .map((sku) => styleMap.get(sku)?.patternId)
    .filter((id): id is string => Boolean(id));
  const patternMap = await getManyByIds<PatternDoc>(db, COLLECTIONS.PATTERNS, patternIds);

  const patterns: PatternDoc[] = [];
  for (const sku of uniqueSkus) {
    const st = styleMap.get(sku);
    const pat = st ? patternMap.get(st.patternId) : undefined;
    if (pat) patterns.push(pat);
  }
  const primary = params.skuCode
    ? patterns.find((p) => p.skuCode === params.skuCode) ?? patterns[0]
    : patterns[0];
  if (!primary) {
    throw new AppError(ERROR_CODES.NOT_FOUND, "Pattern not found for style");
  }

  await db.atomicUpdate<OrderPackageDoc>(
    COLLECTIONS.ORDER_PACKAGES,
    pkg._id,
    (cur) => cur.status === "making" && cur.assignedWeaverId === params.weaverId && cur.queueSeq === 1,
    (cur) => ({ ...cur, lastProgressAt: now, stallPromptedAt: undefined }),
  );

  return {
    pattern: primary,
    patterns,
    watermarkText: `${weaver?.weaverNo ?? params.weaverId} · 无限天真严禁外传`,
    urlExpiresAt: now + 5 * 60 * 1000, // 5-minute ephemeral signed URL TTL
  };
}

/**
 * Round 9 Q2 compressed stall protection:
 *  - Weaver voluntary release: <=12h after accept = 0 credit penalty; >12h = -5 credit penalty.
 *  - Watchdog sweep: head package >24h idle -> prompt; >6 awake hours (skipping 00:00-08:00 CST) -> auto-reclaim.
 */
export async function releaseMakingOrderVoluntarily(
  db: DbAdapter,
  params: { packageId: string; weaverId: string; nowUtcMs?: number },
): Promise<{ penaltyApplied: number }> {
  const now = params.nowUtcMs ?? Date.now();
  const pkg = await db.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, params.packageId);
  if (!pkg || pkg.assignedWeaverId !== params.weaverId || pkg.status !== "making") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Cannot release package");
  }

  const elapsedMs = now - (pkg.acceptedAt ?? now);
  const penalty = elapsedMs <= 12 * HOUR_MS ? 0 : 5;

  await db.transaction(async (tx) => {
    const tr = await transitionStatus(
      tx,
      COLLECTIONS.ORDER_PACKAGES,
      pkg._id,
      ORDER_PACKAGE_STATUS_SPEC,
      "making",
      "waiting_dispatch",
      pkg.version,
      () => ({ assignedWeaverId: undefined, queueSeq: undefined, stallPromptedAt: undefined }),
      now,
    );
    if (!tr.moved) {
      throw new AppError(ERROR_CODES.CAS_CONFLICT, "包裹状态已变更，无法重复转单");
    }
    if (penalty > 0) {
      await tx.atomicUpdate<UserDoc>(
        COLLECTIONS.USERS,
        params.weaverId,
        () => true,
        (u) => ({ ...u, creditScore: Math.max(0, u.creditScore - penalty), updatedAt: now }),
      );
    }
  });

  await compactWeaverQueue(db, params.weaverId, now);
  return { penaltyApplied: penalty };
}

export async function sweepOffersAndStalledPackages(
  db: DbAdapter,
  nowUtcMs: number = Date.now(),
): Promise<{ timedOutOffers: number; promptedStalls: number; reclaimedStalls: number }> {
  let timedOutOffers = 0;
  let promptedStalls = 0;
  let reclaimedStalls = 0;

  // 1. Expired 1h dispatch offers + head-of-queue making packages fetched in parallel
  const [expiredOffers, headMaking] = await Promise.all([
    db.findWhere<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, {
      status: "pending",
      expireAt: { $lte: nowUtcMs },
    }),
    db.findWhere<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, {
      status: "making",
      queueSeq: 1,
    }),
  ]);

  if (expiredOffers.length > 0) {
    // Batch-preload packages to fast-path cancelled packages without per-offer sequential db.get
    const pkgMap = await getManyByIds<OrderPackageDoc>(
      db,
      COLLECTIONS.ORDER_PACKAGES,
      expiredOffers.map((o) => o.packageId),
    );

    for (const off of expiredOffers) {
      const prePkg = pkgMap.get(off.packageId);
      if (!prePkg || prePkg.status !== "offered" || prePkg.assignedWeaverId !== off.weaverId) {
        // Buyer already cancelled or offer superseded -> cancel offer cleanly without penalizing weaver
        await transitionStatus(
          db,
          COLLECTIONS.DISPATCH_OFFERS,
          off._id,
          DISPATCH_OFFER_STATUS_SPEC,
          "pending",
          "cancelled",
          off.version,
          () => ({ respondedAt: nowUtcMs }),
          nowUtcMs,
        );
        continue;
      }

      // Atomic timeout: offer->timeout + package->waiting_dispatch + weaver timeout penalty inside ONE transaction
      try {
        const timedOut = await db.transaction(async (tx) => {
          const curPkg = await tx.get<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, off.packageId);
          if (!curPkg || curPkg.status !== "offered" || curPkg.assignedWeaverId !== off.weaverId) {
            await transitionStatus(
              tx,
              COLLECTIONS.DISPATCH_OFFERS,
              off._id,
              DISPATCH_OFFER_STATUS_SPEC,
              "pending",
              "cancelled",
              off.version,
              () => ({ respondedAt: nowUtcMs }),
              nowUtcMs,
            );
            return false;
          }

          const oTr = await transitionStatus(
            tx,
            COLLECTIONS.DISPATCH_OFFERS,
            off._id,
            DISPATCH_OFFER_STATUS_SPEC,
            "pending",
            "timeout",
            off.version,
            () => ({ respondedAt: nowUtcMs }),
            nowUtcMs,
          );
          if (!oTr.moved) return false;

          const pTr = await transitionStatus(
            tx,
            COLLECTIONS.ORDER_PACKAGES,
            curPkg._id,
            ORDER_PACKAGE_STATUS_SPEC,
            "offered",
            "waiting_dispatch",
            curPkg.version,
            () => ({ assignedWeaverId: undefined, isReadyStockReuse: false }),
            nowUtcMs,
          );
          if (!pTr.moved) {
            throw new TxAbortSentinel();
          }

          // 3 consecutive timeouts -> pause weaver for 7 days
          await tx.atomicUpdate<UserDoc>(
            COLLECTIONS.USERS,
            off.weaverId,
            () => true,
            (u) => {
              const nextTo = u.consecutiveTimeouts + 1;
              return {
                ...u,
                consecutiveTimeouts: nextTo,
                pauseUntil: nextTo >= 3 ? nowUtcMs + 7 * DAY_MS : u.pauseUntil,
                updatedAt: nowUtcMs,
              };
            },
          );
          return true;
        });
        if (timedOut) timedOutOffers++;
      } catch (err: unknown) {
        if (!(err instanceof TxAbortSentinel) && !(err instanceof AppError && err.code === ERROR_CODES.CAS_CONFLICT)) {
          throw err;
        }
      }
    }
  }

  // 2. Head-of-queue stall guard (24h prompt -> 6 awake hours reclaim)
  await runBounded(headMaking, BATCH_CONCURRENCY, async (pkg) => {
    const lastActive = pkg.lastProgressAt ?? pkg.acceptedAt ?? pkg.updatedAt;
    if (!pkg.stallPromptedAt && nowUtcMs - lastActive >= 24 * HOUR_MS) {
      const upd = await db.atomicUpdate<OrderPackageDoc>(
        COLLECTIONS.ORDER_PACKAGES,
        pkg._id,
        (cur) => cur.status === "making" && !cur.stallPromptedAt,
        (cur) => ({ ...cur, stallPromptedAt: nowUtcMs, updatedAt: nowUtcMs }),
      );
      if (upd.updated) promptedStalls++;
    } else if (pkg.stallPromptedAt) {
      const deadline = addAwakeHoursCst(pkg.stallPromptedAt, 6);
      if (nowUtcMs >= deadline) {
        const weaverId = pkg.assignedWeaverId;
        const tr = await transitionStatus(
          db,
          COLLECTIONS.ORDER_PACKAGES,
          pkg._id,
          ORDER_PACKAGE_STATUS_SPEC,
          "making",
          "waiting_dispatch",
          pkg.version,
          () => ({ assignedWeaverId: undefined, queueSeq: undefined, stallPromptedAt: undefined }),
          nowUtcMs,
        );
        if (tr.moved) {
          reclaimedStalls++;
          if (weaverId) {
            await compactWeaverQueue(db, weaverId, nowUtcMs);
          }
        }
      }
    }
  });

  return { timedOutOffers, promptedStalls, reclaimedStalls };
}

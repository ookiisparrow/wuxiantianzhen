import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  checkOrderPackageDisjointAftersaleSets,
  checkPackageShipmentInvariant,
  type BagStickerDoc,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type OrderPackageStatus,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type TicketDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import type { DbAdapter } from "./db.ts";

export type DoudianTrackState = "none" | "live" | "cancelled" | "picked";

export interface WorldInvariantOptions {
  /** Skip replaying LEDGER_ENTRIES against WeaverAccountDoc snapshots (e.g. partial fixtures). */
  skipLedgerReplay?: boolean;
  /** When false, skip checking availableQty + reservedQty === activeItems.length on WeaverStockDoc. Defaults to true. */
  strictStockItems?: boolean;
  /** Single-package Doudian track states (trackingNo -> state) for Law 4 checks. */
  doudianTracks?: ReadonlyMap<string, DoudianTrackState>;
  /** Per-package Doudian track states (packageId -> (trackingNo -> state)) for Law 4 checks. */
  doudianTracksByPkg?: ReadonlyMap<string, ReadonlyMap<string, DoudianTrackState>>;
  /** Tracking numbers currently protected by a pending workstation WAL entry. */
  pendingWalTracks?: ReadonlySet<string>;
  /** Package IDs currently protected by a workstation WAL entry in "submitting" state. */
  pendingWalSubmittingPkgIds?: ReadonlySet<string>;
  /** Tracking numbers explicitly alerted to operators (in addition to open/processing alert tickets in DB). */
  alertedTracks?: ReadonlySet<string>;
}

const INACTIVE_STICKER_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "cancelled_full",
  "cancelled_made",
  "returned",
  "quality_refunded",
  "lost_compensated",
]);

interface LiabilityTotals {
  yarn: number;
  payable: number;
  deposit: number;
  prepaidYarn: number;
}

function checkLaw1LedgerAndSettlements(
  ledgerEntries: readonly LedgerEntryDoc[],
  weaverAccounts: readonly WeaverAccountDoc[],
  settlementBatches: readonly SettlementBatchDoc[],
  skipLedgerReplay: boolean,
  violations: string[],
): void {
  const replayed = new Map<string, LiabilityTotals>();

  for (const entry of ledgerEntries) {
    if (!Array.isArray(entry.lines) || entry.lines.length < 2) {
      violations.push(`Law1: ledger entry ${entry._id} has fewer than 2 lines`);
      continue;
    }
    let totalDebit = 0;
    let totalCredit = 0;
    let lineInvalid = false;
    for (const line of entry.lines) {
      const d = line.debitFen as number;
      const c = line.creditFen as number;
      if (!Number.isSafeInteger(d) || d < 0 || !Number.isSafeInteger(c) || c < 0) {
        violations.push(`Law1: ledger entry ${entry._id} has invalid Fen amounts on ${String(line.accountCode)}`);
        lineInvalid = true;
        continue;
      }
      if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
        violations.push(`Law1: ledger entry ${entry._id} line ${String(line.accountCode)} must have exactly one positive side (debit=${d}, credit=${c})`);
        lineInvalid = true;
        continue;
      }
      totalDebit += d;
      totalCredit += c;
      const isWeaverLiab =
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL ||
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN ||
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE ||
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT;
      if (isWeaverLiab && (typeof line.subAccountId !== "string" || line.subAccountId.trim().length === 0)) {
        violations.push(`Law1: ledger entry ${entry._id} line ${String(line.accountCode)} requires non-empty subAccountId`);
      } else if (line.subAccountId) {
        let rec = replayed.get(line.subAccountId);
        if (!rec) {
          rec = { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
          replayed.set(line.subAccountId, rec);
        }
        const net = c - d;
        if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += net;
        else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += net;
        else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += net;
        else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN) rec.prepaidYarn += d - c;
      }
    }
    if (!lineInvalid && (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit) || totalDebit !== totalCredit || totalDebit <= 0)) {
      violations.push(`Law1: ledger entry ${entry._id} unbalanced (debit=${totalDebit}, credit=${totalCredit})`);
    }
  }

  const seenAccountUsers = new Set<string>();
  for (const acc of weaverAccounts) {
    if (seenAccountUsers.has(acc.userId)) {
      violations.push(`Law1: duplicate WeaverAccountDoc for userId ${acc.userId} (${acc._id})`);
    } else {
      seenAccountUsers.add(acc.userId);
    }
    const yarn = acc.yarnPoolBalanceFen as number;
    const payable = acc.payableBalanceFen as number;
    const deposit = acc.depositFen as number;
    if (!Number.isSafeInteger(yarn)) {
      violations.push(`Law1: weaver account ${acc._id} (${acc.userId}) has invalid yarnPoolBalanceFen=${String(acc.yarnPoolBalanceFen)}`);
    }
    if (!Number.isSafeInteger(payable) || payable < 0) {
      violations.push(`Law1: weaver account ${acc._id} (${acc.userId}) has invalid payableBalanceFen=${String(acc.payableBalanceFen)}`);
    }
    if (!Number.isSafeInteger(deposit) || deposit < 0) {
      violations.push(`Law1: weaver account ${acc._id} (${acc.userId}) has invalid depositFen=${String(acc.depositFen)}`);
    }
    if (acc.prepaidYarnBalanceFen !== undefined && (!Number.isSafeInteger(acc.prepaidYarnBalanceFen as number) || (acc.prepaidYarnBalanceFen as number) < 0)) {
      violations.push(`Law1: weaver account ${acc._id} (${acc.userId}) has invalid prepaidYarnBalanceFen=${String(acc.prepaidYarnBalanceFen)}`);
    }
  }

  if (!skipLedgerReplay) {
    const accountByUser = new Map<string, WeaverAccountDoc>();
    for (const acc of weaverAccounts) {
      accountByUser.set(acc.userId, acc);
    }
    const allUserIds = new Set<string>([...accountByUser.keys(), ...replayed.keys()]);
    for (const userId of allUserIds) {
      const acc = accountByUser.get(userId);
      const calc = replayed.get(userId) ?? { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
      const snapYarn = (acc?.yarnPoolBalanceFen as number | undefined) ?? 0;
      const snapPayable = (acc?.payableBalanceFen as number | undefined) ?? 0;
      const snapDeposit = (acc?.depositFen as number | undefined) ?? 0;
      const snapPrepaidYarn = (acc?.prepaidYarnBalanceFen as number | undefined) ?? 0;
      if (snapYarn !== calc.yarn || snapPayable !== calc.payable || snapDeposit !== calc.deposit || snapPrepaidYarn !== calc.prepaidYarn) {
        violations.push(
          `Law1: weaver account ${userId} snapshot (yarn=${snapYarn}, payable=${snapPayable}, deposit=${snapDeposit}, prepaidYarn=${snapPrepaidYarn}) != ledger replay (yarn=${calc.yarn}, payable=${calc.payable}, deposit=${calc.deposit}, prepaidYarn=${calc.prepaidYarn})`,
        );
      }
    }
  }

  const pkgFirstBatch = new Map<string, string>();
  for (const batch of settlementBatches) {
    if (batch.status === "voided") continue;
    for (const item of batch.items) {
      if (item.status === "failed") continue;
      for (const pkgId of item.packageIds) {
        const prev = pkgFirstBatch.get(pkgId);
        if (prev !== undefined) {
          violations.push(`Law1: package ${pkgId} appears in multiple active settlement batches (${prev} and ${batch._id})`);
        } else {
          pkgFirstBatch.set(pkgId, batch._id);
        }
      }
    }
  }
}

function checkLaw2ReadyStock(
  stocks: readonly WeaverStockDoc[],
  orders: readonly OrderDoc[],
  orderById: ReadonlyMap<string, OrderDoc>,
  strictStockItems: boolean,
  violations: string[],
): void {
  const reservedOrderIdsByStock = new Map<string, Set<string>>();
  const seenStockKeys = new Set<string>();
  const activeResStockByOrder = new Map<string, string>();
  for (const stock of stocks) {
    const stockKey = `${stock.weaverId}\0${stock.skuCode}`;
    if (seenStockKeys.has(stockKey)) {
      violations.push(`Law2: duplicate WeaverStockDoc for (${stock.weaverId}, ${stock.skuCode}) (${stock._id})`);
    } else {
      seenStockKeys.add(stockKey);
    }
    if (!Number.isSafeInteger(stock.availableQty) || stock.availableQty < 0) {
      violations.push(`Law2: stock ${stock._id} has invalid availableQty=${String(stock.availableQty)}`);
    }
    if (!Number.isSafeInteger(stock.reservedQty) || stock.reservedQty < 0) {
      violations.push(`Law2: stock ${stock._id} has invalid reservedQty=${String(stock.reservedQty)}`);
    }
    let reservedSum = 0;
    let resOrderSet = reservedOrderIdsByStock.get(stock._id);
    if (!resOrderSet) {
      resOrderSet = new Set<string>();
      reservedOrderIdsByStock.set(stock._id, resOrderSet);
    }
    for (const r of stock.reservations) {
      if (resOrderSet.has(r.orderId)) {
        violations.push(`Law2: stock ${stock._id} holds duplicate reservation for order ${r.orderId}`);
      } else {
        resOrderSet.add(r.orderId);
      }
      if (!Number.isSafeInteger(r.qty) || r.qty <= 0) {
        violations.push(`Law2: stock ${stock._id} reservation for order ${r.orderId} has invalid qty=${String(r.qty)}`);
      } else {
        reservedSum += r.qty;
      }
      const ord = orderById.get(r.orderId);
      if (!ord) {
        violations.push(`Law2: stock ${stock._id} holds reservation for missing order ${r.orderId}`);
      } else if (ord.status === "closed" || ord.status === "refunded" || ord.status === "fulfilled") {
        violations.push(`Law2: stock ${stock._id} holds leaked reservation for ${ord.status} order ${r.orderId}`);
      } else if (Number.isSafeInteger(r.qty) && r.qty > 0 && r.qty > ord.qty) {
        violations.push(`Law2: stock ${stock._id} reservation for order ${r.orderId} qty=${r.qty} exceeds order qty=${ord.qty}`);
      }
      if (r.paid === true || Boolean(r.packageId) || ord?.reservedStockDocId === stock._id) {
        const prevStock = activeResStockByOrder.get(r.orderId);
        if (prevStock !== undefined && prevStock !== stock._id) {
          violations.push(`Law2: order ${r.orderId} has simultaneous active reservations across stocks (${prevStock} and ${stock._id})`);
        } else {
          activeResStockByOrder.set(r.orderId, stock._id);
        }
      }
    }
    if (stock.reservedQty !== reservedSum) {
      violations.push(`Law2: stock ${stock._id} reservedQty=${stock.reservedQty} != sum(reservations.qty)=${reservedSum}`);
    }
    if (strictStockItems) {
      const activeItems = Array.isArray(stock.items) ? stock.items.filter((it) => !it.clearedAt).length : 0;
      if (stock.availableQty + stock.reservedQty !== activeItems) {
        violations.push(
          `Law2: stock ${stock._id} availableQty(${stock.availableQty}) + reservedQty(${stock.reservedQty}) != active items(${activeItems})`,
        );
      }
    }
  }
  for (const ord of orders) {
    if (!ord.reservedStockDocId || ord.status === "closed" || ord.status === "refunded" || ord.status === "fulfilled") continue;
    const resOrderSet = reservedOrderIdsByStock.get(ord.reservedStockDocId);
    if (!resOrderSet?.has(ord._id)) {
      violations.push(`Law2: active order ${ord._id} (${ord.status}) references reservedStockDocId ${ord.reservedStockDocId} with no backing reservation`);
    }
  }
}

function checkLaw3OrderPartition(
  externalIndices: readonly ExternalOrderIndexDoc[],
  orderById: ReadonlyMap<string, OrderDoc>,
  pkgById: ReadonlyMap<string, OrderPackageDoc>,
  packages: readonly OrderPackageDoc[],
  violations: string[],
): void {
  for (const idx of externalIndices) {
    if (!orderById.has(idx.orderId)) {
      violations.push(`Law3: externalOrderIndex ${idx._id} references missing order ${idx.orderId}`);
    }
    if (!pkgById.has(idx.packageId)) {
      violations.push(`Law3: externalOrderIndex ${idx._id} references missing package ${idx.packageId}`);
    }
  }
  const activePkgsByOrderId = new Map<string, string[]>();
  for (const pkg of packages) {
    if (!Array.isArray(pkg.orderIds) || pkg.orderIds.length === 0) {
      violations.push(`Law3: orderPackage ${pkg._id} has empty orderIds`);
    }
    const isActive = !INACTIVE_STICKER_PACKAGE_STATUSES.has(pkg.status);
    const seenInPkg = new Set<string>();
    for (const oid of pkg.orderIds ?? []) {
      if (seenInPkg.has(oid)) {
        violations.push(`Law3: orderPackage ${pkg._id} contains duplicate orderId ${oid}`);
        continue;
      }
      seenInPkg.add(oid);
      if (!orderById.has(oid)) {
        violations.push(`Law3: orderPackage ${pkg._id} references missing order ${oid}`);
      }
      if (isActive) {
        const list = activePkgsByOrderId.get(oid) ?? [];
        list.push(pkg._id);
        activePkgsByOrderId.set(oid, list);
      }
    }
    for (const v of checkOrderPackageDisjointAftersaleSets(pkg)) {
      violations.push(`Law3: ${v}`);
    }
  }
  for (const [oid, pkgIds] of activePkgsByOrderId.entries()) {
    if (pkgIds.length > 1) {
      violations.push(`Law3: order ${oid} appears in multiple active packages (${pkgIds.join(", ")})`);
    }
  }
}

function isTrackCoveredByOpenTicket(track: string, openTickets: readonly TicketDoc[]): boolean {
  for (const t of openTickets) {
    if (t.relatedId === track || t.content.includes(track)) return true;
  }
  return false;
}

function checkLaw4PackageShipmentAndTracks(
  packages: readonly OrderPackageDoc[],
  pkgById: ReadonlyMap<string, OrderPackageDoc>,
  shipments: readonly ShipmentDoc[],
  openTickets: readonly TicketDoc[],
  opts: WorldInvariantOptions | undefined,
  violations: string[],
): void {
  const shipByPkgId = new Map<string, ShipmentDoc>();
  const shipById = new Map<string, ShipmentDoc>();
  for (const ship of shipments) {
    shipById.set(ship._id, ship);
    if (!pkgById.has(ship.packageId)) {
      violations.push(`Law4: shipment ${ship._id} references missing package ${ship.packageId}`);
    }
    const prev = shipByPkgId.get(ship.packageId);
    if (prev) {
      violations.push(`Law4: package ${ship.packageId} has duplicate shipments (${prev._id}, ${ship._id})`);
    } else {
      shipByPkgId.set(ship.packageId, ship);
    }
  }

  for (const pkg of packages) {
    const ship = shipByPkgId.get(pkg._id) ?? shipById.get(`ship_${pkg._id}`);
    for (const v of checkPackageShipmentInvariant(pkg, ship)) {
      if (v.startsWith("Law6:")) continue;
      violations.push(`Law4: ${v}`);
    }
  }

  const checkTrackMap = (
    scopeLabel: string,
    trackMap: ReadonlyMap<string, DoudianTrackState>,
    isActiveOnCloud: (track: string) => boolean,
    hasSubmittingWal: boolean,
  ): void => {
    const liveTracks: string[] = [];
    for (const [track, state] of trackMap.entries()) {
      if (state === "live") liveTracks.push(track);
    }
    if (liveTracks.length > 1) {
      violations.push(`Law4: AtMostOneLiveBooking violated for ${scopeLabel}: ${liveTracks.length} live tracks (${liveTracks.join(", ")})`);
    }
    for (const track of liveTracks) {
      const watched =
        isActiveOnCloud(track) ||
        Boolean(opts?.pendingWalTracks?.has(track)) ||
        hasSubmittingWal ||
        Boolean(opts?.alertedTracks?.has(track)) ||
        isTrackCoveredByOpenTicket(track, openTickets);
      if (!watched) {
        violations.push(`Law4: NoSilentLiveBooking violated for ${scopeLabel}: live Doudian track ${track} is neither pickup_scheduled in cloud, in WAL, nor alerted`);
      }
    }
  };

  if (opts?.doudianTracksByPkg) {
    for (const [pkgId, trackMap] of opts.doudianTracksByPkg.entries()) {
      const ship = shipByPkgId.get(pkgId) ?? shipById.get(`ship_${pkgId}`);
      checkTrackMap(
        `package ${pkgId}`,
        trackMap,
        (t) => ship?.status === "pickup_scheduled" && ship.trackingNo === t,
        Boolean(opts.pendingWalSubmittingPkgIds?.has(pkgId)),
      );
    }
  }

  if (opts?.doudianTracks) {
    const liveScheduledTracks = new Set<string>();
    for (const ship of shipments) {
      if (ship.status === "pickup_scheduled" && ship.trackingNo) {
        liveScheduledTracks.add(ship.trackingNo);
      }
    }
    checkTrackMap(
      "world",
      opts.doudianTracks,
      (t) => liveScheduledTracks.has(t),
      (opts.pendingWalSubmittingPkgIds?.size ?? 0) > 0,
    );
  }
}

function checkLaw5OffersAndBagStickers(
  offers: readonly DispatchOfferDoc[],
  stickers: readonly BagStickerDoc[],
  packages: readonly OrderPackageDoc[],
  pkgById: ReadonlyMap<string, OrderPackageDoc>,
  violations: string[],
): void {
  const pendingByPkg = new Map<string, string[]>();
  const acceptedByPkg = new Map<string, string[]>();
  for (const offer of offers) {
    const pkg = pkgById.get(offer.packageId);
    if (!pkg) {
      violations.push(`Law5: dispatch offer ${offer._id} references missing package ${offer.packageId}`);
    }
    if (offer.status === "pending") {
      if (pkg && pkg.status !== "offered") {
        violations.push(`Law5: pending dispatch offer ${offer._id} requires package ${offer.packageId} in status "offered", got "${pkg.status}"`);
      }
      const list = pendingByPkg.get(offer.packageId) ?? [];
      list.push(offer._id);
      pendingByPkg.set(offer.packageId, list);
    } else if (offer.status === "accepted") {
      if (
        pkg &&
        (pkg.status === "confirming" ||
          pkg.status === "waiting_dispatch" ||
          pkg.status === "offered" ||
          pkg.status === "cancelled_full")
      ) {
        violations.push(`Law5: accepted dispatch offer ${offer._id} is illegal for package ${offer.packageId} in status "${pkg.status}"`);
      }
      const list = acceptedByPkg.get(offer.packageId) ?? [];
      list.push(offer._id);
      acceptedByPkg.set(offer.packageId, list);
    }
  }
  const allOfferPkgIds = new Set<string>([...pendingByPkg.keys(), ...acceptedByPkg.keys()]);
  for (const pkgId of allOfferPkgIds) {
    const pending = pendingByPkg.get(pkgId) ?? [];
    const accepted = acceptedByPkg.get(pkgId) ?? [];
    if (pending.length > 1) {
      violations.push(`Law5: package ${pkgId} has ${pending.length} pending dispatch offers (${pending.join(", ")})`);
    }
    if (accepted.length > 1) {
      violations.push(`Law5: package ${pkgId} has ${accepted.length} accepted dispatch offers (${accepted.join(", ")})`);
    }
    if (pending.length > 0 && accepted.length > 0) {
      violations.push(`Law5: package ${pkgId} has simultaneous pending and accepted dispatch offers (${[...pending, ...accepted].join(", ")})`);
    }
  }

  const activePkgsByStickerCode = new Map<string, Set<string>>();
  for (const pkg of packages) {
    if (!pkg.bagQrCode || INACTIVE_STICKER_PACKAGE_STATUSES.has(pkg.status)) continue;
    let set = activePkgsByStickerCode.get(pkg.bagQrCode);
    if (!set) {
      set = new Set<string>();
      activePkgsByStickerCode.set(pkg.bagQrCode, set);
    }
    set.add(pkg._id);
  }

  const boundStickersByCode = new Map<string, Set<string>>();
  for (const [code, set] of activePkgsByStickerCode.entries()) {
    boundStickersByCode.set(code, new Set<string>(set));
  }
  for (const sticker of stickers) {
    if (sticker.status !== "bound") continue;
    let set = boundStickersByCode.get(sticker.code);
    if (!set) {
      set = new Set<string>();
      boundStickersByCode.set(sticker.code, set);
    }
    if (!sticker.boundPackageId) {
      violations.push(`Law5: bound bag sticker ${sticker.code} is missing boundPackageId`);
    } else {
      const boundPkg = pkgById.get(sticker.boundPackageId);
      if (!boundPkg) {
        violations.push(`Law5: bound bag sticker ${sticker.code} references missing package ${sticker.boundPackageId}`);
      } else if (!INACTIVE_STICKER_PACKAGE_STATUSES.has(boundPkg.status)) {
        set.add(sticker.boundPackageId);
      }
    }
  }

  for (const [code, boundPkgIds] of boundStickersByCode.entries()) {
    if (boundPkgIds.size > 1) {
      violations.push(`Law5: bound bag sticker ${code} is bound to multiple active packages (${[...boundPkgIds].join(", ")})`);
    }
  }
}

export interface WorldCollectionsSnapshot {
  ledgerEntries: readonly LedgerEntryDoc[];
  weaverAccounts: readonly WeaverAccountDoc[];
  settlementBatches: readonly SettlementBatchDoc[];
  stocks: readonly WeaverStockDoc[];
  orders: readonly OrderDoc[];
  packages: readonly OrderPackageDoc[];
  externalIndices: readonly ExternalOrderIndexDoc[];
  shipments: readonly ShipmentDoc[];
  offers: readonly DispatchOfferDoc[];
  stickers: readonly BagStickerDoc[];
  openTickets: readonly TicketDoc[];
}

export function checkWorldInvariantsSync(
  snap: WorldCollectionsSnapshot,
  opts?: WorldInvariantOptions,
): string[] {
  const orderById = new Map<string, OrderDoc>(snap.orders.map((o) => [o._id, o]));
  const pkgById = new Map<string, OrderPackageDoc>(snap.packages.map((p) => [p._id, p]));
  const violations: string[] = [];

  checkLaw1LedgerAndSettlements(snap.ledgerEntries, snap.weaverAccounts, snap.settlementBatches, opts?.skipLedgerReplay === true, violations);
  checkLaw2ReadyStock(snap.stocks, snap.orders, orderById, opts?.strictStockItems !== false, violations);
  checkLaw3OrderPartition(snap.externalIndices, orderById, pkgById, snap.packages, violations);
  checkLaw4PackageShipmentAndTracks(snap.packages, pkgById, snap.shipments, snap.openTickets, opts, violations);
  checkLaw5OffersAndBagStickers(snap.offers, snap.stickers, snap.packages, pkgById, violations);

  return violations;
}

export function assertWorldInvariantsSync(
  snap: WorldCollectionsSnapshot,
  opts?: WorldInvariantOptions,
): void {
  const violations = checkWorldInvariantsSync(snap, opts);
  if (violations.length > 0) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `World invariants violated (${violations.length}): ${violations.join(" ; ")}`,
      { violations },
    );
  }
}

export async function checkWorldInvariants(
  db: DbAdapter,
  opts?: WorldInvariantOptions,
): Promise<string[]> {
  const [
    ledgerEntries,
    weaverAccounts,
    settlementBatches,
    stocks,
    orders,
    packages,
    externalIndices,
    shipments,
    offers,
    stickers,
    openTickets,
  ] = await Promise.all([
    db.find<LedgerEntryDoc>(COLLECTIONS.LEDGER_ENTRIES, () => true),
    db.find<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, () => true),
    db.find<SettlementBatchDoc>(COLLECTIONS.SETTLEMENT_BATCHES, () => true),
    db.find<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, () => true),
    db.find<OrderDoc>(COLLECTIONS.ORDERS, () => true),
    db.find<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, () => true),
    db.find<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, () => true),
    db.find<ShipmentDoc>(COLLECTIONS.SHIPMENTS, () => true),
    db.find<DispatchOfferDoc>(COLLECTIONS.DISPATCH_OFFERS, () => true),
    db.find<BagStickerDoc>(COLLECTIONS.BAG_STICKERS, () => true),
    db.find<TicketDoc>(COLLECTIONS.TICKETS, (t) => t.status === "open" || t.status === "processing"),
  ]);

  return checkWorldInvariantsSync(
    {
      ledgerEntries,
      weaverAccounts,
      settlementBatches,
      stocks,
      orders,
      packages,
      externalIndices,
      shipments,
      offers,
      stickers,
      openTickets,
    },
    opts,
  );
}

export async function assertWorldInvariants(
  db: DbAdapter,
  opts?: WorldInvariantOptions,
): Promise<void> {
  const violations = await checkWorldInvariants(db, opts);
  if (violations.length > 0) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `World invariants violated (${violations.length}): ${violations.join(" ; ")}`,
      { violations },
    );
  }
}

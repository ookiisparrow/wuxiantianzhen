import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  checkOrderPackageDisjointAftersaleSets,
  checkPackageShipmentInvariant,
  type BagStickerDoc,
  type CollectionName,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type OrderPackageStatus,
  type PackageItemSnapshot,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import type { BaseDoc } from "./db.ts";
import { bagStickerId, dispatchOfferId, shipmentId, weaverAccountId } from "./ids.ts";

export const CAGE_CONTROLLED_COLLECTIONS: ReadonlySet<CollectionName> = new Set<CollectionName>([
  COLLECTIONS.LEDGER_ENTRIES,
  COLLECTIONS.WEAVER_ACCOUNTS,
  COLLECTIONS.SETTLEMENT_BATCHES,
  COLLECTIONS.WEAVER_STOCK,
  COLLECTIONS.ORDERS,
  COLLECTIONS.ORDER_PACKAGES,
  COLLECTIONS.EXTERNAL_ORDER_INDEX,
  COLLECTIONS.SHIPMENTS,
  COLLECTIONS.DISPATCH_OFFERS,
  COLLECTIONS.BAG_STICKERS,
]);

export interface TxMutationSnapshot {
  readonly preDocs: ReadonlyMap<CollectionName, ReadonlyMap<string, BaseDoc | null>>;
  readonly postDocs: ReadonlyMap<CollectionName, ReadonlyMap<string, BaseDoc | null>>;
}

interface LiabilityTotals {
  yarn: number;
  payable: number;
  deposit: number;
  prepaidYarn: number;
}

interface PackageTotals {
  valid: boolean;
  qtyBySku: Map<string, number>;
  sigQty: Map<string, number>;
  totalQty: number;
  itemsMin: number;
  craftFen: number;
  yarnFen: number;
  materialFen: number;
  shipShareFen: number;
}

const VALID_LEDGER_ACCOUNT_CODES: ReadonlySet<string> = new Set(Object.values(LEDGER_ACCOUNT_CODES));
const WEAVER_LIAB_ACCOUNTS: ReadonlySet<string> = new Set([
  LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL,
  LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN,
  LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE,
  LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT,
]);
const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderDoc["status"]> = new Set(["closed", "refunded", "fulfilled"]);
const INACTIVE_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "cancelled_full",
  "cancelled_made",
  "returned",
  "quality_refunded",
  "lost_compensated",
]);
const ACCEPTED_OFFER_FORBIDDEN_PKG_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "confirming",
  "waiting_dispatch",
  "offered",
  "cancelled_full",
]);
const POST_PICKUP_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set([
  "shipped",
  "signed",
  "settled_ready",
  "settled",
]);

function readPre<T extends BaseDoc>(snap: TxMutationSnapshot, col: CollectionName, id: string): T | null | undefined {
  const bucket = snap.preDocs.get(col);
  if (!bucket || !bucket.has(id)) return undefined;
  return (bucket.get(id) ?? null) as T | null;
}

function readPost<T extends BaseDoc>(snap: TxMutationSnapshot, col: CollectionName, id: string): T | null | undefined {
  const postBucket = snap.postDocs.get(col);
  if (postBucket && postBucket.has(id)) return (postBucket.get(id) ?? null) as T | null;
  return readPre<T>(snap, col, id);
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isNonNegSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isSafeId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id === id.trim() && !/[/\\]|^\.\.?$|^(__proto__|constructor|prototype)$/.test(id);

function addTotals(map: Map<string, LiabilityTotals>, key: string): LiabilityTotals {
  let rec = map.get(key);
  if (!rec) {
    rec = { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
    map.set(key, rec);
  }
  return rec;
}

function summarizeItems(items: unknown, label: string, violations: string[]): PackageTotals {
  const qtyBySku = new Map<string, number>();
  const sigQty = new Map<string, number>();
  const empty: PackageTotals = { valid: false, qtyBySku, sigQty, totalQty: 0, itemsMin: 0, craftFen: 0, yarnFen: 0, materialFen: 0, shipShareFen: 0 };
  if (!Array.isArray(items)) {
    violations.push(`Law3: ${label} itemsSnapshot must be an array`);
    return empty;
  }
  let valid = true;
  let totalQty = 0;
  let itemsMin = 0;
  let craftFen = 0;
  let yarnFen = 0;
  let materialFen = 0;
  let shipShareFen = 0;
  for (const raw of items) {
    if (!isRecord(raw)) {
      violations.push(`Law3: ${label} itemsSnapshot contains non-object item`);
      valid = false;
      continue;
    }
    const it = raw as unknown as PackageItemSnapshot;
    const qty = it.qty;
    if (typeof qty !== "number" || !Number.isSafeInteger(qty) || qty <= 0) {
      violations.push(`Law3: ${label} itemsSnapshot has invalid qty=${String(qty)} for sku=${String(it.skuCode)}`);
      valid = false;
      continue;
    }
    if (!isNonEmptyStr(it.skuCode)) {
      violations.push(`Law3: ${label} itemsSnapshot item missing skuCode`);
      valid = false;
      continue;
    }
    const stdMin = it.standardMin;
    const cFen = it.craftFeeFen as number;
    const bonusFen = (it.customSpec?.customCraftBonusFen as number | undefined) ?? 0;
    const yFen = it.yarnPoolAccrualFen as number;
    const mFen = it.materialCostFen as number;
    const sFen = it.weaverShipShareFen as number;
    if (!isNonNegSafeInt(stdMin) || !isNonNegSafeInt(cFen) || !isNonNegSafeInt(bonusFen) || !isNonNegSafeInt(yFen) || !isNonNegSafeInt(mFen) || !isNonNegSafeInt(sFen)) {
      violations.push(`Law3: ${label} itemsSnapshot item ${it.skuCode} has invalid standardMin/Fen values`);
      valid = false;
      continue;
    }
    const sig = `${it.skuCode}\0${stdMin}\0${cFen}\0${bonusFen}\0${yFen}\0${mFen}\0${sFen}`;
    sigQty.set(sig, (sigQty.get(sig) ?? 0) + qty);
    qtyBySku.set(it.skuCode, (qtyBySku.get(it.skuCode) ?? 0) + qty);
    totalQty += qty;
    itemsMin += stdMin * qty;
    craftFen += (cFen + bonusFen) * qty;
    yarnFen += yFen * qty;
    materialFen += mFen * qty;
    shipShareFen += sFen * qty;
  }
  return { valid, qtyBySku, sigQty, totalQty, itemsMin, craftFen, yarnFen, materialFen, shipShareFen };
}

function sameStringSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const sa = new Set(a ?? []);
  const sb = new Set(b ?? []);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

function sameNumberMap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function classifyExtIndex(doc: ExternalOrderIndexDoc): "fulfillment" | "resale_dedup" | "ambiguous" {
  const extPart = doc._id.startsWith("douyin_online:") ? doc._id.slice(14) : doc._id;
  if (!extPart.trim() || !isNonEmptyStr(doc.orderId) || !isNonEmptyStr(doc.packageId)) return "ambiguous";
  if (doc.returnStationResale !== undefined && typeof doc.returnStationResale !== "boolean") return "ambiguous";
  const hasRef = isNonEmptyStr(doc.resaleRefundId);
  const p = doc.indexPurpose;
  if (p === "fulfillment") return doc.returnStationResale === true || hasRef ? "ambiguous" : "fulfillment";
  if (p === "resale_dedup") return doc.returnStationResale === false || !hasRef ? "ambiguous" : "resale_dedup";
  if (p !== undefined) return "ambiguous";
  if (doc.returnStationResale === true) return hasRef ? "resale_dedup" : "ambiguous";
  return hasRef ? "ambiguous" : "fulfillment";
}

function checkLaw1LedgerAndBalances(snap: TxMutationSnapshot, violations: string[]): void {
  const postLedgers = snap.postDocs.get(COLLECTIONS.LEDGER_ENTRIES);
  const postAccounts = snap.postDocs.get(COLLECTIONS.WEAVER_ACCOUNTS);
  const postBatches = snap.postDocs.get(COLLECTIONS.SETTLEMENT_BATCHES);
  const postPkgs = snap.postDocs.get(COLLECTIONS.ORDER_PACKAGES);

  const ledgerDeltas = new Map<string, LiabilityTotals>();
  if (postLedgers) {
    for (const [id, raw] of postLedgers) {
      if (raw === null) {
        violations.push(`Law1: ledger entry ${id} cannot be deleted`);
        continue;
      }
      const pre = readPre<LedgerEntryDoc>(snap, COLLECTIONS.LEDGER_ENTRIES, id);
      if (pre !== null && pre !== undefined) {
        violations.push(`Law1: append-only ledger entry ${id} cannot be overwritten`);
        continue;
      }
      const entry = raw as LedgerEntryDoc;
      if (!Array.isArray(entry.lines) || entry.lines.length < 2) {
        violations.push(`Law1: ledger entry ${id} requires at least 2 lines`);
        continue;
      }
      let totalDebit = 0;
      let totalCredit = 0;
      let lineInvalid = false;
      for (const rawLine of entry.lines) {
        if (!isRecord(rawLine)) {
          violations.push(`Law1: ledger entry ${id} contains invalid non-object line`);
          lineInvalid = true;
          continue;
        }
        const line = rawLine as unknown as LedgerEntryDoc["lines"][number];
        if (!VALID_LEDGER_ACCOUNT_CODES.has(line.accountCode)) {
          violations.push(`Law1: ledger entry ${id} has invalid accountCode ${String(line.accountCode)}`);
          lineInvalid = true;
          continue;
        }
        const d = line.debitFen as number;
        const c = line.creditFen as number;
        if (!isNonNegSafeInt(d) || !isNonNegSafeInt(c)) {
          violations.push(`Law1: ledger entry ${id} has invalid Fen amounts on ${line.accountCode}`);
          lineInvalid = true;
          continue;
        }
        if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
          violations.push(`Law1: ledger entry ${id} line ${line.accountCode} must have exactly one positive side (debit=${d}, credit=${c})`);
          lineInvalid = true;
          continue;
        }
        totalDebit += d;
        totalCredit += c;
        const cleanSub = typeof line.subAccountId === "string" ? line.subAccountId.trim() : "";
        if (WEAVER_LIAB_ACCOUNTS.has(line.accountCode) && !cleanSub) {
          violations.push(`Law1: ledger entry ${id} line ${line.accountCode} requires non-empty subAccountId`);
          continue;
        }
        if (!cleanSub) continue;
        const rec = addTotals(ledgerDeltas, cleanSub);
        if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += c - d;
        else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += c - d;
        else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += c - d;
        else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN) rec.prepaidYarn += d - c;
      }
      if (!lineInvalid && (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit) || totalDebit !== totalCredit || totalDebit <= 0)) {
        violations.push(`Law1: ledger entry ${id} unbalanced (debit=${totalDebit}, credit=${totalCredit})`);
      }
    }
  }

  const accountDeltas = new Map<string, LiabilityTotals>();
  if (postAccounts) {
    for (const [id, raw] of postAccounts) {
      const pre = readPre<WeaverAccountDoc>(snap, COLLECTIONS.WEAVER_ACCOUNTS, id);
      if (raw === null) {
        if (pre === undefined) {
          violations.push(`Law1: weaver account ${id} deletion missing pre-image`);
        } else if (
          pre &&
          ((pre.yarnPoolBalanceFen as number) !== 0 ||
            (pre.payableBalanceFen as number) !== 0 ||
            (pre.depositFen as number) !== 0 ||
            ((pre.prepaidYarnBalanceFen as number | undefined) ?? 0) !== 0)
        ) {
          violations.push(`Law1: cannot delete weaver account ${id} with non-zero balance`);
        }
        continue;
      }
      const acc = raw as WeaverAccountDoc;
      if (!isNonEmptyStr(acc.userId)) {
        violations.push(`Law1: weaver account ${id} requires non-empty userId`);
        continue;
      }
      const expectedId = weaverAccountId(acc.userId);
      if (id !== expectedId) {
        violations.push(`Law1: non-canonical weaver account id ${id} for userId ${acc.userId} (expected ${expectedId})`);
      }
      const yarn = acc.yarnPoolBalanceFen as number;
      const payable = acc.payableBalanceFen as number;
      const deposit = acc.depositFen as number;
      const prepaid = (acc.prepaidYarnBalanceFen as number | undefined) ?? 0;
      if (!Number.isSafeInteger(yarn)) violations.push(`Law1: weaver account ${id} invalid yarnPoolBalanceFen=${String(acc.yarnPoolBalanceFen)}`);
      if (!isNonNegSafeInt(payable)) violations.push(`Law1: weaver account ${id} invalid payableBalanceFen=${String(acc.payableBalanceFen)}`);
      if (!isNonNegSafeInt(deposit)) violations.push(`Law1: weaver account ${id} invalid depositFen=${String(acc.depositFen)}`);
      if (acc.prepaidYarnBalanceFen !== undefined && !isNonNegSafeInt(prepaid)) {
        violations.push(`Law1: weaver account ${id} invalid prepaidYarnBalanceFen=${String(acc.prepaidYarnBalanceFen)}`);
      }
      if (pre === undefined) {
        violations.push(`Law1: weaver account ${id} missing pre-image for incremental balance verification`);
        continue;
      }
      const rec = addTotals(accountDeltas, acc.userId);
      rec.yarn += yarn - ((pre?.yarnPoolBalanceFen as number | undefined) ?? 0);
      rec.payable += payable - ((pre?.payableBalanceFen as number | undefined) ?? 0);
      rec.deposit += deposit - ((pre?.depositFen as number | undefined) ?? 0);
      rec.prepaidYarn += prepaid - ((pre?.prepaidYarnBalanceFen as number | undefined) ?? 0);
    }
  }

  for (const userId of new Set<string>([...ledgerDeltas.keys(), ...accountDeltas.keys()])) {
    const l = ledgerDeltas.get(userId) ?? { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
    const a = accountDeltas.get(userId) ?? { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
    if (l.yarn !== a.yarn || l.payable !== a.payable || l.deposit !== a.deposit || l.prepaidYarn !== a.prepaidYarn) {
      violations.push(
        `Law1: weaver ${userId} balance delta (yarn=${a.yarn}, payable=${a.payable}, deposit=${a.deposit}, prepaidYarn=${a.prepaidYarn}) != ledger delta (yarn=${l.yarn}, payable=${l.payable}, deposit=${l.deposit}, prepaidYarn=${l.prepaidYarn})`,
      );
    }
  }

  const activeBatchPkgSets = new Map<string, Set<string>>();
  if (postBatches) {
    for (const [batchId, raw] of postBatches) {
      if (raw === null) {
        violations.push(`Law1: settlement batch ${batchId} cannot be deleted`);
        continue;
      }
      const batch = raw as SettlementBatchDoc;
      if (batch.status === "voided") continue;
      if (!Array.isArray(batch.items)) {
        violations.push(`Law1: settlement batch ${batchId} items must be an array`);
        continue;
      }
      const seenPkgs = new Set<string>();
      let itemsSum = 0;
      let itemsValid = true;
      for (const rawItem of batch.items) {
        if (!isRecord(rawItem)) {
          violations.push(`Law1: settlement batch ${batchId} contains invalid non-object item`);
          itemsValid = false;
          continue;
        }
        const item = rawItem as unknown as SettlementBatchDoc["items"][number];
        const amt = item.amountFen as number;
        if (!isNonNegSafeInt(amt)) {
          violations.push(`Law1: settlement batch ${batchId} item has invalid amountFen=${String(item.amountFen)}`);
          itemsValid = false;
        } else {
          itemsSum += amt;
        }
        if (item.status === "failed") continue;
        if (!Array.isArray(item.packageIds)) {
          violations.push(`Law1: settlement batch ${batchId} item packageIds must be an array`);
          continue;
        }
        for (const pkgId of item.packageIds) {
          if (seenPkgs.has(pkgId)) {
            violations.push(`Law1: settlement batch ${batchId} contains duplicate packageId ${pkgId}`);
          } else {
            seenPkgs.add(pkgId);
          }
        }
      }
      if (itemsValid && (!isNonNegSafeInt(batch.totalAmountFen) || (batch.totalAmountFen as number) !== itemsSum)) {
        violations.push(`Law1: settlement batch ${batchId} totalAmountFen=${String(batch.totalAmountFen)} != sum(items.amountFen)=${itemsSum}`);
      }
      activeBatchPkgSets.set(batchId, seenPkgs);
      if (postPkgs) {
        for (const [pkgId, pkgRaw] of postPkgs) {
          if (pkgRaw === null) continue;
          const pkg = pkgRaw as OrderPackageDoc;
          if (pkg.settledBatchId === batchId && !seenPkgs.has(pkgId)) {
            violations.push(`Law1: package ${pkgId} references settlement batch ${batchId} but is missing from batch items`);
          } else if (batch.status === "paid" && seenPkgs.has(pkgId) && pkg.settledBatchId !== batchId) {
            violations.push(`Law1: package ${pkgId} settledBatchId=${String(pkg.settledBatchId)} mismatches paid batch ${batchId}`);
          }
        }
      }
    }
  }

  if (postPkgs) {
    for (const [pkgId, pkgRaw] of postPkgs) {
      if (pkgRaw === null) continue;
      const pkg = pkgRaw as OrderPackageDoc;
      if (!pkg.settledBatchId || activeBatchPkgSets.has(pkg.settledBatchId)) continue;
      const batch = readPost<SettlementBatchDoc>(snap, COLLECTIONS.SETTLEMENT_BATCHES, pkg.settledBatchId);
      if (batch === undefined) continue;
      if (batch === null || batch.status === "voided") {
        violations.push(`Law1: package ${pkgId} settledBatchId=${pkg.settledBatchId} references missing or voided settlement batch`);
        continue;
      }
      const found = Array.isArray(batch.items) && batch.items.some((it) => isRecord(it) && it.status !== "failed" && Array.isArray(it.packageIds) && it.packageIds.some((pid) => pid === pkgId));
      if (!found) {
        violations.push(`Law1: package ${pkgId} references settlement batch ${pkg.settledBatchId} but is missing from batch items`);
      }
    }
  }
}

function checkLaw2StockAndTerminalOrders(snap: TxMutationSnapshot, violations: string[]): void {
  const postStocks = snap.postDocs.get(COLLECTIONS.WEAVER_STOCK);
  const postOrders = snap.postDocs.get(COLLECTIONS.ORDERS);

  if (postStocks) {
    for (const [stockId, raw] of postStocks) {
      if (raw === null) {
        const pre = readPre<WeaverStockDoc>(snap, COLLECTIONS.WEAVER_STOCK, stockId);
        if (pre === undefined || (pre && (pre.availableQty > 0 || pre.reservedQty > 0 || pre.reservations.length > 0))) {
          violations.push(`Law2: cannot delete stock ${stockId} with active qty/reservations or missing pre-image`);
        }
        continue;
      }
      const stock = raw as WeaverStockDoc;
      if (!isNonNegSafeInt(stock.availableQty)) {
        violations.push(`Law2: stock ${stockId} invalid availableQty=${String(stock.availableQty)}`);
      }
      if (!isNonNegSafeInt(stock.reservedQty)) {
        violations.push(`Law2: stock ${stockId} invalid reservedQty=${String(stock.reservedQty)}`);
      }
      if (!Array.isArray(stock.reservations)) {
        violations.push(`Law2: stock ${stockId} invalid reservations`);
        continue;
      }
      const seenOrders = new Set<string>();
      let reservedSum = 0;
      for (const rawRes of stock.reservations) {
        if (!isRecord(rawRes)) {
          violations.push(`Law2: stock ${stockId} contains invalid non-object reservation`);
          continue;
        }
        const r = rawRes as unknown as WeaverStockDoc["reservations"][number];
        if (!isNonEmptyStr(r.orderId)) {
          violations.push(`Law2: stock ${stockId} reservation missing orderId`);
          continue;
        }
        if (seenOrders.has(r.orderId)) {
          violations.push(`Law2: stock ${stockId} holds duplicate reservation for order ${r.orderId}`);
        } else {
          seenOrders.add(r.orderId);
        }
        if (typeof r.qty !== "number" || !Number.isSafeInteger(r.qty) || r.qty <= 0) {
          violations.push(`Law2: stock ${stockId} reservation for order ${r.orderId} invalid qty=${String(r.qty)}`);
        } else {
          reservedSum += r.qty;
        }
        const ord = readPost<OrderDoc>(snap, COLLECTIONS.ORDERS, r.orderId);
        if (ord && TERMINAL_ORDER_STATUSES.has(ord.status)) {
          violations.push(`Law2: stock ${stockId} holds leaked reservation for terminal order ${r.orderId} (${ord.status})`);
        } else if (ord && typeof r.qty === "number" && r.qty > ord.qty) {
          violations.push(`Law2: stock ${stockId} reservation for order ${r.orderId} qty=${r.qty} exceeds order qty=${ord.qty}`);
        }
      }
      if (stock.reservedQty !== reservedSum) {
        violations.push(`Law2: stock ${stockId} reservedQty=${stock.reservedQty} != sum(reservations.qty)=${reservedSum}`);
      }
      const activeItems = Array.isArray(stock.items) ? stock.items.filter((it) => isRecord(it) && !it.clearedAt).length : 0;
      if (isNonNegSafeInt(stock.availableQty) && isNonNegSafeInt(stock.reservedQty) && stock.availableQty + stock.reservedQty !== activeItems) {
        violations.push(`Law2: stock ${stockId} availableQty(${stock.availableQty}) + reservedQty(${stock.reservedQty}) != active items(${activeItems})`);
      }
    }
  }

  if (postOrders) {
    const observedStockIds = new Set<string>([
      ...(snap.preDocs.get(COLLECTIONS.WEAVER_STOCK)?.keys() ?? []),
      ...(postStocks?.keys() ?? []),
    ]);
    for (const [ordId, raw] of postOrders) {
      if (raw === null) continue;
      const ord = raw as OrderDoc;
      if (!TERMINAL_ORDER_STATUSES.has(ord.status)) continue;
      for (const stockId of observedStockIds) {
        const stock = readPost<WeaverStockDoc>(snap, COLLECTIONS.WEAVER_STOCK, stockId);
        if (!stock || !Array.isArray(stock.reservations)) continue;
        if (stock.reservations.some((r) => isRecord(r) && r.orderId === ordId)) {
          violations.push(`Law2: terminal order ${ordId} (${ord.status}) still has leaked reservation in stock ${stockId}`);
        }
      }
    }
  }
}

function collectObservedExternalIdsForOrder(snap: TxMutationSnapshot, orderId: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const scan = (bucket: ReadonlyMap<string, BaseDoc | null> | undefined) => {
    if (!bucket) return;
    for (const [idxId, raw] of bucket) {
      if (raw === null) continue;
      const idx = raw as ExternalOrderIndexDoc;
      if (idx.orderId !== orderId) continue;
      const ext = idxId.startsWith("douyin_online:") ? idxId.slice(14) : idxId;
      if (ext && !seen.has(ext)) { seen.add(ext); out.push(ext); }
    }
  };
  scan(snap.postDocs.get(COLLECTIONS.EXTERNAL_ORDER_INDEX));
  scan(snap.preDocs.get(COLLECTIONS.EXTERNAL_ORDER_INDEX));
  return out;
}

function checkLaw3PackageConservationAndIndices(snap: TxMutationSnapshot, violations: string[]): void {
  const postPkgs = snap.postDocs.get(COLLECTIONS.ORDER_PACKAGES);
  const postIndices = snap.postDocs.get(COLLECTIONS.EXTERNAL_ORDER_INDEX);

  if (postPkgs) {
    const activePkgsByOrderId = new Map<string, string[]>();
    const changedPrePkgIds = new Set<string>();
    const removedOrderIdsFromPre = new Set<string>();
    const pkgTotalsPre = new Map<string, PackageTotals>();
    const pkgTotalsPost = new Map<string, PackageTotals>();

    for (const [pkgId, raw] of postPkgs) {
      const pre = readPre<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
      if (raw === null) {
        if (pre && Array.isArray(pre.orderIds) && pre.orderIds.length > 0) {
          changedPrePkgIds.add(pkgId);
          for (const oid of pre.orderIds) removedOrderIdsFromPre.add(oid);
        }
        continue;
      }
      const pkg = raw as OrderPackageDoc;
      if (!Array.isArray(pkg.orderIds)) {
        violations.push(`Law3: package ${pkgId} orderIds must be an array`);
        continue;
      }
      const prevAlreadyEmpty = Boolean(pre && (!Array.isArray(pre.orderIds) || pre.orderIds.length === 0));
      if (prevAlreadyEmpty && pkg.status === "manual_hold" && pkg.orderIds.length === 0) {
        continue;
      }
      const seenOids = new Set<string>();
      for (const oid of pkg.orderIds) {
        if (!isNonEmptyStr(oid)) violations.push(`Law3: package ${pkgId} contains empty orderId`);
        else if (seenOids.has(oid)) violations.push(`Law3: package ${pkgId} contains duplicate orderId ${oid}`);
        else seenOids.add(oid);
        if (!INACTIVE_PACKAGE_STATUSES.has(pkg.status)) {
          const list = activePkgsByOrderId.get(oid) ?? [];
          list.push(pkgId);
          activePkgsByOrderId.set(oid, list);
        }
      }
      if (!Array.isArray(pkg.externalOrderIds)) {
        violations.push(`Law3: package ${pkgId} externalOrderIds must be an array`);
      } else {
        const seenExts = new Set<string>();
        for (const ext of pkg.externalOrderIds) {
          if (!isNonEmptyStr(ext)) violations.push(`Law3: package ${pkgId} contains empty externalOrderId`);
          else if (seenExts.has(ext)) violations.push(`Law3: package ${pkgId} contains duplicate externalOrderId ${ext}`);
          else seenExts.add(ext);
        }
      }
      for (const v of checkOrderPackageDisjointAftersaleSets(pkg)) {
        violations.push(`Law3: ${v}`);
      }
      const postTot = summarizeItems(pkg.itemsSnapshot, `post package ${pkgId}`, violations);
      pkgTotalsPost.set(pkgId, postTot);
      if (!pre) continue;
      const preTot = summarizeItems(pre.itemsSnapshot, `pre package ${pkgId}`, violations);
      pkgTotalsPre.set(pkgId, preTot);
      const membershipChanged =
        !sameStringSet(pre.orderIds, pkg.orderIds) ||
        !sameStringSet(pre.externalOrderIds, pkg.externalOrderIds) ||
        !sameNumberMap(preTot.sigQty, postTot.sigQty) ||
        pre.totalMin !== pkg.totalMin ||
        preTot.craftFen !== postTot.craftFen ||
        preTot.yarnFen !== postTot.yarnFen ||
        preTot.materialFen !== postTot.materialFen ||
        preTot.shipShareFen !== postTot.shipShareFen;
      if (membershipChanged) {
        changedPrePkgIds.add(pkgId);
        const postSet = new Set(pkg.orderIds);
        for (const oid of Array.isArray(pre.orderIds) ? pre.orderIds : []) {
          if (!postSet.has(oid)) removedOrderIdsFromPre.add(oid);
        }
      }
    }

    for (const [oid, ids] of activePkgsByOrderId) {
      if (ids.length > 1) {
        violations.push(`Law3: order ${oid} appears in multiple active packages (${ids.join(", ")})`);
      }
    }

    if (changedPrePkgIds.size > 0) {
      const groupIds = new Set<string>(changedPrePkgIds);
      for (const [pkgId, raw] of postPkgs) {
        if (raw === null || groupIds.has(pkgId)) continue;
        const pre = readPre<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
        if (pre) continue;
        const pkg = raw as OrderPackageDoc;
        if (Array.isArray(pkg.orderIds) && pkg.orderIds.some((oid) => removedOrderIdsFromPre.has(oid))) {
          groupIds.add(pkgId);
        }
      }

      const preOrderCounts = new Map<string, number>();
      const postOrderCounts = new Map<string, number>();
      const preExtCounts = new Map<string, number>();
      const postExtCounts = new Map<string, number>();
      const preSkuQty = new Map<string, number>();
      const postSkuQty = new Map<string, number>();
      const preSigQty = new Map<string, number>();
      const postSigQty = new Map<string, number>();
      let preTotalMin = 0;
      let postTotalMin = 0;
      let preItemsMin = 0;
      let postItemsMin = 0;
      let preCraft = 0;
      let postCraft = 0;
      let preYarn = 0;
      let postYarn = 0;
      let preMaterial = 0;
      let postMaterial = 0;
      let preShipShare = 0;
      let postShipShare = 0;

      const addCount = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
      const addQty = (m: Map<string, number>, src: ReadonlyMap<string, number>) => {
        for (const [k, v] of src) m.set(k, (m.get(k) ?? 0) + v);
      };

      for (const pkgId of groupIds) {
        const pre = readPre<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
        if (pre) {
          for (const oid of Array.isArray(pre.orderIds) ? pre.orderIds : []) addCount(preOrderCounts, oid);
          for (const ext of Array.isArray(pre.externalOrderIds) ? pre.externalOrderIds : []) addCount(preExtCounts, ext);
          const t = pkgTotalsPre.get(pkgId) ?? summarizeItems(pre.itemsSnapshot, `pre package ${pkgId}`, violations);
          addQty(preSkuQty, t.qtyBySku);
          addQty(preSigQty, t.sigQty);
          preTotalMin += pre.totalMin;
          preItemsMin += t.itemsMin;
          preCraft += t.craftFen;
          preYarn += t.yarnFen;
          preMaterial += t.materialFen;
          preShipShare += t.shipShareFen;
        }
        const post = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
        if (post) {
          for (const oid of Array.isArray(post.orderIds) ? post.orderIds : []) addCount(postOrderCounts, oid);
          for (const ext of Array.isArray(post.externalOrderIds) ? post.externalOrderIds : []) addCount(postExtCounts, ext);
          const t = pkgTotalsPost.get(pkgId) ?? summarizeItems(post.itemsSnapshot, `post package ${pkgId}`, violations);
          addQty(postSkuQty, t.qtyBySku);
          addQty(postSigQty, t.sigQty);
          postTotalMin += post.totalMin;
          postItemsMin += t.itemsMin;
          postCraft += t.craftFen;
          postYarn += t.yarnFen;
          postMaterial += t.materialFen;
          postShipShare += t.shipShareFen;
        }
      }

      const addedOrderIds: string[] = [];
      const removedOrderIds: string[] = [];
      for (const oid of new Set<string>([...preOrderCounts.keys(), ...postOrderCounts.keys()])) {
        const diff = (postOrderCounts.get(oid) ?? 0) - (preOrderCounts.get(oid) ?? 0);
        if (diff > 0) addedOrderIds.push(oid);
        else if (diff < 0) removedOrderIds.push(oid);
      }

      if (addedOrderIds.length === 0 && removedOrderIds.length === 0) {
        if (
          !sameNumberMap(preExtCounts, postExtCounts) ||
          !sameNumberMap(preSigQty, postSigQty) ||
          preTotalMin !== postTotalMin ||
          preCraft !== postCraft ||
          preYarn !== postYarn ||
          preMaterial !== postMaterial ||
          preShipShare !== postShipShare
        ) {
          violations.push(`Law3: package split/merge group (${[...groupIds].join(", ")}) lost or mutated SKU/time/amount totals without order membership change`);
        }
      } else {
        const netExpectedSkuDelta = new Map<string, number>();
        const expectedExtAdded = new Map<string, number>();
        const expectedExtRemoved = new Map<string, number>();
        let removedWithoutExtCount = 0;
        let validExplicitDeltas = true;

        for (const oid of addedOrderIds) {
          const preOrd = readPre<OrderDoc>(snap, COLLECTIONS.ORDERS, oid);
          const postOrd = readPost<OrderDoc>(snap, COLLECTIONS.ORDERS, oid);
          if (preOrd !== null || !postOrd) {
            violations.push(`Law3: package merge added non-new order ${oid}`);
            validExplicitDeltas = false;
            continue;
          }
          netExpectedSkuDelta.set(postOrd.skuCode, (netExpectedSkuDelta.get(postOrd.skuCode) ?? 0) + postOrd.qty);
          if (isNonEmptyStr(postOrd.externalOrderId)) {
            const cleanExt = postOrd.externalOrderId.trim();
            expectedExtAdded.set(cleanExt, (expectedExtAdded.get(cleanExt) ?? 0) + 1);
          }
        }

        for (const oid of removedOrderIds) {
          const postOrd = readPost<OrderDoc>(snap, COLLECTIONS.ORDERS, oid);
          if (!postOrd || !TERMINAL_ORDER_STATUSES.has(postOrd.status)) {
            violations.push(`Law3: package split/update dropped order ${oid} without child package or terminal order status`);
            validExplicitDeltas = false;
            continue;
          }
          netExpectedSkuDelta.set(postOrd.skuCode, (netExpectedSkuDelta.get(postOrd.skuCode) ?? 0) - postOrd.qty);
          if (isNonEmptyStr(postOrd.externalOrderId)) {
            const cleanExt = postOrd.externalOrderId.trim();
            expectedExtRemoved.set(cleanExt, (expectedExtRemoved.get(cleanExt) ?? 0) + 1);
          } else {
            const idxExts = collectObservedExternalIdsForOrder(snap, oid);
            if (idxExts.length > 0) {
              for (const ext of idxExts) expectedExtRemoved.set(ext, (expectedExtRemoved.get(ext) ?? 0) + 1);
            } else {
              removedWithoutExtCount++;
            }
          }
        }

        if (validExplicitDeltas) {
          for (const sku of new Set<string>([...preSkuQty.keys(), ...postSkuQty.keys(), ...netExpectedSkuDelta.keys()])) {
            const actualDelta = (postSkuQty.get(sku) ?? 0) - (preSkuQty.get(sku) ?? 0);
            const expectedDelta = netExpectedSkuDelta.get(sku) ?? 0;
            if (actualDelta !== expectedDelta) {
              violations.push(`Law3: package split/merge SKU ${sku} qty delta=${actualDelta} != expected=${expectedDelta}`);
            }
          }
          if (removedOrderIds.length === 0) {
            for (const [sig, preCount] of preSigQty) {
              if ((postSigQty.get(sig) ?? 0) < preCount) {
                violations.push(`Law3: package merge altered existing item snapshot signature (${sig.split("\0")[0]})`);
                break;
              }
            }
          } else if (addedOrderIds.length === 0) {
            for (const [sig, postCount] of postSigQty) {
              if (postCount > (preSigQty.get(sig) ?? 0)) {
                violations.push(`Law3: package detach altered surviving item snapshot signature (${sig.split("\0")[0]})`);
                break;
              }
            }
          }
          if (postTotalMin - preTotalMin !== postItemsMin - preItemsMin) {
            violations.push(`Law3: package split/merge totalMin delta=${postTotalMin - preTotalMin} != itemsSnapshot standardMin delta=${postItemsMin - preItemsMin}`);
          }
          let unexplainedRemovedExts = 0;
          for (const ext of new Set<string>([...preExtCounts.keys(), ...postExtCounts.keys(), ...expectedExtAdded.keys(), ...expectedExtRemoved.keys()])) {
            const diff = (postExtCounts.get(ext) ?? 0) - (preExtCounts.get(ext) ?? 0);
            const expAdd = expectedExtAdded.get(ext) ?? 0;
            const expRem = expectedExtRemoved.get(ext) ?? 0;
            const netExp = expAdd - expRem;
            if (diff > netExp) {
              violations.push(`Law3: package split/merge added unexplained externalOrderId ${ext} (delta=${diff}, expected=${netExp})`);
            } else if (diff < netExp) {
              const shortfall = netExp - diff;
              if (removedWithoutExtCount > 0 && expRem === 0 && expAdd === 0) {
                unexplainedRemovedExts += shortfall;
              } else {
                violations.push(`Law3: package split/merge dropped externalOrderId ${ext} (delta=${diff}, expected=${netExp})`);
              }
            }
          }
          if (unexplainedRemovedExts > removedWithoutExtCount) {
            violations.push(`Law3: package split/merge dropped ${unexplainedRemovedExts} externalOrderId(s) exceeding ${removedWithoutExtCount} detached order(s) without externalOrderId`);
          }
        }
      }
    }
  }

  if (postIndices) {
    for (const [idxId, raw] of postIndices) {
      if (raw === null) continue;
      const idx = raw as ExternalOrderIndexDoc;
      const kind = classifyExtIndex({ ...idx, _id: idxId as ExternalOrderIndexDoc["_id"] });
      if (kind === "ambiguous") {
        violations.push(`Law3: externalOrderIndex ${idxId} has ambiguous or conflicting purpose/ownership fields`);
        continue;
      }
      const pkg = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, idx.packageId);
      if (pkg === null) {
        violations.push(`Law3: externalOrderIndex ${idxId} references missing package ${idx.packageId}`);
        continue;
      }
      if (pkg === undefined) continue;
      if (!Array.isArray(pkg.orderIds) || pkg.orderIds.length === 0) {
        violations.push(`Law3: externalOrderIndex ${idxId} references package ${idx.packageId} with empty orderIds`);
        continue;
      }
      if (kind === "fulfillment" && !pkg.orderIds.includes(idx.orderId)) {
        violations.push(`Law3: fulfillment externalOrderIndex ${idxId} orderId ${idx.orderId} is missing from package ${idx.packageId}`);
      }
    }
  }
}

function checkLaw4PackageShipmentPair(snap: TxMutationSnapshot, violations: string[]): void {
  const postShips = snap.postDocs.get(COLLECTIONS.SHIPMENTS);
  const postPkgs = snap.postDocs.get(COLLECTIONS.ORDER_PACKAGES);
  const touchedPkgIds = new Set<string>();

  if (postPkgs) {
    for (const id of postPkgs.keys()) touchedPkgIds.add(id);
  }
  if (postShips) {
    for (const [shipId, raw] of postShips) {
      if (raw === null) {
        if (shipId.startsWith("ship_")) touchedPkgIds.add(shipId.slice(5));
        continue;
      }
      const ship = raw as ShipmentDoc;
      if (!isSafeId(ship.packageId)) {
        violations.push(`Law4: shipment ${shipId} has missing or unsafe packageId`);
        continue;
      }
      const expectedShipId = shipmentId(ship.packageId);
      if (shipId !== expectedShipId) {
        violations.push(`Law4: non-canonical ShipmentId ${shipId} for package ${ship.packageId} (expected ${expectedShipId})`);
      }
      const pkg = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, ship.packageId);
      if (!pkg) {
        violations.push(`Law4: orphan shipment ${shipId} references missing package ${ship.packageId}`);
      }
      touchedPkgIds.add(ship.packageId);
    }
  }

  for (const pkgId of touchedPkgIds) {
    const pkg = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
    if (!pkg) continue;
    const expectedShipId = shipmentId(pkgId);
    const ship = readPost<ShipmentDoc>(snap, COLLECTIONS.SHIPMENTS, expectedShipId);
    if (ship === undefined) {
      const pre = readPre<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
      if (pre && POST_PICKUP_PACKAGE_STATUSES.has(pre.status) && POST_PICKUP_PACKAGE_STATUSES.has(pkg.status)) continue;
    }
    if (ship && ship._id !== expectedShipId) {
      violations.push(`Law4: non-canonical ShipmentId ${ship._id} for package ${pkgId} (expected ${expectedShipId})`);
    }
    for (const v of checkPackageShipmentInvariant(pkg, ship ?? null)) {
      violations.push(`Law4: ${v}`);
    }
  }
}

function checkLaw5OffersAndBagStickers(snap: TxMutationSnapshot, violations: string[]): void {
  const postOffers = snap.postDocs.get(COLLECTIONS.DISPATCH_OFFERS);
  const preOffers = snap.preDocs.get(COLLECTIONS.DISPATCH_OFFERS);
  const postPkgs = snap.postDocs.get(COLLECTIONS.ORDER_PACKAGES);
  const postStickers = snap.postDocs.get(COLLECTIONS.BAG_STICKERS);

  if (postOffers) {
    const touchedOfferPkgIds = new Set<string>();
    for (const [offerId, raw] of postOffers) {
      if (raw === null) continue;
      const offer = raw as DispatchOfferDoc;
      if (!isSafeId(offer.packageId) || !Number.isSafeInteger(offer.attemptNo) || offer.attemptNo < 1) {
        violations.push(`Law5: dispatch offer ${offerId} has invalid packageId or attemptNo`);
        continue;
      }
      const expectedOfferId = dispatchOfferId(offer.packageId, offer.attemptNo);
      if (offerId !== expectedOfferId) {
        violations.push(`Law5: non-canonical DispatchOfferId ${offerId} for (${offer.packageId}, ${offer.attemptNo}) (expected ${expectedOfferId})`);
      }
      touchedOfferPkgIds.add(offer.packageId);
      const pkg = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, offer.packageId);
      if (offer.status === "pending") {
        if (!pkg) {
          violations.push(`Law5: pending dispatch offer ${offerId} references missing package ${offer.packageId}`);
        } else if (
          pkg.status !== "offered" ||
          pkg.assignedWeaverId !== offer.weaverId ||
          pkg.attemptCount !== offer.attemptNo
        ) {
          violations.push(
            `Law5: pending dispatch offer ${offerId} disagrees with package ${pkg._id} (status=${pkg.status}, weaver=${String(pkg.assignedWeaverId)}, attempt=${pkg.attemptCount})`,
          );
        }
      } else if (offer.status === "accepted") {
        if (!pkg) {
          violations.push(`Law5: accepted dispatch offer ${offerId} references missing package ${offer.packageId}`);
        } else if (ACCEPTED_OFFER_FORBIDDEN_PKG_STATUSES.has(pkg.status) || pkg.assignedWeaverId !== offer.weaverId) {
          violations.push(
            `Law5: accepted dispatch offer ${offerId} disagrees with package ${pkg._id} (status=${pkg.status}, assignedWeaver=${String(pkg.assignedWeaverId)}, offerWeaver=${String(offer.weaverId)})`,
          );
        }
      }
    }

    const pendingByPkg = new Map<string, string[]>();
    const acceptedByPkg = new Map<string, string[]>();
    for (const offerId of new Set<string>([...(preOffers?.keys() ?? []), ...postOffers.keys()])) {
      const offer = readPost<DispatchOfferDoc>(snap, COLLECTIONS.DISPATCH_OFFERS, offerId);
      if (!offer || !touchedOfferPkgIds.has(offer.packageId)) continue;
      if (offer.status === "pending") {
        (pendingByPkg.get(offer.packageId) ?? pendingByPkg.set(offer.packageId, []).get(offer.packageId)!).push(offerId);
      } else if (offer.status === "accepted") {
        (acceptedByPkg.get(offer.packageId) ?? acceptedByPkg.set(offer.packageId, []).get(offer.packageId)!).push(offerId);
      }
    }
    for (const pkgId of touchedOfferPkgIds) {
      const pend = pendingByPkg.get(pkgId) ?? [];
      const acc = acceptedByPkg.get(pkgId) ?? [];
      if (pend.length > 1) violations.push(`Law5: package ${pkgId} has multiple pending dispatch offers (${pend.join(", ")})`);
      if (acc.length > 1) violations.push(`Law5: package ${pkgId} has multiple accepted dispatch offers (${acc.join(", ")})`);
      if (pend.length > 0 && acc.length > 0) {
        violations.push(`Law5: package ${pkgId} has simultaneous pending and accepted dispatch offers (${[...pend, ...acc].join(", ")})`);
      }
    }
  }

  if (postPkgs) {
    for (const [pkgId, raw] of postPkgs) {
      if (raw === null) continue;
      const pkg = raw as OrderPackageDoc;
      const pre = readPre<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, pkgId);
      if (pre && pre.status === "offered" && (pkg.status !== "offered" || pkg.attemptCount !== pre.attemptCount || pkg.assignedWeaverId !== pre.assignedWeaverId)) {
        const oldOfferId = dispatchOfferId(pkg._id, pre.attemptCount);
        const oldOffer = readPost<DispatchOfferDoc>(snap, COLLECTIONS.DISPATCH_OFFERS, oldOfferId);
        if (oldOffer && oldOffer.status === "pending") {
          violations.push(`Law5: package ${pkgId} left offered state (attempt=${pre.attemptCount}) while offer ${oldOfferId} remains pending`);
        }
      }
      if (pkg.status === "offered" && (!pre || pre.status !== "offered" || pre.attemptCount !== pkg.attemptCount || pre.assignedWeaverId !== pkg.assignedWeaverId)) {
        const expectedOfferId = dispatchOfferId(pkg._id, pkg.attemptCount);
        const offer = readPost<DispatchOfferDoc>(snap, COLLECTIONS.DISPATCH_OFFERS, expectedOfferId);
        if (offer !== undefined && (!offer || offer.status !== "pending" || offer.weaverId !== pkg.assignedWeaverId || offer.attemptNo !== pkg.attemptCount)) {
          violations.push(`Law5: offered package ${pkgId} lacks matching pending dispatch offer ${expectedOfferId}`);
        }
      }
      if (pre?.bagQrCode && pre.bagQrCode !== pkg.bagQrCode && isSafeId(pre.bagQrCode)) {
        const oldStkId = bagStickerId(pre.bagQrCode);
        const oldStk = readPost<BagStickerDoc>(snap, COLLECTIONS.BAG_STICKERS, oldStkId);
        if (oldStk && oldStk.status === "bound" && oldStk.boundPackageId === pkg._id) {
          violations.push(`Law5: package ${pkgId} cleared/replaced bagQrCode ${pre.bagQrCode} while sticker ${oldStkId} remains bound`);
        }
      }
      if (pkg.bagQrCode && !INACTIVE_PACKAGE_STATUSES.has(pkg.status) && (!pre || pre.bagQrCode !== pkg.bagQrCode)) {
        if (!isSafeId(pkg.bagQrCode)) {
          violations.push(`Law5: package ${pkgId} has unsafe bagQrCode ${String(pkg.bagQrCode)}`);
          continue;
        }
        const stkId = bagStickerId(pkg.bagQrCode);
        const stk = readPost<BagStickerDoc>(snap, COLLECTIONS.BAG_STICKERS, stkId);
        if (stk !== undefined && (!stk || stk.status !== "bound" || stk.boundPackageId !== pkg._id || stk.code !== pkg.bagQrCode)) {
          violations.push(`Law5: package ${pkgId} bagQrCode ${pkg.bagQrCode} lacks matching bound bag sticker ${stkId}`);
        }
      }
    }
  }

  if (postStickers) {
    for (const [stkId, raw] of postStickers) {
      if (raw === null) continue;
      const stk = raw as BagStickerDoc;
      if (!isSafeId(stk.code)) {
        violations.push(`Law5: bag sticker ${stkId} has missing or unsafe code`);
        continue;
      }
      const expectedStkId = bagStickerId(stk.code);
      if (stkId !== expectedStkId) {
        violations.push(`Law5: non-canonical BagStickerId ${stkId} for code ${stk.code} (expected ${expectedStkId})`);
      }
      const preStk = readPre<BagStickerDoc>(snap, COLLECTIONS.BAG_STICKERS, stkId);
      if (stk.status !== "bound") {
        if (preStk?.status === "bound" && preStk.boundPackageId) {
          const pkg = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, preStk.boundPackageId);
          if (pkg && !INACTIVE_PACKAGE_STATUSES.has(pkg.status) && pkg.bagQrCode === stk.code) {
            violations.push(`Law5: bag sticker ${stkId} left bound status (${stk.status}) while active package ${pkg._id} still holds bagQrCode ${stk.code}`);
          }
        }
        continue;
      }
      if (!isSafeId(stk.boundPackageId)) {
        violations.push(`Law5: bound bag sticker ${stkId} missing or unsafe boundPackageId`);
        continue;
      }
      const pkg = readPost<OrderPackageDoc>(snap, COLLECTIONS.ORDER_PACKAGES, stk.boundPackageId);
      if (!pkg) {
        violations.push(`Law5: bound bag sticker ${stkId} references missing package ${stk.boundPackageId}`);
        continue;
      }
      if (pkg.bagQrCode !== stk.code) {
        violations.push(`Law5: bound bag sticker ${stkId} (code=${stk.code}) disagrees with package ${pkg._id} bagQrCode=${String(pkg.bagQrCode)}`);
      }
    }
  }
}

export function checkTxCommitInvariants(snap: TxMutationSnapshot): string[] {
  const violations: string[] = [];
  checkLaw1LedgerAndBalances(snap, violations);
  checkLaw2StockAndTerminalOrders(snap, violations);
  checkLaw3PackageConservationAndIndices(snap, violations);
  checkLaw4PackageShipmentPair(snap, violations);
  checkLaw5OffersAndBagStickers(snap, violations);
  return violations;
}

export function assertTxCommitInvariants(snap: TxMutationSnapshot): void {
  const violations = checkTxCommitInvariants(snap);
  if (violations.length > 0) {
    throw new AppError(
      ERROR_CODES.INVARIANT_CAGE_TRIPPED,
      `Transaction commit invariant cage tripped (${violations.length}): ${violations.join(" ; ")}`,
      { violations },
    );
  }
}

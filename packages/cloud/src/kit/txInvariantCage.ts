import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  POST_PICKUP_PACKAGE_STATUSES,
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

const C = COLLECTIONS;
const VALID_LEDGER_ACCOUNT_CODES: ReadonlySet<string> = new Set(Object.values(LEDGER_ACCOUNT_CODES));
const ZERO_LIAB: LiabilityTotals = { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
const LEDGER_LIAB_MAP: Readonly<Record<string, readonly [keyof LiabilityTotals, boolean]>> = {
  [LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL]: ["yarn", true],
  [LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE]: ["payable", true],
  [LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT]: ["deposit", true],
  [LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN]: ["prepaidYarn", false],
};
const ACCOUNT_BAL_FIELDS = [
  ["yarnPoolBalanceFen", "yarn", false, false],
  ["payableBalanceFen", "payable", true, false],
  ["depositFen", "deposit", true, false],
  ["prepaidYarnBalanceFen", "prepaidYarn", true, true],
] as const;
const METRIC_KEYS = ["craftFen", "yarnFen", "materialFen", "shipShareFen"] as const;
const emptyMetrics = () => ({ itemsMin: 0, craftFen: 0, yarnFen: 0, materialFen: 0, shipShareFen: 0 });
const AMBIG = "ambiguous", FULFILL = "fulfillment", RESALE = "resale_dedup";
const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderDoc["status"]> = new Set(["closed", "refunded", "fulfilled"]);
const INACTIVE_PACKAGE_STATUSES: ReadonlySet<OrderPackageStatus> = new Set(["cancelled_full", "cancelled_made", "returned", "quality_refunded", "lost_compensated"]);
const ACCEPTED_OFFER_FORBIDDEN_PKG_STATUSES: ReadonlySet<OrderPackageStatus> = new Set(["confirming", "waiting_dispatch", "offered", "cancelled_full"]);

function readFrom<T extends BaseDoc>(docs: TxMutationSnapshot["preDocs"], col: CollectionName, id: string): T | null | undefined {
  const bucket = docs.get(col);
  return bucket?.has(id) ? (bucket.get(id) ?? null) as T | null : undefined;
}
const readPre = <T extends BaseDoc>(snap: TxMutationSnapshot, col: CollectionName, id: string) => readFrom<T>(snap.preDocs, col, id);
const readPost = <T extends BaseDoc>(snap: TxMutationSnapshot, col: CollectionName, id: string) => {
  const post = readFrom<T>(snap.postDocs, col, id);
  return post !== undefined ? post : readPre<T>(snap, col, id);
};

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isNonNegSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const isPosSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const isSafeId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id === id.trim() && !/[/\\]|^\.\.?$|^(__proto__|constructor|prototype)$/.test(id);
const stripDouyinPrefix = (id: string): string => (id.startsWith("douyin_online:") ? id.slice(14) : id);
const lawReporter = (violations: string[], law: number) => (msg: string): void => { violations.push(`Law${law}: ${msg}`); };
const scoped = (report: (m: string) => void, lbl: string, id: string) => (msg: string): void => { report(`${lbl} ${id} ${msg}`); };
const checkCanonicalId = (report: (m: string) => void, label: string, actual: string, expected: string, owner: string): void => {
  if (actual !== expected) report(`non-canonical ${label} ${actual} for ${owner} (expected ${expected})`);
};
const isBoundTo = (stk: BagStickerDoc | null | undefined, pkg: OrderPackageDoc) =>
  stk?.status === "bound" && stk.boundPackageId === pkg._id;
const fmtLiab = (t: LiabilityTotals): string => `yarn=${t.yarn}, payable=${t.payable}, deposit=${t.deposit}, prepaidYarn=${t.prepaidYarn}`;
const balOf = (acc: WeaverAccountDoc, dk: (typeof ACCOUNT_BAL_FIELDS)[number][0], isOpt: boolean) =>
  (isOpt ? ((acc[dk] as number | undefined) ?? 0) : (acc[dk] as number));
const unionKeys = (...maps: ReadonlyArray<{ keys(): IterableIterator<string> } | undefined>): Set<string> => {
  const out = new Set<string>();
  for (const m of maps) if (m) for (const k of m.keys()) out.add(k);
  return out;
};
const pushToList = (map: Map<string, string[]>, key: string, val: string): void => {
  const list = map.get(key);
  if (list) list.push(val); else map.set(key, [val]);
};
const addCount = (map: Map<string, number>, key: string, delta = 1): void => { map.set(key, (map.get(key) ?? 0) + delta); };
const mergeCounts = (dst: Map<string, number>, src: ReadonlyMap<string, number>): void => { for (const [k, v] of src) addCount(dst, k, v); };
const addTotals = (map: Map<string, LiabilityTotals>, key: string): LiabilityTotals => {
  let rec = map.get(key);
  if (!rec) map.set(key, (rec = { ...ZERO_LIAB }));
  return rec;
};

function checkUniqueStrings(arr: unknown, pkgId: string, field: string, report: (m: string) => void, onItem?: (v: string) => void): void {
  if (!Array.isArray(arr)) { report(`package ${pkgId} ${field}s must be an array`); return; }
  const seen = new Set<string>();
  for (const val of arr) {
    if (!isNonEmptyStr(val)) report(`package ${pkgId} contains empty ${field}`);
    else if (seen.has(val)) report(`package ${pkgId} contains duplicate ${field} ${val}`);
    else seen.add(val);
    onItem?.(val);
  }
}

function summarizeItems(items: unknown, label: string, report: (msg: string) => void): PackageTotals {
  const tot: PackageTotals = { valid: true, qtyBySku: new Map(), sigQty: new Map(), totalQty: 0, ...emptyMetrics() };
  const bad = (msg: string) => { report(`${label} itemsSnapshot ${msg}`); tot.valid = false; };
  if (!Array.isArray(items)) { bad("must be an array"); return tot; }
  for (const raw of items) {
    if (!isRecord(raw)) { bad("contains non-object item"); continue; }
    const it = raw as unknown as PackageItemSnapshot;
    const qty = it.qty;
    if (!isPosSafeInt(qty)) { bad(`has invalid qty=${String(qty)} for sku=${String(it.skuCode)}`); continue; }
    if (!isNonEmptyStr(it.skuCode)) { bad("item missing skuCode"); continue; }
    const stdMin = it.standardMin;
    const cFen = it.craftFeeFen as number;
    const bonusFen = (it.customSpec?.customCraftBonusFen as number | undefined) ?? 0;
    const yFen = it.yarnPoolAccrualFen as number;
    const mFen = it.materialCostFen as number;
    const sFen = it.weaverShipShareFen as number;
    if (![stdMin, cFen, bonusFen, yFen, mFen, sFen].every(isNonNegSafeInt)) { bad(`item ${it.skuCode} has invalid standardMin/Fen values`); continue; }
    addCount(tot.sigQty, `${it.skuCode}\0${stdMin}\0${cFen}\0${bonusFen}\0${yFen}\0${mFen}\0${sFen}`, qty);
    addCount(tot.qtyBySku, it.skuCode, qty);
    tot.totalQty += qty;
    tot.itemsMin += stdMin * qty;
    tot.craftFen += (cFen + bonusFen) * qty;
    tot.yarnFen += yFen * qty;
    tot.materialFen += mFen * qty;
    tot.shipShareFen += sFen * qty;
  }
  return tot;
}

function sameNumberMap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

function sameStringSet(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const sa = new Set(a ?? []), sb = new Set(b ?? []);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

const samePkgMetrics = (
  aMin: number,
  aTot: Pick<PackageTotals, (typeof METRIC_KEYS)[number]>,
  bMin: number,
  bTot: Pick<PackageTotals, (typeof METRIC_KEYS)[number]>,
) => aMin === bMin && METRIC_KEYS.every((k) => aTot[k] === bTot[k]);

function classifyExtIndex(doc: ExternalOrderIndexDoc): "fulfillment" | "resale_dedup" | "ambiguous" {
  if (!stripDouyinPrefix(doc._id).trim() || !isNonEmptyStr(doc.orderId) || !isNonEmptyStr(doc.packageId)) return AMBIG;
  if (doc.returnStationResale !== undefined && typeof doc.returnStationResale !== "boolean") return AMBIG;
  const hasRef = isNonEmptyStr(doc.resaleRefundId);
  const hasExpSku = doc.resaleExpectedSkuCode !== undefined, hasExpQty = doc.resaleExpectedQty !== undefined, hasAnyExp = hasExpSku || hasExpQty;
  const hasSupOrd = doc.supersededOrderId !== undefined;
  const validSupOrd = !hasSupOrd || isNonEmptyStr(doc.supersededOrderId);
  const validExpSnapshot = !hasAnyExp || (isNonEmptyStr(doc.resaleExpectedSkuCode) && isPosSafeInt(doc.resaleExpectedQty));
  const p = doc.indexPurpose;
  if (p === FULFILL) return doc.returnStationResale === true || hasRef || hasAnyExp || hasSupOrd ? AMBIG : FULFILL;
  if (p === RESALE) return doc.returnStationResale === false || !hasRef || !validExpSnapshot || !validSupOrd ? AMBIG : RESALE;
  if (p !== undefined) return AMBIG;
  if (doc.returnStationResale === true) return hasRef && validExpSnapshot && validSupOrd ? RESALE : AMBIG;
  return hasRef || hasAnyExp || hasSupOrd ? AMBIG : FULFILL;
}

function checkLaw1LedgerAndBalances(snap: TxMutationSnapshot, violations: string[]): void {
  const f1 = lawReporter(violations, 1);
  const postLedgers = snap.postDocs.get(C.LEDGER_ENTRIES);
  const postAccounts = snap.postDocs.get(C.WEAVER_ACCOUNTS);
  const postBatches = snap.postDocs.get(C.SETTLEMENT_BATCHES);
  const postPkgs = snap.postDocs.get(C.ORDER_PACKAGES);

  const ledgerDeltas = new Map<string, LiabilityTotals>();
  if (postLedgers) {
    for (const [id, raw] of postLedgers) {
      const le = scoped(f1, "ledger entry", id);
      if (raw === null) { le("cannot be deleted"); continue; }
      const pre = readPre<LedgerEntryDoc>(snap, C.LEDGER_ENTRIES, id);
      if (pre !== null && pre !== undefined) { f1(`append-only ledger entry ${id} cannot be overwritten`); continue; }
      const entry = raw as LedgerEntryDoc;
      if (!Array.isArray(entry.lines) || entry.lines.length < 2) { le("requires at least 2 lines"); continue; }
      let totalDebit = 0, totalCredit = 0, lineInvalid = false;
      const badLine = (msg: string) => { le(msg); lineInvalid = true; };
      for (const rawLine of entry.lines) {
        if (!isRecord(rawLine)) { badLine("contains invalid non-object line"); continue; }
        const line = rawLine as unknown as LedgerEntryDoc["lines"][number];
        const code = line.accountCode;
        if (!VALID_LEDGER_ACCOUNT_CODES.has(code)) { badLine(`has invalid accountCode ${String(code)}`); continue; }
        const d = line.debitFen as number, c = line.creditFen as number;
        if (!isNonNegSafeInt(d) || !isNonNegSafeInt(c)) { badLine(`has invalid Fen amounts on ${code}`); continue; }
        if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
          badLine(`line ${code} must have exactly one positive side (debit=${d}, credit=${c})`);
          continue;
        }
        totalDebit += d;
        totalCredit += c;
        const spec = Object.hasOwn(LEDGER_LIAB_MAP, code) ? LEDGER_LIAB_MAP[code] : undefined;
        const cleanSub = typeof line.subAccountId === "string" ? line.subAccountId.trim() : "";
        if (spec && !cleanSub) { le(`line ${code} requires non-empty subAccountId`); continue; }
        if (!spec || !cleanSub) continue;
        addTotals(ledgerDeltas, cleanSub)[spec[0]] += spec[1] ? c - d : d - c;
      }
      if (!lineInvalid && (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit) || totalDebit !== totalCredit || totalDebit <= 0)) {
        le(`unbalanced (debit=${totalDebit}, credit=${totalCredit})`);
      }
    }
  }

  const accountDeltas = new Map<string, LiabilityTotals>();
  if (postAccounts) {
    for (const [id, raw] of postAccounts) {
      const wa = scoped(f1, "weaver account", id);
      const pre = readPre<WeaverAccountDoc>(snap, C.WEAVER_ACCOUNTS, id);
      if (raw === null) {
        if (pre === undefined) wa("deletion missing pre-image");
        else if (pre && ACCOUNT_BAL_FIELDS.some(([dk, , , isOpt]) => balOf(pre, dk, isOpt) !== 0)) {
          f1(`cannot delete weaver account ${id} with non-zero balance`);
        }
        continue;
      }
      const acc = raw as WeaverAccountDoc;
      if (!isNonEmptyStr(acc.userId)) { wa("requires non-empty userId"); continue; }
      checkCanonicalId(f1, "weaver account id", id, weaverAccountId(acc.userId), `userId ${acc.userId}`);
      for (const [dk, , nonNeg, isOpt] of ACCOUNT_BAL_FIELDS) {
        const val = balOf(acc, dk, isOpt);
        if ((!isOpt || acc[dk] !== undefined) && !(nonNeg ? isNonNegSafeInt(val) : Number.isSafeInteger(val))) wa(`invalid ${dk}=${String(acc[dk])}`);
      }
      if (pre === undefined) { wa("missing pre-image for incremental balance verification"); continue; }
      const rec = addTotals(accountDeltas, acc.userId);
      for (const [dk, tk, , isOpt] of ACCOUNT_BAL_FIELDS) {
        rec[tk] += balOf(acc, dk, isOpt) - ((pre?.[dk] as number | undefined) ?? 0);
      }
    }
  }

  for (const userId of unionKeys(ledgerDeltas, accountDeltas)) {
    const l = ledgerDeltas.get(userId) ?? ZERO_LIAB, a = accountDeltas.get(userId) ?? ZERO_LIAB;
    if (l.yarn !== a.yarn || l.payable !== a.payable || l.deposit !== a.deposit || l.prepaidYarn !== a.prepaidYarn) {
      f1(`weaver ${userId} balance delta (${fmtLiab(a)}) != ledger delta (${fmtLiab(l)})`);
    }
  }

  const activeBatches = new Map<string, { status: SettlementBatchDoc["status"]; pkgs: Set<string> }>();
  if (postBatches) {
    for (const [batchId, raw] of postBatches) {
      const sb = scoped(f1, "settlement batch", batchId);
      if (raw === null) { sb("cannot be deleted"); continue; }
      const batch = raw as SettlementBatchDoc;
      if (batch.status === "voided") continue;
      if (!Array.isArray(batch.items)) { sb("items must be an array"); continue; }
      const seenPkgs = new Set<string>();
      let itemsSum = 0, itemsValid = true;
      for (const rawItem of batch.items) {
        if (!isRecord(rawItem)) { sb("contains invalid non-object item"); itemsValid = false; continue; }
        const item = rawItem as unknown as SettlementBatchDoc["items"][number];
        if (!isNonNegSafeInt(item.amountFen)) { sb(`item has invalid amountFen=${String(item.amountFen)}`); itemsValid = false; }
        else itemsSum += item.amountFen as number;
        if (item.status === "failed") continue;
        if (!Array.isArray(item.packageIds)) { sb("item packageIds must be an array"); continue; }
        for (const pkgId of item.packageIds) {
          if (seenPkgs.has(pkgId)) sb(`contains duplicate packageId ${pkgId}`); else seenPkgs.add(pkgId);
        }
      }
      if (itemsValid && (!isNonNegSafeInt(batch.totalAmountFen) || (batch.totalAmountFen as number) !== itemsSum)) {
        sb(`totalAmountFen=${String(batch.totalAmountFen)} != sum(items.amountFen)=${itemsSum}`);
      }
      activeBatches.set(batchId, { status: batch.status, pkgs: seenPkgs });
    }
  }

  if (postPkgs) {
    for (const [pkgId, pkgRaw] of postPkgs) {
      const batchId = pkgRaw ? (pkgRaw as OrderPackageDoc).settledBatchId : undefined;
      if (!batchId) continue;
      const active = activeBatches.get(batchId);
      let hasPkg: boolean;
      if (active) {
        hasPkg = active.pkgs.has(pkgId);
      } else {
        const batch = readPost<SettlementBatchDoc>(snap, C.SETTLEMENT_BATCHES, batchId);
        if (batch === undefined) continue;
        if (batch === null || batch.status === "voided") {
          f1(`package ${pkgId} settledBatchId=${batchId} references missing or voided settlement batch`);
          continue;
        }
        hasPkg = Array.isArray(batch.items)
          && batch.items.some((it) => isRecord(it) && it.status !== "failed" && Array.isArray(it.packageIds) && (it.packageIds as readonly string[]).includes(pkgId));
      }
      if (!hasPkg) f1(`package ${pkgId} references settlement batch ${batchId} but is missing from batch items`);
    }
    for (const [batchId, meta] of activeBatches) {
      if (meta.status !== "paid") continue;
      for (const pkgId of meta.pkgs) {
        const pkgRaw = postPkgs.get(pkgId);
        if (pkgRaw && (pkgRaw as OrderPackageDoc).settledBatchId !== batchId) {
          f1(`package ${pkgId} settledBatchId=${String((pkgRaw as OrderPackageDoc).settledBatchId)} mismatches paid batch ${batchId}`);
        }
      }
    }
  }
}

function checkLaw2StockAndTerminalOrders(snap: TxMutationSnapshot, violations: string[]): void {
  const f2 = lawReporter(violations, 2);
  const postStocks = snap.postDocs.get(C.WEAVER_STOCK);
  const postOrders = snap.postDocs.get(C.ORDERS);

  if (postStocks) {
    for (const [stockId, raw] of postStocks) {
      const st = scoped(f2, "stock", stockId);
      if (raw === null) {
        const pre = readPre<WeaverStockDoc>(snap, C.WEAVER_STOCK, stockId);
        if (pre === undefined || (pre && (pre.availableQty > 0 || pre.reservedQty > 0 || pre.reservations.length > 0))) {
          f2(`cannot delete stock ${stockId} with active qty/reservations or missing pre-image`);
        }
        continue;
      }
      const stock = raw as WeaverStockDoc;
      for (const k of ["availableQty", "reservedQty"] as const) {
        if (!isNonNegSafeInt(stock[k])) st(`invalid ${k}=${String(stock[k])}`);
      }
      if (!Array.isArray(stock.reservations)) { st("invalid reservations"); continue; }
      const seenOrders = new Set<string>();
      let reservedSum = 0;
      for (const rawRes of stock.reservations) {
        if (!isRecord(rawRes)) { st("contains invalid non-object reservation"); continue; }
        const r = rawRes as unknown as WeaverStockDoc["reservations"][number];
        if (!isNonEmptyStr(r.orderId)) { st("reservation missing orderId"); continue; }
        if (seenOrders.has(r.orderId)) st(`holds duplicate reservation for order ${r.orderId}`); else seenOrders.add(r.orderId);
        if (!isPosSafeInt(r.qty)) st(`reservation for order ${r.orderId} invalid qty=${String(r.qty)}`); else reservedSum += r.qty;
        const ord = readPost<OrderDoc>(snap, C.ORDERS, r.orderId);
        if (ord && TERMINAL_ORDER_STATUSES.has(ord.status)) st(`holds leaked reservation for terminal order ${r.orderId} (${ord.status})`);
        else if (ord && typeof r.qty === "number" && r.qty > ord.qty) st(`reservation for order ${r.orderId} qty=${r.qty} exceeds order qty=${ord.qty}`);
      }
      if (stock.reservedQty !== reservedSum) st(`reservedQty=${stock.reservedQty} != sum(reservations.qty)=${reservedSum}`);
      const activeItems = Array.isArray(stock.items) ? stock.items.filter((it) => isRecord(it) && !it.clearedAt).length : 0;
      if (isNonNegSafeInt(stock.availableQty) && isNonNegSafeInt(stock.reservedQty) && stock.availableQty + stock.reservedQty !== activeItems) {
        st(`availableQty(${stock.availableQty}) + reservedQty(${stock.reservedQty}) != active items(${activeItems})`);
      }
    }
  }

  if (postOrders) {
    const observedStockIds = unionKeys(snap.preDocs.get(C.WEAVER_STOCK), postStocks);
    for (const [ordId, raw] of postOrders) {
      if (raw === null || !TERMINAL_ORDER_STATUSES.has((raw as OrderDoc).status)) continue;
      for (const stockId of observedStockIds) {
        const stock = readPost<WeaverStockDoc>(snap, C.WEAVER_STOCK, stockId);
        if (stock && Array.isArray(stock.reservations) && stock.reservations.some((r) => isRecord(r) && r.orderId === ordId)) {
          f2(`terminal order ${ordId} (${(raw as OrderDoc).status}) still has leaked reservation in stock ${stockId}`);
        }
      }
    }
  }
}

function collectObservedExternalIdsForOrder(snap: TxMutationSnapshot, orderId: string): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const bucket of [snap.postDocs.get(C.EXTERNAL_ORDER_INDEX), snap.preDocs.get(C.EXTERNAL_ORDER_INDEX)]) {
    if (!bucket) continue;
    for (const [idxId, raw] of bucket) {
      if (raw === null || (raw as ExternalOrderIndexDoc).orderId !== orderId) continue;
      const ext = stripDouyinPrefix(idxId);
      if (ext && !seen.has(ext)) { seen.add(ext); out.push(ext); }
    }
  }
  return out;
}

const makeGroupSide = () => ({ orderCounts: new Map<string, number>(), extCounts: new Map<string, number>(), skuQty: new Map<string, number>(), sigQty: new Map<string, number>(), totalMin: 0, ...emptyMetrics() });
function addPkgToSide(side: ReturnType<typeof makeGroupSide>, pkg: OrderPackageDoc, cached: PackageTotals | undefined, label: string, report: (m: string) => void): void {
  for (const oid of Array.isArray(pkg.orderIds) ? pkg.orderIds : []) addCount(side.orderCounts, oid);
  for (const ext of Array.isArray(pkg.externalOrderIds) ? pkg.externalOrderIds : []) addCount(side.extCounts, ext);
  const t = cached ?? summarizeItems(pkg.itemsSnapshot, label, report);
  mergeCounts(side.skuQty, t.qtyBySku);
  mergeCounts(side.sigQty, t.sigQty);
  side.totalMin += pkg.totalMin;
  side.itemsMin += t.itemsMin;
  for (const k of METRIC_KEYS) side[k] += t[k];
}

function checkLaw3PackageConservationAndIndices(snap: TxMutationSnapshot, violations: string[]): void {
  const f3 = lawReporter(violations, 3);
  const postPkgs = snap.postDocs.get(C.ORDER_PACKAGES);
  const postIndices = snap.postDocs.get(C.EXTERNAL_ORDER_INDEX);

  if (postPkgs) {
    const activePkgsByOrderId = new Map<string, string[]>();
    const changedPrePkgIds = new Set<string>();
    const removedOrderIdsFromPre = new Set<string>();
    const pkgTotalsPre = new Map<string, PackageTotals>();
    const pkgTotalsPost = new Map<string, PackageTotals>();

    for (const [pkgId, raw] of postPkgs) {
      const pre = readPre<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId);
      if (raw === null) {
        if (pre && Array.isArray(pre.orderIds) && pre.orderIds.length > 0) {
          changedPrePkgIds.add(pkgId);
          for (const oid of pre.orderIds) removedOrderIdsFromPre.add(oid);
        }
        continue;
      }
      const pkg = raw as OrderPackageDoc;
      if (!Array.isArray(pkg.orderIds)) { f3(`package ${pkgId} orderIds must be an array`); continue; }
      const prevAlreadyEmpty = Boolean(pre && (!Array.isArray(pre.orderIds) || pre.orderIds.length === 0));
      if (prevAlreadyEmpty && pkg.status === "manual_hold" && pkg.orderIds.length === 0) continue;
      checkUniqueStrings(pkg.orderIds, pkgId, "orderId", f3, (oid) => {
        if (!INACTIVE_PACKAGE_STATUSES.has(pkg.status)) pushToList(activePkgsByOrderId, oid, pkgId);
      });
      checkUniqueStrings(pkg.externalOrderIds, pkgId, "externalOrderId", f3);
      for (const v of checkOrderPackageDisjointAftersaleSets(pkg)) f3(v);
      const postTot = summarizeItems(pkg.itemsSnapshot, `post package ${pkgId}`, f3);
      pkgTotalsPost.set(pkgId, postTot);
      if (!pre) continue;
      const preTot = summarizeItems(pre.itemsSnapshot, `pre package ${pkgId}`, f3);
      pkgTotalsPre.set(pkgId, preTot);
      const changed = !sameStringSet(pre.orderIds, pkg.orderIds) || !sameStringSet(pre.externalOrderIds, pkg.externalOrderIds)
        || !sameNumberMap(preTot.sigQty, postTot.sigQty) || !samePkgMetrics(pre.totalMin, preTot, pkg.totalMin, postTot);
      if (changed) {
        changedPrePkgIds.add(pkgId);
        const postSet = new Set(pkg.orderIds);
        for (const oid of Array.isArray(pre.orderIds) ? pre.orderIds : []) if (!postSet.has(oid)) removedOrderIdsFromPre.add(oid);
      }
    }

    for (const [oid, ids] of activePkgsByOrderId) {
      if (ids.length > 1) f3(`order ${oid} appears in multiple active packages (${ids.join(", ")})`);
    }

    if (changedPrePkgIds.size > 0) {
      const groupIds = new Set<string>(changedPrePkgIds);
      for (const [pkgId, raw] of postPkgs) {
        if (raw === null || groupIds.has(pkgId) || readPre<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId)) continue;
        const pkg = raw as OrderPackageDoc;
        if (Array.isArray(pkg.orderIds) && pkg.orderIds.some((oid) => removedOrderIdsFromPre.has(oid))) groupIds.add(pkgId);
      }

      const preSide = makeGroupSide(), postSide = makeGroupSide();
      for (const pkgId of groupIds) {
        const pre = readPre<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId);
        if (pre) addPkgToSide(preSide, pre, pkgTotalsPre.get(pkgId), `pre package ${pkgId}`, f3);
        const post = readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId);
        if (post) addPkgToSide(postSide, post, pkgTotalsPost.get(pkgId), `post package ${pkgId}`, f3);
      }

      const addedOrderIds: string[] = [], removedOrderIds: string[] = [];
      for (const oid of unionKeys(preSide.orderCounts, postSide.orderCounts)) {
        const diff = (postSide.orderCounts.get(oid) ?? 0) - (preSide.orderCounts.get(oid) ?? 0);
        if (diff > 0) addedOrderIds.push(oid); else if (diff < 0) removedOrderIds.push(oid);
      }

      const sm = (msg: string) => f3(`package split/merge ${msg}`);
      if (addedOrderIds.length === 0 && removedOrderIds.length === 0) {
        if (!sameNumberMap(preSide.extCounts, postSide.extCounts) || !sameNumberMap(preSide.sigQty, postSide.sigQty) || !samePkgMetrics(preSide.totalMin, preSide, postSide.totalMin, postSide)) {
          sm(`group (${[...groupIds].join(", ")}) lost or mutated SKU/time/amount totals without order membership change`);
        }
      } else {
        const netExpectedSkuDelta = new Map<string, number>();
        const expectedExtAdded = new Map<string, number>();
        const expectedExtRemoved = new Map<string, number>();
        let removedWithoutExtCount = 0, validExplicitDeltas = true;

        for (const oid of addedOrderIds) {
          const preOrd = readPre<OrderDoc>(snap, C.ORDERS, oid), postOrd = readPost<OrderDoc>(snap, C.ORDERS, oid);
          if (preOrd !== null || !postOrd) { f3(`package merge added non-new order ${oid}`); validExplicitDeltas = false; continue; }
          addCount(netExpectedSkuDelta, postOrd.skuCode, postOrd.qty);
          if (isNonEmptyStr(postOrd.externalOrderId)) addCount(expectedExtAdded, postOrd.externalOrderId.trim());
        }

        for (const oid of removedOrderIds) {
          const postOrd = readPost<OrderDoc>(snap, C.ORDERS, oid);
          if (!postOrd || !TERMINAL_ORDER_STATUSES.has(postOrd.status)) {
            f3(`package split/update dropped order ${oid} without child package or terminal order status`);
            validExplicitDeltas = false;
            continue;
          }
          addCount(netExpectedSkuDelta, postOrd.skuCode, -postOrd.qty);
          if (isNonEmptyStr(postOrd.externalOrderId)) {
            addCount(expectedExtRemoved, postOrd.externalOrderId.trim());
          } else {
            const idxExts = collectObservedExternalIdsForOrder(snap, oid);
            if (idxExts.length > 0) for (const ext of idxExts) addCount(expectedExtRemoved, ext);
            else removedWithoutExtCount++;
          }
        }

        if (validExplicitDeltas) {
          for (const sku of unionKeys(preSide.skuQty, postSide.skuQty, netExpectedSkuDelta)) {
            const actualDelta = (postSide.skuQty.get(sku) ?? 0) - (preSide.skuQty.get(sku) ?? 0);
            const expectedDelta = netExpectedSkuDelta.get(sku) ?? 0;
            if (actualDelta !== expectedDelta) sm(`SKU ${sku} qty delta=${actualDelta} != expected=${expectedDelta}`);
          }
          const sigCheck = removedOrderIds.length === 0
            ? [preSide.sigQty, postSide.sigQty, "merge", "existing"] as const
            : addedOrderIds.length === 0 ? [postSide.sigQty, preSide.sigQty, "detach", "surviving"] as const : null;
          if (sigCheck) {
            const [src, dst, op, verb] = sigCheck;
            for (const [sig, n] of src) {
              if ((dst.get(sig) ?? 0) < n) { f3(`package ${op} altered ${verb} item snapshot signature (${sig.split("\0")[0]})`); break; }
            }
          }
          const totalMinDelta = postSide.totalMin - preSide.totalMin, itemsMinDelta = postSide.itemsMin - preSide.itemsMin;
          if (totalMinDelta !== itemsMinDelta) sm(`totalMin delta=${totalMinDelta} != itemsSnapshot standardMin delta=${itemsMinDelta}`);
          let unexplainedRemovedExts = 0;
          for (const ext of unionKeys(preSide.extCounts, postSide.extCounts, expectedExtAdded, expectedExtRemoved)) {
            const diff = (postSide.extCounts.get(ext) ?? 0) - (preSide.extCounts.get(ext) ?? 0);
            const expAdd = expectedExtAdded.get(ext) ?? 0, expRem = expectedExtRemoved.get(ext) ?? 0;
            const netExp = expAdd - expRem;
            if (diff < netExp && removedWithoutExtCount > 0 && expRem === 0 && expAdd === 0) {
              unexplainedRemovedExts += netExp - diff;
            } else if (diff !== netExp) {
              sm(`${diff > netExp ? "added unexplained" : "dropped"} externalOrderId ${ext} (delta=${diff}, expected=${netExp})`);
            }
          }
          if (unexplainedRemovedExts > removedWithoutExtCount) {
            sm(`dropped ${unexplainedRemovedExts} externalOrderId(s) exceeding ${removedWithoutExtCount} detached order(s) without externalOrderId`);
          }
        }
      }
    }
  }

  if (postIndices) {
    for (const [idxId, raw] of postIndices) {
      if (raw === null) continue;
      const idx = raw as ExternalOrderIndexDoc, idxRef = scoped(f3, "externalOrderIndex", idxId);
      const kind = classifyExtIndex({ ...idx, _id: idxId as ExternalOrderIndexDoc["_id"] });
      if (kind === AMBIG) { idxRef("has ambiguous or conflicting purpose/ownership fields"); continue; }
      const pkg = readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, idx.packageId);
      if (pkg === null) { idxRef(`references missing package ${idx.packageId}`); continue; }
      if (pkg === undefined) continue;
      if (!Array.isArray(pkg.orderIds) || pkg.orderIds.length === 0) { idxRef(`references package ${idx.packageId} with empty orderIds`); continue; }
      if (kind === FULFILL && !pkg.orderIds.includes(idx.orderId)) {
        f3(`${FULFILL} externalOrderIndex ${idxId} orderId ${idx.orderId} is missing from package ${idx.packageId}`);
      }
    }
  }
}

function checkLaw4PackageShipmentPair(snap: TxMutationSnapshot, violations: string[]): void {
  const f4 = lawReporter(violations, 4);
  const postShips = snap.postDocs.get(C.SHIPMENTS);
  const touchedPkgIds = new Set<string>(snap.postDocs.get(C.ORDER_PACKAGES)?.keys() ?? []);

  if (postShips) {
    for (const [shipId, raw] of postShips) {
      if (raw === null) { if (shipId.startsWith("ship_")) touchedPkgIds.add(shipId.slice(5)); continue; }
      const ship = raw as ShipmentDoc;
      if (!isSafeId(ship.packageId)) { f4(`shipment ${shipId} has missing or unsafe packageId`); continue; }
      checkCanonicalId(f4, "ShipmentId", shipId, shipmentId(ship.packageId), `package ${ship.packageId}`);
      if (!readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, ship.packageId)) f4(`orphan shipment ${shipId} references missing package ${ship.packageId}`);
      touchedPkgIds.add(ship.packageId);
    }
  }

  for (const pkgId of touchedPkgIds) {
    const pkg = readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId);
    if (!pkg) continue;
    const expectedShipId = shipmentId(pkgId), ship = readPost<ShipmentDoc>(snap, C.SHIPMENTS, expectedShipId);
    if (ship === undefined) {
      const pre = readPre<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId);
      if (pre && POST_PICKUP_PACKAGE_STATUSES.has(pre.status) && POST_PICKUP_PACKAGE_STATUSES.has(pkg.status)) continue;
    }
    if (ship) checkCanonicalId(f4, "ShipmentId", ship._id, expectedShipId, `package ${pkgId}`);
    for (const v of checkPackageShipmentInvariant(pkg, ship ?? null)) f4(v);
  }
}

function checkLaw5OffersAndBagStickers(snap: TxMutationSnapshot, violations: string[]): void {
  const f5 = lawReporter(violations, 5);
  const postOffers = snap.postDocs.get(C.DISPATCH_OFFERS), preOffers = snap.preDocs.get(C.DISPATCH_OFFERS);
  const postPkgs = snap.postDocs.get(C.ORDER_PACKAGES), postStickers = snap.postDocs.get(C.BAG_STICKERS);

  if (postOffers) {
    const touchedOfferPkgIds = new Set<string>();
    for (const [offerId, raw] of postOffers) {
      if (raw === null) continue;
      const offer = raw as DispatchOfferDoc;
      if (!isSafeId(offer.packageId) || !isPosSafeInt(offer.attemptNo)) { f5(`dispatch offer ${offerId} has invalid packageId or attemptNo`); continue; }
      checkCanonicalId(f5, "DispatchOfferId", offerId, dispatchOfferId(offer.packageId, offer.attemptNo), `(${offer.packageId}, ${offer.attemptNo})`);
      touchedOfferPkgIds.add(offer.packageId);
      if (offer.status !== "pending" && offer.status !== "accepted") continue;
      const pkg = readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, offer.packageId);
      const disagree = (detail: string) => f5(`${offer.status} dispatch offer ${offerId} disagrees with package ${pkg!._id} (status=${pkg!.status}, ${detail})`);
      if (!pkg) f5(`${offer.status} dispatch offer ${offerId} references missing package ${offer.packageId}`);
      else if (offer.status === "pending" && (pkg.status !== "offered" || pkg.assignedWeaverId !== offer.weaverId || pkg.attemptCount !== offer.attemptNo)) {
        disagree(`weaver=${String(pkg.assignedWeaverId)}, attempt=${pkg.attemptCount}`);
      } else if (offer.status === "accepted" && (ACCEPTED_OFFER_FORBIDDEN_PKG_STATUSES.has(pkg.status) || pkg.assignedWeaverId !== offer.weaverId)) {
        disagree(`assignedWeaver=${String(pkg.assignedWeaverId)}, offerWeaver=${String(offer.weaverId)}`);
      }
    }

    const pendingByPkg = new Map<string, string[]>(), acceptedByPkg = new Map<string, string[]>();
    for (const offerId of unionKeys(preOffers, postOffers)) {
      const offer = readPost<DispatchOfferDoc>(snap, C.DISPATCH_OFFERS, offerId);
      if (!offer || !touchedOfferPkgIds.has(offer.packageId)) continue;
      if (offer.status === "pending") pushToList(pendingByPkg, offer.packageId, offerId);
      else if (offer.status === "accepted") pushToList(acceptedByPkg, offer.packageId, offerId);
    }
    for (const pkgId of touchedOfferPkgIds) {
      const pend = pendingByPkg.get(pkgId) ?? [], acc = acceptedByPkg.get(pkgId) ?? [];
      for (const [lbl, list] of [["pending", pend], ["accepted", acc]] as const) {
        if (list.length > 1) f5(`package ${pkgId} has multiple ${lbl} dispatch offers (${list.join(", ")})`);
      }
      if (pend.length > 0 && acc.length > 0) f5(`package ${pkgId} has simultaneous pending and accepted dispatch offers (${[...pend, ...acc].join(", ")})`);
    }
  }

  if (postPkgs) {
    for (const [pkgId, raw] of postPkgs) {
      if (raw === null) continue;
      const pkg = raw as OrderPackageDoc, pre = readPre<OrderPackageDoc>(snap, C.ORDER_PACKAGES, pkgId);
      const offerSlotChanged = !pre || pre.status !== pkg.status || pre.attemptCount !== pkg.attemptCount || pre.assignedWeaverId !== pkg.assignedWeaverId;
      if (pre?.status === "offered" && offerSlotChanged) {
        const oldOfferId = dispatchOfferId(pkg._id, pre.attemptCount);
        if (readPost<DispatchOfferDoc>(snap, C.DISPATCH_OFFERS, oldOfferId)?.status === "pending") {
          f5(`package ${pkgId} left offered state (attempt=${pre.attemptCount}) while offer ${oldOfferId} remains pending`);
        }
      }
      if (pkg.status === "offered" && offerSlotChanged) {
        const expectedOfferId = dispatchOfferId(pkg._id, pkg.attemptCount);
        const offer = readPost<DispatchOfferDoc>(snap, C.DISPATCH_OFFERS, expectedOfferId);
        if (!offer || offer.status !== "pending" || offer.weaverId !== pkg.assignedWeaverId || offer.attemptNo !== pkg.attemptCount) {
          f5(`offered package ${pkgId} lacks matching pending dispatch offer ${expectedOfferId}`);
        }
      }
      if (pre?.bagQrCode && pre.bagQrCode !== pkg.bagQrCode && isSafeId(pre.bagQrCode)) {
        const oldStkId = bagStickerId(pre.bagQrCode), oldStk = readPost<BagStickerDoc>(snap, C.BAG_STICKERS, oldStkId);
        if (isBoundTo(oldStk, pkg)) {
          f5(`package ${pkgId} cleared/replaced bagQrCode ${pre.bagQrCode} while sticker ${oldStkId} remains bound`);
        }
      }
      if (pkg.bagQrCode && !INACTIVE_PACKAGE_STATUSES.has(pkg.status) && pre?.bagQrCode !== pkg.bagQrCode) {
        if (!isSafeId(pkg.bagQrCode)) { f5(`package ${pkgId} has unsafe bagQrCode ${String(pkg.bagQrCode)}`); continue; }
        const stkId = bagStickerId(pkg.bagQrCode), stk = readPost<BagStickerDoc>(snap, C.BAG_STICKERS, stkId);
        if (!isBoundTo(stk, pkg) || stk!.code !== pkg.bagQrCode) {
          f5(`package ${pkgId} bagQrCode ${pkg.bagQrCode} lacks matching bound bag sticker ${stkId}`);
        }
      }
    }
  }

  if (postStickers) {
    const checkPrevBoundPkg = (stkId: string, preStk: BagStickerDoc | null | undefined, code: string, reason: string) => {
      if (preStk?.status !== "bound" || !preStk.boundPackageId) return;
      const prev = readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, preStk.boundPackageId);
      if (prev && !INACTIVE_PACKAGE_STATUSES.has(prev.status) && prev.bagQrCode === code) {
        f5(`bag sticker ${stkId} ${reason} while active package ${prev._id} still holds bagQrCode ${code}`);
      }
    };
    for (const [stkId, raw] of postStickers) {
      const preStk = readPre<BagStickerDoc>(snap, C.BAG_STICKERS, stkId);
      if (raw === null) { checkPrevBoundPkg(stkId, preStk, preStk?.code ?? "", "was deleted"); continue; }
      const stk = raw as BagStickerDoc, stkRef = scoped(f5, "bound bag sticker", stkId);
      if (!isSafeId(stk.code)) { f5(`bag sticker ${stkId} has missing or unsafe code`); continue; }
      checkCanonicalId(f5, "BagStickerId", stkId, bagStickerId(stk.code), `code ${stk.code}`);
      if (stk.status !== "bound") { checkPrevBoundPkg(stkId, preStk, stk.code, `left bound status (${stk.status})`); continue; }
      if (!isSafeId(stk.boundPackageId)) { stkRef("missing or unsafe boundPackageId"); continue; }
      if (preStk?.boundPackageId && (preStk.boundPackageId !== stk.boundPackageId || preStk.code !== stk.code)) {
        checkPrevBoundPkg(stkId, preStk, preStk.code, `rebound to ${stk.boundPackageId}`);
      }
      const pkg = readPost<OrderPackageDoc>(snap, C.ORDER_PACKAGES, stk.boundPackageId);
      if (!pkg) { stkRef(`references missing package ${stk.boundPackageId}`); continue; }
      if (pkg.bagQrCode !== stk.code) stkRef(`(code=${stk.code}) disagrees with package ${pkg._id} bagQrCode=${String(pkg.bagQrCode)}`);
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

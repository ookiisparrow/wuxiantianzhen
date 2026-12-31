import { AppError, COLLECTIONS, ERROR_CODES, assertPackageShipmentInvariant, assertSafeDocId, type CollectionIdBrandMap, type CollectionName, type DispatchOfferDoc, type ExternalOrderIndexDoc, type OrderDoc, type OrderPackageDoc, type ShipmentDoc, type WeaverStockDoc, type AcceptEntityId } from "@wxtz/shared";
import { bagStickerId, dispatchOfferId, shipmentId, weaverStockId } from "../kit/ids.ts";
import { CAGE_CONTROLLED_COLLECTIONS, assertTxCommitInvariants } from "../kit/txInvariantCage.ts";
import {
  APPEND_ONLY_COLLECTIONS, STATE_MACHINE_COLLECTIONS, TX_QUERY_FORBIDDEN_MSG, assertConfigLeaseWriteAllowed, assertIndexedFindWhere,
  assertStateMachineAtomicUpdateAllowed, assertUniversalSingleDocInvariant, assertWeaverStockWriteAllowed, compareByOrderField,
  deepFreeze, getOrCreateMap, isRetryableTxConflictError, matchesDbFilter, type BaseDoc, type CollectionDocMap, type CollectionForDoc,
  type DbAdapter, type DbFilter, type DbFindWhereOptions, type DbPrimitive,
  type DbRangeCondition, type DbWriteDoc, type DbWriteId, type ExactTypedDbFilter, type PuttableCollectionForDoc, type PuttableCollectionName,
  type TxDbAdapter, type TypedDbFilter
} from "../kit/db.ts";

export interface WxCloudCommandExpr { and?(other: WxCloudCommandExpr): WxCloudCommandExpr }
export interface WxCloudCommand {
  in(values: DbPrimitive[]): unknown; gt(value: number | string): WxCloudCommandExpr; gte(value: number): WxCloudCommandExpr;
  lt(value: number): WxCloudCommandExpr; lte(value: number): WxCloudCommandExpr; and?(...exprs: unknown[]): unknown;
}
export type CloudSdkFlavor = "wx" | "tcb";
export interface WxCloudQuery { orderBy?(field: string, order: "asc" | "desc"): WxCloudQuery; skip?(offset: number): WxCloudQuery; limit(n: number): { get(): Promise<{ data: unknown[] }> } }
interface CloudCollectionLike<WriteArg> {
  doc(id: string): { get(): Promise<{ data?: unknown }>; set(arg: WriteArg): Promise<unknown>; remove(): Promise<{ stats?: { removed?: number }; deleted?: number }> };
  add(arg: WriteArg): Promise<unknown>; where(query: Record<string, unknown>): WxCloudQuery;
}
interface CloudDatabaseBase<Col> { command?: WxCloudCommand; collection(name: string): Col; runTransaction<T>(fn: (tx: CloudDatabaseBase<Col>) => Promise<T>): Promise<T> }
export type WxCloudCollection = CloudCollectionLike<{ data: Record<string, unknown> }>;
export type TcbCloudCollection = CloudCollectionLike<Record<string, unknown>>;
export type WxCloudDatabase = CloudDatabaseBase<WxCloudCollection>;
export type TcbCloudDatabase = CloudDatabaseBase<TcbCloudCollection>;
export type CloudDatabaseLike = WxCloudDatabase | TcbCloudDatabase;
const FORBIDDEN_WRITE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TCB_ESCAPED_CODE_KEY = "__wxtz_code";
const CLOUD_IN_CHUNK_LIMIT = 200;
const compareWithIdTieBreak = (a: BaseDoc, b: BaseDoc, orderBy: NonNullable<DbFindWhereOptions["orderBy"]>): number => {
  const cmp = compareByOrderField(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, orderBy);
  if (cmp !== 0 || orderBy.field === "_id") return cmp;
  return a._id < b._id ? -1 : a._id > b._id ? 1 : 0;
};
function buildStrictAfterExpr(
  rawCond: DbFilter[string],
  dir: "asc" | "desc",
  curVal: number,
  cmd: WxCloudCommand,
): { ok: true; expr: unknown } | { ok: false; reason: "done" | "unsupported" } {
  if (typeof rawCond === "string" || typeof rawCond === "number" || typeof rawCond === "boolean") return { ok: false, reason: "done" };
  const r = (rawCond && typeof rawCond === "object" && !("$in" in rawCond) ? rawCond : {}) as DbRangeCondition;
  if (dir === "asc" && ((r.$lt !== undefined && curVal >= r.$lt) || (r.$lte !== undefined && curVal >= r.$lte))) return { ok: false, reason: "done" };
  if (dir === "desc" && ((r.$gt !== undefined && curVal <= r.$gt) || (r.$gte !== undefined && curVal <= r.$gte))) return { ok: false, reason: "done" };
  const exprs: WxCloudCommandExpr[] = dir === "asc"
    ? [cmd.gt(r.$gt !== undefined && r.$gt > curVal ? r.$gt : curVal), ...(r.$lt !== undefined ? [cmd.lt(r.$lt)] : []), ...(r.$lte !== undefined ? [cmd.lte(r.$lte)] : [])]
    : [...(r.$gt !== undefined ? [cmd.gt(r.$gt)] : []), ...(r.$gte !== undefined ? [cmd.gte(r.$gte)] : []), cmd.lt(r.$lt !== undefined && r.$lt < curVal ? r.$lt : curVal)];
  if (exprs.length === 1) return { ok: true, expr: exprs[0] };
  if (typeof cmd.and === "function") return { ok: true, expr: cmd.and(...exprs) };
  if (exprs.every((e, i) => i === exprs.length - 1 || typeof e.and === "function")) {
    return { ok: true, expr: exprs.reduce((acc, cur) => acc.and!(cur)) };
  }
  return { ok: false, reason: "unsupported" };
}
function sanitizeForCloudWrite(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(sanitizeForCloudWrite);
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined || FORBIDDEN_WRITE_KEYS.has(k)) continue;
    Object.defineProperty(out, k, { value: sanitizeForCloudWrite(v), enumerable: true, writable: true, configurable: true });
  }
  return out;
}
const stripId = (doc: BaseDoc): Record<string, unknown> => { const s = sanitizeForCloudWrite(doc) as Record<string, unknown>; delete s._id; return s; };
function errorText(err: unknown): string {
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; errCode?: unknown; message?: unknown; errMsg?: unknown };
    const parts = [rec.code, rec.errCode, err instanceof Error ? err.message : rec.message, rec.errMsg]
      .filter((v): v is string | number => (typeof v === "string" && v.length > 0) || typeof v === "number")
      .map(String);
    if (parts.length > 0) return parts.join(" ");
  }
  return String(err);
}
const isDocNotFoundError = (err: unknown): boolean => /not exist|does not exist|cannot find|not found|-502005|DOCUMENT_NOT_EXIST|DOCUMENT_NOT_FOUND/i.test(errorText(err));
const isDuplicateKeyError = (err: unknown): boolean => !isDocNotFoundError(err) && /\b11000\b|\b23505\b|E11000|duplicate key|duplicate|already exists?|DOCUMENT_ALREADY_EXISTS|DATABASE_DOCUMENT_EXIST|-502001|unique constraint/i.test(errorText(err));
function encodeTcbDoc(doc: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(doc, "code")) return doc;
  const { code, ...rest } = doc;
  return { ...rest, [TCB_ESCAPED_CODE_KEY]: code };
}
function decodeTcbDoc(doc: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(doc, TCB_ESCAPED_CODE_KEY)) return doc;
  const { [TCB_ESCAPED_CODE_KEY]: escaped, ...rest } = doc;
  return Object.prototype.hasOwnProperty.call(rest, "code") ? rest : { ...rest, code: escaped };
}
const LEGACY_COLLECTION_NORMALIZERS: Partial<Record<CollectionName, (doc: Record<string, unknown>) => Record<string, unknown>>> = Object.freeze({
  [COLLECTIONS.ORDER_PACKAGES]: (doc) => {
    let out = doc;
    if (!Array.isArray(out.orderIds)) out = { ...out, orderIds: [] };
    if (!Array.isArray(out.externalOrderIds)) out = { ...out, externalOrderIds: [] };
    if (!Array.isArray(out.itemsSnapshot)) out = { ...out, itemsSnapshot: [] };
    if (typeof out.version !== "number" || !Number.isFinite(out.version)) out = { ...out, version: 1 };
    return out;
  },
  [COLLECTIONS.ORDERS]: (doc) => (typeof doc.qty === "number" && Number.isFinite(doc.qty) ? doc : { ...doc, qty: 1 }),
  [COLLECTIONS.WEAVER_STOCK]: (doc) => {
    let out = doc;
    if (!Array.isArray(out.reservations)) out = { ...out, reservations: [] };
    if (!Array.isArray(out.items)) out = { ...out, items: [] };
    if (typeof out.version !== "number" || !Number.isFinite(out.version)) out = { ...out, version: 1 };
    return out;
  },
});
export function normalizeLegacyCloudDoc(col: CollectionName, doc: Record<string, unknown>): Record<string, unknown> {
  const normalizer = LEGACY_COLLECTION_NORMALIZERS[col];
  return normalizer ? normalizer(doc) : doc;
}
function extractSingleDoc<T extends BaseDoc>(res: { data?: unknown } | null | undefined, id: string, col?: CollectionName): T | null {
  if (!res || res.data === undefined || res.data === null) return null;
  const first = Array.isArray(res.data) ? res.data[0] : res.data;
  if (!first || typeof first !== "object") return null;
  const decoded = decodeTcbDoc(first as Record<string, unknown>);
  const normalized = col ? normalizeLegacyCloudDoc(col, decoded) : decoded;
  return { ...normalized, _id: id } as T;
}
function assertCanonicalWeaverStockDoc(col: CollectionName, doc: BaseDoc): void {
  if (col !== COLLECTIONS.WEAVER_STOCK) return;
  const stock = doc as WeaverStockDoc;
  if (typeof stock.weaverId !== "string" || stock.weaverId.length === 0 || typeof stock.skuCode !== "string" || stock.skuCode.length === 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} requires non-empty weaverId and skuCode`, { stockId: stock._id });
  }
  const expectedId = weaverStockId(stock.weaverId, stock.skuCode);
  if (stock._id !== expectedId) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      `Non-canonical WeaverStockId "${stock._id}" for (${stock.weaverId}, ${stock.skuCode}) (expected "${expectedId}")`,
      { stockId: stock._id, weaverId: stock.weaverId, skuCode: stock.skuCode, expectedId },
    );
  }
}
export class WxCloudDbAdapter implements DbAdapter {
  readonly isTransaction: boolean;
  private readonly db: CloudDatabaseLike;
  private readonly sdkFlavor: CloudSdkFlavor;
  private txChain: Promise<unknown> = Promise.resolve();
  private readonly txPreDocs = new Map<CollectionName, Map<string, BaseDoc | null>>();
  private readonly txPostDocs = new Map<CollectionName, Map<string, BaseDoc | null>>();
  constructor(db: CloudDatabaseLike, inTransaction = false, sdkFlavor: CloudSdkFlavor = "wx") {
    this.db = db; this.isTransaction = inTransaction; this.sdkFlavor = sdkFlavor;
  }
  private recordTxPre(col: CollectionName, id: string, doc: BaseDoc | null): void {
    if (!this.isTransaction || !CAGE_CONTROLLED_COLLECTIONS.has(col)) return;
    if (this.txPostDocs.get(col)?.has(id)) return;
    const bucket = getOrCreateMap(this.txPreDocs, col);
    if (!bucket.has(id)) bucket.set(id, doc ? structuredClone(doc) : null);
  }
  private recordTxPost(col: CollectionName, id: string, doc: BaseDoc | null): void {
    if (!this.isTransaction || !CAGE_CONTROLLED_COLLECTIONS.has(col)) return;
    getOrCreateMap(this.txPostDocs, col).set(id, doc ? structuredClone(doc) : null);
  }
  private hasTxDoc(col: CollectionName, id: string): boolean {
    return Boolean(this.txPostDocs.get(col)?.has(id) || this.txPreDocs.get(col)?.has(id));
  }
  private async ensureTxPreRead(col: CollectionName, id: string): Promise<void> {
    if (!this.isTransaction || !CAGE_CONTROLLED_COLLECTIONS.has(col) || this.hasTxDoc(col, id)) return;
    await this.getRaw(col, id);
  }
  private async verifyShipmentWriteStandalone(targetDb: CloudDatabaseLike, rawDoc: BaseDoc): Promise<void> {
    const ship = rawDoc as ShipmentDoc;
    if (typeof ship.packageId !== "string" || ship.packageId.length === 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Shipment ${ship._id} missing packageId`, { shipmentId: ship._id });
    }
    assertSafeDocId(ship.packageId, COLLECTIONS.ORDER_PACKAGES);
    const expectedShipId = shipmentId(ship.packageId);
    if (ship._id !== expectedShipId) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        `Non-canonical ShipmentId "${ship._id}" for package "${ship.packageId}" (expected "${expectedShipId}")`,
        { shipmentId: ship._id, packageId: ship.packageId, expectedId: expectedShipId },
      );
    }
    let pkg: OrderPackageDoc | null = null;
    try { pkg = extractSingleDoc<OrderPackageDoc>(await targetDb.collection(COLLECTIONS.ORDER_PACKAGES).doc(ship.packageId).get(), ship.packageId, COLLECTIONS.ORDER_PACKAGES); }
    catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
    if (!pkg) {
      throw new AppError(
        ERROR_CODES.INVALID_STATE_TRANSITION,
        `Orphan shipment "${ship._id}" references missing package "${ship.packageId}"`,
        { shipmentId: ship._id, packageId: ship.packageId },
      );
    }
    assertPackageShipmentInvariant(pkg, ship);
  }
  private isSafeCageRefId(id: unknown): id is string {
    return typeof id === "string" && id.length > 0 && id === id.trim() && !/[/\\]|^\.\.?$|^(__proto__|constructor|prototype)$/.test(id);
  }
  private async verifyTxCommitInvariants(): Promise<void> {
    if (!this.isTransaction || this.txPostDocs.size === 0) return;
    const shipCheckPkgIds = new Set<string>();
    const postPkgs = this.txPostDocs.get(COLLECTIONS.ORDER_PACKAGES);
    const postShips = this.txPostDocs.get(COLLECTIONS.SHIPMENTS);
    const postOrders = this.txPostDocs.get(COLLECTIONS.ORDERS);
    const postStocks = this.txPostDocs.get(COLLECTIONS.WEAVER_STOCK);
    const postIndices = this.txPostDocs.get(COLLECTIONS.EXTERNAL_ORDER_INDEX);
    const postOffers = this.txPostDocs.get(COLLECTIONS.DISPATCH_OFFERS);
    const postStickers = this.txPostDocs.get(COLLECTIONS.BAG_STICKERS);
    if (postPkgs) {
      for (const [pkgId, raw] of postPkgs) {
        if (raw === null) { shipCheckPkgIds.add(pkgId); continue; }
        const pkg = raw as OrderPackageDoc;
        if (this.isSafeCageRefId(pkg.settledBatchId)) await this.ensureTxPreRead(COLLECTIONS.SETTLEMENT_BATCHES, pkg.settledBatchId);
        const pre = this.txPreDocs.get(COLLECTIONS.ORDER_PACKAGES)?.get(pkgId) as OrderPackageDoc | null | undefined;
        const isPurePostPickupStep = Boolean(
          pre &&
          (pre.status === "settled_ready" || pre.status === "settled") &&
          (pkg.status === "settled_ready" || pkg.status === "settled") &&
          pre.aftersaleState === pkg.aftersaleState,
        );
        if (!isPurePostPickupStep) shipCheckPkgIds.add(pkgId);
        if (pre) {
          const postSet = new Set(Array.isArray(pkg.orderIds) ? pkg.orderIds : []);
          for (const oid of Array.isArray(pre.orderIds) ? pre.orderIds : []) {
            if (!postSet.has(oid) && this.isSafeCageRefId(oid)) await this.ensureTxPreRead(COLLECTIONS.ORDERS, oid);
          }
          if (pre.status === "offered" && (pkg.status !== "offered" || pkg.attemptCount !== pre.attemptCount || pkg.assignedWeaverId !== pre.assignedWeaverId) && pre.attemptCount >= 1) {
            await this.ensureTxPreRead(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkg._id, pre.attemptCount));
          }
          if (pre.bagQrCode && pre.bagQrCode !== pkg.bagQrCode && this.isSafeCageRefId(pre.bagQrCode)) {
            await this.ensureTxPreRead(COLLECTIONS.BAG_STICKERS, bagStickerId(pre.bagQrCode));
          }
        }
        if (pkg.status === "offered" && (!pre || pre.status !== "offered" || pre.attemptCount !== pkg.attemptCount || pre.assignedWeaverId !== pkg.assignedWeaverId) && pkg.attemptCount >= 1) {
          await this.ensureTxPreRead(COLLECTIONS.DISPATCH_OFFERS, dispatchOfferId(pkg._id, pkg.attemptCount));
        }
        if (pkg.bagQrCode && (!pre || pre.bagQrCode !== pkg.bagQrCode) && this.isSafeCageRefId(pkg.bagQrCode)) {
          await this.ensureTxPreRead(COLLECTIONS.BAG_STICKERS, bagStickerId(pkg.bagQrCode));
        }
      }
    }
    if (postShips) {
      for (const [shipId, raw] of postShips) {
        if (raw === null) {
          if (shipId.startsWith("ship_")) shipCheckPkgIds.add(shipId.slice(5));
          continue;
        }
        const ship = raw as ShipmentDoc;
        if (this.isSafeCageRefId(ship.packageId)) shipCheckPkgIds.add(ship.packageId);
      }
    }
    for (const pkgId of shipCheckPkgIds) {
      if (!this.isSafeCageRefId(pkgId)) continue;
      await this.ensureTxPreRead(COLLECTIONS.ORDER_PACKAGES, pkgId);
      await this.ensureTxPreRead(COLLECTIONS.SHIPMENTS, shipmentId(pkgId));
    }
    if (postStocks) {
      for (const [stockId, raw] of postStocks) {
        if (raw === null) continue;
        const stock = raw as WeaverStockDoc;
        if (!Array.isArray(stock.reservations)) continue;
        const pre = this.txPreDocs.get(COLLECTIONS.WEAVER_STOCK)?.get(stockId) as WeaverStockDoc | null | undefined;
        const preResMap = new Map<string, number>();
        if (pre && Array.isArray(pre.reservations)) {
          for (const pr of pre.reservations) {
            if (pr && typeof pr === "object" && typeof pr.orderId === "string") preResMap.set(pr.orderId, pr.qty);
          }
        }
        for (const r of stock.reservations) {
          if (!r || typeof r !== "object" || !this.isSafeCageRefId(r.orderId)) continue;
          if (preResMap.get(r.orderId) !== r.qty) await this.ensureTxPreRead(COLLECTIONS.ORDERS, r.orderId);
        }
      }
    }
    if (postOrders) {
      for (const [ordId, raw] of postOrders) {
        if (raw === null) continue;
        const ord = raw as OrderDoc;
        if (ord.status === "closed" || ord.status === "refunded" || ord.status === "fulfilled") {
          const pre = this.txPreDocs.get(COLLECTIONS.ORDERS)?.get(ordId) as OrderDoc | null | undefined;
          const stockId = ord.reservedStockDocId ?? pre?.reservedStockDocId;
          if (this.isSafeCageRefId(stockId)) await this.ensureTxPreRead(COLLECTIONS.WEAVER_STOCK, stockId);
        }
      }
    }
    if (postIndices) {
      for (const raw of postIndices.values()) {
        if (raw === null) continue;
        const idx = raw as ExternalOrderIndexDoc;
        if (this.isSafeCageRefId(idx.packageId)) await this.ensureTxPreRead(COLLECTIONS.ORDER_PACKAGES, idx.packageId);
      }
    }
    if (postOffers) {
      for (const raw of postOffers.values()) {
        if (raw === null) continue;
        const offer = raw as DispatchOfferDoc;
        if (this.isSafeCageRefId(offer.packageId)) await this.ensureTxPreRead(COLLECTIONS.ORDER_PACKAGES, offer.packageId);
      }
    }
    if (postStickers) {
      for (const [stkId, raw] of postStickers) {
        if (raw === null) continue;
        const stk = raw as { status?: string; boundPackageId?: string };
        const preStk = this.txPreDocs.get(COLLECTIONS.BAG_STICKERS)?.get(stkId) as { status?: string; boundPackageId?: string } | null | undefined;
        if (stk.status === "bound" && this.isSafeCageRefId(stk.boundPackageId)) {
          await this.ensureTxPreRead(COLLECTIONS.ORDER_PACKAGES, stk.boundPackageId);
        } else if (preStk?.status === "bound" && this.isSafeCageRefId(preStk.boundPackageId)) {
          await this.ensureTxPreRead(COLLECTIONS.ORDER_PACKAGES, preStk.boundPackageId);
        }
      }
    }
    assertTxCommitInvariants({ preDocs: this.txPreDocs, postDocs: this.txPostDocs });
  }
  private serializeIfTx<T>(op: () => Promise<T>): Promise<T> {
    if (!this.isTransaction) return op();
    const run = this.txChain.then(op, op);
    this.txChain = run.then(() => undefined, (err: unknown) => {
      console.warn("[cloud:wxCloudAdapter] serialized tx op rejected:", err instanceof Error ? err.message : String(err));
    });
    return run;
  }
  private async runTransactionWithRetry<T>(runner: (txDb: CloudDatabaseLike) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.db.runTransaction(runner); }
      catch (err: unknown) {
        if (!isRetryableTxConflictError(err) || attempt >= 7) throw err;
        await new Promise<void>((r) => setTimeout(r, Math.min(350, 25 * (1 << attempt)) + Math.floor(Math.random() * 45)));
      }
    }
  }
  private writeDoc(targetDb: CloudDatabaseLike, col: CollectionName, payload: Record<string, unknown>, id?: string): Promise<unknown> {
    const clean = sanitizeForCloudWrite(payload) as Record<string, unknown>;
    if (this.sdkFlavor === "tcb") {
      const encoded = encodeTcbDoc(clean), c = (targetDb as TcbCloudDatabase).collection(col);
      return id !== undefined ? c.doc(id).set(encoded) : c.add(encoded);
    }
    const c = (targetDb as WxCloudDatabase).collection(col);
    return id !== undefined ? c.doc(id).set({ data: clean }) : c.add({ data: clean });
  }
  private async getRaw<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    assertSafeDocId(id, col);
    return this.serializeIfTx(async () => {
      try {
        const doc = extractSingleDoc<T>(await this.db.collection(col).doc(id).get(), id, col);
        this.recordTxPre(col, id, doc);
        return doc;
      }
      catch (err: unknown) {
        if (isDocNotFoundError(err)) {
          this.recordTxPre(col, id, null);
          return null;
        }
        throw err;
      }
    });
  }
  get<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    id: AcceptEntityId<CollectionIdBrandMap[NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>]>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T) | null> {
    return this.getRaw<[T] extends [never] ? CollectionDocMap[C] : T>(col, id);
  }
  private buildCloudQuery(filter: DbFilter): Record<string, unknown> | null {
    const cmd = this.db.command, out: Record<string, unknown> = {};
    for (const [rawKey, cond] of Object.entries(filter)) {
      if (cond === undefined) continue;
      const key = this.sdkFlavor === "tcb" && rawKey === "code" ? TCB_ESCAPED_CODE_KEY : rawKey;
      if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") out[key] = cond;
      else if ("$in" in cond && Array.isArray(cond.$in)) {
        if (cond.$in.length === 0) return null;
        const uniq = [...new Set(cond.$in)];
        out[key] = cmd ? cmd.in(uniq) : { $in: uniq };
      } else {
        const r = cond as DbRangeCondition;
        if (!cmd) out[key] = { ...r };
        else {
          const exprs: WxCloudCommandExpr[] = [...(r.$gt !== undefined ? [cmd.gt(r.$gt)] : []), ...(r.$gte !== undefined ? [cmd.gte(r.$gte)] : []), ...(r.$lt !== undefined ? [cmd.lt(r.$lt)] : []), ...(r.$lte !== undefined ? [cmd.lte(r.$lte)] : [])];
          if (exprs.length === 1) out[key] = exprs[0];
          else if (exprs.length > 1) out[key] = cmd.and ? cmd.and(...exprs) : exprs.reduce((acc, cur) => (acc.and ? acc.and(cur) : cur));
        }
      }
    }
    return out;
  }
  private async paginateWhere<T extends BaseDoc>(col: CollectionName, whereQuery: Record<string, unknown>, predicate?: (doc: T) => boolean, options?: DbFindWhereOptions, hasClientRefine = false, effectiveFilter?: DbFilter): Promise<T[]> {
    const limit = options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];
    const out: T[] = [], pageSize = this.sdkFlavor === "tcb" ? 500 : 100;
    let baseQuery = this.db.collection(col).where(whereQuery);
    const hasNativeOrderBy = typeof baseQuery.orderBy === "function", canShortCircuit = limit !== undefined && (!options?.orderBy || hasNativeOrderBy), cmd = this.db.command;
    const collectBatch = (batch: unknown[], visited?: Set<string>): { hitLimit: boolean; pageLastId?: string; pageLastVal?: unknown } => {
      let pageLastId: string | undefined;
      let pageLastVal: unknown;
      for (const raw of batch) {
        const doc = (raw && typeof raw === "object" ? normalizeLegacyCloudDoc(col, decodeTcbDoc(raw as Record<string, unknown>)) : raw) as T;
        if (typeof doc?._id === "string") pageLastId = doc._id;
        if (options?.orderBy) pageLastVal = (doc as unknown as Record<string, unknown>)?.[options.orderBy.field];
        if (visited && typeof doc?._id === "string") {
          if (visited.has(doc._id)) continue;
          visited.add(doc._id);
        }
        if (!predicate || predicate(doc)) { out.push(doc); if (canShortCircuit && out.length >= limit!) return { hitLimit: true, pageLastId, pageLastVal }; }
      }
      return { hitLimit: false, pageLastId, pageLastVal };
    };
    const nextTake = () => { const rem = canShortCircuit ? limit! - out.length : pageSize; return rem <= 0 ? 0 : !hasClientRefine && canShortCircuit ? Math.min(pageSize, rem) : pageSize; };
    if (!options?.orderBy && hasNativeOrderBy && Boolean(cmd && typeof cmd.gt === "function") && !Object.prototype.hasOwnProperty.call(whereQuery, "_id")) {
      let lastId: string | undefined;
      for (;;) {
        const take = nextTake(); if (take <= 0) break;
        const batch = (await this.db.collection(col).where(lastId !== undefined ? { ...whereQuery, _id: cmd!.gt(lastId) } : whereQuery).orderBy!("_id", "asc").limit(take).get()).data ?? [];
        const { hitLimit, pageLastId } = collectBatch(batch);
        if (hitLimit || batch.length < take || !pageLastId || pageLastId === lastId) break;
        lastId = pageLastId;
      }
      return out;
    }
    const orderField = options?.orderBy?.field;
    const orderDir = options?.orderBy?.direction;
    const rawOrderCond = orderField ? effectiveFilter?.[orderField] : undefined;
    const canKeysetOrderBy = Boolean(
      orderField && orderDir && hasNativeOrderBy && cmd && typeof cmd.gt === "function" &&
      (orderDir === "asc" || typeof cmd.lt === "function") &&
      orderField !== "_id" && !(this.sdkFlavor === "tcb" && orderField === "code") &&
      !Object.prototype.hasOwnProperty.call(whereQuery, "_id") &&
      !(rawOrderCond && typeof rawOrderCond === "object" && "$in" in rawOrderCond),
    );
    let fallbackSkipOffset = 0;
    let fallbackVisited: Set<string> | undefined;
    if (canKeysetOrderBy && orderField && orderDir) {
      let phase: "after" | "tie" = "after";
      let lastVal: number | undefined;
      let lastId: string | undefined;
      const visited = new Set<string>();
      fallbackVisited = visited;
      let fallbackToSkip = false;
      for (;;) {
        const take = nextTake(); if (take <= 0) return out;
        let qObj: Record<string, unknown>;
        let sortField = orderField;
        let sortDir = orderDir;
        let tieOnly = false;
        if (lastVal === undefined || lastId === undefined) {
          qObj = whereQuery;
        } else if (phase === "tie") {
          qObj = { ...whereQuery, [orderField]: lastVal, _id: cmd!.gt(lastId) };
          sortField = "_id";
          sortDir = "asc";
          tieOnly = true;
        } else {
          const nextRange = buildStrictAfterExpr(rawOrderCond, orderDir, lastVal, cmd!);
          if (!nextRange.ok) {
            if (nextRange.reason === "done") return out;
            fallbackToSkip = true;
            fallbackSkipOffset = visited.size;
            break;
          }
          qObj = { ...whereQuery, [orderField]: nextRange.expr };
        }
        let q = this.db.collection(col).where(qObj).orderBy!(sortField, sortDir);
        if (sortField !== "_id") q = q.orderBy!("_id", "asc");
        const batch = (await q.limit(take).get()).data ?? [];
        const { hitLimit, pageLastId, pageLastVal } = collectBatch(batch, visited);
        if (hitLimit) return out;
        if (batch.length < take) {
          if (tieOnly) { phase = "after"; continue; }
          return out;
        }
        if (typeof pageLastVal === "number" && Number.isFinite(pageLastVal) && pageLastId && (pageLastVal !== lastVal || pageLastId !== lastId)) {
          lastVal = pageLastVal;
          lastId = pageLastId;
          phase = "tie";
        } else if (tieOnly && pageLastId && pageLastId !== lastId) {
          lastId = pageLastId;
        } else {
          if (lastVal === undefined) { fallbackToSkip = true; fallbackSkipOffset = visited.size; break; }
          return out;
        }
      }
      if (!fallbackToSkip) return out;
    }
    if (options?.orderBy && hasNativeOrderBy) {
      baseQuery = baseQuery.orderBy!(this.sdkFlavor === "tcb" && options.orderBy.field === "code" ? TCB_ESCAPED_CODE_KEY : options.orderBy.field, options.orderBy.direction);
      if (options.orderBy.field !== "_id") baseQuery = baseQuery.orderBy!("_id", "asc");
    } else if (!options?.orderBy && hasNativeOrderBy && typeof baseQuery.skip === "function" && (limit === undefined || limit > pageSize)) baseQuery = baseQuery.orderBy!("_id", "asc");
    if (typeof baseQuery.skip === "function") {
      for (let offset = fallbackSkipOffset; ;) {
        const take = nextTake(); if (take <= 0) break;
        const batch = (await baseQuery.skip(offset).limit(take).get()).data ?? [];
        if (collectBatch(batch, fallbackVisited).hitLimit || batch.length < take) break;
        offset += batch.length;
      }
    } else collectBatch((await baseQuery.limit(Number.MAX_SAFE_INTEGER).get()).data ?? [], fallbackVisited);
    if (options?.orderBy && !hasNativeOrderBy && out.length > 1) out.sort((a, b) => compareWithIdTieBreak(a, b, options.orderBy!));
    return limit !== undefined && out.length > limit ? out.slice(0, limit) : out;
  }
  private async findRaw<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]> {
    if (this.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
    return this.paginateWhere<T>(col, {}, predicate);
  }
  find<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    predicate: (doc: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]> {
    return this.findRaw<[T] extends [never] ? CollectionDocMap[C] : T>(col, predicate);
  }
  private async findWhereRaw<T extends BaseDoc>(col: CollectionName, filter: DbFilter, refine?: (doc: T) => boolean, options?: DbFindWhereOptions): Promise<T[]> {
    if (this.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
    assertIndexedFindWhere(col, filter, options);
    if (options?.limit !== undefined && Number.isFinite(options.limit) && Math.floor(options.limit) <= 0) return [];
    let normalizedFilter: Record<string, DbFilter[string]> | null = null;
    for (const [k, cond] of Object.entries(filter)) {
      if (cond && typeof cond === "object" && "$in" in cond && Array.isArray(cond.$in) && cond.$in.length > CLOUD_IN_CHUNK_LIMIT) {
        const uniqueVals = [...new Set(cond.$in)];
        if (uniqueVals.length > CLOUD_IN_CHUNK_LIMIT) {
          const merged: T[] = [], seen = new Set<string>();
          for (let i = 0; i < uniqueVals.length; i += CLOUD_IN_CHUNK_LIMIT) {
            for (const d of await this.findWhereRaw<T>(col, { ...(normalizedFilter ?? filter), [k]: { $in: uniqueVals.slice(i, i + CLOUD_IN_CHUNK_LIMIT) } }, refine)) {
              if (!seen.has(d._id)) { seen.add(d._id); merged.push(d); }
            }
          }
          if (options?.orderBy && merged.length > 1) merged.sort((a, b) => compareWithIdTieBreak(a, b, options.orderBy!));
          return options?.limit !== undefined && Number.isFinite(options.limit) ? merged.slice(0, Math.max(0, Math.floor(options.limit))) : merged;
        }
        normalizedFilter = { ...(normalizedFilter ?? filter), [k]: { $in: uniqueVals } };
      }
    }
    const effectiveFilter: DbFilter = normalizedFilter ?? filter, cloudQuery = this.buildCloudQuery(effectiveFilter);
    if (cloudQuery === null) return [];
    return this.paginateWhere<T>(col, cloudQuery, (doc) => matchesDbFilter(doc as unknown as Record<string, unknown>, effectiveFilter) && (!refine || refine(doc)), options, Boolean(refine), effectiveFilter);
  }
  findWhere<
    T extends BaseDoc = never,
    C extends CollectionName = CollectionName,
    F extends TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>> = TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  >(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    filter: ExactTypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, F>,
    refine?: (doc: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    options?: DbFindWhereOptions<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]> {
    return this.findWhereRaw<[T] extends [never] ? CollectionDocMap[C] : T>(col, filter as DbFilter, refine, options);
  }
  private async insertRaw(col: CollectionName, doc: BaseDoc): Promise<{ inserted: boolean }> {
    assertSafeDocId(doc._id, col);
    assertConfigLeaseWriteAllowed(col, doc._id);
    assertCanonicalWeaverStockDoc(col, doc);
    assertUniversalSingleDocInvariant(col, doc);
    if (!this.isTransaction && (col === COLLECTIONS.LEDGER_ENTRIES || col === COLLECTIONS.WEAVER_ACCOUNTS)) {
      throw new AppError(ERROR_CODES.INVARIANT_CAGE_TRIPPED, `Direct insert to "${col}" outside transaction is forbidden`, { col, id: doc._id });
    }
    if (!this.isTransaction) {
      if (col === COLLECTIONS.ORDER_PACKAGES) {
        let ship: ShipmentDoc | null = null;
        try { ship = extractSingleDoc<ShipmentDoc>(await this.db.collection(COLLECTIONS.SHIPMENTS).doc(shipmentId(doc._id)).get(), shipmentId(doc._id), COLLECTIONS.SHIPMENTS); }
        catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
        assertPackageShipmentInvariant(doc as OrderPackageDoc, ship);
      } else if (col === COLLECTIONS.SHIPMENTS) {
        await this.verifyShipmentWriteStandalone(this.db, doc);
      }
    }
    return this.serializeIfTx(async () => {
      try {
        await this.writeDoc(this.db, col, doc as unknown as Record<string, unknown>);
        this.recordTxPre(col, doc._id, null);
        this.recordTxPost(col, doc._id, doc);
        return { inserted: true };
      }
      catch (err: unknown) { if (isDuplicateKeyError(err)) return { inserted: false }; throw err; }
    });
  }
  insert<T extends BaseDoc = never, C extends CollectionName = CollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<{ inserted: boolean }> {
    return this.insertRaw(col, doc as [T] extends [never] ? CollectionDocMap[C] : T);
  }
  private async putRaw<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `Append-only collection "${col}" forbids put`, { col });
    if (STATE_MACHINE_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `State-machine collection "${col}" forbids put`, { col });
    assertSafeDocId(doc._id, col);
    assertConfigLeaseWriteAllowed(col, doc._id);
    assertWeaverStockWriteAllowed(col, "put");
    assertCanonicalWeaverStockDoc(col, doc);
    assertUniversalSingleDocInvariant(col, doc);
    if (!this.isTransaction && col === COLLECTIONS.WEAVER_ACCOUNTS) {
      throw new AppError(ERROR_CODES.INVARIANT_CAGE_TRIPPED, `Direct put to "${col}" outside transaction is forbidden`, { col, id: doc._id });
    }
    if (this.isTransaction && CAGE_CONTROLLED_COLLECTIONS.has(col)) {
      await this.ensureTxPreRead(col, doc._id);
    }
    return this.serializeIfTx(async () => {
      await this.writeDoc(this.db, col, stripId(doc), doc._id);
      this.recordTxPost(col, doc._id, doc);
    });
  }
  put<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<void> {
    return this.putRaw(col, doc as [T] extends [never] ? CollectionDocMap[C] : T);
  }
  private async atomicUpdateRaw<T extends BaseDoc>(col: CollectionName, id: string, guard: (c: T) => boolean, mutate: (c: T) => T): Promise<{ updated: boolean; doc: T | null }> {
    if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `Append-only collection "${col}" forbids atomicUpdate`, { col, id });
    assertSafeDocId(id, col);
    assertConfigLeaseWriteAllowed(col, id);
    assertWeaverStockWriteAllowed(col, "atomicUpdate");
    const exec = async (txDb: CloudDatabaseLike): Promise<{ updated: boolean; doc: T | null }> => {
      let current: T | null = null;
      try { current = extractSingleDoc<T>(await txDb.collection(col).doc(id).get(), id, col); } catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
      if (!current) return { updated: false, doc: null };
      const frozenCurrent = deepFreeze(structuredClone(current));
      if (!guard(frozenCurrent)) return { updated: false, doc: structuredClone(current) };
      const next = mutate(structuredClone(current));
      if (next._id !== id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot mutate _id on ${col}/${id}`);
      assertStateMachineAtomicUpdateAllowed(col, frozenCurrent, next);
      assertCanonicalWeaverStockDoc(col, next);
      assertUniversalSingleDocInvariant(col, next, frozenCurrent);
      if (!this.isTransaction && col === COLLECTIONS.WEAVER_ACCOUNTS) {
        throw new AppError(ERROR_CODES.INVARIANT_CAGE_TRIPPED, `Direct atomicUpdate on "${col}" outside transaction is forbidden`, { col, id });
      }
      if (!this.isTransaction) {
        if (col === COLLECTIONS.ORDER_PACKAGES) {
          let ship: ShipmentDoc | null = null;
          try { ship = extractSingleDoc<ShipmentDoc>(await txDb.collection(COLLECTIONS.SHIPMENTS).doc(shipmentId(id)).get(), shipmentId(id), COLLECTIONS.SHIPMENTS); }
          catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
          assertPackageShipmentInvariant(next as unknown as OrderPackageDoc, ship);
        } else if (col === COLLECTIONS.SHIPMENTS) {
          await this.verifyShipmentWriteStandalone(txDb, next);
        }
      }
      await this.writeDoc(txDb, col, stripId(next), id);
      if (this.isTransaction) {
        this.recordTxPre(col, id, current);
        this.recordTxPost(col, id, next);
      }
      return { updated: true, doc: next };
    };
    return this.isTransaction ? this.serializeIfTx(() => exec(this.db)) : this.runTransactionWithRetry(exec);
  }
  atomicUpdate<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    id: DbWriteId<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, Id>,
    guard: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    mutate: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>,
  ): Promise<{ updated: boolean; doc: ([T] extends [never] ? CollectionDocMap[C] : T) | null }> {
    return this.atomicUpdateRaw<[T] extends [never] ? CollectionDocMap[C] : T>(col, id, guard, mutate);
  }
  private async removeRaw(col: CollectionName, id: string): Promise<boolean> {
    if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `Append-only collection "${col}" forbids remove`, { col, id });
    if (STATE_MACHINE_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `State-machine collection "${col}" forbids remove`, { col, id });
    assertSafeDocId(id, col);
    assertConfigLeaseWriteAllowed(col, id);
    assertWeaverStockWriteAllowed(col, "remove");
    if (!this.isTransaction && col === COLLECTIONS.WEAVER_ACCOUNTS) {
      throw new AppError(ERROR_CODES.INVARIANT_CAGE_TRIPPED, `Direct remove on "${col}" outside transaction is forbidden`, { col, id });
    }
    if (this.isTransaction && CAGE_CONTROLLED_COLLECTIONS.has(col)) {
      await this.ensureTxPreRead(col, id);
    }
    return this.serializeIfTx(async () => {
      try {
        const res = await this.db.collection(col).doc(id).remove();
        const removed = (typeof res?.deleted === "number" ? res.deleted : (res?.stats?.removed ?? 0)) > 0;
        if (removed) this.recordTxPost(col, id, null);
        return removed;
      }
      catch (err: unknown) { if (isDocNotFoundError(err)) return false; throw err; }
    });
  }
  remove<C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: C,
    id: DbWriteId<NoInfer<C>, Id>,
  ): Promise<boolean> {
    return this.removeRaw(col, id);
  }
  async transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> {
    if (this.isTransaction) return fn(this as unknown as TxDbAdapter);
    return this.runTransactionWithRetry(async (tx) => {
      const adapter = new WxCloudDbAdapter(tx, true, this.sdkFlavor);
      const res = await fn(adapter as unknown as TxDbAdapter);
      await adapter.verifyTxCommitInvariants();
      return res;
    });
  }
}
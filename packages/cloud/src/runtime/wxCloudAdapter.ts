import { AppError, COLLECTIONS, ERROR_CODES, assertPackageShipmentInvariant, assertSafeDocId, type CollectionIdBrandMap, type CollectionName, type OrderPackageDoc, type ShipmentDoc, type WeaverStockDoc, type AcceptEntityId } from "@wxtz/shared";
import { shipmentId, weaverStockId } from "../kit/ids.ts";
import {
  APPEND_ONLY_COLLECTIONS, STATE_MACHINE_COLLECTIONS, TX_QUERY_FORBIDDEN_MSG, assertConfigLeaseWriteAllowed, assertIndexedFindWhere,
  assertStateMachineAtomicUpdateAllowed, assertUniversalSingleDocInvariant, assertWeaverStockWriteAllowed, compareByOrderField,
  deepFreeze, isRetryableTxConflictError, matchesDbFilter, type BaseDoc, type CollectionDocMap, type CollectionForDoc,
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
const errorText = (err: unknown): string => `${typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : ""} ${err instanceof Error ? err.message : String(err)}`;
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
function extractSingleDoc<T extends BaseDoc>(res: { data?: unknown } | null | undefined, id: string): T | null {
  if (!res || res.data === undefined || res.data === null) return null;
  const first = Array.isArray(res.data) ? res.data[0] : res.data;
  return first && typeof first === "object" ? ({ ...decodeTcbDoc(first as Record<string, unknown>), _id: id } as T) : null;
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
  private readonly txTouchedPkgIds = new Set<string>();
  private readonly txWrittenPkgs = new Map<string, OrderPackageDoc>();
  private readonly txWrittenShips = new Map<string, ShipmentDoc>();
  private readonly txWrittenShipsById = new Map<string, ShipmentDoc>();
  private readonly txDeletedPkgs = new Set<string>();
  private readonly txDeletedShips = new Set<string>();
  constructor(db: CloudDatabaseLike, inTransaction = false, sdkFlavor: CloudSdkFlavor = "wx") {
    this.db = db; this.isTransaction = inTransaction; this.sdkFlavor = sdkFlavor;
  }
  private trackTxWrite(col: CollectionName, id: string, doc: Record<string, unknown>): void {
    if (!this.isTransaction) return;
    if (col === COLLECTIONS.ORDER_PACKAGES) {
      this.txDeletedPkgs.delete(id);
      this.txTouchedPkgIds.add(id);
      this.txWrittenPkgs.set(id, { ...doc, _id: id } as unknown as OrderPackageDoc);
    } else if (col === COLLECTIONS.SHIPMENTS) {
      const ship = { ...doc, _id: id } as unknown as ShipmentDoc;
      this.txWrittenShipsById.set(id, ship);
      const pid = ship.packageId || (id.startsWith("ship_") ? id.slice(5) : "");
      if (pid) {
        this.txDeletedShips.delete(pid);
        this.txTouchedPkgIds.add(pid);
        this.txWrittenShips.set(pid, ship);
      }
    }
  }
  private trackTxRemove(col: CollectionName, id: string): void {
    if (!this.isTransaction) return;
    if (col === COLLECTIONS.ORDER_PACKAGES) {
      this.txWrittenPkgs.delete(id);
      this.txDeletedPkgs.add(id);
      this.txTouchedPkgIds.add(id);
    } else if (col === COLLECTIONS.SHIPMENTS) {
      this.txWrittenShipsById.delete(id);
      const pid = id.startsWith("ship_") ? id.slice(5) : "";
      if (pid) {
        this.txWrittenShips.delete(pid);
        this.txDeletedShips.add(pid);
        this.txTouchedPkgIds.add(pid);
      }
    }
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
    try { pkg = extractSingleDoc<OrderPackageDoc>(await targetDb.collection(COLLECTIONS.ORDER_PACKAGES).doc(ship.packageId).get(), ship.packageId); }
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
  private async verifyTxProductInvariants(): Promise<void> {
    if (!this.isTransaction) return;
    for (const [shipId, ship] of this.txWrittenShipsById) {
      if (typeof ship.packageId !== "string" || ship.packageId.length === 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Shipment ${shipId} missing packageId`, { shipmentId: shipId });
      }
      assertSafeDocId(ship.packageId, COLLECTIONS.ORDER_PACKAGES);
      const expectedId = shipmentId(ship.packageId);
      if (shipId !== expectedId) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `Non-canonical ShipmentId "${shipId}" for package "${ship.packageId}" (expected "${expectedId}")`,
          { shipmentId: shipId, packageId: ship.packageId, expectedId },
        );
      }
      const pkg = this.txDeletedPkgs.has(ship.packageId) ? null : (this.txWrittenPkgs.get(ship.packageId) ?? await this.getRaw<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, ship.packageId));
      if (!pkg) {
        throw new AppError(
          ERROR_CODES.INVALID_STATE_TRANSITION,
          `Orphan shipment "${shipId}" references missing package "${ship.packageId}"`,
          { shipmentId: shipId, packageId: ship.packageId },
        );
      }
    }
    if (this.txTouchedPkgIds.size === 0) return;
    for (const pkgId of this.txTouchedPkgIds) {
      const pkg = this.txDeletedPkgs.has(pkgId) ? null : (this.txWrittenPkgs.get(pkgId) ?? await this.getRaw<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId));
      if (!pkg) continue;
      const expectedShipId = shipmentId(pkgId);
      const ship = this.txDeletedShips.has(pkgId) ? null : (this.txWrittenShips.get(pkgId) ?? await this.getRaw<ShipmentDoc>(COLLECTIONS.SHIPMENTS, expectedShipId));
      if (ship && ship._id !== expectedShipId) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          `Non-canonical ShipmentId "${ship._id}" for package "${pkgId}" (expected "${expectedShipId}")`,
          { shipmentId: ship._id, packageId: pkgId, expectedId: expectedShipId },
        );
      }
      if (!ship && typeof this.db.collection === "function") {
        const q = this.db.collection(COLLECTIONS.SHIPMENTS).where({ packageId: pkgId });
        if (q && typeof q.limit === "function") {
          const rows = (await q.limit(5).get()).data ?? [];
          for (const raw of rows) {
            if (raw && typeof raw === "object") {
              const decoded = decodeTcbDoc(raw as Record<string, unknown>);
              const foundId = typeof decoded._id === "string" ? decoded._id : "";
              if (foundId && foundId !== expectedShipId) {
                throw new AppError(
                  ERROR_CODES.VALIDATION_ERROR,
                  `Non-canonical ShipmentId "${foundId}" for package "${pkgId}" (expected "${expectedShipId}")`,
                  { shipmentId: foundId, packageId: pkgId, expectedId: expectedShipId },
                );
              }
            }
          }
        }
      }
      assertPackageShipmentInvariant(pkg, ship);
    }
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
      try { return extractSingleDoc<T>(await this.db.collection(col).doc(id).get(), id); }
      catch (err: unknown) { if (isDocNotFoundError(err)) return null; throw err; }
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
  private async paginateWhere<T extends BaseDoc>(col: CollectionName, whereQuery: Record<string, unknown>, predicate?: (doc: T) => boolean, options?: DbFindWhereOptions, hasClientRefine = false): Promise<T[]> {
    const limit = options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];
    const out: T[] = [], pageSize = this.sdkFlavor === "tcb" ? 500 : 100;
    let baseQuery = this.db.collection(col).where(whereQuery);
    const hasNativeOrderBy = typeof baseQuery.orderBy === "function", canShortCircuit = limit !== undefined && (!options?.orderBy || hasNativeOrderBy), cmd = this.db.command;
    const collectBatch = (batch: unknown[]): { hitLimit: boolean; pageLastId?: string } => {
      let pageLastId: string | undefined;
      for (const raw of batch) {
        const doc = (raw && typeof raw === "object" ? decodeTcbDoc(raw as Record<string, unknown>) : raw) as T;
        if (typeof doc?._id === "string") pageLastId = doc._id;
        if (!predicate || predicate(doc)) { out.push(doc); if (canShortCircuit && out.length >= limit!) return { hitLimit: true, pageLastId }; }
      }
      return { hitLimit: false, pageLastId };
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
    if (options?.orderBy && hasNativeOrderBy) baseQuery = baseQuery.orderBy!(this.sdkFlavor === "tcb" && options.orderBy.field === "code" ? TCB_ESCAPED_CODE_KEY : options.orderBy.field, options.orderBy.direction);
    else if (!options?.orderBy && hasNativeOrderBy && typeof baseQuery.skip === "function" && (limit === undefined || limit > pageSize)) baseQuery = baseQuery.orderBy!("_id", "asc");
    if (typeof baseQuery.skip === "function") {
      for (let offset = 0; ;) {
        const take = nextTake(); if (take <= 0) break;
        const batch = (await baseQuery.skip(offset).limit(take).get()).data ?? [];
        if (collectBatch(batch).hitLimit || batch.length < take) break;
        offset += batch.length;
      }
    } else collectBatch((await baseQuery.limit(Number.MAX_SAFE_INTEGER).get()).data ?? []);
    if (options?.orderBy && !hasNativeOrderBy && out.length > 1) out.sort((a, b) => compareByOrderField(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, options.orderBy!));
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
          if (options?.orderBy && merged.length > 1) merged.sort((a, b) => compareByOrderField(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, options.orderBy!));
          return options?.limit !== undefined && Number.isFinite(options.limit) ? merged.slice(0, Math.max(0, Math.floor(options.limit))) : merged;
        }
        normalizedFilter = { ...(normalizedFilter ?? filter), [k]: { $in: uniqueVals } };
      }
    }
    const effectiveFilter: DbFilter = normalizedFilter ?? filter, cloudQuery = this.buildCloudQuery(effectiveFilter);
    if (cloudQuery === null) return [];
    return this.paginateWhere<T>(col, cloudQuery, (doc) => matchesDbFilter(doc as unknown as Record<string, unknown>, effectiveFilter) && (!refine || refine(doc)), options, Boolean(refine));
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
    if (!this.isTransaction) {
      if (col === COLLECTIONS.ORDER_PACKAGES) {
        let ship: ShipmentDoc | null = null;
        try { ship = extractSingleDoc<ShipmentDoc>(await this.db.collection(COLLECTIONS.SHIPMENTS).doc(shipmentId(doc._id)).get(), shipmentId(doc._id)); }
        catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
        assertPackageShipmentInvariant(doc as OrderPackageDoc, ship);
      } else if (col === COLLECTIONS.SHIPMENTS) {
        await this.verifyShipmentWriteStandalone(this.db, doc);
      }
    }
    return this.serializeIfTx(async () => {
      try {
        await this.writeDoc(this.db, col, doc as unknown as Record<string, unknown>);
        this.trackTxWrite(col, doc._id, doc as unknown as Record<string, unknown>);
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
    return this.serializeIfTx(async () => {
      await this.writeDoc(this.db, col, stripId(doc), doc._id);
      this.trackTxWrite(col, doc._id, doc as unknown as Record<string, unknown>);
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
      try { current = extractSingleDoc<T>(await txDb.collection(col).doc(id).get(), id); } catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
      if (!current) return { updated: false, doc: null };
      const frozenCurrent = deepFreeze(structuredClone(current));
      if (!guard(frozenCurrent)) return { updated: false, doc: structuredClone(current) };
      const next = mutate(structuredClone(current));
      if (next._id !== id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot mutate _id on ${col}/${id}`);
      assertStateMachineAtomicUpdateAllowed(col, frozenCurrent, next);
      assertCanonicalWeaverStockDoc(col, next);
      assertUniversalSingleDocInvariant(col, next, frozenCurrent);
      if (!this.isTransaction) {
        if (col === COLLECTIONS.ORDER_PACKAGES) {
          let ship: ShipmentDoc | null = null;
          try { ship = extractSingleDoc<ShipmentDoc>(await txDb.collection(COLLECTIONS.SHIPMENTS).doc(shipmentId(id)).get(), shipmentId(id)); }
          catch (err: unknown) { if (!isDocNotFoundError(err)) throw err; }
          assertPackageShipmentInvariant(next as unknown as OrderPackageDoc, ship);
        } else if (col === COLLECTIONS.SHIPMENTS) {
          await this.verifyShipmentWriteStandalone(txDb, next);
        }
      }
      await this.writeDoc(txDb, col, stripId(next), id);
      if (this.isTransaction) this.trackTxWrite(col, id, next as unknown as Record<string, unknown>);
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
    return this.serializeIfTx(async () => {
      try {
        const res = await this.db.collection(col).doc(id).remove();
        const removed = (typeof res?.deleted === "number" ? res.deleted : (res?.stats?.removed ?? 0)) > 0;
        if (removed) this.trackTxRemove(col, id);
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
      await adapter.verifyTxProductInvariants();
      return res;
    });
  }
}
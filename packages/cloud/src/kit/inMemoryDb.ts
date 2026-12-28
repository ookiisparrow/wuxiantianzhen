import {
  AppError,
  COLLECTIONS,
  ERROR_CODES,
  assertPackageShipmentInvariant,
  assertSafeDocId,
  type AcceptEntityId,
  type BagStickerDoc,
  type CollectionIdBrandMap,
  type CollectionName,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type TicketDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  APPEND_ONLY_COLLECTIONS,
  STATE_MACHINE_COLLECTIONS,
  TX_QUERY_FORBIDDEN_MSG,
  assertConfigLeaseWriteAllowed,
  assertIndexedFindWhere,
  assertStateMachineAtomicUpdateAllowed,
  assertUniversalSingleDocInvariant,
  assertWeaverStockWriteAllowed,
  cloneAndStripUndefined,
  compareByOrderField,
  compileDbFilter,
  deepFreeze,
  getOrCreateMap,
  matchesCompiledFilter,
  type BaseDoc,
  type CollectionDocMap,
  type CollectionForDoc,
  type DbAdapter,
  type DbFilter,
  type DbFindWhereOptions,
  type DbWriteDoc,
  type DbWriteId,
  type ExactTypedDbFilter,
  type PuttableCollectionForDoc,
  type PuttableCollectionName,
  type TxDbAdapter,
  type TypedDbFilter,
} from "./db.ts";
import { assertWorldInvariantsSync, type WorldCollectionsSnapshot, type WorldInvariantOptions } from "./worldInvariants.ts";

interface SingleDocOps { read(col: CollectionName, id: string): BaseDoc | null; write(col: CollectionName, id: string, doc: BaseDoc): void; del(col: CollectionName, id: string): boolean }
class MemoryDocBase {
  protected readonly ops: SingleDocOps;
  constructor(ops: SingleDocOps) { this.ops = ops; }
  protected async getDoc<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    assertSafeDocId(id, col);
    const doc = this.ops.read(col, id);
    return doc ? structuredClone(doc as T) : null;
  }
  protected async insertDoc<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    assertSafeDocId(doc._id, col);
    assertConfigLeaseWriteAllowed(col, doc._id);
    if (this.ops.read(col, doc._id) !== null) return { inserted: false };
    this.ops.write(col, doc._id, cloneAndStripUndefined(doc));
    return { inserted: true };
  }
  protected async putDoc<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `Append-only collection "${col}" forbids put`, { col });
    if (STATE_MACHINE_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `State-machine collection "${col}" forbids put`, { col });
    assertWeaverStockWriteAllowed(col, "put");
    assertSafeDocId(doc._id, col);
    assertConfigLeaseWriteAllowed(col, doc._id);
    this.ops.write(col, doc._id, cloneAndStripUndefined(doc));
  }
  protected async atomicUpdateDoc<T extends BaseDoc>(col: CollectionName, id: string, guard: (c: T) => boolean, mutate: (c: T) => T): Promise<{ updated: boolean; doc: T | null }> {
    if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `Append-only collection "${col}" forbids atomicUpdate`, { col, id });
    assertWeaverStockWriteAllowed(col, "atomicUpdate");
    assertSafeDocId(id, col);
    assertConfigLeaseWriteAllowed(col, id);
    const existing = this.ops.read(col, id) as T | null;
    if (!existing) return { updated: false, doc: null };
    if (!guard(deepFreeze(structuredClone(existing)))) return { updated: false, doc: structuredClone(existing) };
    const next = mutate(structuredClone(existing));
    if (next._id !== id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot change _id during atomicUpdate (${id} -> ${next._id})`);
    assertStateMachineAtomicUpdateAllowed(col, existing, next);
    const stored = cloneAndStripUndefined(next);
    this.ops.write(col, id, stored);
    return { updated: true, doc: structuredClone(stored) };
  }
  protected async removeDoc(col: CollectionName, id: string): Promise<boolean> {
    if (APPEND_ONLY_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `Append-only collection "${col}" forbids remove`, { col, id });
    if (STATE_MACHINE_COLLECTIONS.has(col)) throw new AppError(ERROR_CODES.FORBIDDEN, `State-machine collection "${col}" forbids remove`, { col, id });
    assertWeaverStockWriteAllowed(col, "remove");
    assertSafeDocId(id, col);
    assertConfigLeaseWriteAllowed(col, id);
    return this.ops.del(col, id);
  }
}
const WORLD_INVARIANT_COLLECTIONS: ReadonlySet<CollectionName> = new Set<CollectionName>([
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
  COLLECTIONS.TICKETS,
]);
export interface InMemoryDbOptions {
  enforceWorldInvariants?: boolean;
  worldInvariantOptions?: WorldInvariantOptions;
}
function collectWithOverlay<T extends BaseDoc>(
  store: Map<CollectionName, Map<string, BaseDoc>>,
  col: CollectionName,
  overlay: Map<CollectionName, Map<string, BaseDoc | null>> | undefined,
  singleCol: CollectionName | undefined,
  singleId: string | undefined,
  singleVal: BaseDoc | null | undefined,
  filterFn?: (doc: T) => boolean,
): T[] {
  const bucket = store.get(col);
  const stagedBucket = overlay?.get(col);
  const singleMatch = singleCol === col && singleId !== undefined;
  const out: T[] = [];
  if (bucket) {
    for (const [id, doc] of bucket) {
      if (singleMatch && id === singleId) continue;
      if (stagedBucket?.has(id)) continue;
      const typed = doc as T;
      if (!filterFn || filterFn(typed)) out.push(typed);
    }
  }
  if (stagedBucket) {
    for (const [, val] of stagedBucket) {
      if (val === null) continue;
      const typed = val as T;
      if (!filterFn || filterFn(typed)) out.push(typed);
    }
  }
  if (singleMatch && singleVal !== null && singleVal !== undefined) {
    const typed = singleVal as T;
    if (!filterFn || filterFn(typed)) out.push(typed);
  }
  return out;
}
function buildWorldSnapshotFromStore(
  store: Map<CollectionName, Map<string, BaseDoc>>,
  overlay?: Map<CollectionName, Map<string, BaseDoc | null>>,
  singleCol?: CollectionName,
  singleId?: string,
  singleVal?: BaseDoc | null,
): WorldCollectionsSnapshot {
  return {
    ledgerEntries: collectWithOverlay<LedgerEntryDoc>(store, COLLECTIONS.LEDGER_ENTRIES, overlay, singleCol, singleId, singleVal),
    weaverAccounts: collectWithOverlay<WeaverAccountDoc>(store, COLLECTIONS.WEAVER_ACCOUNTS, overlay, singleCol, singleId, singleVal),
    settlementBatches: collectWithOverlay<SettlementBatchDoc>(store, COLLECTIONS.SETTLEMENT_BATCHES, overlay, singleCol, singleId, singleVal),
    stocks: collectWithOverlay<WeaverStockDoc>(store, COLLECTIONS.WEAVER_STOCK, overlay, singleCol, singleId, singleVal),
    orders: collectWithOverlay<OrderDoc>(store, COLLECTIONS.ORDERS, overlay, singleCol, singleId, singleVal),
    packages: collectWithOverlay<OrderPackageDoc>(store, COLLECTIONS.ORDER_PACKAGES, overlay, singleCol, singleId, singleVal),
    externalIndices: collectWithOverlay<ExternalOrderIndexDoc>(store, COLLECTIONS.EXTERNAL_ORDER_INDEX, overlay, singleCol, singleId, singleVal),
    shipments: collectWithOverlay<ShipmentDoc>(store, COLLECTIONS.SHIPMENTS, overlay, singleCol, singleId, singleVal),
    offers: collectWithOverlay<DispatchOfferDoc>(store, COLLECTIONS.DISPATCH_OFFERS, overlay, singleCol, singleId, singleVal),
    stickers: collectWithOverlay<BagStickerDoc>(store, COLLECTIONS.BAG_STICKERS, overlay, singleCol, singleId, singleVal),
    openTickets: collectWithOverlay<TicketDoc>(store, COLLECTIONS.TICKETS, overlay, singleCol, singleId, singleVal, (t) => t.status === "open" || t.status === "processing"),
  };
}
class TxMemoryView extends MemoryDocBase implements TxDbAdapter {
  readonly isTransaction = true as const;
  private readonly parentStore: Map<CollectionName, Map<string, BaseDoc>>;
  private readonly getVersion: (col: CollectionName, id: string) => number;
  private readonly bumpVersion: (col: CollectionName, id: string) => void;
  private readonly beforeCommit?: (staged: Map<CollectionName, Map<string, BaseDoc | null>>) => void;
  private readonly staged = new Map<CollectionName, Map<string, BaseDoc | null>>();
  private readonly readVersions = new Map<CollectionName, Map<string, number>>();
  constructor(
    parentStore: Map<CollectionName, Map<string, BaseDoc>>,
    getVersion: (c: CollectionName, id: string) => number,
    bumpVersion: (c: CollectionName, id: string) => void,
    beforeCommit?: (staged: Map<CollectionName, Map<string, BaseDoc | null>>) => void,
  ) {
    super({
      read: (col, id) => this.readCurrent(col, id),
      write: (col, id, doc) => getOrCreateMap(this.staged, col).set(id, doc),
      del: (col, id) => { const existed = this.readCurrent(col, id) !== null; getOrCreateMap(this.staged, col).set(id, null); return existed; },
    });
    this.parentStore = parentStore; this.getVersion = getVersion; this.bumpVersion = bumpVersion; this.beforeCommit = beforeCommit;
  }
  private readCurrent(col: CollectionName, id: string): BaseDoc | null {
    const sb = this.staged.get(col);
    if (sb?.has(id)) return sb.get(id) ?? null;
    const rv = getOrCreateMap(this.readVersions, col);
    if (!rv.has(id)) rv.set(id, this.getVersion(col, id));
    return this.parentStore.get(col)?.get(id) ?? null;
  }
  get<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    id: AcceptEntityId<CollectionIdBrandMap[NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>]>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T) | null> {
    return this.getDoc<[T] extends [never] ? CollectionDocMap[C] : T>(col, id);
  }
  insert<T extends BaseDoc = never, C extends CollectionName = CollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<{ inserted: boolean }> {
    return this.insertDoc(col, doc as [T] extends [never] ? CollectionDocMap[C] : T);
  }
  put<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<void> {
    return this.putDoc(col, doc as [T] extends [never] ? CollectionDocMap[C] : T);
  }
  atomicUpdate<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    id: DbWriteId<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, Id>,
    guard: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    mutate: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>,
  ): Promise<{ updated: boolean; doc: ([T] extends [never] ? CollectionDocMap[C] : T) | null }> {
    return this.atomicUpdateDoc<[T] extends [never] ? CollectionDocMap[C] : T>(col, id, guard, mutate);
  }
  remove<C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: C,
    id: DbWriteId<NoInfer<C>, Id>,
  ): Promise<boolean> {
    return this.removeDoc(col, id);
  }
  async find<T extends BaseDoc>(): Promise<T[]> { throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG); }
  async findWhere<T extends BaseDoc>(): Promise<T[]> { throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG); }
  async transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> { return fn(this); }
  commitToParent(): void {
    for (const [col, rv] of this.readVersions) {
      for (const [id, expectedVer] of rv) {
        if (this.getVersion(col, id) !== expectedVer) throw new AppError(ERROR_CODES.CAS_CONFLICT, `Transaction conflict on ${col}/${id}: document modified concurrently`, { col, id });
      }
    }
    for (const [col, sb] of this.staged) {
      if (col !== COLLECTIONS.WEAVER_STOCK && col !== COLLECTIONS.LEDGER_ENTRIES && col !== COLLECTIONS.ORDER_PACKAGES && col !== COLLECTIONS.WEAVER_ACCOUNTS) continue;
      for (const [id, val] of sb) {
        if (val !== null) assertUniversalSingleDocInvariant(col, val, this.parentStore.get(col)?.get(id) ?? null);
      }
    }
    const touchedPkgIds = new Set<string>();
    const stagedPkgs = this.staged.get(COLLECTIONS.ORDER_PACKAGES);
    if (stagedPkgs) {
      for (const [id, val] of stagedPkgs) if (val !== null) touchedPkgIds.add(id);
    }
    const stagedShips = this.staged.get(COLLECTIONS.SHIPMENTS);
    if (stagedShips) {
      for (const [, val] of stagedShips) {
        if (val !== null && typeof (val as ShipmentDoc).packageId === "string") {
          touchedPkgIds.add((val as ShipmentDoc).packageId);
        }
      }
    }
    if (touchedPkgIds.size > 0) {
      const readPost = <T extends BaseDoc>(col: CollectionName, id: string): T | null => {
        const sb = this.staged.get(col);
        if (sb?.has(id)) return (sb.get(id) ?? null) as T | null;
        return (this.parentStore.get(col)?.get(id) ?? null) as T | null;
      };
      for (const pkgId of touchedPkgIds) {
        const postPkg = readPost<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, pkgId);
        if (!postPkg) continue;
        const postShip = readPost<ShipmentDoc>(COLLECTIONS.SHIPMENTS, `ship_${pkgId}`);
        assertPackageShipmentInvariant(postPkg, postShip);
      }
    }
    if (this.beforeCommit) this.beforeCommit(this.staged);
    for (const [col, sb] of this.staged) {
      const pb = getOrCreateMap(this.parentStore, col);
      for (const [id, val] of sb) {
        if (val === null) pb.delete(id); else pb.set(id, val);
        this.bumpVersion(col, id);
      }
    }
  }
}
export class InMemoryDb extends MemoryDocBase implements DbAdapter {
  private readonly store = new Map<CollectionName, Map<string, BaseDoc>>();
  private readonly versions = new Map<CollectionName, Map<string, number>>();
  private writeSeq = 0;
  private txTail: Promise<void> = Promise.resolve();
  private readonly enforceWorldInvariantsEnabled: boolean;
  private readonly worldInvariantOpts?: WorldInvariantOptions;
  private seedBatchDepth = 0;
  constructor(opts?: InMemoryDbOptions) {
    super({
      read: (col, id) => this.store.get(col)?.get(id) ?? null,
      write: (col, id, doc) => {
        assertUniversalSingleDocInvariant(col, doc, this.store.get(col)?.get(id) ?? null);
        if (this.shouldEnforceWorldInvariants(col)) {
          assertWorldInvariantsSync(buildWorldSnapshotFromStore(this.store, undefined, col, id, doc), this.worldInvariantOpts);
        }
        getOrCreateMap(this.store, col).set(id, doc);
        this.bumpDocVersion(col, id);
      },
      del: (col, id) => {
        const bucket = this.store.get(col);
        if (!bucket || !bucket.has(id)) return false;
        if (this.shouldEnforceWorldInvariants(col)) {
          assertWorldInvariantsSync(buildWorldSnapshotFromStore(this.store, undefined, col, id, null), this.worldInvariantOpts);
        }
        bucket.delete(id);
        this.bumpDocVersion(col, id);
        return true;
      },
    });
    this.enforceWorldInvariantsEnabled = opts?.enforceWorldInvariants ?? true;
    this.worldInvariantOpts = opts?.worldInvariantOptions;
  }
  isEnforcingWorldInvariants(): boolean { return this.enforceWorldInvariantsEnabled; }
  private shouldEnforceWorldInvariants(col: CollectionName): boolean {
    return this.enforceWorldInvariantsEnabled && this.seedBatchDepth === 0 && WORLD_INVARIANT_COLLECTIONS.has(col);
  }
  async seedBatch<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.seedBatchDepth > 0) return await fn();
    const storeSnap = new Map<CollectionName, Map<string, BaseDoc>>();
    for (const [col, bucket] of this.store) storeSnap.set(col, new Map(bucket));
    const versionSnap = new Map<CollectionName, Map<string, number>>();
    for (const [col, bucket] of this.versions) versionSnap.set(col, new Map(bucket));
    const seqSnap = this.writeSeq;
    this.seedBatchDepth = 1;
    try {
      const res = await fn();
      if (this.enforceWorldInvariantsEnabled) {
        assertWorldInvariantsSync(buildWorldSnapshotFromStore(this.store), this.worldInvariantOpts);
      }
      return res;
    } catch (err) {
      this.store.clear();
      for (const [col, bucket] of storeSnap) this.store.set(col, bucket);
      this.versions.clear();
      for (const [col, bucket] of versionSnap) this.versions.set(col, bucket);
      this.writeSeq = seqSnap;
      throw err;
    } finally {
      this.seedBatchDepth = 0;
    }
  }
  private bumpDocVersion(col: CollectionName, id: string): void { getOrCreateMap(this.versions, col).set(id, ++this.writeSeq); }
  get<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    id: AcceptEntityId<CollectionIdBrandMap[NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>]>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T) | null> {
    return this.getDoc<[T] extends [never] ? CollectionDocMap[C] : T>(col, id);
  }
  insert<T extends BaseDoc = never, C extends CollectionName = CollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<{ inserted: boolean }> {
    return this.insertDoc(col, doc as [T] extends [never] ? CollectionDocMap[C] : T);
  }
  put<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<void> {
    return this.putDoc(col, doc as [T] extends [never] ? CollectionDocMap[C] : T);
  }
  atomicUpdate<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    id: DbWriteId<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, Id>,
    guard: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    mutate: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>,
  ): Promise<{ updated: boolean; doc: ([T] extends [never] ? CollectionDocMap[C] : T) | null }> {
    return this.atomicUpdateDoc<[T] extends [never] ? CollectionDocMap[C] : T>(col, id, guard, mutate);
  }
  remove<C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: C,
    id: DbWriteId<NoInfer<C>, Id>,
  ): Promise<boolean> {
    return this.removeDoc(col, id);
  }
  async find<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    predicate: (doc: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]> {
    type Doc = [T] extends [never] ? CollectionDocMap[C] : T;
    const b = this.store.get(col);
    if (!b || b.size === 0) return [];
    const out: Doc[] = [];
    for (const doc of b.values()) if (predicate(deepFreeze(structuredClone(doc as Doc)))) out.push(structuredClone(doc as Doc));
    return out;
  }
  async findWhere<
    T extends BaseDoc = never,
    C extends CollectionName = CollectionName,
    F extends TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>> = TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  >(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    filter: ExactTypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, F>,
    refine?: (doc: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    options?: DbFindWhereOptions<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]> {
    type Doc = [T] extends [never] ? CollectionDocMap[C] : T;
    const rawFilter = filter as DbFilter;
    assertIndexedFindWhere(col, rawFilter, options);
    const b = this.store.get(col);
    if (!b || b.size === 0) return [];
    const limit = options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];
    const compiled = compileDbFilter(rawFilter);
    if (compiled.impossible) return [];
    const idCond = rawFilter._id;
    let candidates: Iterable<BaseDoc>;
    if (typeof idCond === "string") { const d = b.get(idCond); candidates = d ? [d] : []; }
    else if (idCond && typeof idCond === "object" && "$in" in idCond && Array.isArray(idCond.$in)) {
      candidates = [...new Set(idCond.$in.filter((x): x is string => typeof x === "string"))].map((id) => b.get(id)).filter((d): d is BaseDoc => Boolean(d));
    } else candidates = b.values();
    const orderBy = options?.orderBy, canShortCircuit = limit !== undefined && !orderBy, matched: Doc[] = [];
    for (const doc of candidates) {
      if (!matchesCompiledFilter(doc as unknown as Record<string, unknown>, compiled)) continue;
      if (refine && !refine(deepFreeze(structuredClone(doc as Doc)))) continue;
      matched.push(doc as Doc);
      if (canShortCircuit && matched.length >= limit!) break;
    }
    if (orderBy && matched.length > 1) matched.sort((x, y) => compareByOrderField(x as unknown as Record<string, unknown>, y as unknown as Record<string, unknown>, orderBy));
    return (limit !== undefined && matched.length > limit ? matched.slice(0, limit) : matched).map((d) => structuredClone(d));
  }
  async transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((r) => { release = r; });
    await prev;
    const txView = new TxMemoryView(
      this.store,
      (c, id) => this.versions.get(c)?.get(id) ?? 0,
      (c, id) => this.bumpDocVersion(c, id),
      (staged) => {
        if (!this.enforceWorldInvariantsEnabled || this.seedBatchDepth > 0) return;
        let touchesWorld = false;
        for (const col of staged.keys()) {
          if (WORLD_INVARIANT_COLLECTIONS.has(col)) { touchesWorld = true; break; }
        }
        if (!touchesWorld) return;
        assertWorldInvariantsSync(buildWorldSnapshotFromStore(this.store, staged), this.worldInvariantOpts);
      },
    );
    try { const result = await fn(txView); txView.commitToParent(); return result; }
    finally { release(); }
  }
}

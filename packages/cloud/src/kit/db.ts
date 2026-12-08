import { AppError, ERROR_CODES, type CollectionName } from "@wxtz/shared";
import { runBounded } from "./concurrency.ts";

export interface BaseDoc { _id: string }
export type DbPrimitive = string | number | boolean;
export interface DbRangeCondition { readonly $gt?: number; readonly $gte?: number; readonly $lt?: number; readonly $lte?: number }
export type DbFilterCondition = DbPrimitive | { readonly $in: readonly DbPrimitive[] } | DbRangeCondition;
export type DbFilter = Readonly<Record<string, DbFilterCondition | undefined>>;
export interface DbOrderBy { readonly field: string; readonly direction: "asc" | "desc" }
export interface DbFindWhereOptions { readonly limit?: number; readonly orderBy?: DbOrderBy }

export const TX_QUERY_FORBIDDEN_MSG =
  "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate";

type CompiledCondition =
  | { kind: "eq"; value: DbPrimitive }
  | { kind: "in"; has: (v: unknown) => boolean }
  | { kind: "range"; gt?: number; gte?: number; lt?: number; lte?: number };

interface CompiledFilter {
  impossible: boolean;
  entries: Array<{ key: string; cond: CompiledCondition }>;
}

function compileDbFilter(filter: DbFilter): CompiledFilter {
  const entries: Array<{ key: string; cond: CompiledCondition }> = [];
  for (const [key, cond] of Object.entries(filter)) {
    if (cond === undefined) continue;
    if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
      entries.push({ key, cond: { kind: "eq", value: cond } });
    } else if ("$in" in cond && Array.isArray(cond.$in)) {
      if (cond.$in.length === 0) return { impossible: true, entries: [] };
      const vals = cond.$in;
      const set = vals.length >= 4 ? new Set(vals) : null;
      entries.push({
        key,
        cond: { kind: "in", has: set ? (v) => set.has(v as DbPrimitive) : (v) => vals.includes(v as DbPrimitive) },
      });
    } else {
      const r = cond as DbRangeCondition;
      entries.push({ key, cond: { kind: "range", gt: r.$gt, gte: r.$gte, lt: r.$lt, lte: r.$lte } });
    }
  }
  return { impossible: false, entries };
}

function matchesCompiledFilter(doc: Record<string, unknown>, compiled: CompiledFilter): boolean {
  if (compiled.impossible) return false;
  for (const { key, cond } of compiled.entries) {
    const val = doc[key];
    if (cond.kind === "eq") {
      if (Array.isArray(val) ? !val.includes(cond.value) : val !== cond.value) return false;
    } else if (cond.kind === "in") {
      if (Array.isArray(val) ? !val.some(cond.has) : !cond.has(val)) return false;
    } else {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      if (cond.gt !== undefined && !(val > cond.gt)) return false;
      if (cond.gte !== undefined && !(val >= cond.gte)) return false;
      if (cond.lt !== undefined && !(val < cond.lt)) return false;
      if (cond.lte !== undefined && !(val <= cond.lte)) return false;
    }
  }
  return true;
}

export function matchesDbFilter(doc: Record<string, unknown>, filter: DbFilter): boolean {
  return matchesCompiledFilter(doc, compileDbFilter(filter));
}

export function compareByOrderField(a: Record<string, unknown>, b: Record<string, unknown>, orderBy: DbOrderBy): number {
  const va = a[orderBy.field];
  const vb = b[orderBy.field];
  if (va === vb) return 0;
  if (va === undefined || va === null) return 1;
  if (vb === undefined || vb === null) return -1;
  const cmp =
    typeof va === "number" && typeof vb === "number"
      ? va - vb
      : String(va) < String(vb) ? -1 : String(va) > String(vb) ? 1 : 0;
  return orderBy.direction === "desc" ? -cmp : cmp;
}

export interface DbAdapter {
  readonly isTransaction?: boolean;
  get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null>;
  find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]>;
  findWhere<T extends BaseDoc>(
    col: CollectionName,
    filter: DbFilter,
    refine?: (doc: T) => boolean,
    options?: DbFindWhereOptions,
  ): Promise<T[]>;
  insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }>;
  put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void>;
  atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }>;
  remove(col: CollectionName, id: string): Promise<boolean>;
  transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T>;
}

const DEFAULT_CHUNK_SIZE = 100;
const MAX_CHUNK_SIZE = 500;
const CHUNK_CONCURRENCY = 8;

function chunkArray<T>(items: readonly T[], chunkSize?: number): T[][] {
  const size =
    chunkSize === undefined || !Number.isFinite(chunkSize)
      ? DEFAULT_CHUNK_SIZE
      : Math.min(MAX_CHUNK_SIZE, Math.max(1, Math.floor(chunkSize)));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}

/** Batch-fetches documents by `_id` using chunked `$in` queries (or `db.get` inside tx / small batches). */
export async function getManyByIds<T extends BaseDoc>(
  db: DbAdapter,
  collection: CollectionName,
  ids: readonly string[],
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<Map<string, T>> {
  const uniqueIds = [...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0))];
  const result = new Map<string, T>();
  if (uniqueIds.length === 0) return result;
  if (db.isTransaction || uniqueIds.length <= 4) {
    for (const doc of await Promise.all(uniqueIds.map((id) => db.get<T>(collection, id)))) {
      if (doc) result.set(doc._id, doc);
    }
    return result;
  }
  const batches = await runBounded(chunkArray(uniqueIds, chunkSize), CHUNK_CONCURRENCY, (chunk) =>
    db.findWhere<T>(collection, { _id: { $in: chunk } }),
  );
  for (const docs of batches) for (const doc of docs) result.set(doc._id, doc);
  return result;
}

/** Executes chunked `$in` queries against `field` (merged & deduplicated by `_id`) within CloudBase `_.in()` limits. */
export async function findWhereChunked<T extends BaseDoc>(
  db: DbAdapter,
  collection: CollectionName,
  field: string,
  values: readonly unknown[],
  extraFilter?: DbFilter,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<T[]> {
  const uniqueValues = [
    ...new Set(
      values.filter(
        (v): v is DbPrimitive =>
          typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)),
      ),
    ),
  ];
  if (uniqueValues.length === 0) return [];
  const batches = await runBounded(chunkArray(uniqueValues, chunkSize), CHUNK_CONCURRENCY, (chunk) =>
    db.findWhere<T>(collection, { ...(extraFilter ?? {}), [field]: { $in: chunk } }),
  );
  const seenIds = new Set<string>();
  const deduped: T[] = [];
  for (const docs of batches) {
    for (const doc of docs) {
      if (seenIds.has(doc._id)) continue;
      seenIds.add(doc._id);
      deduped.push(doc);
    }
  }
  return deduped;
}

function cloneAndStripUndefined<T extends BaseDoc>(doc: T): T {
  const copy = structuredClone(doc) as Record<string, unknown>;
  for (const key of Object.keys(copy)) if (copy[key] === undefined) delete copy[key];
  return copy as T;
}

function getOrCreateMap<K, V>(outer: Map<CollectionName, Map<K, V>>, col: CollectionName): Map<K, V> {
  let inner = outer.get(col);
  if (!inner) outer.set(col, (inner = new Map<K, V>()));
  return inner;
}

interface SingleDocOps {
  read(col: CollectionName, id: string): BaseDoc | null;
  write(col: CollectionName, id: string, doc: BaseDoc): void;
  del(col: CollectionName, id: string): boolean;
}

class MemoryDocBase {
  protected readonly ops: SingleDocOps;
  constructor(ops: SingleDocOps) {
    this.ops = ops;
  }
  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    const doc = this.ops.read(col, id);
    return doc ? structuredClone(doc as T) : null;
  }
  async insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    if (!doc._id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    if (this.ops.read(col, doc._id) !== null) return { inserted: false };
    this.ops.write(col, doc._id, cloneAndStripUndefined(doc));
    return { inserted: true };
  }
  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (!doc._id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    this.ops.write(col, doc._id, cloneAndStripUndefined(doc));
  }
  async atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }> {
    const existing = this.ops.read(col, id) as T | null;
    if (!existing) return { updated: false, doc: null };
    if (!guard(existing)) return { updated: false, doc: structuredClone(existing) };
    const next = mutate(structuredClone(existing));
    if (next._id !== id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot change _id during atomicUpdate (${id} -> ${next._id})`);
    }
    const stored = cloneAndStripUndefined(next);
    this.ops.write(col, id, stored);
    return { updated: true, doc: structuredClone(stored) };
  }
  async remove(col: CollectionName, id: string): Promise<boolean> {
    return this.ops.del(col, id);
  }
}

class TxMemoryView extends MemoryDocBase implements DbAdapter {
  readonly isTransaction = true;
  private readonly parentStore: Map<CollectionName, Map<string, BaseDoc>>;
  private readonly getVersion: (col: CollectionName, id: string) => number;
  private readonly bumpVersion: (col: CollectionName, id: string) => void;
  private readonly staged = new Map<CollectionName, Map<string, BaseDoc | null>>();
  private readonly readVersions = new Map<CollectionName, Map<string, number>>();

  constructor(
    parentStore: Map<CollectionName, Map<string, BaseDoc>>,
    getVersion: (col: CollectionName, id: string) => number,
    bumpVersion: (col: CollectionName, id: string) => void,
  ) {
    super({
      read: (col, id) => this.readCurrent(col, id),
      write: (col, id, doc) => getOrCreateMap(this.staged, col).set(id, doc),
      del: (col, id) => {
        const existed = this.readCurrent(col, id) !== null;
        getOrCreateMap(this.staged, col).set(id, null);
        return existed;
      },
    });
    this.parentStore = parentStore;
    this.getVersion = getVersion;
    this.bumpVersion = bumpVersion;
  }

  private readCurrent(col: CollectionName, id: string): BaseDoc | null {
    const sb = this.staged.get(col);
    if (sb?.has(id)) return sb.get(id) ?? null;
    const rv = getOrCreateMap(this.readVersions, col);
    if (!rv.has(id)) rv.set(id, this.getVersion(col, id));
    return this.parentStore.get(col)?.get(id) ?? null;
  }

  async find<T extends BaseDoc>(): Promise<T[]> {
    throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
  }
  async findWhere<T extends BaseDoc>(): Promise<T[]> {
    throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
  }
  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    return fn(this);
  }

  commitToParent(): void {
    for (const [col, rv] of this.readVersions) {
      for (const [id, expectedVer] of rv) {
        if (this.getVersion(col, id) !== expectedVer) {
          throw new AppError(ERROR_CODES.CAS_CONFLICT, `Transaction conflict on ${col}/${id}: document modified concurrently`, { col, id });
        }
      }
    }
    for (const [col, sb] of this.staged) {
      const pb = getOrCreateMap(this.parentStore, col);
      for (const [id, val] of sb) {
        if (val === null) pb.delete(id);
        else pb.set(id, val);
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

  constructor() {
    super({
      read: (col, id) => this.store.get(col)?.get(id) ?? null,
      write: (col, id, doc) => {
        getOrCreateMap(this.store, col).set(id, doc);
        this.bumpDocVersion(col, id);
      },
      del: (col, id) => {
        const deleted = getOrCreateMap(this.store, col).delete(id);
        if (deleted) this.bumpDocVersion(col, id);
        return deleted;
      },
    });
  }

  private bumpDocVersion(col: CollectionName, id: string): void {
    getOrCreateMap(this.versions, col).set(id, ++this.writeSeq);
  }

  async find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]> {
    const b = this.store.get(col);
    if (!b || b.size === 0) return [];
    const out: T[] = [];
    for (const doc of b.values()) if (predicate(doc as T)) out.push(structuredClone(doc as T));
    return out;
  }

  async findWhere<T extends BaseDoc>(
    col: CollectionName,
    filter: DbFilter,
    refine?: (doc: T) => boolean,
    options?: DbFindWhereOptions,
  ): Promise<T[]> {
    const b = this.store.get(col);
    if (!b || b.size === 0) return [];
    const limit =
      options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];

    const compiled = compileDbFilter(filter);
    if (compiled.impossible) return [];

    const idCond = filter._id;
    let candidates: Iterable<BaseDoc>;
    if (typeof idCond === "string") {
      const d = b.get(idCond);
      candidates = d ? [d] : [];
    } else if (idCond && typeof idCond === "object" && "$in" in idCond && Array.isArray(idCond.$in)) {
      const list: BaseDoc[] = [];
      for (const id of new Set(idCond.$in.filter((x): x is string => typeof x === "string"))) {
        const d = b.get(id);
        if (d) list.push(d);
      }
      candidates = list;
    } else {
      candidates = b.values();
    }

    const orderBy = options?.orderBy;
    const canShortCircuit = limit !== undefined && !orderBy;
    const matched: T[] = [];
    for (const doc of candidates) {
      if (!matchesCompiledFilter(doc as unknown as Record<string, unknown>, compiled)) continue;
      if (refine && !refine(doc as T)) continue;
      matched.push(doc as T);
      if (canShortCircuit && matched.length >= limit!) break;
    }

    if (orderBy && matched.length > 1) {
      matched.sort((x, y) =>
        compareByOrderField(x as unknown as Record<string, unknown>, y as unknown as Record<string, unknown>, orderBy),
      );
    }
    return (limit !== undefined && matched.length > limit ? matched.slice(0, limit) : matched).map((d) => structuredClone(d));
  }

  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    const txView = new TxMemoryView(
      this.store,
      (col, id) => this.versions.get(col)?.get(id) ?? 0,
      (col, id) => this.bumpDocVersion(col, id),
    );
    try {
      const result = await fn(txView);
      txView.commitToParent();
      return result;
    } finally {
      release();
    }
  }
}

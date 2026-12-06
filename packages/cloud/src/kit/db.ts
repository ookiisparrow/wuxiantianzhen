import { AppError, ERROR_CODES, type CollectionName } from "@wxtz/shared";

export interface BaseDoc {
  _id: string;
}

export type DbPrimitive = string | number | boolean;

export interface DbRangeCondition {
  readonly $gt?: number;
  readonly $gte?: number;
  readonly $lt?: number;
  readonly $lte?: number;
}

export type DbFilterCondition =
  | DbPrimitive
  | { readonly $in: readonly DbPrimitive[] }
  | DbRangeCondition;

export type DbFilter = Readonly<Record<string, DbFilterCondition | undefined>>;

export interface DbOrderBy {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

export interface DbFindWhereOptions {
  readonly limit?: number;
  readonly orderBy?: DbOrderBy;
}

type CompiledCondition =
  | { kind: "eq"; value: DbPrimitive }
  | { kind: "in"; values: readonly DbPrimitive[]; valueSet: ReadonlySet<DbPrimitive> | null }
  | { kind: "range"; gt?: number; gte?: number; lt?: number; lte?: number };

interface CompiledFilter {
  impossible: boolean;
  entries: Array<{ key: string; cond: CompiledCondition }>;
}

function compileDbFilter(filter: DbFilter): CompiledFilter {
  const entries: Array<{ key: string; cond: CompiledCondition }> = [];
  for (const key in filter) {
    if (!Object.prototype.hasOwnProperty.call(filter, key)) continue;
    const cond = filter[key];
    if (cond === undefined) continue;
    if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
      entries.push({ key, cond: { kind: "eq", value: cond } });
      continue;
    }
    if ("$in" in cond && Array.isArray(cond.$in)) {
      if (cond.$in.length === 0) {
        return { impossible: true, entries: [] };
      }
      entries.push({
        key,
        cond: {
          kind: "in",
          values: cond.$in,
          valueSet: cond.$in.length >= 4 ? new Set(cond.$in) : null,
        },
      });
      continue;
    }
    const range = cond as DbRangeCondition;
    entries.push({
      key,
      cond: {
        kind: "range",
        gt: range.$gt,
        gte: range.$gte,
        lt: range.$lt,
        lte: range.$lte,
      },
    });
  }
  return { impossible: false, entries };
}

function matchesCompiledFilter(doc: Record<string, unknown>, compiled: CompiledFilter): boolean {
  if (compiled.impossible) return false;
  const { entries } = compiled;
  for (let i = 0; i < entries.length; i++) {
    const { key, cond } = entries[i]!;
    const val = doc[key];
    if (cond.kind === "eq") {
      if (Array.isArray(val)) {
        if (!val.includes(cond.value)) return false;
      } else if (val !== cond.value) {
        return false;
      }
      continue;
    }
    if (cond.kind === "in") {
      if (Array.isArray(val)) {
        const set = cond.valueSet;
        let hit = false;
        if (set) {
          for (let j = 0; j < val.length; j++) {
            if (set.has(val[j] as DbPrimitive)) {
              hit = true;
              break;
            }
          }
        } else {
          for (let j = 0; j < val.length; j++) {
            if (cond.values.includes(val[j] as DbPrimitive)) {
              hit = true;
              break;
            }
          }
        }
        if (!hit) return false;
      } else if (cond.valueSet ? !cond.valueSet.has(val as DbPrimitive) : !cond.values.includes(val as DbPrimitive)) {
        return false;
      }
      continue;
    }
    if (typeof val !== "number" || !Number.isFinite(val)) return false;
    if (cond.gt !== undefined && !(val > cond.gt)) return false;
    if (cond.gte !== undefined && !(val >= cond.gte)) return false;
    if (cond.lt !== undefined && !(val < cond.lt)) return false;
    if (cond.lte !== undefined && !(val <= cond.lte)) return false;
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
  let cmp: number;
  if (typeof va === "number" && typeof vb === "number") {
    cmp = va - vb;
  } else {
    const sa = String(va);
    const sb = String(vb);
    cmp = sa < sb ? -1 : sa > sb ? 1 : 0;
  }
  return orderBy.direction === "desc" ? -cmp : cmp;
}

/**
 * Minimal CloudBase-compatible DB abstraction supporting indexed queries,
 * atomic CAS updates, and deterministic idempotent inserts. Production plugs in
 * wx-server-sdk / @cloudbase/node-sdk; tests run against InMemoryDb with identical concurrency semantics.
 */
export interface DbAdapter {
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
  /**
   * Atomic Compare-And-Swap update on a single document.
   * Only commits if `guard(current)` returns true.
   */
  atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }>;
  remove(col: CollectionName, id: string): Promise<boolean>;
  /**
   * Executes `fn` inside an atomic transaction (re-entrant if already inside one).
   * Rolls back all writes if `fn` throws.
   */
  transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T>;
}

const DEFAULT_CHUNK_SIZE = 100;
const MAX_CHUNK_SIZE = 500;
const CHUNK_CONCURRENCY = 8;

function normalizeChunkSize(chunkSize?: number): number {
  if (chunkSize === undefined || !Number.isFinite(chunkSize)) return DEFAULT_CHUNK_SIZE;
  return Math.min(MAX_CHUNK_SIZE, Math.max(1, Math.floor(chunkSize)));
}

async function runChunked<Item, Res>(
  items: readonly Item[],
  chunkSize: number,
  worker: (chunk: Item[]) => Promise<Res>,
): Promise<Res[]> {
  const chunks: Item[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  const results: Res[] = new Array(chunks.length);
  let cursor = 0;
  const concurrency = Math.min(CHUNK_CONCURRENCY, chunks.length);
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < chunks.length) {
        const idx = cursor++;
        results[idx] = await worker(chunks[idx]!);
      }
    }),
  );
  return results;
}

/**
 * Batch-fetches documents by primary key `_id` using chunked `$in` queries,
 * collapsing N+1 `db.get` loops into O(ceil(N / chunkSize)) indexed queries.
 */
export async function getManyByIds<T extends BaseDoc>(
  db: DbAdapter,
  collection: CollectionName,
  ids: readonly string[],
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<Map<string, T>> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== "string" || raw.length === 0 || seen.has(raw)) continue;
    seen.add(raw);
    uniqueIds.push(raw);
  }
  const result = new Map<string, T>();
  if (uniqueIds.length === 0) return result;
  if (uniqueIds.length === 1) {
    const doc = await db.get<T>(collection, uniqueIds[0]!);
    if (doc) result.set(doc._id, doc);
    return result;
  }

  const size = normalizeChunkSize(chunkSize);
  const batches = await runChunked(uniqueIds, size, (chunk) =>
    db.findWhere<T>(collection, { _id: { $in: chunk } }),
  );
  for (const docs of batches) {
    for (const doc of docs) {
      result.set(doc._id, doc);
    }
  }
  return result;
}

/**
 * Executes chunked `$in` queries against `field` (merged & deduplicated by `_id`),
 * staying safely within CloudBase `_.in()` array size limits.
 */
export async function findWhereChunked<T extends BaseDoc>(
  db: DbAdapter,
  collection: CollectionName,
  field: string,
  values: readonly unknown[],
  extraFilter?: DbFilter,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): Promise<T[]> {
  const uniqueValues: DbPrimitive[] = [];
  const seen = new Set<DbPrimitive>();
  for (const v of values) {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    uniqueValues.push(v);
  }
  if (uniqueValues.length === 0) return [];

  const size = normalizeChunkSize(chunkSize);
  const batches = await runChunked(uniqueValues, size, (chunk) =>
    db.findWhere<T>(collection, {
      ...(extraFilter ?? {}),
      [field]: { $in: chunk },
    }),
  );
  const deduped: T[] = [];
  const seenIds = new Set<string>();
  for (const docs of batches) {
    for (const doc of docs) {
      if (seenIds.has(doc._id)) continue;
      seenIds.add(doc._id);
      deduped.push(doc);
    }
  }
  return deduped;
}

function deepClone<T>(val: T): T {
  return structuredClone(val);
}

const TX_QUERY_FORBIDDEN_MSG =
  "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate";

class TxMemoryView implements DbAdapter {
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
    this.parentStore = parentStore;
    this.getVersion = getVersion;
    this.bumpVersion = bumpVersion;
  }

  private stagedBucket(col: CollectionName): Map<string, BaseDoc | null> {
    let b = this.staged.get(col);
    if (!b) {
      b = new Map<string, BaseDoc | null>();
      this.staged.set(col, b);
    }
    return b;
  }

  private recordReadVersion(col: CollectionName, id: string): void {
    let rv = this.readVersions.get(col);
    if (!rv) {
      rv = new Map<string, number>();
      this.readVersions.set(col, rv);
    }
    if (!rv.has(id)) {
      rv.set(id, this.getVersion(col, id));
    }
  }

  private readCurrent(col: CollectionName, id: string): BaseDoc | null {
    const sb = this.staged.get(col);
    if (sb && sb.has(id)) {
      return sb.get(id) ?? null;
    }
    this.recordReadVersion(col, id);
    return this.parentStore.get(col)?.get(id) ?? null;
  }

  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    const doc = this.readCurrent(col, id);
    return doc ? deepClone(doc as T) : null;
  }

  async find<T extends BaseDoc>(): Promise<T[]> {
    throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
  }

  async findWhere<T extends BaseDoc>(): Promise<T[]> {
    throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
  }

  async insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    if (this.readCurrent(col, doc._id) !== null) {
      return { inserted: false };
    }
    this.stagedBucket(col).set(doc._id, deepClone(doc));
    return { inserted: true };
  }

  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    this.stagedBucket(col).set(doc._id, deepClone(doc));
  }

  async atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }> {
    const existing = this.readCurrent(col, id) as T | null;
    if (!existing) return { updated: false, doc: null };
    if (!guard(existing)) {
      return { updated: false, doc: deepClone(existing) };
    }
    const next = mutate(deepClone(existing));
    if (next._id !== id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot change _id during atomicUpdate (${id} -> ${next._id})`);
    }
    const stored = deepClone(next);
    this.stagedBucket(col).set(id, stored);
    return { updated: true, doc: deepClone(stored) };
  }

  async remove(col: CollectionName, id: string): Promise<boolean> {
    const existed = this.readCurrent(col, id) !== null;
    this.stagedBucket(col).set(id, null);
    return existed;
  }

  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    return fn(this);
  }

  commitToParent(): void {
    // Optimistic concurrency check: abort cleanly if any doc read by this tx was mutated externally mid-flight
    for (const [col, rv] of this.readVersions.entries()) {
      for (const [id, expectedVer] of rv.entries()) {
        if (this.getVersion(col, id) !== expectedVer) {
          throw new AppError(
            ERROR_CODES.CAS_CONFLICT,
            `Transaction conflict on ${col}/${id}: document modified concurrently`,
            { col, id },
          );
        }
      }
    }
    for (const [col, sb] of this.staged.entries()) {
      let pb = this.parentStore.get(col);
      if (!pb) {
        pb = new Map<string, BaseDoc>();
        this.parentStore.set(col, pb);
      }
      for (const [id, val] of sb.entries()) {
        if (val === null) pb.delete(id);
        else pb.set(id, val);
        this.bumpVersion(col, id);
      }
    }
  }
}

export class InMemoryDb implements DbAdapter {
  private readonly store = new Map<CollectionName, Map<string, BaseDoc>>();
  private readonly versions = new Map<CollectionName, Map<string, number>>();
  private writeSeq = 0;
  private txTail: Promise<void> = Promise.resolve();

  private bucket(col: CollectionName): Map<string, BaseDoc> {
    let b = this.store.get(col);
    if (!b) {
      b = new Map<string, BaseDoc>();
      this.store.set(col, b);
    }
    return b;
  }

  private getDocVersion(col: CollectionName, id: string): number {
    return this.versions.get(col)?.get(id) ?? 0;
  }

  private bumpDocVersion(col: CollectionName, id: string): void {
    let vb = this.versions.get(col);
    if (!vb) {
      vb = new Map<string, number>();
      this.versions.set(col, vb);
    }
    vb.set(id, ++this.writeSeq);
  }

  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    const doc = this.store.get(col)?.get(id);
    return doc ? deepClone(doc as T) : null;
  }

  async find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]> {
    const b = this.store.get(col);
    if (!b || b.size === 0) return [];
    const out: T[] = [];
    for (const doc of b.values()) {
      if (predicate(doc as T)) out.push(deepClone(doc as T));
    }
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
    const limit = options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];

    const compiled = compileDbFilter(filter);
    if (compiled.impossible) return [];

    const orderBy = options?.orderBy;
    const canShortCircuit = limit !== undefined && !orderBy;
    const matched: T[] = [];

    // O(1) / O(K) PK fast-path when filtering directly by `_id`
    const idCond = filter._id;
    if (typeof idCond === "string") {
      const doc = b.get(idCond);
      if (doc && matchesCompiledFilter(doc as unknown as Record<string, unknown>, compiled)) {
        if (!refine || refine(doc as T)) {
          matched.push(doc as T);
        }
      }
    } else if (idCond && typeof idCond === "object" && "$in" in idCond && Array.isArray(idCond.$in)) {
      const seen = new Set<string>();
      for (const rawId of idCond.$in) {
        if (typeof rawId !== "string" || seen.has(rawId)) continue;
        seen.add(rawId);
        const doc = b.get(rawId);
        if (!doc) continue;
        if (!matchesCompiledFilter(doc as unknown as Record<string, unknown>, compiled)) continue;
        if (!refine || refine(doc as T)) {
          matched.push(doc as T);
          if (canShortCircuit && matched.length >= limit!) break;
        }
      }
    } else {
      for (const doc of b.values()) {
        if (!matchesCompiledFilter(doc as unknown as Record<string, unknown>, compiled)) continue;
        if (!refine || refine(doc as T)) {
          matched.push(doc as T);
          if (canShortCircuit && matched.length >= limit!) break;
        }
      }
    }

    if (orderBy && matched.length > 1) {
      matched.sort((x, y) =>
        compareByOrderField(
          x as unknown as Record<string, unknown>,
          y as unknown as Record<string, unknown>,
          orderBy,
        ),
      );
    }

    const sliced = limit !== undefined && matched.length > limit ? matched.slice(0, limit) : matched;
    const out = new Array<T>(sliced.length);
    for (let i = 0; i < sliced.length; i++) {
      out[i] = deepClone(sliced[i]!);
    }
    return out;
  }

  async insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    const b = this.bucket(col);
    if (b.has(doc._id)) {
      return { inserted: false };
    }
    b.set(doc._id, deepClone(doc));
    this.bumpDocVersion(col, doc._id);
    return { inserted: true };
  }

  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    this.bucket(col).set(doc._id, deepClone(doc));
    this.bumpDocVersion(col, doc._id);
  }

  async atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }> {
    const b = this.bucket(col);
    const existing = b.get(id) as T | undefined;
    if (!existing) return { updated: false, doc: null };
    if (!guard(existing)) {
      return { updated: false, doc: deepClone(existing) };
    }
    const next = mutate(deepClone(existing));
    if (next._id !== id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot change _id during atomicUpdate (${id} -> ${next._id})`);
    }
    const stored = deepClone(next);
    b.set(id, stored);
    this.bumpDocVersion(col, id);
    return { updated: true, doc: deepClone(stored) };
  }

  async remove(col: CollectionName, id: string): Promise<boolean> {
    const deleted = this.bucket(col).delete(id);
    if (deleted) this.bumpDocVersion(col, id);
    return deleted;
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
      (col, id) => this.getDocVersion(col, id),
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

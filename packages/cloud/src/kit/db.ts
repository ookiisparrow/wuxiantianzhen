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

export function matchesDbFilter(doc: Record<string, unknown>, filter: DbFilter): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (cond === undefined) continue;
    const val = doc[key];
    if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
      if (Array.isArray(val)) {
        if (!val.includes(cond)) return false;
      } else if (val !== cond) {
        return false;
      }
      continue;
    }
    if ("$in" in cond && Array.isArray(cond.$in)) {
      if (cond.$in.length === 0) return false;
      if (Array.isArray(val)) {
        if (!val.some((item) => cond.$in.includes(item as DbPrimitive))) return false;
      } else if (!cond.$in.includes(val as DbPrimitive)) {
        return false;
      }
      continue;
    }
    const range = cond as DbRangeCondition;
    if (typeof val !== "number" || !Number.isFinite(val)) return false;
    if (range.$gt !== undefined && !(val > range.$gt)) return false;
    if (range.$gte !== undefined && !(val >= range.$gte)) return false;
    if (range.$lt !== undefined && !(val < range.$lt)) return false;
    if (range.$lte !== undefined && !(val <= range.$lte)) return false;
  }
  return true;
}

/**
 * Minimal CloudBase-compatible DB abstraction supporting indexed queries,
 * atomic CAS updates, and deterministic idempotent inserts. Production plugs in
 * wx-server-sdk; tests run against InMemoryDb with identical concurrency semantics.
 */
export interface DbAdapter {
  get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null>;
  find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]>;
  findWhere<T extends BaseDoc>(
    col: CollectionName,
    filter: DbFilter,
    refine?: (doc: T) => boolean,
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

function deepClone<T>(val: T): T {
  return structuredClone(val);
}

const TX_QUERY_FORBIDDEN_MSG =
  "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate";

class TxMemoryView implements DbAdapter {
  private readonly parentStore: Map<CollectionName, Map<string, BaseDoc>>;
  private readonly staged = new Map<CollectionName, Map<string, BaseDoc | null>>();

  constructor(parentStore: Map<CollectionName, Map<string, BaseDoc>>) {
    this.parentStore = parentStore;
  }

  private stagedBucket(col: CollectionName): Map<string, BaseDoc | null> {
    let b = this.staged.get(col);
    if (!b) {
      b = new Map<string, BaseDoc | null>();
      this.staged.set(col, b);
    }
    return b;
  }

  private readCurrent(col: CollectionName, id: string): BaseDoc | null {
    const sb = this.staged.get(col);
    if (sb && sb.has(id)) {
      return sb.get(id) ?? null;
    }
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
    const snap = deepClone(existing);
    if (!guard(snap)) {
      return { updated: false, doc: snap };
    }
    const next = mutate(deepClone(existing));
    if (next._id !== id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot change _id during atomicUpdate (${id} -> ${next._id})`);
    }
    this.stagedBucket(col).set(id, deepClone(next));
    return { updated: true, doc: deepClone(next) };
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
    for (const [col, sb] of this.staged.entries()) {
      let pb = this.parentStore.get(col);
      if (!pb) {
        pb = new Map<string, BaseDoc>();
        this.parentStore.set(col, pb);
      }
      for (const [id, val] of sb.entries()) {
        if (val === null) pb.delete(id);
        else pb.set(id, deepClone(val));
      }
    }
  }
}

export class InMemoryDb implements DbAdapter {
  private readonly store = new Map<CollectionName, Map<string, BaseDoc>>();
  private txTail: Promise<void> = Promise.resolve();

  private bucket(col: CollectionName): Map<string, BaseDoc> {
    let b = this.store.get(col);
    if (!b) {
      b = new Map<string, BaseDoc>();
      this.store.set(col, b);
    }
    return b;
  }

  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    const doc = this.bucket(col).get(id);
    return doc ? deepClone(doc as T) : null;
  }

  async find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]> {
    const out: T[] = [];
    for (const doc of this.bucket(col).values()) {
      const cloned = deepClone(doc as T);
      if (predicate(cloned)) out.push(cloned);
    }
    return out;
  }

  async findWhere<T extends BaseDoc>(
    col: CollectionName,
    filter: DbFilter,
    refine?: (doc: T) => boolean,
  ): Promise<T[]> {
    const out: T[] = [];
    for (const doc of this.bucket(col).values()) {
      if (!matchesDbFilter(doc as unknown as Record<string, unknown>, filter)) continue;
      const cloned = deepClone(doc as T);
      if (!refine || refine(cloned)) out.push(cloned);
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
    return { inserted: true };
  }

  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    this.bucket(col).set(doc._id, deepClone(doc));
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
    const snap = deepClone(existing);
    if (!guard(snap)) {
      return { updated: false, doc: snap };
    }
    const next = mutate(deepClone(existing));
    if (next._id !== id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot change _id during atomicUpdate (${id} -> ${next._id})`);
    }
    b.set(id, deepClone(next));
    return { updated: true, doc: deepClone(next) };
  }

  async remove(col: CollectionName, id: string): Promise<boolean> {
    return this.bucket(col).delete(id);
  }

  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.txTail;
    this.txTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    const txView = new TxMemoryView(this.store);
    try {
      const result = await fn(txView);
      txView.commitToParent();
      return result;
    } finally {
      release();
    }
  }
}

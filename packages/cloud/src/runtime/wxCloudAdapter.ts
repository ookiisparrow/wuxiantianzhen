import { AppError, ERROR_CODES, type CollectionName } from "@wxtz/shared";
import {
  matchesDbFilter,
  type BaseDoc,
  type DbAdapter,
  type DbFilter,
  type DbPrimitive,
  type DbRangeCondition,
} from "../kit/db.ts";

export interface WxCloudCommandExpr {
  and?(other: WxCloudCommandExpr): WxCloudCommandExpr;
}

export interface WxCloudCommand {
  in(values: DbPrimitive[]): unknown;
  gt(value: number): WxCloudCommandExpr;
  gte(value: number): WxCloudCommandExpr;
  lt(value: number): WxCloudCommandExpr;
  lte(value: number): WxCloudCommandExpr;
  and?(...exprs: unknown[]): unknown;
}

/**
 * Minimal structural typing for `wx-server-sdk` database instance so `@wxtz/cloud`
 * compiles cleanly without requiring `wx-server-sdk` in local unit-test environments.
 */
export interface WxCloudCollection {
  doc(id: string): {
    get(): Promise<{ data?: unknown }>;
    set(params: { data: Record<string, unknown> }): Promise<unknown>;
    remove(): Promise<{ stats?: { removed?: number } }>;
  };
  add(params: { data: Record<string, unknown> }): Promise<unknown>;
  where(query: Record<string, unknown>): {
    skip?(offset: number): {
      limit(n: number): { get(): Promise<{ data: unknown[] }> };
    };
    limit(n: number): { get(): Promise<{ data: unknown[] }> };
  };
}

export interface WxCloudDatabase {
  command?: WxCloudCommand;
  collection(name: string): WxCloudCollection;
  runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T>;
}

function stripId(doc: BaseDoc): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...(doc as unknown as Record<string, unknown>) };
  delete copy._id;
  return copy;
}

function isDocNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not exist|does not exist|cannot find|-502005|DOCUMENT_NOT_EXIST/i.test(msg);
}

/**
 * Production WeChat CloudBase (`wx-server-sdk`) adapter implementing `DbAdapter`.
 * Zero hardcoded `envId` — caller passes `cloud.database({ env: cloud.DYNAMIC_CURRENT_ENV })`.
 */
export class WxCloudDbAdapter implements DbAdapter {
  private readonly db: WxCloudDatabase;
  private readonly inTransaction: boolean;

  constructor(db: WxCloudDatabase, inTransaction: boolean = false) {
    this.db = db;
    this.inTransaction = inTransaction;
  }

  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    try {
      const res = await this.db.collection(col).doc(id).get();
      if (!res || !res.data) return null;
      return { ...(res.data as Record<string, unknown>), _id: id } as T;
    } catch (err: unknown) {
      if (isDocNotFoundError(err)) return null;
      throw err;
    }
  }

  private buildCloudQuery(filter: DbFilter): Record<string, unknown> | null {
    const cmd = this.db.command;
    const out: Record<string, unknown> = {};
    for (const [key, cond] of Object.entries(filter)) {
      if (cond === undefined) continue;
      if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
        out[key] = cond;
        continue;
      }
      if ("$in" in cond && Array.isArray(cond.$in)) {
        if (cond.$in.length === 0) return null;
        out[key] = cmd ? cmd.in([...cond.$in]) : { $in: [...cond.$in] };
        continue;
      }
      const range = cond as DbRangeCondition;
      if (cmd) {
        const exprs: WxCloudCommandExpr[] = [];
        if (range.$gt !== undefined) exprs.push(cmd.gt(range.$gt));
        if (range.$gte !== undefined) exprs.push(cmd.gte(range.$gte));
        if (range.$lt !== undefined) exprs.push(cmd.lt(range.$lt));
        if (range.$lte !== undefined) exprs.push(cmd.lte(range.$lte));
        if (exprs.length === 1) {
          out[key] = exprs[0];
        } else if (exprs.length > 1) {
          out[key] = cmd.and
            ? cmd.and(...exprs)
            : exprs.reduce((acc, cur) => (acc.and ? acc.and(cur) : cur));
        }
      } else {
        out[key] = { ...range };
      }
    }
    return out;
  }

  private async paginateWhere<T extends BaseDoc>(
    col: CollectionName,
    whereQuery: Record<string, unknown>,
    predicate?: (doc: T) => boolean,
  ): Promise<T[]> {
    const out: T[] = [];
    const baseQuery = this.db.collection(col).where(whereQuery);

    if (typeof baseQuery.skip === "function") {
      // Real CloudBase server SDK caps single `.get()` at 100 docs; paginate cleanly until exhausted
      const pageSize = 100;
      let offset = 0;
      while (true) {
        const res = await baseQuery.skip(offset).limit(pageSize).get();
        const batch = res.data ?? [];
        for (const raw of batch) {
          const doc = raw as T;
          if (!predicate || predicate(doc)) out.push(doc);
        }
        if (batch.length < pageSize) break;
        offset += batch.length;
      }
      return out;
    }

    // Fallback for lightweight in-memory test mocks without `.skip()`
    const res = await baseQuery.limit(Number.MAX_SAFE_INTEGER).get();
    for (const raw of res.data ?? []) {
      const doc = raw as T;
      if (!predicate || predicate(doc)) out.push(doc);
    }
    return out;
  }

  async find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]> {
    if (this.inTransaction) {
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate",
      );
    }
    return this.paginateWhere<T>(col, {}, predicate);
  }

  async findWhere<T extends BaseDoc>(
    col: CollectionName,
    filter: DbFilter,
    refine?: (doc: T) => boolean,
  ): Promise<T[]> {
    if (this.inTransaction) {
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate",
      );
    }
    const cloudQuery = this.buildCloudQuery(filter);
    if (cloudQuery === null) return [];
    return this.paginateWhere<T>(
      col,
      cloudQuery,
      (doc) => matchesDbFilter(doc as unknown as Record<string, unknown>, filter) && (!refine || refine(doc)),
    );
  }

  async insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    try {
      await this.db.collection(col).add({ data: doc as unknown as Record<string, unknown> });
      return { inserted: true };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/duplicate|exists|-502001/i.test(msg)) {
        return { inserted: false };
      }
      throw err;
    }
  }

  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    await this.db.collection(col).doc(doc._id).set({ data: stripId(doc) });
  }

  async atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }> {
    const exec = async (txDb: WxCloudDatabase): Promise<{ updated: boolean; doc: T | null }> => {
      let current: T | null = null;
      try {
        const snap = await txDb.collection(col).doc(id).get();
        if (snap?.data) {
          current = { ...(snap.data as Record<string, unknown>), _id: id } as T;
        }
      } catch (err: unknown) {
        if (!isDocNotFoundError(err)) throw err;
        current = null;
      }
      if (!current) return { updated: false, doc: null };
      if (!guard(current)) return { updated: false, doc: current };

      const next = mutate(structuredClone(current));
      if (next._id !== id) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot mutate _id on ${col}/${id}`);
      }
      await txDb.collection(col).doc(id).set({ data: stripId(next) });
      return { updated: true, doc: next };
    };
    if (this.inTransaction) {
      return exec(this.db);
    }
    return this.db.runTransaction(exec);
  }

  async remove(col: CollectionName, id: string): Promise<boolean> {
    const res = await this.db.collection(col).doc(id).remove();
    return (res.stats?.removed ?? 0) > 0;
  }

  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    if (this.inTransaction) {
      return fn(this);
    }
    return this.db.runTransaction(async (cloudTx) => fn(new WxCloudDbAdapter(cloudTx, true)));
  }
}

import { AppError, ERROR_CODES, type CollectionName } from "@wxtz/shared";
import {
  compareByOrderField,
  matchesDbFilter,
  type BaseDoc,
  type DbAdapter,
  type DbFilter,
  type DbFindWhereOptions,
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

export type CloudSdkFlavor = "wx" | "tcb";

export interface WxCloudQuery {
  orderBy?(field: string, order: "asc" | "desc"): WxCloudQuery;
  skip?(offset: number): WxCloudQuery;
  limit(n: number): { get(): Promise<{ data: unknown[] }> };
}

/**
 * Structural typing for `wx-server-sdk` (WeChat CloudBase) collection.
 */
export interface WxCloudCollection {
  doc(id: string): {
    get(): Promise<{ data?: unknown }>;
    set(params: { data: Record<string, unknown> }): Promise<unknown>;
    remove(): Promise<{ stats?: { removed?: number }; deleted?: number }>;
  };
  add(params: { data: Record<string, unknown> }): Promise<unknown>;
  where(query: Record<string, unknown>): WxCloudQuery;
}

/**
 * Structural typing for `@cloudbase/node-sdk` (Tencent CloudBase) collection,
 * where `add(doc)` and `doc(id).set(doc)` take plain documents directly.
 */
export interface TcbCloudCollection {
  doc(id: string): {
    get(): Promise<{ data?: unknown }>;
    set(doc: Record<string, unknown>): Promise<unknown>;
    remove(): Promise<{ stats?: { removed?: number }; deleted?: number }>;
  };
  add(doc: Record<string, unknown>): Promise<unknown>;
  where(query: Record<string, unknown>): WxCloudQuery;
}

export interface WxCloudDatabase {
  command?: WxCloudCommand;
  collection(name: string): WxCloudCollection;
  runTransaction<T>(fn: (tx: WxCloudDatabase) => Promise<T>): Promise<T>;
}

export interface TcbCloudDatabase {
  command?: WxCloudCommand;
  collection(name: string): TcbCloudCollection;
  runTransaction<T>(fn: (tx: TcbCloudDatabase) => Promise<T>): Promise<T>;
}

export type CloudDatabaseLike = WxCloudDatabase | TcbCloudDatabase;

/**
 * Recursively strips `undefined` object properties before writing to CloudBase (`wx-server-sdk` / `pgdoc`),
 * preventing SDK rejections or `undefined -> null` conversions that break sparse unique indexes and `!== undefined` checks.
 */
function sanitizeForCloudWrite(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForCloudWrite(item));
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = sanitizeForCloudWrite(v);
  }
  return out;
}

function stripId(doc: BaseDoc): Record<string, unknown> {
  const sanitized = sanitizeForCloudWrite(doc) as Record<string, unknown>;
  delete sanitized._id;
  return sanitized;
}

function isDocNotFoundError(err: unknown): boolean {
  const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return /not exist|does not exist|cannot find|not found|-502005|DOCUMENT_NOT_EXIST|DOCUMENT_NOT_FOUND/i.test(`${code} ${msg}`);
}

function isDuplicateKeyError(err: unknown): boolean {
  const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const msg = err instanceof Error ? err.message : String(err);
  return /duplicate|exists|already exist|-502001|DATABASE_DOCUMENT_EXIST|E11000|23505|unique/i.test(`${code} ${msg}`);
}

const TCB_ESCAPED_CODE_KEY = "__wxtz_code";
const CLOUD_IN_CHUNK_LIMIT = 200;

function encodeTcbDoc(doc: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(doc, "code")) return doc;
  const copy: Record<string, unknown> = { ...doc };
  copy[TCB_ESCAPED_CODE_KEY] = copy.code;
  delete copy.code;
  return copy;
}

function decodeTcbDoc(doc: Record<string, unknown>): Record<string, unknown> {
  if (!Object.prototype.hasOwnProperty.call(doc, TCB_ESCAPED_CODE_KEY)) return doc;
  const copy: Record<string, unknown> = { ...doc };
  if (!Object.prototype.hasOwnProperty.call(copy, "code")) {
    copy.code = copy[TCB_ESCAPED_CODE_KEY];
  }
  delete copy[TCB_ESCAPED_CODE_KEY];
  return copy;
}

function extractSingleDoc<T extends BaseDoc>(
  res: { data?: unknown } | null | undefined,
  id: string,
  sdkFlavor: CloudSdkFlavor = "wx",
): T | null {
  if (!res || res.data === undefined || res.data === null) return null;
  let raw: Record<string, unknown> | null = null;
  if (Array.isArray(res.data)) {
    const first = res.data[0];
    if (first && typeof first === "object") raw = first as Record<string, unknown>;
  } else if (typeof res.data === "object") {
    raw = res.data as Record<string, unknown>;
  }
  if (!raw) return null;
  const normalized = sdkFlavor === "tcb" ? decodeTcbDoc(raw) : raw;
  return { ...normalized, _id: id } as T;
}

/**
 * Production CloudBase adapter implementing `DbAdapter` for both `wx-server-sdk` (`flavor="wx"`)
 * and `@cloudbase/node-sdk` (`flavor="tcb"`, including PostgreSQL `pgdoc`).
 * Zero hardcoded `envId` — caller passes the initialized database instance.
 */
export class WxCloudDbAdapter implements DbAdapter {
  private readonly db: CloudDatabaseLike;
  private readonly inTransaction: boolean;
  private readonly sdkFlavor: CloudSdkFlavor;

  constructor(db: CloudDatabaseLike, inTransaction: boolean = false, sdkFlavor: CloudSdkFlavor = "wx") {
    this.db = db;
    this.inTransaction = inTransaction;
    this.sdkFlavor = sdkFlavor;
  }

  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    try {
      const res = await this.db.collection(col).doc(id).get();
      return extractSingleDoc<T>(res, id, this.sdkFlavor);
    } catch (err: unknown) {
      if (isDocNotFoundError(err)) return null;
      throw err;
    }
  }

  private buildCloudQuery(filter: DbFilter): Record<string, unknown> | null {
    const cmd = this.db.command;
    const out: Record<string, unknown> = {};
    for (const [rawKey, cond] of Object.entries(filter)) {
      if (cond === undefined) continue;
      const key = this.sdkFlavor === "tcb" && rawKey === "code" ? TCB_ESCAPED_CODE_KEY : rawKey;
      if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
        out[key] = cond;
        continue;
      }
      if ("$in" in cond && Array.isArray(cond.$in)) {
        if (cond.$in.length === 0) return null;
        const uniqueVals = Array.from(new Set(cond.$in));
        out[key] = cmd ? cmd.in(uniqueVals) : { $in: uniqueVals };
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
    options?: DbFindWhereOptions,
    hasClientRefine: boolean = false,
  ): Promise<T[]> {
    const limit =
      options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];

    const out: T[] = [];
    let baseQuery = this.db.collection(col).where(whereQuery);
    const hasNativeOrderBy = typeof baseQuery.orderBy === "function";

    if (options?.orderBy && hasNativeOrderBy) {
      const orderField =
        this.sdkFlavor === "tcb" && options.orderBy.field === "code" ? TCB_ESCAPED_CODE_KEY : options.orderBy.field;
      baseQuery = baseQuery.orderBy!(orderField, options.orderBy.direction);
    } else if (
      !options?.orderBy &&
      hasNativeOrderBy &&
      typeof baseQuery.skip === "function" &&
      (limit === undefined || limit > 100)
    ) {
      // Stabilize multi-page `.skip()` pagination order against concurrent updates
      baseQuery = baseQuery.orderBy!("_id", "asc");
    }

    const canShortCircuitLimit = limit !== undefined && (!options?.orderBy || hasNativeOrderBy);

    if (typeof baseQuery.skip === "function") {
      // Real CloudBase server SDK caps single `.get()` at 100 docs; paginate cleanly until exhausted or limit hit
      const pageSize = 100;
      let offset = 0;
      while (true) {
        const remaining = canShortCircuitLimit ? limit! - out.length : pageSize;
        if (canShortCircuitLimit && remaining <= 0) break;
        const take = !hasClientRefine && canShortCircuitLimit ? Math.min(pageSize, remaining) : pageSize;
        const res = await baseQuery.skip(offset).limit(take).get();
        const batch = res.data ?? [];
        for (const raw of batch) {
          const norm =
            this.sdkFlavor === "tcb" && raw && typeof raw === "object"
              ? decodeTcbDoc(raw as Record<string, unknown>)
              : raw;
          const doc = norm as T;
          if (!predicate || predicate(doc)) {
            out.push(doc);
            if (canShortCircuitLimit && out.length >= limit!) {
              return out;
            }
          }
        }
        if (batch.length < take) break;
        offset += batch.length;
      }
    } else {
      // Fallback for lightweight in-memory test mocks without `.skip()`
      const res = await baseQuery.limit(Number.MAX_SAFE_INTEGER).get();
      for (const raw of res.data ?? []) {
        const norm =
          this.sdkFlavor === "tcb" && raw && typeof raw === "object"
            ? decodeTcbDoc(raw as Record<string, unknown>)
            : raw;
        const doc = norm as T;
        if (!predicate || predicate(doc)) {
          out.push(doc);
          if (canShortCircuitLimit && out.length >= limit!) {
            return out;
          }
        }
      }
    }

    if (options?.orderBy && !hasNativeOrderBy && out.length > 1) {
      out.sort((a, b) =>
        compareByOrderField(
          a as unknown as Record<string, unknown>,
          b as unknown as Record<string, unknown>,
          options.orderBy!,
        ),
      );
    }
    if (limit !== undefined && out.length > limit) {
      return out.slice(0, limit);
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
    options?: DbFindWhereOptions,
  ): Promise<T[]> {
    if (this.inTransaction) {
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate",
      );
    }
    if (options?.limit !== undefined && Number.isFinite(options.limit) && Math.floor(options.limit) <= 0) {
      return [];
    }

    // Deduplicate & automatically chunk oversized `$in` arrays (> 200) to avoid CloudBase `_.in()` array caps
    let normalizedFilter: Record<string, DbFilter[string]> | null = null;
    for (const [k, cond] of Object.entries(filter)) {
      if (cond && typeof cond === "object" && "$in" in cond && Array.isArray(cond.$in) && cond.$in.length > CLOUD_IN_CHUNK_LIMIT) {
        const uniqueVals = Array.from(new Set(cond.$in));
        if (uniqueVals.length > CLOUD_IN_CHUNK_LIMIT) {
          const merged: T[] = [];
          const seenIds = new Set<string>();
          for (let i = 0; i < uniqueVals.length; i += CLOUD_IN_CHUNK_LIMIT) {
            const slice = uniqueVals.slice(i, i + CLOUD_IN_CHUNK_LIMIT);
            const part = await this.findWhere<T>(col, { ...(normalizedFilter ?? filter), [k]: { $in: slice } }, refine);
            for (const doc of part) {
              if (seenIds.has(doc._id)) continue;
              seenIds.add(doc._id);
              merged.push(doc);
            }
          }
          if (options?.orderBy && merged.length > 1) {
            merged.sort((a, b) =>
              compareByOrderField(
                a as unknown as Record<string, unknown>,
                b as unknown as Record<string, unknown>,
                options.orderBy!,
              ),
            );
          }
          if (options?.limit !== undefined && Number.isFinite(options.limit)) {
            return merged.slice(0, Math.max(0, Math.floor(options.limit)));
          }
          return merged;
        }
        normalizedFilter = { ...(normalizedFilter ?? filter), [k]: { $in: uniqueVals } };
      }
    }

    const effectiveFilter: DbFilter = normalizedFilter ?? filter;
    const cloudQuery = this.buildCloudQuery(effectiveFilter);
    if (cloudQuery === null) return [];
    return this.paginateWhere<T>(
      col,
      cloudQuery,
      (doc) => matchesDbFilter(doc as unknown as Record<string, unknown>, effectiveFilter) && (!refine || refine(doc)),
      options,
      Boolean(refine),
    );
  }

  private async writeAdd(targetDb: CloudDatabaseLike, col: CollectionName, doc: Record<string, unknown>): Promise<void> {
    const clean = sanitizeForCloudWrite(doc) as Record<string, unknown>;
    if (this.sdkFlavor === "tcb") {
      await (targetDb as TcbCloudDatabase).collection(col).add(encodeTcbDoc(clean));
    } else {
      await (targetDb as WxCloudDatabase).collection(col).add({ data: clean });
    }
  }

  private async writeSet(
    targetDb: CloudDatabaseLike,
    col: CollectionName,
    id: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const clean = sanitizeForCloudWrite(payload) as Record<string, unknown>;
    if (this.sdkFlavor === "tcb") {
      await (targetDb as TcbCloudDatabase).collection(col).doc(id).set(encodeTcbDoc(clean));
    } else {
      await (targetDb as WxCloudDatabase).collection(col).doc(id).set({ data: clean });
    }
  }

  async insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    try {
      const raw = doc as unknown as Record<string, unknown>;
      await this.writeAdd(this.db, col, raw);
      return { inserted: true };
    } catch (err: unknown) {
      if (isDuplicateKeyError(err)) {
        return { inserted: false };
      }
      throw err;
    }
  }

  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    if (!doc._id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Document in ${col} missing _id`);
    }
    const payload = stripId(doc);
    await this.writeSet(this.db, col, doc._id, payload);
  }

  async atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }> {
    const exec = async (txDb: CloudDatabaseLike): Promise<{ updated: boolean; doc: T | null }> => {
      let current: T | null = null;
      try {
        const snap = await txDb.collection(col).doc(id).get();
        current = extractSingleDoc<T>(snap, id, this.sdkFlavor);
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
      const payload = stripId(next);
      await this.writeSet(txDb, col, id, payload);
      return { updated: true, doc: next };
    };
    if (this.inTransaction) {
      return exec(this.db);
    }
    return this.db.runTransaction((txDb) => exec(txDb));
  }

  async remove(col: CollectionName, id: string): Promise<boolean> {
    try {
      const res = await this.db.collection(col).doc(id).remove();
      const removedCount = typeof res?.deleted === "number" ? res.deleted : (res?.stats?.removed ?? 0);
      return removedCount > 0;
    } catch (err: unknown) {
      if (isDocNotFoundError(err)) return false;
      throw err;
    }
  }

  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    if (this.inTransaction) {
      return fn(this);
    }
    return this.db.runTransaction(async (cloudTx) => fn(new WxCloudDbAdapter(cloudTx, true, this.sdkFlavor)));
  }
}

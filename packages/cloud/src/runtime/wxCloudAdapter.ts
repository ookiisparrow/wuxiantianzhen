import { AppError, ERROR_CODES, type CollectionName } from "@wxtz/shared";
import {
  TX_QUERY_FORBIDDEN_MSG, compareByOrderField, matchesDbFilter,
  type BaseDoc, type DbAdapter, type DbFilter, type DbFindWhereOptions, type DbPrimitive, type DbRangeCondition,
} from "../kit/db.ts";

export interface WxCloudCommandExpr { and?(other: WxCloudCommandExpr): WxCloudCommandExpr }
export interface WxCloudCommand {
  in(values: DbPrimitive[]): unknown;
  gt(value: number | string): WxCloudCommandExpr;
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
interface CloudCollectionLike<WriteArg> {
  doc(id: string): {
    get(): Promise<{ data?: unknown }>;
    set(arg: WriteArg): Promise<unknown>;
    remove(): Promise<{ stats?: { removed?: number }; deleted?: number }>;
  };
  add(arg: WriteArg): Promise<unknown>;
  where(query: Record<string, unknown>): WxCloudQuery;
}
interface CloudDatabaseBase<Col> {
  command?: WxCloudCommand;
  collection(name: string): Col;
  runTransaction<T>(fn: (tx: CloudDatabaseBase<Col>) => Promise<T>): Promise<T>;
}

export type WxCloudCollection = CloudCollectionLike<{ data: Record<string, unknown> }>;
export type TcbCloudCollection = CloudCollectionLike<Record<string, unknown>>;
export type WxCloudDatabase = CloudDatabaseBase<WxCloudCollection>;
export type TcbCloudDatabase = CloudDatabaseBase<TcbCloudCollection>;
export type CloudDatabaseLike = WxCloudDatabase | TcbCloudDatabase;

const FORBIDDEN_WRITE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UNSAFE_DOC_ID_RE = /[\s/?#%\\\x00-\x1f\x7f]|\.\./;
const MAX_DOC_ID_LEN = 256;
const MAX_TX_CONFLICT_RETRIES = 7;
const TCB_ESCAPED_CODE_KEY = "__wxtz_code";
const CLOUD_IN_CHUNK_LIMIT = 200;

function assertSafeDocId(col: CollectionName, id: string): void {
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_DOC_ID_LEN || UNSAFE_DOC_ID_RE.test(id)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Invalid document _id for ${col}: empty, overlength, or contains forbidden path/query/control characters`);
  }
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

function stripId(doc: BaseDoc): Record<string, unknown> {
  const sanitized = sanitizeForCloudWrite(doc) as Record<string, unknown>;
  delete sanitized._id;
  return sanitized;
}

function errorText(err: unknown): string {
  const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  return `${code} ${err instanceof Error ? err.message : String(err)}`;
}

const isDocNotFoundError = (err: unknown): boolean =>
  /not exist|does not exist|cannot find|not found|-502005|DOCUMENT_NOT_EXIST|DOCUMENT_NOT_FOUND/i.test(errorText(err));

const isDuplicateKeyError = (err: unknown): boolean =>
  !isDocNotFoundError(err) &&
  /\b11000\b|\b23505\b|E11000|duplicate key|duplicate|already exists?|DOCUMENT_ALREADY_EXISTS|DATABASE_DOCUMENT_EXIST|-502001|unique constraint/i.test(errorText(err));

const isRetryableTxConflictError = (err: unknown): boolean =>
  /TRANSACTION_CONFLICT|DATABASE_TRANSACTION_CONFLICT|\b40001\b|\b40P01\b|serialization_failure|deadlock detected/i.test(errorText(err));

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

export class WxCloudDbAdapter implements DbAdapter {
  readonly isTransaction: boolean;
  private readonly db: CloudDatabaseLike;
  private readonly sdkFlavor: CloudSdkFlavor;

  constructor(db: CloudDatabaseLike, inTransaction: boolean = false, sdkFlavor: CloudSdkFlavor = "wx") {
    this.db = db;
    this.isTransaction = inTransaction;
    this.sdkFlavor = sdkFlavor;
  }

  private async runTransactionWithRetry<T>(runner: (txDb: CloudDatabaseLike) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.runTransaction(runner);
      } catch (err: unknown) {
        if (!isRetryableTxConflictError(err) || attempt >= MAX_TX_CONFLICT_RETRIES) throw err;
        const backoffMs = Math.min(350, 25 * (1 << attempt)) + Math.floor(Math.random() * 45);
        await new Promise<void>((r) => setTimeout(r, backoffMs));
      }
    }
  }

  private writeDoc(targetDb: CloudDatabaseLike, col: CollectionName, payload: Record<string, unknown>, id?: string): Promise<unknown> {
    const clean = sanitizeForCloudWrite(payload) as Record<string, unknown>;
    if (this.sdkFlavor === "tcb") {
      const encoded = encodeTcbDoc(clean);
      const c = (targetDb as TcbCloudDatabase).collection(col);
      return id !== undefined ? c.doc(id).set(encoded) : c.add(encoded);
    }
    const c = (targetDb as WxCloudDatabase).collection(col);
    return id !== undefined ? c.doc(id).set({ data: clean }) : c.add({ data: clean });
  }

  async get<T extends BaseDoc>(col: CollectionName, id: string): Promise<T | null> {
    assertSafeDocId(col, id);
    try {
      return extractSingleDoc<T>(await this.db.collection(col).doc(id).get(), id);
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
      } else if ("$in" in cond && Array.isArray(cond.$in)) {
        if (cond.$in.length === 0) return null;
        const uniqueVals = [...new Set(cond.$in)];
        out[key] = cmd ? cmd.in(uniqueVals) : { $in: uniqueVals };
      } else {
        const r = cond as DbRangeCondition;
        if (!cmd) {
          out[key] = { ...r };
        } else {
          const exprs: WxCloudCommandExpr[] = [
            ...(r.$gt !== undefined ? [cmd.gt(r.$gt)] : []),
            ...(r.$gte !== undefined ? [cmd.gte(r.$gte)] : []),
            ...(r.$lt !== undefined ? [cmd.lt(r.$lt)] : []),
            ...(r.$lte !== undefined ? [cmd.lte(r.$lte)] : []),
          ];
          if (exprs.length === 1) out[key] = exprs[0];
          else if (exprs.length > 1) {
            out[key] = cmd.and ? cmd.and(...exprs) : exprs.reduce((acc, cur) => (acc.and ? acc.and(cur) : cur));
          }
        }
      }
    }
    return out;
  }

  private async paginateWhere<T extends BaseDoc>(
    col: CollectionName,
    whereQuery: Record<string, unknown>,
    predicate?: (doc: T) => boolean,
    options?: DbFindWhereOptions,
    hasClientRefine = false,
  ): Promise<T[]> {
    const limit =
      options?.limit !== undefined && Number.isFinite(options.limit) ? Math.max(0, Math.floor(options.limit)) : undefined;
    if (limit === 0) return [];

    const out: T[] = [];
    const pageSize = this.sdkFlavor === "tcb" ? 500 : 100;
    let baseQuery = this.db.collection(col).where(whereQuery);
    const hasNativeOrderBy = typeof baseQuery.orderBy === "function";
    const canShortCircuit = limit !== undefined && (!options?.orderBy || hasNativeOrderBy);
    const cmd = this.db.command;

    const collectBatch = (batch: unknown[]): { hitLimit: boolean; pageLastId?: string } => {
      let pageLastId: string | undefined;
      for (const raw of batch) {
        const doc = (raw && typeof raw === "object" ? decodeTcbDoc(raw as Record<string, unknown>) : raw) as T;
        if (typeof doc?._id === "string") pageLastId = doc._id;
        if (!predicate || predicate(doc)) {
          out.push(doc);
          if (canShortCircuit && out.length >= limit!) return { hitLimit: true, pageLastId };
        }
      }
      return { hitLimit: false, pageLastId };
    };
    const nextTake = () => {
      const remaining = canShortCircuit ? limit! - out.length : pageSize;
      return remaining <= 0 ? 0 : !hasClientRefine && canShortCircuit ? Math.min(pageSize, remaining) : pageSize;
    };

    if (!options?.orderBy && hasNativeOrderBy && Boolean(cmd && typeof cmd.gt === "function") && !Object.prototype.hasOwnProperty.call(whereQuery, "_id")) {
      let lastId: string | undefined;
      while (true) {
        const take = nextTake();
        if (take <= 0) break;
        const pageWhere = lastId !== undefined ? { ...whereQuery, _id: cmd!.gt(lastId) } : whereQuery;
        const batch = (await this.db.collection(col).where(pageWhere).orderBy!("_id", "asc").limit(take).get()).data ?? [];
        const { hitLimit, pageLastId } = collectBatch(batch);
        if (hitLimit || batch.length < take || !pageLastId || pageLastId === lastId) break;
        lastId = pageLastId;
      }
      return out;
    }

    if (options?.orderBy && hasNativeOrderBy) {
      const orderField = this.sdkFlavor === "tcb" && options.orderBy.field === "code" ? TCB_ESCAPED_CODE_KEY : options.orderBy.field;
      baseQuery = baseQuery.orderBy!(orderField, options.orderBy.direction);
    } else if (!options?.orderBy && hasNativeOrderBy && typeof baseQuery.skip === "function" && (limit === undefined || limit > pageSize)) {
      baseQuery = baseQuery.orderBy!("_id", "asc");
    }

    if (typeof baseQuery.skip === "function") {
      for (let offset = 0; ;) {
        const take = nextTake();
        if (take <= 0) break;
        const batch = (await baseQuery.skip(offset).limit(take).get()).data ?? [];
        if (collectBatch(batch).hitLimit || batch.length < take) break;
        offset += batch.length;
      }
    } else {
      collectBatch((await baseQuery.limit(Number.MAX_SAFE_INTEGER).get()).data ?? []);
    }

    if (options?.orderBy && !hasNativeOrderBy && out.length > 1) {
      out.sort((a, b) => compareByOrderField(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, options.orderBy!));
    }
    return limit !== undefined && out.length > limit ? out.slice(0, limit) : out;
  }

  async find<T extends BaseDoc>(col: CollectionName, predicate: (doc: T) => boolean): Promise<T[]> {
    if (this.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
    return this.paginateWhere<T>(col, {}, predicate);
  }

  async findWhere<T extends BaseDoc>(
    col: CollectionName,
    filter: DbFilter,
    refine?: (doc: T) => boolean,
    options?: DbFindWhereOptions,
  ): Promise<T[]> {
    if (this.isTransaction) throw new AppError(ERROR_CODES.FORBIDDEN, TX_QUERY_FORBIDDEN_MSG);
    if (options?.limit !== undefined && Number.isFinite(options.limit) && Math.floor(options.limit) <= 0) return [];

    let normalizedFilter: Record<string, DbFilter[string]> | null = null;
    for (const [k, cond] of Object.entries(filter)) {
      if (cond && typeof cond === "object" && "$in" in cond && Array.isArray(cond.$in) && cond.$in.length > CLOUD_IN_CHUNK_LIMIT) {
        const uniqueVals = [...new Set(cond.$in)];
        if (uniqueVals.length > CLOUD_IN_CHUNK_LIMIT) {
          const merged: T[] = [];
          const seenIds = new Set<string>();
          for (let i = 0; i < uniqueVals.length; i += CLOUD_IN_CHUNK_LIMIT) {
            const part = await this.findWhere<T>(col, { ...(normalizedFilter ?? filter), [k]: { $in: uniqueVals.slice(i, i + CLOUD_IN_CHUNK_LIMIT) } }, refine);
            for (const doc of part) {
              if (seenIds.has(doc._id)) continue;
              seenIds.add(doc._id);
              merged.push(doc);
            }
          }
          if (options?.orderBy && merged.length > 1) {
            merged.sort((a, b) => compareByOrderField(a as unknown as Record<string, unknown>, b as unknown as Record<string, unknown>, options.orderBy!));
          }
          return options?.limit !== undefined && Number.isFinite(options.limit)
            ? merged.slice(0, Math.max(0, Math.floor(options.limit)))
            : merged;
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

  async insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }> {
    assertSafeDocId(col, doc._id);
    try {
      await this.writeDoc(this.db, col, doc as unknown as Record<string, unknown>);
      return { inserted: true };
    } catch (err: unknown) {
      if (isDuplicateKeyError(err)) return { inserted: false };
      throw err;
    }
  }

  async put<T extends BaseDoc>(col: CollectionName, doc: T): Promise<void> {
    assertSafeDocId(col, doc._id);
    await this.writeDoc(this.db, col, stripId(doc), doc._id);
  }

  async atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }> {
    assertSafeDocId(col, id);
    const exec = async (txDb: CloudDatabaseLike): Promise<{ updated: boolean; doc: T | null }> => {
      let current: T | null = null;
      try {
        current = extractSingleDoc<T>(await txDb.collection(col).doc(id).get(), id);
      } catch (err: unknown) {
        if (!isDocNotFoundError(err)) throw err;
      }
      if (!current) return { updated: false, doc: null };
      if (!guard(current)) return { updated: false, doc: current };
      const next = mutate(structuredClone(current));
      if (next._id !== id) throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Cannot mutate _id on ${col}/${id}`);
      await this.writeDoc(txDb, col, stripId(next), id);
      return { updated: true, doc: next };
    };
    return this.isTransaction ? exec(this.db) : this.runTransactionWithRetry(exec);
  }

  async remove(col: CollectionName, id: string): Promise<boolean> {
    assertSafeDocId(col, id);
    try {
      const res = await this.db.collection(col).doc(id).remove();
      return (typeof res?.deleted === "number" ? res.deleted : (res?.stats?.removed ?? 0)) > 0;
    } catch (err: unknown) {
      if (isDocNotFoundError(err)) return false;
      throw err;
    }
  }

  async transaction<T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> {
    return this.isTransaction ? fn(this) : this.runTransactionWithRetry((tx) => fn(new WxCloudDbAdapter(tx, true, this.sdkFlavor)));
  }
}

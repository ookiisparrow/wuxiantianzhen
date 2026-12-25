import { AsyncLocalStorage } from "node:async_hooks";
import {
  AppError,
  CLOUD_INDEX_SPEC,
  COLLECTIONS,
  ERROR_CODES,
  LEDGER_ACCOUNT_CODES,
  assertPackageShipmentInvariant,
  assertSafeDocId,
  checkOrderPackageDisjointAftersaleSets,
  type AcceptEntityId,
  type AddressDoc,
  type AuditLogId,
  type BagStickerDoc,
  type CollectionIdBrandMap,
  type CollectionName,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type ExtractEntityBrand,
  type IndexedFieldFor,
  type LedgerAccountCode,
  type LedgerAccountDoc,
  type LedgerEntryDoc,
  type NotificationDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type PatternDoc,
  type PatternModuleDoc,
  type PaymentDoc,
  type PhotoReviewDoc,
  type ProductDoc,
  type RecruitFunnelDoc,
  type RefundDoc,
  type ReviewDecisionDoc,
  type ReviewerAccountDoc,
  type SettlementBatchDoc,
  type ShipmentDoc,
  type StyleDoc,
  type StyleEnrollmentDoc,
  type SystemConfigDoc,
  type TicketDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnCatalogDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import { runBounded } from "./concurrency.ts";
import { assertWorldInvariantsSync, type WorldCollectionsSnapshot, type WorldInvariantOptions } from "./worldInvariants.ts";

export interface BaseDoc { _id: string }
interface AuditLogDocShape {
  _id: AuditLogId;
  actorUserId: string;
  action: string;
  targetId?: string;
  summary: string;
  createdAt: number;
}
export interface CollectionDocMap {
  users: UserDoc;
  addresses: AddressDoc;
  recruitFunnel: RecruitFunnelDoc;
  reviewers: ReviewerAccountDoc;
  styles: StyleDoc;
  products: ProductDoc;
  patterns: PatternDoc;
  patternModules: PatternModuleDoc;
  weaverStock: WeaverStockDoc;
  orders: OrderDoc;
  orderPackages: OrderPackageDoc;
  externalOrderIndex: ExternalOrderIndexDoc;
  dispatchOffers: DispatchOfferDoc;
  photoReviews: PhotoReviewDoc;
  reviewDecisions: ReviewDecisionDoc;
  shipments: ShipmentDoc;
  payments: PaymentDoc;
  refunds: RefundDoc;
  tickets: TicketDoc;
  yarnCatalog: YarnCatalogDoc;
  yarnClaims: YarnClaimDoc;
  bagStickers: BagStickerDoc;
  ledgerAccounts: LedgerAccountDoc;
  ledgerEntries: LedgerEntryDoc;
  weaverAccounts: WeaverAccountDoc;
  styleEnrollments: StyleEnrollmentDoc;
  settlementBatches: SettlementBatchDoc;
  notifications: NotificationDoc;
  auditLog: AuditLogDocShape;
  config: SystemConfigDoc | (BaseDoc & Record<string, unknown>);
}
export const APPEND_ONLY_COLLECTION_LIST = [COLLECTIONS.LEDGER_ENTRIES, COLLECTIONS.AUDIT_LOG, COLLECTIONS.REVIEW_DECISIONS] as const;
export const APPEND_ONLY_COLLECTIONS: ReadonlySet<CollectionName> = new Set(APPEND_ONLY_COLLECTION_LIST);
export const STATE_MACHINE_COLLECTION_LIST = [
  COLLECTIONS.ORDERS,
  COLLECTIONS.ORDER_PACKAGES,
  COLLECTIONS.DISPATCH_OFFERS,
  COLLECTIONS.PHOTO_REVIEWS,
  COLLECTIONS.SHIPMENTS,
  COLLECTIONS.PAYMENTS,
  COLLECTIONS.REFUNDS,
  COLLECTIONS.TICKETS,
  COLLECTIONS.YARN_CLAIMS,
  COLLECTIONS.BAG_STICKERS,
  COLLECTIONS.RECRUIT_FUNNEL,
  COLLECTIONS.SETTLEMENT_BATCHES,
] as const;
export const STATE_MACHINE_COLLECTIONS: ReadonlySet<CollectionName> = new Set(STATE_MACHINE_COLLECTION_LIST);
export type AppendOnlyCollectionName = (typeof APPEND_ONLY_COLLECTION_LIST)[number];
export type WritableCollectionName = Exclude<CollectionName, AppendOnlyCollectionName>;
export type StateMachineCollectionName = (typeof STATE_MACHINE_COLLECTION_LIST)[number];
export type PuttableCollectionName = Exclude<WritableCollectionName, StateMachineCollectionName | typeof COLLECTIONS.WEAVER_STOCK>;
export type DbPrimitive = string | number | boolean;
export interface DbRangeCondition { readonly $gt?: number; readonly $gte?: number; readonly $lt?: number; readonly $lte?: number }
export type DbFilterCondition = DbPrimitive | { readonly $in: readonly DbPrimitive[] } | DbRangeCondition;
export type DbFilter = Readonly<Record<string, DbFilterCondition | undefined>>;
export type DbIdFilterCondition<C extends CollectionName> =
  | AcceptEntityId<CollectionIdBrandMap[C]>
  | { readonly $in: readonly AcceptEntityId<CollectionIdBrandMap[C]>[] }
  | DbRangeCondition;
export type TypedDbFilter<C extends CollectionName> = {
  readonly [K in Exclude<IndexedFieldFor<C>, "_id">]?: DbFilterCondition;
} & {
  readonly _id?: DbIdFilterCondition<C>;
};
export type ExactTypedDbFilter<C extends CollectionName, F> =
  F & Record<Exclude<keyof F, IndexedFieldFor<C>>, never>;
type IsAny<T> = 0 extends (1 & T) ? true : false;
type DomainCollectionName = Exclude<CollectionName, "config">;
type DomainCollectionDoc = CollectionDocMap[DomainCollectionName];
export type CollectionForDoc<T extends BaseDoc> =
  IsAny<T> extends true
    ? CollectionName
    : [T] extends [DomainCollectionDoc]
      ? { [K in DomainCollectionName]: T extends CollectionDocMap[K] ? K : never }[DomainCollectionName]
      : { [K in CollectionName]: T extends CollectionDocMap[K] ? K : never }[CollectionName];
export type WritableCollectionForDoc<T extends BaseDoc> = Extract<CollectionForDoc<T>, WritableCollectionName>;
export type PuttableCollectionForDoc<T extends BaseDoc> = Extract<CollectionForDoc<T>, PuttableCollectionName>;
type RelaxEntityIdInput<T extends string> =
  T extends LedgerAccountCode
    ? LedgerAccountCode & AcceptEntityId<ExtractEntityBrand<T>>
    : AcceptEntityId<ExtractEntityBrand<T>>;
type DbRelaxedDocInput<Doc extends BaseDoc> = Doc extends BaseDoc
  ? [ExtractEntityBrand<Doc["_id"]>] extends [never]
    ? Doc
    : { [K in keyof Doc]: K extends "_id" ? RelaxEntityIdInput<Doc[K]> : Doc[K] }
  : never;
export type DbDocInput<Doc extends BaseDoc> = Doc | DbRelaxedDocInput<Doc>;
export interface DbOrderBy<C extends CollectionName = CollectionName> { readonly field: IndexedFieldFor<C>; readonly direction: "asc" | "desc" }
export interface DbFindWhereOptions<C extends CollectionName = CollectionName> { readonly limit?: number; readonly orderBy?: DbOrderBy<C> }
export const INDEXED_FIELDS_BY_COLLECTION: Readonly<Record<CollectionName, ReadonlySet<string>>> = Object.freeze(
  Object.fromEntries(
    Object.entries(CLOUD_INDEX_SPEC).map(([col, defs]) => {
      const fields = new Set<string>(["_id"]);
      for (const def of defs) {
        for (const k of def.keys) fields.add(k.field);
      }
      return [col, fields];
    }),
  ) as unknown as Record<CollectionName, ReadonlySet<string>>,
);
export function assertIndexedFindWhere(col: CollectionName, filter: DbFilter, options?: DbFindWhereOptions): void {
  const allowed = INDEXED_FIELDS_BY_COLLECTION[col];
  if (!allowed) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Unknown collection for findWhere: ${String(col)}`, { col });
  }
  for (const [key, cond] of Object.entries(filter)) {
    if (cond === undefined) continue;
    if (!allowed.has(key)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Unindexed filter field "${key}" on collection "${col}"`, { col, field: key });
    }
  }
  if (options?.orderBy !== undefined && !allowed.has(options.orderBy.field)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Unindexed orderBy field "${options.orderBy.field}" on collection "${col}"`, { col, field: options.orderBy.field });
  }
}
export const TX_QUERY_FORBIDDEN_MSG = "CloudBase 事务内禁止执行集合范围查询 find/findWhere，请仅使用单文档 get/insert/put/atomicUpdate";
type CompiledCondition =
  | { kind: "eq"; value: DbPrimitive }
  | { kind: "in"; has: (v: unknown) => boolean }
  | { kind: "range"; gt?: number; gte?: number; lt?: number; lte?: number };
interface CompiledFilter { impossible: boolean; entries: Array<{ key: string; cond: CompiledCondition }> }
function compileDbFilter(filter: DbFilter): CompiledFilter {
  const entries: Array<{ key: string; cond: CompiledCondition }> = [];
  for (const [key, cond] of Object.entries(filter)) {
    if (cond === undefined) continue;
    if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
      entries.push({ key, cond: { kind: "eq", value: cond } });
    } else if ("$in" in cond && Array.isArray(cond.$in)) {
      if (cond.$in.length === 0) return { impossible: true, entries: [] };
      const vals = cond.$in, set = vals.length >= 4 ? new Set(vals) : null;
      entries.push({ key, cond: { kind: "in", has: set ? (v) => set.has(v as DbPrimitive) : (v) => vals.includes(v as DbPrimitive) } });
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
    if (cond.kind === "eq") { if (Array.isArray(val) ? !val.includes(cond.value) : val !== cond.value) return false; }
    else if (cond.kind === "in") { if (Array.isArray(val) ? !val.some(cond.has) : !cond.has(val)) return false; }
    else {
      if (typeof val !== "number" || !Number.isFinite(val)) return false;
      if ((cond.gt !== undefined && !(val > cond.gt)) || (cond.gte !== undefined && !(val >= cond.gte)) ||
          (cond.lt !== undefined && !(val < cond.lt)) || (cond.lte !== undefined && !(val <= cond.lte))) return false;
    }
  }
  return true;
}
export const matchesDbFilter = (doc: Record<string, unknown>, filter: DbFilter): boolean => matchesCompiledFilter(doc, compileDbFilter(filter));
export function compareByOrderField(a: Record<string, unknown>, b: Record<string, unknown>, orderBy: DbOrderBy): number {
  const va = a[orderBy.field], vb = b[orderBy.field];
  if (va === vb) return 0;
  if (va === undefined || va === null) return 1;
  if (vb === undefined || vb === null) return -1;
  const cmp = typeof va === "number" && typeof vb === "number" ? va - vb : String(va) < String(vb) ? -1 : String(va) > String(vb) ? 1 : 0;
  return orderBy.direction === "desc" ? -cmp : cmp;
}
export const CRON_JOB_LEASE_PREFIX = "cronJob_" as const;
export const DISPATCH_TICK_LOCK_KEY = "dispatchTickLock" as const;
export const CRON_WATCHDOG_STATUS_KEY = "cronJob_fiveMinuteWatchdog" as const;
export type CronJobLeaseKey = `${typeof CRON_JOB_LEASE_PREFIX}${string}`;
export type ConfigLeaseKey = CronJobLeaseKey | typeof DISPATCH_TICK_LOCK_KEY;
export type ManagedConfigLeaseKey<K extends ConfigLeaseKey = ConfigLeaseKey> =
  K extends typeof CRON_WATCHDOG_STATUS_KEY ? never : K;
export const isConfigLeaseKey = (id: string): id is ConfigLeaseKey =>
  id.startsWith(CRON_JOB_LEASE_PREFIX) || id === DISPATCH_TICK_LOCK_KEY;
type RejectConfigLeaseId<C extends CollectionName, Id extends string> =
  Id extends ConfigLeaseKey ? (C extends "config" ? never : Id) : Id;
export type DbWriteId<C extends CollectionName, Id extends string> =
  AcceptEntityId<CollectionIdBrandMap[C]> & RejectConfigLeaseId<C, Id>;
export type DbWriteDoc<C extends CollectionName, Doc extends BaseDoc, Id extends string> =
  DbDocInput<Doc> & { readonly _id: Id & RejectConfigLeaseId<C, Id> };
export interface DbAdapter {
  readonly isTransaction?: boolean;
  get<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    id: AcceptEntityId<CollectionIdBrandMap[NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>]>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T) | null>;
  find<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    predicate: (doc: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]>;
  findWhere<
    T extends BaseDoc = never,
    C extends CollectionName = CollectionName,
    F extends TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>> = TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  >(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    filter: ExactTypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, F>,
    refine?: (doc: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    options?: DbFindWhereOptions<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  ): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]>;
  insert<T extends BaseDoc = never, C extends CollectionName = CollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : CollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<{ inserted: boolean }>;
  put<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    doc: DbWriteDoc<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>, Id>,
  ): Promise<void>;
  atomicUpdate<T extends BaseDoc = never, C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: [T] extends [never] ? C : PuttableCollectionForDoc<T>,
    id: DbWriteId<NoInfer<[T] extends [never] ? C : PuttableCollectionForDoc<T>>, Id>,
    guard: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => boolean,
    mutate: (current: NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>) => NoInfer<[T] extends [never] ? CollectionDocMap[C] : T>,
  ): Promise<{ updated: boolean; doc: ([T] extends [never] ? CollectionDocMap[C] : T) | null }>;
  remove<C extends PuttableCollectionName = PuttableCollectionName, Id extends string = string>(
    col: C,
    id: DbWriteId<NoInfer<C>, Id>,
  ): Promise<boolean>;
  transaction<T>(fn: (tx: TxDbAdapter) => Promise<T>): Promise<T>;
}
export type DbReadWrite = Omit<DbAdapter, "find" | "findWhere">;
export type TxDbAdapter = DbReadWrite & { readonly isTransaction: true };
const DEFAULT_CHUNK_SIZE = 100;
const CHUNK_CONCURRENCY = 8;
function chunkArray<T>(items: readonly T[], chunkSize?: number): T[][] {
  const size = chunkSize === undefined || !Number.isFinite(chunkSize) ? DEFAULT_CHUNK_SIZE : Math.min(500, Math.max(1, Math.floor(chunkSize)));
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) chunks.push(items.slice(i, i + size));
  return chunks;
}
export async function getManyByIds<T extends BaseDoc = never, C extends CollectionName = CollectionName>(
  db: DbReadWrite,
  collection: [T] extends [never] ? C : CollectionForDoc<T>,
  ids: readonly AcceptEntityId<CollectionIdBrandMap[NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>]>[],
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<Map<string, [T] extends [never] ? CollectionDocMap[C] : T>> {
  type Doc = [T] extends [never] ? CollectionDocMap[C] : T;
  const uniqueIds = [...new Set((ids as readonly string[]).filter((id): id is string => typeof id === "string" && id.length > 0))];
  const result = new Map<string, Doc>();
  if (uniqueIds.length === 0) return result;
  if (db.isTransaction || uniqueIds.length <= 4 || !("findWhere" in db)) {
    for (const doc of await Promise.all(uniqueIds.map((id) => (db as unknown as { get(c: CollectionName, i: string): Promise<Doc | null> }).get(collection, id)))) if (doc) result.set(doc._id, doc);
    return result;
  }
  const batches = await runBounded(chunkArray(uniqueIds, chunkSize), CHUNK_CONCURRENCY, (chunk) => (db as unknown as { findWhere(c: CollectionName, f: DbFilter): Promise<Doc[]> }).findWhere(collection, { _id: { $in: chunk } }));
  for (const docs of batches) for (const doc of docs) result.set(doc._id, doc);
  return result;
}
export async function findWhereChunked<
  T extends BaseDoc = never,
  C extends CollectionName = CollectionName,
  K extends IndexedFieldFor<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>> = IndexedFieldFor<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
  F extends TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>> = TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
>(
  db: DbAdapter,
  collection: [T] extends [never] ? C : CollectionForDoc<T>,
  field: K,
  values: readonly (K extends "_id" ? AcceptEntityId<CollectionIdBrandMap[NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>]> : DbPrimitive)[],
  extraFilter?: ExactTypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, F>,
  chunkSize = DEFAULT_CHUNK_SIZE,
): Promise<([T] extends [never] ? CollectionDocMap[C] : T)[]> {
  type Doc = [T] extends [never] ? CollectionDocMap[C] : T;
  const uniqueValues = [...new Set((values as readonly unknown[]).filter((v): v is DbPrimitive => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))))];
  if (uniqueValues.length === 0) return [];
  const batches = await runBounded(chunkArray(uniqueValues, chunkSize), CHUNK_CONCURRENCY, (chunk) => (db as unknown as { findWhere(c: CollectionName, f: DbFilter): Promise<Doc[]> }).findWhere(collection, { ...(extraFilter ?? {}), [field]: { $in: chunk } }));
  const seen = new Set<string>(), deduped: Doc[] = [];
  for (const docs of batches) for (const d of docs) if (!seen.has(d._id)) { seen.add(d._id); deduped.push(d); }
  return deduped;
}
export async function findFirst<
  T extends BaseDoc = never,
  C extends CollectionName = CollectionName,
  F extends TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>> = TypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>>,
>(
  db: DbAdapter,
  col: [T] extends [never] ? C : CollectionForDoc<T>,
  filter: ExactTypedDbFilter<NoInfer<[T] extends [never] ? C : CollectionForDoc<T>>, F>,
): Promise<([T] extends [never] ? CollectionDocMap[C] : T) | null> {
  type Doc = [T] extends [never] ? CollectionDocMap[C] : T;
  return (await (db as unknown as { findWhere(c: CollectionName, f: DbFilter, r?: undefined, o?: DbFindWhereOptions): Promise<Doc[]> }).findWhere(col, filter as DbFilter, undefined, { limit: 1 }))[0] ?? null;
}
export const isRetryableTxConflictError = (err: unknown): boolean => {
  const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /TRANSACTION_CONFLICT|DATABASE_TRANSACTION_CONFLICT|\b40001\b|\b40P01\b|serialization_failure|deadlock detected/i.test(`${code} ${msg}`);
};
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}
function cloneAndStripUndefined<T extends BaseDoc>(doc: T): T {
  const copy = structuredClone(doc) as Record<string, unknown>;
  for (const k of Object.keys(copy)) if (copy[k] === undefined) delete copy[k];
  return deepFreeze(copy) as T;
}
function getOrCreateMap<K, V>(outer: Map<CollectionName, Map<K, V>>, col: CollectionName): Map<K, V> {
  let inner = outer.get(col);
  if (!inner) outer.set(col, (inner = new Map<K, V>()));
  return inner;
}
const authorizedStateTransitionCol = new AsyncLocalStorage<CollectionName>();
const authorizedConfigLeaseKey = new AsyncLocalStorage<ConfigLeaseKey>();
const authorizedStockWrite = new AsyncLocalStorage<boolean>();
export function assertWeaverStockWriteAllowed(col: CollectionName, op: "put" | "remove" | "atomicUpdate"): void {
  if (col !== COLLECTIONS.WEAVER_STOCK) return;
  if (op === "atomicUpdate" && authorizedStockWrite.getStore() === true) return;
  throw new AppError(ERROR_CODES.FORBIDDEN, `Stock collection "${col}" forbids direct ${op}; use kit/stockLock.ts`, { col, op });
}
export function assertConfigLeaseWriteAllowed(col: CollectionName, id: string): void {
  if (col !== COLLECTIONS.CONFIG || !isConfigLeaseKey(id)) return;
  if (authorizedConfigLeaseKey.getStore() === id) return;
  throw new AppError(
    ERROR_CODES.FORBIDDEN,
    `Config lease key "${id}" forbids direct writes; use config lease helpers in kit/db.ts`,
    { col, id },
  );
}
export function assertStateMachineAtomicUpdateAllowed(col: CollectionName, current: BaseDoc, next: BaseDoc): void {
  if (!STATE_MACHINE_COLLECTIONS.has(col)) return;
  const curRec = current as unknown as { status?: unknown; stage?: unknown };
  const nextRec = next as unknown as { status?: unknown; stage?: unknown };
  if (curRec.status === nextRec.status && curRec.stage === nextRec.stage) return;
  if (authorizedStateTransitionCol.getStore() === col) return;
  throw new AppError(
    ERROR_CODES.FORBIDDEN,
    `State-machine collection "${col}" forbids changing status/stage via atomicUpdate`,
    { col, id: current._id, fromStatus: curRec.status, toStatus: nextRec.status, fromStage: curRec.stage, toStage: nextRec.stage },
  );
}
type RawAtomicUpdateAdapter = {
  insert<T extends BaseDoc>(col: CollectionName, doc: T): Promise<{ inserted: boolean }>;
  atomicUpdate<T extends BaseDoc>(
    col: CollectionName,
    id: string,
    guard: (current: T) => boolean,
    mutate: (current: T) => T,
  ): Promise<{ updated: boolean; doc: T | null }>;
};
function readLeaseField(doc: BaseDoc | null | undefined, field: string): unknown {
  if (!doc || typeof doc !== "object") return undefined;
  const rec = doc as unknown as Record<string, unknown>;
  if (rec[field] !== undefined) return rec[field];
  const val = rec.value;
  return val && typeof val === "object" && !Array.isArray(val) ? (val as Record<string, unknown>)[field] : undefined;
}
const readLeaseHolder = (doc: BaseDoc | null | undefined): string => {
  const raw = readLeaseField(doc, "holderId");
  return typeof raw === "string" ? raw.trim() : "";
};
function readLeaseExpiry(doc: BaseDoc | null | undefined, fallbackTtlMs?: number): number {
  const rawExp = readLeaseField(doc, "leaseExpiresAt") ?? readLeaseField(doc, "expiresAt");
  if (typeof rawExp === "number" && Number.isFinite(rawExp) && rawExp > 0) return rawExp;
  const startedAt = readLeaseField(doc, "startedAt");
  return fallbackTtlMs !== undefined && typeof startedAt === "number" && Number.isFinite(startedAt) ? startedAt + fallbackTtlMs : 0;
}
function isLeaseExpiredOrFree(doc: BaseDoc, now: number, fallbackTtlMs?: number): boolean {
  const status = readLeaseField(doc, "status");
  return (typeof status === "string" && status !== "running") || readLeaseExpiry(doc, fallbackTtlMs) <= now;
}
function validateManagedLeaseArgs(key: string, holderId: string, nowUtcMs: number, ttlMs?: number): string {
  if (!isConfigLeaseKey(key) || key === CRON_WATCHDOG_STATUS_KEY) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `Invalid managed config lease key: "${key}"`, { key });
  }
  const cleanHolder = typeof holderId === "string" ? holderId.trim() : "";
  if (!cleanHolder) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Config lease holderId must be non-empty");
  if (!Number.isFinite(nowUtcMs)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Config lease nowUtcMs must be finite");
  if (ttlMs !== undefined && (!Number.isFinite(ttlMs) || ttlMs <= 0)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Config lease ttlMs must be positive");
  }
  return cleanHolder;
}
async function upsertConfigLeaseCas<T extends BaseDoc>(
  db: DbReadWrite,
  key: ConfigLeaseKey,
  guard: (cur: T) => boolean,
  buildDoc: (prev: T | null) => T,
): Promise<{ updated: boolean; doc: T | null }> {
  const raw = db as unknown as RawAtomicUpdateAdapter;
  return authorizedConfigLeaseKey.run(key, async () => {
    const upd = await raw.atomicUpdate<T>(COLLECTIONS.CONFIG, key, guard, buildDoc);
    if (upd.updated || upd.doc) return upd;
    const fresh = buildDoc(null);
    if ((await raw.insert<T>(COLLECTIONS.CONFIG, fresh)).inserted) return { updated: true, doc: fresh };
    return raw.atomicUpdate<T>(COLLECTIONS.CONFIG, key, guard, buildDoc);
  });
}
export async function acquireConfigLease<T extends BaseDoc = SystemConfigDoc, K extends ConfigLeaseKey = ConfigLeaseKey>(
  db: DbReadWrite,
  opts: { key: K & ManagedConfigLeaseKey<K>; holderId: string; ttlMs: number; nowUtcMs: number; buildDoc: (prev: T | null, lease: { holderId: string; expiresAt: number }) => T },
): Promise<{ acquired: boolean; doc: T | null }> {
  const holderId = validateManagedLeaseArgs(opts.key, opts.holderId, opts.nowUtcMs, opts.ttlMs);
  const expiresAt = opts.nowUtcMs + opts.ttlMs;
  const buildChecked = (prev: T | null): T => {
    const next = opts.buildDoc(prev, { holderId, expiresAt });
    if (next._id !== opts.key || readLeaseHolder(next) !== holderId || readLeaseExpiry(next) !== expiresAt) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Config lease "${opts.key}" acquire doc missing matching _id/holderId/expiresAt`);
    }
    return next;
  };
  const res = await upsertConfigLeaseCas<T>(db, opts.key, (cur) => isLeaseExpiredOrFree(cur, opts.nowUtcMs, opts.ttlMs), buildChecked);
  return { acquired: res.updated, doc: res.doc };
}
export async function renewConfigLease<T extends BaseDoc = SystemConfigDoc, K extends ConfigLeaseKey = ConfigLeaseKey>(
  db: DbReadWrite,
  opts: { key: K & ManagedConfigLeaseKey<K>; holderId: string; ttlMs: number; nowUtcMs: number },
): Promise<{ renewed: boolean; doc: T | null }> {
  const holderId = validateManagedLeaseArgs(opts.key, opts.holderId, opts.nowUtcMs, opts.ttlMs);
  const expiryField = opts.key === DISPATCH_TICK_LOCK_KEY ? "expiresAt" : "leaseExpiresAt";
  const raw = db as unknown as RawAtomicUpdateAdapter;
  const res = await authorizedConfigLeaseKey.run(opts.key, () =>
    raw.atomicUpdate<T>(
      COLLECTIONS.CONFIG,
      opts.key,
      (cur) => readLeaseHolder(cur) === holderId && !isLeaseExpiredOrFree(cur, opts.nowUtcMs, opts.ttlMs),
      (cur) => {
        const nextExp = Math.max(readLeaseExpiry(cur, opts.ttlMs), opts.nowUtcMs + opts.ttlMs);
        const rec = cur as unknown as Record<string, unknown>;
        const curVal = rec.value && typeof rec.value === "object" && !Array.isArray(rec.value) ? (rec.value as Record<string, unknown>) : null;
        return {
          ...rec,
          [expiryField]: nextExp,
          ...(curVal ? { value: { ...curVal, [expiryField]: nextExp } } : {}),
          updatedAt: opts.nowUtcMs,
        } as unknown as T;
      },
    ),
  );
  return { renewed: res.updated, doc: res.doc };
}
export async function releaseConfigLease<T extends BaseDoc = SystemConfigDoc, K extends ConfigLeaseKey = ConfigLeaseKey>(
  db: DbReadWrite,
  opts: { key: K & ManagedConfigLeaseKey<K>; holderId: string; nowUtcMs: number; buildDoc: (current: T) => T },
): Promise<{ released: boolean; doc: T | null }> {
  const holderId = validateManagedLeaseArgs(opts.key, opts.holderId, opts.nowUtcMs);
  const raw = db as unknown as RawAtomicUpdateAdapter;
  const res = await authorizedConfigLeaseKey.run(opts.key, () =>
    raw.atomicUpdate<T>(
      COLLECTIONS.CONFIG,
      opts.key,
      (cur) => readLeaseHolder(cur) === holderId,
      (cur) => {
        const next = opts.buildDoc(cur);
        if (
          next._id !== opts.key ||
          readLeaseHolder(next) !== "" ||
          readLeaseExpiry(next) !== 0 ||
          (opts.key.startsWith(CRON_JOB_LEASE_PREFIX) && readLeaseField(next, "status") === "running")
        ) {
          throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Config lease "${opts.key}" release doc must clear holderId/expiresAt and exit running`);
        }
        return next;
      },
    ),
  );
  return { released: res.updated, doc: res.doc };
}
const LEASE_STATUS_META_KEYS = new Set(["_id", "value", "updatedBy", "updatedAt", "__proto__", "constructor", "prototype"]);
export async function recordCronWatchdogStatus(
  db: DbReadWrite,
  patch: Record<string, unknown>,
  nowUtcMs: number,
): Promise<SystemConfigDoc> {
  if (!Number.isFinite(nowUtcMs)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, "Watchdog status nowUtcMs must be finite");
  const res = await upsertConfigLeaseCas<SystemConfigDoc>(
    db,
    CRON_WATCHDOG_STATUS_KEY,
    () => true,
    (prev) => {
      const merged: Record<string, unknown> = {};
      const prevVal = prev && typeof prev.value === "object" && prev.value !== null && !Array.isArray(prev.value) ? prev.value : {};
      for (const src of [prevVal, prev ?? {}, patch]) {
        for (const [k, v] of Object.entries(src)) {
          if (v !== undefined && !LEASE_STATUS_META_KEYS.has(k)) merged[k] = v;
        }
      }
      return { ...merged, _id: CRON_WATCHDOG_STATUS_KEY, value: merged, updatedBy: "system_cron", updatedAt: nowUtcMs };
    },
  );
  if (!res.updated || !res.doc) throw new AppError(ERROR_CODES.CAS_CONFLICT, `系统配置 ${CRON_WATCHDOG_STATUS_KEY} 并发更新失败，请重试`);
  return res.doc;
}
export type StateDocNonStatusPatch<C extends StateMachineCollectionName> =
  Partial<Omit<CollectionDocMap[C], "_id" | "status" | "stage">> & { readonly status?: never; readonly stage?: never };
export function atomicPatchStateDoc<C extends StateMachineCollectionName>(
  db: DbReadWrite,
  col: C,
  id: AcceptEntityId<CollectionIdBrandMap[NoInfer<C>]>,
  guard: (current: CollectionDocMap[NoInfer<C>]) => boolean,
  patch: (current: CollectionDocMap[NoInfer<C>]) => StateDocNonStatusPatch<NoInfer<C>>,
): Promise<{ updated: boolean; doc: CollectionDocMap[C] | null }> {
  return (db as unknown as RawAtomicUpdateAdapter).atomicUpdate<CollectionDocMap[C]>(
    col,
    id,
    guard,
    (cur) => {
      const p = patch(cur);
      if ("status" in p || "stage" in p) {
        throw new AppError(ERROR_CODES.FORBIDDEN, `State-machine collection "${col}" forbids changing status/stage via atomicPatchStateDoc`, { col, id });
      }
      return { ...cur, ...p };
    },
  );
}
export type TransitionCapabilityHolder = "transition" | "funnelTransition";
const TRANSITION_CAP_BRAND: unique symbol = Symbol("wxtz.transitionCap");
export interface TransitionCapability {
  readonly [TRANSITION_CAP_BRAND]: TransitionCapabilityHolder;
}
const issuedTransitionCapabilities = new Map<TransitionCapability, TransitionCapabilityHolder>();
const claimedTransitionHolders = new Set<TransitionCapabilityHolder>();
export function claimTransitionCapability(holder: TransitionCapabilityHolder): TransitionCapability {
  if (holder !== "transition" && holder !== "funnelTransition") {
    throw new AppError(ERROR_CODES.FORBIDDEN, "Invalid transition capability holder");
  }
  if (claimedTransitionHolders.has(holder)) {
    throw new AppError(ERROR_CODES.FORBIDDEN, `Transition capability "${holder}" already claimed`);
  }
  claimedTransitionHolders.add(holder);
  const cap = Object.freeze({ [TRANSITION_CAP_BRAND]: holder }) as TransitionCapability;
  issuedTransitionCapabilities.set(cap, holder);
  return cap;
}
export function atomicTransitionStateDoc<C extends StateMachineCollectionName>(
  cap: TransitionCapability,
  db: DbReadWrite,
  col: C,
  id: AcceptEntityId<CollectionIdBrandMap[NoInfer<C>]>,
  guard: (current: CollectionDocMap[C]) => boolean,
  mutate: (current: CollectionDocMap[C]) => CollectionDocMap[C],
): Promise<{ updated: boolean; doc: CollectionDocMap[C] | null }> {
  const holder = issuedTransitionCapabilities.get(cap);
  if (!holder || (holder === "funnelTransition" && col !== COLLECTIONS.RECRUIT_FUNNEL)) {
    return Promise.reject(new AppError(ERROR_CODES.FORBIDDEN, `Unauthorized atomicTransitionStateDoc call on "${col}"`, { col, id }));
  }
  return authorizedStateTransitionCol.run(col, () =>
    (db as unknown as RawAtomicUpdateAdapter).atomicUpdate<CollectionDocMap[C]>(col, id, guard, mutate),
  );
}
const STOCK_CAP_BRAND: unique symbol = Symbol("wxtz.stockCap");
export interface StockLockCapability { readonly [STOCK_CAP_BRAND]: "stockLock" }
let issuedStockCap: StockLockCapability | null = null;
export function claimStockLockCapability(): StockLockCapability {
  if (issuedStockCap) throw new AppError(ERROR_CODES.FORBIDDEN, "Stock lock capability already claimed");
  return (issuedStockCap = Object.freeze({ [STOCK_CAP_BRAND]: "stockLock" }) as StockLockCapability);
}
export function atomicMutateWeaverStockDoc(
  cap: StockLockCapability,
  db: DbReadWrite,
  id: AcceptEntityId<CollectionIdBrandMap["weaverStock"]>,
  guard: (current: WeaverStockDoc) => boolean,
  mutate: (current: WeaverStockDoc) => WeaverStockDoc,
): Promise<{ updated: boolean; doc: WeaverStockDoc | null }> {
  if (!issuedStockCap || cap !== issuedStockCap) {
    return Promise.reject(new AppError(ERROR_CODES.FORBIDDEN, "Unauthorized atomicMutateWeaverStockDoc call", { id }));
  }
  return authorizedStockWrite.run(true, () =>
    (db as unknown as RawAtomicUpdateAdapter).atomicUpdate<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, id, guard, mutate),
  );
}
export function assertUniversalSingleDocInvariant(col: CollectionName, doc: BaseDoc, prev?: BaseDoc | null): void {
  if (col === COLLECTIONS.ORDER_PACKAGES) {
    const pkg = doc as OrderPackageDoc;
    const prevPkg = prev as OrderPackageDoc | null | undefined;
    const prevAlreadyEmpty = Boolean(prevPkg && (!Array.isArray(prevPkg.orderIds) || prevPkg.orderIds.length === 0));
    const isQuarantineHold = prevAlreadyEmpty && pkg.status === "manual_hold" && Array.isArray(pkg.orderIds) && pkg.orderIds.length === 0;
    if ((!Array.isArray(pkg.orderIds) || pkg.orderIds.length === 0) && !isQuarantineHold) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `OrderPackageDoc ${pkg._id} requires non-empty orderIds`, { packageId: pkg._id });
    }
    const seenOrderIds = new Set<string>();
    for (const oid of pkg.orderIds) {
      if (typeof oid !== "string" || oid.length === 0 || seenOrderIds.has(oid)) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `OrderPackageDoc ${pkg._id} has invalid or duplicate orderId: ${String(oid)}`, { packageId: pkg._id });
      }
      seenOrderIds.add(oid);
    }
    const violations = checkOrderPackageDisjointAftersaleSets(pkg);
    if (violations.length > 0) {
      throw new AppError(
        ERROR_CODES.INVALID_STATE_TRANSITION,
        `包裹售后集合不变量违背 (${pkg._id})：${violations.join("；")}`,
        { packageId: pkg._id, violations },
      );
    }
    return;
  }
  if (col === COLLECTIONS.WEAVER_ACCOUNTS) {
    const acc = doc as WeaverAccountDoc;
    const yarn = acc.yarnPoolBalanceFen as number;
    const payable = acc.payableBalanceFen as number;
    const deposit = acc.depositFen as number;
    if (!Number.isSafeInteger(yarn)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverAccountDoc ${acc._id} has invalid yarnPoolBalanceFen: ${String(acc.yarnPoolBalanceFen)}`);
    }
    if (!Number.isSafeInteger(payable) || payable < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverAccountDoc ${acc._id} has invalid payableBalanceFen: ${String(acc.payableBalanceFen)}`);
    }
    if (!Number.isSafeInteger(deposit) || deposit < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverAccountDoc ${acc._id} has invalid depositFen: ${String(acc.depositFen)}`);
    }
    if (acc.prepaidYarnBalanceFen !== undefined && (!Number.isSafeInteger(acc.prepaidYarnBalanceFen as number) || (acc.prepaidYarnBalanceFen as number) < 0)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverAccountDoc ${acc._id} has invalid prepaidYarnBalanceFen: ${String(acc.prepaidYarnBalanceFen)}`);
    }
    return;
  }
  if (col === COLLECTIONS.WEAVER_STOCK) {
    const stock = doc as WeaverStockDoc;
    if (!Number.isSafeInteger(stock.availableQty) || stock.availableQty < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} has invalid availableQty: ${String(stock.availableQty)}`);
    }
    if (!Number.isSafeInteger(stock.reservedQty) || stock.reservedQty < 0) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} has invalid reservedQty: ${String(stock.reservedQty)}`);
    }
    if (!Array.isArray(stock.reservations)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} has invalid reservations`);
    }
    let reservedSum = 0;
    for (const r of stock.reservations) {
      if (!Number.isSafeInteger(r.qty) || r.qty <= 0) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} reservation for order ${r.orderId} has invalid qty: ${String(r.qty)}`);
      }
      reservedSum += r.qty;
    }
    if (stock.reservedQty !== reservedSum) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} reservedQty=${stock.reservedQty} != sum(reservations.qty)=${reservedSum}`);
    }
    const activeItems = Array.isArray(stock.items) ? stock.items.filter((it) => !it.clearedAt).length : 0;
    if (stock.availableQty + stock.reservedQty !== activeItems) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `WeaverStockDoc ${stock._id} availableQty(${stock.availableQty}) + reservedQty(${stock.reservedQty}) != active items(${activeItems})`);
    }
    return;
  }
  if (col === COLLECTIONS.LEDGER_ENTRIES) {
    const entry = doc as LedgerEntryDoc;
    if (!Array.isArray(entry.lines) || entry.lines.length < 2) {
      throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `LedgerEntryDoc ${entry._id} requires at least 2 lines`);
    }
    let totalDebit = 0;
    let totalCredit = 0;
    for (const line of entry.lines) {
      const d = line.debitFen as number;
      const c = line.creditFen as number;
      if (!Number.isSafeInteger(d) || d < 0 || !Number.isSafeInteger(c) || c < 0) {
        throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `LedgerEntryDoc ${entry._id} contains non-integer or negative Fen on ${String(line.accountCode)}`);
      }
      if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
        throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `LedgerEntryDoc ${entry._id} line ${String(line.accountCode)} must have exactly one positive side (debit=${d}, credit=${c})`);
      }
      const isWeaverLiab =
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL ||
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN ||
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE ||
        line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT;
      if (isWeaverLiab && (typeof line.subAccountId !== "string" || line.subAccountId.trim().length === 0)) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `LedgerEntryDoc ${entry._id} line ${String(line.accountCode)} requires non-empty subAccountId`);
      }
      totalDebit += d;
      totalCredit += c;
    }
    if (!Number.isSafeInteger(totalDebit) || !Number.isSafeInteger(totalCredit) || totalDebit !== totalCredit || totalDebit <= 0) {
      throw new AppError(ERROR_CODES.LEDGER_UNBALANCED, `LedgerEntryDoc ${entry._id} unbalanced: debit=${totalDebit}, credit=${totalCredit}`);
    }
  }
}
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
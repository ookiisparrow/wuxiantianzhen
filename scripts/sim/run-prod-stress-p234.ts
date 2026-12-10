#!/usr/bin/env node
/**
 * Production-Parity CloudBase Latency & Concurrency Stress Harness (P2, P3, P4).
 *
 * Exercises the REAL `WxCloudDbAdapter(simDb, false, "tcb")` (`500`-doc cursor pagination,
 * `CLOUD_IN_CHUNK_LIMIT = 200`, `MAX_TX_CONFLICT_RETRIES = 3`, `TCB_ESCAPED_CODE_KEY`)
 * backed by a deterministic, instrumented `SimulatedTcbDatabase` with realistic CloudBase
 * network RTT (`45ms ± 15ms`), optimistic-lock `DATABASE_TRANSACTION_CONFLICT` detection,
 * and mid-flight SCF `504` fault injection.
 *
 * Scenarios:
 *   P2 · Batch Write Scaling (`50 / 100 / 150 / 250` rows) for `admin.commitDouyinCsv` &
 *        `admin.importDouyinLogistics`, plus 200-row mid-flight `504` half-commit retry convergence
 *   P3 · 10,000-Order / 300-Weaver / 20,000-LedgerEntry Read-Amplification & Cron Ceiling
 *        (`admin.overview`, `admin.liveSafeStockPlan`, `cron.dispatchTick`,
 *        Cold vs Warm `cron.dailySettleAndReconcile`)
 *   P4 · 100-Way Concurrent Ready-Stock Flash Sale (5 Units) + Optimistic-Lock Conflict Storm
 *        + 20 Duplicate `idempotencyKey` Mobile Retries
 *
 * Usage:
 *   node scripts/sim/run-prod-stress-p234.ts [--only=p2,p3,p4] [--rounds=5] [--base-rtt-ms=45] [--jitter-ms=15]
 */
import assert from "node:assert/strict";
import os from "node:os";
import { performance } from "node:perf_hooks";
import {
  COLLECTIONS,
  DAY_MS,
  ERROR_CODES,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  ZERO_FEN,
  asFen,
  cstMonthBounds,
  type AddressDoc,
  type CollectionName,
  type ExternalOrderIndexDoc,
  type Fen,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type ProductDoc,
  type RegionCode,
  type ShipmentDoc,
  type StyleDoc,
  type SystemConfigDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  WxCloudDbAdapter,
  createMockExternalPorts,
  dispatchCloudAction,
  externalOrderIndexId,
  shipmentId,
  signAdminJwt,
  weaverAccountId,
  weaverStockId,
  type ApiResponse,
  type CloudRequestContext,
  type DbAdapter,
  type DbPrimitive,
  type DouyinLogisticsCsvRow,
  type DouyinOrderCsvRow,
  type TcbCloudCollection,
  type TcbCloudDatabase,
  type WxCloudCommand,
  type WxCloudCommandExpr,
  type WxCloudQuery,
} from "@wxtz/cloud";
import { WorkstationTaskQueue } from "@wxtz/workstation";

// ============================================================================
// Constants & Deterministic PRNG
// ============================================================================

const ADMIN_JWT_SECRET = "wxtz-prod-stress-p234-jwt-secret-2026-min32";
const ADMIN_PASSCODE = "StressP234_Pass_2026!";
const TCB_PAGE_LIMIT = 500;
const TCB_ESCAPED_CODE_KEY = "__wxtz_code";
const SCF_WARN_MS = 15_000;
const SCF_TIMEOUT_MS = 20_000;
const OVERVIEW_WARN_MS = 10_000;

// Anchor at 2026-12-10 12:00:00 CST (04:00:00 UTC) — inside 08:00-22:00 CST dispatch window
const BASE_NOW_MS = Date.UTC(2026, 11, 10, 4, 0, 0);

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Number(((sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(1));
}

function summarizeSeries(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    runs: sorted.length,
    minMs: Number((sorted[0] ?? 0).toFixed(1)),
    medianMs: Number(median(sorted).toFixed(1)),
    p95Ms: Number(percentile(sorted, 95).toFixed(1)),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(1)),
    allMs: values.map((v) => Number(v.toFixed(1))),
  };
}

// ============================================================================
// SimulatedTcbDatabase (Faithful CloudBase TCB SDK + OCC + Fault Injection)
// ============================================================================

type SimCmdExpr =
  | { __cmd: "in"; values: readonly DbPrimitive[]; set: ReadonlySet<DbPrimitive> }
  | { __cmd: "gt"; value: number | string; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr }
  | { __cmd: "gte"; value: number; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr }
  | { __cmd: "lt"; value: number; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr }
  | { __cmd: "lte"; value: number; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr }
  | { __cmd: "and"; exprs: readonly SimCmdExpr[]; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr };

function isSimCmdExpr(v: unknown): v is SimCmdExpr {
  return Boolean(v && typeof v === "object" && "__cmd" in v);
}

function makeChainableCmd(expr: SimCmdExpr): WxCloudCommandExpr & SimCmdExpr {
  const obj = expr as WxCloudCommandExpr & SimCmdExpr;
  obj.and = (other: WxCloudCommandExpr) =>
    makeChainableCmd({ __cmd: "and", exprs: [obj, other as unknown as SimCmdExpr] });
  return obj;
}

function matchesCmdExpr(docVal: unknown, expr: SimCmdExpr): boolean {
  switch (expr.__cmd) {
    case "in":
      return Array.isArray(docVal) ? docVal.some((item) => expr.set.has(item as DbPrimitive)) : expr.set.has(docVal as DbPrimitive);
    case "gt":
      if (typeof expr.value === "string") return typeof docVal === "string" && docVal > expr.value;
      return typeof docVal === "number" && Number.isFinite(docVal) && docVal > expr.value;
    case "gte":
      return typeof docVal === "number" && Number.isFinite(docVal) && docVal >= expr.value;
    case "lt":
      return typeof docVal === "number" && Number.isFinite(docVal) && docVal < expr.value;
    case "lte":
      return typeof docVal === "number" && Number.isFinite(docVal) && docVal <= expr.value;
    case "and":
      return expr.exprs.every((sub) => matchesCmdExpr(docVal, sub));
  }
}

function matchesCloudWhere(doc: Record<string, unknown>, where: Record<string, unknown>, skipKey?: string): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === skipKey || cond === undefined) continue;
    const val = doc[key];
    if (isSimCmdExpr(cond)) {
      if (!matchesCmdExpr(val, cond)) return false;
    } else if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
      if (Array.isArray(val) ? !val.includes(cond) : val !== cond) return false;
    } else if (cond && typeof cond === "object") {
      const obj = cond as Record<string, unknown>;
      if ("$in" in obj && Array.isArray(obj.$in)) {
        const set = new Set(obj.$in);
        if (Array.isArray(val) ? !val.some((item) => set.has(item)) : !set.has(val)) return false;
      } else {
        if (typeof val !== "number" || !Number.isFinite(val)) return false;
        if (typeof obj.$gt === "number" && !(val > obj.$gt)) return false;
        if (typeof obj.$gte === "number" && !(val >= obj.$gte)) return false;
        if (typeof obj.$lt === "number" && !(val < obj.$lt)) return false;
        if (typeof obj.$lte === "number" && !(val <= obj.$lte)) return false;
      }
    }
  }
  return true;
}

function compareField(a: Record<string, unknown>, b: Record<string, unknown>, field: string, dir: "asc" | "desc"): number {
  const va = a[field];
  const vb = b[field];
  if (va === vb) return 0;
  if (va === undefined || va === null) return 1;
  if (vb === undefined || vb === null) return -1;
  const cmp =
    typeof va === "number" && typeof vb === "number"
      ? va - vb
      : String(va) < String(vb) ? -1 : String(va) > String(vb) ? 1 : 0;
  return dir === "desc" ? -cmp : cmp;
}

function lowerBoundById(sorted: readonly Record<string, unknown>[], afterId: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const midId = String(sorted[mid]!._id ?? "");
    if (midId <= afterId) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class SimulatedScfTimeoutError extends Error {
  readonly code = "GATEWAY_TIMEOUT";
  readonly httpStatus = 504;
  constructor(message: string) {
    super(message);
    this.name = "SimulatedScfTimeoutError";
  }
}

export interface TcbDbMetrics {
  totalDbOps: number;
  getOps: number;
  queryPageOps: number;
  writeOps: number;
  txStarted: number;
  txCommitted: number;
  txConflicts: number;
  txExhausted: number;
  docsScanned: number;
  opsByCollection: Record<string, number>;
}

interface FaultInjectionState {
  abortAfterWriteOps?: number;
  hardTimeoutMs?: number;
  armedAtMs: number;
  writesSinceArmed: number;
  triggered: boolean;
  lastError?: SimulatedScfTimeoutError;
}

interface DbSnapshot {
  store: Map<string, Map<string, Record<string, unknown>>>;
  versions: Map<string, Map<string, number>>;
  writeSeq: number;
}

function createTxConflictError(col: string, id: string): Error {
  return Object.assign(new Error(`DATABASE_TRANSACTION_CONFLICT (${col}/${id})`), {
    code: "DATABASE_TRANSACTION_CONFLICT",
  });
}

function createDuplicateKeyError(col: string, id: string): Error {
  return Object.assign(new Error(`DOCUMENT_ALREADY_EXISTS (${col}/${id})`), {
    code: "DOCUMENT_ALREADY_EXISTS",
  });
}

function encodeTcbRawDoc(doc: Record<string, unknown>): Record<string, unknown> {
  const cloned = structuredClone(doc);
  if (Object.prototype.hasOwnProperty.call(cloned, "code")) {
    const { code, ...rest } = cloned;
    return { ...rest, [TCB_ESCAPED_CODE_KEY]: code };
  }
  return cloned;
}

export class SimulatedTcbDatabase implements TcbCloudDatabase {
  readonly command: WxCloudCommand;
  private readonly baseRttMs: number;
  private readonly jitterMs: number;
  private readonly rttScale: number;
  private rng: () => number;
  private rttEnabled = false;

  private store = new Map<string, Map<string, Record<string, unknown>>>();
  private versions = new Map<string, Map<string, number>>();
  private sortedCache = new Map<string, Record<string, unknown>[]>();
  private writeSeq = 0;
  private autoIdSeq = 0;

  private metrics: TcbDbMetrics = this.freshMetrics();
  private fault: FaultInjectionState | null = null;

  constructor(opts: { baseRttMs?: number; jitterMs?: number; rttScale?: number; seed?: number } = {}) {
    this.baseRttMs = opts.baseRttMs ?? 45;
    this.jitterMs = opts.jitterMs ?? 15;
    this.rttScale = opts.rttScale ?? 1;
    this.rng = createMulberry32(opts.seed ?? 20261210);

    this.command = {
      in: (values: DbPrimitive[]) => ({ __cmd: "in", values: [...values], set: new Set(values) }) satisfies SimCmdExpr,
      gt: (value: number | string) => makeChainableCmd({ __cmd: "gt", value }),
      gte: (value: number) => makeChainableCmd({ __cmd: "gte", value }),
      lt: (value: number) => makeChainableCmd({ __cmd: "lt", value }),
      lte: (value: number) => makeChainableCmd({ __cmd: "lte", value }),
      and: (...exprs: unknown[]) => makeChainableCmd({ __cmd: "and", exprs: exprs as SimCmdExpr[] }),
    };
  }

  private freshMetrics(): TcbDbMetrics {
    return {
      totalDbOps: 0,
      getOps: 0,
      queryPageOps: 0,
      writeOps: 0,
      txStarted: 0,
      txCommitted: 0,
      txConflicts: 0,
      txExhausted: 0,
      docsScanned: 0,
      opsByCollection: {},
    };
  }

  reseed(seed: number): void {
    this.rng = createMulberry32(seed);
  }

  setRttEnabled(enabled: boolean): void {
    this.rttEnabled = enabled;
  }

  resetMetrics(): void {
    this.metrics = this.freshMetrics();
  }

  recordTxExhausted(): void {
    this.metrics.txExhausted++;
  }

  getMetrics(): TcbDbMetrics {
    return {
      ...this.metrics,
      opsByCollection: { ...this.metrics.opsByCollection },
    };
  }

  armFault(opts: { abortAfterWriteOps?: number; hardTimeoutMs?: number }): void {
    this.fault = {
      abortAfterWriteOps: opts.abortAfterWriteOps,
      hardTimeoutMs: opts.hardTimeoutMs,
      armedAtMs: performance.now(),
      writesSinceArmed: 0,
      triggered: false,
    };
  }

  disarmFault(): void {
    this.fault = null;
  }

  consumeLastAbortError(): SimulatedScfTimeoutError | null {
    const err = this.fault?.lastError ?? null;
    if (this.fault) this.fault.lastError = undefined;
    return err;
  }

  private checkFault(isWrite: boolean): void {
    if (!this.fault) return;
    if (isWrite) this.fault.writesSinceArmed++;
    if (this.fault.triggered) {
      const err = new SimulatedScfTimeoutError("HTTP 504 Gateway Timeout: SCF execution already terminated");
      this.fault.lastError = err;
      throw err;
    }
    if (
      this.fault.abortAfterWriteOps !== undefined &&
      this.fault.writesSinceArmed >= this.fault.abortAfterWriteOps
    ) {
      this.fault.triggered = true;
      const err = new SimulatedScfTimeoutError(
        `HTTP 504 Gateway Timeout: simulated SCF 20s hard kill after ${this.fault.writesSinceArmed} DB writes`,
      );
      this.fault.lastError = err;
      throw err;
    }
    if (
      this.fault.hardTimeoutMs !== undefined &&
      performance.now() - this.fault.armedAtMs >= this.fault.hardTimeoutMs
    ) {
      this.fault.triggered = true;
      const err = new SimulatedScfTimeoutError(
        `HTTP 504 Gateway Timeout: simulated SCF ${this.fault.hardTimeoutMs}ms hard timeout exceeded`,
      );
      this.fault.lastError = err;
      throw err;
    }
  }

  private sampleRttMs(): number {
    if (!this.rttEnabled) return 0;
    const raw = this.baseRttMs + (this.rng() * 2 - 1) * this.jitterMs;
    return Math.max(1, Math.round(raw * this.rttScale));
  }

  private bumpOp(col: string, kind: "get" | "query" | "write"): void {
    this.metrics.totalDbOps++;
    this.metrics.opsByCollection[col] = (this.metrics.opsByCollection[col] ?? 0) + 1;
    if (kind === "get") this.metrics.getOps++;
    else if (kind === "query") this.metrics.queryPageOps++;
    else this.metrics.writeOps++;
  }

  private getColMap(col: string): Map<string, Record<string, unknown>> {
    let m = this.store.get(col);
    if (!m) this.store.set(col, (m = new Map()));
    return m;
  }

  private getVerMap(col: string): Map<string, number> {
    let m = this.versions.get(col);
    if (!m) this.versions.set(col, (m = new Map()));
    return m;
  }

  private getVersion(col: string, id: string): number {
    return this.versions.get(col)?.get(id) ?? 0;
  }

  private bumpVersion(col: string, id: string): void {
    this.getVerMap(col).set(id, ++this.writeSeq);
    this.sortedCache.delete(col);
  }

  private getSortedById(col: string): Record<string, unknown>[] {
    let cached = this.sortedCache.get(col);
    if (!cached) {
      const m = this.store.get(col);
      cached = m ? [...m.values()] : [];
      cached.sort((a, b) => {
        const ka = String(a._id ?? "");
        const kb = String(b._id ?? "");
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
      this.sortedCache.set(col, cached);
    }
    return cached;
  }

  // Direct fast seeding / inspection (bypasses RTT & telemetry)
  seedDirect(col: CollectionName | string, doc: { _id: string } & Record<string, unknown>): void {
    const raw = encodeTcbRawDoc(doc);
    this.getColMap(col).set(doc._id, raw);
    this.bumpVersion(col, doc._id);
  }

  deleteDocDirect(col: CollectionName | string, id: string): boolean {
    const deleted = this.getColMap(col).delete(id);
    if (deleted) this.bumpVersion(col, id);
    return deleted;
  }

  getDocDirect<T = Record<string, unknown>>(col: CollectionName | string, id: string): T | null {
    const raw = this.store.get(col)?.get(id);
    return raw ? (structuredClone(raw) as T) : null;
  }

  getCollectionDocs<T = Record<string, unknown>>(col: CollectionName | string): T[] {
    const m = this.store.get(col);
    if (!m) return [];
    return [...m.values()].map((d) => structuredClone(d) as T);
  }

  collectionSize(col: CollectionName | string): number {
    return this.store.get(col)?.size ?? 0;
  }

  snapshot(): DbSnapshot {
    const storeCopy = new Map<string, Map<string, Record<string, unknown>>>();
    for (const [col, docs] of this.store) {
      const colCopy = new Map<string, Record<string, unknown>>();
      for (const [id, doc] of docs) colCopy.set(id, structuredClone(doc));
      storeCopy.set(col, colCopy);
    }
    const verCopy = new Map<string, Map<string, number>>();
    for (const [col, vers] of this.versions) {
      verCopy.set(col, new Map(vers));
    }
    return { store: storeCopy, versions: verCopy, writeSeq: this.writeSeq };
  }

  restore(snap: DbSnapshot): void {
    this.store = new Map();
    for (const [col, docs] of snap.store) {
      const colCopy = new Map<string, Record<string, unknown>>();
      for (const [id, doc] of docs) colCopy.set(id, structuredClone(doc));
      this.store.set(col, colCopy);
    }
    this.versions = new Map();
    for (const [col, vers] of snap.versions) {
      this.versions.set(col, new Map(vers));
    }
    this.writeSeq = snap.writeSeq;
    this.sortedCache.clear();
  }

  private async executeWhereQuery(
    col: string,
    whereQuery: Record<string, unknown>,
    orderByField?: string,
    orderByDir: "asc" | "desc" = "asc",
    skipCount = 0,
    limitCount = TCB_PAGE_LIMIT,
  ): Promise<{ data: unknown[] }> {
    this.checkFault(false);
    await sleepMs(this.sampleRttMs());
    this.bumpOp(col, "query");

    const effectiveLimit = Math.min(TCB_PAGE_LIMIT, Math.max(0, Math.floor(limitCount)));
    if (effectiveLimit === 0) return { data: [] };

    const colMap = this.store.get(col);
    if (!colMap || colMap.size === 0) return { data: [] };

    const idCond = whereQuery._id;
    let out: Record<string, unknown>[] = [];

    // Fast path 1: _id equality
    if (typeof idCond === "string") {
      const d = colMap.get(idCond);
      if (d && matchesCloudWhere(d, whereQuery, "_id")) out = [d];
      this.metrics.docsScanned += out.length;
      const sliced = out.slice(skipCount, skipCount + effectiveLimit);
      return { data: sliced.map((d) => structuredClone(d)) };
    }

    // Fast path 2: _id $in
    if (isSimCmdExpr(idCond) && idCond.__cmd === "in") {
      for (const val of idCond.values) {
        if (typeof val !== "string") continue;
        const d = colMap.get(val);
        if (d && matchesCloudWhere(d, whereQuery, "_id")) out.push(d);
      }
      if (orderByField) out.sort((a, b) => compareField(a, b, orderByField, orderByDir));
      const sliced = out.slice(skipCount, skipCount + effectiveLimit);
      this.metrics.docsScanned += sliced.length;
      return { data: sliced.map((d) => structuredClone(d)) };
    }

    // Fast path 3: cursor pagination `orderBy("_id", "asc")` with optional `_id > lastId`
    const isIdCursorAsc =
      orderByField === "_id" &&
      orderByDir === "asc" &&
      (idCond === undefined || (isSimCmdExpr(idCond) && idCond.__cmd === "gt" && typeof idCond.value === "string"));

    if (isIdCursorAsc) {
      const sorted = this.getSortedById(col);
      const startIdx = isSimCmdExpr(idCond) && idCond.__cmd === "gt"
        ? lowerBoundById(sorted, String(idCond.value))
        : 0;
      let skipped = 0;
      for (let i = startIdx; i < sorted.length; i++) {
        const d = sorted[i]!;
        if (!matchesCloudWhere(d, whereQuery, "_id")) continue;
        if (skipped < skipCount) {
          skipped++;
          continue;
        }
        out.push(d);
        if (out.length >= effectiveLimit) break;
      }
      this.metrics.docsScanned += out.length;
      return { data: out.map((d) => structuredClone(d)) };
    }

    // General path
    for (const d of colMap.values()) {
      if (matchesCloudWhere(d, whereQuery)) out.push(d);
    }
    if (orderByField) {
      out.sort((a, b) => compareField(a, b, orderByField, orderByDir));
    }
    const sliced = out.slice(skipCount, skipCount + effectiveLimit);
    this.metrics.docsScanned += sliced.length;
    return { data: sliced.map((d) => structuredClone(d)) };
  }

  collection(name: string): TcbCloudCollection {
    return {
      doc: (id: string) => ({
        get: async () => {
          this.checkFault(false);
          await sleepMs(this.sampleRttMs());
          this.bumpOp(name, "get");
          const d = this.store.get(name)?.get(id);
          if (d) this.metrics.docsScanned += 1;
          return { data: d ? [structuredClone(d)] : [] };
        },
        set: async (payload: Record<string, unknown>) => {
          this.checkFault(true);
          await sleepMs(this.sampleRttMs());
          this.bumpOp(name, "write");
          const stored = { ...structuredClone(payload), _id: id };
          this.getColMap(name).set(id, stored);
          this.bumpVersion(name, id);
          return { updated: 1 };
        },
        remove: async () => {
          this.checkFault(true);
          await sleepMs(this.sampleRttMs());
          this.bumpOp(name, "write");
          const existed = this.getColMap(name).delete(id);
          if (existed) this.bumpVersion(name, id);
          return { deleted: existed ? 1 : 0 };
        },
      }),
      add: async (payload: Record<string, unknown>) => {
        this.checkFault(true);
        await sleepMs(this.sampleRttMs());
        this.bumpOp(name, "write");
        const id = typeof payload._id === "string" && payload._id ? payload._id : `auto_${++this.autoIdSeq}`;
        const colMap = this.getColMap(name);
        if (colMap.has(id)) throw createDuplicateKeyError(name, id);
        colMap.set(id, { ...structuredClone(payload), _id: id });
        this.bumpVersion(name, id);
        return { id };
      },
      where: (query: Record<string, unknown>): WxCloudQuery => {
        let orderField: string | undefined;
        let orderDir: "asc" | "desc" = "asc";
        let skipVal = 0;
        const makeQuery = (): WxCloudQuery => ({
          orderBy: (field: string, order: "asc" | "desc") => {
            orderField = field;
            orderDir = order;
            return makeQuery();
          },
          skip: (offset: number) => {
            skipVal = Math.max(0, Math.floor(offset));
            return makeQuery();
          },
          limit: (n: number) => ({
            get: () => this.executeWhereQuery(name, query, orderField, orderDir, skipVal, n),
          }),
        });
        return makeQuery();
      },
    };
  }

  async runTransaction<T>(fn: (tx: TcbCloudDatabase) => Promise<T>): Promise<T> {
    this.metrics.txStarted++;
    const staged = new Map<string, Map<string, Record<string, unknown> | null>>();
    const stagedAdds = new Map<string, Set<string>>();
    const readVersions = new Map<string, Map<string, number>>();

    const getStagedCol = (col: string) => {
      let m = staged.get(col);
      if (!m) staged.set(col, (m = new Map()));
      return m;
    };
    const getReadVerCol = (col: string) => {
      let m = readVersions.get(col);
      if (!m) readVersions.set(col, (m = new Map()));
      return m;
    };
    const snapshotReadVersion = (col: string, id: string): number => {
      const rv = getReadVerCol(col);
      if (!rv.has(id)) rv.set(id, this.getVersion(col, id));
      return rv.get(id)!;
    };
    const assertNotMutated = (col: string, id: string): void => {
      const rv = readVersions.get(col);
      if (rv?.has(id) && this.getVersion(col, id) !== rv.get(id)) {
        this.metrics.txConflicts++;
        throw createTxConflictError(col, id);
      }
    };

    const txDb: TcbCloudDatabase = {
      command: this.command,
      runTransaction: <R>(inner: (t: TcbCloudDatabase) => Promise<R>) => inner(txDb),
      collection: (col: string): TcbCloudCollection => ({
        doc: (id: string) => ({
          get: async () => {
            this.checkFault(false);
            await sleepMs(this.sampleRttMs());
            this.bumpOp(col, "get");
            const sb = staged.get(col);
            if (sb?.has(id)) {
              const v = sb.get(id);
              if (v) this.metrics.docsScanned += 1;
              return { data: v ? [structuredClone(v)] : [] };
            }
            snapshotReadVersion(col, id);
            const committed = this.store.get(col)?.get(id);
            if (committed) this.metrics.docsScanned += 1;
            return { data: committed ? [structuredClone(committed)] : [] };
          },
          set: async (payload: Record<string, unknown>) => {
            this.checkFault(true);
            await sleepMs(this.sampleRttMs());
            this.bumpOp(col, "write");
            // Real CloudBase / MongoDB write-conflict detection when a concurrently committed tx mutated our read doc
            assertNotMutated(col, id);
            snapshotReadVersion(col, id);
            getStagedCol(col).set(id, { ...structuredClone(payload), _id: id });
            return { updated: 1 };
          },
          remove: async () => {
            this.checkFault(true);
            await sleepMs(this.sampleRttMs());
            this.bumpOp(col, "write");
            assertNotMutated(col, id);
            snapshotReadVersion(col, id);
            const sb = getStagedCol(col);
            const existed = sb.has(id) ? sb.get(id) !== null : Boolean(this.store.get(col)?.has(id));
            sb.set(id, null);
            return { deleted: existed ? 1 : 0 };
          },
        }),
        add: async (payload: Record<string, unknown>) => {
          this.checkFault(true);
          await sleepMs(this.sampleRttMs());
          this.bumpOp(col, "write");
          const id = typeof payload._id === "string" && payload._id ? payload._id : `auto_${++this.autoIdSeq}`;
          const sb = getStagedCol(col);
          const alreadyExists = sb.has(id) ? sb.get(id) !== null : Boolean(this.store.get(col)?.has(id));
          if (alreadyExists) throw createDuplicateKeyError(col, id);
          snapshotReadVersion(col, id);
          sb.set(id, { ...structuredClone(payload), _id: id });
          let addSet = stagedAdds.get(col);
          if (!addSet) stagedAdds.set(col, (addSet = new Set()));
          addSet.add(id);
          return { id };
        },
        where: () => {
          throw new Error("Transaction where() query is forbidden in CloudBase TCB");
        },
      }),
    };

    const result = await fn(txDb);

    // Simulate realistic CloudBase tx.commit() network RTT (45ms ± 15ms) so OCC contention windows match production
    this.checkFault(false);
    await sleepMs(this.sampleRttMs());

    // Atomic synchronous validation & commit (zero await inside commit critical section)
    this.checkFault(false);
    for (const [col, rv] of readVersions) {
      for (const [id, expectedVer] of rv) {
        if (this.getVersion(col, id) !== expectedVer) {
          this.metrics.txConflicts++;
          throw createTxConflictError(col, id);
        }
      }
    }
    for (const [col, addIds] of stagedAdds) {
      const colMap = this.store.get(col);
      if (!colMap) continue;
      for (const id of addIds) {
        if (colMap.has(id)) {
          this.metrics.txConflicts++;
          throw createTxConflictError(col, id);
        }
      }
    }
    for (const [col, sb] of staged) {
      const colMap = this.getColMap(col);
      for (const [id, val] of sb) {
        if (val === null) colMap.delete(id);
        else colMap.set(id, val);
        this.bumpVersion(col, id);
      }
    }
    this.metrics.txCommitted++;
    return result;
  }
}

/**
 * Thin observer proxy wrapping the REAL `WxCloudDbAdapter(simDb, false, "tcb")` so we
 * record `txExhausted` whenever `WxCloudDbAdapter`'s internal retry loop (`MAX_TX_CONFLICT_RETRIES = 3`)
 * exhausts all retries and propagates `DATABASE_TRANSACTION_CONFLICT`.
 */
function createInstrumentedTcbAdapter(simDb: SimulatedTcbDatabase): DbAdapter {
  const realAdapter = new WxCloudDbAdapter(simDb, false, "tcb");
  const isTxConflict = (err: unknown): boolean => {
    const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
    const msg = err instanceof Error ? err.message : String(err);
    return /DATABASE_TRANSACTION_CONFLICT|TRANSACTION_CONFLICT/i.test(`${code} ${msg}`);
  };
  return new Proxy(realAdapter, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async <T>(fn: (tx: DbAdapter) => Promise<T>): Promise<T> => {
          try {
            return await target.transaction(fn);
          } catch (err) {
            if (isTxConflict(err)) simDb.recordTxExhausted();
            throw err;
          }
        };
      }
      if (prop === "atomicUpdate") {
        return async (...args: Parameters<DbAdapter["atomicUpdate"]>) => {
          try {
            return await target.atomicUpdate(...args);
          } catch (err) {
            if (isTxConflict(err)) simDb.recordTxExhausted();
            throw err;
          }
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

// ============================================================================
// Shared Seeding & Context Helpers
// ============================================================================

const PROVINCES: ReadonlyArray<{ province: string; city: string; district: string; region: RegionCode }> = [
  { province: "浙江省", city: "杭州市", district: "余杭区", region: "jzh" },
  { province: "江苏省", city: "苏州市", district: "姑苏区", region: "jzh" },
  { province: "上海市", city: "上海市", district: "徐汇区", region: "jzh" },
  { province: "广东省", city: "广州市", district: "天河区", region: "south_central" },
  { province: "湖北省", city: "武汉市", district: "武昌区", region: "south_central" },
  { province: "北京市", city: "北京市", district: "朝阳区", region: "north" },
  { province: "四川省", city: "成都市", district: "武侯区", region: "sw_ygc" },
  { province: "陕西省", city: "西安市", district: "雁塔区", region: "nw" },
];

function buildStyleDoc(idx: number): StyleDoc {
  const sku = `TZ-STRESS-0${idx + 1}`;
  return {
    _id: sku,
    name: `无限天真压测挂件0${idx + 1}号`,
    riskClass: "core",
    standardMin: 60 + idx * 15,
    patternId: `pat_${sku}`,
    yarnBom: [{ yarnCode: "YARN_WHITE_01", netWeightG: 15 }],
    wasteRateBp: 1500,
    extraAccessoryCostFen: asFen(200),
    materialCostFen: asFen(450),
    yarnPoolAccrualFen: asFen(500),
    craftFeeFen: asFen(2000 + idx * 200),
    weaverShipShareFen: ZERO_FEN,
    ownerType: "platform",
    qcOwner: "reviewer_or_admin",
    royaltyFen: ZERO_FEN,
    creatorQcFeeFen: ZERO_FEN,
    trafficCommissionBp: 0,
    requiresEnrollment: false,
    status: "active",
  };
}

function buildProductDoc(style: StyleDoc, idx: number, saleType: ProductDoc["saleType"] = "made_to_order"): ProductDoc {
  return {
    _id: `prod_${style._id}`,
    skuCode: style._id,
    saleType,
    title: style.name,
    coverFileIds: [`cloud://cover_${style._id}.jpg`],
    detailFileIds: [`cloud://detail_${style._id}.jpg`],
    priceFen: asFen(5800 + idx * 500),
    buyerShipFeeFen: ZERO_FEN,
    etaText: saleType === "ready_stock" ? "24小时内发货" : "3-5天发出",
    sortOrder: idx + 1,
    isOnSale: true,
    updatedAt: BASE_NOW_MS - DAY_MS,
  };
}

function buildWeaverAndAddr(
  idPrefix: string,
  idx: number,
  opts: { doudianAddrSyncState?: UserDoc["doudianAddrSyncState"]; now?: number } = {},
): { user: UserDoc; addr: AddressDoc; acc: WeaverAccountDoc } {
  const now = opts.now ?? BASE_NOW_MS;
  const loc = PROVINCES[idx % PROVINCES.length]!;
  const uid = `usr_${idPrefix}_${String(idx + 1).padStart(4, "0")}`;
  const addrId = `addr_send_${uid}`;
  const weaverNo = `W${String(idx + 1).padStart(4, "0")}`;
  const syncState = opts.doudianAddrSyncState ?? "synced";
  const user: UserDoc = {
    _id: uid,
    weaverOpenid: `wx_w_${uid}`,
    phone: `138${String(10000000 + idx).slice(0, 8)}`,
    nickname: `织女${weaverNo}`,
    realName: `织女${weaverNo}`,
    roles: ["weaver"],
    tags: [],
    verifyLevel: "full",
    weaverNo,
    regionCode: loc.region,
    poolTier: "priority",
    shippingMode: "auto_pickup",
    pool: "live",
    cityQuotaKey: `${loc.province}-${loc.city}`,
    funnelStage: "approved",
    contractSignedAt: now - 30 * DAY_MS,
    contractVersion: "2026-v1",
    acceptingOrders: true,
    acceptsTrial: true,
    restDays: [],
    dailyCapacityMin: 360,
    speedFactor: 1.0,
    stockQuota: {},
    creditScore: 100 + (idx % 20),
    consecutiveTimeouts: 0,
    exitStatus: "active",
    doudianShopId: "D1",
    doudianAddressAlias: `D1-${weaverNo}-织女${weaverNo}`,
    doudianAddrSyncState: syncState,
    defaultSendAddrId: addrId,
    createdAt: now - 40 * DAY_MS,
    updatedAt: now - DAY_MS,
  };
  const addr: AddressDoc = {
    _id: addrId,
    ownerUserId: uid,
    type: "weaver_send",
    contactName: `织女${weaverNo}`,
    contactPhone: user.phone,
    province: loc.province,
    city: loc.city,
    district: loc.district,
    detail: `手作街 ${idx + 1} 号`,
    isDefault: true,
    createdAt: now - 40 * DAY_MS,
    updatedAt: now - DAY_MS,
  };
  const acc: WeaverAccountDoc = {
    _id: weaverAccountId(uid),
    userId: uid,
    yarnPoolBalanceFen: ZERO_FEN,
    payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN,
    version: 1,
    updatedAt: now - DAY_MS,
  };
  return { user, addr, acc };
}

function seedBaseConfigs(simDb: SimulatedTcbDatabase, now: number): void {
  const configs: SystemConfigDoc[] = [
    {
      _id: "finance",
      value: {
        legalEntityId: "sole_prop",
        monthlyRevenueTaxAlertFen: 8_000_000,
        taxBrakeFen: 9_500_000,
        solePropMonthlyCeilingFen: 10_000_000,
      },
      updatedAt: now - DAY_MS,
    },
    {
      _id: "dispatch",
      value: {
        dispatchStart: "08:00",
        dispatchEnd: "22:00",
        miniappHorizonDays: 3,
        douyinHorizonDays: 5,
        reviewSlaHours: 24,
        cancelFreeHours: 12,
        stallPingHours: 24,
        stallReclaimHours: 6,
        stockClearDays: 7,
      },
      updatedAt: now - DAY_MS,
    },
    {
      _id: "doudian",
      value: {
        driver: "ego_cdp",
        shipPolicy: "auto",
        presaleCoolMin: 120,
        spotCoolMin: 30,
      },
      updatedAt: now - DAY_MS,
    },
    {
      _id: "payment",
      value: { mchId: "MCH_SOLE_2026", oldMchId: "MCH_SOLE_2026", selfShipReimbFen: 800 },
      updatedAt: now - DAY_MS,
    },
  ];
  for (const c of configs) simDb.seedDirect(COLLECTIONS.CONFIG, c as unknown as { _id: string } & Record<string, unknown>);
}

function makeAdminCtx(db: DbAdapter, now: number): CloudRequestContext {
  const token = signAdminJwt({ sub: "usr_admin_stress", role: "admin", exp: now + 12 * HOUR_MS }, ADMIN_JWT_SECRET);
  return {
    db,
    ports: createMockExternalPorts(),
    invocationSource: "http_gateway",
    adminJwtSecret: ADMIN_JWT_SECRET,
    adminPasscode: ADMIN_PASSCODE,
    adminToken: token,
    legalEntityId: "sole_prop",
    wxpayMchId: "MCH_SOLE_2026",
    nowUtcMs: now,
  };
}

function makeCronCtx(db: DbAdapter, now: number): CloudRequestContext {
  return {
    db,
    ports: createMockExternalPorts(),
    invocationSource: "timer",
    adminJwtSecret: ADMIN_JWT_SECRET,
    legalEntityId: "sole_prop",
    wxpayMchId: "MCH_SOLE_2026",
    nowUtcMs: now,
  };
}

function makeBuyerCtx(db: DbAdapter, openid: string, now: number): CloudRequestContext {
  return {
    db,
    ports: createMockExternalPorts(),
    app: "mp-buyer",
    openid,
    invocationSource: "mp_client",
    adminJwtSecret: ADMIN_JWT_SECRET,
    legalEntityId: "sole_prop",
    wxpayMchId: "MCH_SOLE_2026",
    nowUtcMs: now,
  };
}

// ============================================================================
// P2 · Real CloudBase RTT Batch Write Scaling & Mid-Flight 504 Half-Commit Retry
// ============================================================================

interface P2BatchMeasurement {
  action: "admin.commitDouyinCsv" | "admin.importDouyinLogistics";
  batchSize: number;
  wallMs: number;
  msPerRow: number;
  exceeds15sWarn: boolean;
  exceeds20sScfTimeout: boolean;
  rowsProcessedVerified: number;
  totalDbOps: number;
  getOps: number;
  queryPageOps: number;
  writeOps: number;
  txStarted: number;
  txCommitted: number;
  txConflicts: number;
  docsScanned: number;
}

function makeDouyinOrderRows(batchTag: number, count: number, styles: readonly StyleDoc[]): DouyinOrderCsvRow[] {
  const rows: DouyinOrderCsvRow[] = [];
  for (let i = 0; i < count; i++) {
    const loc = PROVINCES[i % PROVINCES.length]!;
    const style = styles[i % styles.length]!;
    // 19-digit Doudian ID always ending in '7' (never '0000' Excel-corrupted)
    const extId = `69412026${String(batchTag).padStart(2, "0")}${String(i + 1).padStart(8, "0")}7`;
    rows.push({
      externalOrderId: extId,
      skuCode: style._id,
      qty: 1,
      paidFen: 5800,
      province: loc.province,
      city: loc.city,
      maskedName: `买**${i + 1}`,
      // Unique 4-digit suffix per order so each row creates its own package (predictable 1:1 count)
      maskedPhone: `139****${String(1000 + (batchTag * 1000 + i) % 8999)}`,
      doudianShopId: "D1",
    });
  }
  return rows;
}

async function runP2(opts: { baseRttMs: number; jitterMs: number; rttScale: number }) {
  console.log("\n=== [P2] Real CloudBase RTT Batch Write Scaling (50 / 100 / 150 / 250) & Mid-Flight 504 Half-Commit ===");
  const simDb = new SimulatedTcbDatabase({ ...opts, seed: 20260201 });
  const db = createInstrumentedTcbAdapter(simDb);
  const now = BASE_NOW_MS;

  // 1. Seed 5 active styles + 20 weavers (RTT disabled)
  simDb.setRttEnabled(false);
  seedBaseConfigs(simDb, now);
  const styles: StyleDoc[] = [];
  for (let i = 0; i < 5; i++) {
    const st = buildStyleDoc(i);
    styles.push(st);
    simDb.seedDirect(COLLECTIONS.STYLES, st as unknown as { _id: string } & Record<string, unknown>);
  }
  const weaverIds: string[] = [];
  for (let i = 0; i < 20; i++) {
    const { user, addr, acc } = buildWeaverAndAddr("w_p2", i, { now });
    weaverIds.push(user._id);
    simDb.seedDirect(COLLECTIONS.USERS, user as unknown as { _id: string } & Record<string, unknown>);
    simDb.seedDirect(COLLECTIONS.ADDRESSES, addr as unknown as { _id: string } & Record<string, unknown>);
    simDb.seedDirect(COLLECTIONS.WEAVER_ACCOUNTS, acc as unknown as { _id: string } & Record<string, unknown>);
  }

  const batchSizes = [50, 100, 150, 250] as const;
  const commitResults: P2BatchMeasurement[] = [];
  const logisticsResults: P2BatchMeasurement[] = [];

  // 2. Benchmark admin.commitDouyinCsv AND admin.importDouyinLogistics across 50 / 100 / 150 / 250
  for (let bIdx = 0; bIdx < batchSizes.length; bIdx++) {
    const batchSize = batchSizes[bIdx]!;
    const rows = makeDouyinOrderRows(10 + bIdx, batchSize, styles);

    // 2a. admin.commitDouyinCsv
    simDb.setRttEnabled(true);
    simDb.resetMetrics();
    const t0 = performance.now();
    const commitRes = await dispatchCloudAction(makeAdminCtx(db, now), "admin.commitDouyinCsv", {
      orderRows: rows,
      confirmZeroRefundsToday: true,
      doudianShopId: "D1",
      dispatchableAtMs: now + 2 * HOUR_MS,
    });
    const commitWallMs = performance.now() - t0;
    const commitMetrics = simDb.getMetrics();

    assert.equal(commitRes.ok, true, `P2 commitDouyinCsv(${batchSize}) failed: ${JSON.stringify(commitRes)}`);
    const commitData = commitRes.data as { createdPackages: number; mergedOrders: number };
    assert.equal(
      commitData.createdPackages + commitData.mergedOrders,
      batchSize,
      `P2 commitDouyinCsv(${batchSize}) processed mismatch: ${JSON.stringify(commitData)}`,
    );

    const cm: P2BatchMeasurement = {
      action: "admin.commitDouyinCsv",
      batchSize,
      wallMs: Number(commitWallMs.toFixed(1)),
      msPerRow: Number((commitWallMs / batchSize).toFixed(1)),
      exceeds15sWarn: commitWallMs > SCF_WARN_MS,
      exceeds20sScfTimeout: commitWallMs > SCF_TIMEOUT_MS,
      rowsProcessedVerified: commitData.createdPackages + commitData.mergedOrders,
      totalDbOps: commitMetrics.totalDbOps,
      getOps: commitMetrics.getOps,
      queryPageOps: commitMetrics.queryPageOps,
      writeOps: commitMetrics.writeOps,
      txStarted: commitMetrics.txStarted,
      txCommitted: commitMetrics.txCommitted,
      txConflicts: commitMetrics.txConflicts,
      docsScanned: commitMetrics.docsScanned,
    };
    commitResults.push(cm);
    console.log(
      `  [P2 commitDouyinCsv] rows=${batchSize} wallMs=${cm.wallMs} (${cm.msPerRow}ms/row) ` +
        `ops=${cm.totalDbOps} tx=${cm.txStarted} >15s=${cm.exceeds15sWarn} >20s=${cm.exceeds20sScfTimeout}`,
    );

    // Prepare those freshly created packages into `ready_to_ship` so `admin.importDouyinLogistics` performs REAL
    // state transitions (`ready_to_ship -> shipped` + shipment upsert + weaver speed update), never a no-op!
    simDb.setRttEnabled(false);
    const logisticsRows: DouyinLogisticsCsvRow[] = [];
    for (let i = 0; i < rows.length; i++) {
      const extId = rows[i]!.externalOrderId;
      const idxDoc = simDb.getDocDirect<ExternalOrderIndexDoc>(
        COLLECTIONS.EXTERNAL_ORDER_INDEX,
        externalOrderIndexId("douyin_online", extId),
      );
      assert.ok(idxDoc?.packageId, `Missing externalOrderIndex for ${extId}`);
      const pkg = simDb.getDocDirect<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxDoc.packageId);
      assert.ok(pkg, `Missing package ${idxDoc.packageId}`);
      const assignedWeaverId = weaverIds[i % weaverIds.length]!;
      simDb.seedDirect(COLLECTIONS.ORDER_PACKAGES, {
        ...pkg,
        status: "ready_to_ship",
        assignedWeaverId,
        acceptedAt: now - 4 * HOUR_MS,
        bagQrCode: `BAG_P2_${batchSize}_${i}`,
        version: pkg.version + 1,
        updatedAt: now - HOUR_MS,
      } as unknown as { _id: string } & Record<string, unknown>);
      simDb.seedDirect(COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(pkg._id),
        packageId: pkg._id,
        fulfillMode: "douyin_online",
        carrierCode: "yunda",
        trackingNo: `YD_PRE_${batchSize}_${String(i + 1).padStart(5, "0")}`,
        pickupRetryCount: 0,
        status: "pickup_scheduled",
        version: 1,
        updatedAt: now - 30 * MINUTE_MS,
      } as unknown as { _id: string } & Record<string, unknown>);

      logisticsRows.push({
        externalOrderId: extId,
        trackingNo: `YD_PRE_${batchSize}_${String(i + 1).padStart(5, "0")}`,
        carrierCode: "yunda",
        courierName: "李师傅",
        courierPhone: "13911112222",
        pickedUpAtMs: now - 5 * MINUTE_MS,
      });
    }

    // 2b. admin.importDouyinLogistics
    simDb.setRttEnabled(true);
    simDb.resetMetrics();
    const tLog0 = performance.now();
    const logRes = await dispatchCloudAction(makeAdminCtx(db, now), "admin.importDouyinLogistics", {
      rows: logisticsRows,
    });
    const logWallMs = performance.now() - tLog0;
    const logMetrics = simDb.getMetrics();

    assert.equal(logRes.ok, true, `P2 importDouyinLogistics(${batchSize}) failed: ${JSON.stringify(logRes)}`);
    const logData = logRes.data as { shippedUpdated: number; notFoundIds: string[] };
    assert.equal(logData.notFoundIds.length, 0, `P2 importDouyinLogistics(${batchSize}) had notFoundIds`);
    assert.equal(
      logData.shippedUpdated,
      batchSize,
      `P2 importDouyinLogistics(${batchSize}) expected ${batchSize} shipped updates, got ${logData.shippedUpdated}`,
    );

    const lm: P2BatchMeasurement = {
      action: "admin.importDouyinLogistics",
      batchSize,
      wallMs: Number(logWallMs.toFixed(1)),
      msPerRow: Number((logWallMs / batchSize).toFixed(1)),
      exceeds15sWarn: logWallMs > SCF_WARN_MS,
      exceeds20sScfTimeout: logWallMs > SCF_TIMEOUT_MS,
      rowsProcessedVerified: logData.shippedUpdated,
      totalDbOps: logMetrics.totalDbOps,
      getOps: logMetrics.getOps,
      queryPageOps: logMetrics.queryPageOps,
      writeOps: logMetrics.writeOps,
      txStarted: logMetrics.txStarted,
      txCommitted: logMetrics.txCommitted,
      txConflicts: logMetrics.txConflicts,
      docsScanned: logMetrics.docsScanned,
    };
    logisticsResults.push(lm);
    console.log(
      `  [P2 importDouyinLogistics] rows=${batchSize} wallMs=${lm.wallMs} (${lm.msPerRow}ms/row) ` +
        `ops=${lm.totalDbOps} tx=${lm.txStarted} >15s=${lm.exceeds15sWarn} >20s=${lm.exceeds20sScfTimeout}`,
    );
  }

  // Compute max safe chunk size (<= 15s headroom under 20s SCF hard limit)
  const avgCommitMsPerRow =
    commitResults.reduce((acc, r) => acc + r.wallMs, 0) / commitResults.reduce((acc, r) => acc + r.batchSize, 0);
  const avgLogisticsMsPerRow =
    logisticsResults.reduce((acc, r) => acc + r.wallMs, 0) / logisticsResults.reduce((acc, r) => acc + r.batchSize, 0);
  // Reserve 500ms fixed preload overhead
  const maxSafeCommitChunkSize = Math.max(1, Math.floor((SCF_WARN_MS - 500) / avgCommitMsPerRow));
  const maxSafeLogisticsChunkSize = Math.max(1, Math.floor((SCF_WARN_MS - 500) / avgLogisticsMsPerRow));

  // 3. Half-Commit 504 Crash + WorkstationTaskQueue Retry Convergence (isolated fresh DB)
  console.log("  [P2 Half-Commit 504] Running 200-row commitDouyinCsv with mid-flight SCF 504 kill after ~120 orders...");
  const halfDb = new SimulatedTcbDatabase({ ...opts, seed: 20260202 });
  const halfAdapter = createInstrumentedTcbAdapter(halfDb);
  halfDb.setRttEnabled(false);
  seedBaseConfigs(halfDb, now);
  for (const st of styles) halfDb.seedDirect(COLLECTIONS.STYLES, st as unknown as { _id: string } & Record<string, unknown>);

  const batch200 = makeDouyinOrderRows(77, 200, styles);

  // Each new order row executes 4 writes inside its tx (insert idx, insert order, insert pkg, put idx).
  // Arm abort at write #482 (right inside row 121's transaction -> rows 1..120 committed, row 121 rolled back!).
  halfDb.setRttEnabled(true);
  halfDb.resetMetrics();
  halfDb.armFault({ abortAfterWriteOps: 120 * 4 + 2 });

  const originalConsoleError = console.error;
  let capturedAbortAttempt = 0;
  let ordersPersistedAfter504 = 0;
  let packagesPersistedAfter504 = 0;
  let indicesPersistedAfter504 = 0;
  let attempt1WallMs = 0;
  let attempt2WallMs = 0;

  let virtualClock = now;
  const queue = new WorkstationTaskQueue({
    queuePath: null,
    retryBackoffMs: [10, 20, 40],
    maxAttempts: 3,
    nowFn: () => virtualClock,
    executor: async () => {
      capturedAbortAttempt++;
      const tStart = performance.now();
      let res: ApiResponse;
      // Silence expected router INTERNAL_ERROR console dump from simulated SCF kill
      console.error = () => {};
      try {
        res = await dispatchCloudAction(makeAdminCtx(halfAdapter, now), "admin.commitDouyinCsv", {
          orderRows: batch200,
          confirmZeroRefundsToday: true,
          doudianShopId: "D1",
          dispatchableAtMs: now + 2 * HOUR_MS,
        });
      } finally {
        console.error = originalConsoleError;
      }
      const abortErr = halfDb.consumeLastAbortError();
      if (abortErr) {
        attempt1WallMs = Number((performance.now() - tStart).toFixed(1));
        ordersPersistedAfter504 = halfDb.collectionSize(COLLECTIONS.ORDERS);
        packagesPersistedAfter504 = halfDb.collectionSize(COLLECTIONS.ORDER_PACKAGES);
        indicesPersistedAfter504 = halfDb.collectionSize(COLLECTIONS.EXTERNAL_ORDER_INDEX);
        // Simulate API Gateway returning HTTP 504 Gateway Timeout to WorkstationTaskQueue
        throw new Error(`HTTP 504 Gateway Timeout: ${abortErr.message}`);
      }
      attempt2WallMs = Number((performance.now() - tStart).toFixed(1));
      if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
      return res.data;
    },
  });

  const enq = queue.enqueue({
    kind: "sync_orders",
    idempotencyKey: "p2_half_commit_200_rows",
    payload: { count: 200 },
  });
  assert.equal(enq.deduplicated, false);

  // Attempt 1: hits simulated 504 mid-flight after ~120 committed orders
  const drain1 = await queue.drain();
  assert.equal(drain1.failed, 1, "Attempt 1 must fail with simulated 504");
  assert.equal(queue.getSnapshot().counts.retrying, 1, "WorkstationTaskQueue must schedule transient retry after 504");
  assert.ok(
    ordersPersistedAfter504 >= 80 && ordersPersistedAfter504 < 200,
    `Expected partial commit (80..199 orders) persisted before 504 kill, got ${ordersPersistedAfter504}`,
  );
  assert.equal(
    ordersPersistedAfter504,
    packagesPersistedAfter504,
    "Mid-flight transaction rollback must keep committed orders === packages",
  );
  assert.equal(
    ordersPersistedAfter504,
    indicesPersistedAfter504,
    "Mid-flight transaction rollback must leave 0 orphaned index docs",
  );

  // Attempt 2: disarm fault, advance queue retry clock, drain exact same 200-row batch!
  halfDb.disarmFault();
  virtualClock += 100;
  const drain2 = await queue.drain();
  queue.dispose();
  assert.equal(drain2.succeeded, 1, "Attempt 2 retry must succeed");
  assert.equal(capturedAbortAttempt, 2, "Expected exactly 2 task attempts (504 -> retry success)");

  // STRICT CONVERGENCE ASSERTIONS
  const finalOrders = halfDb.getCollectionDocs<OrderDoc>(COLLECTIONS.ORDERS);
  const finalPackages = halfDb.getCollectionDocs<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES);
  const finalIndices = halfDb.getCollectionDocs<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX);

  const uniqueExtOrderIds = new Set(finalOrders.map((o) => o.externalOrderId));
  const uniqueOrderIds = new Set(finalOrders.map((o) => o._id));
  const uniquePkgIds = new Set(finalPackages.map((p) => p._id));
  const orderIdSet = new Set(finalOrders.map((o) => o._id));
  const pkgIdSet = new Set(finalPackages.map((p) => p._id));

  let duplicateOrders = finalOrders.length - uniqueExtOrderIds.size;
  const pkgExtOrderIds = finalPackages.flatMap((p) => p.externalOrderIds);
  const duplicatePackages = pkgExtOrderIds.length - new Set(pkgExtOrderIds).size;
  const orphanedIndexDocs = finalIndices.filter(
    (idx) => !idx.orderId || !idx.packageId || !orderIdSet.has(idx.orderId) || !pkgIdSet.has(idx.packageId),
  ).length;

  assert.equal(finalOrders.length, 200, `Expected exactly 200 orders after retry, got ${finalOrders.length}`);
  assert.equal(uniqueExtOrderIds.size, 200, `Expected 200 unique externalOrderIds, got ${uniqueExtOrderIds.size}`);
  assert.equal(uniqueOrderIds.size, 200);
  assert.equal(finalPackages.length, 200, `Expected exactly 200 unique packages after retry, got ${finalPackages.length}`);
  assert.equal(uniquePkgIds.size, 200);
  assert.equal(duplicateOrders, 0, `Detected ${duplicateOrders} duplicate orders!`);
  assert.equal(duplicatePackages, 0, `Detected ${duplicatePackages} duplicate packages!`);
  assert.equal(orphanedIndexDocs, 0, `Detected ${orphanedIndexDocs} orphaned index docs!`);
  assert.equal(finalIndices.length, 200, `Expected 200 index docs, got ${finalIndices.length}`);

  console.log(
    `  [P2 Half-Commit 504] attempt1(504)=${ordersPersistedAfter504} persisted in ${attempt1WallMs}ms -> ` +
      `attempt2(retry)=${attempt2WallMs}ms -> final=${finalOrders.length} orders / ${finalPackages.length} pkgs / ` +
      `${orphanedIndexDocs} orphaned indices [PASS]`,
  );

  return {
    commitDouyinCsv: commitResults,
    importDouyinLogistics: logisticsResults,
    scalingSummary: {
      avgCommitMsPerRow: Number(avgCommitMsPerRow.toFixed(1)),
      avgLogisticsMsPerRow: Number(avgLogisticsMsPerRow.toFixed(1)),
      maxSafeCommitChunkSizeUnder15s: maxSafeCommitChunkSize,
      maxSafeLogisticsChunkSizeUnder15s: maxSafeLogisticsChunkSize,
      commitBreached20sAtRows: commitResults.filter((r) => r.exceeds20sScfTimeout).map((r) => r.batchSize),
      logisticsBreached20sAtRows: logisticsResults.filter((r) => r.exceeds20sScfTimeout).map((r) => r.batchSize),
    },
    halfCommit504Retry: {
      batchSize: 200,
      attempt1WallMs,
      attempt2WallMs,
      ordersPersistedBefore504: ordersPersistedAfter504,
      packagesPersistedBefore504: packagesPersistedAfter504,
      indicesPersistedBefore504: indicesPersistedAfter504,
      finalUniqueOrders: uniqueExtOrderIds.size,
      finalUniquePackages: uniquePkgIds.size,
      duplicateOrders,
      duplicatePackages,
      orphanedIndexDocs,
      queueFinalStatus: queue.getSnapshot().tasks[0]?.status ?? "unknown",
      correctnessPassed: true,
    },
  };
}

// ============================================================================
// P3 · 10,000-Order / 300-Weaver / 20,000-LedgerEntry Read-Amplification & Cron
// ============================================================================

async function runP3(opts: { baseRttMs: number; jitterMs: number; rttScale: number; rounds: number }) {
  console.log(
    `\n=== [P3] 10,000-Order / 300-Weaver / 20,000-LedgerEntry Read-Amplification & Cron (${opts.rounds} rounds) ===`,
  );
  const simDb = new SimulatedTcbDatabase({ ...opts, seed: 20260301 });
  const db = createInstrumentedTcbAdapter(simDb);
  const now = BASE_NOW_MS;
  const { startUtcMs: monthStartMs } = cstMonthBounds(now);

  // 1. Fast in-memory pre-seeding (RTT disabled)
  const seedT0 = performance.now();
  simDb.setRttEnabled(false);
  seedBaseConfigs(simDb, now);

  const styles: StyleDoc[] = [];
  for (let i = 0; i < 5; i++) {
    const st = buildStyleDoc(i);
    styles.push(st);
    simDb.seedDirect(COLLECTIONS.STYLES, st as unknown as { _id: string } & Record<string, unknown>);
    const prod = buildProductDoc(st, i, "made_to_order");
    simDb.seedDirect(COLLECTIONS.PRODUCTS, prod as unknown as { _id: string } & Record<string, unknown>);
  }

  // 300 approved live weavers (270 synced + 30 pending_sync so addressTodos is realistically exercised)
  const weaverIds: string[] = [];
  const weaverBalances = new Map<string, { payable: number; yarn: number }>();
  for (let i = 0; i < 300; i++) {
    const syncState = i < 270 ? "synced" : "pending_sync";
    const { user, addr, acc } = buildWeaverAndAddr("w_p3", i, { doudianAddrSyncState: syncState, now });
    weaverIds.push(user._id);
    weaverBalances.set(user._id, { payable: 0, yarn: 0 });
    simDb.seedDirect(COLLECTIONS.USERS, user as unknown as { _id: string } & Record<string, unknown>);
    simDb.seedDirect(COLLECTIONS.ADDRESSES, addr as unknown as { _id: string } & Record<string, unknown>);
    simDb.seedDirect(COLLECTIONS.WEAVER_ACCOUNTS, acc as unknown as { _id: string } & Record<string, unknown>);
  }

  // 10,000 paid/fulfilled Douyin orders in current CST month
  const monthSpanMs = Math.max(HOUR_MS, now - monthStartMs - MINUTE_MS);
  for (let i = 0; i < 10_000; i++) {
    const st = styles[i % styles.length]!;
    const ts = monthStartMs + 1000 + Math.floor((i / 10_000) * monthSpanMs);
    const ord: OrderDoc = {
      _id: `ord_p3_${String(i + 1).padStart(6, "0")}`,
      channel: "douyin_online",
      legalEntityId: "sole_prop",
      doudianShopId: "D1",
      externalOrderId: `6941202630${String(i + 1).padStart(8, "0")}7`,
      skuCode: st._id,
      qty: 1,
      totalPaidFen: asFen(5800),
      buyerShipFeeFen: ZERO_FEN,
      status: i < 7000 ? "fulfilled" : "paid",
      paidAt: ts,
      createdAt: ts,
      updatedAt: ts,
    };
    simDb.seedDirect(COLLECTIONS.ORDERS, ord as unknown as { _id: string } & Record<string, unknown>);
  }

  const mkSnapItem = (st: StyleDoc) => ({
    skuCode: st._id,
    skuName: st.name,
    qty: 1,
    standardMin: st.standardMin,
    yarnBomSnapshot: [{ yarnCode: "YARN_WHITE_01", consumedG: 18 }],
    materialCostFen: st.materialCostFen,
    craftFeeFen: st.craftFeeFen,
    yarnPoolAccrualFen: st.yarnPoolAccrualFen,
    weaverShipShareFen: st.weaverShipShareFen,
    saleType: "made_to_order" as const,
  });

  // 500 confirming packages with dispatchableAt <= now (ready to dispatch simultaneously)
  for (let i = 0; i < 500; i++) {
    const st = styles[i % styles.length]!;
    const loc = PROVINCES[i % PROVINCES.length]!;
    const pkgId = `pkg_p3_conf_${String(i + 1).padStart(4, "0")}`;
    const pkg: OrderPackageDoc = {
      _id: pkgId,
      channel: "douyin_online",
      legalEntityId: "sole_prop",
      doudianShopId: "D1",
      poolTarget: "live",
      orderIds: [`ord_p3_${String(i + 7001).padStart(6, "0")}`],
      externalOrderIds: [`6941202630${String(i + 7001).padStart(8, "0")}7`],
      buyerProvince: loc.province,
      buyerCity: loc.city,
      mergeKey: `mk_conf_${i}`,
      itemsSnapshot: [mkSnapItem(st)],
      totalMin: st.standardMin,
      status: "confirming",
      isReadyStockReuse: false,
      attemptCount: 0,
      reviewMode: "required",
      dispatchableAt: now - (500 - i) * 1000,
      dueAt: now + 5 * DAY_MS,
      version: 1,
      updatedAt: now - 2 * HOUR_MS,
    };
    simDb.seedDirect(COLLECTIONS.ORDER_PACKAGES, pkg as unknown as { _id: string } & Record<string, unknown>);
  }

  // 200 ready_to_ship packages + shipments
  for (let i = 0; i < 200; i++) {
    const st = styles[i % styles.length]!;
    const loc = PROVINCES[i % PROVINCES.length]!;
    const wid = weaverIds[i % 270]!;
    const pkgId = `pkg_p3_rts_${String(i + 1).padStart(4, "0")}`;
    const pkg: OrderPackageDoc = {
      _id: pkgId,
      channel: "douyin_online",
      legalEntityId: "sole_prop",
      doudianShopId: "D1",
      poolTarget: "live",
      orderIds: [`ord_p3_${String(i + 7501).padStart(6, "0")}`],
      externalOrderIds: [`6941202630${String(i + 7501).padStart(8, "0")}7`],
      buyerProvince: loc.province,
      buyerCity: loc.city,
      itemsSnapshot: [mkSnapItem(st)],
      totalMin: st.standardMin,
      status: "ready_to_ship",
      assignedWeaverId: wid,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      bagQrCode: `BAG_RTS_${i + 1}`,
      dispatchableAt: now - 2 * DAY_MS,
      acceptedAt: now - 36 * HOUR_MS,
      dueAt: now + 3 * DAY_MS,
      version: 4,
      updatedAt: now - HOUR_MS,
    };
    simDb.seedDirect(COLLECTIONS.ORDER_PACKAGES, pkg as unknown as { _id: string } & Record<string, unknown>);
    const ship: ShipmentDoc = {
      _id: shipmentId(pkgId),
      packageId: pkgId,
      fulfillMode: "douyin_online",
      carrierCode: "yunda",
      trackingNo: i < 100 ? `YD_RTS_${String(i + 1).padStart(6, "0")}` : undefined,
      pickupRetryCount: 0,
      status: i < 100 ? "pickup_scheduled" : "ready_to_ship",
      version: 1,
      updatedAt: now - 30 * MINUTE_MS,
    };
    simDb.seedDirect(COLLECTIONS.SHIPMENTS, ship as unknown as { _id: string } & Record<string, unknown>);
  }

  // 100 shipped packages + shipments
  for (let i = 0; i < 100; i++) {
    const st = styles[i % styles.length]!;
    const loc = PROVINCES[i % PROVINCES.length]!;
    const wid = weaverIds[i % 270]!;
    const pkgId = `pkg_p3_shp_${String(i + 1).padStart(4, "0")}`;
    const pkg: OrderPackageDoc = {
      _id: pkgId,
      channel: "douyin_online",
      legalEntityId: "sole_prop",
      doudianShopId: "D1",
      poolTarget: "live",
      orderIds: [`ord_p3_${String(i + 7701).padStart(6, "0")}`],
      externalOrderIds: [`6941202630${String(i + 7701).padStart(8, "0")}7`],
      buyerProvince: loc.province,
      buyerCity: loc.city,
      itemsSnapshot: [mkSnapItem(st)],
      totalMin: st.standardMin,
      status: "shipped",
      assignedWeaverId: wid,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      dispatchableAt: now - 4 * DAY_MS,
      acceptedAt: now - 3 * DAY_MS,
      shippedAt: now - 12 * HOUR_MS,
      dueAt: now + DAY_MS,
      version: 5,
      updatedAt: now - 6 * HOUR_MS - i * 1000,
    };
    simDb.seedDirect(COLLECTIONS.ORDER_PACKAGES, pkg as unknown as { _id: string } & Record<string, unknown>);
    const ship: ShipmentDoc = {
      _id: shipmentId(pkgId),
      packageId: pkgId,
      fulfillMode: "douyin_online",
      carrierCode: "zhongtong",
      trackingNo: `ZT_SHP_${String(i + 1).padStart(6, "0")}`,
      shippingCostFen: asFen(550),
      pickedUpAt: now - 12 * HOUR_MS,
      pickupRetryCount: 0,
      status: "in_transit",
      version: 2,
      updatedAt: now - 6 * HOUR_MS - i * 1000,
    };
    simDb.seedDirect(COLLECTIONS.SHIPMENTS, ship as unknown as { _id: string } & Record<string, unknown>);
  }

  // 50 active aftersale packages (15 cancel_pickup_pending, 15 pending_review, 10 in_transit_intercept, 10 signed_return_pending)
  const aftersaleSpecs: Array<{
    state: NonNullable<OrderPackageDoc["aftersaleState"]>;
    pkgStatus: OrderPackageDoc["status"];
    shipStatus: ShipmentDoc["status"];
  }> = [
    ...Array.from({ length: 15 }, () => ({ state: "cancel_pickup_pending" as const, pkgStatus: "ready_to_ship" as const, shipStatus: "pickup_scheduled" as const })),
    ...Array.from({ length: 15 }, () => ({ state: "pending_review" as const, pkgStatus: "making" as const, shipStatus: "ready_to_ship" as const })),
    ...Array.from({ length: 10 }, () => ({ state: "in_transit_intercept" as const, pkgStatus: "shipped" as const, shipStatus: "in_transit" as const })),
    ...Array.from({ length: 10 }, () => ({ state: "signed_return_pending" as const, pkgStatus: "signed" as const, shipStatus: "signed" as const })),
  ];
  for (let i = 0; i < aftersaleSpecs.length; i++) {
    const spec = aftersaleSpecs[i]!;
    const st = styles[i % styles.length]!;
    const loc = PROVINCES[i % PROVINCES.length]!;
    const wid = weaverIds[i % 270]!;
    const pkgId = `pkg_p3_as_${String(i + 1).padStart(4, "0")}`;
    const extId = `6941202630${String(i + 7801).padStart(8, "0")}7`;
    const pkg: OrderPackageDoc = {
      _id: pkgId,
      channel: "douyin_online",
      legalEntityId: "sole_prop",
      doudianShopId: "D1",
      poolTarget: "live",
      orderIds: [`ord_p3_${String(i + 7801).padStart(6, "0")}`],
      externalOrderIds: [extId],
      buyerProvince: loc.province,
      buyerCity: loc.city,
      itemsSnapshot: [mkSnapItem(st)],
      totalMin: st.standardMin,
      status: spec.pkgStatus,
      assignedWeaverId: wid,
      isReadyStockReuse: false,
      attemptCount: 1,
      reviewMode: "required",
      aftersaleState: spec.state,
      aftersaleOrderIds: [extId],
      aftersaleRequestedAt: now - 2 * HOUR_MS,
      aftersaleNote: `压测售后状态 ${spec.state}`,
      dispatchableAt: now - 3 * DAY_MS,
      acceptedAt: now - 2 * DAY_MS,
      dueAt: now + 2 * DAY_MS,
      version: 4,
      updatedAt: now - MINUTE_MS * (i + 1),
    };
    simDb.seedDirect(COLLECTIONS.ORDER_PACKAGES, pkg as unknown as { _id: string } & Record<string, unknown>);
    if (spec.pkgStatus !== "making") {
      simDb.seedDirect(COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(pkgId),
        packageId: pkgId,
        fulfillMode: "douyin_online",
        carrierCode: "yunda",
        trackingNo: `YD_AS_${String(i + 1).padStart(6, "0")}`,
        pickupRetryCount: 0,
        status: spec.shipStatus,
        version: 2,
        updatedAt: now - HOUR_MS,
      } as unknown as { _id: string } & Record<string, unknown>);
    }
  }

  // 20,000 balanced ledgerEntries across the 300 weavers (strictly matching weaverAccounts!)
  const ledgerBaseTs = monthStartMs - 10 * DAY_MS;
  for (let i = 0; i < 20_000; i++) {
    const wid = weaverIds[i % 300]!;
    const craftFen = asFen(2000);
    const yarnFen = asFen(500);
    const bal = weaverBalances.get(wid)!;
    bal.payable += 2000;
    bal.yarn += 500;
    const entry: LedgerEntryDoc = {
      _id: `le_p3_${String(i + 1).padStart(6, "0")}`,
      eventType: "pkg_accrue",
      bizId: `pkg_hist_${i + 1}`,
      legalEntityId: "sole_prop",
      payeeId: wid,
      subAccountIds: [wid],
      lines: [
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: craftFen, creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: wid, debitFen: ZERO_FEN, creditFen: craftFen },
        { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnFen, creditFen: ZERO_FEN },
        { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: wid, debitFen: ZERO_FEN, creditFen: yarnFen },
      ],
      memo: `历史计提 ${i + 1}`,
      createdAt: ledgerBaseTs + i * 1000,
    };
    simDb.seedDirect(COLLECTIONS.LEDGER_ENTRIES, entry as unknown as { _id: string } & Record<string, unknown>);
  }
  const maxSeededLedgerTs = ledgerBaseTs + 19_999 * 1000;

  // Update all 300 weaverAccounts to match the exact 20,000 ledger entries
  for (const wid of weaverIds) {
    const bal = weaverBalances.get(wid)!;
    const acc: WeaverAccountDoc = {
      _id: weaverAccountId(wid),
      userId: wid,
      yarnPoolBalanceFen: asFen(bal.yarn),
      payableBalanceFen: asFen(bal.payable),
      depositFen: ZERO_FEN,
      version: 2,
      updatedAt: now - HOUR_MS,
    };
    simDb.seedDirect(COLLECTIONS.WEAVER_ACCOUNTS, acc as unknown as { _id: string } & Record<string, unknown>);
  }

  const seedMs = Number((performance.now() - seedT0).toFixed(1));
  console.log(
    `  [P3 Seed] Done in ${seedMs}ms: orders=${simDb.collectionSize(COLLECTIONS.ORDERS)}, ` +
      `users=${simDb.collectionSize(COLLECTIONS.USERS)}, packages=${simDb.collectionSize(COLLECTIONS.ORDER_PACKAGES)}, ` +
      `ledgerEntries=${simDb.collectionSize(COLLECTIONS.LEDGER_ENTRIES)}, accounts=${simDb.collectionSize(COLLECTIONS.WEAVER_ACCOUNTS)}`,
  );

  // Snapshot baseline before enabling RTT so dispatchTick & Cold/Warm reconcile can cleanly restore between rounds
  const baseSnap = simDb.snapshot();
  const rounds = opts.rounds;

  // 2a. admin.overview (5 rounds)
  simDb.setRttEnabled(true);
  const overviewTimes: number[] = [];
  let overviewLastMetrics: TcbDbMetrics | null = null;
  let overviewVerifiedSalesFen = 0;
  for (let r = 0; r < rounds; r++) {
    simDb.resetMetrics();
    const t0 = performance.now();
    const res = await dispatchCloudAction(makeAdminCtx(db, now), "admin.overview", {});
    const dt = performance.now() - t0;
    assert.equal(res.ok, true, `P3 admin.overview round ${r + 1} failed: ${JSON.stringify(res)}`);
    const data = res.data as {
      currentMonthSalesFen: number;
      readyToShipCount: number;
      coolingOrders: unknown[];
      aftersaleCases: unknown[];
    };
    assert.equal(data.currentMonthSalesFen, 10_000 * 5800, "admin.overview must aggregate all 10,000 month orders");
    assert.equal(data.coolingOrders.length, 500, "admin.overview must observe all 500 confirming orders");
    overviewVerifiedSalesFen = data.currentMonthSalesFen;
    overviewTimes.push(dt);
    overviewLastMetrics = simDb.getMetrics();
  }
  const overviewStats = summarizeSeries(overviewTimes);
  console.log(
    `  [P3 admin.overview] ${rounds} rounds: median=${overviewStats.medianMs}ms (min=${overviewStats.minMs} max=${overviewStats.maxMs}) ` +
      `ops=${overviewLastMetrics!.totalDbOps} pages=${overviewLastMetrics!.queryPageOps} docsScanned=${overviewLastMetrics!.docsScanned} ` +
      `>10s=${overviewStats.medianMs > OVERVIEW_WARN_MS} >20s=${overviewStats.medianMs > SCF_TIMEOUT_MS}`,
  );

  // 2b. admin.liveSafeStockPlan (5 rounds)
  const stockPlanTimes: number[] = [];
  let stockPlanLastMetrics: TcbDbMetrics | null = null;
  let stockPlanSkuCount = 0;
  for (let r = 0; r < rounds; r++) {
    simDb.resetMetrics();
    const t0 = performance.now();
    const res = await dispatchCloudAction(makeAdminCtx(db, now), "admin.liveSafeStockPlan", {});
    const dt = performance.now() - t0;
    assert.equal(res.ok, true, `P3 admin.liveSafeStockPlan round ${r + 1} failed: ${JSON.stringify(res)}`);
    const data = res.data as Record<string, { totalSafeQty: number }>;
    stockPlanSkuCount = Object.keys(data).length;
    assert.equal(stockPlanSkuCount, 5, "admin.liveSafeStockPlan must compute all 5 active styles");
    stockPlanTimes.push(dt);
    stockPlanLastMetrics = simDb.getMetrics();
  }
  const stockPlanStats = summarizeSeries(stockPlanTimes);
  console.log(
    `  [P3 admin.liveSafeStockPlan] ${rounds} rounds: median=${stockPlanStats.medianMs}ms (min=${stockPlanStats.minMs} max=${stockPlanStats.maxMs}) ` +
      `ops=${stockPlanLastMetrics!.totalDbOps} pages=${stockPlanLastMetrics!.queryPageOps} docsScanned=${stockPlanLastMetrics!.docsScanned} ` +
      `>10s=${stockPlanStats.medianMs > OVERVIEW_WARN_MS} >20s=${stockPlanStats.medianMs > SCF_TIMEOUT_MS}`,
  );

  // 2c. cron.dispatchTick (500 confirming orders crossing cooling simultaneously! 5 rounds, restoring snapshot each round)
  const dispatchTimes: number[] = [];
  let dispatchLastMetrics: TcbDbMetrics | null = null;
  let dispatchLastOutcome = { promotedConfirming: 0, dispatchedCount: 0, movedToManualHold: 0 };
  for (let r = 0; r < rounds; r++) {
    simDb.setRttEnabled(false);
    simDb.restore(baseSnap);
    simDb.setRttEnabled(true);
    simDb.resetMetrics();
    const t0 = performance.now();
    const res = await dispatchCloudAction(makeCronCtx(db, now), "cron.dispatchTick", {});
    const dt = performance.now() - t0;
    assert.equal(res.ok, true, `P3 cron.dispatchTick round ${r + 1} failed: ${JSON.stringify(res)}`);
    const data = res.data as { promotedConfirming: number; dispatchedCount: number; movedToManualHold: number };
    assert.equal(data.promotedConfirming, 300, `Expected 300 confirming promoted (DEFAULT_MAX_WAITING_PER_TICK), got ${data.promotedConfirming}`);
    assert.equal(data.dispatchedCount, 300, `Expected 300 dispatched in single tick, got ${data.dispatchedCount}`);
    dispatchLastOutcome = data;
    dispatchTimes.push(dt);
    dispatchLastMetrics = simDb.getMetrics();
    console.log(
      `    round ${r + 1}/${rounds}: wallMs=${dt.toFixed(1)}ms promoted=${data.promotedConfirming} ` +
        `dispatched=${data.dispatchedCount} ops=${dispatchLastMetrics.totalDbOps} tx=${dispatchLastMetrics.txStarted} ` +
        `>20s=${dt > SCF_TIMEOUT_MS}`,
    );
  }
  const dispatchStats = summarizeSeries(dispatchTimes);
  console.log(
    `  [P3 cron.dispatchTick] ${rounds} rounds: median=${dispatchStats.medianMs}ms (min=${dispatchStats.minMs} max=${dispatchStats.maxMs}) ` +
      `promoted=${dispatchLastOutcome.promotedConfirming}/500 dispatched=${dispatchLastOutcome.dispatchedCount} ` +
      `ops=${dispatchLastMetrics!.totalDbOps} tx=${dispatchLastMetrics!.txStarted} >20s=${dispatchStats.medianMs > SCF_TIMEOUT_MS}`,
  );

  // 2d. cron.dailySettleAndReconcile — Cold (NO checkpoint, 20,000 ledgerEntries) vs Warm (WITH checkpoint, +50 new entries)
  // Interleaved A/B (Cold -> Warm) for `rounds` rounds per benchmark-checklist Q5!
  const coldTimes: number[] = [];
  const warmTimes: number[] = [];
  let coldLastMetrics: TcbDbMetrics | null = null;
  let warmLastMetrics: TcbDbMetrics | null = null;

  for (let r = 0; r < rounds; r++) {
    // COLD: Restore baseline (no ledgerReconcileCheckpoint, exactly 20,000 ledgerEntries)
    simDb.setRttEnabled(false);
    simDb.restore(baseSnap);
    simDb.deleteDocDirect(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint");
    simDb.setRttEnabled(true);
    simDb.resetMetrics();

    const tCold0 = performance.now();
    const coldRes = await dispatchCloudAction(makeCronCtx(db, now), "cron.dailySettleAndReconcile", {});
    const coldDt = performance.now() - tCold0;
    assert.equal(coldRes.ok, true, `P3 dailySettleAndReconcile COLD round ${r + 1} failed: ${JSON.stringify(coldRes)}`);
    const coldData = coldRes.data as { reconciledWeavers: number; mismatches: string[] };
    assert.equal(coldData.reconciledWeavers, 300, "Cold reconcile must verify all 300 weavers");
    assert.equal(coldData.mismatches.length, 0, `Cold reconcile ledger mismatches: ${JSON.stringify(coldData.mismatches)}`);
    coldTimes.push(coldDt);
    coldLastMetrics = simDb.getMetrics();

    // Verify checkpoint was persisted by Cold run
    const savedCkpt = simDb.getDocDirect<SystemConfigDoc>(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint");
    assert.ok(savedCkpt?.value, "Cold dailySettleAndReconcile must persist config/ledgerReconcileCheckpoint");

    // Seed +50 new balanced ledger entries (+ corresponding weaverAccount updates) after checkpoint timestamp
    simDb.setRttEnabled(false);
    for (let k = 0; k < 50; k++) {
      const wid = weaverIds[k % 300]!;
      const craftFen = asFen(2200);
      const yarnFen = asFen(500);
      const entry: LedgerEntryDoc = {
        _id: `le_p3_warm_r${r}_${String(k + 1).padStart(3, "0")}`,
        eventType: "pkg_accrue",
        bizId: `pkg_warm_r${r}_${k + 1}`,
        legalEntityId: "sole_prop",
        payeeId: wid,
        subAccountIds: [wid],
        lines: [
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: craftFen, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: wid, debitFen: ZERO_FEN, creditFen: craftFen },
          { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: yarnFen, creditFen: ZERO_FEN },
          { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: wid, debitFen: ZERO_FEN, creditFen: yarnFen },
        ],
        memo: `增量计提 r${r}#${k + 1}`,
        createdAt: maxSeededLedgerTs + (k + 1) * 1000,
      };
      simDb.seedDirect(COLLECTIONS.LEDGER_ENTRIES, entry as unknown as { _id: string } & Record<string, unknown>);
      const curAcc = simDb.getDocDirect<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wid))!;
      simDb.seedDirect(COLLECTIONS.WEAVER_ACCOUNTS, {
        ...curAcc,
        payableBalanceFen: asFen((curAcc.payableBalanceFen as number) + 2200),
        yarnPoolBalanceFen: asFen((curAcc.yarnPoolBalanceFen as number) + 500),
        version: curAcc.version + 1,
        updatedAt: now,
      } as unknown as { _id: string } & Record<string, unknown>);
    }

    // WARM: Run with incremental checkpoint + 50 new entries
    simDb.setRttEnabled(true);
    simDb.resetMetrics();
    const tWarm0 = performance.now();
    const warmRes = await dispatchCloudAction(makeCronCtx(db, now + 60_000), "cron.dailySettleAndReconcile", {});
    const warmDt = performance.now() - tWarm0;
    assert.equal(warmRes.ok, true, `P3 dailySettleAndReconcile WARM round ${r + 1} failed: ${JSON.stringify(warmRes)}`);
    const warmData = warmRes.data as { reconciledWeavers: number; mismatches: string[] };
    assert.equal(warmData.reconciledWeavers, 300, "Warm reconcile must verify all 300 weavers");
    assert.equal(warmData.mismatches.length, 0, `Warm reconcile ledger mismatches: ${JSON.stringify(warmData.mismatches)}`);
    warmTimes.push(warmDt);
    warmLastMetrics = simDb.getMetrics();
  }

  const coldStats = summarizeSeries(coldTimes);
  const warmStats = summarizeSeries(warmTimes);
  const speedupRatio = warmStats.medianMs > 0 ? Number((coldStats.medianMs / warmStats.medianMs).toFixed(2)) : 0;

  console.log(
    `  [P3 cron.dailySettleAndReconcile COLD] ${rounds} rounds: median=${coldStats.medianMs}ms ` +
      `(min=${coldStats.minMs} max=${coldStats.maxMs}) ops=${coldLastMetrics!.totalDbOps} ` +
      `pages=${coldLastMetrics!.queryPageOps} docsScanned=${coldLastMetrics!.docsScanned} >20s=${coldStats.medianMs > SCF_TIMEOUT_MS}`,
  );
  console.log(
    `  [P3 cron.dailySettleAndReconcile WARM] ${rounds} rounds: median=${warmStats.medianMs}ms ` +
      `(min=${warmStats.minMs} max=${warmStats.maxMs}) ops=${warmLastMetrics!.totalDbOps} ` +
      `pages=${warmLastMetrics!.queryPageOps} docsScanned=${warmLastMetrics!.docsScanned} ` +
      `speedup=${speedupRatio}x >20s=${warmStats.medianMs > SCF_TIMEOUT_MS}`,
  );

  return {
    dataset: {
      ordersInCurrentMonth: 10_000,
      liveWeavers: 300,
      confirmingPackagesReady: 500,
      readyToShipPackages: 200,
      shippedPackages: 100,
      activeAftersalePackages: 50,
      balancedLedgerEntries: 20_000,
      seedWallMs: seedMs,
    },
    adminOverview: {
      ...overviewStats,
      exceeds10s: overviewStats.medianMs > OVERVIEW_WARN_MS,
      exceeds20s: overviewStats.medianMs > SCF_TIMEOUT_MS,
      verifiedMonthSalesFen: overviewVerifiedSalesFen,
      metricsPerCall: overviewLastMetrics,
    },
    adminLiveSafeStockPlan: {
      ...stockPlanStats,
      exceeds10s: stockPlanStats.medianMs > OVERVIEW_WARN_MS,
      exceeds20s: stockPlanStats.medianMs > SCF_TIMEOUT_MS,
      verifiedStylesComputed: stockPlanSkuCount,
      metricsPerCall: stockPlanLastMetrics,
    },
    cronDispatchTick: {
      ...dispatchStats,
      exceeds10s: dispatchStats.medianMs > OVERVIEW_WARN_MS,
      exceeds20s: dispatchStats.medianMs > SCF_TIMEOUT_MS,
      confirmingBacklogInput: 500,
      promotedConfirmingPerTick: dispatchLastOutcome.promotedConfirming,
      dispatchedPerTick: dispatchLastOutcome.dispatchedCount,
      movedToManualHoldPerTick: dispatchLastOutcome.movedToManualHold,
      metricsPerCall: dispatchLastMetrics,
    },
    cronDailySettleAndReconcile: {
      coldFullScan20k: {
        ...coldStats,
        exceeds10s: coldStats.medianMs > OVERVIEW_WARN_MS,
        exceeds20s: coldStats.medianMs > SCF_TIMEOUT_MS,
        ledgerMismatches: 0,
        reconciledWeavers: 300,
        metricsPerCall: coldLastMetrics,
      },
      warmIncrementalPlus50: {
        ...warmStats,
        exceeds10s: warmStats.medianMs > OVERVIEW_WARN_MS,
        exceeds20s: warmStats.medianMs > SCF_TIMEOUT_MS,
        ledgerMismatches: 0,
        reconciledWeavers: 300,
        metricsPerCall: warmLastMetrics,
      },
      coldToWarmSpeedupX: speedupRatio,
      ledgerEntriesScanReductionPct: Number(
        ((1 - warmLastMetrics!.docsScanned / Math.max(1, coldLastMetrics!.docsScanned)) * 100).toFixed(1),
      ),
    },
  };
}

// ============================================================================
// P4 · 100-Way Concurrent Ready-Stock Flash Sale (5 Units) + Conflict Storm
// ============================================================================

async function runP4SingleWave(opts: { baseRttMs: number; jitterMs: number; rttScale: number; waveIdx: number }) {
  const simDb = new SimulatedTcbDatabase({ ...opts, seed: 20260401 + opts.waveIdx });
  const db = createInstrumentedTcbAdapter(simDb);
  const now = BASE_NOW_MS;

  // 1. Seed 1 ready_stock product (TZ-FLASH-01) with 5 available units on 1 weaver
  simDb.setRttEnabled(false);
  seedBaseConfigs(simDb, now);

  const flashStyle: StyleDoc = {
    ...buildStyleDoc(0),
    _id: "TZ-FLASH-01",
    name: "限量现货闪购款-小兔子挂件",
    patternId: "pat_TZ-FLASH-01",
  };
  const flashProduct: ProductDoc = {
    _id: "prod_TZ-FLASH-01",
    skuCode: "TZ-FLASH-01",
    saleType: "ready_stock",
    title: "限量现货闪购款-小兔子挂件",
    coverFileIds: ["cloud://cover_flash.jpg"],
    detailFileIds: ["cloud://detail_flash.jpg"],
    priceFen: asFen(6800),
    buyerShipFeeFen: ZERO_FEN,
    etaText: "24小时现货发出",
    sortOrder: 1,
    isOnSale: true,
    updatedAt: now - DAY_MS,
  };
  simDb.seedDirect(COLLECTIONS.STYLES, flashStyle as unknown as { _id: string } & Record<string, unknown>);
  simDb.seedDirect(COLLECTIONS.PRODUCTS, flashProduct as unknown as { _id: string } & Record<string, unknown>);

  const { user: stockWeaver, addr: weaverAddr, acc: weaverAcc } = buildWeaverAndAddr("w_flash", 0, { now });
  simDb.seedDirect(COLLECTIONS.USERS, stockWeaver as unknown as { _id: string } & Record<string, unknown>);
  simDb.seedDirect(COLLECTIONS.ADDRESSES, weaverAddr as unknown as { _id: string } & Record<string, unknown>);
  simDb.seedDirect(COLLECTIONS.WEAVER_ACCOUNTS, weaverAcc as unknown as { _id: string } & Record<string, unknown>);

  const stockDocId = weaverStockId(stockWeaver._id, "TZ-FLASH-01");
  const flashStock: WeaverStockDoc = {
    _id: stockDocId,
    weaverId: stockWeaver._id,
    skuCode: "TZ-FLASH-01",
    availableQty: 5,
    reservedQty: 0,
    reservations: [],
    items: Array.from({ length: 5 }, (_, k) => ({
      sourceType: "premade_quota" as const,
      sourcePkgId: `premade_${k + 1}`,
      createdAt: now - (5 - k) * HOUR_MS,
    })),
    oldestCreatedAt: now - 5 * HOUR_MS,
    version: 1,
    updatedAt: now - HOUR_MS,
  };
  simDb.seedDirect(COLLECTIONS.WEAVER_STOCK, flashStock as unknown as { _id: string } & Record<string, unknown>);

  // 2. Seed 80 distinct buyers (users + buyer_recv addresses)
  const buyers: Array<{ userId: string; openid: string; addrId: string; idemKey: string }> = [];
  for (let i = 0; i < 80; i++) {
    const loc = PROVINCES[i % PROVINCES.length]!;
    const userId = `usr_buyer_p4_${String(i + 1).padStart(3, "0")}`;
    const openid = `wx_b_p4_${String(i + 1).padStart(3, "0")}`;
    const addrId = `addr_b_p4_${String(i + 1).padStart(3, "0")}`;
    const buyer: UserDoc = {
      _id: userId,
      buyerOpenid: openid,
      phone: `137${String(20000000 + i).slice(0, 8)}`,
      nickname: `抢购买家${i + 1}`,
      roles: ["buyer"],
      tags: [],
      verifyLevel: "phone",
      funnelStage: "none",
      acceptingOrders: false,
      acceptsTrial: false,
      restDays: [],
      dailyCapacityMin: 0,
      speedFactor: 1,
      stockQuota: {},
      creditScore: 100,
      consecutiveTimeouts: 0,
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - DAY_MS,
    };
    const addr: AddressDoc = {
      _id: addrId,
      ownerUserId: userId,
      type: "buyer_recv",
      contactName: `抢购买家${i + 1}`,
      contactPhone: buyer.phone,
      province: loc.province,
      city: loc.city,
      district: loc.district,
      detail: `测试路 ${i + 1} 号`,
      isDefault: true,
      createdAt: now - 10 * DAY_MS,
      updatedAt: now - DAY_MS,
    };
    simDb.seedDirect(COLLECTIONS.USERS, buyer as unknown as { _id: string } & Record<string, unknown>);
    simDb.seedDirect(COLLECTIONS.ADDRESSES, addr as unknown as { _id: string } & Record<string, unknown>);
    buyers.push({ userId, openid, addrId, idemKey: `flash_key_b${String(i + 1).padStart(3, "0")}` });
  }

  // 3. Fire 100 concurrent `buyer.createOrder` calls in ONE `Promise.all` wave:
  //    80 unique buyers + 20 duplicate retry calls reusing idempotencyKey of first 20 buyers
  interface FlashCallSpec {
    callIndex: number;
    buyerIdx: number;
    isDuplicateRetry: boolean;
    buyer: (typeof buyers)[number];
  }
  const waveSpecs: FlashCallSpec[] = [
    ...buyers.map((buyer, idx) => ({ callIndex: idx, buyerIdx: idx, isDuplicateRetry: false, buyer })),
    ...buyers.slice(0, 20).map((buyer, idx) => ({ callIndex: 80 + idx, buyerIdx: idx, isDuplicateRetry: true, buyer })),
  ];

  // Capture router error logs so we can verify every INTERNAL_ERROR came specifically from DATABASE_TRANSACTION_CONFLICT
  const internalErrorMessagesByReqId = new Map<string, string>();
  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    try {
      const parsed = JSON.parse(first) as { requestId?: string; message?: string; code?: string };
      if (parsed.requestId && parsed.message) {
        internalErrorMessagesByReqId.set(parsed.requestId, parsed.message);
        return;
      }
    } catch {
      // fall through for unexpected non-JSON errors
    }
    origConsoleError(...args);
  };

  simDb.setRttEnabled(true);
  simDb.resetMetrics();
  const waveT0 = performance.now();

  let callOutcomes: Array<{
    spec: FlashCallSpec;
    latencyMs: number;
    res: ApiResponse;
  }>;
  try {
    callOutcomes = await Promise.all(
      waveSpecs.map(async (spec) => {
        const t0 = performance.now();
        const res = await dispatchCloudAction(makeBuyerCtx(db, spec.buyer.openid, now), "buyer.createOrder", {
          productId: flashProduct._id,
          receiverAddrId: spec.buyer.addrId,
          qty: 1,
          idempotencyKey: spec.buyer.idemKey,
        });
        return { spec, latencyMs: performance.now() - t0, res };
      }),
    );
  } finally {
    console.error = origConsoleError;
  }

  const waveWallMs = performance.now() - waveT0;
  const waveMetrics = simDb.getMetrics();

  // Classify every outcome
  let succeededCalls = 0;
  let friendlyInsufficientStockCount = 0;
  let rawTxConflict500Count = 0;
  let otherUnexpectedErrorCount = 0;
  const unexpectedErrors: string[] = [];
  const orderIdByIdemKey = new Map<string, Set<string>>();
  let duplicateRetrySuccessMatches = 0;
  const latencies: number[] = [];

  for (const o of callOutcomes) {
    latencies.push(o.latencyMs);
    if (o.res.ok) {
      succeededCalls++;
      const ord = (o.res.data as { order: OrderDoc }).order;
      assert.ok(ord?._id, "Successful buyer.createOrder must return order._id");
      const key = `${o.spec.buyer.userId}::${o.spec.buyer.idemKey}`;
      const set = orderIdByIdemKey.get(key) ?? orderIdByIdemKey.set(key, new Set()).get(key)!;
      if (set.size > 0 && set.has(ord._id)) duplicateRetrySuccessMatches++;
      set.add(ord._id);
    } else if (o.res.code === ERROR_CODES.INSUFFICIENT_STOCK) {
      friendlyInsufficientStockCount++;
    } else if (o.res.code === "INTERNAL_ERROR") {
      const rootMsg = o.res.requestId ? internalErrorMessagesByReqId.get(o.res.requestId) ?? "" : "";
      if (/DATABASE_TRANSACTION_CONFLICT|TRANSACTION_CONFLICT/i.test(rootMsg)) {
        rawTxConflict500Count++;
      } else {
        otherUnexpectedErrorCount++;
        unexpectedErrors.push(`${o.res.code}: ${rootMsg || o.res.message}`);
      }
    } else {
      otherUnexpectedErrorCount++;
      unexpectedErrors.push(`${o.res.code}: ${o.res.message}`);
    }
  }

  // STRICT CORRECTNESS ASSERTIONS (0 oversell, 0 duplicate orders, 0 double stock locks)
  assert.equal(otherUnexpectedErrorCount, 0, `Unexpected non-conflict errors in P4: ${unexpectedErrors.join("; ")}`);

  const createdOrders = simDb.getCollectionDocs<OrderDoc>(COLLECTIONS.ORDERS);
  const createdPayments = simDb.getCollectionDocs(COLLECTIONS.PAYMENTS);
  const finalStock = simDb.getDocDirect<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockDocId)!;
  assert.ok(finalStock, "Final weaverStock doc missing");

  // Every duplicate idempotencyKey retry that succeeded MUST return the EXACT same order._id
  for (const [key, ordIds] of orderIdByIdemKey) {
    assert.equal(
      ordIds.size,
      1,
      `Duplicate idempotencyKey ${key} produced multiple order IDs: ${[...ordIds].join(", ")}`,
    );
  }

  // Verify zero duplicate reservations per orderId
  const reservedOrderIds = finalStock.reservations.map((r) => r.orderId);
  assert.equal(
    new Set(reservedOrderIds).size,
    finalStock.reservations.length,
    "Duplicate reservation entry detected for same orderId!",
  );

  // Strict data-integrity & 0-oversell assertions on Wave 1 (never fail on liveness/starvation from MAX_TX_CONFLICT_RETRIES=3; record it loudly!)
  assert.ok(createdOrders.length <= 5, `OVERSELL DETECTED! Created ${createdOrders.length} orders for 5 units!`);
  assert.equal(createdPayments.length, createdOrders.length, `Order/Payment count mismatch: ${createdOrders.length} vs ${createdPayments.length}`);
  assert.equal(
    finalStock.availableQty + finalStock.reservedQty,
    5,
    `Stock conservation violated! available(${finalStock.availableQty}) + reserved(${finalStock.reservedQty}) !== 5`,
  );
  assert.equal(
    finalStock.reservedQty,
    createdOrders.length,
    `Stock reservedQty(${finalStock.reservedQty}) !== createdOrders(${createdOrders.length})`,
  );
  assert.equal(
    finalStock.reservations.length,
    createdOrders.length,
    `Stock reservations.length(${finalStock.reservations.length}) !== createdOrders(${createdOrders.length})`,
  );

  const unsoldStrandedUnitsWave1 = finalStock.availableQty;
  const starvationUnder3Retries = unsoldStrandedUnitsWave1 > 0;

  // If Wave 1 left stranded units unsold because MAX_TX_CONFLICT_RETRIES=3 exhausted all ~96 concurrent callers,
  // simulate failed buyers tapping "retry" once to prove the stranded unit(s) are NOT corrupted and cleanly sell out to 5/5 with 0 oversell!
  let recoveryWaveSummary: {
    triggered: boolean;
    retriedBuyers: number;
    additionalOrdersCreated: number;
    recoveryRawTxConflict500Count: number;
    recoveryFriendlyInsufficientStockCount: number;
    finalDistinctOrders: number;
    finalAvailableQty: number;
    finalReservedQty: number;
    finalReservationsCount: number;
  } = {
    triggered: false,
    retriedBuyers: 0,
    additionalOrdersCreated: 0,
    recoveryRawTxConflict500Count: 0,
    recoveryFriendlyInsufficientStockCount: 0,
    finalDistinctOrders: createdOrders.length,
    finalAvailableQty: finalStock.availableQty,
    finalReservedQty: finalStock.reservedQty,
    finalReservationsCount: finalStock.reservations.length,
  };

  if (unsoldStrandedUnitsWave1 > 0) {
    const failedUniqueSpecs = callOutcomes
      .filter((o) => !o.spec.isDuplicateRetry && !o.res.ok)
      .slice(0, 10)
      .map((o) => o.spec);
    let rec500 = 0;
    let recInsuff = 0;
    console.error = (...args: unknown[]) => {
      const first = typeof args[0] === "string" ? args[0] : "";
      try {
        const parsed = JSON.parse(first) as { requestId?: string; message?: string };
        if (parsed.requestId && parsed.message) {
          internalErrorMessagesByReqId.set(parsed.requestId, parsed.message);
          return;
        }
      } catch {
        // fall through
      }
      origConsoleError(...args);
    };
    try {
      const recOutcomes = await Promise.all(
        failedUniqueSpecs.map((spec) =>
          dispatchCloudAction(makeBuyerCtx(db, spec.buyer.openid, now + 5_000), "buyer.createOrder", {
            productId: flashProduct._id,
            receiverAddrId: spec.buyer.addrId,
            qty: 1,
            idempotencyKey: `${spec.buyer.idemKey}_retry2`,
          }),
        ),
      );
      for (const r of recOutcomes) {
        if (!r.ok && r.code === ERROR_CODES.INSUFFICIENT_STOCK) recInsuff++;
        else if (!r.ok && r.code === "INTERNAL_ERROR") rec500++;
      }
    } finally {
      console.error = origConsoleError;
    }

    const postOrders = simDb.getCollectionDocs<OrderDoc>(COLLECTIONS.ORDERS);
    const postPayments = simDb.getCollectionDocs(COLLECTIONS.PAYMENTS);
    const postStock = simDb.getDocDirect<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockDocId)!;
    assert.equal(postOrders.length, 5, `After retry recovery, expected 5 distinct orders, got ${postOrders.length}`);
    assert.equal(postPayments.length, 5, `After retry recovery, expected 5 payments, got ${postPayments.length}`);
    assert.equal(postStock.availableQty, 0, `After retry recovery, expected availableQty === 0, got ${postStock.availableQty}`);
    assert.equal(postStock.reservedQty, 5, `After retry recovery, expected reservedQty === 5, got ${postStock.reservedQty}`);
    assert.equal(postStock.reservations.length, 5, `After retry recovery, expected reservations.length === 5, got ${postStock.reservations.length}`);
    assert.equal(new Set(postStock.reservations.map((r) => r.orderId)).size, 5, "Duplicate reservation after recovery");

    recoveryWaveSummary = {
      triggered: true,
      retriedBuyers: failedUniqueSpecs.length,
      additionalOrdersCreated: postOrders.length - createdOrders.length,
      recoveryRawTxConflict500Count: rec500,
      recoveryFriendlyInsufficientStockCount: recInsuff,
      finalDistinctOrders: postOrders.length,
      finalAvailableQty: postStock.availableQty,
      finalReservedQty: postStock.reservedQty,
      finalReservationsCount: postStock.reservations.length,
    };
  }

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const latencySummary = {
    p50Ms: Number(percentile(sortedLatencies, 50).toFixed(1)),
    p95Ms: Number(percentile(sortedLatencies, 95).toFixed(1)),
    maxMs: Number((sortedLatencies[sortedLatencies.length - 1] ?? 0).toFixed(1)),
    waveWallMs: Number(waveWallMs.toFixed(1)),
  };

  console.log(
    `  [P4 wave ${opts.waveIdx + 1}] wallMs=${latencySummary.waveWallMs}ms ` +
      `succeededCalls=${succeededCalls} distinctOrdersWave1=${createdOrders.length}/5 ` +
      `unsoldStrandedWave1=${unsoldStrandedUnitsWave1} duplicateIdemReplays=${duplicateRetrySuccessMatches} ` +
      `friendlyInsufficientStock=${friendlyInsufficientStockCount} ` +
      `RAW_TX_CONFLICT_500=${rawTxConflict500Count} ` +
      `txConflicts=${waveMetrics.txConflicts} txExhausted=${waveMetrics.txExhausted} ` +
      `p50=${latencySummary.p50Ms}ms p95=${latencySummary.p95Ms}ms max=${latencySummary.maxMs}ms`,
  );
  if (recoveryWaveSummary.triggered) {
    console.log(
      `    [P4 wave ${opts.waveIdx + 1} starvation recovery] retried ${recoveryWaveSummary.retriedBuyers} buyers -> ` +
        `+${recoveryWaveSummary.additionalOrdersCreated} order(s), final=${recoveryWaveSummary.finalDistinctOrders}/5, ` +
        `available=${recoveryWaveSummary.finalAvailableQty}, reserved=${recoveryWaveSummary.finalReservedQty} [0 OVERSELL PASS]`,
    );
  }

  return {
    wave: opts.waveIdx + 1,
    totalConcurrentCalls: 100,
    uniqueBuyers: 80,
    duplicateRetryCalls: 20,
    initialReadyStockUnits: 5,
    succeededCalls,
    distinctOrdersCreated: recoveryWaveSummary.finalDistinctOrders,
    distinctOrdersCreatedWave1: createdOrders.length,
    unsoldStrandedUnitsWave1,
    starvationUnder3Retries,
    duplicateIdemRetryMatchedSameOrder: duplicateRetrySuccessMatches,
    friendlyInsufficientStockCount,
    rawTxConflict500Count,
    rawTxConflict500RatePct: Number(((rawTxConflict500Count / 100) * 100).toFixed(1)),
    otherUnexpectedErrorCount,
    totalTxConflictsObserved: waveMetrics.txConflicts,
    txExhaustedAdapterCount: waveMetrics.txExhausted,
    txStarted: waveMetrics.txStarted,
    txCommitted: waveMetrics.txCommitted,
    totalDbOps: waveMetrics.totalDbOps,
    wave1StockState: {
      availableQty: finalStock.availableQty,
      reservedQty: finalStock.reservedQty,
      reservationsCount: finalStock.reservations.length,
    },
    recoveryWave: recoveryWaveSummary,
    latency: latencySummary,
    correctnessPassed: true,
  };
}

async function runP4(opts: { baseRttMs: number; jitterMs: number; rttScale: number; rounds: number }) {
  console.log(
    `\n=== [P4] 100-Way Concurrent Ready-Stock Flash Sale (5 Units) + Conflict Storm + idempotencyKey (${opts.rounds} independent waves) ===`,
  );
  const waves = [];
  for (let i = 0; i < opts.rounds; i++) {
    waves.push(await runP4SingleWave({ ...opts, waveIdx: i }));
  }
  const conflict500Counts = waves.map((w) => w.rawTxConflict500Count);
  const insuffCounts = waves.map((w) => w.friendlyInsufficientStockCount);
  const txConflictsCounts = waves.map((w) => w.totalTxConflictsObserved);
  const starvationWaves = waves.filter((w) => w.starvationUnder3Retries).length;

  const summary = {
    rounds: waves.length,
    totalConcurrentCallsPerWave: 100,
    initialReadyStockUnits: 5,
    zeroOversellAcrossAllWaves: waves.every((w) => w.correctnessPassed && w.distinctOrdersCreated === 5),
    starvationWavesOutOfTotal: `${starvationWaves}/${waves.length}`,
    rawTxConflict500: {
      min: Math.min(...conflict500Counts),
      median: median(conflict500Counts),
      max: Math.max(...conflict500Counts),
      all: conflict500Counts,
    },
    friendlyInsufficientStock: {
      min: Math.min(...insuffCounts),
      median: median(insuffCounts),
      max: Math.max(...insuffCounts),
      all: insuffCounts,
    },
    totalTxConflictsObserved: {
      min: Math.min(...txConflictsCounts),
      median: median(txConflictsCounts),
      max: Math.max(...txConflictsCounts),
      all: txConflictsCounts,
    },
    latencyP50MedianMs: median(waves.map((w) => w.latency.p50Ms)),
    latencyP95MedianMs: median(waves.map((w) => w.latency.p95Ms)),
    latencyMaxObservedMs: Math.max(...waves.map((w) => w.latency.maxMs)),
    waves,
  };

  console.log(
    `  [P4 Summary] ${waves.length} waves: 0 oversell PASS | starvationWaves=${starvationWaves}/${waves.length} | ` +
      `rawTxConflict500 median=${summary.rawTxConflict500.median} (range ${summary.rawTxConflict500.min}-${summary.rawTxConflict500.max}) | ` +
      `friendlyInsufficientStock median=${summary.friendlyInsufficientStock.median} | ` +
      `txConflicts median=${summary.totalTxConflictsObserved.median}`,
  );
  return summary;
}

// ============================================================================
// CLI Entrypoint
// ============================================================================

function parseArgs(argv: readonly string[]) {
  let only = new Set(["p2", "p3", "p4"]);
  let baseRttMs = 45;
  let jitterMs = 15;
  let rttScale = 1;
  let rounds = 5;

  for (const arg of argv) {
    if (arg.startsWith("--only=")) {
      only = new Set(
        arg
          .slice("--only=".length)
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      );
    } else if (arg.startsWith("--base-rtt-ms=")) {
      baseRttMs = Number(arg.slice("--base-rtt-ms=".length));
    } else if (arg.startsWith("--jitter-ms=")) {
      jitterMs = Number(arg.slice("--jitter-ms=".length));
    } else if (arg.startsWith("--rtt-scale=")) {
      rttScale = Number(arg.slice("--rtt-scale=".length));
    } else if (arg.startsWith("--rounds=")) {
      rounds = Math.max(1, Math.floor(Number(arg.slice("--rounds=".length))));
    }
  }
  return { only, baseRttMs, jitterMs, rttScale, rounds };
}

async function main() {
  const onSigInt = () => {
    console.warn("[run-prod-stress-p234] Received SIGINT, exiting cleanly.");
    process.exit(130);
  };
  const onSigTerm = () => {
    console.warn("[run-prod-stress-p234] Received SIGTERM, exiting cleanly.");
    process.exit(143);
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    const args = parseArgs(process.argv.slice(2));
    const startedAtIso = new Date().toISOString();
    const loadAvg = os.loadavg().map((n) => Number(n.toFixed(2)));
    const cpuCount = os.cpus().length;

    console.log(
      `[run-prod-stress-p234] host=${os.hostname()} cpus=${cpuCount} loadavg=${loadAvg.join("/")} ` +
        `scenarios=${[...args.only].join(",")} rtt=${args.baseRttMs}ms±${args.jitterMs}ms (scale=${args.rttScale}) rounds=${args.rounds}`,
    );

    const report: Record<string, unknown> = {
      meta: {
        startedAtIso,
        nodeVersion: process.version,
        cpuCount,
        loadAvgAtStart: loadAvg,
        adapter: 'WxCloudDbAdapter(SimulatedTcbDatabase, false, "tcb")',
        tcbPageLimit: TCB_PAGE_LIMIT,
        maxTxConflictRetries: 3,
        txCommitRttEnabled: true,
        simulatedRttMs: { baseRttMs: args.baseRttMs, jitterMs: args.jitterMs, rttScale: args.rttScale },
        rounds: args.rounds,
      },
    };

    let p2Res: Awaited<ReturnType<typeof runP2>> | null = null;
    let p3Res: Awaited<ReturnType<typeof runP3>> | null = null;
    let p4Res: Awaited<ReturnType<typeof runP4>> | null = null;

    if (args.only.has("p2")) {
      p2Res = await runP2({ baseRttMs: args.baseRttMs, jitterMs: args.jitterMs, rttScale: args.rttScale });
      report.p2 = p2Res;
    }
    if (args.only.has("p3")) {
      p3Res = await runP3({
        baseRttMs: args.baseRttMs,
        jitterMs: args.jitterMs,
        rttScale: args.rttScale,
        rounds: args.rounds,
      });
      report.p3 = p3Res;
    }
    if (args.only.has("p4")) {
      p4Res = await runP4({
        baseRttMs: args.baseRttMs,
        jitterMs: args.jitterMs,
        rttScale: args.rttScale,
        rounds: args.rounds,
      });
      report.p4 = p4Res;
    }

    // Hard SLO assertions (never silently exit 0 on a hard SLO breach!)
    const sloBreaches: string[] = [];
    if (p2Res) {
      for (const b of p2Res.commitDouyinCsv) {
        if (b.exceeds20sScfTimeout) {
          sloBreaches.push(`P2 commitDouyinCsv(${b.batchSize}) exceeds20s=true (wallMs=${b.wallMs}ms)`);
        }
      }
      for (const b of p2Res.importDouyinLogistics) {
        if (b.exceeds20sScfTimeout) {
          sloBreaches.push(`P2 importDouyinLogistics(${b.batchSize}) exceeds20s=true (wallMs=${b.wallMs}ms)`);
        }
      }
    }
    if (p3Res) {
      if (p3Res.adminOverview.exceeds20s) {
        sloBreaches.push(`P3 admin.overview exceeds20s=true (medianMs=${p3Res.adminOverview.medianMs}ms)`);
      }
      if (p3Res.adminLiveSafeStockPlan.exceeds20s) {
        sloBreaches.push(`P3 admin.liveSafeStockPlan exceeds20s=true (medianMs=${p3Res.adminLiveSafeStockPlan.medianMs}ms)`);
      }
      if (p3Res.cronDispatchTick.exceeds20s) {
        sloBreaches.push(`P3 cron.dispatchTick exceeds20s=true (medianMs=${p3Res.cronDispatchTick.medianMs}ms)`);
      }
      if (p3Res.cronDailySettleAndReconcile.coldFullScan20k.exceeds20s) {
        sloBreaches.push(
          `P3 cron.dailySettleAndReconcile(cold) exceeds20s=true (medianMs=${p3Res.cronDailySettleAndReconcile.coldFullScan20k.medianMs}ms)`,
        );
      }
      if (p3Res.cronDailySettleAndReconcile.warmIncrementalPlus50.exceeds20s) {
        sloBreaches.push(
          `P3 cron.dailySettleAndReconcile(warm) exceeds20s=true (medianMs=${p3Res.cronDailySettleAndReconcile.warmIncrementalPlus50.medianMs}ms)`,
        );
      }
    }
    if (p4Res) {
      for (const w of p4Res.waves) {
        const oversell = Math.max(
          0,
          w.distinctOrdersCreated - w.initialReadyStockUnits,
          w.distinctOrdersCreatedWave1 - w.initialReadyStockUnits,
        );
        if (oversell > 0) {
          sloBreaches.push(`P4 wave ${w.wave} oversell=${oversell} > 0`);
        }
        if (w.rawTxConflict500Count > 0) {
          sloBreaches.push(`P4 wave ${w.wave} rawTxConflict500=${w.rawTxConflict500Count} > 0`);
        }
        if (w.starvationUnder3Retries) {
          sloBreaches.push(
            `P4 wave ${w.wave} starvationUnder3Retries=true (unsoldStrandedUnitsWave1=${w.unsoldStrandedUnitsWave1})`,
          );
        }
      }
    }

    report.slo = {
      passed: sloBreaches.length === 0,
      breachCount: sloBreaches.length,
      breaches: sloBreaches,
    };
    report.meta = {
      ...(report.meta as Record<string, unknown>),
      finishedAtIso: new Date().toISOString(),
      loadAvgAtEnd: os.loadavg().map((n) => Number(n.toFixed(2))),
    };

    console.log("\nJSON_REPORT_START");
    console.log(JSON.stringify(report, null, 2));
    console.log("JSON_REPORT_END");

    if (sloBreaches.length > 0) {
      console.error(`\n[run-prod-stress-p234] HARD SLO BREACH (${sloBreaches.length}):`);
      for (const b of sloBreaches) {
        console.error(`  - ${b}`);
      }
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
  }
}

main().catch((err) => {
  console.error("[run-prod-stress-p234] FATAL:", err);
  process.exitCode = 1;
});

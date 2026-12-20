#!/usr/bin/env node
/**
 * Production-Parity CloudBase Latency & Concurrency Stress Harness (P2, P3, P4).
 * Usage: node scripts/sim/run-prod-stress-p234.ts [--only=p2,p3,p4] [--rounds=5] [--base-rtt-ms=45] [--jitter-ms=15] [--rtt-scale=1]
 */
import assert from "node:assert/strict";
import os from "node:os";
import { performance } from "node:perf_hooks";
import {
  COLLECTIONS, DAY_MS, ERROR_CODES, HOUR_MS, LEDGER_ACCOUNT_CODES, MINUTE_MS, ZERO_FEN,
  asAddressId, asFen, asLedgerEntryId, asOrderId, asPackageId, asPatternId, asProductId, asSkuCode, asTrackingNo, asUserId, asYarnCode, cstMonthBounds,
  type AddressDoc, type CollectionName, type ExternalOrderIndexDoc, type LedgerEntryDoc,
  type OrderDoc, type OrderPackageDoc, type ProductDoc, type RegionCode, type ShipmentDoc,
  type StyleDoc, type SystemConfigDoc, type UserDoc, type WeaverAccountDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import {
  WxCloudDbAdapter, createMockExternalPorts, dispatchCloudAction, externalOrderIndexId,
  shipmentId, signAdminJwt, weaverAccountId, weaverStockId,
  type ApiResponse, type CloudRequestContext, type DbAdapter, type DbPrimitive,
  type DouyinLogisticsCsvRow, type DouyinOrderCsvRow, type TcbCloudCollection,
  type TcbCloudDatabase, type WxCloudCommand, type WxCloudCommandExpr, type WxCloudQuery,
} from "@wxtz/cloud";
import { WorkstationTaskQueue } from "@wxtz/workstation";
import { createRng, median, parseOnlyFilter, percentile, sleep } from "./_lib/cloudSim.ts";

const ADMIN_JWT_SECRET = "wxtz-prod-stress-p234-jwt-secret-2026-min32";
const ADMIN_PASSCODE = "StressP234_Pass_2026!";
const TCB_PAGE_LIMIT = 500;
const TCB_ESCAPED_CODE_KEY = "__wxtz_code";
const SCF_WARN_MS = 15_000;
const SCF_TIMEOUT_MS = 20_000;
const OVERVIEW_WARN_MS = 10_000;
const BASE_NOW_MS = Date.UTC(2026, 11, 10, 4, 0, 0);

const sleepMs = (ms: number) => (ms <= 0 ? Promise.resolve() : sleep(ms));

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

function summarizeCountDist(values: readonly number[]) {
  return { min: Math.min(...values), median: Number(median(values).toFixed(1)), max: Math.max(...values), all: values };
}

// ============================================================================
// SimulatedTcbDatabase (CloudBase TCB SDK + OCC + Fault Injection)
// ============================================================================
type SimCmdExpr =
  | { __cmd: "in"; values: readonly DbPrimitive[]; set: ReadonlySet<DbPrimitive> }
  | { __cmd: "gt"; value: number | string; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr }
  | { __cmd: "gte" | "lt" | "lte"; value: number; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr }
  | { __cmd: "and"; exprs: readonly SimCmdExpr[]; and?: (other: WxCloudCommandExpr) => WxCloudCommandExpr };

const isSimCmdExpr = (v: unknown): v is SimCmdExpr => Boolean(v && typeof v === "object" && "__cmd" in v);

function makeChainableCmd(expr: SimCmdExpr): WxCloudCommandExpr & SimCmdExpr {
  const obj = expr as WxCloudCommandExpr & SimCmdExpr;
  obj.and = (other: WxCloudCommandExpr) => makeChainableCmd({ __cmd: "and", exprs: [obj, other as unknown as SimCmdExpr] });
  return obj;
}

function matchesCmdExpr(docVal: unknown, expr: SimCmdExpr): boolean {
  switch (expr.__cmd) {
    case "in": return Array.isArray(docVal) ? docVal.some((item) => expr.set.has(item as DbPrimitive)) : expr.set.has(docVal as DbPrimitive);
    case "gt": return typeof expr.value === "string" ? typeof docVal === "string" && docVal > expr.value : typeof docVal === "number" && Number.isFinite(docVal) && docVal > expr.value;
    case "gte": return typeof docVal === "number" && Number.isFinite(docVal) && docVal >= expr.value;
    case "lt": return typeof docVal === "number" && Number.isFinite(docVal) && docVal < expr.value;
    case "lte": return typeof docVal === "number" && Number.isFinite(docVal) && docVal <= expr.value;
    case "and": return expr.exprs.every((sub) => matchesCmdExpr(docVal, sub));
  }
}

function matchesCloudWhere(doc: Record<string, unknown>, where: Record<string, unknown>, skipKey?: string): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === skipKey || cond === undefined) continue;
    const val = doc[key];
    if (isSimCmdExpr(cond)) { if (!matchesCmdExpr(val, cond)) return false; }
    else if (typeof cond === "string" || typeof cond === "number" || typeof cond === "boolean") {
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
  const va = a[field], vb = b[field];
  if (va === vb) return 0;
  if (va === undefined || va === null) return 1;
  if (vb === undefined || vb === null) return -1;
  const cmp = typeof va === "number" && typeof vb === "number" ? va - vb : String(va) < String(vb) ? -1 : String(va) > String(vb) ? 1 : 0;
  return dir === "desc" ? -cmp : cmp;
}

function lowerBoundById(sorted: readonly Record<string, unknown>[], afterId: string): number {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (String(sorted[mid]!._id ?? "") <= afterId) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class SimulatedScfTimeoutError extends Error {
  readonly code = "GATEWAY_TIMEOUT";
  readonly httpStatus = 504;
  constructor(message: string) { super(message); this.name = "SimulatedScfTimeoutError"; }
}

export interface TcbDbMetrics {
  totalDbOps: number; getOps: number; queryPageOps: number; writeOps: number;
  txStarted: number; txCommitted: number; txConflicts: number; txExhausted: number;
  docsScanned: number; opsByCollection: Record<string, number>;
}

interface FaultInjectionState {
  abortAfterWriteOps?: number; hardTimeoutMs?: number; armedAtMs: number;
  writesSinceArmed: number; triggered: boolean; lastError?: SimulatedScfTimeoutError;
}

interface DbSnapshot {
  store: Map<string, Map<string, Record<string, unknown>>>;
  versions: Map<string, Map<string, number>>;
  writeSeq: number;
}

const mkDbErr = (code: string, col: string, id: string) => Object.assign(new Error(`${code} (${col}/${id})`), { code });

function encodeTcbRawDoc(doc: Record<string, unknown>): Record<string, unknown> {
  const cloned = structuredClone(doc);
  if (!Object.prototype.hasOwnProperty.call(cloned, "code")) return cloned;
  const { code, ...rest } = cloned;
  return { ...rest, [TCB_ESCAPED_CODE_KEY]: code };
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
    this.rng = createRng(opts.seed ?? 20261210);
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
    return { totalDbOps: 0, getOps: 0, queryPageOps: 0, writeOps: 0, txStarted: 0, txCommitted: 0, txConflicts: 0, txExhausted: 0, docsScanned: 0, opsByCollection: {} };
  }
  reseed(seed: number): void { this.rng = createRng(seed); }
  setRttEnabled(enabled: boolean): void { this.rttEnabled = enabled; }
  resetMetrics(): void { this.metrics = this.freshMetrics(); }
  recordTxExhausted(): void { this.metrics.txExhausted++; }
  getMetrics(): TcbDbMetrics { return { ...this.metrics, opsByCollection: { ...this.metrics.opsByCollection } }; }
  armFault(opts: { abortAfterWriteOps?: number; hardTimeoutMs?: number }): void {
    this.fault = { ...opts, armedAtMs: performance.now(), writesSinceArmed: 0, triggered: false };
  }
  disarmFault(): void { this.fault = null; }
  consumeLastAbortError(): SimulatedScfTimeoutError | null {
    const err = this.fault?.lastError ?? null;
    if (this.fault) this.fault.lastError = undefined;
    return err;
  }

  private checkFault(isWrite: boolean): void {
    const f = this.fault;
    if (!f) return;
    if (isWrite) f.writesSinceArmed++;
    let msg: string | null = null;
    if (f.triggered) msg = "HTTP 504 Gateway Timeout: SCF execution already terminated";
    else if (f.abortAfterWriteOps !== undefined && f.writesSinceArmed >= f.abortAfterWriteOps) {
      f.triggered = true;
      msg = `HTTP 504 Gateway Timeout: simulated SCF 20s hard kill after ${f.writesSinceArmed} DB writes`;
    } else if (f.hardTimeoutMs !== undefined && performance.now() - f.armedAtMs >= f.hardTimeoutMs) {
      f.triggered = true;
      msg = `HTTP 504 Gateway Timeout: simulated SCF ${f.hardTimeoutMs}ms hard timeout exceeded`;
    }
    if (msg) { const err = new SimulatedScfTimeoutError(msg); f.lastError = err; throw err; }
  }

  private sampleRttMs(): number {
    return this.rttEnabled ? Math.max(1, Math.round((this.baseRttMs + (this.rng() * 2 - 1) * this.jitterMs) * this.rttScale)) : 0;
  }
  private bumpOp(col: string, kind: "get" | "query" | "write"): void {
    this.metrics.totalDbOps++;
    this.metrics.opsByCollection[col] = (this.metrics.opsByCollection[col] ?? 0) + 1;
    if (kind === "get") this.metrics.getOps++;
    else if (kind === "query") this.metrics.queryPageOps++;
    else this.metrics.writeOps++;
  }
  private getColMap(col: string) { return this.store.get(col) ?? this.store.set(col, new Map()).get(col)!; }
  private getVerMap(col: string) { return this.versions.get(col) ?? this.versions.set(col, new Map()).get(col)!; }
  private getVersion(col: string, id: string): number { return this.versions.get(col)?.get(id) ?? 0; }
  private bumpVersion(col: string, id: string): void { this.getVerMap(col).set(id, ++this.writeSeq); this.sortedCache.delete(col); }
  private getSortedById(col: string): Record<string, unknown>[] {
    let cached = this.sortedCache.get(col);
    if (!cached) {
      cached = [...(this.store.get(col)?.values() ?? [])].sort((a, b) => (String(a._id ?? "") < String(b._id ?? "") ? -1 : 1));
      this.sortedCache.set(col, cached);
    }
    return cached;
  }

  seedDirect(col: CollectionName | string, doc: { _id: string } & Record<string, unknown>): void {
    this.getColMap(col).set(doc._id, encodeTcbRawDoc(doc));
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
    return [...(this.store.get(col)?.values() ?? [])].map((d) => structuredClone(d) as T);
  }
  collectionSize(col: CollectionName | string): number { return this.store.get(col)?.size ?? 0; }

  snapshot(): DbSnapshot {
    const storeCopy = new Map<string, Map<string, Record<string, unknown>>>();
    for (const [col, docs] of this.store) {
      const m = new Map<string, Record<string, unknown>>();
      for (const [id, doc] of docs) m.set(id, structuredClone(doc));
      storeCopy.set(col, m);
    }
    const verCopy = new Map<string, Map<string, number>>();
    for (const [col, vers] of this.versions) verCopy.set(col, new Map(vers));
    return { store: storeCopy, versions: verCopy, writeSeq: this.writeSeq };
  }
  restore(snap: DbSnapshot): void {
    this.store = new Map();
    for (const [col, docs] of snap.store) {
      const m = new Map<string, Record<string, unknown>>();
      for (const [id, doc] of docs) m.set(id, structuredClone(doc));
      this.store.set(col, m);
    }
    this.versions = new Map();
    for (const [col, vers] of snap.versions) this.versions.set(col, new Map(vers));
    this.writeSeq = snap.writeSeq;
    this.sortedCache.clear();
  }

  private async executeWhereQuery(
    col: string, whereQuery: Record<string, unknown>, orderByField?: string, orderByDir: "asc" | "desc" = "asc",
    skipCount = 0, limitCount = TCB_PAGE_LIMIT,
  ): Promise<{ data: unknown[] }> {
    this.checkFault(false);
    await sleepMs(this.sampleRttMs());
    this.bumpOp(col, "query");
    const effectiveLimit = Math.min(TCB_PAGE_LIMIT, Math.max(0, Math.floor(limitCount)));
    const colMap = this.store.get(col);
    if (effectiveLimit === 0 || !colMap || colMap.size === 0) return { data: [] };

    const idCond = whereQuery._id;
    let out: Record<string, unknown>[] = [];
    if (typeof idCond === "string") {
      const d = colMap.get(idCond);
      if (d && matchesCloudWhere(d, whereQuery, "_id")) out = [d];
      this.metrics.docsScanned += out.length;
      return { data: out.slice(skipCount, skipCount + effectiveLimit).map((x) => structuredClone(x)) };
    }
    if (isSimCmdExpr(idCond) && idCond.__cmd === "in") {
      for (const val of idCond.values) {
        if (typeof val === "string") { const d = colMap.get(val); if (d && matchesCloudWhere(d, whereQuery, "_id")) out.push(d); }
      }
      if (orderByField) out.sort((a, b) => compareField(a, b, orderByField, orderByDir));
      const sliced = out.slice(skipCount, skipCount + effectiveLimit);
      this.metrics.docsScanned += sliced.length;
      return { data: sliced.map((x) => structuredClone(x)) };
    }
    if (orderByField === "_id" && orderByDir === "asc" && (idCond === undefined || (isSimCmdExpr(idCond) && idCond.__cmd === "gt" && typeof idCond.value === "string"))) {
      const sorted = this.getSortedById(col);
      const startIdx = isSimCmdExpr(idCond) && idCond.__cmd === "gt" ? lowerBoundById(sorted, String(idCond.value)) : 0;
      let skipped = 0;
      for (let i = startIdx; i < sorted.length && out.length < effectiveLimit; i++) {
        const d = sorted[i]!;
        if (!matchesCloudWhere(d, whereQuery, "_id")) continue;
        if (skipped < skipCount) { skipped++; continue; }
        out.push(d);
      }
      this.metrics.docsScanned += out.length;
      return { data: out.map((x) => structuredClone(x)) };
    }
    for (const d of colMap.values()) if (matchesCloudWhere(d, whereQuery)) out.push(d);
    if (orderByField) out.sort((a, b) => compareField(a, b, orderByField, orderByDir));
    const sliced = out.slice(skipCount, skipCount + effectiveLimit);
    this.metrics.docsScanned += sliced.length;
    return { data: sliced.map((x) => structuredClone(x)) };
  }

  collection(name: string): TcbCloudCollection {
    return {
      doc: (id: string) => ({
        get: async () => {
          this.checkFault(false); await sleepMs(this.sampleRttMs()); this.bumpOp(name, "get");
          const d = this.store.get(name)?.get(id);
          if (d) this.metrics.docsScanned++;
          return { data: d ? [structuredClone(d)] : [] };
        },
        set: async (payload: Record<string, unknown>) => {
          this.checkFault(true); await sleepMs(this.sampleRttMs()); this.bumpOp(name, "write");
          this.getColMap(name).set(id, { ...structuredClone(payload), _id: id });
          this.bumpVersion(name, id);
          return { updated: 1 };
        },
        remove: async () => {
          this.checkFault(true); await sleepMs(this.sampleRttMs()); this.bumpOp(name, "write");
          const existed = this.getColMap(name).delete(id);
          if (existed) this.bumpVersion(name, id);
          return { deleted: existed ? 1 : 0 };
        },
      }),
      add: async (payload: Record<string, unknown>) => {
        this.checkFault(true); await sleepMs(this.sampleRttMs()); this.bumpOp(name, "write");
        const id = typeof payload._id === "string" && payload._id ? payload._id : `auto_${++this.autoIdSeq}`;
        const colMap = this.getColMap(name);
        if (colMap.has(id)) throw mkDbErr("DOCUMENT_ALREADY_EXISTS", name, id);
        colMap.set(id, { ...structuredClone(payload), _id: id });
        this.bumpVersion(name, id);
        return { id };
      },
      where: (query: Record<string, unknown>): WxCloudQuery => {
        let orderField: string | undefined, orderDir: "asc" | "desc" = "asc", skipVal = 0;
        const makeQuery = (): WxCloudQuery => ({
          orderBy: (field, order) => { orderField = field; orderDir = order; return makeQuery(); },
          skip: (offset) => { skipVal = Math.max(0, Math.floor(offset)); return makeQuery(); },
          limit: (n) => ({ get: () => this.executeWhereQuery(name, query, orderField, orderDir, skipVal, n) }),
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
    const getStaged = (col: string) => staged.get(col) ?? staged.set(col, new Map()).get(col)!;
    const snapVer = (col: string, id: string) => {
      const rv = readVersions.get(col) ?? readVersions.set(col, new Map()).get(col)!;
      if (!rv.has(id)) rv.set(id, this.getVersion(col, id));
    };
    const assertFresh = (col: string, id: string) => {
      const rv = readVersions.get(col);
      if (rv?.has(id) && this.getVersion(col, id) !== rv.get(id)) {
        this.metrics.txConflicts++;
        throw mkDbErr("DATABASE_TRANSACTION_CONFLICT", col, id);
      }
    };

    const txDb: TcbCloudDatabase = {
      command: this.command,
      runTransaction: <R>(inner: (t: TcbCloudDatabase) => Promise<R>) => inner(txDb),
      collection: (col: string): TcbCloudCollection => ({
        doc: (id: string) => ({
          get: async () => {
            this.checkFault(false); await sleepMs(this.sampleRttMs()); this.bumpOp(col, "get");
            const sb = staged.get(col);
            const v = sb?.has(id) ? sb.get(id) : (snapVer(col, id), this.store.get(col)?.get(id));
            if (v) this.metrics.docsScanned++;
            return { data: v ? [structuredClone(v)] : [] };
          },
          set: async (payload: Record<string, unknown>) => {
            this.checkFault(true); await sleepMs(this.sampleRttMs()); this.bumpOp(col, "write");
            assertFresh(col, id); snapVer(col, id);
            getStaged(col).set(id, { ...structuredClone(payload), _id: id });
            return { updated: 1 };
          },
          remove: async () => {
            this.checkFault(true); await sleepMs(this.sampleRttMs()); this.bumpOp(col, "write");
            assertFresh(col, id); snapVer(col, id);
            const sb = getStaged(col);
            const existed = sb.has(id) ? sb.get(id) !== null : Boolean(this.store.get(col)?.has(id));
            sb.set(id, null);
            return { deleted: existed ? 1 : 0 };
          },
        }),
        add: async (payload: Record<string, unknown>) => {
          this.checkFault(true); await sleepMs(this.sampleRttMs()); this.bumpOp(col, "write");
          const id = typeof payload._id === "string" && payload._id ? payload._id : `auto_${++this.autoIdSeq}`;
          const sb = getStaged(col);
          if (sb.has(id) ? sb.get(id) !== null : Boolean(this.store.get(col)?.has(id))) throw mkDbErr("DOCUMENT_ALREADY_EXISTS", col, id);
          snapVer(col, id);
          sb.set(id, { ...structuredClone(payload), _id: id });
          (stagedAdds.get(col) ?? stagedAdds.set(col, new Set()).get(col)!).add(id);
          return { id };
        },
        where: () => { throw new Error("Transaction where() query is forbidden in CloudBase TCB"); },
      }),
    };

    const result = await fn(txDb);
    this.checkFault(false);
    await sleepMs(this.sampleRttMs());
    this.checkFault(false);
    for (const [col, rv] of readVersions) {
      for (const [id, expected] of rv) {
        if (this.getVersion(col, id) !== expected) { this.metrics.txConflicts++; throw mkDbErr("DATABASE_TRANSACTION_CONFLICT", col, id); }
      }
    }
    for (const [col, addIds] of stagedAdds) {
      const colMap = this.store.get(col);
      if (colMap) for (const id of addIds) if (colMap.has(id)) { this.metrics.txConflicts++; throw mkDbErr("DATABASE_TRANSACTION_CONFLICT", col, id); }
    }
    for (const [col, sb] of staged) {
      const colMap = this.getColMap(col);
      for (const [id, val] of sb) {
        if (val === null) colMap.delete(id); else colMap.set(id, val);
        this.bumpVersion(col, id);
      }
    }
    this.metrics.txCommitted++;
    return result;
  }
}

function createInstrumentedTcbAdapter(simDb: SimulatedTcbDatabase): DbAdapter {
  const realAdapter = new WxCloudDbAdapter(simDb, false, "tcb");
  const isTxConflict = (err: unknown): boolean => {
    const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code?: unknown }).code ?? "") : "";
    return /DATABASE_TRANSACTION_CONFLICT|TRANSACTION_CONFLICT/i.test(`${code} ${err instanceof Error ? err.message : String(err)}`);
  };
  return new Proxy(realAdapter, {
    get(target, prop, receiver) {
      if (prop === "transaction" || prop === "atomicUpdate") {
        return async (...args: unknown[]) => {
          try { return await (target[prop] as (...a: unknown[]) => Promise<unknown>)(...args); }
          catch (err) { if (isTxConflict(err)) simDb.recordTxExhausted(); throw err; }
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

const seedDoc = (simDb: SimulatedTcbDatabase, col: CollectionName, doc: unknown) =>
  simDb.seedDirect(col, doc as { _id: string } & Record<string, unknown>);

function buildStyleDoc(idx: number): StyleDoc {
  const sku = `TZ-STRESS-0${idx + 1}`;
  return {
    _id: asSkuCode(sku), name: `无限天真压测挂件0${idx + 1}号`, riskClass: "core", standardMin: 60 + idx * 15,
    patternId: asPatternId(`pat_${sku}`), yarnBom: [{ yarnCode: "YARN_WHITE_01", netWeightG: 15 }], wasteRateBp: 1500,
    extraAccessoryCostFen: asFen(200), materialCostFen: asFen(450), yarnPoolAccrualFen: asFen(500),
    craftFeeFen: asFen(2000 + idx * 200), weaverShipShareFen: ZERO_FEN, ownerType: "platform",
    qcOwner: "reviewer_or_admin", royaltyFen: ZERO_FEN, creatorQcFeeFen: ZERO_FEN, trafficCommissionBp: 0,
    requiresEnrollment: false, status: "active",
  };
}

function buildProductDoc(style: StyleDoc, idx: number, saleType: ProductDoc["saleType"] = "made_to_order"): ProductDoc {
  return {
    _id: asProductId(`prod_${style._id}`), skuCode: style._id, saleType, title: style.name,
    coverFileIds: [`cloud://cover_${style._id}.jpg`], detailFileIds: [`cloud://detail_${style._id}.jpg`],
    priceFen: asFen(5800 + idx * 500), buyerShipFeeFen: ZERO_FEN,
    etaText: saleType === "ready_stock" ? "24小时内发货" : "3-5天发出",
    sortOrder: idx + 1, isOnSale: true, updatedAt: BASE_NOW_MS - DAY_MS,
  };
}

function buildWeaverAndAddr(idPrefix: string, idx: number, opts: { doudianAddrSyncState?: UserDoc["doudianAddrSyncState"]; now?: number } = {}) {
  const now = opts.now ?? BASE_NOW_MS, loc = PROVINCES[idx % PROVINCES.length]!;
  const uid = asUserId(`usr_${idPrefix}_${String(idx + 1).padStart(4, "0")}`), addrId = asAddressId(`addr_send_${uid}`), weaverNo = `W${String(idx + 1).padStart(4, "0")}`;
  const phone = `138${String(10000000 + idx).slice(0, 8)}`;
  const user: UserDoc = {
    _id: asUserId(uid), weaverOpenid: `wx_w_${uid}`, phone, nickname: `织女${weaverNo}`, realName: `织女${weaverNo}`,
    roles: ["weaver"], tags: [], verifyLevel: "full", weaverNo, regionCode: loc.region, poolTier: "priority",
    shippingMode: "auto_pickup", pool: "live", cityQuotaKey: `${loc.province}-${loc.city}`, funnelStage: "approved",
    contractSignedAt: now - 30 * DAY_MS, contractVersion: "2026-v1", acceptingOrders: true, acceptsTrial: true,
    restDays: [], dailyCapacityMin: 360, speedFactor: 1.0, stockQuota: {}, creditScore: 100 + (idx % 20),
    consecutiveTimeouts: 0, exitStatus: "active", doudianShopId: "D1", doudianAddressAlias: `D1-${weaverNo}-织女${weaverNo}`,
    doudianAddrSyncState: opts.doudianAddrSyncState ?? "synced", defaultSendAddrId: addrId, createdAt: now - 40 * DAY_MS, updatedAt: now - DAY_MS,
  };
  const addr: AddressDoc = {
    _id: asAddressId(addrId), ownerUserId: uid, type: "weaver_send", contactName: `织女${weaverNo}`, contactPhone: phone,
    province: loc.province, city: loc.city, district: loc.district, detail: `手作街 ${idx + 1} 号`,
    isDefault: true, createdAt: now - 40 * DAY_MS, updatedAt: now - DAY_MS,
  };
  const acc: WeaverAccountDoc = {
    _id: weaverAccountId(uid), userId: uid, yarnPoolBalanceFen: ZERO_FEN, payableBalanceFen: ZERO_FEN,
    depositFen: ZERO_FEN, version: 1, updatedAt: now - DAY_MS,
  };
  return { user, addr, acc };
}

function seedBaseConfigs(simDb: SimulatedTcbDatabase, now: number): void {
  const entries: SystemConfigDoc[] = [
    { _id: "finance", value: { legalEntityId: "sole_prop", monthlyRevenueTaxAlertFen: 8_000_000, taxBrakeFen: 9_500_000, solePropMonthlyCeilingFen: 10_000_000 }, updatedAt: now - DAY_MS },
    { _id: "dispatch", value: { dispatchStart: "08:00", dispatchEnd: "22:00", miniappHorizonDays: 3, douyinHorizonDays: 5, reviewSlaHours: 24, cancelFreeHours: 12, stallPingHours: 24, stallReclaimHours: 6, stockClearDays: 7 }, updatedAt: now - DAY_MS },
    { _id: "doudian", value: { driver: "ego_cdp", shipPolicy: "auto", presaleCoolMin: 120, spotCoolMin: 30 }, updatedAt: now - DAY_MS },
    { _id: "payment", value: { mchId: "MCH_SOLE_2026", oldMchId: "MCH_SOLE_2026", selfShipReimbFen: 800 }, updatedAt: now - DAY_MS },
  ];
  for (const c of entries) seedDoc(simDb, COLLECTIONS.CONFIG, c);
}

const baseCtx = (db: DbAdapter, now: number) => ({
  db, ports: createMockExternalPorts(), adminJwtSecret: ADMIN_JWT_SECRET,
  legalEntityId: "sole_prop" as const, wxpayMchId: "MCH_SOLE_2026", nowUtcMs: now,
});
const makeAdminCtx = (db: DbAdapter, now: number): CloudRequestContext => ({
  ...baseCtx(db, now), invocationSource: "http_gateway", adminPasscode: ADMIN_PASSCODE,
  adminToken: signAdminJwt({ sub: "usr_admin_stress", role: "admin", exp: now + 12 * HOUR_MS }, ADMIN_JWT_SECRET),
});
const makeCronCtx = (db: DbAdapter, now: number): CloudRequestContext => ({ ...baseCtx(db, now), invocationSource: "timer" });
const makeBuyerCtx = (db: DbAdapter, openid: string, now: number): CloudRequestContext => ({ ...baseCtx(db, now), app: "mp-buyer", openid, invocationSource: "mp_client" });

function makeAccrueLedgerEntry(id: string, bizId: string, wid: string, craftFen: number, yarnFen: number, memo: string, createdAt: number): LedgerEntryDoc {
  return {
    _id: asLedgerEntryId(id), eventType: "pkg_accrue", bizId, legalEntityId: "sole_prop", payeeId: wid, subAccountIds: [wid],
    lines: [
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_CRAFT_COST, debitFen: asFen(craftFen), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE, subAccountId: wid, debitFen: ZERO_FEN, creditFen: asFen(craftFen) },
      { accountCode: LEDGER_ACCOUNT_CODES.EXP_MATERIAL_COST, debitFen: asFen(yarnFen), creditFen: ZERO_FEN },
      { accountCode: LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL, subAccountId: wid, debitFen: ZERO_FEN, creditFen: asFen(yarnFen) },
    ],
    memo, createdAt,
  };
}

// ============================================================================
// P2 · Batch Write Scaling & Mid-Flight 504 Half-Commit Retry
// ============================================================================
interface P2BatchMeasurement {
  action: "admin.commitDouyinCsv" | "admin.importDouyinLogistics";
  batchSize: number; wallMs: number; msPerRow: number; exceeds15sWarn: boolean; exceeds20sScfTimeout: boolean;
  rowsProcessedVerified: number; totalDbOps: number; getOps: number; queryPageOps: number; writeOps: number;
  txStarted: number; txCommitted: number; txConflicts: number; docsScanned: number;
}

function makeDouyinOrderRows(batchTag: number, count: number, styles: readonly StyleDoc[]): DouyinOrderCsvRow[] {
  return Array.from({ length: count }, (_, i) => ({
    externalOrderId: `69412026${String(batchTag).padStart(2, "0")}${String(i + 1).padStart(8, "0")}7`,
    skuCode: styles[i % styles.length]!._id, qty: 1, paidFen: 5800,
    province: PROVINCES[i % PROVINCES.length]!.province, city: PROVINCES[i % PROVINCES.length]!.city,
    maskedName: `买**${i + 1}`, maskedPhone: `139****${String(1000 + (batchTag * 1000 + i) % 8999)}`, doudianShopId: "D1",
  }));
}

function buildP2Metric(action: P2BatchMeasurement["action"], batchSize: number, wallMs: number, rowsProcessedVerified: number, m: TcbDbMetrics): P2BatchMeasurement {
  return {
    action, batchSize, wallMs: Number(wallMs.toFixed(1)), msPerRow: Number((wallMs / batchSize).toFixed(1)),
    exceeds15sWarn: wallMs > SCF_WARN_MS, exceeds20sScfTimeout: wallMs > SCF_TIMEOUT_MS, rowsProcessedVerified,
    totalDbOps: m.totalDbOps, getOps: m.getOps, queryPageOps: m.queryPageOps, writeOps: m.writeOps,
    txStarted: m.txStarted, txCommitted: m.txCommitted, txConflicts: m.txConflicts, docsScanned: m.docsScanned,
  };
}

async function runP2(opts: { baseRttMs: number; jitterMs: number; rttScale: number }) {
  console.log("\n=== [P2] Real CloudBase RTT Batch Write Scaling (50 / 100 / 150 / 250) & Mid-Flight 504 Half-Commit ===");
  const simDb = new SimulatedTcbDatabase({ ...opts, seed: 20260201 });
  const db = createInstrumentedTcbAdapter(simDb), now = BASE_NOW_MS;

  simDb.setRttEnabled(false);
  seedBaseConfigs(simDb, now);
  const styles = Array.from({ length: 5 }, (_, i) => { const st = buildStyleDoc(i); seedDoc(simDb, COLLECTIONS.STYLES, st); return st; });
  const weaverIds = Array.from({ length: 20 }, (_, i) => {
    const { user, addr, acc } = buildWeaverAndAddr("w_p2", i, { now });
    seedDoc(simDb, COLLECTIONS.USERS, user); seedDoc(simDb, COLLECTIONS.ADDRESSES, addr); seedDoc(simDb, COLLECTIONS.WEAVER_ACCOUNTS, acc);
    return user._id;
  });

  const batchSizes = [50, 100, 150, 250] as const;
  const commitResults: P2BatchMeasurement[] = [], logisticsResults: P2BatchMeasurement[] = [];

  for (let bIdx = 0; bIdx < batchSizes.length; bIdx++) {
    const batchSize = batchSizes[bIdx]!;
    const rows = makeDouyinOrderRows(10 + bIdx, batchSize, styles);

    simDb.setRttEnabled(true); simDb.resetMetrics();
    const t0 = performance.now();
    const commitRes = await dispatchCloudAction(makeAdminCtx(db, now), "admin.commitDouyinCsv", {
      orderRows: rows, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: now + 2 * HOUR_MS,
    });
    const commitWallMs = performance.now() - t0;
    assert.equal(commitRes.ok, true, `P2 commitDouyinCsv(${batchSize}) failed: ${JSON.stringify(commitRes)}`);
    const cd = commitRes.data as { createdPackages: number; mergedOrders: number };
    assert.equal(cd.createdPackages + cd.mergedOrders, batchSize);
    const cm = buildP2Metric("admin.commitDouyinCsv", batchSize, commitWallMs, cd.createdPackages + cd.mergedOrders, simDb.getMetrics());
    commitResults.push(cm);
    console.log(`  [P2 commitDouyinCsv] rows=${batchSize} wallMs=${cm.wallMs} (${cm.msPerRow}ms/row) ops=${cm.totalDbOps} tx=${cm.txStarted} >15s=${cm.exceeds15sWarn} >20s=${cm.exceeds20sScfTimeout}`);

    simDb.setRttEnabled(false);
    const logisticsRows: DouyinLogisticsCsvRow[] = rows.map((row, i) => {
      const idxDoc = simDb.getDocDirect<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX, externalOrderIndexId("douyin_online", row.externalOrderId))!;
      const pkg = simDb.getDocDirect<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES, idxDoc.packageId)!;
      const trackingNo = `YD_PRE_${batchSize}_${String(i + 1).padStart(5, "0")}`;
      seedDoc(simDb, COLLECTIONS.ORDER_PACKAGES, {
        ...pkg, status: "ready_to_ship", assignedWeaverId: weaverIds[i % weaverIds.length]!,
        acceptedAt: now - 4 * HOUR_MS, bagQrCode: `BAG_P2_${batchSize}_${i}`, version: pkg.version + 1, updatedAt: now - HOUR_MS,
      });
      seedDoc(simDb, COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(pkg._id), packageId: pkg._id, fulfillMode: "douyin_online", carrierCode: "yunda",
        trackingNo, pickupRetryCount: 0, status: "pickup_scheduled", version: 1, updatedAt: now - 30 * MINUTE_MS,
      });
      return { externalOrderId: row.externalOrderId, trackingNo, carrierCode: "yunda", courierName: "李师傅", courierPhone: "13911112222", pickedUpAtMs: now - 5 * MINUTE_MS };
    });

    simDb.setRttEnabled(true); simDb.resetMetrics();
    const tLog0 = performance.now();
    const logRes = await dispatchCloudAction(makeAdminCtx(db, now), "admin.importDouyinLogistics", { rows: logisticsRows });
    const logWallMs = performance.now() - tLog0;
    assert.equal(logRes.ok, true);
    const ld = logRes.data as { shippedUpdated: number; notFoundIds: string[] };
    assert.equal(ld.notFoundIds.length, 0);
    assert.equal(ld.shippedUpdated, batchSize);
    const lm = buildP2Metric("admin.importDouyinLogistics", batchSize, logWallMs, ld.shippedUpdated, simDb.getMetrics());
    logisticsResults.push(lm);
    console.log(`  [P2 importDouyinLogistics] rows=${batchSize} wallMs=${lm.wallMs} (${lm.msPerRow}ms/row) ops=${lm.totalDbOps} tx=${lm.txStarted} >15s=${lm.exceeds15sWarn} >20s=${lm.exceeds20sScfTimeout}`);
  }

  const avgMs = (arr: P2BatchMeasurement[]) => arr.reduce((a, r) => a + r.wallMs, 0) / arr.reduce((a, r) => a + r.batchSize, 0);
  const avgCommitMsPerRow = avgMs(commitResults), avgLogisticsMsPerRow = avgMs(logisticsResults);

  // Half-Commit 504 Crash + WorkstationTaskQueue Retry Convergence
  console.log("  [P2 Half-Commit 504] Running 200-row commitDouyinCsv with mid-flight SCF 504 kill after ~120 orders...");
  const halfDb = new SimulatedTcbDatabase({ ...opts, seed: 20260202 });
  const halfAdapter = createInstrumentedTcbAdapter(halfDb);
  halfDb.setRttEnabled(false);
  seedBaseConfigs(halfDb, now);
  for (const st of styles) seedDoc(halfDb, COLLECTIONS.STYLES, st);
  const batch200 = makeDouyinOrderRows(77, 200, styles);

  halfDb.setRttEnabled(true); halfDb.resetMetrics(); halfDb.armFault({ abortAfterWriteOps: 120 * 4 + 2 });
  const origErr = console.error;
  let capturedAbortAttempt = 0, ordersAfter504 = 0, pkgsAfter504 = 0, idxAfter504 = 0, attempt1WallMs = 0, attempt2WallMs = 0, virtualClock = now;
  const queue = new WorkstationTaskQueue({
    queuePath: null, retryBackoffMs: [10, 20, 40], maxAttempts: 3, nowFn: () => virtualClock,
    executor: async () => {
      capturedAbortAttempt++;
      const tStart = performance.now();
      let res: ApiResponse;
      console.error = () => {};
      try {
        res = await dispatchCloudAction(makeAdminCtx(halfAdapter, now), "admin.commitDouyinCsv", {
          orderRows: batch200, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: now + 2 * HOUR_MS,
        });
      } finally { console.error = origErr; }
      const abortErr = halfDb.consumeLastAbortError();
      if (abortErr) {
        attempt1WallMs = Number((performance.now() - tStart).toFixed(1));
        ordersAfter504 = halfDb.collectionSize(COLLECTIONS.ORDERS);
        pkgsAfter504 = halfDb.collectionSize(COLLECTIONS.ORDER_PACKAGES);
        idxAfter504 = halfDb.collectionSize(COLLECTIONS.EXTERNAL_ORDER_INDEX);
        throw new Error(`HTTP 504 Gateway Timeout: ${abortErr.message}`);
      }
      attempt2WallMs = Number((performance.now() - tStart).toFixed(1));
      if (!res.ok) throw new Error(`[${res.code}] ${res.message}`);
      return res.data;
    },
  });

  assert.equal(queue.enqueue({ kind: "sync_orders", idempotencyKey: "p2_half_commit_200_rows", payload: { count: 200 } }).deduplicated, false);
  assert.equal((await queue.drain()).failed, 1);
  assert.equal(queue.getSnapshot().counts.retrying, 1);
  assert.ok(ordersAfter504 >= 80 && ordersAfter504 < 200 && ordersAfter504 === pkgsAfter504 && ordersAfter504 === idxAfter504);

  halfDb.disarmFault(); virtualClock += 100;
  assert.equal((await queue.drain()).succeeded, 1);
  queue.dispose();
  assert.equal(capturedAbortAttempt, 2);

  const finalOrders = halfDb.getCollectionDocs<OrderDoc>(COLLECTIONS.ORDERS);
  const finalPackages = halfDb.getCollectionDocs<OrderPackageDoc>(COLLECTIONS.ORDER_PACKAGES);
  const finalIndices = halfDb.getCollectionDocs<ExternalOrderIndexDoc>(COLLECTIONS.EXTERNAL_ORDER_INDEX);
  const uniqueExtOrderIds = new Set(finalOrders.map((o) => o.externalOrderId));
  const orderIdSet = new Set<string>(finalOrders.map((o) => o._id)), pkgIdSet = new Set<string>(finalPackages.map((p) => p._id));
  const duplicateOrders = finalOrders.length - uniqueExtOrderIds.size;
  const pkgExtIds = finalPackages.flatMap((p) => p.externalOrderIds);
  const duplicatePackages = pkgExtIds.length - new Set(pkgExtIds).size;
  const orphanedIndexDocs = finalIndices.filter((x) => !x.orderId || !x.packageId || !orderIdSet.has(x.orderId) || !pkgIdSet.has(x.packageId)).length;
  assert.ok(finalOrders.length === 200 && uniqueExtOrderIds.size === 200 && finalPackages.length === 200 && finalIndices.length === 200);
  assert.ok(duplicateOrders === 0 && duplicatePackages === 0 && orphanedIndexDocs === 0);

  console.log(`  [P2 Half-Commit 504] attempt1(504)=${ordersAfter504} persisted in ${attempt1WallMs}ms -> attempt2(retry)=${attempt2WallMs}ms -> final=${finalOrders.length} orders / ${finalPackages.length} pkgs / 0 orphaned [PASS]`);
  return {
    commitDouyinCsv: commitResults, importDouyinLogistics: logisticsResults,
    scalingSummary: {
      avgCommitMsPerRow: Number(avgCommitMsPerRow.toFixed(1)), avgLogisticsMsPerRow: Number(avgLogisticsMsPerRow.toFixed(1)),
      maxSafeCommitChunkSizeUnder15s: Math.max(1, Math.floor((SCF_WARN_MS - 500) / avgCommitMsPerRow)),
      maxSafeLogisticsChunkSizeUnder15s: Math.max(1, Math.floor((SCF_WARN_MS - 500) / avgLogisticsMsPerRow)),
      commitBreached20sAtRows: commitResults.filter((r) => r.exceeds20sScfTimeout).map((r) => r.batchSize),
      logisticsBreached20sAtRows: logisticsResults.filter((r) => r.exceeds20sScfTimeout).map((r) => r.batchSize),
    },
    halfCommit504Retry: {
      batchSize: 200, attempt1WallMs, attempt2WallMs,
      ordersPersistedBefore504: ordersAfter504, packagesPersistedBefore504: pkgsAfter504, indicesPersistedBefore504: idxAfter504,
      finalUniqueOrders: uniqueExtOrderIds.size, finalUniquePackages: pkgIdSet.size,
      duplicateOrders, duplicatePackages, orphanedIndexDocs,
      queueFinalStatus: queue.getSnapshot().tasks[0]?.status ?? "unknown", correctnessPassed: true,
    },
  };
}

// ============================================================================
// P3 · 10k-Order / 300-Weaver / 20k-LedgerEntry Read-Amplification & Cron
// ============================================================================
async function runP3(opts: { baseRttMs: number; jitterMs: number; rttScale: number; rounds: number }) {
  console.log(`\n=== [P3] 10,000-Order / 300-Weaver / 20,000-LedgerEntry Read-Amplification & Cron (${opts.rounds} rounds) ===`);
  const simDb = new SimulatedTcbDatabase({ ...opts, seed: 20260301 });
  const db = createInstrumentedTcbAdapter(simDb), now = BASE_NOW_MS;
  const { startUtcMs: monthStartMs } = cstMonthBounds(now);
  const seedT0 = performance.now();

  simDb.setRttEnabled(false);
  seedBaseConfigs(simDb, now);
  const styles = Array.from({ length: 5 }, (_, i) => {
    const st = buildStyleDoc(i);
    seedDoc(simDb, COLLECTIONS.STYLES, st);
    seedDoc(simDb, COLLECTIONS.PRODUCTS, buildProductDoc(st, i, "made_to_order"));
    return st;
  });

  const weaverIds: string[] = [];
  const weaverBalances = new Map<string, { payable: number; yarn: number }>();
  for (let i = 0; i < 300; i++) {
    const { user, addr, acc } = buildWeaverAndAddr("w_p3", i, { doudianAddrSyncState: i < 270 ? "synced" : "pending_sync", now });
    weaverIds.push(user._id); weaverBalances.set(user._id, { payable: 0, yarn: 0 });
    seedDoc(simDb, COLLECTIONS.USERS, user); seedDoc(simDb, COLLECTIONS.ADDRESSES, addr); seedDoc(simDb, COLLECTIONS.WEAVER_ACCOUNTS, acc);
  }

  const monthSpanMs = Math.max(HOUR_MS, now - monthStartMs - MINUTE_MS);
  for (let i = 0; i < 10_000; i++) {
    const ts = monthStartMs + 1000 + Math.floor((i / 10_000) * monthSpanMs);
    seedDoc(simDb, COLLECTIONS.ORDERS, {
      _id: asOrderId(`ord_p3_${String(i + 1).padStart(6, "0")}`), channel: "douyin_online", legalEntityId: "sole_prop", doudianShopId: "D1",
      externalOrderId: `6941202630${String(i + 1).padStart(8, "0")}7`, skuCode: styles[i % styles.length]!._id, qty: 1,
      totalPaidFen: asFen(5800), buyerShipFeeFen: ZERO_FEN, status: i < 7000 ? "fulfilled" : "paid", paidAt: ts, createdAt: ts, updatedAt: ts,
    } satisfies OrderDoc);
  }

  const mkPkgBase = (pkgId: string, ordOffset: number, i: number, extra: Partial<OrderPackageDoc>): OrderPackageDoc => {
    const st = styles[i % styles.length]!, loc = PROVINCES[i % PROVINCES.length]!;
    const extId = `6941202630${String(i + ordOffset).padStart(8, "0")}7`;
    return {
      _id: asPackageId(pkgId), channel: "douyin_online", legalEntityId: "sole_prop", doudianShopId: "D1", poolTarget: "live",
      orderIds: [asOrderId(`ord_p3_${String(i + ordOffset).padStart(6, "0")}`)], externalOrderIds: [extId],
      buyerProvince: loc.province, buyerCity: loc.city,
      itemsSnapshot: [{
        skuCode: st._id, skuName: st.name, qty: 1, standardMin: st.standardMin,
        yarnBomSnapshot: [{ yarnCode: asYarnCode("YARN_WHITE_01"), consumedG: 18 }], materialCostFen: st.materialCostFen,
        craftFeeFen: st.craftFeeFen, yarnPoolAccrualFen: st.yarnPoolAccrualFen, weaverShipShareFen: st.weaverShipShareFen, saleType: "made_to_order",
      }],
      totalMin: st.standardMin, status: "confirming", isReadyStockReuse: false, attemptCount: 1, reviewMode: "required",
      dispatchableAt: now - 2 * DAY_MS, dueAt: now + 3 * DAY_MS, version: 4, updatedAt: now - HOUR_MS, ...extra,
    };
  };

  for (let i = 0; i < 500; i++) {
    seedDoc(simDb, COLLECTIONS.ORDER_PACKAGES, mkPkgBase(`pkg_p3_conf_${String(i + 1).padStart(4, "0")}`, 7001, i, {
      mergeKey: `mk_conf_${i}`, status: "confirming", attemptCount: 0, dispatchableAt: now - (500 - i) * 1000, dueAt: now + 5 * DAY_MS, version: 1, updatedAt: now - 2 * HOUR_MS,
    }));
  }
  for (let i = 0; i < 200; i++) {
    const pkgId = asPackageId(`pkg_p3_rts_${String(i + 1).padStart(4, "0")}`);
    seedDoc(simDb, COLLECTIONS.ORDER_PACKAGES, mkPkgBase(pkgId, 7501, i, { status: "ready_to_ship", assignedWeaverId: asUserId(weaverIds[i % 270]!), bagQrCode: `BAG_RTS_${i + 1}`, acceptedAt: now - 36 * HOUR_MS }));
    seedDoc(simDb, COLLECTIONS.SHIPMENTS, {
      _id: shipmentId(pkgId), packageId: pkgId, fulfillMode: "douyin_online", carrierCode: "yunda",
      trackingNo: i < 100 ? asTrackingNo(`YD_RTS_${String(i + 1).padStart(6, "0")}`) : undefined, pickupRetryCount: 0,
      status: i < 100 ? "pickup_scheduled" : "ready_to_ship", version: 1, updatedAt: now - 30 * MINUTE_MS,
    } satisfies ShipmentDoc);
  }
  for (let i = 0; i < 100; i++) {
    const pkgId = asPackageId(`pkg_p3_shp_${String(i + 1).padStart(4, "0")}`);
    seedDoc(simDb, COLLECTIONS.ORDER_PACKAGES, mkPkgBase(pkgId, 7701, i, { status: "shipped", assignedWeaverId: asUserId(weaverIds[i % 270]!), dispatchableAt: now - 4 * DAY_MS, acceptedAt: now - 3 * DAY_MS, shippedAt: now - 12 * HOUR_MS, dueAt: now + DAY_MS, version: 5, updatedAt: now - 6 * HOUR_MS - i * 1000 }));
    seedDoc(simDb, COLLECTIONS.SHIPMENTS, {
      _id: shipmentId(pkgId), packageId: pkgId, fulfillMode: "douyin_online", carrierCode: "zhongtong",
      trackingNo: asTrackingNo(`ZT_SHP_${String(i + 1).padStart(6, "0")}`), shippingCostFen: asFen(550),
      pickedUpAt: now - 12 * HOUR_MS, pickupRetryCount: 0, status: "in_transit", version: 2, updatedAt: now - 6 * HOUR_MS - i * 1000,
    } satisfies ShipmentDoc);
  }

  const aftersaleSpecs: Array<{ state: NonNullable<OrderPackageDoc["aftersaleState"]>; pkgStatus: OrderPackageDoc["status"]; shipStatus: ShipmentDoc["status"] }> = [
    ...Array.from({ length: 15 }, () => ({ state: "cancel_pickup_pending" as const, pkgStatus: "ready_to_ship" as const, shipStatus: "pickup_scheduled" as const })),
    ...Array.from({ length: 15 }, () => ({ state: "pending_review" as const, pkgStatus: "making" as const, shipStatus: "ready_to_ship" as const })),
    ...Array.from({ length: 10 }, () => ({ state: "in_transit_intercept" as const, pkgStatus: "shipped" as const, shipStatus: "in_transit" as const })),
    ...Array.from({ length: 10 }, () => ({ state: "signed_return_pending" as const, pkgStatus: "signed" as const, shipStatus: "signed" as const })),
  ];
  aftersaleSpecs.forEach((spec, i) => {
    const pkgId = asPackageId(`pkg_p3_as_${String(i + 1).padStart(4, "0")}`);
    const extId = `6941202630${String(i + 7801).padStart(8, "0")}7`;
    seedDoc(simDb, COLLECTIONS.ORDER_PACKAGES, mkPkgBase(pkgId, 7801, i, {
      status: spec.pkgStatus, assignedWeaverId: asUserId(weaverIds[i % 270]!), aftersaleState: spec.state, aftersaleOrderIds: [extId],
      aftersaleRequestedAt: now - 2 * HOUR_MS, aftersaleNote: `压测售后状态 ${spec.state}`,
      dispatchableAt: now - 3 * DAY_MS, acceptedAt: now - 2 * DAY_MS, dueAt: now + 2 * DAY_MS, updatedAt: now - MINUTE_MS * (i + 1),
    }));
    if (spec.pkgStatus !== "making") {
      seedDoc(simDb, COLLECTIONS.SHIPMENTS, {
        _id: shipmentId(pkgId), packageId: pkgId, fulfillMode: "douyin_online", carrierCode: "yunda",
        trackingNo: asTrackingNo(`YD_AS_${String(i + 1).padStart(6, "0")}`), pickupRetryCount: 0, status: spec.shipStatus, version: 2, updatedAt: now - HOUR_MS,
      } satisfies ShipmentDoc);
    }
  });

  const ledgerBaseTs = monthStartMs - 10 * DAY_MS;
  for (let i = 0; i < 20_000; i++) {
    const wid = weaverIds[i % 300]!, bal = weaverBalances.get(wid)!;
    bal.payable += 2000; bal.yarn += 500;
    seedDoc(simDb, COLLECTIONS.LEDGER_ENTRIES, makeAccrueLedgerEntry(`le_p3_${String(i + 1).padStart(6, "0")}`, `pkg_hist_${i + 1}`, wid, 2000, 500, `历史计提 ${i + 1}`, ledgerBaseTs + i * 1000));
  }
  const maxSeededLedgerTs = ledgerBaseTs + 19_999 * 1000;
  for (const wid of weaverIds) {
    const bal = weaverBalances.get(wid)!;
    seedDoc(simDb, COLLECTIONS.WEAVER_ACCOUNTS, {
      _id: weaverAccountId(wid), userId: asUserId(wid), yarnPoolBalanceFen: asFen(bal.yarn), payableBalanceFen: asFen(bal.payable),
      depositFen: ZERO_FEN, version: 2, updatedAt: now - HOUR_MS,
    } satisfies WeaverAccountDoc);
  }

  const seedMs = Number((performance.now() - seedT0).toFixed(1));
  console.log(`  [P3 Seed] Done in ${seedMs}ms: orders=${simDb.collectionSize(COLLECTIONS.ORDERS)}, users=${simDb.collectionSize(COLLECTIONS.USERS)}, packages=${simDb.collectionSize(COLLECTIONS.ORDER_PACKAGES)}, ledgerEntries=${simDb.collectionSize(COLLECTIONS.LEDGER_ENTRIES)}, accounts=${simDb.collectionSize(COLLECTIONS.WEAVER_ACCOUNTS)}`);

  const baseSnap = simDb.snapshot(), rounds = opts.rounds;
  const runTimedRounds = async <T>(label: string, fn: (round: number) => Promise<T>, beforeEach?: () => void) => {
    const times: number[] = [];
    let lastMetrics!: TcbDbMetrics, lastData!: T;
    for (let r = 0; r < rounds; r++) {
      if (beforeEach) beforeEach();
      simDb.setRttEnabled(true); simDb.resetMetrics();
      const t0 = performance.now();
      lastData = await fn(r);
      times.push(performance.now() - t0);
      lastMetrics = simDb.getMetrics();
    }
    const stats = summarizeSeries(times);
    console.log(`  [P3 ${label}] ${rounds} rounds: median=${stats.medianMs}ms (min=${stats.minMs} max=${stats.maxMs}) ops=${lastMetrics.totalDbOps} pages=${lastMetrics.queryPageOps} docsScanned=${lastMetrics.docsScanned} >10s=${stats.medianMs > OVERVIEW_WARN_MS} >20s=${stats.medianMs > SCF_TIMEOUT_MS}`);
    return { stats, lastMetrics, lastData };
  };

  const ov = await runTimedRounds("admin.overview", async () => {
    const res = await dispatchCloudAction(makeAdminCtx(db, now), "admin.overview", {});
    assert.equal(res.ok, true);
    const data = res.data as { currentMonthSalesFen: number; coolingOrders: unknown[] };
    assert.equal(data.currentMonthSalesFen, 10_000 * 5800);
    assert.equal(data.coolingOrders.length, 500);
    return data.currentMonthSalesFen;
  });

  const sp = await runTimedRounds("admin.liveSafeStockPlan", async () => {
    const res = await dispatchCloudAction(makeAdminCtx(db, now), "admin.liveSafeStockPlan", {});
    assert.equal(res.ok, true);
    const count = Object.keys(res.data as Record<string, unknown>).length;
    assert.equal(count, 5);
    return count;
  });

  const dt = await runTimedRounds("cron.dispatchTick", async () => {
    const res = await dispatchCloudAction(makeCronCtx(db, now), "cron.dispatchTick", {});
    assert.equal(res.ok, true);
    const data = res.data as { promotedConfirming: number; dispatchedCount: number; movedToManualHold: number };
    assert.equal(data.promotedConfirming, 300);
    assert.equal(data.dispatchedCount, 300);
    return data;
  }, () => { simDb.setRttEnabled(false); simDb.restore(baseSnap); });

  const coldTimes: number[] = [], warmTimes: number[] = [];
  let coldLastMetrics!: TcbDbMetrics, warmLastMetrics!: TcbDbMetrics;
  for (let r = 0; r < rounds; r++) {
    simDb.setRttEnabled(false); simDb.restore(baseSnap); simDb.deleteDocDirect(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint");
    simDb.setRttEnabled(true); simDb.resetMetrics();
    const tCold0 = performance.now();
    const coldRes = await dispatchCloudAction(makeCronCtx(db, now), "cron.dailySettleAndReconcile", {});
    coldTimes.push(performance.now() - tCold0);
    coldLastMetrics = simDb.getMetrics();
    assert.equal(coldRes.ok, true);
    const cd = coldRes.data as { reconciledWeavers: number; mismatches: string[] };
    assert.ok(cd.reconciledWeavers === 300 && cd.mismatches.length === 0);
    assert.ok(simDb.getDocDirect<SystemConfigDoc>(COLLECTIONS.CONFIG, "ledgerReconcileCheckpoint")?.value);

    simDb.setRttEnabled(false);
    for (let k = 0; k < 50; k++) {
      const wid = weaverIds[k % 300]!;
      seedDoc(simDb, COLLECTIONS.LEDGER_ENTRIES, makeAccrueLedgerEntry(`le_p3_warm_r${r}_${String(k + 1).padStart(3, "0")}`, `pkg_warm_r${r}_${k + 1}`, wid, 2200, 500, `增量计提 r${r}#${k + 1}`, maxSeededLedgerTs + (k + 1) * 1000));
      const curAcc = simDb.getDocDirect<WeaverAccountDoc>(COLLECTIONS.WEAVER_ACCOUNTS, weaverAccountId(wid))!;
      seedDoc(simDb, COLLECTIONS.WEAVER_ACCOUNTS, {
        ...curAcc, payableBalanceFen: asFen((curAcc.payableBalanceFen as number) + 2200),
        yarnPoolBalanceFen: asFen((curAcc.yarnPoolBalanceFen as number) + 500), version: curAcc.version + 1, updatedAt: now,
      });
    }
    simDb.setRttEnabled(true); simDb.resetMetrics();
    const tWarm0 = performance.now();
    const warmRes = await dispatchCloudAction(makeCronCtx(db, now + 60_000), "cron.dailySettleAndReconcile", {});
    warmTimes.push(performance.now() - tWarm0);
    warmLastMetrics = simDb.getMetrics();
    assert.equal(warmRes.ok, true);
    const wd = warmRes.data as { reconciledWeavers: number; mismatches: string[] };
    assert.ok(wd.reconciledWeavers === 300 && wd.mismatches.length === 0);
  }

  const coldStats = summarizeSeries(coldTimes), warmStats = summarizeSeries(warmTimes);
  const speedupRatio = warmStats.medianMs > 0 ? Number((coldStats.medianMs / warmStats.medianMs).toFixed(2)) : 0;
  console.log(`  [P3 cron.dailySettleAndReconcile COLD] ${rounds} rounds: median=${coldStats.medianMs}ms ops=${coldLastMetrics.totalDbOps} docsScanned=${coldLastMetrics.docsScanned} >20s=${coldStats.medianMs > SCF_TIMEOUT_MS}`);
  console.log(`  [P3 cron.dailySettleAndReconcile WARM] ${rounds} rounds: median=${warmStats.medianMs}ms ops=${warmLastMetrics.totalDbOps} docsScanned=${warmLastMetrics.docsScanned} speedup=${speedupRatio}x >20s=${warmStats.medianMs > SCF_TIMEOUT_MS}`);

  const mkFlags = (s: ReturnType<typeof summarizeSeries>) => ({ ...s, exceeds10s: s.medianMs > OVERVIEW_WARN_MS, exceeds20s: s.medianMs > SCF_TIMEOUT_MS });
  return {
    dataset: { ordersInCurrentMonth: 10_000, liveWeavers: 300, confirmingPackagesReady: 500, readyToShipPackages: 200, shippedPackages: 100, activeAftersalePackages: 50, balancedLedgerEntries: 20_000, seedWallMs: seedMs },
    adminOverview: { ...mkFlags(ov.stats), verifiedMonthSalesFen: ov.lastData, metricsPerCall: ov.lastMetrics },
    adminLiveSafeStockPlan: { ...mkFlags(sp.stats), verifiedStylesComputed: sp.lastData, metricsPerCall: sp.lastMetrics },
    cronDispatchTick: {
      ...mkFlags(dt.stats), confirmingBacklogInput: 500, promotedConfirmingPerTick: dt.lastData.promotedConfirming,
      dispatchedPerTick: dt.lastData.dispatchedCount, movedToManualHoldPerTick: dt.lastData.movedToManualHold, metricsPerCall: dt.lastMetrics,
    },
    cronDailySettleAndReconcile: {
      coldFullScan20k: { ...mkFlags(coldStats), ledgerMismatches: 0, reconciledWeavers: 300, metricsPerCall: coldLastMetrics },
      warmIncrementalPlus50: { ...mkFlags(warmStats), ledgerMismatches: 0, reconciledWeavers: 300, metricsPerCall: warmLastMetrics },
      coldToWarmSpeedupX: speedupRatio,
      ledgerEntriesScanReductionPct: Number(((1 - warmLastMetrics.docsScanned / Math.max(1, coldLastMetrics.docsScanned)) * 100).toFixed(1)),
    },
  };
}

// ============================================================================
// P4 · 100-Way Concurrent Ready-Stock Flash Sale (5 Units) + Conflict Storm
// ============================================================================
async function withCapturedRouterErrors<T>(errMap: Map<string, string>, fn: () => Promise<T>): Promise<T> {
  const orig = console.error;
  console.error = (...args: unknown[]) => {
    try {
      const parsed = JSON.parse(typeof args[0] === "string" ? args[0] : "") as { requestId?: string; message?: string };
      if (parsed.requestId && parsed.message) { errMap.set(parsed.requestId, parsed.message); return; }
    } catch {}
    orig(...args);
  };
  try { return await fn(); } finally { console.error = orig; }
}

async function runP4SingleWave(opts: { baseRttMs: number; jitterMs: number; rttScale: number; waveIdx: number }) {
  const simDb = new SimulatedTcbDatabase({ ...opts, seed: 20260401 + opts.waveIdx });
  const db = createInstrumentedTcbAdapter(simDb), now = BASE_NOW_MS;

  simDb.setRttEnabled(false);
  seedBaseConfigs(simDb, now);
  const flashStyle: StyleDoc = { ...buildStyleDoc(0), _id: asSkuCode("TZ-FLASH-01"), name: "限量现货闪购款-小兔子挂件", patternId: asPatternId("pat_TZ-FLASH-01") };
  const flashProduct: ProductDoc = { ...buildProductDoc(flashStyle, 0, "ready_stock"), _id: asProductId("prod_TZ-FLASH-01"), priceFen: asFen(6800), etaText: "24小时现货发出", updatedAt: now - DAY_MS };
  seedDoc(simDb, COLLECTIONS.STYLES, flashStyle);
  seedDoc(simDb, COLLECTIONS.PRODUCTS, flashProduct);

  const { user: stockWeaver, addr: weaverAddr, acc: weaverAcc } = buildWeaverAndAddr("w_flash", 0, { now });
  seedDoc(simDb, COLLECTIONS.USERS, stockWeaver); seedDoc(simDb, COLLECTIONS.ADDRESSES, weaverAddr); seedDoc(simDb, COLLECTIONS.WEAVER_ACCOUNTS, weaverAcc);
  const stockDocId = weaverStockId(stockWeaver._id, "TZ-FLASH-01");
  seedDoc(simDb, COLLECTIONS.WEAVER_STOCK, {
    _id: stockDocId, weaverId: stockWeaver._id, skuCode: asSkuCode("TZ-FLASH-01"), availableQty: 5, reservedQty: 0, reservations: [],
    items: Array.from({ length: 5 }, (_, k) => ({ sourceType: "premade_quota" as const, sourcePkgId: asPackageId(`premade_${k + 1}`), createdAt: now - (5 - k) * HOUR_MS })),
    oldestCreatedAt: now - 5 * HOUR_MS, version: 1, updatedAt: now - HOUR_MS,
  } satisfies WeaverStockDoc);

  const buyers = Array.from({ length: 80 }, (_, i) => {
    const loc = PROVINCES[i % PROVINCES.length]!;
    const userId = `usr_buyer_p4_${String(i + 1).padStart(3, "0")}`, openid = `wx_b_p4_${String(i + 1).padStart(3, "0")}`, addrId = `addr_b_p4_${String(i + 1).padStart(3, "0")}`;
    const phone = `137${String(20000000 + i).slice(0, 8)}`;
    seedDoc(simDb, COLLECTIONS.USERS, {
      _id: asUserId(userId), buyerOpenid: openid, phone, nickname: `抢购买家${i + 1}`, roles: ["buyer"], tags: [], verifyLevel: "phone",
      funnelStage: "none", acceptingOrders: false, acceptsTrial: false, restDays: [], dailyCapacityMin: 0, speedFactor: 1,
      stockQuota: {}, creditScore: 100, consecutiveTimeouts: 0, createdAt: now - 10 * DAY_MS, updatedAt: now - DAY_MS,
    } satisfies UserDoc);
    seedDoc(simDb, COLLECTIONS.ADDRESSES, {
      _id: asAddressId(addrId), ownerUserId: asUserId(userId), type: "buyer_recv", contactName: `抢购买家${i + 1}`, contactPhone: phone,
      province: loc.province, city: loc.city, district: loc.district, detail: `测试路 ${i + 1} 号`, isDefault: true, createdAt: now - 10 * DAY_MS, updatedAt: now - DAY_MS,
    } satisfies AddressDoc);
    return { userId, openid, addrId, idemKey: `flash_key_b${String(i + 1).padStart(3, "0")}` };
  });

  const waveSpecs = [
    ...buyers.map((buyer, idx) => ({ callIndex: idx, buyerIdx: idx, isDuplicateRetry: false, buyer })),
    ...buyers.slice(0, 20).map((buyer, idx) => ({ callIndex: 80 + idx, buyerIdx: idx, isDuplicateRetry: true, buyer })),
  ];
  const errMap = new Map<string, string>();
  simDb.setRttEnabled(true); simDb.resetMetrics();
  const waveT0 = performance.now();
  const callOutcomes = await withCapturedRouterErrors(errMap, () => Promise.all(
    waveSpecs.map(async (spec) => {
      const t0 = performance.now();
      const res = await dispatchCloudAction(makeBuyerCtx(db, spec.buyer.openid, now), "buyer.createOrder", {
        productId: flashProduct._id, receiverAddrId: spec.buyer.addrId, qty: 1, idempotencyKey: spec.buyer.idemKey,
      });
      return { spec, latencyMs: performance.now() - t0, res };
    }),
  ));
  const waveWallMs = performance.now() - waveT0, waveMetrics = simDb.getMetrics();

  let succeededCalls = 0, friendlyInsufficientStockCount = 0, rawTxConflict500Count = 0, otherUnexpectedErrorCount = 0, duplicateRetrySuccessMatches = 0;
  const unexpectedErrors: string[] = [], orderIdByIdemKey = new Map<string, Set<string>>(), latencies: number[] = [];
  for (const o of callOutcomes) {
    latencies.push(o.latencyMs);
    if (o.res.ok) {
      succeededCalls++;
      const ord = (o.res.data as { order: OrderDoc }).order;
      assert.ok(ord?._id);
      const key = `${o.spec.buyer.userId}::${o.spec.buyer.idemKey}`;
      const set = orderIdByIdemKey.get(key) ?? orderIdByIdemKey.set(key, new Set()).get(key)!;
      if (set.size > 0 && set.has(ord._id)) duplicateRetrySuccessMatches++;
      set.add(ord._id);
    } else if (o.res.code === ERROR_CODES.INSUFFICIENT_STOCK) friendlyInsufficientStockCount++;
    else if (o.res.code === "INTERNAL_ERROR" && /DATABASE_TRANSACTION_CONFLICT|TRANSACTION_CONFLICT/i.test(o.res.requestId ? errMap.get(o.res.requestId) ?? "" : "")) rawTxConflict500Count++;
    else { otherUnexpectedErrorCount++; unexpectedErrors.push(`${o.res.code}: ${o.res.message}`); }
  }
  assert.equal(otherUnexpectedErrorCount, 0, `Unexpected P4 errors: ${unexpectedErrors.join("; ")}`);

  const createdOrders = simDb.getCollectionDocs<OrderDoc>(COLLECTIONS.ORDERS);
  const createdPayments = simDb.getCollectionDocs(COLLECTIONS.PAYMENTS);
  const finalStock = simDb.getDocDirect<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockDocId)!;
  for (const [k, s] of orderIdByIdemKey) assert.equal(s.size, 1, `Duplicate idemKey ${k}`);
  assert.equal(new Set(finalStock.reservations.map((r) => r.orderId)).size, finalStock.reservations.length);
  assert.ok(createdOrders.length <= 5 && createdPayments.length === createdOrders.length);
  assert.ok(finalStock.availableQty + finalStock.reservedQty === 5 && finalStock.reservedQty === createdOrders.length && finalStock.reservations.length === createdOrders.length);

  const unsoldStrandedUnitsWave1 = finalStock.availableQty;
  let recoveryWaveSummary = {
    triggered: false, retriedBuyers: 0, additionalOrdersCreated: 0, recoveryRawTxConflict500Count: 0,
    recoveryFriendlyInsufficientStockCount: 0, finalDistinctOrders: createdOrders.length,
    finalAvailableQty: finalStock.availableQty, finalReservedQty: finalStock.reservedQty, finalReservationsCount: finalStock.reservations.length,
  };
  if (unsoldStrandedUnitsWave1 > 0) {
    const failedUniqueSpecs = callOutcomes.filter((o) => !o.spec.isDuplicateRetry && !o.res.ok).slice(0, 10).map((o) => o.spec);
    let rec500 = 0, recInsuff = 0;
    const recOutcomes = await withCapturedRouterErrors(errMap, () => Promise.all(
      failedUniqueSpecs.map((spec) => dispatchCloudAction(makeBuyerCtx(db, spec.buyer.openid, now + 5_000), "buyer.createOrder", {
        productId: flashProduct._id, receiverAddrId: spec.buyer.addrId, qty: 1, idempotencyKey: `${spec.buyer.idemKey}_retry2`,
      })),
    ));
    for (const r of recOutcomes) { if (!r.ok && r.code === ERROR_CODES.INSUFFICIENT_STOCK) recInsuff++; else if (!r.ok && r.code === "INTERNAL_ERROR") rec500++; }
    const postOrders = simDb.getCollectionDocs<OrderDoc>(COLLECTIONS.ORDERS);
    const postStock = simDb.getDocDirect<WeaverStockDoc>(COLLECTIONS.WEAVER_STOCK, stockDocId)!;
    assert.ok(postOrders.length === 5 && simDb.getCollectionDocs(COLLECTIONS.PAYMENTS).length === 5 && postStock.availableQty === 0 && postStock.reservedQty === 5 && new Set(postStock.reservations.map((r) => r.orderId)).size === 5);
    recoveryWaveSummary = {
      triggered: true, retriedBuyers: failedUniqueSpecs.length, additionalOrdersCreated: postOrders.length - createdOrders.length,
      recoveryRawTxConflict500Count: rec500, recoveryFriendlyInsufficientStockCount: recInsuff,
      finalDistinctOrders: postOrders.length, finalAvailableQty: postStock.availableQty, finalReservedQty: postStock.reservedQty, finalReservationsCount: postStock.reservations.length,
    };
  }

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const latencySummary = {
    p50Ms: Number(percentile(sortedLatencies, 50).toFixed(1)), p95Ms: Number(percentile(sortedLatencies, 95).toFixed(1)),
    maxMs: Number((sortedLatencies[sortedLatencies.length - 1] ?? 0).toFixed(1)), waveWallMs: Number(waveWallMs.toFixed(1)),
  };
  console.log(`  [P4 wave ${opts.waveIdx + 1}] wallMs=${latencySummary.waveWallMs}ms succeededCalls=${succeededCalls} distinctOrdersWave1=${createdOrders.length}/5 unsoldStrandedWave1=${unsoldStrandedUnitsWave1} RAW_TX_CONFLICT_500=${rawTxConflict500Count} txConflicts=${waveMetrics.txConflicts} p50=${latencySummary.p50Ms}ms p95=${latencySummary.p95Ms}ms`);
  return {
    wave: opts.waveIdx + 1, totalConcurrentCalls: 100, uniqueBuyers: 80, duplicateRetryCalls: 20, initialReadyStockUnits: 5,
    succeededCalls, distinctOrdersCreated: recoveryWaveSummary.finalDistinctOrders, distinctOrdersCreatedWave1: createdOrders.length,
    unsoldStrandedUnitsWave1, starvationUnder3Retries: unsoldStrandedUnitsWave1 > 0,
    duplicateIdemRetryMatchedSameOrder: duplicateRetrySuccessMatches, friendlyInsufficientStockCount,
    rawTxConflict500Count, rawTxConflict500RatePct: Number(((rawTxConflict500Count / 100) * 100).toFixed(1)),
    otherUnexpectedErrorCount, totalTxConflictsObserved: waveMetrics.txConflicts, txExhaustedAdapterCount: waveMetrics.txExhausted,
    txStarted: waveMetrics.txStarted, txCommitted: waveMetrics.txCommitted, totalDbOps: waveMetrics.totalDbOps,
    wave1StockState: { availableQty: finalStock.availableQty, reservedQty: finalStock.reservedQty, reservationsCount: finalStock.reservations.length },
    recoveryWave: recoveryWaveSummary, latency: latencySummary, correctnessPassed: true,
  };
}

async function runP4(opts: { baseRttMs: number; jitterMs: number; rttScale: number; rounds: number }) {
  console.log(`\n=== [P4] 100-Way Concurrent Ready-Stock Flash Sale (5 Units) + Conflict Storm (${opts.rounds} independent waves) ===`);
  const waves = [];
  for (let i = 0; i < opts.rounds; i++) waves.push(await runP4SingleWave({ ...opts, waveIdx: i }));
  const starvationWaves = waves.filter((w) => w.starvationUnder3Retries).length;
  const summary = {
    rounds: waves.length, totalConcurrentCallsPerWave: 100, initialReadyStockUnits: 5,
    zeroOversellAcrossAllWaves: waves.every((w) => w.correctnessPassed && w.distinctOrdersCreated === 5),
    starvationWavesOutOfTotal: `${starvationWaves}/${waves.length}`,
    rawTxConflict500: summarizeCountDist(waves.map((w) => w.rawTxConflict500Count)),
    friendlyInsufficientStock: summarizeCountDist(waves.map((w) => w.friendlyInsufficientStockCount)),
    totalTxConflictsObserved: summarizeCountDist(waves.map((w) => w.totalTxConflictsObserved)),
    latencyP50MedianMs: median(waves.map((w) => w.latency.p50Ms)),
    latencyP95MedianMs: median(waves.map((w) => w.latency.p95Ms)),
    latencyMaxObservedMs: Math.max(...waves.map((w) => w.latency.maxMs)),
    waves,
  };
  console.log(`  [P4 Summary] ${waves.length} waves: 0 oversell PASS | starvationWaves=${starvationWaves}/${waves.length} | rawTxConflict500 median=${summary.rawTxConflict500.median} | friendlyInsufficientStock median=${summary.friendlyInsufficientStock.median}`);
  return summary;
}

// ============================================================================
// CLI Entrypoint
// ============================================================================
function parseArgs(argv: readonly string[]) {
  const only = parseOnlyFilter(argv, ["p2", "p3", "p4"] as const);
  const numArg = (prefix: string, def: number) => {
    const raw = argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
    return raw !== undefined ? Number(raw) : def;
  };
  return {
    only, baseRttMs: numArg("--base-rtt-ms=", 45), jitterMs: numArg("--jitter-ms=", 15),
    rttScale: numArg("--rtt-scale=", 1), rounds: Math.max(1, Math.floor(numArg("--rounds=", 5))),
  };
}

async function main() {
  const onSigInt = () => { console.warn("[run-prod-stress-p234] SIGINT, exiting."); process.exit(130); };
  const onSigTerm = () => { console.warn("[run-prod-stress-p234] SIGTERM, exiting."); process.exit(143); };
  process.on("SIGINT", onSigInt); process.on("SIGTERM", onSigTerm);

  try {
    const args = parseArgs(process.argv.slice(2));
    const startedAtIso = new Date().toISOString();
    const loadAvg = os.loadavg().map((n) => Number(n.toFixed(2))), cpuCount = os.cpus().length;
    console.log(`[run-prod-stress-p234] host=${os.hostname()} cpus=${cpuCount} loadavg=${loadAvg.join("/")} scenarios=${[...args.only].join(",")} rtt=${args.baseRttMs}ms±${args.jitterMs}ms (scale=${args.rttScale}) rounds=${args.rounds}`);

    const report: Record<string, unknown> = {
      meta: {
        startedAtIso, nodeVersion: process.version, cpuCount, loadAvgAtStart: loadAvg,
        adapter: 'WxCloudDbAdapter(SimulatedTcbDatabase, false, "tcb")', tcbPageLimit: TCB_PAGE_LIMIT,
        maxTxConflictRetries: 3, txCommitRttEnabled: true,
        simulatedRttMs: { baseRttMs: args.baseRttMs, jitterMs: args.jitterMs, rttScale: args.rttScale }, rounds: args.rounds,
      },
    };
    const p2Res = args.only.has("p2") ? (report.p2 = await runP2(args)) : null;
    const p3Res = args.only.has("p3") ? (report.p3 = await runP3(args)) : null;
    const p4Res = args.only.has("p4") ? (report.p4 = await runP4(args)) : null;

    const sloBreaches: string[] = [];
    if (p2Res) {
      for (const b of [...p2Res.commitDouyinCsv, ...p2Res.importDouyinLogistics]) {
        if (b.exceeds20sScfTimeout) sloBreaches.push(`P2 ${b.action}(${b.batchSize}) exceeds20s=true (wallMs=${b.wallMs}ms)`);
      }
    }
    if (p3Res) {
      const checks: Array<[string, { exceeds20s: boolean; medianMs: number }]> = [
        ["admin.overview", p3Res.adminOverview], ["admin.liveSafeStockPlan", p3Res.adminLiveSafeStockPlan],
        ["cron.dispatchTick", p3Res.cronDispatchTick],
        ["cron.dailySettleAndReconcile(cold)", p3Res.cronDailySettleAndReconcile.coldFullScan20k],
        ["cron.dailySettleAndReconcile(warm)", p3Res.cronDailySettleAndReconcile.warmIncrementalPlus50],
      ];
      for (const [name, s] of checks) if (s.exceeds20s) sloBreaches.push(`P3 ${name} exceeds20s=true (medianMs=${s.medianMs}ms)`);
    }
    if (p4Res) {
      for (const w of p4Res.waves) {
        const oversell = Math.max(0, w.distinctOrdersCreated - w.initialReadyStockUnits, w.distinctOrdersCreatedWave1 - w.initialReadyStockUnits);
        if (oversell > 0) sloBreaches.push(`P4 wave ${w.wave} oversell=${oversell} > 0`);
        if (w.rawTxConflict500Count > 0) sloBreaches.push(`P4 wave ${w.wave} rawTxConflict500=${w.rawTxConflict500Count} > 0`);
        if (w.starvationUnder3Retries) sloBreaches.push(`P4 wave ${w.wave} starvationUnder3Retries=true (unsoldStrandedUnitsWave1=${w.unsoldStrandedUnitsWave1})`);
      }
    }

    report.slo = { passed: sloBreaches.length === 0, breachCount: sloBreaches.length, breaches: sloBreaches };
    report.meta = { ...(report.meta as Record<string, unknown>), finishedAtIso: new Date().toISOString(), loadAvgAtEnd: os.loadavg().map((n) => Number(n.toFixed(2))) };
    console.log("\nJSON_REPORT_START\n" + JSON.stringify(report, null, 2) + "\nJSON_REPORT_END");

    if (sloBreaches.length > 0) {
      console.error(`\n[run-prod-stress-p234] HARD SLO BREACH (${sloBreaches.length}):`);
      for (const b of sloBreaches) console.error(`  - ${b}`);
      process.exitCode = 1;
    }
  } finally {
    process.off("SIGINT", onSigInt); process.off("SIGTERM", onSigTerm);
  }
}

main().catch((err) => { console.error("[run-prod-stress-p234] FATAL:", err); process.exitCode = 1; });

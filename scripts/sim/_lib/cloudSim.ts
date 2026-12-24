import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { LEDGER_ACCOUNT_CODES, type LedgerEntryDoc, type WeaverAccountDoc } from "@wxtz/shared";
import { parseCsvText } from "../../../packages/admin/src/sharedDoudianCsvParse.js";

export { parseCsvText };

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");

export const STRIPPED_LIVE_ENV_KEYS = [
  "WXTZ_DOUDIAN_APP_KEY",
  "WXTZ_DOUDIAN_APP_SECRET",
  "WXTZ_DOUDIAN_ACCESS_TOKEN",
  "WXTZ_ARIA_HEALER_URL",
  "WXTZ_ARIA_HEALER_KEY",
  "WXTZ_ALERT_WEBHOOK_URL",
  "WXTZ_ALERT_PHONE",
  "WXTZ_CLOUD_ENV",
  "TCB_ENV_ID",
] as const;

export function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string> = {},
  tag = "sim",
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_LIVE_ENV_KEYS) delete env[key];
  return {
    ...env,
    WXTZ_SIM_ONLY: "1",
    WXTZ_DISABLE_BROWSER_PKILL: "1",
    WXTZ_OVERRIDE_PATH: overrides.WXTZ_OVERRIDE_PATH ?? path.join(os.tmpdir(), `wxtz-${tag}-override-${process.pid}.json`),
    WXTZ_WORKSTATION_TOKEN: overrides.WXTZ_WORKSTATION_TOKEN ?? `${tag}_ephemeral_${crypto.randomBytes(12).toString("hex")}`,
    ...overrides,
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function summarizeSeries(values: readonly number[]) {
  if (values.length === 0) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0]!.toFixed(2)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Number(sorted[sorted.length - 1]!.toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

export async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, () => worker()));
  return results;
}

export function formatCstDateTime(utcMs: number): string {
  const d = new Date(utcMs + 8 * 3600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function parseYuanStringToFen(raw: string): number {
  const n = Number(String(raw ?? "").replace(/[^\d.-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export function parseCsvLine(line: string): string[] {
  const rows = parseCsvText(line);
  return rows[0] ?? [];
}

export function sampleProcessRssKb(pid: number): number {
  try {
    const out = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim();
    const kb = Number.parseInt(out, 10);
    return Number.isFinite(kb) ? kb : -1;
  } catch {
    return -1;
  }
}

export function parseOnlyFilter<T extends string>(
  argv: readonly string[],
  allowed: readonly T[],
  opts?: { uppercase?: boolean; label?: string },
): Set<T> {
  let raw = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a.startsWith("--only=")) raw = a.slice("--only=".length);
    else if (a === "--only" && argv[i + 1]) raw = argv[++i]!;
  }
  if (!raw.trim()) return new Set(allowed);
  const chosen = new Set<T>();
  for (const part of raw.split(",").map((s) => s.trim()).filter(Boolean)) {
    const tok = (opts?.uppercase ? part.toUpperCase() : part.toLowerCase()) as T;
    if (!allowed.includes(tok)) {
      throw new Error(`Invalid --only ${opts?.label ?? "scenario"} "${part}". Allowed: ${allowed.join(",")}`);
    }
    chosen.add(tok);
  }
  return chosen.size > 0 ? chosen : new Set(allowed);
}

export interface HttpJsonResult<T = Record<string, unknown>> {
  status: number;
  ok: boolean;
  json: T;
  rawText: string;
}

export async function fetchJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 90_000,
): Promise<HttpJsonResult<T>> {
  if (timeoutMs > 240_000 && /^https?:\/\//i.test(url)) {
    return new Promise<HttpJsonResult<T>>((resolve, reject) => {
      const target = new URL(url);
      const client = target.protocol === "https:" ? https : http;
      const bodyStr = typeof init.body === "string" ? init.body : undefined;
      const headers: Record<string, string> = {};
      if (init.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k] = String(v);
      }
      if (bodyStr !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
        headers["Content-Length"] = String(Buffer.byteLength(bodyStr, "utf8"));
      }
      const req = client.request(target, { method: init.method ?? "GET", headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          clearTimeout(timer);
          const rawText = Buffer.concat(chunks).toString("utf8");
          let json: unknown = {};
          try { json = rawText ? JSON.parse(rawText) : {}; } catch { json = { rawText }; }
          const status = res.statusCode ?? 0;
          resolve({ status, ok: status >= 200 && status < 300, json: json as T, rawText });
        });
      });
      const timer = setTimeout(() => { req.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`)); }, timeoutMs);
      req.on("error", (err) => { clearTimeout(timer); reject(err); });
      if (bodyStr !== undefined) req.write(bodyStr, "utf8");
      req.end();
    });
  }
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const rawText = await res.text();
  let json: unknown = {};
  try { json = rawText ? JSON.parse(rawText) : {}; } catch { json = { rawText }; }
  return { status: res.status, ok: res.ok, json: json as T, rawText };
}

export async function waitForHealth(url: string, label: string, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "not started";
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return;
      lastErr = `HTTP ${r.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await sleep(150);
  }
  throw new Error(`${label} failed to become healthy at ${url} within ${timeoutMs}ms (${lastErr})`);
}

export async function waitForCondition<T>(
  check: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs: number; pollMs?: number; label: string },
): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  const pollMs = opts.pollMs ?? 250;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await sleep(pollMs);
  }
  throw new Error(`Timed out after ${opts.timeoutMs}ms waiting for: ${opts.label}`);
}

export async function terminateProcess(proc: ChildProcess | null | undefined, label: string): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    proc.once("exit", done);
    proc.once("close", done);
    try { proc.kill("SIGTERM"); } catch { done(); return; }
    const killTimer = setTimeout(() => {
      try { if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL"); } catch {}
    }, 3000);
    const hardTimer = setTimeout(() => {
      console.warn(`[teardown] ${label} did not exit within 6s`);
      done();
    }, 6000);
  });
}

export function createRingLogger(maxLines = 200) {
  const lines: string[] = [];
  const push = (chunk: string | Buffer, prefix = "") => {
    const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
    if (!text) return;
    lines.push(prefix ? `${prefix}${text}` : text);
    if (lines.length > maxLines) lines.shift();
  };
  return { lines, push };
}

export interface PersistedDbSnapshot {
  version?: number;
  updatedAt?: number;
  collections: Record<string, Array<Record<string, unknown>>>;
}

export function readDbSnapshot(dbFilePath: string): PersistedDbSnapshot {
  assert(fs.existsSync(dbFilePath), `Persisted db.json missing at ${dbFilePath}`);
  const parsed = JSON.parse(fs.readFileSync(dbFilePath, "utf8")) as Partial<PersistedDbSnapshot>;
  return { ...parsed, collections: parsed.collections ?? {} };
}

export function verifyPersistedDoubleEntryLedger(dbFilePath: string): {
  ledgerEntryCount: number;
  weaverAccountCount: number;
  checkedUsersCount: number;
  totalDebitFen: number;
  totalCreditFen: number;
  negativeWalletCount: number;
  unbalancedEntryIds: string[];
  accountDrifts: Array<{ userId: string; field: string; snapshot: number; computed: number }>;
} {
  const snap = readDbSnapshot(dbFilePath);
  const entries = (snap.collections.ledgerEntries ?? []) as unknown as LedgerEntryDoc[];
  const accounts = (snap.collections.weaverAccounts ?? []) as unknown as WeaverAccountDoc[];
  const unbalancedEntryIds: string[] = [];
  const computedByUser = new Map<string, { yarn: number; payable: number; deposit: number; prepaidYarn: number }>();
  let totalDebitFen = 0, totalCreditFen = 0;

  for (const e of entries) {
    if ((e.lines ?? []).length < 2) unbalancedEntryIds.push(`${e._id}:lt2_lines`);
    let debitSum = 0, creditSum = 0;
    for (const l of e.lines ?? []) {
      const d = Number(l.debitFen ?? 0), c = Number(l.creditFen ?? 0);
      if (!Number.isSafeInteger(d) || !Number.isSafeInteger(c) || d < 0 || c < 0 || (d > 0) === (c > 0)) {
        unbalancedEntryIds.push(`${e._id}:invalid_line`);
      }
      debitSum += d; creditSum += c;
      if (l.subAccountId) {
        const cur = computedByUser.get(l.subAccountId) ?? { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
        const net = c - d;
        if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) cur.yarn += net;
        else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) cur.payable += net;
        else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) cur.deposit += net;
        else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_PREPAID_RETURN) cur.prepaidYarn += d - c;
        computedByUser.set(l.subAccountId, cur);
      }
    }
    if (debitSum !== creditSum || debitSum <= 0) unbalancedEntryIds.push(`${e._id}:debit=${debitSum},credit=${creditSum}`);
    totalDebitFen += debitSum; totalCreditFen += creditSum;
  }

  const accountByUser = new Map<string, WeaverAccountDoc>(accounts.map((a) => [a.userId, a]));
  const allUsers = new Set([...accountByUser.keys(), ...computedByUser.keys()]);
  const accountDrifts: Array<{ userId: string; field: string; snapshot: number; computed: number }> = [];
  let negativeWalletCount = 0;
  for (const uid of allUsers) {
    const acc = accountByUser.get(uid);
    const comp = computedByUser.get(uid) ?? { yarn: 0, payable: 0, deposit: 0, prepaidYarn: 0 };
    const snapYarn = Number(acc?.yarnPoolBalanceFen ?? 0);
    const snapPayable = Number(acc?.payableBalanceFen ?? 0);
    const snapDeposit = Number(acc?.depositFen ?? 0);
    const snapPrepaidYarn = Number(acc?.prepaidYarnBalanceFen ?? 0);
    if (snapYarn < 0 || snapPayable < 0 || snapDeposit < 0 || snapPrepaidYarn < 0) negativeWalletCount++;
    const checks: Array<[string, number, number]> = [
      ["yarnPoolBalanceFen", snapYarn, comp.yarn],
      ["payableBalanceFen", snapPayable, comp.payable],
      ["depositFen", snapDeposit, comp.deposit],
      ["prepaidYarnBalanceFen", snapPrepaidYarn, comp.prepaidYarn],
    ];
    for (const [field, snapshot, computed] of checks) {
      if (snapshot !== computed) accountDrifts.push({ userId: uid, field, snapshot, computed });
    }
  }
  return {
    ledgerEntryCount: entries.length,
    weaverAccountCount: accounts.length,
    checkedUsersCount: allUsers.size,
    totalDebitFen,
    totalCreditFen,
    negativeWalletCount,
    unbalancedEntryIds,
    accountDrifts,
  };
}

export interface IsolatedServerHandle {
  child: ChildProcess;
  host: string;
  port: number;
  baseUrl: string;
  apiUrl: string;
  dataDir: string;
  dbFile: string;
  logs: string[];
  stop: () => Promise<void>;
}

export async function startIsolatedServer(opts: {
  host?: string;
  port: number;
  dataDir: string;
  runId: string;
  passcode?: string;
  envOverrides?: Record<string, string>;
  extraArgs?: string[];
  healthPath?: string;
  timeoutMs?: number;
}): Promise<IsolatedServerHandle> {
  const host = opts.host ?? "127.0.0.1";
  fs.mkdirSync(opts.dataDir, { recursive: true });
  const ring = createRingLogger(200);
  const child = spawn(
    process.execPath,
    [
      path.join(REPO_ROOT, "scripts/dev-server.ts"),
      "--port", String(opts.port),
      "--host", host,
      "--data-dir", opts.dataDir,
      "--run-id", opts.runId,
      "--reset",
      "--mock-ports",
      ...(opts.extraArgs ?? []),
    ],
    {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildIsolatedEnv(process.env, {
        ...(opts.passcode ? { WXTZ_ADMIN_PASSCODE: opts.passcode } : {}),
        ...(opts.envOverrides ?? {}),
      }, opts.runId),
    },
  );
  child.stdout?.on("data", (buf: Buffer) => ring.push(buf));
  child.stderr?.on("data", (buf: Buffer) => ring.push(buf, "[stderr] "));
  const baseUrl = `http://${host}:${opts.port}`;
  await waitForHealth(`${baseUrl}${opts.healthPath ?? "/health"}`, `cloud dev-server :${opts.port}`, opts.timeoutMs ?? 25_000);
  return {
    child,
    host,
    port: opts.port,
    baseUrl,
    apiUrl: `${baseUrl}/wxtz-api`,
    dataDir: opts.dataDir,
    dbFile: path.join(opts.dataDir, "db.json"),
    logs: ring.lines,
    stop: () => terminateProcess(child, `cloud dev-server :${opts.port}`),
  };
}

export interface ApiCallResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data?: T;
  code?: string;
  message?: string;
  ms: number;
}

export class SimHttpClient {
  readonly baseUrl: string;
  adminToken = "";
  totalCalls = 0;
  readonly latenciesByAction = new Map<string, number[]>();
  readonly errors: Array<{ action: string; code?: string; message: string; status: number }> = [];

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  private record(action: string, ms: number): void {
    this.totalCalls++;
    const list = this.latenciesByAction.get(action);
    if (list) list.push(ms);
    else this.latenciesByAction.set(action, [ms]);
  }

  async call<T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    opts: {
      app?: "mp-weaver" | "mp-buyer";
      openid?: string;
      reviewerToken?: string;
      adminToken?: string;
      nowUtcMs?: number;
      allowError?: boolean;
      timeoutMs?: number;
    } = {},
  ): Promise<ApiCallResult<T>> {
    const t0 = performance.now();
    const useAdmin = !opts.openid && !opts.reviewerToken;
    const tok = opts.adminToken ?? (useAdmin ? this.adminToken : "");
    const body: Record<string, unknown> = {
      action,
      payload,
      ...(opts.app ? { app: opts.app } : {}),
      ...(opts.openid ? { openid: opts.openid } : {}),
      ...(opts.reviewerToken ? { reviewerToken: opts.reviewerToken } : {}),
      ...(tok ? { adminToken: tok } : {}),
      ...(opts.nowUtcMs !== undefined ? { nowUtcMs: opts.nowUtcMs } : {}),
    };
    const r = await fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${this.baseUrl}/wxtz-api`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(tok ? { Authorization: `Bearer ${tok}` } : {}),
        },
        body: JSON.stringify(body),
      },
      opts.timeoutMs ?? 60_000,
    );
    const ms = performance.now() - t0;
    this.record(action, ms);
    const ok = r.ok && r.json.ok === true;
    if (!ok) {
      const msg = r.json.message ?? r.rawText;
      if (!opts.allowError) {
        this.errors.push({ action, code: r.json.code, message: msg, status: r.status });
        throw new Error(`${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${msg}`);
      }
      return { ok: false, status: r.status, code: r.json.code, message: msg, ms };
    }
    return { ok: true, status: r.status, data: r.json.data, ms };
  }

  async loginAdmin(passcode: string, operatorId = "usr_admin_sim"): Promise<string> {
    const res = await this.call<{ token: string }>("admin.login", { passcode, operatorId, persistDevice: false }, { adminToken: "" });
    assert(res.data?.token, "admin.login returned no token");
    this.adminToken = res.data.token;
    return this.adminToken;
  }

  async admin<T = Record<string, unknown>>(action: string, payload: Record<string, unknown> = {}, nowUtcMs?: number): Promise<T> {
    return (await this.call<T>(action, payload, nowUtcMs !== undefined ? { nowUtcMs } : {})).data as T;
  }

  async weaver<T = Record<string, unknown>>(openid: string, action: string, payload: Record<string, unknown> = {}, nowUtcMs?: number): Promise<T> {
    return (await this.call<T>(action, payload, { app: "mp-weaver", openid, ...(nowUtcMs !== undefined ? { nowUtcMs } : {}) })).data as T;
  }

  async buyer<T = Record<string, unknown>>(openid: string, action: string, payload: Record<string, unknown> = {}, nowUtcMs?: number): Promise<T> {
    return (await this.call<T>(action, payload, { app: "mp-buyer", openid, ...(nowUtcMs !== undefined ? { nowUtcMs } : {}) })).data as T;
  }

  async reviewer<T = Record<string, unknown>>(reviewerToken: string, action: string, payload: Record<string, unknown> = {}, nowUtcMs?: number): Promise<T> {
    return (await this.call<T>(action, payload, { app: "mp-weaver", reviewerToken, ...(nowUtcMs !== undefined ? { nowUtcMs } : {}) })).data as T;
  }

  async cron<T = Record<string, unknown>>(action: string): Promise<T> {
    const t0 = performance.now();
    const r = await fetchJson<{ ok: boolean; data?: T; message?: string }>(`${this.baseUrl}/__dev/cron`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action }),
    });
    this.record(`cron:${action}`, performance.now() - t0);
    if (!r.ok || !r.json.ok) throw new Error(`cron ${action} failed: ${r.json.message ?? r.rawText}`);
    return (r.json.data ?? {}) as T;
  }

  async bootstrap(): Promise<{ adminToken: string; nowUtcMs: number }> {
    const r = await fetchJson<{ ok?: boolean; adminToken?: string; nowUtcMs?: number }>(`${this.baseUrl}/__dev/bootstrap`);
    assert(r.ok && typeof r.json.adminToken === "string", `/__dev/bootstrap failed: ${r.rawText}`);
    this.adminToken = r.json.adminToken;
    return { adminToken: r.json.adminToken, nowUtcMs: Number(r.json.nowUtcMs ?? Date.now()) };
  }

  async timeControl(body: { advanceMs?: number; setMs?: number; reset?: boolean }): Promise<number> {
    const r = await fetchJson<{ ok?: boolean; nowUtcMs?: number; nowMs?: number; adminToken?: string; message?: string }>(
      `${this.baseUrl}/__dev/time`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const ts = r.json.nowUtcMs ?? r.json.nowMs;
    if (!r.ok || typeof ts !== "number") throw new Error(`/__dev/time failed: ${r.rawText}`);
    if (r.json.adminToken) this.adminToken = r.json.adminToken;
    return ts;
  }

  async getTime(): Promise<number> {
    const r = await fetchJson<{ ok?: boolean; nowUtcMs?: number; nowMs?: number }>(`${this.baseUrl}/__dev/time`);
    const ts = r.json.nowUtcMs ?? r.json.nowMs;
    assert(r.ok && typeof ts === "number", `/__dev/time GET failed: ${r.rawText}`);
    return ts;
  }

  async resetDev(): Promise<void> {
    const r = await fetchJson<{ ok: boolean }>(`${this.baseUrl}/__dev/reset`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert(r.ok && r.json.ok, `/__dev/reset failed: ${r.rawText}`);
  }

  summarizeLatencies() {
    const all: number[] = [];
    const byAction: Record<string, ReturnType<typeof summarizeSeries>> = {};
    for (const [k, vals] of this.latenciesByAction.entries()) {
      all.push(...vals);
      byAction[k] = summarizeSeries(vals);
    }
    return { overall: summarizeSeries(all), byAction };
  }
}

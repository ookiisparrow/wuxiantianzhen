import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSensitiveText as sharedRedactSensitiveText } from "@wxtz/shared";

export type DoudianOutboundWriteAction =
  | "dispatch_submit"
  | "cancel_pickup"
  | "stock_update"
  | "product_clone";

export interface OutboundRateBudgetConfig {
  maxPer10s: number;
  maxPer60s: number;
  maxHeavyGoodsPer60s: number;
  heavyPathPrefixes?: readonly string[];
}

export const DEFAULT_OUTBOUND_RATE_BUDGET: Readonly<OutboundRateBudgetConfig> = {
  maxPer10s: 6,
  maxPer60s: 25,
  maxHeavyGoodsPer60s: 4,
  heavyPathPrefixes: [
    "/product/tproduct/previewOnline",
    "/product/tproduct/updateStock",
    "/product/tproduct/create",
  ],
};

export interface FlightRecordEntry {
  ts: number;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  bizCode?: string;
  riskKind: "ok" | "captcha" | "auth_expired";
  verifyType?: string;
  gapSincePrevMs: number | null;
  heavyGoods: boolean;
}

export interface RiskIncidentStats {
  reqLast10s: number;
  reqLast60s: number;
  reqLast10m: number;
  heavyGoodsLast60s: number;
  topPaths: Array<{ path: string; count: number }>;
}

export interface RiskIncidentRecord {
  incidentId: string;
  kind: "captcha" | "auth_expired";
  reason: string;
  verifyType?: string;
  triggeredAt: number;
  triggerPhase: string;
  triggerSource?: string;
  triggerPath?: string;
  pageUrl?: string;
  screenshotPath?: string;
  stats: RiskIncidentStats;
  recentRequests: FlightRecordEntry[];
  recentLogs: Array<{ ts: number; level: string; text: string }>;
  configSnapshot: Record<string, unknown>;
  resolvedAt?: number;
  durationMs?: number;
  recoveryMethod?: "auto_probe" | "manual_resume";
}

export interface RiskIncidentSummary {
  incidentId: string;
  kind: "captcha" | "auth_expired";
  reason: string;
  verifyType?: string;
  triggeredAt: number;
  triggerPhase: string;
  triggerSource?: string;
  triggerPath?: string;
  screenshotPath?: string;
  stats: RiskIncidentStats;
  resolvedAt?: number;
  durationMs?: number;
  recoveryMethod?: "auto_probe" | "manual_resume";
}

export interface TransientRiskContext {
  kind: "captcha" | "auth_expired";
  triggerSource?: string;
  triggerPath?: string;
  pageUrl?: string;
  verifyType?: string;
  screenshotPath?: string;
  ts: number;
}

const SENSITIVE_QUERY_KEYS = new Set([
  "__token",
  "mstoken",
  "verifyfp",
  "fp",
  "cookie",
  "token",
  "authorization",
  "passcode",
  "phone",
  "mobile",
  "tel",
  "post_tel",
  "address",
  "receiver",
  "secret",
  "a_bogus",
  "x-bogus",
  "x_bogus",
  "access_token",
  "refresh_token",
  "admintoken",
  "search_receiver",
  "receiver_address",
  "_signature",
  "signature",
  "sessionid",
  "session_id",
  "sid_tt",
  "sid_guard",
  "uid_tt",
  "ttwid",
  "csrftoken",
  "csrf_token",
  "passport_csrf_token",
  "x-secsdk-csrf-token",
]);

const SENSITIVE_CONFIG_KEY_RE =
  /token|secret|password|passcode|cookie|authorization|apikey|api_key|session_?id|sid_tt|signature|csrf/i;

const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{4,})?\b/g;
const MOBILE_RE = /(?<!\d)((?:\+?86[\s-]?)?)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g;
const COOKIE_HEADER_RE =
  /(^|[\s,;])((?:set-)?cookie\s*[:=]\s*)([^;\r\n]+(?:\s*;\s*[^=\s;\r\n]+=[^;\s\r\n]*)*)/gi;
const KV_SECRET_RE =
  /((?:["']?[A-Za-z0-9_-]*(?:__token|token|secret|password|passcode|cookie|authorization|session_?id|sid_tt|sid_guard|uid_tt|ttwid|a_bogus|x-bogus|x_bogus|verifyfp|_?signature|api_?key)["']?)(?:\s*[:=]\s*["']?|%3[dDaA](?:%22|%27)?))((?:(?!(?:%26|%23|%20|%22|%27))[^&\s"',;}{])+)/gi;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidIpv4Octets(a: string, b: string, c: string): boolean {
  const n1 = Number(a);
  const n2 = Number(b);
  const n3 = Number(c);
  return n1 >= 0 && n1 <= 255 && n2 >= 0 && n2 <= 255 && n3 >= 0 && n3 <= 255;
}

function isLoopbackOrUnspecifiedHostname(rawHostname: string): boolean {
  const normalized = rawHostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return false;
  const bare = normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
  if (
    bare === "localhost" ||
    bare.endsWith(".localhost") ||
    bare === "0.0.0.0" ||
    bare === "::1" ||
    bare === "::" ||
    bare === "0:0:0:0:0:0:0:1" ||
    bare === "0:0:0:0:0:0:0:0" ||
    bare === "::ffff:0.0.0.0" ||
    bare === "::ffff:0:0"
  ) {
    return true;
  }
  const v4Loopback = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v4Loopback && isValidIpv4Octets(v4Loopback[1]!, v4Loopback[2]!, v4Loopback[3]!)) {
    return true;
  }
  const v6MappedDotted = /^::ffff:127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
  if (v6MappedDotted && isValidIpv4Octets(v6MappedDotted[1]!, v6MappedDotted[2]!, v6MappedDotted[3]!)) {
    return true;
  }
  if (/^::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}$/.test(bare)) {
    return true;
  }
  return false;
}

export function isLoopbackHttpUrl(url: string): boolean {
  const clean = String(url ?? "").trim();
  if (!clean) return false;
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return isLoopbackOrUnspecifiedHostname(parsed.hostname);
}

export function assertLiveDoudianWriteAllowed(input: {
  cloudEndpointUrl: string;
  sourceCloudEndpointUrl?: string;
  doudianOrigin: string;
  action: DoudianOutboundWriteAction;
  allowOverride?: boolean;
}): void {
  if (input.allowOverride === true) return;
  if (process.env.WXTZ_ALLOW_LOCAL_DB_LIVE_DOUDIAN_WRITE === "1") return;
  const cloudUrl = String(input.cloudEndpointUrl ?? "").trim();
  const sourceUrl = String(input.sourceCloudEndpointUrl ?? "").trim();
  const origin = String(input.doudianOrigin || "https://fxg.jinritemai.com").trim();
  const isLocalSourceOrTarget = isLoopbackHttpUrl(cloudUrl) || (Boolean(sourceUrl) && isLoopbackHttpUrl(sourceUrl));
  if (isLocalSourceOrTarget && !isLoopbackHttpUrl(origin)) {
    throw new Error(
      `LIVE_DOUDIAN_WRITE_BLOCKED_ON_LOCAL_DB: 安全红线拦截（${input.action}）：当前连接本机测试库，严禁向真实抖店发起真实发件/改库存/撤件/建品写操作，请先切回正式库或连接仿真抖店`,
    );
  }
}

export function redactSensitiveText(input: string): string {
  const raw = String(input ?? "");
  if (!raw) return "";
  return sharedRedactSensitiveText(
    raw
      .replace(BEARER_RE, "$1 [REDACTED]")
      .replace(JWT_RE, "[REDACTED_JWT]")
      .replace(COOKIE_HEADER_RE, "$1$2[REDACTED_COOKIE]")
      .replace(KV_SECRET_RE, "$1[REDACTED]")
      .replace(MOBILE_RE, "$1$2****$3"),
  );
}

function isSensitiveQueryKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (SENSITIVE_QUERY_KEYS.has(lower)) return true;
  if (/(?:token|secret|cookie|csrf|signature|session_?id|sid_tt|bogus|verifyfp|authorization)/.test(lower)) {
    return true;
  }
  return /(?:^|_|-)(?:passcode|phone|mobile|tel|address|receiver)(?:$|_|-)/.test(lower);
}

export function sanitizeDoudianUrlPath(rawUrl: string): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed, "https://fxg.jinritemai.com");
    const cleanPathname = parsed.pathname
      .split("/")
      .map((seg) => (seg ? redactSensitiveText(decodeURIComponentSafe(seg)) : seg))
      .join("/");
    const kept: string[] = [];
    for (const [k, v] of parsed.searchParams.entries()) {
      if (isSensitiveQueryKey(k)) continue;
      const cleanVal = redactSensitiveText(v);
      kept.push(`${encodeURIComponent(k)}=${encodeURIComponent(cleanVal)}`);
    }
    return kept.length > 0 ? `${cleanPathname}?${kept.join("&")}` : cleanPathname;
  } catch {
    const [base, query] = trimmed.split("?", 2);
    const cleanBase = redactSensitiveText(decodeURIComponentSafe(base ?? trimmed));
    if (!query) return cleanBase;
    const kept = query
      .split("&")
      .map((pair) => {
        const eq = pair.indexOf("=");
        const k = eq >= 0 ? pair.slice(0, eq) : pair;
        if (isSensitiveQueryKey(decodeURIComponentSafe(k))) return null;
        return redactSensitiveText(decodeURIComponentSafe(pair));
      })
      .filter((p): p is string => Boolean(p));
    return kept.length > 0 ? `${cleanBase}?${kept.join("&")}` : cleanBase;
  }
}

function decodeURIComponentSafe(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isHeavyGoodsDoudianPath(
  rawPath: string,
  prefixes: readonly string[] = DEFAULT_OUTBOUND_RATE_BUDGET.heavyPathPrefixes ?? [],
): boolean {
  const clean = String(rawPath ?? "").trim();
  if (!clean) return false;
  let pathname = clean;
  try {
    pathname = new URL(clean, "https://fxg.jinritemai.com").pathname;
  } catch {
    pathname = clean.split("?", 1)[0] ?? clean;
  }
  return prefixes.some((prefix) => pathname.startsWith(prefix) || pathname.includes(prefix));
}

export class DoudianOutboundLimiter {
  private readonly maxPer10s: number;
  private readonly maxPer60s: number;
  private readonly maxHeavyGoodsPer60s: number;
  private readonly heavyPathPrefixes: readonly string[];
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private timestamps: number[] = [];
  private heavyTimestamps: number[] = [];

  constructor(
    config: Partial<OutboundRateBudgetConfig> = {},
    opts: {
      nowFn?: () => number;
      sleepFn?: (ms: number) => Promise<void>;
    } = {},
  ) {
    this.maxPer10s =
      typeof config.maxPer10s === "number" && Number.isFinite(config.maxPer10s) && config.maxPer10s > 0
        ? Math.floor(config.maxPer10s)
        : DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s;
    this.maxPer60s =
      typeof config.maxPer60s === "number" && Number.isFinite(config.maxPer60s) && config.maxPer60s > 0
        ? Math.floor(config.maxPer60s)
        : DEFAULT_OUTBOUND_RATE_BUDGET.maxPer60s;
    this.maxHeavyGoodsPer60s =
      typeof config.maxHeavyGoodsPer60s === "number" &&
      Number.isFinite(config.maxHeavyGoodsPer60s) &&
      config.maxHeavyGoodsPer60s > 0
        ? Math.floor(config.maxHeavyGoodsPer60s)
        : DEFAULT_OUTBOUND_RATE_BUDGET.maxHeavyGoodsPer60s;
    this.heavyPathPrefixes = config.heavyPathPrefixes ?? DEFAULT_OUTBOUND_RATE_BUDGET.heavyPathPrefixes ?? [];
    this.nowFn = opts.nowFn ?? Date.now;
    this.sleepFn = opts.sleepFn ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  checkDelayMs(rawPath: string, nowMs: number = this.nowFn()): number {
    let delay = 0;

    const in10s = this.timestamps.filter((t) => t > nowMs - 10_000 && t <= nowMs);
    if (in10s.length >= this.maxPer10s) {
      const oldestBlocking = in10s[in10s.length - this.maxPer10s]!;
      delay = Math.max(delay, Math.max(1, oldestBlocking + 10_000 - nowMs));
    }

    const in60s = this.timestamps.filter((t) => t > nowMs - 60_000 && t <= nowMs);
    if (in60s.length >= this.maxPer60s) {
      const oldestBlocking = in60s[in60s.length - this.maxPer60s]!;
      delay = Math.max(delay, Math.max(1, oldestBlocking + 60_000 - nowMs));
    }

    if (isHeavyGoodsDoudianPath(rawPath, this.heavyPathPrefixes)) {
      const heavy60s = this.heavyTimestamps.filter((t) => t > nowMs - 60_000 && t <= nowMs);
      if (heavy60s.length >= this.maxHeavyGoodsPer60s) {
        const oldestBlocking = heavy60s[heavy60s.length - this.maxHeavyGoodsPer60s]!;
        delay = Math.max(delay, Math.max(1, oldestBlocking + 60_000 - nowMs));
      }
    }

    return delay;
  }

  async acquire(
    rawPath: string,
    opts?: { shouldAbort?: () => boolean },
  ): Promise<{ waitedMs: number; aborted: boolean; tokenTs?: number; heavy?: boolean }> {
    let waitedMs = 0;
    const heavy = isHeavyGoodsDoudianPath(rawPath, this.heavyPathPrefixes);

    for (let guard = 0; guard < 2000; guard++) {
      if (opts?.shouldAbort?.()) {
        return { waitedMs, aborted: true };
      }
      const now = this.nowFn();
      const delay = this.checkDelayMs(rawPath, now);
      if (delay <= 0) {
        this.prune(now);
        this.timestamps.push(now);
        if (heavy) {
          this.heavyTimestamps.push(now);
        }
        return { waitedMs, aborted: false, tokenTs: now, heavy };
      }

      const stepMs = opts?.shouldAbort ? Math.min(delay, 250) : delay;
      const beforeSleep = this.nowFn();
      await this.sleepFn(stepMs);
      waitedMs += stepMs;
      if (opts?.shouldAbort?.()) {
        return { waitedMs, aborted: true };
      }
      if (this.nowFn() <= beforeSleep && stepMs > 0) {
        // Defensive guard for non-advancing synthetic clocks
        break;
      }
    }

    const now = this.nowFn();
    this.prune(now);
    this.timestamps.push(now);
    if (heavy) {
      this.heavyTimestamps.push(now);
    }
    return { waitedMs, aborted: false, tokenTs: now, heavy };
  }

  exportState(nowMs: number = this.nowFn()): { timestamps: number[]; heavyTimestamps: number[] } {
    this.prune(nowMs);
    return {
      timestamps: [...this.timestamps],
      heavyTimestamps: [...this.heavyTimestamps],
    };
  }

  reconcileInPageDelta(
    placeholder: { tokenTs?: number; heavy?: boolean } | undefined,
    delta: { timestamps?: readonly number[]; heavyTimestamps?: readonly number[] } | undefined,
    nowMs: number = this.nowFn(),
  ): void {
    const cleanTs = Array.isArray(delta?.timestamps)
      ? delta.timestamps.filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0)
      : [];
    const cleanHeavy = Array.isArray(delta?.heavyTimestamps)
      ? delta.heavyTimestamps.filter((t): t is number => typeof t === "number" && Number.isFinite(t) && t > 0)
      : [];
    if (cleanTs.length === 0 && cleanHeavy.length === 0) return;

    if (placeholder?.tokenTs !== undefined) {
      const idx = this.timestamps.indexOf(placeholder.tokenTs);
      if (idx >= 0) this.timestamps.splice(idx, 1);
      if (placeholder.heavy) {
        const hIdx = this.heavyTimestamps.indexOf(placeholder.tokenTs);
        if (hIdx >= 0) this.heavyTimestamps.splice(hIdx, 1);
      }
    }
    for (const t of cleanTs) this.timestamps.push(t);
    for (const t of cleanHeavy) this.heavyTimestamps.push(t);
    this.timestamps.sort((a, b) => a - b);
    this.heavyTimestamps.sort((a, b) => a - b);
    this.prune(nowMs);
  }

  getWindowCounts(nowMs: number = this.nowFn()): {
    reqLast10s: number;
    reqLast60s: number;
    heavyGoodsLast60s: number;
  } {
    const reqLast10s = this.timestamps.filter((t) => t > nowMs - 10_000 && t <= nowMs).length;
    const reqLast60s = this.timestamps.filter((t) => t > nowMs - 60_000 && t <= nowMs).length;
    const heavyGoodsLast60s = this.heavyTimestamps.filter((t) => t > nowMs - 60_000 && t <= nowMs).length;
    return { reqLast10s, reqLast60s, heavyGoodsLast60s };
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - 60_000;
    if (this.timestamps.length > 0) {
      this.timestamps = this.timestamps.filter((t) => t > cutoff);
    }
    if (this.heavyTimestamps.length > 0) {
      this.heavyTimestamps = this.heavyTimestamps.filter((t) => t > cutoff);
    }
  }
}

function formatCstDateFolder(tsMs: number): string {
  return new Date(tsMs + 8 * 3600_000).toISOString().slice(0, 10);
}

function sanitizeConfigSnapshot(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (SENSITIVE_CONFIG_KEY_RE.test(k)) continue;
    if (typeof v === "string") {
      out[k] = redactSensitiveText(v);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) => (typeof item === "string" ? redactSensitiveText(item) : item));
    } else if (isPlainRecord(v)) {
      out[k] = sanitizeConfigSnapshot(v);
    }
  }
  return out;
}

function toIncidentSummary(rec: RiskIncidentRecord): RiskIncidentSummary {
  return {
    incidentId: rec.incidentId,
    kind: rec.kind,
    reason: rec.reason,
    ...(rec.verifyType ? { verifyType: rec.verifyType } : {}),
    triggeredAt: rec.triggeredAt,
    triggerPhase: rec.triggerPhase,
    ...(rec.triggerSource ? { triggerSource: rec.triggerSource } : {}),
    ...(rec.triggerPath ? { triggerPath: rec.triggerPath } : {}),
    ...(rec.screenshotPath ? { screenshotPath: rec.screenshotPath } : {}),
    stats: rec.stats,
    ...(rec.resolvedAt !== undefined ? { resolvedAt: rec.resolvedAt } : {}),
    ...(rec.durationMs !== undefined ? { durationMs: rec.durationMs } : {}),
    ...(rec.recoveryMethod ? { recoveryMethod: rec.recoveryMethod } : {}),
  };
}

function writeFileAtomic0600(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export class RiskForensicsStore {
  private readonly incidentsDir: string | null;
  private readonly maxEntries: number;
  private readonly maxFiles: number;
  private readonly nowFn: () => number;
  private flightBuffer: FlightRecordEntry[] = [];
  private history10m: Array<{ ts: number; path: string; heavyGoods: boolean }> = [];
  private flightDedupeKeys = new Set<string>();
  private recentIncidents: RiskIncidentRecord[] = [];
  private lastRiskContext?: TransientRiskContext;

  constructor(opts: {
    incidentsDir: string | null;
    maxEntries?: number;
    maxFiles?: number;
    nowFn?: () => number;
  }) {
    this.incidentsDir = opts.incidentsDir && opts.incidentsDir.trim() ? opts.incidentsDir.trim() : null;
    this.maxEntries =
      typeof opts.maxEntries === "number" && Number.isFinite(opts.maxEntries) && opts.maxEntries > 0
        ? Math.floor(opts.maxEntries)
        : 60;
    this.maxFiles =
      typeof opts.maxFiles === "number" && Number.isFinite(opts.maxFiles) && opts.maxFiles > 0
        ? Math.floor(opts.maxFiles)
        : 200;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  getIncidentsDir(): string | null {
    return this.incidentsDir;
  }

  recordLastRiskContext(ctx: Omit<TransientRiskContext, "ts"> & { ts?: number }): void {
    const cleanPath = ctx.triggerPath ? sanitizeDoudianUrlPath(ctx.triggerPath) : undefined;
    const cleanPage = ctx.pageUrl ? sanitizeDoudianUrlPath(ctx.pageUrl) : undefined;
    this.lastRiskContext = {
      kind: ctx.kind,
      ...(ctx.triggerSource ? { triggerSource: ctx.triggerSource } : {}),
      ...(cleanPath ? { triggerPath: cleanPath } : {}),
      ...(cleanPage ? { pageUrl: cleanPage } : {}),
      ...(ctx.verifyType ? { verifyType: ctx.verifyType } : {}),
      ...(ctx.screenshotPath ? { screenshotPath: ctx.screenshotPath } : {}),
      ts: typeof ctx.ts === "number" && Number.isFinite(ctx.ts) ? Math.floor(ctx.ts) : this.nowFn(),
    };
  }

  consumeRecentRiskContext(maxAgeMs = 30_000): TransientRiskContext | undefined {
    const ctx = this.lastRiskContext;
    if (!ctx) return undefined;
    this.lastRiskContext = undefined;
    const now = this.nowFn();
    if (Math.abs(now - ctx.ts) > maxAgeMs) return undefined;
    return ctx;
  }

  recordFlight(
    entry: Omit<FlightRecordEntry, "gapSincePrevMs" | "heavyGoods"> & { rawUrl?: string },
  ): FlightRecordEntry {
    const ts =
      typeof entry.ts === "number" && Number.isFinite(entry.ts) && entry.ts > 0
        ? Math.floor(entry.ts)
        : this.nowFn();
    const sanitizedPath = sanitizeDoudianUrlPath(entry.rawUrl ?? entry.path);
    const prev = this.flightBuffer.length > 0 ? this.flightBuffer[this.flightBuffer.length - 1] : undefined;
    const gapSincePrevMs = prev ? Math.max(0, ts - prev.ts) : null;
    const heavyGoods = isHeavyGoodsDoudianPath(sanitizedPath);
    const status = typeof entry.status === "number" && Number.isFinite(entry.status) ? Math.floor(entry.status) : 0;
    const durationMs =
      typeof entry.durationMs === "number" && Number.isFinite(entry.durationMs) && entry.durationMs >= 0
        ? Math.floor(entry.durationMs)
        : 0;
    const cleanMethod = String(entry.method || "GET").trim().toUpperCase().slice(0, 16) || "GET";
    const riskKind: FlightRecordEntry["riskKind"] =
      entry.riskKind === "captcha" || entry.riskKind === "auth_expired" ? entry.riskKind : "ok";

    const full: FlightRecordEntry = {
      ts,
      method: cleanMethod,
      path: sanitizedPath,
      status,
      durationMs,
      ...(entry.bizCode ? { bizCode: redactSensitiveText(String(entry.bizCode)).slice(0, 64) } : {}),
      riskKind,
      ...(entry.verifyType ? { verifyType: redactSensitiveText(String(entry.verifyType)).slice(0, 64) } : {}),
      gapSincePrevMs,
      heavyGoods,
    };

    const dedupeKey = `${full.ts}|${full.path}|${full.status}`;
    this.flightBuffer.push(full);
    this.flightDedupeKeys.add(dedupeKey);
    if (this.flightBuffer.length > this.maxEntries) {
      this.flightBuffer.splice(0, this.flightBuffer.length - this.maxEntries);
      this.rebuildDedupeSet();
    }

    this.history10m.push({ ts: full.ts, path: full.path, heavyGoods: full.heavyGoods });
    this.pruneHistory10m(Math.max(ts, this.nowFn()));
    return full;
  }

  ingestFlightBatch(entries: ReadonlyArray<Record<string, unknown>>): void {
    if (!Array.isArray(entries) || entries.length === 0) return;
    const parsed: Array<Omit<FlightRecordEntry, "gapSincePrevMs" | "heavyGoods">> = [];
    const batchSeen = new Set<string>();

    for (const raw of entries) {
      if (!isPlainRecord(raw)) continue;
      const ts = typeof raw.ts === "number" && Number.isFinite(raw.ts) && raw.ts > 0 ? Math.floor(raw.ts) : 0;
      const rawPath = typeof raw.path === "string" ? raw.path : typeof raw.url === "string" ? raw.url : "";
      const cleanPath = sanitizeDoudianUrlPath(rawPath);
      if (!ts || !cleanPath) continue;
      const status = typeof raw.status === "number" && Number.isFinite(raw.status) ? Math.floor(raw.status) : 0;
      const key = `${ts}|${cleanPath}|${status}`;
      if (this.flightDedupeKeys.has(key) || batchSeen.has(key)) continue;
      batchSeen.add(key);

      const durationMs =
        typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
          ? Math.floor(raw.durationMs)
          : 0;
      const method = typeof raw.method === "string" && raw.method.trim() ? raw.method.trim().toUpperCase() : "GET";
      const riskKind: FlightRecordEntry["riskKind"] =
        raw.riskKind === "captcha" || raw.riskKind === "auth_expired" ? raw.riskKind : "ok";
      const bizCode =
        raw.bizCode !== undefined && raw.bizCode !== null && String(raw.bizCode).trim()
          ? String(raw.bizCode).trim()
          : undefined;
      const verifyType =
        typeof raw.verifyType === "string" && raw.verifyType.trim() ? raw.verifyType.trim() : undefined;

      parsed.push({
        ts,
        method,
        path: cleanPath,
        status,
        durationMs,
        ...(bizCode ? { bizCode } : {}),
        riskKind,
        ...(verifyType ? { verifyType } : {}),
      });
    }

    parsed.sort((a, b) => a.ts - b.ts);
    for (const item of parsed) {
      this.recordFlight(item);
    }
  }

  getFlightBuffer(): FlightRecordEntry[] {
    return this.flightBuffer.map((e) => ({ ...e }));
  }

  recordIncident(input: {
    kind: "captcha" | "auth_expired";
    reason: string;
    verifyType?: string;
    triggerPhase: string;
    triggerSource?: string;
    triggerPath?: string;
    pageUrl?: string;
    screenshotPath?: string;
    recentLogs: Array<{ ts: number; level: string; text: string }>;
    config: Record<string, unknown>;
  }): RiskIncidentRecord {
    const triggeredAt = this.nowFn();
    const incidentId = `inc_${triggeredAt}_${crypto.randomBytes(3).toString("hex")}`;
    const stats = this.computeStats(triggeredAt);
    const cleanTriggerPath = input.triggerPath ? sanitizeDoudianUrlPath(input.triggerPath) : undefined;
    const cleanPageUrl = input.pageUrl ? sanitizeDoudianUrlPath(input.pageUrl) : undefined;

    const record: RiskIncidentRecord = {
      incidentId,
      kind: input.kind,
      reason: redactSensitiveText(input.reason || "未知风控或登录异常").slice(0, 500),
      ...(input.verifyType ? { verifyType: redactSensitiveText(input.verifyType).slice(0, 80) } : {}),
      triggeredAt,
      triggerPhase: String(input.triggerPhase || "idle"),
      ...(input.triggerSource ? { triggerSource: redactSensitiveText(input.triggerSource).slice(0, 80) } : {}),
      ...(cleanTriggerPath ? { triggerPath: cleanTriggerPath } : {}),
      ...(cleanPageUrl ? { pageUrl: cleanPageUrl } : {}),
      ...(input.screenshotPath ? { screenshotPath: input.screenshotPath } : {}),
      stats,
      recentRequests: this.flightBuffer.slice(-this.maxEntries).map((r) => ({ ...r })),
      recentLogs: (input.recentLogs ?? []).slice(0, 30).map((l) => ({
        ts: typeof l.ts === "number" && Number.isFinite(l.ts) ? l.ts : triggeredAt,
        level: String(l.level || "info"),
        text: redactSensitiveText(String(l.text ?? "")).slice(0, 500),
      })),
      configSnapshot: sanitizeConfigSnapshot(input.config ?? {}),
    };

    this.recentIncidents.unshift(record);
    if (this.recentIncidents.length > 30) {
      this.recentIncidents.length = 30;
    }

    if (this.incidentsDir) {
      try {
        const dayDir = path.join(this.incidentsDir, formatCstDateFolder(triggeredAt));
        const jsonPath = path.join(dayDir, `${incidentId}.json`);
        writeFileAtomic0600(jsonPath, JSON.stringify(record, null, 2));

        const indexPath = path.join(this.incidentsDir, "index.jsonl");
        fs.mkdirSync(this.incidentsDir, { recursive: true });
        fs.appendFileSync(indexPath, `${JSON.stringify(toIncidentSummary(record))}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
        this.pruneDiskFiles();
      } catch {
        // Forensics persistence failure must never crash risk circuit-breaking
      }
    }

    return record;
  }

  markIncidentResolved(
    incidentId: string,
    recoveryMethod: "auto_probe" | "manual_resume",
  ): RiskIncidentRecord | null {
    const cleanId = String(incidentId ?? "").trim();
    if (!cleanId) return null;

    let rec = this.recentIncidents.find((r) => r.incidentId === cleanId) ?? null;
    if (!rec && this.incidentsDir) {
      rec = this.loadIncidentFromDiskById(cleanId);
      if (rec) {
        this.recentIncidents.unshift(rec);
        if (this.recentIncidents.length > 30) this.recentIncidents.length = 30;
      }
    }
    if (!rec) return null;

    const resolvedAt = this.nowFn();
    rec.resolvedAt = resolvedAt;
    rec.durationMs = Math.max(0, resolvedAt - rec.triggeredAt);
    rec.recoveryMethod = recoveryMethod;

    if (this.incidentsDir) {
      try {
        const dayDir = path.join(this.incidentsDir, formatCstDateFolder(rec.triggeredAt));
        const jsonPath = path.join(dayDir, `${rec.incidentId}.json`);
        writeFileAtomic0600(jsonPath, JSON.stringify(rec, null, 2));
        this.updateIndexJsonlLine(rec);
      } catch {
        // Never block risk recovery on disk errors
      }
    }

    return { ...rec };
  }

  listRecentIncidents(limit = 20): RiskIncidentRecord[] {
    const clamped =
      typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 20;
    const byId = new Map<string, RiskIncidentRecord>();

    if (this.incidentsDir && fs.existsSync(this.incidentsDir)) {
      const diskRecords = this.readDiskIncidents(clamped * 2);
      for (const rec of diskRecords) {
        byId.set(rec.incidentId, rec);
      }
    }

    for (const mem of this.recentIncidents) {
      byId.set(mem.incidentId, mem);
    }

    return [...byId.values()]
      .sort((a, b) => b.triggeredAt - a.triggeredAt)
      .slice(0, clamped)
      .map((rec) => this.ensureRedactedRecord(rec));
  }

  private rebuildDedupeSet(): void {
    this.flightDedupeKeys.clear();
    for (const e of this.flightBuffer) {
      this.flightDedupeKeys.add(`${e.ts}|${e.path}|${e.status}`);
    }
  }

  private pruneHistory10m(nowMs: number): void {
    const cutoff = nowMs - 10 * 60_000;
    if (this.history10m.length > 0) {
      this.history10m = this.history10m.filter((h) => h.ts > cutoff);
    }
    if (this.history10m.length > 1000) {
      this.history10m.splice(0, this.history10m.length - 1000);
    }
  }

  private computeStats(nowMs: number): RiskIncidentStats {
    this.pruneHistory10m(nowMs);
    let reqLast10s = 0;
    let reqLast60s = 0;
    let reqLast10m = 0;
    let heavyGoodsLast60s = 0;
    const pathCounts = new Map<string, number>();

    for (const h of this.history10m) {
      const age = nowMs - h.ts;
      if (age < 0 || age > 10 * 60_000) continue;
      reqLast10m++;
      if (age <= 60_000) {
        reqLast60s++;
        if (h.heavyGoods) heavyGoodsLast60s++;
      }
      if (age <= 10_000) {
        reqLast10s++;
      }
      const basePath = h.path.split("?", 1)[0] || h.path;
      pathCounts.set(basePath, (pathCounts.get(basePath) ?? 0) + 1);
    }

    const topPaths = [...pathCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([p, count]) => ({ path: p, count }));

    return {
      reqLast10s,
      reqLast60s,
      reqLast10m,
      heavyGoodsLast60s,
      topPaths,
    };
  }

  private ensureRedactedRecord(rec: RiskIncidentRecord): RiskIncidentRecord {
    const rawReqs = Array.isArray(rec.recentRequests) ? rec.recentRequests : [];
    const rawLogs = Array.isArray(rec.recentLogs) ? rec.recentLogs : [];
    const rawCfg = isPlainRecord(rec.configSnapshot) ? rec.configSnapshot : {};
    return {
      ...rec,
      reason: redactSensitiveText(typeof rec.reason === "string" ? rec.reason : ""),
      ...(rec.triggerPath ? { triggerPath: sanitizeDoudianUrlPath(String(rec.triggerPath)) } : {}),
      ...(rec.pageUrl ? { pageUrl: sanitizeDoudianUrlPath(String(rec.pageUrl)) } : {}),
      recentRequests: rawReqs
        .filter((r): r is FlightRecordEntry => isPlainRecord(r))
        .map((r) => ({
          ...r,
          path: sanitizeDoudianUrlPath(typeof r.path === "string" ? r.path : ""),
        })),
      recentLogs: rawLogs
        .filter((l): l is { ts: number; level: string; text: string } => isPlainRecord(l))
        .map((l) => ({
          ts: typeof l.ts === "number" && Number.isFinite(l.ts) ? l.ts : rec.triggeredAt,
          level: typeof l.level === "string" ? l.level : "info",
          text: redactSensitiveText(typeof l.text === "string" ? l.text : ""),
        })),
      configSnapshot: sanitizeConfigSnapshot(rawCfg),
    };
  }

  private parsePersistedIncidentRecord(raw: unknown): RiskIncidentRecord | null {
    if (!isPlainRecord(raw)) return null;
    if (typeof raw.incidentId !== "string" || !raw.incidentId.trim()) return null;
    if (raw.kind !== "captcha" && raw.kind !== "auth_expired") return null;
    if (typeof raw.triggeredAt !== "number" || !Number.isFinite(raw.triggeredAt) || raw.triggeredAt <= 0) return null;
    if (raw.recentRequests !== undefined && !Array.isArray(raw.recentRequests)) return null;
    if (raw.recentLogs !== undefined && !Array.isArray(raw.recentLogs)) return null;
    if (raw.configSnapshot !== undefined && !isPlainRecord(raw.configSnapshot)) return null;

    const rawStats = isPlainRecord(raw.stats) ? raw.stats : {};
    const topPathsRaw = Array.isArray(rawStats.topPaths) ? rawStats.topPaths : [];
    const stats: RiskIncidentStats = {
      reqLast10s: typeof rawStats.reqLast10s === "number" && Number.isFinite(rawStats.reqLast10s) ? rawStats.reqLast10s : 0,
      reqLast60s: typeof rawStats.reqLast60s === "number" && Number.isFinite(rawStats.reqLast60s) ? rawStats.reqLast60s : 0,
      reqLast10m: typeof rawStats.reqLast10m === "number" && Number.isFinite(rawStats.reqLast10m) ? rawStats.reqLast10m : 0,
      heavyGoodsLast60s:
        typeof rawStats.heavyGoodsLast60s === "number" && Number.isFinite(rawStats.heavyGoodsLast60s)
          ? rawStats.heavyGoodsLast60s
          : 0,
      topPaths: topPathsRaw
        .filter((tp): tp is { path: string; count: number } => isPlainRecord(tp) && typeof tp.path === "string" && typeof tp.count === "number")
        .map((tp) => ({ path: sanitizeDoudianUrlPath(tp.path), count: tp.count })),
    };

    const recentRequests: FlightRecordEntry[] = Array.isArray(raw.recentRequests)
      ? raw.recentRequests
          .filter((item): item is Record<string, unknown> => isPlainRecord(item))
          .map((item) => ({
            ts: typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : raw.triggeredAt as number,
            method: typeof item.method === "string" ? item.method : "GET",
            path: sanitizeDoudianUrlPath(typeof item.path === "string" ? item.path : ""),
            status: typeof item.status === "number" && Number.isFinite(item.status) ? item.status : 0,
            durationMs: typeof item.durationMs === "number" && Number.isFinite(item.durationMs) ? item.durationMs : 0,
            ...(typeof item.bizCode === "string" && item.bizCode ? { bizCode: redactSensitiveText(item.bizCode) } : {}),
            riskKind: item.riskKind === "captcha" || item.riskKind === "auth_expired" ? item.riskKind : "ok",
            ...(typeof item.verifyType === "string" && item.verifyType ? { verifyType: redactSensitiveText(item.verifyType) } : {}),
            gapSincePrevMs:
              typeof item.gapSincePrevMs === "number" && Number.isFinite(item.gapSincePrevMs) ? item.gapSincePrevMs : null,
            heavyGoods: item.heavyGoods === true,
          }))
      : [];

    const recentLogs = Array.isArray(raw.recentLogs)
      ? raw.recentLogs
          .filter((item): item is Record<string, unknown> => isPlainRecord(item))
          .map((item) => ({
            ts: typeof item.ts === "number" && Number.isFinite(item.ts) ? item.ts : raw.triggeredAt as number,
            level: typeof item.level === "string" ? item.level : "info",
            text: redactSensitiveText(typeof item.text === "string" ? item.text : ""),
          }))
      : [];

    return {
      incidentId: raw.incidentId.trim(),
      kind: raw.kind,
      reason: redactSensitiveText(typeof raw.reason === "string" ? raw.reason : ""),
      ...(typeof raw.verifyType === "string" && raw.verifyType ? { verifyType: redactSensitiveText(raw.verifyType) } : {}),
      triggeredAt: raw.triggeredAt,
      triggerPhase: typeof raw.triggerPhase === "string" && raw.triggerPhase ? raw.triggerPhase : "idle",
      ...(typeof raw.triggerSource === "string" && raw.triggerSource ? { triggerSource: redactSensitiveText(raw.triggerSource) } : {}),
      ...(typeof raw.triggerPath === "string" && raw.triggerPath ? { triggerPath: sanitizeDoudianUrlPath(raw.triggerPath) } : {}),
      ...(typeof raw.pageUrl === "string" && raw.pageUrl ? { pageUrl: sanitizeDoudianUrlPath(raw.pageUrl) } : {}),
      ...(typeof raw.screenshotPath === "string" && raw.screenshotPath ? { screenshotPath: raw.screenshotPath } : {}),
      stats,
      recentRequests,
      recentLogs,
      configSnapshot: sanitizeConfigSnapshot(isPlainRecord(raw.configSnapshot) ? raw.configSnapshot : {}),
      ...(typeof raw.resolvedAt === "number" && Number.isFinite(raw.resolvedAt) ? { resolvedAt: raw.resolvedAt } : {}),
      ...(typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? { durationMs: raw.durationMs } : {}),
      ...(raw.recoveryMethod === "auto_probe" || raw.recoveryMethod === "manual_resume"
        ? { recoveryMethod: raw.recoveryMethod }
        : {}),
    };
  }

  private loadIncidentFromDiskById(incidentId: string): RiskIncidentRecord | null {
    if (!this.incidentsDir || !fs.existsSync(this.incidentsDir)) return null;
    try {
      const entries = fs.readdirSync(this.incidentsDir, { withFileTypes: true });
      const dateDirs = entries
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const dirName of dateDirs) {
        const candidate = path.join(this.incidentsDir, dirName, `${incidentId}.json`);
        if (fs.existsSync(candidate)) {
          const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as unknown;
          const normalized = this.parsePersistedIncidentRecord(parsed);
          if (normalized) return normalized;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  private readDiskIncidents(maxToRead: number): RiskIncidentRecord[] {
    if (!this.incidentsDir || !fs.existsSync(this.incidentsDir)) return [];
    const results: RiskIncidentRecord[] = [];
    try {
      const entries = fs.readdirSync(this.incidentsDir, { withFileTypes: true });
      const dateDirs = entries
        .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
        .map((e) => e.name)
        .sort()
        .reverse();

      for (const dirName of dateDirs) {
        const dirPath = path.join(this.incidentsDir, dirName);
        const files = fs
          .readdirSync(dirPath)
          .filter((f) => f.endsWith(".json"))
          .sort()
          .reverse();
        for (const f of files) {
          try {
            const parsed = JSON.parse(fs.readFileSync(path.join(dirPath, f), "utf8")) as unknown;
            const normalized = this.parsePersistedIncidentRecord(parsed);
            if (normalized) {
              results.push(normalized);
            }
          } catch {
            // ignore corrupted incident file
          }
          if (results.length >= maxToRead) return results;
        }
      }
    } catch {
      return results;
    }
    return results;
  }

  private updateIndexJsonlLine(rec: RiskIncidentRecord): void {
    if (!this.incidentsDir) return;
    const indexPath = path.join(this.incidentsDir, "index.jsonl");
    if (!fs.existsSync(indexPath)) return;
    try {
      const lines = fs
        .readFileSync(indexPath, "utf8")
        .split("\n")
        .filter((line) => line.trim().length > 0);
      let replaced = false;
      const summaryLine = JSON.stringify(toIncidentSummary(rec));
      const updated = lines.map((line) => {
        try {
          const parsed = JSON.parse(line) as unknown;
          if (isPlainRecord(parsed) && parsed.incidentId === rec.incidentId) {
            replaced = true;
            return summaryLine;
          }
        } catch {}
        return line;
      });
      if (!replaced) updated.push(summaryLine);
      const trimmed = updated.length > this.maxFiles ? updated.slice(-this.maxFiles) : updated;
      writeFileAtomic0600(indexPath, `${trimmed.join("\n")}\n`);
    } catch {
      // ignore index rewrite failure
    }
  }

  private pruneDiskFiles(): void {
    if (!this.incidentsDir || !fs.existsSync(this.incidentsDir)) return;
    try {
      const allFiles: Array<{ filePath: string; mtimeMs: number }> = [];
      const entries = fs.readdirSync(this.incidentsDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name)) continue;
        const dirPath = path.join(this.incidentsDir, entry.name);
        for (const name of fs.readdirSync(dirPath)) {
          if (!name.endsWith(".json") && !name.endsWith(".png")) continue;
          const filePath = path.join(dirPath, name);
          try {
            const st = fs.statSync(filePath);
            allFiles.push({ filePath, mtimeMs: st.mtimeMs });
          } catch {}
        }
      }
      if (allFiles.length > this.maxFiles) {
        allFiles.sort((a, b) => a.mtimeMs - b.mtimeMs || a.filePath.localeCompare(b.filePath));
        const toDelete = allFiles.length - this.maxFiles;
        for (let i = 0; i < toDelete; i++) {
          try {
            fs.rmSync(allFiles[i]!.filePath, { force: true });
          } catch {}
        }
      }
      const indexPath = path.join(this.incidentsDir, "index.jsonl");
      if (fs.existsSync(indexPath)) {
        const lines = fs
          .readFileSync(indexPath, "utf8")
          .split("\n")
          .filter((line) => line.trim().length > 0);
        if (lines.length > this.maxFiles) {
          const kept = lines.slice(-this.maxFiles);
          writeFileAtomic0600(indexPath, `${kept.join("\n")}\n`);
        }
      }
    } catch {
      // ignore pruning error
    }
  }
}

#!/usr/bin/env node
/**
 * Hyper-Simulation Suite D (D1–D8): Production Stress & Edge-Case Torture Harness.
 *
 * Drives the REAL `packages/workstation/src/server.ts` (:3889) + REAL `ego lite` Chromium
 * (`spaceName = "wxtz-hyper-sim-d"`) + REAL isolated `scripts/dev-server.ts` (:3899)
 * + Local Doudian Digital Twin (`scripts/sim/doudianDigitalTwin.ts` on :3895)
 * + REAL loopback HTTP Chaos Proxy.
 *
 * Strict isolation guarantees:
 * - NEVER touches ports 3880/3881, `.local-dev/`, or `ego lite` space `"wxtz-doudian-workstation"`.
 * - Dedicated `ego lite` space `"wxtz-hyper-sim-d"` is ALWAYS closed in `finally` via `task.finish({ keep: [] })`.
 * - Supports optional `--only=d1,d2,...` CLI filter (default: all d1..d8).
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  LEDGER_ACCOUNT_CODES,
  type DispatchWaveResult,
  type DoudianListingResult,
  type LedgerEntryDoc,
  type OrdersPullResult,
  type ParcelsReconcileResult,
  type StockSyncResult,
  type WeaverAccountDoc,
  type WeaverAddressSyncResult,
} from "@wxtz/shared";
import { loadEffectiveLocators } from "../../packages/workstation/src/ariaHealer.ts";
import { WorkstationAutopilotEngine } from "../../packages/workstation/src/autopilotEngine.ts";
import { SalesChannelAdapter } from "../../packages/workstation/src/channelRouter.ts";
import { DoudianEgoCdpDriver } from "../../packages/workstation/src/drivers/egoCdpDriver.ts";
import {
  createEgoCliTransport,
  resolveAllowedDoudianOrigin,
  type EgoBrowserTransport,
} from "../../packages/workstation/src/egoDriver.ts";
import {
  startDoudianDigitalTwin,
  type CarrierQuoteConfig,
  type DigitalTwinChaosConfig,
  type DigitalTwinHandle,
  type ExportGateChaosConfig,
  type Snapshot2AmbushConfig,
  type TwinAddress,
  type TwinAftersale,
  type TwinAuditEntry,
  type TwinOrder,
  type TwinParcel,
  type TwinProduct,
  type TwinShippingBill,
  type TwinStockUpdateRecord,
  type TwinSubmittedOnlinePost,
} from "./doudianDigitalTwin.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

const TWIN_HOST = "127.0.0.1";
const TWIN_PORT = Number(process.env.WXTZ_HYPER_D_TWIN_PORT || 3905);
const CLOUD_HOST = "127.0.0.1";
const CLOUD_PORT = Number(process.env.WXTZ_HYPER_D_CLOUD_PORT || 3909);
const WORKSTATION_HOST = "127.0.0.1";
const WORKSTATION_PORT = Number(process.env.WXTZ_HYPER_D_WS_PORT || 3901);
const EGO_SPACE_NAME = "wxtz-hyper-sim-d";
const EGO_SESSION_ID = "wxtz-hyper-sim-d";
const ADMIN_PASSCODE = "wxtz-hyper-sim-d-passcode-2026";
const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

const STRIPPED_LIVE_ENV_KEYS = [
  "WXTZ_DOUDIAN_APP_KEY",
  "WXTZ_DOUDIAN_APP_SECRET",
  "WXTZ_DOUDIAN_ACCESS_TOKEN",
  "WXTZ_ARIA_HEALER_URL",
  "WXTZ_ARIA_HEALER_KEY",
  "WXTZ_CLOUD_ENV",
  "TCB_ENV_ID",
] as const;

function buildIsolatedEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of STRIPPED_LIVE_ENV_KEYS) {
    delete env[key];
  }
  return {
    ...env,
    WXTZ_SIM_ONLY: "1",
    WXTZ_DISABLE_BROWSER_PKILL: "1",
    WXTZ_OVERRIDE_PATH:
      overrides.WXTZ_OVERRIDE_PATH ?? path.join(os.tmpdir(), `wxtz-hyper-d-override-${process.pid}.json`),
    WXTZ_WORKSTATION_TOKEN:
      overrides.WXTZ_WORKSTATION_TOKEN ?? `hyper_d_ephemeral_${crypto.randomBytes(12).toString("hex")}`,
    ...overrides,
  };
}

const ALL_SCENARIO_IDS = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"] as const;
type ScenarioId = (typeof ALL_SCENARIO_IDS)[number];

interface ScenarioResult {
  id: ScenarioId;
  name: string;
  ok: boolean;
  ms: number;
  metrics: Record<string, unknown>;
  error?: string;
}

interface ChaosState {
  submittedOnlinePosts: TwinSubmittedOnlinePost[];
  cancelledTrackingNos: string[];
  stockUpdates: TwinStockUpdateRecord[];
  auditLog: TwinAuditEntry[];
  wsClientsCount: number;
  csrfToken: string;
  captchaTriggeredCount: number;
  pageGotoCount: number;
  chaosConfig: DigitalTwinChaosConfig;
}

interface ChaosConfigPatch {
  captchaOnPath?: string | null;
  captchaSolved?: boolean;
  captchaBodyOnly?: boolean;
  authExpired?: boolean;
  authFailureMode?: "code_10008" | "redirect_302" | "html_200" | "http_401";
  csrfRotateOnce?: boolean;
  snapshot2Ambush?: Snapshot2AmbushConfig | null;
  stockBehavior?: "ok" | "async_30001" | "rate_limit_400012";
  exportGate?: ExportGateChaosConfig | null;
  dirtyExportFixtures?: boolean;
  parcelDelayBeforeVisible?: number;
  autoCombine?: boolean;
  addAddressBlock?: boolean;
  carrierQuotes?: Record<string, CarrierQuoteConfig> | null;
  carrierPromiseNotices?: string[];
  bookingFailOrderIds?: string[];
  duplicateAddressWeaverNo?: string | null;
  extraDummyAddressCount?: number;
  partialSubmitFailOrderIds?: string[];
  carrierMatchNoticeByOrderId?: Record<string, string> | null;
  sendcheckWarningByOrderId?: Record<string, string> | null;
  rpcErrorOnPath?: string | null;
}

interface WorkstationStatusPayload {
  running: boolean;
  phase: string;
  currentTaskText: string;
  riskPaused?: {
    kind: "captcha" | "auth_expired";
    reason: string;
    pausedAt: number;
    exportPageUrl?: string;
  };
  frontierStatus?: {
    installed: boolean;
    wsReadyState: number | null;
    lastEventAt?: number;
    recentEvents: Array<{
      id: string;
      ts: number;
      kind: string;
      summary: string;
      rawType?: string;
      todoNum?: number;
      taskId?: string;
    }>;
  };
  lastHotFolderScan?: {
    scannedFiles: number;
    skippedDuplicateFiles: number;
    ingestedFiles: Array<{ fileName: string; sha256: string; kind: string; rowCount: number }>;
    deferredUnpairedOrders: Array<{ fileName: string; sha256: string; rowCount: number; reason: string }>;
    errors: string[];
    committedOrders: number;
    committedRefunds: number;
    committedLogistics: number;
    committedBills: number;
  };
  exceptions: Array<{
    id: string;
    kind: string;
    severity: string;
    title: string;
    detail: string;
    externalOrderId?: string;
  }>;
  recentLogs: Array<{ ts: number; level: string; text: string }>;
}

interface HttpJsonResult<T = Record<string, unknown>> {
  status: number;
  ok: boolean;
  json: T;
  rawText: string;
}

interface CloudProxyRule {
  action: string;
  statusCode: number;
  responseBody?: Record<string, unknown>;
  match?: (body: Record<string, unknown>, actionCallNo: number) => boolean;
  once?: boolean;
  onHit?: (body: Record<string, unknown>, actionCallNo: number) => Promise<void> | void;
}

interface CloudProxyController {
  port: number;
  url: string;
  armRule: (rule: CloudProxyRule) => void;
  disarm: () => void;
  getActionHitCount: (action: string) => number;
  resetCounts: () => void;
  close: () => Promise<void>;
}

interface SimWeaverSpec {
  userId: string;
  weaverNo: string;
  realName: string;
  phone: string;
  openid: string;
  province: string;
  city: string;
  district: string;
  detail: string;
  alias: string;
  addressId: string;
  bagCodes: string[];
}

interface DispatchWaveApiData {
  dispatchedWeavers: number;
  capturedWaybills: number;
  blockedExceptions: number;
  awaitingConfirmWeaverId?: string;
  details?: Array<{
    weaverId: string;
    weaverNo: string;
    outcome: string;
    trackingNos?: string[];
    reason?: string;
  }>;
}

interface WalEntryRecord {
  weaverId: string;
  weaverNo: string;
  targetOrderIds: string[];
  status: string;
  trackingNos?: string[];
  updatedAt: number;
}

// ============================================================================
// Core Helpers
// ============================================================================

function parseSelectedScenarios(argv: readonly string[]): Set<ScenarioId> {
  let rawOnly = "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--only=")) {
      rawOnly = arg.slice("--only=".length);
    } else if (arg === "--only" && argv[i + 1]) {
      rawOnly = argv[i + 1]!;
      i++;
    }
  }
  if (!rawOnly.trim()) return new Set(ALL_SCENARIO_IDS);
  const selected = new Set<ScenarioId>();
  for (const tok of rawOnly.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean)) {
    if (!(ALL_SCENARIO_IDS as readonly string[]).includes(tok)) {
      throw new Error(`Unknown scenario '${tok}' in --only (allowed: ${ALL_SCENARIO_IDS.join(",")})`);
    }
    selected.add(tok as ScenarioId);
  }
  if (selected.size === 0) return new Set(ALL_SCENARIO_IDS);
  return selected;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveEgoBin(): string {
  const fromEnv = process.env.WXTZ_EGO_BROWSER_BIN?.trim();
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  if (fs.existsSync(DEFAULT_EGO_BIN)) return DEFAULT_EGO_BIN;
  return "ego-browser";
}

/**
 * Generates a deterministic 19-digit Doudian external order ID that NEVER ends in `0000`
 * (avoiding Excel scientific-notation corruption guards).
 */
function makeOrderId(scenarioNo: number, seq: number): string {
  assert(seq >= 1 && seq <= 999, "seq must be 1..999");
  const suffix = `${scenarioNo}${String(seq).padStart(3, "0")}`;
  const checkDigit = ((scenarioNo * 7 + seq * 3) % 9) + 1;
  const id = `69264001000010${suffix}${checkDigit}`;
  assert(/^\d{19}$/.test(id) && !id.endsWith("0000"), `invalid order id: ${id}`);
  return id;
}

/**
 * Returns yesterday at 11:00:00 CST (03:00:00 UTC) so `computeDoudianPickupSchedule`
 * ALWAYS marks sealed packages immediately eligible (`dispatchEligibleAt <= now`, `preferJdUrgentRelay = false`).
 */
function yesterdayDaytimeCstMs(): number {
  const d = new Date(Date.now() - 24 * 3600_000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 3, 0, 0, 0);
}

function cstMs(ymd: string, hm: string): number {
  const ms = Date.parse(`${ymd}T${hm}:00+08:00`);
  assert(Number.isFinite(ms), `Invalid CST timestamp: ${ymd} ${hm}`);
  return ms;
}

async function fetchJson<T = Record<string, unknown>>(
  url: string,
  init: RequestInit = {},
  timeoutMs = 90_000,
): Promise<HttpJsonResult<T>> {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawText = await res.text();
  let json: unknown = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = { rawText };
  }
  return {
    status: res.status,
    ok: res.ok,
    json: json as T,
    rawText,
  };
}

async function waitForHealth(url: string, label: string, timeoutMs = 25_000): Promise<void> {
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

async function waitForCondition<T>(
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

async function terminateProcess(proc: ChildProcess | null | undefined, label: string): Promise<void> {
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
    try {
      proc.kill("SIGTERM");
    } catch {
      done();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      } catch {}
    }, 3000);
    const hardTimer = setTimeout(() => {
      console.warn(`[teardown] ${label} did not exit within 6s`);
      done();
    }, 6000);
  });
}

function sendRawWsUpgrade(opts: {
  host: string;
  port: number;
  path?: string;
  origin?: string;
  token?: string;
}): Promise<{ statusLine: string; statusCode: number }> {
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const lines = [
      `GET ${opts.path ?? "/"} HTTP/1.1`,
      `Host: ${opts.host}:${opts.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      ...(opts.origin ? [`Origin: ${opts.origin}`] : []),
      ...(opts.token ? [`X-Workstation-Token: ${opts.token}`] : []),
      "",
      "",
    ];
    const sock = net.connect(opts.port, opts.host, () => {
      sock.write(lines.join("\r\n"));
    });
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("WS upgrade probe timed out"));
    }, 5000);
    const finish = () => {
      clearTimeout(timer);
      sock.destroy();
      const firstLine = buf.split("\r\n")[0] ?? "";
      const m = /^HTTP\/1\.\d\s+(\d{3})/.exec(firstLine);
      resolve({ statusLine: firstLine, statusCode: m ? Number(m[1]) : 0 });
    };
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      if (buf.includes("\r\n\r\n")) finish();
    });
    sock.on("end", finish);
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ============================================================================
// Loopback HTTP Chaos Proxy (forwards :ephemeral -> cloud :3899)
// ============================================================================

function startCloudProxy(targetOrigin: string): Promise<CloudProxyController> {
  let activeRule: (CloudProxyRule & { fired: boolean }) | null = null;
  const hitCounts = new Map<string, number>();

  const server = http.createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) {
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      }
      const rawBody = Buffer.concat(chunks);
      let parsedBody: Record<string, unknown> | null = null;
      if (rawBody.length > 0 && req.method === "POST") {
        try {
          const p = JSON.parse(rawBody.toString("utf8")) as unknown;
          if (p && typeof p === "object" && !Array.isArray(p)) {
            parsedBody = p as Record<string, unknown>;
          }
        } catch {}
      }

      const action = typeof parsedBody?.action === "string" ? parsedBody.action : "";
      if (action && req.method === "POST" && (req.url ?? "").startsWith("/wxtz-api")) {
        const nextCount = (hitCounts.get(action) ?? 0) + 1;
        hitCounts.set(action, nextCount);

        if (
          activeRule &&
          (!activeRule.once || !activeRule.fired) &&
          activeRule.action === action &&
          (!activeRule.match || activeRule.match(parsedBody!, nextCount))
        ) {
          activeRule.fired = true;
          if (activeRule.onHit) {
            await Promise.resolve(activeRule.onHit(parsedBody!, nextCount));
          }
          const respJson = JSON.stringify(
            activeRule.responseBody ?? {
              ok: false,
              code: "INTERNAL_ERROR",
              message: `Simulated cloud proxy HTTP ${activeRule.statusCode} on ${action} (hit #${nextCount})`,
            },
          );
          res.writeHead(activeRule.statusCode, {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Length": String(Buffer.byteLength(respJson)),
          });
          res.end(respJson);
          return;
        }
      }

      const fwdHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === "host" || k.toLowerCase() === "content-length") continue;
        if (typeof v === "string") fwdHeaders[k] = v;
        else if (Array.isArray(v)) fwdHeaders[k] = v.join(", ");
      }
      const upstream = await fetch(`${targetOrigin}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers: fwdHeaders,
        ...(req.method !== "GET" && req.method !== "HEAD" ? { body: rawBody } : {}),
        signal: AbortSignal.timeout(30_000),
      });
      const respBuf = Buffer.from(await upstream.arrayBuffer());
      const outHeaders: Record<string, string> = {};
      upstream.headers.forEach((v, k) => {
        if (k.toLowerCase() === "transfer-encoding" || k.toLowerCase() === "content-encoding") return;
        outHeaders[k] = v;
      });
      outHeaders["content-length"] = String(respBuf.length);
      res.writeHead(upstream.status, outHeaders);
      res.end(respBuf);
    } catch (err) {
      if (!res.headersSent && !res.writableEnded) {
        res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      }
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr !== "object") {
        reject(new Error("Cloud proxy failed to bind ephemeral loopback port"));
        return;
      }
      resolve({
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}/wxtz-api`,
        armRule: (rule) => {
          activeRule = { ...rule, fired: false };
        },
        disarm: () => {
          activeRule = null;
        },
        getActionHitCount: (action) => hitCounts.get(action) ?? 0,
        resetCounts: () => {
          hitCounts.clear();
        },
        close: () =>
          new Promise<void>((resClose) => {
            server.closeAllConnections?.();
            server.close(() => resClose());
          }),
      });
    });
  });
}

async function closeDedicatedEgoSpace(
  childEnv: NodeJS.ProcessEnv = buildIsolatedEnv(process.env),
): Promise<{ closed: boolean; remainingMatches: number; detail: string }> {
  const egoBin = resolveEgoBin();
  const runNodeSnippet = (
    scriptBody: string,
    useSession: boolean,
  ): Promise<{ ok: boolean; remainingMatches?: number; err?: string }> => {
    const outFile = path.join(os.tmpdir(), `wxtz-ego-cleanup-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
    const wrapped = `;{\nconst OUT_FILE = ${JSON.stringify(outFile)};\n${scriptBody}\n}\n`;
    const args = useSession ? ["nodejs", "--session", EGO_SESSION_ID, "--timeout-ms", "12000"] : ["nodejs"];
    return new Promise((resolve) => {
      const child = spawn(egoBin, args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
      let stderr = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve({ ok: false, err: "cleanup timeout" });
      }, 15_000);
      child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
      child.on("error", (err) => {
        clearTimeout(timer);
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve({ ok: false, err: err.message });
      });
      child.on("close", () => {
        clearTimeout(timer);
        let parsed: { ok: boolean; remainingMatches?: number; err?: string } = { ok: false, err: stderr.trim().slice(0, 300) };
        try {
          if (fs.existsSync(outFile)) {
            parsed = JSON.parse(fs.readFileSync(outFile, "utf8")) as { ok: boolean; remainingMatches?: number; err?: string };
          }
        } catch {}
        try { fs.rmSync(outFile, { force: true }); } catch {}
        resolve(parsed);
      });
      child.stdin.end(wrapped, "utf8");
    });
  };

  await runNodeSnippet(
    `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)};
const cached = globalThis.__wxtzSessions?.[SPACE_NAME];
if (cached?.task) {
  try { await cached.task.finish({ keep: [] }); } catch {}
  delete globalThis.__wxtzSessions[SPACE_NAME];
}
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: true }), "utf8");
`,
    true,
  );

  const finalCheck = await runNodeSnippet(
    `
const fs = await import("node:fs");
const SPACE_NAME = ${JSON.stringify(EGO_SPACE_NAME)};
const existing = await listTaskSpaces();
for (const s of existing) {
  if (s.name !== SPACE_NAME) continue;
  try {
    const t = s.ownership === "user"
      ? await claimTaskSpace(s.id)
      : s.ownership === "agentDelegatedToUser"
        ? await takeOverTaskSpace(s.id)
        : await taskSpace(s.id);
    await t.finish({ keep: [] });
  } catch {}
}
const after = await listTaskSpaces();
const remainingMatches = after.filter((s) => s.name === SPACE_NAME).length;
fs.writeFileSync(OUT_FILE, JSON.stringify({ ok: remainingMatches === 0, remainingMatches }), "utf8");
`,
    false,
  );

  return {
    closed: Boolean(finalCheck.ok),
    remainingMatches: finalCheck.remainingMatches ?? -1,
    detail: finalCheck.ok
      ? `Closed and verified 0 remaining '${EGO_SPACE_NAME}' task spaces`
      : `Cleanup warning (${finalCheck.err ?? `remaining=${finalCheck.remainingMatches}`})`,
  };
}

// ============================================================================
// Typed Digital Twin Builders
// ============================================================================

function makeTwinProduct(spec: {
  productId: string;
  skuId: string;
  skuCode: string;
  title: string;
  priceFen: number;
  stockNum: number;
}): TwinProduct {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    product_id: spec.productId,
    name: spec.title,
    out_product_id: spec.skuCode,
    market_price: spec.priceFen + 1000,
    discount_price: spec.priceFen,
    stock_num: spec.stockNum,
    presell_type: 0,
    delivery_delay_day: 0,
    first_cid: "20001",
    second_cid: "20010",
    third_cid: "20100",
    leaf_cid: "20100",
    check_status: 3,
    status: 0,
    audit_time: nowSec - 3600,
    req_token: `req_tok_${spec.productId}_${nowSec}`,
    sku_lock_infos: {},
    spec_prices: [
      {
        id: spec.skuId,
        sku_id: spec.skuId,
        code: spec.skuCode,
        stock_num: spec.stockNum,
        step_stock_num: 0,
        lock_stock_num: 0,
        sku_type: 0,
        spec_detail_ids: [1001],
        price: spec.priceFen,
        sku_status: true,
      },
    ],
  };
}

function makeTwinAddress(w: SimWeaverSpec, isDefault = false): TwinAddress {
  return {
    id: w.addressId,
    user_name: w.alias,
    mobile: w.phone,
    province_name: w.province,
    city_name: w.city,
    town_name: w.district,
    street_name: "核心街道",
    detail_address: w.detail,
    detail: w.detail,
    is_default: isDefault ? 1 : 0,
    is_send_default: isDefault ? 1 : 0,
    after_sale_note: "",
    remark: "",
    operation_pre_check_info: { can_delete: !isDefault, allow_delete: !isDefault },
  };
}

function makeTwinOrder(spec: {
  orderId: string;
  skuCode: string;
  productId: string;
  productName: string;
  paidFen?: number;
  qty?: number;
  province?: string;
  city?: string;
  buyerName?: string;
  buyerPhone?: string;
  orderStatus?: number;
  buyerWords?: string;
  createdAgoSec?: number;
}): TwinOrder {
  const nowSec = Math.floor(Date.now() / 1000);
  const createSec = nowSec - (spec.createdAgoSec ?? 1800);
  const paidFen = spec.paidFen ?? 5800;
  const qty = spec.qty ?? 1;
  const prov = spec.province ?? "浙江省";
  const city = spec.city ?? "杭州市";
  const status = spec.orderStatus ?? 2;
  return {
    shop_order_id: spec.orderId,
    order_status: status,
    order_status_info: {
      order_status: status,
      order_status_text: status === 2 ? "备货中" : status === 3 ? "已发货" : "已关闭",
      dead_line_time: nowSec + 48 * 3600,
    },
    create_time: createSec,
    update_time: createSec + 60,
    pay_time: createSec + 10,
    exp_ship_time: nowSec + 48 * 3600,
    pay_amount: paidFen,
    buyer_words: spec.buyerWords ?? "",
    receiver_info: {
      post_receiver: spec.buyerName ?? `买家_${spec.orderId.slice(-4)}`,
      post_tel: spec.buyerPhone ?? `139****${spec.orderId.slice(-4)}`,
      post_addr: {
        province: { name: prov },
        city: { name: city },
        town: { name: "西湖区" },
      },
    },
    product_item: [
      {
        item_order_id: spec.orderId,
        product_id: spec.productId,
        product_name: spec.productName,
        merchant_sku_code: spec.skuCode,
        code: spec.skuCode,
        combo_num: qty,
        pay_amount: paidFen,
        sku_order_status: status,
        aftersale_status: 0,
      },
    ],
  };
}

function makeTwinAftersale(spec: {
  aftersaleId: string;
  orderId: string;
  statusCode: number;
  statusText: string;
  reason?: string;
  applyAgoSec?: number;
}): TwinAftersale {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = nowSec - (spec.applyAgoSec ?? 900);
  const reason = spec.reason ?? "买家拍错/不想要";
  return {
    after_sale_info: {
      after_sale_id: spec.aftersaleId,
      related_id: spec.orderId,
      shop_order_id: spec.orderId,
      after_sale_status: spec.statusCode,
      after_sale_status_desc: spec.statusText,
      after_sale_status_tag: { text: spec.statusText },
      apply_time: ts,
      update_time: ts + 30,
      reason_text: reason,
    },
    order_info: {
      shop_order_id: spec.orderId,
      sku_order_id: spec.orderId,
      create_time: ts - 1800,
      update_time: ts + 30,
      related_order_info: [{ sku_order_id: spec.orderId, order_id: spec.orderId }],
    },
    text_part: { reason_text: reason },
  };
}

function makeTwinParcel(spec: {
  orderId: string;
  trackingNo: string;
  carrierCode?: string;
  carrierName?: string;
  pickedUp?: boolean;
  signed?: boolean;
  onlineSendTrackStatus?: string;
  buttons?: string[];
  deliveryAgoSec?: number;
}): TwinParcel {
  const nowSec = Math.floor(Date.now() / 1000);
  const deliverySec = nowSec - (spec.deliveryAgoSec ?? 1800);
  const collectSec = spec.pickedUp || spec.signed ? deliverySec + 300 : 0;
  const signSec = spec.signed ? deliverySec + 900 : 0;
  const carrierCode = spec.carrierCode ?? "yunda";
  const carrierName = spec.carrierName ?? "韵达快递";
  const trackStatus =
    spec.onlineSendTrackStatus ??
    (spec.signed ? "signed" : spec.pickedUp ? "collected" : "wait_collect");
  const buttons = spec.buttons ?? (spec.pickedUp || spec.signed ? ["view_detail"] : ["cancel_online_send"]);
  return {
    trackNo: spec.trackingNo,
    express: carrierCode,
    expressName: carrierName,
    deliveryTime: deliverySec,
    collectTime: collectSec,
    signTime: signSec,
    updateTime: signSec || collectSec || deliverySec,
    packageState: spec.signed ? 3 : spec.pickedUp ? 2 : 1,
    packageStateDesc: spec.signed ? "已签收" : spec.pickedUp ? "已揽收" : "待揽收",
    online_send_track_status: trackStatus,
    deliver_goods_status: "deliver_goods_finish",
    buttons,
    orderList: [
      {
        shop_order_id: spec.orderId,
        orderId: spec.orderId,
        skuOrderInfoList: [{ sku_order_id: spec.orderId }],
      },
    ],
    exceptionList: [],
  };
}

function makeTwinBill(spec: {
  billId: string;
  trackingNo: string;
  amountFen: number;
  settleAgoSec?: number;
}): TwinShippingBill {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = nowSec - (spec.settleAgoSec ?? 1200);
  return {
    id: spec.billId,
    chargeNo: spec.trackingNo,
    logisticsNo: spec.trackingNo,
    settlementAmount: spec.amountFen,
    settlementAmountYuan: (spec.amountFen / 100).toFixed(2),
    amountUnit: "fen",
    feeCategoryId: "BASE_FREIGHT",
    feeName: "在线寄件基础运费",
    settlementTime: ts,
    settleTime: ts,
  };
}

// ============================================================================
// Persisted Double-Entry Ledger Verifier (for D2 `db.json` audit)
// ============================================================================

function verifyPersistedDoubleEntryLedger(dbFilePath: string): {
  ledgerEntryCount: number;
  weaverAccountCount: number;
  unbalancedEntryIds: string[];
  accountDrifts: Array<{ userId: string; field: string; snapshot: number; computed: number }>;
} {
  assert(fs.existsSync(dbFilePath), `Persisted db.json missing at ${dbFilePath}`);
  const raw = JSON.parse(fs.readFileSync(dbFilePath, "utf8")) as {
    collections?: {
      ledgerEntries?: LedgerEntryDoc[];
      weaverAccounts?: WeaverAccountDoc[];
    };
  };
  const entries = raw.collections?.ledgerEntries ?? [];
  const accounts = raw.collections?.weaverAccounts ?? [];
  const unbalancedEntryIds: string[] = [];
  const computedByUser = new Map<string, { yarn: number; payable: number; deposit: number }>();

  for (const e of entries) {
    let debitSum = 0;
    let creditSum = 0;
    for (const l of e.lines ?? []) {
      const d = Number(l.debitFen ?? 0);
      const c = Number(l.creditFen ?? 0);
      if (!Number.isSafeInteger(d) || !Number.isSafeInteger(c) || d < 0 || c < 0) {
        unbalancedEntryIds.push(`${e._id}:non_integer_fen`);
      }
      debitSum += d;
      creditSum += c;
      if (l.subAccountId) {
        const cur = computedByUser.get(l.subAccountId) ?? { yarn: 0, payable: 0, deposit: 0 };
        const net = c - d;
        if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) cur.yarn += net;
        else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) cur.payable += net;
        else if (l.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) cur.deposit += net;
        computedByUser.set(l.subAccountId, cur);
      }
    }
    if (debitSum !== creditSum || debitSum <= 0) {
      unbalancedEntryIds.push(`${e._id}:debit=${debitSum},credit=${creditSum}`);
    }
  }

  const accountByUser = new Map(accounts.map((a) => [a.userId, a]));
  const allUsers = new Set<string>([...accountByUser.keys(), ...computedByUser.keys()]);
  const accountDrifts: Array<{ userId: string; field: string; snapshot: number; computed: number }> = [];
  for (const uid of allUsers) {
    const snap = accountByUser.get(uid);
    const comp = computedByUser.get(uid) ?? { yarn: 0, payable: 0, deposit: 0 };
    const snapYarn = Number(snap?.yarnPoolBalanceFen ?? 0);
    const snapPayable = Number(snap?.payableBalanceFen ?? 0);
    const snapDeposit = Number(snap?.depositFen ?? 0);
    if (snapYarn !== comp.yarn) {
      accountDrifts.push({ userId: uid, field: "yarnPoolBalanceFen", snapshot: snapYarn, computed: comp.yarn });
    }
    if (snapPayable !== comp.payable) {
      accountDrifts.push({ userId: uid, field: "payableBalanceFen", snapshot: snapPayable, computed: comp.payable });
    }
    if (snapDeposit !== comp.deposit) {
      accountDrifts.push({ userId: uid, field: "depositFen", snapshot: snapDeposit, computed: comp.deposit });
    }
  }

  return {
    ledgerEntryCount: entries.length,
    weaverAccountCount: accounts.length,
    unbalancedEntryIds,
    accountDrifts,
  };
}

// ============================================================================
// D6 In-Process Clock/Timezone & Scheduled Autopilot Torture
// ============================================================================

async function runD6ClockAndScheduleTorture(): Promise<Record<string, unknown>> {
  let fakeNowMs = cstMs("2026-12-10", "09:29");
  let reconcileCalls = 0;
  let dispatchCalls = 0;
  let failNextReconcile = false;
  let failReconcileWithCaptcha = false;
  let persistedSchedule: { lastReconcileDateKey?: string; lastDispatchDateKey?: string } = {};

  const dummyTransport: EgoBrowserTransport = {
    capturePassiveJson: async () => ({
      pageUrl: "https://fxg.jinritemai.com",
      finalUrl: "https://fxg.jinritemai.com",
      authRedirected: false,
      captchaDetected: false,
      responses: [],
    }),
    executeCloneListing: async () => ({
      ok: false,
      mode: "ReadyForHumanPublish",
      readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
      checkPassed: false,
      checkMessages: [],
    }),
    executeStockDrawerUpdate: async ({ skuCode }) => ({ ok: true, skuCode }),
    executeOnlinePostGroup: async () => ({
      ok: true,
      firstSnapshot: {
        selectedOrderIds: [],
        matchedAddressOptions: [],
        selectedAddressText: "",
        selectedCarrierText: "",
        estimatedFreightFen: null,
        blockingAlerts: [],
        rowRefundedOrderIds: [],
      },
      submitted: false,
      capturedTrackingNos: [],
    }),
    executeAddressModalPrefill: async () => ({ ok: true, readyForSmsInput: false }),
  };

  const stubEgoDriver = new DoudianEgoCdpDriver({
    transport: dummyTransport,
    dispatchCheckpointPath: null,
  });

  // Override adapter methods with controlled mock implementations for pure clock torture
  const mockReconcileRes: ParcelsReconcileResult = {
    driver: "ego_cdp",
    newlyPickedUp: 1,
    newlySigned: 1,
    pickupScheduledOnly: 0,
    anomaliesReported: 0,
    billsReconciled: 1,
    billsNotFound: 0,
  };
  const mockDispatchRes: DispatchWaveResult = {
    driver: "ego_cdp",
    dispatchedWeavers: 1,
    capturedWaybills: 1,
    blockedExceptions: 0,
    details: [],
  };
  const mockOrdersRes: OrdersPullResult = {
    driver: "ego_cdp",
    ordersCount: 0,
    aftersalesCount: 0,
    skippedClosedAftersales: 0,
    highRiskMakingRefunds: [],
  };
  const mockStockRes: StockSyncResult = {
    driver: "ego_cdp",
    updated: 0,
    skippedAligned: 0,
    readbackMismatches: [],
    details: [],
  };
  const mockListingRes: DoudianListingResult = {
    ok: true,
    driver: "ego_cdp",
    mode: "SaveDraft",
    readbackVerified: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
  };
  const mockAddrRes: WeaverAddressSyncResult = {
    driver: "ego_cdp",
    readyForSmsInput: true,
  };

  const adapter = new SalesChannelAdapter({
    activeDriver: "ego_cdp",
    egoDriver: {
      driverKind: "ego_cdp",
      createProductFromTemplate: async () => mockListingRes,
      syncProductSafeStocks: async () => mockStockRes,
      pullOrdersAndAftersales: async () => mockOrdersRes,
      executeDispatchWave: async () => {
        dispatchCalls++;
        return mockDispatchRes;
      },
      reconcileParcelsAndBills: async () => {
        reconcileCalls++;
        if (failReconcileWithCaptcha) {
          failReconcileWithCaptcha = false;
          throw new Error("CAPTCHA_REQUIRED: 滑块安全验证触发");
        }
        if (failNextReconcile) {
          failNextReconcile = false;
          throw new Error("transient network error during 09:30 reconcile");
        }
        return mockReconcileRes;
      },
      prepareWeaverAddressSync: async () => mockAddrRes,
    },
  });

  const engine = new WorkstationAutopilotEngine({
    adapter,
    egoDriver: stubEgoDriver,
    nowFn: () => fakeNowMs,
    initialConfig: {
      autopilotEnabled: true,
      enableFrontierPush: false,
      reconcileTimeCst: "09:30",
      dispatchTimeCst: "15:30",
      syncMode: "auto",
    },
    onDailySchedulePersist: (sched) => {
      persistedSchedule = { ...sched };
    },
  });

  try {
    // 1. 09:29 CST -> nothing
    fakeNowMs = cstMs("2026-12-10", "09:29");
    const t0929 = await engine.tickDailySchedule();
    assert.equal(t0929.triggered, "none", `09:29 CST must trigger none, got ${t0929.triggered}`);
    assert.equal(reconcileCalls, 0);
    assert.equal(dispatchCalls, 0);

    // 2. 09:30 CST with failing reconcile -> throws, MUST NOT stamp lastReconcileDateKey
    fakeNowMs = cstMs("2026-12-10", "09:30");
    failNextReconcile = true;
    await assert.rejects(
      () => engine.tickDailySchedule(),
      /transient network error/,
      "Expected failing reconcile at 09:30 CST to throw",
    );
    assert.equal(reconcileCalls, 1);
    assert.equal(
      persistedSchedule.lastReconcileDateKey,
      undefined,
      `Failed reconcile MUST NOT stamp lastReconcileDateKey, got ${JSON.stringify(persistedSchedule)}`,
    );

    // 3. Retry at 09:30 CST -> succeeds & stamps lastReconcileDateKey="2026-12-10"
    const t0930Retry = await engine.tickDailySchedule();
    assert.equal(t0930Retry.triggered, "reconcile", "Retry at 09:30 CST must trigger reconcile");
    assert.equal(reconcileCalls, 2);
    assert.equal(persistedSchedule.lastReconcileDateKey, "2026-12-10");

    // 4. Duplicate tick at 09:31 CST -> "none"
    fakeNowMs = cstMs("2026-12-10", "09:31");
    const t0931 = await engine.tickDailySchedule();
    assert.equal(t0931.triggered, "none", "09:31 CST duplicate tick must trigger none");
    assert.equal(reconcileCalls, 2);

    // 5. 15:29 CST -> "none"; 15:30 CST -> "dispatch"; 15:31 CST -> "none"
    fakeNowMs = cstMs("2026-12-10", "15:29");
    assert.equal((await engine.tickDailySchedule()).triggered, "none", "15:29 CST must trigger none");
    assert.equal(dispatchCalls, 0);

    fakeNowMs = cstMs("2026-12-10", "15:30");
    assert.equal((await engine.tickDailySchedule()).triggered, "dispatch", "15:30 CST must trigger dispatch");
    assert.equal(dispatchCalls, 1);
    assert.equal(persistedSchedule.lastDispatchDateKey, "2026-12-10");

    fakeNowMs = cstMs("2026-12-10", "15:31");
    assert.equal((await engine.tickDailySchedule()).triggered, "none", "15:31 CST duplicate tick must trigger none");
    assert.equal(dispatchCalls, 1);

    // 6. Midnight rollover: 23:59 CST -> 00:01 CST next day resets daily gates
    fakeNowMs = cstMs("2026-12-10", "23:59");
    assert.equal((await engine.tickDailySchedule()).triggered, "none", "23:59 CST must trigger none");

    fakeNowMs = cstMs("2026-12-11", "00:01");
    assert.equal((await engine.tickDailySchedule()).triggered, "none", "00:01 CST next day before 09:30 must trigger none");

    fakeNowMs = cstMs("2026-12-11", "09:30");
    assert.equal((await engine.tickDailySchedule()).triggered, "reconcile", "Next CST day 09:30 must re-trigger reconcile");
    assert.equal(reconcileCalls, 3);
    assert.equal(persistedSchedule.lastReconcileDateKey, "2026-12-11");

    fakeNowMs = cstMs("2026-12-11", "15:30");
    assert.equal((await engine.tickDailySchedule()).triggered, "dispatch", "Next CST day 15:30 must re-trigger dispatch");
    assert.equal(dispatchCalls, 2);
    assert.equal(persistedSchedule.lastDispatchDateKey, "2026-12-11");

    // 7. riskPaused blocks ALL scheduled ticks (both reconcile and dispatch)
    fakeNowMs = cstMs("2026-12-12", "09:30");
    failReconcileWithCaptcha = true;
    await assert.rejects(() => engine.tickDailySchedule(), /CAPTCHA_REQUIRED/);
    assert.equal(engine.getSnapshot().riskPaused?.kind, "captcha", "Expected riskPaused=captcha after CAPTCHA error");
    assert.equal(reconcileCalls, 4);

    // While riskPaused, both 09:31 and 15:30 MUST be blocked ("none")
    fakeNowMs = cstMs("2026-12-12", "09:31");
    assert.equal((await engine.tickDailySchedule()).triggered, "none", "riskPaused must block reconcile tick");
    fakeNowMs = cstMs("2026-12-12", "15:30");
    assert.equal((await engine.tickDailySchedule()).triggered, "none", "riskPaused must block dispatch tick");
    assert.equal(reconcileCalls, 4);
    assert.equal(dispatchCalls, 2);

    // After clearRiskPause(), scheduled tick resumes cleanly
    engine.clearRiskPause();
    assert.equal(engine.getSnapshot().riskPaused, undefined);
    fakeNowMs = cstMs("2026-12-12", "09:35");
    assert.equal((await engine.tickDailySchedule()).triggered, "reconcile", "Post-clearRiskPause tick must resume reconcile");
    assert.equal(reconcileCalls, 5);
    assert.equal(persistedSchedule.lastReconcileDateKey, "2026-12-12");

    return {
      reconcileCalls,
      dispatchCalls,
      finalSchedule: persistedSchedule,
      riskPauseBlockedBothSlots: true,
    };
  } finally {
    engine.dispose();
  }
}

// ============================================================================
// Main Suite D Runner
// ============================================================================

async function main(): Promise<void> {
  const suiteStartedAt = performance.now();
  const selected = parseSelectedScenarios(process.argv.slice(2));
  const needsLiveStack = [...selected].some((id) => id !== "D6");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-hyper-sim-d-"));
  const cloudDataDir = path.join(tmpDir, "cloud-data");
  const cloudDbFile = path.join(cloudDataDir, "db.json");
  const wsStatePath = path.join(tmpDir, "workstation-state.json");
  const wsQueuePath = path.join(tmpDir, "workstation-queue.json");
  const wsWalPath = path.join(tmpDir, "dispatch-wal.json");
  const wsOverridePath = path.join(tmpDir, "locators.override.json");
  const hotFolderDir = path.join(tmpDir, "hot-folder");
  fs.mkdirSync(cloudDataDir, { recursive: true });
  fs.mkdirSync(hotFolderDir, { recursive: true });

  const wsToken = `hyper_d_tok_${crypto.randomBytes(12).toString("hex")}`;
  const wsOrigin = `http://${WORKSTATION_HOST}:${WORKSTATION_PORT}`;
  const cloudDirectOrigin = `http://${CLOUD_HOST}:${CLOUD_PORT}`;

  let twin: DigitalTwinHandle | null = null;
  let cloudProc: ChildProcess | null = null;
  let wsProc: ChildProcess | null = null;
  let cloudProxy: CloudProxyController | null = null;
  const results: ScenarioResult[] = [];

  let cleanupPromise: Promise<void> | null = null;
  const runCleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      if (needsLiveStack) {
        console.log(`[teardown] Stopping workstation :${WORKSTATION_PORT} and cloud :${CLOUD_PORT}...`);
        await terminateProcess(wsProc, `workstation :${WORKSTATION_PORT}`);
        wsProc = null;
        await terminateProcess(cloudProc, `cloud dev-server :${CLOUD_PORT}`);
        cloudProc = null;
        if (cloudProxy) {
          const proxy = cloudProxy;
          cloudProxy = null;
          await proxy.close().catch(() => {});
        }
        if (twin) {
          const activeTwin = twin;
          twin = null;
          console.log(`[teardown] Closing Local Doudian Digital Twin :${TWIN_PORT}...`);
          await activeTwin.close().catch(() => {});
        }
        console.log(`[teardown] Closing dedicated ego-browser space '${EGO_SPACE_NAME}'...`);
        const egoCleanup = await closeDedicatedEgoSpace(
          buildIsolatedEnv(process.env, {
            WXTZ_OVERRIDE_PATH: wsOverridePath,
            WXTZ_WORKSTATION_TOKEN: wsToken,
          }),
        );
        console.log(`[teardown] ${egoCleanup.detail}`);
      }
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    })();
    return cleanupPromise;
  };

  const onSigInt = () => {
    console.warn("[signal] Received SIGINT, tearing down isolated Hyper-Sim D stack...");
    void runCleanup().finally(() => process.exit(130));
  };
  const onSigTerm = () => {
    console.warn("[signal] Received SIGTERM, tearing down isolated Hyper-Sim D stack...");
    void runCleanup().finally(() => process.exit(143));
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  const cloudLogs: string[] = [];
  const wsLogs: string[] = [];
  const pushRingLog = (ring: string[], line: string) => {
    if (!line) return;
    ring.push(line);
    if (ring.length > 200) ring.shift();
  };

  let adminToken = "";
  let currentCloudProxyUrl = "";

  // Cloud API helper (directly against :3899)
  async function cloudInvokeRaw<T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    opts: {
      app?: "mp-weaver" | "mp-buyer";
      openid?: string;
      reviewerToken?: string;
      nowUtcMs?: number;
      skipAdminToken?: boolean;
      extraHeaders?: Record<string, string>;
    } = {},
  ): Promise<HttpJsonResult<{ ok: boolean; data?: T; code?: string; message?: string }>> {
    const useAdmin = !opts.openid && !opts.reviewerToken && !opts.skipAdminToken;
    const body: Record<string, unknown> = {
      action,
      payload,
      ...(opts.app ? { app: opts.app } : {}),
      ...(opts.openid ? { openid: opts.openid } : {}),
      ...(opts.reviewerToken ? { reviewerToken: opts.reviewerToken } : {}),
      ...(useAdmin && adminToken ? { adminToken } : {}),
      ...(opts.nowUtcMs !== undefined ? { nowUtcMs: opts.nowUtcMs } : {}),
    };
    return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${cloudDirectOrigin}/wxtz-api`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(useAdmin && adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
          ...(opts.extraHeaders ?? {}),
        },
        body: JSON.stringify(body),
      },
      30_000,
    );
  }

  async function cloudInvoke<T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    opts: {
      app?: "mp-weaver" | "mp-buyer";
      openid?: string;
      reviewerToken?: string;
      nowUtcMs?: number;
    } = {},
  ): Promise<T> {
    const r = await cloudInvokeRaw<T>(action, payload, opts);
    if (!r.ok || !r.json.ok) {
      throw new Error(`cloud ${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${r.json.message ?? r.rawText}`);
    }
    return r.json.data as T;
  }

  async function cloudDevCron(action: string): Promise<Record<string, unknown>> {
    const r = await fetchJson<{ ok: boolean; data?: Record<string, unknown>; message?: string }>(
      `${cloudDirectOrigin}/__dev/cron`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      },
    );
    if (!r.ok || !r.json.ok) {
      throw new Error(`dev cron ${action} failed: ${r.json.message ?? r.rawText}`);
    }
    return r.json.data ?? {};
  }

  async function cloudLoginFreshAdmin(): Promise<string> {
    const loginRes = await fetchJson<{ ok: boolean; data?: { token?: string }; message?: string }>(
      `${cloudDirectOrigin}/wxtz-api`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "admin.login",
          payload: { passcode: ADMIN_PASSCODE, operatorId: "usr_admin_hyper_d", persistDevice: false },
        }),
      },
    );
    assert(loginRes.ok && loginRes.json.ok && loginRes.json.data?.token, `admin.login failed: ${loginRes.rawText}`);
    adminToken = loginRes.json.data.token;
    return adminToken;
  }

  // Workstation API helper (against :3889)
  async function wsApi<T = Record<string, unknown>>(
    method: "GET" | "POST",
    routePath: string,
    body?: Record<string, unknown>,
    opts: { timeoutMs?: number; token?: string | null; origin?: string } = {},
  ): Promise<HttpJsonResult<{ ok: boolean; data?: T; code?: string; message?: string }>> {
    const headers: Record<string, string> = {};
    const tok = opts.token === undefined ? wsToken : opts.token;
    if (tok !== null) headers["X-Workstation-Token"] = tok;
    if (opts.origin) headers.Origin = opts.origin;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${wsOrigin}${routePath}`,
      {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      opts.timeoutMs ?? 120_000,
    );
  }

  async function wsStatus(): Promise<WorkstationStatusPayload> {
    const r = await wsApi<WorkstationStatusPayload>("GET", "/api/workstation/status");
    assert(r.ok && r.json.ok && r.json.data, `GET /api/workstation/status failed: ${r.rawText}`);
    return r.json.data;
  }

  // Digital Twin Chaos helpers (against :3895)
  async function chaosReset(): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/reset`, { method: "POST" });
    assert(r.ok, `POST /__chaos/reset failed: ${r.rawText}`);
  }

  async function chaosSeed(payload: {
    mode?: "replace" | "merge";
    orders?: TwinOrder[];
    aftersales?: TwinAftersale[];
    parcels?: TwinParcel[];
    products?: TwinProduct[];
    addresses?: TwinAddress[];
    shippingBills?: TwinShippingBill[];
  }): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/seed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    assert(r.ok, `POST /__chaos/seed failed: ${r.rawText}`);
  }

  async function chaosConfig(patch: ChaosConfigPatch): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    assert(r.ok, `POST /__chaos/config failed: ${r.rawText}`);
  }

  async function chaosWsPush(body: Record<string, unknown>): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/ws/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(r.ok, `POST /__chaos/ws/push failed: ${r.rawText}`);
  }

  async function chaosState(): Promise<ChaosState> {
    assert(twin, "twin not started");
    const r = await fetchJson<ChaosState>(`${twin.origin}/__chaos/state`);
    assert(r.ok, `GET /__chaos/state failed: ${r.rawText}`);
    return r.json;
  }

  async function spawnWorkstationProcess(): Promise<ChildProcess> {
    assert(twin, "twin not started");
    const child = spawn(process.execPath, [path.join(REPO_ROOT, "packages/workstation/src/server.ts")], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildIsolatedEnv(process.env, {
        WXTZ_WORKSTATION_PORT: String(WORKSTATION_PORT),
        WXTZ_WORKSTATION_HOST: WORKSTATION_HOST,
        WXTZ_STATE_PATH: wsStatePath,
        WXTZ_QUEUE_PATH: wsQueuePath,
        WXTZ_DISPATCH_WAL_PATH: wsWalPath,
        WXTZ_OVERRIDE_PATH: wsOverridePath,
        WXTZ_HOT_FOLDER_DIR: hotFolderDir,
        WXTZ_EGO_SPACE_NAME: EGO_SPACE_NAME,
        WXTZ_DOUDIAN_ORIGIN: twin.origin,
        WXTZ_CLOUD_API_URL: currentCloudProxyUrl,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ADMIN_TOKEN: adminToken,
      }),
    });
    child.stdout?.on("data", (buf: Buffer) => pushRingLog(wsLogs, buf.toString("utf8").trim()));
    child.stderr?.on("data", (buf: Buffer) => pushRingLog(wsLogs, `[stderr] ${buf.toString("utf8").trim()}`));
    await waitForHealth(`${wsOrigin}/health`, `workstation :${WORKSTATION_PORT}`, 25_000);
    const cfgRes = await wsApi("POST", "/api/workstation/config", {
      channelDriver: "ego_cdp",
      autopilotEnabled: false,
      autopilotMode: "full_auto",
      enableAutoStockCruise: false,
      enableFrontierPush: true,
      onlinePostDirectRpc: true,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      cloudEndpointUrl: currentCloudProxyUrl,
      cloudAdminToken: adminToken,
      csvHotFolderDir: hotFolderDir,
    });
    assert(cfgRes.ok && cfgRes.json.ok, `configure workstation failed: ${cfgRes.rawText}`);
    return child;
  }

  const SIM_STYLES = [
    { skuCode: "TZ-SASA-01", name: "天真宝宝·sasa 挂件", productId: "3700000001", skuId: "990001", priceFen: 5800 },
    { skuCode: "TZ-PAPA-01", name: "天真宝宝·papa 桌面摆件", productId: "3700000002", skuId: "990002", priceFen: 6800 },
    { skuCode: "TZ-MOMO-01", name: "天真宝宝·momo 钥匙扣", productId: "3700000003", skuId: "990003", priceFen: 4900 },
  ] as const;

  const SIM_WEAVERS: SimWeaverSpec[] = [
    {
      userId: "usr_simd_w1",
      weaverNo: "ZJ26201",
      realName: "陈清织",
      phone: "13822001001",
      openid: "oid_simd_w1",
      province: "浙江省",
      city: "嘉兴市",
      district: "南湖区",
      detail: "凌公塘路 201 号",
      alias: "D1-ZJ26201-陈清织",
      addressId: "addr_simd_201",
      bagCodes: [],
    },
    {
      userId: "usr_simd_w2",
      weaverNo: "ZJ26202",
      realName: "林婉织",
      phone: "13822001002",
      openid: "oid_simd_w2",
      province: "浙江省",
      city: "杭州市",
      district: "拱墅区",
      detail: "湖墅南路 202 号",
      alias: "D1-ZJ26202-林婉织",
      addressId: "addr_simd_202",
      bagCodes: [],
    },
    {
      userId: "usr_simd_w3",
      weaverNo: "ZJ26203",
      realName: "周晴织",
      phone: "13822001003",
      openid: "oid_simd_w3",
      province: "江苏省",
      city: "苏州市",
      district: "吴中区",
      detail: "东吴北路 203 号",
      alias: "D1-ZJ26203-周晴织",
      addressId: "addr_simd_203",
      bagCodes: [],
    },
    {
      userId: "usr_simd_w4",
      weaverNo: "ZJ26204",
      realName: "许宁织",
      phone: "13822001004",
      openid: "oid_simd_w4",
      province: "江苏省",
      city: "无锡市",
      district: "滨湖区",
      detail: "太湖大道 204 号",
      alias: "D1-ZJ26204-许宁织",
      addressId: "addr_simd_204",
      bagCodes: [],
    },
    {
      userId: "usr_simd_w5",
      weaverNo: "ZJ26205",
      realName: "何柔织",
      phone: "13822001005",
      openid: "oid_simd_w5",
      province: "浙江省",
      city: "宁波市",
      district: "鄞州区",
      detail: "天童南路 205 号",
      alias: "D1-ZJ26205-何柔织",
      addressId: "addr_simd_205",
      bagCodes: [],
    },
  ];

  async function cleanupCloudOrders(externalOrderIds: readonly string[], reason: string): Promise<void> {
    if (externalOrderIds.length === 0) return;
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: externalOrderIds.map((externalOrderId) => ({
        externalOrderId,
        refundStatus: "refunded",
        stage: "confirmed",
        reason,
      })),
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });
  }

  /**
   * Deterministically creates a `ready_to_ship` Doudian package assigned to `targetWeaver`
   * purely via real `/wxtz-api` calls, with `usr_w_live_01` and `usr_w_mp_02` disabled during dispatchTick.
   */
  async function createReadyToShipPackageForWeaver(params: {
    targetWeaver: SimWeaverSpec;
    externalOrderId: string;
    skuCode?: string;
    paidFen?: number;
    province?: string;
    city?: string;
    buyerName?: string;
    buyerPhone?: string;
  }): Promise<{ packageId: string; bagCode: string }> {
    const skuCode = params.skuCode ?? "TZ-SASA-01";
    const paidFen = params.paidFen ?? 5800;
    const province = params.province ?? "浙江省";
    const city = params.city ?? "杭州市";

    const allLiveIds = ["usr_w_live_01", "usr_w_mp_02", ...SIM_WEAVERS.map((w) => w.userId)];
    await Promise.all(
      allLiveIds.map((uid) =>
        cloudInvoke("admin.manageWeaverStatus", {
          userId: uid,
          acceptingOrders: uid === params.targetWeaver.userId,
        }),
      ),
    );

    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [
        {
          externalOrderId: params.externalOrderId,
          skuCode,
          qty: 1,
          paidFen,
          province,
          city,
          maskedName: params.buyerName ?? `买家_${params.externalOrderId.slice(-4)}`,
          maskedPhone: params.buyerPhone ?? `139****${params.externalOrderId.slice(-4)}`,
        },
      ],
      refundRows: [],
      confirmZeroRefundsToday: true,
      doudianShopId: "D1",
      dispatchableAtMs: Date.now() - 120_000,
      autoDispatchNow: false,
    });

    await cloudDevCron("cron.dispatchTick");

    const card = await cloudInvoke<{
      found: boolean;
      packageId?: string;
      packageStatus?: string;
      weaverNo?: string;
    }>("admin.lookupOrderFulfillmentCard", {
      externalOrderId: params.externalOrderId,
    });
    assert(card.found && card.packageId, `Failed to locate package for ${params.externalOrderId}`);
    assert.equal(
      card.packageStatus,
      "offered",
      `Expected package ${card.packageId} (${params.externalOrderId}) to be offered, got ${card.packageStatus}`,
    );
    assert.equal(
      card.weaverNo,
      params.targetWeaver.weaverNo,
      `Expected package ${card.packageId} assigned to ${params.targetWeaver.weaverNo}, got ${card.weaverNo}`,
    );
    const packageId = card.packageId;

    const offerRes = await cloudInvoke<{ status: string }>(
      "weaver.respondOffer",
      { packageId, decision: "accept" },
      { app: "mp-weaver", openid: params.targetWeaver.openid },
    );

    if (offerRes.status === "making") {
      const submitRes = await cloudInvoke<{ reviewId?: string; nextStatus?: string }>(
        "weaver.submitFinishedWork",
        {
          packageId,
          photoSlots: {
            frontOnScaleCard: "cloud://local/front-ok.png",
            sidePlumpness: "cloud://local/side-ok.png",
          },
          imageHashes: [`hash_df_${params.externalOrderId}`, `hash_ds_${params.externalOrderId}`],
        },
        { app: "mp-weaver", openid: params.targetWeaver.openid },
      );

      if (submitRes.nextStatus === "photo_review" && submitRes.reviewId) {
        await cloudInvoke("admin.arbitratePhotoReview", {
          reviewId: submitRes.reviewId,
          approve: true,
        });
      }
    }

    const bagCode = params.targetWeaver.bagCodes.shift();
    assert(bagCode, `No unused bag sticker remaining for ${params.targetWeaver.weaverNo}`);
    const sealRes = await cloudInvoke<{ status: string }>(
      "weaver.sealAndSubmit",
      {
        packageId,
        bagStickerCode: bagCode,
        sealedPhotoFileId: "cloud://local/front-ok.png",
      },
      {
        app: "mp-weaver",
        openid: params.targetWeaver.openid,
        nowUtcMs: yesterdayDaytimeCstMs(),
      },
    );
    assert.equal(sealRes.status, "ready_to_ship", `Expected ready_to_ship after sealAndSubmit, got ${sealRes.status}`);

    await Promise.all(
      SIM_WEAVERS.map((w) =>
        cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: true }),
      ),
    );
    return { packageId, bagCode };
  }

  async function runScenario(id: ScenarioId, name: string, fn: () => Promise<Record<string, unknown>>): Promise<void> {
    if (!selected.has(id)) return;
    const t0 = performance.now();
    try {
      const metrics = await fn();
      const ms = Math.round(performance.now() - t0);
      results.push({ id, name, ok: true, ms, metrics });
      console.log(`[PASS] ${id} ${name} (${ms}ms)`);
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const message = err instanceof Error ? err.message : String(err);
      results.push({ id, name, ok: false, ms, metrics: {}, error: message });
      console.error(`[FAIL] ${id} ${name} (${ms}ms): ${message}`);
    }
  }

  const baseProducts = SIM_STYLES.map((st) =>
    makeTwinProduct({
      productId: st.productId,
      skuId: st.skuId,
      skuCode: st.skuCode,
      title: st.name,
      priceFen: st.priceFen,
      stockNum: 30,
    }),
  );
  const baseAddresses = SIM_WEAVERS.map((w, idx) => makeTwinAddress(w, idx === 0));

  try {
    if (needsLiveStack) {
      console.log(`[bootstrap] Starting Local Doudian Digital Twin on ${TWIN_HOST}:${TWIN_PORT}...`);
      twin = await startDoudianDigitalTwin({ port: TWIN_PORT, host: TWIN_HOST });

      console.log(`[bootstrap] Starting isolated cloud dev-server on ${CLOUD_HOST}:${CLOUD_PORT}...`);
      cloudProc = spawn(
        process.execPath,
        [
          path.join(REPO_ROOT, "scripts/dev-server.ts"),
          "--port", String(CLOUD_PORT),
          "--host", CLOUD_HOST,
          "--data-dir", cloudDataDir,
          "--run-id", "hyper-sim-d",
          "--reset",
          "--mock-ports",
        ],
        {
          cwd: REPO_ROOT,
          stdio: ["ignore", "pipe", "pipe"],
          env: buildIsolatedEnv(process.env, {
            WXTZ_ADMIN_PASSCODE: ADMIN_PASSCODE,
            WXTZ_ADMIN_JWT_SECRET: "wxtz-hyper-sim-d-jwt-secret-2026-min32",
            WXTZ_BANK_CRYPTO_KEY: "wxtz-hyper-sim-d-bank-key-2026-min32",
            WXTZ_INTERNAL_KEY: "wxtz-hyper-sim-d-internal-key-2026",
            WXTZ_OVERRIDE_PATH: wsOverridePath,
            WXTZ_WORKSTATION_TOKEN: wsToken,
          }),
        },
      );
      cloudProc.stdout?.on("data", (buf: Buffer) => pushRingLog(cloudLogs, buf.toString("utf8").trim()));
      cloudProc.stderr?.on("data", (buf: Buffer) => pushRingLog(cloudLogs, `[stderr] ${buf.toString("utf8").trim()}`));
      await waitForHealth(`${cloudDirectOrigin}/health`, `cloud dev-server :${CLOUD_PORT}`, 25_000);

      await cloudLoginFreshAdmin();

      // Configure 24h dispatch window & 0-min cooling for deterministic execution at any CST hour
      await cloudInvoke("admin.updateSettings", {
        dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
        doudian: { driver: "ego_cdp", presaleCoolMin: 0, spotCoolMin: 0 },
      });

      // Clear demo seed ready_to_ship order (`DY_SEED_READY_01`) and disable seed weavers during Doudian dispatch
      await cleanupCloudOrders(["DY_SEED_READY_01"], "Hyper-Sim D baseline cleanup");
      await cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_live_01", acceptingOrders: false });
      await cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: false });

      // Seed 3rd style `TZ-MOMO-01` + bind all 3 styles to Doudian product IDs
      await cloudInvoke("admin.upsertPattern", {
        _id: "pat_momo_01",
        skuCode: "TZ-MOMO-01",
        version: 1,
        status: "approved",
        parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 }] }],
      });
      await cloudInvoke("admin.upsertStyle", {
        _id: "TZ-MOMO-01",
        name: "天真宝宝·momo 钥匙扣",
        standardMin: 75,
        patternId: "pat_momo_01",
        yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }],
        yarnPoolAccrualFen: 350,
        craftFeeFen: 2400,
        weaverShipShareFen: 300,
        status: "active",
      });
      await cloudInvoke("admin.upsertProduct", {
        _id: "prod_momo_mto",
        skuCode: "TZ-MOMO-01",
        saleType: "made_to_order",
        title: "天真宝宝·momo 钥匙扣",
        priceFen: 4900,
        isOnSale: true,
      });
      for (const st of SIM_STYLES) {
        await cloudInvoke("admin.bindStyleDoudianProduct", {
          skuCode: st.skuCode,
          doudianProductId: st.productId,
          autoSyncDoudianStock: true,
        });
      }

      // Seed 5 live weavers on :3899 + bind openids + generate generous bag stickers
      for (const w of SIM_WEAVERS) {
        await cloudInvoke("admin.upsertWeaverProfile", {
          userId: w.userId,
          phone: w.phone,
          realName: w.realName,
          nickname: w.realName,
          weaverNo: w.weaverNo,
          regionCode: "jzh",
          pool: "live",
          shippingMode: "auto_pickup",
          doudianShopId: "D1",
          doudianAddrSyncState: "synced",
          acceptingOrders: true,
          dailyCapacityMin: 720,
          creditScore: 120,
          sendAddress: {
            province: w.province,
            city: w.city,
            district: w.district,
            detail: w.detail,
            contactName: w.realName,
            contactPhone: w.phone,
          },
        });
        await cloudInvoke("auth.login", { phone: w.phone, nickname: w.realName }, { app: "mp-weaver", openid: w.openid });
        const stickers = await cloudInvoke<{ codes: string[] }>("admin.generateBagStickers", {
          weaverId: w.userId,
          qty: 12,
        });
        w.bagCodes.push(...(stickers.codes ?? []));
      }

      cloudProxy = await startCloudProxy(cloudDirectOrigin);
      currentCloudProxyUrl = cloudProxy.url;

      console.log(`[bootstrap] Starting real workstation server on ${WORKSTATION_HOST}:${WORKSTATION_PORT}...`);
      wsProc = await spawnWorkstationProcess();
    }

    // ========================================================================
    // D1 · 5-Weaver Multi-Order + Multi-SKU 1-Stage Pipelined Wave & Mid-Wave Cloud Upload Failure Fail-Closed
    // ========================================================================
    await runScenario("D1", "5-Weaver Multi-Order/SKU Pipelined Wave & Mid-Wave Cloud HTTP 500 Fail-Closed", async () => {
      assert(cloudProxy, "cloudProxy missing");
      await chaosReset();
      cloudProxy.disarm();
      cloudProxy.resetCounts();

      const [w1, w2, w3, w4, w5] = SIM_WEAVERS;
      assert(w1 && w2 && w3 && w4 && w5);

      const oidW1a = makeOrderId(1, 1);
      const oidW1b = makeOrderId(1, 2);
      const oidW2 = makeOrderId(1, 3);
      const oidW3 = makeOrderId(1, 4);
      const oidW4 = makeOrderId(1, 5);
      const oidW5 = makeOrderId(1, 6);
      const allD1OrderIds = [oidW1a, oidW1b, oidW2, oidW3, oidW4, oidW5];

      // W1 has 2 separate ready-to-ship packages across 2 SKUs & 2 different buyer cities
      // (riskLevel="mixed_sku", NOT "collision_high_risk", so full_auto dispatches >=2 orders in 1 batch!)
      await createReadyToShipPackageForWeaver({
        targetWeaver: w1,
        externalOrderId: oidW1a,
        skuCode: "TZ-SASA-01",
        paidFen: 5800,
        province: "浙江省",
        city: "杭州市",
      });
      await createReadyToShipPackageForWeaver({
        targetWeaver: w1,
        externalOrderId: oidW1b,
        skuCode: "TZ-PAPA-01",
        paidFen: 6800,
        province: "上海市",
        city: "上海市",
      });
      await createReadyToShipPackageForWeaver({ targetWeaver: w2, externalOrderId: oidW2, skuCode: "TZ-SASA-01", paidFen: 5800 });
      await createReadyToShipPackageForWeaver({ targetWeaver: w3, externalOrderId: oidW3, skuCode: "TZ-PAPA-01", paidFen: 6800 });
      await createReadyToShipPackageForWeaver({ targetWeaver: w4, externalOrderId: oidW4, skuCode: "TZ-MOMO-01", paidFen: 4900 });
      await createReadyToShipPackageForWeaver({ targetWeaver: w5, externalOrderId: oidW5, skuCode: "TZ-SASA-01", paidFen: 5800 });

      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({ orderId: oidW1a, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800, province: "浙江省", city: "杭州市" }),
          makeTwinOrder({ orderId: oidW1b, skuCode: "TZ-PAPA-01", productId: "3700000002", productName: "天真宝宝·papa 桌面摆件", paidFen: 6800, province: "上海市", city: "上海市" }),
          makeTwinOrder({ orderId: oidW2, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800 }),
          makeTwinOrder({ orderId: oidW3, skuCode: "TZ-PAPA-01", productId: "3700000002", productName: "天真宝宝·papa 桌面摆件", paidFen: 6800 }),
          makeTwinOrder({ orderId: oidW4, skuCode: "TZ-MOMO-01", productId: "3700000003", productName: "天真宝宝·momo 钥匙扣", paidFen: 4900 }),
          makeTwinOrder({ orderId: oidW5, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", paidFen: 5800 }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      // Set parcelDelayBeforeVisible: 1 to stress delayed parcelCenter visibility
      await chaosConfig({ parcelDelayBeforeVisible: 1 });
      await wsApi("POST", "/api/workstation/config", {
        onlinePostDirectRpc: true,
        autopilotMode: "full_auto",
        maxFreightFen: 600,
      });

      // Verify dispatch queue order: W1 (2 pkgs) -> W2 -> W3 -> W4 -> W5
      const qCheck = await cloudInvoke<{ groups: Array<{ weaverId: string; weaverNo: string; unscheduledCommaOrderIds: string }> }>(
        "admin.listDoudianDispatchQueue",
        { doudianShopId: "D1", onlyEligibleNow: true },
      );
      const qWeaverOrder = qCheck.groups.map((g) => g.weaverNo);
      assert.deepEqual(
        qWeaverOrder,
        [w1.weaverNo, w2.weaverNo, w3.weaverNo, w4.weaverNo, w5.weaverNo],
        `Expected deterministic queue order W1..W5, got ${JSON.stringify(qWeaverOrder)}`,
      );

      // Arm loopback cloud proxy to return HTTP 500 when W3's cloud waybill upload fires!
      // (W1 has 2 orders so W1 defers upload to parcelCenter; W2 is 1st single-order upload; W3 is W3's upload right after Twin books W3.)
      let w3UploadFailed500 = false;
      cloudProxy.armRule({
        action: "admin.importDouyinLogistics",
        statusCode: 500,
        once: true,
        match: (body) => {
          const payload = body.payload as { rows?: Array<{ externalOrderId?: string }> } | undefined;
          const rows = Array.isArray(payload?.rows) ? payload.rows : [];
          return rows.some((r) => r.externalOrderId === oidW3);
        },
        responseBody: {
          ok: false,
          code: "INTERNAL_ERROR",
          message: "D1 simulated HTTP 500 during W3 cloud waybill upload",
        },
        onHit: () => {
          w3UploadFailed500 = true;
        },
      });

      // Wave 1: Must abort mid-wave right after W3 books and before W4/W5 submit!
      const wave1Res = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
      });
      cloudProxy.disarm();

      assert(w3UploadFailed500, "Expected loopback cloud proxy to intercept W3 admin.importDouyinLogistics with HTTP 500");
      assert(
        !wave1Res.ok || !wave1Res.json.ok,
        `Expected Wave 1 to fail Fail-Closed on W3 HTTP 500 upload, got HTTP ${wave1Res.status}: ${wave1Res.rawText}`,
      );

      const twinAfterWave1 = await chaosState();
      const bookedOrdersAfterWave1 = new Set(twinAfterWave1.submittedOnlinePosts.flatMap((p) => p.orderIds));
      assert(bookedOrdersAfterWave1.has(oidW1a) && bookedOrdersAfterWave1.has(oidW1b), `Expected W1 multi-order (${oidW1a}, ${oidW1b}) booked in Wave 1`);
      assert(bookedOrdersAfterWave1.has(oidW2), `Expected W2 (${oidW2}) booked in Wave 1`);
      assert(bookedOrdersAfterWave1.has(oidW3), `Expected W3 (${oidW3}) booked in Wave 1`);
      assert(
        !bookedOrdersAfterWave1.has(oidW4) && !bookedOrdersAfterWave1.has(oidW5),
        `CRITICAL: beforeSubmitClick MUST HARD-STOP W4 & W5 after W3 upload HTTP 500! booked=${JSON.stringify([...bookedOrdersAfterWave1])}`,
      );

      // Verify W2 already uploaded to cloud during Wave 1
      const w2CardWave1 = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", {
        externalOrderId: oidW2,
      });
      assert(w2CardWave1.trackingNo, `Expected W2 (${oidW2}) trackingNo already uploaded in Wave 1`);

      // Verify WAL on disk records W3 as `pending_waybill_upload`
      assert(fs.existsSync(wsWalPath), `WAL file missing on disk at ${wsWalPath}`);
      const walWave1 = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as WalEntryRecord[];
      const w3Wal = walWave1.find((e) => e.weaverId === w3.userId && e.status === "pending_waybill_upload");
      assert(
        w3Wal,
        `Expected WAL on disk to record W3 (${w3.userId}) with status='pending_waybill_upload', got ${JSON.stringify(walWave1)}`,
      );

      // Wave 2: Proxy HTTP 500 disarmed -> WAL recovery must recover W3 (& W1 multi-order) with 0 double-booking, then dispatch W4 & W5!
      const wave2Res = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
        mode: "full_auto",
      });
      assert(wave2Res.ok && wave2Res.json.ok, `Wave 2 recovery dispatch failed: ${wave2Res.rawText}`);

      const twinAfterWave2 = await chaosState();
      // Count bookings per orderId across ALL submittedOnlinePosts -> MUST be EXACTLY 1 (ZERO double-booking!)
      const bookingCounts = new Map<string, number>();
      const expectedTrackByOrder = new Map<string, string>();
      for (const post of twinAfterWave2.submittedOnlinePosts) {
        for (let i = 0; i < post.orderIds.length; i++) {
          const oid = post.orderIds[i]!;
          bookingCounts.set(oid, (bookingCounts.get(oid) ?? 0) + 1);
          if (post.trackingNos[i]) {
            expectedTrackByOrder.set(oid, post.trackingNos[i]!);
          }
        }
      }
      for (const oid of allD1OrderIds) {
        const cnt = bookingCounts.get(oid) ?? 0;
        assert.equal(
          cnt,
          1,
          `CRITICAL: Order ${oid} must be booked EXACTLY ONCE (0 double-booking, 0 missed), got count=${cnt}; submittedOnlinePosts=${JSON.stringify(twinAfterWave2.submittedOnlinePosts)}`,
        );
      }

      // Verify ALL 6 orders in cloud have exact per-order trackingNo matching Twin (no positional zipping mismatch!)
      const cloudTracks: Record<string, string> = {};
      for (const oid of allD1OrderIds) {
        const card = await cloudInvoke<{ found: boolean; trackingNo?: string }>(
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: oid },
        );
        const expectedTrack = expectedTrackByOrder.get(oid);
        assert(expectedTrack, `Missing Twin trackingNo for ${oid}`);
        assert.equal(
          card.trackingNo,
          expectedTrack,
          `Cloud trackingNo mismatch for ${oid}: expected ${expectedTrack}, got ${JSON.stringify(card)}`,
        );
        cloudTracks[oid] = card.trackingNo;
      }
      assert.notEqual(
        cloudTracks[oidW1a],
        cloudTracks[oidW1b],
        `W1 multi-order batch must assign distinct trackingNos to ${oidW1a} and ${oidW1b}`,
      );

      // Verify WAL has 0 unfinished checkpoints
      const walWave2 = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as WalEntryRecord[];
      const unfinishedWal = walWave2.filter((e) => e.status === "submitting" || e.status === "pending_waybill_upload");
      assert.equal(
        unfinishedWal.length,
        0,
        `Expected 0 unfinished WAL entries after Wave 2 recovery, got ${JSON.stringify(unfinishedWal)}`,
      );

      await chaosConfig({ parcelDelayBeforeVisible: 0 });
      return {
        wave1SubmittedOrders: [...bookedOrdersAfterWave1],
        w3WalStatusAtAbort: w3Wal.status,
        totalUniqueBookings: bookingCounts.size,
        w1MultiOrderTracks: [cloudTracks[oidW1a], cloudTracks[oidW1b]],
        allSixOrdersExactMatch: true,
      };
    });

    // ========================================================================
    // D2 · Cross-App Full-Loop E2E (`mp-weaver` + 5-Tap Reviewer Blind QC + `mp-buyer` + Workstation + Twin)
    // ========================================================================
    await runScenario("D2", "Cross-App Full-Loop E2E (mp-weaver + Blind QC + mp-buyer + Payout + 0-Drift Ledger)", async () => {
      await chaosReset();
      const [w1, w2] = SIM_WEAVERS;
      assert(w1 && w2);

      const oidD2 = makeOrderId(2, 1);
      let clockAdvanced = false;

      try {
        // 1. Create a brand-new reviewer account & log in via `reviewer.login` (mp-weaver channel, non-self openid w2)
        await cloudInvoke("admin.upsertReviewer", {
          username: "rev_hyper_d2",
          displayName: "盲审专员D2",
          password: "RevD2Password!2026",
          status: "active",
        });
        const revLogin = await cloudInvoke<{ token: string; reviewer: { username: string } }>(
          "reviewer.login",
          { username: "rev_hyper_d2", password: "RevD2Password!2026" },
          { app: "mp-weaver", openid: w2.openid },
        );
        assert(revLogin.token, "reviewer.login missing token");
        const reviewerToken = revLogin.token;

        // 2. Bind bank card to W1 (for bank payout batch) & set W1 creditScore=100 so reviewMode === "required"
        await cloudInvoke(
          "weaver.saveBankCard",
          { realName: w1.realName, bankName: "招商银行嘉兴分行", bankCardNo: "6214830012345678" },
          { app: "mp-weaver", openid: w1.openid },
        );
        await cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: 100, acceptingOrders: true });

        // Isolate dispatch to W1 only
        for (const uid of ["usr_w_live_01", "usr_w_mp_02", ...SIM_WEAVERS.slice(1).map((w) => w.userId)]) {
          await cloudInvoke("admin.manageWeaverStatus", { userId: uid, acceptingOrders: false });
        }

        // 3. Commit Douyin order -> dispatchTick -> W1 accepts -> W1 submits 2-angle QC photos
        await cloudInvoke("admin.commitDouyinCsv", {
          orderRows: [
            {
              externalOrderId: oidD2,
              skuCode: "TZ-SASA-01",
              qty: 1,
              paidFen: 5800,
              province: "浙江省",
              city: "杭州市",
              maskedName: "买家_D2",
              maskedPhone: "139****2001",
            },
          ],
          refundRows: [],
          confirmZeroRefundsToday: true,
          doudianShopId: "D1",
          dispatchableAtMs: Date.now() - 120_000,
          autoDispatchNow: false,
        });
        await cloudDevCron("cron.dispatchTick");

        const offerCard = await cloudInvoke<{ found: boolean; packageId?: string; packageStatus?: string; weaverNo?: string }>(
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: oidD2 },
        );
        assert(offerCard.found && offerCard.packageId && offerCard.packageStatus === "offered", `D2 offer missing: ${JSON.stringify(offerCard)}`);
        assert.equal(offerCard.weaverNo, w1.weaverNo, `D2 order must assign to ${w1.weaverNo}`);
        const d2PackageId = offerCard.packageId;

        await cloudInvoke("weaver.respondOffer", { packageId: d2PackageId, decision: "accept" }, { app: "mp-weaver", openid: w1.openid });

        const qcSubmit = await cloudInvoke<{ reviewId?: string; nextStatus?: string }>(
          "weaver.submitFinishedWork",
          {
            packageId: d2PackageId,
            photoSlots: {
              frontOnScaleCard: "cloud://local/front-ok.png",
              sidePlumpness: "cloud://local/side-ok.png",
            },
            imageHashes: [`hash_d2_f_${oidD2}`, `hash_d2_s_${oidD2}`],
          },
          { app: "mp-weaver", openid: w1.openid },
        );
        assert.equal(qcSubmit.nextStatus, "photo_review", `Expected photo_review for creditScore=100 weaver, got ${JSON.stringify(qcSubmit)}`);
        assert(qcSubmit.reviewId, "Missing reviewId from submitFinishedWork");
        const reviewId = qcSubmit.reviewId;

        // 4. Reviewer Blind QC Guards: blind redaction + <2s dwell guard + reject-without-tag guard + approve
        const blindCard = await cloudInvoke<Record<string, unknown>>(
          "reviewer.getCard",
          { reviewId },
          { app: "mp-weaver", openid: w2.openid, reviewerToken },
        );
        assert(!("weaverId" in blindCard), `Blind QC card MUST redact weaverId, got keys=${Object.keys(blindCard).join(",")}`);

        // Attempt < 2s quick submit -> MUST reject!
        const fastRes = await cloudInvokeRaw(
          "reviewer.decide",
          { reviewId, verdict: "pass", dwellMs: 800 },
          { app: "mp-weaver", openid: w2.openid, reviewerToken },
        );
        assert(
          !fastRes.json.ok && fastRes.json.code === "VALIDATION_ERROR",
          `Expected <2s dwell guard rejection, got ${fastRes.rawText}`,
        );

        await sleep(2100);

        // Attempt reject WITHOUT partTags -> MUST reject!
        const badRejectRes = await cloudInvokeRaw(
          "reviewer.decide",
          { reviewId, verdict: "reject", partTags: [], dwellMs: 2200 },
          { app: "mp-weaver", openid: w2.openid, reviewerToken },
        );
        assert(
          !badRejectRes.json.ok && badRejectRes.json.code === "VALIDATION_ERROR",
          `Expected reject-without-tag guard rejection, got ${badRejectRes.rawText}`,
        );

        // Approve review -> package advances to `awaiting_seal`
        const approveRes = await cloudInvoke<{ reviewStatus: string; verdict: string }>(
          "reviewer.decide",
          { reviewId, verdict: "exquisite", dwellMs: 2400 },
          { app: "mp-weaver", openid: w2.openid, reviewerToken },
        );
        assert.equal(approveRes.reviewStatus, "approved", `Expected approved review, got ${JSON.stringify(approveRes)}`);

        // 5. Weaver seals package -> `ready_to_ship`
        const bagCode = w1.bagCodes.shift();
        assert(bagCode, "W1 missing bag code for D2");
        const sealRes = await cloudInvoke<{ status: string }>(
          "weaver.sealAndSubmit",
          { packageId: d2PackageId, bagStickerCode: bagCode, sealedPhotoFileId: "cloud://local/front-ok.png" },
          { app: "mp-weaver", openid: w1.openid, nowUtcMs: yesterdayDaytimeCstMs() },
        );
        assert.equal(sealRes.status, "ready_to_ship");

        // 6. Workstation :3889 Direct RPC dispatches via Digital Twin
        await chaosSeed({
          products: baseProducts,
          addresses: baseAddresses,
          orders: [
            makeTwinOrder({
              orderId: oidD2,
              skuCode: "TZ-SASA-01",
              productId: "3700000001",
              productName: "天真宝宝·sasa 挂件",
              paidFen: 5800,
            }),
          ],
          aftersales: [],
          parcels: [],
          shippingBills: [],
        });

        await wsApi("POST", "/api/workstation/config", {
          onlinePostDirectRpc: true,
          autopilotMode: "full_auto",
          maxFreightFen: 600,
        });
        const dispRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w1.userId,
        });
        assert(dispRes.ok && dispRes.json.ok && dispRes.json.data, `D2 dispatch failed: ${dispRes.rawText}`);
        assert.equal(dispRes.json.data.dispatchedWeavers, 1, `Expected 1 dispatched weaver in D2: ${JSON.stringify(dispRes.json.data)}`);
        const trackingNo = (dispRes.json.data.details ?? []).find((d) => d.weaverId === w1.userId)?.trackingNos?.[0];
        assert(trackingNo, "D2 dispatch missing trackingNo");

        // 7. Parcel signs off on Twin -> Workstation reconciles pickup + signoff + bill into cloud
        await chaosSeed({
          mode: "replace",
          products: baseProducts,
          addresses: baseAddresses,
          orders: [],
          aftersales: [],
          parcels: [
            makeTwinParcel({
              orderId: oidD2,
              trackingNo,
              pickedUp: true,
              signed: true,
            }),
          ],
          shippingBills: [
            makeTwinBill({ billId: `BILL_D2_${oidD2}`, trackingNo, amountFen: 360 }),
          ],
        });
        const recRes = await wsApi<ParcelsReconcileResult>("POST", "/api/workstation/reconcile");
        assert(recRes.ok && recRes.json.ok, `D2 reconcile failed: ${recRes.rawText}`);

        const signedCard = await cloudInvoke<{ packageStatus?: string; signedAt?: number }>(
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: oidD2 },
        );
        assert.equal(
          signedCard.packageStatus,
          "signed",
          `Expected D2 package signed after reconcile, got ${JSON.stringify(signedCard)}`,
        );

        // 8. Advance cloud clock +8 days -> 7-day settlement accrues ledger for W1
        const advRes = await fetchJson<{ ok: boolean; adminToken?: string; crons?: Record<string, unknown> }>(
          `${cloudDirectOrigin}/__dev/time`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ advanceMs: 8 * 86400_000 }),
          },
        );
        assert(advRes.ok && advRes.json.ok, `dev time advance failed: ${advRes.rawText}`);
        clockAdvanced = true;
        if (advRes.json.adminToken) {
          adminToken = advRes.json.adminToken;
        } else {
          await cloudLoginFreshAdmin();
        }

        const settledCard = await cloudInvoke<{ packageStatus?: string }>(
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: oidD2 },
        );
        assert.equal(
          settledCard.packageStatus,
          "settled_ready",
          `Expected D2 package settled_ready after +8d, got ${JSON.stringify(settledCard)}`,
        );

        // 9. mp-buyer ready-stock purchase + duplicate `idempotencyKey` double-tap guard
        // Enable usr_w_mp_02 (mp pool, holds seeded ready stock for TZ-SASA-01) so ready-stock product is sellable
        await cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: true });
        await cloudInvoke("admin.upsertWeaverProfile", {
          userId: "usr_w_mp_02",
          phone: "13800002222",
          realName: "沈巧手",
          weaverNo: "WV-JZH-002",
          pool: "mp",
          acceptingOrders: true,
          sendAddress: {
            province: "江苏省",
            city: "苏州市",
            district: "吴中区",
            detail: "东吴北路 66 号",
          },
          stockBySku: { "TZ-SASA-01": 3 },
        });

        const buyerOpenid = "oid_simd_buyer_d2";
        await cloudInvoke(
          "auth.login",
          { phone: "13922008801", nickname: "D2买家" },
          { app: "mp-buyer", openid: buyerOpenid },
        );
        const buyerAddr = await cloudInvoke<{ _id: string }>(
          "buyer.saveAddress",
          {
            contactName: "林买家",
            contactPhone: "13922008801",
            province: "浙江省",
            city: "杭州市",
            district: "西湖区",
            detail: "文三路 88 号",
            isDefault: true,
          },
          { app: "mp-buyer", openid: buyerOpenid },
        );
        assert(buyerAddr._id, "buyer.saveAddress missing _id");

        const buyerIdemKey = `idem_buyer_d2_${oidD2}`;
        const ord1 = await cloudInvoke<{ order: { _id: string; totalPaidFen: number }; payment: { _id: string } }>(
          "buyer.createOrder",
          {
            productId: "prod_sasa_ready",
            receiverAddrId: buyerAddr._id,
            qty: 1,
            idempotencyKey: buyerIdemKey,
          },
          { app: "mp-buyer", openid: buyerOpenid },
        );
        const ord2 = await cloudInvoke<{ order: { _id: string; totalPaidFen: number }; payment: { _id: string } }>(
          "buyer.createOrder",
          {
            productId: "prod_sasa_ready",
            receiverAddrId: buyerAddr._id,
            qty: 1,
            idempotencyKey: buyerIdemKey,
          },
          { app: "mp-buyer", openid: buyerOpenid },
        );
        assert.equal(
          ord2.order._id,
          ord1.order._id,
          `CRITICAL: Duplicate idempotencyKey ('${buyerIdemKey}') on buyer.createOrder MUST return the exact same order without double-charging! ord1=${ord1.order._id}, ord2=${ord2.order._id}`,
        );

        // Simulate WeChat Pay success (and replay once to verify idempotent webhook)
        const pay1 = await fetchJson<{ ok: boolean; data?: { packageId: string; alreadyProcessed: boolean } }>(
          `${cloudDirectOrigin}/__dev/simulate-wxpay`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId: ord1.order._id }),
          },
        );
        assert(pay1.ok && pay1.json.ok && pay1.json.data?.packageId, `simulate-wxpay failed: ${pay1.rawText}`);
        const pay2 = await fetchJson<{ ok: boolean; data?: { packageId: string; alreadyProcessed: boolean } }>(
          `${cloudDirectOrigin}/__dev/simulate-wxpay`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId: ord1.order._id }),
          },
        );
        assert(pay2.ok && pay2.json.ok && pay2.json.data?.alreadyProcessed === true, `Replay wxpay must be idempotent: ${pay2.rawText}`);

        // 10. Generate bank payout batch & confirm paid -> assert 0 Fen double-entry ledger drift on persisted db.json!
        const payoutBatch = await cloudInvoke<{
          batchId: string;
          payeeCount: number;
          totalAmountFen: number;
          csvContent: string;
        }>("admin.exportBankPayoutCsv", {});
        assert(payoutBatch.batchId && payoutBatch.payeeCount >= 1 && payoutBatch.totalAmountFen > 0, `Invalid payout batch: ${JSON.stringify(payoutBatch)}`);

        const paidRes = await cloudInvoke<{ paidPayees: number; failedPayees: number; settledPackages: number }>(
          "admin.confirmBankPayoutPaid",
          { batchId: payoutBatch.batchId },
        );
        assert(paidRes.paidPayees >= 1 && paidRes.failedPayees === 0, `confirmBankPayoutPaid failed: ${JSON.stringify(paidRes)}`);

        await cloudDevCron("cron.dailySettleAndReconcile");
        const health = await cloudInvoke<{
          healthy: boolean;
          checks: { ledgerReconcile: { status: string; metrics: { ok: boolean; mismatchCount: number } } };
        }>("admin.systemHealthCheck", {});
        assert.equal(health.checks.ledgerReconcile.metrics.mismatchCount, 0, `systemHealthCheck reported ledger drift: ${JSON.stringify(health)}`);

        // Direct disk verification of persisted `db.json` double-entry ledger parity
        const ledgerAudit = verifyPersistedDoubleEntryLedger(cloudDbFile);
        assert.equal(
          ledgerAudit.unbalancedEntryIds.length,
          0,
          `CRITICAL: Unbalanced double-entry ledger entries in db.json: ${JSON.stringify(ledgerAudit.unbalancedEntryIds)}`,
        );
        assert.equal(
          ledgerAudit.accountDrifts.length,
          0,
          `CRITICAL: Non-zero Fen drift between ledgerEntries and weaverAccounts in db.json: ${JSON.stringify(ledgerAudit.accountDrifts)}`,
        );

        return {
          reviewId,
          trackingNo,
          buyerOrderId: ord1.order._id,
          buyerDoubleTapSameOrder: ord1.order._id === ord2.order._id,
          payoutBatchId: payoutBatch.batchId,
          payoutTotalFen: payoutBatch.totalAmountFen,
          ledgerEntriesVerified: ledgerAudit.ledgerEntryCount,
          ledgerDriftFen: 0,
        };
      } finally {
        if (clockAdvanced) {
          const resetRes = await fetchJson<{ ok: boolean; adminToken?: string }>(`${cloudDirectOrigin}/__dev/time`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ reset: true }),
          });
          if (resetRes.json.adminToken) {
            adminToken = resetRes.json.adminToken;
          } else {
            await cloudLoginFreshAdmin();
          }
          await wsApi("POST", "/api/workstation/config", { cloudAdminToken: adminToken });
        }
        await cloudInvoke("admin.manageWeaverStatus", { userId: w1.userId, creditScore: 120, acceptingOrders: true }).catch(() => {});
        await cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: false }).catch(() => {});
        for (const w of SIM_WEAVERS) {
          await cloudInvoke("admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: true }).catch(() => {});
        }
      }
    });

    // ========================================================================
    // D3 · Real Concurrency Storm on Live `:3889` Workstation + Persistent `ego lite` Session
    // ========================================================================
    await runScenario("D3", "Real Concurrency Storm (7 Concurrent Requests + 2 Frontier WS Pushes)", async () => {
      await chaosReset();
      const w1 = SIM_WEAVERS[0]!;
      const oidStorm = makeOrderId(3, 1);

      await createReadyToShipPackageForWeaver({ targetWeaver: w1, externalOrderId: oidStorm });
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({
            orderId: oidStorm,
            skuCode: "TZ-SASA-01",
            productId: "3700000001",
            productName: "天真宝宝·sasa 挂件",
            paidFen: 5800,
          }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      await wsApi("POST", "/api/workstation/config", {
        autopilotEnabled: true,
        enableFrontierPush: true,
        enableAutoStockCruise: false,
        onlinePostDirectRpc: true,
        autopilotMode: "full_auto",
      });

      const wsLogStartIdx = wsLogs.length;

      try {
        // Ensure browser tab is open on Twin origin before storm
        const preProbe = await wsApi("POST", "/api/workstation/delta-probe");
        assert(preProbe.ok && preProbe.json.ok, `D3 pre-probe failed: ${preProbe.rawText}`);

        const crashRe = /Identifier\s+['"`]?\w+['"`]?\s+has already been declared|SyntaxError|Target closed|session closed|ECONNREFUSED|ego-browser\s+退出码|脚本执行超时/i;

        // Fire ALL 7 requests + 2 Frontier WS pushes simultaneously via Promise.all!
        const [
          disp1,
          disp2,
          disp3,
          sync1,
          sync2,
          reconcile1,
          selfCheck1,
        ] = await Promise.all([
          wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" }),
          wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" }),
          wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", { mode: "full_auto" }),
          wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true }),
          wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true }),
          wsApi("POST", "/api/workstation/reconcile"),
          wsApi("POST", "/api/workstation/self-check", { mode: "light", force: true }),
          chaosWsPush({
            payload: {
              web_floating_notices: [
                {
                  notice_id: `notice_d3_1_${Date.now()}`,
                  title: "新订单提醒",
                  content: "您有 1 笔新的抖店待发货订单",
                  template_code: "new_order",
                  jump_url: "/ffa/morder/order/list",
                },
              ],
            },
          }),
          chaosWsPush({
            payload: {
              "230001": [
                {
                  id: `todo_d3_2_${Date.now()}`,
                  content_struct: JSON.stringify({
                    todo_reminder: {
                      todo_desc: "并发风暴测试待办提醒",
                      todo_num: 3,
                      jump_url: "/ffa/morder/order/list",
                    },
                  }),
                },
              ],
            },
          }),
        ]);

        const allResponses = [
          { label: "dispatch#1", r: disp1 },
          { label: "dispatch#2", r: disp2 },
          { label: "dispatch#3", r: disp3 },
          { label: "sync-orders#1", r: sync1 },
          { label: "sync-orders#2", r: sync2 },
          { label: "reconcile#1", r: reconcile1 },
          { label: "self-check#1", r: selfCheck1 },
        ];

        const unexpectedErrors: string[] = [];
        let okCount = 0;
        let busyRejectCount = 0;
        for (const item of allResponses) {
          const msg = item.r.json.message ?? item.r.rawText;
          if (item.r.ok && item.r.json.ok) {
            okCount++;
          } else if (/工作站正忙/.test(msg)) {
            busyRejectCount++;
          } else {
            unexpectedErrors.push(`${item.label} HTTP ${item.r.status}: ${msg}`);
          }
          if (crashRe.test(msg)) {
            unexpectedErrors.push(`CRASH_SIGNATURE in ${item.label}: ${msg}`);
          }
        }

        // Wait for workstation to settle to idle (in case Frontier wakeup started an async cruise)
        await waitForCondition(
          async () => {
            const st = await wsStatus();
            return !st.running ? st : null;
          },
          { timeoutMs: 25_000, pollMs: 250, label: "Workstation idle after D3 storm" },
        );

        // Inspect workstation process logs and status logs for VM/session crash signatures
        const newWsLogs = wsLogs.slice(wsLogStartIdx);
        const crashLogHits = newWsLogs.filter((line) => crashRe.test(line));
        assert.equal(
          crashLogHits.length,
          0,
          `CRITICAL: ego-browser VM/session crash signatures in workstation logs: ${JSON.stringify(crashLogHits)}`,
        );
        assert.equal(
          unexpectedErrors.length,
          0,
          `CRITICAL: Unexpected errors during 7-way concurrency storm: ${JSON.stringify(unexpectedErrors)}`,
        );
        assert(okCount >= 1, `Expected at least 1 winner in 7-way storm, got okCount=${okCount}, busy=${busyRejectCount}`);

        // Check submittedOnlinePosts for oidStorm right after storm: MUST be <= 1 (NEVER double-booked!)
        let twinState = await chaosState();
        let stormBookings = twinState.submittedOnlinePosts.filter((p) => p.orderIds.includes(oidStorm));
        assert(
          stormBookings.length <= 1,
          `CRITICAL: Concurrency storm DOUBLE-BOOKED ${oidStorm}! count=${stormBookings.length}`,
        );

        // If a non-dispatch request happened to win the single-flight mutex first, execute one clean dispatch now
        let followUpDispatched = false;
        if (stormBookings.length === 0) {
          const followUp = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
            mode: "full_auto",
            singleWeaverId: w1.userId,
          });
          assert(followUp.ok && followUp.json.ok, `Post-storm follow-up dispatch failed: ${followUp.rawText}`);
          followUpDispatched = true;
          twinState = await chaosState();
          stormBookings = twinState.submittedOnlinePosts.filter((p) => p.orderIds.includes(oidStorm));
        }

        assert.equal(
          stormBookings.length,
          1,
          `Expected EXACTLY 1 submittedOnlinePosts entry for ${oidStorm}, got ${stormBookings.length}`,
        );
        const bookedTrack = stormBookings[0]!.trackingNos[0];
        assert(bookedTrack, `Missing trackingNo for ${oidStorm}`);

        const cloudCard = await cloudInvoke<{ found: boolean; trackingNo?: string }>(
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: oidStorm },
        );
        assert.equal(
          cloudCard.trackingNo,
          bookedTrack,
          `Cloud order ${oidStorm} must carry exact 1 waybill ${bookedTrack}, got ${JSON.stringify(cloudCard)}`,
        );

        return {
          stormOkCount: okCount,
          stormBusyRejectCount: busyRejectCount,
          followUpDispatched,
          bookingsForOrder: stormBookings.length,
          trackingNo: bookedTrack,
          crashLogHits: 0,
        };
      } finally {
        await wsApi("POST", "/api/workstation/config", { autopilotEnabled: false });
      }
    });

    // ========================================================================
    // D4 · Address Lifecycle + Duplicate Address Block + 498/500 Capacity Alert + Real Visual Prefill + Lock-1
    // ========================================================================
    await runScenario("D4", "Address Lifecycle + Duplicate Block + 498/500 Alert + Visual Prefill + Lock-1", async () => {
      await chaosReset();
      const w1 = SIM_WEAVERS[0]!;
      const oidD4 = makeOrderId(4, 1);

      await createReadyToShipPackageForWeaver({ targetWeaver: w1, externalOrderId: oidD4 });
      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: [
          makeTwinOrder({
            orderId: oidD4,
            skuCode: "TZ-SASA-01",
            productId: "3700000001",
            productName: "天真宝宝·sasa 挂件",
            paidFen: 5800,
          }),
        ],
        aftersales: [],
        parcels: [],
        shippingBills: [],
      });

      try {
        // 1. Arm duplicateAddressWeaverNo -> BOTH Direct RPC & Visual DOM MUST block with 0 submission!
        await chaosConfig({ duplicateAddressWeaverNo: w1.weaverNo });
        const beforePosts = (await chaosState()).submittedOnlinePosts.length;

        await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true, autopilotMode: "full_auto" });
        const dupRpcRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w1.userId,
        });
        assert(dupRpcRes.ok && dupRpcRes.json.ok && dupRpcRes.json.data, `D4 dup RPC call failed: ${dupRpcRes.rawText}`);
        assert.equal(dupRpcRes.json.data.dispatchedWeavers, 0, "Direct RPC MUST block on duplicate weaver address");
        assert(dupRpcRes.json.data.blockedExceptions >= 1, `Expected blockedExceptions >= 1 on dup RPC: ${JSON.stringify(dupRpcRes.json.data)}`);
        assert.equal((await chaosState()).submittedOnlinePosts.length, beforePosts, "submittedOnlinePosts MUST NOT change on dup RPC");

        await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: false, autopilotMode: "full_auto" });
        const dupDomRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w1.userId,
        });
        assert(dupDomRes.ok && dupDomRes.json.ok && dupDomRes.json.data, `D4 dup DOM call failed: ${dupDomRes.rawText}`);
        assert.equal(dupDomRes.json.data.dispatchedWeavers, 0, "Visual DOM MUST ALSO block on duplicate weaver address");
        assert(dupDomRes.json.data.blockedExceptions >= 1, `Expected blockedExceptions >= 1 on dup DOM: ${JSON.stringify(dupDomRes.json.data)}`);
        assert.equal((await chaosState()).submittedOnlinePosts.length, beforePosts, "submittedOnlinePosts MUST NOT change on dup DOM");

        await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true });

        // 2. Disarm duplicate, arm extraDummyAddressCount: 493 (total 5 + 493 = 498/500 slots) -> self-check MUST warn/fail!
        await chaosConfig({ duplicateAddressWeaverNo: null, extraDummyAddressCount: 493 });
        const capCheckRes = await wsApi<{
          status: string;
          items: Array<{ id: string; status: string; summary: string }>;
        }>("POST", "/api/workstation/self-check", { mode: "light", force: true });
        assert(capCheckRes.ok && capCheckRes.json.ok && capCheckRes.json.data, `D4 498/500 self-check failed: ${capCheckRes.rawText}`);
        const capItem = capCheckRes.json.data.items.find((i) => i.id === "address_book_capacity");
        assert(capItem, `Missing address_book_capacity item in self-check: ${JSON.stringify(capCheckRes.json.data.items)}`);
        assert(
          capItem.status === "warn" || capItem.status === "fail",
          `Expected address_book_capacity warn/fail at 498/500, got ${JSON.stringify(capItem)}`,
        );
        const slotMatch = /(\d+)\/500/.exec(capItem.summary);
        const reportedSlots = slotMatch ? Number(slotMatch[1]) : 0;
        assert(reportedSlots >= 490, `Expected address_book_capacity >= 490/500, got summary='${capItem.summary}'`);

        await chaosConfig({ extraDummyAddressCount: 0 });

        // 3. Real Visual address prefill:
        //    (a) Verify live `:3889` workstation HTTP route `POST /api/workstation/address-sync` (`kind: "prefill_new"`)
        //    (b) Verify exact `dryRunCloseModal: true` readback (`alias`, `contactPhone`, `detail`, `aftersaleRemark === ""`) in real Chromium!
        const prefillAlias = "D1-ZJ26299-预填演练";
        const prefillPhone = "13822001999";
        const prefillDetail = "凌公塘路 299 号 3 单元";
        const smartLine = `${prefillAlias} ${prefillPhone} 浙江省嘉兴市南湖区${prefillDetail}`;

        const wsAddrSyncRes = await wsApi<WeaverAddressSyncResult>("POST", "/api/workstation/address-sync", {
          kind: "prefill_new",
          weaverId: w1.userId,
          weaverNo: "ZJ26299",
          alias: prefillAlias,
          contactPhone: prefillPhone,
          province: "浙江省",
          city: "嘉兴市",
          district: "南湖区",
          detail: prefillDetail,
          smartFillLine: smartLine,
        });
        assert(
          wsAddrSyncRes.ok && wsAddrSyncRes.json.ok && wsAddrSyncRes.json.data?.readyForSmsInput === true,
          `POST /api/workstation/address-sync (prefill_new) failed: ${wsAddrSyncRes.rawText}`,
        );

        // Also run direct `executeAddressModalPrefill` with `dryRunCloseModal: true` to inspect exact readback & modal close
        assert(twin, "twin missing");
        const directTransport = createEgoCliTransport({
          spaceName: EGO_SPACE_NAME,
          doudianOrigin: twin.origin,
          persistentSession: true,
        });
        const dryPrefill = await directTransport.executeAddressModalPrefill({
          input: {
            alias: prefillAlias,
            contactPhone: prefillPhone,
            province: "浙江省",
            city: "嘉兴市",
            district: "南湖区",
            detail: prefillDetail,
            smartFillLine: smartLine,
            dryRunCloseModal: true,
          },
          locators: loadEffectiveLocators().writers.addressModal,
        });
        assert.equal(dryPrefill.ok, true, `executeAddressModalPrefill (dryRunCloseModal: true) failed: ${JSON.stringify(dryPrefill)}`);
        assert.equal(dryPrefill.readback?.alias, prefillAlias, `Readback alias mismatch: ${JSON.stringify(dryPrefill.readback)}`);
        assert.equal(dryPrefill.readback?.contactPhone, prefillPhone, `Readback phone mismatch: ${JSON.stringify(dryPrefill.readback)}`);
        assert.equal(dryPrefill.readback?.detail, prefillDetail, `Readback detail mismatch: ${JSON.stringify(dryPrefill.readback)}`);
        assert.equal(
          dryPrefill.readback?.aftersaleRemark,
          "",
          `CRITICAL: aftersaleRemark MUST be empty string ("") to protect weaver privacy, got ${JSON.stringify(dryPrefill.readback)}`,
        );

        // Verify 3-lock delete preflight ALSO rejects deleting W1 while in-flight package exists
        const del3LocksRes = await wsApi<WeaverAddressSyncResult>("POST", "/api/workstation/address-sync", {
          kind: "verify_delete_3locks",
          weaverId: w1.userId,
          weaverNo: w1.weaverNo,
        });
        assert(
          del3LocksRes.ok && del3LocksRes.json.ok && del3LocksRes.json.data?.safeToDelete === false,
          `Expected verify_delete_3locks safeToDelete=false while in-flight package active, got ${del3LocksRes.rawText}`,
        );

        // 4. Verify Lock-1 on Cloud: while W1 has active in-flight Douyin package (`oidD4`),
        //    mutating W1's `sendAddress` OR demoting `pool: "mp"` MUST be rejected!
        const lock1AddrMutate = await cloudInvokeRaw("admin.upsertWeaverProfile", {
          userId: w1.userId,
          phone: w1.phone,
          realName: w1.realName,
          weaverNo: w1.weaverNo,
          pool: "live",
          doudianShopId: "D1",
          doudianAddrSyncState: "synced",
          sendAddress: {
            province: w1.province,
            city: w1.city,
            district: w1.district,
            detail: "非法改址测试 999 号",
          },
        });
        assert(
          !lock1AddrMutate.json.ok,
          `CRITICAL Lock-1 breach: admin.upsertWeaverProfile allowed mutating synced sendAddress with active in-flight package! ${lock1AddrMutate.rawText}`,
        );

        const lock1Demote = await cloudInvokeRaw("admin.upsertWeaverProfile", {
          userId: w1.userId,
          phone: w1.phone,
          realName: w1.realName,
          weaverNo: w1.weaverNo,
          pool: "mp",
          sendAddress: {
            province: w1.province,
            city: w1.city,
            district: w1.district,
            detail: w1.detail,
          },
        });
        assert(
          !lock1Demote.json.ok,
          `CRITICAL Lock-1 breach: admin.upsertWeaverProfile allowed demoting pool='mp' with active in-flight package! ${lock1Demote.rawText}`,
        );

        return {
          dupBlockedRpc: true,
          dupBlockedDom: true,
          capacityStatus: capItem.status,
          capacityReportedSlots: reportedSlots,
          prefillReadback: dryPrefill.readback,
          delete3LocksBlocked: true,
          lock1AddressMutateRejectedCode: lock1AddrMutate.json.code,
          lock1PoolDemoteRejectedCode: lock1Demote.json.code,
        };
      } finally {
        await chaosConfig({ duplicateAddressWeaverNo: null, extraDummyAddressCount: 0 });
        await wsApi("POST", "/api/workstation/config", { onlinePostDirectRpc: true });
        await cleanupCloudOrders([oidD4], "D4 fixture cleanup");
      }
    });

    // ========================================================================
    // D5 · Direct RPC Partial Batch Failure + Carrier Compliance Notice + Over-Budget Freight + RPC 500 Fail-Closed
    // ========================================================================
    await runScenario("D5", "Partial Batch Fail + Carrier Compliance Notice + Over-Budget Freight + RPC 500 Fail-Closed", async () => {
      await chaosReset();
      const [w1, w2, w3, w4] = SIM_WEAVERS;
      assert(w1 && w2 && w3 && w4);

      const oidOk = makeOrderId(5, 1);
      const oidFail = makeOrderId(5, 2);
      const oidNotice = makeOrderId(5, 3);
      const oidFreight = makeOrderId(5, 4);
      const oidRpc500 = makeOrderId(5, 5);

      await wsApi("POST", "/api/workstation/config", {
        onlinePostDirectRpc: true,
        autopilotMode: "full_auto",
        maxFreightFen: 600,
      });

      try {
        // --- Part 1: Partial batch failure (`oidOk` succeeds, `oidFail` fails) ---
        await createReadyToShipPackageForWeaver({
          targetWeaver: w1,
          externalOrderId: oidOk,
          skuCode: "TZ-SASA-01",
          province: "浙江省",
          city: "杭州市",
        });
        await createReadyToShipPackageForWeaver({
          targetWeaver: w1,
          externalOrderId: oidFail,
          skuCode: "TZ-SASA-01",
          province: "江苏省",
          city: "苏州市",
        });
        await chaosSeed({
          products: baseProducts,
          addresses: baseAddresses,
          orders: [
            makeTwinOrder({ orderId: oidOk, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", province: "浙江省", city: "杭州市" }),
            makeTwinOrder({ orderId: oidFail, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件", province: "江苏省", city: "苏州市" }),
          ],
          aftersales: [],
          parcels: [],
          shippingBills: [],
        });
        await chaosConfig({ partialSubmitFailOrderIds: [oidFail] });

        const partRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w1.userId,
        });
        assert(partRes.ok && partRes.json.ok && partRes.json.data, `D5 partial-batch call failed: ${partRes.rawText}`);

        const twinPart = await chaosState();
        const partBookedOrderIds = new Set(twinPart.submittedOnlinePosts.flatMap((p) => p.orderIds));
        assert(
          partBookedOrderIds.has(oidOk),
          `Expected partial-batch ok order ${oidOk} to be booked on Twin; partRes=${JSON.stringify(partRes.json.data)}`,
        );
        assert(!partBookedOrderIds.has(oidFail), `Expected partial-batch failed order ${oidFail} NOT in submittedOnlinePosts`);

        const cardOk = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", { externalOrderId: oidOk });
        const cardFail = await cloudInvoke<{ trackingNo?: string; packageStatus?: string }>(
          "admin.lookupOrderFulfillmentCard",
          { externalOrderId: oidFail },
        );
        assert(cardOk.trackingNo, `CRITICAL: Partial-batch succeeded order ${oidOk} MUST be uploaded to cloud! got ${JSON.stringify(cardOk)}`);
        assert(
          !cardFail.trackingNo && cardFail.packageStatus === "ready_to_ship",
          `CRITICAL: Partial-batch failed order ${oidFail} MUST NOT be marked shipped or assigned a trackingNo! got ${JSON.stringify(cardFail)}`,
        );

        // Disarm partialSubmitFailOrderIds and let the NEXT wave + reconcile recover naturally
        // (NEVER manually edit/delete entries from dispatch-wal.json!)
        await chaosConfig({ partialSubmitFailOrderIds: [] });

        const recoveryWaveRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w1.userId,
        });
        assert(
          recoveryWaveRes.ok && recoveryWaveRes.json.ok && recoveryWaveRes.json.data,
          `D5 natural partial-batch recovery wave failed: ${recoveryWaveRes.rawText}`,
        );
        const recAfterPartial = await wsApi("POST", "/api/workstation/reconcile");
        assert(recAfterPartial.ok && recAfterPartial.json.ok, `D5 post-partial reconcile failed: ${recAfterPartial.rawText}`);

        // Assert 0 duplicate waybills on Twin and clean state convergence across both orders & WAL
        const twinAfterNaturalRecovery = await chaosState();
        const bookedCountByOrder = new Map<string, number>();
        for (const post of twinAfterNaturalRecovery.submittedOnlinePosts) {
          for (const oid of post.orderIds) {
            bookedCountByOrder.set(oid, (bookedCountByOrder.get(oid) ?? 0) + 1);
          }
        }
        assert.equal(
          bookedCountByOrder.get(oidOk) ?? 0,
          1,
          `CRITICAL: Natural recovery MUST NOT double-book ${oidOk}! count=${bookedCountByOrder.get(oidOk) ?? 0}`,
        );
        assert.equal(
          bookedCountByOrder.get(oidFail) ?? 0,
          1,
          `Expected previously failed ${oidFail} to be booked exactly once on natural recovery wave, got count=${bookedCountByOrder.get(oidFail) ?? 0}`,
        );

        const cardOkAfterRecovery = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", {
          externalOrderId: oidOk,
        });
        const cardFailAfterRecovery = await cloudInvoke<{ trackingNo?: string }>("admin.lookupOrderFulfillmentCard", {
          externalOrderId: oidFail,
        });
        assert.equal(
          cardOkAfterRecovery.trackingNo,
          cardOk.trackingNo,
          `Expected ${oidOk} trackingNo to stay unchanged (${cardOk.trackingNo}), got ${cardOkAfterRecovery.trackingNo}`,
        );
        assert(
          cardFailAfterRecovery.trackingNo,
          `Expected ${oidFail} to converge with a trackingNo after natural recovery wave, got ${JSON.stringify(cardFailAfterRecovery)}`,
        );

        const unfinishedWalCount = fs.existsSync(wsWalPath)
          ? (JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as WalEntryRecord[]).filter(
              (e) => e.status === "submitting" || e.status === "pending_waybill_upload",
            ).length
          : 0;
        assert.equal(
          unfinishedWalCount,
          0,
          `Expected natural recovery to leave 0 unfinished WAL checkpoints, got ${unfinishedWalCount}`,
        );

        // --- Part 2: Carrier Compliance Notice ---
        await createReadyToShipPackageForWeaver({ targetWeaver: w2, externalOrderId: oidNotice });
        await chaosSeed({
          mode: "merge",
          orders: [
            makeTwinOrder({ orderId: oidNotice, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          ],
        });
        await chaosConfig({
          carrierMatchNoticeByOrderId: {
            [oidNotice]: "该订单承诺顺丰包邮，韵达不满足承诺",
          },
        });
        const postsBeforeNotice = (await chaosState()).submittedOnlinePosts.length;
        const noticeRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w2.userId,
        });
        assert(noticeRes.ok && noticeRes.json.ok && noticeRes.json.data, `D5 carrier-notice call failed: ${noticeRes.rawText}`);
        assert.equal(noticeRes.json.data.dispatchedWeavers, 0, "Carrier compliance notice MUST block with 0 submission");
        assert(noticeRes.json.data.blockedExceptions >= 1, `Expected blockedExceptions >= 1 on carrier notice: ${JSON.stringify(noticeRes.json.data)}`);
        assert.equal((await chaosState()).submittedOnlinePosts.length, postsBeforeNotice, "submittedOnlinePosts MUST NOT increment on carrier notice");

        await chaosConfig({ carrierMatchNoticeByOrderId: null });
        await cleanupCloudOrders([oidNotice], "D5 carrier-notice cleanup");

        // --- Part 3: Over-Budget Freight (`950 > 600`) ---
        await createReadyToShipPackageForWeaver({ targetWeaver: w3, externalOrderId: oidFreight });
        await chaosSeed({
          mode: "merge",
          orders: [
            makeTwinOrder({ orderId: oidFreight, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          ],
        });
        await chaosConfig({
          carrierQuotes: {
            yunda: { name: "韵达快递", costFen: 950 },
            zhongtong: { name: "中通快递", costFen: 980 },
            jd: { name: "京东物流", costFen: 1200 },
          },
        });
        const postsBeforeFreight = (await chaosState()).submittedOnlinePosts.length;
        const freightRes = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w3.userId,
        });
        assert(freightRes.ok && freightRes.json.ok && freightRes.json.data, `D5 over-budget freight call failed: ${freightRes.rawText}`);
        assert.equal(freightRes.json.data.dispatchedWeavers, 0, "Over-budget freight (950 > 600) MUST block with 0 submission");
        assert(freightRes.json.data.blockedExceptions >= 1, `Expected blockedExceptions >= 1 on over-budget freight: ${JSON.stringify(freightRes.json.data)}`);
        assert.equal((await chaosState()).submittedOnlinePosts.length, postsBeforeFreight, "submittedOnlinePosts MUST NOT increment on over-budget freight");

        await chaosConfig({ carrierQuotes: null });
        await cleanupCloudOrders([oidFreight], "D5 freight cleanup");

        // --- Part 4: Upstream RPC HTTP 500 Fail-Closed (MUST NOT fall through to DOM and ship blindly!) ---
        await createReadyToShipPackageForWeaver({ targetWeaver: w4, externalOrderId: oidRpc500 });
        await chaosSeed({
          mode: "merge",
          orders: [
            makeTwinOrder({ orderId: oidRpc500, skuCode: "TZ-SASA-01", productId: "3700000001", productName: "天真宝宝·sasa 挂件" }),
          ],
        });
        await chaosConfig({ rpcErrorOnPath: "/api/order/get_online_send_express_info" });
        const postsBeforeRpc500 = (await chaosState()).submittedOnlinePosts.length;
        const rpc500Res = await wsApi<DispatchWaveApiData>("POST", "/api/workstation/dispatch", {
          mode: "full_auto",
          singleWeaverId: w4.userId,
        });
        // Either HTTP 500 error OR HTTP 200 with dispatchedWeavers=0 & blockedExceptions>=1 is Fail-Closed,
        // AS LONG AS 0 submissions occurred on Twin!
        if (rpc500Res.ok && rpc500Res.json.ok && rpc500Res.json.data) {
          assert.equal(
            rpc500Res.json.data.dispatchedWeavers,
            0,
            `CRITICAL: RPC 500 on get_online_send_express_info MUST Fail-Closed (0 dispatched), got ${JSON.stringify(rpc500Res.json.data)}`,
          );
          assert(rpc500Res.json.data.blockedExceptions >= 1, "Expected blockedExceptions >= 1 on RPC 500");
        }
        const twinAfterRpc500 = await chaosState();
        assert.equal(
          twinAfterRpc500.submittedOnlinePosts.length,
          postsBeforeRpc500,
          `CRITICAL: RPC 500 MUST NOT fall through to DOM and book ${oidRpc500} blindly!`,
        );

        return {
          partialOkTrackingNo: cardOk.trackingNo,
          partialFailNotShippedInitially: !cardFail.trackingNo,
          partialFailRecoveredTrackingNo: cardFailAfterRecovery.trackingNo,
          oidOkBookedCount: bookedCountByOrder.get(oidOk) ?? 0,
          oidFailBookedCount: bookedCountByOrder.get(oidFail) ?? 0,
          unfinishedWalAfterNaturalRecovery: unfinishedWalCount,
          carrierNoticeBlocked: true,
          overBudgetFreightBlocked: true,
          rpc500FailClosed: true,
        };
      } finally {
        await chaosConfig({
          partialSubmitFailOrderIds: [],
          carrierMatchNoticeByOrderId: null,
          carrierQuotes: null,
          rpcErrorOnPath: null,
        });
        await cleanupCloudOrders([oidFail, oidNotice, oidFreight, oidRpc500], "D5 final cleanup");
      }
    });

    // ========================================================================
    // D6 · Clock/Timezone & Scheduled Autopilot Boundary Torture (In-Process)
    // ========================================================================
    await runScenario("D6", "Clock/Timezone CST Daily Schedule & RiskPause Boundary Torture", async () => {
      return runD6ClockAndScheduleTorture();
    });

    // ========================================================================
    // D7 · All-4-Jump Zero-Click Export Center + Partial `.crdownload`/`.tmp` Safety + 3-Min Cooldown
    // ========================================================================
    await runScenario("D7", "All-4-Jump Zero-Click Export + .crdownload/.tmp Safety + Cooldown + SHA-256 Dedup", async () => {
      await chaosReset();

      const d7Orders = Array.from({ length: 4 }, (_, i) => {
        const st = SIM_STYLES[i % SIM_STYLES.length]!;
        return makeTwinOrder({
          orderId: makeOrderId(7, i + 1),
          skuCode: st.skuCode,
          productId: st.productId,
          productName: st.name,
          paidFen: st.priceFen,
        });
      });
      const d7OidParcel = d7Orders[0]!.shop_order_id;
      const d7OidBareRejected = d7Orders[2]!.shop_order_id;
      const d7OidAftersale = d7Orders[3]!.shop_order_id;
      const d7Track = "YD770070001001";

      await chaosSeed({
        products: baseProducts,
        addresses: baseAddresses,
        orders: d7Orders,
        aftersales: [
          makeTwinAftersale({
            aftersaleId: "AS_D7_01",
            orderId: d7OidAftersale,
            statusCode: 6,
            statusText: "待商家处理",
          }),
          makeTwinAftersale({
            aftersaleId: "AS_D7_02",
            orderId: d7OidBareRejected,
            statusCode: 27,
            statusText: "商家已拒绝",
            reason: "已按要求制作",
          }),
        ],
        parcels: [
          makeTwinParcel({
            orderId: d7OidParcel,
            trackingNo: d7Track,
            pickedUp: true,
          }),
        ],
        shippingBills: [
          makeTwinBill({
            billId: "BILL_D7_01",
            trackingNo: d7Track,
            amountFen: 410,
          }),
        ],
      });

      // Drop half-written `.crdownload` and `.tmp` temp files into hotFolderDir!
      const crdownloadPath = path.join(hotFolderDir, "orders_downloading.xlsx.crdownload");
      const tmpPartPath = path.join(hotFolderDir, "temp_part.tmp");
      fs.writeFileSync(crdownloadPath, Buffer.from("PK\x03\x04PARTIAL_INCOMPLETE_BYTES_NOT_FINISHED"));
      fs.writeFileSync(tmpPartPath, Buffer.from("incomplete csv line,123"));

      type ExportTriggerApiData = {
        ok: boolean;
        reportKind: string;
        status: string;
        verifyType?: string;
        taskId?: string;
        fileName?: string;
        savedPath?: string;
        reason?: string;
      };
      type HotFolderScanData = {
        scannedFiles: number;
        skippedDuplicateFiles: number;
        ingestedFiles: Array<{ fileName: string; sha256: string; kind: string; rowCount: number }>;
        deferredUnpairedOrders: Array<{ fileName: string; sha256: string; rowCount: number; reason: string }>;
        errors: string[];
        committedOrders: number;
        committedRefunds: number;
        committedLogistics: number;
        committedBills: number;
      };

      const processedDir = path.join(hotFolderDir, "processed");
      const readExportedFile = (savedPath: string): { base: string; bytes: Buffer } => {
        const base = path.basename(savedPath);
        const realPath = fs.existsSync(savedPath) ? savedPath : path.join(processedDir, base);
        assert(fs.existsSync(realPath), `Exported file missing at ${savedPath} or ${path.join(processedDir, base)}`);
        const bytes = fs.readFileSync(realPath);
        assert(bytes.length > 0, `Exported file ${base} is empty`);
        return { base, bytes };
      };

      try {
        // Step 0: Server-side exportGate.cooldown on Call #1 (BEFORE any local workstation cooldown exists!)
        await chaosConfig({
          exportGate: {
            reportKind: "orders",
            cooldown: true,
            message: "导出操作过于频繁，3分钟内只能导出一次，请稍后再试",
          },
        });
        const auditLenBeforeServerCooldown = (await chaosState()).auditLog.length;
        const expServerCooldown = await wsApi<ExportTriggerApiData>("POST", "/api/workstation/export/trigger", {
          reportKind: "orders",
          lookbackDays: 7,
        });
        assert(
          expServerCooldown.ok && expServerCooldown.json.ok && expServerCooldown.json.data,
          `server-side cooldown HTTP failed: ${expServerCooldown.rawText}`,
        );
        assert.equal(expServerCooldown.json.data.ok, false, "Server-side cooldown must return ok=false");
        assert.equal(
          expServerCooldown.json.data.status,
          "cooldown",
          `Expected server-side cooldown status='cooldown', got ${JSON.stringify(expServerCooldown.json.data)}`,
        );
        assert.equal(
          expServerCooldown.json.data.verifyType,
          "cooldown",
          `Expected server-side cooldown verifyType='cooldown' (not local cache), got ${JSON.stringify(expServerCooldown.json.data)}`,
        );
        const serverCooldownHits = (await chaosState()).auditLog
          .slice(auditLenBeforeServerCooldown)
          .filter((e) => e.pathname === "/order/torder/checkIsAllowExport" && e.note === "export_gate_blocked");
        assert(
          serverCooldownHits.length >= 1,
          `Expected Twin /order/torder/checkIsAllowExport to return server-side export_gate_blocked on Call #1`,
        );

        // Reset local exportCooldownUntil cleanly before running all-4-jump dirty export + asyncPolls verification
        await terminateProcess(wsProc, `workstation :${WORKSTATION_PORT}`);
        if (fs.existsSync(wsStatePath)) {
          try {
            const stJson = JSON.parse(fs.readFileSync(wsStatePath, "utf8")) as Record<string, unknown>;
            delete stJson.exportCooldownUntil;
            fs.writeFileSync(wsStatePath, JSON.stringify(stJson, null, 2), "utf8");
          } catch {}
        }
        wsProc = await spawnWorkstationProcess();

        // Enable dirtyExportFixtures (40-col order CSV + trailing 合计 row + bare 商家已拒绝) + asyncPolls: 2 (status 1 -> 2)
        await chaosConfig({
          dirtyExportFixtures: true,
          exportGate: {
            reportKind: "orders",
            asyncPolls: 2,
          },
        });

        // Jump 1: orders (multi-poll status: 1 -> 2, dirty 40-col CSV + trailing 合计 row, defers unpaired & ignores .crdownload/.tmp)
        const auditLenBeforeOrdersExport = (await chaosState()).auditLog.length;
        const expOrders = await wsApi<ExportTriggerApiData>("POST", "/api/workstation/export/trigger", {
          reportKind: "orders",
          lookbackDays: 7,
        });
        assert(expOrders.ok && expOrders.json.ok && expOrders.json.data, `orders export HTTP failed: ${expOrders.rawText}`);
        assert.equal(expOrders.json.data.status, "downloaded", `orders export status=${JSON.stringify(expOrders.json.data)}`);
        assert(expOrders.json.data.savedPath, "orders export missing savedPath");

        const orderStatusPolls = (await chaosState()).auditLog
          .slice(auditLenBeforeOrdersExport)
          .filter((e) => e.pathname === "/order/torder/queryDownloadStatus");
        assert(
          orderStatusPolls.length >= 2,
          `Expected multi-poll queryDownloadStatus (>= 2 polls for asyncPolls=2, status 1 -> 2), got ${orderStatusPolls.length}`,
        );

        const stAfterOrders = await wsStatus();
        assert.equal(stAfterOrders.lastHotFolderScan?.errors.length, 0, `errors after orders export: ${JSON.stringify(stAfterOrders.lastHotFolderScan?.errors)}`);
        assert(
          (stAfterOrders.lastHotFolderScan?.deferredUnpairedOrders.length ?? 0) >= 1,
          `Expected orders export deferred until aftersales arrives, got ${JSON.stringify(stAfterOrders.lastHotFolderScan)}`,
        );

        // Jump 2: aftersales (dirty fixture incl. bare 商家已拒绝) -> pairs with deferred 40-col orders CSV & commits BOTH atomically!
        const expAfter = await wsApi<ExportTriggerApiData>("POST", "/api/workstation/export/trigger", {
          reportKind: "aftersales",
          lookbackDays: 7,
        });
        assert(expAfter.ok && expAfter.json.ok && expAfter.json.data, `aftersales export HTTP failed: ${expAfter.rawText}`);
        assert.equal(expAfter.json.data.status, "downloaded", `aftersales export status=${JSON.stringify(expAfter.json.data)}`);
        assert(expAfter.json.data.savedPath, "aftersales export missing savedPath");

        const stAfterPair = await wsStatus();
        assert.equal(stAfterPair.lastHotFolderScan?.errors.length, 0, `errors after orders+aftersales pair: ${JSON.stringify(stAfterPair.lastHotFolderScan?.errors)}`);
        assert(
          (stAfterPair.lastHotFolderScan?.committedOrders ?? 0) >= 4,
          `Expected >= 4 committedOrders after 40-col orders+aftersales pair, got ${JSON.stringify(stAfterPair.lastHotFolderScan)}`,
        );
        assert(
          (stAfterPair.lastHotFolderScan?.committedRefunds ?? 0) >= 2,
          `Expected >= 2 committedRefunds (待商家处理 + bare 商家已拒绝 kept active), got ${JSON.stringify(stAfterPair.lastHotFolderScan)}`,
        );

        // Rapid 2nd trigger of `aftersales` MUST return local `status: "cooldown"` without hitting Twin!
        const expAfterCooldown = await wsApi<ExportTriggerApiData>("POST", "/api/workstation/export/trigger", {
          reportKind: "aftersales",
          lookbackDays: 7,
        });
        assert(expAfterCooldown.ok && expAfterCooldown.json.ok && expAfterCooldown.json.data, `aftersales cooldown HTTP failed: ${expAfterCooldown.rawText}`);
        assert.equal(expAfterCooldown.json.data.ok, false, "Local cooldown export trigger must return ok=false");
        assert.equal(
          expAfterCooldown.json.data.status,
          "cooldown",
          `Expected rapid 2nd aftersales export to return status='cooldown', got ${JSON.stringify(expAfterCooldown.json.data)}`,
        );

        // Jump 3: parcels -> downloads DEFLATE .xlsx & ingests logistics
        const expParcels = await wsApi<ExportTriggerApiData>("POST", "/api/workstation/export/trigger", {
          reportKind: "parcels",
          lookbackDays: 7,
        });
        assert(expParcels.ok && expParcels.json.ok && expParcels.json.data, `parcels export HTTP failed: ${expParcels.rawText}`);
        assert.equal(expParcels.json.data.status, "downloaded", `parcels export status=${JSON.stringify(expParcels.json.data)}`);
        assert(expParcels.json.data.savedPath, "parcels export missing savedPath");

        const stAfterParcels = await wsStatus();
        assert.equal(stAfterParcels.lastHotFolderScan?.errors.length, 0, `errors after parcels export: ${JSON.stringify(stAfterParcels.lastHotFolderScan?.errors)}`);
        assert(
          (stAfterParcels.lastHotFolderScan?.committedLogistics ?? 0) >= 1,
          `Expected >= 1 committedLogistics after parcels export, got ${JSON.stringify(stAfterParcels.lastHotFolderScan)}`,
        );

        // Jump 4: shipping_bills -> downloads & ingests bills
        const expBills = await wsApi<ExportTriggerApiData>("POST", "/api/workstation/export/trigger", {
          reportKind: "shipping_bills",
          lookbackDays: 7,
        });
        assert(expBills.ok && expBills.json.ok && expBills.json.data, `shipping_bills export HTTP failed: ${expBills.rawText}`);
        assert.equal(expBills.json.data.status, "downloaded", `shipping_bills export status=${JSON.stringify(expBills.json.data)}`);
        assert(expBills.json.data.savedPath, "shipping_bills export missing savedPath");

        const stAfterBills = await wsStatus();
        assert.equal(stAfterBills.lastHotFolderScan?.errors.length, 0, `errors after shipping_bills export: ${JSON.stringify(stAfterBills.lastHotFolderScan?.errors)}`);
        assert(
          (stAfterBills.lastHotFolderScan?.committedBills ?? 0) >= 1,
          `Expected >= 1 committedBills after shipping_bills export, got ${JSON.stringify(stAfterBills.lastHotFolderScan)}`,
        );

        // Re-drop all 4 exported files alongside `.crdownload` and `.tmp`, then call `POST /api/workstation/csv-hotfolder/scan`:
        // Verify `.crdownload`/`.tmp` cleanly ignored (0 errors!) and ALL 4 skipped via SHA-256!
        const f1 = readExportedFile(expOrders.json.data.savedPath);
        const f2 = readExportedFile(expAfter.json.data.savedPath);
        const f3 = readExportedFile(expParcels.json.data.savedPath);
        const f4 = readExportedFile(expBills.json.data.savedPath);
        for (const f of [f1, f2, f3, f4]) {
          fs.writeFileSync(path.join(hotFolderDir, f.base), f.bytes);
        }

        const rescan = await wsApi<HotFolderScanData>("POST", "/api/workstation/csv-hotfolder/scan");
        assert(rescan.ok && rescan.json.ok && rescan.json.data, `D7 rescan failed: ${rescan.rawText}`);
        assert.equal(rescan.json.data.errors.length, 0, `Expected 0 errors with .crdownload/.tmp present, got ${JSON.stringify(rescan.json.data.errors)}`);
        assert.equal(
          rescan.json.data.skippedDuplicateFiles,
          4,
          `Expected SHA-256 dedup to skip all 4 re-dropped files, got ${JSON.stringify(rescan.json.data)}`,
        );
        assert.equal(rescan.json.data.committedOrders, 0);
        assert.equal(rescan.json.data.committedRefunds, 0);
        assert.equal(rescan.json.data.committedLogistics, 0);
        assert.equal(rescan.json.data.committedBills, 0);
        assert(fs.existsSync(crdownloadPath) && fs.existsSync(tmpPartPath), ".crdownload and .tmp files must remain untouched");

        return {
          exportedFiles: [f1.base, f2.base, f3.base, f4.base],
          serverCooldownVerified: true,
          serverCooldownVerifyType: expServerCooldown.json.data.verifyType,
          dirtyExportFixturesEnabled: true,
          ordersAsyncStatusPolls: orderStatusPolls.length,
          committedOrders: stAfterPair.lastHotFolderScan?.committedOrders ?? 0,
          committedRefunds: stAfterPair.lastHotFolderScan?.committedRefunds ?? 0,
          aftersalesLocalCooldownStatus: expAfterCooldown.json.data.status,
          rescanSkippedDuplicateFiles: rescan.json.data.skippedDuplicateFiles,
          tempFilesIgnoredWithZeroErrors: true,
        };
      } finally {
        await chaosConfig({ exportGate: null, dirtyExportFixtures: false }).catch(() => {});
        try { fs.rmSync(crdownloadPath, { force: true }); } catch {}
        try { fs.rmSync(tmpPartPath, { force: true }); } catch {}
        await cleanupCloudOrders(d7Orders.map((o) => o.shop_order_id), "D7 export cleanup");
      }
    });

    // ========================================================================
    // D8 · Security & Boundary Attack Matrix (Live against `:3889` & `:3899`)
    // ========================================================================
    await runScenario("D8", "Security & Boundary Attack Matrix (Origin / Token / WS / MP-Isolation / Content-Type)", async () => {
      const w1 = SIM_WEAVERS[0]!;

      // 1. Evil Origin HTTP request to `:3889` -> 403
      const evilWsHttp = await wsApi("GET", "/api/workstation/status", undefined, {
        origin: "https://attacker.evil",
      });
      assert.equal(evilWsHttp.status, 403, `Expected 403 on evil Origin to :3889, got HTTP ${evilWsHttp.status}: ${evilWsHttp.rawText}`);

      const evilWsPost = await wsApi("POST", "/api/workstation/config", { maxFreightFen: 99999 }, {
        origin: "https://attacker.evil",
      });
      assert.equal(evilWsPost.status, 403, `Expected 403 on evil Origin POST to :3889, got HTTP ${evilWsPost.status}`);

      // 2. Evil Origin WebSocket upgrade to `:3889` -> 403
      const evilWsUpgrade = await sendRawWsUpgrade({
        host: WORKSTATION_HOST,
        port: WORKSTATION_PORT,
        origin: "https://attacker.evil",
        token: wsToken,
      });
      assert.equal(
        evilWsUpgrade.statusCode,
        403,
        `Expected 403 on evil Origin WS upgrade to :3889, got '${evilWsUpgrade.statusLine}'`,
      );

      // 3. Missing & wrong `X-Workstation-Token` to `:3889` -> 401
      const missingTokRes = await wsApi("GET", "/api/workstation/status", undefined, { token: null });
      assert.equal(missingTokRes.status, 401, `Expected 401 on missing X-Workstation-Token, got HTTP ${missingTokRes.status}`);

      const wrongTokRes = await wsApi("POST", "/api/workstation/dispatch", { mode: "full_auto" }, { token: "wrong_tok_0000" });
      assert.equal(wrongTokRes.status, 401, `Expected 401 on wrong X-Workstation-Token, got HTTP ${wrongTokRes.status}`);

      const wrongWsUpgrade = await sendRawWsUpgrade({
        host: WORKSTATION_HOST,
        port: WORKSTATION_PORT,
        token: "wrong_tok_0000",
      });
      assert.equal(
        wrongWsUpgrade.statusCode,
        401,
        `Expected 401 on wrong token WS upgrade to :3889, got '${wrongWsUpgrade.statusLine}'`,
      );

      // 4. `resolveAllowedDoudianOrigin("https://evil.example.com")` -> throws!
      assert.throws(
        () => resolveAllowedDoudianOrigin("https://evil.example.com"),
        /不允许的抖店来源地址/,
        "resolveAllowedDoudianOrigin must throw on evil origin",
      );
      assert.throws(
        () => resolveAllowedDoudianOrigin(`http://192.168.1.99:${TWIN_PORT}`),
        /不允许的抖店来源地址/,
        "resolveAllowedDoudianOrigin must throw on non-loopback LAN IP",
      );
      assert.equal(resolveAllowedDoudianOrigin("https://fxg.jinritemai.com"), "https://fxg.jinritemai.com");
      assert.equal(resolveAllowedDoudianOrigin(`http://127.0.0.1:${TWIN_PORT}`), `http://127.0.0.1:${TWIN_PORT}`);

      // 5. Mini-program caller (`app: "mp-weaver"`) calling `webhook.wxpay`, `cron.dispatchTick`, `admin.overview` on `:3899` -> FORBIDDEN!
      for (const forbiddenAction of ["webhook.wxpay", "cron.dispatchTick", "admin.overview"] as const) {
        const mpRes = await cloudInvokeRaw(
          forbiddenAction,
          forbiddenAction === "webhook.wxpay" ? { orderId: "ord_fake", wxTransactionId: "wx_fake" } : {},
          { app: "mp-weaver", openid: w1.openid, skipAdminToken: true },
        );
        assert(
          !mpRes.json.ok && mpRes.json.code === "FORBIDDEN",
          `CRITICAL: mp-weaver calling '${forbiddenAction}' MUST be FORBIDDEN, got HTTP ${mpRes.status}: ${mpRes.rawText}`,
        );
      }

      // 6. Non-JSON `Content-Type: text/plain` POST to `:3899/wxtz-api` -> 415 / 400
      const textPlainRes = await fetchJson<{ ok?: boolean; code?: string; message?: string }>(
        `${cloudDirectOrigin}/wxtz-api`,
        {
          method: "POST",
          headers: { "Content-Type": "text/plain" },
          body: JSON.stringify({ action: "buyer.listCatalog", payload: {} }),
        },
        15_000,
      );
      assert(
        (textPlainRes.status === 415 || textPlainRes.status === 400) && textPlainRes.json.ok === false,
        `Expected HTTP 415/400 on Content-Type: text/plain to :3899/wxtz-api, got HTTP ${textPlainRes.status}: ${textPlainRes.rawText}`,
      );

      // 7. Evil `Origin: https://attacker.evil` POST to `:3899/wxtz-api` -> 403
      const evilCloudOrigin = await fetchJson<{ ok?: boolean; code?: string; message?: string }>(
        `${cloudDirectOrigin}/wxtz-api`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://attacker.evil",
          },
          body: JSON.stringify({ action: "buyer.listCatalog", payload: {} }),
        },
        15_000,
      );
      assert.equal(
        evilCloudOrigin.status,
        403,
        `Expected HTTP 403 on evil Origin POST to :3899/wxtz-api, got HTTP ${evilCloudOrigin.status}: ${evilCloudOrigin.rawText}`,
      );

      return {
        wsEvilOriginHttpStatus: evilWsHttp.status,
        wsEvilOriginUpgradeStatus: evilWsUpgrade.statusCode,
        wsMissingTokenStatus: missingTokRes.status,
        wsWrongTokenStatus: wrongTokRes.status,
        wsWrongTokenUpgradeStatus: wrongWsUpgrade.statusCode,
        doudianOriginGuardThrows: true,
        mpForbiddenActionsVerified: ["webhook.wxpay", "cron.dispatchTick", "admin.overview"],
        cloudTextPlainStatus: textPlainRes.status,
        cloudEvilOriginStatus: evilCloudOrigin.status,
      };
    });
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await runCleanup();
  }

  // ==========================================================================
  // Summary Report (Human-Readable Table + Structured JSON)
  // ==========================================================================
  const totalMs = Math.round(performance.now() - suiteStartedAt);
  const requestedIds = ALL_SCENARIO_IDS.filter((id) => selected.has(id));
  const passed = results.filter((r) => r.ok).length;
  const allPassed = requestedIds.every((id) => results.some((r) => r.id === id && r.ok));

  console.log("\n=== Hyper-Simulation Suite D Report ===");
  console.log("| ID | Status | Duration | Scenario |");
  console.log("|---|---|---|---|");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name} |`);
  }
  console.log(`\nPassed: ${passed}/${requestedIds.length} | Total duration: ${totalMs}ms`);

  const report = {
    suite: "hyper-sim-d",
    ok: allPassed,
    passed,
    total: requestedIds.length,
    totalMs,
    results,
    ...(!allPassed
      ? {
          tailCloudLogs: cloudLogs.slice(-25),
          tailWorkstationLogs: wsLogs.slice(-25),
        }
      : {}),
  };
  console.log("\nJSON_REPORT:");
  console.log(JSON.stringify(report, null, 2));

  if (!allPassed) {
    process.exitCode = 1;
  }
}

await main();

#!/usr/bin/env node
/**
 * Production Stress Suite P5:
 * 50-Weaver / 150-Order Full Direct RPC 1-Stage Pipelined Dispatch Wave + 20-Round Endurance Soak.
 *
 * Drives the REAL `packages/workstation/src/server.ts` (:3889) + REAL `ego lite` Chromium
 * (`spaceName = "wxtz-prod-stress-p5"`) + REAL isolated `scripts/dev-server.ts` (:3899)
 * against the Local Doudian Digital Twin (`scripts/sim/doudianDigitalTwin.ts` on :3895).
 *
 * Strict isolation guarantees:
 * - NEVER touches ports 3880/3881, `.local-dev/`, or `ego lite` space `"wxtz-doudian-workstation"`.
 * - Dedicated `ego lite` space `"wxtz-prod-stress-p5"` is ALWAYS closed in `finally` via `task.finish({ keep: [] })`.
 * - Always terminates `:3889` & `:3899`, closes Digital Twin (`:3895`), and deletes `/tmp/wxtz-prod-stress-p5-*`.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  startDoudianDigitalTwin,
  type DigitalTwinChaosConfig,
  type DigitalTwinHandle,
  type TwinAddress,
  type TwinAftersale,
  type TwinAuditEntry,
  type TwinOrder,
  type TwinProduct,
  type TwinSubmittedOnlinePost,
} from "./doudianDigitalTwin.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../..");

const TWIN_HOST = "127.0.0.1";
const TWIN_PORT = Number(process.env.WXTZ_P5_TWIN_PORT || 3915);
const CLOUD_HOST = "127.0.0.1";
const CLOUD_PORT = Number(process.env.WXTZ_P5_CLOUD_PORT || 3919);
const WORKSTATION_HOST = "127.0.0.1";
const WORKSTATION_PORT = Number(process.env.WXTZ_P5_WS_PORT || 3911);
const EGO_SPACE_NAME = "wxtz-prod-stress-p5";
const EGO_SESSION_ID = "wxtz-prod-stress-p5";
const ADMIN_PASSCODE = "wxtz-prod-stress-p5-passcode-2026";
const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");

const RAW_LATENCY_PROFILE = (process.env.WXTZ_P5_LATENCY_PROFILE ?? "realistic").trim().toLowerCase();
const LATENCY_PROFILE: "zero" | "realistic" = RAW_LATENCY_PROFILE === "zero" ? "zero" : "realistic";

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
      overrides.WXTZ_OVERRIDE_PATH ?? path.join(os.tmpdir(), `wxtz-p5-override-${process.pid}.json`),
    WXTZ_WORKSTATION_TOKEN:
      overrides.WXTZ_WORKSTATION_TOKEN ?? `prod_p5_ephemeral_${crypto.randomBytes(12).toString("hex")}`,
    ...overrides,
  };
}

const WEAVER_COUNT = 50;
const ORDERS_PER_WEAVER = 3;
const TOTAL_ORDERS = WEAVER_COUNT * ORDERS_PER_WEAVER;
const SOAK_ROUNDS = 20;
const CAPTCHA_ROUND = 7;
const CSRF_ROUND = 14;
const ACTIVE_DELTA_ROUNDS = new Set([2, 4, 6, 9, 11, 13, 16, 18]);
const FRONTIER_PUSH_ROUNDS = new Set([5, 10, 15, 20]);

const SASA_STYLE = {
  skuCode: "TZ-SASA-01",
  name: "天真宝宝·sasa 挂件",
  productId: "3700000001",
  skuId: "990001",
  priceFen: 5800,
} as const;

const BUYER_CITIES = [
  { province: "浙江省", city: "杭州市" },
  { province: "浙江省", city: "宁波市" },
  { province: "江苏省", city: "苏州市" },
] as const;

const WEAVER_LOCATIONS = [
  { province: "浙江省", city: "嘉兴市", district: "南湖区", street: "凌公塘路" },
  { province: "浙江省", city: "杭州市", district: "拱墅区", street: "湖墅南路" },
  { province: "江苏省", city: "苏州市", district: "吴中区", street: "东吴北路" },
  { province: "江苏省", city: "无锡市", district: "滨湖区", street: "太湖大道" },
  { province: "浙江省", city: "宁波市", district: "鄞州区", street: "天童南路" },
] as const;

const SURNAMES = ["陈", "林", "周", "许", "何", "沈", "顾", "陆", "唐", "宋"] as const;
const GIVEN_NAMES = ["清织", "婉织", "晴织", "宁织", "柔织"] as const;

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

interface SeedOrderSpec {
  seq: number;
  externalOrderId: string;
  province: string;
  city: string;
  buyerName: string;
  buyerPhone: string;
}

interface HttpJsonResult<T = Record<string, unknown>> {
  status: number;
  ok: boolean;
  json: T;
  rawText: string;
}

interface ChaosState {
  submittedOnlinePosts: TwinSubmittedOnlinePost[];
  cancelledTrackingNos: string[];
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
  authExpired?: boolean;
  csrfRotateOnce?: boolean;
}

interface WorkstationStatusPayload {
  running: boolean;
  phase: string;
  currentTaskText: string;
  riskPaused?: {
    kind: "captcha" | "auth_expired";
    reason: string;
    pausedAt: number;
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
    }>;
  };
  exceptions: Array<{ id: string; kind: string; severity: string; title: string; detail: string }>;
  recentLogs: Array<{ ts: number; level: string; text: string }>;
}

interface DispatchQueueGroup {
  weaverId: string;
  weaverNo: string;
  doudianAddressAlias: string;
  blockedReason?: string;
  riskLevel: string;
  packageCount: number;
  unscheduledPackageCount: number;
  unscheduledCommaOrderIds: string;
  commaOrderIds: string;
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

interface FulfillmentCard {
  found: boolean;
  externalOrderId: string;
  packageId?: string;
  packageStatus?: string;
  weaverNo?: string;
  trackingNo?: string;
}

interface WalEntryRecord {
  weaverId: string;
  weaverNo: string;
  targetOrderIds: string[];
  status: string;
  trackingNos?: string[];
  updatedAt: number;
}

interface RoundTelemetry {
  round: number;
  totalMs: number;
  deltaProbeMs: number;
  syncOrdersMs: number;
  reconcileMs: number;
  activeDeltaInjected?: boolean;
  deltaOrdersSynced?: number;
  deltaAftersalesSynced?: number;
  faultEvent?: string;
  frontierPushClients?: number;
  wsClientsCount?: number;
}

interface StageResult {
  id: string;
  name: string;
  ok: boolean;
  ms: number;
  metrics: Record<string, unknown>;
  error?: string;
}

// ============================================================================
// Core Helpers
// ============================================================================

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
function makeOrderId(prefixDigit: number, seq: number): string {
  assert(prefixDigit >= 1 && prefixDigit <= 9, "prefixDigit must be 1..9");
  assert(seq >= 1 && seq <= 999, "seq must be 1..999");
  const suffix = `${prefixDigit}${String(seq).padStart(3, "0")}`;
  const checkDigit = ((prefixDigit * 7 + seq * 3) % 9) + 1;
  const id = `69265001000010${suffix}${checkDigit}`;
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

async function runBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function median(values: readonly number[]): number {
  assert(values.length > 0, "median requires non-empty array");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function sampleProcessRssKb(pid: number): number {
  const raw = execFileSync("ps", ["-o", "rss=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  const kb = Number.parseInt(raw, 10);
  assert(Number.isFinite(kb) && kb > 0, `Failed to sample RSS for pid=${pid} (raw="${raw}")`);
  return kb;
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

async function closeDedicatedEgoSpace(
  childEnv: NodeJS.ProcessEnv = buildIsolatedEnv(process.env),
): Promise<{ closed: boolean; remainingMatches: number; detail: string }> {
  const egoBin = resolveEgoBin();
  const runNodeSnippet = (
    scriptBody: string,
    useSession: boolean,
  ): Promise<{ ok: boolean; remainingMatches?: number; err?: string }> => {
    const outFile = path.join(os.tmpdir(), `wxtz-p5-ego-cleanup-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.json`);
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
// Fixture Builders (50 Live Weavers + 150 Orders + Digital Twin Payloads)
// ============================================================================

function buildStressWeavers(): SimWeaverSpec[] {
  const weavers: SimWeaverSpec[] = [];
  for (let i = 0; i < WEAVER_COUNT; i++) {
    const idx1 = i + 1;
    const pad2 = String(idx1).padStart(2, "0");
    const weaverNo = `ZJ${26300 + idx1}`;
    const surname = SURNAMES[i % SURNAMES.length]!;
    const given = GIVEN_NAMES[Math.floor(i / SURNAMES.length) % GIVEN_NAMES.length]!;
    const realName = `${surname}${given}`;
    const loc = WEAVER_LOCATIONS[i % WEAVER_LOCATIONS.length]!;
    weavers.push({
      userId: `usr_p5_w${pad2}`,
      weaverNo,
      realName,
      phone: `1383300${String(1000 + idx1)}`,
      openid: `oid_p5_w${pad2}`,
      province: loc.province,
      city: loc.city,
      district: loc.district,
      detail: `${loc.street} ${300 + idx1} 号`,
      alias: `D1-${weaverNo}-${realName}`,
      addressId: `addr_p5_${300 + idx1}`,
      bagCodes: [],
    });
  }
  return weavers;
}

function buildSeedOrders(): SeedOrderSpec[] {
  const orders: SeedOrderSpec[] = [];
  for (let seq = 1; seq <= TOTAL_ORDERS; seq++) {
    const loc = BUYER_CITIES[(seq - 1) % BUYER_CITIES.length]!;
    orders.push({
      seq,
      externalOrderId: makeOrderId(5, seq),
      province: loc.province,
      city: loc.city,
      buyerName: `买家P5_${String(seq).padStart(3, "0")}`,
      buyerPhone: `139****${String(1000 + seq)}`,
    });
  }
  return orders;
}

function makeTwinProduct(): TwinProduct {
  const nowSec = Math.floor(Date.now() / 1000);
  return {
    product_id: SASA_STYLE.productId,
    name: SASA_STYLE.name,
    out_product_id: SASA_STYLE.skuCode,
    market_price: SASA_STYLE.priceFen + 1000,
    discount_price: SASA_STYLE.priceFen,
    stock_num: 300,
    presell_type: 0,
    delivery_delay_day: 0,
    first_cid: "20001",
    second_cid: "20010",
    third_cid: "20100",
    leaf_cid: "20100",
    check_status: 3,
    status: 0,
    audit_time: nowSec - 3600,
    req_token: `req_tok_p5_${nowSec}`,
    sku_lock_infos: {},
    spec_prices: [
      {
        id: SASA_STYLE.skuId,
        sku_id: SASA_STYLE.skuId,
        code: SASA_STYLE.skuCode,
        stock_num: 300,
        step_stock_num: 0,
        lock_stock_num: 0,
        sku_type: 0,
        spec_detail_ids: [1001],
        price: SASA_STYLE.priceFen,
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

function makeTwinOrder(spec: SeedOrderSpec, orderStatus = 2): TwinOrder {
  const nowSec = Math.floor(Date.now() / 1000);
  const createSec = nowSec - (3600 - spec.seq * 10);
  return {
    shop_order_id: spec.externalOrderId,
    order_status: orderStatus,
    order_status_info: {
      order_status: orderStatus,
      order_status_text: orderStatus === 2 ? "备货中" : orderStatus === 3 ? "已发货" : "已关闭",
      dead_line_time: nowSec + 48 * 3600,
    },
    create_time: createSec,
    update_time: createSec + 60,
    pay_time: createSec + 10,
    exp_ship_time: nowSec + 48 * 3600,
    pay_amount: SASA_STYLE.priceFen,
    buyer_words: "",
    receiver_info: {
      post_receiver: spec.buyerName,
      post_tel: spec.buyerPhone,
      post_addr: {
        province: { name: spec.province },
        city: { name: spec.city },
        town: { name: "西湖区" },
      },
    },
    product_item: [
      {
        item_order_id: spec.externalOrderId,
        product_id: SASA_STYLE.productId,
        product_name: SASA_STYLE.name,
        merchant_sku_code: SASA_STYLE.skuCode,
        code: SASA_STYLE.skuCode,
        combo_num: 1,
        pay_amount: SASA_STYLE.priceFen,
        sku_order_status: orderStatus,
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
}): TwinAftersale {
  const nowSec = Math.floor(Date.now() / 1000);
  const ts = nowSec - 60;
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
      update_time: ts + 10,
      reason_text: reason,
    },
    order_info: {
      shop_order_id: spec.orderId,
      sku_order_id: spec.orderId,
      create_time: ts - 600,
      update_time: ts + 10,
      related_order_info: [{ sku_order_id: spec.orderId, order_id: spec.orderId }],
    },
    text_part: { reason_text: reason },
  };
}

// ============================================================================
// Main Production Stress Suite P5 Runner
// ============================================================================

async function main(): Promise<void> {
  const suiteStartedAt = performance.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-prod-stress-p5-"));
  const cloudDataDir = path.join(tmpDir, "cloud-data");
  const wsStatePath = path.join(tmpDir, "workstation-state.json");
  const wsQueuePath = path.join(tmpDir, "workstation-queue.json");
  const wsWalPath = path.join(tmpDir, "dispatch-wal.json");
  const wsOverridePath = path.join(tmpDir, "locators.override.json");
  const hotFolderDir = path.join(tmpDir, "hot-folder");
  fs.mkdirSync(cloudDataDir, { recursive: true });
  fs.mkdirSync(hotFolderDir, { recursive: true });

  const wsToken = `prod_p5_tok_${crypto.randomBytes(12).toString("hex")}`;
  const wsOrigin = `http://${WORKSTATION_HOST}:${WORKSTATION_PORT}`;
  const cloudOrigin = `http://${CLOUD_HOST}:${CLOUD_PORT}`;
  const cloudApiUrl = `${cloudOrigin}/wxtz-api`;

  let twin: DigitalTwinHandle | null = null;
  let cloudProc: ChildProcess | null = null;
  let wsProc: ChildProcess | null = null;
  let adminToken = "";
  let egoCleanupResult: { closed: boolean; remainingMatches: number; detail: string } = {
    closed: false,
    remainingMatches: -1,
    detail: "not run",
  };

  let cleanupPromise: Promise<void> | null = null;
  const runCleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      console.log(`[teardown] Stopping workstation :${WORKSTATION_PORT} and cloud :${CLOUD_PORT}...`);
      await terminateProcess(wsProc, `workstation :${WORKSTATION_PORT}`);
      wsProc = null;
      await terminateProcess(cloudProc, `cloud dev-server :${CLOUD_PORT}`);
      cloudProc = null;
      if (twin) {
        const activeTwin = twin;
        twin = null;
        console.log(`[teardown] Closing Local Doudian Digital Twin :${TWIN_PORT}...`);
        await activeTwin.close().catch(() => {});
      }
      console.log(`[teardown] Closing dedicated ego-browser space '${EGO_SPACE_NAME}'...`);
      egoCleanupResult = await closeDedicatedEgoSpace(
        buildIsolatedEnv(process.env, {
          WXTZ_OVERRIDE_PATH: wsOverridePath,
          WXTZ_WORKSTATION_TOKEN: wsToken,
        }),
      );
      console.log(`[teardown] ${egoCleanupResult.detail}`);
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {}
    })();
    return cleanupPromise;
  };

  const onSigInt = () => {
    console.warn("[signal] Received SIGINT, tearing down isolated P5 stress stack...");
    void runCleanup().finally(() => process.exit(130));
  };
  const onSigTerm = () => {
    console.warn("[signal] Received SIGTERM, tearing down isolated P5 stress stack...");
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

  const results: StageResult[] = [];
  const weavers = buildStressWeavers();
  const seedOrders = buildSeedOrders();
  const weaverByNo = new Map(weavers.map((w) => [w.weaverNo, w]));

  async function cloudInvoke<T = Record<string, unknown>>(
    action: string,
    payload: Record<string, unknown> = {},
    opts: { app?: "mp-weaver" | "mp-buyer"; openid?: string; nowUtcMs?: number } = {},
  ): Promise<T> {
    const useAdmin = !opts.openid;
    const body: Record<string, unknown> = {
      action,
      payload,
      ...(opts.app ? { app: opts.app } : {}),
      ...(opts.openid ? { openid: opts.openid } : { adminToken }),
      ...(opts.nowUtcMs !== undefined ? { nowUtcMs: opts.nowUtcMs } : {}),
    };
    const r = await fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      cloudApiUrl,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(useAdmin && adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        },
        body: JSON.stringify(body),
      },
      60_000,
    );
    if (!r.ok || !r.json.ok) {
      throw new Error(`cloud ${action} failed (HTTP ${r.status} ${r.json.code ?? ""}): ${r.json.message ?? r.rawText}`);
    }
    return r.json.data as T;
  }

  async function cloudDevCron(action: string): Promise<Record<string, unknown>> {
    const r = await fetchJson<{ ok: boolean; data?: Record<string, unknown>; message?: string }>(
      `${cloudOrigin}/__dev/cron`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      },
      60_000,
    );
    if (!r.ok || !r.json.ok) {
      throw new Error(`dev cron ${action} failed: ${r.json.message ?? r.rawText}`);
    }
    return r.json.data ?? {};
  }

  async function wsApi<T = Record<string, unknown>>(
    method: "GET" | "POST",
    routePath: string,
    body?: Record<string, unknown>,
    timeoutMs = 120_000,
  ): Promise<HttpJsonResult<{ ok: boolean; data?: T; code?: string; message?: string }>> {
    return fetchJson<{ ok: boolean; data?: T; code?: string; message?: string }>(
      `${wsOrigin}${routePath}`,
      {
        method,
        headers: {
          "X-Workstation-Token": wsToken,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      timeoutMs,
    );
  }

  async function wsStatus(): Promise<WorkstationStatusPayload> {
    const r = await wsApi<WorkstationStatusPayload>("GET", "/api/workstation/status");
    assert(r.ok && r.json.ok && r.json.data, `GET /api/workstation/status failed: ${r.rawText}`);
    return r.json.data;
  }

  async function chaosReset(): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/reset`, { method: "POST" });
    assert(r.ok, `POST /__chaos/reset failed: ${r.rawText}`);
  }

  async function chaosSeed(payload: {
    mode?: "replace" | "merge";
    orders?: TwinOrder[];
    aftersales?: unknown[];
    parcels?: unknown[];
    products?: TwinProduct[];
    addresses?: TwinAddress[];
    shippingBills?: unknown[];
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

  async function chaosCaptchaSolve(): Promise<void> {
    assert(twin, "twin not started");
    const r = await fetchJson(`${twin.origin}/__chaos/captcha/solve`, { method: "POST" });
    assert(r.ok, `POST /__chaos/captcha/solve failed: ${r.rawText}`);
  }

  async function chaosWsPush(body: Record<string, unknown>): Promise<{ ok: boolean; clients: number }> {
    assert(twin, "twin not started");
    const r = await fetchJson<{ ok: boolean; clients: number }>(`${twin.origin}/__chaos/ws/push`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(r.ok && r.json.ok, `POST /__chaos/ws/push failed: ${r.rawText}`);
    return r.json;
  }

  async function chaosState(): Promise<ChaosState> {
    assert(twin, "twin not started");
    const r = await fetchJson<ChaosState>(`${twin.origin}/__chaos/state`);
    assert(r.ok, `GET /__chaos/state failed: ${r.rawText}`);
    return r.json;
  }

  async function runStage(id: string, name: string, fn: () => Promise<Record<string, unknown>>): Promise<boolean> {
    const t0 = performance.now();
    try {
      const metrics = await fn();
      const ms = Math.round(performance.now() - t0);
      results.push({ id, name, ok: true, ms, metrics });
      console.log(`[PASS] ${id} ${name} (${ms}ms)`);
      return true;
    } catch (err) {
      const ms = Math.round(performance.now() - t0);
      const message = err instanceof Error ? err.message : String(err);
      results.push({ id, name, ok: false, ms, metrics: {}, error: message });
      console.error(`[FAIL] ${id} ${name} (${ms}ms): ${message}`);
      return false;
    }
  }

  try {
    // ========================================================================
    // Bootstrap Isolated Stack: Twin + Cloud + Workstation
    // ========================================================================
    console.log(
      `[bootstrap] Starting Local Doudian Digital Twin on ${TWIN_HOST}:${TWIN_PORT} ` +
        `(latencyProfile=${LATENCY_PROFILE}, strictCsrfValidation=true)...`,
    );
    twin = await startDoudianDigitalTwin({
      port: TWIN_PORT,
      host: TWIN_HOST,
      latencyProfile: LATENCY_PROFILE,
      strictCsrfValidation: true,
    });

    console.log(`[bootstrap] Starting isolated cloud dev-server on ${CLOUD_HOST}:${CLOUD_PORT}...`);
    cloudProc = spawn(
      process.execPath,
      [
        path.join(REPO_ROOT, "scripts/dev-server.ts"),
        "--port", String(CLOUD_PORT),
        "--host", CLOUD_HOST,
        "--data-dir", cloudDataDir,
        "--run-id", "prod-stress-p5",
        "--reset",
        "--mock-ports",
      ],
      {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildIsolatedEnv(process.env, {
          WXTZ_ADMIN_PASSCODE: ADMIN_PASSCODE,
          WXTZ_ADMIN_JWT_SECRET: "wxtz-prod-stress-p5-jwt-secret-2026-min32",
          WXTZ_BANK_CRYPTO_KEY: "wxtz-prod-stress-p5-bank-key-2026-min32",
          WXTZ_INTERNAL_KEY: "wxtz-prod-stress-p5-internal-key-2026",
          WXTZ_OVERRIDE_PATH: wsOverridePath,
          WXTZ_WORKSTATION_TOKEN: wsToken,
        }),
      },
    );
    cloudProc.stdout?.on("data", (buf: Buffer) => pushRingLog(cloudLogs, buf.toString("utf8").trim()));
    cloudProc.stderr?.on("data", (buf: Buffer) => pushRingLog(cloudLogs, `[stderr] ${buf.toString("utf8").trim()}`));
    await waitForHealth(`${cloudOrigin}/health`, `cloud dev-server :${CLOUD_PORT}`, 25_000);

    const loginRes = await fetchJson<{ ok: boolean; data?: { token?: string }; message?: string }>(
      cloudApiUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "admin.login",
          payload: { passcode: ADMIN_PASSCODE, operatorId: "usr_admin_prod_p5", persistDevice: false },
        }),
      },
    );
    assert(loginRes.ok && loginRes.json.ok && loginRes.json.data?.token, `admin.login failed: ${loginRes.rawText}`);
    adminToken = loginRes.json.data.token;

    // Configure 24h dispatch window & 0-min cooling for deterministic execution at any CST hour
    await cloudInvoke("admin.updateSettings", {
      dispatch: { dispatchStart: "00:00", dispatchEnd: "23:59" },
      doudian: { driver: "ego_cdp", presaleCoolMin: 0, spotCoolMin: 0 },
    });

    // Clear seed demo ready_to_ship order & disable seed weavers so all 150 orders route strictly to usr_p5_w01..w50
    await cloudInvoke("admin.commitDouyinCsv", {
      orderRows: [],
      refundRows: [
        {
          externalOrderId: "DY_SEED_READY_01",
          refundStatus: "refunded",
          stage: "confirmed",
          reason: "P5 baseline cleanup",
        },
      ],
      confirmZeroRefundsToday: false,
      doudianShopId: "D1",
    });
    await Promise.all([
      cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_live_01", acceptingOrders: false }),
      cloudInvoke("admin.manageWeaverStatus", { userId: "usr_w_mp_02", acceptingOrders: false }),
      cloudInvoke("admin.bindStyleDoudianProduct", {
        skuCode: SASA_STYLE.skuCode,
        doudianProductId: SASA_STYLE.productId,
        autoSyncDoudianStock: true,
      }),
    ]);

    // ========================================================================
    // Fast Seeding: 50 Live Weavers × 3 Orders = 150 Ready-to-Ship Packages via real /wxtz-api
    // ========================================================================
    let preWaveGroups: DispatchQueueGroup[] = [];
    const seedOk = await runStage(
      "P5-SEED",
      "Fast Real-API Seeding (50 Live Weavers × 3 Orders = 150 ready_to_ship Packages)",
      async () => {
        const tWeavers = performance.now();
        await runBounded(weavers, 10, async (w) => {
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
            dailyCapacityMin: 480,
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
            qty: 5,
          });
          w.bagCodes.push(...(stickers.codes ?? []));
          assert(w.bagCodes.length >= ORDERS_PER_WEAVER, `Expected >= ${ORDERS_PER_WEAVER} bag stickers for ${w.weaverNo}`);
        });
        const weaversSeedMs = Math.round(performance.now() - tWeavers);

        // Commit all 150 Douyin orders in 1 batch (unique buyer mergeKeys -> 150 distinct packages, single SKU -> same_sku)
        const commitRes = await cloudInvoke<{ createdPackages: number; mergedOrders: number }>("admin.commitDouyinCsv", {
          orderRows: seedOrders.map((o) => ({
            externalOrderId: o.externalOrderId,
            skuCode: SASA_STYLE.skuCode,
            qty: 1,
            paidFen: SASA_STYLE.priceFen,
            province: o.province,
            city: o.city,
            maskedName: o.buyerName,
            maskedPhone: o.buyerPhone,
          })),
          refundRows: [],
          confirmZeroRefundsToday: true,
          doudianShopId: "D1",
          dispatchableAtMs: Date.now() - 120_000,
          autoDispatchNow: false,
        });
        assert.equal(commitRes.createdPackages, TOTAL_ORDERS, `Expected ${TOTAL_ORDERS} packages, got ${commitRes.createdPackages}`);
        assert.equal(commitRes.mergedOrders, 0, `Expected 0 merged orders, got ${commitRes.mergedOrders}`);

        // Single cron.dispatchTick distributes 150 orders across 50 weavers (maxSimultaneousOffersPerWeaver = 3 -> exact 50 × 3!)
        const tickRes = await cloudDevCron("cron.dispatchTick");
        const dispatchedCount = Number(tickRes.dispatchedCount ?? 0);
        assert.equal(
          dispatchedCount,
          TOTAL_ORDERS,
          `Expected cron.dispatchTick to dispatch all ${TOTAL_ORDERS} packages, got ${JSON.stringify(tickRes)}`,
        );

        // Resolve exact weaver -> packages mapping in 1 single batch lookup of 150
        const lookupRes = await cloudInvoke<{ cards: Record<string, FulfillmentCard> }>(
          "admin.batchLookupOrderFulfillmentCards",
          { externalOrderIds: seedOrders.map((o) => o.externalOrderId) },
        );
        const pkgsByWeaverNo = new Map<string, Array<{ externalOrderId: string; packageId: string }>>();
        for (const ord of seedOrders) {
          const card = lookupRes.cards[ord.externalOrderId];
          assert(card?.found && card.packageId && card.weaverNo, `Missing offered card for ${ord.externalOrderId}: ${JSON.stringify(card)}`);
          assert.equal(card.packageStatus, "offered", `Expected offered for ${ord.externalOrderId}, got ${card.packageStatus}`);
          assert(weaverByNo.has(card.weaverNo), `Order ${ord.externalOrderId} routed to unexpected weaver ${card.weaverNo}`);
          const list = pkgsByWeaverNo.get(card.weaverNo) ?? [];
          list.push({ externalOrderId: ord.externalOrderId, packageId: card.packageId });
          pkgsByWeaverNo.set(card.weaverNo, list);
        }
        assert.equal(pkgsByWeaverNo.size, WEAVER_COUNT, `Expected exactly ${WEAVER_COUNT} weavers assigned, got ${pkgsByWeaverNo.size}`);

        // Advance all 50 weavers' packages through accept -> submitFinishedWork -> (arbitrate if needed) -> sealAndSubmit
        // Parallel across weavers (concurrency 10), serial per weaver to avoid queueSeq / bagCode CAS races.
        const tLifecycle = performance.now();
        const yesterdaySealMs = yesterdayDaytimeCstMs();
        await runBounded(weavers, 10, async (w) => {
          const wPkgs = pkgsByWeaverNo.get(w.weaverNo) ?? [];
          assert.equal(wPkgs.length, ORDERS_PER_WEAVER, `Weaver ${w.weaverNo} expected ${ORDERS_PER_WEAVER} packages, got ${wPkgs.length}`);
          for (const item of wPkgs) {
            const offerRes = await cloudInvoke<{ status: string }>(
              "weaver.respondOffer",
              { packageId: item.packageId, decision: "accept" },
              { app: "mp-weaver", openid: w.openid },
            );
            if (offerRes.status === "making") {
              const submitRes = await cloudInvoke<{ reviewId?: string; nextStatus?: string }>(
                "weaver.submitFinishedWork",
                {
                  packageId: item.packageId,
                  photoSlots: {
                    frontOnScaleCard: "cloud://local/front-ok.png",
                    sidePlumpness: "cloud://local/side-ok.png",
                  },
                  imageHashes: [`hash_p5f_${item.externalOrderId}`, `hash_p5s_${item.externalOrderId}`],
                },
                { app: "mp-weaver", openid: w.openid },
              );
              if (submitRes.nextStatus === "photo_review" && submitRes.reviewId) {
                await cloudInvoke("admin.arbitratePhotoReview", {
                  reviewId: submitRes.reviewId,
                  approve: true,
                });
              }
            }
            const bagCode = w.bagCodes.shift();
            assert(bagCode, `No bag sticker remaining for ${w.weaverNo}`);
            const sealRes = await cloudInvoke<{ status: string }>(
              "weaver.sealAndSubmit",
              {
                packageId: item.packageId,
                bagStickerCode: bagCode,
                sealedPhotoFileId: "cloud://local/front-ok.png",
              },
              {
                app: "mp-weaver",
                openid: w.openid,
                nowUtcMs: yesterdaySealMs,
              },
            );
            assert.equal(sealRes.status, "ready_to_ship", `Expected ready_to_ship for ${item.packageId}, got ${sealRes.status}`);
          }
        });
        const lifecycleMs = Math.round(performance.now() - tLifecycle);

        // Verify dispatch queue has exact 50 eligible weavers × 3 orders = 150 ready packages, zero collision_high_risk
        const queueRes = await cloudInvoke<{ groups: DispatchQueueGroup[] }>("admin.listDoudianDispatchQueue", {
          doudianShopId: "D1",
          onlyEligibleNow: true,
        });
        preWaveGroups = queueRes.groups ?? [];
        const totalPackages = preWaveGroups.reduce((sum, g) => sum + g.unscheduledPackageCount, 0);
        const blockedGroups = preWaveGroups.filter((g) => Boolean(g.blockedReason));
        const highRiskGroups = preWaveGroups.filter((g) => g.riskLevel === "collision_high_risk");

        assert.equal(preWaveGroups.length, WEAVER_COUNT, `Expected ${WEAVER_COUNT} eligible groups, got ${preWaveGroups.length}`);
        assert.equal(totalPackages, TOTAL_ORDERS, `Expected ${TOTAL_ORDERS} eligible packages, got ${totalPackages}`);
        assert.equal(blockedGroups.length, 0, `Unexpected blocked groups: ${JSON.stringify(blockedGroups.slice(0, 3))}`);
        assert.equal(highRiskGroups.length, 0, `Unexpected collision_high_risk groups: ${highRiskGroups.length}`);

        return {
          weaversCreated: weavers.length,
          eligibleGroups: preWaveGroups.length,
          totalReadyPackages: totalPackages,
          weaversSeedMs,
          lifecycleMs,
        };
      },
    );

    if (!seedOk) {
      throw new Error("P5-SEED failed; aborting live workstation stress stages.");
    }

    // Spawn REAL local workstation server pointing directly to Twin & Cloud
    console.log(`[bootstrap] Starting real workstation server on ${WORKSTATION_HOST}:${WORKSTATION_PORT}...`);
    wsProc = spawn(process.execPath, [path.join(REPO_ROOT, "packages/workstation/src/server.ts")], {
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
        WXTZ_CLOUD_API_URL: cloudApiUrl,
        WXTZ_WORKSTATION_TOKEN: wsToken,
        WXTZ_ADMIN_TOKEN: adminToken,
      }),
    });
    wsProc.stdout?.on("data", (buf: Buffer) => pushRingLog(wsLogs, buf.toString("utf8").trim()));
    wsProc.stderr?.on("data", (buf: Buffer) => pushRingLog(wsLogs, `[stderr] ${buf.toString("utf8").trim()}`));
    await waitForHealth(`${wsOrigin}/health`, `workstation :${WORKSTATION_PORT}`, 25_000);

    const initCfgRes = await wsApi("POST", "/api/workstation/config", {
      channelDriver: "ego_cdp",
      autopilotEnabled: false,
      autopilotMode: "full_auto",
      enableAutoStockCruise: false,
      enableFrontierPush: false,
      onlinePostDirectRpc: true,
      doudianShopId: "D1",
      primaryCarrier: "韵达快递",
      fallbackCarrier: "中通快递",
      maxFreightFen: 600,
      cloudEndpointUrl: cloudApiUrl,
      cloudAdminToken: adminToken,
      csvHotFolderDir: hotFolderDir,
    });
    assert(initCfgRes.ok && initCfgRes.json.ok, `configure workstation failed: ${initCfgRes.rawText}`);

    // ========================================================================
    // Stage 1 · 50-Weaver / 150-Order Full Direct RPC 1-Stage Pipelined Dispatch Wave
    // ========================================================================
    const twinProduct = makeTwinProduct();
    const twinAddresses = weavers.map((w, idx) => makeTwinAddress(w, idx === 0));
    const twinOrdersPending = seedOrders.map((o) => makeTwinOrder(o, 2));

    const stage1Ok = await runStage(
      "P5-S1",
      "50-Weaver / 150-Order Full Direct RPC 1-Stage Pipelined Dispatch Wave",
      async () => {
        await chaosReset();
        await chaosSeed({
          mode: "replace",
          products: [twinProduct],
          addresses: twinAddresses,
          orders: twinOrdersPending,
          aftersales: [],
          parcels: [],
          shippingBills: [],
        });

        const tWave0 = performance.now();
        const waveRes = await wsApi<DispatchWaveApiData>(
          "POST",
          "/api/workstation/dispatch",
          {
            mode: "full_auto",
            onlinePostDirectRpc: true,
          },
          480_000,
        );
        const waveWallMs = Math.round(performance.now() - tWave0);

        assert(waveRes.ok && waveRes.json.ok && waveRes.json.data, `Stage 1 dispatch wave failed: ${waveRes.rawText}`);
        const wave = waveRes.json.data;

        assert.equal(
          wave.dispatchedWeavers,
          preWaveGroups.length,
          `Expected dispatchedWeavers=${preWaveGroups.length}, got ${wave.dispatchedWeavers} (blocked=${wave.blockedExceptions})`,
        );
        assert.equal(wave.blockedExceptions, 0, `Expected blockedExceptions=0, got ${wave.blockedExceptions}`);
        assert.equal(wave.capturedWaybills, TOTAL_ORDERS, `Expected capturedWaybills=${TOTAL_ORDERS}, got ${wave.capturedWaybills}`);

        // Verify Digital Twin received all 150 orders EXACTLY ONCE (0 duplicates, 0 misses)
        const twinState = await chaosState();
        const orderHitCount = new Map<string, number>();
        const twinTrackingByOrderId = new Map<string, string>();
        for (const post of twinState.submittedOnlinePosts) {
          assert.equal(
            post.orderIds.length,
            post.trackingNos.length,
            `Twin post orderIds/trackingNos length mismatch: ${JSON.stringify(post)}`,
          );
          for (let i = 0; i < post.orderIds.length; i++) {
            const oid = post.orderIds[i]!;
            const tn = post.trackingNos[i]!;
            orderHitCount.set(oid, (orderHitCount.get(oid) ?? 0) + 1);
            twinTrackingByOrderId.set(oid, tn);
          }
        }

        const expectedOrderIds = seedOrders.map((o) => o.externalOrderId);
        const missingOrders = expectedOrderIds.filter((oid) => !orderHitCount.has(oid));
        const duplicateOrders = [...orderHitCount.entries()].filter(([, cnt]) => cnt > 1).map(([oid]) => oid);
        assert.equal(missingOrders.length, 0, `Missing orders in Twin submittedOnlinePosts: ${missingOrders.slice(0, 5).join(",")}`);
        assert.equal(duplicateOrders.length, 0, `Duplicate orders in Twin submittedOnlinePosts: ${duplicateOrders.slice(0, 5).join(",")}`);
        assert.equal(orderHitCount.size, TOTAL_ORDERS, `Expected exactly ${TOTAL_ORDERS} unique submitted orders, got ${orderHitCount.size}`);

        // Verify Cloud :3899 confirms 150/150 orders have exact matching trackingNo in 1 single batch of 150
        const postLookup = await cloudInvoke<{ cards: Record<string, FulfillmentCard> }>(
          "admin.batchLookupOrderFulfillmentCards",
          { externalOrderIds: expectedOrderIds },
        );
        let exactCloudMatches = 0;
        const mismatchedCloudOrders: string[] = [];
        for (const oid of expectedOrderIds) {
          const card = postLookup.cards[oid];
          const expectedTrack = twinTrackingByOrderId.get(oid);
          if (card?.found && card.trackingNo && card.trackingNo === expectedTrack) {
            exactCloudMatches++;
          } else {
            mismatchedCloudOrders.push(`${oid}(expected=${expectedTrack ?? "none"},actual=${card?.trackingNo ?? "none"})`);
          }
        }
        assert.equal(
          exactCloudMatches,
          TOTAL_ORDERS,
          `Cloud trackingNo mismatch (${exactCloudMatches}/${TOTAL_ORDERS}): ${mismatchedCloudOrders.slice(0, 5).join("; ")}`,
        );

        // Verify WAL file on disk has 0 unfinished (`submitting` / `pending_waybill_upload`) entries
        let walTotalEntries = 0;
        let walUnfinishedEntries = 0;
        if (fs.existsSync(wsWalPath)) {
          const walEntries = JSON.parse(fs.readFileSync(wsWalPath, "utf8")) as WalEntryRecord[];
          walTotalEntries = walEntries.length;
          walUnfinishedEntries = walEntries.filter(
            (e) => e.status === "submitting" || e.status === "pending_waybill_upload",
          ).length;
        }
        assert.equal(walUnfinishedEntries, 0, `Expected 0 unfinished WAL entries after wave, got ${walUnfinishedEntries}`);

        const weaversPerMin = Number(((wave.dispatchedWeavers * 60_000) / Math.max(1, waveWallMs)).toFixed(2));
        const ordersPerMin = Number(((TOTAL_ORDERS * 60_000) / Math.max(1, waveWallMs)).toFixed(2));
        const avgMsPerWeaver = Number((waveWallMs / Math.max(1, wave.dispatchedWeavers)).toFixed(1));
        const avgMsPerOrder = Number((waveWallMs / TOTAL_ORDERS).toFixed(1));

        console.log(
          `[P5-S1] latencyProfile=${LATENCY_PROFILE} | waveWallMs=${waveWallMs}ms | ${weaversPerMin} weavers/min (${avgMsPerWeaver}ms/weaver) | ${ordersPerMin} orders/min (${avgMsPerOrder}ms/order) | cloudExact=${exactCloudMatches}/${TOTAL_ORDERS} | walUnfinished=${walUnfinishedEntries}`,
        );

        return {
          latencyProfile: LATENCY_PROFILE,
          waveWallMs,
          weaversPerMin,
          ordersPerMin,
          avgMsPerWeaver,
          avgMsPerOrder,
          dispatchedWeavers: wave.dispatchedWeavers,
          blockedExceptions: wave.blockedExceptions,
          capturedWaybills: wave.capturedWaybills,
          twinSubmittedPosts: twinState.submittedOnlinePosts.length,
          twinUniqueSubmittedOrders: orderHitCount.size,
          cloudExactTrackingMatches: exactCloudMatches,
          walTotalEntries,
          walUnfinishedEntries,
        };
      },
    );

    // ========================================================================
    // Stage 2 · 20-Round Endurance Soak (Frontier Push + Mid-Soak Captcha + Mid-Soak CSRF 10010 + Drift)
    // ========================================================================
    if (stage1Ok) {
      await runStage(
        "P5-S2",
        "20-Round Endurance Soak (Frontier Push + R7 Captcha + R14 CSRF 10010 + Memory/Latency Drift)",
        async () => {
          assert(wsProc?.pid, "workstation child pid missing");

          // Enable Frontier push while setting daily clock slots to 23:59 & syncIntervalMin=120 so no background cruise collides with soak rounds
          const cfgRes = await wsApi("POST", "/api/workstation/config", {
            autopilotEnabled: true,
            enableFrontierPush: true,
            enableAutoStockCruise: false,
            syncIntervalMin: 120,
            reconcileTimeCst: "23:59",
            dispatchTimeCst: "23:59",
          });
          assert(cfgRes.ok && cfgRes.json.ok, `enableFrontierPush config failed: ${cfgRes.rawText}`);

          // Anchor warm steady state & confirm real Frontier WebSocket hook is live before sampling baseline RSS
          const warmupProbe = await wsApi<{ ok: boolean }>("POST", "/api/workstation/delta-probe");
          assert(warmupProbe.ok && warmupProbe.json.ok && warmupProbe.json.data?.ok, `Stage 2 warmup delta-probe failed: ${warmupProbe.rawText}`);
          const warmupSync = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
          assert(warmupSync.ok && warmupSync.json.ok, `Stage 2 warmup sync-orders failed: ${warmupSync.rawText}`);

          await waitForCondition(
            async () => {
              const st = await wsApi<{ installed: boolean; wsReadyState: number | null }>(
                "GET",
                "/api/workstation/frontier/status",
              );
              const cState = await chaosState();
              if (st.ok && st.json.data?.installed && st.json.data.wsReadyState === 1 && cState.wsClientsCount >= 1) {
                return { wsClientsCount: cState.wsClientsCount };
              }
              return null;
            },
            { timeoutMs: 25_000, pollMs: 400, label: "Frontier WebSocket attached before Stage 2 soak" },
          );

          const rssBeforeKb = sampleProcessRssKb(wsProc.pid);
          const rounds: RoundTelemetry[] = [];
          let unexpectedErrors = 0;
          let captchaDetectMs = 0;
          let captchaInjectedAndRecovered = false;
          let csrfRotatedTransparently = false;
          let csrfRetryPostSucceeded = false;
          let csrfTokenBefore = "";
          let csrfTokenAfter = "";
          let activeDeltaRoundsVerified = 0;
          let totalDeltaOrdersSynced = 0;
          let totalDeltaAftersalesSynced = 0;
          let frontierPushRoundsVerified = 0;
          const twinOrdersShipped = seedOrders.map((o) => makeTwinOrder(o, 3));
          const injectedSoakOrderIds: string[] = [];

          try {
            for (let round = 1; round <= SOAK_ROUNDS; round++) {
              assert(wsProc.exitCode === null && wsProc.signalCode === null, `Workstation child exited unexpectedly before round ${round}`);

              // Wait briefly if a Frontier wakeup from a previous round is finishing
              await waitForCondition(
                async () => {
                  const st = await wsStatus();
                  return st.running ? null : true;
                },
                { timeoutMs: 20_000, pollMs: 200, label: `workstation idle before round ${round}` },
              );

              const isActiveDeltaRound = ACTIVE_DELTA_ROUNDS.has(round);
              let csrfArmedAtMs = 0;
              if (isActiveDeltaRound) {
                const deltaSpecs: SeedOrderSpec[] = [1, 2].map((k) => {
                  const seq = 600 + round * 10 + k;
                  const loc = BUYER_CITIES[(round + k) % BUYER_CITIES.length]!;
                  const extId = makeOrderId(8, seq);
                  injectedSoakOrderIds.push(extId);
                  return {
                    seq,
                    externalOrderId: extId,
                    province: loc.province,
                    city: loc.city,
                    buyerName: `买家P5_R${round}_${k}`,
                    buyerPhone: `139****${String(7000 + round * 10 + k)}`,
                  };
                });
                const deltaAftersaleOrderId = deltaSpecs[0]!.externalOrderId;
                await chaosSeed({
                  mode: "merge",
                  orders: deltaSpecs.map((s) => makeTwinOrder(s, 2)),
                  aftersales: [
                    makeTwinAftersale({
                      aftersaleId: `AS_P5_SOAK_R${round}`,
                      orderId: deltaAftersaleOrderId,
                      statusCode: 6,
                      statusText: "待商家处理",
                    }),
                  ],
                });
              }

              if (round === CSRF_ROUND) {
                const csrfOrderSpec: SeedOrderSpec = {
                  seq: 880,
                  externalOrderId: makeOrderId(8, 880),
                  province: "浙江省",
                  city: "杭州市",
                  buyerName: "买家P5_CSRF",
                  buyerPhone: "139****8880",
                };
                injectedSoakOrderIds.push(csrfOrderSpec.externalOrderId);
                await chaosSeed({
                  mode: "merge",
                  orders: [makeTwinOrder(csrfOrderSpec, 2)],
                  aftersales: [
                    makeTwinAftersale({
                      aftersaleId: "AS_P5_CSRF_R14",
                      orderId: csrfOrderSpec.externalOrderId,
                      statusCode: 6,
                      statusText: "待商家处理",
                    }),
                  ],
                });
                const preCsrf = await chaosState();
                csrfTokenBefore = preCsrf.csrfToken;
                csrfArmedAtMs = Date.now() - 50;
                await chaosConfig({ csrfRotateOnce: true });
              }

              const tRound0 = performance.now();

              // 1. delta-probe
              const tDp0 = performance.now();
              const dpRes = await wsApi<{ ok: boolean; stockUpOrders?: number; aftersaleWaitAuditCount?: number }>(
                "POST",
                "/api/workstation/delta-probe",
              );
              const deltaProbeMs = Math.round(performance.now() - tDp0);
              if (!dpRes.ok || !dpRes.json.ok || !dpRes.json.data?.ok) {
                unexpectedErrors++;
                throw new Error(`Round ${round} delta-probe failed: ${dpRes.rawText}`);
              }
              if (isActiveDeltaRound) {
                assert(
                  (dpRes.json.data.stockUpOrders ?? 0) >= 2 && (dpRes.json.data.aftersaleWaitAuditCount ?? 0) >= 1,
                  `Round ${round} active delta-probe missed injected orders/aftersales: ${JSON.stringify(dpRes.json.data)}`,
                );
              }

              // 2. sync-orders (with R7 mid-soak TTGCaptcha fault injection & recovery)
              const tSync0 = performance.now();
              let faultEvent: string | undefined;
              let deltaOrdersSynced = 0;
              let deltaAftersalesSynced = 0;

              if (round === CAPTCHA_ROUND) {
                faultEvent = "R7_TTGCaptcha";
                const captchaProbeOrder: SeedOrderSpec = {
                  seq: 901,
                  externalOrderId: makeOrderId(9, 1),
                  province: "浙江省",
                  city: "杭州市",
                  buyerName: "买家P5_CAP",
                  buyerPhone: "139****9001",
                };
                // Merge 1 stock_up order so pullOrdersAndAftersales does NOT skip /api/order/searchlist
                await chaosSeed({
                  mode: "merge",
                  orders: [makeTwinOrder(captchaProbeOrder, 2)],
                });
                await chaosConfig({ captchaOnPath: "/api/order/searchlist", captchaSolved: false });

                const tCap0 = performance.now();
                const capRes = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
                captchaDetectMs = Math.round(performance.now() - tCap0);

                assert(!capRes.ok || !capRes.json.ok, "Round 7 sync-orders must fail on TTGCaptcha");
                assert(
                  /CAPTCHA_REQUIRED|安全验证|滑块/i.test(capRes.json.message ?? capRes.rawText),
                  `Round 7 expected CAPTCHA_REQUIRED error, got: ${capRes.rawText}`,
                );
                assert(captchaDetectMs < 10_000, `Round 7 captcha detection too slow (${captchaDetectMs}ms >= 10000ms)`);

                const pausedStatus = await wsStatus();
                assert.equal(
                  pausedStatus.riskPaused?.kind,
                  "captcha",
                  `Round 7 expected riskPaused.kind=captcha, got ${JSON.stringify(pausedStatus.riskPaused)}`,
                );

                // Solve captcha & resume workstation
                await chaosConfig({ captchaOnPath: null, captchaSolved: true });
                await chaosCaptchaSolve();
                await sleep(350);
                const resumeRes = await wsApi("POST", "/api/workstation/risk-pause/resume");
                assert(resumeRes.ok && resumeRes.json.ok, `Round 7 risk-pause/resume failed: ${resumeRes.rawText}`);
                const resumedStatus = await wsStatus();
                assert(!resumedStatus.riskPaused, `Round 7 expected riskPaused cleared, got ${JSON.stringify(resumedStatus.riskPaused)}`);

                // Verify immediate sync-orders recovery
                const recoveredSync = await wsApi("POST", "/api/workstation/sync-orders", { pullOnly: true });
                assert(recoveredSync.ok && recoveredSync.json.ok, `Round 7 post-resume sync-orders failed: ${recoveredSync.rawText}`);

                // Restore clean 0 stock_up state so idle rounds exercise delta short-circuit cleanly
                await chaosSeed({ mode: "replace", orders: twinOrdersShipped, aftersales: [] });
                await cloudInvoke("admin.commitDouyinCsv", {
                  orderRows: [],
                  refundRows: [
                    {
                      externalOrderId: captchaProbeOrder.externalOrderId,
                      refundStatus: "refunded",
                      stage: "confirmed",
                      reason: "P5 Round 7 captcha probe cleanup",
                    },
                  ],
                  confirmZeroRefundsToday: false,
                  doudianShopId: "D1",
                });
                captchaInjectedAndRecovered = true;
              } else {
                const syncRes = await wsApi<{
                  orders?: {
                    ordersCount?: number;
                    aftersalesCount?: number;
                    captureMetrics?: { deltaProbeShortCircuited?: boolean };
                  };
                }>("POST", "/api/workstation/sync-orders", { pullOnly: true });
                if (!syncRes.ok || !syncRes.json.ok) {
                  unexpectedErrors++;
                  throw new Error(`Round ${round} sync-orders failed: ${syncRes.rawText}`);
                }
                if (isActiveDeltaRound) {
                  deltaOrdersSynced = syncRes.json.data?.orders?.ordersCount ?? 0;
                  deltaAftersalesSynced = syncRes.json.data?.orders?.aftersalesCount ?? 0;
                  assert(
                    deltaOrdersSynced >= 2 &&
                      deltaAftersalesSynced >= 1 &&
                      syncRes.json.data?.orders?.captureMetrics?.deltaProbeShortCircuited !== true,
                    `Round ${round} expected active non-short-circuited delta sync (>=2 orders, >=1 aftersale), got ${JSON.stringify(syncRes.json.data)}`,
                  );
                  activeDeltaRoundsVerified++;
                  totalDeltaOrdersSynced += deltaOrdersSynced;
                  totalDeltaAftersalesSynced += deltaAftersalesSynced;
                }
              }
              const syncOrdersMs = Math.round(performance.now() - tSync0);

              // 3. reconcile
              const tRec0 = performance.now();
              const recRes = await wsApi("POST", "/api/workstation/reconcile");
              const reconcileMs = Math.round(performance.now() - tRec0);
              if (!recRes.ok || !recRes.json.ok) {
                unexpectedErrors++;
                throw new Error(`Round ${round} reconcile failed: ${recRes.rawText}`);
              }

              // R14 CSRF 10010 transparent refresh verification under strictCsrfValidation=true
              if (round === CSRF_ROUND) {
                faultEvent = "R14_CSRF_10010";
                const postCsrf = await chaosState();
                csrfTokenAfter = postCsrf.csrfToken;
                const csrfSlice = postCsrf.auditLog.filter((e) => e.ts >= csrfArmedAtMs);
                const saw10010 = csrfSlice.some((e) => String(e.note ?? "").startsWith("csrf_rotate_once_10010"));
                const refreshedViaIndex = csrfSlice.some((e) => e.pathname === "/common/index/index");
                const tokenRotated = Boolean(csrfTokenAfter && csrfTokenAfter !== csrfTokenBefore);
                const idxRotate = csrfSlice.findIndex((e) => e.pathname === "/common/index/index");
                const postRotateSlice = idxRotate >= 0 ? csrfSlice.slice(idxRotate + 1) : [];
                const sawStrictRejectAfterRotate = postRotateSlice.some((e) =>
                  String(e.note ?? "").startsWith("csrf_strict_reject_10010"),
                );
                csrfRetryPostSucceeded =
                  idxRotate >= 0 &&
                  !sawStrictRejectAfterRotate &&
                  postRotateSlice.some((e) => e.method === "POST" && e.status === 200 && !String(e.note ?? "").includes("csrf"));
                assert(saw10010, `Round 14 expected csrf_rotate_once_10010 in auditLog slice (${csrfSlice.length} entries)`);
                assert(
                  refreshedViaIndex && tokenRotated,
                  `Round 14 expected /common/index/index CSRF rotation (refreshed=${refreshedViaIndex}, before=${csrfTokenBefore}, after=${csrfTokenAfter})`,
                );
                assert(
                  csrfRetryPostSucceeded,
                  `Round 14 expected retried POST to succeed under strictCsrfValidation=true after rotation: ${JSON.stringify(csrfSlice)}`,
                );
                csrfRotatedTransparently = true;
              }

              // Reset Twin back to shipped baseline after active delta / CSRF rounds so idle rounds test short-circuit
              if (isActiveDeltaRound || round === CSRF_ROUND) {
                await chaosSeed({ mode: "replace", orders: twinOrdersShipped, aftersales: [] });
              }

              // Rounds 5, 10, 15, 20: Push real Frontier multi-item "230001" + aftersale_alert + export_ready
              let frontierPushClients: number | undefined;
              let wsClientsCount: number | undefined;
              if (FRONTIER_PUSH_ROUNDS.has(round)) {
                const pushTodoRes = await chaosWsPush({
                  payload: {
                    "230001": [
                      {
                        id: `p5_soak_todo_r${round}_order`,
                        content_struct: JSON.stringify({
                          todo_reminder: {
                            todo_desc: `P5耐力巡检待办提醒 R${round}`,
                            todo_num: round,
                            jump_url: "/ffa/morder/order/list",
                          },
                        }),
                      },
                      {
                        id: `p5_soak_todo_r${round}_aftersale`,
                        content_struct: JSON.stringify({
                          todo_reminder: {
                            todo_desc: `P5售后退款待审核 R${round}`,
                            todo_num: 1,
                            jump_url: "/ffa/maftersale/aftersale/list",
                          },
                        }),
                      },
                    ],
                  },
                });
                const pushAftersaleRes = await chaosWsPush({
                  payload: {
                    web_floating_notices: [
                      {
                        notice_id: `p5_soak_as_notice_r${round}`,
                        title: "买家售后退款提醒",
                        content: `P5耐力巡检 R${round} 买家发起退款申请`,
                        template_code: "aftersale_apply",
                        jump_url: "/ffa/maftersale/aftersale/list",
                      },
                    ],
                  },
                });
                const pushExportReadyRes = await chaosWsPush({
                  payload: {
                    event_type: "async_task_status_change",
                    task_id: `p5_soak_export_r${round}`,
                    data: {
                      banner_info: {
                        banner_title: `P5异步导出已完成 R${round}`,
                        task_id: `p5_soak_export_r${round}`,
                      },
                    },
                  },
                });
                const st = await chaosState();
                frontierPushClients = Math.min(pushTodoRes.clients, pushAftersaleRes.clients, pushExportReadyRes.clients);
                wsClientsCount = st.wsClientsCount;
                assert(
                  wsClientsCount >= 1 && frontierPushClients >= 1,
                  `Round ${round} Frontier WS disconnected (wsClientsCount=${wsClientsCount}, pushClients=${frontierPushClients})`,
                );
                frontierPushRoundsVerified++;
              }

              const totalMs = Math.round(performance.now() - tRound0);
              rounds.push({
                round,
                totalMs,
                deltaProbeMs,
                syncOrdersMs,
                reconcileMs,
                ...(isActiveDeltaRound
                  ? { activeDeltaInjected: true, deltaOrdersSynced, deltaAftersalesSynced }
                  : {}),
                ...(faultEvent ? { faultEvent } : {}),
                ...(frontierPushClients !== undefined ? { frontierPushClients } : {}),
                ...(wsClientsCount !== undefined ? { wsClientsCount } : {}),
              });
              console.log(
                `[P5-S2] R${String(round).padStart(2, "0")}/${SOAK_ROUNDS} total=${totalMs}ms (dp=${deltaProbeMs}ms, sync=${syncOrdersMs}ms, rec=${reconcileMs}ms)${isActiveDeltaRound ? ` [activeDelta:${deltaOrdersSynced}ord/${deltaAftersalesSynced}as]` : ""}${faultEvent ? ` [${faultEvent}]` : ""}${wsClientsCount !== undefined ? ` [wsClients=${wsClientsCount}]` : ""}`,
              );
            }
          } finally {
            await wsApi("POST", "/api/workstation/config", { autopilotEnabled: false }).catch(() => {});
            if (injectedSoakOrderIds.length > 0) {
              await cloudInvoke("admin.commitDouyinCsv", {
                orderRows: [],
                refundRows: injectedSoakOrderIds.map((externalOrderId) => ({
                  externalOrderId,
                  refundStatus: "refunded",
                  stage: "confirmed",
                  reason: "P5 Stage 2 active delta cleanup",
                })),
                confirmZeroRefundsToday: false,
                doudianShopId: "D1",
              }).catch(() => {});
            }
          }

          const rssAfterKb = sampleProcessRssKb(wsProc.pid);
          const rssDeltaKb = rssAfterKb - rssBeforeKb;
          const rssBeforeMb = Number((rssBeforeKb / 1024).toFixed(2));
          const rssAfterMb = Number((rssAfterKb / 1024).toFixed(2));
          const rssDeltaMb = Number((rssDeltaKb / 1024).toFixed(2));

          const first5 = rounds.slice(0, 5).map((r) => r.totalMs);
          const last5 = rounds.slice(SOAK_ROUNDS - 5, SOAK_ROUNDS).map((r) => r.totalMs);
          const rounds1To5MedianMs = median(first5);
          const rounds16To20MedianMs = median(last5);
          const latencyDriftPct = Number(
            (((rounds16To20MedianMs - rounds1To5MedianMs) / Math.max(1, rounds1To5MedianMs)) * 100).toFixed(1),
          );

          assert.equal(unexpectedErrors, 0, `Expected 0 unexpected errors during soak, got ${unexpectedErrors}`);
          assert.equal(
            activeDeltaRoundsVerified,
            ACTIVE_DELTA_ROUNDS.size,
            `Expected ${ACTIVE_DELTA_ROUNDS.size} active delta soak rounds verified, got ${activeDeltaRoundsVerified}`,
          );
          assert.equal(captchaInjectedAndRecovered, true, "Round 7 TTGCaptcha fault injection & recovery did not complete");
          assert.equal(csrfRotatedTransparently, true, "Round 14 CSRF 10010 transparent rotation did not complete");
          assert.equal(csrfRetryPostSucceeded, true, "Round 14 CSRF retried POST did not pass under strictCsrfValidation");
          assert.equal(
            frontierPushRoundsVerified,
            FRONTIER_PUSH_ROUNDS.size,
            `Expected ${FRONTIER_PUSH_ROUNDS.size} Frontier push rounds verified, got ${frontierPushRoundsVerified}`,
          );
          assert(wsProc.exitCode === null && wsProc.signalCode === null, "Workstation process crashed during soak");

          console.log(
            `[P5-S2] latencyProfile=${LATENCY_PROFILE} | activeDeltaRounds=${activeDeltaRoundsVerified}/${ACTIVE_DELTA_ROUNDS.size} (${totalDeltaOrdersSynced} orders, ${totalDeltaAftersalesSynced} aftersales) | Drift: R1-5 median=${rounds1To5MedianMs}ms (range ${Math.min(...first5)}..${Math.max(...first5)}ms) vs R16-20 median=${rounds16To20MedianMs}ms (range ${Math.min(...last5)}..${Math.max(...last5)}ms) [${latencyDriftPct >= 0 ? "+" : ""}${latencyDriftPct}%] | RSS: ${rssBeforeMb}MB -> ${rssAfterMb}MB (delta ${rssDeltaMb >= 0 ? "+" : ""}${rssDeltaMb}MB)`,
          );

          return {
            latencyProfile: LATENCY_PROFILE,
            strictCsrfValidation: true,
            roundsCompleted: rounds.length,
            activeDeltaRoundsVerified,
            totalDeltaOrdersSynced,
            totalDeltaAftersalesSynced,
            unexpectedErrors,
            rounds1To5MedianMs,
            rounds1To5RangeMs: [Math.min(...first5), Math.max(...first5)],
            rounds16To20MedianMs,
            rounds16To20RangeMs: [Math.min(...last5), Math.max(...last5)],
            latencyDriftPct,
            rssBeforeKb,
            rssAfterKb,
            rssDeltaKb,
            rssBeforeMb,
            rssAfterMb,
            rssDeltaMb,
            captchaDetectMs,
            captchaInjectedAndRecovered,
            csrfRotatedTransparently,
            csrfRetryPostSucceeded,
            csrfTokenBefore,
            csrfTokenAfter,
            frontierPushRoundsVerified,
            frontierEventTypesPushed: ["230001_multi_item", "aftersale_alert", "export_ready"],
            roundTelemetry: rounds,
          };
        },
      );
    }
  } finally {
    // ========================================================================
    // Guaranteed Teardown (NEVER touch 3880/3881/.local-dev/wxtz-doudian-workstation)
    // ========================================================================
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await runCleanup();
  }

  // Verify 0 remaining `"wxtz-prod-stress-p5"` task spaces after teardown
  const teardownOk = egoCleanupResult.closed && egoCleanupResult.remainingMatches === 0;
  results.push({
    id: "P5-TEARDOWN",
    name: "Zero Remaining wxtz-prod-stress-p5 Task Spaces & Clean Resource Teardown",
    ok: teardownOk,
    ms: 0,
    metrics: {
      closed: egoCleanupResult.closed,
      remainingMatches: egoCleanupResult.remainingMatches,
      detail: egoCleanupResult.detail,
    },
    ...(!teardownOk ? { error: egoCleanupResult.detail } : {}),
  });

  // ==========================================================================
  // Summary Report (Human-Readable Table + Structured JSON)
  // ==========================================================================
  const totalMs = Math.round(performance.now() - suiteStartedAt);
  const expectedStageIds = ["P5-SEED", "P5-S1", "P5-S2", "P5-TEARDOWN"];
  const passed = results.filter((r) => r.ok).length;
  const allPassed = expectedStageIds.every((id) => results.some((r) => r.id === id && r.ok));

  console.log("\n=== Production Stress Suite P5 Report ===");
  console.log("| ID | Status | Duration | Stage |");
  console.log("|---|---|---|---|");
  for (const r of results) {
    console.log(`| ${r.id} | ${r.ok ? "PASS" : "FAIL"} | ${r.ms}ms | ${r.name} |`);
  }
  console.log(`\nPassed: ${passed}/${expectedStageIds.length} | Total duration: ${totalMs}ms`);

  const report = {
    suite: "prod-stress-p5",
    latencyProfile: LATENCY_PROFILE,
    strictCsrfValidation: true,
    ok: allPassed,
    passed,
    total: expectedStageIds.length,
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

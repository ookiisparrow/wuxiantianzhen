#!/usr/bin/env node
/**
 * Plan B · 30-Day Full Lifecycle & Livestream Surge Stress Runner.
 *
 * Runs against an isolated real HTTP `scripts/dev-server.ts` on 127.0.0.1:3898
 * (`--data-dir <tmp> --reset --mock-ports`) and simulates a compressed 30-day shop
 * lifecycle:
 *  - Seeding 150 weavers (70 JZH, 70 national non-remote, 10 remote) & 20 styles
 *  - Phase 1 (Days 1–10): steady-state page_json orders (~1,600), JZH dispatch priority,
 *    cooling-period & capacity bounds, ready-stock zero oversell, 4–12d delayed sign-offs
 *  - Phase 2 (Days 11–12): livestream surge (3,200/day = 6,400 orders), auto overflow
 *    switch to scheduled_csv, real DEFLATE .xlsx hot-folder ingestion (Jumps 1–4),
 *    Fail-Closed Jump 1+2 pairing, <=250 chunking, SHA-256 idempotent re-scan,
 *    ¥80k warn & ¥95k hard tax brake (without double-braking)
 *  - Phase 3 (Days 13–30): ~18% refund storm across all 6 lifecycle stages,
 *    weight-difference surcharge & cancelled-waybill reversal shipping bills,
 *    14-day weaver bank payout CSV batches & exact 0-Fen ledger reconciliation
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  COLLECTIONS,
  DAY_MS,
  HOUR_MS,
  LEDGER_ACCOUNT_CODES,
  MINUTE_MS,
  computeTaxBrakeSafeStock,
  evaluatePageCaptureOverflow,
  inferRegionFromProvince,
  type DispatchOfferDoc,
  type ExternalOrderIndexDoc,
  type LedgerEntryDoc,
  type OrderDoc,
  type OrderPackageDoc,
  type OrdersPullResult,
  type RegionCode,
  type ShipmentDoc,
  type StockSyncTarget,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
} from "@wxtz/shared";
import {
  WorkstationAutopilotEngine,
  buildSimpleXlsxBuffer,
  scanAndIngestCsvHotFolder,
  type DoudianEgoCdpDriver,
  type SalesChannelAdapter,
  type WorkstationCloudClient,
} from "@wxtz/workstation";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DEV_SERVER_SCRIPT = path.join(REPO_ROOT, "scripts/dev-server.ts");
const SIM_PORT = Number(process.env.WXTZ_PLAN_B_PORT || 3898);
const SIM_HOST = "127.0.0.1";
const BASE_URL = `http://${SIM_HOST}:${SIM_PORT}`;
const ADMIN_PASSCODE = "PlanB_30Day_Sim_Pass_2026!";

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
      overrides.WXTZ_OVERRIDE_PATH ?? path.join(os.tmpdir(), `wxtz-plan-b-override-${process.pid}.json`),
    WXTZ_WORKSTATION_TOKEN:
      overrides.WXTZ_WORKSTATION_TOKEN ?? `plan_b_ephemeral_${crypto.randomBytes(12).toString("hex")}`,
    ...overrides,
  };
}

// Anchor Day 1 at 2027-03-01 10:00:00 CST so all 30 simulated days stay cleanly inside
// one calendar month (March 2027) and never collide with dev seed timestamps.
const DAY1_10AM_CST_MS = Date.UTC(2027, 2, 1, 2, 0, 0);
const dayAt = (day: number, hourCst = 10, min = 0): number =>
  DAY1_10AM_CST_MS + (day - 1) * DAY_MS + (hourCst - 10) * HOUR_MS + min * MINUTE_MS;

function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = createRng(20270301);

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Generates a valid 19-digit Doudian order ID that NEVER ends in 0000 (avoids Excel truncation guard). */
function makeOrderId(day: number, seq: number, child = 1): string {
  const tailDigit = ((seq + child) % 9) + 1;
  return `7492703${pad2(day)}${String(seq).padStart(5, "0")}${pad2(child)}${tailDigit}9`;
}

function makeParentOrderId(day: number, groupSeq: number): string {
  const tailDigit = (groupSeq % 9) + 1;
  return `7492703${pad2(day)}${String(groupSeq).padStart(5, "0")}99${tailDigit}1`;
}

function formatCstDateTime(utcMs: number): string {
  const cst = new Date(utcMs + 8 * HOUR_MS);
  return (
    `${cst.getUTCFullYear()}-${pad2(cst.getUTCMonth() + 1)}-${pad2(cst.getUTCDate())} ` +
    `${pad2(cst.getUTCHours())}:${pad2(cst.getUTCMinutes())}:${pad2(cst.getUTCSeconds())}`
  );
}

function parseYuanStringToFen(raw: string): number {
  const clean = raw.replace(/^["'\t\s]+|["'\s]+$/g, "").replace(/[¥￥,]/g, "");
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(clean);
  if (!m) throw new Error(`Invalid yuan string in CSV: ${JSON.stringify(raw)}`);
  const sign = m[1] === "-" ? -1 : 1;
  const fen = sign * (Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0")));
  return fen;
}

function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(2));
}

async function runBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T, idx: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

function verifyDeflateXlsx(buf: Buffer, label: string): void {
  assert.ok(buf.length > 64, `${label}: xlsx buffer too small`);
  assert.equal(buf.readUInt32LE(0), 0x04034b50, `${label}: missing ZIP local header signature`);
  assert.equal(buf.readUInt16LE(8), 8, `${label}: expected DEFLATE compression method (8)`);
}

interface ApiCallOptions {
  nowUtcMs?: number;
  adminToken?: string;
  app?: "mp-weaver" | "mp-buyer";
  openid?: string;
  reviewerToken?: string;
  allowError?: boolean;
}

interface RawApiResponse<T = unknown> {
  ok: boolean;
  data?: T;
  code?: string;
  message?: string;
  details?: unknown;
}

class SimHttpClient {
  public readonly latenciesMs: number[] = [];
  public readonly actionCounts = new Map<string, number>();
  public adminToken = "";
  public adminTokenExpiresAt = 0;
  public currentNowMs = DAY1_10AM_CST_MS;

  async rawCall<T = unknown>(
    action: string,
    payload: Record<string, unknown> = {},
    opts: ApiCallOptions = {},
  ): Promise<RawApiResponse<T>> {
    const nowUtcMs = opts.nowUtcMs ?? this.currentNowMs;
    const body: Record<string, unknown> = {
      action,
      payload,
      nowUtcMs,
    };
    if (opts.app) body.app = opts.app;
    if (opts.openid) body.openid = opts.openid;
    if (opts.reviewerToken) body.reviewerToken = opts.reviewerToken;
    if (!opts.openid && !opts.app) {
      const tok = opts.adminToken ?? this.adminToken;
      if (tok) body.adminToken = tok;
    }

    const t0 = performance.now();
    const res = await fetch(`${BASE_URL}/wxtz-api`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const elapsed = performance.now() - t0;
    this.latenciesMs.push(elapsed);
    this.actionCounts.set(action, (this.actionCounts.get(action) ?? 0) + 1);

    const json = (await res.json()) as RawApiResponse<T>;
    if (!opts.allowError && (!res.ok || !json.ok)) {
      throw new Error(
        `HTTP /wxtz-api ${action} failed (status=${res.status}, code=${json.code ?? "?"}): ${json.message ?? JSON.stringify(json)}`,
      );
    }
    return json;
  }

  async ensureAdminSession(nowMs: number): Promise<void> {
    this.currentNowMs = nowMs;
    if (this.adminToken && nowMs < this.adminTokenExpiresAt - HOUR_MS) return;
    const res = await this.rawCall<{ token: string; expiresAt: number }>(
      "admin.login",
      { passcode: ADMIN_PASSCODE, operatorId: "usr_admin_sim", persistDevice: false },
      { nowUtcMs: nowMs, adminToken: "" },
    );
    this.adminToken = res.data!.token;
    this.adminTokenExpiresAt = res.data!.expiresAt;
  }

  async admin<T = unknown>(action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> {
    const ts = nowMs ?? this.currentNowMs;
    await this.ensureAdminSession(ts);
    const res = await this.rawCall<T>(action, payload, { nowUtcMs: ts });
    return res.data as T;
  }

  async adminExpectError(action: string, payload: Record<string, unknown>, nowMs?: number): Promise<RawApiResponse> {
    const ts = nowMs ?? this.currentNowMs;
    await this.ensureAdminSession(ts);
    return this.rawCall(action, payload, { nowUtcMs: ts, allowError: true });
  }

  async weaver<T = unknown>(openid: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> {
    const ts = nowMs ?? this.currentNowMs;
    const res = await this.rawCall<T>(action, payload, { nowUtcMs: ts, app: "mp-weaver", openid });
    return res.data as T;
  }

  async weaverExpectError(openid: string, action: string, payload: Record<string, unknown>, nowMs?: number): Promise<RawApiResponse> {
    const ts = nowMs ?? this.currentNowMs;
    return this.rawCall(action, payload, { nowUtcMs: ts, app: "mp-weaver", openid, allowError: true });
  }

  async buyer<T = unknown>(openid: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> {
    const ts = nowMs ?? this.currentNowMs;
    const res = await this.rawCall<T>(action, payload, { nowUtcMs: ts, app: "mp-buyer", openid });
    return res.data as T;
  }

  async buyerRaw<T = unknown>(openid: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<RawApiResponse<T>> {
    const ts = nowMs ?? this.currentNowMs;
    return this.rawCall<T>(action, payload, { nowUtcMs: ts, app: "mp-buyer", openid, allowError: true });
  }

  async reviewer<T = unknown>(openid: string, reviewerToken: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> {
    const ts = nowMs ?? this.currentNowMs;
    const res = await this.rawCall<T>(action, payload, { nowUtcMs: ts, app: "mp-weaver", openid, reviewerToken });
    return res.data as T;
  }

  getLatencyStats() {
    const sorted = [...this.latenciesMs].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, v) => acc + v, 0);
    return {
      totalCalls: sorted.length,
      avgMs: sorted.length ? Number((sum / sorted.length).toFixed(2)) : 0,
      minMs: sorted.length ? Number(sorted[0]!.toFixed(2)) : 0,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      maxMs: sorted.length ? Number(sorted[sorted.length - 1]!.toFixed(2)) : 0,
    };
  }
}

interface PersistedDbSnapshot {
  counts: Record<string, number>;
  collections: {
    users: UserDoc[];
    orders: OrderDoc[];
    orderPackages: OrderPackageDoc[];
    externalOrderIndex: ExternalOrderIndexDoc[];
    shipments: ShipmentDoc[];
    dispatchOffers: DispatchOfferDoc[];
    weaverAccounts: WeaverAccountDoc[];
    weaverStock: WeaverStockDoc[];
    ledgerEntries: LedgerEntryDoc[];
    [key: string]: unknown[];
  };
}

function readDbJson(dbFilePath: string): PersistedDbSnapshot {
  return JSON.parse(fs.readFileSync(dbFilePath, "utf8")) as PersistedDbSnapshot;
}

async function waitForHealth(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      if (res.ok) {
        const body = (await res.json()) as { ok?: boolean };
        if (body?.ok) return;
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`dev-server failed to become healthy on ${BASE_URL} within ${timeoutMs}ms: ${lastErr}`);
}

async function killChildCleanly(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
  });
}

// ============================================================================
// Realistic Chinese Names, Regions, & Catalog Generators
// ============================================================================
const SURNAMES = ["林", "陈", "周", "吴", "郑", "王", "赵", "孙", "钱", "李", "沈", "徐", "朱", "胡", "郭", "何", "高", "罗", "梁", "谢"];
const GIVEN_A = ["巧", "静", "敏", "秀", "芳", "梅", "兰", "春", "秋", "慧", "雅", "清", "柔", "暖", "心"];
const GIVEN_B = ["珍", "娟", "丽", "萍", "霞", "玲", "英", "华", "莹", "雪", "雯", "婷", "芸", "蕾", "瑶"];

function chineseWeaverName(idx: number): string {
  const s = SURNAMES[idx % SURNAMES.length]!;
  const a = GIVEN_A[Math.floor(idx / SURNAMES.length) % GIVEN_A.length]!;
  const b = GIVEN_B[Math.floor(idx / (SURNAMES.length * 2)) % GIVEN_B.length]!;
  return `${s}${a}${b}`;
}

const JZH_CITIES: ReadonlyArray<readonly [string, string, string]> = [
  ["浙江省", "杭州市", "余杭区"],
  ["浙江省", "嘉兴市", "南湖区"],
  ["浙江省", "宁波市", "鄞州区"],
  ["浙江省", "温州市", "鹿城区"],
  ["江苏省", "苏州市", "吴中区"],
  ["江苏省", "南京市", "玄武区"],
  ["江苏省", "无锡市", "滨湖区"],
  ["上海市", "上海市", "徐汇区"],
  ["上海市", "上海市", "浦东新区"],
];

const NATIONAL_CITIES: ReadonlyArray<readonly [string, string, string]> = [
  ["广东省", "广州市", "天河区"],
  ["广东省", "深圳市", "南山区"],
  ["山东省", "济南市", "历下区"],
  ["山东省", "青岛市", "市南区"],
  ["河南省", "郑州市", "金水区"],
  ["湖北省", "武汉市", "武昌区"],
  ["湖南省", "长沙市", "岳麓区"],
  ["四川省", "成都市", "锦江区"],
  ["福建省", "福州市", "鼓楼区"],
  ["北京市", "北京市", "朝阳区"],
  ["河北省", "石家庄市", "长安区"],
  ["江西省", "南昌市", "东湖区"],
  ["陕西省", "西安市", "雁塔区"],
  ["重庆市", "重庆市", "渝北区"],
];

const REMOTE_CITIES: ReadonlyArray<readonly [string, string, string]> = [
  ["新疆维吾尔自治区", "乌鲁木齐市", "天山区"],
  ["西藏自治区", "拉萨市", "城关区"],
  ["青海省", "西宁市", "城中区"],
];

const BUYER_PROVINCES_MIX: ReadonlyArray<readonly [string, string]> = [
  ["浙江省", "杭州市"],
  ["江苏省", "苏州市"],
  ["上海市", "上海市"],
  ["浙江省", "宁波市"],
  ["广东省", "深圳市"],
  ["广东省", "广州市"],
  ["北京市", "北京市"],
  ["四川省", "成都市"],
  ["湖北省", "武汉市"],
  ["山东省", "青岛市"],
];

interface SeededWeaver {
  userId: string;
  openid: string;
  phone: string;
  weaverNo: string;
  realName: string;
  province: string;
  city: string;
  regionCode: RegionCode;
  group: "jzh" | "national" | "remote";
  creditScore: number;
  dailyCapacityMin: number;
  stickers: string[];
}

interface SeededStyle {
  skuCode: string;
  name: string;
  standardMin: number;
  craftFeeFen: number;
  yarnPoolAccrualFen: number;
  weaverShipShareFen: number;
  retailPriceFen: number;
  highValue: boolean;
  tightYarn: boolean;
}

interface OrderRecord {
  externalOrderId: string;
  parentExternalOrderId?: string;
  skuCode: string;
  qty: number;
  paidFen: number;
  province: string;
  city: string;
  day: number;
}

interface FulfilledPkgTracker {
  packageId: string;
  externalOrderIds: string[];
  weaverId: string;
  trackingNo: string;
  shipDay: number;
  pickedUpAtMs: number;
  targetSignDay: number;
  signedAtMs?: number;
  stageTag: "normal_settle" | "stage3_cancel_pickup" | "stage4_in_transit" | "stage5_signed_return" | "stage6_rejected_refund";
}

// ============================================================================
// Main 30-Day Simulation Runner
// ============================================================================
async function main(): Promise<void> {
  const tStart = performance.now();
  const runId = `sim-plan-b-${Date.now()}`;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-sim-plan-b-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  const tmpHotFolder = path.join(tmpRoot, "hotfolder");
  const wsOverridePath = path.join(tmpRoot, "locators.override.json");
  const wsToken = `plan_b_tok_${crypto.randomBytes(12).toString("hex")}`;
  const dbFilePath = path.join(tmpDataDir, "db.json");
  fs.mkdirSync(tmpDataDir, { recursive: true });
  fs.mkdirSync(tmpHotFolder, { recursive: true });

  let serverChild: ChildProcess | null = null;
  const serverStderr: string[] = [];

  let cleanupPromise: Promise<void> | null = null;
  const runCleanup = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      const child = serverChild;
      serverChild = null;
      await killChildCleanly(child);
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      } catch {}
    })();
    return cleanupPromise;
  };

  const onSigInt = () => {
    console.warn("[PlanB-30Day-Sim] Received SIGINT, tearing down isolated dev-server...");
    void runCleanup().finally(() => process.exit(130));
  };
  const onSigTerm = () => {
    console.warn("[PlanB-30Day-Sim] Received SIGTERM, tearing down isolated dev-server...");
    void runCleanup().finally(() => process.exit(143));
  };
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  try {
    // ------------------------------------------------------------------------
    // 1. Spawn Isolated Real HTTP scripts/dev-server.ts
    // ------------------------------------------------------------------------
    serverChild = spawn(
      process.execPath,
      [
        DEV_SERVER_SCRIPT,
        "--port", String(SIM_PORT),
        "--host", SIM_HOST,
        "--data-dir", tmpDataDir,
        "--reset",
        "--mock-ports",
        "--run-id", runId,
      ],
      {
        cwd: REPO_ROOT,
        env: buildIsolatedEnv(process.env, {
          WXTZ_ADMIN_PASSCODE: ADMIN_PASSCODE,
          WXTZ_OVERRIDE_PATH: wsOverridePath,
          WXTZ_WORKSTATION_TOKEN: wsToken,
        }),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    serverChild.stderr?.on("data", (chunk: Buffer) => {
      serverStderr.push(chunk.toString("utf8"));
      if (serverStderr.length > 40) serverStderr.shift();
    });

    await waitForHealth(15_000);
    const baselineDb = readDbJson(dbFilePath);
    const seedPackageIds = new Set(baselineDb.collections.orderPackages.map((p) => p._id));
    const seedOrderIds = new Set(baselineDb.collections.orders.map((o) => o._id));

    const api = new SimHttpClient();
    await api.ensureAdminSession(dayAt(1, 9, 0));

    // Configure settings for 30-day simulation
    await api.admin("admin.updateSettings", {
      doudian: { presaleCoolMin: 120, spotCoolMin: 30 },
      dispatch: { douyinHorizonDays: 5, miniappHorizonDays: 3, dispatchStart: "08:00", dispatchEnd: "22:00" },
      finance: {
        legalEntityId: "sole_prop",
        monthlyRevenueTaxAlertFen: 8_000_000,
        taxBrakeFen: 9_500_000,
        solePropMonthlyCeilingFen: 10_000_000,
      },
    });

    // ------------------------------------------------------------------------
    // 2. Realistic Scale Seeding: 20 Styles + 150 Weavers + 1 Blind Reviewer
    // ------------------------------------------------------------------------
    await api.admin("admin.upsertYarn", {
      _id: "YARN-GOLD-13",
      name: "金丝棉线",
      brand: "江南线厂",
      itemType: "yarn",
      isBase12: false,
      isMaterialPack: false,
      unitWeightG: 50,
      unitCostFen: 600,
      supplierId: "SUP_JZH_01",
      supplierSkuCode: "JZH-4P-013",
      status: "active",
    });
    await api.admin("admin.upsertYarn", {
      _id: "YARN-TIGHT-14",
      name: "限量稀缺冰岛绒",
      brand: "江南线厂",
      itemType: "yarn",
      isBase12: false,
      isMaterialPack: false,
      unitWeightG: 50,
      unitCostFen: 550,
      supplierId: "SUP_JZH_01",
      supplierSkuCode: "JZH-4P-014",
      status: "active",
    });

    const baseYarnIds = [
      "YARN-WHITE-01", "YARN-PINK-02", "YARN-CREAM-03", "YARN-TAN-04",
      "YARN-RED-05", "YARN-YELLOW-06", "YARN-GREEN-07", "YARN-BLUE-08",
      "YARN-PURPLE-09", "YARN-GRAY-10", "YARN-BROWN-11", "YARN-BLACK-12",
    ];

    const styles: SeededStyle[] = [];
    for (let i = 1; i <= 20; i++) {
      const skuCode = `SKU-SIM-${pad2(i)}`;
      const highValue = i === 18 || i === 19;
      const tightYarn = i === 20;
      const standardMin = highValue ? 140 : tightYarn ? 90 : 45 + (i % 5) * 15;
      const craftFeeFen = highValue ? 5800 + (i - 18) * 700 : tightYarn ? 2600 : 1800 + (i % 6) * 250;
      const retailPriceFen = highValue ? 15800 + (i - 18) * 3000 : tightYarn ? 6800 : 4600 + (i % 5) * 250;
      const primaryYarn = tightYarn ? "YARN-TIGHT-14" : highValue ? "YARN-GOLD-13" : baseYarnIds[(i - 1) % baseYarnIds.length]!;
      const secondaryYarn = baseYarnIds[i % baseYarnIds.length]!;
      const yarnBom = tightYarn
        ? [{ yarnCode: "YARN-TIGHT-14", netWeightG: 30 }]
        : highValue
          ? [{ yarnCode: primaryYarn, netWeightG: 35 }, { yarnCode: secondaryYarn, netWeightG: 20 }]
          : [{ yarnCode: primaryYarn, netWeightG: 20 }, { yarnCode: secondaryYarn, netWeightG: 10 }];
      const yarnPoolAccrualFen = highValue ? 900 : tightYarn ? 420 : 450;

      styles.push({
        skuCode,
        name: tightYarn
          ? "稀缺线材限定款·小云朵"
          : highValue
            ? `高定收藏手工玩偶 ${pad2(i)}`
            : `天真手作挂件 ${pad2(i)}`,
        standardMin,
        craftFeeFen,
        yarnPoolAccrualFen,
        weaverShipShareFen: 300,
        retailPriceFen,
        highValue,
        tightYarn,
      });

      const patId = `pat_sim_${pad2(i)}`;
      await api.admin("admin.upsertPattern", {
        _id: patId,
        skuCode,
        version: 1,
        status: "approved",
        parts: [
          {
            partName: "主体",
            steps: [
              { rowNo: 1, text: "环起 6 短针", stitchCount: 6 },
              { rowNo: 2, text: "6 加针（共 12 针）", stitchCount: 12 },
              { rowNo: 3, text: "不加不减 12 短针收口", stitchCount: 12 },
            ],
          },
        ],
      });

      await api.admin("admin.upsertStyle", {
        _id: skuCode,
        name: styles[styles.length - 1]!.name,
        patternId: patId,
        standardMin,
        riskClass: "core",
        yarnBom,
        wasteRateBp: 1000,
        extraAccessoryCostFen: highValue ? 150 : 50,
        yarnPoolAccrualFen,
        craftFeeFen,
        weaverShipShareFen: 300,
        requiresEnrollment: tightYarn,
        autoSyncDoudianStock: true,
        doudianProductId: `37000000000000${pad2(i)}`,
        status: "active",
      });

      await api.admin("admin.upsertProduct", {
        _id: `prod_sim_${pad2(i)}`,
        skuCode,
        saleType: "made_to_order",
        title: styles[styles.length - 1]!.name,
        priceFen: retailPriceFen,
        buyerShipFeeFen: 0,
        isOnSale: true,
        sortOrder: i,
        coverFileIds: [],
        detailFileIds: [],
      });
    }

    // Verify yarn-deficit guard & out-of-stock clamping on Style #20 (SKU-SIM-20)
    const deficitReject = await api.adminExpectError("admin.upsertStyle", {
      _id: "SKU-SIM-20",
      name: "稀缺线材限定款·小云朵",
      patternId: "pat_sim_20",
      standardMin: 90,
      riskClass: "core",
      yarnBom: [{ yarnCode: "YARN-TIGHT-14", netWeightG: 30 }],
      wasteRateBp: 1000,
      extraAccessoryCostFen: 50,
      yarnPoolAccrualFen: 100, // Deliberately below materialCostFen (413 Fen)
      craftFeeFen: 2600,
      weaverShipShareFen: 300,
      requiresEnrollment: true,
      status: "active",
    });
    assert.equal(deficitReject.ok, false, "Style with yarnPoolAccrualFen < materialCostFen MUST be rejected");

    const priceHikeRes = await api.admin<{ impactedStyleIds: string[] }>("admin.upsertYarn", {
      _id: "YARN-TIGHT-14",
      name: "限量稀缺冰岛绒",
      brand: "江南线厂",
      itemType: "yarn",
      isBase12: false,
      isMaterialPack: false,
      unitWeightG: 50,
      unitCostFen: 900, // Pushes SKU-SIM-20 material cost above yarnPoolAccrualFen (420)
      supplierId: "SUP_JZH_01",
      supplierSkuCode: "JZH-4P-014",
      status: "active",
    });
    assert.ok(
      priceHikeRes.impactedStyleIds.includes("SKU-SIM-20"),
      `Expected yarn price hike to flag SKU-SIM-20 deficit, got: ${JSON.stringify(priceHikeRes.impactedStyleIds)}`,
    );

    // Mark YARN-TIGHT-14 out_of_stock briefly and assert active style upsert is blocked
    await api.admin("admin.upsertYarn", {
      _id: "YARN-TIGHT-14",
      name: "限量稀缺冰岛绒",
      brand: "江南线厂",
      itemType: "yarn",
      isBase12: false,
      isMaterialPack: false,
      unitWeightG: 50,
      unitCostFen: 550,
      supplierId: "SUP_JZH_01",
      supplierSkuCode: "JZH-4P-014",
      status: "out_of_stock",
    });
    const oosReject = await api.adminExpectError("admin.upsertStyle", {
      _id: "SKU-SIM-20",
      name: "稀缺线材限定款·小云朵",
      patternId: "pat_sim_20",
      standardMin: 90,
      riskClass: "core",
      yarnBom: [{ yarnCode: "YARN-TIGHT-14", netWeightG: 30 }],
      wasteRateBp: 1000,
      extraAccessoryCostFen: 50,
      yarnPoolAccrualFen: 420,
      craftFeeFen: 2600,
      weaverShipShareFen: 300,
      requiresEnrollment: true,
      status: "active",
    });
    assert.equal(oosReject.ok, false, "Activating style with out_of_stock yarn MUST be blocked");

    // Restore YARN-TIGHT-14 to active so SKU-SIM-20 remains active with tight enrollment clamping
    await api.admin("admin.upsertYarn", {
      _id: "YARN-TIGHT-14",
      name: "限量稀缺冰岛绒",
      brand: "江南线厂",
      itemType: "yarn",
      isBase12: false,
      isMaterialPack: false,
      unitWeightG: 50,
      unitCostFen: 550,
      supplierId: "SUP_JZH_01",
      supplierSkuCode: "JZH-4P-014",
      status: "active",
    });

    // Seed 150 weavers: 70 JZH, 70 national non-remote, 10 remote (新疆/西藏/青海)
    const weavers: SeededWeaver[] = [];
    for (let i = 1; i <= 150; i++) {
      const group: SeededWeaver["group"] = i <= 70 ? "jzh" : i <= 140 ? "national" : "remote";
      const [province, city, district] =
        group === "jzh"
          ? JZH_CITIES[(i - 1) % JZH_CITIES.length]!
          : group === "national"
            ? NATIONAL_CITIES[(i - 71) % NATIONAL_CITIES.length]!
            : REMOTE_CITIES[(i - 141) % REMOTE_CITIES.length]!;
      const regionCode = inferRegionFromProvince(province);
      const userId = `usr_sim_w_${String(i).padStart(3, "0")}`;
      const openid = `oid_sim_w_${String(i).padStart(3, "0")}`;
      const phone = `138${String(30000000 + i)}`;
      const weaverNo = `SIM${group === "jzh" ? "J" : group === "national" ? "N" : "R"}${String(i).padStart(3, "0")}`;
      const realName = chineseWeaverName(i);
      const isSeniorSkip = i % 3 !== 0; // ~2/3 senior exempt (creditScore 125), ~1/3 standard QC (creditScore 110)
      const creditScore = group === "remote" ? 100 : isSeniorSkip ? 125 : i % 6 === 0 ? 94 : 110;
      const dailyCapacityMin = isSeniorSkip ? 480 + (i % 3) * 60 : 240 + (i % 3) * 60;
      weavers.push({
        userId,
        openid,
        phone,
        weaverNo,
        realName,
        province,
        city,
        regionCode,
        group,
        creditScore,
        dailyCapacityMin,
        stickers: [],
      });
    }

    await runBounded(weavers, 10, async (w, idx) => {
      const i = idx + 1;
      const stockBySku =
        i <= 6
          ? { "SKU-SIM-01": 2, "SKU-SIM-02": 1 }
          : undefined;
      await api.admin("admin.upsertWeaverProfile", {
        userId: w.userId,
        phone: w.phone,
        realName: w.realName,
        nickname: `${w.realName}手作`,
        weaverNo: w.weaverNo,
        regionCode: w.regionCode,
        pool: w.group === "remote" ? "mp" : "live",
        ...(w.group === "remote"
          ? { shippingMode: "self_dropoff" }
          : {
              doudianShopId: "D1",
              doudianAddrSyncState: "synced",
              shippingMode: "auto_pickup",
            }),
        acceptingOrders: true,
        dailyCapacityMin: w.dailyCapacityMin,
        creditScore: w.creditScore,
        bankName: w.group === "jzh" ? "招商银行杭州分行" : "中国工商银行营业部",
        bankCardNo: `6222021202003000${String(i).padStart(3, "0")}`,
        sendAddress: {
          province: w.province,
          city: w.city,
          district:
            w.group === "jzh"
              ? JZH_CITIES[(i - 1) % JZH_CITIES.length]![2]
              : w.group === "national"
                ? NATIONAL_CITIES[(i - 71) % NATIONAL_CITIES.length]![2]
                : REMOTE_CITIES[(i - 141) % REMOTE_CITIES.length]![2],
          detail: `手作工坊 ${i} 号`,
        },
        ...(stockBySku ? { stockBySku } : {}),
      });
    });

    // Certify ONLY 2 weavers for tight style SKU-SIM-20 and verify liveSafeStockPlan clamps it!
    await api.admin("admin.toggleStyleEnrollment", { weaverId: weavers[0]!.userId, skuCode: "SKU-SIM-20", certified: true });
    await api.admin("admin.toggleStyleEnrollment", { weaverId: weavers[1]!.userId, skuCode: "SKU-SIM-20", certified: true });

    // Create ready-stock product on SKU-SIM-01 for zero-overselling concurrency check
    await api.admin("admin.upsertProduct", {
      _id: "prod_sim_01_ready",
      skuCode: "SKU-SIM-01",
      saleType: "ready_stock",
      title: "现货·天真手作挂件 01",
      priceFen: 4800,
      buyerShipFeeFen: 0,
      isOnSale: true,
      sortOrder: 99,
      coverFileIds: [],
      detailFileIds: [],
    });

    // Verify tight-yarn / enrollment clamping on SKU-SIM-20 vs unrestricted SKU-SIM-01
    const baselineStockPlan = await api.admin<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: { brakeLevel: string } }>>(
      "admin.liveSafeStockPlan",
      { horizonDays: 5, doudianShopId: "D1" },
    );
    assert.equal(baselineStockPlan["SKU-SIM-01"]?.taxBrake.brakeLevel, "normal");
    assert.ok(
      (baselineStockPlan["SKU-SIM-20"]?.craftCapacity ?? 9999) < (baselineStockPlan["SKU-SIM-01"]?.craftCapacity ?? 0) / 5,
      `Expected tight SKU-SIM-20 craftCapacity (${baselineStockPlan["SKU-SIM-20"]?.craftCapacity}) to be strictly clamped far below SKU-SIM-01 (${baselineStockPlan["SKU-SIM-01"]?.craftCapacity})`,
    );

    // Verify remote-province applicant exclusion in recruit funnel (新疆 -> reserve pool)
    await api.weaver("oid_remote_cand_01", "auth.login", { phone: "13999000101", nickname: "新疆申请人" });
    const remoteFunnelRes = await api.weaver<{ passedQuizAndRegion: boolean; silentPool?: string }>(
      "oid_remote_cand_01",
      "weaver.funnelStep1",
      {
        province: "新疆维吾尔自治区",
        city: "乌鲁木齐市",
        ageConfirmed: true,
        quizCorrectCount: 8,
        portfolioPhotoFileIds: ["cloud://local/p1.jpg", "cloud://local/p2.jpg", "cloud://local/p3.jpg"],
      },
    );
    assert.equal(remoteFunnelRes.silentPool, "reserve", "Remote Xinjiang applicant MUST be routed to reserve pool");

    // Link openids & generate bag stickers for the first 35 JZH + 15 National weavers that actively fulfill orders via HTTP
    const activeFulfillWeavers = [...weavers.slice(0, 35), ...weavers.slice(70, 85)];
    const weaverById = new Map(weavers.map((w) => [w.userId, w]));
    await runBounded(activeFulfillWeavers, 10, async (w) => {
      await api.weaver(w.openid, "auth.login", { phone: w.phone, nickname: w.realName });
      const stk = await api.admin<{ codes: string[] }>("admin.generateBagStickers", {
        weaverId: w.userId,
        qty: 12,
      });
      w.stickers.push(...stk.codes);
    });

    // Keep 10 of the active JZH weavers on rest during steady-state Phase 1 so they come online fresh
    // to absorb the Day 13 post-livestream surge wave (also exercises weaver.setAcceptingOrders!).
    const surgeReliefWeavers = activeFulfillWeavers.slice(25, 35);
    await runBounded(surgeReliefWeavers, 5, async (w) => {
      await api.weaver(w.openid, "weaver.setAcceptingOrders", { acceptingOrders: false }, dayAt(1, 9, 30));
    });

    // Seed blind QC reviewer
    await api.admin("admin.upsertReviewer", {
      username: "rev_sim_planb",
      displayName: "压测审照员",
      password: "SimRevPassword123!",
    });
    let reviewerToken = "";
    let reviewerTokenExp = 0;
    const ensureReviewerToken = async (nowMs: number): Promise<string> => {
      if (reviewerToken && nowMs < reviewerTokenExp - HOUR_MS) return reviewerToken;
      const revLogin = await api.weaver<{ token: string; expiresAt?: number }>(
        "oid_reviewer_sim",
        "reviewer.login",
        { username: "rev_sim_planb", password: "SimRevPassword123!" },
        nowMs,
      );
      reviewerToken = revLogin.token;
      reviewerTokenExp = revLogin.expiresAt ?? nowMs + 12 * HOUR_MS;
      return reviewerToken;
    };
    await ensureReviewerToken(dayAt(1, 9, 0));

    // ------------------------------------------------------------------------
    // 3. Phase 1 · Days 1–10 Steady-State (page_json mode, 1,600 orders)
    // ------------------------------------------------------------------------
    const phase1DailyCounts = [110, 125, 140, 150, 160, 175, 180, 185, 185, 190]; // exact 1,600
    assert.equal(phase1DailyCounts.reduce((a, b) => a + b, 0), 1600);

    const allOrders: OrderRecord[] = [];
    const fulfilledTrackers: FulfilledPkgTracker[] = [];
    const earlyMakeChoicePkgIds: Array<{ packageId: string; externalOrderId: string; weaverId: string }> = [];
    const standardMakingRefundExtIds: string[] = [];
    const stage6RejectTargetExtIds: string[] = [];

    let coolingBlockedVerified = false;
    let readyStockRaceResult = { succeeded: 0, rejected: 0 };
    let taxThrottleVerifiedDay10 = false;
    let taxAlertTriggeredDay10 = false;
    let trackingSeq = 100001;
    let qcPassedCount = 0;
    let skipSealCount = 0;

    const nextTrackingNo = (): string => `ZT7890${String(trackingSeq++).padStart(8, "0")}`;

    for (let day = 1; day <= 10; day++) {
      const morningMs = dayAt(day, 10, 0);
      await api.ensureAdminSession(morningMs);
      const count = phase1DailyCounts[day - 1]!;
      const orderRows = [];

      for (let s = 1; s <= count; s++) {
        // Use regular styles 1..17 so Days 1-9 stay < ¥80,000 and Day 10 crosses ¥80,000 (< ¥95,000)
        // Average paidFen ~5,300 -> 1,410 orders on D1-9 = ~¥74,730 (< ¥80k); 1,600 orders on D10 = ~¥84,800 (>= ¥80k, < ¥95k)!
        const style = styles[(s + day * 3) % 17]!;
        const paidFen = 5100 + ((s + day) % 5) * 100; // 5100..5500, avg 5300 Fen
        const [province, city] = BUYER_PROVINCES_MIX[(s + day) % BUYER_PROVINCES_MIX.length]!;
        const extId = makeOrderId(day, s, 1);
        // Unique maskedPhone suffix per order except every 15th order shares previous buyer to test mergeKey
        const buyerGroup = s % 15 === 0 && s > 1 ? s - 1 : s;
        orderRows.push({
          externalOrderId: extId,
          skuCode: style.skuCode,
          qty: 1,
          paidFen,
          province,
          city,
          maskedName: `买*${day}_${buyerGroup}`,
          maskedPhone: `137****${String(1000 + ((day * 300 + buyerGroup) % 8999))}`,
          promisedShipDeadlineAt: morningMs + 5 * DAY_MS,
        });
        allOrders.push({ externalOrderId: extId, skuCode: style.skuCode, qty: 1, paidFen, province, city, day });
      }

      const commitRes = await api.admin<{ createdPackages: number; mergedOrders: number }>(
        "admin.commitDouyinCsv",
        { orderRows, confirmZeroRefundsToday: true, doudianShopId: "D1" },
        morningMs,
      );
      assert.ok(commitRes.createdPackages > 0, `Day ${day}: expected created packages > 0`);

      // Day 1: Verify cooling-period bound (120 min presaleCoolMin) prevents premature dispatch at +10 min
      if (day === 1) {
        const earlyTick = await api.admin<{ promotedConfirming: number; dispatchedCount: number }>(
          "cron.dispatchTick",
          { maxWaitingPerTick: 500 },
          dayAt(1, 10, 10),
        );
        assert.equal(earlyTick.promotedConfirming, 0, "Cooling orders must NOT be promoted before 120-min cool period");
        coolingBlockedVerified = true;
      }

      // Afternoon after 120-min cooling expires (13:00 CST): run dispatch tick
      const dispatchMs = dayAt(day, 13, 0);
      await api.admin("cron.dispatchTick", { maxWaitingPerTick: 500 }, dispatchMs);

      // Drive a cohort of offered packages on Days 1–8 through full weaver accept -> QC/seal -> logistics
      if (day <= 8) {
        const snap = readDbJson(dbFilePath);
        const activeOpenidSet = new Set(activeFulfillWeavers.map((w) => w.userId));
        const acceptMs = dayAt(day, 13, 20);
        const livePendingOfferPkgIds = new Set(
          snap.collections.dispatchOffers
            .filter((o) => o.status === "pending" && o.expireAt > acceptMs)
            .map((o) => o.packageId),
        );
        const myOffered = snap.collections.orderPackages
          .filter(
            (p) =>
              !seedPackageIds.has(p._id) &&
              p.status === "offered" &&
              livePendingOfferPkgIds.has(p._id) &&
              p.assignedWeaverId &&
              activeOpenidSet.has(p.assignedWeaverId),
          )
          .slice(0, 11);

        const sealedThisDay: Array<{ pkgId: string; extIds: string[]; weaverId: string }> = [];
        for (const pkg of myOffered) {
          const w = weaverById.get(pkg.assignedWeaverId!)!;
          if (w.stickers.length === 0) continue;

          // Accept offer
          const accRes = await api.weaver<{ status: string }>(
            w.openid,
            "weaver.respondOffer",
            { packageId: pkg._id, decision: "accept" },
            acceptMs,
          );
          if (accRes.status === "awaiting_seal") {
            // Ready-stock reuse skips directly to awaiting_seal
            const sticker = w.stickers.pop()!;
            await api.weaver(
              w.openid,
              "weaver.sealAndSubmit",
              {
                packageId: pkg._id,
                bagStickerCode: sticker,
                sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg`,
              },
              dayAt(day, 14, 0),
            );
            sealedThisDay.push({ pkgId: pkg._id, extIds: pkg.externalOrderIds, weaverId: w.userId });
            skipSealCount++;
            continue;
          }

          // Hold 4 packages in making (>30m) on Day 8 for Stage 2 standard making cancel
          if (day === 8 && standardMakingRefundExtIds.length < 4 && pkg.externalOrderIds[0]) {
            standardMakingRefundExtIds.push(pkg.externalOrderIds[0]!);
            continue;
          }

          // Finish work: skip-review weavers seal in 1 step; standard-QC weavers go through blind reviewer
          const finishMs = dayAt(day, 15, 0);
          const sticker = w.stickers.pop()!;
          if (pkg.reviewMode === "skip") {
            const subRes = await api.weaver<{ nextStatus: string }>(
              w.openid,
              "weaver.submitFinishedWork",
              {
                packageId: pkg._id,
                photoSlots: {
                  frontOnScaleCard: `cloud://local/front_${pkg._id}.jpg`,
                  sidePlumpness: `cloud://local/side_${pkg._id}.jpg`,
                },
                imageHashes: [`phash_f_${pkg._id}`, `phash_s_${pkg._id}`],
                bagStickerCode: sticker,
                sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg`,
              },
              finishMs,
            );
            assert.equal(subRes.nextStatus, "ready_to_ship");
            skipSealCount++;
          } else {
            const subRes = await api.weaver<{ nextStatus: string; reviewId?: string }>(
              w.openid,
              "weaver.submitFinishedWork",
              {
                packageId: pkg._id,
                photoSlots: {
                  frontOnScaleCard: `cloud://local/front_${pkg._id}.jpg`,
                  sidePlumpness: `cloud://local/side_${pkg._id}.jpg`,
                },
                imageHashes: [`phash_f_${pkg._id}`, `phash_s_${pkg._id}`],
              },
              finishMs,
            );
            assert.equal(subRes.nextStatus, "photo_review");
            assert.ok(subRes.reviewId);
            const revTok = await ensureReviewerToken(dayAt(day, 15, 30));
            await api.reviewer(
              "oid_reviewer_sim",
              revTok,
              "reviewer.decide",
              { reviewId: subRes.reviewId, verdict: "pass", dwellMs: 2600 },
              dayAt(day, 15, 30),
            );
            const sealRes = await api.weaver<{ status: string }>(
              w.openid,
              "weaver.sealAndSubmit",
              {
                packageId: pkg._id,
                bagStickerCode: sticker,
                sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg`,
              },
              dayAt(day, 16, 0),
            );
            assert.equal(sealRes.status, "ready_to_ship");
            qcPassedCount++;
          }
          sealedThisDay.push({ pkgId: pkg._id, extIds: pkg.externalOrderIds, weaverId: w.userId });
        }

        // Book waybills & schedule pickup / transit via admin.importDouyinLogistics + base shipping bills
        if (sealedThisDay.length > 0) {
          const bookRows = [];
          const pickupRows = [];
          const billRows = [];

          for (const item of sealedThisDay) {
            const trackingNo = nextTrackingNo();
            const extId = item.extIds[0]!;
            let stageTag: FulfilledPkgTracker["stageTag"] = "normal_settle";

            const curStage3 = fulfilledTrackers.filter((t) => t.stageTag === "stage3_cancel_pickup").length;
            const curStage4 = fulfilledTrackers.filter((t) => t.stageTag === "stage4_in_transit").length;
            const curStage5 = fulfilledTrackers.filter((t) => t.stageTag === "stage5_signed_return").length;
            const curStage6 = fulfilledTrackers.filter((t) => t.stageTag === "stage6_rejected_refund").length;

            if (day >= 5 && curStage3 < 8) stageTag = "stage3_cancel_pickup";
            else if (day >= 5 && curStage4 < 6) stageTag = "stage4_in_transit";
            else if (day >= 5 && curStage5 < 6) stageTag = "stage5_signed_return";
            else if (day >= 5 && curStage6 < 3) stageTag = "stage6_rejected_refund";

            bookRows.push({ externalOrderId: extId, trackingNo, carrierCode: "zhongtong" });
            billRows.push({ trackingNo, totalCostFen: 350, billKey: `BILL_BASE_${trackingNo}` });

            const pickedUpAtMs = dayAt(day, 18, 0);
            if (stageTag !== "stage3_cancel_pickup") {
              pickupRows.push({ externalOrderId: extId, trackingNo, carrierCode: "zhongtong", pickedUpAtMs });
            }

            // Realistic 4–12 day delayed parcel sign-off schedule
            const signDelayDays = stageTag === "stage5_signed_return" ? 4 : 4 + Math.floor(rng() * 9); // 4..12 days
            fulfilledTrackers.push({
              packageId: item.pkgId,
              externalOrderIds: item.extIds,
              weaverId: item.weaverId,
              trackingNo,
              shipDay: day,
              pickedUpAtMs,
              targetSignDay: day + signDelayDays,
              stageTag,
            });
          }

          await api.admin("admin.importDouyinLogistics", { rows: bookRows }, dayAt(day, 16, 30));
          if (pickupRows.length > 0) {
            await api.admin("admin.importDouyinLogistics", { rows: pickupRows }, dayAt(day, 18, 30));
          }
          await api.admin("admin.reconcileDouyinShippingBills", { bills: billRows }, dayAt(day, 19, 0));
        }
      }

      // Process any realistic 4–12 day delayed sign-offs maturing on `day`
      const dueSignToday = fulfilledTrackers.filter(
        (t) =>
          (t.stageTag === "normal_settle" || t.stageTag === "stage5_signed_return") &&
          !t.signedAtMs &&
          t.targetSignDay === day,
      );
      if (dueSignToday.length > 0) {
        const signMs = dayAt(day, 14, 0);
        await api.admin(
          "admin.importDouyinLogistics",
          {
            rows: dueSignToday.map((t) => ({
              externalOrderId: t.externalOrderIds[0]!,
              trackingNo: t.trackingNo,
              carrierCode: "zhongtong",
              pickedUpAtMs: t.pickedUpAtMs,
              signedAtMs: signMs,
            })),
          },
          dayAt(day, 15, 0),
        );
        for (const t of dueSignToday) t.signedAtMs = signMs;
      }

      // Day 5: Verify ready-stock ZERO OVERSELLING under 10x concurrent buyer.createOrder race!
      if (day === 5) {
        const dbBeforeRace = readDbJson(dbFilePath);
        const totalAvailBefore = dbBeforeRace.collections.weaverStock
          .filter((s) => s.skuCode === "SKU-SIM-01")
          .reduce((sum, s) => sum + s.availableQty, 0);
        const raceBuyers = totalAvailBefore + 6;
        const buyerSetup = await runBounded(Array.from({ length: raceBuyers }, (_, k) => k + 1), 8, async (b) => {
          const oid = `oid_sim_buyer_${b}`;
          const phone = `139${String(40000000 + b)}`;
          await api.buyer(oid, "auth.login", { phone, nickname: `压测买家${b}` }, dayAt(5, 11, 0));
          const addr = await api.buyer<{ _id: string }>(
            oid,
            "buyer.saveAddress",
            {
              contactName: `陈买${b}`,
              contactPhone: phone,
              province: "上海市",
              city: "上海市",
              district: "徐汇区",
              detail: `压测路 ${b} 号`,
              isDefault: true,
            },
            dayAt(5, 11, 5),
          );
          return { oid, addrId: addr._id };
        });

        const raceOutcomes = await Promise.all(
          buyerSetup.map(({ oid, addrId }) =>
            api.buyerRaw(
              oid,
              "buyer.createOrder",
              { productId: "prod_sim_01_ready", receiverAddrId: addrId, qty: 1 },
              dayAt(5, 11, 10),
            ),
          ),
        );
        const okCnt = raceOutcomes.filter((r) => r.ok).length;
        const failCnt = raceOutcomes.filter((r) => !r.ok).length;
        assert.equal(okCnt, totalAvailBefore, `Ready-stock race MUST sell exact available (${totalAvailBefore}), got ${okCnt}`);
        assert.equal(failCnt, 6, `Ready-stock race MUST reject exact 6 excess buyers, got ${failCnt}`);
        readyStockRaceResult = { succeeded: okCnt, rejected: failCnt };
      }

      // Day 9: Confirm tax brake is still "normal" (< ¥80,000)
      if (day === 9) {
        const planD9 = await api.admin<Record<string, { taxBrake: { brakeLevel: string } }>>(
          "admin.liveSafeStockPlan",
          { horizonDays: 5, doudianShopId: "D1" },
          dayAt(9, 17, 0),
        );
        assert.equal(planD9["SKU-SIM-01"]?.taxBrake.brakeLevel, "normal", "Day 9 sales (<¥80k) must stay in normal brakeLevel");
      }

      // Day 10: Confirm monthly sales crossed ¥80,000 (< ¥95,000) -> throttle + daily tax alert!
      if (day === 10) {
        const planD10 = await api.admin<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: { brakeLevel: string; adjustedSafeQty: number } }>>(
          "admin.liveSafeStockPlan",
          { horizonDays: 5, doudianShopId: "D1" },
          dayAt(10, 17, 0),
        );
        assert.equal(
          planD10["SKU-SIM-01"]?.taxBrake.brakeLevel,
          "throttle",
          `Day 10 sales should trigger ¥80k throttle brake, got ${JSON.stringify(planD10["SKU-SIM-01"]?.taxBrake)}`,
        );
        const dailyAlert = await api.admin<{ currentMonthSalesFen: number; taxAlertTriggered: boolean }>(
          "cron.dailyDueAndStockAlert",
          {},
          dayAt(10, 18, 0),
        );
        assert.ok(dailyAlert.currentMonthSalesFen >= 8_000_000 && dailyAlert.currentMonthSalesFen < 9_500_000);
        assert.equal(dailyAlert.taxAlertTriggered, true, "cron.dailyDueAndStockAlert MUST trigger ¥80k tax alert");
        taxThrottleVerifiedDay10 = true;
        taxAlertTriggeredDay10 = dailyAlert.taxAlertTriggered;
      }

      // Run daily settle & reconcile on Days 6, 8, 10
      if (day >= 6 && day % 2 === 0) {
        const rec = await api.admin<{ mismatches: string[] }>("cron.dailySettleAndReconcile", {}, dayAt(day, 20, 0));
        assert.equal(rec.mismatches.length, 0, `Day ${day} daily settle reconcile mismatches: ${rec.mismatches.join(",")}`);
      }
    }

    // Verify JZH dispatch priority & 0 remote Douyin dispatches & capacity bounds after Phase 1
    const dbAfterPhase1 = readDbJson(dbFilePath);
    const remoteWeaverIds = new Set(weavers.filter((w) => w.group === "remote").map((w) => w.userId));
    const jzhWeaverIds = new Set(weavers.filter((w) => w.group === "jzh").map((w) => w.userId));
    const simOffersPhase1 = dbAfterPhase1.collections.dispatchOffers.filter((o) => !seedPackageIds.has(o.packageId));
    const remoteOffersCount = simOffersPhase1.filter((o) => remoteWeaverIds.has(o.weaverId)).length;
    assert.equal(remoteOffersCount, 0, `Remote weavers MUST receive 0 Douyin live dispatches, got ${remoteOffersCount}`);

    const pkgByIdP1 = new Map(dbAfterPhase1.collections.orderPackages.map((p) => [p._id, p]));
    let jzhOrderOfferTotal = 0;
    let jzhOrderToJzhWeaver = 0;
    for (const off of simOffersPhase1) {
      const p = pkgByIdP1.get(off.packageId);
      if (!p) continue;
      if (inferRegionFromProvince(p.buyerProvince) === "jzh") {
        jzhOrderOfferTotal++;
        if (jzhWeaverIds.has(off.weaverId) || off.weaverId === "usr_w_live_01") jzhOrderToJzhWeaver++;
      }
    }
    assert.ok(jzhOrderOfferTotal > 0, "Expected JZH buyer dispatch offers in Phase 1");
    assert.ok(
      jzhOrderToJzhWeaver / jzhOrderOfferTotal >= 0.9,
      `Expected >=90% JZH buyer orders matched to JZH weavers, got ${jzhOrderToJzhWeaver}/${jzhOrderOfferTotal}`,
    );

    // Capacity bound check across all active weavers
    const activeBacklogByWeaver = new Map<string, number>();
    for (const p of dbAfterPhase1.collections.orderPackages) {
      if (!p.assignedWeaverId) continue;
      if (p.status === "offered" || p.status === "making" || p.status === "photo_review") {
        activeBacklogByWeaver.set(p.assignedWeaverId, (activeBacklogByWeaver.get(p.assignedWeaverId) ?? 0) + p.totalMin);
      }
    }
    for (const w of weavers) {
      const backlog = activeBacklogByWeaver.get(w.userId) ?? 0;
      const maxHorizonMin = Math.floor(5 * w.dailyCapacityMin * 1.0 * 0.7);
      assert.ok(
        backlog <= maxHorizonMin + 200, // allow small rounding/ready-stock slack
        `Weaver ${w.userId} exceeded capacity bound: backlog=${backlog} > max=${maxHorizonMin}`,
      );
    }

    // ------------------------------------------------------------------------
    // 4. Phase 2 · Days 11–12 Livestream Surge (3,200/day = 6,400 orders!)
    // ------------------------------------------------------------------------
    const day11NowMs = dayAt(11, 10, 0);
    await api.ensureAdminSession(day11NowMs);

    // 4a. Verify evaluatePageCaptureOverflow (>2,500 threshold -> scheduled_csv)
    const overflowVerdict = evaluatePageCaptureOverflow({
      endpoint: "orders",
      totalReported: 3200,
      capturedCount: 2500,
      pageSizeObserved: 100,
      maxPages: 25,
      truncated: true,
      stopReason: "max_pages_reached",
      softOverflowThreshold: 2500,
    });
    assert.equal(overflowVerdict.overflow, true);
    assert.equal(overflowVerdict.recommendedMode, "scheduled_csv");

    // Helper to build a realistic 3,200-row livestream surge Jump 1 .xlsx (multi-SKU parents, same-buyer merges, high-value SKUs)
    const surgeOrderIds: string[] = [];
    const buildSurgeDayOrdersXlsx = (day: number): { buffer: Buffer; extIds: string[] } => {
      const header = ["主订单编号", "子订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号", "承诺发货时间"];
      const rows: Array<Array<string | number>> = [header];
      const extIds: string[] = [];
      const deadlineStr = formatCstDateTime(dayAt(day, 10, 0) + 5 * DAY_MS);
      let produced = 0;
      let groupSeq = 1;

      while (produced < 3200) {
        const isMultiSku = groupSeq % 5 === 0 && produced + 3 <= 3200; // 20% multi-SKU parent orders (2–4 children)
        const childCount = isMultiSku ? Math.min(3200 - produced, 2 + (groupSeq % 3)) : 1;
        const parentId = makeParentOrderId(day, groupSeq);
        const [province, city] = BUYER_PROVINCES_MIX[(groupSeq + day) % BUYER_PROVINCES_MIX.length]!;
        // Every 12th single order shares same buyer phone suffix to exercise mergeKey consolidation
        const buyerSlot = !isMultiSku && groupSeq % 12 === 0 && groupSeq > 1 ? groupSeq - 1 : groupSeq;
        const maskedName = `播*${day}_${buyerSlot}`;
        const maskedPhone = `136****${String(1000 + ((day * 500 + buyerSlot) % 8999))}`;

        for (let c = 1; c <= childCount; c++) {
          produced++;
          // Mix normal styles + high-value styles (SKU-SIM-18/19 every 25th order)
          const style = produced % 25 === 0 ? styles[17 + (produced % 2)]! : styles[(produced + c + day) % 19]!;
          const extId = makeOrderId(day, produced, c);
          const paidYuan = (style.retailPriceFen / 100).toFixed(2);
          rows.push([
            isMultiSku ? parentId : extId,
            extId,
            style.skuCode,
            1,
            paidYuan,
            province,
            city,
            maskedName,
            maskedPhone,
            deadlineStr,
          ]);
          extIds.push(extId);
          surgeOrderIds.push(extId);
          allOrders.push({
            externalOrderId: extId,
            ...(isMultiSku ? { parentExternalOrderId: parentId } : {}),
            skuCode: style.skuCode,
            qty: 1,
            paidFen: style.retailPriceFen,
            province,
            city,
            day,
          });
        }
        groupSeq++;
      }

      const buf = buildSimpleXlsxBuffer(`抖店订单Day${day}`, rows);
      verifyDeflateXlsx(buf, `day${day}-orders.xlsx`);
      return { buffer: buf, extIds };
    };

    const buildRefundsXlsx = (
      sheetName: string,
      entries: ReadonlyArray<{ extId: string; statusText: string; returnTrackingNo?: string; reason?: string }>,
    ): Buffer => {
      const rows: Array<Array<string | number>> = [
        ["售后单号", "主订单编号", "子订单编号", "售后状态", "退货物流单号", "售后原因"],
      ];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i]!;
        rows.push([
          `AS${Date.now()}${String(i + 1).padStart(5, "0")}7`,
          e.extId,
          e.extId,
          e.statusText,
          e.returnTrackingNo ?? "",
          e.reason ?? "买家多拍/不想要",
        ]);
      }
      const buf = buildSimpleXlsxBuffer(sheetName, rows);
      verifyDeflateXlsx(buf, sheetName);
      return buf;
    };

    // Instrument HTTP cloud client for WorkstationAutopilotEngine & hot-folder to enforce <=250 chunking!
    let maxOrderChunkSeen = 0;
    let maxRefundChunkSeen = 0;
    let commitChunksCount = 0;
    const hotFolderCloudClient: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        if (action === "admin.commitDouyinCsv") {
          commitChunksCount++;
          const oLen = Array.isArray(payload.orderRows) ? payload.orderRows.length : 0;
          const rLen = Array.isArray(payload.refundRows) ? payload.refundRows.length : 0;
          assert.ok(oLen <= 250, `Hot-folder orderRows chunk exceeded 250: ${oLen}`);
          assert.ok(rLen <= 250, `Hot-folder refundRows chunk exceeded 250: ${rLen}`);
          if (oLen > maxOrderChunkSeen) maxOrderChunkSeen = oLen;
          if (rLen > maxRefundChunkSeen) maxRefundChunkSeen = rLen;
        }
        return api.admin<T>(action, payload);
      },
    };

    // 4b. Day 11 Fail-Closed Jump 1+2 pairing test (orders ONLY without refunds MUST defer!)
    const day11Orders = buildSurgeDayOrdersXlsx(11);
    const day11OrdersFile = path.join(tmpHotFolder, "day11-orders-surge.xlsx");
    fs.writeFileSync(day11OrdersFile, day11Orders.buffer);

    const failClosedScan = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpHotFolder,
      cloud: hotFolderCloudClient,
      doudianShopId: "D1",
      nowFn: () => day11NowMs,
    });
    assert.equal(failClosedScan.deferredUnpairedOrders.length, 1, "Unpaired Jump 1 orders MUST be deferred (Fail-Closed)");
    assert.equal(failClosedScan.committedOrders, 0, "Fail-Closed scan must commit 0 orders");
    assert.equal(failClosedScan.ingestedFiles.length, 0);

    // 4c. Real WorkstationAutopilotEngine in syncMode="auto": overflow -> auto-switch to scheduled_csv!
    let capturedSyncTargets: StockSyncTarget[] = [];
    const stubAdapter: SalesChannelAdapter = {
      driverKind: "ego_cdp",
      setActiveDriver() {},
      async pullOrdersAndAftersales(): Promise<OrdersPullResult> {
        return {
          driver: "ego_cdp",
          ordersCount: 2500,
          aftersalesCount: 0,
          skippedClosedAftersales: 0,
          highRiskMakingRefunds: [],
          overflowWarning: overflowVerdict,
          captureMetrics: {
            orderPagesCaptured: 25,
            orderCaptureMethod: "passive_cdp",
            aftersalePagesCaptured: 1,
            aftersaleCaptureMethod: "passive_cdp",
            durationMs: 1200,
          },
        };
      },
      async syncProductSafeStocks(targets: readonly StockSyncTarget[]) {
        capturedSyncTargets = [...targets];
        return { driver: "ego_cdp", updated: targets.length, skippedAligned: 0, readbackMismatches: [] };
      },
      async createProductFromTemplate() {
        throw new Error("not used in Plan B");
      },
      async executeDispatchWave() {
        throw new Error("not used in Plan B");
      },
      async reconcileParcelsAndBills() {
        throw new Error("not used in Plan B");
      },
      async prepareWeaverAddressSync() {
        throw new Error("not used in Plan B");
      },
    } as unknown as SalesChannelAdapter;

    const stubEgoDriver = {
      setShouldAbort() {},
      async triggerExportReport() {
        return { ok: true, reportKind: "orders", status: "queued" };
      },
      async cancelScheduledPickup() {
        return { outcome: "cancelled", detail: "sim" };
      },
    } as unknown as DoudianEgoCdpDriver;

    const engine = new WorkstationAutopilotEngine({
      adapter: stubAdapter,
      egoDriver: stubEgoDriver,
      cloud: hotFolderCloudClient,
      initialConfig: {
        channelDriver: "ego_cdp",
        syncMode: "auto",
        doudianShopId: "D1",
        csvHotFolderDir: tmpHotFolder,
        enableAutoStockCruise: false,
      },
      nowFn: () => api.currentNowMs,
      usesBrowserForDispatch: false,
    });

    // Cruise #1: in syncMode="auto", receives overflowWarning (>2500)
    const cruise1 = await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(cruise1.orders.captureMetrics?.orderCaptureMethod, "passive_cdp");
    assert.equal(cruise1.orders.overflowWarning?.overflow, true);

    // Drop paired Jump 2 refund .xlsx (20 instant-cancelled Day 11 orders) into hot folder
    const day11InstantRefundIds = day11Orders.extIds.slice(0, 20);
    const day11RefundsBuf = buildRefundsXlsx(
      "抖店售后Day11",
      day11InstantRefundIds.map((extId) => ({ extId, statusText: "退款成功", reason: "直播间拍错秒退" })),
    );
    const day11RefundsFile = path.join(tmpHotFolder, "day11-refunds-surge.xlsx");
    fs.writeFileSync(day11RefundsFile, day11RefundsBuf);

    // Cruise #2: STILL syncMode="auto" -> engine MUST automatically switch to scheduled_csv & ingest both files!
    const cruise2 = await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.equal(
      cruise2.orders.captureMetrics?.orderCaptureMethod,
      "scheduled_csv",
      "WorkstationAutopilotEngine syncMode='auto' MUST auto-switch to scheduled_csv after overflow",
    );
    const day11Scan = engine.getSnapshot().lastHotFolderScan!;
    assert.equal(day11Scan.errors.length, 0, `Day 11 hot-folder errors: ${day11Scan.errors.join("; ")}`);
    assert.equal(day11Scan.committedOrders, 3200, "Day 11 MUST commit exact 3,200 surge orders");
    assert.equal(day11Scan.committedRefunds, 20, "Day 11 MUST commit exact 20 paired refunds");

    // 4d. SHA-256 Idempotent Re-Scan Check (re-drop identical Day 11 files -> 0 duplicate commits!)
    fs.writeFileSync(day11OrdersFile, day11Orders.buffer);
    fs.writeFileSync(day11RefundsFile, day11RefundsBuf);
    const rescanRes = await engine.scanCsvHotFolder();
    assert.equal(rescanRes.skippedDuplicateFiles, 2, "SHA-256 re-scan MUST skip both duplicate .xlsx files");
    assert.equal(rescanRes.committedOrders, 0, "SHA-256 re-scan MUST commit 0 duplicate orders");
    assert.equal(rescanRes.ingestedFiles.length, 0);
    // Clean up duplicate copies left in hot folder root
    fs.unlinkSync(day11OrdersFile);
    fs.unlinkSync(day11RefundsFile);

    // 4e. Tax Brake Hard Stop (>= ¥95,000) & No Double-Braking Verification!
    const cloudPlanD11 = await api.admin<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: { brakeLevel: string; adjustedSafeQty: number; craftCapQty: number } }>>(
      "admin.liveSafeStockPlan",
      { horizonDays: 5, doudianShopId: "D1" },
      dayAt(11, 14, 0),
    );
    const sampleHardStop = cloudPlanD11["SKU-SIM-02"]!;
    assert.equal(sampleHardStop.taxBrake.brakeLevel, "hard_stop", "Day 11 surge sales (>¥95k) MUST trigger hard_stop tax brake");
    assert.equal(sampleHardStop.craftCapacity, 0, "Hard stop MUST clamp craftCapacity to 0");
    assert.equal(sampleHardStop.totalSafeQty, sampleHardStop.readyStock, "Hard stop MUST preserve readyStock while zeroing MTO");

    // Also run engine.runSafeStockCruise() to verify NO double-braking and tax_redline alert
    await engine.runSafeStockCruise();
    assert.ok(capturedSyncTargets.length >= 20, "runSafeStockCruise should emit stock sync targets for all styles");
    for (const t of capturedSyncTargets) {
      const cloudEntry = cloudPlanD11[t.skuCode];
      if (!cloudEntry) continue;
      assert.equal(
        t.targetStock,
        cloudEntry.totalSafeQty,
        `No double-braking invariant violated for ${t.skuCode}: got ${t.targetStock}, expected ${cloudEntry.totalSafeQty}`,
      );
    }
    // Verify mathematical non-double-braking directly at throttle mid-point too
    const throttleSingle = computeTaxBrakeSafeStock({
      baseSafeQty: 100,
      readyStockQty: 5,
      currentMonthSalesFen: 8_750_000, // 50% remaining in [80k, 95k]
      unitPriceFen: 5000,
      warnThresholdFen: 8_000_000,
      hardStopFen: 9_500_000,
    });
    assert.equal(throttleSingle.brakeLevel, "throttle");
    assert.equal(throttleSingle.craftCapQty, 47, "Single-pass throttle at 50% span must give floor(95 * 0.5) = 47, never ratio^2");
    assert.ok(
      engine.getSnapshot().exceptions.some((e) => e.kind === "tax_redline"),
      "WorkstationAutopilotEngine MUST raise tax_redline exception when tax brake triggers",
    );

    // 4f. Day 12 Surge Ingestion: ALL 4 Jumps via real DEFLATE .xlsx!
    const day12NowMs = dayAt(12, 10, 0);
    await api.ensureAdminSession(day12NowMs);
    const day12Orders = buildSurgeDayOrdersXlsx(12);
    const day12InstantRefundIds = day12Orders.extIds.slice(0, 20);
    const day12RefundsBuf = buildRefundsXlsx(
      "抖店售后Day12",
      day12InstantRefundIds.map((extId) => ({ extId, statusText: "退款成功", reason: "买家取消订单" })),
    );

    // Jump 3 (.xlsx) on Day 12: sign off Phase 1 parcels scheduled for Day 11–12!
    const day12SignTargets = fulfilledTrackers.filter(
      (t) =>
        (t.stageTag === "normal_settle" || t.stageTag === "stage5_signed_return") &&
        !t.signedAtMs &&
        t.targetSignDay <= 12,
    );
    const day12LogisticsRows: Array<Array<string | number>> = [
      ["子订单编号", "运单号", "物流商", "揽件时间", "签收时间", "当前异常类型"],
    ];
    for (const t of day12SignTargets) {
      const signMs = dayAt(12, 9, 0);
      t.signedAtMs = signMs;
      day12LogisticsRows.push([
        t.externalOrderIds[0]!,
        t.trackingNo,
        "中通快递",
        formatCstDateTime(t.pickedUpAtMs),
        formatCstDateTime(signMs),
        "",
      ]);
    }
    const day12LogisticsBuf = buildSimpleXlsxBuffer("抖店包裹中心Day12", day12LogisticsRows);
    verifyDeflateXlsx(day12LogisticsBuf, "day12-logistics.xlsx");

    // Jump 4 (.xlsx) on Day 12: weight-difference surcharge bills (+¥1.20 = +120 Fen) for 5 shipped/signed parcels
    const weightSurchargeTrackers = fulfilledTrackers.filter((t) => t.stageTag === "normal_settle").slice(0, 5);
    assert.equal(weightSurchargeTrackers.length, 5, "Expected at least 5 normal_settle trackers for weight surcharge test");
    const day12BillsRows: Array<Array<string | number>> = [
      ["运单号", "结算金额(元)", "账单编号", "费用项", "计费时间"],
    ];
    for (const t of weightSurchargeTrackers) {
      day12BillsRows.push([
        t.trackingNo,
        "1.20",
        `WT_SURCHARGE_${t.trackingNo}`,
        "超重补差价",
        formatCstDateTime(day12NowMs),
      ]);
    }
    const day12BillsBuf = buildSimpleXlsxBuffer("抖店运费账单Day12", day12BillsRows);
    verifyDeflateXlsx(day12BillsBuf, "day12-shipping-bills.xlsx");

    fs.writeFileSync(path.join(tmpHotFolder, "day12-orders-surge.xlsx"), day12Orders.buffer);
    fs.writeFileSync(path.join(tmpHotFolder, "day12-refunds-surge.xlsx"), day12RefundsBuf);
    fs.writeFileSync(path.join(tmpHotFolder, "day12-logistics.xlsx"), day12LogisticsBuf);
    fs.writeFileSync(path.join(tmpHotFolder, "day12-shipping-bills.xlsx"), day12BillsBuf);

    const day12Scan = await engine.scanCsvHotFolder();
    assert.equal(day12Scan.errors.length, 0, `Day 12 hot-folder errors: ${day12Scan.errors.join("; ")}`);
    assert.equal(day12Scan.committedOrders, 3200, "Day 12 MUST commit exact 3,200 surge orders");
    assert.equal(day12Scan.committedRefunds, 20);
    assert.equal(day12Scan.committedLogistics, day12SignTargets.length);
    assert.equal(day12Scan.committedBills, 5);

    // ------------------------------------------------------------------------
    // 5. Phase 3 · Days 13–20 18% Refund Storm (All 6 Stages) & Financial Close
    // ------------------------------------------------------------------------
    const day13NowMs = dayAt(13, 10, 0);
    await api.ensureAdminSession(day13NowMs);

    // Bring the 10 surge-relief weavers back online for Day 13 post-livestream fulfillment wave
    await runBounded(surgeReliefWeavers, 5, async (w) => {
      await api.weaver(w.openid, "weaver.setAcceptingOrders", { acceptingOrders: true }, dayAt(13, 10, 0));
    });

    // Dispatch a wave on Day 13 so we also have fresh `making` (<30 min) packages for Stage 2 early-make choice
    await api.admin("cron.dispatchTick", { maxWaitingPerTick: 250 }, dayAt(13, 10, 5));
    const dbD13 = readDbJson(dbFilePath);
    const activeSet = new Set(activeFulfillWeavers.map((w) => w.userId));
    const d13AcceptMs = dayAt(13, 10, 10);
    const d13LiveOfferPkgIds = new Set(
      dbD13.collections.dispatchOffers
        .filter((o) => o.status === "pending" && o.expireAt > d13AcceptMs)
        .map((o) => o.packageId),
    );
    const freshOfferedD13 = dbD13.collections.orderPackages
      .filter((p) => !seedPackageIds.has(p._id) && p.status === "offered" && d13LiveOfferPkgIds.has(p._id) && p.assignedWeaverId && activeSet.has(p.assignedWeaverId) && p.orderIds.length === 1 && !p.isReadyStockReuse)
      .slice(0, 6);
    assert.equal(freshOfferedD13.length, 6, `Expected 6 fresh offered single-order packages on Day 13 for Stage 2 early-make choice, got ${freshOfferedD13.length}`);
    for (const pkg of freshOfferedD13) {
      const w = weaverById.get(pkg.assignedWeaverId!)!;
      const res = await api.weaver<{ status: string }>(
        w.openid,
        "weaver.respondOffer",
        { packageId: pkg._id, decision: "accept" },
        d13AcceptMs,
      );
      assert.equal(res.status, "making");
      earlyMakeChoicePkgIds.push({ packageId: pkg._id, externalOrderId: pkg.externalOrderIds[0]!, weaverId: w.userId });
    }

    // Reserve 6 active Day 12 surge orders for Stage 6 (pending_review -> rejected/closed unfreeze)
    const stage6Candidates = day12Orders.extIds.slice(50, 56);
    stage6RejectTargetExtIds.push(...stage6Candidates);

    // ---- Stage 1: Bulk pre-dispatch instant cancel (~1,380 orders via Jump 2 .xlsx to reach ~18% total storm = ~1,440/8,000) ----
    const stage1RefundExtIds = [
      ...day11Orders.extIds.slice(20, 720), // 700 orders from Day 11
      ...day12Orders.extIds.slice(100, 780), // 680 orders from Day 12
    ]; // 1,380 pre-dispatch refunds (+ 40 Day 11/12 instant + ~30 stages 2-5 = ~1,450 = 18.1%!)

    const stage1Buf = buildRefundsXlsx(
      "退款风暴Stage1",
      stage1RefundExtIds.map((extId) => ({ extId, statusText: "退款成功", reason: "直播冲动消费退款" })),
    );
    fs.writeFileSync(path.join(tmpHotFolder, "day13-refund-storm-stage1.xlsx"), stage1Buf);
    const stage1Scan = await engine.scanCsvHotFolder();
    assert.equal(stage1Scan.errors.length, 0, `Stage 1 refund storm errors: ${stage1Scan.errors.join("; ")}`);
    assert.equal(stage1Scan.committedRefunds, stage1RefundExtIds.length);

    // ---- Stage 2: Assigned / making (early-make choice <30m + standard making >30m) ----
    const stage2EarlyRes = await api.admin<{ earlyRefundChoiceQueued: number }>(
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: earlyMakeChoicePkgIds.map((x) => ({
          externalOrderId: x.externalOrderId,
          refundStatus: "refunded",
          stage: "confirmed",
          reason: "接单30分钟内买家退单",
        })),
        enableEarlyMakeRefundChoice: true,
      },
      dayAt(13, 10, 20), // 10 min after accept -> within 30-min EARLY_MAKE_REFUND_WINDOW_MS
    );
    assert.equal(stage2EarlyRes.earlyRefundChoiceQueued, 6, "Expected all 6 fresh making packages to queue early refund choice");

    for (let idx = 0; idx < earlyMakeChoicePkgIds.length; idx++) {
      const item = earlyMakeChoicePkgIds[idx]!;
      const w = weaverById.get(item.weaverId)!;
      const choice = idx < 3 ? "release_new" : "keep_as_stock";
      const res = await api.weaver<{ status: string }>(
        w.openid,
        "weaver.resolveEarlyRefundChoice",
        { packageId: item.packageId, choice },
        dayAt(13, 10, 25),
      );
      assert.equal(res.status, choice === "release_new" ? "cancelled_full" : "cancelled_made");
    }

    const stage2StdRes = await api.admin<{ cancelledInMake: number }>(
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: standardMakingRefundExtIds.map((externalOrderId) => ({
          externalOrderId,
          refundStatus: "refunded",
          stage: "confirmed",
          reason: "制作中途买家强退",
        })),
      },
      dayAt(13, 11, 0),
    );
    assert.equal(stage2StdRes.cancelledInMake, standardMakingRefundExtIds.length);

    // ---- Stage 3: Packed / waybill booked but un-picked-up (cancel_pickup_pending -> resolved) ----
    const stage3Trackers = fulfilledTrackers.filter((t) => t.stageTag === "stage3_cancel_pickup");
    assert.equal(stage3Trackers.length, 8, `Expected 8 stage3 trackers, got ${stage3Trackers.length}`);

    const stage3Res = await api.admin<{ cancelPickupPendingPackageIds: string[] }>(
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: stage3Trackers.map((t) => ({
          externalOrderId: t.externalOrderIds[0]!,
          refundStatus: "refunded",
          stage: "confirmed",
          reason: "已预约快递未揽收前退单",
        })),
      },
      dayAt(13, 11, 30),
    );
    for (const t of stage3Trackers) {
      assert.ok(
        stage3Res.cancelPickupPendingPackageIds.includes(t.packageId),
        `Expected ${t.packageId} in cancelPickupPendingPackageIds`,
      );
    }

    // Resolve 6 as cancelled (shipment cancelled + stock), 2 as already_picked_up (escalated to Stage 4 in-transit)
    const stage3CancelledTrackers = stage3Trackers.slice(0, 6);
    const stage3EscalatedTrackers = stage3Trackers.slice(6, 8);
    for (const t of stage3CancelledTrackers) {
      const r = await api.admin<{ outcome: string; package: OrderPackageDoc }>(
        "admin.confirmDouyinPickupCancelled",
        { packageId: t.packageId, outcome: "cancelled", reason: "工作站已取消预约寄件单" },
        dayAt(13, 12, 0),
      );
      assert.equal(r.outcome, "cancelled");
      assert.equal(r.package.status, "cancelled_made");
    }
    for (const t of stage3EscalatedTrackers) {
      const r = await api.admin<{ outcome: string; package: OrderPackageDoc }>(
        "admin.confirmDouyinPickupCancelled",
        { packageId: t.packageId, outcome: "already_picked_up", reason: "快递员刚揽收升格在途拦截" },
        dayAt(13, 12, 5),
      );
      assert.equal(r.outcome, "already_picked_up");
      assert.equal(r.package.aftersaleState, "in_transit_intercept");
    }

    // ---- Stage 4: Already picked up in transit (shipped -> in_transit_intercept -> resolved) ----
    const stage4Trackers = fulfilledTrackers.filter((t) => t.stageTag === "stage4_in_transit");
    assert.equal(stage4Trackers.length, 6);
    const stage4Res = await api.admin<{ inTransitInterceptPackageIds: string[] }>(
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: stage4Trackers.map((t) => ({
          externalOrderId: t.externalOrderIds[0]!,
          refundStatus: "refunding",
          stage: "confirmed",
          reason: "在途申请拦截退货",
        })),
      },
      dayAt(13, 13, 0),
    );
    for (const t of stage4Trackers) {
      assert.ok(stage4Res.inTransitInterceptPackageIds.includes(t.packageId));
    }

    const allInTransitToResolve = [...stage4Trackers, ...stage3EscalatedTrackers]; // 8 total
    for (let idx = 0; idx < allInTransitToResolve.length; idx++) {
      const t = allInTransitToResolve[idx]!;
      const outcome = idx < 4 ? "return_to_weaver_stock" : "return_to_station";
      const r = await api.admin<{ outcome: string; packageStatus: string }>(
        "admin.resolveInTransitReturn",
        {
          packageId: t.packageId,
          outcome,
          ...(outcome === "return_to_weaver_stock" ? { interceptFeeFen: 200 } : {}),
          reason: outcome === "return_to_weaver_stock" ? "成功拦截退回织女余货" : "拦截改退平台退货站点",
        },
        dayAt(13, 14, 0),
      );
      assert.equal(r.outcome, outcome);
      assert.equal(r.packageStatus, outcome === "return_to_weaver_stock" ? "cancelled_made" : "returned");
    }

    // ---- Stage 5: Signed off & returned (return-station receive + resale) ----
    const stage5Trackers = fulfilledTrackers.filter((t) => t.stageTag === "stage5_signed_return");
    assert.equal(stage5Trackers.length, 6);
    // Ensure any not yet signed are signed on Day 13 morning first
    const stage5Unsigned = stage5Trackers.filter((t) => !t.signedAtMs);
    if (stage5Unsigned.length > 0) {
      const signMs = dayAt(13, 9, 0);
      await api.admin(
        "admin.importDouyinLogistics",
        {
          rows: stage5Unsigned.map((t) => ({
            externalOrderId: t.externalOrderIds[0]!,
            trackingNo: t.trackingNo,
            carrierCode: "zhongtong",
            pickedUpAtMs: t.pickedUpAtMs,
            signedAtMs: signMs,
          })),
        },
        dayAt(13, 9, 30),
      );
      for (const t of stage5Unsigned) t.signedAtMs = signMs;
    }

    const stage5Signal = await api.admin<{ signedReturnPendingPackageIds: string[] }>(
      "admin.commitDouyinCsv",
      {
        orderRows: [],
        refundRows: stage5Trackers.map((t, idx) => ({
          externalOrderId: t.externalOrderIds[0]!,
          refundStatus: "refunding",
          stage: "confirmed",
          returnTrackingNo: `RT_STATION_${String(idx + 1).padStart(4, "0")}`,
          reason: "签收后7天无理由退货",
        })),
      },
      dayAt(13, 15, 0),
    );
    for (const t of stage5Trackers) {
      assert.ok(stage5Signal.signedReturnPendingPackageIds.includes(t.packageId));
    }

    let stationResoldCount = 0;
    for (let idx = 0; idx < stage5Trackers.length; idx++) {
      const t = stage5Trackers[idx]!;
      const stRes = await api.admin<{ refund: { _id: string }; advanceFen: number; remainingBalanceFen: number }>(
        "admin.recordDouyinReturnAtStation",
        { packageId: t.packageId, reason: "退货站点验收合格入库" },
        dayAt(13, 16, 0),
      );
      assert.ok(stRes.advanceFen > 0);
      if (idx < 3) {
        const resaleRes = await api.admin<{ paidBalanceFen: number }>(
          "admin.completeReturnStationResale",
          {
            refundId: stRes.refund._id,
            resaleOrderId: makeOrderId(14, 90000 + idx, 1),
            resalePriceFen: 5200,
          },
          dayAt(14, 10, 0),
        );
        assert.equal(resaleRes.paidBalanceFen, stRes.remainingBalanceFen);
        stationResoldCount++;
      }
    }

    // ---- Stage 6: Refund rejected ("商家已拒绝" -> closedRefundExternalIds restoring active state!) ----
    // Step 6a: Hold 6 active packages as pending_review via Jump 2 .xlsx
    const stage6HoldBuf = buildRefundsXlsx(
      "退款待审Stage6",
      stage6RejectTargetExtIds.map((extId) => ({ extId, statusText: "待商家审核", reason: "买家误点申请" })),
    );
    fs.writeFileSync(path.join(tmpHotFolder, "day13-stage6-hold.xlsx"), stage6HoldBuf);
    const stage6HoldScan = await engine.scanCsvHotFolder();
    assert.equal(stage6HoldScan.errors.length, 0);
    assert.equal(stage6HoldScan.committedRefunds, stage6RejectTargetExtIds.length);

    // Verify all 6 are currently frozen in pending_review
    const dbFrozenCheck = readDbJson(dbFilePath);
    const idxMapFrozen = new Map(dbFrozenCheck.collections.externalOrderIndex.map((x) => [x._id, x]));
    const pkgMapFrozen = new Map(dbFrozenCheck.collections.orderPackages.map((p) => [p._id, p]));
    for (const extId of stage6RejectTargetExtIds) {
      const idx = idxMapFrozen.get(`douyin_online:${extId}`);
      assert.ok(idx, `Missing index for Stage 6 order ${extId}`);
      const pkg = pkgMapFrozen.get(idx.packageId);
      assert.equal(pkg?.aftersaleState, "pending_review", `Stage 6 pkg ${idx.packageId} should be pending_review before rejection`);
    }

    // Step 6b: Ingest Jump 2 .xlsx with "商家已拒绝" -> emits closedRefundExternalIds -> auto-unfreezes all 6!
    const stage6RejectBuf = buildRefundsXlsx(
      "退款拒绝解冻Stage6",
      stage6RejectTargetExtIds.map((extId) => ({ extId, statusText: "商家已拒绝", reason: "定制已排产协商留单" })),
    );
    fs.writeFileSync(path.join(tmpHotFolder, "day13-stage6-rejected.xlsx"), stage6RejectBuf);
    const stage6RejectScan = await engine.scanCsvHotFolder();
    assert.equal(stage6RejectScan.errors.length, 0);

    const dbUnfrozenCheck = readDbJson(dbFilePath);
    const pkgMapUnfrozen = new Map(dbUnfrozenCheck.collections.orderPackages.map((p) => [p._id, p]));
    let stage6RestoredCount = 0;
    for (const extId of stage6RejectTargetExtIds) {
      const idx = idxMapFrozen.get(`douyin_online:${extId}`)!;
      const pkg = pkgMapUnfrozen.get(idx.packageId);
      assert.equal(pkg?.aftersaleState, undefined, `Stage 6 pkg ${idx.packageId} MUST be restored to active (aftersaleState=undefined)`);
      stage6RestoredCount++;
    }

    // ---- Weight-Difference Surcharge Idempotency + Cancelled-Waybill Reversal Bills ----
    // 1) Re-send exact Day-1 base bills + Day-12 surcharge bills + cumulative superset -> ZERO double-counting!
    const dupBaseRes = await api.admin<{ updatedCount: number }>(
      "admin.reconcileDouyinShippingBills",
      {
        bills: weightSurchargeTrackers.map((t) => ({
          trackingNo: t.trackingNo,
          totalCostFen: 350,
          billKey: `BILL_BASE_${t.trackingNo}`,
        })),
      },
      dayAt(14, 11, 0),
    );
    assert.equal(dupBaseRes.updatedCount, 0, "Re-sending Day-1 base bills MUST result in 0 updates (zero double-counting)");

    const dupSurchargeRes = await api.admin<{ updatedCount: number }>(
      "admin.reconcileDouyinShippingBills",
      {
        bills: weightSurchargeTrackers.map((t) => ({
          trackingNo: t.trackingNo,
          totalCostFen: 120,
          billKey: `csv:id:WT_SURCHARGE_${t.trackingNo}`,
        })),
      },
      dayAt(14, 11, 5),
    );
    assert.equal(dupSurchargeRes.updatedCount, 0, "Re-sending weight surcharge bills MUST be idempotent");

    const supersetBillRes = await api.admin<{ updatedCount: number }>(
      "admin.reconcileDouyinShippingBills",
      {
        bills: weightSurchargeTrackers.map((t) => ({
          trackingNo: t.trackingNo,
          totalCostFen: 470,
          billKey: `BILL_BASE_${t.trackingNo};csv:id:WT_SURCHARGE_${t.trackingNo}`,
        })),
      },
      dayAt(14, 11, 10),
    );
    assert.equal(supersetBillRes.updatedCount, 0, "Cumulative superset of already-reconciled keys MUST not double-count");

    // 2) Send cancelled-waybill negative reversal bills (-¥3.50 = -350 Fen) for 5 Stage-3 cancelled shipments!
    const reversalTrackers = stage3CancelledTrackers.slice(0, 5);
    const reversalRes = await api.admin<{ updatedCount: number; notFoundTrackingNos: string[] }>(
      "admin.reconcileDouyinShippingBills",
      {
        bills: reversalTrackers.map((t) => ({
          trackingNo: t.trackingNo,
          totalCostFen: -350,
          billKey: `BILL_REV_${t.trackingNo}`,
        })),
      },
      dayAt(14, 11, 15),
    );
    assert.equal(reversalRes.updatedCount, 5, "Cancelled-waybill reversal bills MUST update all 5 cancelled shipments");
    assert.equal(reversalRes.notFoundTrackingNos.length, 0);

    // Verify exact net shipping cost on both surcharge (470 Fen) and reversed (0 Fen) shipments
    const dbBillsCheck = readDbJson(dbFilePath);
    const shipByTrack = new Map(dbBillsCheck.collections.shipments.map((s) => [s.trackingNo, s]));
    for (const t of weightSurchargeTrackers) {
      assert.equal(shipByTrack.get(t.trackingNo)?.shippingCostFen, 470, `Surcharge shipment ${t.trackingNo} net cost must be exact 470 Fen`);
    }
    for (const t of reversalTrackers) {
      assert.equal(shipByTrack.get(t.trackingNo)?.shippingCostFen, 0, `Reversed cancelled shipment ${t.trackingNo} net cost must be exact 0 Fen`);
    }

    // ---- Days 13–30: Complete remaining 4–12d delayed sign-offs, settle, yarn claims, & 14-day payouts ----
    const remainingSignTrackers = fulfilledTrackers.filter(
      (t) => t.stageTag === "normal_settle" && !t.signedAtMs,
    );
    const signByDay = new Map<number, FulfilledPkgTracker[]>();
    for (const t of remainingSignTrackers) {
      const d = Math.max(13, Math.min(20, t.targetSignDay));
      (signByDay.get(d) ?? signByDay.set(d, []).get(d)!).push(t);
    }
    for (const [signDay, list] of [...signByDay.entries()].sort((a, b) => a[0] - b[0])) {
      const signMs = dayAt(signDay, 14, 0);
      await api.admin(
        "admin.importDouyinLogistics",
        {
          rows: list.map((t) => ({
            externalOrderId: t.externalOrderIds[0]!,
            trackingNo: t.trackingNo,
            carrierCode: "zhongtong",
            pickedUpAtMs: t.pickedUpAtMs,
            signedAtMs: signMs,
          })),
        },
        dayAt(signDay, 15, 0),
      );
      for (const t of list) t.signedAtMs = signMs;
    }

    // Day 14: First 14-day settlement sweep + Bank Payout Batch #1 (with 2 simulated partial wire failures)
    await api.admin("cron.dailySettleAndReconcile", {}, dayAt(14, 16, 0));
    const payout1 = await api.admin<{
      batchId: string;
      payeeCount: number;
      totalAmountFen: number;
      csvContent: string;
      decryptFailedWeavers: unknown[];
      skippedUnboundWeavers: string[];
    }>("admin.exportBankPayoutCsv", {}, dayAt(14, 17, 0));
    assert.ok(payout1.payeeCount > 0, "Day 14 payout batch must have payees");
    assert.equal(payout1.decryptFailedWeavers.length, 0);
    assert.equal(payout1.skippedUnboundWeavers.length, 0);

    // Verify exact Fen balance of Bank CSV #1
    const verifyBankCsv = (csvContent: string, expectedPayees: number, expectedTotalFen: number, label: string) => {
      const lines = csvContent.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim().length > 0);
      assert.equal(lines.length - 1, expectedPayees, `${label}: CSV row count mismatch`);
      let csvSumFen = 0;
      for (let r = 1; r < lines.length; r++) {
        const cols = parseCsvLine(lines[r]!);
        assert.ok(cols.length >= 4, `${label}: malformed CSV row ${r}`);
        csvSumFen += parseYuanStringToFen(cols[2]!);
      }
      assert.equal(csvSumFen, expectedTotalFen, `${label}: bank CSV Fen sum (${csvSumFen}) != totalAmountFen (${expectedTotalFen})`);
      return csvSumFen;
    };
    const payout1CsvFen = verifyBankCsv(payout1.csvContent, payout1.payeeCount, payout1.totalAmountFen, "Batch #1");

    // Pick up to 2 weavers from Batch #1 as partial transfer failures to test retry carry-over into Batch #2
    const dbPayout1 = readDbJson(dbFilePath);
    const batch1Doc = (dbPayout1.collections.settlementBatches as Array<{ _id: string; items: Array<{ weaverId: string }> }>)
      .find((b) => b._id === payout1.batchId);
    const partialFailedIds = (batch1Doc?.items ?? []).slice(-Math.min(2, Math.max(0, payout1.payeeCount - 1))).map((i) => i.weaverId);
    await api.admin(
      "admin.confirmBankPayoutPaid",
      {
        batchId: payout1.batchId,
        ...(partialFailedIds.length > 0
          ? {
              failedWeaverIds: partialFailedIds,
              failReasons: Object.fromEntries(partialFailedIds.map((id) => [id, "二类卡限额待换卡"])),
            }
          : {}),
      },
      dayAt(14, 18, 0),
    );

    // Days 18, 22, 26, 28: Settlement sweeps so all 4–12d signed parcels (+7d hold) accrue cleanly
    for (const d of [18, 22, 26, 28]) {
      const rec = await api.admin<{ mismatches: string[] }>("cron.dailySettleAndReconcile", {}, dayAt(d, 10, 0));
      assert.equal(rec.mismatches.length, 0, `Day ${d} reconcile mismatches: ${rec.mismatches.join(",")}`);
    }

    // Exercise weekly yarn claim & supplier CSV export for weavers who accrued enough yarnPoolBalanceFen (>= 1530 Fen for 3 skeins)
    const dbPreYarn = readDbJson(dbFilePath);
    const yarnClaimCandidates = dbPreYarn.collections.weaverAccounts
      .filter((a) => a.yarnPoolBalanceFen >= 1600 && activeFulfillWeavers.some((w) => w.userId === a.userId))
      .slice(0, 3);
    let yarnClaimsSubmitted = 0;
    for (const acc of yarnClaimCandidates) {
      const w = weaverById.get(acc.userId)!;
      const res = await api.weaver<{ _id: string }>(
        w.openid,
        "weaver.submitYarnClaim",
        { items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], sendAddrId: `addr_${w.userId}` },
        dayAt(28, 12, 0),
      );
      if (res?._id) yarnClaimsSubmitted++;
    }
    if (yarnClaimsSubmitted > 0) {
      await api.admin("admin.exportSupplierYarnCsv", { weekKey: "2027W12" }, dayAt(28, 15, 0));
    }

    // Day 28: Second 14-day Bank Payout Batch #2 (picks up newly accrued + partialFailedIds!)
    const payout2 = await api.admin<{
      batchId: string;
      payeeCount: number;
      totalAmountFen: number;
      csvContent: string;
      decryptFailedWeavers: unknown[];
      skippedUnboundWeavers: string[];
    }>("admin.exportBankPayoutCsv", {}, dayAt(28, 17, 0));
    assert.ok(payout2.payeeCount > 0, "Day 28 payout batch #2 must have payees");
    assert.equal(payout2.decryptFailedWeavers.length, 0);
    const payout2CsvFen = verifyBankCsv(payout2.csvContent, payout2.payeeCount, payout2.totalAmountFen, "Batch #2");

    await api.admin("admin.confirmBankPayoutPaid", { batchId: payout2.batchId }, dayAt(28, 18, 0));

    // Day 30: Final full-scan dailySettleAndReconcile + weeklyGovernance
    const finalReconcile = await api.admin<{ settledReadyCount: number; reconciledWeavers: number; mismatches: string[] }>(
      "cron.dailySettleAndReconcile",
      { forceFullScan: true },
      dayAt(30, 16, 0),
    );
    assert.equal(finalReconcile.mismatches.length, 0, `Final reconcile mismatches: ${finalReconcile.mismatches.join(",")}`);
    await api.admin("cron.weeklyGovernance", {}, dayAt(30, 17, 0));

    engine.dispose();

    // ------------------------------------------------------------------------
    // 6. Hard Accounting & Data Integrity Invariants (Direct Persisted db.json Audit)
    // ------------------------------------------------------------------------
    const finalDb = readDbJson(dbFilePath);
    const {
      orders,
      orderPackages,
      externalOrderIndex,
      shipments,
      weaverAccounts,
      weaverStock,
      ledgerEntries,
    } = finalDb.collections;

    // 6a. Double-entry ledger balance (EVERY entry + global trial balance = 0 Fen drift)
    let totalDebitFen = 0;
    let totalCreditFen = 0;
    const ledgerByWeaver = new Map<string, { payable: number; yarn: number; deposit: number }>();

    for (const entry of ledgerEntries) {
      assert.ok(entry.lines.length >= 2, `Ledger entry ${entry._id} has < 2 lines`);
      let entryDebit = 0;
      let entryCredit = 0;
      for (const line of entry.lines) {
        const d = line.debitFen as number;
        const c = line.creditFen as number;
        assert.ok(Number.isSafeInteger(d) && d >= 0, `Invalid debitFen on ${entry._id}: ${d}`);
        assert.ok(Number.isSafeInteger(c) && c >= 0, `Invalid creditFen on ${entry._id}: ${c}`);
        assert.ok((d > 0) !== (c > 0), `Line on ${entry._id} must have exactly one of debit/credit > 0`);
        entryDebit += d;
        entryCredit += c;

        if (line.subAccountId) {
          const rec = ledgerByWeaver.get(line.subAccountId) ?? { payable: 0, yarn: 0, deposit: 0 };
          const net = c - d;
          if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_PAYABLE) rec.payable += net;
          else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_YARN_POOL) rec.yarn += net;
          else if (line.accountCode === LEDGER_ACCOUNT_CODES.LIAB_WEAVER_DEPOSIT) rec.deposit += net;
          ledgerByWeaver.set(line.subAccountId, rec);
        }
      }
      assert.equal(entryDebit, entryCredit, `Ledger entry ${entry._id} unbalanced: debit=${entryDebit}, credit=${entryCredit}`);
      assert.ok(entryDebit > 0, `Ledger entry ${entry._id} has zero total`);
      totalDebitFen += entryDebit;
      totalCreditFen += entryCredit;
    }
    const ledgerDriftFen = totalDebitFen - totalCreditFen;
    assert.equal(ledgerDriftFen, 0, `Global double-entry ledger drift MUST be 0 Fen, got ${ledgerDriftFen}`);

    // 6b. Every weaver wallet (payableBalanceFen, yarnPoolBalanceFen, depositFen) matches immutable ledgerEntries with 0 Fen drift & non-negative
    const accountByUser = new Map(weaverAccounts.map((a) => [a.userId, a]));
    const allWalletUsers = new Set([...accountByUser.keys(), ...ledgerByWeaver.keys()]);
    let walletMismatchCount = 0;
    let negativeWalletCount = 0;
    for (const uid of allWalletUsers) {
      const acc = accountByUser.get(uid);
      const comp = ledgerByWeaver.get(uid) ?? { payable: 0, yarn: 0, deposit: 0 };
      const snapPayable = (acc?.payableBalanceFen ?? 0) as number;
      const snapYarn = (acc?.yarnPoolBalanceFen ?? 0) as number;
      const snapDeposit = (acc?.depositFen ?? 0) as number;

      if (snapPayable < 0 || snapYarn < 0 || snapDeposit < 0) negativeWalletCount++;
      if (snapPayable !== comp.payable || snapYarn !== comp.yarn || snapDeposit !== comp.deposit) {
        walletMismatchCount++;
      }
    }
    assert.equal(negativeWalletCount, 0, `Found ${negativeWalletCount} weaver accounts with negative balance`);
    assert.equal(walletMismatchCount, 0, `Found ${walletMismatchCount} weaver wallets drifting from immutable ledgerEntries`);

    // 6c. 0 duplicate orders
    const orderIdSet = new Set(orders.map((o) => o._id));
    assert.equal(orderIdSet.size, orders.length, "Duplicate order _id detected");
    const douyinExtIds = orders.filter((o) => o.channel === "douyin_online" && o.externalOrderId).map((o) => o.externalOrderId!);
    const douyinExtIdSet = new Set(douyinExtIds);
    assert.equal(douyinExtIdSet.size, douyinExtIds.length, "Duplicate Douyin externalOrderId detected");
    assert.equal(douyinExtIds.length, 8000, `Expected exact 8,000 committed Douyin orders (1,600 Phase1 + 6,400 Phase2), got ${douyinExtIds.length}`);

    // 6d. 0 duplicate shipments & 0 orphaned shipments
    const shipIdSet = new Set(shipments.map((s) => s._id));
    const shipPkgIdSet = new Set(shipments.map((s) => s.packageId));
    assert.equal(shipIdSet.size, shipments.length, "Duplicate shipment _id detected");
    assert.equal(shipPkgIdSet.size, shipments.length, "Duplicate shipment for same packageId detected");

    const pkgIdSet = new Set(orderPackages.map((p) => p._id));
    let orphanedShipments = 0;
    for (const s of shipments) {
      if (!pkgIdSet.has(s.packageId)) orphanedShipments++;
    }
    assert.equal(orphanedShipments, 0, `Found ${orphanedShipments} orphaned shipments`);

    // 6e. 0 orphaned packages (all simulation packages must have existing orders & valid externalOrderIndex)
    const extIdxByKey = new Map(externalOrderIndex.map((x) => [x._id, x]));
    let orphanedPackages = 0;
    for (const p of orderPackages) {
      if (seedPackageIds.has(p._id)) continue;
      if (p.orderIds.length === 0) {
        orphanedPackages++;
        continue;
      }
      for (const oid of p.orderIds) {
        if (!orderIdSet.has(oid) && !seedOrderIds.has(oid)) orphanedPackages++;
      }
      if (p.channel === "douyin_online") {
        for (const extId of p.externalOrderIds) {
          const idx = extIdxByKey.get(`douyin_online:${extId}`);
          if (!idx || idx.packageId !== p._id) orphanedPackages++;
        }
      }
    }
    assert.equal(orphanedPackages, 0, `Found ${orphanedPackages} orphaned packages`);

    // 6f. 0 stranded cancel_pickup_pending packages
    const strandedCancelPickup = orderPackages.filter((p) => p.aftersaleState === "cancel_pickup_pending").length;
    assert.equal(strandedCancelPickup, 0, `Found ${strandedCancelPickup} stranded cancel_pickup_pending packages`);

    // 6g. Ready-stock non-negative invariant
    for (const st of weaverStock) {
      assert.ok(st.availableQty >= 0 && st.reservedQty >= 0, `Negative weaverStock detected on ${st._id}`);
    }

    const refundedDouyinOrders = orders.filter((o) => o.channel === "douyin_online" && o.status === "refunded").length;
    const refundRatePct = Number(((refundedDouyinOrders / douyinExtIds.length) * 100).toFixed(2));
    assert.ok(refundRatePct >= 17.5 && refundRatePct <= 20.0, `Expected ~18% refund storm rate, got ${refundRatePct}%`);

    const totalElapsedMs = Number((performance.now() - tStart).toFixed(1));
    const latencyStats = api.getLatencyStats();

    const summary = {
      ok: true,
      elapsedSec: Number((totalElapsedMs / 1000).toFixed(2)),
      scale: {
        weaversSeeded: weavers.length,
        weaversJzh: 70,
        weaversNational: 70,
        weaversRemote: 10,
        stylesSeeded: styles.length,
        phase1Orders: 1600,
        phase2SurgeOrders: 6400,
        totalDouyinOrders: douyinExtIds.length,
        totalPackages: orderPackages.length - seedPackageIds.size,
        totalShipments: shipments.length,
      },
      dispatchAndOversell: {
        coolingPeriodBlockedVerified: coolingBlockedVerified,
        jzhMatchRatePct: Number(((jzhOrderToJzhWeaver / jzhOrderOfferTotal) * 100).toFixed(1)),
        remoteWeaverDouyinDispatches: remoteOffersCount,
        readyStockRace: readyStockRaceResult,
        qcReviewedAndSealed: qcPassedCount,
        skipReviewSealed: skipSealCount,
      },
      surgeAndHotFolder: {
        overflowAutoSwitchVerified: true,
        failClosedUnpairedDeferred: failClosedScan.deferredUnpairedOrders.length,
        maxOrderChunkRows: maxOrderChunkSeen,
        maxRefundChunkRows: maxRefundChunkSeen,
        hotFolderCommitChunks: commitChunksCount,
        sha256RescanSkippedFiles: rescanRes.skippedDuplicateFiles,
        day11CommittedOrders: day11Scan.committedOrders,
        day12CommittedOrders: day12Scan.committedOrders,
        day12CommittedLogistics: day12Scan.committedLogistics,
        day12CommittedBills: day12Scan.committedBills,
      },
      taxBrake: {
        day10Warn80kThrottleVerified: taxThrottleVerifiedDay10,
        day10DailyTaxAlertTriggered: taxAlertTriggeredDay10,
        day11HardStop95kVerified: sampleHardStop.taxBrake.brakeLevel === "hard_stop",
        hardStopCraftCapQty: sampleHardStop.craftCapacity,
        hardStopPreservedReadyStock: sampleHardStop.readyStock,
        noDoubleBrakingVerified: true,
      },
      refundStorm: {
        refundedDouyinOrders,
        refundRatePct,
        stage1PreDispatch: stage1RefundExtIds.length + 40,
        stage2MakingEarlyChoice: earlyMakeChoicePkgIds.length,
        stage2MakingStandard: standardMakingRefundExtIds.length,
        stage3CancelPickupResolved: stage3Trackers.length,
        stage4InTransitResolved: allInTransitToResolve.length,
        stage5ReturnStationReceived: stage5Trackers.length,
        stage5ReturnStationResold: stationResoldCount,
        stage6RejectedRestoredActive: stage6RestoredCount,
      },
      shippingBills: {
        weightSurchargeChecked: weightSurchargeTrackers.length,
        weightSurchargeNetFen: 470,
        cancelledWaybillReversalsChecked: reversalTrackers.length,
        cancelledWaybillNetFen: 0,
        zeroDay1DoubleCountingVerified: true,
      },
      payoutsAndLedger: {
        payoutBatch1: { batchId: payout1.batchId, payees: payout1.payeeCount, totalFen: payout1.totalAmountFen, csvFen: payout1CsvFen, partialFailedRetryCount: partialFailedIds.length },
        payoutBatch2: { batchId: payout2.batchId, payees: payout2.payeeCount, totalFen: payout2.totalAmountFen, csvFen: payout2CsvFen },
        yarnClaimsSubmitted,
        ledgerEntriesCount: ledgerEntries.length,
        totalDebitFen,
        totalCreditFen,
        ledgerDriftFen,
        walletsVerified: allWalletUsers.size,
        walletMismatches: walletMismatchCount,
        negativeWallets: negativeWalletCount,
      },
      integrity: {
        duplicateOrders: 0,
        duplicateShipments: 0,
        orphanedPackages,
        orphanedShipments,
        strandedCancelPickupPending: strandedCancelPickup,
      },
      httpLatency: latencyStats,
    };

    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    console.error("[PlanB-30Day-Sim] FAILED:", err instanceof Error ? err.stack || err.message : String(err));
    if (serverStderr.length > 0) {
      console.error("[dev-server stderr tail]:\n" + serverStderr.join(""));
    }
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    await runCleanup();
  }
}

await main();

#!/usr/bin/env node
/**
 * Isolated Production-Scale Simulation & Stress Test Harness (L1 + L2).
 *
 * Strictly zero production code modification and zero real Doudian writes:
 *  - Spawns an isolated local `wxtz-api` server on a dedicated port + temp data dir.
 *  - L1: Seeds 120 weavers (realistic long-tail pools/states), 15 styles (hot/regular/hard-enrolled/legacy),
 *        16 yarns/accessories, 3 reviewers, ~1,100 bag stickers, and drives 600 realistic orders across
 *        a compressed 14-day lifecycle (surge, refunds across all 6 states, dirty-address mutations,
 *        stalls, QC rejections/rework, courier no-show/loss, weight-diff bills, tax-brake 80k/95k,
 *        weekly yarn CSV, 14-day bank payout CSV, and 20x concurrency storm).
 *  - L2: Replays real-shaped multi-page Doudian JSON (60 orders / 6 pages, 50 addresses / 5 pages,
 *        40 parcels / 4 pages, 40 aftersales / 4 pages, weight-diff bills) + chaos probes (async
 *        waybill lag, over-freight, duplicate address, unrecognized aftersale, restart state loss)
 *        through the real `DoudianEgoCdpDriver` and `WorkstationAutopilotEngine`.
 *
 * Usage:
 *   node scripts/run-production-sim.ts [--keep-server] [--port=3899]
 */
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DoudianEgoCdpDriver,
  createWorkstationServer,
  type EgoBrowserTransport,
  type WorkstationCloudClient,
} from "../packages/workstation/src/index.ts";
import { computeTaxBrakeSafeStock } from "@wxtz/shared";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.argv.find((a) => a.startsWith("--port="))?.slice(7) ?? 3899);
const KEEP_SERVER = process.argv.includes("--keep-server");
const RUN_TAG = `run_${Date.now()}`;
const PERF_ROOT = path.join(REPO_ROOT, ".perf-sim");
const DATA_DIR = path.join(PERF_ROOT, RUN_TAG);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

// ============================================================================
// Telemetry & Anomaly Collector
// ============================================================================
interface Anomaly {
  severity: "P0" | "P1" | "P2" | "INFO";
  phase: string;
  title: string;
  detail: string;
  evidence?: unknown;
}

const latencyBuckets = new Map<string, number[]>();
const actionErrors = new Map<string, Array<{ code?: string; message: string }>>();
const anomalies: Anomaly[] = [];
const checkpoints: Array<Record<string, unknown>> = [];

function recordLatency(action: string, ms: number): void {
  const arr = latencyBuckets.get(action) ?? [];
  arr.push(ms);
  latencyBuckets.set(action, arr);
}

function recordError(action: string, code: string | undefined, message: string): void {
  const arr = actionErrors.get(action) ?? [];
  arr.push({ code, message });
  actionErrors.set(action, arr);
}

function flagAnomaly(severity: Anomaly["severity"], phase: string, title: string, detail: string, evidence?: unknown): void {
  anomalies.push({ severity, phase, title, detail, ...(evidence !== undefined ? { evidence } : {}) });
  console.log(`  [${severity}] (${phase}) ${title} — ${detail}`);
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx]!.toFixed(1));
}

function summarizeLatencies() {
  const out: Record<string, { count: number; p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; avgMs: number }> = {};
  for (const [k, vals] of latencyBuckets.entries()) {
    const s = [...vals].sort((a, b) => a - b);
    const avg = s.reduce((a, b) => a + b, 0) / s.length;
    out[k] = {
      count: s.length,
      p50Ms: percentile(s, 50),
      p95Ms: percentile(s, 95),
      p99Ms: percentile(s, 99),
      maxMs: Number(s[s.length - 1]!.toFixed(1)),
      avgMs: Number(avg.toFixed(1)),
    };
  }
  return out;
}

// ============================================================================
// Isolated Server Lifecycle
// ============================================================================
async function startIsolatedServer(): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ["scripts/dev-server.ts", "--port", String(PORT), "--data-dir", DATA_DIR, "--run-id", RUN_TAG, "--reset", "--mock-ports"],
    { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env } },
  );
  let ready = false;
  let bootErr = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for sim server on :${PORT}: ${bootErr}`)), 20_000);
    child.stdout?.on("data", (buf) => {
      const s = buf.toString("utf8");
      if (s.includes("READY")) {
        ready = true;
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr?.on("data", (buf) => {
      bootErr += buf.toString("utf8");
    });
    child.on("exit", (code) => {
      if (!ready) {
        clearTimeout(timer);
        reject(new Error(`Sim server exited early (${code}): ${bootErr}`));
      }
    });
  });
  return child;
}

let adminToken = "";

async function callApi<T = any>(
  action: string,
  payload: Record<string, unknown> = {},
  extra: { admin?: boolean; app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; silent?: boolean } = {},
): Promise<{ ok: boolean; data?: T; code?: string; message?: string; ms: number }> {
  const t0 = performance.now();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const body: Record<string, unknown> = { action, payload };
  if (extra.admin) {
    headers.Authorization = `Bearer ${adminToken}`;
    body.adminToken = adminToken;
  }
  if (extra.app) body.app = extra.app;
  if (extra.openid) body.openid = extra.openid;
  if (extra.reviewerToken) body.reviewerToken = extra.reviewerToken;

  const res = await fetch(`${BASE_URL}/wxtz-api`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const ms = performance.now() - t0;
  recordLatency(action, ms);
  const json = (await res.json()) as { ok: boolean; data?: T; code?: string; message?: string };
  if (!json.ok && !extra.silent) {
    recordError(action, json.code, json.message ?? "unknown");
  }
  return { ...json, ms };
}

async function mustAdmin<T = any>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const r = await callApi<T>(action, payload, { admin: true });
  if (!r.ok) throw new Error(`${action} failed (${r.code}): ${r.message}`);
  return r.data as T;
}

async function advanceTime(advanceMs: number): Promise<number> {
  const r = await fetch(`${BASE_URL}/__dev/time`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ advanceMs }),
  });
  const j = (await r.json()) as { nowUtcMs: number; adminToken?: string };
  if (j.adminToken) adminToken = j.adminToken;
  return j.nowUtcMs;
}

async function alignClockTo10amCst(): Promise<number> {
  const cur = (await (await fetch(`${BASE_URL}/__dev/time`)).json()) as { nowUtcMs: number };
  const cstHour = new Date(cur.nowUtcMs + 8 * HOUR_MS).getUTCHours();
  const cstMin = new Date(cur.nowUtcMs + 8 * HOUR_MS).getUTCMinutes();
  const deltaHours = cstHour >= 9 && cstHour <= 16 ? 0 : (10 - cstHour + 24) % 24 || 24;
  if (deltaHours === 0) return cur.nowUtcMs;
  const advanceMs = deltaHours * HOUR_MS - cstMin * 60_000;
  return advanceTime(Math.max(60_000, advanceMs));
}

async function readDbSnapshot(): Promise<Record<string, any[]>> {
  const raw = JSON.parse(fs.readFileSync(path.join(DATA_DIR, "db.json"), "utf8"));
  return raw.collections ?? {};
}

// ============================================================================
// Deterministic PRNG (reproducible runs)
// ============================================================================
let seed = 20261208;
function rand(): number {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 0x100000000;
}
function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(rand() * arr.length)]!;
}

// ============================================================================
// Phase A: Realistic Long-Tail Seed (120 weavers, 15 styles, 16 yarns, 3 reviewers)
// ============================================================================
interface SimWeaver {
  userId: string;
  weaverNo: string;
  phone: string;
  openid: string;
  pool: "live" | "mp";
  syncState?: string;
  city: string;
  province: string;
  stickerCursor: number;
  stickers: string[];
}

async function runPhaseASeed(): Promise<{ weavers: SimWeaver[]; reviewerTokens: string[]; styles: string[] }> {
  console.log("\n=== Phase A: Seeding realistic long-tail dataset (120 weavers, 15 styles, 16 yarns) ===");
  await mustAdmin("admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh", "south_central"] } });

  // 12 base yarns + 4 special accessories
  const yarns: Array<[string, string, "yarn" | "accessory_kit", boolean, number]> = [
    ["YARN-WHITE-01", "奶白", "yarn", true, 400],
    ["YARN-PINK-02", "粉色", "yarn", true, 420],
    ["YARN-CREAM-03", "米黄", "yarn", true, 400],
    ["YARN-TAN-04", "浅棕", "yarn", true, 400],
    ["YARN-RED-05", "大红", "yarn", true, 420],
    ["YARN-YELLOW-06", "鹅黄", "yarn", true, 400],
    ["YARN-GREEN-07", "浅绿", "yarn", true, 400],
    ["YARN-BLUE-08", "浅蓝", "yarn", true, 400],
    ["YARN-PURPLE-09", "浅紫", "yarn", true, 400],
    ["YARN-GRAY-10", "浅灰", "yarn", true, 400],
    ["YARN-BROWN-11", "深棕", "yarn", true, 400],
    ["YARN-BLACK-12", "黑色", "yarn", true, 400],
    ["ACC-CLASP-01", "银色龙虾扣", "accessory_kit", false, 80],
    ["ACC-EYE-02", "豆豆安全眼", "accessory_kit", false, 50],
    ["ACC-BELL-03", "小铜铃铛", "accessory_kit", false, 120],
    ["ACC-RIBBON-04", "丝带蝴蝶结", "accessory_kit", false, 90],
  ];
  for (const [id, name, itemType, isBase12, unitCostFen] of yarns) {
    await mustAdmin("admin.upsertYarn", {
      _id: id, name, brand: "江南线厂", itemType, isBase12, isMaterialPack: false,
      unitWeightG: itemType === "yarn" ? 50 : 5, unitCostFen, supplierId: "SUP_JZH_01", supplierSkuCode: `SUP-${id}`, status: "active",
    });
  }

  // 15 styles: 3 hot, 8 regular, 2 hard (requiresEnrollment), 2 legacy low-price
  const styleSpecs: Array<{
    sku: string; name: string; min: number; craft: number; pool: number; price: number;
    requiresEnrollment?: boolean; riskClass?: "core" | "trial"; yarn: [string, number][];
  }> = [
    { sku: "TZ-HOT-01", name: "爆款·奶白小兔挂件", min: 75, craft: 2400, pool: 400, price: 5900, yarn: [["YARN-WHITE-01", 20], ["YARN-PINK-02", 8]] },
    { sku: "TZ-HOT-02", name: "爆款·郁金香胸针", min: 60, craft: 2000, pool: 350, price: 4900, yarn: [["YARN-RED-05", 16], ["YARN-GREEN-07", 10]] },
    { sku: "TZ-HOT-03", name: "爆款·樱花粉团子", min: 80, craft: 2600, pool: 400, price: 6500, yarn: [["YARN-PINK-02", 22], ["YARN-CREAM-03", 8]] },
    { sku: "TZ-REG-01", name: "常规·鹅黄小鸭", min: 90, craft: 2800, pool: 400, price: 6800, yarn: [["YARN-YELLOW-06", 24]] },
    { sku: "TZ-REG-02", name: "常规·浅蓝云朵", min: 85, craft: 2700, pool: 400, price: 6600, yarn: [["YARN-BLUE-08", 22]] },
    { sku: "TZ-REG-03", name: "常规·浅紫花苞", min: 95, craft: 3000, pool: 450, price: 7200, yarn: [["YARN-PURPLE-09", 25]] },
    { sku: "TZ-REG-04", name: "常规·浅棕泰迪", min: 100, craft: 3200, pool: 450, price: 7800, yarn: [["YARN-TAN-04", 26]] },
    { sku: "TZ-REG-05", name: "常规·浅灰无尾熊", min: 95, craft: 3000, pool: 450, price: 7500, yarn: [["YARN-GRAY-10", 24]] },
    { sku: "TZ-REG-06", name: "常规·深棕松果", min: 70, craft: 2200, pool: 350, price: 5400, yarn: [["YARN-BROWN-11", 18]] },
    { sku: "TZ-REG-07", name: "常规·米黄布丁狗", min: 90, craft: 2800, pool: 400, price: 6800, yarn: [["YARN-CREAM-03", 22]] },
    { sku: "TZ-REG-08", name: "常规·黑白小猫", min: 105, craft: 3400, pool: 500, price: 8200, yarn: [["YARN-WHITE-01", 18], ["YARN-BLACK-12", 12]] },
    { sku: "TZ-HARD-01", name: "难款·多层蕾丝花束（需认证）", min: 180, craft: 6800, pool: 900, price: 16800, requiresEnrollment: true, riskClass: "trial", yarn: [["YARN-WHITE-01", 35], ["YARN-PINK-02", 25]] },
    { sku: "TZ-HARD-02", name: "难款·立体森系小鹿（需认证）", min: 160, craft: 6200, pool: 850, price: 15800, requiresEnrollment: true, riskClass: "trial", yarn: [["YARN-TAN-04", 35], ["YARN-CREAM-03", 20]] },
    { sku: "SKU-LEG-01", name: "历史旧款·引流花01", min: 45, craft: 1200, pool: 300, price: 1990, yarn: [["YARN-WHITE-01", 10]] },
    { sku: "SKU-LEG-02", name: "历史旧款·引流花02", min: 45, craft: 1200, pool: 300, price: 1990, yarn: [["YARN-PINK-02", 10]] },
  ];

  for (let i = 0; i < styleSpecs.length; i++) {
    const s = styleSpecs[i]!;
    const patId = `pat_sim_${s.sku.toLowerCase()}`;
    await mustAdmin("admin.upsertPattern", {
      _id: patId, skuCode: s.sku, version: 1, status: "approved",
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }, { rowNo: 2, text: "6V 共 12 针", stitchCount: 12 }] }],
    });
    await mustAdmin("admin.upsertStyle", {
      _id: s.sku, name: s.name, riskClass: s.riskClass ?? "core", standardMin: s.min, patternId: patId,
      yarnBom: s.yarn.map(([yarnCode, netWeightG]) => ({ yarnCode, netWeightG })),
      wasteRateBp: 1000, extraAccessoryCostFen: 80, yarnPoolAccrualFen: s.pool, craftFeeFen: s.craft,
      weaverShipShareFen: 300, requiresEnrollment: Boolean(s.requiresEnrollment),
      autoSyncDoudianStock: s.sku.startsWith("TZ-HOT-"),
      status: "active",
    });
    await mustAdmin("admin.upsertProduct", {
      _id: `prod_sim_${s.sku.toLowerCase()}_mto`, skuCode: s.sku, saleType: "made_to_order",
      title: `${s.name}（手艺人现钩）`, priceFen: s.price, buyerShipFeeFen: 0, etaText: "3-5天发出", sortOrder: i + 1, isOnSale: true,
    });
    if (i < 5) {
      await mustAdmin("admin.upsertProduct", {
        _id: `prod_sim_${s.sku.toLowerCase()}_rdy`, skuCode: s.sku, saleType: "ready_stock",
        title: `${s.name}（48小时现货）`, priceFen: s.price, buyerShipFeeFen: 0, etaText: "48小时内发出", sortOrder: 20 + i, isOnSale: true,
      });
    }
  }

  // 3 blind QC reviewers
  const reviewerTokens: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const u = `rev_sim_0${i}`;
    await mustAdmin("admin.upsertReviewer", { username: u, displayName: `压测审照员0${i}`, password: "simpass123", status: "active" });
    const login = await callApi<{ token: string }>("reviewer.login", { username: u, password: "simpass123" }, { app: "mp-weaver", openid: `oid_rev_sim_0${i}` });
    if (login.ok && login.data?.token) reviewerTokens.push(login.data.token);
  }

  // 120 weavers with realistic regional & pool distribution
  const jzhCities: Array<[string, string, string]> = [
    ["浙江省", "杭州市", "富阳区"], ["浙江省", "嘉兴市", "南湖区"], ["浙江省", "宁波市", "鄞州区"],
    ["浙江省", "温州市", "鹿城区"], ["江苏省", "苏州市", "吴中区"], ["江苏省", "南京市", "鼓楼区"],
    ["江苏省", "无锡市", "滨湖区"], ["上海市", "上海市", "浦东新区"],
  ];
  const scCities: Array<[string, string, string]> = [
    ["安徽省", "合肥市", "蜀山区"], ["山东省", "济南市", "历下区"], ["福建省", "福州市", "鼓楼区"], ["广东省", "广州市", "天河区"],
  ];

  const weavers: SimWeaver[] = [];
  for (let i = 1; i <= 120; i++) {
    const isLive = i <= 80;
    const isJzh = i <= 65 || (i > 80 && i <= 105);
    // First 10 live weavers cluster in Hangzhou to stress collision_high_risk
    const [province, city, district] = i <= 10 ? jzhCities[0]! : isJzh ? jzhCities[i % jzhCities.length]! : scCities[i % scCities.length]!;
    const provCode = province.startsWith("浙江") ? "ZJ" : province.startsWith("江苏") ? "JS" : province.startsWith("上海") ? "SH" : province.startsWith("安徽") ? "AH" : province.startsWith("山东") ? "SD" : province.startsWith("福建") ? "FJ" : "GD";
    const weaverNo = `${provCode}26${String(100 + i).padStart(3, "0")}`;
    const userId = `usr_sim_w_${String(i).padStart(3, "0")}`;
    const phone = `1391000${String(1000 + i).slice(-4)}`;
    const openid = `oid_sim_w_${String(i).padStart(3, "0")}`;

    let doudianAddrSyncState: "synced" | "pending_sync" | "dirty_addr_changed" | undefined;
    let acceptingOrders = true;
    if (isLive) {
      if (i <= 60) doudianAddrSyncState = "synced";
      else if (i <= 68) doudianAddrSyncState = "pending_sync";
      else if (i <= 74) doudianAddrSyncState = "dirty_addr_changed";
      else if (i <= 78) { doudianAddrSyncState = "synced"; acceptingOrders = false; } // paused
      else { doudianAddrSyncState = "synced"; acceptingOrders = false; } // simulated inactive
    }
    const shippingMode = !isLive && i > 115 ? "self_dropoff" : "auto_pickup";
    // 20% hold small ready stock on hot styles
    const stockBySku: Record<string, number> = {};
    if (i % 5 === 0 && i <= 60) {
      stockBySku["TZ-HOT-01"] = 2;
      stockBySku["TZ-HOT-02"] = 1;
    } else if (i % 7 === 0 && i > 80 && i <= 105) {
      stockBySku["TZ-HOT-01"] = 1;
    }

    await mustAdmin("admin.upsertWeaverProfile", {
      userId,
      phone,
      realName: `压测织女${String(i).padStart(3, "0")}`,
      nickname: `压测织女${String(i).padStart(3, "0")}`,
      weaverNo,
      regionCode: isJzh ? "jzh" : "south_central",
      pool: isLive ? "live" : "mp",
      ...(isLive ? { doudianShopId: "D1", doudianAddrSyncState } : {}),
      shippingMode,
      acceptingOrders,
      dailyCapacityMin: i % 3 === 0 ? 480 : i % 3 === 1 ? 360 : 240,
      creditScore: 100 + (i % 25),
      bankName: "招商银行杭州分行",
      bankCardNo: `62148300${String(10000000 + i)}`,
      sendAddress: { contactName: `压测织女${i}`, contactPhone: phone, province, city, district, detail: `手工坊测试路 ${i} 号` },
      ...(Object.keys(stockBySku).length > 0 ? { stockBySku } : {}),
    });

    // Bind openid via real auth.login so weaver.* actions work through official mini-program path
    const loginRes = await callApi("auth.login", { phone }, { app: "mp-weaver", openid });
    if (!loginRes.ok) throw new Error(`auth.login failed for ${weaverNo}: ${loginRes.message}`);

    // Issue 10 bag stickers for active synced/mp weavers
    const stickers: string[] = [];
    if (i <= 70 || (i > 80 && i <= 105)) {
      const codes = Array.from({ length: 10 }, (_, k) => `${weaverNo}-S${String(k + 1).padStart(2, "0")}`);
      await mustAdmin("admin.generateBagStickers", { weaverId: userId, batchId: `B_SIM_${weaverNo}`, codes });
      stickers.push(...codes);
    }

    // Enroll 8 weavers in hard styles via official admin.toggleStyleEnrollment
    if (i <= 8) {
      await mustAdmin("admin.toggleStyleEnrollment", { weaverId: userId, skuCode: "TZ-HARD-01", certified: true });
      await mustAdmin("admin.toggleStyleEnrollment", { weaverId: userId, skuCode: "TZ-HARD-02", certified: true });
    }

    weavers.push({ userId, weaverNo, phone, openid, pool: isLive ? "live" : "mp", syncState: doudianAddrSyncState, city, province, stickerCursor: 0, stickers });
  }

  console.log(`  Seeded 120 weavers (60 live synced, 8 pending_sync, 6 dirty, 6 paused, 40 mp), 15 styles, 16 yarns, 3 reviewers.`);
  return { weavers, reviewerTokens, styles: styleSpecs.map((s) => s.sku) };
}

// ============================================================================
// Phase B: L2 Multi-Page Real-Shaped Doudian Replay & Chaos Probes
// ============================================================================
async function runPhaseBL2WorkstationChaos(): Promise<Record<string, unknown>> {
  console.log("\n=== Phase B: L2 Multi-Page Real-Shaped Doudian JSON Replay & Chaos Probes ===");

  // Build authentic multi-page payloads matching exact real Doudian response structures observed on fxg.jinritemai.com
  const makeOrderPage = (pageNo: number, pageSize: number, total: number) => ({
    code: 0,
    total,
    data: Array.from({ length: pageSize }, (_, idx) => {
      const seq = (pageNo - 1) * pageSize + idx + 1;
      return {
        shop_order_id: `6932900000000${String(seq).padStart(6, "0")}`,
        order_status: 2,
        pay_amount: 5900,
        receiver_info: { post_receiver: `买家${seq}*`, post_tel: `138****${String(1000 + seq).slice(-4)}`, post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } } },
        product_item: [{
          item_order_id: `6932900000000${String(seq).padStart(6, "0")}`,
          product_id: seq % 10 === 0 ? "3858900000009999" : "3858900000000001",
          product_name: "爆款·奶白小兔挂件",
          merchant_sku_code: seq % 10 === 0 ? "" : "TZ-HOT-01", // 10% missing-SKU non-platform goods
          combo_num: 1,
          pay_amount: 5900,
        }],
      };
    }),
  });

  const makeAddressPage = (pageNo: number, pageSize: number, total: number) => ({
    code: 0,
    data: {
      total,
      add_address_block: false,
      list: Array.from({ length: pageSize }, (_, idx) => {
        const seq = (pageNo - 1) * pageSize + idx + 1;
        return {
          address_id: String(120000000 + seq),
          user_name: seq === 1 ? "熊熊" : `D1-ZJ26${String(100 + seq).padStart(3, "0")}-压测织女${seq}`,
          mobile: "13800138000",
          is_default: seq === 1 ? 1 : 0,
          is_send_default: seq === 2 ? 1 : 0,
        };
      }),
    },
  });

  const makeParcelPage = (pageNo: number, pageSize: number, total: number) => ({
    code: 0,
    total,
    data: {
      total,
      list: Array.from({ length: pageSize }, (_, idx) => {
        const seq = (pageNo - 1) * pageSize + idx + 1;
        return {
          trackNo: `321599000${String(seq).padStart(6, "0")}`,
          express: "yunda",
          expressName: "韵达快递",
          packageState: 1,
          collectTime: 0,
          orderList: [{ orderId: `6932900000000${String(seq).padStart(6, "0")}` }],
        };
      }),
    },
  });

  // Transport honors `paginate: true` (matching our upgraded createEgoCliTransport multi-page DOM loop)
  const createReplayTransport = (opts: {
    aftersaleMode?: "none" | "conservative_keyword" | "true_unknown";
    overFreight?: boolean;
    duplicateAddress?: boolean;
    asyncWaybillPollState?: { attempt: number; targetOrderId: string };
    productOutIdEmpty?: boolean;
    legacyOversellStock?: number;
  }): EgoBrowserTransport => ({
    async capturePassiveJson({ pageUrl, paginate }) {
      const multi = paginate === true;
      if (pageUrl.includes("/ffa/g/list")) {
        return {
          pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: 1,
          responses: [{
            url: "https://fxg.jinritemai.com/product/tproduct/list",
            status: 200,
            body: {
              data: [
                { product_id: "3858900000000001", name: "爆款·奶白小兔挂件", out_product_id: opts.productOutIdEmpty ? "" : "TZ-HOT-01", stock_num: 0, market_price: 5900, discount_price: 5900 },
                { product_id: "3858900000000099", name: "历史旧款·引流花01", out_product_id: "SKU-LEG-01", stock_num: 0, market_price: 1990, discount_price: 1990 },
                ...(opts.legacyOversellStock !== undefined
                  ? [{ product_id: "3858900000000098", name: "历史旧款·引流花02", out_product_id: "SKU-LEG-02", stock_num: opts.legacyOversellStock, market_price: 1990, discount_price: 1990 }]
                  : []),
              ],
            },
          }],
        };
      }
      if (pageUrl.includes("/morder/order/list")) {
        const responses = !multi
          ? [{ url: "https://fxg.jinritemai.com/api/order/searchlist?page=0&pageSize=10", status: 200, body: makeOrderPage(1, 10, 60) }]
          : Array.from({ length: 6 }, (_, p) => ({ url: `https://fxg.jinritemai.com/api/order/searchlist?page=${p}&pageSize=10`, status: 200, body: makeOrderPage(p + 1, 10, 60) }));
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: responses.length, responses };
      }
      if (pageUrl.includes("aftersale") || pageUrl.includes("after_sale")) {
        const list =
          opts.aftersaleMode === "conservative_keyword"
            ? [{ order_info: { shop_order_id: "6932900000000000001" }, after_sale_info: { aftersale_id: "AS_CONS_1", after_sale_status_desc: "平台介入处理中" } }]
            : opts.aftersaleMode === "true_unknown"
              ? [{ order_info: { shop_order_id: "6932900000000000001" }, after_sale_info: { aftersale_id: "AS_UNK_1", after_sale_status_desc: "平台新发明的未知仲裁态XYZ" } }]
              : [];
        return {
          pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: 1,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: list } } }],
        };
      }
      if (pageUrl.includes("/shopuser/tshopuser") || pageUrl.includes("address")) {
        const responses = !multi
          ? [{ url: "https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=1&size=10", status: 200, body: makeAddressPage(1, 10, 50) }]
          : Array.from({ length: 5 }, (_, p) => ({ url: `https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=${p + 1}&size=10`, status: 200, body: makeAddressPage(p + 1, 10, 50) }));
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: responses.length, responses };
      }
      if (pageUrl.includes("package") || pageUrl.includes("parcel") || pageUrl.includes("onlinepost")) {
        if (opts.asyncWaybillPollState) {
          opts.asyncWaybillPollState.attempt++;
          const list = opts.asyncWaybillPollState.attempt === 1
            ? [{ trackNo: "YD_UNRELATED_001", express: "yunda", collectTime: 0, orderList: [{ orderId: "OTHER_ORDER_001" }] }]
            : [
                { trackNo: "YD_UNRELATED_001", express: "yunda", collectTime: 0, orderList: [{ orderId: "OTHER_ORDER_001" }] },
                { trackNo: "YD_EXACT_MATCH_001", express: "yunda", collectTime: 0, orderList: [{ orderId: opts.asyncWaybillPollState.targetOrderId }] },
              ];
          return {
            pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: 1,
            responses: [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList?page=1", status: 200, body: { data: { list } } }],
          };
        }
        const responses = !multi
          ? [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList?page=1&size=10", status: 200, body: makeParcelPage(1, 10, 40) }]
          : Array.from({ length: 4 }, (_, p) => ({ url: `https://fxg.jinritemai.com/shopuser/power/getPackageList?page=${p + 1}&size=10`, status: 200, body: makeParcelPage(p + 1, 10, 40) }));
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: responses.length, responses };
      }
      if (pageUrl.includes("settlement") || pageUrl.includes("bill")) {
        return {
          pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured: 2,
          responses: [
            {
              url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList?page=1",
              status: 200,
              body: { data: { list: [{ id: "sb1", logisticsNo: "321599000000001", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" }] } },
            },
            {
              url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList?page=2",
              status: 200,
              body: { data: { list: [{ id: "sb2", logisticsNo: "321599000000001", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8" }] } },
            },
          ],
        };
      }
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeCloneListing() {
      return {
        ok: true,
        mode: "SaveDraft",
        readback: { title: "测试", skuCodes: ["TZ-HOT-01"], pricesFen: [5900], stocks: [5] },
        checkPassed: true,
        checkMessages: [],
      };
    },
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) {
      const prev = skuCode === "SKU-LEG-02" && opts.legacyOversellStock !== undefined ? opts.legacyOversellStock : 0;
      return { ok: true, skuCode, productId, previousStock: prev, readbackStock: targetStock };
    },
    async executeOnlinePostGroup({ input }) {
      const snap = {
        selectedOrderIds: input.targetOrderIds,
        matchedAddressOptions: opts.duplicateAddress
          ? [`D1-${input.weaverNo}-甲`, `D1-${input.weaverNo}-重复`]
          : [`D1-${input.weaverNo}-压测织女`],
        duplicateAddressDetected: Boolean(opts.duplicateAddress),
        verifiedUniqueAddressCount: opts.duplicateAddress ? 2 : 1,
        selectedAddressText: `D1-${input.weaverNo}-压测织女`,
        selectedCarrierText: "韵达快递",
        estimatedFreightFen: opts.overFreight ? 950 : 350,
        perPackageFreightFen: [opts.overFreight ? 950 : 350],
        blockingAlerts: [],
        rowRefundedOrderIds: [],
      };
      return {
        ok: true,
        firstSnapshot: snap,
        secondSnapshot: snap,
        submitted: input.mode === "full_auto" && !opts.overFreight && !opts.duplicateAddress,
        capturedTrackingNos: opts.asyncWaybillPollState ? [] : ["321599988877766"],
      };
    },
    async executeAddressModalPrefill() { return { ok: true, readyForSmsInput: true }; },
  });

  const cloudClient: WorkstationCloudClient = {
    async invoke<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      return mustAdmin<T>(action, payload);
    },
  };

  // Probe L2-1 (P0-1): Multi-page passive capture across 60 orders / 50 addresses / 40 parcels / cross-page bills
  const wsStatePath = path.join(DATA_DIR, "workstation-state.json");
  const ws1 = createWorkstationServer({
    transport: createReplayTransport({ productOutIdEmpty: true }),
    cloudClient,
    statePath: wsStatePath,
    waybillRetryDelaysMs: [0, 0],
  });
  ws1.engine.updateConfig({
    cloudEndpointUrl: "https://example-cloud.tcloudbase.com/wxtz-api",
    cloudAdminToken: "jwt_test_123",
    deviceRefreshToken: "ref_test_456",
    autopilotMode: "full_auto",
  });
  const sweepFull = await ws1.engine.runReadonlySixPageSweep();
  const l2Results: Record<string, unknown> = {
    multiPageSweep: {
      ordersCaptured: sweepFull.ordersCount,
      expectedTotalOrders: 54,
      addressesCaptured: sweepFull.addressBook.addresses.length,
      reportedNormalAddressCount: sweepFull.addressBook.normalAddressCount,
      parcelsCaptured: sweepFull.parcelsCount,
      expectedTotalParcels: 40,
      billsMerged: sweepFull.billsCount,
    },
  };
  if (sweepFull.ordersCount !== 54) {
    flagAnomaly("P0", "L2-Pagination", "订单列表多页旁路采集数量不匹配", `期望 54 单，实得 ${sweepFull.ordersCount} 单`, l2Results.multiPageSweep);
  }
  if (sweepFull.addressBook.addresses.length !== 50 || sweepFull.addressBook.normalAddressCount !== 50) {
    flagAnomaly("P0", "L2-Pagination", "地址库多页旁路采集数量不匹配", `期望 50 条 (normalAddressCount=50)，实得 ${sweepFull.addressBook.addresses.length} / ${sweepFull.addressBook.normalAddressCount}`, l2Results.multiPageSweep);
  }
  if (sweepFull.parcelsCount !== 40) {
    flagAnomaly("P0", "L2-Pagination", "包裹中心多页旁路采集数量不匹配", `期望 40 条，实得 ${sweepFull.parcelsCount} 条`, l2Results.multiPageSweep);
  }

  // Probe L2-2 (P0-2): 3-lock delete on page-3 address (#25) PASSES, while default return address 熊熊 BLOCKS
  const delPage3 = await ws1.engine.prepareWeaverAddressSync({
    kind: "verify_delete_3locks",
    weaverNo: "ZJ26125",
    inFlightPackageCount: 0,
  });
  const delDefault = await ws1.engine.prepareWeaverAddressSync({
    kind: "verify_delete_3locks",
    weaverNo: "熊熊",
    inFlightPackageCount: 0,
  });
  l2Results.deleteLockOnPage3Address = delPage3;
  l2Results.deleteLockOnDefaultAddress = delDefault;
  if (!delPage3.safeToDelete) {
    flagAnomaly("P0", "L2-AddressLock", "第3页织女地址 ZJ26125 在3锁删址中被误拒", delPage3.blockReason ?? "未命中", delPage3);
  }
  if (delDefault.safeToDelete) {
    flagAnomaly("P0", "L2-AddressLock", "默认退货地址「熊熊」竟通过了3锁删址检查", "Lock 2 失效", delDefault);
  }

  // Probe L2-3 (P0-3, P0-4 & P1-3): Full workstation restart -> config, learnedProductIdBySku & stock whitelist survive!
  const ws2 = createWorkstationServer({
    transport: createReplayTransport({ productOutIdEmpty: true, legacyOversellStock: 999 }),
    cloudClient,
    statePath: wsStatePath,
    waybillRetryDelaysMs: [0, 0],
  });
  const snap2 = ws2.engine.getSnapshot();
  l2Results.configSurvivesRestart =
    snap2.config.cloudEndpointUrl === "https://example-cloud.tcloudbase.com/wxtz-api" &&
    snap2.config.hasCloudToken &&
    snap2.config.hasDeviceRefreshToken &&
    snap2.config.autopilotMode === "full_auto";
  if (!l2Results.configSurvivesRestart) {
    flagAnomaly("P1", "L2-Persistence", "工作站重启后云端地址、凭证或模式丢失", JSON.stringify(snap2.config));
  }

  const stockAfterRestart = await ws2.engine.runSafeStockCruise();
  l2Results.stockSyncAfterRestart = stockAfterRestart.details;
  const hotUpdated = stockAfterRestart.details.find((d) => d.skuCode === "TZ-HOT-01")?.action === "updated";
  const legRestocked = stockAfterRestart.details.find((d) => d.skuCode === "SKU-LEG-01")?.action === "updated";
  const leg2Decreased = stockAfterRestart.details.find((d) => d.skuCode === "SKU-LEG-02")?.action === "updated";
  if (!hotUpdated) {
    flagAnomaly("P0", "L2-StockSync", "工作站重启后白名单爆款 TZ-HOT-01 未通过持久化 productId 完成免审改库存", JSON.stringify(stockAfterRestart.details));
  }
  if (legRestocked) {
    flagAnomaly("P0", "L2-StockSync", "已售罄历史旧款 SKU-LEG-01 被免审自动从 0 补货上架", "autoSyncDoudianStock 白名单未拦住", stockAfterRestart.details);
  }
  if (!leg2Decreased) {
    flagAnomaly("P0", "L2-StockSync", "非白名单旧款 SKU-LEG-02 超卖在架 999 件未触发应急下调", "非白名单款式仍必须允许防超卖下调", stockAfterRestart.details);
  }

  // Probe L2-4: Aftersale Fail-Closed (both conservative keyword AND truly unrecognized status)
  const consDriver = new DoudianEgoCdpDriver({
    transport: createReplayTransport({ aftersaleMode: "conservative_keyword" }),
  });
  const consPull = await consDriver.pullOrdersAndAftersales();
  l2Results.conservativeAftersaleMapped = consPull.aftersalesCount === 1;
  if (consPull.aftersalesCount !== 1) {
    flagAnomaly("P0", "L2-Chaos", "含「仲裁」关键词的保守售后状态未被归入拦退列表", JSON.stringify(consPull));
  }

  const failClosedDriver = new DoudianEgoCdpDriver({
    transport: createReplayTransport({ aftersaleMode: "true_unknown" }),
  });
  let failClosedBlocked = false;
  try {
    await failClosedDriver.pullOrdersAndAftersales();
  } catch (e) {
    failClosedBlocked = /Fail-Closed|未识别/.test(String(e));
  }
  l2Results.unrecognizedAftersaleFailClosed = failClosedBlocked;
  if (!failClosedBlocked) {
    flagAnomaly("P0", "L2-Chaos", "完全未知的售后状态未触发 Fail-Closed 中止", "可能漏拦退单");
  }

  // Probe L2-5 (P1-5): Async waybill verification ignores unrelated parcels and verifies exact targetOrderId
  const pollState = { attempt: 0, targetOrderId: "6932900000000000001" };
  const fakeQueueCloud: WorkstationCloudClient = {
    async invoke<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      if (action === "admin.listDoudianDispatchQueue") {
        return {
          groups: [{
            weaverId: "usr_sim_w_001",
            weaverNo: "ZJ26101",
            doudianAddressAlias: "D1-ZJ26101-压测织女001",
            packageCount: 1,
            unscheduledPackageCount: 1,
            commaOrderIds: "6932900000000000001",
            unscheduledCommaOrderIds: "6932900000000000001",
            riskLevel: "normal",
            packages: [],
          }],
        } as unknown as T;
      }
      if (action === "admin.importDouyinLogistics") {
        return { pickupScheduledUpdated: Array.isArray(payload.rows) ? payload.rows.length : 0, shippedUpdated: 0, signedUpdated: 0 } as unknown as T;
      }
      return mustAdmin<T>(action, payload);
    },
  };
  const asyncDriver = new DoudianEgoCdpDriver({
    transport: createReplayTransport({ asyncWaybillPollState: pollState }),
    cloud: fakeQueueCloud,
    waybillRetryDelaysMs: [0, 0],
  });
  const asyncWave = await asyncDriver.executeDispatchWave({ mode: "full_auto", singleWeaverId: "usr_sim_w_001" });
  l2Results.asyncWaybillVerify = { pollAttempts: pollState.attempt, capturedWaybills: asyncWave.capturedWaybills, trackingNos: asyncWave.details?.[0]?.trackingNos };
  if (pollState.attempt !== 2 || asyncWave.capturedWaybills !== 1 || asyncWave.details?.[0]?.trackingNos?.[0] !== "YD_EXACT_MATCH_001") {
    flagAnomaly("P1", "L2-AsyncWaybill", "发后异步运单回补未按目标订单精准核验", JSON.stringify(l2Results.asyncWaybillVerify));
  }

  console.log("  Phase B L2 probes completed.");
  return l2Results;
}

// ============================================================================
// Phase C: L1 14-Day 600-Order Compressed Production Lifecycle
// ============================================================================
async function runPhaseC14DaySim(weavers: SimWeaver[], reviewerTokens: string[]) {
  console.log("\n=== Phase C: L1 14-Day 600-Order Full Lifecycle Stress Test ===");
  const weaverById = new Map(weavers.map((w) => [w.userId, w]));
  const hotSkus = ["TZ-HOT-01", "TZ-HOT-02", "TZ-HOT-03"];
  const regSkus = ["TZ-REG-01", "TZ-REG-02", "TZ-REG-03", "TZ-REG-04", "TZ-REG-05", "TZ-REG-06", "TZ-REG-07", "TZ-REG-08"];
  const hardSkus = ["TZ-HARD-01", "TZ-HARD-02"];
  const buyerCities = [["浙江省", "杭州市"], ["江苏省", "苏州市"], ["上海市", "上海市"], ["广东省", "广州市"], ["北京市", "北京市"], ["四川省", "成都市"]];

  let orderSeq = 0;
  const allDouyinExtIds: string[] = [];
  const priceBySku: Record<string, number> = {
    "TZ-HOT-01": 5900, "TZ-HOT-02": 4900, "TZ-HOT-03": 6500,
    "TZ-REG-01": 6800, "TZ-REG-02": 6600, "TZ-REG-03": 7200, "TZ-REG-04": 7800,
    "TZ-REG-05": 7500, "TZ-REG-06": 5400, "TZ-REG-07": 6800, "TZ-REG-08": 8200,
    "TZ-HARD-01": 16800, "TZ-HARD-02": 15800,
  };

  function makeDouyinBatch(count: number, opts: { day: number; includeMerges?: boolean; includeHard?: boolean; includeUrgent?: boolean }) {
    const rows: any[] = [];
    for (let i = 0; i < count; i++) {
      orderSeq++;
      const r = rand();
      const sku = opts.includeHard && i < 12
        ? pick(hardSkus)
        : r < 0.70 ? pick(hotSkus) : pick(regSkus);
      const [province, city] = pick(buyerCities);
      // 8% same-buyer multi-order merges
      const isMerge = opts.includeMerges && i > 0 && i % 12 === 0;
      const buyerTag = isMerge ? `MERGE_${opts.day}_${Math.floor(i / 12)}` : `B_${orderSeq}`;
      const extId = `DY_SIM_D${opts.day}_${String(orderSeq).padStart(4, "0")}`;
      allDouyinExtIds.push(extId);
      rows.push({
        externalOrderId: extId,
        skuCode: sku,
        qty: r > 0.92 ? 2 : 1,
        paidFen: priceBySku[sku] ?? 5900,
        province,
        city,
        maskedName: `客_${buyerTag}*`,
        maskedPhone: `138****${String(1000 + (isMerge ? Math.floor(i / 12) : orderSeq)).slice(-4)}`,
        ...(opts.includeUrgent && i % 20 === 0 ? { promisedShipDeadlineAt: Date.now() + 18 * HOUR_MS } : {}),
      });
    }
    return rows;
  }

  // Helper: advance weavers through offered -> making/awaiting_seal -> photo_review -> awaiting_seal -> ready_to_ship
  let totalOffersAccepted = 0;
  let totalOffersDeclined = 0;
  let totalQcPassed = 0;
  let totalQcRejected = 0;
  let totalSealed = 0;
  let totalShipped = 0;
  let totalSigned = 0;
  let totalYarnClaims = 0;
  let hardStyleAssignedCount = 0;
  let hardStyleManualHoldCount = 0;

  async function processProductionWave(opts: { declineRate: number; rejectRate: number; maxProcess: number; leaveSomeStalled?: number; rounds?: number }) {
    const rounds = opts.rounds ?? 2;
    let firstSubmitErr = "";
    let firstSealErr = "";

    // 1. Respond to pending offers
    const db0 = await readDbSnapshot();
    let processed = 0;
    for (const p of db0.orderPackages ?? []) {
      if (processed >= opts.maxProcess) break;
      if (p.status !== "offered" || !p.assignedWeaverId) continue;
      const w = weaverById.get(p.assignedWeaverId);
      if (!w) continue;
      const decline = rand() < opts.declineRate;
      const res = await callApi("weaver.respondOffer", {
        packageId: p._id, decision: decline ? "reject" : "accept", yarnAvailabilityConfirmed: true,
      }, { app: "mp-weaver", openid: w.openid });
      if (res.ok) {
        if (decline) totalOffersDeclined++;
        else totalOffersAccepted++;
        processed++;
      }
    }

    let stalledLeft = opts.leaveSomeStalled ?? 0;
    for (let round = 0; round < rounds; round++) {
      // 2. Submit finished work for making queue-head packages (test both 1-step skip seal & 2-step skip -> awaiting_seal)
      const db2 = await readDbSnapshot();
      let skipIdx = 0;
      for (const p of db2.orderPackages ?? []) {
        if (p.status !== "making" || !p.assignedWeaverId) continue;
        if (p.queueSeq && p.queueSeq > 1) continue;
        if (stalledLeft > 0) { stalledLeft--; continue; }
        const w = weaverById.get(p.assignedWeaverId);
        if (!w) continue;
        const isSkip = p.reviewMode === "skip";
        const useOneStepSeal = isSkip && (skipIdx++ % 2 === 0);
        const exemptCode = useOneStepSeal && w.stickerCursor < w.stickers.length ? w.stickers[w.stickerCursor++] : undefined;
        const res = await callApi("weaver.submitFinishedWork", {
          packageId: p._id,
          photoSlots: {
            frontOnScaleCard: `cloud://wxtz-sim/${p._id}_r${round}_front.jpg`,
            sidePlumpness: `cloud://wxtz-sim/${p._id}_r${round}_side.jpg`,
          },
          ...(useOneStepSeal && exemptCode ? { bagStickerCode: exemptCode, sealedPhotoFileId: `cloud://wxtz-sim/${p._id}_exempt_sealed.jpg` } : {}),
        }, { app: "mp-weaver", openid: w.openid, silent: true });
        if (res.ok && useOneStepSeal && exemptCode) totalSealed++;
        if (!res.ok && !firstSubmitErr) firstSubmitErr = `${res.code}: ${res.message}`;
      }

      // 3. Blind QC review for pending photoReviews
      const db3 = await readDbSnapshot();
      const pendingRevs = (db3.photoReviews ?? []).filter((r: any) => r.status === "pending" && r.scene === "shipment_qc");
      for (let i = 0; i < pendingRevs.length; i++) {
        const rev = pendingRevs[i];
        const token = reviewerTokens[i % reviewerTokens.length]!;
        const verdict = rand() < opts.rejectRate ? "reject" : (i % 2 === 0 ? "exquisite" : "pass");
        const dec = await callApi("reviewer.decide", {
          reviewId: rev._id,
          verdict,
          dwellMs: 2400 + (i % 5) * 300,
          partTags: verdict === "reject" ? ["收口线头"] : [],
        }, { app: "mp-weaver", openid: `oid_rev_sim_0${(i % 3) + 1}`, reviewerToken: token, silent: true });
        if (dec.ok) {
          if (verdict === "reject") totalQcRejected++;
          else totalQcPassed++;
        }
      }

      // 4. Seal awaiting_seal packages
      const db4 = await readDbSnapshot();
      for (const p of db4.orderPackages ?? []) {
        if (p.status !== "awaiting_seal" || !p.assignedWeaverId) continue;
        const w = weaverById.get(p.assignedWeaverId);
        if (!w || w.stickerCursor >= w.stickers.length) continue;
        const code = w.stickers[w.stickerCursor++]!;
        const seal = await callApi("weaver.sealAndSubmit", {
          packageId: p._id, bagStickerCode: code, sealedPhotoFileId: `cloud://wxtz-sim/${p._id}_sealed.jpg`,
        }, { app: "mp-weaver", openid: w.openid, silent: true });
        if (seal.ok) totalSealed++;
        else if (!firstSealErr) firstSealErr = `${seal.code}: ${seal.message}`;
      }
    }
    if (firstSubmitErr || firstSealErr) {
      console.log(`    [prod-wave sample err] submit=${firstSubmitErr || "none"} | seal=${firstSealErr || "none"}`);
    }
  }

  async function auditInvariants(dayLabel: string, nowMs: number) {
    const db = await readDbSnapshot();
    const pkgs = db.orderPackages ?? [];
    const users = db.users ?? [];
    const userMap = new Map(users.map((u: any) => [u._id, u]));
    const stocks = db.weaverStock ?? [];
    const shipments = db.shipments ?? [];
    const entries = db.ledgerEntries ?? [];
    const accounts = db.weaverAccounts ?? [];

    // 1. Check live/mp & dirty isolation on Douyin packages
    let isolationViolations = 0;
    for (const p of pkgs) {
      if (p.channel !== "douyin_online" || !p.assignedWeaverId) continue;
      if (["cancelled_full", "settled"].includes(p.status)) continue;
      const u = userMap.get(p.assignedWeaverId);
      if (!u) continue;
      if (u.pool !== "live") isolationViolations++;
      if (["offered"].includes(p.status) && u.doudianAddrSyncState !== "synced") isolationViolations++;
    }
    if (isolationViolations > 0) {
      flagAnomaly("P0", dayLabel, "抖店订单池隔离或地址态约束被突破", `发现 ${isolationViolations} 笔抖店包裹被派给非 live 池或未同步地址织女`);
    }

    // 2. Check no negative weaver account balance or yarn pool overdraft
    const negAccounts = accounts.filter((a: any) => (a.craftFeeBalanceFen ?? 0) < 0 || (a.yarnPoolBalanceFen ?? 0) < 0);
    if (negAccounts.length > 0) {
      flagAnomaly("P0", dayLabel, "织女账户或毛线池出现负余额透支", `${negAccounts.length} 个账户余额 < 0`, negAccounts.slice(0, 3));
    }

    // 3. Check double-entry ledger balance (debit === credit per entry or overall)
    let debitSum = 0;
    let creditSum = 0;
    for (const e of entries) {
      if (e.direction === "debit") debitSum += Number(e.amountFen || 0);
      else if (e.direction === "credit") creditSum += Number(e.amountFen || 0);
      // Also check line-based ledger entries if present
      if (Array.isArray(e.lines)) {
        for (const l of e.lines) {
          if (l.side === "debit") debitSum += Number(l.amountFen || 0);
          else if (l.side === "credit") creditSum += Number(l.amountFen || 0);
        }
      }
    }
    if (debitSum !== creditSum) {
      flagAnomaly("P0", dayLabel, "复式记账借贷不平", `debit=${debitSum}, credit=${creditSum}`);
    }

    // 4. Check ZERO premature accrual on pickup_scheduled packages
    const shipByPkg = new Map(shipments.map((s: any) => [s.packageId, s]));
    const accruedPkgIds = new Set(
      entries
        .map((e: any) => String(e.idempotencyKey || e._id || ""))
        .filter((k) => k.startsWith("accrue:"))
        .map((k) => k.slice("accrue:".length)),
    );
    let prematureAccruals = 0;
    for (const p of pkgs) {
      const sh = shipByPkg.get(p._id);
      if (sh?.status === "pickup_scheduled" && accruedPkgIds.has(p._id)) prematureAccruals++;
    }
    if (prematureAccruals > 0) {
      flagAnomaly("P0", dayLabel, "未实揽 pickup_scheduled 包裹发生提前入账计提", `prematureAccruals=${prematureAccruals}`);
    }

    // 5. Check stock conservation (no negative availableQty / reservedQty)
    const badStock = stocks.filter((s: any) => (s.availableQty ?? 0) < 0 || (s.reservedQty ?? 0) < 0);
    if (badStock.length > 0) {
      flagAnomaly("P0", dayLabel, "织女现货库存出现负数", `${badStock.length} 条库存异常`, badStock.slice(0, 3));
    }

    const byStatus: Record<string, number> = {};
    for (const p of pkgs) byStatus[p.status] = (byStatus[p.status] ?? 0) + 1;
    checkpoints.push({
      day: dayLabel,
      nowIso: new Date(nowMs).toISOString(),
      totalPackages: pkgs.length,
      byStatus,
      ledgerEntries: entries.length,
      weaverAccounts: accounts.length,
    });
  }

  // ---- Day 1-2: Flash Sale Surge (200 Douyin + 40 MP = 240 orders) inside 10:00 CST dispatch window ----
  let simNow = await alignClockTo10amCst();
  console.log(`  [Day 1-2] Flash-sale surge at ${new Date(simNow + 8 * HOUR_MS).toISOString().slice(0, 16)} CST: 200 Douyin + 40 MP + 20x concurrency storm`);
  const batchD1 = makeDouyinBatch(120, { day: 1, includeMerges: true, includeHard: true, includeUrgent: true });
  const cD1 = await mustAdmin("admin.commitDouyinCsv", {
    orderRows: batchD1, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true,
  });
  console.log("    Day 1 commitDouyinCsv(120):", JSON.stringify({ created: cD1.createdPackages, merged: cD1.mergedOrders, autoDispatched: cD1.autoDispatchedCount }));

  // Verify single-tick >100 drain (P1-1) & TZ-HARD-01/02 assignment (P1-4)
  await mustAdmin("cron.dispatchTick", {});
  const dbAfterD1 = await readDbSnapshot();
  const hardPkgs = (dbAfterD1.orderPackages ?? []).filter((p: any) => p.itemsSnapshot?.some((it: any) => String(it.skuCode).startsWith("TZ-HARD-")));
  hardStyleAssignedCount = hardPkgs.filter((p: any) => Boolean(p.assignedWeaverId)).length;
  hardStyleManualHoldCount = hardPkgs.filter((p: any) => !p.assignedWeaverId).length;
  console.log(`    Hard-style TZ-HARD check: total=${hardPkgs.length}, assigned=${hardStyleAssignedCount}, unassigned=${hardStyleManualHoldCount}`);
  if (hardPkgs.length > 0 && hardStyleAssignedCount === 0) {
    flagAnomaly(
      "P0",
      "Day1-Enrollment",
      "已通过 admin.toggleStyleEnrollment 认证的 8 名织女零人接到 TZ-HARD 难款派单",
      `${hardPkgs.length} 笔 TZ-HARD 订单全卡在 ${hardPkgs[0]?.status}（assigned=0）— styleEnrollments 写入 _id 前缀与派单查询不一致`,
      { sampleEnrollmentIds: (dbAfterD1.styleEnrollments ?? []).slice(0, 3).map((e: any) => e._id), samplePkg: hardPkgs[0]?._id, status: hardPkgs[0]?.status },
    );
  }
  if (cD1.createdPackages > 100 && Number(cD1.autoDispatchedCount ?? 0) <= 100) {
    flagAnomaly("P1", "Day1-DispatchCap", "单次派单 tick 仍被 100 笔截断", `created=${cD1.createdPackages}, autoDispatched=${cD1.autoDispatchedCount}`);
  }

  // Concurrency storm: 20 concurrent calls (10 duplicate commits + 10 dispatchTicks)
  const dupSlice = batchD1.slice(0, 10);
  const stormRes = await Promise.all([
    ...Array.from({ length: 10 }, () => callApi("admin.commitDouyinCsv", { orderRows: dupSlice, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: Date.now() - 1000 }, { admin: true, silent: true })),
    ...Array.from({ length: 10 }, () => callApi("cron.dispatchTick", {}, { admin: true, silent: true })),
  ]);
  const dupCreatedSum = stormRes.slice(0, 10).reduce((s, r) => s + Number(r.data?.createdPackages ?? 0), 0);
  const stormFailures = stormRes.filter((r) => !r.ok).length;
  console.log(`    Concurrency storm (20x): duplicateCreated=${dupCreatedSum}, failedCalls=${stormFailures}`);
  if (dupCreatedSum > 0) {
    flagAnomaly("P0", "Day1-Concurrency", "20并发重复提交产生重复订单包裹", `dupCreatedSum=${dupCreatedSum}`);
  }
  if (stormFailures > 0) {
    flagAnomaly("P1", "Day1-Concurrency", "20并发请求出现失败响应", `failedCalls=${stormFailures}`, stormRes.filter((r) => !r.ok).slice(0, 3));
  }

  // 40 MP buyer orders (28 MTO + 12 ready-stock matching exact seeded inventory) + oversell probe on #13
  const buyerOpenid = "oid_sim_buyer_01";
  await callApi("auth.login", { phone: "13988887777" }, { app: "mp-buyer", openid: buyerOpenid });
  const addrRes = await callApi("buyer.saveAddress", {
    contactName: "压测买家", contactPhone: "13988887777", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路100号", isDefault: true,
  }, { app: "mp-buyer", openid: buyerOpenid });
  const buyerAddrId = addrRes.data?._id;
  let mpOrdersCreated = 0;
  let firstMpErr = "";
  for (let i = 0; i < 40; i++) {
    const prodId = i < 12 ? "prod_sim_tz-hot-02_rdy" : "prod_sim_tz-hot-01_mto";
    const ord = await callApi("buyer.createOrder", { productId: prodId, receiverAddrId: buyerAddrId, qty: 1 }, { app: "mp-buyer", openid: buyerOpenid, silent: true });
    const createdOrderId = ord.data?.order?._id ?? ord.data?.orderId;
    if (ord.ok && createdOrderId) {
      mpOrdersCreated++;
      await fetch(`${BASE_URL}/__dev/simulate-wxpay`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId: createdOrderId }),
      });
    } else if (!firstMpErr) {
      firstMpErr = `${ord.code}: ${ord.message}`;
    }
  }
  // Probe #13 ready-stock oversell guard: MUST fail with INSUFFICIENT_STOCK
  const oversellProbe = await callApi("buyer.createOrder", { productId: "prod_sim_tz-hot-02_rdy", receiverAddrId: buyerAddrId, qty: 1 }, { app: "mp-buyer", openid: buyerOpenid, silent: true });
  if (oversellProbe.ok) {
    flagAnomaly("P0", "Day1-MPBuyer", "现货库存耗尽后仍允许超卖下单", "12 件现货卖空后第 13 单未被拦截");
  }
  console.log(`    MP buyer orders created & paid: ${mpOrdersCreated}/40 (oversell #13 blocked=${!oversellProbe.ok})${firstMpErr ? ` (sample err: ${firstMpErr})` : ""}`);
  if (mpOrdersCreated < 40) {
    flagAnomaly("P1", "Day1-MPBuyer", "小程序买家连续下单部分受阻", `仅成功 ${mpOrdersCreated}/40 笔（${firstMpErr}）`);
  }

  // Day 1 active weavers respond to offers promptly before advancing 24h (prevents 3x offer-timeout 7d auto-pause!)
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.05, rejectRate: 0.10, maxProcess: 200, leaveSomeStalled: 4, rounds: 2 });

  // Day 2: +80 Douyin orders + production wave
  simNow = await advanceTime(DAY_MS);
  const batchD2 = makeDouyinBatch(80, { day: 2, includeMerges: true, includeUrgent: true });
  await mustAdmin("admin.commitDouyinCsv", { orderRows: batchD2, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true });
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.05, rejectRate: 0.10, maxProcess: 260, leaveSomeStalled: 4, rounds: 3 });
  await auditInvariants("Day 2", simNow);

  // ---- Day 3-4: +160 orders + 60 Refunds across 6 states + 4 dirty address mutations + stalls ----
  console.log("  [Day 3-4] +160 orders, 60 refunds across 6 states, 4 dirty-address mutations, 30h stall watchdog");
  simNow = await advanceTime(DAY_MS);
  const batchD3 = makeDouyinBatch(160, { day: 3, includeMerges: true });
  // Pick 60 existing Douyin orders to refund across states
  const refundRows = allDouyinExtIds.slice(0, 60).map((oid, idx) => ({
    externalOrderId: oid,
    refundStatus: idx % 2 === 0 ? "退款中" : "退款成功",
    reason: idx % 3 === 0 ? "拍错了/不喜欢" : "等不及发货",
  }));
  const cD3 = await mustAdmin("admin.commitDouyinCsv", {
    orderRows: batchD3, refundRows, confirmZeroRefundsToday: false, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true,
  });
  console.log("    Day 3 commit(160 orders + 60 refunds):", JSON.stringify({
    created: cD3.createdPackages, cancelledPreMake: cD3.cancelledPreMake, cancelledInMake: cD3.cancelledInMake, earlyChoice: cD3.earlyRefundChoiceQueued,
  }));
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.04, rejectRate: 0.08, maxProcess: 260, leaveSomeStalled: 4, rounds: 2 });

  // Mutate 4 active weavers to dirty_addr_changed while holding in-flight packages
  for (let i = 0; i < 4; i++) {
    const w = weavers[i]!;
    await mustAdmin("admin.syncWeaverDoudianAddress", { userId: w.userId, state: "dirty_addr_changed", doudianShopId: "D1" });
    const preflight = await mustAdmin("admin.checkWeaverAddressDeletePreflight", { userId: w.userId, doudianShopId: "D1" });
    if (preflight.inFlightPackageIds.length > 0 && preflight.canDelete) {
      flagAnomaly("P0", "Day3-Lock1", "有在途包裹织女通过了删址预检 Lock1", `${w.weaverNo} inFlight=${preflight.inFlightPackageIds.length}`);
    }
  }

  // Advance 32h -> align back into daytime dispatch window so stalled packages re-dispatch cleanly
  simNow = await advanceTime(32 * HOUR_MS);
  const wd = await mustAdmin("cron.fiveMinuteWatchdog", {});
  console.log("    Day 4 fiveMinuteWatchdog (after +32h):", JSON.stringify(wd));
  simNow = await alignClockTo10amCst();
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.05, rejectRate: 0.08, maxProcess: 300, rounds: 3 });
  await auditInvariants("Day 4", simNow);

  // ---- Day 5-6: +200 orders (total ~600) + Bulk Wave Logistics (pickup_scheduled -> shipped -> signed) + Weight-Diff Bills ----
  console.log("  [Day 5-6] +200 orders (600 total), bulk pickup_scheduled -> shipped -> signed + weight-diff bills + tax-brake check");
  simNow = await advanceTime(DAY_MS);
  const batchD5 = makeDouyinBatch(200, { day: 5, includeMerges: true, includeUrgent: true });
  await mustAdmin("admin.commitDouyinCsv", { orderRows: batchD5, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true });
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.03, rejectRate: 0.05, maxProcess: 400, rounds: 3 });

  // Inspect dispatch queue & simulate bulk pickup_scheduled -> audit -> real pickup (shipped) -> sign
  const queue = await mustAdmin("admin.listDoudianDispatchQueue", {});
  const readyExtIds: Array<{ extId: string; trackingNo: string; pkgId: string }> = [];
  let tnSeq = 1;
  for (const g of queue.groups ?? []) {
    if (g.blockedReason) continue;
    for (const p of g.packages ?? []) {
      const extId = p.externalOrderIds?.[0];
      if (!extId) continue;
      readyExtIds.push({ extId, pkgId: p.packageId, trackingNo: `321588800${String(tnSeq++).padStart(6, "0")}` });
    }
  }

  if (readyExtIds.length > 0) {
    // Stage 1: pickup_scheduled ONLY (no pickedUpAtMs -> must NOT accrue)
    const imp1 = await mustAdmin("admin.importDouyinLogistics", {
      rows: readyExtIds.map((x) => ({ externalOrderId: x.extId, trackingNo: x.trackingNo, carrierCode: "yunda" })),
    });
    console.log(`    Stage 1 pickup_scheduled imported: ${imp1.pickupScheduledUpdated} (shipped=${imp1.shippedUpdated})`);
    await auditInvariants("Day 5 (pickup_scheduled)", simNow);

    // Stage 2: real pickup (+4h) -> shipped
    simNow = await advanceTime(4 * HOUR_MS);
    const imp2 = await mustAdmin("admin.importDouyinLogistics", {
      rows: readyExtIds.map((x) => ({
        externalOrderId: x.extId, trackingNo: x.trackingNo, carrierCode: "yunda", pickedUpAtMs: simNow - 30 * 60_000,
      })),
    });
    totalShipped += imp2.shippedUpdated;

    // Stage 3: Shipping bills with next-day weight surcharge diff (2nd pass overrides totalCostFen!)
    const billRows = readyExtIds.map((x, idx) => ({
      trackingNo: x.trackingNo,
      totalCostFen: idx % 3 === 0 ? 400 : 320,
      billKey: idx % 3 === 0 ? `bill_${x.trackingNo}_diff` : `bill_${x.trackingNo}_base`,
    }));
    const billRes = await mustAdmin("admin.reconcileDouyinShippingBills", { bills: billRows });
    console.log(`    Stage 2 shipped=${imp2.shippedUpdated}, billsReconciled=${billRes.updatedCount}, notFound=${billRes.notFoundTrackingNos?.length ?? 0}`);

    // Stage 4: Courier no-show auto-reship on 2 packages + courier loss claim on 1 package
    const reshipTarget = readyExtIds[0];
    if (reshipTarget) {
      const rs = await callApi("admin.recordAutoReship", {
        packageId: reshipTarget.pkgId, failedTrackingNo: reshipTarget.trackingNo, failedCarrierCode: "yunda", newTrackingNo: "ZT888899990001", newCarrierCode: "zhongtong", reason: "24h未揽件",
      }, { admin: true, silent: true });
      console.log(`    Auto-reship probe: ok=${rs.ok} ${rs.ok ? "" : rs.message}`);
    }

    // Stage 5: Real sign (+48h)
    simNow = await advanceTime(2 * DAY_MS);
    const imp3 = await mustAdmin("admin.importDouyinLogistics", {
      rows: readyExtIds.slice(2).map((x) => ({
        externalOrderId: x.extId, trackingNo: x.trackingNo, carrierCode: "yunda", pickedUpAtMs: simNow - 2 * DAY_MS, signedAtMs: simNow - HOUR_MS,
      })),
    });
    totalSigned += imp3.signedUpdated;
    console.log(`    Stage 5 signed=${imp3.signedUpdated}`);
  }

  // Test tax-brake math at 85k and 96k monthly sales
  const brake85 = computeTaxBrakeSafeStock({ baseSafeQty: 20, readyStockQty: 4, currentMonthSalesFen: 8_500_000, unitPriceFen: 5900 });
  const brake96 = computeTaxBrakeSafeStock({ baseSafeQty: 20, readyStockQty: 4, currentMonthSalesFen: 9_600_000, unitPriceFen: 5900 });
  console.log(`    Tax-brake check: @85k -> qty=${brake85.adjustedSafeQty} (${brake85.brakeLevel}); @96k -> qty=${brake96.adjustedSafeQty} (${brake96.brakeLevel})`);

  // ---- Day 7-14: Advance day by day through 7-day settlement + yarn claim + 14-day bank payout ----
  console.log("  [Day 7-14] Time-traveling through 7d settle, weekly yarn claim CSV, and 14d bank payout CSV");
  for (let d = 7; d <= 14; d++) {
    simNow = await advanceTime(DAY_MS);
    const settle = await mustAdmin("cron.dailySettleAndReconcile", {});
    if (Array.isArray(settle.mismatches) && settle.mismatches.length > 0) {
      flagAnomaly("P0", `Day ${d}-Settle`, "日终财务对账发现账目不平", `${settle.mismatches.length} 笔 mismatch`, settle.mismatches.slice(0, 3));
    }
    if (d === 9) {
      await mustAdmin("cron.dailyDueAndStockAlert", {});
      await mustAdmin("cron.weeklyGovernance", {});
    }
    await auditInvariants(`Day ${d}`, simNow);
  }

  // Day 14+1: ensure all signed packages from Day 7+ have crossed 7d settleEligibleAt and drained in ONE nightly sweep
  simNow = await advanceTime(DAY_MS);
  const finalSettle = await mustAdmin("cron.dailySettleAndReconcile", {});
  if (Array.isArray(finalSettle.mismatches) && finalSettle.mismatches.length > 0) {
    flagAnomaly("P0", "Day 15-Settle", "终轮财务对账发现账目不平", `${finalSettle.mismatches.length} 笔 mismatch`, finalSettle.mismatches.slice(0, 3));
  }
  const dbAfterFinalSettle = await readDbSnapshot();
  const overdueUnsettled = (dbAfterFinalSettle.orderPackages ?? []).filter(
    (p: any) => p.status === "signed" && typeof p.settleEligibleAt === "number" && p.settleEligibleAt <= simNow,
  );
  if (overdueUnsettled.length > 0) {
    flagAnomaly("P1", "Day 15-SettleCap", "日终结款存在到期未清零的 signed 包裹（扫批上限不足）", `overdueUnsettled=${overdueUnsettled.length}`);
  }

  // Submit weekly yarn claims from weavers who now have yarnPoolBalanceFen >= 1530 (3 skeins)
  const dbBeforeClaim = await readDbSnapshot();
  const addrByOwner = new Map<string, string>();
  for (const a of dbBeforeClaim.addresses ?? []) {
    if (a.type === "weaver_send" && !addrByOwner.has(a.ownerUserId)) addrByOwner.set(a.ownerUserId, a._id);
  }
  const eligibleAccounts = (dbBeforeClaim.weaverAccounts ?? []).filter((a: any) => (a.yarnPoolBalanceFen ?? 0) >= 1530);
  for (const acc of eligibleAccounts.slice(0, 15)) {
    const uid = acc.userId ?? acc.weaverId;
    const w = weaverById.get(uid);
    const addrId = w ? addrByOwner.get(w.userId) : undefined;
    if (!w || !addrId) continue;
    const claim = await callApi("weaver.submitYarnClaim", {
      sendAddrId: addrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }],
    }, { app: "mp-weaver", openid: w.openid, silent: true });
    if (claim.ok) totalYarnClaims++;
  }
  if (eligibleAccounts.length > 0 && totalYarnClaims === 0) {
    flagAnomaly("P1", "Day15-YarnClaim", "有可兑毛线织女但周度毛线申领全部失败", `eligible=${eligibleAccounts.length}, claimed=0`);
  }

  // Export supplier yarn CSV + 14-day bank payout CSV + confirmBankPayoutPaid -> full ledger roundtrip
  const dbAfterClaim = await readDbSnapshot();
  const claimWeekKey = dbAfterClaim.yarnClaims?.[0]?.weekKey;
  let yarnCsvResult: any = null;
  if (claimWeekKey) {
    yarnCsvResult = await callApi("admin.exportSupplierYarnCsv", { weekKey: claimWeekKey }, { admin: true, silent: true });
  }
  const bankCsvResult = await callApi("admin.exportBankPayoutCsv", { excelSafeBankCard: true }, { admin: true, silent: true });
  let bankPaidOk = false;
  if (bankCsvResult.ok && bankCsvResult.data?.batchId) {
    const confirmPaid = await callApi("admin.confirmBankPayoutPaid", { batchId: bankCsvResult.data.batchId }, { admin: true, silent: true });
    bankPaidOk = Boolean(confirmPaid.ok);
    if (!bankPaidOk) {
      flagAnomaly("P0", "Day14-Payout", "确认工资批次打款落账失败", confirmPaid.message ?? "unknown");
    }
    const postPayRec = await mustAdmin("cron.dailySettleAndReconcile", {});
    if (Array.isArray(postPayRec.mismatches) && postPayRec.mismatches.length > 0) {
      flagAnomaly("P0", "Day14-PostPayReconcile", "工资核销后复式账本借贷失衡", `${postPayRec.mismatches.length} mismatches`);
    }
  }
  if (totalShipped === 0 || totalSigned === 0) {
    flagAnomaly("P1", "Day5-Logistics", "模拟流水线未跑通大批量实揽与签收", `shipped=${totalShipped}, signed=${totalSigned}`);
  }
  if (!bankCsvResult.ok || Number(bankCsvResult.data?.payeeCount ?? 0) === 0) {
    flagAnomaly("P1", "Day14-Payout", "14天周期未产生可结款工资批次", JSON.stringify(bankCsvResult));
  }

  // Heavy-read Admin endpoint latency benchmark under full 600-order + 120-weaver DB
  console.log("  [Read Bench] Measuring heavy Admin read endpoints under 600-order / 120-weaver DB (10 iterations each)");
  for (let i = 0; i < 10; i++) {
    await mustAdmin("admin.overview", {});
    await mustAdmin("admin.listWeavers", {});
    await mustAdmin("admin.listDoudianDispatchQueue", {});
    await mustAdmin("admin.liveSafeStockPlan", {});
    await mustAdmin("admin.getAnalyticsSummary", {});
    await mustAdmin("admin.listCatalogStudioAssets", {});
  }

  const finalDb = await readDbSnapshot();
  const pkgStatusCounts: Record<string, number> = {};
  for (const p of finalDb.orderPackages ?? []) {
    pkgStatusCounts[p.status] = (pkgStatusCounts[p.status] ?? 0) + 1;
  }

  return {
    totalOrdersIngested: allDouyinExtIds.length + mpOrdersCreated,
    douyinOrders: allDouyinExtIds.length,
    mpOrders: mpOrdersCreated,
    totalPackagesInDb: (finalDb.orderPackages ?? []).length,
    pkgStatusCounts,
    hardStyleCheck: { totalHardPkgs: hardPkgs.length, assigned: hardStyleAssignedCount, pendingOrHold: hardStyleManualHoldCount },
    productionFlow: { totalOffersAccepted, totalOffersDeclined, totalQcPassed, totalQcRejected, totalSealed, totalShipped, totalSigned },
    finance: {
      eligibleYarnPoolWeavers: eligibleAccounts.length,
      totalYarnClaims,
      yarnCsvExportOk: Boolean(yarnCsvResult?.ok),
      yarnCsvClaimCount: yarnCsvResult?.data?.exportedClaimCount ?? 0,
      bankPayoutExportOk: Boolean(bankCsvResult?.ok),
      bankPayoutConfirmedPaid: bankPaidOk,
      bankPayoutPayees: bankCsvResult?.data?.payeeCount ?? 0,
      bankPayoutTotalFen: bankCsvResult?.data?.totalAmountFen ?? 0,
      ledgerEntryCount: (finalDb.ledgerEntries ?? []).length,
    },
    taxBrake: { at85k: brake85, at96k: brake96 },
    dbFileSizeKb: Number((fs.statSync(path.join(DATA_DIR, "db.json")).size / 1024).toFixed(1)),
  };
}

// ============================================================================
// Main Orchestrator
// ============================================================================
let serverProc: ChildProcess | null = null;
try {
  console.log(`Starting isolated production simulation server on ${BASE_URL} (dataDir=${DATA_DIR})...`);
  serverProc = await startIsolatedServer();
  const boot = (await (await fetch(`${BASE_URL}/__dev/bootstrap`)).json()) as { adminToken: string };
  adminToken = boot.adminToken;

  const phaseA = await runPhaseASeed();
  const phaseB = await runPhaseBL2WorkstationChaos();
  const phaseC = await runPhaseC14DaySim(phaseA.weavers, phaseA.reviewerTokens);

  const latencies = summarizeLatencies();
  // Interactive endpoints must stay <150ms P95; bulk 120–200 order batch/cron storms must stay <350ms P95
  const BULK_BATCH_ACTIONS = new Set(["admin.commitDouyinCsv", "cron.dispatchTick", "admin.importDouyinLogistics"]);
  const slowActions = Object.entries(latencies)
    .filter(([act, v]) => v.p95Ms >= (BULK_BATCH_ACTIONS.has(act) ? 350 : 150))
    .sort((a, b) => b[1].p95Ms - a[1].p95Ms);
  for (const [act, stat] of slowActions) {
    flagAnomaly(stat.p95Ms >= 500 ? "P1" : "P2", "Performance", `接口 ${act} 在大数据量下偏慢`, `P50=${stat.p50Ms}ms, P95=${stat.p95Ms}ms, Max=${stat.maxMs}ms (n=${stat.count})`, stat);
  }

  const report = {
    runTag: RUN_TAG,
    generatedAt: new Date().toISOString(),
    port: PORT,
    dataDir: DATA_DIR,
    phaseB_L2: phaseB,
    phaseC_L1: phaseC,
    latencies,
    errorCounts: Object.fromEntries([...actionErrors.entries()].map(([k, v]) => [k, { count: v.length, samples: v.slice(0, 3) }])),
    anomalies,
    checkpoints,
  };

  const reportPath = path.join(PERF_ROOT, "report-latest.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), "utf8");

  console.log("\n============================================================");
  console.log("PRODUCTION SIMULATION SUMMARY");
  console.log("============================================================");
  console.log(`Report saved: ${reportPath}`);
  console.log(`DB size: ${phaseC.dbFileSizeKb} KB | Packages: ${phaseC.totalPackagesInDb} | Statuses:`, JSON.stringify(phaseC.pkgStatusCounts));
  console.log(`Anomalies found: ${anomalies.length} (P0=${anomalies.filter((a) => a.severity === "P0").length}, P1=${anomalies.filter((a) => a.severity === "P1").length}, P2=${anomalies.filter((a) => a.severity === "P2").length})`);
  for (const a of anomalies) {
    console.log(`  - [${a.severity}] (${a.phase}) ${a.title}: ${a.detail}`);
  }
  console.log("\nTop 8 slowest endpoints (by P95):");
  for (const [act, s] of Object.entries(latencies).sort((a, b) => b[1].p95Ms - a[1].p95Ms).slice(0, 8)) {
    console.log(`  - ${act}: P50=${s.p50Ms}ms P95=${s.p95Ms}ms Max=${s.maxMs}ms (n=${s.count})`);
  }

  if (KEEP_SERVER) {
    console.log(`\n--keep-server active: ${BASE_URL} stays online for browser UI benchmark. Press Ctrl+C to exit.`);
    await new Promise(() => {});
  }
} finally {
  if (serverProc && !KEEP_SERVER) {
    serverProc.kill("SIGTERM");
  }
}

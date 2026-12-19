#!/usr/bin/env node
/**
 * Isolated Production-Scale Simulation & Stress Test Harness (L1 + L2).
 * Usage: node scripts/run-production-sim.ts [--keep-server] [--port=3899]
 */
import fs from "node:fs";
import path from "node:path";
import {
  DoudianEgoCdpDriver, createWorkstationServer,
  type EgoBrowserTransport, type WorkstationCloudClient,
} from "../packages/workstation/src/index.ts";
import {
  computeTaxBrakeSafeStock,
  formatWeaverShortCode,
  inferProvinceShortCode,
  inferRegionFromProvince,
  nextNonFourShortSeq,
  type AddressDoc,
  type CloudActionOutput,
  type CloudCallArgs,
  type LedgerEntryDoc,
  type OrderPackageDoc,
  type PhotoReviewDoc,
  type SharedCloudActionName,
  type ShipmentDoc,
  type UserDoc,
  type WeaverAccountDoc,
  type WeaverStockDoc,
  type YarnClaimDoc,
} from "@wxtz/shared";
import { BASE_YARNS } from "./dev/catalog.mjs";
import {
  REPO_ROOT, SimHttpClient, percentile, readDbSnapshot as readPersistedDb,
  startIsolatedServer, type IsolatedServerHandle,
} from "./sim/_lib/cloudSim.ts";

const PORT = Number(process.argv.find((a) => a.startsWith("--port="))?.slice(7) ?? 3899);
const KEEP_SERVER = process.argv.includes("--keep-server");
const RUN_TAG = `run_${Date.now()}`;
const PERF_ROOT = path.join(REPO_ROOT, ".perf-sim");
const DATA_DIR = path.join(PERF_ROOT, RUN_TAG);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

fs.mkdirSync(DATA_DIR, { recursive: true });

interface Anomaly { severity: "P0" | "P1" | "P2" | "INFO"; phase: string; title: string; detail: string; evidence?: unknown; }
interface SimWeaver {
  userId: string; weaverNo: string; phone: string; openid: string; pool: "live" | "mp";
  syncState?: string; city: string; province: string; stickerCursor: number; stickers: string[];
}

const actionErrors = new Map<string, Array<{ code?: string; message: string }>>();
const anomalies: Anomaly[] = [];
const checkpoints: Array<Record<string, unknown>> = [];
const client = new SimHttpClient(BASE_URL);

function flagAnomaly(severity: Anomaly["severity"], phase: string, title: string, detail: string, evidence?: unknown): void {
  anomalies.push({ severity, phase, title, detail, ...(evidence !== undefined ? { evidence } : {}) });
  console.log(`  [${severity}] (${phase}) ${title} — ${detail}`);
}

function summarizeLatencies() {
  const out: Record<string, { count: number; p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; avgMs: number }> = {};
  for (const [k, vals] of client.latenciesByAction.entries()) {
    const s = [...vals].sort((a, b) => a - b);
    out[k] = {
      count: s.length,
      p50Ms: Number(percentile(s, 50).toFixed(1)), p95Ms: Number(percentile(s, 95).toFixed(1)),
      p99Ms: Number(percentile(s, 99).toFixed(1)), maxMs: Number(s[s.length - 1]!.toFixed(1)),
      avgMs: Number((s.reduce((a, b) => a + b, 0) / s.length).toFixed(1)),
    };
  }
  return out;
}

interface SimApiPayload {
  _id?: string;
  token?: string;
  createdPackages?: number;
  autoDispatchedCount?: number;
  order?: { _id?: string };
  orderId?: string;
  inFlightPackageIds?: string[];
  canDelete?: boolean;
  groups?: Array<{
    blockedReason?: unknown;
    packages?: Array<{ externalOrderIds?: string[]; packageId: string }>;
  }>;
  shippedUpdated?: number;
  signedUpdated?: number;
  mismatches?: unknown[];
  batchId?: string;
  payeeCount?: number;
  totalAmountFen?: number;
  exportedClaimCount?: number;
}

type SimLedgerEntry = LedgerEntryDoc & {
  direction?: "debit" | "credit";
  amountFen?: number;
  idempotencyKey?: string;
  lines?: Array<LedgerEntryDoc["lines"][number] & { side?: "debit" | "credit"; amountFen?: number }>;
};

type SimWeaverAccount = WeaverAccountDoc & {
  craftFeeBalanceFen?: number;
  weaverId?: string;
};

interface SimDbCollections {
  orderPackages?: OrderPackageDoc[];
  users?: UserDoc[];
  shipments?: ShipmentDoc[];
  weaverAccounts?: SimWeaverAccount[];
  ledgerEntries?: SimLedgerEntry[];
  photoReviews?: PhotoReviewDoc[];
  weaverStock?: WeaverStockDoc[];
  addresses?: AddressDoc[];
  yarnClaims?: YarnClaimDoc[];
}

async function callApi<T = SimApiPayload>(
  action: string,
  payload: Record<string, unknown> = {},
  extra: { admin?: boolean; app?: "mp-weaver" | "mp-buyer"; openid?: string; reviewerToken?: string; silent?: boolean } = {},
) {
  const res = await client.call<T>(action, payload, {
    app: extra.app, openid: extra.openid, reviewerToken: extra.reviewerToken,
    ...(extra.admin ? { adminToken: client.adminToken } : !extra.openid && !extra.reviewerToken ? { adminToken: "" } : {}),
    allowError: true, timeoutMs: 30_000,
  });
  if (!res.ok && !extra.silent) (actionErrors.get(action) ?? actionErrors.set(action, []).get(action)!).push({ code: res.code, message: res.message ?? "unknown" });
  return res;
}

const mustAdmin = async <T = SimApiPayload>(action: string, payload: Record<string, unknown> = {}): Promise<T> => {
  const r = await callApi<T>(action, payload, { admin: true });
  if (!r.ok) throw new Error(`${action} failed (${r.code}): ${r.message}`);
  return r.data as T;
};
const advanceTime = (advanceMs: number): Promise<number> => client.timeControl({ advanceMs });

async function alignClockTo10amCst(): Promise<number> {
  const nowUtcMs = await client.getTime(), cst = new Date(nowUtcMs + 8 * HOUR_MS), h = cst.getUTCHours();
  const deltaHours = h >= 9 && h <= 16 ? 0 : (10 - h + 24) % 24 || 24;
  return deltaHours === 0 ? nowUtcMs : advanceTime(Math.max(60_000, deltaHours * HOUR_MS - cst.getUTCMinutes() * 60_000));
}

const readDb = (): SimDbCollections => readPersistedDb(path.join(DATA_DIR, "db.json")).collections as unknown as SimDbCollections;

let seed = 20261208;
const rand = (): number => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 0x100000000);
const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

const EXTRA_ACCESSORIES: ReadonlyArray<[string, string, number]> = [
  ["ACC-CLASP-01", "银色龙虾扣", 80], ["ACC-EYE-02", "豆豆安全眼", 50],
  ["ACC-BELL-03", "小铜铃铛", 120], ["ACC-RIBBON-04", "丝带蝴蝶结", 90],
];
const STYLE_SPECS: ReadonlyArray<{
  sku: string; name: string; min: number; craft: number; pool: number; price: number;
  requiresEnrollment?: boolean; riskClass?: "core" | "trial"; yarn: Array<[string, number]>;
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
const JZH_CITIES: ReadonlyArray<[string, string, string]> = [
  ["浙江省", "杭州市", "富阳区"], ["浙江省", "嘉兴市", "南湖区"], ["浙江省", "宁波市", "鄞州区"], ["浙江省", "温州市", "鹿城区"],
  ["江苏省", "苏州市", "吴中区"], ["江苏省", "南京市", "鼓楼区"], ["江苏省", "无锡市", "滨湖区"], ["上海市", "上海市", "浦东新区"],
];
const SC_CITIES: ReadonlyArray<[string, string, string]> = [
  ["安徽省", "合肥市", "蜀山区"], ["山东省", "济南市", "历下区"], ["福建省", "福州市", "鼓楼区"], ["广东省", "广州市", "天河区"],
];

async function runPhaseASeed(): Promise<{ weavers: SimWeaver[]; reviewerTokens: string[]; styles: string[] }> {
  console.log("\n=== Phase A: Seeding realistic long-tail dataset (120 weavers, 15 styles, 16 yarns) ===");
  await mustAdmin("admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh", "south_central"] } });

  const allYarns: Array<[string, string, "yarn" | "accessory_kit", boolean, number]> = [
    ...BASE_YARNS.map(([id, name, , cost]): [string, string, "yarn", boolean, number] => [id, name, "yarn", true, cost]),
    ...EXTRA_ACCESSORIES.map(([id, name, cost]): [string, string, "accessory_kit", boolean, number] => [id, name, "accessory_kit", false, cost]),
  ];
  for (const [id, name, itemType, isBase12, unitCostFen] of allYarns) {
    await mustAdmin("admin.upsertYarn", {
      _id: id, name, brand: "江南线厂", itemType, isBase12, isMaterialPack: false,
      unitWeightG: itemType === "yarn" ? 50 : 5, unitCostFen, supplierId: "SUP_JZH_01", supplierSkuCode: `SUP-${id}`, status: "active",
    });
  }

  for (let i = 0; i < STYLE_SPECS.length; i++) {
    const s = STYLE_SPECS[i]!, patId = `pat_sim_${s.sku.toLowerCase()}`;
    await mustAdmin("admin.upsertPattern", {
      _id: patId, skuCode: s.sku, version: 1, status: "approved",
      parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6X", stitchCount: 6 }, { rowNo: 2, text: "6V 共 12 针", stitchCount: 12 }] }],
    });
    await mustAdmin("admin.upsertStyle", {
      _id: s.sku, name: s.name, riskClass: s.riskClass ?? "core", standardMin: s.min, patternId: patId,
      yarnBom: s.yarn.map(([yarnCode, netWeightG]) => ({ yarnCode, netWeightG })), wasteRateBp: 1000,
      extraAccessoryCostFen: 80, yarnPoolAccrualFen: s.pool, craftFeeFen: s.craft, weaverShipShareFen: 300,
      requiresEnrollment: Boolean(s.requiresEnrollment), autoSyncDoudianStock: s.sku.startsWith("TZ-HOT-"), status: "active",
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

  const reviewerTokens: string[] = [];
  for (let i = 1; i <= 3; i++) {
    const u = `rev_sim_0${i}`;
    await mustAdmin("admin.upsertReviewer", { username: u, displayName: `压测审照员0${i}`, password: "simpass123", status: "active" });
    const login = await callApi<{ token: string }>("reviewer.login", { username: u, password: "simpass123" }, { app: "mp-weaver", openid: `oid_rev_sim_0${i}` });
    if (login.ok && login.data?.token) reviewerTokens.push(login.data.token);
  }

  const weavers: SimWeaver[] = [];
  let nextWeaverSeq = 101;
  for (let i = 1; i <= 120; i++) {
    const isLive = i <= 80, isJzh = i <= 65 || (i > 80 && i <= 105);
    const [province, city, district] = i <= 10 ? JZH_CITIES[0]! : isJzh ? JZH_CITIES[i % JZH_CITIES.length]! : SC_CITIES[i % SC_CITIES.length]!;
    const seq = nextNonFourShortSeq(nextWeaverSeq);
    nextWeaverSeq = seq + 1;
    const weaverNo = formatWeaverShortCode(inferProvinceShortCode(province, inferRegionFromProvince(province)), 26, seq);
    const userId = `usr_sim_w_${String(i).padStart(3, "0")}`, phone = `1391000${String(1000 + i).slice(-4)}`, openid = `oid_sim_w_${String(i).padStart(3, "0")}`;
    const doudianAddrSyncState: "synced" | "pending_sync" | "dirty_addr_changed" | undefined = !isLive ? undefined : i <= 60 || i > 74 ? "synced" : i <= 68 ? "pending_sync" : "dirty_addr_changed";
    const acceptingOrders = !isLive || i <= 74;
    const stockBySku: Record<string, number> = {
      ...(i % 5 === 0 && i <= 60 ? { "TZ-HOT-01": 2 } : {}),
      ...(i % 7 === 0 && i > 80 && i <= 105 ? { "TZ-HOT-01": 1 } : {}),
      ...(i > 80 && i <= 92 ? { "TZ-HOT-02": 1 } : {}),
    };

    await mustAdmin("admin.upsertWeaverProfile", {
      userId, phone, realName: `压测织女${String(i).padStart(3, "0")}`, nickname: `压测织女${String(i).padStart(3, "0")}`,
      weaverNo, regionCode: isJzh ? "jzh" : "south_central", pool: isLive ? "live" : "mp",
      ...(isLive ? { doudianShopId: "D1", doudianAddrSyncState } : {}),
      shippingMode: !isLive && i > 115 ? "self_dropoff" : "auto_pickup", acceptingOrders,
      dailyCapacityMin: i % 3 === 0 ? 480 : i % 3 === 1 ? 360 : 240, creditScore: 100 + (i % 25),
      bankName: "招商银行杭州分行", bankCardNo: `62148300${String(10000000 + i)}`,
      sendAddress: { contactName: `压测织女${i}`, contactPhone: phone, province, city, district, detail: `手工坊测试路 ${i} 号` },
      ...(Object.keys(stockBySku).length ? { stockBySku } : {}),
    });
    const loginRes = await callApi("auth.login", { phone }, { app: "mp-weaver", openid });
    if (!loginRes.ok) throw new Error(`auth.login failed for ${weaverNo}: ${loginRes.message}`);

    const stickers: string[] = [];
    if (i <= 70 || (i > 80 && i <= 105)) {
      const codes = Array.from({ length: 10 }, (_, k) => `${weaverNo}-S${String(k + 1).padStart(2, "0")}`);
      await mustAdmin("admin.generateBagStickers", { weaverId: userId, batchId: `B_SIM_${weaverNo}`, codes });
      stickers.push(...codes);
    }
    if (i <= 8) {
      await mustAdmin("admin.toggleStyleEnrollment", { weaverId: userId, skuCode: "TZ-HARD-01", certified: true });
      await mustAdmin("admin.toggleStyleEnrollment", { weaverId: userId, skuCode: "TZ-HARD-02", certified: true });
    }
    weavers.push({ userId, weaverNo, phone, openid, pool: isLive ? "live" : "mp", syncState: doudianAddrSyncState, city, province, stickerCursor: 0, stickers });
  }
  console.log("  Seeded 120 weavers (60 live synced, 8 pending_sync, 6 dirty, 6 paused, 40 mp), 15 styles, 16 yarns, 3 reviewers.");
  return { weavers, reviewerTokens, styles: STYLE_SPECS.map((s) => s.sku) };
}

async function runPhaseBL2WorkstationChaos(): Promise<Record<string, unknown>> {
  console.log("\n=== Phase B: L2 Multi-Page Real-Shaped Doudian JSON Replay & Chaos Probes ===");
  const makeOrderPage = (pageNo: number, size: number, total: number, includeMissingSku = true) => ({
    code: 0, total,
    data: Array.from({ length: size }, (_, idx) => {
      const seq = (pageNo - 1) * size + idx + 1, oid = `6932900000000${String(seq).padStart(6, "0")}`;
      const missingSku = includeMissingSku && seq % 10 === 0;
      return {
        shop_order_id: oid, order_status: 2, pay_amount: 5900,
        receiver_info: { post_receiver: `买家${seq}*`, post_tel: `138****${String(1000 + seq).slice(-4)}`, post_addr: { province: { name: "浙江省" }, city: { name: "杭州市" } } },
        product_item: [{ item_order_id: oid, product_id: missingSku ? "3858900000009999" : "3858900000000001", product_name: "爆款·奶白小兔挂件", merchant_sku_code: missingSku ? "" : "TZ-HOT-01", combo_num: 1, pay_amount: 5900 }],
      };
    }),
  });
  const makeAddressPage = (pageNo: number, size: number, total: number) => ({
    code: 0, data: {
      total, add_address_block: false,
      list: Array.from({ length: size }, (_, idx) => {
        const seq = (pageNo - 1) * size + idx + 1;
        return { address_id: String(120000000 + seq), user_name: seq === 1 ? "熊熊" : `D1-ZJ26${String(100 + seq).padStart(3, "0")}-压测织女${seq}`, mobile: "13800138000", is_default: seq === 1 ? 1 : 0, is_send_default: seq === 2 ? 1 : 0 };
      }),
    },
  });
  const makeParcelPage = (pageNo: number, size: number, total: number) => ({
    code: 0, total, data: {
      total,
      list: Array.from({ length: size }, (_, idx) => {
        const seq = (pageNo - 1) * size + idx + 1;
        return { trackNo: `321599000${String(seq).padStart(6, "0")}`, express: "yunda", expressName: "韵达快递", packageState: 1, collectTime: 0, orderList: [{ orderId: `6932900000000${String(seq).padStart(6, "0")}` }] };
      }),
    },
  });

  const createReplayTransport = (opts: {
    aftersaleMode?: "none" | "conservative_keyword" | "true_unknown"; overFreight?: boolean; duplicateAddress?: boolean;
    asyncWaybillPollState?: { attempt: number; targetOrderId: string }; productOutIdEmpty?: boolean; legacyOversellStock?: number;
    includeMissingSku?: boolean;
  }): EgoBrowserTransport => ({
    async capturePassiveJson({ pageUrl, paginate }) {
      const multi = paginate === true;
      const wrap = (responses: Array<{ url: string; status: number; body: unknown }>, pagesCaptured = responses.length) => ({
        pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, pagesCaptured, responses,
      });
      if (pageUrl.includes("/ffa/g/list")) {
        return wrap([{ url: "https://fxg.jinritemai.com/product/tproduct/list", status: 200, body: { data: [
          { product_id: "3858900000000001", name: "爆款·奶白小兔挂件", out_product_id: opts.productOutIdEmpty ? "" : "TZ-HOT-01", stock_num: 0, market_price: 5900, discount_price: 5900 },
          { product_id: "3858900000000099", name: "历史旧款·引流花01", out_product_id: "SKU-LEG-01", stock_num: 0, market_price: 1990, discount_price: 1990 },
          ...(opts.legacyOversellStock !== undefined ? [{ product_id: "3858900000000098", name: "历史旧款·引流花02", out_product_id: "SKU-LEG-02", stock_num: opts.legacyOversellStock, market_price: 1990, discount_price: 1990 }] : []),
        ] } }], 1);
      }
      if (pageUrl.includes("/morder/order/list")) return wrap(Array.from({ length: multi ? 6 : 1 }, (_, p) => ({ url: `https://fxg.jinritemai.com/api/order/searchlist?page=${p}&pageSize=10`, status: 200, body: makeOrderPage(p + 1, 10, 60, opts.includeMissingSku !== false) })));
      if (pageUrl.includes("aftersale") || pageUrl.includes("after_sale")) {
        const list = opts.aftersaleMode === "conservative_keyword" ? [{ order_info: { shop_order_id: "6932900000000000001" }, after_sale_info: { aftersale_id: "AS_CONS_1", after_sale_status_desc: "平台新发明的未知仲裁态XYZ" } }]
          : opts.aftersaleMode === "true_unknown" ? [{ order_info: { shop_order_id: "6932900000000000001" }, after_sale_info: { aftersale_id: "AS_UNK_1", after_sale_status_desc: "平台新发明的神秘状态XYZ" } }] : [];
        return wrap([{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { data: { items: list } } }], 1);
      }
      if (pageUrl.includes("/shopuser/tshopuser") || pageUrl.includes("address")) return wrap(Array.from({ length: multi ? 5 : 1 }, (_, p) => ({ url: `https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList?page=${p + 1}&size=10`, status: 200, body: makeAddressPage(p + 1, 10, 50) })));
      if (pageUrl.includes("package") || pageUrl.includes("parcel") || pageUrl.includes("onlinepost")) {
        if (opts.asyncWaybillPollState) {
          opts.asyncWaybillPollState.attempt++;
          const list = [
            { trackNo: "YD_UNRELATED_001", express: "yunda", collectTime: 0, orderList: [{ orderId: "OTHER_ORDER_001" }] },
            ...(opts.asyncWaybillPollState.attempt >= 2 ? [{ trackNo: "YD_EXACT_MATCH_001", express: "yunda", collectTime: 0, orderList: [{ orderId: opts.asyncWaybillPollState.targetOrderId }] }] : []),
          ];
          return wrap([{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList?page=1", status: 200, body: { data: { list } } }], 1);
        }
        return wrap(Array.from({ length: multi ? 4 : 1 }, (_, p) => ({ url: `https://fxg.jinritemai.com/shopuser/power/getPackageList?page=${p + 1}&size=10`, status: 200, body: makeParcelPage(p + 1, 10, 40) })));
      }
      if (pageUrl.includes("settlement") || pageUrl.includes("bill")) {
        return wrap([
          { url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList?page=1", status: 200, body: { data: { list: [{ id: "sb1", logisticsNo: "321599000000001", feeCategoryId: 601, settlementAmount: 300, settlementAmountYuan: "3" }] } } },
          { url: "https://fxg.jinritemai.com/api/sc/onlinedeliver/settlement/QuerySettlementList?page=2", status: 200, body: { data: { list: [{ id: "sb2", logisticsNo: "321599000000001", feeCategoryId: 602, settlementAmount: 80, settlementAmountYuan: "0.8" }] } } },
        ], 2);
      }
      return wrap([], 0);
    },
    async executeCloneListing() { return { ok: true, mode: "SaveDraft", readback: { title: "测试", skuCodes: ["TZ-HOT-01"], pricesFen: [5900], stocks: [5] }, checkPassed: true, checkMessages: [] }; },
    async executeStockDrawerUpdate({ skuCode, productId, targetStock }) { return { ok: true, skuCode, productId, previousStock: skuCode === "SKU-LEG-02" && opts.legacyOversellStock !== undefined ? opts.legacyOversellStock : 0, readbackStock: targetStock }; },
    async executeOnlinePostGroup({ input }) {
      const snap = {
        selectedOrderIds: [...input.targetOrderIds],
        matchedAddressOptions: opts.duplicateAddress ? [`D1-${input.weaverNo}-甲`, `D1-${input.weaverNo}-重复`] : [`D1-${input.weaverNo}-压测织女`],
        duplicateAddressDetected: Boolean(opts.duplicateAddress), verifiedUniqueAddressCount: opts.duplicateAddress ? 2 : 1,
        selectedAddressText: `D1-${input.weaverNo}-压测织女`, selectedCarrierText: "韵达快递",
        estimatedFreightFen: opts.overFreight ? 950 : 350, perPackageFreightFen: [opts.overFreight ? 950 : 350], blockingAlerts: [], rowRefundedOrderIds: [],
      };
      return { ok: true, firstSnapshot: snap, secondSnapshot: snap, submitted: input.mode === "full_auto" && !opts.overFreight && !opts.duplicateAddress, capturedTrackingNos: opts.asyncWaybillPollState ? [] : ["321599988877766"] };
    },
    async executeAddressModalPrefill() { return { ok: true, readyForSmsInput: true }; },
  });

  const cloudClient: WorkstationCloudClient = {
    invoke: <A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>) =>
      mustAdmin<CloudActionOutput<A>>(action, Object.fromEntries(Object.entries(args[0] ?? {}))),
  };
  const wsStatePath = path.join(DATA_DIR, "workstation-state.json");
  const ws1 = createWorkstationServer({ transport: createReplayTransport({ productOutIdEmpty: true }), cloudClient, statePath: wsStatePath, waybillRetryDelaysMs: [0, 0] });
  ws1.engine.updateConfig({ cloudEndpointUrl: "https://example-cloud.tcloudbase.com/wxtz-api", cloudAdminToken: "jwt_test_123", deviceRefreshToken: "ref_test_456", autopilotMode: "full_auto" });

  const sweepFull = await ws1.engine.runReadonlySixPageSweep();
  const l2Results: Record<string, unknown> = {
    multiPageSweep: {
      ordersCaptured: sweepFull.ordersCount, expectedTotalOrders: 54, addressesCaptured: sweepFull.addressBook.addresses.length,
      reportedNormalAddressCount: sweepFull.addressBook.normalAddressCount, parcelsCaptured: sweepFull.parcelsCount, expectedTotalParcels: 40, billsMerged: sweepFull.billsCount,
    },
  };
  if (sweepFull.ordersCount !== 54) flagAnomaly("P0", "L2-Pagination", "订单列表多页旁路采集数量不匹配", `期望 54 单，实得 ${sweepFull.ordersCount} 单`, l2Results.multiPageSweep);
  if (sweepFull.addressBook.addresses.length !== 50 || sweepFull.addressBook.normalAddressCount !== 50) flagAnomaly("P0", "L2-Pagination", "地址库多页旁路采集数量不匹配", `期望 50 条，实得 ${sweepFull.addressBook.addresses.length} / ${sweepFull.addressBook.normalAddressCount}`, l2Results.multiPageSweep);
  if (sweepFull.parcelsCount !== 40) flagAnomaly("P0", "L2-Pagination", "包裹中心多页旁路采集数量不匹配", `期望 40 条，实得 ${sweepFull.parcelsCount} 条`, l2Results.multiPageSweep);

  const delPage3 = await ws1.engine.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "ZJ26125", inFlightPackageCount: 0 });
  const delDefault = await ws1.engine.prepareWeaverAddressSync({ kind: "verify_delete_3locks", weaverNo: "熊熊", inFlightPackageCount: 0 });
  l2Results.deleteLockOnPage3Address = delPage3; l2Results.deleteLockOnDefaultAddress = delDefault;
  if (!delPage3.safeToDelete) flagAnomaly("P0", "L2-AddressLock", "第3页织女地址 ZJ26125 在3锁删址中被误拒", delPage3.blockReason ?? "未命中", delPage3);
  if (delDefault.safeToDelete) flagAnomaly("P0", "L2-AddressLock", "默认退货地址「熊熊」竟通过了3锁删址检查", "Lock 2 失效", delDefault);

  const ws2 = createWorkstationServer({ transport: createReplayTransport({ productOutIdEmpty: true, legacyOversellStock: 999 }), cloudClient, statePath: wsStatePath, waybillRetryDelaysMs: [0, 0] });
  const snap2 = ws2.engine.getSnapshot();
  l2Results.configSurvivesRestart = snap2.config.cloudEndpointUrl === "https://example-cloud.tcloudbase.com/wxtz-api" && snap2.config.hasCloudToken && snap2.config.hasDeviceRefreshToken && snap2.config.autopilotMode === "full_auto";
  if (!l2Results.configSurvivesRestart) flagAnomaly("P1", "L2-Persistence", "工作站重启后云端地址、凭证或模式丢失", JSON.stringify(snap2.config));

  const stockAfterRestart = await ws2.engine.runSafeStockCruise();
  l2Results.stockSyncAfterRestart = stockAfterRestart.details;
  const actOf = (sku: string) => stockAfterRestart.details.find((d) => d.skuCode === sku)?.action;
  if (actOf("TZ-HOT-01") !== "updated") flagAnomaly("P0", "L2-StockSync", "工作站重启后白名单爆款 TZ-HOT-01 未通过持久化 productId 完成免审改库存", JSON.stringify(stockAfterRestart.details));
  if (actOf("SKU-LEG-01") === "updated") flagAnomaly("P0", "L2-StockSync", "已售罄历史旧款 SKU-LEG-01 被免审自动从 0 补货上架", "autoSyncDoudianStock 白名单未拦住", stockAfterRestart.details);
  if (actOf("SKU-LEG-02") !== "updated") flagAnomaly("P0", "L2-StockSync", "非白名单旧款 SKU-LEG-02 超卖在架 999 件未触发应急下调", "非白名单款式仍必须允许防超卖下调", stockAfterRestart.details);

  const consPull = await new DoudianEgoCdpDriver({ transport: createReplayTransport({ aftersaleMode: "conservative_keyword", includeMissingSku: false }) }).pullOrdersAndAftersales();
  l2Results.conservativeAftersaleMapped = consPull.aftersalesCount === 1;
  if (consPull.aftersalesCount !== 1) flagAnomaly("P0", "L2-Chaos", "含「仲裁」关键词的保守售后状态未被归入拦退列表", JSON.stringify(consPull));

  let failClosedBlocked = false;
  try { await new DoudianEgoCdpDriver({ transport: createReplayTransport({ aftersaleMode: "true_unknown", includeMissingSku: false }) }).pullOrdersAndAftersales(); }
  catch (e) { failClosedBlocked = /Fail-Closed|未识别/.test(String(e)); }
  l2Results.unrecognizedAftersaleFailClosed = failClosedBlocked;
  if (!failClosedBlocked) flagAnomaly("P0", "L2-Chaos", "完全未知的售后状态未触发 Fail-Closed 中止", "可能漏拦退单");

  const pollState = { attempt: 0, targetOrderId: "6932900000000000001" };
  const fakeQueueCloud: WorkstationCloudClient = {
    async invoke<A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>): Promise<CloudActionOutput<A>> {
      const payload: Record<string, unknown> = Object.fromEntries(Object.entries(args[0] ?? {}));
      if (action === "admin.listDoudianDispatchQueue") return { groups: [{ weaverId: "usr_sim_w_001", weaverNo: "ZJ26101", doudianAddressAlias: "D1-ZJ26101-压测织女001", packageCount: 1, unscheduledPackageCount: 1, commaOrderIds: "6932900000000000001", unscheduledCommaOrderIds: "6932900000000000001", riskLevel: "normal", packages: [] }] } as CloudActionOutput<A>;
      if (action === "admin.importDouyinLogistics") return { pickupScheduledUpdated: Array.isArray(payload.rows) ? payload.rows.length : 0, shippedUpdated: 0, signedUpdated: 0 } as CloudActionOutput<A>;
      return mustAdmin<CloudActionOutput<A>>(action, payload);
    },
  };
  const asyncWave = await new DoudianEgoCdpDriver({ transport: createReplayTransport({ asyncWaybillPollState: pollState }), cloud: fakeQueueCloud, waybillRetryDelaysMs: [0, 0] }).executeDispatchWave({ mode: "full_auto", singleWeaverId: "usr_sim_w_001" });
  l2Results.asyncWaybillVerify = { pollAttempts: pollState.attempt, capturedWaybills: asyncWave.capturedWaybills, trackingNos: asyncWave.details?.[0]?.trackingNos };
  if (pollState.attempt !== 2 || asyncWave.capturedWaybills !== 1 || asyncWave.details?.[0]?.trackingNos?.[0] !== "YD_EXACT_MATCH_001") {
    flagAnomaly("P1", "L2-AsyncWaybill", "发后异步运单回补未按目标订单精准核验", JSON.stringify(l2Results.asyncWaybillVerify));
  }
  console.log("  Phase B L2 probes completed.");
  return l2Results;
}

async function runPhaseC14DaySim(weavers: SimWeaver[], reviewerTokens: string[]) {
  console.log("\n=== Phase C: L1 14-Day 600-Order Full Lifecycle Stress Test ===");
  const weaverById = new Map(weavers.map((w) => [w.userId, w]));
  const hotSkus = ["TZ-HOT-01", "TZ-HOT-02", "TZ-HOT-03"], regSkus = STYLE_SPECS.filter((s) => s.sku.startsWith("TZ-REG-")).map((s) => s.sku), hardSkus = ["TZ-HARD-01", "TZ-HARD-02"];
  const priceBySku = Object.fromEntries(STYLE_SPECS.map((s) => [s.sku, s.price]));
  const buyerCities = [["浙江省", "杭州市"], ["江苏省", "苏州市"], ["上海市", "上海市"], ["广东省", "广州市"], ["北京市", "北京市"], ["四川省", "成都市"]];
  let orderSeq = 0;
  const allDouyinExtIds: string[] = [];
  const stats = { totalOffersAccepted: 0, totalOffersDeclined: 0, totalQcPassed: 0, totalQcRejected: 0, totalSealed: 0, totalShipped: 0, totalSigned: 0, totalYarnClaims: 0 };

  function makeDouyinBatch(count: number, opts: { day: number; includeMerges?: boolean; includeHard?: boolean; includeUrgent?: boolean }) {
    return Array.from({ length: count }, (_, i) => {
      orderSeq++;
      const r = rand(), sku = opts.includeHard && i < 12 ? pick(hardSkus) : r < 0.70 ? pick(hotSkus) : pick(regSkus);
      const [province, city] = pick(buyerCities), isMerge = opts.includeMerges && i > 0 && i % 12 === 0;
      const extId = `DY_SIM_D${opts.day}_${String(orderSeq).padStart(4, "0")}`;
      allDouyinExtIds.push(extId);
      return {
        externalOrderId: extId, skuCode: sku, qty: r > 0.92 ? 2 : 1, paidFen: priceBySku[sku] ?? 5900, province, city,
        maskedName: `客_${isMerge ? `MERGE_${opts.day}_${Math.floor(i / 12)}` : `B_${orderSeq}`}*`,
        maskedPhone: `138****${String(1000 + (isMerge ? Math.floor(i / 12) : orderSeq)).slice(-4)}`,
        ...(opts.includeUrgent && i % 20 === 0 ? { promisedShipDeadlineAt: Date.now() + 18 * HOUR_MS } : {}),
      };
    });
  }

  async function processProductionWave(opts: { declineRate: number; rejectRate: number; maxProcess: number; leaveSomeStalled?: number; rounds?: number }) {
    const rounds = opts.rounds ?? 2;
    let firstSubmitErr = "", firstSealErr = "", processed = 0;
    for (const p of readDb().orderPackages ?? []) {
      if (processed >= opts.maxProcess) break;
      if (p.status !== "offered" || !p.assignedWeaverId) continue;
      const w = weaverById.get(p.assignedWeaverId);
      if (!w) continue;
      const decline = rand() < opts.declineRate;
      const res = await callApi("weaver.respondOffer", { packageId: p._id, decision: decline ? "reject" : "accept", yarnAvailabilityConfirmed: true }, { app: "mp-weaver", openid: w.openid });
      if (res.ok) { if (decline) stats.totalOffersDeclined++; else stats.totalOffersAccepted++; processed++; }
    }
    let stalledLeft = opts.leaveSomeStalled ?? 0;
    for (let round = 0; round < rounds; round++) {
      let skipIdx = 0;
      for (const p of readDb().orderPackages ?? []) {
        if (p.status !== "making" || !p.assignedWeaverId || (p.queueSeq && p.queueSeq > 1)) continue;
        if (stalledLeft > 0) { stalledLeft--; continue; }
        const w = weaverById.get(p.assignedWeaverId);
        if (!w) continue;
        const useOneStep = p.reviewMode === "skip" && skipIdx++ % 2 === 0;
        const exemptCode = useOneStep && w.stickerCursor < w.stickers.length ? w.stickers[w.stickerCursor++] : undefined;
        const res = await callApi("weaver.submitFinishedWork", {
          packageId: p._id, photoSlots: { frontOnScaleCard: `cloud://wxtz-sim/${p._id}_r${round}_front.jpg`, sidePlumpness: `cloud://wxtz-sim/${p._id}_r${round}_side.jpg` },
          ...(useOneStep && exemptCode ? { bagStickerCode: exemptCode, sealedPhotoFileId: `cloud://wxtz-sim/${p._id}_exempt_sealed.jpg` } : {}),
        }, { app: "mp-weaver", openid: w.openid, silent: true });
        if (res.ok && useOneStep && exemptCode) stats.totalSealed++;
        if (!res.ok && !firstSubmitErr) firstSubmitErr = `${res.code}: ${res.message}`;
      }
      const pendingRevs = (readDb().photoReviews ?? []).filter((r) => r.status === "pending" && r.scene === "shipment_qc");
      for (let i = 0; i < pendingRevs.length; i++) {
        const verdict = rand() < opts.rejectRate ? "reject" : i % 2 === 0 ? "exquisite" : "pass";
        const dec = await callApi("reviewer.decide", { reviewId: pendingRevs[i]!._id, verdict, dwellMs: 2400 + (i % 5) * 300, partTags: verdict === "reject" ? ["收口线头"] : [] }, { app: "mp-weaver", openid: `oid_rev_sim_0${(i % 3) + 1}`, reviewerToken: reviewerTokens[i % reviewerTokens.length]!, silent: true });
        if (dec.ok) { if (verdict === "reject") stats.totalQcRejected++; else stats.totalQcPassed++; }
      }
      for (const p of readDb().orderPackages ?? []) {
        if (p.status !== "awaiting_seal" || !p.assignedWeaverId) continue;
        const w = weaverById.get(p.assignedWeaverId);
        if (!w || w.stickerCursor >= w.stickers.length) continue;
        const seal = await callApi("weaver.sealAndSubmit", { packageId: p._id, bagStickerCode: w.stickers[w.stickerCursor++]!, sealedPhotoFileId: `cloud://wxtz-sim/${p._id}_sealed.jpg` }, { app: "mp-weaver", openid: w.openid, silent: true });
        if (seal.ok) stats.totalSealed++; else if (!firstSealErr) firstSealErr = `${seal.code}: ${seal.message}`;
      }
    }
    if (firstSubmitErr || firstSealErr) console.log(`    [prod-wave sample err] submit=${firstSubmitErr || "none"} | seal=${firstSealErr || "none"}`);
  }

  function auditInvariants(dayLabel: string, nowMs: number) {
    const db = readDb(), pkgs = db.orderPackages ?? [], accounts = db.weaverAccounts ?? [], entries = db.ledgerEntries ?? [];
    const userMap = new Map<string, UserDoc>((db.users ?? []).map((u) => [u._id, u])), shipByPkg = new Map((db.shipments ?? []).map((s) => [s.packageId, s]));
    const isolationViolations = pkgs.filter((p) => {
      if (p.channel !== "douyin_online" || !p.assignedWeaverId || ["cancelled_full", "settled"].includes(p.status)) return false;
      const u = userMap.get(p.assignedWeaverId);
      return Boolean(u && (u.pool !== "live" || (p.status === "offered" && u.doudianAddrSyncState !== "synced")));
    }).length;
    if (isolationViolations > 0) flagAnomaly("P0", dayLabel, "抖店订单池隔离或地址态约束被突破", `发现 ${isolationViolations} 笔违规包裹`);

    const negAccounts = accounts.filter((a) => (a.craftFeeBalanceFen ?? 0) < 0 || (a.yarnPoolBalanceFen ?? 0) < 0);
    if (negAccounts.length > 0) flagAnomaly("P0", dayLabel, "织女账户或毛线池出现负余额透支", `${negAccounts.length} 个账户余额 < 0`, negAccounts.slice(0, 3));

    let debitSum = 0, creditSum = 0;
    for (const e of entries) {
      if (e.direction === "debit") debitSum += Number(e.amountFen || 0); else if (e.direction === "credit") creditSum += Number(e.amountFen || 0);
      for (const l of e.lines ?? []) { if (l.side === "debit") debitSum += Number(l.amountFen || 0); else if (l.side === "credit") creditSum += Number(l.amountFen || 0); }
    }
    if (debitSum !== creditSum) flagAnomaly("P0", dayLabel, "复式记账借贷不平", `debit=${debitSum}, credit=${creditSum}`);

    const accrued = new Set(entries.map((e) => String(e.idempotencyKey || e._id || "")).filter((k) => k.startsWith("accrue:")).map((k) => k.slice(7)));
    const premature = pkgs.filter((p) => shipByPkg.get(p._id)?.status === "pickup_scheduled" && accrued.has(p._id)).length;
    if (premature > 0) flagAnomaly("P0", dayLabel, "未实揽 pickup_scheduled 包裹发生提前入账计提", `prematureAccruals=${premature}`);

    const badStock = (db.weaverStock ?? []).filter((s) => (s.availableQty ?? 0) < 0 || (s.reservedQty ?? 0) < 0);
    if (badStock.length > 0) flagAnomaly("P0", dayLabel, "织女现货库存出现负数", `${badStock.length} 条库存异常`, badStock.slice(0, 3));

    const byStatus: Record<string, number> = {};
    for (const p of pkgs) byStatus[p.status] = (byStatus[p.status] ?? 0) + 1;
    checkpoints.push({ day: dayLabel, nowIso: new Date(nowMs).toISOString(), totalPackages: pkgs.length, byStatus, ledgerEntries: entries.length, weaverAccounts: accounts.length });
  }

  let simNow = await alignClockTo10amCst();
  console.log(`  [Day 1-2] Flash-sale surge at ${new Date(simNow + 8 * HOUR_MS).toISOString().slice(0, 16)} CST: 200 Douyin + 40 MP + 20x concurrency storm`);
  const batchD1 = makeDouyinBatch(120, { day: 1, includeMerges: true, includeHard: true, includeUrgent: true });
  const cD1 = await mustAdmin("admin.commitDouyinCsv", { orderRows: batchD1, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true });
  await mustAdmin("cron.dispatchTick", {});
  const dbAfterD1 = readDb();
  const hardPkgs = (dbAfterD1.orderPackages ?? []).filter((p) => p.itemsSnapshot?.some((it) => String(it.skuCode).startsWith("TZ-HARD-")));
  const hardAssigned = hardPkgs.filter((p) => Boolean(p.assignedWeaverId)).length;
  if (hardPkgs.length > 0 && hardAssigned === 0) flagAnomaly("P0", "Day1-Enrollment", "认证织女零人接到 TZ-HARD 难款派单", `${hardPkgs.length} 笔卡在 ${hardPkgs[0]?.status}`, { status: hardPkgs[0]?.status });
  if ((cD1.createdPackages ?? 0) > 100 && Number(cD1.autoDispatchedCount ?? 0) <= 100) flagAnomaly("P1", "Day1-DispatchCap", "单次派单 tick 仍被 100 笔截断", `created=${cD1.createdPackages}, autoDispatched=${cD1.autoDispatchedCount}`);

  const dupSlice = batchD1.slice(0, 10);
  const stormRes = await Promise.all([
    ...Array.from({ length: 10 }, () => callApi("admin.commitDouyinCsv", { orderRows: dupSlice, confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: Date.now() - 1000 }, { admin: true, silent: true })),
    ...Array.from({ length: 10 }, () => callApi("cron.dispatchTick", {}, { admin: true, silent: true })),
  ]);
  const dupCreatedSum = stormRes.slice(0, 10).reduce((s, r) => s + Number(r.data?.createdPackages ?? 0), 0);
  const stormFailures = stormRes.filter((r) => !r.ok).length;
  if (dupCreatedSum > 0) flagAnomaly("P0", "Day1-Concurrency", "20并发重复提交产生重复订单包裹", `dupCreatedSum=${dupCreatedSum}`);
  if (stormFailures > 0) flagAnomaly("P1", "Day1-Concurrency", "20并发请求出现失败响应", `failedCalls=${stormFailures}`, stormRes.filter((r) => !r.ok).slice(0, 3));

  const buyerOpenid = "oid_sim_buyer_01";
  await callApi("auth.login", { phone: "13988887777" }, { app: "mp-buyer", openid: buyerOpenid });
  const buyerAddrId = (await callApi("buyer.saveAddress", { contactName: "压测买家", contactPhone: "13988887777", province: "浙江省", city: "杭州市", district: "西湖区", detail: "文三路100号", isDefault: true }, { app: "mp-buyer", openid: buyerOpenid })).data?._id;
  let mpOrdersCreated = 0, firstMpErr = "";
  for (let i = 0; i < 40; i++) {
    const ord = await callApi("buyer.createOrder", { productId: i < 12 ? "prod_sim_tz-hot-02_rdy" : "prod_sim_tz-hot-01_mto", receiverAddrId: buyerAddrId, qty: 1 }, { app: "mp-buyer", openid: buyerOpenid, silent: true });
    const oid = ord.data?.order?._id ?? ord.data?.orderId;
    if (ord.ok && oid) { mpOrdersCreated++; await fetch(`${BASE_URL}/__dev/simulate-wxpay`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId: oid }) }); }
    else if (!firstMpErr) firstMpErr = `${ord.code}: ${ord.message}`;
  }
  const oversellProbe = await callApi("buyer.createOrder", { productId: "prod_sim_tz-hot-02_rdy", receiverAddrId: buyerAddrId, qty: 1 }, { app: "mp-buyer", openid: buyerOpenid, silent: true });
  if (oversellProbe.ok) flagAnomaly("P0", "Day1-MPBuyer", "现货库存耗尽后仍允许超卖下单", "12 件现货卖空后第 13 单未被拦截");
  if (mpOrdersCreated < 40) flagAnomaly("P1", "Day1-MPBuyer", "小程序买家连续下单部分受阻", `仅成功 ${mpOrdersCreated}/40 笔（${firstMpErr}）`);

  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.05, rejectRate: 0.10, maxProcess: 200, leaveSomeStalled: 4, rounds: 2 });

  simNow = await advanceTime(DAY_MS);
  await mustAdmin("admin.commitDouyinCsv", { orderRows: makeDouyinBatch(80, { day: 2, includeMerges: true, includeUrgent: true }), confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true });
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.05, rejectRate: 0.10, maxProcess: 260, leaveSomeStalled: 4, rounds: 3 });
  auditInvariants("Day 2", simNow);

  console.log("  [Day 3-4] +160 orders, 60 refunds across 6 states, 4 dirty-address mutations, 30h stall watchdog");
  simNow = await advanceTime(DAY_MS);
  await mustAdmin("admin.commitDouyinCsv", {
    orderRows: makeDouyinBatch(160, { day: 3, includeMerges: true }),
    refundRows: allDouyinExtIds.slice(0, 60).map((oid, idx) => ({ externalOrderId: oid, refundStatus: idx % 2 === 0 ? "退款中" : "退款成功", reason: idx % 3 === 0 ? "拍错了/不喜欢" : "等不及发货" })),
    confirmZeroRefundsToday: false, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true,
  });
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.04, rejectRate: 0.08, maxProcess: 260, leaveSomeStalled: 4, rounds: 2 });

  for (const w of weavers.slice(0, 4)) {
    await mustAdmin("admin.syncWeaverDoudianAddress", { userId: w.userId, state: "dirty_addr_changed", doudianShopId: "D1" });
    const preflight = await mustAdmin("admin.checkWeaverAddressDeletePreflight", { userId: w.userId, doudianShopId: "D1" });
    if (preflight.inFlightPackageIds && preflight.inFlightPackageIds.length > 0 && preflight.canDelete) flagAnomaly("P0", "Day3-Lock1", "有在途包裹织女通过了删址预检 Lock1", `${w.weaverNo} inFlight=${preflight.inFlightPackageIds.length}`);
  }
  simNow = await advanceTime(32 * HOUR_MS);
  await mustAdmin("cron.fiveMinuteWatchdog", {});
  simNow = await alignClockTo10amCst();
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.05, rejectRate: 0.08, maxProcess: 300, rounds: 3 });
  auditInvariants("Day 4", simNow);

  console.log("  [Day 5-6] +200 orders (600 total), bulk pickup_scheduled -> shipped -> signed + weight-diff bills + tax-brake check");
  simNow = await advanceTime(DAY_MS);
  await mustAdmin("admin.commitDouyinCsv", { orderRows: makeDouyinBatch(200, { day: 5, includeMerges: true, includeUrgent: true }), confirmZeroRefundsToday: true, doudianShopId: "D1", dispatchableAtMs: simNow - 1000, autoDispatchNow: true });
  await mustAdmin("cron.dispatchTick", {});
  await processProductionWave({ declineRate: 0.03, rejectRate: 0.05, maxProcess: 400, rounds: 3 });

  const queue = await mustAdmin("admin.listDoudianDispatchQueue", {});
  const readyExtIds: Array<{ extId: string; trackingNo: string; pkgId: string }> = [];
  let tnSeq = 1;
  for (const g of queue.groups ?? []) {
    if (g.blockedReason) continue;
    for (const p of g.packages ?? []) if (p.externalOrderIds?.[0]) readyExtIds.push({ extId: p.externalOrderIds[0], pkgId: p.packageId, trackingNo: `321588800${String(tnSeq++).padStart(6, "0")}` });
  }
  if (readyExtIds.length > 0) {
    await mustAdmin("admin.importDouyinLogistics", { rows: readyExtIds.map((x) => ({ externalOrderId: x.extId, trackingNo: x.trackingNo, carrierCode: "yunda" })) });
    auditInvariants("Day 5 (pickup_scheduled)", simNow);
    simNow = await advanceTime(4 * HOUR_MS);
    stats.totalShipped += (await mustAdmin("admin.importDouyinLogistics", { rows: readyExtIds.map((x) => ({ externalOrderId: x.extId, trackingNo: x.trackingNo, carrierCode: "yunda", pickedUpAtMs: simNow - 30 * 60_000 })) })).shippedUpdated ?? 0;
    await mustAdmin("admin.reconcileDouyinShippingBills", { bills: readyExtIds.map((x, idx) => ({ trackingNo: x.trackingNo, totalCostFen: idx % 3 === 0 ? 400 : 320, billKey: idx % 3 === 0 ? `bill_${x.trackingNo}_diff` : `bill_${x.trackingNo}_base` })) });
    await callApi("admin.recordAutoReship", { packageId: readyExtIds[0]!.pkgId, failedTrackingNo: readyExtIds[0]!.trackingNo, failedCarrierCode: "yunda", newTrackingNo: "ZT888899990001", newCarrierCode: "zhongtong", reason: "24h未揽件" }, { admin: true, silent: true });
    simNow = await advanceTime(2 * DAY_MS);
    stats.totalSigned += (await mustAdmin("admin.importDouyinLogistics", { rows: readyExtIds.slice(2).map((x) => ({ externalOrderId: x.extId, trackingNo: x.trackingNo, carrierCode: "yunda", pickedUpAtMs: simNow - 2 * DAY_MS, signedAtMs: simNow - HOUR_MS })) })).signedUpdated ?? 0;
  }

  const brake85 = computeTaxBrakeSafeStock({ baseSafeQty: 20, readyStockQty: 4, currentMonthSalesFen: 8_500_000, unitPriceFen: 5900 });
  const brake96 = computeTaxBrakeSafeStock({ baseSafeQty: 20, readyStockQty: 4, currentMonthSalesFen: 9_600_000, unitPriceFen: 5900 });

  console.log("  [Day 7-14] Time-traveling through 7d settle, weekly yarn claim CSV, and 14d bank payout CSV");
  for (let d = 7; d <= 14; d++) {
    simNow = await advanceTime(DAY_MS);
    const settle = await mustAdmin("cron.dailySettleAndReconcile", {});
    if (Array.isArray(settle.mismatches) && settle.mismatches.length > 0) flagAnomaly("P0", `Day ${d}-Settle`, "日终财务对账发现账目不平", `${settle.mismatches.length} 笔 mismatch`, settle.mismatches.slice(0, 3));
    if (d === 9) { await mustAdmin("cron.dailyDueAndStockAlert", {}); await mustAdmin("cron.weeklyGovernance", {}); }
    auditInvariants(`Day ${d}`, simNow);
  }

  simNow = await advanceTime(DAY_MS);
  const finalSettle = await mustAdmin("cron.dailySettleAndReconcile", {});
  if (Array.isArray(finalSettle.mismatches) && finalSettle.mismatches.length > 0) flagAnomaly("P0", "Day 15-Settle", "终轮财务对账发现账目不平", `${finalSettle.mismatches.length} 笔 mismatch`, finalSettle.mismatches.slice(0, 3));
  const overdueUnsettled = (readDb().orderPackages ?? []).filter((p) => p.status === "signed" && typeof p.settleEligibleAt === "number" && p.settleEligibleAt <= simNow);
  if (overdueUnsettled.length > 0) flagAnomaly("P1", "Day 15-SettleCap", "日终结款存在到期未清零的 signed 包裹（扫批上限不足）", `overdueUnsettled=${overdueUnsettled.length}`);

  const dbBeforeClaim = readDb(), addrByOwner = new Map<string, string>();
  for (const a of dbBeforeClaim.addresses ?? []) if (a.type === "weaver_send" && !addrByOwner.has(a.ownerUserId)) addrByOwner.set(a.ownerUserId, a._id);
  const eligibleAccounts = (dbBeforeClaim.weaverAccounts ?? []).filter((a) => (a.yarnPoolBalanceFen ?? 0) >= 1530);
  for (const acc of eligibleAccounts.slice(0, 15)) {
    const w = weaverById.get(acc.userId ?? acc.weaverId ?? ""), addrId = w ? addrByOwner.get(w.userId) : undefined;
    if (w && addrId && (await callApi("weaver.submitYarnClaim", { sendAddrId: addrId, items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }] }, { app: "mp-weaver", openid: w.openid, silent: true })).ok) stats.totalYarnClaims++;
  }
  if (eligibleAccounts.length > 0 && stats.totalYarnClaims === 0) flagAnomaly("P1", "Day15-YarnClaim", "有可兑毛线织女但周度毛线申领全部失败", `eligible=${eligibleAccounts.length}, claimed=0`);

  const claimWeekKey = readDb().yarnClaims?.[0]?.weekKey;
  const yarnCsvResult = claimWeekKey ? await callApi("admin.exportSupplierYarnCsv", { weekKey: claimWeekKey }, { admin: true, silent: true }) : null;
  const bankCsvResult = await callApi("admin.exportBankPayoutCsv", { excelSafeBankCard: true }, { admin: true, silent: true });
  let bankPaidOk = false;
  if (bankCsvResult.ok && bankCsvResult.data?.batchId) {
    const confirmPaid = await callApi("admin.confirmBankPayoutPaid", { batchId: bankCsvResult.data.batchId }, { admin: true, silent: true });
    bankPaidOk = Boolean(confirmPaid.ok);
    if (!bankPaidOk) flagAnomaly("P0", "Day14-Payout", "确认工资批次打款落账失败", confirmPaid.message ?? "unknown");
    const postPayRec = await mustAdmin("cron.dailySettleAndReconcile", {});
    if (Array.isArray(postPayRec.mismatches) && postPayRec.mismatches.length > 0) flagAnomaly("P0", "Day14-PostPayReconcile", "工资核销后复式账本借贷失衡", `${postPayRec.mismatches.length} mismatches`);
  }
  if (stats.totalShipped === 0 || stats.totalSigned === 0) flagAnomaly("P1", "Day5-Logistics", "模拟流水线未跑通大批量实揽与签收", `shipped=${stats.totalShipped}, signed=${stats.totalSigned}`);
  if (!bankCsvResult.ok || Number(bankCsvResult.data?.payeeCount ?? 0) === 0) flagAnomaly("P1", "Day14-Payout", "14天周期未产生可结款工资批次", JSON.stringify(bankCsvResult));

  console.log("  [Read Bench] Measuring heavy Admin read endpoints under 600-order / 120-weaver DB (10 iterations each)");
  for (let i = 0; i < 10; i++) {
    for (const act of ["admin.overview", "admin.listWeavers", "admin.listDoudianDispatchQueue", "admin.liveSafeStockPlan", "admin.getAnalyticsSummary", "admin.listCatalogStudioAssets"]) await mustAdmin(act, {});
  }

  const finalDb = readDb(), pkgStatusCounts: Record<string, number> = {};
  for (const p of finalDb.orderPackages ?? []) pkgStatusCounts[p.status] = (pkgStatusCounts[p.status] ?? 0) + 1;
  return {
    totalOrdersIngested: allDouyinExtIds.length + mpOrdersCreated, douyinOrders: allDouyinExtIds.length, mpOrders: mpOrdersCreated,
    totalPackagesInDb: (finalDb.orderPackages ?? []).length, pkgStatusCounts,
    hardStyleCheck: { totalHardPkgs: hardPkgs.length, assigned: hardAssigned, pendingOrHold: hardPkgs.length - hardAssigned },
    productionFlow: { totalOffersAccepted: stats.totalOffersAccepted, totalOffersDeclined: stats.totalOffersDeclined, totalQcPassed: stats.totalQcPassed, totalQcRejected: stats.totalQcRejected, totalSealed: stats.totalSealed, totalShipped: stats.totalShipped, totalSigned: stats.totalSigned },
    finance: {
      eligibleYarnPoolWeavers: eligibleAccounts.length, totalYarnClaims: stats.totalYarnClaims,
      yarnCsvExportOk: Boolean(yarnCsvResult?.ok), yarnCsvClaimCount: yarnCsvResult?.data?.exportedClaimCount ?? 0,
      bankPayoutExportOk: Boolean(bankCsvResult?.ok), bankPayoutConfirmedPaid: bankPaidOk,
      bankPayoutPayees: bankCsvResult?.data?.payeeCount ?? 0, bankPayoutTotalFen: bankCsvResult?.data?.totalAmountFen ?? 0,
      ledgerEntryCount: (finalDb.ledgerEntries ?? []).length,
    },
    taxBrake: { at85k: brake85, at96k: brake96 },
    dbFileSizeKb: Number((fs.statSync(path.join(DATA_DIR, "db.json")).size / 1024).toFixed(1)),
  };
}

let server: IsolatedServerHandle | null = null;
try {
  console.log(`Starting isolated production simulation server on ${BASE_URL} (dataDir=${DATA_DIR})...`);
  server = await startIsolatedServer({ port: PORT, dataDir: DATA_DIR, runId: RUN_TAG });
  await client.bootstrap();
  const phaseA = await runPhaseASeed(), phaseB = await runPhaseBL2WorkstationChaos(), phaseC = await runPhaseC14DaySim(phaseA.weavers, phaseA.reviewerTokens);
  const latencies = summarizeLatencies(), BULK_ACTIONS = new Set(["admin.commitDouyinCsv", "cron.dispatchTick", "admin.importDouyinLogistics"]);
  for (const [act, stat] of Object.entries(latencies).filter(([a, v]) => v.p95Ms >= (BULK_ACTIONS.has(a) ? 350 : 150)).sort((a, b) => b[1].p95Ms - a[1].p95Ms)) {
    flagAnomaly(stat.p95Ms >= 500 ? "P1" : "P2", "Performance", `接口 ${act} 在大数据量下偏慢`, `P50=${stat.p50Ms}ms, P95=${stat.p95Ms}ms, Max=${stat.maxMs}ms (n=${stat.count})`, stat);
  }
  const reportPath = path.join(PERF_ROOT, "report-latest.json");
  fs.writeFileSync(reportPath, JSON.stringify({
    runTag: RUN_TAG, generatedAt: new Date().toISOString(), port: PORT, dataDir: DATA_DIR, phaseB_L2: phaseB, phaseC_L1: phaseC, latencies,
    errorCounts: Object.fromEntries([...actionErrors.entries()].map(([k, v]) => [k, { count: v.length, samples: v.slice(0, 3) }])), anomalies, checkpoints,
  }, null, 2), "utf8");
  console.log(`\nPRODUCTION SIMULATION SUMMARY | Report: ${reportPath} | DB: ${phaseC.dbFileSizeKb} KB | Packages: ${phaseC.totalPackagesInDb} | Anomalies: ${anomalies.length}`);
  for (const a of anomalies) console.log(`  - [${a.severity}] (${a.phase}) ${a.title}: ${a.detail}`);
  if (KEEP_SERVER) { console.log(`\n--keep-server active: ${BASE_URL} stays online.`); await new Promise(() => {}); }
} finally {
  if (server && !KEEP_SERVER) await server.stop();
}

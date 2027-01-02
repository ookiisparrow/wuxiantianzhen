#!/usr/bin/env node
/**
 * Plan B · 30-Day Full Lifecycle & Livestream Surge Stress Runner.
 * Runs against an isolated real HTTP `scripts/dev-server.ts` on 127.0.0.1:3898.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import {
  DAY_MS, HOUR_MS, MINUTE_MS, computeTaxBrakeSafeStock, evaluatePageCaptureOverflow, formatWeaverShortCode, inferProvinceShortCode, inferRegionFromProvince, nextNonFourShortSeq,
  type CloudActionOutput, type CloudCallArgs, type DispatchOfferDoc, type ExternalOrderIndexDoc, type LedgerEntryDoc, type OrderDoc, type OrderPackageDoc,
  type OrdersPullResult, type RegionCode, type SharedCloudActionName, type ShipmentDoc, type StockSyncTarget, type UserDoc,
  type WeaverAccountDoc, type WeaverStockDoc,
} from "@wxtz/shared";
import {
  WorkstationAutopilotEngine, buildSimpleXlsxBuffer, scanAndIngestCsvHotFolder,
  type DoudianEgoCdpDriver, type SalesChannelAdapter, type WorkstationCloudClient,
} from "@wxtz/workstation";
import { BASE_YARNS } from "../dev/catalog.mjs";
import {
  SimHttpClient, createRng, formatCstDateTime, parseCsvLine, parseYuanStringToFen, percentile,
  readDbSnapshot, runBounded, startIsolatedServer, verifyPersistedDoubleEntryLedger,
  type IsolatedServerHandle,
} from "./_lib/cloudSim.ts";
import { runPlanBP2Thresholds, saveSanitizedPlanBDb } from "./_lib/planBP2Benchmarks.ts";

const SIM_PORT = Number(process.env.WXTZ_PLAN_B_PORT || 3898);
const SIM_HOST = "127.0.0.1";
const BASE_URL = `http://${SIM_HOST}:${SIM_PORT}`;
const ADMIN_PASSCODE = "PlanB_30Day_Sim_Pass_2026!";
const DAY1_10AM_CST_MS = Date.UTC(2027, 2, 1, 2, 0, 0);
const dayAt = (day: number, hourCst = 10, min = 0): number => DAY1_10AM_CST_MS + (day - 1) * DAY_MS + (hourCst - 10) * HOUR_MS + min * MINUTE_MS;

const rng = createRng(20270301);
const pad2 = (n: number): string => String(n).padStart(2, "0");
const makeOrderId = (day: number, seq: number, child = 1): string => `7492703${pad2(day)}${String(seq).padStart(5, "0")}${pad2(child)}${((seq + child) % 9) + 1}9`;
const makeParentOrderId = (day: number, groupSeq: number): string => `7492703${pad2(day)}${String(groupSeq).padStart(5, "0")}99${(groupSeq % 9) + 1}1`;

function verifyDeflateXlsx(buf: Buffer, label: string): void {
  assert.ok(buf.length > 64 && buf.readUInt32LE(0) === 0x04034b50 && buf.readUInt16LE(8) === 8, `${label}: invalid DEFLATE xlsx`);
}

interface TypedDbSnapshot {
  collections: {
    users: UserDoc[]; orders: OrderDoc[]; orderPackages: OrderPackageDoc[]; externalOrderIndex: ExternalOrderIndexDoc[];
    shipments: ShipmentDoc[]; dispatchOffers: DispatchOfferDoc[]; weaverAccounts: WeaverAccountDoc[];
    weaverStock: WeaverStockDoc[]; ledgerEntries: LedgerEntryDoc[];
    settlementBatches: Array<{ _id: string; items: Array<{ weaverId: string }> }>;
  };
}
const readDbJson = (dbFilePath: string): TypedDbSnapshot => readDbSnapshot(dbFilePath) as unknown as TypedDbSnapshot;

const SURNAMES = ["林", "陈", "周", "吴", "郑", "王", "赵", "孙", "钱", "李", "沈", "徐", "朱", "胡", "郭", "何", "高", "罗", "梁", "谢"];
const GIVEN_A = ["巧", "静", "敏", "秀", "芳", "梅", "兰", "春", "秋", "慧", "雅", "清", "柔", "暖", "心"];
const GIVEN_B = ["珍", "娟", "丽", "萍", "霞", "玲", "英", "华", "莹", "雪", "雯", "婷", "芸", "蕾", "瑶"];
const chineseWeaverName = (idx: number): string =>
  `${SURNAMES[idx % SURNAMES.length]!}${GIVEN_A[Math.floor(idx / SURNAMES.length) % GIVEN_A.length]!}${GIVEN_B[Math.floor(idx / (SURNAMES.length * 2)) % GIVEN_B.length]!}`;

const JZH_CITIES: ReadonlyArray<readonly [string, string, string]> = [
  ["浙江省", "杭州市", "余杭区"], ["浙江省", "嘉兴市", "南湖区"], ["浙江省", "宁波市", "鄞州区"], ["浙江省", "温州市", "鹿城区"],
  ["江苏省", "苏州市", "吴中区"], ["江苏省", "南京市", "玄武区"], ["江苏省", "无锡市", "滨湖区"], ["上海市", "上海市", "徐汇区"], ["上海市", "上海市", "浦东新区"],
];
const NATIONAL_CITIES: ReadonlyArray<readonly [string, string, string]> = [
  ["广东省", "广州市", "天河区"], ["广东省", "深圳市", "南山区"], ["山东省", "济南市", "历下区"], ["山东省", "青岛市", "市南区"],
  ["河南省", "郑州市", "金水区"], ["湖北省", "武汉市", "武昌区"], ["湖南省", "长沙市", "岳麓区"], ["四川省", "成都市", "锦江区"],
  ["福建省", "福州市", "鼓楼区"], ["北京市", "北京市", "朝阳区"], ["河北省", "石家庄市", "长安区"], ["江西省", "南昌市", "东湖区"],
  ["陕西省", "西安市", "雁塔区"], ["重庆市", "重庆市", "渝北区"],
];
const REMOTE_CITIES: ReadonlyArray<readonly [string, string, string]> = [
  ["新疆维吾尔自治区", "乌鲁木齐市", "天山区"], ["西藏自治区", "拉萨市", "城关区"], ["青海省", "西宁市", "城中区"],
];
const BUYER_PROVINCES_MIX: ReadonlyArray<readonly [string, string]> = [
  ["浙江省", "杭州市"], ["江苏省", "苏州市"], ["上海市", "上海市"], ["浙江省", "宁波市"], ["广东省", "深圳市"],
  ["广东省", "广州市"], ["北京市", "北京市"], ["四川省", "成都市"], ["湖北省", "武汉市"], ["山东省", "青岛市"],
];
const BASE_YARN_IDS = BASE_YARNS.map(([id]) => id);

interface SeededWeaver {
  userId: string; openid: string; phone: string; weaverNo: string; realName: string;
  province: string; city: string; district: string; regionCode: RegionCode;
  group: "jzh" | "national" | "remote"; creditScore: number; dailyCapacityMin: number; stickers: string[];
}
interface SeededStyle { skuCode: string; name: string; standardMin: number; craftFeeFen: number; yarnPoolAccrualFen: number; weaverShipShareFen: number; retailPriceFen: number; highValue: boolean; tightYarn: boolean; }
interface FulfilledPkgTracker {
  packageId: string; externalOrderIds: string[]; weaverId: string; trackingNo: string;
  shipDay: number; pickedUpAtMs: number; targetSignDay: number; signedAtMs?: number;
  stageTag: "normal_settle" | "stage3_cancel_pickup" | "stage4_in_transit" | "stage5_signed_return" | "stage6_rejected_refund";
}

function createClockApi() {
  const http = new SimHttpClient(BASE_URL);
  let adminTokenExpiresAt = 0, currentNowMs = DAY1_10AM_CST_MS;
  const ensureAdminSession = async (nowMs: number) => {
    currentNowMs = nowMs;
    if (http.adminToken && nowMs < adminTokenExpiresAt - HOUR_MS) return;
    const res = await http.call<{ token: string; expiresAt: number }>("admin.login", { passcode: ADMIN_PASSCODE, operatorId: "usr_admin_sim", persistDevice: false }, { nowUtcMs: nowMs, adminToken: "" });
    http.adminToken = res.data!.token; adminTokenExpiresAt = res.data!.expiresAt;
  };
  return {
    getNow: () => currentNowMs,
    ensureAdminSession,
    admin: async <T = unknown>(action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> => { const ts = nowMs ?? currentNowMs; await ensureAdminSession(ts); return (await http.call<T>(action, payload, { nowUtcMs: ts })).data as T; },
    adminExpectError: async (action: string, payload: Record<string, unknown>, nowMs?: number) => { const ts = nowMs ?? currentNowMs; await ensureAdminSession(ts); return http.call(action, payload, { nowUtcMs: ts, allowError: true }); },
    weaver: async <T = unknown>(openid: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> => (await http.call<T>(action, payload, { app: "mp-weaver", openid, nowUtcMs: nowMs ?? currentNowMs })).data as T,
    buyer: async <T = unknown>(openid: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> => (await http.call<T>(action, payload, { app: "mp-buyer", openid, nowUtcMs: nowMs ?? currentNowMs })).data as T,
    buyerRaw: <T = unknown>(openid: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number) => http.call<T>(action, payload, { app: "mp-buyer", openid, nowUtcMs: nowMs ?? currentNowMs, allowError: true }),
    reviewer: async <T = unknown>(openid: string, reviewerToken: string, action: string, payload: Record<string, unknown> = {}, nowMs?: number): Promise<T> => (await http.call<T>(action, payload, { app: "mp-weaver", openid, reviewerToken, nowUtcMs: nowMs ?? currentNowMs })).data as T,
    getLatencyStats: () => { const o = http.summarizeLatencies().overall; return { totalCalls: o.count, avgMs: o.mean, minMs: o.min, p50Ms: o.p50, p95Ms: o.p95, p99Ms: o.p99, maxMs: o.max }; },
  };
}

function verifyBankCsv(csvContent: string, expectedPayees: number, expectedTotalFen: number, label: string): number {
  const lines = csvContent.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim().length > 0);
  assert.equal(lines.length - 1, expectedPayees, `${label}: row count mismatch`);
  let csvSumFen = 0;
  for (let r = 1; r < lines.length; r++) {
    const cols = parseCsvLine(lines[r]!);
    assert.ok(cols.length >= 4);
    csvSumFen += parseYuanStringToFen(cols[2]!);
  }
  assert.equal(csvSumFen, expectedTotalFen, `${label}: Fen sum mismatch`);
  return csvSumFen;
}

async function main(): Promise<void> {
  const cli = parseArgs({
    options: {
      out: { type: "string" },
      "save-redacted-db": { type: "string" },
      "run-id": { type: "string" },
      "git-head": { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const tStart = performance.now();
  const rawRunId = cli.values["run-id"];
  if (rawRunId !== undefined && rawRunId.trim().length === 0) {
    throw new Error("--run-id must be a non-empty string when specified");
  }
  const runId = rawRunId !== undefined ? rawRunId.trim() : `sim-plan-b-${Date.now()}`;
  const rawGitHead = cli.values["git-head"];
  if (rawGitHead !== undefined && !/^[0-9a-f]{7,40}$/i.test(rawGitHead.trim())) {
    throw new Error(`--git-head must be a 7-40 hex SHA, got "${rawGitHead}"`);
  }
  let gitHead: string;
  if (rawGitHead !== undefined) {
    gitHead = rawGitHead.trim();
  } else {
    try {
      gitHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to resolve git HEAD (${msg}); pass --git-head <7-40 hex SHA> when running outside a git checkout`);
    }
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-sim-plan-b-"));
  const tmpDataDir = path.join(tmpRoot, "data"), tmpHotFolder = path.join(tmpRoot, "hotfolder");
  fs.mkdirSync(tmpDataDir, { recursive: true }); fs.mkdirSync(tmpHotFolder, { recursive: true });

  let server: IsolatedServerHandle | null = null, cleanupPromise: Promise<void> | null = null;
  const runCleanup = (): Promise<void> => (cleanupPromise ??= (async () => { const s = server; server = null; if (s) await s.stop(); try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} })());
  const onSigInt = () => { void runCleanup().finally(() => process.exit(130)); };
  const onSigTerm = () => { void runCleanup().finally(() => process.exit(143)); };
  process.on("SIGINT", onSigInt); process.on("SIGTERM", onSigTerm);

  try {
    server = await startIsolatedServer({
      host: SIM_HOST, port: SIM_PORT, dataDir: tmpDataDir, runId, passcode: ADMIN_PASSCODE,
      envOverrides: { WXTZ_OVERRIDE_PATH: path.join(tmpRoot, "locators.override.json"), WXTZ_WORKSTATION_TOKEN: `plan_b_tok_${crypto.randomBytes(12).toString("hex")}` },
      timeoutMs: 15_000,
    });
    const dbFilePath = server.dbFile, baselineDb = readDbJson(dbFilePath);
    const seedPackageIds = new Set<string>(baselineDb.collections.orderPackages.map((p) => p._id));
    const seedOrderIds = new Set<string>(baselineDb.collections.orders.map((o) => o._id));
    const dailyNewDouyinOrders = new Map<number, number>();
    const addDailyOrders = (day: number, count: number) => {
      dailyNewDouyinOrders.set(day, (dailyNewDouyinOrders.get(day) ?? 0) + count);
    };

    const api = createClockApi();
    await api.ensureAdminSession(dayAt(1, 9, 0));
    await api.admin("admin.updateSettings", {
      doudian: { presaleCoolMin: 120, spotCoolMin: 30 },
      dispatch: { douyinHorizonDays: 5, miniappHorizonDays: 3, dispatchStart: "08:00", dispatchEnd: "22:00" },
      finance: { legalEntityId: "sole_prop", monthlyRevenueTaxAlertFen: 8_000_000, taxBrakeFen: 9_500_000, solePropMonthlyCeilingFen: 10_000_000 },
    });

    const upsertTightYarn = (unitCostFen: number, status: "active" | "out_of_stock") =>
      api.admin<{ impactedStyleIds: string[] }>("admin.upsertYarn", { _id: "YARN-TIGHT-14", name: "限量稀缺冰岛绒", brand: "江南线厂", itemType: "yarn", isBase12: false, isMaterialPack: false, unitWeightG: 50, unitCostFen, supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-014", status });
    await api.admin("admin.upsertYarn", { _id: "YARN-GOLD-13", name: "金丝棉线", brand: "江南线厂", itemType: "yarn", isBase12: false, isMaterialPack: false, unitWeightG: 50, unitCostFen: 600, supplierId: "SUP_JZH_01", supplierSkuCode: "JZH-4P-013", status: "active" });
    await upsertTightYarn(550, "active");

    const styles: SeededStyle[] = [];
    for (let i = 1; i <= 20; i++) {
      const skuCode = `SKU-SIM-${pad2(i)}`, highValue = i === 18 || i === 19, tightYarn = i === 20;
      const standardMin = highValue ? 140 : tightYarn ? 90 : 45 + (i % 5) * 15;
      const craftFeeFen = highValue ? 5800 + (i - 18) * 700 : tightYarn ? 2600 : 1800 + (i % 6) * 250;
      const retailPriceFen = highValue ? 15800 + (i - 18) * 3000 : tightYarn ? 6800 : 4600 + (i % 5) * 250;
      const primaryYarn = tightYarn ? "YARN-TIGHT-14" : highValue ? "YARN-GOLD-13" : BASE_YARN_IDS[(i - 1) % BASE_YARN_IDS.length]!;
      const yarnBom = tightYarn ? [{ yarnCode: "YARN-TIGHT-14", netWeightG: 30 }] : [{ yarnCode: primaryYarn, netWeightG: highValue ? 35 : 20 }, { yarnCode: BASE_YARN_IDS[i % BASE_YARN_IDS.length]!, netWeightG: highValue ? 20 : 10 }];
      const yarnPoolAccrualFen = highValue ? 900 : tightYarn ? 420 : 450;
      const name = tightYarn ? "稀缺线材限定款·小云朵" : highValue ? `高定收藏手工玩偶 ${pad2(i)}` : `天真手作挂件 ${pad2(i)}`;
      styles.push({ skuCode, name, standardMin, craftFeeFen, yarnPoolAccrualFen, weaverShipShareFen: 300, retailPriceFen, highValue, tightYarn });

      const patId = `pat_sim_${pad2(i)}`;
      await api.admin("admin.upsertPattern", { _id: patId, skuCode, version: 1, status: "approved", parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "环起 6 短针", stitchCount: 6 }, { rowNo: 2, text: "6 加针（共 12 针）", stitchCount: 12 }, { rowNo: 3, text: "不加不减 12 短针收口", stitchCount: 12 }] }] });
      await api.admin("admin.upsertStyle", { _id: skuCode, name, patternId: patId, standardMin, riskClass: "core", yarnBom, wasteRateBp: 1000, extraAccessoryCostFen: highValue ? 150 : 50, yarnPoolAccrualFen, craftFeeFen, weaverShipShareFen: 300, requiresEnrollment: tightYarn, autoSyncDoudianStock: true, doudianProductId: `37000000000000${pad2(i)}`, status: "active" });
      await api.admin("admin.upsertProduct", { _id: `prod_sim_${pad2(i)}`, skuCode, saleType: "made_to_order", title: name, priceFen: retailPriceFen, buyerShipFeeFen: 0, isOnSale: true, sortOrder: i, coverFileIds: [], detailFileIds: [] });
    }

    const tightBase = { _id: "SKU-SIM-20", name: "稀缺线材限定款·小云朵", patternId: "pat_sim_20", standardMin: 90, riskClass: "core", yarnBom: [{ yarnCode: "YARN-TIGHT-14", netWeightG: 30 }], wasteRateBp: 1000, extraAccessoryCostFen: 50, craftFeeFen: 2600, weaverShipShareFen: 300, requiresEnrollment: true, status: "active" };
    assert.equal((await api.adminExpectError("admin.upsertStyle", { ...tightBase, yarnPoolAccrualFen: 100 })).ok, false);
    assert.ok((await upsertTightYarn(900, "active")).impactedStyleIds.includes("SKU-SIM-20"));
    await upsertTightYarn(550, "out_of_stock");
    assert.equal((await api.adminExpectError("admin.upsertStyle", { ...tightBase, yarnPoolAccrualFen: 420 })).ok, false);
    await upsertTightYarn(550, "active");

    let nextWeaverSeq = 101;
    const weavers: SeededWeaver[] = Array.from({ length: 150 }, (_, idx) => {
      const i = idx + 1, group: SeededWeaver["group"] = i <= 70 ? "jzh" : i <= 140 ? "national" : "remote";
      const [province, city, district] = group === "jzh" ? JZH_CITIES[(i - 1) % JZH_CITIES.length]! : group === "national" ? NATIONAL_CITIES[(i - 71) % NATIONAL_CITIES.length]! : REMOTE_CITIES[(i - 141) % REMOTE_CITIES.length]!;
      const isSeniorSkip = i % 3 !== 0;
      const regionCode = inferRegionFromProvince(province);
      const seq = nextNonFourShortSeq(nextWeaverSeq);
      nextWeaverSeq = seq + 1;
      const weaverNo = formatWeaverShortCode(inferProvinceShortCode(province, regionCode), 26, seq);
      return {
        userId: `usr_sim_w_${String(i).padStart(3, "0")}`, openid: `oid_sim_w_${String(i).padStart(3, "0")}`, phone: `138${String(30000000 + i)}`,
        weaverNo, realName: chineseWeaverName(i),
        province, city, district, regionCode, group,
        creditScore: group === "remote" ? 100 : isSeniorSkip ? 125 : i % 6 === 0 ? 94 : 110,
        dailyCapacityMin: isSeniorSkip ? 480 + (i % 3) * 60 : 240 + (i % 3) * 60, stickers: [],
      };
    });

    await runBounded(weavers, 10, async (w, idx) => {
      const i = idx + 1;
      await api.admin("admin.upsertWeaverProfile", {
        userId: w.userId, phone: w.phone, realName: w.realName, nickname: `${w.realName}手作`, weaverNo: w.weaverNo, regionCode: w.regionCode,
        pool: w.group === "remote" ? "mp" : "live",
        ...(w.group === "remote" ? { shippingMode: "self_dropoff" } : { doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup" }),
        acceptingOrders: true, dailyCapacityMin: w.dailyCapacityMin, creditScore: w.creditScore,
        bankName: w.group === "jzh" ? "招商银行杭州分行" : "中国工商银行营业部", bankCardNo: `6222021202003000${String(i).padStart(3, "0")}`,
        sendAddress: { province: w.province, city: w.city, district: w.district, detail: `手作工坊 ${i} 号` },
        ...(i <= 6 ? { stockBySku: { "SKU-SIM-01": 2, "SKU-SIM-02": 1 } } : {}),
      });
    });
    const weaverById = new Map(weavers.map((w) => [w.userId, w]));

    await api.admin("admin.toggleStyleEnrollment", { weaverId: weavers[0]!.userId, skuCode: "SKU-SIM-20", certified: true });
    await api.admin("admin.toggleStyleEnrollment", { weaverId: weavers[1]!.userId, skuCode: "SKU-SIM-20", certified: true });
    await api.admin("admin.upsertProduct", { _id: "prod_sim_01_ready", skuCode: "SKU-SIM-01", saleType: "ready_stock", title: "现货·天真手作挂件 01", priceFen: styles[0]!.retailPriceFen, buyerShipFeeFen: 0, isOnSale: true, sortOrder: 99, coverFileIds: [], detailFileIds: [] });

    const baselineStockPlan = await api.admin<Record<string, { craftCapacity: number; taxBrake: { brakeLevel: string } }>>("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" });
    assert.ok(baselineStockPlan["SKU-SIM-01"]?.taxBrake.brakeLevel === "normal" && (baselineStockPlan["SKU-SIM-20"]?.craftCapacity ?? 9999) < (baselineStockPlan["SKU-SIM-01"]?.craftCapacity ?? 0) / 5);

    await api.weaver("oid_remote_cand_01", "auth.login", { phone: "13999000101", nickname: "新疆申请人" });
    assert.equal((await api.weaver<{ silentPool?: string }>("oid_remote_cand_01", "weaver.funnelStep1", { province: "新疆维吾尔自治区", city: "乌鲁木齐市", ageConfirmed: true, quizCorrectCount: 8, portfolioPhotoFileIds: ["cloud://local/p1.jpg", "cloud://local/p2.jpg", "cloud://local/p3.jpg"] })).silentPool, "reserve");

    const freshWaveWeavers: SeededWeaver[] = Array.from({ length: 20 }, (_, idx) => {
      const i = idx + 1;
      const [province, city, district] = JZH_CITIES[idx % JZH_CITIES.length]!;
      const seq = nextNonFourShortSeq(nextWeaverSeq);
      nextWeaverSeq = seq + 1;
      return {
        userId: `usr_sim_fw_${String(i).padStart(2, "0")}`,
        openid: `oid_sim_fw_${String(i).padStart(2, "0")}`,
        phone: `138${String(31000000 + i)}`,
        weaverNo: formatWeaverShortCode(inferProvinceShortCode(province, "jzh"), 26, seq),
        realName: chineseWeaverName(200 + i),
        province, city, district, regionCode: "jzh", group: "jzh",
        creditScore: 125, dailyCapacityMin: 960, stickers: [],
      };
    });
    for (const fw of freshWaveWeavers) weaverById.set(fw.userId, fw);
    await runBounded(freshWaveWeavers, 10, async (w, idx) => {
      const i = idx + 1;
      await api.admin("admin.upsertWeaverProfile", {
        userId: w.userId, phone: w.phone, realName: w.realName, nickname: `${w.realName}备用`, weaverNo: w.weaverNo, regionCode: w.regionCode,
        pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced", shippingMode: "auto_pickup",
        acceptingOrders: false, dailyCapacityMin: w.dailyCapacityMin, creditScore: w.creditScore,
        bankName: "招商银行杭州分行", bankCardNo: `6222021202003100${String(i).padStart(3, "0")}`,
        sendAddress: { province: w.province, city: w.city, district: w.district, detail: `备用手作 ${i} 号` },
      });
      await api.weaver(w.openid, "auth.login", { phone: w.phone, nickname: w.realName });
      w.stickers.push(...(await api.admin<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: 20 })).codes);
    });

    const activeFulfillWeavers = [...weavers.slice(0, 35), ...weavers.slice(70, 85)];
    const activeOpenidSet = new Set(activeFulfillWeavers.map((w) => w.userId));
    await runBounded(activeFulfillWeavers, 10, async (w) => {
      await api.weaver(w.openid, "auth.login", { phone: w.phone, nickname: w.realName });
      w.stickers.push(...(await api.admin<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: 12 })).codes);
    });
    const surgeReliefWeavers = activeFulfillWeavers.slice(25, 35);
    await runBounded(surgeReliefWeavers, 5, (w) => api.weaver(w.openid, "weaver.setAcceptingOrders", { acceptingOrders: false }, dayAt(1, 9, 30)));

    await api.admin("admin.upsertReviewer", { username: "rev_sim_planb", displayName: "压测审照员", password: "SimRevPassword123!" });
    let reviewerToken = "", reviewerTokenExp = 0;
    const ensureReviewerToken = async (nowMs: number) => {
      if (reviewerToken && nowMs < reviewerTokenExp - HOUR_MS) return reviewerToken;
      const res = await api.weaver<{ token: string; expiresAt?: number }>("oid_reviewer_sim", "reviewer.login", { username: "rev_sim_planb", password: "SimRevPassword123!" }, nowMs);
      reviewerToken = res.token; reviewerTokenExp = res.expiresAt ?? nowMs + 12 * HOUR_MS; return reviewerToken;
    };
    await ensureReviewerToken(dayAt(1, 9, 0));

    // Phase 1 · Days 1–10 Steady-State (1,600 orders)
    const phase1DailyCounts = [110, 125, 140, 150, 160, 175, 180, 185, 185, 190];
    const fulfilledTrackers: FulfilledPkgTracker[] = [], earlyMakeChoicePkgIds: Array<{ packageId: string; externalOrderId: string; weaverId: string }> = [], standardMakingRefundExtIds: string[] = [];
    let coolingBlockedVerified = false, taxThrottleVerifiedDay10 = false, taxAlertTriggeredDay10 = false, readyStockRaceResult = { succeeded: 0, rejected: 0 };
    let trackingSeq = 100001, qcPassedCount = 0, skipSealCount = 0;
    const nextTrackingNo = () => `ZT7890${String(trackingSeq++).padStart(8, "0")}`;
    const signTrackers = async (list: FulfilledPkgTracker[], signMs: number, importMs: number) => {
      if (!list.length) return;
      await api.admin("admin.importDouyinLogistics", { rows: list.map((t) => ({ externalOrderId: t.externalOrderIds[0]!, trackingNo: t.trackingNo, carrierCode: "zhongtong", pickedUpAtMs: t.pickedUpAtMs, signedAtMs: signMs })) }, importMs);
      for (const t of list) t.signedAtMs = signMs;
    };

    for (let day = 1; day <= 10; day++) {
      const morningMs = dayAt(day, 10, 0);
      await api.ensureAdminSession(morningMs);
      const orderRows = Array.from({ length: phase1DailyCounts[day - 1]! }, (_, idx) => {
        const s = idx + 1, style = styles[(s + day * 3) % 17]!, [province, city] = BUYER_PROVINCES_MIX[(s + day) % BUYER_PROVINCES_MIX.length]!, buyerGroup = s % 15 === 0 && s > 1 ? s - 1 : s;
        return { externalOrderId: makeOrderId(day, s, 1), skuCode: style.skuCode, qty: 1, paidFen: 5100 + ((s + day) % 5) * 100, province, city, maskedName: `买*${day}_${buyerGroup}`, maskedPhone: `137****${String(1000 + ((day * 300 + buyerGroup) % 8999))}`, promisedShipDeadlineAt: morningMs + 5 * DAY_MS };
      });
      assert.ok((await api.admin<{ createdPackages: number }>("admin.commitDouyinCsv", { orderRows, confirmZeroRefundsToday: true, doudianShopId: "D1" }, morningMs)).createdPackages > 0);
      addDailyOrders(day, orderRows.length);
      if (day === 1) { assert.equal((await api.admin<{ promotedConfirming: number }>("cron.dispatchTick", { maxWaitingPerTick: 500 }, dayAt(1, 10, 10))).promotedConfirming, 0); coolingBlockedVerified = true; }
      await api.admin("cron.dispatchTick", { maxWaitingPerTick: 500 }, dayAt(day, 13, 0));

      if (day <= 8) {
        const snap = readDbJson(dbFilePath), acceptMs = dayAt(day, 13, 20);
        const livePendingIds = new Set(snap.collections.dispatchOffers.filter((o) => o.status === "pending" && o.expireAt > acceptMs).map((o) => o.packageId));
        const myOffered = snap.collections.orderPackages.filter((p) => !seedPackageIds.has(p._id) && p.status === "offered" && livePendingIds.has(p._id) && p.assignedWeaverId && activeOpenidSet.has(p.assignedWeaverId)).slice(0, 11);
        const sealedThisDay: Array<{ pkgId: string; extIds: string[]; weaverId: string }> = [];
        for (const pkg of myOffered) {
          const w = weaverById.get(pkg.assignedWeaverId!)!;
          if (!w.stickers.length) continue;
          const accRes = await api.weaver<{ status: string }>(w.openid, "weaver.respondOffer", { packageId: pkg._id, decision: "accept" }, acceptMs);
          if (accRes.status === "awaiting_seal") {
            await api.weaver(w.openid, "weaver.sealAndSubmit", { packageId: pkg._id, bagStickerCode: w.stickers.pop()!, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, dayAt(day, 14, 0));
            sealedThisDay.push({ pkgId: pkg._id, extIds: pkg.externalOrderIds, weaverId: w.userId }); skipSealCount++; continue;
          }
          if (day === 8 && standardMakingRefundExtIds.length < 4 && pkg.externalOrderIds[0]) { standardMakingRefundExtIds.push(pkg.externalOrderIds[0]!); continue; }
          const sticker = w.stickers.pop()!, photoPayload = { packageId: pkg._id, photoSlots: { frontOnScaleCard: `cloud://local/front_${pkg._id}.jpg`, sidePlumpness: `cloud://local/side_${pkg._id}.jpg` }, imageHashes: [`phash_f_${pkg._id}`, `phash_s_${pkg._id}`] };
          if (pkg.reviewMode === "skip") {
            assert.equal((await api.weaver<{ nextStatus: string }>(w.openid, "weaver.submitFinishedWork", { ...photoPayload, bagStickerCode: sticker, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, dayAt(day, 15, 0))).nextStatus, "ready_to_ship");
            skipSealCount++;
          } else {
            const subRes = await api.weaver<{ nextStatus: string; reviewId?: string }>(w.openid, "weaver.submitFinishedWork", photoPayload, dayAt(day, 15, 0));
            if (subRes.nextStatus === "photo_review") {
              await api.reviewer("oid_reviewer_sim", await ensureReviewerToken(dayAt(day, 15, 30)), "reviewer.decide", { reviewId: subRes.reviewId!, verdict: "pass", dwellMs: 2600 }, dayAt(day, 15, 30));
              assert.equal((await api.weaver<{ status: string }>(w.openid, "weaver.sealAndSubmit", { packageId: pkg._id, bagStickerCode: sticker, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, dayAt(day, 16, 0))).status, "ready_to_ship");
              qcPassedCount++;
            } else {
              assert.equal(subRes.nextStatus, "awaiting_seal");
              assert.equal((await api.weaver<{ status: string }>(w.openid, "weaver.sealAndSubmit", { packageId: pkg._id, bagStickerCode: sticker, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, dayAt(day, 16, 0))).status, "ready_to_ship");
              skipSealCount++;
            }
          }
          sealedThisDay.push({ pkgId: pkg._id, extIds: pkg.externalOrderIds, weaverId: w.userId });
        }
        if (sealedThisDay.length) {
          const bookRows = [], pickupRows = [], billRows = [];
          for (const item of sealedThisDay) {
            const trackingNo = nextTrackingNo(), extId = item.extIds[0]!, cnt = (tag: FulfilledPkgTracker["stageTag"]) => fulfilledTrackers.filter((t) => t.stageTag === tag).length;
            const stageTag: FulfilledPkgTracker["stageTag"] = day >= 5 && cnt("stage3_cancel_pickup") < 8 ? "stage3_cancel_pickup" : day >= 5 && cnt("stage4_in_transit") < 6 ? "stage4_in_transit" : day >= 5 && cnt("stage5_signed_return") < 6 ? "stage5_signed_return" : day >= 5 && cnt("stage6_rejected_refund") < 3 ? "stage6_rejected_refund" : "normal_settle";
            bookRows.push({ externalOrderId: extId, trackingNo, carrierCode: "zhongtong" });
            billRows.push({ trackingNo, totalCostFen: 350, billKey: `BILL_BASE_${trackingNo}` });
            const pickedUpAtMs = dayAt(day, 18, 0);
            if (stageTag !== "stage3_cancel_pickup") pickupRows.push({ externalOrderId: extId, trackingNo, carrierCode: "zhongtong", pickedUpAtMs });
            fulfilledTrackers.push({ packageId: item.pkgId, externalOrderIds: item.extIds, weaverId: item.weaverId, trackingNo, shipDay: day, pickedUpAtMs, targetSignDay: day + (stageTag === "stage5_signed_return" ? 4 : 4 + Math.floor(rng() * 9)), stageTag });
          }
          await api.admin("admin.importDouyinLogistics", { rows: bookRows }, dayAt(day, 16, 30));
          if (pickupRows.length) await api.admin("admin.importDouyinLogistics", { rows: pickupRows }, dayAt(day, 18, 30));
          await api.admin("admin.reconcileDouyinShippingBills", { bills: billRows }, dayAt(day, 19, 0));
        }
      }

      await signTrackers(fulfilledTrackers.filter((t) => (t.stageTag === "normal_settle" || t.stageTag === "stage5_signed_return") && !t.signedAtMs && t.targetSignDay === day), dayAt(day, 14, 0), dayAt(day, 15, 0));

      if (day === 5) {
        const totalAvailBefore = readDbJson(dbFilePath).collections.weaverStock.filter((s) => s.skuCode === "SKU-SIM-01").reduce((sum, s) => sum + s.availableQty, 0);
        const buyerSetup = await runBounded(Array.from({ length: totalAvailBefore + 6 }, (_, k) => k + 1), 8, async (b) => {
          const oid = `oid_sim_buyer_${b}`, phone = `139${String(40000000 + b)}`;
          await api.buyer(oid, "auth.login", { phone, nickname: `压测买家${b}` }, dayAt(5, 11, 0));
          const addr = await api.buyer<{ _id: string }>(oid, "buyer.saveAddress", { contactName: `陈买${b}`, contactPhone: phone, province: "上海市", city: "上海市", district: "徐汇区", detail: `压测路 ${b} 号`, isDefault: true }, dayAt(5, 11, 5));
          return { oid, addrId: addr._id };
        });
        const raceOutcomes = await Promise.all(buyerSetup.map(({ oid, addrId }) => api.buyerRaw(oid, "buyer.createOrder", { productId: "prod_sim_01_ready", receiverAddrId: addrId, qty: 1 }, dayAt(5, 11, 10))));
        const okCnt = raceOutcomes.filter((r) => r.ok).length;
        assert.ok(okCnt === totalAvailBefore && raceOutcomes.length - okCnt === 6);
        readyStockRaceResult = { succeeded: okCnt, rejected: 6 };
      }
      if (day === 9) assert.equal((await api.admin<Record<string, { taxBrake: { brakeLevel: string } }>>("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" }, dayAt(9, 17, 0)))["SKU-SIM-01"]?.taxBrake.brakeLevel, "normal");
      if (day === 10) {
        assert.equal((await api.admin<Record<string, { taxBrake: { brakeLevel: string } }>>("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" }, dayAt(10, 17, 0)))["SKU-SIM-01"]?.taxBrake.brakeLevel, "throttle");
        const alert = await api.admin<{ currentMonthSalesFen: number; taxAlertTriggered: boolean }>("cron.dailyDueAndStockAlert", {}, dayAt(10, 18, 0));
        assert.ok(alert.currentMonthSalesFen >= 8_000_000 && alert.currentMonthSalesFen < 9_500_000 && alert.taxAlertTriggered);
        taxThrottleVerifiedDay10 = true; taxAlertTriggeredDay10 = true;
      }
      if (day >= 6 && day % 2 === 0) assert.equal((await api.admin<{ mismatches: string[] }>("cron.dailySettleAndReconcile", {}, dayAt(day, 20, 0))).mismatches.length, 0);
    }

    const dbP1 = readDbJson(dbFilePath);
    const remoteIds = new Set(weavers.filter((w) => w.group === "remote").map((w) => w.userId)), jzhIds = new Set(weavers.filter((w) => w.group === "jzh").map((w) => w.userId));
    const simOffersP1 = dbP1.collections.dispatchOffers.filter((o) => !seedPackageIds.has(o.packageId));
    const remoteOffersCount = simOffersP1.filter((o) => remoteIds.has(o.weaverId)).length;
    assert.equal(remoteOffersCount, 0);
    const pkgByIdP1 = new Map<string, (typeof dbP1.collections.orderPackages)[number]>(dbP1.collections.orderPackages.map((p) => [p._id, p]));
    let jzhOrderOfferTotal = 0, jzhOrderToJzhWeaver = 0;
    for (const off of simOffersP1) {
      const p = pkgByIdP1.get(off.packageId);
      if (p && inferRegionFromProvince(p.buyerProvince) === "jzh") { jzhOrderOfferTotal++; if (jzhIds.has(off.weaverId) || off.weaverId === "usr_w_live_01") jzhOrderToJzhWeaver++; }
    }
    assert.ok(jzhOrderOfferTotal > 0 && jzhOrderToJzhWeaver / jzhOrderOfferTotal >= 0.9);
    const activeBacklog = new Map<string, number>();
    for (const p of dbP1.collections.orderPackages) if (p.assignedWeaverId && ["offered", "making", "photo_review"].includes(p.status)) activeBacklog.set(p.assignedWeaverId, (activeBacklog.get(p.assignedWeaverId) ?? 0) + p.totalMin);
    for (const w of weavers) assert.ok((activeBacklog.get(w.userId) ?? 0) <= Math.floor(5 * w.dailyCapacityMin * 0.7) + 200);

    // Phase 2 · Days 11–12 Livestream Surge (6,400 orders)
    const day11NowMs = dayAt(11, 10, 0);
    await api.ensureAdminSession(day11NowMs);
    const overflowVerdict = evaluatePageCaptureOverflow({ endpoint: "orders", totalReported: 3200, capturedCount: 2500, pageSizeObserved: 100, maxPages: 25, truncated: true, stopReason: "max_pages_reached", softOverflowThreshold: 2500 });
    assert.ok(overflowVerdict.overflow && overflowVerdict.recommendedMode === "scheduled_csv");

    const buildSurgeDayOrdersXlsx = (day: number) => {
      const rows: Array<Array<string | number>> = [["主订单编号", "子订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号", "承诺发货时间"]];
      const extIds: string[] = [], deadlineStr = formatCstDateTime(dayAt(day, 10, 0) + 5 * DAY_MS);
      let produced = 0, groupSeq = 1;
      while (produced < 3200) {
        const isMultiSku = groupSeq % 5 === 0 && produced + 3 <= 3200, childCount = isMultiSku ? Math.min(3200 - produced, 2 + (groupSeq % 3)) : 1;
        const parentId = makeParentOrderId(day, groupSeq), [province, city] = BUYER_PROVINCES_MIX[(groupSeq + day) % BUYER_PROVINCES_MIX.length]!;
        const buyerSlot = !isMultiSku && groupSeq % 12 === 0 && groupSeq > 1 ? groupSeq - 1 : groupSeq;
        const maskedName = `播*${day}_${buyerSlot}`, maskedPhone = `136****${String(1000 + ((day * 500 + buyerSlot) % 8999))}`;
        for (let c = 1; c <= childCount; c++) {
          produced++;
          const style = produced % 25 === 0 ? styles[17 + (produced % 2)]! : styles[(produced + c + day) % 19]!, extId = makeOrderId(day, produced, c);
          rows.push([isMultiSku ? parentId : extId, extId, style.skuCode, 1, (style.retailPriceFen / 100).toFixed(2), province, city, maskedName, maskedPhone, deadlineStr]);
          extIds.push(extId);
        }
        groupSeq++;
      }
      const buffer = buildSimpleXlsxBuffer(`抖店订单Day${day}`, rows);
      verifyDeflateXlsx(buffer, `day${day}-orders.xlsx`);
      return { buffer, extIds };
    };
    const buildRefundsXlsx = (sheetName: string, entries: ReadonlyArray<{ extId: string; statusText: string; returnTrackingNo?: string; reason?: string }>) => {
      const buf = buildSimpleXlsxBuffer(sheetName, [
        ["售后单号", "主订单编号", "子订单编号", "售后状态", "退货物流单号", "售后原因"],
        ...entries.map((e, i) => [`AS${Date.now()}${String(i + 1).padStart(5, "0")}7`, e.extId, e.extId, e.statusText, e.returnTrackingNo ?? "", e.reason ?? "买家多拍/不想要"]),
      ]);
      verifyDeflateXlsx(buf, sheetName);
      return buf;
    };

    let maxOrderChunkSeen = 0, maxRefundChunkSeen = 0, commitChunksCount = 0;
    const hotFolderCloudClient: WorkstationCloudClient = {
      async invoke<A extends SharedCloudActionName>(action: A, ...args: CloudCallArgs<A>): Promise<CloudActionOutput<A>> {
        const payload: Record<string, unknown> = Object.fromEntries(Object.entries(args[0] ?? {}));
        if (action === "admin.commitDouyinCsv") {
          commitChunksCount++;
          const oLen = Array.isArray(payload.orderRows) ? payload.orderRows.length : 0, rLen = Array.isArray(payload.refundRows) ? payload.refundRows.length : 0;
          assert.ok(oLen <= 250 && rLen <= 250);
          maxOrderChunkSeen = Math.max(maxOrderChunkSeen, oLen); maxRefundChunkSeen = Math.max(maxRefundChunkSeen, rLen);
        }
        return api.admin<CloudActionOutput<A>>(action, payload);
      },
    };

    const day11Orders = buildSurgeDayOrdersXlsx(11), day11OrdersFile = path.join(tmpHotFolder, "day11-orders-surge.xlsx");
    fs.writeFileSync(day11OrdersFile, day11Orders.buffer);
    const failClosedScan = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpHotFolder, cloud: hotFolderCloudClient, doudianShopId: "D1", nowFn: () => day11NowMs });
    assert.ok(failClosedScan.deferredUnpairedOrders.length === 1 && failClosedScan.committedOrders === 0);

    let capturedSyncTargets: StockSyncTarget[] = [];
    const engine = new WorkstationAutopilotEngine({
      adapter: {
        driverKind: "ego_cdp", setActiveDriver() {},
        pullOrdersAndAftersales: async (): Promise<OrdersPullResult> => ({ driver: "ego_cdp", ordersCount: 2500, aftersalesCount: 0, skippedClosedAftersales: 0, highRiskMakingRefunds: [], overflowWarning: overflowVerdict, captureMetrics: { orderPagesCaptured: 25, orderCaptureMethod: "passive_cdp", aftersalePagesCaptured: 1, aftersaleCaptureMethod: "passive_cdp", durationMs: 1200 } }),
        syncProductSafeStocks: async (targets: readonly StockSyncTarget[]) => { capturedSyncTargets = [...targets]; return { driver: "ego_cdp", updated: targets.length, skippedAligned: 0, readbackMismatches: [] }; },
      } as unknown as SalesChannelAdapter,
      egoDriver: { setShouldAbort() {}, triggerExportReport: async () => ({ ok: true, reportKind: "orders", status: "queued" }), cancelScheduledPickup: async () => ({ outcome: "cancelled", detail: "sim" }) } as unknown as DoudianEgoCdpDriver,
      cloud: hotFolderCloudClient,
      initialConfig: { channelDriver: "ego_cdp", syncMode: "auto", doudianShopId: "D1", csvHotFolderDir: tmpHotFolder, enableAutoStockCruise: false },
      nowFn: () => api.getNow(), usesBrowserForDispatch: false,
    });

    const cruise1 = await engine.runOrdersAndStockCruise({ pullOnly: true });
    assert.ok(cruise1.orders.captureMetrics?.orderCaptureMethod === "passive_cdp" && cruise1.orders.overflowWarning?.overflow === true);

    const day11RefundsBuf = buildRefundsXlsx("抖店售后Day11", day11Orders.extIds.slice(0, 20).map((extId) => ({ extId, statusText: "退款成功", reason: "直播间拍错秒退" })));
    const day11RefundsFile = path.join(tmpHotFolder, "day11-refunds-surge.xlsx");
    fs.writeFileSync(day11RefundsFile, day11RefundsBuf);
    assert.equal((await engine.runOrdersAndStockCruise({ pullOnly: true })).orders.captureMetrics?.orderCaptureMethod, "scheduled_csv");
    const day11Scan = engine.getSnapshot().lastHotFolderScan!;
    assert.ok(day11Scan.errors.length === 0 && day11Scan.committedOrders === 3200 && day11Scan.committedRefunds === 20);
    addDailyOrders(11, day11Scan.committedOrders);

    fs.writeFileSync(day11OrdersFile, day11Orders.buffer); fs.writeFileSync(day11RefundsFile, day11RefundsBuf);
    const rescanRes = await engine.scanCsvHotFolder();
    assert.ok(rescanRes.skippedDuplicateFiles === 2 && rescanRes.committedOrders === 0);
    fs.unlinkSync(day11OrdersFile); fs.unlinkSync(day11RefundsFile);

    const cloudPlanD11 = await api.admin<Record<string, { readyStock: number; craftCapacity: number; totalSafeQty: number; taxBrake: { brakeLevel: string } }>>("admin.liveSafeStockPlan", { horizonDays: 5, doudianShopId: "D1" }, dayAt(11, 14, 0));
    const sampleHardStop = cloudPlanD11["SKU-SIM-02"]!;
    assert.ok(sampleHardStop.taxBrake.brakeLevel === "hard_stop" && sampleHardStop.craftCapacity === 0 && sampleHardStop.totalSafeQty === sampleHardStop.readyStock);
    await engine.runSafeStockCruise();
    assert.ok(capturedSyncTargets.length >= 20 && engine.getSnapshot().exceptions.some((e) => e.kind === "tax_redline"));
    for (const t of capturedSyncTargets) if (cloudPlanD11[t.skuCode]) assert.equal(t.targetStock, cloudPlanD11[t.skuCode]!.totalSafeQty);
    const throttleSingle = computeTaxBrakeSafeStock({ baseSafeQty: 100, readyStockQty: 5, currentMonthSalesFen: 8_750_000, unitPriceFen: 5000, warnThresholdFen: 8_000_000, hardStopFen: 9_500_000 });
    assert.ok(throttleSingle.brakeLevel === "throttle" && throttleSingle.craftCapQty === 47);

    // Day 12 Surge Ingestion: All 4 Jumps
    const day12NowMs = dayAt(12, 10, 0);
    await api.ensureAdminSession(day12NowMs);
    const day12Orders = buildSurgeDayOrdersXlsx(12);
    const day12SignTargets = fulfilledTrackers.filter((t) => (t.stageTag === "normal_settle" || t.stageTag === "stage5_signed_return") && !t.signedAtMs && t.targetSignDay <= 12);
    const weightSurchargeTrackers = fulfilledTrackers.filter((t) => t.stageTag === "normal_settle").slice(0, 5);
    assert.equal(weightSurchargeTrackers.length, 5);
    const day12LogBuf = buildSimpleXlsxBuffer("抖店包裹中心Day12", [["子订单编号", "运单号", "物流商", "揽件时间", "签收时间", "当前异常类型"], ...day12SignTargets.map((t) => { t.signedAtMs = dayAt(12, 9, 0); return [t.externalOrderIds[0]!, t.trackingNo, "中通快递", formatCstDateTime(t.pickedUpAtMs), formatCstDateTime(t.signedAtMs), ""]; })]);
    const day12BillsBuf = buildSimpleXlsxBuffer("抖店运费账单Day12", [["运单号", "结算金额(元)", "账单编号", "费用项", "计费时间"], ...weightSurchargeTrackers.map((t) => [t.trackingNo, "1.20", `WT_SURCHARGE_${t.trackingNo}`, "超重补差价", formatCstDateTime(day12NowMs)])]);
    verifyDeflateXlsx(day12LogBuf, "day12-logistics.xlsx"); verifyDeflateXlsx(day12BillsBuf, "day12-shipping-bills.xlsx");
    fs.writeFileSync(path.join(tmpHotFolder, "day12-orders-surge.xlsx"), day12Orders.buffer);
    fs.writeFileSync(path.join(tmpHotFolder, "day12-refunds-surge.xlsx"), buildRefundsXlsx("抖店售后Day12", day12Orders.extIds.slice(0, 20).map((extId) => ({ extId, statusText: "退款成功", reason: "买家取消订单" }))));
    fs.writeFileSync(path.join(tmpHotFolder, "day12-logistics.xlsx"), day12LogBuf);
    fs.writeFileSync(path.join(tmpHotFolder, "day12-shipping-bills.xlsx"), day12BillsBuf);
    const day12Scan = await engine.scanCsvHotFolder();
    assert.ok(day12Scan.errors.length === 0 && day12Scan.committedOrders === 3200 && day12Scan.committedRefunds === 20 && day12Scan.committedLogistics === day12SignTargets.length && day12Scan.committedBills === 5);
    addDailyOrders(12, day12Scan.committedOrders);

    // Phase 3 · Days 13–30 Refund Storm (Stages 1–6) & Financial Close
    await api.ensureAdminSession(dayAt(13, 10, 0));
    await runBounded(surgeReliefWeavers, 5, (w) => api.weaver(w.openid, "weaver.setAcceptingOrders", { acceptingOrders: true }, dayAt(13, 10, 0)));
    await api.admin("cron.dispatchTick", { maxWaitingPerTick: 250 }, dayAt(13, 10, 5));

    const dbD13 = readDbJson(dbFilePath), d13AcceptMs = dayAt(13, 10, 10);
    const d13LiveIds = new Set(dbD13.collections.dispatchOffers.filter((o) => o.status === "pending" && o.expireAt > d13AcceptMs).map((o) => o.packageId));
    const freshOfferedD13 = dbD13.collections.orderPackages.filter((p) => !seedPackageIds.has(p._id) && p.status === "offered" && d13LiveIds.has(p._id) && p.assignedWeaverId && activeOpenidSet.has(p.assignedWeaverId) && p.orderIds.length === 1 && !p.isReadyStockReuse).slice(0, 6);
    assert.equal(freshOfferedD13.length, 6);
    for (const pkg of freshOfferedD13) {
      const w = weaverById.get(pkg.assignedWeaverId!)!;
      assert.equal((await api.weaver<{ status: string }>(w.openid, "weaver.respondOffer", { packageId: pkg._id, decision: "accept" }, d13AcceptMs)).status, "making");
      earlyMakeChoicePkgIds.push({ packageId: pkg._id, externalOrderId: pkg.externalOrderIds[0]!, weaverId: w.userId });
    }

    const stage6RejectTargetExtIds = day12Orders.extIds.slice(50, 56), stage1RefundExtIds = [...day11Orders.extIds.slice(20, 720), ...day12Orders.extIds.slice(100, 780)];
    fs.writeFileSync(path.join(tmpHotFolder, "day13-refund-storm-stage1.xlsx"), buildRefundsXlsx("退款风暴Stage1", stage1RefundExtIds.map((extId) => ({ extId, statusText: "退款成功", reason: "直播冲动消费退款" }))));
    const stage1Scan = await engine.scanCsvHotFolder();
    assert.ok(stage1Scan.errors.length === 0 && stage1Scan.committedRefunds === stage1RefundExtIds.length);

    // Stage 2
    assert.equal((await api.admin<{ earlyRefundChoiceQueued: number }>("admin.commitDouyinCsv", { orderRows: [], enableEarlyMakeRefundChoice: true, refundRows: earlyMakeChoicePkgIds.map((x) => ({ externalOrderId: x.externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: "接单30分钟内买家退单" })) }, dayAt(13, 10, 20))).earlyRefundChoiceQueued, 6);
    for (let idx = 0; idx < earlyMakeChoicePkgIds.length; idx++) {
      const item = earlyMakeChoicePkgIds[idx]!, choice = idx < 3 ? "release_new" : "keep_as_stock";
      assert.equal((await api.weaver<{ status: string }>(weaverById.get(item.weaverId)!.openid, "weaver.resolveEarlyRefundChoice", { packageId: item.packageId, choice }, dayAt(13, 10, 25))).status, choice === "release_new" ? "cancelled_full" : "cancelled_made");
    }
    assert.equal((await api.admin<{ cancelledInMake: number }>("admin.commitDouyinCsv", { orderRows: [], refundRows: standardMakingRefundExtIds.map((externalOrderId) => ({ externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: "制作中途买家强退" })) }, dayAt(13, 11, 0))).cancelledInMake, standardMakingRefundExtIds.length);

    // Stage 3
    const stage3Trackers = fulfilledTrackers.filter((t) => t.stageTag === "stage3_cancel_pickup");
    assert.equal(stage3Trackers.length, 8);
    const stage3Res = await api.admin<{ cancelPickupPendingPackageIds: string[] }>("admin.commitDouyinCsv", { orderRows: [], refundRows: stage3Trackers.map((t) => ({ externalOrderId: t.externalOrderIds[0]!, refundStatus: "refunded", stage: "confirmed", reason: "已预约快递未揽收前退单" })) }, dayAt(13, 11, 30));
    for (const t of stage3Trackers) assert.ok(stage3Res.cancelPickupPendingPackageIds.includes(t.packageId));
    const stage3CancelledTrackers = stage3Trackers.slice(0, 6), stage3EscalatedTrackers = stage3Trackers.slice(6, 8);
    for (const t of stage3CancelledTrackers) assert.equal((await api.admin<{ package: OrderPackageDoc }>("admin.confirmDouyinPickupCancelled", { packageId: t.packageId, outcome: "cancelled", reason: "工作站已取消预约寄件单" }, dayAt(13, 12, 0))).package.status, "cancelled_made");
    for (const t of stage3EscalatedTrackers) assert.equal((await api.admin<{ package: OrderPackageDoc }>("admin.confirmDouyinPickupCancelled", { packageId: t.packageId, outcome: "already_picked_up", reason: "快递员刚揽收升格在途拦截" }, dayAt(13, 12, 5))).package.aftersaleState, "in_transit_intercept");

    // Stage 4
    const stage4Trackers = fulfilledTrackers.filter((t) => t.stageTag === "stage4_in_transit");
    assert.equal(stage4Trackers.length, 6);
    const stage4Res = await api.admin<{ inTransitInterceptPackageIds: string[] }>("admin.commitDouyinCsv", { orderRows: [], refundRows: stage4Trackers.map((t) => ({ externalOrderId: t.externalOrderIds[0]!, refundStatus: "refunding", stage: "confirmed", reason: "在途申请拦截退货" })) }, dayAt(13, 13, 0));
    for (const t of stage4Trackers) assert.ok(stage4Res.inTransitInterceptPackageIds.includes(t.packageId));
    const allInTransitToResolve = [...stage4Trackers, ...stage3EscalatedTrackers];
    for (let idx = 0; idx < allInTransitToResolve.length; idx++) {
      const outcome = idx < 4 ? "return_to_weaver_stock" : "return_to_station";
      assert.equal((await api.admin<{ packageStatus: string }>("admin.resolveInTransitReturn", { packageId: allInTransitToResolve[idx]!.packageId, outcome, ...(outcome === "return_to_weaver_stock" ? { interceptFeeFen: 200 } : {}), reason: outcome === "return_to_weaver_stock" ? "成功拦截退回织女余货" : "拦截改退平台退货站点" }, dayAt(13, 14, 0))).packageStatus, outcome === "return_to_weaver_stock" ? "cancelled_made" : "returned");
    }

    // Stage 5
    const stage5Trackers = fulfilledTrackers.filter((t) => t.stageTag === "stage5_signed_return");
    assert.equal(stage5Trackers.length, 6);
    await signTrackers(stage5Trackers.filter((t) => !t.signedAtMs), dayAt(13, 9, 0), dayAt(13, 9, 30));
    const stage5Signal = await api.admin<{ signedReturnPendingPackageIds: string[] }>("admin.commitDouyinCsv", { orderRows: [], refundRows: stage5Trackers.map((t, idx) => ({ externalOrderId: t.externalOrderIds[0]!, refundStatus: "refunding", stage: "confirmed", returnTrackingNo: `RT_STATION_${String(idx + 1).padStart(4, "0")}`, reason: "签收后7天无理由退货" })) }, dayAt(13, 15, 0));
    for (const t of stage5Trackers) assert.ok(stage5Signal.signedReturnPendingPackageIds.includes(t.packageId));
    let stationResoldCount = 0;
    for (let idx = 0; idx < stage5Trackers.length; idx++) {
      const stRes = await api.admin<{ refund: { _id: string }; advanceFen: number; remainingBalanceFen: number }>("admin.recordDouyinReturnAtStation", { packageId: stage5Trackers[idx]!.packageId, reason: "退货站点验收合格入库" }, dayAt(13, 16, 0));
      assert.ok(stRes.advanceFen > 0);
      if (idx < 3) { assert.equal((await api.admin<{ paidBalanceFen: number }>("admin.completeReturnStationResale", { refundId: stRes.refund._id, resaleOrderId: makeOrderId(14, 90000 + idx, 1), resalePriceFen: 5200 }, dayAt(14, 10, 0))).paidBalanceFen, stRes.remainingBalanceFen); stationResoldCount++; }
    }

    // Stage 6
    fs.writeFileSync(path.join(tmpHotFolder, "day13-stage6-hold.xlsx"), buildRefundsXlsx("退款待审Stage6", stage6RejectTargetExtIds.map((extId) => ({ extId, statusText: "待商家审核", reason: "买家误点申请" }))));
    const stage6HoldScan = await engine.scanCsvHotFolder();
    assert.ok(stage6HoldScan.errors.length === 0 && stage6HoldScan.committedRefunds === stage6RejectTargetExtIds.length);
    const dbFrozen = readDbJson(dbFilePath), idxMapFrozen = new Map<string, (typeof dbFrozen.collections.externalOrderIndex)[number]>(dbFrozen.collections.externalOrderIndex.map((x) => [x._id, x])), pkgMapFrozen = new Map<string, (typeof dbFrozen.collections.orderPackages)[number]>(dbFrozen.collections.orderPackages.map((p) => [p._id, p]));
    for (const extId of stage6RejectTargetExtIds) assert.equal(pkgMapFrozen.get(idxMapFrozen.get(`douyin_online:${extId}`)!.packageId)?.aftersaleState, "pending_review");
    fs.writeFileSync(path.join(tmpHotFolder, "day13-stage6-rejected.xlsx"), buildRefundsXlsx("退款拒绝解冻Stage6", stage6RejectTargetExtIds.map((extId) => ({ extId, statusText: "商家已拒绝，售后关闭", reason: "定制已排产协商留单" }))));
    assert.equal((await engine.scanCsvHotFolder()).errors.length, 0);
    const pkgMapUnfrozen = new Map<string, (typeof dbFrozen.collections.orderPackages)[number]>(readDbJson(dbFilePath).collections.orderPackages.map((p) => [p._id, p]));
    for (const extId of stage6RejectTargetExtIds) assert.equal(pkgMapUnfrozen.get(idxMapFrozen.get(`douyin_online:${extId}`)!.packageId)?.aftersaleState, undefined);

    // Shipping bill idempotency & reversals
    const assertBillUpdate = async (bills: Array<{ trackingNo: string; totalCostFen: number; billKey: string }>, expected: number, minOff: number) => {
      const r = await api.admin<{ updatedCount: number; notFoundTrackingNos: string[] }>("admin.reconcileDouyinShippingBills", { bills }, dayAt(14, 11, minOff));
      assert.ok(r.updatedCount === expected && r.notFoundTrackingNos.length === 0);
    };
    await assertBillUpdate(weightSurchargeTrackers.map((t) => ({ trackingNo: t.trackingNo, totalCostFen: 350, billKey: `BILL_BASE_${t.trackingNo}` })), 0, 0);
    await assertBillUpdate(weightSurchargeTrackers.map((t) => ({ trackingNo: t.trackingNo, totalCostFen: 120, billKey: `csv:id:WT_SURCHARGE_${t.trackingNo}` })), 0, 5);
    await assertBillUpdate(weightSurchargeTrackers.map((t) => ({ trackingNo: t.trackingNo, totalCostFen: 470, billKey: `BILL_BASE_${t.trackingNo};csv:id:WT_SURCHARGE_${t.trackingNo}` })), 0, 10);
    const reversalTrackers = stage3CancelledTrackers.slice(0, 5);
    await assertBillUpdate(reversalTrackers.map((t) => ({ trackingNo: t.trackingNo, totalCostFen: -350, billKey: `BILL_REV_${t.trackingNo}` })), 5, 15);
    const shipByTrack = new Map<string | undefined, ShipmentDoc>(readDbJson(dbFilePath).collections.shipments.map((s) => [s.trackingNo, s]));
    for (const t of weightSurchargeTrackers) assert.equal(shipByTrack.get(t.trackingNo)?.shippingCostFen, 470);
    for (const t of reversalTrackers) assert.equal(shipByTrack.get(t.trackingNo)?.shippingCostFen, 0);

    // Remaining delayed sign-offs, Payout Batches #1 & #2, Yarn Claims, Final Reconcile
    const signByDay = new Map<number, FulfilledPkgTracker[]>();
    for (const t of fulfilledTrackers.filter((x) => x.stageTag === "normal_settle" && !x.signedAtMs)) {
      const d = Math.max(13, Math.min(20, t.targetSignDay)); (signByDay.get(d) ?? signByDay.set(d, []).get(d)!).push(t);
    }
    for (const [d, list] of [...signByDay.entries()].sort((a, b) => a[0] - b[0])) await signTrackers(list, dayAt(d, 14, 0), dayAt(d, 15, 0));

    await api.admin("cron.dailySettleAndReconcile", {}, dayAt(14, 16, 0));
    const payout1 = await api.admin<{ batchId: string; payeeCount: number; totalAmountFen: number; csvContent: string; decryptFailedWeavers: unknown[]; skippedUnboundWeavers: string[] }>("admin.exportBankPayoutCsv", {}, dayAt(14, 17, 0));
    assert.ok(payout1.payeeCount > 0 && payout1.decryptFailedWeavers.length === 0 && payout1.skippedUnboundWeavers.length === 0);
    const payout1CsvFen = verifyBankCsv(payout1.csvContent, payout1.payeeCount, payout1.totalAmountFen, "Batch #1");
    const batch1Doc = readDbJson(dbFilePath).collections.settlementBatches.find((b) => b._id === payout1.batchId);
    const partialFailedIds = (batch1Doc?.items ?? []).slice(-Math.min(2, Math.max(0, payout1.payeeCount - 1))).map((i) => i.weaverId);
    await api.admin("admin.confirmBankPayoutPaid", { batchId: payout1.batchId, ...(partialFailedIds.length ? { failedWeaverIds: partialFailedIds, failReasons: Object.fromEntries(partialFailedIds.map((id) => [id, "二类卡限额待换卡"])) } : {}) }, dayAt(14, 18, 0));

    const loggedInWeaverIds = new Set<string>([...activeFulfillWeavers, ...freshWaveWeavers].map((w) => w.userId));
    let freshWaveWeaversEnabled = false;
    const ensureWeaverReady = async (weaverId: string, nowMs: number): Promise<SeededWeaver> => {
      const w = weaverById.get(weaverId);
      assert.ok(w, `Unknown weaverId ${weaverId}`);
      if (!loggedInWeaverIds.has(w.userId)) {
        await api.weaver(w.openid, "auth.login", { phone: w.phone, nickname: w.realName }, nowMs);
        loggedInWeaverIds.add(w.userId);
      }
      if (w.stickers.length < 2) {
        w.stickers.push(...(await api.admin<{ codes: string[] }>("admin.generateBagStickers", { weaverId: w.userId, qty: 24 }, nowMs)).codes);
      }
      return w;
    };
    const advanceSinglePkgToReady = async (pkg: OrderPackageDoc, nowMs: number) => {
      if (pkg.status === "ready_to_ship" || pkg.status === "shipped" || pkg.status === "signed") return;
      assert.ok(pkg.assignedWeaverId, `fresh package ${pkg._id} missing assignedWeaverId (status=${pkg.status})`);
      const w = await ensureWeaverReady(pkg.assignedWeaverId, nowMs);
      const sticker = w.stickers.pop()!;
      if (pkg.status === "offered") {
        const accRes = await api.weaver<{ status: string }>(w.openid, "weaver.respondOffer", { packageId: pkg._id, decision: "accept" }, nowMs);
        if (accRes.status === "awaiting_seal") {
          await api.weaver(w.openid, "weaver.sealAndSubmit", { packageId: pkg._id, bagStickerCode: sticker, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, nowMs + 100);
          return;
        }
      }
      const photoPayload = { packageId: pkg._id, photoSlots: { frontOnScaleCard: `cloud://local/front_${pkg._id}.jpg`, sidePlumpness: `cloud://local/side_${pkg._id}.jpg` }, imageHashes: [`phash_f_${pkg._id}`, `phash_s_${pkg._id}`] };
      if (pkg.reviewMode === "skip") {
        assert.equal((await api.weaver<{ nextStatus: string }>(w.openid, "weaver.submitFinishedWork", { ...photoPayload, bagStickerCode: sticker, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, nowMs + 200)).nextStatus, "ready_to_ship");
      } else {
        const subRes = await api.weaver<{ nextStatus: string; reviewId?: string }>(w.openid, "weaver.submitFinishedWork", photoPayload, nowMs + 200);
        if (subRes.nextStatus === "photo_review") {
          await api.reviewer("oid_reviewer_sim", await ensureReviewerToken(nowMs + 300), "reviewer.decide", { reviewId: subRes.reviewId!, verdict: "pass", dwellMs: 2600 }, nowMs + 300);
        }
        assert.equal((await api.weaver<{ status: string }>(w.openid, "weaver.sealAndSubmit", { packageId: pkg._id, bagStickerCode: sticker, sealedPhotoFileId: `cloud://local/seal_${pkg._id}.jpg` }, nowMs + 400)).status, "ready_to_ship");
      }
    };
    const advancePackagesToReady = async (extIds: readonly string[], nowMs: number) => {
      if (!freshWaveWeaversEnabled) {
        freshWaveWeaversEnabled = true;
        for (const fw of freshWaveWeavers) {
          await api.weaver(fw.openid, "weaver.setAcceptingOrders", { acceptingOrders: true }, nowMs - 1000);
        }
      }
      const targetSet = new Set(extIds);
      const getTargetPkgs = () => {
        const snap = readDbJson(dbFilePath);
        const idxMap = new Map<string, string>(snap.collections.externalOrderIndex.map((x) => [x._id, x.packageId]));
        const targetPkgIds = new Set(extIds.map((e) => idxMap.get(`douyin_online:${e}`)).filter((v): v is string => Boolean(v)));
        return { snap, targetPkgs: snap.collections.orderPackages.filter((p) => targetPkgIds.has(p._id)) };
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const { targetPkgs } = getTargetPkgs();
        if (targetPkgs.every((p) => ["offered", "making", "photo_review", "awaiting_seal", "ready_to_ship", "shipped", "signed", "settled_ready", "settled"].includes(p.status))) break;
        await api.admin("cron.dispatchTick", { maxWaitingPerTick: 25 }, nowMs + attempt * 1000 + 500);
      }
      const { snap, targetPkgs: offered } = getTargetPkgs();
      assert.equal(offered.length, targetSet.size, `expected ${targetSet.size} fresh packages, got ${offered.length}`);
      const targetIdSet = new Set(offered.map((p) => p._id));
      const weaversInWave = new Set<string>(offered.map((p) => p.assignedWeaverId).filter((v): v is NonNullable<OrderPackageDoc["assignedWeaverId"]> => Boolean(v)));
      const priorMaking = snap.collections.orderPackages
        .filter((p) => p.status === "making" && !targetIdSet.has(p._id) && p.assignedWeaverId && weaversInWave.has(p.assignedWeaverId))
        .sort((a, b) => (a.queueSeq ?? 0) - (b.queueSeq ?? 0));
      for (const prev of priorMaking) await advanceSinglePkgToReady(prev, nowMs);
      const ordered = [...offered].sort((a, b) => (a.queueSeq ?? 0) - (b.queueSeq ?? 0));
      for (const pkg of ordered) await advanceSinglePkgToReady(pkg, nowMs);
    };

    const ingestSustainedDay = async (day: number, hourCst: number, count: number, refundCount: number) => {
      const ingestMs = dayAt(day, hourCst, 0);
      await api.ensureAdminSession(ingestMs);
      const orderRows = Array.from({ length: count }, (_, idx) => {
        const s = idx + 1;
        const style = styles[(s + day * 3) % 17]!;
        const [province, city] = BUYER_PROVINCES_MIX[(s + day) % BUYER_PROVINCES_MIX.length]!;
        return {
          externalOrderId: makeOrderId(day, s, 1),
          skuCode: style.skuCode,
          qty: 1,
          paidFen: 5100 + ((s + day) % 5) * 100,
          province,
          city,
          maskedName: `常*${day}_${s}`,
          maskedPhone: `133****${String(1000 + ((day * 137 + s) % 8999))}`,
          promisedShipDeadlineAt: ingestMs + 5 * DAY_MS,
        };
      });
      const committed = await api.admin<{ createdPackages: number; mergedOrders: number }>(
        "admin.commitDouyinCsv",
        { orderRows, confirmZeroRefundsToday: true, doudianShopId: "D1" },
        ingestMs,
      );
      assert.equal(committed.createdPackages + committed.mergedOrders, count, `day ${day}: expected ${count} sustained orders committed`);
      if (refundCount > 0) {
        await api.admin("admin.commitDouyinCsv", {
          orderRows: [],
          refundRows: orderRows.slice(0, refundCount).map((r) => ({ externalOrderId: r.externalOrderId, refundStatus: "refunded", stage: "confirmed", reason: "常态日预派单退款" })),
          confirmZeroRefundsToday: false,
          doudianShopId: "D1",
        }, ingestMs + 5 * MINUTE_MS);
      }
      await api.admin("cron.dispatchTick", { maxWaitingPerTick: 20 }, ingestMs + 130 * MINUTE_MS);
      addDailyOrders(day, count);
    };

    const sustainedDailyCount = 100;
    let sustainedOrdersTotal = 0;
    await ingestSustainedDay(13, 17, sustainedDailyCount, 18);
    sustainedOrdersTotal += sustainedDailyCount;
    for (let day = 14; day <= 28; day++) {
      await ingestSustainedDay(day, 10, sustainedDailyCount, day % 2 === 0 ? 19 : 18);
      sustainedOrdersTotal += sustainedDailyCount;
      if ([18, 22, 26, 28].includes(day)) {
        assert.equal((await api.admin<{ mismatches: string[] }>("cron.dailySettleAndReconcile", {}, dayAt(day, 11, 0))).mismatches.length, 0);
      }
    }
    let yarnClaimsSubmitted = 0;
    for (const acc of readDbJson(dbFilePath).collections.weaverAccounts.filter((a) => a.yarnPoolBalanceFen >= 1600 && activeOpenidSet.has(a.userId)).slice(0, 3)) {
      const w = weaverById.get(acc.userId)!;
      if ((await api.weaver<{ _id?: string }>(w.openid, "weaver.submitYarnClaim", { items: [{ yarnCode: "YARN-WHITE-01", qty: 3 }], sendAddrId: `addr_${w.userId}` }, dayAt(28, 12, 0)))?._id) yarnClaimsSubmitted++;
    }
    if (yarnClaimsSubmitted > 0) await api.admin("admin.exportSupplierYarnCsv", { weekKey: "2027W12" }, dayAt(28, 15, 0));

    const payout2 = await api.admin<{ batchId: string; payeeCount: number; totalAmountFen: number; csvContent: string; decryptFailedWeavers: unknown[] }>("admin.exportBankPayoutCsv", {}, dayAt(28, 17, 0));
    assert.ok(payout2.payeeCount > 0 && payout2.decryptFailedWeavers.length === 0);
    const payout2CsvFen = verifyBankCsv(payout2.csvContent, payout2.payeeCount, payout2.totalAmountFen, "Batch #2");
    await api.admin("admin.confirmBankPayoutPaid", { batchId: payout2.batchId }, dayAt(28, 18, 0));

    const p2Thresholds = await runPlanBP2Thresholds({
      api,
      dbFilePath,
      baseDayMs: dayAt(29, 10, 0),
      freshDeadlineAnchorMs: dayAt(1, 9, 0),
      skuCodes: styles.slice(0, 17).map((s) => s.skuCode),
      signedTrackers: fulfilledTrackers.filter((t) => t.stageTag === "normal_settle" && typeof t.signedAtMs === "number"),
      weightSurchargeTrackers,
      cancelledFullExtId: stage1RefundExtIds[0]!,
      cancelledMadeExtId: stage3CancelledTrackers[0]!.externalOrderIds[0]!,
      calcPercentile: percentile,
      advanceWavePackagesToReadyToShip: advancePackagesToReady,
    });
    addDailyOrders(29, p2Thresholds.addedDouyinOrders);

    await ingestSustainedDay(30, 10, sustainedDailyCount, 19);
    sustainedOrdersTotal += sustainedDailyCount;

    assert.equal((await api.admin<{ mismatches: string[] }>("cron.dailySettleAndReconcile", { forceFullScan: true }, dayAt(30, 16, 0))).mismatches.length, 0);
    await api.admin("cron.weeklyGovernance", {}, dayAt(30, 17, 0));
    engine.dispose();

    // 6. Persisted db.json Accounting & Integrity Invariants
    const ledgerCheck = verifyPersistedDoubleEntryLedger(dbFilePath);
    const ledgerDriftFen = ledgerCheck.totalDebitFen - ledgerCheck.totalCreditFen;
    assert.ok(ledgerCheck.unbalancedEntryIds.length === 0 && ledgerDriftFen === 0 && ledgerCheck.negativeWalletCount === 0 && ledgerCheck.accountDrifts.length === 0);

    const { orders, orderPackages, externalOrderIndex, shipments, weaverStock } = readDbJson(dbFilePath).collections;
    const orderIdSet = new Set<string>(orders.map((o) => o._id)), pkgIdSet = new Set<string>(orderPackages.map((p) => p._id)), extIdxByKey = new Map<string, (typeof externalOrderIndex)[number]>(externalOrderIndex.map((x) => [x._id, x]));
    const douyinExtIds = orders.filter((o) => o.channel === "douyin_online" && o.externalOrderId).map((o) => o.externalOrderId!);
    const simDouyinExtIds = orders.filter((o) => !seedOrderIds.has(o._id) && o.channel === "douyin_online" && o.externalOrderId).map((o) => o.externalOrderId!);
    const expectedSimDouyinOrders = 8000 + sustainedOrdersTotal + p2Thresholds.addedDouyinOrders;
    assert.ok(orderIdSet.size === orders.length && new Set(douyinExtIds).size === douyinExtIds.length && simDouyinExtIds.length === expectedSimDouyinOrders, `expected simDouyin=${expectedSimDouyinOrders}, got sim=${simDouyinExtIds.length} total=${douyinExtIds.length}`);
    const dailyThroughput = Array.from({ length: 30 }, (_, idx) => {
      const day = idx + 1;
      const newDouyinOrders = dailyNewDouyinOrders.get(day) ?? 0;
      assert.ok(newDouyinOrders >= 100, `day ${day}: expected >= 100 new Douyin orders, got ${newDouyinOrders}`);
      return { day, newDouyinOrders };
    });
    assert.ok(new Set(shipments.map((s) => s._id)).size === shipments.length && new Set(shipments.map((s) => s.packageId)).size === shipments.length);
    const orphanedShipments = shipments.filter((s) => !pkgIdSet.has(s.packageId)).length;
    const orphanedPackages = orderPackages.filter((p) => !seedPackageIds.has(p._id) && (p.orderIds.length === 0 || p.orderIds.some((oid) => !orderIdSet.has(oid) && !seedOrderIds.has(oid)) || (p.channel === "douyin_online" && p.externalOrderIds.some((e) => extIdxByKey.get(`douyin_online:${e}`)?.packageId !== p._id)))).length;
    const strandedCancelPickup = orderPackages.filter((p) => p.aftersaleState === "cancel_pickup_pending").length;
    assert.ok(orphanedShipments === 0 && orphanedPackages === 0 && strandedCancelPickup === 0 && weaverStock.every((s) => s.availableQty >= 0 && s.reservedQty >= 0));

    const refundedDouyinOrders = orders.filter((o) => o.channel === "douyin_online" && o.status === "refunded").length;
    const refundRatePct = Number(((refundedDouyinOrders / douyinExtIds.length) * 100).toFixed(2));
    assert.ok(refundRatePct >= 17.5 && refundRatePct <= 20.0);

    if (typeof cli.values["save-redacted-db"] === "string" && cli.values["save-redacted-db"].trim()) {
      saveSanitizedPlanBDb(dbFilePath, path.resolve(cli.values["save-redacted-db"].trim()), { runId, gitHead });
    }

    const report = {
      ok: true, runId, gitHead, elapsedSec: Number(((performance.now() - tStart) / 1000).toFixed(2)),
      scale: {
        weaversSeeded: weavers.length, weaversJzh: 70, weaversNational: 70, weaversRemote: 10,
        stylesSeeded: styles.length, phase1Orders: 1600, phase2SurgeOrders: 6400,
        sustainedDailyOrders: sustainedOrdersTotal,
        simDouyinOrders: simDouyinExtIds.length,
        seedDouyinOrders: douyinExtIds.length - simDouyinExtIds.length,
        totalDouyinOrders: douyinExtIds.length, totalPackages: orderPackages.length - seedPackageIds.size, totalShipments: shipments.length,
      },
      dailyThroughput,
      dispatchAndOversell: {
        coolingPeriodBlockedVerified: coolingBlockedVerified,
        jzhMatchRatePct: Number(((jzhOrderToJzhWeaver / jzhOrderOfferTotal) * 100).toFixed(1)),
        remoteWeaverDouyinDispatches: remoteOffersCount, readyStockRace: readyStockRaceResult,
        qcReviewedAndSealed: qcPassedCount, skipReviewSealed: skipSealCount,
      },
      surgeAndHotFolder: {
        overflowAutoSwitchVerified: true, failClosedUnpairedDeferred: failClosedScan.deferredUnpairedOrders.length,
        maxOrderChunkRows: maxOrderChunkSeen, maxRefundChunkRows: maxRefundChunkSeen,
        hotFolderCommitChunks: commitChunksCount, sha256RescanSkippedFiles: rescanRes.skippedDuplicateFiles,
        day11CommittedOrders: day11Scan.committedOrders, day12CommittedOrders: day12Scan.committedOrders,
        day12CommittedLogistics: day12Scan.committedLogistics, day12CommittedBills: day12Scan.committedBills,
      },
      taxBrake: {
        day10Warn80kThrottleVerified: taxThrottleVerifiedDay10, day10DailyTaxAlertTriggered: taxAlertTriggeredDay10,
        day11HardStop95kVerified: sampleHardStop.taxBrake.brakeLevel === "hard_stop",
        hardStopCraftCapQty: sampleHardStop.craftCapacity, hardStopPreservedReadyStock: sampleHardStop.readyStock,
        noDoubleBrakingVerified: true,
      },
      refundStorm: {
        refundedDouyinOrders, refundRatePct, stage1PreDispatch: stage1RefundExtIds.length + 40,
        stage2MakingEarlyChoice: earlyMakeChoicePkgIds.length, stage2MakingStandard: standardMakingRefundExtIds.length,
        stage3CancelPickupResolved: stage3Trackers.length, stage4InTransitResolved: allInTransitToResolve.length,
        stage5ReturnStationReceived: stage5Trackers.length, stage5ReturnStationResold: stationResoldCount,
        stage6RejectedRestoredActive: stage6RejectTargetExtIds.length,
      },
      shippingBills: {
        weightSurchargeChecked: weightSurchargeTrackers.length, weightSurchargeNetFen: 470,
        cancelledWaybillReversalsChecked: reversalTrackers.length, cancelledWaybillNetFen: 0,
        zeroDay1DoubleCountingVerified: true,
      },
      payoutsAndLedger: {
        payoutBatch1: {
          batchId: payout1.batchId, payees: payout1.payeeCount, totalFen: payout1.totalAmountFen,
          csvFen: payout1CsvFen, partialFailedRetryCount: partialFailedIds.length,
        },
        payoutBatch2: {
          batchId: payout2.batchId, payees: payout2.payeeCount, totalFen: payout2.totalAmountFen, csvFen: payout2CsvFen,
        },
        yarnClaimsSubmitted, ledgerEntriesCount: ledgerCheck.ledgerEntryCount,
        totalDebitFen: ledgerCheck.totalDebitFen, totalCreditFen: ledgerCheck.totalCreditFen, ledgerDriftFen,
        walletsVerified: ledgerCheck.checkedUsersCount, walletMismatches: ledgerCheck.accountDrifts.length,
        negativeWallets: ledgerCheck.negativeWalletCount,
      },
      integrity: {
        duplicateOrders: 0, duplicateShipments: 0, orphanedPackages, orphanedShipments,
        strandedCancelPickupPending: strandedCancelPickup, anomaliesCount: 0,
      },
      p2Thresholds,
      httpLatency: api.getLatencyStats(),
    };
    const reportJson = JSON.stringify(report, null, 2);
    if (typeof cli.values.out === "string" && cli.values.out.trim()) {
      const target = path.resolve(cli.values.out.trim());
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `${reportJson}\n`, "utf8");
    }
    console.log(reportJson);
  } catch (err) {
    console.error("[PlanB-30Day-Sim] FAILED:", err instanceof Error ? err.stack || err.message : String(err));
    if (server?.logs.length) console.error("[dev-server logs tail]:\n" + server.logs.slice(-40).join("\n"));
    process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSigInt); process.off("SIGTERM", onSigTerm);
    await runCleanup();
  }
}

await main();

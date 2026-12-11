#!/usr/bin/env node
/**
 * Idempotent E2E real-automation experiment seeder for staging CloudBase and local :3880.
 * Usage: node scripts/seed-e2e-experiment.mjs --target=local|staging|cloud|both [--allow-cloud-seed] [--mark-synced=...] [--pause]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_STAGING_API_URL } from "@wxtz/shared";
import { BASE_PATTERNS, BASE_PRODUCTS, BASE_STYLES, BASE_YARNS, mkPatternSteps } from "./dev/catalog.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DOUDIAN_PRODUCT_ID = "3858465159429357869";
const LEGACY_STAGING_DIRTY_WEAVER_IDS = new Set(["usr_0mx5sbaq4ab9c1354ca"]);
const LEGACY_STAGING_DIRTY_WEAVER_NOS = new Set(["WV-JZH-54CA"]);

export function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out[line.slice(0, eq).trim()] = val;
  }
  return out;
}

function normalizeUrlForCompare(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return clean.toLowerCase().replace(/\/+$/, "");
  }
}

export function readProdEnvId(manifestPath = path.join(REPO_ROOT, "cloudbaserc.prod.json")) {
  try {
    if (!fs.existsSync(manifestPath)) return "";
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const id = typeof parsed?.envId === "string" ? parsed.envId.trim() : "";
    if (!id || /replace/i.test(id)) return "";
    return id;
  } catch {
    return "";
  }
}

export function readConfiguredProdApiUrl() {
  const prodEnv = parseEnvFile(path.join(REPO_ROOT, ".env.prod.local"));
  const cloudEnv = parseEnvFile(path.join(REPO_ROOT, ".env.cloud.local"));
  for (const raw of [process.env.WXTZ_PROD_API_URL, prodEnv.WXTZ_PROD_API_URL, cloudEnv.WXTZ_PROD_API_URL]) {
    const v = String(raw || "").trim();
    if (v && /^https?:\/\//i.test(v)) return v.replace(/\/+$/, "");
  }
  return "";
}

export function readConfiguredStagingApiUrl() {
  const cloudEnv = parseEnvFile(path.join(REPO_ROOT, ".env.cloud.local"));
  for (const raw of [
    process.env.WXTZ_STAGING_API_URL,
    process.env.WXTZ_CLOUD_API_URL,
    cloudEnv.WXTZ_STAGING_API_URL,
    cloudEnv.WXTZ_CLOUD_API_URL,
  ]) {
    const v = String(raw || "").trim();
    if (v && /^https?:\/\//i.test(v)) return v.replace(/\/+$/, "");
  }
  return DEFAULT_STAGING_API_URL.replace(/\/+$/, "");
}

export function assertNonProdTarget({ apiUrl = "", health, overview, prodEnvId, prodApiUrl } = {}) {
  const healthStage = typeof health?.envStage === "string" ? health.envStage.trim().toLowerCase() : "";
  const overviewStage = typeof overview?.envStage === "string" ? overview.envStage.trim().toLowerCase() : "";
  if (healthStage === "prod") {
    throw new Error(`HARD BLOCK: 目标 ${apiUrl || "(unknown)"} 健康检查声明 envStage=prod，严禁写入测试/种子数据！`);
  }
  if (overviewStage === "prod") {
    throw new Error(`HARD BLOCK: 目标 ${apiUrl || "(unknown)"} admin.overview 声明 envStage=prod，严禁写入测试/种子数据！`);
  }
  const effectiveProdEnvId = (prodEnvId !== undefined ? String(prodEnvId) : readProdEnvId()).trim().toLowerCase();
  const cleanUrl = String(apiUrl || "").trim().toLowerCase();
  if (effectiveProdEnvId && cleanUrl && cleanUrl.includes(effectiveProdEnvId)) {
    throw new Error(`HARD BLOCK: 目标 URL (${apiUrl}) 命中 cloudbaserc.prod.json 正式环境 envId (${effectiveProdEnvId})，严禁写入测试/种子数据！`);
  }
  const effectiveProdUrl = (prodApiUrl !== undefined ? String(prodApiUrl) : readConfiguredProdApiUrl()).trim();
  if (effectiveProdUrl && cleanUrl && normalizeUrlForCompare(cleanUrl) === normalizeUrlForCompare(effectiveProdUrl)) {
    throw new Error(`HARD BLOCK: 目标 URL (${apiUrl}) 命中正式库 WXTZ_PROD_API_URL，严禁写入测试/种子数据！`);
  }
  return { ok: true, envStage: overviewStage || healthStage || "unknown" };
}

export async function fetchHealth(apiUrl) {
  const clean = String(apiUrl || "").replace(/\/+$/, "");
  let legacyReachable = false;
  try {
    const res = await fetch(clean, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "system.health", payload: {} }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const parsed = JSON.parse(await res.text());
      if (parsed?.ok === true && parsed.data && typeof parsed.data === "object") return parsed.data;
      if (parsed?.ok === false && parsed.code === "NOT_FOUND" && /Unknown cloud action:\s*system\.health/.test(String(parsed.message || ""))) {
        legacyReachable = true;
      }
    }
  } catch {}
  for (const probeUrl of [`${clean}/health`, clean]) {
    try {
      const res = await fetch(probeUrl, { method: "GET", signal: AbortSignal.timeout(15_000) });
      if (!res.ok) continue;
      const parsed = JSON.parse(await res.text());
      if (parsed && typeof parsed === "object" && parsed.ok === true) return parsed;
    } catch {}
  }
  return legacyReachable ? { ok: true, service: "wxtz-api", legacyUnlabeled: true } : null;
}

function parseFlag(name, fallback = "") {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : process.argv.includes(`--${name}`) ? "true" : fallback;
}

const PATTERNS = [
  {
    _id: "pat_test_01", skuCode: "TZ-TEST-01", version: 1, status: "approved",
    parts: [
      { partName: "主体", steps: mkPatternSteps([[1, "奶白 环起 6X", 6], [2, "6V（共 12 针）", 12], [3, "不加不减 12X，塞棉收口留长线", 12]]) },
      { partName: "挂绳", steps: mkPatternSteps([[1, "粉色 锁针 15CH 做顶部挂绳", 15]]) },
    ],
  },
  ...BASE_PATTERNS,
];

const mkStylePayload = (s) => ({
  riskClass: "core", wasteRateBp: 1000, extraAccessoryCostFen: 0, weaverShipShareFen: 300, status: "active", ...s,
});
const STYLES = [
  mkStylePayload({
    _id: "TZ-TEST-01", name: "天真宝宝·全链路实测挂件", standardMin: 45, patternId: "pat_test_01",
    yarnBom: [{ yarnCode: "YARN-WHITE-01", netWeightG: 15 }, { yarnCode: "YARN-PINK-02", netWeightG: 8 }],
    yarnPoolAccrualFen: 300, craftFeeFen: 1500,
  }),
  ...BASE_STYLES.map(({ materialCostFen: _, ...s }) => mkStylePayload(s)),
];

const PRODUCTS = [
  { _id: "prod_test_ready", skuCode: "TZ-TEST-01", saleType: "ready_stock", title: "天真宝宝·全链路实测挂件（48小时内发出）", priceFen: 1990, buyerShipFeeFen: 0, etaText: "48小时内发出", sortOrder: 1, isOnSale: true },
  { _id: "prod_test_mto", skuCode: "TZ-TEST-01", saleType: "made_to_order", title: "天真宝宝·全链路实测挂件（手艺人现钩）", priceFen: 1990, buyerShipFeeFen: 0, etaText: "3-5天发出", sortOrder: 2, isOnSale: true },
  ...BASE_PRODUCTS.slice(0, 3).map(([_id, skuCode, saleType, title, , priceFen], i) => ({
    _id, skuCode, saleType, title, priceFen, buyerShipFeeFen: 0,
    etaText: saleType === "ready_stock" ? "48小时内发出" : "3-5天发出", sortOrder: i + 3, isOnSale: true,
  })),
];

const e2ePhone = process.env.WXTZ_E2E_PHONE || "13800138001";
const mkE2eWeaver = (spec) => ({
  regionCode: "jzh", shippingMode: "auto_pickup", acceptingOrders: true, ...spec,
});

export const E2E_WEAVERS = [
  mkE2eWeaver({
    userId: "usr_e2e_weaver_zj01", phone: "13900026901", realName: "测试织女甲", nickname: "测试织女甲（杭州主测）",
    weaverNo: "ZJ26901", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    dailyCapacityMin: 360, creditScore: 120, bankName: "招商银行杭州富阳支行", bankCardNo: "6214830026901001",
    tags: ["e2e_exp", "d1_live_primary"],
    sendAddress: { contactName: "测试织女甲", contactPhone: e2ePhone, province: "浙江省", city: "杭州市", district: "富阳区", detail: process.env.WXTZ_E2E_ADDR_DETAIL || "测试大道88号1幢" },
    stockBySku: { "TZ-TEST-01": 2, "TZ-SASA-01": 1 }, bagStickerCount: 20,
  }),
  mkE2eWeaver({
    userId: "usr_e2e_weaver_zj02", phone: "13900026902", realName: "测试织女乙", nickname: "测试织女乙（杭州副测）",
    weaverNo: "ZJ26902", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "synced",
    dailyCapacityMin: 360, creditScore: 112, bankName: "工商银行杭州富阳支行", bankCardNo: "6214830026902002",
    tags: ["e2e_exp", "d1_live_secondary"],
    sendAddress: { contactName: "测试织女乙", contactPhone: e2ePhone, province: "浙江省", city: "杭州市", district: "富阳区", detail: process.env.WXTZ_E2E_ADDR_DETAIL_2 || "测试大道88号2幢" },
    stockBySku: { "TZ-TEST-01": 1, "TZ-PAPA-01": 1 }, bagStickerCount: 20,
  }),
  mkE2eWeaver({
    userId: "usr_e2e_weaver_mp03", phone: "13900026903", realName: "测试织女丙", nickname: "测试织女丙（小程序对照池）",
    weaverNo: "JS26903", pool: "mp", dailyCapacityMin: 300, creditScore: 108,
    bankName: "建设银行苏州吴中支行", bankCardNo: "6214830026903003", tags: ["e2e_exp", "mp_pool_control"],
    sendAddress: { contactName: "测试织女丙", contactPhone: "13900026903", province: "江苏省", city: "苏州市", district: "吴中区", detail: "东吴北路66号实验工坊" },
    stockBySku: { "TZ-SASA-01": 1 }, bagStickerCount: 10,
  }),
  mkE2eWeaver({
    userId: "usr_e2e_weaver_dirty04", phone: "13900026904", realName: "测试织女丁", nickname: "测试织女丁（改址熔断对照）",
    weaverNo: "ZJ26904", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "dirty_addr_changed",
    dailyCapacityMin: 240, creditScore: 105, bankName: "农业银行杭州拱墅支行", bankCardNo: "6214830026904004",
    tags: ["e2e_exp", "dirty_addr_control"],
    sendAddress: { contactName: "测试织女丁", contactPhone: e2ePhone, province: "浙江省", city: "杭州市", district: "拱墅区", detail: "湖墅南路120号测试点" },
    stockBySku: {}, bagStickerCount: 5,
  }),
];

async function createAdminClient(target) {
  if (target === "local") {
    const baseUrl = (process.env.WXTZ_LOCAL_API_URL || "http://127.0.0.1:3880").replace(/\/+$/, "");
    const apiUrl = `${baseUrl}/wxtz-api`;
    const health = await fetchHealth(apiUrl);
    assertNonProdTarget({ apiUrl, health });
    const boot = await (await fetch(`${baseUrl}/__dev/bootstrap`, { signal: AbortSignal.timeout(15_000) })).json();
    if (!boot?.adminToken) throw new Error(`Local bootstrap missing adminToken on ${baseUrl}`);
    return { label: `LOCAL (${baseUrl})`, apiUrl, token: boot.adminToken, health };
  }
  const cloudEnv = parseEnvFile(path.join(REPO_ROOT, ".env.cloud.local"));
  const apiUrl = readConfiguredStagingApiUrl();
  const passcode = process.env.WXTZ_ADMIN_PASSCODE || cloudEnv.WXTZ_ADMIN_PASSCODE || "";
  if (!apiUrl || !passcode) throw new Error("Missing WXTZ_STAGING_API_URL/WXTZ_CLOUD_API_URL or WXTZ_ADMIN_PASSCODE in .env.cloud.local");
  const health = await fetchHealth(apiUrl);
  assertNonProdTarget({ apiUrl, health });
  const loginJson = await (await fetch(apiUrl, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "admin.login", payload: { passcode, operatorId: "usr_admin_e2e_seed", persistDevice: false } }),
    signal: AbortSignal.timeout(30_000),
  })).json();
  if (!loginJson?.ok || !loginJson?.data?.token) throw new Error(`Staging admin.login failed: ${JSON.stringify(loginJson)}`);
  return { label: `STAGING (${new URL(apiUrl).host})`, apiUrl, token: loginJson.data.token, health };
}

async function callAdmin(client, action, payload = {}) {
  const res = await fetch(client.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${client.token}` },
    body: JSON.stringify({ action, adminToken: client.token, payload }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json();
  if (!json?.ok) throw new Error(`[${client.label}] ${action} failed (${json?.code ?? res.status}): ${json?.message ?? JSON.stringify(json)}`);
  return json.data;
}

async function seedTarget(target, opts) {
  const client = await createAdminClient(target);
  console.log(`\n=== ${client.label} ===`);

  const overview = await callAdmin(client, "admin.overview", {});
  const stageCheck = assertNonProdTarget({ apiUrl: client.apiUrl, health: client.health, overview });
  console.log(`  [guard] non-prod verified (envStage=${stageCheck.envStage})`);

  if (opts.pause) {
    for (const w of E2E_WEAVERS) {
      await callAdmin(client, "admin.manageWeaverStatus", { userId: w.userId, acceptingOrders: false });
      console.log(`  [paused] ${w.weaverNo} (${w.realName})`);
    }
    return;
  }

  if (opts.markSyncedNos.length > 0) {
    for (const no of opts.markSyncedNos) {
      const w = E2E_WEAVERS.find((x) => x.weaverNo === no);
      if (!w) throw new Error(`Unknown E2E weaverNo in --mark-synced: ${no}`);
      const updated = await callAdmin(client, "admin.syncWeaverDoudianAddress", {
        userId: w.userId, state: "synced", doudianShopId: w.doudianShopId ?? "D1",
      });
      console.log(`  [synced] ${w.weaverNo} -> ${updated.doudianAddressAlias} (state=${updated.doudianAddrSyncState})`);
    }
    const plan = await callAdmin(client, "admin.liveSafeStockPlan", {});
    console.log(`  [safeStockPlan] TZ-TEST-01=${JSON.stringify(plan["TZ-TEST-01"])}, TZ-SASA-01=${JSON.stringify(plan["TZ-SASA-01"])}`);
    return;
  }

  await callAdmin(client, "admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh"] } });
  await callAdmin(client, "admin.updateSettings", { doudian: { driver: "ego_cdp", shipPolicy: "dual" } });
  console.log("  [ok] config: recruit=[jzh], doudian={driver:ego_cdp, shipPolicy:dual}");

  for (const [_id, name, supplierSkuCode, unitCostFen] of BASE_YARNS) {
    await callAdmin(client, "admin.upsertYarn", {
      _id, name, brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false,
      unitWeightG: 50, unitCostFen, supplierId: "SUP_JZH_01", supplierSkuCode, status: "active",
    });
  }
  console.log(`  [ok] yarnCatalog: ${BASE_YARNS.length} base yarns upserted`);

  for (const pat of PATTERNS) await callAdmin(client, "admin.upsertPattern", pat);
  for (const st of STYLES) await callAdmin(client, "admin.upsertStyle", st);
  await callAdmin(client, "admin.bindStyleDoudianProduct", {
    skuCode: "TZ-TEST-01",
    doudianProductId: TEST_DOUDIAN_PRODUCT_ID,
    autoSyncDoudianStock: false,
  });
  for (const prod of PRODUCTS) await callAdmin(client, "admin.upsertProduct", prod);
  console.log(`  [ok] catalog: ${PATTERNS.length} patterns, ${STYLES.length} styles (TZ-TEST-01 -> ${TEST_DOUDIAN_PRODUCT_ID}), ${PRODUCTS.length} products`);

  await callAdmin(client, "admin.upsertReviewer", {
    username: "rev_e2e_01", displayName: "实测审照员01",
    password: process.env.WXTZ_E2E_REVIEWER_PASS || "WxtzE2eRev#2026", status: "active",
  });
  console.log("  [ok] reviewer: rev_e2e_01 (active)");

  const listWeaversRes = await callAdmin(client, "admin.listWeavers", {});
  const existingWeavers = Array.isArray(listWeaversRes?.weavers)
    ? listWeaversRes.weavers
    : Array.isArray(listWeaversRes?.items)
      ? listWeaversRes.items
      : [];

  const existingById = new Map(existingWeavers.map((u) => [String(u.userId ?? u._id ?? "").trim(), u]));

  for (const w of E2E_WEAVERS) {
    const { bagStickerCount, ...profilePayload } = w;
    const prev = existingById.get(w.userId);
    let userSnap;
    let stockCount = 0;
    try {
      const res = await callAdmin(client, "admin.upsertWeaverProfile", profilePayload);
      userSnap = res.user;
      stockCount = res.stockCount;
      if (w.pool === "live" && w.doudianAddrSyncState === "synced" && userSnap?.doudianAddrSyncState !== "synced") {
        userSnap = await callAdmin(client, "admin.syncWeaverDoudianAddress", {
          userId: w.userId, state: "synced", doudianShopId: w.doudianShopId ?? "D1",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!prev || !/INVALID_STATE_TRANSITION|锁\s*1\s*拦截/.test(msg)) throw err;
      userSnap = await callAdmin(client, "admin.manageWeaverStatus", {
        userId: w.userId,
        acceptingOrders: w.acceptingOrders,
        creditScore: w.creditScore,
      });
      console.log(`  [reconcile] weaver ${w.weaverNo} has in-flight package (Lock 1 preserved); updated acceptingOrders=${userSnap.acceptingOrders}`);
    }
    const codes = Array.from({ length: bagStickerCount }, (_, i) => `${w.weaverNo}-E2E-${String(i + 1).padStart(3, "0")}`);
    const stk = await callAdmin(client, "admin.generateBagStickers", { weaverId: w.userId, batchId: `BATCH_E2E_${w.weaverNo}`, codes });
    console.log(`  [ok] weaver ${userSnap.weaverNo} (${userSnap.realName || userSnap.name || w.realName}) pool=${userSnap.pool} sync=${userSnap.doudianAddrSyncState ?? "-"} accepting=${userSnap.acceptingOrders} alias=${userSnap.doudianAddressAlias ?? "-"} stock=${stockCount} stickers=+${stk.createdCount}/skip:${stk.skippedCount}`);
  }

  if (target === "staging") {
    for (const u of existingWeavers) {
      const uid = String(u.userId ?? u._id ?? "").trim();
      const wno = String(u.weaverNo ?? "").trim();
      if (!uid) continue;
      if (!LEGACY_STAGING_DIRTY_WEAVER_IDS.has(uid) && !LEGACY_STAGING_DIRTY_WEAVER_NOS.has(wno)) continue;
      if (u.acceptingOrders === false) {
        console.log(`  [ok] legacy dirty weaver already paused: ${wno || uid}`);
        continue;
      }
      await callAdmin(client, "admin.manageWeaverStatus", { userId: uid, acceptingOrders: false });
      console.log(`  [paused] legacy dirty weaver ${wno || uid} -> acceptingOrders=false`);
    }
  }

  const plan = await callAdmin(client, "admin.liveSafeStockPlan", {});
  const testSafeQty = Number(plan?.["TZ-TEST-01"]?.totalSafeQty ?? 0);
  console.log(`  [summary] liveSafeStockPlan: TZ-TEST-01=${JSON.stringify(plan["TZ-TEST-01"])}, TZ-SASA-01=${JSON.stringify(plan["TZ-SASA-01"])}, TZ-PAPA-01=${JSON.stringify(plan["TZ-PAPA-01"])}`);
  if (!(testSafeQty > 0)) {
    throw new Error(`[${client.label}] Expected liveSafeStockPlan["TZ-TEST-01"].totalSafeQty > 0, got ${testSafeQty}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetArg = parseFlag("target", "local").trim().toLowerCase();
  const pause = parseFlag("pause") === "true";
  const markSyncedNos = parseFlag("mark-synced", "").split(",").map((s) => s.trim()).filter(Boolean);
  const normalizeTarget = (raw) => (raw === "cloud" ? "staging" : raw);
  const targets = targetArg === "both" ? ["staging", "local"] : [normalizeTarget(targetArg)];
  if (targets.includes("prod")) {
    throw new Error("HARD BLOCK: prod 正式库严禁写入 E2E/种子数据！");
  }
  if (targets.includes("staging") && !process.argv.includes("--allow-cloud-seed")) {
    throw new Error("Refusing to seed staging CloudBase without explicit --allow-cloud-seed flag (use --target=local for safe local seeding).");
  }
  for (const t of targets) {
    if (t !== "staging" && t !== "local") throw new Error(`Invalid --target=${t}; expected local, staging, cloud, or both`);
    await seedTarget(t, { pause, markSyncedNos });
  }
  console.log("\n✅ E2E experiment seed operation finished.");
}

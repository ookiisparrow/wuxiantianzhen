#!/usr/bin/env node
/**
 * Idempotent E2E real-automation experiment seeder for both CloudBase and local :3880.
 * Usage: node scripts/seed-e2e-experiment.mjs --target=local|cloud|both [--allow-cloud-seed] [--mark-synced=...] [--pause]
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BASE_PATTERNS, BASE_PRODUCTS, BASE_STYLES, BASE_YARNS, mkPatternSteps } from "./dev/catalog.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseEnvFile(filePath) {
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
    weaverNo: "ZJ26901", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "pending_sync",
    dailyCapacityMin: 360, creditScore: 120, bankName: "招商银行杭州富阳支行", bankCardNo: "6214830026901001",
    tags: ["e2e_exp", "d1_live_primary"],
    sendAddress: { contactName: "测试织女甲", contactPhone: e2ePhone, province: "浙江省", city: "杭州市", district: "富阳区", detail: process.env.WXTZ_E2E_ADDR_DETAIL || "测试大道88号1幢" },
    stockBySku: { "TZ-TEST-01": 2, "TZ-SASA-01": 1 }, bagStickerCount: 20,
  }),
  mkE2eWeaver({
    userId: "usr_e2e_weaver_zj02", phone: "13900026902", realName: "测试织女乙", nickname: "测试织女乙（杭州副测）",
    weaverNo: "ZJ26902", pool: "live", doudianShopId: "D1", doudianAddrSyncState: "pending_sync",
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
    const boot = await (await fetch(`${baseUrl}/__dev/bootstrap`)).json();
    if (!boot?.adminToken) throw new Error(`Local bootstrap missing adminToken on ${baseUrl}`);
    return { label: `LOCAL (${baseUrl})`, apiUrl: `${baseUrl}/wxtz-api`, token: boot.adminToken };
  }
  const cloudEnv = parseEnvFile(path.join(REPO_ROOT, ".env.cloud.local"));
  const apiUrl = (process.env.WXTZ_CLOUD_API_URL || cloudEnv.WXTZ_CLOUD_API_URL || "").replace(/\/+$/, "");
  const passcode = process.env.WXTZ_ADMIN_PASSCODE || cloudEnv.WXTZ_ADMIN_PASSCODE || "";
  if (!apiUrl || !passcode) throw new Error("Missing WXTZ_CLOUD_API_URL or WXTZ_ADMIN_PASSCODE in .env.cloud.local");
  const loginJson = await (await fetch(apiUrl, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "admin.login", payload: { passcode, operatorId: "usr_admin_e2e_seed", persistDevice: false } }),
  })).json();
  if (!loginJson?.ok || !loginJson?.data?.token) throw new Error(`Cloud admin.login failed: ${JSON.stringify(loginJson)}`);
  return { label: `CLOUD (${new URL(apiUrl).host})`, apiUrl, token: loginJson.data.token };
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
  for (const prod of PRODUCTS) await callAdmin(client, "admin.upsertProduct", prod);
  console.log(`  [ok] catalog: ${PATTERNS.length} patterns, ${STYLES.length} styles, ${PRODUCTS.length} products`);

  await callAdmin(client, "admin.upsertReviewer", {
    username: "rev_e2e_01", displayName: "实测审照员01",
    password: process.env.WXTZ_E2E_REVIEWER_PASS || "WxtzE2eRev#2026", status: "active",
  });
  console.log("  [ok] reviewer: rev_e2e_01 (configured)");

  const existingById = new Map(((await callAdmin(client, "admin.listWeavers", {})).items || []).map((u) => [u._id, u]));
  for (const w of E2E_WEAVERS) {
    const prev = existingById.get(w.userId);
    const doudianAddrSyncState = prev?.doudianAddrSyncState === "synced" && w.doudianAddrSyncState === "pending_sync" ? "synced" : w.doudianAddrSyncState;
    const { bagStickerCount, ...profilePayload } = w;
    const res = await callAdmin(client, "admin.upsertWeaverProfile", { ...profilePayload, doudianAddrSyncState });
    const codes = Array.from({ length: bagStickerCount }, (_, i) => `${w.weaverNo}-E2E-${String(i + 1).padStart(3, "0")}`);
    const stk = await callAdmin(client, "admin.generateBagStickers", { weaverId: w.userId, batchId: `BATCH_E2E_${w.weaverNo}`, codes });
    console.log(`  [ok] weaver ${res.user.weaverNo} (${res.user.realName}) pool=${res.user.pool} sync=${res.user.doudianAddrSyncState ?? "-"} alias=${res.user.doudianAddressAlias ?? "-"} stock=${res.stockCount} stickers=+${stk.createdCount}/skip:${stk.skippedCount}`);
  }

  const plan = await callAdmin(client, "admin.liveSafeStockPlan", {});
  console.log(`  [summary] liveSafeStockPlan: TZ-TEST-01=${JSON.stringify(plan["TZ-TEST-01"])}, TZ-SASA-01=${JSON.stringify(plan["TZ-SASA-01"])}, TZ-PAPA-01=${JSON.stringify(plan["TZ-PAPA-01"])}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetArg = parseFlag("target", "local");
  const pause = parseFlag("pause") === "true";
  const markSyncedNos = parseFlag("mark-synced", "").split(",").map((s) => s.trim()).filter(Boolean);
  const targets = targetArg === "both" ? ["cloud", "local"] : [targetArg];
  if (targets.includes("cloud") && !process.argv.includes("--allow-cloud-seed")) {
    throw new Error("Refusing to seed CloudBase without explicit --allow-cloud-seed flag (use --target=local for safe local seeding).");
  }
  for (const t of targets) {
    if (t !== "cloud" && t !== "local") throw new Error(`Invalid --target=${t}; expected cloud, local, or both`);
    await seedTarget(t, { pause, markSyncedNos });
  }
  console.log("\n✅ E2E experiment seed operation finished.");
}

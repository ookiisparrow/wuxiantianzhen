#!/usr/bin/env node
/**
 * Idempotent E2E real-automation experiment seeder for both CloudBase and local :3880.
 *
 * Usage:
 *   node scripts/seed-e2e-experiment.mjs --target=both
 *   node scripts/seed-e2e-experiment.mjs --target=cloud
 *   node scripts/seed-e2e-experiment.mjs --target=local
 *   node scripts/seed-e2e-experiment.mjs --target=both --mark-synced=ZJ26901,ZJ26902
 *   node scripts/seed-e2e-experiment.mjs --target=both --pause
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function parseFlag(name, fallback = "") {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  if (process.argv.includes(`--${name}`)) return "true";
  return fallback;
}

const BASE_YARNS = [
  ["YARN-WHITE-01", "奶白", "JZH-4P-001", 400],
  ["YARN-PINK-02", "粉色", "JZH-4P-002", 420],
  ["YARN-CREAM-03", "米黄", "JZH-4P-003", 400],
  ["YARN-TAN-04", "浅棕", "JZH-4P-004", 400],
  ["YARN-RED-05", "大红", "JZH-4P-005", 420],
  ["YARN-YELLOW-06", "鹅黄", "JZH-4P-006", 400],
  ["YARN-GREEN-07", "浅绿", "JZH-4P-007", 400],
  ["YARN-BLUE-08", "浅蓝", "JZH-4P-008", 400],
  ["YARN-PURPLE-09", "浅紫", "JZH-4P-009", 400],
  ["YARN-GRAY-10", "浅灰", "JZH-4P-010", 400],
  ["YARN-BROWN-11", "深棕", "JZH-4P-011", 400],
  ["YARN-BLACK-12", "黑色", "JZH-4P-012", 400],
];

const PATTERNS = [
  {
    _id: "pat_test_01",
    skuCode: "TZ-TEST-01",
    version: 1,
    status: "approved",
    parts: [
      {
        partName: "主体",
        steps: [
          { rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 },
          { rowNo: 2, text: "6V（共 12 针）", stitchCount: 12 },
          { rowNo: 3, text: "不加不减 12X，塞棉收口留长线", stitchCount: 12 },
        ],
      },
      {
        partName: "挂绳",
        steps: [{ rowNo: 1, text: "粉色 锁针 15CH 做顶部挂绳", stitchCount: 15 }],
      },
    ],
  },
  {
    _id: "pat_sasa_01",
    skuCode: "TZ-SASA-01",
    version: 1,
    status: "approved",
    parts: [
      {
        partName: "主体",
        steps: [
          { rowNo: 1, text: "奶白 环起 6X", stitchCount: 6 },
          { rowNo: 2, text: "6V（共 12 针）", stitchCount: 12 },
          { rowNo: 3, text: "隔一加一（X, V）×6（共 18 针）", stitchCount: 18 },
          { rowNo: 4, text: "不加不减 18X，塞棉收口留长线", stitchCount: 18 },
        ],
      },
      {
        partName: "腮红与挂绳",
        steps: [
          { rowNo: 1, text: "粉色 锁针 18CH 做顶部挂绳", stitchCount: 18 },
          { rowNo: 2, text: "缝合双耳并绣出眼睛", stitchCount: 4 },
        ],
      },
    ],
  },
  {
    _id: "pat_papa_01",
    skuCode: "TZ-PAPA-01",
    version: 1,
    status: "approved",
    parts: [
      {
        partName: "主体",
        steps: [
          { rowNo: 1, text: "粉色 环起 6X", stitchCount: 6 },
          { rowNo: 2, text: "6V（共 12 针）", stitchCount: 12 },
        ],
      },
    ],
  },
];

const STYLES = [
  {
    _id: "TZ-TEST-01",
    name: "天真宝宝·全链路实测挂件",
    riskClass: "core",
    standardMin: 45,
    patternId: "pat_test_01",
    yarnBom: [
      { yarnCode: "YARN-WHITE-01", netWeightG: 15 },
      { yarnCode: "YARN-PINK-02", netWeightG: 8 },
    ],
    wasteRateBp: 1000,
    extraAccessoryCostFen: 0,
    yarnPoolAccrualFen: 300,
    craftFeeFen: 1500,
    weaverShipShareFen: 300,
    status: "active",
  },
  {
    _id: "TZ-SASA-01",
    name: "天真宝宝·sasa 挂件",
    riskClass: "core",
    standardMin: 90,
    patternId: "pat_sasa_01",
    yarnBom: [
      { yarnCode: "YARN-WHITE-01", netWeightG: 20 },
      { yarnCode: "YARN-PINK-02", netWeightG: 10 },
    ],
    wasteRateBp: 1000,
    extraAccessoryCostFen: 0,
    yarnPoolAccrualFen: 400,
    craftFeeFen: 2800,
    weaverShipShareFen: 300,
    status: "active",
  },
  {
    _id: "TZ-PAPA-01",
    name: "天真宝宝·papa 桌面摆件",
    riskClass: "core",
    standardMin: 110,
    patternId: "pat_papa_01",
    yarnBom: [{ yarnCode: "YARN-PINK-02", netWeightG: 25 }],
    wasteRateBp: 1000,
    extraAccessoryCostFen: 0,
    yarnPoolAccrualFen: 350,
    craftFeeFen: 3200,
    weaverShipShareFen: 300,
    status: "active",
  },
];

const PRODUCTS = [
  { _id: "prod_test_ready", skuCode: "TZ-TEST-01", saleType: "ready_stock", title: "天真宝宝·全链路实测挂件（48小时内发出）", priceFen: 1990, buyerShipFeeFen: 0, etaText: "48小时内发出", sortOrder: 1, isOnSale: true },
  { _id: "prod_test_mto", skuCode: "TZ-TEST-01", saleType: "made_to_order", title: "天真宝宝·全链路实测挂件（手艺人现钩）", priceFen: 1990, buyerShipFeeFen: 0, etaText: "3-5天发出", sortOrder: 2, isOnSale: true },
  { _id: "prod_sasa_ready", skuCode: "TZ-SASA-01", saleType: "ready_stock", title: "天真宝宝·sasa（48小时内发出）", priceFen: 5800, buyerShipFeeFen: 0, etaText: "48小时内发出", sortOrder: 3, isOnSale: true },
  { _id: "prod_sasa_mto", skuCode: "TZ-SASA-01", saleType: "made_to_order", title: "天真宝宝·sasa（手艺人现钩）", priceFen: 5800, buyerShipFeeFen: 0, etaText: "3-5天发出", sortOrder: 4, isOnSale: true },
  { _id: "prod_papa_mto", skuCode: "TZ-PAPA-01", saleType: "made_to_order", title: "天真宝宝·papa（手艺人现钩）", priceFen: 6800, buyerShipFeeFen: 0, etaText: "3-5天发出", sortOrder: 5, isOnSale: true },
];

/**
 * 4 E2E test weavers covering the entire automation matrix:
 *  - ZJ26901 / ZJ26902: D1 live pool, synthetic Hangzhou test addresses (override via WXTZ_E2E_PHONE / WXTZ_E2E_ADDR_DETAIL)
 *  - JS26903: mp pool isolation control
 *  - ZJ26904: dirty_addr_changed safety-interlock control
 */
export const E2E_WEAVERS = [
  {
    userId: "usr_e2e_weaver_zj01",
    phone: "13900026901",
    realName: "测试织女甲",
    nickname: "测试织女甲（杭州主测）",
    weaverNo: "ZJ26901",
    regionCode: "jzh",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "pending_sync",
    shippingMode: "auto_pickup",
    acceptingOrders: true,
    dailyCapacityMin: 360,
    creditScore: 120,
    bankName: "招商银行杭州富阳支行",
    bankCardNo: "6214830026901001",
    tags: ["e2e_exp", "d1_live_primary"],
    sendAddress: {
      contactName: "测试织女甲",
      contactPhone: process.env.WXTZ_E2E_PHONE || "13800138001",
      province: "浙江省",
      city: "杭州市",
      district: "富阳区",
      detail: process.env.WXTZ_E2E_ADDR_DETAIL || "测试大道88号1幢",
    },
    stockBySku: { "TZ-TEST-01": 2, "TZ-SASA-01": 1 },
    bagStickerCount: 20,
  },
  {
    userId: "usr_e2e_weaver_zj02",
    phone: "13900026902",
    realName: "测试织女乙",
    nickname: "测试织女乙（杭州副测）",
    weaverNo: "ZJ26902",
    regionCode: "jzh",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "pending_sync",
    shippingMode: "auto_pickup",
    acceptingOrders: true,
    dailyCapacityMin: 360,
    creditScore: 112,
    bankName: "工商银行杭州富阳支行",
    bankCardNo: "6214830026902002",
    tags: ["e2e_exp", "d1_live_secondary"],
    sendAddress: {
      contactName: "测试织女乙",
      contactPhone: process.env.WXTZ_E2E_PHONE || "13800138001",
      province: "浙江省",
      city: "杭州市",
      district: "富阳区",
      detail: process.env.WXTZ_E2E_ADDR_DETAIL_2 || "测试大道88号2幢",
    },
    stockBySku: { "TZ-TEST-01": 1, "TZ-PAPA-01": 1 },
    bagStickerCount: 20,
  },
  {
    userId: "usr_e2e_weaver_mp03",
    phone: "13900026903",
    realName: "测试织女丙",
    nickname: "测试织女丙（小程序对照池）",
    weaverNo: "JS26903",
    regionCode: "jzh",
    pool: "mp",
    shippingMode: "auto_pickup",
    acceptingOrders: true,
    dailyCapacityMin: 300,
    creditScore: 108,
    bankName: "建设银行苏州吴中支行",
    bankCardNo: "6214830026903003",
    tags: ["e2e_exp", "mp_pool_control"],
    sendAddress: {
      contactName: "测试织女丙",
      contactPhone: "13900026903",
      province: "江苏省",
      city: "苏州市",
      district: "吴中区",
      detail: "东吴北路66号实验工坊",
    },
    stockBySku: { "TZ-SASA-01": 1 },
    bagStickerCount: 10,
  },
  {
    userId: "usr_e2e_weaver_dirty04",
    phone: "13900026904",
    realName: "测试织女丁",
    nickname: "测试织女丁（改址熔断对照）",
    weaverNo: "ZJ26904",
    regionCode: "jzh",
    pool: "live",
    doudianShopId: "D1",
    doudianAddrSyncState: "dirty_addr_changed",
    shippingMode: "auto_pickup",
    acceptingOrders: true,
    dailyCapacityMin: 240,
    creditScore: 105,
    bankName: "农业银行杭州拱墅支行",
    bankCardNo: "6214830026904004",
    tags: ["e2e_exp", "dirty_addr_control"],
    sendAddress: {
      contactName: "测试织女丁",
      contactPhone: process.env.WXTZ_E2E_PHONE || "13800138001",
      province: "浙江省",
      city: "杭州市",
      district: "拱墅区",
      detail: "湖墅南路120号测试点",
    },
    stockBySku: {},
    bagStickerCount: 5,
  },
];

async function createAdminClient(target) {
  if (target === "local") {
    const baseUrl = (process.env.WXTZ_LOCAL_API_URL || "http://127.0.0.1:3880").replace(/\/+$/, "");
    const bootRes = await fetch(`${baseUrl}/__dev/bootstrap`);
    const boot = await bootRes.json();
    if (!boot?.adminToken) throw new Error(`Local bootstrap missing adminToken on ${baseUrl}`);
    return {
      label: `LOCAL (${baseUrl})`,
      apiUrl: `${baseUrl}/wxtz-api`,
      token: boot.adminToken,
    };
  }
  const cloudEnv = parseEnvFile(path.join(REPO_ROOT, ".env.cloud.local"));
  const apiUrl = (process.env.WXTZ_CLOUD_API_URL || cloudEnv.WXTZ_CLOUD_API_URL || "").replace(/\/+$/, "");
  const passcode = process.env.WXTZ_ADMIN_PASSCODE || cloudEnv.WXTZ_ADMIN_PASSCODE || "";
  if (!apiUrl || !passcode) throw new Error("Missing WXTZ_CLOUD_API_URL or WXTZ_ADMIN_PASSCODE in .env.cloud.local");
  const loginRes = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "admin.login", payload: { passcode, operatorId: "usr_admin_e2e_seed" } }),
  });
  const loginJson = await loginRes.json();
  if (!loginJson?.ok || !loginJson?.data?.token) {
    throw new Error(`Cloud admin.login failed: ${JSON.stringify(loginJson)}`);
  }
  return {
    label: `CLOUD (${new URL(apiUrl).host})`,
    apiUrl,
    token: loginJson.data.token,
  };
}

async function callAdmin(client, action, payload = {}) {
  const res = await fetch(client.apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${client.token}` },
    body: JSON.stringify({ action, adminToken: client.token, payload }),
    signal: AbortSignal.timeout(30_000),
  });
  const json = await res.json();
  if (!json?.ok) {
    throw new Error(`[${client.label}] ${action} failed (${json?.code ?? res.status}): ${json?.message ?? JSON.stringify(json)}`);
  }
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
        userId: w.userId,
        state: "synced",
        doudianShopId: w.doudianShopId ?? "D1",
      });
      console.log(`  [synced] ${w.weaverNo} -> ${updated.doudianAddressAlias} (state=${updated.doudianAddrSyncState})`);
    }
    const plan = await callAdmin(client, "admin.liveSafeStockPlan", {});
    console.log(`  [safeStockPlan] TZ-TEST-01=${JSON.stringify(plan["TZ-TEST-01"])}, TZ-SASA-01=${JSON.stringify(plan["TZ-SASA-01"])}`);
    return;
  }

  // 1) System config & workstation settings
  await callAdmin(client, "admin.setConfig", { key: "recruit", value: { activeRecruitRegions: ["jzh"] } });
  await callAdmin(client, "admin.updateSettings", {
    doudian: { driver: "ego_cdp", shipPolicy: "dual" },
  });
  console.log("  [ok] config: recruit=[jzh], doudian={driver:ego_cdp, shipPolicy:dual}");

  // 2) 12 base yarns
  for (const [_id, name, supplierSkuCode, unitCostFen] of BASE_YARNS) {
    await callAdmin(client, "admin.upsertYarn", {
      _id, name, brand: "江南线厂", itemType: "yarn", isBase12: true, isMaterialPack: false,
      unitWeightG: 50, unitCostFen, supplierId: "SUP_JZH_01", supplierSkuCode, status: "active",
    });
  }
  console.log(`  [ok] yarnCatalog: ${BASE_YARNS.length} base yarns upserted`);

  // 3) Patterns, styles, products
  for (const pat of PATTERNS) {
    await callAdmin(client, "admin.upsertPattern", pat);
  }
  for (const st of STYLES) {
    await callAdmin(client, "admin.upsertStyle", st);
  }
  for (const prod of PRODUCTS) {
    await callAdmin(client, "admin.upsertProduct", prod);
  }
  console.log(`  [ok] catalog: ${PATTERNS.length} patterns, ${STYLES.length} styles, ${PRODUCTS.length} products`);

  // 4) Blind QC reviewer
  const e2eReviewerPassword = process.env.WXTZ_E2E_REVIEWER_PASS || "WxtzE2eRev#2026";
  await callAdmin(client, "admin.upsertReviewer", {
    username: "rev_e2e_01",
    displayName: "实测审照员01",
    password: e2eReviewerPassword,
    status: "active",
  });
  console.log("  [ok] reviewer: rev_e2e_01 (configured)");

  // 5) 4 E2E weavers + real addresses + stock + deterministic bag stickers
  const existingWeaversRes = await callAdmin(client, "admin.listWeavers", {});
  const existingById = new Map((existingWeaversRes.items || []).map((u) => [u._id, u]));

  for (const w of E2E_WEAVERS) {
    const prev = existingById.get(w.userId);
    // Preserve synced state if already verified in Doudian on re-runs
    const doudianAddrSyncState =
      prev?.doudianAddrSyncState === "synced" && w.doudianAddrSyncState === "pending_sync"
        ? "synced"
        : w.doudianAddrSyncState;
    const { bagStickerCount, ...profilePayload } = w;
    const res = await callAdmin(client, "admin.upsertWeaverProfile", {
      ...profilePayload,
      doudianAddrSyncState,
    });

    const explicitCodes = Array.from(
      { length: bagStickerCount },
      (_, idx) => `${w.weaverNo}-E2E-${String(idx + 1).padStart(3, "0")}`,
    );
    const stk = await callAdmin(client, "admin.generateBagStickers", {
      weaverId: w.userId,
      batchId: `BATCH_E2E_${w.weaverNo}`,
      codes: explicitCodes,
    });
    console.log(
      `  [ok] weaver ${res.user.weaverNo} (${res.user.realName}) pool=${res.user.pool} sync=${res.user.doudianAddrSyncState ?? "-"} alias=${res.user.doudianAddressAlias ?? "-"} stock=${res.stockCount} stickers=+${stk.createdCount}/skip:${stk.skippedCount}`,
    );
  }

  const plan = await callAdmin(client, "admin.liveSafeStockPlan", {});
  console.log(
    `  [summary] liveSafeStockPlan: TZ-TEST-01=${JSON.stringify(plan["TZ-TEST-01"])}, TZ-SASA-01=${JSON.stringify(plan["TZ-SASA-01"])}, TZ-PAPA-01=${JSON.stringify(plan["TZ-PAPA-01"])}`,
  );
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const targetArg = parseFlag("target", "local");
  const allowCloudSeed = process.argv.includes("--allow-cloud-seed");
  const pause = parseFlag("pause") === "true";
  const markSyncedRaw = parseFlag("mark-synced", "");
  const markSyncedNos = markSyncedRaw ? markSyncedRaw.split(",").map((s) => s.trim()).filter(Boolean) : [];
  const targets = targetArg === "both" ? ["cloud", "local"] : [targetArg];

  if (targets.includes("cloud") && !allowCloudSeed) {
    throw new Error("Refusing to seed CloudBase without explicit --allow-cloud-seed flag (use --target=local for safe local seeding).");
  }

  for (const t of targets) {
    if (t !== "cloud" && t !== "local") throw new Error(`Invalid --target=${t}; expected cloud, local, or both`);
    await seedTarget(t, { pause, markSyncedNos });
  }
  console.log("\n✅ E2E experiment seed operation finished.");
}

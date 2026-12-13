#!/usr/bin/env node
/**
 * Unified 3-tier TestDB check & prepare CLI (local / staging / prod).
 * Usage:
 *   node scripts/testdb-tool.mjs check [--target=local|staging|prod|all]
 *   node scripts/testdb-tool.mjs prepare --target=local|staging
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectTestFixtureContamination } from "@wxtz/shared";
import {
  assertNonProdTarget,
  fetchHealth,
  parseEnvFile,
  readConfiguredProdApiUrl,
  readConfiguredStagingApiUrl,
} from "./seed-e2e-experiment.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEST_DOUDIAN_PRODUCT_ID = "3858465159429357869";

function normalizeUrl(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  try {
    const u = new URL(clean);
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return clean.toLowerCase().replace(/\/+$/, "");
  }
}

function readWorkstationStagingToken(stagingApiUrl) {
  for (const wsStateFile of [
    path.join(os.homedir(), ".wxtz-workstation", "workstation-state.json"),
    path.join(REPO_ROOT, ".local-dev", "workstation-state.json"),
  ]) {
    try {
      if (!fs.existsSync(wsStateFile)) continue;
      const parsed = JSON.parse(fs.readFileSync(wsStateFile, "utf8"));
      const cfg = parsed && typeof parsed.config === "object" && parsed.config ? parsed.config : {};
      const endpoint = cfg.cloudEndpointUrl || cfg.cloudApiUrl || parsed.cloudEndpointUrl || parsed.apiUrl || "";
      const token = cfg.cloudAdminToken || cfg.adminToken || parsed.cloudAdminToken || parsed.adminToken || "";
      if (!endpoint || !token) continue;
      if (normalizeUrl(endpoint) !== normalizeUrl(stagingApiUrl)) continue;
      return String(token).trim();
    } catch {}
  }
  return "";
}

async function callAdminRaw(apiUrl, action, payload = {}, token = "") {
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ action, ...(token ? { adminToken: token } : {}), payload }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`${action} returned non-JSON HTTP ${res.status}: ${text.slice(0, 180)}`);
  }
  return { status: res.status, json };
}

async function callAdminOk(apiUrl, action, payload = {}, token = "") {
  const { json } = await callAdminRaw(apiUrl, action, payload, token);
  if (!json?.ok) throw new Error(`${action} failed (${json?.code ?? "ERR"}): ${json?.message ?? JSON.stringify(json)}`);
  return json.data;
}

function extractWeavers(listRes) {
  if (Array.isArray(listRes?.weavers)) return listRes.weavers;
  if (Array.isArray(listRes?.items)) return listRes.items;
  return [];
}

function extractReviewers(listRes) {
  if (Array.isArray(listRes)) return listRes;
  if (Array.isArray(listRes?.items)) return listRes.items;
  return [];
}

async function acquireStagingAuth(apiUrl) {
  const wsToken = readWorkstationStagingToken(apiUrl);
  if (wsToken) {
    const res = await callAdminRaw(apiUrl, "admin.overview", {}, wsToken);
    if (res.json?.ok === true) {
      return { token: wsToken, overview: res.json.data, source: "workstation-state.json" };
    }
    const authCodes = new Set(["FORBIDDEN", "UNAUTHORIZED", "AUTH_EXPIRED", "TOKEN_EXPIRED"]);
    if (!authCodes.has(String(res.json?.code || ""))) {
      throw new Error(`admin.overview failed (${res.json?.code ?? res.status}): ${res.json?.message ?? JSON.stringify(res.json)}`);
    }
  }
  const cloudEnv = parseEnvFile(path.join(REPO_ROOT, ".env.cloud.local"));
  const passcode = (process.env.WXTZ_ADMIN_PASSCODE || cloudEnv.WXTZ_ADMIN_PASSCODE || "").trim();
  if (!passcode) {
    throw new Error("未找到有效的 workstation-state.json 令牌，且 .env.cloud.local / 环境变量缺少 WXTZ_ADMIN_PASSCODE");
  }
  const login = await callAdminOk(apiUrl, "admin.login", {
    passcode,
    operatorId: "usr_admin_testdb_check",
    persistDevice: false,
  });
  if (!login?.token) throw new Error("staging admin.login 未返回有效 token");
  const overview = await callAdminOk(apiUrl, "admin.overview", {}, login.token);
  return { token: login.token, overview, source: "admin.login" };
}

async function checkLocal() {
  const baseUrl = (process.env.WXTZ_LOCAL_API_URL || "http://127.0.0.1:3880").replace(/\/+$/, "");
  const apiUrl = `${baseUrl}/wxtz-api`;
  const failures = [];
  const notes = [];

  const health = await fetchHealth(apiUrl);
  if (!health || health.ok !== true) {
    return { target: "local", status: "FAIL", failures: [`无法连接本机开发服 ${apiUrl}/health（请先运行 npm run dev）`], notes };
  }
  if (health.envStage !== "local") {
    failures.push(`health.envStage 应为 "local"，实际为 ${JSON.stringify(health.envStage)}`);
  } else {
    notes.push(`health ok (envStage=local, collections=${health.collections ?? "?"})`);
  }

  let token = "";
  try {
    const bootRes = await fetch(`${baseUrl}/__dev/bootstrap`, { signal: AbortSignal.timeout(15_000) });
    const boot = await bootRes.json();
    token = String(boot?.adminToken || "");
    if (!token) failures.push("/__dev/bootstrap 缺少 adminToken");
  } catch (err) {
    failures.push(`读取 /__dev/bootstrap 失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!token) return { target: "local", status: "FAIL", failures, notes };

  try {
    const overview = await callAdminOk(apiUrl, "admin.overview", {}, token);
    if (overview?.envStage !== "local") {
      failures.push(`admin.overview.envStage 应为 "local"，实际为 ${JSON.stringify(overview?.envStage)}`);
    }

    const [weaversRes, assets, plan, reviewersRes] = await Promise.all([
      callAdminOk(apiUrl, "admin.listWeavers", {}, token),
      callAdminOk(apiUrl, "admin.listCatalogStudioAssets", {}, token),
      callAdminOk(apiUrl, "admin.liveSafeStockPlan", {}, token),
      callAdminOk(apiUrl, "admin.listReviewers", {}, token),
    ]);

    const weavers = extractWeavers(weaversRes);
    for (const no of ["WV-JZH-001", "ZJ26901"]) {
      const w = weavers.find((x) => x.weaverNo === no);
      if (!w) failures.push(`缺少可运行织女 ${no}`);
      else if (!w.acceptingOrders || w.doudianAddrSyncState !== "synced") {
        failures.push(`织女 ${no} 未处于可运行态 (acceptingOrders=${w.acceptingOrders}, doudianAddrSyncState=${w.doudianAddrSyncState})`);
      }
    }

    const styles = Array.isArray(assets?.styles) ? assets.styles : [];
    const testStyle = styles.find((s) => s._id === "TZ-TEST-01");
    const sasaStyle = styles.find((s) => s._id === "TZ-SASA-01");
    if (!testStyle) failures.push("缺少款式 TZ-TEST-01");
    else if (testStyle.doudianProductId !== TEST_DOUDIAN_PRODUCT_ID) {
      failures.push(`TZ-TEST-01 未绑定抖店测试商品 ${TEST_DOUDIAN_PRODUCT_ID}（实际 ${testStyle.doudianProductId ?? "空"}）`);
    }
    if (!sasaStyle) failures.push("缺少款式 TZ-SASA-01");

    const safeQty = Number(plan?.["TZ-TEST-01"]?.totalSafeQty ?? 0);
    if (!(safeQty > 0)) failures.push(`liveSafeStockPlan["TZ-TEST-01"].totalSafeQty 应 > 0，实际 ${safeQty}`);
    else notes.push(`TZ-TEST-01 safeStock=${safeQty}`);

    const reviewers = extractReviewers(reviewersRes);
    const activeReviewers = reviewers.filter((r) => r.status === "active");
    if (activeReviewers.length === 0) failures.push("缺少启用态审照员");
    else notes.push(`activeReviewers=${activeReviewers.map((r) => r.username).join(",")}`);
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }

  return { target: "local", status: failures.length === 0 ? "PASS" : "FAIL", failures, notes };
}

async function checkStaging() {
  const apiUrl = readConfiguredStagingApiUrl();
  const failures = [];
  const notes = [];

  const health = await fetchHealth(apiUrl);
  if (!health || health.ok !== true) {
    return { target: "staging", status: "FAIL", failures: [`无法连接线上测试库 ${apiUrl}/health`], notes };
  }
  try {
    assertNonProdTarget({ apiUrl, health });
    notes.push(`health ok (envStage=${health.envStage ?? "legacy-unlabeled"})`);
  } catch (err) {
    return { target: "staging", status: "FAIL", failures: [err instanceof Error ? err.message : String(err)], notes };
  }

  try {
    const { token, overview, source } = await acquireStagingAuth(apiUrl);
    assertNonProdTarget({ apiUrl, health, overview });
    notes.push(`auth=${source}, overview.envStage=${overview?.envStage ?? "legacy-unlabeled"}`);

    const [weaversRes, assets, plan, reviewersRes] = await Promise.all([
      callAdminOk(apiUrl, "admin.listWeavers", {}, token),
      callAdminOk(apiUrl, "admin.listCatalogStudioAssets", {}, token),
      callAdminOk(apiUrl, "admin.liveSafeStockPlan", {}, token),
      callAdminOk(apiUrl, "admin.listReviewers", {}, token),
    ]);

    const weavers = extractWeavers(weaversRes);
    const zj01 = weavers.find((w) => w.weaverNo === "ZJ26901" || w.userId === "usr_e2e_weaver_zj01");
    if (!zj01) failures.push("缺少主测织女 ZJ26901 (usr_e2e_weaver_zj01)");
    else if (!zj01.acceptingOrders || zj01.doudianAddrSyncState !== "synced") {
      failures.push(`主测织女 ZJ26901 未处于可运行态 (acceptingOrders=${zj01.acceptingOrders}, doudianAddrSyncState=${zj01.doudianAddrSyncState})`);
    }

    const legacyDirty = weavers.find((w) => w.weaverNo === "WV-JZH-54CA" || w.userId === "usr_0mx5sbaq4ab9c1354ca");
    if (legacyDirty && legacyDirty.acceptingOrders !== false) {
      failures.push(`遗留脏测试织女 ${legacyDirty.weaverNo ?? legacyDirty.userId} 仍处于接单中 (acceptingOrders=true)，请运行 testdb:prepare:staging 暂停`);
    }

    const styles = Array.isArray(assets?.styles) ? assets.styles : [];
    const testStyle = styles.find((s) => s._id === "TZ-TEST-01");
    if (!testStyle) failures.push("缺少测试款式 TZ-TEST-01");
    else if (testStyle.doudianProductId !== TEST_DOUDIAN_PRODUCT_ID) {
      failures.push(`TZ-TEST-01 未绑定抖店测试商品 ${TEST_DOUDIAN_PRODUCT_ID}（实际 ${testStyle.doudianProductId ?? "空"}）`);
    }

    const safeQty = Number(plan?.["TZ-TEST-01"]?.totalSafeQty ?? 0);
    if (!(safeQty > 0)) failures.push(`liveSafeStockPlan["TZ-TEST-01"].totalSafeQty 应 > 0，实际 ${safeQty}`);
    else notes.push(`TZ-TEST-01 safeStock=${safeQty}`);

    const reviewers = extractReviewers(reviewersRes);
    const e2eRev = reviewers.find((r) => r.username === "rev_e2e_01");
    if (!e2eRev || e2eRev.status !== "active") {
      failures.push(`缺少启用态实测审照员 rev_e2e_01 (当前: ${e2eRev ? e2eRev.status : "不存在"})`);
    } else {
      notes.push("rev_e2e_01=active");
    }
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }

  return { target: "staging", status: failures.length === 0 ? "PASS" : "FAIL", failures, notes };
}

async function checkProd() {
  const apiUrl = readConfiguredProdApiUrl();
  if (!apiUrl) {
    return { target: "prod", status: "SKIPPED", failures: [], notes: ["未配置 WXTZ_PROD_API_URL"] };
  }

  const failures = [];
  const notes = [];
  const health = await fetchHealth(apiUrl);
  if (!health || health.ok !== true) {
    return { target: "prod", status: "FAIL", failures: [`无法连接正式库 ${apiUrl}/health`], notes };
  }
  if (health.envStage !== "prod") {
    failures.push(`正式库 health.envStage 应为 "prod"，实际为 ${JSON.stringify(health.envStage)}`);
  } else {
    notes.push(`health ok (envStage=prod, envId=${health.envId ?? "-"})`);
  }

  const prodEnv = parseEnvFile(path.join(REPO_ROOT, ".env.prod.local"));
  let token = (process.env.WXTZ_PROD_ADMIN_TOKEN || prodEnv.WXTZ_PROD_ADMIN_TOKEN || "").trim();
  if (!token) {
    const passcode = (process.env.WXTZ_PROD_ADMIN_PASSCODE || prodEnv.WXTZ_PROD_ADMIN_PASSCODE || "").trim();
    if (!passcode) {
      failures.push("已配置 WXTZ_PROD_API_URL，但缺少只读巡检凭证 WXTZ_PROD_ADMIN_TOKEN 或 WXTZ_PROD_ADMIN_PASSCODE");
      return { target: "prod", status: "FAIL", failures, notes };
    }
    try {
      const login = await callAdminOk(apiUrl, "admin.login", {
        passcode,
        operatorId: "usr_admin_prod_audit",
        persistDevice: false,
      });
      token = String(login?.token || "");
    } catch (err) {
      failures.push(`正式库只读巡检登录失败: ${err instanceof Error ? err.message : String(err)}`);
      return { target: "prod", status: "FAIL", failures, notes };
    }
  }

  try {
    const [overview, weaversRes, assets, reviewersRes] = await Promise.all([
      callAdminOk(apiUrl, "admin.overview", {}, token),
      callAdminOk(apiUrl, "admin.listWeavers", {}, token),
      callAdminOk(apiUrl, "admin.listCatalogStudioAssets", {}, token),
      callAdminOk(apiUrl, "admin.listReviewers", {}, token),
    ]);
    if (overview?.envStage !== "prod") {
      failures.push(`正式库 admin.overview.envStage 应为 "prod"，实际为 ${JSON.stringify(overview?.envStage)}`);
    }

    const weavers = extractWeavers(weaversRes);
    const styles = Array.isArray(assets?.styles) ? assets.styles : [];
    const products = Array.isArray(assets?.products) ? assets.products : [];
    const yarns = Array.isArray(assets?.yarns) ? assets.yarns : [];
    const reviewers = extractReviewers(reviewersRes);
    const externalOrderIds = [
      ...(overview?.readyPackages ?? []).flatMap((p) => p.externalOrderIds ?? []),
      ...(overview?.manualHoldPackages ?? []).flatMap((p) => p.externalOrderIds ?? []),
      ...(overview?.coolingOrders ?? []).flatMap((p) => p.externalOrderIds ?? []),
      ...(overview?.inTransitPackages ?? []).map((p) => p.orderId).filter(Boolean),
    ];

    const hits = detectTestFixtureContamination({
      weaverIds: weavers.map((w) => w.userId ?? w._id).filter(Boolean),
      weaverNos: weavers.map((w) => w.weaverNo).filter(Boolean),
      skuCodes: styles.map((s) => s._id).filter(Boolean),
      productIds: products.map((p) => p._id).filter(Boolean),
      reviewerUsernames: reviewers.map((r) => r.username).filter(Boolean),
      externalOrderIds,
      yarnIds: yarns.map((y) => y._id).filter(Boolean),
    });

    if (hits.length > 0) {
      for (const h of hits) failures.push(`正式库发现测试污染 [${h.kind}] ${h.value}: ${h.reason}`);
    } else {
      notes.push("contamination=0 hits (clean)");
    }
  } catch (err) {
    failures.push(err instanceof Error ? err.message : String(err));
  }

  return { target: "prod", status: failures.length === 0 ? "PASS" : "FAIL", failures, notes };
}

async function prepareLocal() {
  const baseUrl = (process.env.WXTZ_LOCAL_API_URL || "http://127.0.0.1:3880").replace(/\/+$/, "");
  const health = await fetchHealth(`${baseUrl}/wxtz-api`);
  if (!health || health.ok !== true) {
    throw new Error(`本机开发服 ${baseUrl} 未在线，请先运行 npm run dev`);
  }
  assertNonProdTarget({ apiUrl: `${baseUrl}/wxtz-api`, health });

  const resetRes = await fetch(`${baseUrl}/__dev/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(30_000),
  });
  if (resetRes.ok) {
    const resetJson = await resetRes.json().catch(() => ({}));
    if (resetJson?.ok === true) {
      console.log(`✔ [local] POST ${baseUrl}/__dev/reset completed`);
      return checkLocal();
    }
  }
  console.log(`ℹ [local] /__dev/reset returned HTTP ${resetRes.status}, falling back to seed-e2e-experiment.mjs --target=local`);
  execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "seed-e2e-experiment.mjs"), "--target=local"], {
    cwd: REPO_ROOT,
    stdio: "inherit",
  });
  return checkLocal();
}

async function prepareStaging() {
  execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, "scripts", "seed-e2e-experiment.mjs"), "--target=staging", "--allow-cloud-seed"],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  return checkStaging();
}

function printResult(res) {
  const icon = res.status === "PASS" ? "✅" : res.status === "SKIPPED" ? "⏭️" : "❌";
  const noteStr = res.notes.length > 0 ? ` — ${res.notes.join(" | ")}` : "";
  console.log(`${icon} [${res.target}] ${res.status}${noteStr}`);
  for (const f of res.failures) console.error(`   - ${f}`);
}

function parseCli(argv) {
  const cmd = (argv[0] || "").trim().toLowerCase();
  const targetFlag = argv.find((a) => a.startsWith("--target="));
  const rawTarget = (targetFlag ? targetFlag.slice("--target=".length) : cmd === "check" ? "all" : "").trim().toLowerCase();
  const target = rawTarget === "cloud" ? "staging" : rawTarget;
  return { cmd, target };
}

export async function runTestDbTool(argv = process.argv.slice(2)) {
  const { cmd, target } = parseCli(argv);
  if (cmd !== "check" && cmd !== "prepare") {
    throw new Error("Usage: node scripts/testdb-tool.mjs <check|prepare> [--target=local|staging|prod|all]");
  }

  if (cmd === "prepare") {
    if (target === "prod" || target === "all") {
      throw new Error("HARD BLOCK: prod 正式库严禁执行 testdb prepare（仅支持 --target=local 或 --target=staging）");
    }
    if (target !== "local" && target !== "staging") {
      throw new Error(`Invalid prepare --target=${target || "(empty)"}; expected local or staging`);
    }
    const res = target === "local" ? await prepareLocal() : await prepareStaging();
    printResult(res);
    return { ok: res.status !== "FAIL", results: [res] };
  }

  const targets = target === "all" ? ["local", "staging", "prod"] : [target];
  for (const t of targets) {
    if (!["local", "staging", "prod"].includes(t)) {
      throw new Error(`Invalid check --target=${t}; expected local, staging, prod, or all`);
    }
  }
  const results = [];
  for (const t of targets) {
    const res = t === "local" ? await checkLocal() : t === "staging" ? await checkStaging() : await checkProd();
    printResult(res);
    results.push(res);
  }
  return { ok: results.every((r) => r.status !== "FAIL"), results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runTestDbTool()
    .then(({ ok }) => {
      if (!ok) process.exit(1);
    })
    .catch((err) => {
      console.error(`❌ testdb-tool error:`, err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}

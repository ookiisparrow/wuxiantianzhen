#!/usr/bin/env node
import crypto from "node:crypto";
import { isLoopbackHostname } from "@wxtz/shared";
import { assertNonProdTarget, fetchHealth, readConfiguredStagingApiUrl } from "./seed-e2e-experiment.mjs";

const flagOrEnv = (flag, ...envKeys) => {
  const fromArg = process.argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  if (fromArg) return fromArg;
  for (const k of envKeys) if (process.env[k]) return process.env[k];
  return "";
};

const apiUrl = (flagOrEnv("--url", "WXTZ_STAGING_API_URL", "WXTZ_CLOUD_API_URL") || readConfiguredStagingApiUrl()).replace(/\/+$/, "");
const passcode = flagOrEnv("--passcode", "WXTZ_ADMIN_PASSCODE");
const kdSalt = process.env.WXTZ_KD100_SALT || "";

if (!apiUrl) {
  console.error("Missing --url=<https://.../wxtz-api> or WXTZ_STAGING_API_URL / WXTZ_CLOUD_API_URL");
  process.exit(1);
}

const parsedApiUrl = new URL(apiUrl);
const gatewayOrigin = parsedApiUrl.origin;
const isLocalTarget = isLoopbackHostname(parsedApiUrl.hostname);

if (!passcode && !isLocalTarget) {
  console.error("Missing --passcode=<passcode> or WXTZ_ADMIN_PASSCODE");
  process.exit(1);
}

const checks = [];
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

async function step(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn(), ms = Number((performance.now() - t0).toFixed(1));
    checks.push({ name, ok: true, ms, detail });
    console.log(`✔ [${ms}ms] ${name}`, detail ? JSON.stringify(detail) : "");
    return detail;
  } catch (err) {
    const ms = Number((performance.now() - t0).toFixed(1)), message = err instanceof Error ? err.message : String(err);
    checks.push({ name, ok: false, ms, error: message });
    console.error(`✖ [${ms}ms] ${name}: ${message}`);
    throw err;
  }
}

async function readJson(res, label) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { throw new Error(`${label} HTTP ${res.status} non-JSON response: ${text.slice(0, 200)}`); }
}

async function callApi(action, payload = {}, token) {
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ action, ...(token ? { adminToken: token } : {}), payload }),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, json: await readJson(res, action) };
}

async function callOk(action, payload, token) {
  const { json } = await callApi(action, payload, token);
  assert(json.ok === true, `${action} failed: ${JSON.stringify(json)}`);
  return json.data;
}

async function postKdWebhook(paramRaw, sign, label) {
  const res = await fetch(`${gatewayOrigin}/webhook/kuaidi100`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ param: paramRaw, sign }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: await readJson(res, label) };
}

try {
  let health = null;
  await step("GET /health (with non-prod stage guard)", async () => {
    health = await fetchHealth(apiUrl);
    assert(health && health.ok === true && health.service === "wxtz-api", `Unexpected health response from ${apiUrl}: ${JSON.stringify(health)}`);
    assertNonProdTarget({ apiUrl, health });
    return {
      service: health.service,
      envStage: health.envStage ?? "legacy-unlabeled",
      ...(health.envId ? { envId: health.envId } : {}),
      ...(health.collections !== undefined ? { collections: health.collections } : {}),
    };
  });

  await step("POST /wxtz-api admin.overview without JWT fails closed", async () => {
    const { status, json } = await callApi("admin.overview");
    assert(status === 200 && json.ok === false && json.code === "FORBIDDEN", `Expected FORBIDDEN, got ${JSON.stringify(json)}`);
    return { code: json.code };
  });

  let token = "";
  if (passcode) {
    await step("POST /wxtz-api admin.login wrong passcode rejected", async () => {
      const { json } = await callApi("admin.login", { passcode: "definitely-wrong-passcode" });
      assert(json.ok === false && json.code === "FORBIDDEN", `Expected FORBIDDEN, got ${JSON.stringify(json)}`);
      return { code: json.code };
    });
    await step("POST /wxtz-api admin.login issues 12h JWT", async () => {
      const data = await callOk("admin.login", { passcode, operatorId: "usr_admin_smoke", persistDevice: false });
      assert(typeof data?.token === "string", `Login missing token: ${JSON.stringify(data)}`);
      token = data.token;
      return { sub: data.sub, expiresAt: data.expiresAt, jwtSegments: token.split(".").length };
    });
  } else {
    await step("GET /__dev/bootstrap acquires local dev admin token", async () => {
      const res = await fetch(`${gatewayOrigin}/__dev/bootstrap`, { signal: AbortSignal.timeout(15_000) });
      const boot = await readJson(res, "/__dev/bootstrap");
      assert(boot?.ok === true && typeof boot?.adminToken === "string", `Local bootstrap missing adminToken: ${JSON.stringify(boot)}`);
      token = boot.adminToken;
      return { mode: boot.mode, envStage: boot.envStage ?? "local" };
    });
  }

  await step("POST /wxtz-api admin.overview reads live DB & verifies non-prod envStage", async () => {
    const d = await callOk("admin.overview", {}, token);
    assertNonProdTarget({ apiUrl, health, overview: d });
    return {
      envStage: d.envStage ?? "legacy-unlabeled",
      readyToShipCount: d.readyToShipCount,
      openTicketsCount: d.openTicketsCount,
      currentMonthSalesFen: d.currentMonthSalesFen,
    };
  });

  const smokeSku = "TZ-SMOKE-01";
  await step("Real DB write/read: config + yarn + pattern + style + product", async () => {
    const envLabel = isLocalTarget ? "local" : "staging";
    await callOk("admin.setConfig", { key: "smoke_probe", value: { checkedAt: Date.now(), env: envLabel } }, token);
    const gotCfg = await callOk("admin.getConfig", { key: "smoke_probe" }, token);
    assert(gotCfg?.value?.env === envLabel, `getConfig mismatch: ${JSON.stringify(gotCfg)}`);
    await callOk("admin.upsertYarn", { _id: "YRN-SMK-WHT", itemType: "yarn", name: "奶白色四股棉", brand: "云端实测棉线", supplierId: "SUP_JZH_MAIN", supplierSkuCode: "SUP-WHT-01", unitWeightG: 50, unitCostFen: 450, isBase12: true, isMaterialPack: false, status: "active" }, token);
    await callOk("admin.upsertPattern", { _id: "pat_smoke_01", skuCode: smokeSku, parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1: 环形起针 6X", stitchCount: 6 }] }] }, token);
    const st = await callOk("admin.upsertStyle", { _id: smokeSku, skuCode: smokeSku, name: "云端实测挂件", riskClass: "core", patternId: "pat_smoke_01", standardMin: 60, craftFeeFen: 2600, yarnPoolAccrualFen: 600, yarnBom: [{ yarnCode: "YRN-SMK-WHT", netWeightG: 18 }], status: "active" }, token);
    await callOk("admin.upsertProduct", { _id: "prod_smoke_01", skuCode: smokeSku, title: "云端实测挂件", saleType: "made_to_order", priceFen: 4900, isOnSale: true }, token);
    return { skuCode: smokeSku, materialCostFen: st?.materialCostFen };
  });

  const smokeExtOrderId = `DY_SMOKE_${Date.now()}`;
  await step("Douyin CSV preview + commit (transaction & idempotency)", async () => {
    const row = { externalOrderId: smokeExtOrderId, skuCode: smokeSku, qty: 1, paidFen: 4900, province: "浙江省", city: "杭州市", maskedName: "测*", maskedPhone: "138****0001" };
    assert((await callOk("admin.previewDouyinCsv", { orderRows: [row] }, token)).valid === false, "Expected refund guard to block");
    assert((await callOk("admin.previewDouyinCsv", { orderRows: [row], confirmZeroRefundsToday: true }, token)).valid === true, "Preview failed");
    const c1 = await callOk("admin.commitDouyinCsv", { orderRows: [row], confirmZeroRefundsToday: true, dispatchableAtMs: Date.now() - 1000 }, token);
    assert(c1.createdPackages === 1, `Commit1 failed: ${JSON.stringify(c1)}`);
    const c2 = await callOk("admin.commitDouyinCsv", { orderRows: [row], confirmZeroRefundsToday: true, dispatchableAtMs: Date.now() - 1000 }, token);
    assert(c2.createdPackages === 0, `Duplicate commit was not deduplicated: ${JSON.stringify(c2)}`);
    return { externalOrderId: smokeExtOrderId, firstCreated: c1.createdPackages, repeatCreated: c2.createdPackages };
  });

  await step("Cron endpoints (dispatchTick, watchdog, settleReconcile, dailyAlerts, weeklyGov)", async () => {
    const d = await callOk("cron.dispatchTick", {}, token);
    await callOk("cron.fiveMinuteWatchdog", {}, token);
    const s = await callOk("cron.dailySettleAndReconcile", {}, token);
    assert(Array.isArray(s?.mismatches) && s.mismatches.length === 0, `settleReconcile mismatches: ${JSON.stringify(s)}`);
    await callOk("cron.dailyDueAndStockAlert", {}, token);
    await callOk("cron.weeklyGovernance", {}, token);
    return { promotedConfirming: d.promotedConfirming, dispatchedCount: d.dispatchedCount, reconciledWeavers: s.reconciledWeavers, mismatches: s.mismatches.length };
  });

  await step("POST /webhook/kuaidi100 forged signature rejected (returnCode=403)", async () => {
    const { status, body } = await postKdWebhook(JSON.stringify({ taskId: "kd_forged", state: "signed" }), "00000000000000000000000000000000", "POST /webhook/kuaidi100 (forged)");
    assert(body.result === false && (status === 403 || String(body.returnCode) === "403"), `Expected 403 reject, got HTTP ${status} ${JSON.stringify(body)}`);
    return { status, returnCode: body.returnCode, saltConfigured: Boolean(kdSalt) };
  });

  if (kdSalt) {
    await step("POST /webhook/kuaidi100 valid MD5 signature passes gateway verification", async () => {
      const paramRaw = JSON.stringify({ taskId: "kd_smoke_nonexistent", state: "in_progress" });
      const sign = crypto.createHash("md5").update(`${paramRaw}${kdSalt}`, "utf8").digest("hex").toUpperCase();
      const { status, body } = await postKdWebhook(paramRaw, sign, "POST /webhook/kuaidi100 (valid)");
      assert(status !== 403 && String(body.returnCode) !== "403", `Valid MD5 signature unexpectedly rejected with 403: ${JSON.stringify(body)}`);
      return { status, returnCode: body.returnCode, result: body.result, message: body.message };
    });
  }
  console.log(`\n✅ ALL ${checks.length} SMOKE CHECKS PASSED on ${apiUrl}`);
} catch (err) {
  console.error(`\n❌ SMOKE FAILED:`, err instanceof Error ? err.message : String(err));
  process.exit(1);
}

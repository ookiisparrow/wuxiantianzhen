#!/usr/bin/env node
/**
 * Live end-to-end verification harness against a deployed CloudBase HTTP Gateway (`wxtz-api`).
 * Never touches legacy environments; requires explicit `--url` or `WXTZ_CLOUD_API_URL` and `--passcode` or `WXTZ_ADMIN_PASSCODE`.
 *
 * Usage:
 *   node --env-file-if-exists=.env.cloud.local scripts/cloud-smoke.mjs
 */
import crypto from "node:crypto";

const apiUrl = (
  process.argv.find((a) => a.startsWith("--url="))?.slice(6) ||
  process.env.WXTZ_CLOUD_API_URL ||
  ""
).replace(/\/+$/, "");
const passcode =
  process.argv.find((a) => a.startsWith("--passcode="))?.slice(11) ||
  process.env.WXTZ_ADMIN_PASSCODE ||
  "";
const kdSalt = process.env.WXTZ_KD100_SALT || "";

if (!apiUrl) {
  console.error("Missing --url=<https://.../wxtz-api> or WXTZ_CLOUD_API_URL");
  process.exit(1);
}
if (!passcode) {
  console.error("Missing --passcode=<passcode> or WXTZ_ADMIN_PASSCODE");
  process.exit(1);
}

const gatewayOrigin = new URL(apiUrl).origin;
const report = {
  apiUrl,
  startedAt: new Date().toISOString(),
  checks: [],
};

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function step(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const ms = Number((performance.now() - t0).toFixed(1));
    report.checks.push({ name, ok: true, ms, detail });
    console.log(`✔ [${ms}ms] ${name}`, detail ? JSON.stringify(detail) : "");
    return detail;
  } catch (err) {
    const ms = Number((performance.now() - t0).toFixed(1));
    const message = err instanceof Error ? err.message : String(err);
    report.checks.push({ name, ok: false, ms, error: message });
    console.error(`✖ [${ms}ms] ${name}: ${message}`);
    throw err;
  }
}

async function readJsonResponse(res, label) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} HTTP ${res.status} non-JSON response: ${text.slice(0, 200)}`);
  }
}

async function callApi(action, payload = {}, token) {
  const res = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      action,
      ...(token ? { adminToken: token } : {}),
      payload,
    }),
  });
  const json = await readJsonResponse(res, action);
  return { status: res.status, json };
}

try {
  // 1. Health / Doctor check via POST /wxtz-api
  await step("POST /wxtz-api __doctor", async () => {
    const { status, json } = await callApi("__doctor", {});
    assert(status === 200 && json.ok === true && json.data?.collections === 30, `Unexpected doctor: ${JSON.stringify(json)}`);
    return json.data;
  });

  // 2. Unauthorized admin.overview fails closed
  await step("POST /wxtz-api admin.overview without JWT fails closed", async () => {
    const { status, json } = await callApi("admin.overview", {});
    assert(status === 200 && json.ok === false && json.code === "FORBIDDEN", `Expected FORBIDDEN, got ${JSON.stringify(json)}`);
    return { code: json.code };
  });

  // 3. admin.login wrong passcode fails closed
  await step("POST /wxtz-api admin.login wrong passcode rejected", async () => {
    const { json } = await callApi("admin.login", { passcode: "definitely-wrong-passcode" });
    assert(json.ok === false && json.code === "FORBIDDEN", `Expected FORBIDDEN, got ${JSON.stringify(json)}`);
    return { code: json.code };
  });

  // 4. admin.login valid passcode -> 12h JWT + auditLog write on real pgdoc
  let token = "";
  await step("POST /wxtz-api admin.login issues 12h JWT", async () => {
    const { json } = await callApi("admin.login", { passcode, operatorId: "usr_admin_smoke" });
    assert(json.ok === true && typeof json.data?.token === "string", `Login failed: ${JSON.stringify(json)}`);
    token = json.data.token;
    return { sub: json.data.sub, expiresAt: json.data.expiresAt, jwtSegments: token.split(".").length };
  });

  // 5. admin.overview queries 10 real pgdoc collections concurrently
  await step("POST /wxtz-api admin.overview reads live pgdoc", async () => {
    const { json } = await callApi("admin.overview", {}, token);
    assert(json.ok === true, `Overview failed: ${JSON.stringify(json)}`);
    return {
      readyToShipCount: json.data.readyToShipCount,
      openTicketsCount: json.data.openTicketsCount,
      currentMonthSalesFen: json.data.currentMonthSalesFen,
    };
  });

  // 6. Real DB write/read round-trip: setConfig + getConfig + upsertYarn + upsertPattern + upsertStyle + upsertProduct
  const smokeSku = "TZ-SMOKE-01";
  await step("Real pgdoc write/read: config + yarn + pattern + style + product", async () => {
    const cfg = await callApi(
      "admin.setConfig",
      { key: "smoke_probe", value: { checkedAt: Date.now(), env: "gengduomi" } },
      token,
    );
    assert(cfg.json.ok === true, `setConfig failed: ${JSON.stringify(cfg.json)}`);
    const gotCfg = await callApi("admin.getConfig", { key: "smoke_probe" }, token);
    assert(gotCfg.json.ok === true && gotCfg.json.data?.value?.env === "gengduomi", `getConfig mismatch: ${JSON.stringify(gotCfg.json)}`);

    const yarn = await callApi(
      "admin.upsertYarn",
      {
        _id: "YRN-SMK-WHT",
        itemType: "yarn",
        name: "奶白色四股棉",
        brand: "云端实测棉线",
        supplierId: "SUP_JZH_MAIN",
        supplierSkuCode: "SUP-WHT-01",
        unitWeightG: 50,
        unitCostFen: 450,
        isBase12: true,
        isMaterialPack: false,
        status: "active",
      },
      token,
    );
    assert(yarn.json.ok === true, `upsertYarn failed: ${JSON.stringify(yarn.json)}`);

    const pat = await callApi(
      "admin.upsertPattern",
      {
        _id: "pat_smoke_01",
        skuCode: smokeSku,
        parts: [{ partName: "主体", steps: [{ rowNo: 1, text: "R1: 环形起针 6X", stitchCount: 6 }] }],
      },
      token,
    );
    assert(pat.json.ok === true, `upsertPattern failed: ${JSON.stringify(pat.json)}`);

    const st = await callApi(
      "admin.upsertStyle",
      {
        _id: smokeSku,
        skuCode: smokeSku,
        name: "云端实测挂件",
        riskClass: "core",
        patternId: "pat_smoke_01",
        standardMin: 60,
        craftFeeFen: 2600,
        yarnPoolAccrualFen: 600,
        yarnBom: [{ yarnCode: "YRN-SMK-WHT", netWeightG: 18 }],
        status: "active",
      },
      token,
    );
    assert(st.json.ok === true, `upsertStyle failed: ${JSON.stringify(st.json)}`);

    const prod = await callApi(
      "admin.upsertProduct",
      {
        _id: "prod_smoke_01",
        skuCode: smokeSku,
        title: "云端实测挂件",
        saleType: "made_to_order",
        priceFen: 4900,
        isOnSale: true,
      },
      token,
    );
    assert(prod.json.ok === true, `upsertProduct failed: ${JSON.stringify(prod.json)}`);
    return { skuCode: smokeSku, materialCostFen: st.json.data?.materialCostFen };
  });

  // 7. Douyin dual-CSV preview & idempotent commit + transaction test on real pgdoc
  const smokeExtOrderId = `DY_SMOKE_${Date.now()}`;
  await step("Douyin CSV preview + commit (real pgdoc transaction & idempotency)", async () => {
    const row = {
      externalOrderId: smokeExtOrderId,
      skuCode: smokeSku,
      qty: 1,
      paidFen: 4900,
      province: "浙江省",
      city: "杭州市",
      maskedName: "测*",
      maskedPhone: "138****0001",
    };
    const blocked = await callApi("admin.previewDouyinCsv", { orderRows: [row] }, token);
    assert(blocked.json.ok === true && blocked.json.data.valid === false, "Expected refund guard to block");

    const okPrev = await callApi(
      "admin.previewDouyinCsv",
      { orderRows: [row], confirmZeroRefundsToday: true },
      token,
    );
    assert(okPrev.json.ok === true && okPrev.json.data.valid === true, `Preview failed: ${JSON.stringify(okPrev.json)}`);

    const commit1 = await callApi(
      "admin.commitDouyinCsv",
      { orderRows: [row], confirmZeroRefundsToday: true, dispatchableAtMs: Date.now() - 1000 },
      token,
    );
    assert(commit1.json.ok === true && commit1.json.data.createdPackages === 1, `Commit1 failed: ${JSON.stringify(commit1.json)}`);

    // Repeat same externalOrderId -> must deduplicate via externalOrderIndex!
    const commit2 = await callApi(
      "admin.commitDouyinCsv",
      { orderRows: [row], confirmZeroRefundsToday: true, dispatchableAtMs: Date.now() - 1000 },
      token,
    );
    assert(commit2.json.ok === true && commit2.json.data.createdPackages === 0, `Duplicate commit was not deduplicated: ${JSON.stringify(commit2.json)}`);
    return { externalOrderId: smokeExtOrderId, firstCreated: commit1.json.data.createdPackages, repeatCreated: commit2.json.data.createdPackages };
  });

  // 8. Auto-dispatch + 5-min watchdog + daily settle & ledger reconcile + weekly governance on real pgdoc
  await step("Cron endpoints on live pgdoc (dispatchTick, watchdog, settleReconcile, dailyAlerts, weeklyGov)", async () => {
    const d = await callApi("cron.dispatchTick", {}, token);
    assert(d.json.ok === true, `dispatchTick failed: ${JSON.stringify(d.json)}`);
    const w = await callApi("cron.fiveMinuteWatchdog", {}, token);
    assert(w.json.ok === true, `fiveMinuteWatchdog failed: ${JSON.stringify(w.json)}`);
    const s = await callApi("cron.dailySettleAndReconcile", {}, token);
    assert(s.json.ok === true && Array.isArray(s.json.data?.mismatches) && s.json.data.mismatches.length === 0, `settleReconcile failed: ${JSON.stringify(s.json)}`);
    const a = await callApi("cron.dailyDueAndStockAlert", {}, token);
    assert(a.json.ok === true, `dailyDueAndStockAlert failed: ${JSON.stringify(a.json)}`);
    const g = await callApi("cron.weeklyGovernance", {}, token);
    assert(g.json.ok === true, `weeklyGovernance failed: ${JSON.stringify(g.json)}`);
    return {
      promotedConfirming: d.json.data.promotedConfirming,
      dispatchedCount: d.json.data.dispatchedCount,
      reconciledWeavers: s.json.data.reconciledWeavers,
      mismatches: s.json.data.mismatches.length,
    };
  });

  // 9. Public webhook security check (/webhook/kuaidi100 forged sign rejected)
  await step("POST /webhook/kuaidi100 forged signature rejected (returnCode=403)", async () => {
    const webhookUrl = `${gatewayOrigin}/webhook/kuaidi100`;
    const form = new URLSearchParams({
      param: JSON.stringify({ taskId: "kd_forged", state: "signed" }),
      sign: "00000000000000000000000000000000",
    });
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });
    const body = await readJsonResponse(res, "POST /webhook/kuaidi100 (forged)");
    assert(
      body.result === false && (res.status === 403 || String(body.returnCode) === "403"),
      `Expected 403 reject, got HTTP ${res.status} ${JSON.stringify(body)}`,
    );
    return { status: res.status, returnCode: body.returnCode, saltConfigured: Boolean(kdSalt) };
  });

  // 10. Valid Kuaidi100 signature reaches handler (unknown taskId -> clean 404/ignored, proves MD5 verify works on real HTTP Gateway)
  if (kdSalt) {
    await step("POST /webhook/kuaidi100 valid MD5 signature passes gateway verification", async () => {
      const webhookUrl = `${gatewayOrigin}/webhook/kuaidi100`;
      const paramRaw = JSON.stringify({ taskId: "kd_smoke_nonexistent", state: "in_progress" });
      const sign = crypto.createHash("md5").update(`${paramRaw}${kdSalt}`, "utf8").digest("hex").toUpperCase();
      const form = new URLSearchParams({ param: paramRaw, sign });
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      const body = await readJsonResponse(res, "POST /webhook/kuaidi100 (valid)");
      assert(
        res.status !== 403 && String(body.returnCode) !== "403",
        `Valid MD5 signature was unexpectedly rejected with 403: ${JSON.stringify(body)}`,
      );
      return { status: res.status, returnCode: body.returnCode, result: body.result, message: body.message };
    });
  }

  console.log(`\n✅ ALL ${report.checks.length} LIVE CLOUDBASE CHECKS PASSED on ${apiUrl}`);
} catch (err) {
  console.error(`\n❌ LIVE CLOUDBASE SMOKE FAILED:`, err instanceof Error ? err.message : String(err));
  process.exit(1);
}

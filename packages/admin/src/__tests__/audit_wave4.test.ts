import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinRefundRows,
  mapDouyinShippingBillRows,
  parseCsvText,
} from "../douyinCsvParse.js";
import { calculateBomMaterialCost, asFen, COLLECTIONS } from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, reconcileDouyinShippingBills, shipmentId } from "@wxtz/cloud";
import {
  isAllowedDevOrigin,
  isJsonContentType,
  isPrivilegedDevAction,
  resolveDevSecrets,
} from "../../../../scripts/dev-server.ts";

// Load untyped browser/CLI JS modules dynamically so strict tsc --noEmit passes without adding unowned .d.ts files
const csvMod = await import(new URL("../douyinCsvParse.js", import.meta.url).href);
const coreMod = await import(new URL("../f3b3Core.js", import.meta.url).href);
const viewsMod = await import(new URL("../f3b3Views.js", import.meta.url).href);
const consoleMod = await import(new URL("../console.js", import.meta.url).href);
const daemonMod = await import(new URL("../../../../scripts/manage-daemons.mjs", import.meta.url).href);

const { isBadOrderId } = csvMod;
const {
  STATE,
  buildInboxTasksFromOverview,
  buildWorkstationWsUrl,
  calcProductEconomics,
  callAdmin,
  callWorkstation,
  isAuthFailureResponse,
  resetSensitiveAdminState,
} = coreMod;
const { renderAll, renderPhonePreviewHtml, readyStats } = viewsMod;
const {
  buildCourierClaimPayload,
  buildProductXlsxSpec,
  commitCsvStep12,
  handleDispatchWave,
  handleDownloadProductXlsx,
  performAdminLogout,
} = consoleMod;
const { evaluateDaemonPortStatus, parseLsofPids } = daemonMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";

function installMinimalDom() {
  const elements = new Map<string, any>();
  const makeEl = (id: string) => {
    const el: any = {
      id,
      innerHTML: "",
      textContent: "",
      value: "",
      disabled: false,
      className: "",
      open: false,
      classList: {
        _set: new Set<string>(),
        add(c: string) { this._set.add(c); },
        remove(c: string) { this._set.delete(c); },
        toggle(c: string, force?: boolean) {
          if (force === undefined) {
            if (this._set.has(c)) this._set.delete(c);
            else this._set.add(c);
          } else if (force) this._set.add(c);
          else this._set.delete(c);
        },
        contains(c: string) { return this._set.has(c); },
      },
      contains: () => false,
      focus: () => {},
      close() { this.open = false; },
      showModal() { this.open = true; },
      remove() { elements.delete(id); },
      querySelector: () => null,
    };
    elements.set(id, el);
    return el;
  };
  const appRoot = makeEl("appRoot");
  const prevDoc = (globalThis as any).document;
  const prevUrl = (globalThis as any).URL;
  (globalThis as any).document = {
    body: makeEl("body"),
    activeElement: null,
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => ({ tagName: tag.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  const origCreateObjUrl = URL.createObjectURL;
  const origRevokeObjUrl = URL.revokeObjectURL;
  URL.createObjectURL = () => "blob:mock-xlsx";
  URL.revokeObjectURL = () => {};
  return {
    appRoot,
    makeEl,
    restore() {
      (globalThis as any).document = prevDoc;
      URL.createObjectURL = origCreateObjUrl;
      URL.revokeObjectURL = origRevokeObjUrl;
      void prevUrl;
    },
  };
}

// ============================================================================
// S-01 & C-01: CSV column priority resolution & Excel order ID corruption guard
// ============================================================================
test("[S-01 & C-01] resolveColumns respects alias priority for sub-order & item paidFen, extracts parentExternalOrderId, and rejects corrupted Excel IDs", () => {
  // Multi-SKU CSV where 主订单编号 precedes 子订单编号 and 订单应付金额 precedes 商品实付金额
  const multiSkuCsv =
    "主订单编号,子订单编号,商家编码,商品数量,订单应付金额,商品实付金额,省,市,收件人,收件人手机号\r\n" +
    "6941000000000000900,6941000000000000901,TZ-SASA-01,1,116.00,58.00,浙江省,杭州市,林*,138****0001\r\n" +
    "6941000000000000900,6941000000000000902,TZ-PAPA-01,1,116.00,58.00,浙江省,杭州市,林*,138****0001\r\n";

  const parsed = mapDouyinOrderRows(parseCsvText(multiSkuCsv));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.rows.length, 2);
  const row0 = parsed.rows[0] as unknown as Record<string, unknown>;
  const row1 = parsed.rows[1] as unknown as Record<string, unknown>;
  assert.equal(row0.externalOrderId, "6941000000000000901");
  assert.equal(row0.parentExternalOrderId, "6941000000000000900");
  assert.equal(row0.paidFen, 5800, "Must use 商品实付金额 (58.00) instead of parent 订单应付金额 (116.00)");
  assert.equal(row1.externalOrderId, "6941000000000000902");
  assert.equal(row1.parentExternalOrderId, "6941000000000000900");
  assert.equal(row1.paidFen, 5800);

  // Parcel center CSV where 订单编号 precedes 子订单编号
  const parcelCsv =
    "运单号,订单编号,子订单编号,物流商,揽件时间\r\n" +
    "JT9900112233,6941000000000000900,6941000000000000901,极兔速递,2026-11-18 10:00:00\r\n";
  const parcelMapped = mapDouyinParcelCenterRows(parseCsvText(parcelCsv));
  assert.deepEqual(parcelMapped.errors, []);
  assert.equal(parcelMapped.rows[0]!.externalOrderId, "6941000000000000901");

  // C-01: scientific notation without '+' AND 15-digit Excel zero-tail 19-digit IDs
  assert.equal(isBadOrderId("6.91235e18"), true);
  assert.equal(isBadOrderId("6.91235E18"), true);
  assert.equal(isBadOrderId("6.91235E+18"), true);
  assert.equal(isBadOrderId("6912345678901230000"), true);
  assert.equal(isBadOrderId("6912345678901200000"), true);
  assert.equal(isBadOrderId("6941000000000000101"), false);

  const badSciNoPlus = mapDouyinOrderRows(
    parseCsvText(
      "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n" +
        "6.91235e18,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\n",
    ),
  );
  assert.equal(badSciNoPlus.rows.length, 0);
  assert.equal(badSciNoPlus.errors.length, 1);

  const badZeroTail = mapDouyinOrderRows(
    parseCsvText(
      "子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n" +
        "6912345678901230000,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\n",
    ),
  );
  assert.equal(badZeroTail.rows.length, 0);
  assert.equal(badZeroTail.errors.length, 1);
});

// ============================================================================
// S-05: Offline refund CSV stage + closedRefundExternalIds + standalone import
// ============================================================================
test("[S-05] mapDouyinRefundRows classifies stage & closedRefundExternalIds, and commitCsvStep12 allows standalone refund-only CSV import", async () => {
  const refundCsv =
    "子订单编号,售后状态,售后原因\r\n" +
    "6942000000000000001,取消订单退款成功,拍错\r\n" +
    "6942000000000000002,待买家退货（6天23小时后超时自动关闭）,尺寸不合\r\n" +
    "6942000000000000003,商家已拒绝，待买家修改,已制作\r\n" +
    "6942000000000000004,待商家处理,不想要\r\n" +
    "6942000000000000005,待平台介入,纠纷\r\n" +
    "6942000000000000006,待商家收货,已寄回\r\n" +
    "6942000000000000007,买家已撤销,撤回\r\n" +
    "6942000000000000008,售后关闭,旧申请关闭\r\n" +
    "6942000000000000008,待商家处理,二次申请\r\n";

  const parsed = mapDouyinRefundRows(parseCsvText(refundCsv)) as ReturnType<typeof mapDouyinRefundRows> & {
    closedRefundExternalIds: string[];
  };
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.skippedClosedCount, 2);
  // 0008 has BOTH closed and active rows -> MUST be excluded from closedRefundExternalIds!
  assert.deepEqual(parsed.closedRefundExternalIds, ["6942000000000000007"]);
  const byId = new Map(parsed.rows.map((r: any) => [r.externalOrderId, r]));
  assert.equal(byId.get("6942000000000000001").refundStatus, "refunded");
  assert.equal(byId.get("6942000000000000001").stage, "confirmed");
  assert.equal(byId.get("6942000000000000002").refundStatus, "refunding");
  assert.equal(byId.get("6942000000000000002").stage, "confirmed");
  assert.equal(byId.get("6942000000000000003").refundStatus, "refunding");
  assert.equal(byId.get("6942000000000000003").stage, "pending_review");
  assert.equal(byId.get("6942000000000000004").refundStatus, "refunding");
  assert.equal(byId.get("6942000000000000004").stage, "pending_review");
  assert.equal(byId.get("6942000000000000005").refundStatus, "refunding");
  assert.equal(byId.get("6942000000000000005").stage, "confirmed");
  assert.equal(byId.get("6942000000000000006").refundStatus, "refunding");
  assert.equal(byId.get("6942000000000000006").stage, "confirmed");

  // Standalone refund-only CSV import (orderRows.length === 0) passes closedRefundExternalIds to admin.commitDouyinCsv
  const calls: Array<{ action: string; payload: any }> = [];
  const prevFetch = globalThis.fetch;
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.csvOrderRows = [];
    STATE.csvRefundRows = parsed.rows;
    STATE.csvClosedRefundExternalIds = parsed.closedRefundExternalIds;
    STATE.csvZeroRefund = false;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ action: body.action, payload: body.payload });
      const data =
        body.action === "admin.previewDouyinCsv"
          ? { valid: true, newOrderCount: 0 }
          : body.action === "admin.commitDouyinCsv"
            ? { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1, autoUnfrozenCount: 1 }
            : {};
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data }) } as Response;
    }) as typeof fetch;

    await commitCsvStep12();
    const commitCall = calls.find((c) => c.action === "admin.commitDouyinCsv");
    assert.ok(commitCall, "Standalone refund CSV must invoke admin.commitDouyinCsv");
    assert.deepEqual(commitCall.payload.orderRows, []);
    assert.deepEqual(commitCall.payload.closedRefundExternalIds, ["6942000000000000007"]);
    assert.equal(commitCall.payload.refundRows.length, 7);
  } finally {
    globalThis.fetch = prevFetch;
    resetSensitiveAdminState();
  }
});

// ============================================================================
// S-09: "先发临期" button filters urgent-only weavers
// ============================================================================
test("[S-09] handleDispatchWave('dispatch_urgent') filters urgent-only weaverIds and skips workstation call when none are urgent", async () => {
  const wsCalls: Array<{ url: string; body: any }> = [];
  const prevFetch = globalThis.fetch;
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.wsOnline = true;
    STATE.mode = "full";
    STATE.overview = {
      doudianDispatchGroups: [
        { weaverId: "usr_w_urgent", weaverNo: "ZJ10001", unscheduledPackageCount: 2, riskLevel: "deadline_urgent", preferJdUrgentRelay: true },
        { weaverId: "usr_w_normal", weaverNo: "ZJ10002", unscheduledPackageCount: 3, riskLevel: "normal", preferJdUrgentRelay: false },
      ],
    };
    const stats = readyStats();
    assert.deepEqual(stats.urgentWeaverIds, ["usr_w_urgent"]);
    assert.equal(stats.urgentPkgs, 2);

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.includes("/api/workstation/")) {
        wsCalls.push({ url: u, body });
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: { dispatchedWeavers: 1, capturedWaybills: 2, blockedExceptions: 0 } }) } as Response;
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: STATE.overview }) } as Response;
    }) as typeof fetch;

    await handleDispatchWave("dispatch_urgent");
    assert.equal(wsCalls.length, 1);
    assert.deepEqual(wsCalls[0]!.body, {
      urgentOnly: true,
      weaverIds: ["usr_w_urgent"],
      mode: "full_auto",
    });

    // When 0 urgent weavers exist, must NOT call /api/workstation/dispatch
    wsCalls.length = 0;
    STATE.overview = {
      doudianDispatchGroups: [
        { weaverId: "usr_w_normal", weaverNo: "ZJ10002", unscheduledPackageCount: 3, riskLevel: "normal", preferJdUrgentRelay: false },
      ],
    };
    await handleDispatchWave("dispatch_urgent");
    assert.equal(wsCalls.length, 0, "Must not call /api/workstation/dispatch when 0 urgent weavers exist");
  } finally {
    globalThis.fetch = prevFetch;
    resetSensitiveAdminState();
  }
});

// ============================================================================
// A-01 & F-02: X-Workstation-Token + product .xlsx live safe stock, -CUST, deficit gate
// ============================================================================
test("[A-01 & F-02] Workstation calls & WS carry X-Workstation-Token; product .xlsx uses live tax-brake safe stock, includes -CUST, and blocks on yarn deficit", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installMinimalDom();
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.workstationToken = "ws_secret_tok_987";
    assert.equal(buildWorkstationWsUrl(), "ws://127.0.0.1:3881?token=ws_secret_tok_987");

    let seenWsHeader = "";
    let seenXlsxSpec: any = null;
    let seenXlsxHeader = "";
    let mockSafeQty = 14;

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const u = String(url);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (u.endsWith("/api/workstation/status")) {
        seenWsHeader = headers["X-Workstation-Token"] || "";
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: {} }) } as Response;
      }
      if (u.endsWith("/api/workstation/xlsx/product")) {
        seenXlsxHeader = headers["X-Workstation-Token"] || "";
        seenXlsxSpec = JSON.parse(String(init?.body ?? "{}")).spec;
        return { ok: true, status: 200, blob: async () => new Blob(["PK\x03\x04"]) } as unknown as Response;
      }
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.action === "admin.liveSafeStockPlan") {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            ok: true,
            data: { "TZ-MOMO-01": { readyStock: 2, craftCapacity: mockSafeQty - 2, totalSafeQty: mockSafeQty } },
          }),
        } as Response;
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: {} }) } as Response;
    }) as typeof fetch;

    await callWorkstation("/api/workstation/status");
    assert.equal(seenWsHeader, "ws_secret_tok_987");

    STATE.studioAssets.yarns = [
      { _id: "YARN-WHITE-01", name: "奶白棉", unitWeightG: 50, unitCostFen: 400, status: "active" },
    ];
    STATE.prod = {
      ...STATE.prod,
      skuCode: "TZ-MOMO-01",
      title: "原创手工钩织毛线小挂件包包挂饰",
      priceYuan: 58,
      yarnPoolYuan: 5.0,
      accessoryYuan: 1.8,
      wasteRateBp: 1000,
      enableCustom: true,
      customExtraYuan: 10,
      selectedYarns: { "YARN-WHITE-01": 20 },
    };

    await handleDownloadProductXlsx();
    assert.equal(seenXlsxHeader, "ws_secret_tok_987");
    assert.equal(seenXlsxSpec.skus.length, 2, "Must include base SKU and -CUST SKU when enableCustom is true");
    assert.equal(seenXlsxSpec.skus[0].skuCode, "TZ-MOMO-01");
    assert.equal(seenXlsxSpec.skus[0].initialSafeStock, 14, "Must use live tax-braked safe stock, NOT hardcoded 5");
    assert.equal(seenXlsxSpec.skus[1].skuCode, "TZ-MOMO-01-CUST");
    assert.equal(seenXlsxSpec.skus[1].priceFen, 6800);
    assert.equal(seenXlsxSpec.skus[1].initialSafeStock, 14);

    // Tax hard-braked -> initialSafeStock becomes 0
    mockSafeQty = 0;
    const brakedSpec = buildProductXlsxSpec(
      { skuCode: "TZ-MOMO-01", title: "测试", priceFen: 5800, enableCustomEmbroiderySku: false, shipMode: { kind: "presale", days: 5 }, publishAction: "save_draft" },
      { "TZ-MOMO-01": { totalSafeQty: 0, taxBrake: { level: "hard_stop" } } },
    );
    assert.equal(brakedSpec.skus[0]!.initialSafeStock, 0);

    // Yarn pool deficit blocks .xlsx export AND disables button in UI
    STATE.prod.yarnPoolYuan = 1.0;
    await assert.rejects(() => handleDownloadProductXlsx(), /防亏空硬拦截/);
    STATE.tab = "product";
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="btnProdDownloadXlsx"[^>]*disabled/);
  } finally {
    globalThis.fetch = prevFetch;
    STATE.workstationToken = "";
    dom.restore();
    resetSensitiveAdminState();
  }
});

// ============================================================================
// A-03: Hardened scripts/dev-server.ts (ephemeral secrets, CSRF, CORS, loopback, ws token)
// ============================================================================
test("[A-03] dev-server uses ephemeral random secrets, enforces JSON Content-Type + Origin allowlist + privileged action checks + loopback-only workstation-token", async () => {
  const s1 = resolveDevSecrets({});
  const s2 = resolveDevSecrets({});
  assert.equal(s1.jwtSecret.length, 64);
  assert.equal(s1.internalKey.length, 64);
  assert.notEqual(s1.jwtSecret, s2.jwtSecret);
  assert.notEqual(s1.internalKey, s2.internalKey);
  assert.equal(isPrivilegedDevAction("admin.overview"), true);
  assert.equal(isPrivilegedDevAction("cron.dispatchTick"), true);
  assert.equal(isPrivilegedDevAction("webhook.wxpay"), true);
  assert.equal(isPrivilegedDevAction("buyer.catalog"), false);
  assert.equal(isJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(isJsonContentType("text/plain"), false);
  assert.equal(isAllowedDevOrigin("https://evil.example"), false);
  assert.equal(isAllowedDevOrigin("http://127.0.0.1:3880"), true);

  // Live HTTP test against spawned dev-server on ephemeral port 0
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-dev-w4-"));
  const child = spawn(
    process.execPath,
    [path.resolve(process.cwd(), "scripts/dev-server.ts"), "--port", "0", "--host", "127.0.0.1", "--data-dir", tmpDir, "--reset"],
    {
      env: { ...process.env, WXTZ_WORKSTATION_TOKEN: "dev_ws_token_live_test" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`dev-server did not become READY: ${buf}`)), 12_000);
      child.stdout.on("data", (d) => {
        buf += d.toString("utf8");
        const m = /\[wxtz-dev\] READY (http:\/\/[^\s]+)/.exec(buf);
        if (m?.[1]) { clearTimeout(timer); resolve(m[1]); }
      });
      child.stderr.on("data", (d) => { buf += d.toString("utf8"); });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`dev-server exited early (${code}): ${buf}`)); });
    });

    // 1. CSRF text/plain rejected with 415
    const csrfRes = await fetch(`${baseUrl}/wxtz-api`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ action: "buyer.catalog", payload: {} }),
    });
    assert.equal(csrfRes.status, 415);

    // 2. Untrusted cross-origin POST rejected with 403 and NO wildcard CORS
    const evilRes = await fetch(`${baseUrl}/wxtz-api`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://attacker.evil" },
      body: JSON.stringify({ action: "buyer.catalog", payload: {} }),
    });
    assert.equal(evilRes.status, 403);
    assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

    // 3. Trusted loopback Origin gets explicit echo (never "*")
    const optRes = await fetch(`${baseUrl}/wxtz-api`, {
      method: "OPTIONS",
      headers: { Origin: baseUrl },
    });
    assert.equal(optRes.status, 204);
    assert.equal(optRes.headers.get("access-control-allow-origin"), baseUrl);

    // 4. /__dev/workstation-token requires valid admin Bearer JWT
    const unauthWsTok = await fetch(`${baseUrl}/__dev/workstation-token`);
    assert.equal(unauthWsTok.status, 403);

    const bootJson = await (await fetch(`${baseUrl}/__dev/bootstrap`)).json() as { adminToken: string };
    assert.ok(bootJson.adminToken);
    const authedWsTokRes = await fetch(`${baseUrl}/__dev/workstation-token`, {
      headers: { Authorization: `Bearer ${bootJson.adminToken}` },
    });
    assert.equal(authedWsTokRes.status, 200);
    const authedWsTok = await authedWsTokRes.json() as { ok: boolean; token: string };
    assert.equal(authedWsTok.ok, true);
    assert.equal(authedWsTok.token, "dev_ws_token_live_test");
  } finally {
    child.kill("SIGTERM");
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// A-05: Admin logout clears sensitive STATE, clears workstation token, hides autopilot sidebar; web login uses persistDevice: false
// ============================================================================
test("[A-05] performAdminLogout scrubs STATE & clears workstation cloudAdminToken; logged-out view hides right autopilot sidebar; web login sets persistDevice: false", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installMinimalDom();
  const wsPayloads: any[] = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.overview = { readyToShipCount: 5, doudianDispatchGroups: [{ weaverId: "w1", unscheduledPackageCount: 2 }] };
    STATE.settings = { doudian: { driver: "ego_cdp" } };
    STATE.weavers = [{ userId: "w1", name: "敏感姓名" }];
    STATE.tickets = [{ _id: "t1", content: "敏感工单" }];
    STATE.tasks = [{ id: "rev:1", title: "审照" }];
    STATE.logs = [{ t: "10:00", txt: "敏感日志" }];

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      if (String(url).includes("/api/workstation/config")) {
        wsPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data: {} }) } as Response;
    }) as typeof fetch;

    await performAdminLogout();
    assert.deepEqual(wsPayloads, [{ cloudAdminToken: "" }]);
    assert.equal(STATE.adminToken, "");
    assert.equal(STATE.overview, null);
    assert.equal(STATE.settings, null);
    assert.deepEqual(STATE.weavers, []);
    assert.deepEqual(STATE.tickets, []);
    assert.deepEqual(STATE.tasks, []);
    assert.deepEqual(STATE.logs, []);

    // Logged-out DOM must NOT render right autopilot sidebar or dispatch wave buttons
    assert.doesNotMatch(dom.appRoot.innerHTML, /rightAutopilotAside/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /data-wave=/);

    // Verify web login in cloud does not leak 30-day device sessions when persistDevice: false
    const db = new InMemoryDb();
    const ports = createMockExternalPorts();
    const loginRes = await dispatchCloudAction(
      { db, ports, adminJwtSecret: "wave4-secret-min-32-chars-for-jwt-test", adminPasscode: "PasscodeWave4#2026", nowUtcMs: Date.now() },
      "admin.login",
      { passcode: "PasscodeWave4#2026", deviceLabel: "admin-web", persistDevice: false },
    );
    assert.equal(loginRes.ok, true);
    const devSessions = await db.find(COLLECTIONS.CONFIG, (d: any) => String(d._id).startsWith("admin_device_session:"));
    assert.equal(devSessions.length, 0);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});

// ============================================================================
// C-02: Courier loss recovery claimRefNo input & payload validation
// ============================================================================
test("[C-02] Finance tab renders claimRefNo input and buildCourierClaimPayload enforces claimRefNo on recovery", () => {
  const dom = installMinimalDom();
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "finance";
    STATE.overview = {
      pendingCourierClaims: [{ _id: "ref_loss_01", packageId: "pkg_loss_01" }],
    };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="inpClaim_ref_loss_01"/);
    assert.match(dom.appRoot.innerHTML, /id="inpClaimRef_ref_loss_01"/);

    assert.throws(
      () => buildCourierClaimPayload({ refundId: "ref_loss_01", isBad: false, rawYuan: "40", claimRefNo: "   " }),
      /理赔单号/,
    );
    assert.deepEqual(
      buildCourierClaimPayload({ refundId: "ref_loss_01", isBad: false, rawYuan: "42.5", claimRefNo: "CLAIM-ZT-8899" }),
      { refundId: "ref_loss_01", claimedFen: 4250, claimRefNo: "CLAIM-ZT-8899" },
    );
    assert.deepEqual(
      buildCourierClaimPayload({ refundId: "ref_loss_01", isBad: true, rawYuan: "", claimRefNo: "" }),
      { refundId: "ref_loss_01", writeOff: true },
    );
  } finally {
    dom.restore();
    resetSensitiveAdminState();
  }
});

// ============================================================================
// C-04: Aftersale card returnAdvanceFen/returnBalanceFen + Product economics parity & no double accessory
// ============================================================================
test("[C-04] Aftersale station card reads returnAdvanceFen/returnBalanceFen; calcProductEconomics matches @wxtz/shared BOM ceil and does not double-count accessoryYuan", () => {
  const dom = installMinimalDom();
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "cs";
    STATE.csViewMode = "aftersales";
    STATE.overview = {
      aftersaleCases: [],
      pendingRefunds: [],
      returnStationItems: [
        { _id: "ref_ret_1", packageId: "pkg_ret_1", returnAdvanceFen: 1400, returnBalanceFen: 1400, returnStationStatus: "pending_resale" },
      ],
    };
    renderAll();
    assert.match(dom.appRoot.innerHTML, /已预付 ¥14\.00/);
    assert.match(dom.appRoot.innerHTML, /待补尾款 ¥14\.00/);

    // Product economics parity with @wxtz/shared calculateBomMaterialCost (odd netWeightG + wasteRateBp to expose ceil differences)
    STATE.studioAssets.yarns = [
      { _id: "YARN-A", name: "色A", unitWeightG: 50, unitCostFen: 430, status: "active" },
      { _id: "YARN-B", name: "色B", unitWeightG: 40, unitCostFen: 510, status: "active" },
    ];
    STATE.prod = {
      ...STATE.prod,
      priceYuan: 60,
      craftFeeYuan: 28,
      yarnPoolYuan: 10,
      shipShareYuan: 3,
      accessoryYuan: 2.5,
      wasteRateBp: 1200, // 12%
      isZeroProfitSku: true,
      isCreatorCollab: false,
      selectedYarns: { "YARN-A": 17, "YARN-B": 11 },
    };

    const sharedBom = calculateBomMaterialCost(
      [{ yarnCode: "YARN-A", netWeightG: 17 }, { yarnCode: "YARN-B", netWeightG: 11 }],
      { "YARN-A": { unitWeightG: 50, unitCostFen: asFen(430) }, "YARN-B": { unitWeightG: 40, unitCostFen: asFen(510) } },
      1200,
      asFen(250),
    );
    const eco = calcProductEconomics();
    assert.equal(eco.totalMaterialFen, Number(sharedBom.totalMaterialCostFen));
    assert.equal(eco.materialCostWithWaste, Number(sharedBom.totalMaterialCostFen) / 100);

    // totalCost = craft(28) + max(yarnPool=10, mat) + shipShare(3) + platformFee(60*0.05=3) = 44 (accessory 2.5 NOT added twice!)
    const expectedTotalCost = 28 + Math.max(10, Number(sharedBom.totalMaterialCostFen) / 100) + 3 + 3;
    assert.equal(eco.totalCost, expectedTotalCost);

    // Buyer zero-profit preview card also does not add accessoryYuan a second time
    STATE.previewRole = "buyer";
    const buyerHtml = renderPhonePreviewHtml();
    assert.match(buyerHtml, /毛线与辅料 ¥10\.0/);
  } finally {
    dom.restore();
    resetSensitiveAdminState();
  }
});

// ============================================================================
// C-06: Admin only logs out on auth failure, NOT business FORBIDDEN
// ============================================================================
test("[C-06] callAdmin preserves adminToken on business FORBIDDEN errors and clears it only on auth failures", async () => {
  assert.equal(isAuthFailureResponse({ code: "UNAUTHORIZED", message: "token missing" }), true);
  assert.equal(isAuthFailureResponse({ code: "TOKEN_EXPIRED", message: "expired" }), true);
  assert.equal(isAuthFailureResponse({ code: "FORBIDDEN", message: "管理员登录已过期，请重新登录" }), true);
  assert.equal(isAuthFailureResponse({ code: "FORBIDDEN", message: "设备管理凭证已吊销，请重新登录" }), true);
  assert.equal(isAuthFailureResponse({ code: "FORBIDDEN", message: "当前账号处于退出中或已退出状态，无权切换池位" }), false);
  assert.equal(isAuthFailureResponse({ code: "FORBIDDEN", message: "禁止通过通用配置接口修改受保护配置项" }), false);

  const prevFetch = globalThis.fetch;
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;

    // Business FORBIDDEN keeps STATE.adminToken intact
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: false, code: "FORBIDDEN", message: "禁止通过通用配置接口修改受保护配置项" }),
    }) as Response) as typeof fetch;

    await assert.rejects(() => callAdmin("admin.setConfig", { key: "protected" }), /受保护配置项/);
    assert.equal(STATE.adminToken, FAKE_JWT, "Business FORBIDDEN must NOT clear adminToken");

    // Auth FORBIDDEN clears STATE.adminToken
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: false, code: "FORBIDDEN", message: "管理员登录已过期，请重新登录" }),
    }) as Response) as typeof fetch;

    await assert.rejects(() => callAdmin("admin.overview", {}), /登录已过期/);
    assert.equal(STATE.adminToken, "", "Auth failure must clear adminToken");
  } finally {
    globalThis.fetch = prevFetch;
    resetSensitiveAdminState();
  }
});

// ============================================================================
// C-07: Admin todo inbox excludes cold_evicted address items
// ============================================================================
test("[C-07] buildInboxTasksFromOverview excludes cold_evicted from doudianAddressTodos", () => {
  const tasks = buildInboxTasksFromOverview({
    doudianAddressTodos: [
      { userId: "usr_w_cold", weaverNo: "ZJ1001", doudianAddrSyncState: "cold_evicted", address: "浙江杭州" },
      { userId: "usr_w_pending", weaverNo: "ZJ1002", doudianAddrSyncState: "pending_sync", address: "浙江嘉兴" },
      { userId: "usr_w_dirty", weaverNo: "ZJ1003", doudianAddrSyncState: "dirty_addr_changed", address: "江苏苏州" },
    ],
  });
  const ids = tasks.map((t: any) => t.id);
  assert.equal(ids.includes("addr:usr_w_cold"), false, "cold_evicted must not appear in address-add inbox todos");
  assert.equal(ids.includes("addr:usr_w_pending"), true);
  assert.equal(ids.includes("addr:usr_w_dirty"), true);
});

// ============================================================================
// Q-08: scripts/manage-daemons.mjs port PID conflict detection
// ============================================================================
test("[Q-08] manage-daemons detects PORT_CONFLICT when another PID holds the port instead of falsely reporting ONLINE", () => {
  assert.deepEqual(parseLsofPids("12345\n12345\n67890\n"), [12345, 67890]);
  assert.deepEqual(parseLsofPids(""), []);

  const ok = evaluateDaemonPortStatus({ launchdPid: 4200, listeningPids: [4200], httpOk: true, port: 3881 });
  assert.equal(ok.state, "ONLINE");
  assert.deepEqual(ok.conflictPids, []);

  // Manual process holds :3881 while LaunchAgent has a different PID -> PORT_CONFLICT
  const conflictDiff = evaluateDaemonPortStatus({ launchdPid: 4200, listeningPids: [9999], httpOk: true, port: 3881 });
  assert.equal(conflictDiff.state, "PORT_CONFLICT");
  assert.deepEqual(conflictDiff.conflictPids, [9999]);
  assert.match(conflictDiff.warning, /3881.*9999/);

  // Manual process holds :3880 while LaunchAgent is stopped -> PORT_CONFLICT
  const conflictStopped = evaluateDaemonPortStatus({ launchdPid: null, listeningPids: [8888], httpOk: true, port: 3880 });
  assert.equal(conflictStopped.state, "PORT_CONFLICT");
  assert.deepEqual(conflictStopped.conflictPids, [8888]);

  // Neither running nor listening -> FAILED
  const down = evaluateDaemonPortStatus({ launchdPid: null, listeningPids: [], httpOk: false, port: 3881 });
  assert.equal(down.state, "FAILED");
});

test("Wave1 P0-4/P1-7/P1-8/P1-10: 2-day CSV shipping bills converge without doubling, strict dev origin, logout authEpoch & preview.valid guard", async () => {
  // P0-4: 2-day CSV shipping bills (Day 1: 3.50; Day 2: 3.50 + 0.43) converge to 393 (never 743)
  const db = new InMemoryDb();
  await db.insert(COLLECTIONS.SHIPMENTS, {
    _id: shipmentId("pkg_w4_bill"), packageId: "pkg_w4_bill", fulfillMode: "douyin_online",
    status: "in_transit", trackingNo: "JT_W4_BILL_01", pickupRetryCount: 0, version: 1, createdAt: 1_765_000_000_000, updatedAt: 1_765_000_000_000,
  });
  const d1 = mapDouyinShippingBillRows(parseCsvText("运单号,费用项,结算金额(元)\nJT_W4_BILL_01,配送费（预扣）,3.50\n"));
  const d2 = mapDouyinShippingBillRows(parseCsvText("运单号,费用项,结算金额(元)\nJT_W4_BILL_01,配送费（预扣）,3.50\nJT_W4_BILL_01,配送费,0.43\n"));
  await reconcileDouyinShippingBills(db, { bills: d1.bills, nowUtcMs: 1_765_000_000_000 });
  await reconcileDouyinShippingBills(db, { bills: d2.bills, nowUtcMs: 1_765_086_400_000 });
  assert.equal((await db.get<any>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_w4_bill")))?.shippingCostFen, 393);

  // P1-7: untrusted tcloudbaseapp & arbitrary chrome-extension origins rejected
  assert.equal(isAllowedDevOrigin("https://evil-tenant.tcloudbaseapp.com"), false);
  assert.equal(isAllowedDevOrigin("chrome-extension://abcdefghijklmnopabcdefghijklmnop"), false);
  assert.equal(isAllowedDevOrigin("https://gengduomi-d2gx44r3jda1fb1c4.tcloudbaseapp.com"), true);

  // P1-10 & P1-8: commitCsvStep12 aborts when preview.valid === false; logout bumps authEpoch and drops in-flight overview
  const prevFetch = globalThis.fetch;
  const dom = installMinimalDom();
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.csvOrderRows = [{ externalOrderId: "6990000000000000001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" }];
    STATE.csvZeroRefund = true;
    let commitCalls = 0;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.commitDouyinCsv") commitCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: { valid: false, blockingErrors: ["测试预检拦截"] } }),
      } as Response;
    }) as typeof fetch;
    await assert.rejects(() => commitCsvStep12(), /测试预检拦截/);
    assert.equal(commitCalls, 0);

    let releaseOverview!: () => void;
    const gate = new Promise<void>((r) => { releaseOverview = r; });
    globalThis.fetch = (async () => {
      await gate;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ ok: true, data: { weavers: [{ _id: "usr_leak" }], openTicketsCount: 9 } }),
      } as Response;
    }) as typeof fetch;
    const inflight = coreMod.refreshOverview();
    await performAdminLogout();
    releaseOverview();
    await inflight;
    assert.equal(STATE.overview, null);
    assert.equal(STATE.adminToken, "");
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});

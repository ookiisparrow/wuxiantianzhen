import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  mapDouyinOrderRows, mapDouyinParcelCenterRows, mapDouyinRefundRows, mapDouyinShippingBillRows, parseCsvText,
} from "../sharedDoudianCsvParse.js";
import { calculateBomMaterialCost, asFen, asOrderId, asPackageId, COLLECTIONS, asSkuCode, asTrackingNo,
} from "@wxtz/shared";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, reconcileDouyinShippingBills, shipmentId } from "@wxtz/cloud";
import { isAllowedDevOrigin, isJsonContentType, isPrivilegedDevAction, resolveDevSecrets } from "../../../../scripts/dev-server.ts";

const [csvMod, coreMod, viewsMod, consoleMod, daemonMod] = await Promise.all([
  "../sharedDoudianCsvParse.js", "../f3b3Core.js", "../f3b3Views.js", "../console.js", "../../../../scripts/manage-daemons.mjs",
].map((u) => import(new URL(u, import.meta.url).href)));
const { isBadOrderId } = csvMod, { renderAll, renderLightboxContent, renderPhonePreviewHtml, readyStats } = viewsMod, { evaluateDaemonPortStatus, parseLsofPids } = daemonMod;
const { STATE, buildInboxTasksFromOverview, buildWorkstationWsUrl, calcProductEconomics, callAdmin, callWorkstation, isAuthFailureResponse, resetSensitiveAdminState, resolveLoopbackWorkstationPort } = coreMod;
const { buildCourierClaimPayload, buildProductXlsxSpec, commitCsvStep12, handleDispatchWave, handleDownloadProductXlsx, handleGlobalClick, performAdminLogout } = consoleMod;
const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";
const jsonResp = (data: unknown, ok = true, status = 200) => ({ ok, status, text: async () => JSON.stringify(data) }) as Response;

function installMinimalDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const s = new Set<string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", disabled: false, className: "", open: false,
      classList: {
        _set: s, add: (c: string) => s.add(c), remove: (c: string) => s.delete(c), contains: (c: string) => s.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (s.has(c) ? s.delete(c) : s.add(c)) : f ? s.add(c) : s.delete(c)),
      },
      contains: () => false, focus: () => {}, close() { this.open = false; }, showModal() { this.open = true; },
      remove: () => els.delete(id), querySelector: () => null,
    };
    return els.set(id, el), el;
  };
  const appRoot = makeEl("appRoot"), prevDoc = (globalThis as any).document, origC = URL.createObjectURL, origR = URL.revokeObjectURL;
  (globalThis as any).document = {
    body: makeEl("body"), activeElement: null, getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  URL.createObjectURL = () => "blob:mock-xlsx"; URL.revokeObjectURL = () => {};
  return { appRoot, makeEl, restore() { (globalThis as any).document = prevDoc; URL.createObjectURL = origC; URL.revokeObjectURL = origR; } };
}
async function withEnv(opts: { dom?: boolean; fetchImpl?: typeof fetch; authed?: boolean }, fn: (dom: ReturnType<typeof installMinimalDom> | null) => Promise<void> | void) {
  const prevFetch = globalThis.fetch, dom = opts.dom ? installMinimalDom() : null;
  try {
    if (opts.authed !== false) { STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api"; STATE.adminToken = FAKE_JWT; }
    if (opts.fetchImpl) globalThis.fetch = opts.fetchImpl;
    await fn(dom);
  } finally { globalThis.fetch = prevFetch; STATE.workstationToken = ""; dom?.restore(); resetSensitiveAdminState(); }
}

test("[S-01 & C-01] resolveColumns respects alias priority for sub-order & item paidFen, extracts parentExternalOrderId, and rejects corrupted Excel IDs", () => {
  const csv = [
    "主订单编号,子订单编号,商家编码,商品数量,订单应付金额,商品实付金额,省,市,收件人,收件人手机号",
    "6941000000000000900,6941000000000000901,TZ-SASA-01,1,116.00,58.00,浙江省,杭州市,林*,138****0001",
    "6941000000000000900,6941000000000000902,TZ-PAPA-01,1,116.00,58.00,浙江省,杭州市,林*,138****0001",
  ].join("\r\n");
  const parsed = mapDouyinOrderRows(parseCsvText(csv));
  assert.deepEqual([parsed.errors, parsed.rows.map((r: any) => [r.externalOrderId, r.parentExternalOrderId, r.paidFen])], [
    [], [["6941000000000000901", "6941000000000000900", 5800], ["6941000000000000902", "6941000000000000900", 5800]],
  ]);
  const pm = mapDouyinParcelCenterRows(parseCsvText("运单号,订单编号,子订单编号,物流商,揽件时间\r\nJT9900112233,6941000000000000900,6941000000000000901,极兔速递,2026-11-18 10:00:00\r\n"));
  assert.deepEqual([pm.errors, pm.rows[0]!.externalOrderId], [[], "6941000000000000901"]);
  assert.deepEqual(["6.91235e18", "6.91235E18", "6.91235E+18", "6912345678901230000", "6912345678901200000", "6941000000000000101"].map(isBadOrderId), [true, true, true, true, true, false]);
  for (const badId of ["6.91235e18", "6912345678901230000"]) {
    const r = mapDouyinOrderRows(parseCsvText(`子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n${badId},TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\n`));
    assert.deepEqual([r.rows.length, r.errors.length], [0, 1]);
  }
});

test("[S-05] mapDouyinRefundRows classifies stage & closedRefundExternalIds, and commitCsvStep12 allows standalone refund-only CSV import", async () => {
  const csv = [
    "子订单编号,售后状态,售后原因", "6942000000000000001,取消订单退款成功,拍错",
    "6942000000000000002,待买家退货（6天23小时后超时自动关闭）,尺寸不合", "6942000000000000003,商家已拒绝，待买家修改,已制作",
    "6942000000000000004,待商家处理,不想要", "6942000000000000005,待平台介入,纠纷", "6942000000000000006,待商家收货,已寄回",
    "6942000000000000007,买家已撤销,撤回", "6942000000000000008,售后关闭,旧申请关闭", "6942000000000000008,待商家处理,二次申请",
  ].join("\r\n");
  const parsed = mapDouyinRefundRows(parseCsvText(csv));
  assert.deepEqual([parsed.errors, parsed.skippedClosedCount, parsed.closedRefundExternalIds], [[], 2, ["6942000000000000007"]]);
  assert.deepEqual(parsed.rows.map((r: any) => [r.externalOrderId, r.refundStatus, r.stage]), [
    ["6942000000000000001", "refunded", "confirmed"], ["6942000000000000002", "refunding", "confirmed"],
    ["6942000000000000003", "refunding", "pending_review"], ["6942000000000000004", "refunding", "pending_review"],
    ["6942000000000000005", "refunding", "confirmed"], ["6942000000000000006", "refunding", "confirmed"],
    ["6942000000000000008", "refunding", "pending_review"],
  ]);
  const calls: Array<{ action: string; payload: any }> = [];
  await withEnv({
    fetchImpl: (async (_u: any, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body ?? "{}")); calls.push({ action: b.action, payload: b.payload });
      const data = b.action === "admin.previewDouyinCsv" ? { valid: true, newOrderCount: 0 }
        : b.action === "admin.commitDouyinCsv" ? { createdPackages: 0, mergedOrders: 0, cancelledPreMake: 1, autoUnfrozenCount: 1 } : {};
      return jsonResp({ ok: true, data });
    }) as typeof fetch,
  }, async () => {
    STATE.csvOrderRows = []; STATE.csvRefundRows = parsed.rows; STATE.csvClosedRefundExternalIds = parsed.closedRefundExternalIds; STATE.csvZeroRefund = false;
    await commitCsvStep12();
    const cc = calls.find((c) => c.action === "admin.commitDouyinCsv");
    assert.ok(cc);
    assert.deepEqual([cc.payload.orderRows, cc.payload.closedRefundExternalIds, cc.payload.refundRows.length], [[], ["6942000000000000007"], 7]);
  });
});

test("[S-09] handleDispatchWave('dispatch_urgent') filters urgent-only weaverIds and skips workstation call when none are urgent", async () => {
  const wsCalls: Array<{ url: string; body: any }> = [];
  await withEnv({
    fetchImpl: (async (url: any, init?: RequestInit) => {
      const u = String(url), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (u.includes("/api/workstation/")) { wsCalls.push({ url: u, body }); return jsonResp({ ok: true, data: { dispatchedWeavers: 1, capturedWaybills: 2, blockedExceptions: 0 } }); }
      return jsonResp({ ok: true, data: STATE.overview });
    }) as typeof fetch,
  }, async () => {
    STATE.wsOnline = true; STATE.mode = "full";
    const normal = { weaverId: "usr_w_normal", weaverNo: "ZJ10002", unscheduledPackageCount: 3, riskLevel: "normal", preferJdUrgentRelay: false };
    STATE.overview = { doudianDispatchGroups: [{ weaverId: "usr_w_urgent", weaverNo: "ZJ10001", unscheduledPackageCount: 2, riskLevel: "deadline_urgent", preferJdUrgentRelay: true }, normal] };
    assert.deepEqual([readyStats().urgentWeaverIds, readyStats().urgentPkgs], [["usr_w_urgent"], 2]);
    await handleDispatchWave("dispatch_urgent");
    assert.deepEqual(wsCalls.map((c) => c.body), [{ urgentOnly: true, weaverIds: ["usr_w_urgent"], mode: "full_auto" }]);
    wsCalls.length = 0; STATE.overview = { doudianDispatchGroups: [normal] };
    await handleDispatchWave("dispatch_urgent");
    assert.equal(wsCalls.length, 0);
  });
});

test("[A-01 & F-02] Workstation calls & WS carry X-Workstation-Token; product .xlsx uses live tax-brake safe stock offline, includes -CUST, and blocks on yarn deficit", async () => {
  let seenWsHdr = "", mockSafe = 14;
  const createdBlobs: Blob[] = [];
  await withEnv({
    dom: true,
    fetchImpl: (async (url: any, init?: RequestInit) => {
      const u = String(url), h = (init?.headers ?? {}) as Record<string, string>;
      if (u.endsWith("/api/workstation/status")) { seenWsHdr = h["X-Workstation-Token"] || ""; return jsonResp({ ok: true, data: {} }); }
      const req = JSON.parse(String(init?.body ?? "{}"));
      return jsonResp({ ok: true, data: req.action === "admin.liveSafeStockPlan" ? { "TZ-MOMO-01": { readyStock: 2, craftCapacity: mockSafe - 2, totalSafeQty: mockSafe } } : {} });
    }) as typeof fetch,
  }, async (dom) => {
    const prevCreateUrl = URL.createObjectURL, prevRevokeUrl = URL.revokeObjectURL;
    URL.createObjectURL = ((b: Blob) => { createdBlobs.push(b); return "blob:mock-prod"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};
    try {
      STATE.workstationToken = "ws_secret_tok_987";
      await callWorkstation("/api/workstation/status");
      assert.deepEqual([buildWorkstationWsUrl(), seenWsHdr], ["ws://127.0.0.1:3881?token=ws_secret_tok_987", "ws_secret_tok_987"]);
      assert.deepEqual([
        resolveLoopbackWorkstationPort({ hostname: "127.0.0.1", search: "?wsPort=3989" }),
        resolveLoopbackWorkstationPort({ hostname: "localhost", search: "?wsPort=3989" }),
        resolveLoopbackWorkstationPort({ hostname: "127.0.0.1", search: "?wsPort=80" }),
        resolveLoopbackWorkstationPort({ hostname: "127.0.0.1", search: "?wsPort=70000" }),
        resolveLoopbackWorkstationPort({ hostname: "127.0.0.1", search: "?wsPort=abc" }),
        resolveLoopbackWorkstationPort({ hostname: "evil.example", search: "?wsPort=3989" }),
        resolveLoopbackWorkstationPort({ hostname: "wxtz.tcloudbaseapp.com", search: "?wsPort=3989" }),
        resolveLoopbackWorkstationPort(null),
      ], [3989, 3989, 3881, 3881, 3881, 3881, 3881, 3881]);
      STATE.studioAssets.yarns = [{ _id: "YARN-WHITE-01", name: "奶白棉", unitWeightG: 50, unitCostFen: 400, status: "active" }];
      Object.assign(STATE.prod, {
        skuCode: "TZ-MOMO-01", title: "原创手工钩织毛线小挂件包包挂饰", priceYuan: 58, yarnPoolYuan: 5.0,
        accessoryYuan: 1.8, wasteRateBp: 1000, enableCustom: true, customExtraYuan: 10, selectedYarns: { "YARN-WHITE-01": 20 },
      });
      await handleDownloadProductXlsx();
      assert.equal(createdBlobs.length, 1);
      const xlsxBytes = new Uint8Array(await createdBlobs[0]!.arrayBuffer());
      assert.equal(xlsxBytes[0], 0x50); assert.equal(xlsxBytes[1], 0x4b);
      const xlsxXml = Buffer.from(xlsxBytes).toString("utf8");
      assert.ok(xlsxXml.includes("TZ-MOMO-01") && xlsxXml.includes("TZ-MOMO-01-CUST"), "product .xlsx must embed base and -CUST SKUs");
      assert.ok(xlsxXml.includes("<v>7</v>") || xlsxXml.includes(">7<"), "product .xlsx must embed live safe stock qty 7");
      const liveSpec = buildProductXlsxSpec(
        { skuCode: "TZ-MOMO-01", title: "原创手工钩织毛线小挂件包包挂饰", priceFen: 5800, enableCustomEmbroiderySku: true, customEmbroideryExtraFen: 1000, shipMode: { kind: "presale", days: 5 }, publishAction: "save_draft" },
        { "TZ-MOMO-01": { readyStock: 2, craftCapacity: 12, totalSafeQty: 14 } },
      );
      mockSafe = 0;
      const braked = buildProductXlsxSpec(
        { skuCode: "TZ-MOMO-01", title: "测试", priceFen: 5800, enableCustomEmbroiderySku: false, shipMode: { kind: "presale", days: 5 }, publishAction: "save_draft" },
        { "TZ-MOMO-01": { totalSafeQty: 0, taxBrake: { level: "hard_stop" } } },
      );
      assert.deepEqual([liveSpec.skus.map((s: any) => [s.skuCode, s.priceFen, s.initialSafeStock]), braked.skus[0]!.initialSafeStock],
        [[["TZ-MOMO-01", 5800, 7], ["TZ-MOMO-01-CUST", 6800, 7]], 0]);
      STATE.prod.yarnPoolYuan = 1.0;
      await assert.rejects(() => handleDownloadProductXlsx(), /防亏空硬拦截/);
      STATE.tab = "product"; renderAll();
      assert.match(dom!.appRoot.innerHTML, /id="btnProdDownloadXlsx"[^>]*disabled/);
    } finally {
      URL.createObjectURL = prevCreateUrl;
      URL.revokeObjectURL = prevRevokeUrl;
    }
  });
});

test("[A-03] dev-server uses ephemeral random secrets, enforces JSON Content-Type + Origin allowlist + privileged action checks + loopback-only workstation-token", async () => {
  const s1 = resolveDevSecrets({}), s2 = resolveDevSecrets({});
  assert.ok(s1.jwtSecret.length === 64 && s1.internalKey.length === 64 && s1.jwtSecret !== s2.jwtSecret && s1.internalKey !== s2.internalKey);
  assert.deepEqual(["admin.overview", "cron.dispatchTick", "webhook.wxpay", "buyer.catalog"].map(isPrivilegedDevAction), [true, true, true, false]);
  assert.deepEqual([isJsonContentType("application/json; charset=utf-8"), isJsonContentType("text/plain")], [true, false]);
  assert.deepEqual([isAllowedDevOrigin("https://evil.example"), isAllowedDevOrigin("http://127.0.0.1:3880")], [false, true]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-dev-w4-"));
  const child = spawn(process.execPath, [path.resolve(process.cwd(), "scripts/dev-server.ts"), "--port", "0", "--host", "127.0.0.1", "--data-dir", tmpDir, "--reset"], {
    env: { ...process.env, WXTZ_WORKSTATION_TOKEN: "dev_ws_token_live_test" }, stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error(`dev-server did not become READY: ${buf}`)), 12_000);
      child.stdout.on("data", (d) => { buf += d.toString("utf8"); const m = /\[wxtz-dev\] READY (http:\/\/[^\s]+)/.exec(buf); if (m?.[1]) { clearTimeout(timer); resolve(m[1]); } });
      child.stderr.on("data", (d) => { buf += d.toString("utf8"); });
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`dev-server exited early (${code}): ${buf}`)); });
    });
    const postApi = (headers: Record<string, string>) => fetch(`${baseUrl}/wxtz-api`, { method: "POST", headers, body: JSON.stringify({ action: "buyer.catalog", payload: {} }) });
    const [badCt, evil, opt, noAuth, boot] = await Promise.all([
      postApi({ "Content-Type": "text/plain" }), postApi({ "Content-Type": "application/json", Origin: "https://attacker.evil" }),
      fetch(`${baseUrl}/wxtz-api`, { method: "OPTIONS", headers: { Origin: baseUrl } }), fetch(`${baseUrl}/__dev/workstation-token`),
      fetch(`${baseUrl}/__dev/bootstrap`).then((r) => r.json() as Promise<{ adminToken: string }>),
    ]);
    assert.deepEqual([badCt.status, evil.status, evil.headers.get("access-control-allow-origin"), opt.status, opt.headers.get("access-control-allow-origin"), noAuth.status], [415, 403, null, 204, baseUrl, 403]);
    assert.ok(boot.adminToken);
    const wsTok = await fetch(`${baseUrl}/__dev/workstation-token`, { headers: { Authorization: `Bearer ${boot.adminToken}` } });
    assert.deepEqual([wsTok.status, await wsTok.json()], [200, { ok: true, token: "dev_ws_token_live_test" }]);
    const [upFront, upSide] = await Promise.all([
      fetch(`${baseUrl}/__dev/upload`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: "front.png", base64: "" }) }).then((r) => r.json() as Promise<{ ok: boolean; fileID: string; url: string }>),
      fetch(`${baseUrl}/__dev/upload`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fileName: "side.png", base64: "" }) }).then((r) => r.json() as Promise<{ ok: boolean; fileID: string; url: string }>),
    ]);
    assert.ok(upFront.ok && upFront.fileID.startsWith("cloud://local-uploads/") && upSide.ok && upSide.fileID.startsWith("cloud://local-uploads/"));
    const submitRes = await fetch(`${baseUrl}/wxtz-api`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "weaver.submitFinishedWork", app: "mp-weaver", openid: "oid_w_live_01",
        payload: { packageId: "pkg_making_demo_01", photoSlots: { frontOnScaleCard: upFront.fileID, sidePlumpness: upSide.fileID }, imageHashes: ["h_dev_f", "h_dev_s"] },
      }),
    }).then((r) => r.json() as Promise<{ ok: boolean; data?: { nextStatus: string } }>);
    assert.deepEqual([submitRes.ok, submitRes.data?.nextStatus], [true, "photo_review"]);
    const imgRes = await fetch(upFront.url);
    const imgBuf = new Uint8Array(await imgRes.arrayBuffer());
    assert.deepEqual([imgRes.status, imgBuf[0], imgBuf[1], imgBuf[2], imgBuf[3]], [200, 0x89, 0x50, 0x4e, 0x47]);
  } finally { child.kill("SIGTERM"); await new Promise((r) => setTimeout(r, 200)); fs.rmSync(tmpDir, { recursive: true, force: true }); }
});

test("[A-05] performAdminLogout scrubs browser STATE without wiping workstation daemon token; logged-out view hides right autopilot sidebar; web login sets persistDevice: false", async () => {
  const wsPayloads: any[] = [];
  await withEnv({
    dom: true,
    fetchImpl: (async (url: any, init?: RequestInit) => {
      if (String(url).includes("/api/workstation/config")) wsPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch,
  }, async (dom) => {
    Object.assign(STATE, {
      overview: { readyToShipCount: 5, doudianDispatchGroups: [{ weaverId: "w1", unscheduledPackageCount: 2 }] },
      settings: { doudian: { driver: "ego_cdp" } }, weavers: [{ userId: "w1", name: "敏感姓名" }],
      tickets: [{ _id: "t1", content: "敏感工单" }], tasks: [{ id: "rev:1", title: "审照" }], logs: [{ t: "10:00", txt: "敏感日志" }],
    });
    await performAdminLogout();
    assert.deepEqual([wsPayloads, STATE.adminToken, STATE.overview, STATE.settings, STATE.weavers, STATE.tickets, STATE.tasks, STATE.logs], [[], "", null, null, [], [], [], []]);
    assert.doesNotMatch(dom!.appRoot.innerHTML, /rightAutopilotAside|data-wave=/);
    const db = new InMemoryDb(), ports = createMockExternalPorts();
    const res = await dispatchCloudAction(
      { db, ports, adminJwtSecret: "wave4-secret-min-32-chars-for-jwt-test", adminPasscode: "PasscodeWave4#2026", nowUtcMs: Date.now() },
      "admin.login", { passcode: "PasscodeWave4#2026", deviceLabel: "admin-web", persistDevice: false },
    );
    assert.deepEqual([res.ok, (await db.find(COLLECTIONS.CONFIG, (d: any) => String(d._id).startsWith("admin_device_session:"))).length], [true, 0]);
  });
});

test("[C-02] Finance tab renders claimRefNo input and buildCourierClaimPayload enforces claimRefNo on recovery", async () => {
  await withEnv({ dom: true }, (dom) => {
    STATE.tab = "finance"; STATE.overview = { pendingCourierClaims: [{ _id: "ref_loss_01", packageId: "pkg_loss_01" }] };
    renderAll();
    assert.ok(/id="inpClaim_ref_loss_01"/.test(dom!.appRoot.innerHTML) && /id="inpClaimRef_ref_loss_01"/.test(dom!.appRoot.innerHTML));
    assert.throws(() => buildCourierClaimPayload({ refundId: "ref_loss_01", isBad: false, rawYuan: "40", claimRefNo: "   " }), /理赔单号/);
    assert.deepEqual([
      buildCourierClaimPayload({ refundId: "ref_loss_01", isBad: false, rawYuan: "42.5", claimRefNo: "CLAIM-ZT-8899" }),
      buildCourierClaimPayload({ refundId: "ref_loss_01", isBad: true, rawYuan: "", claimRefNo: "" }),
    ], [{ refundId: "ref_loss_01", claimedFen: 4250, claimRefNo: "CLAIM-ZT-8899" }, { refundId: "ref_loss_01", writeOff: true }]);
  });
});

test("[C-04] Aftersale station card reads returnAdvanceFen/returnBalanceFen; calcProductEconomics matches @wxtz/shared BOM ceil and does not double-count accessoryYuan", async () => {
  await withEnv({ dom: true }, (dom) => {
    STATE.tab = "cs"; STATE.csViewMode = "aftersales";
    STATE.overview = { aftersaleCases: [], pendingRefunds: [], returnStationItems: [{ _id: "ref_ret_1", packageId: "pkg_ret_1", returnAdvanceFen: 1400, returnBalanceFen: 1400, returnStationStatus: "pending_resale" }] };
    renderAll();
    assert.ok(/已预付 ¥14\.00/.test(dom!.appRoot.innerHTML) && /待补尾款 ¥14\.00/.test(dom!.appRoot.innerHTML));
    STATE.studioAssets.yarns = [{ _id: "YARN-A", name: "色A", unitWeightG: 50, unitCostFen: 430, status: "active" }, { _id: "YARN-B", name: "色B", unitWeightG: 40, unitCostFen: 510, status: "active" }];
    Object.assign(STATE.prod, {
      priceYuan: 60, craftFeeYuan: 28, yarnPoolYuan: 10, shipShareYuan: 3, accessoryYuan: 2.5,
      wasteRateBp: 1200, isZeroProfitSku: true, isCreatorCollab: false, selectedYarns: { "YARN-A": 17, "YARN-B": 11 },
    });
    const sharedBom = calculateBomMaterialCost(
      [{ yarnCode: "YARN-A", netWeightG: 17 }, { yarnCode: "YARN-B", netWeightG: 11 }],
      { "YARN-A": { unitWeightG: 50, unitCostFen: asFen(430) }, "YARN-B": { unitWeightG: 40, unitCostFen: asFen(510) } }, 1200, asFen(250),
    );
    const eco = calcProductEconomics(), mat = Number(sharedBom.totalMaterialCostFen);
    STATE.previewRole = "buyer";
    assert.deepEqual([eco.totalMaterialFen, eco.materialCostWithWaste, eco.totalCost], [mat, mat / 100, 28 + Math.max(10, mat / 100) + 6]);
    assert.match(renderPhonePreviewHtml(), /毛线与辅料 ¥10\.0/);
  });
});

test("[C-06] callAdmin preserves adminToken on business FORBIDDEN errors and clears it only on auth failures", async () => {
  const cases = [
    ["UNAUTHORIZED", "token missing", true], ["TOKEN_EXPIRED", "expired", true],
    ["FORBIDDEN", "管理员登录已过期，请重新登录", true], ["FORBIDDEN", "设备管理凭证已吊销，请重新登录", true],
    ["FORBIDDEN", "当前账号处于退出中或已退出状态，无权切换池位", false], ["FORBIDDEN", "禁止通过通用配置接口修改受保护配置项", false],
  ] as const;
  for (const [code, message, expected] of cases) assert.equal(isAuthFailureResponse({ code, message }), expected);
  await withEnv({}, async () => {
    globalThis.fetch = (async () => jsonResp({ ok: false, code: "FORBIDDEN", message: "禁止通过通用配置接口修改受保护配置项" })) as typeof fetch;
    await assert.rejects(() => callAdmin("admin.setConfig", { key: "protected" }), /受保护配置项/);
    assert.equal(STATE.adminToken, FAKE_JWT);
    globalThis.fetch = (async () => jsonResp({ ok: false, code: "FORBIDDEN", message: "管理员登录已过期，请重新登录" })) as typeof fetch;
    await assert.rejects(() => callAdmin("admin.overview", {}), /登录已过期/);
    assert.equal(STATE.adminToken, "");
  });
});

test("[C-07] buildInboxTasksFromOverview excludes cold_evicted from doudianAddressTodos", () => {
  const ids = buildInboxTasksFromOverview({
    doudianAddressTodos: [["usr_w_cold", "ZJ1001", "cold_evicted", "浙江杭州"], ["usr_w_pending", "ZJ1002", "pending_sync", "浙江嘉兴"], ["usr_w_dirty", "ZJ1003", "dirty_addr_changed", "江苏苏州"]]
      .map(([userId, weaverNo, doudianAddrSyncState, address]) => ({ userId, weaverNo, doudianAddrSyncState, address })),
  }).map((t: any) => t.id);
  assert.deepEqual(["addr:usr_w_cold", "addr:usr_w_pending", "addr:usr_w_dirty"].map((id) => ids.includes(id)), [false, true, true]);
});

test("[Q-08] manage-daemons detects PORT_CONFLICT when another PID holds the port instead of falsely reporting ONLINE", () => {
  const ok = evaluateDaemonPortStatus({ launchdPid: 4200, listeningPids: [4200], httpOk: true, port: 3881 });
  const c1 = evaluateDaemonPortStatus({ launchdPid: 4200, listeningPids: [9999], httpOk: true, port: 3881 });
  const c2 = evaluateDaemonPortStatus({ launchdPid: null, listeningPids: [8888], httpOk: true, port: 3880 });
  const fail = evaluateDaemonPortStatus({ launchdPid: null, listeningPids: [], httpOk: false, port: 3881 });
  assert.deepEqual(
    [parseLsofPids("12345\n12345\n67890\n"), parseLsofPids(""), ok.state, ok.conflictPids, c1.state, c1.conflictPids, c2.state, c2.conflictPids, fail.state],
    [[12345, 67890], [], "ONLINE", [], "PORT_CONFLICT", [9999], "PORT_CONFLICT", [8888], "FAILED"],
  );
  assert.match(c1.warning, /3881.*9999/);
});

test("Wave1 P0-4/P1-7/P1-8/P1-10: 2-day CSV shipping bills converge without doubling, strict dev origin, logout authEpoch & preview.valid guard", async () => {
  const db = new InMemoryDb();
  const ordId = asOrderId("ord_w4_bill"), pkgId = asPackageId("pkg_w4_bill");
  await db.insert(COLLECTIONS.ORDERS, {
    _id: ordId, channel: "douyin_online", doudianShopId: "D1", skuCode: asSkuCode("TZ-SASA-01"), qty: 1,
    totalPaidFen: asFen(5800), buyerShipFeeFen: asFen(0), status: "paid",
    createdAt: 1_765_000_000_000, updatedAt: 1_765_000_000_000,
  });
  await db.seedBatch(async () => {
    await db.insert(COLLECTIONS.ORDER_PACKAGES, {
      _id: pkgId, channel: "douyin_online", doudianShopId: "D1", poolTarget: "live",
      orderIds: [ordId], externalOrderIds: [], buyerProvince: "浙江省", buyerCity: "杭州市",
      itemsSnapshot: [], totalMin: 90, status: "shipped", isReadyStockReuse: false,
      attemptCount: 1, reviewMode: "skip", dispatchableAt: 1_765_000_000_000,
      version: 1, updatedAt: 1_765_000_000_000,
    });
    await db.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_w4_bill"), packageId: pkgId, fulfillMode: "douyin_online", status: "in_transit",
      trackingNo: asTrackingNo("JT_W4_BILL_01"), pickupRetryCount: 0, pickedUpAt: 1_765_000_000_000,
      version: 1, updatedAt: 1_765_000_000_000,
    });
  });
  const bill = (csv: string, now: number) => reconcileDouyinShippingBills(db, { bills: mapDouyinShippingBillRows(parseCsvText(`运单号,费用项,结算金额(元),动账时间\n${csv}`)).bills, nowUtcMs: now });
  await bill("JT_W4_BILL_01,配送费（预扣）,3.50,2026-12-10 10:00:00\n", 1_765_000_000_000);
  await bill("JT_W4_BILL_01,配送费（预扣）,3.50,2026-12-10 10:00:00\nJT_W4_BILL_01,配送费,0.43,2026-12-11 10:00:00\n", 1_765_086_400_000);
  assert.equal((await db.get<any>(COLLECTIONS.SHIPMENTS, shipmentId("pkg_w4_bill")))?.shippingCostFen, 393);
  assert.deepEqual(
    ["https://evil-tenant.tcloudbaseapp.com", "chrome-extension://abcdefghijklmnopabcdefghijklmnop", "https://cloud1-d8g0zdtwsc86f0ed8.tcloudbaseapp.com"].map((o) => isAllowedDevOrigin(o)),
    [false, false, true],
  );
  await withEnv({ dom: true }, async () => {
    STATE.csvOrderRows = [{ externalOrderId: "6990000000000000001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" }];
    STATE.csvZeroRefund = true;
    let commitCalls = 0, release!: () => void;
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      if (JSON.parse(String(init?.body ?? "{}")).action === "admin.commitDouyinCsv") commitCalls++;
      return jsonResp({ ok: true, data: { valid: false, blockingErrors: ["测试预检拦截"] } });
    }) as typeof fetch;
    await assert.rejects(() => commitCsvStep12(), /测试预检拦截/);
    assert.equal(commitCalls, 0);
    const gate = new Promise<void>((r) => { release = r; });
    globalThis.fetch = (async () => { await gate; return jsonResp({ ok: true, data: { weavers: [{ _id: "usr_leak" }], openTicketsCount: 9 } }); }) as typeof fetch;
    const inflight = coreMod.refreshOverview();
    await performAdminLogout(); release(); await inflight;
    assert.deepEqual([STATE.overview, STATE.adminToken], [null, ""]);
  });
});

test("Interrogate regression: btnSaveAllCfg/btnSaveEntityCfg invoke admin.updateSettings once and lightbox disables approve on defect chips", async () => {
  await withEnv({ dom: true }, async (dom) => {
    const actions: string[] = [];
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      actions.push(body.action);
      if (body.action === "admin.updateSettings") return jsonResp({ ok: true, data: { snapshot: { entity: { solePropMonthlyCeilingFen: 10_000_000 }, warehouse: { returnAddr: "杭州市" } } } });
      return jsonResp({ ok: true, data: { weavers: [], packages: [], doudianAddressTodos: [] } });
    }) as typeof fetch;
    const vals: Record<string, string> = {
      cfgDispStart: "09:00", cfgDispEnd: "20:00", cfgRevSla: "4", cfgHorMini: "5", cfgHorDy: "5",
      cfgCancelFree: "6", cfgStallPing: "24", cfgStallReclaim: "12", cfgClearDays: "14",
      cfgSkeinVal: "5", cfgMinSkein: "6", cfgYarnIn: "6", cfgYarnOut: "10", cfgRetAdv: "50",
      cfgRetAddr: "杭州市余杭区收样仓", cfgLegalEntity: "sole_prop", cfgSelfShip: "6",
      cfgTaxWarn: "80000", cfgTaxBrake: "95000", cfgOldMch: "", cfgNewMch: "",
    };
    for (const [k, v] of Object.entries(vals)) dom!.makeEl(k).value = v;
    dom!.makeEl("cfgOpenidRebind").checked = false;
    const mkBtn = (id: string) => ({ id, closest: (s: string) => (s.includes("button") ? { id, closest: () => null, hasAttribute: () => false, getAttributeNames: () => [] } : null) });
    await handleGlobalClick({ target: mkBtn("btnSaveAllCfg") });
    await handleGlobalClick({ target: mkBtn("btnSaveEntityCfg") });
    assert.equal(actions.filter((a) => a === "admin.updateSettings").length, 2);
    for (const id of ["lbBody", "btnLbToggleRef", "btnLbApprove", "lbTitle", "lbChecklist"]) dom!.makeEl(id);
    STATE.tasks = [{ id: "rev_1", done: false, primaryLabel: "通过", rejectChips: ["太松", "歪了"], photos: [{ label: "正面", cap: "正", refTitle: "标", refCap: "参" }] }];
    STATE.selectedId = "rev_1"; STATE.lbTaskId = "rev_1"; STATE.lbPhotoIdx = 0; STATE.rejectChips = new Set(["太松"]);
    renderLightboxContent();
    assert.equal((globalThis as any).document.getElementById("btnLbApprove").disabled, true);
    assert.match((globalThis as any).document.getElementById("btnLbApprove").textContent, /已选 1 项瑕疵/);
  });
});

test("computeDispatchWaveTimeoutMs scales safely for 50-weaver waves and caps at 40 minutes", () => {
  assert.equal(coreMod.computeDispatchWaveTimeoutMs(1), 120_000);
  assert.equal(coreMod.computeDispatchWaveTimeoutMs(0), 120_000);
  assert.equal(coreMod.computeDispatchWaveTimeoutMs(10), 410_000);
  assert.equal(coreMod.computeDispatchWaveTimeoutMs(50), 1_810_000);
  assert.equal(coreMod.computeDispatchWaveTimeoutMs(100), 2_400_000);
});

test("[S-F3, S-F4, S-F5] Admin preview escapes numeric draft fields and mp-weaver yarn/funnel enforce safe fallbacks & address validation", async () => {
  await withEnv({ dom: true }, () => {
    const store = new Map<string, string>();
    const prevLS = (globalThis as any).localStorage;
    (globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
    };
    try {
      store.set(
        "wxtz_prod_draft_v1",
        JSON.stringify({
          prod: {
            craftFeeYuan: "<img src=x onerror=alert(1)>",
            priceYuan: "<script>alert(2)</script>",
            standardMin: "<b>90</b>",
            parts: [{ name: "头部", rounds: [{ r: "R1", text: "短针", sts: "<svg onload=alert(3)>" }] }],
          },
          activeProdKey: "",
          savedAt: Date.now(),
        }),
      );
      assert.equal(consoleMod.restoreProductDraftLocally(), true);
      assert.equal(typeof STATE.prod.craftFeeYuan, "number");
      assert.equal(typeof STATE.prod.priceYuan, "number");
      assert.equal(typeof STATE.prod.parts[0].rounds[0].sts, "number");

      STATE.prod.craftFeeYuan = "<img src=x onerror=1>";
      STATE.prod.priceYuan = "<script>x</script>";
      STATE.previewRole = "weaver";
      const weaverHtml = renderPhonePreviewHtml();
      assert.equal(weaverHtml.includes("<img"), false);
      assert.equal(weaverHtml.includes("&lt;img"), true);

      STATE.previewRole = "buyer";
      STATE.prod.isZeroProfitSku = true;
      const buyerHtml = renderPhonePreviewHtml();
      assert.equal(buyerHtml.includes("<script>"), false);
      assert.equal(buyerHtml.includes("&lt;script&gt;"), true);
    } finally {
      (globalThis as any).localStorage = prevLS;
    }
  });

  let mpHooksReady = false;
  if (!mpHooksReady) {
    mpHooksReady = true;
    registerHooks({
      resolve(spec, ctx, next) {
        const ts = spec.startsWith(".") && !path.extname(spec) && ctx.parentURL
          ? path.resolve(path.dirname(fileURLToPath(ctx.parentURL)), `${spec}.ts`)
          : "";
        return ts && fs.existsSync(ts) ? next(pathToFileURL(ts).href, ctx) : next(spec, ctx);
      },
    });
  }
  const uploadedPaths: string[] = [];
  const loadMp = async (rel: string, callFn: (data: Record<string, unknown>) => Promise<{ result: unknown }>, seq: number) => {
    const prevWx = (globalThis as Record<string, unknown>).wx;
    const prevPage = (globalThis as Record<string, unknown>).Page;
    const prevGetApp = (globalThis as Record<string, unknown>).getApp;
    let inst: Record<string, any> | null = null;
    (globalThis as Record<string, unknown>).getApp = () => ({ globalData: {} });
    (globalThis as Record<string, unknown>).wx = {
      cloud: {
        callFunction: (a: { data: Record<string, unknown> }) => callFn(a.data),
        uploadFile: async (a: { cloudPath: string }) => { uploadedPaths.push(a.cloudPath); return { fileID: `cloud://test/${a.cloudPath}` }; },
      },
      chooseMedia: async () => ({ tempFiles: [{ tempFilePath: "/tmp/p.jpg" }] }),
      setTabBarBadge() {}, removeTabBarBadge() {}, showToast() {},
    };
    (globalThis as Record<string, unknown>).Page = (def: Record<string, any>) => {
      inst = { ...def, data: structuredClone(def.data ?? {}) };
      inst.setData = (p: Record<string, unknown>) => { Object.assign(inst!.data, p); };
    };
    await import(`${pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), rel)).href}?w4=${seq}`);
    if (!inst) throw new Error(`Page did not register: ${rel}`);
    const page: Record<string, any> = inst;
    return {
      page,
      restore() {
        if (prevWx === undefined) delete (globalThis as Record<string, unknown>).wx; else (globalThis as Record<string, unknown>).wx = prevWx;
        if (prevPage === undefined) delete (globalThis as Record<string, unknown>).Page; else (globalThis as Record<string, unknown>).Page = prevPage;
        if (prevGetApp === undefined) delete (globalThis as Record<string, unknown>).getApp; else (globalThis as Record<string, unknown>).getApp = prevGetApp;
      },
    };
  };

  let dashData: Record<string, unknown> = { user: { _id: "usr_w4_uid" }, defaultAddress: { _id: "addr_fb_01", province: "浙江省", city: "杭州市" }, yarnSummary: { redeemableSkeins: 3, minShipSkeins: 3 }, baseYarns: [], packages: [], yarnClaims: [] };
  const yarnRt = await loadMp("../../../mp-weaver/pages/yarn/index.ts", async () => ({ result: { ok: true, data: dashData } }), 1);
  try {
    await yarnRt.page.loadYarnState({ useCache: false });
    assert.equal(yarnRt.page.data.defaultSendAddrId, "addr_fb_01");
    dashData = { ...dashData, user: { _id: "usr_w4_uid", defaultSendAddrId: "addr_user_02" } };
    await yarnRt.page.loadYarnState({ useCache: false });
    assert.equal(yarnRt.page.data.defaultSendAddrId, "addr_user_02");
  } finally {
    yarnRt.restore();
  }

  const funnelRt = await loadMp("../../../mp-weaver/pages/funnel/index.ts", async () => ({ result: { ok: true, data: { user: { _id: "usr_secret_uid_99" } } } }), 2);
  try {
    await funnelRt.page.onUploadPortfolio();
    await funnelRt.page.onPickTrialPhoto({ currentTarget: { dataset: { slot: "front" } } });
    assert.equal(uploadedPaths.length, 2);
    assert.match(uploadedPaths[0]!, /^funnel-portfolio\/p-/);
    assert.match(uploadedPaths[1]!, /^funnel-trial\/front-/);
    assert.equal(uploadedPaths.some((p) => p.includes("usr_secret_uid_99")), false);

    funnelRt.page.setData({ contactName: "林芳", contactPhone: "13800138000", addrDetail: "1234" });
    assert.equal(funnelRt.page._validateCurrentAddr(1).ok, false);
    funnelRt.page.setData({ contactName: "林*芳", addrDetail: "文三路 88 号" });
    assert.equal(funnelRt.page._validateCurrentAddr(1).ok, false);
    funnelRt.page.setData({ contactName: "林芳", addrDetail: "文三路<88>号" });
    assert.equal(funnelRt.page._validateCurrentAddr(1).ok, false);
    funnelRt.page.setData({ contactName: "林芳", addrDetail: "文三路 88 号" });
    assert.equal(funnelRt.page._validateCurrentAddr(1).ok, true);
  } finally {
    funnelRt.restore();
  }
});

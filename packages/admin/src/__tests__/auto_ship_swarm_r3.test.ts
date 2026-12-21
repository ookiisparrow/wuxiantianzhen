import test from "node:test";
import assert from "node:assert/strict";
import { InMemoryDb, createMockExternalPorts, dispatchCloudAction, shipmentId, signAdminJwt } from "@wxtz/cloud";
import { COLLECTIONS, ZERO_FEN, asOrderId, asPackageId, asSkuCode, asTrackingNo,
} from "@wxtz/shared";

const [csvMod, coreMod, viewsMod, consoleMod] = await Promise.all([
  "../sharedDoudianCsvParse.js", "../f3b3Core.js", "../f3b3Views.js", "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const {
  classifyRefundStatus, mapDouyinOrderRows, mapDouyinParcelCenterRows, mapDouyinRefundRows, parseCsvText,
} = csvMod;
const { STATE, callAdmin, resetSensitiveAdminState } = coreMod;
const {
  isPackageEligibleForManualHold, renderAll, renderCoolingModalBody, renderWorkstationExceptionActions,
} = viewsMod;
const {
  chunkBillsByTrackingNo, commitCsvStep12, commitCsvStep4, handleGlobalClick,
} = consoleMod;

const SECRET = "wxtz-admin-r3-test-secret-2026-min32chars";
const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_123";
const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

function installTestDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const cls = new Set<string>();
    const el: any = {
      id, innerHTML: "", textContent: "", value: "", disabled: false, readOnly: false, checked: false,
      className: "", open: false, style: {}, tagName: "DIV", type: "", title: "", outerHTML: "",
      setAttribute() {}, addEventListener() {},
      classList: {
        add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c), contains: (c: string) => cls.has(c),
        toggle: (c: string, f?: boolean) => (f === undefined ? (cls.has(c) ? cls.delete(c) : cls.add(c)) : f ? cls.add(c) : cls.delete(c)),
      },
      contains: () => false, focus: () => {}, close() { this.open = false; }, showModal() { this.open = true; },
      remove: () => els.delete(id), querySelector: () => null,
      ...extra,
    };
    return els.set(id, el), el;
  };
  for (const id of [
    "appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn",
    "confirmModal", "cfmTitle", "cfmDesc", "cfmDetails", "btnCfmOk",
    "coolingModal", "coolTitle", "coolingList",
    "spotlightModal", "spotlightInput", "spotlightBody",
    "selfCheckModal", "selfCheckModalBody", "btnSelfCheckRerunFull",
    "authModal", "authModalBody",
  ]) {
    makeEl(id);
  }
  const prevDoc = (globalThis as any).document;
  const prevHtmlEl = (globalThis as any).HTMLElement;
  const origC = URL.createObjectURL, origR = URL.revokeObjectURL;
  class MockHTMLElement {}
  (globalThis as any).HTMLElement = MockHTMLElement;
  (globalThis as any).document = {
    body: makeEl("body"), activeElement: null, hidden: false,
    addEventListener: () => {}, querySelectorAll: () => [],
    getElementById: (id: string) => els.get(id) ?? null,
    createElement: (t: string) => ({ tagName: t.toUpperCase(), click() {}, remove() {}, style: {} }),
  };
  URL.createObjectURL = () => "blob:mock-r3-xlsx";
  URL.revokeObjectURL = () => {};
  return {
    els, makeEl,
    appRoot: els.get("appRoot"),
    toastText: els.get("toastText"),
    confirmModal: els.get("confirmModal"),
    coolingModal: els.get("coolingModal"),
    spotlightModal: els.get("spotlightModal"),
    selfCheckModal: els.get("selfCheckModal"),
    restore() {
      (globalThis as any).document = prevDoc;
      (globalThis as any).HTMLElement = prevHtmlEl;
      URL.createObjectURL = origC;
      URL.revokeObjectURL = origR;
    },
  };
}

function clickButton(opts: { id?: string; attrs?: Record<string, string> }) {
  const attrs = opts.attrs ?? {};
  const btn = {
    id: opts.id ?? "",
    closest: () => null,
    hasAttribute: (k: string) => Object.prototype.hasOwnProperty.call(attrs, k),
    getAttribute: (k: string) => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
    getAttributeNames: () => Object.keys(attrs),
  };
  return handleGlobalClick({ target: { closest: (sel: string) => (sel.includes("button") ? btn : null) } });
}

test("R3 M1-05: browser CSV parser aligns with @wxtz/shared on parentExternalOrderId, risk tags, status filters & refund stages", () => {
  const ordCsv = [
    "主订单编号,子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号,承诺发货时间,买家留言,订单标签,订单状态,售后状态,是否修改过地址",
    "6950000000000010900,6950000000000010901,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001,2026-12-15 18:00:00,请加急打包,修改地址;平台风控,备货中,,是",
    "6950000000000010900,6950000000000010902,TZ-PAPA-01,1,58.00,浙江省,杭州市,林*,138****0001,2026-12-15 18:00:00,,拦截,备货中,,否",
    "6950000000000010900,6950000000000010903,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001,,,,已关闭,,否",
    "6950000000000010900,6950000000000010904,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001,,,,备货中,退款成功,否",
    "合计,,,,232.00,,,,,,,,,,",
  ].join("\r\n");
  const ord = mapDouyinOrderRows(parseCsvText(ordCsv));
  assert.deepEqual(ord.errors, []);
  assert.equal(ord.rows.length, 2);
  assert.equal(ord.rows[0]!.parentExternalOrderId, "6950000000000010900");
  assert.equal(ord.rows[0]!.buyerNote, "请加急打包");
  assert.equal(ord.rows[0]!.promisedShipDeadlineAt, Date.UTC(2026, 11, 15, 10, 0, 0));
  assert.ok(ord.rows[0]!.doudianRiskTags?.includes("已改地址"));
  assert.ok(ord.rows[0]!.doudianRiskTags?.includes("平台风控/拦截"));
  assert.ok(ord.rows[1]!.doudianRiskTags?.includes("平台风控/拦截"));

  const refCsv = [
    "主订单编号,子订单编号,售后状态,退货物流单号,售后原因",
    "6950000000000020900,6950000000000020901,商家已拒绝,,已开工拒退",
    "6950000000000020900,6950000000000020902,退款失败,,银行卡异常",
    "6950000000000020900,6950000000000020903,拦截中,YD7788001,拦截退回",
    "6950000000000020900,6950000000000020904,待审核,,申请退款",
    "6950000000000020900,6950000000000020905,待处理,,申请退款",
    "6950000000000020900,6950000000000020906,待仲裁,,平台仲裁",
    "6950000000000020900,6950000000000020907,平台已拒绝,,判责支持商家",
    "6950000000000030900,6950000000000030901,售后关闭,,买家撤回",
    "6950000000000020900,6950000000000020900,售后关闭,,父单旧关闭记录",
  ].join("\r\n");
  const ref = mapDouyinRefundRows(parseCsvText(refCsv));
  assert.deepEqual(ref.errors, []);
  assert.equal(ref.rows.length, 6);
  const byId = new Map<string, any>(ref.rows.map((r: any) => [r.externalOrderId, r]));
  assert.deepEqual(byId.get("6950000000000020901"), {
    externalOrderId: "6950000000000020901", parentExternalOrderId: "6950000000000020900",
    refundStatus: "refunding", stage: "pending_review", reason: "已开工拒退",
  });
  assert.equal(byId.get("6950000000000020902")?.refundStatus, "refunding");
  assert.equal(byId.get("6950000000000020903")?.returnTrackingNo, "YD7788001");
  assert.equal(byId.get("6950000000000020904")?.stage, "pending_review");
  assert.equal(byId.get("6950000000000020905")?.stage, "pending_review");
  assert.equal(byId.get("6950000000000020906")?.stage, "confirmed");
  assert.equal(classifyRefundStatus("商家已拒绝").kind, "active");
  assert.equal(classifyRefundStatus("平台已拒绝").kind, "closed");
  // Parent 20900 has active children, so closed parent 20900 must NOT appear in closedRefundExternalIds
  assert.deepEqual(ref.closedRefundExternalIds, ["6950000000000020907", "6950000000000030901"]);

  // Parcel center also extracts parentExternalOrderId
  const pc = mapDouyinParcelCenterRows(parseCsvText("主订单编号,子订单编号,运单号,物流商\r\n6950000000000040900,6950000000000040901,YD99001122,韵达快递\r\n"));
  assert.equal(pc.rows[0]?.parentExternalOrderId, "6950000000000040900");
});

test("R3 M1-05: commitCsvStep12 commits ALL refund chunks BEFORE order chunks and indexes parentExternalOrderId", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  const commitCalls: Array<{ orderCount: number; refundCount: number; closedCount: number; refundExtIds: string[] }> = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    // 260 orders (2 chunks) + 260 refunds (2 chunks); order #255 shares parentExternalOrderId "P_SHARED_999" with refund #259
    STATE.csvOrderRows = Array.from({ length: 260 }, (_, i) => ({
      externalOrderId: `69510000000000${String(i).padStart(5, "0")}`,
      ...(i === 255 ? { parentExternalOrderId: "P_SHARED_999" } : {}),
      skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001",
    }));
    STATE.csvRefundRows = Array.from({ length: 260 }, (_, i) => ({
      externalOrderId: `69520000000000${String(i).padStart(5, "0")}`,
      ...(i === 259 ? { parentExternalOrderId: "P_SHARED_999" } : {}),
      refundStatus: "refunding", stage: "pending_review",
    }));
    STATE.csvClosedRefundExternalIds = ["6953000000000000001"];

    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.action === "admin.previewDouyinCsv") return jsonResp({ ok: true, data: { valid: true, validOrderCount: req.payload.orderRows?.length ?? 0 } });
      if (req.action === "admin.commitDouyinCsv") {
        commitCalls.push({
          orderCount: (req.payload.orderRows || []).length,
          refundCount: (req.payload.refundRows || []).length,
          closedCount: (req.payload.closedRefundExternalIds || []).length,
          refundExtIds: (req.payload.refundRows || []).map((r: any) => r.externalOrderId),
        });
        return jsonResp({ ok: true, data: { createdPackages: (req.payload.orderRows || []).length, mergedOrders: 0, cancelledPreMake: 0 } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await commitCsvStep12();

    // 2 refund chunks FIRST, then 2 order chunks, then 1 closed chunk
    assert.equal(commitCalls.length, 5);
    assert.deepEqual([commitCalls[0]!.orderCount, commitCalls[0]!.refundCount], [0, 250]);
    assert.deepEqual([commitCalls[1]!.orderCount, commitCalls[1]!.refundCount], [0, 10]);
    assert.equal(commitCalls[2]!.orderCount, 250);
    assert.equal(commitCalls[3]!.orderCount, 10);
    // Chunk 2 of orders (index 250..259) must include the refund matched via parentExternalOrderId "P_SHARED_999"
    assert.ok(commitCalls[3]!.refundExtIds.includes("6952000000000000259"));
    assert.deepEqual([commitCalls[4]!.orderCount, commitCalls[4]!.closedCount], [0, 1]);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});

test("R3 M7-01 & M8-05: Admin callAdmin setAlertWebhook & holdPackage integrate end-to-end with router", async () => {
  const db = new InMemoryDb(), ports = createMockExternalPorts(), now = 1_765_000_000_000;
  const origEnvWh = process.env.WXTZ_ALERT_WEBHOOK_URL;
  const origFetch = globalThis.fetch;
  delete process.env.WXTZ_ALERT_WEBHOOK_URL;
  try {
    const tok = signAdminJwt({ sub: "usr_admin_r3", role: "admin", exp: now + 600_000 }, SECRET);
    STATE.endpointUrl = "https://wxtz.example/wxtz-api";
    STATE.adminToken = tok;
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const b = JSON.parse(String(init?.body ?? "{}"));
      const res = await dispatchCloudAction({ db, ports, adminJwtSecret: SECRET, adminToken: b.adminToken, nowUtcMs: now }, b.action, b.payload ?? {});
      return jsonResp(res);
    }) as typeof fetch;

    const saved = await callAdmin("admin.setAlertWebhook", { url: "https://open.feishu.cn/open-apis/bot/v2/hook/secret-r3-tok", enabled: true });
    assert.equal(saved.source, "db");
    assert.equal(saved.hasUrl, true);
    assert.equal(saved.enabled, true);
    const toggled = await callAdmin("admin.setAlertWebhook", { enabled: false });
    assert.equal(toggled.enabled, false);
    const cleared = await callAdmin("admin.setAlertWebhook", { url: "" });
    assert.equal(cleared.source, "none");
    assert.equal(cleared.hasUrl, false);

    await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_1"), channel: "douyin_online", skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
    await db.insert(COLLECTIONS.ORDERS, { _id: asOrderId("ord_2"), channel: "douyin_online", skuCode: asSkuCode("TZ-SASA-01"), qty: 1, totalPaidFen: ZERO_FEN, buyerShipFeeFen: ZERO_FEN, status: "paid", createdAt: now, updatedAt: now });
    await db.insert(COLLECTIONS.ORDER_PACKAGES, {
      _id: asPackageId("pkg_r3_hold_1"), channel: "douyin_online", poolTarget: "live", status: "ready_to_ship", reviewMode: "required", isReadyStockReuse: false,
      orderIds: [asOrderId("ord_1")], externalOrderIds: ["695500001"], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [], totalMin: 90, attemptCount: 1, dispatchableAt: now, dueAt: now + 86_400_000, version: 1, updatedAt: now,
    });
    await db.insert(COLLECTIONS.ORDER_PACKAGES, {
      _id: asPackageId("pkg_r3_hold_sched"), channel: "douyin_online", poolTarget: "live", status: "ready_to_ship", reviewMode: "required", isReadyStockReuse: false,
      orderIds: [asOrderId("ord_2")], externalOrderIds: ["695500002"], buyerProvince: "浙江省", buyerCity: "杭州市", itemsSnapshot: [], totalMin: 90, attemptCount: 1, dispatchableAt: now, dueAt: now + 86_400_000, version: 1, updatedAt: now,
    });
    await db.insert(COLLECTIONS.SHIPMENTS, {
      _id: shipmentId("pkg_r3_hold_sched"), packageId: asPackageId("pkg_r3_hold_sched"), fulfillMode: "douyin_online", status: "pickup_scheduled",
      trackingNo: asTrackingNo("YD8899001"), pickupRetryCount: 0, version: 1, updatedAt: now,
    });

    const held = await callAdmin("admin.holdPackage", { packageId: "pkg_r3_hold_1", reason: "买家协商改期" });
    assert.equal(held.package.status, "manual_hold");
    await assert.rejects(() => callAdmin("admin.holdPackage", { packageId: "pkg_r3_hold_sched", reason: "已约快递" }), /INVALID_STATE_TRANSITION/);
  } finally {
    globalThis.fetch = origFetch;
    STATE.endpointUrl = "";
    STATE.adminToken = "";
    resetSensitiveAdminState();
    if (origEnvWh === undefined) delete process.env.WXTZ_ALERT_WEBHOOK_URL; else process.env.WXTZ_ALERT_WEBHOOK_URL = origEnvWh;
  }
});

test("R3 M7-01: webhook save, clear & toggle sync to cloud admin.setAlertWebhook and render cloud status indicator", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  const cloudWebhookCalls: any[] = [];
  const wsCalls: any[] = [];
  let cloudState = { enabled: false, hasUrl: false, maskedUrl: "", source: "none" };
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "settings";
    STATE.settingsSection = "auto";
    STATE.wsOnline = true;
    STATE.settings = { alertWebhook: { ...cloudState } };
    STATE.wsSnapshot = { running: false, config: { alertWebhookEnabled: true, hasAlertWebhook: false, alertWebhookMasked: "" }, exceptions: [] };

    renderAll();
    assert.match(dom.appRoot.innerHTML, /id="cloudAlertWebhookStatus"/);
    assert.match(dom.appRoot.innerHTML, /云端未配置（none）/);

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/api/workstation/config")) {
        wsCalls.push(body);
        STATE.wsSnapshot.config = {
          ...STATE.wsSnapshot.config,
          ...(body.alertWebhookEnabled !== undefined ? { alertWebhookEnabled: body.alertWebhookEnabled } : {}),
          ...(body.alertWebhookUrl !== undefined ? { hasAlertWebhook: Boolean(body.alertWebhookUrl), alertWebhookMasked: body.alertWebhookUrl ? "https://open.feishu.cn/...***" : "" } : {}),
        };
        return jsonResp({ ok: true, data: { snapshot: STATE.wsSnapshot } });
      }
      if (body.action === "admin.setAlertWebhook") {
        cloudWebhookCalls.push(body.payload);
        if (body.payload.url === "") cloudState = { enabled: false, hasUrl: false, maskedUrl: "", source: "none" };
        else {
          if (body.payload.url) cloudState = { ...cloudState, hasUrl: true, maskedUrl: "https://open.feishu.cn/...***", source: "db" };
          if (body.payload.enabled !== undefined) cloudState = { ...cloudState, enabled: body.payload.enabled };
        }
        return jsonResp({ ok: true, data: { ...cloudState } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    const inp = dom.makeEl("inpWsAlertWebhook");
    inp.value = "https://open.feishu.cn/open-apis/bot/v2/hook/r3-sync";
    await clickButton({ id: "btnSaveAlertWebhook" });
    assert.deepEqual(cloudWebhookCalls[0], { url: "https://open.feishu.cn/open-apis/bot/v2/hook/r3-sync", enabled: true });
    assert.match(dom.appRoot.innerHTML, /云端已同步（db）/);
    assert.match(dom.appRoot.innerHTML, /https:\/\/open\.feishu\.cn\/\.\.\.\*\*\*/);

    await clickButton({ attrs: { "data-ws-bool": "alertWebhookEnabled", "aria-checked": "true" } });
    assert.deepEqual(cloudWebhookCalls[1], { enabled: false });
    assert.match(dom.appRoot.innerHTML, /云端已关闭（db）/);

    await clickButton({ id: "btnClearAlertWebhook" });
    assert.deepEqual(cloudWebhookCalls[2], { url: "" });
    assert.match(dom.appRoot.innerHTML, /云端未配置（none）/);
    assert.equal(wsCalls.length, 3);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("R3 M8-03: chunkBillsByTrackingNo and commitCsvStep4 never split same trackingNo across chunk boundaries", async () => {
  const bills: Array<{ trackingNo: string; totalCostFen: number; billKey: string }> = [];
  bills.push({ trackingNo: "TRK_INTERLEAVED", totalCostFen: 350, billKey: "k_int_1" });
  for (let i = 0; i < 248; i++) {
    bills.push({ trackingNo: `TRK_${i}`, totalCostFen: 300, billKey: `k_${i}` });
  }
  // Straddles the 250-row boundary
  bills.push({ trackingNo: "TRK_BOUNDARY", totalCostFen: 400, billKey: "k_b_1" });
  bills.push({ trackingNo: "TRK_BOUNDARY", totalCostFen: -50, billKey: "k_b_2" });
  bills.push({ trackingNo: "TRK_BOUNDARY", totalCostFen: 25, billKey: "k_b_3" });
  bills.push({ trackingNo: "TRK_INTERLEAVED", totalCostFen: -30, billKey: "k_int_2" });

  const chunks = chunkBillsByTrackingNo(bills, 250);
  assert.equal(chunks.length, 2);
  assert.equal(chunks.reduce((s: number, c: any[]) => s + c.length, 0), bills.length);

  // Verify every trackingNo appears in strictly ONE chunk
  const seenInChunk = new Map<string, number>();
  chunks.forEach((chunk: any[], idx: number) => {
    for (const row of chunk) {
      const prev = seenInChunk.get(row.trackingNo);
      assert.ok(prev === undefined || prev === idx, `trackingNo ${row.trackingNo} was split across chunks ${prev} and ${idx}`);
      seenInChunk.set(row.trackingNo, idx);
    }
  });

  // Verify commitCsvStep4 uses chunkBillsByTrackingNo
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  const sentChunks: any[][] = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.csvBills = bills;
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.action === "admin.reconcileDouyinShippingBills") {
        sentChunks.push(body.payload.bills);
        return jsonResp({ ok: true, data: { updatedCount: body.payload.bills.length, notFoundTrackingNos: [], casConflictTrackingNos: [] } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;
    await commitCsvStep4();
    assert.equal(sentChunks.length, 2);
    const boundaryCounts = sentChunks.map((c) => c.filter((r) => r.trackingNo === "TRK_BOUNDARY").length);
    assert.deepEqual(boundaryCounts.filter((n) => n > 0), [3]);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});

test("R3 M8-04: Settings -> Auto exposes all 7 workstation fields, dynamic schedule text, validation & WS live sync", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  const wsConfigPayloads: any[] = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.wsOnline = true;
    STATE.settings = { doudian: { shipPolicy: "dual", presaleCoolMin: 120, spotCoolMin: 30 } };
    STATE.wsSnapshot = {
      running: false,
      config: {
        autopilotEnabled: true,
        primaryCarrier: "极兔速递",
        fallbackCarrier: "顺丰速运",
        maxFreightFen: 750,
        reconcileTimeCst: "09:10",
        morningDispatchTimeCst: "11:00",
        dispatchTimeCst: "16:20",
        enableAutoStockCruise: false,
      },
      exceptions: [],
    };

    // 1. Dynamic schedule text in Inbox banner
    STATE.tab = "inbox";
    renderAll();
    assert.match(dom.appRoot.innerHTML, /下次发件 <strong>11:00 \/ 16:20<\/strong>/);

    // 2. Dynamic schedule text & all 7 fields in Settings -> Auto
    STATE.tab = "settings";
    STATE.settingsSection = "auto";
    renderAll();
    const html = dom.appRoot.innerHTML;
    assert.match(html, /11:00 和 16:20/);
    assert.match(html, /仅 16:20/);
    for (const id of [
      "cfgWsPrimaryCarrier", "cfgWsFallbackCarrier", "cfgWsMaxFreightYuan",
      "cfgWsReconcileTime", "cfgWsMorningDispatchTime", "cfgWsDispatchTime", "btnSaveWsAutoCfg",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `Missing #${id}`);
    }
    assert.match(html, /aria-checked="false"[^>]*data-ws-bool="enableAutoStockCruise"/);

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.endsWith("/api/workstation/config")) {
        wsConfigPayloads.push(body);
        STATE.wsSnapshot.config = { ...STATE.wsSnapshot.config, ...body };
        return jsonResp({ ok: true, data: { snapshot: STATE.wsSnapshot } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    dom.makeEl("cfgWsPrimaryCarrier").value = "中通快递";
    dom.makeEl("cfgWsFallbackCarrier").value = "韵达快递";
    dom.makeEl("cfgWsMaxFreightYuan").value = "8.5";
    dom.makeEl("cfgWsReconcileTime").value = "08:45";
    dom.makeEl("cfgWsMorningDispatchTime").value = "10:15";
    dom.makeEl("cfgWsDispatchTime").value = "15:45";

    await clickButton({ id: "btnSaveWsAutoCfg" });
    assert.deepEqual(wsConfigPayloads[0], {
      primaryCarrier: "中通快递",
      fallbackCarrier: "韵达快递",
      maxFreightFen: 850,
      reconcileTimeCst: "08:45",
      morningDispatchTimeCst: "10:15",
      dispatchTimeCst: "15:45",
    });
    assert.match(dom.appRoot.innerHTML, /10:15 和 15:45/);

    // Invalid afternoon <= morning rejected cleanly
    dom.makeEl("cfgWsMorningDispatchTime").value = "16:00";
    dom.makeEl("cfgWsDispatchTime").value = "15:00";
    await clickButton({ id: "btnSaveWsAutoCfg" });
    assert.equal(wsConfigPayloads.length, 1);
    assert.match(dom.toastText.textContent, /下午发件钟点必须晚于上午发件钟点/);

    // Toggle enableAutoStockCruise
    await clickButton({ attrs: { "data-ws-bool": "enableAutoStockCruise", "aria-checked": "false" } });
    assert.deepEqual(wsConfigPayloads[1], { enableAutoStockCruise: true });
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

test("R3 M8-05: 暂挂防自动发件 button renders only for eligible unshipped packages and calls admin.holdPackage after confirm", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  const adminCalls: Array<{ action: string; payload: any }> = [];
  try {
    assert.equal(isPackageEligibleForManualHold({ _id: "p1", status: "ready_to_ship" }), true);
    assert.equal(isPackageEligibleForManualHold({ _id: "p2", status: "making" }), true);
    assert.equal(isPackageEligibleForManualHold({ _id: "p3", status: "manual_hold" }), false);
    assert.equal(isPackageEligibleForManualHold({ _id: "p4", status: "ready_to_ship", shipmentStatus: "pickup_scheduled" }), false);
    assert.equal(isPackageEligibleForManualHold({ _id: "p5", status: "shipped", shipmentStatus: "in_transit" }), false);
    assert.equal(isPackageEligibleForManualHold({ _id: "p6", status: "signed", shipmentStatus: "signed" }), false);
    assert.equal(isPackageEligibleForManualHold({ _id: "p7", status: "cancelled_full" }), false);

    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "csv";
    STATE.overview = {
      readyPackages: [
        { _id: "pkg_elig_1", status: "ready_to_ship", externalOrderIds: ["69580001"], itemsSnapshot: [{ skuCode: "TZ-SASA-01", qty: 1 }] },
        { _id: "pkg_already_hold", status: "manual_hold", externalOrderIds: ["69580002"], itemsSnapshot: [] },
        { _id: "pkg_sched", status: "ready_to_ship", shipmentStatus: "pickup_scheduled", externalOrderIds: ["69580003"], itemsSnapshot: [] },
      ],
      coolingOrders: [
        { packageId: "pkg_cool_hold", externalOrderIds: ["69580004"], skuSummary: "TZ-SASA-01×1", channel: "douyin_online", remainMin: 25 },
      ],
    };

    renderAll();
    assert.match(dom.appRoot.innerHTML, /data-hold-pkg="pkg_elig_1"[^>]*>暂挂防自动发件<\/button>/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /data-hold-pkg="pkg_already_hold"/);
    assert.doesNotMatch(dom.appRoot.innerHTML, /data-hold-pkg="pkg_sched"/);

    renderCoolingModalBody();
    assert.match(dom.els.get("coolingList").innerHTML, /data-hold-pkg="pkg_cool_hold"[^>]*>暂挂防自动发件<\/button>/);

    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      adminCalls.push({ action: body.action, payload: body.payload });
      return jsonResp({ ok: true, data: body.action === "admin.holdPackage" ? { package: { _id: body.payload.packageId, status: "manual_hold" } } : {} });
    }) as typeof fetch;

    await clickButton({ attrs: { "data-hold-pkg": "pkg_elig_1" } });
    assert.equal(dom.confirmModal.open, true);
    assert.equal(adminCalls.length, 0);

    await clickButton({ id: "btnCfmOk" });
    assert.equal(dom.confirmModal.open, false);
    assert.equal(adminCalls[0]?.action, "admin.holdPackage");
    assert.equal(adminCalls[0]?.payload?.packageId, "pkg_elig_1");
    assert.equal(adminCalls[1]?.action, "admin.overview");
    assert.match(dom.toastText.textContent, /已暂挂防自动发件/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }
});

test("R3 M8-06: all 13 WorkstationExceptionCard kinds render dedicated 1-click actions and dispatch cleanly", async () => {
  const prevFetch = globalThis.fetch;
  const dom = installTestDom();
  const wsCalls: Array<{ path: string; body: any }> = [];
  const adminCalls: Array<{ action: string; payload: any }> = [];
  const all13Cards = [
    { id: "e1", kind: "auth_expired", severity: "critical", title: "登录过期", detail: "请重登" },
    { id: "e2", kind: "captcha", severity: "critical", title: "安全验证", detail: "请过滑块" },
    { id: "e3", kind: "making_refund_alert", severity: "critical", externalOrderId: "69590001", title: "高危制作中退单", detail: "严防误同意" },
    { id: "e4", kind: "dispatch_blocked", severity: "warn", weaverId: "usr_w_blk", title: "发件受阻", detail: "地址异常" },
    { id: "e5", kind: "dispatch_ready", severity: "warn", title: "发件已就绪", detail: "等你确认" },
    { id: "e6", kind: "awaiting_confirm", severity: "warn", weaverId: "usr_w_cfm", title: "已填好单", detail: "等你确认" },
    { id: "e7", kind: "freight_over_limit", severity: "warn", weaverId: "usr_w_fr", suggestedFreightFen: 880, title: "运费超限", detail: "¥8.80" },
    { id: "e8", kind: "dispatch_wal_stuck", severity: "critical", weaverId: "usr_w_wal", orderIds: ["69590002"], title: "状态未确认", detail: "需核实" },
    { id: "e9", kind: "daily_slot_exhausted", severity: "critical", sourcePhase: "dispatching", title: "当日停跑", detail: "连续失败" },
    { id: "e10", kind: "stock_mismatch", severity: "warn", title: "库存未对齐", detail: "请核对" },
    { id: "e11", kind: "listing_fallback", severity: "warn", title: "建品降级", detail: "改用 xlsx" },
    { id: "e12", kind: "tax_redline", severity: "critical", title: "免税红线", detail: "已触发刹车" },
    { id: "e13", kind: "system_error", severity: "warn", title: "系统异常", detail: "任务受阻" },
  ] as const;

  const expectedAttrByKind: Record<string, RegExp> = {
    auth_expired: /data-ws-action="resume-risk-pause"/,
    captcha: /data-ws-action="resume-risk-pause"/,
    making_refund_alert: /data-open-aftersales/,
    dispatch_blocked: /data-ws-retry-weaver="usr_w_blk"/,
    dispatch_ready: /data-confirm-ready-wave="1"[^>]*data-wave="dispatch_all"/,
    awaiting_confirm: /data-ws-confirm-weaver="usr_w_cfm"/,
    freight_over_limit: /data-ws-freight-weaver="usr_w_fr"/,
    dispatch_wal_stuck: /data-ws-wal-resolve="usr_w_wal"/,
    daily_slot_exhausted: /data-wave="dispatch_all"/,
    stock_mismatch: /data-open-safestock/,
    listing_fallback: /data-ws-download-xlsx="product"/,
    tax_redline: /data-settings-sec="more"/,
    system_error: /data-ws-run-selfcheck="full"/,
  };

  try {
    for (const card of all13Cards) {
      const actionHtml = renderWorkstationExceptionActions(card);
      assert.match(actionHtml, expectedAttrByKind[card.kind]!, `Exception kind ${card.kind} missing expected dedicated action`);
    }

    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.tab = "inbox";
    STATE.wsOnline = true;
    STATE.wsSnapshot = { running: false, config: { autopilotEnabled: true }, exceptions: [...all13Cards] };
    renderAll();
    const stackHtml = dom.appRoot.innerHTML;
    for (const card of all13Cards) {
      assert.match(stackHtml, expectedAttrByKind[card.kind]!, `Rendered inbox missing dedicated button for ${card.kind}`);
    }

    globalThis.fetch = (async (u: any, init?: RequestInit) => {
      const url = String(u), body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.includes("/api/workstation/")) {
        const pathname = new URL(url).pathname;
        wsCalls.push({ path: pathname, body });
        if (pathname === "/api/workstation/dispatch") return jsonResp({ ok: true, data: { dispatchedWeavers: 2, capturedWaybills: 2, blockedExceptions: 0 } });
        if (pathname === "/api/workstation/xlsx/stock") return { ok: true, status: 200, blob: async () => new Blob(["PK\x03\x04"]) } as unknown as Response;
        if (pathname === "/api/workstation/self-check") return jsonResp({ ok: true, data: { status: "green", summaryText: "全绿", checkedAt: Date.now(), items: [] } });
        return jsonResp({ ok: true, data: { running: false, exceptions: [] } });
      }
      adminCalls.push({ action: body.action, payload: body.payload });
      if (body.action === "admin.liveSafeStockPlan") return jsonResp({ ok: true, data: { "TZ-SASA-01": { totalSafeQty: 5 } } });
      if (body.action === "admin.lookupOrderFulfillmentCard") return jsonResp({ ok: true, data: { found: true, externalOrderId: body.payload.externalOrderId, packageId: "pkg_lkp_1", packageStatus: "making" } });
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    // 1. data-confirm-ready-wave dispatches with confirm_once + humanConfirmed: true and resolves card
    await clickButton({ attrs: { "data-confirm-ready-wave": "1", "data-wave": "dispatch_all", "data-ws-exc-id": "e5" } });
    assert.deepEqual(wsCalls[0], { path: "/api/workstation/dispatch", body: { mode: "confirm_once", humanConfirmed: true } });
    assert.deepEqual(wsCalls[1], { path: "/api/workstation/resolve-exception", body: { id: "e5" } });

    // 2. data-ws-retry-weaver retries blocked weaver
    await clickButton({ attrs: { "data-ws-retry-weaver": "usr_w_blk", "data-ws-exc-id": "e4" } });
    assert.equal(wsCalls[2]?.path, "/api/workstation/dispatch");
    assert.equal(wsCalls[2]?.body?.singleWeaverId, "usr_w_blk");
    assert.equal(wsCalls[2]?.body?.humanConfirmed, true);

    // 3. data-ws-lookup-order opens spotlight and looks up order
    await clickButton({ attrs: { "data-ws-lookup-order": "69590001" } });
    assert.equal(dom.spotlightModal.open, true);
    assert.ok(adminCalls.some((c) => c.action === "admin.lookupOrderFulfillmentCard" && c.payload.externalOrderId === "69590001"));

    // 4. data-ws-download-xlsx="stock" generates and downloads stock xlsx client-side (works offline too)
    const stockBlobs: Blob[] = [];
    const prevCreateObj = URL.createObjectURL, prevRevokeObj = URL.revokeObjectURL;
    URL.createObjectURL = ((b: Blob) => { stockBlobs.push(b); return "blob:stock-xlsx"; }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = () => {};
    try {
      await clickButton({ attrs: { "data-ws-download-xlsx": "stock" } });
      assert.equal(stockBlobs.length, 1);
      const stockBytes = new Uint8Array(await stockBlobs[0]!.arrayBuffer());
      assert.equal(stockBytes[0], 0x50); assert.equal(stockBytes[1], 0x4b);
    } finally {
      URL.createObjectURL = prevCreateObj;
      URL.revokeObjectURL = prevRevokeObj;
    }

    // 5. data-ws-run-selfcheck="full" triggers self-check modal & API
    await clickButton({ attrs: { "data-ws-run-selfcheck": "full" } });
    assert.equal(dom.selfCheckModal.open, true);
    assert.ok(wsCalls.some((c) => c.path === "/api/workstation/self-check" && c.body?.mode === "full"));
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

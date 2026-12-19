import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [csvMod, coreMod, viewsMod, consoleMod] = await Promise.all([
  "../sharedDoudianCsvParse.js", "../f3b3Core.js", "../f3b3Views.js", "../console.js",
].map((u) => import(new URL(u, import.meta.url).href)));

const { mapDouyinRefundRows, mapDouyinShippingBillRows, parseCsvText } = csvMod;
const { STATE, resetSensitiveAdminState } = coreMod;
const { renderWorkstationExceptionActions } = viewsMod;
const { chunkOrdersByParent, commitCsvStep12, commitCsvStep4 } = consoleMod;

const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdGVzdCIsInJvbGUiOiJhZG1pbiJ9.sig_test_r4";
const jsonResp = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => data, text: async () => JSON.stringify(data) }) as Response;

function installMinimalDom() {
  const els = new Map<string, any>();
  const makeEl = (id: string) => {
    const el = { id, innerHTML: "", textContent: "", value: "", open: false, style: {} as Record<string, string>, classList: { add() {}, remove() {}, toggle() {} }, showModal() {}, close() {}, querySelector: () => null };
    els.set(id, el);
    return el;
  };
  for (const id of ["appRoot", "toast", "toastText", "toastUndo", "toastCloseBtn"]) makeEl(id);
  const bodyEl = makeEl("body");
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = { body: bodyEl, getElementById: (id: string) => els.get(id) ?? null, querySelector: () => null, querySelectorAll: () => [] };
  return { restore: () => { (globalThis as any).document = prevDoc; } };
}

test("R4-M1-03 & M8-04 & M8-05 & M8-06 & M8-08 & M8-10: admin CSV closed entries, parent-grouped chunking, step4 CAS summary, and HITL action buttons", async () => {
  // M1-03: mapDouyinRefundRows preserves closedRefundEntries with parentExternalOrderId
  const refundCsv = parseCsvText("子订单编号,主订单编号,售后状态,售后原因\n6964000000000010001,6964000000000010099,退款关闭,撤回\n6964000000000020001,6964000000000020099,待商家审核,拍错\n");
  const parsedRef = mapDouyinRefundRows(refundCsv);
  assert.equal(parsedRef.rows.length, 1);
  assert.deepEqual(parsedRef.closedRefundEntries, [{ externalOrderId: "6964000000000010001", parentExternalOrderId: "6964000000000010099" }]);

  // M8-04: mapDouyinShippingBillRows normalizes slash date into canonical YYYY-MM-DD HH:mm:ss
  const billCsv = parseCsvText("运单号,费用类型,结算金额(元),计费时间\nYT90000004,首重运费,5.00,2026/12/12 10:00:00\n");
  const parsedBills = mapDouyinShippingBillRows(billCsv);
  assert.equal(parsedBills.errors.length, 0);
  assert.equal(parsedBills.bills[0]?.billKey, "csv:YT90000004|首重运费|2026-12-12 10:00:00|500#1");

  // M8-08: chunkOrdersByParent never splits same-parent orders across chunk boundaries & autoDispatchNow only on last chunk
  const orders = Array.from({ length: 249 }, (_, i) => ({
    externalOrderId: `69650000000000${String(i).padStart(5, "0")}`,
    skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001",
  }));
  orders.push(
    { externalOrderId: "6965999999999900001_1", parentExternalOrderId: "6965999999999900001", skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" } as any,
    { externalOrderId: "6965999999999900001_2", parentExternalOrderId: "6965999999999900001", skuCode: "TZ-MOMO-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" } as any,
  );
  const grouped = chunkOrdersByParent(orders, 250);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0]!.length, 249);
  assert.equal(grouped[1]!.length, 2);

  const prevFetch = globalThis.fetch;
  const dom = installMinimalDom();
  const commitPayloads: Array<Record<string, any>> = [];
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    STATE.csvOrderRows = orders;
    STATE.csvRefundRows = [];
    STATE.csvAutoDispatchNow = true;
    globalThis.fetch = (async (_u: any, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? "{}"));
      if (req.action === "admin.previewDouyinCsv") return jsonResp({ ok: true, data: { valid: true, validOrderCount: req.payload.orderRows?.length ?? 0 } });
      if (req.action === "admin.commitDouyinCsv") {
        commitPayloads.push(req.payload);
        return jsonResp({ ok: true, data: { createdPackages: req.payload.orderRows?.length ?? 0 } });
      }
      if (req.action === "admin.reconcileDouyinShippingBills") {
        return jsonResp({ ok: true, data: { updatedCount: 1, skippedReversalCount: 2, notFoundTrackingNos: [], casConflictTrackingNos: ["YT_CAS_1"] } });
      }
      return jsonResp({ ok: true, data: {} });
    }) as typeof fetch;

    await commitCsvStep12();
    assert.equal(commitPayloads.length, 2);
    assert.equal(commitPayloads[0]!.autoDispatchNow, false);
    assert.equal(commitPayloads[1]!.autoDispatchNow, true);

    // M8-05: commitCsvStep4 surfaces casConflictTrackingNos & skippedReversalCount in summary
    STATE.csvBills = [{ trackingNo: "YT_CAS_1", totalCostFen: 500, billKey: "csv:id:1", lineCount: 1 }];
    await commitCsvStep4();
    assert.match(STATE.csvStep4Summary, /并发冲突未入账 1 单/);
    assert.match(STATE.csvStep4Summary, /延迟冲正跳过 2 单/);
  } finally {
    globalThis.fetch = prevFetch;
    dom.restore();
    resetSensitiveAdminState();
  }

  // M8-06 & M8-10: exception card actions for reconcile slot and listing_fallback skuCode
  const recHtml = renderWorkstationExceptionActions({ kind: "daily_slot_exhausted", sourcePhase: "reconciling", detail: "今日 每日对账（reconcile）失败" });
  assert.match(recHtml, /data-wave="reconcile"/);
  assert.match(recHtml, /手动执行对账/);
  const listHtml = renderWorkstationExceptionActions({ kind: "listing_fallback", skuCode: "TZ-SASA-01" });
  assert.match(listHtml, /data-ws-sku="TZ-SASA-01"/);
});

let mpHooksReady = false;
let mpLoadSeq = 0;

function ensureMpHooks() {
  if (mpHooksReady) return;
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

async function loadMpPage(
  relFromTest: string,
  opts: {
    globalData?: Record<string, unknown>;
    callFunction?: (data: Record<string, unknown>) => Promise<{ result: unknown }>;
    onRedirectTo?: (url: string) => void;
  } = {},
) {
  ensureMpHooks();
  const prevWx = (globalThis as Record<string, unknown>).wx;
  const prevPage = (globalThis as Record<string, unknown>).Page;
  const prevGetApp = (globalThis as Record<string, unknown>).getApp;
  const globalData: Record<string, unknown> = { ...(opts.globalData ?? {}) };
  let captured: Record<string, any> | null = null;
  (globalThis as Record<string, unknown>).getApp = () => ({ globalData });
  (globalThis as Record<string, unknown>).wx = {
    cloud: {
      callFunction: (args: { name: string; data: Record<string, unknown> }) =>
        opts.callFunction ? opts.callFunction(args.data) : Promise.resolve({ result: { ok: true, data: {} } }),
    },
    setNavigationBarTitle() {},
    showToast() {},
    redirectTo: ({ url }: { url: string }) => { opts.onRedirectTo?.(url); },
  };
  (globalThis as Record<string, unknown>).Page = (def: Record<string, any>) => {
    const inst: Record<string, any> = { ...def, data: structuredClone(def.data ?? {}) };
    inst.setData = (patch: Record<string, unknown>) => { Object.assign(inst.data, patch); };
    captured = inst;
  };
  const abs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), relFromTest);
  await import(`${pathToFileURL(abs).href}?r4=${++mpLoadSeq}`);
  if (!captured) throw new Error(`Page did not register: ${relFromTest}`);
  return {
    page: captured as Record<string, any>,
    restore() {
      if (prevWx === undefined) delete (globalThis as Record<string, unknown>).wx; else (globalThis as Record<string, unknown>).wx = prevWx;
      if (prevPage === undefined) delete (globalThis as Record<string, unknown>).Page; else (globalThis as Record<string, unknown>).Page = prevPage;
      if (prevGetApp === undefined) delete (globalThis as Record<string, unknown>).getApp; else (globalThis as Record<string, unknown>).getApp = prevGetApp;
    },
  };
}

test("R4-M3-01/02/06/09/10: mp-weaver submit & pattern enforce dynamic CST pickup windows, self-ship carriers, awaiting_seal routing, pickupCode & multi-bag reverse lookup", async () => {
  const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  const redirects: string[] = [];
  let reportErrorMsg = "";
  const dashboardPkg = {
    _id: "pkg_r4_m3",
    channel: "douyin_online",
    status: "ready_to_ship",
    reviewMode: "skip",
    bagQrCode: "ZJ26101-B261211-007",
    shipmentPreview: { status: "pickup_scheduled", trackingNo: "SF1234567890", pickupCode: "8842" },
    itemsSnapshot: [{ skuCode: "TZ-SASA-01", skuName: "小萨萨", qty: 1, craftFeeFen: 2800 }],
  };
  const submitRt = await loadMpPage("../../../mp-weaver/pages/submit/index.ts", {
    globalData: { _dashboardCache: { key: "__wx__", data: { user: { shippingMode: "self_dropoff", weaverNo: "ZJ26101" }, packages: [dashboardPkg] }, fetchedAt: Date.now() } },
    callFunction: async (req) => {
      const action = String(req.action ?? "");
      const payload = (req.payload ?? {}) as Record<string, unknown>;
      cloudCalls.push({ action, payload });
      if (action === "weaver.dashboard") {
        return { result: { ok: true, data: { user: { shippingMode: "self_dropoff", weaverNo: "ZJ26101" }, packages: [dashboardPkg] } } };
      }
      if (action === "weaver.submitFinishedWork") return { result: { ok: true, data: { nextStatus: "awaiting_seal" } } };
      if (action === "weaver.sealAndSubmit") return { result: { ok: true, data: { status: "ready_to_ship" } } };
      if (action === "weaver.reportTrackingNo") return { result: { ok: false, code: "VALIDATION_ERROR", message: reportErrorMsg } };
      if (action === "weaver.verifyWaybillByTrackingNo") {
        return { result: { ok: true, data: { packageId: "pkg_other_bag", bagQrCode: "ZJ26101-B261211-009", skuSummary: "小莫莫" } } };
      }
      return { result: { ok: true, data: {} } };
    },
  });
  const prevNow = Date.now;
  try {
    const sub = submitRt.page;
    // M3-02: dynamic CST pickup windows shift cleanly by CST time of day
    Date.now = () => Date.parse("2026-12-12T08:00:00+08:00");
    sub.onLoad({ packageId: "pkg_r4_m3", status: "making", channel: "mp_wechat" });
    assert.ok(sub.data.windowOptions.includes("今天 10:00-12:00"));
    assert.ok(sub.data.windowOptions.includes("今天 14:00-16:00"));
    Date.now = () => Date.parse("2026-12-12T19:00:00+08:00");
    sub.onShow();
    assert.deepEqual(sub.data.windowOptions, ["明天 09:00-11:00", "明天 14:00-16:00"]);
    assert.equal(sub.data.pickupWindow, "明天 09:00-11:00");
    Date.now = prevNow;

    // M3-09: hydrateContext populates bagShortDisplay and pickupCode
    await sub.hydrateContext({ useCache: false });
    assert.equal(sub.data.bagShortDisplay, "007");
    assert.equal(sub.data.pickupCode, "8842");

    // M3-01: carrier inference from tracking prefix, manual override, unknown-prefix guard, and payload forwarding
    assert.ok(Array.isArray(sub.data.carrierOptions) && sub.data.carrierOptions.length === 8);
    sub.onFieldInput({ currentTarget: { dataset: { field: "selfDropoffTrackingNo" } }, detail: { value: "SF1234567890" } });
    assert.equal(sub.data.selfDropoffCarrierCode, "shunfeng");
    sub.onSelectCarrier({ currentTarget: { dataset: { code: "yuantong" } } });
    assert.equal(sub.data.selfDropoffCarrierCode, "yuantong");

    sub.setData({ channel: "mp_wechat", status: "awaiting_seal", shippingMode: "self_dropoff", shipWay: "self", bagStickerCode: "BAG-007", sealedPhotoFileId: "cloud://seal.jpg", selfDropoffTrackingNo: "UNKNOWN12345", selfDropoffCarrierCode: "" });
    await sub._submitPackage("seal", "self");
    assert.equal(sub.data.inlineError, "请先点选寄出的快递公司。");

    sub.setData({ selfDropoffTrackingNo: "YT123456789012" });
    sub.onSelectCarrier({ currentTarget: { dataset: { code: "yuantong" } } });
    await sub._submitPackage("seal", "self");
    const sealCall = cloudCalls.find((c) => c.action === "weaver.sealAndSubmit");
    assert.equal(sealCall?.payload.selfDropoffCarrierCode, "yuantong");

    // M3-06: awaiting_seal routes to "seal" step
    sub.setData({ channel: "mp_wechat", status: "making", reviewMode: "required", frontOnScaleCard: "cloud://f.jpg", sidePlumpness: "cloud://s.jpg" });
    await sub._submitPackage("work", "pickup");
    assert.equal(sub.data.step, "seal");

    // M3-10: both "不一致" and "尚未完成" trigger reverse lookup and surface matched bag hint
    for (const errMsg of ["运单号与系统记录不一致", "该包裹尚未完成绑单"]) {
      reportErrorMsg = errMsg;
      const beforeRev = cloudCalls.filter((c) => c.action === "weaver.verifyWaybillByTrackingNo").length;
      await sub.submitDouyinTrackingNo("SF9999999999");
      assert.equal(cloudCalls.filter((c) => c.action === "weaver.verifyWaybillByTrackingNo").length, beforeRev + 1);
      assert.match(sub.data.inlineError, /009/);
      assert.match(sub.data.inlineError, /小莫莫/);
    }
  } finally {
    Date.now = prevNow;
    submitRt.restore();
  }

  // M3-06: pattern.onGoSubmit forwards channel & reviewMode from cached dashboard package
  const patternRt = await loadMpPage("../../../mp-weaver/pages/pattern/index.ts", {
    globalData: { _dashboardCache: { key: "__wx__", data: { packages: [dashboardPkg] }, fetchedAt: Date.now() } },
    onRedirectTo: (url) => { redirects.push(url); },
  });
  try {
    patternRt.page.setData({ packageId: "pkg_r4_m3" });
    patternRt.page.onGoSubmit();
    assert.equal(redirects.length, 1);
    assert.match(redirects[0]!, /channel=douyin_online/);
    assert.match(redirects[0]!, /reviewMode=skip/);
  } finally {
    patternRt.restore();
  }
});

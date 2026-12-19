import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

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

test("R4-M3-01/02/06/09/10: mp-weaver submit & pattern source contracts enforce dynamic CST pickup windows, self-ship carriers, awaiting_seal routing, pickupCode & multi-bag reverse lookup", () => {
  const root = path.resolve(import.meta.dirname, "../../../mp-weaver");
  const submitTs = fs.readFileSync(path.join(root, "pages/submit/index.ts"), "utf8");
  const submitWxml = fs.readFileSync(path.join(root, "pages/submit/index.wxml"), "utf8");
  const patternTs = fs.readFileSync(path.join(root, "pages/pattern/index.ts"), "utf8");

  // M3-01: self-dropoff carrier selection & prefix inference sent to cloud
  assert.match(submitTs, /selfDropoffCarrierCode/);
  assert.match(submitTs, /inferCarrierCodeFromTracking/);
  assert.match(submitWxml, /onSelectCarrier/);
  assert.match(submitWxml, /选快递公司/);

  // M3-02: dynamic CST pickup windows (no hardcoded past "今天 14:00-16:00" default)
  assert.match(submitTs, /computeDynamicPickupWindows/);
  assert.doesNotMatch(submitTs, /pickupWindow:\s*"今天 14:00-16:00"/);

  // M3-06: awaiting_seal routes to "seal" step & pattern forwards channel/reviewMode
  assert.match(submitTs, /nextStatus === "awaiting_seal" \? "seal"/);
  assert.match(patternTs, /channelParam/);
  assert.match(patternTs, /reviewParam/);

  // M3-09: done step renders bagShortDisplay and pickupCode
  assert.match(submitWxml, /取件码/);
  assert.match(submitWxml, /pickupCode/);

  // M3-10: broadened reverse-lookup regex
  assert.match(submitTs, /\/不一致\|尚未完成\//);
});

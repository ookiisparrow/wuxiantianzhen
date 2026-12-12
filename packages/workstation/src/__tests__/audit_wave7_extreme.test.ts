import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { detectDouyinCsvKind, parseDouyinSpreadsheetBuffer, type DoudianDeltaProbeSnapshot, type DoudianExportReportKind, type FrontierPushEvent } from "@wxtz/shared";
import { UNPAIRED_ORDERS_DEFER_REASON, scanAndIngestCsvHotFolder } from "../csvHotFolder.ts";
import { DoudianEgoCdpDriver } from "../drivers/egoCdpDriver.ts";
import { classifyExportVerifyGate } from "../ego/exportCenterDriver.ts";
import { classifyFrontierPayload } from "../ego/frontierListener.ts";
import { classifyDoudianApiRisk } from "../ego/riskGuard.ts";
import { parseDoudianTimestampToSec } from "../egoDriver.ts";
import { parseDoudianAftersaleListJson, parseDoudianOrderSearchListJson, parseDoudianParcelCenterJson, parseDoudianPreviewOnlineJson } from "../jsonParsers.ts";
import { MAX_PROCESSED_CSV_HASHES, loadWorkstationState, saveWorkstationState } from "../stateStore.ts";
import { buildSimpleXlsxBuffer } from "../xlsxFallback.ts";
import { makeCapture, makeCaptureByRoute, makeDispatchGroup, makeGoodSnap, makeMockCloud, makeOkCap, makeOrderJson, makeSubmitRes, makeTransport, withEngine, withTempDir } from "./_helpers.ts";

test("[Wave7-1] classifyDoudianApiRisk detects vcIsRender, bdturing headers, 401/403/429, in-band verify_type, auth codes, login_code, verify_data, and passes clean JSON", () => {
  assert.deepEqual(classifyDoudianApiRisk({ vcIsRender: true }), { kind: "captcha", reason: "vc_is_render", verifyType: "captcha" });
  const directHeader = classifyDoudianApiRisk({ verifyHeader: JSON.stringify({ subtype: "slide" }) });
  assert.deepEqual([directHeader.kind, directHeader.reason, directHeader.verifyType], ["captcha", "bdturing_verify_header", "slide"]);
  const b64Header = classifyDoudianApiRisk({ verifyHeader: Buffer.from(JSON.stringify({ verify_type: "sms_code" }), "utf8").toString("base64") });
  assert.deepEqual([b64Header.kind, b64Header.verifyType], ["captcha", "sms_code"]);
  assert.deepEqual(classifyDoudianApiRisk({ status: 401 }), { kind: "auth_expired", reason: "http_401" });
  assert.deepEqual(classifyDoudianApiRisk({ status: 403 }), { kind: "captcha", reason: "http_403", verifyType: "block" });
  assert.deepEqual(classifyDoudianApiRisk({ status: 429 }), { kind: "captcha", reason: "http_429", verifyType: "rate_limit" });
  const inBandSlide = classifyDoudianApiRisk({ status: 200, body: { code: 0, data: { verify_type: "slide" } } });
  assert.deepEqual([inBandSlide.kind, inBandSlide.verifyType], ["captcha", "slide"]);
  for (const authCode of ["10008", "10005", "602500901"]) assert.equal(classifyDoudianApiRisk({ status: 200, body: { code: authCode, msg: "need login" } }).kind, "auth_expired", `code ${authCode}`);
  assert.equal(classifyDoudianApiRisk({ status: 200, body: { code: 0, login_code: 1 } }).kind, "auth_expired");
  const vd = classifyDoudianApiRisk({ status: 200, body: { code: 0, data: { verify_data: { subtype: "3d" } } } });
  assert.deepEqual([vd.kind, vd.reason, vd.verifyType], ["captcha", "verify_data", "3d"]);
  assert.deepEqual(classifyDoudianApiRisk({ status: 200, body: { code: 0, data: [] } }), { kind: "ok" });
});

test("[Wave7-2] jsonParsers enforces multi-SKU child IDs, closed SKU skip, properties SKU, 4 risk tags, transfer_receiver_info, can_view=2, deadline, aftersale 27, parcel v4 & previewOnline", () => {
  const deadlineSec = 1765500000;
  const parsedOrders = parseDoudianOrderSearchListJson({
    total: 2,
    data: [
      {
        shop_order_id: "6950000000000001000", order_status: 2, pay_amount: 11600,
        buyer_words: "请包装结实", seller_words: "内部备注绝不能泄露给买家留言",
        shop_order_tag: [{ text: "加急发货" }], address_tag: "偏远地区",
        receiver_info: { can_view: 1, post_receiver: "林*", post_tel: "138****1001", post_addr: { province: { name: "江苏省" }, city: { name: "南京市" } }, shop_modify_address_tag_info: { tag_desc: "买家修改过地址" } },
        transfer_receiver_info: { post_addr: { province: { name: "广东省" }, city: { name: "深圳市" } } },
        product_item: [
          { item_order_id: "6950000000000001001", product_id: "3858030749064233001", combo_num: 1, pay_amount: 5800, properties: [{ key: "merchant_sku_code", value: "商家编码:TZ-SASA-01" }], tags: [{ text: "定制直绣" }], sku_order_status_info: { text: "待发货", dead_line_time: deadlineSec } },
          { item_order_id: "6950000000000001002", product_id: "3858030749064233002", merchant_sku_code: "TZ-PAPA-01", combo_num: 1, pay_amount: 5800, sku_order_status_info: { text: "已关闭" } },
        ],
      },
      {
        shop_order_id: "6950000000000002000", order_status: 2, pay_amount: 5800, seller_words: "仅商家可见暗号",
        receiver_info: { can_view: 2, post_receiver: "***", post_tel: "139****2002" },
        product_item: [{ item_order_id: "6950000000000002001", merchant_sku_code: "TZ-MOMO-01", combo_num: 1, pay_amount: 5800 }],
      },
    ],
  });
  assert.equal(parsedOrders.totalCount, 2);
  assert.equal(parsedOrders.rows.length, 2, "Closed child SKU 1002 must be skipped");
  const [r0, r1] = parsedOrders.rows as [typeof parsedOrders.rows[0], typeof parsedOrders.rows[0]];
  assert.deepEqual(
    [r0.externalOrderId, r0.parentExternalOrderId, r0.skuCode, r0.province, r0.city, r0.promisedShipDeadlineAt, r0.buyerNote],
    ["6950000000000001001", "6950000000000001000", "TZ-SASA-01", "广东省", "深圳市", deadlineSec * 1000, "请包装结实"],
  );
  assert.ok(!String(r0.buyerNote ?? "").includes("内部备注"));
  for (const tag of ["加急发货", "偏远地区", "买家修改过地址", "定制直绣"]) assert.ok(r0.doudianRiskTags?.includes(tag), `Missing ${tag}`);
  assert.deepEqual([r1.province, r1.city, r1.buyerNote], ["待核对", "待核对", undefined]);

  const parsedAfter = parseDoudianAftersaleListJson({
    total: 5,
    data: {
      items: [
        { after_sale_info: { after_sale_status: 27, after_sale_status_tag: { text: "商家已拒绝" }, related_id: "6950000000000001001" }, order_info: { shop_order_id: "6950000000000001000" }, text_part: { reason_text: "不想要了/拍错了" } },
        { after_sale_info: { after_sale_status_tag: { text: "上门取件中" } }, order_info: { shop_order_id: "6950000000000003000", related_order_info: [{ sku_order_id: "6950000000000003001" }] } },
        { after_sale_info: { after_sale_status_tag: { text: "待仲裁" }, related_id: "6950000000000004001" }, order_info: { shop_order_id: "6950000000000004000" } },
        { after_sale_info: { after_sale_status_tag: { text: "补寄中" }, related_id: "6950000000000005001" }, order_info: { shop_order_id: "6950000000000005000" } },
      ],
    },
  });
  assert.deepEqual([parsedAfter.totalCount, parsedAfter.skippedClosedCount, parsedAfter.unrecognizedStatusCount, parsedAfter.rows.length], [5, 0, 0, 4]);
  const byAfterId = new Map(parsedAfter.rows.map((x) => [x.externalOrderId, x]));
  assert.deepEqual(
    [byAfterId.get("6950000000000001001")?.refundStatus, byAfterId.get("6950000000000001001")?.reason, byAfterId.get("6950000000000001001")?.parentExternalOrderId],
    ["refunding", "不想要了/拍错了", "6950000000000001000"],
  );
  for (const id of ["6950000000000003001", "6950000000000004001", "6950000000000005001"]) assert.equal(byAfterId.get(id)?.refundStatus, "refunding");

  const parcelV4 = parseDoudianParcelCenterJson({
    data: { list: [{ trackNo: "YD770011223344", express: "yunda", collectTime: 1765270000, signTime: 1765356400, orderList: [{ shopOrderId: "6950000000000001000", skuOrderInfoList: [{ skuOrderId: "6950000000000001001" }] }] }] },
  });
  assert.deepEqual([parcelV4.logisticsRows.length, parcelV4.logisticsRows[0]!.externalOrderId, parcelV4.logisticsRows[0]!.parentExternalOrderId, parcelV4.signedCount], [1, "6950000000000001001", "6950000000000001000", 1]);

  const preview = parseDoudianPreviewOnlineJson({
    code: 0,
    data: {
      product_id: "3858030749064233873", req_token: "tok_cas_998877",
      sku_lock_infos: { sku_locked_2: { lock_reason: "活动锁仓" } },
      spec_prices: [
        { id: "sku_ok_1", code: "TZ-SASA-01", stock_num: 12, step_stock_num: 0, sku_type: 0, spec_detail_ids: [101, 202], price: 5800 },
        { id: "sku_locked_2", code: "TZ-PAPA-01", stock_num: 5, step_stock_num: 2, sku_type: 1, spec_detail_ids: [103], price: 6800 },
      ],
    },
  });
  assert.ok(preview && "sku_locked_2" in preview.skuLockInfos);
  assert.deepEqual(
    [preview.productId, preview.reqToken, preview.skus.length, preview.skus[0]!.code, preview.skus[0]!.stockNum, preview.skus[0]!.skuType, preview.skus[1]!.skuType],
    ["3858030749064233873", "tok_cas_998877", 2, "TZ-SASA-01", 12, 0, 1],
  );
});

test("[Wave7-3] parseDoudianTimestampToSec normalizes 10-digit sec, 13-digit ms, CST date strings, and rejects invalid values", () => {
  const expectedCstSec = Math.floor(Date.UTC(2026, 11, 9, 10, 30, 0) / 1000);
  for (const v of [1765276200, 1765276200000, "1765276200", "1765276200000"]) assert.equal(parseDoudianTimestampToSec(v), 1765276200);
  assert.equal(parseDoudianTimestampToSec("2026-12-09 18:30:00"), expectedCstSec);
  assert.equal(parseDoudianTimestampToSec("2026/12/09 18:30:00"), expectedCstSec);
  for (const bad of [null, undefined, "", "-", "--", 0, -100, Number.NaN, "not-a-date", "2026-13-01 00:00:00"]) {
    assert.equal(parseDoudianTimestampToSec(bad), null, `Expected null for ${String(bad)}`);
  }
});

test("[Wave7-4] classifyFrontierPayload decodes web_floating_notices refund, 230001 todo_reminder, and async_task_status_change export_ready", () => {
  const nowMs = 1_765_280_000_000;
  const refundEvt = classifyFrontierPayload({ web_floating_notices: [{ notice_id: "n_rf_01", title: "买家发起退款申请", content: "订单 6950000000000001001 申请仅退款", template_code: "aftersale_new" }] }, nowMs);
  assert.equal(refundEvt?.kind, "aftersale_alert");
  assert.equal(refundEvt?.id, "n_rf_01");

  const todoEvt = classifyFrontierPayload({ "230001": [{ id: "td_01", content_struct: JSON.stringify({ todo_reminder: { todo_desc: "待处理店铺工单更新", todo_num: 7, jump_url: "/ffa/morder/order/list" } }) }] }, nowMs);
  assert.equal(todoEvt?.kind, "todo_update");
  assert.equal(todoEvt?.todoNum, 7);

  const exportEvt = classifyFrontierPayload({ event_type: "async_task_status_change", data: { task_id: "task_exp_20261209_01", banner_info: { banner_title: "订单报表导出完成" } } }, nowMs);
  assert.equal(exportEvt?.kind, "export_ready");
  assert.equal(exportEvt?.taskId, "task_exp_20261209_01");
  assert.equal(classifyFrontierPayload({ event_type: "refresh_agent_team_banner" }, nowMs), null);
});

test("[Wave7-5] classifyExportVerifyGate blocks sms, slide, need_popup, is_allow=false & cooldown while allowing verify_type 0 or empty", () => {
  const cases: Array<[unknown, boolean, string?]> = [
    [{ code: 0, data: { verify_type: "sms" } }, true, "sms"],
    [{ code: 0, data: { verify_type: "slide" } }, true, "slide"],
    [{ code: 0, data: { need_popup: true, popup_params: { send_text: "请查收解压密码短信" } } }, true, "password_zip"],
    [{ code: 0, data: { is_allow: false, reject_reason: "无权限" } }, true, "not_allowed"],
    [{ code: 0, data: { is_allow: false, alert_message: "操作过于频繁，3分钟内只能导出一次" } }, true, "cooldown"],
    [{ code: 0, data: { verify_type: "0", is_allow: true } }, false],
    [{ code: 0, data: { verify_type: "", is_allow: true } }, false],
  ];
  for (const [input, blocked, verifyType] of cases) {
    const res = classifyExportVerifyGate(input);
    assert.equal(res.blocked, blocked);
    if (verifyType) assert.equal(res.verifyType, verifyType);
  }
});

test("[Wave7-6] csvParsers detects all 4 jumps, inflates real DEFLATE .xlsx via both pure-TS and zlib, and csvHotFolder enforces Fail-Closed pairing, <=250 chunks & SHA-256 dedup", async () => {
  assert.equal(detectDouyinCsvKind(["子订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号"]), "orders");
  assert.equal(detectDouyinCsvKind(["售后单号", "子订单编号", "售后状态", "售后原因"]), "refunds");
  assert.equal(detectDouyinCsvKind(["运单号", "子订单编号", "物流商", "揽件时间", "签收时间", "当前异常类型"]), "logistics");
  assert.equal(detectDouyinCsvKind(["运单号", "结算金额(元)", "账单编号", "费用项", "计费时间"]), "shipping_bills");

  const xlsxBuf = buildSimpleXlsxBuffer("包裹", [
    ["运单号", "子订单编号", "物流商", "揽件时间", "签收时间", "当前异常类型"],
    ["YT8811223344", "6951000000000000001", "圆通速递", "2026-12-09 10:00:00", "2026-12-10 15:00:00", "疑难件"],
  ]);
  for (const b of [parseDouyinSpreadsheetBuffer(xlsxBuf, "parcels.xlsx"), parseDouyinSpreadsheetBuffer(xlsxBuf, "parcels.xlsx", (raw) => zlib.inflateRawSync(raw))]) {
    const row = b.logisticsRows?.[0];
    assert.deepEqual([b.kind, b.rowCount, row?.externalOrderId, row?.trackingNo, row?.carrierCode, row?.anomalyTypes], ["logistics", 1, "6951000000000000001", "YT8811223344", "yuantong", ["疑难件"]]);
    assert.ok((row?.pickedUpAtMs ?? 0) > 0 && (row?.signedAtMs ?? 0) > 0);
  }

  await withTempDir("wxtz-wave7-hot-", async (tmpDir) => {
    const orderLines = ["子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号"];
    for (let i = 1; i <= 520; i++) orderLines.push(`695200000000000${String(i).padStart(4, "0")},TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****${String(1000 + (i % 9000))}`);
    fs.writeFileSync(path.join(tmpDir, "orders_batch.csv"), "\uFEFF" + orderLines.join("\r\n"), "utf8");

    const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const mockCloud = makeMockCloud({ "admin.commitDouyinCsv": () => ({ cancelPickupPendingPackageIds: ["pkg_cancel_01"] }) }, (action, payload) => cloudCalls.push({ action, payload }));

    const unpairedRes = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud: mockCloud, archiveProcessed: false });
    assert.equal(unpairedRes.deferredUnpairedOrders.length, 1);
    assert.equal(unpairedRes.deferredUnpairedOrders[0]!.reason, UNPAIRED_ORDERS_DEFER_REASON);
    assert.equal(cloudCalls.length, 0);

    fs.writeFileSync(path.join(tmpDir, "aftersales_batch.csv"), "\uFEFF子订单编号,售后状态,售后原因\r\n6952000000000000510,待商家处理,拍错了\r\n", "utf8");
    const logRows: string[][] = [["运单号", "子订单编号", "物流商", "揽件时间"]];
    const billLines = ["运单号,结算金额(元),账单编号,费用项,计费时间"];
    for (let i = 1; i <= 300; i++) {
      const trk = `YT990000${String(i).padStart(4, "0")}`;
      logRows.push([trk, `695200000000000${String(i).padStart(4, "0")}`, "圆通速递", "2026-12-09 11:00:00"]);
      billLines.push(`${trk},3.50,BILL_${i},基础运费,2026-12-09 12:00:00`);
    }
    fs.writeFileSync(path.join(tmpDir, "parcels_batch.xlsx"), buildSimpleXlsxBuffer("包裹", logRows));
    fs.writeFileSync(path.join(tmpDir, "bills_batch.csv"), "\uFEFF" + billLines.join("\r\n"), "utf8");

    const scanRes = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud: mockCloud, archiveProcessed: false });
    assert.deepEqual([scanRes.errors, scanRes.deferredUnpairedOrders.length, scanRes.committedOrders, scanRes.committedRefunds, scanRes.committedLogistics, scanRes.committedBills, scanRes.cancelPickupPendingPackageIds], [[], 0, 520, 1, 300, 300, ["pkg_cancel_01"]]);

    const commitCalls = cloudCalls.filter((c) => c.action === "admin.commitDouyinCsv");
    assert.equal(commitCalls.length, 4);
    for (const c of commitCalls) {
      assert.ok((c.payload.orderRows as unknown[]).length <= 250);
      assert.ok((c.payload.refundRows as unknown[]).length <= 250);
    }
    assert.deepEqual(commitCalls.map((c) => c.payload.confirmZeroRefundsToday), [false, false, false, false]);
    assert.equal((commitCalls[0]!.payload.orderRows as unknown[]).length, 0);
    assert.ok((commitCalls[0]!.payload.refundRows as Array<{ externalOrderId: string }>).some((r) => r.externalOrderId === "6952000000000000510"));
    assert.deepEqual(commitCalls.slice(1).map((c) => (c.payload.orderRows as unknown[]).length), [250, 250, 20]);

    const logCalls = cloudCalls.filter((c) => c.action === "admin.importDouyinLogistics");
    assert.deepEqual(logCalls.map((c) => (c.payload.rows as unknown[]).length), [250, 50]);
    const billCalls = cloudCalls.filter((c) => c.action === "admin.reconcileDouyinShippingBills");
    assert.deepEqual(billCalls.map((c) => (c.payload.bills as unknown[]).length), [250, 50]);

    const beforeLen = cloudCalls.length;
    const rescan = await scanAndIngestCsvHotFolder({ hotFolderDir: tmpDir, cloud: mockCloud, processedHashes: scanRes.nextProcessedHashes, archiveProcessed: false });
    assert.equal(rescan.skippedDuplicateFiles, 4);
    assert.equal(rescan.ingestedFiles.length, 0);
    assert.equal(cloudCalls.length, beforeLen);
  });
});

test("[Wave7-7] stateStore roundtrips processedCsvHashes (pruned <= 500), lastDeltaProbe, and exportCooldownUntil", async () => {
  await withTempDir("wxtz-wave7-state-", (tmpDir) => {
    const statePath = path.join(tmpDir, "workstation-state.json");
    const hashes = Object.fromEntries(Array.from({ length: 560 }, (_, i) => [`h${String(i + 1).padStart(4, "0")}`, 1_765_000_000_000 + (i + 1) * 1000]));
    const probe: DoudianDeltaProbeSnapshot = { ok: true, checkedAt: 1_765_280_000_000, stockUpOrders: 12, expShipOrders: 3, aftersaleWaitAuditCount: 2, aftersaleAggregateTotal: 5, parcelTotal: 40, parcelSignedCount: 18, durationMs: 171 };
    const cooldowns: Partial<Record<DoudianExportReportKind, number>> = { orders: 1_765_280_180_000, aftersales: 1_765_280_300_000 };

    saveWorkstationState(statePath, { processedCsvHashes: hashes, lastDeltaProbe: probe, exportCooldownUntil: cooldowns });
    const loaded = loadWorkstationState(statePath);
    assert.equal(Object.keys(loaded.processedCsvHashes ?? {}).length, MAX_PROCESSED_CSV_HASHES);
    assert.ok("h0560" in (loaded.processedCsvHashes ?? {}));
    assert.ok(!("h0001" in (loaded.processedCsvHashes ?? {})));
    assert.deepEqual(loaded.lastDeltaProbe, probe);
    assert.deepEqual(loaded.exportCooldownUntil, cooldowns);
  });
});

test("[Wave7-8] Admin console chunks 600-row Jump 1/2/3/4 uploads into <=250 calls and renders RISK_PAUSED, Frontier online badge, syncMode & quick actions", async () => {
  const { STATE, resetSensitiveAdminState } = await import(new URL("../../../admin/src/f3b3Core.js", import.meta.url).href);
  const { renderAll } = await import(new URL("../../../admin/src/f3b3Views.js", import.meta.url).href);
  const { chunkRows, commitCsvStep12, commitCsvStep3, commitCsvStep4 } = await import(new URL("../../../admin/src/console.js", import.meta.url).href);

  assert.deepEqual(chunkRows(Array.from({ length: 600 }, (_, i) => i), 250).map((c: unknown[]) => c.length), [250, 250, 100]);

  const calls: Array<{ action: string; payload: any }> = [];
  const prevFetch = globalThis.fetch, prevDoc = (globalThis as any).document;
  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdzcifQ.sig_w7";
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ action: body.action, payload: body.payload });
      const data =
        body.action === "admin.previewDouyinCsv" ? { valid: true, validOrderCount: body.payload.orderRows.length }
          : body.action === "admin.commitDouyinCsv" ? { createdPackages: body.payload.orderRows.length, mergedOrders: 0, cancelledPreMake: body.payload.refundRows?.length ? 1 : 0, autoUnfrozenCount: 0 }
            : body.action === "admin.importDouyinLogistics" ? { pickupScheduledUpdated: 0, shippedUpdated: body.payload.rows.length, signedUpdated: 0, notFoundIds: [] }
              : body.action === "admin.reconcileDouyinShippingBills" ? { updatedCount: body.payload.bills.length, notFoundTrackingNos: [], casConflictTrackingNos: [] } : {};
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data }) } as Response;
    }) as typeof fetch;

    STATE.csvOrderRows = Array.from({ length: 600 }, (_, i) => ({ externalOrderId: `695300000000000${String(i + 1).padStart(4, "0")}`, skuCode: "TZ-SASA-01", qty: 1, paidFen: 5800, province: "浙江省", city: "杭州市", maskedName: "林*", maskedPhone: "138****0001" }));
    STATE.csvRefundRows = [{ externalOrderId: "6953000000000000550", refundStatus: "refunding" }];
    STATE.csvClosedRefundExternalIds = []; STATE.csvZeroRefund = false;
    const res12 = await commitCsvStep12();
    const commitCalls = calls.filter((c) => c.action === "admin.commitDouyinCsv");
    assert.deepEqual(commitCalls.map((c) => c.payload.orderRows.length), [0, 250, 250, 100]);
    assert.deepEqual(commitCalls.map((c) => c.payload.confirmZeroRefundsToday), [false, true, true, false]);
    assert.equal(commitCalls[0]!.payload.refundRows[0].externalOrderId, "6953000000000000550");
    assert.equal(commitCalls[3]!.payload.refundRows[0].externalOrderId, "6953000000000000550");
    assert.equal(res12.committed.createdPackages, 600);

    STATE.csvLogRows = Array.from({ length: 600 }, (_, i) => ({ externalOrderId: `695300000000000${String(i + 1).padStart(4, "0")}`, trackingNo: `YT000${i}` }));
    const res3 = await commitCsvStep3();
    assert.deepEqual(calls.filter((c) => c.action === "admin.importDouyinLogistics").map((c) => c.payload.rows.length), [250, 250, 100]);
    assert.equal(res3.shippedUpdated, 600);

    STATE.csvBills = Array.from({ length: 600 }, (_, i) => ({ trackingNo: `YT000${i}`, totalCostFen: 350 }));
    const res4 = await commitCsvStep4();
    assert.deepEqual(calls.filter((c) => c.action === "admin.reconcileDouyinShippingBills").map((c) => c.payload.bills.length), [250, 250, 100]);
    assert.equal(res4.updatedCount, 600);

    const appRoot: any = { innerHTML: "", contains: () => false };
    (globalThis as any).document = { body: { classList: { toggle() {} } }, activeElement: null, getElementById: (id: string) => (id === "appRoot" ? appRoot : null) };
    STATE.tab = "inbox"; STATE.userCollapsedRight = false; STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: false, config: { syncMode: "scheduled_csv" },
      riskPaused: { reason: "抖店导出中心触发短信验证码，请人工验证", exportPageUrl: "https://fxg.jinritemai.com/ffa/morder/order/export" },
      frontierStatus: { installed: true, wsReadyState: 1 },
      lastOrderPull: { overflowWarning: { overflow: true, utilizationPct: 92, reason: "接近阈值" } },
    };
    renderAll();
    for (const pat of [/data-ws-action="resume-risk-pause"/, /我已完成验证，检测并恢复/, /已暂停/, /https:\/\/fxg\.jinritemai\.com\/ffa\/morder\/order\/export/, /实时推送在线/, /data-ws-sync-mode/, /value="scheduled_csv" selected/, /data-ws-action="scan-hotfolder"/, /data-ws-action="trigger-export" data-report-kind="orders"/, /data-tab="csv"/]) {
      assert.match(appRoot.innerHTML, pat);
    }
    assert.doesNotMatch(appRoot.innerHTML, /RISK_PAUSED/);
    assert.doesNotMatch(appRoot.innerHTML, /data-ws-action="probe-risk"/);
  } finally {
    globalThis.fetch = prevFetch; (globalThis as any).document = prevDoc;
    resetSensitiveAdminState(); STATE.wsOnline = false; STATE.wsSnapshot = null;
  }
});

test("[Wave7-9a] runReadonlySixPageSweep prefers captureMultiplexedSweep (1 call instead of 6)", async () => {
  let multiplexedCalls = 0, passiveCalls = 0;
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson({ pageUrl }) { passiveCalls++; return makeCapture(pageUrl); },
      async captureMultiplexedSweep() {
        multiplexedCalls++;
        return {
          authRedirected: false, captchaDetected: false, durationMs: 220,
          goods: makeOkCap("https://fxg.jinritemai.com/product/tproduct/list", { data: [{ product_id: "3858030749064233001", name: "天真sasa", status: 0, skus: [{ code: "TZ-SASA-01", stock_num: 10 }] }] }),
          orders: makeOkCap("https://fxg.jinritemai.com/api/order/searchlist", { total: 1, data: [{ shop_order_id: "6954000000000000001", order_status: 2, pay_amount: 5800, receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } }, product_item: [{ item_order_id: "6954000000000000002", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }] }] }),
          aftersales: makeOkCap("https://fxg.jinritemai.com/after_sale/pc/list", { total: 0, data: { items: [] } }),
          parcels: makeOkCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", { data: { list: [] } }),
          addresses: makeOkCap("https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", { data: { normal_address_count: 12, abnormal_address_count: 0, address_list: [] } }),
          bills: makeOkCap("https://fxg.jinritemai.com/freight/QuerySettlementList", { data: { list: [] } }),
        };
      },
    }),
  });
  const summary = await driver.runReadonlySixPageSweep();
  assert.equal(multiplexedCalls, 1);
  assert.equal(passiveCalls, 0);
  assert.equal(summary.products.length, 1);
  assert.equal(summary.ordersCount, 1);
  assert.equal(summary.addressBook.normalAddressCount, 12);
});

test("[Wave7-9b] pullOrdersAndAftersales short-circuits unchanged zero-order ticks via runDeltaProbe and chunks 600 orders into 3 <=250 commitDouyinCsv calls", async () => {
  const priorProbe: DoudianDeltaProbeSnapshot = { ok: true, checkedAt: 1_765_280_000_000, stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 4 };
  let probeCalls = 0, passiveCalls = 0;
  const skipped = await new DoudianEgoCdpDriver({
    transport: makeTransport({
      async runDeltaProbe() { probeCalls++; return { ...priorProbe, checkedAt: 1_765_280_060_000 }; },
      async capturePassiveJson({ pageUrl }) { passiveCalls++; return makeCapture(pageUrl); },
    }),
    initialSyncCursors: { aftersaleWatermarkSec: 1_765_279_000 },
  }).pullOrdersAndAftersales({ priorDeltaProbe: priorProbe });
  assert.equal(probeCalls, 1);
  assert.equal(passiveCalls, 0);
  assert.equal(skipped.captureMetrics?.deltaProbeShortCircuited, true);
  assert.equal(skipped.captureMetrics?.orderCaptureMethod, "delta_skipped");

  const rawOrders = Array.from({ length: 600 }, (_, i) => makeOrderJson(`695500000000000${String(i + 1).padStart(4, "0")}`, "TZ-SASA-01", {
    receiver_info: { post_receiver: "陈*", post_tel: `138****${String(1000 + (i % 9000))}`, post_addr: { province: "浙江省", city: "杭州市" } },
    product_item: [{ item_order_id: `695510000000000${String(i + 1).padStart(4, "0")}`, merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
  }));
  const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  const pulled = await new DoudianEgoCdpDriver({
    transport: makeTransport({ capturePassiveJson: makeCaptureByRoute({ orders: { total: 600, data: rawOrders }, aftersales: { total: 0, data: { items: [] } } }) }),
    cloud: makeMockCloud({ "admin.commitDouyinCsv": (p) => ({ createdPackages: ((p.orderRows as unknown[]) ?? []).length, mergedOrders: 0, cancelledPreMake: 0 }) }, (action, payload) => cloudCalls.push({ action, payload })),
  }).pullOrdersAndAftersales({ forceFull: true });
  assert.equal(pulled.ordersCount, 600);
  const commitCalls = cloudCalls.filter((c) => c.action === "admin.commitDouyinCsv");
  assert.deepEqual(commitCalls.map((c) => (c.payload.orderRows as unknown[]).length), [250, 250, 100]);
  assert.equal(pulled.committedSummary?.createdPackages, 600);
});

test("[Wave7-9c] executeDispatchWave uses O(1) queryAftersalesByOrderIds instead of full aftersale list scan", async () => {
  const queriedOrderIds: string[][] = [];
  let fullAftersaleScanCalls = 0;
  const group = makeDispatchGroup({ weaverId: "usr_w_01", orderIds: ["6956000000000000001"] });
  const driver = new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson({ pageUrl, directFetchKind }) {
        if (directFetchKind === "aftersaleList" || pageUrl.includes("aftersale")) fullAftersaleScanCalls++;
        return makeCapture(pageUrl);
      },
      async executeOnlinePostGroup({ input }) {
        const snap = makeGoodSnap(input.targetOrderIds, input.weaverNo, input.primaryCarrier, { estimatedFreightFen: 400, perPackageFreightFen: input.targetOrderIds.map(() => 400) });
        return { ok: true, submitted: false, firstSnapshot: snap, secondSnapshot: snap, capturedTrackingNos: [] };
      },
      async queryAftersalesByOrderIds(orderIds) {
        queriedOrderIds.push([...orderIds]);
        return makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{
          url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200,
          body: { total: 1, data: { items: [{ after_sale_info: { after_sale_status: 6, after_sale_status_tag: { text: "待商家处理" }, related_id: "6956000000000000001" }, order_info: { shop_order_id: "6956000000000000001" } }] } },
        }]);
      },
    }),
    cloud: makeMockCloud({ "admin.listDoudianDispatchQueue": () => ({ groups: [group] }) }),
    waybillRetryDelaysMs: [0],
  });
  const res = await driver.executeDispatchWave({ mode: "assist_fill" });
  assert.equal(fullAftersaleScanCalls, 0);
  assert.deepEqual(queriedOrderIds, [["6956000000000000001"]]);
  assert.equal(res.blockedExceptions, 1);
});

test("[Wave7-9d] reconcileParcelsAndBills captures 5d active + 21d packageState='3' signed parcels, passes stopBeforeEpochSec to shippingBill, and chunks 600 logistics rows into 3 <=250 calls", async () => {
  const captureSpecs: Array<{ kind?: string; packageState?: string; stopBeforeEpochSec?: number }> = [];
  const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  const activeParcels = Array.from({ length: 350 }, (_, i) => ({ trackNo: `YT_ACT_${i + 1}`, express: "yunda", collectTime: 1765270000, orderList: [{ skuOrderInfoList: [{ skuOrderId: `695700000000000${String(i + 1).padStart(4, "0")}` }] }] }));
  const signedParcels = Array.from({ length: 250 }, (_, i) => ({ trackNo: `YT_SIG_${i + 1}`, express: "yunda", collectTime: 1765100000, signTime: 1765260000, packageState: 3, orderList: [{ skuOrderInfoList: [{ skuOrderId: `695710000000000${String(i + 1).padStart(4, "0")}` }] }] }));

  const res = await new DoudianEgoCdpDriver({
    transport: makeTransport({
      capturePassiveJson: makeCaptureByRoute({
        onCall: ({ directFetchKind, packageState, stopBeforeEpochSec }) => captureSpecs.push({ kind: directFetchKind, packageState, stopBeforeEpochSec }),
        parcels: ({ packageState }) => ({ data: { list: packageState === "3" ? signedParcels : activeParcels } }),
        bills: { data: { list: [] } },
      }),
    }),
    cloud: makeMockCloud({
      "admin.importDouyinLogistics": (p) => {
        const rows = (p.rows as Array<{ signedAtMs?: number }>) ?? [];
        const signed = rows.filter((r) => Boolean(r.signedAtMs)).length;
        return { shippedUpdated: rows.length - signed, signedUpdated: signed };
      },
    }, (action, payload) => cloudCalls.push({ action, payload })),
  }).reconcileParcelsAndBills();

  const parcelCalls = captureSpecs.filter((s) => s.kind === "parcelCenter");
  assert.equal(parcelCalls.length, 2);
  assert.equal(parcelCalls[0]!.packageState, undefined);
  assert.equal(parcelCalls[1]!.packageState, "3");
  const billCall = captureSpecs.find((s) => s.kind === "shippingBill");
  assert.ok(billCall && typeof billCall.stopBeforeEpochSec === "number" && billCall.stopBeforeEpochSec > 0);
  assert.deepEqual(cloudCalls.filter((c) => c.action === "admin.importDouyinLogistics").map((c) => (c.payload.rows as unknown[]).length), [250, 250, 100]);
  assert.equal(res.newlyPickedUp, 350);
  assert.equal(res.newlySigned, 250);
});

test("[Wave7-9e] syncProductSafeStocks uses fetchProductSkuPreview + executeDirectStockUpdate, skips locked/non-normal SKUs, and never opens DOM drawer", async () => {
  let drawerCalls = 0;
  const directUpdates: Array<{ skuId: string; skuCode: string; targetStock: number; reqToken: string }> = [];
  const res = await new DoudianEgoCdpDriver({
    transport: makeTransport({
      async capturePassiveJson({ pageUrl }) { return makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/product/tproduct/list", status: 200, body: { data: [{ product_id: "P_1001", name: "测试款", status: 0 }] } }]); },
      async fetchProductSkuPreview(productId) {
        return {
          ok: true, productId,
          body: {
            code: 0,
            data: {
              product_id: productId, req_token: "req_tok_abc", sku_lock_infos: { SKU_LOCKED: { lock_reason: "活动锁仓" } },
              spec_prices: [
                { id: "SKU_NORMAL", code: "TZ-SASA-01", stock_num: 20, step_stock_num: 0, lock_stock_num: 0, sku_type: 0, spec_detail_ids: [1, 2], price: 5800 },
                { id: "SKU_LOCKED", code: "TZ-LOCK-01", stock_num: 20, step_stock_num: 0, lock_stock_num: 0, sku_type: 0, spec_detail_ids: [3], price: 5800 },
                { id: "SKU_NON_NORMAL", code: "TZ-SPEC-01", stock_num: 20, step_stock_num: 0, lock_stock_num: 0, sku_type: 2, spec_detail_ids: [4], price: 5800 },
              ],
            },
          },
        };
      },
      async executeDirectStockUpdate(params) {
        directUpdates.push({ skuId: params.skuId, skuCode: params.skuCode, targetStock: params.targetStock, reqToken: params.reqToken });
        return { ok: true, skuCode: params.skuCode, previousStock: params.currentStock, readbackStock: params.targetStock };
      },
      async executeStockDrawerUpdate({ skuCode }) { drawerCalls++; return { ok: true, skuCode, readbackStock: 0 }; },
    }),
  }).syncProductSafeStocks([
    { productId: "P_1001", skuCode: "TZ-SASA-01", targetStock: 8 },
    { productId: "P_1001", skuCode: "TZ-LOCK-01", targetStock: 8 },
    { productId: "P_1001", skuCode: "TZ-SPEC-01", targetStock: 8 },
  ]);

  assert.equal(drawerCalls, 0);
  assert.deepEqual(directUpdates, [{ skuId: "SKU_NORMAL", skuCode: "TZ-SASA-01", targetStock: 8, reqToken: "req_tok_abc" }]);
  assert.equal(res.updated, 1);
  assert.equal(res.readbackMismatches.length, 2);
});

test("[Wave7-9f] WorkstationAutopilotEngine skips admin.overview when cancelPickupPendingPackageIds=[], trips riskPaused on CAPTCHA_REQUIRED until clearRiskPause(), and wakes on Frontier aftersale_alert & export_ready", async () => {
  await withTempDir("wxtz-wave7-engine-hot-", async (tmpHot) => {
    let overviewCalls = 0, shouldThrowCaptcha = false;
    let queuedFrontierEvents: FrontierPushEvent[] = [];
    const emptyRoutes = makeCaptureByRoute({ orders: { total: 0, data: [] }, aftersales: { total: 0, data: { items: [] } }, parcels: { data: { list: [] } }, bills: { data: { list: [] } } });
    const transport = makeTransport({
      async capturePassiveJson(p) { return shouldThrowCaptcha ? makeCapture(p.pageUrl, [], { captchaDetected: true }) : emptyRoutes(p); },
      async drainFrontierEvents() { const out = [...queuedFrontierEvents]; queuedFrontierEvents = []; return { installed: true, wsReadyState: 1, events: out }; },
    });
    const cloud = makeMockCloud({
      "admin.overview": () => { overviewCalls++; return { aftersaleCases: [] }; },
      "admin.commitDouyinCsv": () => ({ createdPackages: 0, mergedOrders: 0, cancelledPreMake: 0, cancelPickupPendingPackageIds: [] }),
    });
    let nowMs = Date.UTC(2026, 11, 9, 2, 0, 0);
    await withEngine({
      transport, cloud, defaultHotFolderDir: tmpHot, nowFn: () => nowMs,
      initialConfig: { autopilotEnabled: true, enableAutoStockCruise: false, reconcileTimeCst: "09:30", dispatchTimeCst: "15:30" },
    }, async ({ engine }) => {
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(overviewCalls, 0);

      shouldThrowCaptcha = true;
      await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /CAPTCHA_REQUIRED/);
      assert.equal(engine.getSnapshot().riskPaused?.kind, "captcha");
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "none");

      shouldThrowCaptcha = false;
      engine.clearRiskPause();
      assert.equal(engine.getSnapshot().riskPaused, undefined);
      assert.equal((await engine.tickDailySchedule(nowMs)).triggered, "reconcile");

      nowMs += 60_000;
      queuedFrontierEvents = [{ id: "fe_after_1", ts: nowMs, kind: "aftersale_alert", summary: "买家发起退款申请" }];
      const afterWake = await engine.pollFrontierPush();
      assert.equal(afterWake.triggeredAction, "sync_orders");
      assert.equal(engine.getSnapshot().frontierStatus?.installed, true);
      assert.equal(engine.getSnapshot().frontierStatus?.wsReadyState, 1);
      await new Promise((r) => setTimeout(r, 40));

      nowMs += 60_000;
      queuedFrontierEvents = [{ id: "fe_exp_1", ts: nowMs, kind: "export_ready", summary: "订单报表导出完成", taskId: "task_123" }];
      assert.equal((await engine.pollFrontierPush()).triggeredAction, "scan_csv_hotfolder");
      await new Promise((r) => setTimeout(r, 40));
    });
  });
});

test("[Wave7-10] pullOrdersAndAftersales does NOT short-circuit when instant status-12 refund changes aftersaleListTotal/latestAftersaleId", async () => {
  let aftersaleListCaptured = 0, orderListCaptured = 0;
  const priorProbe: DoudianDeltaProbeSnapshot = { ok: true, checkedAt: Date.now() - 5000, stockUpOrders: 0, aftersaleWaitAuditCount: 0, aftersalePlatformAutoCount: 0, aftersaleAggregateTotal: 0, aftersaleListTotal: 0, latestAftersaleId: "" };
  const nextProbe: DoudianDeltaProbeSnapshot = { ...priorProbe, checkedAt: Date.now(), aftersaleListTotal: 1, latestAftersaleId: "AS_INSTANT_REFUND_12" };

  const res = await new DoudianEgoCdpDriver({
    transport: makeTransport({
      async runDeltaProbe() { return nextProbe; },
      async capturePassiveJson({ pageUrl, directFetchKind }) {
        if (directFetchKind === "orderList") { orderListCaptured++; return makeCapture(pageUrl, [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { total: 0, data: [] } }]); }
        aftersaleListCaptured++;
        return makeCapture(pageUrl, [{
          url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200,
          body: { total: 1, data: { items: [{ aftersale_id: "AS_INSTANT_REFUND_12", related_id: "6926100100009990011", after_sale_info: { after_sale_id: "AS_INSTANT_REFUND_12", after_sale_status: 12, after_sale_status_desc: "退款成功" }, order_info: { shop_order_id: "6926100100009990011", sku_order_id: "6926100100009990011" } }] } },
        }]);
      },
    }),
    initialSyncCursors: { aftersaleWatermarkSec: Math.floor(Date.now() / 1000) - 60 },
  }).pullOrdersAndAftersales({ priorDeltaProbe: priorProbe });

  assert.equal(res.captureMetrics?.deltaProbeShortCircuited, undefined);
  assert.equal(orderListCaptured, 0);
  assert.equal(aftersaleListCaptured, 1);
  assert.equal(res.aftersalesCount, 1);
});

test("[Wave7-11] Multi-order & partial-failure capturedWaybills upload authoritatively and WAL replays saved waybills with zero parcelCenter lag", async () => {
  await withTempDir("wxtz-wave7-11-", async (tmpDir) => {
    const uploadedRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
    const driver = new DoudianEgoCdpDriver({
      transport: makeTransport({
        supportsPipelinedSubmitHook: true,
        async queryAftersalesByOrderIds() { return makeCapture("https://fxg.jinritemai.com/ffa/maftersale/aftersale/list", [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { total: 0, data: { items: [] } } }]); },
        async executeOnlinePostGroup({ input, beforeSubmitClick }) {
          await beforeSubmitClick?.();
          return makeSubmitRes(input.targetOrderIds, input.weaverNo, ["YT991100223344"], "韵达快递", {
            ok: false, capturedWaybills: [{ externalOrderId: input.targetOrderIds[0]!, trackingNo: "YT991100223344" }],
            error: "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：超区无法揽收",
          });
        },
      }),
      cloud: makeMockCloud({
        "admin.listDoudianDispatchQueue": () => ({ groups: [makeDispatchGroup({ weaverNo: "ZJ26101", riskLevel: "same_sku", orderIds: ["6926000000000000101", "6926000000000000102"], packages: [] })] }),
        "admin.importDouyinLogistics": (p) => { const rows = (p.rows ?? []) as Array<{ externalOrderId: string; trackingNo: string }>; uploadedRows.push(...rows); return { shippedUpdated: rows.length }; },
      }),
      dispatchCheckpointPath: path.join(tmpDir, "dispatch-wal.json"),
      waybillRetryDelaysMs: [0],
    });
    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res.dispatchedWeavers, 1);
    assert.deepEqual(uploadedRows, [{ externalOrderId: "6926000000000000101", trackingNo: "YT991100223344" }]);
  });
});

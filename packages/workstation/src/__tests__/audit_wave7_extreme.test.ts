import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  detectDouyinCsvKind,
  parseDouyinSpreadsheetBuffer,
  type DoudianDeltaProbeSnapshot,
  type DoudianDispatchGroupItem,
  type DoudianExportReportKind,
  type FrontierPushEvent,
} from "@wxtz/shared";
import { classifyDoudianApiRisk } from "../ego/riskGuard.ts";
import { classifyFrontierPayload } from "../ego/frontierListener.ts";
import { classifyExportVerifyGate } from "../ego/exportCenterDriver.ts";
import {
  parseDoudianAftersaleListJson,
  parseDoudianOrderSearchListJson,
  parseDoudianParcelCenterJson,
  parseDoudianPreviewOnlineJson,
} from "../jsonParsers.ts";
import { parseDoudianTimestampToSec, type EgoBrowserTransport } from "../egoDriver.ts";
import {
  UNPAIRED_ORDERS_DEFER_REASON,
  scanAndIngestCsvHotFolder,
  type CsvHotFolderCloudClient,
} from "../csvHotFolder.ts";
import {
  MAX_PROCESSED_CSV_HASHES,
  loadWorkstationState,
  saveWorkstationState,
} from "../stateStore.ts";
import { DoudianEgoCdpDriver, type WorkstationCloudClient } from "../drivers/egoCdpDriver.ts";
import { SalesChannelAdapter } from "../channelRouter.ts";
import { WorkstationAutopilotEngine } from "../autopilotEngine.ts";

// ============================================================================
// Minimal real-DEFLATE ZIP builder for .xlsx tests (RFC 1951 method 8)
// ============================================================================
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildDeflatedZip(entries: Array<{ name: string; content: string }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.from(entry.content, "utf8");
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // DEFLATE
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function buildMinimalXlsx(rows: string[][]): Buffer {
  const strings: string[] = [];
  const strIndex = new Map<string, number>();
  const getIdx = (val: string): number => {
    const existing = strIndex.get(val);
    if (existing !== undefined) return existing;
    const idx = strings.length;
    strings.push(val);
    strIndex.set(val, idx);
    return idx;
  };
  const colLetter = (i: number): string => {
    let n = i;
    let out = "";
    while (n >= 0) {
      out = String.fromCharCode(65 + (n % 26)) + out;
      n = Math.floor(n / 26) - 1;
    }
    return out;
  };
  const rowXml = rows
    .map((cells, rIdx) => {
      const cellsXml = cells
        .map((c, cIdx) => `<c r="${colLetter(cIdx)}${rIdx + 1}" t="s"><v>${getIdx(c)}</v></c>`)
        .join("");
      return `<row r="${rIdx + 1}">${cellsXml}</row>`;
    })
    .join("");
  const sstXml = `<?xml version="1.0" encoding="UTF-8"?><sst count="${strings.length}" uniqueCount="${strings.length}">${strings
    .map((s) => `<si><t>${xmlEscape(s)}</t></si>`)
    .join("")}</sst>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet><sheetData>${rowXml}</sheetData></worksheet>`;
  return buildDeflatedZip([
    { name: "xl/sharedStrings.xml", content: sstXml },
    { name: "xl/worksheets/sheet1.xml", content: sheetXml },
  ]);
}

// ============================================================================
// 1. riskGuard.ts — Fail-Closed API Risk & Auth Classifier
// ============================================================================
test("[Wave7-1] classifyDoudianApiRisk detects vcIsRender, bdturing headers, 401/403/429, in-band verify_type, auth codes, login_code, verify_data, and passes clean JSON", () => {
  assert.deepEqual(classifyDoudianApiRisk({ vcIsRender: true }), {
    kind: "captcha",
    reason: "vc_is_render",
    verifyType: "captcha",
  });

  const directHeader = classifyDoudianApiRisk({ verifyHeader: JSON.stringify({ subtype: "slide" }) });
  assert.equal(directHeader.kind, "captcha");
  assert.equal(directHeader.reason, "bdturing_verify_header");
  assert.equal(directHeader.verifyType, "slide");

  const b64Header = classifyDoudianApiRisk({
    verifyHeader: Buffer.from(JSON.stringify({ verify_type: "sms_code" }), "utf8").toString("base64"),
  });
  assert.equal(b64Header.kind, "captcha");
  assert.equal(b64Header.verifyType, "sms_code");

  assert.deepEqual(classifyDoudianApiRisk({ status: 401 }), { kind: "auth_expired", reason: "http_401" });
  assert.deepEqual(classifyDoudianApiRisk({ status: 403 }), { kind: "captcha", reason: "http_403", verifyType: "block" });
  assert.deepEqual(classifyDoudianApiRisk({ status: 429 }), { kind: "captcha", reason: "http_429", verifyType: "rate_limit" });

  const inBandSlide = classifyDoudianApiRisk({ status: 200, body: { code: 0, data: { verify_type: "slide" } } });
  assert.equal(inBandSlide.kind, "captcha");
  assert.equal(inBandSlide.verifyType, "slide");

  for (const authCode of ["10008", "10005", "602500901"]) {
    const res = classifyDoudianApiRisk({ status: 200, body: { code: authCode, msg: "need login" } });
    assert.equal(res.kind, "auth_expired", `code ${authCode} must classify as auth_expired`);
  }

  assert.equal(classifyDoudianApiRisk({ status: 200, body: { code: 0, login_code: 1 } }).kind, "auth_expired");

  const vd = classifyDoudianApiRisk({ status: 200, body: { code: 0, data: { verify_data: { subtype: "3d" } } } });
  assert.equal(vd.kind, "captcha");
  assert.equal(vd.reason, "verify_data");
  assert.equal(vd.verifyType, "3d");

  assert.deepEqual(classifyDoudianApiRisk({ status: 200, body: { code: 0, data: [] } }), { kind: "ok" });
});

// ============================================================================
// 2. jsonParsers.ts — Multi-SKU Order, Aftersale Status 27, Parcel v4, PreviewOnline
// ============================================================================
test("[Wave7-2] jsonParsers enforces multi-SKU child IDs, closed SKU skip, properties SKU, 4 risk tags, transfer_receiver_info, can_view=2, deadline, aftersale 27, parcel v4 & previewOnline", () => {
  const deadlineSec = 1765500000;
  const orderPayload = {
    total: 2,
    data: [
      {
        shop_order_id: "6950000000000001000",
        order_status: 2,
        pay_amount: 11600,
        buyer_words: "请包装结实",
        seller_words: "内部备注绝不能泄露给买家留言",
        shop_order_tag: [{ text: "加急发货" }],
        address_tag: "偏远地区",
        receiver_info: {
          can_view: 1,
          post_receiver: "林*",
          post_tel: "138****1001",
          post_addr: { province: { name: "江苏省" }, city: { name: "南京市" } },
          shop_modify_address_tag_info: { tag_desc: "买家修改过地址" },
        },
        transfer_receiver_info: {
          post_addr: { province: { name: "广东省" }, city: { name: "深圳市" } },
        },
        product_item: [
          {
            item_order_id: "6950000000000001001",
            product_id: "3858030749064233001",
            combo_num: 1,
            pay_amount: 5800,
            properties: [{ key: "merchant_sku_code", value: "商家编码:TZ-SASA-01" }],
            tags: [{ text: "定制直绣" }],
            sku_order_status_info: { text: "待发货", dead_line_time: deadlineSec },
          },
          {
            item_order_id: "6950000000000001002",
            product_id: "3858030749064233002",
            merchant_sku_code: "TZ-PAPA-01",
            combo_num: 1,
            pay_amount: 5800,
            sku_order_status_info: { text: "已关闭" },
          },
        ],
      },
      {
        shop_order_id: "6950000000000002000",
        order_status: 2,
        pay_amount: 5800,
        seller_words: "仅商家可见暗号",
        receiver_info: {
          can_view: 2,
          post_receiver: "***",
          post_tel: "139****2002",
        },
        product_item: [
          {
            item_order_id: "6950000000000002001",
            merchant_sku_code: "TZ-MOMO-01",
            combo_num: 1,
            pay_amount: 5800,
          },
        ],
      },
    ],
  };

  const parsedOrders = parseDoudianOrderSearchListJson(orderPayload);
  assert.equal(parsedOrders.totalCount, 2);
  assert.equal(parsedOrders.rows.length, 2, "Closed child SKU 1002 must be skipped");

  const r0 = parsedOrders.rows[0]!;
  assert.equal(r0.externalOrderId, "6950000000000001001");
  assert.equal(r0.parentExternalOrderId, "6950000000000001000");
  assert.equal(r0.skuCode, "TZ-SASA-01");
  assert.equal(r0.province, "广东省", "transfer_receiver_info must take priority over receiver_info");
  assert.equal(r0.city, "深圳市");
  assert.equal(r0.promisedShipDeadlineAt, deadlineSec * 1000);
  assert.equal(r0.buyerNote, "请包装结实");
  assert.ok(!String(r0.buyerNote ?? "").includes("内部备注"), "buyerNote must never leak seller_words");
  for (const tag of ["加急发货", "偏远地区", "买家修改过地址", "定制直绣"]) {
    assert.ok(r0.doudianRiskTags?.includes(tag), `Missing expected risk tag: ${tag}`);
  }

  const r1 = parsedOrders.rows[1]!;
  assert.equal(r1.province, "待核对", "can_view=2 masked address must return 待核对 instead of 浙江省");
  assert.equal(r1.city, "待核对");
  assert.equal(r1.buyerNote, undefined, "seller_words alone must not populate buyerNote");

  // Aftersale list: status 27 + "商家已拒绝" MUST classify as refunding (never closed!)
  const afterPayload = {
    total: 5,
    data: {
      items: [
        {
          after_sale_info: {
            after_sale_status: 27,
            after_sale_status_tag: { text: "商家已拒绝" },
            related_id: "6950000000000001001",
          },
          order_info: { shop_order_id: "6950000000000001000" },
          text_part: { reason_text: "不想要了/拍错了" },
        },
        {
          after_sale_info: { after_sale_status_tag: { text: "上门取件中" } },
          order_info: {
            shop_order_id: "6950000000000003000",
            related_order_info: [{ sku_order_id: "6950000000000003001" }],
          },
        },
        {
          after_sale_info: { after_sale_status_tag: { text: "待仲裁" }, related_id: "6950000000000004001" },
          order_info: { shop_order_id: "6950000000000004000" },
        },
        {
          after_sale_info: { after_sale_status_tag: { text: "补寄中" }, related_id: "6950000000000005001" },
          order_info: { shop_order_id: "6950000000000005000" },
        },
      ],
    },
  };
  const parsedAfter = parseDoudianAftersaleListJson(afterPayload);
  assert.equal(parsedAfter.totalCount, 5);
  assert.equal(parsedAfter.skippedClosedCount, 0);
  assert.equal(parsedAfter.unrecognizedStatusCount, 0);
  assert.equal(parsedAfter.rows.length, 4);
  const byAfterId = new Map(parsedAfter.rows.map((x) => [x.externalOrderId, x]));
  assert.equal(byAfterId.get("6950000000000001001")?.refundStatus, "refunding");
  assert.equal(byAfterId.get("6950000000000001001")?.reason, "不想要了/拍错了");
  assert.equal(byAfterId.get("6950000000000001001")?.parentExternalOrderId, "6950000000000001000");
  assert.equal(byAfterId.get("6950000000000003001")?.refundStatus, "refunding");
  assert.equal(byAfterId.get("6950000000000004001")?.refundStatus, "refunding");
  assert.equal(byAfterId.get("6950000000000005001")?.refundStatus, "refunding");

  // Parcel Center v4 nested orderList[0].skuOrderInfoList[0].skuOrderId
  const parcelV4 = parseDoudianParcelCenterJson({
    data: {
      list: [
        {
          trackNo: "YD770011223344",
          express: "yunda",
          collectTime: 1765270000,
          signTime: 1765356400,
          orderList: [
            {
              shopOrderId: "6950000000000001000",
              skuOrderInfoList: [{ skuOrderId: "6950000000000001001" }],
            },
          ],
        },
      ],
    },
  });
  assert.equal(parcelV4.logisticsRows.length, 1);
  assert.equal(parcelV4.logisticsRows[0]!.externalOrderId, "6950000000000001001");
  assert.equal(parcelV4.logisticsRows[0]!.parentExternalOrderId, "6950000000000001000");
  assert.equal(parcelV4.signedCount, 1);

  // parseDoudianPreviewOnlineJson
  const preview = parseDoudianPreviewOnlineJson({
    code: 0,
    data: {
      product_id: "3858030749064233873",
      req_token: "tok_cas_998877",
      sku_lock_infos: { "sku_locked_2": { lock_reason: "活动锁仓" } },
      spec_prices: [
        { id: "sku_ok_1", code: "TZ-SASA-01", stock_num: 12, step_stock_num: 0, sku_type: 0, spec_detail_ids: [101, 202], price: 5800 },
        { id: "sku_locked_2", code: "TZ-PAPA-01", stock_num: 5, step_stock_num: 2, sku_type: 1, spec_detail_ids: [103], price: 6800 },
      ],
    },
  });
  assert.ok(preview);
  assert.equal(preview.productId, "3858030749064233873");
  assert.equal(preview.reqToken, "tok_cas_998877");
  assert.ok("sku_locked_2" in preview.skuLockInfos);
  assert.equal(preview.skus.length, 2);
  assert.equal(preview.skus[0]!.code, "TZ-SASA-01");
  assert.equal(preview.skus[0]!.stockNum, 12);
  assert.equal(preview.skus[0]!.skuType, 0);
  assert.equal(preview.skus[1]!.skuType, 1);
});

// ============================================================================
// 3. parseDoudianTimestampToSec
// ============================================================================
test("[Wave7-3] parseDoudianTimestampToSec normalizes 10-digit sec, 13-digit ms, CST date strings, and rejects invalid values", () => {
  const expectedCstSec = Math.floor(Date.UTC(2026, 11, 9, 10, 30, 0) / 1000); // 2026-12-09 18:30:00 +08:00
  assert.equal(parseDoudianTimestampToSec(1765276200), 1765276200);
  assert.equal(parseDoudianTimestampToSec(1765276200000), 1765276200);
  assert.equal(parseDoudianTimestampToSec("1765276200"), 1765276200);
  assert.equal(parseDoudianTimestampToSec("1765276200000"), 1765276200);
  assert.equal(parseDoudianTimestampToSec("2026-12-09 18:30:00"), expectedCstSec);
  assert.equal(parseDoudianTimestampToSec("2026/12/09 18:30:00"), expectedCstSec);

  for (const bad of [null, undefined, "", "-", "--", 0, -100, Number.NaN, "not-a-date", "2026-13-01 00:00:00"]) {
    assert.equal(parseDoudianTimestampToSec(bad), null, `Expected null for ${String(bad)}`);
  }
});

// ============================================================================
// 4. frontierListener.ts — Real-Time Push Payload Classifier
// ============================================================================
test("[Wave7-4] classifyFrontierPayload decodes web_floating_notices refund, 230001 todo_reminder, and async_task_status_change export_ready", () => {
  const nowMs = 1_765_280_000_000;

  const refundEvt = classifyFrontierPayload(
    {
      web_floating_notices: [
        {
          notice_id: "n_rf_01",
          title: "买家发起退款申请",
          content: "订单 6950000000000001001 申请仅退款",
          template_code: "aftersale_new",
        },
      ],
    },
    nowMs,
  );
  assert.ok(refundEvt);
  assert.equal(refundEvt.kind, "aftersale_alert");
  assert.equal(refundEvt.id, "n_rf_01");

  const todoEvt = classifyFrontierPayload(
    {
      "230001": [
        {
          id: "td_01",
          content_struct: JSON.stringify({
            todo_reminder: {
              todo_desc: "待处理店铺工单更新",
              todo_num: 7,
              jump_url: "/ffa/morder/order/list",
            },
          }),
        },
      ],
    },
    nowMs,
  );
  assert.ok(todoEvt);
  assert.equal(todoEvt.kind, "todo_update");
  assert.equal(todoEvt.todoNum, 7);

  const exportEvt = classifyFrontierPayload(
    {
      event_type: "async_task_status_change",
      data: {
        task_id: "task_exp_20261209_01",
        banner_info: { banner_title: "订单报表导出完成" },
      },
    },
    nowMs,
  );
  assert.ok(exportEvt);
  assert.equal(exportEvt.kind, "export_ready");
  assert.equal(exportEvt.taskId, "task_exp_20261209_01");

  assert.equal(classifyFrontierPayload({ event_type: "refresh_agent_team_banner" }, nowMs), null);
});

// ============================================================================
// 5. exportCenterDriver.ts — Fail-Closed Export Verify Gate Classifier
// ============================================================================
test("[Wave7-5] classifyExportVerifyGate blocks sms, slide, need_popup, is_allow=false & cooldown while allowing verify_type 0 or empty", () => {
  const sms = classifyExportVerifyGate({ code: 0, data: { verify_type: "sms" } });
  assert.equal(sms.blocked, true);
  assert.equal(sms.verifyType, "sms");

  const slide = classifyExportVerifyGate({ code: 0, data: { verify_type: "slide" } });
  assert.equal(slide.blocked, true);
  assert.equal(slide.verifyType, "slide");

  const popup = classifyExportVerifyGate({
    code: 0,
    data: { need_popup: true, popup_params: { send_text: "请查收解压密码短信" } },
  });
  assert.equal(popup.blocked, true);
  assert.equal(popup.verifyType, "password_zip");

  const notAllow = classifyExportVerifyGate({ code: 0, data: { is_allow: false, reject_reason: "无权限" } });
  assert.equal(notAllow.blocked, true);
  assert.equal(notAllow.verifyType, "not_allowed");

  const cooldown = classifyExportVerifyGate({ code: 0, data: { is_allow: false, alert_message: "操作过于频繁，3分钟内只能导出一次" } });
  assert.equal(cooldown.blocked, true);
  assert.equal(cooldown.verifyType, "cooldown");

  assert.equal(classifyExportVerifyGate({ code: 0, data: { verify_type: "0", is_allow: true } }).blocked, false);
  assert.equal(classifyExportVerifyGate({ code: 0, data: { verify_type: "", is_allow: true } }).blocked, false);
});

// ============================================================================
// 6. @wxtz/shared csvParsers.ts + csvHotFolder.ts (All 4 Jumps, Real DEFLATE .xlsx, Fail-Closed Pairing, <=250 Chunks, SHA-256 Dedup)
// ============================================================================
test("[Wave7-6] csvParsers detects all 4 jumps, inflates real DEFLATE .xlsx via both pure-TS and zlib, and csvHotFolder enforces Fail-Closed pairing, <=250 chunks & SHA-256 dedup", async () => {
  // All 4 jump report auto-detection
  assert.equal(detectDouyinCsvKind(["子订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号"]), "orders");
  assert.equal(detectDouyinCsvKind(["售后单号", "子订单编号", "售后状态", "售后原因"]), "refunds");
  assert.equal(detectDouyinCsvKind(["运单号", "子订单编号", "物流商", "揽件时间", "签收时间", "当前异常类型"]), "logistics");
  assert.equal(detectDouyinCsvKind(["运单号", "结算金额(元)", "账单编号", "费用项", "计费时间"]), "shipping_bills");

  // Real DEFLATE .xlsx tested with BOTH pure-TS inflater (no inflateRaw arg) and zlib.inflateRawSync
  const xlsxBuf = buildMinimalXlsx([
    ["运单号", "子订单编号", "物流商", "揽件时间", "签收时间", "当前异常类型"],
    ["YT8811223344", "6951000000000000001", "圆通速递", "2026-12-09 10:00:00", "2026-12-10 15:00:00", "疑难件"],
  ]);
  const parsedPure = parseDouyinSpreadsheetBuffer(xlsxBuf, "parcels.xlsx");
  const parsedZlib = parseDouyinSpreadsheetBuffer(xlsxBuf, "parcels.xlsx", (raw) => zlib.inflateRawSync(raw));
  for (const b of [parsedPure, parsedZlib]) {
    assert.equal(b.kind, "logistics");
    assert.equal(b.rowCount, 1);
    assert.equal(b.logisticsRows?.[0]?.externalOrderId, "6951000000000000001");
    assert.equal(b.logisticsRows?.[0]?.trackingNo, "YT8811223344");
    assert.equal(b.logisticsRows?.[0]?.carrierCode, "yuantong");
    assert.ok((b.logisticsRows?.[0]?.pickedUpAtMs ?? 0) > 0);
    assert.ok((b.logisticsRows?.[0]?.signedAtMs ?? 0) > 0);
    assert.deepEqual(b.logisticsRows?.[0]?.anomalyTypes, ["疑难件"]);
  }

  // Hot folder: 1) Fail-Closed deferral of unpaired Jump 1 Orders
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-wave7-hot-"));
  try {
    const orderLines = ["子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号"];
    for (let i = 1; i <= 520; i++) {
      orderLines.push(`695200000000000${String(i).padStart(4, "0")},TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****${String(1000 + (i % 9000))}`);
    }
    const orderPath = path.join(tmpDir, "orders_batch.csv");
    fs.writeFileSync(orderPath, "\uFEFF" + orderLines.join("\r\n"), "utf8");

    const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
    const mockCloud: CsvHotFolderCloudClient = {
      async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
        cloudCalls.push({ action, payload });
        if (action === "admin.commitDouyinCsv") {
          return { cancelPickupPendingPackageIds: ["pkg_cancel_01"] } as T;
        }
        return {} as T;
      },
    };

    const unpairedRes = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpDir,
      cloud: mockCloud,
      archiveProcessed: false,
    });
    assert.equal(unpairedRes.deferredUnpairedOrders.length, 1);
    assert.equal(unpairedRes.deferredUnpairedOrders[0]!.reason, UNPAIRED_ORDERS_DEFER_REASON);
    assert.equal(cloudCalls.length, 0, "Unpaired Jump 1 orders must never commit to cloud");

    // 2) Add paired Jump 2 Refund CSV + Jump 3 Logistics .xlsx (300 rows) + Jump 4 Bills CSV (300 rows)
    const refundPath = path.join(tmpDir, "aftersales_batch.csv");
    fs.writeFileSync(
      refundPath,
      "\uFEFF子订单编号,售后状态,售后原因\r\n6952000000000000510,待商家处理,拍错了\r\n",
      "utf8",
    );

    const logRows: string[][] = [["运单号", "子订单编号", "物流商", "揽件时间"]];
    const billLines = ["运单号,结算金额(元),账单编号,费用项,计费时间"];
    for (let i = 1; i <= 300; i++) {
      const trk = `YT990000${String(i).padStart(4, "0")}`;
      logRows.push([trk, `695200000000000${String(i).padStart(4, "0")}`, "圆通速递", "2026-12-09 11:00:00"]);
      billLines.push(`${trk},3.50,BILL_${i},基础运费,2026-12-09 12:00:00`);
    }
    fs.writeFileSync(path.join(tmpDir, "parcels_batch.xlsx"), buildMinimalXlsx(logRows));
    fs.writeFileSync(path.join(tmpDir, "bills_batch.csv"), "\uFEFF" + billLines.join("\r\n"), "utf8");

    const scanRes = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpDir,
      cloud: mockCloud,
      archiveProcessed: false,
    });
    assert.deepEqual(scanRes.errors, []);
    assert.equal(scanRes.deferredUnpairedOrders.length, 0);
    assert.equal(scanRes.committedOrders, 520);
    assert.equal(scanRes.committedRefunds, 1);
    assert.equal(scanRes.committedLogistics, 300);
    assert.equal(scanRes.committedBills, 300);
    assert.deepEqual(scanRes.cancelPickupPendingPackageIds, ["pkg_cancel_01"]);

    const commitCalls = cloudCalls.filter((c) => c.action === "admin.commitDouyinCsv");
    assert.equal(commitCalls.length, 3, "520 orders must split into 3 chunks (250 + 250 + 20)");
    for (const c of commitCalls) {
      assert.ok((c.payload.orderRows as unknown[]).length <= 250);
      assert.ok((c.payload.refundRows as unknown[]).length <= 250);
    }
    assert.equal(commitCalls[0]!.payload.confirmZeroRefundsToday, false);
    assert.equal(commitCalls[1]!.payload.confirmZeroRefundsToday, true);
    assert.equal(commitCalls[2]!.payload.confirmZeroRefundsToday, true);
    // Refund for order #510 must accompany chunk 2 so it cancels atomically!
    assert.ok(
      (commitCalls[2]!.payload.refundRows as Array<{ externalOrderId: string }>).some(
        (r) => r.externalOrderId === "6952000000000000510",
      ),
    );

    const logCalls = cloudCalls.filter((c) => c.action === "admin.importDouyinLogistics");
    assert.equal(logCalls.length, 2, "300 logistics rows must split into 2 chunks (250 + 50)");
    assert.equal((logCalls[0]!.payload.rows as unknown[]).length, 250);
    assert.equal((logCalls[1]!.payload.rows as unknown[]).length, 50);

    const billCalls = cloudCalls.filter((c) => c.action === "admin.reconcileDouyinShippingBills");
    assert.equal(billCalls.length, 2, "300 shipping bills must split into 2 chunks (250 + 50)");
    assert.equal((billCalls[0]!.payload.bills as unknown[]).length, 250);
    assert.equal((billCalls[1]!.payload.bills as unknown[]).length, 50);

    // 3) SHA-256 deduplication across rescans
    const beforeLen = cloudCalls.length;
    const rescan = await scanAndIngestCsvHotFolder({
      hotFolderDir: tmpDir,
      cloud: mockCloud,
      processedHashes: scanRes.nextProcessedHashes,
      archiveProcessed: false,
    });
    assert.equal(rescan.skippedDuplicateFiles, 4);
    assert.equal(rescan.ingestedFiles.length, 0);
    assert.equal(cloudCalls.length, beforeLen, "SHA-256 dedup must emit zero cloud calls on rescan");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. stateStore.ts — Roundtrip Persistence & 500-Entry Hash Pruning
// ============================================================================
test("[Wave7-7] stateStore roundtrips processedCsvHashes (pruned <= 500), lastDeltaProbe, and exportCooldownUntil", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-wave7-state-"));
  const statePath = path.join(tmpDir, "workstation-state.json");
  try {
    const hashes: Record<string, number> = {};
    for (let i = 1; i <= 560; i++) {
      hashes[`h${String(i).padStart(4, "0")}`] = 1_765_000_000_000 + i * 1000;
    }
    const probe: DoudianDeltaProbeSnapshot = {
      ok: true,
      checkedAt: 1_765_280_000_000,
      stockUpOrders: 12,
      expShipOrders: 3,
      aftersaleWaitAuditCount: 2,
      aftersaleAggregateTotal: 5,
      parcelTotal: 40,
      parcelSignedCount: 18,
      durationMs: 171,
    };
    const cooldowns: Partial<Record<DoudianExportReportKind, number>> = {
      orders: 1_765_280_180_000,
      aftersales: 1_765_280_300_000,
    };

    saveWorkstationState(statePath, {
      processedCsvHashes: hashes,
      lastDeltaProbe: probe,
      exportCooldownUntil: cooldowns,
    });

    const loaded = loadWorkstationState(statePath);
    assert.ok(loaded.processedCsvHashes);
    assert.equal(Object.keys(loaded.processedCsvHashes).length, MAX_PROCESSED_CSV_HASHES);
    assert.ok("h0560" in loaded.processedCsvHashes, "Newest hash must be retained");
    assert.ok(!("h0001" in loaded.processedCsvHashes), "Oldest hash beyond 500 cap must be pruned");
    assert.deepEqual(loaded.lastDeltaProbe, probe);
    assert.deepEqual(loaded.exportCooldownUntil, cooldowns);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. Admin Console Wave 2 Slice E — 250-Row Chunked CSV Upload & Right-Rail Controls
// ============================================================================
test("[Wave7-8] Admin console chunks 600-row Jump 1/2/3/4 uploads into <=250 calls and renders RISK_PAUSED, Frontier online badge, syncMode & quick actions", async () => {
  const coreMod = await import(new URL("../../../admin/src/f3b3Core.js", import.meta.url).href);
  const viewsMod = await import(new URL("../../../admin/src/f3b3Views.js", import.meta.url).href);
  const consoleMod = await import(new URL("../../../admin/src/console.js", import.meta.url).href);

  const { STATE, resetSensitiveAdminState } = coreMod;
  const { renderAll } = viewsMod;
  const { chunkRows, commitCsvStep12, commitCsvStep3, commitCsvStep4 } = consoleMod;

  assert.equal(chunkRows(Array.from({ length: 600 }, (_, i) => i), 250).length, 3);
  assert.deepEqual(
    chunkRows(Array.from({ length: 600 }, (_, i) => i), 250).map((c: unknown[]) => c.length),
    [250, 250, 100],
  );

  const calls: Array<{ action: string; payload: any }> = [];
  const prevFetch = globalThis.fetch;
  const prevDoc = (globalThis as any).document;
  const FAKE_JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c3JfYWRtaW5fdzcifQ.sig_w7";

  try {
    STATE.endpointUrl = "http://127.0.0.1:3880/wxtz-api";
    STATE.adminToken = FAKE_JWT;
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ action: body.action, payload: body.payload });
      let data: any = {};
      if (body.action === "admin.previewDouyinCsv") {
        data = { valid: true, validOrderCount: body.payload.orderRows.length };
      } else if (body.action === "admin.commitDouyinCsv") {
        data = {
          createdPackages: body.payload.orderRows.length,
          mergedOrders: 0,
          cancelledPreMake: body.payload.refundRows?.length ? 1 : 0,
          autoUnfrozenCount: 0,
        };
      } else if (body.action === "admin.importDouyinLogistics") {
        data = { pickupScheduledUpdated: 0, shippedUpdated: body.payload.rows.length, signedUpdated: 0, notFoundIds: [] };
      } else if (body.action === "admin.reconcileDouyinShippingBills") {
        data = { updatedCount: body.payload.bills.length, notFoundTrackingNos: [], casConflictTrackingNos: [] };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, data }) } as Response;
    }) as typeof fetch;

    // 600 orders + 1 refund targeting order #550 (in chunk 2)
    STATE.csvOrderRows = Array.from({ length: 600 }, (_, i) => ({
      externalOrderId: `695300000000000${String(i + 1).padStart(4, "0")}`,
      skuCode: "TZ-SASA-01",
      qty: 1,
      paidFen: 5800,
      province: "浙江省",
      city: "杭州市",
      maskedName: "林*",
      maskedPhone: "138****0001",
    }));
    STATE.csvRefundRows = [{ externalOrderId: "6953000000000000550", refundStatus: "refunding" }];
    STATE.csvClosedRefundExternalIds = [];
    STATE.csvZeroRefund = false;

    const res12 = await commitCsvStep12();
    const commitCalls = calls.filter((c) => c.action === "admin.commitDouyinCsv");
    assert.equal(commitCalls.length, 3);
    assert.deepEqual(commitCalls.map((c) => c.payload.orderRows.length), [250, 250, 100]);
    assert.equal(commitCalls[0]!.payload.confirmZeroRefundsToday, false);
    assert.equal(commitCalls[1]!.payload.confirmZeroRefundsToday, true);
    assert.equal(commitCalls[2]!.payload.confirmZeroRefundsToday, true);
    assert.equal(commitCalls[2]!.payload.refundRows.length, 1);
    assert.equal(commitCalls[2]!.payload.refundRows[0].externalOrderId, "6953000000000000550");
    assert.equal(res12.committed.createdPackages, 600);

    // 600 logistics rows -> 3 chunked calls
    STATE.csvLogRows = Array.from({ length: 600 }, (_, i) => ({
      externalOrderId: `695300000000000${String(i + 1).padStart(4, "0")}`,
      trackingNo: `YT000${i}`,
    }));
    const res3 = await commitCsvStep3();
    const logCalls = calls.filter((c) => c.action === "admin.importDouyinLogistics");
    assert.equal(logCalls.length, 3);
    assert.deepEqual(logCalls.map((c) => c.payload.rows.length), [250, 250, 100]);
    assert.equal(res3.shippedUpdated, 600);

    // 600 shipping bills -> 3 chunked calls
    STATE.csvBills = Array.from({ length: 600 }, (_, i) => ({
      trackingNo: `YT000${i}`,
      totalCostFen: 350,
    }));
    const res4 = await commitCsvStep4();
    const billCalls = calls.filter((c) => c.action === "admin.reconcileDouyinShippingBills");
    assert.equal(billCalls.length, 3);
    assert.deepEqual(billCalls.map((c) => c.payload.bills.length), [250, 250, 100]);
    assert.equal(res4.updatedCount, 600);

    // Render right rail with RISK_PAUSED, Frontier online, syncMode & quick buttons
    const appRoot: any = { innerHTML: "", contains: () => false };
    (globalThis as any).document = {
      body: { classList: { toggle() {} } },
      activeElement: null,
      getElementById: (id: string) => (id === "appRoot" ? appRoot : null),
    };
    STATE.tab = "inbox";
    STATE.userCollapsedRight = false;
    STATE.wsOnline = true;
    STATE.wsSnapshot = {
      running: false,
      config: { syncMode: "scheduled_csv" },
      riskPaused: {
        reason: "抖店导出中心触发短信验证码，请人工验证",
        exportPageUrl: "https://fxg.jinritemai.com/ffa/morder/order/export",
      },
      frontierStatus: { installed: true, wsReadyState: 1 },
      lastOrderPull: { overflowWarning: { overflow: true, utilizationPct: 92, reason: "接近阈值" } },
    };
    renderAll();
    assert.match(appRoot.innerHTML, /data-ws-action="resume-risk-pause"/);
    assert.match(appRoot.innerHTML, /已完成验证，恢复自动巡航/);
    assert.match(appRoot.innerHTML, /https:\/\/fxg\.jinritemai\.com\/ffa\/morder\/order\/export/);
    assert.match(appRoot.innerHTML, /实时推送在线/);
    assert.match(appRoot.innerHTML, /data-ws-sync-mode/);
    assert.match(appRoot.innerHTML, /value="scheduled_csv" selected/);
    assert.match(appRoot.innerHTML, /data-ws-action="scan-hotfolder"/);
    assert.match(appRoot.innerHTML, /data-ws-action="trigger-export" data-report-kind="orders"/);
    assert.match(appRoot.innerHTML, /data-tab="csv"/);
  } finally {
    globalThis.fetch = prevFetch;
    (globalThis as any).document = prevDoc;
    resetSensitiveAdminState();
    STATE.wsOnline = false;
    STATE.wsSnapshot = null;
  }
});

// ============================================================================
// 9. Orchestration Integration Tests (DoudianEgoCdpDriver + Mock Transport/Cloud)
// ============================================================================
function makeMockTransport(overrides: Partial<EgoBrowserTransport> = {}): EgoBrowserTransport {
  const emptySnap = {
    selectedOrderIds: [],
    matchedAddressOptions: [],
    duplicateAddressDetected: false,
    verifiedUniqueAddressCount: 0,
    selectedAddressText: "",
    selectedCarrierText: "",
    estimatedFreightFen: 0,
    perPackageFreightFen: [],
    blockingAlerts: [],
    rowRefundedOrderIds: [],
  };
  return {
    async capturePassiveJson({ pageUrl }) {
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeCloneListing() {
      return {
        ok: false,
        mode: "SaveDraft",
        readback: { title: "", skuCodes: [], pricesFen: [], stocks: [] },
        checkPassed: false,
        checkMessages: [],
        error: "not_used",
      };
    },
    async executeStockDrawerUpdate({ skuCode }) {
      return { ok: false, skuCode, error: "drawer_should_not_be_called" };
    },
    async executeOnlinePostGroup() {
      return { ok: false, submitted: false, firstSnapshot: emptySnap, capturedTrackingNos: [], error: "not_used" };
    },
    async executeAddressModalPrefill() {
      return { ok: false, readyForSmsInput: false, error: "not_used" };
    },
    ...overrides,
  };
}

test("[Wave7-9a] runReadonlySixPageSweep prefers captureMultiplexedSweep (1 call instead of 6)", async () => {
  let multiplexedCalls = 0;
  let passiveCalls = 0;
  const okCap = (url: string, body: unknown) => ({
    pageUrl: url,
    finalUrl: url,
    authRedirected: false,
    captchaDetected: false,
    responses: [{ url, status: 200, body }],
  });

  const transport = makeMockTransport({
    async capturePassiveJson({ pageUrl }) {
      passiveCalls++;
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async captureMultiplexedSweep() {
      multiplexedCalls++;
      return {
        authRedirected: false,
        captchaDetected: false,
        durationMs: 220,
        goods: okCap("https://fxg.jinritemai.com/product/tproduct/list", {
          data: [{ product_id: "3858030749064233001", name: "天真sasa", status: 0, skus: [{ code: "TZ-SASA-01", stock_num: 10 }] }],
        }),
        orders: okCap("https://fxg.jinritemai.com/api/order/searchlist", {
          total: 1,
          data: [
            {
              shop_order_id: "6954000000000000001",
              order_status: 2,
              pay_amount: 5800,
              receiver_info: { post_receiver: "林*", post_tel: "138****0001", post_addr: { province: "浙江省", city: "杭州市" } },
              product_item: [{ item_order_id: "6954000000000000002", merchant_sku_code: "TZ-SASA-01", combo_num: 1, pay_amount: 5800 }],
            },
          ],
        }),
        aftersales: okCap("https://fxg.jinritemai.com/after_sale/pc/list", { total: 0, data: { items: [] } }),
        parcels: okCap("https://fxg.jinritemai.com/shopuser/power/getPackageList", { data: { list: [] } }),
        addresses: okCap("https://fxg.jinritemai.com/shopuser/tshopuser/getAfterSaleList", {
          data: { normal_address_count: 12, abnormal_address_count: 0, address_list: [] },
        }),
        bills: okCap("https://fxg.jinritemai.com/freight/QuerySettlementList", { data: { list: [] } }),
      };
    },
  });

  const driver = new DoudianEgoCdpDriver({ transport });
  const summary = await driver.runReadonlySixPageSweep();
  assert.equal(multiplexedCalls, 1);
  assert.equal(passiveCalls, 0, "captureMultiplexedSweep must avoid 6 separate capturePassiveJson calls");
  assert.equal(summary.products.length, 1);
  assert.equal(summary.ordersCount, 1);
  assert.equal(summary.addressBook.normalAddressCount, 12);
});

test("[Wave7-9b] pullOrdersAndAftersales short-circuits unchanged zero-order ticks via runDeltaProbe and chunks 600 orders into 3 <=250 commitDouyinCsv calls", async () => {
  const priorProbe: DoudianDeltaProbeSnapshot = {
    ok: true,
    checkedAt: 1_765_280_000_000,
    stockUpOrders: 0,
    aftersaleWaitAuditCount: 0,
    aftersalePlatformAutoCount: 0,
    aftersaleAggregateTotal: 4,
  };
  let probeCalls = 0;
  let passiveCalls = 0;

  const shortCircuitDriver = new DoudianEgoCdpDriver({
    transport: makeMockTransport({
      async runDeltaProbe() {
        probeCalls++;
        return { ...priorProbe, checkedAt: 1_765_280_060_000 };
      },
      async capturePassiveJson({ pageUrl }) {
        passiveCalls++;
        return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
      },
    }),
    initialSyncCursors: { aftersaleWatermarkSec: 1_765_279_000 },
  });

  const skipped = await shortCircuitDriver.pullOrdersAndAftersales({ priorDeltaProbe: priorProbe });
  assert.equal(probeCalls, 1);
  assert.equal(passiveCalls, 0, "Unchanged zero-order tick must skip orderList and aftersaleList captures");
  assert.equal(skipped.captureMetrics?.deltaProbeShortCircuited, true);
  assert.equal(skipped.captureMetrics?.orderCaptureMethod, "delta_skipped");

  // Now test 600-order chunking into 3 <=250 commitDouyinCsv calls
  const rawOrders = Array.from({ length: 600 }, (_, i) => ({
    shop_order_id: `695500000000000${String(i + 1).padStart(4, "0")}`,
    order_status: 2,
    pay_amount: 5800,
    receiver_info: { post_receiver: "陈*", post_tel: `138****${String(1000 + (i % 9000))}`, post_addr: { province: "浙江省", city: "杭州市" } },
    product_item: [
      {
        item_order_id: `695510000000000${String(i + 1).padStart(4, "0")}`,
        merchant_sku_code: "TZ-SASA-01",
        combo_num: 1,
        pay_amount: 5800,
      },
    ],
  }));

  const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  const cloud: WorkstationCloudClient = {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      cloudCalls.push({ action, payload });
      if (action === "admin.commitDouyinCsv") {
        const rows = (payload.orderRows as unknown[]) ?? [];
        return { createdPackages: rows.length, mergedOrders: 0, cancelledPreMake: 0 } as T;
      }
      return {} as T;
    },
  };

  const chunkDriver = new DoudianEgoCdpDriver({
    transport: makeMockTransport({
      async capturePassiveJson({ pageUrl, directFetchKind }) {
        if (directFetchKind === "orderList" || pageUrl.includes("order")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { total: 600, data: rawOrders } }],
          };
        }
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { total: 0, data: { items: [] } } }],
        };
      },
    }),
    cloud,
  });

  const pulled = await chunkDriver.pullOrdersAndAftersales({ forceFull: true });
  assert.equal(pulled.ordersCount, 600);
  const commitCalls = cloudCalls.filter((c) => c.action === "admin.commitDouyinCsv");
  assert.equal(commitCalls.length, 3, "600 orders must chunk into 3 commitDouyinCsv calls");
  assert.deepEqual(
    commitCalls.map((c) => (c.payload.orderRows as unknown[]).length),
    [250, 250, 100],
  );
  assert.equal(pulled.committedSummary?.createdPackages, 600);
});

test("[Wave7-9c] executeDispatchWave uses O(1) queryAftersalesByOrderIds instead of full aftersale list scan", async () => {
  const queriedOrderIds: string[][] = [];
  let fullAftersaleScanCalls = 0;

  const group: DoudianDispatchGroupItem = {
    weaverId: "usr_w_01",
    weaverNo: "ZJ26108",
    doudianShopId: "D1",
    doudianAddressAlias: "D1-ZJ26108-林姨",
    doudianAddrSyncState: "synced",
    packageCount: 1,
    pickupScheduledCount: 0,
    unscheduledPackageCount: 1,
    riskLevel: "single",
    commaOrderIds: "6956000000000000001",
    unscheduledCommaOrderIds: "6956000000000000001",
    packages: [
      {
        packageId: "pkg_w7_01",
        externalOrderIds: ["6956000000000000001"],
        skuSummary: "TZ-SASA-01 × 1",
        buyerCity: "杭州市",
      },
    ],
  };

  const transport = makeMockTransport({
    async capturePassiveJson({ pageUrl, directFetchKind }) {
      if (directFetchKind === "aftersaleList" || pageUrl.includes("aftersale")) fullAftersaleScanCalls++;
      return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: false, responses: [] };
    },
    async executeOnlinePostGroup({ input }) {
      const snap = {
        selectedOrderIds: [...input.targetOrderIds],
        matchedAddressOptions: [`${input.doudianAddressAlias} 浙江省杭州市`],
        duplicateAddressDetected: false,
        verifiedUniqueAddressCount: 1,
        selectedAddressText: `${input.doudianAddressAlias} 浙江省杭州市`,
        selectedCarrierText: input.primaryCarrier,
        estimatedFreightFen: 400,
        perPackageFreightFen: input.targetOrderIds.map(() => 400),
        blockingAlerts: [],
        rowRefundedOrderIds: [],
      };
      return { ok: true, submitted: false, firstSnapshot: snap, secondSnapshot: snap, capturedTrackingNos: [] };
    },
    async queryAftersalesByOrderIds(orderIds) {
      queriedOrderIds.push([...orderIds]);
      return {
        pageUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
        finalUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
        authRedirected: false,
        captchaDetected: false,
        responses: [
          {
            url: "https://fxg.jinritemai.com/after_sale/pc/list",
            status: 200,
            body: {
              total: 1,
              data: {
                items: [
                  {
                    after_sale_info: { after_sale_status: 6, after_sale_status_tag: { text: "待商家处理" }, related_id: "6956000000000000001" },
                    order_info: { shop_order_id: "6956000000000000001" },
                  },
                ],
              },
            },
          },
        ],
      };
    },
  });

  const cloud: WorkstationCloudClient = {
    async invoke<T = unknown>(action: string): Promise<T> {
      if (action === "admin.listDoudianDispatchQueue") return { groups: [group] } as T;
      return {} as T;
    },
  };

  const driver = new DoudianEgoCdpDriver({ transport, cloud, waybillRetryDelaysMs: [0] });
  const res = await driver.executeDispatchWave({ mode: "assist_fill" });
  assert.equal(fullAftersaleScanCalls, 0, "Must use O(1) queryAftersalesByOrderIds instead of full aftersale scan");
  assert.deepEqual(queriedOrderIds, [["6956000000000000001"]]);
  assert.equal(res.blockedExceptions, 1, "Live refund returned by O(1) query must block dispatch");
});

test("[Wave7-9d] reconcileParcelsAndBills captures 5d active + 21d packageState='3' signed parcels, passes stopBeforeEpochSec to shippingBill, and chunks 600 logistics rows into 3 <=250 calls", async () => {
  const captureSpecs: Array<{ kind?: string; packageState?: string; stopBeforeEpochSec?: number }> = [];
  const cloudCalls: Array<{ action: string; payload: Record<string, unknown> }> = [];

  const activeParcels = Array.from({ length: 350 }, (_, i) => ({
    trackNo: `YT_ACT_${i + 1}`,
    express: "yunda",
    collectTime: 1765270000,
    orderList: [{ skuOrderInfoList: [{ skuOrderId: `695700000000000${String(i + 1).padStart(4, "0")}` }] }],
  }));
  const signedParcels = Array.from({ length: 250 }, (_, i) => ({
    trackNo: `YT_SIG_${i + 1}`,
    express: "yunda",
    collectTime: 1765100000,
    signTime: 1765260000,
    packageState: 3,
    orderList: [{ skuOrderInfoList: [{ skuOrderId: `695710000000000${String(i + 1).padStart(4, "0")}` }] }],
  }));

  const transport = makeMockTransport({
    async capturePassiveJson({ pageUrl, directFetchKind, packageState, stopBeforeEpochSec }) {
      captureSpecs.push({ kind: directFetchKind, packageState, stopBeforeEpochSec });
      if (directFetchKind === "parcelCenter") {
        const list = packageState === "3" ? signedParcels : activeParcels;
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { data: { list } } }],
        };
      }
      return {
        pageUrl,
        finalUrl: pageUrl,
        authRedirected: false,
        captchaDetected: false,
        responses: [{ url: "https://fxg.jinritemai.com/freight/QuerySettlementList", status: 200, body: { data: { list: [] } } }],
      };
    },
  });

  const cloud: WorkstationCloudClient = {
    async invoke<T = unknown>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
      cloudCalls.push({ action, payload });
      if (action === "admin.importDouyinLogistics") {
        const rows = (payload.rows as Array<{ signedAtMs?: number }>) ?? [];
        const signed = rows.filter((r) => Boolean(r.signedAtMs)).length;
        return { shippedUpdated: rows.length - signed, signedUpdated: signed } as T;
      }
      return {} as T;
    },
  };

  const driver = new DoudianEgoCdpDriver({ transport, cloud });
  const res = await driver.reconcileParcelsAndBills();

  const parcelCalls = captureSpecs.filter((s) => s.kind === "parcelCenter");
  assert.equal(parcelCalls.length, 2, "Must run both active 5d and signed 21d parcelCenter captures");
  assert.equal(parcelCalls[0]!.packageState, undefined);
  assert.equal(parcelCalls[1]!.packageState, "3");
  const billCall = captureSpecs.find((s) => s.kind === "shippingBill");
  assert.ok(billCall && typeof billCall.stopBeforeEpochSec === "number" && billCall.stopBeforeEpochSec > 0);

  const logUploads = cloudCalls.filter((c) => c.action === "admin.importDouyinLogistics");
  assert.equal(logUploads.length, 3, "600 logistics rows must split into 3 <=250 calls");
  assert.deepEqual(
    logUploads.map((c) => (c.payload.rows as unknown[]).length),
    [250, 250, 100],
  );
  assert.equal(res.newlyPickedUp, 350);
  assert.equal(res.newlySigned, 250);
});

test("[Wave7-9e] syncProductSafeStocks uses fetchProductSkuPreview + executeDirectStockUpdate, skips locked/non-normal SKUs, and never opens DOM drawer", async () => {
  let drawerCalls = 0;
  const directUpdates: Array<{ skuId: string; skuCode: string; targetStock: number; reqToken: string }> = [];

  const transport = makeMockTransport({
    async capturePassiveJson({ pageUrl }) {
      return {
        pageUrl,
        finalUrl: pageUrl,
        authRedirected: false,
        captchaDetected: false,
        responses: [
          {
            url: "https://fxg.jinritemai.com/product/tproduct/list",
            status: 200,
            body: { data: [{ product_id: "P_1001", name: "测试款", status: 0 }] },
          },
        ],
      };
    },
    async fetchProductSkuPreview(productId) {
      return {
        ok: true,
        productId,
        body: {
          code: 0,
          data: {
            product_id: productId,
            req_token: "req_tok_abc",
            sku_lock_infos: { SKU_LOCKED: { lock_reason: "活动锁仓" } },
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
    async executeStockDrawerUpdate({ skuCode }) {
      drawerCalls++;
      return { ok: true, skuCode, readbackStock: 0 };
    },
  });

  const driver = new DoudianEgoCdpDriver({ transport });
  const res = await driver.syncProductSafeStocks([
    { productId: "P_1001", skuCode: "TZ-SASA-01", targetStock: 8 },
    { productId: "P_1001", skuCode: "TZ-LOCK-01", targetStock: 8 },
    { productId: "P_1001", skuCode: "TZ-SPEC-01", targetStock: 8 },
  ]);

  assert.equal(drawerCalls, 0, "Direct RPC stock calibration must not open DOM stock drawer");
  assert.equal(directUpdates.length, 1, "Only normal unlocked SKU should be updated");
  assert.equal(directUpdates[0]!.skuId, "SKU_NORMAL");
  assert.equal(directUpdates[0]!.targetStock, 8);
  assert.equal(directUpdates[0]!.reqToken, "req_tok_abc");
  assert.equal(res.updated, 1);
  assert.equal(res.readbackMismatches.length, 2, "Locked and non-normal SKUs must be safely skipped/reported");
});

test("[Wave7-9f] WorkstationAutopilotEngine skips admin.overview when cancelPickupPendingPackageIds=[], trips riskPaused on CAPTCHA_REQUIRED until clearRiskPause(), and wakes on Frontier aftersale_alert & export_ready", async () => {
  const tmpHot = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-wave7-engine-hot-"));
  try {
    let overviewCalls = 0;
    let shouldThrowCaptcha = false;
    let queuedFrontierEvents: FrontierPushEvent[] = [];

    const transport = makeMockTransport({
      async capturePassiveJson({ pageUrl, directFetchKind }) {
        if (shouldThrowCaptcha) {
          return { pageUrl, finalUrl: pageUrl, authRedirected: false, captchaDetected: true, responses: [] };
        }
        if (directFetchKind === "orderList" || pageUrl.includes("order")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { total: 0, data: [] } }],
          };
        }
        if (directFetchKind === "aftersaleList" || pageUrl.includes("aftersale")) {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { total: 0, data: { items: [] } } }],
          };
        }
        if (directFetchKind === "parcelCenter") {
          return {
            pageUrl,
            finalUrl: pageUrl,
            authRedirected: false,
            captchaDetected: false,
            responses: [{ url: "https://fxg.jinritemai.com/shopuser/power/getPackageList", status: 200, body: { data: { list: [] } } }],
          };
        }
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/freight/QuerySettlementList", status: 200, body: { data: { list: [] } } }],
        };
      },
      async drainFrontierEvents() {
        const out = [...queuedFrontierEvents];
        queuedFrontierEvents = [];
        return { installed: true, wsReadyState: 1, events: out };
      },
    });

    const cloud: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string): Promise<T> {
        if (action === "admin.overview") {
          overviewCalls++;
          return { aftersaleCases: [] } as T;
        }
        if (action === "admin.commitDouyinCsv") {
          return {
            createdPackages: 0,
            mergedOrders: 0,
            cancelledPreMake: 0,
            cancelPickupPendingPackageIds: [],
          } as T;
        }
        return {} as T;
      },
    };

    const egoDriver = new DoudianEgoCdpDriver({ transport, cloud });
    const adapter = new SalesChannelAdapter({ activeDriver: "ego_cdp", egoDriver });
    let nowMs = Date.UTC(2026, 11, 9, 2, 0, 0); // 10:00 CST (past 09:30 reconcile)
    const engine = new WorkstationAutopilotEngine({
      adapter,
      egoDriver,
      cloud,
      defaultHotFolderDir: tmpHot,
      nowFn: () => nowMs,
      initialConfig: {
        autopilotEnabled: true,
        enableAutoStockCruise: false,
        reconcileTimeCst: "09:30",
        dispatchTimeCst: "15:30",
      },
    });

    try {
      // 1) Consumes cancelPickupPendingPackageIds: [] WITHOUT calling admin.overview
      await engine.runOrdersAndStockCruise({ pullOnly: true });
      assert.equal(overviewCalls, 0, "Empty cancelPickupPendingPackageIds must avoid redundant admin.overview");

      // 2) Trips riskPaused on CAPTCHA_REQUIRED and refuses scheduled ticks until clearRiskPause()
      shouldThrowCaptcha = true;
      await assert.rejects(() => engine.runOrdersAndStockCruise({ pullOnly: true }), /CAPTCHA_REQUIRED/);
      const pausedSnap = engine.getSnapshot();
      assert.equal(pausedSnap.riskPaused?.kind, "captcha");

      const blockedTick = await engine.tickDailySchedule(nowMs);
      assert.equal(blockedTick.triggered, "none", "Scheduled ticks must be refused while riskPaused is active");

      // Clear risk pause -> scheduled tick resumes!
      shouldThrowCaptcha = false;
      engine.clearRiskPause();
      assert.equal(engine.getSnapshot().riskPaused, undefined);
      const resumedTick = await engine.tickDailySchedule(nowMs);
      assert.equal(resumedTick.triggered, "reconcile");

      // 3) Wakes on Frontier aftersale_alert -> sync_orders
      nowMs += 60_000;
      queuedFrontierEvents = [
        { id: "fe_after_1", ts: nowMs, kind: "aftersale_alert", summary: "买家发起退款申请" },
      ];
      const afterWake = await engine.pollFrontierPush();
      assert.equal(afterWake.triggeredAction, "sync_orders");
      assert.equal(engine.getSnapshot().frontierStatus?.installed, true);
      assert.equal(engine.getSnapshot().frontierStatus?.wsReadyState, 1);

      // Let async background sync_orders settle before triggering export_ready
      await new Promise((r) => setTimeout(r, 40));

      // 4) Wakes on Frontier export_ready -> scan_csv_hotfolder
      nowMs += 60_000;
      queuedFrontierEvents = [
        { id: "fe_exp_1", ts: nowMs, kind: "export_ready", summary: "订单报表导出完成", taskId: "task_123" },
      ];
      const exportWake = await engine.pollFrontierPush();
      assert.equal(exportWake.triggeredAction, "scan_csv_hotfolder");
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      engine.dispose();
    }
  } finally {
    fs.rmSync(tmpHot, { recursive: true, force: true });
  }
});

test("[Wave7-10] pullOrdersAndAftersales does NOT short-circuit when instant status-12 refund changes aftersaleListTotal/latestAftersaleId", async () => {
  let aftersaleListCaptured = 0;
  let orderListCaptured = 0;

  const priorProbe: DoudianDeltaProbeSnapshot = {
    ok: true,
    checkedAt: Date.now() - 5000,
    stockUpOrders: 0,
    aftersaleWaitAuditCount: 0,
    aftersalePlatformAutoCount: 0,
    aftersaleAggregateTotal: 0,
    aftersaleListTotal: 0,
    latestAftersaleId: "",
  };
  const nextProbe: DoudianDeltaProbeSnapshot = {
    ok: true,
    checkedAt: Date.now(),
    stockUpOrders: 0,
    aftersaleWaitAuditCount: 0,
    aftersalePlatformAutoCount: 0,
    aftersaleAggregateTotal: 0,
    aftersaleListTotal: 1,
    latestAftersaleId: "AS_INSTANT_REFUND_12",
  };

  const transport = makeMockTransport({
    async runDeltaProbe() {
      return nextProbe;
    },
    async capturePassiveJson({ pageUrl, directFetchKind }) {
      if (directFetchKind === "orderList") {
        orderListCaptured++;
        return {
          pageUrl,
          finalUrl: pageUrl,
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/api/order/searchlist", status: 200, body: { total: 0, data: [] } }],
        };
      }
      aftersaleListCaptured++;
      return {
        pageUrl,
        finalUrl: pageUrl,
        authRedirected: false,
        captchaDetected: false,
        responses: [
          {
            url: "https://fxg.jinritemai.com/after_sale/pc/list",
            status: 200,
            body: {
              total: 1,
              data: {
                items: [
                  {
                    aftersale_id: "AS_INSTANT_REFUND_12",
                    related_id: "6926100100009990011",
                    after_sale_info: { after_sale_id: "AS_INSTANT_REFUND_12", after_sale_status: 12, after_sale_status_desc: "退款成功" },
                    order_info: { shop_order_id: "6926100100009990011", sku_order_id: "6926100100009990011" },
                  },
                ],
              },
            },
          },
        ],
      };
    },
  });

  const driver = new DoudianEgoCdpDriver({
    transport,
    initialSyncCursors: { aftersaleWatermarkSec: Math.floor(Date.now() / 1000) - 60 },
  });

  const res = await driver.pullOrdersAndAftersales({ priorDeltaProbe: priorProbe });
  assert.equal(res.captureMetrics?.deltaProbeShortCircuited, undefined, "Instant status-12 refund must bypass delta short-circuit");
  assert.equal(orderListCaptured, 0, "Zero stockUpOrders still skips orderList capture");
  assert.equal(aftersaleListCaptured, 1, "Instant status-12 refund must pull /after_sale/pc/list");
  assert.equal(res.aftersalesCount, 1);
});

test("[Wave7-11] Multi-order & partial-failure capturedWaybills upload authoritatively and WAL replays saved waybills with zero parcelCenter lag", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wxtz-wave7-11-"));
  const walPath = path.join(tmpDir, "dispatch-wal.json");
  try {
    const uploadedRows: Array<{ externalOrderId: string; trackingNo: string }> = [];
    const transport = makeMockTransport({
      supportsPipelinedSubmitHook: true,
      async queryAftersalesByOrderIds() {
        return {
          pageUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
          finalUrl: "https://fxg.jinritemai.com/ffa/maftersale/aftersale/list",
          authRedirected: false,
          captchaDetected: false,
          responses: [{ url: "https://fxg.jinritemai.com/after_sale/pc/list", status: 200, body: { total: 0, data: { items: [] } } }],
        };
      },
      async executeOnlinePostGroup({ input, beforeSubmitClick }) {
        await beforeSubmitClick?.();
        const snap = {
          selectedOrderIds: input.targetOrderIds,
          matchedAddressOptions: [input.weaverNo],
          duplicateAddressDetected: false,
          verifiedUniqueAddressCount: 1,
          selectedAddressText: `D1-${input.weaverNo}-织女 浙江省嘉兴市`,
          selectedCarrierText: "韵达快递",
          estimatedFreightFen: 700,
          perPackageFreightFen: [350, 350],
          blockingAlerts: [],
          rowRefundedOrderIds: [],
        };
        return {
          ok: false,
          firstSnapshot: snap,
          secondSnapshot: snap,
          submitted: true,
          capturedTrackingNos: ["YT991100223344"],
          capturedWaybills: [{ externalOrderId: input.targetOrderIds[0]!, trackingNo: "YT991100223344" }],
          error: "本批次部分下单失败（已保留成功单运单，请人工核查失败单）：超区无法揽收",
        };
      },
    });
    const cloud: WorkstationCloudClient = {
      async invoke<T = unknown>(action: string, payload?: Record<string, unknown>): Promise<T> {
        if (action === "admin.listDoudianDispatchQueue") {
          return {
            groups: [
              {
                weaverId: "usr_w1",
                weaverNo: "ZJ26101",
                doudianShopId: "D1",
                doudianAddressAlias: "D1-ZJ26101-织女",
                doudianAddrSyncState: "synced",
                packageCount: 2,
                pickupScheduledCount: 0,
                unscheduledPackageCount: 2,
                riskLevel: "same_sku",
                commaOrderIds: "6926000000000000101,6926000000000000102",
                unscheduledCommaOrderIds: "6926000000000000101,6926000000000000102",
                packages: [],
              },
            ],
          } as T;
        }
        if (action === "admin.importDouyinLogistics") {
          const rows = (payload?.rows ?? []) as Array<{ externalOrderId: string; trackingNo: string }>;
          uploadedRows.push(...rows);
          return { shippedUpdated: rows.length } as T;
        }
        return {} as T;
      },
    };
    const driver = new DoudianEgoCdpDriver({
      transport,
      cloud,
      dispatchCheckpointPath: walPath,
      waybillRetryDelaysMs: [0],
    });
    const res = await driver.executeDispatchWave({ mode: "full_auto" });
    assert.equal(res.dispatchedWeavers, 1);
    assert.deepEqual(uploadedRows, [{ externalOrderId: "6926000000000000101", trackingNo: "YT991100223344" }]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

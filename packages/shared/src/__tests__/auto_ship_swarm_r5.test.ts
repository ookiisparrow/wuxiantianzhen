import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  classifyWorkstationFault,
  isCloudAuthRejection,
  normalizeCstBillTimeText,
  parseAlertWebhookResponse,
  parseDouyinSpreadsheetBuffer,
} from "../index.ts";

function buildZipBuffer(entries: Array<{ name: string; content: Buffer | string; encrypted?: boolean }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const raw = Buffer.isBuffer(e.content) ? e.content : Buffer.from(e.content, "utf8");
    const comp = zlib.deflateRawSync(raw);
    const flags = e.encrypted ? 0x0001 : 0x0000;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, comp);
    centralParts.push(central);
    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildMultiSheetXlsx(): Buffer {
  const mkSheet = (rows: string[][]) =>
    `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows
      .map(
        (r, ri) =>
          `<row r="${ri + 1}">${r
            .map((v, ci) => `<c r="${String.fromCharCode(65 + ci)}${ri + 1}" t="inlineStr"><is><t>${v}</t></is></c>`)
            .join("")}</row>`,
      )
      .join("")}</sheetData></worksheet>`;
  const hdr = ["子订单编号", "主订单编号", "商家编码", "商品数量", "商品实付金额", "省", "市", "收件人", "收件人手机号", "订单类型", "售后状态"];
  const s1 = mkSheet([
    hdr,
    ["6965000000000010011", "6965000000000010019", "TZ-SASA-01", "1", "58.00", "浙江省", "杭州市", "林*", "138****0001", "预售订单", ""],
    ["6965000000000010012", "6965000000000010019", "TZ-SASA-01", "1", "58.00", "浙江省", "杭州市", "林*", "138****0001", "普通现货", "退款中"],
  ]);
  const s2 = mkSheet([
    hdr,
    ["6965000000000010013", "6965000000000010029", "TZ-SASA-01", "1", "58.00", "江苏省", "苏州市", "周*", "139****0002", "现货", ""],
  ]);
  return buildZipBuffer([
    { name: "xl/worksheets/sheet1.xml", content: s1 },
    { name: "xl/worksheets/sheet2.xml", content: s2 },
  ]);
}

test("R5-M1 & M7: Excel precision-loss order ID rejection, normalizeCstBillTimeText fractional seconds, encrypted/multi-sheet XLSX/ZIP, and webhook/fault classification", () => {
  // M1: Excel IEEE-754 precision loss (15+ digits with >= 4 trailing zeros) is rejected fail-closed by spreadsheet parser
  const badIdCsv = "子订单编号,主订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号\n6965000000000010000,6965000000000010099,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001\n";
  const parsedBad = parseDouyinSpreadsheetBuffer(Buffer.from(badIdCsv, "utf8"), "bad_id.csv");
  assert.equal(parsedBad.orderRows?.length ?? 0, 0);
  assert.ok(parsedBad.warnings.some((w) => /截断|科学计数法/.test(w)));

  // M8: normalizeCstBillTimeText strips fractional seconds and normalizes separators
  assert.equal(normalizeCstBillTimeText("2026/12/12T09:30:45.789"), "2026-12-12 09:30:45");
  assert.equal(normalizeCstBillTimeText("2026-12-12 09:30:45.12"), "2026-12-12 09:30:45");

  // M1: Multi-sheet XLSX parses all sheets, extracts saleMode, and marks order-row aftersaleStatus fail-closed
  const multi = parseDouyinSpreadsheetBuffer(buildMultiSheetXlsx(), "orders_multi.xlsx");
  assert.equal(multi.kind, "orders");
  assert.equal(multi.orderRows?.length, 3);
  assert.equal(multi.orderRows?.[0]?.saleMode, "presale");
  assert.equal(multi.orderRows?.[1]?.saleMode, "spot");
  assert.equal(multi.orderRows?.[1]?.aftersaleHoldStage, "pending_review");
  assert.equal(multi.orderRows?.[2]?.externalOrderId, "6965000000000010013");

  // M1: Encrypted ZIP fails closed with clear encryption warning
  const encZip = buildZipBuffer([{ name: "orders.csv", content: "a,b\n1,2\n", encrypted: true }]);
  const encParsed = parseDouyinSpreadsheetBuffer(encZip, "locked.zip");
  assert.equal(encParsed.kind, "unknown");
  assert.ok(encParsed.warnings.some((w) => /加密|密码/.test(w)));

  // M7: parseAlertWebhookResponse checks provider business errors & non-2xx HTTP status
  assert.equal(parseAlertWebhookResponse("feishu", 200, JSON.stringify({ code: 0 })).ok, true);
  assert.equal(parseAlertWebhookResponse("feishu", 200, JSON.stringify({ code: 19021, msg: "sign error" })).ok, false);
  assert.equal(parseAlertWebhookResponse("dingtalk", 200, JSON.stringify({ errcode: 310000, errmsg: "keywords not in content" })).ok, false);
  assert.equal(parseAlertWebhookResponse("wecom", 200, JSON.stringify({ errcode: 93000, errmsg: "invalid webhook" })).ok, false);
  assert.equal(parseAlertWebhookResponse("bark", 200, JSON.stringify({ code: 400, message: "bad device key" })).ok, false);
  assert.equal(parseAlertWebhookResponse("custom", 502, "bad gateway").ok, false);

  // M7: isCloudAuthRejection & classifyWorkstationFault distinguish auth FORBIDDEN vs business FORBIDDEN
  assert.equal(isCloudAuthRejection("UNAUTHORIZED", "登录已失效"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "管理员令牌已过期"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "缺少运营后台登录凭证"), true);
  assert.equal(isCloudAuthRejection("FORBIDDEN", "该包裹不可修改"), false);
  assert.equal(isCloudAuthRejection("INVALID_STATE_TRANSITION", "令牌错误"), false);
  assert.equal(classifyWorkstationFault(new Error("[FORBIDDEN] 该织女无权接此单")).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("[FORBIDDEN] 管理员令牌已过期")).code, "CLOUD_AUTH_EXPIRED");
});

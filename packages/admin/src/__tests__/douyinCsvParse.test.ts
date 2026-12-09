import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinRefundRows,
  mapDouyinShippingBillRows,
  normalizeCarrierCode,
  parseCstDateTimeMs,
  parseCsvText,
  parseSpreadsheetBytes,
  signedYuanToFen,
  yuanToFen,
} from "../douyinCsvParse.js";

/** Packs entries into a deflate-raw OOXML ZIP archive for zero-dep XLSX tests. */
function buildZip(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const comp = zlib.deflateRawSync(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    localChunks.push(local, nameBuf, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    cdChunks.push(cd, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...localChunks, cdBuf, eocd]));
}

function buildRawXmlXlsx(sharedStringsXml: string, sheetXml: string): Uint8Array {
  return buildZip([
    { name: "xl/sharedStrings.xml", data: Buffer.from(sharedStringsXml, "utf8") },
    { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml, "utf8") },
  ]);
}

function buildMinimalXlsx(rows: readonly (readonly string[])[]): Uint8Array {
  const sharedStrings: string[] = [];
  const ssIndex = new Map<string, number>();
  const intern = (s: string): number => {
    const existing = ssIndex.get(s);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(s);
    ssIndex.set(s, idx);
    return idx;
  };
  const esc = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colName = (idx: number): string => {
    let n = idx + 1;
    let out = "";
    while (n > 0) {
      out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };

  const sheetRowsXml = rows
    .map((cells, r) => `<row r="${r + 1}">${cells.map((v, c) => (v === "" ? "" : `<c r="${colName(c)}${r + 1}" t="s"><v>${intern(v)}</v></c>`)).join("")}</row>`)
    .join("");
  const ssXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">` +
    sharedStrings.map((s) => `<si><t>${esc(s)}</t></si>`).join("") +
    `</sst>`;
  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRowsXml}</sheetData></worksheet>`;
  return buildRawXmlXlsx(ssXml, sheetXml);
}

test("Douyin CSV parser decodes UTF-8 BOM and GBK, unwraps Excel order numbers, and converts yuan to fen", () => {
  const csv =
    "\uFEFF子订单编号,商家编码,商品数量,订单应付金额,省,市,收件人,收件人手机号\r\n" +
    '="6912345678901234567",TZ-SASA-01,1,49.00,浙江省,杭州市,周*,138****6611\r\n' +
    '"6912345678901234568\t",TZ-PAPA-01,2,"N/A",江苏省,苏州市,"沈, *",139****2233\r\n';
  const table = parseCsvText(decodeCsvBytes(new TextEncoder().encode(csv)));
  assert.equal(table.length, 3);
  assert.equal(table[2]![6], "沈, *");

  const bad = mapDouyinOrderRows(table);
  assert.equal(bad.rows.length, 0);
  assert.match(bad.errors[0]!, /第 3 行金额非法/);

  const ok = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(new TextEncoder().encode(csv.replace('"N/A"', '"1,36.50"')))));
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.rows[0]!.externalOrderId, "6912345678901234567");
  assert.equal(ok.rows[0]!.paidFen, 4900);
  assert.equal(ok.rows[1]!.externalOrderId, "6912345678901234568");
  assert.equal(ok.rows[1]!.paidFen, 13650);
  assert.equal(ok.rows[1]!.qty, 2);

  // "订单号" encoded in GBK
  assert.equal(decodeCsvBytes(new Uint8Array([0xb6, 0xa9, 0xb5, 0xa5, 0xba, 0xc5])), "订单号");
  assert.equal(yuanToFen("¥6.8"), 680);
  assert.ok(Number.isNaN(yuanToFen("6.805")));
});

test("Douyin CSV parser reports missing columns instead of guessing, and maps refund status", () => {
  const missing = mapDouyinOrderRows(parseCsvText("订单号,数量\n1,1\n"));
  assert.ok(missing.errors.some((e: string) => e.includes("skuCode")));

  const refunds = mapDouyinRefundRows(parseCsvText("订单编号,售后状态,售后原因\n111,退款成功,拍错\n222,待商家处理,不想要\n"));
  assert.deepEqual(refunds.rows, [
    { externalOrderId: "111", refundStatus: "refunded", stage: "confirmed", reason: "拍错" },
    { externalOrderId: "222", refundStatus: "refunding", stage: "pending_review", reason: "不想要" },
  ]);
});

test("Douyin CSV parser handles mid-field quotes, fullwidth yen, scientific notation, overflow, and 5k rows rapidly", () => {
  const midQuoteCsv =
    "子订单编号,商家编码,商品数量,订单应付金额,省,市,收件人,收件人手机号\r\n" +
    '6910000001,TZ-SASA-01,1,￥49.00,浙江省,杭州市,周12"*,138****6611\r\n' +
    '"=""6910000002""",TZ-PAPA-01,2,"1,36.50",江苏省,苏州市,"沈""小""明",139****2233\r\n';
  const parsed = mapDouyinOrderRows(parseCsvText(midQuoteCsv));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0]!.maskedName, '周12"*');
  assert.equal(parsed.rows[0]!.paidFen, 4900);
  assert.equal(parsed.rows[1]!.externalOrderId, "6910000002");
  assert.equal(parsed.rows[1]!.maskedName, '沈"小"明');

  assert.equal(yuanToFen("￥128.5"), 12850);
  assert.ok(Number.isNaN(yuanToFen("99999999999999999999")));

  const badOrders = mapDouyinOrderRows(
    parseCsvText(
      "子订单编号,商家编码,商品数量,订单应付金额,省,市,收件人,收件人手机号\n" +
        "6.9123E+18,TZ-SASA-01,1,49.00,浙江省,杭州市,周*,138****6611\n" +
        "6910000003,,1,49.00,浙江省,杭州市,周*,138****6611\n",
    ),
  );
  assert.equal(badOrders.rows.length, 0);
  assert.ok(badOrders.errors.some((e: string) => /科学计数法/.test(e)));
  assert.ok(badOrders.errors.some((e: string) => /商家编码为空/.test(e)));

  const badRefunds = mapDouyinRefundRows(parseCsvText("订单编号,售后状态\n6.9123E+18,退款成功\n,退款中\n"));
  assert.equal(badRefunds.rows.length, 0);
  assert.equal(badRefunds.errors.length, 2);

  const lines = ["子订单编号,商家编码,商品数量,订单应付金额,省,市,收件人,收件人手机号"];
  for (let i = 0; i < 5000; i++) {
    lines.push(`="69123456789012${String(i + 1).padStart(5, "0")}",TZ-SASA-01,1,58.00,浙江省,杭州市,"买*, ${i}",138****6611`);
  }
  const t0 = performance.now();
  const bulk = mapDouyinOrderRows(parseCsvText(lines.join("\r\n")));
  const ms = performance.now() - t0;
  assert.deepEqual(bulk.errors, []);
  assert.equal(bulk.rows.length, 5000);
  assert.equal(bulk.rows[4999]!.maskedName, "买*, 4999");
  assert.ok(ms < 500, `Expected 5k-row CSV parse < 500ms, took ${ms.toFixed(1)}ms`);
});

test("Zero-dep XLSX parser reads real 16-column Doudian 包裹中心 .xlsx, deduplicates multi-anomaly rows, and uses ONLY 揽件时间 for pickup", async () => {
  const xlsxBytes = buildMinimalXlsx([
    ["运单号", "订单编号", "售后编号", "发货时间", "发货类型", "物流商", "包裹状态", "揽收省", "揽收城市", "当前异常类型", "异常说明", "包裹异常状态", "订单备注", "是否已忽略异常预警", "揽件时间", "签收时间"],
    // Row 1: "已发货" with non-empty 发货时间 but blank 揽件时间 -> pickedUpAtMs stays undefined
    ["JT2221925614293", "6931000000000000001", "", "2026-11-16 16:25:25", "商家自发货", "极兔速递", "已发货", "", "", "", "", "", "", "", "", ""],
    // Rows 2 & 3: same trackingNo + orderId duplicated across 2 anomaly types
    ["770359917742954", "6931000000000000002", "", "2026-11-16 20:10:28", "商家自发货", "申通快递", "已签收", "湖北省", "荆州市", "即将发运超时", "", "已完结", "", "", "2026-11-17 17:01:21", "2026-11-20 15:12:25"],
    ["770359917742954", "6931000000000000002", "", "2026-11-16 20:10:28", "商家自发货", "申通快递", "已签收", "湖北省", "荆州市", "即将揽收超时", "", "已完结", "", "", "2026-11-17 17:01:21", "2026-11-20 15:12:25"],
  ]);

  const table = await parseSpreadsheetBytes(xlsxBytes);
  assert.equal(table.length, 4);
  const mapped = mapDouyinParcelCenterRows(table);
  assert.deepEqual(mapped.errors, []);
  assert.equal(mapped.rows.length, 2);
  assert.equal(mapped.mergedDuplicatesCount, 1);

  const r1 = mapped.rows[0]!;
  assert.equal(r1.externalOrderId, "6931000000000000001");
  assert.equal(r1.trackingNo, "JT2221925614293");
  assert.equal(r1.carrierCode, "jtexpress");
  assert.equal(r1.pickedUpAtMs, undefined);
  assert.equal(r1.signedAtMs, undefined);

  const r2 = mapped.rows[1]!;
  assert.equal(r2.externalOrderId, "6931000000000000002");
  assert.equal(r2.carrierCode, "shentong");
  assert.equal(r2.pickedUpAtMs, Date.UTC(2026, 10, 17, 9, 1, 21));
  assert.equal(r2.signedAtMs, Date.UTC(2026, 10, 20, 7, 12, 25));
  assert.deepEqual(r2.anomalyTypes, ["即将发运超时", "即将揽收超时"]);
  assert.equal(normalizeCarrierCode("韵达快递"), "yunda");
  assert.equal(parseCstDateTimeMs("2026/11/24 12:46:16"), Date.UTC(2026, 10, 24, 4, 46, 16));
});

test("Doudian shipping bill parser emits per-row billKey entries and validates non-negative net per trackingNo", () => {
  const billCsv =
    "运单号,费用项,结算金额(元),计费重量,结算状态\r\n" +
    "JT2223482381997,配送费（预扣）,3.50,1.00kg,已结算\r\n" +
    "JT2223482381997,配送费,0.43,1.20kg,已结算\r\n" +
    "770359917742954,配送费（预扣）,3.14,1.00kg,已结算\r\n" +
    "770359917742954,配送费,-0.31,0.80kg,已结算\r\n";
  const mapped = mapDouyinShippingBillRows(parseCsvText(billCsv));
  assert.deepEqual(mapped.errors, []);
  assert.deepEqual(mapped.bills, [
    { trackingNo: "JT2223482381997", totalCostFen: 350, billKey: "csv:JT2223482381997|配送费（预扣）||350#1", lineCount: 1 },
    { trackingNo: "JT2223482381997", totalCostFen: 43, billKey: "csv:JT2223482381997|配送费||43#1", lineCount: 1 },
    { trackingNo: "770359917742954", totalCostFen: 314, billKey: "csv:770359917742954|配送费（预扣）||314#1", lineCount: 1 },
    { trackingNo: "770359917742954", totalCostFen: -31, billKey: "csv:770359917742954|配送费||-31#1", lineCount: 1 },
  ]);
  assert.equal(signedYuanToFen("-0.31"), -31);
});

test("[S5-01/S5-21] XLSX parser handles self-closing <c/> & <row/>, strips <rPh> phonetic runs, rounds IEEE-754 floats, parses Excel serial dates, and rejects invalid calendar dates", async () => {
  const ssItems = [
    "<t>运单号</t>", "<t>订单编号</t>", "<t>物流商</t>", "<t>揽件时间</t>",
    "<t>签收时间</t>", "<t>空样式列</t>", "<t>结算金额(元)</t>", "<t>JT90011223344</t>",
    "<t>6939000000000000001</t>", '<t>极兔速递</t><rPh sb="0" eb="2"><t>JITU</t></rPh>',
    "<t>JT90011223355</t>", "<t>6939000000000000002</t>",
  ];
  const ssXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="12" uniqueCount="12">` +
    ssItems.map((inner) => `<si>${inner}</si>`).join("") +
    `</sst>`;

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c><c r="G1" t="s"><v>6</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>7</v></c><c r="B2" t="s"><v>8</v></c><c r="C2" t="s"><v>9</v></c><c r="D2"><v>46343.5</v></c><c r="E2" t="inlineStr"><is><t>2026-11-20 15:12:25</t><rPh sb="0" eb="1"><t>PHONETIC</t></rPh></is></c><c r="F2" s="1"/><c r="G2"><v>4.2999999999999998</v></c></row>` +
    `<row r="3"/>` +
    `<row r="4"><c r="A4" t="s"><v>10</v></c><c r="B4" t="s"><v>11</v></c><c r="C4" t="s"><v>9</v></c><c r="D4" t="inlineStr"><is><t>2026-02-31 10:00:00</t></is></c><c r="E4" s="1"/><c r="F4" s="1"/><c r="G4"><v>3.50</v></c></row>` +
    `</sheetData></worksheet>`;

  const table = await parseSpreadsheetBytes(buildRawXmlXlsx(ssXml, sheetXml));
  assert.equal(table.length, 3, 'Self-closing <row r="3"/> must be skipped without swallowing row 4');

  assert.equal(table[1]![2], "极兔速递");
  assert.equal(table[1]![3], "46343.5");
  assert.equal(table[1]![4], "2026-11-20 15:12:25");
  assert.equal(table[1]![5], "");
  assert.equal(table[1]![6], "4.2999999999999998");

  assert.equal(yuanToFen(table[1]![6]!), 430);
  assert.equal(signedYuanToFen("-4.2999999999999998"), -430);
  assert.equal(parseCstDateTimeMs("46343.5"), Date.UTC(2026, 10, 17, 4, 0, 0));

  const okParcel = mapDouyinParcelCenterRows([table[0]!, table[1]!]);
  assert.deepEqual(okParcel.errors, []);
  assert.equal(okParcel.rows.length, 1);
  assert.equal(okParcel.rows[0]!.carrierCode, "jtexpress");
  assert.equal(okParcel.rows[0]!.pickedUpAtMs, Date.UTC(2026, 10, 17, 4, 0, 0));
  assert.equal(okParcel.rows[0]!.signedAtMs, Date.UTC(2026, 10, 20, 7, 12, 25));

  assert.ok(Number.isNaN(parseCstDateTimeMs("2026-02-31 10:00:00")));
  assert.ok(Number.isNaN(parseCstDateTimeMs("2026-02-31")));
  const badDateParcel = mapDouyinParcelCenterRows(table);
  assert.equal(badDateParcel.rows.length, 0);
  assert.ok(badDateParcel.errors.some((e: string) => /揽件时间格式非法.*2026-02-31/.test(e)));
});

test("[S5-02] mapDouyinRefundRows skips closed/cancelled/rejected statuses with skippedClosedCount, maps active/completed refunds, and reports unrecognized statuses", () => {
  const csv =
    "订单编号,售后状态,售后原因\r\n" +
    "6940000001,售后关闭,买家取消申请\r\n" +
    "6940000002,退款关闭,超时关闭\r\n" +
    "6940000003,已撤销,不退了\r\n" +
    "6940000004,商家拒绝,已发货拒绝\r\n" +
    "6940000005,退款成功,拍错\r\n" +
    "6940000006,退款中,不想要\r\n" +
    "6940000007,待商家处理,尺码问题\r\n";

  const parsed = mapDouyinRefundRows(parseCsvText(csv));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.skippedClosedCount, 4);
  assert.deepEqual(parsed.rows, [
    { externalOrderId: "6940000005", refundStatus: "refunded", stage: "confirmed", reason: "拍错" },
    { externalOrderId: "6940000006", refundStatus: "refunding", stage: "confirmed", reason: "不想要" },
    { externalOrderId: "6940000007", refundStatus: "refunding", stage: "pending_review", reason: "尺码问题" },
  ]);

  const withUnknown = mapDouyinRefundRows(
    parseCsvText("订单编号,售后状态\r\n6940000010,售后关闭\r\n6940000011,未知怪异状态\r\n"),
  );
  assert.equal(withUnknown.rows.length, 0);
  assert.equal(withUnknown.skippedClosedCount, 1);
  assert.equal(withUnknown.errors.length, 1);
  assert.match(withUnknown.errors[0]!, /无法识别/);
});

test("Wave 3: parseCsvText throws on unclosed EOF quotes, refund parser treats 撤回/撤回成功 as closed, and ZIP bomb cumulative limit triggers", async () => {
  assert.throws(
    () => parseCsvText('订单编号,姓名\r\n69401,"未闭合'),
    /未闭合/,
  );

  const withdrawCsv =
    "订单编号,售后状态\r\n" +
    "6941001,撤回\r\n" +
    "6941002,撤回成功\r\n" +
    "6941003,待商家处理\r\n";
  const parsed = mapDouyinRefundRows(parseCsvText(withdrawCsv));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.skippedClosedCount, 2);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0]?.externalOrderId, "6941003");

  // Cumulative ZIP inflate bomb: 3 compressed xl/* entries each 18MB of zeros -> 54MB > 50MB limit
  const bigZeros = Buffer.alloc(18 * 1024 * 1024);
  const zipBomb = buildZip([
    { name: "xl/sharedStrings.xml", data: bigZeros },
    { name: "xl/worksheets/sheet1.xml", data: bigZeros },
    { name: "xl/worksheets/sheet2.xml", data: bigZeros },
  ]);
  await assert.rejects(() => parseSpreadsheetBytes(zipBomb), /累计超过 50MB/);
});

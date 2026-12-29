import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import {
  decodeCsvBytes, mapDouyinOrderRows, mapDouyinParcelCenterRows, mapDouyinRefundRows,
  mapDouyinShippingBillRows, normalizeCarrierCode, parseCstDateTimeMs, parseCsvText,
  parseSpreadsheetBytes, signedYuanToFen, yuanToFen,
} from "../sharedDoudianCsvParse.js";

const ORD_HDR = "子订单编号,商家编码,商品数量,订单应付金额,省,市,收件人,收件人手机号";
const mapOrd = (body: string) => mapDouyinOrderRows(parseCsvText(`${ORD_HDR}\r\n${body}`));
const mapRef = (body: string, hdr = "订单编号,售后状态,售后原因") => mapDouyinRefundRows(parseCsvText(`${hdr}\r\n${body}`));

function buildZip(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const local: Buffer[] = [], cds: Buffer[] = [];
  let off = 0;
  const w16 = (b: Buffer, o: number, v: number) => b.writeUInt16LE(v, o), w32 = (b: Buffer, o: number, v: number) => b.writeUInt32LE(v, o);
  for (const e of entries) {
    const nBuf = Buffer.from(e.name, "utf8"), comp = zlib.deflateRawSync(e.data), lh = Buffer.alloc(30), cd = Buffer.alloc(46);
    w32(lh, 0, 0x04034b50); w16(lh, 4, 20); w16(lh, 8, 8); w32(lh, 18, comp.length); w32(lh, 22, e.data.length); w16(lh, 26, nBuf.length);
    w32(cd, 0, 0x02014b50); w16(cd, 4, 20); w16(cd, 6, 20); w16(cd, 10, 8); w32(cd, 20, comp.length); w32(cd, 24, e.data.length); w16(cd, 28, nBuf.length); w32(cd, 42, off);
    local.push(lh, nBuf, comp); cds.push(cd, nBuf); off += 30 + nBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(cds), eocd = Buffer.alloc(22);
  w32(eocd, 0, 0x06054b50); w16(eocd, 8, entries.length); w16(eocd, 10, entries.length); w32(eocd, 12, cdBuf.length); w32(eocd, 16, off);
  return new Uint8Array(Buffer.concat([...local, cdBuf, eocd]));
}
const buildRawXmlXlsx = (ssXml: string, sheetXml: string) =>
  buildZip([{ name: "xl/sharedStrings.xml", data: Buffer.from(ssXml, "utf8") }, { name: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml, "utf8") }]);
function buildMinimalXlsx(rows: readonly (readonly string[])[]): Uint8Array {
  const ss: string[] = [], idxMap = new Map<string, number>();
  const intern = (s: string) => idxMap.get(s) ?? (idxMap.set(s, ss.length), ss.push(s) - 1);
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const col = (i: number) => { let n = i + 1, o = ""; while (n > 0) { o = String.fromCharCode(65 + ((n - 1) % 26)) + o; n = Math.floor((n - 1) / 26); } return o; };
  const body = rows.map((cs, r) => `<row r="${r + 1}">${cs.map((v, c) => (v ? `<c r="${col(c)}${r + 1}" t="s"><v>${intern(v)}</v></c>` : "")).join("")}</row>`).join("");
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  return buildRawXmlXlsx(
    `<?xml version="1.0" encoding="UTF-8"?><sst ${ns} count="${ss.length}" uniqueCount="${ss.length}">${ss.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`,
    `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData>${body}</sheetData></worksheet>`,
  );
}

test("Douyin CSV parser decodes UTF-8 BOM and GBK, unwraps Excel order numbers, and converts yuan to fen", () => {
  const csv = `\uFEFF${ORD_HDR}\r\n="6912345678901234567",TZ-SASA-01,1,49.00,浙江省,杭州市,周*,138****6611\r\n"6912345678901234568\t",TZ-PAPA-01,2,"N/A",江苏省,苏州市,"沈, *",139****2233\r\n`;
  const table = parseCsvText(decodeCsvBytes(new TextEncoder().encode(csv)));
  assert.deepEqual([table.length, table[2]![6]], [3, "沈, *"]);
  const bad = mapDouyinOrderRows(table);
  assert.ok(bad.rows.length === 0 && /第 3 行金额非法/.test(bad.errors[0]!));
  const ok = mapDouyinOrderRows(parseCsvText(decodeCsvBytes(new TextEncoder().encode(csv.replace('"N/A"', '"1,36.50"')))));
  assert.deepEqual([ok.errors, ok.rows.map((r) => [r.externalOrderId, r.paidFen, r.qty])], [[], [["6912345678901234567", 4900, 1], ["6912345678901234568", 13650, 2]]]);
  assert.deepEqual([decodeCsvBytes(new Uint8Array([0xb6, 0xa9, 0xb5, 0xa5, 0xba, 0xc5])), yuanToFen("¥6.8"), Number.isNaN(yuanToFen("6.805"))], ["订单号", 680, true]);
});

test("Douyin CSV parser reports missing columns instead of guessing, and maps refund status", () => {
  assert.ok(mapDouyinOrderRows(parseCsvText("订单号,数量\n1,1\n")).errors.some((e: string) => e.includes("skuCode")));
  assert.deepEqual(mapRef("111,退款成功,拍错\n222,待商家处理,不想要\n").rows, [
    { externalOrderId: "111", refundStatus: "refunded", stage: "confirmed", reason: "拍错" },
    { externalOrderId: "222", refundStatus: "refunding", stage: "pending_review", reason: "不想要" },
  ]);
});

test("Douyin CSV parser handles mid-field quotes, fullwidth yen, scientific notation, overflow, and 5k rows rapidly", () => {
  const parsed = mapOrd('6910000001,TZ-SASA-01,1,￥49.00,浙江省,杭州市,周12"*,138****6611\r\n"=""6910000002""",TZ-PAPA-01,2,"1,36.50",江苏省,苏州市,"沈""小""明",139****2233\r\n');
  assert.deepEqual([parsed.errors, parsed.rows.map((r) => [r.externalOrderId, r.maskedName, r.paidFen]), yuanToFen("￥128.5"), Number.isNaN(yuanToFen("99999999999999999999"))],
    [[], [["6910000001", '周12"*', 4900], ["6910000002", '沈"小"明', 13650]], 12850, true]);
  const badO = mapOrd("6.9123E+18,TZ-SASA-01,1,49.00,浙江省,杭州市,周*,138****6611\n6910000003,,1,49.00,浙江省,杭州市,周*,138****6611\n");
  assert.ok(badO.rows.length === 0 && badO.errors.some((e) => /科学计数法/.test(e)));
  const missingSkuOnly = mapOrd("6910000003,,1,49.00,浙江省,杭州市,周*,138****6611\n6910000004,TZ-SASA-01,1,49.00,浙江省,杭州市,林*,138****6612\n");
  assert.deepEqual(missingSkuOnly.errors, []);
  assert.equal(missingSkuOnly.rows.length, 2);
  assert.equal(missingSkuOnly.rows[0]!.skuCode, "");
  const badR = mapRef("6.9123E+18,退款成功\n,退款中\n", "订单编号,售后状态");
  assert.deepEqual([badR.rows.length, badR.errors.length], [0, 2]);
  const lines = Array.from({ length: 5000 }, (_, i) => `="69123456789012${String(i + 1).padStart(5, "0")}",TZ-SASA-01,1,58.00,浙江省,杭州市,"买*, ${i}",138****6611`);
  const t0 = performance.now(), bulk = mapOrd(lines.join("\r\n")), ms = performance.now() - t0;
  assert.deepEqual([bulk.errors, bulk.rows.length, bulk.rows[4999]!.maskedName], [[], 5000, "买*, 4999"]);
  const maxMs = process.env.CI ? 5_000 : 500;
  assert.ok(ms < maxMs, `Expected 5k-row CSV parse < ${maxMs}ms, took ${ms.toFixed(1)}ms`);
});

test("Zero-dep XLSX parser reads real 16-column Doudian 包裹中心 .xlsx, deduplicates multi-anomaly rows, and uses ONLY 揽件时间 for pickup", async () => {
  const base = ["770359917742954", "6931000000000000002", "", "2026-11-16 20:10:28", "商家自发货", "申通快递", "已签收", "湖北省", "荆州市"];
  const tail = ["", "已完结", "", "", "2026-11-17 17:01:21", "2026-11-20 15:12:25"];
  const xlsx = buildMinimalXlsx([
    ["运单号", "订单编号", "售后编号", "发货时间", "发货类型", "物流商", "包裹状态", "揽收省", "揽收城市", "当前异常类型", "异常说明", "包裹异常状态", "订单备注", "是否已忽略异常预警", "揽件时间", "签收时间"],
    ["JT2221925614293", "6931000000000000001", "", "2026-11-16 16:25:25", "商家自发货", "极兔速递", "已发货", "", "", "", "", "", "", "", "", ""],
    [...base, "即将发运超时", ...tail], [...base, "即将揽收超时", ...tail],
  ]);
  const table = await parseSpreadsheetBytes(xlsx), mapped = mapDouyinParcelCenterRows(table);
  assert.deepEqual([table.length, mapped.errors, mapped.rows.length, mapped.mergedDuplicatesCount], [4, [], 2, 1]);
  assert.deepEqual([mapped.rows[0]!.externalOrderId, mapped.rows[0]!.trackingNo, mapped.rows[0]!.carrierCode, mapped.rows[0]!.pickedUpAtMs, mapped.rows[0]!.signedAtMs],
    ["6931000000000000001", "JT2221925614293", "jtexpress", undefined, undefined]);
  assert.deepEqual([mapped.rows[1]!.externalOrderId, mapped.rows[1]!.carrierCode, mapped.rows[1]!.pickedUpAtMs, mapped.rows[1]!.signedAtMs, mapped.rows[1]!.anomalyTypes],
    ["6931000000000000002", "shentong", Date.UTC(2026, 10, 17, 9, 1, 21), Date.UTC(2026, 10, 20, 7, 12, 25), ["即将发运超时", "即将揽收超时"]]);
  assert.deepEqual([normalizeCarrierCode("韵达快递"), parseCstDateTimeMs("2026/11/24 12:46:16")], ["yunda", Date.UTC(2026, 10, 24, 4, 46, 16)]);
});

test("Doudian shipping bill parser emits per-row billKey entries and fails closed without bill ID or valid timestamp", () => {
  const billCsv = [
    "运单号,费用项,结算金额(元),动账时间,计费重量,结算状态",
    "JT2223482381997,配送费（预扣）,3.50,2026-11-20 10:00:00,1.00kg,已结算", "JT2223482381997,配送费,0.43,2026-11-21 10:00:00,1.20kg,已结算",
    "770359917742954,配送费（预扣）,3.14,2026-11-20 10:00:00,1.00kg,已结算", "770359917742954,配送费,-0.31,2026-11-21 10:00:00,0.80kg,已结算",
  ].join("\r\n");
  const mapped = mapDouyinShippingBillRows(parseCsvText(billCsv));
  assert.deepEqual(mapped.errors, []);
  assert.deepEqual(mapped.bills, [
    { trackingNo: "JT2223482381997", totalCostFen: 350, billKey: "csv:JT2223482381997|配送费（预扣）|2026-11-20 10:00:00|350#1", lineCount: 1 },
    { trackingNo: "JT2223482381997", totalCostFen: 43, billKey: "csv:JT2223482381997|配送费|2026-11-21 10:00:00|43#1", lineCount: 1 },
    { trackingNo: "770359917742954", totalCostFen: 314, billKey: "csv:770359917742954|配送费（预扣）|2026-11-20 10:00:00|314#1", lineCount: 1 },
    { trackingNo: "770359917742954", totalCostFen: -31, billKey: "csv:770359917742954|配送费|2026-11-21 10:00:00|-31#1", lineCount: 1 },
  ]);
  const missingTime = mapDouyinShippingBillRows(parseCsvText("运单号,费用项,结算金额(元)\r\nJT2223482381997,配送费,3.50\r\n"));
  assert.equal(missingTime.bills.length, 0);
  assert.ok(missingTime.errors.length > 0);
  assert.equal(signedYuanToFen("-0.31"), -31);
});

test("[S5-01/S5-21] XLSX parser handles self-closing <c/> & <row/>, strips <rPh> phonetic runs, rounds IEEE-754 floats, parses Excel serial dates, and rejects invalid calendar dates", async () => {
  const ssItems = [
    "<t>运单号</t>", "<t>订单编号</t>", "<t>物流商</t>", "<t>揽件时间</t>", "<t>签收时间</t>", "<t>空样式列</t>",
    "<t>结算金额(元)</t>", "<t>JT90011223344</t>", "<t>6939000000000000001</t>",
    '<t>极兔速递</t><rPh sb="0" eb="2"><t>JITU</t></rPh>', "<t>JT90011223355</t>", "<t>6939000000000000002</t>",
  ];
  const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const ssXml = `<?xml version="1.0" encoding="UTF-8"?><sst ${ns} count="12" uniqueCount="12">${ssItems.map((x) => `<si>${x}</si>`).join("")}</sst>`;
  const sheetXml = [
    `<?xml version="1.0" encoding="UTF-8"?><worksheet ${ns}><sheetData>`,
    `<row r="1">${"ABCDEFG".split("").map((c, i) => `<c r="${c}1" t="s"><v>${i}</v></c>`).join("")}</row>`,
    `<row r="2"><c r="A2" t="s"><v>7</v></c><c r="B2" t="s"><v>8</v></c><c r="C2" t="s"><v>9</v></c><c r="D2"><v>46343.5</v></c>`,
    `<c r="E2" t="inlineStr"><is><t>2026-11-20 15:12:25</t><rPh sb="0" eb="1"><t>PHONETIC</t></rPh></is></c><c r="F2" s="1"/><c r="G2"><v>4.2999999999999998</v></c></row>`,
    `<row r="3"/><row r="4"><c r="A4" t="s"><v>10</v></c><c r="B4" t="s"><v>11</v></c><c r="C4" t="s"><v>9</v></c>`,
    `<c r="D4" t="inlineStr"><is><t>2026-02-31 10:00:00</t></is></c><c r="E4" s="1"/><c r="F4" s="1"/><c r="G4"><v>3.50</v></c></row></sheetData></worksheet>`,
  ].join("");
  const table = await parseSpreadsheetBytes(buildRawXmlXlsx(ssXml, sheetXml));
  assert.deepEqual([table.length, table[1]!.slice(2, 7)], [3, ["极兔速递", "46343.5", "2026-11-20 15:12:25", "", "4.2999999999999998"]]);
  assert.deepEqual([yuanToFen(table[1]![6]!), signedYuanToFen("-4.2999999999999998"), parseCstDateTimeMs("46343.5")], [430, -430, Date.UTC(2026, 10, 17, 4, 0, 0)]);
  const ok = mapDouyinParcelCenterRows([table[0]!, table[1]!]), bad = mapDouyinParcelCenterRows(table);
  assert.deepEqual([ok.errors, ok.rows.length, ok.rows[0]!.carrierCode, ok.rows[0]!.pickedUpAtMs, ok.rows[0]!.signedAtMs],
    [[], 1, "jtexpress", Date.UTC(2026, 10, 17, 4, 0, 0), Date.UTC(2026, 10, 20, 7, 12, 25)]);
  assert.ok(Number.isNaN(parseCstDateTimeMs("2026-02-31 10:00:00")) && Number.isNaN(parseCstDateTimeMs("2026-02-31")) && bad.rows.length === 0 && bad.errors.some((e) => /揽件时间格式非法.*2026-02-31/.test(e)));
});

test("[S5-02] mapDouyinRefundRows skips closed/cancelled statuses with skippedClosedCount, keeps merchant-rejected active (pending_review), and reports unrecognized statuses", () => {
  const parsed = mapRef([
    "6940000001,售后关闭,买家取消申请", "6940000002,退款关闭,超时关闭", "6940000003,已撤销,不退了",
    "6940000004,商家拒绝,已发货拒绝", "6940000005,退款成功,拍错", "6940000006,退款中,不想要", "6940000007,待商家处理,尺码问题",
  ].join("\r\n"));
  assert.deepEqual([parsed.errors, parsed.skippedClosedCount, parsed.rows], [[], 3, [
    { externalOrderId: "6940000004", refundStatus: "refunding", stage: "pending_review", reason: "已发货拒绝" },
    { externalOrderId: "6940000005", refundStatus: "refunded", stage: "confirmed", reason: "拍错" },
    { externalOrderId: "6940000006", refundStatus: "refunding", stage: "confirmed", reason: "不想要" },
    { externalOrderId: "6940000007", refundStatus: "refunding", stage: "pending_review", reason: "尺码问题" },
  ]]);
  const unk = mapRef("6940000010,售后关闭\r\n6940000011,未知怪异状态\r\n", "订单编号,售后状态");
  assert.deepEqual([unk.rows.length, unk.skippedClosedCount, unk.errors.length], [0, 1, 1]);
  assert.match(unk.errors[0]!, /无法识别/);
});

test("Wave 3: parseCsvText throws on unclosed EOF quotes, refund parser treats 撤回/撤回成功 as closed, and ZIP bomb cumulative limit triggers", async () => {
  assert.throws(() => parseCsvText('订单编号,姓名\r\n69401,"未闭合'), /未闭合/);
  const parsed = mapRef("6941001,撤回\r\n6941002,撤回成功\r\n6941003,待商家处理\r\n", "订单编号,售后状态");
  assert.deepEqual([parsed.errors, parsed.skippedClosedCount, parsed.rows.length, parsed.rows[0]?.externalOrderId], [[], 2, 1, "6941003"]);
  const z = Buffer.alloc(18 * 1024 * 1024);
  await assert.rejects(() => parseSpreadsheetBytes(buildZip([
    { name: "xl/sharedStrings.xml", data: z }, { name: "xl/worksheets/sheet1.xml", data: z }, { name: "xl/worksheets/sheet2.xml", data: z },
  ])), /累计超过 50MB/);
});

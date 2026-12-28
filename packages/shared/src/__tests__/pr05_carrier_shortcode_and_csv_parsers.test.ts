import assert from "node:assert/strict";
import test from "node:test";
import zlib from "node:zlib";
import {
  decideDispatchRecovery,
  evaluateFourDispatchGates,
  extractWeaverShortCode,
  mapDouyinOrderRows,
  mapDouyinParcelCenterRows,
  mapDouyinShippingBillRows,
  matchesWeaverAddressOption,
  parseCsvText,
  parseDouyinCsvText,
  parseSpreadsheetBytes,
} from "../index.ts";
import { deriveWorktreePorts } from "../worktreePorts.ts";

test("PR-05 #11: Gate 3 enforces 1-primary + 1-fallback carrier tier and blocks third-party scatter while primary/fallback remain reachable", () => {
  const baseInput = {
    targetOrderIds: ["6965000000000001001"],
    selectedOrderIds: ["6965000000000001001"],
    weaverNo: "ZJ26101",
    matchedAddressOptions: ["D1-ZJ26101-林姨 138****0001 浙江省杭州市西湖区"],
    selectedAddressText: "D1-ZJ26101-林姨 138****0001 浙江省杭州市西湖区",
    primaryCarrier: "yunda",
    fallbackCarrier: "zhongtong",
    maxFreightFen: 600,
    blockingAlerts: [],
  };

  // Primary & fallback are reachable (not blocked/excluded/unavailable): cheap third-party jtexpress/shentong MUST be rejected by Gate 3!
  const scatterJt = evaluateFourDispatchGates({
    ...baseInput,
    selectedCarrierText: "极兔速递",
    estimatedFreightFen: 420,
  });
  assert.equal(scatterJt.allGreen, false);
  assert.equal(scatterJt.gates.find((g) => g.id === "carrier_rule")?.passed, false, "Gate 3 must reject jtexpress when primary/fallback are reachable");
  assert.equal(scatterJt.gates.find((g) => g.id === "freight_and_clean")?.passed, true);

  const scatterSto = evaluateFourDispatchGates({
    ...baseInput,
    selectedCarrierText: "申通快递",
    estimatedFreightFen: 390,
  });
  assert.equal(scatterSto.gates.find((g) => g.id === "carrier_rule")?.passed, false, "Gate 3 must reject shentong when primary/fallback are reachable");

  // Primary/fallback reachable but over budget -> Gate 3 passes primary, Gate 4 fails -> recovery escalates freight_over_limit!
  const overBudgetPrimary = evaluateFourDispatchGates({
    ...baseInput,
    selectedCarrierText: "韵达快递",
    estimatedFreightFen: 820,
    perPackageFreightFen: [820],
  });
  assert.equal(overBudgetPrimary.gates.find((g) => g.id === "carrier_rule")?.passed, true);
  assert.equal(overBudgetPrimary.gates.find((g) => g.id === "freight_and_clean")?.passed, false);
  const recovery = decideDispatchRecovery({
    report: overBudgetPrimary,
    weaverAlias: "D1-ZJ26101-林姨",
    primaryCarrier: "yunda",
    fallbackCarrier: "zhongtong",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
  });
  assert.equal(recovery.route, "escalate_l3");
  if (recovery.route === "escalate_l3") assert.equal(recovery.kind, "freight_over_limit");

  // Only when BOTH primary AND fallback are unavailable/blocked/excluded may an allowlist carrier pass Gate 3
  const bothDownJt = evaluateFourDispatchGates({
    ...baseInput,
    unavailableCarriers: ["yunda"],
    excludedCarriers: ["zhongtong"],
    selectedCarrierText: "极兔速递",
    estimatedFreightFen: 480,
  });
  assert.equal(bothDownJt.allGreen, true, "Gate 3 must accept allowlist jtexpress only when both primary and fallback are unavailable/excluded");

  // Even when both primary and fallback are unavailable, non-allowlist shunfeng is still rejected
  const bothDownSf = evaluateFourDispatchGates({
    ...baseInput,
    unavailableCarriers: ["yunda", "zhongtong"],
    selectedCarrierText: "顺丰速运",
    estimatedFreightFen: 480,
  });
  assert.equal(bothDownSf.gates.find((g) => g.id === "carrier_rule")?.passed, false);
});

test("PR-05 #18: extractWeaverShortCode and matchesWeaverAddressOption require valid province prefix inside sender alias segment only", () => {
  // Shop prefix DY10001 must be ignored so ZJ26101 is extracted accurately
  assert.equal(extractWeaverShortCode("DY10001-ZJ26101"), "ZJ26101");
  assert.equal(extractWeaverShortCode("DY10001-ZJ26101-林姨 138****0001 浙江省杭州市西湖区"), "ZJ26101");
  assert.equal(extractWeaverShortCode("D1-SC26108-陈姐 139****2222 四川省成都市高新区GD26102号"), "SC26108");
  assert.equal(extractWeaverShortCode("DY10001-林姨"), undefined);
  assert.equal(extractWeaverShortCode("AB12345-NO99999"), undefined);

  // Street / building numbers after phone or province must NEVER be mistaken for weaver short codes
  assert.equal(extractWeaverShortCode("默认发货仓 138****0001 浙江省杭州市西湖区ZJ26101号"), undefined);
  assert.equal(extractWeaverShortCode("默认发货仓 浙江省杭州市西湖区ZJ26101号"), undefined);
  assert.equal(matchesWeaverAddressOption("DY10001-ZJ26101-林姨 138****0001 浙江省杭州市", "ZJ26101"), true);
  assert.equal(matchesWeaverAddressOption("默认发货仓 138****0001 浙江省杭州市西湖区ZJ26101号", "ZJ26101"), false);
  assert.equal(matchesWeaverAddressOption("D1-JS26202-王姐 139****0002 江苏省苏州市ZJ26101号", "ZJ26101"), false);
  assert.equal(matchesWeaverAddressOption("D1-JS26202-王姐 139****0002 江苏省苏州市ZJ26101号", "JS26202"), true);
  assert.equal(matchesWeaverAddressOption("WV-HN-001 王大姐 138****0001 湖南省长沙市", "WV-HN-001"), true);
});

test("PR-05 #36: parcel center CSV parser skips cancelled/voided waybill rows via 包裹状态/寄件状态/运单状态", () => {
  const csv1 = [
    "运单号,子订单编号,物流商,包裹状态,揽件时间,签收时间",
    "T1_VOID_01,6965000000000002001,韵达快递,已取消,2026-12-10 10:00:00,",
    "T1_VOID_02,6965000000000002001,韵达快递,取消寄件成功,,",
    "T1_VOID_03,6965000000000002001,韵达快递,运单已作废,,",
    "T1_VOID_04,6965000000000002001,韵达快递,已关闭,,",
    "T2_LIVE_01,6965000000000002001,中通快递,已发货,2026-12-10 14:00:00,",
  ].join("\r\n");

  const mapped = mapDouyinParcelCenterRows(parseCsvText(csv1));
  assert.deepEqual(mapped.errors, []);
  assert.equal(mapped.rows.length, 1);
  assert.equal(mapped.rows[0]!.trackingNo, "T2_LIVE_01");
  assert.equal(mapped.rows[0]!.carrierCode, "zhongtong");

  const bundle = parseDouyinCsvText(
    [
      "运单号,订单编号,物流商,寄件状态",
      "T1_CANC,6965000000000002002,韵达快递,已取消寄件",
      "T2_OK,6965000000000002002,中通快递,待揽收",
    ].join("\r\n"),
    "parcels_status_alias.csv",
  );
  assert.equal(bundle.kind, "logistics");
  assert.deepEqual(bundle.warnings, []);
  assert.deepEqual(bundle.logisticsRows?.map((r) => r.trackingNo), ["T2_OK"]);

  const waybillStatusMapped = mapDouyinParcelCenterRows(parseCsvText([
    "运单号,订单编号,物流商,运单状态",
    "T1_WVOID,6965000000000002003,韵达快递,作废",
    "T2_WOK,6965000000000002003,中通快递,运输中",
    "T3_CANCEL_FAIL,6965000000000002004,中通快递,取消寄件失败",
  ].join("\r\n")));
  assert.deepEqual(waybillStatusMapped.errors, []);
  assert.deepEqual(waybillStatusMapped.rows.map((r) => r.trackingNo), ["T2_WOK", "T3_CANCEL_FAIL"]);
});

test("PR-05 #7: order CSV parser retains empty skuCode rows instead of rejecting whole CSV or silently dropping child row", () => {
  const csv = [
    "主订单编号,子订单编号,商家编码,商品数量,商品实付金额,省,市,收件人,收件人手机号",
    "6965000000000003000,6965000000000003001,TZ-SASA-01,1,58.00,浙江省,杭州市,林*,138****0001",
    "6965000000000003000,6965000000000003002,,1,58.00,浙江省,杭州市,林*,138****0001",
    "6965000000000004000,6965000000000004001,TZ-SASA-01,1,58.00,江苏省,苏州市,周*,139****0002",
  ].join("\r\n");

  const strict = mapDouyinOrderRows(parseCsvText(csv));
  assert.deepEqual(strict.errors, [], "empty skuCode must NOT fail the entire order CSV");
  assert.equal(strict.rows.length, 3, "must retain all 3 rows including the empty-sku child so cloud isolates whole parent");
  assert.equal(strict.rows[1]!.externalOrderId, "6965000000000003002");
  assert.equal(strict.rows[1]!.parentExternalOrderId, "6965000000000003000");
  assert.equal(strict.rows[1]!.skuCode, "");

  const bundle = parseDouyinCsvText(csv, "orders_multi_parent.csv");
  assert.equal(bundle.kind, "orders");
  assert.equal(bundle.orderRows?.length, 3);
  assert.equal(bundle.orderRows?.[1]?.skuCode, "");
});

test("PR-05 #38: shipping bill parser supports Doudian header aliases and fails closed when both bill ID and valid timestamp are missing", () => {
  // Aliases: 动账时间 + 费用名称 (no billId)
  const aliasTimeCsv = [
    "运单号,费用名称,结算金额(元),动账时间",
    "YT66000000001,基础配送费,3.50,2026-12-10 10:00:00",
    "YT66000000001,续重加收,0.80,2026-12-11 09:30:00",
  ].join("\r\n");
  const aliasTime = mapDouyinShippingBillRows(parseCsvText(aliasTimeCsv));
  assert.deepEqual(aliasTime.errors, []);
  assert.equal(aliasTime.bills.length, 2);
  assert.equal(aliasTime.bills[0]!.billKey, "csv:YT66000000001|基础配送费|2026-12-10 10:00:00|350#1");
  assert.equal(aliasTime.bills[1]!.billKey, "csv:YT66000000001|续重加收|2026-12-11 09:30:00|80#1");

  // Aliases: 入账时间
  const ruzhangCsv = [
    "运单号,费用项,结算金额(元),入账时间",
    "YT66000000002,配送费,3.20,2026/12/12 11:20:00",
  ].join("\r\n");
  const ruzhang = mapDouyinShippingBillRows(parseCsvText(ruzhangCsv));
  assert.deepEqual(ruzhang.errors, []);
  assert.equal(ruzhang.bills[0]!.billKey, "csv:YT66000000002|配送费|2026-12-12 11:20:00|320#1");

  // Aliases: 结算单流水号 & 动账流水号 & 账单ID (valid even without timestamp)
  for (const idCol of ["结算单流水号", "动账流水号", "流水号", "账单ID"]) {
    const idCsv = `运单号,${idCol},费用名称,结算金额(元)\r\nYT66000000003,SER_9001,配送费,3.50`;
    const mapped = mapDouyinShippingBillRows(parseCsvText(idCsv));
    assert.deepEqual(mapped.errors, [], `column alias ${idCol} must be recognized`);
    assert.equal(mapped.bills[0]!.billKey, "csv:id:SER_9001");
  }

  // Fail-closed: neither bill ID nor valid billing timestamp
  const missingBothCsv = [
    "运单号,费用项,结算金额(元)",
    "YT66000000004,超重费,1.00",
  ].join("\r\n");
  const missingBoth = mapDouyinShippingBillRows(parseCsvText(missingBothCsv));
  assert.equal(missingBoth.bills.length, 0);
  assert.ok(missingBoth.errors.length > 0, "missing both bill ID and timestamp must fail closed");

  const invalidTimeCsv = [
    "运单号,费用项,结算金额(元),动账时间",
    "YT66000000005,超重费,1.00,非时间文本",
  ].join("\r\n");
  const invalidTime = mapDouyinShippingBillRows(parseCsvText(invalidTimeCsv));
  assert.equal(invalidTime.bills.length, 0);
  assert.ok(invalidTime.errors.length > 0, "unparseable timestamp without bill ID must fail closed");

  const bundleMissing = parseDouyinCsvText(missingBothCsv, "bills_no_time.csv");
  assert.equal(bundleMissing.kind, "shipping_bills");
  assert.equal(bundleMissing.shippingBillRows?.length, 0);
  assert.ok(bundleMissing.warnings.length > 0);
});

function buildDeflatedZip(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const comp = zlib.deflateRawSync(e.data);
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(comp.byteLength, 18);
    lfh.writeUInt32LE(e.data.byteLength, 22);
    lfh.writeUInt16LE(nameBuf.byteLength, 26);
    localParts.push(lfh, nameBuf, comp);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(comp.byteLength, 20);
    cdh.writeUInt32LE(e.data.byteLength, 24);
    cdh.writeUInt16LE(nameBuf.byteLength, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.byteLength + comp.byteLength;
  }
  const cdSize = cdParts.reduce((s, b) => s + b.byteLength, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...cdParts, eocd]);
}

test("BP10-02: parseSpreadsheetBytes shares cumulative 50MB ZipBudget across nested .zip -> .xlsx shards via DecompressionStream", async () => {
  const sheet28Mb = Buffer.alloc(28 * 1024 * 1024, 0x20);
  const subXlsx1 = buildDeflatedZip([{ name: "xl/worksheets/sheet1.xml", data: sheet28Mb }]);
  const subXlsx2 = buildDeflatedZip([{ name: "xl/worksheets/sheet1.xml", data: sheet28Mb }]);
  const outerZip = buildDeflatedZip([
    { name: "part1.xlsx", data: subXlsx1 },
    { name: "part2.xlsx", data: subXlsx2 },
  ]);
  await assert.rejects(
    () => parseSpreadsheetBytes(outerZip),
    /50MB/,
    "nested .xlsx shards exceeding cumulative 50MB must be rejected by shared ZipBudget",
  );

  const validSheet = Buffer.from(
    '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>订单号</t></is></c></row></sheetData></worksheet>',
    "utf8",
  );
  const validOuter = buildDeflatedZip([
    { name: "ok.xlsx", data: buildDeflatedZip([{ name: "xl/worksheets/sheet1.xml", data: validSheet }]) },
  ]);
  assert.deepEqual(await parseSpreadsheetBytes(validOuter), [["订单号"]]);
});

test("BP10-02: deriveWorktreePorts stays deterministic across UTF-8 and lone surrogate paths", () => {
  const p1 = deriveWorktreePorts("/Users/dev/无限天真/wt-a", true);
  const p2 = deriveWorktreePorts("/Users/dev/无限天真/wt-a/", true);
  assert.deepEqual(p1, p2);
  assert.ok(p1.slot >= 1 && p1.slot <= 400);

  const lone = deriveWorktreePorts("/tmp/\ud800-wt", true);
  const repl = deriveWorktreePorts("/tmp/\ufffd-wt", true);
  assert.equal(lone.slot, repl.slot);
});

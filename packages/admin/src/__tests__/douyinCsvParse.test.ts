import test from "node:test";
import assert from "node:assert/strict";
import {
  decodeCsvBytes,
  mapDouyinOrderRows,
  mapDouyinRefundRows,
  parseCsvText,
  yuanToFen,
} from "../douyinCsvParse.js";

test("Douyin CSV parser decodes UTF-8 BOM and GBK, unwraps Excel order numbers, and converts yuan to fen", () => {
  const csv =
    "\uFEFF子订单编号,商家编码,商品数量,订单应付金额,省,市,收件人,收件人手机号\r\n" +
    '="6912345678901234567",TZ-SASA-01,1,49.00,浙江省,杭州市,周*,138****6611\r\n' +
    '"6912345678901234568\t",TZ-PAPA-01,2,"N/A",江苏省,苏州市,"沈, *",139****2233\r\n';
  const bytes = new TextEncoder().encode(csv);
  const table = parseCsvText(decodeCsvBytes(bytes));
  assert.equal(table.length, 3);
  assert.equal(table[2]![6], "沈, *");

  const bad = mapDouyinOrderRows(table);
  assert.equal(bad.rows.length, 0);
  assert.match(bad.errors[0]!, /第 3 行金额非法/);

  const fixed = parseCsvText(decodeCsvBytes(new TextEncoder().encode(csv.replace('"N/A"', '"1,36.50"'))));
  const ok = mapDouyinOrderRows(fixed);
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
    { externalOrderId: "111", refundStatus: "refunded", reason: "拍错" },
    { externalOrderId: "222", refundStatus: "refunding", reason: "不想要" },
  ]);
});

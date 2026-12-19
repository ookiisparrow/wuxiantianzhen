import assert from "node:assert/strict";
import test from "node:test";
import { mapDouyinOrderRows, parseCsvText } from "../sharedDoudianCsvParse.js";

test("L6-05: admin mapDouyinOrderRows enforces pending-only order status allowlist and fails closed on 100% non-pending export", () => {
  const allNonPendingCsv = [
    "主订单编号,商家编码,选购商品,商品数量,订单应付金额,收件人,收件人手机号,省,市,订单状态",
    "6912345678900011,TZ-001,测试手绳,1,39.00,李四,13900139000,浙江省,杭州市,待支付",
    "6912345678900012,TZ-001,测试手绳,1,39.00,王五,13700137000,浙江省,杭州市,已发货",
    "6912345678900013,TZ-001,测试手绳,1,39.00,赵六,13600136000,浙江省,杭州市,已完成",
  ].join("\n");
  const allNonPending = mapDouyinOrderRows(parseCsvText(allNonPendingCsv));
  assert.equal(allNonPending.rows.length, 0);
  assert.ok(
    allNonPending.errors.some((e: string) => /全部\s*3\s*行均为非待发货状态/.test(e)),
    `expected fail-closed error for 100% non-pending export, got: ${JSON.stringify(allNonPending.errors)}`,
  );

  const mixedCsv = [
    "主订单编号,商家编码,选购商品,商品数量,订单应付金额,收件人,收件人手机号,省,市,订单状态",
    "6912345678900021,TZ-001,测试手绳,1,39.00,张三,13800138000,浙江省,杭州市,备货中",
    "6912345678900022,TZ-001,测试手绳,1,39.00,李四,13900139000,浙江省,杭州市,待发货",
    "6912345678900023,TZ-001,测试手绳,1,39.00,王五,13700137000,浙江省,杭州市,已发货",
  ].join("\n");
  const mixed = mapDouyinOrderRows(parseCsvText(mixedCsv));
  assert.deepEqual(mixed.errors, []);
  assert.deepEqual(
    mixed.rows.map((r: { externalOrderId: string }) => r.externalOrderId),
    ["6912345678900021", "6912345678900022"],
  );
  const warnings = (mixed as { warnings?: string[] }).warnings ?? [];
  assert.ok(
    warnings.some((w: string) => /跳过\s*1\s*行非待发货/.test(w)),
    `expected skip warning, got: ${JSON.stringify(warnings)}`,
  );
});

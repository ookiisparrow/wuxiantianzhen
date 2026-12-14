import assert from "node:assert/strict";
import test from "node:test";
import { parseDouyinCsvText } from "../index.ts";

test("L6-05: parseDouyinCsvText enforces pending-only order status allowlist and warns on 100% non-pending export", () => {
  const allNonPendingCsv = [
    "主订单编号,商家编码,选购商品,商品数量,订单应付金额,收件人,收件人手机号,省,市,区,详细地址,订单状态,订单提交时间",
    "6912345678900011,TZ-001,测试手绳,1,39.00,李四,13900139000,浙江省,杭州市,西湖区,文三路1号,待支付,2026-06-01 10:00:00",
    "6912345678900012,TZ-001,测试手绳,1,39.00,王五,13700137000,浙江省,杭州市,西湖区,文三路2号,已发货,2026-06-01 10:00:00",
    "6912345678900013,TZ-001,测试手绳,1,39.00,赵六,13600136000,浙江省,杭州市,西湖区,文三路3号,已完成,2026-06-01 10:00:00",
  ].join("\n");
  const allNonPending = parseDouyinCsvText(allNonPendingCsv, "orders_drifted.csv");
  assert.equal(allNonPending.kind, "orders");
  assert.equal(allNonPending.orderRows?.length, 0);
  assert.ok(
    allNonPending.warnings.some((w) => /全部\s*3\s*行均为非待发货状态/.test(w)),
    `expected 100% non-pending drift warning, got: ${JSON.stringify(allNonPending.warnings)}`,
  );

  const mixedCsv = [
    "主订单编号,商家编码,选购商品,商品数量,订单应付金额,收件人,收件人手机号,省,市,订单状态",
    "6912345678900021,TZ-001,测试手绳,1,39.00,张三,13800138000,浙江省,杭州市,备货中",
    "6912345678900022,TZ-001,测试手绳,1,39.00,李四,13900139000,浙江省,杭州市,待发货",
    "6912345678900023,TZ-001,测试手绳,1,39.00,王五,13700137000,浙江省,杭州市,待支付",
    "6912345678900024,TZ-001,测试手绳,1,39.00,赵六,13600136000,浙江省,杭州市,已发货",
  ].join("\n");
  const mixed = parseDouyinCsvText(mixedCsv, "orders_mixed.csv");
  assert.equal(mixed.kind, "orders");
  assert.deepEqual(
    mixed.orderRows?.map((r) => r.externalOrderId),
    ["6912345678900021", "6912345678900022"],
  );
  assert.ok(
    mixed.warnings.some((w) => /跳过\s*2\s*行非待发货/.test(w)),
    `expected mixed skip warning, got: ${JSON.stringify(mixed.warnings)}`,
  );
});

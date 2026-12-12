import test from "node:test";
import assert from "node:assert/strict";
import {
  AppError,
  CANCELLED_DOUDIAN_TRACK_STATUSES,
  DOUDIAN_FALLBACK_CARRIER_ALLOWLIST,
  ERROR_CODES,
  WorkstationFaultError,
  classifyDoudianAftersaleStage,
  classifyWorkstationFault,
  decideDispatchRecovery,
  evaluateFourDispatchGates,
  extractOrderAftersaleMap,
  inferCarrierCodeFromTrackingNo,
  isClosedDoudianChildSkuItem,
  parseDouyinSpreadsheetBuffer,
  tryInferRegionFromProvince,
} from "../index.ts";

test("R4-M1 & M2 & M4 & M5: shared rulesCore, aftersale parser, carrier allowlist, freight_over_limit pauseWave=false, and region inference", () => {
  // M1-02: closed child SKU items detected consistently
  assert.equal(isClosedDoudianChildSkuItem({ sku_order_status: 4 }), true);
  assert.equal(isClosedDoudianChildSkuItem({ after_sale_info: { after_sale_status_desc: "退款成功" } }), true);
  assert.equal(isClosedDoudianChildSkuItem({ sku_order_status: 2, after_sale_info: { after_sale_status_desc: "" } }), false);

  // M1-03: "退款关闭" is closed, NOT pending_review; structured closedRefundEntries preserves parentExternalOrderId
  assert.equal(classifyDoudianAftersaleStage(undefined, "退款关闭").kind, "closed");
  const stPending = classifyDoudianAftersaleStage(undefined, "待商家处理");
  assert.equal(stPending.kind, "active");
  if (stPending.kind === "active") assert.equal(stPending.stage, "pending_review");
  const csv = [
    "子订单编号,主订单编号,售后状态,售后原因",
    "6960000000000010001,6960000000000010099,退款关闭,买家撤回",
    "6960000000000010002,6960000000000010099,待商家审核,拍错",
    "6960000000000020001,6960000000000020099,退款关闭,买家撤回",
  ].join("\n");
  const parsed = parseDouyinSpreadsheetBuffer(Buffer.from(csv, "utf8"), "aftersales.csv");
  assert.equal(parsed.kind, "refunds");
  if (parsed.kind === "refunds") {
    assert.equal(parsed.refundRows?.length, 1);
    assert.equal(parsed.refundRows?.[0]?.externalOrderId, "6960000000000010002");
    assert.ok(
      (parsed.closedRefundEntries ?? []).some(
        (e) => e.externalOrderId === "6960000000000020001" && e.parentExternalOrderId === "6960000000000020099",
      ),
    );
  }

  // M2-06: unknown province returns undefined instead of defaulting to national
  assert.equal(tryInferRegionFromProvince("浙江省"), "jzh");
  assert.equal(tryInferRegionFromProvince("待核对"), null);
  assert.equal(tryInferRegionFromProvince(""), null);

  // M3-01 & M4-05 & M4-06: tracking prefix inference, fallback allowlist, cancelled status set
  assert.equal(inferCarrierCodeFromTrackingNo("SF1234567890123"), "shunfeng");
  assert.equal(inferCarrierCodeFromTrackingNo("YT1234567890123"), "yuantong");
  assert.equal(inferCarrierCodeFromTrackingNo("JDVA123456789012"), "jd");
  assert.equal(inferCarrierCodeFromTrackingNo("1234567890"), undefined);
  assert.ok(DOUDIAN_FALLBACK_CARRIER_ALLOWLIST.includes("yunda"));
  assert.ok(!DOUDIAN_FALLBACK_CARRIER_ALLOWLIST.includes("shunfeng"));
  assert.ok(CANCELLED_DOUDIAN_TRACK_STATUSES.has("shop_canceled"));
  assert.ok(CANCELLED_DOUDIAN_TRACK_STATUSES.has("courier_canceled"));

  // M4-07: freight_over_limit returns pauseWave: false so wave continues healthy weavers
  const gate = evaluateFourDispatchGates({
    targetOrderIds: ["6960000000000030001"],
    selectedOrderIds: ["6960000000000030001"],
    weaverNo: "ZJ26001",
    matchedAddressOptions: ["D1-ZJ26001-林姨 浙江省杭州市"],
    selectedAddressText: "D1-ZJ26001-林姨 浙江省杭州市",
    rowRefundedOrderIds: [],
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    selectedCarrierText: "韵达快递",
    estimatedFreightFen: 850,
    perPackageFreightFen: [850],
    maxFreightFen: 600,
    blockingAlerts: [],
  });
  const esc = decideDispatchRecovery({
    report: gate,
    weaverAlias: "D1-ZJ26001-林姨",
    primaryCarrier: "韵达快递",
    fallbackCarrier: "中通快递",
    maxFreightFen: 600,
    l1MinConfidence: 0.95,
  });
  assert.equal(esc.route, "escalate_l3");
  if (esc.route === "escalate_l3") {
    assert.equal(esc.kind, "freight_over_limit");
    assert.equal(esc.pauseWave, false);
  }

  // M5-06: extractOrderAftersaleMap backfills missing aftersaleOrderIds & confirmedRefundOrderIds into map
  const map = extractOrderAftersaleMap({
    aftersaleState: "in_transit_intercept",
    orderAftersaleMap: { EXT_A: "pending_review" },
    aftersaleOrderIds: ["EXT_A", "EXT_B"],
    confirmedRefundOrderIds: ["EXT_C"],
  });
  assert.equal(map.EXT_A, "pending_review");
  assert.equal(map.EXT_B, "pending_review");
  assert.equal(map.EXT_C, "confirmed");
});

test("R4-M7-01 & M7-02 & M7-03: faultClassifier scopes cloud/business/timeout errors and catches Doudian auth codes", () => {
  // M7-01: business timeout must NOT be classified as CDP_EVAL_TIMEOUT
  assert.equal(classifyWorkstationFault(new Error("等待 checkReqComplete 超时（30s），未确认库存生效")).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("[CAS_CONFLICT] 派单邀约已超时失效，无法操作")).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("fetch_timeout")).code, "CDP_EVAL_TIMEOUT");
  assert.equal(classifyWorkstationFault(new WorkstationFaultError("CDP_EVAL_TIMEOUT", "脚本执行超时")).code, "CDP_EVAL_TIMEOUT");

  // M7-02: AbortSignal.timeout TimeoutError != ABORTED; real emergency stops == ABORTED
  const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  assert.equal(classifyWorkstationFault(timeoutErr).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("ABORTED_BEFORE_SUBMIT: 收到停止指令")).code, "ABORTED");
  assert.equal(classifyWorkstationFault(new Error("紧急急停已触发，同步已中止")).code, "ABORTED");

  // M7-03: non-risk Chinese copy, serialized VALIDATION_ERROR, cloud third-party 429/403, and Doudian auth codes
  assert.equal(classifyWorkstationFault(new Error("请先完成手机号验证")).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("[VALIDATION_ERROR] 请先完成地址验证")).code, "BIZ_VALIDATION");
  assert.equal(classifyWorkstationFault(new AppError(ERROR_CODES.VALIDATION_ERROR, "请先完成地址验证")).code, "BIZ_VALIDATION");
  assert.equal(classifyWorkstationFault(new Error("[EXTERNAL_GATEWAY_ERROR] 快递100接口限流 (HTTP 429)")).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("Cloud HTTP 403")).code, "TRANSIENT_OR_UNKNOWN");
  assert.equal(classifyWorkstationFault(new Error("biz_code_600010901")).code, "DOUDIAN_AUTH_EXPIRED");
  assert.equal(classifyWorkstationFault(new Error("biz_code_401")).code, "DOUDIAN_AUTH_EXPIRED");
  assert.equal(classifyWorkstationFault(new Error("Doudian OpenAPI order.searchList [10005] access_token expired")).code, "DOUDIAN_AUTH_EXPIRED");
});

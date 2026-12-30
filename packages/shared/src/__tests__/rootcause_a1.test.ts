import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  ERROR_CODES,
  classifyGatewayError,
  failedOutcome,
  isOutcome,
  okOutcome,
  outcomeFromGatewayError,
  outcomeFromPostSubmitError,
  unknownOutcome,
  type Outcome,
} from "../index.ts";

test("A1 outcome contract: Outcome<T> constructors and classifyGatewayError fail closed on ambiguous errors", () => {
  const ok: Outcome<number> = okOutcome(42);
  assert.deepEqual(ok, { status: "ok", value: 42 });

  const fail: Outcome<number> = failedOutcome("declined", { retryable: false, faultCode: "NOT_ENOUGH" });
  assert.deepEqual(fail, { status: "failed", retryable: false, reason: "declined", faultCode: "NOT_ENOUGH" });

  const unk: Outcome<number> = unknownOutcome("timeout");
  assert.deepEqual(unk, { status: "unknown", reason: "timeout", reconcileRequired: true });

  assert.deepEqual(outcomeFromPostSubmitError(new Error("socket hang up")), {
    status: "unknown",
    reason: "socket hang up",
    reconcileRequired: true,
  });

  // Ambiguous errors MUST classify as "unknown"
  const abortErr = new Error("The operation was aborted");
  abortErr.name = "AbortError";
  assert.equal(classifyGatewayError(abortErr), "unknown");
  assert.equal(classifyGatewayError(new Error("ECONNRESET")), "unknown");
  assert.equal(classifyGatewayError(new Error("WXPAY_502_GATEWAY_TIMEOUT")), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "timeout")), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "HTTP 503", { httpStatus: 503 })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "HTTP 504", { httpStatus: 504 })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "HTTP 408", { httpStatus: 408 })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "HTTP 429", { httpStatus: 429 })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "微信支付接口响应非合法 JSON", { httpStatus: 400, parseError: true })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "OUT_TRADE_NO_USED", { httpStatus: 400, wxCode: "OUT_TRADE_NO_USED" })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "SYSTEM_ERROR", { httpStatus: 400, wxCode: "SYSTEM_ERROR" })), "unknown");

  const breakerOpenErr = new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "breaker open", { state: "open" });
  assert.equal(classifyGatewayError(breakerOpenErr), "circuit_open");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "half open", { state: "half_open", probeInFlight: true })), "circuit_open");

  // Definitive rejections MUST classify as "failed"
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.VALIDATION_ERROR, "bad param")), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.FORBIDDEN, "forbidden")), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "unconfigured", { unconfigured: true })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "ABNORMAL", { status: "ABNORMAL" })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "CLOSED", { status: "CLOSED" })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "NOT_ENOUGH", { httpStatus: 403, wxCode: "NOT_ENOUGH" })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 param err", { provider: "kuaidi100", returnCode: "400" })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 forbidden", { provider: "kuaidi100", returnCode: 403 })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 no balance", { provider: "kuaidi100", returnCode: "601" })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 bad param", { provider: "kuaidi100", returnCode: "30001" })), "failed");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 bad sign", { provider: "kuaidi100", returnCode: "30002" })), "failed");

  for (const rc of ["200", 200, "408", "429", 429, "500", 500, "501", "502", "503", "504", "", "999", null]) {
    const err = new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `kd100 rc=${String(rc)}`, { provider: "kuaidi100", returnCode: rc });
    assert.equal(classifyGatewayError(err), "unknown", `expected unknown for returnCode=${String(rc)}`);
    assert.equal(outcomeFromGatewayError(err).status, "unknown");
  }
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 missing taskId", { provider: "kuaidi100", method: "bOrder", parseError: true })), "unknown");
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 parse override", { provider: "kuaidi100", returnCode: "400", parseError: true })), "unknown");

  assert.equal(outcomeFromGatewayError(abortErr).status, "unknown");
  const breakerOutcome = outcomeFromGatewayError(breakerOpenErr);
  assert.equal(breakerOutcome.status, "failed");
  assert.equal(breakerOutcome.retryable, true);
  const notEnoughOutcome = outcomeFromGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "NOT_ENOUGH", { httpStatus: 403, wxCode: "NOT_ENOUGH" }));
  assert.equal(notEnoughOutcome.status, "failed");
  assert.equal(notEnoughOutcome.retryable, false);
  const kdBizOutcome = outcomeFromGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 400", { provider: "kuaidi100", returnCode: "400" }));
  assert.deepEqual(kdBizOutcome, { status: "failed", retryable: false, reason: "kd100 400", faultCode: ERROR_CODES.EXTERNAL_GATEWAY_ERROR });
});

test("[D3A-03] isOutcome validates discriminated union structure and optional value predicate", () => {
  const isNum = (v: unknown): v is number => typeof v === "number";
  const isUndef = (v: unknown): v is undefined => v === undefined;

  assert.equal(isOutcome(okOutcome(42), isNum), true);
  assert.equal(isOutcome(okOutcome(undefined)), true);
  assert.equal(isOutcome(okOutcome(undefined), isUndef), true);
  assert.equal(isOutcome(failedOutcome("declined", { retryable: false, faultCode: "E1" }), isNum), true);
  assert.equal(isOutcome(failedOutcome("retry", { retryable: true })), true);
  assert.equal(isOutcome(unknownOutcome("timeout"), isNum), true);
  assert.equal(isOutcome({ status: "failed", retryable: false, reason: "err", faultCode: "" }), true);

  const inheritedOk = Object.assign(Object.create({ value: 42 }), { status: "ok" });
  const rejectedCases: Array<{ label: string; value: unknown; pred?: (v: unknown) => v is unknown }> = [
    { label: "null", value: null },
    { label: "array", value: ["ok"] },
    { label: "primitive", value: "ok" },
    { label: "unknown status", value: { status: "pending", value: 1 } },
    { label: "ok missing value", value: { status: "ok" } },
    { label: "ok missing value with undef predicate", value: { status: "ok" }, pred: isUndef },
    { label: "ok inherited value", value: inheritedOk },
    { label: "ok wrong value type", value: { status: "ok", value: "nope" }, pred: isNum },
    { label: "failed missing retryable", value: { status: "failed", reason: "err" } },
    { label: "failed non-boolean retryable", value: { status: "failed", retryable: "no", reason: "err" } },
    { label: "failed empty reason", value: { status: "failed", retryable: false, reason: "  " } },
    { label: "failed non-string reason", value: { status: "failed", retryable: false, reason: 1 } },
    { label: "failed non-string faultCode", value: { status: "failed", retryable: false, reason: "err", faultCode: 500 } },
    { label: "unknown missing reconcileRequired", value: { status: "unknown", reason: "timeout" } },
    { label: "unknown false reconcileRequired", value: { status: "unknown", reason: "timeout", reconcileRequired: false } },
    { label: "unknown empty reason", value: { status: "unknown", reason: "   ", reconcileRequired: true } },
    { label: "unknown bare status", value: { status: "unknown" } },
  ];
  for (const c of rejectedCases) {
    assert.equal(isOutcome(c.value, c.pred), false, `expected isOutcome to reject ${c.label}`);
  }
});

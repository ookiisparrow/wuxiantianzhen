import assert from "node:assert/strict";
import test from "node:test";
import {
  AppError,
  ERROR_CODES,
  classifyGatewayError,
  failedOutcome,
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
  assert.equal(classifyGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "kd100 biz fail", { provider: "kuaidi100", returnCode: "500" })), "failed");

  assert.equal(outcomeFromGatewayError(abortErr).status, "unknown");
  const breakerOutcome = outcomeFromGatewayError(breakerOpenErr);
  assert.equal(breakerOutcome.status, "failed");
  assert.equal(breakerOutcome.retryable, true);
  const notEnoughOutcome = outcomeFromGatewayError(new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "NOT_ENOUGH", { httpStatus: 403, wxCode: "NOT_ENOUGH" }));
  assert.equal(notEnoughOutcome.status, "failed");
  assert.equal(notEnoughOutcome.retryable, false);
});

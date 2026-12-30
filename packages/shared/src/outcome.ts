import { isRecord } from "./clientPrimitives.ts";
import { AppError, ERROR_CODES } from "./errors.ts";

export type OkOutcome<T> = { readonly status: "ok"; readonly value: T };

export type FailedOutcome = {
  readonly status: "failed";
  readonly retryable: boolean;
  readonly reason: string;
  readonly faultCode?: string;
};

export type UnknownOutcome = {
  readonly status: "unknown";
  readonly reason: string;
  readonly reconcileRequired: true;
};

export type Outcome<T> = OkOutcome<T> | FailedOutcome | UnknownOutcome;

export function isOutcome<T = unknown>(v: unknown, isValue?: (value: unknown) => value is T): v is Outcome<T> {
  if (!isRecord(v)) return false;
  if (v.status === "ok") return Object.hasOwn(v, "value") && (isValue ? isValue(v.value) : true);
  if (v.status === "failed") {
    return typeof v.retryable === "boolean" && typeof v.reason === "string" && v.reason.trim().length > 0 &&
      (v.faultCode === undefined || typeof v.faultCode === "string");
  }
  if (v.status === "unknown") {
    return v.reconcileRequired === true && typeof v.reason === "string" && v.reason.trim().length > 0;
  }
  return false;
}

export function okOutcome<T>(value: T): OkOutcome<T> { return { status: "ok", value }; }

export function failedOutcome(reason: string, opts?: { retryable?: boolean; faultCode?: string }): FailedOutcome {
  return {
    status: "failed",
    retryable: Boolean(opts?.retryable),
    reason: String(reason ?? "").trim() || "unknown_failure",
    ...(opts?.faultCode ? { faultCode: opts.faultCode } : {}),
  };
}

export function unknownOutcome(reason: string): UnknownOutcome {
  return { status: "unknown", reason: String(reason ?? "").trim() || "unknown_outcome", reconcileRequired: true };
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try { return JSON.stringify(err); } catch { return String(err); }
}

export function outcomeFromPostSubmitError(err: unknown): UnknownOutcome {
  return unknownOutcome(errorMessageOf(err).trim() || "post_submit_error");
}

const PRE_EXECUTION_ERROR_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.VALIDATION_ERROR, ERROR_CODES.FORBIDDEN, ERROR_CODES.NOT_FOUND,
  ERROR_CODES.INVALID_STATE_TRANSITION, ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
]);

const AMBIGUOUS_WXPAY_CODES: ReadonlySet<string> = new Set([
  "SYSTEM_ERROR", "SYSTEMERROR", "FREQUENCY_LIMITED", "RATELIMIT_EXCEEDED",
  "OUT_TRADE_NO_USED", "ORDERPAID", "BIZERR_NEED_RETRY",
]);

const RESPONSE_PARSE_ERROR_RE = /非合法\s*JSON|结构非法|响应状态非法|响应缺少|parse\s*error|unexpected token|json/i;

export type GatewayErrorClass = "failed" | "circuit_open" | "unknown";

export function classifyGatewayError(err: unknown): GatewayErrorClass {
  if (!(err instanceof AppError)) return "unknown";
  if (PRE_EXECUTION_ERROR_CODES.has(err.code)) return "failed";
  const d = err.details && typeof err.details === "object" && !Array.isArray(err.details)
    ? (err.details as Record<string, unknown>)
    : undefined;
  if (!d || d.parseError === true) return "unknown";
  if (d.unconfigured === true || d.definitiveFailure === true) return "failed";
  if (d.state === "open" || d.state === "half_open" || d.probeInFlight === true) return "circuit_open";
  if (d.status === "ABNORMAL" || d.status === "CLOSED") return "failed";
  if (typeof d.httpStatus === "number") {
    if (d.httpStatus === 408 || d.httpStatus === 429 || d.httpStatus >= 500) return "unknown";
    if (d.httpStatus >= 400 && d.httpStatus < 500) {
      if (RESPONSE_PARSE_ERROR_RE.test(err.message)) return "unknown";
      const wxCode = typeof d.wxCode === "string" ? d.wxCode.trim().toUpperCase() : "";
      return wxCode && AMBIGUOUS_WXPAY_CODES.has(wxCode) ? "unknown" : "failed";
    }
    return "unknown";
  }
  if (d.returnCode !== undefined) {
    const rc = typeof d.returnCode === "number" || typeof d.returnCode === "string" ? String(d.returnCode).trim() : "";
    return rc !== "408" && rc !== "429" && /^(?:4\d\d|60[01]|3000[12])$/.test(rc) ? "failed" : "unknown";
  }
  return "unknown";
}

export function outcomeFromGatewayError(err: unknown): FailedOutcome | UnknownOutcome {
  const msg = errorMessageOf(err).trim() || "gateway_error";
  const kind = classifyGatewayError(err);
  if (kind === "unknown") return unknownOutcome(msg);
  return failedOutcome(msg, { retryable: kind === "circuit_open", ...(err instanceof AppError ? { faultCode: err.code } : {}) });
}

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

export function okOutcome<T>(value: T): OkOutcome<T> {
  return { status: "ok", value };
}

export function failedOutcome(
  reason: string,
  opts?: { retryable?: boolean; faultCode?: string },
): FailedOutcome {
  const cleanReason = String(reason ?? "").trim() || "unknown_failure";
  return {
    status: "failed",
    retryable: Boolean(opts?.retryable),
    reason: cleanReason,
    ...(opts?.faultCode ? { faultCode: opts.faultCode } : {}),
  };
}

export function unknownOutcome(reason: string): UnknownOutcome {
  const cleanReason = String(reason ?? "").trim() || "unknown_outcome";
  return {
    status: "unknown",
    reason: cleanReason,
    reconcileRequired: true,
  };
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export function outcomeFromPostSubmitError(err: unknown): UnknownOutcome {
  const msg = errorMessageOf(err).trim();
  return unknownOutcome(msg || "post_submit_error");
}

const PRE_EXECUTION_ERROR_CODES: ReadonlySet<string> = new Set([
  ERROR_CODES.VALIDATION_ERROR,
  ERROR_CODES.FORBIDDEN,
  ERROR_CODES.NOT_FOUND,
  ERROR_CODES.INVALID_STATE_TRANSITION,
  ERROR_CODES.DUPLICATE_IDEMPOTENCY_KEY,
]);

const AMBIGUOUS_WXPAY_CODES: ReadonlySet<string> = new Set([
  "SYSTEM_ERROR",
  "SYSTEMERROR",
  "FREQUENCY_LIMITED",
  "RATELIMIT_EXCEEDED",
  "OUT_TRADE_NO_USED",
  "ORDERPAID",
  "BIZERR_NEED_RETRY",
]);

const RESPONSE_PARSE_ERROR_RE = /非合法\s*JSON|结构非法|响应状态非法|响应缺少|parse\s*error|unexpected token|json/i;

export type GatewayErrorClass = "failed" | "circuit_open" | "unknown";

/**
 * Classify an external gateway error into definitive failure ("failed"),
 * local circuit-breaker protection ("circuit_open"), or ambiguous ("unknown").
 * Fail-closed: timeouts, aborts, 5xx, network errors, and response-parse errors after send are always "unknown".
 */
export function classifyGatewayError(err: unknown): GatewayErrorClass {
  if (!(err instanceof AppError)) return "unknown";
  if (PRE_EXECUTION_ERROR_CODES.has(err.code)) return "failed";
  const d = err.details && typeof err.details === "object" && !Array.isArray(err.details)
    ? (err.details as Record<string, unknown>)
    : undefined;
  if (!d) return "unknown";
  if (d.parseError === true) return "unknown";
  if (d.unconfigured === true || d.definitiveFailure === true) return "failed";
  if (d.state === "open" || d.state === "half_open" || d.probeInFlight === true) return "circuit_open";
  if (d.status === "ABNORMAL" || d.status === "CLOSED") return "failed";
  if (typeof d.httpStatus === "number") {
    if (d.httpStatus === 408 || d.httpStatus === 429 || d.httpStatus >= 500) return "unknown";
    if (d.httpStatus >= 400 && d.httpStatus < 500) {
      if (RESPONSE_PARSE_ERROR_RE.test(err.message)) return "unknown";
      const wxCode = typeof d.wxCode === "string" ? d.wxCode.trim().toUpperCase() : "";
      if (wxCode && AMBIGUOUS_WXPAY_CODES.has(wxCode)) return "unknown";
      return "failed";
    }
    return "unknown";
  }
  if (d.returnCode !== undefined) return "failed";
  return "unknown";
}

export function outcomeFromGatewayError(err: unknown): FailedOutcome | UnknownOutcome {
  const msg = errorMessageOf(err).trim() || "gateway_error";
  const kind = classifyGatewayError(err);
  if (kind === "unknown") return unknownOutcome(msg);
  const faultCode = err instanceof AppError ? err.code : undefined;
  return failedOutcome(msg, { retryable: kind === "circuit_open", ...(faultCode ? { faultCode } : {}) });
}

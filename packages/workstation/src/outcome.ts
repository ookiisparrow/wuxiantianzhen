import { errMsg } from "./fsUtils.ts";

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

export function outcomeFromPostSubmitError(err: unknown): UnknownOutcome {
  const msg = errMsg(err).trim();
  return unknownOutcome(msg || "post_submit_error");
}

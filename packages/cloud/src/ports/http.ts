import { AppError, ERROR_CODES } from "@wxtz/shared";

export const DEFAULT_HTTP_TIMEOUT_MS = 8000;
export const DEFAULT_HTTP_MAX_RETRIES = 2;
export const DEFAULT_HTTP_RETRY_DELAY_MS = 120;

const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export interface FetchRetryOptions {
  timeoutMs?: number;
  idempotent?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface FetchJsonCheckedOptions extends FetchRetryOptions {
  provider: string;
  label: string;
  errorPrefix: string;
  detailKey: "method" | "api" | "endpointPath";
  allowEmptyBody?: boolean;
  onNonOk?: (status: number, rawText: string) => Record<string, unknown> | null;
}

export const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function pickNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

export function resolveFetchImpl(fetchImpl?: typeof fetch): typeof fetch {
  const fn = fetchImpl ?? globalThis.fetch;
  if (typeof fn !== "function") throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, "当前运行环境不支持全局 fetch");
  return fn;
}

export function assertRequiredEnvs(pairs: ReadonlyArray<readonly [string, string]>, msgPrefix: string): void {
  const missing = pairs.filter(([, v]) => !v).map(([k]) => k);
  if (missing.length > 0) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${msgPrefix}: ${missing.join(", ")}`, { missing });
  }
}

export function parseHttpUrl(raw: string, envName: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${envName} 必须是合法的 HTTP(S) URL`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${envName} 仅支持 http/https 协议`);
  }
  return raw;
}

export function parseTimeoutEnv(raw: string | undefined, envName: string, defaultMs: number = DEFAULT_HTTP_TIMEOUT_MS): number {
  const clean = raw?.trim() ?? "";
  if (!clean) return defaultMs;
  const n = Number(clean);
  if (!Number.isInteger(n) || n < 500 || n > 30000) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `${envName} 必须是 500-30000 的整数`);
  }
  return n;
}

export function normalizePemEnv(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  return !trimmed ? "" : (trimmed.includes("\\n") ? trimmed.replace(/\\n/g, "\n") : trimmed).trim();
}

/** Truncates a string so its UTF-8 byte length is at most `maxBytes` without splitting multi-byte chars. */
export function truncateUtf8Bytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0 || !str) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let usedBytes = 0;
  let out = "";
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (usedBytes + chBytes > maxBytes) break;
    out += ch;
    usedBytes += chBytes;
  }
  return out;
}

const sleepMs = (ms: number) => (ms <= 0 ? Promise.resolve() : new Promise<void>((r) => setTimeout(r, ms)));

function computeRetryDelayMs(baseDelayMs: number, attempt: number): number {
  if (baseDelayMs <= 0) return 0;
  const scaled = attempt === 0 ? baseDelayMs : Math.min(Math.round(baseDelayMs * 2.5 ** attempt), 500);
  return scaled + Math.floor(Math.random() * Math.max(1, Math.floor(scaled * 0.2)));
}

/** Executes `fetchImpl` with per-attempt `AbortController` timeout and bounded retries for idempotent requests. */
export async function fetchWithTimeoutAndRetry(
  fetchImpl: typeof fetch,
  url: string | URL,
  init?: RequestInit,
  opts?: FetchRetryOptions,
): Promise<Response> {
  const timeoutMs =
    typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_HTTP_TIMEOUT_MS;
  const idempotent = opts?.idempotent === true;
  const maxRetries = idempotent
    ? Math.max(0, typeof opts?.maxRetries === "number" && Number.isInteger(opts.maxRetries) ? opts.maxRetries : DEFAULT_HTTP_MAX_RETRIES)
    : 0;
  const baseDelay =
    typeof opts?.retryDelayMs === "number" && Number.isFinite(opts.retryDelayMs) && opts.retryDelayMs >= 0 ? opts.retryDelayMs : DEFAULT_HTTP_RETRY_DELAY_MS;
  const callerSignal = init?.signal ?? undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let onCallerAbort: (() => void) | undefined;
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        controller.abort(callerSignal.reason);
      } else {
        onCallerAbort = () => controller.abort(callerSignal.reason);
        callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      }
    }

    try {
      const response = await fetchImpl(url, { ...init, signal: controller.signal });
      const rawText = await response.text();
      if (idempotent && RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < maxRetries && !callerSignal?.aborted) {
        clearTimeout(timer);
        if (callerSignal && onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
        await sleepMs(computeRetryDelayMs(baseDelay, attempt));
        continue;
      }
      if (response.status >= 200 && response.status <= 599) {
        return new Response(NULL_BODY_STATUSES.has(response.status) ? null : rawText, {
          status: response.status, statusText: response.statusText, headers: response.headers,
        });
      }
      return response;
    } catch (err: unknown) {
      if (!idempotent || attempt >= maxRetries || callerSignal?.aborted) throw err;
      await sleepMs(computeRetryDelayMs(baseDelay, attempt));
    } finally {
      clearTimeout(timer);
      if (callerSignal && onCallerAbort) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }
  throw new Error("fetchWithTimeoutAndRetry exhausted attempts unexpectedly");
}

export async function fetchJsonChecked(
  fetchImpl: typeof fetch,
  url: string | URL,
  init: RequestInit,
  opts: FetchJsonCheckedOptions,
): Promise<Record<string, unknown> | null> {
  const details = { provider: opts.provider, [opts.detailKey]: opts.label };
  let response: Response;
  let rawText: string;
  try {
    response = await fetchWithTimeoutAndRetry(fetchImpl, url, init, opts);
    rawText = await response.text();
  } catch (err: unknown) {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${opts.errorPrefix}请求失败 (${opts.label}): ${err instanceof Error ? err.message : String(err)}`, details);
  }
  if (!response.ok) {
    if (opts.onNonOk) return opts.onNonOk(response.status, rawText);
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${opts.errorPrefix}返回 HTTP ${response.status} (${opts.label})`, { ...details, httpStatus: response.status });
  }
  let parsed: unknown;
  try {
    parsed = opts.allowEmptyBody && !rawText ? {} : JSON.parse(rawText);
  } catch {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${opts.errorPrefix}响应非合法 JSON (${opts.label})`, details);
  }
  if (!isPlainRecord(parsed)) {
    throw new AppError(ERROR_CODES.EXTERNAL_GATEWAY_ERROR, `${opts.errorPrefix}响应结构非法 (${opts.label})`, details);
  }
  return parsed;
}

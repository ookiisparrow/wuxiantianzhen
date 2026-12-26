import type { InPageDomHelpersRuntime, InPageDomRisk } from "./domHelpers.ts";

interface ForensicsDeltaLike {
  timestamps?: unknown[];
  heavyTimestamps?: unknown[];
}

interface ForensicsLogEntryLike {
  riskKind?: string;
  path?: unknown;
  verifyType?: unknown;
}

interface SafeFetchArgs {
  u: string;
  i?: RequestInit;
  t: number;
  a: boolean;
}

interface ForensicsDrainArg {
  stateKey: string;
  legacyFlightKey?: string;
  legacyDeltaKey?: string;
}

declare const checkPageRiskDom: InPageDomHelpersRuntime["checkPageRiskDom"];
declare const isVcDomActive: InPageDomHelpersRuntime["isVcDomActive"];
declare const parseRe: InPageDomHelpersRuntime["parseRe"];
declare const _peekNetRateWaitMs: (rawUrl: string) => unknown;
declare const safeFetchJson: (
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  allowFallback: boolean,
  allowLoginPage: boolean,
) => Promise<unknown>;
declare const __snippetResult: unknown;

function findFunctionBodyOpen(fnSrc: string): number {
  let parenDepth = 0;
  for (let i = 0; i < fnSrc.length; i++) {
    const ch = fnSrc[i];
    if (ch === "(") parenDepth++;
    else if (ch === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (parenDepth === 0 && ch === "=" && fnSrc[i + 1] === ">") {
      let j = i + 2;
      while (j < fnSrc.length && /\s/.test(fnSrc.charAt(j))) j++;
      return fnSrc[j] === "{" ? j : -1;
    }
  }
  return -1;
}

const SAFE_IDENT_PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const STICKY_WS_RE = /[ \t\n\r]*/y;
const STICKY_JSON_STR_RE = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const STICKY_JSON_NUM_RE = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const STICKY_IDENT_PATH_RE = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/y;
const STICKY_IDENT_KEY_RE = /[A-Za-z_$][\w$]*/y;
const STICKY_BOOL_NULL_RE = /(?:true|false|null)(?![A-Za-z0-9_$])/y;

function matchStickyEnd(re: RegExp, src: string, idx: number): number {
  re.lastIndex = idx;
  const m = re.exec(src);
  return m ? re.lastIndex : -1;
}

function skipJsonWs(src: string, idx: number): number {
  STICKY_WS_RE.lastIndex = idx;
  STICKY_WS_RE.exec(src);
  return STICKY_WS_RE.lastIndex;
}

function isValidJsonText(src: string): boolean {
  try {
    JSON.parse(src);
    return true;
  } catch (err) {
    if (err instanceof SyntaxError) return false;
    throw err;
  }
}

function readSafeValEnd(src: string, idx: number): number {
  const cur = skipJsonWs(src, idx);
  const ch = src[cur];
  if (ch === "{") return readSafeObjLiteralEnd(src, cur);
  if (ch === "[") return readSafeArrLiteralEnd(src, cur);
  if (ch === "\"") return matchStickyEnd(STICKY_JSON_STR_RE, src, cur);
  if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9")) return matchStickyEnd(STICKY_JSON_NUM_RE, src, cur);
  const litEnd = matchStickyEnd(STICKY_BOOL_NULL_RE, src, cur);
  return litEnd >= 0 ? litEnd : matchStickyEnd(STICKY_IDENT_PATH_RE, src, cur);
}

function readSafeArrLiteralEnd(src: string, idx: number): number {
  let cur = skipJsonWs(src, idx);
  if (src[cur] !== "[") return -1;
  cur = skipJsonWs(src, cur + 1);
  if (src[cur] === "]") return cur + 1;
  while (cur < src.length) {
    const valEnd = readSafeValEnd(src, cur);
    if (valEnd < 0) return -1;
    cur = skipJsonWs(src, valEnd);
    if (src[cur] === "]") return cur + 1;
    if (src[cur] !== ",") return -1;
    cur++;
  }
  return -1;
}

function readSafeObjLiteralEnd(src: string, idx: number): number {
  let cur = skipJsonWs(src, idx);
  if (src[cur] !== "{") return -1;
  cur = skipJsonWs(src, cur + 1);
  if (src[cur] === "}") return cur + 1;
  while (cur < src.length) {
    cur = skipJsonWs(src, cur);
    const keyEnd = matchStickyEnd(src[cur] === "\"" ? STICKY_JSON_STR_RE : STICKY_IDENT_KEY_RE, src, cur);
    if (keyEnd < 0) return -1;
    cur = skipJsonWs(src, keyEnd);
    if (src[cur] !== ":") return -1;
    const valEnd = readSafeValEnd(src, cur + 1);
    if (valEnd < 0) return -1;
    cur = skipJsonWs(src, valEnd);
    if (src[cur] === "}") return cur + 1;
    if (src[cur] !== ",") return -1;
    cur++;
  }
  return -1;
}

function assertSafeEvalArgExpr(argExpr: string): string {
  if (typeof argExpr !== "string") {
    throw new TypeError(`evalInPage argExpr must be a string, received ${typeof argExpr}`);
  }
  const trimmed = argExpr.trim();
  if (!trimmed) {
    throw new TypeError("evalInPage argExpr must not be empty");
  }
  const allowedShape = SAFE_IDENT_PATH_RE.test(trimmed)
    || isValidJsonText(trimmed)
    || (() => { const end = readSafeObjLiteralEnd(trimmed, 0); return end >= 0 && skipJsonWs(trimmed, end) === trimmed.length; })();
  if (!allowedShape) {
    throw new TypeError(`evalInPage rejected unsafe argExpr: ${trimmed.slice(0, 80)}`);
  }
  return assertSingleJsAssignmentExprV8(trimmed, "argExpr");
}

const ASYNC_FN_CTOR: FunctionConstructor = (async function () {}).constructor as FunctionConstructor;

function assertValidJsPreambleV8(preambleJs: string): string {
  if (typeof preambleJs !== "string") {
    throw new TypeError(`evalInPage preambleJs must be a string, received ${typeof preambleJs}`);
  }
  try {
    ASYNC_FN_CTOR(preambleJs);
    ASYNC_FN_CTOR(`{\n${preambleJs}\n}`);
    ASYNC_FN_CTOR(`if (true) {\n${preambleJs}\n}`);
    ASYNC_FN_CTOR(`while (false) {\n${preambleJs}\n}`);
  } catch (err) {
    throw new TypeError("evalInPage rejected unsafe preambleJs", { cause: err });
  }
  return preambleJs;
}

function assertSingleJsAssignmentExprV8(expr: string, label: string): string {
  if (typeof expr !== "string") {
    throw new TypeError(`evalInPage ${label} must be a string, received ${typeof expr}`);
  }
  if (!expr.trim()) {
    throw new TypeError(`evalInPage ${label} must not be empty`);
  }
  try {
    ASYNC_FN_CTOR(`return (\n${expr}\n);`);
    ASYNC_FN_CTOR(`return [\n${expr}\n];`);
    ASYNC_FN_CTOR(`class __ExprCheck { __x =\n${expr}\n; }`);
  } catch (err) {
    throw new TypeError(`evalInPage rejected unsafe ${label}`, { cause: err });
  }
  return expr;
}

function containsOwnProtoKey(value: unknown, seen = new Set<unknown>()): boolean {
  if (!value || typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((v) => containsOwnProtoKey(v, seen));
  if (Object.prototype.hasOwnProperty.call(value, "__proto__")) return true;
  return Object.values(value as Record<string, unknown>).some((v) => containsOwnProtoKey(v, seen));
}

export function serializeSafeEvalArg(value: unknown): string {
  if (containsOwnProtoKey(value)) {
    throw new TypeError("evalInPage structured arg must not contain own __proto__ key");
  }
  const raw = JSON.stringify(value);
  if (typeof raw !== "string") {
    throw new TypeError("evalInPage structured arg must be JSON-serializable");
  }
  const escaped = raw.replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  return assertSafeEvalArgExpr(escaped);
}

export function serializePageFn<T extends (...args: never[]) => unknown>(fn: T): string {
  if (typeof fn !== "function") {
    throw new TypeError(`evalInPage requires a function callback, received ${typeof fn}`);
  }
  return Function.prototype.toString.call(fn).replace(/\n[ \t]+\}$/, "\n}");
}

export function evalInPage<T extends (...args: never[]) => unknown>(fn: T, argExpr?: string): string {
  const fnSrc = serializePageFn(fn);
  if (argExpr !== undefined) {
    const safeArg = assertSafeEvalArgExpr(argExpr);
    return `page.evaluate(${fnSrc}, ${safeArg})`;
  }
  return `page.evaluate(${fnSrc})`;
}

export function evalInPageWithPreamble<T extends (...args: never[]) => unknown>(
  preambleJs: string,
  fn: T,
  argExpr?: string,
): string {
  assertValidJsPreambleV8(preambleJs);
  const fnSrc = serializePageFn(fn);
  const bodyOpen = findFunctionBodyOpen(fnSrc);
  if (bodyOpen === -1) {
    throw new TypeError("evalInPageWithPreamble requires a block-bodied arrow function");
  }
  const injected = `${fnSrc.slice(0, bodyOpen + 1)}\n${preambleJs}\n${fnSrc.slice(bodyOpen + 1)}`;
  assertSingleJsAssignmentExprV8(injected, "injected function");
  if (argExpr !== undefined) {
    const safeArg = assertSafeEvalArgExpr(argExpr);
    return `page.evaluate(${injected}, ${safeArg})`;
  }
  return `page.evaluate(${injected})`;
}

export function evalPing(): string {
  const ping: () => number = () => 1;
  return evalInPage(ping);
}

export function evalLocationHref(): string {
  const readHref: () => string = () => location.href;
  return evalInPage(readHref);
}

export function evalLocationProtocol(): string {
  const readProtocol: () => string = () => String(location.protocol || "");
  return evalInPage(readProtocol);
}

export function evalIsOnlinePostUrl(): string {
  const isOnlinePost: () => boolean = () => (location.href || "").includes("/logistics/online-post");
  return evalInPage(isOnlinePost);
}

export function evalWaitDomReady(): string {
  const waitDomReady: () => Promise<void> = async () => {
    const deadline = Date.now() + 2500;
    while (document.readyState === "loading" && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
    }
  };
  return evalInPage(waitDomReady);
}

export function evalCheckPageRiskDom(domHelpersJs: string): string {
  const checkRisk: () => InPageDomRisk = () => {
    return checkPageRiskDom();
  };
  return evalInPageWithPreamble(domHelpersJs, checkRisk);
}

export function evalCheckPageRiskDomWithVc(domHelpersJs: string): string {
  const checkRiskWithVc: () => InPageDomRisk & { vcActive: boolean } = () => {
    const risk = checkPageRiskDom();
    return { ...risk, vcActive: isVcDomActive() };
  };
  return evalInPageWithPreamble(domHelpersJs, checkRiskWithVc);
}

export function evalCheckLoginAndVc(domHelpersJs: string, argExpr: string): string {
  const checkLoginAndVc: (cfg: { loginUrlRe: string; auth?: string; captcha?: string }) => Record<string, boolean> = (cfg) => {
    const loginRe = parseRe(cfg.loginUrlRe);
    return {
      [cfg.auth || "authRedirected"]: loginRe.test(String(location.href || "")),
      [cfg.captcha || "captchaDetected"]: isVcDomActive(),
    };
  };
  return evalInPageWithPreamble(domHelpersJs, checkLoginAndVc, argExpr);
}

export function evalRatePeek(inPageRiskJs: string, urlArgExpr: string): string {
  const peekRate: (u: string) => unknown = (u) => {
    return _peekNetRateWaitMs(u);
  };
  return evalInPageWithPreamble(inPageRiskJs, peekRate, urlArgExpr);
}

export function evalSafeFetchJson(inPageRiskJs: string, argExpr: string): string {
  const runSafeFetch: (arg: SafeFetchArgs) => Promise<unknown> = async ({ u, i, t, a }) => {
    return await safeFetchJson(u, i, t, false, a);
  };
  return evalInPageWithPreamble(inPageRiskJs, runSafeFetch, argExpr);
}

export function evalForensicsDrain(argExpr: string): string {
  const drainForensics: (cfg: ForensicsDrainArg) => {
    flightLog: ForensicsLogEntryLike[];
    rateDelta: { timestamps: unknown[]; heavyTimestamps: unknown[] };
    pageUrl: string;
    triggerPath: string;
    verifyType: string;
  } = (cfg) => {
    const win = window as unknown as Record<PropertyKey, unknown>;
    const st = win[Symbol.for(cfg.stateKey)] as { flightLog?: unknown; rateLimiterDelta?: unknown } | undefined;
    const legLog = cfg.legacyFlightKey ? win[cfg.legacyFlightKey] : undefined;
    const rawLog = Array.isArray(st?.flightLog)
      ? (st.flightLog as ForensicsLogEntryLike[])
      : (Array.isArray(legLog) ? (legLog as ForensicsLogEntryLike[]) : []);
    const legDelta = cfg.legacyDeltaKey ? win[cfg.legacyDeltaKey] : undefined;
    const d = st?.rateLimiterDelta && typeof st.rateLimiterDelta === "object"
      ? (st.rateLimiterDelta as ForensicsDeltaLike)
      : (legDelta && typeof legDelta === "object" ? (legDelta as ForensicsDeltaLike) : null);
    const log = rawLog.slice(-60);
    const deltaTimestamps = Array.isArray(d?.timestamps) ? d.timestamps.slice(-60) : [];
    const deltaHeavyTimestamps = Array.isArray(d?.heavyTimestamps) ? d.heavyTimestamps.slice(-60) : [];
    if (d) {
      d.timestamps = [];
      d.heavyTimestamps = [];
    }
    const lastRisk = [...log].reverse().find((r) => r && (r.riskKind === "captcha" || r.riskKind === "auth_expired")) || null;
    return {
      flightLog: log,
      rateDelta: { timestamps: deltaTimestamps, heavyTimestamps: deltaHeavyTimestamps },
      pageUrl: String(location.href || ""),
      triggerPath: lastRisk?.path ? String(lastRisk.path) : "",
      verifyType: lastRisk?.verifyType ? String(lastRisk.verifyType) : "",
    };
  };
  return evalInPage(drainForensics, argExpr);
}

export function evalSnippetResult(snippetExpr: string, argExpr?: string): string {
  assertSingleJsAssignmentExprV8(snippetExpr, "snippetExpr");
  if (argExpr !== undefined) {
    const runSnippetWithArg: (arg: unknown) => unknown = (arg) => {
      return (__snippetResult as (a: unknown) => unknown)(arg);
    };
    return evalInPageWithPreamble(`const __snippetResult = (${snippetExpr});`, runSnippetWithArg, argExpr);
  }
  const runSnippet: () => unknown = () => {
    return __snippetResult;
  };
  return evalInPageWithPreamble(`const __snippetResult = (${snippetExpr});`, runSnippet);
}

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

declare const checkPageRiskDom: InPageDomHelpersRuntime["checkPageRiskDom"];
declare const isVcDomActive: InPageDomHelpersRuntime["isVcDomActive"];
declare const _peekNetRateWaitMs: (rawUrl: string) => unknown;
declare const safeFetchJson: (
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
  allowFallback: boolean,
  allowLoginPage: boolean,
) => Promise<unknown>;
declare const __loginCfg: { loginUrlRe: string; auth: string; captcha: string };
declare const rawLog: readonly ForensicsLogEntryLike[];
declare const d: ForensicsDeltaLike | null;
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
const SAFE_IDENT_START_RE = /^[A-Za-z_$]/;
const SAFE_IDENT_PART_RE = /^[\w$]/;

function skipJsonWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && (src[i] === " " || src[i] === "\t" || src[i] === "\n" || src[i] === "\r")) i++;
  return i;
}

function readJsonStringEnd(src: string, idx: number): number {
  if (src[idx] !== "\"") return -1;
  let i = idx + 1;
  while (i < src.length) {
    const code = src.charCodeAt(i);
    if (code < 0x20) return -1;
    const ch = src[i];
    if (ch === "\"") return i + 1;
    if (ch === "\\") {
      const next = src[i + 1];
      if (!next) return -1;
      if (next === "u") {
        if (!/^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) return -1;
        i += 6;
        continue;
      }
      if (!"\"\\/bfnrt".includes(next)) return -1;
      i += 2;
      continue;
    }
    i++;
  }
  return -1;
}

function readJsonNumberEnd(src: string, idx: number): number {
  let i = idx;
  if (src[i] === "-") i++;
  const ch0 = src[i];
  if (ch0 === "0") i++;
  else if (ch0 !== undefined && ch0 >= "1" && ch0 <= "9") {
    while (i < src.length) {
      const ch = src[i];
      if (ch === undefined || ch < "0" || ch > "9") break;
      i++;
    }
  } else return -1;
  if (src[i] === ".") {
    i++;
    const start = i;
    while (i < src.length) {
      const ch = src[i];
      if (ch === undefined || ch < "0" || ch > "9") break;
      i++;
    }
    if (i === start) return -1;
  }
  if (src[i] === "e" || src[i] === "E") {
    i++;
    if (src[i] === "+" || src[i] === "-") i++;
    const start = i;
    while (i < src.length) {
      const ch = src[i];
      if (ch === undefined || ch < "0" || ch > "9") break;
      i++;
    }
    if (i === start) return -1;
  }
  return i;
}

function readJsonValueEnd(src: string, idx: number): number {
  const i = skipJsonWs(src, idx);
  const ch = src[i];
  if (ch === "\"") return readJsonStringEnd(src, i);
  if (ch === "-" || (ch !== undefined && ch >= "0" && ch <= "9")) return readJsonNumberEnd(src, i);
  if (src.startsWith("true", i)) return i + 4;
  if (src.startsWith("false", i)) return i + 5;
  if (src.startsWith("null", i)) return i + 4;
  if (ch === "[") {
    let cur = skipJsonWs(src, i + 1);
    if (src[cur] === "]") return cur + 1;
    while (cur < src.length) {
      cur = readJsonValueEnd(src, cur);
      if (cur < 0) return -1;
      cur = skipJsonWs(src, cur);
      if (src[cur] === "]") return cur + 1;
      if (src[cur] !== ",") return -1;
      cur++;
    }
    return -1;
  }
  if (ch === "{") {
    let cur = skipJsonWs(src, i + 1);
    if (src[cur] === "}") return cur + 1;
    while (cur < src.length) {
      cur = readJsonStringEnd(src, skipJsonWs(src, cur));
      if (cur < 0) return -1;
      cur = skipJsonWs(src, cur);
      if (src[cur] !== ":") return -1;
      cur = readJsonValueEnd(src, cur + 1);
      if (cur < 0) return -1;
      cur = skipJsonWs(src, cur);
      if (src[cur] === "}") return cur + 1;
      if (src[cur] !== ",") return -1;
      cur++;
    }
    return -1;
  }
  return -1;
}

function isValidJsonText(src: string): boolean {
  const end = readJsonValueEnd(src, 0);
  return end >= 0 && skipJsonWs(src, end) === src.length;
}

function readIdentPathEnd(src: string, idx: number): number {
  let i = idx;
  if (!SAFE_IDENT_START_RE.test(src.slice(i, i + 1))) return -1;
  i++;
  while (i < src.length && SAFE_IDENT_PART_RE.test(src.slice(i, i + 1))) i++;
  while (src[i] === ".") {
    const nextStart = i + 1;
    if (!SAFE_IDENT_START_RE.test(src.slice(nextStart, nextStart + 1))) return -1;
    i = nextStart + 1;
    while (i < src.length && SAFE_IDENT_PART_RE.test(src.slice(i, i + 1))) i++;
  }
  return i;
}

function readIdentKeyEnd(src: string, idx: number): number {
  let i = idx;
  if (!SAFE_IDENT_START_RE.test(src.slice(i, i + 1))) return -1;
  i++;
  while (i < src.length && SAFE_IDENT_PART_RE.test(src.slice(i, i + 1))) i++;
  return i;
}

function readSafeObjLiteralEnd(src: string, idx: number): number {
  let cur = skipJsonWs(src, idx);
  if (src[cur] !== "{") return -1;
  cur = skipJsonWs(src, cur + 1);
  if (src[cur] === "}") return cur + 1;
  while (cur < src.length) {
    cur = skipJsonWs(src, cur);
    const keyEnd = src[cur] === "\"" ? readJsonStringEnd(src, cur) : readIdentKeyEnd(src, cur);
    if (keyEnd < 0) return -1;
    cur = skipJsonWs(src, keyEnd);
    if (src[cur] !== ":") return -1;
    cur = skipJsonWs(src, cur + 1);
    let valEnd = -1;
    const valCh = src[cur];
    if (valCh === "{") valEnd = readSafeObjLiteralEnd(src, cur);
    else if (valCh === "\"") valEnd = readJsonStringEnd(src, cur);
    else if (valCh === "-" || (valCh !== undefined && valCh >= "0" && valCh <= "9")) {
      valEnd = readJsonNumberEnd(src, cur);
    } else if (src.startsWith("true", cur)) valEnd = cur + 4;
    else if (src.startsWith("false", cur)) valEnd = cur + 5;
    else if (src.startsWith("null", cur)) valEnd = cur + 4;
    else valEnd = readIdentPathEnd(src, cur);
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
  if (SAFE_IDENT_PATH_RE.test(trimmed)) return trimmed;
  if (isValidJsonText(trimmed)) return trimmed;
  const objEnd = readSafeObjLiteralEnd(trimmed, 0);
  if (objEnd >= 0 && skipJsonWs(trimmed, objEnd) === trimmed.length) return trimmed;
  throw new TypeError(`evalInPage rejected unsafe argExpr: ${trimmed.slice(0, 80)}`);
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

export function evalCheckLoginAndVc(
  domHelpersJs: string,
  loginUrlReSource: string,
  fields: { auth: string; captcha: string } = { auth: "authRedirected", captcha: "captchaDetected" },
): string {
  const preamble = `${domHelpersJs}\nconst __loginCfg = ${JSON.stringify({
    loginUrlRe: loginUrlReSource,
    auth: fields.auth,
    captcha: fields.captcha,
  })};`;
  const checkLoginAndVc: () => Record<string, boolean> = () => {
    const rawRe = __loginCfg.loginUrlRe;
    const slash = rawRe.lastIndexOf("/");
    const loginRe = slash > 0 && rawRe.startsWith("/")
      ? new RegExp(rawRe.slice(1, slash), rawRe.slice(slash + 1))
      : new RegExp(rawRe);
    return {
      [__loginCfg.auth]: loginRe.test(String(location.href || "")),
      [__loginCfg.captcha]: isVcDomActive(),
    };
  };
  return evalInPageWithPreamble(preamble, checkLoginAndVc);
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

export function evalForensicsDrain(drainExpr: string): string {
  const drainForensics: () => {
    flightLog: ForensicsLogEntryLike[];
    rateDelta: { timestamps: unknown[]; heavyTimestamps: unknown[] };
    pageUrl: string;
    triggerPath: string;
    verifyType: string;
  } = () => {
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
  return evalInPageWithPreamble(drainExpr, drainForensics);
}

export function evalSnippetResult(snippetExpr: string): string {
  assertSingleJsAssignmentExprV8(snippetExpr, "snippetExpr");
  const runSnippet: () => unknown = () => {
    return __snippetResult;
  };
  return evalInPageWithPreamble(`const __snippetResult = (${snippetExpr});`, runSnippet);
}

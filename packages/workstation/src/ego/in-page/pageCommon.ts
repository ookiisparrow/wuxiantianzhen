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

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "else",
  "do",
]);

function isJsIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$";
}

function isJsIdentPart(ch: string): boolean {
  return isJsIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function assertBalancedJsFragment(
  src: string,
  opts?: { forbidTopLevelSemicolon?: boolean },
): string {
  if (typeof src !== "string") {
    throw new TypeError(`evalInPage JS fragment must be a string, received ${typeof src}`);
  }
  const forbidTopSemi = opts?.forbidTopLevelSemicolon === true;
  const stack: Array<"(" | "[" | "{" | "${"> = [];
  let inTemplate = false;
  let expectRegex = true;
  let prevWasDot = false;
  let i = 0;

  while (i < src.length) {
    if (inTemplate) {
      const ch = src[i];
      if (ch === "\\") {
        i += i + 1 < src.length ? 2 : 1;
        continue;
      }
      if (ch === "`") {
        inTemplate = false;
        expectRegex = false;
        prevWasDot = false;
        i++;
        continue;
      }
      if (ch === "$" && src[i + 1] === "{") {
        stack.push("${");
        inTemplate = false;
        expectRegex = true;
        prevWasDot = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    const ch = src.charAt(i);
    const next = src[i + 1];

    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) {
        throw new TypeError("evalInPage rejected unterminated block comment");
      }
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      i++;
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === "\\") {
          if (src[i + 1] === "\r" && src[i + 2] === "\n") i += 3;
          else i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i++;
          break;
        }
        if (c === "\n" || c === "\r") {
          throw new TypeError("evalInPage rejected unterminated string literal");
        }
        i++;
      }
      if (!closed) {
        throw new TypeError("evalInPage rejected unterminated string literal");
      }
      expectRegex = false;
      prevWasDot = false;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === "/" && expectRegex) {
      i++;
      let inClass = false;
      let closed = false;
      while (i < src.length) {
        const c = src[i];
        if (c === "\\") {
          if (src[i + 1] === "\n" || src[i + 1] === "\r" || i + 1 >= src.length) {
            throw new TypeError("evalInPage rejected unterminated regex literal");
          }
          i += 2;
          continue;
        }
        if (c === "\n" || c === "\r") {
          throw new TypeError("evalInPage rejected unterminated regex literal");
        }
        if (c === "[") {
          inClass = true;
        } else if (c === "]") {
          inClass = false;
        } else if (c === "/" && !inClass) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new TypeError("evalInPage rejected unterminated regex literal");
      }
      while (i < src.length && isJsIdentPart(src.charAt(i))) i++;
      expectRegex = false;
      prevWasDot = false;
      continue;
    }
    if (ch === "(") {
      stack.push("(");
      expectRegex = true;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === "[") {
      stack.push("[");
      expectRegex = true;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === "{") {
      stack.push("{");
      expectRegex = true;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === ")") {
      if (stack.pop() !== "(") {
        throw new TypeError("evalInPage rejected unbalanced ')'");
      }
      expectRegex = false;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === "]") {
      if (stack.pop() !== "[") {
        throw new TypeError("evalInPage rejected unbalanced ']'");
      }
      expectRegex = false;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === "}") {
      const top = stack.pop();
      if (top === "${") {
        inTemplate = true;
        prevWasDot = false;
        i++;
        continue;
      }
      if (top !== "{") {
        throw new TypeError("evalInPage rejected unbalanced '}'");
      }
      expectRegex = false;
      prevWasDot = false;
      i++;
      continue;
    }
    if (ch === ";") {
      if (forbidTopSemi && stack.length === 0) {
        throw new TypeError("evalInPage rejected top-level ';' in snippetExpr");
      }
      expectRegex = true;
      prevWasDot = false;
      i++;
      continue;
    }
    if (isJsIdentStart(ch)) {
      const start = i;
      i++;
      while (i < src.length && isJsIdentPart(src.charAt(i))) i++;
      const word = src.slice(start, i);
      expectRegex = !prevWasDot && REGEX_PRECEDING_KEYWORDS.has(word);
      prevWasDot = false;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      i++;
      while (i < src.length && (isJsIdentPart(src.charAt(i)) || src[i] === ".")) i++;
      expectRegex = false;
      prevWasDot = false;
      continue;
    }
    if (ch === ".") {
      expectRegex = false;
      prevWasDot = next !== ".";
      i++;
      continue;
    }
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      i += 2;
      prevWasDot = false;
      continue;
    }
    expectRegex = ",:?=!&|^~+-*%<>/".includes(ch);
    prevWasDot = false;
    i++;
  }

  if (inTemplate) {
    throw new TypeError("evalInPage rejected unterminated template literal");
  }
  if (stack.length > 0) {
    throw new TypeError(`evalInPage rejected unbalanced delimiter '${stack[stack.length - 1]}'`);
  }
  return src;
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
  assertBalancedJsFragment(preambleJs);
  const fnSrc = serializePageFn(fn);
  const bodyOpen = findFunctionBodyOpen(fnSrc);
  if (bodyOpen === -1) {
    throw new TypeError("evalInPageWithPreamble requires a block-bodied arrow function");
  }
  const injected = `${fnSrc.slice(0, bodyOpen + 1)}\n${preambleJs}\n${fnSrc.slice(bodyOpen + 1)}`;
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
  assertBalancedJsFragment(snippetExpr, { forbidTopLevelSemicolon: true });
  const runSnippet: () => unknown = () => {
    return __snippetResult;
  };
  return evalInPageWithPreamble(`const __snippetResult = (${snippetExpr});`, runSnippet);
}

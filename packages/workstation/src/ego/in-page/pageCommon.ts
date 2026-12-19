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

function serializePageFn<T extends (...args: never[]) => unknown>(fn: T): string {
  if (typeof fn !== "function") {
    throw new TypeError(`evalInPage requires a function callback, received ${typeof fn}`);
  }
  return Function.prototype.toString.call(fn).replace(/\n[ \t]+\}$/, "\n}");
}

export function evalInPage<T extends (...args: never[]) => unknown>(fn: T, argExpr?: string): string {
  const fnSrc = serializePageFn(fn);
  return argExpr !== undefined ? `page.evaluate(${fnSrc}, ${argExpr})` : `page.evaluate(${fnSrc})`;
}

export function evalInPageWithPreamble<T extends (...args: never[]) => unknown>(
  preambleJs: string,
  fn: T,
  argExpr?: string,
): string {
  const fnSrc = serializePageFn(fn);
  const bodyOpen = findFunctionBodyOpen(fnSrc);
  if (bodyOpen === -1) {
    throw new TypeError("evalInPageWithPreamble requires a block-bodied arrow function");
  }
  const injected = `${fnSrc.slice(0, bodyOpen + 1)}\n${preambleJs}\n${fnSrc.slice(bodyOpen + 1)}`;
  return argExpr !== undefined ? `page.evaluate(${injected}, ${argExpr})` : `page.evaluate(${injected})`;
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
  const runSnippet: () => unknown = () => {
    return __snippetResult;
  };
  return evalInPageWithPreamble(`const __snippetResult = (${snippetExpr});`, runSnippet);
}

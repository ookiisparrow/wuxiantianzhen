import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOUDIAN_API_ENDPOINTS, DOUDIAN_BIZ_CODE_JS_SNIPPET, WorkstationFaultError } from "@wxtz/shared";
import { errMsg, isRecord } from "../fsUtils.ts";
import { DOUDIAN_CAPTCHA_ERR_RE, DOUDIAN_LOGIN_URL_RE, DOUDIAN_VERIFY_REDIRECT_URL_RE } from "../rules/doudianRiskRules.ts";
import {
  DEFAULT_DOUDIAN_ORIGIN,
  EGO_SIDECAR_SESSIONS_EXPR,
  SystemSleepInterruptError,
  resolveAllowedDoudianOrigin,
  type BrowserRecoveryResult,
  type EgoCliTransportOptions,
  type EgoScriptClockOptions,
  type TransportForensicsPayload,
} from "./egoTypes.ts";
import {
  DEFAULT_OUTBOUND_RATE_BUDGET,
  DoudianOutboundLimiter,
  FORENSICS_DRAIN_AND_SCREENSHOT_JS,
  assertLiveDoudianPullAllowed,
  assertLiveDoudianWriteAllowed,
  buildForensicsDrainParams,
  normalizePlatformShopId,
  type DoudianOutboundReadAction,
  type DoudianOutboundWriteAction,
  type ForensicsCaptchaDetectMode,
  type LiveDoudianWriteTarget,
  type OutboundRateBudgetConfig,
} from "./riskForensics.ts";
import { buildInPageRiskFetchSnippet, type InPageRiskFetchOptions } from "./riskGuard.ts";
import { evalLocationHref, evalPing, evalRatePeek, evalSafeFetchJson, serializePageFn, serializeSafeEvalArg } from "./in-page/pageCommon.ts";

const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");
const egoSessionExecutionQueues = new Map<string, Promise<unknown>>();
const UNDEF_TAG = "$__u";
const ESC_TAG = "$__e";

function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

function wrapStructuredValue(v: unknown): unknown {
  if (v === undefined) return { [UNDEF_TAG]: 1 };
  if (v === null || typeof v !== "object") return v;
  if (typeof (v as { toJSON?: unknown }).toJSON === "function") {
    return wrapStructuredValue((v as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (let i = 0; i < v.length; i++) out.push(wrapStructuredValue(v[i]));
    return out;
  }
  const mapped: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) setOwnProp(mapped, k, wrapStructuredValue(val));
  return Object.prototype.hasOwnProperty.call(mapped, UNDEF_TAG) || Object.prototype.hasOwnProperty.call(mapped, ESC_TAG)
    ? { [ESC_TAG]: mapped }
    : mapped;
}

function unwrapStructuredValue(v: unknown): unknown {
  if (!v || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(unwrapStructuredValue);
  const rec = v as Record<string, unknown>;
  const ks = Object.keys(rec);
  if (ks.length === 1 && rec.$__u === 1) return undefined;
  const esc = rec.$__e;
  const src = ks.length === 1 && Object.prototype.hasOwnProperty.call(rec, "$__e") && esc && typeof esc === "object" && !Array.isArray(esc)
    ? (esc as Record<string, unknown>)
    : rec;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(src)) {
    const u = unwrapStructuredValue(val);
    if (k === "__proto__") Object.defineProperty(out, k, { value: u, enumerable: true, writable: true, configurable: true });
    else out[k] = u;
  }
  return out;
}

export function encodeStructuredEgoParams(value: unknown): string {
  return Buffer.from(JSON.stringify(wrapStructuredValue(value)), "utf8").toString("base64");
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function decodeStructuredEgoParams<T = unknown>(b64: string, validate?: (value: unknown) => T): T {
  if (typeof b64 !== "string" || !STRICT_BASE64_RE.test(b64)) {
    throw new Error("STRUCTURED_EGO_PARAMS_INVALID: 非法的 base64 参数编码");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  } catch {
    throw new Error("STRUCTURED_EGO_PARAMS_INVALID: 参数 JSON 解析失败");
  }
  const unwrapped = unwrapStructuredValue(parsed);
  return validate ? validate(unwrapped) : (unwrapped as T);
}

const DECODE_STRUCTURED_PARAMS_JS = `(b64) => (${serializePageFn(unwrapStructuredValue)})(JSON.parse(Buffer.from(b64, "base64").toString("utf8")))`;

const STRUCTURED_PARAMS_RE = /^;\{\r?\nconst __P = \([\s\S]*?\)\("([A-Za-z0-9+/=]*)"\);\r?\n/;

export function decodeStructuredEgoParamsFromScript<T = Record<string, unknown>>(scriptSrc: string, validate?: (value: unknown) => T): T | null {
  const m = STRUCTURED_PARAMS_RE.exec(scriptSrc);
  return m?.[1] !== undefined ? decodeStructuredEgoParams<T>(m[1], validate) : null;
}

const PARSE_HOST_RE_JS = `const parseHostRe = (raw) => {
  const s = String(raw || "");
  const slash = s.lastIndexOf("/");
  return slash > 0 && s.startsWith("/") ? new RegExp(s.slice(1, slash), s.slice(slash + 1)) : new RegExp(s);
};`;

const OPEN_FRESH_SPACE_JS = `const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === SPACE_NAME);
task = !found ? await taskSpace(SPACE_NAME)
  : found.ownership === "user" ? await claimTaskSpace(found.id)
  : found.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(found.id)
  : await taskSpace(found.id);
const existingPages = await task.pages();
page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));`;

const OPEN_SPACE_FROM_PARAMS_JS = `const SPACE_NAME = __P._sys.spaceName;
let task = null, page = null;
if (!__P._sys.persistent) { ${OPEN_FRESH_SPACE_JS} } else {
  ${EGO_SIDECAR_SESSIONS_EXPR} = ${EGO_SIDECAR_SESSIONS_EXPR} || {};
  const cached = ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME];
  task = cached?.task || null; page = cached?.page || null;
  if (task && page) { try { await ${evalPing()}; } catch (e) { console.warn("[ego] cached page health check failed:", e?.message || e); task = null; page = null; } }
  if (!task || !page) { ${OPEN_FRESH_SPACE_JS} ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME] = { task, page }; }
}`;

const ENSURE_ORIGIN_HELPER_JS = `const ensureOrigin = async (gotoUrl, waitMs = 0) => {
  const loginRe = parseHostRe(__P._sys.loginUrlRe);
  const curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
  if (!curHref || !curHref.startsWith(__P._sys.originPrefix) || loginRe.test(curHref)) {
    await page.goto(gotoUrl, { timeout: 35000 });
    if (waitMs > 0) await sleep(waitMs);
  }
};`;

const RECOVER_ORIGIN_HELPER_JS = `const recoverDoudianOrigin = async (targetUrl, recoveryOpts = {}, probeFetch = null) => {
  const LOGIN_URL_RE = parseHostRe(__P._sys.loginUrlRe);
  const VERIFY_URL_RE = parseHostRe(__P._sys.verifyUrlRe);
  const forceNavOnLogin = Boolean(recoveryOpts.forceNavigateOnLogin);
  const requireSubstr = String(recoveryOpts.requireSubstring || "");
  const postGotoWaitMs = Math.max(0, Math.floor(recoveryOpts.postGotoWaitMs || 0));
  const originPrefix = __P._sys.originPrefix;
  const isAuthProbeBizOk = (r) => Boolean(r?.ok && r.body && typeof r.body === "object" && !Array.isArray(r.body) && !firstNonZeroDoudianBizCode(r.body));
  let curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
  let authBlocked = LOGIN_URL_RE.test(curHref), verifyBlocked = VERIFY_URL_RE.test(curHref), preCaptcha = false;
  let onDoudianOrigin = curHref.startsWith(originPrefix), navigatedToTarget = false;
  if (authBlocked || verifyBlocked || !onDoudianOrigin) {
    const _tabs = typeof task?.tabs === "function" ? await task.tabs().catch((e) => { console.warn("[ego] task.tabs failed:", e?.message || e); return []; }) : [];
    for (const _t of Array.isArray(_tabs) ? _tabs : []) {
      if (!_t?.page) continue;
      const _samePage = _t.page === page || (_t.label && page?.label && _t.label === page.label) || (_t.targetId && page?.targetId && _t.targetId === page.targetId);
      if (_samePage) continue;
      const _u = String(_t.url || (typeof _t.page.url === "function" ? await _t.page.url().catch((e) => { console.warn("[ego] tab page.url failed:", e?.message || e); return ""; }) : "") || "");
      if (_u.startsWith(originPrefix) && !LOGIN_URL_RE.test(_u) && !VERIFY_URL_RE.test(_u)) {
        const _adopted = _t.label ? _t.page : (typeof task?.adopt === "function" ? await task.adopt(_t.page).catch((e) => { console.warn("[ego] task.adopt failed:", e?.message || e); return null; }) : _t.page);
        if (_adopted) {
          page = _adopted;
          if (${EGO_SIDECAR_SESSIONS_EXPR}) ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME] = { task, page };
          curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read adopted location.href failed:", e?.message || e); return _u; });
          authBlocked = LOGIN_URL_RE.test(curHref); verifyBlocked = VERIFY_URL_RE.test(curHref); onDoudianOrigin = curHref.startsWith(originPrefix);
          break;
        }
      }
    }
  }
  const gotoTarget = async () => {
    await page.goto(targetUrl, { timeout: 35000 });
    if (postGotoWaitMs > 0) await sleep(postGotoWaitMs);
    navigatedToTarget = true;
    curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
    authBlocked = LOGIN_URL_RE.test(curHref); verifyBlocked = VERIFY_URL_RE.test(curHref); onDoudianOrigin = curHref.startsWith(originPrefix);
    if (verifyBlocked) preCaptcha = true;
  };
  if (!authBlocked && !verifyBlocked && (!onDoudianOrigin || (requireSubstr && !curHref.includes(requireSubstr)))) await gotoTarget();
  if ((authBlocked || verifyBlocked) && !navigatedToTarget) {
    let shouldGoto = authBlocked && !verifyBlocked ? forceNavOnLogin : false;
    if (onDoudianOrigin && typeof probeFetch === "function") {
      const probe = await probeFetch("${DOUDIAN_API_ENDPOINTS.orderTabCount}?tabcnt_version=v1&tab=stock_up", { credentials: "include" }, 8000, false, true);
      if (probe?.captchaDetected) { preCaptcha = true; shouldGoto = false; }
      else if (isAuthProbeBizOk(probe)) shouldGoto = true;
      else if (verifyBlocked) { if (probe?.authRedirected) authBlocked = true; else preCaptcha = true; }
    } else if (verifyBlocked) preCaptcha = true;
    if (shouldGoto) await gotoTarget();
  }
  return { curHref, authBlocked, verifyBlocked, preCaptcha, navigatedToTarget };
};`;

const FINISH_SPACE_JS = `const _fm = __P._sys.finishMode;
if (_fm === "evict_and_keep" || _fm === "evict_and_close") {
  if (${EGO_SIDECAR_SESSIONS_EXPR}) delete ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME];
  await task.finish({ keep: _fm === "evict_and_keep" ? [page.label] : [] });
} else if (_fm === "close_non_persistent") {
  if (!__P._sys.persistent) await task.finish({ keep: [] });
} else if (_fm !== "skip") {
  if (_keepPage) {
    if (${EGO_SIDECAR_SESSIONS_EXPR}) delete ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME];
    await task.finish({ keep: [page.label] });
  } else if (!__P._sys.persistent) {
    await task.finish({ keep: __P._sys.keepSpaceOpen ? [page.label] : [] });
  }
}`;

function resolveEgoBin(explicit?: string): string {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.WXTZ_EGO_BROWSER_BIN && fs.existsSync(process.env.WXTZ_EGO_BROWSER_BIN)) return process.env.WXTZ_EGO_BROWSER_BIN;
  return fs.existsSync(DEFAULT_EGO_BIN) ? DEFAULT_EGO_BIN : "ego-browser";
}

function sanitizeSessionId(raw: string): string {
  const clean = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  return /^[a-z0-9]/.test(clean) ? clean : "wxtz-" + (clean || "session");
}

export function runEgoNodeScript<T>(
  buildScript: (outFile: string) => string,
  opts: {
    egoBin: string; timeoutMs?: number; sessionId?: string; beforeInvoke?: () => Promise<void>;
    retryOnSleep?: boolean; clock?: EgoScriptClockOptions; params?: Record<string, unknown>; label?: string;
  },
): Promise<T> {
  const timeoutMs = Math.max(1000, Math.min(600_000, opts.timeoutMs ?? 90_000));
  const nowFn = opts.clock?.now ?? Date.now;
  const tickMs = Math.max(20, Math.min(2000, opts.clock?.tickMs ?? 2000));
  const sleepJumpThresholdMs = Math.max(tickMs * 3, opts.clock?.sleepJumpThresholdMs ?? 15_000);
  const postWakeGraceMs = Math.max(50, opts.clock?.postWakeGraceMs ?? 15_000);
  const wakeRetryDelayMs = Math.max(0, opts.clock?.wakeRetryDelayMs ?? 2000);
  const totalBudgetMs = timeoutMs + 5000;
  const labelTag = opts.label ? ` [${opts.label}]` : "";

  const invoke = (useSession: boolean): { promise: Promise<T>; waitForExit: Promise<void> } => {
    const outFile = path.join(os.tmpdir(), "wxtz-ego-res-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + ".json");
    const paramsPrefix = opts.params !== undefined
      ? `const __P = (${DECODE_STRUCTURED_PARAMS_JS})("${encodeStructuredEgoParams(opts.params)}");\n`
      : "";
    const script = `;{\n${paramsPrefix}${buildScript(outFile)}\n}\n`;
    const args = useSession && opts.sessionId ? ["nodejs", "--session", opts.sessionId, "--timeout-ms", String(timeoutMs)] : ["nodejs"];
    let resolveExit!: () => void;
    let exitResolved = false;
    const markExited = () => { if (!exitResolved) { exitResolved = true; resolveExit(); } };
    const waitForExit = new Promise<void>((res) => { resolveExit = res; });

    const promise = new Promise<T>((resolve, reject) => {
      const child = spawn(opts.egoBin, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env });
      let stdout = "", stderr = "", settled = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null, graceTimer: ReturnType<typeof setTimeout> | null = null;
      let lastTickAt = nowFn(), awakeElapsedMs = 0, sleepDetected = false, postWakeAwakeMs = 0;

      const clearTimers = () => {
        clearInterval(heartbeat);
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
      };
      const cleanup = () => {
        try { fs.rmSync(outFile, { force: true }); }
        catch (err) { console.warn("[egoScriptRunner] rmSync outFile failed:", errMsg(err)); }
      };
      const abortChild = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try { child.kill("SIGTERM"); }
        catch (killErr) { console.warn("[egoScriptRunner] SIGTERM failed:", errMsg(killErr)); }
        killTimer = setTimeout(() => {
          killTimer = null;
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); }
            catch (killErr) { console.warn("[egoScriptRunner] SIGKILL failed:", errMsg(killErr)); }
          }
        }, 1500);
        killTimer.unref?.();
        graceTimer = setTimeout(() => { graceTimer = null; markExited(); }, 2000);
        graceTimer.unref?.();
        cleanup();
        reject(err);
      };

      const heartbeat = setInterval(() => {
        if (settled) return;
        const now = nowFn();
        const dt = Math.max(0, now - lastTickAt);
        lastTickAt = now;
        if (dt > sleepJumpThresholdMs) {
          sleepDetected = true;
          awakeElapsedMs += tickMs;
        } else {
          awakeElapsedMs += dt;
          if (sleepDetected) postWakeAwakeMs += dt;
        }
        if (sleepDetected && postWakeAwakeMs >= postWakeGraceMs) {
          abortChild(new SystemSleepInterruptError(timeoutMs));
        } else if (awakeElapsedMs >= totalBudgetMs) {
          const tail = stderr.trim().slice(-400);
          abortChild(
            sleepDetected
              ? new SystemSleepInterruptError(timeoutMs)
              : new WorkstationFaultError("CDP_EVAL_TIMEOUT", `ego-browser 脚本执行超时 (${timeoutMs}ms${labelTag})${tail ? `：${tail}` : ""}`),
          );
        }
      }, tickMs);
      heartbeat.unref?.();

      child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
      child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
      child.on("error", (err) => {
        clearTimers(); cleanup(); markExited();
        if (!settled) { settled = true; reject(new Error(`无法启动 ego-browser (${opts.egoBin})：${err.message}`)); }
      });
      child.on("close", (code, signal) => {
        clearTimers(); markExited();
        if (settled) { cleanup(); return; }
        settled = true;
        try {
          if (fs.existsSync(outFile)) {
            const raw = fs.readFileSync(outFile, "utf8");
            cleanup();
            const parsed = JSON.parse(raw) as unknown;
            if (isRecord(parsed) && isRecord(parsed.__egoScriptError)) {
              const se = parsed.__egoScriptError;
              const errName = typeof se.name === "string" && se.name ? se.name : "Error";
              const errMessage = typeof se.message === "string" ? se.message : String(se.message ?? "unknown");
              const detailPrefix = opts.label ? `[${opts.label}] ` : "";
              const err = new Error(`ego-browser 退出码 1：${detailPrefix}${errName}: ${errMessage}`);
              if (errName !== "Error" && errName !== "TimeoutError") err.name = errName;
              if (typeof se.stack === "string" && se.stack.trim()) {
                err.stack = `${err.name}: ${err.message}\n--- remote ego-browser stack ---\n${se.stack}\n--- host stack ---\n${err.stack ?? ""}`;
              }
              reject(err);
              return;
            }
            resolve(parsed as T);
            return;
          }
        } catch (e) { cleanup(); reject(new Error(`ego-browser 返回 JSON 解析失败${labelTag}：${errMsg(e)}`)); return; }
        cleanup();
        if (sleepDetected || Math.max(0, nowFn() - lastTickAt) > sleepJumpThresholdMs) {
          reject(new SystemSleepInterruptError(timeoutMs));
          return;
        }
        const metaPrefix = [opts.label ? `[${opts.label}]` : "", signal ? `[信号 ${signal}]` : ""].filter(Boolean).join(" ");
        const tail = (stderr || stdout).trim().slice(0, 2000);
        reject(new Error(`ego-browser 退出码 ${code ?? -1}：${metaPrefix ? `${metaPrefix}${tail ? ` ${tail}` : ""}` : tail}`));
      });
      child.stdin?.on("error", () => {});
      child.stdin.end(script, "utf8");
    });
    return { promise, waitForExit };
  };

  const executeWithSessionFallback = async (
    useSession: boolean,
    setActiveExitWait: (w: Promise<void>) => void,
  ): Promise<T> => {
    const first = invoke(useSession);
    setActiveExitWait(first.waitForExit);
    try {
      return await first.promise;
    } catch (err) {
      if (useSession && /unknown option|--session|unexpected argument/i.test(errMsg(err))) {
        await first.waitForExit;
        const fb = invoke(false);
        setActiveExitWait(fb.waitForExit);
        return await fb.promise;
      }
      if (opts.retryOnSleep && err instanceof SystemSleepInterruptError) {
        await first.waitForExit;
        if (wakeRetryDelayMs > 0) await new Promise((r) => setTimeout(r, wakeRetryDelayMs));
        const retry = invoke(useSession);
        setActiveExitWait(retry.waitForExit);
        return await retry.promise;
      }
      throw err;
    }
  };

  if (!opts.sessionId) {
    return Promise.resolve()
      .then(() => opts.beforeInvoke?.())
      .then(() => executeWithSessionFallback(false, () => {}));
  }
  const queueKey = opts.sessionId;
  const prev = egoSessionExecutionQueues.get(queueKey) ?? Promise.resolve();
  let activeExitWait: Promise<void> = Promise.resolve();
  const runSerialized = prev.catch((err) => {
    console.warn("[egoScriptRunner] prior queued script rejected:", errMsg(err));
  }).then(async () => {
    await opts.beforeInvoke?.();
    return executeWithSessionFallback(true, (w) => { activeExitWait = w; });
  });
  const tail = runSerialized.then(() => activeExitWait, () => activeExitWait);
  egoSessionExecutionQueues.set(queueKey, tail);
  void tail.finally(() => { if (egoSessionExecutionQueues.get(queueKey) === tail) egoSessionExecutionQueues.delete(queueKey); });
  return runSerialized;
}

function resolveInPageRateBudget(explicit?: Partial<OutboundRateBudgetConfig>): InPageRiskFetchOptions {
  const posEnv = (raw?: string) => { const n = Number(raw); return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined; };
  return {
    maxPer10s: explicit?.maxPer10s ?? posEnv(process.env.WXTZ_OUTBOUND_MAX_PER_10S) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer10s,
    maxPer60s: explicit?.maxPer60s ?? posEnv(process.env.WXTZ_OUTBOUND_MAX_PER_60S) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxPer60s,
    maxHeavyGoodsPer60s: explicit?.maxHeavyGoodsPer60s ?? posEnv(process.env.WXTZ_OUTBOUND_MAX_HEAVY_60S) ?? DEFAULT_OUTBOUND_RATE_BUDGET.maxHeavyGoodsPer60s,
    ...(explicit?.heavyPathPrefixes ? { heavyPathPrefixes: explicit.heavyPathPrefixes } : {}),
  };
}

export type EgoPageFinishMode = "default" | "skip" | "close_non_persistent" | "evict_and_keep" | "evict_and_close";

export interface EgoPageRunConfig<T extends object> {
  timeoutMs: number;
  ratePath?: string;
  forensicsSource?: string;
  params?: Record<string, unknown>;
  captchaDetect?: ForensicsCaptchaDetectMode;
  retryOnSleep?: boolean;
  finishMode?: EgoPageFinishMode;
  includeRecoverOriginHelper?: boolean;
  riskFlags?: (raw: T) => { captchaDetected?: boolean; authRedirected?: boolean };
  buildBody: () => string;
}

export interface EgoScriptRuntime {
  readonly spaceName: string;
  readonly sessionId: string | undefined;
  readonly doudianOrigin: string;
  readonly opts: EgoCliTransportOptions;
  rewriteDoudianUrl(rawUrl: string): string;
  rewriteLocatorsUrls<L extends Record<string, unknown>>(loc: L): L;
  checkWriteAllowed(action: DoudianOutboundWriteAction, target?: LiveDoudianWriteTarget): void;
  getSeededInPageRateOpts(): InPageRiskFetchOptions;
  runTransportScript<T>(
    buildScript: (outFile: string) => string,
    scriptOpts?: {
      timeoutMs?: number; retryOnSleep?: boolean; params?: Record<string, unknown>; label?: string;
      beforeInvoke?: () => Promise<{ tokenTs?: number; heavy?: boolean } | void>;
    },
  ): Promise<T>;
  runEgoPage<T extends object>(cfg: EgoPageRunConfig<T>): Promise<T>;
  finishNonPersistentSpace(): Promise<void>;
  recoverBrowserNetwork(recOpts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult>;
  buildNodePacedFetchSnippet(): string;
  resetUnverifiedRestarts(): void;
}

export function createEgoScriptRuntime(opts: EgoCliTransportOptions): EgoScriptRuntime {
  const egoBin = resolveEgoBin(opts.egoBinPath);
  const spaceName = opts.spaceName ?? "wxtz-doudian-workstation";
  const persistent = opts.persistentSession !== false;
  const sessionId = persistent ? sanitizeSessionId(spaceName) : undefined;
  const doudianOrigin = resolveAllowedDoudianOrigin(opts.doudianOrigin ?? process.env.WXTZ_DOUDIAN_ORIGIN);
  const forensics = opts.forensics;
  const incidentsDir = opts.incidentsDir ?? forensics?.getIncidentsDir() ?? null;
  const inPageRateOpts = resolveInPageRateBudget(opts.rateBudget);
  const nodeLimiter = new DoudianOutboundLimiter(inPageRateOpts);
  let lastRunnerObservedShop: { shopId: string; ts: number } | undefined;
  const getRecentRunnerObservedShopId = (maxAgeMs = 120_000): string | undefined => {
    const cur = lastRunnerObservedShop;
    if (!cur) return undefined;
    return Math.abs((opts.clock?.now ?? Date.now)() - cur.ts) <= maxAgeMs ? cur.shopId : undefined;
  };

  const buildCloudEnvGuardContext = () => {
    const cloudEndpointUrl = (opts.getCloudEndpointUrl?.() ?? process.env.WXTZ_CLOUD_API_URL ?? "").trim();
    const sourceCloudEndpointUrl = (opts.getSourceCloudEndpointUrl?.() ?? "").trim();
    const envStage = opts.getCloudEnvStage?.();
    const sourceEnvStage = opts.getSourceEnvStage?.();
    const logicalShopId = opts.getLogicalShopId?.()?.trim() || undefined;
    const observedShopId = opts.getObservedShopId?.() ?? forensics?.getRecentObservedShopId() ?? getRecentRunnerObservedShopId();
    const shopProfiles = opts.getShopProfiles?.();
    const shopBindings = opts.getShopBindings?.();
    return {
      cloudEndpointUrl,
      ...(sourceCloudEndpointUrl ? { sourceCloudEndpointUrl } : {}),
      ...(envStage ? { envStage } : {}),
      ...(sourceEnvStage ? { sourceEnvStage } : {}),
      ...(logicalShopId ? { logicalShopId } : {}),
      ...(observedShopId ? { observedShopId } : {}),
      ...(shopProfiles ? { shopProfiles } : {}),
      ...(shopBindings ? { shopBindings } : {}),
      doudianOrigin,
    };
  };

  const checkWriteAllowed = (action: DoudianOutboundWriteAction, target?: LiveDoudianWriteTarget) => {
    assertLiveDoudianWriteAllowed({ ...buildCloudEnvGuardContext(), action, ...(target ? { target } : {}) });
  };

  const checkPullAllowedIfScoped = (forensicsSource?: string) => {
    if (!forensicsSource) return;
    let action: DoudianOutboundReadAction | null = null;
    if (forensicsSource.startsWith("triggerExportReport:")) action = "export_report";
    else if (forensicsSource === "capturePassiveJson:orderList" || forensicsSource === "capturePassiveJson:aftersaleList") action = "pull_orders";
    else if (forensicsSource === "capturePassiveJson:parcelCenter" || forensicsSource === "capturePassiveJson:shippingBill") action = "reconcile_parcels";
    if (!action) return;
    if (!opts.getCloudEndpointUrl && !opts.getCloudEnvStage && !process.env.WXTZ_CLOUD_API_URL?.trim()) return;
    assertLiveDoudianPullAllowed({ ...buildCloudEnvGuardContext(), action });
  };

  const ingestTransportForensics = <T extends object>(
    triggerSource: string,
    raw: T & { _forensics?: TransportForensicsPayload & { observedShopId?: string } },
    riskFlags?: { captchaDetected?: boolean; authRedirected?: boolean },
  ): T => {
    const meta = raw?._forensics;
    const observedPid = normalizePlatformShopId(meta?.observedShopId);
    if (observedPid) {
      lastRunnerObservedShop = { shopId: observedPid, ts: (opts.clock?.now ?? Date.now)() };
      forensics?.recordObservedShopId(observedPid);
    }
    if (meta && forensics) {
      if (Array.isArray(meta.flightLog) && meta.flightLog.length > 0) forensics.ingestFlightBatch(meta.flightLog);
      const isCap = Boolean(riskFlags?.captchaDetected), isAuth = Boolean(riskFlags?.authRedirected);
      if (isCap || isAuth) {
        forensics.recordLastRiskContext({
          kind: isAuth && !isCap ? "auth_expired" : "captcha", triggerSource,
          ...(meta.triggerPath ? { triggerPath: meta.triggerPath } : {}), ...(meta.pageUrl ? { pageUrl: meta.pageUrl } : {}),
          ...(meta.verifyType ? { verifyType: meta.verifyType } : {}), ...(meta.screenshotPath ? { screenshotPath: meta.screenshotPath } : {}),
        });
      }
    }
    if (raw && typeof raw === "object" && "_forensics" in raw) { const copy = { ...raw }; delete copy._forensics; return copy; }
    return raw;
  };

  let activeCallSeedState: { timestamps: number[]; heavyTimestamps: number[] } = { timestamps: [], heavyTimestamps: [] };
  const getSeededInPageRateOpts = (): InPageRiskFetchOptions => ({
    ...inPageRateOpts, initialTimestamps: activeCallSeedState.timestamps, initialHeavyTimestamps: activeCallSeedState.heavyTimestamps,
  });

  const rewriteDoudianUrl = (rawUrl: string): string => {
    if (doudianOrigin === DEFAULT_DOUDIAN_ORIGIN) return rawUrl;
    if (rawUrl === DEFAULT_DOUDIAN_ORIGIN) return doudianOrigin;
    return rawUrl.startsWith(`${DEFAULT_DOUDIAN_ORIGIN}/`)
      ? `${doudianOrigin}${rawUrl.slice(DEFAULT_DOUDIAN_ORIGIN.length)}`
      : rawUrl;
  };
  const rewriteLocatorsUrls = <L extends Record<string, unknown>>(loc: L): L => {
    if (doudianOrigin === DEFAULT_DOUDIAN_ORIGIN) return loc;
    const out: Record<string, unknown> = { ...loc };
    for (const [k, v] of Object.entries(out)) {
      if (typeof v === "string" && /url$/i.test(k)) out[k] = rewriteDoudianUrl(v);
    }
    return out as L;
  };

  const runTransportScript = <T>(
    buildScript: (outFile: string) => string,
    scriptOpts: {
      timeoutMs?: number; retryOnSleep?: boolean; params?: Record<string, unknown>; label?: string;
      beforeInvoke?: () => Promise<{ tokenTs?: number; heavy?: boolean } | void>;
    } = {},
  ): Promise<T> => {
    let callToken: { tokenTs?: number; heavy?: boolean } | undefined;
    return runEgoNodeScript<T>(
      (outFile) => { const raw = buildScript(outFile); return doudianOrigin === DEFAULT_DOUDIAN_ORIGIN ? raw : raw.replaceAll(DEFAULT_DOUDIAN_ORIGIN, doudianOrigin); },
      {
        egoBin, timeoutMs: scriptOpts.timeoutMs, sessionId, retryOnSleep: scriptOpts.retryOnSleep, clock: opts.clock,
        ...(scriptOpts.params !== undefined ? { params: scriptOpts.params } : {}),
        ...(scriptOpts.label ? { label: scriptOpts.label } : {}),
        beforeInvoke: async () => {
          const acq = await scriptOpts.beforeInvoke?.();
          callToken = acq && typeof acq === "object" ? acq : undefined;
          const post = nodeLimiter.exportState();
          if (callToken?.tokenTs !== undefined) {
            const rmLast = (a: number[], v: number) => { const i = a.lastIndexOf(v); if (i >= 0) a.splice(i, 1); };
            rmLast(post.timestamps, callToken.tokenTs);
            if (callToken.heavy) rmLast(post.heavyTimestamps, callToken.tokenTs);
          }
          activeCallSeedState = post;
        },
      },
    ).then((res) => {
      const meta = res && typeof res === "object" && "_forensics" in res ? (res as { _forensics?: TransportForensicsPayload })._forensics : undefined;
      if (meta?.rateDelta) nodeLimiter.reconcileInPageDelta(callToken, meta.rateDelta);
      return res;
    });
  };

  let lastAppRestartAt = 0;
  let consecutiveUnverifiedRestarts = 0;

  async function runEgoPage<T extends object>(cfg: EgoPageRunConfig<T>): Promise<T> {
    checkPullAllowedIfScoped(cfg.forensicsSource);
    const sysParams = {
      spaceName,
      persistent,
      doudianOrigin,
      originPrefix: `${doudianOrigin}/`,
      loginUrlRe: DOUDIAN_LOGIN_URL_RE.toString(),
      verifyUrlRe: DOUDIAN_VERIFY_REDIRECT_URL_RE.toString(),
      finishMode: cfg.finishMode ?? "default",
      keepSpaceOpen: Boolean(opts.keepSpaceOpen),
      ...(cfg.captchaDetect ? { forensics: buildForensicsDrainParams(incidentsDir, cfg.captchaDetect, DOUDIAN_CAPTCHA_ERR_RE.toString()) } : {}),
    };
    const raw = await runTransportScript<T & { _forensics?: TransportForensicsPayload & { observedShopId?: string } }>(
      (outFile) => {
        const outLit = serializeSafeEvalArg(outFile);
        return `
const fs = await import("node:fs");
try {
${PARSE_HOST_RE_JS}
${OPEN_SPACE_FROM_PARAMS_JS}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
${DOUDIAN_BIZ_CODE_JS_SNIPPET}
${ENSURE_ORIGIN_HELPER_JS}
${cfg.includeRecoverOriginHelper ? RECOVER_ORIGIN_HELPER_JS : ""}
let _keepPage = false;
const _out = await (async () => {\n${cfg.buildBody()}\n})();
${cfg.captchaDetect ? FORENSICS_DRAIN_AND_SCREENSHOT_JS : ""}
${FINISH_SPACE_JS}
fs.writeFileSync(${outLit}, JSON.stringify(${cfg.captchaDetect ? "{ ..._out, _forensics: _forensicsSnap }" : "_out"}), "utf8");
} catch (_egoErr) {
  const _se = _egoErr instanceof Error ? { name: _egoErr.name, message: _egoErr.message, stack: _egoErr.stack || "" } : { name: "Error", message: String(_egoErr), stack: "" };
  fs.writeFileSync(${outLit}, JSON.stringify({ __egoScriptError: _se }), "utf8");
}`;
      },
      {
        timeoutMs: cfg.timeoutMs, retryOnSleep: cfg.retryOnSleep,
        params: { ...(cfg.params ?? {}), _sys: sysParams },
        ...(cfg.forensicsSource ? { label: cfg.forensicsSource } : {}),
        ...(cfg.ratePath ? { beforeInvoke: () => nodeLimiter.acquire(cfg.ratePath!) } : {}),
      },
    );
    if (consecutiveUnverifiedRestarts > 0) consecutiveUnverifiedRestarts = 0;
    return cfg.forensicsSource ? ingestTransportForensics(cfg.forensicsSource, raw, cfg.riskFlags?.(raw)) : raw;
  }

  const finishNonPersistentSpace = async () => {
    if (persistent) return;
    try {
      await runTransportScript<{ ok: boolean }>(
        (outFile) => `const fs = await import("node:fs");\n${OPEN_SPACE_FROM_PARAMS_JS}\nlet _keepPage = false;\n${FINISH_SPACE_JS}\nfs.writeFileSync(${serializeSafeEvalArg(outFile)}, JSON.stringify({ ok: true }), "utf8");`,
        {
          timeoutMs: 10_000, label: "finishNonPersistentSpace",
          params: { _sys: { spaceName, persistent: false, finishMode: "default", keepSpaceOpen: Boolean(opts.keepSpaceOpen) } },
        },
      );
    } catch (err) {
      console.warn("[egoScriptRunner] finishNonPersistentSpace failed:", errMsg(err));
    }
  };

  async function recoverBrowserNetwork(recOpts?: { allowAppRestart?: boolean }): Promise<BrowserRecoveryResult> {
    if (process.env.WXTZ_DISABLE_BROWSER_PKILL === "1") {
      console.warn("[wxtz-workstation] WXTZ_DISABLE_BROWSER_PKILL=1，已跳过 ego lite 进程重启/pkill 恢复");
      return { recovered: false, stage: "skipped", detail: "已配置 WXTZ_DISABLE_BROWSER_PKILL=1，跳过 ego lite 进程重启与 pkill（仿真隔离保护）" };
    }
    if (process.platform !== "darwin") return { recovered: false, stage: "skipped", detail: "当前平台暂不支持自动热重启浏览器网络进程" };
    const queueKey = sessionId || "default";
    const prev = egoSessionExecutionQueues.get(queueKey) ?? Promise.resolve();
    const runRecovery = prev.catch((err) => {
      console.warn("[egoScriptRunner] prior queued op rejected before recovery:", errMsg(err));
    }).then(async (): Promise<BrowserRecoveryResult> => {
      try {
        const hostRes = await fetch(`${doudianOrigin}/`, { method: "HEAD", signal: AbortSignal.timeout(4000) });
        if (!hostRes.ok && hostRes.status >= 500) return { recovered: false, stage: "skipped", detail: `抖店服务端返回 HTTP ${hostRes.status}，非本地浏览器假死` };
      } catch (err) {
        console.warn("[egoScriptRunner] doudian reachability probe failed:", errMsg(err));
        return { recovered: false, stage: "skipped", detail: "宿主机当前无法连接抖店，请先检查本机网络" };
      }
      if (!recOpts?.allowAppRestart) {
        try {
          execFileSync("pkill", ["-f", "ego Helper.*network\\.mojom\\.NetworkService"], { stdio: "ignore" });
        } catch (err) {
          console.warn("[egoScriptRunner] pkill network service failed:", errMsg(err));
          return { recovered: false, stage: "skipped", detail: "未找到正在运行的 ego lite 网络服务进程，跳过热重启" };
        }
        await new Promise((r) => setTimeout(r, 900));
        return { recovered: true, stage: "network_service", detail: "已自动热重启 ego lite 网络服务进程（保留所有标签页与抖店登录态）" };
      }
      const now = Date.now();
      if (now - lastAppRestartAt < 120_000) return { recovered: false, stage: "skipped", detail: "120 秒内已重启过 ego lite，跳过重复重启" };
      if (consecutiveUnverifiedRestarts >= 2) return { recovered: false, stage: "skipped", detail: "连续 2 次重启 ego lite 均未能恢复通信，暂停自动重启等待人工介入" };
      const isAppRunning = (): boolean => {
        try {
          execFileSync("pgrep", ["-x", "ego lite"], { stdio: "ignore" });
          return true;
        } catch (err) {
          const status = isRecord(err) && "status" in err ? err.status : undefined;
          if (status !== 1) console.warn("[egoScriptRunner] pgrep ego lite failed:", errMsg(err));
          return false;
        }
      };
      const waitAppState = async (wantRunning: boolean, tries: number, delayMs: number): Promise<boolean> => {
        if (isAppRunning() === wantRunning) return true;
        for (let i = 0; i < tries; i++) {
          await new Promise((r) => setTimeout(r, delayMs));
          if (isAppRunning() === wantRunning) return true;
        }
        return false;
      };
      if (isAppRunning()) {
        const stopSteps: Array<{ cmd: string; args: string[]; label: string; tries: number; delayMs: number; timeout?: number }> = [
          { cmd: "osascript", args: ["-e", 'tell application "ego lite" to quit'], label: "osascript quit", tries: 12, delayMs: 400, timeout: 5000 },
          { cmd: "pkill", args: ["-x", "ego lite"], label: "pkill", tries: 6, delayMs: 400 },
          { cmd: "pkill", args: ["-9", "-x", "ego lite"], label: "pkill -9", tries: 5, delayMs: 300 },
        ];
        let exited = false;
        for (const s of stopSteps) {
          try { execFileSync(s.cmd, s.args, { stdio: "ignore", ...(s.timeout ? { timeout: s.timeout } : {}) }); }
          catch (err) { console.warn(`[egoScriptRunner] ${s.label} ego lite failed:`, errMsg(err)); }
          exited = await waitAppState(false, s.tries, s.delayMs);
          if (exited) break;
        }
        if (!exited) {
          return { recovered: false, stage: "app_restart", detail: "ego lite 进程未能退出，中止重复拉起以防会话冲突" };
        }
      }
      try { execFileSync("open", ["-g", "-a", "/Applications/ego lite.app"], { stdio: "ignore", timeout: 5000 }); }
      catch (err) { return { recovered: false, stage: "app_restart", detail: `后台拉起 ego lite 失败：${errMsg(err)}` }; }
      lastAppRestartAt = Date.now();
      const started = await waitAppState(true, 10, 400);
      consecutiveUnverifiedRestarts++;
      if (!started) {
        return { recovered: false, stage: "app_restart", detail: "已执行拉起 ego lite 但未检测到进程存活" };
      }
      await new Promise((r) => setTimeout(r, 1500));
      return { recovered: true, stage: "app_restart", detail: "已后台重启 ego lite 浏览器恢复网络进程（保留抖店登录态）" };
    });
    const tail = runRecovery.then(
      () => undefined,
      (err) => { console.warn("[egoScriptRunner] recovery queue tail rejected:", errMsg(err)); },
    );
    egoSessionExecutionQueues.set(queueKey, tail);
    void tail.finally(() => { if (egoSessionExecutionQueues.get(queueKey) === tail) egoSessionExecutionQueues.delete(queueKey); });
    return runRecovery;
  }

  const buildNodePacedFetchSnippet = () => {
    const inPageRisk = buildInPageRiskFetchSnippet(getSeededInPageRateOpts());
    return `
let _pacedFetchChain = Promise.resolve();
const waitNodeRateSlot = async (url) => {
  for (let g = 0; g < 240; g++) {
    const peek = await ${evalRatePeek(inPageRisk, "url")};
    if (peek?.abortedByCaptcha) return { abortedByCaptcha: true };
    if (!peek || !(peek.waitMs > 0)) return { abortedByCaptcha: false };
    await sleep(Math.min(peek.waitMs, 350));
  }
  return { abortedByCaptcha: false };
};
const _runSinglePageFetch = async (url, init, timeoutMs = 10000, _csrfRetried = false, allowLoginPage = false) => {
  if (!allowLoginPage) {
    const slot = await waitNodeRateSlot(url);
    if (slot?.abortedByCaptcha) {
      return { ok: false, status: 0, reason: "captcha_dom_active_before_fetch", preflightAborted: true, captchaDetected: true, authRedirected: false, body: null };
    }
  }
  const safeFetchArg = { u: url, i: init || undefined, t: Math.min(timeoutMs || 10000, 11000), a: Boolean(allowLoginPage) };
  return await ${evalSafeFetchJson(inPageRisk, "safeFetchArg")};
};
const safeFetchJson = (url, init, timeoutMs = 10000, _csrfRetried = false, allowLoginPage = false) => {
  const next = _pacedFetchChain.then(() => _runSinglePageFetch(url, init, timeoutMs, _csrfRetried, allowLoginPage));
  _pacedFetchChain = next.then(() => undefined, (e) => { console.warn("[ego] paced fetch rejected:", e?.message || e); });
  return next;
};`;
  };

  return {
    spaceName,
    sessionId,
    doudianOrigin,
    opts,
    rewriteDoudianUrl,
    rewriteLocatorsUrls,
    checkWriteAllowed,
    getSeededInPageRateOpts,
    runTransportScript,
    runEgoPage,
    finishNonPersistentSpace,
    recoverBrowserNetwork,
    buildNodePacedFetchSnippet,
    resetUnverifiedRestarts: () => { consecutiveUnverifiedRestarts = 0; },
  };
}

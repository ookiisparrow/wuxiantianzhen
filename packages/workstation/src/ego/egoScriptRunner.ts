import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DOUDIAN_API_ENDPOINTS, DOUDIAN_BIZ_CODE_JS_SNIPPET, DOUDIAN_ORIGIN, WorkstationFaultError } from "@wxtz/shared";
import { errMsg, isRecord } from "../fsUtils.ts";
import { DOUDIAN_LOGIN_URL_RE, DOUDIAN_VERIFY_REDIRECT_URL_RE } from "../rules/doudianRiskRules.ts";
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
  assertLiveDoudianPullAllowed,
  assertLiveDoudianWriteAllowed,
  buildForensicsDrainAndScreenshotSnippet,
  type DoudianOutboundReadAction,
  type DoudianOutboundWriteAction,
  type LiveDoudianWriteTarget,
  type OutboundRateBudgetConfig,
} from "./riskForensics.ts";
import { buildInPageRiskFetchSnippet, type InPageRiskFetchOptions } from "./riskGuard.ts";
import { evalLocationHref, evalPing, evalRatePeek, evalSafeFetchJson } from "./in-page/pageCommon.ts";

const DEFAULT_EGO_BIN = path.join(os.homedir(), ".local", "bin", "ego-browser");
const egoSessionExecutionQueues = new Map<string, Promise<unknown>>();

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
    retryOnSleep?: boolean; clock?: EgoScriptClockOptions;
  },
): Promise<T> {
  const timeoutMs = Math.max(1000, Math.min(600_000, opts.timeoutMs ?? 90_000));
  const nowFn = opts.clock?.now ?? Date.now;
  const tickMs = Math.max(20, Math.min(2000, opts.clock?.tickMs ?? 2000));
  const sleepJumpThresholdMs = Math.max(tickMs * 3, opts.clock?.sleepJumpThresholdMs ?? 15_000);
  const postWakeGraceMs = Math.max(50, opts.clock?.postWakeGraceMs ?? 15_000);
  const wakeRetryDelayMs = Math.max(0, opts.clock?.wakeRetryDelayMs ?? 2000);
  const totalBudgetMs = timeoutMs + 5000;

  const invoke = (useSession: boolean): { promise: Promise<T>; waitForExit: Promise<void> } => {
    const outFile = path.join(os.tmpdir(), "wxtz-ego-res-" + Date.now() + "-" + crypto.randomBytes(4).toString("hex") + ".json");
    const script = `;{\n${buildScript(outFile)}\n}\n`;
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
          abortChild(
            sleepDetected
              ? new SystemSleepInterruptError(timeoutMs)
              : new WorkstationFaultError("CDP_EVAL_TIMEOUT", `ego-browser 脚本执行超时 (${timeoutMs}ms)`),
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
      child.on("close", (code) => {
        clearTimers(); markExited();
        if (settled) { cleanup(); return; }
        settled = true;
        try {
          if (fs.existsSync(outFile)) {
            const raw = fs.readFileSync(outFile, "utf8");
            cleanup();
            resolve(JSON.parse(raw) as T);
            return;
          }
        } catch (e) { cleanup(); reject(new Error(`ego-browser 返回 JSON 解析失败：${errMsg(e)}`)); return; }
        cleanup();
        if (sleepDetected || Math.max(0, nowFn() - lastTickAt) > sleepJumpThresholdMs) {
          reject(new SystemSleepInterruptError(timeoutMs));
          return;
        }
        reject(new Error(`ego-browser 退出码 ${code ?? -1}：${(stderr || stdout).trim().slice(0, 400)}`));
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

export function buildOpenSpaceSnippet(spaceName: string, persistentSession = true): string {
  const openFresh = `
const existingSpaces = await listTaskSpaces();
const found = existingSpaces.find((s) => s.name === SPACE_NAME);
task = !found ? await taskSpace(SPACE_NAME)
  : found.ownership === "user" ? await claimTaskSpace(found.id)
  : found.ownership === "agentDelegatedToUser" ? await takeOverTaskSpace(found.id)
  : await taskSpace(found.id);
const existingPages = await task.pages();
page = existingPages[0] ?? (await task.adopt((await task.tabs())[0].page));`;
  if (!persistentSession) return `const SPACE_NAME = ${JSON.stringify(spaceName)}; let task = null, page = null;\n${openFresh}`;
  return `const SPACE_NAME = ${JSON.stringify(spaceName)};
${EGO_SIDECAR_SESSIONS_EXPR} = ${EGO_SIDECAR_SESSIONS_EXPR} || {};
let cached = ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME], task = cached?.task || null, page = cached?.page || null;
if (task && page) { try { await ${evalPing()}; } catch (e) { console.warn("[ego] cached page health check failed:", e?.message || e); task = null; page = null; } }
if (!task || !page) { ${openFresh} ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME] = { task, page }; }`;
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

export interface EgoPageRunConfig<T extends object> {
  timeoutMs: number;
  ratePath?: string;
  forensicsSource?: string;
  captchaExpr?: string;
  retryOnSleep?: boolean;
  skipFinish?: boolean;
  customFinishSnippet?: string;
  riskFlags?: (raw: T) => { captchaDetected?: boolean; authRedirected?: boolean };
  buildBody: () => string;
}

export interface EgoScriptRuntime {
  readonly spaceName: string;
  readonly sessionId: string | undefined;
  readonly opts: EgoCliTransportOptions;
  checkWriteAllowed(action: DoudianOutboundWriteAction, target?: LiveDoudianWriteTarget): void;
  getSeededInPageRateOpts(): InPageRiskFetchOptions;
  runTransportScript<T>(
    buildScript: (outFile: string) => string,
    scriptOpts?: { timeoutMs?: number; retryOnSleep?: boolean; beforeInvoke?: () => Promise<{ tokenTs?: number; heavy?: boolean } | void> },
  ): Promise<T>;
  ensureOriginSnippet(gotoUrl: string, waitMs?: number): string;
  buildRecoverDoudianOriginSnippet(
    gotoUrl: string,
    recoveryOpts?: { forceNavigateOnLogin?: boolean; requireSubstring?: string; postGotoWaitMs?: number },
  ): string;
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

  const checkWriteAllowed = (action: DoudianOutboundWriteAction, target?: LiveDoudianWriteTarget) => {
    const cloudUrl = (opts.getCloudEndpointUrl?.() ?? process.env.WXTZ_CLOUD_API_URL ?? "").trim();
    const sourceUrl = (opts.getSourceCloudEndpointUrl?.() ?? "").trim();
    const envStage = opts.getCloudEnvStage?.();
    const sourceEnvStage = opts.getSourceEnvStage?.();
    assertLiveDoudianWriteAllowed({
      cloudEndpointUrl: cloudUrl,
      ...(sourceUrl ? { sourceCloudEndpointUrl: sourceUrl } : {}),
      ...(envStage ? { envStage } : {}),
      ...(sourceEnvStage ? { sourceEnvStage } : {}),
      doudianOrigin,
      action,
      ...(target ? { target } : {}),
    });
  };

  const checkPullAllowedIfScoped = (forensicsSource?: string) => {
    if (!forensicsSource) return;
    let action: DoudianOutboundReadAction | null = null;
    if (forensicsSource.startsWith("triggerExportReport:")) action = "export_report";
    else if (forensicsSource === "capturePassiveJson:orderList" || forensicsSource === "capturePassiveJson:aftersaleList") action = "pull_orders";
    else if (forensicsSource === "capturePassiveJson:parcelCenter" || forensicsSource === "capturePassiveJson:shippingBill") action = "reconcile_parcels";
    if (!action) return;
    const hasCloudContext = Boolean(opts.getCloudEndpointUrl || opts.getCloudEnvStage || process.env.WXTZ_CLOUD_API_URL?.trim());
    if (!hasCloudContext) return;
    const cloudUrl = (opts.getCloudEndpointUrl?.() ?? process.env.WXTZ_CLOUD_API_URL ?? "").trim();
    const sourceUrl = (opts.getSourceCloudEndpointUrl?.() ?? "").trim();
    const envStage = opts.getCloudEnvStage?.();
    const sourceEnvStage = opts.getSourceEnvStage?.();
    assertLiveDoudianPullAllowed({
      cloudEndpointUrl: cloudUrl,
      ...(sourceUrl ? { sourceCloudEndpointUrl: sourceUrl } : {}),
      ...(envStage ? { envStage } : {}),
      ...(sourceEnvStage ? { sourceEnvStage } : {}),
      doudianOrigin,
      action,
    });
  };

  const ingestTransportForensics = <T extends object>(
    triggerSource: string,
    raw: T & { _forensics?: TransportForensicsPayload & { observedShopId?: string } },
    riskFlags?: { captchaDetected?: boolean; authRedirected?: boolean },
  ): T => {
    const meta = raw?._forensics;
    if (meta && forensics) {
      if (typeof meta.observedShopId === "string" && meta.observedShopId.trim()) {
        forensics.recordObservedShopId(meta.observedShopId);
      }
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

  const runTransportScript = <T>(
    buildScript: (outFile: string) => string,
    scriptOpts: { timeoutMs?: number; retryOnSleep?: boolean; beforeInvoke?: () => Promise<{ tokenTs?: number; heavy?: boolean } | void> } = {},
  ): Promise<T> => {
    let callToken: { tokenTs?: number; heavy?: boolean } | undefined;
    return runEgoNodeScript<T>(
      (outFile) => { const raw = buildScript(outFile); return doudianOrigin === DEFAULT_DOUDIAN_ORIGIN ? raw : raw.replaceAll(DEFAULT_DOUDIAN_ORIGIN, doudianOrigin); },
      {
        egoBin, timeoutMs: scriptOpts.timeoutMs, sessionId, retryOnSleep: scriptOpts.retryOnSleep, clock: opts.clock,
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

  const finishSnippet = persistent ? `/* persistent */` : opts.keepSpaceOpen ? `await task.finish({ keep: [page.label] });` : `await task.finish({ keep: [] });`;
  const ensureOriginSnippet = (gotoUrl: string, waitMs = 0) => `
let curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
if (!curHref || !curHref.startsWith(${JSON.stringify(`${DOUDIAN_ORIGIN}/`)}) || ${DOUDIAN_LOGIN_URL_RE.toString()}.test(curHref)) {
  await page.goto(${JSON.stringify(gotoUrl)}, { timeout: 35000 });
  ${waitMs > 0 ? `await sleep(${waitMs});` : ""}
}`;

  const buildRecoverDoudianOriginSnippet = (
    gotoUrl: string,
    recoveryOpts: { forceNavigateOnLogin?: boolean; requireSubstring?: string; postGotoWaitMs?: number } = {},
  ) => `
const LOGIN_URL_RE = ${DOUDIAN_LOGIN_URL_RE.toString()};
const VERIFY_URL_RE = ${DOUDIAN_VERIFY_REDIRECT_URL_RE.toString()};
const _RECOVERY_TARGET_URL = ${JSON.stringify(gotoUrl)};
const _FORCE_NAV_ON_LOGIN = ${Boolean(recoveryOpts.forceNavigateOnLogin)};
const _REQUIRE_SUBSTR = ${JSON.stringify(recoveryOpts.requireSubstring ?? "")};
const _POST_GOTO_WAIT_MS = ${Math.max(0, Math.floor(recoveryOpts.postGotoWaitMs ?? 0))};
const _isAuthProbeBizOk = (r) => Boolean(r?.ok && r.body && typeof r.body === "object" && !Array.isArray(r.body) && !firstNonZeroDoudianBizCode(r.body));
let curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
let authBlocked = LOGIN_URL_RE.test(curHref);
let verifyBlocked = VERIFY_URL_RE.test(curHref);
let preCaptcha = false;
const _DOUDIAN_ORIGIN_PREFIX = ${JSON.stringify(`${DOUDIAN_ORIGIN}/`)};
let onDoudianOrigin = curHref.startsWith(_DOUDIAN_ORIGIN_PREFIX);
let navigatedToTarget = false;
if (authBlocked || verifyBlocked || !onDoudianOrigin) {
  const _tabs = typeof task?.tabs === "function" ? await task.tabs().catch((e) => { console.warn("[ego] task.tabs failed:", e?.message || e); return []; }) : [];
  for (const _t of Array.isArray(_tabs) ? _tabs : []) {
    if (!_t?.page) continue;
    const _samePage = _t.page === page || (_t.label && page?.label && _t.label === page.label) || (_t.targetId && page?.targetId && _t.targetId === page.targetId);
    if (_samePage) continue;
    const _u = String(_t.url || (typeof _t.page.url === "function" ? await _t.page.url().catch((e) => { console.warn("[ego] tab page.url failed:", e?.message || e); return ""; }) : "") || "");
    if (_u.startsWith(_DOUDIAN_ORIGIN_PREFIX) && !LOGIN_URL_RE.test(_u) && !VERIFY_URL_RE.test(_u)) {
      const _adopted = _t.label ? _t.page : (typeof task?.adopt === "function" ? await task.adopt(_t.page).catch((e) => { console.warn("[ego] task.adopt failed:", e?.message || e); return null; }) : _t.page);
      if (_adopted) {
        page = _adopted;
        if (${EGO_SIDECAR_SESSIONS_EXPR}) ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME] = { task, page };
        curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read adopted location.href failed:", e?.message || e); return _u; });
        authBlocked = LOGIN_URL_RE.test(curHref);
        verifyBlocked = VERIFY_URL_RE.test(curHref);
        onDoudianOrigin = curHref.startsWith(_DOUDIAN_ORIGIN_PREFIX);
        break;
      }
    }
  }
}
if (!authBlocked && !verifyBlocked && (!onDoudianOrigin || (_REQUIRE_SUBSTR && !curHref.includes(_REQUIRE_SUBSTR)))) {
  await page.goto(_RECOVERY_TARGET_URL, { timeout: 35000 });
  if (_POST_GOTO_WAIT_MS > 0) await sleep(_POST_GOTO_WAIT_MS);
  navigatedToTarget = true;
  curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
  authBlocked = LOGIN_URL_RE.test(curHref);
  verifyBlocked = VERIFY_URL_RE.test(curHref);
  onDoudianOrigin = curHref.startsWith(_DOUDIAN_ORIGIN_PREFIX);
  if (verifyBlocked) preCaptcha = true;
}
if ((authBlocked || verifyBlocked) && !navigatedToTarget) {
  let _shouldGoto = authBlocked && !verifyBlocked ? _FORCE_NAV_ON_LOGIN : false;
  if (onDoudianOrigin) {
    const _cookieProbe = await safeFetchJson("${DOUDIAN_API_ENDPOINTS.orderTabCount}?tabcnt_version=v1&tab=stock_up", { credentials: "include" }, 8000, false, true);
    if (_cookieProbe?.captchaDetected) {
      preCaptcha = true;
      _shouldGoto = false;
    } else if (_isAuthProbeBizOk(_cookieProbe)) {
      _shouldGoto = true;
    } else if (verifyBlocked) {
      if (_cookieProbe?.authRedirected) authBlocked = true;
      else preCaptcha = true;
    }
  } else if (verifyBlocked) {
    preCaptcha = true;
  }
  if (_shouldGoto) {
    await page.goto(_RECOVERY_TARGET_URL, { timeout: 35000 });
    if (_POST_GOTO_WAIT_MS > 0) await sleep(_POST_GOTO_WAIT_MS);
    navigatedToTarget = true;
    curHref = await ${evalLocationHref()}.catch((e) => { console.warn("[ego] read location.href failed:", e?.message || e); return ""; });
    authBlocked = LOGIN_URL_RE.test(curHref);
    verifyBlocked = VERIFY_URL_RE.test(curHref);
    onDoudianOrigin = curHref.startsWith(_DOUDIAN_ORIGIN_PREFIX);
    if (verifyBlocked) preCaptcha = true;
  }
}`;

  let lastAppRestartAt = 0;
  let consecutiveUnverifiedRestarts = 0;

  async function runEgoPage<T extends object>(cfg: EgoPageRunConfig<T>): Promise<T> {
    checkPullAllowedIfScoped(cfg.forensicsSource);
    const raw = await runTransportScript<T & { _forensics?: TransportForensicsPayload & { observedShopId?: string } }>(
      (outFile) => `
const fs = await import("node:fs");
${buildOpenSpaceSnippet(spaceName, persistent)}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
${DOUDIAN_BIZ_CODE_JS_SNIPPET}
let _keepPage = false;
const _out = await (async () => {\n${cfg.buildBody()}\n})();
${cfg.captchaExpr !== undefined ? buildForensicsDrainAndScreenshotSnippet(incidentsDir, cfg.captchaExpr) : ""}
${cfg.customFinishSnippet ?? (cfg.skipFinish ? "" : `if (_keepPage) { if (${EGO_SIDECAR_SESSIONS_EXPR}) delete ${EGO_SIDECAR_SESSIONS_EXPR}[SPACE_NAME]; await task.finish({ keep: [page.label] }); } else { ${finishSnippet} }`)}
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify(${cfg.captchaExpr !== undefined ? "{ ..._out, _forensics: _forensicsSnap }" : "_out"}), "utf8");`,
      { timeoutMs: cfg.timeoutMs, retryOnSleep: cfg.retryOnSleep, ...(cfg.ratePath ? { beforeInvoke: () => nodeLimiter.acquire(cfg.ratePath!) } : {}) },
    );
    if (consecutiveUnverifiedRestarts > 0) consecutiveUnverifiedRestarts = 0;
    return cfg.forensicsSource ? ingestTransportForensics(cfg.forensicsSource, raw, cfg.riskFlags?.(raw)) : raw;
  }

  const finishNonPersistentSpace = async () => {
    if (persistent) return;
    try {
      await runTransportScript<{ ok: boolean }>(
        (outFile) => `const fs = await import("node:fs"); ${buildOpenSpaceSnippet(spaceName, false)} ${finishSnippet} fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ ok: true }), "utf8");`,
        { timeoutMs: 10_000 },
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
      if (isAppRunning()) {
        try { execFileSync("osascript", ["-e", 'tell application "ego lite" to quit'], { stdio: "ignore", timeout: 5000 }); }
        catch (err) { console.warn("[egoScriptRunner] osascript quit ego lite failed:", errMsg(err)); }
        let exited = !isAppRunning();
        for (let i = 0; i < 12 && !exited; i++) {
          await new Promise((r) => setTimeout(r, 400));
          exited = !isAppRunning();
        }
        if (!exited) {
          try { execFileSync("pkill", ["-x", "ego lite"], { stdio: "ignore" }); }
          catch (err) { console.warn("[egoScriptRunner] pkill ego lite failed:", errMsg(err)); }
          for (let i = 0; i < 6 && !exited; i++) {
            await new Promise((r) => setTimeout(r, 400));
            exited = !isAppRunning();
          }
        }
        if (!exited) {
          try { execFileSync("pkill", ["-9", "-x", "ego lite"], { stdio: "ignore" }); }
          catch (err) { console.warn("[egoScriptRunner] pkill -9 ego lite failed:", errMsg(err)); }
          for (let i = 0; i < 5 && !exited; i++) {
            await new Promise((r) => setTimeout(r, 300));
            exited = !isAppRunning();
          }
        }
        if (!exited) {
          return { recovered: false, stage: "app_restart", detail: "ego lite 进程未能退出，中止重复拉起以防会话冲突" };
        }
      }
      try { execFileSync("open", ["-g", "-a", "/Applications/ego lite.app"], { stdio: "ignore", timeout: 5000 }); }
      catch (err) { return { recovered: false, stage: "app_restart", detail: `后台拉起 ego lite 失败：${errMsg(err)}` }; }
      lastAppRestartAt = Date.now();
      let started = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 400));
        if (isAppRunning()) { started = true; break; }
      }
      if (!started) {
        consecutiveUnverifiedRestarts++;
        return { recovered: false, stage: "app_restart", detail: "已执行拉起 ego lite 但未检测到进程存活" };
      }
      consecutiveUnverifiedRestarts++;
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
    opts,
    checkWriteAllowed,
    getSeededInPageRateOpts,
    runTransportScript,
    ensureOriginSnippet,
    buildRecoverDoudianOriginSnippet,
    runEgoPage,
    finishNonPersistentSpace,
    recoverBrowserNetwork,
    buildNodePacedFetchSnippet,
    resetUnverifiedRestarts: () => { consecutiveUnverifiedRestarts = 0; },
  };
}
